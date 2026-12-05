'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const {
  getDesktopSettingsPath,
  readDesktopSettingsSafe,
  getWhisperModelDirectories,
  resolveWhisperModelsDir
} = require('../../integrations/tool-locator');

const WHISPER_MODEL_CATALOG = [
  {
    id: 'tiny',
    name: 'Tiny',
    repoId: 'Systran/faster-whisper-tiny',
    sizeLabel: '~75 MB',
    sizeBytes: 75 * 1024 * 1024,
    recommended: false,
    description: 'Mais rápido e leve; ideal para testes ou máquinas com pouca RAM.'
  },
  {
    id: 'base',
    name: 'Base',
    repoId: 'Systran/faster-whisper-base',
    sizeLabel: '~145 MB',
    sizeBytes: 145 * 1024 * 1024,
    recommended: false,
    description: 'Equilíbrio rápido entre velocidade e qualidade para fala clara.'
  },
  {
    id: 'small',
    name: 'Small (Recomendado)',
    repoId: 'Systran/faster-whisper-small',
    sizeLabel: '~484 MB',
    sizeBytes: 484 * 1024 * 1024,
    recommended: true,
    description: 'Padrão recomendado: alta precisão em português e inglês com consumo moderado.'
  },
  {
    id: 'medium',
    name: 'Medium',
    repoId: 'Systran/faster-whisper-medium',
    sizeLabel: '~1.5 GB',
    sizeBytes: 1500 * 1024 * 1024,
    recommended: false,
    description: 'Alta precisão para termos técnicos; requer mais memória RAM/VRAM.'
  },
  {
    id: 'large-v3-turbo',
    name: 'Large v3 Turbo',
    repoId: 'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
    sizeLabel: '~1.6 GB',
    sizeBytes: 1600 * 1024 * 1024,
    recommended: false,
    description: 'Qualidade máxima multilíngue com decodificação otimizada.'
  }
];

const MODEL_FILES_WANTED = new Set([
  'model.bin',
  'config.json',
  'tokenizer.json',
  'vocabulary.txt',
  'vocabulary.json',
  'preprocessor_config.json'
]);

function validateCt2ModelDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return { valid: false, bytesOnDisk: 0 };
  try {
    if (!fs.statSync(dirPath).isDirectory()) return { valid: false, bytesOnDisk: 0 };
  } catch {
    return { valid: false, bytesOnDisk: 0 };
  }

  const modelBin = path.join(dirPath, 'model.bin');
  const configJson = path.join(dirPath, 'config.json');
  const vocabCandidates = ['tokenizer.json', 'vocabulary.txt', 'vocabulary.json'];

  let modelSize = 0;
  try {
    const st = fs.statSync(modelBin);
    if (!st.isFile() || st.size < 1024 * 1024) return { valid: false, bytesOnDisk: 0 };
    modelSize = st.size;
  } catch {
    return { valid: false, bytesOnDisk: 0 };
  }

  try {
    if (!fs.statSync(configJson).isFile()) return { valid: false, bytesOnDisk: 0 };
    JSON.parse(fs.readFileSync(configJson, 'utf8'));
  } catch {
    return { valid: false, bytesOnDisk: 0 };
  }

  const hasVocab = vocabCandidates.some(f => {
    try {
      return fs.statSync(path.join(dirPath, f)).isFile();
    } catch {
      return false;
    }
  });
  if (!hasVocab) return { valid: false, bytesOnDisk: 0 };

  let totalBytes = 0;
  try {
    for (const entry of fs.readdirSync(dirPath)) {
      const full = path.join(dirPath, entry);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) totalBytes += st.size;
      } catch {}
    }
  } catch {
    totalBytes = modelSize;
  }

  return { valid: true, bytesOnDisk: totalBytes };
}

function findHfSnapshotForRepo(hfHubDir, repoId) {
  if (!hfHubDir || !repoId || !fs.existsSync(hfHubDir)) return null;
  const folderName = `models--${repoId.replace(/\//g, '--')}`;
  const repoDir = path.join(hfHubDir, folderName);
  if (!fs.existsSync(repoDir)) return null;

  const snapshotsDir = path.join(repoDir, 'snapshots');
  if (!fs.existsSync(snapshotsDir)) return null;

  const candidates = [];
  const mainRef = path.join(repoDir, 'refs', 'main');
  if (fs.existsSync(mainRef)) {
    try {
      const rev = fs.readFileSync(mainRef, 'utf8').trim();
      if (rev) candidates.push(path.join(snapshotsDir, rev));
    } catch {}
  }

  try {
    const entries = fs.readdirSync(snapshotsDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => path.join(snapshotsDir, e.name))
      .sort((a, b) => {
        try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
      });
    for (const dir of entries) {
      if (!candidates.includes(dir)) candidates.push(dir);
    }
  } catch {}

  for (const dir of candidates) {
    const check = validateCt2ModelDir(dir);
    if (check.valid) {
      return { path: dir, bytesOnDisk: check.bytesOnDisk, repoDir };
    }
  }
  return null;
}

