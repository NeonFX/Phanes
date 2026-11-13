// Player: preview em tempo real composto com o MESMO compositor da exportação.
// Nenhum MP4 é renderizado para pré-visualizar: vídeos/áudios tocam em elementos de mídia
// sincronizados ao playhead e são desenhados no canvas a cada quadro.
import { state, C, on, emit, h, toast, fmtTime, fps, frameDur, snapFrame, setPlayhead, select, clipById, trackById, primaryClip, mediaUrl, commit, setLocal, animatableOps, clipKind, mediaByName } from './store.js';
import { icon } from './icons.js';

const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const pool = new Map(); // clipId -> { el, mediaName, gain, pan, lastUsed }
const images = new Map(); // mediaName -> HTMLImageElement
let canvas, ctx, frameEl, overlay, stageEl, emptyEl, tcEl, playBtn;
let dirty = true;
let boxes = [];
let audioCtx = null;
let master = null;
let buses = null; // { voice, music, other, duck, analyser, buf } — mesmos barramentos da exportação
let monitorVolume = 1;
let clock = { wall: 0, at: 0 };
let pickMode = null; // { type: 'color'|'region', cb, hint }
const scratch = {};

const env = {
  width: 2, height: 2, maxKeySize: 640, smoothing: 'medium',
  createCanvas: (w, h2) => { const c = document.createElement('canvas'); c.width = w; c.height = h2; return c; },
  scratch: name => {
    let c = scratch[name];
    if (!c || c.width !== env.width || c.height !== env.height) { c = scratch[name] = env.createCanvas(env.width, env.height); }
    return c;
  },
  getFrame: clip => {
    if (!clip.mediaName) return null;
    if (IMAGE_RE.test(clip.mediaName)) {
      const img = getImage(clip.mediaName);
      return img.complete && img.naturalWidth ? { image: img, width: img.naturalWidth, height: img.naturalHeight } : null;
    }
    const entry = pool.get(clip.id);
    const el = entry?.el;
    return el && el.readyState >= 2 && el.videoWidth ? { image: el, width: el.videoWidth, height: el.videoHeight } : null;
  },
  getDims: clip => (clip.mediaWidth && clip.mediaHeight ? { width: clip.mediaWidth, height: clip.mediaHeight } : null)
};

function getImage(name) {
  let img = images.get(name);
  if (!img) {
    img = new Image();
    img.onload = requestRender;
    img.src = mediaUrl(name, false);
    images.set(name, img);
  }
  return img;
}

function ensureAudio() {
  if (audioCtx) return;
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    master = audioCtx.createGain();
    master.gain.value = monitorVolume;
    master.connect(audioCtx.destination);
    // Barramentos iguais aos da exportação: a voz alimenta um analisador que reduz a música (ducking) em tempo real.
    const voice = audioCtx.createGain(), music = audioCtx.createGain(), other = audioCtx.createGain(), duck = audioCtx.createGain();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    voice.connect(master); voice.connect(analyser);
    music.connect(duck).connect(master);
    other.connect(master);
    buses = { voice, music, other, duck, analyser, buf: new Float32Array(analyser.fftSize) };
    for (const entry of pool.values()) connectAudio(entry);
  } catch { audioCtx = null; }
}

function connectAudio(entry) {
  if (!audioCtx || entry.gain) return;
  try {
    const src = audioCtx.createMediaElementSource(entry.el);
    entry.gain = audioCtx.createGain();
    entry.pan = audioCtx.createStereoPanner();
    src.connect(entry.gain).connect(entry.pan);
    entry.busName = null;
    routeEntry(entry, entry.wantBus || 'other');
    entry.el.volume = 1;
  } catch { /* elemento já conectado */ }
}

/** Liga o clipe ao barramento da sua faixa (voz, música ou outros), como no grafo de áudio da exportação. */
function routeEntry(entry, busName) {
  entry.wantBus = busName;
  if (!entry.pan || !buses || entry.busName === busName) return;
  try { entry.pan.disconnect(); } catch {}
  entry.pan.connect(buses[busName] || buses.other);
  entry.busName = busName;
}

const busOf = track => (track?.role === 'music' ? 'music' : track?.role === 'voice' || (track && track.type !== 'audio') ? 'voice' : 'other');

