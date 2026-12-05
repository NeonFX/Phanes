'use strict';

/**
 * Busca por conteúdo da imagem: "mulher de camisa branca", "rua à noite", "tela do computador" acham os
 * trechos das mídias do projeto onde isso aparece, sem ninguém ter descrito nada antes.
 *
 * Modelo local (recurso opcional "search", ~227 MB): CLIP ViT-B/32 para a imagem e um modelo de texto
 * multilíngue treinado para o mesmo espaço (entende português). Roda na CPU pelo Python do runtime
 * (src/addons/search_worker.py); nada sai do computador e não há geração: o modelo só compara.
 *
 * - Índice por mídia em <analysis>/visual-search/: um quadro por segundo (mídia longa: até 600 quadros,
 *   espaçados por igual), o quadro inteiro reduzido a 224x224, 512 números por quadro. Refaz sozinho quando o
 *   arquivo muda. Indexa em segundo plano, uma mídia por vez, com progresso e cancelamento.
 * - Busca: semelhança (cosseno) entre o texto e cada quadro; quadros vizinhos acima do corte viram um trecho
 *   com início, fim e o melhor instante. O corte é relativo ao melhor resultado e tem um piso medido neste
 *   modelo (abaixo dele o que vem é parecido por acaso), então uma busca pode voltar vazia.
 * - A busca devolve o que já está indexado e diz quanto falta; a primeira busca dispara a indexação.
 *
 * Limites honestos: é um modelo pequeno e compactado. Acerta melhor descrições concretas do que aparece
 * (pessoas, lugares, objetos grandes, texto de letreiro, tela) do que ações ou ideias; não lê fala (isso é a
 * busca de falas) e não reconhece pessoas pelo nome.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = 1;
const SIDE = 224;
const DIM = 512;
const MAX_FRAMES = 600;
const FLOOR = 0.255;   // medido: sem nada parecido na imagem o melhor quadro fica em 0,22–0,25; com, de 0,26 a 0,33
const SPREAD = 0.035;  // entra o que está até aqui do melhor resultado
const GOOD = 0.27;
const STRONG = 0.3;
const MAX_QUERY = 200;
const ADDON = 'search';
const DERIVED = /^(matte|bgplate|evidence)_|-invertido-[a-f0-9]{8}\.(mp4|m4a)$|^composto_[\w-]+\.wav$/i;

const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, statusCode: status, ...extra }); };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = v => Math.round(v * 1000) / 1000;
const keyOf = name => crypto.createHash('sha1').update(String(name)).digest('hex').slice(0, 12);

function dirOf(pid) {
  const d = path.join(require('../storage').storage.projectPaths(pid).analysis, 'visual-search');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const rawFile = (pid, name) => path.join(require('../storage').storage.projectPaths(pid).raw, path.basename(name));
const ffmpegPath = () => require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
const modelDir = () => require('../addons').addonPath(ADDON);
const worker = () => path.join(__dirname, '..', '..', 'addons', 'search_worker.py');

function signature(file) {
  try { const s = fs.statSync(file); return `${s.size}:${Math.round(s.mtimeMs)}`; } catch { return null; }
}

/** Mídias do projeto que têm imagem (sem as derivadas de efeitos). */
async function visualMedias(pid) {
  const list = await require('../media/media-service').mediaService.listMedia(pid);
  return list.filter(m => (m.kind === 'video' || m.kind === 'image') && !DERIVED.test(m.name) && !(m.missing || m.missingMedia || m.status === 'missing'));
}

/* ---------- índice ---------- */

const loaded = new Map(); // pid|nome → { sig, meta, vectors }

function readIndex(pid, name) {
  const sig = signature(rawFile(pid, name));
  if (!sig) return null;
  const k = `${pid}|${name}`;
  const hit = loaded.get(k);
  if (hit && hit.sig === sig) return hit;
  const base = path.join(dirOf(pid), keyOf(name));
  try {
    const meta = JSON.parse(fs.readFileSync(`${base}.json`, 'utf8'));
    if (meta.version !== VERSION || meta.sig !== sig || meta.name !== name) return null;
    const buf = fs.readFileSync(`${base}.f32`);
    if (buf.length !== meta.times.length * DIM * 4) return null;
    const vectors = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
    const entry = { sig, meta, vectors };
    loaded.set(k, entry);
    if (loaded.size > 400) loaded.delete(loaded.keys().next().value);
    return entry;
  } catch { return null; }
}

