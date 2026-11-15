'use strict';

/**
 * Cenas narrativas progressivas — construtor ORIGINAL sobre o Creative Engine existente.
 *
 * Uma cena é uma pequena história visual: elementos persistentes que entram quando a fala chega
 * neles, se conectam, mudam de estado (ativo → concluído → esmaecido) e terminam numa conclusão,
 * devolvendo a tela ao plano base. Não é outro compositor: build() produz uma composição
 * `creative-composition/1` (modo code) que o Creative Engine renderiza no Chromium isolado e
 * insere na timeline canônica como qualquer outra composição revisada.
 *
 * A geometria inteira (caixas, tamanhos de fonte, linhas, eventos) é calculada aqui em Node e
 * gravada no plano de render. O runtime só desenha esse plano em função de t (determinístico,
 * easing do GSAP). Assim o revisor criativo consegue MEDIR legibilidade, escala, densidade e
 * continuidade sem depender de OCR.
 *
 * Tipos: flow (processo/causa→efeito), comparison (antes/depois), list (itens que se acumulam),
 * timeline (marcos), data (somente números ditos/medidos), statement (tese/conclusão curta),
 * evidence (gravação/imagem REAL do projeto com zoom e callouts), concept (hub com ramos).
 */

const r1 = v => Math.round(v * 10) / 10;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const KINDS = ['flow', 'comparison', 'list', 'timeline', 'data', 'statement', 'evidence', 'concept'];

/* ----------------------------------------------------------------- ícones originais (24×24, traço) */
const ICONS = {
  wave: 'M3 12h2M7 8v8M11 5v14M15 9v6M19 11v2',
  scissors: 'M6 6a2.5 2.5 0 1 0 0 .01M6 18a2.5 2.5 0 1 0 0 .01M8 7.5 20 17M8 16.5 20 7',
  layers: 'M12 3 21 8 12 13 3 8ZM3 12.5l9 5 9-5M3 16.5l9 5 9-5',
  check: 'M4 12.5 9.5 18 20 6.5',
  film: 'M4 5h16v14H4ZM8 5v14M16 5v14M4 9.5h4M4 14.5h4M16 9.5h4M16 14.5h4',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM6 11a6 6 0 0 0 12 0M12 17v4',
  screen: 'M3 5h18v12H3ZM9 21h6M12 17v4',
  chart: 'M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-8',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21a8 8 0 0 1 16 0',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7Z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 7v5l3 2',
  doc: 'M6 3h9l4 4v14H6ZM14 3v5h5M9 13h7M9 17h7',
  spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18',
  target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM12 12h.01',
  text: 'M5 5h14M12 5v14M8 19h8',
  arrow: 'M4 12h15M14 6l6 6-6 6'
};
const ICON_WORDS = [
  [/transcri|fala|palavra|audio|voz|ouvir|escut/, 'wave'], [/cort|pausa|remov|apag|tir/, 'scissors'], [/plane|cena|storyboard|estrutur|roteiro|organiz/, 'layers'],
  [/revis|verific|confer|qualidade|aprov|test/, 'check'], [/export|video|render|film|publica/, 'film'], [/grav|microfone|podcast/, 'mic'],
  [/tela|editor|app|interface|software|programa/, 'screen'], [/dado|numero|metric|grafico|result|percent/, 'chart'], [/pessoa|cliente|usuario|publico|apresentador/, 'user'],
  [/rapid|automat|instant|energia/, 'bolt'], [/ver|olh|atenc|visual|imagem/, 'eye'], [/tempo|hora|minuto|prazo|tarde/, 'clock'], [/texto|legenda|titulo|escrev/, 'text'],
  [/ideia|criativ|motivo|sentido|entend/, 'spark'], [/objetivo|foco|meta|decis/, 'target'], [/documento|relatorio|arquivo/, 'doc']
];
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function iconFor(text) { const t = fold(text); return (ICON_WORDS.find(([re]) => re.test(t)) || [null, 'spark'])[1]; }

