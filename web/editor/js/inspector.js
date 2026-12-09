// Inspetor: propriedades contextuais do clipe selecionado (com keyframes) ou do projeto.
import { state, C, on, emit, h, toast, api, commit, commitSoon, primaryClip, selectedClips, clipKind, mediaByName, trackById, sortedTracks, reloadTimeline, refreshMedias, localTime, hasKeyframes, keyframeAt, valueNow, setLocal, animatableOps, toggleKeyframe, fmtTime, fmtDur, fps, select, setPlayhead, fmtNum } from './store.js';
import { icon } from './icons.js';
import { requestRender, startPick, regionToClip } from './player.js';
import { pasteKeyframeAtPlayhead } from './timeline.js';
import { reverseClip, cleanImage, smoothSlow, deriveJob, cancelDerive } from './actions.js';
import { VOICE_FX, cleanState, derivedSpec } from './clean-audio.js';
import { graphicSections } from './director.js';
import { compositionSection } from './creative.js';
import { depthSourceSection, depthLayerSection } from './depth.js';
import { openConfirmModal } from './home.js';

const KIND_LABEL = { video: 'Vídeo', image: 'Imagem', text: 'Texto', caption: 'Legenda', audio: 'Áudio', music: 'Música', graphic: 'Gráfico', motion: 'Motion' };
const KIND_COLOR = { video: 'var(--c-video)', image: 'var(--c-image)', text: 'var(--c-text)', caption: 'var(--c-caption)', audio: 'var(--c-audio)', music: 'var(--c-music)', graphic: 'var(--c-graphic)', motion: 'var(--c-graphic)' };
const TRANSITIONS = [['none', 'Corte seco'], ...window.CSCompositor.TRANSITIONS.map(t => [t.id, t.label])];
const ANIMS = [['none', 'Nenhuma'], ...window.CSCompositor.ANIMATIONS.map(a => [a.id, a.label])];
const LOOPS = [['none', 'Nenhuma'], ...window.CSCompositor.LOOP_ANIMATIONS.map(a => [a.id, a.label])];
// só em texto: animam o bloco por partes (compositor.TEXT_UNIT_ANIMS)
const TEXT_ANIMS = [['words', 'Palavra a palavra'], ['letters', 'Letra a letra'], ['typewriter', 'Máquina de escrever']];
/** Duração inicial que deixa cada parte com tempo de ser lida. */
function unitAnimDuration(type, text) {
  const t = String(text || '').trim();
  const words = t.split(/\s+/).filter(Boolean).length, chars = t.replace(/\s+/g, '').length;
  const v = type === 'words' ? words * 0.18 : type === 'letters' ? chars * 0.035 : chars * 0.055;
  return Math.round(Math.max(0.5, Math.min(type === 'typewriter' ? 6 : 3, v)) * 20) / 20;
}
const BLEND_LABEL = { normal: 'Normal', multiply: 'Multiplicar', screen: 'Tela', overlay: 'Sobrepor', darken: 'Escurecer', lighten: 'Clarear', 'color-dodge': 'Subexposição', 'color-burn': 'Superexposição', 'hard-light': 'Luz direta', 'soft-light': 'Luz suave', difference: 'Diferença', exclusion: 'Exclusão', hue: 'Matiz', saturation: 'Saturação', color: 'Cor', luminosity: 'Luminosidade', lighter: 'Adicionar' };
const FX_LABEL = { blur: 'Desfoque', grayscale: 'P&B', sepia: 'Sépia', invert: 'Inverter', hue: 'Matiz', vignette: 'Vinheta' };
const RAMPS = {
  'Acelerar': [{ t: 0, speed: 0.5 }, { t: 1, speed: 2.5 }],
  'Desacelerar': [{ t: 0, speed: 2.5 }, { t: 1, speed: 0.5 }],
  'Bullet time': [{ t: 0, speed: 2 }, { t: 0.4, speed: 2 }, { t: 0.5, speed: 0.25 }, { t: 0.6, speed: 2 }, { t: 1, speed: 2 }],
  'Herói': [{ t: 0, speed: 1 }, { t: 0.4, speed: 1 }, { t: 0.5, speed: 0.3 }, { t: 0.75, speed: 0.3 }, { t: 0.85, speed: 1 }, { t: 1, speed: 1 }],
  'Flash in/out': [{ t: 0, speed: 3 }, { t: 0.25, speed: 1 }, { t: 0.75, speed: 1 }, { t: 1, speed: 3 }],
  'Montagem': [{ t: 0, speed: 1 }, { t: 0.3, speed: 3 }, { t: 0.5, speed: 0.4 }, { t: 0.7, speed: 3 }, { t: 1, speed: 1 }],
  'Salto': [{ t: 0, speed: 1 }, { t: 0.42, speed: 1 }, { t: 0.5, speed: 5 }, { t: 0.6, speed: 5 }, { t: 0.68, speed: 1 }, { t: 1, speed: 1 }],
  'Pulso': [{ t: 0, speed: 1 }, { t: 0.25, speed: 2.5 }, { t: 0.5, speed: 1 }, { t: 0.75, speed: 2.5 }, { t: 1, speed: 1 }]
};
const POLYGONS = {
  'Triângulo': [[0, -0.5], [0.5, 0.5], [-0.5, 0.5]],
  'Losango': [[0, -0.5], [0.5, 0], [0, 0.5], [-0.5, 0]],
  'Hexágono': [[-0.25, -0.5], [0.25, -0.5], [0.5, 0], [0.25, 0.5], [-0.25, 0.5], [-0.5, 0]],
  'Estrela': Array.from({ length: 10 }, (_, i) => { const r = i % 2 ? 0.2 : 0.5; const a = (i * Math.PI) / 5 - Math.PI / 2; return [+(Math.cos(a) * r).toFixed(3), +(Math.sin(a) * r).toFixed(3)]; }),
  'Seta': [[-0.5, -0.2], [0.1, -0.2], [0.1, -0.5], [0.5, 0], [0.1, 0.5], [0.1, 0.2], [-0.5, 0.2]]
};

let headEl, bodyEl;
const section = (...a) => sectionDetails(...a);
let refreshers = [];
let interacting = false;
let pendingRender = false;
let historyCache = null;
const openState = {};

const live = clip => { requestRender(); emit('livechange', { clipId: clip.id }); };
const num = (v, d = 2) => { const p = 10 ** d; return Math.round(v * p) / p; };

function sectionDetails(id, title, children, { open = true, extra = null } = {}) {
  const isOpen = openState[id] ?? open;
  const el = h('details', { class: 'sec', open: isOpen }, h('summary', {}, title, h('span', { class: 'sp' }), extra), h('div', { class: 'in' }, children));
  el.addEventListener('toggle', () => { openState[id] = el.open; });
  return el;
}

