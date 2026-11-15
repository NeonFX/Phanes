'use strict';

// Optional, revision-pinned data. Nothing here downloads on import or startup.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { spawnSync } = require('node:child_process');
const { getAppDataDir, getToolCapabilities, killProcessTree } = require('../integrations/tool-locator');
const { atomicWriteJsonSync } = require('./storage');
const LOCK = require('../assets/tts/checkpoints.json');
const LANGUAGES = ['Portuguese', 'English', 'Spanish', 'Chinese', 'Japanese', 'Korean', 'German', 'French', 'Russian', 'Italian', 'Auto'];
const SPEAKERS = ['Vivian', 'Serena', 'Uncle_Fu', 'Dylan', 'Eric', 'Ryan', 'Aiden', 'Ono_Anna', 'Sohee'];
const MODELS = LOCK.models.map(m => ({ ...m, family: m.id.split('-')[0], mode: m.id.endsWith('Base') ? 'clone' : m.id.endsWith('VoiceDesign') ? 'design' : 'custom', instructions: m.id.startsWith('1.7B') && !m.id.endsWith('Base'), bytes: m.files.reduce((s, f) => s + f.bytes, 0), source: `https://huggingface.co/${m.repo}/tree/${m.revision}` }));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const rootDir = () => path.resolve(process.env.CREATIVE_STUDIO_TTS_HOME || path.join(getAppDataDir(), 'optional', 'qwen3-tts'));
const pythonPath = () => path.join(rootDir(), 'runtime', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const read = (f, fallback = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const model = id => MODELS.find(m => m.id === id) || fail('TTS_MODEL_UNKNOWN', 'Checkpoint Qwen3-TTS desconhecido');
const modelDir = id => path.join(rootDir(), 'models', model(id).id, model(id).revision);
const blobKey = f => f.sha256 || `git-${f.gitOid}`;
const blobPath = f => path.join(rootDir(), 'blobs', blobKey(f));
function installed(id) {
  const m = model(id), d = modelDir(id), receipt = read(path.join(d, 'installed.json'));
  return receipt?.revision === m.revision && m.files.every(f => { try { return fs.statSync(path.join(d, f.name)).size === f.bytes; } catch { return false; } });
}
async function digest(file, entry) {
  const hash = crypto.createHash(entry.sha256 ? 'sha256' : 'sha1');
  if (!entry.sha256) hash.update(`blob ${entry.bytes}\0`);
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function transfer(url, temp, bytes, signal, progress) {
  // Bounded range requests avoid slow single-connection CDN transfers. The final
  // whole-file hash is mandatory; a server that ignores ranges is rejected.
  const siblingController = new AbortController();
  const transferSignal = AbortSignal.any([signal, siblingController.signal]);
  const out = await fsp.open(temp, 'w'); let received = 0;
  try {
    const size = 16 * 1024 * 1024;
    let cursor = 0;
    const next = async () => {
      while (cursor < bytes) {
        const start = cursor, end = Math.min(bytes, cursor + size) - 1; cursor = end + 1;
        let offset = start;
        const response = await fetch(url, { signal: AbortSignal.any([transferSignal, AbortSignal.timeout(120000)]), headers: bytes > size ? { Range: `bytes=${start}-${end}` } : {} });
        if (!response.ok || (bytes > size && (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end}/${bytes}`))) fail('TTS_DOWNLOAD_FAILED', `Resposta HTTP/range inválida: ${response.status}`);
        for await (const chunk of response.body) {
          transferSignal.throwIfAborted();
          if (offset + chunk.length > end + 1) fail('TTS_INTEGRITY', 'Download excedeu o tamanho oficial');
          let written = 0;
          while (written < chunk.length) { const r = await out.write(chunk, written, chunk.length - written, offset + written); written += r.bytesWritten; }
          offset += chunk.length; received += chunk.length; progress(received);
        }
        if (offset !== end + 1) fail('TTS_INTEGRITY', 'Download incompleto');
      }
    };
    const results = await Promise.allSettled(Array.from({ length: bytes > size ? 8 : 1 }, async () => { try { await next(); } catch (e) { siblingController.abort(); throw e; } }));
    const error = results.find(r => r.status === 'rejected'); if (error) throw error.reason;
  } finally { await out.close(); }
}
async function verify(id) {
  const m = model(id), errors = [];
  for (const f of m.files) {
    try { if (fs.statSync(path.join(modelDir(id), f.name)).size !== f.bytes || await digest(path.join(modelDir(id), f.name), f) !== (f.sha256 || f.gitOid)) errors.push(f.name); }
    catch { errors.push(f.name); }
  }
  return { ok: !errors.length, modelId: id, revision: m.revision, errors, verifiedAt: new Date().toISOString() };
}
function installPlan(id) {
  const m = model(id);
  const pending = m.files.filter(f => { try { return fs.statSync(blobPath(f)).size !== f.bytes; } catch { return true; } });
  return { modelId: id, revision: m.revision, source: m.source, license: m.license, bytes: m.bytes, downloadBytes: pending.reduce((s, f) => s + f.bytes, 0), destination: modelDir(id), runtimeRequired: !fs.existsSync(pythonPath()), offlineAfterInstallation: true };
}
function status() {
  const receipt = read(path.join(rootDir(), 'runtime-receipt.json'));
  const { packages, ...summary } = receipt || {};
  const installedModels = MODELS.filter(m => installed(m.id));
  const unique = new Map(installedModels.flatMap(m => m.files.map(f => [blobKey(f), f.bytes])));
  return { provider: 'qwen3-tts', root: rootDir(), runtime: { installed: fs.existsSync(pythonPath()) && Boolean(receipt?.qwenTts), receipt: receipt ? summary : null, dependencyInventory: receipt ? path.join(rootDir(), 'runtime-receipt.json') : null, python: pythonPath(), optional: true }, languages: LANGUAGES, speakers: SPEAKERS,
    models: MODELS.map(({ files, ...m }) => ({ ...m, installed: installedModels.some(x => x.id === m.id), ...installPlan(m.id) })), storage: { modelUniqueBytes: [...unique.values()].reduce((a, b) => a + b, 0), runtimeManagedBytes: receipt?.managedFilesBytes || null }, installation: read(path.join(rootDir(), 'installation.json')), notice: 'Português é suportado; sotaque brasileiro e naturalidade exigem avaliação auditiva. O 0.6B CustomVoice não aceita estilo. VoiceDesign pode variar a identidade entre falas.' };
}
let installation = null;
function beginInstall(id, { confirm = false } = {}) {
  const plan = installPlan(id);
  if (!confirm) return { code: 'CONFIRMATION_REQUIRED', plan };
  return startOperation('model-install', async (signal, progress) => {
    const m = model(id), dir = modelDir(id);
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(path.join(rootDir(), 'blobs'), { recursive: true });
    let completed = 0;
    for (const f of m.files) {
      signal.throwIfAborted();
      const blob = blobPath(f), target = path.join(dir, f.name);
      let valid = false;
      try { valid = fs.statSync(blob).size === f.bytes && await digest(blob, f) === (f.sha256 || f.gitOid); } catch {}
      if (!valid) {
        const temp = `${blob}.part`;
        try {
          await transfer(`https://huggingface.co/${m.repo}/resolve/${m.revision}/${f.name}`, temp, f.bytes, signal, count => progress({ file: f.name, bytes: completed + count, totalBytes: m.bytes, progress: Math.floor((completed + count) / m.bytes * 100) }));
          if (await digest(temp, f) !== (f.sha256 || f.gitOid)) fail('TTS_INTEGRITY', `Hash divergente: ${f.name}`);
          await fsp.rename(temp, blob);
        } finally { await fsp.rm(temp, { force: true }).catch(() => {}); }
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await fsp.rm(target, { force: true });
      // Hardlinks also work on Windows without Developer Mode. Cross-volume copies are explicit.
      try { await fsp.link(blob, target); } catch { await fsp.copyFile(blob, target); }
      completed += f.bytes;
    }
    const result = await verify(id); if (!result.ok) fail('TTS_INTEGRITY', result.errors.join(', '));
    atomicWriteJsonSync(path.join(dir, 'installed.json'), { ...plan, ...result, checkedAgainst: 'LFS SHA-256 / Git blob SHA-1', installedAt: new Date().toISOString() });
    progress({ bytes: m.bytes, totalBytes: m.bytes, progress: 100, file: null, step: 'Checkpoint verificado e instalado' });
    return result;
  }, { modelId: id });
}
function startOperation(kind, fn, details = {}) {
  if (installation) fail('TTS_INSTALL_BUSY', 'Já existe uma instalação em andamento');
  let release;
  try { release = require('./gpu-lease').acquire(kind, 'install-lease.json'); } catch (e) { if (e.code === 'GPU_BUSY') fail('TTS_INSTALL_BUSY', 'Já existe uma instalação ou remoção em outro processo'); throw e; }
  const controller = new AbortController();
  const state = { id: crypto.randomUUID(), kind, ...details, status: 'running', progress: 0, startedAt: new Date().toISOString(), pid: process.pid };
  fs.mkdirSync(rootDir(), { recursive: true });
  fs.rmSync(path.join(rootDir(), 'installation.cancel'), { force: true });
  const cancelPoll = setInterval(() => { if (fs.existsSync(path.join(rootDir(), 'installation.cancel'))) controller.abort(); }, 1000); cancelPoll.unref();
  let last = 0;
  const persist = patch => { Object.assign(state, patch); if (state.status !== 'running' || Date.now() - last > 700) { atomicWriteJsonSync(path.join(rootDir(), 'installation.json'), state); last = Date.now(); } };
  installation = { controller, state }; persist({});
  installation.promise = Promise.resolve().then(() => fn(controller.signal, persist)).then(result => persist({ status: 'completed', progress: 100, result }), e => persist({ status: controller.signal.aborted ? 'cancelled' : 'failed', error: { code: e.code || 'TTS_INSTALL_FAILED', message: e.message } })).finally(() => { clearInterval(cancelPoll); release(); installation = null; });
  return { installation: { ...state } };
}
function runPython(exe, args, signal, progress) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' } });
    let tail = '';
    const onAbort = () => killProcessTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', c => { tail = (tail + c).slice(-3000); progress({ step: tail.split(/\r?\n/).filter(Boolean).pop()?.slice(0, 250) }); });
    child.on('error', reject);
    child.on('close', code => { signal?.removeEventListener('abort', onAbort); if (code === 0 && !signal?.aborted) resolve(); else reject(Object.assign(new Error(tail || `Python encerrou (${code})`), { code: signal?.aborted ? 'CANCELLED' : 'TTS_RUNTIME_SETUP' })); });
  });
}
function setupRuntime({ confirm = false, device = 'cuda' } = {}) {
  if (!confirm) return { code: 'CONFIRMATION_REQUIRED', plan: { destination: path.join(rootDir(), 'runtime'), sources: ['https://pypi.org/project/qwen-tts/0.1.1/', 'https://download.pytorch.org/whl/cu128'], estimatedGB: '3–5', dependencies: 'Python 3.12, torch/torchaudio 2.9.1, qwen-tts 0.1.1; ambiente separado do Whisper', license: 'Apache-2.0 (Qwen); BSD (PyTorch); inventário transitivo no recibo' } };
  if (!['cuda', 'cpu'].includes(device)) fail('TTS_DEVICE', 'device deve ser cuda ou cpu');
  return startOperation('runtime-install', async (signal, progress) => {
    const candidates = [getToolCapabilities().python.path, path.join(process.env.LOCALAPPDATA || '', 'Programs/Python/Python312/python.exe'), 'C:/Python312/python.exe'];
    const base = candidates.filter(Boolean).find(exe => {
      const r = spawnSync(exe, ['-I', '-c', 'import sys,venv,ensurepip; assert sys.version_info[:2] == (3,12)'], { windowsHide: true, timeout: 15000 });
      return r.status === 0;
    });
    if (!base) fail('TTS_PYTHON_REQUIRED', 'Instale Python 3.12 x64 completo (python.org) ou configure esse Python nas Dependências. O Python compacto do Whisper é preservado e não contém venv/pip. Depois repita a instalação opcional.');
    await fsp.rm(path.join(rootDir(), 'runtime-receipt.json'), { force: true });
    await runPython(base, ['-m', 'venv', '--copies', path.join(rootDir(), 'runtime')], signal, progress);
    await runPython(pythonPath(), ['-m', 'pip', 'install', 'torch==2.9.1', 'torchaudio==2.9.1', '--index-url', `https://download.pytorch.org/whl/${device === 'cuda' ? 'cu128' : 'cpu'}`], signal, progress);
    await runPython(pythonPath(), ['-m', 'pip', 'install', '-r', path.resolve(__dirname, '../tts/requirements.txt'), '-c', path.resolve(__dirname, '../tts/runtime-constraints.txt')], signal, progress);
    await runPython(pythonPath(), [path.resolve(__dirname, '../tts/runtime_probe.py'), path.join(rootDir(), 'runtime-receipt.json')], signal, progress);
    const { packages, ...receipt } = read(path.join(rootDir(), 'runtime-receipt.json'));
    return receipt;
  });
}
async function remove(id, { confirm = false, runtime = false } = {}) {
  if (!confirm) return { code: 'CONFIRMATION_REQUIRED', modelId: id, runtime };
  if (installation || require('./tts-provider').ttsProvider.busy) fail('TTS_BUSY', 'Aguarde ou cancele a operação antes de remover');
  const release = require('./gpu-lease').acquire('tts-component-removal');
  let releaseInstall;
  try {
  releaseInstall = require('./gpu-lease').acquire('tts-component-removal', 'install-lease.json');
  if (runtime) {
    await fsp.rm(path.join(rootDir(), 'runtime'), { recursive: true, force: true });
    await fsp.rm(path.join(rootDir(), 'runtime-receipt.json'), { force: true });
  } else {
    const m = model(id);
    await fsp.rm(path.join(rootDir(), 'models', m.id), { recursive: true, force: true });
    const keep = new Set(MODELS.filter(x => x.id !== id && installed(x.id)).flatMap(x => x.files.map(blobKey)));
    for (const f of m.files) if (!keep.has(blobKey(f))) await fsp.rm(blobPath(f), { force: true });
  }
  return { ok: true, status: status() };
  } finally { releaseInstall?.(); release(); }
}
function cancelInstall({ ownedOnly = false } = {}) {
  if (installation) installation.controller.abort();
  else if (!ownedOnly && read(path.join(rootDir(), 'installation.json'))?.status === 'running') { fs.mkdirSync(rootDir(), { recursive: true }); fs.writeFileSync(path.join(rootDir(), 'installation.cancel'), 'cancel'); }
  return { ok: true };
}
module.exports = { MODELS, LANGUAGES, SPEAKERS, rootDir, pythonPath, modelDir, model, installed, status, beginInstall, installPlan, setupRuntime, verify, remove, cancelInstall, read };
