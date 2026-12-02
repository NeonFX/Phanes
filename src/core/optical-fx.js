/*
 * Creative Studio — Shared Optical & Analog FX Engine (Browser + Node UMD).
 *
 * Deterministic, frame-accurate pixel effects shared by Web Editor preview and Node export.
 * Supports legacy effects (blur, grayscale, sepia, invert, hue, vignette), 9 optical FX
 * (film-grain, halation, bloom, chromatic-aberration, vignette-pro, light-leak, motion-blur,
 * lens-distortion, vhs-crt) and 13 style FX (glitch, rgb-split, pixelate, shake, zoom-blur,
 * tilt-shift, sharpen, posterize, duotone, neon-edges, mirror, strobe, letterbox).
 * Transitions with pixel effects (glitch, pixelate, cross zoom…) run these same kernels.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSOpticalFx = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LEGACY_EFFECT_TYPES = ['blur', 'grayscale', 'sepia', 'invert', 'hue', 'vignette'];
  const OPTICAL_EFFECT_TYPES = [
    'film-grain',
    'halation',
    'bloom',
    'chromatic-aberration',
    'vignette-pro',
    'light-leak',
    'motion-blur',
    'lens-distortion',
    'vhs-crt',
    'glitch', 'rgb-split', 'pixelate', 'shake', 'zoom-blur', 'tilt-shift', 'sharpen',
    'posterize', 'duotone', 'neon-edges', 'mirror', 'strobe', 'letterbox'
  ];
  // os de estilo (categoria 'stylize') entram na mesma passada de pixels; a lista serve só para agrupar na interface
  const STYLE_EFFECT_TYPES = ['glitch', 'rgb-split', 'pixelate', 'shake', 'zoom-blur', 'tilt-shift', 'sharpen', 'posterize', 'duotone', 'neon-edges', 'mirror', 'strobe', 'letterbox'];
  const ALL_EFFECT_TYPES = [...LEGACY_EFFECT_TYPES, ...OPTICAL_EFFECT_TYPES];

  const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
  const fin = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const round2 = v => Math.round(v * 100) / 100;
  const round3 = v => Math.round(v * 1000) / 1000;
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  function parseHexRgb(hex, fallback = [255, 255, 255]) {
    const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return fallback;
    const h = m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1];
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function normHex(v, d = '#ffffff') {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(v || '').trim());
    if (!m) return d;
    if (m[1].length === 3) return '#' + m[1].split('').map(c => c + c).join('').toLowerCase();
    return '#' + m[1].toLowerCase();
  }

  /* ---------- Effect Schemas, Defaults & Presets ---------- */

  const EFFECT_DEFS = {
    blur: { label: 'Desfoque', category: 'classic', defaults: { amount: 25 }, params: {} },
    grayscale: { label: 'Preto e Branco', category: 'classic', defaults: { amount: 100 }, params: {} },
    sepia: { label: 'Sépia', category: 'classic', defaults: { amount: 60 }, params: {} },
    invert: { label: 'Inverter', category: 'classic', defaults: { amount: 100 }, params: {} },
    hue: { label: 'Rotação de Matiz', category: 'classic', defaults: { amount: 25 }, params: {} },
    vignette: { label: 'Vinheta Simples', category: 'classic', defaults: { amount: 45 }, params: {} },
    'film-grain': {
      label: 'Film Grain',
      category: 'optical',
      defaults: { amount: 28, size: 1.2, roughness: 0.45, monochrome: true, shadowBias: 0.35, seed: 17, animate: true },
      params: {
        size: { label: 'Tamanho', min: 0.5, max: 3.0, step: 0.1, def: 1.2 },
        roughness: { label: 'Aspereza', min: 0, max: 1, step: 0.05, def: 0.45 },
        shadowBias: { label: 'Sombras', min: 0, max: 1, step: 0.05, def: 0.35 },
        monochrome: { label: 'Monocromático', type: 'boolean', def: true },
        animate: { label: 'Animar por quadro', type: 'boolean', def: true },
        seed: { label: 'Semente', min: 1, max: 9999, step: 1, def: 17 }
      }
    },
    halation: {
      label: 'Halation',
      category: 'optical',
      defaults: { amount: 35, threshold: 0.72, radius: 18, color: '#ff3b1f', spread: 0.55 },
      params: {
        threshold: { label: 'Limiar', min: 0.2, max: 0.98, step: 0.02, def: 0.72 },
        radius: { label: 'Raio', min: 2, max: 60, step: 1, def: 18 },
        spread: { label: 'Espalhamento', min: 0, max: 1, step: 0.05, def: 0.55 },
        color: { label: 'Cor', type: 'color', def: '#ff3b1f' }
      }
    },
    bloom: {
      label: 'Bloom / Glow',
      category: 'optical',
      defaults: { amount: 35, threshold: 0.65, radius: 22, softness: 0.5, tint: '#ffffff', desaturate: 0.25 },
      params: {
        threshold: { label: 'Limiar', min: 0.15, max: 0.98, step: 0.02, def: 0.65 },
        radius: { label: 'Raio', min: 2, max: 72, step: 1, def: 22 },
        softness: { label: 'Suavidade', min: 0, max: 1, step: 0.05, def: 0.5 },
        desaturate: { label: 'Dessaturar', min: 0, max: 1, step: 0.05, def: 0.25 },
        tint: { label: 'Matiz', type: 'color', def: '#ffffff' }
      }
    },
    'chromatic-aberration': {
      label: 'Aberração Cromática',
      category: 'optical',
      defaults: { amount: 35, shift: 7, mode: 'radial', edgeFalloff: 0.7, angle: 0 },
      params: {
        shift: { label: 'Deslocamento', min: 0, max: 30, step: 0.5, def: 7 },
        mode: { label: 'Modo', type: 'select', options: [['radial', 'Radial'], ['horizontal', 'Linear']], def: 'radial' },
        edgeFalloff: { label: 'Bordas', min: 0, max: 1, step: 0.05, def: 0.7 },
        angle: { label: 'Ângulo', min: -180, max: 180, step: 5, def: 0 }
      }
    },
    'vignette-pro': {
      label: 'Vinheta Avançada',
      category: 'optical',
      defaults: { amount: 45, midpoint: 0.55, roundness: 0.15, feather: 0.45, color: '#000000', highlights: 0.35 },
      params: {
        midpoint: { label: 'Ponto médio', min: 0.1, max: 0.95, step: 0.02, def: 0.55 },
        roundness: { label: 'Arredondamento', min: -1, max: 1, step: 0.05, def: 0.15 },
        feather: { label: 'Suavização', min: 0.05, max: 1, step: 0.05, def: 0.45 },
        highlights: { label: 'Prot. Realces', min: 0, max: 1, step: 0.05, def: 0.35 },
        color: { label: 'Cor', type: 'color', def: '#000000' }
      }
    },
    'light-leak': {
      label: 'Light Leak',
      category: 'optical',
      defaults: { amount: 40, style: 'warm-edge', position: 0.25, speed: 0.5, colorA: '#ff8a2b', colorB: '#ff2f56', seed: 11 },
      params: {
        style: {
          label: 'Estilo', type: 'select',
          options: [['warm-edge', 'Borda Quente'], ['amber-flare', 'Flare Âmbar'], ['prism-streak', 'Feixe Prisma'], ['cool-burn', 'Frio Lateral']],
          def: 'warm-edge'
        },
        position: { label: 'Posição', min: 0, max: 1, step: 0.02, def: 0.25 },
        speed: { label: 'Velocidade', min: 0, max: 3, step: 0.1, def: 0.5 },
        colorA: { label: 'Cor A', type: 'color', def: '#ff8a2b' },
        colorB: { label: 'Cor B', type: 'color', def: '#ff2f56' },
        seed: { label: 'Semente', min: 1, max: 9999, step: 1, def: 11 }
      }
    },
    'motion-blur': {
      label: 'Desfoque de movimento da câmera',
      category: 'optical',
      defaults: { amount: 65, shutterAngle: 180, samples: 7 },
      params: {
        shutterAngle: { label: 'Obturador (°)', min: 45, max: 360, step: 15, def: 180 },
        samples: { label: 'Amostras', min: 3, max: 11, step: 2, def: 7 }
      }
    },
    'lens-distortion': {
      label: 'Distorção de Lente',
      category: 'optical',
      defaults: { amount: 40, k1: -0.25, k2: 0, zoom: 1.0, centerX: 0.5, centerY: 0.5 },
      params: {
        k1: { label: 'Curvatura K1', min: -1, max: 1, step: 0.05, def: -0.25 },
        k2: { label: 'Curvatura K2', min: -0.5, max: 0.5, step: 0.05, def: 0 },
        zoom: { label: 'Compensar Zoom', min: 0.7, max: 1.4, step: 0.02, def: 1.0 }
      }
    },
    'vhs-crt': {
      label: 'VHS / CRT',
      category: 'optical',
      defaults: { amount: 50, scanlines: 0.35, chromaBleed: 0.5, jitter: 0.25, curvature: 0.15, noise: 0.25, seed: 23 },
      params: {
        scanlines: { label: 'Scanlines', min: 0, max: 1, step: 0.05, def: 0.35 },
        chromaBleed: { label: 'Sangria Chroma', min: 0, max: 1, step: 0.05, def: 0.5 },
        jitter: { label: 'Tremor Linha', min: 0, max: 1, step: 0.05, def: 0.25 },
        curvature: { label: 'Curvatura CRT', min: 0, max: 1, step: 0.05, def: 0.15 },
        noise: { label: 'Ruído Fita', min: 0, max: 1, step: 0.05, def: 0.25 }
      }
    },
    glitch: {
      label: 'Glitch',
      category: 'stylize',
      defaults: { amount: 55, density: 0.45, shift: 70, rgb: 0.6, speed: 12, seed: 7 },
      params: {
        density: { label: 'Faixas', min: 0, max: 1, step: 0.05, def: 0.45 },
        shift: { label: 'Deslocamento', min: 0, max: 240, step: 2, def: 70 },
        rgb: { label: 'Separar cores', min: 0, max: 1, step: 0.05, def: 0.6 },
        speed: { label: 'Trocas por segundo', min: 1, max: 30, step: 1, def: 12 },
        seed: { label: 'Semente', min: 1, max: 9999, step: 1, def: 7 }
      }
    },
    'rgb-split': {
      label: 'Separação RGB',
      category: 'stylize',
      defaults: { amount: 50, distance: 14, angle: 0 },
      params: {
        distance: { label: 'Distância', min: 0, max: 80, step: 1, def: 14 },
        angle: { label: 'Ângulo', min: -180, max: 180, step: 5, def: 0 }
      }
    },
    pixelate: {
      label: 'Mosaico',
      category: 'stylize',
      defaults: { amount: 60, size: 28 },
      params: { size: { label: 'Tamanho do bloco', min: 4, max: 160, step: 1, def: 28 } }
    },
    shake: {
      label: 'Tremor de câmera',
      category: 'stylize',
      defaults: { amount: 40, speed: 6, travel: 36, roll: 1.2, seed: 5 },
      params: {
        speed: { label: 'Velocidade', min: 0.5, max: 24, step: 0.5, def: 6 },
        travel: { label: 'Percurso', min: 2, max: 160, step: 2, def: 36 },
        roll: { label: 'Giro (°)', min: 0, max: 8, step: 0.1, def: 1.2 },
        seed: { label: 'Semente', min: 1, max: 9999, step: 1, def: 5 }
      }
    },
    'zoom-blur': {
      label: 'Desfoque de zoom',
      category: 'stylize',
      defaults: { amount: 45, centerX: 0.5, centerY: 0.5, samples: 12 },
      params: {
        centerX: { label: 'Centro X', min: 0, max: 1, step: 0.01, def: 0.5 },
        centerY: { label: 'Centro Y', min: 0, max: 1, step: 0.01, def: 0.5 },
        samples: { label: 'Amostras', min: 4, max: 24, step: 1, def: 12 }
      }
    },
    'tilt-shift': {
      label: 'Tilt-shift',
      category: 'stylize',
      defaults: { amount: 70, focus: 0.5, width: 0.22, radius: 16 },
      params: {
        focus: { label: 'Faixa nítida', min: 0, max: 1, step: 0.01, def: 0.5 },
        width: { label: 'Largura', min: 0.04, max: 0.8, step: 0.01, def: 0.22 },
        radius: { label: 'Desfoque', min: 2, max: 48, step: 1, def: 16 }
      }
    },
    sharpen: {
      label: 'Nitidez',
      category: 'stylize',
      defaults: { amount: 40, radius: 1 },
      params: { radius: { label: 'Raio', min: 1, max: 4, step: 1, def: 1 } }
    },
    posterize: {
      label: 'Posterizar',
      category: 'stylize',
      defaults: { amount: 100, levels: 5 },
      params: { levels: { label: 'Tons', min: 2, max: 16, step: 1, def: 5 } }
    },
    duotone: {
      label: 'Duotone',
      category: 'stylize',
      defaults: { amount: 100, shadows: '#1b1464', highlights: '#ff6b81' },
      params: {
        shadows: { label: 'Sombras', type: 'color', def: '#1b1464' },
        highlights: { label: 'Luzes', type: 'color', def: '#ff6b81' }
      }
    },
    'neon-edges': {
      label: 'Contorno neon',
      category: 'stylize',
      defaults: { amount: 100, color: '#22e5ff', gain: 2.2, keep: 0.15 },
      params: {
        color: { label: 'Cor', type: 'color', def: '#22e5ff' },
        gain: { label: 'Força do traço', min: 0.5, max: 6, step: 0.1, def: 2.2 },
        keep: { label: 'Imagem por baixo', min: 0, max: 1, step: 0.05, def: 0.15 }
      }
    },
    mirror: {
      label: 'Espelho',
      category: 'stylize',
      defaults: { amount: 100, mode: 'left' },
      params: {
        mode: { label: 'Lado', type: 'select', options: [['left', 'Esquerda → direita'], ['right', 'Direita → esquerda'], ['top', 'Cima → baixo'], ['bottom', 'Baixo → cima'], ['quad', 'Quatro cantos']], def: 'left' }
      }
    },
    strobe: {
      label: 'Estrobo',
      category: 'stylize',
      defaults: { amount: 60, rate: 6, color: '#ffffff' },
      params: {
        rate: { label: 'Piscadas por segundo', min: 1, max: 15, step: 1, def: 6 },
        color: { label: 'Cor', type: 'color', def: '#ffffff' }
      }
    },
    letterbox: {
      label: 'Barras de cinema',
      category: 'stylize',
      defaults: { amount: 100, ratio: '2.39', color: '#000000' },
      params: {
        ratio: { label: 'Proporção', type: 'select', options: [['2.39', '2.39:1'], ['2.0', '2:1'], ['1.85', '1.85:1'], ['1.33', '4:3'], ['1.0', '1:1']], def: '2.39' },
        color: { label: 'Cor', type: 'color', def: '#000000' }
      }
    }
  };

  const OPTICAL_PRESETS = {
    '35mm-subtle': { label: '35mm Sutil', type: 'film-grain', amount: 22, params: { size: 1.1, roughness: 0.4, monochrome: true, shadowBias: 0.35, animate: true } },
    '16mm-grit': { label: '16mm Orgânico', type: 'film-grain', amount: 48, params: { size: 1.8, roughness: 0.7, monochrome: false, shadowBias: 0.5, animate: true } },
    'tungsten-halation': { label: 'Halation Tungstênio', type: 'halation', amount: 42, params: { threshold: 0.7, radius: 22, color: '#ff341a', spread: 0.65 } },
    'dream-bloom': { label: 'Glow Suave', type: 'bloom', amount: 36, params: { threshold: 0.62, radius: 26, softness: 0.65, tint: '#fff7ea', desaturate: 0.2 } },
    'anamorphic-fringe': { label: 'Fringe Anamórfico', type: 'chromatic-aberration', amount: 40, params: { shift: 8, mode: 'radial', edgeFalloff: 0.85, angle: 0 } },
    'cinema-shutter-180': { label: 'Obturador 180°', type: 'motion-blur', amount: 75, params: { shutterAngle: 180, samples: 7 } },
    'crt-broadcast': { label: 'CRT Retro', type: 'vhs-crt', amount: 55, params: { scanlines: 0.45, chromaBleed: 0.6, jitter: 0.2, curvature: 0.25, noise: 0.2 } },
    'glitch-hit': { label: 'Glitch forte', type: 'glitch', amount: 85, params: { density: 0.7, shift: 140, rgb: 0.9, speed: 18, seed: 7 } },
    'handheld': { label: 'Câmera na mão', type: 'shake', amount: 30, params: { speed: 2.5, travel: 24, roll: 0.8, seed: 5 } },
    'earthquake': { label: 'Impacto', type: 'shake', amount: 85, params: { speed: 16, travel: 60, roll: 2.4, seed: 9 } },
    'censor': { label: 'Censura', type: 'pixelate', amount: 100, params: { size: 44 } },
    'miniature': { label: 'Miniatura', type: 'tilt-shift', amount: 85, params: { focus: 0.55, width: 0.16, radius: 22 } },
    'duotone-sunset': { label: 'Duotone pôr do sol', type: 'duotone', amount: 100, params: { shadows: '#2b1055', highlights: '#ffb347' } },
    'duotone-mint': { label: 'Duotone menta', type: 'duotone', amount: 100, params: { shadows: '#0b2b3a', highlights: '#7dffc3' } }
  };

  function normEffectParams(type, rawParams = {}) {
    const def = EFFECT_DEFS[type];
    if (!def) return {};
    const defaults = def.defaults || {};
    const spec = def.params || {};
    const out = {};
    for (const [k, meta] of Object.entries(spec)) {
      const val = rawParams[k] !== undefined ? rawParams[k] : defaults[k];
      if (meta.type === 'boolean') out[k] = Boolean(val);
      else if (meta.type === 'color') out[k] = normHex(val, meta.def);
      else if (meta.type === 'select') {
        const allowed = meta.options.map(o => o[0]);
        out[k] = allowed.includes(val) ? val : meta.def;
      } else {
        out[k] = round3(clamp(fin(val, meta.def), meta.min, meta.max));
      }
    }
    return out;
  }

  function normalizeEffects(list) {
    if (!Array.isArray(list)) return [];
    const usedIds = new Set();
    const out = [];
    for (let i = 0; i < list.length && out.length < 12; i++) {
      const raw = list[i];
      if (!raw || typeof raw !== 'object') continue;
      const preset = Object.hasOwn(OPTICAL_PRESETS, raw.preset) ? OPTICAL_PRESETS[raw.preset] : null;
      const fx = preset && (!raw.type || raw.type === preset.type)
        ? { ...preset, ...raw, type: preset.type, params: { ...preset.params, ...raw.params } }
        : raw;
      if (!ALL_EFFECT_TYPES.includes(fx.type)) continue;
      const def = EFFECT_DEFS[fx.type];
      let suffix = 1;
      let id = typeof fx.id === 'string' && /^[\w-]{1,40}$/.test(fx.id) ? fx.id : `fx-${i + 1}`;
      while (usedIds.has(id)) id = `fx-${i + 1}-${suffix++}`;
      usedIds.add(id);

      const amount = round2(clamp(fin(fx.amount, def.defaults?.amount ?? 50), 0, 100));
      const enabled = fx.enabled !== false;
      const item = { id, type: fx.type, amount, enabled };
      if (fx.preset && typeof fx.preset === 'string') item.preset = fx.preset.slice(0, 40);
      const pSrc = fx.params && typeof fx.params === 'object' ? { ...def.defaults, ...fx.params } : { ...def.defaults, ...fx };
      const params = normEffectParams(fx.type, pSrc);
      if (Object.keys(params).length) item.params = params;
      out.push(item);
    }
    return out;
  }

  function hasOpticalEffects(effects) {
    return Array.isArray(effects) && effects.some(f => f && f.enabled !== false && OPTICAL_EFFECT_TYPES.includes(f.type) && fin(f.amount, 50) > 0.01);
  }

  /* ---------- Deterministic Hash & Pure-JS Separable Blur ---------- */

  function hash3i(x, y, z) {
    let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(z | 0, 2147483647)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  }

  function sampleBilinear(src, w, h, fx, fy, out, outOff = 0) {
    const x = clamp(fx, 0, w - 1);
    const y = clamp(fy, 0, h - 1);
    const x0 = x | 0;
    const y0 = y | 0;
    const x1 = x0 + 1 < w ? x0 + 1 : x0;
    const y1 = y0 + 1 < h ? y0 + 1 : y0;
    const tx = x - x0;
    const ty = y - y0;
    const itx = 1 - tx;
    const ity = 1 - ty;
    const i00 = (y0 * w + x0) * 4;
    const i10 = (y0 * w + x1) * 4;
    const i01 = (y1 * w + x0) * 4;
    const i11 = (y1 * w + x1) * 4;
    const w00 = itx * ity * src[i00 + 3], w10 = tx * ity * src[i10 + 3];
    const w01 = itx * ty * src[i01 + 3], w11 = tx * ty * src[i11 + 3];
    const alpha = w00 + w10 + w01 + w11;
    const inv = alpha > 0 ? 1 / alpha : 0;
    out[outOff] = (src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11) * inv;
    out[outOff + 1] = (src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11) * inv;
    out[outOff + 2] = (src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11) * inv;
    out[outOff + 3] = alpha;
  }

  /**
   * 2-pass separable sliding-window box blur on RGBA Float32/Uint8 buffer (O(1) per pixel).
   * Pure JS: guaranteed identical across Browser and Node @napi-rs/canvas.
   */
  function separableBlurRGBA(buf, w, h, radius, passes = 2) {
    const r = Math.max(1, Math.min(80, Math.round(radius)));
    const tmp = new Float32Array(w * h * 4);
    const work = buf instanceof Float32Array ? buf : Float32Array.from(buf);
    const win = r * 2 + 1;
    const inv = 1 / win;

    for (let pass = 0; pass < passes; pass++) {
      // Horizontal
      for (let y = 0; y < h; y++) {
        const row = y * w;
        let sr = 0, sg = 0, sb = 0, sa = 0;
        for (let k = -r; k <= r; k++) {
          const cx = k < 0 ? 0 : k >= w ? w - 1 : k;
          const idx = (row + cx) * 4;
          sr += work[idx]; sg += work[idx + 1]; sb += work[idx + 2]; sa += work[idx + 3];
        }
        for (let x = 0; x < w; x++) {
          const dst = (row + x) * 4;
          tmp[dst] = sr * inv; tmp[dst + 1] = sg * inv; tmp[dst + 2] = sb * inv; tmp[dst + 3] = sa * inv;
          const xAdd = x + r + 1 < w ? x + r + 1 : w - 1;
          const xSub = x - r >= 0 ? x - r : 0;
          const iAdd = (row + xAdd) * 4;
          const iSub = (row + xSub) * 4;
          sr += work[iAdd] - work[iSub];
          sg += work[iAdd + 1] - work[iSub + 1];
          sb += work[iAdd + 2] - work[iSub + 2];
          sa += work[iAdd + 3] - work[iSub + 3];
        }
      }
      // Vertical
      for (let x = 0; x < w; x++) {
        let sr = 0, sg = 0, sb = 0, sa = 0;
        for (let k = -r; k <= r; k++) {
          const cy = k < 0 ? 0 : k >= h ? h - 1 : k;
          const idx = (cy * w + x) * 4;
          sr += tmp[idx]; sg += tmp[idx + 1]; sb += tmp[idx + 2]; sa += tmp[idx + 3];
        }
        for (let y = 0; y < h; y++) {
          const dst = (y * w + x) * 4;
          work[dst] = sr * inv; work[dst + 1] = sg * inv; work[dst + 2] = sb * inv; work[dst + 3] = sa * inv;
          const yAdd = y + r + 1 < h ? y + r + 1 : h - 1;
          const ySub = y - r >= 0 ? y - r : 0;
          const iAdd = (yAdd * w + x) * 4;
          const iSub = (ySub * w + x) * 4;
          sr += tmp[iAdd] - tmp[iSub];
          sg += tmp[iAdd + 1] - tmp[iSub + 1];
          sb += tmp[iAdd + 2] - tmp[iSub + 2];
          sa += tmp[iAdd + 3] - tmp[iSub + 3];
        }
      }
    }
    if (buf !== work) {
      for (let i = 0; i < buf.length; i++) buf[i] = work[i];
    }
    return buf;
  }

  /* ---------- Individual Optical Effect Kernels ---------- */

  function applyFilmGrain(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['film-grain'].defaults;
    const amt = (fin(fx.amount, 28) / 100) * 44;
    if (amt < 0.05) return;
    const cell = Math.max(0.5, fin(p.size, 1.2) * (opts.scale || 1));
    const rough = clamp(fin(p.roughness, 0.45), 0, 1);
    const mono = p.monochrome !== false;
    const shBias = clamp(fin(p.shadowBias, 0.35), 0, 1);
    const seed = Math.round(fin(p.seed, 17));
    const fps = fin(opts.fps, 30);
    const frameIdx = p.animate === false ? 0 : Math.round(fin(opts.frameTime, 0) * fps);
    const zBase = seed * 10007 + frameIdx * 7919;

    const invCell = 1 / cell;
    for (let y = 0; y < h; y++) {
      const gy = Math.floor(y * invCell);
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 4) continue;
        const gx = Math.floor(x * invCell);
        const y01 = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        // Organic film response: strongest in midtones & upper shadows, tapers off in pure black/white
        const response = (3.4 * y01 * (1 - y01) + shBias * (1 - y01) * 0.45) * (0.35 + 0.65 * Math.min(1, y01 * 6 + 0.25));
        if (mono) {
          const nCoarse = hash3i(gx, gy, zBase) - 0.5;
          const nFine = hash3i(x, y, zBase + 31) - 0.5;
          const n = (nCoarse * (1 - rough * 0.45) + nFine * (rough * 0.45 + 0.15)) * amt * response;
          d[i] = clamp(d[i] + n, 0, 255);
          d[i + 1] = clamp(d[i + 1] + n, 0, 255);
          d[i + 2] = clamp(d[i + 2] + n, 0, 255);
        } else {
          const nR = (hash3i(gx, gy, zBase) - 0.5) * amt * response;
          const nG = (hash3i(gx, gy, zBase + 131) - 0.5) * amt * response;
          const nB = (hash3i(gx, gy, zBase + 263) - 0.5) * amt * response;
          d[i] = clamp(d[i] + nR, 0, 255);
          d[i + 1] = clamp(d[i + 1] + nG, 0, 255);
          d[i + 2] = clamp(d[i + 2] + nB, 0, 255);
        }
      }
    }
  }

  function applyHighlightGlow(d, w, h, fx, opts, isHalation) {
    const def = isHalation ? EFFECT_DEFS.halation.defaults : EFFECT_DEFS.bloom.defaults;
    const p = fx.params || def;
    const amt = clamp(fin(fx.amount, 35) / 100, 0, 1);
    if (amt < 0.002) return;

    const thresh = clamp(fin(p.threshold, def.threshold), 0.05, 0.99);
    const div = opts.interactive ? 3 : 2;
    const dw = Math.max(8, Math.floor(w / div));
    const dh = Math.max(8, Math.floor(h / div));
    const down = new Float32Array(dw * dh * 4);

    const tint = parseHexRgb(isHalation ? (p.color || '#ff3b1f') : (p.tint || '#ffffff'));
    const tr = tint[0] / 255, tg = tint[1] / 255, tb = tint[2] / 255;
    const soft = isHalation ? clamp(fin(p.spread, 0.55), 0.05, 1) : clamp(fin(p.softness, 0.5), 0.05, 1);
    const desat = isHalation ? 0 : clamp(fin(p.desaturate, 0.25), 0, 1);

    for (let dy = 0; dy < dh; dy++) {
      const sy = Math.min(h - 1, Math.floor((dy + 0.5) * h / dh));
      for (let dx = 0; dx < dw; dx++) {
        const sx = Math.min(w - 1, Math.floor((dx + 0.5) * w / dw));
        const si = (sy * w + sx) * 4;
        if (d[si + 3] < 8) continue;
        const r = d[si] / 255, g = d[si + 1] / 255, b = d[si + 2] / 255;
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (lum <= thresh) continue;
        const excess = Math.pow(clamp((lum - thresh) / (1 - thresh), 0, 1), 1.3 - soft * 0.45);
        const di = (dy * dw + dx) * 4;
        if (isHalation) {
          down[di] = excess * tr * 255;
          down[di + 1] = excess * tg * 255;
          down[di + 2] = excess * tb * 255;
        } else {
          const sr = r + (lum - r) * desat;
          const sg = g + (lum - g) * desat;
          const sb = b + (lum - b) * desat;
          down[di] = sr * excess * tr * 255;
          down[di + 1] = sg * excess * tg * 255;
          down[di + 2] = sb * excess * tb * 255;
        }
        down[di + 3] = 255;
      }
    }

    const rad = Math.max(1, Math.round((fin(p.radius, def.radius) * (opts.scale || 1)) / div));
    separableBlurRGBA(down, dw, dh, rad, 2);

    const strength = amt * (isHalation ? 1.35 : 1.15);
    for (let y = 0; y < h; y++) {
      const fy = ((y + 0.5) * dh / h) - 0.5;
      const y0 = Math.max(0, Math.min(dh - 1, Math.floor(fy)));
      const y1 = Math.min(dh - 1, y0 + 1);
      const ty = clamp(fy - y0, 0, 1);
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 4) continue;
        const fxCoord = ((x + 0.5) * dw / w) - 0.5;
        const x0 = Math.max(0, Math.min(dw - 1, Math.floor(fxCoord)));
        const x1 = Math.min(dw - 1, x0 + 1);
        const tx = clamp(fxCoord - x0, 0, 1);
        const i00 = (y0 * dw + x0) * 4;
        const i10 = (y0 * dw + x1) * 4;
        const i01 = (y1 * dw + x0) * 4;
        const i11 = (y1 * dw + x1) * 4;
        const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
        const hr = clamp((down[i00] * w00 + down[i10] * w10 + down[i01] * w01 + down[i11] * w11) / 255 * strength, 0, 1);
        const hg = clamp((down[i00 + 1] * w00 + down[i10 + 1] * w10 + down[i01 + 1] * w01 + down[i11 + 1] * w11) / 255 * strength, 0, 1);
        const hb = clamp((down[i00 + 2] * w00 + down[i10 + 2] * w10 + down[i01 + 2] * w01 + down[i11 + 2] * w11) / 255 * strength, 0, 1);
        if (hr < 0.001 && hg < 0.001 && hb < 0.001) continue;
        const br = d[i] / 255, bg = d[i + 1] / 255, bb = d[i + 2] / 255;
        d[i] = Math.round((1 - (1 - br) * (1 - hr)) * 255);
        d[i + 1] = Math.round((1 - (1 - bg) * (1 - hg)) * 255);
        d[i + 2] = Math.round((1 - (1 - bb) * (1 - hb)) * 255);
      }
    }
  }

  function applyChromaticAberration(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['chromatic-aberration'].defaults;
    const amt = clamp(fin(fx.amount, 35) / 100, 0, 1);
    const maxShift = fin(p.shift, 7) * amt * (opts.scale || 1);
    if (maxShift < 0.15) return;
    const src = new Uint8ClampedArray(d);
    const radial = p.mode !== 'horizontal';
    const falloff = clamp(fin(p.edgeFalloff, 0.7), 0, 1);
    const ang = (fin(p.angle, 0) * Math.PI) / 180;
    const ax = Math.cos(ang), ay = Math.sin(ang);
    const cx = w * 0.5, cy = h * 0.5;
    const maxRad = Math.hypot(cx, cy) || 1;
    const sample = [0, 0, 0, 0];

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (src[i + 3] < 4) continue;
        let dx, dy;
        if (radial) {
          const rx = x - cx, ry = y - cy;
          const dist = Math.hypot(rx, ry);
          if (dist < 1e-3) continue;
          const norm = dist / maxRad;
          const mag = maxShift * ((1 - falloff) + falloff * norm * norm);
          dx = (rx / dist) * mag;
          dy = (ry / dist) * mag;
        } else {
          dx = ax * maxShift;
          dy = ay * maxShift;
        }
        sampleBilinear(src, w, h, x - dx, y - dy, sample);
        d[i] = Math.round(sample[0]);
        sampleBilinear(src, w, h, x + dx, y + dy, sample);
        d[i + 2] = Math.round(sample[2]);
      }
    }
  }

  function applyVignettePro(d, w, h, fx) {
    const p = fx.params || EFFECT_DEFS['vignette-pro'].defaults;
    const amt = clamp(fin(fx.amount, 45) / 100, 0, 1);
    if (amt < 0.005) return;
    const mid = clamp(fin(p.midpoint, 0.55), 0.1, 0.95);
    const roundness = clamp(fin(p.roundness, 0.15), -1, 1);
    const feather = clamp(fin(p.feather, 0.45), 0.05, 1);
    const hiProt = clamp(fin(p.highlights, 0.35), 0, 1);
    const col = parseHexRgb(p.color || '#000000', [0, 0, 0]);
    const cx = w * 0.5, cy = h * 0.5;
    const invRx = 1 / Math.max(1, cx);
    const invRy = 1 / Math.max(1, cy);
    const exp = roundness >= 0 ? 2 : 2 + Math.abs(roundness) * 2.2;
    const aspectBlend = roundness > 0 ? roundness : 0;
    const minHalf = Math.min(cx, cy);

    const e0 = Math.max(0.01, mid - feather * 0.55);
    const e1 = mid + feather * 0.65;

    for (let y = 0; y < h; y++) {
      const nyEllip = Math.abs((y - cy) * invRy);
      const nyCirc = Math.abs((y - cy) / Math.max(1, minHalf));
      const ny = nyEllip * (1 - aspectBlend) + nyCirc * aspectBlend;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 4) continue;
        const nxEllip = Math.abs((x - cx) * invRx);
        const nxCirc = Math.abs((x - cx) / Math.max(1, minHalf));
        const nx = nxEllip * (1 - aspectBlend) + nxCirc * aspectBlend;
        const dist = Math.pow(Math.pow(nx, exp) + Math.pow(ny, exp), 1 / exp);
        const vig = smoothstep(e0, e1, dist) * amt;
        if (vig < 0.002) continue;
        const lum = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        const k = vig * (1 - hiProt * lum * lum * 0.85);
        d[i] = Math.round(d[i] * (1 - k) + col[0] * k);
        d[i + 1] = Math.round(d[i + 1] * (1 - k) + col[1] * k);
        d[i + 2] = Math.round(d[i + 2] * (1 - k) + col[2] * k);
      }
    }
  }

  function applyLightLeak(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['light-leak'].defaults;
    const amt = clamp(fin(fx.amount, 40) / 100, 0, 1);
    if (amt < 0.005) return;
    const style = p.style || 'warm-edge';
    const t = fin(opts.frameTime, 0) * fin(p.speed, 0.5);
    const pos = clamp(fin(p.position, 0.25), 0, 1);
    const cA = parseHexRgb(p.colorA || '#ff8a2b');
    const cB = parseHexRgb(p.colorB || '#ff2f56');
    const seed = fin(p.seed, 11);

    const driftA = Math.sin(t * 1.3 + seed) * 0.14;
    const driftB = Math.cos(t * 0.9 + seed * 1.7) * 0.14;
    let ax = (pos < 0.5 ? 0.08 : 0.92) + driftA * 0.5;
    let ay = 0.22 + pos * 0.5 + driftB;
    let bx = (pos < 0.5 ? 0.28 : 0.72) - driftA;
    let by = 0.65 - pos * 0.3 + driftB * 0.5;
    let rA = 0.55, rB = 0.45;
    if (style === 'amber-flare') { ax = 0.18 + pos * 0.6 + driftA; ay = 0.18 + driftB; rA = 0.68; rB = 0.42; }
    else if (style === 'prism-streak') { ax = pos + driftA; ay = 0.5 + driftB; rA = 0.42; rB = 0.52; }
    else if (style === 'cool-burn') { ax = 0.88 + driftA * 0.4; ay = 0.35 + driftB; rA = 0.55; rB = 0.5; }

    for (let y = 0; y < h; y++) {
      const ny = y / h;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 4) continue;
        const nx = x / w;
        const dA = Math.hypot((nx - ax) * (style === 'prism-streak' ? 1.8 : 0.9), ny - ay);
        const dB = Math.hypot(nx - bx, (ny - by) * 0.85);
        const fA = Math.pow(clamp(1 - dA / rA, 0, 1), 2.1) * amt;
        const fB = Math.pow(clamp(1 - dB / rB, 0, 1), 2.3) * amt * 0.85;
        if (fA < 0.002 && fB < 0.002) continue;
        const lr = clamp((cA[0] * fA + cB[0] * fB) / 255, 0, 1);
        const lg = clamp((cA[1] * fA + cB[1] * fB) / 255, 0, 1);
        const lb = clamp((cA[2] * fA + cB[2] * fB) / 255, 0, 1);
        d[i] = Math.round((1 - (1 - d[i] / 255) * (1 - lr)) * 255);
        d[i + 1] = Math.round((1 - (1 - d[i + 1] / 255) * (1 - lg)) * 255);
        d[i + 2] = Math.round((1 - (1 - d[i + 2] / 255) * (1 - lb)) * 255);
      }
    }
  }

  /** Estimate coarse block motion vectors (prev -> curr) on downscaled luma. */
  function applyMotionBlur(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['motion-blur'].defaults;
    const exposure = clamp(fin(p.shutterAngle, 180), 45, 360) / 360 * clamp(fin(fx.amount, 65) / 100);
    const count = Math.max(3, Math.min(opts.interactive ? 5 : 11, Math.round(fin(p.samples, 7))));
    const vel = opts.velocity;
    if (!vel || exposure < 0.002) return;
    const tx = vel.dx * exposure, ty = vel.dy * exposure;
    const zoom = vel.dScale * exposure, roll = vel.dRot * Math.PI / 180 * exposure;
    if (Math.hypot(tx, ty) + Math.max(w, h) * (Math.abs(zoom) + Math.abs(roll)) < 0.3) return;

    const src = new Uint8ClampedArray(d);
    const alphaSample = [0, 0, 0, 0];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const rx = x - (vel.cx ?? w / 2), ry = y - (vel.cy ?? h / 2);
        const vx = tx + rx * zoom - ry * roll, vy = ty + ry * zoom + rx * roll;
        const mag = Math.hypot(vx, vy);
        if (mag < 0.3) continue;
        const limit = Math.min(1, Math.max(w, h) * 0.15 / mag);
        let r = 0, g = 0, b = 0, alpha = 0;
        for (let step = 0; step < count; step++) {
          const phase = (step / (count - 1) - 0.5) * limit;
          sampleBilinear(src, w, h, x + vx * phase, y + vy * phase, alphaSample);
          const a = alphaSample[3];
          r += alphaSample[0] * a;
          g += alphaSample[1] * a;
          b += alphaSample[2] * a;
          alpha += a;
        }
        if (alpha <= 0) continue;
        d[i] = r / alpha;
        d[i + 1] = g / alpha;
        d[i + 2] = b / alpha;
        d[i + 3] = alpha / count;
      }
    }
  }

  function applyLensDistortion(d, w, h, fx) {
    const p = fx.params || EFFECT_DEFS['lens-distortion'].defaults;
    const amt = clamp(fin(fx.amount, 40) / 100, 0, 1);
    const k1 = fin(p.k1, -0.25) * amt;
    const k2 = fin(p.k2, 0) * amt;
    const zoom = clamp(fin(p.zoom, 1.0), 0.5, 1.6);
    if (Math.abs(k1) < 1e-4 && Math.abs(k2) < 1e-4 && Math.abs(zoom - 1) < 1e-4) return;
    const cx = clamp(fin(p.centerX, 0.5), 0.1, 0.9) * w;
    const cy = clamp(fin(p.centerY, 0.5), 0.1, 0.9) * h;
    const normR = Math.max(1, Math.min(w, h) * 0.5);
    const src = new Uint8ClampedArray(d);
    const sample = [0, 0, 0, 0];

    for (let y = 0; y < h; y++) {
      const ny = (y - cy) / normR;
      for (let x = 0; x < w; x++) {
        const nx = (x - cx) / normR;
        const r2 = nx * nx + ny * ny;
        const factor = (1 + k1 * r2 + k2 * r2 * r2) / zoom;
        const sx = cx + nx * factor * normR;
        const sy = cy + ny * factor * normR;
        const i = (y * w + x) * 4;
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) {
          d[i] = 0; d[i + 1] = 0; d[i + 2] = 0;
        } else {
          sampleBilinear(src, w, h, sx, sy, sample);
          d[i] = Math.round(sample[0]);
          d[i + 1] = Math.round(sample[1]);
          d[i + 2] = Math.round(sample[2]);
          d[i + 3] = Math.round(sample[3]);
        }
      }
    }
  }

  function applyVhsCrt(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['vhs-crt'].defaults;
    const amt = clamp(fin(fx.amount, 50) / 100, 0, 1);
    if (amt < 0.01) return;
    const scanAmt = clamp(fin(p.scanlines, 0.35), 0, 1) * amt;
    const bleed = clamp(fin(p.chromaBleed, 0.5), 0, 1) * amt * 6 * (opts.scale || 1);
    const jitterAmt = clamp(fin(p.jitter, 0.25), 0, 1) * amt * 4 * (opts.scale || 1);
    const curv = clamp(fin(p.curvature, 0.15), 0, 1) * amt * 0.25;
    const noiseAmt = clamp(fin(p.noise, 0.25), 0, 1) * amt * 36;
    const seed = Math.round(fin(p.seed, 23));
    const frameIdx = Math.round(fin(opts.frameTime, 0) * fin(opts.fps, 30));

    const src = new Uint8ClampedArray(d);
    const sample = [0, 0, 0, 0];
    const sampleBleed = [0, 0, 0, 0];
    const scanPeriod = Math.max(2, Math.round(2 * (opts.scale || 1)));

    for (let y = 0; y < h; y++) {
      const ny = (y / h) * 2 - 1;
      const lineRand = hash3i(y, frameIdx, seed) - 0.5;
      const jx = (Math.abs(lineRand) > 0.44 ? lineRand * 3.2 : lineRand * 0.7) * jitterAmt;
      const scanMul = 1 - scanAmt * 0.35 * ((y % scanPeriod) === 0 ? 1 : 0);

      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (src[i + 3] < 4) continue;
        let sx = x + jx;
        let sy = y;
        if (curv > 0.002) {
          const nx = (x / w) * 2 - 1;
          const r2 = nx * nx + ny * ny;
          sx = ((nx * (1 + curv * r2) + 1) * 0.5) * w + jx;
          sy = ((ny * (1 + curv * r2) + 1) * 0.5) * h;
        }
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) {
          d[i] = 0; d[i + 1] = 0; d[i + 2] = 0;
          continue;
        }
        sampleBilinear(src, w, h, sx, sy, sample);
        let r = sample[0], g = sample[1], b = sample[2];
        if (bleed > 0.4) {
          sampleBilinear(src, w, h, sx - bleed, sy, sampleBleed);
          r = r * 0.65 + sampleBleed[0] * 0.35;
          sampleBilinear(src, w, h, sx + bleed * 0.6, sy, sampleBleed);
          b = b * 0.65 + sampleBleed[2] * 0.35;
        }
        const n = noiseAmt > 0.1 ? (hash3i(x, y, frameIdx * 13 + seed) - 0.5) * noiseAmt : 0;
        d[i] = Math.round(clamp(r * scanMul + n, 0, 255));
        d[i + 1] = Math.round(clamp(g * scanMul + n, 0, 255));
        d[i + 2] = Math.round(clamp(b * scanMul + n, 0, 255));
      }
    }
  }

  /* ---------- Efeitos de estilo (glitch, mosaico, tremor…) ---------- */
  // Todos levam o alfa junto: valem em vídeo de quadro cheio e em camadas com transparência (texto, PiP).

  const frameIndex = opts => Math.round(fin(opts.frameTime, 0) * fin(opts.fps, 30));

  function applyGlitch(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS.glitch.defaults;
    const amt = clamp(fin(fx.amount, 55) / 100, 0, 1);
    if (amt < 0.01) return;
    const k = opts.scale || 1;
    const seed = Math.round(fin(p.seed, 7));
    const step = Math.floor(fin(opts.frameTime, 0) * clamp(fin(p.speed, 12), 1, 30) + 1e-6);
    const density = clamp(fin(p.density, 0.45), 0, 1) * amt;
    const maxShift = fin(p.shift, 70) * amt * k;
    const split = Math.round(clamp(fin(p.rgb, 0.6), 0, 1) * amt * 14 * k * (0.4 + hash3i(step, 3, seed) * 0.9));
    const src = new Uint8ClampedArray(d);
    let y = 0, band = 0;
    while (y < h) {
      const bh = Math.max(2, Math.round((0.012 + hash3i(band, step, seed) * 0.11) * h));
      const hit = hash3i(band, step + 101, seed) < density;
      const off = hit ? Math.round((hash3i(band, step + 211, seed) - 0.5) * 2 * maxShift) : 0;
      const end = Math.min(h, y + bh);
      if (off || split) {
        for (let yy = y; yy < end; yy++) {
          const row = yy * w * 4;
          for (let x = 0; x < w; x++) {
            const sx = ((x - off) % w + w) % w;
            const i = row + x * 4, g = row + sx * 4;
            const rr = row + (sx - split < 0 ? 0 : sx - split) * 4, bb = row + (sx + split >= w ? w - 1 : sx + split) * 4;
            const a = Math.max(src[g + 3], src[rr + 3], src[bb + 3]);
            if (!a) { d[i + 3] = 0; continue; }
            d[i] = src[rr] * src[rr + 3] / a;
            d[i + 1] = src[g + 1] * src[g + 3] / a;
            d[i + 2] = src[bb + 2] * src[bb + 3] / a;
            d[i + 3] = a;
          }
        }
      }
      y = end; band++;
    }
  }

  function applyRgbSplit(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['rgb-split'].defaults;
    const amt = clamp(fin(fx.amount, 50) / 100, 0, 1);
    const dist = fin(p.distance, 14) * amt * (opts.scale || 1);
    if (dist < 0.5) return;
    const ang = (fin(p.angle, 0) * Math.PI) / 180;
    const dx = Math.round(Math.cos(ang) * dist), dy = Math.round(Math.sin(ang) * dist);
    if (!dx && !dy) return;
    const src = new Uint8ClampedArray(d);
    for (let y = 0; y < h; y++) {
      const yr = clamp(y - dy, 0, h - 1), yb = clamp(y + dy, 0, h - 1);
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = (yr * w + clamp(x - dx, 0, w - 1)) * 4, b = (yb * w + clamp(x + dx, 0, w - 1)) * 4;
        const a = Math.max(src[i + 3], src[r + 3], src[b + 3]);
        if (!a) continue;
        d[i] = src[r] * src[r + 3] / a;
        d[i + 1] = src[i + 1] * src[i + 3] / a;
        d[i + 2] = src[b + 2] * src[b + 3] / a;
        d[i + 3] = a;
      }
    }
  }

  function applyPixelate(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS.pixelate.defaults;
    const amt = clamp(fin(fx.amount, 60) / 100, 0, 1);
    const size = Math.round(fin(p.size, 28) * amt * (opts.scale || 1));
    if (size < 2) return;
    // blocos contados a partir do centro: o mosaico não "anda" quando o tamanho muda
    const x0 = ((Math.floor(w / 2) % size) + size) % size - size, y0 = ((Math.floor(h / 2) % size) + size) % size - size;
    for (let by = y0; by < h; by += size) {
      for (let bx = x0; bx < w; bx += size) {
        const xa = Math.max(0, bx), xb = Math.min(w, bx + size), ya = Math.max(0, by), yb = Math.min(h, by + size);
        if (xa >= xb || ya >= yb) continue;
        let r = 0, g = 0, b = 0, a = 0;
        for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { const i = (y * w + x) * 4, al = d[i + 3]; r += d[i] * al; g += d[i + 1] * al; b += d[i + 2] * al; a += al; }
        const n = (xb - xa) * (yb - ya), inv = a > 0 ? 1 / a : 0;
        r *= inv; g *= inv; b *= inv; a /= n;
        for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { const i = (y * w + x) * 4; d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = a; }
      }
    }
  }

  function applyShake(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS.shake.defaults;
    const amt = clamp(fin(fx.amount, 40) / 100, 0, 1);
    if (amt < 0.01) return;
    const t = fin(opts.frameTime, 0) * clamp(fin(p.speed, 6), 0.5, 24) * Math.PI * 2;
    const s = Math.round(fin(p.seed, 5)) * 1.618;
    const wob = (a, b, ph) => (Math.sin(t * a + s + ph) + 0.55 * Math.sin(t * b + s * 2.3 + ph * 1.7)) / 1.55;
    const travel = fin(p.travel, 36) * amt * (opts.scale || 1);
    const dx = wob(1, 2.31, 0) * travel, dy = wob(0.83, 1.93, 2.1) * travel * 0.8;
    const rot = (wob(0.61, 1.37, 4.2) * fin(p.roll, 1.2) * amt * Math.PI) / 180;
    // aproxima o bastante para a borda nunca aparecer
    const zoom = 1 + (2 * travel + Math.abs(Math.sin(rot)) * Math.max(w, h)) / Math.min(w, h);
    const cs = Math.cos(rot) / zoom, sn = Math.sin(rot) / zoom, cx = w / 2, cy = h / 2;
    const src = new Uint8ClampedArray(d);
    const sample = [0, 0, 0, 0];
    for (let y = 0; y < h; y++) {
      const ry = y - cy;
      for (let x = 0; x < w; x++) {
        const rx = x - cx, i = (y * w + x) * 4;
        sampleBilinear(src, w, h, cx + rx * cs - ry * sn - dx, cy + rx * sn + ry * cs - dy, sample);
        d[i] = sample[0]; d[i + 1] = sample[1]; d[i + 2] = sample[2]; d[i + 3] = sample[3];
      }
    }
  }

  function applyZoomBlur(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['zoom-blur'].defaults;
    const amt = clamp(fin(fx.amount, 45) / 100, 0, 1);
    if (amt < 0.01) return;
    const n = Math.max(4, Math.round(opts.interactive ? Math.min(8, fin(p.samples, 12)) : fin(p.samples, 12)));
    if (opts.interactive && opts.qualityReport && fin(p.samples, 12) > 8) opts.qualityReport.reduced = true;
    const cx = clamp(fin(p.centerX, 0.5), 0, 1) * (w - 1), cy = clamp(fin(p.centerY, 0.5), 0, 1) * (h - 1);
    const reach = amt * 0.42;
    const src = new Uint8ClampedArray(d);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        // cada pixel começa num ponto diferente do raio: as cópias viram grão fino em vez de faixas
        const jit = hash3i(x, y, 91);
        for (let k = 0; k < n; k++) {
          const f = 1 - (reach * (k + jit)) / n;
          const sx = (cx + (x - cx) * f + 0.5) | 0, sy = (cy + (y - cy) * f + 0.5) | 0;
          const j = (sy * w + sx) * 4, al = src[j + 3];
          r += src[j] * al; g += src[j + 1] * al; b += src[j + 2] * al; a += al;
        }
        const i = (y * w + x) * 4;
        if (!a) { d[i + 3] = 0; continue; }
        d[i] = r / a; d[i + 1] = g / a; d[i + 2] = b / a; d[i + 3] = a / n;
      }
    }
  }

  function applyTiltShift(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['tilt-shift'].defaults;
    const amt = clamp(fin(fx.amount, 70) / 100, 0, 1);
    const radius = fin(p.radius, 16) * amt * (opts.scale || 1);
    if (radius < 0.6) return;
    const soft = new Float32Array(d.length);
    for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; soft[i] = d[i] * a; soft[i + 1] = d[i + 1] * a; soft[i + 2] = d[i + 2] * a; soft[i + 3] = a; }
    separableBlurRGBA(soft, w, h, radius, opts.interactive ? 1 : 2);
    const focus = clamp(fin(p.focus, 0.5), 0, 1), half = clamp(fin(p.width, 0.22), 0.04, 0.8) / 2;
    for (let y = 0; y < h; y++) {
      const m = smoothstep(half, half + 0.22, Math.abs(y / (h - 1 || 1) - focus));
      if (m <= 0) continue;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4, a = soft[i + 3];
        if (a < 0.5 && d[i + 3] < 1) continue;
        const inv = a > 0 ? 1 / a : 0;
        d[i] += (soft[i] * inv - d[i]) * m; d[i + 1] += (soft[i + 1] * inv - d[i + 1]) * m; d[i + 2] += (soft[i + 2] * inv - d[i + 2]) * m;
        d[i + 3] += (a - d[i + 3]) * m;
      }
    }
  }

  function applySharpen(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS.sharpen.defaults;
    const k = clamp(fin(fx.amount, 40) / 100, 0, 1) * 1.6;
    if (k < 0.01) return;
    const r = Math.max(1, Math.round(clamp(fin(p.radius, 1), 1, 4) * (opts.scale || 1)));
    const src = new Uint8ClampedArray(d);
    for (let y = 0; y < h; y++) {
      const yu = (y - r < 0 ? 0 : y - r) * w, yd = (y + r >= h ? h - 1 : y + r) * w;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (src[i + 3] < 4) continue;
        const l = (y * w + (x - r < 0 ? 0 : x - r)) * 4, rt = (y * w + (x + r >= w ? w - 1 : x + r)) * 4, u = (yu + x) * 4, dn = (yd + x) * 4;
        for (let c = 0; c < 3; c++) d[i + c] = src[i + c] + k * (src[i + c] - (src[l + c] + src[rt + c] + src[u + c] + src[dn + c]) * 0.25);
      }
    }
  }

  function applyPosterize(d, w, h, fx) {
    const p = fx.params || EFFECT_DEFS.posterize.defaults;
    const amt = clamp(fin(fx.amount, 100) / 100, 0, 1);
    if (amt < 0.01) return;
    const levels = Math.max(2, Math.round(fin(p.levels, 5)));
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) { const q = Math.min(levels - 1, Math.floor((v / 256) * levels)) * (255 / (levels - 1)); lut[v] = v + (q - v) * amt; }
    for (let i = 0; i < d.length; i += 4) { if (d[i + 3] < 4) continue; d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
  }

  function applyDuotone(d, w, h, fx) {
    const p = fx.params || EFFECT_DEFS.duotone.defaults;
    const amt = clamp(fin(fx.amount, 100) / 100, 0, 1);
    if (amt < 0.01) return;
    const lo = parseHexRgb(p.shadows, [27, 20, 100]), hi = parseHexRgb(p.highlights, [255, 107, 129]);
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 4) continue;
      const l = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
      for (let c = 0; c < 3; c++) d[i + c] += (lo[c] + (hi[c] - lo[c]) * l - d[i + c]) * amt;
    }
  }

  function applyNeonEdges(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS['neon-edges'].defaults;
    const amt = clamp(fin(fx.amount, 100) / 100, 0, 1);
    if (amt < 0.01) return;
    const col = parseHexRgb(p.color, [34, 229, 255]);
    const gain = fin(p.gain, 2.2), keep = clamp(fin(p.keep, 0.15), 0, 1);
    const r = Math.max(1, Math.round(opts.scale || 1));
    const lum = new Float32Array(w * h);
    for (let i = 0, j = 0; j < lum.length; i += 4, j++) lum[j] = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) * (d[i + 3] / 255);
    for (let y = 0; y < h; y++) {
      const yu = (y - r < 0 ? 0 : y - r) * w, yd = (y + r >= h ? h - 1 : y + r) * w, ym = y * w;
      for (let x = 0; x < w; x++) {
        const i = (ym + x) * 4;
        if (d[i + 3] < 4) continue;
        const xl = x - r < 0 ? 0 : x - r, xr = x + r >= w ? w - 1 : x + r;
        const gx = lum[yu + xr] + 2 * lum[ym + xr] + lum[yd + xr] - lum[yu + xl] - 2 * lum[ym + xl] - lum[yd + xl];
        const gy = lum[yd + xl] + 2 * lum[yd + x] + lum[yd + xr] - lum[yu + xl] - 2 * lum[yu + x] - lum[yu + xr];
        const e = clamp((Math.hypot(gx, gy) / 255) * gain * 0.5, 0, 1);
        for (let c = 0; c < 3; c++) d[i + c] += (clamp(d[i + c] * keep + col[c] * e, 0, 255) - d[i + c]) * amt;
      }
    }
  }

  function applyMirror(d, w, h, fx) {
    const p = fx.params || EFFECT_DEFS.mirror.defaults;
    if (fin(fx.amount, 100) < 50) return;
    const mode = p.mode || 'left';
    const flipX = mode === 'left' || mode === 'right' || mode === 'quad', flipY = mode === 'top' || mode === 'bottom' || mode === 'quad';
    for (let y = 0; y < h; y++) {
      const sy = flipY && (mode === 'bottom' ? y < h / 2 : y >= h / 2) ? h - 1 - y : y;
      for (let x = 0; x < w; x++) {
        const sx = flipX && (mode === 'right' ? x < w / 2 : x >= w / 2) ? w - 1 - x : x;
        if (sx === x && sy === y) continue;
        const i = (y * w + x) * 4, j = (sy * w + sx) * 4;
        d[i] = d[j]; d[i + 1] = d[j + 1]; d[i + 2] = d[j + 2]; d[i + 3] = d[j + 3];
      }
    }
  }

  function applyStrobe(d, w, h, fx, opts) {
    const p = fx.params || EFFECT_DEFS.strobe.defaults;
    const amt = clamp(fin(fx.amount, 60) / 100, 0, 1);
    if (amt < 0.01) return;
    // aceso na primeira metade de cada ciclo; quadro inteiro, sem estado entre quadros
    const phase = (fin(opts.frameTime, 0) * clamp(fin(p.rate, 6), 1, 15)) % 1;
    if (phase >= 0.5) return;
    const col = parseHexRgb(p.color, [255, 255, 255]);
    const k = amt * (1 - phase * 1.2);
    for (let i = 0; i < d.length; i += 4) { if (d[i + 3] < 4) continue; d[i] += (col[0] - d[i]) * k; d[i + 1] += (col[1] - d[i + 1]) * k; d[i + 2] += (col[2] - d[i + 2]) * k; }
  }

  function applyLetterbox(d, w, h, fx) {
    const p = fx.params || EFFECT_DEFS.letterbox.defaults;
    const amt = clamp(fin(fx.amount, 100) / 100, 0, 1);
    const ratio = fin(p.ratio, 2.39) || 2.39;
    const col = parseHexRgb(p.color, [0, 0, 0]);
    const fill = (xa, ya, xb, yb) => {
      for (let y = Math.max(0, ya); y < Math.min(h, yb); y++) for (let x = Math.max(0, xa); x < Math.min(w, xb); x++) { const i = (y * w + x) * 4; d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2]; d[i + 3] = 255; }
    };
    if (ratio > w / h) {
      const bar = Math.round(((h - w / ratio) / 2) * amt);
      if (bar > 0) { fill(0, 0, w, bar); fill(0, h - bar, w, h); }
    } else {
      const bar = Math.round(((w - h * ratio) / 2) * amt);
      if (bar > 0) { fill(0, 0, bar, h); fill(w - bar, 0, w, h); }
    }
  }

  /* ---------- Main Pipeline Runner ---------- */

  function applyEffectsToImageData(imageData, effects, opts = {}) {
    if (!imageData || !imageData.data || !Array.isArray(effects) || !effects.length) return imageData;
    const active = effects.filter(f => f && f.enabled !== false && OPTICAL_EFFECT_TYPES.includes(f.type) && fin(f.amount, 50) > 0.01);
    if (!active.length) return imageData;
    if (opts.interactive && opts.qualityReport && active.some(f => ['halation', 'bloom', 'motion-blur'].includes(f.type))) opts.qualityReport.reduced = true;

    const d = imageData.data;
    const w = imageData.width;
    const h = imageData.height;

    for (const fx of active) {
      switch (fx.type) {
        case 'lens-distortion': applyLensDistortion(d, w, h, fx); break;
        case 'motion-blur': applyMotionBlur(d, w, h, fx, opts); break;
        case 'chromatic-aberration': applyChromaticAberration(d, w, h, fx, opts); break;
        case 'halation': applyHighlightGlow(d, w, h, fx, opts, true); break;
        case 'bloom': applyHighlightGlow(d, w, h, fx, opts, false); break;
        case 'light-leak': applyLightLeak(d, w, h, fx, opts); break;
        case 'vhs-crt': applyVhsCrt(d, w, h, fx, opts); break;
        case 'vignette-pro': applyVignettePro(d, w, h, fx); break;
        case 'film-grain': applyFilmGrain(d, w, h, fx, opts); break;
        case 'glitch': applyGlitch(d, w, h, fx, opts); break;
        case 'rgb-split': applyRgbSplit(d, w, h, fx, opts); break;
        case 'pixelate': applyPixelate(d, w, h, fx, opts); break;
        case 'shake': applyShake(d, w, h, fx, opts); break;
        case 'zoom-blur': applyZoomBlur(d, w, h, fx, opts); break;
        case 'tilt-shift': applyTiltShift(d, w, h, fx, opts); break;
        case 'sharpen': applySharpen(d, w, h, fx, opts); break;
        case 'posterize': applyPosterize(d, w, h, fx); break;
        case 'duotone': applyDuotone(d, w, h, fx); break;
        case 'neon-edges': applyNeonEdges(d, w, h, fx, opts); break;
        case 'mirror': applyMirror(d, w, h, fx); break;
        case 'strobe': applyStrobe(d, w, h, fx, opts); break;
        case 'letterbox': applyLetterbox(d, w, h, fx); break;
      }
    }
    return imageData;
  }

  return {
    LEGACY_EFFECT_TYPES,
    OPTICAL_EFFECT_TYPES,
    STYLE_EFFECT_TYPES,
    ALL_EFFECT_TYPES,
    EFFECT_DEFS,
    OPTICAL_PRESETS,
    normalizeEffects,
    hasOpticalEffects,
    separableBlurRGBA,
    applyEffectsToImageData
  };
});
