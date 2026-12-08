/*
 * Phanes — Motion Graph renderer (navegador + Node).
 *
 * Desenha um clipe "motion" (motion-graph.js) num CanvasRenderingContext2D. É chamado pelo compositor
 * compartilhado (paintLayer), então o preview do editor, a exportação e as prévias do MCP desenham a mesma cena
 * com o mesmo código.
 *
 *  - Caminho afim: nós sem perspectiva (2D, ou planos paralelos à tela) são desenhados como VETOR direto no
 *    canvas de destino, com a transformação final (texto e formas nítidos em qualquer escala).
 *  - Caminho projetivo: planos girados em X/Y sob a câmera são desenhados num canvas de conteúdo (espaço local)
 *    e projetados por homografia exata (amostragem bilinear pré-multiplicada, por pixel, em JS puro — idêntica
 *    no navegador e no Node). Durante a reprodução no editor (env.interactive) usa uma malha de triângulos
 *    (rápida); pausado, o preview usa o mesmo caminho exato da exportação.
 *  - Grupos isolados (isolate, máscara, matte, efeitos, modo de mesclagem) são renderizados como uma camada
 *    própria (precomp) e compostos com opacidade, sombra, brilho e efeitos do grupo.
 *  - Ordem: árvore (ordem de pintura) e, com cena 3D, profundidade em relação à câmera (estável).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./motion-graph'));
  else root.CSMotionRender = factory(root.CSMotionGraph);
})(typeof self !== 'undefined' ? self : this, function (G) {
  'use strict';
  const { clamp, fin, colorCss, lerpColor, parseColor, hash01, smoothNoise, apply, mul, invert, is3dMatrix } = G;

  let opticalLib = null;
  function opticalFx() {
    if (opticalLib) return opticalLib;
    try { if (typeof module === 'object' && module.exports && typeof require === 'function') opticalLib = require('./optical-fx'); } catch { /* */ }
    if (!opticalLib && typeof self !== 'undefined' && self.CSOpticalFx) opticalLib = self.CSOpticalFx;
    if (!opticalLib && typeof globalThis !== 'undefined' && globalThis.CSOpticalFx) opticalLib = globalThis.CSOpticalFx;
    return opticalLib;
  }

  /* ------------------------------------------------------------------ canvases auxiliares */

  const pools = typeof WeakMap === 'function' ? new WeakMap() : null;
  function scratch(R, name, w, h) {
    const env = R.env;
    let m = pools ? pools.get(env) : null;
    if (!m) { m = new Map(); if (pools) pools.set(env, m); }
    let cv = m.get(name);
    if (!cv || cv.width !== w || cv.height !== h) {
      if (m.size > 96) m.delete(m.keys().next().value);
      cv = env.createCanvas(w, h); m.set(name, cv);
    } else { m.delete(name); m.set(name, cv); }
    const c = cv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1; c.globalCompositeOperation = 'source-over'; c.filter = 'none';
    c.shadowColor = 'rgba(0,0,0,0)'; c.shadowBlur = 0; c.shadowOffsetX = 0; c.shadowOffsetY = 0;
    c.clearRect(0, 0, w, h);
    return { cv, c };
  }
  const bucket = v => Math.max(16, Math.ceil(v / 64) * 64);
  /** Canvas auxiliar do tamanho de uma região (em degraus de 64 px; um por classe de tamanho, com limite). */
  function scratchR(R, name, w, h) {
    const bw = bucket(w), bh = bucket(h);
    const r = scratch(R, `${name}@${bw}x${bh}`, bw, bh);
    r.cv.__off = null; r.cv.__local = false;
    return r;
  }

  /* ------------------------------------------------------------------ afins 2D (a, b, c, d, e, f) */

  const amul = (A, B) => [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3], A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
  const aapply = (A, x, y) => [A[0] * x + A[2] * y + A[4], A[1] * x + A[3] * y + A[5]];
  const setT = (c, A) => c.setTransform(A[0], A[1], A[2], A[3], A[4], A[5]);
  const ascale = A => Math.sqrt(Math.abs(A[0] * A[3] - A[1] * A[2])) || 1;
  function getBase(ctx) {
    const m = ctx.getTransform ? ctx.getTransform() : null;
    return m ? [m.a, m.b, m.c, m.d, m.e, m.f] : [1, 0, 0, 1, 0, 0];
  }

  /* ------------------------------------------------------------------ estilos */

  function paintStyle(c, fill, box, alphaMul = 1) {
    if (!fill) return null;
    if (typeof fill === 'string') return colorCss(fill, alphaMul);
    if (fill.type === 'linear') {
      const a = (fin(fill.angle, 90) * Math.PI) / 180, cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      // ângulo CSS: 90° = da esquerda para a direita, 180° = de cima para baixo
      const directionX = Math.sin(a), directionY = -Math.cos(a);
      const half = (Math.abs(directionX) * box.w + Math.abs(directionY) * box.h) / 2;
      const dx = directionX * half, dy = directionY * half;
      const g = c.createLinearGradient(cx - dx, cy - dy, cx + dx, cy + dy);
      for (const [p, col] of fill.stops) g.addColorStop(clamp(p, 0, 1), colorCss(col, alphaMul));
      return g;
    }
    if (fill.type === 'radial') {
      const r = fin(fill.r, 0.6) * Math.max(box.w, box.h);
      const g = c.createRadialGradient(box.x + fin(fill.cx, 0.5) * box.w, box.y + fin(fill.cy, 0.5) * box.h, 0, box.x + fin(fill.cx, 0.5) * box.w, box.y + fin(fill.cy, 0.5) * box.h, Math.max(0.01, r));
      for (const [p, col] of fill.stops) g.addColorStop(clamp(p, 0, 1), colorCss(col, alphaMul));
      return g;
    }
    return null;
  }
  function tracePolys(c, subs) {
    c.beginPath();
    for (const s of subs) {
      if (!s.pts.length) continue;
      c.moveTo(s.pts[0][0], s.pts[0][1]);
      for (let i = 1; i < s.pts.length; i++) c.lineTo(s.pts[i][0], s.pts[i][1]);
      if (s.closed) c.closePath();
    }
  }
  function arrowHead(c, a, b, size, color) {
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    c.save();
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(b[0] + Math.cos(ang) * size * 0.35, b[1] + Math.sin(ang) * size * 0.35);
    c.lineTo(b[0] + Math.cos(ang + 2.55) * size, b[1] + Math.sin(ang + 2.55) * size);
    c.lineTo(b[0] + Math.cos(ang - 2.55) * size, b[1] + Math.sin(ang - 2.55) * size);
    c.closePath(); c.fill();
    c.restore();
  }

  /* ------------------------------------------------------------------ conteúdo de cada tipo */

  /** Desenha o conteúdo LOCAL do nó em c (transformação já posta: coordenadas locais do nó). */
  function drawContent(R, e, c, T) {
    const n = e.node, P = e.P;
    switch (n.type) {
      case 'rect': case 'ellipse': case 'polygon': case 'star': case 'line': case 'path': return drawShape(R, e, c);
      case 'text': return drawText(R, e, c, T);
      case 'image': case 'video': return drawMedia(R, e, c);
      case 'particles': return drawParticles(R, e, c);
      case 'rays': return drawRays(R, e, c);
      case 'group': case 'null': return drawChildren(R, n.id, c, T, e);
    }
    return P;
  }

  function drawShape(R, e, c) {
    const n = e.node, P = e.P;
    let subs = G.cachedGeometry(n, P);
    const box = G.contentBox(n, P);
    const tr = G.trimSubpaths(subs, fin(P.trimStart, 0), fin(P.trimEnd, 1), fin(P.trimOffset));
    const fillable = tr.full && P.fill && n.type !== 'line';
    if (fillable) {
      tracePolys(c, subs);
      c.fillStyle = paintStyle(c, P.fill, box);
      c.fill('nonzero');
    } else if (P.fill && n.type !== 'line' && !tr.full && P.fillOnTrim !== false && P.stroke) {
      // durante o desenho progressivo a forma preenchida espera o traço terminar (sem preencher pela metade)
    } else if (P.fill && n.type !== 'line' && !tr.full) {
      tracePolys(c, subs); c.fillStyle = paintStyle(c, P.fill, box); c.fill('nonzero');
    }
    const sw = fin(P.strokeWidth, P.stroke ? 2 : 0);
    if (P.stroke && sw > 0 && tr.subs.length) {
      tracePolys(c, tr.subs.map(s => ({ ...s, closed: tr.full && s.closed })));
      c.strokeStyle = paintStyle(c, P.stroke, box) || '#ffffff';
      c.lineWidth = sw;
      c.lineCap = P.lineCap || 'round'; c.lineJoin = P.lineJoin || 'round';
      if (Array.isArray(P.dash) && P.dash.length) c.setLineDash(P.dash); else c.setLineDash([]);
      c.stroke();
      c.setLineDash([]);
      if (P.arrow && typeof P.stroke === 'string') {
        const size = fin(P.arrowSize, Math.max(10, sw * 3.2));
        const segs = tr.subs;
        if ((P.arrow === 'end' || P.arrow === 'both') && segs.length) { const s = segs[segs.length - 1].pts; if (s.length > 1) arrowHead(c, s[Math.max(0, s.length - 3)], s[s.length - 1], size, colorCss(P.stroke)); }
        if ((P.arrow === 'start' || P.arrow === 'both') && segs.length) { const s = segs[0].pts; if (s.length > 1) arrowHead(c, s[Math.min(s.length - 1, 2)], s[0], size, colorCss(P.stroke)); }
      }
    }
  }

  function drawText(R, e, c, T) {
    const P = e.P, L = P.__layout;
    if (!L || !L.lines.length) return;
    const x0 = -fin(P.anchorX, 0.5) * L.w, y0 = -fin(P.anchorY, 0.5) * L.h;
    const box = { x: x0, y: y0, w: L.w, h: L.h };
    c.font = L.font;
    try { c.letterSpacing = fin(P.tracking) ? `${fin(P.tracking)}px` : '0px'; } catch { /* */ }
    c.textBaseline = 'alphabetic';
    c.textAlign = 'left';
    const baseFill = P.fill === undefined ? '#ffffff' : P.fill;
    const lineX = li => { const w = L.lines[li].width; return P.align === 'left' ? x0 : P.align === 'right' ? x0 + L.w - w : x0 + (L.w - w) / 2; };
    // linha de base: mesma conta nos dois ambientes (não depende das métricas de cada rasterizador)
    const baseY = li => y0 + li * L.lineH + (L.lineH - L.size) / 2 + L.size * 0.8;
    const sw = fin(P.strokeWidth, 0);
    const fillStyle = paintStyle(c, baseFill, box);
    const stroke = P.stroke && sw > 0 ? paintStyle(c, P.stroke, box) : null;
    const animators = P.animators || [];
    const devK = T ? ascale(T) : 1;
    const params = R.graph.params || {};
    if (!animators.length) {
      L.lines.forEach((ln, li) => {
        if (stroke) { c.strokeStyle = stroke; c.lineWidth = sw; c.lineJoin = 'round'; c.strokeText(ln.text, lineX(li), baseY(li)); }
        if (fillStyle) { c.fillStyle = fillStyle; c.fillText(ln.text, lineX(li), baseY(li)); }
      });
      if (P.caret) { const li = L.lines.length - 1; c.fillStyle = fillStyle || '#fff'; c.fillRect(lineX(li) + L.lines[li].width + L.size * 0.06, baseY(li) - L.size * 0.78, Math.max(2, L.size * 0.07), L.size * 0.92); }
      return;
    }
    // unidade de desenho = a mais fina usada pelos animadores; estados de unidades maiores são somados
    const unit = animators.some(a => a.unit === 'char') ? 'char' : animators.some(a => a.unit === 'word') ? 'word' : 'line';
    const units = L.units[unit];
    const words = L.units.word;
    const wordOf = u => (unit === 'char' ? words.findIndex(w => w.line === u.line && u.x0 >= w.x0 - 0.5 && u.x0 < w.x0 + w.w + 0.5) : u.index);
    const counts = { char: L.units.char.length, word: words.length, line: L.lines.length };
    const lineClip = animators.some(a => a.clip === 'line');
    for (const u of units) {
      const s = G.unitState(animators, unit, u.index, counts[unit], e.localT, params);
      if (unit !== 'word' && animators.some(a => a.unit === 'word')) { const wi = unit === 'char' ? wordOf(u) : -1; if (wi >= 0) merge(s, G.unitState(animators, 'word', wi, counts.word, e.localT, params)); }
      if (unit !== 'line' && animators.some(a => a.unit === 'line')) merge(s, G.unitState(animators, 'line', u.line, counts.line, e.localT, params));
      if (s.opacity <= 0.002) continue;
      const ux = lineX(u.line) + u.x0, uy = baseY(u.line);
      const cx = ux + u.w / 2, cy = uy - L.size * 0.35;
      c.save();
      if (lineClip) { c.beginPath(); c.rect(x0 - L.size, y0 + u.line * L.lineH - L.size * 0.08, L.w + L.size * 2, L.lineH + L.size * 0.16); c.clip(); }
      c.globalAlpha *= clamp(s.opacity, 0, 1);
      c.translate(cx + s.x, cy + s.y);
      if (s.rotation) c.rotate((s.rotation * Math.PI) / 180);
      if (s.scale !== 1) c.scale(s.scale, s.scale);
      c.translate(-cx, -cy);
      if (s.blur > 0.05) c.filter = `blur(${(s.blur * devK).toFixed(2)}px)`;
      const col = s.color && s.colorK > 0 && typeof baseFill === 'string' ? lerpColor(baseFill, s.color, clamp(s.colorK, 0, 1)) : null;
      if (s.glow > 0.5) { c.shadowColor = colorCss(s.color || baseFill || '#fff', 0.95); c.shadowBlur = s.glow * devK; }
      if (stroke) { c.strokeStyle = stroke; c.lineWidth = sw; c.lineJoin = 'round'; c.strokeText(u.text, ux, uy); }
      c.fillStyle = col ? colorCss(col) : fillStyle || '#ffffff';
      c.fillText(u.text, ux, uy);
      c.restore();
    }
  }
  function merge(s, o) {
    s.x += o.x; s.y += o.y; s.scale *= o.scale; s.rotation += o.rotation; s.opacity *= o.opacity; s.blur += o.blur;
    if (o.colorK > s.colorK) { s.color = o.color; s.colorK = o.colorK; }
    s.glow = Math.max(s.glow, o.glow);
  }

  function drawMedia(R, e, c) {
    const n = e.node, P = e.P;
    if (!P.mediaName || !R.env.getFrame) return;
    const mc = G.mediaClip(R.clip, n);
    const lt = Math.max(0, R.clip.start + R.t - mc.start);
    let frame = null;
    try { frame = R.env.getFrame(mc, G.sourceTimeOf(mc, lt), { clip: mc, localT: lt }); } catch { frame = null; }
    if (!frame || !frame.image) { R.pending = true; return; }
    const box = G.contentBox(n, P);
    const fw = frame.width || frame.image.width, fh = frame.height || frame.image.height;
    let sx = 0, sy = 0, sw = fw, sh = fh;
    if (frame.region) { sx = 0; sy = 0; sw = frame.image.width; sh = frame.image.height; }
    let dx = box.x, dy = box.y, dw = box.w, dh = box.h;
    const fit = P.fit || 'cover';
    if (fit === 'cover') { const k = Math.max(dw / sw, dh / sh); const cw = dw / k, ch = dh / k; sx += (sw - cw) / 2; sy += (sh - ch) / 2; sw = cw; sh = ch; }
    else if (fit === 'contain') { const k = Math.min(dw / sw, dh / sh); const nw = sw * k, nh = sh * k; dx += (dw - nw) / 2; dy += (dh - nh) / 2; dw = nw; dh = nh; }
    c.save();
    const r = fin(P.radius);
    if (r > 0.5) { c.beginPath(); c.roundRect(box.x, box.y, box.w, box.h, Math.min(r, box.w / 2, box.h / 2)); c.clip(); }
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(frame.image, sx, sy, Math.max(1, sw), Math.max(1, sh), dx, dy, dw, dh);
    c.restore();
    if (P.stroke && fin(P.strokeWidth) > 0) { c.beginPath(); c.roundRect(box.x, box.y, box.w, box.h, Math.min(r, box.w / 2, box.h / 2)); c.strokeStyle = colorCss(P.stroke); c.lineWidth = fin(P.strokeWidth); c.stroke(); }
  }

  /** Partículas: cada uma é função pura de (índice, semente, t). Campo estável desde o primeiro quadro em loop. */
  function drawParticles(R, e, c) {
    const P = e.P, E = P.emitter || {};
    const count = Math.round(clamp(fin(E.count, 120), 1, G.LIMITS.particles));
    const seed = fin(E.seed, 7) + fin(R.graph.seed, 1) * 101;
    const life = Math.max(0.05, fin(E.life, 4)), t = e.localT;
    const w = fin(E.w, 600), h = fin(E.h, 400);
    const colors = E.colors && E.colors.length ? E.colors : [typeof P.fill === 'string' ? P.fill : '#ffffff'];
    const shape = E.shape || 'soft', size0 = fin(E.size, 3), speed = fin(E.speed, 30), spread = (fin(E.spread, 360) * Math.PI) / 180, ang0 = ((fin(E.angle, -90)) * Math.PI) / 180;
    const grav = fin(E.gravity), drag = fin(E.drag), turb = fin(E.turbulence), freq = fin(E.frequency, 0.3), fade = clamp(fin(E.fade, 0.3), 0, 1), loop = E.loop !== false;
    const rate = clamp(fin(E.rate, 1), 0, 1), burst = E.burst !== undefined ? fin(E.burst, -1) : -1;
    const active = Math.round(count * rate);
    for (let i = 0; i < active; i++) {
      const h1 = hash01(i, seed), h2 = hash01(i + 7919, seed), h3 = hash01(i + 104729, seed), h4 = hash01(i + 1299709, seed), h5 = hash01(i + 15485863, seed);
      const li = life * (1 - fin(E.lifeJitter, 0.4) * h4);
      let age;
      if (burst >= 0) age = t - burst;
      else if (loop) age = (((t + h1 * li * 4) % li) + li) % li;
      else age = t - h1 * Math.max(0.01, (R.clip.duration || 4) * 0.6);
      if (age < 0 || age >= li) continue;
      const u = age / li;
      let px, py;
      switch (E.emit || 'box') {
        case 'point': px = 0; py = 0; break;
        case 'ring': { const a = h2 * Math.PI * 2; px = Math.cos(a) * w / 2; py = Math.sin(a) * h / 2; break; }
        case 'line': px = (h2 - 0.5) * w; py = 0; break;
        default: px = (h2 - 0.5) * w; py = (h3 - 0.5) * h;
      }
      const a = ang0 + (h5 - 0.5) * spread;
      const v = speed * (1 - fin(E.speedJitter, 0.5) * h3);
      const travel = drag > 0 ? (1 - Math.exp(-drag * age)) / drag : age;
      px += Math.cos(a) * v * travel; py += Math.sin(a) * v * travel + 0.5 * grav * age * age;
      if (turb) { px += smoothNoise(age * freq + h1 * 10, seed + i, 0) * turb; py += smoothNoise(age * freq + h2 * 10, seed + i, 1) * turb; }
      const depthK = 1 - clamp(fin(E.depth, 0), 0, 1) * h4 * 0.7;
      let alpha = fin(E.opacity, 0.8) * depthK;
      if (u < 0.12) alpha *= u / 0.12;
      if (fade > 0 && u > 1 - fade) alpha *= (1 - u) / fade;
      if (fin(E.twinkle)) alpha *= 1 - fin(E.twinkle) * (0.5 + 0.5 * Math.sin((t * (2 + h2 * 5) + h3 * 9) * Math.PI));
      if (alpha <= 0.003) continue;
      const sz = Math.max(0.2, size0 * (1 - fin(E.sizeJitter, 0.6) * h2) * depthK * (1 + fin(E.grow) * u));
      const col = colors[Math.floor(h3 * colors.length) % colors.length];
      c.globalAlpha = alpha * e.alphaSelf;
      if (shape === 'soft') {
        const g = c.createRadialGradient(px, py, 0, px, py, sz * 2);
        g.addColorStop(0, colorCss(col)); g.addColorStop(0.35, colorCss(col, 0.55)); g.addColorStop(1, colorCss(col, 0));
        c.fillStyle = g; c.fillRect(px - sz * 2, py - sz * 2, sz * 4, sz * 4);
      } else if (shape === 'spark') {
        c.strokeStyle = colorCss(col); c.lineWidth = Math.max(0.5, sz * 0.4); c.lineCap = 'round';
        const vx = Math.cos(a) * v, vy = Math.sin(a) * v + grav * age, k = 0.06;
        c.beginPath(); c.moveTo(px, py); c.lineTo(px - vx * k, py - vy * k); c.stroke();
      } else {
        c.fillStyle = colorCss(col);
        c.beginPath();
        if (shape === 'square') c.rect(px - sz, py - sz, sz * 2, sz * 2);
        else if (shape === 'ring') { c.strokeStyle = colorCss(col); c.lineWidth = Math.max(0.5, sz * 0.3); c.arc(px, py, sz, 0, Math.PI * 2); c.stroke(); continue; }
        else c.arc(px, py, sz, 0, Math.PI * 2);
        c.fill();
      }
    }
    c.globalAlpha = 1;
  }

  /** Raios de luz volumétricos (fachos a partir da origem do nó), com tremulação determinística. */
  function drawRays(R, e, c) {
    const P = e.P, Y = P.rays || {};
    const count = Math.round(clamp(fin(Y.count, 9), 1, 64)), len = fin(Y.length, 900), spread = (fin(Y.spread, 70) * Math.PI) / 180;
    const base = ((fin(Y.angle, -90)) * Math.PI) / 180, width = fin(Y.width, 60), seed = fin(Y.seed, 5), inten = fin(Y.intensity, 0.6);
    const col = Y.color || (typeof P.fill === 'string' ? P.fill : '#ffffff');
    for (let i = 0; i < count; i++) {
      const h = hash01(i, seed), a = base + (count === 1 ? 0 : (i / (count - 1) - 0.5) * spread) + (h - 0.5) * 0.08;
      const flick = 0.65 + 0.35 * (0.5 + 0.5 * smoothNoise(e.localT * fin(Y.flicker, 0.6), seed + i, 0));
      const L = len * (0.65 + 0.35 * hash01(i + 31, seed)), w = width * (0.6 + 0.8 * hash01(i + 77, seed));
      const ex = Math.cos(a) * L, ey = Math.sin(a) * L, nx = -Math.sin(a) * w / 2, ny = Math.cos(a) * w / 2;
      const g = c.createLinearGradient(0, 0, ex, ey);
      g.addColorStop(0, colorCss(col, inten * flick)); g.addColorStop(0.55, colorCss(col, inten * flick * 0.25)); g.addColorStop(1, colorCss(col, 0));
      c.fillStyle = g;
      c.beginPath(); c.moveTo(nx * 0.08, ny * 0.08); c.lineTo(ex + nx, ey + ny); c.lineTo(ex - nx, ey - ny); c.lineTo(-nx * 0.08, -ny * 0.08); c.closePath(); c.fill();
    }
  }

  /* ------------------------------------------------------------------ máscara, luz, efeitos */

  function maskGeometry(P) {
    const m = P.mask;
    if (!m) return null;
    const mm = { ...m };
    for (const k of ['x', 'y', 'w', 'h', 'radius', 'feather', 'rotation']) { const v = P[`mask.${k}`]; if (v !== undefined) mm[k] = v; }
    if (P.mask && typeof P.mask === 'object') for (const k of ['x', 'y', 'w', 'h', 'radius', 'feather', 'rotation']) if (P.mask[k] !== undefined && mm[k] === undefined) mm[k] = P.mask[k];
    const w = fin(mm.w, 200), h = fin(mm.h, 200), x = fin(mm.x), y = fin(mm.y);
    let subs;
    if (mm.shape === 'path') subs = mm.d ? G.parsePathData(mm.d) : mm.points ? [{ pts: mm.points, closed: true }] : [];
    else if (mm.shape === 'ellipse') { subs = [{ pts: [], closed: true }]; const n = 96; for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; subs[0].pts.push([Math.cos(a) * w / 2, Math.sin(a) * h / 2]); } }
    else { const r = Math.min(fin(mm.radius), w / 2, h / 2); subs = [{ pts: rr(-w / 2, -h / 2, w, h, r), closed: true }]; }
    const rot = (fin(mm.rotation) * Math.PI) / 180, cs = Math.cos(rot), sn = Math.sin(rot);
    subs = subs.map(s => ({ closed: true, pts: s.pts.map(p => mm.shape === 'path' ? p : [x + p[0] * cs - p[1] * sn, y + p[0] * sn + p[1] * cs]) }));
    return { subs, feather: fin(mm.feather), invert: Boolean(mm.invert) };
  }
  function rr(x, y, w, h, r) {
    if (r < 0.5) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
    const out = [], seg = 8;
    const corner = (cx, cy, a0) => { for (let k = 0; k <= seg; k++) { const a = a0 + (k / seg) * (Math.PI / 2); out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]); } };
    corner(x + w - r, y + r, -Math.PI / 2); corner(x + w - r, y + h - r, 0); corner(x + r, y + h - r, Math.PI / 2); corner(x + r, y + r, Math.PI);
    return out;
  }
  /** Aplica a máscara vetorial (coordenadas locais do nó) sobre a camada c, com a transformação T local→camada. */
  function applyMask(R, c, cv, M, T) {
    const { cv: mcv, c: mc } = scratch(R, `mask${R.level}`, cv.width, cv.height);
    setT(mc, T);
    if (M.feather > 0.2) mc.filter = `blur(${(M.feather * ascale(T)).toFixed(2)}px)`;
    tracePolys(mc, M.subs);
    mc.fillStyle = '#fff'; mc.fill();
    mc.filter = 'none';
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = M.invert ? 'destination-out' : 'destination-in';
    c.drawImage(mcv, 0, 0);
    c.restore();
  }

  /** Sombreamento plano do material sob as luzes da cena (difusa + especular em gradiente pelos cantos). */
  function lightPlane(R, e, c, box, corners3d) {
    const mat = e.P.material;
    if (!mat || !mat.lit) return;
    const lights = R.graph.lights && R.graph.lights.length ? R.graph.lights : [{ type: 'ambient', intensity: 0.55, color: '#ffffff' }, { type: 'directional', x: -500, y: -600, z: -2200, intensity: 0.6, color: '#ffffff' }];
    const W = e.world;
    let nrm = G.apply([W[0], W[1], W[2], 0, W[4], W[5], W[6], 0, W[8], W[9], W[10], 0], 0, 0, -1);
    const ln = Math.hypot(...nrm) || 1; nrm = nrm.map(v => v / ln);
    const center = apply(W, box.x + box.w / 2, box.y + box.h / 2, 0);
    const cam = R.ev.camera;
    const toCam = [cam.pos[0] - center[0], cam.pos[1] - center[1], cam.pos[2] - center[2]];
    if (nrm[0] * toCam[0] + nrm[1] * toCam[1] + nrm[2] * toCam[2] < 0) nrm = nrm.map(v => -v);
    let r = 0, g = 0, b = 0;
    const rough = clamp(fin(mat.roughness, 0.55), 0, 1), metal = clamp(fin(mat.metalness, 0), 0, 1), emis = clamp(fin(mat.emissive, 0), 0, 4);
    const specAt = [];
    for (const L of lights) {
      const col = parseColor(L.color || '#ffffff'), I = fin(L.intensity, 1);
      if (L.type === 'ambient') { r += (col[0] / 255) * I; g += (col[1] / 255) * I; b += (col[2] / 255) * I; continue; }
      const lp = [fin(L.x, -600), fin(L.y, -700), fin(L.z, -900)];
      const dir = L.type === 'point' ? [lp[0] - center[0], lp[1] - center[1], lp[2] - center[2]] : [-lp[0] + R.W / 2, -lp[1] + R.H / 2, -lp[2]].map(v => -v);
      const dl = Math.hypot(...dir) || 1, d = dir.map(v => v / dl);
      const fall = L.type === 'point' ? clamp(1 / (1 + (dl / Math.max(200, fin(L.range, 2400))) ** 2), 0, 1) : 1;
      const diff = Math.max(0, d[0] * nrm[0] + d[1] * nrm[1] + d[2] * nrm[2]) * I * fall;
      r += (col[0] / 255) * diff; g += (col[1] / 255) * diff; b += (col[2] / 255) * diff;
      // especular nos 4 cantos (vista muda pelo plano): vira gradiente de brilho que corre quando o cartão gira
      corners3d.forEach((p, i) => {
        const v = [cam.pos[0] - p[0], cam.pos[1] - p[1], cam.pos[2] - p[2]], vl = Math.hypot(...v) || 1;
        const hv = [d[0] + v[0] / vl, d[1] + v[1] / vl, d[2] + v[2] / vl], hl = Math.hypot(...hv) || 1;
        const ndh = Math.max(0, (hv[0] * nrm[0] + hv[1] * nrm[1] + hv[2] * nrm[2]) / hl);
        const shin = 4 + (1 - rough) * 120;
        specAt[i] = (specAt[i] || 0) + Math.pow(ndh, shin) * I * fall * (0.15 + (1 - rough) * 0.85) * (0.5 + metal * 0.8);
      });
    }
    const mixE = k => k + (1 - k) * clamp(emis, 0, 1);
    const sr = mixE(clamp(r, 0, 2)), sg = mixE(clamp(g, 0, 2)), sb = mixE(clamp(b, 0, 2));
    // multiplica a cor da luz numa cópia e recorta pelo alpha original (multiply sozinho pintaria fora da forma)
    const cv = c.canvas, T = getBase(c);
    const { cv: lcv, c: lc } = scratch(R, `light${R.level}`, cv.width, cv.height);
    lc.drawImage(cv, 0, 0);
    lc.globalCompositeOperation = 'multiply';
    lc.fillStyle = `rgb(${Math.round(255 * Math.min(1, sr))},${Math.round(255 * Math.min(1, sg))},${Math.round(255 * Math.min(1, sb))})`;
    lc.fillRect(0, 0, cv.width, cv.height);
    lc.globalCompositeOperation = 'destination-in';
    lc.drawImage(cv, 0, 0);
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'copy'; c.drawImage(lcv, 0, 0); c.restore();
    setT(c, T);
    // brilho > 1 (luz forte) clareia por adição, sem estourar o alpha
    const over = Math.max(0, Math.max(sr, sg, sb) - 1);
    if (over > 0.01) { c.save(); c.globalCompositeOperation = 'source-atop'; c.fillStyle = `rgba(255,255,255,${clamp(over * 0.35, 0, 0.6).toFixed(3)})`; c.fillRect(box.x, box.y, box.w, box.h); c.restore(); }
    if (specAt.length) {
      const pts = [[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]];
      let lo = 0, hi = 0;
      specAt.forEach((v, i) => { if (v < specAt[lo]) lo = i; if (v > specAt[hi]) hi = i; });
      if (specAt[hi] > 0.01) {
        const gr = c.createLinearGradient(pts[lo][0], pts[lo][1], pts[hi][0], pts[hi][1]);
        gr.addColorStop(0, `rgba(255,255,255,${clamp(specAt[lo], 0, 1).toFixed(3)})`);
        gr.addColorStop(1, `rgba(255,255,255,${clamp(specAt[hi], 0, 1).toFixed(3)})`);
        c.save(); c.globalCompositeOperation = 'source-atop'; c.fillStyle = gr; c.fillRect(box.x, box.y, box.w, box.h); c.restore();
      }
    }
  }

  function filterOf(fx, k) {
    const a = fin(fx.amount, 50);
    switch (fx.type) {
      case 'blur': return `blur(${(a * 0.3 * k).toFixed(2)}px)`;
      case 'brightness': return `brightness(${(a / 50).toFixed(3)})`;
      case 'contrast': return `contrast(${(a / 50).toFixed(3)})`;
      case 'saturate': return `saturate(${(a / 50).toFixed(3)})`;
      case 'hue': return `hue-rotate(${Math.round(a * 3.6)}deg)`;
      case 'grayscale': return `grayscale(${(a / 100).toFixed(3)})`;
      case 'sepia': return `sepia(${(a / 100).toFixed(3)})`;
      case 'invert': return `invert(${(a / 100).toFixed(3)})`;
    }
    return '';
  }

  /** Efeitos de pixel e ópticos na camada (região da caixa em px de destino), na ordem da pilha. */
  function applyLayerEffects(R, cv, c, effects, bbox, k) {
    if (!effects || !effects.length) return;
    const x0 = Math.max(0, Math.floor(bbox.x0)), y0 = Math.max(0, Math.floor(bbox.y0));
    const x1 = Math.min(cv.width, Math.ceil(bbox.x1)), y1 = Math.min(cv.height, Math.ceil(bbox.y1));
    if (x1 - x0 < 2 || y1 - y0 < 2) return;
    let pendingFilter = [];
    const flushFilter = () => {
      if (!pendingFilter.length) return;
      const { cv: tcv, c: tc } = scratch(R, `fxtmp${R.level}`, cv.width, cv.height);
      tc.filter = pendingFilter.join(' ');
      tc.drawImage(cv, 0, 0);
      tc.filter = 'none';
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'copy'; c.drawImage(tcv, 0, 0); c.restore();
      pendingFilter = [];
    };
    for (const fx of effects) {
      if (!fx || fx.enabled === false) continue;
      if (G.FILTER_FX.includes(fx.type)) { pendingFilter.push(filterOf(fx, k)); continue; }
      flushFilter();
      if (fx.type === 'directional-blur') {
        const { cv: tcv, c: tc } = scratch(R, `fxtmp${R.level}`, cv.width, cv.height);
        const ang = (fin(fx.params?.angle, 0) * Math.PI) / 180, len = fin(fx.params?.length, fx.amount * 0.6) * k, n = Math.max(4, Math.min(24, Math.ceil(len / 3)));
        tc.globalCompositeOperation = 'lighter';
        tc.globalAlpha = 1 / n;
        for (let i = 0; i < n; i++) { const s = (i / (n - 1) - 0.5) * len; tc.drawImage(cv, Math.cos(ang) * s, Math.sin(ang) * s); }
        c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'copy'; c.drawImage(tcv, 0, 0); c.restore();
        continue;
      }
      if (G.COMPOSITE_FX.includes(fx.type)) continue; // glow/shadow entram na composição
      if (fx.type === 'bloom' || fx.type === 'halation') { layerBloom(R, cv, c, fx, x0, y0, x1, y1, k); continue; }
      const img = c.getImageData(x0, y0, x1 - x0, y1 - y0);
      if (G.OPTICAL_FX.includes(fx.type)) {
        const ox = opticalFx();
        if (ox) ox.applyEffectsToImageData(img, [{ id: 'mg', type: fx.type, amount: fx.amount, params: fx.params || {} }], { frameTime: R.clip.start + R.t, fps: R.fps, scale: k, interactive: Boolean(R.env.interactive) });
      } else pixelFx(img, fx, R.t, k);
      c.putImageData(img, x0, y0);
    }
    flushFilter();
  }

  /**
   * Bloom/halação de camada com alfa correto: as altas luzes viram uma camada própria (alfa = excesso sobre o
   * limiar), desfocada em duas escalas e somada (lighter) na camada, inclusive na margem transparente. O bloom do
   * quadro (optical-fx) pressupõe imagem opaca e não espalharia luz para fora da forma.
   */
  function layerBloom(R, cv, c, fx, x0, y0, x1, y1, k) {
    const P = fx.params || {}, halation = fx.type === 'halation';
    const amt = clamp(fin(fx.amount, 35) / 100, 0, 1.5);
    if (amt < 0.002) return;
    const th = clamp(fin(P.threshold, halation ? 0.55 : 0.6), 0.02, 0.98);
    const tint = parseColor(P.tint || P.color || (halation ? '#ff3b1f' : '#ffffff'));
    const desat = halation ? 1 : clamp(fin(P.desaturate, 0.2), 0, 1);
    const w = x1 - x0, h = y1 - y0;
    const src = c.getImageData(x0, y0, w, h).data;
    const { cv: hcv, c: hc } = scratchR(R, `bloom${R.level}`, w, h);
    hc.clearRect(0, 0, hcv.width, hcv.height);
    const out = hc.createImageData(w, h), d = out.data;
    let any = false;
    for (let i = 0; i < src.length; i += 4) {
      const a = src[i + 3];
      if (a < 4) continue;
      const r = src[i] / 255, g = src[i + 1] / 255, b = src[i + 2] / 255;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (lum <= th) continue;
      const ex = Math.pow((lum - th) / (1 - th), 1.15);
      const mr = halation ? 1 : r + (lum - r) * desat, mg = halation ? 1 : g + (lum - g) * desat, mb = halation ? 1 : b + (lum - b) * desat;
      d[i] = Math.min(255, mr * tint[0]); d[i + 1] = Math.min(255, mg * tint[1]); d[i + 2] = Math.min(255, mb * tint[2]);
      d[i + 3] = Math.min(255, a * ex);
      any = true;
    }
    if (!any) return;
    hc.putImageData(out, 0, 0);
    const rad = Math.max(1, fin(P.radius, halation ? 14 : 22) * k);
    const a0 = c.globalAlpha;
    c.save();
    c.globalAlpha = clamp(amt * 0.7, 0, 1);
    blitBlurred(c, hcv, { x: 0, y: 0, w, h }, x0, y0, rad * 0.35, 'lighter', R);
    c.globalAlpha = clamp(amt * (halation ? 1.1 : 0.9), 0, 1);
    blitBlurred(c, hcv, { x: 0, y: 0, w, h }, x0, y0, rad, 'lighter', R);
    c.restore();
    c.globalAlpha = a0;
  }

  function pixelFx(img, fx, t, k) {
    const d = img.data, w = img.width, h = img.height, P = fx.params || {}, a = fin(fx.amount, 50) / 100;
    if (fx.type === 'gradient-map') {
      const stops = P.stops && P.stops.length >= 2 ? P.stops : [[0, '#0b0b12'], [0.5, '#c2185b'], [1, '#ffd180']];
      const lut = new Uint8ClampedArray(256 * 3);
      for (let i = 0; i < 256; i++) {
        const v = i / 255; let j = 0; while (j < stops.length - 2 && v > stops[j + 1][0]) j++;
        const A = stops[j], B = stops[j + 1], u = clamp((v - A[0]) / Math.max(1e-6, B[0] - A[0]), 0, 1);
        const ca = parseColor(A[1]), cb = parseColor(B[1]);
        lut[i * 3] = ca[0] + (cb[0] - ca[0]) * u; lut[i * 3 + 1] = ca[1] + (cb[1] - ca[1]) * u; lut[i * 3 + 2] = ca[2] + (cb[2] - ca[2]) * u;
      }
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        const l = Math.round(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
        d[i] += (lut[l * 3] - d[i]) * a; d[i + 1] += (lut[l * 3 + 1] - d[i + 1]) * a; d[i + 2] += (lut[l * 3 + 2] - d[i + 2]) * a;
      }
      return;
    }
    if (fx.type === 'posterize') {
      const lv = Math.max(2, Math.round(fin(P.levels, 5)));
      for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = Math.round(Math.round((d[i + c] / 255) * (lv - 1)) / (lv - 1) * 255);
      return;
    }
    const src = new Uint8ClampedArray(d);
    const sample = (x, y, o) => { x = clamp(Math.round(x), 0, w - 1); y = clamp(Math.round(y), 0, h - 1); return src[(y * w + x) * 4 + o]; };
    if (fx.type === 'displace') {
      const amp = fin(P.amount, fx.amount * 0.4) * k, fr = fin(P.frequency, 3), sp = fin(P.speed, 1), mode = P.mode || 'wave';
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let dx, dy;
        if (mode === 'ripple') { const cx = x - w / 2, cy = y - h / 2, r = Math.hypot(cx, cy) || 1, s = Math.sin(r / Math.max(4, (w / fr) / 6) - t * sp * 6) * amp; dx = (cx / r) * s; dy = (cy / r) * s; }
        else if (mode === 'noise') { dx = smoothNoise(y / h * fr + t * sp, 11, 0) * amp; dy = smoothNoise(x / w * fr + t * sp, 13, 1) * amp; }
        else { dx = Math.sin((y / h) * fr * Math.PI * 2 + t * sp * 4) * amp; dy = Math.sin((x / w) * fr * Math.PI * 2 + t * sp * 3) * amp * 0.5; }
        const i = (y * w + x) * 4;
        for (let o = 0; o < 4; o++) d[i + o] = sample(x + dx, y + dy, o);
      }
      return;
    }
    if (fx.type === 'glitch') {
      const rate = fin(P.rate, 8), seed = fin(P.seed, 3), slot = Math.floor(t * rate);
      const on = hash01(slot, seed) < 0.35 + a * 0.5;
      if (!on) return;
      const bands = 3 + Math.floor(hash01(slot + 1, seed) * 6);
      for (let b = 0; b < bands; b++) {
        const y0 = Math.floor(hash01(slot * 31 + b, seed) * h), bh = Math.max(2, Math.floor(hash01(slot * 17 + b, seed) * h * 0.12)), sh = Math.round((hash01(slot * 13 + b, seed) - 0.5) * w * 0.12 * a);
        for (let y = y0; y < Math.min(h, y0 + bh); y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; for (let o = 0; o < 4; o++) d[i + o] = sample(x - sh, y, o); }
      }
      const split = Math.round(fin(P.shift, 6) * a * k);
      if (split) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = sample(x + split, y, 0); d[i + 2] = sample(x - split, y, 2); }
    }
  }

  /* ------------------------------------------------------------------ sombra e brilho (composição) */

  /**
   * Silhueta tingida do nó (o que draw() pinta, recolorido), para sombra projetada e halo de brilho. Desenhada
   * num canvas auxiliar e composta com blur — mesmo resultado no Chromium e no Skia do export (shadowBlur com
   * conteúdo fora da tela é descartado por alguns rasterizadores).
   */
  function tintedSilhouette(R, T, draw, color, rg) {
    const { cv, c } = scratchR(R, `sil${R.level}`, rg.w, rg.h);
    draw(c, amul([1, 0, 0, 1, -rg.x, -rg.y], T));
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = 'source-in';
    c.fillStyle = color;
    c.fillRect(0, 0, rg.w, rg.h);
    c.globalCompositeOperation = 'source-over';
    return cv;
  }
  /**
   * Copia o retângulo sr de src para (dx, dy) em c (px do canvas de c), com blur opcional. Blur grande: reduz,
   * desfoca na resolução menor e amplia (custo cai com o quadrado do fator; um blur largo não tem detalhe fino a
   * perder). Mesmo caminho no navegador e no export.
   */
  function blitBlurred(c, src, sr, dx, dy, blurPx, comp, R) {
    if (sr.w <= 0 || sr.h <= 0) return;
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (comp) c.globalCompositeOperation = comp;
    if (blurPx > 10 && R) {
      const s = Math.min(8, blurPx / 5), pad = Math.ceil((blurPx * 2.5) / s);
      const iw = Math.max(1, Math.ceil(sr.w / s)), ih = Math.max(1, Math.ceil(sr.h / s));
      const sw = iw + pad * 2, sh = ih + pad * 2;
      const a = scratchR(R, 'blurA', sw, sh), b = scratchR(R, 'blurB', sw, sh);
      a.c.imageSmoothingEnabled = true; a.c.imageSmoothingQuality = 'medium';
      a.c.drawImage(src, sr.x, sr.y, sr.w, sr.h, pad, pad, iw, ih);
      b.c.filter = `blur(${(blurPx / s).toFixed(2)}px)`;
      b.c.drawImage(a.cv, 0, 0);
      b.c.filter = 'none';
      c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'medium';
      c.drawImage(b.cv, 0, 0, sw, sh, dx - pad * s, dy - pad * s, sw * s, sh * s);
    } else {
      // recorte no destino: limita a camada temporária que o filtro aloca
      if (blurPx > 0.3) { c.beginPath(); c.rect(dx - blurPx * 3, dy - blurPx * 3, sr.w + blurPx * 6, sr.h + blurPx * 6); c.clip(); c.filter = `blur(${blurPx.toFixed(2)}px)`; }
      c.drawImage(src, sr.x, sr.y, sr.w, sr.h, dx, dy, sr.w, sr.h);
    }
    c.restore();
  }
  /** Margem (px de destino) que sombra e brilho do nó ocupam além do conteúdo. */
  function fxMargin(P, devK) {
    let m = 0;
    if (P.shadow) m = Math.max(m, fin(P.shadow.blur, 24) * 1.6 + Math.hypot(fin(P.shadow.x), fin(P.shadow.y, 12)) + (P.shadow.auto ? 60 + Math.max(0, -fin(P.z)) * 0.7 : 0));
    if (P.glow) m = Math.max(m, fin(P.glow.size, 20) * (fin(P.glow.strength, 1) > 2 ? 2.2 : 1) * 3);
    for (const f of P.effects || []) {
      if (!f || f.enabled === false) continue;
      if (f.type === 'glow') m = Math.max(m, fin(f.params?.size, f.amount * 0.5) * 3);
      if (f.type === 'shadow') m = Math.max(m, fin(f.params?.blur, f.amount * 0.6) * 1.6 + Math.hypot(fin(f.params?.x), fin(f.params?.y, f.amount * 0.25)));
    }
    return m * devK;
  }
  /** Margem dos efeitos que espalham pixels dentro da própria camada (blur, desfoque direcional, deslocamento). */
  function layerFxMargin(P, devK) {
    let m = 0;
    for (const f of P.effects || []) {
      if (!f || f.enabled === false) continue;
      if (f.type === 'blur') m = Math.max(m, fin(f.amount, 50) * 0.9);
      if (f.type === 'directional-blur') m = Math.max(m, fin(f.params?.length, f.amount * 0.6));
      if (f.type === 'displace') m = Math.max(m, fin(f.params?.amount, f.amount * 0.4));
      if (f.type === 'bloom' || f.type === 'halation') m = Math.max(m, fin(f.params?.radius, f.type === 'halation' ? 14 : 22) * 2.6);
    }
    return m * devK;
  }
  /** Retângulo inteiro (px do canvas cv) que cobre b + margem, recortado ao canvas. */
  function regionOf(cv, b, margin) {
    const x0 = Math.max(0, Math.floor(b.x0 - margin)), y0 = Math.max(0, Math.floor(b.y0 - margin));
    const x1 = Math.min(cv.width, Math.ceil(b.x1 + margin)), y1 = Math.min(cv.height, Math.ceil(b.y1 + margin));
    return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }
  function compositeExtras(R, e, c, T, draw, devK, rg) {
    const P = e.P;
    const fx = (P.effects || []).filter(f => f && f.enabled !== false);
    const shadows = [];
    if (P.shadow) shadows.push({ kind: 'shadow', ...P.shadow });
    for (const f of fx) if (f.type === 'shadow') shadows.push({ kind: 'shadow', color: f.params?.color || '#000000', blur: fin(f.params?.blur, f.amount * 0.6), x: fin(f.params?.x, 0), y: fin(f.params?.y, f.amount * 0.25), opacity: fin(f.params?.opacity, 0.5) });
    const whole = { x: 0, y: 0, w: rg.w, h: rg.h };
    for (const s of shadows) {
      let ox = fin(s.x, 0), oy = fin(s.y, 12);
      if (s.auto) { const L = keyLightDir(R); const dist = fin(s.distance, 28) + Math.max(0, -fin(P.z)) * 0.35; ox = -L[0] * dist; oy = -L[1] * dist; }
      const blur = fin(s.blur, 24) + (s.auto ? Math.max(0, -fin(P.z)) * 0.25 : 0);
      const sil = tintedSilhouette(R, T, draw, colorCss(s.color || '#000000', clamp(fin(s.opacity, 0.45), 0, 1)), rg);
      blitBlurred(c, sil, whole, rg.x + ox * devK, rg.y + oy * devK, blur * devK * 0.5, null, R);
    }
    const glows = [];
    if (P.glow) glows.push(P.glow);
    for (const f of fx) if (f.type === 'glow') glows.push({ color: f.params?.color, size: fin(f.params?.size, f.amount * 0.5), strength: fin(f.params?.strength, 1) });
    return glows.map(g => () => {
      const strength = clamp(fin(g.strength, 1), 0, 4);
      const sil = tintedSilhouette(R, T, draw, colorCss(g.color || (typeof P.fill === 'string' ? P.fill : '#ffffff'), 1), rg);
      // duas escalas (núcleo + halo largo), intensidade pela força: brilho suave, não um contorno duro
      const size = fin(g.size, 20) * devK;
      const a0 = c.globalAlpha;
      c.globalAlpha = a0 * clamp(strength * 0.55, 0, 1);
      blitBlurred(c, sil, whole, rg.x, rg.y, size * 0.35, 'lighter', R);
      c.globalAlpha = a0 * clamp(strength * 0.45, 0, 1);
      blitBlurred(c, sil, whole, rg.x, rg.y, size, 'lighter', R);
      if (strength > 2) blitBlurred(c, sil, whole, rg.x, rg.y, size * 2.2, 'lighter', R);
      c.globalAlpha = a0;
    });
  }
  function keyLightDir(R) {
    const L = (R.graph.lights || []).find(l => l.type !== 'ambient');
    const p = L ? [fin(L.x, -600) - R.W / 2, fin(L.y, -700) - R.H / 2] : [-0.55, -0.83];
    const l = Math.hypot(p[0], p[1]) || 1;
    return [p[0] / l, p[1] / l];
  }

  /* ------------------------------------------------------------------ projeção */

  function needsIso(e) {
    const P = e.P, n = e.node;
    if (P.mask || P.matte || (P.material && P.material.lit) || P.backdrop) return true;
    if ((P.effects || []).some(f => f && f.enabled !== false && !G.COMPOSITE_FX.includes(f.type) && (n.type === 'group' || !G.FILTER_FX.includes(f.type)))) return true;
    if (n.type === 'group' && (P.isolate || (P.blend && P.blend !== 'normal') || P.clip || P.shadow || P.glow || (P.effects || []).length)) return true;
    return false;
  }

  /** Mapeamento do plano local do nó para o destino: afim (6 coef.) ou quad projetado (cantos em px de destino). */
  function mapping(R, e, box) {
    const view = R.view;
    const M = view.pre ? mul(view.pre, e.world) : e.world;
    const cam = view.camera;
    if (!cam || (cam.identity && !is3dMatrix(M))) {
      // ortográfico: a parte afim da matriz (giros X/Y viram achatamento — "collapse" de grupo isolado)
      return { mode: 'affine', A: amul(view.base, [M[0], M[4], M[1], M[5], M[3], M[7]]), M };
    }
    const P0 = apply(M, box.x, box.y, 0), P1 = apply(M, box.x + box.w, box.y, 0), P2 = apply(M, box.x + box.w, box.y + box.h, 0), P3 = apply(M, box.x, box.y + box.h, 0);
    const c = [P0, P1, P2, P3].map(p => cam.project(p));
    if (c.some(p => p.z < cam.near)) return null;
    const zs = c.map(p => p.z), zavg = (zs[0] + zs[1] + zs[2] + zs[3]) / 4;
    const depth = cam.project(apply(M, box.x + box.w / 2, box.y + box.h / 2, 0)).z;
    if (Math.max(...zs) - Math.min(...zs) < zavg * 2e-4 || box.w < 1e-6 || box.h < 1e-6) {
      // plano paralelo à tela: afim exata pela projeção de três pontos
      const o = cam.project(apply(M, 0, 0, 0)), ux = cam.project(apply(M, 1, 0, 0)), uy = cam.project(apply(M, 0, 1, 0));
      return { mode: 'affine', A: amul(view.base, [ux.x - o.x, ux.y - o.y, uy.x - o.x, uy.y - o.y, o.x, o.y]), M, depth, k: o.k, corners3d: [P0, P1, P2, P3] };
    }
    return { mode: 'proj', corners: c.map(p => aapply(view.base, p.x, p.y)), M, depth, k: zavg > 0 ? cam.zoom / zavg : 1, corners3d: [P0, P1, P2, P3] };
  }

  /** Homografia do quadrado unitário para o quad (Heckbert). */
  function squareToQuad(q) {
    const [x0, y0] = q[0], [x1, y1] = q[1], [x2, y2] = q[2], [x3, y3] = q[3];
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2, sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
    let g = 0, h = 0;
    if (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9) { const den = dx1 * dy2 - dx2 * dy1; g = (sx * dy2 - dx2 * sy) / den; h = (dx1 * sy - sx * dy1) / den; }
    return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1];
  }
  function inv3(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-14) return null;
    return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
  }

  let warpBuf = null;
  /** Projeta o canvas de conteúdo (região sw×sh com margem pad) no quad de destino. Exato (por pixel) ou malha rápida. */
  function warp(R, src, sw, sh, pad, quad, dst, dc) {
    const fast = Boolean(R.env.interactive) && R.fastWarp !== false;
    const x0 = Math.max(0, Math.floor(Math.min(...quad.map(p => p[0])))), y0 = Math.max(0, Math.floor(Math.min(...quad.map(p => p[1]))));
    const x1 = Math.min(dst.width, Math.ceil(Math.max(...quad.map(p => p[0])))), y1 = Math.min(dst.height, Math.ceil(Math.max(...quad.map(p => p[1]))));
    if (x1 - x0 < 1 || y1 - y0 < 1) return;
    // o quad cobre a região de conteúdo; a margem transparente (pad) suaviza a borda
    const fullW = sw + pad * 2, fullH = sh + pad * 2;
    const H = squareToQuad(quad);
    if (fast) {
      const N = 10;
      const P = (u, v) => { const X = H[0] * u + H[1] * v + H[2], Y = H[3] * u + H[4] * v + H[5], Z = H[6] * u + H[7] * v + H[8]; return [X / Z, Y / Z]; };
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
        const u0 = i / N, v0 = j / N, u1 = (i + 1) / N, v1 = (j + 1) / N;
        const a = P(u0, v0), b = P(u1, v0), c = P(u1, v1), d = P(u0, v1);
        tri(dc, src, [pad + u0 * sw, pad + v0 * sh], [pad + u1 * sw, pad + v0 * sh], [pad + u1 * sw, pad + v1 * sh], a, b, c);
        tri(dc, src, [pad + u0 * sw, pad + v0 * sh], [pad + u1 * sw, pad + v1 * sh], [pad + u0 * sw, pad + v1 * sh], a, c, d);
      }
      return;
    }
    const Hi = inv3(H);
    if (!Hi) return;
    const sctx = src.getContext('2d');
    const S = sctx.getImageData(0, 0, fullW, fullH).data;
    const w = x1 - x0, h = y1 - y0;
    if (!warpBuf || warpBuf.width !== w || warpBuf.height !== h) warpBuf = dc.createImageData(w, h);
    const D = warpBuf.data;
    D.fill(0);
    const su = sw / 1, sv = sh / 1;
    for (let y = 0; y < h; y++) {
      const py = y0 + y + 0.5;
      let X = Hi[0] * (x0 + 0.5) + Hi[1] * py + Hi[2], Y = Hi[3] * (x0 + 0.5) + Hi[4] * py + Hi[5], Z = Hi[6] * (x0 + 0.5) + Hi[7] * py + Hi[8];
      for (let x = 0; x < w; x++, X += Hi[0], Y += Hi[3], Z += Hi[6]) {
        if (Z <= 1e-9) continue;
        const u = X / Z, v = Y / Z;
        // fora da região + 1 px de margem: nada
        const sx = pad + u * su - 0.5, sy = pad + v * sv - 0.5;
        if (sx < -1 || sy < -1 || sx > fullW || sy > fullH) continue;
        // minificação: passo da fonte por px de destino (vizinho em x) → 4 amostras quando > 1,4
        const Zn = Z + Hi[6], du = ((X + Hi[0]) / Zn - u) * su, dv = ((Y + Hi[3]) / Zn - v) * sv;
        const step = Math.abs(du) + Math.abs(dv);
        let r = 0, g = 0, b = 0, a = 0;
        if (step > 1.4) {
          const o = Math.min(step, 6) * 0.25;
          for (const [ox, oy] of [[-o, -o], [o, -o], [-o, o], [o, o]]) { const s = bil(S, fullW, fullH, sx + ox, sy + oy); r += s[0]; g += s[1]; b += s[2]; a += s[3]; }
          r /= 4; g /= 4; b /= 4; a /= 4;
        } else { const s = bil(S, fullW, fullH, sx, sy); r = s[0]; g = s[1]; b = s[2]; a = s[3]; }
        if (a <= 0.001) continue;
        const i = (y * w + x) * 4;
        D[i] = r / a; D[i + 1] = g / a; D[i + 2] = b / a; D[i + 3] = a * 255;
      }
    }
    // putImageData ignora transformação e composição: vai para uma camada limpa e depois é composta
    dc.putImageData(warpBuf, x0, y0);
  }
  const BIL = [0, 0, 0, 0];
  /** Bilinear pré-multiplicada (sem franjas escuras na borda transparente). Retorna [r·a, g·a, b·a, a]. */
  function bil(S, W, H, x, y) {
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi;
    let r = 0, g = 0, b = 0, a = 0;
    for (let k = 0; k < 4; k++) {
      const X = xi + (k & 1), Y = yi + (k >> 1);
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      const wgt = (k & 1 ? fx : 1 - fx) * (k >> 1 ? fy : 1 - fy);
      const i = (Y * W + X) * 4, al = (S[i + 3] / 255) * wgt;
      r += S[i] * al; g += S[i + 1] * al; b += S[i + 2] * al; a += al;
    }
    BIL[0] = r; BIL[1] = g; BIL[2] = b; BIL[3] = a;
    return BIL;
  }
  function tri(c, img, s0, s1, s2, d0, d1, d2) {
    // afim do triângulo de origem para o de destino, recortado e levemente expandido (esconde a costura)
    const cx = (d0[0] + d1[0] + d2[0]) / 3, cy = (d0[1] + d1[1] + d2[1]) / 3, ex = p => { const dx = p[0] - cx, dy = p[1] - cy, l = Math.hypot(dx, dy) || 1; return [p[0] + (dx / l) * 0.6, p[1] + (dy / l) * 0.6]; };
    const D0 = ex(d0), D1 = ex(d1), D2 = ex(d2);
    const den = (s1[0] - s0[0]) * (s2[1] - s0[1]) - (s2[0] - s0[0]) * (s1[1] - s0[1]);
    if (Math.abs(den) < 1e-9) return;
    const a = ((d1[0] - d0[0]) * (s2[1] - s0[1]) - (d2[0] - d0[0]) * (s1[1] - s0[1])) / den;
    const b = ((d1[1] - d0[1]) * (s2[1] - s0[1]) - (d2[1] - d0[1]) * (s1[1] - s0[1])) / den;
    const cc = ((d2[0] - d0[0]) * (s1[0] - s0[0]) - (d1[0] - d0[0]) * (s2[0] - s0[0])) / den;
    const d = ((d2[1] - d0[1]) * (s1[0] - s0[0]) - (d1[1] - d0[1]) * (s2[0] - s0[0])) / den;
    const e = d0[0] - a * s0[0] - cc * s0[1], f = d0[1] - b * s0[0] - d * s0[1];
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.beginPath(); c.moveTo(D0[0], D0[1]); c.lineTo(D1[0], D1[1]); c.lineTo(D2[0], D2[1]); c.closePath(); c.clip();
    c.setTransform(a, b, cc, d, e, f);
    c.drawImage(img, 0, 0);
    c.restore();
  }

  /* ------------------------------------------------------------------ desenho de itens */

  function dofBlur(R, m) {
    const cam = R.ev.camera;
    if (!cam.dof || !m || m.depth === undefined) return 0;
    const ap = fin(cam.aperture, 0) || 8;
    return clamp((Math.abs(m.depth - cam.focus) / Math.max(1, cam.focus)) * ap * 10, 0, 60);
  }

  /** Deslocamento absoluto (px do quadro) de um canvas de camada; canvases do espaço local de grupos não têm. */
  const offOf = cv => (cv && cv.__off) || [0, 0];

  function drawItem(R, e, target) {
    const n = e.node, P = e.P;
    if (e.alpha <= 0.002 && n.type !== 'null') return;
    const box = n.type === 'group' ? localGroupBox(R, e) : G.contentBox(n, P);
    if (!box) return;
    const m = mapping(R, e, box);
    if (!m) return;
    const devK = ascale(R.view.base) * (m.k || 1);
    const blur = (fin(P.blur) + fin(P.extraBlur)) * devK + dofBlur(R, m) * ascale(R.view.base);
    const blend = P.blend && P.blend !== 'normal' ? P.blend : 'source-over';
    const alpha = e.alphaSelf;
    const iso = m.mode === 'proj' || needsIso(e);
    const tcv = target.canvas;
    if (!iso) {
      // vetor direto no destino (caminho comum: nítido e barato)
      const T = m.A;
      const draw = (c, Tx) => { setT(c, Tx); drawContent(R, e, c, Tx); };
      target.save();
      target.globalAlpha *= alpha;
      target.globalCompositeOperation = blend;
      const fil = (P.effects || []).filter(f => f && f.enabled !== false && G.FILTER_FX.includes(f.type)).map(f => filterOf(f, devK));
      if (blur > 0.15) fil.unshift(`blur(${blur.toFixed(2)}px)`);
      if (P.shadow || P.glow || (P.effects || []).some(f => f && (f.type === 'glow' || f.type === 'shadow'))) {
        const pts = [[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]].map(p => aapply(T, p[0], p[1]));
        const rgV = regionOf(tcv, pad4(pts, 0), 8 + blur * 3 + fxMargin(P, devK) + (n.type === 'text' ? fin(P.size, 64) * devK * 0.5 : 0) + fin(P.strokeWidth) * devK);
        // brilho atrás do conteúdo (halo), o conteúdo mantém a própria cor por cima
        if (rgV.w > 0 && rgV.h > 0) for (const g of compositeExtras(R, e, target, T, draw, devK, rgV)) g();
      }
      if (fil.length) target.filter = fil.join(' ');
      draw(target, T);
      target.filter = 'none';
      target.restore();
      return;
    }
    // camada isolada do tamanho da região do item (canvases pequenos: no Skia cada cópia de canvas cheio custa caro)
    let pts;
    if (m.mode === 'affine') pts = [[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]].map(p => aapply(m.A, p[0], p[1]));
    else pts = m.corners;
    const rl = regionOf(tcv, pad4(pts, 0), 4 + layerFxMargin(P, devK) + (n.type === 'text' ? fin(P.size, 64) * devK * 0.5 : 0) + fin(P.strokeWidth) * devK);
    if (rl.w <= 0 || rl.h <= 0) return;
    const OFF = [1, 0, 0, 1, -rl.x, -rl.y];
    R.level++;
    const { cv, c } = scratchR(R, `layer${R.level}`, rl.w, rl.h);
    const po = offOf(tcv);
    cv.__off = tcv && tcv.__local ? null : [po[0] + rl.x, po[1] + rl.y];
    const ptsL = pts.map(p => [p[0] - rl.x, p[1] - rl.y]);
    if (m.mode === 'affine') {
      const TL = amul(OFF, m.A);
      setT(c, TL);
      if (n.type === 'group' && P.clip) { c.beginPath(); const r = fin(P.radius); c.roundRect(box.x, box.y, box.w, box.h, Math.min(r, box.w / 2, box.h / 2)); c.clip(); }
      const saved = R.view;
      if (n.type === 'group') R.view = { ...saved, base: amul(OFF, saved.base) };
      c.save(); drawContent(R, e, c, TL); c.restore();
      R.view = saved;
      if (P.material && P.material.lit) { setT(c, TL); lightPlane(R, e, c, box, m.corners3d || [apply(m.M, box.x, box.y, 0), apply(m.M, box.x + box.w, box.y, 0), apply(m.M, box.x + box.w, box.y + box.h, 0), apply(m.M, box.x, box.y + box.h, 0)]); }
      const M = maskGeometry(P);
      if (M) applyMask(R, c, cv, M, TL);
    } else {
      // conteúdo local num canvas próprio, na resolução projetada, e homografia até a camada
      const edge = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
      const q = m.corners;
      const kx = Math.max(edge(q[0], q[1]), edge(q[3], q[2])) / Math.max(1e-6, box.w), ky = Math.max(edge(q[0], q[3]), edge(q[1], q[2])) / Math.max(1e-6, box.h);
      let k = clamp(Math.max(kx, ky), 0.05, 4);
      const maxSide = R.env.interactive ? 1400 : 2600;
      k = Math.min(k, maxSide / Math.max(1, box.w), maxSide / Math.max(1, box.h));
      const pad = 2, sw = Math.max(1, Math.ceil(box.w * k)), sh = Math.max(1, Math.ceil(box.h * k));
      const { cv: ccv, c: cc } = scratchR(R, `content${R.level}`, sw + pad * 2, sh + pad * 2);
      ccv.__local = true;
      const CT = [sw / box.w, 0, 0, sh / box.h, pad - box.x * (sw / box.w), pad - box.y * (sh / box.h)];
      setT(cc, CT);
      if (n.type === 'group' && P.clip) { cc.beginPath(); const r = fin(P.radius); cc.roundRect(box.x, box.y, box.w, box.h, Math.min(r, box.w / 2, box.h / 2)); cc.clip(); }
      const saved = R.view;
      if (n.type === 'group') R.view = { base: CT, pre: invert(e.world), camera: null };
      cc.save(); drawContent(R, e, cc, CT); cc.restore();
      R.view = saved;
      if (P.material && P.material.lit) { setT(cc, CT); lightPlane(R, e, cc, box, m.corners3d); }
      const M = maskGeometry(P);
      if (M) applyMask(R, cc, ccv, M, CT);
      // putImageData substitui pixels: projeta numa camada limpa e compõe por cima
      const { cv: wcv, c: wc } = scratchR(R, `warp${R.level}`, rl.w, rl.h);
      warp(R, ccv, sw, sh, pad, ptsL, wcv, wc);
      c.drawImage(wcv, 0, 0, rl.w, rl.h, 0, 0, rl.w, rl.h);
    }
    const bboxL = pad4(ptsL, 4);
    if (P.matte) applyMatte(R, c, cv, P.matte);
    applyLayerEffects(R, cv, c, P.effects, bboxL, devK);
    if (P.backdrop) backdropUnder(R, c, cv, target, P.backdrop, bboxL, ascale(R.view.base) * (m.k || 1));
    // composição da camada no destino (sombra e brilho a partir da camada pronta)
    const whole = { x: 0, y: 0, w: rl.w, h: rl.h };
    target.save();
    target.globalAlpha *= alpha;
    target.globalCompositeOperation = blend;
    if (P.shadow || P.glow || (P.effects || []).some(f => f && (f.type === 'glow' || f.type === 'shadow'))) {
      const rg = regionOf(tcv, { x0: rl.x, y0: rl.y, x1: rl.x + rl.w, y1: rl.y + rl.h }, blur * 3 + fxMargin(P, devK));
      const draw = (c2, Tx) => { setT(c2, Tx); c2.drawImage(cv, 0, 0, rl.w, rl.h, rl.x, rl.y, rl.w, rl.h); };
      if (rg.w > 0 && rg.h > 0) for (const g of compositeExtras(R, e, target, [1, 0, 0, 1, 0, 0], draw, devK, rg)) g();
    }
    blitBlurred(target, cv, whole, rl.x, rl.y, blur > 0.15 ? blur : 0, null, R);
    target.restore();
    R.level--;
  }
  const pad4 = (pts, p) => ({ x0: Math.min(...pts.map(q => q[0])) - p, y0: Math.min(...pts.map(q => q[1])) - p, x1: Math.max(...pts.map(q => q[0])) + p, y1: Math.max(...pts.map(q => q[1])) + p });

  function localGroupBox(R, e) {
    const P = e.P;
    if (fin(P.w) > 0 && fin(P.h) > 0) return G.contentBox(e.node, P);
    const inv = invert(e.world);
    if (!inv) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const walk = id => {
      for (const c of R.ev.items) {
        if (c.parent !== id) continue;
        if (c.node.type !== 'group' && c.node.type !== 'null') {
          const b = G.contentBox(c.node, c.P);
          for (const [x, y] of [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]]) {
            const w = apply(c.world, x, y, 0), l = apply(inv, w[0], w[1], w[2]);
            x0 = Math.min(x0, l[0]); y0 = Math.min(y0, l[1]); x1 = Math.max(x1, l[0]); y1 = Math.max(y1, l[1]);
          }
          const sh = c.P.shadow, gl = c.P.glow;
          const extra = Math.max(sh ? fin(sh.blur, 24) + Math.abs(fin(sh.y, 12)) : 0, gl ? fin(gl.size, 20) : 0);
          if (extra) { x0 -= extra; y0 -= extra; x1 += extra; y1 += extra; }
        } else walk(c.node.id);
      }
    };
    walk(e.node.id);
    return Number.isFinite(x0) && x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  }

  /**
   * Vidro (backdrop-filter): o que já está pintado atrás do nó — a mídia das faixas de baixo e os nós anteriores
   * da cena —, desfocado, por baixo da camada e com a FORMA da camada (alfa do conteúdo, saturado: vidro
   * translúcido continua cobrindo a área toda). Vale para qualquer forma e para planos em perspectiva.
   */
  function backdropUnder(R, c, cv, target, B, bbox, k) {
    const x0 = Math.max(0, Math.floor(bbox.x0)), y0 = Math.max(0, Math.floor(bbox.y0));
    const x1 = Math.min(cv.width, Math.ceil(bbox.x1)), y1 = Math.min(cv.height, Math.ceil(bbox.y1));
    const w = x1 - x0, h = y1 - y0;
    if (w < 2 || h < 2 || !cv.__off) return;
    const { cv: bcv, c: bc } = scratchR(R, `bd${R.level}`, cv.width, cv.height);
    const src = c.getImageData(x0, y0, w, h).data;
    const m = bc.createImageData(w, h), md = m.data;
    for (let i = 3; i < src.length; i += 4) md[i] = src[i] ? Math.min(255, src[i] * 8) : 0;
    bc.putImageData(m, x0, y0);
    const fil = `blur(${(fin(B.blur, 18) * k).toFixed(2)}px) brightness(${fin(B.brightness, 1).toFixed(3)}) saturate(${fin(B.saturate, 1.2).toFixed(3)})`;
    // fundo = quadro abaixo da cena + cena já pintada + (dentro de grupo isolado no espaço da tela) os irmãos anteriores
    const sources = [...R.under, R.rootTarget && R.rootTarget.canvas, target.canvas].filter((x, i, arr) => x && !x.__local && arr.indexOf(x) === i);
    const [ax, ay] = cv.__off;
    sources.forEach((s0, i) => {
      const [sx, sy] = offOf(s0);
      bc.globalCompositeOperation = i === 0 ? 'source-in' : 'source-atop';
      bc.filter = fil;
      bc.drawImage(s0, sx - ax, sy - ay);
    });
    bc.filter = 'none';
    bc.globalCompositeOperation = 'source-over';
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'destination-over'; c.drawImage(bcv, 0, 0); c.restore();
  }

  /** Track matte: alpha/luma de outro nó (renderizado à parte, normalmente invisível) recorta esta camada. */
  function applyMatte(R, c, cv, matte) {
    const src = R.ev.byId.get(matte.source) || R.hidden.get(matte.source);
    if (!src) return;
    R.level++;
    const { cv: mcv, c: mc } = scratch(R, `matte${R.level}`, cv.width, cv.height);
    const savedView = R.view;
    const off = cv.__off || [0, 0];
    R.view = { ...R.rootView, base: amul([1, 0, 0, 1, -off[0], -off[1]], R.rootView.base) };
    mcv.__off = off;
    drawItem(R, { ...src, alphaSelf: 1, alpha: 1, __matte: true }, mc);
    R.view = savedView;
    R.level--;
    if (matte.mode === 'luma' || matte.mode === 'luma-inverted') {
      const img = mc.getImageData(0, 0, mcv.width, mcv.height), d = img.data;
      const inv = matte.mode === 'luma-inverted';
      for (let i = 0; i < d.length; i += 4) { const l = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; const a = (d[i + 3] / 255) * l; d[i + 3] = Math.round((inv ? 1 - a : a) * 255); }
      mc.putImageData(img, 0, 0);
      c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.globalCompositeOperation = 'destination-in'; c.drawImage(mcv, 0, 0); c.restore();
      return;
    }
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalCompositeOperation = matte.mode === 'alpha-inverted' ? 'destination-out' : 'destination-in';
    c.drawImage(mcv, 0, 0);
    c.restore();
  }

  /* ------------------------------------------------------------------ árvore */

  /** Filhos de parentId, ordenados (profundidade em cena 3D), desenhados em target. groupE: grupo dono (isolado). */
  function drawChildren(R, parentId, target, T, groupE) {
    // grupos NÃO isolados são transparentes: seus filhos entram na lista deste contexto (ordem 3D conjunta)
    const items = [];
    const collect = pid => {
      for (const e of R.kids.get(pid) || []) {
        if (R.matteSources.has(e.node.id) && !e.__matte) continue;
        if (R.pass !== 'all' && e.pass !== R.pass && e.node.type !== 'group' && e.node.type !== 'null') continue;
        if ((e.node.type === 'group' || e.node.type === 'null') && !(e.node.type === 'group' && needsIso(e))) { collect(e.node.id); continue; }
        items.push(e);
      }
    };
    collect(parentId);
    if (R.is3d && R.view.camera) {
      const key = new Map(items.map(e => { const box = e.node.type === 'group' ? localGroupBox(R, e) : G.contentBox(e.node, e.P); const c = box ? apply(R.view.pre ? mul(R.view.pre, e.world) : e.world, box.x + box.w / 2, box.y + box.h / 2, 0) : [0, 0, 0]; return [e, R.view.camera.project(c).z]; }));
      items.forEach((e, i) => { e.__ord = i; });
      items.sort((a, b) => { const d = key.get(b) - key.get(a); return Math.abs(d) > 0.5 ? d : a.__ord - b.__ord; });
    }
    for (const e of items) {
      // alpha próprio = o do nó sobre o do grupo isolado mais próximo (o grupo isolado aplica o dele na composição)
      e.alphaSelf = groupE ? e.alpha / Math.max(1e-6, groupE.alpha) : e.alpha;
      drawItem(R, e, target);
    }
  }

  /** Mede o texto (layout) com um contexto de canvas qualquer do ambiente. */
  function measurer(ctx) { return P => G.layoutText(ctx, P); }

  /**
   * Desenha o grafo do clipe em ctx no instante local t. A transformação atual de ctx mapeia o espaço do projeto
   * (W×H) para o destino; opacidade/mesclagem/filtro já postos em ctx (pelo compositor) valem para a cena inteira.
   * opts: { W, H, env, pass: 'all'|'front'|'behind', fps }
   */
  function render(ctx, clip, t, opts) {
    const graph = clip.graph;
    if (!graph || !Array.isArray(graph.nodes)) return { pending: false };
    const env = opts.env || {};
    if (!env.createCanvas) return { pending: false };
    const W = opts.W, H = opts.H;
    const outer = { alpha: ctx.globalAlpha, comp: ctx.globalCompositeOperation, filter: ctx.filter };
    const base = getBase(ctx);
    const dev = { w: ctx.canvas.width, h: ctx.canvas.height };
    const ev = G.evaluate(graph, t, W, H, { measure: measurer(ctx) });
    const kids = new Map();
    for (const e of ev.items) { const p = e.parent || ''; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(e); }
    const matteSources = new Set(graph.nodes.filter(n => n.matte && n.matte.source).map(n => n.matte.source));
    const is3d = !ev.camera.identity || ev.items.some(e => is3dMatrix(e.world));
    const R = { graph, clip, t, W, H, env, ev, kids, dev, level: 0, pass: opts.pass || 'all', matteSources, hidden: new Map(), is3d, fps: fin(opts.fps, 30), pending: false };
    R.rootView = { base, pre: null, camera: ev.camera };
    R.under = opts.backdrop && opts.backdrop !== ctx.canvas ? [opts.backdrop] : [];
    R.view = R.rootView;
    for (const e of ev.items) e.alphaSelf = e.alpha;
    let target = ctx, rootLayer = null;
    const plain = outer.alpha >= 0.999 && outer.comp === 'source-over' && (!outer.filter || outer.filter === 'none');
    if (!plain) {
      rootLayer = scratch(R, 'root', dev.w, dev.h);
      R.under.push(ctx.canvas);
      target = rootLayer.c;
      setT(target, base);
    }
    R.rootTarget = target;
    target.save();
    target.globalAlpha = 1; target.globalCompositeOperation = 'source-over'; target.filter = 'none';
    if (graph.background && R.pass !== 'front') { setT(target, base); target.fillStyle = colorCss(graph.background); target.fillRect(0, 0, W, H); }
    drawChildren(R, '', target, base, null);
    target.restore();
    if (rootLayer) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(rootLayer.cv, 0, 0);
      ctx.restore();
    }
    setT(ctx, base);
    return { pending: R.pending };
  }

  return { render, measurer, warp, squareToQuad, needsIso };
});