/* ----------------------------------------------------------------- texto: medida aproximada e quebra */
// largura média por caractere em em (medido nas fontes embarcadas; o runtime confere com measureText)
const EM = { 'Inter:700': 0.6, 'Inter:400': 0.54, 'EB Garamond:700': 0.5, 'EB Garamond:400': 0.47, 'JetBrains Mono:400': 0.6, 'JetBrains Mono:700': 0.6 };
function textWidth(text, size, font = 'Inter', weight = 700, upper = false) {
  const em = EM[`${font}:${weight}`] || 0.56;
  return [...String(text)].reduce((w, ch) => w + (ch === ' ' ? 0.28 : /[mwMW@]/.test(ch) ? 0.9 : /[iljtfI1.,:;'!|]/.test(ch) ? 0.3 : upper || /[A-Z0-9]/.test(ch) ? em * 1.12 : em), 0) * size;
}
/** Quebra em até maxLines linhas cabendo em maxWidth; reduz a fonte até `min`. */
function fit(text, { size, min, maxWidth, maxLines = 2, font = 'Inter', weight = 700, upper = false }) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  for (let s = size; s >= min - 0.01; s = Math.max(min, s * 0.92)) {
    const lines = []; let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (cur && textWidth(next, s, font, weight, upper) > maxWidth) { lines.push(cur); cur = w; } else cur = next;
    }
    if (cur) lines.push(cur);
    const widest = Math.max(0, ...lines.map(l => textWidth(l, s, font, weight, upper)));
    if (lines.length <= maxLines && widest <= maxWidth) return { lines, size: Math.round(s), width: Math.round(widest), overflow: false };
    if (s === min) return { lines, size: Math.round(min), width: Math.round(widest), overflow: true };
  }
  return { lines: [String(text)], size: Math.round(min), width: Math.round(maxWidth), overflow: true };
}

/* ----------------------------------------------------------------- plano de render */
class Plan {
  constructor(art, duration) { this.art = art; this.duration = duration; this.els = []; this.warnings = []; }
  add(el) { el.events = el.events || []; this.els.push(el); return el; }
  text(id, str, { x, y, w, size, min, weight, font, color, align = 'left', maxLines = 2, upper = false, tracking = 0, role = 'body', lineHeight = 1.12 }) {
    const a = this.art;
    const f = fit(upper ? String(str).toUpperCase() : str, { size, min: min ?? a.type.min, maxWidth: w, maxLines, font: font || a.fonts.body, weight: weight ?? 700, upper });
    if (f.overflow) this.warnings.push({ code: 'TEXT_OVERFLOW', element: id, text: String(str).slice(0, 60) });
    const h = Math.round(f.lines.length * f.size * lineHeight);
    return this.add({ id, type: 'text', role, x: Math.round(x), y: Math.round(y), w: Math.round(w), h, lines: f.lines, fontSize: f.size, weight: weight ?? 700, font: font || a.fonts.body, color, align, tracking, lineHeight, upper });
  }
}
const ev = (t, action, extra = {}) => ({ t: r3(t), action, ...extra });

function heading(plan, scene, box, align = 'center') {
  const a = plan.art, P = a.palette;
  let y = box.y;
  if (scene.eyebrow) { const e = plan.text('eyebrow', scene.eyebrow, { x: box.x, y, w: box.w, size: a.type.label, weight: 700, color: P.accent, align, upper: a.fonts.labelCase === 'upper', tracking: a.fonts.tracking, maxLines: 1, role: 'label' }); e.events.push(ev(0.15, 'in')); y += e.h + Math.round(a.unit * 0.012); }
  if (scene.heading) { const hd = plan.text('heading', scene.heading.text || scene.heading, { x: box.x, y, w: box.w, align, size: a.type.title, weight: a.fonts.displayWeight, font: a.fonts.display, color: P.ink, maxLines: 2, role: 'title' }); hd.events.push(ev(scene.heading.at ?? 0.25, 'in')); y += hd.h; }
  return y;
}
function conclusion(plan, scene, { x, y, w, align = 'center' }) {
  if (!scene.conclusion?.text) return null;
  const a = plan.art;
  const c = plan.text('conclusion', scene.conclusion.text, { x, y, w, size: a.type.body, weight: 700, color: a.palette.ink, align, maxLines: 2, role: 'conclusion' });
  const bar = plan.add({ id: 'conclusion-bar', type: 'rect', x: align === 'center' ? Math.round(x + w / 2 - c.w * 0) : x, y: c.y + c.h + Math.round(a.unit * 0.012), w: 0, h: Math.max(3, Math.round(a.stroke * 1.2)), color: a.palette.accent, role: 'decor' });
  const textW = Math.max(...c.lines.map(l => textWidth(l, c.fontSize, c.font, 700)));
  bar.w = Math.round(Math.min(w, textW) * 0.4); bar.x = Math.round(align === 'center' ? x + (w - bar.w) / 2 : x);
  c.events.push(ev(scene.conclusion.at, 'in')); bar.events.push(ev(scene.conclusion.at + 0.15, 'grow'));
  return c;
}

/* ----------------------------------------------------------------- layouts */
function layoutFlow(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H, vertical } = a;
  const items = scene.items.slice(0, vertical ? 5 : 5), n = items.length;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box) + a.unit * 0.06;
  const bottomReserve = scene.conclusion?.text ? a.type.body * 2.6 + a.unit * 0.06 : 0;
  const nodes = [];
  if (!vertical) {
    const gap = W * 0.04, nodeW = Math.min(W * 0.215, (box.w - (n - 1) * gap) / n);
    const nodeH = Math.min(H - top - a.margin.y - bottomReserve, nodeW * (scene.items.some(i => i.sub) ? 1.12 : 0.92));
    const total = n * nodeW + (n - 1) * gap, x0 = (W - total) / 2, y0 = top + (H - top - a.margin.y - bottomReserve - nodeH) / 2;
    items.forEach((it, i) => nodes.push({ it, x: x0 + i * (nodeW + gap), y: y0, w: nodeW, h: nodeH }));
  } else {
    const gap = H * 0.028, nodeH = Math.min(H * 0.105, (H - top - a.margin.y - bottomReserve - (n - 1) * gap) / n), nodeW = box.w;
    const total = n * nodeH + (n - 1) * gap, y0 = top + (H - top - a.margin.y - bottomReserve - total) / 2;
    items.forEach((it, i) => nodes.push({ it, x: box.x, y: y0 + i * (nodeH + gap), w: nodeW, h: nodeH }));
  }
  nodes.forEach((nd, i) => {
    const { it } = nd, id = `node${i + 1}`;
    const card = plan.add({ id, type: 'card', role: 'item', x: Math.round(nd.x), y: Math.round(nd.y), w: Math.round(nd.w), h: Math.round(nd.h), radius: a.radius, fill: P.surface, border: P.line, accent: P.accent });
    card.events.push(ev(it.at, 'in'));
    const icon = vertical ? { s: nd.h * 0.5, x: nd.x + nd.h * 0.25, y: nd.y + nd.h * 0.25 } : { s: nd.w * 0.34, x: nd.x + nd.w * 0.33, y: nd.y + nd.h * 0.1 };
    plan.add({ id: `${id}-icon`, type: 'icon', role: 'decor', icon: it.icon || iconFor(`${it.label} ${it.sub || ''}`), x: Math.round(icon.x), y: Math.round(icon.y), w: Math.round(icon.s), h: Math.round(icon.s), color: P.accent, ring: P.line, events: [ev(it.at + 0.08, 'in')] });
    const tx = vertical ? nd.x + nd.h * 1.05 : nd.x + nd.w * 0.08, tw = vertical ? nd.w - nd.h * 1.2 : nd.w * 0.84;
    const ty = vertical ? nd.y + nd.h * 0.2 : nd.y + nd.h * 0.1 + nd.w * 0.34 + a.unit * 0.025;
    const lab = plan.text(`${id}-label`, it.label, { x: tx, y: ty, w: tw, size: vertical ? a.type.body : a.type.body, weight: 700, font: a.fonts.display, color: P.ink, align: vertical ? 'left' : 'center', maxLines: 2, role: 'label' });
    lab.events.push(ev(it.at + 0.12, 'in'));
    if (it.sub) { const sb = plan.text(`${id}-sub`, it.sub, { x: tx, y: lab.y + lab.h + a.unit * 0.008, w: tw, size: a.type.label, weight: 400, color: P.muted, align: vertical ? 'left' : 'center', maxLines: 2, role: 'detail' }); sb.events.push(ev(it.at + 0.2, 'in')); }
    // estados: ativo enquanto é o assunto; depois "feito" (continua visível, menos peso)
    const next = items[i + 1]?.at;
    card.events.push(ev(it.at, 'active'));
    if (next !== undefined) card.events.push(ev(next, 'done'));
    if (i > 0) {
      const p = nodes[i - 1], gap = a.unit * 0.012;
      const path = vertical
        ? { x1: p.x + p.h * 0.5, y1: p.y + p.h + gap, x2: nd.x + nd.h * 0.5, y2: nd.y - gap }
        : { x1: p.x + p.w + gap, y1: p.y + p.h / 2, x2: nd.x - gap, y2: nd.y + nd.h / 2 };
      plan.add({ id: `link${i}`, type: 'path', role: 'connector', ...Object.fromEntries(Object.entries(path).map(([k, v]) => [k, Math.round(v)])), color: P.accent, width: a.stroke, arrow: true, events: [ev(it.at - 0.3, 'draw', { dur: 0.35 })] });
    }
  });
  // a composição se recentraliza conforme os nós entram: o grupo visível fica no centro
  const ids = new Set(nodes.map((_, i) => `node${i + 1}`));
  for (const e of plan.els) if ([...ids].some(id => e.id === id || e.id.startsWith(`${id}-`)) || /^link\d/.test(e.id)) e.pan = true;
  plan.pan = nodes.map((nd, i) => {
    const vis = nodes.slice(0, i + 1);
    const center = vertical ? (Math.min(...vis.map(v => v.y)) + Math.max(...vis.map(v => v.y + v.h))) / 2 : (Math.min(...vis.map(v => v.x)) + Math.max(...vis.map(v => v.x + v.w))) / 2;
    const full = vertical ? (nodes[0].y + nodes[n - 1].y + nodes[n - 1].h) / 2 : (nodes[0].x + nodes[n - 1].x + nodes[n - 1].w) / 2;
    return { t: r3(Math.max(0, items[i].at - 0.15)), d: Math.round(full - center), axis: vertical ? 'y' : 'x' };
  });
  if (scene.conclusion?.text) {
    for (let i = 0; i < nodes.length; i++) plan.els.find(e => e.id === `node${i + 1}`).events.push(ev(scene.conclusion.at + i * 0.08, 'pulse'));
    const lastBottom = Math.max(...nodes.map(nd => nd.y + nd.h));
    conclusion(plan, scene, { x: box.x, y: lastBottom + a.unit * 0.055, w: box.w });
  }
}

