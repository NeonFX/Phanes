'use strict';

/**
 * Igualar a cor entre clipes (câmeras, celulares e horários diferentes no mesmo vídeo).
 *
 * Método (medição, sem modelo): amostra quadros espalhados pelo trecho usado de cada clipe, mede a
 * aparência em Lab (percentis de luminância, média e espalhamento de a/b, tom das sombras e dos
 * realces) e ajusta os CONTROLES EDITÁVEIS da correção de cor (exposição, contraste, temperatura,
 * matiz, saturação, realces, sombras, brancos, pretos) com busca por padrões até o clipe ficar
 * com a mesma aparência da referência depois da correção dela. O resultado é um setColor comum:
 * desfaz com Ctrl+Z e cada controle continua ajustável à mão.
 *
 * - O ponto de partida é a correção da referência (look, LUT, rodas): o clipe herda o mesmo look e
 *   os controles corrigem a diferença de câmera. keepLook mantém o look/LUT do próprio clipe.
 * - Clipes da mesma mídia da referência recebem a correção dela sem ajuste (mesma câmera).
 * - A avaliação usa a mesma função por pixel do preview e da exportação (color-pipeline).
 */
const path = require('node:path');
const { spawn } = require('node:child_process');
const cp = require('../../engine/color-pipeline');

const FIT_KEYS = ['exposure', 'contrast', 'temperature', 'tint', 'saturation', 'highlights', 'shadows', 'whites', 'blacks'];
const FRAMES = 6;
const SAMPLE_W = 128;
const FIT_PIXELS = 2600;
const MAX_TARGETS = 60;
const NOT_VISUAL = new Set(['audio', 'text', 'caption', 'graphic', 'motion', 'adjustment']);

const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status, statusCode: status }); };
const even = n => Math.max(2, Math.round(n / 2) * 2);
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;

/* ---------- quadros ---------- */

/** Um FFmpeg só: uma busca por instante, cada uma vira 1 quadro RGBA pequeno, concatenados. */
function sampleFrames(file, times, W, H) {
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  const args = ['-hide_banner', '-loglevel', 'error'];
  times.forEach(t => args.push('-ss', Math.max(0, t).toFixed(3), '-i', file));
  const chains = times.map((_, i) => `[${i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${W}:${H}:flags=area,setsar=1,format=rgba[v${i}]`);
  const graph = `${chains.join(';')};${times.map((_, i) => `[v${i}]`).join('')}concat=n=${times.length}:v=1:a=0[out]`;
  args.push('-filter_complex', graph, '-map', '[out]', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    p.stdout.on('data', c => out.push(c));
    p.stderr.on('data', c => { err = (err + c).slice(-1500); });
    p.on('error', reject);
    p.on('close', code => {
      const buf = Buffer.concat(out), size = W * H * 4, n = Math.floor(buf.length / size);
      if (!n) return reject(Object.assign(new Error(`Não consegui ler quadros da mídia${code ? `: ${err.trim().split('\n').pop()}` : ''}.`), { code: 'COLOR_MATCH_DECODE' }));
      resolve(Array.from({ length: n }, (_, i) => buf.subarray(i * size, (i + 1) * size)));
    });
  });
}

/** Instantes da fonte espalhados pelo trecho que o clipe realmente mostra. */
function clipTimes(clip, info) {
  const compositor = require('../../engine/compositor');
  if (info?.isImage || clip.type === 'image') return [0];
  if (clip.freeze) return [compositor.sourceTime(clip, 0)];
  const dur = Math.max(0.04, Number(clip.duration) || 0);
  const n = dur < 1.5 ? 2 : FRAMES;
  const end = Math.max(0, Number(info?.duration) - 0.05);
  return Array.from({ length: n }, (_, i) => {
    const t = compositor.sourceTime(clip, dur * (0.08 + 0.84 * (n === 1 ? 0.5 : i / (n - 1))));
    return Number.isFinite(end) && end > 0 ? Math.min(end, t) : t;
  });
}

/** Pixels RGB (0–1) opacos de um clipe. */
async function clipPixels(pid, clip) {
  const { mediaService } = require('../media/media-service');
  const { storage } = require('../storage');
  const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
  const w = Number(info.width) || 1920, h = Number(info.height) || 1080;
  const W = SAMPLE_W, H = even(SAMPLE_W * h / w);
  const file = path.join(storage.projectPaths(pid).raw, path.basename(clip.mediaName));
  const frames = await sampleFrames(file, clipTimes(clip, info), W, H);
  const px = [];
  for (const f of frames) for (let i = 0; i < f.length; i += 4) if (f[i + 3] >= 200) px.push(f[i] / 255, f[i + 1] / 255, f[i + 2] / 255);
  if (px.length < 300) fail('COLOR_MATCH_EMPTY', `"${clip.label || clip.id}" não tem imagem opaca suficiente para comparar.`);
  return new Float32Array(px);
}

