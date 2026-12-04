// LUT de cor no preview: a mesma tabela .cube da exportação, aplicada no quadro antes do compositor.
// WebGL2 com textura 3D em meia precisão e filtro linear (= lut3d interp=trilinear do FFmpeg); sem WebGL2,
// a tabela trilinear em CPU (CSColorLUT), num tamanho limitado para não travar a reprodução.
import { state } from './store.js';

const LUT = window.CSColorLUT;
const tables = new Map(); // `${project}|${name}` → { status: 'loading'|'ready'|'failed', lut }
const baked = new Map();  // `${key}|${intensity}` → { lut, tex }
const outputs = new Map(); // clipId → canvas 2D com o quadro já graduado
let gl = null, glCanvas = null, prog = null, srcTex = null, glFailed = false, onReady = () => {};

export function setLutReadyHandler(fn) { onReady = fn || (() => {}); }

function load(name) {
  const pid = state.project?.id;
  const key = `${pid}|${name}`;
  let t = tables.get(key);
  if (t) return t;
  t = { status: 'loading', lut: null };
  tables.set(key, t);
  fetch(`/api/color/lut?project=${encodeURIComponent(pid)}&name=${encodeURIComponent(name)}`, { cache: 'no-cache' })
    .then(r => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then(text => { t.lut = LUT.parseCube(text); t.status = 'ready'; onReady(); })
    .catch(() => { t.status = 'failed'; });
  return t;
}

/**
 * Projeto trocado: solta os quadros graduados (até 24 canvas de até 1920 px, um por clipe) e as texturas 3D das
 * tabelas, que antes passavam de um projeto para o outro e somavam memória de GPU a cada abertura.
 */
export function releaseLutResources() {
  for (const c of outputs.values()) { c.width = 0; c.height = 0; }
  outputs.clear();
  for (const b of baked.values()) if (b.tex && gl) gl.deleteTexture(b.tex);
  baked.clear();
  tables.clear();
  if (glCanvas) { glCanvas.width = 1; glCanvas.height = 1; }
  // o último quadro enviado (até 1920 px RGBA) também fica na textura de origem
  if (gl && srcTex) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null); }
}

/** Esquece as tabelas (LUT reimportada/igualada de novo com o mesmo nome). */
export function invalidateLuts(name = null) {
  for (const k of [...tables.keys()]) if (!name || k.endsWith(`|${name}`)) tables.delete(k);
  for (const [k, b] of [...baked]) if (!name || k.includes(`|${name}|`)) { if (b.tex && gl) gl.deleteTexture(b.tex); baked.delete(k); }
}

function initGL() {
  if (gl || glFailed) return Boolean(gl);
  try {
    glCanvas = document.createElement('canvas');
    gl = glCanvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false, alpha: true });
    if (!gl) throw new Error('sem webgl2');
    const vs = `#version 300 es
in vec2 p; out vec2 uv;
void main() { uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); gl_Position = vec4(p, 0.0, 1.0); }`;
    const fs = `#version 300 es
precision highp float; precision highp sampler3D;
uniform sampler2D src; uniform sampler3D lut; uniform float n;
in vec2 uv; out vec4 o;
void main() { vec4 c = texture(src, uv); vec3 q = clamp(c.rgb, 0.0, 1.0) * ((n - 1.0) / n) + 0.5 / n; o = vec4(texture(lut, q).rgb, c.a); }`;
    const sh = (type, code) => { const s = gl.createShader(type); gl.shaderSource(s, code); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    srcTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.uniform1i(gl.getUniformLocation(prog, 'src'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'lut'), 1);
    glCanvas.addEventListener('webglcontextlost', () => { gl = null; glFailed = true; baked.clear(); });
    return true;
  } catch {
    gl = null; glFailed = true;
    return false;
  }
}

function bakedFor(key, lut, intensity) {
  const k = `${key}|${intensity}`;
  let b = baked.get(k);
  if (!b) { b = { lut: LUT.bake(lut, intensity), tex: null }; baked.set(k, b); }
  if (gl && !b.tex) {
    const n = b.lut.size;
    b.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, b.tex);
    for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, p, v);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, n, n, n, 0, gl.RGB, gl.FLOAT, b.lut.data);
    gl.activeTexture(gl.TEXTURE0);
  }
  return b;
}

function outCanvas(clipId, w, h) {
  let c = outputs.get(clipId);
  if (!c) { c = document.createElement('canvas'); outputs.set(clipId, c); if (outputs.size > 24) outputs.delete(outputs.keys().next().value); }
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  return c;
}

/**
 * Quadro com a LUT do clipe (color.lut). Enquanto a tabela carrega, devolve o quadro sem ela e pede novo
 * desenho quando chega. Limita o tamanho ao do preview (o compositor reduz de qualquer jeito).
 */
export function lutFrame(clip, frame) {
  const ref = clip.color?.lut;
  if (!ref?.name || ref.id || clip.color.enabled === false || !frame || !LUT) return frame;
  const t = load(ref.name);
  if (t.status !== 'ready') return frame;
  const intensity = Math.max(0, Math.min(1, Number(ref.intensity ?? 1)));
  if (intensity <= 0.0005) return frame;
  const maxW = 1920;
  const k = Math.min(1, maxW / Math.max(1, frame.width));
  const w = Math.max(2, Math.round(frame.width * k)), h = Math.max(2, Math.round(frame.height * k));
  const key = `${state.project?.id}|${ref.name}`;
  const out = outCanvas(clip.id, w, h);
  const o = out.getContext('2d');
  if (initGL()) {
    const b = bakedFor(key, t.lut, intensity);
    if (glCanvas.width !== w || glCanvas.height !== h) { glCanvas.width = w; glCanvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame.image); } catch { return frame; }
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, b.tex);
    gl.uniform1f(gl.getUniformLocation(prog, 'n'), b.lut.size);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    o.clearRect(0, 0, w, h);
    o.drawImage(glCanvas, 0, 0);
  } else {
    // CPU: tamanho reduzido (a tabela por pixel custa ~25 ms/MP)
    const kc = Math.min(1, 640 / w), cw = Math.max(2, Math.round(w * kc)), ch = Math.max(2, Math.round(h * kc));
    if (out.width !== cw || out.height !== ch) { out.width = cw; out.height = ch; }
    o.clearRect(0, 0, cw, ch);
    o.drawImage(frame.image, 0, 0, cw, ch);
    const img = o.getImageData(0, 0, cw, ch);
    LUT.applyToRGBA(img.data, bakedFor(key, t.lut, intensity).lut);
    o.putImageData(img, 0, 0);
  }
  // width/height = pixels da imagem entregue (o compositor recorta em coordenadas dela; a proporção é a mesma)
  return { ...frame, image: out, width: out.width, height: out.height };
}
