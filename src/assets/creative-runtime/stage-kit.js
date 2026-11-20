// Creative Studio stage kit — original code (MIT, Creative Studio). Public Three.js APIs only.
//
// Purpose: give agent-written compositions a professional, deterministic baseline for
// explanatory 3D: a lit "set" (seamless floor, soft key light with long contact shadows,
// fill, rim, window-light overlay, grain, vignette), clay/gloss materials, rounded
// primitives, label cards, metaphor objects, connectors that draw on, a keyframed camera
// rig and seek-safe animation helpers. Everything is a pure function of time t, so the
// worker's shuffled-time determinism check holds. Import as:
//   import * as THREE from 'three';
//   import { createStage, ... } from 'creative/stage';
import * as THREE from 'three';

export const VERSION = 'stage-kit/1';

// Palettes are roles, not decoration: each hue owns one meaning (see direction profile).
export const PALETTES = {
  paper: { bg: '#f1ede5', floor: '#f1ede5', fog: '#f1ede5', clay: '#ece9e3', clayShade: '#d6d2ca', ink: '#141821', muted: '#6b6f78', accent: '#34b6cc', accentDeep: '#1f8fa6', warm: '#f2a541', alert: '#d9534f', metal: '#7f8a94', screen: '#10161d', key: '#fff3e0', fill: '#dfe9f5' },
  night: { bg: '#0d1117', floor: '#0f141b', fog: '#0d1117', clay: '#2a313b', clayShade: '#1d232b', ink: '#f3f5f7', muted: '#8b95a3', accent: '#3fd0e0', accentDeep: '#1aa3b8', warm: '#ffb547', alert: '#ff5d5d', metal: '#9aa6b2', screen: '#05080b', key: '#ffe8cc', fill: '#6d8fbf' }
};

/* ------------------------------------------------------------------ time & easing */
export const clamp01 = v => Math.max(0, Math.min(1, v));
export const lerp = (a, b, p) => a + (b - a) * p;
export const ease = {
  linear: p => p,
  inOutSine: p => -(Math.cos(Math.PI * p) - 1) / 2,
  outCubic: p => 1 - Math.pow(1 - p, 3),
  inCubic: p => p * p * p,
  inOutCubic: p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
  outQuart: p => 1 - Math.pow(1 - p, 4),
  outExpo: p => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p)),
  inExpo: p => (p <= 0 ? 0 : Math.pow(2, 10 * p - 10)),
  inOutExpo: p => (p <= 0 ? 0 : p >= 1 ? 1 : p < 0.5 ? Math.pow(2, 20 * p - 10) / 2 : (2 - Math.pow(2, -20 * p + 10)) / 2),
  outBack: (p, s = 1.55) => 1 + (s + 1) * Math.pow(p - 1, 3) + s * Math.pow(p - 1, 2),
  // Damped settle: a physical "land" without an elastic cartoon wobble.
  settle: p => (p >= 1 ? 1 : 1 - Math.exp(-6.5 * p) * Math.cos(9 * p))
};
/** Progress 0..1 of a window that starts at `at` and lasts `dur`, eased. */
export const win = (t, at, dur, fn = ease.outCubic) => fn(clamp01((t - at) / Math.max(1e-6, dur)));
/** Deterministic hash noise in [-1,1]; never Math.random in render paths. */
export const hash = (i, k = 0) => { const s = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return (s - Math.floor(s)) * 2 - 1; };
/** Smooth deterministic drift for "the camera never sleeps". */
export const drift = (t, amp = 1, speed = 0.35, k = 0) => amp * (Math.sin(t * speed * 2.1 + k) * 0.6 + Math.sin(t * speed * 3.7 + k * 1.7) * 0.4);