function layoutComparison(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box) + a.unit * 0.05;
  const bottomReserve = scene.conclusion?.text ? a.type.body * 2.6 + a.unit * 0.05 : 0;
  const gap = a.unit * 0.06;
  const sides = ['before', 'after'].map(k => scene.sides?.[k] || { title: k === 'before' ? 'Antes' : 'Agora', items: [] });
  const pad0 = a.unit * 0.045, rows = Math.max(...sides.map(s => Math.min(3, (s.items || []).length)), 1);
  const avail = H - top - a.margin.y - bottomReserve;
  const want = pad0 * 2 + a.type.label * 1.6 + rows * (a.type.body * 2.25 + pad0 * 0.6);
  const ph = vertical ? Math.min((avail - gap) / 2, want) : Math.min(avail, want);
  const py = top + (vertical ? (avail - (ph * 2 + gap)) / 2 : (avail - ph) / 2);
  const panel = vertical
    ? i => ({ x: box.x, y: py + i * (ph + gap), w: box.w, h: ph })
    : i => ({ x: box.x + i * ((box.w - gap) / 2 + gap), y: py, w: (box.w - gap) / 2, h: ph });
  sides.forEach((s, i) => {
    const pb = panel(i), id = i ? 'after' : 'before';
    const card = plan.add({ id, type: 'card', role: 'item', x: Math.round(pb.x), y: Math.round(pb.y), w: Math.round(pb.w), h: Math.round(pb.h), radius: a.radius, fill: P.surface, border: i ? P.accent : P.line, accent: i ? P.accent : P.muted });
    card.events.push(ev(s.at, 'in'));
    if (i === 0 && sides[1].at !== undefined) card.events.push(ev(sides[1].at + 0.2, 'dim'));
    if (i === 1) card.events.push(ev(s.at, 'active'));
    const pad = pad0;
    const chip = plan.text(`${id}-title`, s.title, { x: pb.x + pad, y: pb.y + pad, w: pb.w - 2 * pad, size: a.type.label, weight: 700, color: i ? P.accent : P.muted, upper: true, tracking: a.fonts.tracking, maxLines: 1, role: 'label' });
    chip.events.push(ev(s.at + 0.1, 'in'));
    let y = chip.y + chip.h + pad * 0.7;
    (s.items || []).slice(0, 3).forEach((it, j) => {
      const mark = plan.add({ id: `${id}-mark${j}`, type: 'icon', role: 'decor', icon: i ? 'check' : 'arrow', x: Math.round(pb.x + pad), y: Math.round(y + a.type.body * 0.1), w: Math.round(a.type.body * 0.9), h: Math.round(a.type.body * 0.9), color: i ? P.accent : P.muted, events: [ev(it.at, 'in')] });
      const tx = plan.text(`${id}-item${j}`, it.label, { x: pb.x + pad + mark.w * 1.5, y, w: pb.w - 2 * pad - mark.w * 1.5, size: a.type.body, weight: i ? 700 : 400, color: P.ink, maxLines: 2, role: 'item' });
      tx.events.push(ev(it.at + 0.06, 'in'));
      y += tx.h + pad * 0.6;
    });
  });
  if (!vertical) plan.add({ id: 'versus', type: 'icon', role: 'decor', icon: 'arrow', x: Math.round(W / 2 - gap * 0.35), y: Math.round(py + ph / 2 - gap * 0.35), w: Math.round(gap * 0.7), h: Math.round(gap * 0.7), color: P.accent, events: [ev(sides[1].at ?? 0, 'in')] });
  conclusion(plan, scene, { x: box.x, y: (vertical ? py + 2 * ph + gap : py + ph) + a.unit * 0.06, w: box.w });
}

