// Motion Studio no editor: seleção de nós da cena motion (clipe type=motion), edição direta no preview (mover,
// escalar, girar), valores e keyframes por nó para o Inspetor React e a galeria de componentes editáveis.
// Toda gravação é a operação canônica editMotion da timeline (undo/redo, revisão, sincronização com o MCP).
import { state, on, emit, h, toast, commit, commitSoon, snapFrame, select, clipById } from './store.js';
import { requestRender } from './player.js';

const MG = () => window.CSMotionGraph;
const MR = () => window.CSMotionRender;
const MC = () => window.CSMotionComponents;
export const available = () => Boolean(MG() && MR() && MC());

/* ------------------------------------------------------------------ medição e avaliação */

let measureCtx = null;
function measure() {
  if (!MR()) return undefined;
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  return MR().measurer(measureCtx);
}
const dims = () => ({ W: state.timeline?.settings?.width || 1920, H: state.timeline?.settings?.height || 1080 });
export const localT = clip => Math.max(0, Math.min(clip.duration - 1e-4, state.playhead - clip.start));
export const isMotion = clip => Boolean(clip && clip.type === 'motion' && clip.graph && Array.isArray(clip.graph.nodes));
export const nodeById = (clip, id) => (isMotion(clip) ? clip.graph.nodes.find(n => n.id === id) || null : null);

/** Avaliação da cena no playhead (cache por revisão + instante + versão local). */
let evalCache = { key: '', ev: null };
let localVersion = 0;
export function evaluate(clip) {
  const { W, H } = dims();
  const key = `${clip.id}|${state.timeline?.revision}|${localT(clip).toFixed(4)}|${localVersion}`;
  if (evalCache.key === key) return evalCache.ev;
  const ev = MG().evaluate(clip.graph, localT(clip), W, H, { measure: measure() });
  evalCache = { key, ev };
  return ev;
}
export function boxesOf(clip) {
  const { W, H } = dims();
  return MG().worldBoxes(clip.graph, localT(clip), W, H, { measure: measure() }).boxes;
}

/* ------------------------------------------------------------------ seleção de nó */

export function activeNode(clip) {
  const s = state.motionNode;
  if (!s || !clip || s.clipId !== clip.id) return null;
  return nodeById(clip, s.id) ? s.id : null;
}
export function selectNode(clipId, id) {
  const prev = state.motionNode;
  state.motionNode = clipId && id ? { clipId, id } : null;
  if (prev?.id !== state.motionNode?.id || prev?.clipId !== state.motionNode?.clipId) { emit('motion-node', state.motionNode); requestRender(); }
}
on('selection', () => {
  const s = state.motionNode;
  if (s && !state.selection.has(s.clipId)) selectNode(null, null);
});
window.addEventListener('keydown', ev => {
  if (ev.key !== 'Escape' || !state.motionNode) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target.tagName) || ev.target.isContentEditable) return;
  selectNode(null, null);
});

/* ------------------------------------------------------------------ espaço da cena ↔ quadro */

// caixa do clipe no compositor (cx, cy, w, h, rotation em px do projeto) → mapeamentos cena ↔ quadro
function frameMap(box) {
  const { W, H } = dims();
  const k = (box?.w || W) / W, a = ((box?.rotation || 0) * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a);
  const cx = box?.cx ?? W / 2, cy = box?.cy ?? H / 2;
  return {
    k, a,
    toFrame: (x, y) => { const dx = (x - W / 2) * k, dy = (y - H / 2) * k; return { x: cx + dx * cs - dy * sn, y: cy + dx * sn + dy * cs }; },
    toScene: (x, y) => { const dx = x - cx, dy = y - cy; return { x: W / 2 + (dx * cs + dy * sn) / k, y: H / 2 + (-dx * sn + dy * cs) / k }; }
  };
}

/**
 * Nó sob o ponto (px do projeto). Modelo de seleção dos editores de design: o clique escolhe o grupo mais alto
 * (ou mantém o já selecionado, para arrastar de novo); deeper (clique duplo) desce um nível até a folha.
 */