/** Instantes amostrados de uma mídia: 1 por segundo, ou MAX_FRAMES espaçados por igual nas longas. */
function plan(media) {
  if (media.kind === 'image') return { step: 0, times: [0] };
  const dur = Math.max(0.1, Number(media.duration) || 0);
  const step = Math.max(1, dur / MAX_FRAMES);
  const n = clamp(Math.floor(dur / step), 1, MAX_FRAMES);
  return { step: r3(step), times: Array.from({ length: n }, (_, i) => r3(Math.min(dur, (i + 0.5) * step))) };
}

/** FFmpeg (quadros 224x224) → search_worker.py embed → vetores. */
function embedMedia(pid, media, ctl, onProgress) {
  const file = rawFile(pid, media.name);
  const { step, times } = plan(media);
  const vf = `${step ? `fps=1/${step}:start_time=0:round=down,` : ''}scale=${SIDE}:${SIDE}:flags=bicubic,format=rgb24`;
  const dec = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-an', '-sn', '-vf', vf, '-frames:v', String(times.length), '-f', 'rawvideo', 'pipe:1'];
  const dir = modelDir();
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegPath(), dec, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const py = spawn(require('../addons').addonPython(), ['-I', worker(), 'embed', dir], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    ctl.kill = () => { try { ff.kill(); } catch {} try { py.kill(); } catch {} };
    const chunks = []; let bytes = 0, err = '', ffErr = '';
    ff.stdout.pipe(py.stdin);
    py.stdin.on('error', () => {});
    ff.stderr.on('data', d => { ffErr = (ffErr + d).slice(-800); });
    py.stderr.on('data', d => { err = (err + d).slice(-1500); });
    py.stdout.on('data', c => { chunks.push(c); bytes += c.length; onProgress?.(Math.min(1, bytes / (times.length * DIM * 4))); });
    ff.on('error', reject); py.on('error', reject);
    py.on('close', code => {
      const last = s => s.trim().split('\n').pop();
      if (ctl.cancelled) return reject(Object.assign(new Error('Indexação cancelada.'), { code: 'SEARCH_CANCELLED' }));
      if (code !== 0) return reject(Object.assign(new Error(`O modelo de busca falhou: ${last(err) || code}`), { code: 'SEARCH_MODEL_FAILED' }));
      const n = Math.floor(bytes / (DIM * 4));
      if (!n) return reject(Object.assign(new Error(`Não consegui ler quadros de "${media.displayName || media.name}"${ffErr ? `: ${last(ffErr)}` : ''}.`), { code: 'SEARCH_DECODE' }));
      const buf = Buffer.concat(chunks).subarray(0, n * DIM * 4);
      resolve({ step, times: times.slice(0, n), buf });
    });
  });
}

async function indexMedia(pid, media, ctl, onProgress) {
  const sig = signature(rawFile(pid, media.name));
  if (!sig) fail('MEDIA_MISSING', `Arquivo ausente: ${media.name}`, 404);
  const { step, times, buf } = await embedMedia(pid, media, ctl, onProgress);
  const base = path.join(dirOf(pid), keyOf(media.name));
  fs.writeFileSync(`${base}.f32.tmp`, buf);
  fs.renameSync(`${base}.f32.tmp`, `${base}.f32`);
  fs.writeFileSync(`${base}.json`, JSON.stringify({ version: VERSION, name: media.name, sig, step, times, duration: Number(media.duration) || 0, kind: media.kind, indexedAt: new Date().toISOString() }));
  loaded.delete(`${pid}|${media.name}`);
}

/* ---------- indexação em segundo plano ---------- */

const jobs = new Map(); // pid → { state, done, total, current, progress, failed, error, promise, ctl }

function publicJob(pid, counts) {
  const j = jobs.get(pid);
  const running = j?.state === 'running';
  return {
    ...counts,
    state: running ? 'running' : j?.state || 'idle',
    progress: running && j.total ? r3((j.done + j.progress) / j.total) : null,
    current: running ? j.current : null,
    failed: j?.failed || [],
    error: j?.state === 'failed' ? j.error : null
  };
}

