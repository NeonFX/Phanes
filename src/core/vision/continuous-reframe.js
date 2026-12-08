'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { spawnOffThread } = require('../lib/off-thread-spawn');
const { storage, uid, atomicWriteJsonSync } = require('../storage');
const { timelineEngine, resolveDimensions } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const compositor = require('../../engine/compositor');
const { analyzeRGB } = require('./visual-framing');
const { faceSamples, nearestSample } = require('../production/vertical-cuts');
const { getToolCapabilities } = require('../../integrations/tool-locator');

const PROPS = ['x', 'y', 'scale'];
const clamp = (n, a = 0, b = 1) => Math.min(b, Math.max(a, n));
const fail = (code, message, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };
const rectOf = box => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
  box[0] >= 0 && box[1] >= 0 && box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.001 && box[1] + box[3] <= 1.001
  ? { x: box[0], y: box[1], w: box[2], h: box[3] } : null;
const center = f => [f.x + f.w / 2, f.y + f.h / 2];
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const between = (a, b, f) => a + (b - a) * f;
const key = (t, v, e = 'linear') => ({ t, v, e });

async function visualSamples(file, size, start, end, fps, needsText) {
  const factor = 240 / Math.max(size.width, size.height);
  const width = Math.max(20, Math.round(size.width * factor / 2) * 2);
  const height = Math.max(20, Math.round(size.height * factor / 2) * 2);
  const { ffmpeg } = getToolCapabilities();
  // fora da thread principal: no Windows criar o processo do FFmpeg trava a thread que chama por ~850 ms, e a
  // montagem de cortes chama isto uma vez por trecho (44 trechos = ~40 s de servidor parado)
  const child = spawnOffThread(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-ss', String(start), '-i', file,
    '-t', String(Math.max(1 / fps, end - start)), '-an', '-vf', `fps=${fps}:start_time=0,scale=${width}:${height}:flags=area,format=rgb24`,
    '-f', 'rawvideo', 'pipe:1'], { signal: AbortSignal.timeout(90000) });
  const done = once(child, 'close');
  done.catch(() => {});
  let stderr = '', offset = 0, previous;
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-600); });
  const buffer = Buffer.alloc(width * height * 3);
  const result = [];
  // vários quadros podem chegar num pedaço só e a análise de texto custa alguns ms por quadro: cede a vez a cada
  // ~20 ms para o servidor responder no meio, sem mudar a ordem nem o cálculo
  let slice = performance.now();
  // Decode sequentially and keep just two small frames for change detection.
  for await (const chunk of child.stdout) {
    for (let p = 0; p < chunk.length;) {
      const n = Math.min(buffer.length - offset, chunk.length - p);
      chunk.copy(buffer, offset, p, p + n); offset += n; p += n;
      if (offset !== buffer.length) continue;
      const motion = Array.from({ length: 24 }, () => ({ sum: 0, count: 0 }));
      let delta = 0, count = 0;
      if (previous) for (let y = 1; y < height; y += 3) for (let x = 1; x < width; x += 3) {
        const i = (y * width + x) * 3;
        const change = (Math.abs(buffer[i] - previous[i]) + Math.abs(buffer[i + 1] - previous[i + 1]) +
          Math.abs(buffer[i + 2] - previous[i + 2])) / 3;
        delta += change; count++;
        const block = motion[Math.floor(y * 4 / height) * 6 + Math.floor(x * 6 / width)];
        block.sum += Math.max(0, change - 20); block.count++;
      }
      const cut = count > 0 && delta / count > 42;
      const strongest = motion.reduce((best, m, i) => m.sum / (m.count || 1) > best.score ? { i, score: m.sum / m.count } : best, { i: -1, score: 0 });
      const focus = !cut && strongest.score > 12 ? { x: (strongest.i % 6) / 6, y: Math.floor(strongest.i / 6) / 4, w: 1 / 6, h: 1 / 4 } : null;
      const analysis = needsText ? analyzeRGB(buffer, width, height) : null;
      result.push({ t: start + result.length / fps, cut, focus, text: analysis?.text.slice(0, 10).map(rectOf).filter(Boolean) || [] });
      previous ||= Buffer.alloc(buffer.length); buffer.copy(previous); offset = 0;
      if (performance.now() - slice > 20) { await new Promise(resolve => setImmediate(resolve)); slice = performance.now(); }
    }
  }
  const [code] = await done;
  if (code || !result.length) fail('REFRAME_DECODE', stderr || 'Não foi possível amostrar o vídeo.');
  return result;
}

