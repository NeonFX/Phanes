/**
 * Creative Kit 1 — utilitários determinísticos para composições originais (import from 'creative/kit').
 *
 * Extraído da produção "A linha" e generalizado: nada aqui impõe estilo. São mecanismos de
 * tempo (janelas, easing, bezier, mola, trilhas de keyframes), sincronia com a fala/eventos
 * (window.__creativeContext), câmera 2D (enquadrar um retângulo) e 3D (pinhole para Canvas 2D),
 * tipografia por palavra (subida/blur/opacidade) e traçados progressivos.
 * Tudo é função pura de t: nenhum estado entre quadros, nenhum relógio real.
 */
export const VERSION = 'creative-kit/2';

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

/* =====================================================================================================
 * Creative Kit 2 — primitivas de autoria combináveis (16/11/2026).
 * Implementação original. Conceitos estudados (sem copiar código): árvore de nós com transformações
 * herdadas e câmera que segue nós (Motion Canvas, MIT), sequências/overlap como dados (flow all/chain/
 * sequence do Motion Canvas), cascatas com offsets curtos e revelações de UI (registry HyperFrames,
 * Apache-2.0), contrato "tudo é função pura de t" e física em forma fechada (motion3js, só estudo).
 * Nada aqui define aparência: são mecanismos. Continua valendo: nenhum estado entre quadros.
 * Catálogo de técnicas com exemplos: creative_catalog action=techniques.
 * ===================================================================================================== */

/* ---------------- movimento: antecipação, overshoot, mola com alvo móvel, seguir com atraso ---------------- */
/** antecipação: recua `amount` na primeira fração `split` e depois avança até 1 (k 0..1) */
export function anticipate(k, { amount = .12, split = .28, e = 'outCubic' } = {}) {
  k = clamp(k); if (k < split) return -amount * ease.inOutSine(k / split);
  return lerp(-amount, 1, easeOf(e)((k - split) / (1 - split)));
}
/** overshoot ajustável (0 = outCubic, 1.7 ≈ outBack) */
export const overshoot = (k, s = 1.70158) => { k = clamp(k); return 1 + (s + 1) * (k - 1) ** 3 + s * (k - 1) ** 2; };
/**
 * Mola que persegue alvos que mudam no tempo, com velocidade contínua entre as mudanças.
 * keys = [{ t, v }] ou [[t, v]] (v número ou array). Exato por superposição: cada mudança de alvo é um
 * degrau filtrado pela mesma mola linear → nunca "pula" quando o alvo muda no meio de um movimento.
 */
export function springTrack(keys, t, opts = {}) {
  const K = keys.map(k => Array.isArray(k) ? { t: k[0], v: k[1] } : k);
  if (!K.length) return 0;
  let out = Array.isArray(K[0].v) ? [...K[0].v] : K[0].v;
  for (let i = 1; i < K.length; i++) {
    if (t <= K[i].t) break;
    const s = spring(t - K[i].t, opts), a = K[i - 1].v, b = K[i].v;
    out = Array.isArray(out) ? out.map((o, j) => o + (b[j] - a[j]) * s) : out + (b - a) * s;
  }
  return out;
}
/**
 * Seguir com atraso (média exponencial do passado de fn): câmera que acompanha um objeto com inércia,
 * rótulo que "chega depois" do objeto. Pura: amostra fn em [t-4·lag, t] (antes de 0, usa fn(0)).
 * fn(t) devolve número, array ou objeto plano de números (ex.: câmera {x,y,zoom}).
 */
export function follow(fn, t, { lag = .25, step = 1 / 60 } = {}) {
  if (lag <= 0) return fn(t);
  const n = Math.max(2, Math.ceil(4 * lag / step)); let acc = null, wsum = 0;
  const add = (v, w) => {
    if (acc === null) acc = typeof v === 'number' ? 0 : Array.isArray(v) ? v.map(() => 0) : Object.fromEntries(Object.keys(v).map(k => [k, 0]));
    if (typeof v === 'number') acc += v * w; else if (Array.isArray(v)) v.forEach((x, i) => { acc[i] += x * w; }); else for (const k of Object.keys(acc)) acc[k] += (v[k] ?? 0) * w;
  };
  for (let i = 0; i <= n; i++) { const s = i * step, w = Math.exp(-s / lag); add(fn(Math.max(0, t - s)), w); wsum += w; }
  if (typeof acc === 'number') return acc / wsum;
  if (Array.isArray(acc)) return acc.map(v => v / wsum);
  return Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, v / wsum]));
}
/** câmera que segue um ponto-alvo com atraso: target(t) → [x, y]; zoom número ou função de t */
export const followCamera = (target, t, { zoom = 1, lag = .35, lead = 0 } = {}) => {
  const p = follow(u => target(u + lead), t, { lag });
  return { x: p[0], y: p[1], zoom: typeof zoom === 'function' ? zoom(t) : zoom, rotation: 0 };
};