async function status(pid) {
  const medias = await visualMedias(pid);
  const indexed = medias.filter(m => readIndex(pid, m.name)).length;
  const addon = require('../addons').addonReady(ADDON);
  return publicJob(pid, { addon, medias: medias.length, indexed, pending: medias.length - indexed });
}

/** Indexa o que falta (ou mediaNames). Devolve na hora; `wait(pid)` espera terminar. */
async function start(pid, { mediaNames = null } = {}) {
  modelDir(); // ADDON_MISSING (412) se o recurso não estiver instalado
  const cur = jobs.get(pid);
  if (cur?.state === 'running') return status(pid);
  const only = Array.isArray(mediaNames) && mediaNames.length ? new Set(mediaNames.map(String)) : null;
  const todo = (await visualMedias(pid)).filter(m => (!only || only.has(m.name)) && !readIndex(pid, m.name));
  if (!todo.length) { jobs.delete(pid); return status(pid); }
  const job = { state: 'running', done: 0, total: todo.length, current: null, progress: 0, failed: [], error: null, ctl: {} };
  jobs.set(pid, job);
  job.promise = (async () => {
    for (const m of todo) {
      if (job.ctl.cancelled) break;
      job.current = m.displayName || m.name; job.progress = 0;
      try { await indexMedia(pid, m, job.ctl, f => { job.progress = f; }); }
      catch (e) {
        if (e.code === 'SEARCH_CANCELLED') break;
        job.failed.push({ mediaName: m.name, message: e.message });
        // o modelo não roda: não adianta tentar as outras
        if (e.code === 'SEARCH_MODEL_FAILED' || e.code === 'ADDON_MISSING') { job.state = 'failed'; job.error = { code: e.code, message: e.message }; return; }
      }
      job.done++;
    }
    job.state = job.ctl.cancelled ? 'cancelled' : 'done';
  })().catch(e => { job.state = 'failed'; job.error = { code: e.code || 'SEARCH_FAILED', message: e.message }; });
  return status(pid);
}

function cancel(pid) {
  const j = jobs.get(pid);
  if (j?.state !== 'running') return false;
  j.ctl.cancelled = true;
  try { j.ctl.kill?.(); } catch {}
  return true;
}

async function wait(pid) {
  await jobs.get(pid)?.promise;
  return status(pid);
}

/* ---------- busca ---------- */

const queryCache = new Map(); // texto → Float32Array