function subsample(px, n) {
  const count = px.length / 3;
  if (count <= n) return px;
  const out = new Float32Array(n * 3), step = count / n;
  for (let i = 0; i < n; i++) { const k = Math.floor(i * step) * 3; out[i * 3] = px[k]; out[i * 3 + 1] = px[k + 1]; out[i * 3 + 2] = px[k + 2]; }
  return out;
}

/* ---------- aparência em Lab ---------- */

const lin = u => (u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4));
const fLab = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

/** Estatísticas da aparência dos pixels (já com a correção aplicada em `color`, se houver). */
function appearance(px, color, lut) {
  const n = px.length / 3;
  const L = new Float32Array(n), out = [0, 0, 0];
  let sa = 0, sb = 0, saa = 0, sbb = 0;
  let shN = 0, shA = 0, shB = 0, hiN = 0, hiA = 0, hiB = 0;
  const graded = color && !cp.isColorIdentity(color);
  for (let i = 0; i < n; i++) {
    let r = px[i * 3], g = px[i * 3 + 1], b = px[i * 3 + 2];
    if (graded) { cp.evaluatePixel(r, g, b, color, lut, out); r = out[0]; g = out[1]; b = out[2]; }
    const R = lin(r), G = lin(g), B = lin(b);
    const x = fLab((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047);
    const y = fLab(0.2126 * R + 0.7152 * G + 0.0722 * B);
    const z = fLab((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
    const l = 116 * y - 16, a = 500 * (x - y), bb = 200 * (y - z);
    L[i] = l; sa += a; sb += bb; saa += a * a; sbb += bb * bb;
    if (l < 35) { shN++; shA += a; shB += bb; } else if (l > 65) { hiN++; hiA += a; hiB += bb; }
  }
  L.sort();
  const pct = q => L[Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))))];
  const ma = sa / n, mb = sb / n;
  return {
    L: [pct(0.05), pct(0.25), pct(0.5), pct(0.75), pct(0.95)],
    a: ma, b: mb,
    sa: Math.sqrt(Math.max(0, saa / n - ma * ma)), sb: Math.sqrt(Math.max(0, sbb / n - mb * mb)),
    sh: shN > n * 0.03 ? [shA / shN, shB / shN] : null,
    hi: hiN > n * 0.03 ? [hiA / hiN, hiB / hiN] : null
  };
}

const LW = [0.6, 1, 1.2, 1, 0.6];
/** Distância perceptual entre duas aparências (unidades de Lab, ~ΔE médio). */
function distance(s, t) {
  let d = 0;
  for (let i = 0; i < 5; i++) d += LW[i] * (s.L[i] - t.L[i]) ** 2;
  d /= 4.4;
  d += 1.5 * ((s.a - t.a) ** 2 + (s.b - t.b) ** 2);
  d += 0.8 * ((s.sa - t.sa) ** 2 + (s.sb - t.sb) ** 2);
  if (s.sh && t.sh) d += 0.4 * ((s.sh[0] - t.sh[0]) ** 2 + (s.sh[1] - t.sh[1]) ** 2);
  if (s.hi && t.hi) d += 0.4 * ((s.hi[0] - t.hi[0]) ** 2 + (s.hi[1] - t.hi[1]) ** 2);
  return Math.sqrt(d / 4.7);
}

/** Busca por padrões nos controles editáveis, partindo de `start`, até a aparência encostar no alvo. */
function fit(px, start, lut, target) {
  const x = {};
  for (const k of FIT_KEYS) x[k] = Number(start[k]) || 0;
  const colorOf = v => ({ ...start, ...v });
  const cost = v => {
    let reg = 0;
    for (const k of FIT_KEYS) reg += ((v[k] - (Number(start[k]) || 0)) / 100) ** 2;
    return distance(appearance(px, colorOf(v), lut), target) + 0.6 * reg;
  };
  let best = cost(x), step = 24, evals = 1;
  while (step >= 0.75 && evals < 700) {
    let improved = false;
    for (const k of FIT_KEYS) {
      for (const dir of [1, -1]) {
        const v = Math.max(-100, Math.min(100, x[k] + dir * step));
        if (v === x[k]) continue;
        const cand = { ...x, [k]: v };
        const c = cost(cand); evals++;
        if (c < best - 1e-4) { best = c; x[k] = v; improved = true; break; }
      }
    }
    if (!improved) step /= 2;
  }
  return { values: x, evals };
}

/* ---------- aplicação ---------- */

function visualClip(tl, c) {
  if (!c || !c.mediaName || NOT_VISUAL.has(c.type) || c.compound || /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(c.mediaName)) return false;
  const track = (tl.tracks || []).find(t => t.id === c.trackId);
  return track && track.type !== 'audio';
}

function lockedClip(tl, c) {
  return Boolean(c.locked || (tl.tracks || []).find(t => t.id === c.trackId)?.locked);
}

/**
 * Iguala a cor de clipes à de uma referência.
 * @param {object} opts referenceClipId; clipIds (alvos) ou all=true (todos os clipes visuais com mídia);
 *   strength 0–100 (padrão 100); keepLook mantém o look/LUT do próprio clipe; dryRun só mede.
 */
