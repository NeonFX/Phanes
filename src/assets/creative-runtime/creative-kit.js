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
 * hot: { color, cool (s, padrão .45), delay (s) } — a palavra ENTRA nessa cor e esfria até `color`: o olho vai para a
 *      palavra que acabou de ser dita sem precisar de caixa nem sublinhado. glow: { color, blur } = halo de luz (fundo escuro).
 */
export function drawText(ctx, L, t, { x = 0, y = 0, unit = 'word', at = 0, stagger: st = .06, times = null, dur = .5, e = 'outCubic', from = { y: .6, opacity: 0 }, mask = false, color = '#fff', style = null, out = 0, hot = null, glow: halo = null } = {}) {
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
    const heat = hot && !extra.color ? 1 - win(t, t0 + (hot.delay ?? dur * .5), hot.cool ?? .45, 'inOutQuad') : 0;
    ctx.globalAlpha = op; ctx.fillStyle = extra.color || (heat > .002 ? mixColor(color, hot.color, heat) : color);
    if (halo) { ctx.shadowColor = heat > .5 && hot ? hot.color : halo.color || color; ctx.shadowBlur = halo.blur ?? L.size * .3; }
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

/* =====================================================================================================
 * Creative Kit 3 — mecanismos de motion design para peças no nível das referências (17/11/2026).
 * Implementação original. Cada item cobre algo que as peças de referência fazem o tempo todo e que é
 * trabalhoso acertar à mão: legenda cinética por frase no tempo da fala, cursor com clique, molduras de
 * dispositivo para material real, destaque/holofote sobre uma captura, dígitos que rolam, partículas,
 * tremor e squash de impacto, brilho que varre, sombra em camadas e blur de obturador (amostragem temporal).
 * Continuam sendo MECANISMOS: cor, forma, tipografia e composição são decisão de quem cria a cena.
 * Tudo é função pura de t. Técnicas com exemplo: creative_catalog action=techniques.
 * ===================================================================================================== */

/* ---- legenda cinética ---- */
/**
 * Agrupa palavras com tempo em frases curtas de leitura (uma linha por vez na tela).
 * Quebra em pausa ≥ gap, pontuação, ou ao passar de maxChars/maxWords. list = [{ text, start, end }].
 * Devolve [{ text, words, start, end }].
 */
export function phrases(list = words(), { maxChars = 28, maxWords = 5, gap = .45 } = {}) {
  const out = []; let cur = [];
  const flush = () => { if (cur.length) out.push({ text: cur.map(w => w.text).join(' '), words: cur, start: cur[0].start, end: cur[cur.length - 1].end }); cur = []; };
  const src = (list || []).map(w => ({ text: String(w.text ?? w.word ?? '').trim(), start: +w.start, end: +w.end })).filter(w => w.text && Number.isFinite(w.start));
  src.forEach((w, i) => {
    const len = cur.reduce((n, x) => n + x.text.length + 1, 0);
    const closes = /[.!?]$/.test(w.text) && cur.length <= maxWords && len + w.text.length <= maxChars * 1.3; // evita palavra órfã no fim da frase
    if (cur.length && (w.start - cur[cur.length - 1].end >= gap || ((cur.length >= maxWords || len + w.text.length > maxChars) && !closes))) flush();
    cur.push(w);
    if (/[.!?;:]$/.test(w.text) || (/,$/.test(w.text) && cur.length >= 3)) flush();
  });
  flush();
  return out;
}
/**
 * Linha de legenda cinética (Canvas): UMA frase por vez, sempre no mesmo lugar, cada palavra entra no
 * instante em que é dita; `accent` marca a palavra de ênfase (função (palavra, i, frase) → bool, lista de
 * palavras, ou 'longest' = a mais longa de cada frase). A frase sai quando a próxima começa.
 * opts: list (palavras com tempo; padrão: fala do contexto), x, y (topo da linha), maxWidth, align,
 *       font, weight, size, color, accentColor, from (estado de entrada, como drawText), dur, lead (s antes
 *       da palavra), hold (s depois da última palavra), group (opções de phrases).
 * Devolve { phrase, index, boxes } da frase visível (caixas por palavra, para sublinhar/apontar).
 */
export function captionLine(ctx, t, { list, x = 0, y = 0, maxWidth = 1200, align = 'center', font = 'Inter', weight = 800, size = 72, color = '#fff', accentColor = null, accent = null, from = { y: .35, opacity: 0, blur: 10 }, dur = .22, lead = .05, hold = .35, outDur = .14, group = {} } = {}) {
  const ph = Array.isArray(list) && list[0]?.words ? list : phrases(list, group);
  let idx = -1;
  for (let i = 0; i < ph.length; i++) if (t >= ph[i].start - lead) idx = i;
  if (idx < 0) return { phrase: null, index: -1, boxes: [] };
  const p = ph[idx], next = ph[idx + 1];
  const endAt = next ? Math.min(next.start - lead, p.end + hold + 4) : p.end + hold;
  const out = seg(t, endAt - outDur, endAt);
  if (out >= 1 && (!next || t < next.start - lead)) return { phrase: null, index: idx, boxes: [] };
  const L = layoutText(ctx, p.text, { font, weight, size, maxWidth, align });
  const key = s => fold(s);
  const longest = accent === 'longest' ? p.words.reduce((a, w) => key(w.text).length > key(a.text).length ? w : a, p.words[0]) : null;
  const isAccent = (w, i) => !accentColor ? false : typeof accent === 'function' ? Boolean(accent(w.text, i, p)) : Array.isArray(accent) ? accent.some(a => key(a) === key(w.text)) : longest ? p.words[i] === longest : false;
  const x0 = align === 'center' ? x - L.width / 2 : align === 'right' ? x - L.width : x;
  const boxes = drawText(ctx, L, t, { x: x0, y, times: p.words.map(w => w.start - lead), dur, from, color, out, style: w => isAccent(w, w.i) ? { color: accentColor } : null });
  return { phrase: p, index: idx, boxes };
}

/* ---- cursor ---- */
/**
 * Cursor que percorre pontos e clica. keys = [{ t, x, y, click? }]: o cursor CHEGA em (x, y) no instante t
 * (viaja nos `travel` s anteriores, com curva leve) e, se click, pressiona em t.
 * Devolve { x, y, press (0..1), clicks: [{ t, x, y, k }] (k = progresso 0..1 da onda de cada clique), visible }.
 */
export function cursorTrack(keys, t, { travel = .55, e = 'inOutCubic', arc = .12, pressDur = .22, rippleDur = .5 } = {}) {
  const ks = [...keys].sort((a, b) => a.t - b.t);
  if (!ks.length) return { x: 0, y: 0, press: 0, clicks: [], visible: false };
  let x = ks[0].x, y = ks[0].y;
  for (let i = 1; i < ks.length; i++) {
    const a = ks[i - 1], b = ks[i], dur = Math.min(travel, Math.max(.05, b.t - a.t));
    const k = easeOf(e)(seg(t, b.t - dur, b.t));
    if (t < b.t - dur) break;
    const bend = Math.sin(Math.PI * k) * arc, dx = b.x - a.x, dy = b.y - a.y;
    x = a.x + dx * k - dy * bend; y = a.y + dy * k + dx * bend;
  }
  const clicks = ks.filter(k => k.click && t >= k.t).map(k => ({ t: k.t, x: k.x, y: k.y, k: seg(t, k.t, k.t + rippleDur) }));
  const last = ks.filter(k => k.click && t >= k.t).pop();
  const press = last ? Math.sin(Math.PI * seg(t, last.t, last.t + pressDur)) : 0;
  return { x, y, press, clicks, visible: t >= ks[0].t - travel };
}
/** desenha o cursor (seta) e as ondas de clique de um cursorTrack; size em px */
export function drawCursor(ctx, c, { size = 44, fill = '#fff', stroke = '#111', ripple = 'rgba(255,255,255,.7)', shadow = 'rgba(0,0,0,.35)' } = {}) {
  if (!c.visible) return;
  ctx.save();
  for (const k of c.clicks) if (k.k < 1) { ctx.globalAlpha = (1 - k.k) * .9; ctx.strokeStyle = ripple; ctx.lineWidth = Math.max(2, size * .07 * (1 - k.k)); ctx.beginPath(); ctx.arc(k.x, k.y, size * (.25 + 1.1 * ease.outCubic(k.k)), 0, Math.PI * 2); ctx.stroke(); }
  ctx.globalAlpha = 1; ctx.translate(c.x, c.y); const s = (size / 24) * (1 - .14 * c.press); ctx.scale(s, s);
  ctx.shadowColor = shadow; ctx.shadowBlur = 10; ctx.shadowOffsetY = 4;
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, 20.5); ctx.lineTo(5.2, 16); ctx.lineTo(8.6, 23.6); ctx.lineTo(12, 22.1); ctx.lineTo(8.7, 14.7); ctx.lineTo(15.6, 14.7); ctx.closePath();
  ctx.fillStyle = fill; ctx.fill(); ctx.shadowColor = 'transparent'; ctx.lineJoin = 'round'; ctx.lineWidth = 1.6; ctx.strokeStyle = stroke; ctx.stroke();
  ctx.restore();
}

