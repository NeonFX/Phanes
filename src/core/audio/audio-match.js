'use strict';

/**
 * Igualar o timbre entre clipes (microfones, salas e distâncias diferentes no mesmo vídeo).
 *
 * Método (medição, sem modelo): decodifica o trecho usado de cada clipe, tira o espectro médio de longo prazo só
 * dos quadros com som (silêncio e pausas ficam de fora) em 11 bandas de 100 Hz a 10 kHz e calcula um equalizador
 * de sinos (um por banda) que leva o espectro do clipe até o da referência. A diferença de VOLUME é descontada:
 * isso é trabalho da mixagem (audio_balance); aqui só muda a "cor" do som.
 *
 * - O resultado fica em clip.audio.match = { bands: [{ freq, gainDb, q }], ref, refClipId, strength }: um EQ
 *   estático, aplicado depois do tratamento de voz e antes do volume do clipe, igual no preview (WebAudio) e na
 *   exportação (FFmpeg equalizer). Os estágios vêm de compositor.matchChain.
 * - A medição já passa pelo tratamento de voz (e pelo EQ de timbre da referência, se ela tiver um), então o que
 *   se compara é o som que cada clipe realmente tem na saída.
 * - Os ganhos são ajustados contra a resposta real da cascata (sinos vizinhos se somam) e limitados a ±9 dB.
 *   Banda em que o clipe quase não tem som (gravação de telefone sem agudos) não é empurrada: subiria só chiado.
 * - Por padrão os outros clipes da mesma gravação recebem o mesmo EQ (mesmo microfone). Desfaz com Ctrl+Z.
 *
 * Limite honesto: um EQ aproxima a resposta de frequência, não a reverberação da sala nem a distorção do microfone.
 */
const path = require('node:path');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');

const RATE = 32000;
const N = 2048;
const HOP = 1024;
const BANDS = [100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000];
const Q = 1.5;
const MAX_GAIN = 9;
const MAX_SECONDS = 120;
const MIN_ACTIVE_SECONDS = 0.6;
const EQ_RATE = 48000;
const MAX_TARGETS = 60;

const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status, statusCode: status }); };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;

/** Forma guardada no clipe (ou null quando não sobra nenhuma banda audível). */
function normalize(m) {
  if (!m || typeof m !== 'object' || !Array.isArray(m.bands)) return null;
  const bands = m.bands.slice(0, 16).map(b => ({
    freq: Math.round(clamp(Number(b?.freq) || 0, 40, 16000)),
    gainDb: r1(clamp(Number(b?.gainDb) || 0, -12, 12)),
    q: r2(clamp(Number.isFinite(+b?.q) ? +b.q : Q, 0.4, 4))
  })).filter(b => b.freq >= 40 && Math.abs(b.gainDb) >= 0.1);
  if (!bands.length) return null;
  const out = { bands };
  if (typeof m.ref === 'string' && m.ref) out.ref = m.ref.slice(0, 200);
  if (typeof m.refClipId === 'string' && m.refClipId) out.refClipId = m.refClipId.slice(0, 80);
  if (Number.isFinite(+m.strength)) out.strength = Math.round(clamp(+m.strength, 0, 100));
  return out;
}

/** Filtros FFmpeg do EQ de timbre (mesmos estágios do preview). */
function filters(m) {
  return require('../../engine/compositor').matchChain(m).map(s => `equalizer=f=${s.freq}:t=q:w=${s.q.toFixed(2)}:g=${s.gainDb}`);
}

/* ---------- medição ---------- */

function decode(file, start, seconds, af) {
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  const args = ['-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, start).toFixed(3), '-t', seconds.toFixed(3), '-i', file, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', String(RATE)];
  if (af.length) args.push('-af', af.join(','));
  args.push('-f', 'f32le', 'pipe:1');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    p.stdout.on('data', c => out.push(c));
    p.stderr.on('data', c => { err = (err + c).slice(-1500); });
    p.on('error', reject);
    p.on('close', code => {
      const buf = Buffer.concat(out);
      if (buf.length < 4 * N) return reject(Object.assign(new Error(`Não consegui ler o som da mídia${code ? `: ${err.trim().split('\n').pop()}` : ''}.`), { code: 'TIMBRE_DECODE', status: 400, statusCode: 400 }));
      const n = Math.floor(buf.length / 4);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = buf.readFloatLE(i * 4);
      resolve(x);
    });
  });
}

