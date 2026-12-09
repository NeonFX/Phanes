'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
// folha de src/core/lib (só usa o Node): a regra de verify-module-graph permite
const { spawnOffThread } = require('../core/lib/off-thread-spawn');

let cachedCapabilities = null;
let capabilityDiscoveryPromise = null;

// Expensive binary/GPU/Python probes must not freeze the HTTP/UI event loop.
function getToolCapabilitiesAsync(forceRefresh = false) {
  if (cachedCapabilities && !forceRefresh) return Promise.resolve(cachedCapabilities);
  if (!forceRefresh) {
    const disk = readCapabilityDiskCache(); if (disk) { cachedCapabilities = disk; return Promise.resolve(disk); }
    // cache vencido (mais de 12 h) dos mesmos executáveis: vale já e é refeito na worker. Sem isso, a primeira
    // abertura do dia refazia a descoberta (~8 s) e quem chegasse antes dela terminar esperava ou travava a thread
    const stale = readCapabilityDiskCache({ allowStale: true });
    if (stale) { cachedCapabilities = stale; discoverInWorker().catch(() => {}); return Promise.resolve(stale); }
  }
  else { try { fs.rmSync(capabilityCacheFile(), { force: true }); } catch {} } // o worker não pode reaproveitar o disco num refresh
  return discoverInWorker();
}
function discoverInWorker() {
  if (capabilityDiscoveryPromise) return capabilityDiscoveryPromise;
  const { Worker } = require('node:worker_threads');
  capabilityDiscoveryPromise = new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'tool-discovery-worker.js'));
    let settled = false;
    const timeout = setTimeout(() => { worker.terminate(); reject(new Error('Tool discovery exceeded 90 seconds')); }, 90000);
    worker.once('message', caps => { settled = true; clearTimeout(timeout); cachedCapabilities = caps; resolve(caps); });
    worker.once('error', err => { settled = true; clearTimeout(timeout); reject(err); });
    worker.once('exit', code => { if (!settled) { clearTimeout(timeout); reject(new Error(`Tool discovery exited ${code}`)); } });
  }).finally(() => { capabilityDiscoveryPromise = null; });
  return capabilityDiscoveryPromise;
}

const ALLOWED_BARE_COMMANDS = new Set([
  'ffmpeg',
  'ffprobe',
  'python',
  'python3',
  'node',
  'blender',
  'hyperframes',
  'npx'
]);

const ALLOWED_EXE_BASENAMES = new Set([
  'ffmpeg',
  'ffmpeg.exe',
  'ffprobe',
  'ffprobe.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'pythonw.exe',
  'node',
  'node.exe',
  'blender',
  'blender.exe',
  'hyperframes',
  'hyperframes.exe',
  'hyperframes.cmd',
  'npx',
  'npx.cmd',
  'creative-studio-mcp',
  'creative-studio-mcp.exe',
  'obs64',
  'obs64.exe',
  'explorer.exe',
  'powershell.exe'
]);

function getRepoRoot() {
  return path.resolve(__dirname, '..', '..');
}