function layoutList(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box, 'left') + a.unit * 0.05;
  const items = scene.items.slice(0, 5), rowH = Math.min(a.type.body * 2.3, (H - top - a.margin.y) / items.length);
  items.forEach((it, i) => {
    const y = top + i * rowH, id = `row${i + 1}`;
    const num = plan.text(`${id}-n`, String(i + 1).padStart(2, '0'), { x: box.x, y: y + rowH * 0.15, w: a.type.body * 2, size: a.type.body, weight: 700, font: a.fonts.mono, color: P.accent, maxLines: 1, role: 'decor' });
    const tx = plan.text(id, it.label, { x: box.x + a.type.body * 2.4, y: y + rowH * 0.15, w: box.w * 0.8, size: a.type.body, weight: 700, color: P.ink, maxLines: 1, role: 'item' });
    num.events.push(ev(it.at, 'in')); tx.events.push(ev(it.at + 0.05, 'in'));
    const next = items[i + 1]?.at; if (next !== undefined) { tx.events.push(ev(next, 'soften')); num.events.push(ev(next, 'soften')); }
  });
  conclusion(plan, scene, { x: box.x, y: top + items.length * rowH + a.unit * 0.03, w: box.w, align: 'left' });
}

function layoutTimeline(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box);
  const items = scene.items.slice(0, 5), axisY = Math.round(H * 0.56);
  const first = items[0]?.at ?? 0.3;
  plan.add({ id: 'axis', type: 'path', role: 'connector', x1: box.x, y1: axisY, x2: box.x + box.w, y2: axisY, color: P.line, width: a.stroke, events: [ev(Math.max(0.2, first - 0.4), 'draw', { dur: 0.6 })] });
  const step = box.w / items.length;
  items.forEach((it, i) => {
    const cx = box.x + step * (i + 0.5), up = i % 2 === 0;
    plan.add({ id: `dot${i + 1}`, type: 'dot', role: 'item', x: Math.round(cx - a.unit * 0.014), y: Math.round(axisY - a.unit * 0.014), w: Math.round(a.unit * 0.028), h: Math.round(a.unit * 0.028), color: P.accent, events: [ev(it.at, 'in'), ev(it.at, 'active'), ...(items[i + 1] ? [ev(items[i + 1].at, 'done')] : [])] });
    const t = plan.text(`mark${i + 1}`, it.label, { x: cx - step * 0.45, y: up ? axisY - a.unit * 0.04 - a.type.body * 2.3 : axisY + a.unit * 0.04, w: step * 0.9, size: a.type.body, weight: 700, color: P.ink, align: 'center', maxLines: 2, role: 'item' });
    t.events.push(ev(it.at + 0.08, 'in'));
  });
  conclusion(plan, scene, { x: box.x, y: H * 0.78, w: box.w });
}

function layoutData(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box) + a.unit * 0.05;
  const items = scene.items.slice(0, 3), n = items.length;
  const cellW = vertical ? box.w : box.w / n, cellH = vertical ? (H - top - a.margin.y) / n * 0.8 : (H - top - a.margin.y) * 0.62;
  items.forEach((it, i) => {
    const cx = vertical ? box.x : box.x + i * cellW, cy = vertical ? top + i * (cellH / 0.8) : top + (H - top - a.margin.y - cellH) / 2;
    const ringD = Math.min(cellW * 0.62, cellH * 0.66);
    const ring = it.fraction != null ? plan.add({ id: `ring${i + 1}`, type: 'ring', role: 'item', x: Math.round(cx + (cellW - ringD) / 2), y: Math.round(cy), w: Math.round(ringD), h: Math.round(ringD), color: P.accent, track: P.line, width: Math.round(a.stroke * 3), value: clamp(it.fraction, 0, 1), events: [ev(it.at, 'in'), ev(it.at + 0.1, 'fill', { dur: 1 })] }) : null;
    const vy = ring ? cy + ringD / 2 - a.type.display * 0.62 : cy + cellH * 0.2;
    const val = plan.text(`value${i + 1}`, it.value, { x: cx, y: vy, w: cellW, size: Math.round(a.type.display * (ring ? 1 : 1.4)), weight: 700, font: a.fonts.display, color: ring ? P.ink : P.accent, align: 'center', maxLines: 1, role: 'value' });
    val.count = it.count ?? null; val.events.push(ev(it.at + 0.05, 'in'));
    if (it.count != null) val.events.push(ev(it.at + 0.1, 'count', { dur: 1 }));
    const lab = plan.text(`metric${i + 1}`, it.label, { x: cx + cellW * 0.05, y: (ring ? cy + ringD : vy + val.h) + a.unit * 0.03, w: cellW * 0.9, size: a.type.body, weight: 700, color: P.ink, align: 'center', maxLines: 2, role: 'label' });
    lab.events.push(ev(it.at + 0.2, 'in'));
  });
  if (scene.source) { const s = plan.text('source', scene.source, { x: box.x, y: H - a.margin.y - a.type.label * 1.3, w: box.w, size: a.type.label, weight: 400, color: P.muted, align: 'center', maxLines: 1, role: 'source' }); s.events.push(ev(items[0]?.at ?? 0.3, 'in')); }
  if (scene.conclusion?.text) conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 3.4, w: box.w });
}

function layoutStatement(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  if (scene.eyebrow) heading(plan, { eyebrow: scene.eyebrow }, { ...box, y: H * 0.3 }, 'left');
  const words = String(scene.text || '').split(/\s+/);
  const t = plan.text('statement', scene.text, { x: box.x, y: H * 0.38, w: vertical ? box.w : box.w * 0.82, size: Math.round(a.type.display * 1.05), min: a.type.title, weight: a.fonts.displayWeight, font: a.fonts.display, color: P.ink, maxLines: 3, role: 'title', lineHeight: 1.06 });
  t.emphasis = (scene.emphasis || []).map(fold);
  t.emphasisColor = P.accent;
  t.events.push(ev(scene.at ?? 0.2, 'words', { dur: Math.min(0.9, 0.12 * words.length), stagger: true }));
  if (scene.emphasis?.length) plan.add({ id: 'underline', type: 'rect', role: 'decor', x: box.x, y: Math.round(t.y + t.h + a.unit * 0.02), w: Math.round(Math.min(box.w * 0.3, t.w)), h: Math.max(4, Math.round(a.stroke * 1.6)), color: P.accent, events: [ev((scene.emphasisAt ?? (scene.at ?? 0.2) + 0.6), 'grow')] });
  if (scene.conclusion?.text) conclusion(plan, scene, { x: box.x, y: t.y + t.h + a.unit * 0.09, w: box.w, align: 'left' });
}

