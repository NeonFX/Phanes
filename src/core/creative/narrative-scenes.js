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
 * A geometria inteira (caixas, tamanhos de fonte, linhas, eventos, câmera) é calculada aqui em Node
 * e gravada no plano de render. O runtime só desenha esse plano em função de t (determinístico).
 * Assim o revisor criativo consegue MEDIR legibilidade, escala, densidade e continuidade sem OCR.
 *
 * Linguagem visual (cinematic/2): a cena é um ESPAÇO, não um slide. Há um mundo (#world) maior que
 * o quadro, percorrido por uma câmera com inércia (keys de câmera por beat da fala); um HUD fixo
 * (título, conclusão); luz (bloom nos textos e linhas, poças de luz que respiram), profundidade
 * (foco seletivo: o que já passou desfoca e recua; o que entra vem do desfoque), textura (grão
 * animado, partículas/bokeh em camadas de profundidade, piso em perspectiva) e tipografia pesada
 * (Inter 800/900) em escala de cinema. Tudo vem dos tokens `look` da direção de arte do projeto.
 *
 * Tipos: flow (processo/causa→efeito), comparison (antes/depois), list (itens que se acumulam),
 * timeline (marcos), data (somente números ditos/medidos), statement (tese/conclusão curta),
 * evidence (gravação/imagem REAL do projeto com zoom e callouts), concept (hub com ramos).
 */

const r1 = v => Math.round(v * 10) / 10;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const KINDS = ['flow', 'comparison', 'list', 'timeline', 'data', 'statement', 'evidence', 'concept', 'roadmap'];
const LOOK_VERSION = 'cinematic/2';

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
  arrow: 'M4 12h15M14 6l6 6-6 6',
  building: 'M4 21V7l6-3v17M10 21V9l10 3v9M3 21h18M7 9v.01M7 13v.01M7 17v.01M14 14v.01M17 14v.01M14 17v.01M17 17v.01',
  home: 'M3 11 12 4l9 7M5 10v11h14V10M10 21v-6h4v6',
  moon: 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  bulb: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3Z',
  road: 'M8 3 4 21M16 3l4 18M12 4v3M12 10v3M12 16v4',
  bus: 'M5 4h14v13H5ZM5 11h14M8 20v-3M16 20v-3M8 14h.01M16 14h.01',
  shop: 'M4 9h16l-1-5H5ZM5 9v11h14V9M9 20v-6h6v6',
  heart: 'M12 20s-7-4.4-9-9a5 5 0 0 1 9-3 5 5 0 0 1 9 3c-2 4.6-9 9-9 9Z',
  bread: 'M5 11a4 4 0 0 1 3-7h8a4 4 0 0 1 3 7v8H5ZM9 9v2M12 9v2M15 9v2',
  star: 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9Z',
  bed: 'M3 18V7M3 13h18v5M21 18v-3a4 4 0 0 0-4-4h-6v2M7 11a2 2 0 1 0 0-.01'
};
const ICON_WORDS = [
  [/transcri|fala|palavra|audio|voz|ouvir|escut|som|barulho/, 'wave'], [/cort|pausa|remov|apag|tir/, 'scissors'], [/plane|cena|storyboard|estrutur|roteiro|organiz/, 'layers'],
  [/revis|verific|confer|qualidade|aprov|test/, 'check'], [/export|video|render|film|publica/, 'film'], [/grav|microfone|podcast/, 'mic'],
  [/tela|editor|app|interface|software|programa/, 'screen'], [/dado|numero|metric|grafico|result|percent/, 'chart'], [/pessoa|cliente|usuario|publico|apresentador|gente|trabalh/, 'user'],
  [/escritorio|predio|empresa|torre|centro/, 'building'], [/casa|lar|janela|famil/, 'home'], [/noite|madrugada|lua|escur/, 'moon'], [/sol|dia|manha|amanhec/, 'sun'],
  [/luz|acend|lampada|ilumin|neon|brilh/, 'bulb'], [/rua|avenida|estrada|caminho|transito|calcada/, 'road'], [/onibus|metro|transporte|motorista/, 'bus'],
  [/loja|comercio|bar|restaurante|mercado|feira/, 'shop'], [/saude|hospital|cuidad|seguran/, 'heart'], [/pao|padar|padeir|comida/, 'bread'], [/estrela|ceu/, 'star'], [/sono|dorm|descans/, 'bed'],
  [/rapid|automat|instant|energia/, 'bolt'], [/ver|olh|atenc|visual|imagem/, 'eye'], [/tempo|hora|minuto|prazo|tarde/, 'clock'], [/texto|legenda|titulo|escrev/, 'text'],
  [/ideia|criativ|motivo|sentido|entend/, 'spark'], [/objetivo|foco|meta|decis/, 'target'], [/documento|relatorio|arquivo/, 'doc']
];
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function iconFor(text) { const t = fold(text); return (ICON_WORDS.find(([re]) => re.test(t)) || [null, 'spark'])[1]; }