/** Ducking no preview: mede o nível da voz e aplica na música a mesma redução configurada para a exportação. */
function updateDucking() {
  if (!buses) return;
  const duck = state.timeline?.settings?.audioDucking;
  let target = 1;
  let tau = 0.12;
  if (duck?.enabled && state.playing) {
    buses.analyser.getFloatTimeDomainData(buses.buf);
    let sum = 0;
    for (let i = 0; i < buses.buf.length; i++) sum += buses.buf[i] * buses.buf[i];
    const db = 20 * Math.log10(Math.sqrt(sum / buses.buf.length) + 1e-7);
    const threshold = Number(duck.thresholdDb) || -24;
    const maxRed = Math.abs(Number(duck.reductionDb) || 15);
    const ratio = Math.max(2, Math.min(20, maxRed / 1.5));
    const reduction = Math.max(0, (db - threshold) * (1 - 1 / ratio)); // mesma curva do sidechaincompress usado na exportação
    target = Math.pow(10, -reduction / 20);
    tau = (target < buses.duck.gain.value ? Number(duck.attackMs) || 80 : Number(duck.releaseMs) || 350) / 1000 / 3;
  }
  buses.duck.gain.setTargetAtTime(target, audioCtx.currentTime, Math.max(0.01, tau));
}

function ensureElement(clip) {
  let entry = pool.get(clip.id);
  if (entry && entry.mediaName !== clip.mediaName) { disposeEntry(clip.id); entry = null; }
  if (!entry) {
    const isAudio = clip.type === 'audio';
    const el = document.createElement(isAudio ? 'audio' : 'video');
    el.preload = 'auto';
    el.playsInline = true;
    el.src = mediaUrl(clip.mediaName, !isAudio);
    el.addEventListener('seeked', () => { entry.seeking = false; if (entry.pendingSeek !== null) { const t = entry.pendingSeek; entry.pendingSeek = null; seek(entry, t); } requestRender(); });
    el.addEventListener('loadeddata', requestRender);
    el.addEventListener('canplay', requestRender);
    entry = { el, mediaName: clip.mediaName, gain: null, pan: null, lastUsed: 0, seeking: false, pendingSeek: null };
    pool.set(clip.id, entry);
    connectAudio(entry);
  }
  entry.lastUsed = performance.now();
  return entry;
}

function seek(entry, t) {
  if (entry.seeking) { entry.pendingSeek = t; return; }
  if (Math.abs(entry.el.currentTime - t) < 0.012) return;
  entry.seeking = true;
  try { entry.el.currentTime = t; } catch { entry.seeking = false; }
}

function disposeEntry(id) {
  const entry = pool.get(id);
  if (!entry) return;
  try { entry.el.pause(); entry.el.removeAttribute('src'); entry.el.load(); } catch {}
  pool.delete(id);
}

function setGain(entry, gain, pan) {
  const g = Math.max(0, gain);
  if (entry.gain) {
    entry.gain.gain.value = g;
    entry.pan.pan.value = Math.max(-1, Math.min(1, pan || 0));
  } else {
    entry.el.volume = Math.min(1, g * monitorVolume);
  }
}