const PROP_LABELS = {
  x: 'Posição X', y: 'Posição Y', scale: 'Escala', rotation: 'Rotação', opacity: 'Opacidade', volume: 'Volume',
  'mask.x': 'Máscara X', 'mask.y': 'Máscara Y', 'mask.w': 'Máscara Larg.', 'mask.h': 'Máscara Alt.', 'mask.feather': 'Suavização'
};
const PROP_STEP = { scale: 0.01, opacity: 0.01, volume: 0.01, rotation: 0.5, 'mask.x': 0.01, 'mask.y': 0.01, 'mask.w': 0.01, 'mask.h': 0.01, 'mask.feather': 1 };

function jumpKf(clip, prop, dir) {
  const list = [...(clip.keyframes?.[prop] || [])].sort((a, b) => a.t - b.t);
  if (!list.length) return;
  const lt = localTime(clip);
  const eps = 0.02;
  const target = dir < 0
    ? ([...list].reverse().find(k => k.t < lt - eps) || list[list.length - 1])
    : (list.find(k => k.t > lt + eps) || list[0]);
  state.activeKf = { clipId: clip.id, prop, t: target.t };
  setPlayhead(clip.start + target.t);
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
  let kfNav = null;
  let kfBtn = null;
  let prevKfBtn = null;
  let nextKfBtn = null;
  if (o.kf) {
    prevKfBtn = h('button', { class: 'kf-nav-btn', title: 'Keyframe anterior', onclick: () => jumpKf(o.kf.clip, o.kf.prop, -1) }, '‹');
    kfBtn = h('button', { class: 'kf', title: 'Adicionar/remover keyframe no playhead', onclick: () => toggleKeyframe(o.kf.clip, o.kf.prop) });
    nextKfBtn = h('button', { class: 'kf-nav-btn', title: 'Próximo keyframe', onclick: () => jumpKf(o.kf.clip, o.kf.prop, 1) }, '›');
    kfNav = h('div', { class: 'kf-nav' }, prevKfBtn, kfBtn, nextKfBtn);
  }
  const sync = () => {
    if (document.activeElement !== field) field.value = shown();
    range.value = shown();
    if (kfBtn) {
      const has = hasKeyframes(o.kf.clip, o.kf.prop);
      kfBtn.classList.toggle('has', has);
      kfBtn.classList.toggle('at', keyframeAt(o.kf.clip, o.kf.prop) >= 0);
      prevKfBtn.style.display = has ? '' : 'none';
      nextKfBtn.style.display = has ? '' : 'none';
    }
  };
  sync();
  const row = h('div', { class: `ctl${o.kf ? '' : ' nokf'}` }, h('label', { title: label }, label), range, field, kfNav);
  refreshers.push(() => { if (row.isConnected) sync(); });
  return row;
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
    isMedia ? row2('Layout', selectEl([['', 'Escolher…'], ['full', 'Tela cheia'], ['pip-bottom-right', 'PiP inferior direito'], ['pip-bottom-left', 'PiP inferior esquerdo'], ['pip-top-right', 'PiP superior direito'], ['pip-top-left', 'PiP superior esquerdo'], ['split-left', 'Metade esquerda'], ['split-right', 'Metade direita'], ['split-top', 'Metade superior'], ['split-bottom', 'Metade inferior']], '', v => v && commit({ type: 'applyLayout', clipId: clip.id, layout: v }, 'Enquadramento'))) : null,
    anim(clip, 'Posição X', 'x', { min: -W, max: W, step: 1, reset: 0 }),
    anim(clip, 'Posição Y', 'y', { min: -H, max: H, step: 1, reset: 0 }),
    anim(clip, 'Escala %', 'scale', { min: 0.05, max: 4, step: 0.01, scale: 100, digits: 0, reset: 1, hardMin: 0.01, hardMax: 20 }),
    anim(clip, 'Rotação °', 'rotation', { min: -180, max: 180, step: 0.5, digits: 1, reset: 0 }),
    anim(clip, 'Opacidade %', 'opacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, reset: 1, hardMin: 0, hardMax: 1 }),
    isMedia ? plain(clip, 'Cantos px', 'video', 'radius', {min:0,max:200,step:1,reset:0}) : null,
    isMedia ? plain(clip, 'Borda px', 'video', 'borderWidth', {min:0,max:40,step:1,reset:0}) : null,
    isMedia ? plain(clip, 'Sombra px', 'video', 'shadow', {min:0,max:100,step:1,reset:0}) : null,
    isMedia ? row2('Ajuste', seg([['contain', 'Conter'], ['cover', 'Preencher'], ['fill', 'Esticar']], clip.transform?.fit || 'contain', v => setClip(clip, { transform: { fit: v } }, 'Ajuste de quadro'))) : null,
    isMedia ? h('div', { class: 'row' }, toggleEl('Fundo desfocado', Boolean(clip.fill), v => setClip(clip, { fill: v ? true : null }, v ? 'Fundo desfocado' : 'Sem fundo desfocado'),
      { title: 'Onde a imagem não cobre o formato, o próprio vídeo desfocado no lugar das tarjas' })) : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn sm', onclick: () => commit([{ type: 'clearKeyframes', clipId: clip.id, properties: ['x', 'y', 'scale', 'rotation'] }, { type: 'setClip', clipId: clip.id, transform: { x: 0, y: 0, scale: 1, rotation: 0 } }], 'Redefinir transformação'), html: `${icon('reset', 13)} Redefinir` }),
      Object.keys(clip.keyframes || {}).length ? h('button', { class: 'btn sm', onclick: () => commit({ type: 'clearKeyframes', clipId: clip.id }, 'Remover keyframes') }, 'Remover keyframes') : null)
  ]);
}

function cropSection(clip) {
  const c = (label, key) => plain(clip, label, 'transform', key, { min: 0, max: 0.9, step: 0.005, scale: 100, digits: 1, reset: 0 });
  return section('crop', 'Recorte', [c('Topo %', 'cropTop'), c('Base %', 'cropBottom'), c('Esquerda %', 'cropLeft'), c('Direita %', 'cropRight')], { open: false });
}