/* ----------------------------------------------------------------- texto: medida aproximada e quebra */
// largura média por caractere em em (medido nas fontes embarcadas; o runtime confere com measureText)
const EM = { 'Inter:700': 0.6, 'Inter:800': 0.63, 'Inter:900': 0.66, 'Inter:400': 0.54, 'EB Garamond:700': 0.5, 'EB Garamond:400': 0.47, 'JetBrains Mono:400': 0.6, 'JetBrains Mono:700': 0.6 };
function textWidth(text, size, font = 'Inter', weight = 700, upper = false, tracking = 0) {
  const em = EM[`${font}:${weight}`] || 0.56, chars = [...String(text)];
  return (chars.reduce((w, ch) => w + (ch === ' ' ? 0.28 : /[mwMW@]/.test(ch) ? 0.9 : /[iljtfI1.,:;'!|]/.test(ch) ? 0.3 : upper || /[A-Z0-9]/.test(ch) ? em * 1.12 : em), 0) + tracking * chars.length) * size;
}
/** Quebra em até maxLines linhas cabendo em maxWidth; reduz a fonte até `min`. */
function fit(text, { size, min, maxWidth, maxLines = 2, font = 'Inter', weight = 700, upper = false, tracking = 0 }) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  for (let s = size; s >= min - 0.01; s = Math.max(min, s * 0.92)) {
    const lines = []; let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (cur && textWidth(next, s, font, weight, upper, tracking) > maxWidth) { lines.push(cur); cur = w; } else cur = next;
    }
    if (cur) lines.push(cur);
    const widest = Math.max(0, ...lines.map(l => textWidth(l, s, font, weight, upper, tracking)));
    if (lines.length <= maxLines && widest <= maxWidth) return { lines, size: Math.round(s), width: Math.round(widest), overflow: false };
    if (s === min) return { lines, size: Math.round(min), width: Math.round(widest), overflow: true };
  }
  return { lines: [String(text)], size: Math.round(min), width: Math.round(maxWidth), overflow: true };
}

/* ----------------------------------------------------------------- look (tokens visuais) */
// Valores padrão por família de fundo; a direção de arte pode sobrescrever (art.look).
function lookOf(art) {
  const dark = !['paper', 'soft-gradient'].includes(art.background);
  const base = dark
    ? { grammar: 'kinetic', bloom: 0.8, grain: 0.07, particles: 'dust', particleCount: 70, floor: false, lights: 2, vignette: 0.75, tilt: 2.2, dolly: 0.06, enterBlur: 16, depthBlur: 6, heavy: 900, strong: 800, labelTracking: 0.14, camSpeed: 0.95 }
    : { grammar: 'elegant', bloom: 0, grain: 0.05, particles: 'none', particleCount: 0, floor: false, lights: 1, vignette: 0.25, tilt: 1.2, dolly: 0.04, enterBlur: 10, depthBlur: 4, heavy: 800, strong: 700, labelTracking: 0.12, camSpeed: 1.2 };
  return { ...base, ...(art.look || {}), dark };
}

/* ----------------------------------------------------------------- plano de render */
class Plan {
  constructor(art, duration) { this.art = art; this.look = lookOf(art); this.duration = duration; this.els = []; this.warnings = []; this.cam = []; }
  add(el) { el.events = el.events || []; this.els.push(el); return el; }
  text(id, str, { x, y, w, size, min, weight, font, color, align = 'left', maxLines = 2, upper = false, tracking = 0, role = 'body', lineHeight = 1.12, hud = false, glow = null }) {
    const a = this.art;
    const f = fit(upper ? String(str).toUpperCase() : str, { size, min: min ?? a.type.min, maxWidth: w, maxLines, font: font || a.fonts.body, weight: weight ?? 700, upper, tracking });
    if (f.overflow) this.warnings.push({ code: 'TEXT_OVERFLOW', element: id, text: String(str).slice(0, 60) });
    const h = Math.round(f.lines.length * f.size * lineHeight);
    return this.add({ id, type: 'text', role, x: Math.round(x), y: Math.round(y), w: Math.round(w), h, lines: f.lines, fontSize: f.size, weight: weight ?? 700, font: font || a.fonts.body, color, align, tracking, lineHeight, upper, hud, glow });
  }
  /** câmera: o ponto (x, y) do mundo fica no centro do quadro com zoom z a partir de t */
  camAt(t, x, y, z = 1) { this.cam.push({ t: r3(Math.max(0, t)), x: Math.round(x), y: Math.round(y), z: r3(z) }); }
}
const ev = (t, action, extra = {}) => ({ t: r3(t), action, ...extra });

/**
 * Título. Com tempo antes do primeiro item (≥ 0,9 s), o título é um BEAT próprio: grande, no centro,
 * sai quando o conteúdo chega (título e conteúdo não disputam o quadro). Sem tempo, vira HUD pequeno
 * no topo e a câmera desloca o conteúdo para baixo (plan.hudBottom). O sobretítulo fica como contexto.
 */
function heading(plan, scene, box, align = 'left', { beatUntil = null } = {}) {
  const a = plan.art, P = a.palette, L = plan.look;
  const hAt = typeof scene.heading === 'object' && Number.isFinite(scene.heading?.at) ? scene.heading.at : 0.22; // (string.at é método: não usar scene.heading.at direto)
  if (scene.heading && beatUntil != null && beatUntil - hAt >= 0.9) {
    const W = a.width, H = a.height;
    if (scene.eyebrow) {
      const e = plan.text('eyebrow', scene.eyebrow, { x: box.x + a.unit * 0.05, y: box.y, w: box.w * 0.7, size: Math.round(a.type.label * 0.95), weight: L.strong, color: P.accent, upper: true, tracking: L.labelTracking, maxLines: 1, role: 'label', hud: true, glow: 'accent' });
      e.events.push(ev(0.12, 'in'));
      plan.add({ id: 'eyebrow-rule', type: 'rect', role: 'decor', hud: true, x: box.x, y: Math.round(box.y + e.h / 2 - 2), w: Math.round(a.unit * 0.035), h: 3, color: P.accent, events: [ev(0.05, 'grow')] });
    }
    const hd = plan.text('heading', scene.heading.text || scene.heading, { x: W * 0.1, y: 0, w: W * 0.8, align: 'center', size: Math.round(a.type.display * 0.95), min: a.type.title, weight: L.heavy, font: a.fonts.display, color: P.ink, maxLines: 2, role: 'title', hud: true, glow: 'soft', lineHeight: 1.04 });
    hd.y = Math.round(H * 0.5 - hd.h / 2);
    hd.events.push(ev(hAt, 'in'), ev(beatUntil - 0.3, 'out'));
    return box.y + a.unit * 0.05;
  }
  let y = box.y;
  if (scene.eyebrow) {
    const e = plan.text('eyebrow', scene.eyebrow, { x: box.x + (align === 'left' ? a.unit * 0.05 : 0), y, w: box.w * 0.7, size: Math.round(a.type.label * 0.95), weight: L.strong, color: P.accent, align, upper: true, tracking: L.labelTracking, maxLines: 1, role: 'label', hud: true, glow: 'accent' });
    e.events.push(ev(0.12, 'in'));
    if (align === 'left') plan.add({ id: 'eyebrow-rule', type: 'rect', role: 'decor', hud: true, x: box.x, y: Math.round(y + e.h / 2 - 2), w: Math.round(a.unit * 0.035), h: 3, color: P.accent, events: [ev(0.05, 'grow')] });
    y += e.h + Math.round(a.unit * 0.014);
  }
  if (scene.heading) {
    const hd = plan.text('heading', scene.heading.text || scene.heading, { x: box.x, y, w: box.w * (align === 'left' ? 0.72 : 1), align, size: Math.round(a.type.title * 0.92), weight: L.heavy, font: a.fonts.display, color: P.ink, maxLines: 2, role: 'title', hud: true, glow: 'soft', lineHeight: 1.04 });
    hd.events.push(ev(hAt, 'in')); y += hd.h;
  }
  plan.hudBottom = y;
  return y;
}
const firstAt = scene => Math.min(...[...(scene.items || []), ...Object.values(scene.sides || {})].map(i => i?.at).filter(Number.isFinite), Infinity);
/** Conclusão: faixa inferior do HUD, peso alto, com brilho de acento crescendo embaixo. */
function conclusion(plan, scene, { x, y, w, align = 'center', size }) {
  if (!scene.conclusion?.text) return null;
  const a = plan.art, L = plan.look;
  if (scene.conclusion.tone === 'credit') {
    // crédito/assinatura: discreto, uma linha, sem barra de ênfase (não compete com o título)
    const cr = plan.text('conclusion', scene.conclusion.text, { x, y: y + Math.round(a.unit * 0.04), w, size: a.type.label, weight: 500, color: a.palette.ink, align, maxLines: 1, role: 'label', hud: true, tracking: 0.04, lineHeight: 1.1 });
    cr.events.push(ev(scene.conclusion.at, 'in'));
    return cr;
  }
  const c = plan.text('conclusion', scene.conclusion.text, { x, y, w, size: size || Math.round(a.type.body * 1.18), weight: L.heavy, color: a.palette.ink, align, maxLines: 2, role: 'conclusion', hud: true, glow: 'soft', lineHeight: 1.08 });
  const textW = Math.max(...c.lines.map(l => textWidth(l, c.fontSize, c.font, c.weight)));
  const bw = Math.round(Math.min(w, textW) * 0.5);
  plan.add({ id: 'conclusion-bar', type: 'rect', role: 'decor', hud: true, x: Math.round(align === 'center' ? x + (w - bw) / 2 : x), y: c.y + c.h + Math.round(a.unit * 0.014), w: bw, h: Math.max(4, Math.round(a.stroke * 1.4)), color: a.palette.accent, glow: true, events: [ev(scene.conclusion.at + 0.15, 'grow')] });
  c.events.push(ev(scene.conclusion.at, 'in'));
  return c;
}
const groupFit = (plan, boxes, pad = 0.08) => {
  const a = plan.art, minX = Math.min(...boxes.map(b => b.x)), maxX = Math.max(...boxes.map(b => b.x + b.w)), minY = Math.min(...boxes.map(b => b.y)), maxY = Math.max(...boxes.map(b => b.y + b.h));
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w: maxX - minX, h: maxY - minY, z: Math.min((a.width * (1 - 2 * pad)) / (maxX - minX), (a.height * (1 - 2 * pad - 0.12)) / (maxY - minY)) };
};
/** câmera que favorece `box` mas mantém o grupo inteiro no quadro (zoom ≤ o que cabe) */
const leanCam = (plan, boxes, box, t, { lean = 0.35, push = 1.06, maxZ = 1.25 } = {}) => {
  const g = groupFit(plan, boxes), a = plan.art, z = Math.min(maxZ, g.z * push);
  const halfW = a.width / 2 / z, halfH = a.height / 2 / z;
  let x = g.cx + (box.x + box.w / 2 - g.cx) * lean, y = g.cy + (box.y + box.h / 2 - g.cy) * lean;
  const minX = Math.min(...boxes.map(b => b.x)), maxX = Math.max(...boxes.map(b => b.x + b.w));
  x = Math.max(maxX - halfW * 0.96, Math.min(minX + halfW * 0.96, x));
  plan.camAt(t, x, y, z);
};
const fullCam = (plan, boxes, t, { pad = 0.12, maxZ = 1.05 } = {}) => {
  const a = plan.art, minX = Math.min(...boxes.map(b => b.x)), maxX = Math.max(...boxes.map(b => b.x + b.w)), minY = Math.min(...boxes.map(b => b.y)), maxY = Math.max(...boxes.map(b => b.y + b.h));
  const z = Math.min(maxZ, (a.width * (1 - 2 * pad)) / (maxX - minX), (a.height * (1 - 2 * pad - 0.12)) / (maxY - minY));
  plan.camAt(t, (minX + maxX) / 2, (minY + maxY) / 2, z);
};

/* ----------------------------------------------------------------- layouts */
function layoutFlow(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H, vertical } = a;
  const items = scene.items.slice(0, 5), n = items.length;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: scene.kind === 'concept' ? (scene.hub?.at ?? firstAt(scene)) : firstAt(scene) });
  const nodes = [];
  if (!vertical) {
    const nodeW = Math.round(W * (n <= 3 ? 0.25 : 0.24)), gap = Math.round(W * 0.075), nodeH = Math.round(nodeW * (items.some(i => i.sub) ? 1.08 : 0.94));
    const total = n * nodeW + (n - 1) * gap, x0 = (W - total) / 2, y0 = Math.round(H * 0.6 - nodeH / 2);
    items.forEach((it, i) => nodes.push({ it, x: x0 + i * (nodeW + gap), y: y0, w: nodeW, h: nodeH }));
  } else {
    const nodeH = Math.round(H * 0.15), gap = Math.round(H * 0.05), nodeW = box.w;
    const total = n * nodeH + (n - 1) * gap, y0 = H * 0.58 - total / 2;
    items.forEach((it, i) => nodes.push({ it, x: box.x, y: y0 + i * (nodeH + gap), w: nodeW, h: nodeH }));
  }
  nodes.forEach((nd, i) => {
    const { it } = nd, id = `node${i + 1}`;
    const card = plan.add({ id, type: 'card', role: 'item', x: Math.round(nd.x), y: Math.round(nd.y), w: Math.round(nd.w), h: Math.round(nd.h), radius: a.radius * 1.4, fill: P.surface, border: P.line, accent: P.accent, accent2: P.accent2, index: String(i + 1).padStart(2, '0') });
    card.events.push(ev(it.at, 'in'));
    const s = vertical ? nd.h * 0.56 : nd.w * 0.3;
    const icon = vertical ? { x: nd.x + nd.h * 0.22, y: nd.y + nd.h * 0.22 } : { x: nd.x + (nd.w - s) / 2, y: nd.y + nd.h * 0.12 };
    plan.add({ id: `${id}-icon`, type: 'icon', role: 'decor', icon: it.icon || iconFor(`${it.label} ${it.sub || ''}`), x: Math.round(icon.x), y: Math.round(icon.y), w: Math.round(s), h: Math.round(s), color: P.accent, ring: P.line, events: [ev(it.at + 0.1, 'in')] });
    const tx = vertical ? nd.x + nd.h * 1.05 : nd.x + nd.w * 0.08, tw = vertical ? nd.w - nd.h * 1.25 : nd.w * 0.84;
    const ty = vertical ? nd.y + nd.h * 0.18 : icon.y + s + nd.h * 0.08;
    const lab = plan.text(`${id}-label`, it.label, { x: tx, y: ty, w: tw, size: Math.round(a.type.body * 1.12), weight: L.heavy, font: a.fonts.display, color: P.ink, align: vertical ? 'left' : 'center', maxLines: 2, upper: true, tracking: 0.02, role: 'label', lineHeight: 1.02 });
    lab.events.push(ev(it.at + 0.16, 'in'));
    if (it.sub) { const sb = plan.text(`${id}-sub`, it.sub, { x: tx, y: lab.y + lab.h + a.unit * 0.012, w: tw, size: Math.round(a.type.label * 1.05), weight: 400, color: P.muted, align: vertical ? 'left' : 'center', maxLines: 2, role: 'detail' }); sb.events.push(ev(it.at + 0.26, 'in')); }
    const next = items[i + 1]?.at;
    card.events.push(ev(it.at, 'active'));
    if (next !== undefined) card.events.push(ev(next, 'done'));
    if (i > 0) {
      const p = nodes[i - 1], g = a.unit * 0.018;
      const path = vertical ? { x1: p.x + p.h * 0.5, y1: p.y + p.h + g, x2: nd.x + nd.h * 0.5, y2: nd.y - g } : { x1: p.x + p.w + g, y1: p.y + p.h * 0.5, x2: nd.x - g, y2: nd.y + nd.h * 0.5 };
      plan.add({ id: `link${i}`, type: 'path', role: 'connector', ...Object.fromEntries(Object.entries(path).map(([k, v]) => [k, Math.round(v)])), curve: 'arc', color: P.accent, width: Math.round(a.stroke * 1.3), arrow: true, comet: true, events: [ev(it.at - 0.45, 'draw', { dur: 0.45 })] });
    }
  });
  // câmera: aproxima no primeiro nó, acompanha cada etapa, abre o plano na conclusão
  const c = nd => [nd.x + nd.w / 2, nd.y + nd.h / 2];
  const zIn = vertical ? 1.08 : (n <= 3 ? 1.22 : 1.3);
  if (n <= 3 && !vertical) { plan.camAt(0, ...c(nodes[0]), 1.3); nodes.forEach((nd, i) => leanCam(plan, nodes, nd, items[i].at - 0.35, { lean: 0.45 })); }
  else { plan.camAt(0, ...c(nodes[0]), zIn * 1.06); nodes.forEach((nd, i) => { const [x, y] = c(nd); const prev = i ? c(nodes[i - 1]) : [x, y]; plan.camAt(items[i].at - 0.35, (x + prev[0]) / 2 * 0.35 + x * 0.65, y, zIn); }); }
  const endT = scene.conclusion?.text ? scene.conclusion.at - 0.5 : (items[n - 1].at + 1.2);
  fullCam(plan, nodes, endT, { pad: 0.08 });
  if (scene.conclusion?.text) {
    for (let i = 0; i < nodes.length; i++) plan.els.find(e => e.id === `node${i + 1}`).events.push(ev(scene.conclusion.at + i * 0.1, 'pulse'));
    conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.6, w: box.w });
  }
}

