'use strict';

/**
 * Recursos opcionais: modelos locais que só alguns usam (separar voz e música, remover o fundo
 * de qualquer objeto, achar rostos para desfocar, buscar pelo que aparece na imagem). Não vêm no instalador; a pessoa instala e remove com um
 * clique (Motores ou direto no recurso), sempre com confirmação explícita.
 *
 * - Cada recurso vive em <appData>/addons/<id>/ com um addon.json (versão, arquivos, data).
 * - Download com tamanho e SHA-256 conferidos; arquivo parcial nunca vira instalado.
 * - Um recurso por vez instala; cancelar apaga o parcial; remover apaga a pasta inteira.
 * - CREATIVE_STUDIO_ADDON_SOURCE (pasta local) substitui a internet: instalação offline e testes.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');

const CATALOG = [
  {
    id: 'stems', version: 1, label: 'Separar voz e música', icon: 'music',
    about: 'Tira a voz de uma música ou a música de uma fala.',
    license: 'MIT (Ultimate Vocal Remover)',
    files: [{ name: 'Kim_Vocal_2.onnx', url: 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/Kim_Vocal_2.onnx', bytes: 66759214, sha256: 'ce74ef3b6a6024ce44211a07be9cf8bc6d87728cc852a68ab34eb8e58cde9c8b' }]
  },
  {
    id: 'cutout', version: 1, label: 'Remover fundo de objetos', icon: 'scissors',
    about: 'Recorta produtos, animais e objetos. Pessoas já funcionam sem isto.',
    license: 'Apache-2.0 (ISNet / DIS)',
    files: [{ name: 'isnet-general-use.onnx', url: 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx', bytes: 178648008, sha256: '60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a' }]
  },
  {
    id: 'faces', version: 1, label: 'Desfocar rostos', icon: 'eyeoff',
    about: 'Acha rostos, até pequenos no fundo, para desfocar.',
    license: 'MIT (YuNet, OpenCV Zoo)',
    files: [{ name: 'face_detection_yunet_2023mar.onnx', url: 'https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx', bytes: 232589, sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' }]
  },
  {
    id: 'objects', version: 1, label: 'Máscara de objeto', icon: 'target',
    about: 'Clique num objeto do vídeo e a máscara o segue.',
    license: 'Apache-2.0 (MobileSAM)',
    files: [
      { name: 'mobile_sam_image_encoder.onnx', url: 'https://huggingface.co/Acly/MobileSAM/resolve/main/mobile_sam_image_encoder.onnx', bytes: 28157093, sha256: '580f5fb648ea1062c0aabc26217aed56921985f03f0cbbd852bba81d760cc749' },
      { name: 'sam_mask_decoder_multi.onnx', url: 'https://huggingface.co/Acly/MobileSAM/resolve/main/sam_mask_decoder_multi.onnx', bytes: 16496559, sha256: '8976b90a87ba50a6a72217a5ff994f7d25ce16f2229fcc1ed259e1294c622ffe' }
    ]
  },
  {
    id: 'search', version: 1, label: 'Busca por conteúdo', icon: 'search',
    about: 'Acha trechos pelo que aparece na imagem, em português.',
    license: 'MIT (OpenAI CLIP) · Apache-2.0 (sentence-transformers)',
    files: [
      { name: 'vision_model_quantized.onnx', url: 'https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx', bytes: 89117001, sha256: '583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299' },
      { name: 'text_model_quint8_avx2.onnx', url: 'https://huggingface.co/sentence-transformers/clip-ViT-B-32-multilingual-v1/resolve/main/onnx/model_quint8_avx2.onnx', bytes: 135377779, sha256: 'fbc8fbeaa5237d96bd1bf430057c70d34de8334a463e933a5faa305f6caeed9c' },
      { name: 'text_dense.safetensors', url: 'https://huggingface.co/sentence-transformers/clip-ViT-B-32-multilingual-v1/resolve/main/2_Dense/model.safetensors', bytes: 1572984, sha256: 'd12568dc7300970a4d3dbb49068ad16cd89b99840b74b026f8e48071e9414f74' },
      { name: 'text_tokenizer.json', url: 'https://huggingface.co/sentence-transformers/clip-ViT-B-32-multilingual-v1/resolve/main/tokenizer.json', bytes: 1961847, sha256: '5b4e1a8171c81dfd666ae40265b9530c6e0b3d53923fe8ac493dcc84229adf81' }
    ]
  }
].map(a => ({ ...a, bytes: a.files.reduce((s, f) => s + f.bytes, 0) }));
const BY_ID = new Map(CATALOG.map(a => [a.id, a]));

const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, ...extra }); };

function baseDir() {
  if (process.env.CREATIVE_STUDIO_ADDONS_DIR) return process.env.CREATIVE_STUDIO_ADDONS_DIR;
  let app = null;
  try { app = require('./lib/desktop-settings').getAppDataDir?.(); } catch {}
  return path.join(app || path.join(process.env.LOCALAPPDATA || process.env.HOME || '.', 'CreativeStudio'), 'addons');
}
const dirOf = id => path.join(baseDir(), id);
const manifestOf = id => path.join(dirOf(id), 'addon.json');

function readManifest(id) {
  try { return JSON.parse(fs.readFileSync(manifestOf(id), 'utf8')); } catch { return null; }
}

function diskBytes(dir) {
  let n = 0;
  const walk = d => { let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of list) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { try { n += fs.statSync(p).size; } catch {} } } };
  walk(dir);
  return n;
}

/** Um recurso está pronto quando o manifesto é da versão atual e todos os arquivos têm o tamanho certo. */
function ready(id) {
  const a = BY_ID.get(id);
  if (!a) return false;
  const m = readManifest(id);
  if (!m || m.version !== a.version) return false;
  return a.files.every(f => (() => { try { return fs.statSync(path.join(dirOf(id), f.name)).size === f.bytes; } catch { return false; } })());
}