/* ---------------- sequências como dados (overlap, stagger, cadeia) ---------------- */
/**
 * Linha do tempo nomeada: steps = [[nome, duração, { overlap?, gap?, e?, at? }], ...] a partir de `at`.
 * overlap > 0 começa o passo antes de o anterior terminar (sobreposição, follow-through); at fixa o
 * início (ex.: um cue da fala) sem quebrar a cadeia seguinte.
 * Devolve { start(n), end(n), k(n, t) progresso com easing, active(t) nome atual, total }.
 */
export function sequence(steps, { at = 0, e = 'outCubic' } = {}) {
  const map = new Map(); let cur = at;
  for (const [name, dur, o = {}] of steps) { const s = o.at ?? (cur - (o.overlap || 0) + (o.gap || 0)); map.set(name, { s, d: dur, e: o.e || e }); cur = s + dur; }
  const get = n => { const x = map.get(n); if (!x) throw new Error(`sequence: passo desconhecido ${n}`); return x; };
  return {
    total: cur - at, start: n => get(n).s, end: n => get(n).s + get(n).d,
    k: (n, t) => { const x = get(n); return easeOf(x.e)(seg(t, x.s, x.s + x.d)); },
    active: t => { let a = null; for (const [n, x] of map) if (t >= x.s) a = n; return a; }
  };
}
/** stagger: início do i-ésimo item de n distribuídos em `span` s (from: 'start'|'end'|'center'|'edges') */
export function stagger(i, n, { at = 0, each = null, span = .6, from = 'start' } = {}) {
  const mid = (n - 1) / 2, maxOrder = from === 'center' || from === 'edges' ? mid : n - 1;
  const step = each ?? (maxOrder > 0 ? span / maxOrder : 0);
  const order = from === 'end' ? n - 1 - i : from === 'center' ? Math.abs(i - mid) : from === 'edges' ? mid - Math.abs(i - mid) : i;
  return at + order * step;
}

/* ---------------- árvore de objetos: hierarquia de transformações ---------------- */
const val = (v, t, n) => typeof v === 'function' ? v(t, n) : v;
/**
 * Nó de cena (Canvas 2D). Props podem ser valores ou funções de t:
 *   id, x, y, rotation (graus), scale (número ou [sx, sy]), origin [ox, oy] (pivô local), opacity,
 *   visible, clip(ctx, t) (define um path de recorte local), draw(ctx, t, node) (desenho local), blend.
 * Filhos herdam transformação e opacidade. Uma composição pode mover um "grupo" inteiro (cartão +
 * rótulo + ícone) e a câmera pode seguir qualquer nó por id (locate).
 */
export const node = (props = {}, children = []) => ({ ...props, children });
function localMatrix(n, t) {
  const s = val(n.scale, t, n) ?? 1, [sx, sy] = Array.isArray(s) ? s : [s, s], o = val(n.origin, t, n) || [0, 0];
  return new DOMMatrix().translate(val(n.x, t, n) || 0, val(n.y, t, n) || 0).rotate(val(n.rotation, t, n) || 0).scale(sx, sy).translate(-o[0], -o[1]);
}
/** desenha a árvore em t (ctx no espaço do pai: aplique a câmera antes) */
export function drawTree(ctx, n, t, alpha = 1) {
  if (val(n.visible, t, n) === false) return;
  const a = alpha * (val(n.opacity, t, n) ?? 1); if (a <= .001) return;
  ctx.save(); const m = localMatrix(n, t); ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
  ctx.globalAlpha = a; if (n.blend) ctx.globalCompositeOperation = val(n.blend, t, n);
  if (n.clip) { ctx.beginPath(); n.clip(ctx, t, n); ctx.clip(); }
  if (n.draw) n.draw(ctx, t, n);
  for (const c of n.children || []) drawTree(ctx, c, t, a);
  ctx.restore();
}
/** matriz do nó `id` no espaço da raiz (null se não existir) */
export function worldMatrix(root, id, t, parent = new DOMMatrix()) {
  const m = parent.multiply(localMatrix(root, t));
  if (root.id === id) return m;
  for (const c of root.children || []) { const r = worldMatrix(c, id, t, m); if (r) return r; }
  return null;
}
/** posição (espaço da raiz) de um ponto local do nó `id` — câmeras, conectores e rótulos que seguem objetos */
export function locate(root, id, t, local = [0, 0]) { const m = worldMatrix(root, id, t); if (!m) return null; const p = m.transformPoint(new DOMPoint(local[0], local[1])); return [p.x, p.y]; }