function layoutComparison(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: scene.kind === 'concept' ? (scene.hub?.at ?? firstAt(scene)) : firstAt(scene) });
  const gap = Math.round(a.unit * 0.12);
  const sides = ['before', 'after'].map(k => scene.sides?.[k] || { title: k === 'before' ? 'Antes' : 'Agora', items: [] });
  const pw = vertical ? box.w : Math.round(W * 0.38), ph = vertical ? Math.round(H * 0.3) : Math.round(H * 0.52);
  const total = vertical ? 2 * ph + gap : 2 * pw + gap;
  const panel = vertical ? i => ({ x: box.x, y: H * 0.58 - total / 2 + i * (ph + gap), w: pw, h: ph }) : i => ({ x: (W - total) / 2 + i * (pw + gap), y: Math.round(H * 0.6 - ph / 2), w: pw, h: ph });
  const pbs = [];
  sides.forEach((s, i) => {
    const pb = panel(i), id = i ? 'after' : 'before'; pbs.push(pb);
    const card = plan.add({ id, type: 'card', role: 'item', x: Math.round(pb.x), y: Math.round(pb.y), w: Math.round(pb.w), h: Math.round(pb.h), radius: a.radius * 1.4, fill: P.surface, border: i ? P.accent : P.line, accent: i ? P.accent : P.muted, accent2: P.accent2 });
    card.events.push(ev(s.at, 'in'));
    if (i === 0 && sides[1].at !== undefined) card.events.push(ev(sides[1].at + 0.15, 'dim'));
    if (i === 1) card.events.push(ev(s.at, 'active'));
    const pad = Math.round(pb.w * 0.08);
    const chip = plan.text(`${id}-title`, s.title, { x: pb.x + pad, y: pb.y + pad, w: pb.w - 2 * pad, size: Math.round(a.type.title * 0.8), weight: L.heavy, color: i ? P.accent : P.muted, upper: true, tracking: 0.04, maxLines: 1, role: 'label', glow: i ? 'accent' : null });
    chip.events.push(ev(s.at + 0.1, 'in'));
    let y = chip.y + chip.h + pad * 0.7;
    (s.items || []).slice(0, 3).forEach((it, j) => {
      const ms = Math.round(a.type.body * 0.95);
      const mark = plan.add({ id: `${id}-mark${j}`, type: 'icon', role: 'decor', icon: i ? 'check' : 'arrow', x: Math.round(pb.x + pad), y: Math.round(y + a.type.body * 0.12), w: ms, h: ms, color: i ? P.accent : P.muted, events: [ev(it.at, 'in')] });
      const tx = plan.text(`${id}-item${j}`, it.label, { x: pb.x + pad + mark.w * 1.5, y, w: pb.w - 2 * pad - mark.w * 1.5, size: Math.round(a.type.body * 1.02), weight: i ? L.strong : 400, color: P.ink, maxLines: 2, role: 'item', lineHeight: 1.1 });
      tx.events.push(ev(it.at + 0.06, 'in'));
      y += tx.h + pad * 0.45;
    });
  });
  if (!vertical) plan.add({ id: 'versus', type: 'icon', role: 'decor', icon: 'arrow', x: Math.round(W / 2 - gap * 0.32), y: Math.round(pbs[0].y + ph / 2 - gap * 0.32), w: Math.round(gap * 0.64), h: Math.round(gap * 0.64), color: P.accent, ring: P.line, events: [ev(sides[1].at ?? 0, 'in')] });
  const c = pb => [pb.x + pb.w / 2, pb.y + pb.h / 2];
  plan.camAt(0, ...c(pbs[0]), 1.2);
  leanCam(plan, pbs, pbs[0], sides[0].at ?? 0.4, { lean: 0.5 });
  if (sides[1].at !== undefined) leanCam(plan, pbs, pbs[1], sides[1].at - 0.3, { lean: 0.5 });
  fullCam(plan, pbs, scene.conclusion?.text ? scene.conclusion.at - 0.6 : (sides[1].at ?? 1) + 1.6, { pad: 0.06 });
  conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.6, w: box.w });
}

/** Lista em "tambor": cada item em escala de cartaz; a câmera centraliza o item falado e os anteriores sobem, inclinam e desfocam. */
function layoutList(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: firstAt(scene) });
  const items = scene.items.slice(0, 6);
  const size = Math.round(a.type.display * 0.86), rowH = Math.round(size * 1.75), x = Math.round(W * 0.16);
  items.forEach((it, i) => {
    const y = Math.round(H * 0.56 - size * 0.55 + i * rowH), id = `row${i + 1}`;
    const dash = plan.add({ id: `${id}-n`, type: 'rect', role: 'decor', wheel: true, x: x - Math.round(size * 0.75), y: y + Math.round(size * 0.5), w: Math.round(size * 0.42), h: Math.max(6, Math.round(size * 0.1)), color: P.accent, glow: true, events: [ev(it.at, 'grow')] });
    const tx = plan.text(id, it.label, { x, y, w: W - x - a.margin.x * 0.6, size, weight: L.heavy, font: a.fonts.display, color: P.ink, maxLines: 1, role: 'item', glow: 'soft', lineHeight: 1.1 });
    tx.wheel = true; dash.events.push(ev(it.at, 'in'));
    tx.events.push(ev(it.at + 0.04, 'in'));
    plan.camAt(it.at - 0.25, W / 2, y + size * 0.55 - H * 0.04, 1);
  });
  if (scene.conclusion?.text) {
    const last = plan.cam[plan.cam.length - 1];
    plan.camAt(scene.conclusion.at - 0.3, W / 2, last.y + H * 0.06, 0.92);
    conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.6, w: box.w });
  }
}

function layoutTimeline(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: scene.kind === 'concept' ? (scene.hub?.at ?? firstAt(scene)) : firstAt(scene) });
  const items = scene.items.slice(0, 6), n = items.length, axisY = Math.round(H * 0.6);
  const step = Math.round(W * 0.3), x0 = Math.round(W / 2 - ((n - 1) * step) / 2);
  const first = items[0]?.at ?? 0.3, dotD = Math.round(a.unit * 0.034);
  plan.add({ id: 'axis-track', type: 'path', role: 'connector', x1: x0 - step * 0.6, y1: axisY, x2: x0 + (n - 1) * step + step * 0.6, y2: axisY, color: P.line, width: a.stroke, events: [ev(Math.max(0.1, first - 0.6), 'draw', { dur: 0.8 })] });
  items.forEach((it, i) => {
    const cx = x0 + i * step;
    if (i > 0) plan.add({ id: `seg${i}`, type: 'path', role: 'connector', x1: cx - step + dotD, y1: axisY, x2: cx - dotD, y2: axisY, color: P.accent, width: Math.round(a.stroke * 1.6), comet: true, events: [ev(it.at - 0.5, 'draw', { dur: 0.5 })] });
    plan.add({ id: `dot${i + 1}`, type: 'dot', role: 'item', x: cx - dotD / 2, y: axisY - dotD / 2, w: dotD, h: dotD, color: P.accent, events: [ev(it.at - 0.05, 'in'), ev(it.at, 'active'), ...(items[i + 1] ? [ev(items[i + 1].at, 'done')] : [])] });
    const [when, ...rest] = String(it.label).split(/\s+[·•|–-]\s+/);
    const what = rest.join(' · ');
    const up = i % 2 === 0;
    const wt = plan.text(`when${i + 1}`, what ? when : it.label, { x: cx - step * 0.46, y: up ? axisY - a.unit * 0.06 - a.type.display * 0.8 : axisY + a.unit * 0.05, w: step * 0.92, size: Math.round(a.type.display * (what ? 0.72 : 0.5)), weight: L.heavy, font: a.fonts.display, color: what ? P.accent : P.ink, align: 'center', maxLines: what ? 1 : 2, role: 'item', glow: what ? 'accent' : 'soft' });
    wt.events.push(ev(it.at + 0.05, 'in'));
    if (items[i + 1]) wt.events.push(ev(items[i + 1].at, 'soften'));
    if (what) {
      const dt = plan.text(`mark${i + 1}`, what, { x: cx - step * 0.46, y: up ? wt.y - a.type.body * 1.5 : wt.y + wt.h + a.unit * 0.008, w: step * 0.92, size: Math.round(a.type.body * 0.98), weight: L.strong, color: P.ink, align: 'center', maxLines: 1, upper: true, tracking: 0.04, role: 'label' });
      if (up) dt.y = Math.round(wt.y + wt.h + a.unit * 0.004);
      if (up) { const gapUp = axisY - a.unit * 0.05; const total = wt.h + dt.h; wt.y = Math.round(gapUp - total); dt.y = wt.y + wt.h; }
      dt.events.push(ev(it.at + 0.15, 'in'));
      if (items[i + 1]) dt.events.push(ev(items[i + 1].at, 'soften'));
    }
    plan.camAt(it.at - 0.4, cx + (i < n - 1 ? step * 0.12 : 0), axisY - a.unit * 0.02, 1.12);
  });
  const all = items.map((_, i) => ({ x: x0 + i * step - step * 0.46, y: axisY - a.unit * 0.25, w: step * 0.92, h: a.unit * 0.5 }));
  if (n <= 3) fullCam(plan, all, scene.conclusion?.text ? scene.conclusion.at - 0.5 : items[n - 1].at + 1.3, { pad: 0.04, maxZ: 1 });
  else { const lastX = x0 + (n - 1) * step; plan.camAt(scene.conclusion?.text ? scene.conclusion.at - 0.5 : items[n - 1].at + 1.2, lastX - step * 0.5, axisY - a.unit * 0.02, 0.95); }
  conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.6, w: box.w });
}

