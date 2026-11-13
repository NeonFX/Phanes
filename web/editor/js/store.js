// Estado central do editor e ponte com o Creative Studio Core (REST).
// Toda edição vira operações do modelo canônico de timeline — as mesmas usadas via MCP.
export const C = window.CSCompositor;

export const state = {
  projectId: null,
  project: null,
  timeline: null,
  medias: [],
  compositions: [],
  playhead: 0,
  playing: false,
  selection: new Set(),
  zoom: 60, // px por segundo
  canvasZoom: 'fit',
  snap: true,
  saveState: 'saved', // saved | saving | error
  libraryTab: 'media',
  busy: false, // arraste em andamento (pausa a sincronização externa)
  clipboard: null,
  propsClipboard: null,
  kfClipboard: null,
  lastCopyKind: 'clip',
  activeKf: null,
  trackingStats: {},
  fonts: ['Segoe UI', 'Arial', 'Georgia', 'Impact', 'Verdana'],
  quality: 'auto'
};

const bus = new EventTarget();
export const on = (name, fn) => bus.addEventListener(name, e => fn(e.detail));
export const emit = (name, detail) => bus.dispatchEvent(new CustomEvent(name, { detail }));

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function toast(msg, isError = false) {
  const el = h('div', { class: 'toast' + (isError ? ' err' : '') }, msg);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), isError ? 5200 : 2600);
}

