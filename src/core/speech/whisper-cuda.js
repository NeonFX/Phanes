'use strict';
/**
 * Aceleração opcional por GPU NVIDIA (CUDA) para o Faster-Whisper local.
 *
 * O CTranslate2 já detecta a GPU NVIDIA, mas no Windows precisa das DLLs de runtime CUDA
 * (cublas64_12.dll / cublasLt64_12.dll e cudnn_ops64_9.dll). Em vez de inflar o instalador
 * com ~780 MB de DLLs que só quem tem GPU NVIDIA usa, este módulo detecta a GPU, verifica se
 * o runtime já está presente (no sistema ou em <appData>/addons/whisper-cuda), permite instalar
 * ou remover o pacote opcional com um clique e grava a preferência de dispositivo (auto | cuda | cpu).
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  getAppDataDir,
  getToolCapabilities,
  invalidateToolCache,
  killProcessTree
} = require('../../integrations/tool-locator');
const { getDesktopSettings, saveDesktopSettings } = require('../lib/desktop-settings');

const ESTIMATED_BYTES = 780 * 1024 * 1024;
const VALID_DEVICES = new Set(['auto', 'cuda', 'cpu']);
const CUBLAS_RE = /^cublas64_1[12]\.dll$/i;
const CUDNN_RE = /^cudnn(?:_ops)?64_[89]\.dll$/i;

let activeInstall = null; // { status, step, percent, error, startedAt, proc, cancelled, promise }

function managedCudaDir() {
  return path.join(getAppDataDir(), 'addons', 'whisper-cuda');
}

/** Percorre até 4 níveis procurando pastas que contenham DLLs CUDA (bin/, nvidia/cublas/bin, raiz). */
function collectDllDirs(rootDir, depth = 0, out = new Set()) {
  if (!rootDir || depth > 4 || !fs.existsSync(rootDir)) return [...out];
  let entries;
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return [...out]; }
  let hasDll = false;
  for (const e of entries) {
    if (e.isFile() && /\.dll$/i.test(e.name)) {
      hasDll = true;
    } else if (e.isDirectory() && depth < 4 && !e.name.endsWith('.dist-info') && e.name !== '__pycache__') {
      collectDllDirs(path.join(rootDir, e.name), depth + 1, out);
    }
  }
  if (hasDll) out.add(rootDir);
  return [...out];
}

function measureDirBytes(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try { total += fs.statSync(full).size; } catch {}
      }
    }
  }
  return total;
}

/** Pastas com DLLs CUDA instaladas pelo Phanes (usadas em CREATIVE_STUDIO_CUDA_DLL_DIRS). */
function getCudaDllDirs() {
  const dirs = collectDllDirs(managedCudaDir());
  return dirs;
}

function inspectManagedCudaDir(dir = managedCudaDir()) {
  const dirs = collectDllDirs(dir);
  let hasCublas = false;
  let hasCudnn = false;
  const dlls = [];
  for (const d of dirs) {
    let files = [];
    try { files = fs.readdirSync(d); } catch { continue; }
    for (const f of files) {
      if (CUBLAS_RE.test(f)) { hasCublas = true; dlls.push(f); }
      if (CUDNN_RE.test(f)) { hasCudnn = true; dlls.push(f); }
    }
  }
  return {
    installed: hasCublas,
    hasCublas,
    hasCudnn,
    dirs,
    dlls: [...new Set(dlls)],
    bytes: hasCublas ? measureDirBytes(dir) : 0
  };
}

function getWhisperDevicePreference() {
  const pref = String(getDesktopSettings().whisperDevice || 'auto').toLowerCase();
  return VALID_DEVICES.has(pref) ? pref : 'auto';
}

function setWhisperDevicePreference(device) {
  const clean = String(device || 'auto').trim().toLowerCase();
  if (!VALID_DEVICES.has(clean)) {
    throw Object.assign(new Error(`Modo de dispositivo inválido: "${device}". Use auto, cuda ou cpu.`), {
      statusCode: 400,
      code: 'INVALID_WHISPER_DEVICE'
    });
  }
  saveDesktopSettings({ whisperDevice: clean });
  return inspectWhisperGpu();
}