/* ---- partículas ---- */
/**
 * Explosão determinística de partículas (confete, faíscas, poeira) a partir de (x, y) no instante `at`.
 * Trajetória em forma fechada (velocidade inicial + arrasto + gravidade): qualquer t dá o mesmo quadro.
 * opts: n, angle (graus, direção média; -90 = para cima), spread (graus), speed [min, max] px/s, gravity px/s²,
 *       drag (1/s), life [min, max] s, size [min, max] px, colors [], shape 'rect'|'circle'|'mix', spin (voltas/s), seed.
 */
export function burst(ctx, t, at, { x = 0, y = 0, n = 40, angle = -90, spread = 70, speed = [500, 1400], gravity = 1800, drag = 1.6, life = [.7, 1.4], size = [8, 18], colors = ['#fff'], shape = 'mix', spin = 2, seed = 1 } = {}) {
  const dt = t - at; if (dt < 0 || dt > life[1]) return;
  const R = rng(seed * 7919 + 13);
  ctx.save();
  for (let i = 0; i < n; i++) {
    const a = (angle + (R() - .5) * spread) * Math.PI / 180, v = lerp(speed[0], speed[1], R()), lf = lerp(life[0], life[1], R()), sz = lerp(size[0], size[1], R());
    const col = colors[Math.floor(R() * colors.length) % colors.length], rot = R() * 6.283, sp = (R() - .5) * 2 * spin * 6.283, circle = shape === 'circle' || (shape === 'mix' && R() < .35);
    if (dt > lf) continue;
    const q = (1 - Math.exp(-drag * dt)) / drag; // integral do arrasto
    const px = x + Math.cos(a) * v * q, py = y + Math.sin(a) * v * q + gravity * (dt - q) / drag;
    const k = dt / lf, op = k < .7 ? 1 : 1 - (k - .7) / .3;
    ctx.globalAlpha = op; ctx.fillStyle = col; ctx.save(); ctx.translate(px, py); ctx.rotate(rot + sp * dt);
    if (circle) { ctx.beginPath(); ctx.arc(0, 0, sz * .45, 0, 6.283); ctx.fill(); }
    else { ctx.scale(1, Math.cos(sp * dt * .7 + rot)); ctx.fillRect(-sz / 2, -sz * .3, sz, sz * .6); }
    ctx.restore();
  }
  ctx.restore();
}

/* ---- molduras de dispositivo e material real ---- */
/**
 * Moldura de dispositivo em volta de um conteúdo (captura real, vídeo, UI desenhada).
 * kind: 'phone' | 'tablet' | 'browser' | 'window'. box = [x, y, w, h] da moldura inteira.
 * drawScreen(ctx, [sx, sy, sw, sh]) desenha o conteúdo já recortado na tela. Devolve o retângulo da tela.
 * opts: body, bezel, bar, line (cores), radius, title (browser/window), shadow (0..1), dots (cores dos botões).
 */
