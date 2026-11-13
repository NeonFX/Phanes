// Inspetor: propriedades contextuais do clipe selecionado (com keyframes) ou do projeto.
import { state, C, on, emit, h, toast, api, commit, commitSoon, primaryClip, selectedClips, clipKind, mediaByName, trackById, sortedTracks, reloadTimeline, localTime, hasKeyframes, keyframeAt, valueNow, setLocal, animatableOps, toggleKeyframe, fmtTime, fps, select } from './store.js';
import { icon } from './icons.js';
import { requestRender, startPick, regionToClip } from './player.js';

const KIND_LABEL = { video: 'Vídeo', image: 'Imagem', text: 'Texto', caption: 'Legenda', audio: 'Áudio', music: 'Música' };
const KIND_COLOR = { video: 'var(--c-video)', image: 'var(--c-image)', text: 'var(--c-text)', caption: 'var(--c-caption)', audio: 'var(--c-audio)', music: 'var(--c-music)' };
const TRANSITIONS = [['none', 'Corte seco'], ['dissolve', 'Dissolver'], ['fade', 'Fade (preto)'], ['slideleft', 'Deslizar ←'], ['slideright', 'Deslizar →'], ['slideup', 'Deslizar ↑'], ['slidedown', 'Deslizar ↓'], ['wipeleft', 'Cortina ←'], ['wiperight', 'Cortina →'], ['wipeup', 'Cortina ↑'], ['wipedown', 'Cortina ↓'], ['zoom', 'Zoom'], ['flash', 'Flash']];
const ANIMS = [['none', 'Nenhuma'], ['fade', 'Fade'], ['scale', 'Escala'], ['slide-left', 'Deslizar ←'], ['slide-right', 'Deslizar →'], ['slide-up', 'Deslizar ↑'], ['slide-down', 'Deslizar ↓']];
const BLEND_LABEL = { normal: 'Normal', multiply: 'Multiplicar', screen: 'Tela', overlay: 'Sobrepor', darken: 'Escurecer', lighten: 'Clarear', 'color-dodge': 'Subexposição', 'color-burn': 'Superexposição', 'hard-light': 'Luz direta', 'soft-light': 'Luz suave', difference: 'Diferença', exclusion: 'Exclusão', hue: 'Matiz', saturation: 'Saturação', color: 'Cor', luminosity: 'Luminosidade', lighter: 'Adicionar' };
const FX_LABEL = { blur: 'Desfoque', grayscale: 'P&B', sepia: 'Sépia', invert: 'Inverter', hue: 'Matiz', vignette: 'Vinheta' };
const RAMPS = {
  'Acelerar': [{ t: 0, speed: 0.5 }, { t: 1, speed: 2.5 }],
  'Desacelerar': [{ t: 0, speed: 2.5 }, { t: 1, speed: 0.5 }],
  'Bullet time': [{ t: 0, speed: 2 }, { t: 0.4, speed: 2 }, { t: 0.5, speed: 0.25 }, { t: 0.6, speed: 2 }, { t: 1, speed: 2 }],
  'Herói': [{ t: 0, speed: 1 }, { t: 0.4, speed: 1 }, { t: 0.5, speed: 0.3 }, { t: 0.75, speed: 0.3 }, { t: 0.85, speed: 1 }, { t: 1, speed: 1 }],
  'Flash in/out': [{ t: 0, speed: 3 }, { t: 0.25, speed: 1 }, { t: 0.75, speed: 1 }, { t: 1, speed: 3 }]
};
const POLYGONS = {
  'Triângulo': [[0, -0.5], [0.5, 0.5], [-0.5, 0.5]],
  'Losango': [[0, -0.5], [0.5, 0], [0, 0.5], [-0.5, 0]],
  'Hexágono': [[-0.25, -0.5], [0.25, -0.5], [0.5, 0], [0.25, 0.5], [-0.25, 0.5], [-0.5, 0]],
  'Estrela': Array.from({ length: 10 }, (_, i) => { const r = i % 2 ? 0.2 : 0.5; const a = (i * Math.PI) / 5 - Math.PI / 2; return [+(Math.cos(a) * r).toFixed(3), +(Math.sin(a) * r).toFixed(3)]; }),
  'Seta': [[-0.5, -0.2], [0.1, -0.2], [0.1, -0.5], [0.5, 0], [0.1, 0.5], [0.1, 0.2], [-0.5, 0.2]]
};

let headEl, bodyEl;
let refreshers = [];
let interacting = false;
let pendingRender = false;
let historyCache = null;
const openState = {};

const live = clip => { requestRender(); emit('livechange', { clipId: clip.id }); };
const num = (v, d = 2) => { const p = 10 ** d; return Math.round(v * p) / p; };

function section(id, title, children, { open = true, extra = null } = {}) {
  const isOpen = openState[id] ?? open;
  const el = h('details', { class: 'sec', open: isOpen }, h('summary', {}, title, h('span', { class: 'sp' }), extra), h('div', { class: 'in' }, children));
  el.addEventListener('toggle', () => { openState[id] = el.open; });
  return el;
}

