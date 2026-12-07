'use strict';

/**
 * Quem fala e quando — diarização local (sem serviço externo, sem modelo pago) e enquadramento por pessoa.
 *
 * Antes não havia nada: em conversa, entrevista e corte de podcast o agente alternava o enquadramento à
 * mão, lendo transcrição e quadros. Aqui há dois sinais independentes, e eles se conferem:
 *
 *   VOZ   — por janela de 1,6 s de fala: timbre (12 MFCC, média e variação) e altura (F0 mediano por
 *           autocorrelação). Janelas são agrupadas (k-means, k escolhido pela silhueta; uma voz só é o
 *           resultado padrão quando não há separação clara) e suavizadas no tempo (troca tem custo).
 *   ROSTO — "assentos": posições de rosto que se repetem na mídia (detector de rosto já integrado). Para
 *           cada assento mede-se o movimento da região da boca ao longo da mídia; quem fala move a boca.
 *           O cruzamento voz × assento diz qual rosto é de qual voz e serve de conferência
 *           (`visualAgreement`). Com vozes parecidas e dois assentos, o rosto decide.
 *
 * Saída: falantes (S1, S2…), turnos [início, fim, falante] ajustados às pausas entre palavras, o assento
 * de cada falante e a confiança. `frame` transforma os turnos em reenquadramento: plano individual nas
 * falas longas, plano aberto nas trocas rápidas; em projeto vertical o recorte segue quem fala.
 *
 * Limites declarados: vozes muito parecidas sem rosto visível podem ser fundidas; fala sobreposta fica com
 * a voz dominante; câmeras separadas por pessoa (multicâmera) não são sincronizadas aqui; identidade
 * (nome) nunca é inferida — o agente rotula com action=set quando o usuário informa.
 */
const fs = require('node:fs');
const path = require('node:path');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');
const { fft, median, scanFrames, ffmpegPath } = require('../lib/signal-scan');

const VERSION = 2, RATE = 16000, FRAME = 512, HOP = 320, FPS = RATE / HOP; // 50 quadros/s
const MELS = 26, CEPS = 12, WIN = 1.6, STEP = 0.4;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fail = (code, message, agentHint) => { throw Object.assign(new Error(message), { code }, agentHint ? { agentHint } : {}); };

/* ------------------------------------------------------------------ voz: características por quadro */

function melBank() {
  const hz2mel = f => 2595 * Math.log10(1 + f / 700), mel2hz = m => 700 * (10 ** (m / 2595) - 1);
  const lo = hz2mel(90), hi = hz2mel(7200), pts = [];
  for (let i = 0; i < MELS + 2; i++) pts.push(Math.floor((FRAME + 1) * mel2hz(lo + (hi - lo) * i / (MELS + 1)) / RATE));
  const bank = [];
  for (let m = 1; m <= MELS; m++) { const row = []; for (let k = pts[m - 1]; k <= pts[m + 1]; k++) { const w = k <= pts[m] ? (k - pts[m - 1]) / Math.max(1, pts[m] - pts[m - 1]) : (pts[m + 1] - k) / Math.max(1, pts[m + 1] - pts[m]); if (w > 0) row.push([k, w]); } bank.push(row); }
  const dct = []; for (let c = 1; c <= CEPS; c++) { const row = new Float64Array(MELS); for (let m = 0; m < MELS; m++) row[m] = Math.cos(Math.PI * c * (m + 0.5) / MELS); dct.push(row); }
  return { bank, dct };
}

/** Lê o áudio em fluxo e devolve, por quadro de 20 ms: 12 MFCC, energia (dB), F0 (Hz; 0 = sem voz). */
function voiceFeatures(file, { start = 0, duration = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-nostdin'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', file, '-vn', '-map', '0:a:0?', '-ac', '1', '-ar', String(RATE));
    if (duration > 0) args.push('-t', String(duration));
    args.push('-f', 'f32le', 'pipe:1');
    const p = spawn(ffmpegPath(), args, { windowsHide: true });
    const { bank, dct } = melBank();
    const win = new Float64Array(FRAME); for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FRAME - 1));
    const re = new Float64Array(FRAME), im = new Float64Array(FRAME), pw = new Float64Array(FRAME), mel = new Float64Array(MELS);
    const ring = new Float32Array(FRAME); let filled = 0, sinceHop = 0, carry = Buffer.alloc(0), err = '';
    const mfcc = [], energy = [], f0 = [];
    const lagMin = Math.floor(RATE / 380), lagMax = Math.ceil(RATE / 75);
    const frame = () => {
      let e = 0;
      for (let i = 0; i < FRAME; i++) { const v = ring[i]; re[i] = v * win[i]; im[i] = 0; e += v * v; }
      fft(re, im);
      for (let i = 0; i < FRAME; i++) pw[i] = re[i] * re[i] + im[i] * im[i];
      for (let m = 0; m < MELS; m++) { let s = 0; for (const [k, w] of bank[m]) s += pw[k] * w; mel[m] = Math.log(s + 1e-10); }
      const c = new Float32Array(CEPS); for (let k = 0; k < CEPS; k++) { let s = 0; const row = dct[k]; for (let m = 0; m < MELS; m++) s += row[m] * mel[m]; c[k] = s; }
      // F0: autocorrelação pela potência (Wiener–Khinchin); pico normalizado entre 75 e 380 Hz
      for (let i = 0; i < FRAME; i++) { re[i] = pw[i]; im[i] = 0; }
      fft(re, im);
      const r0 = re[0] || 1; let best = 0, bl = 0;
      for (let l = lagMin; l <= lagMax; l++) { const v = re[l] / r0 / (1 - l / FRAME); if (v > best) { best = v; bl = l; } }
      mfcc.push(c); energy.push(10 * Math.log10(e / FRAME + 1e-12)); f0.push(best > 0.42 && bl ? RATE / bl : 0);
    };
    p.stdout.on('data', chunk => {
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk, n = buf.length >> 2;
      for (let i = 0; i < n; i++) {
        const v = buf.readFloatLE(i * 4);
        if (filled < FRAME) ring[filled++] = v; else { ring.copyWithin(0, 1); ring[FRAME - 1] = v; }
        if (filled === FRAME && ++sinceHop >= HOP) { sinceHop = 0; frame(); }
      }
      carry = buf.subarray(n * 4);
    });
    p.stderr.on('data', c => { err += c; });
    p.on('error', reject);
    p.on('close', code => (code !== 0 && !mfcc.length && err.trim() && !/matches no streams/i.test(err)) ? reject(Object.assign(new Error(`Falha ao ler o áudio: ${err.trim().slice(0, 200)}`), { code: 'AUDIO_DECODE_FAILED' })) : resolve({ mfcc, energy, f0, fps: FPS, start }));
  });
}

