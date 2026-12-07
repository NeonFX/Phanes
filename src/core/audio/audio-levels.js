'use strict';
/**
 * Níveis de áudio relativos à voz (ITU-R BS.1770, ponderação K).
 *
 * Por que existe: efeitos curtos (< 400 ms) não têm loudness integrada (o ffmpeg devolve −70 LUFS),
 * e um ganho linear fixo ignora que um whoosh normalizado a −3 dBFS de pico é ~20 dB mais alto
 * que uma narração de TTS. Aqui todo som é medido pela loudness MOMENTÂNEA máxima (janela de 400 ms,
 * com o arquivo completado por silêncio) e posicionado em relação à voz efetiva da timeline,
 * conforme o papel editorial (impacto, transição, interface...).
 *
 * Tudo é medição determinística de sinal; nada aqui treina ou usa modelos.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { STORAGE_ROOT } = require('../lib/storage-paths');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { spawnOffThread } = require('../lib/off-thread-spawn');

const SR = 48000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = v => Math.round(v * 10) / 10;
const CACHE_FILE = path.join(STORAGE_ROOT, 'library', 'audio-levels-cache.json');
const VERSION = 3;
let cache = null;
function loadCache() { if (!cache) { try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); if (cache.version !== VERSION) cache = null; } catch {} cache ||= { version: VERSION, items: {} }; } return cache; }
let dirty = 0;
function saveCache(force) { if (!dirty || (!force && dirty < 20)) return; try { fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); atomicWriteJsonSync(CACHE_FILE, cache); dirty = 0; } catch {} }
process.once('exit', () => saveCache(true));

function ffmpegPath() { try { return require('../../integrations/tool-locator').getToolCapabilities().ffmpeg?.path || null; } catch { return null; } }

/** Decodifica para PCM float estéreo 48 kHz (no máximo maxSeconds). */
function decode(file, { maxSeconds = 240, start = 0, duration = null } = {}) {
  const ff = ffmpegPath(); if (!ff) return null;
  const args = ['-hide_banner', '-loglevel', 'error', ...(start > 0 ? ['-ss', String(start)] : []), '-t', String(duration ?? maxSeconds), '-i', file, '-ac', '2', '-ar', String(SR), '-f', 'f32le', 'pipe:1'];
  const r = spawnSync(ff, args, { windowsHide: true, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout?.length) return null;
  const f = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 4));
  const n = f.length >> 1, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = f[2 * i]; R[i] = f[2 * i + 1]; }
  return { n, L, R };
}

/** Filtro K (BS.1770) a 48 kHz: shelf + passa-altas. */
function kWeight(x) {
  const y = new Float32Array(x.length);
  const st = (b, a, inp, out) => { let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < inp.length; i++) { const v = b[0] * inp[i] + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2; x2 = x1; x1 = inp[i]; y2 = y1; y1 = v; out[i] = v; } };
  const tmp = new Float32Array(x.length);
  st([1.53512485958697, -2.69169618940638, 1.19839281085285], [1, -1.69065929318241, 0.73248077421585], x, tmp);
  st([1, -2, 1], [1, -1.99004745483398, 0.99007225036621], tmp, y);
  return y;
}
const lufs = ms => ms > 1e-12 ? -0.691 + 10 * Math.log10(ms) : -120;

/**
 * Análise completa de um sinal: loudness momentânea máxima, curto prazo máxima, integrada (com gate),
 * pico amostral, instante de maior energia, ataque, cauda, silêncio inicial, brilho e trechos (sons
 * múltiplos num só arquivo).
 */
