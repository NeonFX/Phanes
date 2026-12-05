'use strict';

/**
 * Andamento e batidas de uma trilha, medidos no áudio (sem modelo, sem serviço externo).
 *
 * Antes: picos de energia a 25 amostras/s (40 ms de resolução, cego para ataques sem ganho de volume e
 * para trilhas que mudam de andamento). Agora:
 *   1. envelope de ataques por fluxo espectral (FFT de 46 ms, passo de 11,6 ms): reage a qualquer nota
 *      nova, não só a volume;
 *   2. andamento por autocorrelação do envelope com reforço de múltiplos e preferência por 70–180 BPM;
 *      período refinado no espectro do próprio envelope (erro de centésimos de BPM, o que importa em
 *      trilhas longas: 0,1 BPM de erro a 100 BPM desloca 60 ms por minuto);
 *   3. andamento local (janelas de 6 s, caminho mais provável entre janelas) e batidas por programação
 *      dinâmica, que acompanham acelerações e ritardandos;
 *   4. veredito: `stable` (uma grade regular explica as batidas) ou variável — nesse caso devolve os
 *      instantes das batidas (`times`) para a grade ser a lista, não uma fórmula.
 * Limite declarado: não distingue tempo forte de contratempo nem o compasso (qual batida é o "1").
 */
const { fft, median } = require('../lib/signal-scan');

const RATE = 11025, FRAME = 512, HOP = 128, FPS = RATE / HOP; // 86,13 quadros de envelope por segundo
const MIN_CLARITY = 0.08;
const LOW_BINS = Math.round(220 / (RATE / FRAME)), LOW_WEIGHT = 2; // até ~220 Hz
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** Envelope de ataques (fluxo espectral positivo em magnitude logarítmica, sem a média local). */
function onsetEnvelope(pcm) {
  const n = Math.max(0, Math.floor((pcm.length - FRAME) / HOP) + 1);
  const env = new Float32Array(n), low = new Float32Array(n);
  if (n < 8) return env;
  const win = new Float64Array(FRAME); for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FRAME - 1));
  const re = new Float64Array(FRAME), im = new Float64Array(FRAME), bins = FRAME / 2;
  let prev = new Float32Array(bins), cur = new Float32Array(bins);
  for (let f = 0; f < n; f++) {
    const o = f * HOP;
    for (let i = 0; i < FRAME; i++) { re[i] = pcm[o + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let flux = 0, fl = 0;
    for (let b = 1; b < bins; b++) { const m = Math.log1p(60 * Math.hypot(re[b], im[b])); cur[b] = m; const d = m - prev[b]; if (d > 0) { flux += d; if (b <= LOW_BINS) fl += d; } }
    env[f] = f ? flux : 0; low[f] = f ? fl : 0;
    const t = prev; prev = cur; cur = t;
  }
  // tira a média local (0,5 s) e normaliza: o que sobra são os ataques
  const half = Math.round(FPS * 0.25);
  const clean = src => {
    const out = new Float32Array(n), pre = new Float64Array(n + 1); let acc = 0, sum2 = 0;
    for (let i = 0; i < n; i++) { acc += src[i]; pre[i + 1] = acc; }
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - half), b = Math.min(n, i + half + 1); const v = Math.max(0, src[i] - (pre[b] - pre[a]) / (b - a)); out[i] = v; sum2 += v * v; }
    const sd = Math.sqrt(sum2 / n); if (sd > 1e-9) for (let i = 0; i < n; i++) out[i] /= sd;
    return out;
  };
  // o grave (bumbo, baixo) marca o tempo; agudos (chimbal, arpejo) marcam subdivisões: o grave pesa mais
  const a = clean(env), b = clean(low), out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (a[i] + LOW_WEIGHT * b[i]) / (1 + LOW_WEIGHT);
  return out;
}

const at = (env, x) => { if (x < 0 || x >= env.length - 1) return 0; const i = Math.floor(x), f = x - i; return env[i] * (1 - f) + env[i + 1] * f; };
const prior = bpm => Math.exp(-0.5 * (Math.log2(bpm / 112) / 0.85) ** 2);