/* ------------------------------------------------------------------ voz: janelas, agrupamento, turnos */

function windowsOf(feat) {
  const n = feat.mfcc.length, per = Math.round(WIN * FPS), hop = Math.round(STEP * FPS);
  const eSorted = feat.energy.slice().sort((a, b) => a - b), floor = eSorted[Math.floor(eSorted.length * 0.1)] || -80, top = eSorted[Math.floor(eSorted.length * 0.95)] || -20;
  const gate = Math.max(floor + 8, top - 32); // voz: acima do piso de ruído e não muito abaixo dos picos
  const out = [];
  for (let a = 0; a + per <= n; a += hop) {
    const idx = []; for (let i = a; i < a + per; i++) if (feat.f0[i] > 0 && feat.energy[i] >= gate) idx.push(i);
    const t = feat.start + (a + per / 2) / FPS;
    if (idx.length < per * 0.25) { out.push({ t, speech: false }); continue; }
    const v = new Float64Array(CEPS * 2 + 2);
    for (let k = 0; k < CEPS; k++) { let s = 0, s2 = 0; for (const i of idx) { const x = feat.mfcc[i][k]; s += x; s2 += x * x; } const m = s / idx.length; v[k] = m; v[CEPS + k] = Math.sqrt(Math.max(0, s2 / idx.length - m * m)); }
    const f = idx.map(i => Math.log2(feat.f0[i])).sort((x, y) => x - y);
    v[CEPS * 2] = f[f.length >> 1]; v[CEPS * 2 + 1] = f[Math.floor(f.length * 0.8)] - f[Math.floor(f.length * 0.2)];
    out.push({ t, speech: true, v, pitch: 2 ** f[f.length >> 1], voiced: idx.length / per });
  }
  return out;
}

// pesos: timbre médio 1, variação do timbre 0,5, altura 2,2 (o sinal mais estável entre falas), variação da altura 0,4
const WEIGHTS = (() => { const w = new Float64Array(CEPS * 2 + 2); for (let k = 0; k < CEPS; k++) { w[k] = 1; w[CEPS + k] = 0.5; } w[CEPS * 2] = 2.2; w[CEPS * 2 + 1] = 0.4; return w; })();

function normalize(vs) {
  const d = vs[0].length, mu = new Float64Array(d), sd = new Float64Array(d);
  for (const v of vs) for (let k = 0; k < d; k++) mu[k] += v[k];
  for (let k = 0; k < d; k++) mu[k] /= vs.length;
  for (const v of vs) for (let k = 0; k < d; k++) sd[k] += (v[k] - mu[k]) ** 2;
  for (let k = 0; k < d; k++) sd[k] = Math.sqrt(sd[k] / vs.length) || 1;
  return vs.map(v => { const o = new Float64Array(d); for (let k = 0; k < d; k++) o[k] = (v[k] - mu[k]) / sd[k] * WEIGHTS[k]; return o; });
}
const dist2 = (a, b) => { let s = 0; for (let k = 0; k < a.length; k++) { const d = a[k] - b[k]; s += d * d; } return s; };

function kmeans(X, k, seed = 7) {
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  let best = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    // k-means++
    const C = [X[Math.floor(rnd() * X.length)]];
    while (C.length < k) { const d = X.map(x => Math.min(...C.map(c => dist2(x, c)))), tot = d.reduce((a, b) => a + b, 0) || 1; let r = rnd() * tot, i = 0; while (i < X.length - 1 && (r -= d[i]) > 0) i++; C.push(X[i]); }
    let cent = C.map(c => Float64Array.from(c)), lab = new Int16Array(X.length);
    for (let it = 0; it < 40; it++) {
      let moved = 0;
      for (let i = 0; i < X.length; i++) { let b = 0, bd = Infinity; for (let j = 0; j < k; j++) { const d = dist2(X[i], cent[j]); if (d < bd) { bd = d; b = j; } } if (lab[i] !== b) { lab[i] = b; moved++; } }
      const sum = cent.map(c => new Float64Array(c.length)), cnt = new Array(k).fill(0);
      for (let i = 0; i < X.length; i++) { cnt[lab[i]]++; for (let d = 0; d < sum[0].length; d++) sum[lab[i]][d] += X[i][d]; }
      for (let j = 0; j < k; j++) if (cnt[j]) for (let d = 0; d < sum[j].length; d++) cent[j][d] = sum[j][d] / cnt[j];
      if (!moved && it) break;
    }
    let inertia = 0; for (let i = 0; i < X.length; i++) inertia += dist2(X[i], cent[lab[i]]);
    if (!best || inertia < best.inertia) best = { cent, lab: Int16Array.from(lab), inertia };
  }
  return best;
}

/** Silhueta média numa amostra (−1..1): quão separados estão os grupos. */
function silhouette(X, lab, k, cap = 500) {
  const step = Math.max(1, Math.floor(X.length / cap)), idx = []; for (let i = 0; i < X.length; i += step) idx.push(i);
  let tot = 0, n = 0;
  for (const i of idx) {
    const sums = new Float64Array(k), cnt = new Float64Array(k);
    for (const j of idx) { if (i === j) continue; sums[lab[j]] += Math.sqrt(dist2(X[i], X[j])); cnt[lab[j]]++; }
    if (!cnt[lab[i]]) continue;
    const a = sums[lab[i]] / cnt[lab[i]]; let b = Infinity;
    for (let c = 0; c < k; c++) if (c !== lab[i] && cnt[c]) b = Math.min(b, sums[c] / cnt[c]);
    if (!Number.isFinite(b)) continue;
    tot += (b - a) / Math.max(a, b); n++;
  }
  return n ? tot / n : 0;
}

