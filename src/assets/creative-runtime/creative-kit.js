/**
 * Creative Kit 1 — utilitários determinísticos para composições originais (import from 'creative/kit').
 *
 * Extraído da produção "A linha" e generalizado: nada aqui impõe estilo. São mecanismos de
 * tempo (janelas, easing, bezier, mola, trilhas de keyframes), sincronia com a fala/eventos
 * (window.__creativeContext), câmera 2D (enquadrar um retângulo) e 3D (pinhole para Canvas 2D),
 * tipografia por palavra (subida/blur/opacidade) e traçados progressivos.
 * Tudo é função pura de t: nenhum estado entre quadros, nenhum relógio real.
 */
export const VERSION = 'creative-kit/1';

/**
 * Contexto 2D seguro para o render determinístico. Sob SwiftShader, um canvas acelerado com ctx.filter
 * (blur, brilho) pode devolver a camada filtrada do quadro ANTERIOR — a verificação de determinismo rejeita.
 * Canvas em CPU (willReadFrequently) não tem esse problema; reset() limpa estado e transformações por quadro.
 * Prefira um canvas visível do tamanho da cena e poucos offscreens: canvases em CPU ocupam a memória do Job (1,5 GiB).
 */
export function canvas2d(el, { alpha = true } = {}) {
  const c = typeof el === 'string' ? document.querySelector(el) : el;
  const ctx = c.getContext('2d', { willReadFrequently: true, alpha });
  ctx.frame = () => { ctx.reset(); return ctx; };
  return ctx;
}

/* ---------------- tempo e easing ---------------- */
export const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
export const lerp = (a, b, k) => a + (b - a) * k;
export const mix = (a, b, k) => Array.isArray(a) ? a.map((v, i) => lerp(v, b[i], k)) : lerp(a, b, k);
/** progresso 0..1 de t dentro de [a, b] */
export const seg = (t, a, b) => clamp((t - a) / Math.max(1e-9, b - a));
export const smooth = k => k * k * (3 - 2 * k);
export const ease = {
  linear: k => k,
  inQuad: k => k * k, outQuad: k => 1 - (1 - k) ** 2, inOutQuad: k => k < .5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2,
  inCubic: k => k ** 3, outCubic: k => 1 - (1 - k) ** 3, inOutCubic: k => k < .5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2,
  outQuint: k => 1 - (1 - k) ** 5, inOutQuint: k => k < .5 ? 16 * k ** 5 : 1 - (-2 * k + 2) ** 5 / 2,
  outExpo: k => k >= 1 ? 1 : 1 - 2 ** (-10 * k), inOutExpo: k => k <= 0 ? 0 : k >= 1 ? 1 : k < .5 ? 2 ** (20 * k - 10) / 2 : (2 - 2 ** (-20 * k + 10)) / 2,
  outBack: k => { const c = 1.70158; return 1 + (c + 1) * (k - 1) ** 3 + c * (k - 1) ** 2; },
  inOutSine: k => -(Math.cos(Math.PI * k) - 1) / 2,
  smooth
};
/** curva CSS cubic-bezier(x1,y1,x2,y2) → função k→valor (Newton + bisseção, determinística) */
export function bezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx, cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const X = u => ((ax * u + bx) * u + cx) * u, Y = u => ((ay * u + by) * u + cy) * u, dX = u => (3 * ax * u + 2 * bx) * u + cx;
  return k => {
    if (k <= 0) return 0; if (k >= 1) return 1;
    let u = k;
    for (let i = 0; i < 8; i++) { const e = X(u) - k, d = dX(u); if (Math.abs(e) < 1e-6) return Y(u); if (Math.abs(d) < 1e-6) break; u -= e / d; }
    let lo = 0, hi = 1; u = k;
    for (let i = 0; i < 30; i++) { const x = X(u); if (Math.abs(x - k) < 1e-6) break; if (x < k) lo = u; else hi = u; u = (lo + hi) / 2; }
    return Y(u);
  };
}
/** mola amortecida analítica: posição 0→1 em função do tempo desde o gatilho (s) */
export function spring(dt, { stiffness = 170, damping = 18, mass = 1 } = {}) {
  if (dt <= 0) return 0;
  const w0 = Math.sqrt(stiffness / mass), z = damping / (2 * Math.sqrt(stiffness * mass));
  if (z < 1) { const wd = w0 * Math.sqrt(1 - z * z); return 1 - Math.exp(-z * w0 * dt) * (Math.cos(wd * dt) + (z * w0 / wd) * Math.sin(wd * dt)); }
  return 1 - Math.exp(-w0 * dt) * (1 + w0 * dt);
}
const easeOf = e => typeof e === 'function' ? e : Array.isArray(e) ? bezier(...e) : ease[e] || ease.inOutCubic;
/** janela com easing: 0 antes de at, 1 depois de at+dur */
export const win = (t, at, dur, e = 'outCubic') => easeOf(e)(seg(t, at, at + dur));

