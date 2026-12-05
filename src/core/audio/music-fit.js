'use strict';
/**
 * Ajustar a música ao vídeo: a trilha termina no próprio final dela, junto com o fim do vídeo.
 *
 * Música mais longa que o vídeo: um trecho do meio sai (corte de A para B). Mais curta: um trecho volta
 * (de X para Y), quantas vezes for preciso. Os pontos são batidas da própria música (beat-track.js) e o
 * salto é sempre de compassos inteiros (múltiplo de 4 batidas), então o pulso não tropeça. Entre os pares
 * possíveis vence o de som mais parecido: o timbre (energia em bandas) das batidas antes e depois do ponto
 * de saída comparado com o do ponto de chegada, mais a diferença de volume.
 *
 * O resultado são clipes comuns na mesma faixa, colados, com microfades na emenda: dá para ver, mover e
 * desfazer como qualquer edição. clip.musicFit marca o grupo (refazer o ajuste parte do original).
 */
const path = require('node:path');
const crypto = require('node:crypto');
const beatTrack = require('./beat-track');

const RATE = 11025;
const WIN = 1024;
const BANDS = 20;
const SEAM = 0.03;            // microfade de cada lado da emenda (s)
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };

/** FFT radix-2 in-place (re, im). */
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
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar; im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar; im[i + k] += ai;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** Energia log em BANDS bandas (escala log de 60 Hz a 5 kHz) para cada batida [t_k, t_{k+1}). */
function beatFeatures(pcm, beats) {
  const edges = Array.from({ length: BANDS + 1 }, (_, i) => Math.round((60 * Math.pow(5000 / 60, i / BANDS)) / (RATE / WIN)));
  const win = Float32Array.from({ length: WIN }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN));
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  const frame = s => {
    for (let i = 0; i < WIN; i++) { re[i] = (pcm[s + i] || 0) * win[i]; im[i] = 0; }
    fft(re, im);
    const out = new Float64Array(BANDS + 1);
    let rms = 0;
    for (let i = 0; i < WIN; i++) rms += (pcm[s + i] || 0) ** 2;
    for (let b = 0; b < BANDS; b++) {
      let e = 0;
      for (let k = edges[b]; k < Math.max(edges[b] + 1, edges[b + 1]); k++) e += re[k] * re[k] + im[k] * im[k];
      out[b] = Math.log10(1e-9 + e);
    }
    out[BANDS] = 10 * Math.log10(1e-12 + rms / WIN);
    return out;
  };
  const feats = [];
  for (let k = 0; k < beats.length - 1; k++) {
    const a = Math.floor(beats[k] * RATE), b = Math.floor(beats[k + 1] * RATE);
    const acc = new Float64Array(BANDS + 1);
    let n = 0;
    for (let s = a; s + WIN <= b && s + WIN <= pcm.length; s += WIN / 2) { const f = frame(s); for (let i = 0; i <= BANDS; i++) acc[i] += f[i]; n++; }
    if (!n) { const f = frame(Math.max(0, Math.min(pcm.length - WIN, a))); acc.set(f); n = 1; }
    for (let i = 0; i <= BANDS; i++) acc[i] /= n;
    // timbre normalizado (forma do espectro) + volume em dB separado
    let mean = 0; for (let i = 0; i < BANDS; i++) mean += acc[i]; mean /= BANDS;
    let sd = 0; for (let i = 0; i < BANDS; i++) sd += (acc[i] - mean) ** 2; sd = Math.sqrt(sd / BANDS) || 1;
    feats.push({ shape: Array.from(acc.slice(0, BANDS), v => (v - mean) / sd), db: acc[BANDS] });
  }
  return feats;
}

const dist = (f, g) => { let s = 0; for (let i = 0; i < BANDS; i++) s += (f.shape[i] - g.shape[i]) ** 2; return Math.sqrt(s / BANDS) + Math.abs(f.db - g.db) / 12; };

/** Custo de saltar da batida i para a batida j: o que vem depois de j deve soar como o que viria depois de i. */
function jumpCost(feats, i, j, ctx = 2) {
  let c = 0, n = 0;
  for (let d = -ctx; d < ctx; d++) {
    const a = feats[i + d], b = feats[j + d];
    if (a && b) { c += dist(a, b); n++; }
  }
  return n ? c / n : Infinity;
}

/**
 * Plano de segmentos [{ in, out }] (tempo da mídia) cuja soma é ~need, começando em `from` e terminando no fim
 * da música. Pares de batidas com distância múltipla de 4 batidas; o melhor par equilibra semelhança e erro.
 */