class WhisperModelManager {
  constructor() {
    this.activeDownloads = new Map();
  }

  getCatalog() {
    return WHISPER_MODEL_CATALOG.map(m => ({ ...m }));
  }

  getModelsDir() {
    return resolveWhisperModelsDir();
  }

  getDefaultModelId() {
    const settings = readDesktopSettingsSafe();
    const configured = settings.whisperDefaultModel;
    if (configured && WHISPER_MODEL_CATALOG.some(m => m.id === configured)) {
      return configured;
    }
    return 'small';
  }

  setDefaultModel(modelId) {
    const clean = String(modelId || '').trim();
    const entry = WHISPER_MODEL_CATALOG.find(m => m.id === clean);
    if (!entry) {
      const err = new Error(`Modelo Whisper inválido: ${modelId}`);
      err.code = 'INVALID_WHISPER_MODEL';
      err.statusCode = 400;
      throw err;
    }
    const settingsPath = getDesktopSettingsPath();
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const current = readDesktopSettingsSafe();
    const next = { ...current, whisperDefaultModel: entry.id };
    const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, settingsPath);
    return {
      ok: true,
      defaultModel: entry.id,
      models: this.listModels().models
    };
  }

  inspectModel(entry, defaultId) {
    const dirs = getWhisperModelDirectories();
    const managedDir = path.join(dirs.appDataModelsDir, entry.id);
    const bundledDir = dirs.bundledModelsDir ? path.join(dirs.bundledModelsDir, entry.id) : null;

    let resolvedPath = null;
    let sourceType = null;
    let bytesOnDisk = 0;

    const managedCheck = validateCt2ModelDir(managedDir);
    if (managedCheck.valid) {
      resolvedPath = managedDir;
      sourceType = 'appdata';
      bytesOnDisk = managedCheck.bytesOnDisk;
    } else if (bundledDir) {
      const bundledCheck = validateCt2ModelDir(bundledDir);
      if (bundledCheck.valid) {
        resolvedPath = bundledDir;
        sourceType = 'bundled';
        bytesOnDisk = bundledCheck.bytesOnDisk;
      }
    }

    if (!resolvedPath) {
      const hfHit = findHfSnapshotForRepo(dirs.hfHubDir, entry.repoId);
      if (hfHit) {
        resolvedPath = hfHit.path;
        sourceType = 'huggingface_cache';
        bytesOnDisk = hfHit.bytesOnDisk;
      }
    }

    const dl = this.activeDownloads.get(entry.id);
    let status = resolvedPath ? 'ready' : 'not_installed';
    let downloadProgress = {
      status: resolvedPath ? 'completed' : 'idle',
      bytesDownloaded: resolvedPath ? bytesOnDisk : 0,
      totalBytes: resolvedPath ? bytesOnDisk : entry.sizeBytes,
      percent: resolvedPath ? 100 : 0,
      error: null
    };

    if (dl) {
      if (dl.status === 'downloading') {
        status = 'downloading';
      } else if (dl.status === 'failed' && !resolvedPath) {
        status = 'failed';
      }
      downloadProgress = {
        status: dl.status,
        bytesDownloaded: dl.bytesDownloaded,
        totalBytes: dl.totalBytes || entry.sizeBytes,
        percent: dl.percent,
        error: dl.error || null
      };
    }

    return {
      id: entry.id,
      name: entry.name,
      repoId: entry.repoId,
      sizeLabel: entry.sizeLabel,
      sizeBytes: entry.sizeBytes,
      bytesOnDisk,
      recommended: entry.recommended,
      description: entry.description,
      status,
      installed: Boolean(resolvedPath),
      available: Boolean(resolvedPath),
      sourceType,
      path: resolvedPath,
      isDefault: entry.id === defaultId,
      downloadProgress
    };
  }

  listModels() {
    const defaultId = this.getDefaultModelId();
    const modelsDir = this.getModelsDir();
    const dirs = getWhisperModelDirectories();
    const models = WHISPER_MODEL_CATALOG.map(entry => this.inspectModel(entry, defaultId));
    return {
      ok: true,
      defaultModel: defaultId,
      modelsDir,
      hfHubDir: dirs.hfHubDir,
      models
    };
  }

  getModel(id) {
    const defaultId = this.getDefaultModelId();
    const entry = WHISPER_MODEL_CATALOG.find(m => m.id === id);
    if (!entry) return null;
    return this.inspectModel(entry, defaultId);
  }

  resolveModelPath(idOrName) {
    const requested = String(idOrName || this.getDefaultModelId() || 'small').trim();
    if (requested && fs.existsSync(requested)) {
      const check = validateCt2ModelDir(requested);
      if (check.valid) {
        return { id: path.basename(requested), path: path.resolve(requested), sourceType: 'custom', local: true };
      }
    }

    const mappedId = requested === 'large-v3' ? 'large-v3-turbo' : requested;
    const entry = WHISPER_MODEL_CATALOG.find(m => m.id === mappedId || m.repoId === requested);
    if (entry) {
      const info = this.inspectModel(entry, this.getDefaultModelId());
      if (info.path) {
        return { id: entry.id, path: info.path, sourceType: info.sourceType, local: true, repoId: entry.repoId };
      }
      return { id: entry.id, path: null, sourceType: null, local: false, repoId: entry.repoId };
    }

    // Fallback check for Systran/faster-whisper-large-v3 if present in HF cache
    if (requested === 'large-v3') {
      const dirs = getWhisperModelDirectories();
      const hf = findHfSnapshotForRepo(dirs.hfHubDir, 'Systran/faster-whisper-large-v3');
      if (hf) {
        return { id: 'large-v3', path: hf.path, sourceType: 'huggingface_cache', local: true, repoId: 'Systran/faster-whisper-large-v3' };
      }
    }

    return { id: requested, path: null, sourceType: null, local: false, repoId: null };
  }

  startDownload(id, options = {}) {
    const entry = WHISPER_MODEL_CATALOG.find(m => m.id === id);
    if (!entry) {
      const err = new Error(`Modelo Whisper desconhecido: ${id}`);
      err.code = 'MODEL_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const current = this.inspectModel(entry, this.getDefaultModelId());
    if (current.path && !options.force) {
      return { started: false, alreadyAvailable: true, model: current };
    }

    const existingDl = this.activeDownloads.get(entry.id);
    if (existingDl && existingDl.status === 'downloading') {
      return { started: false, alreadyDownloading: true, model: current };
    }

    const controller = new AbortController();
    const state = {
      id: entry.id,
      status: 'downloading',
      bytesDownloaded: 0,
      totalBytes: entry.sizeBytes,
      percent: 0,
      error: null,
      controller,
      promise: null
    };
    this.activeDownloads.set(entry.id, state);

    state.promise = this._runDownload(entry, state, controller.signal);
    return {
      started: true,
      alreadyAvailable: false,
      model: this.inspectModel(entry, this.getDefaultModelId())
    };
  }

  async downloadModel(id, options = {}) {
    const info = this.startDownload(id, options);
    const dl = this.activeDownloads.get(id);
    if (dl && dl.promise) {
      await dl.promise;
    }
    return this.getModel(id);
  }

  async _runDownload(entry, state, signal) {
    const modelsRoot = this.getModelsDir();
    const finalDir = path.join(modelsRoot, entry.id);
    const stagingDir = path.join(modelsRoot, `${entry.id}.downloading`);

    try {
      await fsp.mkdir(modelsRoot, { recursive: true });
      await fsp.rm(stagingDir, { recursive: true, force: true });
      await fsp.mkdir(stagingDir, { recursive: true });

      const treeUrl = `https://huggingface.co/api/models/${entry.repoId}/tree/main`;
      const treeRes = await fetch(treeUrl, {
        signal,
        headers: { 'user-agent': 'CreativeStudioDesktop/1.0' }
      });
      if (!treeRes.ok) {
        throw new Error(`Falha ao consultar repositório ${entry.repoId} (HTTP ${treeRes.status})`);
      }
      const tree = await treeRes.json();
      if (!Array.isArray(tree)) {
        throw new Error('Resposta inesperada da API HuggingFace');
      }

      const filesToFetch = tree
        .filter(item => item && item.type === 'file' && MODEL_FILES_WANTED.has(item.path))
        .map(item => ({
          name: item.path,
          size: Number(item.lfs?.size || item.size || 0)
        }));

      if (!filesToFetch.some(f => f.name === 'model.bin') || !filesToFetch.some(f => f.name === 'config.json')) {
        throw new Error(`Repositório ${entry.repoId} não contém arquivos CTranslate2 completos`);
      }

      const exactTotal = filesToFetch.reduce((acc, f) => acc + (f.size || 0), 0);
      if (exactTotal > 0) state.totalBytes = exactTotal;

      let completedBytes = 0;
      for (const fileInfo of filesToFetch) {
        if (signal.aborted) throw new Error('Download cancelado');
        const dlUrl = `https://huggingface.co/${entry.repoId}/resolve/main/${encodeURIComponent(fileInfo.name)}`;
        const res = await fetch(dlUrl, {
          signal,
          redirect: 'follow',
          headers: { 'user-agent': 'CreativeStudioDesktop/1.0' }
        });
        if (!res.ok || !res.body) {
          throw new Error(`Falha ao baixar ${fileInfo.name} (HTTP ${res.status})`);
        }
        const contentLen = Number(res.headers.get('content-length')) || fileInfo.size || 0;
        const destFile = path.join(stagingDir, fileInfo.name);
        const writeStream = fs.createWriteStream(destFile);

        let fileBytes = 0;
        const readable = Readable.fromWeb(res.body);
        readable.on('data', chunk => {
          fileBytes += chunk.length;
          state.bytesDownloaded = completedBytes + fileBytes;
          if (state.totalBytes > 0) {
            state.percent = Math.min(99, Math.round((state.bytesDownloaded / state.totalBytes) * 100));
          }
        });

        await pipeline(readable, writeStream, { signal });
        completedBytes += fileBytes || contentLen;
        state.bytesDownloaded = completedBytes;
      }

      const valid = validateCt2ModelDir(stagingDir);
      if (!valid.valid) {
        throw new Error('Arquivos baixados falharam na validação CTranslate2 (model.bin/config.json/vocabulário)');
      }

      await fsp.rm(finalDir, { recursive: true, force: true });
      await fsp.rename(stagingDir, finalDir);

      state.status = 'completed';
      state.percent = 100;
      state.bytesDownloaded = valid.bytesOnDisk;
      state.totalBytes = valid.bytesOnDisk;
      state.error = null;
      this.activeDownloads.delete(entry.id);
    } catch (err) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (signal.aborted) {
        state.status = 'cancelled';
        state.error = 'Download cancelado pelo usuário';
        this.activeDownloads.delete(entry.id);
      } else {
        state.status = 'failed';
        state.error = err.message || String(err);
      }
      throw err;
    }
  }

  cancelDownload(id) {
    const entry = WHISPER_MODEL_CATALOG.find(m => m.id === id);
    if (!entry) {
      const err = new Error(`Modelo Whisper desconhecido: ${id}`);
      err.code = 'MODEL_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    const dl = this.activeDownloads.get(id);
    if (dl && dl.status === 'downloading') {
      dl.controller.abort();
      dl.status = 'cancelled';
    }
    this.activeDownloads.delete(id);
    return this.getModel(id);
  }

  async deleteModel(id, options = {}) {
    const entry = WHISPER_MODEL_CATALOG.find(m => m.id === id);
    if (!entry) {
      const err = new Error(`Modelo Whisper desconhecido: ${id}`);
      err.code = 'MODEL_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    this.cancelDownload(id);

    const dirs = getWhisperModelDirectories();
    const managedDir = path.join(dirs.appDataModelsDir, id);
    let deleted = false;
    let note = null;

    if (fs.existsSync(managedDir)) {
      await fsp.rm(managedDir, { recursive: true, force: true });
      deleted = true;
    } else if (options.includeHfCache) {
      const hf = findHfSnapshotForRepo(dirs.hfHubDir, entry.repoId);
      if (hf?.repoDir && fs.existsSync(hf.repoDir)) {
        await fsp.rm(hf.repoDir, { recursive: true, force: true });
        deleted = true;
      }
    } else {
      const hf = findHfSnapshotForRepo(dirs.hfHubDir, entry.repoId);
      if (hf) {
        note = 'Modelo está no cache global do HuggingFace (%USERPROFILE%\\.cache\\huggingface). Passe includeHfCache=true para remover do cache global.';
      }
    }

    return {
      ok: true,
      id,
      deleted,
      note,
      model: this.getModel(id)
    };
  }
}

const whisperModelManager = new WhisperModelManager();

module.exports = {
  WHISPER_MODEL_CATALOG,
  WhisperModelManager,
  whisperModelManager,
  validateCt2ModelDir
};
