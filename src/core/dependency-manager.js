'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  getRepoRoot,
  getInstallDir,
  getRuntimeDir,
  getAppDataDir,
  resolveNodeBinary,
  resolveFfmpegBinary,
  resolveFfprobeBinary,
  resolvePythonBinary,
  resolveMcpLauncherBinary,
  inspectFfmpegBinary,
  inspectPythonBinary,
  discoverBlender,
  detectWebView2,
  invalidateToolCache,
  getToolCapabilities,
  getToolCapabilitiesAsync
} = require('../integrations/tool-locator');
const {
  storage,
  STORAGE_ROOT,
  DB_DIR,
  BACKUPS_DIR,
  getDesktopDirectories,
  getDesktopSettings
} = require('./storage');
const { whisperModelManager } = require('./speech/whisper-model-manager');
const { migrationService } = require('./project/migration-service');

const VALID_STATUSES = new Set([
  'available_compatible',
  'available_incompatible',
  'not_installed',
  'requires_download',
  'downloading',
  'installed_pending_verification',
  'failed',
  'optional_disabled'
]);

const COMPONENT_IDS = [
  'node_runtime',
  'canvas_compositor',
  'ffmpeg',
  'ffprobe',
  'python_runtime',
  'faster_whisper',
  'whisper_models',
  'qwen3_tts',
  'chatterbox_tts',
  'mcp_server',
  'storage_engine',
  'webview2',
  'blender'
];
// Checados na thread do servidor: leem só pastas, e o andamento do download do Whisper fica na memória dela.
const MAIN_THREAD_COMPONENTS = new Set(['whisper_models']);
// Verificações com processos rodam numa worker; `inline` = já estamos nela, e CREATIVE_STUDIO_DEPS_INLINE força o
// caminho antigo, tudo nesta thread.
const offThread = (inline = false) => !inline && !process.env.CREATIVE_STUDIO_DEPS_INLINE;
const REQUIRED_FFMPEG_FILTERS =['drawtext', 'subtitles', 'loudnorm', 'atempo', 'alimiter', 'ebur128'];

function parseSemverParts(versionText) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(versionText || ''));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0) };
}

async function computeFileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return new Promise(resolve => {
    try {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', chunk => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function isWithin(file, dir) {
  if (!dir) return false;
  const relative = path.relative(dir, file);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function canonicalPath(target) {
  if (!target) return null;
  try { return fs.realpathSync.native(target); }
  catch { return path.resolve(target); }
}

function storageInventoryPaths(paths) {
  const { PROVIDERS, rootDir } = require('./voice/tts-model-manager');
  const bundled = getRuntimeDir();
  const optionalDirs = [path.join(paths.appDataDir, 'optional'), require('./addons').addonsDir(),
    ...Object.keys(PROVIDERS).map(rootDir)].map(canonicalPath);
  return {
    ...Object.fromEntries(Object.entries(paths).map(([key, dir]) => [key, canonicalPath(dir)])),
    stateDir: canonicalPath(DB_DIR),
    secretsDir: canonicalPath(path.join(paths.appDataDir, 'secrets')),
    modelRoot: canonicalPath(path.join(paths.appDataDir, 'models')),
    runtimeDir: bundled && fs.existsSync(path.join(bundled, 'manifest.json')) ? canonicalPath(bundled) : null,
    optionalDirs
  };
}

const isRenderIntermediate = name => /\.(tmp|part|ppm|rgba)$/i.test(name);

function classifyStorageFile(paths, file) {
  if (isWithin(file, paths.runtimeDir)) return { key: 'runtime' };
  if (paths.optionalDirs.some(dir => isWithin(file, dir))) return { key: 'optionalComponents' };
  if ([paths.modelsDir, paths.modelRoot, paths.toolsDir].some(dir => isWithin(file, dir))) return { key: 'modelsAndDeps' };
  if (isWithin(file, paths.logsDir)) return { key: 'logs' };
  if ([paths.stateDir, paths.configDir, paths.secretsDir, path.join(paths.storageRoot, 'organizer')]
    .some(dir => isWithin(file, dir))) return { key: 'appData' };
  if (isWithin(file, paths.projectsDir)) {
    const [id, folder, group, ...rest] = path.relative(paths.projectsDir, file).split(path.sep);
    if (!folder) return { key: 'appData' };
    if (id.startsWith('.import-staging-')) return { key: 'tempRenders' };
    const result = key => ({ key, projectId: id });
    if (['raw', 'media'].includes(folder)) return result('projectMedia');
    if (folder === 'analysis' && (group === 'narrations' || path.basename(file) === 'media-index.json')) return result('projectData');
    if (folder === 'temp' ||
        (isRenderIntermediate(path.basename(file)) && (['analysis', 'proxies', 'exports', 'outputs'].includes(folder) || group === undefined))) {
      return result('tempRenders');
    }
    if (folder === 'proxies') return result(['thumbs', 'storyboard'].includes(group) ? 'thumbnails' : 'proxies');
    if (folder === 'analysis') return result('analysisCache');
    if (['exports', 'outputs'].includes(folder)) return result('exports');
    if (folder === 'timeline' && ['revisions', 'snapshots'].includes(group) && rest.length) return result('backups');
    return result('projectData');
  }
  if (isWithin(file, paths.backupsDir)) return { key: 'backups' };
  if ([paths.assetsDir, path.join(paths.storageRoot, 'library'), path.join(paths.storageRoot, 'sound-libraries')]
    .some(dir => isWithin(file, dir))) return { key: 'assets' };
  const isScoped = (dir) => dir && ![paths.appDataDir, paths.storageRoot].some(root => isWithin(root, dir));
  if (isScoped(paths.exportsDir) && isWithin(file, paths.exportsDir)) {
    return { key: isRenderIntermediate(path.basename(file)) ? 'tempRenders' : 'exports' };
  }
  if (isScoped(paths.cacheDir) && isWithin(file, paths.cacheDir)) return { key: 'analysisCache' };
  return { key: 'appData' };
}

async function scanStorage(paths, categories, visit) {
  const roots = [
    paths.appDataDir, paths.storageRoot, paths.projectsDir, paths.assetsDir, paths.exportsDir,
    paths.cacheDir, paths.modelsDir, paths.runtimeDir, ...paths.optionalDirs
  ].filter(Boolean).sort((a, b) => a.length - b.length);
  const directories = [];
  for (const root of roots) {
    if (!directories.some(dir => isWithin(root, dir))) directories.push(root);
  }
  const hardlinks = new Map();
  let unreadable = 0;
  while (directories.length) {
    const dir = directories.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (err) {
      if (err.code !== 'ENOENT') unreadable++;
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) { directories.push(full); continue; }
      if (!entry.isFile()) continue;
      try {
        const stats = await fsp.lstat(full, { bigint: true });
        if (!stats.isFile()) continue;
        const location = classifyStorageFile(paths, full);
        const item = { ...location, full, bytes: Number(stats.size) };
        if (stats.nlink > 1n && stats.ino !== 0n) {
          const identity = stats.dev + ':' + stats.ino;
          const prior = hardlinks.get(identity);
          if (!prior || (categories[item.key].protected && !categories[prior.key].protected) ||
              (categories[item.key].protected === categories[prior.key].protected && full < prior.full)) {
            hardlinks.set(identity, item);
          }
        } else {
          visit(item);
        }
      } catch (err) {
        if (err.code !== 'ENOENT') unreadable++;
      }
    }
  }
  for (const item of hardlinks.values()) visit(item);
  return unreadable;
}

function getDiskFreeBytes(targetPath) {
  let probe = path.resolve(targetPath);
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(probe);
      return Number(st.bavail) * Number(st.bsize);
    }
  } catch {}
  return null;
}