function speedSection(clip, kind, section = sectionDetails) {
  const isVideo = kind === 'video';
  const ramp = clip.speedRamp;
  const children = [];
  if (clip.freeze) {
    children.push(h('div', { class: 'note' }, 'Quadro congelado: ajuste a duração pela borda do clipe na timeline.'));
    children.push(h('div', { class: 'row' }, toggleEl('Manter áudio original durante quadro congelado', clip.audio?.playDuringFreeze, on => commit({ type: 'setAudio', clipId: clip.id, playDuringFreeze: on }, 'Áudio no quadro congelado'))));
  } else {
    children.push(ctl('Velocidade', {
      min: 0.1, max: 4, step: 0.05, digits: 2, reset: 1, hardMin: 0.1, hardMax: 8, get: () => clip.speed || 1,
      set: v => { commitSoon(`${clip.id}:speed`, { type: 'setSpeed', clipId: clip.id, speed: v }, 'Velocidade', 450); }
    }));
    children.push(h('div', { class: 'row', style: { flexWrap: 'wrap' } }, [0.25, 0.5, 1, 1.5, 2, 4].map(s => h('button', { class: 'btn sm', onclick: () => commit({ type: 'setSpeed', clipId: clip.id, speed: s }, `Velocidade ${s}x`) }, `${s}x`))));
  }
  if (clip.mediaName && !clip.freeze && (kind === 'video' || kind === 'audio')) children.push(reverseButton(clip));
  if (isVideo && clip.mediaName && !clip.freeze && !ramp) {
    if (clip.smoothFrom || (clip.speed || 1) < 0.999) children.push(smoothButton(clip));
    else children.push(h('div', { class: 'note' }, 'Câmera lenta suave: reduza a velocidade abaixo de 1× para interpolar quadros por fluxo óptico ou mesclagem.'));
  }
  // repetir: o clipe recomeça quando a mídia acaba (animações Lottie, GIFs, fundos em loop); a borda passa a esticar sem limite
  if (isVideo && clip.mediaName && !clip.freeze && !clip.compound && !clip.multicam) children.push(h('div', { class: 'row' }, toggleEl('Repetir em loop', clip.audio?.loop, v => commit({ type: 'setAudio', clipId: clip.id, loop: v }, v ? 'Repetir em loop' : 'Parar de repetir'), { title: 'Quando a mídia chega ao fim, recomeça do início. Estique a borda do clipe para repetir quantas vezes quiser.' })));
  if (isVideo && !clip.freeze) {
    children.push(rampPresets(clip, ramp));
    if (ramp) {
      const pts = ramp.points;
      const send = () => commitSoon(`${clip.id}:ramp`, { type: 'setSpeedRamp', clipId: clip.id, points: pts, preset: 'Personalizada' }, 'Editar rampa', 500);
      const rowRefs = [];
      let syncCurve = () => {};
      const curveEl = rampCurve(clip, pts, (idx, pt) => {
        const ref = rowRefs[idx];
        if (ref) {
          ref.tEl.value = Math.round(pt.t * 100);
          ref.sEl.value = pt.speed;
          ref.sEl.title = `${fmtNum(pt.speed, 2)}x`;
        }
      });
      syncCurve = curveEl._syncCurve;
      children.push(curveEl);
      pts.forEach((p, i) => {
        const tEl = h('input', {
          type: 'number', class: 'field', min: 0, max: 100, step: 1, value: Math.round(p.t * 100),
          disabled: i === 0 || i === pts.length - 1, title: 'Posição no clipe (%)',
          onchange: e => {
            const minT = i === 0 ? 0 : pts[i - 1].t + 0.01;
            const maxT = i === pts.length - 1 ? 1 : pts[i + 1].t - 0.01;
            p.t = Math.max(minT, Math.min(maxT, +e.target.value / 100));
            e.target.value = Math.round(p.t * 100);
            syncCurve();
            send();
          }
        });
        const sEl = h('input', {
          type: 'range', min: 0.1, max: 8, step: 0.05, value: p.speed, title: `${p.speed}x`,
          oninput: e => { p.speed = +e.target.value; e.target.title = `${fmtNum(p.speed, 2)}x`; syncCurve(); send(); }
        });
        rowRefs.push({ tEl, sEl });
        children.push(h('div', { class: 'fx-row' },
          tEl, sEl,
          i > 0 && i < pts.length - 1 ? h('button', { class: 'ib', style: { width: '22px', height: '22px' }, title: 'Remover ponto', html: icon('x', 12), onclick: () => commit({ type: 'setSpeedRamp', clipId: clip.id, points: pts.filter(x => x !== p), preset: 'Personalizada' }, 'Editar rampa') }) : h('span')));
      });
      children.push(h('button', { class: 'btn sm', disabled: pts.length >= 16, onclick: () => {
        let gi = 0; for (let i = 1; i < pts.length; i++) if (pts[i].t - pts[i - 1].t > pts[gi + 1].t - pts[gi].t) gi = i - 1;
        const np = { t: (pts[gi].t + pts[gi + 1].t) / 2, speed: (pts[gi].speed + pts[gi + 1].speed) / 2 };
        commit({ type: 'setSpeedRamp', clipId: clip.id, points: [...pts, np], preset: 'Personalizada' }, 'Adicionar ponto de rampa');
      } }, 'Adicionar ponto'));
      children.push(h('div', { class: 'row' }, toggleEl('Preservar áudio na rampa (time-stretch)', !clip.audio?.muteOnSpeedRamp, on => commit({ type: 'setAudio', clipId: clip.id, muteOnSpeedRamp: !on }, 'Áudio na rampa'))));
    }
  }
  return section('speed', 'Velocidade', children, { open: true });
}

/** Curvas prontas em miniatura: a forma da curva diz mais que o nome. */
function rampPresets(clip, ramp) {
  const W = 58, H = 26;
  const y = s => 3 + (1 - Math.log2(Math.max(0.1, Math.min(8, s)) / 0.1) / Math.log2(80)) * (H - 6);
  const mini = pts => {
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${(2 + p.t * (W - 4)).toFixed(1)} ${y(p.speed).toFixed(1)}`).join(' ');
    return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><line x1="2" x2="${W - 2}" y1="${y(1).toFixed(1)}" y2="${y(1).toFixed(1)}" class="rp-unity"/><path d="${d}" class="rp-line"/></svg>`;
  };
  const current = ramp ? (ramp.preset || 'Personalizada') : '';
  const card = (key, pts, label) => h('button', {
    class: 'rp-card' + (current === key ? ' on' : ''), title: label,
    onclick: () => key
      ? commit({ type: 'setSpeedRamp', clipId: clip.id, points: pts, preset: key }, `Rampa ${label}`)
      : ramp && commit({ type: 'setSpeedRamp', clipId: clip.id, speedRamp: null }, 'Remover rampa')
  }, h('span', { class: 'rp-svg', html: mini(pts) }), h('span', { class: 'rp-name' }, label));
  return h('div', { class: 'rp-grid' },
    card('', [{ t: 0, speed: 1 }, { t: 1, speed: 1 }], 'Nenhuma'),
    ...Object.entries(RAMPS).map(([k, pts]) => card(k, pts, k)),
    ...(current === 'Personalizada' ? [card('Personalizada', ramp.points, 'Sua curva')] : []));
}