/** The controller follows evidence in clip-local time. Cut resets identity, not the camera position. */
function trajectory(samples, options) {
  const { windowX, windowY, intensity, margin, locked } = options;
  const speed = 0.07 + intensity * 0.49, acceleration = 0.18 + intensity * 1.28;
  const window = [windowX, windowY];
  const cropLimit = point => point.map((v, i) => clamp(v, window[i] / 2, 1 - window[i] / 2));
  const home = [0.5, 0.5];
  let position, velocity = [0, 0], lastTarget = home, prevTime = 0, lastSeen = -Infinity, identity;
  return samples.map(sample => {
    if (sample.cut) { identity = null; lastSeen = -Infinity; }
    const isExcluded = box => box && sample.excluded.some(r => {
      const [x, y] = center(box);
      return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
    });
    const ranked = sample.faces.filter(f => f.score >= .6 && !isExcluded(f)).map(f => ({
      f, score: f.score + 0.17 * Math.min(1, f.w / .16) + (identity ? 0.85 * Math.max(0, 1 - distance(center(f), identity) / .34) : 0) +
        (sample.speaker ? 1.65 * Math.max(0, 1 - distance(center(f), center(sample.speaker)) / .32) : 0)
    })).sort((a, b) => b.score - a.score);
    const face = ranked[0]?.f;
    const backgroundTarget = !isExcluded(sample.fallback) ? sample.fallback : null;
    const target = sample.primary || face || backgroundTarget;
    if (target) {
      if (face) identity = center(face);
      const point = center(target);
      if (face && target === face) point[1] += windowY * .11;
      const bounds = [[target.x, target.x + target.w], [target.y, target.y + target.h]];
      const safeCenter = point.map((value, i) => {
        const half = window[i] * (0.5 - margin);
        const [from, to] = bounds[i];
        return to - from <= 2 * half ? clamp(value, to - half, from + half) : value;
      });
      lastTarget = cropLimit(safeCenter);
      lastSeen = sample.t;
    } else if (sample.t - lastSeen > .8) {
      lastTarget = home;
      identity = null;
    }
    position ||= lastTarget.slice();
    const dt = clamp(sample.t - prevTime, 0, .5);
    prevTime = sample.t;
    if (!locked) position = position.map((value, i) => {
      const delta = lastTarget[i] - value;
      const dead = window[i] * Math.max(.022, margin * .45);
      const aim = Math.abs(delta) < dead ? 0 : Math.sign(delta) * Math.min(speed, Math.sqrt(2 * acceleration * (Math.abs(delta) - dead)));
      velocity[i] += clamp(aim - velocity[i], -acceleration * dt, acceleration * dt);
      return clamp(value + velocity[i] * dt, window[i] / 2, 1 - window[i] / 2);
    });
    return { t: sample.t, x: position[0], y: position[1], observed: Boolean(target), cut: sample.cut,
      kind: sample.primary ? 'target' : face ? 'face' : backgroundTarget ? 'scene' : 'hold' };
  });
}

