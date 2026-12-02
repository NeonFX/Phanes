// Máscara de objeto (recurso opcional "objects", local): a pessoa clica no objeto no monitor, vê a máscara na hora
// e manda seguir pelo clipe. Alt+clique tira uma parte; com um clique só dá para trocar o tamanho (parte, objeto,
// conjunto). O rastreio roda em segundo plano com progresso e grava clip.objectMask (desfaz com Ctrl+Z).
import { state, C, api, toast, emit, h, on, reloadTimeline, cleanUiErrorMessage, setPlayhead, clipById } from './store.js';
import { icon } from './icons.js';
import { ensureAddon } from './addons.js';
import { startPointPick, clipBoxOnMonitor, monitorOverlay } from './player.js';

const running = new Map(); // clipId → { progress, estimate }
export const objectJob = clipId => running.get(clipId) || null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pick = null; // { clipId, time, points, size, sizes, busy, seq, end, layer, canvas, dots, bar, raf }
export const pickingObject = () => (pick ? pick.clipId : null);

function closePick({ server = true } = {}) {
  const p = pick;
  if (!p) return;
  pick = null;
  cancelAnimationFrame(p.raf);
  window.removeEventListener('keydown', p.onKey, true);
  p.layer.remove();
  p.end?.();
  if (server && state.projectId) api(`/projects/${state.projectId}/object-mask/cancel`, { json: { clipId: p.clipId } }).catch(() => {});
  emit('object-mask');
}

