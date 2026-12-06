// Copiar e colar propriedades entre clipes, escolhendo o que colar (cor, efeitos, áudio, velocidade…).
// A escolha fica lembrada; Enter cola, Esc fecha. As operações são as mesmas que o agente usa (setClip,
// setSpeed, setSpeedRamp, applyKeyframes), numa única entrada do histórico.
import { state, commit, toast, h, api, primaryClip, selectedClips, clipKind, trackById } from './store.js';
import { icon } from './icons.js';

const CROP = ['cropTop', 'cropBottom', 'cropLeft', 'cropRight'];
const STORE = 'cs-paste-props';

/** Grupos na ordem em que aparecem. on = marcado por padrão. */
const GROUPS = [
  { id: 'look', label: 'Cor e LUT', icon: 'palette', on: true, visual: true, has: s => s.color && Object.keys(s.color).length },
  { id: 'effects', label: 'Efeitos', icon: 'effects', on: true, visual: true, has: s => s.effects?.length },
  { id: 'anim', label: 'Animação', icon: 'motion', on: true, visual: true, has: s => s.animation && (s.animation.in?.type && s.animation.in.type !== 'none' || s.animation.out?.type && s.animation.out.type !== 'none') },
  { id: 'text', label: 'Estilo do texto', icon: 'text', on: true, text: true, has: s => s.style && Object.keys(s.style).length },
  { id: 'border', label: 'Borda e cantos', icon: 'shapes', on: true, visual: true, has: s => s.video && (s.video.borderWidth || s.video.radius || s.video.shadow || s.video.outline || s.video.fadeIn || s.video.fadeOut) },
  { id: 'mask', label: 'Máscara', icon: 'lens', on: true, visual: true, has: s => s.mask },
  { id: 'key', label: 'Chroma key', icon: 'picker', on: true, visual: true, has: s => s.chromaKey },
  { id: 'blend', label: 'Mesclagem', icon: 'layers', on: true, visual: true, has: s => s.blendMode && s.blendMode !== 'normal' },
  { id: 'adjust', label: 'Camada de ajuste', icon: 'layers', on: true, visual: true, has: s => s.adjustment },
  { id: 'audio', label: 'Áudio', icon: 'vol', on: true, audio: true, has: s => s.audio && (Math.abs((s.audio.volume ?? 1) - 1) > 1e-3 || s.audio.fadeIn || s.audio.fadeOut || s.audio.pan || s.audio.voice || s.audio.cleanup || s.audio.muted) },
  { id: 'frame', label: 'Posição e tamanho', icon: 'target', on: false, visual: true, has: s => s.transform && (Math.abs((s.transform.scale ?? 1) - 1) > 1e-3 || s.transform.x || s.transform.y || s.transform.rotation || (s.transform.opacity ?? 1) < 1 || (s.transform.fit && s.transform.fit !== 'contain')) || s.fill },
  { id: 'crop', label: 'Recorte', icon: 'fit', on: false, visual: true, has: s => s.transform && CROP.some(k => s.transform[k]) },
  { id: 'speed', label: 'Velocidade', icon: 'clock', on: false, any: true, has: s => Math.abs((s.speed || 1) - 1) > 1e-3 || s.speedRamp },
  { id: 'kf', label: 'Keyframes', icon: 'keyframe', on: false, any: true, has: s => s.keyframes && Object.values(s.keyframes).some(l => l?.length) }
];

function remembered() {
  try { const v = JSON.parse(localStorage.getItem(STORE) || 'null'); if (v && typeof v === 'object') return v; } catch {}
  return Object.fromEntries(GROUPS.map(g => [g.id, g.on]));
}
function remember(choice) { try { localStorage.setItem(STORE, JSON.stringify(choice)); } catch {} }

const clone = o => o === undefined ? undefined : JSON.parse(JSON.stringify(o));

