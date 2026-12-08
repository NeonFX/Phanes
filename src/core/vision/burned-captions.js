'use strict';
/**
 * Legenda que já vem gravada na imagem: a gravação (live, podcast, vídeo baixado) traz texto de fala embaixo?
 *
 * Sem modelo: ~24 quadros soltos, lidos numa passada do FFmpeg nos instantes em que alguém fala (palavras da
 * transcrição; sem transcrição, espalhados pelo vídeo). Em cada quadro, bordas fortes (texto com contorno ou
 * sombra tem contraste alto) e as faixas horizontais onde elas se juntam. Legenda é a faixa que:
 *  - aparece na mesma altura em boa parte dos quadros (≥ 40%), na parte de baixo (paisagem: centro ≥ 60% da altura);
 *  - é centrada (o meio de cada linha cai no meio do quadro) e não encosta nas duas bordas;
 *  - muda de conteúdo entre quadros (pares bem diferentes ≥ 50%): logotipo, nome fixo e interface parada não mudam;
 *  - ignora bordas recorrentes no mesmo pixel, como ícones e molduras do HUD de um jogo;
 *  - não é feita de linhas retas longas (borda de painel, faixa de LED, tira de miniaturas).
 * Medido em .qa (2026-12-06): acerta legendas de 1 e 2 linhas em 16:9 e 9:16 e dá "não" em 30 vídeos sem legenda,
 * entre eles 9 gravações de tela, jogo, 4K de celular e cenário com faixa de LED. Perde legenda sobre gravação de
 * tela e legenda alinhada à esquerda (de propósito: na dúvida, "não").
 *
 * O resultado fica em analysis/burned-captions/<mídia>.json, refeito quando o arquivo muda.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage } = require('../storage');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');

const VERSION = 2;
const SAMPLES = 24;
const EDGE = 56;               // diferença de cinza que conta como borda forte (0–255)

const r3 = v => Math.round(v * 1000) / 1000;
const quant = (arr, p) => { const v = [...arr].sort((a, b) => a - b); return v.length ? v[Math.min(v.length - 1, Math.max(0, Math.round(p * (v.length - 1))))] : 0; };

/* ---------- medida (pura: quadros em cinza → faixa) ---------- */

function edgeMap(g, W, H) {
  const e = new Uint8Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (Math.abs(g[i + 1] - g[i - 1]) > EDGE || Math.abs(g[i + W] - g[i - W]) > EDGE) e[i] = 1;
  }
  return e;
}

/** Faixas de texto de um quadro: linhas com muita borda, juntando linhas de texto próximas (legenda de 2 linhas). */
function frameBands(e, W, H) {
  const xa = Math.round(W * 0.03), xb = Math.round(W * 0.97);
  const row = new Float64Array(H);
  for (let y = 0; y < H; y++) { let n = 0; for (let x = xa; x < xb; x++) n += e[y * W + x]; row[y] = n / (xb - xa); }
  const sm = new Float64Array(H);
  for (let y = 0; y < H; y++) { let s = 0, k = 0; for (let d = -1; d <= 1; d++) { const yy = y + d; if (yy >= 0 && yy < H) { s += row[yy]; k++; } } sm[y] = s / k; }
  const med = quant(sm, 0.5);
  const thr = Math.max(0.07, med * 2.5);
  const gap = Math.max(1, Math.round(H * 0.02));
  const runs = [];
  for (let y = 0; y < H; y++) {
    if (sm[y] < thr) continue;
    const last = runs[runs.length - 1];
    if (last && y - last[1] <= gap) last[1] = y + 1; else runs.push([y, y + 1]);
  }
  const bands = [];
  for (const [y0, y1] of runs) {
    const h = y1 - y0;
    if (h < H * 0.02 || h > H * 0.24) continue;
    const col = new Float64Array(W);
    for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) col[x] += e[y * W + x];
    const tot = col.reduce((a, b) => a + b, 0);
    let acc = 0, x0 = 0, x1 = W - 1;
    for (let x = 0; x < W; x++) { acc += col[x]; if (acc >= tot * 0.02) { x0 = x; break; } }
    acc = 0; for (let x = W - 1; x >= 0; x--) { acc += col[x]; if (acc >= tot * 0.02) { x1 = x; break; } }
    const pad = Math.max(2, Math.round(h * 0.6));
    let around = 0, na = 0;
    for (let d = 1; d <= pad; d++) { if (y0 - d >= 0) { around += sm[y0 - d]; na++; } if (y1 - 1 + d < H) { around += sm[y1 - 1 + d]; na++; } }
    let mean = 0; for (let y = y0; y < y1; y++) mean += sm[y]; mean /= h;
    let inside = 0; for (let y = y0; y < y1; y++) for (let x = x0; x <= x1; x++) inside += e[y * W + x];
    // linhas retas longas (borda de painel, faixa de LED, tira de miniaturas): texto não tem
    let straight = 0;
    for (let y = y0; y < y1; y++) {
      let run = 0, best = 0, miss = 0;
      for (let x = 0; x < W; x++) { if (e[y * W + x]) { run++; miss = 0; if (run > best) best = run; } else if (++miss > 1) run = 0; }
      if (best > W * 0.2) straight++;
    }
    bands.push({ y0: y0 / H, y1: y1 / H, x0: x0 / W, x1: (x1 + 1) / W, contrast: mean / Math.max(0.005, na ? around / na : 0), density: inside / (h * Math.max(1, x1 - x0 + 1)), straight: straight / h });
  }
  return bands;
}