const derivePaints = new Set(); // barras na tela; as que saíram do DOM são esquecidas
on('derive', id => { for (const b of derivePaints) { if (!b.el.isConnected) derivePaints.delete(b); else if (b.id === id) b.paint(); } });
/** Barra de progresso de um tratamento em andamento (limpeza de imagem, câmera lenta suave), com cancelar. */
function deriveBar(clip, text, onEnd) {
  const fill = h('i'), left = h('span', { class: 'drv-left' });
  const el = h('div', { class: 'drv' },
    h('div', { class: 'drv-top' }, h('span', {}, text), left, h('button', { class: 'ib', title: 'Cancelar', html: icon('x', 12), onclick: e => { e.currentTarget.disabled = true; cancelDerive(clip.id); } })),
    h('div', { class: 'progress' }, fill));
  const paint = () => {
    const job = deriveJob(clip.id);
    if (!job) return onEnd?.();
    fill.style.width = `${Math.round((job.progress || 0) * 100)}%`;
    const s = job.remaining;
    left.textContent = s === null || s === undefined ? '' : s >= 60 ? `falta ${Math.ceil(s / 60)} min` : `falta ${Math.max(1, s)} s`;
  };
  derivePaints.add({ el, id: clip.id, paint });
  paint();
  return el;
}

/** Câmera lenta suave: interpola quadros por fluxo óptico (MCI) ou mesclagem rápida. */
function smoothButton(clip) {
  const on = Boolean(clip.smoothFrom);
  let mode = clip.smoothFrom?.mode === 'blend' ? 'blend' : 'optical';
  const box = h('div', { class: 'drv-box' });
  const draw = () => {
    if (deriveJob(clip.id)?.kind === 'smooth') return box.replaceChildren(deriveBar(clip, on ? 'Voltando…' : (mode === 'blend' ? 'Mesclando quadros…' : 'Calculando fluxo óptico…'), draw));
    const busy = Boolean(deriveJob(clip.id));
    const modeRow = !on ? h('div', { class: 'row', style: { marginBottom: '6px' } },
      h('span', { class: 'lbl' }, 'Interpolação'),
      seg([['optical', 'Óptico', 'Fluxo óptico: calcula movimento entre quadros (qualidade máxima, mais lento)'], ['blend', 'Mesclar', 'Mesclagem: mistura quadros vizinhos (mais rápido)']], mode, v => { mode = v; draw(); })) : null;
    const modeLabel = clip.smoothFrom?.mode === 'blend' ? 'Mesclar quadros' : 'Fluxo óptico';
    box.replaceChildren(
      ...(modeRow ? [modeRow] : []),
      h('button', {
        class: 'btn sm rev-btn smooth-btn' + (on ? ' on' : ''),
        html: `${icon('sparkle', 13)}<span>${on ? `${modeLabel} · ${clip.smoothFrom.speed}x` : (mode === 'blend' ? 'Aplicar mesclagem de quadros' : 'Aplicar fluxo óptico (suave)')}</span>`,
        disabled: busy,
        title: on ? 'Voltar aos quadros originais' : 'Calcula os quadros intermediários da câmera lenta para o movimento não engasgar.',
        onclick: () => { const p = smoothSlow(clip, !on, { mode }); draw(); p.then(ok => { if (!ok && box.isConnected) draw(); }); }
      }));
  };
  draw();
  return box;
}

/** Interruptor do kit (.cs-toggle), igual ao dos painéis novos. */
function toggleEl(label, checked, onChange, { title = '', disabled = false } = {}) {
  return h('label', { class: `cs-toggle${disabled ? ' is-disabled' : ''}`, title },
    h('input', { type: 'checkbox', role: 'switch', checked: Boolean(checked), disabled, onchange: e => onChange(e.target.checked) }),
    h('span', { class: 'cs-toggle__track' }, h('span', {})),
    h('span', {}, label));
}

/** Limpeza de imagem: ruído, tremulação de luz e faixas de cor. Cada mudança refaz a mídia tratada do trecho. */
function imageCleanSection(clip, section = sectionDetails) {
  const cur = clip.cleanedFrom || {};
  const blocked = clip.smoothFrom ? 'o movimento suave' : clip.reversedFrom ? 'tocar ao contrário' : clip.cutoutOf ? 'remover fundo' : clip.stemOf ? 'separar voz e música' : '';
  const box = h('div', { class: 'img-clean' });
  const draw = () => {
    const busy = Boolean(deriveJob(clip.id));
    const off = Boolean(blocked) || busy;
    const apply = patch => {
      const p = cleanImage(clip, { denoise: cur.denoise || 0, deflicker: Boolean(cur.deflicker), deband: Boolean(cur.deband), ...patch });
      draw();
      p.then(ok => { if (!ok && box.isConnected) draw(); });
    };
    const toggle = (key, label, title) => h('div', { class: 'row' }, toggleEl(label, cur[key], v => apply({ [key]: v }), { title, disabled: off }));
    const noise = seg([[0, 'Não'], [1, 'Leve', 'Rápido'], [2, 'Médio', 'Mais lento, limpa bem mais'], [3, 'Forte', 'Para imagem escura com muito grão; pode amaciar detalhes']], cur.denoise || 0, v => { if (!off && v !== (cur.denoise || 0)) apply({ denoise: v }); });
    box.classList.toggle('busy', busy);
    box.replaceChildren(
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, 'Ruído'), noise),
      toggle('deflicker', 'Tremulação de luz', 'Lâmpadas e time-lapse que piscam de um quadro para o outro'),
      toggle('deband', 'Faixas de cor', 'Degraus visíveis em céus e fundos em degradê'));
    if (deriveJob(clip.id)?.kind === 'clean') box.append(deriveBar(clip, 'Tratando a imagem…', draw));
    if (blocked) box.append(h('div', { class: 'note' }, `Desligue ${blocked} para mexer aqui.`));
  };
  draw();
  return section('image-clean', 'Limpeza de imagem', [box], { open: Boolean(clip.cleanedFrom) || Boolean(deriveJob(clip.id)) });
}

/** Tocar ao contrário: gera a mídia invertida do trecho no servidor e troca no clipe. */
function reverseButton(clip) {
  const on = Boolean(clip.reversedFrom);
  const btn = h('button', { class: 'btn sm rev-btn' + (on ? ' on' : ''), html: `${icon('undo', 13)}<span>${on ? 'Tocando ao contrário' : 'Tocar ao contrário'}</span>` });
  btn.onclick = async () => {
    btn.disabled = true;
    btn.classList.add('busy');
    btn.querySelector('span').textContent = on ? 'Voltando…' : 'Invertendo…';
    if (!(await reverseClip(clip))) {
      btn.disabled = false;
      btn.classList.remove('busy');
      btn.querySelector('span').textContent = on ? 'Tocando ao contrário' : 'Tocar ao contrário';
    }
  };
  return btn;
}

