/*
 * Phanes — LUT de cor 3D compartilhada (navegador + Node).
 *
 * Lê e grava .cube (3D e 1D, domínio qualquer), aplica com interpolação trilinear (a mesma do lut3d interp=trilinear
 * do FFmpeg na exportação e da textura 3D do WebGL no preview) e monta a LUT de "igualar cor": a tonalidade e a cor
 * de um plano levadas às de uma referência (luminância por percentis, crominância por média e desvio no Lab).
 *
 * Formato interno: { size: N, data: Float32Array(N³·3) com r variando mais rápido, title } no domínio 0..1.
 * A intensidade é assada na tabela (identidade + (LUT − identidade)·k): como a interpolação é linear nos valores,
 * isso é exatamente a mistura do quadro original com o quadro com a LUT.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSColorLUT = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_SIZE = 65;
  const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  /* ---------- .cube ---------- */

  function parseCube(text) {
    const src = String(text || '');
    if (src.length > 12 * 1024 * 1024) throw new Error('Arquivo .cube grande demais');
    let size3 = 0, size1 = 0, title = '';
    let dmin = [0, 0, 0], dmax = [1, 1, 1];
    const vals = [];
    for (const raw of src.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line[0] === '#') continue;
      const up = line.toUpperCase();
      if (up.startsWith('TITLE')) { title = line.slice(5).trim().replace(/^"|"$/g, '').slice(0, 120); continue; }
      if (up.startsWith('LUT_3D_SIZE')) { size3 = parseInt(line.split(/\s+/)[1], 10); continue; }
      if (up.startsWith('LUT_1D_SIZE')) { size1 = parseInt(line.split(/\s+/)[1], 10); continue; }
      if (up.startsWith('DOMAIN_MIN')) { dmin = line.split(/\s+/).slice(1, 4).map(Number); continue; }
      if (up.startsWith('DOMAIN_MAX')) { dmax = line.split(/\s+/).slice(1, 4).map(Number); continue; }
      if (up.startsWith('LUT_3D_INPUT_RANGE') || up.startsWith('LUT_1D_INPUT_RANGE')) { const r = line.split(/\s+/).slice(1, 3).map(Number); dmin = [r[0], r[0], r[0]]; dmax = [r[1], r[1], r[1]]; continue; }
      if (/^[A-Z_]+(\s|$)/.test(up)) continue; // outras palavras-chave (LUT_IN_VIDEO_RANGE etc.)
      const p = line.split(/\s+/);
      if (p.length < 3) throw new Error(`Linha inválida no .cube: "${line.slice(0, 40)}"`);
      const r = Number(p[0]), g = Number(p[1]), b = Number(p[2]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) throw new Error(`Valor inválido no .cube: "${line.slice(0, 40)}"`);
      vals.push(r, g, b);
    }
    if (![...dmin, ...dmax].every(Number.isFinite) || dmax.some((v, i) => v <= dmin[i])) throw new Error('DOMAIN_MIN/DOMAIN_MAX inválidos');
    if (size3) {
      if (!(size3 >= 2 && size3 <= MAX_SIZE)) throw new Error(`LUT_3D_SIZE fora da faixa (2–${MAX_SIZE}): ${size3}`);
      if (vals.length !== size3 ** 3 * 3) throw new Error(`O .cube declara ${size3}³ pontos e traz ${vals.length / 3}`);
      const lut = { size: size3, data: Float32Array.from(vals), title };
      return isUnitDomain(dmin, dmax) ? lut : resample(lut, dmin, dmax, Math.min(MAX_SIZE, size3));
    }
    if (size1) {
      if (!(size1 >= 2 && size1 <= 65536)) throw new Error(`LUT_1D_SIZE fora da faixa: ${size1}`);
      if (vals.length !== size1 * 3) throw new Error(`O .cube declara ${size1} pontos 1D e traz ${vals.length / 3}`);
      return from1D(vals, size1, dmin, dmax, title);
    }
    throw new Error('Arquivo .cube sem LUT_3D_SIZE nem LUT_1D_SIZE');
  }
  const isUnitDomain = (a, b) => a.every(v => Math.abs(v) < 1e-9) && b.every(v => Math.abs(v - 1) < 1e-9);

  /** Tabela no domínio 0..1 a partir de uma LUT 3D de domínio próprio (entradas fora do domínio ficam na borda). */
  function resample(lut, dmin, dmax, n) {
    const out = new Float32Array(n ** 3 * 3), tmp = [0, 0, 0];
    const norm = (v, i) => clamp01((v - dmin[i]) / (dmax[i] - dmin[i]));
    let o = 0;
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
      sample(lut, norm(r / (n - 1), 0), norm(g / (n - 1), 1), norm(b / (n - 1), 2), tmp);
      out[o++] = tmp[0]; out[o++] = tmp[1]; out[o++] = tmp[2];
    }
    return { size: n, data: out, title: lut.title };
  }

  function from1D(vals, n1, dmin, dmax, title) {
    const curve = (v, ch) => {
      const x = clamp01((v - dmin[ch]) / (dmax[ch] - dmin[ch])) * (n1 - 1), i = Math.min(n1 - 2, Math.floor(x)), f = x - i;
      return vals[i * 3 + ch] * (1 - f) + vals[(i + 1) * 3 + ch] * f;
    };
    const n = 33, out = new Float32Array(n ** 3 * 3);
    let o = 0;
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
      out[o++] = curve(r / (n - 1), 0); out[o++] = curve(g / (n - 1), 1); out[o++] = curve(b / (n - 1), 2);
    }
    return { size: n, data: out, title };
  }

  function serializeCube(lut, title) {
    const n = lut.size, d = lut.data, lines = [];
    lines.push(`TITLE "${String(title ?? lut.title ?? 'Phanes').replace(/"/g, "'").slice(0, 120)}"`, `LUT_3D_SIZE ${n}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0');
    for (let i = 0; i < d.length; i += 3) lines.push(`${d[i].toFixed(6)} ${d[i + 1].toFixed(6)} ${d[i + 2].toFixed(6)}`);
    return lines.join('\n') + '\n';
  }

  function identity(n = 33) {
    const out = new Float32Array(n ** 3 * 3);
    let o = 0;
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) { out[o++] = r / (n - 1); out[o++] = g / (n - 1); out[o++] = b / (n - 1); }
    return { size: n, data: out, title: 'identity' };
  }

  /** Intensidade assada: k = 1 é a LUT, 0 é o quadro original. */
  function bake(lut, intensity = 1) {
    const k = clamp(Number(intensity), 0, 1);
    if (Math.abs(k - 1) < 1e-6) return lut;
    const id = identity(lut.size).data, d = lut.data, out = new Float32Array(d.length);
    for (let i = 0; i < d.length; i++) out[i] = id[i] + (d[i] - id[i]) * k;
    return { size: lut.size, data: out, title: lut.title };
  }

  /* ---------- aplicar ---------- */

  function sample(lut, r, g, b, out) {
    const n = lut.size, d = lut.data, m = n - 1;
    const x = clamp01(r) * m, y = clamp01(g) * m, z = clamp01(b) * m;
    const x0 = Math.min(m - 1, Math.floor(x)), y0 = Math.min(m - 1, Math.floor(y)), z0 = Math.min(m - 1, Math.floor(z));
    const fx = x - x0, fy = y - y0, fz = z - z0;
    const i000 = ((z0 * n + y0) * n + x0) * 3, sx = 3, sy = n * 3, sz = n * n * 3;
    for (let c = 0; c < 3; c++) {
      const a = d[i000 + c], bx = d[i000 + sx + c], cy = d[i000 + sy + c], dxy = d[i000 + sx + sy + c];
      const e = d[i000 + sz + c], fxz = d[i000 + sx + sz + c], gyz = d[i000 + sy + sz + c], hxyz = d[i000 + sx + sy + sz + c];
      const c00 = a + (bx - a) * fx, c10 = cy + (dxy - cy) * fx, c01 = e + (fxz - e) * fx, c11 = gyz + (hxyz - gyz) * fx;
      const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
      out[c] = c0 + (c1 - c0) * fz;
    }
    return out;
  }

  /** Aplica em pixels RGBA 8 bits (in place; alfa intacto). */
  function applyToRGBA(data, lut) {
    const tmp = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
      sample(lut, data[i] / 255, data[i + 1] / 255, data[i + 2] / 255, tmp);
      data[i] = Math.round(clamp01(tmp[0]) * 255); data[i + 1] = Math.round(clamp01(tmp[1]) * 255); data[i + 2] = Math.round(clamp01(tmp[2]) * 255);
    }
    return data;
  }

  /* ---------- Lab (sRGB D65) ---------- */

  const toLin = v => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const toGam = v => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  const XN = 0.95047, ZN = 1.08883;
  const fLab = t => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fInv = t => (t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27));
  function rgbToLab(r, g, b, out = [0, 0, 0]) {
    const R = toLin(r), G = toLin(g), B = toLin(b);
    const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / XN;
    const Y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B;
    const Z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / ZN;
    const fx = fLab(X), fy = fLab(Y), fz = fLab(Z);
    out[0] = 116 * fy - 16; out[1] = 500 * (fx - fy); out[2] = 200 * (fy - fz);
    return out;
  }
  /** Lab → RGB linear sem cortar (para saber se a cor cabe no sRGB). */
  function labToLinear(L, a, b, out) {
    const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    const X = fInv(fx) * XN, Y = fInv(fy), Z = fInv(fz) * ZN;
    out[0] = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
    out[1] = -0.969266 * X + 1.8760108 * Y + 0.041556 * Z;
    out[2] = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
    return out;
  }
  function labToRgb(L, a, b, out = [0, 0, 0]) {
    labToLinear(L, a, b, out);
    out[0] = clamp01(toGam(Math.max(0, out[0]))); out[1] = clamp01(toGam(Math.max(0, out[1]))); out[2] = clamp01(toGam(Math.max(0, out[2])));
    return out;
  }
  /**
   * Lab → RGB com mapeamento de gama: fora do sRGB, reduz a croma mantendo luminância e matiz (em vez de cortar
   * canal por canal, que muda a cor — o amarelo claro viraria verde-limão).
   */
  const lin = [0, 0, 0];
  const fits = v => v[0] >= -1e-4 && v[1] >= -1e-4 && v[2] >= -1e-4 && v[0] <= 1.0001 && v[1] <= 1.0001 && v[2] <= 1.0001;
  function labToRgbMapped(L, a, b, out = [0, 0, 0]) {
    if (fits(labToLinear(L, a, b, lin))) return labToRgb(L, a, b, out);
    let lo = 0, hi = 1;
    for (let i = 0; i < 12; i++) { const m = (lo + hi) / 2; if (fits(labToLinear(L, a * m, b * m, lin))) lo = m; else hi = m; }
    return labToRgb(L, a * lo, b * lo, out);
  }

  /* ---------- estatística e igualar cor ---------- */

  const PCT = [0.5, 2, 10, 25, 50, 75, 90, 98, 99.5];

  /**
   * Estatística de cor de pixels RGB (stride 3 ou 4): percentis de luminância L*, média e desvio de a* e b*,
   * saturação média (croma) e o desvio de cor nos tons neutros (lança de luz: a* e b* dos pixels de baixa croma).
   */
  function stats(pixels, stride = 3) {
    const n = Math.floor(pixels.length / stride);
    const step = Math.max(1, Math.floor(n / 60000));
    const Ls = [], lab = [0, 0, 0];
    let sa = 0, sb = 0, saa = 0, sbb = 0, chroma = 0, k = 0, na = 0, nb = 0, nn = 0;
    for (let i = 0; i < n; i += step) {
      const o = i * stride;
      rgbToLab(pixels[o] / 255, pixels[o + 1] / 255, pixels[o + 2] / 255, lab);
      Ls.push(lab[0]); sa += lab[1]; sb += lab[2]; saa += lab[1] ** 2; sbb += lab[2] ** 2; k++;
      const c = Math.hypot(lab[1], lab[2]); chroma += c;
      if (c < 12 && lab[0] > 15 && lab[0] < 95) { na += lab[1]; nb += lab[2]; nn++; }
    }
    if (!k) throw new Error('Quadro vazio');
    Ls.sort((x, y) => x - y);
    const pct = PCT.map(p => Ls[Math.min(Ls.length - 1, Math.max(0, Math.round((p / 100) * (Ls.length - 1))))]);
    const ma = sa / k, mb = sb / k;
    const r1 = v => Math.round(v * 10) / 10;
    return {
      samples: k,
      L: pct.map(r1), Lmean: r1(Ls.reduce((s, v) => s + v, 0) / k),
      a: { mean: r1(ma), std: r1(Math.sqrt(Math.max(0, saa / k - ma * ma))) },
      b: { mean: r1(mb), std: r1(Math.sqrt(Math.max(0, sbb / k - mb * mb))) },
      chroma: r1(chroma / k),
      neutralCast: nn > k * 0.02 ? { a: r1(na / nn), b: r1(nb / nn), share: Math.round((nn / k) * 100) / 100 } : null
    };
  }

  /** Junta estatísticas de vários quadros (média dos campos). */
  function mergeStats(list) {
    const ok = list.filter(Boolean);
    if (!ok.length) throw new Error('Sem quadros medidos');
    const avg = f => ok.reduce((s, x) => s + f(x), 0) / ok.length;
    const r1 = v => Math.round(v * 10) / 10;
    const casts = ok.filter(x => x.neutralCast);
    return {
      samples: ok.reduce((s, x) => s + x.samples, 0), frames: ok.length,
      L: PCT.map((_, i) => r1(avg(x => x.L[i]))), Lmean: r1(avg(x => x.Lmean)),
      a: { mean: r1(avg(x => x.a.mean)), std: r1(avg(x => x.a.std)) },
      b: { mean: r1(avg(x => x.b.mean)), std: r1(avg(x => x.b.std)) },
      chroma: r1(avg(x => x.chroma)),
      neutralCast: casts.length ? { a: r1(casts.reduce((s, x) => s + x.neutralCast.a, 0) / casts.length), b: r1(casts.reduce((s, x) => s + x.neutralCast.b, 0) / casts.length), share: r1(casts.reduce((s, x) => s + x.neutralCast.share, 0) / casts.length) } : null
    };
  }

  /** Curva de tom monotônica que leva os percentis de L do plano aos da referência (inclinação limitada). */
  function toneCurve(src, ref) {
    const xs = [0, ...src, 100], ys = [0, ...ref, 100];
    // pontos estritamente crescentes em x; y não decresce; inclinação local entre 0,35 e 2,8
    const px = [xs[0]], py = [ys[0]];
    for (let i = 1; i < xs.length; i++) {
      if (xs[i] <= px[px.length - 1] + 0.25) continue;
      const dx = xs[i] - px[px.length - 1];
      let y = Math.max(py[py.length - 1], ys[i]);
      y = clamp(y, py[py.length - 1] + 0.35 * dx, py[py.length - 1] + 2.8 * dx);
      px.push(xs[i]); py.push(Math.min(100, y));
    }
    if (px[px.length - 1] < 100) { px.push(100); py.push(100); }
    return L => {
      if (L <= 0) return 0;
      for (let i = 1; i < px.length; i++) if (L <= px[i]) { const f = (L - px[i - 1]) / (px[i] - px[i - 1]); return py[i - 1] + (py[i] - py[i - 1]) * f; }
      return 100;
    };
  }

  /**
   * LUT que leva o plano (stats src) ao look da referência (stats ref): tom por percentis de L*, cor por média e
   * desvio de a* e b* (razão limitada a 0,5–2). strength mistura com a identidade. Tons neutros ganham a lança de luz
   * da referência no lugar da do plano (balanço de branco).
   */
  function matchLut(src, ref, { size = 33, strength = 1 } = {}) {
    const tone = toneCurve(src.L, ref.L);
    const ka = clamp(ref.a.std / Math.max(0.5, src.a.std), 0.5, 2), kb = clamp(ref.b.std / Math.max(0.5, src.b.std), 0.5, 2);
    const n = clamp(Math.round(size), 9, MAX_SIZE), out = new Float32Array(n ** 3 * 3), lab = [0, 0, 0], rgb = [0, 0, 0];
    let o = 0;
    for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let r = 0; r < n; r++) {
      rgbToLab(r / (n - 1), g / (n - 1), b / (n - 1), lab);
      const L2 = tone(lab[0]);
      const a2 = (lab[1] - src.a.mean) * ka + ref.a.mean, b2 = (lab[2] - src.b.mean) * kb + ref.b.mean;
      // nas pontas (preto e branco puros) a cor converge para neutro, sem tingir as altas e as sombras extremas
      const edge = Math.min(1, Math.min(L2, 100 - L2) / 8);
      labToRgbMapped(L2, a2 * edge, b2 * edge, rgb);
      out[o++] = rgb[0]; out[o++] = rgb[1]; out[o++] = rgb[2];
    }
    return bake({ size: n, data: out, title: 'match' }, strength);
  }

  /** Distância média entre dois looks (ΔE aproximado das estatísticas): para relatar antes × depois. */
  function lookDistance(x, y) {
    const dL = x.L.reduce((s, v, i) => s + Math.abs(v - y.L[i]), 0) / x.L.length;
    return Math.round(Math.hypot(dL, x.a.mean - y.a.mean, x.b.mean - y.b.mean, (x.a.std - y.a.std) * 0.5, (x.b.std - y.b.std) * 0.5) * 10) / 10;
  }

  return { MAX_SIZE, parseCube, serializeCube, identity, bake, sample, applyToRGBA, rgbToLab, labToRgb, stats, mergeStats, matchLut, lookDistance, toneCurve };
});