function inspectWhisperGpu() {
  const caps = getToolCapabilities();
  const py = caps.python || {};
  const ff = caps.ffmpeg || {};
  const managed = inspectManagedCudaDir();
  const devicePreference = getWhisperDevicePreference();
  const cudaDeviceCount = Number(py.cudaDeviceCount) || 0;
  // só sinais que provam a placa: o CTranslate2 contou um dispositivo, ou uma passada real por CUDA/NVENC
  // funcionou. encoders.hevc_nvenc diz apenas que o FFmpeg foi compilado com o codificador (verdadeiro em
  // qualquer máquina) e fazia o pacote de ~780 MB ser oferecido a quem não tem NVIDIA.
  const gpuDetected = Boolean(
    cudaDeviceCount > 0 ||
    ff.hwaccel?.cuda ||
    ff.encoders?.h264_nvenc_functional
  );
  const cudaRuntimeReady = Boolean(py.cudaRuntimeReady || managed.installed);
  const canUseCuda = Boolean(gpuDetected && cudaRuntimeReady);
  const effectiveDevice = devicePreference === 'cpu'
    ? 'cpu'
    : (canUseCuda ? 'cuda' : 'cpu');

  let detail;
  if (!gpuDetected) {
    detail = 'Nenhuma GPU NVIDIA CUDA detectada — transcrição roda no processador (CPU).';
  } else if (devicePreference === 'cpu') {
    detail = 'GPU NVIDIA detectada, mas o modo CPU está selecionado manualmente.';
  } else if (cudaRuntimeReady) {
    detail = managed.installed
      ? 'Aceleração GPU NVIDIA (CUDA) ativa com o pacote opcional do Phanes.'
      : 'Aceleração GPU NVIDIA (CUDA) pronta usando o runtime CUDA do sistema.';
  } else {
    detail = 'GPU NVIDIA detectada! Instale o pacote CUDA opcional (~780 MB) para acelerar a transcrição em até 10×.';
  }

  return {
    ok: true,
    supportedPlatform: process.platform === 'win32',
    gpuDetected,
    cudaDeviceCount,
    cudaRuntimeReady,
    canUseCuda,
    managedInstalled: managed.installed,
    managedHasCudnn: managed.hasCudnn,
    managedDir: managedCudaDir(),
    managedBytes: managed.bytes,
    estimatedBytes: ESTIMATED_BYTES,
    dllDirs: managed.dirs,
    devicePreference,
    effectiveDevice,
    cudaDetail: py.cudaDetail || null,
    detail,
    installState: activeInstall
      ? {
          status: activeInstall.status,
          step: activeInstall.step,
          percent: activeInstall.percent,
          error: activeInstall.error || null
        }
      : { status: managed.installed ? 'ready' : 'idle', step: null, percent: managed.installed ? 100 : 0, error: null }
  };
}

/** Copia todas as DLLs relevantes de um diretório (origem offline/staging) para um diretório plano limpo. */
async function collectDllsIntoTarget(sourceRoot, targetDir) {
  const dirs = collectDllDirs(sourceRoot);
  await fsp.mkdir(targetDir, { recursive: true });
  let count = 0;
  for (const d of dirs) {
    const files = await fsp.readdir(d).catch(() => []);
    for (const f of files) {
      if (!/\.dll$/i.test(f)) continue;
      if (!/^(cublas|cudnn|cudart|nvrtc|zlibwapi)/i.test(f)) continue;
      await fsp.copyFile(path.join(d, f), path.join(targetDir, f));
      count++;
    }
  }
  return count;
}

function installWhisperCuda({ confirm = false } = {}) {
  if (!confirm) {
    throw Object.assign(new Error('Confirme a instalação do pacote CUDA opcional.'), {
      statusCode: 400,
      code: 'CONFIRM_REQUIRED'
    });
  }
  if (activeInstall && activeInstall.status === 'installing') {
    return { ok: true, alreadyInstalling: true, gpu: inspectWhisperGpu() };
  }
  const current = inspectWhisperGpu();
  if (current.managedInstalled) {
    return { ok: true, alreadyInstalled: true, gpu: current };
  }
  if (process.platform !== 'win32') {
    throw Object.assign(new Error('O pacote automático CUDA do Phanes está disponível apenas no Windows.'), {
      statusCode: 400,
      code: 'UNSUPPORTED_PLATFORM'
    });
  }

  const job = {
    status: 'installing',
    step: 'Preparando instalação do runtime CUDA (cuBLAS + cuDNN)…',
    percent: 5,
    error: null,
    proc: null,
    cancelled: false,
    startedAt: Date.now(),
    promise: null
  };
  activeInstall = job;
  job.promise = runInstall(job);
  return { ok: true, started: true, gpu: inspectWhisperGpu() };
}