export function copyProps() {
  const c = primaryClip();
  if (!c) return;
  const keys = ['transform', 'color', 'effects', 'video', 'animation', 'blendMode', 'mask', 'chromaKey', 'style', 'adjustment', 'audio', 'speed', 'speedRamp', 'keyframes'];
  state.propsClipboard = { kind: clipKind(c), label: c.label || c.mediaName || 'clipe', src: clone(Object.fromEntries(keys.filter(k => c[k] !== undefined).map(k => [k, c[k]]))) };
  const n = GROUPS.filter(g => g.has(state.propsClipboard.src)).length;
  toast(n ? `Propriedades copiadas (${n})` : 'Este clipe está com tudo no padrão');
}

/** Monta as operações para colar os grupos escolhidos em cada clipe alvo, respeitando o tipo de cada um. */
export function pasteOps(src, targets, choice) {
  const ops = [];
  const pick = id => choice[id] && GROUPS.find(g => g.id === id).has(src);
  for (const c of targets) {
    const kind = clipKind(c);
    const visual = kind !== 'audio';
    const isText = c.type === 'text' || c.type === 'caption';
    const props = {};
    if (visual) {
      if (pick('look')) props.color = clone(src.color);
      if (pick('effects')) props.effects = clone(src.effects);
      if (pick('anim')) props.animation = clone(src.animation);
      if (pick('border')) { const v = clone(src.video); delete v.stabilize; props.video = v; }
      if (pick('mask')) props.mask = clone(src.mask);
      if (pick('key')) props.chromaKey = clone(src.chromaKey);
      if (pick('blend')) props.blendMode = src.blendMode;
      if (pick('adjust') && c.type === 'adjustment') props.adjustment = clone(src.adjustment);
      if (pick('frame') || pick('crop')) {
        const t = { ...(c.transform || {}) };
        for (const [k, v] of Object.entries(src.transform || {})) {
          const isCrop = CROP.includes(k);
          if (isCrop ? pick('crop') : pick('frame')) t[k] = v;
        }
        props.transform = t;
        if (pick('frame')) props.fill = src.fill ? clone(src.fill) : null;
      }
    }
    if (isText && pick('text')) props.style = clone(src.style);
    if (pick('audio') && (kind === 'audio' || kind === 'video')) props.audio = clone(src.audio);
    if (Object.keys(props).length) ops.push({ type: 'setClip', clipId: c.id, props });
    if (pick('speed') && c.mediaName && !c.freeze) {
      ops.push({ type: 'setSpeed', clipId: c.id, speed: src.speed || 1 });
      if (src.speedRamp && kind === 'video') ops.push({ type: 'setSpeedRamp', clipId: c.id, points: clone(src.speedRamp.points), preset: src.speedRamp.preset });
    }
    if (pick('kf')) {
      const kfs = Object.fromEntries(Object.entries(src.keyframes || {}).filter(([p, l]) => l?.length && (visual || p === 'volume')));
      if (Object.keys(kfs).length) ops.push({ type: 'applyKeyframes', clipId: c.id, keyframes: clone(kfs), replaceProperty: true });
    }
  }
  return ops;
}

let pop = null;
function closePop() { pop?.el.remove(); pop?.off?.(); pop = null; }

