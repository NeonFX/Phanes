'use strict';
// Pastas e configurações do aplicativo desktop (config/desktop-settings.json, runtime-endpoint.json) e validação de
// pastas escolhidas pelo usuário. Não depende do estado do estúdio.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  getAppDataDir,
  getDesktopConfigDir,
  getDesktopSettingsPath,
  invalidateToolCache
} = require('../../integrations/tool-locator');
const { STORAGE_ROOT, PROJECTS_DIR } = require('./storage-paths');
const { sweepStaleTempFiles, writeFileDurableSync } = require('./atomic-fs');

function getRuntimeEndpointPath() {
  return path.join(getDesktopConfigDir(), 'runtime-endpoint.json');
}

function getDesktopDirectories() {
  const appDataDir = getAppDataDir();
  return {
    appDataDir,
    configDir: path.join(appDataDir, 'config'),
    workspaceDir: path.join(appDataDir, 'workspace'),
    modelsDir: path.join(appDataDir, 'models', 'whisper'),
    toolsDir: path.join(appDataDir, 'tools'),
    cacheDir: path.join(appDataDir, 'cache'),
    logsDir: path.join(appDataDir, 'logs')
  };
}

/**
 * Pasta padrão das exportações. No app instalado (pasta de dados padrão do usuário), Vídeos\Phanes: a pasta de dados
 * fica em AppData, que o Explorer esconde, e quem escolhe apagar os dados ao desinstalar perderia os vídeos prontos.
 * Em testes e no servidor de desenvolvimento (outra pasta de dados), continua dentro do workspace.
 */
function defaultExportsDir() {
  const inWorkspace = path.join(STORAGE_ROOT, 'exports');
  if (process.platform !== 'win32' || process.env.CREATIVE_STUDIO_DESKTOP !== '1') return inWorkspace;
  const standard = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'CreativeStudio');
  if (path.resolve(getAppDataDir()).toLowerCase() !== path.resolve(standard).toLowerCase()) return inWorkspace;
  const videos = path.join(os.homedir(), 'Videos');
  return fs.existsSync(videos) ? path.join(videos, 'Phanes') : inWorkspace;
}

function defaultDesktopSettings() {
  const dirs = getDesktopDirectories();
  return {
    projectsDir: PROJECTS_DIR,
    assetsDir: path.join(STORAGE_ROOT, 'assets'),
    cacheDir: dirs.cacheDir,
    exportsDir: defaultExportsDir(),
    whisperDefaultModel: 'small',
    whisperDevice: 'auto',
    whisperVocabulary: '',
    whisperAliases: {},
    blenderPath: '',
    onboardingCompleted: false,
    windowBounds: null,
    externalToolPaths: {
      ffmpeg: '',
      ffprobe: '',
      python: '',
      node: '',
      blender: ''
    }
  };
}

function getDesktopSettings() {
  const defaults = defaultDesktopSettings();
  const settingsPath = getDesktopSettingsPath();
  sweepStaleTempFiles(path.dirname(settingsPath));
  let raw = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') raw = parsed;
    }
  } catch {}

  const merged = {
    ...defaults,
    ...raw,
    externalToolPaths: {
      ...defaults.externalToolPaths,
      ...(raw.externalToolPaths && typeof raw.externalToolPaths === 'object' ? raw.externalToolPaths : {})
    }
  };
  if (!merged.blenderPath && merged.externalToolPaths.blender) merged.blenderPath = merged.externalToolPaths.blender;
  return merged;
}

