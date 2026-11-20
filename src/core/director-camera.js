/* Shared, data-only camera authoring for the timeline and Creative Engine. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSDirectorCamera = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const finite = (v, fallback) => v != null && Number.isFinite(Number(v)) ? Number(v) : fallback;
  const mix = (a, b, u) => a + (b - a) * u;
  const smooth = u => u * u * (3 - 2 * u);
  const FIELDS = { panX: [-20000, 20000, 0], panY: [-20000, 20000, 0], zoom: [0.2, 8, 1], roll: [-360, 360, 0], blur: [0, 48, 0] };
  const EASINGS = ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'expo-out', 'expo-in-out', 'hold'];
  const MOVES = {
    'push-in': { label: 'Aproximação', from: {}, to: { zoom: 1.14 } },
    'pull-out': { label: 'Recuo', from: { zoom: 1.14 }, to: {} },
    'crash-zoom': { label: 'Crash zoom', from: {}, to: { zoom: 1.26 }, easing: 'expo-out', duration: 0.38 },
    pan: { label: 'Pan horizontal', from: { zoom: 1.13, x: -0.045 }, to: { zoom: 1.13, x: 0.045 } },
    tilt: { label: 'Tilt vertical', from: { zoom: 1.15, y: 0.053 }, to: { zoom: 1.15, y: -0.053 } },
    'ken-burns': { label: 'Ken Burns', from: { zoom: 1.06, x: -0.015 }, to: { zoom: 1.19, x: 0.046, y: -0.034 } },
    handheld: { label: 'Câmera na mão', from: { zoom: 1.035 }, to: { zoom: 1.035 }, drift: 1 },
    'whip-pan': { label: 'Whip pan', from: { zoom: 1.24, x: -0.105 }, to: { zoom: 1.24, x: 0.105 }, easing: 'expo-in-out', duration: 0.42 },
    drift: { label: 'Deriva de câmera', from: { zoom: 1.075, x: -0.011 }, to: { zoom: 1.095, x: 0.018, y: -0.012 }, drift: 0.35 }
  };
  const DEPTH = {
    'rack-focus': { label: 'Transferência de foco', foreground: [{ blur: 9 }, { blur: 0 }], background: [{ blur: 0 }, { blur: 13 }] },
    parallax: { label: 'Parallax em duas camadas', foreground: [{ x: -0.012 }, { x: 0.014 }], background: [{ zoom: 1.11, x: 0.038 }, { zoom: 1.11, x: -0.038 }] },
    'dolly-zoom': { label: 'Dolly zoom aproximado', foreground: [{}, {}], background: [{ zoom: 1.26 }, { zoom: 1.035 }] },
    'depth-dolly': { label: 'Aproximação com profundidade', foreground: [{}, { zoom: 1.09, y: 0.01 }], background: [{ zoom: 1.04 }, { zoom: 1.105, x: -0.018, blur: 3 }] }
  };
  const STAGE = {
    dolly: { label: 'Dolly', move: [0, 0, -2] }, orbit: { label: 'Órbita', orbit: 28 },
    crane: { label: 'Grua', move: [0, 2, -0.6] }, truck: { label: 'Truck', move: [2, 0, 0] },
    'pan-tilt': { label: 'Pan e tilt', lookMove: [1.2, 0.75, 0] }
  };

  function curves(spec, clipDuration, width, height) {
    const id = spec.preset;
    if (id && !Object.hasOwn(MOVES, id)) throw new Error(`Movimento de câmera desconhecido: ${id}`);
    const preset = MOVES[id] || {};
    const start = clamp(finite(spec.start, 0), 0, Math.max(0, clipDuration - 0.001));
    const duration = clamp(finite(spec.duration, preset.duration ?? clipDuration), 0.001, clipDuration - start);
    const amount = clamp(finite(spec.intensity, 100), 0, 200) / 100;
    const ease = EASINGS.includes(spec.easing) ? spec.easing : preset.easing || 'ease-in-out';
    const target = spec.target || {};
    const focusX = clamp(finite(target.x, 0.5), 0, 1) - 0.5;
    const focusY = clamp(finite(target.y, 0.5), 0, 1) - 0.5;
    const authored = Array.isArray(spec.poses) && spec.poses.length >= 2;
    const poses = authored ? spec.poses.slice(0, 200) : [{ u: 0, ...preset.from, ...spec.from }, { u: 1, ...preset.to, ...spec.to }];
    const tracks = Object.fromEntries(Object.keys(FIELDS).map(key => [`camera.${key}`, []]));
    const drift = clamp(finite(spec.drift, preset.drift ?? 0), 0, 2);
    const steps = !authored && drift > 0 ? Math.min(160, Math.max(2, Math.ceil(duration * 18))) : 0;
    const seed = finite(spec.seed, 19);
    for (let i = 0; i < (steps ? steps + 1 : poses.length); i++) {
      const pose = poses[i] || {};
      const u = steps ? i / steps : clamp(finite(pose.u, i / (poses.length - 1)), 0, 1);
      const t = start + duration * u;
      const p = steps ? smooth(u) : 0;
      const get = (key, fallback) => steps ? mix(finite(poses[0][key], fallback), finite(poses[1][key], fallback), p) : finite(pose[key], fallback);
      const phase = t * 2 * Math.PI;
      const wave = (f, g, k) => (Math.sin(phase * f + seed * k) * 0.75 + Math.sin(phase * g - seed * k) * 0.25) * drift;
      const zoom = 1 + (get('zoom', 1) - 1) * amount;
      const values = {
        zoom,
        panX: (get('x', 0) * amount - focusX * (zoom - 1) + (steps ? wave(0.48, 1.25, 1.1) * 0.0035 * amount : 0)) * width,
        panY: (get('y', 0) * amount - focusY * (zoom - 1) + (steps ? wave(0.39, 1.09, 1.6) * 0.0045 * amount : 0)) * height,
        roll: (get('roll', 0) + (steps ? wave(0.42, 1.17, 0.7) * 0.62 : 0)) * amount,
        blur: get('blur', 0) * amount
      };
      for (const [key, [lo, hi]] of Object.entries(FIELDS)) {
        tracks[`camera.${key}`].push({ t, v: clamp(values[key], lo, hi), e: steps ? 'linear' : EASINGS.includes(pose.easing) ? pose.easing : ease });
      }
    }
    return tracks;
  }

  function stageKeys(spec, base) {
    const id = spec.preset;
    if (id && !Object.hasOwn(STAGE, id)) throw new Error(`Movimento 3D desconhecido: ${id}`);
    if (Array.isArray(spec.keys) && spec.keys.length) return spec.keys.slice(0, 200);
    const preset = STAGE[id] || {};
    const pos = spec.position || base.pos;
    const look = spec.target || base.look;
    const amount = clamp(finite(spec.intensity, 100), 0, 200) / 100;
    const start = finite(spec.start, 0);
    const duration = clamp(finite(spec.duration, 2), 0.02, 60);
    const endFov = spec.endFov ?? spec.fov ?? base.fov;
    const delta = spec.move || preset.move || [0, 0, 0];
    const lookMove = spec.lookMove || preset.lookMove || [0, 0, 0];
    const turn = clamp(finite(spec.orbit, preset.orbit || 0), -360, 360) * amount * Math.PI / 180;
    const count = Math.max(1, Math.ceil(Math.abs(turn) / (Math.PI / 32)));
    const x = pos[0] - look[0], z = pos[2] - look[2];
    return Array.from({ length: count + 1 }, (_, i) => {
      const u = i / count, p = count > 1 ? smooth(u) : u, a = turn * p;
      const position = turn ? [look[0] + x * Math.cos(a) + z * Math.sin(a), pos[1], look[2] - x * Math.sin(a) + z * Math.cos(a)] : pos;
      return {
        t: start + u * duration,
        pos: position.map((v, axis) => v + finite(delta[axis], 0) * p * amount),
        look: look.map((v, axis) => v + finite(lookMove[axis], 0) * p * amount),
        fov: mix(finite(spec.fov, base.fov), endFov, p),
        focus: spec.focus,
        roll: finite(spec.roll, 0) * p,
        easing: count > 1 ? 'linear' : spec.easing || 'ease-in-out'
      };
    });
  }

  return { FIELDS, EASINGS, MOVES, DEPTH, STAGE, curves, stageKeys };
});