/* ---------------- câmera 2D: espaço, profundidade e mapeamento ---------------- */
/** câmera de uma camada em profundidade `depth` (1 = plano da ação; >1 mais longe, move menos; <1 primeiro plano, move mais) */
export function parallax(cam, depth = 1, anchor = null) {
  const a = anchor || { x: cam.x, y: cam.y }, d = Math.max(.05, depth);
  return { x: a.x + (cam.x - a.x) / d, y: a.y + (cam.y - a.y) / d, zoom: 1 + ((cam.zoom || 1) - 1) / d, rotation: (cam.rotation || 0) / d };
}
/** ponto do mundo → tela, pela câmera 2D (para sobrepor texto nítido a algo que a câmera move) */
export function toScreen(cam, [x, y], W, H) {
  const r = (cam.rotation || 0) * Math.PI / 180, z = cam.zoom || 1, dx = (x - cam.x) * z, dy = (y - cam.y) * z;
  return [W / 2 + dx * Math.cos(r) - dy * Math.sin(r), H / 2 + dx * Math.sin(r) + dy * Math.cos(r)];
}
/** retângulo do mundo → retângulo de tela (câmera sem rotação) */
export const rectToScreen = (cam, [x, y, w, h], W, H) => { const [a, b] = toScreen(cam, [x, y], W, H); return [a, b, w * (cam.zoom || 1), h * (cam.zoom || 1)]; };
/** desfoque de profundidade (px) para uma camada a `depth` quando o foco está em `focus` */
export const depthBlur = (depth, focus = 1, { k = 6, max = 14 } = {}) => clamp(Math.abs(Math.log(Math.max(.05, depth) / Math.max(.05, focus))) * k, 0, max);

/* ---------------- máscaras e revelações (chame dentro de save()/restore()) ---------------- */
/** recorte que revela a fração k de um retângulo, varrendo na direção `angle` (graus; 0 = da esquerda p/ direita) */
export function wipe(ctx, [x, y, w, h], k, { angle = 0 } = {}) {
  ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  const D = Math.hypot(w, h), r = angle * Math.PI / 180, c = Math.cos(r), s = Math.sin(r), cx = x + w / 2, cy = y + h / 2;
  const P = (u, v) => [cx + u * c - v * s, cy + u * s + v * c], e = -D / 2 + D * clamp(k);
  const q = [P(-D / 2, -D / 2), P(e, -D / 2), P(e, D / 2), P(-D / 2, D / 2)];
  ctx.beginPath(); ctx.moveTo(...q[0]); for (const p of q.slice(1)) ctx.lineTo(...p); ctx.closePath(); ctx.clip();
}
/** recorte circular (íris) de raio k·maxR em (cx, cy) */
export function iris(ctx, cx, cy, k, maxR) { ctx.beginPath(); ctx.arc(cx, cy, Math.max(0, clamp(k) * maxR), 0, Math.PI * 2); ctx.clip(); }
/** recorte em caixa arredondada [x,y,w,h,r] (use com boxMix para molduras que se transformam) */
export function clipBox(ctx, box) { ctx.beginPath(); roundRectPath(ctx, box); ctx.clip(); }

