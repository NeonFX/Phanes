const VERTEX = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = vec2(p.x, 1. - p.y);
  gl_Position = vec4(2. * p - 1., 0., 1.);
}`;
const INPUTS = ['input', 'second', 'mask'];
const FUNCTIONS = { float: 'uniform1f', vec2: 'uniform2fv', vec3: 'uniform3fv', vec4: 'uniform4fv' };
const MAX_PIXELS = 1920 * 1080;

function compile(gl, type, code) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, code);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  const log = gl.getShaderInfoLog(shader);
  gl.deleteShader(shader);
  throw new Error(`GLSL compilation failed: ${log}`);
}

function interpolate(keys, time, value) {
  if (!keys.length || time < keys[0].time) return value;
  const next = keys.findIndex(k => k.time > time);
  if (next < 0) return keys.at(-1).value;
  const a = keys[next - 1], b = keys[next], mix = (time - a.time) / (b.time - a.time);
  const blend = (x, y) => x + (y - x) * mix;
  return Array.isArray(a.value) ? a.value.map((v, i) => blend(v, b.value[i])) : blend(a.value, b.value);
}

export function createShader(canvas, { fragment, uniforms = {} }) {
  const context = window.__creativeContext;
  if (!canvas.hasAttribute('width') && !canvas.hasAttribute('height')) {
    canvas.width = context.width;
    canvas.height = context.height;
  }
  if (canvas.width * canvas.height > MAX_PIXELS) throw new Error('GLSL output exceeds the 2,073,600 pixel allocation budget');
  const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false, depth: false, stencil: false });
  if (!gl) throw new Error('WebGL2 unavailable for procedural shader');
  const declarations = Object.entries(uniforms).map(([name, item]) => `uniform ${item.type} u_${name};`).join('\n');
  const fragmentCode = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 color;
uniform vec2 u_resolution;
uniform float u_time, u_timelineTime, u_seed, u_progress, u_audio;
uniform vec4 u_motion;
uniform sampler2D u_input, u_second, u_mask;
${declarations}
#line 1
${fragment}
#line 10001
void main(){ color = effect(v_uv); }`;
  const program = gl.createProgram();
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  try {
    const pixel = compile(gl, gl.FRAGMENT_SHADER, fragmentCode);
    gl.attachShader(program, vertex);
    gl.attachShader(program, pixel);
    gl.deleteShader(pixel);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`GLSL linking failed: ${gl.getProgramInfoLog(program)}`);
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  } finally {
    gl.deleteShader(vertex);
  }

  gl.useProgram(program);
  const locations = new Map();
  const location = name => {
    if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, `u_${name}`));
    return locations.get(name);
  };
  const textures = INPUTS.map((key, i) => {
    const loc = location(key);
    if (loc === null) return null;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const empty = new Uint8Array(key === 'mask' ? [255, 255, 255, 255] : [0, 0, 0, 0]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, empty);
    gl.uniform1i(loc, i);
    return { texture, element: null, empty };
  });
  const staging = document.createElement('canvas');
  const stage = staging.getContext('2d');
  let audioEnvelope;
  let disposed = false;

  return {
    render(time, values, ctx, inputs = {}) {
      if (disposed || gl.isContextLost()) throw new Error('WebGL context lost while rendering procedural shader');
      gl.useProgram(program);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(location('resolution'), canvas.width, canvas.height);
      gl.uniform1f(location('time'), time);
      gl.uniform1f(location('timelineTime'), time + (ctx.timelineStart || 0) + (ctx.timeOffset || 0));
      gl.uniform1f(location('progress'), Math.min(1, time / ctx.duration));
      gl.uniform1f(location('seed'), ctx.seed || 0);
      if (!audioEnvelope && ctx.envelope?.data) audioEnvelope = atob(ctx.envelope.data);
      gl.uniform1f(location('audio'), (audioEnvelope?.charCodeAt(Math.round(time * ctx.envelope.fps)) || 0) / 255);
      const motion = ctx.tracks?.[Object.keys(ctx.tracks || {})[0]]?.samples;
      const at = motion?.findIndex(sample => sample[0] >= time);
      const tracked = at >= 0 ? motion[at] : motion?.at(-1);
      gl.uniform4fv(location('motion'), tracked && Math.abs(tracked[0] - time) <= 0.35 ? tracked.slice(1, 5) : [0, 0, 0, 0]);
      for (const [name, { type, keys }] of Object.entries(uniforms)) {
        gl[FUNCTIONS[type]](location(name), interpolate(keys, time, values[name]));
      }
      textures.forEach((slot, i) => {
        if (!slot) return;
        const el = inputs[INPUTS[i]];
        if ((!el && !slot.element) || (el === slot.element && el instanceof HTMLImageElement)) return;
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, slot.texture);
        if (!el) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, slot.empty);
          slot.element = null;
          return;
        }
        const w = el.videoWidth || el.naturalWidth || el.width, h = el.videoHeight || el.naturalHeight || el.height;
        if (!(w > 0 && h > 0)) throw new Error(`Texture ${INPUTS[i]} has no decoded frame`);
        const scale = Math.min(1, canvas.width / w, canvas.height / h);
        let source = el;
        if (scale < 1 || el instanceof HTMLVideoElement) {
          const width = Math.max(1, Math.floor(w * scale)), height = Math.max(1, Math.floor(h * scale));
          if (staging.width !== width || staging.height !== height) { staging.width = width; staging.height = height; }
          stage.clearRect(0, 0, width, height);
          stage.drawImage(el, 0, 0, width, height);
          source = staging;
        }
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        slot.element = el;
      });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const error = gl.getError();
      if (error !== gl.NO_ERROR) throw new Error(`WebGL shader render failed with error ${error}`);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const slot of textures) if (slot) gl.deleteTexture(slot.texture);
      gl.deleteProgram(program);
    }
  };
}
