'use strict';

/**
 * Olheiro de planos — mede cada fonte de imagem para a montagem escolher TRECHOS, não só distribuí-los.
 *
 * `montage build` espalhava os in-points pelo material sem olhar para ele: tela preta, câmera parada no
 * chão, borrão de foco e o meio de um corte interno entravam como qualquer outro trecho. Aqui cada fonte é
 * lida uma vez (quadros reduzidos, até 4 por segundo) e ganha uma curva por instante:
 *   nitidez (variância do Laplaciano, relativa à mediana da própria fonte), movimento (diferença entre
 *   quadros), exposição (luma, sombras esmagadas, altas estouradas), cor (Hasler–Süsstrunk) e cortes
 *   internos (salto de imagem). Disso saem:
 *   - `windows(d)`: nota 0–1 de cada janela de duração d, com o motivo quando é baixa;
 *   - `pick`: o melhor trecho dentro de cada faixa do material (mantém a cronologia e a variedade);
 *   - `content`: tela gravada × câmera, pelos mesmos descritores do índice visual (não pelo nome do arquivo).
 * É nota TÉCNICA. Não sabe qual momento importa para a história: gol, sorriso e pôr do sol continuam
 * sendo escolha de quem edita (media_get_storyboard, render_frame). O olheiro tira o que é ruim e
 * prefere o que é nítido, bem exposto e tem movimento legível.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { scanFrames, median, ffmpegPath } = require('../lib/signal-scan');

const VERSION = 2, W = 128, H = 72;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const quantile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))] : 0;

/** Um quadro em RGB num instante (seek rápido), para os descritores de tela × câmera. */
function still(file, time, width = 480, height = 270) {
  return new Promise(resolve => {
    const p = spawn(ffmpegPath(), ['-v', 'error', '-nostdin', '-ss', String(Math.max(0, time)), '-i', file, '-an', '-frames:v', '1', '-vf', `scale=${width}:${height}:flags=area`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true });
    const chunks = []; p.stdout.on('data', c => chunks.push(c)); p.on('error', () => resolve(null));
    p.on('close', () => { const b = Buffer.concat(chunks); resolve(b.length >= width * height * 3 ? { rgb: b.subarray(0, width * height * 3), W: width, H: height } : null); });
  });
}

/** Tela gravada × câmera em poucos quadros (os mesmos descritores medidos do índice visual). */
async function contentOf(file, duration, samples = 5) {
  const { describeRGB } = require('./visual-index');
  const scores = [], flats = [];
  for (let i = 0; i < samples; i++) {
    const f = await still(file, duration * (i + 0.5) / samples); if (!f) continue;
    try { const d = describeRGB(f.rgb, f.W, f.H); scores.push(d.screen); flats.push(d.flatColors); } catch {}
  }
  if (!scores.length) return null;
  const screen = median(scores);
  return { content: screen >= 0.6 ? 'screen' : screen <= 0.35 ? 'camera' : 'mixed', screen: r3(screen), flatColors: r3(median(flats)), samples: scores.length, screenShare: r3(scores.filter(s => s >= 0.6).length / scores.length) };
}