function embedQueries(queries) {
  const dir = modelDir();
  return new Promise((resolve, reject) => {
    const py = spawn(require('../addons').addonPython(), ['-I', worker(), 'text', dir], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    py.stdout.on('data', d => { out += d; });
    py.stderr.on('data', d => { err = (err + d).slice(-1500); });
    py.on('error', reject);
    py.on('close', code => {
      try {
        if (code !== 0) throw new Error(err.trim().split('\n').pop() || `código ${code}`);
        const list = JSON.parse(out).embeddings;
        if (!Array.isArray(list) || list.length !== queries.length || list.some(e => e.length !== DIM)) throw new Error('resposta inesperada');
        resolve(list.map(e => Float32Array.from(e)));
      } catch (e) { reject(Object.assign(new Error(`O modelo de busca falhou: ${e.message}`), { code: 'SEARCH_MODEL_FAILED', status: 500 })); }
    });
    py.stdin.on('error', () => {});
    py.stdin.end(JSON.stringify({ queries }));
  });
}

async function queryVector(text) {
  const k = text.toLowerCase();
  const hit = queryCache.get(k);
  if (hit) return hit;
  const [v] = await embedQueries([text]);
  queryCache.set(k, v);
  if (queryCache.size > 300) queryCache.delete(queryCache.keys().next().value);
  return v;
}

/** Trechos de uma mídia acima do corte: quadros vizinhos viram um trecho. */
function moments(entry, scores, cut) {
  const { times, step, duration } = entry.meta;
  const out = [];
  let cur = null;
  for (let i = 0; i < times.length; i++) {
    if (scores[i] >= cut) {
      if (cur && i - cur.last <= 2) { cur.last = i; if (scores[i] > cur.score) { cur.score = scores[i]; cur.best = i; } }
      else { cur = { first: i, last: i, best: i, score: scores[i] }; out.push(cur); }
    }
  }
  const half = step ? step / 2 : 0;
  return out.map(m => ({
    time: times[m.best],
    start: r3(Math.max(0, times[m.first] - half)),
    end: r3(step ? Math.min(duration || Infinity, times[m.last] + half) : 0),
    score: r3(m.score)
  }));
}

/**
 * Busca `query` nas mídias indexadas do projeto.
 * Devolve { query, hits: [{ mediaName, displayName, kind, time, start, end, score, strength }], index: status }.
 */
async function search(pid, { query, limit = 24, mediaNames = null, perMedia = 4, index = true } = {}) {
  const text = String(query || '').trim().slice(0, MAX_QUERY);
  if (text.length < 2) fail('QUERY_REQUIRED', 'Escreva o que a imagem deve mostrar (pessoa, lugar, objeto).');
  modelDir(); // ADDON_MISSING (412) se o recurso não estiver instalado
  if (index) await start(pid).catch(e => { if (e.code === 'ADDON_MISSING') throw e; });
  const only = Array.isArray(mediaNames) && mediaNames.length ? new Set(mediaNames.map(String)) : null;
  const medias = (await visualMedias(pid)).filter(m => !only || only.has(m.name));
  const q = await queryVector(text);
  const scored = [];
  let top = 0;
  for (const m of medias) {
    const entry = readIndex(pid, m.name);
    if (!entry) continue;
    const n = entry.meta.times.length, v = entry.vectors, scores = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; const o = i * DIM; for (let k = 0; k < DIM; k++) s += v[o + k] * q[k]; scores[i] = s; if (s > top) top = s; }
    scored.push({ m, entry, scores });
  }
  const cut = Math.max(FLOOR, top - SPREAD);
  const hits = [];
  for (const { m, entry, scores } of scored) {
    const list = moments(entry, scores, cut).sort((a, b) => b.score - a.score).slice(0, clamp(Math.round(perMedia) || 4, 1, 20));
    for (const h of list) hits.push({ mediaName: m.name, displayName: m.displayName || m.name, kind: m.kind, ...h, strength: h.score >= STRONG ? 'forte' : h.score >= GOOD ? 'boa' : 'fraca' });
  }
  hits.sort((a, b) => b.score - a.score);
  return { query: text, hits: hits.slice(0, clamp(Math.round(limit) || 24, 1, 100)), best: r3(top), index: await status(pid) };
}

/* ---------- miniatura do instante ---------- */

/** JPEG pequeno do quadro em `time` (cache em disco), para mostrar o resultado. */
function thumb(pid, mediaName, time) {
  const file = rawFile(pid, mediaName);
  if (!fs.existsSync(file)) fail('MEDIA_MISSING', `Arquivo ausente: ${mediaName}`, 404);
  const t = Math.max(0, Math.round((Number(time) || 0) * 10) / 10);
  const dir = path.join(dirOf(pid), 'thumbs');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${keyOf(mediaName)}-${String(Math.round(t * 10)).padStart(7, '0')}.jpg`);
  if (fs.existsSync(out) && fs.statSync(out).size > 0) return Promise.resolve(out);
  const image = /\.(png|jpe?g|webp|gif)$/i.test(mediaName);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...(image ? [] : ['-ss', t.toFixed(2)]), '-i', file, '-an', '-frames:v', '1', '-vf', 'scale=320:-2:flags=area', '-q:v', '5', `${out}.tmp.jpg`];
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { windowsHide: true, stdio: 'ignore' });
    p.on('error', reject);
    p.on('close', () => {
      try { fs.renameSync(`${out}.tmp.jpg`, out); resolve(out); }
      catch { reject(Object.assign(new Error('Não consegui gerar a miniatura.'), { code: 'SEARCH_THUMB', status: 500 })); }
    });
  });
}

module.exports = { search, start, status, cancel, wait, thumb, plan, moments, ADDON, FLOOR, VISUAL_SEARCH_VERSION: VERSION };