function getRuntimeDir() {
  if (process.env.CREATIVE_STUDIO_RUNTIME_DIR) {
    const p = path.resolve(process.env.CREATIVE_STUDIO_RUNTIME_DIR);
    if (fs.existsSync(p)) return p;
  }
  const repoRoot = getRepoRoot();
  if (path.basename(repoRoot).toLowerCase() === 'backend') {
    const parent = path.resolve(repoRoot, '..');
    if (
      fs.existsSync(path.join(parent, 'manifest.json')) ||
      fs.existsSync(path.join(parent, 'node', 'node.exe')) ||
      fs.existsSync(path.join(parent, 'ffmpeg', 'ffmpeg.exe'))
    ) {
      return parent;
    }
  }
  if (process.env.CREATIVE_STUDIO_INSTALL_DIR) {
    const candidate = path.join(path.resolve(process.env.CREATIVE_STUDIO_INSTALL_DIR), 'runtime');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function getInstallDir() {
  if (process.env.CREATIVE_STUDIO_INSTALL_DIR) {
    return path.resolve(process.env.CREATIVE_STUDIO_INSTALL_DIR);
  }
  const rt = getRuntimeDir();
  if (rt) return path.dirname(rt);
  return getRepoRoot();
}

function getAppDataDir() {
  if (process.env.CREATIVE_STUDIO_APPDATA_DIR && process.env.CREATIVE_STUDIO_APPDATA_DIR.trim()) {
    return path.resolve(process.env.CREATIVE_STUDIO_APPDATA_DIR.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'CreativeStudio');
  }
  return path.join(os.homedir(), '.local', 'share', 'CreativeStudio');
}

function getDesktopConfigDir() {
  return path.join(getAppDataDir(), 'config');
}

function getDesktopSettingsPath() {
  return path.join(getDesktopConfigDir(), 'desktop-settings.json');
}

function readDesktopSettingsSafe() {
  try {
    const file = getDesktopSettingsPath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isExistingFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Procura no PATH como o where/which, na mesma ordem (pasta do PATH, depois PATHEXT), mas sem abrir processo:
 * o where custava ~120 ms a 0,6 s na thread principal a cada chamada (a tela Agente procura o creative-studio-mcp
 * toda vez que abre). Diferenças de propósito: a pasta atual não entra (um executável plantado ali não é escolhido) e,
 * no Windows, o arquivo sem extensão também não (o "npx"/"hyperframes" sem extensão é script de shell e não executa).
 */
const pathDirNames = new Map(); // pasta do PATH → { at, names } (cada pasta é listada uma vez a cada 15 s)
function listPathDir(dir, win) {
  const now = Date.now(), hit = pathDirNames.get(dir);
  if (hit && now - hit.at < 15000) return hit.names;
  let names = null;
  try { names = new Set(fs.readdirSync(dir).map(n => (win ? n.toLowerCase() : n))); } catch {}
  pathDirNames.set(dir, { at: now, names });
  return names;
}
function whereBinary(cmd) {
  const name = String(cmd || '').trim();
  if (!name || /[\\/]/.test(name)) return [];
  const win = process.platform === 'win32';
  const pathExts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.trim().toLowerCase()).filter(Boolean);
  const exts = !win ? [''] : pathExts.includes(path.extname(name).toLowerCase()) ? [''] : pathExts;
  const found = [], seen = new Set();
  for (const raw of String(process.env.PATH || '').split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    const names = listPathDir(dir, win);
    if (!names) continue;
    for (const ext of exts) {
      const file = name + ext, full = path.join(dir, file), key = win ? full.toLowerCase() : full;
      if (seen.has(key) || !names.has(win ? file.toLowerCase() : file)) continue;
      seen.add(key);
      if (isExistingFile(full)) found.push(full);
    }
  }
  return found;
}

function findFilesRecursive(baseDir, targetName, maxDepth = 4, currentDepth = 0) {
  const results = [];
  if (!baseDir || currentDepth > maxDepth || !fs.existsSync(baseDir)) return results;
  let entries = [];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(baseDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
      results.push(full);
    } else if (entry.isDirectory()) {
      results.push(...findFilesRecursive(full, targetName, maxDepth, currentDepth + 1));
    }
  }
  return results;
}

function resolveTieredCandidates(tierList) {
  const allCandidates = [];
  for (const tier of tierList) {
    // `candidates` pode ser uma função: só roda se nenhuma camada anterior achou o arquivo (ex.: `where`, ~120 ms)
    const list = typeof tier.candidates === 'function' ? tier.candidates() : tier.candidates || [];
    for (const candidate of list) {
      if (!candidate || typeof candidate !== 'string') continue;
      const resolved = path.resolve(candidate);
      if (!allCandidates.some(x => x.path.toLowerCase() === resolved.toLowerCase())) {
        allCandidates.push({ path: resolved, sourceTier: tier.tier, expectedPath: tier.expectedPath || resolved });
      }
      if (isExistingFile(resolved)) {
        return {
          path: resolved,
          sourceTier: tier.tier,
          expectedPath: tier.expectedPath || resolved,
          candidates: allCandidates
        };
      }
    }
  }
  const fallbackExpected = tierList[0]?.expectedPath || tierList[0]?.candidates?.[0] || null;
  return {
    path: null,
    sourceTier: 'none',
    expectedPath: fallbackExpected ? path.resolve(fallbackExpected) : null,
    candidates: allCandidates
  };
}

function resolveNodeBinary() {
  const runtimeDir = getRuntimeDir();
  const appDataDir = getAppDataDir();
  const settings = readDesktopSettingsSafe();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const bundledExpected = runtimeDir
    ? path.join(runtimeDir, 'node', `node${ext}`)
    : path.join(getInstallDir(), 'runtime', 'node', `node${ext}`);
  const managedCandidate = path.join(appDataDir, 'tools', 'node', `node${ext}`);
  const configured = settings.externalToolPaths?.node || '';
  const envNode = process.env.CREATIVE_STUDIO_NODE || '';

  const systemCandidates = [];
  if (process.execPath && /node(\.exe)?$/i.test(path.basename(process.execPath)) && isExistingFile(process.execPath)) {
    // If process.execPath IS the bundled runtime node, classify as bundled cleanly
    if (runtimeDir && path.resolve(process.execPath).toLowerCase() === path.resolve(bundledExpected).toLowerCase()) {
      // handled in bundled tier below
    } else {
      systemCandidates.push(process.execPath);
    }
  }
  systemCandidates.push(...whereBinary('node'));
  if (process.platform === 'win32') {
    systemCandidates.push('C:\\Program Files\\nodejs\\node.exe');
  }

  const res = resolveTieredCandidates([
    {
      tier: 'bundled',
      expectedPath: bundledExpected,
      candidates: [
        runtimeDir ? path.join(runtimeDir, 'node', `node${ext}`) : null,
        path.join(getInstallDir(), 'runtime', 'node', `node${ext}`)
      ].filter(Boolean)
    },
    {
      tier: 'managed',
      expectedPath: managedCandidate,
      candidates: [managedCandidate, path.join(appDataDir, 'tools', `node${ext}`)]
    },
    {
      tier: 'external_configured',
      candidates: [configured, envNode].filter(Boolean)
    },
    {
      tier: 'system_discovered',
      candidates: systemCandidates
    }
  ]);

  let version = null;
  if (res.path) {
    if (path.resolve(res.path).toLowerCase() === path.resolve(process.execPath).toLowerCase()) {
      version = process.version;
    } else {
      const v = spawnSync(res.path, ['-v'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      if (v.status === 0) version = (v.stdout || '').trim();
    }
  }
  return { ...res, version, arch: process.arch };
}

function discoverSystemFfmpegCandidates() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const wingetPkgDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');

  if (fs.existsSync(wingetPkgDir)) {
    try {
      const pkgs = fs.readdirSync(wingetPkgDir, { withFileTypes: true });
      for (const pkg of pkgs) {
        if (pkg.isDirectory() && /ffmpeg/i.test(pkg.name)) {
          candidates.push(...findFilesRecursive(path.join(wingetPkgDir, pkg.name), 'ffmpeg.exe', 4));
        }
      }
    } catch {}
  }

  const wingetLink = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
  if (isExistingFile(wingetLink)) candidates.push(wingetLink);

  candidates.push(...whereBinary('ffmpeg'));

  const extraDirs = [
    'C:\\ffmpeg\\bin',
    'C:\\Program Files\\ffmpeg\\bin',
    'C:\\Program Files\\DownloadHelper CoApp'
  ];
  for (const d of extraDirs) {
    if (fs.existsSync(d)) {
      candidates.push(...findFilesRecursive(d, 'ffmpeg.exe', 2));
    }
  }

  if (candidates.length === 0) {
    const capcutDir = path.join(localAppData, 'CapCut', 'Apps');
    if (fs.existsSync(capcutDir)) {
      candidates.push(...findFilesRecursive(capcutDir, 'ffmpeg.exe', 2));
    }
  }

  return [...new Set(candidates)];
}

function resolveFfmpegBinary() {
  const runtimeDir = getRuntimeDir();
  const appDataDir = getAppDataDir();
  const settings = readDesktopSettingsSafe();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const bundledExpected = runtimeDir
    ? path.join(runtimeDir, 'ffmpeg', `ffmpeg${ext}`)
    : path.join(getInstallDir(), 'runtime', 'ffmpeg', `ffmpeg${ext}`);

  return resolveTieredCandidates([
    {
      tier: 'bundled',
      expectedPath: bundledExpected,
      candidates: [
        runtimeDir ? path.join(runtimeDir, 'ffmpeg', `ffmpeg${ext}`) : null,
        runtimeDir ? path.join(runtimeDir, 'ffmpeg', 'bin', `ffmpeg${ext}`) : null,
        path.join(getInstallDir(), 'runtime', 'ffmpeg', `ffmpeg${ext}`)
      ].filter(Boolean)
    },
    {
      tier: 'managed',
      expectedPath: path.join(appDataDir, 'tools', 'ffmpeg', `ffmpeg${ext}`),
      candidates: [
        path.join(appDataDir, 'tools', 'ffmpeg', `ffmpeg${ext}`),
        path.join(appDataDir, 'tools', 'ffmpeg', 'bin', `ffmpeg${ext}`),
        path.join(appDataDir, 'tools', `ffmpeg${ext}`)
      ]
    },
    {
      tier: 'external_configured',
      candidates: [
        settings.externalToolPaths?.ffmpeg,
        process.env.CREATIVE_STUDIO_FFMPEG_PATH,
        process.env.CREATIVE_STUDIO_FFMPEG
      ].filter(Boolean)
    },
    {
      tier: 'system_discovered',
      // só varre o sistema (WinGet, PATH, pastas comuns) quando o instalador, o gerenciado e o configurado não têm
      candidates: () => discoverSystemFfmpegCandidates()
    }
  ]);
}

// Caminho do ffmpeg/ffprobe sem rodar nada. Com a descoberta pronta, é o dela; antes disso, o primeiro arquivo que existe
// na ordem do localizador (instalador, gerenciado, configurado, sistema). A descoberta completa (versões, filtros, GPU,
// Python) leva ~8 s numa instalação nova e passou de 30 s com a máquina ocupada; importar um vídeo só precisa do caminho.
const quickPaths = new Map();
/** A descoberta completa já está na memória (getToolCapabilities não vai rodá-la de novo na thread de quem chama). */
function toolCapabilitiesReady() { return Boolean(cachedCapabilities); }
function quickToolPath(name) {
  if (cachedCapabilities) return cachedCapabilities[name]?.available ? cachedCapabilities[name].path || null : null;
  if (name !== 'ffmpeg' && name !== 'ffprobe') return null;
  if (!quickPaths.has(name)) {
    const ffmpeg = resolveFfmpegBinary().path || null;
    quickPaths.set('ffmpeg', ffmpeg);
    quickPaths.set('ffprobe', resolveFfprobeBinary(ffmpeg).path || null);
  }
  return quickPaths.get(name);
}

function resolveFfprobeBinary(preferredFfmpegPath = null) {
  const runtimeDir = getRuntimeDir();
  const appDataDir = getAppDataDir();
  const settings = readDesktopSettingsSafe();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const bundledExpected = runtimeDir
    ? path.join(runtimeDir, 'ffmpeg', `ffprobe${ext}`)
    : path.join(getInstallDir(), 'runtime', 'ffmpeg', `ffprobe${ext}`);
  const siblingProbe = preferredFfmpegPath ? path.join(path.dirname(preferredFfmpegPath), `ffprobe${ext}`) : null;

  return resolveTieredCandidates([
    {
      tier: 'bundled',
      expectedPath: bundledExpected,
      candidates: [
        runtimeDir ? path.join(runtimeDir, 'ffmpeg', `ffprobe${ext}`) : null,
        runtimeDir ? path.join(runtimeDir, 'ffmpeg', 'bin', `ffprobe${ext}`) : null,
        path.join(getInstallDir(), 'runtime', 'ffmpeg', `ffprobe${ext}`)
      ].filter(Boolean)
    },
    {
      tier: 'managed',
      expectedPath: path.join(appDataDir, 'tools', 'ffmpeg', `ffprobe${ext}`),
      candidates: [
        path.join(appDataDir, 'tools', 'ffmpeg', `ffprobe${ext}`),
        path.join(appDataDir, 'tools', 'ffmpeg', 'bin', `ffprobe${ext}`),
        path.join(appDataDir, 'tools', `ffprobe${ext}`)
      ]
    },
    {
      tier: 'external_configured',
      candidates: [
        settings.externalToolPaths?.ffprobe,
        process.env.CREATIVE_STUDIO_FFPROBE_PATH,
        process.env.CREATIVE_STUDIO_FFPROBE
      ].filter(Boolean)
    },
    {
      tier: 'system_discovered',
      candidates: [siblingProbe, ...whereBinary('ffprobe')].filter(Boolean)
    }
  ]);
}

function probeNvencFunctional(ffmpegPath) {
  if (!isExistingFile(ffmpegPath)) {
    return { supportedInBuild: false, functional: false, error: 'FFmpeg não encontrado' };
  }
  try {
    const encodersRes = spawnSync(ffmpegPath, ['-hide_banner', '-encoders'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    const hasEncoder = /\bh264_nvenc\b/.test(encodersRes.stdout || '');
    if (!hasEncoder) {
      return { supportedInBuild: false, functional: false, error: 'Encoder h264_nvenc ausente nesta compilação do FFmpeg' };
    }
    const nvTest = spawnSync(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    );
    return {
      supportedInBuild: true,
      functional: nvTest.status === 0,
      error: nvTest.status === 0 ? null : String(nvTest.stderr || 'Falha no teste de 1 frame NVENC').trim().slice(0, 300)
    };
  } catch (err) {
    return { supportedInBuild: false, functional: false, error: err.message };
  }
}

function inspectFfmpegBinary(ffmpegPath, sourceTier = 'system_discovered') {
  if (!isExistingFile(ffmpegPath)) return null;
  const dir = path.dirname(ffmpegPath);
  const ext = process.platform === 'win32' ? '.exe' : '';
  const siblingProbe = path.join(dir, 'ffprobe' + ext);
  const probeResolution = resolveFfprobeBinary(ffmpegPath);
  const ffprobePath = isExistingFile(siblingProbe)
    ? siblingProbe
    : probeResolution.path || whereBinary('ffprobe')[0] || null;
  const ffprobeTier = isExistingFile(siblingProbe)
    ? sourceTier
    : probeResolution.sourceTier || (ffprobePath ? 'system_discovered' : 'none');

  // tempo esgotado não quer dizer FFmpeg ausente: o primeiro spawn de um .exe de 200 MB passa de 4 s com o antivírus
  // lendo o arquivo (primeira execução) ou a máquina ocupada (~0,9 s parada). Tenta de novo com folga; se ainda
  // assim esgotar, a descoberta sai marcada (probeTimedOut) e não vai para o cache em disco
  let probeTimedOut = false;
  const probe = (args, timeout) => {
    let res = spawnSync(ffmpegPath, args, { encoding: 'utf8', timeout, windowsHide: true });
    if (res.error?.code === 'ETIMEDOUT') res = spawnSync(ffmpegPath, args, { encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (res.error?.code === 'ETIMEDOUT') probeTimedOut = true;
    return res;
  };

  const verRes = probe(['-version'], 4000);
  if (verRes.status !== 0) return null;
  const versionLine = (verRes.stdout || '').split(/\r?\n/)[0] || 'unknown';

  const filtersRes = probe(['-hide_banner', '-filters'], 5000);
  const filtersOut = filtersRes.stdout || '';
  const hasFilter = name => new RegExp(`\\b${name}\\b`).test(filtersOut);

  const encodersRes = probe(['-hide_banner', '-encoders'], 5000);
  const encodersOut = encodersRes.stdout || '';
  const hasEncoder = name => new RegExp(`\\b${name}\\b`).test(encodersOut);

  const filters = {
    drawtext: hasFilter('drawtext'),
    subtitles: hasFilter('subtitles'),
    ass: hasFilter('ass'),
    xfade: hasFilter('xfade'),
    acrossfade: hasFilter('acrossfade'),
    sidechaincompress: hasFilter('sidechaincompress'),
    loudnorm: hasFilter('loudnorm'),
    atempo: hasFilter('atempo'),
    alimiter: hasFilter('alimiter'),
    ebur128: hasFilter('ebur128'),
    silencedetect: hasFilter('silencedetect'),
    blackdetect: hasFilter('blackdetect'),
    overlay: hasFilter('overlay'),
    vidstab: hasFilter('vidstabdetect') && hasFilter('vidstabtransform'),
    // HDR → SDR (src/core/lib/hdr.js): sem os dois, o mapeamento vai por lutrgb, que todo FFmpeg tem
    zscale: hasFilter('zscale') && hasFilter('tonemap')
  };

  let nvencWorking = false;
  let nvencError = null;
  if (hasEncoder('h264_nvenc')) {
    const nvTest = spawnSync(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true }
    );
    nvencWorking = nvTest.status === 0;
    if (!nvencWorking) nvencError = String(nvTest.stderr || '').trim().slice(0, 260) || 'NVENC runtime indisponível';
  }

  const encoders = {
    h264_nvenc: hasEncoder('h264_nvenc'),
    h264_nvenc_functional: nvencWorking,
    nvencError,
    hevc_nvenc: hasEncoder('hevc_nvenc'),
    av1_nvenc: hasEncoder('av1_nvenc'),
    libx264: hasEncoder('libx264'),
    libx265: hasEncoder('libx265')
  };
  const hwaccel = probeHwDecode(ffmpegPath, filtersOut);

  let score = 0;
  if (ffprobePath) score += 50;
  if (filters.drawtext) score += 30;
  if (filters.subtitles || filters.ass) score += 30;
  if (filters.loudnorm && filters.atempo && filters.alimiter) score += 20;
  if (filters.xfade) score += 15;
  if (filters.sidechaincompress) score += 15;
  if (filters.ebur128 && filters.silencedetect && filters.blackdetect) score += 20;
  if (encoders.libx264) score += 20;
  if (encoders.h264_nvenc_functional) score += 25;

  return {
    ffmpegPath,
    ffprobePath,
    ffprobeTier,
    sourceTier,
    version: versionLine,
    filters,
    encoders,
    hwaccel,
    preferredVideoEncoder: encoders.h264_nvenc_functional ? 'h264_nvenc' : 'libx264',
    probeTimedOut,
    score
  };
}

/**
 * Decodificação na GPU que a exportação e o proxy usam (frame-exporter › hwDecodeFor, media-service › proxyGpuPlan).
 * cuda: o hwaccel e os filtros scale_cuda/transpose_cuda existem e uma passada de 1 quadro por eles funciona (driver,
 * CUDA_VISIBLE_DEVICES). d3d11va (Windows, qualquer GPU): o dispositivo abre. A decodificação de cada arquivo é
 * conferida em uso: quem chama refaz no software quando o FFmpeg com a GPU falha.
 */
function probeHwDecode(ffmpegPath, filtersOut = '') {
  const out = { cuda: false, cudaError: null, d3d11va: false };
  try {
    const list = spawnSync(ffmpegPath, ['-hide_banner', '-hwaccels'], { encoding: 'utf8', timeout: 5000, windowsHide: true }).stdout || '';
    const has = name => new RegExp(`^\\s*${name}\\s*$`, 'm').test(list);
    if (has('cuda') && ['scale_cuda', 'transpose_cuda', 'hwupload_cuda'].every(f => new RegExp(`\\b${f}\\b`).test(filtersOut))) {
      const t = spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1', '-frames:v', '1',
        '-vf', 'hwupload_cuda,scale_cuda=128:72:interp_algo=lanczos:format=nv12,transpose_cuda=dir=clock,hwdownload,format=nv12', '-f', 'null', '-'],
      { encoding: 'utf8', timeout: 8000, windowsHide: true });
      out.cuda = t.status === 0;
      if (!out.cuda) out.cudaError = String(t.stderr || '').trim().slice(0, 260) || 'CUDA indisponível';
    } else out.cudaError = 'FFmpeg sem o hwaccel ou os filtros CUDA';
    if (process.platform === 'win32' && has('d3d11va')) {
      const t = spawnSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-init_hw_device', 'd3d11va', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.04', '-frames:v', '1', '-f', 'null', '-'],
        { encoding: 'utf8', timeout: 8000, windowsHide: true });
      out.d3d11va = t.status === 0;
    }
  } catch (err) { out.cudaError = out.cudaError || err.message; }
  return out;
}

function resolvePythonBinary() {
  const runtimeDir = getRuntimeDir();
  const appDataDir = getAppDataDir();
  const repoRoot = getRepoRoot();
  const settings = readDesktopSettingsSafe();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const bundledExpected = runtimeDir
    ? path.join(runtimeDir, 'python', `python${ext}`)
    : path.join(getInstallDir(), 'runtime', 'python', `python${ext}`);

  const sysCandidates = [
    path.join(repoRoot, '.venv', 'Scripts', 'python.exe'),
    path.join(repoRoot, '.venv', 'bin', 'python'),
    ...whereBinary('python'),
    ...whereBinary('py')
  ];
  const filteredSystem = [
    ...sysCandidates.filter(p => p && !/WindowsApps/i.test(p)),
    ...sysCandidates.filter(p => p && /WindowsApps/i.test(p))
  ];

  return resolveTieredCandidates([
    {
      tier: 'bundled',
      expectedPath: bundledExpected,
      candidates: [
        runtimeDir ? path.join(runtimeDir, 'python', `python${ext}`) : null,
        path.join(getInstallDir(), 'runtime', 'python', `python${ext}`)
      ].filter(Boolean)
    },
    {
      tier: 'managed',
      expectedPath: path.join(appDataDir, 'tools', 'python', `python${ext}`),
      candidates: [
        path.join(appDataDir, 'tools', 'python', `python${ext}`),
        path.join(appDataDir, 'tools', '.venv', 'Scripts', 'python.exe')
      ]
    },
    {
      tier: 'external_configured',
      candidates: [
        settings.externalToolPaths?.python,
        process.env.CREATIVE_STUDIO_PYTHON
      ].filter(Boolean)
    },
    {
      tier: 'system_discovered',
      candidates: filteredSystem
    }
  ]);
}

function inspectPythonBinary(pyResolution) {
  const pyPath = pyResolution?.path || null;
  if (!pyPath) {
    return {
      available: false,
      path: null,
      sourceTier: 'none',
      expectedPath: pyResolution?.expectedPath || null,
      version: null,
      fasterWhisper: false,
      fasterWhisperVersion: null,
      ctranslate2: false,
      ctranslate2Version: null,
      scenedetect: false,
      cudaDeviceCount: 0,
      cudaRuntimeReady: false,
      recommendedDevice: 'cpu',
      recommendedComputeType: 'int8',
      cpuFallbackReady: false,
      vadAssetPresent: false
    };
  }

  const scriptPath = path.join(getRepoRoot(), 'transcribe_json.py');
  let probe = null;
  if (isExistingFile(scriptPath)) {
    const managedCuda = path.join(getAppDataDir(), 'addons', 'whisper-cuda');
    const extraEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', CREATIVE_STUDIO_APPDATA_DIR: getAppDataDir() };
    if (fs.existsSync(managedCuda)) {
      extraEnv.CREATIVE_STUDIO_CUDA_DLL_DIRS = managedCuda;
      extraEnv.PATH = `${managedCuda}${path.delimiter}${extraEnv.PATH || ''}`;
    }
    const r = spawnSync(pyPath, [scriptPath, '--check-only'], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
      env: extraEnv
    });
    if (r.stdout) {
      try {
        probe = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
      } catch {}
    }
  }

  if (!probe) {
    const r = spawnSync(
      pyPath,
      [
        '-c',
        'import json, sys; out={"pythonVersion": sys.version.split()[0], "fasterWhisperAvailable": False, "ctranslate2Available": False}; ' +
          'exec("try:\\n import faster_whisper; out[\'fasterWhisperAvailable\']=True; out[\'fasterWhisperVersion\']=getattr(faster_whisper,\'__version__\',None)\\nexcept Exception: pass"); ' +
          'exec("try:\\n import ctranslate2; out[\'ctranslate2Available\']=True; out[\'ctranslate2Version\']=getattr(ctranslate2,\'__version__\',None)\\nexcept Exception: pass"); ' +
          'print(json.dumps(out))'
      ],
      { encoding: 'utf8', timeout: 20000, windowsHide: true }
    );
    if (r.stdout) {
      try {
        probe = JSON.parse(r.stdout.trim());
      } catch {}
    }
  }

  let scenedetect = false;
  try {
    const sr = spawnSync(pyPath, ['-c', 'import scenedetect; print("OK")'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true
    });
    scenedetect = sr.status === 0 && /OK/.test(sr.stdout || '');
  } catch {}

  return {
    available: true,
    path: pyPath,
    sourceTier: pyResolution.sourceTier,
    expectedPath: pyResolution.expectedPath,
    version: probe?.pythonVersion || null,
    fasterWhisper: Boolean(probe?.fasterWhisperAvailable),
    fasterWhisperVersion: probe?.fasterWhisperVersion || null,
    ctranslate2: Boolean(probe?.ctranslate2Available),
    ctranslate2Version: probe?.ctranslate2Version || null,
    scenedetect,
    avAvailable: Boolean(probe?.avAvailable),
    numpyAvailable: Boolean(probe?.numpyAvailable),
    onnxruntimeAvailable: Boolean(probe?.onnxruntimeAvailable),
    vadAssetPresent: Boolean(probe?.vadAssetPresent),
    cudaDeviceCount: Number(probe?.cudaDeviceCount) || 0,
    cudaRuntimeReady: Boolean(probe?.cudaRuntimeReady),
    cudaDetail: probe?.cudaDetail || null,
    recommendedDevice: probe?.recommendedDevice || 'cpu',
    recommendedComputeType: probe?.recommendedComputeType || 'int8',
    cpuFallbackReady: Boolean(probe?.cpuFallbackReady),
    probeError: probe?.error || null
  };
}

function resolveMcpLauncherBinary() {
  const installDir = getInstallDir();
  const runtimeDir = getRuntimeDir();
  const appDataDir = getAppDataDir();
  const repoRoot = getRepoRoot();
  const settings = readDesktopSettingsSafe();
  const ext = process.platform === 'win32' ? '.exe' : '';
  const exeName = `creative-studio-mcp${ext}`;

  const res = resolveTieredCandidates([
    {
      tier: 'bundled',
      expectedPath: path.join(installDir, exeName),
      candidates: [
        path.join(installDir, exeName),
        runtimeDir ? path.join(path.dirname(runtimeDir), exeName) : null,
        runtimeDir ? path.join(runtimeDir, exeName) : null
      ].filter(Boolean)
    },
    {
      tier: 'managed',
      expectedPath: path.join(appDataDir, 'tools', exeName),
      candidates: [path.join(appDataDir, 'tools', exeName)]
    },
    {
      tier: 'external_configured',
      candidates: [
        settings.externalToolPaths?.mcpLauncher,
        process.env.CREATIVE_STUDIO_MCP_LAUNCHER
      ].filter(Boolean)
    },
    {
      tier: 'system_discovered',
      candidates: [
        path.join(repoRoot, 'build-runtime', exeName),
        path.join(repoRoot, 'src-tauri', 'target', 'release', exeName),
        path.join(repoRoot, 'src-tauri', 'target', 'debug', exeName)
      ]
    },
    // o PATH por último e só quando preciso: o servidor chama isto ao abrir, e o `where` trava o processo ~120 ms
    { tier: 'system_discovered', candidates: () => whereBinary('creative-studio-mcp') }
  ]);

  return {
    ...res,
    stdioScriptPath: path.join(repoRoot, 'src', 'mcp', 'stdio.js')
  };
}

function getWhisperModelDirectories() {
  const appDataDir = getAppDataDir();
  const runtimeDir = getRuntimeDir();
  const appDataModelsDir = process.env.CREATIVE_STUDIO_WHISPER_MODELS_DIR
    ? path.resolve(process.env.CREATIVE_STUDIO_WHISPER_MODELS_DIR)
    : path.join(appDataDir, 'models', 'whisper');

  const hfHome = process.env.HF_HOME || path.join(os.homedir(), '.cache', 'huggingface');
  const hfHubDir = process.env.HF_HUB_CACHE
    ? path.resolve(process.env.HF_HUB_CACHE)
    : path.join(hfHome, 'hub');

  const bundledModelsDir = runtimeDir ? path.join(runtimeDir, 'models', 'whisper') : null;

  return {
    appDataModelsDir,
    hfHubDir,
    bundledModelsDir
  };
}

function resolveWhisperModelsDir() {
  return getWhisperModelDirectories().appDataModelsDir;
}

function discoverBlender() {
  const appDataDir = getAppDataDir();
  const settings = readDesktopSettingsSafe();
  const bfDir = 'C:\\Program Files\\Blender Foundation';
  const systemFinds = [
    ...whereBinary('blender'),
    ...(fs.existsSync(bfDir) ? findFilesRecursive(bfDir, 'blender.exe', 3).reverse() : [])
  ];

  const res = resolveTieredCandidates([
    {
      tier: 'bundled',
      expectedPath: path.join(getInstallDir(), 'runtime', 'blender', 'blender.exe'),
      candidates: []
    },
    {
      tier: 'managed',
      expectedPath: path.join(appDataDir, 'tools', 'blender', 'blender.exe'),
      candidates: [path.join(appDataDir, 'tools', 'blender', 'blender.exe')]
    },
    {
      tier: 'external_configured',
      candidates: [
        settings.blenderPath,
        settings.externalToolPaths?.blender,
        process.env.CREATIVE_STUDIO_BLENDER_PATH
      ].filter(Boolean)
    },
    {
      tier: 'system_discovered',
      candidates: systemFinds
    }
  ]);

  return {
    available: Boolean(res.path),
    path: res.path,
    sourceTier: res.sourceTier,
    expectedPath: res.expectedPath
  };
}

function detectWebView2() {
  if (process.platform !== 'win32') {
    return { available: false, version: null, registryKey: null, sourceTier: 'none' };
  }
  const keys = [
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
    'HKCU\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  ];
  for (const key of keys) {
    try {
      const r = spawnSync('reg', ['query', key, '/v', 'pv'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true
      });
      if (r.status === 0 && r.stdout) {
        const m = /\bpv\s+REG_SZ\s+([^\r\n]+)/i.exec(r.stdout);
        const ver = m ? m[1].trim() : null;
        if (ver && ver !== '0.0.0.0') {
          return { available: true, version: ver, registryKey: key, sourceTier: 'system_discovered' };
        }
      }
    } catch {}
  }
  return { available: false, version: null, registryKey: null, sourceTier: 'none' };
}

// Cache em disco da descoberta (~9 s a frio: spawnSync de FFmpeg e do probe Python/CUDA).
// Só vale enquanto os binários e o script de transcrição não mudaram (mtime) e por até 12 h;
// refresh explícito (forceRefresh) ou invalidateToolCache ignoram/apagam o arquivo.
const DISK_CACHE_TTL_MS = 12 * 3600 * 1000;
// sobe quando a descoberta passa a sondar algo novo (2: decodificação na GPU, ffmpeg.hwaccel): o cache antigo não tem
const CAPS_SCHEMA = 2;
function capabilityCacheFile() { return path.join(getAppDataDir(), 'cache', 'tool-capabilities.json'); }
function capabilityStamp(caps) {
  const files = [caps?.ffmpeg?.path, caps?.ffprobe?.path, caps?.python?.path, path.join(getRepoRoot(), 'transcribe_json.py')].filter(Boolean);
  return `v${CAPS_SCHEMA};` + files.map(p => { try { return `${p}|${fs.statSync(p).mtimeMs}`; } catch { return `${p}|missing`; } }).join(';');
}
function readCapabilityDiskCache({ allowStale = false } = {}) {
  try {
    const entry = JSON.parse(fs.readFileSync(capabilityCacheFile(), 'utf8'));
    if (!entry?.caps || (!allowStale && Date.now() - entry.at > DISK_CACHE_TTL_MS) || entry.node !== process.version) return null;
    if (!cacheableCapabilities(entry.caps) || entry.stamp !== capabilityStamp(entry.caps)) return null;
    return entry.caps;
  } catch { return null; }
}
// sem FFmpeg, ou com uma sondagem que esgotou o tempo, a descoberta não vai para o disco: um "não encontrado" de uma
// partida lenta ficaria valendo 12 h (e, vencido, ainda serviria até a revalidação); a próxima partida descobre de novo
function cacheableCapabilities(caps) {
  return Boolean(caps?.ffmpeg?.available && !caps.ffmpeg.probeTimedOut);
}
function writeCapabilityDiskCache(caps) {
  if (!cacheableCapabilities(caps)) return;
  try {
    const file = capabilityCacheFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), node: process.version, stamp: capabilityStamp(caps), caps }));
    fs.renameSync(tmp, file);
  } catch {}
}