/* ---------------- tempo de leitura ----------------
 * O render mede quanto tempo cada texto fica legível (readability.items, código TEXT_TOO_FAST).
 * Use hold() para que um texto nunca saia antes de dar tempo de ler: ~200 palavras/min + tempo para o
 * olho achar o texto; menos quando o texto repete a fala do momento (spoken). */
const foldWords = text => String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean).length;
/** Segundos mínimos de leitura de um texto (ou de n palavras). */
export function readTime(text, { spoken = false } = {}) {
  const n = typeof text === 'number' ? text : foldWords(text);
  return spoken ? Math.min(2.5, Math.max(0.45, 0.25 + n / 5)) : Math.min(4.5, Math.max(0.8, 0.45 + n / 3.3));
}
/** Instante mínimo em que um texto que entra em `at` pode começar a sair. */
export const readEnd = (at, text, { inDur = .25, spoken = false, min = 0 } = {}) => at + inDur + Math.max(min, readTime(text, { spoken }));
/** Opacidade 0..1 de um texto que entra em `at` e fica pelo menos o tempo de leitura (ou até `until`, se maior). */
export function hold(t, at, text, { inDur = .25, outDur = .2, until = null, spoken = false, min = 0, e = 'outCubic' } = {}) {
  const end = Math.max(until ?? -Infinity, readEnd(at, text, { inDur, spoken, min }));
  return win(t, at, inDur, e) * (1 - win(t, end, outDur, 'inQuad'));
}
/**
 * Trilha de keyframes: keys = [{ t, v, e? }] ou [[t, v, e?]]; v número ou array (posição, cor, câmera).
 * e = nome do easing, [x1,y1,x2,y2] ou função, aplicado no trecho que TERMINA nesse keyframe.
 */
export function track(keys, t) {
  const K = keys.map(k => Array.isArray(k) ? { t: k[0], v: k[1], e: k[2] } : k);
  if (!K.length) return 0;
  if (t <= K[0].t) return K[0].v;
  for (let i = 1; i < K.length; i++) if (t < K[i].t) return mix(K[i - 1].v, K[i].v, easeOf(K[i].e)(seg(t, K[i - 1].t, K[i].t)));
  return K[K.length - 1].v;
}
/** velocidade aproximada de uma trilha (unidades/s) — útil para motion blur proporcional */
export const speed = (fn, t, dt = 1 / 60) => { const a = fn(t), b = fn(t + dt); return Array.isArray(a) ? Math.hypot(...a.map((v, i) => b[i] - v)) / dt : Math.abs(b - a) / dt; };
/** gerador pseudoaleatório com semente (mulberry32) */
export function rng(seed = 1) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), a | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