/** Caminho mais provável de rótulos (trocar de falante tem custo: evita pingue-pongue de janela em janela). */
function smooth(X, cent, penalty = 2.2) {
  const k = cent.length, n = X.length, cost = new Float64Array(k), back = [];
  for (let j = 0; j < k; j++) cost[j] = dist2(X[0], cent[j]);
  for (let i = 1; i < n; i++) {
    const nb = new Int16Array(k), nc = new Float64Array(k);
    for (let j = 0; j < k; j++) { let b = j, bv = cost[j]; for (let q = 0; q < k; q++) { const v = cost[q] + (q === j ? 0 : penalty); if (v < bv) { bv = v; b = q; } } nc[j] = bv + dist2(X[i], cent[j]); nb[j] = b; }
    back.push(nb); cost.set(nc);
  }
  let j = 0; for (let q = 1; q < k; q++) if (cost[q] < cost[j]) j = q;
  const lab = new Int16Array(n); lab[n - 1] = j;
  for (let i = n - 1; i > 0; i--) { j = back[i - 1][j]; lab[i - 1] = j; }
  return lab;
}

// medido: um apresentador real (3 e 5 min) fica em 0,10–0,15; uma voz só em 14 s chega a 0,23 (amostra curta
// engana); duas vozes femininas 0,34; homem × mulher 0,45–0,50. Abaixo do piso o resultado é UMA voz.
const MIN_SILHOUETTE = 0.25, MIN_SILHOUETTE_SHORT = 0.3;
const minSil = n => n < 80 ? MIN_SILHOUETTE_SHORT : MIN_SILHOUETTE;

/**
 * Agrupa as janelas de fala. `speakers` (opcional) força a quantidade; sem ele, k = 1..maxSpeakers pela
 * silhueta — e uma voz só quando nenhuma divisão passa de MIN_SILHOUETTE.
 */
const MIN_RUN = 6; // ≈ 3,6 s seguidos da mesma voz
function cluster(wins, { speakers, maxSpeakers = 4 } = {}) {
  const sp = wins.filter(w => w.speech);
  if (sp.length < 6) return { k: sp.length ? 1 : 0, labels: sp.map(() => 0), silhouette: null, tried: [] };
  const X = normalize(sp.map(w => w.v)), tried = [];
  let pick = { k: 1, lab: new Int16Array(sp.length), cent: null, sil: null };
  const floor = minSil(sp.length), cands = [];
  const ks = Number(speakers) >= 1 ? [clamp(Math.round(speakers), 1, 8)] : Array.from({ length: Math.max(0, Math.min(maxSpeakers, sp.length < 60 ? 2 : sp.length < 150 ? 3 : 8, Math.floor(sp.length / 4)) - 1) }, (_, i) => i + 2); // pouca fala não sustenta muitas vozes: até 2 em ~24 s, até 3 em ~1 min
  for (const k of ks) {
    if (k === 1) break;
    const km = kmeans(X, k), sil = silhouette(X, km.lab, k), sizes = Array.from({ length: k }, (_, j) => km.lab.filter(l => l === j).length);
    // fala sustentada: a maior sequência de janelas seguidas de cada grupo. As janelas que pegam a troca de turno
    // misturam duas vozes e formam um grupo próprio de sequências curtas (≤ 4 janelas) — isso não é uma pessoa.
    const run = new Array(k).fill(0); let cur = 0;
    for (let i = 0; i < sp.length; i++) { cur = i && km.lab[i] === km.lab[i - 1] && sp[i].t - sp[i - 1].t <= STEP * 2.5 ? cur + 1 : 1; if (cur > run[km.lab[i]]) run[km.lab[i]] = cur; }
    tried.push({ k, silhouette: r3(sil), smallest: r3(Math.min(...sizes) / sp.length), shortestRun: Math.min(...run) });
    // um grupo minúsculo (< 6% das janelas) é ruído (riso, tosse), não uma pessoa; idem um grupo sem fala sustentada
    const ok = Number(speakers) >= 1 || (sil >= floor && Math.min(...sizes) / sp.length >= 0.06 && Math.min(...run) >= MIN_RUN);
    if (ok) cands.push({ k, lab: km.lab, cent: km.cent, sil });
  }
  if (cands.length) {
    // a melhor separação; uma pessoa a mais só entra quando separa praticamente tão bem (empate em 0,02)
    const top = Math.max(...cands.map(c => c.sil));
    pick = cands.filter(c => c.sil >= top - 0.02).sort((a, b) => b.k - a.k)[0];
  }
  if (pick.k > 1) pick.lab = smooth(X, pick.cent);
  return { k: pick.k, labels: Array.from(pick.lab), silhouette: pick.sil === null ? null : r3(pick.sil), tried, X };
}

/** Janelas rotuladas → turnos; fronteiras levadas à pausa entre palavras mais próxima. */
function turnsFrom(wins, labels, { words = [], minTurn = 0.8, gap = 1.2 } = {}) {
  const sp = wins.filter(w => w.speech).map((w, i) => ({ t: w.t, s: labels[i] }));
  const raw = [];
  for (const w of sp) { const a = w.t - STEP / 2, b = w.t + STEP / 2, last = raw[raw.length - 1]; if (last && last.s === w.s && a - last.end <= gap) last.end = b; else raw.push({ start: a, end: b, s: w.s }); }
  // turnos curtíssimos entre dois trechos do mesmo falante são absorvidos
  for (let i = 1; i < raw.length - 1; i++) if (raw[i].end - raw[i].start < minTurn && raw[i - 1].s === raw[i + 1].s && raw[i + 1].start - raw[i - 1].end < minTurn + gap) { raw[i - 1].end = raw[i + 1].end; raw.splice(i, 2); i--; }
  const gaps = []; for (let i = 1; i < words.length; i++) if (words[i].start - words[i - 1].end >= 0.08) gaps.push((words[i].start + words[i - 1].end) / 2);
  const snap = t => { let b = null; for (const g of gaps) if (Math.abs(g - t) <= 0.6 && (b === null || Math.abs(g - t) < Math.abs(b - t))) b = g; return b === null ? t : b; };
  for (let i = 1; i < raw.length; i++) if (raw[i].start - raw[i - 1].end < 0.5) { const m = snap((raw[i].start + raw[i - 1].end) / 2); raw[i - 1].end = m; raw[i].start = m; }
  return raw.filter(t => t.end - t.start >= 0.3).map(t => ({ start: r3(Math.max(0, t.start)), end: r3(t.end), speaker: t.s }));
}

/* ------------------------------------------------------------------ rosto: assentos e boca */