/** Limites das bandas em bins da FFT (média geométrica entre centros vizinhos). */
function bandEdges() {
  const hz = [BANDS[0] / Math.sqrt(BANDS[1] / BANDS[0])];
  for (let i = 0; i < BANDS.length - 1; i++) hz.push(Math.sqrt(BANDS[i] * BANDS[i + 1]));
  hz.push(Math.min(RATE / 2 - 100, BANDS[BANDS.length - 1] * Math.sqrt(BANDS[BANDS.length - 1] / BANDS[BANDS.length - 2])));
  return hz.map(f => Math.max(1, Math.round(f / (RATE / N))));
}

/**
 * Espectro médio de longo prazo (dB por banda) dos quadros com som.
 * Devolve { db: number[BANDS], activeSeconds }.
 */
function spectrum(x) {
  const { fft } = require('./audio-spectrum');
  const edges = bandEdges();
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const frames = Math.max(0, Math.floor((x.length - N) / HOP) + 1);
  const pow = new Float64Array(frames * BANDS.length);
  const energy = new Float64Array(frames);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    const o = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = x[o + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let tot = 0;
    for (let b = 0; b < BANDS.length; b++) {
      const lo = edges[b], hi = Math.max(lo + 1, edges[b + 1]);
      let p = 0;
      for (let k = lo; k < hi; k++) p += re[k] * re[k] + im[k] * im[k];
      pow[f * BANDS.length + b] = p / (hi - lo);
      tot += p;
    }
    energy[f] = tot;
  }
  // quadros com som: até 30 dB abaixo do nível alto (p95) do clipe
  const sorted = Float64Array.from(energy).sort();
  const p95 = sorted[Math.min(frames - 1, Math.floor(frames * 0.95))] || 0;
  const gate = p95 * 1e-3;
  const sum = new Float64Array(BANDS.length);
  let active = 0;
  for (let f = 0; f < frames; f++) {
    if (!(energy[f] > gate) || energy[f] <= 0) continue;
    active++;
    for (let b = 0; b < BANDS.length; b++) sum[b] += pow[f * BANDS.length + b];
  }
  const db = Array.from(sum, s => 10 * Math.log10(Math.max(1e-20, s / Math.max(1, active))));
  return { db, activeSeconds: active * HOP / RATE };
}

/* ---------- ajuste do EQ ---------- */

/** Ganho (dB) de um sino RBJ em f. */
function peakDb(f, f0, gainDb, q) {
  const A = Math.pow(10, gainDb / 40), w0 = 2 * Math.PI * f0 / EQ_RATE, alpha = Math.sin(w0) / (2 * q), c0 = Math.cos(w0);
  const b = [1 + alpha * A, -2 * c0, 1 - alpha * A], a = [1 + alpha / A, -2 * c0, 1 - alpha / A];
  const w = 2 * Math.PI * f / EQ_RATE, c1 = Math.cos(w), c2 = Math.cos(2 * w);
  const mag = v => v[0] * v[0] + v[1] * v[1] + v[2] * v[2] + 2 * (v[0] * v[1] + v[1] * v[2]) * c1 + 2 * v[0] * v[2] * c2;
  return 10 * Math.log10(Math.max(1e-12, mag(b) / mag(a)));
}

/** Resposta (dB) da cascata nos centros das bandas. */
function response(gains) {
  return BANDS.map(f => gains.reduce((s, g, i) => s + (Math.abs(g) > 1e-6 ? peakDb(f, BANDS[i], g, Q) : 0), 0));
}

/** Ganhos por banda cuja resposta somada chega mais perto de `want` (dB por banda). */
function fit(want) {
  const g = want.map(() => 0);
  for (let it = 0; it < 60; it++) {
    const resp = response(g);
    for (let i = 0; i < g.length; i++) g[i] = clamp(g[i] + 0.5 * (want[i] - resp[i]), -MAX_GAIN, MAX_GAIN);
  }
  return g;
}

