'use strict';
// Prévia ao vivo de uma composição no editor.
//
// O render continua sendo a verdade (processo à parte, limites de memória e CPU, prova de determinismo). A prévia
// serve o MESMO documento montado (prepareDocument) para um <iframe> do editor se posicionar no tempo na hora,
// sem renderizar vídeo. Como o código é escrito pelo agente, ele não roda na origem do editor:
//   - servidor próprio, em outra porta e com um nome de host por sessão (pXXXX.localhost): outro "site" para o
//     navegador, que o põe em outro processo; um laço infinito ali não congela a janela do Phanes;
//   - CSP "sandbox allow-scripts": origem opaca, sem cookies, sem storage, sem acesso à página de fora;
//   - sem rede: só os assets declarados e os módulos embutidos, pelo endereço com token desta sessão;
//   - a conversa com o editor é só postMessage (instante pedido, quadro pronto, erro).
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');

const RUNTIME = path.join(__dirname, '../../assets/creative-runtime');
const TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 6;

// A mesma tabela do worker de render (creative-render-worker.js); verify-creative-live confere que as duas batem.
function runtimeFiles() {
  const three = path.dirname(require.resolve('three'));
  const js = p => ({ path: p, mime: 'text/javascript' });
  const files = new Map([
    ['runtime/procedural-shader.js', js(path.join(RUNTIME, 'procedural-shader.js'))],
    ['runtime/gsap.js', js(require.resolve('gsap/dist/gsap.min.js'))],
    ['runtime/gsap-module.js', js(path.join(RUNTIME, 'gsap-module.js'))],
    ['runtime/three.module.js', js(path.join(three, 'three.module.js'))],
    ['runtime/three.core.js', js(path.join(three, 'three.core.js'))],
    ['runtime/three-global.js', js(path.join(RUNTIME, 'three-global.js'))],
    ['runtime/stage-kit.js', js(path.join(RUNTIME, 'stage-kit.js'))],
    ['runtime/director-camera.js', js(path.join(__dirname, '..', '..', 'engine', 'director-camera.js'))],
    ['runtime/creative-kit.js', js(path.join(RUNTIME, 'creative-kit.js'))],
    ['runtime/media-frames.js', js(path.join(RUNTIME, 'media-frames.js'))],
    ['runtime/hyperframes-waapi.js', js(path.join(__dirname, '../../vendor/professional/hyperframes-waapi.js'))],
    ['runtime/hyperframes-path-traveler.js', js(path.join(__dirname, '../../vendor/professional/hyperframes-path-traveler.js'))],
    // só da prévia: o script que recebe o instante do editor
    ['runtime/live-preview.js', js(path.join(RUNTIME, 'live-preview.js'))]
  ]);
  for (const name of ['Inter-400', 'Inter-700', 'Inter-800', 'Inter-900', 'EBGaramond-400', 'EBGaramond-700', 'JetBrainsMono-400']) files.set(`assets/${name}.woff2`, { path: path.join(__dirname, '../../assets/fonts', `${name}.woff2`), mime: 'font/woff2' });
  return files;
}
const TREES = () => [
  ['runtime/three-addons/', path.join(path.dirname(require.resolve('three')), '../examples/jsm'), { '.js': 'text/javascript' }],
  ['library/', path.join(__dirname, '../../assets/visual-library'), { '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.hdr': 'application/octet-stream', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json' }]
];

function resolveFile(files, raw) {
  let rel; try { rel = decodeURIComponent(String(raw || '').split(/[?#]/)[0]); } catch { return null; }
  if (files.has(rel)) return files.get(rel);
  for (const [prefix, root, mimes] of TREES()) {
    if (!rel.startsWith(prefix)) continue;
    const sub = rel.slice(prefix.length);
    if (!sub || sub.includes('\0') || sub.split(/[\\/]/).some(p => p === '..' || p === '')) return null;
    const full = path.resolve(root, sub), mime = mimes[path.extname(full).toLowerCase()];
    if (!mime || !full.startsWith(path.resolve(root) + path.sep)) return null;
    try { if (!fs.statSync(full).isFile()) return null; } catch { return null; }
    return { path: full, mime };
  }
  return null;
}

const sessions = new Map(); // token → { files, html, nonce, key, touched }
let server = null, port = 0, starting = null;

function sweep(now = Date.now()) {
  for (const [token, s] of sessions) if (now - s.touched > TTL_MS) sessions.delete(token);
  while (sessions.size > MAX_SESSIONS) sessions.delete([...sessions].sort((a, b) => a[1].touched - b[1].touched)[0][0]);
}

function handle(req, res) {
  // só nomes locais: um site de fora que aponte um domínio para 127.0.0.1 não chega aqui
  const hostHeader = String(req.headers.host || '').toLowerCase();
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(hostHeader) && !new RegExp(`^p[a-f0-9]{12}\\.localhost:${port}$`).test(hostHeader)) { res.writeHead(403); res.end(); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  const m = /^\/([a-f0-9]{48})\/(.*)$/.exec(req.url || '');
  const session = m && sessions.get(m[1]);
  if (!session) { res.writeHead(404); res.end(); return; }
  session.touched = Date.now();
  const host = `http://${hostHeader}/${m[1]}`;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (m[2] === 'composition') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${session.nonce}' ${host}/runtime/; style-src 'unsafe-inline'; img-src data: blob: ${host}/assets/ ${host}/library/; font-src ${host}/assets/; media-src ${host}/assets/; connect-src data: blob: ${host}/assets/ ${host}/library/; worker-src 'none'; frame-src about:; object-src 'none'; base-uri 'none'; form-action 'none'`);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), clipboard-read=(), clipboard-write=()');
    // o documento é montado com um marcador no lugar do endereço: o nome de host muda a cada sessão
    res.end(session.html.replaceAll(HOST_MARK, host)); return;
  }
  const file = resolveFile(session.files, m[2]);
  if (!file) { res.writeHead(404); res.end(); return; }
  let size; try { size = fs.statSync(file.path).size; } catch { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', file.mime);
  res.setHeader('Accept-Ranges', 'bytes');
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(size - 1, Number(range[2])); }
    else start = Math.max(0, size - Number(range[2]));
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); res.end(); return; }
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  } else res.writeHead(200, { 'Content-Length': size });
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = fs.createReadStream(file.path, { start, end }); stream.on('error', () => res.destroy()); stream.pipe(res);
}

const HOST_MARK = 'http://phanes-live.invalid/session';

async function ensureServer() {
  if (server) return port;
  starting ||= new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => { try { handle(req, res); } catch { try { res.writeHead(500); res.end(); } catch { /* conexão já fechada */ } } });
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      port = s.address().port; server = s; s.unref();
      // "localhost" pode resolver para ::1 antes de 127.0.0.1: atende nos dois, na mesma porta (sem IPv6, segue só no v4)
      const v6 = http.createServer((req, res) => { try { handle(req, res); } catch { try { res.writeHead(500); res.end(); } catch { /* idem */ } } });
      v6.once('error', () => {}); v6.listen(port, '::1', () => v6.unref());
      resolve(port);
    });
  });
  return starting;
}