/* ------------------------------------------------------------------ stage */
export function createStage(opts = {}) {
  const width = opts.width || 1080, height = opts.height || 1920;
  const pal = { ...(PALETTES[opts.palette] || PALETTES.paper), ...(opts.colors || {}) };
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: Boolean(opts.transparent), preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = opts.exposure ?? 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.domElement.style.cssText = 'position:absolute;inset:0;z-index:0';
  (opts.mount || document.body).prepend(renderer.domElement);

  const scene = new THREE.Scene();
  if (!opts.transparent) scene.background = new THREE.Color(pal.bg);
  scene.fog = new THREE.Fog(pal.fog, opts.fogNear ?? 14, opts.fogFar ?? 34);
  const camera = new THREE.PerspectiveCamera(opts.fov ?? 28, width / height, 0.1, 120);
  camera.position.set(0, 7.5, 12);
  camera.lookAt(0, 0.6, 0);

  // Seamless floor: same tone as background, fog hides the horizon -> "infinite paper".
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshStandardMaterial({ color: pal.floor, roughness: 0.95, metalness: 0 }));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);

  // Lighting: soft key from upper-left-front (long shadows to lower-right, like window light),
  // cool fill, warm rim for edge separation, hemisphere for paper bounce.
  const hemi = new THREE.HemisphereLight(0xffffff, new THREE.Color(pal.floor).multiplyScalar(0.85), opts.palette === 'night' ? 0.55 : 1.15);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(pal.key, opts.palette === 'night' ? 2.4 : 2.6);
  key.position.set(-6, 11, 7); key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.left = -9; key.shadow.camera.right = 9; key.shadow.camera.top = 9; key.shadow.camera.bottom = -9;
  key.shadow.camera.near = 1; key.shadow.camera.far = 40;
  key.shadow.radius = 6; key.shadow.bias = -0.0004; key.shadow.normalBias = 0.02;
  scene.add(key);
  const fill = new THREE.DirectionalLight(pal.fill, 0.55); fill.position.set(7, 4, 5); scene.add(fill);
  const rim = new THREE.DirectionalLight(0xffffff, 0.7); rim.position.set(2, 6, -9); scene.add(rim);

  const stage = { THREE, renderer, scene, camera, floor, lights: { hemi, key, fill, rim }, palette: pal, width, height };
  stage.render = () => renderer.render(scene, camera);
  if (opts.overlay !== false) stage.overlay = paperOverlay({ palette: opts.palette, mount: opts.mount, beam: opts.beam !== false, width, height });
  return stage;
}

/**
 * Texture layer: window-light beam, paper grain, vignette — drawn ONCE into a 2D canvas.
 * CSS blur/blend-mode/feTurbulence layers are deliberately avoided: under the sandboxed
 * software compositor they produced different pixels for the same time (determinism failure).
 */
export function paperOverlay({ palette = 'paper', mount, beam = true, width = 1080, height = 1920, seed = 7 } = {}) {
  const night = palette === 'night';
  const c = document.createElement('canvas'); c.width = width; c.height = height;
  c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1';
  const x = c.getContext('2d');
  if (beam) {
    // soft diagonal window light on the right edge + the dark mullion beside it
    x.save(); x.translate(width * 0.86, height * 0.5); x.rotate(-24 * Math.PI / 180);
    const w = width * 0.55, g = x.createLinearGradient(-w / 2, 0, w / 2, 0);
    const a = night ? 0.06 : 0.28;
    g.addColorStop(0, 'rgba(255,250,240,0)'); g.addColorStop(0.35, `rgba(255,250,240,${a})`); g.addColorStop(0.6, `rgba(255,250,240,${a * 1.2})`); g.addColorStop(1, 'rgba(255,250,240,0)');
    x.fillStyle = g; x.fillRect(-w / 2, -height, w, height * 2);
    const m = x.createLinearGradient(w * 0.42, 0, w * 0.62, 0);
    m.addColorStop(0, 'rgba(60,45,30,0)'); m.addColorStop(0.5, `rgba(60,45,30,${night ? 0.1 : 0.05})`); m.addColorStop(1, 'rgba(60,45,30,0)');
    x.fillStyle = m; x.fillRect(w * 0.42, -height, w * 0.2, height * 2);
    x.restore();
  }
  const v = x.createRadialGradient(width / 2, height * 0.42, Math.min(width, height) * 0.45, width / 2, height * 0.42, Math.hypot(width, height) * 0.62);
  v.addColorStop(0, 'rgba(0,0,0,0)'); v.addColorStop(1, night ? 'rgba(0,0,0,.5)' : 'rgba(70,55,35,.16)');
  x.fillStyle = v; x.fillRect(0, 0, width, height);
  // static seeded grain (LCG), applied as small alpha specks
  const img = x.getImageData(0, 0, width, height), d = img.data; let s = seed >>> 0;
  for (let i = 0; i < d.length; i += 4) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0; const n = (s >>> 24) / 255;
    const k = (n - 0.5) * (night ? 10 : 14);
    if (k > 0) { d[i] = Math.min(255, d[i] + 255 * 0); d[i + 3] = Math.min(255, d[i + 3] + k * 2); } else { d[i + 3] = Math.min(255, d[i + 3] - k * 2); }
  }
  x.putImageData(img, 0, 0);
  (mount || document.body).append(c);
  return { el: c, update: () => {} };
}

/* ------------------------------------------------------------------ materials */
const matCache = new Map();
export function clay(color, opts = {}) {
  const k = `c${color}${opts.roughness}${opts.emissive}`;
  if (!matCache.has(k)) matCache.set(k, new THREE.MeshStandardMaterial({ color, roughness: opts.roughness ?? 0.62, metalness: 0, emissive: opts.emissive || 0x000000, emissiveIntensity: opts.emissiveIntensity ?? 0 }));
  return matCache.get(k);
}
export function gloss(color, opts = {}) {
  return new THREE.MeshPhysicalMaterial({ color, roughness: opts.roughness ?? 0.28, metalness: 0, clearcoat: 0.7, clearcoatRoughness: 0.25, sheen: 0.2, emissive: opts.emissive || 0x000000, emissiveIntensity: opts.emissiveIntensity ?? 0 });
}
export function metal(color, opts = {}) { return new THREE.MeshStandardMaterial({ color, roughness: opts.roughness ?? 0.38, metalness: 0.65 }); }