function isValidWindowsPathSyntax(raw) {
  if (process.platform !== 'win32') return true;
  if (/^\\\\[^?]/.test(raw)) return false;
  let rest = raw.replace(/^\\\\\?\\/, '');
  if (/^[A-Za-z]:/.test(rest)) {
    rest = rest.slice(2);
  }
  return !/[<>:"|?*]/.test(rest);
}

function validateDirectory(dirPath, { createIfMissing = false } = {}) {
  const raw = String(dirPath ?? '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || !isValidWindowsPathSyntax(raw)) {
    throw Object.assign(new Error('Caminho de pasta inválido.'), {
      statusCode: 400,
      code: 'INVALID_DIRECTORY_PATH'
    });
  }
  const resolved = path.resolve(raw);

  if (fs.existsSync(resolved)) {
    let st;
    try {
      st = fs.statSync(resolved);
    } catch (err) {
      const isPerm = ['EACCES', 'EPERM'].includes(err.code);
      throw Object.assign(new Error(`Não foi possível acessar a pasta: ${resolved}`), {
        statusCode: isPerm ? 403 : 400,
        code: 'DIR_ACCESS_ERROR'
      });
    }
    if (!st.isDirectory()) {
      throw Object.assign(new Error(`O caminho aponta para um arquivo, não para uma pasta: ${resolved}`), {
        statusCode: 400,
        code: 'NOT_A_DIRECTORY'
      });
    }
  } else {
    if (!createIfMissing) {
      throw Object.assign(new Error(`A pasta não existe: ${resolved}`), {
        statusCode: 400,
        code: 'DIR_NOT_FOUND'
      });
    }
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (err) {
      const isPerm = ['EACCES', 'EPERM', 'EROFS'].includes(err.code);
      throw Object.assign(
        new Error(
          isPerm
            ? `Sem permissão para criar a pasta: ${resolved}`
            : `Não foi possível criar a pasta (verifique a unidade e o caminho): ${resolved}`
        ),
        { statusCode: isPerm ? 403 : 400, code: isPerm ? 'DIR_NOT_WRITABLE' : 'DIR_CREATE_FAILED' }
      );
    }
  }

  const probeFile = path.join(
    resolved,
    `.cs-perm-check-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
  } catch (err) {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {}
    const isPerm = ['EACCES', 'EPERM', 'EROFS'].includes(err.code);
    throw Object.assign(new Error(`A pasta não possui permissão de gravação: ${resolved}`), {
      statusCode: isPerm ? 403 : 400,
      code: 'DIR_NOT_WRITABLE'
    });
  }

  let existingEntries = 0;
  try {
    existingEntries = fs.readdirSync(resolved).length;
  } catch {}

  return {
    ok: true,
    path: resolved,
    writable: true,
    exists: true,
    existingEntries
  };
}

function checkDirectoryWritable(dirPath) {
  const raw = String(dirPath ?? '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || !isValidWindowsPathSyntax(raw)) {
    return { writable: false, resolved: null, error: 'Caminho de pasta inválido.' };
  }
  const resolved = path.resolve(raw);
  let probe = resolved;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!probe || !fs.existsSync(probe)) {
    return { writable: false, resolved, error: 'Unidade ou diretório pai não encontrado.' };
  }
  let st;
  try {
    st = fs.statSync(probe);
  } catch {
    return { writable: false, resolved, error: 'Não foi possível acessar o diretório de destino.' };
  }
  if (!st.isDirectory()) {
    return { writable: false, resolved, error: 'Um dos segmentos do caminho é um arquivo, não uma pasta.' };
  }
  const probeFile = path.join(
    probe,
    `.cs-perm-check-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    return { writable: true, resolved, error: null };
  } catch {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {}
    return { writable: false, resolved, error: 'Sem permissão de gravação na pasta de destino.' };
  }
}

function saveDesktopSettings(patch = {}) {
  if (!patch || typeof patch !== 'object') {
    throw Object.assign(new Error('Configurações inválidas'), { statusCode: 400 });
  }
  const settingsPath = getDesktopSettingsPath();
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let existingRaw = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') existingRaw = parsed;
    }
  } catch {}

  const defaults = defaultDesktopSettings();
  const next = {
    ...defaults,
    ...existingRaw,
    externalToolPaths: {
      ...defaults.externalToolPaths,
      ...(existingRaw.externalToolPaths && typeof existingRaw.externalToolPaths === 'object' ? existingRaw.externalToolPaths : {})
    }
  };

  // O que a descoberta de ferramentas lê das configurações. Só quando isto muda o cache de FFmpeg/Python/GPU é
  // refeito: fechar o "Primeiros passos" ou salvar o vocabulário apagava o cache, e a chamada seguinte do agente
  // (processo stdio novo) esperava ~11 s pela descoberta inteira.
  const toolRelevant = s => {
    const { onboardingCompleted, windowBounds, whisperVocabulary, whisperAliases, updatedAt, ...rest } = s;
    return JSON.stringify(rest);
  };
  const toolsBefore = fs.existsSync(settingsPath) ? toolRelevant(next) : null;

  const dirKeys = ['projectsDir', 'assetsDir', 'cacheDir', 'exportsDir'];
  for (const key of dirKeys) {
    if (patch[key] !== undefined) {
      const val = String(patch[key] ?? '').trim();
      const target = val || defaults[key];
      if (val && !path.isAbsolute(val)) {
        throw Object.assign(
          new Error(`Diretório inválido para "${key}": informe um caminho absoluto válido.`),
          { statusCode: 400, code: 'INVALID_SETTINGS_DIR', field: key }
        );
      }
      try {
        const checked = validateDirectory(target, { createIfMissing: true });
        next[key] = checked.path;
      } catch (err) {
        throw Object.assign(
          new Error(`Diretório inválido para "${key}": ${err.message}`),
          { statusCode: err.statusCode || 400, code: err.code || 'INVALID_SETTINGS_DIR', field: key }
        );
      }
    }
  }

  if (patch.whisperDefaultModel !== undefined) {
    next.whisperDefaultModel = String(patch.whisperDefaultModel || 'small').trim() || 'small';
  }
  if (patch.whisperDevice !== undefined) {
    const dev = String(patch.whisperDevice || 'auto').trim().toLowerCase();
    next.whisperDevice = ['auto', 'cuda', 'cpu'].includes(dev) ? dev : 'auto';
  }
  if (patch.whisperVocabulary !== undefined) {
    // nomes e termos que o usuário fala (separados por vírgula ou linha): sem repetição, até 60 termos
    const seen = new Set();
    next.whisperVocabulary = String(patch.whisperVocabulary || '').split(/[,;\n]+/).map(t => t.replace(/\s+/g, ' ').trim().slice(0, 48))
      .filter(t => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).slice(0, 60).join(', ');
  }
  if (patch.whisperAliases !== undefined) {
    // como o reconhecedor ouviu um nome → nome certo (aprendido das correções do usuário); no máximo 200
    const src = patch.whisperAliases && typeof patch.whisperAliases === 'object' ? patch.whisperAliases : {};
    next.whisperAliases = Object.fromEntries(Object.entries(src).filter(([k, v]) => k && typeof v === 'string' && v.trim()).slice(-200).map(([k, v]) => [String(k).slice(0, 60), v.trim().slice(0, 48)]));
  }
  if (patch.onboardingCompleted !== undefined) {
    next.onboardingCompleted = Boolean(patch.onboardingCompleted);
  }
  if (patch.windowBounds !== undefined) {
    next.windowBounds = patch.windowBounds;
  }
  if (patch.blenderPath !== undefined) {
    next.blenderPath = String(patch.blenderPath || '').trim();
    next.externalToolPaths.blender = next.blenderPath;
  }
  if (patch.externalToolPaths && typeof patch.externalToolPaths === 'object') {
    for (const [k, v] of Object.entries(patch.externalToolPaths)) {
      next.externalToolPaths[k] = String(v || '').trim();
    }
    if (patch.externalToolPaths.blender !== undefined && patch.blenderPath === undefined) {
      next.blenderPath = next.externalToolPaths.blender;
    }
  }

  next.updatedAt = new Date().toISOString();
  const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileDurableSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, settingsPath);
  if (toolsBefore !== toolRelevant(next)) invalidateToolCache();
  return getDesktopSettings();
}

function writeRuntimeEndpoint(info = {}) {
  const endpointPath = getRuntimeEndpointPath();
  fs.mkdirSync(path.dirname(endpointPath), { recursive: true });
  const payload = {
    ...info,
    pid: info.pid || process.pid,
    storageRoot: info.storageRoot || STORAGE_ROOT,
    appDataDir: info.appDataDir || getAppDataDir(),
    updatedAt: new Date().toISOString()
  };
  const tmp = `${endpointPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, endpointPath);
  return payload;
}

function readRuntimeEndpoint() {
  try {
    const file = getRuntimeEndpointPath();
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  getAppDataDir,
  getDesktopConfigDir,
  getDesktopSettingsPath,
  getRuntimeEndpointPath,
  getDesktopDirectories,
  getDesktopSettings,
  saveDesktopSettings,
  validateDirectory,
  checkDirectoryWritable,
  writeRuntimeEndpoint,
  readRuntimeEndpoint
};