function analyzeBuffer(buf) {
  const { n } = buf;
  const kl = kWeight(buf.L), kr = kWeight(buf.R);
  const blk = Math.round(SR * 0.1); // passos de 100 ms
  const nb = Math.max(1, Math.ceil(n / blk));
  const bms = new Float64Array(nb);
  for (let b = 0; b < nb; b++) { let s = 0; const a = b * blk, e = Math.min(n, a + blk); for (let i = a; i < e; i++) s += kl[i] * kl[i] + kr[i] * kr[i]; bms[b] = s / blk; }
  // momentânea = 4 blocos (400 ms) — sons curtos ficam completados por silêncio, como no medidor
  let mMax = -120; const mList = [];
  for (let b = 0; b < Math.max(1, nb); b++) { let s = 0; for (let k = 0; k < 4; k++) s += b - k >= 0 ? bms[b - k] : 0; const v = lufs(s / 4); mList.push(v); if (v > mMax) mMax = v; }
  for (let k = 1; k < 4; k++) { let s = 0; for (let j = 0; j < 4; j++) { const b = nb - 1 + k - j; s += b < nb && b >= 0 ? bms[b] : 0; } const v = lufs(s / 4); if (v > mMax) mMax = v; }
  let sMax = -120; for (let b = 0; b < nb; b++) { let s = 0; for (let k = 0; k < 30; k++) s += b - k >= 0 ? bms[b - k] : 0; sMax = Math.max(sMax, lufs(s / 30)); }
  // integrada com gate absoluto (−70) e relativo (−10)
  const gated = mList.map((v, i) => ({ v, ms: (() => { let s = 0; for (let k = 0; k < 4; k++) s += i - k >= 0 ? bms[i - k] : 0; return s / 4; })() })).filter(x => x.v > -70);
  let integrated = null;
  if (gated.length) { const rel = lufs(gated.reduce((a, x) => a + x.ms, 0) / gated.length) - 10; const g2 = gated.filter(x => x.v > rel); if (g2.length) integrated = lufs(g2.reduce((a, x) => a + x.ms, 0) / g2.length); }
  // envelope de 10 ms (dBFS) para tempo de impacto, ataque, cauda e trechos
  const w = Math.round(SR * 0.01), nw = Math.max(1, Math.floor(n / w)), env = new Float32Array(nw);
  let peak = 0, hf = 0, tot = 0, prev = 0;
  for (let j = 0; j < nw; j++) { let s = 0; for (let i = j * w; i < (j + 1) * w; i++) { const v = (buf.L[i] + buf.R[i]) / 2; s += v * v; const a = Math.abs(v); if (a > peak) peak = a; const d = v - prev; hf += d * d; tot += v * v; prev = v; } env[j] = 10 * Math.log10(s / w + 1e-12); }
  let hit = 0; for (let j = 1; j < nw; j++) if (env[j] > env[hit]) hit = j;
  const top = env[hit];
  let lead = 0; while (lead < nw && env[lead] < top - 45 && env[lead] < -60) lead++;
  let att = hit; while (att > 0 && env[att - 1] > top - 20) att--;
  let tail = nw - 1; while (tail > hit && env[tail] < top - 42) tail--;
  // trechos: regiões acima de (topo − 38 dB) separadas por ≥ 0,3 s abaixo
  const segs = []; let cur = null, gap = 0;
  for (let j = 0; j < nw; j++) {
    const on = env[j] > Math.max(top - 38, -62);
    if (on) { if (!cur) cur = { a: j, b: j }; cur.b = j; gap = 0; } else if (cur) { if (++gap >= 30) { segs.push(cur); cur = null; gap = 0; } }
  }
  if (cur) segs.push(cur);
  // brilho: energia da derivada / energia (proxy do centróide espectral), 0..1
  const brightness = tot > 0 ? clamp(Math.sqrt(hf / tot) / 1.2, 0, 1) : 0;
  return {
    durationMs: Math.round(n / SR * 1000), momentaryMaxLufs: r1(mMax), shortTermMaxLufs: r1(sMax), integratedLufs: integrated === null ? null : r1(integrated),
    samplePeakDb: r1(20 * Math.log10(peak || 1e-9)), hitMs: hit * 10 + 5, attackMs: (hit - att) * 10, tailMs: (tail - hit) * 10, leadSilenceMs: lead * 10,
    brightness: Math.round(brightness * 100) / 100,
    segments: segs.filter(s => s.b - s.a >= 6).map(s => ({ startMs: Math.max(0, s.a * 10 - 20), endMs: Math.min(Math.round(n / SR * 1000), s.b * 10 + 80) }))
  };
}

/** Mede um arquivo (cache por caminho+tamanho+mtime). */
function measureFile(file, opts = {}) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = `${path.resolve(file).toLowerCase()}|${st.size}|${Math.round(st.mtimeMs)}|${opts.start || 0}|${opts.duration || ''}`;
  const c = loadCache();
  if (c.items[key]) return c.items[key];
  const buf = decode(file, opts); if (!buf) return null;
  const a = analyzeBuffer(buf);
  c.items[key] = a; dirty++; saveCache();
  return a;
}
function flush() { saveCache(true); }

/* ---------------------------------------------------------------- papéis e alvos */

/**
 * Nível-alvo da loudness momentânea máxima do efeito, em dB RELATIVOS à loudness integrada da voz.
 * Referência de mixagem de vídeos curtos: a voz é sempre o elemento mais alto; impactos chegam perto
 * dela nas pausas; transições e interface ficam claramente abaixo.
 */