function layoutEvidence(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box) + a.unit * 0.035;
  const ar = scene.media.aspect || 16 / 10;
  const reserve = (scene.media.focus || []).some(f => f.label) ? a.type.body * 1.5 + a.unit * 0.03 : 0;
  let fw = vertical ? W - 2 * a.margin.x * 0.6 : Math.min(W * 0.8, (H - top - a.margin.y * 0.7 - reserve) * ar);
  let fh = fw / ar;
  const fx = (W - fw) / 2, fy = top + Math.max(0, (H - top - a.margin.y * 0.7 - reserve - fh) / 2);
  const bar = Math.round(a.unit * 0.03);
  plan.add({ id: 'window', type: 'window', role: 'item', x: Math.round(fx), y: Math.round(fy - bar), w: Math.round(fw), h: Math.round(fh + bar), bar, radius: a.radius, fill: P.surface, border: P.line, events: [ev(0.05, 'in')] });
  plan.add({ id: 'media', type: 'media', role: 'evidence', x: Math.round(fx), y: Math.round(fy), w: Math.round(fw), h: Math.round(fh), radius: Math.round(a.radius * 0.6), asset: scene.media.assetId, focus: (scene.media.focus || []).map(f => ({ at: f.at, until: f.until, rect: f.rect, zoom: f.zoom ?? 1.6 })), events: [ev(0.05, 'in')] });
  (scene.media.focus || []).forEach((f, i) => {
    if (!f.label) return;
    const L = plan.text(`callout${i + 1}`, f.label, { x: fx, y: fy + fh + a.unit * 0.02, w: fw, size: a.type.body, weight: 700, color: P.ink, align: 'center', maxLines: 1, role: 'label' });
    L.events.push(ev(f.at + 0.25, 'in'));
    if (f.until) L.events.push(ev(f.until, 'out'));
  });
  if (scene.media.credit) { const c = plan.text('credit', scene.media.credit, { x: fx, y: fy - bar - a.type.label * 1.6, w: fw, size: a.type.label, weight: 700, color: P.muted, align: 'right', maxLines: 1, upper: true, tracking: a.fonts.tracking, role: 'source' }); c.events.push(ev(0.3, 'in')); }
}

function layoutConcept(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box);
  const cx = W / 2, cy = (top + H - a.margin.y) / 2, R = Math.min(W, H) * 0.28, hub = a.unit * 0.17;
  plan.add({ id: 'hub', type: 'card', role: 'item', x: Math.round(cx - hub), y: Math.round(cy - hub * 0.45), w: Math.round(hub * 2), h: Math.round(hub * 0.9), radius: Math.round(hub * 0.45), fill: P.surface, border: P.accent, accent: P.accent, events: [ev(scene.hub?.at ?? 0.2, 'in'), ev(scene.hub?.at ?? 0.2, 'active')] });
  plan.text('hub-label', scene.hub?.label || '', { x: cx - hub * 0.9, y: cy - a.type.body * 0.6, w: hub * 1.8, size: a.type.body, weight: 700, color: P.ink, align: 'center', maxLines: 1, role: 'title' }).events.push(ev((scene.hub?.at ?? 0.2) + 0.1, 'in'));
  const items = scene.items.slice(0, 6);
  items.forEach((it, i) => {
    const ang = -Math.PI / 2 + (i / items.length) * Math.PI * 2, ex = cx + Math.cos(ang) * R * 1.45, ey = cy + Math.sin(ang) * R;
    plan.add({ id: `branch${i + 1}`, type: 'path', role: 'connector', x1: Math.round(cx + Math.cos(ang) * hub), y1: Math.round(cy + Math.sin(ang) * hub * 0.5), x2: Math.round(ex), y2: Math.round(ey), color: P.line, width: a.stroke, events: [ev(it.at - 0.25, 'draw', { dur: 0.3 })] });
    plan.text(`leaf${i + 1}`, it.label, { x: ex - W * 0.11, y: ey - a.type.body * 0.6, w: W * 0.22, size: a.type.body, weight: 700, color: P.ink, align: 'center', maxLines: 2, role: 'item' }).events.push(ev(it.at, 'in'));
  });
  conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.5, w: box.w });
}

const LAYOUTS = { flow: layoutFlow, comparison: layoutComparison, list: layoutList, timeline: layoutTimeline, data: layoutData, statement: layoutStatement, evidence: layoutEvidence, concept: layoutConcept };