/** Mantém a camada da máscara colada na caixa do clipe no monitor (zoom, janela e transformações mudam a caixa). */
function place() {
  if (!pick) return;
  const b = clipBoxOnMonitor(pick.clipId);
  pick.layer.style.display = b ? '' : 'none';
  if (b) Object.assign(pick.layer.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px`, transform: `rotate(${b.rotation}deg)` });
  pick.raf = requestAnimationFrame(place);
}

function drawMask(mask) {
  const cv = pick.canvas;
  if (!mask) { cv.width = cv.height = 1; return; }
  cv.width = mask.width; cv.height = mask.height;
  const bin = atob(mask.data), ctx = cv.getContext('2d'), img = ctx.createImageData(mask.width, mask.height);
  for (let i = 0, o = 0; i < bin.length; i++, o += 4) {
    const a = bin.charCodeAt(i);
    // o objeto fica com um véu claro e o resto escurece: dá para ver em qualquer imagem (pele, branco, escuro)
    const k = a / 255;
    img.data[o] = 238 * k; img.data[o + 1] = 184 * k; img.data[o + 2] = 121 * k; img.data[o + 3] = Math.round(140 - 80 * k);
  }
  ctx.putImageData(img, 0, 0);
}

function renderBar() {
  const p = pick;
  if (!p) return;
  const one = p.points.length === 1 && p.sizes && p.sizes.length > 1;
  const btn = (label, title, onclick, opts = {}) => h('button', { class: 'btn sm' + (opts.primary ? ' primary' : ' ghost'), title, disabled: opts.disabled || false, onclick }, ...[opts.icon ? h('span', { html: icon(opts.icon, 13) }) : null, label].filter(Boolean));
  p.bar.replaceChildren(...[
    h('span', { class: 'om-hint', title: 'Clique acrescenta uma parte ao objeto. Alt+clique tira uma parte.' }, p.points.length ? (p.busy ? 'Calculando…' : 'Clique para ajustar') : 'Clique no objeto'),
    one ? btn(`Tamanho ${p.pick + 1}/${p.sizes.length}`, 'Troca entre uma parte, o objeto e o conjunto', () => { p.size = (p.pick + 1) % p.sizes.length; refresh(); }) : null,
    p.points.length ? btn('Voltar', 'Tira o último clique', () => { p.points.pop(); p.size = null; refresh(); }) : null,
    btn('Seguir no clipe', 'Segue este objeto pelo clipe inteiro (Enter)', () => follow(), { primary: true, disabled: !p.points.some(q => q.add) || p.busy || !p.ok }),
    btn('', 'Cancelar (Esc)', () => closePick(), { icon: 'x' })
  ].filter(Boolean));
  p.dots.replaceChildren(...p.points.map(q => h('i', { class: 'om-dot' + (q.add ? '' : ' cut'), style: { left: `${q.x * 100}%`, top: `${q.y * 100}%` } })));
}

async function refresh() {
  const p = pick;
  if (!p) return;
  if (!p.points.some(q => q.add)) { p.ok = false; p.sizes = null; drawMask(null); renderBar(); return; }
  const seq = ++p.seq;
  p.busy = true;
  renderBar();
  try {
    const r = await api(`/projects/${state.projectId}/object-mask/preview`, { json: { clipId: p.clipId, time: p.time, points: p.points, size: p.points.length === 1 ? p.size : null } });
    if (pick !== p || seq !== p.seq) return;
    p.ok = r.area > 0.00002;
    p.sizes = r.sizes || null;
    p.pick = r.pick || 0;
    drawMask(p.ok ? r.mask : null);
    if (!p.ok) toast('Não achei um objeto nesse ponto. Clique bem em cima dele.');
  } catch (err) {
    if (pick !== p || seq !== p.seq) return;
    p.ok = false;
    toast(cleanUiErrorMessage(err), true);
  } finally {
    if (pick === p && seq === p.seq) { p.busy = false; renderBar(); }
  }
}

/** Entra no modo de escolha: o monitor passa a receber os cliques do objeto. */
export async function pickObject(clip) {
  if (!clip?.mediaName) return;
  if (running.has(clip.id)) return toast('Já estou seguindo um objeto neste clipe…');
  await ensureAddon('objects', () => {
    closePick();
    const c = clipById(clip.id);
    if (!c) return;
    // o objeto é escolhido no quadro que está no monitor: o playhead precisa estar sobre o clipe
    const end = c.start + c.duration;
    if (state.playhead < c.start || state.playhead >= end - 1e-3) setPlayhead(Math.min(end - 1e-3, c.start + Math.min(c.duration / 2, 1)));
    const canvas = h('canvas', { class: 'om-mask' }), dots = h('div', { class: 'om-dots' });
    const layer = h('div', { class: 'om-layer' }, canvas, dots);
    const bar = h('div', { class: 'pick-hint om-bar' });
    const p = pick = { clipId: c.id, time: Math.max(0, state.playhead - c.start), points: [], size: null, sizes: null, pick: 0, ok: false, busy: false, seq: 0, layer, canvas, dots, bar, raf: 0 };
    monitorOverlay().append(layer);
    p.end = startPointPick(c.id, bar, pt => {
      if (pick !== p) return;
      p.points.push({ x: Math.round(pt.x * 1e4) / 1e4, y: Math.round(pt.y * 1e4) / 1e4, add: !pt.alt });
      p.size = null;
      refresh();
    });
    p.onKey = ev => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closePick(); }
      else if (ev.key === 'Enter' && p.ok && !p.busy) { ev.preventDefault(); ev.stopPropagation(); follow(); }
    };
    window.addEventListener('keydown', p.onKey, true);
    renderBar();
    place();
    emit('object-mask');
  });
}

async function poll(pid, clipId, body, onProgress) {
  let st = await api(`/projects/${pid}/object-mask`, { json: { clipId, ...body } });
  while (st.state === 'running') {
    onProgress(st);
    await sleep(700);
    st = await api(`/projects/${pid}/object-mask?clipId=${encodeURIComponent(clipId)}`);
  }
  if (st.state === 'failed') throw new Error(st.error?.message || 'Não consegui seguir o objeto.');
  return st;
}

async function run(clipId, body) {
  const pid = state.projectId;
  running.set(clipId, { progress: 0, estimate: 0 });
  emit('object-mask');
  try {
    const st = await poll(pid, clipId, body, s => { running.set(clipId, { progress: s.progress || 0, estimate: s.estimateSeconds || 0 }); emit('object-mask'); });
    if (pid !== state.projectId) return;
    await reloadTimeline(true);
    const r = st.result || {};
    toast(r.applied ? (r.note || 'Máscara pronta: o objeto está separado do resto do clipe') : (r.note || 'Não achei o objeto neste clipe'), !r.applied);
  } catch (err) {
    toast(cleanUiErrorMessage(err), true);
  } finally {
    running.delete(clipId);
    emit('object-mask');
  }
}

/** Segue o objeto escolhido pelo clipe inteiro. */
function follow() {
  const p = pick;
  if (!p || !p.ok) return;
  const body = { time: p.time, points: p.points, size: p.points.length === 1 ? p.pick : null };
  const clipId = p.clipId;
  closePick({ server: false }); // o servidor fecha o modelo da escolha quando o rastreio começa
  return run(clipId, body);
}

/** Refaz a máscara com os mesmos cliques (depois de estender o clipe para fora do trecho analisado). */
export async function retrackObject(clip) {
  const om = clip?.objectMask;
  if (!om?.points?.length) return pickObject(clip);
  if (running.has(clip.id)) return;
  const a = C.sourceTime(clip, 0), b = C.sourceTime(clip, Math.max(0, clip.duration - 1e-3));
  if (om.still || om.at < Math.min(a, b) - 0.02 || om.at > Math.max(a, b) + 0.02) return pickObject(clip);
  await ensureAddon('objects', () => run(clip.id, { time: C.localTimeForSource(clip, om.at), points: om.points, size: om.size ?? null, mode: om.mode }));
}

// trocar de projeto, de seleção para outro clipe ou mexer na timeline encerra a escolha
on('project', () => closePick({ server: false }));
on('selection', () => { if (pick && !state.selection.has(pick.clipId)) closePick(); });
on('timeline', () => { if (pick && !clipById(pick.clipId)) closePick(); });
on('playhead', () => {
  if (!pick) return;
  const c = clipById(pick.clipId);
  // mudou de quadro: os cliques valiam para o outro quadro
  if (c && Math.abs((state.playhead - c.start) - pick.time) > 0.02 && !state.playing) {
    if (state.playhead < c.start || state.playhead >= c.start + c.duration) return closePick();
    pick.time = state.playhead - c.start; pick.points = []; pick.size = null; pick.ok = false;
    api(`/projects/${state.projectId}/object-mask/cancel`, { json: { clipId: pick.clipId } }).catch(() => {});
    drawMask(null); renderBar();
  }
});