/** Abre o painel de colar perto do ponteiro (ou do centro), com os grupos que o clipe copiado tem. */
export function pasteProps(at = null) {
  const cb = state.propsClipboard;
  const targets = selectedClips().filter(c => !trackById(c.trackId)?.locked);
  if (!cb?.src) return toast('Copie as propriedades de um clipe primeiro (Ctrl+Alt+C)');
  if (!targets.length) return toast('Selecione os clipes que vão receber');
  closePop();
  const available = GROUPS.filter(g => g.has(cb.src));
  if (!available.length) return toast('O clipe copiado está com tudo no padrão');
  const choice = { ...Object.fromEntries(GROUPS.map(g => [g.id, g.on])), ...remembered() };
  const el = h('div', { class: 'pp-pop', role: 'dialog', 'aria-label': 'Colar propriedades', tabindex: -1 });
  const apply = () => {
    const ops = pasteOps(cb.src, targets, choice);
    remember(choice);
    closePop();
    if (!ops.length) return toast('Nada do que foi marcado se aplica aos clipes selecionados');
    commit(ops, targets.length > 1 ? `Colar propriedades em ${targets.length} clipes` : 'Colar propriedades');
  };
  const render = () => {
    const count = available.filter(g => choice[g.id]).length;
    el.replaceChildren(
      h('div', { class: 'pp-head' }, h('b', {}, 'Colar'), h('span', { class: 'pp-from', title: cb.label }, `de ${cb.label}`)),
      h('div', { class: 'pp-chips' }, available.map(g => h('button', {
        type: 'button', class: 'pp-chip' + (choice[g.id] ? ' on' : ''), 'aria-pressed': String(Boolean(choice[g.id])),
        onclick: () => { choice[g.id] = !choice[g.id]; render(); }
      }, h('span', { class: 'pp-ico', html: icon(g.icon, 13) }), g.label))),
      h('div', { class: 'pp-foot' },
        h('button', { type: 'button', class: 'pp-all', onclick: () => { const all = available.every(g => choice[g.id]); for (const g of available) choice[g.id] = !all; render(); } }, available.every(g => choice[g.id]) ? 'Nenhum' : 'Todos'),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'btn sm primary', disabled: !count, onclick: apply },
          targets.length > 1 ? `Colar em ${targets.length}` : 'Colar')));
  };
  render();
  document.body.append(el);
  const r = el.getBoundingClientRect();
  const x = at?.x ?? (window.innerWidth - r.width) / 2, y = at?.y ?? (window.innerHeight - r.height) / 2;
  el.style.left = `${Math.max(6, Math.min(x, window.innerWidth - r.width - 6))}px`;
  el.style.top = `${Math.max(6, Math.min(y, window.innerHeight - r.height - 6))}px`;
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePop(); }
    else if (e.key === 'Enter' && !e.target.closest?.('.pp-chip, .pp-all')) { e.preventDefault(); e.stopPropagation(); apply(); }
  };
  const onDown = e => { if (!el.contains(e.target)) closePop(); };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onDown, true);
  pop = { el, off: () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onDown, true); } };
  queueMicrotask(() => el.querySelector('.btn.primary')?.focus({ preventScroll: true }));
}

/* ── Presets: o visual de um clipe salvo com nome, para reaplicar em qualquer projeto ───────────────── */
// Velocidade e keyframes ficam de fora (dependem da duração do clipe de origem); posição e recorte entram só se marcados.
const PRESET_GROUPS = GROUPS.filter(g => !['speed', 'kf', 'adjust'].includes(g.id));
const sourceOf = c => clone(Object.fromEntries(['transform', 'color', 'effects', 'video', 'animation', 'blendMode', 'mask', 'chromaKey', 'style', 'audio'].filter(k => c[k] !== undefined).map(k => [k, c[k]])));

function place(el, at) {
  document.body.append(el);
  const r = el.getBoundingClientRect();
  const x = at?.x ?? (window.innerWidth - r.width) / 2, y = at?.y ?? (window.innerHeight - r.height) / 2;
  el.style.left = `${Math.max(6, Math.min(x, window.innerWidth - r.width - 6))}px`;
  el.style.top = `${Math.max(6, Math.min(y, window.innerHeight - r.height - 6))}px`;
  const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePop(); } };
  const onDown = e => { if (!el.contains(e.target)) closePop(); };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onDown, true);
  pop = { el, off: () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onDown, true); } };
}