/** Valida, calcula a geometria e devolve { plan, report } — sem renderizar nada. */
function layout(scene, art) {
  if (!KINDS.includes(scene.kind)) fail('UNKNOWN_SCENE_KIND', `Tipo de cena desconhecido: ${scene.kind}`);
  const duration = clamp(Number(scene.duration) || 6, 1.5, 60);
  if (['flow', 'list', 'timeline', 'data', 'concept'].includes(scene.kind) && !scene.items?.length) fail('SCENE_EMPTY', `Cena ${scene.kind} sem itens`);
  if (scene.kind === 'evidence' && !scene.media?.assetId) fail('EVIDENCE_MEDIA_REQUIRED', 'Cena de evidência exige mídia real do projeto');
  const plan = new Plan(art, duration);
  LAYOUTS[scene.kind](plan, scene);
  const exitAt = r3(duration - art.motion.exit);
  // relatório geométrico para o revisor (legibilidade, densidade, ocupação e continuidade)
  const texts = plan.els.filter(e => e.type === 'text');
  const UNIT = new Set(['item', 'value', 'evidence', 'title', 'conclusion']);
  const visibleAt = t => plan.els.filter(e => UNIT.has(e.role) && !(e.type === 'text' && e.role === 'item' && plan.els.some(c => c.type === 'card' && e.x >= c.x && e.x < c.x + c.w && e.y >= c.y && e.y < c.y + c.h)) && e.events.some(x => (x.action === 'in' || x.action === 'draw' || x.action === 'words') && x.t <= t) && !e.events.some(x => x.action === 'out' && x.t <= t)).length;
  const times = [...new Set(plan.els.flatMap(e => e.events.map(x => x.t)))].filter(t => t < exitAt).sort((x, y) => x - y);
  const boxes = plan.els.filter(e => e.role !== 'decor' && e.w > 0);
  const minX = Math.min(...boxes.map(e => e.x)), maxX = Math.max(...boxes.map(e => e.x + e.w)), minY = Math.min(...boxes.map(e => e.y)), maxY = Math.max(...boxes.map(e => e.y + e.h));
  const report = {
    firstMeaningfulAt: Math.min(...plan.els.filter(e => ['item', 'value', 'evidence'].includes(e.role)).flatMap(e => e.events.filter(x => ['in', 'words', 'draw'].includes(x.action)).map(x => x.t))),
    minTextPx: Math.min(...texts.map(e => e.fontSize)), maxTextPx: Math.max(...texts.map(e => e.fontSize)),
    textOverflow: plan.warnings.filter(w => w.code === 'TEXT_OVERFLOW'),
    maxVisible: Math.max(0, ...times.map(visibleAt)),
    occupancy: r3(((maxX - minX) * (maxY - minY)) / (art.width * art.height)),
    outOfFrame: boxes.filter(e => e.x < -2 || e.y < -2 || e.x + e.w > art.width + 2 || e.y + e.h > art.height + 2).map(e => e.id),
    states: times.length, firstRevealAt: times[0] ?? null, lastRevealAt: times[times.length - 1] ?? null, exitAt,
    persistent: plan.els.filter(e => e.role === 'item' && !e.events.some(x => x.action === 'out')).length,
    texts: texts.map(e => ({ id: e.id, role: e.role, text: e.lines.join(' '), px: e.fontSize, lines: e.lines.length }))
  };
  return { plan: { pan: plan.pan || [], width: art.width, height: art.height, duration, exitAt, enter: art.transition.duration, background: art.background, palette: art.palette, glow: art.glow, shadow: art.shadow, fonts: art.fonts, ease: art.motion.ease, easeOut: art.motion.easeOut, enterDur: art.motion.enter, layout: scene.layout || 'full', elements: plan.els }, report };
}