/** Mantém os elementos de mídia alinhados com o playhead. */
function syncMedia(t) {
  const tl = state.timeline;
  if (!tl) return;
  const needed = new Map();
  for (const L of C.collectLayers(tl, t)) {
    const c = L.clip;
    if (!c.mediaName || c.type === 'text' || c.type === 'caption' || IMAGE_RE.test(c.mediaName)) continue;
    needed.set(c.id, { clip: c, lt: L.localT, gain: 0, tail: L.tail });
  }
  for (const A of C.collectAudible(tl, t)) {
    if (IMAGE_RE.test(A.clip.mediaName)) continue;
    const prev = needed.get(A.clip.id);
    if (prev && !prev.tail) prev.gain = A.gain;
    else if (!prev) needed.set(A.clip.id, { clip: A.clip, lt: A.localT, gain: A.gain, audioOnly: A.clip.type !== 'audio' });
  }
  // pré-carrega clipes prestes a entrar para cortes sem engasgo
  for (const c of tl.clips) {
    if (needed.has(c.id) || !c.mediaName || c.type === 'text' || c.type === 'caption' || IMAGE_RE.test(c.mediaName)) continue;
    const ahead = c.start - t;
    if (ahead > 0 && ahead < 1.5) needed.set(c.id, { clip: c, lt: 0, gain: 0, preroll: true });
  }

  for (const [id, n] of needed) {
    const entry = ensureElement(n.clip);
    const el = entry.el;
    // nunca busca além do último quadro (a cauda de uma transição segura o quadro final)
    const maxT = (n.clip.mediaDuration || mediaByName(n.clip.mediaName)?.duration || Infinity) - 0.05;
    const desired = Math.max(0, Math.min(C.sourceTime(n.clip, n.lt), maxT));
    const rate = Math.max(0.0625, Math.min(16, C.speedAt(n.clip, n.clip.duration ? n.lt / n.clip.duration : 0)));
    routeEntry(entry, busOf(trackById(n.clip.trackId)));
    setGain(entry, state.playing ? n.gain : 0, n.clip.audio?.pan);
    if (!state.playing || n.preroll || n.clip.freeze) {
      if (!el.paused) el.pause();
      seek(entry, desired);
    } else {
      if (el.playbackRate !== rate) el.playbackRate = rate;
      if (el.paused) {
        if (Math.abs(el.currentTime - desired) > 0.06) { try { el.currentTime = desired; } catch {} }
        if (!el.ended) el.play().catch(() => {});
      } else if (Math.abs(el.currentTime - desired) > 0.28 * Math.max(1, rate)) {
        try { el.currentTime = desired; } catch {}
      }
    }
  }
  const now = performance.now();
  for (const [id, entry] of pool) {
    if (needed.has(id)) continue;
    if (!entry.el.paused) entry.el.pause();
    setGain(entry, 0, 0);
    if (!clipById(id) || (pool.size > 10 && now - entry.lastUsed > 8000)) disposeEntry(id);
  }
  updateDucking();
}

export function requestRender() { dirty = true; }

let lastTick = 0;
function loop() {
  requestAnimationFrame(loop);
  tick();
}
// Se a aba estiver em segundo plano o rAF para; um temporizador mantém preview e áudio andando.
setInterval(() => { if (performance.now() - lastTick > 200) tick(); }, 100);
function tick() {
  lastTick = performance.now();
  const tl = state.timeline;
  if (!tl || !canvas) return;
  if (state.playing) {
    const t = clock.at + (performance.now() - clock.wall) / 1000;
    if (t >= tl.duration) {
      state.playing = false;
      setPlayhead(tl.duration, { fromPlayer: true });
      emit('playstate');
    } else {
      state.playhead = t;
      emit('playhead', { fromPlayer: true, playing: true });
    }
    dirty = true;
  }
  if (!dirty) return;
  dirty = false;
  syncMedia(state.playhead);
  boxes = C.renderFrame(ctx, tl, state.playhead, env);
  drawOverlay();
  if (tcEl) tcEl.innerHTML = `<b>${fmtTime(state.playhead, fps())}</b> / ${fmtTime(tl.duration, fps())}`;
}

export function play() {
  const tl = state.timeline;
  if (!tl || !tl.duration) return;
  ensureAudio();
  audioCtx?.resume?.();
  if (state.playhead >= tl.duration - 0.02) state.playhead = 0;
  clock = { wall: performance.now(), at: state.playhead };
  state.playing = true;
  emit('playstate');
  requestRender();
}
export function pause() {
  if (!state.playing) return;
  state.playing = false;
  setPlayhead(snapFrame(state.playhead), { fromPlayer: true });
  emit('playstate');
  requestRender();
}
export const togglePlay = () => (state.playing ? pause() : play());
export function stepFrame(n) {
  pause();
  setPlayhead(snapFrame(state.playhead + n * frameDur()));
}

/* ---------- Layout do palco ---------- */

