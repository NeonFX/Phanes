'use strict';

/**
 * Operações estendidas do modelo canônico de timeline usadas pelo Editor de Vídeo
 * (texto, keyframes, transições entre clipes, velocidade, máscaras, chroma key, etc.).
 *
 * São despachadas por TimelineEngine.executeSingleOperation, portanto valem igualmente
 * para a interface web (REST) e para as ferramentas MCP.
 */
const { uid, safeId } = require('./storage');
const compositor = require('./compositor');

const { TRANSITION_TYPES, ANIMATION_TYPES, BLEND_MODES, KEYFRAME_PROPS, EFFECT_TYPES, TEXT_PRESETS, OVERLAP_TRANSITIONS } = compositor;

const round = v => Math.max(0, Math.round((Number(v) || 0) * 1000) / 1000);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const clone = o => JSON.parse(JSON.stringify(o));
const HEX = /^#[0-9a-fA-F]{3,8}$/;
const color = (v, d) => (typeof v === 'string' && HEX.test(v.trim()) ? v.trim() : d);

const TRANSITION_ALIASES = { cut: 'none', corte: 'none', slide: 'slideleft', wipe: 'wipeleft', crossfade: 'dissolve' };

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
  return { in: side(input.in, prev.in), out: side(input.out, prev.out) };
}

function normColor(input = {}, prev = {}) {
  const out = {};
  for (const k of ['brightness', 'contrast', 'saturation', 'temperature', 'exposure']) {
    out[k] = clamp(Math.round(fin(input[k] ?? prev[k], 0)), -100, 100);
  }
  return out;
}

const STYLE_NUMERIC = {
  fontSize: [8, 400], letterSpacing: [-10, 80], lineHeight: [0.8, 3], bgOpacity: [0, 1], bgPadding: [0, 120], bgRadius: [0, 200],
  strokeWidth: [0, 40], shadowBlur: [0, 120], shadowX: [-100, 100], shadowY: [-100, 100], shadowOpacity: [0, 1], maxWidth: [0.1, 1], secondaryScale: [0.2, 2]
};
const STYLE_COLORS = ['color', 'bgColor', 'strokeColor', 'shadowColor', 'accentColor', 'secondaryColor'];
const STYLE_BOOLS = ['bold', 'italic', 'uppercase', 'accentBar'];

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
  return out;
}