/* ---------------- contexto: fala, envelope, marcadores, relógio global ---------------- */
const fold = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9%$]+/g, ' ').trim();
export const context = () => window.__creativeContext || { words: [], markers: [], timeOffset: 0 };
/** relógio do mundo: t local + timeOffset (várias composições compartilham um mundo contínuo) */
export const worldTime = t => t + (context().timeOffset || 0);
/* ---------------- mundo persistente (creative_world): objetos e estados entre planos ---------------- */
/** descrição do mundo deste plano: { id, shotId, from, to, objects:[{id,description,roles}], state } ou null */
export const world = () => context().world || null;
/** plano atual: { id, from, to } (tempo do mundo) ou null */
export const shot = () => { const w = world(); return w ? { id: w.shotId, from: w.from, to: w.to } : null; };
/**
 * Estado compartilhado ao longo do tempo do MUNDO. keys = [{ at, ...props }] (ordenado por at).
 * Números são interpolados (easing por chave: e), demais valores mudam no instante `at`.
 * Ex.: stateAt(world().state.chart, worldTime(t)) → { value: 42, label: 'Mar' }.
 * Assim um gráfico/objeto evolui com a história e cada plano mostra o estado correto.
 */
export function stateAt(keys, wt, dur = .6) {
  if (!Array.isArray(keys) || !keys.length) return {};
  let prev = keys[0];
  if (wt <= prev.at) return { ...prev };
  for (let i = 1; i < keys.length; i++) {
    const k = keys[i];
    if (wt < k.at) return { ...prev };
    const d = k.dur ?? dur, p = d > 0 ? easeOf(k.e)(seg(wt, k.at, k.at + d)) : 1, out = { ...k };
    for (const key of Object.keys(k)) if (typeof k[key] === 'number' && typeof prev[key] === 'number' && !['at', 'dur'].includes(key)) out[key] = lerp(prev[key], k[key], p);
    if (p < 1 && wt < k.at + d) { prev = out; if (i === keys.length - 1 || wt < keys[i + 1].at) return out; continue; }
    prev = out;
  }
  return { ...prev };
}
/** papel atual de um objeto persistente (roles:[{at, meaning}]) no tempo do mundo */
export function roleOf(objectId, wt) {
  const o = (world()?.objects || []).find(x => x.id === objectId);
  if (!o?.roles?.length) return null;
  let cur = null; for (const r of o.roles) if (wt >= r.at) cur = r;
  return cur;
}

/** palavras sincronizadas (tempo local da composição) */
export const words = () => context().words || [];
/** índice da palavra falada em t (ou -1) */
export const wordIndexAt = t => { const w = words(); for (let i = 0; i < w.length; i++) if (t >= w[i].start && t < w[i].end) return i; return -1; };
/**
 * Instante (s, tempo local) em que a fala diz `text` (uma ou várias palavras, sem acento/caixa).
 * nth escolhe a ocorrência (0 = primeira); edge 'start' | 'end'. Sem fala correspondente → fallback.
 * Assim a animação acompanha a narração mesmo se o corte mudar: basta reaplicar sync.
 */
export function cue(text, { nth = 0, edge = 'start', fallback = null, after = -Infinity } = {}) {
  const target = fold(text).split(' ').filter(Boolean), w = words();
  if (!target.length) return fallback;
  let found = 0;
  for (let i = 0; i + target.length <= w.length; i++) {
    if (w[i].start < after) continue;
    let ok = true;
    for (let j = 0; j < target.length; j++) if (fold(w[i + j].text) !== target[j]) { ok = false; break; }
    if (ok && found++ === nth) return edge === 'end' ? w[i + target.length - 1].end : w[i].start;
  }
  return fallback;
}
/** marcador da timeline pelo rótulo (tempo local) */
export const marker = (label, fallback = null) => (context().markers || []).find(m => fold(m.label) === fold(label))?.time ?? fallback;
let envCache = null;
/** envelope de áudio 0..1 em t (interpolado), se sync.envelope foi pedido; 0 sem envelope */
export function env(t) {
  const e = context().envelope;
  if (!e?.data) return 0;
  if (!envCache || envCache.src !== e.data) { const bin = atob(e.data); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); envCache = { src: e.data, a }; }
  const x = t * e.fps, i = Math.floor(x), a = envCache.a;
  if (i < 0 || i >= a.length) return 0;
  return lerp(a[i], a[Math.min(a.length - 1, i + 1)], x - i) / 255;
}