/** Agrupa rostos detectados em instantes diferentes em "assentos" (posições que se repetem). */
function seatsFrom(faceLists) {
  const seats = [], n = faceLists.filter(Array.isArray).length;
  for (const list of faceLists) for (const f of list || []) {
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    const s = seats.find(q => Math.hypot(q.cx - cx, q.cy - cy) < Math.max(0.09, q.w * 0.9));
    if (s) { s.items.push(f); s.cx = median(s.items.map(i => i.x + i.w / 2)); s.cy = median(s.items.map(i => i.y + i.h / 2)); s.w = median(s.items.map(i => i.w)); }
    else seats.push({ cx, cy, w: f.w, items: [f] });
  }
  return seats.filter(s => s.items.length >= Math.max(2, n * 0.35)).map(s => ({ x: r3(median(s.items.map(i => i.x))), y: r3(median(s.items.map(i => i.y))), w: r3(median(s.items.map(i => i.w))), h: r3(median(s.items.map(i => i.h))), presence: r3(s.items.length / Math.max(1, n)) }))
    .sort((a, b) => a.x - b.x).map((s, i) => ({ id: `F${i + 1}`, side: s.x + s.w / 2 < 0.4 ? 'left' : s.x + s.w / 2 > 0.6 ? 'right' : 'center', ...s }));
}

/** Movimento da região da boca de cada assento ao longo da mídia (uma leitura do arquivo para todos). */
async function mouthMotion(file, seats, { duration = 0, fps = 10 } = {}) {
  const cw = 24, ch = 16, n = seats.length;
  const crop = s => { const w = clamp(s.w * 0.9, 0.02, 1), h = clamp(s.h * 0.6, 0.02, 1), x = clamp(s.x + s.w * 0.05, 0, 1 - w), y = clamp(s.y + s.h * 0.5, 0, 1 - h); return `crop=iw*${w.toFixed(4)}:ih*${h.toFixed(4)}:iw*${x.toFixed(4)}:ih*${y.toFixed(4)},scale=${cw}:${ch}:flags=area`; };
  const vf = n === 1 ? `fps=${fps},${crop(seats[0])}` : `fps=${fps},split=${n}${seats.map((_, i) => `[i${i}]`).join('')};${seats.map((s, i) => `[i${i}]${crop(s)}[o${i}]`).join(';')};${seats.map((_, i) => `[o${i}]`).join('')}hstack=inputs=${n}`;
  const series = seats.map(() => []), prev = seats.map(() => null);
  await scanFrames(file, { fps, width: cw * n, height: ch, duration, vf }, buf => {
    for (let s = 0; s < n; s++) {
      const cur = new Uint8Array(cw * ch); let d = 0;
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { const v = buf[y * cw * n + s * cw + x]; cur[y * cw + x] = v; if (prev[s]) d += Math.abs(v - prev[s][y * cw + x]); }
      series[s].push(prev[s] ? d / (cw * ch * 255) : 0); prev[s] = cur;
    }
  });
  return { fps, series };
}

/** Atividade relativa de cada assento (movimento da boca ÷ mediana do próprio assento), suavizada em 0,8 s. */
function activity(mm) {
  const half = Math.round(mm.fps * 0.4);
  return mm.series.map(s => { const base = median(s.filter(v => v > 0)) || 1e-4, out = new Float32Array(s.length); let acc = 0; const pre = new Float64Array(s.length + 1); for (let i = 0; i < s.length; i++) { acc += s[i] / base; pre[i + 1] = acc; } for (let i = 0; i < s.length; i++) { const a = Math.max(0, i - half), b = Math.min(s.length, i + half + 1); out[i] = (pre[b] - pre[a]) / (b - a); } return out; });
}

/** Cruza turnos (voz) com atividade de boca: qual assento é de cada falante e quanto os dois sinais concordam. */
function matchSeats(turns, k, act, fps) {
  const n = act.length, A = Array.from({ length: k }, () => new Float64Array(n)), T = new Float64Array(k);
  for (const t of turns) { const a = Math.round(t.start * fps), b = Math.min(act[0].length, Math.round(t.end * fps)); for (let i = a; i < b; i++) { for (let s = 0; s < n; s++) A[t.speaker][s] += Math.log(Math.max(0.05, act[s][i])); T[t.speaker]++; } }
  for (let j = 0; j < k; j++) if (T[j]) for (let s = 0; s < n; s++) A[j][s] /= T[j];
  // melhor atribuição (poucos falantes: permutações)
  const perms = (arr, m) => m === 0 ? [[]] : arr.flatMap((v, i) => perms(arr.filter((_, q) => q !== i), m - 1).map(p => [v, ...p]));
  const slots = Array.from({ length: Math.max(n, k) }, (_, i) => i < n ? i : -1);
  let best = null, second = null;
  for (const p of perms(slots, k)) { let v = 0; for (let j = 0; j < k; j++) v += p[j] >= 0 ? A[j][p[j]] : -0.2; if (!best || v > best.v) { second = best; best = { v, p }; } else if (!second || v > second.v) second = { v, p }; }
  // concordância: nos instantes de cada turno, o assento atribuído é o mais ativo?
  let agree = 0, total = 0;
  for (const t of turns) { const seat = best.p[t.speaker]; if (seat < 0) continue; const a = Math.round(t.start * fps), b = Math.min(act[0].length, Math.round(t.end * fps)); for (let i = a; i < b; i++) { let top = 0; for (let s = 1; s < n; s++) if (act[s][i] > act[top][i]) top = s; if (top === seat) agree++; total++; } }
  return { map: best.p, margin: r3(second ? (best.v - second.v) / k : 1), agreement: total ? r3(agree / total) : null, table: A.map(r => Array.from(r).map(r3)) };
}

/** Sem separação por voz: turnos pelo rosto mais ativo (dois ou mais assentos, durante a fala). */
function visualTurns(wins, act, fps, { words = [] } = {}) {
  const sp = wins.filter(w => w.speech), labels = [];
  for (const w of sp) {
    const a = Math.max(0, Math.round((w.t - WIN / 2) * fps)), b = Math.min(act[0].length, Math.round((w.t + WIN / 2) * fps));
    const m = act.map(s => { let v = 0; for (let i = a; i < b; i++) v += s[i]; return v / Math.max(1, b - a); });
    let top = 0; for (let s = 1; s < m.length; s++) if (m[s] > m[top]) top = s;
    const rest = Math.max(...m.filter((_, i) => i !== top), 1e-6);
    labels.push({ s: top, ratio: m[top] / rest });
  }
  // janelas indecisas herdam a vizinha decidida
  const lab = labels.map(l => l.ratio >= 1.25 ? l.s : -1);
  for (let i = 0; i < lab.length; i++) if (lab[i] < 0) lab[i] = i ? lab[i - 1] : (lab.find(v => v >= 0) ?? 0);
  const decided = labels.filter(l => l.ratio >= 1.25).length / Math.max(1, labels.length);
  return { labels: lab, decided: r3(decided), turns: turnsFrom(wins, lab, { words }) };
}