function acfScores(env, a, b, lagMin, lagMax) {
  // autocovariância (sem a média): o envelope é não negativo, e a média ao quadrado seria um piso igual em todo atraso
  const acf = new Float64Array(lagMax * 4 + 2), n = b - a;
  let mu = 0; for (let i = a; i < b; i++) mu += env[i]; mu /= n || 1;
  for (let l = 1; l < acf.length; l++) { if (l >= n - 4) break; let s = 0; for (let i = a; i < b - l; i++) s += (env[i] - mu) * (env[i + l] - mu); acf[l] = s / (n - l); }
  let zero = 0; for (let i = a; i < b; i++) zero += (env[i] - mu) ** 2; zero = zero / n || 1;
  const score = new Float64Array(lagMax + 1);
  for (let l = lagMin; l <= lagMax; l++) score[l] = (acf[l] + 0.5 * acf[2 * l] + 0.33 * acf[3 * l] + 0.25 * acf[4 * l]) / zero * prior(60 * FPS / l);
  return { score, acf, zero };
}

/** Período (em quadros de envelope) refinado: pico do espectro do envelope perto do palpite. */
function refinePeriod(env, guess, span = 0.03) {
  let best = { p: guess, m: -1 };
  const n = env.length;
  for (let k = -150; k <= 150; k++) {
    const p = guess * (1 + span * k / 150), w = 2 * Math.PI / p;
    let sr = 0, si = 0;
    // fundamental + 2º harmônico: o pico fica mais estreito e não escorrega para o contratempo
    for (let i = 0; i < n; i++) { const e = env[i]; if (!e) continue; sr += e * Math.cos(w * i); si += e * Math.sin(w * i); }
    const m = Math.hypot(sr, si);
    if (m > best.m) best = { p, m };
  }
  return best.p;
}

function phaseOf(env, period) {
  let best = { phi: 0, s: -1 };
  const steps = Math.max(8, Math.round(period * 4));
  for (let k = 0; k < steps; k++) {
    const phi = period * k / steps; let s = 0, c = 0;
    for (let x = phi; x < env.length - 1; x += period) { s += at(env, x); c++; }
    s = c ? s / c : 0;
    if (s > best.s) best = { phi, s };
  }
  return best;
}

/** Andamento local: melhor caminho de períodos entre janelas (penaliza saltos de andamento). */
function localPeriods(env, lagMin, lagMax) {
  const win = Math.round(FPS * 6), hop = Math.round(FPS * 1.5), frames = [];
  if (env.length < win * 1.5) return null;
  for (let a = 0; a + win <= env.length; a += hop) frames.push(acfScores(env, a, a + win, lagMin, lagMax).score);
  const L = lagMax - lagMin + 1, cost = frames.map(() => new Float64Array(L)), back = frames.map(() => new Int16Array(L));
  const norm = s => { let m = 0; for (let l = lagMin; l <= lagMax; l++) if (s[l] > m) m = s[l]; return m || 1; };
  let m0 = norm(frames[0]); for (let j = 0; j < L; j++) cost[0][j] = frames[0][lagMin + j] / m0;
  for (let w = 1; w < frames.length; w++) {
    const m = norm(frames[w]);
    for (let j = 0; j < L; j++) {
      let best = -1e9, bi = 0;
      for (let i = 0; i < L; i++) { const d = Math.log2((lagMin + j) / (lagMin + i)); const v = cost[w - 1][i] - 28 * d * d; if (v > best) { best = v; bi = i; } }
      cost[w][j] = best + frames[w][lagMin + j] / m; back[w][j] = bi;
    }
  }
  let j = 0; for (let i = 1; i < L; i++) if (cost[frames.length - 1][i] > cost[frames.length - 1][j]) j = i;
  const path = new Array(frames.length);
  for (let w = frames.length - 1; w >= 0; w--) { path[w] = lagMin + j; j = back[w][j]; }
  return { periods: path, centers: path.map((_, w) => w * hop + win / 2) };
}

