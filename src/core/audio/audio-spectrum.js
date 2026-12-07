'use strict';
/**
 * Espectro de cada mídia para o visualizador de áudio (componente gráfico "audio-visualizer").
 *
 * A análise roda uma vez por mídia e fica em cache ao lado dos proxies: 60 quadros por segundo, 32 bandas em escala
 * logarítmica (40 Hz–11 kHz), cada valor 0..255 = −60..0 dB, com subida imediata e descida suave (como um
 * analisador de console). O visualizador lê o quadro do instante exato da mídia, então preview e exportação
 * desenham as mesmas barras, inclusive em renders fora de ordem.
 *
 * Chave no registro do graphics.js: "projeto|mídia". No Node, loadSync lê do disco na hora (os workers de
 * exportação também); quem exporta chama ensureForTimeline antes, para a análise já existir.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');

const VERSION = 1;
const FPS = 60;
const BANDS = 32;
const RATE = 22050;
const N = 2048;
const MAX_SECONDS = 2 * 60 * 60;
const F_LO = 40, F_HI = 11000;

function ffmpeg() {
  const r = require('../../integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) throw Object.assign(new Error('FFmpeg não encontrado'), { code: 'FFMPEG_MISSING' });
  return p;
}

function cacheFile(projectId, mediaName) {
  const { storage } = require('../storage');
  const dir = path.join(storage.projectPaths(projectId).proxies, 'spectrum');
  fs.mkdirSync(dir, { recursive: true });
  const src = require('../media/media-service').mediaService.resolveMediaFile(projectId, mediaName);
  const st = fs.statSync(src);
  const key = crypto.createHash('sha1').update(`${VERSION}|${mediaName}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 12);
  return path.join(dir, `${path.basename(mediaName).replace(/[^\w.-]+/g, '_')}.${key}.json`);
}

function decode(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg(), ['-hide_banner', '-nostats', '-loglevel', 'error', '-t', String(MAX_SECONDS), '-i', file, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1'], { windowsHide: true });
    const chunks = [];
    let err = '';
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`Não deu para ler o áudio: ${err.trim().split('\n').pop() || code}`));
      const b = Buffer.concat(chunks);
      resolve(new Float32Array(b.buffer, b.byteOffset, b.length >> 2));
    });
  });
}

/** FFT radix-2 in-place (re, im de tamanho potência de 2). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

/** Analisa amostras mono a RATE Hz → Uint8Array (quadros × BANDS). */
function analyzeSamples(x) {
  const frames = Math.max(1, Math.ceil((x.length / RATE) * FPS));
  const out = new Uint8Array(frames * BANDS);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  // limites das bandas em bins da FFT (log entre F_LO e F_HI), ao menos 1 bin por banda
  const edges = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.max(1, Math.round((F_LO * Math.pow(F_HI / F_LO, b / BANDS)) / (RATE / N))));
  const re = new Float64Array(N), im = new Float64Array(N);
  const prev = new Float64Array(BANDS);
  const fall = 1 - Math.pow(0.5, 1 / (FPS * 0.18)); // meia-vida de 180 ms na descida
  for (let f = 0; f < frames; f++) {
    const center = Math.round((f / FPS) * RATE);
    for (let i = 0; i < N; i++) { const s = center - N / 2 + i; re[i] = s >= 0 && s < x.length ? x[s] * win[i] : 0; im[i] = 0; }
    fft(re, im);
    for (let b = 0; b < BANDS; b++) {
      const lo = edges[b], hi = Math.max(lo + 1, edges[b + 1]);
      let p = 0;
      for (let k = lo; k < hi && k < N / 2; k++) p = Math.max(p, re[k] * re[k] + im[k] * im[k]);
      // amplitude de pico da senoide em dBFS (janela de Hann: ganho coerente 0,5)
      const amp = (2 * Math.sqrt(p)) / (N * 0.5);
      const db = 20 * Math.log10(Math.max(1e-9, amp));
      let v = Math.max(0, Math.min(1, (db + 60) / 60));
      v = v >= prev[b] ? v : prev[b] + (v - prev[b]) * fall;
      prev[b] = v;
      out[f * BANDS + b] = Math.round(v * 255);
    }
  }
  return out;
}

const jobs = new Map();

/** Garante a análise da mídia (em cache). Devolve { fps, bands, data(base64) }. */
async function ensure(projectId, mediaName) {
  const file = cacheFile(projectId, mediaName);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  if (jobs.has(file)) return jobs.get(file);
  const job = (async () => {
    const src = require('../media/media-service').mediaService.resolveMediaFile(projectId, mediaName);
    const frames = analyzeSamples(await decode(src));
    const out = { v: VERSION, fps: FPS, bands: BANDS, data: Buffer.from(frames).toString('base64') };
    fs.writeFileSync(`${file}.part`, JSON.stringify(out));
    fs.renameSync(`${file}.part`, file);
    return out;
  })().finally(() => jobs.delete(file));
  jobs.set(file, job);
  return job;
}

/** Leitura síncrona para o registro do graphics.js (chave "projeto|mídia"); null se ainda não analisado. */
function loadSync(key) {
  const i = String(key).indexOf('|');
  if (i <= 0) return null;
  try {
    const file = cacheFile(key.slice(0, i), key.slice(i + 1));
    if (!fs.existsSync(file)) return null;
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const b = Buffer.from(j.data, 'base64');
    return { fps: j.fps, bands: j.bands, frames: new Uint8Array(b.buffer, b.byteOffset, b.length) };
  } catch { return null; }
}

/** Antes de exportar: analisa as mídias com som de uma timeline que tem visualizador. */
async function ensureForTimeline(projectId, timeline) {
  if (!(timeline.clips || []).some(c => c.type === 'graphic' && c.component === 'audio-visualizer')) return 0;
  const names = [...new Set((timeline.clips || []).filter(c => c.mediaName && c.type !== 'text' && c.type !== 'caption').map(c => c.mediaName))];
  let n = 0;
  for (const name of names) {
    const info = require('../media/media-service').mediaService.lookupMediaSync(projectId, name);
    if (info && info.audio === false) continue;
    try { await ensure(projectId, name); n++; } catch { /* mídia sem áudio legível: o visualizador fica parado nela */ }
  }
  return n;
}

module.exports = { ensure, loadSync, ensureForTimeline, analyzeSamples, fft, FPS, BANDS, RATE, VERSION };