/** Abre os presets: aplicar um nos clipes selecionados ou salvar o visual do clipe principal. */
export async function openPresets(at = null) {
  const targets = selectedClips().filter(c => !trackById(c.trackId)?.locked);
  const origin = primaryClip();
  if (!targets.length || !origin) return toast('Selecione um clipe');
  closePop();
  let presets = [];
  try { presets = (await api('/clip-presets')).presets || []; } catch (err) { return toast(err.message, true); }
  const src = sourceOf(origin);
  // só o que faz sentido no tipo do clipe de origem: texto não tem áudio, vídeo não tem estilo de texto
  const originKind = clipKind(origin), originText = origin.type === 'text' || origin.type === 'caption';
  const available = PRESET_GROUPS.filter(g => g.has(src) && (!g.audio || originKind === 'audio' || originKind === 'video') && (!g.text || originText) && (!g.visual || originKind !== 'audio'));
  const choice = Object.fromEntries(PRESET_GROUPS.map(g => [g.id, g.on]));
  let saving = false, name = '';
  const el = h('div', { class: 'pp-pop', role: 'dialog', 'aria-label': 'Presets de clipe', tabindex: -1 });
  const apply = p => {
    closePop();
    commit({ type: 'applyPreset', preset: p.id, clipIds: targets.map(c => c.id) }, targets.length > 1 ? `Preset "${p.name}" em ${targets.length} clipes` : `Preset "${p.name}"`).catch(err => toast(err.message, true));
  };
  const drop = async p => {
    try { await api(`/clip-presets/${encodeURIComponent(p.id)}`, { method: 'DELETE' }); presets = presets.filter(x => x.id !== p.id); render(); }
    catch (err) { toast(err.message, true); }
  };
  const save = async () => {
    const groups = available.filter(g => choice[g.id]).map(g => g.id);
    if (!name.trim() || !groups.length) return;
    try {
      const { preset } = await api('/clip-presets', { json: { name, kind: clipKind(origin), src, groups } });
      closePop();
      toast(`Preset "${preset.name}" salvo`);
    } catch (err) { toast(err.message, true); }
  };
  const render = () => {
    if (saving) {
      const ready = () => Boolean(name.trim()) && available.some(g => choice[g.id]);
      const btn = h('button', { type: 'button', class: 'btn sm primary', disabled: !ready(), onclick: save }, 'Salvar');
      const input = h('input', { type: 'text', class: 'pp-name', placeholder: 'Nome do preset', 'aria-label': 'Nome do preset', maxlength: 60, value: name,
        oninput: e => { name = e.target.value; btn.disabled = !ready(); },
        onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); save(); } } });
      el.replaceChildren(
        h('div', { class: 'pp-head' }, h('b', {}, 'Novo preset'), h('span', { class: 'pp-from', title: origin.label || '' }, `de ${origin.label || origin.mediaName || 'clipe'}`)),
        input,
        h('div', { class: 'pp-chips' }, available.map(g => h('button', {
          type: 'button', class: 'pp-chip' + (choice[g.id] ? ' on' : ''), 'aria-pressed': String(Boolean(choice[g.id])),
          onclick: () => { choice[g.id] = !choice[g.id]; render(); }
        }, h('span', { class: 'pp-ico', html: icon(g.icon, 13) }), g.label))),
        h('div', { class: 'pp-foot' }, h('button', { type: 'button', class: 'pp-all', onclick: () => { saving = false; render(); } }, 'Voltar'), h('span', { class: 'grow' }), btn));
      queueMicrotask(() => input.focus({ preventScroll: true }));
      return;
    }
    el.replaceChildren(
      h('div', { class: 'pp-head' }, h('b', {}, 'Presets'), h('span', { class: 'pp-from' }, targets.length > 1 ? `em ${targets.length} clipes` : '')),
      presets.length
        ? h('div', { class: 'pp-list', role: 'list' }, presets.map(p => h('div', { class: 'pp-item', role: 'listitem' },
          h('button', { type: 'button', class: 'pp-apply', title: `Aplicar: ${p.groups.map(g => GROUPS.find(x => x.id === g)?.label).filter(Boolean).join(', ')}`, onclick: () => apply(p) },
            h('span', { class: 'pp-ico', html: icon(GROUPS.find(g => g.id === p.groups[0])?.icon || 'palette', 13) }), h('span', { class: 'pp-nm' }, p.name), h('span', { class: 'pp-n' }, String(p.groups.length))),
          h('button', { type: 'button', class: 'pp-del', title: 'Excluir preset', 'aria-label': `Excluir preset ${p.name}`, html: icon('trash', 12), onclick: () => drop(p) }))))
        : h('div', { class: 'pp-empty' }, 'Nenhum preset salvo'),
      h('div', { class: 'pp-foot' }, h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'btn sm', disabled: !available.length, title: available.length ? '' : 'Este clipe está com tudo no padrão', onclick: () => { saving = true; render(); } }, 'Salvar o visual deste clipe')));
  };
  render();
  place(el, at);
  queueMicrotask(() => el.querySelector('.pp-apply, .btn')?.focus({ preventScroll: true }));
}
