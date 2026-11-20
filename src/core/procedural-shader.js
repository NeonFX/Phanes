'use strict';

const SOURCE_LIMIT = 8192;
const OPTION_LIMIT = 12;
const INPUTS = ['input', 'second', 'mask'];
const TYPES = { float: 1, vec2: 2, vec3: 3, vec4: 4 };
const RESERVED = new Set(['time', 'timelineTime', 'resolution', 'input', 'second', 'mask', 'seed', 'progress', 'audio', 'motion']);
const identifier = /^[a-z][a-zA-Z0-9_]{0,31}$/;
const invalid = message => { throw Object.assign(new Error(message), { code: 'INVALID_SHADER', statusCode: 400 }); };

function validateFragment(source) {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > SOURCE_LIMIT) invalid('GLSL must contain 1–8192 bytes.');
  if (!/^[\x09\x0a\x0d\x20-\x7e]+$/.test(source)) invalid('Use ASCII GLSL source.');
  const glsl = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, ' ');
  if (!/\bvec4\s+effect\s*\(\s*vec2\s+[a-zA-Z_]\w*\s*\)/.test(glsl)) invalid('Declare vec4 effect(vec2 uv).');
  if (/[#\\]/.test(glsl) || /\b(?:layout|uniform|buffer|shared|attribute|varying|while|do|main|discard)\b/.test(glsl)
    || /\b(?:[iu]?sampler\w*|image\w*|atomic\w*|gl_\w+)\b/.test(glsl)) {
    invalid('Use the provided samplers and uniforms. Preprocessing, custom buffers and unbounded loops are disabled.');
  }
  // No loops in this contract. Helper functions and direct texture sampling remain available.
  if (/\bfor\b|\[/.test(glsl)) invalid('Use closed-form expressions or sample explicitly. Loops and arrays are disabled.');
  return source;
}

function vector(value, n) {
  const row = n === 1 && !Array.isArray(value) ? [value] : value;
  if (!Array.isArray(row) || row.length !== n || row.some(v => !Number.isFinite(v) || Math.abs(v) > 1000000)) invalid('Invalid uniform value.');
  return n === 1 ? row[0] : row;
}

function definition(shader, duration) {
  const fragment = validateFragment(shader?.fragment);
  const inputs = INPUTS.flatMap(key => {
    const entry = shader.inputs?.[key];
    if (!entry) return [];
    if (typeof entry.mediaName !== 'string' || !['image', 'video'].includes(entry.kind)
      || (entry.offset !== undefined && (!Number.isFinite(entry.offset) || entry.offset < 0 || entry.offset > 86400))) invalid('Texture inputs require a project media name, kind and optional source offset.');
    if (!((entry.kind === 'image' ? /\.(?:png|jpe?g|webp)$/i : /\.(?:mp4|webm)$/i).test(entry.mediaName))) invalid('Texture kind must match supported image or video media.');
    return [{ key, mediaName: entry.mediaName, kind: entry.kind, offset: entry.offset ?? 0 }];
  });
  const rows = Object.entries(shader.uniforms || {});
  if (rows.length > OPTION_LIMIT) invalid('At most 12 user uniforms.');
  const uniforms = Object.fromEntries(rows.map(([name, item]) => {
    if (!identifier.test(name) || RESERVED.has(name) || !Object.hasOwn(TYPES, item?.type)) invalid('Use float, vec2, vec3 or vec4 uniforms with a non-reserved alphanumeric name.');
    const n = TYPES[item.type], value = vector(item.value, n);
    const keys = item.keys ?? [];
    if (!Array.isArray(keys) || keys.length > 64) invalid('At most 64 keyframes per uniform.');
    let last = -1;
    return [name, { type: item.type, value, keys: keys.map(k => {
      if (!Number.isFinite(k?.time) || k.time <= last || k.time > duration) invalid('Uniform keyframes must be ordered within the composition.');
      last = k.time;
      return { time: k.time, value: vector(k.value, n) };
    }) }];
  }));
  return { fragment, inputs, uniforms };
}

function compositionInput(input) {
  const shader = definition(input.shader, Number(input.duration ?? 4));
  const assets = shader.inputs.map(i => ({ id: i.key, mediaName: i.mediaName }));
  const metadata = Object.fromEntries(Object.entries(shader.uniforms).map(([k, { type, keys }]) => [k, { type, keys }]));
  const parameters = Object.fromEntries(Object.entries(shader.uniforms).map(([k, { value }]) => [k, value]));
  const properties = Object.fromEntries(Object.entries(shader.uniforms).map(([k, { type }]) => [
    k, type === 'float' ? { type: 'number', minimum: -1000000, maximum: 1000000 } : {
      type: 'array', minItems: TYPES[type], maxItems: TYPES[type], items: { type: 'number', minimum: -1000000, maximum: 1000000 }
    }
  ]));
  const nodes = shader.inputs.map(({ key, kind, offset }) => kind === 'image'
    ? `<img data-texture="${key}" src="asset:${key}">`
    : `<video data-texture="${key}" src="asset:${key}" data-start="0" data-media-start="${offset}" muted preload="auto"></video>`).join('');
  const options = JSON.stringify({ fragment: shader.fragment, uniforms: metadata }).replace(/</g, '\\u003c');
  const html = `<style>[data-texture]{display:none}canvas{width:100%;height:100%;display:block}</style>
${nodes}<canvas></canvas><script type="module">
import { createShader } from 'creative/shader';
const options = ${options};
let pass;
window.__creativeRender = (t, params) => {
  const ctx = window.__creativeContext;
  pass ||= createShader(document.querySelector('canvas'), options);
  pass.render(t, params, ctx, Object.fromEntries([...document.querySelectorAll('[data-texture]')].map(el => [el.dataset.texture, el])));
};
</script>`;
  return { ...input, mode: 'code', html, assets, parameters, parameterSchema: { type: 'object', properties, required: Object.keys(properties) },
    proceduralShader: { version: 1, inputs: shader.inputs, uniforms: metadata, fragment: shader.fragment } };
}

const contract = {
  version: 1, entry: 'vec4 effect(vec2 uv)', uv: '0..1, top left origin', sourceBytes: SOURCE_LIMIT,
  textures: INPUTS, customUniforms: OPTION_LIMIT, module: 'creative/shader',
  builtins: ['u_time', 'u_timelineTime', 'u_resolution', 'u_input', 'u_second', 'u_mask', 'u_seed', 'u_progress', 'u_audio', 'u_motion'],
  limits: 'One pass, 2,073,600 output pixels, three RGBA8 textures bounded by output size; no preprocessing, loops, arrays or custom samplers. Custom uniform gain becomes u_gain.'
};
module.exports = { contract, compositionInput };