/** Caminho de um arquivo (ou pasta extraída) de um recurso pronto; erro claro se não estiver instalado. */
function resolve(id, name) {
  const a = BY_ID.get(id);
  if (!a) fail('ADDON_UNKNOWN', `Recurso desconhecido: ${id}`);
  if (!ready(id)) fail('ADDON_MISSING', `${a.label} não está instalado. Instale em Motores › Recursos opcionais.`, 412, { addon: id, bytes: a.bytes });
  return name ? path.join(dirOf(id), name) : dirOf(id);
}

const jobs = new Map(); // id → { state, bytes, total, file, error, abort }

function publicEntry(a) {
  const job = jobs.get(a.id);
  const installed = ready(a.id);
  const m = installed ? readManifest(a.id) : null;
  const state = job?.state === 'installing' ? 'installing' : installed ? 'ready' : job?.state === 'failed' ? 'failed' : (readManifest(a.id) ? 'outdated' : 'absent');
  return {
    id: a.id, label: a.label, about: a.about, icon: a.icon, license: a.license, version: a.version,
    bytes: a.bytes, state, installed,
    installedAt: m?.installedAt || null, diskBytes: installed ? diskBytes(dirOf(a.id)) : 0,
    progress: job?.state === 'installing' ? { bytes: job.bytes, total: job.total, file: job.file } : null,
    error: job?.state === 'failed' ? job.error : null,
    sources: a.files.map(f => ({ file: f.name, host: new URL(f.url).host, bytes: f.bytes }))
  };
}

function status(id) {
  if (id) { const a = BY_ID.get(id); if (!a) fail('ADDON_UNKNOWN', `Recurso desconhecido: ${id}`); return publicEntry(a); }
  return { dir: baseDir(), addons: CATALOG.map(publicEntry) };
}

function download(url, file, expected, job, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (job.aborted) return reject(Object.assign(new Error('Instalação cancelada.'), { code: 'ADDON_CANCELED' }));
    const req = https.get(url, { headers: { 'User-Agent': 'Phanes/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects > 6) return reject(new Error('Redirecionamentos demais no download.'));
        return download(new URL(res.headers.location, url).href, file, expected, job, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`O servidor respondeu ${res.statusCode} ao baixar ${path.basename(file)}.`)); }
      const out = fs.createWriteStream(file);
      const hash = crypto.createHash('sha256');
      let n = 0;
      job.abort = () => { req.destroy(Object.assign(new Error('Instalação cancelada.'), { code: 'ADDON_CANCELED' })); };
      res.on('data', c => { n += c.length; job.bytes += c.length; hash.update(c); if (n > expected) req.destroy(new Error('O arquivo veio maior que o esperado.')); });
      res.on('error', reject);
      out.on('error', reject);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve({ bytes: n, sha256: hash.digest('hex') })));
    });
    req.setTimeout(60000, () => req.destroy(new Error('A conexão parou de responder.')));
    req.on('error', reject);
  });
}