/** Batidas por programação dinâmica (Ellis 2007) com período que pode variar no tempo. */
function trackBeats(env, periodAt) {
  const n = env.length, score = new Float64Array(n), back = new Int32Array(n).fill(-1);
  for (let t = 0; t < n; t++) {
    const P = periodAt(t), lo = Math.max(0, Math.round(t - 2 * P)), hi = Math.round(t - P / 2);
    let best = 0, bi = -1;
    for (let k = lo; k <= hi; k++) { if (k < 0) continue; const d = Math.log((t - k) / P); const v = score[k] - 6 * d * d; if (v > best) { best = v; bi = k; } }
    score[t] = env[t] + best; back[t] = bi;
  }
  const Pend = periodAt(n - 1); let t = n - 1;
  for (let k = Math.max(0, n - Math.round(Pend) - 1); k < n; k++) if (score[k] > score[t]) t = k;
  const beats = [];
  while (t >= 0) { beats.push(t); t = back[t]; }
  return beats.reverse();
}

/**
 * Analisa uma trilha (PCM mono a 11025 Hz). Devolve null quando não há pulso identificável.
 * { bpm, offset, confidence, pulse, gridFit, stable, times[], tempo: { min, max }, alternatives[] }
 */
function analyzeBeats(pcm, { minBpm = 55, maxBpm = 200 } = {}) {
  const env = onsetEnvelope(pcm);
  if (env.length < FPS * 4) return null;
  const lagMin = Math.floor(60 * FPS / maxBpm), lagMax = Math.ceil(60 * FPS / minBpm);
  const g = acfScores(env, 0, env.length, lagMin, lagMax);
  let lag = lagMin; for (let l = lagMin; l <= lagMax; l++) if (g.score[l] > g.score[lag]) lag = l;
  if (!(g.score[lag] > 0)) return null;
  const local = localPeriods(env, lagMin, lagMax);
  const locals = local ? local.periods : [lag];
  const spread = local ? (Math.max(...locals) - Math.min(...locals)) / median(locals) : 0;
  // trilha estável: um período para a faixa inteira, refinado; variável: mediana das janelas
  const base = spread > 0.06 ? median(locals) : lag;
  const period = spread > 0.06 ? base : refinePeriod(env, base);
  const ph = phaseOf(env, period);
  const periodAt = local && spread > 0.06
    ? t => { const c = local.centers; if (t <= c[0]) return locals[0]; if (t >= c[c.length - 1]) return locals[locals.length - 1]; let i = 1; while (c[i] < t) i++; const f = (t - c[i - 1]) / (c[i] - c[i - 1]); return locals[i - 1] * (1 - f) + locals[i] * f; }
    : () => period;
  const beats = trackBeats(env, periodAt);
  // o atraso do envelope em relação ao ataque real: o quadro f cobre [f·HOP, f·HOP+FRAME) e o fluxo sobe
  // quando o ataque entra na janela (perto do fim dela, onde a Hann ainda pesa pouco) ⇒ ~meio quadro
  const toSec = x => (x * HOP + FRAME * 0.5) / RATE;
  const tol = Math.min(0.07, toSec(period) * 0.18) * FPS;
  let onGrid = 0; for (const b of beats) { const k = Math.round((b - ph.phi) / period); if (Math.abs(b - (ph.phi + k * period)) <= tol) onGrid++; }
  const gridFit = beats.length ? onGrid / beats.length : 0;
  let mean = 0; for (let i = 0; i < env.length; i++) mean += env[i]; mean /= env.length;
  const strengthAt = list => { let s = 0; for (const x of list) s += at(env, x); return list.length ? s / list.length : 0; };
  const pulse = strengthAt(beats) / (mean || 1); // quanto o envelope nas batidas supera a média (ruído ≈ 1–2)
  // clareza: autocorrelação normalizada no período local, mediana das janelas (ruído ≈ 0; pulso marcado ≥ 0,2)
  const win = Math.round(FPS * 6), hopW = Math.round(FPS * 1.5), cl = [];
  for (let a = 0, w = 0; a + win <= env.length; a += hopW, w++) { const P = Math.round(local ? locals[Math.min(w, locals.length - 1)] : period); let s = 0, z = 0, mu = 0; for (let i = a; i < a + win; i++) mu += env[i]; mu /= win; for (let i = a; i < a + win - P; i++) s += (env[i] - mu) * (env[i + P] - mu); for (let i = a; i < a + win; i++) z += (env[i] - mu) ** 2; cl.push(z ? Math.max(0, (s / (win - P)) / (z / win)) : 0); }
  const clarity = cl.length ? median(cl) : g.acf[lag] / g.zero;
  const stable = spread <= 0.06 && gridFit >= 0.8;
  const bpm = 60 * FPS / period;
  const confidence = clamp((clarity - 0.05) / 0.3, 0, 1) * (stable || spread <= 0.06 ? clamp(gridFit, 0, 1) : clamp(1 - spread, 0.3, 0.85)); // andamento que varia de verdade ainda é utilizável (lista de batidas)
  if (clarity < MIN_CLARITY || beats.length < 6) return null;
  const sec = beats.map(toSec);
  const offset = ((toSec(ph.phi) % (60 / bpm)) + 60 / bpm) % (60 / bpm);
  const lb = locals.map(p => 60 * FPS / p);
  return {
    bpm: Math.round(bpm * 100) / 100, offset: r3(offset), confidence: r3(confidence), clarity: r3(clarity), pulse: r3(pulse), gridFit: r3(gridFit), stable,
    variable: spread > 0.06, beats: sec.length, times: sec.map(r3), duration: r3(pcm.length / RATE),
    tempo: { min: Math.round(Math.min(...lb) * 10) / 10, max: Math.round(Math.max(...lb) * 10) / 10, spread: r3(spread) },
    alternatives: [bpm / 2, bpm * 2].filter(v => v >= 40 && v <= 240).map(v => Math.round(v * 100) / 100),
    method: 'fluxo espectral + autocorrelação + programação dinâmica'
  };
}