function planSegments({ beats, feats, from, end, need }) {
  const have = end - from;
  const delta = have - need; // >0: sobra (cortar); <0: falta (repetir)
  const beatLen = beats.length > 2 ? (beats[beats.length - 1] - beats[0]) / (beats.length - 1) : 0.5;
  const bar = beatLen * 4;
  // o salto é de compassos inteiros; a sobra (até um compasso) sai do começo da introdução, para o final da
  // música cair exatamente no fim do vídeo. Faltar um pouquinho (≤ 1/4 de batida) é aceito.
  const fits = e => e >= -beatLen * 0.25 && e <= bar + beatLen * 0.25;
  const trimStart = p => {
    if (p.error > 0.02) { p.segments[0].in = r3(p.segments[0].in + p.error); p.skipped = p.error; }
    return p;
  };
  if (delta >= -beatLen * 0.25 && delta < Math.max(beatLen / 2, Math.min(bar, have * 0.08))) return trimStart({ segments: [{ in: from, out: end }], error: r3(delta), cost: 0, mode: 'none' });
  const idx = beats.map((t, i) => [t, i]).filter(([t]) => t > from + 1 && t < end - 1).map(([, i]) => i);
  if (idx.length < 9) fail('MUSIC_TOO_SHORT', 'A música tem batidas de menos para um ajuste limpo.');
  let best = null;
  const margin = Math.min(6, need * 0.15);   // não salta colado no começo nem no fim
  for (const i of idx) {
    for (const j of idx) {
      if (j <= i || (j - i) % 4) continue;
      const span = beats[j] - beats[i];
      let segments, error, at;
      if (delta > 0) {
        // corta [A=beats[i], B=beats[j]): A depois da margem inicial, B antes da margem final
        if (beats[i] - from < margin || end - beats[j] < margin) continue;
        error = (have - span) - need;
        segments = [{ in: from, out: beats[i] }, { in: beats[j], out: end }];
        at = i;
        if (!fits(error) || beats[i] - from - Math.max(0, error) < 2) continue;
        const cost = jumpCost(feats, i, j) + Math.abs(error) / bar * 0.1;
        if (!best || cost < best.cost) best = { segments, error: r3(error), cost, mode: 'cut', from: beats[i], to: beats[j], at };
      } else {
        // repete [Y=beats[i], X=beats[j]) k vezes
        if (beats[i] - from < 2 || end - beats[j] < margin) continue;
        const k = Math.max(1, Math.ceil((-delta - beatLen * 0.25) / span));
        error = (have + k * span) - need;
        if (!fits(error) || k > 12 || beats[j] - from - Math.max(0, error) < 2) continue;
        const cost = jumpCost(feats, j, i) + Math.abs(error) / bar * 0.1 + (k - 1) * 0.08;
        if (!best || cost < best.cost) {
          segments = [{ in: from, out: beats[j] }];
          for (let r = 1; r < k; r++) segments.push({ in: beats[i], out: beats[j] });
          segments.push({ in: beats[i], out: end });
          best = { segments, error: r3(error), cost, mode: 'loop', from: beats[j], to: beats[i], repeats: k };
        }
      }
    }
  }
  if (!best) fail('MUSIC_NO_JOIN', 'Não achei um ponto de emenda que caiba na batida. Corte a música à mão ou use “Repetir até o fim”.');
  return trimStart(best);
}

/** Fim do vídeo: o último quadro que não é só áudio (a trilha não conta). */
function videoEnd(tl) {
  const tracks = new Map((tl.tracks || []).map(t => [t.id, t]));
  return (tl.clips || []).filter(c => tracks.get(c.trackId)?.type !== 'audio' && !c.disabled).reduce((m, c) => Math.max(m, c.start + c.duration), 0);
}

async function analyzeMusic(file, duration) {
  const pcm = await require('../lib/signal-scan').decodePcm(file, { rate: RATE, start: 0, duration: Math.min(duration + 1, 1800) });
  const bt = await beatTrack.analyzeFile(file, { start: 0, maxSeconds: Math.min(duration + 1, 1800) });
  if (!bt?.times?.length) fail('MUSIC_NO_BEAT', 'Não encontrei a batida desta música.');
  return { pcm, beats: bt.times, bpm: bt.bpm, feats: beatFeatures(pcm, bt.times) };
}

/**
 * Ajusta o clipe de música para terminar em `end` (padrão: fim do vídeo). dryRun devolve o plano.
 */