export function deviceFrame(ctx, kind, [x, y, w, h], drawScreen, { body = '#16181d', bezel = '#0b0c0f', bar = '#f1f2f4', line = 'rgba(0,0,0,.12)', radius = null, title = '', shadow = .35, dots = ['#ff5f57', '#febc2e', '#28c840'], ink = '#3a3d44', font = 'Inter' } = {}) {
  const phone = kind === 'phone' || kind === 'tablet';
  const r = radius ?? (kind === 'phone' ? w * .13 : kind === 'tablet' ? w * .05 : Math.min(w, h) * .025);
  const pad = phone ? w * (kind === 'phone' ? .035 : .028) : 0, barH = phone ? 0 : Math.max(28, h * .06);
  const screen = phone ? [x + pad, y + pad, w - 2 * pad, h - 2 * pad] : [x, y + barH, w, h - barH];
  ctx.save();
  if (shadow > 0) { ctx.save(); ctx.shadowColor = `rgba(0,0,0,${shadow})`; ctx.shadowBlur = Math.min(w, h) * .09; ctx.shadowOffsetY = Math.min(w, h) * .035; ctx.beginPath(); roundRectPath(ctx, [x, y, w, h, r]); ctx.fillStyle = phone ? body : bar; ctx.fill(); ctx.restore(); }
  if (phone) {
    ctx.beginPath(); roundRectPath(ctx, [x, y, w, h, r]); ctx.fillStyle = body; ctx.fill();
    ctx.beginPath(); roundRectPath(ctx, [x + pad * .35, y + pad * .35, w - pad * .7, h - pad * .7, r - pad * .35]); ctx.fillStyle = bezel; ctx.fill();
  } else {
    ctx.beginPath(); roundRectPath(ctx, [x, y, w, h, r]); ctx.fillStyle = bar; ctx.fill();
    const cy = y + barH / 2, d = barH * .2;
    dots.forEach((c, i) => { ctx.beginPath(); ctx.arc(x + barH * .55 + i * d * 3.2, cy, d, 0, 6.283); ctx.fillStyle = c; ctx.fill(); });
    if (kind === 'browser') { const bx = x + barH * 2.6, bw = w - barH * 3.4; ctx.beginPath(); roundRectPath(ctx, [bx, y + barH * .2, bw, barH * .6, barH * .3]); ctx.fillStyle = 'rgba(0,0,0,.06)'; ctx.fill(); }
    if (title) { ctx.fillStyle = ink; ctx.font = `500 ${Math.round(barH * .36)}px ${font}`; ctx.textBaseline = 'middle'; ctx.textAlign = kind === 'browser' ? 'left' : 'center'; ctx.fillText(title, kind === 'browser' ? x + barH * 3 : x + w / 2, cy + 1, w - barH * 4); }
    ctx.fillStyle = line; ctx.fillRect(x, y + barH - 1, w, 1);
  }
  ctx.save(); ctx.beginPath();
  if (phone) roundRectPath(ctx, [...screen, Math.max(0, r - pad)]);
  else { const [sx, sy, sw, sh] = screen; ctx.moveTo(sx, sy); ctx.lineTo(sx + sw, sy); ctx.arcTo(sx + sw, sy + sh, sx, sy + sh, r); ctx.arcTo(sx, sy + sh, sx, sy, r); ctx.closePath(); }
  ctx.clip(); if (drawScreen) drawScreen(ctx, screen); ctx.restore();
  if (kind === 'phone') { ctx.beginPath(); roundRectPath(ctx, [x + w * .36, y + pad * 1.5, w * .28, w * .055, w * .03]); ctx.fillStyle = bezel; ctx.fill(); }
  ctx.restore();
  return screen;
}
/** desenha uma imagem/vídeo/canvas cobrindo o retângulo (cover), com âncora (ax, ay em 0..1) — conteúdo de uma moldura */
export function drawCover(ctx, src, [x, y, w, h], { ax = .5, ay = .5, zoom = 1 } = {}) {
  const sw = src.videoWidth || src.naturalWidth || src.width, sh = src.videoHeight || src.naturalHeight || src.height;
  if (!sw || !sh) return;
  const s = Math.max(w / sw, h / sh) * zoom, dw = sw * s, dh = sh * s;
  ctx.drawImage(src, x + (w - dw) * ax, y + (h - dh) * ay, dw, dh);
}
/**
 * Marca-texto que cresce sobre um trecho (texto na tela ou linha de uma captura real). rect = [x, y, w, h].
 * k 0..1 = fração revelada (da esquerda para a direita). blend 'multiply' sobre fundo claro, 'screen' sobre escuro.
 */
export function highlight(ctx, [x, y, w, h], k, { color = '#ffe14a', alpha = .85, blend = 'multiply', pad = .12, skew = .06, radius = .18 } = {}) {
  k = clamp(k); if (k <= 0) return;
  const p = h * pad, hh = h + 2 * p, ww = (w + 2 * p) * k, sk = hh * skew;
  ctx.save(); ctx.globalCompositeOperation = blend; ctx.globalAlpha = alpha; ctx.fillStyle = color;
  ctx.beginPath(); ctx.moveTo(x - p + sk, y - p); ctx.lineTo(x - p + ww + sk, y - p); ctx.arcTo(x - p + ww + sk + hh * radius, y - p + hh / 2, x - p + ww - sk, y - p + hh, hh * radius); ctx.lineTo(x - p + ww - sk, y - p + hh); ctx.lineTo(x - p - sk, y - p + hh); ctx.closePath(); ctx.fill();
  ctx.restore();
}
/**
 * Holofote: escurece tudo menos uma região (linha de uma tabela, botão, trecho de artigo). k 0..1 = intensidade.
 * rect = [x, y, w, h, r]; W, H = tamanho da área a escurecer; ring = cor do contorno (opcional).
 */
export function spotlight(ctx, rect, k, W, H, { dim = .62, color = '0,0,0', ring = null, ringWidth = 3, origin = [0, 0] } = {}) {
  k = clamp(k); if (k <= 0) return;
  ctx.save(); ctx.beginPath(); ctx.rect(origin[0], origin[1], W, H); roundRectPath(ctx, [rect[0], rect[1], rect[2], rect[3], rect[4] ?? 8]);
  ctx.fillStyle = `rgba(${color},${dim * k})`; ctx.fill('evenodd');
  if (ring) { ctx.beginPath(); roundRectPath(ctx, [rect[0], rect[1], rect[2], rect[3], rect[4] ?? 8]); ctx.globalAlpha = k; ctx.strokeStyle = ring; ctx.lineWidth = ringWidth; ctx.stroke(); }
  ctx.restore();
}