export async function api(path, options = {}) {
  const opts = { cache: 'no-store', ...options };
  if (opts.json !== undefined) {
    opts.method = opts.method || 'POST';
    opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  const res = await fetch('/api' + path, opts);
  let data = null;
  try { data = await res.json(); } catch { data = { error: 'Resposta inválida do servidor' }; }
  if (!res.ok) {
    const err = new Error(data.error || `Erro HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const fmtTime = (sec, fps = 30) => {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  const ff = Math.floor((s - Math.floor(s)) * fps + 0.0001);
  return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(ff).padStart(2, '0')}`;
};
export const fmtDur = sec => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
export const fps = () => state.timeline?.settings?.fps || 30;
export const frameDur = () => 1 / fps();
export const snapFrame = t => Math.max(0, Math.round(t * fps()) / fps());
export const mediaUrl = (name, proxy = true) => `/api/media/file?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(name)}${proxy ? '&proxy=1' : ''}`;
export const thumbUrl = name => `/api/media/thumb?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(name)}`;

export const clipById = id => state.timeline?.clips.find(c => c.id === id) || null;
export const trackById = id => state.timeline?.tracks.find(t => t.id === id) || null;
export const mediaByName = name => state.medias.find(m => m.name === name) || null;
export const selectedClips = () => [...state.selection].map(clipById).filter(Boolean);
export const primaryClip = () => { const s = selectedClips(); return s.length ? s[s.length - 1] : null; };
export const sortedTracks = () => [...(state.timeline?.tracks || [])].sort((a, b) => a.index - b.index);
export function clipKind(clip) {
  if (clip.type === 'text') return 'text';
  if (clip.type === 'caption') return 'caption';
  if (clip.type === 'audio') return trackById(clip.trackId)?.role === 'music' ? 'music' : 'audio';
  if (clip.mediaKind === 'image' || /\.(png|jpe?g|webp|gif)$/i.test(clip.mediaName || '')) return 'image';
  return 'video';
}

export function setPlayhead(t, opts = {}) {
  state.playhead = Math.max(0, Math.min(36000, Number(t) || 0));
  emit('playhead', { scrub: Boolean(opts.scrub), fromPlayer: Boolean(opts.fromPlayer) });
}

export function select(ids, { additive = false, toggle = false } = {}) {
  const list = Array.isArray(ids) ? ids : ids ? [ids] : [];
  if (!additive && !toggle) state.selection = new Set();
  for (const id of list) {
    if (toggle && state.selection.has(id)) state.selection.delete(id);
    else state.selection.add(id);
  }
  // seleção de um clipe agrupado seleciona o grupo inteiro
  for (const c of selectedClips()) {
    if (c.groupId) for (const o of state.timeline.clips) if (o.groupId === c.groupId) state.selection.add(o.id);
  }
  emit('selection');
}

/* ---------- Persistência: fila serial de operações ---------- */

let queue = Promise.resolve();
let pendingCount = 0;
const debounced = new Map();

function setSave(s) {
  if (state.saveState !== s) { state.saveState = s; emit('save'); }
}

function applyTimeline(tl, { keepSelection = true } = {}) {
  state.timeline = tl;
  if (keepSelection) {
    const ids = new Set(tl.clips.map(c => c.id));
    state.selection = new Set([...state.selection].filter(id => ids.has(id)));
  }
  if (state.playhead > tl.duration) state.playhead = tl.duration;
  emit('timeline');
}

function enqueue(fn) {
  pendingCount++;
  setSave('saving');
  const run = queue.then(fn);
  queue = run.catch(() => {}).finally(() => {
    pendingCount--;
    if (pendingCount === 0 && state.saveState === 'saving') setSave('saved');
  });
  return run;
}

async function postTimelineOps(list, summary, { isContinuous = false } = {}) {
  try {
    const res = await api(`/projects/${state.projectId}/timeline/operations`, {
      json: { operations: list, summary, client: 'web-ui', expectedRevision: state.timeline?.revision }
    });
    if (!isContinuous || (pendingCount <= 1 && !debounced.size)) applyTimeline(res.timeline);
    else { state.timeline.revision = res.timeline.revision; state.timeline.history = res.timeline.history; }
    return res.timeline;
  } catch (err) {
    if (err.status === 409 || err.data?.code === 'REVISION_CONFLICT') {
      await loadProject(state.projectId, { resetView: false }).catch(() => reloadTimeline(true));
      toast('A timeline foi alterada externamente; revisão sincronizada');
      setSave('saved');
      return null;
    }
    setSave('error');
    const msg = String(err.message || err)
      .replace(/Erro transacional na operação #\d+ \([^)]*\): /, '')
      .replace(' Nenhuma alteração foi persistida.', '');
    toast(msg, true);
    await reloadTimeline(true).catch(() => {});
    setSave('saved');
    return null;
  }
}

/** Envia operações ao Core. Retorna a timeline resultante (ou null em erro). */
export function commit(ops, summary = '') {
  flushDebounced();
  const list = (Array.isArray(ops) ? ops : [ops]).filter(Boolean);
  if (!list.length) return Promise.resolve(state.timeline);
  return enqueue(() => postTimelineOps(list, summary, { isContinuous: false }));
}

/** Agrupa edições contínuas (sliders) em um único envio. `ops` já deve conter os valores finais. */
export function commitSoon(key, ops, summary = '', delay = 350) {
  const prev = debounced.get(key);
  if (prev) clearTimeout(prev.timer);
  setSave('saving');
  const entry = { ops, summary, timer: setTimeout(() => { debounced.delete(key); sendRaw(entry.ops, entry.summary); }, delay) };
  debounced.set(key, entry);
}

export function sendRaw(ops, summary) {
  const list = (Array.isArray(ops) ? ops : [ops]).filter(Boolean);
  if (!list.length) return Promise.resolve(state.timeline);
  return enqueue(() => postTimelineOps(list, summary, { isContinuous: true }));
}

export function flushDebounced() {
  for (const [key, entry] of [...debounced]) {
    clearTimeout(entry.timer);
    debounced.delete(key);
    sendRaw(entry.ops, entry.summary);
  }
}

/** Resolve quando todos os envios pendentes foram aplicados (evita agir sobre estado desatualizado). */
export const whenIdle = () => { flushDebounced(); return queue; };
export const hasPending =() => pendingCount > 0 || debounced.size > 0;

export async function reloadTimeline(force = false) {
  if (!state.projectId) return;
  const tl = await api(`/projects/${state.projectId}/timeline`);
  if (force || tl.revision !== state.timeline?.revision) applyTimeline(tl);
}

export function undo() { return history('undo'); }
export function redo() { return history('redo'); }
function history(dir) {
  flushDebounced();
  return enqueue(async () => {
    try {
      const res = await api(`/projects/${state.projectId}/timeline/${dir}`, { method: 'POST' });
      applyTimeline(res.timeline);
      toast(res.summary || (dir === 'undo' ? 'Desfeito' : 'Refeito'));
    } catch (err) {
      toast(err.message, true);
    }
  });
}
export const canUndo = () => (state.timeline?.history?.undo?.length || 0) > 0;
export const canRedo = () => (state.timeline?.history?.redo?.length || 0) > 0;

export async function refreshMedias() {
  state.medias = await api(`/media?project=${encodeURIComponent(state.projectId)}`);
  emit('medias');
  return state.medias;
}

export async function loadProject(id, { resetView = true } = {}) {
  const bundle = await api(`/projects/${encodeURIComponent(id)}`);
  state.projectId = id;
  state.project = bundle.project;
  state.medias = bundle.medias || [];
  state.compositions = bundle.compositions || [];
  if (resetView) {
    state.selection = new Set();
    state.playhead = 0;
    state.playing = false;
    state.activeKf = null;
    state.trackingStats = {};
    state.timeline = bundle.timeline;
    api('/editor/fonts').then(r => { state.fonts = r.families; }).catch(() => {});
    emit('project');
    emit('timeline');
    emit('medias');
  } else {
    applyTimeline(bundle.timeline);
    emit('medias');
  }
}

export const openProject = id => loadProject(id, { resetView: true });

// Sincronização com alterações externas (ex.: agente MCP editando o mesmo projeto).
setInterval(() => {
  if (!state.projectId || state.busy || hasPending() || document.hidden) return;
  reloadTimeline().catch(() => {});
}, 2500);

/* ---------- Upload de arquivos ---------- */

export async function uploadFiles(fileList, onProgress) {
  const files = [...fileList].filter(f => !/\.srt$/i.test(f.name));
  const added = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    onProgress?.(`Importando ${file.name} (${i + 1}/${files.length})`);
    try {
      const res = await fetch(`/api/upload?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha no upload');
      added.push(data);
    } catch (err) {
      toast(`${file.name}: ${err.message}`, true);
    }
  }
  await refreshMedias();
  onProgress?.(null);
  return added;
}

/* ---------- Propriedades animáveis (com auto-keyframe) ---------- */

const TRANSFORM_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity'];

export const localTime = clip => Math.max(0, Math.min(clip.duration, state.playhead - clip.start));
export const hasKeyframes = (clip, prop) => Boolean(clip.keyframes?.[prop]?.length);
export const keyframeAt = (clip, prop, t = localTime(clip)) => (clip.keyframes?.[prop] || []).findIndex(k => Math.abs(k.t - t) < 0.5 / fps());
export const valueNow = (clip, prop) => C.prop(clip, prop, localTime(clip));

/** Aplica localmente um valor animável (cria/atualiza keyframe no playhead quando a propriedade já é animada). */
export function setLocal(clip, prop, value) {
  if (hasKeyframes(clip, prop)) {
    const t = Math.round(localTime(clip) * 1000) / 1000;
    const list = clip.keyframes[prop];
    const i = keyframeAt(clip, prop, t);
    if (i >= 0) list[i].v = value;
    else { list.push({ t, v: value, e: 'linear' }); list.sort((a, b) => a.t - b.t); }
    return;
  }
  if (TRANSFORM_PROPS.includes(prop)) clip.transform[prop] = value;
  else if (prop === 'volume') clip.audio.volume = value;
  else if (prop.startsWith('mask.') && clip.mask) clip.mask[prop.slice(5)] = value;
}

/** Operações do Core equivalentes ao estado local atual das propriedades indicadas. */
export function animatableOps(clip, props) {
  const ops = [];
  const transform = {};
  const mask = {};
  let audio = null;
  for (const prop of props) {
    if (hasKeyframes(clip, prop)) ops.push({ type: 'applyKeyframes', clipId: clip.id, keyframes: { [prop]: clip.keyframes[prop] } });
    else if (TRANSFORM_PROPS.includes(prop)) transform[prop] = clip.transform[prop];
    else if (prop === 'volume') audio = { volume: clip.audio.volume };
    else if (prop.startsWith('mask.')) mask[prop.slice(5)] = clip.mask?.[prop.slice(5)];
  }
  const patch = { type: 'setClip', clipId: clip.id };
  if (Object.keys(transform).length) patch.transform = transform;
  if (audio) patch.audio = audio;
  if (Object.keys(mask).length) patch.mask = { ...clip.mask, ...mask };
  if (patch.transform || patch.audio || patch.mask) ops.unshift(patch);
  return ops;
}

export function toggleKeyframe(clip, prop) {
  const t = Math.round(localTime(clip) * 1000) / 1000;
  const i = keyframeAt(clip, prop, t);
  if (i >= 0) return commit({ type: 'removeKeyframe', clipId: clip.id, property: prop, index: i }, `Keyframe de ${prop} removido`);
  return commit({ type: 'setKeyframe', clipId: clip.id, property: prop, t, value: valueNow(clip, prop) }, `Keyframe de ${prop} adicionado`);
}