/**
 * Abre (ou renova) a prévia de uma composição. `parameters` troca os parâmetros só nesta prévia
 * (mexer num controle e ver na hora) e `html` troca a fonte (código ainda não salvo), sem gravar nada na composição.
 */
async function open(engine, pid, id, { parameters, html: draft } = {}) {
  const { mediaService } = require('../media/media-service');
  const { prepareDocument } = require('./creative-source');
  const { fail } = require('./creative-engine');
  const spec = engine.get(pid, id);
  if (spec.mode === 'modular') fail('LIVE_UNSUPPORTED', 'Composição em camadas ainda não tem prévia ao vivo: use "Ver quadros".', 409);
  const files = runtimeFiles();
  for (const a of spec.assets || []) {
    const real = fs.realpathSync(mediaService.resolveMediaFile(pid, a.mediaName));
    const mime = /\.png$/i.test(real) ? 'image/png' : /\.jpe?g$/i.test(real) ? 'image/jpeg' : /\.webp$/i.test(real) ? 'image/webp' : /\.webm$/i.test(real) ? 'video/webm' : /\.mp4$/i.test(real) ? 'video/mp4' : null;
    if (!mime) fail('ASSET_TYPE', 'Composition assets: PNG/JPEG/WebP/MP4/WebM only');
    files.set(`assets/${a.id}`, { path: real, mime });
  }
  const live = parameters && typeof parameters === 'object' && !Array.isArray(parameters) ? { ...spec, parameters } : spec;
  const nonce = crypto.randomBytes(24).toString('hex');
  // código ainda não salvo (digitando no painel): roda só aqui, com o mesmo isolamento; a composição gravada não muda
  const unsaved = typeof draft === 'string' && draft.trim() && spec.mode === 'code';
  if (unsaved && Buffer.byteLength(draft) > 512 * 1024) fail('SOURCE_LIMIT', 'Fonte acima de 512 KiB.');
  let html = await prepareDocument(unsaved ? draft : engine.source(pid, id), live, { nonce, host: HOST_MARK });
  const driver = `<script nonce="${nonce}" src="${HOST_MARK}/runtime/live-preview.js"></script>`;
  html = html.includes('</head>') ? html.replace('</head>', () => `${driver}</head>`) : driver + html;
  await ensureServer();
  const token = crypto.randomBytes(24).toString('hex');
  // uma prévia por composição: abrir de novo (fonte ou parâmetro mudou) aposenta a anterior
  const key = `${pid}/${id}`;
  for (const [t, s] of sessions) if (s.key === key) sessions.delete(t);
  sessions.set(token, { files, html, nonce, key, touched: Date.now() });
  sweep();
  // Cada sessão tem um nome próprio (pXXXX.localhost, que o navegador resolve sozinho para a própria máquina):
  // é outro "site" que o do editor e que o da sessão anterior, então cai em processo novo. Recarregar depois de
  // um travamento não herda o processo que ficou preso.
  const name = `p${crypto.randomBytes(6).toString('hex')}.localhost`;
  return { ok: true, url: `http://${name}:${port}/${token}/composition`, origin: `http://${name}:${port}`, compositionId: id, sourceHash: spec.sourceHash, width: spec.width, height: spec.height, duration: spec.duration, fps: spec.fps, parametersOverridden: live !== spec, unsavedSource: Boolean(unsaved) };
}

// Com token, fecha só aquela sessão: o painel que se redesenha fecha a antiga depois de já ter aberto a nova.
function close(pid, id, token) {
  const key = `${pid}/${id}`;
  for (const [t, s] of sessions) if (s.key === key && (!token || t === token)) sessions.delete(t);
}

module.exports = { creativeLivePreview: { open, close, runtimeFiles, sessionCount: () => sessions.size, port: () => port } };