const ROLE_OFFSETS = {
  impact: -3, boom: -4, drop: -4, whoosh: -7, swipe: -9, riser: -7, glitch: -8, pop: -10, tap: -11, click: -12,
  ui: -10, chime: -9, paper: -10, typing: -14, shutter: -10, notify: -10, other: -9
};
const SPEECH_DUCK_DB = 3;     // efeito que cai em cima de uma palavra fica 3 dB mais baixo
const MUSIC_UNDER_DB = { shorts: 13, youtube: 15, podcast: 20, cinematic: 11 };
/** Alvo de master quando o projeto não define loudnessTarget (YouTube/Shorts normalizam em −14 LUFS). Único para export, prévia e QA. */
const DEFAULT_MASTER_LUFS = -14;
const PRESETS = {
  shorts: { voiceLufs: -16, master: -14, truePeak: -1.5, musicUnder: 13 },
  youtube: { voiceLufs: -17, master: -14, truePeak: -1.5, musicUnder: 15 },
  podcast: { voiceLufs: -18, master: -16, truePeak: -1.5, musicUnder: 20 },
  cinematic: { voiceLufs: -20, master: -16, truePeak: -1, musicUnder: 11 }
};

/** Papel editorial de um som pela categoria do catálogo, nome e medidas. */
function roleOf({ category, name = '', analysis } = {}) {
  const s = `${category || ''} ${name}`.toLowerCase();
  if (/typing|typewriter|keyboard|teclad/.test(s)) return 'typing';
  if (/shutter|camera/.test(s)) return 'shutter';
  if (/notif/.test(s)) return 'notify';
  // "drop" de interface (soltar item, Kenney interface-drop) é UI, não sub-drop
  if (/sub[\s_-]?drop|bass[\s_-]?drop|downer/.test(s) || (/\bdrop\b/.test(s) && !/interface|\bui\b|click|item|menu/.test(s))) return 'drop';
  if (/boom|braam|cinematic hit|trailer/.test(s)) return 'boom';
  if (/swipe/.test(s)) return 'swipe';
  if (ROLE_OFFSETS[category] !== undefined) return category;
  if (analysis && analysis.durationMs > 1500 && analysis.hitMs > analysis.durationMs * 0.6) return 'riser';
  return 'other';
}

/** Ganho linear para levar um efeito ao alvo do papel em relação à voz. */
function effectGain({ analysis, role, voiceLufs, levelDb = 0, inSpeech = false }) {
  const m = analysis?.momentaryMaxLufs;
  if (!Number.isFinite(m) || !Number.isFinite(voiceLufs)) return null;
  const target = voiceLufs + (ROLE_OFFSETS[role] ?? ROLE_OFFSETS.other) + clamp(Number(levelDb) || 0, -18, 6) - (inSpeech ? SPEECH_DUCK_DB : 0);
  return { volume: Math.round(clamp(Math.pow(10, (target - m) / 20), 0.003, 3) * 1000) / 1000, targetMomentaryLufs: r1(target), sourceMomentaryLufs: m };
}

/** Ganho de música: integrada da trilha a (voz − under), somando de volta o ducking que atua sob a fala. */
function musicGain({ analysis, voiceLufs, under = 13, duckDb = 12 }) {
  const ml = analysis?.integratedLufs;
  if (!Number.isFinite(ml) || !Number.isFinite(voiceLufs)) return null;
  return Math.round(clamp(Math.pow(10, ((voiceLufs - under + Math.min(duckDb, 6)) - ml) / 20), 0.01, 2) * 1000) / 1000;
}

module.exports = { SR, decode, analyzeBuffer, measureFile, flush, kWeight, ROLE_OFFSETS, SPEECH_DUCK_DB, MUSIC_UNDER_DB, DEFAULT_MASTER_LUFS, PRESETS, roleOf, effectGain, musicGain, lufs };

/* ---------------------------------------------------------------- análise assíncrona (indexação em lote) */