function normEffects(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(f => f && EFFECT_TYPES.includes(f.type))
    .slice(0, 8)
    .map(f => ({ type: f.type, amount: clamp(Math.round(fin(f.amount, 50)), 0, 100), enabled: f.enabled !== false }));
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

function normSpeedRamp(input) {
  const pts = input && Array.isArray(input.points) ? input.points : null;
  if (!pts || pts.length < 2) return null;
  const points = pts
    .map(p => ({ t: clamp(fin(p.t), 0, 1), speed: clamp(fin(p.speed, 1), 0.1, 8) }))
    .sort((a, b) => a.t - b.t)
    .slice(0, 16);
  points[0].t = 0;
  points[points.length - 1].t = 1;
  return { points, preset: input.preset ? String(input.preset).slice(0, 30) : undefined };
}

const KF_LIMITS = {
  x: [-20000, 20000], y: [-20000, 20000], scale: [0.01, 20], rotation: [-3600, 3600], opacity: [0, 1], volume: [0, 4],
  'mask.x': [-1, 1], 'mask.y': [-1, 1], 'mask.w': [0.02, 3], 'mask.h': [0.02, 3], 'mask.feather': [0, 300]
};

function normKeyframeList(list, prop, duration) {
  if (!Array.isArray(list)) return [];
  const [lo, hi] = KF_LIMITS[prop];
  const out = [];
  for (const k of list) {
    const t = round(clamp(fin(k.t ?? k.time), 0, duration));
    const v = clamp(fin(k.v ?? k.value), lo, hi);
    const e = ['linear', 'ease', 'hold'].includes(k.e || k.easing) ? (k.e || k.easing) : 'linear';
    const existing = out.find(o => Math.abs(o.t - t) < 0.0005);
    if (existing) { existing.v = v; existing.e = e; } else out.push({ t, v: Math.round(v * 10000) / 10000, e });
  }
  return out.sort((a, b) => a.t - b.t).slice(0, 200);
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
function applyClipPatch(clip, p = {}) {
  const changed = [];
  const mark = k => changed.push(k);
  if (p.label !== undefined) { clip.label = String(p.label).slice(0, 100); mark('label'); }
  if (p.notes !== undefined) { clip.notes = String(p.notes).slice(0, 300); mark('notes'); }
  if (p.text !== undefined) {
    clip.text = String(p.text).slice(0, 2000);
    if (clip.type === 'text' || clip.type === 'caption') clip.label = clip.text.replace(/\s+/g, ' ').slice(0, 48) || 'Texto';
    mark('text');
  }
  if (p.speed !== undefined) {
    const next = clamp(fin(p.speed, 1), 0.1, 8);
    const prev = Number(clip.speed) || 1;
    if (!p.keepDuration && clip.mediaName && !clip.freeze) {
      const ratio = prev / next;
      if (clip.keyframes) for (const list of Object.values(clip.keyframes)) for (const k of list) k.t = round(k.t * ratio);
      clip.duration = Math.max(0.1, round(clip.duration * ratio));
    }
    clip.speed = next;
    clip.speedRamp = null;
    mark('speed');
  }
  if (p.duration !== undefined) { clip.duration = Math.max(0.1, round(p.duration)); mark('duration'); }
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
    mark('audio');
  }
  if (p.video) {
    const v = { ...clip.video, ...p.video };
    clip.video = { fadeIn: clamp(fin(v.fadeIn), 0, 30), fadeOut: clamp(fin(v.fadeOut), 0, 30) };
    mark('video');
  }
  if (p.color) { clip.color = normColor(p.color, clip.color); mark('color'); }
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
  const span = u1 - u0;
  const inner = pts.filter(p => p.t > u0 + 0.001 && p.t < u1 - 0.001).map(p => ({ t: (p.t - u0) / span, speed: p.speed }));
  return normSpeedRamp({ points: [{ t: 0, speed: compositor.speedAt(clip, u0) }, ...inner, { t: 1, speed: compositor.speedAt(clip, u1) }] });
}

/** Divide um clipe em dois no instante absoluto da timeline (usado por split e freezeFrame). */
function splitClipAt(timeline, clip, at, newId) {
  const offset = round(at - clip.start);
  if (offset <= 0.04 || offset >= clip.duration - 0.04) {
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
  return second;
}

function maxDurationFor(clip) {
  if (!clip.mediaName || clip.freeze || !Number.isFinite(+clip.mediaDuration) || +clip.mediaDuration <= 0) return Infinity;
  if (clip.mediaKind === 'image') return Infinity;
  const speed = clip.speedRamp ? compositor.sourceSpan(clip) / Math.max(0.001, clip.duration) : (Number(clip.speed) || 1);
  return Math.max(0.1, (clip.mediaDuration - clip.inPoint) / speed);
}

/**
 * Executa uma operação estendida. Retorna a mensagem-resumo ou `undefined` quando o
 * tipo não é tratado aqui (o engine então reporta operação desconhecida).
 */
function executeExtendedOperation(engine, timeline, op) {
  switch (op.type) {
    case 'addText': {
      const presetKey = TEXT_PRESETS[op.preset] ? op.preset : (op.asCaption ? 'caption' : 'minimal');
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
      const k = Math.min(W, H) / 1080; // presets desenhados para 1080p
      const baseStyle = { ...preset.style, preset: presetKey };
      for (const key of ['fontSize', 'letterSpacing', 'bgPadding', 'bgRadius', 'strokeWidth', 'shadowBlur', 'shadowY']) {
        if (baseStyle[key]) baseStyle[key] = Math.round(baseStyle[key] * k * 100) / 100;
      }
      const text = String(op.text ?? preset.text).slice(0, 2000);
      const clip = {
        id: safeId(op.clipId || op.id) || uid(isCaption ? 'cap' : 'txt'),
        trackId: track.id,
        type: isCaption ? 'caption' : 'text',
        mediaName: null,
        text,
        label: text.replace(/\s+/g, ' ').slice(0, 48) || 'Texto',
        start: round(op.start ?? 0),
        duration: Math.max(0.1, round(op.duration ?? 4)),
        inPoint: 0,
        speed: 1,
        transform: { scale: 1, x: Math.round(preset.pos.x * W), y: Math.round(preset.pos.y * H), rotation: 0, opacity: 1, cropTop: 0, cropBottom: 0, cropLeft: 0, cropRight: 0, fit: 'contain' },
        transitionIn: normTransition(),
        transitionOut: normTransition(),
        audio: { volume: 1, muted: true, fadeIn: 0, fadeOut: 0, pan: 0 },
        style: normStyle({ ...baseStyle, ...(op.style || {}) }),
        animation: normAnimation(op.animation || preset.animation),
        keyframes: {}
      };
      if (op.transform) applyClipPatch(clip, { transform: op.transform });
      timeline.clips.push(clip);
      return `Texto "${clip.label}" (${clip.id}) adicionado em ${clip.start}s na faixa ${track.id}`;
    }

    case 'setClip':
    case 'setClipProps': {
      const clip = findClip(timeline, op.clipId, 'edição de propriedades');
      assertUnlocked(timeline, clip);
      const props = op.props || op.properties || op;
      const changed = applyClipPatch(clip, props);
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
      applyClipPatch(clip, { speed: op.speed, keepDuration: op.keepDuration });
      const max = maxDurationFor(clip);
      if (clip.duration > max) clip.duration = round(max);
      return `Velocidade de "${clip.id}" definida para ${clip.speed}x (duração ${clip.duration}s)`;
    }

    case 'setSpeedRamp': {
      const clip = findClip(timeline, op.clipId, 'rampa de velocidade');
      if (!clip.mediaName || clip.mediaKind === 'image') throw new Error('Rampa de velocidade só se aplica a clipes de vídeo');
      applyClipPatch(clip, { speedRamp: op.points ? { points: op.points, preset: op.preset } : (op.speedRamp ?? null) });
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
      applyClipPatch(clip, { effects: op.effects, ...(op.color ? { color: op.color } : {}) });
      return `${clip.effects.length} efeito(s) encadeado(s) em "${clip.id}"`;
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
      copy.type = ['media', 'audio', 'text', 'caption', 'composition'].includes(src.type) ? src.type : 'media';
      copy.start = round(op.start ?? src.start);
      copy.duration = Math.max(0.1, round(src.duration));
      copy.inPoint = round(src.inPoint);
      copy.groupId = null;
      copy.mediaName = src.mediaName ? String(src.mediaName).replace(/[\\/]/g, '').slice(0, 200) : null;
      copy.transitionIn = normTransition();
      copy.transitionOut = normTransition(src.transitionOut?.auto ? {} : src.transitionOut);
      const kfs = copy.keyframes || {};
      copy.keyframes = {};
      for (const [prop, list] of Object.entries(kfs)) {
        if (KEYFRAME_PROPS.includes(prop)) { const n = normKeyframeList(list, prop, copy.duration); if (n.length) copy.keyframes[prop] = n; }
      }
      applyClipPatch(copy, { transform: copy.transform || {}, audio: copy.audio || {}, video: copy.video || {}, color: copy.color || {}, style: copy.style || {}, animation: copy.animation || {}, blendMode: copy.blendMode || 'normal', effects: copy.effects || [], mask: copy.mask || null, chromaKey: copy.chromaKey || null, speedRamp: copy.speedRamp || null });
      timeline.clips.push(copy);
      return `Clipe colado em ${copy.start}s na faixa ${track.id} ("${copy.id}")`;
    }

    case 'deleteClips': {
      const ids = new Set(Array.isArray(op.clipIds) ? op.clipIds : []);
      if (!ids.size) throw new Error('Informe "clipIds" para exclusão');
      const removed = timeline.clips.filter(c => ids.has(c.id)).sort((a, b) => b.start - a.start);
      for (const r of removed) assertUnlocked(timeline, r);
      timeline.clips = timeline.clips.filter(c => !ids.has(c.id));
      if (op.ripple) {
        for (const r of removed) {
          for (const c of timeline.clips) {
            if (c.trackId === r.trackId && c.start >= r.start - 0.0005) c.start = round(c.start - r.duration);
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
      const oldEnd = clip.start + clip.duration;
      if (op.edge === 'left') {
        const speed = clip.speedRamp ? compositor.speedAt(clip, 0) : (Number(clip.speed) || 1);
        const usesSource = clip.mediaName && clip.mediaKind !== 'image' && !clip.freeze;
        let delta = to - clip.start;
        delta = Math.min(delta, clip.duration - 0.1);
        delta = Math.max(delta, -clip.start);
        if (usesSource) delta = Math.max(delta, -clip.inPoint / speed);
        clip.start = round(clip.start + delta);
        if (usesSource) clip.inPoint = round(clip.inPoint + delta * speed);
        clip.duration = round(oldEnd - clip.start);
        if (clip.keyframes) {
          for (const [k, list] of Object.entries(clip.keyframes)) {
            clip.keyframes[k] = list
              .filter(kf => kf.t - delta >= -0.001 && kf.t - delta <= clip.duration + 0.001)
              .map(kf => ({ ...kf, t: round(kf.t - delta) }));
            if (!clip.keyframes[k].length) delete clip.keyframes[k];
          }
        }
        if (clip.speedRamp && delta > 0) clip.speedRamp = sliceRamp({ ...clip, duration: oldEnd - (clip.start - delta) }, delta / (oldEnd - (clip.start - delta)), 1);
      } else {
        const before = clip.duration;
        let dur = Math.max(0.1, to - clip.start);
        dur = Math.min(dur, maxDurationFor(clip));
        if (clip.speedRamp && dur < before) clip.speedRamp = sliceRamp(clip, 0, dur / before);
        clip.duration = round(dur);
        if (op.ripple) {
          const diff = clip.duration - before;
          for (const c of trackClips(timeline, clip.trackId, clip.id)) if (c.start >= oldEnd - 0.0005) c.start = round(c.start + diff);
        }
        applyClipPatch(clip, {});
      }
      return `Trim (${op.edge === 'left' ? 'início' : 'fim'}) em "${clip.id}" → start=${clip.start}s, dur=${clip.duration}s`;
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
      if (!KEYFRAME_PROPS.includes(prop)) throw new Error(`Propriedade não animável: "${prop}". Use: ${KEYFRAME_PROPS.join(', ')}`);
      const t = op.time !== undefined ? fin(op.time) - clip.start : fin(op.t);
      if (!clip.keyframes) clip.keyframes = {};
      const merged = [...(clip.keyframes[prop] || []).filter(k => Math.abs(k.t - t) > 0.02), { t, v: op.value ?? op.v, e: op.easing || op.e }];
      clip.keyframes[prop] = normKeyframeList(merged, prop, clip.duration);
      return `Keyframe de ${prop} em "${clip.id}" @ ${round(clamp(t, 0, clip.duration))}s = ${op.value ?? op.v}`;
    }

    case 'removeKeyframe': {
      const clip = findClip(timeline, op.clipId, 'keyframe');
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
        if (!KEYFRAME_PROPS.includes(prop)) throw new Error(`Propriedade não animável: "${prop}"`);
        const base = op.replace || op.replaceProperty !== false ? [] : (clip.keyframes[prop] || []);
        const norm = normKeyframeList([...base, ...(Array.isArray(list) ? list : [])], prop, clip.duration);
        if (norm.length) clip.keyframes[prop] = norm; else delete clip.keyframes[prop];
        total += norm.length;
      }
      return `${total} keyframe(s) aplicados em "${clip.id}" (${Object.keys(input).join(', ')})`;
    }

    case 'clearKeyframes': {
      const clip = findClip(timeline, op.clipId, 'keyframes');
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

    case 'updateMarker': {
      const m = timeline.markers.find(x => x.id === op.markerId);
      if (!m) throw new Error(`Marcador não encontrado: ${op.markerId}`);
      if (op.time !== undefined) m.time = round(op.time);
      if (op.label !== undefined) m.label = String(op.label).slice(0, 100);
      if (op.color !== undefined) m.color = color(op.color, m.color);
      return `Marcador "${m.id}" atualizado`;
    }

    case 'styleAllCaptions': {
      const trackId = op.trackId || null;
      let n = 0;
      for (const c of timeline.clips) {
        if (c.type !== 'caption' || (trackId && c.trackId !== trackId)) continue;
        if (op.style) c.style = normStyle(op.style, c.style);
        if (op.transform) applyClipPatch(c, { transform: op.transform });
        if (op.animation) c.animation = normAnimation(op.animation, c.animation);
        n++;
      }
      return `Estilo aplicado a ${n} legenda(s)`;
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

    default:
      return undefined;
  }
}

module.exports = {
  executeExtendedOperation,
  applyClipPatch,
  splitClipAt,
  normTransition,
  normStyle,
  normAnimation,
  ensureTrack,
  maxDurationFor,
  trackClips
};
