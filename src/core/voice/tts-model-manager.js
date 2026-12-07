'use strict';

// Optional, revision-pinned data. Nothing here downloads on import or startup.
// Two local providers share this manager: Qwen3-TTS (default) and Chatterbox Multilingual pt-BR. Each has its own
// root, Python runtime and pinned lock; the content-addressed blob store deduplicates files shared by checkpoints.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { spawnSync } = require('node:child_process');
const { getAppDataDir, getToolCapabilities, killProcessTree } = require('../../integrations/tool-locator');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const LOCK = require('../../assets/tts/checkpoints.json');
const CHATTERBOX_LOCK = require('../../assets/tts/chatterbox-checkpoints.json');
const LANGUAGES = ['Portuguese', 'English', 'Spanish', 'Chinese', 'Japanese', 'Korean', 'German', 'French', 'Russian', 'Italian', 'Auto'];
const SPEAKERS = ['Vivian', 'Serena', 'Uncle_Fu', 'Dylan', 'Eric', 'Ryan', 'Aiden', 'Ono_Anna', 'Sohee'];
const QWEN = 'qwen3-tts', CHATTERBOX = 'chatterbox';
const PROVIDERS = {
  [QWEN]: {
    id: QWEN, label: 'Qwen3-TTS', dir: 'qwen3-tts', env: 'CREATIVE_STUDIO_TTS_HOME', worker: 'qwen_worker.py', receiptKey: 'qwenTts', fingerprint: 'qwen-tts/0.1.1',
    python: [[3, 12]], torch: '2.9.1', cudaIndex: 'cu128', requirements: 'requirements.txt', constraints: 'runtime-constraints.txt', probe: 'runtime_probe.py', noDeps: false,
    languages: LANGUAGES, speakers: SPEAKERS, defaultSpeaker: 'Ryan', segmentChars: 420,
    plan: { sources: ['https://pypi.org/project/qwen-tts/0.1.1/', 'https://download.pytorch.org/whl/cu128'], estimatedGB: '3–5', dependencies: 'Python 3.12, torch/torchaudio 2.9.1, qwen-tts 0.1.1; ambiente separado do Whisper', license: 'Apache-2.0 (Qwen); BSD (PyTorch); inventário transitivo no recibo' },
    notice: 'Português é suportado; sotaque brasileiro e naturalidade exigem avaliação auditiva. O 0.6B CustomVoice não aceita estilo. VoiceDesign pode variar a identidade entre falas.'
  },
  [CHATTERBOX]: {
    id: CHATTERBOX, label: 'Chatterbox Multilingual pt-BR', dir: 'chatterbox-tts', env: 'CREATIVE_STUDIO_CHATTERBOX_HOME', worker: 'chatterbox_worker.py', receiptKey: 'chatterboxTts', fingerprint: `chatterbox-tts/${CHATTERBOX_LOCK.package.version}+w3`,
    python: [[3, 12], [3, 11]], torch: '2.6.0', cudaIndex: 'cu124', requirements: 'chatterbox-requirements.txt', constraints: null, probe: 'chatterbox_runtime_probe.py', noDeps: true,
    languages: ['Portuguese'], speakers: ['Padrao'], defaultSpeaker: 'Padrao', segmentChars: 280, segmentMinChars: 60,
    plan: { sources: [CHATTERBOX_LOCK.package.source, 'https://download.pytorch.org/whl/cu124'], estimatedGB: '4–6', dependencies: `Python 3.12 (ou 3.11), torch/torchaudio 2.6.0, chatterbox-tts ${CHATTERBOX_LOCK.package.version}; ambiente próprio, separado do Qwen e do Whisper`, license: 'MIT (Chatterbox, Resemble AI); BSD (PyTorch); inventário transitivo no recibo', limits: 'PyTorch 2.6.0 + CUDA 12.4 não cobre GPUs RTX série 50; nelas use device=cpu (lento).' },
    notice: 'Modelo ajustado para português do Brasil (só pt-BR). Medido no motor real: a voz de referência (checkpoint chatterbox-pt-br-clone com um perfil autorizado gravado em pt-BR) é o modo confiável; a voz embutida vem de uma referência em inglês e troca ou inventa palavras com mais frequência — confira a transcrição antes de usar. Sem instruções de estilo: a expressividade vem de sampling.exaggeration. Trechos de 60 a ~280 caracteres por geração (frases curtas são reunidas). Toda saída leva a marca d\'água inaudível Perth, aplicada pelo próprio Chatterbox.'
  }
};
const provider = id => PROVIDERS[id || QWEN] || fail('TTS_PROVIDER_UNKNOWN', `Provedor de voz desconhecido: ${id}`);
const MODELS = [
  ...LOCK.models.map(m => ({ ...m, provider: QWEN, family: m.id.split('-')[0], mode: m.id.endsWith('Base') ? 'clone' : m.id.endsWith('VoiceDesign') ? 'design' : 'custom', instructions: m.id.startsWith('1.7B') && !m.id.endsWith('Base') })),
  ...CHATTERBOX_LOCK.models.map(m => ({ ...m, provider: CHATTERBOX, family: 'Chatterbox', instructions: false, package: CHATTERBOX_LOCK.package }))
].map(m => ({ ...m, bytes: m.files.reduce((s, f) => s + f.bytes, 0), source: `https://huggingface.co/${m.repo}/tree/${m.revision}`, sources: [...new Set(m.files.map(f => `https://huggingface.co/${f.repo || m.repo}/tree/${f.revision || m.revision}`))] }));
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
const rootDir = (id = QWEN) => { const p = provider(id); return path.resolve(process.env[p.env] || path.join(getAppDataDir(), 'optional', p.dir)); };
const pythonPath = (id = QWEN) => path.join(rootDir(id), 'runtime', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const read = (f, fallback = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const model = id => MODELS.find(m => m.id === id) || fail('TTS_MODEL_UNKNOWN', 'Checkpoint de voz desconhecido');
const providerOf = id => provider(model(id).provider);
const modelDir = id => path.join(rootDir(model(id).provider), 'models', model(id).id, model(id).revision);
const speakersOf = id => providerOf(id).speakers;
const languagesOf = id => providerOf(id).languages;
const blobKey = f => f.sha256 || `git-${f.gitOid}`;
const blobPath = (f, id = QWEN) => path.join(rootDir(id), 'blobs', blobKey(f));
const fileUrl = (m, f) => `https://huggingface.co/${f.repo || m.repo}/resolve/${f.revision || m.revision}/${f.name}`;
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
  const pending = m.files.filter(f => { try { return fs.statSync(blobPath(f, m.provider)).size !== f.bytes; } catch { return true; } });
  return { modelId: id, provider: m.provider, revision: m.revision, source: m.source, ...(m.sources.length > 1 ? { sources: m.sources } : {}), license: m.license, bytes: m.bytes, downloadBytes: pending.reduce((s, f) => s + f.bytes, 0), destination: modelDir(id), runtimeRequired: !fs.existsSync(pythonPath(m.provider)), offlineAfterInstallation: true };
}
function runtimeStatus(id = QWEN) {
  const p = provider(id), receipt = read(path.join(rootDir(id), 'runtime-receipt.json'));
  const { packages, ...summary } = receipt || {};
  return { installed: fs.existsSync(pythonPath(id)) && Boolean(receipt?.[p.receiptKey]), receipt: receipt ? summary : null, dependencyInventory: receipt ? path.join(rootDir(id), 'runtime-receipt.json') : null, python: pythonPath(id), optional: true };
}
const runtimeInstalled = id => runtimeStatus(id).installed;
function installationState() {
  // one install at a time across providers (shared lease); report the running one, else the most recent
  const all = Object.keys(PROVIDERS).map(id => read(path.join(rootDir(id), 'installation.json'))).filter(Boolean);
  return all.find(s => s.status === 'running') || all.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0] || null;
}
function status() {
  const installedModels = MODELS.filter(m => installed(m.id));
  const unique = new Map(installedModels.flatMap(m => m.files.map(f => [`${m.provider}:${blobKey(f)}`, f.bytes])));
  const runtimes = Object.fromEntries(Object.keys(PROVIDERS).map(id => [id, runtimeStatus(id)]));
  const managed = Object.values(runtimes).reduce((s, r) => s + (r.receipt?.managedFilesBytes || 0), 0);
  return { provider: QWEN, root: rootDir(QWEN), runtime: runtimes[QWEN], languages: LANGUAGES, speakers: SPEAKERS,
    providers: Object.values(PROVIDERS).map(p => ({ id: p.id, label: p.label, root: rootDir(p.id), runtime: runtimes[p.id], languages: p.languages, speakers: p.speakers, runtimePlan: { destination: path.join(rootDir(p.id), 'runtime'), ...p.plan }, notice: p.notice, ...(p.id === CHATTERBOX ? { package: CHATTERBOX_LOCK.package, watermark: 'Perth (inaudível, aplicada pelo Chatterbox a toda saída)' } : {}) })),
    models: MODELS.map(({ files, package: _pkg, ...m }) => ({ ...m, providerLabel: provider(m.provider).label, installed: installedModels.some(x => x.id === m.id), ...installPlan(m.id) })), storage: { modelUniqueBytes: [...unique.values()].reduce((a, b) => a + b, 0), runtimeManagedBytes: managed || null }, installation: installationState(), notice: PROVIDERS[QWEN].notice };
}
let installation = null;
function beginInstall(id, { confirm = false } = {}) {
  const plan = installPlan(id);
  if (!confirm) return { code: 'CONFIRMATION_REQUIRED', plan };
  const prov = model(id).provider;
  return startOperation('model-install', async (signal, progress) => {
    const m = model(id), dir = modelDir(id);
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(path.join(rootDir(prov), 'blobs'), { recursive: true });
    let completed = 0;
    for (const f of m.files) {
      signal.throwIfAborted();
      const blob = blobPath(f, prov), target = path.join(dir, f.name);
      let valid = false;
      try { valid = fs.statSync(blob).size === f.bytes && await digest(blob, f) === (f.sha256 || f.gitOid); } catch {}
      if (!valid) {
        const temp = `${blob}.part`;
        try {
          await transfer(fileUrl(m, f), temp, f.bytes, signal, count => progress({ file: f.name, bytes: completed + count, totalBytes: m.bytes, progress: Math.floor((completed + count) / m.bytes * 100) }));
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
  }, { modelId: id }, prov);
}
function startOperation(kind, fn, details = {}, prov = QWEN) {
  if (installation) fail('TTS_INSTALL_BUSY', 'Já existe uma instalação em andamento');
  let release;
  try { release = require('../gpu-lease').acquire(kind, 'install-lease.json'); } catch (e) { if (e.code === 'GPU_BUSY') fail('TTS_INSTALL_BUSY', 'Já existe uma instalação ou remoção em outro processo'); throw e; }
  const controller = new AbortController(), root = rootDir(prov);
  const state = { id: crypto.randomUUID(), kind, provider: prov, ...details, status: 'running', progress: 0, startedAt: new Date().toISOString(), pid: process.pid };
  fs.mkdirSync(root, { recursive: true });
  fs.rmSync(path.join(root, 'installation.cancel'), { force: true });
  const cancelPoll = setInterval(() => { if (fs.existsSync(path.join(root, 'installation.cancel'))) controller.abort(); }, 1000); cancelPoll.unref();
  let last = 0;
  const persist = patch => { Object.assign(state, patch); if (state.status !== 'running' || Date.now() - last > 700) { atomicWriteJsonSync(path.join(root, 'installation.json'), state); last = Date.now(); } };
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
function setupRuntime({ confirm = false, device = 'cuda', provider: prov, modelId } = {}) {
  const id = prov || (modelId ? model(modelId).provider : QWEN), p = provider(id), root = rootDir(id);
  if (!confirm) return { code: 'CONFIRMATION_REQUIRED', provider: id, plan: { destination: path.join(root, 'runtime'), ...p.plan } };
  if (!['cuda', 'cpu'].includes(device)) fail('TTS_DEVICE', 'device deve ser cuda ou cpu');
  return startOperation('runtime-install', async (signal, progress) => {
    const local = process.env.LOCALAPPDATA || '';
    const candidates = [getToolCapabilities().python.path, ...p.python.flatMap(([a, b]) => [path.join(local, `Programs/Python/Python${a}${b}/python.exe`), `C:/Python${a}${b}/python.exe`])];
    const accepted = p.python.map(([a, b]) => `(${a},${b})`).join(',');
    const base = candidates.filter(Boolean).find(exe => {
      const r = spawnSync(exe, ['-I', '-c', `import sys,venv,ensurepip; assert sys.version_info[:2] in (${accepted},)`], { windowsHide: true, timeout: 15000 });
      return r.status === 0;
    });
    const wanted = p.python.map(([a, b]) => `${a}.${b}`).join(' ou ');
    if (!base) fail('TTS_PYTHON_REQUIRED', `Atualize o Phanes (o Python que vem com as versões novas já cria o ambiente das vozes) ou instale Python ${wanted} x64 completo (python.org) e configure esse Python nas Dependências. Depois repita a instalação opcional.`);
    await fsp.rm(path.join(root, 'runtime-receipt.json'), { force: true });
    await runPython(base, ['-m', 'venv', '--copies', path.join(root, 'runtime')], signal, progress);
    const py = pythonPath(id), tts = path.resolve(__dirname, '../../tts');
    await runPython(py, ['-m', 'pip', 'install', `torch==${p.torch}`, `torchaudio==${p.torch}`, '--index-url', `https://download.pytorch.org/whl/${device === 'cuda' ? p.cudaIndex : 'cpu'}`], signal, progress);
    await runPython(py, ['-m', 'pip', 'install', '-r', path.join(tts, p.requirements), ...(p.constraints ? ['-c', path.join(tts, p.constraints)] : [])], signal, progress);
    // the engine itself is installed without dependency resolution: its dependencies are the reviewed list above and
    // torch stays the build chosen for this machine (the package pins torch, which would replace a CUDA build)
    if (p.noDeps) await runPython(py, ['-m', 'pip', 'install', '--no-deps', `${CHATTERBOX_LOCK.package.name}==${CHATTERBOX_LOCK.package.version}`], signal, progress);
    await runPython(py, [path.join(tts, p.probe), path.join(root, 'runtime-receipt.json')], signal, progress);
    const { packages, ...receipt } = read(path.join(root, 'runtime-receipt.json'));
    return receipt;
  }, { runtime: id }, id);
}
async function remove(id, { confirm = false, runtime = false, provider: prov } = {}) {
  const target = runtime ? (prov || (id ? model(id).provider : QWEN)) : model(id).provider;
  if (!confirm) return { code: 'CONFIRMATION_REQUIRED', modelId: id, runtime, provider: target };
  if (installation || require('./tts-provider').ttsProvider.busy) fail('TTS_BUSY', 'Aguarde ou cancele a operação antes de remover');
  const release = require('../gpu-lease').acquire('tts-component-removal');
  let releaseInstall;
  try {
  releaseInstall = require('../gpu-lease').acquire('tts-component-removal', 'install-lease.json');
  if (runtime) {
    await fsp.rm(path.join(rootDir(target), 'runtime'), { recursive: true, force: true });
    await fsp.rm(path.join(rootDir(target), 'runtime-receipt.json'), { force: true });
  } else {
    const m = model(id);
    await fsp.rm(path.join(rootDir(target), 'models', m.id), { recursive: true, force: true });
    const keep = new Set(MODELS.filter(x => x.id !== id && x.provider === target && installed(x.id)).flatMap(x => x.files.map(blobKey)));
    for (const f of m.files) if (!keep.has(blobKey(f))) await fsp.rm(blobPath(f, target), { force: true });
  }
  return { ok: true, status: status() };
  } finally { releaseInstall?.(); release(); }
}
function cancelInstall({ ownedOnly = false } = {}) {
  if (installation) installation.controller.abort();
  else if (!ownedOnly) for (const id of Object.keys(PROVIDERS)) if (read(path.join(rootDir(id), 'installation.json'))?.status === 'running') { fs.mkdirSync(rootDir(id), { recursive: true }); fs.writeFileSync(path.join(rootDir(id), 'installation.cancel'), 'cancel'); }
  return { ok: true };
}
module.exports = { MODELS, LANGUAGES, SPEAKERS, PROVIDERS, rootDir, pythonPath, modelDir, model, providerOf, speakersOf, languagesOf, installed, status, runtimeStatus, runtimeInstalled, beginInstall, installPlan, setupRuntime, verify, remove, cancelInstall, read };