function layoutStage() {
  const tl = state.timeline;
  if (!tl || !stageEl) return;
  const pad = 18;
  const aw = Math.max(40, stageEl.clientWidth - pad * 2);
  const ah = Math.max(40, stageEl.clientHeight - pad * 2);
  const ratio = tl.settings.width / tl.settings.height;
  let w = aw;
  let hgt = w / ratio;
  if (hgt > ah) { hgt = ah; w = hgt * ratio; }
  frameEl.style.width = `${Math.round(w)}px`;
  frameEl.style.height = `${Math.round(hgt)}px`;
  const q = { auto: Math.min(1.5, window.devicePixelRatio || 1), high: Math.max(1, window.devicePixelRatio || 1), medium: 0.6, low: 0.35 }[state.quality] || 1;
  let cw = Math.round(w * q);
  if (state.quality === 'auto' && cw > 1280) cw = 1280;
  cw = Math.max(160, Math.min(cw, tl.settings.width));
  canvas.width = cw;
  canvas.height = Math.round(cw / ratio);
  env.width = canvas.width;
  env.height = canvas.height;
  env.smoothing = state.quality === 'low' ? 'low' : 'medium';
  emptyEl.style.display = tl.clips.length ? 'none' : 'grid';
  requestRender();
}

/* ---------- Sobreposição: seleção e transformação direta ---------- */

function projScale() { return frameEl.clientWidth / state.timeline.settings.width; }

function toProject(ev) {
  const r = frameEl.getBoundingClientRect();
  const s = r.width / state.timeline.settings.width;
  return { x: (ev.clientX - r.left) / s, y: (ev.clientY - r.top) / s };
}

function hitTest(pt) {
  for (let i = boxes.length - 1; i >= 0; i--) {
    const b = boxes[i];
    const track = trackById(b.trackId);
    if (track?.locked) continue;
    const a = (-b.rotation * Math.PI) / 180;
    const dx = pt.x - b.cx;
    const dy = pt.y - b.cy;
    const lx = dx * Math.cos(a) - dy * Math.sin(a);
    const ly = dx * Math.sin(a) + dy * Math.cos(a);
    if (Math.abs(lx) <= Math.max(b.w / 2, 12) && Math.abs(ly) <= Math.max(b.h / 2, 12)) return b;
  }
  return null;
}

let selBox = null;
let guideV = null;
let guideH = null;

function drawOverlay() {
  if (!overlay) return;
  const clip = primaryClip();
  const box = clip && state.selection.size === 1 ? boxes.find(b => b.clipId === clip.id) : null;
  if (!box || state.playing || pickMode) { selBox.style.display = 'none'; return; }
  const s = projScale();
  selBox.style.display = 'block';
  selBox.style.width = `${box.w * s}px`;
  selBox.style.height = `${box.h * s}px`;
  selBox.style.left = `${(box.cx - box.w / 2) * s}px`;
  selBox.style.top = `${(box.cy - box.h / 2) * s}px`;
  selBox.style.transform = `rotate(${box.rotation}deg)`;
}