/**
 * Quadros em cinza (W×H) → { detected, band, share, change }. `landscape` decide até onde a faixa pode subir.
 * band = { x0, y0, x1, y1 } em fração do quadro, já com folga, cobrindo as linhas vistas.
 */
function measure(frames, W, H, { landscape = W >= H } = {}) {
  const maps = frames.map(g => edgeMap(g, W, H));
  if (maps.length >= 8) {
    // Ícones fixos podem deslocar o centro da legenda ou unir seus números de HUD em outra faixa.
    const occurrences = new Uint16Array(W * H);
    for (const edges of maps) {
      for (let i = 0; i < edges.length; i++) occurrences[i] += edges[i];
    }
    const persistent = Math.ceil(maps.length * 0.65);
    for (let i = 0; i < occurrences.length; i++) {
      if (occurrences[i] >= persistent) {
        for (const edges of maps) edges[i] = 0;
      }
    }
  }
  const minCy = landscape ? 0.6 : 0.45;
  const all = [];
  maps.forEach((e, i) => {
    for (const b of frameBands(e, W, H)) {
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      if (cy < minCy || Math.abs(cx - 0.5) >= 0.15 || b.x1 - b.x0 < 0.08 || b.x0 < 0.02 || b.x1 > 0.98) continue;
      if (b.contrast < 1.8 || b.density < 0.1 || b.straight >= 0.34) continue;
      all.push({ i, b, cy });
    }
  });
  all.sort((p, q) => p.cy - q.cy);
  const groups = [];
  for (const c of all) {
    const g = groups.find(x => Math.abs(x.cy - c.cy) <= 0.07);
    if (g) { g.items.push(c); g.cy = g.items.reduce((s, x) => s + x.cy, 0) / g.items.length; } else groups.push({ cy: c.cy, items: [c] });
  }
  for (const g of groups) {
    g.frames = [...new Set(g.items.map(c => c.i))].sort((a, b) => a - b);
    g.share = g.frames.length / Math.max(1, frames.length);
    g.y0 = quant(g.items.map(c => c.b.y0), 0.1); g.y1 = quant(g.items.map(c => c.b.y1), 0.9);
    g.center = quant(g.items.map(c => (c.b.x0 + c.b.x1) / 2), 0.5);
    const Y0 = Math.floor(g.y0 * H), Y1 = Math.min(H, Math.ceil(g.y1 * H));
    let differ = 0, pairs = 0;
    for (let k = 0; k < g.frames.length; k++) for (let j = k + 1; j < g.frames.length; j++) {
      const A = maps[g.frames[k]], B = maps[g.frames[j]];
      let inter = 0, uni = 0;
      for (let y = Y0; y < Y1; y++) for (let x = 0; x < W; x++) { const i = y * W + x; if (A[i] || B[i]) { uni++; if (A[i] && B[i]) inter++; } }
      pairs++;
      if (uni && 1 - inter / uni >= 0.35) differ++;
    }
    g.change = pairs ? differ / pairs : 0;
  }
  const ok = groups.filter(g => g.share >= 0.4 && g.change >= 0.5 && Math.abs(g.center - 0.5) <= 0.05 && g.y1 - g.y0 <= 0.16)
    .sort((a, b) => b.frames.length - a.frames.length);
  const best = ok[0];
  if (!best) {
    const top = groups.sort((a, b) => b.frames.length - a.frames.length)[0];
    return { detected: false, band: null, share: r3(top?.share || 0), change: r3(top?.change || 0) };
  }
  // área a cobrir: todas as linhas vistas (5–95%), com folga de meia linha
  const ys0 = quant(best.items.map(c => c.b.y0), 0.05), ys1 = quant(best.items.map(c => c.b.y1), 0.95);
  const xs0 = quant(best.items.map(c => c.b.x0), 0.05), xs1 = quant(best.items.map(c => c.b.x1), 0.95);
  const lineH = quant(best.items.map(c => c.b.y1 - c.b.y0), 0.5);
  const padY = Math.min(0.03, lineH * 0.35);
  // legenda é centrada: a largura vale para os dois lados a partir do meio (fundo que confunde um lado não encolhe)
  const half = Math.min(0.5, Math.max(0.5 - xs0, xs1 - 0.5) + 0.02);
  return {
    detected: true,
    band: { x0: r3(0.5 - half), y0: r3(Math.max(0, ys0 - padY)), x1: r3(0.5 + half), y1: r3(Math.min(1, ys1 + padY)) },
    share: r3(best.share), change: r3(best.change)
  };
}