/** Do arquivo: decodifica (até `maxSeconds`) e analisa. */
async function analyzeFile(file, { start = 0, maxSeconds = 600, ...opts } = {}) {
  const pcm = await require('../lib/signal-scan').decodePcm(file, { rate: RATE, start, duration: maxSeconds });
  if (pcm.length < RATE * 4) return null;
  const r = analyzeBeats(pcm, opts);
  if (r && start > 0) { r.times = r.times.map(t => r3(t + start)); r.offset = r3(((r.offset + start) % (60 / r.bpm))); }
  return r;
}

/** Batidas de uma grade { bpm, offset, times? } dentro de [a, b] (tempo da timeline). */
function gridBeats(grid, a, b) {
  if (!grid) return [];
  if (Array.isArray(grid.times) && grid.times.length >= 2) {
    const ts = grid.times, out = [], first = ts[0], last = ts[ts.length - 1], d0 = ts[1] - ts[0], d1 = last - ts[ts.length - 2];
    for (let t = first - d0; t >= a - 1e-6 && d0 > 0.05; t -= d0) out.unshift(r3(t)); // antes da primeira batida medida
    for (const t of ts) if (t >= a - 1e-6 && t <= b + 1e-6) out.push(t);
    for (let t = last + d1; t <= b + 1e-6 && d1 > 0.05; t += d1) out.push(r3(t)); // depois da última
    return out.filter(t => t >= a - 1e-6);
  }
  if (!(grid.bpm > 0)) return [];
  const len = 60 / grid.bpm, off = Number(grid.offset) || 0, out = [];
  for (let k = Math.ceil((a - off) / len - 1e-6); off + k * len <= b + 1e-6; k++) out.push(r3(off + k * len));
  return out;
}
/** Batida mais próxima de t e o intervalo local entre batidas. */
function nearestBeat(grid, t) {
  if (Array.isArray(grid?.times) && grid.times.length >= 2) {
    const list = gridBeats(grid, t - 4, t + 4); if (!list.length) return null;
    let i = 0; for (let k = 1; k < list.length; k++) if (Math.abs(list[k] - t) < Math.abs(list[i] - t)) i = k;
    const len = i > 0 ? list[i] - list[i - 1] : list[i + 1] - list[i];
    return { time: list[i], beatLen: len || 60 / (grid.bpm || 120) };
  }
  if (!(grid?.bpm > 0)) return null;
  const len = 60 / grid.bpm, off = Number(grid.offset) || 0;
  return { time: r3(Math.round((t - off) / len) * len + off), beatLen: len };
}

module.exports = { analyzeBeats, analyzeFile, onsetEnvelope, gridBeats, nearestBeat, BEAT_RATE: RATE };