/* ---- números ---- */
/**
 * Dígitos que rolam até o valor final (odômetro). `text` é o valor final já formatado ("R$ 48.200", "92%"):
 * cada dígito gira até o seu número, da esquerda para a direita; os demais caracteres ficam fixos.
 * (x, y) = canto superior esquerdo. opts: font, weight, size, color, dur, each (atraso entre dígitos), spins, align.
 * Devolve { width, k } (k = 1 quando todos assentaram — bom instante para o som/impacto).
 */
export function rollDigits(ctx, text, t, at, { x = 0, y = 0, font = 'Inter', weight = 800, size = 120, color = '#fff', dur = 1.1, each = .07, spins = 1, align = 'left', e = 'outQuint' } = {}) {
  const chars = [...String(text)];
  ctx.save(); ctx.font = `${weight} ${size}px ${font}`; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left'; ctx.fillStyle = color; // não herda o alinhamento de quem chamou
  const dw = Math.max(...'0123456789'.split('').map(d => ctx.measureText(d).width));
  const widths = chars.map(c => /\d/.test(c) ? dw : ctx.measureText(c).width), total = widths.reduce((a, b) => a + b, 0);
  let cx = align === 'center' ? x - total / 2 : align === 'right' ? x - total : x, di = 0, done = 1;
  const h = size * 1.12, base = y + size * .86;
  chars.forEach((c, i) => {
    if (!/\d/.test(c)) { ctx.globalAlpha = win(t, at, .25); ctx.fillText(c, cx, base); cx += widths[i]; return; }
    const k = win(t, at + di * each, dur, e); di++; done = Math.min(done, k);
    const pos = (+c + 10 * spins) * k, d0 = Math.floor(pos), fr = pos - d0;
    ctx.save(); ctx.globalAlpha = Math.min(1, k * 6); ctx.beginPath(); ctx.rect(cx - 2, y - size * .04, dw + 4, h); ctx.clip();
    const off = (dw - ctx.measureText(String(d0 % 10)).width) / 2, off2 = (dw - ctx.measureText(String((d0 + 1) % 10)).width) / 2;
    ctx.fillText(String(d0 % 10), cx + off, base - fr * h);
    if (fr > .001) ctx.fillText(String((d0 + 1) % 10), cx + off2, base + (1 - fr) * h);
    ctx.restore(); cx += widths[i];
  });
  ctx.restore();
  return { width: total, k: done };
}
/** passo atual de uma lista de instantes: { index (-1 antes do primeiro), k (progresso 0..1 de entrada do passo, em `dur` s) } — indicadores de progresso, estados */
export function stepAt(times, t, dur = .3) { let index = -1; for (let i = 0; i < times.length; i++) if (t >= times[i]) index = i; return { index, k: index < 0 ? 0 : seg(t, times[index], times[index] + dur) }; }

/* ---- impacto ---- */
/** tremor de impacto que decai: [dx, dy, rot(graus)] a somar na câmera ou no objeto a partir de `at` */
export function shake(t, at, { amp = 14, dur = .35, freq = 26, rot = .4, seed = 1 } = {}) {
  const dt = t - at; if (dt < 0 || dt > dur) return [0, 0, 0];
  const d = (1 - dt / dur) ** 2, p = seed * 12.9898;
  return [Math.sin(dt * freq * 6.283 + p) * amp * d, Math.cos(dt * freq * 5.1 + p * 1.7) * amp * .7 * d, Math.sin(dt * freq * 4.3 + p * .6) * rot * d];
}
/** squash & stretch de assentamento: [sx, sy] a partir do impacto em `at` (volume preservado, decai como mola) */
export function squash(t, at, { amount = .18, dur = .5, freq = 3.2 } = {}) {
  const dt = t - at; if (dt < 0 || dt > dur) return [1, 1];
  const s = amount * Math.exp(-6 * dt / dur) * Math.cos(dt * freq * 6.283);
  return [1 + s, 1 / (1 + s)];
}

/* ---- luz e profundidade ---- */
/** brilho que varre uma caixa [x,y,w,h,r] (k 0..1): logotipo, cartão, botão que "acende" */
export function sheen(ctx, box, k, { angle = 20, width = .28, color = '255,255,255', alpha = .55 } = {}) {
  k = clamp(k); if (k <= 0 || k >= 1) return;
  const [x, y, w, h] = box, bw = w * width, cx = x - bw + (w + 2 * bw) * k, sk = Math.tan(angle * Math.PI / 180) * h;
  ctx.save(); ctx.beginPath(); roundRectPath(ctx, box); ctx.clip();
  const g = ctx.createLinearGradient(cx - bw / 2, 0, cx + bw / 2, 0);
  g.addColorStop(0, `rgba(${color},0)`); g.addColorStop(.5, `rgba(${color},${alpha})`); g.addColorStop(1, `rgba(${color},0)`);
  ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(cx - bw / 2 + sk / 2, y); ctx.lineTo(cx + bw / 2 + sk / 2, y); ctx.lineTo(cx + bw / 2 - sk / 2, y + h); ctx.lineTo(cx - bw / 2 - sk / 2, y + h); ctx.closePath(); ctx.fill();
  ctx.restore();
}
/**
 * Sombra em camadas (contato + ambiente) sob uma caixa [x,y,w,h,r]: dá peso a cartões e objetos, sobretudo
 * em fundo claro. elevation em px (altura aparente); desenhe ANTES do objeto.
 */