/* ---------- mídia do projeto ---------- */

/** Instantes com fala (meio de palavras espalhadas); sem transcrição, espalhados pelo vídeo. */
function sampleTimes(duration, words) {
  const dur = Math.max(0.1, Number(duration) || 0);
  const ok = (words || []).filter(w => Number.isFinite(w?.start) && w.start > dur * 0.02 && w.end < dur - 0.2);
  if (ok.length >= SAMPLES) return Array.from({ length: SAMPLES }, (_, i) => { const w = ok[Math.floor((i + 0.5) * ok.length / SAMPLES)]; return (w.start + w.end) / 2; });
  return Array.from({ length: SAMPLES }, (_, i) => dur * (0.04 + 0.92 * (i + 0.5) / SAMPLES));
}

/** Legenda já está na imagem desta proporção depois de recortada para `format`? (texto mais largo que o recorte) */
function chopped(result, media, format) {
  if (!result?.detected || !result.band || !media?.width || !media?.height) return false;
  const [fw, fh] = String(format || '9:16').split(':').map(Number);
  if (!(fw > 0 && fh > 0)) return false;
  const keep = Math.min(1, (fw / fh) / (media.width / media.height)); // fração da largura que o recorte cheio mostra
  return result.band.x1 - result.band.x0 > keep * 0.96;
}

const fileOf = (pid, mediaName) => path.join(storage.projectPaths(pid).analysis, 'burned-captions', `${String(mediaName).replace(/[^\w.-]/g, '_').slice(0, 160)}.json`);

function stamp(file) {
  try { const st = fs.statSync(file); return `${st.size}:${Math.round(st.mtimeMs)}:${VERSION}`; } catch { return null; }
}

/** Só o que já foi medido (sem ler o vídeo); null quando nunca mediu ou o arquivo mudou. */
function cached(pid, mediaName) {
  try {
    const rec = JSON.parse(fs.readFileSync(fileOf(pid, mediaName), 'utf8'));
    const { mediaService } = require('../media/media-service');
    return rec && rec.stamp === stamp(mediaService.resolveMediaFile(pid, mediaName)) ? rec.result : null;
  } catch { return null; }
}

const inflight = new Map();

/** Mede (ou devolve o que já mediu) a legenda gravada de uma mídia do projeto. */
function detect(pid, mediaName, { force = false } = {}) {
  const key = `${pid}|${mediaName}`;
  if (!force) {
    const hit = cached(pid, mediaName);
    if (hit) return Promise.resolve(hit);
    if (inflight.has(key)) return inflight.get(key);
  }
  const job = (async () => {
    const { mediaService } = require('../media/media-service');
    const media = (await mediaService.listMedia(pid)).find(m => m.name === mediaName);
    if (!media || !media.video || media.isImage) return { detected: false, band: null, share: 0, change: 0, frames: 0, skipped: 'sem vídeo' };
    const file = mediaService.resolveMediaFile(pid, mediaName);
    const landscape = media.width >= media.height;
    const W = landscape ? 640 : 360;
    const H = Math.max(2, Math.round(W * (media.height || 9) / (media.width || 16) / 2) * 2);
    const intel = require('./media-intelligence-service').mediaIntelligenceService;
    let words = [];
    try { words = intel.wordsInRange(pid, mediaName, 0, media.duration + 1); } catch { /* sem transcrição: espalhado */ }
    const started = Date.now();
    const frames = await require('../lib/signal-scan').grabFrames(file, sampleTimes(media.duration, words), { width: W, height: H, pix: 'gray' });
    const result = { ...measure(frames, W, H, { landscape }), frames: frames.length, bySpeech: words.length >= SAMPLES, ms: Date.now() - started, at: new Date().toISOString() };
    const out = fileOf(pid, mediaName);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    atomicWriteJsonSync(out, { stamp: stamp(file), result });
    return result;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

module.exports = { burnedCaptions: { detect, cached, chopped }, measure, sampleTimes };
