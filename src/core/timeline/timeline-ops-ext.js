'use strict';

/**
 * Operações estendidas do modelo canônico de timeline usadas pelo Editor de Vídeo
 * (texto, keyframes, transições entre clipes, velocidade, máscaras, chroma key, etc.).
 *
 * São despachadas por TimelineEngine.executeSingleOperation, portanto valem igualmente
 * para a interface web (REST) e para as ferramentas MCP.
 */
const { uid, safeId } = require('../lib/ids');
const compositor = require('../../engine/compositor');
const colorPipeline = require('../../engine/color-pipeline');
const opticalFx = require('../../engine/optical-fx');
const graphicsLib = require('../../engine/graphics');
const direction = require('../direction/motion-direction');
const directorCamera = require('../../engine/director-camera');
const motionLib = require('../../engine/motion');
const motionGraph = require('../../engine/motion-graph');
const motionComponents = require('../../engine/motion-components');

const { TRANSITION_TYPES, ANIMATION_TYPES, LOOP_ANIMATION_TYPES, BLEND_MODES, KEYFRAME_PROPS, EFFECT_TYPES, TEXT_PRESETS, OVERLAP_TRANSITIONS } = compositor;

const round = v => Math.max(0, Math.round((Number(v) || 0) * 1e9) / 1e9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const clone = o => JSON.parse(JSON.stringify(o));
const HEX = /^#[0-9a-fA-F]{3,8}$/;
const color = (v, d) => (typeof v === 'string' && HEX.test(v.trim()) ? v.trim() : d);

const TRANSITION_ALIASES = { cut: 'none', corte: 'none', slide: 'slideleft', wipe: 'wipeleft', crossfade: 'dissolve', dip: 'dipblack', diptoblack: 'dipblack', diptowhite: 'dipwhite', whip: 'whipleft', burn: 'filmburn', mosaic: 'pixelate', rgb: 'rgbsplit' };

/** Marca de música ajustada ao vídeo: grupo, posição, início original e a mídia (music-fit.js). */
function normMusicFit(v) {
  if (!v || typeof v !== 'object' || !/^[a-f0-9]{4,16}$/.test(String(v.group || ''))) return null;
  return { group: String(v.group), index: Math.max(0, Math.min(99, Math.round(Number(v.index) || 0))), from: Math.max(0, round(Number(v.from) || 0)), source: String(v.source || '').replace(/[\\/]/g, '').slice(0, 200) };
}

/**
 * Rostos desfocados (face-blur.js mede; compositor.applyFaceBlur desenha). Trilhas em tempo da FONTE:
 * { id, label, on, from, to, score, keys: [[t, cx, cy, w, h]] } com posição e tamanho em fração da mídia.
 */
const FACE_STYLES = ['blur', 'pixelate', 'solid'];
const OBJECT_MASK_MODES = ['isolate', 'remove', 'object', 'background'];
/** clip.objectMask: aponta para o matte do projeto e guarda como aplicá-lo (o matte em si é uma mídia matte_obj_*). */
function normObjectMask(v, prev = null) {
  if (!v || typeof v !== 'object') return null;
  const src = { ...(prev || {}), ...v };
  const matte = String(src.matte || '');
  if (!/^matte_obj_[a-f0-9]{12}\.(webm|png)$/.test(matte)) return null;
  const r4 = x => Math.round(x * 10000) / 10000;
  const points = (Array.isArray(src.points) ? src.points : []).slice(0, 12)
    .filter(p => p && Number.isFinite(+p.x) && Number.isFinite(+p.y))
    .map(p => ({ x: r4(clamp(+p.x, 0, 1)), y: r4(clamp(+p.y, 0, 1)), add: p.add !== false }));
  const lost = (Array.isArray(src.lost) ? src.lost : []).slice(0, 40)
    .filter(g => Array.isArray(g) && g.length === 2 && g.every(x => Number.isFinite(+x))).map(g => [round(+g[0]), round(+g[1])]);
  return {
    enabled: src.enabled !== false,
    mode: OBJECT_MASK_MODES.includes(src.mode) ? src.mode : 'isolate',
    feather: Math.round(clamp(fin(src.feather, 0), 0, 100)),
    mediaName: src.mediaName ? String(src.mediaName).replace(/[\\/]/g, '').slice(0, 200) : null,
    matte,
    still: src.still === true || matte.endsWith('.png'),
    srcStart: round(fin(src.srcStart, 0)),
    srcEnd: round(Math.max(fin(src.srcStart, 0), fin(src.srcEnd, 0))),
    width: Math.round(clamp(fin(src.width, 0), 0, 8192)),
    height: Math.round(clamp(fin(src.height, 0), 0, 8192)),
    at: round(fin(src.at, 0)),
    points,
    ...(Number.isInteger(src.size) ? { size: clamp(src.size, 0, 2) } : {}),
    coverage: r4(clamp(fin(src.coverage, 0), 0, 1)),
    lost,
    ...(src.analysis && typeof src.analysis === 'object' ? { analysis: { keys: Math.round(fin(src.analysis.keys, 0)), frames: Math.round(fin(src.analysis.frames, 0)), at: String(src.analysis.at || '').slice(0, 40) } } : {})
  };
}

function normFaceBlur(v, prev = null) {
  if (!v || typeof v !== 'object') return null;
  const src = { ...(prev || {}), ...v };
  const r4 = x => Math.round(x * 10000) / 10000;
  const tracks = (Array.isArray(src.tracks) ? src.tracks : []).slice(0, 64).map((t, i) => {
    const keys = (Array.isArray(t?.keys) ? t.keys : []).slice(0, 4000)
      .filter(k => Array.isArray(k) && k.length >= 5 && k.slice(0, 5).every(x => Number.isFinite(+x)))
      .map(k => [round(+k[0]), r4(clamp(+k[1], -0.5, 1.5)), r4(clamp(+k[2], -0.5, 1.5)), r4(clamp(+k[3], 0.002, 2)), r4(clamp(+k[4], 0.002, 2))])
      .sort((a, b) => a[0] - b[0]);
    if (!keys.length) return null;
    return {
      id: String(t.id || `f${i + 1}`).replace(/[^\w-]/g, '').slice(0, 24) || `f${i + 1}`,
      label: t.label ? String(t.label).slice(0, 60) : `Rosto ${i + 1}`,
      on: t.on !== false,
      from: round(Number.isFinite(+t.from) ? +t.from : keys[0][0]),
      to: round(Number.isFinite(+t.to) ? +t.to : keys[keys.length - 1][0]),
      ...(Number.isFinite(+t.score) ? { score: r4(clamp(+t.score, 0, 1)) } : {}),
      ...(/^[a-f0-9]{16}\.jpg$/.test(String(t.thumb || '')) ? { thumb: t.thumb } : {}),
      keys
    };
  }).filter(Boolean);
  const range = Array.isArray(src.range) && src.range.length === 2 && src.range.every(x => Number.isFinite(+x)) ? [round(+src.range[0]), round(+src.range[1])] : null;
  return {
    enabled: src.enabled !== false,
    style: FACE_STYLES.includes(src.style) ? src.style : 'blur',
    amount: Math.round(clamp(fin(src.amount, 60), 0, 100)),
    grow: Math.round(clamp(fin(src.grow, 20), 0, 100)),
    mediaName: src.mediaName ? String(src.mediaName).replace(/[\\/]/g, '').slice(0, 200) : null,
    range,
    ...(src.analysis && typeof src.analysis === 'object' ? { analysis: { fps: fin(src.analysis.fps, 0), samples: Math.round(fin(src.analysis.samples, 0)), at: String(src.analysis.at || '').slice(0, 40) } } : {}),
    tracks
  };
}

function normTransition(input = {}) {
  let type = String(input.type || 'none').toLowerCase();
  type = TRANSITION_ALIASES[type] || type;
  if (!TRANSITION_TYPES.includes(type)) type = 'none';
  return { type, duration: type === 'none' ? 0 : clamp(fin(input.duration, 0.5), 0.1, 3) };
}

function normAnimation(input = {}, prev = {}) {
  const side = (v, p) => {
    const src = { ...(p || {}), ...(v || {}) };
    const type = ANIMATION_TYPES.includes(src.type) ? src.type : 'none';
    return { type, duration: type === 'none' ? 0 : clamp(fin(src.duration, 0.4), 0.05, 5) };
  };
  const out = { in: side(input.in, prev.in), out: side(input.out, prev.out) };
  // contínua (pulsar, flutuar…): só fica gravada quando existe, para não mudar clipes antigos
  const lp = input.loop === null ? null : { ...(prev.loop || {}), ...(input.loop || {}) };
  if (lp && LOOP_ANIMATION_TYPES.includes(lp.type) && lp.type !== 'none') out.loop = { type: lp.type, speed: Math.round(clamp(fin(lp.speed, 1), 0.1, 8) * 100) / 100 };
  return out;
}

// LUT de cor 3D (.cube na pasta luts/ do projeto): { name, intensity 0..1 }; null remove
const LUT_NAME = /^[\w .()+-]{1,80}\.cube$/i;
function normLut(v) {
  if (v === null || v === false) return null;
  if (typeof v === 'string') v = { name: v };
  if (!v || typeof v !== 'object') return undefined;
  const name = String(v.name || '').trim();
  if (!LUT_NAME.test(name) || name.startsWith('.')) throw new Error(`Nome de LUT inválido: "${name}" (use o nome do arquivo .cube listado em color_grade luts)`);
  return { name, intensity: Math.round(clamp(fin(v.intensity, 1), 0, 1) * 1000) / 1000 };
}

function normColor(input = {}, prev = {}) {
  const lut = input.lut === undefined ? prev.lut : input.lut?.id ? input.lut : normLut(input.lut);
  if (colorPipeline.isLegacyColor(input) && colorPipeline.isLegacyColor(prev)) {
    const out = {};
    for (const key of colorPipeline.LEGACY_COLOR_KEYS) out[key] = clamp(Math.round(fin(input[key] ?? prev[key])), -100, 100);
    if (input.enabled !== undefined || prev.enabled !== undefined) out.enabled = (input.enabled ?? prev.enabled) !== false;
    if (lut) out.lut = lut;
    return out;
  }
  return colorPipeline.normalizeColor({ ...input, ...(input.lut !== undefined ? { lut } : {}) }, prev);
}

function fillLut(projectId, raw, previous) {
  if (raw == null) return null;
  const ref = typeof raw === 'string' ? { id: raw } : { ...raw };
  const id = ref.id || previous?.id;
  const entry = require('../color/lut-service').lutService.get(projectId, id);
  if (!entry) throw Object.assign(new Error(`LUT não encontrado no projeto: ${id || 'sem ID'}`), { code: 'LUT_NOT_FOUND' });
  return { name: entry.meta.name, inputRange: entry.meta.inputRange, colorSpace: entry.meta.colorSpace,
    ...(id === previous?.id ? previous : {}), ...ref, id };
}

const STYLE_NUMERIC = {
  fontSize: [8, 400], letterSpacing: [-10, 80], lineHeight: [0.8, 3], bgOpacity: [0, 1], bgPadding: [0, 120], bgRadius: [0, 200],
  weight: [100, 900], strokeWidth: [0, 40], bgBorderWidth: [0, 20], bgBorderOpacity: [0, 1], shadowBlur: [0, 120], shadowX: [-100, 100], shadowY: [-100, 100], shadowOpacity: [0, 1], maxWidth: [0.1, 1], secondaryScale: [0.2, 2]
};
const STYLE_COLORS = ['color', 'bgColor', 'strokeColor', 'shadowColor', 'accentColor', 'secondaryColor', 'bgBorderColor'];
const STYLE_BOOLS = ['bold', 'italic', 'uppercase', 'accentBar', 'shadowStroke'];

function normStyle(input = {}, prev = {}) {
  const out = { ...prev };
  // compatibilidade com o estilo antigo de legendas (primaryColor)
  if (input.primaryColor && !input.color) input = { ...input, color: input.primaryColor };
  for (const [k, [lo, hi]] of Object.entries(STYLE_NUMERIC)) {
    if (input[k] !== undefined && Number.isFinite(+input[k])) out[k] = clamp(+input[k], lo, hi);
  }
  for (const k of STYLE_COLORS) {
    if (input[k] !== undefined) {
      const c = color(input[k], null);
      if (c) out[k] = c; else if (input[k] === null || input[k] === '') delete out[k];
    }
  }
  for (const k of STYLE_BOOLS) if (input[k] !== undefined) out[k] = Boolean(input[k]);
  if (input.fontFamily !== undefined) out.fontFamily = String(input.fontFamily).replace(/["';<>]/g, '').slice(0, 60) || 'Segoe UI';
  if (input.align !== undefined) out.align = ['left', 'center', 'right'].includes(input.align) ? input.align : 'center';
  if (input.preset !== undefined) out.preset = String(input.preset).slice(0, 40);
  if (input.kinetic !== undefined) out.kinetic = normKinetic(input.kinetic, prev.kinetic);
  return out;
}

/** Legenda cinética por palavra: modo e cores. Os tempos ficam em clip.words. */
function normKinetic(input, prev = {}) {
  if (input === null || input === false) return undefined;
  const src = { ...(prev || {}), ...(typeof input === 'string' ? { mode: input } : input || {}) };
  const out = { mode: compositor.KINETIC_MODES.includes(src.mode) ? src.mode : 'none' };
  for (const k of ['activeColor', 'emphasisColor', 'activeBg']) { const c = color(src[k], null); if (c) out[k] = c; }
  if (Number.isFinite(+src.activeScale)) out.activeScale = clamp(+src.activeScale, 0, 0.5);
  if (Number.isFinite(+src.inactiveOpacity)) out.inactiveOpacity = clamp(+src.inactiveOpacity, 0, 1);
  if (Number.isFinite(+src.emphasisScale)) out.emphasisScale = clamp(+src.emphasisScale, 0.6, 1.6);
  if (Number.isFinite(+src.lead)) out.lead = clamp(+src.lead, 0, 0.3);
  if (Number.isFinite(+src.cool)) out.cool = clamp(+src.cool, 0.05, 2);
  if (src.emphasisFont) out.emphasisFont = String(src.emphasisFont).replace(/["';<>]/g, '').slice(0, 60);
  return out;
}

/** Tempos por palavra de uma legenda, relativos ao início do clipe. */
function normWords(list, duration) {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  for (const w of list.slice(0, 80)) {
    const text = String(w?.w ?? w?.word ?? w?.text ?? '').trim().slice(0, 60);
    if (!text) continue;
    const t = round(clamp(fin(w.t ?? w.start), 0, duration));
    const d = round(clamp(fin(w.d ?? (w.end !== undefined ? w.end - (w.t ?? w.start) : 0.3), 0.3), 0.04, Math.max(0.04, duration - t)));
    const item = { w: text, t, d };
    if (w.e || w.emphasis) item.e = 1;
    out.push(item);
  }
  return out.length ? out : undefined;
}

function normEffects(list) {
  return opticalFx.normalizeEffects(list);
}

function normMask(input, prev = {}) {
  if (!input || input.type === 'none' || input.enabled === false && !input.type && !prev.type) return null;
  const src = { ...prev, ...input };
  const type = ['rect', 'rounded', 'ellipse', 'polygon'].includes(src.type) ? src.type : 'rect';
  const mask = {
    type,
    enabled: src.enabled !== false,
    x: clamp(fin(src.x, 0), -1, 1),
    y: clamp(fin(src.y, 0), -1, 1),
    w: clamp(fin(src.w, 0.6), 0.02, 3),
    h: clamp(fin(src.h, 0.6), 0.02, 3),
    rotation: clamp(fin(src.rotation, 0), -360, 360),
    feather: clamp(fin(src.feather, 0), 0, 300),
    invert: Boolean(src.invert)
  };
  if (type === 'polygon') {
    const pts = Array.isArray(src.points) ? src.points.filter(p => Array.isArray(p) && p.length >= 2).slice(0, 64) : [];
    mask.points = pts.length >= 3
      ? pts.map(p => [clamp(fin(p[0]), -2, 2), clamp(fin(p[1]), -2, 2)])
      : [[0, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  }
  return mask;
}

function normChromaKey(input, prev = {}) {
  if (!input) return null;
  const src = { ...prev, ...input };
  return {
    enabled: src.enabled !== false,
    color: color(src.color, '#00ff00'),
    tolerance: clamp(Math.round(fin(src.tolerance, 40)), 0, 100),
    softness: clamp(Math.round(fin(src.softness, 20)), 0, 100),
    spill: clamp(Math.round(fin(src.spill, 50)), 0, 100)
  };
}

// rampas de velocidade aceitam qualquer curva que não passe de 0..1 (overshoot daria velocidade fora da faixa)
function rampEasing(e) {
  const key = motionLib.normalize(e, 'ease');
  return motionLib.overshoots(key) ? 'ease' : key;
}

function normSpeedRamp(input) {
  const pts = input && Array.isArray(input.points) ? input.points : null;
  if (!pts || pts.length < 2) { if (input) throw new Error('Rampa exige ao menos dois pontos'); return null; }
  const points = pts
    .map(p => ({ t: clamp(fin(p.t), 0, 1), speed: clamp(fin(p.speed, 1), 0.1, 8), e: rampEasing(p.e ?? p.easing) }))
    .sort((a, b) => a.t - b.t)
    .slice(0, 16);
  points[0].t = 0;
  points[points.length - 1].t = 1;
  if (input.window && (!Number.isFinite(input.window.from) || !Number.isFinite(input.window.to) || input.window.to <= input.window.from)) throw new Error('Janela da rampa inválida');
  if (points.some((p, i) => i && p.t <= points[i - 1].t)) throw new Error('Pontos de velocidade devem ter tempos distintos');
  return { points, preset: input.preset ? String(input.preset).slice(0, 30) : undefined, ...(input.window ? { window: clone(input.window) } : {}) };
}

const KF_LIMITS = {
  x: [-20000, 20000], y: [-20000, 20000], scale: [0.01, 20], rotation: [-3600, 3600], opacity: [0, 1], volume: [0, 4],
  'mask.x': [-1, 1], 'mask.y': [-1, 1], 'mask.w': [0.02, 3], 'mask.h': [0.02, 3], 'mask.feather': [0, 300],
  depth: [-10, 10], tiltX: [-85, 85], tiltY: [-85, 85]
};

/** Metadados de efeito de profundidade/sound design: só objetos simples, tamanho limitado. */
function normMeta(v, maxChars = 6000) {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const json = JSON.stringify(v);
  if (json.length > maxChars) throw new Error('Metadados de efeito grandes demais');
  return JSON.parse(json);
}


function normKeyframeList(list, prop, duration) {
  if (!Array.isArray(list)) return [];
  const bounds = compositor.keyframeBounds ? compositor.keyframeBounds(prop) : KF_LIMITS[prop];
  if (!bounds) throw new Error(`Propriedade não animável: "${prop}"`);
  const [lo, hi] = bounds;
  const out = [];
  for (const k of list) {
    const t = round(clamp(fin(k.t ?? k.time), 0, duration));
    const v = clamp(fin(k.v ?? k.value), lo, hi);
    const e = motionLib.normalize(k.e ?? k.easing, 'linear');
    const existing = out.find(o => Math.abs(o.t - t) < 0.0005);
    if (existing) { existing.v = v; existing.e = e; } else out.push({ t, v: Math.round(v * 10000) / 10000, e });
  }
  return out.sort((a, b) => a.t - b.t).slice(0, 200);
}

/** Busca literal em texto: matchCase e wholeWord (palavra inteira considera letras acentuadas). */
function textFindRegex(find, { matchCase = false, wholeWord = false } = {}) {
  const lit = String(find).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(wholeWord ? `(?<![\\p{L}\\p{N}_])${lit}(?![\\p{L}\\p{N}_])` : lit, matchCase ? 'gu' : 'giu');
}

function findClip(timeline, clipId, what = 'operação') {
  const clip = timeline.clips.find(c => c.id === clipId);
  if (!clip) throw new Error(`Clipe não encontrado para ${what}: ${clipId}`);
  return clip;
}

function assertUnlocked(timeline, clip) {
  const track = timeline.tracks.find(t => t.id === clip.trackId);
  if (track?.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);
  return track;
}

function trackClips(timeline, trackId, exceptId = null) {
  return timeline.clips.filter(c => c.trackId === trackId && c.id !== exceptId).sort((a, b) => a.start - b.start);
}

function adjacentPrev(timeline, clip) {
  return timeline.clips.find(o => o.trackId === clip.trackId && o.id !== clip.id && Math.abs(o.start + o.duration - clip.start) < 0.045) || null;
}

function isVisualTrack(track) {
  return track && track.type !== 'audio';
}

function ensureTrack(timeline, type, preferredId, name) {
  let track = timeline.tracks.find(t => t.id === preferredId) || timeline.tracks.find(t => t.type === type);
  if (track) return track;
  // novas faixas visuais entram no topo; de áudio, no fim
  const isAudio = type === 'audio';
  track = { id: preferredId || uid(type.slice(0, 2)), name, type, role: type, index: 0, muted: false, hidden: false, locked: false, volume: 1 };
  if (isAudio) {
    track.index = timeline.tracks.reduce((m, t) => Math.max(m, t.index), -1) + 1;
  } else {
    for (const t of timeline.tracks) t.index += 1;
  }
  timeline.tracks.push(track);
  return track;
}

/** Aplica um patch de propriedades normalizadas em um clipe. */
/** Fundo de destaque de um clipe de sobreposição: escurece/desfoca/dessatura o que está abaixo dele (compositor.drawBackdrop). */
function normBackdrop(v) {
  if (!v || typeof v !== 'object') return null;
  const out = { dim: clamp(fin(v.dim, 0.6), 0, 1), blur: clamp(fin(v.blur, 0.4), 0, 1), desaturate: clamp(fin(v.desaturate, 0.3), 0, 1), fadeIn: clamp(fin(v.fadeIn, 0.3), 0, 5), fadeOut: clamp(fin(v.fadeOut, 0.3), 0, 5) };
  const tint = color(v.tint, null), glow = color(v.glow, null);
  if (tint) out.tint = tint;
  if (glow) out.glow = glow;
  return out;
}

/**
 * Faixa desfocada (compositor.applyRegionBlur): legenda que já vem gravada na imagem (burned-captions.js mede).
 * regions: [{ x, y, w, h }] em fração da mídia; vale só para mediaName. null/false remove.
 */
function normRegionBlur(v, prev = null) {
  if (!v || typeof v !== 'object') return null;
  const src = { ...(prev || {}), ...v };
  const r4 = x => Math.round(x * 10000) / 10000;
  const regions = (Array.isArray(src.regions) ? src.regions : []).slice(0, 8).map(r => {
    if (!r || ![r.x, r.y, r.w, r.h].every(n => Number.isFinite(+n))) return null;
    const x = clamp(+r.x, 0, 1), y = clamp(+r.y, 0, 1);
    const w = clamp(+r.w, 0, 1 - x), h = clamp(+r.h, 0, 1 - y);
    return w >= 0.01 && h >= 0.005 ? { x: r4(x), y: r4(y), w: r4(w), h: r4(h) } : null;
  }).filter(Boolean);
  if (!regions.length) return null;
  return {
    enabled: src.enabled !== false,
    amount: Math.round(clamp(fin(src.amount, 70), 0, 100)),
    mediaName: src.mediaName ? String(src.mediaName).replace(/[\\/]/g, '').slice(0, 200) : null,
    label: String(src.label || 'Legenda da gravação').slice(0, 60),
    regions
  };
}

/** Fundo desfocado atrás da mídia que não cobre o formato. true usa o padrão; null/false remove. */
function normFill(v) {
  if (v === true) v = {};
  if (!v || typeof v !== 'object') return null;
  const mode = ['blur', 'gradient', 'solid'].includes(v.mode) ? v.mode : 'blur';
  if (mode === 'blur') {
    const out = { blur: clamp(fin(v.blur, 0.6), 0, 1), dim: clamp(fin(v.dim, 0.35), 0, 1) };
    if (v.preset) out.preset = String(v.preset).slice(0, 40);
    return out;
  }
  const out = {
    mode,
    colorA: color(v.colorA, '#0d0e14')
  };
  if (mode === 'gradient') {
    out.colorB = color(v.colorB, '#1d1928');
    if (v.colorC) out.colorC = color(v.colorC, null) || undefined;
    out.angle = Math.round(clamp(fin(v.angle, 135), 0, 360));
    out.glow = clamp(fin(v.glow, 0), 0, 1);
    if (v.glowColor) out.glowColor = color(v.glowColor, null) || undefined;
  }
  if (v.preset) out.preset = String(v.preset).slice(0, 40);
  return out;
}

function applyClipPatch(clip, p = {}) {
  const changed = [];
  const mark = k => changed.push(k);
  if (p.label !== undefined) { clip.label = String(p.label).slice(0, 100); mark('label'); }
  if (p.extendsProduction !== undefined) { clip.extendsProduction = Boolean(p.extendsProduction); mark('extendsProduction'); }
  if (p.notes !== undefined) { clip.notes = String(p.notes).slice(0, 300); mark('notes'); }
  if (p.text !== undefined) {
    clip.text = String(p.text).slice(0, 2000);
    if (clip.type === 'text' || clip.type === 'caption') clip.label = clip.text.replace(/\s+/g, ' ').slice(0, 48) || 'Texto';
    mark('text');
  }
  if (p.speed !== undefined) {
    const next = clamp(fin(p.speed, 1), 0.1, 8);
    if (!(Number(p.speed) > 0)) throw new Error('Velocidade deve ser positiva; reverse ainda não é suportado.');
    const prev = compositor.sourceSpan(clip) / clip.duration;
    if (!p.keepDuration && clip.mediaName && !clip.freeze) {
      const ratio = prev / next;
      if (clip.keyframes) for (const list of Object.values(clip.keyframes)) for (const k of list) k.t = round(k.t * ratio);
      clip.duration = Math.max(1/240, round(clip.duration * ratio));
    }
    clip.speed = next;
    clip.speedRamp = null;
    mark('speed');
  }
  if (p.duration !== undefined) { clip.duration = Math.max(1/240, round(p.duration)); mark('duration'); }
  if (p.transform) {
    const t = { ...clip.transform, ...p.transform };
    clip.transform = {
      scale: clamp(fin(t.scale, 1), 0.01, 20),
      x: fin(t.x), y: fin(t.y),
      rotation: clamp(fin(t.rotation), -3600, 3600),
      opacity: clamp(fin(t.opacity, 1), 0, 1),
      cropTop: clamp(fin(t.cropTop), 0, 0.9), cropBottom: clamp(fin(t.cropBottom), 0, 0.9),
      cropLeft: clamp(fin(t.cropLeft), 0, 0.9), cropRight: clamp(fin(t.cropRight), 0, 0.9),
      fit: ['contain', 'cover', 'fill'].includes(t.fit) ? t.fit : 'contain'
    };
    if (fin(t.tiltX)) clip.transform.tiltX = clamp(fin(t.tiltX), -85, 85);
    if (fin(t.tiltY)) clip.transform.tiltY = clamp(fin(t.tiltY), -85, 85);
    mark('transform');
  }
  if (p.audio && typeof p.audio === 'object') {
    const a = { ...clip.audio, ...p.audio };
    clip.audio = {
      volume: clamp(fin(a.volume, 1), 0, 4), muted: Boolean(a.muted),
      fadeIn: clamp(fin(a.fadeIn), 0, 30), fadeOut: clamp(fin(a.fadeOut), 0, 30),
      pan: clamp(fin(a.pan), -1, 1)
    };
    if (a.playDuringFreeze !== undefined) clip.audio.playDuringFreeze = Boolean(a.playDuringFreeze);
    if (a.muteOnSpeedRamp !== undefined) clip.audio.muteOnSpeedRamp = Boolean(a.muteOnSpeedRamp);
    for (const k of ['preservePitch', 'loop', 'fitToVideo', 'levelLocked']) if (a[k] !== undefined) clip.audio[k] = Boolean(a[k]);
    if (a.voice !== undefined) { const v = require('../voice/voice-processing').normalize(a.voice); if (v) clip.audio.voice = v; }
    if (a.cleanup !== undefined) { const v = require('../audio/audio-cleanup').normalize(a.cleanup); if (v) clip.audio.cleanup = v; }
    if (a.fx && require('../audio/audio-cleanup').VOICE_FX[a.fx]) clip.audio.fx = a.fx;
    // timbre igualado (audio-match.js): null tira
    if (a.match) { const m = require('../audio/audio-match').normalize(a.match); if (m) clip.audio.match = m; }
    mark('audio');
  }
  if (p.video) {
    const v = { ...clip.video, ...p.video };
    clip.video = { fadeIn: clamp(fin(v.fadeIn), 0, 30), fadeOut: clamp(fin(v.fadeOut), 0, 30), borderWidth: clamp(fin(v.borderWidth), 0, 40), borderColor: color(v.borderColor, '#ffffff'), radius: clamp(fin(v.radius), 0, 300), shadow: clamp(fin(v.shadow), 0, 100) };
    if (v.outline && fin(v.outline.width) > 0) clip.video.outline = { width: clamp(fin(v.outline.width), 0, 60), color: color(v.outline.color, '#ffffff') };
    if (v.stabilize !== undefined) { const s = require('../media/stabilize').normalize(v.stabilize); if (s && s.enabled !== false) clip.video.stabilize = s; }
    mark('video');
  }
  if (p.color) { clip.color = normColor(p.color, clip.color); mark('color'); }
  if (p.adjustment && typeof p.adjustment === 'object') {
    clip.adjustment = { intensity: clamp(fin(p.adjustment.intensity, clip.adjustment?.intensity ?? 100), 0, 100) };
    mark('adjustment');
  }
  if (p.style) { clip.style = normStyle(p.style, clip.style); mark('style'); }
  if (p.animation) { clip.animation = normAnimation(p.animation, clip.animation); mark('animation'); }
  if (p.blendMode !== undefined) { clip.blendMode = BLEND_MODES.includes(p.blendMode) ? p.blendMode : 'normal'; mark('blendMode'); }
  if (p.effects !== undefined) { clip.effects = normEffects(p.effects); mark('effects'); }
  if (p.mask !== undefined) {
    clip.mask = p.mask === null ? null : normMask(p.mask, clip.mask || {});
    if (!clip.mask && clip.keyframes) for (const k of Object.keys(clip.keyframes)) if (k.startsWith('mask.')) delete clip.keyframes[k];
    mark('mask');
  }
  if (p.chromaKey !== undefined) { clip.chromaKey = p.chromaKey === null ? null : normChromaKey(p.chromaKey, clip.chromaKey || {}); mark('chromaKey'); }
  if (p.speedRamp !== undefined) { clip.speedRamp = p.speedRamp === null ? null : normSpeedRamp(p.speedRamp); mark('speedRamp'); }
  if (p.transitionIn) { clip.transitionIn = normTransition(p.transitionIn); mark('transitionIn'); }
  if (p.transitionOut) { clip.transitionOut = normTransition(p.transitionOut); mark('transitionOut'); }
  if (p.groupId !== undefined) { clip.groupId = p.groupId ? safeId(String(p.groupId)) : null; mark('groupId'); }
  if (p.depth !== undefined) { if (p.depth === null) delete clip.depth; else clip.depth = clamp(fin(p.depth), -10, 10); mark('depth'); }
  if (p.disabled !== undefined) { if (p.disabled) clip.disabled = true; else delete clip.disabled; mark('disabled'); }
  if (p.backdrop !== undefined) { const bd = normBackdrop(p.backdrop); if (bd) clip.backdrop = bd; else delete clip.backdrop; mark('backdrop'); }
  if (p.fill !== undefined) { const f = normFill(p.fill); if (f) clip.fill = f; else delete clip.fill; mark('fill'); }
  // câmera em torno do centro da tela (aproximações em clipe reenquadrado mantêm o rosto onde está)
  if (p.cameraAnchor !== undefined) { if (p.cameraAnchor === 'view') clip.cameraAnchor = 'view'; else delete clip.cameraAnchor; mark('cameraAnchor'); }
  if (p.regionBlur !== undefined) {
    // ajuste parcial (enabled, amount) mantém as regiões medidas; objeto com regions substitui
    const rb = p.regionBlur && typeof p.regionBlur === 'object' && !Array.isArray(p.regionBlur.regions) && clip.regionBlur ? normRegionBlur(p.regionBlur, clip.regionBlur) : normRegionBlur(p.regionBlur);
    if (rb && clip.mediaName && clip.type !== 'audio') clip.regionBlur = { ...rb, mediaName: rb.mediaName || clip.mediaName }; else delete clip.regionBlur;
    mark('regionBlur');
  }
  // desfoque de movimento por obturador e trajetória curva (src/engine/motion.js); null/false remove
  if (p.motionBlur !== undefined) { const mb = motionLib.normalizeBlur(p.motionBlur); if (mb) clip.motionBlur = mb; else delete clip.motionBlur; mark('motionBlur'); }
  if (p.motionPath !== undefined) { const mp = motionLib.normalizePath(p.motionPath); if (mp) clip.motionPath = mp; else delete clip.motionPath; mark('motionPath'); }
  if (p.subject !== undefined) {
    if (p.subject === null) delete clip.subject;
    else { const m = normMeta(p.subject, 1200); if (!m?.sourceClipId) throw new Error('subject.sourceClipId é obrigatório'); clip.subject = m; }
    mark('subject');
  }
  for (const k of ['fx', 'sfx', 'scene', 'syntheticVoice', 'overdub']) if (p[k] !== undefined) { const m = normMeta(p[k]); if (m === null) delete clip[k]; else if (m) clip[k] = m; mark(k); }
  if (p.freeze !== undefined && clip.mediaName && clip.mediaKind !== 'image') { if (p.freeze) { clip.freeze = true; clip.speed = 1; clip.speedRamp = null; } else delete clip.freeze; mark('freeze'); }
  // texto editado sem novos tempos de palavra: realinha as palavras existentes (mesma quantidade → mantém os tempos;
  // quantidade diferente → redistribui no mesmo intervalo, proporcional ao tamanho de cada palavra)
  if (p.text !== undefined && p.words === undefined && Array.isArray(clip.words) && clip.words.length) {
    const toks = clip.text.split(/\s+/).filter(Boolean);
    if (!toks.length) delete clip.words;
    else if (toks.length === clip.words.length) clip.words = clip.words.map((w, i) => ({ ...w, w: toks[i] }));
    else {
      const t0 = clip.words[0].t, t1 = Math.max(...clip.words.map(w => w.t + w.d));
      const total = toks.reduce((n, w) => n + w.length + 1, 0);
      let t = t0;
      clip.words = toks.map(w => { const d = round(((w.length + 1) / total) * (t1 - t0)); const o = { w, t: round(t), d: Math.max(0.05, d) }; t += d; return o; });
    }
    mark('words');
  }
  if ((p.words !== undefined || p.text !== undefined) && clip.sourceAnchor) delete clip.sourceAnchor;
  if (p.words !== undefined && (clip.type === 'caption' || clip.type === 'text')) { const w = normWords(p.words, clip.duration); if (w) clip.words = w; else delete clip.words; mark('words'); }
  if (clip.keyframes) {
    for (const [k, list] of Object.entries(clip.keyframes)) {
      clip.keyframes[k] = list.filter(kf => kf.t <= clip.duration + 0.001);
      if (!clip.keyframes[k].length) delete clip.keyframes[k];
    }
  }
  return changed;
}

/** Divide os keyframes de um clipe no instante local "offset" preservando os valores na fronteira. */
function splitKeyframes(clip, offset) {
  const first = {};
  const second = {};
  for (const [prop, list] of Object.entries(clip.keyframes || {})) {
    if (!list.length) continue;
    const boundary = Math.round(compositor.interpolateKeyframes(list, offset, list[0].v) * 10000) / 10000;
    const a = list.filter(k => k.t < offset - 0.0005).map(k => ({ ...k }));
    const b = list.filter(k => k.t > offset + 0.0005).map(k => ({ ...k, t: round(k.t - offset) }));
    if (a.length) { a.push({ t: round(offset), v: boundary, e: 'linear' }); first[prop] = a; }
    else first[prop] = [{ t: 0, v: boundary, e: 'linear' }];
    if (b.length) { b.unshift({ t: 0, v: boundary, e: list.filter(k => k.t <= offset + 0.0005).pop()?.e || 'linear' }); second[prop] = b; }
    else second[prop] = [{ t: 0, v: boundary, e: 'linear' }];
  }
  return [first, second];
}

function sliceRamp(clip, u0, u1) {
  const pts = clip.speedRamp?.points;
  if (!pts || pts.length < 2) return null;
  const w = clip.speedRamp.window || { from: 0, to: 1 };
  return { ...clone(clip.speedRamp), window: { from: w.from + u0 * (w.to - w.from), to: w.from + u1 * (w.to - w.from) } };
}

/** Divide um clipe em dois no instante absoluto da timeline (usado por split e freezeFrame). */
function splitClipAt(timeline, clip, at, newId) {
  const offset = round(at - clip.start);
  if (offset <= 1e-9 || offset >= clip.duration - 1e-9) {
    throw new Error(`Instante de corte (${at}s) deve estar dentro do clipe [${clip.start}s, ${round(clip.start + clip.duration)}s]`);
  }
  const second = clone(clip);
  second.id = safeId(newId) || uid('clip');
  second.start = round(clip.start + offset);
  second.duration = round(clip.duration - offset);
  second.inPoint = clip.freeze ? clip.inPoint : round(clip.inPoint + compositor.sourceOffset(clip, offset));
  const [kfA, kfB] = splitKeyframes(clip, offset);
  if (clip.speedRamp) {
    const u = offset / clip.duration;
    second.speedRamp = sliceRamp(clip, u, 1);
    clip.speedRamp = sliceRamp(clip, 0, u);
  }
  clip.keyframes = kfA;
  second.keyframes = kfB;
  clip.duration = offset;
  clip.transitionOut = normTransition();
  second.transitionIn = normTransition();
  if (clip.animation) { clip.animation = normAnimation({ out: { type: 'none' } }, clip.animation); second.animation = normAnimation({ in: { type: 'none' } }, second.animation); }
  if (clip.video) { second.video = { ...second.video, fadeIn: 0 }; clip.video = { ...clip.video, fadeOut: 0 }; }
  if (clip.audio) { second.audio = { ...second.audio, fadeIn: 0 }; clip.audio = { ...clip.audio, fadeOut: 0 }; }
  timeline.clips.push(second);
  if (clip.linkedAudioId) {
    const audio = timeline.clips.find(c => c.id === clip.linkedAudioId);
    if (audio && at > audio.start && at < audio.start + audio.duration) {
      const secondAudio = splitClipAt(timeline, audio, at, `${second.id}.aud`);
      secondAudio.linkedTo = second.id; second.linkedAudioId = secondAudio.id;
      if (audio.jlHandles) { audio.jlHandles.post = 0; secondAudio.jlHandles.pre = 0; }
    }
  }
  for (const cap of [...timeline.clips]) if (cap.sourceAnchor?.clipId === clip.id || (clip.linkedAudioId && cap.sourceAnchor?.clipId === clip.linkedAudioId)) {
    const target = cap.sourceAnchor.clipId === clip.id ? second.id : second.linkedAudioId;
    if (cap.start >= at - 1e-8) cap.sourceAnchor.clipId = target;
    else if (cap.start + cap.duration > at + 1e-8 && cap.words?.length) {
      const capB = clone(cap), local = at - cap.start;
      capB.id = uid('cap'); capB.start = at; capB.duration = cap.duration - local;
      const pairs = cap.words.map((w,i)=>({w, anchor:cap.sourceAnchor.words?.[i]}));
      const left = pairs.filter(({w})=>w.t + w.d/2 < local), right = pairs.filter(({w})=>w.t + w.d/2 >= local);
      cap.words = left.map(({w})=>w); cap.sourceAnchor.words = left.map(({anchor})=>anchor);
      capB.words = right.map(({w})=>({...w,t:Math.max(0,w.t-local)})); capB.sourceAnchor.words = right.map(({anchor})=>anchor);
      cap.duration = local; cap.sourceAnchor.end = compositor.sourceTime(clip, clip.duration);
      capB.sourceAnchor.clipId = target; capB.sourceAnchor.start = second.inPoint;
      cap.text = cap.words.map(w=>w.w).join(' '); capB.text = capB.words.map(w=>w.w).join(' ');
      if (capB.words.length) timeline.clips.push(capB);
    }
  }
  return second;
}

/**
 * Abre lugar para um clipe novo de `len` s em `at` na faixa `trackId`.
 * - ripple: empurra só os clipes da faixa que começam a partir de `at` (comportamento antigo).
 * - insert: divide o clipe da faixa que atravessa `at` e empurra tudo depois em todas as faixas
 *   desbloqueadas (e os marcadores), para a sincronia entre faixas não se perder.
 * - overwrite: divide nas duas bordas e remove o que fica dentro do trecho (com o áudio destacado).
 */
function makeRoom(timeline, trackId, at, len, mode) {
  const eps = 1e-6;
  const own = () => timeline.clips.filter(c => c.trackId === trackId && !c.linkedTo);
  if (mode === 'ripple') {
    for (const c of timeline.clips) if (c.trackId === trackId && c.start >= at - 0.0005) c.start = round(c.start + len);
    return;
  }
  for (const edge of mode === 'overwrite' ? [at, at + len] : [at]) {
    for (const c of own()) if (c.start < edge - eps && c.start + c.duration > edge + eps) splitClipAt(timeline, c, edge, uid('clip'));
  }
  if (mode === 'overwrite') {
    const gone = new Set(own().filter(c => c.start >= at - eps && c.start + c.duration <= at + len + eps).map(c => c.id));
    timeline.clips = timeline.clips.filter(c => !gone.has(c.id) && !(c.linkedTo && gone.has(c.linkedTo)));
    return;
  }
  const free = new Set(timeline.tracks.filter(t => !t.locked || t.id === trackId).map(t => t.id));
  const moved = new Set();
  for (const c of timeline.clips) if (free.has(c.trackId) && c.start >= at - 0.0005) { c.start = round(c.start + len); moved.add(c.id); }
  // áudio destacado acompanha o vídeo mesmo numa faixa bloqueada
  for (const c of timeline.clips) if (c.linkedTo && moved.has(c.linkedTo) && !moved.has(c.id)) c.start = round(c.start + len);
  for (const m of timeline.markers || []) if (m.time >= at - 0.0005) m.time = round(m.time + len);
}

let textMeasureCtx;
/** Contexto só para medir texto. Sem a biblioteca de canvas fica null e quem mede simplesmente não mede. */
function measureCtx() {
  if (textMeasureCtx === undefined) {
    try {
      const lib = require('@napi-rs/canvas');
      require('../fonts').registerBundledFonts(lib);
      textMeasureCtx = lib.createCanvas(8, 8).getContext('2d');
    } catch { textMeasureCtx = null; }
  }
  return textMeasureCtx;
}

/**
 * Depois de trocar o estilo das legendas (letra maior, caixa alta, área mais estreita), a que passou a ocupar três
 * linhas ou mais é dividida em duas ou mais, nas mesmas quebras de frase da geração e sem mexer no tempo das palavras.
 * Só divide legenda com tempo por palavra e texto igual ao das palavras: texto editado à mão fica como está.
 */
function refitCaptions(timeline, clips) {
  const ctx = measureCtx();
  if (!ctx) return 0;
  const segmenter = require('../speech/caption-segmenter');
  const plain = t => String(t || '').replace(/\s+/g, ' ').trim();
  let added = 0;
  for (const cap of clips) {
    if (!Array.isArray(cap.words) || cap.words.length < 2 || cap.locked) continue;
    if (plain(cap.words.map(w => w.w).join(' ')) !== plain(cap.text)) continue;
    const lines = text => compositor.layoutText(ctx, { type: 'caption', text, style: cap.style }, timeline).lines.length;
    if (lines(cap.text) <= 2) continue;
    const fit = (list, maxChars, depth) => segmenter.segmentWords(list, { maxChars }).flatMap(p =>
      depth < 3 && p.words.length > 1 && lines(p.text) > 2 ? fit(p.words, Math.max(8, Math.floor(p.text.length * 0.72)), depth + 1) : [p]);
    const parts = fit(cap.words.map(w => ({ word: w.w, start: cap.start + w.t, end: cap.start + w.t + w.d })), Math.max(8, Math.floor(plain(cap.text).length * 0.72)), 0);
    if (parts.length < 2) continue;
    const end = cap.start + cap.duration;
    const starts = parts.map((p, i) => (i ? Math.round(p.start * 1000) / 1000 : cap.start));
    if (starts.some((s, i) => (i && s < starts[i - 1] + 0.08) || s > end - 0.08)) continue;
    // o segmentador pode colar duas palavras numa; reparte as originais pelo tempo para nenhuma se perder
    const all = cap.words;
    let used = 0;
    const pieces = parts.map((p, i) => {
      const next = i === parts.length - 1 ? -1 : all.findIndex((w, k) => k >= used && cap.start + w.t + w.d / 2 >= parts[i + 1].start - 1e-6);
      const own = all.slice(used, next < 0 ? all.length : next);
      used += own.length;
      const from = starts[i], to = i === parts.length - 1 ? end : starts[i + 1];
      return { from, duration: Math.round((to - from) * 1000) / 1000, words: own.map(w => ({ ...w, t: Math.max(0, Math.round((cap.start + w.t - from) * 1000) / 1000) })) };
    });
    if (pieces.some(x => !x.words.length)) continue;
    const copies = pieces.map((x, i) => (i ? Object.assign(clone(cap), { id: uid('cap') }) : cap));
    pieces.forEach((x, i) => {
      const piece = copies[i];
      piece.start = x.from; piece.duration = x.duration; piece.words = x.words;
      piece.text = x.words.map(w => w.w).join(' ');
      delete piece.sourceAnchor; // o vínculo com a gravação é refeito a partir das palavras
      if (i) { timeline.clips.push(piece); added++; }
    });
  }
  return added;
}

/** Estilo de um preset de texto já na escala do projeto (desenhados para 1080p), com a marca do projeto por cima. */
function presetStyle(timeline, presetKey, withBrand = true) {
  const preset = TEXT_PRESETS[presetKey] || TEXT_PRESETS.minimal;
  const k = Math.min(timeline.settings.width, timeline.settings.height) / 1080;
  // marca do projeto (fonte, cores, caixa): entra entre o preset e o estilo pedido
  const brandStyle = withBrand ? require('../project/brand-kits').brandKits.styleFor(timeline, presetKey) : null;
  const { kinetic: brandKinetic, ...brandPlain } = brandStyle || {};
  const out = { ...preset.style, ...brandPlain, ...(brandKinetic ? { kinetic: { ...(preset.style.kinetic || {}), ...brandKinetic } } : {}), preset: presetKey };
  for (const key of ['fontSize', 'letterSpacing', 'bgPadding', 'bgRadius', 'strokeWidth', 'shadowBlur', 'shadowY']) {
    if (out[key]) out[key] = Math.round(out[key] * k * 100) / 100;
  }
  return out;
}

function maxDurationFor(clip) {
  if (!clip.mediaName || clip.freeze || clip.audio?.loop || !Number.isFinite(+clip.mediaDuration) || +clip.mediaDuration <= 0) return Infinity;
  if (clip.mediaKind === 'image') return Infinity;
  const speed = clip.speedRamp ? compositor.sourceSpan(clip) / Math.max(0.001, clip.duration) : (Number(clip.speed) || 1);
  return Math.max(1/240, (clip.mediaDuration - clip.inPoint) / speed);
}

/* ---------- Aparar: ripple, rolar, slip e slide ---------- */

const frameOf = timeline => 1 / (Number(timeline.settings?.fps) || 30);
const signedRound = v => Math.round((Number(v) || 0) * 1e9) / 1e9;

/** Quanto o início do clipe pode recuar na timeline (material da origem antes do ponto de entrada). */
function headRoom(clip) {
  if (!clip.mediaName || clip.mediaKind === 'image' || clip.freeze) return Infinity;
  const speed = clip.speedRamp ? compositor.speedAt(clip, 0) : (Number(clip.speed) || 1);
  return Math.max(0, (Number(clip.inPoint) || 0) / speed);
}
/** Quanto o fim do clipe pode avançar (material da origem depois do ponto de saída). */
const tailRoom = clip => Math.max(0, maxDurationFor(clip) - clip.duration);

/**
 * Desloca em `d` segundos o que começa a partir de `cutPoint`: os clipes da mesma faixa e, com sync,
 * os das outras faixas desbloqueadas e os marcadores. Áudio vinculado e legendas ancoradas seguem
 * o clipe de origem pelo syncLinks do engine.
 */
function rippleShift(timeline, clip, cutPoint, d, sync) {
  if (Math.abs(d) < 1e-9) return 0;
  const locked = new Set(timeline.tracks.filter(t => t.locked).map(t => t.id));
  let n = 0;
  for (const c of timeline.clips) {
    if (c.id === clip.id || c.linkedTo) continue;
    if (c.trackId !== clip.trackId && (!sync || locked.has(c.trackId))) continue;
    if (c.start >= cutPoint - 0.0005) { c.start = round(c.start + d); n++; }
  }
  if (sync && Array.isArray(timeline.markers)) for (const m of timeline.markers) if (m.time >= cutPoint - 0.0005) m.time = round(m.time + d);
  return n;
}

/** Intervalo [lo, hi] em que o corte entre `a` e o seguinte colado `b` pode rolar. */
function rollLimits(timeline, a, b) {
  const f = frameOf(timeline);
  return [Math.max(a.start + f, b.start - headRoom(b)), Math.min(a.start + a.duration + tailRoom(a), b.start + b.duration - f)];
}

/** Intervalo [lo, hi] do ponto de entrada no slip (a duração na timeline não muda). */
function slipLimits(clip) {
  const md = Number(clip.mediaDuration);
  const hi = Number.isFinite(md) && md > 0 && !clip.audio?.loop ? Math.max(0, md - compositor.sourceSpan(clip)) : Infinity;
  return [0, hi];
}

/**
 * Vizinhos colados e o deslocamento [lo, hi] permitido no slide. Lado sem vizinho colado: o clipe pode
 * andar até o clipe mais próximo (ou o zero), sem sobrepor.
 */
function slideLimits(timeline, clip) {
  const f = frameOf(timeline);
  const end = clip.start + clip.duration;
  const others = trackClips(timeline, clip.trackId, clip.id);
  const before = others.filter(o => o.start + o.duration <= clip.start + 0.045);
  const p = before[before.length - 1] || null;
  const n = others.find(o => o.start >= end - 0.045) || null;
  const prev = p && Math.abs(p.start + p.duration - clip.start) < 0.045 ? p : null;
  const next = n && Math.abs(n.start - end) < 0.045 ? n : null;
  let lo = -clip.start, hi = Infinity;
  if (prev) { lo = Math.max(lo, -(prev.duration - f)); hi = Math.min(hi, tailRoom(prev)); }
  else if (p) lo = Math.max(lo, p.start + p.duration - clip.start);
  if (next) { hi = Math.min(hi, next.duration - f); lo = Math.max(lo, -headRoom(next)); }
  else if (n) hi = Math.min(hi, n.start - end);
  return { prev, next, lo, hi };
}

/**
 * Executa uma operação estendida. Retorna a mensagem-resumo ou `undefined` quando o
 * tipo não é tratado aqui (o engine então reporta operação desconhecida).
 */
/** Primeira faixa de sobreposição livre no intervalo (cria uma nova quando todas estão ocupadas). */
function freeOverlayTrack(timeline, start, duration) {
  const end = start + duration;
  const free = t => !t.locked && !timeline.clips.some(c => c.trackId === t.id && c.start < end - 0.001 && c.start + c.duration > start + 0.001);
  const overlays = timeline.tracks.filter(t => t.type === 'overlay').sort((a, b) => b.index - a.index);
  const found = overlays.find(free);
  if (found) return found;
  const n = overlays.length + 1;
  const track = { id: uid('ov'), name: `Gráficos ${n}`, type: 'overlay', role: 'graphics', index: 0, muted: false, hidden: false, locked: false, volume: 1 };
  const ref = overlays[overlays.length - 1];
  // logo acima da sobreposição mais alta e abaixo de textos/legendas
  const at = ref ? ref.index : 2;
  for (const t of timeline.tracks) if (t.index >= at) t.index += 1;
  track.index = at;
  timeline.tracks.push(track);
  return track;
}

function normTheme(input = {}) {
  const t = graphicsLib.resolveTheme(input);
  const out = {};
  for (const k of Object.keys(input)) if (t[k] !== undefined && k in graphicsLib.DEFAULT_THEME) out[k] = t[k];
  return out;
}

/** Separa (uma vez) o áudio de um clipe de vídeo, guardando o vínculo para J/L-cuts e reedições. */
function detachLinked(timeline, clip) {
  let au = clip.linkedAudioId ? timeline.clips.find(c => c.id === clip.linkedAudioId) : null;
  if (au) return au;
  const end = clip.start + clip.duration;
  const span = 3; // folga para J/L-cuts sem colidir com outros clipes
  const busy = t => timeline.clips.some(c => c.trackId === t.id && c.id !== clip.id && !(c.linkedTo) && c.start < end + span && c.start + c.duration > clip.start - span);
  let track = timeline.tracks.find(t => t.id === 'a1' && !t.locked && !busy(t));
  if (!track) track = timeline.tracks.filter(t => t.type === 'audio' && !t.locked && (t.role === 'voice' || t.role === 'dialogue')).find(t => !busy(t));
  if (!track) track = ensureTrack(timeline, 'audio', 'adlg', 'Diálogo');
  au = {
    id: safeId(`${clip.id}.aud`) || uid('clip'), trackId: track.id, type: 'audio', mediaName: clip.mediaName, mediaKind: 'audio', mediaDuration: clip.mediaDuration,
    label: `${clip.label} (áudio)`, start: clip.start, duration: clip.duration, inPoint: clip.inPoint, speed: clip.speed, speedRamp: clone(clip.speedRamp || null),
    transform: clone(clip.transform), transitionIn: normTransition(), transitionOut: normTransition(),
    audio: { ...clone(clip.audio || {}), muted: false }, keyframes: clip.keyframes?.volume ? { volume: clone(clip.keyframes.volume) } : {},
    linkedTo: clip.id
  };
  if (clip.pass) au.pass = clip.pass;
  clip.audio = { ...(clip.audio || {}), muted: true };
  clip.linkedAudioId = au.id;
  if (clip.keyframes?.volume) delete clip.keyframes.volume;
  timeline.clips.push(au);
  return au;
}

/* ---------- Clipes compostos ---------- */

const COMPOUND_LIMIT = 400; // clipes dentro de um composto

/**
 * O que vira um composto a partir de uma seleção: os clipes (com o áudio vinculado aos vídeos escolhidos),
 * o trecho [start, end] e a faixa visual da frente, onde o composto entra. Usado pela operação e pelo serviço
 * (que antes grava a mixagem de som deste mesmo conjunto).
 */
function planCompound(timeline, clipIds) {
  const ids = new Set((Array.isArray(clipIds) ? clipIds : []).map(String));
  for (const c of timeline.clips) if (ids.has(c.id) && c.linkedAudioId) ids.add(c.linkedAudioId);
  for (const c of timeline.clips) if (ids.has(c.id) && c.linkedTo) ids.add(c.linkedTo);
  const clips = timeline.clips.filter(c => ids.has(c.id));
  if (clips.length < 2) throw new Error('Escolha pelo menos dois clipes para juntar num composto');
  if (clips.length > COMPOUND_LIMIT) throw new Error(`Clipes demais para um composto (${clips.length}; máximo ${COMPOUND_LIMIT})`);
  const trackOf = c => timeline.tracks.find(t => t.id === c.trackId);
  for (const c of clips) {
    const tr = trackOf(c);
    if (tr?.locked) throw new Error(`A faixa "${tr.name}" está bloqueada para edição`);
    if (c.type === 'caption') throw new Error('Legendas ficam fora do composto: tire-as da seleção');
  }
  const visual = clips.filter(c => isVisualTrack(trackOf(c)));
  if (!visual.length) throw new Error('O composto precisa de pelo menos um clipe de imagem (só áudio não vira composto)');
  const start = round(Math.min(...clips.map(c => c.start)));
  const end = round(Math.max(...clips.map(c => c.start + c.duration)));
  // Faixa do composto: a de vídeo mais à frente da seleção (menor índice = mais à frente), desde que nenhum clipe de
  // fora fique entre ela e a camada mais alta do conjunto no trecho (senão a ordem das camadas mudaria e a imagem
  // também); nesse caso, a faixa mais à frente da seleção, mesmo sendo de texto.
  const ids2 = new Set(clips.map(c => c.id));
  const visTracks = [...new Set(visual.map(trackOf).filter(Boolean))].sort((a, b) => a.index - b.index);
  const top = visTracks[0];
  const between = t => timeline.clips.some(o => !ids2.has(o.id) && o.start < end - 0.001 && o.start + o.duration > start + 0.001
    && (() => { const ot = trackOf(o); return ot && isVisualTrack(ot) && ot.index >= top.index && ot.index < t.index; })());
  const front = visTracks.find(t => (t.type === 'video' || t.type === 'overlay') && !between(t)) || top;
  const tracks = [...new Set(clips.map(c => c.trackId))].map(id => timeline.tracks.find(t => t.id === id)).filter(Boolean).sort((a, b) => a.index - b.index);
  return { clips, start, end, duration: round(end - start), front, tracks };
}

/** Timeline só com os clipes do composto, em tempo relativo ao início do trecho (mixagem e conteúdo do composto). */
function compoundContent(timeline, plan) {
  return {
    tracks: plan.tracks.map((t, i) => ({ ...clone(t), index: i, locked: false })),
    clips: plan.clips.map(c => ({ ...clone(c), start: round(c.start - plan.start), groupId: null }))
  };
}

/* ---------- Multicam ---------- */

// Um grupo multicam (timeline.multicams[id]) é uma lista de ângulos sincronizados: cada um é uma mídia com o
// deslocamento (offset) entre o tempo dela e o tempo do grupo (tempo da mídia = tempo do grupo + offset; o grupo
// usa o tempo do primeiro ângulo). Na timeline, cada trecho é um clipe de vídeo comum marcado com
// clip.multicam = { id, angle }: trocar de câmera troca a mídia e o inPoint mantendo o instante do grupo, então
// preview, exportação, cor, efeitos e cortes valem sem caminho especial. O som fica numa câmera só (clipe de áudio
// ligado a cada trecho, marcado com multicam.audio) ou segue a imagem (audio: 'follow').
const MULTICAM_ANGLES = 9;
const signed = v => Math.round((Number(v) || 0) * 1e6) / 1e6; // deslocamento entre câmeras: pode ser negativo
const mcGroup = (timeline, id) => (id && timeline.multicams ? timeline.multicams[id] : null) || null;
function mcAngleOf(mc, ref) {
  if (!mc) return null;
  const s = String(ref ?? '');
  return mc.angles.find(a => a.id === s) || (/^[1-9]$/.test(s) ? mc.angles[Number(s) - 1] : null) || mc.angles.find(a => a.mediaName === s) || null;
}
const mcLabel = (mc, angle) => `${mc.name} · ${angle.name}`.slice(0, 100);
const mcPieces = (timeline, id) => timeline.clips.filter(c => c.multicam && c.multicam.id === id && !c.multicam.audio);

/** Põe o som do grupo em cada trecho: uma câmera fixa (clipe de áudio ligado) ou o som de quem está na imagem. */
function mcApplyAudio(timeline, mc) {
  for (const clip of mcPieces(timeline, mc.id)) {
    const cur = mcAngleOf(mc, clip.multicam.angle);
    const linked = clip.linkedAudioId ? timeline.clips.find(c => c.id === clip.linkedAudioId) : null;
    if (mc.audio === 'follow' || !cur) {
      if (linked?.multicam?.audio) { timeline.clips = timeline.clips.filter(c => c.id !== linked.id); delete clip.linkedAudioId; }
      if (!clip.linkedAudioId) clip.audio = { ...(clip.audio || {}), muted: false };
      continue;
    }
    const src = mcAngleOf(mc, mc.audio);
    if (!src) continue;
    const speed = fin(clip.speed, 1) || 1;
    let inA = fin(clip.inPoint) - cur.offset + src.offset, start = clip.start, duration = clip.duration;
    if (inA < 0) { const lead = -inA / speed; start += lead; duration -= lead; inA = 0; }
    const room = (fin(src.mediaDuration, Infinity) - inA) / speed;
    if (room < duration) duration = room;
    if (!(duration > 0.04)) {
      // a câmera do som não cobre este trecho: fica sem som (em vez de tocar o som errado)
      if (linked) { timeline.clips = timeline.clips.filter(c => c.id !== linked.id); delete clip.linkedAudioId; }
      clip.audio = { ...(clip.audio || {}), muted: true };
      continue;
    }
    const au = detachLinked(timeline, clip);
    delete au.jlHandles;
    Object.assign(au, {
      mediaName: src.mediaName, mediaDuration: src.mediaDuration, label: `${mc.name} · som (${src.name})`.slice(0, 100),
      start: round(start), duration: round(duration), inPoint: round(inA), speed: clip.speed, multicam: { id: mc.id, angle: src.id, audio: true }
    });
    au.outPoint = round(au.inPoint + au.duration * speed);
  }
}

/** Dois trechos vizinhos da mesma câmera, contínuos e com o mesmo tratamento, voltam a ser um clipe só. */
function mcJoin(timeline, a, b) {
  if (!a || !b || a.id === b.id || a.trackId !== b.trackId || !a.multicam || !b.multicam) return false;
  if (a.multicam.id !== b.multicam.id || a.multicam.angle !== b.multicam.angle || a.multicam.audio || b.multicam.audio) return false;
  if (a.speedRamp || b.speedRamp || fin(a.speed, 1) !== fin(b.speed, 1) || a.mediaName !== b.mediaName) return false;
  if (Math.abs(a.start + a.duration - b.start) > 0.002 || Math.abs(fin(a.inPoint) + compositor.sourceSpan(a) - fin(b.inPoint)) > 0.002) return false;
  if (Object.keys(a.keyframes || {}).length || Object.keys(b.keyframes || {}).length) return false;
  if ((a.transitionOut?.type || 'none') !== 'none' || (b.transitionIn?.type || 'none') !== 'none') return false;
  const bare = c => { const o = clone(c); for (const k of ['id', 'start', 'duration', 'inPoint', 'outPoint', 'linkedAudioId', 'linkedTo', 'transitionIn', 'transitionOut', 'keyframes', 'label', 'jlHandles']) delete o[k]; if (o.audio) { delete o.audio.fadeIn; delete o.audio.fadeOut; } if (o.video) { delete o.video.fadeIn; delete o.video.fadeOut; } return JSON.stringify(o); };
  if (bare(a) !== bare(b)) return false;
  const auA = a.linkedAudioId ? timeline.clips.find(c => c.id === a.linkedAudioId) : null;
  const auB = b.linkedAudioId ? timeline.clips.find(c => c.id === b.linkedAudioId) : null;
  if (Boolean(auA) !== Boolean(auB)) return false;
  if (auA) {
    if (auA.trackId !== auB.trackId || auA.mediaName !== auB.mediaName || auA.jlHandles || auB.jlHandles || bare(auA) !== bare(auB)) return false;
    if (Math.abs(auA.start + auA.duration - auB.start) > 0.002 || Math.abs(fin(auA.inPoint) + compositor.sourceSpan(auA) - fin(auB.inPoint)) > 0.002) return false;
  }
  // nada mais na timeline pode apontar para o trecho que some (efeitos de profundidade, rastreio, pinos)
  const gone = [b.id, auB?.id].filter(Boolean);
  for (const c of timeline.clips) {
    if (c.id === b.id || c.id === auB?.id || c.id === a.id) continue;
    if (c.sourceAnchor && gone.includes(c.sourceAnchor.clipId)) continue;
    const text = JSON.stringify(c);
    if (gone.some(id => text.includes(`"${id}"`))) return false;
  }
  for (const c of timeline.clips) if (c.sourceAnchor && gone.includes(c.sourceAnchor.clipId)) c.sourceAnchor.clipId = c.sourceAnchor.clipId === b.id ? a.id : auA.id;
  a.duration = round(a.duration + b.duration); a.outPoint = round(fin(a.inPoint) + compositor.sourceSpan(a)); a.transitionOut = b.transitionOut;
  if (a.audio && b.audio) a.audio.fadeOut = b.audio.fadeOut;
  if (auA) { auA.duration = round(auA.duration + auB.duration); auA.outPoint = round(fin(auA.inPoint) + compositor.sourceSpan(auA)); if (auA.audio && auB.audio) auA.audio.fadeOut = auB.audio.fadeOut; }
  timeline.clips = timeline.clips.filter(c => !gone.includes(c.id));
  return true;
}

function executeExtendedOperation(engine, timeline, op) {
  switch (op.type) {
    case 'createMulticam': {
      const clip = findClip(timeline, op.clipId, 'multicam');
      assertUnlocked(timeline, clip);
      if (clip.type !== 'media' || !clip.mediaName || clip.compound || clip.mediaKind === 'image') throw new Error('O multicam começa de um clipe de vídeo');
      if (clip.multicam) throw new Error(`"${clip.id}" já faz parte de um multicam`);
      if (clip.speedRamp || clip.reversedFrom || clip.freeze) throw new Error('Tire a rampa de velocidade, o congelamento ou a inversão do clipe antes de criar o multicam');
      const list = (Array.isArray(op.angles) ? op.angles : []).slice(0, MULTICAM_ANGLES);
      const seen = new Set();
      const angles = [];
      for (const a of list) {
        const mediaName = String(a?.mediaName || '').replace(/[\\/]/g, '').slice(0, 200);
        if (!mediaName || seen.has(mediaName)) continue;
        seen.add(mediaName);
        const video = a.video !== false;
        const n = angles.filter(x => x.video).length + 1;
        angles.push({
          id: `a${angles.length + 1}`, name: String(a.name || (video ? `Câmera ${n}` : 'Som externo')).slice(0, 40), mediaName, video,
          mediaDuration: round(Math.max(0.05, fin(a.mediaDuration, 0))), mediaWidth: fin(a.mediaWidth, 0) || undefined, mediaHeight: fin(a.mediaHeight, 0) || undefined,
          offset: signed(a.offset), synced: ['audio', 'position', 'start', 'manual'].includes(a.synced) ? a.synced : 'position'
        });
      }
      if (angles.length < 2) throw new Error('O multicam precisa de pelo menos duas mídias diferentes');
      const first = angles[0];
      if (!first.video || first.mediaName !== clip.mediaName) throw new Error('A primeira câmera do multicam precisa ser a mídia do clipe');
      // o tempo do grupo é o tempo da primeira câmera
      for (const a of angles) a.offset = signed(a.offset - first.offset);
      first.offset = 0;
      const id = safeId(op.multicamId) || uid('mc');
      if (timeline.multicams?.[id]) throw new Error(`Já existe um multicam com o id ${id}`);
      const name = String(op.name || `Multicam ${Object.keys(timeline.multicams || {}).length + 1}`).slice(0, 60);
      const wanted = op.audio === 'follow' ? 'follow' : mcAngleOf({ angles }, op.audio)?.id || (angles.find(a => !a.video) || first).id;
      const mc = { id, name, audio: wanted, angles };
      timeline.multicams = { ...(timeline.multicams || {}), [id]: mc };
      const gone = new Set((Array.isArray(op.removeClipIds) ? op.removeClipIds : []).map(String));
      gone.delete(clip.id);
      for (const c of timeline.clips) if (gone.has(c.id)) assertUnlocked(timeline, c);
      for (const c of timeline.clips) if (c.linkedTo && gone.has(c.linkedTo)) gone.add(c.id);
      timeline.clips = timeline.clips.filter(c => !gone.has(c.id));
      clip.multicam = { id, angle: first.id };
      clip.label = mcLabel(mc, first);
      mcApplyAudio(timeline, mc);
      return `Multicam "${name}" (${id}) com ${angles.filter(a => a.video).length} câmeras${angles.some(a => !a.video) ? ' e som externo' : ''}; som: ${mc.audio === 'follow' ? 'segue a imagem' : mcAngleOf(mc, mc.audio).name}`;
    }

    // troca a câmera de um trecho; com "at" dentro do trecho, corta ali e troca dali em diante (corte ao vivo)
    case 'switchAngle': {
      const clip = findClip(timeline, op.clipId, 'trocar de câmera');
      assertUnlocked(timeline, clip);
      const mc = mcGroup(timeline, clip.multicam?.id);
      if (!mc || clip.multicam.audio) throw new Error(`"${clip.id}" não é um trecho de multicam`);
      const target = mcAngleOf(mc, op.angle);
      if (!target) throw new Error(`Câmera não encontrada: ${op.angle}`);
      if (!target.video) throw new Error(`"${target.name}" só tem som`);
      const cur = mcAngleOf(mc, clip.multicam.angle);
      if (!cur || clip.mediaName !== cur.mediaName || clip.reversedFrom || clip.cutoutOf || clip.stemOf || clip.freeze) throw new Error('Este trecho foi invertido, congelado ou teve a mídia trocada: volte ao normal antes de trocar de câmera');
      if (cur.id === target.id) return `"${clip.id}" já está na ${target.name}`;
      let piece = clip;
      const end = clip.start + clip.duration;
      if (op.at !== undefined && op.at !== null) {
        const at = round(op.at);
        if (at < clip.start - 0.02 || at > end - 0.02) throw new Error(`O instante ${at}s está fora do trecho`);
        if (at > clip.start + 0.02) piece = splitClipAt(timeline, clip, at, op.newClipId);
      }
      const delta = target.offset - cur.offset;
      const newIn = fin(piece.inPoint) + delta;
      if (newIn < -0.02) throw new Error(`A ${target.name} ainda não estava gravando neste ponto`);
      const span = compositor.sourceSpan(piece);
      const room = fin(target.mediaDuration, Infinity) - Math.max(0, newIn);
      let partial = false;
      if (room < span - 0.04) {
        // a câmera para antes do fim do trecho: troca só até onde ela tem imagem
        const local = piece.speedRamp ? 0 : room / (fin(piece.speed, 1) || 1);
        if (!(local > 0.1)) throw new Error(`A ${target.name} não tem imagem neste ponto`);
        splitClipAt(timeline, piece, round(piece.start + local));
        partial = true;
      }
      piece.mediaName = target.mediaName;
      piece.mediaDuration = target.mediaDuration;
      if (target.mediaWidth) piece.mediaWidth = target.mediaWidth;
      if (target.mediaHeight) piece.mediaHeight = target.mediaHeight;
      piece.inPoint = round(Math.max(0, newIn));
      piece.outPoint = round(piece.inPoint + compositor.sourceSpan(piece));
      piece.multicam = { id: mc.id, angle: target.id };
      piece.label = mcLabel(mc, target);
      // análises feitas na imagem da outra câmera não valem para esta
      delete piece.faceBlur;
      delete piece.objectMask;
      delete piece.regionBlur;
      if (piece.video?.stabilize) { piece.video = { ...piece.video }; delete piece.video.stabilize; }
      const linked = piece.linkedAudioId ? timeline.clips.find(c => c.id === piece.linkedAudioId) : null;
      if (mc.audio === 'follow') {
        // o som segue a imagem: o áudio separado deste trecho e as legendas presas a ele mudam junto
        if (linked && linked.mediaName === cur.mediaName && !linked.multicam?.audio) { linked.mediaName = target.mediaName; linked.mediaDuration = target.mediaDuration; linked.inPoint = round(Math.max(0, fin(linked.inPoint) + delta)); }
        for (const cap of timeline.clips) {
          const an = cap.sourceAnchor;
          if (!an || (an.clipId !== piece.id && an.clipId !== linked?.id)) continue;
          an.mediaName = target.mediaName; an.start += delta; an.end += delta;
          if (Array.isArray(an.words)) an.words = an.words.map(w => (w ? { start: w.start + delta, end: w.end + delta } : w));
        }
      }
      const order = trackClips(timeline, piece.trackId);
      const i = order.findIndex(c => c.id === piece.id);
      const next = order[i + 1], prev = order[i - 1];
      if (next) mcJoin(timeline, piece, next);
      if (prev) mcJoin(timeline, prev, piece);
      return `${target.name} a partir de ${piece.start}s${partial ? ' (até onde ela tem imagem)' : ''}`;
    }

    case 'setMulticam': {
      const mc = mcGroup(timeline, op.multicamId || timeline.clips.find(c => c.id === op.clipId)?.multicam?.id);
      if (!mc) throw new Error('Multicam não encontrado');
      const next = { ...mc, angles: mc.angles.map(a => ({ ...a })) };
      const done = [];
      if (op.name !== undefined && String(op.name).trim()) { next.name = String(op.name).trim().slice(0, 60); done.push('nome'); }
      for (const a of Array.isArray(op.angles) ? op.angles : []) {
        const t = mcAngleOf(next, a?.id ?? a?.angle);
        if (t && String(a.name || '').trim()) { t.name = String(a.name).trim().slice(0, 40); done.push(`${t.id} = ${t.name}`); }
        // acerto fino da sincronia: os trechos (e o som) desta câmera andam junto, para a cena continuar no lugar
        if (t && a.offset !== undefined && Number.isFinite(+a.offset)) {
          if (t.id === next.angles[0].id) throw new Error('A primeira câmera é a referência do grupo: acerte a sincronia das outras');
          const delta = signed(+a.offset - t.offset);
          if (Math.abs(delta) > 1e-6) {
            for (const c of timeline.clips) if (c.multicam?.id === mc.id && c.multicam.angle === t.id) { assertUnlocked(timeline, c); c.inPoint = round(fin(c.inPoint) + delta); c.outPoint = round(c.inPoint + compositor.sourceSpan(c)); }
            t.offset = signed(+a.offset); t.synced = 'manual';
            done.push(`${t.name} ${delta > 0 ? '+' : ''}${Math.round(delta * 1000)} ms`);
          }
        }
      }
      let audioChanged = false;
      if (op.audio !== undefined) {
        const wanted = op.audio === 'follow' ? 'follow' : mcAngleOf(next, op.audio)?.id;
        if (!wanted) throw new Error(`Câmera não encontrada para o som: ${op.audio}`);
        audioChanged = wanted !== mc.audio;
        next.audio = wanted;
      }
      timeline.multicams = { ...timeline.multicams, [mc.id]: next };
      for (const c of mcPieces(timeline, mc.id)) { assertUnlocked(timeline, c); const a = mcAngleOf(next, c.multicam.angle); if (a) c.label = mcLabel(next, a); }
      if (audioChanged) { mcApplyAudio(timeline, next); done.push(`som: ${next.audio === 'follow' ? 'segue a imagem' : mcAngleOf(next, next.audio).name}`); }
      else for (const c of timeline.clips) if (c.multicam?.id === mc.id && c.multicam.audio) { const a = mcAngleOf(next, c.multicam.angle); if (a) c.label = `${next.name} · som (${a.name})`.slice(0, 100); }
      return `Multicam "${next.name}": ${done.join(', ') || 'sem mudanças'}`;
    }

    // desfaz o grupo: os trechos ficam como estão (clipes comuns), só deixam de trocar de câmera
    case 'breakMulticam': {
      const mc = mcGroup(timeline, op.multicamId || timeline.clips.find(c => c.id === op.clipId)?.multicam?.id);
      if (!mc) throw new Error('Multicam não encontrado');
      let n = 0;
      for (const c of timeline.clips) if (c.multicam?.id === mc.id) { if (!c.multicam.audio) n++; delete c.multicam; }
      const rest = { ...timeline.multicams }; delete rest[mc.id];
      if (Object.keys(rest).length) timeline.multicams = rest; else delete timeline.multicams;
      return `Multicam "${mc.name}" desfeito: ${n} trecho(s) viraram clipes comuns`;
    }

    case 'createCompound': {
      const plan = planCompound(timeline, op.clipIds);
      const content = compoundContent(timeline, plan);
      const id = safeId(op.compoundId) || uid('cmp');
      if (timeline.compounds?.[id]) throw new Error(`Já existe um composto com o id ${id}`);
      const name = String(op.name || `Composto ${Object.keys(timeline.compounds || {}).length + 1}`).slice(0, 80);
      timeline.compounds = { ...(timeline.compounds || {}), [id]: { id, name, duration: plan.duration, tracks: content.tracks, clips: content.clips } };
      const removed = new Set(plan.clips.map(c => c.id));
      timeline.clips = timeline.clips.filter(c => !removed.has(c.id));
      // a faixa da frente ficou livre no trecho (os clipes dela saíram); se outro clipe ainda ocupa, vai para uma faixa livre
      const busy = t => timeline.clips.some(c => c.trackId === t.id && c.start < plan.end - 0.001 && c.start + c.duration > plan.start + 0.001);
      const track = !busy(plan.front) ? plan.front : freeOverlayTrack(timeline, plan.start, plan.duration);
      const W = fin(timeline.settings?.width, 1920), H = fin(timeline.settings?.height, 1080);
      const clip = {
        id: safeId(op.newClipId) || uid('clip'), trackId: track.id, type: 'media', compound: id,
        mediaName: op.mixdown ? String(op.mixdown).replace(/[\\/]/g, '').slice(0, 200) : null, mediaKind: 'video',
        mediaDuration: plan.duration, mediaWidth: W, mediaHeight: H, compositionId: null,
        label: name, start: plan.start, duration: plan.duration, inPoint: 0, outPoint: plan.duration, speed: 1,
        transform: { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1, cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, fit: 'contain' },
        transitionIn: normTransition(), transitionOut: normTransition(),
        audio: { volume: 1, muted: false, fadeIn: 0, fadeOut: 0, pan: 0, playDuringFreeze: false, muteOnSpeedRamp: false, preservePitch: true, loop: false, fitToVideo: false },
        style: {}, keyframes: {}, notes: ''
      };
      timeline.clips.push(clip);
      return `${plan.clips.length} clipes juntados no composto "${name}" (${clip.id}) de ${plan.start}s a ${plan.end}s`;
    }

    // conteúdo de um composto editado por dentro (compound-service.closeCompound): troca faixas e clipes, e os
    // clipes que o usam passam a mostrar o conteúdo novo, com a mixagem de som nova
    case 'updateCompound': {
      const id = String(op.compoundId || '');
      const data = timeline.compounds?.[id];
      if (!data) throw new Error(`Composto não encontrado: ${id}`);
      if (!Array.isArray(op.clips) || !op.clips.length || !Array.isArray(op.tracks)) throw new Error('O composto precisa de pelo menos um clipe');
      const duration = round(Math.max(0.05, fin(op.duration)));
      const before = data.duration;
      const extra = {};
      for (const [cid, d] of Object.entries(op.compounds && typeof op.compounds === 'object' ? op.compounds : {})) if (!timeline.compounds[cid] && d && Array.isArray(d.clips)) extra[cid] = clone(d);
      timeline.compounds = { ...timeline.compounds, ...extra, [id]: { ...data, duration, tracks: clone(op.tracks), clips: clone(op.clips) } };
      const mixdown = op.mixdown ? String(op.mixdown).replace(/[\\/]/g, '').slice(0, 200) : null;
      let users = 0;
      for (const c of timeline.clips) {
        if (c.compound !== id) continue;
        users++;
        const whole = fin(c.inPoint) < 0.001 && Math.abs(c.duration - before) < 0.02;
        if (mixdown) c.mediaName = mixdown;
        c.mediaDuration = duration;
        c.inPoint = round(Math.min(fin(c.inPoint), Math.max(0, duration - 0.05)));
        let len = Math.min(c.duration, round(duration - c.inPoint));
        // quem mostrava o composto inteiro acompanha o tamanho novo, até onde a faixa deixa
        if (whole && duration > c.duration) {
          const next = timeline.clips.filter(o => o.trackId === c.trackId && o.id !== c.id && o.start >= c.start + c.duration - 0.001).reduce((m, o) => Math.min(m, o.start), Infinity);
          len = round(Math.min(duration, next - c.start));
        }
        c.duration = round(Math.max(0.05, len));
        c.outPoint = round(c.inPoint + c.duration);
      }
      return `Composto "${data.name}" atualizado: ${op.clips.length} clipes, ${duration}s${users > 1 ? ` (usado em ${users} clipes)` : ''}`;
    }

    case 'breakCompound': {
      const clip = findClip(timeline, op.clipId, 'desfazer composto');
      const data = clip.compound ? timeline.compounds?.[clip.compound] : null;
      if (!data) throw new Error(`"${clip.id}" não é um clipe composto`);
      assertUnlocked(timeline, clip);
      if (clip.speedRamp || Math.abs(fin(clip.speed, 1) - 1) > 1e-6 || clip.reversedFrom) throw new Error('Volte a velocidade do composto para 1× antes de desfazê-lo');
      const in0 = fin(clip.inPoint), in1 = in0 + clip.duration, shift = clip.start - in0;
      const used = new Set(timeline.clips.map(c => c.id));
      // conteúdo recortado na janela que o composto mostra
      const tmp = { clips: clone(data.clips), tracks: clone(data.tracks) };
      for (const c of [...tmp.clips]) {
        if (c.start < in0 - 1e-6 && c.start + c.duration > in0 + 1e-6) {
          splitClipAt(tmp, c, in0, `${c.id}~r`);
        }
      }
      for (const c of [...tmp.clips]) {
        if (c.start < in1 - 1e-6 && c.start + c.duration > in1 + 1e-6) {
          splitClipAt(tmp, c, in1, `${c.id}~r`);
        }
      }
      const inside = tmp.clips.filter(c => c.start >= in0 - 1e-6 && c.start + c.duration <= in1 + 1e-6 && c.duration > 0.01);
      // cada faixa de dentro volta para a faixa de mesmo id (se livre no trecho) ou para uma nova, na mesma ordem
      const front = timeline.tracks.find(t => t.id === clip.trackId);
      timeline.clips = timeline.clips.filter(c => c.id !== clip.id);
      const freeFor = (t, list) => !t.locked && !timeline.clips.some(o => o.trackId === t.id && list.some(c => o.start < c.start + shift + c.duration - 0.001 && o.start + o.duration > c.start + shift + 0.001));
      const map = new Map();
      let insertAt = front ? front.index : 0;
      for (const st of [...tmp.tracks].sort((a, b) => a.index - b.index)) {
        const list = inside.filter(c => c.trackId === st.id);
        if (!list.length) continue;
        const isAudio = st.type === 'audio';
        let target = timeline.tracks.find(t => t.id === st.id && (t.type === 'audio') === isAudio && freeFor(t, list));
        if (!target && !isAudio && front && front.type !== 'audio' && freeFor(front, list) && ![...map.values()].includes(front)) target = front;
        if (!target) {
          target = { ...clone(st), id: uid(isAudio ? 'au' : 'v'), locked: false };
          if (isAudio) target.index = timeline.tracks.reduce((m, t) => Math.max(m, t.index), -1) + 1;
          else { for (const t of timeline.tracks) if (t.index >= insertAt) t.index += 1; target.index = insertAt; }
          timeline.tracks.push(target);
        }
        if (!isAudio) insertAt = target.index + 1;
        map.set(st.id, target);
      }
      const rename = new Map();
      for (const c of inside) {
        let nid = c.id;
        if (used.has(nid)) nid = uid('clip');
        used.add(nid); rename.set(c.id, nid);
      }
      for (const c of inside) {
        c.id = rename.get(c.id);
        c.trackId = map.get(c.trackId).id;
        c.start = round(c.start + shift);
        if (c.linkedAudioId) { if (rename.has(c.linkedAudioId)) c.linkedAudioId = rename.get(c.linkedAudioId); else delete c.linkedAudioId; }
        if (c.linkedTo) { if (rename.has(c.linkedTo)) c.linkedTo = rename.get(c.linkedTo); else delete c.linkedTo; }
        timeline.clips.push(c);
      }
      if (!timeline.clips.some(c => c.compound === clip.compound)) {
        const rest = { ...timeline.compounds }; delete rest[clip.compound];
        timeline.compounds = rest;
      }
      const lost = [clip.color && Object.keys(clip.color).length && 'cor', clip.effects?.length && 'efeitos', clip.mask && 'máscara',
        Object.keys(clip.keyframes || {}).length && 'animação', (clip.transform && (fin(clip.transform.scale, 1) !== 1 || fin(clip.transform.x) || fin(clip.transform.y) || fin(clip.transform.rotation))) && 'posição'].filter(Boolean);
      return `Composto "${data.name}" desfeito: ${inside.length} clipes de volta na timeline${lost.length ? ` (o ajuste do composto em ${lost.join(', ')} não passa para os clipes)` : ''}`;
    }

    case 'addText': {
      // legenda sem preset pedido usa o da marca (legenda simples ou destacada)
      const brandCaption = op.asCaption && !op.preset && timeline.brand?.captionPreset;
      const presetKey = TEXT_PRESETS[op.preset] ? op.preset : brandCaption && TEXT_PRESETS[brandCaption] ? brandCaption : (op.asCaption ? 'caption' : 'minimal');
      const preset = TEXT_PRESETS[presetKey];
      const isCaption = Boolean(op.asCaption) || op.clipType === 'caption';
      const track = op.trackId
        ? timeline.tracks.find(t => t.id === op.trackId)
        : isCaption ? ensureTrack(timeline, 'caption', 'cap1', 'Legendas') : ensureTrack(timeline, 'text', 'tx1', 'Texto');
      if (!track) throw new Error(`Faixa de destino não encontrada: ${op.trackId}`);
      if (!isVisualTrack(track)) throw new Error('Texto não pode ser inserido em faixa de áudio');
      if (track.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);
      const W = timeline.settings.width;
      const H = timeline.settings.height;
      const baseStyle = presetStyle(timeline, presetKey, op.brand !== false);
      const text = String(op.text ?? preset.text).slice(0, 2000);
      const clip = {
        id: safeId(op.clipId || op.id) || uid(isCaption ? 'cap' : 'txt'),
        trackId: track.id,
        type: isCaption ? 'caption' : 'text',
        mediaName: null,
        text,
        label: text.replace(/\s+/g, ' ').slice(0, 48) || 'Texto',
        start: round(op.start ?? 0),
        duration: Math.max(isCaption && op.exactDuration === true ? 1 / 240 : 0.1, round(op.duration ?? 4)),
        inPoint: 0,
        speed: 1,
        transform: { scale: 1, x: Math.round(preset.pos.x * W), y: Math.round((isCaption && op.brand !== false && timeline.brand?.captionY != null ? timeline.brand.captionY : preset.pos.y) * H), rotation: 0, opacity: 1, cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, fit: 'contain' },
        transitionIn: normTransition(),
        transitionOut: normTransition(),
        audio: { volume: 1, muted: true, fadeIn: 0, fadeOut: 0, pan: 0 },
        style: normStyle({ ...baseStyle, ...(op.style || {}) }),
        animation: normAnimation(op.animation || preset.animation),
        keyframes: {}
      };
      const words = normWords(op.words, clip.duration);
      if (words) clip.words = words;
      if (op.pass) clip.pass = String(op.pass).slice(0, 20);
      if (op.transform) applyClipPatch(clip, { transform: op.transform });
      if (op.backdrop) applyClipPatch(clip, { backdrop: op.backdrop });
      timeline.clips.push(clip);
      return `Texto "${clip.label}" (${clip.id}) adicionado em ${clip.start}s na faixa ${track.id}`;
    }

    case 'applyLayout': {
      const layout = String(op.layout || 'pip-bottom-right');
      const W = timeline.settings.width, H = timeline.settings.height;
      const ids = op.clipIds || [op.clipId];
      const pair = ['split-horizontal', 'split-vertical', 'presenter-screen', 'gameplay-webcam', 'demo-chart'].includes(layout);
      if (pair && ids.length !== 2) throw new Error('Este layout exige dois clipIds em ordem: principal e secundário.');
      if (!pair && !['full', 'pip-bottom-right', 'pip-bottom-left', 'pip-top-right', 'pip-top-left', 'split-left', 'split-right', 'split-top', 'split-bottom'].includes(layout)) throw new Error('Layout desconhecido');
      ids.forEach((id, i) => {
        const c = findClip(timeline, id, 'layout'); assertUnlocked(timeline, c);
        if (!c.mediaWidth || !c.mediaHeight || c.type === 'audio') throw new Error('Layout exige mídia visual com dimensões conhecidas.');
        let type = layout;
        if (pair) type = layout === 'gameplay-webcam' ? (i ? 'pip-bottom-right' : 'full') : layout === 'split-vertical' ? (i ? 'split-bottom' : 'split-top') : (i ? 'split-right' : 'split-left');
        const seam = clamp(fin(op.seam, 0.5), 0.2, 0.8), size = clamp(fin(op.size, 0.28), 0.1, 0.8), margin = clamp(fin(op.margin, 0.04), 0, 0.2);
        let R = { x: 0, y: 0, w: W, h: H };
        if (type.startsWith('pip-')) {
          const w = W * size, h = Math.min(H * 0.6, w * fin(op.aspectHeight, 9) / fin(op.aspectWidth, 16));
          R = { x: type.endsWith('left') ? W * margin : W * (1-margin) - w, y: type.includes('top') ? H * margin : H * (1-margin) - h, w, h };
        } else if (type === 'split-left') R.w = W * seam;
        else if (type === 'split-right') { R.x = W * seam; R.w = W * (1-seam); }
        else if (type === 'split-top') R.h = H * seam;
        else if (type === 'split-bottom') { R.y = H * seam; R.h = H * (1-seam); }
        const t = direction.layoutFraming('full-visual', { mw: c.mediaWidth, mh: c.mediaHeight, W, H, region: R, focus: op.focus, zoom: op.zoom });
        applyClipPatch(c, { transform: { cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, ...t }, video: { radius: type.startsWith('pip') ? fin(op.radius, 20) : 0, borderWidth: fin(op.borderWidth, type.startsWith('pip') ? 3 : 0), borderColor: op.borderColor || '#ffffff', shadow: fin(op.shadow, type.startsWith('pip') ? 18 : 0) }, ...(op.animation ? { animation: op.animation } : {}) });
        c.layout = { type, size, margin, seam };
      });
      return `Layout ${layout} aplicado a ${ids.length} clipe(s)`;
    }

    case 'setClip':
    case 'setClipProps': {
      const clip = findClip(timeline, op.clipId, 'edição de propriedades');
      assertUnlocked(timeline, clip);
      const props = op.props || op.properties || op.patch || op;
      const changed = applyClipPatch(clip, props);
      if (!changed.length && Object.keys(props).some(k => !['type', 'clipId', 'op', 'id'].includes(k))) throw new Error(`setClip em "${clip.id}": nenhuma propriedade reconhecida (use props/patch com transform, style, audio, color…)`);
      return `Propriedades atualizadas em "${clip.id}" (${changed.join(', ') || 'nenhuma'})`;
    }

    case 'setVolume': {
      const clip = findClip(timeline, op.clipId, 'ajuste de volume');
      const audio = {};
      for (const k of ['volume', 'muted', 'fadeIn', 'fadeOut', 'pan', 'playDuringFreeze', 'muteOnSpeedRamp']) if (op[k] !== undefined) audio[k] = op[k];
      applyClipPatch(clip, { audio });
      return `Áudio ajustado em "${clip.id}" (vol=${clip.audio.volume}, mute=${clip.audio.muted}, fadeIn=${clip.audio.fadeIn}s, fadeOut=${clip.audio.fadeOut}s)`;
    }

    case 'setSpeed': {
      const clip = findClip(timeline, op.clipId, 'velocidade');
      assertUnlocked(timeline, clip);
      if (clip.compound) throw new Error('Clipe composto toca em 1×: desfaça o composto para mudar a velocidade dos clipes');
      const before = clip.duration;
      applyClipPatch(clip, { speed: op.speed, keepDuration: op.keepDuration });
      if (op.ripple) for (const c of timeline.clips) if (c.trackId === clip.trackId && c.id !== clip.id && c.start >= clip.start + before - 1e-7) c.start = round(c.start + clip.duration - before);
      const max = maxDurationFor(clip);
      if (clip.duration > max) clip.duration = round(max);
      return `Velocidade de "${clip.id}" definida para ${clip.speed}x (duração ${clip.duration}s)`;
    }

    case 'setSpeedRamp': {
      const clip = findClip(timeline, op.clipId, 'rampa de velocidade');
      if (clip.compound) throw new Error('Clipe composto toca em 1×: desfaça o composto para mudar a velocidade dos clipes');
      if (!clip.mediaName || clip.mediaKind === 'image') throw new Error('Rampa de velocidade só se aplica a clipes de vídeo');
      assertUnlocked(timeline, clip);
      const sourceSpan = compositor.sourceSpan(clip), before = clip.duration;
      applyClipPatch(clip, { speedRamp: op.points ? { points: op.points, preset: op.preset } : (op.speedRamp ?? null) });
      if (!op.keepDuration) {
        clip.duration = round(sourceSpan / (compositor.sourceSpan(clip) / before));
        for (const list of Object.values(clip.keyframes || {})) for (const k of list) k.t *= clip.duration / before;
      }
      if (op.ripple) for (const c of timeline.clips) if (c.trackId === clip.trackId && c.id !== clip.id && c.start >= clip.start + before - 1e-7) c.start = round(c.start + clip.duration - before);
      const max = maxDurationFor(clip);
      if (clip.duration > max) clip.duration = round(max);
      return clip.speedRamp ? `Rampa de velocidade aplicada em "${clip.id}" (${clip.speedRamp.points.length} pontos)` : `Rampa de velocidade removida de "${clip.id}"`;
    }

    case 'setMask': {
      const clip = findClip(timeline, op.clipId, 'máscara');
      applyClipPatch(clip, { mask: op.mask === null || op.remove ? null : (op.mask || op) });
      return clip.mask ? `Máscara ${clip.mask.type} aplicada em "${clip.id}"` : `Máscara removida de "${clip.id}"`;
    }

    case 'setChromaKey': {
      const clip = findClip(timeline, op.clipId, 'chroma key');
      applyClipPatch(clip, { chromaKey: op.chromaKey === null || op.remove ? null : (op.chromaKey || op) });
      return clip.chromaKey ? `Chroma key (${clip.chromaKey.color}, tolerância ${clip.chromaKey.tolerance}) em "${clip.id}"` : `Chroma key removido de "${clip.id}"`;
    }

    case 'setBlend': {
      const clip = findClip(timeline, op.clipId, 'modo de mesclagem');
      applyClipPatch(clip, { blendMode: op.blendMode || op.mode, ...(op.opacity !== undefined ? { transform: { opacity: op.opacity } } : {}) });
      return `Mesclagem "${clip.blendMode}" aplicada em "${clip.id}"`;
    }

    case 'setEffects': {
      const clip = findClip(timeline, op.clipId, 'efeitos');
      assertUnlocked(timeline, clip);
      applyClipPatch(clip, { effects: op.effects, ...(op.color ? { color: op.color } : {}) });
      return `${(clip.effects || []).length} efeito(s) encadeado(s) em "${clip.id}"`;
    }

    case 'setColor': {
      const clip = findClip(timeline, op.clipId, 'cor');
      assertUnlocked(timeline, clip);
      if (clip.type === 'audio') throw new Error('Correção de cor só se aplica a clipes visuais');
      if (typeof op.enabled === 'boolean' && !op.color && !op.look && !op.reset && op.lut === undefined && colorPipeline.isLegacyColor(clip.color)) {
        clip.color = { ...(clip.color || {}), enabled: op.enabled };
        return `Correção de cor ${op.enabled ? 'ativada' : 'desativada'}`;
      }
      let base = op.reset ? colorPipeline.defaultColor() : colorPipeline.normalizeColor(clip.color || {});
      if (op.look) {
        const look = colorPipeline.getBuiltInLook(String(op.look));
        if (!look) throw new Error(`Look cinematográfico desconhecido: "${op.look}"`);
        base = colorPipeline.normalizeColor({ ...look.color, lookId: look.id });
      }
      const patch = {};
      if (op.color && typeof op.color === 'object') Object.assign(patch, op.color);
      for (const k of ['enabled', 'lookId', 'gamma', 'lift', 'gammaWheel', 'gain', 'curves', 'hsl', ...colorPipeline.COLOR_SLIDERS_100]) {
        if (op[k] !== undefined) patch[k] = op[k];
      }
      const rawLut = op.lut !== undefined ? op.lut : patch.lut;
      if (rawLut !== undefined) patch.lut = fillLut(timeline.projectId, rawLut, base.lut);
      clip.color = colorPipeline.normalizeColor(patch, base);
      if (op.reset && clip.keyframes) for (const key of Object.keys(clip.keyframes)) if (key.startsWith('color.')) delete clip.keyframes[key];
      return op.reset
        ? `Cor redefinida em "${clip.id}"`
        : `Correção de cor atualizada em "${clip.id}"${clip.color.lookId ? ` (look ${clip.color.lookId})` : ''}${clip.color.lut ? ` [LUT ${clip.color.lut.id} ${clip.color.lut.intensity}%]` : ''}`;
    }

    case 'duplicateClip': {
      const clip = findClip(timeline, op.clipId, 'duplicação');
      assertUnlocked(timeline, clip);
      const copy = clone(clip);
      copy.id = safeId(op.newClipId) || uid('clip');
      copy.groupId = null;
      if (op.trackId && timeline.tracks.some(t => t.id === op.trackId)) copy.trackId = op.trackId;
      if (op.start !== undefined) copy.start = round(op.start);
      else {
        copy.start = round(clip.start + clip.duration);
        for (const c of trackClips(timeline, copy.trackId)) {
          if (c.start >= copy.start - 0.0005) c.start = round(c.start + copy.duration);
        }
      }
      copy.transitionIn = normTransition();
      timeline.clips.push(copy);
      return `Clipe "${clip.id}" duplicado → "${copy.id}" em ${copy.start}s`;
    }

    case 'pasteClip': {
      // cola um clipe a partir de uma cópia serializada (área de transferência do editor ou de um agente)
      const src = op.clip;
      if (!src || typeof src !== 'object') throw new Error('Informe "clip" com os dados do clipe a colar');
      const track = timeline.tracks.find(t => t.id === (op.trackId || src.trackId));
      if (!track) throw new Error(`Faixa de destino não encontrada: ${op.trackId || src.trackId}`);
      if (track.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);
      const isAudio = src.type === 'audio';
      if (isAudio !== (track.type === 'audio')) throw new Error('Tipo de clipe incompatível com a faixa de destino');
      const copy = clone(src);
      copy.id = uid(src.type === 'text' ? 'txt' : src.type === 'caption' ? 'cap' : 'clip');
      copy.trackId = track.id;
      copy.type = ['media', 'audio', 'text', 'caption', 'composition', 'graphic', 'motion', 'adjustment'].includes(src.type) ? src.type : 'media';
      if (copy.type === 'graphic') copy.params = graphicsLib.normalizeParams(copy.component, copy.params || {});
      if (copy.type === 'adjustment') copy.adjustment = { intensity: clamp(fin(src.adjustment?.intensity, 100), 0, 100) };
      copy.start = round(op.start ?? src.start);
      copy.duration = Math.max(0.1, round(src.duration));
      copy.inPoint = round(src.inPoint);
      copy.groupId = null;
      delete copy.cut; // a colagem não mexe nos limites de um corte (o trecho dele inclui o que cair dentro)
      copy.mediaName = src.mediaName ? String(src.mediaName).replace(/[\\/]/g, '').slice(0, 200) : null;
      copy.transitionIn = normTransition();
      copy.transitionOut = normTransition(src.transitionOut?.auto ? {} : src.transitionOut);
      const kfs = copy.keyframes || {};
      copy.keyframes = {};
      for (const [prop, list] of Object.entries(kfs)) {
        if (compositor.isAnimatableProp ? compositor.isAnimatableProp(prop) : KEYFRAME_PROPS.includes(prop)) {
          const n = normKeyframeList(list, prop, copy.duration);
          if (n.length) copy.keyframes[prop] = n;
        }
      }
      applyClipPatch(copy, { transform: copy.transform || {}, audio: copy.audio || {}, video: copy.video || {}, color: copy.color || {}, style: copy.style || {}, animation: copy.animation || {}, blendMode: copy.blendMode || 'normal', effects: copy.effects || [], mask: copy.mask || null, chromaKey: copy.chromaKey || null, speedRamp: copy.speedRamp || null });
      timeline.clips.push(copy);
      return `Clipe colado em ${copy.start}s na faixa ${track.id} ("${copy.id}")`;
    }

    case 'setMusicFit': {
      // marca os segmentos de uma música ajustada ao vídeo (music-fit.js); null desfaz a marca
      const clip = findClip(timeline, op.clipId, 'ajuste da música');
      clip.musicFit = normMusicFit(op.musicFit);
      if (!clip.musicFit) delete clip.musicFit;
      return `"${clip.id}" ${clip.musicFit ? 'faz parte da música ajustada' : 'sem marca de ajuste'}`;
    }

    case 'setObjectMask': {
      // objectMask: objeto completo (análise nova) ou null (remove). Ajustes: enabled, mode, feather.
      const clip = findClip(timeline, op.clipId, 'máscara de objeto');
      assertUnlocked(timeline, clip);
      if (op.objectMask === null || op.remove) { delete clip.objectMask; return `Máscara de objeto removida de "${clip.id}"`; }
      if (clip.type === 'audio' || clip.type === 'text' || clip.type === 'caption' || !clip.mediaName) throw new Error('Máscara de objeto só se aplica a vídeo ou imagem');
      const patch = {};
      for (const k of ['enabled', 'mode', 'feather']) if (op[k] !== undefined) patch[k] = op[k];
      if (patch.mode !== undefined && !OBJECT_MASK_MODES.includes(patch.mode)) throw new Error(`Modo de máscara inválido: ${patch.mode} (use ${OBJECT_MASK_MODES.join(', ')})`);
      const next = op.objectMask && typeof op.objectMask === 'object' ? normObjectMask({ ...op.objectMask, ...patch }) : clip.objectMask ? normObjectMask(patch, clip.objectMask) : null;
      if (!next) throw new Error('Este clipe ainda não tem um objeto escolhido');
      clip.objectMask = next;
      const names = { isolate: 'só o objeto', remove: 'sem o objeto', object: 'efeitos no objeto', background: 'efeitos no fundo' };
      return next.enabled === false ? `Máscara de objeto desligada em "${clip.id}"` : `Máscara de objeto em "${clip.id}": ${names[next.mode]}`;
    }

    case 'setFaceBlur': {
      // faceBlur: objeto completo (análise nova) ou null (remove). Ajustes: enabled, style, amount, grow;
      // track { id, on } liga/desliga um rosto; all: true|false liga/desliga todos.
      const clip = findClip(timeline, op.clipId, 'desfoque de rostos');
      assertUnlocked(timeline, clip);
      if (op.faceBlur === null || op.remove) { delete clip.faceBlur; return `Rostos de "${clip.id}" sem desfoque`; }
      if (clip.type === 'audio' || clip.type === 'text' || clip.type === 'caption' || !clip.mediaName) throw new Error('Desfoque de rostos só se aplica a vídeo ou imagem');
      const patch = {};
      for (const k of ['enabled', 'style', 'amount', 'grow']) if (op[k] !== undefined) patch[k] = op[k];
      let next = op.faceBlur && typeof op.faceBlur === 'object' ? normFaceBlur({ ...op.faceBlur, ...patch }) : clip.faceBlur ? normFaceBlur(patch, clip.faceBlur) : null;
      if (!next) throw new Error('Este clipe ainda não tem rostos detectados');
      if (op.track && op.track.id) {
        const tr = next.tracks.find(t => t.id === String(op.track.id));
        if (!tr) throw new Error(`Rosto não encontrado: ${op.track.id}`);
        if (op.track.on !== undefined) tr.on = Boolean(op.track.on);
        if (op.track.label) tr.label = String(op.track.label).slice(0, 60);
      }
      if (typeof op.all === 'boolean') for (const tr of next.tracks) tr.on = op.all;
      clip.faceBlur = next;
      const on = next.tracks.filter(t => t.on).length;
      return next.enabled === false ? `Desfoque de rostos desligado em "${clip.id}"` : `${on} de ${next.tracks.length} rosto(s) desfocado(s) em "${clip.id}"`;
    }

    case 'setPin': {
      // clipe preso a um objeto do vídeo (motion-track.js): o caminho fica em analysis/tracks; os keyframes, no clipe.
      // pin: null solta (e limpa x/y, e a escala quando ela seguia o objeto)
      const clip = findClip(timeline, op.clipId, 'fixar no objeto');
      assertUnlocked(timeline, clip);
      const p = op.pin;
      if (!p || !p.trackId) {
        const had = clip.pin;
        delete clip.pin;
        if (had && op.clearKeyframes !== false && clip.keyframes) {
          for (const k of ['x', 'y', ...(had.followScale ? ['scale'] : [])]) delete clip.keyframes[k];
        }
        return `"${clip.id}" solto do objeto`;
      }
      const s = v => String(v || '').replace(/[^\w.-]/g, '').slice(0, 80);
      const n = (v, d) => Number.isFinite(+v) ? Math.round(+v * 1000) / 1000 : d;
      clip.pin = {
        trackId: s(p.trackId), hostClipId: p.hostClipId ? s(p.hostClipId) : null, label: p.label ? String(p.label).slice(0, 80) : null,
        followScale: Boolean(p.followScale), offset: Array.isArray(p.offset) ? p.offset.slice(0, 2).map(v => Math.round(Number(v) || 0)) : [0, 0],
        ...(p.followScale ? { baseScale: n(p.baseScale, 1) } : {}), refTime: n(p.refTime, 0),
        ...(Number.isFinite(+p.coverage) ? { coverage: n(p.coverage) } : {}), ...(Number.isFinite(+p.meanConf) ? { meanConf: n(p.meanConf) } : {})
      };
      return `"${clip.id}" preso ao objeto${clip.pin.label ? ` "${clip.pin.label}"` : ''}`;
    }

    case 'replaceClipSource': {
      // troca a mídia por trás do clipe mantendo posição, duração e tratamento (tocar ao contrário, reverse-clip.js)
      const clip = findClip(timeline, op.clipId, 'troca de mídia');
      assertUnlocked(timeline, clip);
      if (clip.compound) throw new Error('Clipe composto não troca de mídia: desfaça o composto antes');
      const name = String(op.mediaName || '').replace(/[\\/]/g, '').slice(0, 200);
      if (!name) throw new Error('Informe mediaName');
      clip.mediaName = name;
      clip.inPoint = round(op.inPoint);
      if (Number.isFinite(+op.mediaDuration) && +op.mediaDuration > 0) clip.mediaDuration = round(+op.mediaDuration);
      if ('cutoutOf' in op) {
        // fundo removido (cutout-service.js): a mídia nova tem alfa e cobre [srcStart, srcStart+duração] da original
        const co = op.cutoutOf;
        if (co?.mediaName) clip.cutoutOf = { mediaName: String(co.mediaName).replace(/[\\/]/g, '').slice(0, 200), srcStart: round(co.srcStart || 0), mediaDuration: Number.isFinite(+co.mediaDuration) ? round(+co.mediaDuration) : undefined };
        else delete clip.cutoutOf;
        return clip.cutoutOf ? `"${clip.id}" sem fundo` : `"${clip.id}" com o fundo original`;
      }
      if ('stemOf' in op) {
        // separar voz e música (stems-service.js): só o som muda; inverter continua valendo
        if (op.stemOf?.mediaName) clip.stemOf = { mediaName: String(op.stemOf.mediaName).replace(/[\\/]/g, '').slice(0, 200), part: op.stemOf.part === 'music' ? 'music' : 'voice' };
        else delete clip.stemOf;
        return clip.stemOf ? `"${clip.id}" toca só ${clip.stemOf.part === 'music' ? 'a música' : 'a voz'}` : `"${clip.id}" toca o som original`;
      }
      if ('cleanedFrom' in op) {
        // limpeza de imagem (clip-derive.js): a mídia nova cobre [inPoint, inPoint+span] da original, já tratada
        const v = op.cleanedFrom;
        if (v?.mediaName) clip.cleanedFrom = { mediaName: String(v.mediaName).replace(/[\/]/g, '').slice(0, 200), inPoint: round(v.inPoint || 0), span: round(v.span || 0), denoise: Math.max(0, Math.min(3, Math.round(+v.denoise || 0))), deflicker: v.deflicker === true, deband: v.deband === true, ...(Number.isFinite(+v.mediaDuration) && +v.mediaDuration > 0 ? { mediaDuration: round(+v.mediaDuration) } : {}) };
        else delete clip.cleanedFrom;
        return clip.cleanedFrom ? `"${clip.id}" com a imagem limpa` : `"${clip.id}" com a imagem original`;
      }
      if ('smoothFrom' in op) {
        // câmera lenta suave (clip-derive.js): a mídia nova já está na velocidade final; a duração na timeline não muda
        const v = op.smoothFrom;
        if (Number.isFinite(+op.speed) && +op.speed > 0) clip.speed = Math.max(0.1, Math.min(8, round(+op.speed)));
        if (v?.mediaName) clip.smoothFrom = { mediaName: String(v.mediaName).replace(/[\/]/g, '').slice(0, 200), inPoint: round(v.inPoint || 0), span: round(v.span || 0), speed: round(+v.speed || 1), ...(v.mode === 'blend' || v.mode === 'optical' ? { mode: v.mode } : {}), ...(Number.isFinite(+v.mediaDuration) && +v.mediaDuration > 0 ? { mediaDuration: round(+v.mediaDuration) } : {}) };
        else delete clip.smoothFrom;
        return clip.smoothFrom ? `"${clip.id}" em câmera lenta suave` : `"${clip.id}" sem o movimento suave`;
      }
      if (op.reversedFrom) {
        const rf = op.reversedFrom;
        clip.reversedFrom = { mediaName: String(rf.mediaName).replace(/[\\/]/g, '').slice(0, 200), inPoint: round(rf.inPoint), span: round(rf.span) };
      } else delete clip.reversedFrom;
      return clip.reversedFrom ? `"${clip.id}" toca ao contrário` : `"${clip.id}" toca normal`;
    }

    case 'deleteClips': {
      const ids = new Set(Array.isArray(op.clipIds) ? op.clipIds : []);
      if (!ids.size) throw new Error('Informe "clipIds" para exclusão');
      const removed = timeline.clips.filter(c => ids.has(c.id)).sort((a, b) => b.start - a.start);
      for (const r of removed) assertUnlocked(timeline, r);
      timeline.clips = timeline.clips.filter(c => !ids.has(c.id));
      if (op.ripple) {
        // sync (faixa principal magnética): o que começa depois do clipe removido anda nas outras faixas também
        const lockedTracks = new Set(timeline.tracks.filter(t => t.locked).map(t => t.id));
        for (const r of removed) {
          for (const c of timeline.clips) {
            if (c.trackId === r.trackId && c.start >= r.start - 0.0005) c.start = round(c.start - r.duration);
            else if (op.sync && c.trackId !== r.trackId && !c.linkedTo && !lockedTracks.has(c.trackId) && c.start >= r.start + r.duration - 0.0005) c.start = round(c.start - r.duration);
          }
          if (op.sync && Array.isArray(timeline.markers)) {
            for (const m of timeline.markers) if (m.time >= r.start + r.duration - 0.0005) m.time = round(m.time - r.duration);
          }
        }
      }
      return `${removed.length} clipe(s) removido(s)${op.ripple ? ' (ripple)' : ''}`;
    }

    case 'trimEdge': {
      const clip = findClip(timeline, op.clipId, 'trim');
      assertUnlocked(timeline, clip);
      const to = fin(op.to ?? op.time, NaN);
      if (!Number.isFinite(to)) throw new Error('Parâmetro "to" (instante na timeline) é obrigatório para trimEdge');
      const oldStart = clip.start;
      const oldEnd = clip.start + clip.duration;
      // ripple: fecha (ou abre) o espaço — o que vem depois do corte anda junto; sync leva as outras faixas e os marcadores
      const ripple = Boolean(op.ripple);
      if (op.edge === 'left') {
        const speed = clip.speedRamp ? compositor.speedAt(clip, 0) : (Number(clip.speed) || 1);
        const usesSource = clip.mediaName && clip.mediaKind !== 'image' && !clip.freeze;
        let delta = to - clip.start;
        delta = Math.min(delta, clip.duration - 1 / timeline.settings.fps);
        if (!ripple) delta = Math.max(delta, -clip.start); // com ripple o clipe não sai do lugar: o resto é empurrado
        if (usesSource) delta = Math.max(delta, -clip.inPoint / speed);
        const oldDuration = clip.duration;
        const sourceDelta = clip.speedRamp ? compositor.sourceOffset(clip, delta) : delta * speed;
        if (clip.speedRamp) clip.speedRamp = sliceRamp(clip, delta / oldDuration, 1);
        clip.start = round(clip.start + delta);
        if (usesSource) clip.inPoint = round(clip.inPoint + sourceDelta);
        clip.duration = round(oldEnd - clip.start);
        if (clip.keyframes) {
          for (const [k, list] of Object.entries(clip.keyframes)) {
            clip.keyframes[k] = list
              .filter(kf => kf.t - delta >= -0.001 && kf.t - delta <= clip.duration + 0.001)
              .map(kf => ({ ...kf, t: round(kf.t - delta) }));
            if (!clip.keyframes[k].length) delete clip.keyframes[k];
          }
        }
        if (ripple) {
          clip.start = round(oldStart);
          rippleShift(timeline, clip, oldStart + Math.max(0, delta), -delta, op.sync);
        }
      } else {
        const before = clip.duration;
        let dur = Math.max(1 / timeline.settings.fps, to - clip.start);
        dur = Math.min(dur, maxDurationFor(clip));
        if (clip.speedRamp) clip.speedRamp = sliceRamp(clip, 0, dur / before);
        clip.duration = round(dur);
        if (ripple) rippleShift(timeline, clip, oldEnd, clip.duration - before, op.sync);
        applyClipPatch(clip, {});
      }
      return `Trim${ripple ? ' ripple' : ''} (${op.edge === 'left' ? 'início' : 'fim'}) em "${clip.id}" → start=${clip.start}s, dur=${clip.duration}s`;
    }

    case 'rollEdit': {
      // Rolar: move o ponto de corte entre dois clipes colados; um encolhe, o outro cresce, nada mais anda.
      const a = findClip(timeline, op.clipId, 'rolar');
      assertUnlocked(timeline, a);
      const aEnd = a.start + a.duration;
      const b = timeline.clips.find(o => o.trackId === a.trackId && o.id !== a.id && Math.abs(o.start - aEnd) < 0.045);
      if (!b) throw new Error('Rolar exige um clipe colado logo depois deste, na mesma faixa');
      const to = fin(op.to ?? op.time, NaN);
      if (!Number.isFinite(to)) throw new Error('Parâmetro "to" (novo instante do corte) é obrigatório para rollEdit');
      const [lo, hi] = rollLimits(timeline, a, b);
      if (lo > hi) throw new Error('Não há material de sobra para rolar este corte');
      const t = round(Math.min(hi, Math.max(lo, to)));
      executeExtendedOperation(engine, timeline, { type: 'trimEdge', clipId: a.id, edge: 'right', to: t });
      executeExtendedOperation(engine, timeline, { type: 'trimEdge', clipId: b.id, edge: 'left', to: t });
      return `Corte rolado entre "${a.id}" e "${b.id}" para ${t}s`;
    }

    case 'slipClip': {
      // Slip: o clipe fica no lugar e com a mesma duração; muda o trecho da origem que aparece nele.
      const clip = findClip(timeline, op.clipId, 'slip');
      assertUnlocked(timeline, clip);
      if (!clip.mediaName || clip.mediaKind === 'image' || clip.freeze) throw new Error('Slip vale só para clipes de vídeo ou áudio');
      const target = Number.isFinite(+op.inPoint) ? +op.inPoint : clip.inPoint + fin(op.delta, NaN);
      if (!Number.isFinite(target)) throw new Error('Informe "delta" (segundos da origem) ou "inPoint" para slipClip');
      const [lo, hi] = slipLimits(clip);
      clip.inPoint = round(Math.min(hi, Math.max(lo, target)));
      return `Slip em "${clip.id}": origem a partir de ${clip.inPoint}s`;
    }

    case 'slideClip': {
      // Slide: o clipe anda entre os vizinhos; o anterior ajusta o fim e o seguinte o início, o total não muda.
      const clip = findClip(timeline, op.clipId, 'slide');
      assertUnlocked(timeline, clip);
      const want = Number.isFinite(+op.start) ? +op.start - clip.start : fin(op.delta, NaN);
      if (!Number.isFinite(want)) throw new Error('Informe "delta" ou "start" para slideClip');
      const { prev, next, lo, hi } = slideLimits(timeline, clip);
      const d = signedRound(Math.min(hi, Math.max(lo, want)));
      if (Math.abs(d) < 1e-6) return `Slide em "${clip.id}": sem espaço para deslizar`;
      const newStart = round(clip.start + d);
      if (prev) executeExtendedOperation(engine, timeline, { type: 'trimEdge', clipId: prev.id, edge: 'right', to: newStart });
      if (next) executeExtendedOperation(engine, timeline, { type: 'trimEdge', clipId: next.id, edge: 'left', to: round(newStart + clip.duration) });
      clip.start = newStart;
      return `Slide em "${clip.id}" → ${clip.start}s`;
    }

    case 'freezeFrame': {
      const clip = findClip(timeline, op.clipId, 'freeze frame');
      assertUnlocked(timeline, clip);
      if (!clip.mediaName || clip.mediaKind === 'image' || clip.type === 'audio') throw new Error('Freeze frame só se aplica a clipes de vídeo');
      const at = round(op.at ?? op.time);
      const dur = clamp(fin(op.duration, 2), 0.1, 60);
      const offset = at - clip.start;
      if (offset < 0 || offset > clip.duration) throw new Error('O instante do freeze deve estar dentro do clipe');
      const framePoint = round(clip.inPoint + compositor.sourceOffset(clip, offset));
      let insertAt = at;
      if (offset > 0.05 && offset < clip.duration - 0.05) splitClipAt(timeline, clip, at);
      else insertAt = offset <= 0.05 ? clip.start : round(clip.start + clip.duration);
      for (const c of trackClips(timeline, clip.trackId)) if (c.start >= insertAt - 0.0005) c.start = round(c.start + dur);
      const still = clone(clip);
      Object.assign(still, {
        id: uid('clip'), start: round(insertAt), duration: round(dur), inPoint: framePoint, freeze: true, speed: 1, speedRamp: null,
        keyframes: {}, transitionIn: normTransition(), transitionOut: normTransition(), label: `${clip.label} (congelado)`
      });
      still.audio = { ...clone(clip.audio || {}), playDuringFreeze: Boolean(op.playDuringFreeze ?? clip.audio?.playDuringFreeze ?? false) };
      timeline.clips.push(still);
      return `Freeze frame de ${dur}s inserido em ${insertAt}s (quadro de origem ${framePoint}s)`;
    }

    case 'detachAudio': {
      const clip = findClip(timeline, op.clipId, 'separar áudio');
      if (!clip.mediaName || clip.type === 'audio' || clip.mediaKind === 'image') throw new Error('Somente clipes de vídeo com áudio podem ter o áudio separado');
      const end = clip.start + clip.duration;
      let track = op.trackId ? timeline.tracks.find(t => t.id === op.trackId && t.type === 'audio') : null;
      if (!track) {
        track = timeline.tracks
          .filter(t => t.type === 'audio' && !t.locked)
          .sort((a, b) => a.index - b.index)
          .find(t => !timeline.clips.some(c => c.trackId === t.id && c.start < end && c.start + c.duration > clip.start));
      }
      if (!track) track = ensureTrack(timeline, 'audio', uid('a'), 'Áudio separado');
      const audioClip = {
        id: uid('clip'), trackId: track.id, type: 'audio', mediaName: clip.mediaName, mediaKind: 'audio', mediaDuration: clip.mediaDuration,
        label: `${clip.label} (áudio)`, start: clip.start, duration: clip.duration, inPoint: clip.inPoint, speed: clip.speed,
        speedRamp: null, transform: clone(clip.transform), transitionIn: normTransition(), transitionOut: normTransition(),
        audio: { ...clone(clip.audio || {}), muted: false }, keyframes: clip.keyframes?.volume ? { volume: clone(clip.keyframes.volume) } : {}
      };
      clip.audio = { ...(clip.audio || {}), muted: true };
      if (clip.keyframes?.volume) delete clip.keyframes.volume;
      timeline.clips.push(audioClip);
      return `Áudio de "${clip.id}" separado para a faixa ${track.id} ("${audioClip.id}")`;
    }

    case 'addTransition':
    case 'removeTransition': {
      let target = null;
      if (op.toClipId || op.clipId) target = findClip(timeline, op.toClipId || op.clipId, 'transição');
      else if (op.fromClipId) {
        const from = findClip(timeline, op.fromClipId, 'transição');
        target = timeline.clips.find(o => o.trackId === from.trackId && o.id !== from.id && Math.abs(from.start + from.duration - o.start) < 0.045);
        if (!target) throw new Error(`Não há clipe adjacente após "${from.id}" para receber a transição`);
      } else throw new Error('Informe "clipId" (clipe de entrada) ou "fromClipId"');
      assertUnlocked(timeline, target);
      const prev = adjacentPrev(timeline, target);
      if (op.type === 'removeTransition') {
        target.transitionIn = normTransition();
        if (prev && prev.transitionOut?.auto) prev.transitionOut = normTransition();
        return `Transição removida de "${target.id}"`;
      }
      const tr = normTransition({ type: op.transitionType || op.transition || op.kind || 'dissolve', duration: op.duration ?? 0.5 });
      if (tr.type !== 'none') tr.duration = round(Math.min(tr.duration, target.duration * 0.9));
      target.transitionIn = tr;
      if (prev) {
        if (tr.type === 'fade') prev.transitionOut = { type: 'fade', duration: round(Math.min(tr.duration, prev.duration * 0.9)), auto: true };
        else if (prev.transitionOut?.auto) prev.transitionOut = normTransition();
      }
      const overlap = OVERLAP_TRANSITIONS.includes(tr.type);
      return `Transição ${tr.type} (${tr.duration}s) aplicada na entrada de "${target.id}"${overlap && !prev ? ' — sem clipe anterior adjacente, entra sobre o fundo' : ''}`;
    }

    case 'setKeyframe': {
      const clip = findClip(timeline, op.clipId, 'keyframe');
      assertUnlocked(timeline, clip);
      const prop = op.property || op.prop;
      const okProp = compositor.isAnimatableProp ? compositor.isAnimatableProp(prop) : KEYFRAME_PROPS.includes(prop);
      if (!okProp) throw new Error(`Propriedade não animável: "${prop}".`);
      const t = op.time !== undefined ? fin(op.time) - clip.start : fin(op.t);
      if (!clip.keyframes) clip.keyframes = {};
      const merged = [...(clip.keyframes[prop] || []).filter(k => Math.abs(k.t - t) > 0.02), { t, v: op.value ?? op.v, e: op.easing || op.e }];
      clip.keyframes[prop] = normKeyframeList(merged, prop, clip.duration);
      return `Keyframe de ${prop} em "${clip.id}" @ ${round(clamp(t, 0, clip.duration))}s = ${op.value ?? op.v}`;
    }

    case 'removeKeyframe': {
      const clip = findClip(timeline, op.clipId, 'keyframe');
      assertUnlocked(timeline, clip);
      const prop = op.property || op.prop;
      const list = clip.keyframes?.[prop];
      if (!list || !list.length) throw new Error(`O clipe "${clip.id}" não possui keyframes de ${prop}`);
      let idx = Number.isInteger(op.index) ? op.index : -1;
      if (idx < 0) {
        const t = op.time !== undefined ? fin(op.time) - clip.start : fin(op.t);
        idx = list.reduce((best, k, i) => (Math.abs(k.t - t) < Math.abs(list[best].t - t) ? i : best), 0);
      }
      if (!list[idx]) throw new Error('Keyframe não encontrado');
      list.splice(idx, 1);
      if (!list.length) delete clip.keyframes[prop];
      return `Keyframe de ${prop} removido de "${clip.id}"`;
    }

    case 'moveKeyframe': {
      const clip = findClip(timeline, op.clipId, 'keyframe');
      assertUnlocked(timeline, clip);
      const prop = op.property || op.prop;
      const list = clip.keyframes?.[prop];
      if (!list || !list[op.index]) throw new Error('Keyframe não encontrado');
      const k = list[op.index];
      const next = { ...k };
      if (op.newT !== undefined || op.newTime !== undefined) next.t = op.newTime !== undefined ? fin(op.newTime) - clip.start : fin(op.newT);
      if (op.value !== undefined) next.v = op.value;
      if (op.easing) next.e = op.easing;
      list.splice(op.index, 1);
      clip.keyframes[prop] = normKeyframeList([...list.filter(o => Math.abs(o.t - next.t) > 0.0005), next], prop, clip.duration);
      return `Keyframe de ${prop} movido em "${clip.id}" → ${round(clamp(next.t, 0, clip.duration))}s`;
    }

    case 'applyKeyframes': {
      const clip = findClip(timeline, op.clipId, 'keyframes');
      assertUnlocked(timeline, clip);
      const input = op.keyframes || {};
      if (!clip.keyframes || op.replace) clip.keyframes = {};
      let total = 0;
      for (const [prop, list] of Object.entries(input)) {
        const okProp = compositor.isAnimatableProp ? compositor.isAnimatableProp(prop) : KEYFRAME_PROPS.includes(prop);
        if (!okProp) throw new Error(`Propriedade não animável: "${prop}"`);
        const base = op.replace || op.replaceProperty !== false ? [] : (clip.keyframes[prop] || []);
        const norm = normKeyframeList([...base, ...(Array.isArray(list) ? list : [])], prop, clip.duration);
        if (norm.length) clip.keyframes[prop] = norm; else delete clip.keyframes[prop];
        total += norm.length;
      }
      return `${total} keyframe(s) aplicados em "${clip.id}" (${Object.keys(input).join(', ')})`;
    }

    case 'setCamera': {
      const clip = findClip(timeline, op.clipId, 'câmera');
      assertUnlocked(timeline, clip);
      if (clip.type === 'audio' || (!clip.mediaName && !clip.graphic)) throw new Error('Selecione um clipe de imagem, vídeo ou composição');
      const spec = op.camera || {};
      const { width, height } = timeline.settings;
      const channels = Object.keys(directorCamera.FIELDS).map(k => `camera.${k}`);
      if (spec.reset) {
        for (const key of channels) if (clip.keyframes) delete clip.keyframes[key];
        return `Movimento de câmera removido de ${clip.label || clip.id}`;
      }
      const write = (target, keys) => executeExtendedOperation(engine, timeline, {
        type: 'applyKeyframes', clipId: target.id, keyframes: keys, replaceProperty: spec.merge !== true
      });
      if (spec.savedPresetId) {
        write(clip, require('./camera-presets').keys(timeline.projectId, spec.savedPresetId, spec, clip, timeline.settings));
        return `Movimento salvo aplicado em ${clip.label || clip.id}`;
      }
      if (spec.trackId) {
        const track = require('../vision/motion-track').motionTrack.load(timeline.projectId, spec.trackId);
        if (!track || track.mediaName !== clip.mediaName) throw new Error('Selecione um rastreamento da mídia deste clipe');
        if (clip.subject) throw new Error('Tracking de câmera exige o clipe da mídia original');
        const [w, h] = track.grid;
        const fit = clip.transform?.fit;
        const k = fit === 'cover' ? Math.max(width / w, height / h) : Math.min(width / w, height / h);
        const bw = fit === 'fill' ? width : w * k, bh = fit === 'fill' ? height : h * k;
        const zoom = clamp(fin(spec.zoom, 1.22), 1, 3);
        const strength = clamp(fin(spec.intensity, 100) / 100, 0, 1);
        const factor = 1 + (zoom - 1) * strength;
        const x = clamp(fin(spec.target?.x, 0.5), 0, 1), y = clamp(fin(spec.target?.y, 0.5), 0, 1);
        const usable = track.samples.filter(s => !s.weak && s.conf >= 0.55 && s.t >= compositor.sourceTime(clip, 0) && s.t <= compositor.sourceTime(clip, clip.duration));
        if (usable.length < 2) throw new Error('O rastreamento não tem amostras confiáveis suficientes no clipe');
        const step = Math.max(1, Math.ceil(usable.length / 190));
        const samples = usable.filter((_, i) => i % step === 0 || i === usable.length - 1);
        const keys = { 'camera.panX': [], 'camera.panY': [], 'camera.zoom': [] };
        for (const [i, s] of samples.entries()) {
          const t = compositor.localTimeForSource(clip, s.t);
          const st = compositor.evalState(timeline, { clip, localT: t }, false);
          const angle = st.rotation * Math.PI / 180;
          const scale = st.scale * st.sm * factor;
          const ug = (s.x + s.w / 2 - 0.5) * bw * scale, vg = (s.y + s.h / 2 - 0.5) * bh * scale;
          const dx = (x - 0.5) * width - st.x - st.dx - (ug * Math.cos(angle) - vg * Math.sin(angle));
          const dy = (y - 0.5) * height - st.y - st.dy - (ug * Math.sin(angle) + vg * Math.cos(angle));
          // Restrict camera offsets to the available overscan. Loss of confidence holds the last reliable frame.
          const maxX = Math.max(0, (bw * scale - width) / 2), maxY = Math.max(0, (bh * scale - height) / 2);
          const e = (samples[i + 1]?.t ?? s.t) - s.t > Math.max(0.22, step * 2 / track.fps) ? 'hold' : 'linear';
          keys['camera.panX'].push({ t, v: clamp(dx * strength, -maxX, maxX), e });
          keys['camera.panY'].push({ t, v: clamp(dy * strength, -maxY, maxY), e });
          keys['camera.zoom'].push({ t, v: factor, e });
        }
        write(clip, keys);
        return `Câmera segue ${track.label || track.id} em ${clip.label || clip.id}`;
      }
      if (spec.depthPreset) {
        if (!Object.hasOwn(directorCamera.DEPTH, spec.depthPreset)) throw new Error('Movimento de profundidade desconhecido');
        const preset = directorCamera.DEPTH[spec.depthPreset];
        if (!clip.subject) throw new Error('Selecione o clipe de recorte do apresentador');
        const bg = findClip(timeline, spec.backgroundClipId, 'fundo de câmera');
        const src = findClip(timeline, clip.subject.sourceClipId, 'fonte do recorte');
        assertUnlocked(timeline, bg);
        if (!bg.mediaName || bg.subject || bg.disabled || bg.mediaName === src.mediaName) throw new Error('Use uma mídia de fundo independente e visível, sem o sujeito gravado');
        const from = Math.max(clip.start, bg.start), to = Math.min(clip.start + clip.duration, bg.start + bg.duration);
        if (to - from < 0.12) throw new Error('O fundo e o recorte devem se sobrepor na timeline');
        const stack = compositor.collectLayers(timeline, from + 0.01).map(l => l.clip.id);
        if (!stack.includes(bg.id) || stack.indexOf(bg.id) >= stack.indexOf(clip.id) || stack.indexOf(src.id) > stack.indexOf(bg.id)) throw new Error('Coloque o fundo atrás do recorte e à frente da fonte original, ou oculte a faixa da fonte');
        const start = Math.min(to - 0.04, from + Math.max(0, fin(spec.start)));
        const duration = clamp(fin(spec.duration, to - start), 0.04, to - start);
        for (const [target, pair] of [[clip, preset.foreground], [bg, preset.background]]) {
          write(target, directorCamera.curves({ start: start - target.start, duration, intensity: spec.intensity, easing: spec.easing, from: pair[0], to: pair[1] }, target.duration, width, height));
        }
        return `Câmera 2,5D: ${preset.label}`;
      }
      write(clip, directorCamera.curves(spec, clip.duration, width, height));
      return `Câmera aplicada em ${clip.label || clip.id}`;
    }

    case 'clearKeyframes': {
      const clip = findClip(timeline, op.clipId, 'keyframes');
      assertUnlocked(timeline, clip);
      const prop = op.property || op.prop;
      const many = Array.isArray(op.properties) ? op.properties : null;
      if (many) { for (const p of many) if (clip.keyframes) delete clip.keyframes[p]; }
      else if (prop) { if (clip.keyframes) delete clip.keyframes[prop]; } else clip.keyframes = {};
      return `Keyframes ${prop ? 'de ' + prop + ' ' : ''}removidos de "${clip.id}"`;
    }

    case 'groupClips': {
      const ids = Array.isArray(op.clipIds) ? op.clipIds : [];
      if (ids.length < 2) throw new Error('Selecione ao menos dois clipes para agrupar');
      const gid = safeId(op.groupId) || uid('grp');
      let n = 0;
      for (const c of timeline.clips) if (ids.includes(c.id)) { c.groupId = gid; n++; }
      return `${n} clipes agrupados (${gid})`;
    }

    case 'ungroupClips': {
      const ids = Array.isArray(op.clipIds) ? op.clipIds : [];
      const groups = new Set(timeline.clips.filter(c => ids.includes(c.id) && c.groupId).map(c => c.groupId));
      if (op.groupId) groups.add(op.groupId);
      let n = 0;
      for (const c of timeline.clips) if (c.groupId && groups.has(c.groupId)) { c.groupId = null; n++; }
      return `${n} clipes desagrupados`;
    }

    case 'removeTrack': {
      const idx = timeline.tracks.findIndex(t => t.id === op.trackId);
      if (idx === -1) throw new Error(`Faixa não encontrada: ${op.trackId}`);
      const has = timeline.clips.some(c => c.trackId === op.trackId);
      if (has && !op.force) throw new Error('A faixa possui clipes. Use force=true para remover junto com os clipes.');
      timeline.clips = timeline.clips.filter(c => c.trackId !== op.trackId);
      timeline.tracks.splice(idx, 1);
      timeline.tracks.sort((a, b) => a.index - b.index).forEach((t, i) => { t.index = i; });
      return `Faixa "${op.trackId}" removida`;
    }

    case 'reorderTrack': {
      const ordered = [...timeline.tracks].sort((a, b) => a.index - b.index);
      const curIdx = ordered.findIndex(t => t.id === op.trackId);
      if (curIdx === -1) throw new Error(`Faixa não encontrada: ${op.trackId}`);
      let targetIdx = curIdx;
      if (Number.isInteger(op.index)) targetIdx = clamp(op.index, 0, ordered.length - 1);
      else if (op.direction === 'up') targetIdx = Math.max(0, curIdx - 1);
      else if (op.direction === 'down') targetIdx = Math.min(ordered.length - 1, curIdx + 1);
      const [moved] = ordered.splice(curIdx, 1);
      ordered.splice(targetIdx, 0, moved);
      ordered.forEach((t, i) => { t.index = i; });
      return `Faixa "${moved.name}" movida para posição ${targetIdx + 1}`;
    }

    case 'addAdjustmentLayer': {
      let track = op.trackId ? timeline.tracks.find(t => t.id === op.trackId) : null;
      if (op.trackId && !track) throw new Error(`Faixa de destino não encontrada: ${op.trackId}`);
      if (track && !isVisualTrack(track)) throw new Error('Camada de ajuste não pode ir para faixa de áudio');
      if (!track) {
        track = timeline.tracks.find(t => t.type === 'adjustment' && !t.locked);
        if (!track) {
          // Insere acima de ov1/v2/v1 e abaixo de tx1/cap1 para afetar vídeo/overlays sem cobrir legendas por padrão
          const overlays = timeline.tracks.filter(t => t.type === 'overlay' || t.type === 'video').sort((a, b) => a.index - b.index);
          const insertAt = overlays.length ? overlays[0].index : 2;
          for (const t of timeline.tracks) if (t.index >= insertAt) t.index += 1;
          track = { id: safeId(op.trackId) || 'adj1', name: 'Camada de Ajuste', type: 'adjustment', role: 'adjustment', index: insertAt, muted: false, hidden: false, locked: false, volume: 1.0 };
          timeline.tracks.push(track);
        }
      }
      if (track.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);
      const start = round(op.start ?? 0);
      const defaultDur = timeline.duration > 0.2 ? Math.max(0.5, timeline.duration - start) : 5;
      const duration = Math.max(0.1, round(op.duration ?? defaultDur));
      let initColor = colorPipeline.defaultColor();
      if (op.look) {
        const lk = colorPipeline.getBuiltInLook(String(op.look));
        if (!lk) throw new Error(`Look cinematográfico desconhecido: "${op.look}"`);
        initColor = colorPipeline.normalizeColor({ ...lk.color, lookId: lk.id });
      }
      if (op.color) initColor = colorPipeline.normalizeColor(op.color, initColor);
      const lut = op.lut !== undefined ? op.lut : op.color?.lut;
      if (lut !== undefined) initColor = colorPipeline.normalizeColor({ lut: fillLut(timeline.projectId, lut, initColor.lut) }, initColor);

      const clip = {
        id: safeId(op.clipId || op.id) || uid('adj'),
        trackId: track.id,
        type: 'adjustment',
        mediaName: null,
        label: String(op.label || op.name || (op.look ? `Ajuste · ${op.look}` : 'Camada de Ajuste')).slice(0, 100),
        start,
        duration,
        inPoint: 0,
        speed: 1,
        transform: { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1, cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, fit: 'contain' },
        transitionIn: normTransition(),
        transitionOut: normTransition(),
        audio: { volume: 1, muted: true, fadeIn: 0, fadeOut: 0, pan: 0 },
        adjustment: { intensity: clamp(fin(op.intensity, 100), 0, 100) },
        color: initColor,
        effects: normEffects(op.effects || []),
        blendMode: BLEND_MODES.includes(op.blendMode) ? op.blendMode : 'normal',
        mask: op.mask ? normMask(op.mask) : null,
        video: op.video ? { fadeIn: clamp(fin(op.video.fadeIn), 0, 30), fadeOut: clamp(fin(op.video.fadeOut), 0, 30), borderWidth: 0, borderColor: '#ffffff', radius: 0, shadow: 0 } : undefined,
        keyframes: {},
        notes: String(op.notes || '').slice(0, 300)
      };
      if (op.disabled) clip.disabled = true;
      timeline.clips.push(clip);
      return `Camada de Ajuste "${clip.label}" (${clip.id}) adicionada em ${clip.start}s por ${clip.duration}s na faixa ${track.id}`;
    }

    case 'setAdjustment': {
      const clip = findClip(timeline, op.clipId, 'camada de ajuste');
      assertUnlocked(timeline, clip);
      if (clip.type !== 'adjustment') throw new Error('O clipe selecionado não é uma camada de ajuste');
      const patch = {};
      if (op.intensity !== undefined) patch.adjustment = { intensity: op.intensity };
      if (op.adjustment) patch.adjustment = op.adjustment;
      if (op.color !== undefined) patch.color = op.color;
      if (op.effects !== undefined) patch.effects = op.effects;
      if (op.mask !== undefined) patch.mask = op.mask;
      if (op.blendMode !== undefined) patch.blendMode = op.blendMode;
      if (op.disabled !== undefined) patch.disabled = op.disabled;
      if (op.label !== undefined) patch.label = op.label;
      if (op.video !== undefined) patch.video = op.video;
      applyClipPatch(clip, patch);
      return `Camada de Ajuste "${clip.id}" atualizada`;
    }

    // Preset de clipe (visual salvo com nome): aplica em um ou vários clipes o que cabe em cada um.
    case 'applyPreset': {
      const { clipPresets } = require('./clip-presets');
      const preset = clipPresets.find(op.preset ?? op.presetId ?? op.name);
      if (!preset) throw new Error(`Preset não encontrado: "${String(op.preset ?? op.presetId ?? op.name ?? '').slice(0, 60)}". Veja a lista em clip_presets.`);
      const ids = [...new Set([op.clipId, ...(Array.isArray(op.clipIds) ? op.clipIds : [])].filter(Boolean).map(String))];
      if (!ids.length) throw new Error('applyPreset precisa de clipId ou clipIds');
      let done = 0;
      for (const id of ids) {
        const clip = findClip(timeline, id, 'aplicar preset');
        assertUnlocked(timeline, clip);
        const track = timeline.tracks.find(t => t.id === clip.trackId);
        const props = clipPresets.propsFor(preset, clip, { audioTrack: track?.type === 'audio' });
        if (!Object.keys(props).length) continue;
        applyClipPatch(clip, props);
        done++;
      }
      if (!done) throw new Error(`O preset "${preset.name}" não tem nada que se aplique a este tipo de clipe`);
      return `Preset "${preset.name}" aplicado em ${done} clipe(s)`;
    }

    // Localizar e substituir no texto de legendas e títulos, numa transação só. Os tempos por palavra
    // se realinham como numa edição manual (applyClipPatch). Faixas bloqueadas ficam de fora.
    case 'replaceText': {
      const find = String(op.find ?? '');
      if (!find.trim()) throw new Error('replaceText precisa de find (o texto a procurar)');
      const scope = ['captions', 'texts', 'all'].includes(op.scope) ? op.scope : 'all';
      const re = textFindRegex(find, op);
      const to = String(op.replace ?? '');
      const only = Array.isArray(op.clipIds) && op.clipIds.length ? new Set(op.clipIds.map(String)) : null;
      const locked = new Set(timeline.tracks.filter(t => t.locked).map(t => t.id));
      let clips = 0, hits = 0, skipped = 0;
      for (const clip of timeline.clips) {
        if (clip.type !== 'caption' && clip.type !== 'text') continue;
        if ((scope === 'captions' && clip.type !== 'caption') || (scope === 'texts' && clip.type !== 'text')) continue;
        if (only && !only.has(clip.id)) continue;
        let n = 0;
        const after = String(clip.text || '').replace(re, () => { n++; return to; });
        if (!n) continue;
        if (locked.has(clip.trackId)) { skipped += n; continue; }
        // um clipe que ficaria vazio é mantido como estava: apagar legenda é outra operação
        if (!after.trim()) { skipped += n; continue; }
        applyClipPatch(clip, { text: after });
        clips++; hits += n;
      }
      if (!hits && !skipped) throw new Error(`Nada encontrado para "${find.slice(0, 60)}"`);
      return `${hits} ocorrência(s) trocada(s) em ${clips} clipe(s)${skipped ? `; ${skipped} mantida(s) (faixa bloqueada ou texto ficaria vazio)` : ''}`;
    }

    case 'updateMarker': {
      const m = timeline.markers.find(x => x.id === op.markerId);
      if (!m) throw new Error(`Marcador não encontrado: ${op.markerId}`);
      if (op.time !== undefined) m.time = round(op.time);
      if (op.label !== undefined) m.label = String(op.label).slice(0, 100) || m.label;
      if (op.color !== undefined) m.color = color(op.color, m.color);
      if (op.note !== undefined) { const note = String(op.note || '').slice(0, 1000); if (note) m.note = note; else delete m.note; }
      // "chapter" vira capítulo do YouTube; os outros (editorial, beat…) são só anotação
      if (op.category !== undefined) m.category = String(op.category || 'editorial').slice(0, 30);
      return `Marcador "${m.id}" atualizado`;
    }


    /* ---------------------------------------------------------- componentes gráficos nativos */
    case 'addGraphic': {
      const comp = graphicsLib.COMPONENTS[op.component];
      if (!comp) throw new Error(`Componente gráfico desconhecido: "${op.component}". Use graphics_list_components.`);
      // componentes que acompanham o vídeo inteiro (barra de progresso) nascem do começo ao fim quando ninguém diz o tempo
      const whole = comp.spanTimeline && op.start === undefined && op.duration === undefined;
      const contentEnd = whole ? Math.max(0, ...timeline.clips.map(c => (+c.start || 0) + (+c.duration || 0))) : 0;
      const start = round(whole ? 0 : op.start ?? 0);
      const duration = Math.max(0.3, round(whole && contentEnd > 0.3 ? contentEnd : op.duration ?? comp.defaultDuration));
      let track = op.trackId ? timeline.tracks.find(t => t.id === op.trackId) : null;
      if (op.trackId && !track) throw new Error(`Faixa de destino não encontrada: ${op.trackId}`);
      if (track && !isVisualTrack(track)) throw new Error('Componentes gráficos não podem ir para faixa de áudio');
      if (!track) track = freeOverlayTrack(timeline, start, duration);
      if (track.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);
      const params = graphicsLib.normalizeParams(op.component, op.params || {});
      // marca do projeto por baixo do tema pedido (como nos textos); brand:false cria sem a marca
      const brandTheme = op.brand !== false ? require('../project/brand-kits').brandKits.graphicTheme(timeline) : null;
      const themeIn = { ...(brandTheme || {}), ...(op.theme && typeof op.theme === 'object' ? op.theme : {}) };
      const clip = {
        id: safeId(op.clipId || op.id) || uid('gfx'),
        trackId: track.id,
        type: 'graphic',
        component: comp.id,
        params,
        theme: Object.keys(themeIn).length ? normTheme(themeIn) : undefined,
        mediaName: null,
        label: String(op.label || params.title || params.name || params.text || params.label || comp.label).replace(/\s+/g, ' ').slice(0, 60),
        start, duration, inPoint: 0, speed: 1,
        transform: { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1, cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, fit: 'contain' },
        transitionIn: normTransition(), transitionOut: normTransition(),
        audio: { volume: 1, muted: true, fadeIn: 0, fadeOut: 0, pan: 0 },
        animation: normAnimation(op.animation || {}),
        keyframes: {},
        notes: String(op.notes || op.rationale || '').slice(0, 300)
      };
      if (op.transform) applyClipPatch(clip, { transform: op.transform });
      if (op.pass) clip.pass = String(op.pass).slice(0, 20);
      timeline.clips.push(clip);
      return `Componente "${comp.label}" (${clip.id}) em ${clip.start}s por ${clip.duration}s na faixa ${track.id}`;
    }

    case 'updateGraphic': {
      const clip = findClip(timeline, op.clipId, 'atualizar componente');
      if (clip.type !== 'graphic') throw new Error(`"${op.clipId}" não é um componente gráfico`);
      assertUnlocked(timeline, clip);
      if (op.component && op.component !== clip.component) {
        if (!graphicsLib.COMPONENTS[op.component]) throw new Error(`Componente gráfico desconhecido: "${op.component}"`);
        clip.component = op.component;
        clip.params = graphicsLib.normalizeParams(op.component, { ...(op.params || {}) });
      } else if (op.params) {
        clip.params = graphicsLib.normalizeParams(clip.component, { ...clip.params, ...op.params });
      }
      if (op.theme !== undefined) clip.theme = op.theme ? normTheme({ ...(clip.theme || {}), ...op.theme }) : undefined;
      const patch = {};
      for (const k of ['label', 'notes', 'duration', 'transform', 'animation']) if (op[k] !== undefined) patch[k] = op[k];
      applyClipPatch(clip, patch);
      if (op.start !== undefined) clip.start = round(op.start);
      return `Componente "${clip.id}" atualizado`;
    }

    /* ---------------------------------------------------------- cenas motion (grafo editável) */
    case 'addMotion': {
      // cena vazia, grafo pronto (graph) ou componente (component + params); tudo vira nós editáveis
      const start = round(op.start ?? 0);
      const comp = op.component ? motionComponents.COMPONENTS[op.component] : null;
      if (op.component && !comp) throw new Error(`Componente de motion desconhecido: "${op.component}". Disponíveis: ${Object.keys(motionComponents.COMPONENTS).join(', ')}`);
      const duration = Math.max(0.2, round(op.duration ?? (comp ? comp.duration : 5)));
      let track = op.trackId ? timeline.tracks.find(t => t.id === op.trackId) : null;
      if (op.trackId && !track) throw new Error(`Faixa de destino não encontrada: ${op.trackId}`);
      if (track && !isVisualTrack(track)) throw new Error('Cenas motion não podem ir para faixa de áudio');
      if (!track) track = freeOverlayTrack(timeline, start, duration);
      if (track.locked) throw new Error(`A faixa "${track.name}" está bloqueada para edição`);
      const W = fin(timeline.settings?.width, 1920), H = fin(timeline.settings?.height, 1080);
      const graph = motionGraph.normalizeGraph(op.graph || {});
      if (comp) motionGraph.applyOps(graph, [{ op: 'instantiate', component: op.component, params: op.params || {}, variant: op.variant, x: op.x, y: op.y }], { components: motionComponents, W, H, duration });
      if (Array.isArray(op.ops) && op.ops.length) motionGraph.applyOps(graph, op.ops, { components: motionComponents, W, H, duration });
      const clip = {
        id: safeId(op.clipId || op.id) || uid('mot'),
        trackId: track.id, type: 'motion', graph, mediaName: null,
        label: String(op.label || (comp ? comp.label : 'Cena motion')).replace(/\s+/g, ' ').slice(0, 60),
        start, duration, inPoint: 0, speed: 1,
        transform: { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1, cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, fit: 'contain' },
        transitionIn: normTransition(), transitionOut: normTransition(),
        audio: { volume: 1, muted: true, fadeIn: 0, fadeOut: 0, pan: 0 },
        animation: normAnimation(op.animation || {}),
        keyframes: {},
        notes: String(op.notes || op.rationale || '').slice(0, 300)
      };
      if (op.transform) applyClipPatch(clip, { transform: op.transform });
      if (op.pass) clip.pass = String(op.pass).slice(0, 20);
      timeline.clips.push(clip);
      return `Cena motion "${clip.label}" (${clip.id}) com ${graph.nodes.length} nós em ${clip.start}s por ${clip.duration}s na faixa ${track.id}`;
    }

    case 'editMotion': {
      // lote de operações do grafo (add, update, remove, duplicate, group, reparent, keys, anim, camera, lights,
      // params, instantiate...): transacional junto com o resto do lote da timeline
      const clip = findClip(timeline, op.clipId, 'editar cena motion');
      if (clip.type !== 'motion') throw new Error(`"${op.clipId}" não é uma cena motion`);
      assertUnlocked(timeline, clip);
      const W = fin(timeline.settings?.width, 1920), H = fin(timeline.settings?.height, 1080);
      const graph = clip.graph && Array.isArray(clip.graph.nodes) ? clip.graph : motionGraph.emptyGraph();
      const r = motionGraph.applyOps(graph, op.ops || [], { components: motionComponents, W, H, duration: clip.duration });
      clip.graph = graph;
      const patch = {};
      for (const k of ['label', 'notes', 'duration', 'transform']) if (op[k] !== undefined) patch[k] = op[k];
      if (Object.keys(patch).length) applyClipPatch(clip, patch);
      if (op.start !== undefined) clip.start = round(op.start);
      return `Cena "${clip.id}": ${r.messages.join('; ') || 'sem mudanças'}${r.created.length ? ` (novos: ${r.created.join(', ')})` : ''}`;
    }

    case 'setMotionGraph': {
      const clip = findClip(timeline, op.clipId, 'substituir grafo');
      if (clip.type !== 'motion') throw new Error(`"${op.clipId}" não é uma cena motion`);
      assertUnlocked(timeline, clip);
      clip.graph = motionGraph.normalizeGraph(op.graph || {});
      return `Grafo da cena "${clip.id}" substituído (${clip.graph.nodes.length} nós)`;
    }

    /* ---------------------------------------------------------- movimentos de câmera simulados */
    case 'applyCameraMove': {
      const clip = findClip(timeline, op.clipId, 'movimento de câmera');
      assertUnlocked(timeline, clip);
      if (clip.type === 'audio') throw new Error('Movimento de câmera só se aplica a clipes visuais');
      const preset = String(op.preset || op.move || 'push-in');
      const W = timeline.settings.width;
      const H = timeline.settings.height;
      const d = clip.duration;
      const i = clamp(fin(op.intensity, 0.5), 0, 1);
      const a = clamp(fin(op.at ?? op.from, 0), 0, d);
      const b = clamp(op.duration !== undefined ? a + fin(op.duration) : fin(op.to, d), a, d);
      const base = { scale: fin(clip.transform?.scale, 1), x: fin(clip.transform?.x), y: fin(clip.transform?.y) };
      const pt = op.point && typeof op.point === 'object' ? { x: clamp(fin(op.point.x, 0.5), 0, 1), y: clamp(fin(op.point.y, 0.5), 0, 1) } : { x: 0.5, y: 0.5 };
      const focus = s => {
        // centraliza o ponto pedido sem revelar as bordas do quadro
        const mx = ((s - 1) * W) / 2, my = ((s - 1) * H) / 2;
        return { x: base.x + clamp(-(pt.x - 0.5) * W * s, -mx, mx), y: base.y + clamp(-(pt.y - 0.5) * H * s, -my, my) };
      };
      const kf = { scale: [], x: [], y: [] };
      const add = (t, sc, pos, e = 'ease') => { kf.scale.push({ t, v: sc, e }); kf.x.push({ t, v: pos.x, e }); kf.y.push({ t, v: pos.y, e }); };
      const s1 = base.scale * (1 + 0.04 + 0.12 * i);
      switch (preset) {
        case 'none': break;
        case 'push-in': add(a, base.scale, base); add(b, s1, focus(s1 / base.scale)); break;
        case 'pull-out': add(a, s1, focus(s1 / base.scale)); add(b, base.scale, base); break;
        case 'punch-in': {
          const sp = base.scale * (1 + 0.1 + 0.25 * i);
          const end = op.duration !== undefined || op.to !== undefined ? b : d;
          if (a > 0.001) add(0, base.scale, base, 'hold');
          add(a, sp, focus(sp / base.scale), 'hold');
          if (end < d - 0.001) add(end, base.scale, base, 'hold');
          break;
        }
        case 'focus': {
          const sp = base.scale * (1 + 0.15 + 0.5 * i);
          add(a, base.scale, base); add(Math.min(b, a + 0.6 + 0.6 * (1 - i)), sp, focus(sp / base.scale)); add(b, sp, focus(sp / base.scale));
          break;
        }
        case 'pan-left': case 'pan-right': {
          const sp = base.scale * (1.08 + 0.08 * i);
          const m = ((sp / base.scale - 1) * W) / 2 * 0.9;
          const dir = preset === 'pan-left' ? 1 : -1;
          add(a, sp, { x: base.x + dir * m, y: base.y }); add(b, sp, { x: base.x - dir * m, y: base.y });
          break;
        }
        case 'ken-burns': add(a, base.scale * 1.02, base); add(b, s1, focus(s1 / base.scale)); break;
        case 'drift': {
          const sp = base.scale * (1.03 + 0.03 * i);
          const m = ((sp / base.scale - 1) * W) / 2 * 0.6;
          add(a, sp, { x: base.x - m, y: base.y }); add(b, sp * 1.015, { x: base.x + m, y: base.y });
          for (const list of Object.values(kf)) for (const k of list) k.e = 'linear';
          break;
        }
        default: throw new Error(`Movimento desconhecido: "${preset}". Use push-in, pull-out, punch-in, focus, pan-left, pan-right, ken-burns, drift ou none.`);
      }
      if (!clip.keyframes) clip.keyframes = {};
      for (const prop of ['scale', 'x', 'y']) {
        const n = normKeyframeList(kf[prop], prop, d);
        if (n.length) clip.keyframes[prop] = n; else delete clip.keyframes[prop];
      }
      clip.cameraMove = preset === 'none' ? undefined : { preset, intensity: i, at: round(a), to: round(b), point: pt };
      return `Movimento "${preset}" aplicado em "${clip.id}" (${round(a)}–${round(b)}s do clipe)`;
    }

    /* ---------------------------------------------------------- J-cut / L-cut */
    case 'jlCut': {
      const B = findClip(timeline, op.clipId, 'J/L-cut');
      assertUnlocked(timeline, B);
      if (B.speedRamp) throw new Error('Aplique J/L-cut antes da rampa ou edite o áudio separado.');
      const A = adjacentPrev(timeline, B);
      if (!A) throw new Error(`"${B.id}" não tem clipe imediatamente anterior na mesma faixa`);
      assertUnlocked(timeline, A);
      if (A.speedRamp) throw new Error('Aplique J/L-cut antes da rampa ou edite o áudio separado.');
      const mode = String(op.mode || op.kind || 'J').toUpperCase();
      if (!['J', 'L', 'NONE'].includes(mode)) throw new Error('mode deve ser "J" (o som do próximo plano entra antes) ou "L" (o som do plano anterior continua)');
      const off = clamp(fin(op.offset ?? op.seconds, 0.4), 0.04, 3);
      for (const c of [A, B]) if (!c.mediaName || c.mediaKind === 'image' || c.type === 'audio') throw new Error(`"${c.id}" não é um clipe de vídeo com áudio`);
      const aA = detachLinked(timeline, A);
      const aB = detachLinked(timeline, B);
      // Handles belong to independent edges. Applying an L-cut at the next
      // edit must preserve this clip's existing J pre-roll.
      aA.jlHandles ||= { pre: 0, post: 0 };
      aB.jlHandles ||= { pre: 0, post: 0 };
      aA.jlHandles.post = 0; aB.jlHandles.pre = 0;
      let applied = 0;
      if (mode === 'J') {
        applied = Math.min(off, fin(B.inPoint) / (B.speed || 1), B.start);
        if (applied < 0.04) throw new Error(`Sem material antes do ponto de entrada de "${B.id}" para antecipar o áudio`);
        aB.jlHandles.pre = applied;
      } else if (mode === 'L') {
        const avail = fin(A.mediaDuration, 0) - (fin(A.inPoint) + A.duration * (A.speed || 1));
        applied = Math.min(off, avail / (A.speed || 1));
        if (applied < 0.04) throw new Error(`Sem material depois do ponto de saída de "${A.id}" para estender o áudio`);
        aA.jlHandles.post = applied;
      }
      for (const [v, au] of [[A, aA], [B, aB]]) {
        au.start = round(v.start - au.jlHandles.pre);
        au.duration = round(v.duration + au.jlHandles.pre + au.jlHandles.post);
        au.inPoint = round(v.inPoint - au.jlHandles.pre * (v.speed || 1));
      }
      const fade = clamp(fin(op.fade, 0.02), 0, 1);
      aA.audio = { ...aA.audio, fadeOut: Math.max(fin(aA.audio?.fadeOut), fade) };
      aB.audio = { ...aB.audio, fadeIn: Math.max(fin(aB.audio?.fadeIn), fade) };
      B.jlCut = mode === 'NONE' ? undefined : { mode, offset: applied, requestedOffset: off };
      return mode === 'NONE' ? `Áudio de "${A.id}"/"${B.id}" realinhado ao vídeo` : `${mode}-cut de ${applied}s entre "${A.id}" e "${B.id}"`;
    }

    case 'fillTemplateSlot':
      return require('../project/project-templates').projectTemplates.fillSlot(engine, timeline, op);

    case 'setBrand':
      return require('../project/brand-kits').brandKits.setBrand(engine, timeline, op);

    case 'styleAllCaptions': {
      const trackId = op.trackId || null;
      // preset: troca o visual inteiro (o que o estilo anterior tinha e o novo não tem sai); posição fica
      if (op.preset !== undefined && !compositor.CAPTION_PRESETS.includes(op.preset)) throw new Error(`Estilo de legenda desconhecido: ${op.preset}. Use ${compositor.CAPTION_PRESETS.join(', ')}.`);
      const fresh = op.preset ? normStyle({ ...presetStyle(timeline, op.preset, op.brand !== false), ...(op.style || {}) }, {}) : null;
      const presetAnim = op.preset ? TEXT_PRESETS[op.preset].animation : null;
      let n = 0;
      for (const c of timeline.clips) {
        if (c.type !== 'caption' || (trackId && c.trackId !== trackId)) continue;
        if (fresh) { c.style = { ...fresh }; if (!op.animation && presetAnim) c.animation = normAnimation(presetAnim); }
        else if (op.style) c.style = normStyle(op.style, c.style);
        if (op.transform) applyClipPatch(c, { transform: op.transform });
        if (op.animation) c.animation = normAnimation(op.animation, c.animation);
        n++;
      }
      const split = fresh || op.style ? refitCaptions(timeline, timeline.clips.filter(c => c.type === 'caption' && (!trackId || c.trackId === trackId))) : 0;
      return `Estilo aplicado a ${n} legenda(s)${split ? `; ${split} dividida(s) para caber em duas linhas` : ''}`;
    }

    case 'restoreClips': {
      // Versões de trecho (direction takes): substitui clipes por cópias exatas guardadas antes.
      // Só aceita clipes em faixas existentes; ids removidos precisam existir. Proteções e bloqueios
      // continuam valendo (applyOperations compara o conteúdo protegido depois).
      const remove = new Set(Array.isArray(op.removeClipIds) ? op.removeClipIds.map(String) : []);
      const clips = Array.isArray(op.clips) ? op.clips : [];
      if (!remove.size && !clips.length) throw new Error('restoreClips exige removeClipIds e/ou clips');
      if (clips.length > 2000) throw new Error('restoreClips: no máximo 2000 clipes');
      for (const id of remove) {
        const c = timeline.clips.find(x => x.id === id);
        if (!c) throw new Error(`Clipe não encontrado: ${id}`);
        const tr = timeline.tracks.find(t => t.id === c.trackId);
        if (c.locked || tr?.locked) throw new Error(`Clipe ou faixa bloqueados: ${id}`);
      }
      timeline.clips = timeline.clips.filter(c => !remove.has(c.id));
      for (const raw of clips) {
        if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !/^[\w.-]{1,120}$/.test(raw.id)) throw new Error('restoreClips: clipe sem id válido');
        if (timeline.clips.some(c => c.id === raw.id)) throw new Error(`restoreClips: id já existe: ${raw.id}`);
        const tr = timeline.tracks.find(t => t.id === raw.trackId);
        if (!tr) throw new Error(`restoreClips: faixa inexistente ${raw.trackId}`);
        if (tr.locked) throw new Error(`Faixa "${tr.name}" está bloqueada`);
        if (!Number.isFinite(raw.start) || raw.start < 0 || !Number.isFinite(raw.duration) || raw.duration <= 0) throw new Error(`restoreClips: tempo inválido em ${raw.id}`);
        timeline.clips.push(JSON.parse(JSON.stringify(raw)));
      }
      return `${clips.length} clipe(s) restaurado(s), ${remove.size} substituído(s)`;
    }

    case 'removeTimeRanges': {
      // Corte por tempo em TODAS as faixas (edição pela transcrição): o que fala e o que se vê no mesmo
      // instante sai junto e tudo depois anda para trás — a sincronia entre faixas é preservada.
      // Vídeo e voz são divididos nas bordas e o meio sai; o que acompanha o tempo (trilha, efeitos,
      // textos, gráficos, imagens) só encolhe; legendas perdem as palavras cortadas.
      let ranges = (Array.isArray(op.ranges) ? op.ranges : []).slice(0, 2000)
        .map(r => ({ start: round(fin(r?.start, NaN)), end: round(fin(r?.end, NaN)) }))
        .filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end - r.start >= 0.01)
        .sort((a, b) => a.start - b.start);
      if (!ranges.length) throw new Error('removeTimeRanges exige "ranges": [{ start, end }] com pelo menos 10 ms');
      ranges = ranges.reduce((out, r) => { const last = out[out.length - 1]; if (last && r.start <= last.end + 0.005) last.end = Math.max(last.end, r.end); else out.push({ ...r }); return out; }, []);
      const tracks = new Map(timeline.tracks.map(t => [t.id, t]));
      const locked = timeline.tracks.filter(t => t.locked && timeline.clips.some(c => c.trackId === t.id && c.start + c.duration > ranges[0].start + 1e-6));
      if (locked.length) throw new Error(`Faixa bloqueada: ${locked.map(t => t.name || t.id).join(', ')}. Desbloqueie para cortar sem perder a sincronia.`);
      const eps = 1e-6;
      const splits = c => {
        const tr = tracks.get(c.trackId);
        return Boolean(c.mediaName) && c.mediaKind !== 'image' && !c.freeze && c.type !== 'caption' && c.type !== 'text' && c.type !== 'graphic'
          && (tr?.type === 'video' || (tr?.type === 'audio' && compositor.audioBus(tr, timeline.settings?.audioDucking) === 'voice'));
      };
      const drop = ids => { const set = new Set(ids); timeline.clips = timeline.clips.filter(c => !set.has(c.id) && !(c.linkedTo && set.has(c.linkedTo))); };
      // âncoras das legendas saem: este corte já ajusta o texto; bindCaptions refaz as âncoras no fim
      for (const c of timeline.clips) if (c.type === 'caption') delete c.sourceAnchor;
      const moveT = (t, r) => (t <= r.start ? t : t >= r.end ? t - (r.end - r.start) : r.start);
      let cut = 0, shrunk = 0, removed = 0, captions = 0;
      for (const r of [...ranges].reverse()) {
        const len = r.end - r.start;
        // 1) divide vídeo e voz nas bordas (o áudio destacado é dividido junto pelo splitClipAt)
        for (const edge of [r.start, r.end]) {
          for (const c of [...timeline.clips]) {
            if (c.linkedTo || !splits(c) || !(c.start < edge - eps && c.start + c.duration > edge + eps)) continue;
            const second = splitClipAt(timeline, c, edge, uid('clip'));
            // emenda sem estalo: 12 ms de fade nas bordas do corte
            if (edge === r.start && c.audio) c.audio = { ...c.audio, fadeOut: Math.max(fin(c.audio.fadeOut), 0.012) };
            if (edge === r.end && second.audio) second.audio = { ...second.audio, fadeIn: Math.max(fin(second.audio.fadeIn), 0.012) };
            cut++;
          }
        }
        // 2) o que está dentro do trecho sai; o que atravessa encolhe; legendas perdem palavras
        const gone = [];
        for (const c of timeline.clips) {
          const s = c.start, e = c.start + c.duration;
          if (e <= r.start + eps || s >= r.end - eps || c.linkedTo) continue;
          if (s >= r.start - eps && e <= r.end + eps) { gone.push(c.id); continue; }
          if (c.type === 'caption' && Array.isArray(c.words) && c.words.length) {
            const ns = moveT(s, r), ne = moveT(e, r);
            const words = c.words.filter(w => { const mid = s + w.t + w.d / 2; return mid < r.start || mid > r.end; })
              .map(w => ({ ...w, t: round(Math.max(0, moveT(s + w.t, r) - ns)) }));
            if (!words.length || ne - ns < 0.05) { gone.push(c.id); continue; }
            c.start = round(ns); c.duration = round(ne - ns); c.words = words.map(w => ({ ...w, d: round(Math.min(w.d, Math.max(0.04, c.duration - w.t))) }));
            c.text = words.map(w => w.w).join(' ');
            captions++;
            continue;
          }
          // trilha, efeitos, textos, imagens: encolhe (a trilha continua do mesmo ponto, sem pulo)
          const ns = s < r.start ? s : r.start;
          const nd = round(Math.max(1 / 240, c.duration - (Math.min(e, r.end) - Math.max(s, r.start))));
          c.start = round(ns); c.duration = nd; // começa no corte: toca do mesmo ponto da origem, na emenda
          if (c.keyframes) for (const [k, list] of Object.entries(c.keyframes)) { c.keyframes[k] = list.filter(kf => kf.t <= nd + 0.001); if (!c.keyframes[k].length) delete c.keyframes[k]; }
          shrunk++;
        }
        removed += gone.length;
        drop(gone);
        // 3) tudo depois do trecho anda para trás
        for (const c of timeline.clips) if (c.start >= r.end - eps) c.start = round(c.start - len);
        if (Array.isArray(timeline.markers)) {
          timeline.markers = timeline.markers.filter(m => !(m.time > r.start + eps && m.time < r.end - eps));
          for (const m of timeline.markers) if (m.time >= r.end - eps) m.time = round(m.time - len);
        }
      }
      const total = ranges.reduce((n, r) => n + r.end - r.start, 0);
      return `${ranges.length} trecho(s) removido(s) (${Math.round(total * 100) / 100}s): ${cut} corte(s), ${removed} clipe(s) fora, ${shrunk} encolhido(s), ${captions} legenda(s) ajustada(s)`;
    }

    case 'shiftClips': {
      // desloca todos os clipes a partir de um instante (abrir/fechar espaço)
      const from = round(op.from ?? 0);
      const delta = fin(op.delta);
      const ids = op.trackId ? [op.trackId] : timeline.tracks.filter(t => !t.locked).map(t => t.id);
      let n = 0;
      for (const c of timeline.clips) if (ids.includes(c.trackId) && c.start >= from - 0.0005) { c.start = round(c.start + delta); n++; }
      return `${n} clipe(s) deslocados em ${delta}s a partir de ${from}s`;
    }

    case 'addCut':
    case 'setCut':
    case 'tagCut':
    case 'removeCut':
    case 'moveCut':
      return require('./timeline-cuts').execute(engine, timeline, op, compositor);

    default:
      return undefined;
  }
}

module.exports = {
  executeExtendedOperation,
  normMusicFit,
  normFaceBlur,
  normObjectMask,
  planCompound,
  mcAngleOf,
  MULTICAM_ANGLES,
  compoundContent,
  normWords,
  presetStyle,
  freeOverlayTrack,
  applyClipPatch,
  splitClipAt,
  makeRoom,
  normTransition,
  normStyle,
  normAnimation,
  ensureTrack,
  maxDurationFor,
  sliceRamp,
  trackClips,
  headRoom,
  tailRoom,
  rollLimits,
  slipLimits,
  slideLimits
};