function invalidateToolCache() {
  cachedCapabilities = null;
  quickPaths.clear();
  try { fs.rmSync(capabilityCacheFile(), { force: true }); } catch {}
}

function getToolCapabilities(forceRefresh = false) {
  if (cachedCapabilities && !forceRefresh) return cachedCapabilities;
  if (!forceRefresh) {
    const disk = readCapabilityDiskCache();
    if (disk) { cachedCapabilities = disk; return disk; }
  }

  const nodeInfo = resolveNodeBinary();
  const ffResolution = resolveFfmpegBinary();

  let bestFfmpeg = null;
  if (ffResolution.path && ['bundled', 'managed', 'external_configured'].includes(ffResolution.sourceTier)) {
    bestFfmpeg = inspectFfmpegBinary(ffResolution.path, ffResolution.sourceTier);
  }
  if (!bestFfmpeg) {
    const sysCandidates = discoverSystemFfmpegCandidates();
    const inspected = sysCandidates
      .map(c => inspectFfmpegBinary(c, 'system_discovered'))
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);
    bestFfmpeg = inspected[0] || {
      ffmpegPath: null,
      ffprobePath: resolveFfprobeBinary(null).path || whereBinary('ffprobe')[0] || null,
      ffprobeTier: 'none',
      sourceTier: 'none',
      version: null,
      filters: {},
      encoders: {},
      preferredVideoEncoder: 'libx264',
      score: 0
    };
  }

  if (bestFfmpeg.ffmpegPath && !bestFfmpeg.ffprobePath) {
    const probeRes = resolveFfprobeBinary(bestFfmpeg.ffmpegPath);
    if (probeRes.path) {
      bestFfmpeg.ffprobePath = probeRes.path;
      bestFfmpeg.ffprobeTier = probeRes.sourceTier;
    }
  }

  let ffprobeVersion = null;
  if (bestFfmpeg.ffprobePath) {
    try {
      const pr = spawnSync(bestFfmpeg.ffprobePath, ['-version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
      if (pr.status === 0) ffprobeVersion = (pr.stdout || '').split(/\r?\n/)[0] || null;
    } catch {}
  }

  const pythonResolution = resolvePythonBinary();
  const python = inspectPythonBinary(pythonResolution);
  const blender = discoverBlender();
  const mcpLauncher = resolveMcpLauncherBinary();
  const webview2 = detectWebView2();
  const npxPaths = whereBinary('npx');
  const hyperframesPaths = whereBinary('hyperframes');

  cachedCapabilities = {
    node: nodeInfo.version || process.version,
    nodePath: nodeInfo.path || process.execPath,
    nodeTier: nodeInfo.sourceTier,
    platform: process.platform,
    arch: process.arch,
    runtimeDir: getRuntimeDir(),
    installDir: getInstallDir(),
    appDataDir: getAppDataDir(),
    whisperModelsDir: resolveWhisperModelsDir(),
    ffmpeg: {
      available: Boolean(bestFfmpeg.ffmpegPath),
      path: bestFfmpeg.ffmpegPath,
      expectedPath: ffResolution.expectedPath,
      sourceTier: bestFfmpeg.sourceTier,
      version: bestFfmpeg.version,
      filters: bestFfmpeg.filters,
      encoders: bestFfmpeg.encoders,
      hwaccel: bestFfmpeg.hwaccel || { cuda: false, cudaError: null, d3d11va: false },
      preferredVideoEncoder: bestFfmpeg.preferredVideoEncoder,
      probeTimedOut: Boolean(bestFfmpeg.probeTimedOut)
    },
    ffprobe: {
      available: Boolean(bestFfmpeg.ffprobePath),
      path: bestFfmpeg.ffprobePath,
      expectedPath: resolveFfprobeBinary(bestFfmpeg.ffmpegPath).expectedPath,
      sourceTier: bestFfmpeg.ffprobeTier || (bestFfmpeg.ffprobePath ? 'system_discovered' : 'none'),
      version: ffprobeVersion
    },
    python,
    hyperframes: {
      available: hyperframesPaths.length > 0,
      npxAvailable: npxPaths.length > 0,
      directBinary: hyperframesPaths[0] || null,
      npxPath: npxPaths[0] || null
    },
    blender,
    mcpLauncher,
    webview2
  };

  writeCapabilityDiskCache(cachedCapabilities);
  return cachedCapabilities;
}

function discoverToolchain(forceRefresh = false) {
  return getToolCapabilities(forceRefresh);
}

function killProcessTree(proc) {
  if (!proc) return;
  // processo de spawnOffThread que ainda não avisou que nasceu: o pid chega com o evento 'spawn'
  // (se a criação falhar, vem 'error' e não há o que encerrar)
  if (!proc.pid) {
    if (typeof proc.once === 'function' && proc.exitCode == null && proc.signalCode == null && !proc.closed) proc.once('spawn', () => killProcessTree(proc));
    return;
  }
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
      if (r.status !== 0) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    } else {
      proc.kill('SIGKILL');
    }
  } catch {}
}