/** Lê a fonte e devolve as curvas por instante. */
async function scanFile(file, { duration, maxSamples = 1600, start = 0, span = 0, maxFps = 4 } = {}) {
  // `start`/`span` limitam a leitura a um trecho (os tempos devolvidos continuam sendo os do arquivo)
  const full = Number(duration) || 0, dur = span > 0 ? Math.min(span, full > 0 ? full - start : span) : full;
  const fps = dur > 0 ? clamp(maxSamples / dur, 0.5, maxFps) : Math.min(4, maxFps);
  const N = W * H, t = [], sharp = [], motion = [], luma = [], lo = [], hi = [], color = [], sig = [];
  let prev = null;
  await scanFrames(file, { fps, width: W, height: H, rgb: true, start: Math.max(0, start), duration: span > 0 ? dur : 0 }, (buf, i, time) => {
    const Y = new Float32Array(N);
    let sum = 0, dark = 0, bright = 0, rgS = 0, rgS2 = 0, ybS = 0, ybS2 = 0;
    for (let p = 0, q = 0; p < N; p++, q += 3) {
      const r = buf[q], g = buf[q + 1], b = buf[q + 2], y = 0.299 * r + 0.587 * g + 0.114 * b;
      Y[p] = y; sum += y; if (y <= 8) dark++; if (y >= 248) bright++;
      const rg = r - g, yb = 0.5 * (r + g) - b; rgS += rg; rgS2 += rg * rg; ybS += yb; ybS2 += yb * yb;
    }
    let ls = 0, ls2 = 0, n = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const k = y * W + x, l = 4 * Y[k] - Y[k - 1] - Y[k + 1] - Y[k - W] - Y[k + W]; ls += l; ls2 += l * l; n++; }
    let d = 0; if (prev) { for (let p = 0; p < N; p++) d += Math.abs(Y[p] - prev[p]); d /= N * 255; }
    // assinatura 8×6 da luma: para não escolher cinco vezes a mesma imagem
    const s = new Uint8Array(48); for (let gy = 0; gy < 6; gy++) for (let gx = 0; gx < 8; gx++) { let a = 0; for (let y = gy * 12; y < gy * 12 + 12; y++) for (let x = gx * 16; x < gx * 16 + 16; x++) a += Y[y * W + x]; s[gy * 8 + gx] = a / 192; }
    const mrg = rgS / N, myb = ybS / N;
    t.push(r3(time)); sharp.push(n ? ls2 / n - (ls / n) ** 2 : 0); motion.push(prev ? d : 0); luma.push(sum / N); lo.push(dark / N); hi.push(bright / N);
    color.push(Math.sqrt(Math.max(0, rgS2 / N - mrg * mrg) + Math.max(0, ybS2 / N - myb * myb)) + 0.3 * Math.hypot(mrg, myb)); sig.push(s);
    prev = Y;
  });
  if (t.length < 2) return null;
  // cortes internos: salto de imagem muito acima do movimento vizinho
  const cuts = [], mSorted = motion.slice().sort((a, b) => a - b), mMed = quantile(mSorted, 0.5);
  for (let i = 1; i < motion.length; i++) {
    const a = motion.slice(Math.max(1, i - 4), i), b = motion.slice(i + 1, i + 5), base = median(a.concat(b)) || 0;
    if (motion[i] > 0.09 && motion[i] > Math.max(0.03, base) * 3.2) cuts.push(t[i]);
  }
  return { v: VERSION, fps: r3(fps), samples: t.length, duration: span > 0 ? start + dur : dur || t[t.length - 1], t, sharp: sharp.map(Math.round), motion: motion.map(v => Math.round(v * 1e4) / 1e4), luma: luma.map(Math.round), lo: lo.map(r3), hi: hi.map(r3), color: color.map(Math.round), sig: sig.map(s => Buffer.from(s).toString('base64')), cuts, medians: { sharp: Math.round(median(sharp)), motion: Math.round(mMed * 1e4) / 1e4, color: Math.round(median(color)) } };
}