export function pickNode(clip, box, pt, { deeper = false } = {}) {
  if (!isMotion(clip) || !available()) return null;
  const { W, H } = dims();
  const p = frameMap(box).toScene(pt.x, pt.y);
  const leaf = MG().hitTest(clip.graph, localT(clip), W, H, p.x, p.y, { measure: measure() });
  if (!leaf) return null;
  const chain = [];
  for (let n = nodeById(clip, leaf); n; n = n.parent ? nodeById(clip, n.parent) : null) chain.unshift(n.id);
  const cur = activeNode(clip);
  const at = cur ? chain.indexOf(cur) : -1;
  if (at >= 0) return deeper ? chain[Math.min(chain.length - 1, at + 1)] : cur;
  return chain[0];
}

/* ------------------------------------------------------------------ valores e keyframes por nó */

export function nodeValue(clip, id, prop) {
  const e = evaluate(clip).byId.get(id);
  const n = nodeById(clip, id);
  // filho de grupo com layout: x/y editáveis são os do próprio nó (o layout soma a posição na pilha depois)
  if ((prop === 'x' || prop === 'y') && n?.parent && nodeById(clip, n.parent)?.layout?.type) {
    return MG().evalProps(n, localT(clip) - (Number(n.timeOffset) || 0), { graph: clip.graph, time: localT(clip) })[prop] || 0;
  }
  const v = e ? e.P[prop] : n?.[prop];
  return v;
}
export const hasNodeKeys = (clip, id, prop) => Boolean(nodeById(clip, id)?.keyframes?.[prop]?.length);
export function nodeKeyAt(clip, id, prop) {
  const list = nodeById(clip, id)?.keyframes?.[prop] || [];
  const t = localT(clip);
  return list.findIndex(k => Math.abs(k.t - t) < 0.5 / (state.timeline?.settings?.fps || 30));
}
/** Aplica o valor localmente (keyframe no playhead se a propriedade já é animada). Nada vai para a rede. */
export function setNodeLive(clip, id, prop, v) {
  const n = nodeById(clip, id);
  if (!n) return;
  if (n.keyframes?.[prop]?.length) {
    const t = Math.round(localT(clip) * 1e4) / 1e4;
    const list = n.keyframes[prop];
    const i = nodeKeyAt(clip, id, prop);
    if (i >= 0) list[i] = { ...list[i], v };
    else { list.push({ t, v, e: list.find(k => k.t < t)?.e || 'cubic-in-out' }); list.sort((a, b) => a.t - b.t); }
  } else n[prop] = v;
  localVersion++;
  requestRender();
  emit('livechange', { clipId: clip.id });
}
function propOps(clip, id, props) {
  const n = nodeById(clip, id);
  if (!n) return [];
  const ops = [], plain = {};
  for (const p of props) {
    if (n.keyframes?.[p]?.length) ops.push({ op: 'keys', id, prop: p, keys: n.keyframes[p] });
    else plain[p] = n[p] === undefined ? null : n[p];
  }
  if (Object.keys(plain).length) ops.push({ op: 'update', id, props: plain });
  return ops;
}
/** Persiste propriedades do nó (coalescido por chave; final = fim do gesto). */
export function sendNode(clip, id, props, summary, final = true) {
  const ops = propOps(clip, id, props);
  if (!ops.length) return;
  commitSoon(`${clip.id}:${id}:${props.join(',')}`, { type: 'editMotion', clipId: clip.id, ops }, summary, final ? 40 : 350);
}
export function toggleNodeKey(clip, id, prop) {
  const n = nodeById(clip, id);
  if (!n) return;
  const t = Math.round(localT(clip) * 1e4) / 1e4;
  const i = nodeKeyAt(clip, id, prop);
  const list = [...(n.keyframes?.[prop] || [])];
  if (i >= 0) list.splice(i, 1);
  else { const v = Number(nodeValue(clip, id, prop)); list.push({ t, v: Number.isFinite(v) ? v : 0, e: 'cubic-in-out' }); list.sort((a, b) => a.t - b.t); }
  const op = list.length ? { op: 'keys', id, prop, keys: list } : { op: 'keys', id, prop, mode: 'clear' };
  // sem keyframes de volta: o valor atual vira o valor fixo do nó
  const ops = [op];
  if (!list.length) { const v = Number(nodeValue(clip, id, prop)); if (Number.isFinite(v)) ops.push({ op: 'update', id, props: { [prop]: v } }); }
  return edit(clip, ops, i >= 0 ? 'Remover keyframe' : 'Adicionar keyframe');
}
export function setKeys(clip, id, prop, keys, summary = 'Editar curva') {
  const n = nodeById(clip, id);
  if (n) { n.keyframes = { ...(n.keyframes || {}), [prop]: keys }; localVersion++; requestRender(); }
  return edit(clip, [{ op: 'keys', id, prop, keys }], summary);
}
export function liveKeys(clip, id, prop, keys) {
  const n = nodeById(clip, id);
  if (!n) return;
  n.keyframes = { ...(n.keyframes || {}), [prop]: keys };
  localVersion++;
  requestRender();
}
/** Curva de uma propriedade animada (n amostras no tempo local da cena), com a mesma interpolação do render. */
export function sampleProp(clip, id, prop, n = 120) {
  const list = nodeById(clip, id)?.keyframes?.[prop];
  if (!list?.length || typeof list[0].v !== 'number') return [];
  const out = [];
  for (let i = 0; i <= n; i++) { const t = (clip.duration * i) / n; out.push([t, Number(MG().interp(list, t, list[0].v))]); }
  return out;
}