/* ------------------------------------------------------------------ geometry */
const geoCache = new Map();
/** Rounded box (soft bevel on every edge) — the "clay" look depends on this. */
export function roundedBoxGeometry(w, h, d, r = 0.08, seg = 4) {
  const k = [w, h, d, r, seg].join(':');
  if (geoCache.has(k)) return geoCache.get(k);
  r = Math.min(r, w / 2 - 1e-3, h / 2 - 1e-3, d / 2 - 1e-3);
  const s = new THREE.Shape(), x = -w / 2 + r, y = -h / 2 + r, iw = w - 2 * r, ih = h - 2 * r, cr = Math.min(r * 0.6, iw / 2, ih / 2) || 1e-3;
  s.moveTo(x + cr, y); s.lineTo(x + iw - cr, y); s.quadraticCurveTo(x + iw, y, x + iw, y + cr); s.lineTo(x + iw, y + ih - cr);
  s.quadraticCurveTo(x + iw, y + ih, x + iw - cr, y + ih); s.lineTo(x + cr, y + ih); s.quadraticCurveTo(x, y + ih, x, y + ih - cr); s.lineTo(x, y + cr); s.quadraticCurveTo(x, y, x + cr, y);
  const g = new THREE.ExtrudeGeometry(s, { depth: Math.max(1e-3, d - 2 * r), bevelEnabled: true, bevelThickness: r, bevelSize: r, bevelSegments: seg, curveSegments: 6 });
  g.translate(0, 0, -(d - 2 * r) / 2); g.computeVertexNormals();
  geoCache.set(k, g); return g;
}
export function mesh(geometry, material, parent, pos = [0, 0, 0]) {
  const m = new THREE.Mesh(geometry, material); m.position.set(...pos); m.castShadow = true; m.receiveShadow = true;
  if (parent) parent.add(m); return m;
}
export function box(w, h, d, material, parent, pos, r = 0.08) { return mesh(roundedBoxGeometry(w, h, d, r), material, parent, pos); }

/** Canvas text texture. Module code runs before webfonts finish loading, so the texture is
 * redrawn once the face is ready (the worker awaits document.fonts.ready before capturing). */
export function textTexture(text, { w = 512, h = 256, size = 64, weight = 700, color = '#141821', bg = null, font = 'Inter', align = 'center' } = {}) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d');
  const draw = () => {
    x.clearRect(0, 0, w, h);
    if (bg) { x.fillStyle = bg; x.fillRect(0, 0, w, h); }
    x.fillStyle = color; x.font = `${weight} ${size}px ${font}`; x.textAlign = align; x.textBaseline = 'middle';
    const lines = String(text).split('\n');
    lines.forEach((l, i) => x.fillText(l, align === 'center' ? w / 2 : 24, h / 2 + (i - (lines.length - 1) / 2) * size * 1.15));
  };
  draw();
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  if (document.fonts?.load) document.fonts.load(`${weight} ${size}px ${font}`).then(() => { draw(); tex.needsUpdate = true; }).catch(() => {});
  return tex;
}

/** Labeled card standing on its edge (AIS-style department/feature tile). */
export function labelCard(text, { w = 1.5, h = 0.95, d = 0.16, color = '#f4f2ee', ink = '#141821', size = 54, parent, pos = [0, 0, 0], material } = {}) {
  const g = new THREE.Group(); g.position.set(...pos); if (parent) parent.add(g);
  const body = box(w, h, d, material || clay(color), g, [0, h / 2, 0], Math.min(0.09, d / 2.2));
  const face = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.9, h * 0.8), new THREE.MeshStandardMaterial({ map: textTexture(text, { w: 512, h: Math.round(512 * h / w), size, color: ink }), transparent: true, roughness: 0.8 }));
  face.position.set(0, h / 2, d / 2 + 0.002); g.add(face);
  g.userData = { body, face }; return g;
}