function layoutData(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: scene.kind === 'concept' ? (scene.hub?.at ?? firstAt(scene)) : firstAt(scene) });
  const items = scene.items.slice(0, 3), n = items.length;
  const ringD = Math.round(Math.min(H * 0.52, (W * 0.84) / n * 0.82)), gap = Math.round(W * 0.08);
  const total = vertical ? n * ringD + (n - 1) * gap : n * ringD + (n - 1) * gap;
  const cells = [];
  items.forEach((it, i) => {
    const cx = vertical ? W / 2 : (W - total) / 2 + i * (ringD + gap) + ringD / 2, cy = vertical ? H * 0.55 - total / 2 + i * (ringD + gap) + ringD / 2 : H * 0.56;
    const ring = it.fraction != null ? plan.add({ id: `ring${i + 1}`, type: 'ring', role: 'item', x: Math.round(cx - ringD / 2), y: Math.round(cy - ringD / 2), w: ringD, h: ringD, color: P.accent, color2: P.accent2, track: P.line, width: Math.round(ringD * 0.045), value: clamp(it.fraction, 0, 1), events: [ev(it.at, 'in'), ev(it.at + 0.1, 'fill', { dur: 1.2 })] }) : null;
    const vs = Math.round(ring ? ringD * 0.27 : a.type.display * 1.9);
    const val = plan.text(`value${i + 1}`, it.value, { x: cx - ringD / 2, y: cy - vs * 0.62, w: ringD, size: vs, weight: L.heavy, font: a.fonts.display, color: P.ink, align: 'center', maxLines: 1, role: 'value', glow: 'accent', lineHeight: 1.1 });
    val.count = it.count ?? null; val.events.push(ev(it.at + 0.05, 'in'));
    if (it.count != null) val.events.push(ev(it.at + 0.1, 'count', { dur: 1.2 }));
    const lab = plan.text(`metric${i + 1}`, it.label, { x: cx - ringD * 0.6, y: cy + ringD / 2 + a.unit * 0.035, w: ringD * 1.2, size: Math.round(a.type.body * 0.95), weight: L.strong, color: P.ink, align: 'center', maxLines: 2, upper: true, tracking: 0.04, role: 'label' });
    lab.events.push(ev(it.at + 0.25, 'in'));
    cells.push({ x: cx - ringD / 2, y: cy - ringD / 2, w: ringD, h: ringD + a.unit * 0.12 });
  });
  if (n > 1) { plan.camAt(0, cells[0].x + cells[0].w / 2, cells[0].y + cells[0].h / 2, 1.3); cells.forEach((cc, i) => leanCam(plan, cells, cc, items[i].at - 0.35, { lean: 0.55 })); fullCam(plan, cells, items[n - 1].at + 1.5, { pad: 0.06, maxZ: 1 }); }
  else plan.camAt(0, W / 2, H * 0.56, 1);
  if (scene.source) { const s = plan.text('source', scene.source, { x: box.x, y: H - a.margin.y * 0.7 - a.type.label * 1.3, w: box.w, size: a.type.min, weight: 400, color: P.muted, align: 'right', maxLines: 1, role: 'source', hud: true }); s.events.push(ev(items[0]?.at ?? 0.3, 'in')); }
  if (scene.conclusion?.text) conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 2.6, w: box.w });
}

function layoutStatement(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const words = String(scene.text || '').split(/\s+/);
  const w = vertical ? box.w : W * 0.8;
  const t = plan.text('statement', scene.text, { x: (W - w) / 2, y: 0, w, size: Math.round(a.type.display * 1.2), min: a.type.title, weight: L.heavy, font: a.fonts.display, color: P.ink, align: 'center', maxLines: 3, role: 'title', lineHeight: 1.04, glow: 'soft' });
  t.y = Math.round(H * 0.53 - t.h / 2);
  if (scene.eyebrow) { const e = plan.text('eyebrow', scene.eyebrow, { x: box.x, y: t.y - a.type.label * 2.6, w: box.w, size: a.type.label, weight: L.strong, color: P.accent, align: 'center', upper: true, tracking: L.labelTracking, maxLines: 1, role: 'label', glow: 'accent' }); e.events.push(ev(0.1, 'in')); }
  t.emphasis = (scene.emphasis || []).map(fold);
  // tom da ênfase pelo SENTIDO da palavra: 'accent' (luz, destaque) ou 'muted' (apagar, recuar — sem brilho)
  t.emphasisColor = scene.emphasisTone === 'muted' ? P.muted : P.accent; t.emphasisGlow = scene.emphasisTone !== 'muted';
  t.events.push(ev(scene.at ?? 0.2, 'words', { dur: Math.min(1.4, 0.16 * words.length), stagger: true }));
  plan.camAt(0, W / 2, H * 0.52, 1.1);
  plan.camAt((scene.at ?? 0.2) + 0.2, W / 2, H * 0.52, 1.02);
  if (scene.conclusion?.text) conclusion(plan, scene, { x: box.x, y: t.y + t.h + a.unit * 0.09, w: box.w, align: 'center' });
}

function layoutEvidence(plan, scene) {
  const a = plan.art, P = a.palette, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  const top = heading(plan, scene, box) + a.unit * 0.035;
  const ar = scene.media.aspect || 16 / 10;
  const reserve = (scene.media.focus || []).some(f => f.label) ? a.type.body * 1.8 + a.unit * 0.03 : 0;
  const fw = vertical ? W - 2 * a.margin.x * 0.6 : Math.min(W * 0.78, (H - top - a.margin.y * 0.7 - reserve) * ar);
  const fh = fw / ar;
  const fx = (W - fw) / 2, fy = top + Math.max(0, (H - top - a.margin.y * 0.7 - reserve - fh) / 2);
  plan.add({ id: 'ambient', type: 'ambient', role: 'decor', x: 0, y: 0, w: W, h: H, hud: true, events: [ev(0, 'in')] });
  plan.add({ id: 'window', type: 'window', role: 'item', x: Math.round(fx), y: Math.round(fy), w: Math.round(fw), h: Math.round(fh), radius: a.radius, fill: P.surface, border: P.line, accent: P.accent, events: [ev(0.05, 'in')] });
  plan.add({ id: 'media', type: 'media', role: 'evidence', x: Math.round(fx), y: Math.round(fy), w: Math.round(fw), h: Math.round(fh), radius: a.radius, asset: scene.media.assetId, focus: (scene.media.focus || []).map(f => ({ at: f.at, until: f.until, rect: f.rect, zoom: f.zoom ?? 1.6 })), events: [ev(0.05, 'in')] });
  (scene.media.focus || []).forEach((f, i) => {
    if (!f.label) return;
    const Lb = plan.text(`callout${i + 1}`, f.label, { x: fx, y: fy + fh + a.unit * 0.03, w: fw, size: Math.round(a.type.body * 1.05), weight: plan.look.heavy, color: P.ink, align: 'center', maxLines: 1, role: 'label', upper: true, tracking: 0.03, glow: 'soft' });
    Lb.events.push(ev(f.at + 0.25, 'in'));
    if (f.until) Lb.events.push(ev(f.until, 'out'));
  });
  if (scene.media.credit) { const c = plan.text('credit', scene.media.credit, { x: fx, y: fy - a.type.label * 1.7, w: fw, size: a.type.label, weight: 700, color: P.muted, align: 'right', maxLines: 1, upper: true, tracking: plan.look.labelTracking, role: 'source' }); c.events.push(ev(0.3, 'in')); }
  plan.camAt(0, W / 2, fy + fh / 2, 0.96);
  plan.camAt(0.6, W / 2, fy + fh / 2, 1.02);
}

/** Hub luminoso à esquerda; ramos curvos (tangente horizontal) até rótulos empilhados à direita. */
function layoutConcept(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H, vertical } = a;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: scene.kind === 'concept' ? (scene.hub?.at ?? firstAt(scene)) : firstAt(scene) });
  const items = scene.items.slice(0, 6), n = items.length;
  const hubD = Math.round(a.unit * (vertical ? 0.3 : 0.34)), hx = vertical ? W / 2 : W * 0.3, hy = vertical ? H * 0.32 : H * 0.58;
  const hubAt = scene.hub?.at ?? 0.2;
  plan.add({ id: 'hub', type: 'orb', role: 'item', x: Math.round(hx - hubD / 2), y: Math.round(hy - hubD / 2), w: hubD, h: hubD, color: P.accent, color2: P.accent2, icon: scene.hub?.icon || iconFor(scene.hub?.label || scene.heading?.text || scene.heading || ''), events: [ev(hubAt, 'in'), ev(hubAt, 'active')] });
  const hl = plan.text('hub-label', scene.hub?.label || '', { x: hx - hubD, y: hy + hubD / 2 + a.unit * 0.03, w: hubD * 2, size: Math.round(a.type.title * 0.85), weight: L.heavy, color: P.ink, align: 'center', maxLines: 1, upper: true, tracking: 0.04, role: 'title', glow: 'accent' });
  hl.events.push(ev(hubAt + 0.12, 'in'));
  const lx = vertical ? box.x : W * 0.53, lw = vertical ? box.w : W * 0.4, span = vertical ? H * 0.42 : H * 0.62, top = vertical ? H * 0.52 : hy - span / 2;
  const size = Math.round(a.type.body * (n > 4 ? 1.05 : 1.2));
  items.forEach((it, i) => {
    const ly = Math.round(top + (n === 1 ? span / 2 : (i * span) / (n - 1)));
    plan.add({ id: `branch${i + 1}`, type: 'path', role: 'connector', x1: Math.round(hx + (vertical ? 0 : hubD * 0.5)), y1: Math.round(vertical ? hy + hubD / 2 : hy), x2: Math.round(lx - a.unit * 0.02), y2: ly, curve: vertical ? 'v' : 'h', color: P.accent, width: Math.round(a.stroke * 1.1), comet: true, dotEnd: true, events: [ev(it.at - 0.35, 'draw', { dur: 0.4 })] });
    const leaf = plan.text(`leaf${i + 1}`, it.label, { x: lx, y: ly - size * 0.58, w: lw, size, weight: L.heavy, color: P.ink, align: 'left', maxLines: 1, upper: true, tracking: 0.02, role: 'item', glow: 'soft' });
    leaf.events.push(ev(it.at, 'in'));
    if (items[i + 1]) leaf.events.push(ev(items[i + 1].at, 'soften'));
  });
  plan.camAt(0, hx, hy, 1.25);
  plan.camAt(hubAt + 0.3, hx + (W * 0.5 - hx) * 0.4, hy, 1.1);
  plan.camAt(items[0].at - 0.2, W * 0.5, H * 0.56, 1);
  conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.4, w: box.w });
}

/**
 * Mapa de capítulos: todos os itens do vídeo numa grade numerada — o MESMO objeto na abertura e em cada capítulo.
 * Sem "current": apresenta o mapa (cards em cascata, plano aberto). Com "current" (1..n): marcador de capítulo —
 * o mapa volta montado, os capítulos anteriores apagam, o atual acende e a câmera vai até ele.
 * O espectador passa a saber onde está e quanto falta.
 */