/* ---------------- câmera 2D: enquadrar regiões ---------------- */
/** câmera {x,y,zoom,rotation} que enquadra o retângulo [x,y,w,h] (px da cena) com margem */
export function focusRect([x, y, w, h], W, H, margin = .12) {
  const zoom = Math.min(W * (1 - 2 * margin) / Math.max(1, w), H * (1 - 2 * margin) / Math.max(1, h));
  return { x: x + w / 2, y: y + h / 2, zoom, rotation: 0 };
}
/** aplica a câmera 2D ao contexto Canvas (centro da câmera vai ao centro da tela) */
export function applyCamera(ctx, cam, W, H) {
  ctx.translate(W / 2, H / 2); ctx.rotate((cam.rotation || 0) * Math.PI / 180); ctx.scale(cam.zoom || 1, cam.zoom || 1); ctx.translate(-cam.x, -cam.y);
}
/** mesma câmera como transform CSS (para DOM/SVG em um contêiner do tamanho da cena) */
export const cameraCSS = (cam, W, H) => `translate(${W / 2}px,${H / 2}px) rotate(${cam.rotation || 0}deg) scale(${cam.zoom || 1}) translate(${-cam.x}px,${-cam.y}px)`;
/** interpola câmeras com zoom em escala logarítmica (zoom percebido uniforme) */
export const mixCamera = (a, b, k) => ({ x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), zoom: Math.exp(lerp(Math.log(a.zoom || 1), Math.log(b.zoom || 1), k)), rotation: lerp(a.rotation || 0, b.rotation || 0, k) });
/** trilha de câmeras: keys [{ t, cam, e }] */
export function cameraTrack(keys, t) {
  if (t <= keys[0].t) return keys[0].cam;
  for (let i = 1; i < keys.length; i++) if (t < keys[i].t) return mixCamera(keys[i - 1].cam, keys[i].cam, easeOf(keys[i].e)(seg(t, keys[i - 1].t, keys[i].t)));
  return keys[keys.length - 1].cam;
}
/** blur de movimento (px) proporcional à velocidade em px/s; 0 abaixo do limiar */
export const motionBlur = (pxPerSecond, { threshold = 600, k = .004, max = 8 } = {}) => clamp((pxPerSecond - threshold) * k, 0, max);

/* ---------------- câmera 3D pinhole (Canvas 2D) ---------------- */
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => { const l = Math.hypot(...a) || 1; return a.map(v => v / l); };
/** câmera olhando de pos para target, distância focal f (px) */
export function camera3d(pos, target, f = 1000, up = [0, 1, 0]) { const fw = norm(sub(target, pos)), right = norm(cross(up, fw)); return { pos, fw, right, up: cross(fw, right), f }; }
/** projeta ponto 3D → [x, y, escala, profundidade] na tela W×H (null atrás da câmera) */
export function project(cam, p, W, H, near = 20) {
  const d = sub(p, cam.pos), z = dot(d, cam.fw); if (z < near) return null;
  const s = cam.f / z; return [W / 2 + dot(d, cam.right) * s, H / 2 - dot(d, cam.up) * s, s, z];
}

/* ---------------- tipografia e traçados ---------------- */
/**
 * Desenha palavras (Canvas 2D) que entram uma a uma: [[texto, instante, cor?], ...].
 * opts: font, size, x, y, gap, rise (px), blur (px), dur (s), out (0..1 saída), align
 */