function rampCurve(clip, pts, onPointLive) {
  const w = 260, hgt = 64;
  const padX = 8, padY = 6, innerW = w - padX * 2, innerH = hgt - padY * 2;
  const xOf = t => padX + Math.max(0, Math.min(1, t)) * innerW;
  const tOf = x => Math.max(0, Math.min(1, (x - padX) / innerW));
  const yOf = s => padY + (1 - Math.log2(Math.max(0.1, Math.min(8, s)) / 0.1) / Math.log2(80)) * innerH;
  const sOf = y => {
    const u = Math.max(0, Math.min(1, 1 - (y - padY) / innerH));
    return Math.round(0.1 * (80 ** u) * 100) / 100;
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs = {}) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  const svg = mk('svg', { viewBox: `0 0 ${w} ${hgt}`, class: 'ramp-svg' });
  svg.append(mk('line', { x1: padX, x2: w - padX, y1: yOf(1).toFixed(1), y2: yOf(1).toFixed(1), stroke: '#3a3a45', 'stroke-dasharray': '3 3' }));
  const path = mk('path', { class: 'ramp-path', fill: 'none', stroke: '#eeb879', 'stroke-width': '1.8' });
  svg.append(path);
  const circles = pts.map((p, i) => {
    const c = mk('circle', { class: 'ramp-pt', 'data-idx': i, cx: xOf(p.t).toFixed(1), cy: yOf(p.speed).toFixed(1), r: 4.5 });
    c.append(Object.assign(document.createElementNS(SVG_NS, 'title'), { textContent: `${Math.round(p.t * 100)}% · ${fmtNum(p.speed, 2)}x` }));
    svg.append(c);
    return c;
  });
  const syncCurve = () => {
    path.setAttribute('d', pts.map((p, i) => `${i ? 'L' : 'M'}${xOf(p.t).toFixed(1)},${yOf(p.speed).toFixed(1)}`).join(' '));
    pts.forEach((p, i) => {
      const c = circles[i];
      if (!c) return;
      c.setAttribute('cx', xOf(p.t).toFixed(1));
      c.setAttribute('cy', yOf(p.speed).toFixed(1));
      if (c.firstChild) c.firstChild.textContent = `${Math.round(p.t * 100)}% · ${fmtNum(p.speed, 2)}x`;
    });
  };
  syncCurve();
  const toSvgPt = ev => {
    const r = svg.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / Math.max(1, r.width)) * w, y: ((ev.clientY - r.top) / Math.max(1, r.height)) * hgt };
  };
  let dragIdx = -1;
  let moved = false;
  svg.addEventListener('pointerdown', ev => {
    const c = ev.target.closest('.ramp-pt');
    if (!c || ev.button !== 0) return;
    ev.preventDefault();
    dragIdx = Number(c.dataset.idx);
    moved = false;
    interacting = true;
    c.classList.add('active');
    svg.setPointerCapture(ev.pointerId);
  });
  svg.addEventListener('pointermove', ev => {
    if (dragIdx < 0) return;
    moved = true;
    const { x, y } = toSvgPt(ev);
    const p = pts[dragIdx];
    if (dragIdx > 0 && dragIdx < pts.length - 1) {
      const minT = pts[dragIdx - 1].t + 0.01;
      const maxT = pts[dragIdx + 1].t - 0.01;
      p.t = Math.max(minT, Math.min(maxT, Math.round(tOf(x) * 100) / 100));
    }
    p.speed = Math.max(0.1, Math.min(8, sOf(y)));
    syncCurve();
    onPointLive?.(dragIdx, p);
    live(clip);
  });
  const endDrag = () => {
    if (dragIdx < 0) return;
    circles[dragIdx]?.classList.remove('active');
    const wasMoved = moved;
    dragIdx = -1;
    moved = false;
    interacting = false;
    if (wasMoved) {
      commit({ type: 'setSpeedRamp', clipId: clip.id, points: pts, preset: 'Personalizada' }, 'Editar rampa');
    }
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('dblclick', ev => {
    if (ev.target.closest('.ramp-pt') || pts.length >= 16) return;
    const { x, y } = toSvgPt(ev);
    const nt = Math.max(0.01, Math.min(0.99, Math.round(tOf(x) * 100) / 100));
    const ns = Math.max(0.1, Math.min(8, sOf(y)));
    const nextPts = [...pts, { t: nt, speed: ns }].sort((a, b) => a.t - b.t);
    commit({ type: 'setSpeedRamp', clipId: clip.id, points: nextPts, preset: 'Personalizada' }, 'Adicionar ponto de rampa');
  });
  const wrap = h('div', { class: 'ramp-wrap', title: 'Arraste os pontos para ajustar; clique duplo para inserir novo ponto' });
  wrap.append(svg);
  wrap._syncCurve = syncCurve;
  return wrap;
}

function audioSection(clip, kind) {
  const muted = Boolean(clip.audio?.muted);
  return section('audio', kind === 'video' ? 'Áudio do clipe' : 'Áudio', [
    kind === 'video' ? row2('Corte de áudio', selectEl([['','Escolher…'], ['J','J-cut · entrada antecipada'], ['L','L-cut · saída prolongada'], ['NONE','Realinhar']], '', v => v && commit({type:'jlCut',clipId:clip.id,mode:v,offset:0.4}, `${v}-cut 0,4s`))) : null,
    kind === 'video' && clip.jlCut ? ctl('Sobreposição s', {min:0.04,max:3,step:0.01,digits:2,get:()=>clip.jlCut.offset,set:v=>commitSoon(`${clip.id}:jl`,{type:'jlCut',clipId:clip.id,mode:clip.jlCut.mode,offset:v},'Sobreposição de áudio')}) : null,
    h('label', {class:'row'}, h('input',{type:'checkbox',checked:clip.audio?.preservePitch !== false,onchange:e=>commit({type:'setAudio',clipId:clip.id,preservePitch:e.target.checked},'Preservar pitch')}),'Preservar pitch'),
    kind === 'audio' ? h('label',{class:'row'},h('input',{type:'checkbox',checked:Boolean(clip.audio?.fitToVideo),onchange:e=>commit({type:'setAudio',clipId:clip.id,fitToVideo:e.target.checked,loop:e.target.checked},'Trilha até o fim')}),'Repetir até o fim da produção') : null,
    anim(clip, 'Volume %', 'volume', { min: 0, max: 2, step: 0.01, scale: 100, digits: 0, reset: 1, hardMin: 0, hardMax: 4 }),
    plain(clip, 'Fade in (s)', 'audio', 'fadeIn', { min: 0, max: Math.min(10, clip.duration), step: 0.05, digits: 2, reset: 0 }),
    plain(clip, 'Fade out (s)', 'audio', 'fadeOut', { min: 0, max: Math.min(10, clip.duration), step: 0.05, digits: 2, reset: 0 }),
    plain(clip, 'Balanço', 'audio', 'pan', { min: -1, max: 1, step: 0.05, digits: 2, reset: 0 }),
    clip.mediaName && !clip.freeze ? voiceFxRow(clip) : null,
    h('div', { class: 'row' },
      h('button', { class: `btn sm${muted ? ' primary' : ''}`, onclick: () => setClip(clip, { audio: { muted: !muted } }, muted ? 'Ativar som' : 'Silenciar clipe'), html: `${icon(muted ? 'mute' : 'vol', 13)} ${muted ? 'Silenciado' : 'Silenciar'}` }))
  ]);
}

