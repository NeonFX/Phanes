// Acelerador WebGL2 para o preview do editor (cor composta 3D LUT, chroma key e efeitos ópticos por pixel).
// Roda na GPU do navegador sem getImageData/putImageData na CPU; se WebGL2 não estiver disponível ou
// perder contexto, devolve false/null e o compositor segue no caminho Canvas 2D CPU sem interromper nada.

const stats = {
  available: false,
  backend: 'canvas2d',
  colorPasses: 0,
  chromaPasses: 0,
  opticalPasses: 0,
  fallbackCount: 0,
  lutTextures: 0,
  lastError: null
};

let gl = null;
let glCanvas = null;
let failed = false;
let quadBuf = null;
let srcTex = null;
let pingTex = null;
let fbo = null;

const programs = new Map();
const lutTexCache = new Map(); // configKey -> { tex, size }
const outCanvases = new Map(); // slot -> HTMLCanvasElement

const MAX_LUT_TEXTURES = 24;

const VS_QUAD = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS_COLOR_LUT3D = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D uSrc;
uniform sampler3D uLut;
uniform float uSize;
uniform float uHasSplit;
uniform float uSplitX;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 c = texture(uSrc, vUv);
  if (c.a <= 0.002 || (uHasSplit > 0.5 && vUv.x < uSplitX)) {
    outColor = c;
    return;
  }
  vec3 rgb = clamp(c.rgb, 0.0, 1.0);
  vec3 q = rgb * ((uSize - 1.0) / uSize) + 0.5 / uSize;
  vec3 graded = clamp(texture(uLut, q).rgb, 0.0, 1.0);
  outColor = vec4(graded, c.a);
}`;

const FS_CHROMA_KEY = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec3 uKeyRgb;
uniform vec2 uKeyCbCr;
uniform float uTol;
uniform float uSoft;
uniform float uSpill;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 c = texture(uSrc, vUv);
  vec3 rgb = c.rgb * 255.0;
  float cb = -0.169 * rgb.r - 0.331 * rgb.g + 0.5 * rgb.b;
  float cr =  0.5   * rgb.r - 0.419 * rgb.g - 0.081 * rgb.b;
  float dist = length(vec2(cb, cr) - uKeyCbCr);
  float alpha = c.a;
  if (dist < uTol) {
    outColor = vec4(0.0, 0.0, 0.0, 0.0);
    return;
  }
  if (dist < uTol + uSoft) {
    float a = (dist - uTol) / max(0.0001, uSoft);
    alpha *= a;
    if (uSpill > 0.0) {
      if (uKeyRgb.g > uKeyRgb.r && uKeyRgb.g > uKeyRgb.b) {
        float avg = (rgb.r + rgb.b) * 0.5;
        if (rgb.g > avg) rgb.g -= (rgb.g - avg) * uSpill * (1.0 - a);
      } else if (uKeyRgb.b > uKeyRgb.r && uKeyRgb.b > uKeyRgb.g) {
        float avg = (rgb.r + rgb.g) * 0.5;
        if (rgb.b > avg) rgb.b -= (rgb.b - avg) * uSpill * (1.0 - a);
      }
    }
  }
  outColor = vec4(clamp(rgb / 255.0, 0.0, 1.0), clamp(alpha, 0.0, 1.0));
}`;

// Efeitos ópticos e de estilo de 1 passada aceleráveis na GPU (ordem exata preservada via ping-pong).
const GPU_OPTICAL_TYPES = new Set([
  'vignette-pro',
  'chromatic-aberration',
  'rgb-split',
  'duotone',
  'posterize',
  'pixelate',
  'mirror',
  'letterbox',
  'lens-distortion'
]);

const FS_OPTICAL = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uRes;
uniform int uKind;
uniform float uAmt;
uniform vec4 uP0;
uniform vec4 uP1;
uniform vec4 uCol0;
uniform vec4 uCol1;
in vec2 vUv;
out vec4 outColor;

