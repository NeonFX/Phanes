/*
 * Creative Studio — Shared Color Grading & 3D LUT Pipeline (Browser + Node UMD).
 *
 * Single deterministic implementation used identically by the Web Editor preview,
 * headless frame-exporter / still renderer, scopes analyzer, and autonomous visual direction.
 *
 * Processing order:
 *   Exposure -> Brightness -> White Balance (Temp / Tint) -> Tonal Ranges (Blacks / Shadows /
 *   Highlights / Whites) -> Contrast -> Lift / Gamma / Gain -> Saturation / Vibrance -> HSL por cor ->
 *   Curvas (R, G, B, depois mestre) -> 3D/1D LUT.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSColorPipeline = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_CUBE_BYTES = 8 * 1024 * 1024;
  const MIN_LUT_3D_SIZE = 2;
  const MAX_LUT_3D_SIZE = 65;
  const MIN_LUT_1D_SIZE = 2;
  const MAX_LUT_1D_SIZE = 4096;
  const MAX_BAKED_CACHE = 32;

  const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
  const fin = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
  const round1 = v => Math.round(v * 10) / 10;
  const round2 = v => Math.round(v * 100) / 100;
  const round3 = v => Math.round(v * 1000) / 1000;
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  function luma709(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  /* ---------- Color space transfers & video range ---------- */

  function srgbToLinear(u) {
    return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
  }
  function linearToSrgb(u) {
    const x = Math.max(0, u);
    return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
  }
  function rec709ToLinear(u) {
    return u < 0.081 ? u / 4.5 : Math.pow((u + 0.099) / 1.099, 1 / 0.45);
  }
  function linearToRec709(u) {
    const x = Math.max(0, u);
    return x < 0.018 ? 4.5 * x : 1.099 * Math.pow(x, 0.45) - 0.099;
  }
  function srgbToRec709(u) {
    return linearToRec709(srgbToLinear(clamp(u, 0, 1)));
  }
  function rec709ToSrgb(u) {
    return linearToSrgb(rec709ToLinear(clamp(u, 0, 1)));
  }
  function fullToVideo(u) {
    return (16 + clamp(u, 0, 1) * 219) / 255;
  }
  function videoToFull(u) {
    return clamp((u * 255 - 16) / 219, 0, 1);
  }

  /* ---------- Fast deterministic hash (works identically in browser & Node) ---------- */

  function hashFloat32(arr, title = '', size = 0, type = '3d') {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const tag = `${type}:${size}:${title}`;
    for (let i = 0; i < tag.length; i++) {
      const c = tag.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    const bits = new Uint32Array(arr.buffer, arr.byteOffset, arr.length);
    for (let i = 0; i < bits.length; i++) {
      const q = bits[i];
      h1 = Math.imul(h1 ^ q, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (q + (i & 255)), 0xc2b2ae35) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  /* ---------- .cube LUT parser, validator & serializer ---------- */

  function makeLutError(message, details) {
    const err = new Error(message);
    err.code = 'INVALID_LUT';
    if (details) err.details = details;
    return err;
  }

  function parseCube(text, opts = {}) {
    if (typeof text !== 'string') throw makeLutError('Conteúdo do arquivo LUT (.cube) deve ser texto.');
    const byteLen = text.length;
    if (byteLen === 0 || byteLen > MAX_CUBE_BYTES) {
      throw makeLutError(`Tamanho inválido de arquivo LUT (.cube): ${byteLen} bytes (máximo ${MAX_CUBE_BYTES} bytes).`);
    }
    if (text.indexOf('\0') !== -1) throw makeLutError('Arquivo LUT (.cube) contém bytes binários inválidos.');

    let title = opts.name || '';
    let size3d = 0;
    let size1d = 0;
    let domainMin = [0, 0, 0];
    let domainMax = [1, 1, 1];
    let seenDomainMin = false;
    let seenDomainMax = false;
    const rawValues = [];

    const lines = text.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      let line = lines[li].trim();
      if (!line || line.startsWith('#')) continue;
      const hashIdx = line.indexOf('#');
      if (hashIdx > 0) line = line.slice(0, hashIdx).trim();
      if (!line) continue;

      if (/^TITLE\b/i.test(line)) {
        const m = /^TITLE\s+"([^"]*)"/i.exec(line) || /^TITLE\s+(.+)$/i.exec(line);
        if (m) title = m[1].trim().slice(0, 120);
        continue;
      }
      if (/^LUT_3D_SIZE\b/i.test(line)) {
        if (size3d || size1d) throw makeLutError(`Declaração duplicada de tamanho na linha ${li + 1}.`);
        const parts = line.split(/\s+/);
        const n = Number(parts[1]);
        if (!Number.isInteger(n) || n < MIN_LUT_3D_SIZE || n > MAX_LUT_3D_SIZE) {
          throw makeLutError(`LUT_3D_SIZE inválido (${parts[1]}). Permitido: ${MIN_LUT_3D_SIZE} a ${MAX_LUT_3D_SIZE}.`);
        }
        size3d = n;
        continue;
      }
      if (/^LUT_1D_SIZE\b/i.test(line)) {
        if (size3d || size1d) throw makeLutError(`Declaração duplicada de tamanho na linha ${li + 1}.`);
        const parts = line.split(/\s+/);
        const n = Number(parts[1]);
        if (!Number.isInteger(n) || n < MIN_LUT_1D_SIZE || n > MAX_LUT_1D_SIZE) {
          throw makeLutError(`LUT_1D_SIZE inválido (${parts[1]}). Permitido: ${MIN_LUT_1D_SIZE} a ${MAX_LUT_1D_SIZE}.`);
        }
        size1d = n;
        continue;
      }
      if (/^DOMAIN_MIN\b/i.test(line)) {
        if (seenDomainMin) throw makeLutError(`DOMAIN_MIN duplicado na linha ${li + 1}.`);
        const parts = line.split(/\s+/).slice(1).map(Number);
        if (parts.length !== 3 || parts.some(v => !Number.isFinite(v))) {
          throw makeLutError(`DOMAIN_MIN inválido na linha ${li + 1}.`);
        }
        domainMin = parts;
        seenDomainMin = true;
        continue;
      }
      if (/^DOMAIN_MAX\b/i.test(line)) {
        if (seenDomainMax) throw makeLutError(`DOMAIN_MAX duplicado na linha ${li + 1}.`);
        const parts = line.split(/\s+/).slice(1).map(Number);
        if (parts.length !== 3 || parts.some(v => !Number.isFinite(v))) {
          throw makeLutError(`DOMAIN_MAX inválido na linha ${li + 1}.`);
        }
        domainMax = parts;
        seenDomainMax = true;
        continue;
      }
      const range = /^(LUT_(1D|3D)_INPUT_RANGE)\s+([^\s]+)\s+([^\s]+)$/i.exec(line);
      if (range) {
        const lo = Number(range[3]), hi = Number(range[4]);
        if ((range[2].toLowerCase() === '3d' ? !size3d : !size1d) || seenDomainMin || seenDomainMax || rawValues.length || !Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
          throw makeLutError(`Faixa LUT inválida ou conflitante na linha ${li + 1}.`);
        }
        domainMin = [lo, lo, lo];
        domainMax = [hi, hi, hi];
        seenDomainMin = seenDomainMax = true;
        continue;
      }

      const tokens = line.split(/\s+/);
      if (tokens.length !== 3) {
        throw makeLutError(`Entrada inválida na linha ${li + 1}: esperado 3 números RGB, encontrado "${line.slice(0, 60)}".`);
      }
      const r = Number(tokens[0]);
      const g = Number(tokens[1]);
      const b = Number(tokens[2]);
      if (![r, g, b].every(v => Number.isFinite(Math.fround(v)))) {
        throw makeLutError(`Valores numéricos inválidos (NaN/Infinity) na linha ${li + 1}.`);
      }
      if (rawValues.length >= (size3d ** 3 || size1d) * 3) {
        throw makeLutError(`Dados excedem o tamanho declarado ou precedem o cabeçalho na linha ${li + 1}.`);
      }
      rawValues.push(r, g, b);
    }

    for (let c = 0; c < 3; c++) {
      if (!(domainMin[c] < domainMax[c])) {
        throw makeLutError(`Domínio inválido: DOMAIN_MIN[${c}] (${domainMin[c]}) deve ser menor que DOMAIN_MAX[${c}] (${domainMax[c]}).`);
      }
    }

    if (!size3d && !size1d) {
      throw makeLutError('Cabeçalho LUT_3D_SIZE ou LUT_1D_SIZE ausente no arquivo .cube.');
    }

    const type = size3d ? '3d' : '1d';
    const size = size3d || size1d;
    const expectedEntries = type === '3d' ? size * size * size : size;
    const actualEntries = rawValues.length / 3;
    if (actualEntries !== expectedEntries) {
      throw makeLutError(`Quantidade de entradas (${actualEntries}) não corresponde ao tamanho declarado ${size} (${expectedEntries} esperadas).`);
    }

    const data = Float32Array.from(rawValues);
    const hash = hashFloat32(data, title, size, type);
    return { type, size, title: title || `LUT ${size}${type === '3d' ? '³' : ''}`, domainMin, domainMax, data, hash };
  }

  function serializeCube(lut) {
    if (!lut || !lut.data || !lut.size) throw makeLutError('Objeto LUT inválido para serialização.');
    const lines = [];
    if (lut.title) lines.push(`TITLE "${String(lut.title).replace(/"/g, "'")}"`);
    if (lut.type === '1d') lines.push(`LUT_1D_SIZE ${lut.size}`);
    else lines.push(`LUT_3D_SIZE ${lut.size}`);
    const dMin = lut.domainMin || [0, 0, 0];
    const dMax = lut.domainMax || [1, 1, 1];
    if (dMin.some(v => v !== 0)) lines.push(`DOMAIN_MIN ${dMin.map(v => v.toFixed(6)).join(' ')}`);
    if (dMax.some(v => v !== 1)) lines.push(`DOMAIN_MAX ${dMax.map(v => v.toFixed(6)).join(' ')}`);
    const d = lut.data;
    for (let i = 0; i < d.length; i += 3) {
      lines.push(`${d[i].toFixed(6)} ${d[i + 1].toFixed(6)} ${d[i + 2].toFixed(6)}`);
    }
    return lines.join('\n') + '\n';
  }

  /* ---------- Tetrahedral (3D) and Linear (1D) LUT sampling ---------- */

  function sampleLut1D(lut, r, g, b, out = [0, 0, 0]) {
    const N = lut.size;
    const d = lut.data;
    const dMin = lut.domainMin;
    const dMax = lut.domainMax;
    const vals = [r, g, b];
    for (let c = 0; c < 3; c++) {
      const u = clamp((vals[c] - dMin[c]) / (dMax[c] - dMin[c]), 0, 1) * (N - 1);
      const i0 = Math.min(N - 2, Math.floor(u));
      const f = u - i0;
      const v0 = d[i0 * 3 + c];
      const v1 = d[(i0 + 1) * 3 + c];
      out[c] = v0 + (v1 - v0) * f;
    }
    return out;
  }

  function sampleLut3D(lut, r, g, b, out = [0, 0, 0]) {
    if (lut.type === '1d') return sampleLut1D(lut, r, g, b, out);
    const N = lut.size;
    const N2 = N * N;
    const d = lut.data;
    const dMin = lut.domainMin;
    const dMax = lut.domainMax;

    const rx = clamp((r - dMin[0]) / (dMax[0] - dMin[0]), 0, 1) * (N - 1);
    const gy = clamp((g - dMin[1]) / (dMax[1] - dMin[1]), 0, 1) * (N - 1);
    const bz = clamp((b - dMin[2]) / (dMax[2] - dMin[2]), 0, 1) * (N - 1);

    const x0 = Math.min(N - 2, Math.floor(rx));
    const y0 = Math.min(N - 2, Math.floor(gy));
    const z0 = Math.min(N - 2, Math.floor(bz));
    const fx = rx - x0;
    const fy = gy - y0;
    const fz = bz - z0;

    const i000 = (x0 + N * y0 + N2 * z0) * 3;
    const sx = 3;
    const sy = N * 3;
    const sz = N2 * 3;

    const i111 = i000 + sx + sy + sz;
    let ia, ib, w0, wa, wb, w1;

    // 6-tetrahedra decomposition (DaVinci Resolve / OpenColorIO standard)
    if (fx >= fy) {
      if (fy >= fz) {
        // fx >= fy >= fz
        ia = i000 + sx;
        ib = i000 + sx + sy;
        w0 = 1 - fx; wa = fx - fy; wb = fy - fz; w1 = fz;
      } else if (fx >= fz) {
        // fx >= fz > fy
        ia = i000 + sx;
        ib = i000 + sx + sz;
        w0 = 1 - fx; wa = fx - fz; wb = fz - fy; w1 = fy;
      } else {
        // fz > fx >= fy
        ia = i000 + sz;
        ib = i000 + sx + sz;
        w0 = 1 - fz; wa = fz - fx; wb = fx - fy; w1 = fy;
      }
    } else {
      if (fz > fy) {
        // fz > fy > fx
        ia = i000 + sz;
        ib = i000 + sy + sz;
        w0 = 1 - fz; wa = fz - fy; wb = fy - fx; w1 = fx;
      } else if (fz > fx) {
        // fy >= fz > fx
        ia = i000 + sy;
        ib = i000 + sy + sz;
        w0 = 1 - fy; wa = fy - fz; wb = fz - fx; w1 = fx;
      } else {
        // fy > fx >= fz
        ia = i000 + sy;
        ib = i000 + sx + sy;
        w0 = 1 - fy; wa = fy - fx; wb = fx - fz; w1 = fz;
      }
    }

    out[0] = d[i000] * w0 + d[ia] * wa + d[ib] * wb + d[i111] * w1;
    out[1] = d[i000 + 1] * w0 + d[ia + 1] * wa + d[ib + 1] * wb + d[i111 + 1] * w1;
    out[2] = d[i000 + 2] * w0 + d[ia + 2] * wa + d[ib + 2] * wb + d[i111 + 2] * w1;
    return out;
  }

  /* ---------- Canonical Color Grading Schema ---------- */

  function defaultWheel() {
    return { r: 0, g: 0, b: 0, y: 0 };
  }

  function normWheel(w, prev) {
    const src = { ...defaultWheel(), ...(prev || {}), ...(w && typeof w === 'object' ? w : {}) };
    return {
      r: round3(clamp(fin(src.r, 0), -1, 1)),
      g: round3(clamp(fin(src.g, 0), -1, 1)),
      b: round3(clamp(fin(src.b, 0), -1, 1)),
      y: round3(clamp(fin(src.y, 0), -1, 1))
    };
  }

  function normLutRef(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (!raw.id) return typeof raw.name === 'string' && /^[\w .()+-]{1,80}\.cube$/i.test(raw.name) && !raw.name.startsWith('.')
      ? { name: raw.name, intensity: clamp(fin(raw.intensity, 1)) } : null;
    const id = String(raw.id).trim().slice(0, 120);
    if (!id) return null;
    return {
      id,
      name: raw.name ? String(raw.name).trim().slice(0, 120) : undefined,
      intensity: round1(clamp(fin(raw.intensity, 100), 0, 100)),
      enabled: raw.enabled !== false,
      inputRange: raw.inputRange === 'video' ? 'video' : 'full',
      colorSpace: raw.colorSpace === 'rec709' ? 'rec709' : 'srgb'
    };
  }

  /* ---------- Curvas (mestre, R, G, B) e HSL por cor ---------- */

  const CURVE_CHANNELS = ['master', 'r', 'g', 'b'];
  const HSL_BANDS = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta'];
  const HSL_CENTERS = [0, 30, 60, 120, 180, 240, 280, 320, 360];
  const MAX_CURVE_POINTS = 16;

  /** Pontos [x, y] de 0 a 1, em ordem de x. Devolve null quando a curva é a reta (não muda nada) ou é inválida. */
  function normCurve(pts) {
    if (!Array.isArray(pts)) return null;
    const list = pts
      .map(p => (Array.isArray(p) ? [fin(p[0], NaN), fin(p[1], NaN)] : p && typeof p === 'object' ? [fin(p.x, NaN), fin(p.y, NaN)] : [NaN, NaN]))
      .filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]))
      .map(p => [round3(clamp(p[0], 0, 1)), round3(clamp(p[1], 0, 1))])
      .sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const p of list) {
      if (out.length && p[0] - out[out.length - 1][0] < 0.004) continue;
      out.push(p);
      if (out.length >= MAX_CURVE_POINTS) break;
    }
    if (out.length < 2) return null;
    if (out[0][0] === 0 && out[out.length - 1][0] === 1 && out.every(p => Math.abs(p[1] - p[0]) < 1.5e-3)) return null;
    return out;
  }

  function normCurves(src, base) {
    if (src === null) return undefined;
    const out = {};
    for (const ch of CURVE_CHANNELS) {
      const c = src && typeof src === 'object' && src[ch] !== undefined ? normCurve(src[ch]) : normCurve(base && base[ch]);
      if (c) out[ch] = c;
    }
    return Object.keys(out).length ? out : undefined;
  }

  function normHsl(src, base) {
    if (src === null) return undefined;
    const out = {};
    for (const band of HSL_BANDS) {
      const a = src && typeof src === 'object' && src[band] !== undefined ? src[band] : undefined;
      const b = (base && base[band]) || {};
      if (a === null) continue;
      const v = {};
      for (const k of ['h', 's', 'l']) v[k] = round1(clamp(fin(a && a[k] !== undefined ? a[k] : b[k], 0), -100, 100));
      if (v.h || v.s || v.l) out[band] = v;
    }
    return Object.keys(out).length ? out : undefined;
  }

  // Tabela de 1024 posições da curva: cúbica monótona (Fritsch–Carlson), que passa pelos pontos sem ondular.
  const curveCache = new Map();
  function curveTable(pts) {
    const key = JSON.stringify(pts);
    let t = curveCache.get(key);
    if (t) return t;
    const n = pts.length;
    const xs = pts.map(p => +p[0]), ys = pts.map(p => +p[1]);
    const d = [], m = new Array(n);
    for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-6, xs[i + 1] - xs[i]));
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(d[i]) < 1e-9) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const k = 3 / Math.sqrt(s); m[i] = k * a * d[i]; m[i + 1] = k * b * d[i]; }
    }
    t = new Float32Array(1024);
    let seg = 0;
    for (let i = 0; i < 1024; i++) {
      const x = i / 1023;
      if (x <= xs[0]) { t[i] = ys[0]; continue; }
      if (x >= xs[n - 1]) { t[i] = ys[n - 1]; continue; }
      while (seg < n - 2 && x > xs[seg + 1]) seg++;
      const h = xs[seg + 1] - xs[seg], u = (x - xs[seg]) / h, u2 = u * u, u3 = u2 * u;
      t[i] = clamp((2 * u3 - 3 * u2 + 1) * ys[seg] + (u3 - 2 * u2 + u) * h * m[seg] + (-2 * u3 + 3 * u2) * ys[seg + 1] + (u3 - u2) * h * m[seg + 1], 0, 1);
    }
    if (curveCache.size >= 96) curveCache.delete(curveCache.keys().next().value);
    curveCache.set(key, t);
    return t;
  }
  function curveAt(pts, v) {
    if (!Array.isArray(pts) || pts.length < 2) return v;
    const t = curveTable(pts), f = clamp(v, 0, 1) * 1023, i = f | 0;
    return i >= 1023 ? t[1023] : t[i] + (t[i + 1] - t[i]) * (f - i);
  }
  /** Valor da curva de um canal em x (0..1): para desenhar a curva no editor com a mesma conta do quadro. */
  function sampleCurve(pts, x) { const c = normCurve(pts); return c ? curveAt(c, x) : clamp(x, 0, 1); }

  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1; else if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  /** HSL por cor: cada faixa de matiz (vermelho, laranja…) muda matiz, saturação e luminância só dos pixels dela. */
  function applyHslBands(r, g, b, hsl, out) {
    out[0] = r; out[1] = g; out[2] = b;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d < 1e-4) return out;
    let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
    let i = 0;
    while (i < 7 && h >= HSL_CENTERS[i + 1]) i++;
    const t = (h - HSL_CENTERS[i]) / (HSL_CENTERS[i + 1] - HSL_CENTERS[i]);
    const A = hsl[HSL_BANDS[i]], B = hsl[HSL_BANDS[(i + 1) % 8]];
    if (!A && !B) return out;
    const mix = k => (A ? fin(A[k]) * (1 - t) : 0) + (B ? fin(B[k]) * t : 0);
    const dh = mix('h'), ds = mix('s'), dl = mix('l');
    if (!dh && !ds && !dl) return out;
    // cinzas e quase-cinzas ficam de fora: sem isso a pele sombreada e o branco ganhariam cor
    const w = smoothstep(0.02, 0.16, d);
    const l = (mx + mn) / 2;
    const s = d / Math.max(1e-5, 1 - Math.abs(2 * l - 1));
    const h2 = (((h + (dh / 100) * 30 * w) % 360) + 360) % 360 / 360;
    const s2 = clamp(s * (1 + (ds / 100) * w), 0, 1);
    const l2 = clamp(l + (dl / 100) * 0.25 * w, 0, 1);
    const q = l2 < 0.5 ? l2 * (1 + s2) : l2 + s2 - l2 * s2, p = 2 * l2 - q;
    out[0] = clamp(hue2rgb(p, q, h2 + 1 / 3), 0, 1); out[1] = clamp(hue2rgb(p, q, h2), 0, 1); out[2] = clamp(hue2rgb(p, q, h2 - 1 / 3), 0, 1);
    return out;
  }

  function defaultColor() {
    return {
      enabled: true,
      lookId: null,
      exposure: 0,
      brightness: 0,
      contrast: 0,
      temperature: 0,
      tint: 0,
      saturation: 0,
      vibrance: 0,
      highlights: 0,
      shadows: 0,
      whites: 0,
      blacks: 0,
      gamma: 1,
      lift: defaultWheel(),
      gammaWheel: defaultWheel(),
      gain: defaultWheel(),
      lut: null
    };
  }

  const COLOR_SLIDERS_100 = [
    'exposure', 'brightness', 'contrast', 'temperature', 'tint',
    'saturation', 'vibrance', 'highlights', 'shadows', 'whites', 'blacks'
  ];

  const LEGACY_COLOR_KEYS = ['brightness', 'contrast', 'saturation', 'temperature', 'exposure'];
  function isLegacyColor(color) {
    return !color || Object.keys(color).every(key => LEGACY_COLOR_KEYS.includes(key) || key === 'enabled' || (key === 'lut' && !color.lut?.id));
  }

  function normalizeColor(input = {}, prev = {}) {
    if (input === null) return defaultColor();
    const base = { ...defaultColor(), ...(prev && typeof prev === 'object' ? prev : {}) };
    const src = input && typeof input === 'object' ? input : {};
    const out = {
      enabled: src.enabled !== undefined ? Boolean(src.enabled) : base.enabled !== false,
      lookId: src.lookId !== undefined ? (src.lookId ? String(src.lookId).slice(0, 64) : null) : (base.lookId || null)
    };
    for (const k of COLOR_SLIDERS_100) {
      out[k] = round1(clamp(fin(src[k] !== undefined ? src[k] : base[k], 0), -100, 100));
    }
    out.gamma = round2(clamp(fin(src.gamma !== undefined ? src.gamma : base.gamma, 1), 0.2, 3.0));
    out.lift = normWheel(src.lift, base.lift);
    out.gammaWheel = normWheel(src.gammaWheel, base.gammaWheel);
    out.gain = normWheel(src.gain, base.gain);
    const lutPatch = typeof src.lut === 'string' ? { id: src.lut } : src.lut;
    const switchesLut = (lutPatch?.id && lutPatch.id !== base.lut?.id) || (lutPatch?.name && !lutPatch.id && Boolean(base.lut?.id));
    const previousLut = switchesLut ? null : base.lut;
    out.lut = src.lut === null ? null : normLutRef(src.lut !== undefined ? { ...previousLut, ...lutPatch } : base.lut);
    // curvas e HSL só existem no objeto quando mudam alguma coisa (cor sem elas continua igual à de antes)
    const curves = normCurves(src.curves, base.curves);
    if (curves) out.curves = curves;
    const hsl = normHsl(src.hsl, base.hsl);
    if (hsl) out.hsl = hsl;
    return out;
  }

  function isWheelZero(w) {
    if (!w) return true;
    return Math.abs(fin(w.r)) < 1e-4 && Math.abs(fin(w.g)) < 1e-4 && Math.abs(fin(w.b)) < 1e-4 && Math.abs(fin(w.y)) < 1e-4;
  }

  function isColorIdentity(color) {
    if (!color || typeof color !== 'object' || color.enabled === false) return true;
    for (const k of COLOR_SLIDERS_100) {
      if (Math.abs(fin(color[k])) > 1e-3) return false;
    }
    if (Math.abs(fin(color.gamma, 1) - 1) > 1e-3) return false;
    if (!isWheelZero(color.lift) || !isWheelZero(color.gammaWheel) || !isWheelZero(color.gain)) return false;
    if (color.curves && CURVE_CHANNELS.some(ch => normCurve(color.curves[ch]))) return false;
    if (color.hsl && HSL_BANDS.some(band => { const v = color.hsl[band]; return v && (fin(v.h) || fin(v.s) || fin(v.l)); })) return false;
    if (color.lut && color.lut.id && color.lut.enabled !== false && fin(color.lut.intensity, 100) > 1e-3) return false;
    return true;
  }

  /* ---------- Exact Per-Pixel Grading Math ---------- */

  function evaluatePixel(rIn, gIn, bIn, rawColor, lut, out = [0, 0, 0]) {
    const c = rawColor && rawColor.enabled === false ? null : rawColor;
    let r = clamp(rIn, 0, 1);
    let g = clamp(gIn, 0, 1);
    let b = clamp(bIn, 0, 1);
    if (!c) {
      out[0] = r; out[1] = g; out[2] = b;
      return out;
    }

    // 1. Exposure in linear light (-100..100 -> +/- 2 stops).
    const exp = fin(c.exposure);
    if (Math.abs(exp) > 1e-3) {
      const k = Math.pow(2, exp / 50);
      const knee = 0.6;
      const shoulder = k > 1 ? (k - 1) / ((1 - knee) * (k - knee)) : 0;
      const expose = v => {
        const x = srgbToLinear(v) * k;
        return linearToSrgb(x <= knee ? x : knee + (x - knee) / (1 + (x - knee) * shoulder));
      };
      r = expose(r); g = expose(g); b = expose(b);
    }

    // 2. Brightness (gentle shadow/midtone offset)
    const br = fin(c.brightness);
    if (Math.abs(br) > 1e-3) {
      const off = (br / 100) * 0.28;
      r = clamp(r + off * (1 - 0.35 * r), 0, 1);
      g = clamp(g + off * (1 - 0.35 * g), 0, 1);
      b = clamp(b + off * (1 - 0.35 * b), 0, 1);
    }

    // 3. White balance (luma-preserving Temperature + Tint)
    const temp = fin(c.temperature) / 100;
    const tint = fin(c.tint) / 100;
    if (Math.abs(temp) > 1e-4 || Math.abs(tint) > 1e-4) {
      const y0 = luma709(r, g, b);
      let r1 = r * (1 + temp * 0.22 + tint * 0.06);
      let g1 = g * (1 - tint * 0.18 + temp * 0.02);
      let b1 = b * (1 - temp * 0.22 + tint * 0.06);
      const y1 = luma709(r1, g1, b1);
      if (y1 > 1e-5) {
        const ratio = y0 / y1;
        r = clamp(r1 * ratio, 0, 1);
        g = clamp(g1 * ratio, 0, 1);
        b = clamp(b1 * ratio, 0, 1);
      }
    }

    // 4. Tonal regions: Blacks / Shadows / Highlights / Whites
    const blacks = fin(c.blacks) / 100;
    const shadows = fin(c.shadows) / 100;
    const highlights = fin(c.highlights) / 100;
    const whites = fin(c.whites) / 100;
    if (Math.abs(blacks) > 1e-4 || Math.abs(shadows) > 1e-4 || Math.abs(highlights) > 1e-4 || Math.abs(whites) > 1e-4) {
      const y = luma709(r, g, b);
      const mBlack = Math.pow(1 - smoothstep(0.0, 0.3, y), 1.3);
      const mShadow = 1 - smoothstep(0.06, 0.58, y);
      const mHigh = smoothstep(0.42, 0.94, y);
      const mWhite = Math.pow(smoothstep(0.68, 1.0, y), 1.3);
      const delta = blacks * 0.14 * mBlack + shadows * 0.22 * mShadow + highlights * 0.22 * mHigh + whites * 0.18 * mWhite;
      if (y > 1e-5) {
        const yTarget = clamp(y + delta, 0, 1);
        const s = yTarget / y;
        // Blend proportional scaling with additive near true black to avoid crushing chroma
        r = clamp(r * s * 0.8 + (r + delta) * 0.2, 0, 1);
        g = clamp(g * s * 0.8 + (g + delta) * 0.2, 0, 1);
        b = clamp(b * s * 0.8 + (b + delta) * 0.2, 0, 1);
      } else if (delta > 0) {
        r = clamp(r + delta, 0, 1);
        g = clamp(g + delta, 0, 1);
        b = clamp(b + delta, 0, 1);
      }
    }

    // 5. Contrast (pivoted smooth S-curve at 0.5)
    const con = fin(c.contrast) / 100;
    if (Math.abs(con) > 1e-4) {
      if (con > 0) {
        const curve = v => v + (v * v * (3 - 2 * v) - v) * con * 0.96;
        r = curve(r); g = curve(g); b = curve(b);
      } else {
        const factor = 1 + con * 0.72;
        r = clamp(0.5 + (r - 0.5) * factor, 0, 1);
        g = clamp(0.5 + (g - 0.5) * factor, 0, 1);
        b = clamp(0.5 + (b - 0.5) * factor, 0, 1);
      }
    }

    // 6. Lift / Gamma / Gain + scalar Gamma
    const scalarGamma = clamp(fin(c.gamma, 1), 0.2, 3.0);
    const l = c.lift || defaultWheel();
    const gmW = c.gammaWheel || defaultWheel();
    const gnW = c.gain || defaultWheel();
    if (Math.abs(scalarGamma - 1) > 1e-3 || !isWheelZero(l) || !isWheelZero(gmW) || !isWheelZero(gnW)) {
      const ch = [r, g, b];
      const keys = ['r', 'g', 'b'];
      for (let i = 0; i < 3; i++) {
        const k = keys[i];
        let v = ch[i];
        const liftVal = (fin(l.y) + fin(l[k])) * 0.25;
        const gainVal = 1 + (fin(gnW.y) + fin(gnW[k])) * 0.65;
        const gammaPow = clamp(scalarGamma * Math.pow(2, (fin(gmW.y) + fin(gmW[k])) * 0.7), 0.15, 4.0);
        if (Math.abs(liftVal) > 1e-5) v = v * (1 - liftVal) + liftVal;
        v = v * gainVal;
        v = clamp(v, 0, 1);
        if (Math.abs(gammaPow - 1) > 1e-4) v = Math.pow(v, 1 / gammaPow);
        ch[i] = clamp(v, 0, 1);
      }
      r = ch[0]; g = ch[1]; b = ch[2];
    }

    // 7. Saturation & Vibrance (Rec.709 luma-preserving)
    const sat = fin(c.saturation) / 100;
    const vib = fin(c.vibrance) / 100;
    if (Math.abs(sat) > 1e-4 || Math.abs(vib) > 1e-4) {
      const y = luma709(r, g, b);
      let mult = Math.max(0, 1 + sat);
      if (Math.abs(vib) > 1e-4) {
        const mx = Math.max(r, g, b);
        const mn = Math.min(r, g, b);
        const curSat = mx > 1e-5 ? (mx - mn) / mx : 0;
        // Skin-tone protection when boosting vibrance
        const warmSkin = r > g && g >= b ? smoothstep(0.05, 0.35, r - b) * 0.35 : 0;
        mult *= Math.max(0, 1 + vib * (1 - curSat) * (1 - warmSkin));
      }
      r = clamp(y + (r - y) * mult, 0, 1);
      g = clamp(y + (g - y) * mult, 0, 1);
      b = clamp(y + (b - y) * mult, 0, 1);
    }

    // 7b. HSL por cor, depois curvas por canal e a curva mestre
    if (c.hsl) {
      applyHslBands(r, g, b, c.hsl, out);
      r = out[0]; g = out[1]; b = out[2];
    }
    if (c.curves) {
      const cv = c.curves;
      if (cv.r) r = curveAt(cv.r, r);
      if (cv.g) g = curveAt(cv.g, g);
      if (cv.b) b = curveAt(cv.b, b);
      if (cv.master) { r = curveAt(cv.master, r); g = curveAt(cv.master, g); b = curveAt(cv.master, b); }
    }

    // 8. 3D / 1D LUT application (with optional Rec.709 / video range handling)
    const lutRef = c.lut;
    const intensity = lutRef && lutRef.enabled !== false ? clamp(fin(lutRef.intensity, 100) / 100, 0, 1) : 0;
    if (lut && intensity > 1e-4) {
      let lr = r, lg = g, lb = b;
      const isRec709 = lutRef.colorSpace === 'rec709';
      const isVideo = lutRef.inputRange === 'video';
      if (isRec709) { lr = srgbToRec709(lr); lg = srgbToRec709(lg); lb = srgbToRec709(lb); }
      if (isVideo) { lr = fullToVideo(lr); lg = fullToVideo(lg); lb = fullToVideo(lb); }
      const sampled = sampleLut3D(lut, lr, lg, lb, [0, 0, 0]);
      let sr = sampled[0], sg = sampled[1], sb = sampled[2];
      if (isVideo) { sr = videoToFull(sr); sg = videoToFull(sg); sb = videoToFull(sb); }
      if (isRec709) { sr = rec709ToSrgb(sr); sg = rec709ToSrgb(sg); sb = rec709ToSrgb(sb); }
      sr = clamp(sr, 0, 1); sg = clamp(sg, 0, 1); sb = clamp(sb, 0, 1);
      r = r + (sr - r) * intensity;
      g = g + (sg - g) * intensity;
      b = b + (sb - b) * intensity;
    }

    out[0] = clamp(r, 0, 1);
    out[1] = clamp(g, 0, 1);
    out[2] = clamp(b, 0, 1);
    return out;
  }

  /* ---------- Baked Composite 3D LUT Cache ---------- */

  const bakedCache = new Map();

  function colorConfigKey(color, lut, gridSize) {
    const c = normalizeColor(color);
    const lHash = lut ? `${lut.hash}:${lut.size}:${lut.domainMin}:${lut.domainMax}` : 'none';
    return `${gridSize}|${lHash}|${JSON.stringify(c)}`;
  }

  function getBakedCompositeLut(color, lut, gridSize = 33) {
    const key = colorConfigKey(color, lut, gridSize);
    const cached = bakedCache.get(key);
    if (cached) {
      // LRU touch
      bakedCache.delete(key);
      bakedCache.set(key, cached);
      return cached;
    }
    const N = gridSize;
    const data = new Float32Array(N * N * N * 3);
    const tmp = [0, 0, 0];
    const inv = 1 / (N - 1);
    let ptr = 0;
    for (let bz = 0; bz < N; bz++) {
      const b = bz * inv;
      for (let gy = 0; gy < N; gy++) {
        const g = gy * inv;
        for (let rx = 0; rx < N; rx++) {
          const r = rx * inv;
          evaluatePixel(r, g, b, color, lut, tmp);
          data[ptr++] = tmp[0] * 255;
          data[ptr++] = tmp[1] * 255;
          data[ptr++] = tmp[2] * 255;
        }
      }
    }
    const entry = { size: N, data };
    if (bakedCache.size >= MAX_BAKED_CACHE) {
      const oldest = bakedCache.keys().next().value;
      if (oldest !== undefined) bakedCache.delete(oldest);
    }
    bakedCache.set(key, entry);
    return entry;
  }

  function applyColorToImageData(imageData, color, opts = {}) {
    if (!imageData || !imageData.data || isColorIdentity(color)) return imageData;
    const lut = opts.lut || (color.lut?.id ? getBuiltInLut(color.lut.id) : null);
    // If LUT is referenced by ID, not built-in, and not yet loaded async in browser, still apply slider grades cleanly
    const gridSize = opts.interactive ? 17 : 33;
    const baked = getBakedCompositeLut(color, lut, gridSize);
    const N = baked.size;
    const N2 = N * N;
    const lutData = baked.data;
    const sx = 3;
    const sy = N * 3;
    const sz = N2 * 3;
    const scale = (N - 1) / 255;

    const d = imageData.data;
    const w = imageData.width;
    const h = imageData.height;
    const hasSplit = Number.isFinite(opts.splitX);
    const splitCol = hasSplit ? Math.round(clamp(opts.splitX, 0, 1) * w) : -1;

    for (let y = 0; y < h; y++) {
      const rowOffset = y * w * 4;
      const xStart = hasSplit ? splitCol : 0;
      for (let x = xStart; x < w; x++) {
        const i = rowOffset + x * 4;
        if (d[i + 3] === 0) continue; // preserve fully transparent pixels cleanly
        const rx = d[i] * scale;
        const gy = d[i + 1] * scale;
        const bz = d[i + 2] * scale;

        const x0 = rx >= N - 1 ? N - 2 : rx | 0;
        const y0 = gy >= N - 1 ? N - 2 : gy | 0;
        const z0 = bz >= N - 1 ? N - 2 : bz | 0;
        const fx = rx - x0;
        const fy = gy - y0;
        const fz = bz - z0;

        const i000 = (x0 + N * y0 + N2 * z0) * 3;
        const i111 = i000 + sx + sy + sz;
        let ia, ib, w0, wa, wb, w1;

        if (fx >= fy) {
          if (fy >= fz) { ia = i000 + sx; ib = i000 + sx + sy; w0 = 1 - fx; wa = fx - fy; wb = fy - fz; w1 = fz; }
          else if (fx >= fz) { ia = i000 + sx; ib = i000 + sx + sz; w0 = 1 - fx; wa = fx - fz; wb = fz - fy; w1 = fy; }
          else { ia = i000 + sz; ib = i000 + sx + sz; w0 = 1 - fz; wa = fz - fx; wb = fx - fy; w1 = fy; }
        } else {
          if (fz > fy) { ia = i000 + sz; ib = i000 + sy + sz; w0 = 1 - fz; wa = fz - fy; wb = fy - fx; w1 = fx; }
          else if (fz > fx) { ia = i000 + sy; ib = i000 + sy + sz; w0 = 1 - fy; wa = fy - fz; wb = fz - fx; w1 = fx; }
          else { ia = i000 + sy; ib = i000 + sx + sy; w0 = 1 - fy; wa = fy - fx; wb = fx - fz; w1 = fz; }
        }

        d[i] = Math.round(lutData[i000] * w0 + lutData[ia] * wa + lutData[ib] * wb + lutData[i111] * w1);
        d[i + 1] = Math.round(lutData[i000 + 1] * w0 + lutData[ia + 1] * wa + lutData[ib + 1] * wb + lutData[i111 + 1] * w1);
        d[i + 2] = Math.round(lutData[i000 + 2] * w0 + lutData[ia + 2] * wa + lutData[ib + 2] * wb + lutData[i111 + 2] * w1);
      }
    }
    return imageData;
  }

  /* ---------- Curated Deterministic Cinematic Looks (Editable Starting Points) ---------- */

  function buildProceduralLut(title, size, fn) {
    const data = new Float32Array(size * size * size * 3);
    const inv = 1 / (size - 1);
    let ptr = 0;
    for (let bz = 0; bz < size; bz++) {
      const b = bz * inv;
      for (let gy = 0; gy < size; gy++) {
        const g = gy * inv;
        for (let rx = 0; rx < size; rx++) {
          const r = rx * inv;
          const [or, og, ob] = fn(r, g, b);
          data[ptr++] = clamp(or, 0, 1);
          data[ptr++] = clamp(og, 0, 1);
          data[ptr++] = clamp(ob, 0, 1);
        }
      }
    }
    const hash = hashFloat32(data, title, size, '3d');
    return { type: '3d', size, title, domainMin: [0, 0, 0], domainMax: [1, 1, 1], data, hash };
  }

  const BUILTIN_LUT_BUILDERS = {
    'builtin:film-warm': () => buildProceduralLut('Creative Studio Film Warm', 17, (r, g, b) => {
      const y = luma709(r, g, b);
      const hi = smoothstep(0.35, 0.95, y);
      const sh = 1 - smoothstep(0.05, 0.45, y);
      // Warm golden highlights + subtle cool-teal deep shadows + gentle S-curve
      const nr = r + hi * 0.045 - sh * 0.015;
      const ng = g + hi * 0.018 + sh * 0.008;
      const nb = b - hi * 0.04 + sh * 0.028;
      return [nr * 0.98 + 0.015, ng * 0.98 + 0.012, nb * 0.97 + 0.014];
    }),
    'builtin:vintage-soft': () => buildProceduralLut('Creative Studio Vintage Soft', 17, (r, g, b) => {
      const y = luma709(r, g, b);
      const sh = 1 - smoothstep(0.0, 0.5, y);
      const hi = smoothstep(0.55, 1.0, y);
      // Lifted matte blacks, compressed cream highlights, slight warm cast
      return [
        0.045 + r * 0.91 + hi * 0.015 + sh * 0.012,
        0.042 + g * 0.905 + sh * 0.01,
        0.036 + b * 0.86 - hi * 0.025 + sh * 0.018
      ];
    }),
    'builtin:nocturne': () => buildProceduralLut('Creative Studio Nocturne', 17, (r, g, b) => {
      const y = luma709(r, g, b);
      const sh = 1 - smoothstep(0.05, 0.52, y);
      const hi = smoothstep(0.55, 0.98, y);
      // Deep cool steel shadows, restrained amber/ivory highlights
      return [
        r * 0.94 - sh * 0.032 + hi * 0.03,
        g * 0.95 - sh * 0.008 + hi * 0.015,
        b * 0.99 + sh * 0.035 - hi * 0.025
      ];
    }),
    'builtin:neutral-cinema': () => buildProceduralLut('Creative Studio Neutral Cinema', 17, (r, g, b) => {
      const curve = v => {
        const s = v * v * (3 - 2 * v);
        return clamp(0.01 + (v * 0.72 + s * 0.28) * 0.97, 0, 1);
      };
      return [curve(r), curve(g), curve(b)];
    }),
    'builtin:analog-film': () => buildProceduralLut('Creative Studio Analog Film', 17, (r, g, b) => {
      const y = luma709(r, g, b);
      const sh = 1 - smoothstep(0.02, 0.42, y);
      const hi = smoothstep(0.48, 0.96, y);
      const roll = v => 0.022 + v * 0.955 - Math.pow(Math.max(0, v - 0.82), 2) * 0.25;
      return [
        roll(r) + hi * 0.032 - sh * 0.018,
        roll(g) + hi * 0.008 + sh * 0.01,
        roll(b) - hi * 0.032 + sh * 0.03
      ];
    })
  };

  const builtinLutCache = new Map();
  function getBuiltInLut(id) {
    if (!id || !BUILTIN_LUT_BUILDERS[id]) return null;
    if (!builtinLutCache.has(id)) builtinLutCache.set(id, BUILTIN_LUT_BUILDERS[id]());
    return builtinLutCache.get(id);
  }

  const BUILT_IN_LOOKS = [
    {
      id: 'documentary-clean',
      name: 'Documentary Clean',
      category: 'Natural',
      description: 'Leitura fiel e natural com leve definição de contraste e proteção de altas luzes.',
      color: { contrast: 10, highlights: -12, shadows: 8, vibrance: 8, saturation: 0, gamma: 1.02 }
    },
    {
      id: 'film-warm',
      name: 'Film Warm',
      category: 'Cinematográfico',
      description: 'Realces dourados quentes e sombras suaves com toque de filme moderno.',
      color: { contrast: 12, temperature: 10, highlights: -14, shadows: 6, vibrance: 10, lut: { id: 'builtin:film-warm', name: 'Film Warm LUT', intensity: 75, enabled: true, inputRange: 'full', colorSpace: 'srgb' } }
    },
    {
      id: 'vintage-soft',
      name: 'Vintage Soft',
      category: 'Analógico',
      description: 'Pretos suavemente elevados, contraste contido e paleta nostálgica editável.',
      color: { contrast: -12, blacks: 16, highlights: -18, saturation: -14, temperature: 12, lut: { id: 'builtin:vintage-soft', name: 'Vintage Soft LUT', intensity: 80, enabled: true, inputRange: 'full', colorSpace: 'srgb' } }
    },
    {
      id: 'nocturne',
      name: 'Nocturne',
      category: 'Cinematográfico',
      description: 'Sombras frias profundas com altas luzes controladas para cenas noturnas ou clima de tensão.',
      color: { exposure: -8, contrast: 18, temperature: -12, shadows: -10, highlights: -16, vibrance: 6, lut: { id: 'builtin:nocturne', name: 'Nocturne LUT', intensity: 85, enabled: true, inputRange: 'full', colorSpace: 'srgb' } }
    },
    {
      id: 'neutral-cinema',
      name: 'Neutral Cinema',
      category: 'Cinematográfico',
      description: 'Curva fílmica neutra com rolloff orgânico sem viés dominante de cor.',
      color: { contrast: 14, highlights: -18, shadows: 10, saturation: -4, vibrance: 8, lut: { id: 'builtin:neutral-cinema', name: 'Neutral Cinema LUT', intensity: 70, enabled: true, inputRange: 'full', colorSpace: 'srgb' } }
    },
    {
      id: 'black-and-white',
      name: 'Black & White',
      category: 'Monocromático',
      description: 'Preto e branco contrastado com separação limpa entre meios-tons e pretos profundos.',
      color: { saturation: -100, contrast: 24, blacks: -10, whites: 10, highlights: -10, gamma: 0.98 }
    },
    {
      id: 'high-contrast',
      name: 'High Contrast',
      category: 'Impacto',
      description: 'Pretos firmes, brancos claros e contraste incisivo mantendo tons de pele controlados.',
      color: { contrast: 28, blacks: -14, whites: 12, highlights: -8, vibrance: 10, saturation: -4 }
    },
    {
      id: 'muted-editorial',
      name: 'Muted Editorial',
      category: 'Editorial',
      description: 'Saturação contida e meios-tons equilibrados para foco narrativo e leitura limpa.',
      color: { contrast: 8, saturation: -24, vibrance: 6, highlights: -10, shadows: 8, gamma: 1.03 }
    },
    {
      id: 'analog-film',
      name: 'Analog Film',
      category: 'Analógico',
      description: 'Curva inspirada em película 35mm com compressão suave de realces e sombras frias sutis.',
      color: { contrast: 14, blacks: 8, highlights: -16, vibrance: 8, saturation: -6, lut: { id: 'builtin:analog-film', name: 'Analog Film LUT', intensity: 85, enabled: true, inputRange: 'full', colorSpace: 'srgb' } }
    },
    {
      id: 'commercial-clean',
      name: 'Commercial Clean',
      category: 'Comercial',
      description: 'Imagem nítida, exposição luminosa, brancos limpos e cores vivas sem exagero.',
      color: { exposure: 8, contrast: 14, whites: 10, shadows: 12, highlights: -8, vibrance: 16, saturation: 4 }
    }
  ];

  function listBuiltInLooks() {
    return BUILT_IN_LOOKS.map(l => ({
      id: l.id,
      name: l.name,
      category: l.category,
      description: l.description,
      color: normalizeColor({ ...l.color, lookId: l.id })
    }));
  }

  function getBuiltInLook(id) {
    const found = BUILT_IN_LOOKS.find(l => l.id === id);
    return found ? { ...found, color: normalizeColor({ ...found.color, lookId: found.id }) } : null;
  }

  function listBuiltInLuts() {
    return Object.keys(BUILTIN_LUT_BUILDERS).map(id => {
      const lut = getBuiltInLut(id);
      return { id, name: lut.title, type: lut.type, size: lut.size, builtin: true, hash: lut.hash };
    });
  }

  /* ---------- Video Scopes Analyzer (Histogram, Luma Waveform, Vectorscope) ---------- */

  function computeScopes(imageData, opts = {}) {
    if (!imageData || !imageData.data || !imageData.width || !imageData.height) return null;
    const w = imageData.width;
    const h = imageData.height;
    const d = imageData.data;

    const targetW = Math.min(w, opts.maxWidth || 256);
    const targetH = Math.min(h, opts.maxHeight || 144);
    const stepX = Math.max(1, Math.floor(w / targetW));
    const stepY = Math.max(1, Math.floor(h / targetH));

    const rBins = new Uint32Array(256);
    const gBins = new Uint32Array(256);
    const bBins = new Uint32Array(256);
    const yBins = new Uint32Array(256);

    const wfCols = opts.waveformCols || 96;
    const wfRows = opts.waveformRows || 64;
    const waveform = new Uint32Array(wfCols * wfRows);

    const vecSize = opts.vectorscopeSize || 96;
    const vectorscope = new Uint32Array(vecSize * vecSize);

    let count = 0;
    let sumY = 0;
    let sumSat = 0;
    let clippedHigh = 0;
    let crushedLow = 0;
    let sumRB = 0;
    let sumGM = 0;

    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        const i = (y * w + x) * 4;
        if (d[i + 3] < 16) continue;
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const yf = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const yi = Math.min(255, Math.max(0, Math.round(yf)));

        rBins[r]++;
        gBins[g]++;
        bBins[b]++;
        yBins[yi]++;

        count++;
        sumY += yf / 255;
        sumRB += (r - b) / 255;
        sumGM += ((r + b) * 0.5 - g) / 255;

        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        sumSat += mx > 0 ? (mx - mn) / mx : 0;

        if (r >= 252 || g >= 252 || b >= 252 || yi >= 250) clippedHigh++;
        if (yi <= 6) crushedLow++;

        const wx = Math.min(wfCols - 1, Math.floor((x / w) * wfCols));
        const wy = Math.min(wfRows - 1, Math.max(0, wfRows - 1 - Math.floor((yi / 255) * (wfRows - 1))));
        waveform[wy * wfCols + wx]++;

        // Rec.709 Pb/Pr mapped to [0..vecSize-1]
        const rn = r / 255, gn = g / 255, bn = b / 255;
        const yn = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
        const pb = (bn - yn) / 1.8556; // [-0.5 .. 0.5]
        const pr = (rn - yn) / 1.5748; // [-0.5 .. 0.5]
        const vx = Math.min(vecSize - 1, Math.max(0, Math.round((pb + 0.5) * (vecSize - 1))));
        const vy = Math.min(vecSize - 1, Math.max(0, Math.round((0.5 - pr) * (vecSize - 1))));
        vectorscope[vy * vecSize + vx]++;
      }
    }

    let histMax = 1;
    for (let i = 0; i < 256; i++) {
      if (rBins[i] > histMax) histMax = rBins[i];
      if (gBins[i] > histMax) histMax = gBins[i];
      if (bBins[i] > histMax) histMax = bBins[i];
      if (yBins[i] > histMax) histMax = yBins[i];
    }

    let wfMax = 1;
    for (let i = 0; i < waveform.length; i++) if (waveform[i] > wfMax) wfMax = waveform[i];
    let vecMax = 1;
    for (let i = 0; i < vectorscope.length; i++) if (vectorscope[i] > vecMax) vecMax = vectorscope[i];

    // Percentiles p03 / p97 from luma histogram
    let p03 = 0, p97 = 1, acc = 0;
    if (count > 0) {
      let found03 = false;
      for (let i = 0; i < 256; i++) {
        acc += yBins[i];
        if (!found03 && acc >= count * 0.03) { p03 = i / 255; found03 = true; }
        if (acc >= count * 0.97) { p97 = i / 255; break; }
      }
    }

    const safeCount = Math.max(1, count);
    return {
      sampleCount: count,
      stats: {
        meanLuma: round3(sumY / safeCount),
        contrastSpan: round3(p97 - p03),
        p03: round3(p03),
        p97: round3(p97),
        meanSaturation: round3(sumSat / safeCount),
        tempBiasRB: round3(sumRB / safeCount),
        tintBiasGM: round3(sumGM / safeCount),
        clippedHighPct: round2((clippedHigh / safeCount) * 100),
        crushedLowPct: round2((crushedLow / safeCount) * 100)
      },
      histogram: { r: rBins, g: gBins, b: bBins, luma: yBins, max: histMax },
      waveform: { cols: wfCols, rows: wfRows, data: waveform, max: wfMax },
      vectorscope: { size: vecSize, data: vectorscope, max: vecMax }
    };
  }

  return {
    isLegacyColor, LEGACY_COLOR_KEYS,
    MAX_CUBE_BYTES,
    MIN_LUT_3D_SIZE,
    MAX_LUT_3D_SIZE,
    MIN_LUT_1D_SIZE,
    MAX_LUT_1D_SIZE,
    COLOR_SLIDERS_100,
    CURVE_CHANNELS, HSL_BANDS, HSL_CENTERS, normCurve, sampleCurve,
    BUILT_IN_LOOKS,
    parseCube,
    serializeCube,
    sampleLut1D,
    sampleLut3D,
    srgbToRec709,
    rec709ToSrgb,
    fullToVideo,
    videoToFull,
    defaultWheel,
    defaultColor,
    normalizeColor,
    isColorIdentity,
    evaluatePixel,
    colorConfigKey,
    getBakedCompositeLut,
    applyColorToImageData,
    listBuiltInLooks,
    getBuiltInLook,
    listBuiltInLuts,
    getBuiltInLut,
    computeScopes
  };
});