export function softShadow(ctx, box, { elevation = 24, color = '0,0,0', strength = 1 } = {}) {
  const [x, y, w, h, r = 0] = box;
  ctx.save();
  for (const [blur, dy, a] of [[elevation * .35, elevation * .12, .22], [elevation * 1.1, elevation * .5, .16], [elevation * 2.6, elevation * 1.1, .1]]) {
    ctx.shadowColor = `rgba(${color},${a * strength})`; ctx.shadowBlur = blur; ctx.shadowOffsetY = dy; ctx.shadowOffsetX = 0;
    ctx.beginPath(); roundRectPath(ctx, [x + w * .02, y + h * .04, w * .96, h * .94, r]); ctx.fillStyle = `rgba(${color},1)`; ctx.fill();
  }
  ctx.restore();
}
/**
 * Blur de obturador (motion blur real por amostragem temporal): desenha draw(ctx, ti) em `samples` instantes
 * dentro da janela do obturador e faz a média. Objetos parados ficam nítidos; só o que se move borra, na
 * direção e no tamanho do movimento. Use em trechos rápidos (custo = samples × draw).
 * opts: fps (da composição), angle (graus de obturador; 180 = metade do quadro), samples (fixo), ou travel:
 *       função t → posição (número ou [x, y], em px) do que mais se move (câmera, objeto). Com travel, o número
 *       de amostras acompanha o deslocamento na janela (1 amostra a cada `step` px, até `max`): quadro parado
 *       é desenhado uma vez só, direto, sem custo e sem perda de precisão; movimento rápido não deixa cópias.
 */
export function shutter(ctx, t, draw, { samples = 5, fps = 30, angle = 180, travel = null, step = 2, max = 32 } = {}) {
  const windowS = (angle / 360) / fps;
  if (typeof travel === 'function') { const a = travel(t), b = travel(t - windowS), d = Array.isArray(a) ? Math.hypot(...a.map((v, i) => v - b[i])) : Math.abs(a - b); samples = Math.max(1, Math.min(max, Math.ceil(d / step))); }
  if (samples <= 1) { draw(ctx, t); return; }
  const cv = ctx.canvas, W = cv.width, H = cv.height;
  const buf = ctx.__kitShutter && ctx.__kitShutter.W === W && ctx.__kitShutter.H === H ? ctx.__kitShutter : (ctx.__kitShutter = { W, H, acc: canvas2d(Object.assign(document.createElement('canvas'), { width: W, height: H })), one: canvas2d(Object.assign(document.createElement('canvas'), { width: W, height: H })) });
  const span = (angle / 360) / fps, m = ctx.getTransform();
  buf.acc.frame();
  for (let i = 0; i < samples; i++) {
    const ti = t - span * (samples === 1 ? 0 : i / (samples - 1));
    buf.one.frame(); buf.one.setTransform(m); draw(buf.one, ti);
    buf.acc.globalCompositeOperation = 'lighter'; buf.acc.globalAlpha = 1 / samples; buf.acc.drawImage(buf.one.canvas, 0, 0);
  }
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(buf.acc.canvas, 0, 0); ctx.restore();
}

/* =====================================================================================================
 * Creative Kit 4 — vocabulário de explicação em fundo escuro (17/11/2026): néon, palavra que entra
 * "quente" e esfria, traço à mão, ramos curvos, arcos, lista em roda, painel em perspectiva com foco
 * seletivo, poeira, grade e brilhos. Mecanismos, não cenas: cor, forma, texto e ritmo são da peça.
 * ===================================================================================================== */

/* ---- cor ---- */
function parseColor(c) {
  if (Array.isArray(c)) return [c[0], c[1], c[2], c[3] ?? 1];
  const s = String(c).trim(), hex = s.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    let h = hex[1]; if (h.length <= 4) h = [...h].map(x => x + x).join('');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  }
  const n = (s.match(/[0-9.]+/g) || []).map(Number);
  return [n[0] ?? 255, n[1] ?? 255, n[2] ?? 255, n[3] ?? 1];
}
/** mistura duas cores (#hex, rgb(), rgba() ou [r,g,b,a]) → 'rgba(...)'; k = 0 devolve a, k = 1 devolve b */
export function mixColor(a, b, k) { const A = parseColor(a), B = parseColor(b), u = clamp(k); return `rgba(${Math.round(lerp(A[0], B[0], u))},${Math.round(lerp(A[1], B[1], u))},${Math.round(lerp(A[2], B[2], u))},${lerp(A[3], B[3], u).toFixed(3)})`; }
/** mesma cor com outra opacidade */
export const withAlpha = (c, a) => { const C = parseColor(c); return `rgba(${C[0]},${C[1]},${C[2]},${clamp(a).toFixed(3)})`; };

/* ---- luz ---- */
/**
 * Néon: desenha draw(ctx) em camadas — halo largo, halo curto e núcleo claro. draw só traça ou escreve
 * (stroke(), fill(), fillText…) SEM definir cor: strokeStyle e fillStyle vêm daqui.
 * color = cor da luz; core = cor do núcleo (padrão: quase branco; passe a própria cor para um letreiro colorido);
 * glow = raio do halo (px); strength 0..1 = acendimento (anime para ligar/desligar); width = lineWidth.
 * Só faz sentido sobre fundo escuro. Um matiz de néon por estado: vários competindo viram ruído.
 */
