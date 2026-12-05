/*
 * Phanes — Componentes gráficos nativos (navegador + Node).
 *
 * Biblioteca enxuta de componentes premium desenhados em canvas pelo MESMO compositor
 * do preview e da exportação. Cada componente é um clipe "graphic" editável na timeline:
 * { component, params, theme } — nada é pré-renderizado em vídeo.
 *
 * Contrato de determinismo (adaptado do playbook do motion3js): cada pixel é função pura de
 * (params, theme, t, duração). Nada de Math.random, Date ou estado entre quadros; ruído usa
 * mulberry32 com semente fixa. Assim o quadro N é idêntico no preview, no export e em renders
 * fora de ordem (render parcial).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSGraphics = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ utilidades */

  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const lerp = (a, b, p) => a + (b - a) * p;
  const seg = (t, a, b) => (b <= a ? (t >= b ? 1 : 0) : clamp((t - a) / (b - a)));
  const E = {
    linear: p => p,
    outCubic: p => 1 - Math.pow(1 - p, 3),
    inOutCubic: p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
    outExpo: p => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p)),
    outQuart: p => 1 - Math.pow(1 - p, 4),
    // overshoot discreto (~4%), para "assentar" elementos sem efeito elástico exagerado
    outBack: p => { const c1 = 1.2, c3 = c1 + 1; return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2); }
  };

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function rgba(hex, alpha = 1) {
    const h = String(hex || '#000000').replace('#', '');
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h.padEnd(6, '0').slice(0, 6);
    const n = parseInt(full, 16) || 0;
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${clamp(alpha)})`;
  }

  /** Envelope de entrada/saída do componente: pIn 0→1 no início, pOut 1→0 no fim. */
  function envelope(t, d, inDur, outDur) {
    const pin = seg(t, 0, Math.min(inDur, d * 0.45));
    const pout = 1 - seg(t, d - Math.min(outDur, d * 0.4), d);
    return { pin, pout, live: Math.min(pin, pout) };
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  function font(weight, size, family, italic) {
    return `${italic ? 'italic ' : ''}${weight} ${Math.max(4, size)}px "${family}", "Segoe UI", Arial, sans-serif`;
  }

  function setSpacing(ctx, px) {
    try { ctx.letterSpacing = `${px || 0}px`; } catch { /* sem suporte */ }
  }

  /** Quebra texto em linhas que caibam em maxW (com o font já definido no contexto). */
  function wrap(ctx, text, maxW, maxLines = 6) {
    const out = [];
    for (const para of String(text ?? '').split(/\r?\n/)) {
      const words = para.split(/\s+/).filter(Boolean);
      let cur = '';
      for (const w of words) {
        const attempt = cur ? `${cur} ${w}` : w;
        if (cur && ctx.measureText(attempt).width > maxW) { out.push(cur); cur = w; } else cur = attempt;
      }
      out.push(cur);
    }
    return out.slice(0, maxLines);
  }

  /** Reduz o tamanho da fonte até o texto caber na largura. */
  function fitSize(ctx, text, maxW, size, weight, family, min = 10) {
    let s = size;
    for (let i = 0; i < 30; i++) {
      ctx.font = font(weight, s, family);
      if (ctx.measureText(String(text)).width <= maxW || s <= min) break;
      s *= 0.92;
    }
    return s;
  }

  /** Painel com o acabamento padrão da biblioteca: fundo sólido translúcido + borda fina clara. */
  function panel(ctx, x, y, w, h, th, k, alpha = 1, opts = {}) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    if (opts.shadow !== false) {
      ctx.shadowColor = 'rgba(0,0,0,0.35)';
      ctx.shadowBlur = 36 * k;
      ctx.shadowOffsetY = 10 * k;
    }
    roundRect(ctx, x, y, w, h, (opts.radius ?? th.radius) * k);
    ctx.fillStyle = rgba(opts.fill || th.panel, opts.fillAlpha ?? th.panelOpacity);
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(1, 1.2 * k);
    ctx.strokeStyle = rgba(th.ink, 0.12);
    ctx.stroke();
    ctx.restore();
  }

  /** Comprimento de uma polilinha. */
  function polyLength(pts) {
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    return L;
  }

  /** Desenha a fração p de uma polilinha; devolve o ponto e a direção na ponta. */
  function drawPartial(ctx, pts, p) {
    const total = polyLength(pts);
    let remaining = total * clamp(p);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    let tip = { x: pts[0].x, y: pts[0].y, ang: 0 };
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const L = Math.hypot(b.x - a.x, b.y - a.y);
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      if (remaining >= L) { ctx.lineTo(b.x, b.y); remaining -= L; tip = { x: b.x, y: b.y, ang }; } else {
        const q = L > 0 ? remaining / L : 0;
        tip = { x: a.x + (b.x - a.x) * q, y: a.y + (b.y - a.y) * q, ang };
        ctx.lineTo(tip.x, tip.y);
        break;
      }
    }
    ctx.stroke();
    return tip;
  }

  function quadPoints(a, c, b, n = 40) {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      pts.push({ x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * c.x + t * t * b.x, y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * c.y + t * t * b.y });
    }
    return pts;
  }

  function arrowHead(ctx, tip, size, color) {
    ctx.save();
    ctx.translate(tip.x, tip.y);
    ctx.rotate(tip.ang);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-size, -size * 0.55);
    ctx.lineTo(-size * 0.72, 0);
    ctx.lineTo(-size, size * 0.55);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }

  /** Números com largura fixa por dígito (evita "tremor" do texto durante a contagem). */
  function drawTabular(ctx, str, cx, cy, align = 'center') {
    const digitW = ctx.measureText('0').width;
    const chars = String(str).split('');
    const widths = chars.map(ch => (/\d/.test(ch) ? digitW : ctx.measureText(ch).width));
    const total = widths.reduce((a, b) => a + b, 0);
    let x = align === 'left' ? cx : align === 'right' ? cx - total : cx - total / 2;
    ctx.textAlign = 'left';
    chars.forEach((ch, i) => {
      const w = widths[i];
      ctx.fillText(ch, x + (w - ctx.measureText(ch).width) / 2, cy);
      x += w;
    });
    return total;
  }

  function formatNumber(v, decimals, locale) {
    const d = clamp(Math.round(num(decimals)), 0, 4);
    try { return Number(v).toLocaleString(locale || 'pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d }); } catch { return Number(v).toFixed(d); }
  }

  /* ------------------------------------------------------------------ tema */

  // Paleta padrão: neutros quentes com acento âmbar — deliberadamente longe do "sci-fi azul" genérico.
  const DEFAULT_THEME = {
    fontDisplay: 'Inter',
    fontSerif: 'EB Garamond',
    fontMono: 'JetBrains Mono',
    ink: '#F4F1EA',
    inkSoft: '#C9C4B8',
    panel: '#141416',
    panelOpacity: 0.86,
    accent: '#E8B04B',
    accent2: '#5FB49C',
    negative: '#E0614A',
    positive: '#8BC34A',
    shade: '#000000',
    radius: 14,
    locale: 'pt-BR'
  };

  function resolveTheme(theme) {
    const t = { ...DEFAULT_THEME };
    if (theme && typeof theme === 'object') {
      for (const k of Object.keys(DEFAULT_THEME)) {
        const v = theme[k];
        if (v === undefined || v === null || v === '') continue;
        if (typeof DEFAULT_THEME[k] === 'number') { if (Number.isFinite(+v)) t[k] = +v; } else t[k] = String(v).replace(/["';<>]/g, '').slice(0, 60);
      }
    }
    return t;
  }

  /* ------------------------------------------------------------------ esquemas de parâmetros */

  const P = {
    str: (def, label, max = 160) => ({ type: 'string', default: def, label, max }),
    text: (def, label, max = 600) => ({ type: 'text', default: def, label, max }),
    num: (def, label, min, max, step) => ({ type: 'number', default: def, label, min, max, step }),
    bool: (def, label) => ({ type: 'boolean', default: def, label }),
    enumOf: (def, label, options) => ({ type: 'enum', default: def, label, options }),
    color: (def, label) => ({ type: 'color', default: def, label }),
    point: (def, label) => ({ type: 'point', default: def, label }),
    rect: (def, label) => ({ type: 'rect', default: def, label }),
    strings: (def, label, maxItems = 8) => ({ type: 'strings', default: def, label, maxItems }),
    list: (def, label, item, maxItems = 12) => ({ type: 'list', default: def, label, item, maxItems })
  };

  const COLOR_KEYS = ['accent', 'accent2', 'negative', 'positive', 'ink'];

  /* ------------------------------------------------------------------ componentes */

  const COMPONENTS = {};
  function define(id, spec) { COMPONENTS[id] = { id, ...spec }; }

  /* 1. Título cinematográfico ---------------------------------------- */
  define('title-cinematic', {
    category: 'titles',
    label: 'Título cinematográfico',
    description: 'Título com letras que assentam do espaçamento largo ao normal, filete que se desenha e subtítulo. Para aberturas e capítulos.',
    defaultDuration: 4,
    params: {
      title: P.str('O título do vídeo', 'Título', 90),
      subtitle: P.str('Uma linha de contexto', 'Subtítulo', 140),
      kicker: P.str('', 'Sobretítulo', 60),
      variant: P.enumOf('serif', 'Tipografia', ['serif', 'sans']),
      align: P.enumOf('center', 'Alinhamento', ['center', 'left']),
      y: P.num(0.5, 'Posição vertical', 0.1, 0.9, 0.01),
      rule: P.bool(true, 'Filete'),
      scrim: P.num(0.35, 'Escurecer fundo', 0, 1, 0.05)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 1.2, 0.7);
      const serif = p.variant === 'serif';
      const left = p.align === 'left';
      const cx = left ? W * 0.09 : W / 2;
      const cy = H * p.y;
      if (p.scrim > 0) {
        const g = ctx.createLinearGradient(0, cy - H * 0.35, 0, cy + H * 0.35);
        g.addColorStop(0, rgba(th.shade, 0));
        g.addColorStop(0.5, rgba(th.shade, p.scrim * env.live));
        g.addColorStop(1, rgba(th.shade, 0));
        ctx.fillStyle = g;
        ctx.fillRect(0, cy - H * 0.35, W, H * 0.7);
      }
      const maxW = W * (left ? 0.8 : 0.86);
      const fam = serif ? th.fontSerif : th.fontDisplay;
      const size = fitSize(ctx, p.title, maxW, (serif ? 112 : 96) * k, serif ? 400 : 700, fam, 18 * k);
      const settle = E.outExpo(seg(t, 0.05, 1.25));
      const track = lerp(serif ? 22 : 16, serif ? 3 : 0.5, settle) * k;
      ctx.textBaseline = 'middle';
      ctx.textAlign = left ? 'left' : 'center';
      if (p.kicker) {
        ctx.save();
        ctx.globalAlpha *= seg(t, 0.15, 0.7) * env.pout;
        ctx.font = font(700, 22 * k, th.fontDisplay);
        setSpacing(ctx, 6 * k);
        ctx.fillStyle = th.accent;
        ctx.fillText(p.kicker.toUpperCase(), cx, cy - size * 0.95);
        ctx.restore();
      }
      ctx.save();
      ctx.globalAlpha *= E.outCubic(seg(t, 0, 0.9)) * env.pout;
      ctx.font = font(serif ? 400 : 700, size, fam);
      setSpacing(ctx, track);
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 24 * k;
      ctx.fillStyle = th.ink;
      ctx.fillText(p.title, cx, cy + (1 - settle) * 14 * k - (1 - env.pout) * 10 * k);
      ctx.restore();
      setSpacing(ctx, 0);
      if (p.rule) {
        const rp = E.inOutCubic(seg(t, 0.45, 1.35)) * env.pout;
        const rw = Math.min(maxW, 220 * k);
        ctx.fillStyle = th.accent;
        const ry = cy + size * 0.68;
        if (left) ctx.fillRect(cx, ry, rw * rp, Math.max(2, 3 * k));
        else ctx.fillRect(cx - (rw * rp) / 2, ry, rw * rp, Math.max(2, 3 * k));
      }
      if (p.subtitle) {
        ctx.save();
        ctx.globalAlpha *= E.outCubic(seg(t, 0.7, 1.4)) * env.pout;
        const ss = fitSize(ctx, p.subtitle, maxW, 34 * k, 400, th.fontDisplay, 12 * k);
        ctx.font = font(400, ss, th.fontDisplay);
        ctx.fillStyle = th.inkSoft;
        ctx.fillText(p.subtitle, cx, cy + size * 0.68 + 48 * k + (1 - seg(t, 0.7, 1.4)) * 8 * k);
        ctx.restore();
      }
    }
  });

  /* 2. Lower-third ---------------------------------------------------- */
  define('lower-third', {
    category: 'titles',
    label: 'Lower-third',
    description: 'Nome e função com barra de acento que cresce e painel revelado a partir dela. Identifica pessoas, lugares ou fontes.',
    defaultDuration: 4.5,
    params: {
      name: P.str('Nome da pessoa', 'Nome', 60),
      role: P.str('Função ou contexto', 'Função', 90),
      side: P.enumOf('left', 'Lado', ['left', 'right']),
      y: P.num(0.8, 'Posição vertical', 0.5, 0.95, 0.01),
      accentKey: P.enumOf('accent', 'Cor de acento', COLOR_KEYS)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.9, 0.5);
      const accent = th[p.accentKey] || th.accent;
      ctx.font = font(700, 40 * k, th.fontDisplay);
      const nw = ctx.measureText(p.name).width;
      ctx.font = font(400, 26 * k, th.fontDisplay);
      const rw = ctx.measureText(p.role).width;
      const padX = 26 * k;
      const w = Math.min(W * 0.62, Math.max(nw, rw) + padX * 2);
      const h = (p.role ? 108 : 74) * k;
      const right = p.side === 'right';
      const x = right ? W * 0.94 - w : W * 0.06;
      const y = H * p.y - h / 2;
      const bar = 6 * k;
      const pb = E.outQuart(seg(t, 0, 0.35)) * env.pout;
      const pp = E.inOutCubic(seg(t, 0.18, 0.75));
      const out = 1 - env.pout;
      // painel revelado a partir da barra
      ctx.save();
      ctx.beginPath();
      const revealW = (w + bar) * pp;
      if (right) ctx.rect(x + w - revealW, y - 40 * k, revealW + bar, h + 80 * k);
      else ctx.rect(x - bar, y - 40 * k, revealW + bar, h + 80 * k);
      ctx.clip();
      panel(ctx, x, y, w, h, th, k, env.pout, { radius: 6 });
      ctx.textBaseline = 'middle';
      ctx.textAlign = right ? 'right' : 'left';
      const tx = right ? x + w - padX : x + padX;
      ctx.globalAlpha *= seg(t, 0.35, 0.8) * env.pout;
      ctx.font = font(700, 40 * k, th.fontDisplay);
      ctx.fillStyle = th.ink;
      const nameY = p.role ? y + h * 0.36 : y + h / 2;
      ctx.fillText(p.name, tx + (right ? 1 : -1) * (1 - E.outCubic(seg(t, 0.35, 0.9))) * 18 * k, nameY - out * 4 * k);
      if (p.role) {
        ctx.globalAlpha = seg(t, 0.5, 1.0) * env.pout;
        ctx.font = font(400, 26 * k, th.fontDisplay);
        ctx.fillStyle = th.inkSoft;
        ctx.fillText(p.role, tx, y + h * 0.7);
      }
      ctx.restore();
      // barra de acento
      ctx.fillStyle = accent;
      const bh = h * pb;
      ctx.fillRect(right ? x + w + 4 * k : x - bar - 4 * k, y + (h - bh) / 2, bar, bh);
    }
  });

  /* 3. Cartão de capítulo -------------------------------------------- */
  define('chapter-card', {
    category: 'titles',
    label: 'Cartão de capítulo',
    description: 'Número grande, filete e título da seção. Marca mudanças de assunto em vídeos longos.',
    defaultDuration: 3,
    params: {
      number: P.str('01', 'Número', 6),
      title: P.str('Nome do capítulo', 'Título', 80),
      kicker: P.str('Capítulo', 'Sobretítulo', 40),
      background: P.num(0.82, 'Fundo (opacidade)', 0, 1, 0.05)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.8, 0.6);
      if (p.background > 0) {
        ctx.fillStyle = rgba(th.panel, p.background * env.live);
        ctx.fillRect(0, 0, W, H);
      }
      const x = W * 0.12;
      const cy = H * 0.5;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.save();
      ctx.globalAlpha *= E.outCubic(seg(t, 0, 0.6)) * env.pout;
      ctx.font = font(400, 210 * k, th.fontSerif);
      ctx.fillStyle = rgba(th.accent, 0.95);
      ctx.fillText(p.number, x, cy - 10 * k + (1 - E.outExpo(seg(t, 0, 0.8))) * 30 * k);
      ctx.restore();
      const lp = E.inOutCubic(seg(t, 0.25, 0.95)) * env.pout;
      ctx.fillStyle = rgba(th.ink, 0.5);
      ctx.fillRect(x, cy + 24 * k, W * 0.5 * lp, Math.max(1, 2 * k));
      ctx.save();
      ctx.globalAlpha *= seg(t, 0.3, 0.8) * env.pout;
      ctx.font = font(700, 22 * k, th.fontDisplay);
      setSpacing(ctx, 6 * k);
      ctx.fillStyle = th.inkSoft;
      if (p.kicker) ctx.fillText(p.kicker.toUpperCase(), x, cy + 72 * k);
      setSpacing(ctx, 0);
      ctx.globalAlpha = E.outCubic(seg(t, 0.4, 1.0)) * env.pout;
      const ts = fitSize(ctx, p.title, W * 0.76, 64 * k, 700, th.fontDisplay, 18 * k);
      ctx.font = font(700, ts, th.fontDisplay);
      ctx.fillStyle = th.ink;
      ctx.fillText(p.title, x, cy + (p.kicker ? 140 : 100) * k + (1 - E.outCubic(seg(t, 0.4, 1.0))) * 14 * k);
      ctx.restore();
    }
  });

  /* 4. Callout com tracking ------------------------------------------ */
  define('callout', {
    category: 'annotation',
    label: 'Callout com tracking',
    description: 'Anel ou caixa que se desenha sobre um ponto do vídeo, com linha guia e rótulo. "track" faz o alvo seguir um objeto em movimento (pontos de tracking_track_point).',
    defaultDuration: 3.5,
    params: {
      target: P.point({ x: 0.5, y: 0.5 }, 'Alvo (0–1)'),
      shape: P.enumOf('circle', 'Forma', ['circle', 'box']),
      radius: P.num(0.07, 'Raio (fração da altura)', 0.02, 0.4, 0.005),
      box: P.rect({ w: 0.2, h: 0.12 }, 'Caixa (fração do quadro)'),
      label: P.str('O detalhe importante', 'Rótulo', 80),
      labelSide: P.enumOf('auto', 'Lado do rótulo', ['auto', 'left', 'right', 'top', 'bottom']),
      accentKey: P.enumOf('accent', 'Cor', COLOR_KEYS),
      track: P.list([], 'Tracking [{t, x, y}] (segundos do clipe, 0–1)', { t: 'number', x: 'number', y: 'number' }, 400)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.9, 0.45);
      const accent = th[p.accentKey] || th.accent;
      let tx = p.target.x, ty = p.target.y;
      if (p.track.length) {
        const tr = p.track;
        if (t <= tr[0].t) { tx = tr[0].x; ty = tr[0].y; } else if (t >= tr[tr.length - 1].t) { tx = tr[tr.length - 1].x; ty = tr[tr.length - 1].y; } else {
          for (let i = 0; i < tr.length - 1; i++) {
            if (t >= tr[i].t && t <= tr[i + 1].t) {
              const q = tr[i + 1].t > tr[i].t ? (t - tr[i].t) / (tr[i + 1].t - tr[i].t) : 0;
              tx = lerp(tr[i].x, tr[i + 1].x, q); ty = lerp(tr[i].y, tr[i + 1].y, q);
              break;
            }
          }
        }
      }
      const X = tx * W, Y = ty * H;
      const draw = E.inOutCubic(seg(t, 0, 0.6));
      ctx.save();
      ctx.globalAlpha *= env.pout;
      ctx.lineWidth = Math.max(2, 4 * k);
      ctx.strokeStyle = accent;
      ctx.lineCap = 'round';
      let edge;
      if (p.shape === 'box') {
        const bw = p.box.w * W, bh = p.box.h * H;
        const pts = [{ x: X - bw / 2, y: Y - bh / 2 }, { x: X + bw / 2, y: Y - bh / 2 }, { x: X + bw / 2, y: Y + bh / 2 }, { x: X - bw / 2, y: Y + bh / 2 }, { x: X - bw / 2, y: Y - bh / 2 }];
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.5)';
        ctx.shadowBlur = 10 * k;
        drawPartial(ctx, pts, draw);
        ctx.restore();
        edge = { r: Math.max(bw, bh) / 2, hw: bw / 2, hh: bh / 2 };
      } else {
        const r = p.radius * H * lerp(1.25, 1, E.outCubic(seg(t, 0, 0.6)));
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.5)';
        ctx.shadowBlur = 10 * k;
        ctx.beginPath();
        ctx.arc(X, Y, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * draw);
        ctx.stroke();
        ctx.restore();
        // pulso discreto ao fechar o anel
        const pulse = seg(t, 0.55, 1.1);
        if (pulse > 0 && pulse < 1) {
          ctx.globalAlpha = env.pout * (1 - pulse) * 0.6;
          ctx.beginPath();
          ctx.arc(X, Y, r * (1 + pulse * 0.35), 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = env.pout;
        }
        edge = { r, hw: r, hh: r };
      }
      if (p.label) {
        let side = p.labelSide;
        if (side === 'auto') side = tx > 0.62 ? 'left' : 'right';
        const gap = 70 * k;
        let ax, ay, lx, ly;
        if (side === 'left') { ax = X - edge.hw; ay = Y; lx = ax - gap; ly = Y - gap * 0.6; } else if (side === 'right') { ax = X + edge.hw; ay = Y; lx = ax + gap; ly = Y - gap * 0.6; } else if (side === 'top') { ax = X; ay = Y - edge.hh; lx = X + gap * 0.6; ly = ay - gap; } else { ax = X; ay = Y + edge.hh; lx = X + gap * 0.6; ly = ay + gap; }
        const lp = E.inOutCubic(seg(t, 0.45, 0.85));
        ctx.lineWidth = Math.max(1.5, 2.5 * k);
        drawPartial(ctx, [{ x: ax, y: ay }, { x: lx, y: ly }], lp);
        const fs = 30 * k;
        ctx.font = font(700, fs, th.fontDisplay);
        const tw = Math.min(W * 0.4, ctx.measureText(p.label).width);
        const padX = 16 * k, ph = fs * 1.7;
        const toLeft = side === 'left';
        const px = toLeft ? lx - tw - padX * 2 : lx;
        const py = ly - ph / 2;
        const op = E.outCubic(seg(t, 0.7, 1.05));
        if (op > 0) {
          panel(ctx, px, py, tw + padX * 2, ph, th, k, op, { radius: 8, shadow: true });
          ctx.globalAlpha = env.pout * op;
          ctx.fillStyle = th.ink;
          ctx.textBaseline = 'middle';
          ctx.textAlign = 'left';
          ctx.fillText(p.label, px + padX, py + ph / 2, tw);
        }
      }
      ctx.restore();
    }
  });

  /* 5. Seta animada --------------------------------------------------- */
  define('arrow', {
    category: 'annotation',
    label: 'Seta animada',
    description: 'Seta curva que se desenha de um ponto a outro, com rótulo opcional na origem. Aponta para o que está sendo falado.',
    defaultDuration: 3,
    params: {
      from: P.point({ x: 0.3, y: 0.7 }, 'Origem (0–1)'),
      to: P.point({ x: 0.6, y: 0.4 }, 'Destino (0–1)'),
      curve: P.num(0.25, 'Curvatura', -1, 1, 0.05),
      label: P.str('', 'Rótulo', 60),
      accentKey: P.enumOf('accent', 'Cor', COLOR_KEYS),
      thickness: P.num(5, 'Espessura', 1, 16, 0.5)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.8, 0.4);
      const a = { x: p.from.x * W, y: p.from.y * H }, b = { x: p.to.x * W, y: p.to.y * H };
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const dx = b.x - a.x, dy = b.y - a.y;
      const c = { x: mx - dy * p.curve, y: my + dx * p.curve };
      const pts = quadPoints(a, c, b);
      const color = th[p.accentKey] || th.accent;
      ctx.save();
      ctx.globalAlpha *= env.pout;
      ctx.strokeStyle = color;
      ctx.lineWidth = p.thickness * k;
      ctx.lineCap = 'round';
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 8 * k;
      const tip = drawPartial(ctx, pts, E.inOutCubic(seg(t, 0.1, 0.8)));
      const hp = E.outBack(seg(t, 0.62, 0.9));
      if (hp > 0) arrowHead(ctx, tip, p.thickness * 4.2 * k * hp, color);
      ctx.shadowColor = 'transparent';
      if (p.label) {
        ctx.globalAlpha = env.pout * E.outCubic(seg(t, 0, 0.4));
        ctx.font = font(700, 32 * k, th.fontDisplay);
        ctx.textBaseline = 'middle';
        ctx.textAlign = dx >= 0 ? 'right' : 'left';
        ctx.lineWidth = 6 * k;
        ctx.strokeStyle = 'rgba(0,0,0,0.6)';
        ctx.lineJoin = 'round';
        const lx = a.x + (dx >= 0 ? -16 : 16) * k;
        ctx.strokeText(p.label, lx, a.y);
        ctx.fillStyle = th.ink;
        ctx.fillText(p.label, lx, a.y);
      }
      ctx.restore();
    }
  });

  /* 6. Destaque de área ----------------------------------------------- */
  define('highlight-box', {
    category: 'annotation',
    label: 'Destaque de área',
    description: 'Realça um retângulo do quadro: marca-texto, contorno ou holofote (escurece o resto). Ideal para telas, interfaces e documentos.',
    defaultDuration: 3,
    params: {
      rect: P.rect({ x: 0.3, y: 0.35, w: 0.4, h: 0.12 }, 'Área (0–1, x/y = canto superior esquerdo)'),
      mode: P.enumOf('spotlight', 'Modo', ['spotlight', 'outline', 'marker']),
      dim: P.num(0.6, 'Escurecimento (holofote)', 0, 0.95, 0.05),
      accentKey: P.enumOf('accent', 'Cor', COLOR_KEYS),
      label: P.str('', 'Rótulo', 60)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.6, 0.4);
      const r = p.rect;
      const x = r.x * W, y = r.y * H, w = r.w * W, h = r.h * H;
      const color = th[p.accentKey] || th.accent;
      const pr = E.inOutCubic(seg(t, 0, 0.55));
      ctx.save();
      if (p.mode === 'spotlight') {
        ctx.fillStyle = rgba('#000000', p.dim * pr * env.pout);
        ctx.beginPath();
        ctx.rect(0, 0, W, H);
        const pad = lerp(40, 0, pr) * k;
        roundRect(ctx, x - pad, y - pad, w + pad * 2, h + pad * 2, 10 * k);
        ctx.fill('evenodd');
        ctx.globalAlpha *= env.pout;
        ctx.lineWidth = Math.max(1.5, 2.5 * k);
        ctx.strokeStyle = rgba(color, pr);
        roundRect(ctx, x, y, w, h, 10 * k);
        ctx.stroke();
      } else if (p.mode === 'outline') {
        ctx.globalAlpha *= env.pout;
        ctx.lineWidth = Math.max(2, 4 * k);
        ctx.strokeStyle = color;
        ctx.lineCap = 'round';
        drawPartial(ctx, [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }, { x, y }], pr);
      } else {
        ctx.globalAlpha *= env.pout;
        ctx.globalCompositeOperation = 'multiply';
        ctx.fillStyle = rgba(color, 0.55);
        ctx.fillRect(x, y + h * 0.08, w * pr, h * 0.84);
        ctx.globalCompositeOperation = 'source-over';
      }
      if (p.label) {
        const op = E.outCubic(seg(t, 0.4, 0.8));
        ctx.globalAlpha = env.pout * op;
        ctx.font = font(700, 28 * k, th.fontDisplay);
        const tw = ctx.measureText(p.label).width;
        const ph = 46 * k;
        const ly = y - ph - 12 * k > 0 ? y - ph - 12 * k : y + h + 12 * k;
        panel(ctx, x, ly, tw + 32 * k, ph, th, k, op, { radius: 8, fill: color, fillAlpha: 1, shadow: false });
        ctx.fillStyle = '#141416';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillText(p.label, x + 16 * k, ly + ph / 2);
      }
      ctx.restore();
    }
  });

  /* 7. Gráfico de barras --------------------------------------------- */
  define('bar-chart', {
    category: 'data',
    label: 'Gráfico de barras',
    description: 'Barras que crescem em sequência com valores contando. Use somente dados fornecidos ou verificados; "source" identifica a origem.',
    defaultDuration: 6,
    params: {
      title: P.str('Título do gráfico', 'Título', 80),
      data: P.list([{ label: 'A', value: 40 }, { label: 'B', value: 65 }, { label: 'C', value: 90 }], 'Dados [{label, value}]', { label: 'string', value: 'number' }, 10),
      unit: P.str('', 'Unidade (sufixo)', 12),
      prefix: P.str('', 'Prefixo', 6),
      decimals: P.num(0, 'Casas decimais', 0, 3, 1),
      highlight: P.num(-1, 'Barra em destaque (índice, -1 = maior)', -1, 9, 1),
      orientation: P.enumOf('vertical', 'Orientação', ['vertical', 'horizontal']),
      source: P.str('', 'Fonte dos dados', 120),
      layout: P.enumOf('panel', 'Layout', ['panel', 'full'])
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.6, 0.6);
      const full = p.layout === 'full';
      const bx = full ? W * 0.08 : W * 0.14, by = full ? H * 0.1 : H * 0.14;
      const bw = full ? W * 0.84 : W * 0.72, bh = full ? H * 0.8 : H * 0.72;
      if (!full) panel(ctx, bx, by, bw, bh, th, k, env.live);
      else { ctx.fillStyle = rgba(th.panel, 0.92 * env.live); ctx.fillRect(0, 0, W, H); }
      const data = p.data.length ? p.data : [{ label: '—', value: 0 }];
      const max = Math.max(1e-9, ...data.map(x => Math.abs(num(x.value))));
      let hi = Math.round(p.highlight);
      if (hi < 0 || hi >= data.length) hi = data.reduce((m, x, i) => (num(x.value) > num(data[m].value) ? i : m), 0);
      const pad = 44 * k;
      ctx.save();
      ctx.globalAlpha *= env.pout;
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'left';
      ctx.font = font(700, 40 * k, th.fontDisplay);
      ctx.fillStyle = th.ink;
      ctx.globalAlpha = env.pout * E.outCubic(seg(t, 0.1, 0.6));
      ctx.fillText(p.title, bx + pad, by + pad + 30 * k, bw - pad * 2);
      const top = by + pad + 80 * k, bottom = by + bh - pad - (p.source ? 40 : 10) * k;
      const left = bx + pad, right = bx + bw - pad;
      const n = data.length;
      ctx.globalAlpha = env.pout;
      if (p.orientation === 'horizontal') {
        const rowH = (bottom - top) / n;
        ctx.font = font(400, Math.min(30 * k, rowH * 0.35), th.fontDisplay);
        const labelW = Math.min((right - left) * 0.3, Math.max(...data.map(x => ctx.measureText(String(x.label)).width)) + 20 * k);
        data.forEach((item, i) => {
          const gp = E.outQuart(seg(t, 0.4 + i * 0.12, 1.3 + i * 0.12));
          const y = top + i * rowH + rowH * 0.18;
          const h = rowH * 0.64;
          const w = (right - left - labelW - 120 * k) * (Math.abs(num(item.value)) / max) * gp;
          ctx.fillStyle = th.inkSoft;
          ctx.textAlign = 'right';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(item.label), left + labelW - 16 * k, y + h / 2, labelW - 16 * k);
          ctx.fillStyle = i === hi ? th.accent : rgba(th.ink, 0.28);
          roundRect(ctx, left + labelW, y, Math.max(0.5, w), h, 4 * k);
          ctx.fill();
          ctx.fillStyle = th.ink;
          ctx.font = font(700, Math.min(30 * k, rowH * 0.36), th.fontDisplay);
          drawTabular(ctx, `${p.prefix}${formatNumber(num(item.value) * gp, p.decimals, th.locale)}${p.unit}`, left + labelW + w + 14 * k, y + h / 2, 'left');
          ctx.font = font(400, Math.min(30 * k, rowH * 0.35), th.fontDisplay);
        });
      } else {
        const colW = (right - left) / n;
        const barW = Math.min(colW * 0.62, 160 * k);
        const chartBottom = bottom - 50 * k;
        ctx.strokeStyle = rgba(th.ink, 0.18);
        ctx.lineWidth = Math.max(1, k);
        ctx.beginPath(); ctx.moveTo(left, chartBottom); ctx.lineTo(right, chartBottom); ctx.stroke();
        data.forEach((item, i) => {
          const gp = E.outQuart(seg(t, 0.4 + i * 0.12, 1.3 + i * 0.12));
          const h = (chartBottom - top - 50 * k) * (Math.abs(num(item.value)) / max) * gp;
          const x = left + colW * i + (colW - barW) / 2;
          ctx.fillStyle = i === hi ? th.accent : rgba(th.ink, 0.28);
          roundRect(ctx, x, chartBottom - h, barW, Math.max(0.5, h), 4 * k);
          ctx.fill();
          ctx.fillStyle = th.ink;
          ctx.font = font(700, Math.min(34 * k, barW * 0.32), th.fontDisplay);
          ctx.textBaseline = 'alphabetic';
          drawTabular(ctx, `${p.prefix}${formatNumber(num(item.value) * gp, p.decimals, th.locale)}${p.unit}`, x + barW / 2, chartBottom - h - 14 * k, 'center');
          ctx.font = font(400, Math.min(26 * k, colW * 0.2), th.fontDisplay);
          ctx.fillStyle = th.inkSoft;
          ctx.textAlign = 'center';
          ctx.fillText(String(item.label), x + barW / 2, chartBottom + 36 * k, colW * 0.95);
        });
      }
      if (p.source) {
        ctx.globalAlpha = env.pout * seg(t, 0.8, 1.3);
        ctx.font = font(400, 18 * k, th.fontDisplay);
        ctx.fillStyle = rgba(th.inkSoft, 0.8);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(`Fonte: ${p.source}`, left, by + bh - pad * 0.7, bw - pad * 2);
      }
      ctx.restore();
    }
  });

  /* 8. Gráfico de linha ---------------------------------------------- */
  define('line-chart', {
    category: 'data',
    label: 'Gráfico de linha',
    description: 'Linha que se desenha da esquerda para a direita com área suave, ponto na ponta e valor final. Para tendências ao longo do tempo.',
    defaultDuration: 6,
    params: {
      title: P.str('Evolução', 'Título', 80),
      data: P.list([{ label: 'Jan', value: 12 }, { label: 'Fev', value: 18 }, { label: 'Mar', value: 15 }, { label: 'Abr', value: 27 }, { label: 'Mai', value: 34 }], 'Dados [{label, value}]', { label: 'string', value: 'number' }, 24),
      unit: P.str('', 'Unidade', 12),
      prefix: P.str('', 'Prefixo', 6),
      decimals: P.num(0, 'Casas decimais', 0, 3, 1),
      source: P.str('', 'Fonte dos dados', 120),
      accentKey: P.enumOf('accent', 'Cor', COLOR_KEYS)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.6, 0.6);
      const color = th[p.accentKey] || th.accent;
      const bx = W * 0.12, by = H * 0.13, bw = W * 0.76, bh = H * 0.74;
      panel(ctx, bx, by, bw, bh, th, k, env.live);
      const data = p.data.length >= 2 ? p.data : [{ label: '', value: 0 }, { label: '', value: 0 }];
      const vals = data.map(x => num(x.value));
      const lo = Math.min(0, ...vals), hi = Math.max(...vals, lo + 1e-9);
      const pad = 48 * k;
      const left = bx + pad + 10 * k, right = bx + bw - pad - 90 * k, top = by + pad + 90 * k, bottom = by + bh - pad - (p.source ? 76 : 50) * k;
      ctx.save();
      ctx.globalAlpha *= env.pout;
      ctx.globalAlpha = env.pout * E.outCubic(seg(t, 0.1, 0.6));
      ctx.font = font(700, 40 * k, th.fontDisplay);
      ctx.fillStyle = th.ink;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(p.title, bx + pad, by + pad + 30 * k, bw - pad * 2);
      ctx.globalAlpha = env.pout;
      // grade
      ctx.strokeStyle = rgba(th.ink, 0.1);
      ctx.lineWidth = Math.max(1, k);
      for (let i = 0; i <= 3; i++) { const y = lerp(bottom, top, i / 3); ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke(); }
      const pts = data.map((x, i) => ({ x: lerp(left, right, i / (data.length - 1)), y: lerp(bottom, top, (num(x.value) - lo) / (hi - lo)) }));
      const prog = E.inOutCubic(seg(t, 0.45, Math.min(d * 0.7, 2.6)));
      // área
      const total = polyLength(pts);
      ctx.save();
      ctx.beginPath();
      ctx.rect(left - 2, top - 40 * k, (right - left) * prog + 4, bottom - top + 40 * k);
      ctx.clip();
      const g = ctx.createLinearGradient(0, top, 0, bottom);
      g.addColorStop(0, rgba(color, 0.32));
      g.addColorStop(1, rgba(color, 0));
      ctx.beginPath();
      ctx.moveTo(pts[0].x, bottom);
      pts.forEach(q => ctx.lineTo(q.x, q.y));
      ctx.lineTo(pts[pts.length - 1].x, bottom);
      ctx.closePath();
      ctx.fillStyle = g;
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(2, 5 * k);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const tip = drawPartial(ctx, pts, prog);
      if (total > 0 && prog > 0) {
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(tip.x, tip.y, 9 * k, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = th.panel;
        ctx.beginPath(); ctx.arc(tip.x, tip.y, 4 * k, 0, Math.PI * 2); ctx.fill();
        // valor na ponta (interpolado entre os pontos)
        const fx = (tip.x - left) / Math.max(1, right - left) * (data.length - 1);
        const i0 = Math.floor(clamp(fx, 0, data.length - 1)), i1 = Math.min(data.length - 1, i0 + 1);
        const v = lerp(vals[i0], vals[i1], fx - i0);
        ctx.fillStyle = th.ink;
        ctx.font = font(700, 32 * k, th.fontDisplay);
        ctx.textBaseline = 'middle';
        drawTabular(ctx, `${p.prefix}${formatNumber(v, p.decimals, th.locale)}${p.unit}`, tip.x + 18 * k, tip.y - 28 * k, 'left');
      }
      ctx.font = font(400, 22 * k, th.fontDisplay);
      ctx.fillStyle = th.inkSoft;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const every = Math.max(1, Math.ceil(data.length / 8));
      data.forEach((x, i) => { if (i % every === 0 || i === data.length - 1) ctx.fillText(String(x.label), pts[i].x, bottom + 34 * k); });
      if (p.source) {
        ctx.globalAlpha = env.pout * seg(t, 0.8, 1.3);
        ctx.font = font(400, 18 * k, th.fontDisplay);
        ctx.textAlign = 'left';
        ctx.fillText(`Fonte: ${p.source}`, bx + pad, by + bh - pad * 0.7, bw - pad * 2);
      }
      ctx.restore();
    }
  });

  /* 9. Contador animado ---------------------------------------------- */
  define('counter', {
    category: 'data',
    label: 'Contador animado',
    description: 'Número grande que conta até o valor com desaceleração suave e dígitos de largura fixa. Para estatísticas e resultados.',
    defaultDuration: 3.5,
    params: {
      from: P.num(0, 'De', -1e12, 1e12),
      to: P.num(1250, 'Até', -1e12, 1e12),
      decimals: P.num(0, 'Casas decimais', 0, 3, 1),
      prefix: P.str('', 'Prefixo', 8),
      suffix: P.str('', 'Sufixo', 12),
      label: P.str('o que o número significa', 'Legenda', 90),
      position: P.enumOf('center', 'Posição', ['center', 'left', 'right', 'lower-left']),
      panel: P.bool(true, 'Painel'),
      countDuration: P.num(1.6, 'Duração da contagem (s)', 0.2, 10, 0.1)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.5, 0.5);
      const pos = { center: [0.5, 0.5], left: [0.28, 0.5], right: [0.72, 0.5], 'lower-left': [0.22, 0.76] }[p.position] || [0.5, 0.5];
      const cx = pos[0] * W, cy = pos[1] * H;
      const v = lerp(p.from, p.to, E.outExpo(seg(t, 0.15, 0.15 + p.countDuration)));
      const str = `${p.prefix}${formatNumber(v, p.decimals, th.locale)}${p.suffix}`;
      const finalStr = `${p.prefix}${formatNumber(p.to, p.decimals, th.locale)}${p.suffix}`;
      let size = 150 * k;
      ctx.font = font(700, size, th.fontDisplay);
      const maxW = W * (p.position === 'center' ? 0.8 : 0.42);
      const fw = ctx.measureText(finalStr).width;
      if (fw > maxW) size *= maxW / fw;
      ctx.font = font(700, size, th.fontDisplay);
      const boxW = Math.max(ctx.measureText(finalStr).width, 320 * k) + 90 * k;
      const boxH = size * 1.15 + (p.label ? 70 * k : 30 * k);
      const rise = (1 - E.outCubic(env.pin)) * 24 * k;
      if (p.panel) panel(ctx, cx - boxW / 2, cy - boxH / 2 + rise, boxW, boxH, th, k, env.live);
      ctx.save();
      ctx.globalAlpha *= env.live;
      ctx.fillStyle = th.ink;
      ctx.textBaseline = 'middle';
      const numY = cy - (p.label ? 22 * k : 0) + rise;
      drawTabular(ctx, str, cx, numY, 'center');
      if (p.label) {
        ctx.font = font(400, 28 * k, th.fontDisplay);
        ctx.fillStyle = th.inkSoft;
        ctx.textAlign = 'center';
        ctx.fillText(p.label, cx, numY + size * 0.58 + 10 * k, boxW - 40 * k);
      }
      // filete de acento que acompanha a contagem
      const lp = E.outExpo(seg(t, 0.15, 0.15 + p.countDuration));
      ctx.fillStyle = th.accent;
      ctx.fillRect(cx - (boxW * 0.3) * lp, cy + boxH / 2 - 6 * k + rise, boxW * 0.6 * lp, 3 * k);
      ctx.restore();
    }
  });

  /* 10. Comparação antes/depois -------------------------------------- */
  define('comparison', {
    category: 'explainer',
    label: 'Comparação antes/depois',
    description: 'Duas colunas lado a lado (antes/depois, errado/certo, opção A/B) com itens que entram em sequência e divisor animado.',
    defaultDuration: 6,
    params: {
      leftTitle: P.str('Antes', 'Título esquerdo', 40),
      rightTitle: P.str('Depois', 'Título direito', 40),
      leftItems: P.strings(['Processo manual', 'Horas de retrabalho'], 'Itens à esquerda', 6),
      rightItems: P.strings(['Fluxo automático', 'Minutos por tarefa'], 'Itens à direita', 6),
      leftValue: P.str('', 'Valor esquerdo (opcional)', 20),
      rightValue: P.str('', 'Valor direito (opcional)', 20),
      tone: P.enumOf('negative-positive', 'Tom', ['negative-positive', 'neutral'])
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.7, 0.5);
      const gap = 40 * k;
      const cw = W * 0.36;
      const rowsN = Math.max(p.leftItems.length, p.rightItems.length);
      const ch = Math.min(H * 0.8, (150 + ((p.leftValue || p.rightValue) ? 100 : 0) + rowsN * 68) * k);
      const y = (H - ch) / 2 + (1 - E.outCubic(env.pin)) * 30 * k;
      const lx = W / 2 - gap / 2 - cw, rx = W / 2 + gap / 2;
      const cols = [
        { x: lx, title: p.leftTitle, items: p.leftItems, value: p.leftValue, color: p.tone === 'neutral' ? th.inkSoft : th.negative, delay: 0, mark: p.tone === 'neutral' ? 'dot' : 'x' },
        { x: rx, title: p.rightTitle, items: p.rightItems, value: p.rightValue, color: p.tone === 'neutral' ? th.accent : th.positive, delay: 0.35, mark: p.tone === 'neutral' ? 'dot' : 'check' }
      ];
      for (const c of cols) {
        const a = E.outCubic(seg(t, c.delay, c.delay + 0.6)) * env.pout;
        panel(ctx, c.x, y, cw, ch, th, k, a);
        ctx.save();
        ctx.globalAlpha *= a;
        ctx.fillStyle = c.color;
        ctx.fillRect(c.x, y, cw, 5 * k);
        ctx.font = font(700, 22 * k, th.fontDisplay);
        setSpacing(ctx, 5 * k);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(String(c.title).toUpperCase(), c.x + 36 * k, y + 64 * k);
        setSpacing(ctx, 0);
        let iy = y + 112 * k;
        if (c.value) {
          ctx.fillStyle = th.ink;
          ctx.font = font(700, 76 * k, th.fontDisplay);
          ctx.fillText(c.value, c.x + 34 * k, iy + 48 * k, cw - 68 * k);
          iy += 100 * k;
        }
        c.items.forEach((it, i) => {
          const ip = E.outCubic(seg(t, c.delay + 0.5 + i * 0.22, c.delay + 0.95 + i * 0.22));
          if (ip <= 0) return;
          ctx.globalAlpha = a * ip;
          const mx = c.x + 50 * k, my = iy + i * 68 * k;
          ctx.strokeStyle = c.color;
          ctx.lineWidth = 4 * k;
          ctx.lineCap = 'round';
          ctx.beginPath();
          if (c.mark === 'check') { ctx.moveTo(mx - 11 * k, my); ctx.lineTo(mx - 3 * k, my + 9 * k); ctx.lineTo(mx + 13 * k, my - 10 * k); } else if (c.mark === 'x') { ctx.moveTo(mx - 9 * k, my - 9 * k); ctx.lineTo(mx + 9 * k, my + 9 * k); ctx.moveTo(mx + 9 * k, my - 9 * k); ctx.lineTo(mx - 9 * k, my + 9 * k); } else { ctx.arc(mx, my, 5 * k, 0, Math.PI * 2); }
          ctx.stroke();
          ctx.fillStyle = th.ink;
          ctx.font = font(400, 32 * k, th.fontDisplay);
          ctx.textBaseline = 'middle';
          ctx.fillText(it, mx + 30 * k + (1 - ip) * 12 * k, my, cw - 110 * k);
          ctx.textBaseline = 'alphabetic';
        });
        ctx.restore();
      }
    }
  });

  /* 11. Cartão informativo ------------------------------------------- */
  define('info-card', {
    category: 'explainer',
    label: 'Cartão informativo',
    description: 'Painel com sobretítulo, título e tópicos que entram um a um. Define conceitos, lista passos ou resume uma ideia sem cobrir o rosto (lado configurável).',
    defaultDuration: 5,
    params: {
      kicker: P.str('Conceito', 'Sobretítulo', 40),
      title: P.str('A ideia em uma linha', 'Título', 90),
      body: P.text('', 'Texto (opcional)', 300),
      bullets: P.strings(['Primeiro ponto', 'Segundo ponto', 'Terceiro ponto'], 'Tópicos', 6),
      side: P.enumOf('right', 'Lado', ['right', 'left', 'center']),
      numbered: P.bool(false, 'Numerar tópicos'),
      width: P.num(0.38, 'Largura (fração)', 0.25, 0.8, 0.01)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.7, 0.5);
      const w = W * p.width;
      const x = p.side === 'left' ? W * 0.06 : p.side === 'center' ? (W - w) / 2 : W * 0.94 - w;
      const pad = 40 * k;
      ctx.font = font(700, 46 * k, th.fontDisplay);
      const titleLines = wrap(ctx, p.title, w - pad * 2, 3);
      ctx.font = font(400, 28 * k, th.fontDisplay);
      const bodyLines = p.body ? wrap(ctx, p.body, w - pad * 2, 6) : [];
      const h = pad * 2 + 40 * k + titleLines.length * 54 * k + (bodyLines.length ? 16 * k + bodyLines.length * 38 * k : 0) + (p.bullets.length ? 22 * k + p.bullets.length * 56 * k : 0);
      const y = (H - h) / 2;
      const slide = (1 - E.outCubic(env.pin)) * (p.side === 'left' ? -40 : p.side === 'right' ? 40 : 0) * k;
      panel(ctx, x + slide, y, w, h, th, k, env.live);
      ctx.save();
      ctx.globalAlpha *= env.live;
      ctx.translate(slide, 0);
      let cy = y + pad;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      if (p.kicker) {
        ctx.font = font(700, 20 * k, th.fontDisplay);
        setSpacing(ctx, 5 * k);
        ctx.fillStyle = th.accent;
        ctx.fillText(p.kicker.toUpperCase(), x + pad, cy);
        setSpacing(ctx, 0);
      }
      cy += 40 * k;
      ctx.font = font(700, 46 * k, th.fontDisplay);
      ctx.fillStyle = th.ink;
      for (const l of titleLines) { ctx.fillText(l, x + pad, cy); cy += 54 * k; }
      if (bodyLines.length) {
        cy += 16 * k;
        ctx.font = font(400, 28 * k, th.fontDisplay);
        ctx.fillStyle = th.inkSoft;
        for (const l of bodyLines) { ctx.fillText(l, x + pad, cy); cy += 38 * k; }
      }
      if (p.bullets.length) {
        cy += 22 * k;
        p.bullets.forEach((b, i) => {
          const ip = E.outCubic(seg(t, 0.55 + i * 0.3, 0.95 + i * 0.3));
          ctx.globalAlpha = env.live * ip;
          const bx = x + pad + (1 - ip) * 14 * k;
          if (p.numbered) {
            ctx.font = font(700, 24 * k, th.fontMono);
            ctx.fillStyle = th.accent;
            ctx.fillText(String(i + 1).padStart(2, '0'), bx, cy + 4 * k);
          } else {
            ctx.fillStyle = th.accent;
            ctx.fillRect(bx, cy + 14 * k, 14 * k, 4 * k);
          }
          ctx.font = font(400, 32 * k, th.fontDisplay);
          ctx.fillStyle = th.ink;
          ctx.fillText(b, bx + 46 * k, cy, w - pad * 2 - 46 * k);
          cy += 56 * k;
        });
      }
      ctx.restore();
    }
  });

  /* 12. Diagrama de fluxo -------------------------------------------- */
  define('diagram', {
    category: 'explainer',
    label: 'Diagrama de fluxo',
    description: 'Nós conectados que aparecem em sequência com conexões que se desenham; "activeStep" destaca a etapa sendo explicada.',
    defaultDuration: 7,
    params: {
      title: P.str('', 'Título', 80),
      nodes: P.list([{ id: 'a', label: 'Entrada' }, { id: 'b', label: 'Processamento' }, { id: 'c', label: 'Resultado' }], 'Nós [{id, label, x?, y?}]', { id: 'string', label: 'string', x: 'number', y: 'number' }, 8),
      edges: P.list([], 'Conexões [{from, to, label?}] (vazio = sequência)', { from: 'string', to: 'string', label: 'string' }, 12),
      layout: P.enumOf('row', 'Layout', ['row', 'column', 'manual']),
      activeStep: P.num(-1, 'Etapa ativa (índice; -1 = acompanha a revelação)', -1, 7, 1),
      stepDuration: P.num(0.9, 'Intervalo entre etapas (s)', 0.2, 5, 0.1)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.5, 0.5);
      const nodes = p.nodes.length ? p.nodes : [{ id: 'a', label: '—' }];
      const n = nodes.length;
      const pos = nodes.map((nd, i) => {
        if (p.layout === 'manual' && Number.isFinite(+nd.x) && Number.isFinite(+nd.y)) return { x: +nd.x * W, y: +nd.y * H };
        if (p.layout === 'column') return { x: W / 2, y: lerp(H * 0.2, H * 0.82, n === 1 ? 0.5 : i / (n - 1)) };
        return { x: lerp(W * 0.16, W * 0.84, n === 1 ? 0.5 : i / (n - 1)), y: H * 0.54 };
      });
      const byId = new Map(nodes.map((nd, i) => [String(nd.id || i), i]));
      const edges = p.edges.length ? p.edges.map(e => ({ a: byId.get(String(e.from)), b: byId.get(String(e.to)), label: e.label })).filter(e => e.a !== undefined && e.b !== undefined) : nodes.slice(1).map((_, i) => ({ a: i, b: i + 1 }));
      const step = p.stepDuration;
      const revealAt = i => 0.3 + i * step;
      ctx.font = font(700, 30 * k, th.fontDisplay);
      const nodeW = Math.min(p.layout === 'column' ? W * 0.4 : (W * 0.72) / n, Math.max(...nodes.map(nd => ctx.measureText(String(nd.label)).width)) + 70 * k);
      const nodeH = 92 * k;
      const live = Math.floor((t - 0.3) / step);
      const active = p.activeStep >= 0 ? Math.round(p.activeStep) : clamp(live, 0, n - 1);
      ctx.save();
      ctx.globalAlpha *= env.pout;
      if (p.title) {
        ctx.globalAlpha = env.pout * seg(t, 0, 0.5);
        ctx.font = font(700, 42 * k, th.fontDisplay);
        ctx.fillStyle = th.ink;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(p.title, W / 2, H * 0.14);
        ctx.globalAlpha = env.pout;
      }
      // conexões
      for (const e of edges) {
        const A = pos[e.a], B = pos[e.b];
        const ep = E.inOutCubic(seg(t, revealAt(Math.max(e.a, e.b)) - step * 0.6, revealAt(Math.max(e.a, e.b)) - step * 0.05));
        if (ep <= 0) continue;
        const ang = Math.atan2(B.y - A.y, B.x - A.x);
        const ox = Math.cos(ang), oy = Math.sin(ang);
        const ra = Math.abs(ox) * nodeW / 2 + Math.abs(oy) * nodeH / 2 + 10 * k;
        const pts = [{ x: A.x + ox * ra, y: A.y + oy * ra }, { x: B.x - ox * ra, y: B.y - oy * ra }];
        ctx.strokeStyle = rgba(th.ink, 0.55);
        ctx.lineWidth = Math.max(1.5, 3 * k);
        ctx.lineCap = 'round';
        const tip = drawPartial(ctx, pts, ep);
        if (ep > 0.9) arrowHead(ctx, tip, 16 * k, rgba(th.ink, 0.7));
        if (e.label && ep > 0.6) {
          ctx.font = font(400, 22 * k, th.fontDisplay);
          ctx.fillStyle = th.inkSoft;
          ctx.textAlign = 'center';
          ctx.fillText(e.label, (pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2 - 16 * k);
        }
      }
      // nós
      nodes.forEach((nd, i) => {
        const np = E.outBack(seg(t, revealAt(i), revealAt(i) + 0.45));
        if (np <= 0) return;
        const P0 = pos[i];
        const isActive = i === active;
        ctx.save();
        ctx.translate(P0.x, P0.y);
        ctx.scale(0.85 + 0.15 * np, 0.85 + 0.15 * np);
        panel(ctx, -nodeW / 2, -nodeH / 2, nodeW, nodeH, th, k, clamp(np), { radius: 12, fill: isActive ? th.accent : th.panel, fillAlpha: isActive ? 1 : th.panelOpacity });
        ctx.globalAlpha *= clamp(np);
        ctx.font = font(700, 30 * k, th.fontDisplay);
        ctx.fillStyle = isActive ? '#141416' : th.ink;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(nd.label), 0, 0, nodeW - 30 * k);
        ctx.restore();
      });
      ctx.restore();
    }
  });

  /* 13. Animação de interface ---------------------------------------- */
  define('ui-mock', {
    category: 'explainer',
    label: 'Animação de interface',
    description: 'Janela de aplicativo genérica com digitação em um campo, cursor que clica no botão e resultado que aparece. Identificada como "Exemplo" por padrão — não simula telas reais de terceiros.',
    defaultDuration: 6,
    params: {
      windowTitle: P.str('Aplicativo', 'Título da janela', 40),
      fieldLabel: P.str('Pergunta', 'Rótulo do campo', 40),
      typed: P.str('Como automatizar esta tarefa?', 'Texto digitado', 120),
      button: P.str('Enviar', 'Botão', 20),
      result: P.text('Resultado aparece aqui', 'Resultado', 240),
      badge: P.str('Exemplo', 'Selo', 20),
      typeSpeed: P.num(18, 'Caracteres por segundo', 4, 60, 1)
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.6, 0.5);
      const w = W * 0.62;
      ctx.font = font(400, 28 * k, th.fontDisplay);
      const resultLines = Math.max(1, wrap(ctx, p.result, w - 96 * k - 50 * k, 5).length);
      const h = Math.min(H * 0.86, (110 + 74 + 50 + 48 + resultLines * 40 + 40) * k);
      const x = (W - w) / 2, y = (H - h) / 2 + (1 - E.outCubic(env.pin)) * 30 * k;
      panel(ctx, x, y, w, h, th, k, env.live, { fill: '#1B1B1E', fillAlpha: 0.97 });
      ctx.save();
      ctx.globalAlpha *= env.live;
      // barra da janela
      ctx.fillStyle = rgba(th.ink, 0.06);
      roundRect(ctx, x, y, w, 56 * k, th.radius * k);
      ctx.fill();
      ['#E0614A', '#E8B04B', '#8BC34A'].forEach((c, i) => { ctx.fillStyle = rgba(c, 0.85); ctx.beginPath(); ctx.arc(x + (28 + i * 26) * k, y + 28 * k, 7 * k, 0, Math.PI * 2); ctx.fill(); });
      ctx.font = font(400, 22 * k, th.fontDisplay);
      ctx.fillStyle = th.inkSoft;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(p.windowTitle, x + w / 2, y + 28 * k);
      if (p.badge) {
        ctx.font = font(700, 16 * k, th.fontDisplay);
        const bw = ctx.measureText(p.badge.toUpperCase()).width + 24 * k;
        ctx.fillStyle = rgba(th.accent, 0.2);
        roundRect(ctx, x + w - bw - 20 * k, y + 14 * k, bw, 28 * k, 14 * k);
        ctx.fill();
        ctx.fillStyle = th.accent;
        ctx.fillText(p.badge.toUpperCase(), x + w - bw / 2 - 20 * k, y + 28 * k);
      }
      // campo
      const pad = 48 * k;
      const fx = x + pad, fy = y + 110 * k, fw = w - pad * 2 - 190 * k, fh = 74 * k;
      ctx.textAlign = 'left';
      ctx.font = font(700, 20 * k, th.fontDisplay);
      ctx.fillStyle = th.inkSoft;
      ctx.fillText(p.fieldLabel, fx, fy - 18 * k);
      ctx.strokeStyle = rgba(th.ink, 0.22);
      ctx.lineWidth = Math.max(1, 2 * k);
      roundRect(ctx, fx, fy, fw, fh, 10 * k);
      ctx.stroke();
      const typeStart = 0.7;
      const nChars = Math.floor(clamp((t - typeStart) * p.typeSpeed, 0, p.typed.length));
      const typedText = p.typed.slice(0, nChars);
      ctx.font = font(400, 28 * k, th.fontDisplay);
      ctx.fillStyle = th.ink;
      ctx.save();
      ctx.beginPath(); ctx.rect(fx + 10 * k, fy, fw - 20 * k, fh); ctx.clip();
      const twFull = ctx.measureText(typedText).width;
      const shift = Math.max(0, twFull - (fw - 50 * k));
      ctx.fillText(typedText, fx + 22 * k - shift, fy + fh / 2);
      const typingDone = typeStart + p.typed.length / p.typeSpeed;
      if (Math.floor(t * 2.2) % 2 === 0 || t < typingDone) ctx.fillRect(fx + 24 * k + twFull - shift, fy + fh * 0.25, 2.5 * k, fh * 0.5);
      ctx.restore();
      // botão + cursor
      const bx = fx + fw + 20 * k, bwid = 170 * k;
      const clickAt = typingDone + 0.55;
      const pressed = t >= clickAt && t < clickAt + 0.16;
      ctx.fillStyle = pressed ? rgba(th.accent, 0.75) : th.accent;
      roundRect(ctx, bx, fy, bwid, fh, 10 * k);
      ctx.fill();
      ctx.font = font(700, 26 * k, th.fontDisplay);
      ctx.fillStyle = '#141416';
      ctx.textAlign = 'center';
      ctx.fillText(p.button, bx + bwid / 2, fy + fh / 2);
      const cp = E.inOutCubic(seg(t, typingDone - 0.1, clickAt));
      const cxp = lerp(x + w * 0.55, bx + bwid * 0.6, cp), cyp = lerp(y + h * 0.82, fy + fh * 0.62, cp);
      if (t >= clickAt) {
        const rp = seg(t, clickAt, clickAt + 0.5);
        ctx.strokeStyle = rgba(th.ink, (1 - rp) * 0.7);
        ctx.lineWidth = 2 * k;
        ctx.beginPath(); ctx.arc(cxp, cyp, 10 * k + rp * 34 * k, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = '#141416';
      ctx.lineWidth = 1.5 * k;
      ctx.beginPath();
      ctx.moveTo(cxp, cyp); ctx.lineTo(cxp, cyp + 30 * k); ctx.lineTo(cxp + 8 * k, cyp + 23 * k); ctx.lineTo(cxp + 14 * k, cyp + 35 * k); ctx.lineTo(cxp + 19 * k, cyp + 33 * k); ctx.lineTo(cxp + 13 * k, cyp + 21 * k); ctx.lineTo(cxp + 23 * k, cyp + 21 * k); ctx.closePath();
      ctx.fill(); ctx.stroke();
      // resultado
      const rp2 = E.outCubic(seg(t, clickAt + 0.3, clickAt + 0.9));
      if (rp2 > 0) {
        ctx.globalAlpha = env.live * rp2;
        const ry = fy + fh + 50 * k + (1 - rp2) * 16 * k;
        ctx.fillStyle = rgba(th.ink, 0.05);
        roundRect(ctx, fx, ry, w - pad * 2, y + h - ry - pad * 0.8, 10 * k);
        ctx.fill();
        ctx.fillStyle = th.accent;
        ctx.fillRect(fx, ry, 4 * k, y + h - ry - pad * 0.8);
        ctx.font = font(400, 28 * k, th.fontDisplay);
        ctx.fillStyle = th.ink;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        const lines = wrap(ctx, p.result, w - pad * 2 - 50 * k, 5);
        lines.forEach((l, i) => {
          const lp = seg(t, clickAt + 0.45 + i * 0.18, clickAt + 0.7 + i * 0.18);
          ctx.globalAlpha = env.live * rp2 * lp;
          ctx.fillText(l, fx + 28 * k, ry + 24 * k + i * 40 * k);
        });
      }
      ctx.restore();
    }
  });

  /* 14. Frase cinética ----------------------------------------------- */
  define('kinetic-text', {
    category: 'titles',
    label: 'Frase cinética',
    description: 'Frase de impacto revelada palavra por palavra, com palavras-chave em cor de acento ou serifa. Para ganchos e destaques de expressões.',
    defaultDuration: 3,
    params: {
      text: P.str('Uma frase que merece destaque', 'Texto', 120),
      emphasis: P.strings([], 'Palavras em destaque', 8),
      emphasisStyle: P.enumOf('accent', 'Destaque', ['accent', 'serif', 'underline']),
      align: P.enumOf('center', 'Alinhamento', ['center', 'left']),
      y: P.num(0.5, 'Posição vertical', 0.1, 0.9, 0.01),
      size: P.num(84, 'Tamanho (px @1080)', 24, 200, 1),
      wordInterval: P.num(0.12, 'Intervalo entre palavras (s)', 0.03, 1, 0.01),
      scrim: P.num(0.0, 'Escurecer fundo', 0, 1, 0.05),
      uppercase: P.bool(false, 'Caixa alta')
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const env = envelope(t, d, 0.3, 0.4);
      if (p.scrim > 0) { ctx.fillStyle = rgba(th.shade, p.scrim * env.live); ctx.fillRect(0, 0, W, H); }
      const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w%$]/g, '');
      const emph = new Set(p.emphasis.map(norm));
      const words = String(p.uppercase ? p.text.toUpperCase() : p.text).split(/\s+/).filter(Boolean);
      const size = p.size * k;
      const maxW = W * 0.82;
      const items = words.map((w, i) => {
        const isE = emph.has(norm(w));
        const f = isE && p.emphasisStyle === 'serif' ? font(400, size * 1.08, th.fontSerif, true) : font(700, size, th.fontDisplay);
        ctx.font = f;
        return { w, i, isE, f, width: ctx.measureText(w).width };
      });
      ctx.font = font(700, size, th.fontDisplay);
      const space = ctx.measureText(' ').width;
      const lines = [];
      let cur = [], cw = 0;
      for (const it of items) {
        if (cur.length && cw + space + it.width > maxW) { lines.push({ items: cur, width: cw }); cur = []; cw = 0; }
        cw += (cur.length ? space : 0) + it.width;
        cur.push(it);
      }
      if (cur.length) lines.push({ items: cur, width: cw });
      const lh = size * 1.18;
      let y = H * p.y - ((lines.length - 1) * lh) / 2;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      for (const line of lines) {
        let x = p.align === 'left' ? W * 0.09 : (W - line.width) / 2;
        for (const it of line.items) {
          const wp = E.outCubic(seg(t, 0.05 + it.i * p.wordInterval, 0.05 + it.i * p.wordInterval + 0.35));
          ctx.save();
          ctx.globalAlpha *= wp * env.pout;
          ctx.font = it.f;
          ctx.shadowColor = 'rgba(0,0,0,0.5)';
          ctx.shadowBlur = 18 * k;
          ctx.fillStyle = it.isE && p.emphasisStyle === 'accent' ? th.accent : th.ink;
          ctx.fillText(it.w, x, y + (1 - wp) * 22 * k);
          if (it.isE && p.emphasisStyle === 'underline') {
            const up = E.inOutCubic(seg(t, 0.25 + it.i * p.wordInterval, 0.7 + it.i * p.wordInterval));
            ctx.shadowColor = 'transparent';
            ctx.fillStyle = th.accent;
            ctx.fillRect(x, y + size * 0.52, it.width * up, Math.max(3, size * 0.07));
          }
          ctx.restore();
          x += it.width + space;
        }
        y += lh;
      }
    }
  });

  /* ------------------------------------------------------------------ normalização de parâmetros */

  function normPoint(v, def) {
    const o = v && typeof v === 'object' ? v : {};
    return { x: clamp(num(o.x, def.x), -0.5, 1.5), y: clamp(num(o.y, def.y), -0.5, 1.5) };
  }

  /* Visualizador de áudio -------------------------------------------- */

  /**
   * Espectros por mídia (análise feita uma vez no servidor: src/core/audio/audio-spectrum.js). Chave "projeto|mídia".
   * get() devolve null enquanto a análise não chegou; o loader do ambiente busca (no Node lê do disco na hora,
   * no navegador pede ao servidor e redesenha quando chega). Valores 0..1 em escala de dB (−60..0).
   */
  const spectra = {
    store: new Map(),
    loader: null,
    set(key, data) { this.store.set(key, data); },
    get(key) {
      if (this.store.has(key)) return this.store.get(key);
      if (!this.loader) return null;
      const r = this.loader(key);
      if (r && r.frames) { this.store.set(key, r); return r; }
      return null;
    },
    frameAt(key, time) {
      const s = this.get(key);
      if (!s || !s.frames || !s.bands) return null;
      const n = Math.floor(s.frames.length / s.bands);
      if (!n) return null;
      const i = Math.max(0, Math.min(n - 1, Math.round(time * s.fps)));
      const out = new Array(s.bands);
      for (let b = 0; b < s.bands; b++) out[b] = s.frames[i * s.bands + b] / 255;
      return out;
    }
  };
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try { const loadSync = require('../core/audio/audio-spectrum').loadSync; spectra.loader = key => loadSync(key); } catch { /* sem disco: sem análise */ }
  }

  /** Mistura os espectros do que toca agora (o maior valor por banda, já com o ganho de cada clipe). */
  function liveBands(sources, n, sensitivity) {
    const vals = new Array(n).fill(0);
    for (const src of sources || []) {
      const f = spectra.frameAt(src.key, src.time);
      if (!f) continue;
      const g = src.gain > 0 ? (20 * Math.log10(src.gain)) / 60 : -1;
      const B = f.length;
      for (let i = 0; i < n; i++) {
        let raw, pos;
        if (n <= B) {
          // menos barras que bandas: cada barra mostra a banda mais forte que ela cobre (um tom puro não some)
          const a = Math.floor((i * B) / n), b = Math.max(a + 1, Math.floor(((i + 1) * B) / n));
          raw = 0; for (let j = a; j < b; j++) raw = Math.max(raw, f[j]);
          pos = (a + b - 1) / 2;
        } else {
          pos = (i / Math.max(1, n - 1)) * (B - 1);
          const a = Math.floor(pos), b = Math.min(B - 1, a + 1);
          raw = f[a] + (f[b] - f[a]) * (pos - a);
        }
        // música perde energia nos agudos: +12 dB de inclinação até a última banda para as barras ficarem equilibradas
        // (só onde há som: banda em silêncio continua no chão)
        const v = raw > 0 ? clamp((raw + g + 0.2 * (pos / (B - 1)) * Math.min(1, raw * 3)) * sensitivity) : 0;
        if (v > vals[i]) vals[i] = v;
      }
    }
    return vals;
  }

  define('audio-visualizer', {
    category: 'audio',
    label: 'Visualizador de áudio',
    description: 'Barras, onda ou círculo que reagem ao som que está tocando (voz, música, tudo). Para podcast, música e vídeos só com áudio.',
    defaultDuration: 10,
    params: {
      style: P.enumOf('bars', 'Estilo', ['bars', 'mirror', 'wave', 'circle']),
      bars: P.num(36, 'Barras', 8, 96, 1),
      color: P.color('', 'Cor'),
      y: P.num(0.78, 'Posição vertical', 0.1, 0.9, 0.01),
      size: P.num(0.2, 'Altura', 0.05, 0.6, 0.01),
      width: P.num(0.62, 'Largura', 0.15, 1, 0.01),
      sensitivity: P.num(1, 'Sensibilidade', 0.5, 2, 0.05),
      track: P.str('', 'Faixa (vazio = tudo que toca)', 40)
    },
    draw(ctx, p, t, d, W, H, th, k, extra) {
      const env = envelope(t, d, 0.35, 0.35);
      const n = Math.round(p.bars);
      const vals = liveBands(extra && extra.audio ? extra.audio(p.track) : [], n, p.sensitivity);
      const color = p.color || th.accent;
      const c2 = p.color ? p.color : th.accent2;
      const cx = W / 2, cy = H * p.y;
      const totalW = W * p.width, maxH = H * p.size;
      const grow = E.outCubic(env.live);
      ctx.save();
      ctx.globalAlpha *= env.live;
      if (p.style === 'circle') {
        const r = Math.min(W, H) * p.size * 0.9;
        ctx.lineCap = 'round';
        ctx.lineWidth = Math.max(2, (2 * Math.PI * r / n) * 0.5);
        for (let i = 0; i < n; i++) {
          const a = -Math.PI / 2 + (i / n) * Math.PI * 2;
          const len = (0.06 + vals[i] * 0.94) * r * 0.75 * grow;
          ctx.strokeStyle = i % 2 ? c2 : color;
          ctx.beginPath();
          ctx.moveTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
          ctx.lineTo(cx + Math.cos(a) * (r + len), cy + Math.sin(a) * (r + len));
          ctx.stroke();
        }
        ctx.strokeStyle = rgba(color, 0.35);
        ctx.lineWidth = Math.max(1.5, 2 * k);
        ctx.beginPath(); ctx.arc(cx, cy, r * 0.94, 0, Math.PI * 2); ctx.stroke();
      } else if (p.style === 'wave') {
        const pts = vals.map((v, i) => [cx - totalW / 2 + (i / (n - 1)) * totalW, (0.04 + v * 0.96) * maxH * 0.5 * grow]);
        const path = sign => {
          ctx.moveTo(pts[0][0], cy - sign * pts[0][1]);
          for (let i = 1; i < pts.length; i++) {
            const x0 = pts[i - 1][0], y0 = pts[i - 1][1], x1 = pts[i][0], y1 = pts[i][1];
            ctx.quadraticCurveTo(x0, cy - sign * y0, (x0 + x1) / 2, cy - sign * (y0 + y1) / 2);
          }
          ctx.lineTo(pts[pts.length - 1][0], cy - sign * pts[pts.length - 1][1]);
        };
        const g = ctx.createLinearGradient(cx - totalW / 2, 0, cx + totalW / 2, 0);
        g.addColorStop(0, rgba(color, 0)); g.addColorStop(0.15, rgba(color, 0.9)); g.addColorStop(0.85, rgba(c2, 0.9)); g.addColorStop(1, rgba(c2, 0));
        ctx.save();
        ctx.fillStyle = g; ctx.globalAlpha *= 0.35;
        ctx.beginPath(); path(1);
        for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(pts[i][0], cy + pts[i][1]);
        ctx.closePath(); ctx.fill();
        ctx.restore();
        ctx.strokeStyle = g; ctx.lineWidth = Math.max(2, 3 * k); ctx.lineJoin = 'round';
        ctx.beginPath(); path(1); ctx.stroke();
        ctx.beginPath(); path(-1); ctx.stroke();
      } else {
        const mirror = p.style === 'mirror';
        const slot = totalW / n, bw = Math.max(2, slot * 0.58);
        const g = ctx.createLinearGradient(0, cy - maxH, 0, cy + (mirror ? maxH : 0));
        g.addColorStop(0, c2); g.addColorStop(mirror ? 0.5 : 1, color); if (mirror) g.addColorStop(1, c2);
        ctx.fillStyle = g;
        for (let i = 0; i < n; i++) {
          const hgt = Math.max(bw, (0.03 + vals[i] * 0.97) * maxH * grow);
          const x = cx - totalW / 2 + i * slot + (slot - bw) / 2;
          roundRect(ctx, x, mirror ? cy - hgt / 2 : cy - hgt, bw, hgt, bw / 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
  });

  /* Sticker ------------------------------------------------------------ */
  // Formas em vetor numa caixa de 100×100 centrada em (0,0): `path` traça uma forma cheia, `line` devolve um traço
  // que se desenha. `text` = aceita o texto do usuário; `glyph` = sinal fixo; `over` = detalhe por cima.
  const STICKERS = {};
  const stk = (id, label, group, color, spec) => { STICKERS[id] = { id, label, group, color, ...spec }; };
  const polyPath = (c, pts) => { c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.closePath(); };
  const ringPts = (n, r1, r2, rot = -Math.PI / 2) => Array.from({ length: n * 2 }, (_, i) => { const r = i % 2 ? r2 : r1, a = rot + (i * Math.PI) / n; return [Math.cos(a) * r, Math.sin(a) * r]; });
  const ARROW = [[-46, -14], [6, -14], [6, -38], [48, 0], [6, 38], [6, 14], [-46, 14]];
  const PLUS = [[-11, -46], [11, -46], [11, -11], [46, -11], [46, 11], [11, 11], [11, 46], [-11, 46], [-11, 11], [-46, 11], [-46, -11], [-11, -11]];
  const circle = (c, r = 46) => { c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); };

  stk('circle', 'Círculo', 'Formas', '#4CC9F0', { path: c => circle(c) });
  stk('square', 'Quadrado', 'Formas', '#FF5D73', { path: c => roundRect(c, -44, -44, 88, 88, 14) });
  stk('triangle', 'Triângulo', 'Formas', '#3BCEAC', { path: c => polyPath(c, [[0, -44], [46, 36], [-46, 36]]) });
  stk('diamond', 'Losango', 'Formas', '#B388FF', { path: c => polyPath(c, [[0, -48], [40, 0], [0, 48], [-40, 0]]) });
  stk('hexagon', 'Hexágono', 'Formas', '#FF9F1C', { path: c => polyPath(c, ringPts(3, 46, 46, 0)) });
  stk('star', 'Estrela', 'Formas', '#FFD23F', { path: c => polyPath(c, ringPts(5, 48, 21)) });
  stk('heart', 'Coração', 'Formas', '#FF4D6D', { path: c => { c.beginPath(); c.moveTo(0, 42); c.bezierCurveTo(-62, 2, -42, -50, 0, -18); c.bezierCurveTo(42, -50, 62, 2, 0, 42); c.closePath(); } });
  stk('sparkle', 'Brilho', 'Formas', '#FFE8A3', { path: c => { c.beginPath(); c.moveTo(0, -48); c.quadraticCurveTo(6, -6, 48, 0); c.quadraticCurveTo(6, 6, 0, 48); c.quadraticCurveTo(-6, 6, -48, 0); c.quadraticCurveTo(-6, -6, 0, -48); c.closePath(); } });
  stk('drop', 'Gota', 'Formas', '#4CC9F0', { path: c => { c.beginPath(); c.moveTo(0, -48); c.bezierCurveTo(42, 0, 38, 46, 0, 46); c.bezierCurveTo(-38, 46, -42, 0, 0, -48); c.closePath(); } });
  stk('cloud', 'Nuvem', 'Formas', '#F4F7FB', { path: c => { c.beginPath(); c.arc(-22, 8, 22, 0, Math.PI * 2); c.moveTo(34, -8); c.arc(6, -8, 28, 0, Math.PI * 2); c.moveTo(46, 12); c.arc(28, 12, 18, 0, Math.PI * 2); c.rect(-22, 8, 50, 22); } });

  stk('arrow-right', 'Seta →', 'Setas e marcas', '#FFD23F', { path: c => polyPath(c, ARROW) });
  stk('arrow-left', 'Seta ←', 'Setas e marcas', '#FFD23F', { path: c => polyPath(c, ARROW), rot: 180 });
  stk('arrow-up', 'Seta ↑', 'Setas e marcas', '#FFD23F', { path: c => polyPath(c, ARROW), rot: -90 });
  stk('arrow-down', 'Seta ↓', 'Setas e marcas', '#FFD23F', { path: c => polyPath(c, ARROW), rot: 90 });
  stk('arrow-curved', 'Seta curva', 'Setas e marcas', '#FFD23F', { line: () => quadPoints({ x: -42, y: 30 }, { x: -12, y: -58 }, { x: 40, y: 8 }), head: true });
  stk('ring', 'Círculo à mão', 'Setas e marcas', '#FF4D6D', { line: () => Array.from({ length: 73 }, (_, i) => { const a = -2.3 + (i / 72) * Math.PI * 2 * 1.1, w = 1 + 0.05 * Math.sin(a * 3) - i * 0.0012; return { x: Math.cos(a) * 46 * w, y: Math.sin(a) * 32 * w }; }) });
  stk('underline', 'Sublinhado', 'Setas e marcas', '#FFD23F', { line: () => [...Array.from({ length: 33 }, (_, i) => ({ x: -48 + i * 3, y: Math.sin(i * 0.55) * 3 })), ...Array.from({ length: 25 }, (_, i) => ({ x: 48 - i * 3, y: 11 + Math.sin(i * 0.6) * 3 }))] });
  stk('zigzag', 'Zigue-zague', 'Setas e marcas', '#3BCEAC', { line: () => [[-48, 10], [-32, -10], [-16, 10], [0, -10], [16, 10], [32, -10], [48, 10]].map(([x, y]) => ({ x, y })) });
  stk('check', 'Certo', 'Setas e marcas', '#2DD881', { path: c => polyPath(c, [[-44, 2], [-28, -14], [-10, 6], [30, -36], [46, -20], [-10, 38]]) });
  stk('cross', 'Errado', 'Setas e marcas', '#FF4D4D', { path: c => polyPath(c, PLUS), rot: 45 });
  stk('plus', 'Mais', 'Setas e marcas', '#4CC9F0', { path: c => polyPath(c, PLUS) });
  stk('lightning', 'Raio', 'Setas e marcas', '#FFD23F', { path: c => polyPath(c, [[10, -48], [-30, 6], [-4, 6], [-14, 48], [30, -12], [4, -12]]) });

  stk('burst', 'Selo', 'Selos e balões', '#FF4D4D', { path: c => polyPath(c, ringPts(14, 48, 39)), text: 'NOVO', textW: 62, textSize: 24 });
  stk('badge', 'Número', 'Selos e balões', '#2F6FED', { path: c => circle(c, 44), text: '1', textW: 56, textSize: 48 });
  stk('bubble', 'Balão', 'Selos e balões', '#FFFFFF', { path: c => { roundRect(c, -48, -38, 96, 62, 18); c.moveTo(-24, 22); c.lineTo(-32, 46); c.lineTo(-2, 22); c.closePath(); }, text: 'Olha só!', textW: 80, textSize: 20, ty: -7, ink: '#16181C' });
  stk('ribbon', 'Faixa', 'Selos e balões', '#FFD23F', { path: c => polyPath(c, [[-50, -17], [50, -17], [40, 0], [50, 17], [-50, 17], [-40, 0]]), text: 'OFERTA', textW: 70, textSize: 20, ink: '#16181C' });
  stk('pill', 'Etiqueta', 'Selos e balões', '#16181C', { path: c => roundRect(c, -50, -17, 100, 34, 17), text: 'AO VIVO', textW: 80, textSize: 19 });
  stk('warning', 'Atenção', 'Selos e balões', '#FFB703', { path: c => polyPath(c, [[0, -44], [48, 38], [-48, 38]]), glyph: '!', textSize: 50, ty: 10, ink: '#16181C' });
  stk('question', 'Pergunta', 'Selos e balões', '#B388FF', { path: c => circle(c, 44), glyph: '?', textSize: 56, ty: 2 });
  stk('percent', 'Desconto', 'Selos e balões', '#2DD881', { path: c => polyPath(c, ringPts(10, 48, 40)), text: '-50%', textW: 62, textSize: 26, ink: '#0B2B1A' });

  stk('play', 'Play', 'Símbolos', '#FF4D4D', { path: c => circle(c), over: c => polyPath(c, [[-13, -22], [25, 0], [-13, 22]]) });
  stk('pin', 'Local', 'Símbolos', '#FF4D6D', { path: c => { c.beginPath(); c.moveTo(0, 48); c.bezierCurveTo(-10, 24, -34, 10, -34, -14); c.arc(0, -14, 34, Math.PI, 0); c.bezierCurveTo(34, 10, 10, 24, 0, 48); c.closePath(); }, over: c => { c.beginPath(); c.arc(0, -14, 12, 0, Math.PI * 2); } });
  stk('crown', 'Coroa', 'Símbolos', '#FFD23F', { path: c => polyPath(c, [[-44, 32], [-48, -22], [-22, 4], [0, -36], [22, 4], [48, -22], [44, 32]]) });
  stk('flame', 'Fogo', 'Símbolos', '#FF7A1A', { path: c => { c.beginPath(); c.moveTo(0, 48); c.bezierCurveTo(-46, 48, -44, 4, -18, -18); c.bezierCurveTo(-16, -2, -6, 2, -4, -10); c.bezierCurveTo(-2, -28, -14, -36, -2, -50); c.bezierCurveTo(30, -30, 46, 0, 36, 24); c.bezierCurveTo(30, 40, 16, 48, 0, 48); c.closePath(); } });
  stk('sun', 'Sol', 'Símbolos', '#FFC43D', { path: c => polyPath(c, ringPts(12, 48, 34)), over: c => circle(c, 20), overColor: '#FFF1B8' });

  /* Barra de progresso: enche conforme o vídeo avança. O compositor entrega extra.progress = { time, duration,
     chapters } da timeline; sem isso (miniatura, peça isolada) a barra acompanha o próprio clipe. */
  define('progress-bar', {
    category: 'annotation',
    label: 'Barra de progresso',
    description: 'Barra que enche conforme o vídeo avança. No estilo "chapters" ela se divide nos marcadores de capítulo e pode mostrar o nome do trecho atual. Entra do começo ao fim do vídeo quando start e duration não são informados.',
    defaultDuration: 10,
    spanTimeline: true,
    params: {
      style: P.enumOf('bar', 'Estilo', ['bar', 'chapters', 'line']),
      position: P.enumOf('bottom', 'Posição', ['bottom', 'top']),
      thickness: P.num(10, 'Espessura', 2, 40, 1),
      margin: P.num(0, 'Margem', 0, 0.12, 0.005),
      color: P.color('', 'Cor'),
      rail: P.num(0.28, 'Trilho (opacidade)', 0, 1, 0.02),
      labels: P.bool(true, 'Nome do capítulo'),
      scope: P.enumOf('video', 'Acompanha', ['video', 'clip'])
    },
    draw(ctx, p, t, d, W, H, th, k, extra) {
      const pr = extra && extra.progress;
      const whole = p.scope !== 'clip' && pr && pr.duration > 0;
      const total = whole ? pr.duration : d;
      const now = clamp(whole ? pr.time : t, 0, total);
      const color = p.color || th.accent;
      const m = Math.round(W * p.margin);
      const line = p.style === 'line';
      const h = Math.max(2, p.thickness * k * (line ? 0.4 : 1));
      const x0 = m, w = W - m * 2;
      const y = p.position === 'top' ? m : H - m - h;
      const radius = m > 0 || p.style === 'chapters' ? h / 2 : 0;
      const chapters = whole ? (pr.chapters || []).filter(c => c.time >= 0 && c.time < total - 0.05).sort((a, b) => a.time - b.time) : [];
      const cuts = p.style === 'chapters' ? chapters.map(c => c.time).filter(c => c > 0.05) : [];
      const bounds = [0, ...cuts, total];
      const gap = cuts.length ? Math.max(3 * k, h * 0.45) : 0;
      const xAt = time => x0 + (time / total) * w;
      ctx.save();
      for (let i = 0; i < bounds.length - 1; i++) {
        const a = xAt(bounds[i]) + (i ? gap / 2 : 0);
        const b = xAt(bounds[i + 1]) - (i < bounds.length - 2 ? gap / 2 : 0);
        if (b - a < 0.5) continue;
        if (p.rail > 0) { ctx.fillStyle = rgba(th.ink, p.rail * 0.6); roundRect(ctx, a, y, b - a, h, radius); ctx.fill(); }
        const end = Math.min(b, xAt(now));
        if (end - a > 0.25) {
          ctx.save();
          roundRect(ctx, a, y, b - a, h, radius); ctx.clip();
          ctx.fillStyle = color;
          ctx.fillRect(a, y, end - a, h);
          ctx.restore();
        }
      }
      if (line) {
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(clamp(xAt(now), x0 + h, x0 + w - h), y + h / 2, Math.max(h * 1.6, 5 * k), 0, Math.PI * 2); ctx.fill();
      }
      if (p.labels && p.style === 'chapters' && chapters.length) {
        let cur = null;
        for (const c of chapters) if (c.time <= now + 1e-6) cur = c;
        if (cur && cur.label) {
          const size = 26 * k;
          const pad = Math.max(m, 28 * k);
          // o nome troca com um fade curto no começo de cada capítulo
          ctx.globalAlpha *= clamp((now - cur.time) / 0.3, 0, 1);
          ctx.font = font(700, size, th.fontDisplay);
          ctx.textAlign = 'left';
          ctx.textBaseline = p.position === 'top' ? 'top' : 'alphabetic';
          ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 8 * k; ctx.shadowOffsetY = 1 * k;
          ctx.fillStyle = th.ink;
          ctx.fillText(String(cur.label).slice(0, 60), pad, p.position === 'top' ? y + h + 12 * k : y - 14 * k);
        }
      }
      ctx.restore();
    }
  });

  define('sticker', {
    category: 'sticker',
    label: 'Sticker',
    description: 'Forma, seta, selo ou balão em vetor, com contorno de adesivo. Entra com um salto e pode pulsar, balançar ou flutuar; os traços (círculo à mão, sublinhado, seta curva) se desenham.',
    defaultDuration: 3,
    params: {
      shape: P.enumOf('star', 'Forma', Object.keys(STICKERS)),
      text: P.str('', 'Texto (selos e balões)', 24),
      color: P.color('#FFD23F', 'Cor'),
      size: P.num(0.3, 'Tamanho', 0.04, 1.5, 0.01),
      rotation: P.num(0, 'Giro', -180, 180, 1),
      outline: P.num(5, 'Contorno', 0, 14, 0.5),
      outlineColor: P.color('#FFFFFF', 'Cor do contorno'),
      motion: P.enumOf('pop', 'Entrada', ['pop', 'fade', 'none']),
      loop: P.enumOf('none', 'Movimento', ['none', 'pulse', 'wiggle', 'float', 'spin'])
    },
    draw(ctx, p, t, d, W, H, th, k) {
      const s = STICKERS[p.shape] || STICKERS.star;
      const env = envelope(t, d, 0.45, 0.25);
      const u = (p.size * Math.min(W, H)) / 100;
      const tau = Math.PI * 2;
      let sc = 1, rot = p.rotation + (s.rot || 0), dy = 0, alpha = env.pout;
      if (p.motion === 'pop' && !s.line) sc = Math.max(0.001, E.outBack(clamp(t / 0.45)));
      if (p.motion === 'fade') alpha *= clamp(t / 0.3);
      if (p.loop === 'pulse') sc *= 1 + 0.06 * Math.sin(t * tau * 1.2);
      else if (p.loop === 'wiggle') rot += 7 * Math.sin(t * tau * 1.5);
      else if (p.loop === 'float') dy = -4 * Math.sin(t * tau * 0.6);
      else if (p.loop === 'spin') rot += t * 90;
      ctx.save();
      ctx.globalAlpha *= alpha;
      // sempre no centro do quadro: a posição é a do clipe (arrastar no monitor), como qualquer outra camada
      ctx.translate(W / 2, H / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.scale(u * sc, u * sc);
      ctx.translate(0, dy);
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.shadowColor = 'rgba(0,0,0,0.38)'; ctx.shadowBlur = 12 * k; ctx.shadowOffsetY = 4 * k;
      if (s.line) {
        const pts = s.line();
        const pr = p.motion === 'none' ? 1 : E.inOutCubic(clamp(t / 0.6));
        const body = 9;
        if (p.outline > 0) {
          ctx.strokeStyle = p.outlineColor; ctx.lineWidth = body + p.outline * 1.4;
          const tipO = drawPartial(ctx, pts, pr);
          if (s.head && pr > 0.85) arrowHead(ctx, { ...tipO, x: tipO.x + Math.cos(tipO.ang) * (10 + p.outline), y: tipO.y + Math.sin(tipO.ang) * (10 + p.outline) }, 26 + p.outline * 1.6, p.outlineColor);
        }
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = p.color; ctx.lineWidth = body;
        const tip = drawPartial(ctx, pts, pr);
        if (s.head && pr > 0.85) arrowHead(ctx, { ...tip, x: tip.x + Math.cos(tip.ang) * 10, y: tip.y + Math.sin(tip.ang) * 10 }, 24, p.color);
      } else {
        s.path(ctx);
        if (p.outline > 0) { ctx.strokeStyle = p.outlineColor; ctx.lineWidth = p.outline * 2; ctx.stroke(); }
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = p.color; ctx.fill();
        const ink = s.ink || '#FFFFFF';
        if (s.over) { s.over(ctx); ctx.fillStyle = s.overColor || ink; ctx.fill(); }
        const txt = s.glyph || (s.text ? (p.text || s.text) : '');
        if (txt) {
          // o texto fica de pé mesmo quando a forma tem giro próprio
          ctx.rotate((-(s.rot || 0) * Math.PI) / 180);
          let size = s.textSize || 28;
          ctx.font = font(800, size, th.fontDisplay);
          const maxW = s.textW || 60;
          const w = ctx.measureText(txt).width;
          if (w > maxW) { size = Math.max(6, (size * maxW) / w); ctx.font = font(800, size, th.fontDisplay); }
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillStyle = ink;
          ctx.fillText(txt, s.tx || 0, (s.ty || 0) + size * 0.04);
        }
      }
      ctx.restore();
    }
  });

  function normParam(spec, v) {
    const def = spec.default;
    switch (spec.type) {
      case 'string': case 'text': return v === undefined || v === null ? def : String(v).slice(0, spec.max || 200);
      case 'number': {
        if (!Number.isFinite(+v)) return def;
        let n = +v;
        if (Number.isFinite(spec.min)) n = Math.max(spec.min, n);
        if (Number.isFinite(spec.max)) n = Math.min(spec.max, n);
        return n;
      }
      case 'boolean': return v === undefined ? def : Boolean(v);
      case 'enum': return spec.options.includes(v) ? v : def;
      case 'color': return typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : def;
      case 'point': return normPoint(v, def);
      case 'rect': {
        const o = v && typeof v === 'object' ? v : {};
        const out = {};
        for (const key of Object.keys(def)) out[key] = clamp(num(o[key], def[key]), -0.5, 1.5);
        return out;
      }
      case 'strings': return (Array.isArray(v) ? v : def).slice(0, spec.maxItems || 8).map(s => String(s ?? '').slice(0, 120));
      case 'list': {
        const src = Array.isArray(v) ? v : def;
        return src.slice(0, spec.maxItems || 12).map(item => {
          const o = {};
          for (const [key, type] of Object.entries(spec.item)) {
            const val = item?.[key];
            if (type === 'number') { if (Number.isFinite(+val)) o[key] = +val; } else if (val !== undefined && val !== null) o[key] = String(val).slice(0, 80);
          }
          return o;
        });
      }
      default: return def;
    }
  }

  /** Valida os parâmetros contra o esquema do componente (preenche padrões, descarta o que não existe). */
  function normalizeParams(componentId, input = {}, prev = {}) {
    const comp = COMPONENTS[componentId];
    if (!comp) throw new Error(`Componente gráfico desconhecido: "${componentId}". Disponíveis: ${Object.keys(COMPONENTS).join(', ')}`);
    const out = {};
    for (const [key, spec] of Object.entries(comp.params)) {
      const v = input && Object.prototype.hasOwnProperty.call(input, key) ? input[key] : prev?.[key];
      out[key] = normParam(spec, v);
    }
    if (componentId === 'callout' && out.track.length) out.track = out.track.filter(p => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
    return out;
  }

  /** Parâmetros enviados que o componente não conhece (para avisar o agente em vez de ignorar em silêncio). */
  function unknownParams(componentId, input = {}) {
    const comp = COMPONENTS[componentId];
    if (!comp || !input || typeof input !== 'object') return [];
    return Object.keys(input).filter(k => !Object.prototype.hasOwnProperty.call(comp.params, k));
  }

  /** Desenha o componente no instante local t (segundos desde o início do clipe), em coordenadas de projeto W×H. */
  function draw(ctx, clip, t, W, H, extra = null) {
    const comp = COMPONENTS[clip.component];
    if (!comp) return false;
    const params = normalizeParams(clip.component, clip.params || {});
    const theme = resolveTheme(clip.theme);
    const k = Math.min(W, H) / 1080;
    const d = Math.max(0.1, num(clip.duration, comp.defaultDuration));
    ctx.save();
    try { comp.draw(ctx, params, clamp(t, 0, d), d, W, H, theme, k, extra); } finally {
      setSpacing(ctx, 0);
      ctx.restore();
    }
    return true;
  }

  /** Catálogo público (sem as funções de desenho). */
  function catalog() {
    return Object.values(COMPONENTS).map(c => ({
      id: c.id, type: 'graphic', category: c.category, label: c.label, description: c.description, defaultDuration: c.defaultDuration,
      params: Object.fromEntries(Object.entries(c.params).map(([k, s]) => [k, { ...s }]))
    }));
  }

  return { COMPONENTS, STICKERS, DEFAULT_THEME, E, mulberry32, catalog, normalizeParams, unknownParams, resolveTheme, draw, spectra };
});
