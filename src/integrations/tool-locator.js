'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

let cachedCapabilities = null;

function whereBinary(cmd) {
  const checker = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checker, [cmd], { encoding: 'utf8', timeout: 2500, windowsHide: true });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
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

function discoverFfmpegCandidates() {
  const candidates = [];
  const envFfmpeg = process.env.CREATIVE_STUDIO_FFMPEG_PATH;
  if (envFfmpeg && fs.existsSync(envFfmpeg)) candidates.push(envFfmpeg);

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
  if (fs.existsSync(wingetLink)) candidates.push(wingetLink);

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

function inspectFfmpegBinary(ffmpegPath) {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) return null;
  const dir = path.dirname(ffmpegPath);
  const ext = process.platform === 'win32' ? '.exe' : '';
  const siblingProbe = path.join(dir, 'ffprobe' + ext);
  const ffprobePath = fs.existsSync(siblingProbe)
    ? siblingProbe
    : whereBinary('ffprobe')[0] || null;

  const verRes = spawnSync(ffmpegPath, ['-version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  if (verRes.status !== 0) return null;
  const versionLine = (verRes.stdout || '').split(/\r?\n/)[0] || 'unknown';

  const filtersRes = spawnSync(ffmpegPath, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  const filtersOut = filtersRes.stdout || '';
  const hasFilter = name => new RegExp(`\\b${name}\\b`).test(filtersOut);

  const encodersRes = spawnSync(ffmpegPath, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  const encodersOut = encodersRes.stdout || '';
  const hasEncoder = name => new RegExp(`\\b${name}\\b`).test(encodersOut);

  const filters = {
    drawtext: hasFilter('drawtext'),
    subtitles: hasFilter('subtitles'),
    ass: hasFilter('ass'),
    xfade: hasFilter('xfade'),
    acrossfade: hasFilter('acrossfade'),
    sidechaincompress: hasFilter('sidechaincompress'),
    ebur128: hasFilter('ebur128'),
    silencedetect: hasFilter('silencedetect'),
    blackdetect: hasFilter('blackdetect'),
    overlay: hasFilter('overlay'),
    vidstab: hasFilter('vidstabdetect') && hasFilter('vidstabtransform')
  };

  let nvencWorking = false;
  if (hasEncoder('h264_nvenc')) {
    const nvTest = spawnSync(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1', '-c:v', 'h264_nvenc', '-f', 'null', '-'],
      { encoding: 'utf8', timeout: 4000, windowsHide: true }
    );
    nvencWorking = nvTest.status === 0;
  }

  const encoders = {
    h264_nvenc: hasEncoder('h264_nvenc'),
    h264_nvenc_functional: nvencWorking,
    hevc_nvenc: hasEncoder('hevc_nvenc'),
    av1_nvenc: hasEncoder('av1_nvenc'),
    libx264: hasEncoder('libx264'),
    libx265: hasEncoder('libx265')
  };

  let score = 0;
  if (ffprobePath) score += 50;
  if (filters.drawtext) score += 30;
  if (filters.subtitles || filters.ass) score += 30;
  if (filters.xfade) score += 15;
  if (filters.sidechaincompress) score += 15;
  if (filters.ebur128 && filters.silencedetect && filters.blackdetect) score += 20;
  if (encoders.libx264) score += 20;
  if (encoders.h264_nvenc_functional) score += 25;

  return {
    ffmpegPath,
    ffprobePath,
    version: versionLine,
    filters,
    encoders,
    preferredVideoEncoder: encoders.h264_nvenc_functional ? 'h264_nvenc' : 'libx264',
    score
  };
}

function discoverPythonInfo() {
  const projectRoot = path.resolve(__dirname, '..', '..');
  const venvCandidates = [
    process.env.CREATIVE_STUDIO_PYTHON,
    path.join(projectRoot, '.venv', 'Scripts', 'python.exe'),
    path.join(projectRoot, '.venv', 'bin', 'python')
  ].filter(p => p && fs.existsSync(p));
  const candidates = [...venvCandidates, ...whereBinary('python'), ...whereBinary('py')];
  const pyPath = candidates.find(p => !/WindowsApps/i.test(p)) || candidates[0] || null;
  if (!pyPath) return { available: false, path: null, fasterWhisper: false, scenedetect: false };

  const checkMod = mod => {
    const r = spawnSync(pyPath, ['-c', `import ${mod}; print("OK")`], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    return r.status === 0 && /OK/.test(r.stdout || '');
  };

  return {
    available: true,
    path: pyPath,
    fasterWhisper: checkMod('faster_whisper'),
    scenedetect: checkMod('scenedetect')
  };
}

function discoverBlender() {
  const fromPath = whereBinary('blender')[0];
  if (fromPath) return { available: true, path: fromPath };
  const bfDir = 'C:\\Program Files\\Blender Foundation';
  const found = findFilesRecursive(bfDir, 'blender.exe', 3);
  if (found.length) return { available: true, path: found[found.length - 1] };
  return { available: false, path: null };
}

function getToolCapabilities(forceRefresh = false) {
  if (cachedCapabilities && !forceRefresh) return cachedCapabilities;

  const candidates = discoverFfmpegCandidates();
  const inspected = candidates.map(inspectFfmpegBinary).filter(Boolean).sort((a, b) => b.score - a.score);
  const bestFfmpeg = inspected[0] || {
    ffmpegPath: null,
    ffprobePath: whereBinary('ffprobe')[0] || null,
    version: null,
    filters: {},
    encoders: {},
    preferredVideoEncoder: 'libx264',
    score: 0
  };

  // If best ffmpeg didn't have a sibling ffprobe, look for any ffprobe on the system
  if (bestFfmpeg.ffmpegPath && !bestFfmpeg.ffprobePath) {
    for (const item of inspected) {
      if (item.ffprobePath) {
        bestFfmpeg.ffprobePath = item.ffprobePath;
        break;
      }
    }
  }

  const python = discoverPythonInfo();
  const blender = discoverBlender();
  const npxPaths = whereBinary('npx');
  const hyperframesPaths = whereBinary('hyperframes');

  cachedCapabilities = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    ffmpeg: {
      available: Boolean(bestFfmpeg.ffmpegPath),
      path: bestFfmpeg.ffmpegPath,
      version: bestFfmpeg.version,
      filters: bestFfmpeg.filters,
      encoders: bestFfmpeg.encoders,
      preferredVideoEncoder: bestFfmpeg.preferredVideoEncoder
    },
    ffprobe: {
      available: Boolean(bestFfmpeg.ffprobePath),
      path: bestFfmpeg.ffprobePath
    },
    python,
    hyperframes: {
      available: hyperframesPaths.length > 0 || npxPaths.length > 0,
      directBinary: hyperframesPaths[0] || null,
      npxPath: npxPaths[0] || null
    },
    blender,
    obs: {
      configured: Boolean(process.env.OBS_PASSWORD || process.env.OBS_NO_AUTH === '1' || process.env.OBS_WS_URL),
      wsUrl: process.env.OBS_WS_URL || 'ws://127.0.0.1:4455'
    }
  };

  return cachedCapabilities;
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {}
}

function runExecutable(executable, args = [], opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const timeout = opts.timeout || 15 * 60 * 1000;
  const onStdoutLine = opts.onStdoutLine || null;
  const onStderrLine = opts.onStderrLine || null;
  const onLog = opts.log || null;
  const signal = opts.signal || null;

  let execFile = executable;
  let finalArgs = args.map(a => String(a));

  const caps = getToolCapabilities();
  if (executable === 'ffmpeg' && caps.ffmpeg.path) execFile = caps.ffmpeg.path;
  if (executable === 'ffprobe' && caps.ffprobe.path) execFile = caps.ffprobe.path;

  if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(execFile)) {
    const psQuote = v => "'" + String(v).replace(/'/g, "''") + "'";
    const psScript = `$ErrorActionPreference='Stop'; & ${psQuote(execFile)} ${finalArgs.map(psQuote).join(' ')}; exit $LASTEXITCODE`;
    execFile = 'powershell.exe';
    finalArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psScript, 'utf16le').toString('base64')];
  }

  if (onLog) {
    onLog(`$ ${path.basename(execFile)} ${args.map(a => String(a).slice(0, 140)).join(' ')}`);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(new Error('Operação cancelada antes de iniciar'));
    }

    const proc = spawn(execFile, finalArgs, {
      cwd,
      env: { ...process.env, ...(opts.env || {}) },
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });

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
  getToolCapabilities,
  runExecutable,
  killProcessTree
};