async function copyLocal(src, file, job) {
  if (!fs.existsSync(src)) fail('ADDON_SOURCE_MISSING', `Arquivo ausente na pasta de instalação offline: ${path.basename(src)}`);
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(src), ws = fs.createWriteStream(file);
    job.abort = () => rs.destroy(Object.assign(new Error('Instalação cancelada.'), { code: 'ADDON_CANCELED' }));
    rs.on('data', c => { job.bytes += c.length; hash.update(c); });
    rs.on('error', reject); ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
  return { bytes: fs.statSync(file).size, sha256: hash.digest('hex') };
}

async function runInstall(a, job) {
  const dir = dirOf(a.id);
  const tmp = path.join(baseDir(), `.${a.id}.partial`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const offline = process.env.CREATIVE_STUDIO_ADDON_SOURCE;
  try {
    for (const f of a.files) {
      job.file = f.name;
      const target = path.join(tmp, f.name);
      const got = offline ? await copyLocal(path.join(offline, f.name), target, job) : await download(f.url, target, f.bytes, job);
      if (got.bytes !== f.bytes || got.sha256 !== f.sha256) fail('ADDON_HASH_MISMATCH', `${f.name} chegou diferente do esperado e foi descartado. Tente de novo.`);
    }
    fs.writeFileSync(path.join(tmp, 'addon.json'), JSON.stringify({ id: a.id, version: a.version, installedAt: new Date().toISOString(), files: a.files.map(f => f.name), license: a.license }, null, 2));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    jobs.delete(a.id);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (job.aborted || e.code === 'ADDON_CANCELED') jobs.delete(a.id);
    else Object.assign(job, { state: 'failed', error: { code: e.code || 'ADDON_INSTALL_FAILED', message: e.message } });
  }
}

/** Inicia a instalação em segundo plano. Sem confirm, só descreve o que seria baixado. */
function install(id, { confirm } = {}) {
  const a = BY_ID.get(id);
  if (!a) fail('ADDON_UNKNOWN', `Recurso desconhecido: ${id}`);
  if (ready(id)) return { ok: true, already: true, addon: publicEntry(a) };
  if (!confirm) return { ok: false, code: 'CONFIRMATION_REQUIRED', addon: publicEntry(a), next: 'Repita com confirm=true para baixar.' };
  if (jobs.get(id)?.state === 'installing') return { ok: true, started: false, addon: publicEntry(a) };
  if ([...jobs.values()].some(j => j.state === 'installing')) fail('ADDON_BUSY', 'Outro recurso está sendo instalado. Espere terminar.', 409);
  const job = { state: 'installing', bytes: 0, total: a.bytes, file: null, error: null, aborted: false, abort: null };
  jobs.set(id, job);
  job.promise = runInstall(a, job);
  return { ok: true, started: true, addon: publicEntry(a) };
}

function cancel(id) {
  const job = jobs.get(id);
  if (!job || job.state !== 'installing') return status(id);
  job.aborted = true;
  try { job.abort?.(); } catch {}
  return status(id);
}

function remove(id, { confirm } = {}) {
  const a = BY_ID.get(id);
  if (!a) fail('ADDON_UNKNOWN', `Recurso desconhecido: ${id}`);
  if (jobs.get(id)?.state === 'installing') fail('ADDON_BUSY', 'Cancele a instalação antes de remover.', 409);
  if (!confirm) return { ok: false, code: 'CONFIRMATION_REQUIRED', addon: publicEntry(a) };
  const freed = diskBytes(dirOf(id));
  fs.rmSync(dirOf(id), { recursive: true, force: true });
  jobs.delete(id);
  return { ok: true, freedBytes: freed, addon: publicEntry(a) };
}

/** Espera a instalação em andamento (testes e MCP). */
async function waitInstall(id) { await jobs.get(id)?.promise; return status(id); }

/** Python que roda os recursos (o mesmo da transcrição). */
function python() {
  const { resolvePythonBinary } = require('../integrations/tool-locator');
  const r = resolvePythonBinary();
  if (!r?.path) fail('PYTHON_MISSING', 'Python não encontrado (o runtime do Phanes deveria trazê-lo).', 500);
  return r.path;
}

module.exports = { ADDONS: CATALOG, addonStatus: status, installAddon: install, cancelAddon: cancel, removeAddon: remove, addonReady: ready, addonPath: resolve, addonsDir: baseDir, waitAddonInstall: waitInstall, addonPython: python };
