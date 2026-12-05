/*
 * Phanes — curvas de movimento compartilhadas (navegador + Node).
 *
 * Uma única definição de "como o valor anda entre dois keyframes": o preview do editor, a exportação, as rampas de
 * velocidade, o volume no FFmpeg e as ferramentas MCP leem as mesmas curvas daqui, então o que o agente escolhe é
 * exatamente o que aparece no quadro final.
 *
 * Vocabulário (string em keyframe.e):
 *   linear | hold | ease (cúbica de entrada e saída, a curva antiga)
 *   <família>-in | <família>-out | <família>-in-out, família ∈ sine, quad, cubic, quart, quint, expo, circ, back, elastic, bounce
 *   back-out(1.7)          overshoot com intensidade (0 a 4)
 *   spring(0.3)            mola amortecida; o número é o quique (0 = sem oscilação, 0.8 = elástica)
 *   cubic-bezier(x1,y1,x2,y2)  alças livres; y pode passar de 0..1 (antecipação e overshoot)
 *   steps(4)               degraus (stop motion)
 * Aliases: ease-in, ease-out, ease-in-out, overshoot, anticipate, elastic, bounce, smooth, snap, spring.
 *
 * Trajetória (clip.motionPath = { mode: 'smooth', tension, orient, orientOffset }): com keyframes de x e y nos mesmos
 * instantes, a posição segue uma spline cardinal pelos pontos (curva, como o "auto-bezier" espacial dos editores
 * profissionais) e a curva de cada trecho dita o ritmo ao longo dela. orient gira a camada na direção do movimento.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSMotion = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FAMILIES = ['sine', 'quad', 'cubic', 'quart', 'quint', 'expo', 'circ', 'back', 'elastic', 'bounce'];
  const DIRS = ['in', 'out', 'in-out'];
  const PRESETS = ['linear', 'hold', 'ease', ...FAMILIES.flatMap(f => DIRS.map(d => `${f}-${d}`)), 'spring'];
  const ALIASES = {
    'ease-in': 'cubic-in', 'ease-out': 'cubic-out', 'ease-in-out': 'ease', easein: 'cubic-in', easeout: 'cubic-out', easeinout: 'ease',
    overshoot: 'back-out', anticipate: 'back-in', elastic: 'elastic-out', bounce: 'bounce-out', smooth: 'sine-in-out', snap: 'expo-out',
    spring: 'spring(0.3)', step: 'hold', constant: 'hold', none: 'linear'
  };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const fin = (v, d) => (Number.isFinite(+v) ? +v : d);
  const r3 = v => Math.round(v * 1000) / 1000;

  /* ---------- curvas ---------- */

  const POW = { quad: 2, cubic: 3, quart: 4, quint: 5 };
  const E10 = Math.pow(2, -10);
  function bounceOut(p) {
    const n1 = 7.5625, d1 = 2.75;
    if (p < 1 / d1) return n1 * p * p;
    if (p < 2 / d1) { p -= 1.5 / d1; return n1 * p * p + 0.75; }
    if (p < 2.5 / d1) { p -= 2.25 / d1; return n1 * p * p + 0.9375; }
    p -= 2.625 / d1; return n1 * p * p + 0.984375;
  }
  function familyIn(family, s) {
    if (POW[family]) { const n = POW[family]; return p => Math.pow(p, n); }
    switch (family) {
      case 'sine': return p => 1 - Math.cos((p * Math.PI) / 2);
      // normalizada: começa exatamente em 0 e termina em 1 (a fórmula crua deixava um degrau de 0,1 %)
      case 'expo': return p => (Math.pow(2, 10 * p - 10) - E10) / (1 - E10);
      case 'circ': return p => 1 - Math.sqrt(Math.max(0, 1 - p * p));
      case 'back': { const c1 = s, c3 = s + 1; return p => c3 * p * p * p - c1 * p * p; }
      case 'elastic': { const c4 = (2 * Math.PI) / 3; return p => (p <= 0 ? 0 : p >= 1 ? 1 : -Math.pow(2, 10 * p - 10) * Math.sin((p * 10 - 10.75) * c4)); }
      case 'bounce': return p => 1 - bounceOut(1 - p);
    }
    return p => p;
  }
  function withDir(fIn, dir, family) {
    if (family === 'bounce' && dir === 'out') return bounceOut;
    if (dir === 'in') return fIn;
    if (dir === 'out') return p => 1 - fIn(1 - p);
    return p => (p < 0.5 ? fIn(2 * p) / 2 : 1 - fIn(2 - 2 * p) / 2);
  }
  function cubicBezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const sx = t => ((ax * t + bx) * t + cx) * t;
    const sy = t => ((ay * t + by) * t + cy) * t;
    const dx = t => (3 * ax * t + 2 * bx) * t + cx;
    return p => {
      if (p <= 0) return 0;
      if (p >= 1) return 1;
      let t = p;
      for (let i = 0; i < 8; i++) {
        const x = sx(t) - p;
        if (Math.abs(x) < 1e-7) return sy(t);
        const d = dx(t);
        if (Math.abs(d) < 1e-6) break;
        t -= x / d;
      }
      let lo = 0, hi = 1; t = p;
      for (let i = 0; i < 60 && hi - lo > 1e-9; i++) {
        const x = sx(t);
        if (Math.abs(x - p) < 1e-7) break;
        if (p > x) lo = t; else hi = t;
        t = (lo + hi) / 2;
      }
      return sy(t);
    };
  }
  /** Mola amortecida normalizada no trecho: sai de 0, assenta em 1 no fim (sem degrau no próximo keyframe). */
  function spring(bounce) {
    const zeta = clamp(1 - bounce, 0.2, 1);
    const w = Math.log(1000) / zeta; // envelope cai a 0,1 % no fim do trecho
    let raw;
    if (zeta >= 0.999) raw = p => 1 - Math.exp(-w * p) * (1 + w * p);
    else {
      const wd = w * Math.sqrt(1 - zeta * zeta), k = (zeta * w) / wd;
      raw = p => 1 - Math.exp(-zeta * w * p) * (Math.cos(wd * p) + k * Math.sin(wd * p));
    }
    const end = raw(1);
    return p => (p <= 0 ? 0 : p >= 1 ? 1 : raw(p) / end);
  }

  /* ---------- parse e normalização ---------- */

  /** Lê uma curva. Devolve { key, fn } (key canônica) ou null quando não reconhece. */
  function parse(input) {
    if (input === undefined || input === null || input === '') return null;
    if (Array.isArray(input) && input.length === 4) return parse(`cubic-bezier(${input.join(',')})`);
    if (typeof input === 'object') {
      if (Array.isArray(input.bezier)) return parse(input.bezier);
      if (input.spring !== undefined) return parse(`spring(${fin(input.spring, 0.3)})`);
      if (input.type) return parse(input.type);
      return null;
    }
    let s = String(input).trim().toLowerCase().replace(/\s+/g, '').replace(/_/g, '-').slice(0, 80);
    if (ALIASES[s]) s = ALIASES[s];
    const call = /^([a-z-]+)\(([^)]*)\)$/.exec(s);
    const name = call ? call[1] : s;
    const args = call ? call[2].split(',').filter(x => x !== '').map(Number) : [];
    if (args.some(a => !Number.isFinite(a))) return null;
    if (name === 'linear') return { key: 'linear', fn: p => p };
    if (name === 'hold') return { key: 'hold', fn: () => 0 };
    // a fórmula antiga, literal: projetos existentes saem idênticos no último bit
    if (name === 'ease') return { key: 'ease', fn: p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2) };
    if (name === 'cubic-bezier' || name === 'bezier') {
      if (args.length !== 4) return null;
      const x1 = r3(clamp(args[0], 0, 1)), y1 = r3(clamp(args[1], -1, 2)), x2 = r3(clamp(args[2], 0, 1)), y2 = r3(clamp(args[3], -1, 2));
      return { key: `cubic-bezier(${x1},${y1},${x2},${y2})`, fn: cubicBezier(x1, y1, x2, y2) };
    }
    if (name === 'spring') {
      const b = r3(clamp(args.length ? args[0] : 0.3, 0, 0.8));
      return { key: `spring(${b})`, fn: spring(b) };
    }
    if (name === 'steps') {
      const n = Math.round(clamp(args.length ? args[0] : 4, 1, 60));
      return { key: `steps(${n})`, fn: p => (p >= 1 ? 1 : Math.floor(p * n) / n) };
    }
    const m = /^([a-z]+)-(in-out|in|out)$/.exec(name);
    if (!m || !FAMILIES.includes(m[1])) return null;
    const family = m[1], dir = m[2];
    if (family === 'back') {
      const s0 = r3(clamp(args.length ? args[0] : 1.70158, 0, 4));
      const sEff = dir === 'in-out' ? s0 * 1.525 : s0;
      const key = Math.abs(s0 - 1.70158) < 0.001 ? `back-${dir}` : `back-${dir}(${s0})`;
      return { key, fn: withDir(familyIn('back', sEff), dir, family) };
    }
    if (args.length) return null;
    return { key: `${family}-${dir}`, fn: withDir(familyIn(family), dir, family) };
  }

  const cache = new Map();
  function compiled(e) {
    const k = typeof e === 'string' ? e : JSON.stringify(e);
    let c = cache.get(k);
    if (!c) {
      c = parse(e) || parse('linear');
      if (cache.size > 512) cache.clear();
      cache.set(k, c);
    }
    return c;
  }

  /** Curva canônica para gravar no projeto; desconhecida → fallback. */
  function normalize(e, fallback = 'linear') {
    const c = parse(e);
    return c ? c.key : fallback;
  }
  function isValid(e) { return Boolean(parse(e)); }

  /** Progresso curvado (0 → 1 no trecho; pode sair de 0..1 nas curvas com overshoot). */
  function ease(e, p) {
    if (p <= 0) return 0;
    if (p >= 1) return 1;
    if (e === undefined || e === null || e === 'linear') return p;
    if (e === 'hold') return 0;
    return compiled(e).fn(p);
  }

  /** A curva sai de 0..1 em algum ponto? (rampas de velocidade não aceitam: daria velocidade negativa) */
  const overshootCache = new Map();
  function overshoots(e) {
    const key = compiled(e).key;
    if (overshootCache.has(key)) return overshootCache.get(key);
    let out = false;
    for (let i = 1; i < 256 && !out; i++) { const v = ease(key, i / 256); if (v < -1e-6 || v > 1 + 1e-6) out = true; }
    overshootCache.set(key, out);
    return out;
  }

  /** ∫₀ᵖ ease(e, x) dx — exata para linear/hold e tabelada (Simpson, 512 células) para o resto. */
  const integralTables = new Map();
  function integral(e, p) {
    p = clamp(p, 0, 1);
    if (e === undefined || e === null || e === 'linear') return (p * p) / 2;
    if (e === 'hold') return 0;
    const key = compiled(e).key;
    let tab = integralTables.get(key);
    if (!tab) {
      const N = 512, f = x => ease(key, x);
      tab = new Float64Array(N + 1);
      for (let i = 0; i < N; i++) {
        const a = i / N, b = (i + 1) / N, m = (a + b) / 2;
        tab[i + 1] = tab[i] + ((b - a) / 6) * (f(a) + 4 * f(m) + f(b));
      }
      if (integralTables.size > 128) integralTables.clear();
      integralTables.set(key, tab);
    }
    const x = p * (tab.length - 1), i = Math.min(tab.length - 2, Math.floor(x));
    return tab[i] + (tab[i + 1] - tab[i]) * (x - i);
  }

  /** Amostra a curva (para a interface desenhar e para o FFmpeg aproximar por trechos lineares). */
  function sample(e, n = 32) {
    const out = [];
    for (let i = 0; i <= n; i++) out.push(ease(e, i / n));
    return out;
  }

  /* ---------- interpolação de uma lista de keyframes ---------- */

  function interpolate(list, t, fallback) {
    if (!Array.isArray(list) || !list.length) return fallback;
    if (t <= list[0].t) return list[0].v;
    const last = list[list.length - 1];
    if (t >= last.t) return last.v;
    // busca binária: listas de até 200 pontos e várias leituras por quadro (desfoque de movimento)
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (list[mid].t <= t) lo = mid; else hi = mid; }
    const a = list[lo], b = list[lo + 1];
    const span = b.t - a.t;
    if (span <= 0) return b.v;
    if (a.e === 'hold') return a.v;
    return a.v + (b.v - a.v) * ease(a.e, (t - a.t) / span);
  }

  /* ---------- trajetória curva ---------- */

  function pathEnabled(clip) {
    const mp = clip && clip.motionPath;
    if (!mp || mp.mode !== 'smooth') return false;
    const kx = clip.keyframes && clip.keyframes.x, ky = clip.keyframes && clip.keyframes.y;
    if (!Array.isArray(kx) || !Array.isArray(ky) || kx.length < 2 || kx.length !== ky.length) return false;
    for (let i = 0; i < kx.length; i++) if (Math.abs(kx[i].t - ky[i].t) > 1e-3) return false;
    return true;
  }

  /**
   * Posição { x, y, angle } na trajetória suave. angle = direção do movimento em graus (para orient).
   * Hold quebra a curva: o ponto parado vira ponta (sem tangente herdada), como nos editores profissionais.
   */
  function pathPosition(clip, t) {
    const kx = clip.keyframes.x, ky = clip.keyframes.y, n = kx.length;
    const c = clamp(fin(clip.motionPath.tension, 0), -1, 1);
    const P = i => ({ x: kx[i].v, y: ky[i].v });
    const tangent = i => {
      const cur = P(i);
      const hasPrev = i > 0 && kx[i - 1].e !== 'hold';
      const hasNext = i < n - 1 && kx[i].e !== 'hold';
      if (hasPrev && hasNext) { const a = P(i - 1), b = P(i + 1); return { x: ((1 - c) * (b.x - a.x)) / 2, y: ((1 - c) * (b.y - a.y)) / 2 }; }
      if (hasNext) { const b = P(i + 1); return { x: (1 - c) * (b.x - cur.x) * 0.5, y: (1 - c) * (b.y - cur.y) * 0.5 }; }
      if (hasPrev) { const a = P(i - 1); return { x: (1 - c) * (cur.x - a.x) * 0.5, y: (1 - c) * (cur.y - a.y) * 0.5 }; }
      return { x: 0, y: 0 };
    };
    let i;
    if (t <= kx[0].t) i = 0;
    else if (t >= kx[n - 1].t) i = n - 2;
    else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (kx[mid].t <= t) lo = mid; else hi = mid; } i = lo; }
    const a = kx[i], b = kx[i + 1], span = b.t - a.t;
    const p = span > 0 ? clamp((t - a.t) / span, 0, 1) : 1;
    const hold = a.e === 'hold';
    const u = hold ? 0 : ease(a.e, p);
    const P1 = P(i), P2 = P(i + 1);
    if (hold) {
      const d = { x: P2.x - P1.x, y: P2.y - P1.y };
      return { x: t >= b.t ? P2.x : P1.x, y: t >= b.t ? P2.y : P1.y, angle: (Math.atan2(d.y, d.x) * 180) / Math.PI };
    }
    const m1 = tangent(i), m2 = tangent(i + 1);
    const u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
    const x = h00 * P1.x + h10 * m1.x + h01 * P2.x + h11 * m2.x;
    const y = h00 * P1.y + h10 * m1.y + h01 * P2.y + h11 * m2.y;
    // direção: derivada da Hermite; parada (tangente nula) cai na corda do trecho
    const uc = clamp(u, 0, 1), d00 = 6 * uc * uc - 6 * uc, d10 = 3 * uc * uc - 4 * uc + 1, d01 = -6 * uc * uc + 6 * uc, d11 = 3 * uc * uc - 2 * uc;
    let dx = d00 * P1.x + d10 * m1.x + d01 * P2.x + d11 * m2.x, dy = d00 * P1.y + d10 * m1.y + d01 * P2.y + d11 * m2.y;
    if (Math.hypot(dx, dy) < 1e-6) { dx = P2.x - P1.x; dy = P2.y - P1.y; }
    const pos = t <= kx[0].t ? P(0) : t >= kx[n - 1].t ? P(n - 1) : { x, y };
    return { x: pos.x, y: pos.y, angle: (Math.atan2(dy, dx) * 180) / Math.PI };
  }

  /** Normaliza clip.motionPath (null = trajetória reta, eixo por eixo). */
  function normalizePath(v) {
    if (!v || typeof v !== 'object' || v.mode === 'linear' || v.enabled === false) return null;
    const out = { mode: 'smooth', tension: r3(clamp(fin(v.tension, 0), -1, 1)) };
    if (v.orient) { out.orient = true; out.orientOffset = r3(clamp(fin(v.orientOffset, 0), -360, 360)); }
    return out;
  }

  /** Normaliza clip.motionBlur (null = sem desfoque). shutter em graus (180 = meio quadro, o padrão do cinema). */
  function normalizeBlur(v) {
    if (v === true) v = {};
    if (!v || typeof v !== 'object' || v.enabled === false) return null;
    return { shutter: Math.round(clamp(fin(v.shutter, 180), 15, 720)), samples: Math.round(clamp(fin(v.samples, 12), 2, 32)) };
  }

  /* ---------- alças de curva (editor gráfico de keyframes) ---------- */

  // Alças cúbicas equivalentes às curvas com nome (aproximação padrão, erro máximo de poucos %). Servem para o
  // editor gráfico mostrar alças onde o usuário escolheu uma curva pelo nome; arrastar grava cubic-bezier(...).
  const BEZIER_OF = {
    linear: [0.333, 0.333, 0.667, 0.667], ease: [0.65, 0, 0.35, 1],
    'sine-in': [0.12, 0, 0.39, 0], 'sine-out': [0.61, 1, 0.88, 1], 'sine-in-out': [0.37, 0, 0.63, 1],
    'quad-in': [0.11, 0, 0.5, 0], 'quad-out': [0.5, 1, 0.89, 1], 'quad-in-out': [0.45, 0, 0.55, 1],
    'cubic-in': [0.32, 0, 0.67, 0], 'cubic-out': [0.33, 1, 0.68, 1], 'cubic-in-out': [0.65, 0, 0.35, 1],
    'quart-in': [0.5, 0, 0.75, 0], 'quart-out': [0.25, 1, 0.5, 1], 'quart-in-out': [0.76, 0, 0.24, 1],
    'quint-in': [0.64, 0, 0.78, 0], 'quint-out': [0.22, 1, 0.36, 1], 'quint-in-out': [0.83, 0, 0.17, 1],
    'expo-in': [0.7, 0, 0.84, 0], 'expo-out': [0.16, 1, 0.3, 1], 'expo-in-out': [0.87, 0, 0.13, 1],
    'circ-in': [0.55, 0, 1, 0.45], 'circ-out': [0, 0.55, 0.45, 1], 'circ-in-out': [0.85, 0, 0.15, 1]
  };
  /** [x1, y1, x2, y2] da curva, ou null quando ela não cabe numa cúbica (hold, steps, spring, back, elastic, bounce). */
  function bezierOf(e) {
    const p = parse(e === undefined || e === null || e === '' ? 'linear' : e);
    if (!p) return null;
    const m = /^cubic-bezier\(([^)]*)\)$/.exec(p.key);
    if (m) return m[1].split(',').map(Number);
    return BEZIER_OF[p.key] ? BEZIER_OF[p.key].slice() : null;
  }
  /** Texto da curva para um par de alças: x preso em 0..1, y de -1 a 2, o limite do motor (antecipação e overshoot). */
  function bezierString(x1, y1, x2, y2) {
    const r = v => Math.round(v * 1000) / 1000;
    return `cubic-bezier(${r(clamp(x1, 0, 1))},${r(clamp(y1, -1, 2))},${r(clamp(x2, 0, 1))},${r(clamp(y2, -1, 2))})`;
  }

  return { FAMILIES, DIRS, PRESETS, ALIASES, parse, normalize, isValid, ease, overshoots, integral, sample, interpolate, pathEnabled, pathPosition, normalizePath, normalizeBlur, cubicBezier, bezierOf, bezierString };
});