export function neon(ctx, draw, { color = '#ff2d3d', core = null, glow: g = 28, strength = 1, width = null } = {}) {
  const s = clamp(strength); if (s <= 0) return;
  const c = core || mixColor(color, '#ffffff', .8);
  ctx.save(); if (width != null) ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (const [blur, a] of [[g * 2.2, .5], [g, .75], [g * .35, .9]]) {
    ctx.save(); ctx.globalAlpha *= a * s; ctx.shadowColor = color; ctx.shadowBlur = blur; ctx.strokeStyle = color; ctx.fillStyle = color; draw(ctx); ctx.restore();
  }
  ctx.globalAlpha *= s; ctx.strokeStyle = c; ctx.fillStyle = c; draw(ctx);
  ctx.restore();
}
/** estrela de 4 pontas (brilho): k 0→1 = nasce, cresce e some; r = raio */
export function sparkle(ctx, x, y, r, k = .5, { color = '#fff', rot = 0 } = {}) {
  const s = Math.sin(Math.PI * clamp(k)); if (s <= .001) return;
  ctx.save(); ctx.translate(x, y); ctx.rotate(rot); ctx.scale(s, s); ctx.fillStyle = color; ctx.beginPath(); ctx.moveTo(0, -r);
  for (let i = 1; i <= 4; i++) { const a = i * Math.PI / 2 - Math.PI / 2; ctx.quadraticCurveTo(0, 0, Math.cos(a) * r, Math.sin(a) * r); }
  ctx.fill(); ctx.restore();
}
/** brilhos que nascem e somem dentro de uma caixa [x,y,w,h] (cartão que acende, item escolhido). amount 0..1 liga/desliga */
export function sparkles(ctx, [x, y, w, h], t, { count = 12, seed = 5, size = [8, 22], life = .7, color = '#fff', amount = 1 } = {}) {
  if (amount <= 0) return;
  for (let i = 0; i < count; i++) {
    const ph = (i * .6180339) % 1, u = t / life + ph, cyc = Math.floor(u), r = rng(seed * 131 + i * 17 + cyc * 7);
    if (r() > amount) continue;
    sparkle(ctx, x + r() * w, y + r() * h, lerp(size[0], size[1], r()), u - cyc, { color, rot: (r() - .5) * .5 });
  }
}
/** poeira/bokeh determinístico que deriva devagar: dá profundidade ao fundo escuro sem competir com o conteúdo */
export function dust(ctx, W, H, t, { count = 36, seed = 3, color = '255,255,255', size = [1, 3], speed = 7, alpha = .45, twinkle = .6 } = {}) {
  const r = rng(seed); ctx.save(); ctx.fillStyle = `rgb(${color})`;
  for (let i = 0; i < count; i++) {
    const x0 = r() * W, y0 = r() * H, s = lerp(size[0], size[1], r() ** 2), ang = r() * 6.2832, v = speed * (.3 + r()), ph = r() * 6.2832, tw = .5 + r();
    const x = ((x0 + Math.cos(ang) * v * t) % W + W) % W, y = ((y0 + Math.sin(ang) * v * t) % H + H) % H;
    ctx.globalAlpha = alpha * (1 - twinkle * (.5 + .5 * Math.sin(t * tw * 2 + ph))) * (.35 + .65 * s / size[1]);
    ctx.beginPath(); ctx.arc(x, y, s, 0, 6.2832); ctx.fill();
  }
  ctx.restore();
}
/** grade técnica que se apaga para as bordas (fundo de diagrama). offset desloca a grade (câmera) */
export function gridBackdrop(ctx, W, H, { cell = 120, color = '255,255,255', alpha = .08, line = 1, fade = .9, offset = [0, 0], center = [W / 2, H / 2] } = {}) {
  const g = ctx.createRadialGradient(center[0], center[1], 0, center[0], center[1], Math.hypot(W, H) * .62);
  g.addColorStop(0, `rgba(${color},${alpha})`); g.addColorStop(1, `rgba(${color},${alpha * (1 - clamp(fade))})`);
  ctx.save(); ctx.strokeStyle = g; ctx.lineWidth = line; ctx.beginPath();
  for (let x = ((offset[0] % cell) + cell) % cell; x <= W; x += cell) { ctx.moveTo(Math.round(x) + .5, 0); ctx.lineTo(Math.round(x) + .5, H); }
  for (let y = ((offset[1] % cell) + cell) % cell; y <= H; y += cell) { ctx.moveTo(0, Math.round(y) + .5); ctx.lineTo(W, Math.round(y) + .5); }
  ctx.stroke(); ctx.restore();
}

/* ---- traços: à mão, ramos e arcos (polilinhas para strokePartial / pathAt / textOnPath) ---- */
/**
 * Traço à mão em volta de uma caixa [x, y, w, h] (as caixas que drawText devolve servem). Devolve a polilinha;
 * desenhe com strokePartial(ctx, pts, k) para o traço se redesenhar. kind: 'ellipse' (volta que passa do início,
 * como caneta), 'underline', 'strike', 'box'; 'cross' devolve DUAS polilinhas [a, b] (risque uma depois da outra).
 * seed muda a mão; pad = folga em frações da altura; wobble = irregularidade.
 */
export function scribble(kind, [x, y, w, h], { seed = 1, pad = .22, wobble = .04, turns = 1.1, n = 72 } = {}) {
  const r = rng(seed * 7919 + 13), j = a => (r() - .5) * 2 * a, px = h * pad * 1.6, py = h * pad;
  const line = (x0, y0, x1, y1, bow = 1) => { const ph = r() * 6.2832, d = j(h * wobble); return Array.from({ length: 13 }, (_, i) => { const u = i / 12; return [lerp(x0, x1, u), lerp(y0, y1, u) + Math.sin(u * Math.PI) * h * wobble * 1.6 * bow + Math.sin(u * 9 + ph) * h * wobble * .35 + d * u]; }); };
  if (kind === 'underline') return line(x - px * .3, y + h + py * .55, x + w + px * .3, y + h + py * .4);
  if (kind === 'strike') return line(x - px * .4, y + h * .56, x + w + px * .4, y + h * .5, -.6);
  if (kind === 'cross') return [line(x - px * .2, y - py * .2, x + w + px * .2, y + h + py * .2, .5), line(x + w + px * .2, y - py * .2, x - px * .2, y + h + py * .2, -.5)];
  if (kind === 'box') { const a = x - px * .5, b = y - py * .6, c = x + w + px * .5, d = y + h + py * .6; return [...line(a, b, c, b + j(py * .3), .3), ...line(c, b, c + j(py * .2), d, 0), ...line(c, d, a, d + j(py * .3), -.3), ...line(a, d, a + j(py * .2), b - py * .25, 0)]; }
  const cx = x + w / 2, cy = y + h / 2, rx = w / 2 + px, ry = h / 2 + py * 1.5, a0 = -Math.PI * (.6 + r() * .12), tilt = j(.035), ph = r() * 6.2832;
  return Array.from({ length: n + 1 }, (_, i) => {
    const u = i / n, a = a0 + u * turns * 2 * Math.PI, grow = 1 + (u - .5) * .08 + Math.sin(a * 2 + ph) * wobble, ex = Math.cos(a) * rx * grow, ey = Math.sin(a) * ry * grow;
    return [cx + ex * Math.cos(tilt) - ey * Math.sin(tilt), cy + ex * Math.sin(tilt) + ey * Math.cos(tilt)];
  });
}
/**
 * Ramo curvo de `from` até `to`: abre a partir da origem e chega reto ao rótulo (mapa mental, árvore de causas,
 * funil de perguntas). style 'fan' sai já na direção do destino (leque); 's' sai na horizontal (curva em S).
 * flat = fração final reta, onde o rótulo se apoia. Desenhe com strokePartial; o ponto devolvido é a ponta.
 */