/* ---------------- formas, caminhos e morphing ---------------- */
/** caixa [x, y, w, h, r]: interpolação (um cartão vira tela cheia, um botão vira painel) */
export const boxMix = (a, b, k) => [0, 1, 2, 3, 4].map(i => lerp(a[i] ?? 0, b[i] ?? 0, k));
export function roundRectPath(ctx, [x, y, w, h, r = 0]) { const rr = Math.max(0, Math.min(r, w / 2, h / 2)); ctx.moveTo(x + rr, y); ctx.arcTo(x + w, y, x + w, y + h, rr); ctx.arcTo(x + w, y + h, x, y + h, rr); ctx.arcTo(x, y + h, x, y, rr); ctx.arcTo(x, y, x + w, y, rr); ctx.closePath(); }
/** ponto e ângulo (rad) na fração k de uma polilinha — motion paths, objetos que viajam orientados */
export function pathAt(pts, k) {
  const L = pathLength(pts), target = clamp(k) * L; let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], s = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (acc + s >= target || i === pts.length - 1) { const u = s ? clamp((target - acc) / s) : 0; return [lerp(a[0], b[0], u), lerp(a[1], b[1], u), Math.atan2(b[1] - a[1], b[0] - a[0])]; }
    acc += s;
  }
  return [pts[0][0], pts[0][1], 0];
}
/** reamostra uma polilinha (fechada ou não) em n pontos equidistantes */
export function resample(pts, n, closed = true) {
  const P = closed ? [...pts, pts[0]] : pts;
  return Array.from({ length: n }, (_, i) => pathAt(P, closed ? i / n : i / Math.max(1, n - 1)).slice(0, 2));
}
export const circlePoints = (cx, cy, r, n = 64) => Array.from({ length: n }, (_, i) => [cx + r * Math.cos(i / n * Math.PI * 2 - Math.PI / 2), cy + r * Math.sin(i / n * Math.PI * 2 - Math.PI / 2)]);
export const rectPoints = ([x, y, w, h]) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
/**
 * Morph entre duas formas fechadas (polígonos [[x,y],...]): reamostra para n pontos e alinha o ponto
 * inicial que minimiza a distância (evita torção). Para glifos/SVG complexos, prefira cross-fade.
 */
export function morph(a, b, k, n = 96) {
  const A = resample(a, n), B = resample(b, n); let best = 0, bestD = Infinity;
  for (let s = 0; s < n; s++) { let d = 0; for (let i = 0; i < n; i += 4) { const q = B[(i + s) % n]; d += (A[i][0] - q[0]) ** 2 + (A[i][1] - q[1]) ** 2; } if (d < bestD) { bestD = d; best = s; } }
  return A.map((p, i) => { const q = B[(i + best) % n]; return [lerp(p[0], q[0], k), lerp(p[1], q[1], k)]; });
}
export function polyPath(ctx, pts) { ctx.moveTo(pts[0][0], pts[0][1]); for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]); ctx.closePath(); }

/* ---------------- tipografia cinética ---------------- */
/**
 * Layout de texto medido (Canvas): quebra por largura, tracking em em, alinhamento.
 * Devolve { lines, words:[{ text, x, y, w, i, line }], width, height, size, font, tracking, lineHeight }.
 * Coordenadas relativas ao canto superior esquerdo da caixa; baseline em y + size·0.8.
 */
