// Gráfico de valor de uma propriedade com keyframes, dentro da timeline (linha de keyframe aberta).
// A curva desenhada é a do motor (C.interpolateKeyframes): o que se vê aqui é o que o quadro usa. Arrastar um ponto
// muda tempo e valor; arrastar uma alça molda o trecho (grava cubic-bezier). Cada gesto vira UMA operação.
import { state, C, h, commit, snapFrame, fps, fmtDecimal } from './store.js';
import { requestRender } from './player.js';

export const GRAPH_H = 136;
const PAD = 14;
const M = () => window.CSMotion;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmt = v => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)).replace('.', ',');

/** Faixa de valores mostrada: o que a curva percorre (com overshoot) e uma folga; curva parada ganha uma faixa mínima. */
export function graphRange(clip, prop) {
  const list = clip.keyframes?.[prop] || [];
  let lo = Infinity, hi = -Infinity;
  if (list.length) {
    const t0 = list[0].t, t1 = list[list.length - 1].t;
    for (let i = 0; i <= 160; i++) { const v = C.interpolateKeyframes(list, t0 + ((t1 - t0) * i) / 160, 0); if (v < lo) lo = v; if (v > hi) hi = v; }
  } else lo = hi = C.prop(clip, prop, 0);
  if (hi - lo < 1e-6) {
    const b = C.keyframeBounds(prop);
    const span = b && Number.isFinite(b[1] - b[0]) ? Math.min((b[1] - b[0]) * 0.05, Math.max(1, Math.abs(hi))) : Math.max(1, Math.abs(hi) * 0.5);
    lo -= span; hi += span;
  }
  const pad = (hi - lo) * 0.2;
  return [lo - pad, hi + pad];
}

/**
 * Linha da timeline com o gráfico da propriedade. `px` converte segundos em pixels do conteúdo da timeline.
 * Os pontos têm a classe .kfd (menu e clique duplo da timeline continuam valendo); o arraste é tratado aqui.
 */