/** Diferença de timbre (dB RMS) entre dois espectros, sem a diferença de volume. */
function distance(a, b, eq) {
  const d = a.map((v, i) => v - b[i] - (eq ? eq[i] : 0));
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  return Math.sqrt(d.reduce((s, v) => s + (v - mean) * (v - mean), 0) / d.length);
}

/**
 * EQ que leva o espectro `own` até `ref`.
 * Devolve { bands, before, after } (before/after = diferença de timbre em dB RMS).
 */
function solve(ref, own, strength = 1) {
  const d = ref.map((v, i) => v - own[i]);
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  const peak = Math.max(...own);
  const want = d.map((v, i) => {
    let w = clamp((v - mean) * strength, -MAX_GAIN, MAX_GAIN);
    // banda quase sem som no clipe: não empurra (só subiria ruído)
    if (own[i] < peak - 55) w = Math.min(w, 0);
    else if (own[i] < peak - 45) w = Math.min(w, 3);
    return w;
  });
  const gains = fit(want).map(r1);
  const bands = gains.map((g, i) => ({ freq: BANDS[i], gainDb: g, q: Q })).filter(b => Math.abs(b.gainDb) >= 0.3);
  const eq = response(gains.map(g => (Math.abs(g) >= 0.3 ? g : 0)));
  return { bands, before: r2(distance(ref, own)), after: r2(distance(ref, own, eq)) };
}

/* ---------- clipes ---------- */

const NOT_SOUND = new Set(['text', 'caption', 'graphic', 'motion', 'adjustment', 'image']);
function soundClip(pid, c) {
  if (!c?.mediaName || c.compound || c.multicam || c.freeze || NOT_SOUND.has(c.type)) return false;
  if (/\.(png|jpe?g|webp|gif)$/i.test(c.mediaName)) return false;
  const info = require('../media/media-service').mediaService.lookupMediaSync(pid, c.mediaName);
  return !info || info.audio !== false;
}
const lockedClip = (tl, c) => Boolean((tl.tracks || []).find(t => t.id === c.trackId)?.locked);

/** Espectro do som que o clipe tem na saída (trecho usado, com tratamento de voz e, se pedido, o EQ de timbre). */
async function clipSpectrum(pid, clip, { withMatch = false } = {}) {
  const { storage } = require('../storage');
  const file = path.join(storage.projectPaths(pid).raw, path.basename(clip.mediaName));
  const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  const seconds = clamp((Number(clip.duration) || 0) * speed, 0.2, MAX_SECONDS);
  const af = [];
  if (clip.audio?.voice?.enabled) af.push(...require('../voice/voice-processing').filters(clip.audio.voice).filter(f => !/^afftdn|^anlmdn/.test(f)));
  if (withMatch && clip.audio?.match) af.push(...filters(clip.audio.match));
  const s = spectrum(await decode(file, Number(clip.inPoint) || 0, seconds, af));
  if (s.activeSeconds < MIN_ACTIVE_SECONDS) fail('TIMBRE_SILENT', `"${clip.label || clip.mediaName}" tem som de menos neste trecho para comparar.`);
  return s;
}

/**
 * Iguala o timbre de clipes ao de uma referência.
 * opts: { referenceClipId, clipIds, strength 0–100, sameMedia (padrão true), dryRun, expectedRevision }
 *       { clipIds, off: true } tira o EQ de timbre.
 */
