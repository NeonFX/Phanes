/*
 * Phanes — Compositor compartilhado (navegador + Node).
 *
 * Este módulo é a ÚNICA implementação de "como um instante da timeline vira imagem".
 * O preview do editor web e a exportação final (render-service) chamam renderFrame()
 * com o mesmo modelo canônico de timeline, garantindo consistência entre os dois.
 *
 * Não depende de DOM: recebe um CanvasRenderingContext2D e um "env" com:
 *   env.width / env.height  → tamanho do canvas de saída em pixels
 *   env.getFrame(clip, sourceTime, layer) → { image, width, height, region?, snap? } | null
 *     width/height são as dimensões naturais da mídia. Com region { x, y, w, h } (fração da mídia), a imagem
 *     cobre só essa janela, já no tamanho de tela (exportação); snap = a posição está parada neste instante.
 *   env.createCanvas(w, h)  → canvas auxiliar (offscreen)
 *   env.maxKeySize          → (opcional) limite do lado maior ao processar chroma key
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSCompositor = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VISUAL_TRACK_TYPES = ['video', 'overlay', 'text', 'caption'];
  const OVERLAP_TRANSITIONS = ['dissolve', 'slideleft', 'slideright', 'slideup', 'slidedown', 'wipeleft', 'wiperight', 'wipeup', 'wipedown', 'zoom', 'whipleft', 'whipright', 'blurdissolve'];
  const TRANSITION_TYPES = ['none', 'dissolve', 'fade', ...OVERLAP_TRANSITIONS.slice(1), 'flash'];
  const ANIMATION_TYPES = ['none', 'fade', 'scale', 'slide-left', 'slide-right', 'slide-up', 'slide-down'];
  const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'lighter'];
  const KEYFRAME_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume', 'mask.x', 'mask.y', 'mask.w', 'mask.h', 'mask.feather', 'depth', 'tiltX', 'tiltY'];
  const EFFECT_TYPES = ['blur', 'grayscale', 'sepia', 'invert', 'hue', 'vignette'];

  const TEXT_PRESETS = {
    minimal: {
      label: 'Texto minimalista',
      text: 'Seu texto',
      style: { fontFamily: 'Segoe UI', fontSize: 64, bold: false, color: '#ffffff', align: 'center', shadowColor: '#000000', shadowBlur: 12, shadowOpacity: 0.55, shadowY: 2 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'fade', duration: 0.3 }, out: { type: 'fade', duration: 0.3 } }
    },
    cinematic: {
      label: 'Título cinematográfico',
      text: 'TÍTULO',
      style: { fontFamily: 'Georgia', fontSize: 110, bold: false, uppercase: true, letterSpacing: 14, color: '#f3f0e9', align: 'center', shadowColor: '#000000', shadowBlur: 28, shadowOpacity: 0.7, shadowY: 4 },
      pos: { x: 0, y: 0 },
      animation: { in: { type: 'scale', duration: 0.9 }, out: { type: 'fade', duration: 0.6 } }
    },
    highlight: {
      label: 'Legenda destacada',
      text: 'Legenda em destaque',
      style: { fontFamily: 'Segoe UI', fontSize: 54, bold: true, color: '#ffffff', align: 'center', bgColor: '#0b0b0c', bgOpacity: 0.82, bgPadding: 20, bgRadius: 12, strokeColor: '#000000', strokeWidth: 0 },
      pos: { x: 0, y: 0.34 },
      animation: { in: { type: 'fade', duration: 0.15 }, out: { type: 'fade', duration: 0.15 } }
    },
    'lower-third': {
      label: 'Lower-third profissional',
      text: 'Nome da Pessoa\nCargo ou descrição',
      style: { fontFamily: 'Segoe UI', fontSize: 50, bold: true, color: '#ffffff', align: 'left', bgColor: '#101013', bgOpacity: 0.86, bgPadding: 22, bgRadius: 6, accentBar: true, accentColor: '#5b8cff', secondaryScale: 0.62, secondaryColor: '#c9ccd6' },
      pos: { x: -0.24, y: 0.33 },
      animation: { in: { type: 'slide-right', duration: 0.45 }, out: { type: 'fade', duration: 0.3 } }
    },
    caption: {
      label: 'Legenda padrão',
      text: 'Legenda',
      style: { fontFamily: 'Segoe UI', fontSize: 50, bold: true, color: '#ffffff', align: 'center', strokeColor: '#000000', strokeWidth: 5, shadowColor: '#000000', shadowBlur: 6, shadowOpacity: 0.5, maxWidth: 0.86 },
      pos: { x: 0, y: 0.36 },
      animation: { in: { type: 'none', duration: 0 }, out: { type: 'none', duration: 0 } }
    }
  };

  // Componentes gráficos nativos (src/core/graphics.js): require no Node, global CSGraphics no navegador.
  let graphicsLib = null;
  function graphics() {
    if (graphicsLib) return graphicsLib;
    try {
      if (typeof module === 'object' && module.exports && typeof require === 'function') graphicsLib = require('./graphics');
    } catch { /* sem módulo */ }
    if (!graphicsLib && typeof self !== 'undefined' && self.CSGraphics) graphicsLib = self.CSGraphics;
    if (!graphicsLib && typeof globalThis !== 'undefined' && globalThis.CSGraphics) graphicsLib = globalThis.CSGraphics;
    return graphicsLib;
  }

  const KINETIC_MODES = ['none', 'highlight', 'reveal', 'pop', 'karaoke', 'heat'];

  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const easeOut = p => 1 - Math.pow(1 - p, 3);
  const easeInOut = p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
  // área da velocidade 'ease' das rampas (quadrática de entrada e saída)
  const easePrimitive = p => p <= 0.5 ? 2 * p ** 3 / 3 : -p + 2 * p * p - 2 * p ** 3 / 3 + 1 / 6;
  const chromaCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  /* ---------- Keyframes ---------- */

  // Curvas de movimento (src/core/motion.js): require no Node, global CSMotion no navegador. Sem o módulo, ficam as
  // três curvas antigas (linear, ease, hold), para nenhuma página que carregue só o compositor quebrar.
  let motionLib = null;
  const LEGACY_MOTION = {
    ease: (e, p) => (p <= 0 ? 0 : p >= 1 ? 1 : e === 'hold' ? 0 : e === 'ease' ? easeInOut(p) : p),
    integral: (e, p) => (e === 'hold' ? 0 : e === 'ease' ? easePrimitive(clamp(p)) : clamp(p) ** 2 / 2),
    pathEnabled: () => false,
    normalizeBlur: v => (v && v.enabled !== false ? { shutter: 180, samples: 12 } : null)
  };
  function motion() {
    if (motionLib) return motionLib;
    try {
      if (typeof module === 'object' && module.exports && typeof require === 'function') motionLib = require('./motion');
    } catch { /* sem módulo */ }
    if (!motionLib && typeof self !== 'undefined' && self.CSMotion) motionLib = self.CSMotion;
    if (!motionLib && typeof globalThis !== 'undefined' && globalThis.CSMotion) motionLib = globalThis.CSMotion;
    return motionLib || LEGACY_MOTION;
  }

  function interpolateKeyframes(list, t, fallback) {
    if (!Array.isArray(list) || !list.length) return fallback;
    if (t <= list[0].t) return list[0].v;
    const last = list[list.length - 1];
    if (t >= last.t) return last.v;
    let lo = 0, hi = list.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (list[mid].t <= t) lo = mid; else hi = mid; }
    const a = list[lo], b = list[lo + 1];
    const span = b.t - a.t;
    if (span <= 0) return b.v;
    if (a.e === 'hold') return a.v;
    return a.v + (b.v - a.v) * motion().ease(a.e, (t - a.t) / span);
  }

  /**
   * Posição do clipe em localT. Com clip.motionPath suave (x e y nos mesmos instantes), segue a curva pelos pontos;
   * senão, cada eixo interpola sozinho (trajetória reta entre keyframes). angle: direção do movimento (para orient).
   */
  function position(clip, localT) {
    const M = motion();
    if (M.pathEnabled(clip)) {
      const p = M.pathPosition(clip, localT);
      return { x: p.x, y: p.y, angle: clip.motionPath.orient ? p.angle + num(clip.motionPath.orientOffset) : 0 };
    }
    return { x: prop(clip, 'x', localT), y: prop(clip, 'y', localT), angle: 0 };
  }

  function baseValue(clip, prop) {
    const tr = clip.transform || {};
    switch (prop) {
      case 'x': return num(tr.x);
      case 'y': return num(tr.y);
      case 'scale': return num(tr.scale, 1);
      case 'rotation': return num(tr.rotation);
      case 'opacity': return num(tr.opacity, 1);
      case 'volume': return num(clip.audio?.volume, 1);
      case 'depth': return num(clip.depth);
      case 'tiltX': return num(tr.tiltX);
      case 'tiltY': return num(tr.tiltY);
      default:
        if (prop.startsWith('mask.')) {
          const k = prop.slice(5);
          const defaults = { x: 0, y: 0, w: 0.6, h: 0.6, feather: 0 };
          return num(clip.mask?.[k], defaults[k] ?? 0);
        }
        return 0;
    }
  }

  function prop(clip, name, localT) {
    const base = baseValue(clip, name);
    const list = clip.keyframes && clip.keyframes[name];
    return list && list.length ? interpolateKeyframes(list, localT, base) : base;
  }

  /* ---------- Tempo de origem (velocidade constante, rampa e congelamento) ---------- */

  function rampPoints(clip) {
    const pts = clip.speedRamp && Array.isArray(clip.speedRamp.points) ? clip.speedRamp.points : null;
    return pts && pts.length >= 2 ? pts : null;
  }

  // One curve and its integral drive video, audio, captions and browser playback (motion.integral: exact for
  // linear/hold/ease, tabulated for the other curves — the same table on both sides).
  function curveIntegral(clip, u) {
    const pts = rampPoints(clip);
    if (!pts) return u * (num(clip.speed, 1) || 1);
    let sum = 0;
    if (u < 0) return u * pts[0].speed;
    const M = motion();
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1], span = b.t - a.t;
      if (span <= 0 || u <= a.t) continue;
      const p = clamp((u - a.t) / span);
      const area = a.e === 'ease' ? easePrimitive(p) : M.integral(a.e, p);
      sum += span * (a.speed * p + (b.speed - a.speed) * area);
    }
    if (u > pts[pts.length - 1].t) sum += (u - pts[pts.length - 1].t) * pts[pts.length - 1].speed;
    return sum;
  }
  function rampWindow(clip) { return clip.speedRamp?.window || { from: 0, to: 1 }; }
  function speedAt(clip, u) {
    const pts = rampPoints(clip);
    if (!pts) return num(clip.speed, 1) || 1;
    const w = rampWindow(clip);
    u = w.from + u * (w.to - w.from);
    if (u <= pts[0].t) return pts[0].speed;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (u < b.t) {
        const p = clamp((u - a.t) / Math.max(1e-12, b.t - a.t));
        // 'ease' na velocidade é a derivada da área (quadrática de entrada e saída), como antes
        const e = a.e === 'ease' ? (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2) : motion().ease(a.e, p);
        return a.speed + (b.speed - a.speed) * e;
      }
    }
    return pts[pts.length - 1].speed;
  }
  function instantSpeed(clip, localT) {
    if (clip.freeze) return clip.audio?.playDuringFreeze ? num(clip.speed, 1) : 0;
    return speedAt(clip, localT / Math.max(1e-9, num(clip.duration, 1)));
  }
  function sourceOffset(clip, localT) {
    if (clip.freeze) return 0;
    if (!rampPoints(clip)) return localT * (num(clip.speed, 1) || 1);
    const d = Math.max(1e-9, num(clip.duration, 1)), w = rampWindow(clip), span = w.to - w.from;
    return d * (curveIntegral(clip, w.from + localT / d * span) - curveIntegral(clip, w.from)) / span;
  }
  function sourceTime(clip, localT) {
    let offset = sourceOffset(clip, Math.max(0, localT));
    if (clip.audio?.loop && clip.mediaDuration > clip.inPoint) offset %= clip.mediaDuration - clip.inPoint;
    return Math.max(0, num(clip.inPoint) + offset);
  }
  function sourceSpan(clip) { return sourceOffset(clip, num(clip.duration)); }
  function localTimeForSource(clip, source) {
    let lo = 0, hi = clip.duration;
    for (let i = 0; i < 48; i++) { const mid = (lo + hi) / 2; if (num(clip.inPoint) + sourceOffset(clip, mid) < source) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }
  // Audio can opt out of extending the production. Hidden visuals do not extend it.
  // finalDuration is an explicit override; transitions live inside clip intervals.
  function productionDuration(timeline) {
    const tracks = new Map((timeline.tracks || []).map(t => [t.id, t]));
    const clips = timeline.clips || [];
    const end = list => Math.max(0, ...list.map(c => num(c.start) + num(c.duration)));
    const visualEnd = end(clips.filter(c => c.type !== 'audio' && c.extendsProduction !== false && !tracks.get(c.trackId)?.hidden));
    const contentEnd = end(clips.filter(c => c.extendsProduction !== false && !c.audio?.fitToVideo && (c.type === 'audio' ? !tracks.get(c.trackId)?.muted : !tracks.get(c.trackId)?.hidden)));
    return { visualEnd, contentEnd, duration: num(timeline.settings?.finalDuration) > 0 ? num(timeline.settings.finalDuration) : contentEnd };
  }
  function audioBus(track, duck) {
    if (!track) return 'other';
    if (duck?.musicTrackId === track.id) return 'music';
    if (duck?.voiceTrackId === track.id) return 'voice';
    return track.role === 'music' ? 'music' : ['voice', 'dialogue', 'narration'].includes(track.role) || track.type !== 'audio' ? 'voice' : 'other';
  }

  /* ---------- Camadas ativas ---------- */

  function isVisual(clip) {
    return clip.type !== 'audio' && !clip.disabled;
  }

  /** Clipe participa da ordenação por profundidade (atrás/na frente do apresentador recortado)? */
  function hasDepth(clip) {
    return !clip.subject && (Number.isFinite(+clip.depth) || Boolean(clip.keyframes?.depth?.length));
  }

  /**
   * Profundidade: quando há um recorte do apresentador (clip.subject) ativo, camadas com
   * "depth" < 0 são desenhadas logo ATRÁS dele e depth >= 0 logo À FRENTE, em ordem crescente.
   * O valor é animável (keyframes "depth"), então um cartão pode passar de trás para a frente
   * num instante exato e reprodutível. Sem recorte ativo, vale a ordem normal das faixas.
   */
  function orderByDepth(layers) {
    const subj = layers.filter(l => l.clip.subject && !l.tail);
    if (!subj.length) return layers;
    const deep = [], rest = [];
    for (const l of layers) {
      if (hasDepth(l.clip)) deep.push({ l, d: prop(l.clip, 'depth', l.localT) });
      else rest.push(l);
    }
    if (!deep.length) return layers;
    deep.sort((a, b) => a.d - b.d);
    const behind = deep.filter(x => x.d < 0).map(x => x.l), front = deep.filter(x => x.d >= 0).map(x => x.l);
    const first = rest.indexOf(subj[0]), last = rest.indexOf(subj[subj.length - 1]);
    return [...rest.slice(0, first), ...behind, ...rest.slice(first, last + 1), ...front, ...rest.slice(last + 1)];
  }

  function collectLayers(timeline, t) {
    const tracks = (timeline.tracks || [])
      .filter(tr => VISUAL_TRACK_TYPES.includes(tr.type) && !tr.hidden)
      .sort((a, b) => num(b.index) - num(a.index)); // maior índice = mais ao fundo
    const layers = [];
    for (const track of tracks) {
      const clips = (timeline.clips || []).filter(c => c.trackId === track.id && isVisual(c));
      for (const clip of clips) {
        const lt = t - clip.start;
        if (lt < 0 || lt >= clip.duration) continue;
        let transition = null;
        const ti = clip.transitionIn;
        if (ti && ti.type && ti.type !== 'none' && ti.duration > 0 && lt < ti.duration) {
          transition = { type: ti.type, p: clamp(lt / ti.duration), duration: ti.duration };
          if (OVERLAP_TRANSITIONS.includes(ti.type)) {
            const prev = clips.find(o => o !== clip && Math.abs(o.start + o.duration - clip.start) < 0.045);
            if (prev) {
              layers.push({ clip: prev, track, localT: t - prev.start, tail: true, tailType: ti.type, tailP: transition.p, tailDur: ti.duration, transition: null });
            }
          }
        }
        layers.push({ clip, track, localT: lt, tail: false, transition });
      }
    }
    return orderByDepth(layers);
  }

  /** Clipes cujo áudio deve tocar em t (inclui vídeos com áudio). */
  function collectAudible(timeline, t) {
    const trackMap = new Map((timeline.tracks || []).map(tr => [tr.id, tr]));
    const out = [];
    for (const clip of timeline.clips || []) {
      if (clip.type === 'text' || clip.type === 'caption' || !clip.mediaName || clip.disabled || clip.subject) continue;
      const lt = t - clip.start;
      if (lt < 0 || lt >= clip.duration) continue;
      const track = trackMap.get(clip.trackId);
      out.push({ clip, track, localT: lt, gain: audioGain(clip, track, lt) });
    }
    return out;
  }

  function audioGain(clip, track, localT) {
    if (!track || track.muted || clip.muted || clip.audio?.muted) return 0;
    if (clip.freeze && !clip.audio?.playDuringFreeze) return 0;
    if (rampPoints(clip) && clip.audio?.muteOnSpeedRamp) return 0;
    let g = prop(clip, 'volume', localT) * num(track.volume, 1);
    const fi = num(clip.audio?.fadeIn);
    const fo = num(clip.audio?.fadeOut);
    if (fi > 0) g *= clamp(localT / fi);
    if (fo > 0) g *= clamp((clip.duration - localT) / fo);
    return Math.max(0, g);
  }

  /* ---------- Estado visual do clipe em um instante ---------- */

  function evalState(timeline, layer) {
    const c = layer.clip;
    const lt = layer.localT;
    const d = c.duration;
    const W = timeline.settings.width;
    const H = timeline.settings.height;
    const pos = position(c, lt);
    const st = {
      x: pos.x,
      y: pos.y,
      scale: prop(c, 'scale', lt),
      rotation: prop(c, 'rotation', lt) + pos.angle,
      alpha: clamp(prop(c, 'opacity', lt)),
      dx: 0, dy: 0, sm: 1, wipe: null, flash: 0, blur: 0
    };

    const vf = c.video || {};
    if (num(vf.fadeIn) > 0) st.alpha *= clamp(lt / vf.fadeIn);
    if (num(vf.fadeOut) > 0 && !layer.tail) st.alpha *= clamp((d - lt) / vf.fadeOut);

    const applyAnim = (anim, p, entering) => {
      if (!anim || !anim.type || anim.type === 'none') return;
      const e = easeOut(clamp(p));
      const off = 1 - e;
      switch (anim.type) {
        case 'fade': st.alpha *= e; break;
        case 'scale': st.alpha *= e; st.sm *= entering ? 0.6 + 0.4 * e : 1 + 0.25 * off; break;
        case 'slide-left': st.alpha *= e; st.dx += (entering ? 1 : -1) * off * W * 0.22; break;
        case 'slide-right': st.alpha *= e; st.dx += (entering ? -1 : 1) * off * W * 0.22; break;
        case 'slide-up': st.alpha *= e; st.dy += (entering ? 1 : -1) * off * H * 0.22; break;
        case 'slide-down': st.alpha *= e; st.dy += (entering ? -1 : 1) * off * H * 0.22; break;
      }
    };
    const an = c.animation || {};
    if (an.in && num(an.in.duration) > 0 && lt < an.in.duration) applyAnim(an.in, lt / an.in.duration, true);
    if (an.out && num(an.out.duration) > 0 && !layer.tail && d - lt < an.out.duration) applyAnim(an.out, (d - lt) / an.out.duration, false);

    const tr = layer.transition;
    if (tr) {
      const p = tr.p;
      const e = easeInOut(p);
      switch (tr.type) {
        case 'dissolve': case 'fade': st.alpha *= p; break;
        case 'slideleft': st.dx += (1 - e) * W; break;
        case 'slideright': st.dx -= (1 - e) * W; break;
        case 'slideup': st.dy += (1 - e) * H; break;
        case 'slidedown': st.dy -= (1 - e) * H; break;
        case 'wipeleft': case 'wiperight': case 'wipeup': case 'wipedown': st.wipe = { dir: tr.type.slice(4), p: e }; break;
        case 'zoom': st.alpha *= p; st.sm *= 0.55 + 0.45 * e; break;
        case 'flash': st.flash = 1 - p; break;
        case 'whipleft': case 'whipright': {
          const dir = tr.type === 'whipleft' ? 1 : -1;
          const w = 1 - Math.pow(1 - p, 4);
          st.dx += dir * (1 - w) * W * 0.9;
          st.blur = Math.sin(Math.PI * Math.min(1, p * 1.1)) * 26;
          break;
        }
        case 'blurdissolve': st.alpha *= p; st.blur = (1 - easeInOut(p)) * 18; break;
      }
    }
    if (layer.tail && (layer.tailType === 'whipleft' || layer.tailType === 'whipright')) {
      const dir = layer.tailType === 'whipleft' ? -1 : 1;
      const p = layer.tailP;
      st.dx += dir * Math.pow(p, 2.2) * W * 0.9;
      st.blur = Math.sin(Math.PI * Math.min(1, p * 1.1)) * 26;
    }
    if (layer.tail && layer.tailType === 'blurdissolve') {
      st.blur = easeInOut(layer.tailP) * 18;
    }
    if (layer.tail && layer.tailType === 'zoom') {
      st.sm *= 1 + 0.5 * easeInOut(layer.tailP);
      st.alpha *= 1 - layer.tailP;
    }
    const to = c.transitionOut;
    if (!layer.tail && to && to.type && to.type !== 'none' && to.duration > 0 && d - lt < to.duration) {
      st.alpha *= clamp((d - lt) / to.duration);
    }
    st.alpha = clamp(st.alpha);
    return st;
  }

  /* ---------- Texto ---------- */

  function hexToRgba(hex, alpha = 1) {
    const h = String(hex || '#000000').replace('#', '');
    const full = h.length === 3 ? h.split('').map(ch => ch + ch).join('') : h.padEnd(6, '0').slice(0, 6);
    const n = parseInt(full, 16) || 0;
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${clamp(alpha)})`;
  }

  function fontString(style, size) {
    const weight = style.bold ? '700' : '400';
    return `${style.italic ? 'italic ' : ''}${weight} ${Math.max(4, size)}px "${style.fontFamily || 'Segoe UI'}", "Segoe UI", Arial, sans-serif`;
  }

  function layoutText(ctx, clip, timeline) {
    const style = clip.style || {};
    const W = timeline.settings.width;
    const baseSize = num(style.fontSize, 56);
    const maxW = W * clamp(num(style.maxWidth, 0.9), 0.1, 1);
    let raw = String(clip.text ?? '');
    if (style.uppercase) raw = raw.toUpperCase();
    const spacing = num(style.letterSpacing);
    try { ctx.letterSpacing = spacing ? `${spacing}px` : '0px'; } catch { /* sem suporte */ }

    const lines = [];
    raw.split(/\r?\n/).forEach((para, pi) => {
      const size = pi === 0 ? baseSize : baseSize * num(style.secondaryScale, 1);
      ctx.font = fontString(style, size);
      const words = para.split(/\s+/).filter(Boolean);
      if (!words.length) { lines.push({ text: '', size, width: 0, secondary: pi > 0 }); return; }
      let cur = '';
      for (const w of words) {
        const attempt = cur ? cur + ' ' + w : w;
        if (cur && ctx.measureText(attempt).width > maxW) {
          lines.push({ text: cur, size, width: ctx.measureText(cur).width, secondary: pi > 0 });
          cur = w;
        } else cur = attempt;
      }
      lines.push({ text: cur, size, width: ctx.measureText(cur).width, secondary: pi > 0 });
    });

    const lh = num(style.lineHeight, 1.22);
    let textW = 0;
    let textH = 0;
    for (const l of lines) { textW = Math.max(textW, l.width); textH += l.size * lh; }
    const pad = style.bgColor && num(style.bgOpacity, 0) > 0 ? num(style.bgPadding, 16) : 0;
    const bar = style.accentBar ? Math.max(6, baseSize * 0.14) : 0;
    return { lines, textW, textH, pad, bar, lh, w: textW + pad * 2 + (bar ? bar + pad * 0.6 : 0), h: textH + pad * 2 };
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

  // Desenha o bloco de texto centrado na origem atual do contexto.
  function drawTextBlock(ctx, clip, L) {
    const style = clip.style || {};
    const left = -L.w / 2;
    const top = -L.h / 2;
    if (L.pad > 0) {
      ctx.fillStyle = hexToRgba(style.bgColor, num(style.bgOpacity, 0.8));
      roundRect(ctx, left, top, L.w, L.h, num(style.bgRadius, 8));
      ctx.fill();
      if (style.bgBorderColor && num(style.bgBorderWidth) > 0) {
        ctx.lineWidth = num(style.bgBorderWidth);
        ctx.strokeStyle = hexToRgba(style.bgBorderColor, num(style.bgBorderOpacity, 0.35));
        ctx.stroke();
      }
    }
    let contentLeft = left + L.pad;
    if (L.bar) {
      ctx.fillStyle = style.accentColor || '#5b8cff';
      ctx.fillRect(left + L.pad, top + L.pad, L.bar, L.textH);
      contentLeft += L.bar + L.pad * 0.6;
    }
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const align = style.align || 'center';
    let y = top + L.pad;
    for (const line of L.lines) {
      const lineH = line.size * L.lh;
      ctx.font = fontString(style, line.size);
      let x = contentLeft;
      if (align === 'center') x = contentLeft + (L.textW - line.width) / 2;
      else if (align === 'right') x = contentLeft + (L.textW - line.width);
      const cy = y + lineH / 2;
      ctx.textAlign = 'left';
      const sw = num(style.strokeWidth);
      if (sw > 0) {
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = style.strokeColor || '#000000';
        ctx.lineWidth = sw * 2;
        ctx.strokeText(line.text, x, cy);
      }
      const shBlur = num(style.shadowBlur);
      const shX = num(style.shadowX);
      const shY = num(style.shadowY);
      if (style.shadowColor && (shBlur > 0 || shX || shY)) {
        ctx.shadowColor = hexToRgba(style.shadowColor, num(style.shadowOpacity, 0.6));
        ctx.shadowBlur = shBlur * (L.shadowScale || 1);
        ctx.shadowOffsetX = shX * (L.shadowScale || 1);
        ctx.shadowOffsetY = shY * (L.shadowScale || 1);
      }
      ctx.fillStyle = line.secondary && style.secondaryColor ? style.secondaryColor : (style.color || '#ffffff');
      ctx.fillText(line.text, x, cy);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      y += lineH;
    }
    try { ctx.letterSpacing = '0px'; } catch { /* sem suporte */ }
  }

  /* ---------- Legendas cinéticas por palavra ---------- */

  function isKinetic(clip) {
    const mode = clip.style?.kinetic?.mode;
    return Array.isArray(clip.words) && clip.words.length > 0 && mode && mode !== 'none' && KINETIC_MODES.includes(mode);
  }

  /**
   * Layout palavra a palavra. A caixa tem o tamanho do bloco completo desde o primeiro quadro
   * (não "cresce" conforme as palavras aparecem), para a legenda não tremer.
   */
  function layoutKinetic(ctx, clip, timeline) {
    const style = clip.style || {};
    const W = timeline.settings.width;
    const size = num(style.fontSize, 56);
    const maxW = W * clamp(num(style.maxWidth, 0.86), 0.1, 1);
    const spacing = num(style.letterSpacing);
    try { ctx.letterSpacing = spacing ? `${spacing}px` : '0px'; } catch { /* sem suporte */ }
    const kin = style.kinetic || {};
    const emphSize = size * clamp(num(kin.emphasisScale, 1), 0.6, 1.6);
    const words = clip.words.map((w, i) => {
      let text = String(w.w ?? w.word ?? '');
      if (style.uppercase) text = text.toUpperCase();
      const emph = Boolean(w.e);
      const f = emph && kin.emphasisFont ? `${style.italic ? 'italic ' : ''}400 ${Math.max(4, emphSize)}px "${kin.emphasisFont}", "Segoe UI", Arial, sans-serif` : fontString(style, emph ? emphSize : size);
      ctx.font = f;
      return { i, text, t: num(w.t), d: Math.max(0.04, num(w.d, 0.3)), emph, font: f, width: ctx.measureText(text).width };
    });
    ctx.font = fontString(style, size);
    // espaço mínimo de ~0,28em: a palavra ativa cresce um pouco e não pode encostar na vizinha
    const space = Math.max(ctx.measureText(' ').width, size * 0.28);
    for (let i = 0; i < words.length; i++) words[i].next = i + 1 < words.length ? words[i + 1].t : Infinity;
    const lines = [];
    let cur = [];
    let cw = 0;
    for (const w of words) {
      if (cur.length && cw + space + w.width > maxW) { lines.push({ words: cur, width: cw }); cur = []; cw = 0; }
      cw += (cur.length ? space : 0) + w.width;
      cur.push(w);
    }
    if (cur.length) lines.push({ words: cur, width: cw });
    const lh = num(style.lineHeight, 1.18);
    let textW = 0;
    for (const l of lines) textW = Math.max(textW, l.width);
    const textH = lines.length * size * lh;
    const pad = style.bgColor && num(style.bgOpacity, 0) > 0 ? num(style.bgPadding, 16) : 0;
    return { kinetic: true, lines, words, space, size, lh, textW, textH, pad, bar: 0, w: textW + pad * 2, h: textH + pad * 2 };
  }

  function drawKinetic(ctx, clip, L, lt) {
    const style = clip.style || {};
    const kin = style.kinetic || {};
    const mode = kin.mode;
    const left = -L.w / 2;
    const top = -L.h / 2;
    if (L.pad > 0) {
      ctx.fillStyle = hexToRgba(style.bgColor, num(style.bgOpacity, 0.8));
      roundRect(ctx, left, top, L.w, L.h, num(style.bgRadius, 8));
      ctx.fill();
      if (style.bgBorderColor && num(style.bgBorderWidth) > 0) {
        ctx.lineWidth = num(style.bgBorderWidth);
        ctx.strokeStyle = hexToRgba(style.bgBorderColor, num(style.bgBorderOpacity, 0.35));
        ctx.stroke();
      }
    }
    const base = style.color || '#ffffff';
    const active = kin.activeColor || '#E8B04B';
    const emphColor = kin.emphasisColor || active;
    const dim = clamp(num(kin.inactiveOpacity, 0.55));
    const lead = num(kin.lead, 0.06); // a palavra acende ~2 quadros antes do som
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    let y = top + L.pad;
    for (const line of L.lines) {
      const lineH = L.size * L.lh;
      let x = left + L.pad + (style.align === 'left' ? 0 : style.align === 'right' ? L.textW - line.width : (L.textW - line.width) / 2);
      const cy = y + lineH / 2;
      for (const w of line.words) {
        const on = lt >= w.t - lead;
        const isActive = on && lt < Math.min(w.t + w.d, w.next - lead); // uma palavra ativa por vez
        const appear = clamp((lt - (w.t - lead)) / 0.09);
        let alpha = 1;
        let scale = 1;
        let dy = 0;
        let fill = w.emph ? emphColor : base;
        if (mode === 'highlight') { if (isActive) { fill = active; scale = 1 + num(kin.activeScale, 0.04); } }
        else if (mode === 'karaoke') { if (!on) alpha = dim; else if (!w.emph) fill = active; }
        else if (mode === 'reveal') { alpha = appear; dy = (1 - easeOut(appear)) * L.size * 0.18; }
        else if (mode === 'heat') {
          // a palavra ENTRA na cor de ênfase e esfria até a cor do texto: o olho vai para a palavra recém-dita
          alpha = appear; dy = (1 - easeOut(appear)) * L.size * 0.14;
          if (!w.emph) fill = mixHex(active, base, clamp((lt - (w.t - lead) - 0.14) / Math.max(0.05, num(kin.cool, 0.4))));
        }
        else if (mode === 'pop') {
          alpha = appear;
          const q = clamp((lt - (w.t - lead)) / 0.16);
          const back = 1 + 2.2 * Math.pow(q - 1, 3) + 1.2 * Math.pow(q - 1, 2);
          scale = on ? 0.72 + 0.28 * back : 0.72;
          if (isActive && !w.emph) fill = active;
        }
        if (alpha > 0.001) {
          ctx.save();
          ctx.globalAlpha *= alpha;
          ctx.font = w.font;
          ctx.translate(x + w.width / 2, cy + dy);
          if (scale !== 1) ctx.scale(scale, scale);
          const sw = num(style.strokeWidth);
          if (sw > 0) { ctx.strokeStyle = style.strokeColor || '#000000'; ctx.lineWidth = sw * 2; ctx.strokeText(w.text, -w.width / 2, 0); }
          const shBlur = num(style.shadowBlur);
          if (style.shadowColor && (shBlur > 0 || num(style.shadowY))) {
            ctx.shadowColor = hexToRgba(style.shadowColor, num(style.shadowOpacity, 0.6));
            ctx.shadowBlur = shBlur * (L.shadowScale || 1);
            ctx.shadowOffsetY = num(style.shadowY) * (L.shadowScale || 1);
          }
          ctx.fillStyle = fill;
          ctx.fillText(w.text, -w.width / 2, 0);
          ctx.restore();
        }
        x += w.width + L.space;
      }
      y += lineH;
    }
    try { ctx.letterSpacing = '0px'; } catch { /* sem suporte */ }
  }

  /* ---------- Cor, efeitos, chroma key e máscara ---------- */

  function filterString(clip, S, extraBlur) {
    const col = clip.color || {};
    const parts = [];
    if (extraBlur > 0.2) parts.push(`blur(${(extraBlur * S).toFixed(2)}px)`);
    const b = num(col.brightness) / 100;
    const ex = num(col.exposure) / 100;
    const con = num(col.contrast) / 100;
    const sat = num(col.saturation) / 100;
    const bright = (1 + b * 0.6) * Math.pow(2, ex);
    if (Math.abs(bright - 1) > 0.002) parts.push(`brightness(${bright.toFixed(3)})`);
    if (con) parts.push(`contrast(${(1 + con * 0.8).toFixed(3)})`);
    if (sat) parts.push(`saturate(${Math.max(0, 1 + sat).toFixed(3)})`);
    for (const fx of clip.effects || []) {
      if (fx.enabled === false) continue;
      const a = num(fx.amount, 50) / 100;
      if (fx.type === 'blur') parts.push(`blur(${(a * 30 * S).toFixed(2)}px)`);
      else if (fx.type === 'grayscale') parts.push(`grayscale(${a.toFixed(3)})`);
      else if (fx.type === 'sepia') parts.push(`sepia(${a.toFixed(3)})`);
      else if (fx.type === 'invert') parts.push(`invert(${a.toFixed(3)})`);
      else if (fx.type === 'hue') parts.push(`hue-rotate(${Math.round(a * 360)}deg)`);
    }
    return parts.length ? parts.join(' ') : 'none';
  }

  function vignetteAmount(clip) {
    const fx = (clip.effects || []).find(f => f.type === 'vignette' && f.enabled !== false);
    return fx ? num(fx.amount, 50) / 100 : 0;
  }

  function getChromaScratch(env, w, h) {
    const sc = env.scratch ? env.scratch('chroma', w, h) : null;
    if (sc) {
      const cv = sc.canvas || sc;
      if (cv && cv.width === w && cv.height === h) {
        return { cv, cx: sc.ctx || cv.getContext('2d', { willReadFrequently: true }) };
      }
    }
    if (chromaCache) {
      let bySize = chromaCache.get(env);
      if (!bySize) { bySize = new Map(); chromaCache.set(env, bySize); }
      const k = `${w}x${h}`;
      let entry = bySize.get(k);
      if (!entry) {
        const cv = env.createCanvas(w, h);
        entry = { cv, cx: cv.getContext('2d', { willReadFrequently: true }) };
        bySize.set(k, entry);
      }
      return entry;
    }
    const cv = env.createCanvas(w, h);
    return { cv, cx: cv.getContext('2d', { willReadFrequently: true }) };
  }

  function applyChromaKey(env, frame, key) {
    const maxSide = env.maxKeySize || 1920;
    const k = Math.min(1, maxSide / Math.max(frame.width, frame.height));
    const w = Math.max(2, Math.round(frame.width * k));
    const h = Math.max(2, Math.round(frame.height * k));
    const { cv, cx } = getChromaScratch(env, w, h);
    cx.setTransform(1, 0, 0, 1, 0, 0);
    cx.globalAlpha = 1;
    cx.globalCompositeOperation = 'source-over';
    cx.filter = 'none';
    cx.clearRect(0, 0, w, h);
    cx.drawImage(frame.image, 0, 0, w, h);
    const img = cx.getImageData(0, 0, w, h);
    const d = img.data;
    const hex = String(key.color || '#00ff00').replace('#', '').padEnd(6, '0');
    const kr = parseInt(hex.slice(0, 2), 16);
    const kg = parseInt(hex.slice(2, 4), 16);
    const kb = parseInt(hex.slice(4, 6), 16);
    // Distância no plano de crominância (Cb/Cr), robusta a variações de luminosidade.
    const kcb = -0.169 * kr - 0.331 * kg + 0.5 * kb;
    const kcr = 0.5 * kr - 0.419 * kg - 0.081 * kb;
    const tol = 10 + clamp(num(key.tolerance, 40) / 100) * 110;
    const soft = 1 + clamp(num(key.softness, 20) / 100) * 80;
    const spill = clamp(num(key.spill, 50) / 100);
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const cb = -0.169 * r - 0.331 * g + 0.5 * b;
      const cr = 0.5 * r - 0.419 * g - 0.081 * b;
      const dist = Math.sqrt((cb - kcb) * (cb - kcb) + (cr - kcr) * (cr - kcr));
      if (dist < tol) d[i + 3] = 0;
      else if (dist < tol + soft) {
        const a = (dist - tol) / soft;
        d[i + 3] = d[i + 3] * a;
        if (spill > 0) { // reduz contaminação da cor-chave nas bordas
          const avg = (r + b) / 2;
          if (kg > kr && kg > kb && g > avg) d[i + 1] = g - (g - avg) * spill * (1 - a);
          else if (kb > kr && kb > kg && b > (r + g) / 2) d[i + 2] = b - (b - (r + g) / 2) * spill * (1 - a);
        }
      }
    }
    cx.putImageData(img, 0, 0);
    return { image: cv, width: w, height: h };
  }

  function maskPath(ctx, mask, clip, lt, bw, bh) {
    const mx = prop(clip, 'mask.x', lt) * bw;
    const my = prop(clip, 'mask.y', lt) * bh;
    const mw = Math.max(1, prop(clip, 'mask.w', lt) * bw);
    const mh = Math.max(1, prop(clip, 'mask.h', lt) * bh);
    ctx.translate(mx, my);
    ctx.rotate((num(mask.rotation) * Math.PI) / 180);
    ctx.beginPath();
    if (mask.type === 'ellipse') ctx.ellipse(0, 0, mw / 2, mh / 2, 0, 0, Math.PI * 2);
    else if (mask.type === 'polygon' && Array.isArray(mask.points) && mask.points.length >= 3) {
      mask.points.forEach((pt, i) => {
        const px = num(pt[0]) * mw;
        const py = num(pt[1]) * mh;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      });
      ctx.closePath();
    } else if (mask.type === 'rounded') roundRectPath(ctx, -mw / 2, -mh / 2, mw, mh, Math.min(mw, mh) * 0.18);
    else ctx.rect(-mw / 2, -mh / 2, mw, mh);
  }
  function roundRectPath(ctx, x, y, w, h, r) { roundRect(ctx, x, y, w, h, r); }

  /* ---------- Renderização ---------- */

  function viewport(timeline, env) {
    const W = timeline.settings.width;
    const H = timeline.settings.height;
    const S = Math.min(env.width / W, env.height / H);
    return { W, H, S, ox: (env.width - W * S) / 2, oy: (env.height - H * S) / 2 };
  }

  function mediaBox(clip, frame, W, H) {
    const fit = clip.transform?.fit || 'contain';
    const mw = frame.width || W;
    const mh = frame.height || H;
    if (fit === 'fill') return { bw: W, bh: H };
    const k = fit === 'cover' ? Math.max(W / mw, H / mh) : Math.min(W / mw, H / mh);
    return { bw: mw * k, bh: mh * k };
  }

  /**
   * Desenha uma imagem com perspectiva (giro em torno do eixo vertical "tiltY" ou horizontal
   * "tiltX", em graus) fatiando-a em tiras afins. É uma projeção real por tira, idêntica no
   * preview e na exportação (Canvas 2D não tem transformação projetiva nativa).
   */
  function drawTilted(c2, img, sx, sy, sw, sh, dx, dy, dw, dh, tiltX, tiltY) {
    const ty = (clamp(num(tiltY), -85, 85) * Math.PI) / 180, tx = (clamp(num(tiltX), -85, 85) * Math.PI) / 180;
    const vertical = Math.abs(ty) >= Math.abs(tx);
    const th = vertical ? ty : tx;
    const N = 28;
    const f = 2.4 * Math.max(dw, dh);
    const cx0 = dx + dw / 2, cy0 = dy + dh / 2;
    for (let i = 0; i < N; i++) {
      const u0 = i / N, u1 = (i + 1) / N;
      if (vertical) {
        const proj = u => { const x = (u - 0.5) * dw; const z = x * Math.sin(th); const k = f / (f + z); return { x: cx0 + x * Math.cos(th) * k, k }; };
        const a = proj(u0), b = proj(u1), k = (a.k + b.k) / 2;
        const w = b.x - a.x;
        if (Math.abs(w) < 0.01) continue;
        c2.drawImage(img, sx + u0 * sw, sy, sw / N, sh, Math.min(a.x, b.x) - 0.3, cy0 - (dh * k) / 2, Math.abs(w) + 0.6, dh * k);
      } else {
        const proj = u => { const y = (u - 0.5) * dh; const z = -y * Math.sin(th); const k = f / (f + z); return { y: cy0 + y * Math.cos(th) * k, k }; };
        const a = proj(u0), b = proj(u1), k = (a.k + b.k) / 2;
        const hgt = b.y - a.y;
        if (Math.abs(hgt) < 0.01) continue;
        c2.drawImage(img, sx, sy + u0 * sh, sw, sh / N, cx0 - (dw * k) / 2, Math.min(a.y, b.y) - 0.3, dw * k, Math.abs(hgt) + 0.6);
      }
    }
  }

  /** Contorno de silhueta (adesivo) a partir do alpha já recortado em `src` (canvas do tamanho do env). */
  function stampOutline(env, ctx, src, width, color, alpha) {
    if (!(width > 0.3)) return;
    const oc = env.scratch ? env.scratch('outline') : env.createCanvas(env.width, env.height);
    const o = oc.getContext('2d');
    o.setTransform(1, 0, 0, 1, 0, 0); o.globalAlpha = 1; o.filter = 'none';
    o.globalCompositeOperation = 'source-over';
    o.clearRect(0, 0, env.width, env.height);
    const steps = width > 6 ? 24 : 16;
    for (let i = 0; i < steps; i++) { const a = (i / steps) * Math.PI * 2; o.drawImage(src, Math.cos(a) * width, Math.sin(a) * width); }
    o.globalCompositeOperation = 'source-in';
    o.fillStyle = color || '#ffffff';
    o.fillRect(0, 0, env.width, env.height);
    o.globalCompositeOperation = 'source-over';
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = alpha; ctx.drawImage(oc, 0, 0); ctx.restore();
  }

  /**
   * Recorte do apresentador: desenha o quadro ATUAL do clipe de origem (mesma transformação,
   * recorte e cor do clipe-base, então os pixels coincidem por construção) e aplica o matte
   * (WebM VP9 com alpha deste clipe) com destination-in. Sem matte disponível, não desenha nada.
   */
  function drawSubject(ctx, timeline, layer, env, vp) {
    const clip = layer.clip;
    const { W, H, S, ox, oy } = vp;
    const box = { clipId: clip.id, trackId: clip.trackId, cx: W / 2, cy: H / 2, w: W, h: H, rotation: 0, tail: layer.tail, isText: false, isGraphic: false };
    const t = clip.start + layer.localT;
    let src = (timeline.clips || []).find(c => c.id === clip.subject.sourceClipId);
    // clipe-base dividido depois do efeito: usa o pedaço da mesma mídia/faixa que cobre o instante
    if (src && !src.freeze && (t < src.start || t >= src.start + src.duration)) src = (timeline.clips || []).find(c => c.mediaName === src.mediaName && c.trackId === src.trackId && !c.disabled && t >= c.start && t < c.start + c.duration) || src;
    if (!src || !env.createCanvas || !env.getFrame) return box;
    const srcLt = t - src.start;
    if (!src.freeze && (srcLt < -1e-6 || srcLt >= src.duration)) return box;
    const own = evalState(timeline, layer);
    if (own.alpha <= 0.001) return box;
    const sLayer = { clip: src, track: null, localT: clamp(srcLt, 0, src.duration), tail: false, transition: null };
    const frame = env.getFrame(src, sourceTime(src, sLayer.localT), sLayer);
    const matte = env.getFrame(clip, sourceTime(clip, layer.localT), layer);
    if (!frame || !matte) return box;
    const sst = evalState(timeline, sLayer);
    const { bw, bh } = mediaBox(src, frame, W, H);
    const sc = Math.max(0.001, sst.scale * sst.sm);
    const iso = env.scratch ? env.scratch('subject') : env.createCanvas(env.width, env.height);
    const c2 = iso.getContext('2d');
    c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.filter = 'none'; c2.globalCompositeOperation = 'source-over';
    c2.clearRect(0, 0, env.width, env.height);
    const tr = src.transform || {};
    const cl = clamp(num(tr.cropLeft), 0, 0.95), cr = clamp(num(tr.cropRight), 0, 0.95 - cl), ct = clamp(num(tr.cropTop), 0, 0.95), cb = clamp(num(tr.cropBottom), 0, 0.95 - ct);
    c2.save();
    c2.setTransform(S, 0, 0, S, ox, oy);
    c2.translate(W / 2 + sst.x + sst.dx, H / 2 + sst.y + sst.dy);
    c2.rotate((sst.rotation * Math.PI) / 180);
    c2.scale(sc, sc);
    c2.imageSmoothingEnabled = true; c2.imageSmoothingQuality = env.smoothing || 'high';
    c2.filter = filterString(src, S, 0);
    c2.drawImage(frame.image, cl * frame.width, ct * frame.height, Math.max(1, frame.width * (1 - cl - cr)), Math.max(1, frame.height * (1 - ct - cb)), -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb));
    c2.filter = 'none';
    c2.globalCompositeOperation = 'destination-in';
    c2.drawImage(matte.image, cl * matte.width, ct * matte.height, Math.max(1, matte.width * (1 - cl - cr)), Math.max(1, matte.height * (1 - ct - cb)), -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb));
    c2.restore();
    c2.globalCompositeOperation = 'source-over';
    const ol = clip.video?.outline;
    if (ol && num(ol.width) > 0) stampOutline(env, ctx, iso, num(ol.width) * S, ol.color, own.alpha);
    const sh = num(clip.video?.shadow);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = own.alpha;
    if (sh > 0) { ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = sh * S; ctx.shadowOffsetY = sh * 0.25 * S; }
    ctx.drawImage(iso, 0, 0);
    ctx.restore();
    return box;
  }

  function mixHex(a, b, k) {
    const pa = /^#([0-9a-f]{6})/i.exec(a || ''), pb = /^#([0-9a-f]{6})/i.exec(b || '');
    if (!pa || !pb) return k < 0.5 ? a : b;
    const x = parseInt(pa[1], 16), y = parseInt(pb[1], 16), m = sh => Math.round(((x >> sh) & 255) + (((y >> sh) & 255) - ((x >> sh) & 255)) * k);
    return `rgb(${m(16)},${m(8)},${m(0)})`;
  }

  /**
   * Fundo de destaque (clip.backdrop): escurece, desfoca e dessatura TUDO o que já foi composto abaixo deste clipe
   * (apresentador incluso) enquanto ele está na tela — a palavra-chave vira o único assunto do quadro.
   * fadeIn/fadeOut são próprios do fundo: clipes vizinhos com fade 0 trocam a frase sem o fundo piscar.
   */
  function drawBackdrop(ctx, env, vp, bd, lt, duration) {
    const fi = num(bd.fadeIn, 0.3), fo = num(bd.fadeOut, 0.3);
    const a = clamp(fi > 0 ? lt / fi : 1) * clamp(fo > 0 ? (duration - lt) / fo : 1);
    if (a <= 0.003) return;
    const cv = ctx.canvas, w = cv ? cv.width : env.width, h = cv ? cv.height : env.height;
    const blur = clamp(num(bd.blur)) * 24 * vp.S * a, desat = clamp(num(bd.desaturate)) * a, dim = clamp(num(bd.dim, 0.6)) * a;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none';
    if (cv && env.createCanvas && (blur > 0.3 || desat > 0.01)) {
      const sc = env.scratch ? env.scratch('backdrop') : env.createCanvas(w, h), c2 = sc.getContext('2d');
      c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over'; c2.filter = 'none';
      c2.clearRect(0, 0, sc.width, sc.height); c2.drawImage(cv, 0, 0, sc.width, sc.height);
      const m = Math.ceil(blur * 2); // sobra para a borda do desfoque não revelar o quadro nítido
      ctx.filter = `${blur > 0.3 ? `blur(${blur.toFixed(2)}px) ` : ''}saturate(${(1 - desat).toFixed(3)})`;
      ctx.drawImage(sc, -m, -m, w + 2 * m, h + 2 * m);
      ctx.filter = 'none';
    }
    if (dim > 0.003) { ctx.globalAlpha = dim; ctx.fillStyle = bd.tint || '#000000'; ctx.fillRect(0, 0, w, h); ctx.globalAlpha = 1; }
    if (bd.glow) {
      const g = ctx.createRadialGradient(w / 2, h * 1.12, 0, w / 2, h * 1.12, h * 0.85);
      g.addColorStop(0, hexToRgba(bd.glow, 0.34 * a)); g.addColorStop(1, hexToRgba(bd.glow, 0));
      ctx.globalCompositeOperation = 'lighter'; ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
  }

  function drawLayer(ctx, timeline, layer, env, vp) {
    const clip = layer.clip;
    if (clip.subject) return drawSubject(ctx, timeline, layer, env, vp);
    const lt = layer.localT;
    const { W, H, S, ox, oy } = vp;
    const st = evalState(timeline, layer);
    const isText = clip.type === 'text' || clip.type === 'caption';
    const isGraphic = clip.type === 'graphic';

    let frame = null;
    let textLayout = null;
    let bw;
    let bh;
    if (isGraphic) {
      bw = W;
      bh = H;
    } else if (isText) {
      textLayout = isKinetic(clip) ? layoutKinetic(ctx, clip, timeline) : layoutText(ctx, clip, timeline);
      bw = textLayout.w;
      bh = textLayout.h;
    } else {
      frame = env.getFrame ? env.getFrame(clip, sourceTime(clip, lt), layer) : null;
      const dims = frame || (env.getDims ? env.getDims(clip) : null) || { width: W, height: H };
      const box = mediaBox(clip, dims, W, H);
      bw = box.bw;
      bh = box.bh;
    }

    const box = { clipId: clip.id, trackId: clip.trackId, cx: W / 2 + st.x, cy: H / 2 + st.y, w: bw * st.scale, h: bh * st.scale, rotation: st.rotation, tail: layer.tail, isText, isGraphic };
    if (clip.backdrop) drawBackdrop(ctx, env, vp, clip.backdrop, lt, clip.duration);
    if ((!isText && !isGraphic && !frame) || st.alpha <= 0.001) return box;
    if (isGraphic && !graphics()) return box;

    if (!isText && !isGraphic && clip.chromaKey && clip.chromaKey.enabled && env.createCanvas) {
      frame = applyChromaKey(env, frame, clip.chromaKey);
    }

    const L = { clip, isText, isGraphic, frame, textLayout, bw, bh };
    const samples = motionSamples(ctx, timeline, layer, env, vp, st, L);
    if (samples) drawBlurred(ctx, env, vp, samples, L);
    else paintLayer(ctx, env, vp, L, st, lt);

    if (st.flash > 0) {
      ctx.save();
      ctx.setTransform(S, 0, 0, S, ox, oy);
      ctx.globalAlpha = st.flash;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }
    return box;
  }

  /* ---------- Desfoque de movimento (obturador) ---------- */

  const scratchCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function scratchCanvas(env, name, w, h) {
    if (env.scratch) {
      const c = env.scratch(name, w, h), cv = c && (c.canvas || c);
      if (cv && cv.width === w && cv.height === h) return cv;
    }
    let m = scratchCache ? scratchCache.get(env) : null;
    if (!m) { m = new Map(); if (scratchCache) scratchCache.set(env, m); }
    let cv = m.get(name);
    if (!cv || cv.width !== w || cv.height !== h) { cv = env.createCanvas(w, h); m.set(name, cv); }
    return cv;
  }
  function resetCtx(c2) {
    c2.setTransform(1, 0, 0, 1, 0, 0); c2.globalAlpha = 1; c2.globalCompositeOperation = 'source-over'; c2.filter = 'none';
  }

  /** Cantos da caixa da camada em pixels do canvas, no estado st. */
  function layerCorners(st, bw, bh, vp) {
    const { W, H, S, ox, oy } = vp;
    const sc = Math.max(0.001, st.scale * st.sm), r = (st.rotation * Math.PI) / 180, cs = Math.cos(r), sn = Math.sin(r);
    const cx = W / 2 + st.x + st.dx, cy = H / 2 + st.y + st.dy, hw = (bw * sc) / 2, hh = (bh * sc) / 2;
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => ({ x: ox + S * (cx + a * hw * cs - b * hh * sn), y: oy + S * (cy + a * hw * sn + b * hh * cs) }));
  }

  /** A mesma camada dt segundos adiante (transição e cauda acompanham; o quadro da mídia é o mesmo). */
  function shiftLayer(layer, dt) {
    const clip = layer.clip;
    let lt = layer.localT + dt;
    if (!layer.tail) lt = clamp(lt, 0, Math.max(0, num(clip.duration) - 1e-6));
    const out = { ...layer, localT: lt };
    if (layer.transition) out.transition = { ...layer.transition, p: clamp(lt / Math.max(1e-6, num(layer.transition.duration, 1))) };
    if (layer.tail) out.tailP = clamp(num(layer.tailP) + (lt - layer.localT) / Math.max(1e-6, num(layer.tailDur, 1)));
    return out;
  }

  /**
   * Amostras do obturador aberto em volta do instante (clip.motionBlur { shutter°, samples }): só o movimento da
   * camada (posição, escala, giro, trajetória, transições, animação interna de gráficos e texto cinético), como o
   * desfoque de movimento das camadas nos editores profissionais. Parada (< 0,75 px no obturador) não amostra.
   */
  function motionSamples(ctx, timeline, layer, env, vp, st, L) {
    const clip = layer.clip;
    if (!clip.motionBlur || env.motionBlur === false || !ctx.canvas || !env.createCanvas) return null;
    const mb = motion().normalizeBlur(clip.motionBlur);
    if (!mb) return null;
    const fps = num(timeline.settings.fps, 30) || 30;
    const open = mb.shutter / 360 / fps;
    const ends = [-open / 2, open / 2].map(dt => evalState(timeline, shiftLayer(layer, dt)));
    const a = layerCorners(ends[0], L.bw, L.bh, vp), b = layerCorners(ends[1], L.bw, L.bh, vp), mid = layerCorners(st, L.bw, L.bh, vp);
    let travel = 0;
    for (let i = 0; i < 4; i++) travel = Math.max(travel, Math.hypot(a[i].x - mid[i].x, a[i].y - mid[i].y) + Math.hypot(b[i].x - mid[i].x, b[i].y - mid[i].y));
    if (!L.isGraphic && !(L.textLayout && L.textLayout.kinetic) && travel < 0.75) return null;
    const cap = Math.max(2, Math.min(mb.samples, num(env.motionBlurSamples, 32) || 32));
    const n = L.isGraphic || (L.textLayout && L.textLayout.kinetic) ? cap : Math.max(2, Math.min(cap, Math.ceil(travel / 1.5)));
    // amostras mais espaçadas que 2 px deixariam cópias visíveis: um desfoque leve em cada uma fecha o intervalo
    const gap = travel / n, soften = gap > 2 ? (gap * 0.35) / Math.max(1e-6, vp.S) : 0;
    const out = [];
    for (let k = 0; k < n; k++) {
      const l = shiftLayer(layer, open * ((k + 0.5) / n - 0.5));
      const s = evalState(timeline, l);
      if (soften) s.blur += soften;
      out.push({ layer: l, st: s });
    }
    return out;
  }

  /**
   * Média das amostras compostas sobre o fundo real: cada amostra é desenhada sobre uma cópia do que já está no
   * quadro (opaco) e entra numa média corrida (1/k). Média de imagens opacas é exata no source-over, então o que
   * fica parado sai idêntico, sem o escurecimento de somar 1/N em 8 bits, e o modo de mesclagem continua valendo.
   */
  function drawBlurred(ctx, env, vp, samples, L) {
    const cv = ctx.canvas, w = cv.width, h = cv.height;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, maxBlur = 0;
    for (const s of samples) {
      for (const p of layerCorners(s.st, L.bw, L.bh, vp)) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
      maxBlur = Math.max(maxBlur, s.st.blur);
    }
    let fx = 0;
    for (const f of L.clip.effects || []) if (f.enabled !== false && f.type === 'blur') fx += (num(f.amount, 50) / 100) * 30;
    const deco = L.clip.video || {};
    const m = vp.S * (3 * (maxBlur + fx) + 2 * num(deco.shadow) + num(deco.borderWidth) + 12) + (L.isText ? 0.25 * Math.hypot(x1 - x0, y1 - y0) : 0) + 2;
    let rx = Math.max(0, Math.floor(x0 - m)), ry = Math.max(0, Math.floor(y0 - m));
    let rw = Math.min(w, Math.ceil(x1 + m)) - rx, rh = Math.min(h, Math.ceil(y1 + m)) - ry;
    if (L.isGraphic || !Number.isFinite(rw + rh)) { rx = 0; ry = 0; rw = w; rh = h; }
    if (rw <= 0 || rh <= 0) return;
    const bg = scratchCanvas(env, 'mb-bg', w, h), comp = scratchCanvas(env, 'mb-comp', w, h), acc = scratchCanvas(env, 'mb-acc', w, h);
    const bx = bg.getContext('2d'), cx2 = comp.getContext('2d'), ax = acc.getContext('2d');
    // cópias pelo recorte com o canvas inteiro: no Skia, drawImage com retângulo de origem parcial mistura em baixa
    // precisão e a média corrida escurecia os tons escuros (10 → 1 em 16 amostras); assim sai exata
    const within = (c2, fn) => { c2.save(); resetCtx(c2); c2.beginPath(); c2.rect(rx, ry, rw, rh); c2.clip(); fn(); c2.restore(); };
    within(bx, () => { bx.clearRect(rx, ry, rw, rh); bx.drawImage(cv, 0, 0); });
    for (let k = 0; k < samples.length; k++) {
      within(cx2, () => {
        cx2.clearRect(rx, ry, rw, rh);
        cx2.drawImage(bg, 0, 0);
        paintLayer(cx2, env, vp, L, samples[k].st, samples[k].layer.localT);
      });
      within(ax, () => {
        if (k === 0) ax.clearRect(rx, ry, rw, rh);
        ax.globalAlpha = 1 / (k + 1);
        ax.drawImage(comp, 0, 0);
      });
    }
    ctx.save();
    resetCtx(ctx);
    ctx.beginPath(); ctx.rect(rx, ry, rw, rh); ctx.clip();
    ctx.drawImage(acc, 0, 0);
    ctx.restore();
  }

  /** Desenha a camada (já com quadro, layout e estado) em ctx. */
  function paintLayer(ctx, env, vp, L, st, lt) {
    const { clip, isText, isGraphic, frame, textLayout, bw, bh } = L;
    const { W, H, S, ox, oy } = vp;
    const sc = Math.max(0.001, st.scale * st.sm);
    const cx = W / 2 + st.x + st.dx;
    const cy = H / 2 + st.y + st.dy;
    const mask = clip.mask && clip.mask.enabled !== false && clip.mask.type ? clip.mask : null;
    const temp = num(clip.color?.temperature) / 100;
    const vig = vignetteAmount(clip);
    const iso = Boolean(mask || temp || vig) && env.createCanvas;
    const blend = clip.blendMode && clip.blendMode !== 'normal' ? clip.blendMode : 'source-over';

    let tc = ctx;
    let isoCanvas = null;
    if (iso) {
      isoCanvas = env.scratch ? env.scratch('iso') : env.createCanvas(env.width, env.height);
      tc = isoCanvas.getContext('2d');
      tc.setTransform(1, 0, 0, 1, 0, 0);
      tc.globalAlpha = 1;
      tc.globalCompositeOperation = 'source-over';
      tc.filter = 'none';
      tc.clearRect(0, 0, env.width, env.height);
    }

    const setLayerTransform = c2 => {
      c2.setTransform(S, 0, 0, S, ox, oy);
      c2.translate(cx, cy);
      c2.rotate((st.rotation * Math.PI) / 180);
      c2.scale(sc, sc);
    };

    tc.save();
    if (st.wipe) {
      tc.setTransform(S, 0, 0, S, ox, oy);
      tc.beginPath();
      const p = st.wipe.p;
      if (st.wipe.dir === 'left') tc.rect(W * (1 - p), 0, W * p, H);
      else if (st.wipe.dir === 'right') tc.rect(0, 0, W * p, H);
      else if (st.wipe.dir === 'up') tc.rect(0, H * (1 - p), W, H * p);
      else tc.rect(0, 0, W, H * p);
      tc.clip();
    }
    if (!iso) {
      tc.globalAlpha = st.alpha;
      tc.globalCompositeOperation = blend;
    }
    setLayerTransform(tc);
    tc.filter = filterString(clip, S, st.blur);
    if (isGraphic) {
      tc.translate(-W / 2, -H / 2);
      graphics().draw(tc, clip, lt, W, H);
    } else if (isText) {
      textLayout.shadowScale = S * sc;
      if (textLayout.kinetic) drawKinetic(tc, clip, textLayout, lt);
      else drawTextBlock(tc, clip, textLayout);
    } else {
      const tr = clip.transform || {};
      const cl = clamp(num(tr.cropLeft), 0, 0.95);
      const cr = clamp(num(tr.cropRight), 0, 0.95 - cl);
      const ct = clamp(num(tr.cropTop), 0, 0.95);
      const cb = clamp(num(tr.cropBottom), 0, 0.95 - ct);
      const fw = frame.width;
      const fh = frame.height;
      tc.imageSmoothingEnabled = true;
      tc.imageSmoothingQuality = env.smoothing || 'high';
      const rx = -bw / 2 + cl * bw, ry = -bh / 2 + ct * bh, rw = bw * (1-cl-cr), rh = bh * (1-ct-cb);
      const deco = clip.video || {};
      const outline = () => { tc.beginPath(); tc.roundRect(rx, ry, rw, rh, Math.min(num(deco.radius) / sc, rw / 2, rh / 2)); };
      if (deco.shadow > 0) {
        tc.save(); tc.shadowColor = '#000000aa'; tc.shadowBlur = deco.shadow * S; tc.shadowOffsetY = 4 * S;
        outline(); tc.fillStyle = '#000000'; tc.fill(); tc.restore();
      }
      tc.save(); outline(); tc.clip();
      const tiltX = prop(clip, 'tiltX', lt), tiltY = prop(clip, 'tiltY', lt);
      if (Math.abs(tiltX) > 0.05 || Math.abs(tiltY) > 0.05) {
        drawTilted(tc, frame.image, cl * fw, ct * fh, Math.max(1, fw * (1 - cl - cr)), Math.max(1, fh * (1 - ct - cb)), -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb), tiltX, tiltY);
      } else if (frame.region) {
        // janela da mídia já recortada e escalada pelo decodificador; o recorte do clipe vem do outline acima
        const rg = frame.region, iw = frame.image.width, ih = frame.image.height;
        const kx = S * sc * bw * rg.w / iw, ky = S * sc * bh * rg.h / ih;
        if (Math.abs(st.rotation) < 0.01 && Math.abs(kx - 1) < 0.002 && Math.abs(ky - 1) < 0.002) {
          // 1:1 com a tela: cópia sem reamostrar; parada, cai no pixel inteiro (desloca < 0,5 px, fica nítida)
          let X = ox + S * cx + S * sc * (rg.x - 0.5) * bw, Y = oy + S * cy + S * sc * (rg.y - 0.5) * bh;
          if (frame.snap) { X = Math.round(X); Y = Math.round(Y); }
          tc.setTransform(1, 0, 0, 1, 0, 0);
          tc.imageSmoothingQuality = 'low';
          tc.drawImage(frame.image, X, Y);
        } else tc.drawImage(frame.image, 0, 0, iw, ih, (rg.x - 0.5) * bw, (rg.y - 0.5) * bh, rg.w * bw, rg.h * bh);
      } else tc.drawImage(
        frame.image,
        cl * fw, ct * fh, Math.max(1, fw * (1 - cl - cr)), Math.max(1, fh * (1 - ct - cb)),
        -bw / 2 + cl * bw, -bh / 2 + ct * bh, bw * (1 - cl - cr), bh * (1 - ct - cb)
      );
      tc.restore();
      if (deco.borderWidth > 0) { outline(); tc.strokeStyle = deco.borderColor || "#ffffff"; tc.lineWidth = deco.borderWidth / sc; tc.stroke(); }
    }
    tc.filter = 'none';
    tc.restore();

    if (iso) {
      if (temp) {
        tc.save();
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalCompositeOperation = 'source-atop';
        tc.fillStyle = temp > 0 ? `rgba(255,140,0,${(Math.abs(temp) * 0.28).toFixed(3)})` : `rgba(0,110,255,${(Math.abs(temp) * 0.28).toFixed(3)})`;
        tc.fillRect(0, 0, env.width, env.height);
        tc.restore();
      }
      if (vig) {
        tc.save();
        setLayerTransform(tc);
        tc.globalCompositeOperation = 'source-atop';
        const rad = Math.hypot(bw, bh) / 2;
        const g = tc.createRadialGradient(0, 0, rad * (0.75 - vig * 0.45), 0, 0, rad);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop(1, `rgba(0,0,0,${(0.35 + vig * 0.6).toFixed(3)})`);
        tc.fillStyle = g;
        tc.fillRect(-bw / 2, -bh / 2, bw, bh);
        tc.restore();
      }
      if (mask) {
        const mCanvas = env.scratch ? env.scratch('mask') : env.createCanvas(env.width, env.height);
        const mc = mCanvas.getContext('2d');
        mc.setTransform(1, 0, 0, 1, 0, 0);
        mc.filter = 'none';
        mc.globalCompositeOperation = 'source-over';
        mc.clearRect(0, 0, env.width, env.height);
        mc.save();
        const feather = Math.max(0, prop(clip, 'mask.feather', lt)) * S * sc;
        mc.filter = feather > 0.2 ? `blur(${feather.toFixed(2)}px)` : 'none';
        setLayerTransform(mc);
        maskPath(mc, mask, clip, lt, bw, bh);
        mc.fillStyle = '#fff';
        mc.fill();
        mc.restore();
        mc.filter = 'none';
        tc.save();
        tc.setTransform(1, 0, 0, 1, 0, 0);
        tc.globalCompositeOperation = mask.invert ? 'destination-out' : 'destination-in';
        tc.drawImage(mCanvas, 0, 0);
        tc.restore();
      }
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = st.alpha;
      ctx.globalCompositeOperation = blend;
      ctx.drawImage(isoCanvas, 0, 0);
      ctx.restore();
    }
  }

  /**
   * Desenha o instante t da timeline em ctx. Retorna as caixas (em coordenadas do projeto)
   * de cada camada visível, usadas pelo player para seleção e alças de transformação.
   */
  function renderFrame(ctx, timeline, t, env) {
    const vp = viewport(timeline, env);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.fillStyle = env.letterboxColor || '#000000';
    ctx.fillRect(0, 0, env.width, env.height);
    ctx.fillStyle = timeline.settings.backgroundColor || '#000000';
    ctx.fillRect(vp.ox, vp.oy, vp.W * vp.S, vp.H * vp.S);
    ctx.save();
    ctx.beginPath();
    ctx.rect(vp.ox, vp.oy, vp.W * vp.S, vp.H * vp.S);
    ctx.clip();
    const boxes = [];
    for (const layer of collectLayers(timeline, t)) {
      const b = drawLayer(ctx, timeline, layer, env, vp);
      if (b && !b.tail) boxes.push(b);
    }
    ctx.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    return boxes;
  }

  /**
   * Cadeia de tratamento de voz (clip.audio.voice) como lista neutra de estágios. É a ÚNICA fonte
   * dos parâmetros: a exportação traduz para filtros FFmpeg (voice-processing.filters) e o preview
   * para nós WebAudio (player.js), então os dois ouvem a mesma cadeia. Os limites são os mesmos
   * da normalização persistida.
   */
  function voiceChain(v) {
    if (!v || typeof v !== 'object' || v.enabled === false) return [];
    const fin = (x, d) => (Number.isFinite(+x) ? +x : d);
    const r1 = x => Math.round(x * 10) / 10;
    const p = {
      hpf: Math.round(clamp(fin(v.hpf, 80), 60, 140)),
      mudFreq: Math.round(clamp(fin(v.mudFreq, 300), 150, 600)), mudGain: r1(clamp(fin(v.mudGain, 0), -8, 0)),
      deess: Math.round(clamp(fin(v.deess, 0.3), 0, 0.95) * 100) / 100, deessFreq: Math.round(clamp(fin(v.deessFreq, 0.4), 0, 1) * 100) / 100,
      ratio: r1(clamp(fin(v.ratio, 2.5), 1, 6)), thresholdDb: r1(clamp(fin(v.thresholdDb, -24), -50, 0)),
      attackMs: Math.round(clamp(fin(v.attackMs, 10), 1, 100)), releaseMs: Math.round(clamp(fin(v.releaseMs, 140), 20, 1000)),
      presenceFreq: Math.round(clamp(fin(v.presenceFreq, 3500), 2000, 6000)), presenceGain: r1(clamp(fin(v.presenceGain, 0), -6, 6)),
      airGain: r1(clamp(fin(v.airGain, 0), 0, 4)), makeupDb: r1(clamp(fin(v.makeupDb, 0), -12, 12))
    };
    const out = [{ type: 'highpass', freq: p.hpf, poles: 2 }, { type: 'highpass', freq: p.hpf, poles: 2 }];
    if (p.mudGain < -0.05) out.push({ type: 'peaking', freq: p.mudFreq, q: 1.1, gainDb: p.mudGain });
    if (p.ratio > 1.01) out.push({ type: 'compressor', thresholdDb: p.thresholdDb, ratio: p.ratio, attackMs: p.attackMs, releaseMs: p.releaseMs, knee: 4 });
    // previewShelfDb: efeito médio do de-esser medido na análise da voz (o preview não tem de-esser dinâmico)
    if (p.deess > 0.01) out.push({ type: 'deesser', intensity: p.deess, freq: p.deessFreq, previewShelfDb: Number.isFinite(+v.previewShelfDb) ? r1(clamp(+v.previewShelfDb, -12, 0)) : r1(-4 * p.deess) });
    if (Math.abs(p.presenceGain) > 0.05) out.push({ type: 'peaking', freq: p.presenceFreq, q: 1.0, gainDb: p.presenceGain });
    if (p.airGain > 0.05) out.push({ type: 'highshelf', freq: 10000, gainDb: p.airGain });
    if (Math.abs(p.makeupDb) > 0.05) out.push({ type: 'gain', gainDb: p.makeupDb });
    return out;
  }

  /** Proteção do master na exportação (alimiter), também usada pelo monitor do preview. */
  function masterLimiter(settings = {}) {
    if (settings.clippingProtection === false) return null;
    if (settings.audioNormalize) {
      const tp = Number.isFinite(Number(settings.truePeakMax)) ? Number(settings.truePeakMax) : -1.5;
      return { ceiling: Math.min(0.95, Math.pow(10, (tp - 0.3) / 20)), attackMs: 5, releaseMs: 50 };
    }
    return { ceiling: 0.98, attackMs: 5, releaseMs: 50 };
  }

  return {
    VISUAL_TRACK_TYPES, OVERLAP_TRANSITIONS, TRANSITION_TYPES, ANIMATION_TYPES, KINETIC_MODES, graphics, BLEND_MODES, KEYFRAME_PROPS, EFFECT_TYPES, TEXT_PRESETS,
    clamp, interpolateKeyframes, baseValue, prop, position, motion, speedAt, instantSpeed, sourceOffset, sourceTime, sourceSpan,
    productionDuration, audioBus, localTimeForSource, collectLayers, hasDepth, collectAudible, audioGain, evalState, layoutText, viewport, mediaBox, renderFrame,
    voiceChain, masterLimiter
  };
});