/** Efeitos de voz em chips; o arquivo com o efeito é gerado no servidor e o preview troca quando fica pronto. */
function voiceFxRow(clip) {
  const cur = clip.audio?.fx || '';
  const chips = [['', 'Nenhum'], ...VOICE_FX].map(([id, label]) => h('button', {
    type: 'button', class: 'vfx-chip' + (cur === id ? ' on' : ''), 'aria-pressed': String(cur === id),
    onclick: () => cur !== id && commit({ type: 'setAudio', clipId: clip.id, fx: id || null }, id ? `Voz: ${label}` : 'Sem efeito de voz')
  }, label));
  const st = cur ? h('span', { class: 'vfx-state', 'data-media': clip.mediaName, 'data-spec': JSON.stringify(derivedSpec(clip.audio)) }) : null;
  if (st) paintFxState(st);
  return h('div', { class: 'vfx' }, h('div', { class: 'vfx-head' }, h('span', {}, 'Efeito de voz'), st), h('div', { class: 'vfx-chips' }, chips));
}
function paintFxState(el) {
  const e = cleanState(el.dataset.media, JSON.parse(el.dataset.spec || 'null'));
  el.dataset.status = e.status;
  el.textContent = e.status === 'ready' ? '' : e.status === 'failed' ? 'falhou' : `preparando${e.progress ? ` ${Math.round(e.progress * 100)}%` : '…'}`;
  el.title = e.status === 'failed' ? (e.error || '') : '';
}
on('clean-audio', () => document.querySelectorAll('.vfx-state').forEach(paintFxState));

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
    const isText = clip.type === 'text';
    const unitOpt = TEXT_ANIMS.some(([id]) => id === a.type);
    return [
      row2(label, selectEl(isText ? [...ANIMS, ...TEXT_ANIMS] : ANIMS, a.type || 'none', v => send(TEXT_ANIMS.some(([id]) => id === v) ? { type: v, duration: unitAnimDuration(v, clip.text) } : { type: v }))),
      a.type && a.type !== 'none' ? ctl('Duração (s)', { min: 0.1, max: unitOpt ? 6 : 3, step: 0.05, digits: 2, get: () => clip.animation?.[key]?.duration || 0.5, set: v => { clip.animation = { ...(clip.animation || {}), [key]: { ...a, duration: v } }; live(clip); commitSoon(`${clip.id}:anim.${key}`, { type: 'setClip', clipId: clip.id, animation: clip.animation }, 'Animação'); } }) : null
    ];
  };
  const has = ['in', 'out', 'loop'].some(k => clip.animation?.[k]?.type && clip.animation[k].type !== 'none');
  const loop = clip.animation?.loop || { type: 'none', speed: 1 };
  const loopRows = [
    row2('Contínua', selectEl(LOOPS, loop.type || 'none', v => setClip(clip, { animation: { ...(clip.animation || {}), loop: { ...loop, type: v } } }, 'Animação contínua'))),
    loop.type && loop.type !== 'none' ? ctl('Velocidade', { min: 0.1, max: 4, step: 0.05, digits: 2, get: () => clip.animation?.loop?.speed || 1, set: v => { clip.animation = { ...(clip.animation || {}), loop: { ...loop, speed: v } }; live(clip); commitSoon(`${clip.id}:anim.loop`, { type: 'setClip', clipId: clip.id, animation: clip.animation }, 'Animação contínua'); } }) : null
  ];
  return section('animation', 'Animação', [...side('in', 'Entrada'), ...side('out', 'Saída'), ...loopRows], { open: has });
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
      h('div', { class: 'row' }, toggleEl(FX_LABEL[f.type] || f.type, f.enabled !== false, on => sendFx(fx.map((x, j) => (j === i ? { ...x, enabled: on } : x))))),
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
        h('div', { class: 'row' }, toggleEl('Inverter', m.invert, on => setMask({ ...clip.mask, invert: on }))),
        h('div', { class: 'row' }, toggleEl('Ativa', m.enabled !== false, on => setMask({ ...clip.mask, enabled: on })))));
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
    h('div', { class: 'row' }, toggleEl('Remover cor de fundo', Boolean(ck?.enabled), on => send({ enabled: on }))),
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