export function branchPoints(from, to, { style = 'fan', flat = .3, tension = .5, n = 40 } = {}) {
  const [x0, y0] = from, [x1, y1] = to, xe = lerp(x1, x0, clamp(flat, 0, .9)), dx = xe - x0;
  const c1 = style === 's' ? [x0 + dx * tension, y0] : [x0 + dx * .1, lerp(y0, y1, .8)], c2 = [xe - dx * tension, y1];
  const curve = cubicPoints([x0, y0], c1, c2, [xe, y1], n);
  return flat > 0 ? [...curve, [x1, y1]] : curve;
}
/** arco de círculo como polilinha: ângulos em graus, 0 = topo, sentido horário (medidor, anel segmentado, órbita) */
export const arcPoints = (cx, cy, r, a0, a1, n = 48) => Array.from({ length: n + 1 }, (_, i) => { const a = (lerp(a0, a1, i / n) - 90) * Math.PI / 180; return [cx + Math.cos(a) * r, cy + Math.sin(a) * r]; });
/** texto sendo digitado: { text (parte já escrita), done 0..1, caret (true quando o cursor está aceso) } */
export function typed(text, t, at, { cps = 24, blink = 2.2 } = {}) {
  const chars = [...String(text)], n = clamp(Math.floor((t - at) * cps), 0, chars.length);
  return { text: chars.slice(0, n).join(''), done: chars.length ? n / chars.length : 1, caret: t >= at && (n < chars.length || Math.floor((t - at) * blink * 2) % 2 === 0) };
}

/* ---- lista em roda ---- */
/**
 * Lista em roda: onde fica e quanto foco tem cada item quando o foco está no índice `pos` (fracionário — anime
 * com track/win para a lista correr). Devolve [{ i, d (distância ao foco, em itens), y (px a partir do foco),
 * k (0 no foco … 1 no limite), opacity, blur (px), scale }]. Itens além de `range` vêm com opacity 0.
 * O item em foco fica nítido e inteiro; os vizinhos esmaecem e desfocam: o olho sabe onde ler.
 */
export function wheel(count, pos, { gap = 96, range = 2.6, dim = .8, blur = 6, shrink = .08 } = {}) {
  return Array.from({ length: count }, (_, i) => {
    const d = i - pos, a = Math.abs(d), k = clamp(a / range), q = smooth(clamp((a - .35) / Math.max(.01, range - .35)));
    return { i, d, y: d * gap, k, opacity: a > range + .5 ? 0 : (1 - dim * q) * (1 - clamp((a - range) / .5)), blur: blur * q, scale: 1 - shrink * q };
  });
}