async function matchColor(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { lutService } = require('./lut-service');
  const tl = timelineEngine.getTimeline(pid);
  const ref = (tl.clips || []).find(c => c.id === opts.referenceClipId);
  if (!ref) fail('CLIP_NOT_FOUND', `Clipe de referência não encontrado: ${opts.referenceClipId || '(vazio)'}`, 404);
  if (!visualClip(tl, ref)) fail('COLOR_MATCH_REFERENCE', 'A referência precisa ser um clipe de vídeo ou imagem.');
  const ids = opts.all ? (tl.clips || []).filter(c => visualClip(tl, c)).map(c => c.id) : [...new Set((opts.clipIds || []).map(String))];
  const targets = ids.map(id => (tl.clips || []).find(c => c.id === id)).filter(c => c && c.id !== ref.id);
  if (!opts.all) {
    const missing = ids.filter(id => id !== ref.id && !targets.some(c => c.id === id));
    if (missing.length) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${missing[0]}`, 404);
    const bad = targets.find(c => !visualClip(tl, c));
    if (bad) fail('COLOR_MATCH_TARGET', `"${bad.label || bad.id}" não é um clipe de vídeo ou imagem.`);
  }
  const usable = targets.filter(c => !lockedClip(tl, c));
  if (!usable.length) fail('COLOR_MATCH_NOTHING', targets.length ? 'Os clipes escolhidos estão em faixas travadas.' : 'Escolha ao menos um clipe para igualar à referência.');
  if (usable.length > MAX_TARGETS) fail('COLOR_MATCH_TOO_MANY', `No máximo ${MAX_TARGETS} clipes por vez.`);
  const strength = Math.max(0, Math.min(100, Number.isFinite(+opts.strength) ? +opts.strength : 100)) / 100;
  const getLut = lutService.preloadForTimeline(pid, tl);

  const refColor = cp.normalizeColor(ref.color || {});
  const refLut = refColor.lut?.id ? getLut(refColor.lut.id) : null;
  const refPx = await clipPixels(pid, ref);
  const target = appearance(refPx, refColor, refLut);

  const results = [];
  const queue = [...usable];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try {
        const own = cp.normalizeColor(c.color || {});
        const sameMedia = c.mediaName === ref.mediaName;
        const start = opts.keepLook && !sameMedia
          ? { ...refColor, lookId: own.lookId, lut: own.lut, lift: own.lift, gammaWheel: own.gammaWheel, gain: own.gain, gamma: own.gamma, vibrance: own.vibrance, brightness: own.brightness }
          : { ...refColor };
        const lut = start.lut?.id ? getLut(start.lut.id) : null;
        const px = subsample(await clipPixels(pid, c), FIT_PIXELS);
        const before = distance(appearance(px, own, own.lut?.id ? getLut(own.lut.id) : null), target);
        let values = {}, evals = 0;
        if (sameMedia) for (const k of FIT_KEYS) values[k] = refColor[k];
        else ({ values, evals } = fit(px, start, lut, target));
        const color = { ...start };
        // força parcial: cada controle anda essa fração do valor atual do clipe até o ajustado
        for (const k of FIT_KEYS) color[k] = r1(own[k] + (values[k] - own[k]) * strength);
        const after = distance(appearance(px, color, lut), target);
        results.push({ clipId: c.id, label: c.label || c.mediaName, sameMedia, before: r2(before), after: r2(after), evals, color: cp.normalizeColor(color) });
      } catch (e) {
        results.push({ clipId: c.id, label: c.label || c.mediaName, error: { code: e.code || 'COLOR_MATCH_FAILED', message: e.message } });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  results.sort((a, b) => usable.findIndex(c => c.id === a.clipId) - usable.findIndex(c => c.id === b.clipId));

  const ok = results.filter(r => !r.error);
  const summary = {
    referenceClipId: ref.id, strength: Math.round(strength * 100), matched: ok.length,
    skippedLocked: targets.length - usable.length, failed: results.length - ok.length,
    results: results.map(({ color, ...r }) => (r.error ? r : { ...r, color: Object.fromEntries(FIT_KEYS.map(k => [k, color[k]])), lut: color.lut?.id || null, lookId: color.lookId || null }))
  };
  if (opts.dryRun || !ok.length) return { ...summary, applied: false };
  const ops = ok.map(r => ({ type: 'setColor', clipId: r.clipId, reset: true, color: r.color }));
  const label = ref.label || ref.mediaName || ref.id;
  timelineEngine.applyOperations(pid, ops, { client, expectedRevision: opts.expectedRevision, summary: ok.length === 1 ? `Cor igualada a "${label}"` : `${ok.length} clipes igualados a "${label}"` });
  return { ...summary, applied: true, revision: timelineEngine.getTimeline(pid).revision };
}

module.exports = { matchColor, appearance, distance, fit, FIT_KEYS };