function kfSection(clip) {
  const entries = [];
  for (const [prop, list] of Object.entries(clip.keyframes || {})) {
    if (!Array.isArray(list)) continue;
    list.forEach((k, idx) => entries.push({ prop, idx, k }));
  }
  entries.sort((a, b) => a.k.t - b.k.t || a.prop.localeCompare(b.prop));
  const lt = localTime(clip);
  const children = [
    h('div', { class: 'row', style: { flexWrap: 'wrap' } },
      h('button', {
        class: 'btn sm',
        disabled: !state.kfClipboard,
        title: state.kfClipboard ? `Colar ${PROP_LABELS[state.kfClipboard.prop] || state.kfClipboard.prop} no playhead` : 'Nenhum keyframe copiado',
        onclick: () => pasteKeyframeAtPlayhead()
      }, 'Colar no playhead'),
      entries.length ? h('button', {
        class: 'btn sm',
        onclick: () => commit({ type: 'clearKeyframes', clipId: clip.id }, 'Limpar keyframes')
      }, 'Limpar todos') : null
    )
  ];
  if (!entries.length) {
    children.push(h('div', { class: 'note', style: { margin: 0 } }, 'Sem keyframes neste clipe. Clique no losango ◇ ao lado de uma propriedade para animar.'));
  } else {
    const listEl = h('div', { class: 'kf-table' });
    for (const { prop, idx, k } of entries) {
      const step = PROP_STEP[prop] || 1;
      const isAt = Math.abs(lt - k.t) < 0.025;
      const isSel = state.activeKf?.clipId === clip.id && state.activeKf?.prop === prop && Math.abs(state.activeKf.t - k.t) < 0.025;
      const propBtn = h('button', {
        class: `kf-prop${isSel ? ' sel' : ''}`,
        title: 'Ir para este keyframe',
        onclick: () => { state.activeKf = { clipId: clip.id, prop, t: k.t }; setPlayhead(clip.start + k.t); render(); }
      }, PROP_LABELS[prop] || prop);
      const tIn = h('input', {
        type: 'number', class: 'field kf-num', min: 0, max: clip.duration, step: 0.01, value: num(k.t, 2), title: 'Tempo no clipe (s)',
        onchange: e => {
          const nt = Math.max(0, Math.min(clip.duration, +e.target.value));
          if (!Number.isFinite(nt)) return;
          commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, newT: nt }, 'Mover keyframe');
        }
      });
      const vIn = h('input', {
        type: 'number', class: 'field kf-num', step, value: num(k.v, 2), title: 'Valor',
        onchange: e => {
          const nv = +e.target.value;
          if (!Number.isFinite(nv)) return;
          commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, value: nv }, 'Editar keyframe');
        }
      });
      const eSel = h('select', {
        class: 'field kf-ease', title: 'Interpolação',
        onchange: e => commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, easing: e.target.value }, 'Interpolação do keyframe')
      }, [['linear', 'Linear'], ['ease', 'Suave'], ['hold', 'Manter']].map(([val, lbl]) => h('option', { value: val, selected: (k.e || 'linear') === val }, lbl)));
      const copyBtn = h('button', {
        class: 'ib', style: { width: '20px', height: '20px' }, title: 'Copiar keyframe', html: icon('copy', 11),
        onclick: () => {
          state.activeKf = { clipId: clip.id, prop, t: k.t };
          state.kfClipboard = { prop, v: k.v, e: k.e || 'linear' };
          state.lastCopyKind = 'kf';
          toast(`Keyframe ${PROP_LABELS[prop] || prop} copiado`);
          render();
        }
      });
      const delBtn = h('button', {
        class: 'ib', style: { width: '20px', height: '20px' }, title: 'Remover keyframe', html: icon('x', 11),
        onclick: () => commit({ type: 'removeKeyframe', clipId: clip.id, property: prop, index: idx }, 'Remover keyframe')
      });
      listEl.append(h('div', { class: `kf-row${isAt ? ' at' : ''}` }, propBtn, tIn, vIn, eSel, copyBtn, delBtn));
    }
    children.push(listEl);
  }
  const badge = entries.length ? h('span', { class: 'muted', style: { fontSize: '10px' } }, `${entries.length}`) : null;
  return section('keyframes', 'Keyframes', children, { open: false, extra: badge });
}