export function revealWords(ctx, items, t, { font = 'Inter', weight = 700, size = 64, x = 0, y = 0, gap = .28, rise = 18, blur = 10, dur = .45, out = 0, color = '#fff', align = 'left', e = 'outCubic' } = {}) {
  ctx.save(); ctx.font = `${weight} ${size}px ${font}`; ctx.textBaseline = 'alphabetic';
  const widths = items.map(([w]) => ctx.measureText(w).width), sp = size * gap, total = widths.reduce((a, b) => a + b, 0) + sp * (items.length - 1);
  let cx = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x;
  items.forEach(([w, at, col], i) => {
    const k = win(t, at, dur, e) * (1 - out);
    if (k > 0.001) {
      ctx.globalAlpha = k; ctx.fillStyle = col || color;
      ctx.filter = blur && k < .999 ? `blur(${((1 - k) * blur).toFixed(2)}px)` : 'none';
      ctx.fillText(w, cx, y + (1 - k) * rise);
    }
    cx += widths[i] + sp;
  });
  ctx.restore();
}
/** palavras de um texto distribuídas a partir da fala: cada palavra entra quando é dita (cue) */
export function wordsFromSpeech(text, { after = -Infinity, fallbackStart = 0, step = .18 } = {}) {
  const list = String(text).split(/\s+/).filter(Boolean); let last = after;
  return list.map((w, i) => { const at = cue(w, { after: last, fallback: null }); const time = at ?? (last > -Infinity ? last + step : fallbackStart + i * step); last = time + 1e-3; return [w, time]; });
}
/** DOM: separa o texto de um elemento em <span> por palavra (uma vez) e devolve os spans */
export function splitWords(el) {
  if (el.__kitWords) return el.__kitWords;
  const parts = el.textContent.split(/(\s+)/); el.textContent = '';
  el.__kitWords = parts.filter(p => p).map(p => { if (/^\s+$/.test(p)) { el.append(p); return null; } const s = document.createElement('span'); s.textContent = p; s.style.display = 'inline-block'; s.style.willChange = 'transform, opacity, filter'; el.append(s); return s; }).filter(Boolean);
  return el.__kitWords;
}
/** DOM: anima spans por palavra em t (stagger ou instantes por palavra) */
export function animateWords(spans, t, { at = 0, stagger = .08, times = null, dur = .45, rise = 24, blur = 8, scale = 1, e = 'outCubic' } = {}) {
  spans.forEach((s, i) => {
    const k = win(t, times ? times[i] : at + i * stagger, dur, e);
    s.style.opacity = k.toFixed(3);
    s.style.transform = `translateY(${((1 - k) * rise).toFixed(2)}px) scale(${lerp(scale, 1, k).toFixed(4)})`;
    s.style.filter = blur && k < .999 ? `blur(${((1 - k) * blur).toFixed(2)}px)` : 'none';
  });
}
/** comprimento de uma polilinha [[x,y],...] */
export const pathLength = pts => pts.reduce((a, p, i) => i ? a + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0, 0);
/** desenha a fração k (0..1) de uma polilinha — conectores, setas e sublinhados que "crescem" */
export function strokePartial(ctx, pts, k) {
  if (k <= 0 || pts.length < 2) return null;
  const L = pathLength(pts) * clamp(k); let acc = 0;
  ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    const seglen = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (acc + seglen >= L) { const u = (L - acc) / (seglen || 1), x = lerp(pts[i - 1][0], pts[i][0], u), y = lerp(pts[i - 1][1], pts[i][1], u); ctx.lineTo(x, y); ctx.stroke(); return [x, y]; }
    ctx.lineTo(pts[i][0], pts[i][1]); acc += seglen;
  }
  ctx.stroke(); return pts[pts.length - 1];
}
/** amostra uma curva cúbica de Bézier em n pontos (para strokePartial) */
export const cubicPoints = (p0, p1, p2, p3, n = 48) => Array.from({ length: n + 1 }, (_, i) => { const u = i / n, v = 1 - u; return [0, 1].map(j => v * v * v * p0[j] + 3 * v * v * u * p1[j] + 3 * v * u * u * p2[j] + u * u * u * p3[j]); });
/** SVG: fração visível de um <path> (stroke-dasharray), para diagramas em SVG */
export function drawSvgPath(pathEl, k) { const L = pathEl.__kitLen ??= pathEl.getTotalLength(); pathEl.style.strokeDasharray = `${L}`; pathEl.style.strokeDashoffset = `${(L * (1 - clamp(k))).toFixed(2)}`; }
/** contador numérico com casas decimais e separador local */
export const countUp = (t, at, dur, from, to, { decimals = 0, locale = 'pt-BR', e = 'outCubic' } = {}) => lerp(from, to, win(t, at, dur, e)).toLocaleString(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