export function layoutText(ctx, text, { font = 'Inter', weight = 700, size = 64, maxWidth = Infinity, lineHeight = 1.12, tracking = 0, align = 'left' } = {}) {
  ctx.save(); const f = `${weight} ${size}px ${font}`; ctx.font = f;
  const tr = tracking * size, measure = s => ctx.measureText(s).width + tr * Math.max(0, [...s].length - 1), sp = measure(' ') + tr;
  const lines = []; let cur = [], w = 0, idx = 0;
  for (const para of String(text).split('\n')) {
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const ww = measure(word);
      if (cur.length && w + sp + ww > maxWidth) { lines.push({ words: cur, w }); cur = []; w = 0; }
      cur.push({ text: word, w: ww, i: idx++ }); w += (cur.length > 1 ? sp : 0) + ww;
    }
    lines.push({ words: cur, w }); cur = []; w = 0;
  }
  ctx.restore();
  const width = Math.min(maxWidth, Math.max(0, ...lines.map(l => l.w))), lh = size * lineHeight, words = [];
  lines.forEach((l, li) => {
    let x = align === 'center' ? (width - l.w) / 2 : align === 'right' ? width - l.w : 0; l.y = li * lh;
    for (const wd of l.words) { Object.assign(wd, { x, y: l.y, line: li }); words.push(wd); x += wd.w + sp; }
  });
  return { lines, words, width, height: lines.length * lh, size, font: f, tracking: tr, lineHeight: lh };
}
/** maior tamanho (entre min e max) cujo layout cabe na caixa [w, h] */
export function fitText(ctx, text, [w, h], { min = 18, max = 220, ...o } = {}) {
  let lo = min, hi = max, best = layoutText(ctx, text, { ...o, size: min, maxWidth: w });
  for (let i = 0; i < 14; i++) { const mid = (lo + hi) / 2, L = layoutText(ctx, text, { ...o, size: mid, maxWidth: w }); if (L.height <= h && L.width <= w + .5) { best = L; lo = mid; } else hi = mid; }
  return best;
}
function fillTracked(ctx, s, x, y, tr) { if (!tr) { ctx.fillText(s, x, y); return; } let cx = x; for (const ch of s) { ctx.fillText(ch, cx, y); cx += ctx.measureText(ch).width + tr; } }
/**
 * Desenha um layout com animação por unidade (word | line | char) em (x, y).
 * times: instantes por unidade (ex.: speechTimes da fala) ou stagger a partir de `at`.
 * from: estado de entrada em unidades de `size` { x, y, opacity, scale, rotate(graus), blur(px), tracking(em) }.
 * mask: true recorta cada palavra na própria linha (a palavra "sobe de trás da linha").
 * style(word, k, t) pode devolver { color, opacity, scale, y } por palavra (ênfase, palavra ativa).
 * out: 0..1 saída global. Devolve as caixas de cada palavra (para sublinhados, setas, conectores).
 */
export function drawText(ctx, L, t, { x = 0, y = 0, unit = 'word', at = 0, stagger: st = .06, times = null, dur = .5, e = 'outCubic', from = { y: .6, opacity: 0 }, mask = false, color = '#fff', style = null, out = 0 } = {}) {
  ctx.save(); ctx.font = L.font; ctx.textBaseline = 'alphabetic';
  const boxes = [], base = L.size * .8, o = 1 - clamp(out);
  for (const w of L.words) {
    const u = unit === 'line' ? w.line : w.i, t0 = times ? (times[u] ?? at) : at + u * st, k0 = win(t, t0, dur, e);
    const extra = style ? style(w, k0, t) || {} : {};
    const fy = (from.y || 0) * L.size, fx = (from.x || 0) * L.size, sc = lerp(from.scale ?? 1, 1, k0) * (extra.scale ?? 1);
    const op = lerp(from.opacity ?? 1, 1, k0) * o * (extra.opacity ?? 1), wx = x + w.x, wy = y + w.y;
    boxes.push({ text: w.text, i: w.i, line: w.line, x: wx, y: wy, w: w.w, h: L.lineHeight, k: k0 * o });
    if (op <= .002) continue;
    ctx.save();
    if (mask) { ctx.beginPath(); ctx.rect(wx - L.size * .3, wy - L.size * .05, w.w + L.size * .6, L.lineHeight + L.size * .05); ctx.clip(); }
    ctx.globalAlpha = op; ctx.fillStyle = extra.color || color;
    const cx = wx + w.w / 2, cy = wy + base * .65;
    ctx.translate(cx + (1 - k0) * fx, cy + (1 - k0) * fy + (extra.y || 0)); ctx.rotate((1 - k0) * (from.rotate || 0) * Math.PI / 180); ctx.scale(sc, sc); ctx.translate(-cx, -cy);
    if (from.blur && k0 < .999) ctx.filter = `blur(${((1 - k0) * from.blur).toFixed(2)}px)`;
    const tr = L.tracking + (1 - k0) * (from.tracking || 0) * L.size;
    if (unit === 'char') {
      let cxx = wx; [...w.text].forEach((ch, ci) => { const kc = win(t, t0 + ci * (st / 3), dur, e); ctx.globalAlpha = op * lerp(from.opacity ?? 1, 1, kc); ctx.fillText(ch, cxx, wy + base + (1 - kc) * fy * .5); cxx += ctx.measureText(ch).width + tr; });
    } else fillTracked(ctx, w.text, wx, wy + base, tr);
    ctx.restore();
  }
  ctx.restore(); return boxes;
}
/** texto que corre sobre uma polilinha: caracteres orientados pelo caminho, revelados até k */
export function textOnPath(ctx, text, pts, k = 1, { font = 'Inter', weight = 700, size = 40, color = '#fff', offset = 0 } = {}) {
  ctx.save(); ctx.font = `${weight} ${size}px ${font}`; ctx.fillStyle = color; ctx.textBaseline = 'middle';
  const L = pathLength(pts); let s = offset;
  for (const ch of String(text)) { const cw = ctx.measureText(ch).width; if ((s + cw / 2) / L > clamp(k)) break; const [px, py, a] = pathAt(pts, (s + cw / 2) / L); ctx.save(); ctx.translate(px, py); ctx.rotate(a); ctx.fillText(ch, -cw / 2, 0); ctx.restore(); s += cw; }
  ctx.restore();
}