/** Controle numérico: slider + campo. opts: min,max,step,get,set(v),done(),kf,scale,digits */
function ctl(label, o) {
  const scale = o.scale || 1;
  const digits = o.digits ?? (o.step && o.step * scale < 1 ? 2 : 0);
  const shown = () => num(o.get() * scale, digits);
  const range = h('input', { type: 'range', min: o.min * scale, max: o.max * scale, step: (o.step || 1) * scale, value: shown() });
  const field = h('input', { type: 'number', class: 'field', step: (o.step || 1) * scale, value: shown() });
  const apply = (raw, from) => {
    let v = Number(raw);
    if (!Number.isFinite(v)) return;
    if (o.hardMin !== undefined) v = Math.max(o.hardMin * scale, v);
    if (o.hardMax !== undefined) v = Math.min(o.hardMax * scale, v);
    if (from !== range) range.value = v;
    if (from !== field) field.value = num(v, digits);
    o.set(v / scale);
  };
  range.addEventListener('input', () => apply(range.value, range));
  field.addEventListener('change', () => apply(field.value, field));
  range.addEventListener('dblclick', () => { if (o.reset !== undefined) apply(o.reset * scale, null); });
  let kfBtn = null;
  if (o.kf) {
    kfBtn = h('button', { class: 'kf', title: 'Adicionar/remover keyframe no playhead', onclick: () => toggleKeyframe(o.kf.clip, o.kf.prop) });
  }
  const sync = () => {
    if (document.activeElement !== field) field.value = shown();
    range.value = shown();
    if (kfBtn) {
      kfBtn.classList.toggle('has', hasKeyframes(o.kf.clip, o.kf.prop));
      kfBtn.classList.toggle('at', keyframeAt(o.kf.clip, o.kf.prop) >= 0);
    }
  };
  sync();
  refreshers.push(sync);
  return h('div', { class: `ctl${o.kf ? '' : ' nokf'}` }, h('label', { title: label }, label), range, field, kfBtn);
}

/** Propriedade animável (transform/volume/mask.*) com auto-keyframe. */
function anim(clip, label, prop, o) {
  return ctl(label, {
    ...o, kf: { clip, prop }, get: () => valueNow(clip, prop),
    set: v => { setLocal(clip, prop, v); live(clip); commitSoon(`${clip.id}:${prop}`, animatableOps(clip, [prop]), label); }
  });
}

/** Propriedade simples em clip[sec][key]. */
function plain(clip, label, sec, key, o) {
  return ctl(label, {
    ...o, get: () => Number(clip[sec]?.[key]) || 0,
    set: v => { clip[sec] = { ...(clip[sec] || {}), [key]: v }; live(clip); commitSoon(`${clip.id}:${sec}.${key}`, { type: 'setClip', clipId: clip.id, [sec]: { [key]: v } }, label); }
  });
}