function layoutRoadmap(plan, scene) {
  const a = plan.art, P = a.palette, L = plan.look, { width: W, height: H, vertical } = a;
  const items = scene.items.slice(0, 12), n = items.length;
  const cur = Number.isInteger(scene.current) && scene.current >= 1 && scene.current <= n ? scene.current : null;
  const box = { x: a.margin.x, y: a.margin.y, w: W - 2 * a.margin.x };
  heading(plan, scene, box, 'left', { beatUntil: cur ? null : firstAt(scene) });
  const cols = vertical ? (n <= 5 ? 1 : 2) : (n <= 4 ? n : n <= 8 ? Math.ceil(n / 2) : 4), rows = Math.ceil(n / cols);
  const gap = Math.round(a.unit * 0.028);
  const cardW = Math.round(Math.min((box.w - (cols - 1) * gap) / cols, W * (vertical ? 0.9 : 0.3)));
  const cardH = Math.round(Math.min(cardW * (vertical && cols === 1 ? 0.2 : 0.6), (H * 0.62 - (rows - 1) * gap) / rows));
  const wide = cardW / cardH > 2.6;
  const totalW = cols * cardW + (cols - 1) * gap, totalH = rows * cardH + (rows - 1) * gap;
  const x0 = Math.round((W - totalW) / 2), y0 = Math.round(H * 0.56 - totalH / 2);
  const focusAt = cur ? clamp(Number(scene.focusAt) || 0.6, 0.35, Math.max(0.4, (Number(scene.duration) || 3) - 1)) : null;
  const cards = items.map((it, i) => {
    const row = Math.floor(i / cols), col = i % cols;
    // última linha incompleta fica centralizada
    const inRow = row === rows - 1 ? n - row * cols : cols, shift = (cols - inRow) * (cardW + gap) / 2;
    const c = { x: Math.round(x0 + shift + col * (cardW + gap)), y: y0 + row * (cardH + gap), w: cardW, h: cardH };
    const id = 'chapter' + (i + 1), at = cur ? r3(0.08 + i * 0.04) : it.at;
    const state = cur ? (i + 1 < cur ? 'done' : i + 1 === cur ? 'current' : 'next') : 'intro';
    const context = Boolean(cur) && state !== 'current'; // no marcador, os outros capítulos são contexto: podem sair do quadro no zoom
    const card = plan.add({ id, type: 'card', role: 'item', context, ...c, radius: a.radius * 1.3, fill: P.surface, border: state === 'current' ? P.accent : P.line, accent: P.accent, accent2: P.accent2 });
    card.events.push(ev(at, 'in'));
    if (state === 'done') card.events.push(ev(Math.max(at + 0.1, focusAt - 0.25), 'dim'));
    if (state === 'current') card.events.push(ev(focusAt, 'active'), ev(focusAt + 0.15, 'pulse'));
    const pad = Math.round(cardH * (wide ? 0.2 : 0.13)), numSize = Math.round(cardH * (wide ? 0.46 : 0.3));
    const numW = Math.round(numSize * 1.5);
    const num = plan.text(id + '-n', String(it.n ?? i + 1).padStart(2, '0'), { x: c.x + pad, y: wide ? c.y + (cardH - numSize * 1.1) / 2 : c.y + pad, w: numW, size: numSize, min: Math.min(numSize, a.type.min), weight: L.heavy, font: a.fonts.display, color: state === 'done' ? P.muted : P.accent, maxLines: 1, role: 'label', glow: state === 'current' ? 'accent' : null, lineHeight: 1.1 });
    num.context = context; num.events.push(ev(at + 0.05, 'in'));
    const lx = wide ? c.x + pad + numW + pad * 0.5 : c.x + pad, lw = c.x + cardW - pad - lx;
    const size = Math.round(Math.min(a.type.body * 1.05, cardH * (wide ? 0.3 : 0.17)));
    const lab = plan.text(id + '-label', it.label, { x: lx, y: 0, w: lw, size, weight: L.strong, color: state === 'done' ? P.muted : P.ink, maxLines: wide ? 2 : 3, role: 'item', lineHeight: 1.12 });
    lab.y = Math.round(wide ? c.y + (cardH - lab.h) / 2 : Math.min(c.y + cardH - pad - lab.h, num.y + num.h + pad * 0.5));
    lab.context = context; lab.events.push(ev(at + 0.1, 'in'));
    if (state === 'done') { num.events.push(ev(Math.max(at + 0.2, focusAt - 0.25), 'soften')); lab.events.push(ev(Math.max(at + 0.2, focusAt - 0.25), 'soften')); }
    return c;
  });
  const g = groupFit(plan, cards, 0.06), open = Math.min(1, g.z);
  if (!cur) {
    plan.camAt(0, g.cx, g.cy, open * 1.08);
    plan.camAt(Math.max(0.1, (items[0].at ?? 0.4) - 0.2), g.cx, g.cy, open);
    conclusion(plan, scene, { x: box.x, y: H - a.margin.y - a.type.body * 1.6, w: box.w });
    return;
  }
  // marcador: plano aberto (reconhecer o mapa) → aproxima do capítulo atual, sem perder os vizinhos
  const c = cards[cur - 1], z = Math.min(1.5, W * 0.92 / c.w, Math.max(open * 1.25, Math.min(W * 0.5 / c.w, H * 0.42 / c.h)));
  plan.camAt(0, g.cx, g.cy, open);
  plan.camAt(Math.max(0.15, focusAt - 0.3), g.cx + (c.x + c.w / 2 - g.cx) * 0.8, g.cy + (c.y + c.h / 2 - g.cy) * 0.8, z);
}

const LAYOUTS = { flow: layoutFlow, comparison: layoutComparison, list: layoutList, timeline: layoutTimeline, data: layoutData, statement: layoutStatement, evidence: layoutEvidence, concept: layoutConcept, roadmap: layoutRoadmap };

/** Valida, calcula a geometria e devolve { plan, report } — sem renderizar nada. */
function layout(scene, art) {
  if (!KINDS.includes(scene.kind)) fail('UNKNOWN_SCENE_KIND', `Tipo de cena desconhecido: ${scene.kind}`);
  const duration = clamp(Number(scene.duration) || 6, 1.5, 60);
  if (['flow', 'list', 'timeline', 'data', 'concept', 'roadmap'].includes(scene.kind) && !scene.items?.length) fail('SCENE_EMPTY', `Cena ${scene.kind} sem itens`);
  if (scene.kind === 'evidence' && !scene.media?.assetId) fail('EVIDENCE_MEDIA_REQUIRED', 'Cena de evidência exige mídia real do projeto');
  const plan = new Plan(art, duration);
  LAYOUTS[scene.kind](plan, scene);
  const exitAt = r3(duration - art.motion.exit);
  if (plan.hudBottom && !['statement', 'evidence'].includes(scene.kind)) { const off = (plan.hudBottom - art.margin.y) * 0.5; for (const k of plan.cam) k.y = Math.round(k.y - off / k.z); }
  const cam = plan.cam.filter(k => k.t < exitAt).sort((x, y) => x.t - y.t);
  // relatório geométrico para o revisor, medido no QUADRO (mundo transformado pela câmera em cada instante)
  const camAt = t => { let k = cam[0] || { x: art.width / 2, y: art.height / 2, z: 1 }; for (const c of cam) if (c.t <= t) k = c; return k; };
  const screen = (e, t) => { if (e.hud) return { x: e.x, y: e.y, w: e.w, h: e.h, s: 1 }; const k = camAt(t); return { x: (e.x - k.x) * k.z + art.width / 2, y: (e.y - k.y) * k.z + art.height / 2, w: e.w * k.z, h: e.h * k.z, s: k.z }; };
  const texts = plan.els.filter(e => e.type === 'text');
  const UNIT = new Set(['item', 'value', 'evidence', 'title', 'conclusion']);
  const isIn = (e, t) => e.events.some(x => (x.action === 'in' || x.action === 'draw' || x.action === 'words') && x.t <= t) && !e.events.some(x => x.action === 'out' && x.t <= t);
  const visibleAt = t => plan.els.filter(e => UNIT.has(e.role) && !(e.type === 'text' && e.role === 'item' && plan.els.some(c => c.type === 'card' && e.x >= c.x && e.x < c.x + c.w && e.y >= c.y && e.y < c.y + c.h)) && isIn(e, t)).length;
  const times = [...new Set(plan.els.flatMap(e => e.events.map(x => x.t)))].filter(t => t < exitAt).sort((x, y) => x - y);
  const settle = t => t + 0.9; // depois da câmera assentar
  const boxes = plan.els.filter(e => e.role !== 'decor' && e.w > 0 && e.type !== 'ambient');
  const tEnd = Math.max(0, exitAt - 0.05);
  const onScreen = boxes.filter(e => isIn(e, tEnd)).map(e => screen(e, tEnd));
  const minX = Math.min(...onScreen.map(e => e.x)), maxX = Math.max(...onScreen.map(e => e.x + e.w)), minY = Math.min(...onScreen.map(e => e.y)), maxY = Math.max(...onScreen.map(e => e.y + e.h));
  // menor texto efetivo no quadro: tamanho × zoom no instante em que o texto está em foco
  const effPx = e => { const first = e.events.find(x => ['in', 'words'].includes(x.action)); const t = first ? Math.min(tEnd, settle(first.t)) : 0; return Math.round(e.fontSize * screen(e, t).s); };
  const outOfFrame = [...new Set(boxes.filter(e => !e.context).flatMap(e => times.filter(t => isIn(e, t) && e.events.some(x => x.action === 'in' && Math.abs(x.t - t) < 1e-6)).map(t => { const s = screen(e, settle(t)); return s.x < -2 || s.y < -2 || s.x + s.w > art.width + 2 || s.y + s.h > art.height + 2 ? e.id : null; }).filter(Boolean)))];
  const report = {
    look: LOOK_VERSION,
    firstMeaningfulAt: Math.min(...plan.els.filter(e => ['item', 'value', 'evidence'].includes(e.role)).flatMap(e => e.events.filter(x => ['in', 'words', 'draw'].includes(x.action)).map(x => x.t))),
    minTextPx: Math.min(...texts.map(effPx)), maxTextPx: Math.max(...texts.map(effPx)),
    textOverflow: plan.warnings.filter(w => w.code === 'TEXT_OVERFLOW'),
    maxVisible: Math.max(0, ...times.map(visibleAt)),
    occupancy: onScreen.length ? r3(((Math.min(maxX, art.width) - Math.max(minX, 0)) * (Math.min(maxY, art.height) - Math.max(minY, 0))) / (art.width * art.height)) : 0,
    outOfFrame,
    camera: { keys: cam.length, zoomRange: cam.length ? [Math.min(...cam.map(k => k.z)), Math.max(...cam.map(k => k.z))] : [1, 1] },
    states: times.length, firstRevealAt: times[0] ?? null, lastRevealAt: times[times.length - 1] ?? null, exitAt,
    persistent: plan.els.filter(e => e.role === 'item' && !e.events.some(x => x.action === 'out')).length,
    texts: texts.map(e => ({ id: e.id, role: e.role, text: e.lines.join(' '), px: e.fontSize, screenPx: effPx(e), lines: e.lines.length }))
  };
  return { plan: { hudBottom: plan.hudBottom && !['statement', 'evidence'].includes(scene.kind) ? Math.round(plan.hudBottom) : 0, look: plan.look, lookVersion: LOOK_VERSION, cam, pan: [], width: art.width, height: art.height, duration, exitAt, enter: art.transition.duration, background: art.background, palette: art.palette, glow: art.glow, shadow: art.shadow, fonts: art.fonts, ease: art.motion.ease, easeOut: art.motion.easeOut, enterDur: art.motion.enter, layout: scene.layout || 'full', seed: [...String(scene.id || scene.kind)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7), elements: plan.els }, report };
}