/* ---------------- aparência: luz, sombra, textura ---------------- */
/** brilho controlado: desenha fn(ctx) com sombra luminosa (passes = intensidade). Determinístico em canvas CPU. */
export function glow(ctx, fn, { color = 'rgba(255,255,255,.6)', blur = 24, passes = 1 } = {}) { for (let i = 0; i < passes; i++) { ctx.save(); ctx.shadowColor = color; ctx.shadowBlur = blur; fn(ctx); ctx.restore(); } fn(ctx); }
/** sombra de elevação para cartões (separa planos sem contorno) */
export function shadowed(ctx, fn, { color = 'rgba(0,0,0,.45)', blur = 40, y = 18, x = 0 } = {}) { ctx.save(); ctx.shadowColor = color; ctx.shadowBlur = blur; ctx.shadowOffsetY = y; ctx.shadowOffsetX = x; fn(ctx); ctx.restore(); }
/** vinheta radial (foco no centro ou em [cx, cy]) */
export function vignette(ctx, W, H, { strength = .55, color = '0,0,0', cx = W / 2, cy = H / 2, inner = .45 } = {}) {
  const g = ctx.createRadialGradient(cx, cy, Math.min(W, H) * inner, cx, cy, Math.hypot(W, H) * .62);
  g.addColorStop(0, `rgba(${color},0)`); g.addColorStop(1, `rgba(${color},${strength})`); ctx.save(); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); ctx.restore();
}
/** poça de luz suave — dá volume a um fundo chapado e conduz o olhar */
export function lightPool(ctx, W, H, { x = W * .3, y = H * .25, r = Math.max(W, H) * .7, color = '255,255,255', strength = .08 } = {}) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r); g.addColorStop(0, `rgba(${color},${strength})`); g.addColorStop(1, `rgba(${color},0)`); ctx.save(); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); ctx.restore();
}
const grainTiles = new Map();
/** grão de filme determinístico: tile semeado, deslocado por quadro (frame = índice inteiro do quadro) */
export function grain(ctx, W, H, frame = 0, { amount = .06, size = 256 } = {}) {
  let tile = grainTiles.get(size);
  if (!tile) { tile = document.createElement('canvas'); tile.width = tile.height = size; const g = tile.getContext('2d', { willReadFrequently: true }), img = g.createImageData(size, size), r = rng(97); for (let i = 0; i < img.data.length; i += 4) { const v = r() * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; } g.putImageData(img, 0, 0); grainTiles.set(size, tile); }
  const r = rng(frame + 1), ox = Math.floor(r() * size), oy = Math.floor(r() * size);
  ctx.save(); ctx.globalAlpha = amount; ctx.globalCompositeOperation = 'overlay';
  for (let x = -ox; x < W; x += size) for (let y = -oy; y < H; y += size) ctx.drawImage(tile, x, y);
  ctx.restore();
}