/* ------------------------------------------------------------------ metaphor objects */
export function chair({ color = '#e9e6e1', leg = '#3f4650', parent, pos = [0, 0, 0] } = {}) {
  const g = new THREE.Group(); g.position.set(...pos); if (parent) parent.add(g);
  const seatM = clay(color), legM = metal(leg);
  box(1.0, 0.16, 0.95, seatM, g, [0, 0.82, 0], 0.07);
  box(1.0, 0.95, 0.14, seatM, g, [0, 1.38, -0.42], 0.07);
  for (const [x, z] of [[-0.4, -0.38], [0.4, -0.38], [-0.4, 0.38], [0.4, 0.38]]) mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.78, 10), legM, g, [x, 0.39, z]);
  return g;
}
export function figure({ color = '#34b6cc', parent, pos = [0, 0, 0], scale = 1 } = {}) {
  const g = new THREE.Group(); g.position.set(...pos); g.scale.setScalar(scale); if (parent) parent.add(g);
  const m = gloss(color);
  mesh(new THREE.CapsuleGeometry(0.34, 0.55, 8, 20), m, g, [0, 0.62, 0]);
  mesh(new THREE.SphereGeometry(0.27, 32, 20), m, g, [0, 1.42, 0]);
  return g;
}
export function laptop({ body = '#8d98a3', screen = '#10161d', parent, pos = [0, 0, 0], open = 1 } = {}) {
  const g = new THREE.Group(); g.position.set(...pos); if (parent) parent.add(g);
  box(2.4, 0.1, 1.6, metal(body, { roughness: 0.45 }), g, [0, 0.05, 0], 0.04);
  const lid = new THREE.Group(); lid.position.set(0, 0.1, -0.78); g.add(lid);
  box(2.4, 1.55, 0.07, metal(body, { roughness: 0.45 }), lid, [0, 0.78, 0], 0.03);
  const scr = mesh(new THREE.PlaneGeometry(2.18, 1.34), new THREE.MeshStandardMaterial({ color: screen, roughness: 0.25, emissive: 0x000000 }), lid, [0, 0.8, 0.04]);
  g.userData = { lid, screen: scr, setOpen: p => { lid.rotation.x = lerp(Math.PI / 2 - 0.02, -0.18, p); } };
  g.userData.setOpen(open); return g;
}
/**
 * Live 2D screen for a 3D object: a canvas you redraw from t (with plain Canvas 2D or the
 * creative/kit helpers) used as an unlit, exact-colour texture. This is how real material, UI,
 * a rolling number or a chart goes INSIDE the 3D world instead of floating over it.
 *   const scr = liveScreen((ctx, t, w, h) => { ...draw... }, { w: 540, h: 1170 });
 *   phone({ parent: stage.scene, screen: scr });   // or: laptopObj.userData.screen.material = scr.material
 *   window.__creativeRender = t => { scr.update(t); stage.render(); };
 * draw must be a pure function of t (clear and repaint everything each call).
 */
export function liveScreen(draw, { w = 540, h = 1170, bg = '#0b0f14' } = {}) {
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 8;
  const material = new THREE.MeshBasicMaterial({ map: texture, toneMapped: false });
  const update = t => { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h); } else ctx.clearRect(0, 0, w, h); ctx.save(); draw(ctx, t, w, h); ctx.restore(); texture.needsUpdate = true; };
  update(0);
  return { canvas, ctx, texture, material, update, width: w, height: h, aspect: w / h };
}
/** Screen-first device standing upright: kind 'phone' | 'tablet' | 'panel' (thin floating screen). Pass `screen` from liveScreen(). */
export function phone({ kind = 'phone', height = 2.6, body = '#15181d', screen = null, parent, pos = [0, 0, 0] } = {}) {
  const g = new THREE.Group(); g.position.set(...pos); if (parent) parent.add(g);
  const aspect = screen?.aspect || (kind === 'phone' ? 9 / 19.5 : kind === 'tablet' ? 3 / 4 : 16 / 10);
  const bezel = kind === 'panel' ? 0.03 : height * 0.022, depth = kind === 'panel' ? 0.05 : height * 0.045;
  const sh = height - bezel * 2, sw = sh * aspect, w = sw + bezel * 2;
  const shell = box(w, height, depth, gloss(body, { roughness: 0.32 }), g, [0, height / 2, 0], Math.min(depth / 2.2, kind === 'phone' ? height * 0.05 : 0.04));
  const scr = new THREE.Mesh(new THREE.PlaneGeometry(sw, sh), screen?.material || new THREE.MeshBasicMaterial({ color: '#0b0f14', toneMapped: false }));
  scr.position.set(0, height / 2, depth / 2 + 0.004); g.add(scr);
  g.userData = { shell, screen: scr, size: [w, height, depth] };
  return g;
}
/* ------------------------------------------------------------------ embedded library (CC0) */
/**
 * URL of a file in the embedded visual library (list it with creative_catalog action=resources
 * kind=visual-asset). 'kenney-furniture-kit/laptop' → the .glb; pass an extension for other files.
 * Works with any loader: GLTFLoader, TextureLoader, <img>, fetch.
 */
