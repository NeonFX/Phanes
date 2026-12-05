/*
 * Phanes — Motion Graph: o grafo de cena editável dos clipes "motion" (navegador + Node).
 *
 * Um clipe { type: 'motion', graph } na timeline canônica contém uma cena hierárquica de nós (grupos, formas,
 * caminhos vetoriais, texto, imagens, vídeos, partículas, raios de luz) com transformações 2D/3D, pivôs,
 * máscaras, mattes, efeitos, keyframes com as curvas de src/engine/motion.js, comportamentos combináveis
 * (entrada, saída, ênfase, laço, oscilação, órbita, trajetória, seguir), câmera 2.5D e luzes.
 *
 * Este módulo é a ÚNICA definição do modelo: normalização, avaliação em t, geometria, layout de texto,
 * caixas no mundo (seleção/inspeção) e as operações de edição. O desenho fica em motion-render.js; os dois
 * rodam iguais no preview (editor), na exportação (Node) e no MCP. Tudo é função pura de (grafo, t):
 * sem Math.random, Date ou estado entre quadros — o quadro N é o mesmo em qualquer ordem de busca.
 *
 * Coordenadas: espaço do projeto (W×H px), origem no canto superior esquerdo, y para baixo, z para dentro
 * da tela. A origem local de cada nó é o seu pivô (anchorX/anchorY na própria caixa); filhos são posicionados
 * relativos ao pivô do pai. Tempos (keyframes, comportamentos, start/end) são segundos locais do clipe.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSMotionGraph = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = 1;
  const NODE_TYPES = ['group', 'null', 'rect', 'ellipse', 'polygon', 'star', 'line', 'path', 'text', 'image', 'video', 'particles', 'rays'];
  const SHAPE_TYPES = ['rect', 'ellipse', 'polygon', 'star', 'line', 'path'];
  const BLENDS = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'lighter', 'hue', 'saturation', 'color', 'luminosity'];
  const FILTER_FX = ['blur', 'brightness', 'contrast', 'saturate', 'hue', 'grayscale', 'sepia', 'invert'];
  const PIXEL_FX = ['gradient-map', 'displace', 'glitch', 'posterize'];
  const OPTICAL_FX = ['bloom', 'halation', 'chromatic-aberration', 'film-grain', 'light-leak', 'lens-distortion', 'vhs-crt', 'vignette-pro', 'motion-blur'];
  const COMPOSITE_FX = ['glow', 'shadow', 'directional-blur'];
  const EFFECT_TYPES = [...FILTER_FX, ...COMPOSITE_FX, ...PIXEL_FX, ...OPTICAL_FX];
  const ANIM_TYPES = ['enter', 'exit', 'pulse', 'spin', 'oscillate', 'wiggle', 'orbit', 'path', 'follow', 'track', 'counter', 'draw', 'typewriter'];
  const LIMITS = { nodes: 400, depth: 12, keys: 240, anim: 16, points: 4000, text: 2000, particles: 2500, effects: 12, d: 20000 };

  // Propriedades numéricas animáveis do nó (keyframes[prop] = [{ t, v, e }]).
  const NUM_PROPS = {
    x: [-50000, 50000], y: [-50000, 50000], z: [-50000, 50000],
    rotation: [-36000, 36000], rotationX: [-36000, 36000], rotationY: [-36000, 36000],
    scale: [0, 100], scaleX: [-100, 100], scaleY: [-100, 100], skewX: [-80, 80],
    anchorX: [-10, 10], anchorY: [-10, 10], opacity: [0, 1],
    w: [0, 50000], h: [0, 50000], radius: [0, 25000], strokeWidth: [0, 2000],
    trimStart: [0, 1], trimEnd: [0, 1], trimOffset: [-100, 100],
    size: [1, 2000], tracking: [-200, 2000], lineHeight: [0.5, 4],
    blur: [0, 400], depth: [-10, 10], progress: [0, 1], value: [-1e12, 1e12], innerRatio: [0.01, 1],
    'shadow.blur': [0, 600], 'shadow.x': [-2000, 2000], 'shadow.y': [-2000, 2000], 'shadow.opacity': [0, 1],
    'glow.size': [0, 600], 'glow.strength': [0, 4],
    'mask.x': [-50000, 50000], 'mask.y': [-50000, 50000], 'mask.w': [0, 50000], 'mask.h': [0, 50000],
    'mask.radius': [0, 25000], 'mask.feather': [0, 400], 'mask.rotation': [-36000, 36000],
    'backdrop.blur': [0, 200], 'material.roughness': [0, 1], 'material.metalness': [0, 1], 'material.emissive': [0, 4],
    'emitter.rate': [0, 1], 'rays.intensity': [0, 4], 'rays.spread': [0, 360], 'rays.length': [0, 20000]
  };
  const COLOR_PROPS = ['fill', 'stroke', 'shadow.color', 'glow.color'];
  const CAMERA_PROPS = { x: [-50000, 50000], y: [-50000, 50000], z: [-50000, 50000], targetX: [-50000, 50000], targetY: [-50000, 50000], targetZ: [-50000, 50000], zoom: [50, 50000], roll: [-3600, 3600], focus: [1, 100000], aperture: [0, 200] };
  const LIGHT_PROPS = { x: [-50000, 50000], y: [-50000, 50000], z: [-50000, 50000], intensity: [0, 10] };
  const BUNDLED_FONTS = { Inter: [400, 700, 800, 900], 'EB Garamond': [400, 700], 'JetBrains Mono': [400, 700] };

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const fin = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const r4 = v => Math.round(v * 10000) / 10000;
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const ID_RE = /^[A-Za-z][\w-]{0,47}$/;

  /* ------------------------------------------------------------------ curvas (motion.js) */

  let motionLib = null;
  function motion() {
    if (motionLib) return motionLib;
    try { if (typeof module === 'object' && module.exports && typeof require === 'function') motionLib = require('./motion'); } catch { /* */ }
    if (!motionLib && typeof self !== 'undefined' && self.CSMotion) motionLib = self.CSMotion;
    if (!motionLib && typeof globalThis !== 'undefined' && globalThis.CSMotion) motionLib = globalThis.CSMotion;
    return motionLib || { ease: (e, p) => p, normalize: e => String(e || 'linear'), isValid: () => true, interpolate: null };
  }
  const ease = (e, p) => motion().ease(e || 'cubic-out', clamp(p, 0, 1));

  /* ------------------------------------------------------------------ cores */

  const NAMED = { white: '#ffffff', black: '#000000', transparent: '#00000000', red: '#ff3b30', none: '#00000000' };
  function parseColor(c) {
    if (Array.isArray(c) && c.length >= 3) return [fin(c[0]), fin(c[1]), fin(c[2]), c.length > 3 ? fin(c[3], 1) : 1];
    let s = String(c == null ? '#000000' : c).trim().toLowerCase();
    if (NAMED[s]) s = NAMED[s];
    let m = /^#([0-9a-f]{3,8})$/.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = h.split('').map(ch => ch + ch).join('');
      const n = parseInt(h.slice(0, 6).padEnd(6, '0'), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255, h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
    }
    m = /^rgba?\(([^)]+)\)$/.exec(s);
    if (m) { const p = m[1].split(',').map(x => parseFloat(x)); return [fin(p[0]), fin(p[1]), fin(p[2]), p.length > 3 ? fin(p[3], 1) : 1]; }
    return [0, 0, 0, 1];
  }
  const colorCss = (c, alphaMul = 1) => { const [r, g, b, a] = parseColor(c); return `rgba(${Math.round(clamp(r, 0, 255))},${Math.round(clamp(g, 0, 255))},${Math.round(clamp(b, 0, 255))},${r4(clamp(a * alphaMul, 0, 1))})`; };
  function colorHex(c) { const [r, g, b, a] = parseColor(c); const hx = v => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0'); return `#${hx(r)}${hx(g)}${hx(b)}${a < 0.999 ? hx(a * 255) : ''}`; }
  function lerpColor(a, b, k) {
    const A = parseColor(a), B = parseColor(b);
    // mistura em luz linear aproximada (gama 2): evita o "cinza sujo" no meio de duas cores saturadas
    const ch = i => Math.sqrt(Math.max(0, A[i] * A[i] + (B[i] * B[i] - A[i] * A[i]) * k));
    return colorHex([ch(0), ch(1), ch(2), A[3] + (B[3] - A[3]) * k]);
  }
  const isColorString = v => typeof v === 'string' && (/^#[0-9a-f]{3,8}$/i.test(v) || /^rgba?\(/i.test(v) || Object.hasOwn(NAMED, v.toLowerCase()));

  /* ------------------------------------------------------------------ ruído determinístico */

  function hash01(i, seed = 1) {
    let x = Math.imul((i | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(seed | 0, 0xc2b2ae35);
    x ^= x >>> 16; x = Math.imul(x, 0x7feb352d); x ^= x >>> 15; x = Math.imul(x, 0x846ca68b); x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }
  /** Ruído suave em [-1, 1]: soma de senos com fases sorteadas pela semente (contínuo em t). */
  function smoothNoise(t, seed, ch = 0) {
    let v = 0, amp = 0;
    for (let k = 0; k < 3; k++) {
      const f = 0.71 + k * 0.97 + hash01(k * 7 + ch * 31, seed) * 0.6, ph = hash01(k * 13 + ch * 17 + 3, seed) * Math.PI * 2, a = 1 / (k + 1);
      v += Math.sin(t * f * Math.PI * 2 + ph) * a; amp += a;
    }
    return v / amp;
  }

  /* ------------------------------------------------------------------ matrizes 3D (3×4, linha maior) */

  const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  function mul(A, B) {
    const o = new Array(12);
    for (let r = 0; r < 3; r++) {
      const a0 = A[r * 4], a1 = A[r * 4 + 1], a2 = A[r * 4 + 2], a3 = A[r * 4 + 3];
      o[r * 4] = a0 * B[0] + a1 * B[4] + a2 * B[8];
      o[r * 4 + 1] = a0 * B[1] + a1 * B[5] + a2 * B[9];
      o[r * 4 + 2] = a0 * B[2] + a1 * B[6] + a2 * B[10];
      o[r * 4 + 3] = a0 * B[3] + a1 * B[7] + a2 * B[11] + a3;
    }
    return o;
  }
  const apply = (M, x, y, z = 0) => [M[0] * x + M[1] * y + M[2] * z + M[3], M[4] * x + M[5] * y + M[6] * z + M[7], M[8] * x + M[9] * y + M[10] * z + M[11]];
  /** Matriz local: T(x,y,z) · Rz · Ry · Rx · Skew · S (ordem dos editores profissionais: X, depois Y, depois Z). */
  function localMatrix(p) {
    const rz = (fin(p.rotation) * Math.PI) / 180, ry = (fin(p.rotationY) * Math.PI) / 180, rx = (fin(p.rotationX) * Math.PI) / 180;
    const cz = Math.cos(rz), sz = Math.sin(rz), cy = Math.cos(ry), sy = Math.sin(ry), cx = Math.cos(rx), sx = Math.sin(rx);
    // R = Rz·Ry·Rx
    const R = [
      cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx,
      sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx,
      -sy, cy * sx, cy * cx
    ];
    const sc = fin(p.scale, 1), kx = fin(p.scaleX, 1) * sc, ky = fin(p.scaleY, 1) * sc;
    const sk = Math.tan((clamp(fin(p.skewX), -80, 80) * Math.PI) / 180);
    // colunas: X = R·(kx,0,0); Y = R·(sk*ky, ky, 0)
    return [
      R[0] * kx, (R[0] * sk + R[1]) * ky, R[2], fin(p.x),
      R[3] * kx, (R[3] * sk + R[4]) * ky, R[5], fin(p.y),
      R[6] * kx, (R[6] * sk + R[7]) * ky, R[8], fin(p.z)
    ];
  }
  const is3dMatrix = M => Math.abs(M[2]) > 1e-9 || Math.abs(M[6]) > 1e-9 || Math.abs(M[8]) > 1e-9 || Math.abs(M[9]) > 1e-9 || Math.abs(M[11]) > 1e-6;

  /* ------------------------------------------------------------------ câmera */

  const vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const vnorm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const defaultZoom = W => Math.round(W * 1.3889); // 1920 → 2667 px (lente de ~50 mm, a câmera padrão dos editores)

  function cameraDefaults(W, H) {
    const zoom = defaultZoom(W);
    return { x: W / 2, y: H / 2, z: -zoom, targetX: W / 2, targetY: H / 2, targetZ: 0, zoom, roll: 0, focus: zoom, aperture: 0, dof: false };
  }

  /** Câmera avaliada: base de vista (r, d, f), zoom e função de projeção para o espaço do projeto. */
  function evalCamera(graph, t, W, H, nodeWorld) {
    const cam = graph.camera || {};
    const def = cameraDefaults(W, H);
    const val = k => {
      const base = cam[k] !== undefined ? fin(cam[k], def[k]) : def[k];
      const list = cam.keyframes && cam.keyframes[k];
      return list && list.length ? interp(list, t, base) : base;
    };
    const c = {};
    for (const k of Object.keys(CAMERA_PROPS)) c[k] = val(k);
    // comportamentos de câmera (órbita, dolly, crane, tremido de mão) somam sobre a base
    for (const a of cam.anim || []) cameraAnim(c, a, t);
    if (cam.targetNode && nodeWorld) {
      const w = nodeWorld(cam.targetNode);
      if (w) { c.targetX = w[0]; c.targetY = w[1]; c.targetZ = w[2]; }
    }
    if (cam.focusNode && nodeWorld) {
      const w = nodeWorld(cam.focusNode);
      if (w) c.focus = Math.max(1, Math.hypot(w[0] - c.x, w[1] - c.y, w[2] - c.z));
    }
    const pos = [c.x, c.y, c.z];
    let f = vnorm(vsub([c.targetX, c.targetY, c.targetZ], pos));
    if (!Number.isFinite(f[0])) f = [0, 0, 1];
    let r = vcross([0, 1, 0], f);
    if (Math.hypot(r[0], r[1], r[2]) < 1e-6) r = [1, 0, 0];
    r = vnorm(r);
    let d = vnorm(vcross(f, r));
    const roll = (c.roll * Math.PI) / 180;
    if (roll) { const cr = Math.cos(roll), sr = Math.sin(roll); const r2 = [r[0] * cr + d[0] * sr, r[1] * cr + d[1] * sr, r[2] * cr + d[2] * sr]; d = [d[0] * cr - r[0] * sr, d[1] * cr - r[1] * sr, d[2] * cr - r[2] * sr]; r = r2; }
    const zoom = Math.max(50, c.zoom);
    const identity = Math.abs(c.x - W / 2) < 1e-6 && Math.abs(c.y - H / 2) < 1e-6 && Math.abs(c.z + zoom) < 1e-6 && Math.abs(c.targetX - W / 2) < 1e-6 && Math.abs(c.targetY - H / 2) < 1e-6 && Math.abs(c.targetZ) < 1e-6 && !roll;
    const project = p => {
      const v = vsub(p, pos), vz = vdot(v, f);
      const k = zoom / Math.max(1e-3, vz);
      return { x: W / 2 + vdot(v, r) * k, y: H / 2 + vdot(v, d) * k, z: vz, k };
    };
    return { ...c, zoom, pos, r, d, f, identity, project, dof: Boolean(cam.dof || c.aperture > 0), near: 2 };
  }

  function cameraAnim(c, a, t) {
    if (!a || !a.type) return;
    const at = fin(a.at), dur = Math.max(1e-3, fin(a.duration, 1));
    const p = clamp((t - at) / dur, 0, 1), e = ease(a.ease || 'sine-in-out', p);
    if (t < at && a.type !== 'handheld') return;
    if (a.type === 'orbit') {
      // gira a posição da câmera em volta do alvo (eixo vertical), de `from` a `to` graus
      const ang = ((fin(a.from) + (fin(a.to, 30) - fin(a.from)) * e) * Math.PI) / 180;
      const dx = c.x - c.targetX, dz = c.z - c.targetZ;
      c.x = c.targetX + dx * Math.cos(ang) - dz * Math.sin(ang);
      c.z = c.targetZ + dx * Math.sin(ang) + dz * Math.cos(ang);
      if (a.tilt) { const tl = (fin(a.tilt) * e * Math.PI) / 180; const dy = c.y - c.targetY, dz2 = c.z - c.targetZ; c.y = c.targetY + dy * Math.cos(tl) - dz2 * Math.sin(tl); c.z = c.targetZ + dy * Math.sin(tl) + dz2 * Math.cos(tl); }
    } else if (a.type === 'dolly') { const d = fin(a.distance, 400) * e; c.z += d; c.targetZ += a.keepTarget ? 0 : d; }
    else if (a.type === 'truck') { c.x += fin(a.distance, 300) * e; c.targetX += fin(a.distance, 300) * e; }
    else if (a.type === 'crane' || a.type === 'pedestal') { c.y += fin(a.distance, -200) * e; if (a.type === 'pedestal') c.targetY += fin(a.distance, -200) * e; }
    else if (a.type === 'zoom') c.zoom *= Math.exp(Math.log(Math.max(0.05, fin(a.factor, 1.2))) * e);
    else if (a.type === 'handheld') {
      const amp = fin(a.amount, 6), fr = fin(a.frequency, 0.6), seed = fin(a.seed, 7);
      c.x += smoothNoise(t * fr, seed, 0) * amp; c.y += smoothNoise(t * fr, seed, 1) * amp * 0.7; c.roll += smoothNoise(t * fr, seed, 2) * amp * 0.04;
    }
  }

  /* ------------------------------------------------------------------ keyframes */

  function interp(list, t, fallback) {
    if (!Array.isArray(list) || !list.length) return fallback;
    if (t <= list[0].t) return list[0].v;
    const last = list[list.length - 1];
    if (t >= last.t) return last.v;
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (list[mid].t <= t) lo = mid; else hi = mid; }
    const a = list[lo], b = list[lo + 1], span = b.t - a.t;
    if (span <= 0 || a.e === 'hold') return span <= 0 ? b.v : a.v;
    const k = motion().ease(a.e || 'linear', (t - a.t) / span);
    if (typeof a.v === 'string' || typeof b.v === 'string') return lerpColor(a.v, b.v, clamp(k, 0, 1));
    return a.v + (b.v - a.v) * k;
  }

  /* ------------------------------------------------------------------ normalização */

  const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

  function normKeys(list, prop, isColor) {
    if (!Array.isArray(list)) return [];
    const bounds = NUM_PROPS[prop] || CAMERA_PROPS[prop] || LIGHT_PROPS[prop] || (/^fx\.\d+\.\w+$/.test(prop) ? [-100000, 100000] : null);
    const out = [];
    for (const k of list.slice(0, LIMITS.keys)) {
      if (!k || !Number.isFinite(+k.t)) continue;
      const e = k.e === undefined || k.e === null ? 'cubic-in-out' : motion().normalize(k.e, 'cubic-in-out');
      if (isColor) { if (!isColorString(k.v)) continue; out.push({ t: r4(Math.max(0, +k.t)), v: colorHex(k.v), e }); continue; }
      if (!Number.isFinite(+k.v)) continue;
      out.push({ t: r4(Math.max(0, +k.t)), v: bounds ? clamp(+k.v, bounds[0], bounds[1]) : +k.v, e });
    }
    out.sort((a, b) => a.t - b.t);
    return out.filter((k, i) => i === 0 || Math.abs(k.t - out[i - 1].t) > 1e-4);
  }
  const isKfProp = p => Object.hasOwn(NUM_PROPS, p) || COLOR_PROPS.includes(p) || /^fx\.\d+\.(amount|size|strength|radius|threshold|angle|length|frequency|speed)$/.test(p);

  const bound = (v, b, d) => (v === undefined ? undefined : isBinding(v) ? v : clamp(fin(v, d), b[0], b[1]));
  const isBinding = v => isObj(v) && typeof v.$p === 'string';

  function normFill(f) {
    if (f === undefined) return undefined;
    if (f === null || f === 'none') return null;
    if (isBinding(f)) return f;
    if (typeof f === 'string') return isColorString(f) ? colorHex(f) : undefined;
    if (isObj(f) && (f.type === 'linear' || f.type === 'radial')) {
      const stops = (Array.isArray(f.stops) ? f.stops : []).slice(0, 12).map(s => Array.isArray(s) ? [clamp(fin(s[0]), 0, 1), isColorString(s[1]) || isBinding(s[1]) ? (isBinding(s[1]) ? s[1] : colorHex(s[1])) : '#000000'] : null).filter(Boolean);
      if (stops.length < 2) return undefined;
      const out = { type: f.type, stops };
      if (f.type === 'linear') out.angle = clamp(fin(f.angle, 90), -720, 720);
      else { out.cx = clamp(fin(f.cx, 0.5), -2, 3); out.cy = clamp(fin(f.cy, 0.5), -2, 3); out.r = clamp(fin(f.r, 0.6), 0.01, 4); }
      return out;
    }
    return undefined;
  }

  function normEffect(fx) {
    if (!isObj(fx) || !EFFECT_TYPES.includes(fx.type)) return null;
    const out = { type: fx.type, amount: clamp(fin(fx.amount, 50), 0, 400) };
    if (fx.enabled === false) out.enabled = false;
    const P = isObj(fx.params) ? fx.params : fx;
    const keep = {};
    for (const k of ['size', 'strength', 'radius', 'threshold', 'angle', 'length', 'frequency', 'speed', 'x', 'y', 'blur', 'opacity', 'levels', 'seed', 'rate', 'shift', 'intensity', 'scale']) if (Number.isFinite(+P[k])) keep[k] = clamp(+P[k], -100000, 100000);
    for (const k of ['color', 'mode']) if (typeof P[k] === 'string') keep[k] = k === 'color' ? colorHex(P[k]) : P[k].slice(0, 20);
    if (Array.isArray(P.stops)) keep.stops = P.stops.slice(0, 8).filter(s => Array.isArray(s) && isColorString(s[1])).map(s => [clamp(fin(s[0]), 0, 1), colorHex(s[1])]);
    if (Object.keys(keep).length) out.params = keep;
    return out;
  }

  function normAnim(a) {
    if (!isObj(a) || !ANIM_TYPES.includes(a.type)) return null;
    const out = { type: a.type };
    const nums = ['at', 'duration', 'period', 'frequency', 'radius', 'phase', 'seed', 'lag', 'from', 'to', 'decimals', 'stagger', 'tilt', 'speed', 'cps'];
    for (const k of nums) if (a[k] !== undefined && (Number.isFinite(+a[k]) || isBinding(a[k]))) out[k] = isBinding(a[k]) ? a[k] : clamp(+a[k], -1e9, 1e9);
    if (a.ease !== undefined) out.ease = motion().normalize(a.ease, 'cubic-out');
    for (const k of ['axis', 'target', 'unit', 'prefix', 'suffix', 'locale', 'mode', 'trackId']) if (typeof a[k] === 'string') out[k] = a[k].slice(0, 80);
    if (a.orient !== undefined) out.orient = Boolean(a.orient);
    if (a.loop !== undefined) out.loop = Boolean(a.loop);
    for (const k of ['props', 'amount']) if (isObj(a[k])) out[k] = pickNumeric(a[k]);
    if ((isObj(a.from) && !isBinding(a.from)) || (isObj(a.to) && !isBinding(a.to))) { if (isObj(a.from) && !isBinding(a.from)) out.from = pickState(a.from); if (isObj(a.to) && !isBinding(a.to)) out.to = pickState(a.to); }
    if (Array.isArray(a.center)) out.center = [fin(a.center[0]), fin(a.center[1]), fin(a.center[2])];
    if (Array.isArray(a.offset)) out.offset = [fin(a.offset[0]), fin(a.offset[1]), fin(a.offset[2])];
    if (Array.isArray(a.points)) out.points = a.points.slice(0, LIMITS.points).filter(p => Array.isArray(p)).map(p => p.map(v => r4(fin(v))));
    if (typeof a.d === 'string') out.d = a.d.slice(0, LIMITS.d);
    return out;
  }
  function pickNumeric(o) { const r = {}; for (const [k, v] of Object.entries(o)) if (Number.isFinite(+v) && /^[\w.]{1,30}$/.test(k)) r[k] = +v; return r; }
  function pickState(o) {
    const r = {};
    for (const [k, v] of Object.entries(o)) {
      if (!/^[\w.]{1,30}$/.test(k)) continue;
      if (COLOR_PROPS.includes(k) || k === 'color') { if (isColorString(v)) r[k] = colorHex(v); }
      else if (Number.isFinite(+v)) r[k] = +v;
    }
    return r;
  }

  function normTextAnimator(a) {
    if (!isObj(a)) return null;
    const out = {
      unit: ['char', 'word', 'line'].includes(a.unit) ? a.unit : 'word',
      mode: ['in', 'out', 'pulse', 'highlight'].includes(a.mode) ? a.mode : 'in',
      at: fin(a.at), stagger: clamp(fin(a.stagger, a.unit === 'char' ? 0.03 : 0.08), 0, 10), duration: clamp(fin(a.duration, 0.5), 0.01, 30),
      ease: motion().normalize(a.ease || (a.mode === 'out' ? 'cubic-in' : 'cubic-out'), 'cubic-out'),
      order: ['forward', 'reverse', 'center', 'edges', 'random'].includes(a.order) ? a.order : 'forward'
    };
    if (isObj(a.from)) out.from = pickState(a.from);
    if (isObj(a.to)) out.to = pickState(a.to);
    if (!out.from && !out.to) out.from = out.mode === 'in' ? { opacity: 0, y: 24 } : undefined;
    if (Array.isArray(a.times)) out.times = a.times.slice(0, 2000).map(v => r4(fin(v)));
    if (Array.isArray(a.range)) out.range = [Math.max(0, Math.floor(fin(a.range[0]))), Math.max(0, Math.floor(fin(a.range[1], 1e9)))];
    if (Number.isFinite(+a.seed)) out.seed = +a.seed;
    if (typeof a.color === 'string' && isColorString(a.color)) out.color = colorHex(a.color);
    if (Number.isFinite(+a.glow)) out.glow = clamp(+a.glow, 0, 200);
    // clip 'line': cada unidade só aparece dentro da faixa da própria linha (revelação "sobe da linha de base")
    if (a.clip === 'line' || a.clip === true) out.clip = 'line';
    return out;
  }

  function normMask(m) {
    if (m === null) return null;
    if (!isObj(m)) return undefined;
    const out = { shape: ['rect', 'ellipse', 'path'].includes(m.shape) ? m.shape : 'rect' };
    for (const k of ['x', 'y', 'w', 'h', 'radius', 'feather', 'rotation']) if (m[k] !== undefined) out[k] = isBinding(m[k]) ? m[k] : fin(m[k]);
    if (m.invert) out.invert = true;
    if (typeof m.d === 'string') out.d = m.d.slice(0, LIMITS.d);
    if (Array.isArray(m.points)) out.points = m.points.slice(0, LIMITS.points).map(p => [fin(p[0]), fin(p[1])]);
    return out;
  }

  function normEmitter(e) {
    if (!isObj(e)) return undefined;
    const out = {};
    const nums = { count: [1, LIMITS.particles], seed: [0, 1e9], life: [0.05, 60], lifeJitter: [0, 1], speed: [0, 20000], speedJitter: [0, 1], angle: [-3600, 3600], spread: [0, 360], gravity: [-20000, 20000], drag: [0, 20], size: [0.1, 2000], sizeJitter: [0, 1], turbulence: [0, 5000], frequency: [0, 50], opacity: [0, 1], twinkle: [0, 1], depth: [0, 20000], rate: [0, 1], burst: [-1, 1e6], w: [0, 50000], h: [0, 50000], fade: [0, 1], grow: [-1, 4] };
    for (const [k, b] of Object.entries(nums)) if (e[k] !== undefined) out[k] = clamp(fin(e[k]), b[0], b[1]);
    if (['point', 'box', 'ring', 'line'].includes(e.emit)) out.emit = e.emit;
    if (['circle', 'square', 'spark', 'ring', 'star', 'soft'].includes(e.shape)) out.shape = e.shape;
    if (Array.isArray(e.colors)) out.colors = e.colors.filter(isColorString).slice(0, 8).map(colorHex);
    if (e.loop !== undefined) out.loop = Boolean(e.loop);
    return out;
  }

  /** Normaliza um nó (entrada externa → forma canônica). prev = nó atual (update parcial). */
  function normNode(input, prev) {
    const n = prev ? clone(prev) : {};
    const src = input || {};
    if (!prev) {
      if (!NODE_TYPES.includes(src.type)) fail('INVALID_NODE', `Tipo de nó desconhecido: ${src.type}. Tipos: ${NODE_TYPES.join(', ')}`);
      n.type = src.type;
      if (src.id !== undefined) { if (!ID_RE.test(String(src.id))) fail('INVALID_NODE', `id inválido: ${src.id}`); n.id = String(src.id); }
    }
    if (src.name !== undefined) n.name = String(src.name).slice(0, 80);
    if (src.parent !== undefined) n.parent = src.parent ? String(src.parent) : null;
    for (const k of ['visible', 'locked', 'clip', 'isolate', 'closed', 'smooth', 'italic', 'loop', 'orient', 'cast']) if (src[k] !== undefined) n[k] = Boolean(src[k]);
    for (const [k, b] of Object.entries(NUM_PROPS)) {
      if (k.includes('.')) continue;
      if (src[k] !== undefined) { const v = bound(src[k], b, 0); if (v === undefined || v === null) delete n[k]; else n[k] = v; }
    }
    for (const k of ['start', 'end', 'timeOffset', 'inPoint', 'speed', 'sides', 'maxWidth', 'weight']) if (src[k] !== undefined) {
      if (src[k] === null) { delete n[k]; continue; }
      n[k] = isBinding(src[k]) ? src[k] : k === 'sides' ? Math.round(clamp(fin(src[k], 6), 3, 64)) : k === 'weight' ? Math.round(clamp(fin(src[k], 700), 100, 900)) : k === 'speed' ? clamp(fin(src[k], 1), 0.05, 16) : clamp(fin(src[k]), k === 'timeOffset' ? -3600 : 0, 86400);
    }
    if (src.blend !== undefined) n.blend = BLENDS.includes(src.blend) ? src.blend : 'normal';
    if (src.fill !== undefined) { const f = normFill(src.fill); if (f === undefined) fail('INVALID_NODE', `fill inválido em ${n.id || n.type}`); n.fill = f; }
    if (src.stroke !== undefined) n.stroke = src.stroke === null || src.stroke === 'none' ? null : isBinding(src.stroke) ? src.stroke : isColorString(src.stroke) ? colorHex(src.stroke) : normFill(src.stroke) || null;
    if (src.lineCap !== undefined) n.lineCap = ['butt', 'round', 'square'].includes(src.lineCap) ? src.lineCap : 'round';
    if (src.lineJoin !== undefined) n.lineJoin = ['miter', 'round', 'bevel'].includes(src.lineJoin) ? src.lineJoin : 'round';
    if (src.dash !== undefined) n.dash = Array.isArray(src.dash) ? src.dash.slice(0, 8).map(v => clamp(fin(v), 0, 5000)) : null;
    if (src.arrow !== undefined) n.arrow = ['start', 'end', 'both'].includes(src.arrow) ? src.arrow : null;
    if (src.arrowSize !== undefined) n.arrowSize = clamp(fin(src.arrowSize, 14), 2, 400);
    if (src.points !== undefined) n.points = Array.isArray(src.points) ? src.points.slice(0, LIMITS.points).filter(Array.isArray).map(p => [r4(fin(p[0])), r4(fin(p[1]))]) : undefined;
    if (src.d !== undefined) n.d = String(src.d || '').slice(0, LIMITS.d);
    if (src.text !== undefined) n.text = isBinding(src.text) ? src.text : String(src.text).slice(0, LIMITS.text);
    if (src.font !== undefined) n.font = String(src.font).replace(/["'<>;{}]/g, '').slice(0, 60) || 'Inter';
    if (src.align !== undefined) n.align = ['left', 'center', 'right'].includes(src.align) ? src.align : 'center';
    if (src.case !== undefined) n.case = ['upper', 'lower', 'none'].includes(src.case) ? src.case : 'none';
    if (src.wrap !== undefined) n.wrap = src.wrap === 'greedy' ? 'greedy' : 'balance';
    if (src.mediaName !== undefined) n.mediaName = src.mediaName ? String(src.mediaName).slice(0, 240) : null;
    if (src.fit !== undefined) n.fit = ['cover', 'contain', 'fill'].includes(src.fit) ? src.fit : 'cover';
    for (const k of ['shadow', 'glow', 'backdrop', 'material', 'rays', 'layout']) {
      if (src[k] === undefined) continue;
      if (src[k] === null || src[k] === false) { delete n[k]; continue; }
      if (!isObj(src[k])) continue;
      const o = { ...(n[k] || {}) };
      for (const [kk, vv] of Object.entries(src[k])) {
        if (kk === 'color' || kk === 'colorB') { if (isColorString(vv) || isBinding(vv)) o[kk] = isBinding(vv) ? vv : colorHex(vv); }
        else if (kk === 'type' || kk === 'align' || kk === 'justify') o[kk] = String(vv).slice(0, 20);
        else if (kk === 'lit' || kk === 'auto' || kk === 'inner') o[kk] = Boolean(vv);
        else if (Number.isFinite(+vv) || isBinding(vv)) o[kk] = isBinding(vv) ? vv : +vv;
      }
      n[k] = o;
    }
    if (src.mask !== undefined) { const m = normMask(src.mask); if (m === null) delete n.mask; else if (m) n.mask = m; }
    if (src.matte !== undefined) {
      if (!src.matte) delete n.matte;
      else if (isObj(src.matte) && typeof src.matte.source === 'string') n.matte = { source: src.matte.source, mode: ['alpha', 'alpha-inverted', 'luma', 'luma-inverted'].includes(src.matte.mode) ? src.matte.mode : 'alpha' };
    }
    if (src.effects !== undefined) n.effects = (Array.isArray(src.effects) ? src.effects : []).slice(0, LIMITS.effects).map(normEffect).filter(Boolean);
    if (src.emitter !== undefined) { const e = normEmitter(src.emitter); if (e) n.emitter = { ...(n.emitter || {}), ...e }; }
    if (src.animators !== undefined) n.animators = (Array.isArray(src.animators) ? src.animators : []).slice(0, 8).map(normTextAnimator).filter(Boolean);
    if (src.anim !== undefined) n.anim = (Array.isArray(src.anim) ? src.anim : []).slice(0, LIMITS.anim).map(normAnim).filter(Boolean);
    if (src.keyframes !== undefined) {
      n.keyframes = {};
      if (isObj(src.keyframes)) for (const [p, list] of Object.entries(src.keyframes)) { if (!isKfProp(p)) continue; const k = normKeys(list, p, COLOR_PROPS.includes(p)); if (k.length) n.keyframes[p] = k; }
    }
    if (src.component !== undefined) n.component = isObj(src.component) ? { id: String(src.component.id || '').slice(0, 60), variant: src.component.variant ? String(src.component.variant).slice(0, 40) : undefined, version: fin(src.component.version, 1) } : undefined;
    if (src.notes !== undefined) n.notes = String(src.notes).slice(0, 300);
    if (n.type === 'text' && n.text === undefined) n.text = 'Texto';
    if (n.type === 'group' || n.type === 'null') { delete n.fill; }
    return n;
  }

  function normCamera(c, prev) {
    const out = prev ? clone(prev) : {};
    if (!isObj(c)) return out;
    for (const k of Object.keys(CAMERA_PROPS)) if (c[k] !== undefined) out[k] = c[k] === null ? undefined : clamp(fin(c[k]), CAMERA_PROPS[k][0], CAMERA_PROPS[k][1]);
    if (c.fov !== undefined && c.zoom === undefined) out.fovDeg = clamp(fin(c.fov, 40), 5, 150);
    if (c.dof !== undefined) out.dof = Boolean(c.dof);
    for (const k of ['targetNode', 'focusNode']) if (c[k] !== undefined) out[k] = c[k] ? String(c[k]) : undefined;
    if (c.anim !== undefined) out.anim = (Array.isArray(c.anim) ? c.anim : []).slice(0, 8).filter(a => isObj(a) && ['orbit', 'dolly', 'truck', 'crane', 'pedestal', 'zoom', 'handheld'].includes(a.type)).map(a => ({ ...pickNumeric(a), type: a.type, ...(a.ease ? { ease: motion().normalize(a.ease, 'sine-in-out') } : {}), ...(a.keepTarget ? { keepTarget: true } : {}) }));
    if (c.keyframes !== undefined) { out.keyframes = {}; if (isObj(c.keyframes)) for (const [p, list] of Object.entries(c.keyframes)) if (CAMERA_PROPS[p]) { const k = normKeys(list, p); if (k.length) out.keyframes[p] = k; } }
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  function normLight(l, i) {
    if (!isObj(l)) return null;
    const type = ['ambient', 'directional', 'point'].includes(l.type) ? l.type : 'directional';
    const out = { id: ID_RE.test(String(l.id || '')) ? String(l.id) : `light${i + 1}`, type, color: isColorString(l.color) ? colorHex(l.color) : '#ffffff', intensity: clamp(fin(l.intensity, type === 'ambient' ? 0.35 : 0.9), 0, 10) };
    if (type !== 'ambient') for (const k of ['x', 'y', 'z']) out[k] = fin(l[k], k === 'z' ? -900 : k === 'x' ? -600 : -700);
    if (isObj(l.keyframes)) { out.keyframes = {}; for (const [p, list] of Object.entries(l.keyframes)) if (LIGHT_PROPS[p]) { const k = normKeys(list, p); if (k.length) out.keyframes[p] = k; } }
    return out;
  }

  function emptyGraph() { return { version: VERSION, nodes: [], camera: {}, lights: [], params: {}, paramSchema: {}, seed: 1 }; }

  /** Valida e normaliza um grafo inteiro (criação, importação, snapshot de componente). */
  function normalizeGraph(input) {
    const g = emptyGraph();
    if (!isObj(input)) return g;
    if (Number.isFinite(+input.seed)) g.seed = Math.round(clamp(+input.seed, 0, 1e9));
    if (input.background !== undefined) g.background = input.background && isColorString(input.background) ? colorHex(input.background) : undefined;
    if (isObj(input.params)) g.params = sanitizeParams(input.params);
    if (isObj(input.paramSchema)) g.paramSchema = sanitizeSchema(input.paramSchema);
    if (isObj(input.camera)) g.camera = normCamera(input.camera);
    if (Array.isArray(input.lights)) g.lights = input.lights.slice(0, 8).map(normLight).filter(Boolean);
    if (input.motionBlur !== undefined) g.motionBlur = input.motionBlur ? { shutter: clamp(fin(input.motionBlur.shutter, 180), 15, 720), samples: Math.round(clamp(fin(input.motionBlur.samples, 8), 2, 24)) } : undefined;
    const flat = [];
    flattenInput(input.nodes || [], null, flat);
    const ids = new Set();
    // ids temporários (pais sem id com filhos aninhados) viram ids estáveis antes da validação
    const explicit = new Set(flat.map(r => r.id).filter(id => typeof id === 'string' && !id.startsWith('__tmp')));
    const tmp = new Map();
    for (const r of flat) if (typeof r.id === 'string' && r.id.startsWith('__tmp')) { const real = nextId({ nodes: [] }, r.type, [...explicit, ...tmp.values()]); tmp.set(r.id, real); r.id = real; }
    for (const r of flat) if (tmp.has(r.parent)) r.parent = tmp.get(r.parent);
    for (const raw of flat) {
      const n = normNode(raw);
      if (!n.id) n.id = nextId(g, n.type, [...ids, ...explicit, ...tmp.values()]);
      if (ids.has(n.id)) fail('INVALID_GRAPH', `id duplicado: ${n.id}`);
      ids.add(n.id);
      g.nodes.push(n);
      if (g.nodes.length > LIMITS.nodes) fail('GRAPH_TOO_LARGE', `Máximo de ${LIMITS.nodes} nós por cena`);
    }
    for (const n of g.nodes) if (n.parent && !ids.has(n.parent)) n.parent = null;
    checkCycles(g);
    if (g.background === undefined) delete g.background;
    if (g.motionBlur === undefined) delete g.motionBlur;
    return g;
  }
  /** Aceita filhos aninhados (children: [...]) e achata em lista com parent. */
  function flattenInput(list, parent, out) {
    for (const raw of Array.isArray(list) ? list : []) {
      if (!isObj(raw)) continue;
      const { children, ...rest } = raw;
      const node = { ...rest };
      if (parent && node.parent === undefined) node.parent = parent;
      if (!node.id && Array.isArray(children) && children.length) node.id = `__tmp${out.length}`;
      out.push(node);
      if (Array.isArray(children)) flattenInput(children, node.id, out);
    }
    // ids temporários: viram ids estáveis em normalizeGraph (nextId), e filhos apontam para eles
    return out;
  }
  function sanitizeParams(p) {
    const out = {};
    for (const [k, v] of Object.entries(p).slice(0, 80)) {
      if (!/^[A-Za-z][\w]{0,40}$/.test(k)) continue;
      if (typeof v === 'string') out[k] = v.slice(0, 1000);
      else if (Number.isFinite(+v) && typeof v !== 'boolean') out[k] = +v;
      else if (typeof v === 'boolean') out[k] = v;
      else if (Array.isArray(v)) out[k] = clone(v.slice(0, 40));
    }
    return out;
  }
  function sanitizeSchema(s) {
    const out = {};
    for (const [k, v] of Object.entries(s).slice(0, 80)) {
      if (!/^[A-Za-z][\w]{0,40}$/.test(k) || !isObj(v)) continue;
      const d = { type: ['text', 'color', 'number', 'boolean', 'select', 'media', 'list'].includes(v.type) ? v.type : 'text' };
      if (v.label) d.label = String(v.label).slice(0, 60);
      for (const kk of ['min', 'max', 'step']) if (Number.isFinite(+v[kk])) d[kk] = +v[kk];
      if (Array.isArray(v.options)) d.options = v.options.slice(0, 30).map(String);
      if (v.group) d.group = String(v.group).slice(0, 30);
      if (v.structural) d.structural = true;
      out[k] = d;
    }
    return out;
  }
  function checkCycles(g) {
    const byId = new Map(g.nodes.map(n => [n.id, n]));
    for (const n of g.nodes) {
      let p = n.parent, depth = 0;
      while (p) { if (p === n.id) fail('INVALID_GRAPH', `Ciclo de parentesco em ${n.id}`); p = byId.get(p)?.parent; if (++depth > LIMITS.depth) fail('INVALID_GRAPH', `Hierarquia mais funda que ${LIMITS.depth} níveis`); }
    }
  }
  function nextId(g, type, extra) {
    const base = String(type || 'node').replace(/[^a-z]/gi, '') || 'node';
    const used = new Set(g.nodes.map(n => n.id));
    if (extra) for (const x of extra) used.add(x);
    let i = 1;
    while (used.has(`${base}${i}`)) i++;
    return `${base}${i}`;
  }

  /* ------------------------------------------------------------------ parâmetros (bindings) */

  function resolveBinding(v, params) {
    if (!isBinding(v)) return v;
    let r = params && Object.hasOwn(params, v.$p) ? params[v.$p] : v.default;
    if (Number.isFinite(+v.mul) && Number.isFinite(+r)) r = +r * +v.mul;
    if (Number.isFinite(+v.add) && Number.isFinite(+r)) r = +r + +v.add;
    if (Array.isArray(v.index) && Array.isArray(r)) r = v.index.reduce((acc, i) => (acc == null ? acc : acc[i]), r);
    return r;
  }
  const templateText = (s, params) => String(s).replace(/\{\{\s*([A-Za-z][\w]*)(?:\.(\d+))?(?:\.(\w+))?\s*\}\}/g, (_, k, idx, field) => {
    let v = params ? params[k] : undefined;
    if (idx !== undefined && Array.isArray(v)) v = v[+idx];
    if (field !== undefined && isObj(v)) v = v[field];
    return v === undefined || v === null ? '' : String(v);
  });
  function resolveDeep(v, params, depth = 0) {
    if (depth > 6) return v;
    if (isBinding(v)) return resolveBinding(v, params);
    if (Array.isArray(v)) return v.map(x => resolveDeep(x, params, depth + 1));
    if (isObj(v)) { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = resolveDeep(x, params, depth + 1); return o; }
    return v;
  }
  const bindingCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function hasBindings(node) {
    if (bindingCache && bindingCache.has(node)) return bindingCache.get(node);
    const s = JSON.stringify(node);
    const r = s.includes('"$p"') || s.includes('{{');
    if (bindingCache) bindingCache.set(node, r);
    return r;
  }

  /* ------------------------------------------------------------------ geometria vetorial */

  /** SVG path data → lista de subcaminhos (polilinhas) com { pts, closed }. Arcos, cúbicas e quadráticas achatadas. */
  function parsePathData(d, tol = 0.6) {
    const toks = String(d || '').match(/[MmLlHhVvCcSsQqTtAaZz]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) || [];
    const subs = [];
    let cur = null, x = 0, y = 0, sx = 0, sy = 0, cmd = '', lcx = 0, lcy = 0, lqx = 0, lqy = 0, i = 0, prev = '';
    const num = () => +toks[i++];
    const isNum = () => i < toks.length && !/^[A-Za-z]$/.test(toks[i]);
    const push = (px, py) => { if (!cur) { cur = { pts: [[x, y]], closed: false }; subs.push(cur); } cur.pts.push([px, py]); };
    const cubic = (x1, y1, x2, y2, x3, y3) => {
      const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
      const n = Math.max(4, Math.min(96, Math.ceil(len / (tol * 6))));
      for (let k = 1; k <= n; k++) { const u = k / n, v = 1 - u; push(v * v * v * x + 3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u * x3, v * v * v * y + 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u * y3); }
      lcx = x2; lcy = y2; x = x3; y = y3;
    };
    const quad = (x1, y1, x2, y2) => { cubic(x + (2 / 3) * (x1 - x), y + (2 / 3) * (y1 - y), x2 + (2 / 3) * (x1 - x2), y2 + (2 / 3) * (y1 - y2), x2, y2); lqx = x1; lqy = y1; };
    const arc = (rx, ry, rot, large, sweep, x2, y2) => {
      if (rx === 0 || ry === 0) { push(x2, y2); x = x2; y = y2; return; }
      const phi = (rot * Math.PI) / 180, cp = Math.cos(phi), sp = Math.sin(phi);
      const dx = (x - x2) / 2, dy = (y - y2) / 2, x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
      rx = Math.abs(rx); ry = Math.abs(ry);
      const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
      if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
      const sgn = large === sweep ? -1 : 1;
      const co = sgn * Math.sqrt(Math.max(0, (rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p) / (rx * rx * y1p * y1p + ry * ry * x1p * x1p)));
      const cxp = (co * rx * y1p) / ry, cyp = (-co * ry * x1p) / rx;
      const cx = cp * cxp - sp * cyp + (x + x2) / 2, cy = sp * cxp + cp * cyp + (y + y2) / 2;
      const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
      const th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
      let dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
      if (!sweep && dth > 0) dth -= 2 * Math.PI; else if (sweep && dth < 0) dth += 2 * Math.PI;
      const n = Math.max(4, Math.min(128, Math.ceil((Math.abs(dth) * Math.max(rx, ry)) / (tol * 6))));
      for (let k = 1; k <= n; k++) { const a = th1 + (dth * k) / n; push(cx + rx * Math.cos(a) * cp - ry * Math.sin(a) * sp, cy + rx * Math.cos(a) * sp + ry * Math.sin(a) * cp); }
      x = x2; y = y2;
    };
    let guard = 0;
    while (i < toks.length && guard++ < 200000) {
      if (/^[A-Za-z]$/.test(toks[i])) cmd = toks[i++];
      else if (!cmd) { i++; continue; }
      const rel = cmd === cmd.toLowerCase() && cmd !== 'z' ? 1 : 0, C = cmd.toUpperCase();
      const ox = rel ? x : 0, oy = rel ? y : 0;
      if (C === 'M') { const nx = num() + ox, ny = num() + oy; x = sx = nx; y = sy = ny; cur = { pts: [[x, y]], closed: false }; subs.push(cur); cmd = rel ? 'l' : 'L'; prev = 'M'; continue; }
      if (C === 'Z') { if (cur) { cur.closed = true; x = sx; y = sy; } cur = null; prev = 'Z'; if (!isNum()) continue; }
      if (!isNum()) { i++; continue; }
      if (C === 'L') { const nx = num() + ox, ny = num() + oy; push(nx, ny); x = nx; y = ny; }
      else if (C === 'H') { const nx = num() + ox; push(nx, y); x = nx; }
      else if (C === 'V') { const ny = num() + oy; push(x, ny); y = ny; }
      else if (C === 'C') { const a = num() + ox, b = num() + oy, c = num() + ox, dd = num() + oy, e = num() + ox, f = num() + oy; cubic(a, b, c, dd, e, f); }
      else if (C === 'S') { const rx1 = 'CS'.includes(prev) ? 2 * x - lcx : x, ry1 = 'CS'.includes(prev) ? 2 * y - lcy : y; const c = num() + ox, dd = num() + oy, e = num() + ox, f = num() + oy; cubic(rx1, ry1, c, dd, e, f); }
      else if (C === 'Q') { const a = num() + ox, b = num() + oy, e = num() + ox, f = num() + oy; quad(a, b, e, f); }
      else if (C === 'T') { const a = 'QT'.includes(prev) ? 2 * x - lqx : x, b = 'QT'.includes(prev) ? 2 * y - lqy : y; const e = num() + ox, f = num() + oy; quad(a, b, e, f); }
      else if (C === 'A') { const rx = num(), ry = num(), rot = num(), la = num(), sw = num(), e = num() + ox, f = num() + oy; arc(rx, ry, rot, la ? 1 : 0, sw ? 1 : 0, e, f); }
      prev = C;
    }
    return subs.filter(s => s.pts.length > 1 || s.closed);
  }

  /** Catmull-Rom (centrípeta simplificada) pelos pontos → polilinha suave. */
  function smoothPoints(pts, closed, steps = 12) {
    if (pts.length < 3) return pts.slice();
    const out = [], n = pts.length;
    const P = i => (closed ? pts[(i + n) % n] : pts[clamp(i, 0, n - 1)]);
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
      for (let k = 0; k < steps; k++) {
        const u = k / steps, u2 = u * u, u3 = u2 * u;
        out.push([0, 1].map(j => 0.5 * (2 * p1[j] + (-p0[j] + p2[j]) * u + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * u2 + (-p0[j] + 3 * p1[j] - 3 * p2[j] + p3[j]) * u3)));
      }
    }
    if (!closed) out.push(pts[n - 1].slice());
    return out;
  }

  function roundRectPoints(x, y, w, h, r) {
    r = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
    if (r < 0.01) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    const out = [], seg = Math.max(4, Math.min(24, Math.ceil(r / 3)));
    const corner = (cx, cy, a0) => { for (let k = 0; k <= seg; k++) { const a = a0 + (k / seg) * (Math.PI / 2); out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]); } };
    corner(x + w - r, y + r, -Math.PI / 2); corner(x + w - r, y + h - r, 0); corner(x + r, y + h - r, Math.PI / 2); corner(x + r, y + r, Math.PI);
    return out;
  }
  function ellipsePoints(cx, cy, rx, ry) {
    const n = Math.max(24, Math.min(180, Math.ceil(Math.max(rx, ry) / 2.5)));
    const out = [];
    for (let k = 0; k < n; k++) { const a = -Math.PI / 2 + (k / n) * Math.PI * 2; out.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]); }
    return out;
  }

  /** Geometria local do nó (subcaminhos em coordenadas locais; o pivô já descontado). */
  function shapeGeometry(n, P) {
    const w = fin(P.w, 100), h = fin(P.h, 100), x0 = -fin(P.anchorX, 0.5) * w, y0 = -fin(P.anchorY, 0.5) * h;
    switch (n.type) {
      case 'rect': return [{ pts: roundRectPoints(x0, y0, w, h, fin(P.radius)), closed: true }];
      case 'ellipse': return [{ pts: ellipsePoints(x0 + w / 2, y0 + h / 2, w / 2, h / 2), closed: true }];
      case 'polygon': case 'star': {
        const k = n.type === 'star' ? Math.round(fin(P.sides, 5)) * 2 : Math.round(fin(P.sides, 6));
        const out = [];
        for (let i = 0; i < k; i++) {
          const a = -Math.PI / 2 + (i / k) * Math.PI * 2, rr = n.type === 'star' && i % 2 ? fin(P.innerRatio, 0.45) : 1;
          out.push([x0 + w / 2 + Math.cos(a) * (w / 2) * rr, y0 + h / 2 + Math.sin(a) * (h / 2) * rr]);
        }
        return [{ pts: out, closed: true }];
      }
      case 'line': case 'path': {
        let subs;
        if (P.d) subs = parsePathData(P.d);
        else {
          const pts = (P.points || (n.type === 'line' ? [[0, 0], [w, 0]] : [])).map(p => [fin(p[0]), fin(p[1])]);
          subs = pts.length ? [{ pts: P.smooth ? smoothPoints(pts, Boolean(P.closed)) : pts, closed: Boolean(P.closed) }] : [];
        }
        // pontos do caminho são relativos ao pivô do nó (nada de caixa): w/h servem só a seleção
        return subs;
      }
    }
    return [];
  }

  function polyLength(pts, closed) {
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (closed && pts.length > 2) L += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
    return L;
  }
  /** Trim path: recorta as polilinhas pelo comprimento total (start/end em 0..1, offset desloca circularmente). */
  function trimSubpaths(subs, start, end, offset) {
    start = clamp(start, 0, 1); end = clamp(end, 0, 1);
    if (start <= 0 && end >= 1 && !offset) return { subs, full: true };
    if (end - start <= 1e-5) return { subs: [], full: false };
    const lens = subs.map(s => polyLength(s.pts, s.closed)), total = lens.reduce((a, b) => a + b, 0);
    if (total <= 0) return { subs: [], full: false };
    const off = ((fin(offset) % 1) + 1) % 1;
    let a = (start + off) * total, b = (end + off) * total;
    const ranges = b > total ? [[a, total], [0, b - total]] : a >= total ? [[a - total, b - total]] : [[a, b]];
    const out = [];
    for (const [ra, rb] of ranges) {
      let acc = 0;
      subs.forEach((s, si) => {
        const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
        const L0 = acc, L1 = acc + lens[si]; acc = L1;
        if (rb <= L0 || ra >= L1) return;
        const from = Math.max(ra, L0) - L0, to = Math.min(rb, L1) - L0;
        out.push({ pts: slicePolyline(pts, from, to), closed: false });
      });
    }
    return { subs: out.filter(s => s.pts.length > 1), full: false };
  }
  function slicePolyline(pts, from, to) {
    const out = [];
    let acc = 0;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const s0 = acc, s1 = acc + l; acc = s1;
      if (s1 < from || l === 0) continue;
      if (s0 > to) break;
      const u0 = clamp((from - s0) / l, 0, 1), u1 = clamp((to - s0) / l, 0, 1);
      if (!out.length) out.push([a[0] + (b[0] - a[0]) * u0, a[1] + (b[1] - a[1]) * u0]);
      out.push([a[0] + (b[0] - a[0]) * u1, a[1] + (b[1] - a[1]) * u1]);
      if (s1 >= to) break;
    }
    return out;
  }
  /** Ponto e direção a uma fração do comprimento (trajetórias por forma). */
  function pointAt(subs, k) {
    const all = [];
    for (const s of subs) { const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts; for (const p of pts) all.push(p); }
    if (all.length < 2) return { x: all[0] ? all[0][0] : 0, y: all[0] ? all[0][1] : 0, angle: 0 };
    const L = polyLength(all, false), target = clamp(k, 0, 1) * L;
    let acc = 0;
    for (let i = 1; i < all.length; i++) {
      const a = all[i - 1], b = all[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (acc + l >= target || i === all.length - 1) {
        const u = l > 0 ? clamp((target - acc) / l, 0, 1) : 0;
        return { x: a[0] + (b[0] - a[0]) * u, y: a[1] + (b[1] - a[1]) * u, angle: (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI };
      }
      acc += l;
    }
    return { x: all[all.length - 1][0], y: all[all.length - 1][1], angle: 0 };
  }

  const geomCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function cachedGeometry(n, P) {
    const key = n.type === 'path' || n.type === 'line' ? `${P.d || ''}|${P.points ? JSON.stringify(P.points) : ''}|${P.smooth}|${P.closed}|${P.w}` : `${P.w}|${P.h}|${P.radius}|${P.sides}|${P.innerRatio}|${P.anchorX}|${P.anchorY}`;
    let m = geomCache ? geomCache.get(n) : null;
    if (m && m.key === key) return m.subs;
    const subs = shapeGeometry(n, P);
    if (geomCache) geomCache.set(n, { key, subs });
    return subs;
  }

  /* ------------------------------------------------------------------ texto */

  function fontFor(P) {
    const fam = String(P.font || 'Inter');
    const avail = BUNDLED_FONTS[fam];
    let w = Math.round(fin(P.weight, 700));
    if (avail) w = avail.reduce((best, x) => (Math.abs(x - w) < Math.abs(best - w) ? x : best), avail[0]);
    return `${P.italic ? 'italic ' : ''}${w} ${Math.max(1, fin(P.size, 64))}px "${fam}", "Inter", "Segoe UI", Arial, sans-serif`;
  }
  const textLayoutCache = new Map();
  /** Layout medido do texto: linhas, unidades (char/word) com posição x, largura; caixa w×h. Cache por conteúdo. */
  function layoutText(ctx, P) {
    let text = String(P.text == null ? '' : P.text);
    if (P.case === 'upper') text = text.toLocaleUpperCase('pt-BR'); else if (P.case === 'lower') text = text.toLocaleLowerCase('pt-BR');
    const size = Math.max(1, fin(P.size, 64)), tracking = fin(P.tracking), lh = fin(P.lineHeight, 1.15), maxW = fin(P.maxWidth, 0);
    const font = fontFor(P);
    const balance = P.wrap !== 'greedy';
    const key = `${font}|${tracking}|${lh}|${maxW}|${P.align || 'center'}|${balance}|${text}`;
    const hit = textLayoutCache.get(key);
    if (hit) return hit;
    ctx.save();
    ctx.font = font;
    try { ctx.letterSpacing = tracking ? `${tracking}px` : '0px'; } catch { /* */ }
    const measure = s => (s ? ctx.measureText(s).width : 0);
    const wrapPara = (words, limit) => {
      const res = [];
      let cur = '';
      for (const w of words) {
        const attempt = cur + w;
        if (limit > 0 && cur.trim() && !/^\s+$/.test(w) && measure(attempt.trimEnd()) > limit) { res.push(cur.trimEnd()); cur = w.trimStart(); }
        else cur = attempt;
      }
      res.push(cur.trimEnd());
      return res;
    };
    const lines = [];
    for (const para of text.split(/\r?\n/)) {
      const words = para.split(/(\s+)/).filter(s => s.length);
      let best = wrapPara(words, maxW);
      // quebra equilibrada (padrão): a menor largura que mantém o mesmo número de linhas, sem viúva no fim
      if (balance && maxW > 0 && best.length > 1) {
        let lo = maxW * 0.4, hi = maxW;
        for (let i = 0; i < 12; i++) {
          const mid = (lo + hi) / 2;
          if (wrapPara(words, mid).length <= best.length) hi = mid; else lo = mid;
        }
        const tight = wrapPara(words, hi);
        if (tight.length === best.length) best = tight;
      }
      lines.push(...best);
    }
    const lineH = size * lh;
    const out = { font, size, lineH, lines: [], units: { char: [], word: [], line: [] }, w: 0, h: lines.length * lineH };
    let ci = 0, wi = 0;
    lines.forEach((line, li) => {
      // letterSpacing acrescenta o espaço também depois da última letra: sem descontar, texto centrado fica tracking/2 à esquerda
      const width = Math.max(0, measure(line) - (line.length ? tracking : 0));
      out.w = Math.max(out.w, width);
      const L = { text: line, width, y: li * lineH, index: li };
      out.lines.push(L);
      out.units.line.push({ text: line, line: li, x0: 0, w: width, index: li });
      // posição de cada caractere pela largura do prefixo (mantém o kerning entre letras)
      const chars = Array.from(line);
      let prefix = '';
      for (const ch of chars) {
        const x0 = measure(prefix);
        prefix += ch;
        const x1 = measure(prefix);
        if (ch.trim()) out.units.char.push({ text: ch, line: li, x0, w: Math.max(0, x1 - x0 - tracking), index: ci++ });
      }
      const re = /\S+/g; let m;
      while ((m = re.exec(line))) {
        const x0 = measure(line.slice(0, m.index));
        out.units.word.push({ text: m[0], line: li, x0, w: measure(m[0]) - tracking, index: wi++ });
      }
    });
    ctx.restore();
    if (textLayoutCache.size > 400) textLayoutCache.clear();
    textLayoutCache.set(key, out);
    return out;
  }

  /** Estado de uma unidade do texto (char/word/line) pelos animadores: deslocamentos, escala, opacidade, cor. */
  function unitState(animators, unit, unitIndex, unitCount, t, params) {
    const s = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, blur: 0, color: null, colorK: 0, glow: 0, tracking: 0 };
    for (const a0 of animators || []) {
      const a = hasBindings(a0) ? resolveDeep(a0, params) : a0;
      if (a.unit !== unit) continue;
      if (a.range && (unitIndex < a.range[0] || unitIndex > a.range[1])) continue;
      const rank = orderRank(a.order, unitIndex, unitCount, a.seed);
      const st = a.times && a.times.length ? fin(a.times[Math.min(unitIndex, a.times.length - 1)]) : fin(a.at) + rank * fin(a.stagger);
      const raw = clamp((t - st) / Math.max(1e-4, fin(a.duration, 0.5)), 0, 1);
      if (a.mode === 'in') { const k = 1 - ease(a.ease, raw); applyState(s, a.from || {}, k); if (a.color && raw < 1) mixUnitColor(s, a.color, k, a.glow); }
      else if (a.mode === 'out') { const k = ease(a.ease, raw); applyState(s, a.to || a.from || { opacity: 0 }, k); }
      else if (a.mode === 'pulse') { const k = Math.sin(Math.PI * ease(a.ease, raw)); applyState(s, a.to || { scale: 1.12 }, k); if (a.color) mixUnitColor(s, a.color, k, a.glow); }
      else if (a.mode === 'highlight') { const k = ease(a.ease, raw); applyState(s, a.to || {}, k); if (a.color) mixUnitColor(s, a.color, k, a.glow); }
    }
    return s;
  }
  function mixUnitColor(s, color, k, glow) { if (k > s.colorK) { s.color = color; s.colorK = k; } if (glow) s.glow = Math.max(s.glow, glow * k); }
  function applyState(s, delta, k) {
    if (!k) return;
    for (const [p, v] of Object.entries(delta)) {
      if (p === 'opacity' || p === 'scale') s[p] *= 1 + (v - 1) * k;
      else if (p === 'color') { if (k > s.colorK) { s.color = v; s.colorK = k; } }
      else if (p in s) s[p] += v * k;
    }
  }
  function orderRank(order, i, n, seed) {
    switch (order) {
      case 'reverse': return n - 1 - i;
      case 'center': return Math.abs(i - (n - 1) / 2);
      case 'edges': return (n - 1) / 2 - Math.abs(i - (n - 1) / 2);
      case 'random': {
        const keys = Array.from({ length: n }, (_, k) => [hash01(k, fin(seed, 1)), k]).sort((a, b) => a[0] - b[0]);
        return keys.findIndex(x => x[1] === i);
      }
    }
    return i;
  }

  /* ------------------------------------------------------------------ avaliação de nós */

  function nodeProp(n, P, name, t) {
    const list = n.keyframes && n.keyframes[name];
    const base = getPath(P, name);
    return list && list.length ? interp(list, t, base) : base;
  }
  function getPath(o, path) {
    if (!path.includes('.')) return o[path];
    const [a, b] = path.split('.');
    if (a === 'fx') return undefined;
    return o[a] ? o[a][b] : undefined;
  }
  function setPath(o, path, v) {
    if (!path.includes('.')) { o[path] = v; return; }
    const [a, b] = path.split('.');
    o[a] = { ...(o[a] || {}), [b]: v };
  }

  const DEFAULTS = { x: 0, y: 0, z: 0, rotation: 0, rotationX: 0, rotationY: 0, scale: 1, scaleX: 1, scaleY: 1, skewX: 0, opacity: 1, trimStart: 0, trimEnd: 1, trimOffset: 0, blur: 0 };
  const BOX_DEFAULT = { rect: [200, 120], ellipse: [160, 160], polygon: [160, 160], star: [160, 160], image: [640, 360], video: [640, 360], group: [0, 0], null: [0, 0], line: [200, 0], path: [0, 0], particles: [0, 0], rays: [0, 0], text: [0, 0] };

  /**
   * Propriedades efetivas do nó em t (local do nó): base → bindings → keyframes → comportamentos.
   * ctx: { graph, nodeWorld(id), time (tempo do clipe), measure } — measure mede texto para layouts.
   */
  function evalProps(n, t, ctx) {
    const params = ctx.graph.params || {};
    const P = hasBindings(n) ? resolveDeep(n, params) : { ...n };
    if (typeof P.text === 'string' && P.text.includes('{{')) P.text = templateText(P.text, params);
    for (const k of Object.keys(DEFAULTS)) if (P[k] === undefined) P[k] = DEFAULTS[k];
    if (P.w === undefined && BOX_DEFAULT[n.type]) P.w = BOX_DEFAULT[n.type][0];
    if (P.h === undefined && BOX_DEFAULT[n.type]) P.h = BOX_DEFAULT[n.type][1];
    if (P.anchorX === undefined) P.anchorX = n.type === 'path' || n.type === 'line' ? 0 : 0.5;
    if (P.anchorY === undefined) P.anchorY = n.type === 'path' || n.type === 'line' ? 0 : 0.5;
    if (n.keyframes) for (const [name, list] of Object.entries(n.keyframes)) {
      if (!list || !list.length || name.startsWith('fx.')) continue;
      setPath(P, name, interp(list, t, getPath(P, name)));
    }
    if (n.keyframes && P.effects) P.effects = P.effects.map((fx, i) => {
      let c = null;
      for (const [name, list] of Object.entries(n.keyframes)) {
        const m = /^fx\.(\d+)\.(\w+)$/.exec(name);
        if (!m || +m[1] !== i || !list.length) continue;
        c = c || { ...fx, params: { ...(fx.params || {}) } };
        if (m[2] === 'amount') c.amount = interp(list, t, fx.amount); else c.params[m[2]] = interp(list, t, fx.params?.[m[2]]);
      }
      return c || fx;
    });
    P.extraBlur = 0;
    for (const a0 of n.anim || []) behavior(P, hasBindings(a0) ? resolveDeep(a0, params) : a0, t, ctx, n);
    return P;
  }

  /** Comportamentos combináveis: cada um soma/multiplica sobre o valor já animado. */
  function behavior(P, a, t, ctx, n) {
    const at = fin(a.at), dur = Math.max(1e-4, fin(a.duration, 0.6));
    const raw = clamp((t - at) / dur, 0, 1);
    switch (a.type) {
      case 'enter': { if (t >= at + dur) return; applyDelta(P, a.from || { opacity: 0 }, 1 - ease(a.ease || 'cubic-out', raw)); return; }
      case 'exit': { if (t <= at) return; applyDelta(P, a.to || a.from || { opacity: 0 }, ease(a.ease || 'cubic-in', raw)); return; }
      case 'pulse': { if (t <= at || t >= at + dur) return; applyDelta(P, a.to || { scale: 1.08 }, Math.sin(Math.PI * ease(a.ease || 'sine-in-out', raw))); return; }
      case 'draw': { const k = ease(a.ease || 'cubic-in-out', raw); P.trimEnd = clamp(fin(a.from, 0) + (fin(a.to, 1) - fin(a.from, 0)) * k, 0, 1) * fin(P.trimEnd, 1); return; }
      case 'spin': { if (t < at && !a.loop) return; const props = a.props || { rotation: 360 }; const per = Math.max(0.05, fin(a.period, 4)); for (const [p, v] of Object.entries(props)) P[p] = fin(P[p]) + v * ((t - at) / per); return; }
      case 'oscillate': { const props = a.props || { y: 10 }; const per = Math.max(0.05, fin(a.period, 2)), ph = fin(a.phase); for (const [p, v] of Object.entries(props)) { const s = Math.sin(((t - at) / per + ph) * Math.PI * 2); if (p === 'scale' || p === 'opacity') P[p] = fin(P[p], 1) * (1 + v * s); else P[p] = fin(P[p]) + v * s; } return; }
      case 'wiggle': { const amt = a.amount || { x: 6, y: 6 }; const fr = fin(a.frequency, 0.8), seed = fin(a.seed, 3); let ch = 0; for (const [p, v] of Object.entries(amt)) { const s = smoothNoise(t * fr, seed, ch++); if (p === 'scale' || p === 'opacity') P[p] = fin(P[p], 1) * (1 + v * s); else P[p] = fin(P[p]) + v * s; } return; }
      case 'orbit': {
        const per = Math.max(0.05, fin(a.period, 6)), r = fin(a.radius, 200), ang = ((t - at) / per + fin(a.phase)) * Math.PI * 2;
        const c = a.center || [fin(P.x), fin(P.y), fin(P.z)];
        if (a.axis === 'y') { P.x = c[0] + Math.cos(ang) * r; P.z = fin(c[2]) + Math.sin(ang) * r; P.y = c[1]; }
        else if (a.axis === 'x') { P.y = c[1] + Math.cos(ang) * r; P.z = fin(c[2]) + Math.sin(ang) * r; P.x = c[0]; }
        else { P.x = c[0] + Math.cos(ang) * r; P.y = c[1] + Math.sin(ang) * r; }
        if (a.orient) P.rotation = fin(P.rotation) + (ang * 180) / Math.PI + 90;
        return;
      }
      case 'path': {
        const subs = a.d ? pathCache(a.d) : a.points ? [{ pts: a.points.map(p => [p[0], p[1]]), closed: false }] : null;
        let ref = null;
        if (!subs && a.target && ctx.pathOf) ref = ctx.pathOf(a.target);
        const geo = subs || ref;
        if (!geo || !geo.length) return;
        if (t < at && !a.loop) { const p0 = pointAt(geo, fin(a.from, 0)); P.x = p0.x; P.y = p0.y; return; }
        const k = fin(a.from, 0) + (fin(a.to, 1) - fin(a.from, 0)) * ease(a.ease || 'cubic-in-out', a.loop ? ((t - at) / dur) % 1 : raw);
        const p = pointAt(geo, k);
        P.x = p.x + (a.offset ? a.offset[0] : 0); P.y = p.y + (a.offset ? a.offset[1] : 0);
        if (a.orient) P.rotation = fin(P.rotation) + p.angle;
        return;
      }
      case 'follow': {
        if (!a.target || !ctx.nodeWorld) return;
        const w = ctx.nodeWorld(a.target, Math.max(0, ctx.time - fin(a.lag)));
        if (!w) return;
        const o = a.offset || [0, 0, 0];
        // posição do alvo convertida para o espaço do pai deste nó
        const loc = ctx.toParent ? ctx.toParent(n, w) : w;
        P.x = loc[0] + o[0]; P.y = loc[1] + o[1]; if (o[2] || loc[2]) P.z = loc[2] + fin(o[2]);
        return;
      }
      case 'track': {
        // pontos amostrados de um rastreamento (media_semantics/motion_track): [[t, x, y], ...] em px do projeto
        const pts = a.points;
        if (!pts || !pts.length) return;
        let i = 0;
        while (i < pts.length - 1 && pts[i + 1][0] <= t) i++;
        const A = pts[i], B = pts[Math.min(pts.length - 1, i + 1)];
        const u = B[0] > A[0] ? clamp((t - A[0]) / (B[0] - A[0]), 0, 1) : 0;
        const o = a.offset || [0, 0];
        P.x = A[1] + (B[1] - A[1]) * u + o[0]; P.y = A[2] + (B[2] - A[2]) * u + o[1];
        return;
      }
      case 'counter': {
        const k = ease(a.ease || 'expo-out', raw), v = fin(a.from) + (fin(a.to, 100) - fin(a.from)) * k;
        const dec = Math.round(clamp(fin(a.decimals), 0, 6));
        let s;
        try { s = v.toLocaleString(a.locale || 'pt-BR', { minimumFractionDigits: dec, maximumFractionDigits: dec }); } catch { s = v.toFixed(dec); }
        P.text = `${a.prefix || ''}${s}${a.suffix || ''}`;
        P.value = v;
        return;
      }
      case 'typewriter': {
        const cps = Math.max(1, fin(a.cps, 24));
        const full = Array.from(String(P.text || ''));
        const nShow = t < at ? 0 : Math.min(full.length, Math.floor((t - at) * cps));
        P.text = full.slice(0, nShow).join('');
        P.caret = nShow < full.length && Math.floor(t * 2) % 2 === 0;
        return;
      }
    }
  }
  const pathGeoCache = new Map();
  function pathCache(d) { let g = pathGeoCache.get(d); if (!g) { g = parsePathData(d); if (pathGeoCache.size > 200) pathGeoCache.clear(); pathGeoCache.set(d, g); } return g; }
  function applyDelta(P, delta, k) {
    if (!k) return;
    for (const [p, v] of Object.entries(delta)) {
      if (p === 'opacity' || p === 'scale' || p === 'scaleX' || p === 'scaleY') P[p] = fin(P[p], 1) * (1 + (v - 1) * k);
      else if (p === 'blur') P.extraBlur += v * k;
      else if (p === 'trimEnd' || p === 'trimStart') P[p] = fin(P[p], p === 'trimEnd' ? 1 : 0) + (v - fin(P[p], p === 'trimEnd' ? 1 : 0)) * k;
      else if (COLOR_PROPS.includes(p)) { if (typeof P[p] === 'string') P[p] = lerpColor(P[p], v, k); }
      else P[p] = fin(P[p]) + v * k;
    }
  }

  /* ------------------------------------------------------------------ cena avaliada */

  function childrenMap(graph) {
    const m = new Map();
    for (const n of graph.nodes || []) { const p = n.parent || ''; if (!m.has(p)) m.set(p, []); m.get(p).push(n); }
    return m;
  }

  /**
   * Avalia o grafo inteiro em t: lista de nós avaliados { node, P, world (3×4), alpha, depth, children } em ordem
   * da árvore. opts.measure(P) → { w, h } (texto); W/H do projeto.
   */
  const DEFAULTS_REST = { x: 0, y: 0, scale: 1, scaleX: 1, scaleY: 1 };
  function evaluate(graph, t, W, H, opts = {}) {
    const kids = childrenMap(graph);
    const byId = new Map((graph.nodes || []).map(n => [n.id, n]));
    const out = [], evalById = new Map();
    const worldCache = new Map();
    // posição no mundo de um nó num instante arbitrário (follow com atraso, alvo da câmera): avaliação da cadeia
    const worldAt = (id, time) => {
      const key = `${id}@${r4(time)}`;
      if (worldCache.has(key)) return worldCache.get(key);
      worldCache.set(key, null);
      const chain = [];
      for (let n = byId.get(id); n; n = n.parent ? byId.get(n.parent) : null) chain.unshift(n);
      if (!chain.length) return null;
      let M = IDENT, tt = time;
      for (const n of chain) { tt -= fin(n.timeOffset); const P = evalProps(n, tt, { graph, time }); M = mul(M, localMatrix(P)); }
      const w = [M[3], M[7], M[11]];
      worldCache.set(key, w);
      return w;
    };
    const pathOf = id => { const n = byId.get(id); if (!n || !SHAPE_TYPES.includes(n.type)) return null; const e = evalById.get(id); const P = e ? e.P : evalProps(n, t, { graph, time: t }); const subs = cachedGeometry(n, P); const M = e ? e.world : IDENT; return subs.map(s => ({ pts: s.pts.map(p => { const q = apply(M, p[0], p[1], 0); return [q[0], q[1]]; }), closed: s.closed })); };
    const visit = (parentId, M, alpha, tt, depthPass, level) => {
      const list = kids.get(parentId) || [];
      let layout = null;
      const parentEval = parentId ? evalById.get(parentId) : null;
      if (parentEval && parentEval.P.layout && parentEval.P.layout.type) layout = { ...parentEval.P.layout, cursor: 0, row: 0, col: 0, items: [] };
      const props = (n, lt) => {
        const toParent = (node, w) => { const inv = invert(M); return inv ? apply(inv, w[0], w[1], w[2]) : w; };
        const P = evalProps(n, lt, { graph, time: tt, nodeWorld: worldAt, pathOf, toParent });
        if (n.type === 'text' && opts.measure) { const L = opts.measure(P); P.w = L.w; P.h = L.h; P.__layout = L; }
        if (n.type === 'image' || n.type === 'video') { if (!(P.w > 0)) P.w = 640; if (!(P.h > 0)) P.h = 360; }
        // grupo dentro de layout sem w/h: mede o conteúdo dos filhos (caixa local) para empilhar pelo tamanho real
        if (layout && (n.type === 'group' || n.type === 'null') && !(fin(P.w) > 0 && fin(P.h) > 0)) {
          const b = groupBounds(n.id, lt, 0);
          if (b) { P.w = b.x1 - b.x0; P.h = b.y1 - b.y0; P.__ox = (b.x0 + b.x1) / 2; P.__oy = (b.y0 + b.y1) / 2; }
        }
        return P;
      };
      // caixa local (sem rotação) dos filhos de um grupo, recursiva até 3 níveis; texto medido, formas por w/h
      const groupBounds = (id, lt, depth) => {
        if (depth > 3) return null;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const c of kids.get(id) || []) {
          if (c.visible === false) continue;
          const clt = lt - fin(c.timeOffset);
          // posição/escala de REPOUSO (valores base do nó): entradas animadas não fazem o layout tremer
          const P = evalProps(c, clt, { graph, time: tt });
          for (const k of ['x', 'y', 'scale', 'scaleX', 'scaleY']) P[k] = typeof c[k] === 'number' ? c[k] : DEFAULTS_REST[k];
          if (c.type === 'text' && opts.measure) { const L = opts.measure(P); P.w = L.w; P.h = L.h; }
          let w = fin(P.w), h = fin(P.h), ox = 0, oy = 0;
          if ((c.type === 'group' || c.type === 'null') && !(w > 0 && h > 0)) { const b = groupBounds(c.id, clt, depth + 1); if (!b) continue; w = b.x1 - b.x0; h = b.y1 - b.y0; ox = (b.x0 + b.x1) / 2; oy = (b.y0 + b.y1) / 2; }
          if (!(w > 0) && !(h > 0)) continue;
          const s = Math.abs(fin(P.scale, 1)), sx = s * Math.abs(fin(P.scaleX, 1)), sy = s * Math.abs(fin(P.scaleY, 1));
          const cx = fin(P.x) + (ox + w * (0.5 - fin(P.anchorX, 0.5))) * sx, cy = fin(P.y) + (oy + h * (0.5 - fin(P.anchorY, 0.5))) * sy;
          x0 = Math.min(x0, cx - w * sx / 2); x1 = Math.max(x1, cx + w * sx / 2); y0 = Math.min(y0, cy - h * sy / 2); y1 = Math.max(y1, cy + h * sy / 2);
        }
        return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null;
      };
      const live = [];
      for (const n of list) {
        if (n.visible === false) continue;
        const lt = tt - fin(n.timeOffset);
        const startOk = n.start === undefined || lt >= fin(n.start) - 1e-9;
        const endOk = n.end === undefined || lt < fin(n.end);
        if (!startOk || !endOk) continue;
        live.push({ n, lt, P: layout ? props(n, lt) : null });
      }
      // layout: todos os irmãos medidos antes (justify centraliza a pilha inteira, não o primeiro item)
      if (layout) { for (const it of live) placeInLayout(layout, it.P, live.length); justifyLayout(layout, live.map(it => it.P)); }
      for (const { n, lt, P: P0 } of live) {
        const P = P0 || props(n, lt);
        const local = localMatrix(P);
        const world = mul(M, local);
        const a = alpha * clamp(fin(P.opacity, 1), 0, 1);
        const pass = n.depth !== undefined || (n.keyframes && n.keyframes.depth) ? (fin(P.depth) < 0 ? 'behind' : 'front') : depthPass;
        const e = { node: n, P, world, alpha: a, localT: lt, pass, level, parent: parentId || null };
        out.push(e); evalById.set(n.id, e);
        if (n.type === 'group' || n.type === 'null') visit(n.id, world, a, lt, pass, level + 1);
      }
    };
    visit('', IDENT, 1, t, 'front', 0);
    const camera = evalCamera(graph, t, W, H, id => worldAt(id, t));
    return { items: out, byId: evalById, camera, kids, t, W, H };
  }

  /** Layout automático de grupo: linha, coluna ou grade, com espaçamento. Desloca o x/y base dos filhos. */
  /** justify center|end: desloca a pilha inteira para que o centro (ou o fim) caia na origem do grupo. */
  function justifyLayout(L, list) {
    const j = L.justify;
    if ((j !== 'center' && j !== 'end') || !list.length) return;
    const gap = fin(L.gap, 24), k = j === 'center' ? 0.5 : 1;
    if (L.type === 'row' || L.type === 'column') {
      const span = Math.max(0, L.cursor - gap), axis = L.type === 'row' ? 'x' : 'y';
      for (const P of list) P[axis] = fin(P[axis]) - span * k;
    } else if (L.type === 'grid') {
      const cols = Math.max(1, Math.round(fin(L.columns, Math.ceil(Math.sqrt(list.length))))), rows = Math.ceil(list.length / cols);
      const cw = fin(L.cellW, fin(list[0].w)), ch = fin(L.cellH, fin(list[0].h));
      const sw = Math.min(cols, list.length) * (cw + gap) - gap, sh = rows * (ch + gap) - gap;
      for (const P of list) { P.x = fin(P.x) - sw * k; P.y = fin(P.y) - sh * k; }
    }
  }
  function placeInLayout(L, P, count) {
    const gap = fin(L.gap, 24), w = fin(P.w), h = fin(P.h);
    // grupos medidos: o conteúdo pode não estar centrado na origem do grupo (__ox/__oy)
    const ox = fin(P.__ox), oy = fin(P.__oy);
    if (L.type === 'row') { P.x = fin(P.x) + L.cursor + w * fin(P.anchorX, 0.5) - ox; L.cursor += w + gap; }
    else if (L.type === 'column') { P.y = fin(P.y) + L.cursor + h * fin(P.anchorY, 0.5) - oy; L.cursor += h + gap; }
    else if (L.type === 'grid') {
      const cols = Math.max(1, Math.round(fin(L.columns, Math.ceil(Math.sqrt(count))))), cw = fin(L.cellW, w), ch = fin(L.cellH, h);
      const i = L.cursor++;
      P.x = fin(P.x) + (i % cols) * (cw + gap) + cw * fin(P.anchorX, 0.5) - ox;
      P.y = fin(P.y) + Math.floor(i / cols) * (ch + gap) + ch * fin(P.anchorY, 0.5) - oy;
    }
  }

  function invert(M) {
    const a = M[0], b = M[1], c = M[2], d = M[4], e = M[5], f = M[6], g = M[8], h = M[9], i = M[10];
    const A = e * i - f * h, B = -(d * i - f * g), Cc = d * h - e * g;
    const det = a * A + b * B + c * Cc;
    if (Math.abs(det) < 1e-12) return null;
    const inv = [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, 0, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, 0, Cc / det, -(a * h - b * g) / det, (a * e - b * d) / det, 0];
    const tx = M[3], ty = M[7], tz = M[11];
    inv[3] = -(inv[0] * tx + inv[1] * ty + inv[2] * tz); inv[7] = -(inv[4] * tx + inv[5] * ty + inv[6] * tz); inv[11] = -(inv[8] * tx + inv[9] * ty + inv[10] * tz);
    return inv;
  }

  /** Caixa local de conteúdo do nó (x0, y0, w, h) no seu próprio espaço. */
  function contentBox(n, P) {
    if (n.type === 'path' || n.type === 'line') {
      const subs = cachedGeometry(n, P);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of subs) for (const p of s.pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
      const pad = fin(P.strokeWidth) / 2 + (P.arrow ? fin(P.arrowSize, 14) : 0);
      return Number.isFinite(x0) ? { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 } : { x: 0, y: 0, w: 0, h: 0 };
    }
    if (n.type === 'particles') { const e = P.emitter || {}; const w = fin(e.w, 600), h = fin(e.h, 400); return { x: -w / 2, y: -h / 2, w, h }; }
    if (n.type === 'rays') { const L = fin(P.rays?.length, 900); return { x: -L, y: -L, w: L * 2, h: L * 2 }; }
    const w = fin(P.w), h = fin(P.h);
    return { x: -fin(P.anchorX, 0.5) * w, y: -fin(P.anchorY, 0.5) * h, w, h };
  }

  /** Cantos projetados (espaço do projeto) de uma caixa local, com a câmera. */
  function projectBox(e, box, cam) {
    const pts = [[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]];
    return pts.map(([x, y]) => { const p = apply(e.world, x, y, 0); if (cam.identity && Math.abs(p[2]) < 1e-9) return { x: p[0], y: p[1], z: cam.zoom, k: 1 }; return cam.project(p); });
  }

  /** Caixas no mundo (para seleção no preview, inspeção MCP e legibilidade). */
  function worldBoxes(graph, t, W, H, opts = {}) {
    const ev = evaluate(graph, t, W, H, opts);
    const out = [];
    for (const e of ev.items) {
      const box = e.node.type === 'group' ? groupBox(ev, e) : contentBox(e.node, e.P);
      if (!box) continue;
      const c = projectBox(e, box, ev.camera);
      const xs = c.map(p => p.x), ys = c.map(p => p.y);
      out.push({
        id: e.node.id, type: e.node.type, name: e.node.name, parent: e.parent, level: e.level,
        corners: c.map(p => [r4(p.x), r4(p.y)]),
        bbox: { x: r4(Math.min(...xs)), y: r4(Math.min(...ys)), w: r4(Math.max(...xs) - Math.min(...xs)), h: r4(Math.max(...ys) - Math.min(...ys)) },
        alpha: r4(e.alpha), depth: r4(c.reduce((a, p) => a + p.z, 0) / 4), pass: e.pass,
        pivot: (() => { const p = apply(e.world, 0, 0, 0); const q = ev.camera.identity && Math.abs(p[2]) < 1e-9 ? { x: p[0], y: p[1] } : ev.camera.project(p); return [r4(q.x), r4(q.y)]; })(),
        screenSize: e.node.type === 'text' ? r4(fin(e.P.size, 64) * Math.hypot(e.world[1], e.world[5]) * (c[0].k || 1)) : undefined,
        text: e.node.type === 'text' ? String(e.P.text || '').slice(0, 120) : undefined
      });
    }
    return { boxes: out, camera: { x: r4(ev.camera.x), y: r4(ev.camera.y), z: r4(ev.camera.z), zoom: r4(ev.camera.zoom) } };
  }
  function groupBox(ev, e) {
    if (fin(e.P.w) > 0 && fin(e.P.h) > 0) return contentBox(e.node, e.P);
    // sem caixa declarada: união das caixas dos filhos, no espaço do grupo
    const inv = invert(e.world);
    if (!inv) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const walk = id => {
      for (const c of ev.items) {
        if (c.parent !== id) continue;
        const b = c.node.type === 'group' ? null : contentBox(c.node, c.P);
        if (b) for (const [x, y] of [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]]) {
          const w = apply(c.world, x, y, 0), l = apply(inv, w[0], w[1], w[2]);
          x0 = Math.min(x0, l[0]); y0 = Math.min(y0, l[1]); x1 = Math.max(x1, l[0]); y1 = Math.max(y1, l[1]);
        }
        if (c.node.type === 'group' || c.node.type === 'null') walk(c.node.id);
      }
    };
    walk(e.node.id);
    return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  /** Nó mais à frente sob o ponto (x, y) do projeto (seleção direta no preview). */
  function hitTest(graph, t, W, H, x, y, opts = {}) {
    const { boxes } = worldBoxes(graph, t, W, H, opts);
    const inside = (c) => { let s = 0; for (let i = 0; i < 4; i++) { const a = c[i], b = c[(i + 1) % 4]; const cr = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]); if (cr !== 0) { if (s === 0) s = Math.sign(cr); else if (Math.sign(cr) !== s) return false; } } return true; };
    let hits = boxes.filter(b => b.type !== 'group' && b.type !== 'null' && b.alpha > 0.02 && inside(b.corners));
    // campos de partículas e raios cobrem a tela inteira: só são escolhidos se nada mais estiver sob o ponto
    if (hits.some(b => b.type !== 'particles' && b.type !== 'rays')) hits = hits.filter(b => b.type !== 'particles' && b.type !== 'rays');
    if (!hits.length) return null;
    const byId = new Map(graph.nodes.map(n => [n.id, n]));
    // o mais perto da câmera; empate de profundidade → o último pintado (à frente na ordem da árvore)
    let best = hits[0];
    for (const h of hits) if (h.depth < best.depth - 0.5 || (Math.abs(h.depth - best.depth) <= 0.5 && boxes.indexOf(h) > boxes.indexOf(best))) best = h;
    const n = byId.get(best.id);
    // sobe até o grupo raiz não bloqueado mais alto se opts.group (clique simples seleciona o grupo)
    if (opts.group && n) { let g = n; while (g.parent && byId.get(g.parent) && byId.get(g.parent).type === 'group') g = byId.get(g.parent); return g.id; }
    return n ? n.id : null;
  }

  /* ------------------------------------------------------------------ mídia dos nós */

  const mediaClipCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  /** Pseudo-clipe estável de um nó de imagem/vídeo (decodificação no export e elemento <video> no preview). */
  function mediaClip(clip, node) {
    let m = mediaClipCache ? mediaClipCache.get(node) : null;
    if (m && m.__owner === clip.id && m.start === clip.start + fin(node.start) + fin(node.timeOffset)) return m;
    m = {
      id: `${clip.id}::${node.id}`, trackId: clip.trackId, type: node.type === 'image' ? 'image' : 'video', mediaName: node.mediaName,
      inPoint: fin(node.inPoint), speed: fin(node.speed, 1), start: clip.start + fin(node.start) + fin(node.timeOffset), duration: Math.max(0.01, clip.duration - fin(node.start) - fin(node.timeOffset)),
      audio: { muted: true, volume: 0, loop: Boolean(node.loop) }, transform: {}, sceneMedia: true, __owner: clip.id
    };
    if (mediaClipCache) mediaClipCache.set(node, m);
    return m;
  }
  /** Camadas de decodificação de mídia dos nós ativos de um clipe motion em t (formato de collectDecodeLayers). */
  function decodeLayers(clip, t) {
    const out = [];
    const g = clip.graph;
    if (!g || !Array.isArray(g.nodes)) return out;
    const lt = t - clip.start;
    const byId = new Map(g.nodes.map(n => [n.id, n]));
    for (const n of g.nodes) {
      if ((n.type !== 'video' && n.type !== 'image') || !n.mediaName || n.visible === false) continue;
      let off = 0, hidden = false;
      for (let p = n; p; p = p.parent ? byId.get(p.parent) : null) { off += fin(p.timeOffset); if (p.visible === false) hidden = true; }
      if (hidden) continue;
      const nt = lt - off;
      if ((n.start !== undefined && nt < fin(n.start) - 0.05) || (n.end !== undefined && nt >= fin(n.end))) continue;
      const mc = mediaClip(clip, n);
      out.push({ clip: mc, track: null, localT: Math.max(0, t - mc.start), tail: false, transition: null, sceneMedia: true });
    }
    return out;
  }
  const sourceTimeOf = (mc, localT) => {
    let s = Math.max(0, localT) * fin(mc.speed, 1);
    if (mc.audio && mc.audio.loop && mc.mediaDuration > mc.inPoint) s %= mc.mediaDuration - mc.inPoint;
    return Math.max(0, fin(mc.inPoint) + s);
  };
  function mediaNames(graph) { return [...new Set((graph?.nodes || []).filter(n => (n.type === 'image' || n.type === 'video') && n.mediaName).map(n => n.mediaName))]; }

  /* ------------------------------------------------------------------ operações de edição */

  /**
   * Aplica operações ao grafo (in place). Mesmo código no editor (otimista) e no servidor (canônico): ids
   * gerados são determinísticos a partir do estado. Retorna mensagens legíveis e os ids criados.
   */
  function applyOps(graph, ops, env = {}) {
    if (!isObj(graph) || !Array.isArray(graph.nodes)) fail('INVALID_GRAPH', 'Grafo inválido');
    const list = Array.isArray(ops) ? ops : [ops];
    if (list.length > 200) fail('TOO_MANY_OPS', 'Máximo de 200 operações por lote');
    const messages = [], created = [];
    const byId = () => new Map(graph.nodes.map(n => [n.id, n]));
    const need = (id) => { const n = byId().get(id); if (!n) fail('NODE_NOT_FOUND', `Nó não encontrado: ${id}`); return n; };
    const subtree = id => { const ids = [id]; for (let i = 0; i < ids.length; i++) for (const n of graph.nodes) if (n.parent === ids[i]) ids.push(n.id); return ids; };
    const idsOf = op => (Array.isArray(op.ids) ? op.ids : op.id !== undefined ? [op.id] : []).map(String);
    const insertAt = (node, index) => {
      const siblings = graph.nodes.filter(n => (n.parent || null) === (node.parent || null));
      if (index === undefined || index === null || index >= siblings.length) { graph.nodes.push(node); return; }
      const ref = siblings[Math.max(0, index)];
      graph.nodes.splice(graph.nodes.indexOf(ref), 0, node);
    };
    const addNodes = (rawList, parent, index, prefix) => {
      const flat = flattenInput(rawList, parent || null, []);
      const tmpMap = new Map();
      const newIds = [];
      for (const raw of flat) {
        const r = { ...raw };
        if (r.id && String(r.id).startsWith('__tmp')) { const real = nextId(graph, r.type); tmpMap.set(r.id, real); r.id = real; }
        else if (r.id && prefix) r.id = `${prefix}${r.id}`.slice(0, 48);
        if (r.parent && tmpMap.has(r.parent)) r.parent = tmpMap.get(r.parent);
        else if (r.parent && prefix && flat.some(f => f.id === raw.parent)) r.parent = `${prefix}${raw.parent}`.slice(0, 48);
        if (r.parent === undefined && parent) r.parent = parent;
        const n = normNode(r);
        if (!n.id) n.id = nextId(graph, n.type);
        if (byId().has(n.id)) fail('DUPLICATE_ID', `Já existe um nó com id ${n.id}`);
        if (n.parent && !byId().has(n.parent)) fail('NODE_NOT_FOUND', `Pai não encontrado: ${n.parent}`);
        insertAt(n, n.parent === (parent || null) && newIds.length === 0 ? index : undefined);
        newIds.push(n.id);
        if (graph.nodes.length > LIMITS.nodes) fail('GRAPH_TOO_LARGE', `Máximo de ${LIMITS.nodes} nós por cena`);
      }
      checkCycles(graph);
      created.push(...newIds);
      return newIds;
    };
    for (const op of list) {
      if (!isObj(op)) fail('INVALID_OP', 'Operação inválida');
      const kind = op.op || op.type;
      switch (kind) {
        case 'add': {
          const nodes = op.nodes || (op.node ? [op.node] : []);
          if (!nodes.length) fail('INVALID_OP', 'add exige node ou nodes');
          const ids = addNodes(nodes, op.parent, op.index, op.prefix);
          messages.push(`+ ${ids.join(', ')}`);
          break;
        }
        case 'update': case 'set': {
          const ids = idsOf(op);
          if (!ids.length) fail('INVALID_OP', 'update exige id ou ids');
          for (const id of ids) {
            const n = need(id);
            const patch = { ...(op.set || op.props || {}) };
            delete patch.id; delete patch.type;
            const next = normNode(patch, n);
            for (const k of op.unset || []) delete next[k];
            if (patch.parent !== undefined && patch.parent && !byId().has(patch.parent)) fail('NODE_NOT_FOUND', `Pai não encontrado: ${patch.parent}`);
            graph.nodes[graph.nodes.indexOf(n)] = next;
          }
          checkCycles(graph);
          messages.push(`~ ${ids.join(', ')}`);
          break;
        }
        case 'remove': case 'delete': {
          const ids = idsOf(op);
          const kill = new Set(ids.flatMap(id => { need(id); return subtree(id); }));
          graph.nodes = graph.nodes.filter(n => !kill.has(n.id));
          if (graph.camera && (kill.has(graph.camera.targetNode) || kill.has(graph.camera.focusNode))) { delete graph.camera.targetNode; delete graph.camera.focusNode; }
          messages.push(`- ${[...kill].join(', ')}`);
          break;
        }
        case 'duplicate': {
          const src = need(String(op.id));
          const count = Math.round(clamp(fin(op.count, 1), 1, 60));
          const off = op.offset || {};
          const ids = [];
          for (let c = 1; c <= count; c++) {
            const subIds = subtree(src.id);
            const sub = subIds.map(id => clone(byId().get(id)));
            const map = new Map();
            for (const n of sub) map.set(n.id, nextId(graph, n.type, [...map.values()]));
            const copies = sub.map(n => {
              const copy = { ...n, id: map.get(n.id), parent: n.id === src.id ? src.parent || null : map.get(n.parent) || n.parent };
              if (n.id === src.id) {
                for (const k of ['x', 'y', 'z', 'rotation']) if (Number.isFinite(+off[k])) copy[k] = fin(copy[k]) + off[k] * c;
                if (Number.isFinite(+off.time)) copy.timeOffset = fin(copy.timeOffset) + off.time * c;
                if (op.name) copy.name = `${op.name} ${c}`;
              }
              return copy;
            });
            // cópias logo depois da subárvore original (ou da cópia anterior) na ordem de pintura
            const lastIdx = Math.max(...graph.nodes.map((n, i) => (subIds.includes(n.id) || ids.some(x => subtree(x).includes(n.id)) ? i : -1)));
            graph.nodes.splice(lastIdx + 1, 0, ...copies);
            if (graph.nodes.length > LIMITS.nodes) fail('GRAPH_TOO_LARGE', `Máximo de ${LIMITS.nodes} nós por cena`);
            ids.push(map.get(src.id));
          }
          created.push(...ids);
          messages.push(`× ${src.id} → ${ids.join(', ')}`);
          break;
        }
        case 'group': {
          const ids = idsOf(op);
          if (!ids.length) fail('INVALID_OP', 'group exige ids');
          const nodes = ids.map(need);
          const parent = nodes[0].parent || null;
          if (nodes.some(n => (n.parent || null) !== parent)) fail('INVALID_OP', 'Só é possível agrupar nós do mesmo pai');
          const gid = op.groupId && ID_RE.test(op.groupId) ? op.groupId : nextId(graph, 'group');
          const g = normNode({ type: 'group', id: gid, name: op.name || 'Grupo', parent, ...(op.set || {}) });
          const first = Math.min(...nodes.map(n => graph.nodes.indexOf(n)));
          graph.nodes.splice(first, 0, g);
          // o grupo nasce na origem do pai: filhos mantêm posição; com set.x/y o grupo desloca e os filhos compensam
          for (const n of nodes) { n.parent = gid; if (g.x) n.x = fin(n.x) - g.x; if (g.y) n.y = fin(n.y) - g.y; if (g.z) n.z = fin(n.z) - g.z; }
          created.push(gid);
          messages.push(`▣ ${gid} ⟵ ${ids.join(', ')}`);
          break;
        }
        case 'ungroup': {
          const g = need(String(op.id));
          if (g.type !== 'group') fail('INVALID_OP', `${g.id} não é grupo`);
          const M = localMatrix(evalProps(g, 0, { graph }));
          if (is3dMatrix(M) && (fin(g.rotationX) || fin(g.rotationY))) fail('INVALID_OP', 'Desagrupar grupo com giro 3D mudaria o visual; zere rotationX/Y antes');
          const rot = fin(g.rotation), sc = fin(g.scale, 1);
          for (const n of graph.nodes.filter(c => c.parent === g.id)) {
            const p = apply(M, fin(n.x), fin(n.y), fin(n.z));
            n.x = r4(p[0]); n.y = r4(p[1]); if (p[2]) n.z = r4(p[2]);
            if (rot) n.rotation = fin(n.rotation) + rot;
            if (sc !== 1) n.scale = fin(n.scale, 1) * sc;
            if (fin(g.opacity, 1) < 1) n.opacity = fin(n.opacity, 1) * fin(g.opacity, 1);
            if (g.timeOffset) n.timeOffset = fin(n.timeOffset) + fin(g.timeOffset);
            n.parent = g.parent || null;
          }
          graph.nodes.splice(graph.nodes.indexOf(g), 1);
          messages.push(`□ ${g.id} desfeito`);
          break;
        }
        case 'reorder': {
          const n = need(String(op.id));
          const sib = graph.nodes.filter(x => (x.parent || null) === (n.parent || null));
          let target = sib.indexOf(n);
          if (op.to === 'front') target = sib.length - 1; else if (op.to === 'back') target = 0;
          else if (op.to === 'forward') target = Math.min(sib.length - 1, target + 1); else if (op.to === 'backward') target = Math.max(0, target - 1);
          else if (Number.isFinite(+op.index)) target = clamp(Math.round(+op.index), 0, sib.length - 1);
          graph.nodes.splice(graph.nodes.indexOf(n), 1);
          const rest = graph.nodes.filter(x => (x.parent || null) === (n.parent || null));
          if (target >= rest.length) { const last = rest[rest.length - 1]; graph.nodes.splice(last ? graph.nodes.indexOf(last) + 1 : graph.nodes.length, 0, n); }
          else graph.nodes.splice(graph.nodes.indexOf(rest[target]), 0, n);
          messages.push(`↕ ${n.id} → ${target}`);
          break;
        }
        case 'reparent': {
          const n = need(String(op.id));
          const parent = op.parent ? need(String(op.parent)) : null;
          if (parent && subtree(n.id).includes(parent.id)) fail('INVALID_OP', 'Um nó não pode ser filho de um descendente');
          if (op.keepWorld !== false) {
            // mantém a posição no mundo (translação; giro/escala 2D do novo pai compensados)
            const chain = id => { const out = []; for (let p = id ? byId().get(id) : null; p; p = p.parent ? byId().get(p.parent) : null) out.unshift(p); return out; };
            const W0 = chain(n.parent).reduce((M, p) => mul(M, localMatrix(evalProps(p, 0, { graph }))), IDENT);
            const W1 = chain(parent ? parent.id : null).reduce((M, p) => mul(M, localMatrix(evalProps(p, 0, { graph }))), IDENT);
            const w = apply(W0, fin(n.x), fin(n.y), fin(n.z)), inv = invert(W1);
            if (inv) { const l = apply(inv, w[0], w[1], w[2]); n.x = r4(l[0]); n.y = r4(l[1]); if (l[2] || n.z) n.z = r4(l[2]); }
          }
          n.parent = parent ? parent.id : null;
          graph.nodes.splice(graph.nodes.indexOf(n), 1); graph.nodes.push(n);
          checkCycles(graph);
          messages.push(`↳ ${n.id} → ${n.parent || 'raiz'}`);
          break;
        }
        case 'keys': case 'keyframes': {
          const ids = idsOf(op);
          const props = op.props || (op.prop ? { [op.prop]: op.keys || [] } : {});
          for (const id of ids) {
            const n = need(id);
            n.keyframes = n.keyframes || {};
            for (const [p, keys] of Object.entries(props)) {
              if (!isKfProp(p)) fail('INVALID_OP', `Propriedade não animável: ${p}`);
              const mode = op.mode || 'replace';
              if (mode === 'clear') { delete n.keyframes[p]; continue; }
              const add = normKeys(keys, p, COLOR_PROPS.includes(p));
              let list = mode === 'merge' ? [...(n.keyframes[p] || [])] : [];
              for (const k of add) { list = list.filter(x => Math.abs(x.t - k.t) > 1e-3); list.push(k); }
              if (Array.isArray(op.removeAt)) list = list.filter(x => !op.removeAt.some(t => Math.abs(t - x.t) < 1e-3));
              list.sort((a, b) => a.t - b.t);
              if (list.length) n.keyframes[p] = list; else delete n.keyframes[p];
            }
            if (!Object.keys(n.keyframes).length) delete n.keyframes;
          }
          messages.push(`◆ ${ids.join(', ')} ${Object.keys(props).join(', ')}`);
          break;
        }
        case 'ease': {
          // troca a curva dos trechos [from, to] (todas as props ou op.prop) — base do Motion Graph
          const ids = idsOf(op);
          const e = motion().normalize(op.e || op.ease, 'cubic-in-out');
          for (const id of ids) {
            const n = need(id);
            for (const [p, list] of Object.entries(n.keyframes || {})) {
              if (op.prop && op.prop !== p && !(Array.isArray(op.prop) && op.prop.includes(p))) continue;
              for (const k of list) if ((op.from === undefined || k.t >= +op.from - 1e-3) && (op.to === undefined || k.t < +op.to - 1e-3)) k.e = e;
            }
          }
          messages.push(`∿ ${ids.join(', ')} ${e}`);
          break;
        }
        case 'anim': {
          // formas aceitas: {add:[…]} acrescenta, {set:[…]} ou {anim:[…]} substitui, {remove:"exit"|["enter"]|true} tira por tipo
          // (true = todas), {mode:"clear"}. Nada reconhecível é erro — nunca apaga em silêncio.
          const ids = idsOf(op);
          const listOf = v => (Array.isArray(v) ? v : v ? [v] : []).map(normAnim).filter(Boolean);
          const mode = op.mode || (op.add !== undefined ? 'append' : op.set !== undefined || op.anim !== undefined ? 'replace' : op.remove !== undefined ? 'remove' : null);
          if (!mode) fail('BAD_OP', 'anim: use add, set, remove ou mode:"clear"');
          const add = listOf(op.add !== undefined ? op.add : op.set !== undefined ? op.set : op.anim);
          if ((mode === 'append' || mode === 'replace') && !add.length && !(Array.isArray(op.set) && !op.set.length)) fail('BAD_OP', 'anim: nenhuma animação válida (type enter|exit|pulse|…)');
          const rm = op.remove === true ? null : new Set((Array.isArray(op.remove) ? op.remove : [op.remove]).map(String));
          for (const id of ids) {
            const n = need(id);
            if (mode === 'clear') delete n.anim;
            else if (mode === 'remove') n.anim = rm ? (n.anim || []).filter(a => !rm.has(a.type)) : [];
            else if (mode === 'replace') n.anim = add.slice(0, LIMITS.anim);
            else n.anim = [...(n.anim || []), ...add].slice(0, LIMITS.anim);
            if (n.anim && !n.anim.length) delete n.anim;
          }
          messages.push(`↯ ${ids.join(', ')} ${mode}${add.length ? ' ' + add.map(a => a.type).join('+') : ''}`);
          break;
        }
        case 'shift': {
          // desloca no tempo o nó e seus descendentes (keyframes, comportamentos, janelas start/end)
          const dt = fin(op.dt);
          for (const id of idsOf(op)) for (const sid of subtree(id)) {
            const n = byId().get(sid);
            for (const list of Object.values(n.keyframes || {})) for (const k of list) k.t = r4(Math.max(0, k.t + dt));
            for (const a of n.anim || []) if (Number.isFinite(+a.at)) a.at = r4(a.at + dt);
            for (const a of n.animators || []) { a.at = r4(fin(a.at) + dt); if (a.times) a.times = a.times.map(x => r4(x + dt)); }
            if (n.start !== undefined) n.start = r4(Math.max(0, n.start + dt));
            if (n.end !== undefined) n.end = r4(Math.max(0, n.end + dt));
          }
          messages.push(`⇥ ${idsOf(op).join(', ')} ${dt}s`);
          break;
        }
        case 'camera': {
          // props = set (o que a descrição da ferramenta anuncia); behaviors = anim. keyframes substitui o mapa inteiro; keys mescla por propriedade
          const camSet = { ...(op.set || {}), ...(op.props || {}) }, camAnim = op.anim !== undefined ? op.anim : op.behaviors;
          if (!Object.keys(camSet).length && op.keyframes === undefined && camAnim === undefined && !op.keys && !op.reset) fail('BAD_OP', 'camera: use props {x, y, z, zoom, focus, aperture, dof…}, keys {prop: [{t, v, ease}]}, keyframes (substitui tudo), behaviors ou reset');
          for (const p of Object.keys(camSet)) if (!CAMERA_PROPS[p] && !['targetNode', 'focusNode', 'fovDeg', 'dof', 'keyframes', 'anim'].includes(p)) fail('INVALID_OP', `Propriedade de câmera desconhecida: ${p}`);
          graph.camera = normCamera({ ...camSet, ...(op.keyframes !== undefined ? { keyframes: op.keyframes } : {}), ...(camAnim !== undefined ? { anim: camAnim } : {}) }, op.reset ? {} : graph.camera);
          if (op.keys) {
            graph.camera.keyframes = graph.camera.keyframes || {};
            for (const [p, keys] of Object.entries(op.keys)) { if (!CAMERA_PROPS[p]) fail('INVALID_OP', `Propriedade de câmera desconhecida: ${p}`); const k = normKeys(keys, p); if (k.length) graph.camera.keyframes[p] = k; else delete graph.camera.keyframes[p]; }
          }
          if (graph.camera.fovDeg && env.W) { graph.camera.zoom = r4((env.H / 2) / Math.tan((graph.camera.fovDeg * Math.PI) / 360)); delete graph.camera.fovDeg; }
          for (const k of ['targetNode', 'focusNode']) if (graph.camera[k] && !byId().has(graph.camera[k])) fail('NODE_NOT_FOUND', `${k}: nó ${graph.camera[k]} não existe`);
          messages.push(`◎ câmera ${[...Object.keys(camSet), ...(op.keys ? Object.keys(op.keys).map(k => k + '◆') : []), ...(op.keyframes !== undefined ? ['keyframes'] : []), ...(camAnim !== undefined ? ['behaviors'] : [])].join(', ') || 'reset'}${graph.camera.focusNode && (camSet.focus !== undefined || op.keys?.focus) ? ' (focusNode ativo: o foco segue o nó e ignora focus)' : ''}`);
          break;
        }
        case 'lights': {
          graph.lights = (Array.isArray(op.lights) ? op.lights : []).slice(0, 8).map(normLight).filter(Boolean);
          messages.push(`✦ ${graph.lights.length} luz(es)`);
          break;
        }
        case 'params': {
          graph.params = { ...(graph.params || {}), ...sanitizeParams(op.set || {}) };
          for (const k of op.unset || []) delete graph.params[k];
          if (isObj(op.schema)) graph.paramSchema = { ...(graph.paramSchema || {}), ...sanitizeSchema(op.schema) };
          messages.push(`⚙ ${Object.keys(op.set || {}).join(', ')}`);
          break;
        }
        case 'settings': {
          const s = op.set || {};
          if (s.background !== undefined) { if (s.background && isColorString(s.background)) graph.background = colorHex(s.background); else delete graph.background; }
          if (Number.isFinite(+s.seed)) graph.seed = Math.round(clamp(+s.seed, 0, 1e9));
          if (s.motionBlur !== undefined) { if (s.motionBlur) graph.motionBlur = { shutter: clamp(fin(s.motionBlur.shutter, 180), 15, 720), samples: Math.round(clamp(fin(s.motionBlur.samples, 8), 2, 24)) }; else delete graph.motionBlur; }
          messages.push('⚙ cena');
          break;
        }
        case 'instantiate': {
          const lib = env.components;
          if (!lib || typeof lib.build !== 'function') fail('INVALID_OP', 'Biblioteca de componentes indisponível');
          const built = lib.build(op.component, op.params || {}, { variant: op.variant, W: env.W, H: env.H, duration: env.duration, at: fin(op.at), x: op.x, y: op.y, idPrefix: op.prefix, user: env.userComponents });
          const prefix = op.prefix !== undefined ? String(op.prefix) : uniquePrefix(graph, built.prefix || op.component);
          const ids = addNodes(built.nodes, op.parent, undefined, prefix);
          // parâmetros do componente ficam no grafo com prefixo (vários componentes convivem)
          if (built.params) {
            const set = {}, schema = {};
            for (const [k, v] of Object.entries(built.params)) set[`${pkey(prefix)}_${k}`] = v;
            for (const [k, v] of Object.entries(built.schema || {})) schema[`${pkey(prefix)}_${k}`] = { ...v, group: built.label || op.component };
            graph.params = { ...(graph.params || {}), ...sanitizeParams(set) };
            graph.paramSchema = { ...(graph.paramSchema || {}), ...sanitizeSchema(schema) };
            rebindPrefix(graph, ids, pkey(prefix));
          }
          if (built.camera && op.useCamera !== false) graph.camera = normCamera(built.camera, graph.camera);
          if (built.lights && !(graph.lights || []).length) graph.lights = built.lights.map(normLight).filter(Boolean);
          messages.push(`✚ ${op.component} (${ids[0]})`);
          break;
        }
        default: fail('INVALID_OP', `Operação desconhecida: ${kind}`);
      }
    }
    return { messages, created };
  }
  const pkey = prefix => String(prefix).replace(/[^\w]/g, '').replace(/_+$/, '');
  function uniquePrefix(graph, base) {
    const b = String(base || 'c').replace(/[^A-Za-z]/g, '').slice(0, 10) || 'c';
    let i = 1;
    while (graph.nodes.some(n => n.id.startsWith(`${b}${i}_`))) i++;
    return `${b}${i}_`;
  }
  /** Bindings $p dos nós de um componente recém-criado apontam para os parâmetros com prefixo. */
  function rebindPrefix(graph, ids, pfx) {
    const set = new Set(ids);
    const walk = v => {
      if (isBinding(v)) return { ...v, $p: `${pfx}_${v.$p}` };
      if (typeof v === 'string' && v.includes('{{')) return v.replace(/\{\{\s*([A-Za-z][\w]*)/g, (_, k) => `{{${pfx}_${k}`);
      if (Array.isArray(v)) return v.map(walk);
      if (isObj(v)) { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = walk(x); return o; }
      return v;
    };
    graph.nodes = graph.nodes.map(n => (set.has(n.id) ? walk(n) : n));
  }

  /* ------------------------------------------------------------------ resumo / capacidades */

  /**
   * Momentos sonoros declarados pelo grafo (tempo local): entradas (enter, animators in, draw, typewriter) e fim de
   * contadores, agrupados em janelas de 0,3 s. O sound design usa como os beats de um gráfico; não inventa ritmo.
   */
  function soundCues(graph, duration = Infinity) {
    const raw = [];
    const levelOf = id => { let d = 0; for (let n = graph.nodes.find(x => x.id === id); n && n.parent; n = graph.nodes.find(x => x.id === n.parent)) d++; return d; };
    for (const n of graph.nodes || []) {
      if (n.visible === false || levelOf(n.id) > 2) continue;
      const off = fin(n.timeOffset);
      for (const a of n.anim || []) {
        if (a.type === 'enter' || a.type === 'draw' || a.type === 'typewriter') raw.push({ t: off + fin(a.at), kind: 'reveal', node: n.id });
        if (a.type === 'counter') raw.push({ t: off + fin(a.at) + fin(a.duration, 1.2), kind: 'counter-end', node: n.id });
      }
      for (const a of n.animators || []) if (a.mode === 'in') raw.push({ t: off + fin(a.at), kind: n.type === 'text' && fin(n.size, 64) >= 72 ? 'title-reveal' : 'reveal', node: n.id });
    }
    raw.sort((a, b) => a.t - b.t);
    const out = [];
    for (const c of raw) {
      if (!(c.t >= 0 && c.t < duration)) continue;
      const last = out[out.length - 1];
      if (last && c.t - last.t < 0.3 && last.kind !== 'counter-end' && c.kind !== 'counter-end') { if (c.kind === 'title-reveal') last.kind = 'title-reveal'; continue; }
      out.push({ ...c, t: r4(c.t) });
    }
    return out.slice(0, 8);
  }

  function summarize(graph) {
    const kids = childrenMap(graph), params = graph.params || {};
    // texto ligado a parâmetro: mostra o valor atual e de onde vem ({{nome}})
    const textOf = t => t && typeof t === 'object' && t.$p ? `${String(params[t.$p] ?? '').slice(0, 40)}» {{${t.$p}}}` : `${String(t ?? '').slice(0, 40)}»`;
    const line = (n, d) => `${'  '.repeat(d)}${n.id} ${n.type}${n.name ? ` "${n.name}"` : ''}${n.type === 'text' ? ` «${textOf(n.text)}` : ''}${n.keyframes ? ` ◆${Object.keys(n.keyframes).join(',')}` : ''}${n.anim ? ` ↯${n.anim.map(a => a.type).join('+')}` : ''}`;
    const out = [];
    const walk = (p, d) => { for (const n of kids.get(p) || []) { out.push(line(n, d)); walk(n.id, d + 1); } };
    walk('', 0);
    return out;
  }

  function capabilities() {
    return {
      version: VERSION, nodeTypes: NODE_TYPES, blendModes: BLENDS,
      effects: { filter: FILTER_FX, composite: COMPOSITE_FX, pixel: PIXEL_FX, optical: OPTICAL_FX },
      behaviors: ANIM_TYPES, textAnimator: { units: ['char', 'word', 'line'], modes: ['in', 'out', 'pulse', 'highlight'], orders: ['forward', 'reverse', 'center', 'edges', 'random'] },
      keyframeProps: [...Object.keys(NUM_PROPS), ...COLOR_PROPS, 'fx.<index>.<amount|size|strength|radius|threshold|angle|length|frequency|speed>'],
      cameraProps: Object.keys(CAMERA_PROPS), cameraBehaviors: ['orbit', 'dolly', 'truck', 'crane', 'pedestal', 'zoom', 'handheld'],
      lights: ['ambient', 'directional', 'point'], fonts: BUNDLED_FONTS, limits: LIMITS,
      groupLayout: 'group.layout {type: column|row|grid, gap, justify: start|center|end, columns, cellW, cellH}: filhos empilhados pelo tamanho medido (texto e grupos medidos sozinhos, pose de repouso); x/y do filho vira deslocamento extra',
      textWrap: 'maxWidth quebra linhas equilibradas (sem viúva); wrap:"greedy" para quebra comum',
      easing: 'motion.js: linear, hold, ease, <sine|quad|cubic|quart|quint|expo|circ|back|elastic|bounce>-<in|out|in-out>, back-out(s), spring(bounce 0–0.8), cubic-bezier(x1,y1,x2,y2), steps(n)'
    };
  }

  return {
    VERSION, NODE_TYPES, SHAPE_TYPES, BLENDS, EFFECT_TYPES, FILTER_FX, PIXEL_FX, OPTICAL_FX, COMPOSITE_FX, ANIM_TYPES, NUM_PROPS, COLOR_PROPS, CAMERA_PROPS, LIMITS, BUNDLED_FONTS,
    clamp, fin, parseColor, colorCss, colorHex, lerpColor, hash01, smoothNoise, isBinding,
    IDENT, mul, apply, invert, localMatrix, is3dMatrix, evalCamera, cameraDefaults, interp,
    emptyGraph, normalizeGraph, normNode, normCamera, normLight, isKfProp,
    parsePathData, smoothPoints, cachedGeometry, trimSubpaths, pointAt, polyLength, contentBox, projectBox,
    fontFor, layoutText, unitState, evalProps, evaluate, worldBoxes, hitTest,
    mediaClip, decodeLayers, sourceTimeOf, mediaNames, applyOps, summarize, capabilities, soundCues
  };
});
