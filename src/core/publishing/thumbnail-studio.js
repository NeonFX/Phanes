'use strict';
/**
 * Miniaturas feitas no programa (thumbnail_studio).
 *
 * frames  — amostra quadros da gravação da timeline (tempo da timeline → origem), puxa cada amostra para a pausa
 *           mais próxima da fala (boca parada é mais provável entre frases) e mede nitidez (relativa à própria
 *           gravação), exposição, cor, tela gravada × câmera e rostos (BlazeFace, quando instalado). Devolve os
 *           melhores, distantes entre si, com uma folha de contato para o agente OLHAR (expressão e gesto não são
 *           medidos: quem julga é quem vê).
 * propose — compõe 2–3 candidatas 1280×720 com quadros e o kit gráfico do projeto (look da direção, marca do
 *           workspace ou o look padrão do catálogo): layouts distintos (lado a lado, quadro cheio, recorte com
 *           contorno quando há segmentação; sem ela, plano fechado com painel). O texto vem do agente ou do título.
 * adjust  — refaz UMA candidata no lugar: outro quadro (time, ou step ±1 para o quadro vizinho), outro layout, outro
 *           texto ou destaque. É o ajuste fino de quem gostou de uma candidata mas quer trocar um detalhe.
 * list / keep / remove — o diálogo Publicar mostra as candidatas e a PESSOA escolhe; escolher só preenche o
 *           rascunho. Nada sai do computador sem a aprovação da publicação.
 *
 * Arquivos em <projeto>/thumbnails/ (dentro da pasta do projeto, como a publicação exige do agente).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');
const { storage, atomicWriteJsonSync } = require('../storage');

const VERSION = 1;
const OUT_W = 1280, OUT_H = 720;
const AN_W = 480; // largura de análise
const MAX_SETS = 8;
const LAYOUTS = ['split', 'full', 'close'];
const LAYOUT_LABEL = { split: 'Lado a lado', full: 'Quadro cheio', close: 'Plano fechado', cutout: 'Recorte' };
const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'o', 'a', 'os', 'as', 'para', 'pra', 'com', 'em', 'no', 'na', 'nos', 'nas', 'um', 'uma', 'que', 'por', 'se', 'ao', 'à', 'the', 'of', 'and', 'to', 'in', 'for', 'a', 'an', 'on', 'with']);

const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const ffmpeg = () => require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
let canvasLib = null;
function cv() {
  if (!canvasLib) { canvasLib = require('@napi-rs/canvas'); require('../fonts').registerBundledFonts(canvasLib); }
  return canvasLib;
}

/* ───────────────────────── arquivos ───────────────────────── */

function dirOf(pid) { const d = path.join(storage.projectPaths(pid).base, 'thumbnails'); fs.mkdirSync(d, { recursive: true }); return d; }
const indexFile = pid => path.join(dirOf(pid), 'index.json');
function readIndex(pid) { try { const j = JSON.parse(fs.readFileSync(indexFile(pid), 'utf8')); return Array.isArray(j.sets) ? j : { version: VERSION, sets: [] }; } catch { return { version: VERSION, sets: [] }; } }
function writeIndex(pid, idx) { atomicWriteJsonSync(indexFile(pid), { version: VERSION, sets: idx.sets }); }
/** caminho do arquivo de uma candidata (id validado) */
function fileFor(pid, id) {
  if (!/^th-[a-f0-9]{10}$/.test(String(id))) fail('INVALID_ARGUMENTS', 'Candidata inválida.');
  return path.join(dirOf(pid), `${id}.jpg`);
}

/* ───────────────────────── fonte: gravação da timeline ───────────────────────── */

function mainClips(pid) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const tl = timelineEngine.getTimeline(pid);
  const videoTracks = new Set((tl.tracks || []).filter(t => t.type === 'video' || /^v\d/.test(t.id)).map(t => t.id));
  const clips = (tl.clips || []).filter(c => c.mediaName && c.mediaKind === 'video' && !c.subject && !c.freeze && c.type !== 'audio'
    && !/^(matte|creative)_/i.test(c.mediaName) && (!videoTracks.size || videoTracks.has(c.trackId)) && c.duration > 0.3)
    .sort((a, b) => a.start - b.start);
  return { tl, clips };
}
function mediaInfo(pid, name) {
  const { mediaService } = require('../media/media-service');
  const info = mediaService.lookupMediaSync(pid, name) || {};
  return { file: mediaService.resolveMediaFile(pid, name), width: info.width || 1920, height: info.height || 1080 };
}

/** pausas da fala no tempo da timeline (para puxar a amostra para um momento sem palavra) */
function pausesOf(pid, tl) {
  try {
    const ws = require('../speech/transcript-editing').words(pid, tl);
    const gaps = [];
    for (let i = 1; i < ws.length; i++) if (ws[i].start - ws[i - 1].end >= 0.12) gaps.push({ a: ws[i - 1].end, b: ws[i].start, sentence: /[.!?…]$/.test(ws[i - 1].text) });
    return { words: ws.length, gaps };
  } catch { return { words: 0, gaps: [] }; }
}

function sampleTimes(clips, n, pauses) {
  const total = clips.reduce((a, c) => a + c.duration, 0);
  const comp = require('../../engine/compositor');
  const out = [];
  for (const c of clips) {
    const k = Math.max(1, Math.round(n * c.duration / total));
    for (let i = 0; i < k; i++) {
      let t = c.start + c.duration * (i + 0.5) / k, pause = false;
      // pausa mais próxima dentro de ±1,6 s (e dentro do clipe): meio da pausa, preferindo fim de frase
      let best = null;
      for (const g of pauses.gaps) {
        const m = (g.a + g.b) / 2; if (m < c.start + 0.2 || m > c.start + c.duration - 0.2) continue;
        const d = Math.abs(m - t) - (g.sentence ? 0.5 : 0);
        if (Math.abs(m - t) <= 1.6 && (!best || d < best.d)) best = { d, m };
      }
      if (best) { t = best.m; pause = true; }
      out.push({ t: r3(t), clipId: c.id, mediaName: c.mediaName, src: r3(comp.sourceTime(c, t - c.start)), pause });
    }
  }
  return out.slice(0, 48);
}