export function graphLane(clip, prop, px, label) {
  const lane = h('div', { class: 'lane kfl kfg', style: { height: `${GRAPH_H}px` }, dataset: { kfclip: clip.id, prop } });
  const x0 = px(clip.start), w = Math.max(1, px(clip.duration)), dur = Math.max(1e-6, clip.duration);
  const bounds = C.keyframeBounds(prop) || [-Infinity, Infinity];
  const [lo, hi] = graphRange(clip, prop);
  const Y = v => PAD + (1 - (v - lo) / (hi - lo)) * (GRAPH_H - 2 * PAD);
  const X = t => x0 + (t / dur) * w;
  const list = () => clip.keyframes?.[prop] || [];

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'kfg-svg');
  svg.style.left = `${x0}px`; svg.style.width = `${w}px`; svg.style.height = `${GRAPH_H}px`;
  const curve = document.createElementNS(ns, 'path'); curve.setAttribute('class', 'kfg-curve');
  const arms = document.createElementNS(ns, 'path'); arms.setAttribute('class', 'kfg-arms');
  svg.append(arms, curve);
  const dots = h('div', { class: 'kfg-dots' });
  const tip = h('div', { class: 'kfg-tip', hidden: true });
  lane.append(
    h('div', { class: 'kf-span', style: { left: `${x0}px`, width: `${w}px` } }),
    h('span', { class: 'kfg-scale top', style: { left: `${x0 + 4}px` } }, fmt(hi)),
    h('span', { class: 'kfg-scale bottom', style: { left: `${x0 + 4}px` } }, fmt(lo)),
    svg, dots, tip);

  /** Alças do trecho i (entre o keyframe i e o i+1), em segundos e valor; null quando a curva não é cúbica. */
  const handlesOf = i => {
    const l = list(), a = l[i], b = l[i + 1];
    if (!a || !b || Math.abs(b.v - a.v) < 1e-9 || b.t - a.t < 1e-6) return null;
    const bz = M()?.bezierOf?.(a.e);
    if (!bz) return null;
    return [{ t: a.t + bz[0] * (b.t - a.t), v: a.v + bz[1] * (b.v - a.v) }, { t: a.t + bz[2] * (b.t - a.t), v: a.v + bz[3] * (b.v - a.v) }];
  };

  let drag = null;
  function draw() {
    const l = list();
    // curva: uma amostra a cada 2 px, com a mesma interpolação do quadro
    const still = C.prop(clip, prop, 0);
    let d = '';
    for (let x = 0; x <= w; x += 2) d += `${x ? 'L' : 'M'}${x.toFixed(1)} ${Y(l.length ? C.interpolateKeyframes(l, (x / w) * dur, still) : still).toFixed(1)}`;
    curve.setAttribute('d', d);
    let armsD = '';
    const nodes = [];
    l.forEach((k, i) => {
      const hs = handlesOf(i);
      if (hs) {
        const b = l[i + 1];
        armsD += `M${(X(k.t) - x0).toFixed(1)} ${Y(k.v).toFixed(1)}L${(X(hs[0].t) - x0).toFixed(1)} ${Y(hs[0].v).toFixed(1)}M${(X(b.t) - x0).toFixed(1)} ${Y(b.v).toFixed(1)}L${(X(hs[1].t) - x0).toFixed(1)} ${Y(hs[1].v).toFixed(1)}`;
        hs.forEach((hd, which) => nodes.push(h('div', { class: 'kfg-h', title: 'Arraste para moldar a curva deste trecho', style: { left: `${X(hd.t)}px`, top: `${Y(hd.v)}px` }, onpointerdown: ev => start(ev, { kind: 'handle', i, which }) })));
      }
    });
    l.forEach((k, i) => nodes.push(h('div', { class: `kfd kfg-pt${drag?.kind === 'point' && drag.i === i ? ' on' : ''}`, dataset: { index: i }, title: `${label}: ${fmt(k.v)} em ${fmtDecimal(k.t, 2)} s (${k.e || 'linear'}) · arraste; Shift trava o tempo`, style: { left: `${X(k.t)}px`, top: `${Y(k.v)}px` }, onpointerdown: ev => start(ev, { kind: 'point', i }) })));
    arms.setAttribute('d', armsD);
    dots.replaceChildren(...nodes);
  }

  function start(ev, what) {
    if (ev.button !== 0) return; // botão direito: menu da timeline
    ev.preventDefault(); ev.stopPropagation();
    const l = list();
    drag = { ...what, before: l.map(k => ({ ...k })), moved: false, x: ev.clientX, y: ev.clientY, id: ev.pointerId };
    state.busy = true;
    lane.setPointerCapture(ev.pointerId);
    draw();
  }
  lane.addEventListener('pointermove', ev => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < 3) return;
    drag.moved = true;
    const r = lane.getBoundingClientRect();
    const tRaw = clamp(((ev.clientX - r.left - x0) / w) * dur, 0, dur);
    const vRaw = lo + (1 - (ev.clientY - r.top - PAD) / (GRAPH_H - 2 * PAD)) * (hi - lo);
    const l = drag.before.map(k => ({ ...k }));
    if (drag.kind === 'point') {
      const k = l[drag.i], gap = 1 / fps();
      // fica entre os vizinhos (a ordem não muda) e no quadro; Shift mexe só no valor
      let t = ev.shiftKey ? k.t : snapFrame(clip.start + tRaw) - clip.start;
      t = clamp(t, drag.i > 0 ? l[drag.i - 1].t + gap : 0, drag.i < l.length - 1 ? l[drag.i + 1].t - gap : dur);
      k.t = r3(t); k.v = r3(clamp(vRaw, bounds[0], bounds[1]));
      tip.textContent = `${fmt(k.v)} · ${fmtDecimal(k.t, 2)} s`;
    } else {
      const a = l[drag.i], b = l[drag.i + 1];
      const bz = M().bezierOf(a.e) || [0.333, 0.333, 0.667, 0.667];
      const x = clamp((tRaw - a.t) / (b.t - a.t), 0, 1), y = clamp((vRaw - a.v) / (b.v - a.v), -1, 2);
      if (drag.which === 0) { bz[0] = x; bz[1] = y; } else { bz[2] = x; bz[3] = y; }
      a.e = M().bezierString(bz[0], bz[1], bz[2], bz[3]);
      tip.textContent = a.e.replace('cubic-bezier', 'curva');
    }
    tip.hidden = false;
    tip.style.left = `${clamp(ev.clientX - r.left + 12, 0, r.width - 150)}px`;
    tip.style.top = `${clamp(ev.clientY - r.top - 24, 0, GRAPH_H - 18)}px`;
    drag.now = l;
    clip.keyframes = { ...(clip.keyframes || {}), [prop]: l };
    requestRender();
    draw();
  });
  const finish = ev => {
    if (!drag) return;
    const d = drag;
    drag = null;
    tip.hidden = true;
    try { lane.releasePointerCapture(d.id); } catch { /* já solto */ }
    state.busy = false;
    if (!d.moved || !d.now) return draw();
    if (ev.type === 'pointercancel') { clip.keyframes = { ...(clip.keyframes || {}), [prop]: d.before }; requestRender(); return draw(); }
    const k = d.now[d.i];
    commit(d.kind === 'point'
      ? { type: 'moveKeyframe', clipId: clip.id, property: prop, index: d.i, newT: k.t, value: k.v }
      : { type: 'moveKeyframe', clipId: clip.id, property: prop, index: d.i, easing: k.e },
    d.kind === 'point' ? 'Mover keyframe' : 'Curva do keyframe');
  };
  lane.addEventListener('pointerup', finish);
  lane.addEventListener('pointercancel', finish);

  draw();
  return lane;
}