/* ---------------- mídia real: enquadramento consciente de rostos e regiões ---------------- */
/** desenha uma mídia (img/video/canvas) recortando src [sx,sy,sw,sh] em dst [x,y,w,h,r?] */
export function drawMedia(ctx, el, src, dst) {
  const [x, y, w, h, r = 0] = dst; ctx.save();
  if (r) { ctx.beginPath(); roundRectPath(ctx, [x, y, w, h, r]); ctx.clip(); }
  if (src) ctx.drawImage(el, src[0], src[1], src[2], src[3], x, y, w, h); else ctx.drawImage(el, x, y, w, h);
  ctx.restore();
}
const inter = (a, b) => { const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]); return x2 > x && y2 > y ? (x2 - x) * (y2 - y) : 0; };
/**
 * Escolhe um recorte da fonte (px) com proporção `aspect` que contém TODAS as regiões `keep` (com margem)
 * e não corta parcialmente nenhuma região `avoid` (rostos, por exemplo): cada `avoid` fica inteira dentro
 * ou inteira fora. Devolve { rect:[x,y,w,h], zoom (fonte→saída de largura outW), cut:[avoid cortadas], fits }.
 * Use com regiões medidas (regionsAt / creative_review action=regions), não estimadas.
 */
export function frameRegions({ width, height }, { keep = [], avoid = [], aspect = 16 / 9, margin = .06, maxZoom = 6, outW = width, minW = 0 } = {}) {
  const U = keep.length ? keep.reduce((u, r) => [Math.min(u[0], r[0]), Math.min(u[1], r[1]), Math.max(u[2], r[0] + r[2]), Math.max(u[3], r[1] + r[3])], [Infinity, Infinity, -Infinity, -Infinity]) : [0, 0, width, height];
  let w = Math.max((U[2] - U[0]) * (1 + 2 * margin), (U[3] - U[1]) * (1 + 2 * margin) * aspect, minW, outW / maxZoom), h = w / aspect;
  if (h > height) { h = height; w = h * aspect; } if (w > width) { w = width; h = w / aspect; }
  let cx = (U[0] + U[2]) / 2, cy = (U[1] + U[3]) / 2;
  const place = () => [clamp(cx - w / 2, 0, width - w), clamp(cy - h / 2, 0, height - h), w, h];
  const holds = r => keep.every(k => inter(r, k) >= k[2] * k[3] * .98);
  let rect = place();
  for (let pass = 0; pass < 3; pass++) {
    for (const a of avoid) {
      const ov = inter(rect, a); if (!ov || ov >= a[2] * a[3] * .98) continue;
      // 1) exclui deslocando no eixo de menor movimento, mantendo keep inteiro
      const moves = [a[0] + a[2] - rect[0], -(rect[0] + rect[2] - a[0]), a[1] + a[3] - rect[1], -(rect[1] + rect[3] - a[1])];
      const opts = moves.map((m, i) => i < 2 ? [rect[0] + m, rect[1], w, h] : [rect[0], rect[1] + m, w, h])
        .filter(r => r[0] >= -1e-6 && r[1] >= -1e-6 && r[0] + w <= width + 1e-6 && r[1] + h <= height + 1e-6 && holds(r));
      if (opts.length) { opts.sort((p, q) => Math.hypot(p[0] - rect[0], p[1] - rect[1]) - Math.hypot(q[0] - rect[0], q[1] - rect[1])); rect = opts[0]; cx = rect[0] + w / 2; cy = rect[1] + h / 2; continue; }
      // 2) senão inclui a região inteira (abre o quadro)
      const nu = [Math.min(U[0], a[0]), Math.min(U[1], a[1]), Math.max(U[2], a[0] + a[2]), Math.max(U[3], a[1] + a[3])];
      w = Math.min(width, Math.max((nu[2] - nu[0]) * (1 + 2 * margin), (nu[3] - nu[1]) * (1 + 2 * margin) * aspect)); h = Math.min(height, w / aspect); w = h * aspect;
      cx = (nu[0] + nu[2]) / 2; cy = (nu[1] + nu[3]) / 2; rect = place();
    }
  }
  const cut = avoid.filter(a => { const ov = inter(rect, a); return ov > 0 && ov < a[2] * a[3] * .98; });
  return { rect: rect.map(v => Math.round(v * 10) / 10), zoom: outW / rect[2], cut, fits: holds(rect) };
}
/** câmera 2D que mostra o recorte `rect` de uma fonte desenhada em [0,0,width,height] numa tela W×H */
export const cameraForRect = (rect, W, H) => ({ x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2, zoom: Math.min(W / rect[2], H / rect[3]), rotation: 0 });
/**
 * Regiões medidas de uma mídia (sync.regions na criação): { width, height, samples:[{ t, faces:[[x,y,w,h,score]],
 * text:[[x,y,w,h,lineHeight]], content:[x,y,w,h] }] } em px da fonte, t em tempo da fonte. regionsAt = amostra mais próxima.
 */
