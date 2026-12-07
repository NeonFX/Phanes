// Estado central do editor e ponte com o Phanes Core (REST).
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
  quality: 'auto',
  desktop: {
    isTauri: false,
    info: null,
    settings: null,
    dependencies: null,
    dependencySummary: null,
    storage: null,
    whisper: null,
    mcp: null
  }
};

const bus = new EventTarget();
export const on = (name, fn) => bus.addEventListener(name, e => fn(e.detail));
export const emit = (name, detail) => bus.dispatchEvent(new CustomEvent(name, { detail }));
/** Como `on`, mas devolve a função de cancelamento (usado pelos componentes React). */
export function subscribe(name, fn) {
  const handler = e => fn(e.detail);
  bus.addEventListener(name, handler);
  return () => bus.removeEventListener(name, handler);
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    // variável CSS (--nome) só entra por setProperty: atribuída como propriedade, o navegador a descarta em silêncio
    else if (k === 'style' && typeof v === 'object') { for (const [p, val] of Object.entries(v)) { if (p.startsWith('--')) el.style.setProperty(p, val); else el.style[p] = val; } }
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

/** Troca os filhos de um elemento ignorando vazios (o replaceChildren nativo escreveria "null"). */
export function put(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false));
  return el;
}

export function cleanUiErrorMessage(raw, fallback = 'Não foi possível concluir a operação. Tente novamente.') {
  if (raw == null) return fallback;
  let text = typeof raw === 'string'
    ? raw
    : (typeof raw?.message === 'string' ? raw.message : (typeof raw?.error === 'string' ? raw.error : String(raw)));
  text = text.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!text) return fallback;

  const hasClixml = /#<\s*CLIXML|<Objs\b|System\.Management\.Automation|PropertyAssignmentException/i.test(text);
  if (hasClixml) {
    const errorChunks = [];
    const rx = /<S\s+S="(?:Error|Warning)">([\s\S]*?)<\/S>/gi;
    let m;
    while ((m = rx.exec(text)) !== null) {
      const piece = m[1]
        .replace(/_x000D__x000A_|_x000A_|_x000D_/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
        .replace(/<[^>]+>/g, ' ')
        .trim();
      if (piece && !/^(At line:|No linha:|CategoryInfo|FullyQualifiedErrorId|\+\s*~|\+\s*CategoryInfo|\+\s*FullyQualifiedErrorId|PropertyAssignmentException|System\.Management\.Automation)/i.test(piece)) {
        errorChunks.push(piece);
      }
    }
    text = text.replace(/#<\s*CLIXML[\s\S]*$/i, '').trim();
    text = text.replace(/<Objs[\s\S]*?<\/Objs>/gi, ' ').trim();
    if (!text && errorChunks.length) text = errorChunks[0];
  }

  text = text
    .replace(/_x000D__x000A_|_x000A_|_x000D_/g, '\n')
    .replace(/<\/?(?:Objs|Obj|TN|T|MS|S|B|I32|I64|U32|Props|ToString|LST|Nil|Ref)[^>]*>/gi, ' ');

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).filter(line => {
    if (/^(at\s+.+\(.+\)|at\s+[A-Za-z0-9_.$]+.*:\d+)/i.test(line)) return false;
    if (/^(CategoryInfo|FullyQualifiedErrorId|ScriptStackTrace)\s*:/i.test(line)) return false;
    if (/^(No linha:\d+|At line:\d+|Em .+?:\d+\s+caractere:\d+|\+\s*~+|\+\s+CategoryInfo|\+\s+FullyQualifiedErrorId)/i.test(line)) return false;
    if (/^(System\.Management\.Automation\.|Microsoft\.PowerShell\.)/i.test(line)) return false;
    if (/PropertyAssignmentException|ReadOnlyProperty|#<\s*CLIXML|<Objs\b/i.test(line)) return false;
    return true;
  });

  text = lines.join(' ').replace(/\s+/g, ' ').replace(/^Error:\s*/i, '').trim();
  if (!text || /#<\s*CLIXML|<Objs\b|PropertyAssignmentException|System\.Management\.Automation/i.test(text)) {
    return fallback;
  }
  if (text.length > 260) text = text.slice(0, 257).trimEnd() + '…';
  return text;
}

// Destino dos toasts: a interface React registra seu Toaster; sem ela, usa o contêiner legado #toasts.
let toastSink = null;
export function setToastSink(fn) { toastSink = typeof fn === 'function' ? fn : null; }
/**
 * opts.key: avisos com a mesma chave se substituem em vez de empilhar (ex.: desfazer várias vezes).
 * opts.sticky: fica até ser dispensado (avisos que não podem passar despercebidos, como projeto recuperado).
 * opts.action: { label, run } vira um botão no aviso.
 */
export function toast(msg, isError = false, opts = {}) {
  const displayMsg = isError ? cleanUiErrorMessage(msg, 'Erro inesperado na operação.') : cleanUiErrorMessage(msg, String(msg || ''));
  if (toastSink) { try { toastSink({ message: displayMsg, tone: isError ? 'error' : 'info', key: opts.key, action: opts.action, sticky: opts.sticky }); return; } catch { /* cai no legado */ } }
  const el = h('div', { class: 'toast' + (isError ? ' err' : '') }, displayMsg);
  if (opts.action) el.append(' ', h('button', { class: 'btn', onclick: () => { opts.action.run(); el.remove(); } }, opts.action.label));
  document.getElementById('toasts')?.append(el);
  if (opts.sticky) el.addEventListener('click', () => el.remove());
  else setTimeout(() => el.remove(), isError ? 5200 : 2600);
}

let resolvedDesktopOrigin = null;

export const isTauriDesktop = () => {
  if (typeof window === 'undefined') return false;
  return Boolean(window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke || window.__TAURI_INTERNALS__?.invoke);
};

export async function tauriInvoke(cmd, args = {}) {
  const inv = typeof window !== 'undefined'
    ? (window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke || window.__TAURI_INTERNALS__?.invoke)
    : null;
  if (!inv) return null;
  return inv(cmd, args);
}

export async function resolveApiOrigin() {
  if (typeof window === 'undefined') return '';
  const proto = window.location?.protocol || '';
  if (proto === 'http:' || proto === 'https:') return '';
  if (resolvedDesktopOrigin) return resolvedDesktopOrigin;
  try {
    const info = await tauriInvoke('get_desktop_info');
    const base = info?.backendUrl || info?.url;
    if (base) {
      resolvedDesktopOrigin = String(base).replace(/\/+$/, '');
      state.desktop.info = info;
      return resolvedDesktopOrigin;
    }
  } catch {}
  return '';
}

export function apiUrl(path) {
  const clean = path.startsWith('/') ? path : '/' + path;
  const base = resolvedDesktopOrigin || '';
  return `${base}/api${clean}`;
}

export async function api(path, options = {}) {
  await resolveApiOrigin();
  const opts = { cache: 'no-store', ...options };
  if (opts.json !== undefined) {
    opts.method = opts.method || 'POST';
    opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  const res = await fetch(apiUrl(path), opts);
  let data = null;
  try { data = await res.json(); } catch { data = { error: 'Resposta inválida do servidor' }; }
  if (!res.ok) {
    const rawErr = data?.error || data?.message || `Erro HTTP ${res.status}`;
    const err = new Error(cleanUiErrorMessage(rawErr, `Erro HTTP ${res.status}`));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** MM:SS:FF; a partir de 1 h (ou com opts.hours) HH:MM:SS:FF. */
export const fmtTime = (sec, fps = 30, opts = {}) => {
  const s = Math.max(0, Number(sec) || 0);
  const whole = Math.floor(s);
  const hh = Math.floor(whole / 3600);
  const hours = opts.hours ?? hh > 0;
  const m = hours ? Math.floor(whole / 60) % 60 : Math.floor(whole / 60);
  const ss = whole % 60;
  const ff = Math.floor((s - whole) * fps + 0.0001);
  const p = n => String(n).padStart(2, '0');
  return `${hours ? `${p(hh)}:` : ''}${p(m)}:${p(ss)}:${p(ff)}`;
};
/**
 * Lê um tempo digitado: "1:30" (min:s), "00:40:12" (min:s:quadro), "1:02:03:04" (h:min:s:quadro),
 * "90" ou "12,5" (segundos), "48f" (quadros). Com + ou - na frente, é relativo a `from`. Devolve segundos ou null.
 */
export function parseTime(text, fps = 30, from = 0) {
  let raw = String(text ?? '').trim().replace(/\s+/g, '').replace(',', '.');
  if (!raw) return null;
  const rel = /^[+-]/.test(raw) ? raw[0] : null;
  if (rel) raw = raw.slice(1);
  let t = null;
  if (/^\d+f$/i.test(raw)) t = parseInt(raw, 10) / fps;
  else if (/^\d+(\.\d+)?s?$/i.test(raw)) t = parseFloat(raw);
  else if (/^\d+(:\d+){1,3}$/.test(raw)) {
    const n = raw.split(':').map(Number);
    if (n.length === 2) t = n[0] * 60 + n[1];
    else if (n.length === 3) t = n[0] * 60 + n[1] + n[2] / fps;
    else t = n[0] * 3600 + n[1] * 60 + n[2] + n[3] / fps;
  }
  if (t === null || !Number.isFinite(t)) return null;
  return rel === '+' ? from + t : rel === '-' ? from - t : t;
}
export const fmtDur = sec => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
export const fps = () => state.timeline?.settings?.fps || 30;
export const frameDur = () => 1 / fps();
export const snapFrame = t => Math.max(0, window.CSTimebase.snap(t, state.timeline?.settings?.fpsRate || fps()));
// O servidor manda o estado do proxy como texto ('running:40', 'ready', 'needed', 'none', 'failed');
// o cliente trabalha com { status, progress }.
export function normalizeMedia(m) {
  if (!m || typeof m.proxy !== 'string') return m;
  const [status, progress] = m.proxy.split(':');
  return { ...m, proxy: { status, progress: Number(progress) || 0 } };
}
// URL de preview versionada pelo estado do proxy: enquanto ele é gerado a URL aponta para o original
// (v=o) e só passa a apontar para o proxy (v=p) quando ele existe. Sem isso a mesma URL servia o original
// e depois o proxy, e as requisições por faixa de bytes misturavam dois arquivos (preview preto).
export const mediaUrl = (name, proxy = true) => {
  const base = `/media/file?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(name)}`;
  if (!proxy || /^(creative|matte)_.*\.webm$/i.test(name)) return apiUrl(base);
  const m = state.medias.find(x => x.name === name);
  return apiUrl(`${base}&proxy=1&v=${m?.proxy?.status === 'ready' ? 'p' : 'o'}`);
};
export const thumbUrl = name => apiUrl(`/media/thumb?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(name)}`);

// índice por id, refeito quando a lista de clipes troca (toda edição cria uma lista nova): a timeline e o
// monitor procuram clipes por id centenas de vezes por redesenho
let clipIndex = null, clipIndexOf = null;
export const clipById = id => {
  const clips = state.timeline?.clips;
  if (!clips) return null;
  if (clipIndexOf !== clips || clipIndex.size !== clips.length) { clipIndex = new Map(clips.map(c => [c.id, c])); clipIndexOf = clips; }
  return clipIndex.get(id) || null;
};
export const trackById = id => state.timeline?.tracks.find(t => t.id === id) || null;
export const mediaByName = name => state.medias.find(m => m.name === name) || null;
export const selectedClips = () => [...state.selection].map(clipById).filter(Boolean);
export const primaryClip = () => { const s = selectedClips(); return s.length ? s[s.length - 1] : null; };
export const sortedTracks = () => [...(state.timeline?.tracks || [])].sort((a, b) => a.index - b.index);
export function clipKind(clip) {
  if (clip.type === 'adjustment') return 'adjustment';
  if (clip.type === 'text') return 'text';
  if (clip.type === 'caption') return 'caption';
  if (clip.type === 'graphic') return 'graphic';
  if (clip.type === 'motion') return 'motion';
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

/* O servidor responde a cada edição só com os clipes que mudaram (`delta`); o resto da timeline o editor já tem.
 * Os clipes intocados continuam sendo os mesmos objetos. Uma resposta de edição contínua que não foi aplicada
 * (slider ainda andando) fica guardada em `carry` e entra junto na próxima.
 */
const carry = { removed: new Set(), clips: new Map() };
const clearCarry = () => { carry.removed.clear(); carry.clips.clear(); };
function holdDelta(res) {
  const d = res.delta;
  if (!d || Array.isArray(res.timeline?.clips)) return;
  for (const id of d.removed) { carry.removed.add(id); carry.clips.delete(id); }
  for (const c of d.clips) { carry.clips.set(c.id, c); carry.removed.delete(c.id); }
}
/** Timeline completa a partir da resposta; null quando o editor não está na revisão em que o delta se apoia. */
function timelineFrom(res) {
  const d = res.delta, cur = state.timeline;
  if (!d || Array.isArray(res.timeline?.clips)) { clearCarry(); return res.timeline; }
  if (!cur || cur.revision !== d.base) { clearCarry(); return null; }
  holdDelta(res);
  const clips = [];
  for (const c of cur.clips) {
    if (carry.removed.has(c.id)) continue;
    const next = carry.clips.get(c.id);
    if (next) carry.clips.delete(c.id);
    clips.push(next || c);
  }
  for (const c of carry.clips.values()) clips.push(c);
  clearCarry();
  if (clips.length !== d.count) return null;
  clips.sort((a, b) => a.start - b.start || String(a.id).localeCompare(String(b.id)));
  return { ...res.timeline, clips };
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
      json: { operations: list, summary, client: 'web-ui', expectedRevision: state.timeline?.revision, sequence: state.sequences?.active, delta: true }
    });
    if (!isContinuous || (pendingCount <= 1 && !debounced.size)) {
      const tl = timelineFrom(res);
      if (!tl) { await reloadTimeline(true); return state.timeline; }
      applyTimeline(tl);
      return tl;
    }
    holdDelta(res);
    state.timeline.revision = res.timeline.revision; state.timeline.revisionNumber = res.timeline.revisionNumber; state.timeline.history = res.timeline.history;
    return state.timeline;
  } catch (err) {
    if (err.status === 409 || err.data?.code === 'REVISION_CONFLICT') {
      const moved = err.data?.code === 'SEQUENCE_CHANGED';
      await loadProject(state.projectId, { resetView: false }).catch(() => reloadTimeline(true));
      if (moved) { state.selection = new Set(); emit('selection'); }
      toast(moved ? 'Outra sequência foi aberta neste projeto; a timeline foi trocada' : 'A timeline foi alterada externamente; revisão sincronizada');
      setSave('saved');
      return null;
    }
    setSave('error');
    const msg = String(err.message || err)
      .replace(/Erro transacional na operação #\d+ \([^)]*\): /, '')
      .replace(' Nenhuma alteração foi persistida.', '');
    toast(msg, true);
    // Sem conseguir recarregar (motor local fora do ar), a timeline na tela pode ter uma edição otimista que não foi
    // gravada: o indicador fica em "Erro ao salvar" até o próximo envio dar certo (antes voltava a "Salvo").
    const synced = await reloadTimeline(true).then(() => true, () => false);
    setSave(synced ? 'saved' : 'error');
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

/* Telas fora da timeline com gravação adiada própria (Textos, notas do cartão, briefing da pasta): cada uma registra
 * a função que envia o que ainda segura e espera a gravação. O fechamento do aplicativo chama todas. */
const closeFlushers = new Set();
export function onBeforeClose(fn) { closeFlushers.add(fn); return () => { closeFlushers.delete(fn); }; }

/* Aplicativo desktop: ao fechar a janela, o shell (src-tauri lib.rs, flush_page_before_close) chama esta função e
 * espera até 1,5 s antes de desligar o motor local. As edições contínuas que o debounce ainda segurava são enviadas
 * agora e a resposta só volta quando a fila serial terminou de gravar. No navegador continua valendo o beforeunload. */
if (typeof window !== 'undefined') {
  window.__phanesBeforeClose = async () => {
    const t0 = performance.now();
    const held = debounced.size, inFlight = pendingCount;
    const others = [...closeFlushers];
    await Promise.allSettled([held || inFlight ? whenIdle() : null, ...others.map(fn => Promise.resolve().then(fn))]);
    return { handled: true, held, inFlight, others: others.length, saveState: state.saveState, ms: Math.round(performance.now() - t0) };
  };
  // O shell reiniciou sozinho um motor local que caiu (mesma porta): o canal de eventos volta na hora (realtime.js)
  // e a timeline é relida. Esgotadas as tentativas automáticas, fica o botão manual nas Configurações.
  window.addEventListener('phanes:backend-down', () => {
    toast('O motor local parou e não voltou sozinho. Use Configurações › Reiniciar o motor local.', true, { key: 'backend-down' });
  });
}

export async function reloadTimeline(force = false) {
  if (!state.projectId) return;
  const tl = await api(`/projects/${state.projectId}/timeline`);
  clearCarry();
  if (force || tl.revision !== state.timeline?.revision) applyTimeline(tl);
}

export function undo() { return history('undo'); }
export function redo() { return history('redo'); }
function history(dir) {
  flushDebounced();
  return enqueue(async () => {
    try {
      const res = await api(`/projects/${state.projectId}/timeline/${dir}?delta=1${state.sequences?.active ? `&sequence=${encodeURIComponent(state.sequences.active)}` : ''}`, { method: 'POST' });
      const tl = timelineFrom(res);
      if (tl) applyTimeline(tl); else await reloadTimeline(true);
      toast(res.summary || (dir === 'undo' ? 'Desfeito' : 'Refeito'), false, { key: 'history' });
    } catch (err) {
      toast(err.message, true);
    }
  });
}
/* ---------- Sequências: várias timelines no mesmo projeto ---------- */

const playheadOf = new Map(); // `${projeto}:${sequência}` → onde o usuário parou em cada uma
const seqKey = () => `${state.projectId}:${state.sequences?.active || 'main'}`;

export async function refreshSequences() {
  if (!state.projectId) return null;
  const pid = state.projectId;
  const r = await api(`/projects/${pid}/sequences`);
  if (pid !== state.projectId) return null;
  state.sequences = { active: r.active, sequences: r.sequences };
  emit('sequences');
  return state.sequences;
}

/** A resposta de abrir/criar/excluir traz a lista e a timeline da sequência que ficou ativa. */
function enterSequence(r) {
  playheadOf.set(seqKey(), state.playhead);
  state.sequences = { active: r.active, sequences: r.sequences };
  clearCarry();
  state.selection = new Set();
  state.activeKf = null;
  state.playing = false;
  state.kfGraph = null;
  const { sequence, ...tl } = r.timeline;
  state.playhead = Math.min(playheadOf.get(seqKey()) || 0, tl.duration || 0);
  applyTimeline(tl, { keepSelection: false });
  emit('sequences');
  emit('selection');
  emit('playhead');
}

const sequenceCall = (path, options, done) => enqueue(async () => {
  try {
    const r = await api(`/projects/${state.projectId}/sequences${path}`, options);
    if (r.timeline) enterSequence(r); else { state.sequences = { active: r.active, sequences: r.sequences }; emit('sequences'); }
    if (done) toast(done(r), false, { key: 'sequence' });
    return r;
  } catch (err) {
    toast(err.message, true);
    return null;
  }
});

export function openSequence(id) { flushDebounced(); return sequenceCall(`/${encodeURIComponent(id)}/activate`, { method: 'POST' }); }
export function createSequence(opts = {}) { flushDebounced(); return sequenceCall('', { json: opts }, r => `Sequência "${r.name}" criada`); }
export function renameSequence(id, name) { return sequenceCall(`/${encodeURIComponent(id)}`, { method: 'PATCH', json: { name } }); }
export function removeSequence(id) { flushDebounced(); return sequenceCall(`/${encodeURIComponent(id)}`, { method: 'DELETE' }, () => 'Sequência excluída'); }

/* Composto editado por dentro: o conteúdo abre como a timeline do editor; concluir grava de volta numa edição só. */
export const editingCompound = () => state.sequences?.sequences?.find(s => s.active && s.compound) || null;
export function editCompound(clipId) {
  flushDebounced();
  return enqueue(async () => {
    try {
      const r = await api(`/projects/${state.projectId}/compound/open`, { json: { clipId } });
      enterSequence(r);
      return r;
    } catch (err) { toast(err.message || 'Não deu para abrir o composto', true); return null; }
  });
}
export function leaveCompound({ discard = false } = {}) {
  flushDebounced();
  if (!discard) toast('Gravando o composto…', false, { key: 'sequence' });
  return enqueue(async () => {
    try {
      const r = await api(`/projects/${state.projectId}/compound/close`, { json: { discard } });
      if (r.saved) await refreshMedias().catch(() => {});
      enterSequence(r);
      toast(r.saved ? 'Composto atualizado' : r.summary, false, { key: 'sequence' });
      return r;
    } catch (err) {
      toast(err.message || 'Não deu para gravar o composto', true, { key: 'sequence' });
      await refreshSequences().catch(() => {});
      return null;
    }
  });
}

/** Outra janela ou um agente trocou a sequência aberta: o editor acompanha. */
export async function followSequence(active) {
  if (!state.projectId) return;
  const before = state.sequences?.active || 'main';
  if (active && active === before) { await refreshSequences().catch(() => {}); return; }
  await whenIdle().catch(() => {});
  const pid = state.projectId;
  const [seqs, tl] = await Promise.all([api(`/projects/${pid}/sequences`), api(`/projects/${pid}/timeline`)]);
  if (pid !== state.projectId) return;
  if (seqs.active === (state.sequences?.active || 'main')) { state.sequences = { active: seqs.active, sequences: seqs.sequences }; emit('sequences'); return; }
  enterSequence({ ...seqs, timeline: tl });
}

export const canUndo = () => (state.timeline?.history?.undo?.length || 0) > 0;
export const canRedo = () => (state.timeline?.history?.redo?.length || 0) > 0;

export async function refreshMedias() {
  state.medias = (await api(`/media?project=${encodeURIComponent(state.projectId)}`)).map(normalizeMedia);
  emit('medias');
  return state.medias;
}

export async function loadProject(id, { resetView = true } = {}) {
  const bundle = await api(`/projects/${encodeURIComponent(id)}${resetView ? '?open=1' : ''}`);
  state.projectId = id;
  state.project = bundle.project;
  state.medias = (bundle.medias || []).map(normalizeMedia);
  state.compositions = bundle.compositions || [];
  if (resetView) state.sequences = null;
  refreshSequences().catch(() => {});
  clearCarry();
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
    // o que aconteceu com o projeto enquanto o app estava fechado (timeline recuperada, exportação interrompida)
    if (bundle.notices?.length) emit('notices', bundle.notices);
  } else {
    applyTimeline(bundle.timeline);
    emit('medias');
  }
}

export const openProject = id => loadProject(id, { resetView: true });

// Sincronização com alterações externas (ex.: agente MCP editando o mesmo projeto).
// Caminho principal: canal de eventos (realtime.js, SSE com reconciliação por revisão). Esta consulta é
// apenas o fallback seguro: só roda enquanto o canal NÃO está saudável, para nunca ficar desatualizado.
export const sync = { status: 'offline' }; // live | connecting | degraded | offline — mantido por realtime.js
setInterval(() => {
  if (sync.status === 'live') return;
  if (!state.projectId || state.busy || hasPending() || document.hidden) return;
  reloadTimeline().catch(() => {});
}, 2500);

/* ---------- Upload de arquivos ---------- */

// Formatos aceitos na importação: os que o editor lê direto e os que o servidor converte uma vez (HEIC do iPhone,
// .opus do WhatsApp, .mts de filmadora, .wmv…; a mesma lista de src/core/media/import-formats.js, conferida pelo
// verify-import-formats). O "video/*" do seletor do Windows nem sempre inclui .mts e .heic.
const CONVERTED_EXTS = 'jfif|jpe|pjpeg|pjp|opus|oga|mpga|m4b|m4r|qt|f4v|divx|xvid|heic|heif|hif|avif|tif|tiff|bmp|dib|wma|amr|awb|aif|aiff|aifc|caf|ac3|eac3|ec3|dts|mka|3ga|mp2|weba|spx|wv|ape|tta|au|snd|mts|m2ts|m2t|ts|mpg|mpeg|mpe|m2v|vob|mod|tod|3gp|3g2|wmv|asf|flv|mxf|ogv|dv|dif|rm|rmvb|vro';
export const MEDIA_FILE_RE = new RegExp(`\\.(mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|ogg|aac|flac|png|jpg|jpeg|webp|gif|${CONVERTED_EXTS})$`, 'i');
export const MEDIA_ACCEPT = `video/*,audio/*,image/*,.mkv,.mov,${CONVERTED_EXTS.split('|').map(e => `.${e}`).join(',')}`;

export async function uploadFiles(fileList, onProgress) {
  const files = [...fileList].filter(f => !/\.srt$/i.test(f.name));
  const added = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    onProgress?.(`Importando ${file.name} (${i + 1}/${files.length})`);
    try {
      const res = await fetch(apiUrl(`/upload?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(file.name)}`), { method: 'POST', body: file });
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
  if (prop.startsWith('camera.') && !hasKeyframes(clip, prop)) {
    clip.keyframes = { ...clip.keyframes, [prop]: [{ t: localTime(clip), v: value, e: 'linear' }] };
    return;
  }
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
  else if (prop === 'adjustment.intensity') {
    clip.adjustment = { ...(clip.adjustment || {}), intensity: value };
  } else if (prop.startsWith('mask.') && clip.mask) clip.mask[prop.slice(5)] = value;
  else if (prop.startsWith('color.')) {
    const k = prop.slice(6);
    const col = window.CSColorPipeline?.normalizeColor(clip.color || {}) || clip.color || {};
    if (k === 'lutIntensity' && col.lut) clip.color = { ...col, lut: { ...col.lut, intensity: value } };
    else clip.color = { ...col, [k]: value };
  } else if (prop.startsWith('fx.')) {
    const [, fxId, field] = prop.split('.');
    const fx = (clip.effects || []).find(f => f && f.id === fxId);
    if (fx) {
      if (field === 'amount') fx.amount = value;
      else fx.params = { ...(fx.params || {}), [field]: value };
    }
  }
}

/** Operações do Core equivalentes ao estado local atual das propriedades indicadas. */
export function animatableOps(clip, props) {
  const ops = [];
  const transform = {};
  const mask = {};
  const colorPatch = {};
  let audio = null;
  let adjustment = null;
  let effectsChanged = false;
  for (const prop of props) {
    if (hasKeyframes(clip, prop)) ops.push({ type: 'applyKeyframes', clipId: clip.id, keyframes: { [prop]: clip.keyframes[prop] } });
    else if (TRANSFORM_PROPS.includes(prop)) transform[prop] = clip.transform[prop];
    else if (prop === 'volume') audio = { volume: clip.audio.volume };
    else if (prop === 'adjustment.intensity') adjustment = { intensity: clip.adjustment?.intensity ?? 100 };
    else if (prop.startsWith('mask.')) mask[prop.slice(5)] = clip.mask?.[prop.slice(5)];
    else if (prop.startsWith('color.')) {
      const k = prop.slice(6);
      if (k === 'lutIntensity' && clip.color?.lut) colorPatch.lut = { ...clip.color.lut };
      else colorPatch[k] = clip.color?.[k];
    } else if (prop.startsWith('fx.')) effectsChanged = true;
  }
  const patch = { type: 'setClip', clipId: clip.id };
  if (Object.keys(transform).length) patch.transform = transform;
  if (audio) patch.audio = audio;
  if (adjustment) patch.adjustment = adjustment;
  if (Object.keys(colorPatch).length) ops.unshift({ type: 'setColor', clipId: clip.id, color: colorPatch });
  if (effectsChanged) patch.effects = clip.effects;
  if (Object.keys(mask).length) patch.mask = { ...clip.mask, ...mask };
  if (patch.transform || patch.audio || patch.adjustment || patch.effects || patch.mask) ops.unshift(patch);
  return ops;
}

export function toggleKeyframe(clip, prop) {
  const t = Math.round(localTime(clip) * 1000) / 1000;
  const i = keyframeAt(clip, prop, t);
  if (i >= 0) return commit({ type: 'removeKeyframe', clipId: clip.id, property: prop, index: i }, `Keyframe de ${prop} removido`);
  return commit({ type: 'setKeyframe', clipId: clip.id, property: prop, t, value: valueNow(clip, prop) }, `Keyframe de ${prop} adicionado`);
}

/* ---------- Integração Desktop, Tauri, Sistema, Whisper e MCP ---------- */

const DESKTOP_ICONS = {
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>',
  folder: '<path d="M3 6a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>',
  link: '<path d="M10 13a5 5 0 007 .3l3-3a5 5 0 00-7-7l-2 2M14 11a5 5 0 00-7-.3l-3 3a5 5 0 007 7l2-2"/>',
  refresh: '<path d="M21 12a9 9 0 11-3.2-6.9L21 8"/><path d="M21 3v5h-5"/>',
  check: '<path d="M5 13l4 4L19 7"/>',
  warn: '<path d="M12 3L2 20h20z"/><path d="M12 9v5M12 17h.01"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>',
  sparkles: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
  external: '<path d="M14 3h7v7M10 14L21 3M18 14v5a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h5"/>',
  harddrive: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 14h18M7 16.5h.01M10.5 16.5h.01"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 00-1-1H5a1 1 0 00-1 1v10a1 1 0 001 1h3"/>',
  pin: '<path d="M12 17v5M9 3h6l-1 7 3 3v2H7v-2l3-3z"/>',
  history: '<path d="M3 12a9 9 0 103-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
  package: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5M8 5.2l8 4.5"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  upload: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2"/>',
  sort: '<path d="M3 7h12M3 12h9M3 17h5M17 6v12M14 15l3 3 3-3"/>'
};

export function desktopIcon(name, size = 16) {
  return `<svg class="ic" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${DESKTOP_ICONS[name] || ''}</svg>`;
}

/** Número com vírgula decimal, como no resto da interface ("1,4 MB", não "1.4 MB"). */
export function fmtDecimal(v, digits = 1) {
  return Number(v).toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
/** Como fmtDecimal, sem zeros sobrando: "29,97", "30", "1,5" (quadros por segundo, velocidade, valores de keyframe). */
export function fmtNum(v, maxDigits = 2) {
  return Number(v).toLocaleString('pt-BR', { maximumFractionDigits: maxDigits, useGrouping: false });
}

export function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${fmtDecimal(n / (1024 * 1024), 1)} MB`;
  return `${fmtDecimal(n / (1024 * 1024 * 1024), 2)} GB`;
}

export async function copyText(text, successMsg = 'Copiado para a área de transferência') {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      toast(successMsg);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) { toast(successMsg); return true; }
  } catch {}
  toast('Não foi possível copiar automaticamente', true);
  return false;
}

export async function desktopOpenPath(opts = {}) {
  const payload = { reveal: opts.reveal !== false, ...opts };
  if (payload.kind === 'export' || payload.kind === 'media') delete payload.kind;
  if (isTauriDesktop()) {
    try {
      if (payload.kind === 'logs') {
        await tauriInvoke('open_logs_folder');
        return { ok: true, via: 'tauri' };
      }
      if (payload.targetPath) {
        await tauriInvoke('reveal_in_explorer', { path: payload.targetPath, targetPath: payload.targetPath, reveal: payload.reveal });
        return { ok: true, via: 'tauri' };
      }
    } catch { /* fallback para REST */ }
  }
  const res = await api('/desktop/open-path', { json: payload });
  return res;
}

export async function desktopPickPath(opts = {}) {
  const mode = opts.mode || 'folder';
  const title = opts.title || (mode === 'save' ? 'Salvar arquivo como' : mode === 'file' ? 'Selecionar arquivo' : 'Selecionar pasta');
  const initialDir = opts.initialDir || undefined;
  const defaultName = opts.defaultName || undefined;
  const filters = Array.isArray(opts.filters) ? opts.filters : undefined;

  if (isTauriDesktop()) {
    try {
      let res = null;
      if (mode === 'save') {
        res = await tauriInvoke('save_file_dialog', { title, initialDir, defaultName, filters });
      } else if (mode === 'file') {
        res = await tauriInvoke('pick_file_dialog', { title, initialDir, filters });
      } else {
        res = await tauriInvoke('pick_folder_dialog', { title, initialDir });
      }
      if (res && typeof res === 'object') {
        if (res.cancelled || res.canceled || !res.path) return null;
        return res.path;
      }
    } catch {
      /* fallback para REST quando o diálogo nativo não estiver disponível */
    }
  }

  const res = await api('/desktop/pick-path', {
    json: { mode, title, initialDir, defaultName, filters }
  });
  if (res?.cancelled || res?.canceled || !res?.path) return null;
  return res.path;
}

export async function desktopOpenFile(opts = {}) {
  const targetPath = opts.targetPath || opts.path || undefined;
  if (isTauriDesktop() && targetPath) {
    try {
      await tauriInvoke('open_file_default', { path: targetPath, targetPath });
      return { ok: true, via: 'tauri' };
    } catch {
      /* fallback para REST */
    }
  }
  return api('/desktop/open-file', {
    json: {
      jobId: opts.jobId || undefined,
      targetPath
    }
  });
}

export async function desktopCopyFile(opts = {}) {
  return api('/desktop/copy-file', {
    json: {
      jobId: opts.jobId || undefined,
      sourcePath: opts.sourcePath || undefined,
      destPath: opts.destPath,
      overwrite: Boolean(opts.overwrite)
    }
  });
}

export async function desktopOpenExternal(url) {
  if (!url) return;
  if (isTauriDesktop()) {
    try {
      await tauriInvoke('open_external_url', { url });
      return;
    } catch {}
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function desktopRestartBackend() {
  if (!isTauriDesktop()) return { ok: false, reason: 'Disponível apenas no aplicativo Desktop' };
  const res = await tauriInvoke('restart_backend');
  if (res?.url && typeof window !== 'undefined' && window.location?.origin !== res.url) {
    window.location.href = res.url + (window.location.pathname || '') + (window.location.hash || '');
  }
  return res;
}

function isLocalHttpUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, window.location.href);
    if (!/^https?:$/i.test(u.protocol)) return false;
    return ['127.0.0.1', 'localhost', '::1', 'tauri.localhost'].includes(u.hostname.toLowerCase());
  } catch { return false; }
}

if (typeof document !== 'undefined') {
  state.desktop.isTauri = isTauriDesktop();
  document.addEventListener('click', ev => {
    if (!isTauriDesktop()) return;
    const anchor = ev.target?.closest?.('a[href]');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) && !isLocalHttpUrl(href)) {
      ev.preventDefault();
      desktopOpenExternal(anchor.href);
    }
  });
}

export function normalizeSettings(raw) {
  return raw?.settings && typeof raw.settings === 'object' ? raw.settings : (raw || {});
}

export async function refreshDesktopSettings() {
  const raw = await api('/system/settings');
  state.desktop.settings = normalizeSettings(raw);
  emit('desktop-settings', state.desktop.settings);
  return state.desktop.settings;
}

export async function saveDesktopSettings(patch) {
  const raw = await api('/system/settings', { method: 'PUT', json: patch });
  state.desktop.settings = normalizeSettings(raw);
  emit('desktop-settings', state.desktop.settings);
  return state.desktop.settings;
}

export async function refreshDesktopDependencies() {
  const res = await api('/system/dependencies');
  state.desktop.dependencies = res.manifest || [];
  state.desktop.dependencySummary = res.summary || null;
  emit('desktop-deps', res);
  return res;
}

export async function refreshDesktopStorage() {
  const res = await api('/system/storage');
  state.desktop.storage = res;
  emit('desktop-storage', res);
  return res;
}

export async function refreshWhisperModels() {
  const res = await api('/whisper/models');
  state.desktop.whisper = res;
  emit('desktop-whisper', res);
  return res;
}

export async function refreshMcpInfo() {
  const res = await api('/mcp/integration-info');
  state.desktop.mcp = res;
  emit('desktop-mcp', res);
  return res;
}

let desktopUiHandlers = null;
export function registerDesktopUi(handlers) { desktopUiHandlers = handlers; }
export function openDesktopSettings(tab = 'system') { return desktopUiHandlers?.openSettings?.(tab); }
export function openOnboardingWizard(force = true) { return desktopUiHandlers?.openOnboarding?.(force); }

function ensureEditorTopbarSettingsButton() {
  if (typeof document === 'undefined') return;
  const topbar = document.querySelector('#app .topbar');
  // A barra React já renderiza o botão de Configurações; nunca injetar DOM em árvore gerida pelo React.
  if (!topbar || topbar.closest('[data-react-owned]') || topbar.querySelector('[data-desktop-settings-btn]')) return;
  const exportBtn = [...topbar.querySelectorAll('button')].find(b => b.textContent.includes('Exportar'));
  const btn = h('button', {
    class: 'ib',
    'data-desktop-settings-btn': '1',
    title: 'Configurações do Sistema, Whisper e MCP',
    onclick: () => openDesktopSettings('system'),
    html: desktopIcon('settings', 16)
  });
  if (exportBtn) topbar.insertBefore(btn, exportBtn);
  else topbar.append(btn);
}

on('project', () => { queueMicrotask(ensureEditorTopbarSettingsButton); });