/* ----------------------------------------------------------------- runtime (no iframe isolado) */
// Puro em função de t: cada elemento calcula opacidade/transform a partir dos seus eventos.
const RUNTIME = String.raw`
(() => {
const P = window.__creativeParams.plan, S = document.getElementById('stage'), SVGNS = 'http://www.w3.org/2000/svg';
const power = name => Number((/power(\d)/.exec(name) || [0, 2])[1]) + 1;
const E = P.ease === 'expo.out' ? (x => x === 0 ? 0 : x === 1 ? 1 : 1 - Math.pow(2, -10 * x)) : (x => 1 - Math.pow(1 - x, power(P.ease)));
const EO = x => Math.pow(x, power(P.easeOut));
const cl = (v, a, b) => Math.max(a, Math.min(b, v));
const prog = (t, t0, d) => cl((t - t0) / Math.max(0.001, d), 0, 1);
const hexA = (h, a) => { const n = parseInt(h.slice(1), 16); return 'rgba(' + (n >> 16) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')'; };
const C = P.palette;
const bg = document.getElementById('bg');
const bgs = { 'grid-vignette': 'radial-gradient(ellipse at 50% 42%, ' + C.bg2 + ' 0%, ' + C.bg + ' 72%)', paper: 'radial-gradient(ellipse at 50% 40%, ' + C.surface + ' 0%, ' + C.bg + ' 60%, ' + C.bg2 + ' 100%)', 'glow-vignette': 'radial-gradient(ellipse at 50% 35%, ' + hexA(C.accent, 0.16) + ' 0%, ' + C.bg + ' 62%)', 'soft-gradient': 'linear-gradient(160deg, ' + C.surface + ' 0%, ' + C.bg + ' 55%, ' + C.bg2 + ' 100%)' };
bg.style.background = bgs[P.background] || C.bg;
if (P.background === 'grid-vignette') { const g = document.createElement('div'); g.style.cssText = 'position:absolute;inset:0;opacity:.35;background-image:linear-gradient(' + hexA(C.line, 0.55) + ' 1px,transparent 1px),linear-gradient(90deg,' + hexA(C.line, 0.55) + ' 1px,transparent 1px);background-size:' + Math.round(P.height / 12) + 'px ' + Math.round(P.height / 12) + 'px;mask-image:radial-gradient(ellipse at 50% 45%,#000 20%,transparent 75%);-webkit-mask-image:radial-gradient(ellipse at 50% 45%,#000 20%,transparent 75%)'; bg.appendChild(g); }
const svg = document.createElementNS(SVGNS, 'svg'); svg.setAttribute('width', P.width); svg.setAttribute('height', P.height); svg.style.cssText = 'position:absolute;left:0;top:0;overflow:visible'; S.appendChild(svg);
const defs = document.createElementNS(SVGNS, 'defs'); defs.innerHTML = '<marker id="ah" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="' + C.accent + '"/></marker>'; svg.appendChild(defs);
const icon = (d, color, sw) => '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="' + color + '" stroke-width="' + sw + '" stroke-linecap="round" stroke-linejoin="round"><path d="' + d + '"/></svg>';
const ICONS = window.__creativeParams.icons;
const nodes = P.elements.map(el => {
  const n = { el };
  if (el.type === 'path') {
    const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('d', 'M' + el.x1 + ' ' + el.y1 + 'L' + el.x2 + ' ' + el.y2); p.setAttribute('stroke', el.color); p.setAttribute('stroke-width', el.width); p.setAttribute('fill', 'none'); p.setAttribute('stroke-linecap', 'round');
    if (el.arrow) p.setAttribute('marker-end', 'url(#ah)');
    svg.appendChild(p); n.len = Math.hypot(el.x2 - el.x1, el.y2 - el.y1); p.style.strokeDasharray = n.len; n.dom = p; return n;
  }
  const d = document.createElement('div'); d.style.cssText = 'position:absolute;left:' + el.x + 'px;top:' + el.y + 'px;width:' + el.w + 'px;height:' + el.h + 'px;opacity:0;will-change:transform,opacity';
  if (el.type === 'card') { d.style.background = el.fill; d.style.border = Math.max(2, Math.round(P.height / 540)) + 'px solid ' + el.border; d.style.borderRadius = el.radius + 'px'; d.style.boxShadow = '0 ' + Math.round(el.h * 0.06) + 'px ' + Math.round(el.h * 0.18) + 'px rgba(0,0,0,' + (0.35 * P.shadow) + ')'; }
  if (el.type === 'window') { d.style.background = el.fill; d.style.border = '2px solid ' + el.border; d.style.borderRadius = el.radius + 'px'; d.style.boxShadow = '0 ' + Math.round(el.h * 0.05) + 'px ' + Math.round(el.h * 0.12) + 'px rgba(0,0,0,' + (0.45 * P.shadow) + ')'; d.innerHTML = '<div style="height:' + el.bar + 'px;display:flex;align-items:center;gap:' + Math.round(el.bar * 0.3) + 'px;padding-left:' + Math.round(el.bar * 0.5) + 'px">' + [0, 1, 2].map(() => '<i style="width:' + Math.round(el.bar * 0.3) + 'px;height:' + Math.round(el.bar * 0.3) + 'px;border-radius:50%;background:' + C.line + '"></i>').join('') + '</div>'; }
  if (el.type === 'rect' || el.type === 'dot') { d.style.background = el.color; d.style.borderRadius = el.type === 'dot' ? '50%' : el.h + 'px'; d.style.transformOrigin = '0 50%'; }
  if (el.type === 'icon') { d.innerHTML = el.ring ? '<div style="position:absolute;inset:0;border-radius:50%;background:' + hexA(el.color, 0.12) + ';border:2px solid ' + hexA(el.color, 0.35) + '"></div><div style="position:absolute;inset:22%">' + icon(ICONS[el.icon], el.color, 1.8) + '</div>' : icon(ICONS[el.icon], el.color, 2.2); }
  if (el.type === 'ring') { const r = el.w / 2 - el.width; d.innerHTML = '<svg width="' + el.w + '" height="' + el.h + '"><circle cx="' + el.w / 2 + '" cy="' + el.h / 2 + '" r="' + r + '" stroke="' + el.track + '" stroke-width="' + el.width + '" fill="none"/><circle class="arc" cx="' + el.w / 2 + '" cy="' + el.h / 2 + '" r="' + r + '" stroke="' + el.color + '" stroke-width="' + el.width + '" fill="none" stroke-linecap="round" transform="rotate(-90 ' + el.w / 2 + ' ' + el.h / 2 + ')" stroke-dasharray="' + (2 * Math.PI * r) + '" stroke-dashoffset="' + (2 * Math.PI * r) + '"/></svg>'; n.arc = d.querySelector('.arc'); n.circ = 2 * Math.PI * r; }
  if (el.type === 'media') { const v = document.getElementById('media-' + el.asset) || document.querySelector('video'); d.style.overflow = 'hidden'; d.style.borderRadius = el.radius + 'px'; d.style.background = '#000'; v.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover;transform-origin:0 0'; d.appendChild(v); n.video = v; }
  if (el.type === 'text') {
    d.style.font = el.weight + ' ' + el.fontSize + 'px "' + el.font + '"'; d.style.color = el.color; d.style.lineHeight = el.lineHeight; d.style.textAlign = el.align; d.style.letterSpacing = (el.tracking || 0) + 'em'; d.style.whiteSpace = 'nowrap';
    const emph = el.emphasis || [];
    const fold = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%]/g, '');
    d.innerHTML = el.lines.map(l => '<div>' + l.split(' ').map(w => '<span class="w" style="display:inline-block;' + (emph.includes(fold(w)) ? 'color:' + el.emphasisColor : '') + '">' + w.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</span>').join(' ') + '</div>').join('');
    n.words = [...d.querySelectorAll('.w')];
    // confere a medida real (a geometria do Node é aproximada): reduz se passar da caixa
    const ctx = document.createElement('canvas').getContext('2d'); ctx.font = el.weight + ' ' + el.fontSize + 'px "' + el.font + '"';
    const widest = Math.max(...el.lines.map(l => ctx.measureText(l).width * (1 + (el.tracking || 0) * 0.9)));
    if (widest > el.w * 1.01) d.style.fontSize = Math.floor(el.fontSize * el.w / widest) + 'px';
  }
  S.appendChild(d); n.dom = d; return n;
});
const at = (el, action) => el.events.find(e => e.action === action);
const all = (el, action) => el.events.filter(e => e.action === action);
const panAt = t => { const k = P.pan; if (!k.length) return 0; let d = k[0].d; for (let i = 1; i < k.length; i++) d += (k[i].d - k[i - 1].d) * E(prog(t, k[i].t, 0.7)); return d; };
const panAxis = (P.pan[0] || {}).axis || 'x';
const panSvg = P.elements.some(e => e.type === 'path' && e.pan);
const emphasisSpan = (() => { const st = nodes.find(n => n.el.id === 'statement'); return st && st.words.find(w => w.style.color); })();
const under = nodes.find(n => n.el.id === 'underline');
if (emphasisSpan && under) { const r = emphasisSpan.getBoundingClientRect(), sr = S.getBoundingClientRect(); under.dom.style.left = (r.left - sr.left) + 'px'; under.dom.style.width = r.width + 'px'; under.dom.style.top = (r.bottom - sr.top + P.height * 0.006) + 'px'; }
window.__creativeRender = t => {
  const pd = panAt(t), pan = panAxis === 'x' ? 'translateX(' + pd + 'px) ' : 'translateY(' + pd + 'px) ';
  if (panSvg) svg.style.transform = pan;
  const enter = P.layout === 'full' ? E(prog(t, 0, P.enter)) : 1;
  const exit = EO(prog(t, P.exitAt, P.duration - P.exitAt));
  S.style.opacity = bg.style.opacity = String(enter * (1 - exit));
  S.style.transform = 'scale(' + (1 - 0.025 * exit) + ')';
  for (const n of nodes) {
    const el = n.el, inn = at(el, 'in') || at(el, 'words'), out = at(el, 'out');
    let o = inn ? E(prog(t, inn.t, P.enterDur)) : 1, rise = (1 - o) * P.height * 0.02, sc = 1;
    if (out) o *= 1 - EO(prog(t, out.t, 0.3));
    if (el.type === 'path') { const dr = at(el, 'draw'); const k = dr ? E(prog(t, dr.t, dr.dur || 0.4)) : 1; n.dom.style.strokeDashoffset = n.len * (1 - k); n.dom.style.opacity = k > 0 ? 1 : 0; continue; }
    if (el.type === 'card' || el.type === 'dot') {
      sc = 0.94 + 0.06 * o;
      const act = at(el, 'active'), done = at(el, 'done'), dim = at(el, 'dim');
      const a = act ? prog(t, act.t, 0.3) * (1 - (done ? prog(t, done.t, 0.35) : 0)) : 0;
      let pulse = 0; for (const p of all(el, 'pulse')) { const k = prog(t, p.t, 0.6); pulse = Math.max(pulse, k > 0 && k < 1 ? Math.sin(Math.PI * k) : (k >= 1 ? 0.5 : 0)); }
      const glow = Math.max(a, pulse);
      if (el.type === 'card') { n.dom.style.borderColor = glow > 0.05 ? el.accent : el.border; n.dom.style.boxShadow = '0 ' + Math.round(el.h * 0.06) + 'px ' + Math.round(el.h * 0.18) + 'px rgba(0,0,0,' + (0.35 * P.shadow) + ')' + (P.glow > 0 && glow > 0 ? ', 0 0 ' + Math.round(el.h * 0.25 * glow) + 'px ' + hexA(el.accent, 0.5 * P.glow * glow) : ''); sc *= 1 + 0.03 * a; }
      if (dim) o *= 1 - 0.55 * prog(t, dim.t, 0.4);
      if (done && !dim) o *= 1 - 0.18 * prog(t, done.t, 0.35);
    }
    if (el.type === 'text') {
      const so = at(el, 'soften'); if (so) o *= 1 - 0.5 * prog(t, so.t, 0.35);
      const w = at(el, 'words');
      if (w) { o = 1; rise = 0; n.words.forEach((s, i) => { const k = E(prog(t, w.t + (w.dur || 0.6) * i / Math.max(1, n.words.length), P.enterDur)); s.style.opacity = k; s.style.transform = 'translateY(' + ((1 - k) * P.height * 0.03) + 'px)'; }); }
      if (el.count != null) { const c = at(el, 'count'); const k = c ? E(prog(t, c.t, c.dur || 1)) : 1; n.dom.firstChild.firstChild.textContent = el.lines[0].replace(/\d+/, String(Math.round(el.count * k))); }
    }
    if (el.type === 'rect') { const g = at(el, 'grow'); const k = g ? E(prog(t, g.t, 0.5)) : 1; o = k > 0 ? 1 : 0; n.dom.style.transform = 'scaleX(' + k + ')'; n.dom.style.opacity = o; continue; }
    if (el.type === 'ring') { const f = at(el, 'fill'); const k = f ? E(prog(t, f.t, f.dur || 1)) : 1; n.arc.setAttribute('stroke-dashoffset', n.circ * (1 - el.value * k)); }
    if (el.type === 'media') {
      let z = 1, fx = 0, fy = 0;
      for (const f of el.focus) { const k = E(prog(t, f.at, 0.7)) * (f.until ? 1 - E(prog(t, f.until, 0.6)) : 1); if (k > 0) { const [rx, ry, rw, rh] = f.rect; const zz = 1 + (f.zoom - 1) * k; const cx = rx + rw / 2, cy = ry + rh / 2; z = zz; fx = -(cx * el.w * zz - el.w / 2) * k; fy = -(cy * el.h * zz - el.h / 2) * k; fx = Math.min(0, Math.max(el.w - el.w * zz, fx)); fy = Math.min(0, Math.max(el.h - el.h * zz, fy)); } }
      const drift = 1 + 0.03 * prog(t, 0, P.duration);
      n.video.style.transform = 'translate(' + fx + 'px,' + fy + 'px) scale(' + (z * drift) + ')';
    }
    n.dom.style.opacity = o; n.dom.style.transform = (el.pan ? pan : '') + 'translateY(' + rise + 'px) scale(' + sc + ')';
  }
};
window.__creativeRender(0);
})();`;