/* ----------------------------------------------------------------- runtime (no iframe isolado) */
// Puro em função de t: cada elemento calcula opacidade/transform/filtro a partir dos seus eventos.
// Sem Math.random: ruído, partículas e luzes vêm de um gerador com semente fixa da cena.
const RUNTIME = String.raw`
(() => {
const P = window.__creativeParams.plan, L = P.look || {}, S = document.getElementById('stage'), SVGNS = 'http://www.w3.org/2000/svg';
const W = P.width, H = P.height, C = P.palette;
const power = name => Number((/power(\d)/.exec(name) || [0, 2])[1]) + 1;
const E = P.ease === 'expo.out' ? (x => x === 0 ? 0 : x === 1 ? 1 : 1 - Math.pow(2, -10 * x)) : (x => 1 - Math.pow(1 - x, power(P.ease)));
const EO = x => Math.pow(x, power(P.easeOut));
const IO = x => x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
const BACK = x => { const c = 1.3; return 1 + (c + 1) * Math.pow(x - 1, 3) + c * Math.pow(x - 1, 2); };
const cl = (v, a, b) => Math.max(a, Math.min(b, v));
const prog = (t, t0, d) => cl((t - t0) / Math.max(0.001, d), 0, 1);
const rgb = h => { const n = parseInt(h.slice(1), 16); return [n >> 16, n >> 8 & 255, n & 255]; };
const hexA = (h, a) => { const [r, g, b] = rgb(h); return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')'; };
const rng = s => () => { s = (s + 0x6D2B79F5) >>> 0; let x = Math.imul(s ^ (s >>> 15), s | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
const BLOOM = L.bloom || 0, DARK = L.dark !== false, GR = L.grammar || 'kinetic';
const glowText = (kind, color) => !BLOOM || !kind ? 'none' : kind === 'accent'
  ? '0 0 .08em ' + hexA(color, .55 * BLOOM) + ', 0 0 .45em ' + hexA(color, .45 * BLOOM) + ', 0 0 1.1em ' + hexA(color, .22 * BLOOM)
  : '0 0 .06em rgba(255,255,255,' + (.35 * BLOOM) + '), 0 0 .5em ' + hexA(C.accent, .18 * BLOOM) + ', 0 0 1.2em ' + hexA(C.accent, .1 * BLOOM);

/* ---------- fundo: luz, piso em perspectiva, partículas (canvas, meia resolução) */
const bg = document.getElementById('bg');
const bc = document.createElement('canvas'); bc.width = Math.round(W / 2); bc.height = Math.round(H / 2); bc.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px'; bg.appendChild(bc);
const bx = bc.getContext('2d'); const bw = bc.width, bh = bc.height;
const R = rng(P.seed || 7);
const parts = Array.from({ length: L.particleCount || 0 }, () => ({ x: R(), y: R(), z: 0.2 + R() * 0.8, r: R(), ph: R() * 6.28, c: R() < 0.7 ? C.accent : C.accent2 }));
const OVER = P.layout === 'overlay';
const drawBg = t => {
  if (OVER) { bx.clearRect(0, 0, bw, bh); return; }
  const g0 = bx.createLinearGradient(0, 0, 0, bh); g0.addColorStop(0, C.bg); g0.addColorStop(1, C.bg2 || C.bg); bx.fillStyle = g0; bx.fillRect(0, 0, bw, bh);
  // poças de luz que respiram (posição e intensidade lentas, puras em t)
  const lights = [[0.5 + 0.08 * Math.sin(t * 0.21), 0.42 + 0.05 * Math.cos(t * 0.17), C.accent, DARK ? 0.2 : 0.1, 0.65], [0.18 + 0.05 * Math.cos(t * 0.13), 0.85, C.accent2, DARK ? 0.1 : 0.05, 0.5]].slice(0, L.lights ?? 2);
  for (const [lx, ly, col, a, r] of lights) { const g = bx.createRadialGradient(lx * bw, ly * bh, 0, lx * bw, ly * bh, r * bw); g.addColorStop(0, hexA(col, a * (0.85 + 0.15 * Math.sin(t * 0.9 + lx * 5)))); g.addColorStop(1, hexA(col, 0)); bx.fillStyle = g; bx.fillRect(0, 0, bw, bh); }
  if (L.floor) {
    const hz = bh * 0.64, vx = bw / 2, depth = bh - hz;
    bx.save(); bx.beginPath(); bx.rect(0, hz, bw, depth); bx.clip();
    bx.lineWidth = 1;
    for (let i = -14; i <= 14; i++) { const x2 = vx + i * bw * 0.11; const a = 0.16 * (1 - Math.abs(i) / 15); bx.strokeStyle = hexA(C.accent, a); bx.beginPath(); bx.moveTo(vx + i * bw * 0.006, hz); bx.lineTo(x2 * 1 + (x2 - vx) * 1.6, bh); bx.stroke(); }
    const spd = 0.22, off = (t * spd) % 1;
    for (let k = 0; k < 14; k++) { const u = (k + off) / 14, y = hz + depth * Math.pow(u, 2.2); bx.strokeStyle = hexA(C.accent, 0.03 + 0.16 * u); bx.beginPath(); bx.moveTo(0, y); bx.lineTo(bw, y); bx.stroke(); }
    const fade = bx.createLinearGradient(0, hz, 0, hz + depth * 0.5); fade.addColorStop(0, C.bg2 || C.bg); fade.addColorStop(1, hexA(C.bg2 || C.bg, 0)); bx.fillStyle = fade; bx.fillRect(0, hz, bw, depth * 0.5);
    bx.restore();
  }
  for (const p of parts) {
    const x = ((p.x + t * 0.012 * p.z) % 1) * bw, y = ((p.y - t * 0.006 * p.z + 1) % 1) * bh;
    const tw = 0.55 + 0.45 * Math.sin(t * (0.6 + p.r) + p.ph);
    if (L.particles === 'bokeh') { const rr = (2 + p.r * 9) * (0.4 + p.z); const g = bx.createRadialGradient(x, y, 0, x, y, rr); g.addColorStop(0, hexA(p.c, 0.22 * tw * p.z)); g.addColorStop(0.7, hexA(p.c, 0.1 * tw * p.z)); g.addColorStop(1, hexA(p.c, 0)); bx.fillStyle = g; bx.beginPath(); bx.arc(x, y, rr, 0, 6.283); bx.fill(); }
    else { bx.fillStyle = hexA(DARK ? '#ffffff' : C.ink, 0.35 * tw * p.z); bx.fillRect(x, y, 0.6 + p.z, 0.6 + p.z); }
  }
};

/* ---------- camadas: mundo (câmera), HUD (fixo), acabamento (vinheta + grão) */
const world = document.createElement('div'); world.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px;transform-origin:0 0;will-change:transform';
const hud = document.createElement('div'); hud.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px';
S.appendChild(world); S.appendChild(hud);
const fin = document.createElement('canvas'); fin.width = Math.round(W / 2); fin.height = Math.round(H / 2); fin.style.cssText = 'position:absolute;left:0;top:0;width:' + W + 'px;height:' + H + 'px;pointer-events:none';
document.body.appendChild(fin);
const fx = fin.getContext('2d');
const grainTiles = [0, 1, 2, 3].map(i => { const c = document.createElement('canvas'); c.width = c.height = 192; const x = c.getContext('2d'); const im = x.createImageData(192, 192); const r = rng((P.seed || 7) + 101 * (i + 1)); for (let k = 0; k < im.data.length; k += 4) { const v = r() * 255; im.data[k] = im.data[k + 1] = im.data[k + 2] = v; im.data[k + 3] = 255; } x.putImageData(im, 0, 0); return c; });
const drawFinish = t => {
  fx.clearRect(0, 0, fin.width, fin.height);
  if (OVER) {
    // véu de leitura sobre a filmagem: escurece onde há texto (base e centro), não o quadro todo
    const k = cl(Math.min(prog(t, 0, Math.max(0.35, P.enter)), 1 - prog(t, P.exitAt, P.duration - P.exitAt)), 0, 1);
    const g = fx.createLinearGradient(0, fin.height, 0, fin.height * 0.35); g.addColorStop(0, 'rgba(0,0,0,' + (0.62 * k) + ')'); g.addColorStop(1, 'rgba(0,0,0,0)'); fx.fillStyle = g; fx.fillRect(0, 0, fin.width, fin.height);
    const r = fx.createRadialGradient(fin.width / 2, fin.height * 0.52, 0, fin.width / 2, fin.height * 0.52, fin.width * 0.5); r.addColorStop(0, 'rgba(0,0,0,' + (0.38 * k) + ')'); r.addColorStop(1, 'rgba(0,0,0,0)'); fx.fillStyle = r; fx.fillRect(0, 0, fin.width, fin.height);
    return;
  }
  if (L.vignette) { const g = fx.createRadialGradient(fin.width / 2, fin.height * 0.48, fin.height * 0.32, fin.width / 2, fin.height * 0.48, fin.width * 0.72); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,' + (DARK ? L.vignette : L.vignette * 0.5) + ')'); fx.fillStyle = g; fx.fillRect(0, 0, fin.width, fin.height); }
  if (L.grain) { const f = Math.floor(t * 24); const tile = grainTiles[f % 4]; fx.save(); fx.globalAlpha = L.grain; fx.globalCompositeOperation = DARK ? 'screen' : 'multiply'; const ox = (f * 53) % 192, oy = (f * 97) % 192; fx.translate(-ox, -oy); fx.fillStyle = fx.createPattern(tile, 'repeat'); fx.fillRect(0, 0, fin.width + 192, fin.height + 192); fx.restore(); }
};

const svg = document.createElementNS(SVGNS, 'svg'); svg.setAttribute('width', W); svg.setAttribute('height', H); svg.style.cssText = 'position:absolute;left:0;top:0;overflow:visible'; world.appendChild(svg);
const defs = document.createElementNS(SVGNS, 'defs'); defs.innerHTML = '<marker id="ah" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="' + C.accent + '"/></marker><filter id="gl" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="' + Math.round(H / 200) + '"/></filter>'; svg.appendChild(defs);
const icon = (d, color, sw) => '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="' + color + '" stroke-width="' + sw + '" stroke-linecap="round" stroke-linejoin="round"><path d="' + d + '"/></svg>';
const ICONS = window.__creativeParams.icons;
const pathD = el => {
  if (el.curve === 'h') { const mx = (el.x1 + el.x2) / 2; return 'M' + el.x1 + ' ' + el.y1 + 'C' + mx + ' ' + el.y1 + ' ' + (mx - (el.x2 - el.x1) * 0.1) + ' ' + el.y2 + ' ' + el.x2 + ' ' + el.y2; }
  if (el.curve === 'v') { const my = (el.y1 + el.y2) / 2; return 'M' + el.x1 + ' ' + el.y1 + 'C' + el.x1 + ' ' + my + ' ' + el.x2 + ' ' + my + ' ' + el.x2 + ' ' + el.y2; }
  if (el.curve === 'arc') { const dx = el.x2 - el.x1, dy = el.y2 - el.y1, k = 0.22; const cx = (el.x1 + el.x2) / 2 + dy * k, cy = (el.y1 + el.y2) / 2 - Math.abs(dx) * k; return 'M' + el.x1 + ' ' + el.y1 + 'Q' + cx + ' ' + cy + ' ' + el.x2 + ' ' + el.y2; }
  return 'M' + el.x1 + ' ' + el.y1 + 'L' + el.x2 + ' ' + el.y2;
};
const nodes = P.elements.map(el => {
  const n = { el }, layer = el.hud ? hud : world;
  if (el.type === 'path') {
    const mk = (w, col, extra) => { const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('d', pathD(el)); p.setAttribute('stroke', col); p.setAttribute('stroke-width', w); p.setAttribute('fill', 'none'); p.setAttribute('stroke-linecap', 'round'); if (extra) extra(p); svg.appendChild(p); return p; };
    n.halo = BLOOM && el.color === C.accent ? mk(el.width * 3.2, hexA(el.color, 0.55 * BLOOM), p => p.setAttribute('filter', 'url(#gl)')) : null;
    n.dom = mk(el.width, el.color, p => { if (el.arrow) p.setAttribute('marker-end', 'url(#ah)'); });
    n.len = n.dom.getTotalLength(); for (const p of [n.dom, n.halo].filter(Boolean)) p.style.strokeDasharray = n.len + ' ' + (n.len + 10);
    if (el.comet || el.dotEnd) { n.comet = document.createElementNS(SVGNS, 'circle'); n.comet.setAttribute('r', Math.max(3, el.width * 1.6)); n.comet.setAttribute('fill', '#fff'); n.comet.style.filter = 'drop-shadow(0 0 ' + Math.round(el.width * 3) + 'px ' + el.color + ')'; svg.appendChild(n.comet); }
    return n;
  }
  const d = document.createElement('div'); d.style.cssText = 'position:absolute;left:' + el.x + 'px;top:' + el.y + 'px;width:' + el.w + 'px;height:' + el.h + 'px;opacity:0;will-change:transform,opacity,filter;transform-origin:50% 50%';
  if (el.type === 'card') {
    d.style.borderRadius = el.radius + 'px'; d.style.overflow = 'hidden';
    d.style.background = DARK ? 'linear-gradient(165deg,' + hexA(C.surface, 0.92) + ' 0%,' + hexA(C.bg, 0.88) + ' 100%)' : C.surface;
    d.style.border = Math.max(2, Math.round(H / 540)) + 'px solid ' + hexA(el.border, DARK ? 0.9 : 1);
    d.innerHTML = '<div class="heat" style="position:absolute;inset:0;opacity:0;background:linear-gradient(180deg,' + hexA(el.accent, 0) + ' 25%,' + hexA(el.accent, DARK ? 0.42 : 0.16) + ' 100%)"></div><div style="position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 1px 0 rgba(255,255,255,' + (DARK ? 0.09 : 0.6) + ')"></div>' + (el.index ? '<div style="position:absolute;left:7%;top:6%;font:700 ' + Math.round(el.h * 0.075) + 'px Inter;color:' + hexA(el.accent, 0.75) + ';letter-spacing:.12em">' + el.index + '</div>' : '');
    n.heat = d.querySelector('.heat');
  }
  if (el.type === 'window') { d.style.borderRadius = el.radius + 'px'; d.style.border = Math.max(2, Math.round(H / 540)) + 'px solid ' + hexA(el.accent, 0.55); d.style.boxShadow = '0 ' + Math.round(el.h * 0.05) + 'px ' + Math.round(el.h * 0.16) + 'px rgba(0,0,0,.6)' + (BLOOM ? ', 0 0 ' + Math.round(H * 0.05) + 'px ' + hexA(el.accent, 0.25 * BLOOM) : ''); d.style.background = '#000'; }
  if (el.type === 'rect' || el.type === 'dot') { d.style.background = el.color; d.style.borderRadius = el.type === 'dot' ? '50%' : el.h + 'px'; if (el.type === 'rect') d.style.transformOrigin = '0 50%'; if (BLOOM && (el.glow || el.type === 'dot')) d.style.boxShadow = '0 0 ' + Math.round(H * 0.012) + 'px ' + hexA(el.color, 0.8 * BLOOM) + ', 0 0 ' + Math.round(H * 0.035) + 'px ' + hexA(el.color, 0.4 * BLOOM); }
  if (el.type === 'dot') d.innerHTML = '<div class="halo" style="position:absolute;inset:-60%;border-radius:50%;border:2px solid ' + hexA(el.color, 0.6) + ';opacity:0"></div>';
  if (el.type === 'icon') { d.innerHTML = el.ring ? '<div style="position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 50% 40%,' + hexA(el.color, 0.28) + ',' + hexA(el.color, 0.06) + ' 70%);border:2px solid ' + hexA(el.color, 0.45) + ';box-shadow:' + (BLOOM ? '0 0 ' + Math.round(el.w * 0.25) + 'px ' + hexA(el.color, 0.3 * BLOOM) : 'none') + '"></div><div style="position:absolute;inset:24%;filter:' + (BLOOM ? 'drop-shadow(0 0 ' + Math.round(el.w * 0.06) + 'px ' + el.color + ')' : 'none') + '">' + icon(ICONS[el.icon], el.color, 1.7) + '</div>' : '<div style="width:100%;height:100%;filter:' + (BLOOM ? 'drop-shadow(0 0 4px ' + hexA(el.color, .7) + ')' : 'none') + '">' + icon(ICONS[el.icon], el.color, 2.4) + '</div>'; }
  if (el.type === 'orb') { d.innerHTML = '<div class="pulse" style="position:absolute;inset:-18%;border-radius:50%;border:2px solid ' + hexA(el.color, 0.5) + '"></div><div style="position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 38% 32%,' + hexA(el.color2, 0.95) + ' 0%,' + hexA(el.color, 0.9) + ' 45%,' + hexA(el.color, 0.25) + ' 100%);box-shadow:0 0 ' + Math.round(el.w * 0.35) + 'px ' + hexA(el.color, 0.55 * Math.max(0.4, BLOOM)) + ', inset 0 -' + Math.round(el.w * 0.08) + 'px ' + Math.round(el.w * 0.2) + 'px rgba(0,0,0,.35)"></div><div style="position:absolute;inset:28%">' + icon(ICONS[el.icon] || ICONS.spark, '#ffffff', 1.6) + '</div>'; n.pulse = d.querySelector('.pulse'); }
  if (el.type === 'ring') { const r = el.w / 2 - el.width; d.innerHTML = '<svg width="' + el.w + '" height="' + el.h + '" style="overflow:visible"><defs><linearGradient id="rg' + el.id + '" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + el.color2 + '"/><stop offset="1" stop-color="' + el.color + '"/></linearGradient></defs><circle cx="' + el.w / 2 + '" cy="' + el.h / 2 + '" r="' + r + '" stroke="' + hexA(el.track, 0.8) + '" stroke-width="' + el.width + '" fill="none"/><circle class="arc" cx="' + el.w / 2 + '" cy="' + el.h / 2 + '" r="' + r + '" stroke="url(#rg' + el.id + ')" stroke-width="' + el.width + '" fill="none" stroke-linecap="round" transform="rotate(-90 ' + el.w / 2 + ' ' + el.h / 2 + ')" stroke-dasharray="' + (2 * Math.PI * r) + '" stroke-dashoffset="' + (2 * Math.PI * r) + '" style="filter:' + (BLOOM ? 'drop-shadow(0 0 ' + Math.round(el.width * 0.9) + 'px ' + hexA(el.color, 0.8) + ')' : 'none') + '"/></svg>'; n.arc = d.querySelector('.arc'); n.circ = 2 * Math.PI * r; }
  if (el.type === 'ambient') { const c = document.createElement('canvas'); c.width = 96; c.height = 54; c.style.cssText = 'position:absolute;inset:-6%;width:112%;height:112%;filter:blur(' + Math.round(H / 30) + 'px) saturate(1.3) brightness(.55)'; d.appendChild(c); n.amb = c.getContext('2d'); d.style.overflow = 'hidden'; }
  if (el.type === 'media') { const v = document.getElementById('media-' + el.asset) || document.querySelector('video'); d.style.overflow = 'hidden'; d.style.borderRadius = el.radius + 'px'; d.style.background = '#000'; v.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover;transform-origin:0 0'; d.appendChild(v); n.video = v; }
  if (el.type === 'text') {
    d.style.font = el.weight + ' ' + el.fontSize + 'px "' + el.font + '"'; d.style.color = el.color; d.style.lineHeight = el.lineHeight; d.style.textAlign = el.align; d.style.letterSpacing = (el.tracking || 0) + 'em'; d.style.whiteSpace = 'nowrap';
    d.style.textShadow = glowText(el.glow, el.glow === 'accent' ? el.color : C.accent);
    const emph = el.emphasis || [];
    const fold = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%]/g, '');
    d.innerHTML = el.lines.map(l => (GR === 'editorial' ? '<div style="overflow:hidden;padding:.08em .1em;margin:-.08em -.1em"><div class="ln">' : '<div>') + l.split(' ').map(w => { const em = emph.includes(fold(w)); return '<span class="w" style="display:inline-block;' + (em ? 'color:' + el.emphasisColor + ';text-shadow:' + (el.emphasisGlow === false ? 'none' : glowText('accent', el.emphasisColor)) : '') + '">' + w.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</span>'; }).join(' ') + (GR === 'editorial' ? '</div></div>' : '</div>')).join('');
    n.lines = [...d.querySelectorAll('.ln')];
    n.words = [...d.querySelectorAll('.w')];
    const ctx = document.createElement('canvas').getContext('2d'); ctx.font = el.weight + ' ' + el.fontSize + 'px "' + el.font + '"';
    const widest = Math.max(...el.lines.map(l => ctx.measureText(l).width + (el.tracking || 0) * el.fontSize * l.length));
    if (widest > el.w * 1.01) d.style.fontSize = Math.floor(el.fontSize * el.w / widest) + 'px';
  }
  layer.appendChild(d); n.dom = d; return n;
});
const at = (el, action) => el.events.find(e => e.action === action);
const all = (el, action) => el.events.filter(e => e.action === action);
// câmera: interpolação suave entre keys (cada transição dura 0,9 s com in-out), deriva lenta e inclinação
const camAt = t => {
  const K = P.cam; if (!K.length) return { x: W / 2, y: H / 2, z: 1 };
  let c = { ...K[0] };
  for (let i = 1; i < K.length; i++) { const k = IO(prog(t, K[i].t, L.camSpeed || 0.95)); if (k <= 0) break; c = { x: c.x + (K[i].x - c.x) * k, y: c.y + (K[i].y - c.y) * k, z: Math.exp(Math.log(c.z) + (Math.log(K[i].z) - Math.log(c.z)) * k) }; }
  return c;
};
const media = nodes.find(n => n.el.type === 'media'), amb = nodes.find(n => n.el.type === 'ambient');
window.__creativeRender = t => {
  drawBg(t);
  const enterK = P.layout === 'full' || OVER ? E(prog(t, 0, Math.max(0.35, P.enter))) : 1;
  const exitK = EO(prog(t, P.exitAt, P.duration - P.exitAt));
  const cam = camAt(t), dolly = 1 + (L.dolly || 0) * IO(prog(t, 0, P.duration));
  const z = cam.z * dolly * (1 + 0.04 * (1 - enterK)) * (1 + 0.03 * exitK);
  const tiltY = (L.tilt || 0) * Math.sin(t * 0.35 + 0.6), tiltX = (L.tilt || 0) * 0.5 * Math.cos(t * 0.27);
  world.style.transform = 'translate(' + (W / 2) + 'px,' + (H / 2) + 'px) perspective(' + (W * 1.2) + 'px) rotateX(' + tiltX + 'deg) rotateY(' + tiltY + 'deg) scale(' + z + ') translate(' + (-cam.x) + 'px,' + (-cam.y) + 'px)';
  S.style.opacity = String(enterK * (1 - exitK)); bg.style.opacity = OVER ? '0' : String(Math.min(1, enterK * 1.5) * (1 - exitK));
  const sceneBlur = (1 - enterK) * (L.enterBlur || 0) + exitK * (L.enterBlur || 0) * 0.8;
  S.style.filter = sceneBlur > 0.2 ? 'blur(' + sceneBlur.toFixed(2) + 'px)' : 'none';
  for (const n of nodes) {
    const el = n.el, inn = at(el, 'in') || at(el, 'words') || at(el, 'grow'), out = at(el, 'out');
    let k = inn ? prog(t, inn.t, P.enterDur) : 1, o, rise, sc, blur, gray = 0, bright = 1, clip = null;
    if (GR === 'kinetic') { o = k > 0 ? Math.min(1, E(k) * 1.25) : 0; rise = (1 - E(k)) * H * 0.035; sc = 0.9 + 0.1 * BACK(k); blur = (1 - E(k)) * (L.enterBlur || 0); }
    else if (GR === 'elegant') {
      // cortina: o texto é revelado da esquerda para a direita; blocos assentam devagar, sem quique
      const e = IO(k); o = k > 0 ? Math.min(1, e * 1.6) : 0; rise = (1 - e) * H * 0.012; sc = 0.985 + 0.015 * e; blur = (1 - e) * (L.enterBlur || 0) * 0.25;
      if (el.type === 'text' && k < 1) { clip = 'inset(-30% ' + ((1 - e) * 100).toFixed(2) + '% -30% -10%)'; o = k > 0 ? 1 : 0; blur = 0; }
    } else {
      // editorial: linhas sobem de dentro da máscara, em sequência; blocos entram por opacidade
      const e = E(k); o = k > 0 ? Math.min(1, e * 1.4) : 0; rise = (1 - e) * H * 0.008; sc = 1; blur = 0;
      if (n.lines && n.lines.length && inn) { o = k > 0 ? 1 : 0; rise = 0; n.lines.forEach((ln, i) => { const q = E(prog(t, inn.t + i * 0.09, P.enterDur)); ln.style.transform = 'translateY(' + ((1 - q) * 110).toFixed(2) + '%)'; }); }
    }
    if (out) { const ko = EO(prog(t, out.t, 0.35)); o *= 1 - ko; blur += ko * 8; sc *= 1 + 0.05 * ko; }
    if (el.type === 'path') {
      const dr = at(el, 'draw'); const kk = dr ? IO(prog(t, dr.t, dr.dur || 0.4)) : 1;
      for (const p of [n.dom, n.halo].filter(Boolean)) { p.style.strokeDashoffset = n.len * (1 - kk); p.style.opacity = kk > 0 ? 1 : 0; }
      if (n.comet) { const pt = n.dom.getPointAtLength(n.len * kk); n.comet.setAttribute('cx', pt.x); n.comet.setAttribute('cy', pt.y); n.comet.style.opacity = kk > 0 && (kk < 1 || el.dotEnd) ? (el.dotEnd && kk >= 1 ? 0.9 : 1) : 0; }
      continue;
    }
    if (el.type === 'card' || el.type === 'dot' || el.type === 'orb') {
      const act = at(el, 'active'), done = at(el, 'done'), dim = at(el, 'dim');
      const a = act ? prog(t, act.t, 0.4) * (1 - (done ? prog(t, done.t, 0.45) : 0)) : 0;
      let pulse = 0; for (const p of all(el, 'pulse')) { const q = prog(t, p.t, 0.7); pulse = Math.max(pulse, q > 0 && q < 1 ? Math.sin(Math.PI * q) : (q >= 1 ? 0.35 : 0)); }
      const glow = Math.max(a, pulse);
      if (el.type === 'card') {
        n.heat.style.opacity = String(glow);
        n.dom.style.borderColor = glow > 0.05 ? hexA(el.accent, 0.5 + 0.5 * glow) : hexA(el.border, 0.9);
        n.dom.style.boxShadow = '0 ' + Math.round(el.h * 0.08) + 'px ' + Math.round(el.h * 0.22) + 'px rgba(0,0,0,' + (DARK ? 0.55 : 0.18) + ')' + (BLOOM && glow > 0 ? ', 0 0 ' + Math.round(el.h * 0.35 * glow) + 'px ' + hexA(el.accent, 0.5 * BLOOM * glow) : '');
        sc *= 1 + 0.045 * a;
      }
      if (el.type === 'dot') { const h = n.dom.querySelector('.halo'); const q = act ? prog(t, act.t, 0.9) : 0; h.style.opacity = String(q > 0 && q < 1 ? 1 - q : 0); h.style.transform = 'scale(' + (1 + q * 1.4) + ')'; sc *= 1 + 0.5 * a; }
      if (el.type === 'orb') { const q = ((t - (act ? act.t : 0)) % 1.6) / 1.6; n.pulse.style.opacity = String(act && t >= act.t ? 0.6 * (1 - q) : 0); n.pulse.style.transform = 'scale(' + (1 + q * 0.5) + ')'; sc *= 1 + 0.02 * Math.sin(t * 2.1); }
      if (dim) { const q = prog(t, dim.t, 0.5); o *= 1 - (DARK ? 0.45 : 0.55) * q; blur += (L.depthBlur || 0) * q; gray = (DARK ? 0.7 : 0.3) * q; bright = DARK ? 1 - 0.35 * q : 1; sc *= 1 - 0.05 * q; }
      if (done && !dim) { const q = prog(t, done.t, 0.45); o *= 1 - 0.25 * q; blur += (L.depthBlur || 0) * 0.35 * q; }
    }
    if (el.type === 'text') {
      const so = at(el, 'soften'); if (so) { const q = prog(t, so.t, 0.45); o *= 1 - 0.5 * q; blur += (L.depthBlur || 0) * 0.5 * q; }
      const w = at(el, 'words');
      if (w) {
        o = 1; rise = 0; sc = 1; blur = 0;
        clip = null;
        if (GR === 'editorial' && n.lines.length) n.lines.forEach((ln, i) => { const q = E(prog(t, w.t + i * 0.22, P.enterDur * 1.1)); ln.style.transform = 'translateY(' + ((1 - q) * 110).toFixed(2) + '%)'; });
        else n.words.forEach((s, i) => {
          const q = prog(t, w.t + (w.dur || 0.6) * i / Math.max(1, n.words.length), P.enterDur * 0.9), e = E(q);
          if (GR === 'kinetic') { s.style.opacity = Math.min(1, e * 1.3); s.style.transform = 'translateY(' + ((1 - e) * H * 0.04) + 'px) scale(' + (0.86 + 0.14 * BACK(q)) + ')'; s.style.filter = q < 1 ? 'blur(' + ((1 - e) * (L.enterBlur || 0)).toFixed(2) + 'px)' : 'none'; }
          else { const f = IO(q); s.style.opacity = f; s.style.transform = 'translateY(' + ((1 - f) * H * 0.012) + 'px)'; s.style.letterSpacing = ((1 - f) * 0.06).toFixed(3) + 'em'; s.style.filter = 'none'; }
        });
      }
      if (el.count != null) { const c = at(el, 'count'); const q = c ? E(prog(t, c.t, c.dur || 1)) : 1; n.dom.firstChild.firstChild.textContent = el.lines[0].replace(/\d+/, String(Math.round(el.count * q))); }
    }
    if (el.type === 'rect') { const g = at(el, 'grow'); const q = g ? E(prog(t, g.t, 0.55)) : 1; n.dom.style.opacity = q > 0 ? String(o || 1) : '0'; n.dom.style.transform = 'scaleX(' + q + ')'; if (!el.wheel) continue; o = q > 0 ? 1 : 0; }
    if (el.type === 'ring') { const f = at(el, 'fill'); const q = f ? IO(prog(t, f.t, f.dur || 1)) : 1; n.arc.setAttribute('stroke-dashoffset', n.circ * (1 - el.value * q)); }
    if (el.type === 'media') {
      let zz = 1, mx = 0, my = 0;
      for (const f of el.focus) { const q = IO(prog(t, f.at, 0.9)) * (f.until ? 1 - IO(prog(t, f.until, 0.7)) : 1); if (q > 0) { const [rx, ry, rw, rh] = f.rect; const z2 = 1 + (f.zoom - 1) * q; const cx = rx + rw / 2, cy = ry + rh / 2; zz = z2; mx = -(cx * el.w * z2 - el.w / 2) * q; my = -(cy * el.h * z2 - el.h / 2) * q; mx = Math.min(0, Math.max(el.w - el.w * z2, mx)); my = Math.min(0, Math.max(el.h - el.h * z2, my)); } }
      n.video.style.transform = 'translate(' + mx + 'px,' + my + 'px) scale(' + (zz * (1 + 0.03 * prog(t, 0, P.duration))) + ')';
    }
    if (el.type === 'ambient' && media) { try { n.amb.drawImage(media.video, 0, 0, 96, 54); } catch (e) {} }
    if (el.wheel) {
      // tambor: distância do centro do quadro (no espaço da câmera) inclina, desfoca e esmaece
      const cy = (el.y + el.h / 2 - cam.y) * z / H;
      const d = Math.abs(cy);
      o *= cl(1 - Math.max(0, d - 0.08) * 1.6, 0.12, 1); blur += Math.max(0, d - 0.08) * (L.depthBlur || 0) * 2.2;
      if (P.hudBottom) { const top = H / 2 + (el.y - cam.y) * z; o *= cl((top - P.hudBottom - H * 0.02) / (H * 0.08), 0, 1); }
      n.dom.style.transform = 'translateY(' + rise + 'px) perspective(' + W + 'px) rotateX(' + (-cy * 38).toFixed(2) + 'deg) scale(' + (sc * (1 - Math.min(0.25, d * 0.35))) + ')';
      n.dom.style.transformOrigin = '0 50%';
      n.dom.style.opacity = o; n.dom.style.filter = blur > 0.2 ? 'blur(' + blur.toFixed(2) + 'px)' : 'none';
      continue;
    }
    n.dom.style.opacity = o;
    n.dom.style.clipPath = clip || 'none';
    n.dom.style.transform = 'translateY(' + rise + 'px) scale(' + sc + ')';
    const f = (blur > 0.2 ? 'blur(' + blur.toFixed(2) + 'px) ' : '') + (gray > 0.01 ? 'grayscale(' + gray.toFixed(2) + ') ' : '') + (bright < 0.99 ? 'brightness(' + bright.toFixed(2) + ')' : '');
    n.dom.style.filter = f || 'none';
  }
  drawFinish(t);
};
window.__creativeRender(0);
})();`;

/** Gera o HTML (modo code) da composição. Vídeos ficam no markup para o adaptador resolver asset:ID. */
function html(planObj, { media = [] } = {}) {
  const videos = media.map(m => `<video id="media-${m.id}" muted playsinline preload="auto" data-start="0" data-media-start="${r3(m.start || 0)}" src="asset:${m.id}"></video>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:${planObj.layout === 'overlay' ? 'transparent' : planObj.palette.bg}}#bg,#stage{position:absolute;left:0;top:0;width:${planObj.width}px;height:${planObj.height}px;transform-origin:50% 50%;overflow:hidden}</style></head><body><div id="bg"></div><div id="stage"></div><div style="display:none">${videos}</div><script>${RUNTIME}</script></body></html>`;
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

module.exports = { narrativeScenes: { build, layout, iconFor, fit, textWidth, lookOf, KINDS, ICONS, LOOK_VERSION } };