export const regions = media => context().regions?.[media] || null;
export function regionsAt(media, srcTime) {
  const r = regions(media); if (!r?.samples?.length) return null;
  let best = r.samples[0]; for (const s of r.samples) if (Math.abs(s.t - srcTime) < Math.abs(best.t - srcTime)) best = s;
  return { ...best, width: r.width, height: r.height };
}

/**
 * Caminho rastreado no material filmado (sync.tracks na criação; media_semantics action=track):
 * trackAt(id, srcTime) → { x, y, w, h, cx, cy, conf } normalizados 0–1 na fonte, interpolados; null fora de
 * validFrom–validTo (o rastreio não inventa trajetória). Projete na sua tela com o mesmo recorte usado
 * para desenhar a mídia (drawMedia/frameRegions) para que o elemento acompanhe o objeto.
 */
export const tracks = () => context().tracks || {};
export function trackAt(id, srcTime) {
  const tr = tracks()[id]; const s = tr?.samples; if (!s?.length) return null;
  if (srcTime < s[0][0] - 1e-3 || srcTime > s[s.length - 1][0] + 1e-3) return null;
  let i = 0; while (i < s.length - 2 && s[i + 1][0] < srcTime) i++;
  const a = s[i], b = s[Math.min(s.length - 1, i + 1)], k = b[0] > a[0] ? clamp((srcTime - a[0]) / (b[0] - a[0])) : 0;
  const v = j => lerp(a[j], b[j], k), x = v(1), y = v(2), w = v(3), h = v(4);
  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2, conf: Math.min(a[5], b[5]) };
}

/* ---------------- fala → tempo ---------------- */
/** trecho dito: { start, end } de uma citação (várias palavras), ou null */
export function cueSpan(text, opts = {}) { const s = cue(text, { ...opts, edge: 'start' }), e = cue(text, { ...opts, edge: 'end' }); return s === null || e === null ? null : { start: s, end: e }; }
/** instantes de fala para cada palavra de um texto exibido (palavra ausente na fala → interpolada) */
export const speechTimes = (text, opts) => wordsFromSpeech(text, opts).map(([, at]) => at);

/* ---------------- medir a própria mídia no quadro (rastreio simples de UI) ---------------- */
let scanCanvas = null;
/**
 * Localiza uma linha vertical clara (cursor de reprodução, divisória, seleção) dentro de rect [x,y,w,h]
 * da mídia `el` (vídeo/imagem/canvas) no quadro ATUAL. Devolve { x (px da fonte), strength (0..1 acima da média) }.
 * Pura em relação ao quadro: o mesmo quadro dá o mesmo x. Use para prender anotações a algo que se move
 * numa gravação real, em vez de estimar coordenadas.
 */
export function brightestColumn(el, rect, { rows = 16, minLuma = 150 } = {}) {
  const [x, y, w, h] = rect, cw = Math.max(8, Math.round(w)), rh = Math.max(2, Math.min(rows, Math.round(h)));
  scanCanvas ||= document.createElement('canvas');
  if (scanCanvas.width !== cw || scanCanvas.height !== rh) { scanCanvas.width = cw; scanCanvas.height = rh; }
  const g = scanCanvas.getContext('2d', { willReadFrequently: true }); g.clearRect(0, 0, cw, rh);
  g.drawImage(el, x, y, w, h, 0, 0, cw, rh);
  const d = g.getImageData(0, 0, cw, rh).data, col = new Float32Array(cw);
  for (let r = 0; r < rh; r++) for (let c = 0; c < cw; c++) { const i = (r * cw + c) * 4, l = .299 * d[i] + .587 * d[i + 1] + .114 * d[i + 2]; col[c] += l >= minLuma ? l : 0; }
  let best = 0, mean = 0; for (let c = 0; c < cw; c++) { mean += col[c]; if (col[c] > col[best]) best = c; }
  mean /= cw; const peak = col[best] / (rh * 255);
  return { x: x + (best + .5) * w / cw, strength: clamp(peak - mean / (rh * 255)) };
}