async function fitMusic(pid, clipId, { end, dryRun = false, client = 'editor' } = {}) {
  const { timelineEngine, mediaService } = require('../index');
  const { storage } = require('../storage');
  const tl = timelineEngine.getTimeline(pid);
  let clip = (tl.clips || []).find(c => c.id === clipId);
  if (!clip?.mediaName) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${clipId}`, 404);
  // refazer o ajuste parte do grupo inteiro (o primeiro segmento) e o substitui
  const group = clip.musicFit?.group ? (tl.clips || []).filter(c => c.musicFit?.group === clip.musicFit.group).sort((a, b) => a.start - b.start) : [clip];
  clip = group[0];
  if ((Number(clip.speed) || 1) !== 1 || clip.speedRamp) fail('MUSIC_SPEED', 'Volte a velocidade da música para 1× antes de ajustar.');
  const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
  const mediaDur = Number(info.duration || clip.mediaDuration);
  if (!(mediaDur > 4)) fail('MUSIC_TOO_SHORT', 'Música curta demais para ajustar.');
  const target = Number.isFinite(+end) && +end > clip.start + 2 ? +end : videoEnd(tl);
  if (!(target > clip.start + 2)) fail('NO_VIDEO', 'Coloque o vídeo na timeline antes de ajustar a música.');
  const need = target - clip.start;
  const from = clip.musicFit?.from ?? Number(clip.inPoint || 0);
  const file = path.join(storage.projectPaths(pid).raw, path.basename(clip.mediaName));
  const m = await analyzeMusic(file, mediaDur);
  const plan = planSegments({ beats: m.beats, feats: m.feats, from, end: mediaDur, need });
  const total = plan.segments.reduce((s, x) => s + (x.out - x.in), 0);
  const result = { mode: plan.mode, bpm: m.bpm, target: r3(target), need: r3(need), total: r3(total), error: plan.error, segments: plan.segments.map(s => ({ in: r3(s.in), out: r3(s.out) })), join: plan.mode === 'none' ? null : { from: r3(plan.from), to: r3(plan.to), repeats: plan.repeats || 0, similarity: r3(Math.max(0, 1 - plan.cost)) } };
  if (dryRun) return result;

  // trilha no lugar certo: a faixa precisa estar livre até o novo fim
  const groupIds = new Set(group.map(c => c.id));
  const busy = (tl.clips || []).some(c => c.trackId === clip.trackId && !groupIds.has(c.id) && c.start < clip.start + total - 1e-3 && c.start + c.duration > clip.start + 1e-3);
  if (busy) fail('TRACK_BUSY', 'Há outro clipe na faixa da música dentro do vídeo. Mova-o antes de ajustar.');
  const key = crypto.randomBytes(4).toString('hex');
  const ops = [];
  if (group.length > 1) ops.push({ type: 'deleteClips', clipIds: group.slice(1).map(c => c.id) });
  let t = clip.start;
  const fadeOutEnd = clip.audio?.fadeOut || 0;
  plan.segments.forEach((s, k) => {
    const dur = r3(Math.min(s.out - s.in, target - t + (k === plan.segments.length - 1 ? 0 : 1e9)));
    const last = k === plan.segments.length - 1;
    const audio = { fadeIn: k === 0 ? (clip.audio?.fadeIn || 0) : SEAM, fadeOut: last ? Math.max(fadeOutEnd, total > need + 0.05 ? 1.5 : 0) : SEAM, fitToVideo: false, loop: false };
    const musicFit = { group: key, index: k, from: r3(from), source: clip.mediaName };
    if (k === 0) {
      ops.push({ type: 'trim', clipId: clip.id, inPoint: r3(s.in), duration: dur });
      ops.push({ type: 'setAudio', clipId: clip.id, ...audio });
      ops.push({ type: 'setMusicFit', clipId: clip.id, musicFit });
    } else {
      ops.push({ type: 'addMedia', mediaName: clip.mediaName, trackId: clip.trackId, start: r3(t), duration: dur, inPoint: r3(s.in), label: `${clip.label || 'Música'} · ${k + 1}`.slice(0, 100), audio: { ...(clip.audio || {}), ...audio, muted: false }, musicFit });
    }
    t += dur;
  });
  timelineEngine.applyOperations(pid, ops, { client, summary: 'Música ajustada ao vídeo' });
  return { ...result, group: key };
}

module.exports = { fitMusic, planSegments, beatFeatures, jumpCost, videoEnd, analyzeMusic };