function readPlan(pid, id) {
  if (!/^reframe-[\w-]{8,90}$/.test(id || '')) fail('REFRAME_ID', 'Plano de reenquadramento inválido.');
  try { return JSON.parse(fs.readFileSync(path.join(storage.projectPaths(pid).analysis, 'reframe', `${id}.json`), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') fail('REFRAME_ID', 'Plano de reenquadramento ausente.', 404); throw e; }
}

function checkPlan(pid, plan, expectedRevision) {
  const revision = timelineEngine.getTimeline(pid).revision;
  if (!expectedRevision || expectedRevision !== plan.revision || expectedRevision !== revision) fail('REVISION_CONFLICT', 'A timeline mudou. Gere o plano novamente.', 409);
  if (mediaService.fingerprintOf(pid, plan.mediaName) !== plan.fingerprint) fail('REFRAME_MEDIA_CHANGED', 'A fonte mudou. Gere o plano novamente.', 409);
}

// faceCache: amostras de rosto já lidas para vários trechos da mesma mídia (cortes de uma live: um navegador só)
async function analyze(pid, args, { evidenceProjectId = pid, faceCache = null } = {}) {
  const tl = timelineEngine.getTimeline(pid);
  const c = tl.clips.find(clip => clip.id === args.clipId);
  if (!c?.mediaName || c.mediaKind !== 'video' || c.type === 'audio' || c.freeze || c.subject) fail('REFRAME_CLIP', 'Selecione um clipe normal de vídeo.');
  if (c.locked || tl.tracks.find(t => t.id === c.trackId)?.locked) fail('REFRAME_LOCKED', 'O clipe ou a faixa está travada.', 409);
  const mode = args.content || 'auto', layout = args.layout || 'auto', format = args.format || tl.settings.aspectRatio;
  const [W, H] = format === tl.settings.aspectRatio ? [tl.settings.width, tl.settings.height] : resolveDimensions(format, tl.settings.resolution);
  const a = args.start === undefined ? 0 : args.start - c.start;
  const b = args.end === undefined ? c.duration : args.end - c.start;
  if (!(a >= -.001 && b <= c.duration + .001 && b - a >= .25 && b - a <= 180)) fail('REFRAME_RANGE', 'Escolha de 0,25 a 180 segundos dentro do clipe.');
  const partial = a > .002 || b < c.duration - .002;
  if (partial && format !== tl.settings.aspectRatio) fail('REFRAME_RANGE', 'A proporção do projeto só pode mudar no reenquadramento de um clipe inteiro.');
  if (c.transform?.fit === 'fill' || c.transform?.rotation || c.motionPath || c.cameraMove || c.stabilization ||
    Object.keys(c.keyframes || {}).some(name => /^(camera\.|rotation$|crop)/.test(name)) ||
    ['cropLeft', 'cropRight', 'cropTop', 'cropBottom'].some(name => c.transform?.[name] > 0)) {
    fail('REFRAME_MANUAL', 'Este clipe tem recorte, rotação ou câmera manual. Use uma cópia sem essas transformações.');
  }
  const hasKeys = PROPS.some(name => (c.keyframes?.[name] || []).some(k => k.t >= a - .001 && k.t <= b + .001));
  const manualTransform = (c.transform?.scale ?? 1) !== 1 || c.transform?.x || c.transform?.y;
  if ((hasKeys || !partial && manualTransform) && !args.replace) fail('REFRAME_MANUAL', 'Há enquadramento editado nesse trecho. Autorize a substituição para continuar.', 409);
  const source = mediaService.resolveMediaFile(pid, c.mediaName);
  const info = mediaService.lookupMediaSync(pid, c.mediaName) || await mediaService.probeFile(source);
  const size = { width: info?.width || c.mediaWidth, height: info?.height || c.mediaHeight };
  if (!(size.width > 0 && size.height > 0)) fail('REFRAME_MEDIA', 'Dimensões da mídia indisponíveis.');
  const from = compositor.sourceTime(c, Math.max(0, a));
  const to = Math.min(info.duration || Infinity, compositor.sourceTime(c, Math.min(c.duration, b)));
  if (!(to > from && to - from <= 360)) fail('REFRAME_RANGE', 'O intervalo na mídia precisa ter até 360 segundos.');
  const fps = Math.min(4, Math.max(1, 540 / (to - from)));
  const fingerprint = mediaService.fingerprintOf(pid, c.mediaName);
  const excluded = (args.exclude || []).map(rectOf);
  const region = args.target ? rectOf(args.target) : null;
  if (excluded.some(r => !r) || args.target && !region) fail('REFRAME_REGION', 'Use caixas normalizadas [x, y, largura, altura].');
  const track = args.trackId ? require('./motion-track').motionTrack.load(pid, args.trackId) : null;
  if (args.trackId && (!track || track.mediaName !== c.mediaName)) fail('REFRAME_TRACK', 'Escolha um rastreamento desta mídia.');
  const turns = require('../speech/speaker-turns').speakerTurns.get(evidenceProjectId, c.mediaName);
  const semantics = await require('./scene-semantics').sceneSemantics.get(evidenceProjectId, { mediaName: c.mediaName, start: from, end: to });
  const screen = ['screen', 'gameplay'].includes(mode);
  let faceNote = null;
  const measurement = await visualSamples(source, size, from, to, fps, screen || mode === 'auto');
  const detected = screen || region || track ? null : faceCache ? faceCache : await faceSamples(pid, source, size, [{ start: from, end: to }], fps)
    .catch(e => { faceNote = e.message.slice(0, 300); return null; });
  const sourceTimes = measurement.map(m => m.t);
  let previousMeasurement = -1;
  const points = Math.min(165, Math.max(2, Math.ceil((b - a) * 6) + 1));
  const samples = Array.from({ length: points }, (_, i) => {
    const t = clamp(between(a, b, i / (points - 1)), 0, c.duration);
    const sourceT = compositor.sourceTime(c, Math.min(t, b - .001));
    const index = nearestSample(sourceTimes, sourceT, Math.max(.55, 1.25 / fps));
    const m = measurement[index];
    const cut = index !== previousMeasurement && Boolean(m?.cut);
    previousMeasurement = index;
    const f = detected ? nearestSample(detected.times, sourceT, Math.max(.35, 1.25 / fps)) : -1;
    const turn = turns?.turns?.find(turn => turn.start <= sourceT && sourceT < turn.end);
    const speaker = turns?.speakers?.find(s => s.id === (args.speaker || turn?.speaker))?.face;
    const point = track?.samples?.find(p => Math.abs(p.t - sourceT) <= .25 && !p.weak && p.conf >= .55);
    const tracked = point ? rectOf([point.x, point.y, point.w, point.h]) : null;
    const scene = semantics.scenes.find(s => s.start <= sourceT && sourceT < s.end);
    const salient = scene?.semantic?.salient?.find(s => Math.abs(s.t - sourceT) <= .8);
    const content = track || mode === 'talking' || mode === 'interview' ? null : rectOf(salient?.box) || m?.focus || (screen ? m?.text[0] : null);
    return { t, cut, faces: f >= 0 ? detected.faces[f] : [], speaker,
      primary: region || tracked, fallback: content, excluded, text: m?.text || [] };
  });
  const nativeFit = c.transform?.fit === 'cover' ? Math.max(W / size.width, H / size.height) : Math.min(W / size.width, H / size.height);
  const cover = Math.max(W / size.width, H / size.height);
  const windowX = W / (size.width * cover), windowY = H / (size.height * cover);
  const noEvidence = samples.every(s => !s.primary && !s.fallback && !s.faces.length);
  const spread = samples.filter(s => s.text.length > 2 && Math.max(...s.text.map(t => t.x + t.w)) - Math.min(...s.text.map(t => t.x)) > windowX * 1.25).length;
  const multiple = (mode === 'interview' || mode === 'auto') && samples.filter(s => {
    if (s.speaker) return false;
    const visible = s.faces.filter(f => f.score >= .65);
    return visible.length > 1 && Math.max(...visible.map(f => f.x + f.w)) - Math.min(...visible.map(f => f.x)) > windowX;
  }).length > samples.length * .45;
  const contain = layout === 'contain' || layout === 'auto' && !region && !track && (noEvidence || multiple || screen && spread > samples.length * .6);
  const zoom = clamp(args.zoom ?? 1, 1, 2);
  const margin = clamp(args.margin ?? .12, .02, .35);
  // Leave room for expression and gestures when a narrow vertical crop would
  // almost touch the face even at minimum cover. This scale stays fixed for
  // the range, avoiding a change of matte geometry as the detection fluctuates.
  const faceWidths = samples.filter(s => s.faces.length === 1).map(s => s.faces[0].w).sort((x, y) => x - y);
  const faceWidth = faceWidths[Math.floor(faceWidths.length / 2)];
  const letterboxScale = !contain && layout === 'auto' && !region && !track && zoom === 1 && W < H &&
    faceWidths.length >= samples.length * .25 && faceWidth > 0
    ? clamp(windowX * (1 - 2 * margin) / (faceWidth * 1.15), .72, 1) : 1;
  const framing = contain ? Math.min(W / size.width, H / size.height) : cover * zoom * letterboxScale;
  const pathPoints = trajectory(samples, { windowX: Math.min(1, W / (size.width * framing)), windowY: Math.min(1, H / (size.height * framing)),
    intensity: clamp(args.intensity ?? .55), margin, locked: args.lock === true || contain });
  const scale = framing / nativeFit;
  if (scale > 8) fail('REFRAME_SCALE', 'O recorte excede a escala disponível no clipe.');
  const sourceKeys = {
    x: pathPoints.map(p => key(p.t, contain ? 0 : (.5 - p.x) * size.width * framing)),
    y: pathPoints.map(p => key(p.t, contain ? 0 : (.5 - p.y) * size.height * framing)),
    scale: pathPoints.map(p => key(p.t, scale))
  };
  const keyframes = Object.fromEntries(PROPS.map(name => {
    const existing = c.keyframes?.[name] || [];
    const outside = existing.filter(k => k.t < a - .001 || k.t > b + .001);
    const list = sourceKeys[name];
    if (partial) {
      list.forEach(k => {
        const fade = Math.min(a > .001 ? (k.t - a) / .4 : 1, b + .001 < c.duration ? (b - k.t) / .4 : 1);
        k.v = between(compositor.prop(c, name, k.t), k.v, clamp(fade));
      });
    }
    if (outside.length + list.length > 200) fail('REFRAME_KEYS', 'O trecho ultrapassaria 200 keyframes por canal.');
    return [name, [...outside, ...list].sort((k, l) => k.t - l.t)];
  }));
  const operations = [
    ...(format === tl.settings.aspectRatio ? [] : [{ type: 'setSettings', aspectRatio: format, width: W, height: H }]),
    { type: 'applyKeyframes', clipId: c.id, keyframes }
  ];
  const id = uid('reframe');
  if (timelineEngine.getTimeline(pid).revision !== tl.revision || mediaService.fingerprintOf(pid, c.mediaName) !== fingerprint) fail('REVISION_CONFLICT', 'O projeto mudou durante a análise.', 409);
  const plan = { id, revision: tl.revision, clipId: c.id, mediaName: c.mediaName, fingerprint, format,
    layout: contain ? 'contain' : letterboxScale < .999 ? 'letterbox' : 'crop',
    start: c.start + a, end: c.start + b, dimensions: [W, H], operations, path: pathPoints,
    observations: { faceAvailable: Boolean(detected), faceNote, samples: samples.length, faceSamples: samples.filter(s => s.faces.length).length,
      observed: pathPoints.filter(p => p.observed).length, scenes: semantics.scenes.length, mode } };
  const dir = path.join(storage.projectPaths(pid).analysis, 'reframe');
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteJsonSync(path.join(dir, `${id}.json`), plan);
  return plan;
}

async function preview(pid, args) {
  const plan = readPlan(pid, args.reframeId);
  checkPlan(pid, plan, args.expectedRevision);
  const before = timelineEngine.getTimeline(pid);
  const candidate = timelineEngine.applyOperations(pid, plan.operations, { expectedRevision: plan.revision, previewOnly: true }).timeline;
  const { renderStill } = require('../export/frame-exporter');
  const { createCanvas } = require('@napi-rs/canvas');
  const canvas = createCanvas(960, 720), ctx = canvas.getContext('2d');
  const t = clamp(args.time ?? (plan.start + plan.end) / 2, plan.start, plan.end - .001);
  ctx.fillStyle = '#171820'; ctx.fillRect(0, 0, 960, 720);
  for (const [i, timeline] of [before, candidate].entries()) {
    const still = await renderStill(pid, timeline, t, { width: Math.min(450, Math.floor(640 * timeline.settings.width / timeline.settings.height)), format: 'png' });
    ctx.drawImage(still.canvas, i * 480 + (480 - still.width) / 2, (720 - still.height) / 2);
    ctx.font = '20px sans-serif'; ctx.fillStyle = '#fff'; ctx.fillText(i === 0 ? 'Original' : 'Proposta', i * 480 + 20, 28);
  }
  checkPlan(pid, plan, args.expectedRevision);
  return { reframeId: plan.id, time: t, _images: [{ mimeType: 'image/jpeg', data: canvas.toBuffer('image/jpeg', 88).toString('base64') }] };
}

function apply(pid, args, who = {}) {
  const plan = readPlan(pid, args.reframeId);
  checkPlan(pid, plan, args.expectedRevision);
  const res = timelineEngine.applyOperations(pid, plan.operations, { ...who, expectedRevision: plan.revision, tool: 'visual_pipeline', summary: 'Aplicar reenquadramento contínuo' });
  return { id: plan.id, revision: res.revision, clipId: plan.clipId, format: plan.format, layout: plan.layout, observations: plan.observations };
}

module.exports = { analyze, preview, apply, trajectory };