function trackingSection(clip, section = sectionDetails) {
  const t = state.playhead;
  const source = state.timeline.clips.filter(c => c.id !== clip.id && clipKind(c) === 'video' && !c.freeze && !c.speedRamp && t >= c.start && t < c.start + c.duration)
    .sort((a, b) => (trackById(b.trackId)?.index || 0) - (trackById(a.trackId)?.index || 0))[0];
  const stats = clip.trackingInfo || state.trackingStats?.[clip.id] || null;
  const kx = clip.keyframes?.x?.length || 0;
  const ky = clip.keyframes?.y?.length || 0;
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
        state.trackingStats[clip.id] = {
          pointCount: res.pointCount ?? res.keyframes,
          keyframes: res.keyframes,
          averageScore: res.averageScore,
          sourceName: source.label || source.mediaName
        };
        openState.tracking = true;
        toast(`Tracking aplicado: ${res.keyframes} keyframes (confiança ${Math.round((res.averageScore || 0) * 100)}%)`);
        state.showKf = true;
        await reloadTimeline(true);
      } catch (err) { toast(err.message, true); }
    });
  };
  const children = [
    // a explicação e os limites ficam na dica do botão; no painel, só o que falta fazer (quando falta)
    ...(source ? [] : [h('div', { class: 'note', style: { margin: 0 } }, 'Posicione o playhead sobre um clipe de vídeo.')]),
    h('div', { class: 'row', style: { flexWrap: 'wrap' } },
      h('button', { class: 'btn sm', disabled: !source, onclick: run, title: `Faz este elemento seguir um objeto${source ? ` de "${source.label || source.mediaName}"` : ' do vídeo'} a partir do playhead, gravando keyframes de posição. O tracking 2D estima só o deslocamento X/Y: não acompanha escala, rotação ou perspectiva e pode perder o alvo em oclusões ou cortes.`, html: `${icon('target', 13)} Seguir objeto do vídeo` }),
      (stats || kx || ky) ? h('button', {
        class: 'btn sm',
        onclick: () => {
          delete state.trackingStats[clip.id];
          commit({ type: 'clearKeyframes', clipId: clip.id, properties: ['x', 'y'] }, 'Limpar tracking');
        }
      }, 'Limpar tracking') : null
    )
  ];
  if (stats || kx || ky) {
    const score = stats?.averageScore;
    const lostCount = Array.isArray(stats?.lostFrames) ? stats.lostFrames.length : 0;
    const lowConf = (score != null && score < 0.55) || lostCount > 0;
    const ptsCount = stats?.pointCount ?? stats?.keyframes ?? Math.max(kx, ky);
    children.push(h('div', { class: `track-stats${lowConf ? ' warn' : ''}` },
      h('div', {}, `Pontos X/Y: ${ptsCount} · Confiança: ${score != null ? `${Math.round(score * 100)}%` : '—'}${lostCount ? ` · Perdas: ${lostCount}` : ''}`),
      lowConf ? h('div', { class: 'track-warn-msg' }, 'Confiança baixa detectada em trechos; segmentos perdidos ficam destacados no canvas para ajuste manual.') : null
    ));
  }
  return section('tracking', 'Tracking de movimento', children, { open: Boolean(stats) });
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
      row2('Proporção', seg([['16:9', '16:9'], ['9:16', '9:16'], ['1:1', '1:1'], ['4:5', '4:5']], st.aspectRatio, v => commit({ type: 'setSettings', aspectRatio: v }, `Formato ${v}`))),
      row2('Resolução', selectEl([['720p', '720p'], ['1080p', '1080p'], ['4k', '4K']], st.resolution || '1080p', v => commit({ type: 'setSettings', resolution: v }, `Resolução ${v}`))),
      row2('Quadros/s', selectEl(window.CSTimebase.PRESETS.map(v => [v, fmtNum(window.CSTimebase.value(v), 3)]), window.CSTimebase.ffmpeg(st.fpsRate || st.fps), v => commit({ type: 'setSettings', fps: v }, `${v} fps`))),
      h('div', { class: 'note', style: { margin: 0 } }, `${st.width}×${st.height} · ${fmtDur(tl.duration)} · ${tl.clips.length} ${tl.clips.length === 1 ? 'clipe' : 'clipes'}`)
    ]),
    section('mix', 'Mixagem das faixas', [
      ...audioTracks.map(t => ctl(t.name, { min: 0, max: 2, step: 0.01, scale: 100, digits: 0, reset: 1, get: () => t.volume ?? 1, set: v => { t.volume = v; requestRender(); commitSoon(`trk:${t.id}`, { type: 'updateTrack', trackId: t.id, volume: v }, 'Volume da faixa'); } })),
      h('div', { class: 'row' }, toggleEl('Abaixar a música quando houver narração (preview e exportação)', Boolean(duck.enabled), on => commit({ type: 'configureDucking', enabled: on }, 'Ducking'))),
      ...[['thresholdDb', 'Limiar dB', -60, -1], ['reductionDb', 'Redução dB', -40, 0], ['minGainDb', 'Ganho mínimo dB', -60, 0], ['attackMs', 'Attack ms', 1, 2000], ['releaseMs', 'Release ms', 20, 9000]].map(([key, label, min, max]) => row2(label, h('input', { class: 'field', type: 'number', min, max, value: duck[key] ?? ({thresholdDb:-24,reductionDb:-15,minGainDb:-15,attackMs:80,releaseMs:500})[key], onchange: e => commit({type:'configureDucking', [key]: Number(e.target.value)}, label) }))),
      h('div', { class: 'row' }, toggleEl(`Normalizar loudness na exportação (${st.loudnessTarget ?? -14} LUFS)`, Boolean(st.audioNormalize), on => commit({ type: 'setSettings', audioNormalize: on }, 'Normalizar loudness'))),
      h('div', { class: 'row' }, toggleEl('Proteção contra clipping (limiter)', st.clippingProtection !== false, on => commit({ type: 'setSettings', clippingProtection: on }, 'Proteção contra clipping')))
    ]),
    section('history', 'Histórico de Revisões', (historyCache?.items || []).slice(0, 40).map(r => {
      const isCur = r.revision === tl.revision;
      return h('div', { class: 'hist-item hist-row' },
        h('div', { class: 'hist-info' },
          h('b', {}, r.summary || r.revision),
          `${r.revision.replace('revision-', '#')} · ${r.updatedBy}${r.savedAt ? ' · ' + new Date(r.savedAt).toLocaleTimeString() : ''}`
        ),
        isCur ? h('span', { class: 'chip', style: { background: 'var(--panel-2)', color: 'var(--muted)' } }, 'Atual') : h('button', {
          class: 'btn sm',
          onclick: () => {
            openConfirmModal({
              title: 'Restaurar revisão?',
              message: `A timeline voltará para "${r.summary || r.revision}".`,
              confirmLabel: 'Restaurar',
              onConfirm: async () => {
                await api(`/projects/${state.projectId}/timeline/restore`, { json: { targetRevision: r.revision, expectedRevision: tl.revision } });
                await reloadTimeline(true);
                loadHistory();
                toast('Revisão restaurada');
              }
            });
          }
        }, 'Restaurar')
      );
    }), { open: false })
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
  if (clip.fx?.group) secs.push(depthLayerSection(clip, section, ctl));
  if (kind === 'graphic') secs.push(...graphicSections(clip, section), transformSection(clip, kind), compositeSection(clip), kfSection(clip), trackingSection(clip));
  else if (kind === 'audio' || kind === 'music') secs.push(audioSection(clip, kind), speedSection(clip, kind), kfSection(clip));
  else if (kind === 'text' || kind === 'caption') secs.push(...textSection(clip, kind), transformSection(clip, kind), animationSection(clip), compositeSection(clip), kind === 'text' ? maskSection(clip) : null, kfSection(clip), trackingSection(clip));
  else {
    if (clip.compositionId) secs.push(compositionSection(clip, section));
    secs.push(transformSection(clip, kind), cropSection(clip));
    if (kind === 'video') secs.push(speedSection(clip, kind), depthSourceSection(clip, section, render));
    if (kind === 'video' && media?.audio !== false) secs.push(audioSection(clip, kind));
    secs.push(colorSection(clip), fadeSection(clip), transitionSection(clip), animationSection(clip), compositeSection(clip), maskSection(clip), chromaSection(clip), kfSection(clip), trackingSection(clip));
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
    setTimeout(() => { if (d?.handled) return; const ta = document.getElementById('insp-text'); if (ta) { ta.focus(); ta.select(); } }, 30);
  });
}

/* ---------- Ponte para o Inspetor React ----------
 * O inspetor React (frontend/editor/panels/inspector) é dono do painel. Seções ainda legadas são montadas
 * por ele em "slots": um <div> folha que o React cria e nunca altera por dentro; o conteúdo é deste módulo.
 * `slotSection` desenha o mesmo cabeçalho recolhível do design system (cs-section), para não haver troca
 * de identidade visual entre seções React e legadas.
 */
export function slotSection(id, title, children, { open = true, extra = null } = {}) {
  const key = `cs-section:legacy-${id}`;
  let isOpen = open;
  try { const v = localStorage.getItem(key); if (v !== null) isOpen = v === '1'; } catch {}
  const body = h('div', { class: 'cs-section__body' }, children);
  const btn = h('button', { type: 'button', 'aria-expanded': String(isOpen) }, h('span', { class: 'cs-icon cs-section__chevron', html: '<svg class="ic" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>' }), h('span', {}, title));
  const el = h('section', { class: `cs-section${isOpen ? ' is-open' : ''}` }, h('header', {}, btn, extra ? h('span', { class: 'cs-section__actions' }, extra) : null), body);
  body.hidden = !isOpen;
  btn.addEventListener('click', () => {
    isOpen = !isOpen; body.hidden = !isOpen; el.classList.toggle('is-open', isOpen); btn.setAttribute('aria-expanded', String(isOpen));
    try { localStorage.setItem(key, isOpen ? '1' : '0'); } catch {}
  });
  return el;
}
/** Constrói uma seção legada para um slot do inspetor React. `rerender` reconstrói o slot. */
export function legacySlot(name, clip, rerender) {
  const kind = clip ? clipKind(clip) : null;
  switch (name) {
    case 'speed': return speedSection(clip, kind, slotSection);
    case 'image-clean': return imageCleanSection(clip, slotSection);
    case 'tracking': return trackingSection(clip, slotSection);
    case 'graphic': return graphicSections(clip, slotSection);
    case 'depth-source': return depthSourceSection(clip, slotSection, rerender);
    case 'depth-layer': return depthLayerSection(clip, slotSection, ctl);
    default: return null;
  }
}
/** Atualiza os controles legados montados em slots (valores no playhead), sem reconstruir. */
export function refreshLegacySlots() { refreshers = refreshers.filter(fn => fn() !== false); }