function testCanvasCompositor() {
  try {
    const canvasModPath = require.resolve('@napi-rs/canvas');
    const pkgPath = path.resolve(path.dirname(canvasModPath), '..', 'package.json');
    let pkgVersion = null;
    try {
      pkgVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || null;
    } catch {}
    const { createCanvas } = require('@napi-rs/canvas');
    const c = createCanvas(32, 32);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#eeb879';
    ctx.fillRect(0, 0, 32, 32);
    const png = c.toBuffer('image/png');
    const isPng =
      Buffer.isBuffer(png) &&
      png.length > 50 &&
      png[0] === 0x89 &&
      png[1] === 0x50 &&
      png[2] === 0x4e &&
      png[3] === 0x47;
    return {
      ok: isPng,
      version: pkgVersion,
      resolvedPath: canvasModPath,
      bytes: png?.length || 0,
      error: isPng ? null : 'Buffer PNG gerado inválido'
    };
  } catch (err) {
    return {
      ok: false,
      version: null,
      resolvedPath: null,
      bytes: 0,
      error: err.message
    };
  }
}

class DependencyManager {
  constructor() {
    this.shaCache = new Map();
    this.lastManifest = null;
    this.lastCheckedAt = null;
  }

  async _getCachedSha(filePath, computeIfMissing = true) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const st = fs.statSync(filePath);
      const cacheKey = `${filePath}:${st.size}:${st.mtimeMs}`;
      if (this.shaCache.has(cacheKey)) return this.shaCache.get(cacheKey);
      if (!computeIfMissing) return null;
      const digest = await computeFileSha256(filePath);
      if (digest) this.shaCache.set(cacheKey, digest);
      return digest;
    } catch {
      return null;
    }
  }

  _normalizeEntry(entry) {
    if (!VALID_STATUSES.has(entry.status)) {
      entry.status = 'failed';
    }
    return entry;
  }

  async _checkComponent(id, { quick = false, caps = null } = {}) {
    const now = new Date().toISOString();
    const runtimeDir = getRuntimeDir();
    const installDir = getInstallDir();
    const repoRoot = getRepoRoot();
    const appDataDir = getAppDataDir();
    const capabilities = caps || getToolCapabilities(false);

    switch (id) {
      case 'node_runtime': {
        const res = resolveNodeBinary();
        const ver = parseSemverParts(res.version || process.version);
        const compat = Boolean(res.path && ver && ver.major >= 22);
        const sha256 = await this._getCachedSha(res.path, !quick);
        return this._normalizeEntry({
          id: 'node_runtime',
          name: 'Node.js Runtime',
          requiredVersion: '>=22.0.0',
          detectedVersion: res.version || null,
          architecture: res.arch || process.arch,
          expectedPath: res.expectedPath,
          resolvedPath: res.path,
          sourceTier: res.sourceTier,
          sha256,
          status: !res.path ? 'not_installed' : compat ? 'available_compatible' : 'available_incompatible',
          lastVerifiedAt: now,
          functionalCheckPassed: compat,
          details: !res.path
            ? 'Node.js não localizado'
            : compat
              ? `Node ${res.version} (${res.arch}) operacional via ${res.sourceTier}`
              : `Versão ${res.version} abaixo do mínimo >=22.0.0`,
          fallback: 'Requer Node.js 22+ empacotado ou instalado no sistema.',
          optional: false
        });
      }

      case 'canvas_compositor': {
        const test = testCanvasCompositor();
        const expectedPath = path.join(repoRoot, 'node_modules', '@napi-rs', 'canvas');
        const tier = runtimeDir ? 'bundled' : 'system_discovered';
        return this._normalizeEntry({
          id: 'canvas_compositor',
          name: 'Compositor Nativo (@napi-rs/canvas)',
          requiredVersion: '>=1.0.0',
          detectedVersion: test.version,
          architecture: process.arch,
          expectedPath,
          resolvedPath: test.resolvedPath,
          sourceTier: test.resolvedPath ? tier : 'none',
          sha256: null,
          status: test.ok ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: test.ok,
          details: test.ok
            ? `Teste de rasterização PNG 32x32 em memória aprovado (${test.bytes} bytes)`
            : `Falha no teste @napi-rs/canvas: ${test.error}`,
          fallback: 'Sem @napi-rs/canvas, o compositor 2D nativo falha e apenas filtros FFmpeg básicos operam.',
          optional: false
        });
      }

      case 'ffmpeg': {
        const ffRes = resolveFfmpegBinary();
        const ffInfo = capabilities.ffmpeg?.path
          ? capabilities.ffmpeg
          : (ffRes.path ? inspectFfmpegBinary(ffRes.path, ffRes.sourceTier) : null);

        const resolvedPath = ffInfo?.path || ffInfo?.ffmpegPath || ffRes.path || null;
        const sourceTier = ffInfo?.sourceTier || ffRes.sourceTier || 'none';
        const sha256 = await this._getCachedSha(resolvedPath, !quick);

        if (!resolvedPath || !ffInfo) {
          return this._normalizeEntry({
            id: 'ffmpeg',
            name: 'FFmpeg (Motor de Vídeo e Áudio)',
            requiredVersion: '>=6.0',
            detectedVersion: null,
            architecture: process.arch,
            expectedPath: ffRes.expectedPath,
            resolvedPath: null,
            sourceTier: 'none',
            sha256: null,
            status: 'not_installed',
            lastVerifiedAt: now,
            functionalCheckPassed: false,
            details: 'FFmpeg não encontrado em nenhuma camada de resolução',
            fallback: 'Sem fallback completo para codificação de vídeo.',
            optional: false
          });
        }

        const missingFilters = REQUIRED_FFMPEG_FILTERS.filter(f => !ffInfo.filters?.[f]);
        const hasLibx264 = Boolean(ffInfo.encoders?.libx264);
        const nvencFunctional = Boolean(ffInfo.encoders?.h264_nvenc_functional);
        const compatible = (hasLibx264 || nvencFunctional) && missingFilters.length === 0;
        const verParsed = parseSemverParts(ffInfo.version);
        const verLabel = verParsed ? `${verParsed.major}.${verParsed.minor}.${verParsed.patch}` : ffInfo.version;

        const encoderSummary = nvencFunctional
          ? 'h264_nvenc (GPU funcional) + libx264'
          : hasLibx264
            ? 'libx264 (CPU fallback — NVENC indisponível)'
            : 'sem encoder H.264';

        return this._normalizeEntry({
          id: 'ffmpeg',
          name: 'FFmpeg (Motor de Vídeo e Áudio)',
          requiredVersion: '>=6.0',
          detectedVersion: verLabel || ffInfo.version || null,
          architecture: process.arch,
          expectedPath: ffRes.expectedPath,
          resolvedPath,
          sourceTier,
          sha256,
          status: compatible ? 'available_compatible' : 'available_incompatible',
          lastVerifiedAt: now,
          functionalCheckPassed: compatible,
          details: compatible
            ? `Encoder ativo: ${encoderSummary}; filtros essenciais OK (${REQUIRED_FFMPEG_FILTERS.join(', ')})`
            : `Incompatível: encoder=${encoderSummary}; filtros ausentes=${missingFilters.join(', ') || 'nenhum'}`,
          fallback: 'Fallback automático de h264_nvenc (GPU) para libx264 (CPU) quando NVENC não é suportado.',
          optional: false,
          metadata: {
            fullVersion: ffInfo.version,
            preferredVideoEncoder: ffInfo.preferredVideoEncoder,
            encoders: ffInfo.encoders,
            filters: ffInfo.filters
          }
        });
      }

      case 'ffprobe': {
        const ffPath = capabilities.ffmpeg?.path || resolveFfmpegBinary().path;
        const probeRes = resolveFfprobeBinary(ffPath);
        const resolvedPath = capabilities.ffprobe?.path || probeRes.path;
        const sourceTier = capabilities.ffprobe?.sourceTier || probeRes.sourceTier || 'none';
        let version = capabilities.ffprobe?.version || null;
        let works = false;
        if (resolvedPath && fs.existsSync(resolvedPath)) {
          const r = spawnSync(resolvedPath, ['-version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
          works = r.status === 0;
          if (works && !version) version = (r.stdout || '').split(/\r?\n/)[0] || null;
        }
        const verParsed = parseSemverParts(version);
        const sha256 = await this._getCachedSha(resolvedPath, !quick);
        return this._normalizeEntry({
          id: 'ffprobe',
          name: 'FFprobe (Inspeção de Mídia)',
          requiredVersion: '>=6.0',
          detectedVersion: verParsed ? `${verParsed.major}.${verParsed.minor}.${verParsed.patch}` : version,
          architecture: process.arch,
          expectedPath: probeRes.expectedPath,
          resolvedPath,
          sourceTier: resolvedPath ? sourceTier : 'none',
          sha256,
          status: !resolvedPath ? 'not_installed' : works ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: works,
          details: works ? 'FFprobe operacional para metadados de vídeo/áudio' : 'FFprobe ausente ou falhou ao executar -version',
          fallback: 'Metadados básicos estimados por extensão quando FFprobe está ausente.',
          optional: false
        });
      }

      case 'python_runtime': {
        const pyRes = resolvePythonBinary();
        const pyInfo = capabilities.python?.path === pyRes.path && capabilities.python?.version
          ? capabilities.python
          : inspectPythonBinary(pyRes);
        const sha256 = await this._getCachedSha(pyInfo.path, !quick);
        const ver = parseSemverParts(pyInfo.version);
        const compat = Boolean(pyInfo.available && ver && (ver.major > 3 || (ver.major === 3 && ver.minor >= 10)));
        return this._normalizeEntry({
          id: 'python_runtime',
          name: 'Python Runtime (IA Local)',
          requiredVersion: '>=3.10',
          detectedVersion: pyInfo.version,
          architecture: process.arch,
          expectedPath: pyRes.expectedPath,
          resolvedPath: pyInfo.path,
          sourceTier: pyInfo.path ? pyInfo.sourceTier : 'none',
          sha256,
          status: !pyInfo.available ? 'not_installed' : compat ? 'available_compatible' : 'available_incompatible',
          lastVerifiedAt: now,
          functionalCheckPassed: compat,
          details: !pyInfo.available
            ? 'Python não localizado'
            : compat
              ? `Python ${pyInfo.version} pronto via ${pyInfo.sourceTier}`
              : `Python ${pyInfo.version} incompatível (requer >=3.10)`,
          fallback: 'Sem Python, transcrição local Faster-Whisper fica indisponível; importação de .srt continua ativa.',
          optional: false
        });
      }

      case 'faster_whisper': {
        const pyRes = resolvePythonBinary();
        const pyInfo = capabilities.python?.path === pyRes.path && capabilities.python?.version
          ? capabilities.python
          : inspectPythonBinary(pyRes);
        const scriptPath = path.join(repoRoot, 'transcribe_json.py');

        if (!pyInfo.available) {
          return this._normalizeEntry({
            id: 'faster_whisper',
            name: 'Faster-Whisper & CTranslate2',
            requiredVersion: '>=1.0.0',
            detectedVersion: null,
            architecture: process.arch,
            expectedPath: scriptPath,
            resolvedPath: null,
            sourceTier: 'none',
            sha256: null,
            status: 'not_installed',
            lastVerifiedAt: now,
            functionalCheckPassed: false,
            details: 'Python runtime indisponível para executar Faster-Whisper',
            fallback: 'Importação manual de arquivos .srt disponível.',
            optional: false
          });
        }

        const ok = Boolean(pyInfo.fasterWhisper && pyInfo.ctranslate2 && (pyInfo.cudaRuntimeReady || pyInfo.cpuFallbackReady));
        const deviceNote = pyInfo.cudaRuntimeReady
          ? `CUDA pronto (${pyInfo.cudaDeviceCount} GPU)`
          : `CPU int8 fallback (${pyInfo.cudaDetail || 'sem CUDA DLL'})`;

        return this._normalizeEntry({
          id: 'faster_whisper',
          name: 'Faster-Whisper & CTranslate2',
          requiredVersion: '>=1.0.0',
          detectedVersion: pyInfo.fasterWhisperVersion
            ? `fw ${pyInfo.fasterWhisperVersion} / ct2 ${pyInfo.ctranslate2Version || '?'}`
            : null,
          architecture: process.arch,
          expectedPath: scriptPath,
          resolvedPath: ok ? pyInfo.path : null,
          sourceTier: ok ? pyInfo.sourceTier : 'none',
          sha256: null,
          status: ok ? 'available_compatible' : pyInfo.probeError ? 'failed' : 'not_installed',
          lastVerifiedAt: now,
          functionalCheckPassed: ok,
          details: ok
            ? `Importação faster_whisper + ctranslate2 OK; execução via ${deviceNote}`
            : `Faster-Whisper indisponível: ${pyInfo.probeError || 'módulo não instalado'}`,
          fallback: 'Modo CPU (int8) quando CUDA/cuBLAS não está presente; importação .srt sempre disponível.',
          optional: false,
          metadata: {
            cudaDeviceCount: pyInfo.cudaDeviceCount,
            cudaRuntimeReady: pyInfo.cudaRuntimeReady,
            recommendedDevice: pyInfo.recommendedDevice,
            recommendedComputeType: pyInfo.recommendedComputeType,
            vadAssetPresent: pyInfo.vadAssetPresent
          }
        });
      }

      case 'whisper_models': {
        const list = whisperModelManager.listModels();
        const downloading = list.models.find(m => m.status === 'downloading');
        const readyModels = list.models.filter(m => m.status === 'ready');
        const defaultEntry = list.models.find(m => m.id === list.defaultModel && m.status === 'ready') || readyModels[0] || null;
        const expectedPath = path.join(list.modelsDir, list.defaultModel || 'small');

        if (downloading) {
          return this._normalizeEntry({
            id: 'whisper_models',
            name: 'Modelos Whisper Locais',
            requiredVersion: '>=1 modelo (small recomendado)',
            detectedVersion: `${downloading.id} (${downloading.downloadProgress.percent}%)`,
            architecture: process.arch,
            expectedPath,
            resolvedPath: null,
            sourceTier: 'managed',
            sha256: null,
            status: 'downloading',
            lastVerifiedAt: now,
            functionalCheckPassed: false,
            details: `Baixando modelo ${downloading.id}: ${downloading.downloadProgress.percent}%`,
            fallback: 'Aguarde o download concluir ou importe legendas .srt.',
            optional: false
          });
        }

        if (defaultEntry) {
          const tier =
            defaultEntry.sourceType === 'bundled'
              ? 'bundled'
              : defaultEntry.sourceType === 'huggingface_cache'
                ? 'system_discovered'
                : 'managed';
          return this._normalizeEntry({
            id: 'whisper_models',
            name: 'Modelos Whisper Locais',
            requiredVersion: '>=1 modelo (small recomendado)',
            detectedVersion: readyModels.map(m => m.id).join(', '),
            architecture: process.arch,
            expectedPath,
            resolvedPath: defaultEntry.path,
            sourceTier: tier,
            sha256: null,
            status: 'available_compatible',
            lastVerifiedAt: now,
            functionalCheckPassed: true,
            details: `${readyModels.length} modelo(s) pronto(s); padrão "${list.defaultModel}" (${defaultEntry.sourceType})`,
            fallback: 'Reutiliza modelos do cache HuggingFace ou baixa sob demanda para AppData.',
            optional: false
          });
        }

        return this._normalizeEntry({
          id: 'whisper_models',
          name: 'Modelos Whisper Locais',
          requiredVersion: '>=1 modelo (small recomendado)',
          detectedVersion: null,
          architecture: process.arch,
          expectedPath,
          resolvedPath: null,
          sourceTier: 'none',
          sha256: null,
          status: 'requires_download',
          lastVerifiedAt: now,
          functionalCheckPassed: false,
          details: 'Nenhum modelo Whisper CTranslate2 local encontrado; baixe "small" (~484 MB) em Modelos Whisper.',
          fallback: 'Importação manual de arquivos .srt disponível sem download.',
          optional: false
        });
      }

      case 'qwen3_tts': {
        const s = require('./voice/tts-model-manager').status();
        const ready = s.runtime.installed && s.models.some(m => m.installed && m.provider === 'qwen3-tts');
        return this._normalizeEntry({ id: 'qwen3_tts', name: 'Vozes IA — Qwen3-TTS (opcional)', requiredVersion: 'qwen-tts 0.1.1 / PyTorch 2.9.1', detectedVersion: s.runtime.receipt?.qwenTts || null, architecture: process.arch, expectedPath: s.root, resolvedPath: s.runtime.installed ? s.runtime.python : null, sourceTier: 'managed', status: ready ? 'ready' : 'requires_download', lastVerifiedAt: now, functionalCheckPassed: false, optional: true, details: ready ? 'Runtime e checkpoint presentes; a homologação depende de geração real. Gerencie em Vozes IA.' : 'Instalação e remoção opcionais em Vozes IA. O editor funciona sem Qwen.', fallback: 'Gravação humana, importação de áudio e TTS Windows continuam disponíveis.' });
      }
      case 'chatterbox_tts': {
        const s = require('./voice/tts-model-manager').status(), p = s.providers.find(x => x.id === 'chatterbox');
        const ready = p.runtime.installed && s.models.some(m => m.installed && m.provider === 'chatterbox');
        return this._normalizeEntry({ id: 'chatterbox_tts', name: 'Vozes IA — Chatterbox pt-BR (opcional)', requiredVersion: `chatterbox-tts ${p.package.version} / PyTorch 2.6.0`, detectedVersion: p.runtime.receipt?.chatterboxTts || null, architecture: process.arch, expectedPath: p.root, resolvedPath: p.runtime.installed ? p.runtime.python : null, sourceTier: 'managed', status: ready ? 'ready' : 'requires_download', lastVerifiedAt: now, functionalCheckPassed: false, optional: true, details: ready ? 'Runtime e checkpoint pt-BR presentes; a homologação depende de geração real. Gerencie em Vozes IA.' : 'Instalação e remoção opcionais em Vozes IA (modelo ajustado para português do Brasil, MIT). O editor funciona sem ele.', fallback: 'Qwen3-TTS, gravação humana, importação de áudio e TTS Windows continuam disponíveis.' });
      }
      case 'mcp_server': {
        const launcher = resolveMcpLauncherBinary();
        const stdioScript = launcher.stdioScriptPath;
        let TOOL_DEFINITIONS = null;
        try { TOOL_DEFINITIONS = require('../mcp/surface').PUBLIC_TOOL_DEFINITIONS; } catch { TOOL_DEFINITIONS = require('../mcp/tools').TOOL_DEFINITIONS; }
        const toolCount = Array.isArray(TOOL_DEFINITIONS) ? TOOL_DEFINITIONS.length : 0;
        const hasExe = Boolean(launcher.path);
        const hasStdioJs = fs.existsSync(stdioScript);
        const sha256 = hasExe ? await this._getCachedSha(launcher.path, !quick) : null;
        const ok = toolCount > 0 && (hasExe || hasStdioJs);

        return this._normalizeEntry({
          id: 'mcp_server',
          name: 'Servidor MCP (HTTP + stdio)',
          requiredVersion: '1.0.0',
          detectedVersion: `v1.0.0 (${toolCount} ferramentas)`,
          architecture: process.arch,
          expectedPath: launcher.expectedPath,
          resolvedPath: hasExe ? launcher.path : stdioScript,
          sourceTier: hasExe ? launcher.sourceTier : (runtimeDir ? 'bundled' : 'fallback'),
          sha256,
          status: ok ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: ok,
          details: hasExe
            ? `Streamable HTTP (/mcp) + launcher nativo creative-studio-mcp.exe (${toolCount} ferramentas)`
            : `Streamable HTTP (/mcp) + stdio Node ativo (${toolCount} ferramentas); launcher .exe nativo não compilado neste ambiente`,
          fallback: 'Transporte Node stdio (node src/mcp/stdio.js) e HTTP /mcp sempre ativos.',
          optional: false
        });
      }

      case 'storage_engine': {
        const dirs = getDesktopDirectories();
        const settings = getDesktopSettings();
        const projectsDir = settings.projectsDir || path.join(STORAGE_ROOT, 'projects');
        let writable = false;
        let errMsg = null;
        try {
          fs.mkdirSync(STORAGE_ROOT, { recursive: true });
          fs.mkdirSync(DB_DIR, { recursive: true });
          fs.mkdirSync(projectsDir, { recursive: true });
          const probeFile = path.join(STORAGE_ROOT, `.write-probe-${process.pid}.tmp`);
          fs.writeFileSync(probeFile, 'ok', 'utf8');
          fs.unlinkSync(probeFile);
          writable = true;
        } catch (err) {
          errMsg = err.message;
        }
        const freeBytes = getDiskFreeBytes(STORAGE_ROOT);
        const receipt = migrationService.readReceipt(STORAGE_ROOT);
        const freeGb = freeBytes !== null ? (freeBytes / (1024 * 1024 * 1024)).toFixed(1) : '?';

        return this._normalizeEntry({
          id: 'storage_engine',
          name: 'Armazenamento & Workspace',
          requiredVersion: 'schema v2',
          detectedVersion: 'schema v2',
          architecture: process.arch,
          expectedPath: dirs.workspaceDir,
          resolvedPath: STORAGE_ROOT,
          sourceTier: STORAGE_ROOT.toLowerCase().startsWith(appDataDir.toLowerCase()) ? 'managed' : 'external_configured',
          sha256: null,
          status: writable ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: writable,
          details: writable
            ? `Workspace gravável (${freeGb} GB livres)${receipt ? '; migração desktop verificada' : ''}`
            : `Workspace sem permissão de escrita: ${errMsg}`,
          fallback: 'Armazenamento local em JSON + arquivos de projeto isolados.',
          optional: false
        });
      }

      case 'webview2': {
        const wv = capabilities.webview2 || detectWebView2();
        return this._normalizeEntry({
          id: 'webview2',
          name: 'Microsoft Edge WebView2 Runtime',
          requiredVersion: '>=100.0',
          detectedVersion: wv.version || null,
          architecture: process.arch,
          expectedPath: 'HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
          resolvedPath: wv.registryKey || null,
          sourceTier: wv.available ? 'system_discovered' : 'none',
          sha256: null,
          status: wv.available ? 'available_compatible' : 'not_installed',
          lastVerifiedAt: now,
          functionalCheckPassed: Boolean(wv.available),
          details: wv.available
            ? `WebView2 Runtime ${wv.version} detectado no Registro do Windows`
            : 'WebView2 Runtime não detectado no Registro',
          fallback: 'O servidor HTTP local permite abrir a interface em qualquer navegador em http://127.0.0.1.',
          optional: false
        });
      }

      case 'blender': {
        const bl = capabilities.blender?.path ? capabilities.blender : discoverBlender();
        let blVer = null;
        if (bl.path && !quick) {
          try {
            const r = spawnSync(bl.path, ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
            if (r.status === 0) blVer = (r.stdout || '').split(/\r?\n/)[0]?.trim() || null;
          } catch {}
        }
        const sha256 = bl.path ? await this._getCachedSha(bl.path, !quick) : null;
        return this._normalizeEntry({
          id: 'blender',
          name: 'Blender 3D (Opcional)',
          requiredVersion: 'Opcional (>=3.6)',
          detectedVersion: blVer || (bl.available ? 'Instalado' : null),
          architecture: process.arch,
          expectedPath: bl.expectedPath,
          resolvedPath: bl.path,
          sourceTier: bl.available ? bl.sourceTier : 'none',
          sha256,
          status: bl.available ? 'available_compatible' : 'optional_disabled',
          lastVerifiedAt: now,
          functionalCheckPassed: Boolean(bl.available),
          details: bl.available
            ? `Blender disponível em ${bl.path}`
            : 'Integração opcional desativada (motor 3D Three.js/HyperFrames interno continua disponível)',
          fallback: 'Motion graphics 2D/3D em Canvas/Three.js e FFmpeg operam normalmente sem Blender.',
          optional: true
        });
      }

      default:
        throw Object.assign(new Error(`Componente desconhecido: ${id}`), { statusCode: 404, code: 'UNKNOWN_COMPONENT' });
    }
  }

  _buildSummary(manifest) {
    let ready = 0;
    let warnings = 0;
    let failed = 0;
    for (const item of manifest) {
      if (item.status === 'available_compatible') {
        ready++;
      } else if (
        item.status === 'optional_disabled' ||
        item.status === 'requires_download' ||
        item.status === 'downloading' ||
        item.status === 'installed_pending_verification' ||
        item.status === 'available_incompatible'
      ) {
        warnings++;
      } else {
        if (item.optional) warnings++;
        else failed++;
      }
    }
    return {
      total: manifest.length,
      ready,
      warnings,
      failed
    };
  }

  async verifyAll({ quick = false, inline = false, caps: capsOverride = null } = {}) {
    if (quick) {
      // Refresh quickly if no cached manifest or older than 20s
      if (this.lastManifest && this.lastCheckedAt && Date.now() - Date.parse(this.lastCheckedAt) < 20000) {
        // Still update whisper_models live if downloading
        const updated = await Promise.all(
          this.lastManifest.map(m => (m.id === 'whisper_models' ? this._checkComponent('whisper_models', { quick: true }) : Promise.resolve(m)))
        );
        this.lastManifest = updated;
        return {
          ok: true,
          manifest: updated,
          summary: this._buildSummary(updated),
          lastCheckedAt: this.lastCheckedAt
        };
      }
      // A verificação rápida faz ~2,6 s de spawnSync (versões de node/ffprobe/python/blender…): roda numa
      // worker thread para não congelar o event loop (boot, SSE, edição). `inline` = já estamos na worker.
      if (offThread(inline)) return this._verifyInWorker({ quick: true, caps: await getToolCapabilitiesAsync().catch(() => null) });
    } else if (offThread(inline)) {
      // A completa (Verificar em Motores, diagnóstico) refaz a descoberta (~8 s) e roda versões, filtros, o teste
      // do NVENC e o SHA dos executáveis: na thread do servidor, a interface parava 7–10 s. A descoberta vai para a
      // worker do tool-locator, as checagens para a de dependências.
      return this._verifyInWorker({ quick: false, caps: await getToolCapabilitiesAsync(true) });
    } else if (!capsOverride) {
      invalidateToolCache();
    }

    const caps = capsOverride || getToolCapabilities(!quick);
    const manifest = [];
    for (const id of COMPONENT_IDS) {
      manifest.push(await this._checkComponent(id, { quick, caps }));
    }

    this.lastManifest = manifest;
    this.lastCheckedAt = new Date().toISOString();

    return {
      ok: true,
      manifest,
      summary: this._buildSummary(manifest),
      lastCheckedAt: this.lastCheckedAt
    };
  }

  /**
   * Roda as checagens em dependency-check-worker.js. Sem componentId: o manifesto inteiro (rápido ou completo);
   * com ele, só esse componente (completo). Pedidos iguais em andamento são um só. Os modelos Whisper são
   * checados de novo aqui: o andamento do download fica na memória desta thread.
   */
  _verifyInWorker({ quick, caps, componentId = null }) {
    const key = componentId ? `component:${componentId}` : (quick ? 'quick' : 'full');
    this._workers = this._workers || new Map();
    if (this._workers.has(key)) return this._workers.get(key);
    const { Worker } = require('node:worker_threads');
    const limit = quick ? 60 : 120;
    const run = new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'dependency-check-worker.js'), { workerData: { quick, caps, componentId, sha: [...this.shaCache] } });
      let settled = false;
      const timer = setTimeout(() => { worker.terminate(); reject(new Error(`Verificação de dependências excedeu ${limit} s`)); }, limit * 1000);
      worker.once('message', msg => {
        settled = true; clearTimeout(timer);
        if (!msg?.ok) return reject(Object.assign(new Error(msg?.error || 'Falha na verificação de dependências'), msg?.code ? { code: msg.code, statusCode: msg.statusCode } : {}));
        for (const [k, v] of msg.sha || []) this.shaCache.set(k, v);
        resolve(msg);
      });
      worker.once('error', err => { settled = true; clearTimeout(timer); reject(err); });
      worker.once('exit', code => { if (!settled) { clearTimeout(timer); reject(new Error(`Verificação de dependências terminou (${code})`)); } });
    }).then(async msg => {
      if (componentId) return { component: msg.component };
      const manifest = await Promise.all(msg.manifest.map(m => (m.id === 'whisper_models' ? this._checkComponent('whisper_models', { quick, caps }) : m)));
      this.lastManifest = manifest;
      this.lastCheckedAt = msg.lastCheckedAt;
      return { ok: true, manifest, summary: this._buildSummary(manifest), lastCheckedAt: msg.lastCheckedAt };
    }).finally(() => { this._workers.delete(key); });
    this._workers.set(key, run);
    return run;
  }

  async verifyComponent(id) {
    if (!COMPONENT_IDS.includes(id)) throw Object.assign(new Error(`Componente desconhecido: ${id}`), { statusCode: 404, code: 'UNKNOWN_COMPONENT' });
    let component;
    if (MAIN_THREAD_COMPONENTS.has(id)) {
      component = await this._checkComponent(id, { quick: false, caps: await getToolCapabilitiesAsync().catch(() => null) });
    } else if (offThread()) {
      component = (await this._verifyInWorker({ quick: false, caps: await getToolCapabilitiesAsync(true), componentId: id })).component;
    } else {
      invalidateToolCache();
      component = await this._checkComponent(id, { quick: false, caps: getToolCapabilities(true) });
    }
    if (!this.lastManifest) {
      await this.verifyAll({ quick: true });
    }
    const nextManifest = (this.lastManifest || []).map(m => (m.id === id ? component : m));
    this.lastManifest = nextManifest;
    this.lastCheckedAt = new Date().toISOString();
    return {
      ok: true,
      component,
      manifest: nextManifest,
      summary: this._buildSummary(nextManifest),
      lastCheckedAt: this.lastCheckedAt
    };
  }

  async runFullDiagnostics() {
    const verified = await this.verifyAll({ quick: false });
    const dirs = getDesktopDirectories();
    const settings = getDesktopSettings();
    const recommendations = [];

    for (const item of verified.manifest) {
      if (item.status === 'requires_download') {
        // Recurso opcional ainda não baixado (vozes IA) não é problema: o editor funciona sem ele. Antes, as duas
        // vozes viravam duas vezes "Baixe o modelo Whisper" com o Whisper já instalado.
        if (item.optional) continue;
        recommendations.push({
          componentId: item.id,
          severity: 'warning',
          message: item.id === 'whisper_models'
            ? 'Baixe o modelo Whisper "small" (~484 MB) para habilitar legendas e transcrição automática offline.'
            : `${item.name}: ${item.details}`
        });
      } else if (item.status === 'not_installed' || item.status === 'failed' || item.status === 'available_incompatible') {
        recommendations.push({
          componentId: item.id,
          severity: item.optional ? 'info' : 'error',
          message: `${item.name}: ${item.details}`
        });
      }
    }

    const ffItem = verified.manifest.find(m => m.id === 'ffmpeg');
    if (ffItem && !ffItem.metadata?.encoders?.h264_nvenc_functional && ffItem.status === 'available_compatible') {
      recommendations.push({
        componentId: 'ffmpeg',
        severity: 'info',
        message: 'Codificação GPU NVENC indisponível nesta máquina; renderizações usarão libx264 (CPU) automaticamente.'
      });
    }

    const diagnostics = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      desktopMode: process.env.CREATIVE_STUDIO_DESKTOP === '1' || Boolean(getRuntimeDir()),
      installDir: getInstallDir(),
      runtimeDir: getRuntimeDir(),
      appDataDir: dirs.appDataDir,
      storageRoot: STORAGE_ROOT,
      diskFreeBytes: getDiskFreeBytes(STORAGE_ROOT),
      whisperDefaultModel: settings.whisperDefaultModel || 'small',
      migrationReceipt: migrationService.readReceipt(STORAGE_ROOT),
      recommendations
    };

    return {
      ok: true,
      diagnostics,
      manifest: verified.manifest,
      summary: verified.summary,
      lastCheckedAt: verified.lastCheckedAt
    };
  }

  async repairComponent(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw Object.assign(new Error('componentId é obrigatório'), { statusCode: 400, code: 'INVALID_COMPONENT' });
    }

    let actionTaken = 'reverify';
    let message = 'Componente revalidado.';

    if (cleanId === 'storage_engine') {
      const dirs = getDesktopDirectories();
      const settings = getDesktopSettings();
      for (const d of [
        dirs.appDataDir,
        dirs.configDir,
        dirs.workspaceDir,
        dirs.modelsDir,
        dirs.toolsDir,
        dirs.cacheDir,
        dirs.logsDir,
        settings.projectsDir,
        settings.assetsDir,
        settings.exportsDir
      ]) {
        if (d) fs.mkdirSync(d, { recursive: true });
      }
      actionTaken = 'recreated_directories';
      message = 'Diretórios de AppData e Workspace recriados e validados.';
    } else if (cleanId === 'whisper_models') {
      const modelsDir = whisperModelManager.getModelsDir();
      fs.mkdirSync(modelsDir, { recursive: true });
      const list = whisperModelManager.listModels();
      const hasReady = list.models.some(m => m.status === 'ready');
      if (!hasReady) {
        const defaultId = list.defaultModel || 'small';
        whisperModelManager.startDownload(defaultId);
        actionTaken = 'started_model_download';
        message = `Download do modelo padrão "${defaultId}" iniciado.`;
      } else {
        actionTaken = 'rescanned_models';
        message = 'Cache de modelos Whisper reescaneado com sucesso.';
      }
    } else {
      invalidateToolCache();
      actionTaken = 'rediscovered_toolchain';
      message = `Busca em todas as camadas (empacotado/AppData/configurado/sistema) reexecutada para ${cleanId}.`;
    }

    const res = await this.verifyComponent(cleanId);
    return {
      ok: true,
      repaired: res.component.status === 'available_compatible' || res.component.status === 'downloading',
      actionTaken,
      message,
      ...res
    };
  }

  _getStoragePaths() {
    const dirs = getDesktopDirectories();
    const settings = getDesktopSettings();
    const projectsDir = storage.getProjectsDir() || settings.projectsDir || path.join(STORAGE_ROOT, 'projects');
    const assetsDir = settings.assetsDir || path.join(STORAGE_ROOT, 'assets');
    const exportsDir = settings.exportsDir || path.join(STORAGE_ROOT, 'exports');
    const cacheDir = settings.cacheDir || dirs.cacheDir;
    const modelsDir = whisperModelManager.getModelsDir();
    return {
      appDataDir: dirs.appDataDir,
      configDir: dirs.configDir,
      toolsDir: dirs.toolsDir,
      storageRoot: STORAGE_ROOT,
      backupsDir: BACKUPS_DIR,
      projectsDir,
      assetsDir,
      exportsDir,
      cacheDir,
      logsDir: dirs.logsDir,
      modelsDir
    };
  }

  async getStorageUsage() {
    const paths = this._getStoragePaths();
    const inventory = storageInventoryPaths(paths);
    const categories = {
      projectMedia: { label: 'Mídias dos projetos', protected: true },
      projectData: { label: 'Dados dos projetos', protected: true },
      assets: { label: 'Bibliotecas e mídias compartilhadas', protected: true },
      proxies: { label: 'Prévias e formas de onda', cleanable: true },
      thumbnails: { label: 'Miniaturas', cleanable: true },
      analysisCache: { label: 'Cache de análise', cleanable: true },
      tempRenders: { label: 'Renders temporários', cleanable: true },
      exports: { label: 'Exportações', cleanable: true, requiresConfirmFlag: 'confirmExports' },
      backups: { label: 'Backups e revisões', cleanable: true, requiresConfirmFlag: 'confirmBackups' },
      modelsAndDeps: { label: 'Modelos e ferramentas locais', protected: true },
      optionalComponents: { label: 'Motores e modelos opcionais', protected: true },
      runtime: { label: 'Runtime do Phanes', protected: true },
      logs: { label: 'Logs', protected: true },
      appData: { label: 'Configurações e outros dados', protected: true }
    };
    for (const [key, category] of Object.entries(categories)) {
      category.key = key;
      category.bytes = 0;
      category.fileCount = 0;
      category.protected ??= false;
      category.cleanable ??= false;
    }
    const projectFields = {
      projectMedia: 'mediaBytes', projectData: 'dataBytes', proxies: 'proxiesBytes',
      thumbnails: 'thumbnailsBytes', analysisCache: 'analysisBytes', tempRenders: 'tempBytes',
      exports: 'exportsBytes', backups: 'backupsBytes'
    };
    const projectMeta = new Map(storage.listProjects().map(project => [project.id, project]));
    const projects = new Map();
    const rowFor = (id, meta) => ({
      id, title: meta?.title || id, updatedAt: meta?.updatedAt || null,
      missingMediaCount: Array.isArray(meta?.missingMediaFiles) ? meta.missingMediaFiles.length : Number(Boolean(meta?.missingMedia)),
      totalBytes: 0, ...Object.fromEntries(Object.values(projectFields).map(field => [field, 0]))
    });
    for (const [id, meta] of projectMeta) projects.set(id, rowFor(id, meta));
    let workspaceBytes = 0;
    let projectsBytes = 0;
    let modelsBytes = 0;
    let toolsBytes = 0;

    const unreadable = await scanStorage(inventory, categories, item => {
      const category = categories[item.key];
      category.bytes += item.bytes;
      category.fileCount++;
      if (isWithin(item.full, inventory.storageRoot)) workspaceBytes += item.bytes;
      if (isWithin(item.full, inventory.projectsDir)) projectsBytes += item.bytes;
      if ([inventory.modelsDir, inventory.modelRoot].some(dir => isWithin(item.full, dir))) modelsBytes += item.bytes;
      if (isWithin(item.full, inventory.toolsDir)) toolsBytes += item.bytes;
      if (!item.projectId) return;
      if (!projects.has(item.projectId)) projects.set(item.projectId, rowFor(item.projectId, projectMeta.get(item.projectId)));
      const project = projects.get(item.projectId);
      project.totalBytes += item.bytes;
      project[projectFields[item.key]] += item.bytes;
    });

    return {
      ok: true,
      paths,
      categories,
      projectsBreakdown: [...projects.values()].sort((a, b) => b.totalBytes - a.totalBytes),
      usage: {
        totalBytes: Object.values(categories).reduce((sum, entry) => sum + entry.bytes, 0),
        workspaceBytes, projectsBytes, modelsBytes, toolsBytes,
        exportsBytes: categories.exports.bytes,
        cacheBytes: categories.analysisCache.bytes + categories.tempRenders.bytes,
        backupsBytes: categories.backups.bytes,
        logsBytes: categories.logs.bytes,
        unreadable,
        diskFreeBytes: getDiskFreeBytes(paths.storageRoot)
      }
    };
  }

  async _collectCleanupTargets(options = {}) {
    const paths = this._getStoragePaths();
    const inventory = storageInventoryPaths(paths);
    const selectedCategories = new Set(
      Array.isArray(options.categories)
        ? options.categories
        : ['tempRenders', 'analysisCache', 'thumbnails']
    );
    const projectFilter = Array.isArray(options.projectIds) && options.projectIds.length
      ? new Set(options.projectIds)
      : null;

    const activeJobs = (storage.getState().jobs || []).filter(j => ['running', 'queued'].includes(j?.status));
    const activeProjectSet = new Set([
      ...(Array.isArray(options.activeProjectIds) ? options.activeProjectIds : []),
      ...activeJobs.map(j => j.projectId).filter(Boolean)
    ]);

    const targets = [];
    const blockedCategories = [];
    const skippedActiveProjects = new Set();

    // Never allow deletion of protected categories
    if (selectedCategories.has('projectMedia')) {
      blockedCategories.push({ category: 'projectMedia', reason: 'Mídias originais de projetos nunca podem ser apagadas como cache.' });
    }
    if (selectedCategories.has('modelsAndDeps')) {
      blockedCategories.push({ category: 'modelsAndDeps', reason: 'Modelos e ferramentas locais são protegidos.' });
    }
    for (const category of ['projectData', 'assets', 'optionalComponents', 'runtime', 'logs', 'appData']) {
      if (selectedCategories.has(category)) blockedCategories.push({ category, reason: 'Categoria protegida da limpeza automática.' });
    }
    if (selectedCategories.has('exports') && options.confirmExports !== true) {
      blockedCategories.push({ category: 'exports', reason: 'Requer autorização explícita (confirmExports: true) para remover exportações.' });
    }
    if (selectedCategories.has('backups') && options.confirmBackups !== true) {
      blockedCategories.push({ category: 'backups', reason: 'Requer autorização explícita (confirmBackups: true) para limpar backups/revisões.' });
    }

    const seenTargetPaths = new Set();
    const addFileTarget = async (category, projectId, filePath, reason) => {
      try {
        const resolved = path.resolve(filePath);
        const dedupKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (seenTargetPaths.has(dedupKey)) return;
        const st = await fsp.lstat(resolved);
        if (!st.isFile() || classifyStorageFile(inventory, await fsp.realpath(resolved)).key !== category) return;
        seenTargetPaths.add(dedupKey);
        targets.push({ category, projectId: projectId || null, path: filePath, bytes: st.size, reason });
      } catch {}
    };

    const addFilesRecursive = async (category, projectId, dirPath, predicate, reason, depth = 0) => {
      if (!dirPath || depth > 10 || !fs.existsSync(dirPath)) return;
      let entries = [];
      try { entries = await fsp.readdir(dirPath, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dirPath, e.name);
        if (e.isDirectory()) {
          await addFilesRecursive(category, projectId, full, predicate, reason, depth + 1);
        } else if (e.isFile()) {
          if (predicate && !predicate(e.name, full)) continue;
          await addFileTarget(category, projectId, full, reason);
        }
      }
    };

    if (fs.existsSync(paths.projectsDir)) {
      let projDirs = [];
      try { projDirs = await fsp.readdir(paths.projectsDir, { withFileTypes: true }); } catch {}
      for (const d of projDirs) {
        if (!d.isDirectory()) continue;
        const pid = d.name;
        const projBase = path.join(paths.projectsDir, pid);

        if (pid.startsWith('.import-staging-')) {
          if (selectedCategories.has('tempRenders')) {
            await addFilesRecursive('tempRenders', pid, projBase, null, 'Pasta temporária de importação');
          }
          continue;
        }
        if (projectFilter && !projectFilter.has(pid)) continue;
        if (activeProjectSet.has(pid)) {
          skippedActiveProjects.add(pid);
          continue;
        }

        if (selectedCategories.has('tempRenders')) {
          await addFilesRecursive('tempRenders', pid, path.join(projBase, 'temp'), null, 'Render temporário');
          await addFilesRecursive('tempRenders', pid, projBase, (name, full) => {
            if (!/\.(tmp|part|ppm|rgba)$/i.test(name)) return false;
            const rel = path.relative(projBase, full).replace(/\\/g, '/');
            return rel !== 'temp' && !rel.startsWith('temp/');
          }, 'Arquivo temporário de gravação/render');
        }
        if (selectedCategories.has('thumbnails')) {
          await addFilesRecursive('thumbnails', pid, path.join(projBase, 'proxies', 'thumbs'), null, 'Miniatura em cache');
          await addFilesRecursive('thumbnails', pid, path.join(projBase, 'proxies', 'storyboard'), null, 'Storyboard em cache');
        }
        if (selectedCategories.has('proxies')) {
          await addFilesRecursive('proxies', pid, path.join(projBase, 'proxies'), (name, full) => {
            const rel = path.relative(path.join(projBase, 'proxies'), full).replace(/\\/g, '/');
            return !rel.startsWith('thumbs/') && !rel.startsWith('storyboard/') && !/\.(tmp|part|ppm|rgba)$/i.test(name);
          }, 'Proxy / Waveform regenerável');
        }
        if (selectedCategories.has('analysisCache')) {
          // NEVER remove media-index.json
          await addFilesRecursive('analysisCache', pid, path.join(projBase, 'analysis'), (name, full) => name !== 'media-index.json' && !name.endsWith('.tmp') && !path.relative(path.join(projBase, 'analysis'), full).replace(/\\/g, '/').startsWith('narrations/'), 'Cache de análise do projeto');
        }
        if (selectedCategories.has('exports') && options.confirmExports === true) {
          await addFilesRecursive('exports', pid, path.join(projBase, 'exports'), name => !/\.(tmp|part)$/i.test(name), 'Exportação de projeto autorizada');
          await addFilesRecursive('exports', pid, path.join(projBase, 'outputs'), name => !/\.(tmp|part)$/i.test(name), 'Exportação legada autorizada');
        }
        if (selectedCategories.has('backups') && options.confirmBackups === true) {
          // Keep newest 10 revisions per project
          const revDir = path.join(projBase, 'timeline', 'revisions');
          if (fs.existsSync(revDir)) {
            const revs = [];
            for (const name of fs.readdirSync(revDir)) {
              const m = /^revision-(\d+)\.json$/.exec(name);
              if (m) revs.push({ num: +m[1], full: path.join(revDir, name) });
            }
            revs.sort((a, b) => b.num - a.num);
            for (const rev of revs.slice(10)) {
              if (rev.num === 1) continue;
              await addFileTarget('backups', pid, rev.full, 'Revisão antiga de timeline (>10 mais recentes)');
            }
          }
          // Prune only non-manual snapshots beyond the newest 5
          const snapDir = path.join(projBase, 'timeline', 'snapshots');
          if (fs.existsSync(snapDir)) {
            const autos = [];
            for (const name of fs.readdirSync(snapDir)) {
              if (!name.endsWith('.json')) continue;
              const full = path.join(snapDir, name);
              try {
                const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
                if (parsed?.kind !== 'manual') {
                  autos.push({ createdAt: parsed.createdAt || '', full });
                }
              } catch {}
            }
            autos.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
            for (const a of autos.slice(5)) {
              await addFileTarget('backups', pid, a.full, 'Snapshot automático excedente (>5 mais recentes)');
            }
          }
        }
      }
    }

    if (!projectFilter) {
      if (selectedCategories.has('tempRenders')) {
        await addFilesRecursive('tempRenders', null, paths.exportsDir, isRenderIntermediate, 'Exportação temporária');
      }
      if (selectedCategories.has('analysisCache') && fs.existsSync(paths.cacheDir)) {
        await addFilesRecursive('analysisCache', null, paths.cacheDir, null, 'Cache global do aplicativo');
      }
      if (selectedCategories.has('exports') && options.confirmExports === true && fs.existsSync(paths.exportsDir)) {
        await addFilesRecursive('exports', null, paths.exportsDir, name => !/\.(tmp|part)$/i.test(name), 'Exportação global autorizada');
      }
      if (selectedCategories.has('backups') && options.confirmBackups === true && fs.existsSync(paths.backupsDir)) {
        const stateBackups = fs.readdirSync(paths.backupsDir)
          .filter(f => /^state-backup-.*\.json$/i.test(f))
          .sort()
          .reverse();
        for (const f of stateBackups.slice(5)) {
          await addFileTarget('backups', null, path.join(paths.backupsDir, f), 'Backup periódico antigo de estado (>5 mais recentes)');
        }
      }
    }

    const byCategory = {};
    for (const t of targets) {
      if (!byCategory[t.category]) byCategory[t.category] = { files: 0, bytes: 0 };
      byCategory[t.category].files++;
      byCategory[t.category].bytes += t.bytes;
    }

    const totalBytesToFree = targets.reduce((acc, t) => acc + t.bytes, 0);
    return {
      targets,
      byCategory,
      totalBytesToFree,
      totalFilesToDelete: targets.length,
      blockedCategories,
      skippedActiveProjects: [...skippedActiveProjects]
    };
  }

  async previewStorageCleanup(options = {}) {
    const plan = await this._collectCleanupTargets(options);
    return {
      ok: true,
      dryRun: true,
      totalBytesToFree: plan.totalBytesToFree,
      totalFilesToDelete: plan.totalFilesToDelete,
      byCategory: plan.byCategory,
      blockedCategories: plan.blockedCategories,
      skippedActiveProjects: plan.skippedActiveProjects,
      sampleFiles: plan.targets.slice(0, 60).map(t => ({
        category: t.category,
        projectId: t.projectId,
        name: path.basename(t.path),
        path: t.path,
        bytes: t.bytes,
        reason: t.reason
      }))
    };
  }

  async executeStorageCleanup(options = {}) {
    const plan = await this._collectCleanupTargets(options);
    let bytesFreed = 0;
    let filesRemoved = 0;
    const byCategory = {};

    for (const item of plan.targets) {
      try {
        if (!fs.existsSync(item.path)) continue;
        await fsp.rm(item.path, { force: true });
        bytesFreed += item.bytes;
        filesRemoved++;
        if (!byCategory[item.category]) byCategory[item.category] = { files: 0, bytes: 0 };
        byCategory[item.category].files++;
        byCategory[item.category].bytes += item.bytes;
      } catch {}
    }

    // Remove empty leftover staging directories if any
    const paths = this._getStoragePaths();
    if (fs.existsSync(paths.projectsDir)) {
      try {
        for (const d of fs.readdirSync(paths.projectsDir, { withFileTypes: true })) {
          if (d.isDirectory() && d.name.startsWith('.import-staging-')) {
            const p = path.join(paths.projectsDir, d.name);
            if (fs.readdirSync(p).length === 0) fs.rmSync(p, { recursive: true, force: true });
          }
        }
      } catch {}
    }

    const storageAfter = await this.getStorageUsage();
    storage.recordAudit({
      client: options.client || 'user',
      transport: 'internal',
      tool: 'storage_cleanup',
      projectId: null,
      status: 'ok',
      summary: `Limpeza segura executada: ${filesRemoved} arquivo(s), ${bytesFreed} bytes liberados`
    });

    return {
      ok: true,
      bytesFreed,
      filesRemoved,
      byCategory,
      blockedCategories: plan.blockedCategories,
      skippedActiveProjects: plan.skippedActiveProjects,
      usage: storageAfter.usage,
      categories: storageAfter.categories,
      projectsBreakdown: storageAfter.projectsBreakdown
    };
  }

  async clearCache(options = {}) {
    return this.executeStorageCleanup({
      categories: Array.isArray(options.categories) && options.categories.length
        ? options.categories
        : ['tempRenders', 'analysisCache'],
      ...options
    });
  }
}

const dependencyManager = new DependencyManager();

module.exports = {
  DependencyManager,
  dependencyManager,
  VALID_STATUSES
};