export const libraryUrl = id => new URL(`../library/${/\.[a-z0-9]+$/i.test(id) ? id : `${id}.glb`}`, import.meta.url).href;
const gltfCache = new Map(), relitCache = new WeakMap();
const relit = m => {
  if (!m?.isMeshBasicMaterial) return m;
  if (!relitCache.has(m)) relitCache.set(m, new THREE.MeshStandardMaterial({ color: m.color, map: m.map, roughness: 0.72, metalness: 0, transparent: m.transparent, opacity: m.opacity, side: m.side, vertexColors: m.vertexColors }));
  return relitCache.get(m);
};
/**
 * Load a 3D model (GLB) from the embedded library into the stage: use top-level await, the renderer
 * waits for the module.   const desk = await loadModel('kenney-furniture-kit/desk', { parent: stage.scene, height: 1.2 });
 * The result is a Group standing on the floor at `pos`, centred in x/z, scaled so its height is
 * `height` (world units) when given. Unlit materials are converted so stage lights and shadows apply.
 * Animated models (characters) expose userData.clips and userData.animate(t, 'walk', { speed, offset,
 * loop, to, mix }) — a pure function of t (to/mix cross-fades into a second clip).
 * `tint` multiplies the model's colours (kits are pastel: tint: '#c9b8a0' deepens them on a light stage).
 * Each call returns an independent instance (the file is fetched once). `url` loads any other GLB.
 */