/** Lote de operações do grafo numa entrada de undo. */
export function edit(clip, ops, summary) {
  return commit({ type: 'editMotion', clipId: clip.id, ops }, summary);
}
export function setParams(clip, set, summary = 'Parâmetros da cena', final = true) {
  clip.graph.params = { ...(clip.graph.params || {}), ...set };
  localVersion++;
  requestRender();
  emit('livechange', { clipId: clip.id });
  commitSoon(`${clip.id}:params:${Object.keys(set).join(',')}`, { type: 'editMotion', clipId: clip.id, ops: [{ op: 'params', set }] }, summary, final ? 40 : 350);
}

/* ------------------------------------------------------------------ manipulação direta no preview */

function linear2(M) { return [M[0], M[1], M[4], M[5]]; }
function inv2([a, b, c, d]) { const det = a * d - b * c; return Math.abs(det) < 1e-9 ? null : [d / det, -b / det, -c / det, a / det]; }

export function beginNodeDrag(clip, box, id, pt, mode) {
  const n = nodeById(clip, id);
  if (!n || n.locked) return null;
  const ev = evaluate(clip);
  const e = ev.byId.get(id);
  if (!e) return null;
  const fm = frameMap(box);
  const parent = n.parent ? ev.byId.get(n.parent) : null;
  const L = parent ? inv2(linear2(parent.world)) : [1, 0, 0, 1];
  const wb = boxesOf(clip).find(b => b.id === id);
  const pivot = wb ? fm.toFrame(wb.pivot[0], wb.pivot[1]) : pt;
  return {
    kind: 'node', mode, clip, id, start: pt, fm, L: L || [1, 0, 0, 1], moved: false, pivot,
    x0: Number(nodeValue(clip, id, 'x')) || 0, y0: Number(nodeValue(clip, id, 'y')) || 0, s0: Number(e.P.scale ?? 1) || 1, r0: Number(e.P.rotation) || 0,
    d0: Math.hypot(pt.x - pivot.x, pt.y - pivot.y) || 1, a0: Math.atan2(pt.y - pivot.y, pt.x - pivot.x)
  };
}
export function moveNodeDrag(d, pt, ev) {
  const dxF = pt.x - d.start.x, dyF = pt.y - d.start.y;
  if (!d.moved && Math.hypot(dxF, dyF) < 2) return;
  d.moved = true;
  const { clip, id } = d;
  if (d.mode === 'move') {
    // delta do quadro → cena (desfaz giro/escala do clipe) → espaço do pai
    const a = -d.fm.a, cs = Math.cos(a), sn = Math.sin(a);
    let sx = (dxF * cs - dyF * sn) / d.fm.k, sy = (dxF * sn + dyF * cs) / d.fm.k;
    if (ev?.shiftKey) { if (Math.abs(sx) > Math.abs(sy)) sy = 0; else sx = 0; }
    const [a1, b1, c1, d1] = d.L;
    const lx = a1 * sx + b1 * sy, ly = c1 * sx + d1 * sy;
    setNodeLive(clip, id, 'x', Math.round((d.x0 + lx) * 10) / 10);
    setNodeLive(clip, id, 'y', Math.round((d.y0 + ly) * 10) / 10);
  } else if (d.mode === 'scale') {
    const dist = Math.hypot(pt.x - d.pivot.x, pt.y - d.pivot.y);
    setNodeLive(clip, id, 'scale', Math.max(0.01, Math.round(d.s0 * (dist / d.d0) * 1000) / 1000));
  } else {
    let ang = d.r0 + ((Math.atan2(pt.y - d.pivot.y, pt.x - d.pivot.x) - d.a0) * 180) / Math.PI;
    if (!ev?.altKey) { const near = Math.round(ang / 15) * 15; if (Math.abs(ang - near) < 2) ang = near; }
    setNodeLive(clip, id, 'rotation', Math.round(ang * 10) / 10);
  }
}
export function endNodeDrag(d) {
  if (!d.moved) return;
  const props = d.mode === 'move' ? ['x', 'y'] : d.mode === 'scale' ? ['scale'] : ['rotation'];
  sendNode(d.clip, d.id, props, { move: 'Mover camada', scale: 'Escalar camada', rotate: 'Girar camada' }[d.mode], true);
}