/* ───────────────────────── quadros ───────────────────────── */

function run(args, maxBuffer = 96 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg(), args, { windowsHide: true });
    const chunks = []; let size = 0, err = '';
    p.stdout.on('data', d => { size += d.length; if (size <= maxBuffer) chunks.push(d); });
    p.stderr.on('data', d => { err = (err + d).slice(-600); });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`FFmpeg: ${err.trim().split('\n').pop() || code}`)));
  });
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
const grabRGB = (file, src, w, h) => run(['-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, src).toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
const grabJPEG = (file, src, maxW = 1920) => run(['-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, src).toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale='min(${maxW},iw)':-2:flags=lanczos`, '-q:v', '2', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1']);

/** foco sem detector: centróide da pele (YCbCr) nos 75 % de cima; sem pele, o centro */
function skinFocus(rgb, W, H) {
  const xs = [], ys = [];
  const lim = Math.round(H * 0.75);
  for (let y = 0; y < lim; y += 2) for (let x = 0; x < W; x += 2) {
    const i = 3 * (y * W + x), r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b, cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    const yy = 0.299 * r + 0.587 * g + 0.114 * b;
    if (yy > 45 && cb >= 77 && cb <= 127 && cr >= 137 && cr <= 173) { xs.push(x); ys.push(y); }
  }
  const share = xs.length / ((W / 2) * (lim / 2));
  if (share < 0.01) return { x: 0.5, y: 0.4, h: 0.3, source: 'centro' };
  xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
  const q = (a, p) => a[Math.floor((a.length - 1) * p)];
  // cabeça: parte de cima da massa de pele
  const top = q(ys, 0.05), mid = q(ys, 0.35);
  return { x: r3(q(xs, 0.5) / W), y: r3(((top + mid) / 2) / H), h: r3(clamp((mid - top) * 2.2 / H, 0.12, 0.6)), source: 'pele' };
}

async function describe(pid, samples) {
  const vi = require('../vision/visual-index');
  const infos = new Map();
  for (const s of samples) if (!infos.has(s.mediaName)) infos.set(s.mediaName, mediaInfo(pid, s.mediaName));
  const frames = await pool(samples, 4, async s => {
    const m = infos.get(s.mediaName), h = Math.round(AN_W * m.height / m.width / 2) * 2;
    let rgb = null; try { rgb = await grabRGB(m.file, s.src, AN_W, h); } catch {}
    if (!rgb || rgb.length < AN_W * h * 3) return { ...s, ok: false };
    return { ...s, ok: true, w: AN_W, h, rgb, d: vi.describeRGB(rgb, AN_W, h), skin: skinFocus(rgb, AN_W, h) };
  });
  // rostos (quando o detector existe): uma chamada por mídia, com cache por instante de origem
  let facesChecked = false, faceNote = null;
  const cacheFile = path.join(dirOf(pid), 'faces.json');
  let cache = {}; try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  let dirty = false;
  try {
    const { detectFacesInMedia } = require('../vision/visual-framing');
    for (const [name, m] of infos) {
      const list = frames.filter(f => f.ok && f.mediaName === name);
      if (!list.length) continue;
      let st = null; try { st = fs.statSync(m.file); } catch {}
      const fp = st ? `${st.size}:${Math.round(st.mtimeMs)}` : '';
      if (cache[name]?.fp !== fp) cache[name] = { fp, at: {} };
      const keyOf = f => String(Math.round(f.src * 20));
      const need = list.filter(f => !cache[name].at[keyOf(f)]);
      if (need.length) {
        const r = await detectFacesInMedia(pid, m.file, need.map(f => f.src), { width: m.width, height: m.height });
        if (!r.available) { faceNote = r.note; break; }
        need.forEach((f, i) => { cache[name].at[keyOf(f)] = r.faces[i] || []; });
        dirty = true;
      }
      facesChecked = true;
      list.forEach(f => { f.faces = [...(cache[name].at[keyOf(f)] || [])].sort((a, b) => b.w * b.h - a.w * a.h); });
    }
  } catch (e) { faceNote = `Rostos não verificados (${String(e.message || e).slice(0, 120)}).`; }
  if (dirty) { try { for (const k of Object.keys(cache)) if (!infos.has(k) && Object.keys(cache).length > 12) delete cache[k]; atomicWriteJsonSync(cacheFile, cache); } catch {} }
  return { frames: frames.filter(f => f.ok), facesChecked, faceNote };
}

function score(frames) {
  const sharp = frames.map(f => f.d.sharpness).sort((a, b) => a - b);
  const med = sharp[Math.floor(sharp.length / 2)] || 1;
  for (const f of frames) {
    const d = f.d, face = f.faces?.[0] || null;
    const sh = clamp(d.sharpness / (med * 1.15), 0, 1);
    const ex = clamp(1 - Math.abs(d.luma - 118) / 110 - d.clipHigh * 4 - d.clipLow * 2, 0, 1);
    const co = clamp(d.colorfulness / 55, 0, 1);
    let fa = null;
    if (f.faces) {
      if (!face) fa = 0;
      else {
        const inside = face.x > 0.02 && face.y > 0.02 && face.x + face.w < 0.98 && face.y + face.h < 0.98;
        fa = clamp(1 - Math.abs(face.h - 0.32) / 0.32, 0.15, 1) * (inside ? 1 : 0.4) * (f.faces.length > 2 ? 0.8 : 1);
      }
    }
    const parts = { sharpness: r3(sh), exposure: r3(ex), color: r3(co), face: fa === null ? null : r3(fa), pause: f.pause, screen: d.screen };
    f.parts = parts;
    f.score = r3(fa === null
      ? 0.42 * sh + 0.3 * ex + 0.18 * co + (f.pause ? 0.1 : 0) - 0.35 * d.screen
      : 0.28 * sh + 0.22 * ex + 0.12 * co + 0.3 * fa + (f.pause ? 0.08 : 0) - 0.35 * d.screen);
    f.focus = face ? { x: r3(face.x + face.w / 2), y: r3(face.y + face.h / 2), h: r3(face.h), source: 'rosto' } : f.skin;
  }
  return frames;
}
/** os melhores, distantes entre si; quadro muito pior que o melhor (borrado, escuro) não entra só para completar */
function pickDiverse(frames, k, gap) {
  const sorted = [...frames].sort((a, b) => b.score - a.score);
  const floor = (sorted[0]?.score || 0) * 0.62;
  const take = (minScore, minGap) => {
    const out = [];
    for (const f of sorted) { if (out.length >= k) break; if (f.score >= minScore && out.every(o => Math.abs(o.t - f.t) >= minGap)) out.push(f); }
    return out;
  };
  let out = take(floor, gap);
  if (out.length < Math.min(2, k)) out = take(floor, gap / 3);
  if (out.length < Math.min(2, k)) out = take(-Infinity, gap / 3);
  return out.sort((a, b) => a.t - b.t);
}

async function contactSheet(frames, file) {
  const { createCanvas } = cv();
  const cols = Math.min(4, frames.length), rows = Math.ceil(frames.length / cols), cw = 360, ch = Math.round(cw * frames[0].h / frames[0].w), pad = 6;
  const c = createCanvas(cols * cw + (cols + 1) * pad, rows * ch + (rows + 1) * pad), g = c.getContext('2d');
  g.fillStyle = '#141414'; g.fillRect(0, 0, c.width, c.height);
  const tmp = createCanvas(frames[0].w, frames[0].h), tg = tmp.getContext('2d');
  frames.forEach((f, i) => {
    if (f.w !== tmp.width || f.h !== tmp.height) { tmp.width = f.w; tmp.height = f.h; }
    const img = tg.createImageData(f.w, f.h);
    for (let p = 0, q = 0; p < f.w * f.h; p++) { img.data[q++] = f.rgb[3 * p]; img.data[q++] = f.rgb[3 * p + 1]; img.data[q++] = f.rgb[3 * p + 2]; img.data[q++] = 255; }
    tg.putImageData(img, 0, 0);
    const ox = pad + (i % cols) * (cw + pad), oy = pad + Math.floor(i / cols) * (ch + pad);
    g.drawImage(tmp, ox, oy, cw, ch);
    g.strokeStyle = '#ff9a2e'; g.lineWidth = 2; g.setLineDash([5, 3]);
    const fx = f.focus; g.strokeRect(ox + (fx.x - fx.h * 0.4 * ch / cw) * cw, oy + (fx.y - fx.h / 2) * ch, fx.h * 0.8 * ch, fx.h * ch); g.setLineDash([]);
    const label = `#${i + 1}  ${f.t.toFixed(1)} s  ${Math.round(f.score * 100)}`;
    g.font = '700 14px Inter'; const tw = g.measureText(label).width;
    g.fillStyle = 'rgba(0,0,0,.72)'; g.fillRect(ox + 4, oy + 4, tw + 10, 21); g.fillStyle = '#fff'; g.fillText(label, ox + 9, oy + 19);
  });
  fs.writeFileSync(file, await c.encode('jpeg', 82));
  return file;
}

/* ───────────────────────── kit gráfico ───────────────────────── */

const BUNDLED = ['Inter', 'EB Garamond', 'JetBrains Mono'];
const fontOf = f => { const name = String(f || '').split(',')[0].replace(/["']/g, '').trim(); return BUNDLED.find(b => b.toLowerCase() === name.toLowerCase()) || 'Inter'; };
const hexOk = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
function kit(pid) {
  const sp = require('../direction/style-profiles');
  let look = null; try { look = sp.resolveLook(null, pid); } catch {}
  if (look) return { source: `look:${look.id}`, name: look.name || look.id, display: fontOf(look.display), ink: look.ink, accent: look.accent, accent2: look.accent2, bg: look.bg, panel: look.panel || look.bg, radius: look.radius ?? 12 };
  let ws = null; try { const p = storage.getProject(pid); ws = (storage.listWorkspaces() || []).find(w => w.id === p?.workspaceId) || null; } catch {}
  const base = sp.LOOKS.kinetic;
  if (ws?.brand && hexOk(ws.brand.primaryColor)) {
    const b = ws.brand;
    return { source: 'workspace', name: ws.name, display: fontOf(b.fontFamily), ink: base.ink, accent: b.primaryColor, accent2: hexOk(b.secondaryColor) ? b.secondaryColor : base.accent2, bg: hexOk(b.backgroundColor) ? b.backgroundColor : base.bg, panel: hexOk(b.backgroundColor) ? b.backgroundColor : base.panel, radius: base.radius };
  }
  return { source: 'look:kinetic', name: base.name, display: fontOf(base.display), ink: base.ink, accent: base.accent, accent2: base.accent2, bg: base.bg, panel: base.panel, radius: base.radius };
}
const rgbOf = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const lum = hex => { const [r, g, b] = rgbOf(hex).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const rgba = (hex, a) => { const [r, g, b] = rgbOf(hex); return `rgba(${r},${g},${b},${a})`; };

/* ───────────────────────── texto ───────────────────────── */

/** frase curta para a miniatura a partir de um título (o agente deve preferir escrever a própria) */
function hookFrom(title) {
  let t = String(title || '').replace(/[#@]\S+/g, '').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').replace(/\s+/g, ' ').trim();
  const first = t.split(/\s[|–—-]\s|[:?!.]\s?/).map(s => s.trim()).find(s => s.length >= 3) || t;
  let words = first.split(' ').filter(Boolean);
  if (words.length > 5) { words = words.slice(0, 5); while (words.length > 2 && STOP.has(words[words.length - 1].toLowerCase())) words.pop(); }
  return words.join(' ').slice(0, 48);
}
function wrap(g, words, maxW) {
  const lines = []; let line = [];
  for (const w of words) {
    const test = [...line, w].join(' ');
    if (line.length && g.measureText(test).width > maxW) { lines.push(line); line = [w]; } else line.push(w);
  }
  if (line.length) lines.push(line);
  return lines;
}
function fitText(g, text, { family, weight, boxW, boxH, maxLines, maxSize, minSize = 34, lh = 1.0 }) {
  const words = text.split(/\s+/).filter(Boolean);
  for (let size = maxSize; size >= minSize; size -= 3) {
    g.font = `${weight} ${size}px "${family}"`;
    const lines = wrap(g, words, boxW);
    const widest = Math.max(...lines.map(l => g.measureText(l.join(' ')).width));
    if (lines.length <= maxLines && lines.length * size * lh <= boxH && widest <= boxW) return { size, lines };
  }
  g.font = `${weight} ${minSize}px "${family}"`;
  return { size: minSize, lines: wrap(g, words, boxW).slice(0, maxLines) };
}
const isHi = (w, hi) => { const n = w.toLowerCase().replace(/[^\p{L}\p{N}%$+]/gu, ''); return hi.has(n) || /\d/.test(n); };
/** desenha as linhas; palavras destacadas em cor de destaque (ou com faixa) */
function drawLines(g, fit, { x, y, align = 'left', family, weight, ink, accent, hi, stroke = null, band = null, lh = 1.0, shadow = true }) {
  g.font = `${weight} ${fit.size}px "${family}"`; g.textBaseline = 'alphabetic';
  const sp = g.measureText(' ').width;
  fit.lines.forEach((line, li) => {
    const widths = line.map(w => g.measureText(w).width), total = widths.reduce((a, b) => a + b, 0) + sp * (line.length - 1);
    let cx = align === 'right' ? x - total : x;
    const by = y + (li + 1) * fit.size * lh - fit.size * 0.18;
    line.forEach((w, wi) => {
      const on = isHi(w, hi);
      if (on && band) { g.fillStyle = band; const pd = fit.size * 0.08; g.fillRect(cx - pd, by - fit.size * 0.8, widths[wi] + pd * 2, fit.size * 0.98); }
      if (stroke) { g.lineJoin = 'round'; g.lineWidth = Math.max(4, fit.size * 0.13); g.strokeStyle = stroke; g.strokeText(w, cx, by); }
      if (shadow && !stroke) { g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = fit.size * 0.18; g.shadowOffsetY = fit.size * 0.04; }
      g.fillStyle = on ? (band ? (contrast(ink, band) >= 3 ? ink : '#111111') : accent) : ink;
      g.fillText(w, cx, by);
      g.shadowColor = 'transparent'; g.shadowBlur = 0; g.shadowOffsetY = 0;
      cx += widths[wi] + sp;
    });
  });
  return fit.lines.length * fit.size * lh;
}

/* ───────────────────────── recorte (quando há segmentação) ───────────────────────── */

async function cutoutMask(pid, s, info) {
  const depth = require('../vision/presenter-depth-service'), vision = require('../vision/vision-models');
  const av = depth.presenterDepthService.availability();
  const model = vision.modelPath('person-multiclass') ? 'person-multiclass' : vision.modelPath('person-fast') ? 'person-fast' : null;
  if (!av.browser || !av.runtime?.available || !model) return null;
  const fps = 30, a = Math.max(0, Math.floor(s.src * fps) / fps), matteName = `thumbmatte_${crypto.randomBytes(4).toString('hex')}.webm`;
  const { out, dir } = await depth.presenterDepthService.runWorker({
    delegate: 'CPU', projectId: pid, task: 'segment', browserPath: depth.browserPath(), ffmpegPath: ffmpeg(), runtimeDir: vision.runtimeDir(),
    models: { seg: vision.modelPath(model), hands: null }, hands: false, handStride: 1, modelId: model, source: info.file, sourceSize: { width: info.width, height: info.height },
    start: a, end: a + 2 / fps, fps: String(fps), fpsArg: String(fps), fpsValue: fps, analysisSide: 512, matteMaxSide: 1280, temporalRadius: 0, matteName, timeoutSeconds: 120
  }, 'thumbnail cutout');
  try {
    const mw = out.matte.width, mh = out.matte.height;
    const alpha = await run(['-hide_banner', '-loglevel', 'error', '-c:v', 'libvpx-vp9', '-i', path.join(dir, matteName), '-frames:v', '1', '-vf', 'alphaextract,format=gray', '-f', 'rawvideo', 'pipe:1']);
    if (alpha.length < mw * mh) return null;
    let on = 0; for (let i = 0; i < mw * mh; i += 7) if (alpha[i] > 127) on++;
    if (on / (mw * mh / 7) < 0.03) return null;
    return { w: mw, h: mh, alpha };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

/* ───────────────────────── composição ───────────────────────── */

/** recorte do quadro: o sujeito ocupa `subjH` da altura e fica em (tx, ty) da saída */
function cropFor(img, focus, { subjH, tx, ty, maxZoom = 2.4 }) {
  const base = Math.max(OUT_W / img.width, OUT_H / img.height);
  const want = focus.h > 0 ? subjH * OUT_H / (focus.h * img.height) : base;
  const s = clamp(want, base, base * maxZoom);
  const cw = OUT_W / s, ch = OUT_H / s;
  const sx = clamp(focus.x * img.width - tx * cw, 0, img.width - cw), sy = clamp(focus.y * img.height - ty * ch, 0, img.height - ch);
  return { sx, sy, cw, ch, s };
}
function grade(g) { try { g.filter = 'contrast(1.08) saturate(1.16) brightness(1.03)'; } catch {} }
function ungrade(g) { try { g.filter = 'none'; } catch {} }

async function compose({ jpeg, focus, layout, text, highlight, k, side, mask }) {
  const { createCanvas, loadImage } = cv();
  const img = await loadImage(jpeg);
  const c = createCanvas(OUT_W, OUT_H), g = c.getContext('2d');
  const family = k.display, weight = family === 'Inter' ? 900 : 700, upper = family === 'Inter';
  const words = upper ? text.toUpperCase() : text;
  const hi = new Set(String(highlight || '').toLowerCase().split(/\s+/).map(w => w.replace(/[^\p{L}\p{N}%$+]/gu, '')).filter(Boolean));
  if (!hi.size) { // sem destaque pedido: a palavra mais longa que não é conectivo
    const cand = text.split(/\s+/).map(w => w.toLowerCase().replace(/[^\p{L}\p{N}%$+]/gu, '')).filter(w => w && !STOP.has(w)).sort((a, b) => b.length - a.length)[0];
    if (cand && !/\d/.test(text)) hi.add(cand);
  }
  const ink = contrast(k.ink, k.bg) >= 4.5 ? k.ink : (lum(k.bg) > 0.4 ? '#111111' : '#FFFFFF');
  const accent = contrast(k.accent, k.bg) >= 2.2 ? k.accent : k.accent2;
  // lado do texto: oposto ao sujeito (ou o pedido)
  const subjLeft = focus.x < 0.5;
  const textRight = side ? side === 'right' : subjLeft;

  if (layout === 'split') {
    const cr = cropFor(img, focus, { subjH: 0.44, tx: textRight ? 0.3 : 0.7, ty: 0.42 });
    grade(g); g.drawImage(img, cr.sx, cr.sy, cr.cw, cr.ch, 0, 0, OUT_W, OUT_H); ungrade(g);
    const gr = textRight ? g.createLinearGradient(OUT_W, 0, 0, 0) : g.createLinearGradient(0, 0, OUT_W, 0);
    gr.addColorStop(0, rgba(k.bg, 0.94)); gr.addColorStop(0.42, rgba(k.bg, 0.82)); gr.addColorStop(0.64, rgba(k.bg, 0)); gr.addColorStop(1, rgba(k.bg, 0));
    g.fillStyle = gr; g.fillRect(0, 0, OUT_W, OUT_H);
    const boxW = OUT_W * 0.46, x = textRight ? OUT_W * 0.95 : OUT_W * 0.055;
    const fit = fitText(g, words, { family, weight, boxW, boxH: OUT_H * 0.7, maxLines: 4, maxSize: 168 });
    const hgt = fit.lines.length * fit.size, y0 = (OUT_H - hgt) / 2;
    g.fillStyle = accent; g.fillRect(textRight ? x - 96 : x, y0 - 30 - fit.size * 0.06, 96, 12);
    drawLines(g, fit, { x, y: y0, align: textRight ? 'right' : 'left', family, weight, ink, accent, hi });
  } else if (layout === 'full') {
    const cr = cropFor(img, focus, { subjH: 0.34, tx: textRight ? 0.36 : 0.64, ty: 0.36 });
    grade(g); g.drawImage(img, cr.sx, cr.sy, cr.cw, cr.ch, 0, 0, OUT_W, OUT_H); ungrade(g);
    const vg = g.createRadialGradient(OUT_W / 2, OUT_H * 0.42, OUT_H * 0.35, OUT_W / 2, OUT_H / 2, OUT_W * 0.75);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,.5)'); g.fillStyle = vg; g.fillRect(0, 0, OUT_W, OUT_H);
    const bt = g.createLinearGradient(0, OUT_H * 0.45, 0, OUT_H); bt.addColorStop(0, rgba(k.bg, 0)); bt.addColorStop(1, rgba(k.bg, 0.88));
    g.fillStyle = bt; g.fillRect(0, 0, OUT_W, OUT_H);
    const boxW = OUT_W * 0.84, x = textRight ? OUT_W * 0.95 : OUT_W * 0.05;
    const fit = fitText(g, words, { family, weight, boxW, boxH: OUT_H * 0.42, maxLines: 2, maxSize: 150 });
    const hgt = fit.lines.length * fit.size, y0 = OUT_H * 0.92 - hgt;
    drawLines(g, fit, { x, y: y0, align: textRight ? 'right' : 'left', family, weight, ink, accent, hi, stroke: rgba(k.bg, 0.92) });
    g.fillStyle = accent; g.fillRect(0, OUT_H - 14, OUT_W, 14);
  } else { // close (com recorte quando há máscara)
    const panelW = OUT_W * 0.47;
    if (mask) {
      // fundo: kit + brilho de destaque atrás do sujeito + o próprio quadro bem escuro e desfocado
      g.fillStyle = k.bg; g.fillRect(0, 0, OUT_W, OUT_H);
      const cr = cropFor(img, focus, { subjH: 0.5, tx: textRight ? 0.3 : 0.7, ty: 0.4 });
      try { g.filter = 'blur(18px) brightness(.45) saturate(1.2)'; } catch {}
      g.drawImage(img, cr.sx, cr.sy, cr.cw, cr.ch, -20, -20, OUT_W + 40, OUT_H + 40); ungrade(g);
      const gx = (textRight ? 0.3 : 0.7) * OUT_W, glow = g.createRadialGradient(gx, OUT_H * 0.45, 10, gx, OUT_H * 0.45, OUT_H * 0.75);
      glow.addColorStop(0, rgba(accent, 0.55)); glow.addColorStop(1, rgba(accent, 0)); g.fillStyle = glow; g.fillRect(0, 0, OUT_W, OUT_H);
      // pessoa recortada com contorno
      const person = createCanvas(OUT_W, OUT_H), pg = person.getContext('2d');
      grade(pg); pg.drawImage(img, cr.sx, cr.sy, cr.cw, cr.ch, 0, 0, OUT_W, OUT_H); ungrade(pg);
      const m = createCanvas(mask.w, mask.h), mg = m.getContext('2d'), md = mg.createImageData(mask.w, mask.h);
      for (let i = 0; i < mask.w * mask.h; i++) { md.data[4 * i] = md.data[4 * i + 1] = md.data[4 * i + 2] = 255; md.data[4 * i + 3] = mask.alpha[i]; }
      mg.putImageData(md, 0, 0);
      const kx = mask.w / img.width, ky = mask.h / img.height;
      const mOut = createCanvas(OUT_W, OUT_H), mo = mOut.getContext('2d');
      mo.drawImage(m, cr.sx * kx, cr.sy * ky, cr.cw * kx, cr.ch * ky, 0, 0, OUT_W, OUT_H);
      pg.globalCompositeOperation = 'destination-in'; pg.drawImage(mOut, 0, 0); pg.globalCompositeOperation = 'source-over';
      const ring = createCanvas(OUT_W, OUT_H), rg = ring.getContext('2d');
      for (let a = 0; a < 16; a++) { const an = a / 16 * Math.PI * 2; rg.drawImage(mOut, Math.cos(an) * 9, Math.sin(an) * 9); }
      rg.globalCompositeOperation = 'source-in'; rg.fillStyle = '#FFFFFF'; rg.fillRect(0, 0, OUT_W, OUT_H);
      g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 40; g.drawImage(ring, 0, 0); g.shadowBlur = 0; g.shadowColor = 'transparent';
      g.drawImage(person, 0, 0);
      const boxW = OUT_W * 0.44, x = textRight ? OUT_W * 0.95 : OUT_W * 0.055;
      const fit = fitText(g, words, { family, weight, boxW, boxH: OUT_H * 0.72, maxLines: 4, maxSize: 170 });
      const hgt = fit.lines.length * fit.size, y0 = (OUT_H - hgt) / 2;
      drawLines(g, fit, { x, y: y0, align: textRight ? 'right' : 'left', family, weight, ink, accent, hi, stroke: rgba(k.bg, 0.9) });
    } else {
      // plano fechado ao lado de um painel sólido do kit
      const cr = cropFor(img, focus, { subjH: 0.62, tx: textRight ? 0.27 : 0.73, ty: 0.42, maxZoom: 2.8 });
      grade(g); g.drawImage(img, cr.sx, cr.sy, cr.cw, cr.ch, 0, 0, OUT_W, OUT_H); ungrade(g);
      const px = textRight ? OUT_W - panelW : 0;
      g.fillStyle = k.panel && contrast(k.panel, ink) >= 4.5 ? k.panel : k.bg; g.fillRect(px, 0, panelW, OUT_H);
      g.fillStyle = accent; g.fillRect(textRight ? px : px + panelW - 12, 0, 12, OUT_H);
      const boxW = panelW - OUT_W * 0.1, x = textRight ? OUT_W * 0.95 : OUT_W * 0.05;
      const fit = fitText(g, words, { family, weight, boxW, boxH: OUT_H * 0.74, maxLines: 4, maxSize: 160 });
      const hgt = fit.lines.length * fit.size, y0 = (OUT_H - hgt) / 2;
      drawLines(g, fit, { x, y: y0, align: textRight ? 'right' : 'left', family, weight, ink, accent, hi, band: accent, shadow: false });
    }
  }
  let buf = await c.encode('jpeg', 90);
  if (buf.length > 1.9 * 1024 * 1024) buf = await c.encode('jpeg', 80); // limite de 2 MB do YouTube
  return buf;
}

/* ───────────────────────── API ───────────────────────── */

async function frames(pid, args = {}) {
  await require('../media/media-service').mediaService.ensureGeometry(pid); // itens antigos: celular em pé com as dimensões de exibição
  const { tl, clips } = mainClips(pid);
  if (!clips.length) fail('NO_VIDEO', 'A timeline não tem gravação de vídeo para tirar quadros.');
  const pauses = pausesOf(pid, tl);
  const n = clamp(Math.round(+args.samples || 24), 6, 48);
  const desc = await describe(pid, sampleTimes(clips, n, pauses));
  if (!desc.frames.length) fail('FRAMES_FAILED', 'Não consegui ler quadros da gravação.');
  score(desc.frames);
  const total = clips.reduce((a, c) => a + c.duration, 0);
  const top = pickDiverse(desc.frames, clamp(Math.round(+args.count || 8), 2, 12), Math.max(2.5, total / 14));
  const out = top.map((f, i) => ({ index: i + 1, time: f.t, mediaName: f.mediaName, sourceTime: f.src, score: f.score, parts: f.parts, focus: f.focus, faces: f.faces ? f.faces.slice(0, 3) : undefined }));
  const res = {
    frames: out, sampled: desc.frames.length, facesChecked: desc.facesChecked, pausesUsed: pauses.gaps.length > 0,
    note: [desc.facesChecked ? null : (desc.faceNote || 'Rostos não verificados.') + ' O foco veio da pele ou do centro: confira na folha e passe focus em propose se precisar.',
      'Expressão, olhar e gesto NÃO são medidos: olhe a folha e escolha os tempos (propose candidates[].time).'].filter(Boolean).join(' ')
  };
  if (args.evidence !== false && top.length) {
    const sheet = await contactSheet(top, path.join(os.tmpdir(), `cs-thumb-sheet-${crypto.randomBytes(4).toString('hex')}.jpg`));
    const data = fs.readFileSync(sheet).toString('base64'); try { fs.unlinkSync(sheet); } catch {}
    res._images = [{ data, mimeType: 'image/jpeg' }];
  }
  res._frames = desc.frames; // uso interno (propose)
  return res;
}

function titleFor(pid, args) {
  if (args.publicationId) { try { const p = require('./publishing').getPublication(String(args.publicationId)); const t = p?.metadata?.title || p?.title; if (t) return t; } catch {} }
  try { return storage.getProject(pid)?.title || ''; } catch { return ''; }
}

async function propose(pid, args = {}, who = {}) {
  const k = kit(pid);
  const wanted = Array.isArray(args.candidates) ? args.candidates.slice(0, 3) : [];
  const count = clamp(Math.round(+args.count || wanted.length || 3), 1, 3);
  const baseText = String(args.text || '').trim() || hookFrom(titleFor(pid, args));
  if (!baseText) fail('INVALID_ARGUMENTS', 'Falta o texto da miniatura (text) e o projeto não tem título para sugerir um.');
  await require('../media/media-service').mediaService.ensureGeometry(pid);
  const { tl, clips } = mainClips(pid);
  if (!clips.length) fail('NO_VIDEO', 'A timeline não tem gravação de vídeo para tirar quadros.');
  const comp = require('../../engine/compositor');

  // quadros: os pedidos pelo agente (tempo da timeline) ou os melhores medidos
  let picks = [];
  if (wanted.some(c => Number.isFinite(+c.time))) {
    const samples = wanted.map(c => {
      const t = +c.time, clip = clips.find(x => t >= x.start && t < x.start + x.duration) || clips.reduce((a, b) => Math.abs(b.start - t) < Math.abs(a.start - t) ? b : a);
      const tt = clamp(t, clip.start, clip.start + clip.duration - 0.05);
      return { t: r3(tt), clipId: clip.id, mediaName: clip.mediaName, src: r3(comp.sourceTime(clip, tt - clip.start)), pause: false };
    });
    const desc = await describe(pid, samples);
    score(desc.frames); picks = desc.frames;
  } else {
    const f = await frames(pid, { count: Math.max(count, 3), evidence: false });
    const total = clips.reduce((a, c) => a + c.duration, 0);
    picks = pickDiverse(f._frames, count, Math.max(2.5, total / 14));
  }
  if (!picks.length) fail('FRAMES_FAILED', 'Não consegui ler quadros da gravação.');

  const setId = `ts-${crypto.randomBytes(5).toString('hex')}`, created = [];
  const dir = dirOf(pid);
  const used = new Set();
  for (let i = 0; i < count; i++) {
    const spec = wanted[i] || {};
    const f = picks[i % picks.length];
    let layout = LAYOUTS.includes(spec.layout) ? spec.layout : LAYOUTS.find(l => !used.has(l)) || LAYOUTS[i % 3];
    used.add(layout);
    const info = mediaInfo(pid, f.mediaName);
    const jpeg = await grabJPEG(info.file, f.src);
    const focus = spec.focus && Number.isFinite(+spec.focus.x) && Number.isFinite(+spec.focus.y)
      ? { x: clamp(+spec.focus.x, 0, 1), y: clamp(+spec.focus.y, 0, 1), h: clamp(+spec.focus.h || f.focus.h || 0.3, 0.08, 0.9), source: 'agente' } : f.focus;
    let mask = null;
    if (layout === 'close') { try { mask = await cutoutMask(pid, f, info); } catch { mask = null; } }
    const text = String(spec.text || baseText).trim().slice(0, 60);
    const buf = await compose({ jpeg, focus, layout, text, highlight: spec.highlight ?? args.highlight, k, side: spec.side, mask });
    const id = `th-${crypto.randomBytes(5).toString('hex')}`;
    fs.writeFileSync(path.join(dir, `${id}.jpg`), buf);
    created.push({ id, layout: mask ? 'cutout' : layout, layoutLabel: LAYOUT_LABEL[mask ? 'cutout' : layout], time: f.t, mediaName: f.mediaName, sourceTime: f.src, text, highlight: spec.highlight ?? args.highlight ?? null, score: f.score, focus: { x: focus.x, y: focus.y, source: focus.source }, bytes: buf.length });
  }
  const idx = readIndex(pid);
  idx.sets.unshift({ id: setId, createdAt: new Date().toISOString(), by: who.client || 'mcp-client', text: baseText, kit: k.source, candidates: created });
  prune(pid, idx);
  writeIndex(pid, idx);
  const res = {
    setId, text: baseText, kit: { source: k.source, name: k.name, font: k.display, accent: k.accent, bg: k.bg },
    candidates: created.map(c => ({ ...c, file: path.join(dir, `${c.id}.jpg`) })),
    note: 'Candidatas prontas: a pessoa escolhe no diálogo Publicar (Miniatura). Para usar uma no rascunho pelo MCP, passe o file em publishing thumbnailPath; nada é enviado sem aprovação.'
  };
  if (args.evidence !== false) {
    const { createCanvas, loadImage } = cv();
    res._images = [];
    for (const c of created) {
      const im = await loadImage(fs.readFileSync(path.join(dir, `${c.id}.jpg`)));
      const s = createCanvas(640, 360); s.getContext('2d').drawImage(im, 0, 0, 640, 360);
      res._images.push({ data: (await s.encode('jpeg', 82)).toString('base64'), mimeType: 'image/jpeg' });
    }
  }
  return res;
}

/** Refaz uma candidata no lugar (mesmo conjunto, mesma posição): quadro, layout, texto ou destaque. */
async function adjust(pid, args = {}) {
  const idx = readIndex(pid), hit = findCandidate(idx, String(args.candidateId || ''));
  if (!hit) fail('NOT_FOUND', 'Candidata não encontrada.', 404);
  await require('../media/media-service').mediaService.ensureGeometry(pid);
  const { clips } = mainClips(pid);
  if (!clips.length) fail('NO_VIDEO', 'A timeline não tem gravação de vídeo para tirar quadros.');
  const comp = require('../../engine/compositor'), old = hit.c;
  const first = Math.min(...clips.map(c => c.start)), last = Math.max(...clips.map(c => c.start + c.duration));
  // step: o quadro vizinho, a um passo que cobre a gravação em ~16 saltos (no mínimo meio segundo)
  const hop = Math.max(0.5, (last - first) / 16);
  const want = Number.isFinite(+args.time) ? +args.time : old.time + Math.sign(+args.step || 0) * hop;
  const t = clamp(want, first, last - 0.05);
  const clip = clips.find(x => t >= x.start && t < x.start + x.duration) || clips.reduce((a, b) => Math.abs(b.start - t) < Math.abs(a.start - t) ? b : a);
  const tt = clamp(t, clip.start, clip.start + clip.duration - 0.05);
  const desc = await describe(pid, [{ t: r3(tt), clipId: clip.id, mediaName: clip.mediaName, src: r3(comp.sourceTime(clip, tt - clip.start)), pause: false }]);
  score(desc.frames);
  const f = desc.frames[0];
  if (!f) fail('FRAMES_FAILED', 'Não consegui ler esse quadro da gravação.');
  const layout = LAYOUTS.includes(args.layout) ? args.layout : old.layout === 'cutout' ? 'close' : old.layout;
  const info = mediaInfo(pid, f.mediaName);
  const jpeg = await grabJPEG(info.file, f.src);
  let mask = null;
  if (layout === 'close') { try { mask = await cutoutMask(pid, f, info); } catch { mask = null; } }
  const text = String(args.text ?? old.text ?? hit.s.text ?? '').trim().slice(0, 60);
  if (!text) fail('INVALID_ARGUMENTS', 'Falta o texto da miniatura (text).');
  const highlight = args.highlight !== undefined ? args.highlight : old.highlight;
  const k = kit(pid);
  const buf = await compose({ jpeg, focus: f.focus, layout, text, highlight, k, side: args.side, mask });
  const id = `th-${crypto.randomBytes(5).toString('hex')}`, dir = dirOf(pid);
  fs.writeFileSync(path.join(dir, `${id}.jpg`), buf);
  const shown = mask ? 'cutout' : layout;
  const next = { id, layout: shown, layoutLabel: LAYOUT_LABEL[shown], time: f.t, mediaName: f.mediaName, sourceTime: f.src, text, highlight: highlight ?? null, score: f.score, focus: { x: f.focus.x, y: f.focus.y, source: f.focus.source }, bytes: buf.length };
  hit.s.candidates[hit.s.candidates.indexOf(old)] = next;
  writeIndex(pid, idx);
  try { fs.unlinkSync(path.join(dir, `${old.id}.jpg`)); } catch {}
  return { ok: true, replaced: old.id, moved: Math.abs(f.t - old.time) > 0.01, candidate: { ...next, file: path.join(dir, `${id}.jpg`) } };
}

/** conjuntos além dos MAX_SETS mais recentes saem; de um conjunto antigo fica só a candidata escolhida (kept) */
function prune(pid, idx) {
  const out = [];
  idx.sets.forEach((s, i) => {
    if (i < MAX_SETS) { out.push(s); return; }
    const kept = s.candidates.filter(c => c.kept);
    for (const c of s.candidates) if (!c.kept) { try { fs.unlinkSync(path.join(dirOf(pid), `${c.id}.jpg`)); } catch {} }
    if (kept.length) out.push({ ...s, candidates: kept });
  });
  idx.sets = out;
}

function list(pid, { limit = 4, title = null } = {}) {
  const idx = readIndex(pid), dir = dirOf(pid);
  const sets = idx.sets.map(s => ({ ...s, candidates: s.candidates.filter(c => fs.existsSync(path.join(dir, `${c.id}.jpg`))).map(c => ({ ...c, file: path.join(dir, `${c.id}.jpg`) })) })).filter(s => s.candidates.length).slice(0, clamp(+limit || 4, 1, MAX_SETS));
  let suggestion = ''; try { suggestion = hookFrom(String(title || '').trim() || titleFor(pid, {})); } catch {}
  return { sets, kit: (() => { const k = kit(pid); return { source: k.source, name: k.name, font: k.display, accent: k.accent, bg: k.bg }; })(), suggestion };
}
function findCandidate(idx, id) { for (const s of idx.sets) { const c = s.candidates.find(x => x.id === id); if (c) return { s, c }; } return null; }
function keep(pid, { candidateId }) {
  const idx = readIndex(pid), hit = findCandidate(idx, String(candidateId || ''));
  if (!hit) fail('NOT_FOUND', 'Candidata não encontrada.', 404);
  hit.c.kept = true; writeIndex(pid, idx);
  return { ok: true, id: hit.c.id, file: fileFor(pid, hit.c.id) };
}
function remove(pid, { candidateId }) {
  const idx = readIndex(pid), hit = findCandidate(idx, String(candidateId || ''));
  if (!hit) fail('NOT_FOUND', 'Candidata não encontrada.', 404);
  hit.s.candidates = hit.s.candidates.filter(c => c.id !== hit.c.id);
  idx.sets = idx.sets.filter(s => s.candidates.length);
  try { fs.unlinkSync(fileFor(pid, hit.c.id)); } catch {}
  writeIndex(pid, idx);
  return { ok: true, removed: hit.c.id };
}

module.exports = { frames, propose, adjust, list, keep, remove, fileFor, kit, hookFrom, skinFocus, LAYOUTS, VERSION };