export async function loadModel(id, { parent, pos = [0, 0, 0], height = null, rotY = 0, relight = true, shadows = true, tint = null, url = null } = {}) {
  const src = url || libraryUrl(id);
  if (!gltfCache.has(src)) gltfCache.set(src, (async () => { const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js'); return new GLTFLoader().loadAsync(src); })());
  const gltf = await gltfCache.get(src), { clone } = await import('three/addons/utils/SkeletonUtils.js');
  const model = clone(gltf.scene), tinted = new Map(), tintColor = tint ? new THREE.Color(tint) : null;
  const paint = m => { if (!tintColor || !m?.color) return m; if (!tinted.has(m)) { const c = m.clone(); c.color.multiply(tintColor); tinted.set(m, c); } return tinted.get(m); };
  model.traverse(o => {
    if (!o.isMesh) return;
    o.castShadow = shadows; o.receiveShadow = shadows; if (o.isSkinnedMesh) o.frustumCulled = false;
    const fix = m => paint(relight ? relit(m) : m);
    o.material = Array.isArray(o.material) ? o.material.map(fix) : fix(o.material);
  });
  const g = new THREE.Group(); g.add(model);
  const b = new THREE.Box3().setFromObject(model), size = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3());
  const k = height ? height / Math.max(1e-6, size.y) : 1;
  model.scale.multiplyScalar(k); model.position.set(model.position.x * k - c.x * k, model.position.y * k - b.min.y * k, model.position.z * k - c.z * k);
  g.position.set(...pos); g.rotation.y = rotY; if (parent) parent.add(g);
  const clips = gltf.animations || [], mixer = clips.length ? new THREE.AnimationMixer(model) : null, actions = new Map();
  const animate = (t, name = clips[0]?.name, { speed = 1, offset = 0, loop = true, to = null, mix = 0 } = {}) => {
    if (!mixer) return;
    const set = (n, w) => {
      const clip = clips.find(x => x.name === n); if (!clip) return;
      let a = actions.get(n); if (!a) { a = mixer.clipAction(clip); a.play(); actions.set(n, a); }
      const d = Math.max(1e-6, clip.duration), x = Math.max(0, t * speed + offset);
      a.enabled = true; a.time = loop ? x % d : Math.min(d - 1e-4, x); a.setEffectiveWeight(w);
    };
    for (const a of actions.values()) a.setEffectiveWeight(0);
    set(name, to ? 1 - clamp01(mix) : 1); if (to) set(to, clamp01(mix));
    mixer.update(0);
  };
  g.userData = { model, size: [size.x * k, size.y * k, size.z * k], clips: clips.map(x => x.name), animate };
  return g;
}
/**
 * Image-based lighting and reflections: 'room' (procedural studio, no file) or an HDRI from the
 * library ('polyhaven-hdri/studio_small_08'). Gloss/metal materials stop looking flat. Use top-level
 * await. intensity scales the environment light; background=true also shows it (blur 0..1).
 */
export async function environment(stage, id = 'room', { intensity = 0.6, background = false, blur = 0.4 } = {}) {
  const pmrem = new THREE.PMREMGenerator(stage.renderer); let tex;
  if (id === 'room') { const { RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js'); tex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture; }
  else { const { HDRLoader } = await import('three/addons/loaders/HDRLoader.js'); const hdr = await new HDRLoader().loadAsync(libraryUrl(/\.hdr$/i.test(id) ? id : `${id}_1k.hdr`)); tex = pmrem.fromEquirectangular(hdr).texture; hdr.dispose(); }
  pmrem.dispose();
  stage.scene.environment = tex; stage.scene.environmentIntensity = intensity;
  if (background) { stage.scene.background = tex; stage.scene.backgroundBlurriness = blur; }
  return tex;
}
/**
 * Lens finishing on the 3D render. Depth of field: { focus: distance from the camera in world units,
 * aperture (blur per unit of depth, 0.0008–0.002), maxblur }. Keep the hero sharp by following it each
 * frame: fx.dof.uniforms.focus.value = stage.camera.position.distanceTo(heroPosition).
 * Bloom ({ strength, radius, threshold }) is for DARK stages (palette 'night', emissive screens and
 * lights): on a light stage the whole frame is above the threshold and washes out — do not use it there.
 * Replaces stage.render(). Costs about 2–3x the render time (software GL): reserve it for hero shots.
 */
export async function post(stage, { dof = null, bloom = null } = {}) {
  const [{ EffectComposer }, { RenderPass }, { OutputPass }] = await Promise.all([import('three/addons/postprocessing/EffectComposer.js'), import('three/addons/postprocessing/RenderPass.js'), import('three/addons/postprocessing/OutputPass.js')]);
  const target = new THREE.WebGLRenderTarget(stage.width, stage.height, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(stage.renderer, target); composer.setPixelRatio(1); composer.setSize(stage.width, stage.height);
  composer.addPass(new RenderPass(stage.scene, stage.camera));
  const fx = {};
  if (dof) { const { BokehPass } = await import('three/addons/postprocessing/BokehPass.js'); fx.dof = new BokehPass(stage.scene, stage.camera, { focus: dof.focus ?? 10, aperture: dof.aperture ?? 0.0014, maxblur: dof.maxblur ?? 0.01 }); composer.addPass(fx.dof); }
  if (bloom) { const { UnrealBloomPass } = await import('three/addons/postprocessing/UnrealBloomPass.js'); fx.bloom = new UnrealBloomPass(new THREE.Vector2(stage.width, stage.height), bloom.strength ?? 0.25, bloom.radius ?? 0.5, bloom.threshold ?? 1); composer.addPass(fx.bloom); }
  composer.addPass(new OutputPass());
  stage.composer = composer; stage.fx = fx; stage.render = () => composer.render(0);
  return fx;
}
/** Hub disk (the "core" of a system). */
export function disk({ r = 0.9, h = 0.35, color = '#34b6cc', parent, pos = [0, 0, 0] } = {}) {
  const pts = [new THREE.Vector2(0, 0), new THREE.Vector2(r - 0.06, 0), new THREE.Vector2(r, 0.06), new THREE.Vector2(r, h - 0.06), new THREE.Vector2(r - 0.06, h), new THREE.Vector2(0, h)];
  return mesh(new THREE.LatheGeometry(pts, 64), gloss(color), parent, pos);
}
/** Clay building block with emissive windows that can be lit progressively (0..1). */
export function building({ w = 0.9, h = 2, d = 0.9, color = '#ece9e3', lit = '#ffcf7a', parent, pos = [0, 0, 0], rows, cols = 2 } = {}) {
  const g = new THREE.Group(); g.position.set(...pos); if (parent) parent.add(g);
  box(w, h, d, clay(color), g, [0, h / 2, 0], 0.06);
  rows = rows || Math.max(2, Math.round(h / 0.45));
  const wins = [];
  const geo = new THREE.PlaneGeometry(w * 0.2, 0.18);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const m = new THREE.MeshStandardMaterial({ color: '#2f3640', emissive: new THREE.Color(lit), emissiveIntensity: 0, roughness: 0.4 });
    const p = new THREE.Mesh(geo, m); p.position.set((c - (cols - 1) / 2) * w * 0.36, 0.35 + r * ((h - 0.55) / Math.max(1, rows - 1)) * 0.92, d / 2 + 0.003); g.add(p); wins.push(p);
  }
  g.userData = { windows: wins, setLit: (p, seed = 0) => wins.forEach((m, i) => { const th = (hash(i + seed * 13, 2) + 1) / 2; const on = clamp01((p - th * 0.7) / 0.3); m.material.emissiveIntensity = on * 2.4; m.material.color.set(on > 0.05 ? '#ffd27a' : '#39404a'); }) };
  return g;
}

/** Connector that draws on from a -> b along a soft arc, with a travelling pulse. */
export function connector(a, b, { color = '#34b6cc', radius = 0.035, lift = 0.6, parent, pulse = true } = {}) {
  const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b), M = A.clone().lerp(B, 0.5); M.y += lift;
  const curve = new THREE.QuadraticBezierCurve3(A, M, B);
  const geo = new THREE.TubeGeometry(curve, 64, radius, 10, false);
  const tube = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.4, emissive: new THREE.Color(color), emissiveIntensity: 0.25 }));
  tube.castShadow = true; (parent || null)?.add(tube);
  const total = geo.index.count;
  const dot = new THREE.Mesh(new THREE.SphereGeometry(radius * 2.6, 16, 12), new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: new THREE.Color(color), emissiveIntensity: 1.4 }));
  if (parent) parent.add(dot);
  const api = {
    tube, dot, curve,
    /** draw 0..1 reveals the tube; pulseT (seconds) moves the glow dot when drawn. */
    set(draw, pulseT = 0, period = 1.4) {
      const n = Math.floor(clamp01(draw) * total / 3) * 3; geo.setDrawRange(0, n); tube.visible = n > 0;
      dot.visible = pulse && draw >= 1;
      if (dot.visible) dot.position.copy(curve.getPoint(((pulseT / period) % 1 + 1) % 1));
      else if (draw > 0) { dot.visible = true; dot.position.copy(curve.getPoint(clamp01(draw))); }
    }
  };
  api.set(0); return api;
}