function row2(label, ...children) { return h('div', { class: 'ctl2' }, h('label', {}, label), h('div', { class: 'row' }, children)); }
function selectEl(options, value, onchange) {
  return h('select', { class: 'field', onchange: e => onchange(e.target.value) }, options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
}
function seg(options, value, onpick) {
  return h('div', { class: 'seg' }, options.map(([v, l, title]) => h('button', { class: v === value || (Array.isArray(value) && value.includes(v)) ? 'on' : '', title: title || '', onclick: () => onpick(v) }, l)));
}
function colorEl(value, onchange) {
  const el = h('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(value || '') ? value : '#ffffff' });
  el.addEventListener('input', () => onchange(el.value));
  return el;
}
const setClip = (clip, patch, summary) => commit({ type: 'setClip', clipId: clip.id, ...patch }, summary);
function styleSet(clip, key, value, soon = false) {
  clip.style = { ...clip.style, [key]: value };
  live(clip);
  const op = { type: 'setClip', clipId: clip.id, style: { [key]: value } };
  if (soon) commitSoon(`${clip.id}:style.${key}`, op, 'Estilo do texto'); else commit(op, 'Estilo do texto');
}
const styleCtl = (clip, label, key, o) => ctl(label, { ...o, get: () => Number(clip.style?.[key]) || 0, set: v => styleSet(clip, key, v, true) });

/* ---------- Seções ---------- */

function transformSection(clip, kind) {
  const W = state.timeline.settings.width, H = state.timeline.settings.height;
  const isMedia = kind === 'video' || kind === 'image';
  return section('transform', 'Transformação', [
    anim(clip, 'Posição X', 'x', { min: -W, max: W, step: 1, reset: 0 }),
    anim(clip, 'Posição Y', 'y', { min: -H, max: H, step: 1, reset: 0 }),
    anim(clip, 'Escala %', 'scale', { min: 0.05, max: 4, step: 0.01, scale: 100, digits: 0, reset: 1, hardMin: 0.01, hardMax: 20 }),
    anim(clip, 'Rotação °', 'rotation', { min: -180, max: 180, step: 0.5, digits: 1, reset: 0 }),
    anim(clip, 'Opacidade %', 'opacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, reset: 1, hardMin: 0, hardMax: 1 }),
    isMedia ? row2('Ajuste', seg([['contain', 'Conter'], ['cover', 'Preencher'], ['fill', 'Esticar']], clip.transform?.fit || 'contain', v => setClip(clip, { transform: { fit: v } }, 'Ajuste de quadro'))) : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn sm', onclick: () => commit([{ type: 'clearKeyframes', clipId: clip.id, properties: ['x', 'y', 'scale', 'rotation'] }, { type: 'setClip', clipId: clip.id, transform: { x: 0, y: 0, scale: 1, rotation: 0 } }], 'Redefinir transformação'), html: `${icon('reset', 13)} Redefinir` }),
      Object.keys(clip.keyframes || {}).length ? h('button', { class: 'btn sm', onclick: () => commit({ type: 'clearKeyframes', clipId: clip.id }, 'Remover keyframes') }, 'Remover keyframes') : null)
  ]);
}

function cropSection(clip) {
  const c = (label, key) => plain(clip, label, 'transform', key, { min: 0, max: 0.9, step: 0.005, scale: 100, digits: 1, reset: 0 });
  return section('crop', 'Recorte', [c('Topo %', 'cropTop'), c('Base %', 'cropBottom'), c('Esquerda %', 'cropLeft'), c('Direita %', 'cropRight')], { open: false });
}

function speedSection(clip, kind) {
  const isVideo = kind === 'video';
  const ramp = clip.speedRamp;
  const children = [];
  if (clip.freeze) children.push(h('div', { class: 'note' }, 'Quadro congelado: ajuste a duração pela borda do clipe na timeline.'));
  else {
    children.push(ctl('Velocidade', {
      min: 0.1, max: 4, step: 0.05, digits: 2, reset: 1, hardMin: 0.1, hardMax: 8, get: () => clip.speed || 1,
      set: v => { commitSoon(`${clip.id}:speed`, { type: 'setSpeed', clipId: clip.id, speed: v }, 'Velocidade', 450); }
    }));
    children.push(h('div', { class: 'row', style: { flexWrap: 'wrap' } }, [0.25, 0.5, 1, 1.5, 2, 4].map(s => h('button', { class: 'btn sm', onclick: () => commit({ type: 'setSpeed', clipId: clip.id, speed: s }, `Velocidade ${s}x`) }, `${s}x`))));
  }
  if (isVideo && !clip.freeze) {
    children.push(row2('Rampa', selectEl([['', ramp ? (ramp.preset || 'Personalizada') : 'Sem rampa'], ...Object.keys(RAMPS).map(k => [k, k]), ...(ramp ? [['__off', 'Remover rampa']] : [])], '', v => {
      if (v === '__off') return commit({ type: 'setSpeedRamp', clipId: clip.id, speedRamp: null }, 'Remover rampa');
      if (v) commit({ type: 'setSpeedRamp', clipId: clip.id, points: RAMPS[v], preset: v }, `Rampa ${v}`);
    })));
    if (ramp) {
      const pts = ramp.points;
      const send = () => commitSoon(`${clip.id}:ramp`, { type: 'setSpeedRamp', clipId: clip.id, points: pts, preset: 'Personalizada' }, 'Editar rampa', 500);
      children.push(rampCurve(pts));
      pts.forEach((p, i) => children.push(h('div', { class: 'fx-row' },
        h('input', { type: 'number', class: 'field', min: 0, max: 100, step: 1, value: Math.round(p.t * 100), disabled: i === 0 || i === pts.length - 1, title: 'Posição no clipe (%)', onchange: e => { p.t = Math.max(0, Math.min(1, +e.target.value / 100)); send(); } }),
        h('input', { type: 'range', min: 0.1, max: 4, step: 0.05, value: p.speed, title: `${p.speed}x`, oninput: e => { p.speed = +e.target.value; e.target.title = `${p.speed}x`; send(); } }),
        i > 0 && i < pts.length - 1 ? h('button', { class: 'ib', style: { width: '22px', height: '22px' }, title: 'Remover ponto', html: icon('x', 12), onclick: () => commit({ type: 'setSpeedRamp', clipId: clip.id, points: pts.filter(x => x !== p), preset: 'Personalizada' }, 'Editar rampa') }) : h('span'))));
      children.push(h('button', { class: 'btn sm', disabled: pts.length >= 16, onclick: () => {
        let gi = 0; for (let i = 1; i < pts.length; i++) if (pts[i].t - pts[i - 1].t > pts[gi + 1].t - pts[gi].t) gi = i - 1;
        const np = { t: (pts[gi].t + pts[gi + 1].t) / 2, speed: (pts[gi].speed + pts[gi + 1].speed) / 2 };
        commit({ type: 'setSpeedRamp', clipId: clip.id, points: [...pts, np], preset: 'Personalizada' }, 'Adicionar ponto de rampa');
      } }, 'Adicionar ponto'));
      children.push(h('div', { class: 'note' }, 'Clipes com rampa de velocidade são exportados sem o áudio original.'));
    }
  }
  return section('speed', 'Velocidade', children, { open: Boolean(ramp) || Math.abs((clip.speed || 1) - 1) > 0.01 });
}

function rampCurve(pts) {
  const w = 260, hgt = 54;
  const y = s => hgt - 4 - (Math.log2(Math.max(0.1, Math.min(8, s)) / 0.1) / Math.log2(80)) * (hgt - 8);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${(p.t * w).toFixed(1)},${y(p.speed).toFixed(1)}`).join(' ');
  return h('div', { html: `<svg viewBox="0 0 ${w} ${hgt}" style="width:100%;height:${hgt}px;background:#0f0f12;border:1px solid var(--line);border-radius:5px"><line x1="0" x2="${w}" y1="${y(1)}" y2="${y(1)}" stroke="#3a3a45" stroke-dasharray="3 3"/><path d="${d}" fill="none" stroke="#eeb879" stroke-width="1.6"/>${pts.map(p => `<circle cx="${p.t * w}" cy="${y(p.speed)}" r="3" fill="#eeb879"/>`).join('')}</svg>` });
}

function audioSection(clip, kind) {
  const muted = Boolean(clip.audio?.muted);
  return section('audio', kind === 'video' ? 'Áudio do clipe' : 'Áudio', [
    anim(clip, 'Volume %', 'volume', { min: 0, max: 2, step: 0.01, scale: 100, digits: 0, reset: 1, hardMin: 0, hardMax: 4 }),
    plain(clip, 'Fade in (s)', 'audio', 'fadeIn', { min: 0, max: Math.min(10, clip.duration), step: 0.05, digits: 2, reset: 0 }),
    plain(clip, 'Fade out (s)', 'audio', 'fadeOut', { min: 0, max: Math.min(10, clip.duration), step: 0.05, digits: 2, reset: 0 }),
    plain(clip, 'Balanço', 'audio', 'pan', { min: -1, max: 1, step: 0.05, digits: 2, reset: 0 }),
    h('div', { class: 'row' },
      h('button', { class: `btn sm${muted ? ' primary' : ''}`, onclick: () => setClip(clip, { audio: { muted: !muted } }, muted ? 'Ativar som' : 'Silenciar clipe'), html: `${icon(muted ? 'mute' : 'vol', 13)} ${muted ? 'Silenciado' : 'Silenciar'}` }))
  ]);
}

function colorSection(clip) {
  const c = (label, key) => plain(clip, label, 'color', key, { min: -100, max: 100, step: 1, reset: 0 });
  return section('color', 'Cor', [
    c('Exposição', 'exposure'), c('Brilho', 'brightness'), c('Contraste', 'contrast'), c('Saturação', 'saturation'), c('Temperatura', 'temperature'),
    h('div', { class: 'row' }, h('button', { class: 'btn sm', onclick: () => setClip(clip, { color: { exposure: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0 } }, 'Redefinir cor'), html: `${icon('reset', 13)} Redefinir` }))
  ], { open: Object.values(clip.color || {}).some(v => v) });
}

function fadeSection(clip) {
  return section('fades', 'Fade de vídeo', [
    plain(clip, 'Fade in (s)', 'video', 'fadeIn', { min: 0, max: Math.min(5, clip.duration), step: 0.05, digits: 2, reset: 0 }),
    plain(clip, 'Fade out (s)', 'video', 'fadeOut', { min: 0, max: Math.min(5, clip.duration), step: 0.05, digits: 2, reset: 0 })
  ], { open: Boolean(clip.video?.fadeIn || clip.video?.fadeOut) });
}

function transitionSection(clip) {
  const tr = clip.transitionIn || { type: 'none', duration: 0.5 };
  const apply = (type, duration) => type === 'none'
    ? commit({ type: 'removeTransition', clipId: clip.id }, 'Corte seco')
    : commit({ type: 'addTransition', clipId: clip.id, transitionType: type, duration }, 'Transição');
  return section('transition', 'Transição de entrada', [
    row2('Tipo', selectEl(TRANSITIONS, tr.type || 'none', v => apply(v, tr.duration || 0.5))),
    tr.type && tr.type !== 'none' ? ctl('Duração (s)', { min: 0.1, max: 2, step: 0.05, digits: 2, get: () => clip.transitionIn?.duration || 0.5, set: v => commitSoon(`${clip.id}:trans`, { type: 'addTransition', clipId: clip.id, transitionType: tr.type, duration: v }, 'Duração da transição', 450) }) : null
  ], { open: tr.type && tr.type !== 'none' });
}

function animationSection(clip) {
  const side = (key, label) => {
    const a = clip.animation?.[key] || { type: 'none', duration: 0.5 };
    const send = patch => setClip(clip, { animation: { ...(clip.animation || {}), [key]: { ...a, ...patch } } }, 'Animação');
    return [
      row2(label, selectEl(ANIMS, a.type || 'none', v => send({ type: v }))),
      a.type && a.type !== 'none' ? ctl('Duração (s)', { min: 0.1, max: 3, step: 0.05, digits: 2, get: () => clip.animation?.[key]?.duration || 0.5, set: v => { clip.animation = { ...(clip.animation || {}), [key]: { ...a, duration: v } }; live(clip); commitSoon(`${clip.id}:anim.${key}`, { type: 'setClip', clipId: clip.id, animation: clip.animation }, 'Animação'); } }) : null
    ];
  };
  const has = ['in', 'out'].some(k => clip.animation?.[k]?.type && clip.animation[k].type !== 'none');
  return section('animation', 'Animação', [...side('in', 'Entrada'), ...side('out', 'Saída')], { open: has });
}

function compositeSection(clip) {
  const fx = clip.effects || [];
  const sendFx = (list, soon) => {
    clip.effects = list;
    live(clip);
    const op = { type: 'setEffects', clipId: clip.id, effects: list };
    if (soon) commitSoon(`${clip.id}:fx`, op, 'Efeitos'); else commit(op, 'Efeitos');
  };
  return section('composite', 'Mesclagem e efeitos', [
    row2('Mesclagem', selectEl(C.BLEND_MODES.map(m => [m, BLEND_LABEL[m] || m]), clip.blendMode || 'normal', v => commit({ type: 'setBlend', clipId: clip.id, blendMode: v }, 'Modo de mesclagem'))),
    ...fx.map((f, i) => h('div', { class: 'fx-row' },
      h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', checked: f.enabled !== false, onchange: e => sendFx(fx.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x))) }), FX_LABEL[f.type] || f.type),
      h('input', { type: 'range', min: 0, max: 100, step: 1, value: f.amount, oninput: e => sendFx(fx.map((x, j) => (j === i ? { ...x, amount: +e.target.value } : x)), true) }),
      h('button', { class: 'ib', style: { width: '22px', height: '22px' }, title: 'Remover efeito', html: icon('x', 12), onclick: () => sendFx(fx.filter((_, j) => j !== i)) }))),
    row2('Adicionar', selectEl([['', 'Efeito…'], ...C.EFFECT_TYPES.filter(t => !fx.some(f => f.type === t)).map(t => [t, FX_LABEL[t] || t])], '', v => { if (v) sendFx([...fx, { type: v, amount: v === 'blur' ? 25 : 70, enabled: true }]); }))
  ], { open: fx.length > 0 || (clip.blendMode && clip.blendMode !== 'normal') });
}

function maskSection(clip) {
  const m = clip.mask;
  const setMask = (patch, summary = 'Máscara') => commit({ type: 'setMask', clipId: clip.id, mask: patch }, summary);
  const types = [['none', 'Sem máscara'], ['rect', 'Retângulo'], ['rounded', 'Arredondado'], ['ellipse', 'Elipse'], ...Object.keys(POLYGONS).map(k => [`poly:${k}`, k])];
  const cur = !m ? 'none' : m.type === 'polygon' ? (`poly:${Object.keys(POLYGONS).find(k => JSON.stringify(POLYGONS[k]) === JSON.stringify(m.points)) || ''}`) : m.type;
  const children = [row2('Forma', selectEl(m && m.type === 'polygon' && !types.some(t => t[0] === cur) ? [...types, [cur, 'Personalizada']] : types, cur, v => {
    if (v === 'none') return commit({ type: 'setMask', clipId: clip.id, mask: null }, 'Remover máscara');
    if (v.startsWith('poly:')) return setMask({ ...(m || { x: 0, y: 0, w: 0.7, h: 0.7 }), type: 'polygon', points: POLYGONS[v.slice(5)] });
    setMask({ ...(m || { x: 0, y: 0, w: 0.6, h: 0.6 }), type: v });
  }))];
  if (m) {
    const a = (label, key, o) => anim(clip, label, `mask.${key}`, o);
    children.push(
      a('Centro X %', 'x', { min: -0.6, max: 0.6, step: 0.005, scale: 100, digits: 1, reset: 0 }),
      a('Centro Y %', 'y', { min: -0.6, max: 0.6, step: 0.005, scale: 100, digits: 1, reset: 0 }),
      a('Largura %', 'w', { min: 0.02, max: 1.5, step: 0.005, scale: 100, digits: 1 }),
      a('Altura %', 'h', { min: 0.02, max: 1.5, step: 0.005, scale: 100, digits: 1 }),
      a('Suavização', 'feather', { min: 0, max: 200, step: 1 }),
      ctl('Rotação °', { min: -180, max: 180, step: 1, reset: 0, get: () => clip.mask?.rotation || 0, set: v => { clip.mask.rotation = v; live(clip); commitSoon(`${clip.id}:mask.rot`, { type: 'setMask', clipId: clip.id, mask: { ...clip.mask } }, 'Máscara'); } }),
      h('div', { class: 'row' },
        h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', checked: m.invert, onchange: e => setMask({ ...clip.mask, invert: e.target.checked }) }), 'Inverter'),
        h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', checked: m.enabled !== false, onchange: e => setMask({ ...clip.mask, enabled: e.target.checked }) }), 'Ativa')));
  }
  return section('mask', 'Máscara', children, { open: Boolean(m) });
}

function chromaSection(clip) {
  const ck = clip.chromaKey;
  const send = (patch, soon) => {
    clip.chromaKey = { enabled: true, color: '#00ff00', tolerance: 40, softness: 20, spill: 50, ...(clip.chromaKey || {}), ...patch };
    live(clip);
    const op = { type: 'setChromaKey', clipId: clip.id, chromaKey: clip.chromaKey };
    if (soon) commitSoon(`${clip.id}:chroma`, op, 'Chroma key'); else commit(op, 'Chroma key');
  };
  const children = [h('div', { class: 'row' },
    h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', checked: Boolean(ck?.enabled), onchange: e => send({ enabled: e.target.checked }) }), 'Remover cor de fundo'),
    h('span', { style: { flex: 1 } }),
    ck ? h('button', { class: 'btn sm', onclick: () => commit({ type: 'setChromaKey', clipId: clip.id, chromaKey: null }, 'Remover chroma key') }, 'Limpar') : null)];
  if (ck) {
    const c = (label, key) => ctl(label, { min: 0, max: 100, step: 1, get: () => clip.chromaKey?.[key] ?? 0, set: v => send({ [key]: v }, true) });
    children.push(
      row2('Cor-chave', colorEl(ck.color, v => send({ color: v }, true)),
        h('button', { class: 'btn sm', title: 'Escolher a cor clicando no preview', html: `${icon('picker', 13)} Conta-gotas`, onclick: () => {
          clip.chromaKey.enabled = false; // mostra a cor original para a coleta
          startPick('color', 'Clique na cor que deve ficar transparente', hex => send({ color: hex, enabled: true }));
        } })),
      c('Tolerância', 'tolerance'), c('Suavidade', 'softness'), c('Anti-spill', 'spill'));
  }
  return section('chroma', 'Chroma key', children, { open: Boolean(ck) });
}

function trackingSection(clip) {
  const t = state.playhead;
  const source = state.timeline.clips.filter(c => c.id !== clip.id && clipKind(c) === 'video' && !c.freeze && !c.speedRamp && t >= c.start && t < c.start + c.duration)
    .sort((a, b) => (trackById(b.trackId)?.index || 0) - (trackById(a.trackId)?.index || 0))[0];
  const run = () => {
    if (!source) return toast('Posicione o playhead sobre o vídeo que contém o objeto');
    startPick('region', 'Arraste um retângulo sobre o objeto a seguir', async region => {
      const norm = regionToClip(region, source);
      if (!norm || norm.w < 0.01 || norm.h < 0.01) return toast('Região fora do vídeo', true);
      const W = state.timeline.settings.width, H = state.timeline.settings.height;
      const lt = localTime(clip);
      const offsetX = Math.round(C.prop(clip, 'x', lt) - (region.x + region.w / 2 - W / 2));
      const offsetY = Math.round(C.prop(clip, 'y', lt) - (region.y + region.h / 2 - H / 2));
      toast('Rastreando movimento…');
      try {
        const res = await api(`/projects/${state.projectId}/tracking`, { json: { clipId: source.id, targetClipId: clip.id, region: norm, at: Math.max(t, clip.start), until: clip.start + clip.duration, offsetX, offsetY } });
        toast(`Tracking aplicado: ${res.keyframes} keyframes (confiança ${Math.round(res.averageScore * 100)}%)`);
        state.showKf = true;
        await reloadTimeline(true);
      } catch (err) { toast(err.message, true); }
    });
  };
  return section('tracking', 'Tracking de movimento', [
    h('div', { class: 'note', style: { margin: 0 } }, source ? `Faz este elemento seguir um objeto de "${source.label || source.mediaName}" a partir do playhead, gravando keyframes de posição.` : 'Posicione o playhead onde este elemento aparece sobre um clipe de vídeo.'),
    h('button', { class: 'btn sm', disabled: !source, onclick: run, html: `${icon('target', 13)} Seguir objeto do vídeo` })
  ], { open: false });
}

function textSection(clip, kind) {
  const s = clip.style || {};
  const ta = h('textarea', { class: 'field', id: 'insp-text', value: clip.text || '', placeholder: 'Digite o texto',
    oninput: e => { clip.text = e.target.value; live(clip); commitSoon(`${clip.id}:text`, { type: 'setClip', clipId: clip.id, text: e.target.value }, 'Editar texto', 500); } });
  const toggles = ['bold', 'italic', 'uppercase'].filter(k => s[k]);
  const fonts = [...new Set([s.fontFamily, ...state.fonts].filter(Boolean))];
  return [
    section('text', kind === 'caption' ? 'Legenda' : 'Texto', [
      ta,
      row2('Predefinição', selectEl([['', '—'], ...Object.entries(C.TEXT_PRESETS).map(([k, p]) => [k, p.label])], s.preset || '', v => { if (v) setClip(clip, { style: { ...C.TEXT_PRESETS[v].style, preset: v }, animation: C.TEXT_PRESETS[v].animation || undefined }, 'Predefinição de texto'); })),
      row2('Fonte', selectEl(fonts.map(f => [f, f]), s.fontFamily, v => styleSet(clip, 'fontFamily', v))),
      styleCtl(clip, 'Tamanho', 'fontSize', { min: 12, max: 300, step: 1, hardMin: 8, hardMax: 400 }),
      row2('Estilo', seg([['bold', 'B', 'Negrito'], ['italic', 'I', 'Itálico'], ['uppercase', 'AA', 'Maiúsculas']], toggles, k => styleSet(clip, k, !s[k])), colorEl(s.color, v => styleSet(clip, 'color', v, true))),
      row2('Alinhar', seg([['left', 'Esq.'], ['center', 'Centro'], ['right', 'Dir.']], s.align || 'center', v => styleSet(clip, 'align', v))),
      styleCtl(clip, 'Espaçamento', 'letterSpacing', { min: -5, max: 40, step: 0.5, digits: 1 }),
      styleCtl(clip, 'Entrelinha', 'lineHeight', { min: 0.8, max: 2.5, step: 0.05, digits: 2 }),
      styleCtl(clip, 'Largura máx %', 'maxWidth', { min: 0.1, max: 1, step: 0.01, scale: 100, digits: 0 }),
      kind === 'caption' ? h('button', { class: 'btn sm primary', onclick: () => commit({ type: 'styleAllCaptions', style: clip.style, transform: { x: clip.transform.x, y: clip.transform.y, scale: clip.transform.scale }, animation: clip.animation }, 'Estilo aplicado a todas as legendas') }, 'Aplicar a todas as legendas') : null
    ]),
    section('textbg', 'Fundo e contorno', [
      row2('Fundo', colorEl(s.bgColor || '#000000', v => styleSet(clip, 'bgColor', v, true))),
      styleCtl(clip, 'Opac. fundo %', 'bgOpacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0 }),
      styleCtl(clip, 'Margem', 'bgPadding', { min: 0, max: 80, step: 1 }),
      styleCtl(clip, 'Raio', 'bgRadius', { min: 0, max: 80, step: 1 }),
      row2('Contorno', colorEl(s.strokeColor || '#000000', v => styleSet(clip, 'strokeColor', v, true))),
      styleCtl(clip, 'Espessura', 'strokeWidth', { min: 0, max: 20, step: 0.5, digits: 1 }),
      row2('Barra lateral', h('input', { type: 'checkbox', checked: Boolean(s.accentBar), onchange: e => styleSet(clip, 'accentBar', e.target.checked) }), colorEl(s.accentColor || '#eeb879', v => styleSet(clip, 'accentColor', v, true)))
    ], { open: Boolean(s.bgOpacity || s.strokeWidth) }),
    section('textshadow', 'Sombra', [
      row2('Cor', colorEl(s.shadowColor || '#000000', v => styleSet(clip, 'shadowColor', v, true))),
      styleCtl(clip, 'Opacidade %', 'shadowOpacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0 }),
      styleCtl(clip, 'Desfoque', 'shadowBlur', { min: 0, max: 60, step: 1 }),
      styleCtl(clip, 'Desloc. X', 'shadowX', { min: -40, max: 40, step: 1 }),
      styleCtl(clip, 'Desloc. Y', 'shadowY', { min: -40, max: 40, step: 1 })
    ], { open: Boolean(s.shadowOpacity) })
  ];
}

/* ---------- Projeto (sem seleção) ---------- */

function loadHistory() {
  api(`/projects/${state.projectId}/timeline/history`).then(r => { historyCache = { rev: state.timeline.revision, items: r.revisions || [] }; if (!state.selection.size) render(); }).catch(() => {});
}

function projectPanel() {
  const tl = state.timeline;
  const st = tl.settings;
  const audioTracks = sortedTracks().filter(t => t.type === 'audio' || t.type === 'video');
  if (!historyCache || historyCache.rev !== tl.revision) loadHistory();
  const duck = st.audioDucking || {};
  const out = [
    section('project', 'Projeto', [
      row2('Proporção', seg([['16:9', '16:9'], ['9:16', '9:16'], ['1:1', '1:1']], st.aspectRatio, v => commit({ type: 'setSettings', aspectRatio: v }, `Formato ${v}`))),
      row2('Resolução', selectEl([['720p', '720p'], ['1080p', '1080p'], ['4k', '4K']], st.resolution || '1080p', v => commit({ type: 'setSettings', resolution: v }, `Resolução ${v}`))),
      row2('Quadros/s', seg([[24, '24'], [30, '30'], [60, '60']], st.fps, v => commit({ type: 'setSettings', fps: v }, `${v} fps`))),
      h('div', { class: 'note', style: { margin: 0 } }, `${st.width}×${st.height} · duração ${fmtTime(tl.duration, fps())} · ${tl.clips.length} clipes`)
    ]),
    section('mix', 'Mixagem das faixas', [
      ...audioTracks.map(t => ctl(t.name, { min: 0, max: 2, step: 0.01, scale: 100, digits: 0, reset: 1, get: () => t.volume ?? 1, set: v => { t.volume = v; requestRender(); commitSoon(`trk:${t.id}`, { type: 'updateTrack', trackId: t.id, volume: v }, 'Volume da faixa'); } })),
      h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', checked: Boolean(duck.enabled), onchange: e => commit({ type: 'configureDucking', enabled: e.target.checked }, 'Ducking') }), 'Abaixar a música quando houver narração (aplicado na exportação)')
    ]),
    section('history', 'Histórico de operações', (historyCache?.items || []).slice(0, 40).map(r => h('div', { class: 'hist-item', style: { cursor: 'pointer', padding: '5px 0' }, title: 'Clique para restaurar esta versão', onclick: async () => {
      if (r.revision === tl.revision || !confirm(`Restaurar a timeline para "${r.summary || r.revision}"?`)) return;
      try { await api(`/projects/${state.projectId}/timeline/restore`, { json: { targetRevision: r.revision } }); await reloadTimeline(true); toast('Versão restaurada'); } catch (err) { toast(err.message, true); }
    } }, h('b', {}, r.summary || r.revision), `${r.revision.replace('revision-', '#')} · ${r.updatedBy}${r.savedAt ? ' · ' + new Date(r.savedAt).toLocaleTimeString() : ''}`)), { open: false })
  ];
  return out;
}

/* ---------- Render ---------- */

function render() {
  if (!bodyEl || !state.timeline) return;
  if (interacting) { pendingRender = true; return; }
  const ae = document.activeElement;
  if (ae && bodyEl.contains(ae) && (ae.tagName === 'TEXTAREA' || (ae.tagName === 'INPUT' && ['number', 'text'].includes(ae.type)))) {
    // digitação em andamento: só atualiza valores, sem reconstruir
    const c = primaryClip();
    if (c && bodyEl.dataset.clip === c.id) { for (const fn of refreshers) fn(); return; }
  }
  refreshers = [];
  const clip = primaryClip();
  const count = state.selection.size;
  const top = bodyEl.dataset.clip === (clip?.id || '') ? bodyEl.scrollTop : 0;
  bodyEl.dataset.clip = clip?.id || '';
  if (!clip) {
    headEl.replaceChildren(h('b', {}, state.project?.title || 'Projeto'), h('span', { class: 'chip', style: { background: '#3a3a45' } }, 'Projeto'));
    bodyEl.replaceChildren(...projectPanel());
    return;
  }
  const kind = clipKind(clip);
  const media = clip.mediaName ? mediaByName(clip.mediaName) : null;
  headEl.replaceChildren(h('b', { title: clip.label }, count > 1 ? `${count} clipes selecionados` : (clip.label || clip.mediaName || 'Clipe')), h('span', { class: 'chip', style: { background: KIND_COLOR[kind], color: '#111' } }, KIND_LABEL[kind]));
  const secs = [];
  if (trackById(clip.trackId)?.locked) secs.push(h('div', { class: 'note', style: { padding: '0 12px' } }, 'A faixa deste clipe está bloqueada.'));
  if (kind === 'audio' || kind === 'music') secs.push(audioSection(clip, kind), speedSection(clip, kind));
  else if (kind === 'text' || kind === 'caption') secs.push(...textSection(clip, kind), transformSection(clip, kind), animationSection(clip), compositeSection(clip), kind === 'text' ? maskSection(clip) : null, trackingSection(clip));
  else {
    secs.push(transformSection(clip, kind), cropSection(clip));
    if (kind === 'video') secs.push(speedSection(clip, kind));
    if (kind === 'video' && media?.audio !== false) secs.push(audioSection(clip, kind));
    secs.push(colorSection(clip), fadeSection(clip), transitionSection(clip), animationSection(clip), compositeSection(clip), maskSection(clip), chromaSection(clip), trackingSection(clip));
  }
  if (kind === 'text') secs.splice(4, 0, transitionSection(clip));
  bodyEl.replaceChildren(...secs.filter(Boolean));
  bodyEl.scrollTop = top;
}

export function mountInspector(root) {
  headEl = h('div', { class: 'insp-head' });
  bodyEl = h('div', { class: 'insp-body' });
  root.append(headEl, bodyEl);
  bodyEl.addEventListener('pointerdown', ev => { if (ev.target.matches('input[type=range]')) interacting = true; });
  window.addEventListener('pointerup', () => {
    if (!interacting) return;
    interacting = false;
    if (pendingRender) { pendingRender = false; setTimeout(render, 0); }
  });
  on('selection', render);
  on('timeline', render);
  on('project', () => { historyCache = null; render(); });
  on('playhead', d => { if (!d?.playing) for (const fn of refreshers) fn(); });
  on('livechange', () => { if (!interacting) for (const fn of refreshers) fn(); });
  on('focus-text', d => {
    if (d?.clipId && !state.selection.has(d.clipId)) select(d.clipId);
    setTimeout(() => { const ta = document.getElementById('insp-text'); if (ta) { ta.focus(); ta.select(); } }, 30);
  });
}