/* ------------------------------------------------------------------ serviço */

function fileOf(pid, mediaName) {
  const { storage } = require('../storage');
  const dir = path.join(storage.projectPaths(pid).analysis, 'speakers'); fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${String(mediaName).replace(/[^\w.-]/g, '_')}.json`);
}
const load = (pid, mediaName) => { try { const r = JSON.parse(fs.readFileSync(fileOf(pid, mediaName), 'utf8')); return r && r.v === VERSION ? r : null; } catch { return null; } };

function wordsOf(pid, mediaName) {
  try { const mi = require('../vision/media-intelligence-service').mediaIntelligenceService, rec = mi.loadRecord(pid, mediaName), t = rec ? mi.loadTranscript(pid, rec) : null; return (t?.segments || []).flatMap(s => (s.words || []).map(w => ({ start: +w.start, end: +w.end, text: String(w.word || w.text || '').trim() }))).filter(w => Number.isFinite(w.start) && Number.isFinite(w.end)); } catch { return []; }
}

const speakerTurns = {
  VERSION,
  get(pid, mediaName) { return load(pid, mediaName); },

  /** Mídia principal do projeto: a de mais tempo na faixa principal; senão, o maior vídeo com áudio. */
  async defaultMedia(pid) {
    const { timelineEngine } = require('../timeline/timeline-engine'), { mediaService } = require('../media/media-service');
    const tl = timelineEngine.getTimeline(pid), main = (tl.tracks || []).find(t => t.type === 'video' && t.role === 'main')?.id || 'v1', by = new Map();
    for (const c of tl.clips) if (c.trackId === main && c.mediaName && c.mediaKind !== 'image') by.set(c.mediaName, (by.get(c.mediaName) || 0) + c.duration);
    if (by.size) return [...by.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const media = (await mediaService.listMedia(pid)).filter(m => m.audio && !/^lib-/i.test(m.name)).sort((a, b) => (Number(b.video) - Number(a.video)) || ((b.duration || 0) - (a.duration || 0)));
    return media[0]?.name || null;
  },

  /**
   * Detecta falantes e turnos de uma mídia. speakers força a quantidade; faces=false pula o rosto.
   * Devolve e grava { speakers, turns, seats, confidence, method, evidence }.
   */
  async detect(pid, { mediaName, speakers, maxSpeakers = 4, faces = true, start = 0, duration = 0, force = false } = {}) {
    const { mediaService } = require('../media/media-service');
    const name = mediaName || await this.defaultMedia(pid) || fail('MEDIA_REQUIRED', 'Importe a gravação da conversa antes de separar quem fala.', 'Informe mediaName (a gravação da conversa).');
    const m = (await mediaService.listMedia(pid)).find(x => x.name === name) || fail('MEDIA_NOT_FOUND', `Mídia "${name}" não está no projeto.`);
    if (!m.audio) fail('NO_AUDIO', `"${name}" não tem áudio: não há voz para separar.`);
    const cached = load(pid, name);
    if (cached && !force && !speakers && cached.params?.faces === Boolean(faces) && !cached.manual) return { ...cached, cached: true };
    const file = mediaService.resolveMediaFile(pid, name), t0 = Date.now();
    const feat = await voiceFeatures(file, { start, duration });
    if (feat.mfcc.length < FPS * 3) fail('TOO_SHORT', 'Áudio curto demais para separar falantes (mínimo ~3 s).');
    const wins = windowsOf(feat), words = wordsOf(pid, name), speechWins = wins.filter(w => w.speech);
    if (speechWins.length < 4) fail('NO_SPEECH', `Não há fala suficiente em "${name}" para separar falantes.`);
    const cl = cluster(wins, { speakers, maxSpeakers });
    let turns = turnsFrom(wins, cl.labels, { words }), k = cl.k, method = 'voz (timbre + altura)';
    const evidence = { voice: { windows: speechWins.length, silhouette: cl.silhouette, tried: cl.tried, minSilhouette: minSil(speechWins.length), forced: Number(speakers) >= 1 || undefined } };

    // rosto: assentos, boca, cruzamento
    let seats = [], seatOf = null, visual = null;
    if (faces && m.video && !m.isImage) {
      try {
        const total = (duration > 0 ? duration : (Number(m.duration) || 0) - start), times = Array.from({ length: 12 }, (_, i) => r3(start + total * (i + 0.5) / 12));
        const det = await require('../vision/visual-framing').detectFacesInMedia(pid, file, times, { width: m.width, height: m.height });
        if (!det.available) evidence.faces = { available: false, note: det.note };
        else {
          seats = seatsFrom(det.faces);
          evidence.faces = { available: true, sampled: times.length, seats: seats.length };
          if (seats.length >= 1) {
            const mm = await mouthMotion(file, seats, { duration: duration > 0 ? duration : 0 }), act = activity(mm);
            const local = turns.map(t => ({ ...t, start: t.start - start, end: t.end - start }));
            if (k >= 2 && seats.length >= 2) { visual = matchSeats(local, k, act, mm.fps); seatOf = visual.map; evidence.faces.match = { margin: visual.margin, agreement: visual.agreement }; }
            else if (k === 1 && seats.length >= 2 && !(Number(speakers) === 1)) {
              // uma voz só pelo áudio, mas dois rostos: o rosto decide — se as bocas alternam de forma clara
              const vt = visualTurns(wins.map(w => ({ ...w, t: w.t - start })), act, mm.fps, { words: words.map(w => ({ start: w.start - start, end: w.end - start })) });
              const used = new Set(vt.labels), shares = [...used].map(s => vt.labels.filter(l => l === s).length / vt.labels.length);
              evidence.faces.visualOnly = { decided: vt.decided, shares: shares.map(r3) };
              if (used.size >= 2 && vt.decided >= 0.6 && Math.min(...shares) >= 0.12) {
                const ids = [...used].sort((a, b) => a - b); k = ids.length; seatOf = ids.map(s => s);
                turns = vt.turns.map(t => ({ start: r3(t.start + start), end: r3(t.end + start), speaker: ids.indexOf(t.speaker) }));
                method = 'rosto (boca mais ativa durante a fala): as vozes não se separaram pelo timbre';
              }
            } else if (k === 1 && seats.length === 1) seatOf = [0];
          }
        }
      } catch (e) { evidence.faces = { available: false, note: String(e.message || e).slice(0, 200) }; }
    }

    // estatística por falante e confiança
    const tot = turns.reduce((s, t) => s + (t.end - t.start), 0) || 1;
    const list = Array.from({ length: k }, (_, j) => {
      const mine = turns.filter(t => t.speaker === j), sec = mine.reduce((s, t) => s + (t.end - t.start), 0);
      const pitches = speechWins.filter((w, i) => method.startsWith('voz') ? cl.labels[i] === j : mine.some(t => w.t >= t.start && w.t <= t.end)).map(w => w.pitch);
      const seat = seatOf && seatOf[j] >= 0 ? seats[seatOf[j]] : null;
      return { id: `S${j + 1}`, seconds: r3(sec), share: r3(sec / tot), turns: mine.length, pitchHz: pitches.length ? Math.round(median(pitches)) : null, ...(seat ? { seat: seat.id, side: seat.side, face: { x: seat.x, y: seat.y, w: seat.w, h: seat.h } } : {}) };
    });
    let confidence;
    if (k === 1) confidence = cl.tried.length ? r3(clamp(1 - Math.max(0, ...cl.tried.map(t => t.silhouette)) / minSil(speechWins.length) * 0.5, 0.4, 0.95)) : 0.6;
    else if (method.startsWith('rosto')) confidence = r3(clamp(evidence.faces.visualOnly.decided * 0.8, 0.3, 0.8));
    else { const v = clamp((cl.silhouette - 0.1) / 0.3, 0.2, 1); confidence = r3(visual?.agreement != null ? clamp(0.55 * v + 0.45 * clamp((visual.agreement - 1 / seats.length) / (1 - 1 / seats.length) * 1.3, 0, 1), 0.2, 1) : v * 0.85); }
    const notes = [];
    if (k === 1 && seats.length >= 2 && !method.startsWith('rosto')) notes.push('Há mais de um rosto no quadro, mas só uma voz se distingue: ou só uma pessoa fala, ou as vozes são parecidas e as bocas não alternam com clareza. Informe speakers=N para forçar, ou rotule com action=set.');
    if (k >= 2 && visual && visual.agreement !== null && visual.agreement < 0.55) notes.push('Voz e rosto discordam em boa parte do tempo: confira dois ou três turnos com render_frame antes de enquadrar por pessoa.');
    if (k >= 2 && cl.silhouette !== null && cl.silhouette < 0.28 && method.startsWith('voz')) notes.push('Separação fraca entre as vozes: turnos curtos podem estar no falante errado.');
    const out = {
      v: VERSION, mediaName: name, range: { start: r3(start), end: r3(start + feat.mfcc.length / FPS) }, speakers: list, turns: turns.map(t => ({ start: t.start, end: t.end, speaker: `S${t.speaker + 1}` })),
      seats, confidence, method, evidence, notes: notes.length ? notes : undefined, params: { faces: Boolean(faces), speakers: Number(speakers) || null }, seconds: r3((Date.now() - t0) / 1000), createdAt: new Date().toISOString()
    };
    fs.writeFileSync(fileOf(pid, name), JSON.stringify(out));
    return out;
  },

  /** Correção manual: nomes, assento/região de cada falante, ou os turnos inteiros. */
  set(pid, { mediaName, names, regions, turns, speakers } = {}) {
    const name = mediaName || fail('MEDIA_REQUIRED', 'Informe mediaName.');
    const cur = load(pid, name) || { v: VERSION, mediaName: name, speakers: [], turns: [], seats: [], confidence: null, method: 'informado', evidence: {}, params: {} };
    if (Array.isArray(turns)) {
      const clean = turns.map(t => ({ start: r3(t.start), end: r3(t.end), speaker: String(t.speaker || '').trim() })).filter(t => t.end > t.start && t.speaker).sort((a, b) => a.start - b.start);
      if (!clean.length) fail('TURNS_REQUIRED', 'turns: [{ start, end, speaker }] com speaker "S1", "S2"…');
      cur.turns = clean; cur.method = 'informado pelo agente'; cur.confidence = 1;
      const ids = [...new Set(clean.map(t => t.speaker))], tot = clean.reduce((s, t) => s + t.end - t.start, 0) || 1;
      cur.speakers = ids.map(id => { const old = cur.speakers.find(s => s.id === id) || {}, sec = clean.filter(t => t.speaker === id).reduce((s, t) => s + t.end - t.start, 0); return { ...old, id, seconds: r3(sec), share: r3(sec / tot), turns: clean.filter(t => t.speaker === id).length }; });
    }
    if (Array.isArray(speakers)) for (const id of speakers) if (!cur.speakers.some(s => s.id === id)) cur.speakers.push({ id: String(id) });
    for (const [id, n] of Object.entries(names || {})) { const s = cur.speakers.find(x => x.id === id) || fail('UNKNOWN_SPEAKER', `Falante "${id}" não existe (${cur.speakers.map(x => x.id).join(', ') || 'nenhum'}).`); s.name = String(n).slice(0, 80); }
    for (const [id, g] of Object.entries(regions || {})) {
      const s = cur.speakers.find(x => x.id === id) || fail('UNKNOWN_SPEAKER', `Falante "${id}" não existe.`);
      const seat = typeof g === 'string' ? cur.seats.find(q => q.id === g) || fail('UNKNOWN_SEAT', `Assento "${g}" não existe (${cur.seats.map(q => q.id).join(', ') || 'nenhum'}).`) : null;
      const f = seat || g; if (![f.x, f.y, f.w, f.h].every(Number.isFinite)) fail('INVALID_REGION', 'regions: { S1: "F2" } ou { S1: { x, y, w, h } } (rosto, em fração do quadro da mídia).');
      s.face = { x: clamp(+f.x, 0, 1), y: clamp(+f.y, 0, 1), w: clamp(+f.w, 0.01, 1), h: clamp(+f.h, 0.01, 1) }; s.seat = seat ? seat.id : 'manual'; s.side = s.face.x + s.face.w / 2 < 0.4 ? 'left' : s.face.x + s.face.w / 2 > 0.6 ? 'right' : 'center';
    }
    cur.manual = true; cur.updatedAt = new Date().toISOString();
    fs.writeFileSync(fileOf(pid, name), JSON.stringify(cur));
    return { ok: true, ...cur };
  },

  /** Turnos no tempo da TIMELINE (pelos clipes da faixa principal que usam a mídia diarizada). */
  timelineTurns(pid, timeline) {
    const main = (timeline.tracks || []).find(t => t.type === 'video' && t.role === 'main')?.id || 'v1', out = [], cache = new Map();
    for (const c of timeline.clips) {
      if (c.trackId !== main || c.disabled || !c.mediaName || c.mediaKind === 'image') continue;
      if (!cache.has(c.mediaName)) cache.set(c.mediaName, load(pid, c.mediaName));
      const d = cache.get(c.mediaName); if (!d || !d.turns?.length) continue;
      const sp = Number(c.speed) || 1, a = c.inPoint || 0, b = a + c.duration * sp;
      for (const t of d.turns) { const x = Math.max(a, t.start), y = Math.min(b, t.end); if (y - x < 0.15) continue; out.push({ start: r3(c.start + (x - a) / sp), end: r3(c.start + (y - a) / sp), speaker: t.speaker, clipId: c.id, mediaName: c.mediaName }); }
    }
    out.sort((a, b) => a.start - b.start);
    const data = [...cache.values()].filter(Boolean);
    return { turns: out, speakers: [...new Map(data.flatMap(d => d.speakers.map(s => [`${d.mediaName}:${s.id}`, { ...s, mediaName: d.mediaName }]))).values()], data };
  },

  /**
   * Reenquadra por quem fala. Falas com pelo menos `minTurn` s ganham plano individual no rosto do
   * falante; trocas rápidas ficam no plano aberto (horizontal) ou no falante dominante (vertical).
   */
  async frame(pid, { mediaName, minTurn, minHold = 1.5, zoom, wide = true, headroom = 0.42, replace = false, dryRun = false, expectedRevision, client = 'speakers', transport } = {}) {
    const { timelineEngine } = require('../timeline/timeline-engine'), { mediaService } = require('../media/media-service');
    const tl = timelineEngine.getTimeline(pid), W = tl.settings.width, H = tl.settings.height, vertical = H > W;
    const main = (tl.tracks || []).find(t => t.type === 'video' && t.role === 'main')?.id || 'v1';
    const media = new Map((await mediaService.listMedia(pid)).map(m => [m.name, m]));
    let hold = Number(minTurn);
    if (!(hold > 0)) { try { hold = require('../direction/retention').retention.projectProfile(pid, {})?.targets?.pace?.minFramingHold; } catch {} }
    hold = clamp(Number(hold) || 3, Number(minTurn) > 0 ? 1.2 : 2.5, 30); // padrão: o tempo mínimo de enquadramento do gênero (nunca menos de 2,5 s)
    const ops = [], plan = [], skipped = [];
    for (const c of tl.clips.filter(x => x.trackId === main && !x.disabled && x.mediaName && x.mediaKind !== 'image' && (!mediaName || x.mediaName === mediaName)).sort((a, b) => a.start - b.start)) {
      const d = load(pid, c.mediaName); if (!d) { skipped.push({ clipId: c.id, why: `sem falantes detectados para "${c.mediaName}" (speakers action=detect)` }); continue; }
      const faces = new Map(d.speakers.filter(s => s.face).map(s => [s.id, s.face]));
      if (!faces.size) { skipped.push({ clipId: c.id, why: 'nenhum falante tem rosto/região associado (action=set regions=…)' }); continue; }
      if (c.locked) { skipped.push({ clipId: c.id, why: 'clipe travado' }); continue; }
      if (!replace && (c.cameraMove || ['scale', 'x', 'y'].some(k => c.keyframes?.[k]?.length))) { skipped.push({ clipId: c.id, why: 'já tem movimento/keyframes de enquadramento (replace=true substitui)' }); continue; }
      const m = media.get(c.mediaName) || {}, mw = m.width || W, mh = m.height || H;
      const needCover = vertical && mw / mh > W / H + 0.05; // fonte mais larga que o quadro: precisa cobrir para recortar
      const fit = needCover ? 'cover' : c.transform?.fit || 'contain';
      const kf = fit === 'fill' ? null : fit === 'cover' ? Math.max(W / mw, H / mh) : Math.min(W / mw, H / mh);
      const bw = kf ? mw * kf : W, bh = kf ? mh * kf : H, base = Number(c.transform?.scale) || 1;
      const sp = Number(c.speed) || 1, a0 = c.inPoint || 0, a1 = a0 + c.duration * sp;
      // segmentos locais do clipe: falante com rosto em falas longas; o resto vira plano aberto
      const segs = [];
      for (const t of d.turns) { const x = Math.max(a0, t.start), y = Math.min(a1, t.end); if (y - x < 0.2) continue; segs.push({ a: (x - a0) / sp, b: (y - a0) / sp, who: t.speaker }); }
      if (!segs.length) { skipped.push({ clipId: c.id, why: 'nenhum turno neste trecho da mídia' }); continue; }
      const dominant = (a, b) => { const by = new Map(); for (const s of segs) { const o = Math.min(b, s.b) - Math.max(a, s.a); if (o > 0 && faces.has(s.who)) by.set(s.who, (by.get(s.who) || 0) + o); } return [...by.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || null; };
      const shots = [];
      const push = (a, b, who) => { const last = shots[shots.length - 1]; if (last && last.who === who) last.b = b; else shots.push({ a, b, who }); };
      let cursor = 0;
      for (const s of segs) {
        const long = s.b - s.a >= hold && faces.has(s.who);
        if (!long) continue;
        if (s.a - cursor > 0.05) push(cursor, s.a, vertical || !wide ? dominant(cursor, s.a) || s.who : null);
        push(s.a, s.b, s.who); cursor = s.b;
      }
      if (c.duration - cursor > 0.05) push(cursor, c.duration, vertical || !wide ? dominant(cursor, c.duration) || shots[shots.length - 1]?.who || dominant(0, c.duration) : null);
      // um enquadramento não dura menos que minHold: o curto se funde ao anterior
      for (let i = 1; i < shots.length; i++) if (shots[i].b - shots[i].a < minHold) { shots[i - 1].b = shots[i].b; shots.splice(i, 1); if (i < shots.length && shots[i].who === shots[i - 1].who) { shots[i - 1].b = shots[i].b; shots.splice(i, 1); } i--; }
      if (shots.length && shots[0].b - shots[0].a < minHold && shots.length > 1) { shots[1].a = shots[0].a; shots.shift(); }
      if (shots.length < 2 && !(vertical && shots[0]?.who)) { skipped.push({ clipId: c.id, why: shots[0]?.who ? 'um falante só neste clipe' : `nenhuma fala de ${r3(hold)} s ou mais neste clipe` }); continue; }
      const maxZoom = clamp(Number(zoom) || 2, 1, 3), cap = Math.max(1, 1.5 * mh / bh); // não amplia além de 1,5× os pixels da fonte
      const stateOf = who => {
        if (!who) {
          // plano aberto; no vertical, centrado entre os rostos
          if (!needCover) return { scale: base, x: Number(c.transform?.x) || 0, y: Number(c.transform?.y) || 0, label: 'aberto' };
          const cx = [...faces.values()].reduce((s, f) => s + f.x + f.w / 2, 0) / faces.size;
          return { scale: base, x: clamp(-(cx - 0.5) * bw * base, -(bw * base - W) / 2, (bw * base - W) / 2), y: 0, label: 'aberto' };
        }
        const f = faces.get(who), target = vertical ? 0.2 : 0.3; // altura do rosto no quadro
        // teto: pixels da fonte, zoom pedido e a cabeça inteira no quadro (o rosto detectado vai da sobrancelha ao
        // queixo: acima de ~50% da altura do quadro o cabelo e o queixo começam a ser cortados)
        const limit = Math.max(1, Math.min(maxZoom, cap, Math.max(1, 0.5 * H / (f.h * bh)))), px = f.x + f.w / 2, py = f.y + f.h / 2;
        let s = Math.max(clamp(target * H / (f.h * bh), 1, limit), needCover ? 1 : Math.min(1.12, limit));
        // plano INDIVIDUAL: amplia até os outros rostos saírem do quadro (a janela não passa da borda da mídia,
        // então quem está no canto precisa de mais ampliação para tirar o vizinho)
        const others = [...faces.entries()].filter(([id]) => id !== who).map(([, o]) => o);
        const sharedAt = q => { const half = W / (2 * bw * q), c = half >= 0.5 ? 0.5 : clamp(px, half, 1 - half), lo = c - half, hi = c + half; return others.some(o => Math.min(hi, o.x + o.w) - Math.max(lo, o.x) > o.w * 0.15); };
        while (sharedAt(s) && s + 0.05 <= limit + 1e-9) s += 0.05;
        const shared = others.length > 0 && sharedAt(s);
        s *= base;
        const mx = Math.max(0, (bw * s - W) / 2), my = Math.max(0, (bh * s - H) / 2);
        return { scale: r3(s), x: Math.round(clamp(-(px - 0.5) * bw * s, -mx, mx)), y: Math.round(clamp((headroom - 0.5) * H - (py - 0.5) * bh * s, -my, my)), label: who, soft: cap < 1.25 || (s / base >= cap - 1e-6 && cap < maxZoom), shared };
      };
      // fonte sem resolução: se nenhum plano individual difere do aberto (nem escala nem posição), não há
      // reenquadramento possível — nada é gravado e o motivo é dito, em vez de keyframes que não mudam a imagem
      const wideState = stateOf(null), differs = st => Math.abs(st.scale - wideState.scale) > 0.03 || Math.abs(st.x - wideState.x) > W * 0.04 || Math.abs(st.y - wideState.y) > H * 0.04;
      if (!shots.some(sh => sh.who && differs(stateOf(sh.who)))) { skipped.push({ clipId: c.id, why: `a fonte (${mw}×${mh}) não tem pixels para um plano individual neste quadro (${W}×${H}): já está ampliada ${r3(bh / mh)}× e o limite é 1,5×. Grave em resolução maior, use um projeto menor ou monte com uma câmera por pessoa.` }); continue; }
      const K = { scale: [], x: [], y: [] };
      for (const sh of shots) { const st = stateOf(sh.who); K.scale.push({ t: r3(sh.a), v: st.scale, e: 'hold' }); K.x.push({ t: r3(sh.a), v: st.x, e: 'hold' }); K.y.push({ t: r3(sh.a), v: st.y, e: 'hold' }); plan.push({ clipId: c.id, at: r3(c.start + sh.a), seconds: r3(sh.b - sh.a), framing: st.label, scale: st.scale, ...(st.soft ? { soft: true } : {}), ...(st.shared ? { shared: true } : {}) }); }
      if (needCover && (c.transform?.fit || 'contain') !== 'cover') ops.push({ type: 'setTransform', clipId: c.id, transform: { fit: 'cover' } });
      if (c.cameraMove) ops.push({ type: 'applyCameraMove', clipId: c.id, preset: 'none' });
      ops.push({ type: 'applyKeyframes', clipId: c.id, keyframes: K, replaceProperty: true });
    }
    if (!ops.length) return { ok: true, applied: 0, plan: [], skipped, note: skipped.length ? 'Nada a enquadrar por falante: nenhum clipe tem falas longas de pessoas diferentes, com rosto reconhecido e resolução para um plano individual.' : 'Nenhum clipe de conversa na faixa principal.', ...(skipped.length ? { agentHint: 'O motivo de cada clipe está em skipped.' } : {}) };
    const warn = [];
    if (plan.some(p => p.soft)) warn.push('A fonte tem poucos pixels para este recorte (o limite é 1,5× os pixels originais): a imagem pode amolecer. Grave em resolução maior ou aceite um plano mais aberto.');
    if (plan.some(p => p.shared)) warn.push('Em alguns planos individuais a outra pessoa ainda aparece em parte: as pessoas estão próximas demais para isolar sem passar do limite de ampliação (zoom maior força; confira com render_frame).');
    const summary = { reframes: plan.length, individual: plan.filter(p => p.framing !== 'aberto').length, wide: plan.filter(p => p.framing === 'aberto').length, minTurn: r3(hold), vertical };
    if (dryRun) return { ok: true, dryRun: true, wouldApply: plan.length, ...summary, plan: plan.slice(0, 120), skipped, warnings: warn.length ? warn : undefined };
    const res = timelineEngine.applyOperations(pid, ops, { client, transport, tool: 'speakers', summary: `Enquadramento por falante (${plan.length} planos)`, expectedRevision });
    return { ok: true, applied: plan.length, ...summary, plan: plan.slice(0, 120), skipped, warnings: warn.length ? warn : undefined, revision: res?.revision || timelineEngine.getTimeline(pid).revision, next: 'Confira dois ou três turnos com render_frame (rosto inteiro, a pessoa certa) e rode retention action=audit.' };
  }
};

module.exports = { speakerTurns, voiceFeatures, windowsOf, cluster, turnsFrom, seatsFrom, matchSeats, activity, mouthMotion, SPEAKER_VERSION: VERSION };