/* ------------------------------------------------------------------ motion */
/** Remember an object's rest pose; all entrances are computed from it (seek-safe). */
export function rest(obj) { obj.userData.rest = { p: obj.position.clone(), r: obj.rotation.clone(), s: obj.scale.clone() }; return obj; }
/**
 * Entrance computed from time. kind: 'drop' (falls and settles with squash), 'rise' (from floor),
 * 'pop' (scale), 'fly' (from `from` offset), 'tilt' (card flips up). Returns progress.
 */
export function enter(obj, t, at, { kind = 'drop', dur = 0.7, from = [0, 3, 0], height = 3 } = {}) {
  const R = obj.userData.rest || rest(obj).userData.rest;
  const p = clamp01((t - at) / dur);
  obj.visible = t >= at - 1e-4;
  obj.position.copy(R.p); obj.rotation.copy(R.r); obj.scale.copy(R.s);
  if (!obj.visible) return 0;
  if (kind === 'drop') {
    const fall = ease.inCubic(clamp01(p / 0.55));
    obj.position.y = R.p.y + height * (1 - fall);
    const land = clamp01((p - 0.55) / 0.45), sq = Math.sin(land * Math.PI) * 0.12 * (1 - land);
    obj.scale.set(R.s.x * (1 + sq), R.s.y * (1 - sq * 1.4), R.s.z * (1 + sq));
    obj.rotation.z = R.r.z + (1 - fall) * 0.25 * hash(obj.id);
  } else if (kind === 'rise') {
    const e = ease.outBack(p, 1.2); obj.position.y = R.p.y - 1.2 * (1 - e); obj.scale.setScalar(R.s.x * Math.max(0.001, lerp(0.6, 1, ease.outCubic(p))));
  } else if (kind === 'pop') {
    obj.scale.copy(R.s).multiplyScalar(Math.max(0.001, ease.outBack(p, 1.7)));
  } else if (kind === 'fly') {
    const e = ease.outExpo(p); obj.position.set(R.p.x + from[0] * (1 - e), R.p.y + from[1] * (1 - e), R.p.z + from[2] * (1 - e));
    obj.rotation.y = R.r.y + (1 - e) * 0.6;
  } else if (kind === 'tilt') {
    obj.rotation.x = R.r.x - (Math.PI / 2) * (1 - ease.settle(p));
  }
  return p;
}
/** Exit to `to` offset with fade-by-scale (no opacity sorting artifacts). */
export function leave(obj, t, at, { dur = 0.45, to = [0, 0, 0], shrink = true } = {}) {
  if (t < at) return 0; const p = ease.inCubic(clamp01((t - at) / dur));
  obj.position.x += to[0] * p; obj.position.y += to[1] * p; obj.position.z += to[2] * p;
  if (shrink) obj.scale.multiplyScalar(Math.max(0.001, 1 - p));
  obj.visible = p < 1; return p;
}
/** Idle float for "nothing is ever frozen". */
export function float(obj, t, { amp = 0.06, speed = 1, k = 0 } = {}) { obj.position.y += Math.sin(t * speed * 2 + k) * amp; obj.rotation.y += Math.sin(t * speed * 1.3 + k) * amp * 0.6; }

/**
 * Keyframed camera rig. keys: [{ t, pos:[x,y,z], look:[x,y,z], fov? }]. Between keys it eases
 * (inOutCubic by default); on top it adds a small deterministic handheld drift.
 */