/** Desenha o contorno do nó selecionado (quad projetado), alças de escala, giro e o pivô. */
export function drawNodeOverlay(svg, clip, box, s) {
  const id = activeNode(clip);
  if (!svg) return false;
  if (!id || state.playing || !available()) { svg.replaceChildren(); svg.style.display = 'none'; return false; }
  const wb = boxesOf(clip).find(b => b.id === id);
  if (!wb) { svg.replaceChildren(); svg.style.display = 'none'; return false; }
  const fm = frameMap(box);
  const pts = wb.corners.map(([x, y]) => fm.toFrame(x, y)).map(p => [p.x * s, p.y * s]);
  const piv = fm.toFrame(wb.pivot[0], wb.pivot[1]);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); return e; };
  const top = [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2];
  const cen = [pts.reduce((a, p) => a + p[0], 0) / 4, pts.reduce((a, p) => a + p[1], 0) / 4];
  const len = Math.hypot(top[0] - cen[0], top[1] - cen[1]) || 1;
  const rot = [top[0] + ((top[0] - cen[0]) / len) * 22, top[1] + ((top[1] - cen[1]) / len) * 22];
  const kids = [
    el('polygon', { points: pts.map(p => p.join(',')).join(' '), class: 'mn-box' }),
    el('line', { x1: top[0], y1: top[1], x2: rot[0], y2: rot[1], class: 'mn-stem' }),
    el('circle', { cx: rot[0], cy: rot[1], r: 5, class: 'mn-rot' }),
    ...pts.map((p, i) => el('rect', { x: p[0] - 4, y: p[1] - 4, width: 8, height: 8, class: 'mn-hd', 'data-corner': i })),
    el('circle', { cx: piv.x * s, cy: piv.y * s, r: 3, class: 'mn-pivot' })
  ];
  svg.replaceChildren(...kids);
  svg.style.display = 'block';
  return true;
}

/* ------------------------------------------------------------------ componentes: prévia e inserção */

export function catalog() { return available() ? MC().catalog() : []; }

const previewGraphs = new Map();
function previewClip(compId) {
  if (previewGraphs.has(compId)) return previewGraphs.get(compId);
  const c = MC().COMPONENTS[compId];
  const g = MG().normalizeGraph({});
  MG().applyOps(g, [{ op: 'instantiate', component: compId, params: {} }], { components: MC(), W: 1920, H: 1080, duration: c.duration });
  const clip = { id: `preview-${compId}`, type: 'motion', graph: g, start: 0, duration: c.duration };
  previewGraphs.set(compId, clip);
  return clip;
}
const previewEnv = { createCanvas: (w, hh) => { const c = document.createElement('canvas'); c.width = w; c.height = hh; return c; }, interactive: true };
/** Quadro do componente num canvas (mesmo renderizador do preview e do export). */
export function drawComponentPreview(canvas, compId, t) {
  if (!available()) return;
  const clip = previewClip(compId);
  const w = canvas.width = canvas.clientWidth ? Math.round(canvas.clientWidth * Math.min(2, window.devicePixelRatio || 1)) : 320;
  const hh = canvas.height = Math.round((w * 9) / 16);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const g = ctx.createLinearGradient(0, 0, w, hh);
  g.addColorStop(0, '#23262d'); g.addColorStop(1, '#101216');
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, hh);
  const at = t ?? Math.min(clip.duration * 0.55, 2.4);
  // enquadra o conteúdo (união das caixas visíveis no instante de referência): um lower third pequeno no canto
  // vira uma miniatura legível; a cena inteira continua sendo o mesmo render
  if (!clip.frame) {
    const ref = Math.min(clip.duration * 0.55, 2.4);
    const boxes = MG().worldBoxes(clip.graph, ref, 1920, 1080, { measure: measure() }).boxes.filter(b => b.alpha > 0.05 && !['group', 'null', 'particles', 'rays'].includes(b.type));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const b of boxes) { x0 = Math.min(x0, b.bbox.x); y0 = Math.min(y0, b.bbox.y); x1 = Math.max(x1, b.bbox.x + b.bbox.w); y1 = Math.max(y1, b.bbox.y + b.bbox.h); }
    const fw = x1 - x0, fh = y1 - y0;
    const z = Number.isFinite(fw) && fw > 0 ? Math.min(2.6, Math.max(1, Math.min(1920 / (fw * 1.3), 1080 / (fh * 1.3)))) : 1;
    clip.frame = { z, cx: Number.isFinite(fw) ? (x0 + x1) / 2 : 960, cy: Number.isFinite(fh) ? (y0 + y1) / 2 : 540 };
  }
  const { z, cx, cy } = clip.frame;
  const k = (w / 1920) * z;
  ctx.setTransform(k, 0, 0, k, w / 2 - cx * k, hh / 2 - cy * k);
  try { MR().render(ctx, clip, at, { W: 1920, H: 1080, env: previewEnv, fps: 30 }); } catch (e) { console.warn('[motion preview]', compId, e); }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/** Insere o componente como cena motion no playhead (faixa de sobreposição livre) e seleciona. */