function decodeAsync(file, { maxSeconds = 90, start = 0, duration = null } = {}) {
  const ff = ffmpegPath(); if (!ff) return Promise.resolve(null);
  return new Promise(resolve => {
    // criado fora da thread principal: no Windows o CreateProcess do ffmpeg.exe prende quem chama ~1 s
    const p = spawnOffThread(ff, ['-hide_banner', '-loglevel', 'error', ...(start > 0 ? ['-ss', String(start)] : []), '-t', String(duration ?? maxSeconds), '-i', file, '-ac', '2', '-ar', String(SR), '-f', 'f32le', 'pipe:1'], { windowsHide: true });
    const chunks = []; let size = 0;
    p.stdout.on('data', d => { chunks.push(d); size += d.length; if (size > 400 * 1024 * 1024) p.kill(); });
    p.on('error', () => resolve(null));
    p.on('close', code => {
      if (code !== 0 && !size) return resolve(null);
      const b = Buffer.concat(chunks), f = new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4));
      const n = f.length >> 1, L = new Float32Array(n), R = new Float32Array(n);
      for (let i = 0; i < n; i++) { L[i] = f[2 * i]; R[i] = f[2 * i + 1]; }
      resolve({ n, L, R });
    });
  });
}

/**
 * Mede um arquivo e cada trecho separado por silêncio (arquivos de biblioteca costumam trazer várias
 * variações num só WAV). Devolve { whole, slices:[{startMs, endMs, analysis}] } — slices vazio se o
 * arquivo é um som único.
 */
async function measureWithSlices(file, { maxSeconds = 90 } = {}) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = `slices|${path.resolve(file).toLowerCase()}|${st.size}|${Math.round(st.mtimeMs)}|${maxSeconds}`;
  const c = loadCache();
  if (c.items[key]) return c.items[key];
  const buf = await decodeAsync(file, { maxSeconds }); if (!buf || !buf.n) return null;
  const whole = analyzeBuffer(buf);
  let slices = [];
  if (whole.segments.length >= 2 && whole.segments.length <= 24 && whole.durationMs > 1200) {
    slices = whole.segments.map(sg => {
      const a = Math.floor(sg.startMs / 1000 * SR), e = Math.min(buf.n, Math.ceil(sg.endMs / 1000 * SR));
      if (e - a < SR * 0.06) return null;
      return { startMs: sg.startMs, endMs: sg.endMs, analysis: { ...analyzeBuffer({ n: e - a, L: buf.L.subarray(a, e), R: buf.R.subarray(a, e) }), segments: [] } };
    }).filter(Boolean);
  }
  const out = { whole: { ...whole, segments: whole.segments.length }, slices };
  c.items[key] = out; dirty++; saveCache();
  // a medição do arquivo inteiro também serve a measureFile
  c.items[`${path.resolve(file).toLowerCase()}|${st.size}|${Math.round(st.mtimeMs)}|0|`] ||= whole;
  return out;
}

/**
 * analyzeBuffer numa worker thread quando o sinal é longo: 4 min de voz custam ~0,8 s de CPU (filtro K, janelas).
 * O sinal vai copiado (não transferido) para dar para medir aqui mesmo se a worker falhar.
 */
function analyzeOffThread(buf) {
  if (buf.n < SR * 30) return Promise.resolve(analyzeBuffer(buf));
  return new Promise(resolve => {
    let w;
    const code = `const { parentPort, workerData } = require('node:worker_threads'); parentPort.postMessage(require(${JSON.stringify(__filename)}).analyzeBuffer(workerData));`;
    try { w = new (require('node:worker_threads').Worker)(code, { eval: true, workerData: buf }); } catch { return resolve(analyzeBuffer(buf)); }
    let done = false;
    const end = v => { if (!done) { done = true; resolve(v); } };
    w.once('message', end);
    // só mede aqui se a worker caiu antes de responder: a worker sempre sai depois de responder, e medir de
    // novo na saída (argumento avaliado antes de end) gastava ~1 s de CPU na thread principal a cada arquivo longo
    w.once('error', () => { if (!done) end(analyzeBuffer(buf)); });
    w.once('exit', () => { if (!done) end(analyzeBuffer(buf)); });
  });
}

/**
 * measureFile sem travar o processo (mesma chave de cache): aquece a medição antes de um laço síncrono que vai
 * pedi-la (sound design, balanceamento). A primeira medição de cada arquivo custa um FFmpeg inteiro.
 */
async function measureFileAsync(file, opts = {}) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const key = `${path.resolve(file).toLowerCase()}|${st.size}|${Math.round(st.mtimeMs)}|${opts.start || 0}|${opts.duration || ''}`;
  const c = loadCache();
  if (c.items[key]) return c.items[key];
  const buf = await decodeAsync(file, { maxSeconds: 240, start: opts.start || 0, duration: opts.duration ?? null }); if (!buf || !buf.n) return null;
  const a = await analyzeOffThread(buf);
  c.items[key] = a; dirty++; saveCache();
  return a;
}

module.exports.decodeAsync = decodeAsync;
module.exports.measureWithSlices = measureWithSlices;
module.exports.measureFileAsync = measureFileAsync;