function bindOverlay() {
  let drag = null;
  let pickStart = null;
  let pickRect = null;

  overlay.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || !state.timeline) return;
    const pt = toProject(ev);
    if (pickMode) {
      if (pickMode.type === 'color') {
        const r = canvas.getBoundingClientRect();
        const px = ctx.getImageData(Math.floor(((ev.clientX - r.left) / r.width) * canvas.width), Math.floor(((ev.clientY - r.top) / r.height) * canvas.height), 1, 1).data;
        const hex = '#' + [px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, '0')).join('');
        const cb = pickMode.cb;
        endPick();
        cb(hex);
      } else {
        pickStart = pt;
        pickRect = h('div', { class: 'pick-rect' });
        overlay.append(pickRect);
        overlay.setPointerCapture(ev.pointerId);
      }
      return;
    }
    if (state.playing) pause();
    const handle = ev.target.closest('.hd, .rot');
    let clip = primaryClip();
    let box = clip ? boxes.find(b => b.clipId === clip.id) : null;
    let mode = 'move';
    if (handle && box) mode = handle.classList.contains('rot') ? 'rotate' : 'scale';
    else {
      const hit = hitTest(pt);
      if (!hit) { select([]); return; }
      if (!state.selection.has(hit.clipId) || state.selection.size > 1) select(hit.clipId);
      clip = clipById(hit.clipId);
      box = hit;
    }
    if (!clip || trackById(clip.trackId)?.locked) return;
    overlay.setPointerCapture(ev.pointerId);
    state.busy = true;
    drag = {
      mode, clip, start: pt, moved: false,
      x0: C.prop(clip, 'x', state.playhead - clip.start), y0: C.prop(clip, 'y', state.playhead - clip.start),
      s0: C.prop(clip, 'scale', state.playhead - clip.start), r0: C.prop(clip, 'rotation', state.playhead - clip.start),
      cx: box.cx, cy: box.cy,
      d0: Math.hypot(pt.x - box.cx, pt.y - box.cy) || 1,
      a0: Math.atan2(pt.y - box.cy, pt.x - box.cx)
    };
  });

  overlay.addEventListener('pointermove', ev => {
    const pt = toProject(ev);
    if (pickStart && pickRect) {
      const s = projScale();
      pickRect.style.left = `${Math.min(pt.x, pickStart.x) * s}px`;
      pickRect.style.top = `${Math.min(pt.y, pickStart.y) * s}px`;
      pickRect.style.width = `${Math.abs(pt.x - pickStart.x) * s}px`;
      pickRect.style.height = `${Math.abs(pt.y - pickStart.y) * s}px`;
      return;
    }
    if (!drag) return;
    const { clip } = drag;
    const dx = pt.x - drag.start.x;
    const dy = pt.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) * projScale() < 3) return;
    drag.moved = true;
    if (drag.mode === 'move') {
      let nx = drag.x0 + dx;
      let ny = drag.y0 + dy;
      const thr = 9 / projScale();
      const snapX = !ev.altKey && Math.abs(nx) < thr;
      const snapY = !ev.altKey && Math.abs(ny) < thr;
      if (snapX) nx = 0;
      if (snapY) ny = 0;
      if (ev.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) ny = drag.y0; else nx = drag.x0; }
      guideV.style.display = snapX ? 'block' : 'none';
      guideH.style.display = snapY ? 'block' : 'none';
      setLocal(clip, 'x', Math.round(nx));
      setLocal(clip, 'y', Math.round(ny));
    } else if (drag.mode === 'scale') {
      const d = Math.hypot(pt.x - drag.cx, pt.y - drag.cy);
      setLocal(clip, 'scale', Math.max(0.02, Math.round(drag.s0 * (d / drag.d0) * 1000) / 1000));
    } else {
      let ang = drag.r0 + ((Math.atan2(pt.y - drag.cy, pt.x - drag.cx) - drag.a0) * 180) / Math.PI;
      if (!ev.altKey) { const near = Math.round(ang / 45) * 45; if (Math.abs(ang - near) < 3) ang = near; }
      setLocal(clip, 'rotation', Math.round(ang * 10) / 10);
    }
    requestRender();
    emit('livechange', { clipId: clip.id });
  });

  const finish = ev => {
    if (pickStart) {
      const pt = toProject(ev);
      const region = { x: Math.min(pt.x, pickStart.x), y: Math.min(pt.y, pickStart.y), w: Math.abs(pt.x - pickStart.x), h: Math.abs(pt.y - pickStart.y) };
      pickRect?.remove();
      pickRect = null;
      pickStart = null;
      const cb = pickMode?.cb;
      endPick();
      if (cb && region.w > 8 && region.h > 8) cb(region);
      else toast('Arraste para desenhar a região', true);
      return;
    }
    if (!drag) return;
    guideV.style.display = guideH.style.display = 'none';
    state.busy = false;
    const d = drag;
    drag = null;
    if (!d.moved) return;
    const props = d.mode === 'move' ? ['x', 'y'] : d.mode === 'scale' ? ['scale'] : ['rotation'];
    commit(animatableOps(d.clip, props), { move: 'Mover no canvas', scale: 'Redimensionar', rotate: 'Girar' }[d.mode]);
  };
  overlay.addEventListener('pointerup', finish);
  overlay.addEventListener('pointercancel', finish);
  overlay.addEventListener('dblclick', ev => {
    const hit = hitTest(toProject(ev));
    if (hit && hit.isText) emit('focus-text', { clipId: hit.clipId });
  });
}

function endPick() {
  pickMode = null;
  overlay.classList.remove('pick');
  stageEl.querySelector('.pick-hint')?.remove();
  requestRender();
}

/** Pede ao usuário uma cor (clique) ou uma região (arraste) diretamente no preview. */
export function startPick(type, hint, cb) {
  pause();
  pickMode = { type, cb };
  overlay.classList.add('pick');
  stageEl.querySelector('.pick-hint')?.remove();
  stageEl.append(h('div', { class: 'pick-hint' }, hint, ' ', h('button', { class: 'btn sm ghost', onclick: endPick }, 'Cancelar')));
  requestRender();
}