async function matchTimbre(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const tl = timelineEngine.getTimeline(pid);
  const clips = tl.clips || [];
  const ids = [...new Set((opts.clipIds || []).map(String))];
  const spread = opts.sameMedia !== false;
  const withSiblings = (base, skipId) => {
    const out = new Map(base.map(c => [c.id, c]));
    if (spread) for (const b of base) for (const c of clips) if (c.mediaName === b.mediaName && c.id !== skipId && soundClip(pid, c) && !lockedClip(tl, c)) out.set(c.id, c);
    return [...out.values()];
  };
  const pick = () => {
    const missing = ids.find(id => !clips.some(c => c.id === id));
    if (missing) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${missing}`, 404);
    return ids.map(id => clips.find(c => c.id === id));
  };

  if (opts.off) {
    const base = pick().filter(c => !lockedClip(tl, c));
    const all = withSiblings(base, null).filter(c => c.audio?.match);
    if (!all.length) return { applied: false, removed: 0, note: 'Nenhum destes clipes tem timbre igualado.' };
    timelineEngine.applyOperations(pid, all.map(c => ({ type: 'setClip', clipId: c.id, audio: { match: null } })), { client, expectedRevision: opts.expectedRevision, summary: 'Timbre original' });
    return { applied: true, removed: all.length, clipIds: all.map(c => c.id), revision: timelineEngine.getTimeline(pid).revision };
  }

  const ref = clips.find(c => c.id === opts.referenceClipId);
  if (!ref) fail('CLIP_NOT_FOUND', `Clipe de referência não encontrado: ${opts.referenceClipId || '(vazio)'}`, 404);
  if (!soundClip(pid, ref)) fail('TIMBRE_REFERENCE', 'A referência precisa ser um clipe com som.');
  const chosen = pick().filter(c => c.id !== ref.id);
  const bad = chosen.find(c => !soundClip(pid, c));
  if (bad) fail('TIMBRE_TARGET', `"${bad.label || bad.id}" não é um clipe com som.`);
  const usable = chosen.filter(c => !lockedClip(tl, c));
  if (!usable.length) fail('TIMBRE_NOTHING', chosen.length ? 'Os clipes escolhidos estão em faixas travadas.' : 'Escolha ao menos um clipe para igualar à referência.');
  if (usable.length > MAX_TARGETS) fail('TIMBRE_TOO_MANY', `No máximo ${MAX_TARGETS} clipes por vez.`);
  const strength = clamp(Number.isFinite(+opts.strength) ? +opts.strength : 100, 0, 100);

  const refSpec = await clipSpectrum(pid, ref, { withMatch: true });
  const results = [];
  const byMedia = new Map(); // mesma gravação: mede uma vez (o primeiro clipe escolhido dela)
  for (const c of usable) {
    try {
      if (c.mediaName === ref.mediaName) { results.push({ clipId: c.id, label: c.label || c.mediaName, sameMedia: true, before: 0, after: 0, bands: [] }); continue; }
      let s = spread ? byMedia.get(c.mediaName) : null;
      if (!s) { s = solve(refSpec.db, (await clipSpectrum(pid, c)).db, strength / 100); if (spread) byMedia.set(c.mediaName, s); }
      results.push({ clipId: c.id, label: c.label || c.mediaName, before: s.before, after: s.after, bands: s.bands });
    } catch (e) {
      results.push({ clipId: c.id, label: c.label || c.mediaName, error: { code: e.code || 'TIMBRE_FAILED', message: e.message } });
    }
  }
  const ok = results.filter(r => !r.error);
  const ops = [];
  const touched = new Set();
  for (const r of ok) {
    const base = clips.find(c => c.id === r.clipId);
    const match = normalize({ bands: r.bands, ref: ref.mediaName, refClipId: ref.id, strength });
    for (const c of withSiblings([base], ref.id)) {
      if (touched.has(c.id)) continue;
      touched.add(c.id);
      if (match || c.audio?.match) ops.push({ type: 'setClip', clipId: c.id, audio: { match } });
    }
  }
  const summary = {
    referenceClipId: ref.id, strength, matched: ok.length, failed: results.length - ok.length,
    skippedLocked: chosen.length - usable.length, clips: touched.size, results
  };
  if (opts.dryRun || !ok.length) return { ...summary, applied: false };
  if (!ops.length) return { ...summary, applied: false, note: 'Os clipes já soam como a referência.' };
  const label = ref.label || ref.mediaName || ref.id;
  timelineEngine.applyOperations(pid, ops, { client, expectedRevision: opts.expectedRevision, summary: touched.size === 1 ? `Timbre igualado a "${label}"` : `Timbre de ${touched.size} clipes igualado a "${label}"` });
  return { ...summary, applied: true, revision: timelineEngine.getTimeline(pid).revision };
}

module.exports = { matchTimbre, normalize, filters, spectrum, solve, response, distance, clipSpectrum, BANDS, RATE };