export async function insertComponent(compId, at = {}) {
  const c = MC().COMPONENTS[compId];
  if (!c) return;
  const clipId = `mot-${compId}-${Date.now().toString(36)}`;
  await commit({ type: 'addMotion', clipId, component: compId, start: at.start ?? snapFrame(state.playhead), duration: c.duration, ...(at.trackId ? { trackId: at.trackId } : {}) }, `Cena motion "${c.label}"`);
  setTimeout(() => { if (clipById(clipId)) select(clipId); }, 200);
}
export async function insertEmpty() {
  const clipId = `mot-scene-${Date.now().toString(36)}`;
  await commit({ type: 'addMotion', clipId, start: snapFrame(state.playhead), duration: 5, label: 'Cena motion' }, 'Cena motion vazia');
  setTimeout(() => { if (clipById(clipId)) select(clipId); }, 200);
}

/** Galeria da aba Motion: componentes editáveis com prévia ao vivo (hover anima), clique insere. */
export function scenesGallery({ setDragItem } = {}) {
  if (!available()) return null;
  const cards = catalog().map(comp => {
    const cv = h('canvas', { class: 'ms-thumb' });
    let raf = null;
    const play = () => {
      cancelAnimationFrame(raf);
      const t0 = performance.now();
      const step = now => { drawComponentPreview(cv, comp.id, ((now - t0) / 1000) % comp.duration); raf = requestAnimationFrame(step); };
      raf = requestAnimationFrame(step);
    };
    const stop = () => { cancelAnimationFrame(raf); raf = null; drawComponentPreview(cv, comp.id); };
    requestAnimationFrame(() => drawComponentPreview(cv, comp.id));
    return h('div', { class: 'gfx-card ms-card', role: 'button', tabindex: 0, title: comp.description, draggable: 'true',
      onclick: () => { insertComponent(comp.id).catch(e => toast(e.message, true)); },
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); insertComponent(comp.id).catch(err => toast(err.message, true)); } },
      onpointerenter: play, onpointerleave: stop,
      ondragstart: ev => { if (!setDragItem) return; setDragItem({ kind: 'motion', duration: comp.duration, accepts: tr => tr.type !== 'audio' && tr.type !== 'caption', place: at => insertComponent(comp.id, at) }); ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', 'motion'); },
      ondragend: () => setDragItem && setDragItem(null) },
    h('div', { class: 'gfx-stage' }, cv), h('div', { class: 'nm' }, comp.label));
  });
  return h('div', { class: 'gfx-grid ms-grid' }, ...cards,
    h('div', { class: 'gfx-card ms-card ms-empty', role: 'button', tabindex: 0, title: 'Cena vazia: monte camada por camada no Inspetor', onclick: () => { insertEmpty().catch(e => toast(e.message, true)); } },
      h('div', { class: 'gfx-stage ms-plus' }, '+'), h('div', { class: 'nm' }, 'Cena vazia')));
}