/** Converte uma região em coordenadas do projeto para coordenadas normalizadas do quadro de um clipe. */
export function regionToClip(region, clip) {
  const box = boxes.find(b => b.clipId === clip.id);
  if (!box) return null;
  const left = box.cx - box.w / 2;
  const top = box.cy - box.h / 2;
  const clamp = v => Math.max(0, Math.min(1, v));
  const x = clamp((region.x - left) / box.w);
  const y = clamp((region.y - top) / box.h);
  return { x, y, w: clamp((region.x + region.w - left) / box.w) - x, h: clamp((region.y + region.h - top) / box.h) - y };
}

export const visibleBoxes = () => boxes;

/* ---------- Montagem ---------- */

export function mountPlayer(root) {
  canvas = h('canvas');
  ctx = canvas.getContext('2d', { willReadFrequently: false });
  selBox = h('div', { class: 'sel-box', style: { display: 'none' } },
    h('div', { class: 'rot', title: 'Girar' }), h('div', { class: 'hd nw' }), h('div', { class: 'hd ne' }), h('div', { class: 'hd sw' }), h('div', { class: 'hd se' }));
  guideV = h('div', { class: 'guide v', style: { display: 'none' } });
  guideH = h('div', { class: 'guide h', style: { display: 'none' } });
  overlay = h('div', { class: 'overlay' }, guideV, guideH, selBox);
  frameEl = h('div', { class: 'frame' }, canvas, overlay);
  emptyEl = h('div', { class: 'stage-empty' }, h('div', {}, h('div', { html: icon('film', 34) }), h('div', { style: { marginTop: '8px' } }, 'Arraste mídias para a timeline para começar')));
  stageEl = h('div', { class: 'stage' }, frameEl, emptyEl);

  playBtn = h('button', { class: 'play-btn', title: 'Reproduzir / pausar (Espaço)', onclick: togglePlay, html: icon('play') });
  tcEl = h('div', { class: 'tc' });
  const aspect = h('select', { title: 'Proporção do vídeo', onchange: e => commit({ type: 'setSettings', aspectRatio: e.target.value }, `Proporção ${e.target.value}`) },
    ['16:9', '9:16', '1:1'].map(v => h('option', { value: v }, v)));
  const quality = h('select', { title: 'Qualidade do preview', onchange: e => { state.quality = e.target.value; localStorage.setItem('cs.editor.quality', state.quality); layoutStage(); } },
    [['auto', 'Preview: Auto'], ['high', 'Alta'], ['medium', 'Média'], ['low', 'Baixa']].map(([v, l]) => h('option', { value: v }, l)));
  state.quality = localStorage.getItem('cs.editor.quality') || 'auto';
  quality.value = state.quality;
  const vol = h('input', { type: 'range', class: 'vol', min: 0, max: 1, step: 0.01, value: 1, title: 'Volume de monitoramento', oninput: e => { monitorVolume = +e.target.value; if (master) master.gain.value = monitorVolume; requestRender(); } });
  const transport = h('div', { class: 'transport' },
    tcEl, h('div', { class: 'sp' }),
    h('button', { class: 'ib', title: 'Quadro anterior (←)', onclick: () => stepFrame(-1), html: icon('prev') }),
    playBtn,
    h('button', { class: 'ib', title: 'Próximo quadro (→)', onclick: () => stepFrame(1), html: icon('next') }),
    h('div', { class: 'sp' }),
    h('span', { class: 'muted', html: icon('vol', 14) }), vol, aspect, quality,
    h('button', { class: 'ib', title: 'Visualização ampliada (F)', onclick: () => emit('toggle-full'), html: icon('expand') })
  );
  root.append(stageEl, transport);

  bindOverlay();
  new ResizeObserver(layoutStage).observe(stageEl);
  on('timeline', () => { aspect.value = state.timeline.settings.aspectRatio; layoutStage(); });
  on('selection', requestRender);
  on('playhead', d => { if (!d?.playing) { if (state.playing && !d?.fromPlayer) clock = { wall: performance.now(), at: state.playhead }; requestRender(); } });
  on('playstate', () => { playBtn.innerHTML = icon(state.playing ? 'pause' : 'play'); });
  on('livechange', requestRender);
  on('project', () => { for (const id of [...pool.keys()]) disposeEntry(id); images.clear(); });
  requestAnimationFrame(loop);
}