async function runInstall(job) {
  const destDir = managedCudaDir();
  const stageRoot = `${destDir}.staging-${Date.now()}`;
  const flatDir = path.join(stageRoot, 'dlls');
  const pipDir = path.join(stageRoot, 'pip');
  try {
    await fsp.mkdir(path.dirname(destDir), { recursive: true });
    await fsp.mkdir(stageRoot, { recursive: true });

    // Fonte local para testes offline/CI (CREATIVE_STUDIO_WHISPER_CUDA_SOURCE)
    const localSrc = process.env.CREATIVE_STUDIO_WHISPER_CUDA_SOURCE;
    if (localSrc && fs.existsSync(localSrc)) {
      job.step = 'Copiando bibliotecas CUDA da fonte local…';
      job.percent = 45;
      await collectDllsIntoTarget(localSrc, flatDir);
    } else {
      const caps = getToolCapabilities();
      const py = caps.python?.path;
      if (!py) throw new Error('Python local não encontrado para baixar o pacote CUDA.');
      job.step = 'Baixando nvidia-cublas-cu12 e nvidia-cudnn-cu12 (~780 MB)…';
      job.percent = 18;
      await new Promise((resolve, reject) => {
        if (job.cancelled) return reject(Object.assign(new Error('Instalação cancelada'), { code: 'CANCELLED' }));
        const args = [
          '-m', 'pip', 'install',
          '--target', pipDir,
          '--no-deps',
          '--only-binary=:all:',
          '--disable-pip-version-check',
          '--progress-bar', 'off',
          'nvidia-cublas-cu12',
          'nvidia-cudnn-cu12'
        ];
        const proc = spawn(py, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
        });
        job.proc = proc;
        let out = '';
        let err = '';
        const bump = text => {
          const s = String(text || '');
          if (/Downloading\s+nvidia_cublas/i.test(s)) { job.step = 'Baixando cuBLAS (CUDA 12)…'; job.percent = Math.max(job.percent, 35); }
          if (/Downloading\s+nvidia_cudnn/i.test(s)) { job.step = 'Baixando cuDNN (CUDA 12)…'; job.percent = Math.max(job.percent, 60); }
          if (/Installing collected packages/i.test(s)) { job.step = 'Extraindo DLLs CUDA…'; job.percent = Math.max(job.percent, 82); }
        };
        proc.stdout.on('data', d => { const t = d.toString('utf8'); out = (out + t).slice(-4000); bump(t); });
        proc.stderr.on('data', d => { const t = d.toString('utf8'); err = (err + t).slice(-4000); bump(t); });
        proc.on('error', reject);
        proc.on('close', code => {
          job.proc = null;
          if (job.cancelled) return reject(Object.assign(new Error('Instalação cancelada'), { code: 'CANCELLED' }));
          if (code === 0) resolve();
          else reject(new Error(`Falha ao instalar pacote CUDA (pip código ${code}): ${(err || out).trim().slice(-400)}`));
        });
      });

      job.step = 'Organizando bibliotecas CUDA…';
      job.percent = 90;
      await collectDllsIntoTarget(pipDir, flatDir);
    }

    if (job.cancelled) throw Object.assign(new Error('Instalação cancelada'), { code: 'CANCELLED' });

    const check = inspectManagedCudaDir(flatDir);
    if (!check.hasCublas) {
      throw new Error('Pacote CUDA baixado sem cublas64_12.dll válida.');
    }

    await fsp.rm(destDir, { recursive: true, force: true });
    await fsp.rename(flatDir, destDir);
    invalidateToolCache();
    job.status = 'ready';
    job.step = 'Aceleração CUDA instalada e pronta';
    job.percent = 100;
    job.error = null;
  } catch (err) {
    if (job.cancelled || err?.code === 'CANCELLED') {
      job.status = 'cancelled';
      job.step = 'Instalação cancelada';
      job.error = null;
    } else {
      job.status = 'failed';
      job.step = 'Falha na instalação do pacote CUDA';
      job.error = String(err?.message || err).slice(0, 400);
    }
  } finally {
    job.proc = null;
    await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function cancelWhisperCuda() {
  if (activeInstall && activeInstall.status === 'installing') {
    activeInstall.cancelled = true;
    if (activeInstall.proc) {
      try { killProcessTree(activeInstall.proc); } catch {}
    }
    activeInstall.status = 'cancelled';
    activeInstall.step = 'Instalação cancelada';
  }
  return inspectWhisperGpu();
}

async function removeWhisperCuda({ confirm = false } = {}) {
  if (!confirm) {
    throw Object.assign(new Error('Confirme a remoção do pacote CUDA opcional.'), {
      statusCode: 400,
      code: 'CONFIRM_REQUIRED'
    });
  }
  cancelWhisperCuda();
  const dir = managedCudaDir();
  let removed = false;
  if (fs.existsSync(dir)) {
    await fsp.rm(dir, { recursive: true, force: true });
    removed = true;
  }
  if (activeInstall && activeInstall.status !== 'installing') activeInstall = null;
  invalidateToolCache();
  return { ok: true, removed, gpu: inspectWhisperGpu() };
}

function buildCudaEnv(baseEnv = {}) {
  const dirs = getCudaDllDirs();
  if (!dirs.length) return baseEnv;
  const sep = process.platform === 'win32' ? ';' : ':';
  const prevDirs = baseEnv.CREATIVE_STUDIO_CUDA_DLL_DIRS || process.env.CREATIVE_STUDIO_CUDA_DLL_DIRS || '';
  const allDirs = [...dirs, ...(prevDirs ? prevDirs.split(sep).filter(Boolean) : [])];
  const prevPath = baseEnv.PATH || process.env.PATH || '';
  return {
    ...baseEnv,
    CREATIVE_STUDIO_CUDA_DLL_DIRS: [...new Set(allDirs)].join(sep),
    PATH: [...new Set(allDirs)].join(sep) + (prevPath ? sep + prevPath : '')
  };
}

module.exports = {
  managedCudaDir,
  getCudaDllDirs,
  inspectManagedCudaDir,
  getWhisperDevicePreference,
  setWhisperDevicePreference,
  inspectWhisperGpu,
  installWhisperCuda,
  cancelWhisperCuda,
  removeWhisperCuda,
  buildCudaEnv,
  ESTIMATED_BYTES
};