/** Gera o HTML (modo code) da composição. Vídeos ficam no markup para o adaptador resolver asset:ID. */
function html(planObj, { media = [] } = {}) {
  const videos = media.map(m => `<video id="media-${m.id}" muted playsinline preload="auto" data-start="0" data-media-start="${r3(m.start || 0)}" src="asset:${m.id}"></video>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>#bg,#stage{position:absolute;left:0;top:0;width:${planObj.width}px;height:${planObj.height}px;transform-origin:50% 50%}#stage{overflow:hidden}</style></head><body><div id="bg"></div><div id="stage"></div><div style="display:none">${videos}</div><script>${RUNTIME}</script></body></html>`;
}

/** Monta { input do creativeEngine.create, report } para uma cena. */
function build(scene, art, { name, rationale } = {}) {
  const { plan, report } = layout(scene, art);
  const media = scene.kind === 'evidence' ? [{ id: scene.media.assetId, mediaName: scene.media.mediaName, start: scene.media.start || 0 }] : [];
  // o vídeo precisa estar no DOM fora do display:none para pintar: o runtime o move para o quadro
  const input = {
    mode: 'code', name: name || `Cena ${scene.kind}`, duration: plan.duration, width: art.width, height: art.height,
    parameters: { plan, icons: ICONS, scene: { kind: scene.kind, id: scene.id || null }, artHash: art.hash },
    assets: media.map(m => ({ id: m.id, mediaName: m.mediaName })),
    html: html(plan, { media }),
    rationale: String(rationale || '').slice(0, 2000)
  };
  return { input, report, plan };
}

module.exports = { narrativeScenes: { build, layout, iconFor, fit, textWidth, KINDS, ICONS } };