void main() {
  // 1: vignette-pro
  if (uKind == 1) {
    vec4 c = texture(uSrc, vUv);
    if (c.a < 0.015) { outColor = c; return; }
    float mid = uP0.x, roundness = uP0.y, feather = uP0.z, hiProt = uP0.w;
    vec2 px = vUv * uRes;
    vec2 halfR = max(vec2(1.0), uRes * 0.5);
    float minHalf = min(halfR.x, halfR.y);
    float expP = roundness >= 0.0 ? 2.0 : 2.0 + abs(roundness) * 2.2;
    float aspectBlend = roundness > 0.0 ? roundness : 0.0;
    vec2 nEllip = abs((px - halfR) / halfR);
    vec2 nCirc = abs((px - halfR) / max(1.0, minHalf));
    vec2 n = mix(nEllip, nCirc, aspectBlend);
    float dist = pow(pow(n.x, expP) + pow(n.y, expP), 1.0 / expP);
    float e0 = max(0.01, mid - feather * 0.55);
    float e1 = mid + feather * 0.65;
    float vig = smoothstep(e0, e1, dist) * uAmt;
    float lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
    float k = clamp(vig * (1.0 - hiProt * lum * lum * 0.85), 0.0, 1.0);
    outColor = vec4(mix(c.rgb, uCol0.rgb, k), c.a);
    return;
  }
  // 2: chromatic-aberration
  if (uKind == 2) {
    vec4 base = texture(uSrc, vUv);
    if (base.a < 0.015) { outColor = base; return; }
    float maxShift = uP0.x, radial = uP0.y, falloff = uP0.z, ang = uP0.w;
    vec2 delta = vec2(0.0);
    if (radial > 0.5) {
      vec2 rel = (vUv - 0.5) * uRes;
      float dist = length(rel);
      float maxR = max(1.0, length(uRes * 0.5));
      if (dist > 0.001) {
        float norm = dist / maxR;
        float mag = maxShift * ((1.0 - falloff) + falloff * norm * norm);
        delta = (rel / dist) * mag / uRes;
      }
    } else {
      delta = vec2(cos(ang), sin(ang)) * maxShift / uRes;
    }
    float r = texture(uSrc, clamp(vUv - delta, 0.0, 1.0)).r;
    float b = texture(uSrc, clamp(vUv + delta, 0.0, 1.0)).b;
    outColor = vec4(r, base.g, b, base.a);
    return;
  }
  // 3: rgb-split
  if (uKind == 3) {
    vec4 base = texture(uSrc, vUv);
    vec2 delta = vec2(cos(uP0.y), sin(uP0.y)) * (uP0.x * uAmt) / uRes;
    float r = texture(uSrc, clamp(vUv - delta, 0.0, 1.0)).r;
    float b = texture(uSrc, clamp(vUv + delta, 0.0, 1.0)).b;
    outColor = vec4(r, base.g, b, base.a);
    return;
  }
  // 4: duotone
  if (uKind == 4) {
    vec4 c = texture(uSrc, vUv);
    if (c.a < 0.015) { outColor = c; return; }
    float lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 mapped = mix(uCol0.rgb, uCol1.rgb, lum);
    outColor = vec4(mix(c.rgb, mapped, uAmt), c.a);
    return;
  }
  // 5: posterize
  if (uKind == 5) {
    vec4 c = texture(uSrc, vUv);
    if (c.a < 0.015) { outColor = c; return; }
    float steps = max(1.0, uP0.x - 1.0);
    vec3 q = floor(c.rgb * steps + 0.5) / steps;
    outColor = vec4(mix(c.rgb, q, uAmt), c.a);
    return;
  }
  // 6: pixelate
  if (uKind == 6) {
    float block = max(1.0, uP0.x * uAmt);
    vec2 cell = (floor((vUv * uRes) / block) * block + block * 0.5) / uRes;
    outColor = texture(uSrc, clamp(cell, 0.0, 1.0));
    return;
  }
  // 7: mirror
  if (uKind == 7) {
    vec2 uv = vUv;
    int m = int(uP0.x + 0.5);
    if (m == 0 && uv.x > 0.5) uv.x = 1.0 - uv.x;
    else if (m == 1 && uv.x < 0.5) uv.x = 1.0 - uv.x;
    else if (m == 2 && uv.y > 0.5) uv.y = 1.0 - uv.y;
    else if (m == 3 && uv.y < 0.5) uv.y = 1.0 - uv.y;
    else if (m == 4) { if (uv.x > 0.5) uv.x = 1.0 - uv.x; if (uv.y > 0.5) uv.y = 1.0 - uv.y; }
    outColor = texture(uSrc, uv);
    return;
  }
  // 8: letterbox
  if (uKind == 8) {
    float barFrac = uP0.x * uAmt;
    if (vUv.y < barFrac || vUv.y > 1.0 - barFrac) {
      outColor = vec4(uCol0.rgb, 1.0);
    } else {
      outColor = texture(uSrc, vUv);
    }
    return;
  }
  // 9: lens-distortion
  if (uKind == 9) {
    float k1 = uP0.x * uAmt, k2 = uP0.y * uAmt, zoom = max(0.5, uP0.z);
    vec2 center = vec2(uP1.x, uP1.y) * uRes;
    float normR = max(1.0, min(uRes.x, uRes.y) * 0.5);
    vec2 n = (vUv * uRes - center) / normR;
    float r2 = dot(n, n);
    float factor = (1.0 + k1 * r2 + k2 * r2 * r2) / zoom;
    vec2 sUv = (center + n * factor * normR) / uRes;
    if (sUv.x < 0.0 || sUv.x > 1.0 || sUv.y < 0.0 || sUv.y > 1.0) {
      outColor = vec4(0.0, 0.0, 0.0, 1.0);
    } else {
      outColor = texture(uSrc, sUv);
    }
    return;
  }
  outColor = texture(uSrc, vUv);
}`;

function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error(log || 'Erro ao compilar shader WebGL2');
  }
  return s;
}

function getProgram(name, fsSource) {
  let p = programs.get(name);
  if (p) return p;
  const vs = compile(gl.VERTEX_SHADER, VS_QUAD);
  const fs = compile(gl.FRAGMENT_SHADER, fsSource);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(log || 'Erro ao linkar shader WebGL2');
  }
  p = { prog, posLoc: gl.getAttribLocation(prog, 'aPos'), u: new Map() };
  programs.set(name, p);
  return p;
}

function loc(p, name) {
  let l = p.u.get(name);
  if (l === undefined) {
    l = gl.getUniformLocation(p.prog, name);
    p.u.set(name, l);
  }
  return l;
}

function makeTex2D() {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function initGL() {
  if (gl) return true;
  if (failed) return false;
  try {
    glCanvas = document.createElement('canvas');
    gl = glCanvas.getContext('webgl2', {
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      antialias: false,
      alpha: true,
      powerPreference: 'high-performance'
    });
    if (!gl) throw new Error('WebGL2 indisponível');
    quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    srcTex = makeTex2D();
    pingTex = makeTex2D();
    fbo = gl.createFramebuffer();
    glCanvas.addEventListener('webglcontextlost', e => {
      e.preventDefault();
      gl = null;
      failed = true;
      programs.clear();
      lutTexCache.clear();
      stats.available = false;
      stats.backend = 'canvas2d';
      stats.lutTextures = 0;
      stats.lastError = 'webglcontextlost';
    });
    stats.available = true;
    stats.backend = 'webgl2';
    stats.lastError = null;
    return true;
  } catch (err) {
    gl = null;
    failed = true;
    stats.available = false;
    stats.backend = 'canvas2d';
    stats.lastError = String(err?.message || err);
    return false;
  }
}

function bindQuad(p) {
  gl.useProgram(p.prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(p.posLoc);
  gl.vertexAttribPointer(p.posLoc, 2, gl.FLOAT, false, 0, 0);
}

function getLutTexture(key, baked) {
  const hit = lutTexCache.get(key);
  if (hit) {
    lutTexCache.delete(key);
    lutTexCache.set(key, hit);
    return hit;
  }
  const n = baked.size;
  const src = baked.data;
  const norm = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) norm[i] = src[i] / 255;
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_3D, tex);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  // RGB16F aceita dados Float32 em WebGL2 nativo com filtro LINEAR garantido
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, n, n, n, 0, gl.RGB, gl.FLOAT, norm);
  gl.activeTexture(gl.TEXTURE0);

  const entry = { tex, size: n };
  if (lutTexCache.size >= MAX_LUT_TEXTURES) {
    const oldestKey = lutTexCache.keys().next().value;
    const oldest = lutTexCache.get(oldestKey);
    if (oldest?.tex) gl.deleteTexture(oldest.tex);
    lutTexCache.delete(oldestKey);
  }
  lutTexCache.set(key, entry);
  stats.lutTextures = lutTexCache.size;
  return entry;
}

function outCanvasFor(slot, w, h) {
  let c = outCanvases.get(slot);
  if (!c) {
    c = document.createElement('canvas');
    outCanvases.set(slot, c);
  }
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  return c;
}

function parseHexNorm(hex, fallback = [0, 0, 0]) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return fallback;
  const h = m[1].length === 3 ? m[1].split('').map(c => c + c).join('') : m[1];
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/**
 * Executa a passada de cor (Exposure, Contrast, White Balance, Tone, Lift/Gamma/Gain, Sat/Vib, HSL, Curvas + LUT)
 * via WebGL2 sampler3D usando exatamente a mesma LUT 3D composta de CSColorPipeline.
 */
export function gpuColorPass(tc, effectiveColor, lut, rect, { interactive = false, splitX = null } = {}) {
  const cp = window.CSColorPipeline;
  if (!cp || !tc?.canvas || !initGL()) {
    stats.fallbackCount++;
    return false;
  }
  const { rx, ry, rw, rh } = rect;
  if (rw < 1 || rh < 1) return true;
  try {
    const gridSize = interactive ? 17 : 33;
    const baked = cp.getBakedCompositeLut(effectiveColor, lut, gridSize);
    const key = cp.colorConfigKey ? cp.colorConfigKey(effectiveColor, lut, gridSize) : `${gridSize}|${JSON.stringify(effectiveColor)}`;
    const lutEntry = getLutTexture(key, baked);
    const p = getProgram('colorLut3d', FS_COLOR_LUT3D);

    // Recorta a região do viewport se for sub-retângulo; senão envia o canvas direto
    let uploadSrc = tc.canvas;
    if (rx !== 0 || ry !== 0 || rw !== tc.canvas.width || rh !== tc.canvas.height) {
      const sub = outCanvasFor('color-sub', rw, rh);
      const sx = sub.getContext('2d');
      sx.globalCompositeOperation = 'copy';
      sx.drawImage(tc.canvas, rx, ry, rw, rh, 0, 0, rw, rh);
      uploadSrc = sub;
    }

    if (glCanvas.width !== rw || glCanvas.height !== rh) {
      glCanvas.width = rw;
      glCanvas.height = rh;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, rw, rh);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSrc);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, lutEntry.tex);

    bindQuad(p);
    gl.uniform1i(loc(p, 'uSrc'), 0);
    gl.uniform1i(loc(p, 'uLut'), 1);
    gl.uniform1f(loc(p, 'uSize'), lutEntry.size);
    const hasSplit = Number.isFinite(splitX);
    gl.uniform1f(loc(p, 'uHasSplit'), hasSplit ? 1.0 : 0.0);
    gl.uniform1f(loc(p, 'uSplitX'), hasSplit ? Math.max(0, Math.min(1, splitX)) : 0.0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    tc.save();
    tc.setTransform(1, 0, 0, 1, 0, 0);
    tc.globalAlpha = 1;
    tc.filter = 'none';
    tc.globalCompositeOperation = 'copy';
    tc.drawImage(glCanvas, 0, 0, rw, rh, rx, ry, rw, rh);
    tc.restore();
    stats.colorPasses++;
    return true;
  } catch (err) {
    stats.lastError = String(err?.message || err);
    stats.fallbackCount++;
    return false;
  }
}

/** Chroma Key (Cb/Cr + suavização + remoção de spill) acelerado na GPU via WebGL2. */
export function gpuChromaKey(frame, key, maxSide = 1280) {
  if (!frame?.image || !key || !initGL()) {
    stats.fallbackCount++;
    return null;
  }
  try {
    const limit = Math.min(1280, Math.max(320, Number(maxSide) || 1280));
    const k = Math.min(1, limit / Math.max(1, frame.width, frame.height));
    const w = Math.max(2, Math.round(frame.width * k));
    const h = Math.max(2, Math.round(frame.height * k));

    const hex = String(key.color || '#00ff00').replace('#', '').padEnd(6, '0');
    const kr = parseInt(hex.slice(0, 2), 16) || 0;
    const kg = parseInt(hex.slice(2, 4), 16) || 0;
    const kb = parseInt(hex.slice(4, 6), 16) || 0;
    const kcb = -0.169 * kr - 0.331 * kg + 0.5 * kb;
    const kcr = 0.5 * kr - 0.419 * kg - 0.081 * kb;
    const tol = 10 + Math.max(0, Math.min(1, (Number(key.tolerance ?? 40)) / 100)) * 110;
    const soft = 1 + Math.max(0, Math.min(1, (Number(key.softness ?? 20)) / 100)) * 80;
    const spill = Math.max(0, Math.min(1, (Number(key.spill ?? 50)) / 100));

    const p = getProgram('chromaKey', FS_CHROMA_KEY);
    if (glCanvas.width !== w || glCanvas.height !== h) {
      glCanvas.width = w;
      glCanvas.height = h;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame.image);

    bindQuad(p);
    gl.uniform1i(loc(p, 'uSrc'), 0);
    gl.uniform3f(loc(p, 'uKeyRgb'), kr, kg, kb);
    gl.uniform2f(loc(p, 'uKeyCbCr'), kcb, kcr);
    gl.uniform1f(loc(p, 'uTol'), tol);
    gl.uniform1f(loc(p, 'uSoft'), soft);
    gl.uniform1f(loc(p, 'uSpill'), spill);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    const out = outCanvasFor('chroma-out', w, h);
    const ox = out.getContext('2d');
    ox.globalCompositeOperation = 'copy';
    ox.drawImage(glCanvas, 0, 0, w, h);
    stats.chromaPasses++;
    return { image: out, width: w, height: h };
  } catch (err) {
    stats.lastError = String(err?.message || err);
    stats.fallbackCount++;
    return null;
  }
}

/** Acelera efeitos ópticos e de estilo de passada única quando toda a pilha ativa é suportada na GPU. */
export function gpuOpticalPass(tc, effects, rect, { scale = 1 } = {}) {
  const ox = window.CSOpticalFx;
  if (!ox || !Array.isArray(effects) || !tc?.canvas) return false;
  const active = effects.filter(f => f && f.enabled !== false && ox.OPTICAL_EFFECT_TYPES.includes(f.type) && Number(f.amount ?? 50) > 0.01);
  if (!active.length || !active.every(f => GPU_OPTICAL_TYPES.has(f.type))) return false;
  if (!initGL()) { stats.fallbackCount++; return false; }

  const { rx, ry, rw, rh } = rect;
  if (rw < 1 || rh < 1) return true;
  try {
    let uploadSrc = tc.canvas;
    if (rx !== 0 || ry !== 0 || rw !== tc.canvas.width || rh !== tc.canvas.height) {
      const sub = outCanvasFor('opt-sub', rw, rh);
      const sx = sub.getContext('2d');
      sx.globalCompositeOperation = 'copy';
      sx.drawImage(tc.canvas, rx, ry, rw, rh, 0, 0, rw, rh);
      uploadSrc = sub;
    }

    const p = getProgram('opticalFx', FS_OPTICAL);
    if (glCanvas.width !== rw || glCanvas.height !== rh) {
      glCanvas.width = rw;
      glCanvas.height = rh;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSrc);

    const drawOne = (fx, toFbo) => {
      const def = ox.EFFECT_DEFS?.[fx.type]?.defaults || {};
      const pr = { ...def, ...(fx.params || {}) };
      const amt = Math.max(0, Math.min(1, Number(fx.amount ?? def.amount ?? 50) / 100));
      let kind = 0;
      let p0 = [0, 0, 0, 0], p1 = [0, 0, 0, 0], c0 = [0, 0, 0, 1], c1 = [1, 1, 1, 1];

      if (fx.type === 'vignette-pro') {
        kind = 1;
        p0 = [Number(pr.midpoint ?? 0.55), Number(pr.roundness ?? 0.15), Number(pr.feather ?? 0.45), Number(pr.highlights ?? 0.35)];
        const rgb = parseHexNorm(pr.color || '#000000', [0, 0, 0]);
        c0 = [rgb[0], rgb[1], rgb[2], 1];
      } else if (fx.type === 'chromatic-aberration') {
        kind = 2;
        p0 = [Number(pr.shift ?? 7) * amt * scale, pr.mode === 'horizontal' ? 0 : 1, Number(pr.edgeFalloff ?? 0.7), (Number(pr.angle ?? 0) * Math.PI) / 180];
      } else if (fx.type === 'rgb-split') {
        kind = 3;
        p0 = [Number(pr.distance ?? 14) * scale, (Number(pr.angle ?? 0) * Math.PI) / 180, 0, 0];
      } else if (fx.type === 'duotone') {
        kind = 4;
        const s = parseHexNorm(pr.shadows || '#1b1464', [0.1, 0.08, 0.4]);
        const hi = parseHexNorm(pr.highlights || '#ff6b81', [1, 0.42, 0.5]);
        c0 = [s[0], s[1], s[2], 1];
        c1 = [hi[0], hi[1], hi[2], 1];
      } else if (fx.type === 'posterize') {
        kind = 5;
        p0 = [Math.max(2, Math.min(16, Number(pr.levels ?? 5))), 0, 0, 0];
      } else if (fx.type === 'pixelate') {
        kind = 6;
        p0 = [Math.max(2, Number(pr.size ?? 28) * scale), 0, 0, 0];
      } else if (fx.type === 'mirror') {
        kind = 7;
        const idx = { left: 0, right: 1, top: 2, bottom: 3, quad: 4 }[pr.mode || 'left'] ?? 0;
        p0 = [idx, 0, 0, 0];
      } else if (fx.type === 'letterbox') {
        kind = 8;
        const target = Math.max(0.5, Number(pr.ratio) || 2.39);
        const cur = rw / Math.max(1, rh);
        const barFrac = target > cur ? Math.max(0, (1 - cur / target) * 0.5) : 0;
        p0 = [barFrac, 0, 0, 0];
        const rgb = parseHexNorm(pr.color || '#000000', [0, 0, 0]);
        c0 = [rgb[0], rgb[1], rgb[2], 1];
      } else if (fx.type === 'lens-distortion') {
        kind = 9;
        p0 = [Number(pr.k1 ?? -0.25), Number(pr.k2 ?? 0), Number(pr.zoom ?? 1), 0];
        p1 = [Number(pr.centerX ?? 0.5), Number(pr.centerY ?? 0.5), 0, 0];
      }

      if (toFbo) {
        gl.bindTexture(gl.TEXTURE_2D, pingTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, rw, rh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pingTex, 0);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
      gl.viewport(0, 0, rw, rh);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      bindQuad(p);
      gl.uniform1i(loc(p, 'uSrc'), 0);
      gl.uniform2f(loc(p, 'uRes'), rw, rh);
      gl.uniform1i(loc(p, 'uKind'), kind);
      gl.uniform1f(loc(p, 'uAmt'), amt);
      gl.uniform4f(loc(p, 'uP0'), p0[0], p0[1], p0[2], p0[3]);
      gl.uniform4f(loc(p, 'uP1'), p1[0], p1[1], p1[2], p1[3]);
      gl.uniform4f(loc(p, 'uCol0'), c0[0], c0[1], c0[2], c0[3]);
      gl.uniform4f(loc(p, 'uCol1'), c1[0], c1[1], c1[2], c1[3]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      if (toFbo) {
        const tmp = srcTex;
        srcTex = pingTex;
        pingTex = tmp;
      }
    };

    for (let i = 0; i < active.length; i++) {
      drawOne(active[i], i < active.length - 1);
    }

    tc.save();
    tc.setTransform(1, 0, 0, 1, 0, 0);
    tc.globalAlpha = 1;
    tc.filter = 'none';
    tc.globalCompositeOperation = 'copy';
    tc.drawImage(glCanvas, 0, 0, rw, rh, rx, ry, rw, rh);
    tc.restore();
    stats.opticalPasses++;
    return true;
  } catch (err) {
    stats.lastError = String(err?.message || err);
    stats.fallbackCount++;
    return false;
  }
}

export function getGpuStats() {
  if (!gl && !failed && typeof document !== 'undefined') initGL();
  return { ...stats };
}

export function releaseGpuFxResources() {
  for (const c of outCanvases.values()) { c.width = 0; c.height = 0; }
  outCanvases.clear();
  if (gl) {
    for (const entry of lutTexCache.values()) {
      if (entry.tex) gl.deleteTexture(entry.tex);
    }
    lutTexCache.clear();
    stats.lutTextures = 0;
    if (glCanvas) { glCanvas.width = 1; glCanvas.height = 1; }
  }
}