function cacheFile(pid, mediaName, fingerprint) {
  const { storage } = require('../storage');
  const dir = path.join(storage.projectPaths(pid).analysis, 'scout'); fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${String(mediaName).replace(/[^\w.-]/g, '_')}.${String(fingerprint || 'x').replace(/[^\w]/g, '').slice(0, 24)}.v${VERSION}.json`);
}

/** Curvas de uma mídia do projeto (cache por impressão digital do arquivo). */
async function scout(pid, mediaName, { force = false } = {}) {
  const { mediaService } = require('../media/media-service');
  const { mediaIntelligenceService: mi } = require('./media-intelligence-service');
  const m = (await mediaService.listMedia(pid)).find(x => x.name === mediaName);
  if (!m) throw Object.assign(new Error(`Mídia "${mediaName}" não está no projeto.`), { code: 'MEDIA_NOT_FOUND' });
  if (m.isImage || m.kind === 'image' || !(m.video || m.kind === 'video')) return null;
  const file = mediaService.resolveMediaFile(pid, mediaName);
  let fp = null; try { fp = mi.fingerprint(file); fp = typeof fp === 'string' ? fp : fp?.hash || fp?.sha || JSON.stringify(fp); } catch {}
  const cf = cacheFile(pid, mediaName, fp);
  if (!force) { try { const c = JSON.parse(fs.readFileSync(cf, 'utf8')); if (c.v === VERSION) return c; } catch {} }
  const s = await scanFile(file, { duration: m.duration });
  if (!s) return null;
  s.mediaName = mediaName; s.kind = await contentOf(file, s.duration).catch(() => null);
  try { fs.writeFileSync(cf, JSON.stringify(s)); } catch {}
  return s;
}

/** Tela gravada × câmera de uma mídia do projeto (índice visual da análise quando existe; senão, poucos quadros). */
async function kindOf(pid, mediaName) {
  const { mediaService } = require('../media/media-service');
  const { mediaIntelligenceService: mi } = require('./media-intelligence-service');
  try {
    const rec = mi.loadRecord(pid, mediaName), looks = (rec?.segments || []).map(x => x.visual?.look).filter(l => l && Number.isFinite(l.screen));
    if (looks.length >= 2) { const sc = median(looks.map(l => l.screen)); return { content: sc >= 0.6 ? 'screen' : sc <= 0.35 ? 'camera' : 'mixed', screen: r3(sc), samples: looks.length, screenShare: r3(looks.filter(l => l.screen >= 0.6).length / looks.length), source: 'análise da mídia' }; }
  } catch {}
  const m = (await mediaService.listMedia(pid)).find(x => x.name === mediaName);
  if (!m || m.isImage || !m.video) return null;
  const file = mediaService.resolveMediaFile(pid, mediaName);
  let fp = null; try { fp = mi.fingerprint(file); fp = typeof fp === 'string' ? fp : fp?.hash || fp?.sha || JSON.stringify(fp); } catch {}
  const cf = cacheFile(pid, mediaName, fp).replace(/\.json$/, '.kind.json');
  try { const c = JSON.parse(fs.readFileSync(cf, 'utf8')); if (c && c.content) return c; } catch {}
  const k = await contentOf(file, Number(m.duration) || 0, 4).catch(() => null);
  if (k) { k.source = 'quadros amostrados'; try { fs.writeFileSync(cf, JSON.stringify(k)); } catch {} }
  return k;
}

/** Nota 0–1 da janela [a, a+d] e o que pesa contra ela. */
function scoreWindow(s, a, d) {
  const i0 = s.t.findIndex(x => x >= a - 1e-6); if (i0 < 0) return null;
  let i1 = i0; while (i1 < s.t.length - 1 && s.t[i1 + 1] <= a + d + 1e-6) i1++;
  const idx = []; for (let i = i0; i <= i1; i++) idx.push(i);
  if (!idx.length) return null;
  const med = k => median(idx.map(i => s[k][i]));
  const step = 1 / s.fps;
  // corte interno dentro da janela: o plano mudaria de imagem fora da batida. O salto é visto na amostra
  // SEGUINTE ao corte, então o corte real está em (c − passo, c]: a janela só é limpa se começa em c ou depois,
  // ou termina antes de c − passo
  const cut = s.cuts.find(c => c > a + 0.02 && c - step < a + d - 0.05);
  const sharpRel = clamp(med('sharp') / (s.medians.sharp || 1), 0, 2) / 2;                 // 0,5 = igual à mediana da fonte
  const mot = median(idx.slice(1).length ? idx.slice(1).map(i => s.motion[i]) : [s.motion[idx[0]]]);
  const mm = s.medians.motion || 0.004;
  // movimento legível: parado é fraco, movimento moderado é o melhor, tremor forte volta a ser fraco
  const motionScore = mot < 0.0015 ? 0.1 : mot > Math.max(0.08, mm * 8) ? 0.3 : clamp(0.45 + 0.55 * Math.min(1, mot / Math.max(0.006, mm * 1.6)), 0, 1);
  const luma = med('luma'), dark = med('lo'), bright = med('hi');
  const exposure = clamp(1 - dark * 1.6 - bright * 2.2 - Math.max(0, 55 - luma) / 70 - Math.max(0, luma - 205) / 60, 0, 1);
  const colorRel = clamp(med('color') / Math.max(12, s.medians.color || 12), 0, 2) / 2;
  const black = luma < 14;
  const why = [];
  if (cut !== undefined) why.push(`corte interno em ${r3(cut)} s`);
  if (black) why.push('tela preta'); else if (exposure < 0.45) why.push(luma < 55 ? 'escuro' : 'estourado');
  if (sharpRel < 0.22) why.push('fora de foco/borrado');
  if (mot < 0.0015) why.push('imagem parada'); else if (motionScore === 0.3) why.push('tremor forte');
  let score = 0.38 * sharpRel + 0.27 * motionScore + 0.23 * exposure + 0.12 * colorRel;
  if (cut !== undefined) score *= 0.25; if (black) score *= 0.1;
  return { start: r3(a), duration: r3(d), score: r3(clamp(score, 0, 1)), sharpness: r3(sharpRel * 2), motion: r3(mot), exposure: r3(exposure), ...(why.length ? { why } : {}), center: idx[idx.length >> 1] };
}

const sigOf = (s, i) => Buffer.from(s.sig[i], 'base64');
const similar = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return 1 - Math.min(1, d / (a.length * 48)); };

/** Melhor janela de duração d em [lo, hi] (início), evitando repetir a imagem de `taken`. */
function bestIn(s, d, lo, hi, taken = [], avoid = []) {
  const step = Math.max(1 / s.fps, 0.25), last = Math.max(lo, Math.min(hi, s.duration - d));
  let best = null;
  for (let a = lo; a <= last + 1e-6; a += step) {
    const w = scoreWindow(s, a, d); if (!w) continue;
    const overlap = taken.some(x => a < x.start + x.duration && x.start < a + d);
    const sim = taken.length ? Math.max(...taken.map(x => similar(sigOf(s, w.center), sigOf(s, x.center)))) : 0;
    // `avoid` = assinaturas dos planos vizinhos na timeline (de outras fontes): imagem quase igual vira salto
    const near = avoid.length ? Math.max(...avoid.map(x => similar(sigOf(s, w.center), x))) : 0;
    const v = w.score - (overlap ? 0.5 : 0) - Math.max(0, sim - 0.9) * 2 - Math.max(0, near - LOOKALIKE) * 3; // só pune imagem praticamente idêntica
    if (!best || v > best.v) best = { ...w, v };
  }
  return best;
}

const LOOKALIKE = 0.78; // medido: mesma pessoa no mesmo enquadramento ≈ 0,83; imagens diferentes ≤ 0,41
/** Semelhança 0–1 entre dois trechos escolhidos (de fontes iguais ou diferentes). */
function lookalike(sa, wa, sb, wb) { return similar(sigOf(sa, wa.center), sigOf(sb, wb.center)); }
/** Outro trecho de duração d para um plano cuja imagem ficou quase igual à dos vizinhos (`avoid` = assinaturas). */
function repick(s, d, { in: a = 0, out: b = s.duration } = {}, taken = [], avoid = []) {
  const w = bestIn(s, d, a, Math.max(a, b - d), taken, avoid); if (!w) return null;
  return { ...w, near: avoid.length ? Math.max(...avoid.map(x => similar(sigOf(s, w.center), x))) : 0 };
}

/**
 * Escolhe um trecho por plano. `slots` = durações dos planos desta fonte, na ordem em que entram;
 * o material [in, out] é dividido em faixas iguais e cada plano fica com o melhor trecho da sua faixa
 * (cronologia e variedade preservadas). Devolve na mesma ordem.
 */
function pick(s, slots, { in: a = 0, out: b = s.duration } = {}) {
  const n = slots.length, room = Math.max(0, b - a), taken = [], res = new Array(n);
  // planos longos escolhem primeiro (têm menos opções)
  const order = slots.map((d, i) => ({ d, i })).sort((x, y) => y.d - x.d);
  for (const { d, i } of order) {
    const zl = a + room * i / n, zh = Math.max(zl, Math.min(a + room * (i + 1) / n, b - d));
    let w = bestIn(s, d, Math.min(zl, Math.max(a, b - d)), zh, taken);
    // faixa inteira ruim (preto, corte, borrão): procura no material todo
    if (!w || w.score < 0.3) { const any = bestIn(s, d, a, Math.max(a, b - d), taken); if (any && (!w || any.score > w.score + 0.12)) w = { ...any, moved: true }; }
    if (!w) w = { start: r3(Math.min(zl, Math.max(a, b - d))), duration: d, score: 0, why: ['sem medida'], center: 0 };
    taken.push(w); res[i] = w;
  }
  return res;
}

/** Resumo de uma fonte para o agente: quanto presta, onde estão os melhores e os piores trechos. */
function summarize(s, { window = 2.5, top = 5 } = {}) {
  const d = Math.min(window, Math.max(0.5, s.duration / 2)), all = [];
  for (let a = 0; a + d <= s.duration + 1e-6; a += Math.max(0.5, 1 / s.fps)) { const w = scoreWindow(s, a, d); if (w) all.push(w); }
  if (!all.length) return { mediaName: s.mediaName, duration: r3(s.duration), usable: 0, best: [], weak: [] };
  const sorted = all.slice().sort((x, y) => y.score - x.score), best = [];
  for (const w of sorted) { if (best.length >= top) break; if (best.every(x => Math.abs(x.start - w.start) >= d * 1.2 && similar(sigOf(s, x.center), sigOf(s, w.center)) < 0.93)) best.push(w); }
  // trechos fracos contíguos, agrupados
  const weak = []; for (const w of all) { if (w.score >= 0.3) continue; const lastW = weak[weak.length - 1]; if (lastW && w.start <= lastW.end + 1) { lastW.end = r3(w.start + d); for (const y of w.why || []) { const k = y.replace(/ em [0-9.]+ s$/, ''); if (!lastW.why.includes(k) && lastW.why.length < 4) lastW.why.push(k); } } else weak.push({ start: w.start, end: r3(w.start + d), why: (w.why || ['nota baixa']).map(y => y.replace(/ em [0-9.]+ s$/, '')) }); }
  const strip = w => ({ start: w.start, duration: w.duration, score: w.score, sharpness: w.sharpness, motion: w.motion, exposure: w.exposure, ...(w.why ? { why: w.why } : {}) });
  return {
    mediaName: s.mediaName, duration: r3(s.duration), samples: s.samples, content: s.kind?.content || null, screen: s.kind?.screen ?? null,
    score: r3(median(all.map(w => w.score))), usable: r3(all.filter(w => w.score >= 0.3).length / all.length), internalCuts: s.cuts.length,
    best: best.sort((x, y) => y.score - x.score).map(strip), weak: weak.slice(0, 8)
  };
}

module.exports = { scout, kindOf, scanFile, scoreWindow, pick, repick, lookalike, sigOf, summarize, contentOf, LOOKALIKE, SCOUT_VERSION: VERSION };