function isAllowedExecutable(execFile) {
  if (!execFile || typeof execFile !== 'string') return false;
  if (/[\0\r\n]/.test(execFile)) return false;
  const base = path.basename(execFile).toLowerCase();
  if (ALLOWED_EXE_BASENAMES.has(base)) return true;
  // Also allow binaries explicitly inside our runtime, install, or appdata tools dirs
  const resolved = path.resolve(execFile).toLowerCase();
  const safeRoots = [getRuntimeDir(), getInstallDir(), path.join(getAppDataDir(), 'tools'), getRepoRoot()]
    .filter(Boolean)
    .map(r => path.resolve(r).toLowerCase() + path.sep);
  return safeRoots.some(root => resolved.startsWith(root)) && isExistingFile(execFile);
}

function runExecutable(executable, args = [], opts = {}) {
  // descoberta das ferramentas ainda rodando (partida): espera a da worker em vez de refazê-la aqui de forma síncrona,
  // o que travava o servidor ~8 s justo no primeiro vídeo solto na tela
  if (!cachedCapabilities) {
    // ffmpeg e ffprobe não esperam: o caminho sai dos arquivos (quickToolPath)
    const quick = executable === 'ffmpeg' || executable === 'ffprobe' ? quickToolPath(executable) : null;
    if (quick) return runExecutableNow(quick, args, opts);
    const go = () => runExecutableNow(executable, args, opts);
    return getToolCapabilitiesAsync().then(go, go);
  }
  return runExecutableNow(executable, args, opts);
}
// nomes que a descoberta traduz para um caminho; um caminho já resolvido não precisa dela
const CAPABILITY_COMMANDS = new Set(['ffmpeg', 'ffprobe', 'python', 'python3', 'node', 'blender', 'hyperframes']);
function runExecutableNow(executable, args = [], opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const timeout = opts.timeout || 15 * 60 * 1000;
  const onStdoutLine = opts.onStdoutLine || null;
  const onStderrLine = opts.onStderrLine || null;
  const onLog = opts.log || null;
  const signal = opts.signal || null;

  if (!executable || typeof executable !== 'string') {
    return Promise.reject(new Error('Executável inválido ou não especificado'));
  }

  let execFile = executable.trim();
  let finalArgs = args.map(a => String(a));

  const caps = CAPABILITY_COMMANDS.has(execFile) ? getToolCapabilities() : null;
  if (caps && execFile === 'ffmpeg' && caps.ffmpeg.path) execFile = caps.ffmpeg.path;
  else if (caps && execFile === 'ffprobe' && caps.ffprobe.path) execFile = caps.ffprobe.path;
  else if (caps && (execFile === 'python' || execFile === 'python3') && caps.python.path) execFile = caps.python.path;
  else if (caps && execFile === 'node' && caps.nodePath) execFile = caps.nodePath;
  else if (caps && execFile === 'blender' && caps.blender.path) execFile = caps.blender.path;
  else if (caps && execFile === 'hyperframes' && caps.hyperframes.directBinary) execFile = caps.hyperframes.directBinary;
  else if (ALLOWED_BARE_COMMANDS.has(execFile)) {
    const found = whereBinary(execFile)[0];
    if (found) execFile = found;
  }

  if (!isAllowedExecutable(execFile) && !ALLOWED_BARE_COMMANDS.has(execFile)) {
    return Promise.reject(new Error(`Executável não permitido na allowlist: ${path.basename(execFile)}`));
  }

  if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(execFile)) {
    const psQuote = v => "'" + String(v).replace(/'/g, "''") + "'";
    const psScript = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; & ${psQuote(execFile)} ${finalArgs.map(psQuote).join(' ')}; exit $LASTEXITCODE`;
    execFile = 'powershell.exe';
    finalArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')];
  }

  if (onLog) {
    onLog(`$ ${path.basename(execFile)} ${args.map(a => String(a).slice(0, 140)).join(' ')}`);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('Operação cancelada antes de iniciar'));
    }

    // O processo nasce numa worker (off-thread-spawn): no Windows, criar o ffprobe/ffmpeg.exe prende a thread que chama
    // por ~0,8–1 s, e o servidor parava esse tempo a cada mídia importada. Entrada fechada e sem shell, como antes;
    // o pid chega com o evento 'spawn' (proc.pid fica indefinido até lá).
    const proc = spawnOffThread(execFile, finalArgs, {
      cwd,
      env: { ...process.env, ...(opts.env || {}) },
      windowsHide: opts.windowsHide !== undefined ? opts.windowsHide : true
    });
    // trabalho de fundo (proxies): prioridade abaixo do normal, para o editor e o preview ganharem a disputa pela CPU
    if (opts.background) {
      const lower = () => { try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* o processo já saiu */ } };
      if (proc.pid) lower(); else proc.once('spawn', lower);
    }

    if (typeof opts.onSpawn === 'function') {
      opts.onSpawn(proc);
    }

    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(proc);
      reject(new Error('Tarefa cancelada pelo usuário ou cliente MCP'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killProcessTree(proc);
      reject(new Error(`Tempo limite excedido (${Math.round(timeout / 1000)}s)`));
    }, timeout);

    proc.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      stdout = (stdout + text).slice(-500000);
      if (onLog) onLog(text);
      if (onStdoutLine) {
        outBuf += text;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() || '';
        for (const l of lines) onStdoutLine(l);
      }
    });

    proc.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      stderr = (stderr + text).slice(-200000);
      if (onLog) onLog(text);
      if (onStderrLine) {
        errBuf += text;
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() || '';
        for (const l of lines) onStderrLine(l);
      }
    });

    proc.on('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    proc.on('close', code => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outBuf && onStdoutLine) onStdoutLine(outBuf);
      if (errBuf && onStderrLine) onStderrLine(errBuf);
      if (code === 0) {
        resolve({ stdout, stderr, code: 0 });
      } else {
        reject(new Error(`${path.basename(executable)} finalizou com código ${code}: ${stderr.slice(-800)}`));
      }
    });
  });
}

module.exports = {
  getRepoRoot,
  getInstallDir,
  getRuntimeDir,
  getAppDataDir,
  getDesktopConfigDir,
  getDesktopSettingsPath,
  readDesktopSettingsSafe,
  resolveNodeBinary,
  resolveFfmpegBinary,
  resolveFfprobeBinary,
  resolvePythonBinary,
  resolveMcpLauncherBinary,
  resolveWhisperModelsDir,
  getWhisperModelDirectories,
  inspectFfmpegBinary,
  inspectPythonBinary,
  probeNvencFunctional,
  discoverBlender,
  detectWebView2,
  discoverToolchain,
  invalidateToolCache,
  getToolCapabilities,
  getToolCapabilitiesAsync,
  quickToolPath,
  toolCapabilitiesReady,
  runExecutable,
  killProcessTree,
  // para o verify-tool-cache: o que vai para o cache em disco e o que volta dele
  capabilityDiskCache: { read: readCapabilityDiskCache, write: writeCapabilityDiskCache, file: capabilityCacheFile }
};