export function cameraRig(camera, keys, { drift: amp = 0.06, easing = ease.inOutCubic } = {}) {
  const initialFov = camera.fov;
  let lastFov = initialFov;
  const K = keys.slice().sort((a, b) => a.t - b.t).map(key => {
    lastFov = Number.isFinite(key.fov) ? Math.max(5, Math.min(150, key.fov)) : lastFov;
    return { ...key, fov: lastFov };
  });
  if (!K.length) throw new Error('cameraRig requires at least one pose');
  const v = (a, b, p) => [lerp(a[0], b[0], p), lerp(a[1], b[1], p), lerp(a[2], b[2], p)];
  const curve = (name, u) => {
    if (name === 'linear') return u;
    if (name === 'hold') return u < 1 ? 0 : 1;
    if (name === 'ease-in') return u * u * u;
    if (name === 'ease-out') return 1 - (1 - u) ** 3;
    return easing(u);
  };
  return t => {
    let a = K[0], b = K[0];
    for (let i = 0; i < K.length; i++) { if (K[i].t <= t) a = K[i]; if (K[i].t >= t) { b = K[i]; break; } b = K[i]; }
    const p = a === b ? 0 : curve(a.easing, clamp01((t - a.t) / (b.t - a.t)));
    const pos = v(a.pos, b.pos, p), look = v(a.look, b.look, p);
    camera.position.set(pos[0] + drift(t, amp, 0.4, 1), pos[1] + drift(t, amp * 0.7, 0.33, 2), pos[2] + drift(t, amp, 0.29, 3));
    const fov = lerp(a.fov, b.fov, p);
    if (Math.abs(camera.fov - fov) > 1e-4) { camera.fov = fov; camera.updateProjectionMatrix(); }
    camera.lookAt(look[0], look[1], look[2]);
    const roll = lerp(a.roll || 0, b.roll || 0, p);
    if (roll) camera.rotateZ(roll * Math.PI / 180);
    const targetDistance = Math.hypot(camera.position.x - look[0], camera.position.y - look[1], camera.position.z - look[2]);
    const focus = Math.max(0.1, lerp(a.focus ?? targetDistance, b.focus ?? a.focus ?? targetDistance, p));
    return { position: pos, target: look, fov, focus, roll };
  };
}

/** A serializable Creative Engine parameter. Run the returned seek function before rendering. */
export function directorCamera(stage, spec = {}, { targetObject, dof } = {}) {
  const camera = stage.camera;
  const lensFov = Number(spec.focalLength) > 0
    ? Math.atan(camera.getFilmHeight() / (2 * Number(spec.focalLength))) * 360 / Math.PI : undefined;
  const keys = globalThis.CSDirectorCamera.stageKeys({ ...spec, fov: spec.fov ?? lensFov }, {
    pos: camera.position.toArray(), look: [0, 0.6, 0], fov: camera.fov
  });
  const advance = cameraRig(camera, keys, { drift: spec.drift ?? 0 });
  const target = new stage.THREE.Vector3();
  return t => {
    const pose = advance(t);
    if (targetObject) {
      targetObject.getWorldPosition(target);
      camera.lookAt(target);
      if (pose.roll) camera.rotateZ(pose.roll * Math.PI / 180);
      pose.focus = camera.position.distanceTo(target);
    }
    const uniforms = dof?.uniforms || dof?.materialBokeh?.uniforms;
    if (uniforms?.focus) uniforms.focus.value = pose.focus;
    return pose;
  };
}

/* ------------------------------------------------------------------ DOM type */
/**
 * Headline with word-synced emphasis (AIS/Herk grammar): words fade from muted to ink at their
 * spoken time; `accent` words take the palette accent. words: [{ text, at, accent? }].
 */
export function headline(el, words, { ink = '#141821', muted = 'rgba(20,24,33,.28)', accent = '#1f8fa6', enter = 0, rise = 26 } = {}) {
  el.innerHTML = words.map((w, i) => `<span data-i="${i}" style="display:inline-block;white-space:pre;will-change:transform">${w.text}${i < words.length - 1 ? ' ' : ''}</span>`).join('');
  const spans = [...el.querySelectorAll('span')];
  return t => {
    const a = win(t, enter, 0.45, ease.outCubic);
    el.style.opacity = String(a); el.style.transform = `translateY(${(1 - a) * rise}px)`;
    spans.forEach((s, i) => { const w = words[i]; const on = win(t, w.at ?? enter, 0.18, ease.outCubic); s.style.color = on > 0.5 ? (w.accent ? accent : ink) : muted; s.style.transform = `translateY(${(1 - on) * 6}px)`; });
  };
}
/** Deterministic typewriter for UI mocks. */
export function typeText(el, text, t, at, cps = 28, caret = true) {
  const n = Math.max(0, Math.min(text.length, Math.floor((t - at) * cps)));
  el.textContent = text.slice(0, n) + (caret && t >= at && Math.floor(t * 2.2) % 2 === 0 ? '▍' : '');
  return n >= text.length;
}
/** Number ticker for UI mocks (format with fixed decimals). */
export function ticker(from, to, t, at, dur, digits = 1, fn = ease.outQuart) { return (lerp(from, to, win(t, at, dur, fn))).toFixed(digits); }