/* ---- painel em perspectiva e foco seletivo (2D) ---- */
function homography([p0, p1, p2, p3]) {
  const dx1 = p1[0] - p2[0], dx2 = p3[0] - p2[0], sx = p0[0] - p1[0] + p2[0] - p3[0], dy1 = p1[1] - p2[1], dy2 = p3[1] - p2[1], sy = p0[1] - p1[1] + p2[1] - p3[1];
  const den = dx1 * dy2 - dy1 * dx2, g = Math.abs(den) < 1e-9 ? 0 : (sx * dy2 - sy * dx2) / den, h = Math.abs(den) < 1e-9 ? 0 : (dx1 * sy - dy1 * sx) / den;
  return [p1[0] - p0[0] + g * p1[0], p3[0] - p0[0] + h * p3[0], p0[0], p1[1] - p0[1] + g * p1[1], p3[1] - p0[1] + h * p3[1], p0[1], g, h];
}
function texTri(ctx, img, d, s) {
  const [[x0, y0], [x1, y1], [x2, y2]] = d, [[u0, v0], [u1, v1], [u2, v2]] = s, den = u0 * (v1 - v2) + u1 * (v2 - v0) + u2 * (v0 - v1);
  if (Math.abs(den) < 1e-9) return;
  const cx = (x0 + x1 + x2) / 3, cy = (y0 + y1 + y2) / 3;
  ctx.save(); ctx.beginPath();
  d.forEach(([x, y], i) => { const dx = x - cx, dy = y - cy, l = Math.hypot(dx, dy) || 1, X = x + dx / l * .7, Y = y + dy / l * .7; i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
  ctx.closePath(); ctx.clip();
  ctx.transform((x0 * (v1 - v2) + x1 * (v2 - v0) + x2 * (v0 - v1)) / den, (y0 * (v1 - v2) + y1 * (v2 - v0) + y2 * (v0 - v1)) / den,
    (x0 * (u2 - u1) + x1 * (u0 - u2) + x2 * (u1 - u0)) / den, (y0 * (u2 - u1) + y1 * (u0 - u2) + y2 * (u1 - u0)) / den,
    (x0 * (u1 * v2 - u2 * v1) + x1 * (u2 * v0 - u0 * v2) + x2 * (u0 * v1 - u1 * v0)) / den, (y0 * (u1 * v2 - u2 * v1) + y1 * (u2 * v0 - u0 * v2) + y2 * (u0 * v1 - u1 * v0)) / den);
  const bx = Math.max(0, Math.min(u0, u1, u2) - 1), by = Math.max(0, Math.min(v0, v1, v2) - 1), bw = Math.max(u0, u1, u2) + 1 - bx, bh = Math.max(v0, v1, v2) + 1 - by;
  ctx.drawImage(img, bx, by, bw, bh, bx, by, bw, bh); ctx.restore();
}
/**
 * Painel em perspectiva no Canvas 2D: desenha uma fonte (canvas, imagem ou quadro de vídeo) no quadrilátero
 * quad = [tl, tr, br, bl] (px) com mapeamento projetivo (malha grid×grid). Desenhe o painel PLANO num canvas
 * próprio (canvas2d) a cada quadro — mapa de capítulos, tabela, tela — e projete-o com tiltQuad: é o painel
 * inclinado "3D" sem o custo do palco WebGL. Combine com focusBand para a profundidade de campo.
 */
export function plane3d(ctx, src, quad, { grid = 10 } = {}) {
  const sw = src.videoWidth || src.naturalWidth || src.width, sh = src.videoHeight || src.naturalHeight || src.height, M = homography(quad);
  const P = (u, v) => { const d = M[6] * u + M[7] * v + 1; return [(M[0] * u + M[1] * v + M[2]) / d, (M[3] * u + M[4] * v + M[5]) / d]; };
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) {
    const u0 = i / grid, u1 = (i + 1) / grid, v0 = j / grid, v1 = (j + 1) / grid, a = P(u0, v0), b = P(u1, v0), c = P(u1, v1), d = P(u0, v1);
    texTri(ctx, src, [a, b, c], [[u0 * sw, v0 * sh], [u1 * sw, v0 * sh], [u1 * sw, v1 * sh]]);
    texTri(ctx, src, [a, c, d], [[u0 * sw, v0 * sh], [u1 * sw, v1 * sh], [u0 * sw, v1 * sh]]);
  }
}
/**
 * Cantos de um painel w×h centrado em [cx, cy], girado em 3D (graus: rx = tomba para trás, ry = vira de lado,
 * rz = gira no plano) e visto com distância focal f (px; menor = perspectiva mais forte). anchor = ponto do
 * painel (0..1) que fica em [cx, cy] — aponte a câmera para um item do painel sem recalcular nada.
 * Devolve { quad, depth: [z por canto; maior = mais longe], at(u, v) → [x, y, z] de qualquer ponto do painel }.
 */
export function tiltQuad([cx, cy], w, h, { rx = 0, ry = 0, rz = 0, f = 1600, scale = 1, anchor = [.5, .5] } = {}) {
  const R = Math.PI / 180, cz = Math.cos(rz * R), sz = Math.sin(rz * R), cX = Math.cos(rx * R), sX = Math.sin(rx * R), cY = Math.cos(ry * R), sY = Math.sin(ry * R);
  const rot = (px, py) => { const x1 = px * cz - py * sz, y1 = px * sz + py * cz, y2 = y1 * cX, z2 = y1 * sX; return [x1 * cY + z2 * sY, y2, -x1 * sY + z2 * cY]; };
  const a0 = rot((anchor[0] - .5) * w * scale, (anchor[1] - .5) * h * scale);
  const at = (u, v) => { const p = rot((u - .5) * w * scale, (v - .5) * h * scale), z = p[2] - a0[2], s = f / Math.max(f * .05, f + z); return [cx + (p[0] - a0[0]) * s, cy + (p[1] - a0[1]) * s, z]; };
  const pts = [at(0, 0), at(1, 0), at(1, 1), at(0, 1)];
  return { quad: pts.map(p => [p[0], p[1]]), depth: pts.map(p => p[2]), at };
}
/**
 * Foco seletivo em 2D (profundidade de campo / tilt-shift): desenha `layer` (um canvas já pronto do tamanho do
 * quadro) nítido na região de foco e progressivamente desfocado para longe dela.
 * focus = [x, y] ponto nítido; angle = direção em que o foco cai, em graus (90 = para cima e para baixo;
 * 0 = para os lados); range = meia-largura nítida (px); falloff = px até o desfoque máximo; blur = px.
 * radial: true desfoca em volta do ponto (artigo ou captura com as bordas suaves).
 * Custa um blur de quadro inteiro: use em cenas com painel inclinado, lista em profundidade ou evidência.
 */
export function focusBand(ctx, layer, { focus = null, angle = 90, range = 140, falloff = 360, blur = 10, radial = false } = {}) {
  const W = layer.width, H = layer.height, [fx, fy] = focus || [W / 2, H / 2];
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (blur <= .2) ctx.drawImage(layer, 0, 0);
  else {
    const mk = () => canvas2d(Object.assign(document.createElement('canvas'), { width: W, height: H }));
    const F = ctx.__kitFocus && ctx.__kitFocus.W === W && ctx.__kitFocus.H === H ? ctx.__kitFocus : (ctx.__kitFocus = { W, H, soft: mk(), sharp: mk() });
    const buf = F.soft, sharp = F.sharp;
    buf.frame(); buf.filter = `blur(${blur.toFixed(2)}px)`; buf.drawImage(layer, 0, 0); buf.filter = 'none';
    const far = range + falloff; let g;
    if (radial) { g = buf.createRadialGradient(fx, fy, range, fx, fy, far); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,1)'); }
    else {
      const a = angle * Math.PI / 180, dx = Math.cos(a), dy = Math.sin(a), L = Math.hypot(W, H), s0 = clamp(.5 - far / (2 * L)), s1 = clamp(.5 - range / (2 * L)), s2 = clamp(.5 + range / (2 * L)), s3 = clamp(.5 + far / (2 * L));
      g = buf.createLinearGradient(fx - dx * L, fy - dy * L, fx + dx * L, fy + dy * L);
      g.addColorStop(0, 'rgba(0,0,0,1)'); g.addColorStop(s0, 'rgba(0,0,0,1)'); g.addColorStop(s1, 'rgba(0,0,0,0)'); g.addColorStop(s2, 'rgba(0,0,0,0)'); g.addColorStop(s3, 'rgba(0,0,0,1)'); g.addColorStop(1, 'rgba(0,0,0,1)');
    }
    buf.globalCompositeOperation = 'destination-in'; buf.fillStyle = g; buf.fillRect(0, 0, W, H);
    // nítido × (1 − m) + desfocado × m: soma exata, sem o conteúdo nítido aparecer por baixo do borrão
    sharp.frame(); sharp.drawImage(layer, 0, 0); sharp.globalCompositeOperation = 'destination-out'; sharp.fillStyle = g; sharp.fillRect(0, 0, W, H);
    sharp.globalCompositeOperation = 'lighter'; sharp.drawImage(buf.canvas, 0, 0);
    ctx.drawImage(sharp.canvas, 0, 0);
  }
  ctx.restore();
}
