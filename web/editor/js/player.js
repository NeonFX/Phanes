// Player: preview em tempo real composto com o MESMO compositor da exportação.
// Nenhum MP4 é renderizado para pré-visualizar: vídeos/áudios tocam em elementos de mídia
// sincronizados ao playhead e são desenhados no canvas a cada quadro.
import { state, C, on, emit, h, toast, fmtTime, parseTime, fps, frameDur, snapFrame, setPlayhead, select, clipById, trackById, primaryClip, mediaUrl, apiUrl, resolveApiOrigin, commit, commitSoon, flushDebounced, sendRaw, setLocal, animatableOps, clipKind, mediaByName, api, refreshMedias } from './store.js';
import { icon } from './icons.js';
import { mountGuides } from './safe-guides.js';
import { buildVoiceNodes, configureLimiter, configureDuckingFilter, computeDuckingFrame } from './audio-chain.js';
import { cleanSource, audioBypassed } from './clean-audio.js';
import { lutFrame, setLutReadyHandler } from './lut-gl.js';
import { stabSource } from './stabilize.js';
import * as MS from './motion-studio.js';

const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const pool = new Map(); // clipId -> { el, mediaName, node, srcGain, fxInput, denoisedEl, denoisedNode, denoisedGain, gain, pan, lastUsed, freezeSnap }
const images = new Map(); // mediaName -> HTMLImageElement
const lutCache = new Map(); // lutId -> ParsedLut | 'loading' | 'error'
let canvas, ctx, frameEl, overlay, stageEl, emptyEl, tcEl, tcCur, tcDur, playBtn, zoomSel;
let dirty = true;
let boxes = [];
let audioCtx = null;
let master = null;
let limiter = null; // { comp, trim, key }: teto do master igual ao da exportação
let buses = null; // { voice, music, other, duck, duckEq, analyser, buf } — mesmos barramentos da exportação
let monitorVolume = 1;
let monitorMuted = false;
let clock = { wall: 0, at: 0 };
let shuttleRate = 1; // J/K/L: 1 = normal; 2/4/8 acelera; negativo toca para trás
let pickMode = null; // { type: 'color'|'region'|'points', cb, hint, clipId }
let panX = 0, panY = 0;
let colorCompare = { clipId: null, mode: 'off', splitX: 0.5 };
let scopeSampleCanvas = null;
let scopeSampleCtx = null;
let qualityStatus;
let picture = null;
let previewWidth = 2, previewHeight = 2;
let playbackScale = 1;
let frameCost = 0;
let playbackSamples = 0;
let resizePreview = false;
const scratch = {};

function fetchLutAsync(id) {
  if (!state.projectId || !id || lutCache.has(id)) return;
  const pid = state.projectId;
  lutCache.set(id, 'loading');
  resolveApiOrigin()
    .then(() => fetch(apiUrl(`/projects/${encodeURIComponent(pid)}/luts/${encodeURIComponent(id)}/cube`), { cache: 'no-store' }))
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
    .then(text => {
      if (state.projectId !== pid) return;
      const cp = window.CSColorPipeline;
      if (cp) {
        lutCache.set(id, cp.parseCube(text, { name: id }));
        if (lutCache.size > 24) {
          const oldest = [...lutCache].find(([key, value]) => key !== id && value !== 'loading');
          if (oldest) lutCache.delete(oldest[0]);
        }
        requestRender();
      }
    })
    .catch(() => { if (state.projectId === pid) { lutCache.set(id, 'error'); requestRender(); } });
}

const env = {
  width: 2, height: 2, maxKeySize: 640, smoothing: 'medium', interactive: false,
  qualityReport: { reduced: false },
  bypassColorClipId: null, compareSplitClipId: null, compareSplitX: 0.5,
  createCanvas: (w, h2) => { const c = document.createElement('canvas'); c.width = w; c.height = h2; return c; },
  scratch: name => {
    let c = scratch[name];
    if (!c || c.width !== env.width || c.height !== env.height) {
      c = scratch[name] = env.createCanvas(env.width, env.height);
      if (name === 'iso' || name === 'adjWork') {
        try { c.getContext('2d', { willReadFrequently: true }); } catch {}
      }
    }
    return c;
  },
  getLut: id => {
    if (!id) return null;
    const cp = window.CSColorPipeline;
    if (String(id).startsWith('builtin:')) return cp ? cp.getBuiltInLut(id) : null;
    const v = lutCache.get(id);
    if (v && v !== 'loading' && v !== 'error') return v;
    if (!v) fetchLutAsync(id);
    return null;
  },
  // LUT de cor (color.lut) entra aqui, no quadro de origem, como no decodificador da exportação
  getFrame: clip => env.bypassColorClipId === clip.id ? rawFrame(clip) : lutFrame(clip, rawFrame(clip)),
  getDims: clip => (clip.mediaWidth && clip.mediaHeight ? { width: clip.mediaWidth, height: clip.mediaHeight } : null)
};

function rawFrame(clip) {
    if (!clip.mediaName) return null;
    if (IMAGE_RE.test(clip.mediaName)) {
      const img = getImage(clip.mediaName);
      return img.complete && img.naturalWidth ? { image: img, width: img.naturalWidth, height: img.naturalHeight } : null;
    }
    const entry = pool.get(clip.id);
    if (clip.freeze && clip.audio?.playDuringFreeze && entry?.freezeSnap && entry.freezeSnap.inPoint === clip.inPoint) {
      return { image: entry.freezeSnap.canvas, width: entry.freezeSnap.width, height: entry.freezeSnap.height };
    }
    const el = entry?.el;
    return el && !el.seeking && el.readyState >= 2 && el.videoWidth ? { image: el, width: el.videoWidth, height: el.videoHeight } : null;
}
setLutReadyHandler(() => requestRender());

function getImage(name) {
  let img = images.get(name);
  if (!img) {
    img = new Image();
    img.onload = img.onerror = requestRender;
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
    master.gain.value = monitorMuted ? 0 : monitorVolume;
    // limitador do master: o mesmo teto da proteção de clipping da exportação (alimiter)
    limiter = { comp: audioCtx.createDynamicsCompressor(), trim: audioCtx.createGain(), key: null };
    master.connect(limiter.comp).connect(limiter.trim).connect(audioCtx.destination);
    updateMasterLimiter();
    // Barramentos iguais aos da exportação: a voz alimenta um analisador que reduz a música (broadband / dynamic-eq / hybrid).
    const voice = audioCtx.createGain(), music = audioCtx.createGain(), other = audioCtx.createGain(), duck = audioCtx.createGain();
    const duckEq = audioCtx.createBiquadFilter();
    configureDuckingFilter(duckEq, C.duckingSpec ? C.duckingSpec(state.timeline?.settings?.audioDucking) : {});
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    // soma dos barramentos antes do volume de monitoramento: é o que o mixer mede (nível e loudness da mixagem)
    const mix = audioCtx.createGain();
    mix.connect(master);
    voice.connect(mix); voice.connect(analyser);
    music.connect(duckEq).connect(duck).connect(mix);
    other.connect(mix);
    buses = { voice, music, other, duck, duckEq, analyser, mix, buf: new Float32Array(analyser.fftSize) };
    for (const entry of pool.values()) connectAudio(entry);
  } catch { audioCtx = null; }
}

function connectDenoisedAudio(entry) {
  if (!audioCtx || !entry.denoisedEl || entry.denoisedNode || !entry.fxInput) return;
  try {
    const src = audioCtx.createMediaElementSource(entry.denoisedEl);
    entry.denoisedNode = src;
    entry.denoisedGain = audioCtx.createGain();
    entry.denoisedGain.gain.value = 0;
    src.connect(entry.denoisedGain).connect(entry.fxInput);
    entry.denoisedEl.volume = 1;
  } catch { /* elemento já conectado */ }
}

function connectAudio(entry) {
  if (!audioCtx || entry.gain) return;
  try {
    const src = audioCtx.createMediaElementSource(entry.el);
    entry.node = src;
    entry.srcGain = audioCtx.createGain();
    entry.fxInput = audioCtx.createGain();
    entry.gain = audioCtx.createGain();
    entry.pan = audioCtx.createStereoPanner();
    src.connect(entry.srcGain).connect(entry.fxInput);
    entry.fxInput.connect(entry.gain).connect(entry.pan);
    entry.fx = [];
    entry.voiceKey = '';
    entry.busName = null;
    routeEntry(entry, entry.wantBus || 'other');
    entry.el.volume = 1;
    if (entry.denoisedEl) connectDenoisedAudio(entry);
    if (entry.wantVoice || entry.wantMatch) applyVoiceChain(entry, entry.wantVoice, entry.wantMatch);
  } catch { /* elemento já conectado */ }
}

/**
 * Tratamento de voz do clipe (clip.audio.voice) no preview, com os MESMOS estágios da exportação
 * (C.voiceChain → audio-chain.js). Denoise usa o WAV cacheado do FFmpeg afftdn.
 */
function applyVoiceChain(entry, voice, match) {
  entry.wantVoice = voice || null;
  entry.wantMatch = match || null;
  if (!audioCtx || !entry.fxInput) return;
  // timbre igualado (clip.audio.match): sinos depois do tratamento de voz, como na exportação
  const stages = [...(C.voiceChain ? C.voiceChain(voice) : []), ...(C.matchChain ? C.matchChain(match) : [])];
  const key = JSON.stringify(stages);
  if (key === entry.voiceKey) return;
  entry.voiceKey = key;
  try { entry.fxInput.disconnect(); } catch {}
  for (const n of entry.fx || []) { try { n.disconnect(); } catch {} }
  const { nodes } = buildVoiceNodes(audioCtx, stages);
  entry.fx = nodes;
  if (nodes.length) { entry.fxInput.connect(nodes[0]); nodes[nodes.length - 1].connect(entry.gain); } else entry.fxInput.connect(entry.gain);
}

/** Teto do master igual ao da exportação (proteção de clipping / pico verdadeiro do perfil). */
function updateMasterLimiter() {
  if (!limiter) return;
  const spec = C.masterLimiter ? C.masterLimiter(state.timeline?.settings || {}) : null;
  const key = JSON.stringify(spec);
  if (key === limiter.key) return;
  limiter.key = key;
  configureLimiter(limiter.comp, limiter.trim, spec);
}

/** Liga o clipe ao barramento da sua faixa (voz, música ou outros), como no grafo de áudio da exportação. */
function routeEntry(entry, busName) {
  entry.wantBus = busName;
  if (!entry.pan || !buses || entry.busName === busName) return;
  try { entry.pan.disconnect(); } catch {}
  entry.pan.connect(buses[busName] || buses.other);
  entry.busName = busName;
  entry.meterTrack = null; // o disconnect acima também tirou o medidor da faixa
}

/* ── Mixer: solo de escuta e medidores ──
 * Solo é só monitoração (como o volume de escuta): não entra na timeline nem na exportação.
 * Medidores: cada faixa tem um analisador depois do ganho do clipe (volume, envelope e volume da faixa);
 * o master mede a soma dos barramentos (depois do ducking) com ponderação K, em L e R, para a loudness (BS.1770, sem gate). */
const soloTracks = new Set();
export function isSolo(trackId) { return soloTracks.has(trackId); }
export function setSolo(trackId, on) {
  if (on) soloTracks.add(trackId); else soloTracks.delete(trackId);
  requestRender();
  emit('solo');
}
export function clearSolo() { if (soloTracks.size) { soloTracks.clear(); requestRender(); emit('solo'); } }
const soloBlocks = trackId => soloTracks.size > 0 && !soloTracks.has(trackId);

const trackMeters = new Map(); // trackId -> { analyser, buf }
let masterMeter = null; // { l, r, peakL, peakR, bufL, bufR, pbL, pbR, hist: [{t, ms}] }
function meterFor(trackId) {
  let m = trackMeters.get(trackId);
  if (!m && audioCtx) {
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;
    m = { analyser, buf: new Float32Array(analyser.fftSize) };
    trackMeters.set(trackId, m);
  }
  return m;
}
function routeMeter(entry, trackId) {
  if (!entry.pan || entry.meterTrack === trackId) return;
  const m = meterFor(trackId);
  if (!m) return;
  if (entry.meterTrack) { try { entry.pan.disconnect(trackMeters.get(entry.meterTrack)?.analyser); } catch {} }
  try { entry.pan.connect(m.analyser); entry.meterTrack = trackId; } catch {}
}
function ensureMasterMeter() {
  if (masterMeter || !audioCtx || !buses?.mix) return masterMeter;
  // ponderação K (ITU-R BS.1770): prefiltro de prateleira alta e passa-altas RLB
  const shelf = audioCtx.createBiquadFilter();
  shelf.type = 'highshelf'; shelf.frequency.value = 1681.97; shelf.gain.value = 4;
  const hp = audioCtx.createBiquadFilter();
  hp.type = 'highpass'; hp.frequency.value = 38.14; hp.Q.value = 0.5;
  const split = audioCtx.createChannelSplitter(2), rawSplit = audioCtx.createChannelSplitter(2);
  const mk = () => { const a = audioCtx.createAnalyser(); a.fftSize = 2048; return a; };
  const l = mk(), r = mk(), peakL = mk(), peakR = mk();
  buses.mix.connect(shelf).connect(hp).connect(split);
  split.connect(l, 0); split.connect(r, 1);
  buses.mix.connect(rawSplit);
  rawSplit.connect(peakL, 0); rawSplit.connect(peakR, 1);
  masterMeter = { l, r, peakL, peakR, bufL: new Float32Array(2048), bufR: new Float32Array(2048), pbL: new Float32Array(2048), pbR: new Float32Array(2048), hist: [] };
  return masterMeter;
}
const ms = buf => { let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i]; return s / buf.length; };
const peakOf = buf => { let p = 0; for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > p) p = v; } return p; };
const toDb = v => (v > 1e-7 ? 20 * Math.log10(v) : -Infinity);
/**
 * Leitura dos medidores (chame a cada quadro enquanto o mixer está aberto).
 * tracks: Map trackId → { peakDb, rmsDb }; master: { peakL, peakR, rmsDb, momentary, shortTerm } (LUFS; -Infinity em silêncio).
 */
export function readMeters() {
  if (!audioCtx) ensureAudio();
  const tracks = new Map();
  for (const [id, m] of trackMeters) {
    m.analyser.getFloatTimeDomainData(m.buf);
    tracks.set(id, { peakDb: toDb(peakOf(m.buf)), rmsDb: toDb(Math.sqrt(ms(m.buf))) });
  }
  const M = ensureMasterMeter();
  if (!M) return { tracks, master: null, playing: Boolean(state.playing) };
  M.l.getFloatTimeDomainData(M.bufL); M.r.getFloatTimeDomainData(M.bufR);
  M.peakL.getFloatTimeDomainData(M.pbL); M.peakR.getFloatTimeDomainData(M.pbR);
  const now = performance.now();
  const power = ms(M.bufL) + ms(M.bufR);
  if (state.playing) M.hist.push({ t: now, p: power }); else M.hist.length = 0;
  while (M.hist.length && now - M.hist[0].t > 3000) M.hist.shift();
  const lufs = win => {
    const xs = M.hist.filter(x => now - x.t <= win);
    if (!xs.length) return -Infinity;
    const avg = xs.reduce((s, x) => s + x.p, 0) / xs.length;
    return avg > 1e-10 ? -0.691 + 10 * Math.log10(avg) : -Infinity;
  };
  return {
    tracks,
    master: { peakL: toDb(peakOf(M.pbL)), peakR: toDb(peakOf(M.pbR)), momentary: lufs(400), shortTerm: M.hist.length && now - M.hist[0].t > 1500 ? lufs(3000) : -Infinity },
    playing: Boolean(state.playing)
  };
}

const busOf = track => C.audioBus(track, state.timeline?.settings?.audioDucking);

/** Ducking no preview: mede o nível da voz e aplica broadband, dynamic-eq (peaking) ou hybrid igual à exportação. */
function updateDucking() {
  if (!buses) return;
  const duck = state.timeline?.settings?.audioDucking;
  const spec = C.duckingSpec ? C.duckingSpec(duck) : {
    enabled: Boolean(duck?.enabled), mode: 'broadband',
    thresholdDb: Number(duck?.thresholdDb) || -24,
    broadbandEnabled: true, carveEnabled: false,
    broadbandRatio: Math.max(2, Math.min(20, Math.abs(Number(duck?.reductionDb) || 15) / 1.5)),
    broadbandFloor: Math.pow(10, Number(duck?.minGainDb ?? duck?.reductionDb ?? -15) / 20),
    carveFreqHz: 1200, carveQ: 1.4, carveRatio: 10, carveFloor: 1,
    attackMs: Number(duck?.attackMs) || 80, releaseMs: Number(duck?.releaseMs) || 350
  };
  const now = audioCtx.currentTime;
  if (buses.duckEq) {
    buses.duckEq.frequency.setTargetAtTime(spec.carveFreqHz, now, 0.02);
    buses.duckEq.Q.setTargetAtTime(spec.carveQ, now, 0.02);
  }
  let broadbandGain = 1, carveGainDb = 0, broadbandTau = 0.12, carveTau = 0.12;
  if (spec.enabled && state.playing) {
    buses.analyser.getFloatTimeDomainData(buses.buf);
    ({ broadbandGain, carveGainDb, broadbandTau, carveTau } = computeDuckingFrame(
      buses.buf, spec, buses.duck.gain.value, buses.duckEq ? buses.duckEq.gain.value : 0
    ));
  }
  buses.duck.gain.setTargetAtTime(broadbandGain, now, Math.max(0.01, broadbandTau));
  if (buses.duckEq) buses.duckEq.gain.setTargetAtTime(carveGainDb, now, Math.max(0.01, carveTau));
}

function isVoiceBypassed(clip) {
  return Boolean(clip?.audio?.voice?.bypassPreview || state.voiceBypassClips?.has?.(clip?.id));
}

function denoisedAudioSrc(clip) {
  const v = clip?.audio?.voice;
  if (!v || v.enabled === false) return null;
  const denoise = Number(v.denoise) || 0;
  if (denoise <= 0.01 || !state.projectId || !clip?.mediaName) return null;
  const nr = Math.round(Math.max(0.5, Math.min(24, denoise * 24)) * 10) / 10;
  const nf = Math.round(Math.max(-80, Math.min(-20, Number.isFinite(+v.noiseFloorDb) ? +v.noiseFloorDb : -50)) * 10) / 10;
  return apiUrl(`/projects/${encodeURIComponent(state.projectId)}/audio/denoised?media=${encodeURIComponent(clip.mediaName)}&nr=${nr}&nf=${nf}`);
}

function syncDenoisedSource(entry, wantSrc) {
  if (!wantSrc) {
    clearTimeout(entry.denoisedTimer);
    entry.denoisedTargetSrc = null;
    return;
  }
  if (!entry.denoisedEl) {
    const ael = document.createElement('audio');
    ael.preload = 'auto';
    ael.addEventListener('seeked', () => { entry.denoisedSeeking = false; requestRender(); });
    ael.addEventListener('canplay', requestRender);
    ael.addEventListener('loadeddata', requestRender);
    entry.denoisedEl = ael;
    entry.denoisedTargetSrc = wantSrc;
    entry.denoisedAppliedSrc = wantSrc;
    ael.src = wantSrc;
    connectDenoisedAudio(entry);
    return;
  }
  if (entry.denoisedTargetSrc === wantSrc) return;
  entry.denoisedTargetSrc = wantSrc;
  clearTimeout(entry.denoisedTimer);
  const apply = () => {
    if (!entry.denoisedEl || entry.denoisedAppliedSrc === wantSrc) return;
    const prevT = entry.el?.currentTime || 0;
    entry.denoisedAppliedSrc = wantSrc;
    entry.denoisedEl.src = wantSrc;
    try { entry.denoisedEl.currentTime = prevT; } catch {}
    requestRender();
  };
  if (!entry.denoisedAppliedSrc) apply();
  else entry.denoisedTimer = setTimeout(apply, 250);
}

/** Elemento de mídia do clipe. `src` troca a origem (áudio limpo): vira um <audio> com chave própria. */
function ensureElement(clip, key = clip.id, src = null, vsrc = null) {
  let entry = pool.get(key);
  const want = src || vsrc || null; // src = áudio limpo (vira <audio>); vsrc = vídeo estabilizado
  const isAudio = clip.type === 'audio' || Boolean(src);
  const url = src || vsrc || mediaUrl(clip.mediaName, !isAudio);
  // a URL muda quando o proxy fica pronto: o elemento é refeito para tocar o arquivo leve
  if (entry && (entry.mediaName !== clip.mediaName || (entry.srcOverride || null) !== want || entry.url !== url)) { disposeEntry(key); entry = null; }
  if (!entry) {
    const el = document.createElement(isAudio ? 'audio' : 'video');
    el.preload = 'auto';
    el.playsInline = true;
    el.src = url;
    for (const event of ['loadedmetadata', 'loadeddata', 'canplay', 'seeked', 'error']) el.addEventListener(event, requestRender);
    // quadro de uma busca com o monitor parado: ainda não composto (ver seek)
    if (!isAudio) el.addEventListener('seeked', () => { if (!state.playing && pool.get(key) === entry) entry.seekedAt = performance.now(); });
    // vídeo que estava atrasado no último desenho: redesenha assim que ele apresenta um quadro novo
    if (!isAudio && typeof el.requestVideoFrameCallback === 'function') {
      const onFrame = () => { if (pool.get(key) !== entry) return; if (pendingAtRender) dirty = true; el.requestVideoFrameCallback(onFrame); };
      el.requestVideoFrameCallback(onFrame);
    }
    entry = {
      el, mediaName: clip.mediaName, srcOverride: want, url, node: null, srcGain: null, fxInput: null,
      denoisedEl: null, denoisedNode: null, denoisedGain: null, denoisedTargetSrc: null, denoisedAppliedSrc: null, denoisedTimer: null,
      gain: null, pan: null, lastUsed: 0, denoisedSeeking: false, freezeSnap: null
    };
    pool.set(key, entry);
    connectAudio(entry);
  }
  entry.lastUsed = performance.now();
  return entry;
}

let seekDeferred = false;
function seek(entry, t, tolerance = 0.012) {
  const el = entry.el;
  // loadedmetadata e seeked pedem outro desenho. Nele, a timeline fornece o alvo mais recente.
  if (!el.readyState || el.seeking || Math.abs(el.currentTime - t) < tolerance) return;
  // Arrastando o playhead parado: a busca anterior acabou e o quadro dela ainda não foi para a tela. Compõe esse
  // quadro (aproximado) antes de pedir o próximo; sem isso cada desenho pedia uma posição nova antes de mostrar a
  // que chegou e o monitor congelava até o arrasto parar. Até 250 ms: uma camada que não carrega não segura a busca.
  if (!state.playing && entry.seekedAt && performance.now() - entry.seekedAt < 250) { seekDeferred = true; return; }
  try { el.currentTime = t; } catch {}
}

function syncAudioElement(el, playing, targetTime, rate, loop) {
  if (!el) return;
  if (!playing) {
    if (!el.paused) el.pause();
    if (Math.abs(el.currentTime - targetTime) >= 0.015) {
      try { el.currentTime = targetTime; } catch {}
    }
    return;
  }
  if (el.paused) {
    if (el.playbackRate !== rate) el.playbackRate = rate;
    if (Math.abs(el.currentTime - targetTime) > 0.06) { try { el.currentTime = targetTime; } catch {} }
    if (el.ended && loop) { try { el.currentTime = targetTime; } catch {} }
    if (!el.ended) el.play().catch(() => {});
    return;
  }
  // segue a posição real da imagem: deriva grande → salto; deriva pequena → ajuste suave de andamento
  // (±3 %, inaudível com preservesPitch) para manter a fala colada aos lábios sem cliques de seek
  const drift = el.currentTime - targetTime;
  const ad = Math.abs(drift);
  if (ad > 0.25 * Math.max(1, rate)) {
    try { el.currentTime = targetTime; } catch {}
    el.playbackRate = rate;
  } else if (ad > 0.02) {
    const nudged = rate * (drift > 0 ? 0.97 : 1.03);
    if (Math.abs(el.playbackRate - nudged) > 1e-4) el.playbackRate = nudged;
  } else if (el.playbackRate !== rate) el.playbackRate = rate;
}

/** Tempo de mídia que a imagem está mostrando (o elemento principal), ou o alvo calculado se ele está parado/buscando. */
function pictureTime(entry, fallback) {
  const el = entry.el;
  return el && !el.paused && !el.seeking && el.readyState >= 2 ? el.currentTime : fallback;
}

function disposeEntry(id) {
  const e = pool.get(id);
  if (!e) return;
  clearTimeout(e.denoisedTimer);
  try { e.gain?.disconnect(); } catch {}
  try { e.pan?.disconnect(); } catch {}
  try { e.fxInput?.disconnect(); } catch {}
  try { e.srcGain?.disconnect(); } catch {}
  try { e.denoisedGain?.disconnect(); } catch {}
  try { e.denoisedNode?.disconnect(); } catch {}
  try { e.node?.disconnect(); } catch {}
  e.freezeSnap = null;
  try { e.el.pause(); e.el.removeAttribute('src'); e.el.load(); e.el.remove?.(); } catch {}
  if (e.denoisedEl) {
    try { e.denoisedEl.pause(); e.denoisedEl.removeAttribute('src'); e.denoisedEl.load(); e.denoisedEl.remove?.(); } catch {}
  }
  pool.delete(id);
}

function setGain(entry, gain, pan) {
  const g = Math.max(0, gain);
  if (entry.gain) {
    entry.gain.gain.value = g;
    entry.pan.pan.value = Math.max(-1, Math.min(1, pan || 0));
  } else {
    entry.el.volume = Math.min(1, g * (monitorMuted ? 0 : monitorVolume));
  }
}

/** Mantém os elementos de mídia alinhados com o playhead. */
function syncMedia(t, tl, layers) {
  const needed = new Map();
  for (const L of layers) {
    const c = L.clip;
    // composto: a imagem vem dos clipes de dentro (camadas "nested", mudas); o som do conjunto é a mixagem (collectAudible)
    if (c.compound || !c.mediaName || c.type === 'text' || c.type === 'caption' || IMAGE_RE.test(c.mediaName)) continue;
    needed.set(c.id, { clip: c, lt: L.localT, gain: 0, tail: L.tail });
  }
  for (const A of C.collectAudible(tl, t)) {
    if (IMAGE_RE.test(A.clip.mediaName)) continue;
    const prev = needed.get(A.clip.id);
    if (prev && !prev.tail) prev.gain = A.gain;
    else if (!prev) needed.set(A.clip.id, { clip: A.clip, lt: A.localT, gain: A.gain, audioOnly: A.clip.type !== 'audio' });
  }
  // pré-carrega clipes prestes a entrar para cortes sem engasgo. Parado, com o vídeo do quadro atual ainda buscando, os
  // novos esperam ele aparecer: em clipes curtos eram ~7 vídeos buscando junto com o do quadro (mesmo decodificador).
  const holdPreroll = !state.playing && layers.some(({ clip: c }) => {
    if (c.compound || !c.mediaName || c.type === 'audio' || c.type === 'text' || c.type === 'caption' || IMAGE_RE.test(c.mediaName)) return false;
    const e = pool.get(c.id);
    return !e || (!e.el.error && (e.el.seeking || e.el.readyState < 2));
  });
  for (const c of tl.clips) {
    if (needed.has(c.id) || !c.mediaName || c.type === 'text' || c.type === 'caption' || IMAGE_RE.test(c.mediaName)) continue;
    const ahead = c.start - t;
    if (ahead > 0 && ahead < 1.5 && (!holdPreroll || pool.has(c.id))) {
      needed.set(c.id, { clip: c, lt: 0, gain: 0, preroll: true });
      // o matte da máscara de objeto entra junto, senão o clipe abre alguns quadros sem máscara
      const m = c.objectMask ? C.objectMatteClip(c) : null;
      if (m && !IMAGE_RE.test(m.mediaName)) needed.set(m.id, { clip: m, lt: 0, gain: 0, preroll: true });
    }
  }
  // áudio limpo pronto: o som sai do arquivo derivado (mesmas amostras, mesmo início); a imagem continua no vídeo
  for (const [id, n] of [...needed]) {
    const url = cleanSource(n.clip);
    if (!url) continue;
    needed.set(`${id}~clean`, { ...n, clean: url });
    if (n.clip.type === 'audio') needed.delete(id); else n.gain = 0;
  }

  const clampRate = (v, a, b) => Math.max(a, Math.min(b, v));
  const bypass = audioBypassed();
  // J/K/L: para trás a mídia é buscada quadro a quadro (sem som); para frente acelera junto (som até 2×)
  const rolling = state.playing && shuttleRate > 0;
  const shuttleGain = rolling && shuttleRate <= 2;
  for (const [id, n] of needed) {
    // vídeo estabilizado pronto: a imagem (e o som, se não houver áudio limpo) vem do derivado, que começa em `offset`
    const stab = n.clean ? null : stabSource(n.clip);
    const entry = ensureElement(n.clip, id, n.clean || null, stab?.url || null);
    const el = entry.el;
    const off = stab ? stab.offset : 0;
    el.preservesPitch = n.clip.audio?.preservePitch !== false;
    // nunca busca além do último quadro (a cauda de uma transição segura o quadro final)
    let maxT = (n.clip.mediaDuration || mediaByName(n.clip.mediaName)?.duration || Infinity) - 0.05;
    if (stab) maxT = Math.min(maxT, stab.end - 0.05);
    const desired = Math.max(0, Math.min(C.sourceTime(n.clip, n.lt), maxT) - off);
    const inP = n.clip.inPoint - off;
    const spd = C.instantSpeed?.(n.clip, n.lt)
      ?? (n.clip.speedRamp
        ? C.speedAt(n.clip, n.clip.duration ? n.lt / n.clip.duration : 0)
        : (n.clip.freeze && !n.clip.audio?.playDuringFreeze ? 0 : (Number(n.clip.speed) || 1)));
    const rate = clampRate((spd || 1) * (rolling ? shuttleRate : 1), 0.25, 16);
    if (n.clip.objectMatte) {
      // matte da máscara de objeto: segue o quadro que a imagem do clipe está mostrando (não o relógio da timeline),
      // senão a máscara anda um ou dois quadros atrás do objeto
      setGain(entry, 0, 0);
      const main = pool.get(n.clip.objectMatte), mainClip = needed.get(n.clip.objectMatte)?.clip;
      if (!rolling || n.preroll || n.clip.freeze || !main || !mainClip || main.el.paused) {
        if (!el.paused) el.pause();
        seek(entry, desired);
      } else {
        const want = Math.max(0, Math.min(main.el.currentTime - (mainClip.inPoint - n.clip.inPoint), maxT));
        const drift = el.currentTime - want, ad = Math.abs(drift);
        if (el.paused) {
          seek(entry, want);
          el.playbackRate = rate;
          if (!el.ended) el.play().catch(() => {});
        } else if (ad > 0.12 * Math.max(1, rate)) {
          seek(entry, want);
          el.playbackRate = rate;
        } else if (ad > 0.012) el.playbackRate = rate * (drift > 0 ? 0.9 : 1.1);
        else if (el.playbackRate !== rate) el.playbackRate = rate;
      }
      continue;
    }
    const allowAudio = (!n.clip.freeze || n.clip.audio?.playDuringFreeze)
      && !(n.clip.speedRamp && n.clip.audio?.muteOnSpeedRamp)
      && spd >= 0.25 && spd <= 4;
    routeEntry(entry, busOf(trackById(n.clip.trackId)));
    const bypassed = bypass || isVoiceBypassed(n.clip);
    const wantDenoisedSrc = n.clean || cleanSource(n.clip) ? null : denoisedAudioSrc(n.clip);
    syncDenoisedSource(entry, wantDenoisedSrc);
    applyVoiceChain(entry, bypassed ? null : n.clip.audio?.voice, bypassed ? null : n.clip.audio?.match);
    const denoisedReady = Boolean(
      !bypassed && wantDenoisedSrc && entry.denoisedEl &&
      entry.denoisedAppliedSrc === wantDenoisedSrc && entry.denoisedEl.readyState >= 2 && entry.denoisedGain
    );
    if (entry.srcGain) entry.srcGain.gain.value = denoisedReady ? 0 : 1;
    if (entry.denoisedGain) entry.denoisedGain.gain.value = denoisedReady ? 1 : 0;
    routeMeter(entry, n.clip.trackId);
    setGain(entry, shuttleGain && allowAudio && !soloBlocks(n.clip.trackId) ? n.gain : 0, n.clip.audio?.pan);

    if (n.clip.freeze && n.clip.audio?.playDuringFreeze) {
      if (!el.seeking && el.readyState >= 2 && el.videoWidth && (!entry.freezeSnap || entry.freezeSnap.inPoint !== n.clip.inPoint) && Math.abs(el.currentTime - inP) < 0.08) {
        const fc = env.createCanvas(el.videoWidth, el.videoHeight);
        fc.getContext('2d').drawImage(el, 0, 0, el.videoWidth, el.videoHeight);
        entry.freezeSnap = { inPoint: n.clip.inPoint, canvas: fc, width: el.videoWidth, height: el.videoHeight };
      }
      if (!rolling || n.preroll || !entry.freezeSnap) {
        if (!el.paused) el.pause();
        seek(entry, Math.max(0, Math.min(n.clip.inPoint, maxT) - off));
        syncAudioElement(entry.denoisedEl, false, Math.max(0, Math.min(n.clip.inPoint, maxT)), rate, n.clip.audio?.loop);
      } else {
        const audioDesired = Math.max(0, Math.min(n.clip.inPoint + n.lt * rate, maxT) - off);
        if (el.playbackRate !== rate) el.playbackRate = rate;
        if (el.paused) {
          if (el.ended && n.clip.audio?.loop) seek(entry, desired);
          else seek(entry, audioDesired, 0.06);
          if (!el.ended) el.play().catch(() => {});
        } else if (Math.abs(el.currentTime - audioDesired) > 0.28 * Math.max(1, rate)) {
          seek(entry, audioDesired);
        }
        if (entry.denoisedEl) {
          entry.denoisedEl.preservesPitch = el.preservesPitch;
          syncAudioElement(entry.denoisedEl, allowAudio && denoisedReady, pictureTime(entry, audioDesired) + off, rate, n.clip.audio?.loop);
        }
      }
    } else if (!rolling || n.preroll || n.clip.freeze) {
      if (!el.paused) el.pause();
      seek(entry, desired);
      syncAudioElement(entry.denoisedEl, false, desired + off, rate, n.clip.audio?.loop);
    } else {
      if (el.playbackRate !== rate) el.playbackRate = rate;
      if (el.paused) {
        seek(entry, desired, el.ended && n.clip.audio?.loop ? 0.012 : 0.06);
        if (!el.ended) el.play().catch(() => {});
      } else if (Math.abs(el.currentTime - desired) > 0.28 * Math.max(1, rate)) {
        seek(entry, desired);
      }
      if (entry.denoisedEl) {
        entry.denoisedEl.preservesPitch = el.preservesPitch;
        syncAudioElement(entry.denoisedEl, allowAudio && denoisedReady, pictureTime(entry, desired) + off, rate, n.clip.audio?.loop);
      }
    }
  }
  const now = performance.now();
  for (const [id, entry] of pool) {
    if (needed.has(id)) continue;
    if (!entry.el.paused) entry.el.pause();
    if (entry.denoisedEl && !entry.denoisedEl.paused) entry.denoisedEl.pause();
    setGain(entry, 0, 0);
    // Um elemento que ficou para trás ainda buscando ou carregando disputa o decodificador com o do quadro atual: num
    // scrub rápido sobre clipes curtos (um <video> por clipe) eram ~60 buscando ao mesmo tempo e o quadro exato
    // esperava ~8 s até eles expirarem. Esses saem logo; os que já têm quadro ficam como cache por 8 s (1 s quando já
    // são mais de 24: cada <video> com quadro segura um decodificador e memória da GPU).
    const busy = entry.el.seeking || entry.el.readyState < 2;
    const idle = now - entry.lastUsed;
    if (!clipById(String(id).split('~')[0]) || (busy && idle > 250) || (pool.size > 10 && idle > 8000) || (pool.size > 24 && idle > 1000)) disposeEntry(id);
  }
  updateMasterLimiter();
  updateDucking();
}

export function requestRender() { dirty = true; }

/**
 * Prévia ao aparar: o monitor mostra este instante sem mover o playhead (null volta ao playhead).
 * `tl` é uma cópia da timeline com o corte ainda não enviado (o quadro novo aparece antes de soltar).
 */
let previewTime = null, previewTl = null, previewQuiet = false;
/** `quiet`: prévia de efeito ao passar o mouse; o timecode continua mostrando o playhead. */
export function setPreviewTime(t, tl = null, { quiet = false } = {}) {
  const v = Number.isFinite(t) ? Math.max(0, t) : null;
  const nextTl = v === null ? null : tl;
  if (v === previewTime && nextTl === previewTl) return;
  previewTime = v;
  previewTl = nextTl;
  previewQuiet = v !== null && quiet;
  dirty = true;
}

/**
 * Parado no 1º quadro de um texto selecionado com animação de entrada, o monitor mostra o texto pronto
 * (senão um texto novo aparece como caixa vazia e não dá para editá-lo no monitor). Tocando ou
 * exportando, a animação vale normalmente.
 */
function settleSelectedText(tl) {
  if (state.playing || state.busy || state.selection.size !== 1) return tl;
  const c = primaryClip();
  const anim = c?.animation?.in;
  if (!c || (c.type !== 'text' && c.type !== 'caption') || !anim?.type || anim.type === 'none') return tl;
  if (Math.abs(state.playhead - c.start) >= frameDur() / 2) return tl;
  return { ...tl, clips: tl.clips.map(x => (x === c ? { ...x, animation: { ...x.animation, in: null } } : x)) };
}
/** Alguma mídia em uso no quadro atual ainda buscando/sem quadro decodificado (o canvas pode estar incompleto). */
// (readyState ≥ 2 sem largura não é espera: o vídeo carregou sem imagem, ver noPicture)
export const mediaPending = () => [...pool.values()].some(e => e.lastUsed > performance.now() - 1000 && !e.el.error && (e.el.seeking || (e.el.tagName === 'VIDEO' && e.el.readyState < 2)));

/**
 * Vídeo que carregou (readyState ≥ 2) sem imagem nenhuma: o sistema não decodifica o codec — HEVC/H.265 de celular
 * no WebView2/Edge sem a extensão de vídeo HEVC. Não é "carregando": o quadro nunca chegaria.
 */
const noPicture = el => el?.tagName === 'VIDEO' && !el.error && !el.seeking && el.readyState >= 2 && !el.videoWidth;
const proxyAsked = new Set();
/** Status do monitor para um vídeo sem imagem: pede a prévia leve (proxy H.264) uma vez e mostra o progresso. */
function noPictureStatus(name) {
  const m = mediaByName(name);
  if (m?.proxy?.status === 'running') return `Gerando prévia leve ${Math.round(m.proxy.progress || 0)}%`;
  const key = `${state.projectId}/${name}`;
  if (m?.proxy?.status !== 'ready' && !proxyAsked.has(key)) {
    proxyAsked.add(key);
    api('/media/proxy', { json: { projectId: state.projectId, name, priority: true } })
      .then(() => refreshMedias()) // a biblioteca acompanha o proxy; pronto, a URL do preview muda e o elemento é refeito
      .catch(() => {});
  }
  return 'Formato sem prévia neste sistema';
}

/** Espera pela mídia visual do instante mostrado, inclusive quando o monitor está parado há mais de um segundo. */
export function picturePending() {
  const previewing = !state.playing && previewTime !== null;
  const tl = (previewing ? previewTl : null) || state.timeline;
  if (!tl) return false;
  return picture?.timeline !== tl || picture.at !== (previewing ? previewTime : state.playhead) || picture.loading;
}

let lastTick = 0;
let lastPlayFrame = -1;
let pendingAtRender = false;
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
    const t = clock.at + shuttleRate * (performance.now() - clock.wall) / 1000;
    if (t >= tl.duration || t <= 0) {
      state.playing = false;
      shuttleRate = 1;
      setPlayhead(t <= 0 ? 0 : tl.duration, { fromPlayer: true });
      emit('playstate');
    } else {
      state.playhead = t;
      emit('playhead', { fromPlayer: true, playing: true });
    }
    // Compõe só quando o quadro da timeline muda (antes: a cada rAF, ~165 composições/s para 30 quadros).
    // Se no último desenho algum vídeo ainda não tinha o quadro, tenta de novo até ele chegar.
    const f = Math.floor(state.playhead * fps() + 1e-6);
    if (f !== lastPlayFrame || pendingAtRender) { lastPlayFrame = f; dirty = true; }
  }
  if (!dirty) return;
  if (resizePreview) { resizePreview = false; layoutStage(); }
  dirty = false;
  const previewing = !state.playing && previewTime !== null;
  const at = previewing ? previewTime : state.playhead;
  const view = previewing && previewTl ? previewTl : tl;
  const layers = C.collectDecodeLayers(view, at);
  seekDeferred = false;
  syncMedia(at, view, layers);
  let loading = false, unavailable = false, noPictureName = null;
  for (const { clip } of layers) {
    if (!clip.mediaName || clip.compound || clip.type === 'audio' || clip.type === 'text' || clip.type === 'caption' || rawFrame(clip)) continue;
    const img = images.get(clip.mediaName);
    const el = pool.get(clip.id)?.el;
    if ((img?.complete && !img.naturalWidth) || el?.error) unavailable = true;
    else if (noPicture(el)) noPictureName = clip.mediaName;
    else loading = true;
  }
  // seekDeferred: o quadro composto agora é o da busca anterior (scrub); o exato vem no próximo desenho
  const approximate = !loading && seekDeferred;
  picture = { timeline: view, at, loading: loading || approximate };
  pendingAtRender = loading || (state.playing && mediaPending());
  if (approximate) dirty = true;
  if (loading) {
    // Mantém a última composição até a mídia do instante atual chegar, inclusive durante um redimensionamento.
    // O canvas já assume o tamanho novo: no pause depois de tocar em resolução reduzida o vídeo busca o quadro
    // exato e fica "seeking" por alguns quadros; o quadro mantido é esticado e o quadro do pause é composto
    // em resolução plena assim que a busca termina (antes o canvas ficava reduzido até lá).
    holdPictureAtPreviewSize();
    if (qualityStatus.textContent !== 'Carregando quadro') qualityStatus.textContent = 'Carregando quadro';
    boxes = [];
    overlay.style.visibility = 'hidden';
    if (tcEl) updateTimecode(tl);
    return;
  }
  if (overlay.style.visibility) overlay.style.visibility = '';
  if (canvas.width !== previewWidth) canvas.width = previewWidth;
  if (canvas.height !== previewHeight) canvas.height = previewHeight;
  env.width = canvas.width;
  env.height = canvas.height;
  env.interactive = Boolean(state.busy || approximate || (state.playing && state.quality !== 'high'));
  env.qualityReport = { reduced: false };
  env.bypassColorClipId = colorCompare.mode === 'bypass' ? colorCompare.clipId : null;
  env.compareSplitClipId = colorCompare.mode === 'split' ? colorCompare.clipId : null;
  env.compareSplitX = colorCompare.splitX;
  const begin = performance.now();
  // desfoque de movimento: poucas amostras tocando (mantém a fluidez), todas no quadro parado (igual à exportação)
  env.motionBlurSamples = state.playing ? (state.quality === 'low' ? 4 : 8) : approximate ? 8 : 32;
  boxes = C.renderFrame(ctx, settleSelectedText(view), at, env);
  if (!state.playing) lastPlayFrame = -1;
  for (const e of pool.values()) if (e.seekedAt) e.seekedAt = 0;
  if (state.playing && state.quality === 'auto' && playbackScale > 0.45 && env.width > 400) {
    frameCost += performance.now() - begin;
    if (++playbackSamples === 6) {
      const budget = 800 * frameDur();
      if (frameCost / playbackSamples > budget) {
        const factor = Math.sqrt(budget / (frameCost / playbackSamples));
        playbackScale = Math.max(0.45, Math.floor(playbackScale * factor * 20) / 20);
        resizePreview = true;
      }
      frameCost = 0;
      playbackSamples = 0;
    }
  }
  if (state.playing && state.quality === 'auto' && playbackScale < 1) env.qualityReport.reduced = true;
  const missing = env.qualityReport.lutPending && [...lutCache.values()].includes('error');
  const status = unavailable ? 'Mídia indisponível' : noPictureName ? noPictureStatus(noPictureName) : missing ? 'LUT indisponível' : env.qualityReport.lutPending ? 'Carregando LUT' : env.qualityReport.reduced ? 'Prévia otimizada' : '';
  if (qualityStatus.textContent !== status) qualityStatus.textContent = status;
  drawOverlay();
  emit('rendered', approximate ? { approximate: true } : undefined);
  if (tcEl) updateTimecode(tl);
}

/**
 * Leva o canvas ao tamanho atual do preview sem perder a imagem que ele mostra (redimensionar um canvas o apaga).
 * Usado enquanto o quadro do instante ainda carrega.
 */
let heldPicture = null;
function holdPictureAtPreviewSize() {
  if (canvas.width === previewWidth && canvas.height === previewHeight) return;
  const w = canvas.width, hgt = canvas.height;
  heldPicture ||= document.createElement('canvas');
  if (heldPicture.width !== w || heldPicture.height !== hgt) { heldPicture.width = w; heldPicture.height = hgt; }
  const hctx = heldPicture.getContext('2d');
  hctx.clearRect(0, 0, w, hgt);
  hctx.drawImage(canvas, 0, 0);
  canvas.width = previewWidth;
  canvas.height = previewHeight;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(heldPicture, 0, 0, w, hgt, 0, 0, previewWidth, previewHeight);
}

/** Timecode do monitor: com hora quando o vídeo passa de 1 h (as duas partes no mesmo formato). */
function updateTimecode(tl) {
  const hours = tl.duration >= 3600;
  const cur = fmtTime(!state.playing && previewTime !== null && !previewQuiet ? previewTime : state.playhead, fps(), { hours });
  const dur = fmtTime(tl.duration, fps(), { hours });
  if (tcCur.textContent !== cur) tcCur.textContent = cur;
  if (tcDur.textContent !== dur) tcDur.textContent = dur;
}

/** Clique no timecode: campo para digitar o tempo; Enter vai, Esc ou clicar fora cancela. */
function editTimecode() {
  if (!state.timeline || tcEl.querySelector('input')) return;
  pause();
  const input = h('input', { class: 'tc-input', value: tcCur.textContent, spellcheck: false, autocomplete: 'off', 'aria-label': 'Ir para o tempo' });
  tcCur.hidden = true;
  tcEl.prepend(input);
  input.focus();
  input.select();
  let done = false;
  const close = apply => {
    if (done) return;
    done = true;
    if (apply) {
      const t = parseTime(input.value, fps(), state.playhead);
      if (t === null) toast('Tempo inválido. Exemplos: 1:30, 00:40:12, 90, +2', true);
      else setPlayhead(snapFrame(Math.max(0, Math.min(state.timeline.duration, t))));
    }
    input.remove();
    tcCur.hidden = false;
    requestRender();
  };
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); close(true); }
    else if (e.key === 'Escape') { e.preventDefault(); close(false); }
  });
  input.addEventListener('blur', () => close(false));
}

export function setMonitorMute(muted) {
  monitorMuted = Boolean(muted);
  if (master) master.gain.value = monitorMuted ? 0 : monitorVolume;
  for (const e of pool.values()) {
    if (!e.gain) e.el.volume = monitorMuted ? 0 : e.el.volume;
  }
  requestRender();
}
export function play(rate = 1) {
  const tl = state.timeline;
  if (!tl || !tl.duration) return;
  ensureAudio();
  audioCtx?.resume?.();
  rate = Number(rate) || 1;
  if (rate > 0 && state.playhead >= tl.duration - 0.02) state.playhead = 0;
  if (rate < 0 && state.playhead <= 0.02) return;
  shuttleRate = rate;
  clock = { wall: performance.now(), at: state.playhead };
  state.playing = true;
  emit('playstate');
  requestRender();
}
/** Velocidade atual da reprodução (J/K/L): negativa toca para trás. */
export const playRate = () => (state.playing ? shuttleRate : 0);
/**
 * J/L: toca para trás/frente; repetir na mesma direção dobra a velocidade (1×, 2×, 4×, 8×);
 * a direção oposta volta a 1×. K pausa.
 */
export function shuttle(dir) {
  const cur = playRate();
  const next = Math.sign(cur) === dir ? dir * Math.min(8, Math.abs(cur) * 2) : dir;
  if (state.playing) { clock = { wall: performance.now(), at: state.playhead }; shuttleRate = next; emit('playstate'); requestRender(); }
  else play(next);
}
export function pause() {
  if (!state.playing) return;
  shuttleRate = 1;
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

function currentZoom() {
  const z = state.canvasZoom;
  return z === 'fit' || !z ? 'fit' : Math.max(0.25, Math.min(4, Number(z) || 1));
}

function isZoomed() {
  const z = currentZoom();
  if (z !== 'fit' && z > 1) return true;
  return Boolean(stageEl && frameEl && (frameEl.clientWidth > stageEl.clientWidth - 20 || frameEl.clientHeight > stageEl.clientHeight - 20));
}

function clampPan() {
  if (!stageEl || !frameEl) return;
  if (!isZoomed()) {
    panX = 0;
    panY = 0;
  } else {
    const maxX = Math.max(80, (frameEl.clientWidth - stageEl.clientWidth) / 2 + 120);
    const maxY = Math.max(80, (frameEl.clientHeight - stageEl.clientHeight) / 2 + 120);
    panX = Math.max(-maxX, Math.min(maxX, panX));
    panY = Math.max(-maxY, Math.min(maxY, panY));
  }
  frameEl.style.transform = panX || panY ? `translate(${Math.round(panX)}px, ${Math.round(panY)}px)` : '';
}

function layoutStage() {
  const tl = state.timeline;
  if (!tl || !stageEl) return;
  const pad = 18;
  const aw = Math.max(40, stageEl.clientWidth - pad * 2);
  const ah = Math.max(40, stageEl.clientHeight - pad * 2);
  const ratio = tl.settings.width / tl.settings.height;
  let fitW = aw;
  let fitH = fitW / ratio;
  if (fitH > ah) { fitH = ah; fitW = fitH * ratio; }
  const z = currentZoom();
  const w = z === 'fit' ? fitW : fitW * z;
  const hgt = z === 'fit' ? fitH : fitH * z;
  frameEl.style.width = `${Math.round(w)}px`;
  frameEl.style.height = `${Math.round(hgt)}px`;
  clampPan();
  if (zoomSel) zoomSel.value = String(z);
  const q = { auto: Math.min(1.5, window.devicePixelRatio || 1), high: Math.max(1, window.devicePixelRatio || 1), medium: 0.6, low: 0.35 }[state.quality] || 1;
  let cw = Math.round(w * q);
  if (state.quality === 'auto' && cw > (z !== 'fit' && z > 1 ? tl.settings.width : 1280)) cw = z !== 'fit' && z > 1 ? tl.settings.width : 1280;
  if (state.quality === 'auto' && state.playing) cw = Math.round(cw * playbackScale);
  cw = Math.max(160, Math.min(cw, tl.settings.width));
  previewWidth = cw;
  previewHeight = Math.round(cw / ratio);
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
    if (b.isAdjustment && !state.selection.has(b.clipId)) continue;
    const track = trackById(b.trackId);
    if (track?.locked) continue;
    const mclip = b.isGraphic ? clipById(b.clipId) : null;
    if (mclip && MS.isMotion(mclip)) { const id = MS.pickNode(mclip, b, pt); if (id) return { ...b, motionNode: id }; continue; }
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
let polySvg = null;
let trackSvg = null;
let motionSvg = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}, children = []) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  for (const c of children) if (c) el.append(c);
  return el;
}

function maskFrame(clip, box) {
  const lt = Math.max(0, state.playhead - clip.start);
  const st = C.evalState(state.timeline, { clip, localT: lt, tail: false, transition: null });
  const sm = st.sm || 1;
  const BW = Math.max(1, box.w * sm);
  const BH = Math.max(1, box.h * sm);
  return {
    cx: box.cx + st.dx,
    cy: box.cy + st.dy,
    clipRad: (box.rotation * Math.PI) / 180,
    mx: C.prop(clip, 'mask.x', lt) * BW,
    my: C.prop(clip, 'mask.y', lt) * BH,
    mw: Math.max(1, C.prop(clip, 'mask.w', lt) * BW),
    mh: Math.max(1, C.prop(clip, 'mask.h', lt) * BH),
    maskRad: ((Number(clip.mask?.rotation) || 0) * Math.PI) / 180
  };
}

function maskPtToProject(clip, box, pt) {
  const f = maskFrame(clip, box);
  const x1 = (Number(pt[0]) || 0) * f.mw;
  const y1 = (Number(pt[1]) || 0) * f.mh;
  const cm = Math.cos(f.maskRad), sm = Math.sin(f.maskRad);
  const x2 = f.mx + x1 * cm - y1 * sm;
  const y2 = f.my + x1 * sm + y1 * cm;
  const cc = Math.cos(f.clipRad), sc = Math.sin(f.clipRad);
  return { x: f.cx + x2 * cc - y2 * sc, y: f.cy + x2 * sc + y2 * cc };
}

function projectToMaskPt(clip, box, pt) {
  const f = maskFrame(clip, box);
  const dx = pt.x - f.cx;
  const dy = pt.y - f.cy;
  const cc = Math.cos(-f.clipRad), sc = Math.sin(-f.clipRad);
  const x2 = dx * cc - dy * sc;
  const y2 = dx * sc + dy * cc;
  const ux = x2 - f.mx;
  const uy = y2 - f.my;
  const cm = Math.cos(-f.maskRad), sm = Math.sin(-f.maskRad);
  const x1 = ux * cm - uy * sm;
  const y1 = ux * sm + uy * cm;
  const clampNorm = v => Math.round(Math.max(-2, Math.min(2, v)) * 1000) / 1000;
  return [clampNorm(x1 / f.mw), clampNorm(y1 / f.mh)];
}

function drawPolygonOverlay(clip, box, W, H, inv) {
  const mask = clip?.mask;
  if (!polySvg) return;
  if (!clip || !box || state.playing || pickMode || mask?.type !== 'polygon' || mask.enabled === false || !Array.isArray(mask.points) || mask.points.length < 3) {
    polySvg.style.display = 'none';
    polySvg.replaceChildren();
    return;
  }
  polySvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  polySvg.style.display = 'block';
  const pts = mask.points.map(p => maskPtToProject(clip, box, p));
  const nodes = [
    svgEl('polygon', { class: 'poly-shape', 'vector-effect': 'non-scaling-stroke', points: pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ') })
  ];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    nodes.push(svgEl('line', {
      class: 'poly-edge', 'data-idx': i, x1: a.x.toFixed(1), y1: a.y.toFixed(1), x2: b.x.toFixed(1), y2: b.y.toFixed(1),
      'stroke-width': (12 * inv).toFixed(2)
    }));
    nodes.push(svgEl('circle', {
      class: 'poly-mid', 'data-idx': i, cx: ((a.x + b.x) / 2).toFixed(1), cy: ((a.y + b.y) / 2).toFixed(1), r: (4 * inv).toFixed(2)
    }));
  }
  pts.forEach((p, i) => {
    nodes.push(svgEl('circle', {
      class: 'poly-pt', 'data-idx': i, cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: (5.5 * inv).toFixed(2)
    }));
  });
  polySvg.replaceChildren(...nodes);
}

function isLostAt(info, t, idx) {
  const lost = info?.lostFrames;
  if (!Array.isArray(lost) || !lost.length) return false;
  const fDur = frameDur();
  return lost.some(item => {
    if (typeof item === 'number') return Math.abs(item - t) <= fDur * 0.75 || item === idx;
    if (item && typeof item === 'object') {
      if (item.start != null && item.end != null) return t >= item.start - 1e-4 && t <= item.end + 1e-4;
      const it = item.at ?? item.t;
      if (it != null && Math.abs(it - t) <= fDur * 0.75) return true;
      if (item.frame != null && item.frame === idx) return true;
    }
    return false;
  });
}

function drawTrackingOverlay(clip, W, H, inv) {
  if (!trackSvg) return;
  const kxs = clip?.keyframes?.x || [];
  const kys = clip?.keyframes?.y || [];
  const info = clip?.trackingInfo || null;
  if (!clip || state.selection.size !== 1 || state.playing || pickMode || (!kxs.length && !kys.length && !info)) {
    trackSvg.style.display = 'none';
    trackSvg.replaceChildren();
    return;
  }
  const timeSet = new Set();
  kxs.forEach(k => timeSet.add(Number(k.t)));
  kys.forEach(k => timeSet.add(Number(k.t)));
  (info?.points || []).forEach(p => { if (p?.t != null) timeSet.add(Number(p.t)); });
  const times = [...timeSet].filter(t => Number.isFinite(t) && t >= 0 && t <= clip.duration + 1e-4).sort((a, b) => a - b);
  if (!times.length && !info) {
    trackSvg.style.display = 'none';
    trackSvg.replaceChildren();
    return;
  }
  trackSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  trackSvg.style.display = 'block';
  const infoByT = new Map((info?.points || []).map(p => [Math.round(Number(p.t) * 1000), p]));
  const samples = times.map((t, idx) => {
    const pInfo = infoByT.get(Math.round(t * 1000));
    const lost = isLostAt(info, t, idx) || Boolean(pInfo?.lost) || (pInfo?.score != null && pInfo.score < 0.45);
    return { t, x: W / 2 + C.prop(clip, 'x', t), y: H / 2 + C.prop(clip, 'y', t), lost };
  });
  const nodes = [];
  if (samples.length >= 2) {
    nodes.push(svgEl('polyline', {
      class: 'track-path', 'vector-effect': 'non-scaling-stroke',
      points: samples.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
    }));
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].lost || samples[i - 1].lost) {
        nodes.push(svgEl('line', {
          class: 'track-lost', 'vector-effect': 'non-scaling-stroke',
          x1: samples[i - 1].x.toFixed(1), y1: samples[i - 1].y.toFixed(1), x2: samples[i].x.toFixed(1), y2: samples[i].y.toFixed(1)
        }));
      }
    }
  }
  const stride = Math.max(1, Math.ceil(samples.length / 160));
  samples.forEach((p, idx) => {
    if (!p.lost && idx % stride !== 0) return;
    nodes.push(svgEl('circle', {
      class: p.lost ? 'track-lost-pt' : 'track-pt',
      cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: ((p.lost ? 4 : 2.3) * inv).toFixed(2)
    }));
  });
  const lt = state.playhead - clip.start;
  if (lt >= -1e-4 && lt <= clip.duration + 1e-4) {
    const cx = W / 2 + C.prop(clip, 'x', Math.max(0, Math.min(clip.duration, lt)));
    const cy = H / 2 + C.prop(clip, 'y', Math.max(0, Math.min(clip.duration, lt)));
    const r = 9 * inv;
    const tick = 14 * inv;
    nodes.push(svgEl('g', { class: 'track-reticle' }, [
      svgEl('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r: r.toFixed(2), 'vector-effect': 'non-scaling-stroke' }),
      svgEl('line', { x1: (cx - tick).toFixed(1), y1: cy.toFixed(1), x2: (cx + tick).toFixed(1), y2: cy.toFixed(1), 'vector-effect': 'non-scaling-stroke' }),
      svgEl('line', { x1: cx.toFixed(1), y1: (cy - tick).toFixed(1), x2: cx.toFixed(1), y2: (cy + tick).toFixed(1), 'vector-effect': 'non-scaling-stroke' })
    ]));
  }
  trackSvg.replaceChildren(...nodes);
}

/* ---------- Texto digitado no monitor ----------
 * Clique duplo num texto (ou criar um texto novo) abre um campo preso ao próprio texto, no monitor: o que se
 * digita aparece no quadro na hora, com a fonte e o estilo de verdade. Esc ou clicar fora fecha.
 */
let textEd = null;        // { clipId, el }
let pendingTextEd = null; // clipe esperando o primeiro quadro em que aparece no monitor
function closeTextEditor() {
  pendingTextEd = null;
  if (!textEd) return;
  const el = textEd.el;
  textEd = null;
  el.remove();
  flushDebounced();
}
function openTextEditor(clipId) {
  if (textEd?.clipId === clipId) return textEd.el.focus();
  closeTextEditor();
  const clip = clipById(clipId);
  if (!clip || trackById(clip.trackId)?.locked) return;
  const el = h('textarea', { class: 'text-ed', rows: 1, spellcheck: false, placeholder: 'Digite o texto', 'aria-label': 'Texto do clipe', title: 'Esc ou clique fora para terminar', value: clip.text || '' });
  const grow = () => { el.rows = Math.max(1, Math.min(6, el.value.split('\n').length)); };
  el.addEventListener('input', () => {
    const c = clipById(clipId);
    if (!c) return closeTextEditor();
    c.text = el.value;
    grow();
    requestRender();
    emit('livechange', { clipId });
    commitSoon(`${clipId}:text`, { type: 'setClip', clipId, text: el.value }, 'Editar texto', 500);
  });
  el.addEventListener('keydown', ev => {
    ev.stopPropagation();
    if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey))) { ev.preventDefault(); closeTextEditor(); }
  });
  for (const type of ['pointerdown', 'mousedown', 'dblclick', 'wheel']) el.addEventListener(type, ev => ev.stopPropagation());
  el.addEventListener('blur', () => setTimeout(() => { if (textEd?.el === el && document.activeElement !== el) closeTextEditor(); }, 0));
  overlay.append(el);
  textEd = { clipId, el };
  grow();
  el.focus();
  el.select();
  requestRender();
}
/** Mantém o campo logo abaixo do texto (acima, quando não cabe embaixo), dentro do quadro. */
function placeTextEditor(box, s, W, H) {
  const el = textEd.el;
  const fw = W * s, fh = H * s;
  const w = Math.max(180, Math.min(420, fw - 16, box.w * s + 24));
  el.style.width = `${w}px`;
  const eh = el.offsetHeight || 30;
  const below = (box.cy + box.h / 2) * s + 10;
  const top = below + eh <= fh - 6 ? below : Math.max(6, (box.cy - box.h / 2) * s - 10 - eh);
  el.style.left = `${Math.max(6, Math.min(fw - w - 6, box.cx * s - w / 2))}px`;
  el.style.top = `${top}px`;
}

function drawOverlay() {
  if (!overlay || !state.timeline) return;
  const W = state.timeline.settings.width;
  const H = state.timeline.settings.height;
  const clip = primaryClip();
  const box = clip && state.selection.size === 1 ? boxes.find(b => b.clipId === clip.id) : null;
  const s = projScale() || 1;
  const inv = 1 / Math.max(0.05, s);
  drawTrackingOverlay(clip, W, H, inv);
  drawPolygonOverlay(clip, box, W, H, inv);
  const nodeShown = box && !pickMode && MS.isMotion(clip) ? MS.drawNodeOverlay(motionSvg, clip, box, s) : MS.drawNodeOverlay(motionSvg, null, null, s);
  if (pendingTextEd && (clip?.id !== pendingTextEd || state.playing)) pendingTextEd = null;
  if (pendingTextEd && box) { const id = pendingTextEd; pendingTextEd = null; openTextEditor(id); }
  if (textEd && (!box || clip?.id !== textEd.clipId || state.playing)) closeTextEditor();
  if (textEd) placeTextEditor(box, s, W, H);
  if (!box || state.playing || pickMode || nodeShown || MS.isMotion(clip)) { selBox.style.display = 'none'; return; }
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
  let panDrag = null;
  let spaceDown = false;

  const updatePanClass = () => { if (stageEl) stageEl.classList.toggle('pan-ready', spaceDown && isZoomed()); };
  window.addEventListener('keydown', ev => {
    if (ev.code !== 'Space' || ev.repeat) return;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target.tagName) || ev.target.isContentEditable) return;
    spaceDown = true;
    updatePanClass();
  });
  window.addEventListener('keyup', ev => {
    if (ev.code === 'Space') { spaceDown = false; updatePanClass(); }
  });
  window.addEventListener('blur', () => { spaceDown = false; updatePanClass(); });

  stageEl.addEventListener('mousedown', ev => { if (ev.button === 1 && isZoomed()) ev.preventDefault(); }, true);
  stageEl.addEventListener('pointerdown', ev => {
    if (!isZoomed()) return;
    if (ev.button === 1 || (ev.button === 0 && spaceDown)) {
      ev.preventDefault();
      ev.stopPropagation();
      stageEl.setPointerCapture(ev.pointerId);
      stageEl.classList.add('panning');
      panDrag = { x0: ev.clientX, y0: ev.clientY, px0: panX, py0: panY };
    }
  }, true);
  stageEl.addEventListener('pointermove', ev => {
    if (!panDrag) return;
    panX = panDrag.px0 + (ev.clientX - panDrag.x0);
    panY = panDrag.py0 + (ev.clientY - panDrag.y0);
    clampPan();
  });
  const endPan = () => {
    if (!panDrag) return;
    panDrag = null;
    stageEl.classList.remove('panning');
  };
  stageEl.addEventListener('pointerup', endPan);
  stageEl.addEventListener('pointercancel', endPan);
  stageEl.addEventListener('wheel', ev => {
    if (!isZoomed() || ev.ctrlKey || ev.metaKey) return;
    ev.preventDefault();
    panX -= ev.deltaX || (ev.shiftKey ? ev.deltaY : 0);
    panY -= ev.shiftKey ? 0 : ev.deltaY;
    clampPan();
  }, { passive: false });

  overlay.addEventListener('contextmenu', ev => {
    const ptEl = ev.target.closest('.poly-pt');
    if (!ptEl || !state.timeline) return;
    ev.preventDefault();
    const clip = primaryClip();
    if (!clip?.mask?.points || trackById(clip.trackId)?.locked) return;
    if (clip.mask.points.length <= 3) return toast('Polígono precisa de pelo menos 3 vértices', true);
    const idx = Number(ptEl.dataset.idx);
    clip.mask.points = clip.mask.points.filter((_, i) => i !== idx);
    requestRender();
    sendRaw([{ type: 'setMask', clipId: clip.id, mask: clip.mask }], 'Remover vértice de máscara');
    emit('livechange', { clipId: clip.id });
  });

  overlay.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || !state.timeline) return;
    const pt = toProject(ev);
    if (pickMode) {
      if (pickMode.type === 'points') {
        // clique dentro da mídia do clipe, em fração da mídia (a caixa já tem posição, escala e giro)
        const b = boxes.find(x => x.clipId === pickMode.clipId);
        if (b) {
          const a = (-b.rotation * Math.PI) / 180, dx = pt.x - b.cx, dy = pt.y - b.cy;
          const u = (dx * Math.cos(a) - dy * Math.sin(a)) / b.w + 0.5, v = (dx * Math.sin(a) + dy * Math.cos(a)) / b.h + 0.5;
          if (u >= 0 && u <= 1 && v >= 0 && v <= 1) pickMode.cb({ x: u, y: v, alt: ev.altKey });
        }
        ev.preventDefault();
        return;
      }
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
    const polyPtEl = ev.target.closest('.poly-pt');
    const polyMidEl = ev.target.closest('.poly-mid');
    let clip = primaryClip();
    let box = clip ? boxes.find(b => b.clipId === clip.id) : null;
    if ((polyPtEl || polyMidEl) && clip?.mask?.type === 'polygon' && Array.isArray(clip.mask.points) && box) {
      if (trackById(clip.trackId)?.locked) return;
      if (polyPtEl) {
        const idx = Number(polyPtEl.dataset.idx);
        if (ev.altKey) {
          ev.preventDefault();
          if (clip.mask.points.length <= 3) return toast('Polígono precisa de pelo menos 3 vértices', true);
          clip.mask.points = clip.mask.points.filter((_, i) => i !== idx);
          requestRender();
          sendRaw([{ type: 'setMask', clipId: clip.id, mask: clip.mask }], 'Remover vértice de máscara');
          emit('livechange', { clipId: clip.id });
          return;
        }
        overlay.setPointerCapture(ev.pointerId);
        state.busy = true;
        drag = { mode: 'poly-pt', clip, box, polyIdx: idx, start: pt, moved: false };
        return;
      }
      if (polyMidEl) {
        const idx = Number(polyMidEl.dataset.idx);
        const pts = clip.mask.points;
        const a = pts[idx];
        const b = pts[(idx + 1) % pts.length];
        const midPt = [Math.round(((Number(a[0]) + Number(b[0])) / 2) * 1000) / 1000, Math.round(((Number(a[1]) + Number(b[1])) / 2) * 1000) / 1000];
        const nextPts = [...pts];
        nextPts.splice(idx + 1, 0, midPt);
        clip.mask.points = nextPts;
        requestRender();
        overlay.setPointerCapture(ev.pointerId);
        state.busy = true;
        drag = { mode: 'poly-pt', clip, box, polyIdx: idx + 1, start: pt, moved: false, added: true };
        return;
      }
    }
    // alças do nó selecionado da cena motion (escala/giro em volta do pivô do nó)
    const nodeHandle = ev.target.closest('.mn-hd, .mn-rot');
    if (nodeHandle && clip && box && MS.activeNode(clip) && !trackById(clip.trackId)?.locked) {
      const d = MS.beginNodeDrag(clip, box, MS.activeNode(clip), pt, nodeHandle.classList.contains('mn-rot') ? 'rotate' : 'scale');
      if (d) { overlay.setPointerCapture(ev.pointerId); state.busy = true; drag = d; return; }
    }
    const handle = ev.target.closest('.hd, .rot');
    let mode = 'move';
    if (handle && box) mode = handle.classList.contains('rot') ? 'rotate' : 'scale';
    else {
      const hit = hitTest(pt);
      if (!hit) { select([]); return; }
      if (!state.selection.has(hit.clipId) || state.selection.size > 1) select(hit.clipId);
      clip = clipById(hit.clipId);
      box = hit;
      if (hit.motionNode) {
        MS.selectNode(clip.id, hit.motionNode);
        if (trackById(clip.trackId)?.locked) return;
        const d = MS.beginNodeDrag(clip, box, hit.motionNode, pt, 'move');
        if (d) { overlay.setPointerCapture(ev.pointerId); state.busy = true; drag = d; }
        return;
      }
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
    if (drag.kind === 'node') { MS.moveNodeDrag(drag, pt, ev); return; }
    const { clip } = drag;
    const dx = pt.x - drag.start.x;
    const dy = pt.y - drag.start.y;
    if (!drag.moved && Math.hypot(dx, dy) * projScale() < 3) return;
    drag.moved = true;
    if (drag.mode === 'poly-pt') {
      clip.mask.points[drag.polyIdx] = projectToMaskPt(clip, drag.box, pt);
      requestRender();
      emit('livechange', { clipId: clip.id });
      return;
    }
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
    if (d.kind === 'node') { MS.endNodeDrag(d); requestRender(); return; }
    if (d.mode === 'poly-pt') {
      if (d.moved || d.added) {
        sendRaw([{ type: 'setMask', clipId: d.clip.id, mask: d.clip.mask }], 'Editar vértice de máscara');
        emit('livechange', { clipId: d.clip.id });
      }
      return;
    }
    if (!d.moved) return;
    const props = d.mode === 'move' ? ['x', 'y'] : d.mode === 'scale' ? ['scale'] : ['rotation'];
    commit(animatableOps(d.clip, props), { move: 'Mover no canvas', scale: 'Redimensionar', rotate: 'Girar' }[d.mode]);
  };
  overlay.addEventListener('pointerup', finish);
  overlay.addEventListener('pointercancel', finish);
  overlay.addEventListener('dblclick', ev => {
    const edge = ev.target.closest('.poly-edge');
    if (edge) {
      const clip = primaryClip();
      const box = clip ? boxes.find(b => b.clipId === clip.id) : null;
      if (clip?.mask?.type === 'polygon' && Array.isArray(clip.mask.points) && box && !trackById(clip.trackId)?.locked) {
        const idx = Number(edge.dataset.idx);
        const np = projectToMaskPt(clip, box, toProject(ev));
        clip.mask.points.splice(idx + 1, 0, np);
        requestRender();
        sendRaw([{ type: 'setMask', clipId: clip.id, mask: clip.mask }], 'Editar vértice de máscara');
        emit('livechange', { clipId: clip.id });
        return;
      }
    }
    const hit = hitTest(toProject(ev));
    if (hit && hit.motionNode) {
      // clique duplo desce na hierarquia (grupo → filho); num texto, abre o campo de texto do nó
      const mclip = clipById(hit.clipId);
      const id = MS.pickNode(mclip, hit, toProject(ev), { deeper: true }) || hit.motionNode;
      MS.selectNode(mclip.id, id);
      if (MS.nodeById(mclip, id)?.type === 'text') setTimeout(() => { const ta = document.getElementById('mn-text'); if (ta) { ta.focus(); ta.select(); } }, 60);
      return;
    }
    if (hit && hit.isText) {
      if (!state.selection.has(hit.clipId) || state.selection.size !== 1) select(hit.clipId);
      openTextEditor(hit.clipId);
    }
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

/**
 * Modo de cliques no monitor (máscara de objeto): cada clique dentro da mídia do clipe chama cb({ x, y, alt }) em
 * fração da mídia, até a função devolvida ser chamada. `bar` é a barra de ações que fica sobre o monitor.
 */
export function startPointPick(clipId, bar, cb) {
  pause();
  pickMode = { type: 'points', cb, clipId };
  overlay.classList.add('pick');
  stageEl.querySelector('.pick-hint')?.remove();
  stageEl.append(bar);
  requestRender();
  return () => { if (pickMode?.type === 'points' && pickMode.clipId === clipId) endPick(); };
}

/** Caixa do clipe no monitor, em px do quadro (para sobrepor algo à mídia dele); null se ele não está no quadro. */
export function clipBoxOnMonitor(clipId) {
  const b = boxes.find(x => x.clipId === clipId);
  if (!b || !frameEl || !state.timeline) return null;
  const s = projScale();
  return { left: (b.cx - b.w / 2) * s, top: (b.cy - b.h / 2) * s, width: b.w * s, height: b.h * s, rotation: b.rotation };
}
export const monitorOverlay = () => overlay;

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

export function setColorCompare(next = {}) {
  colorCompare = {
    clipId: next.clipId ?? colorCompare.clipId ?? null,
    mode: ['off', 'bypass', 'split'].includes(next.mode) ? next.mode : 'off',
    splitX: Number.isFinite(+next.splitX) ? Math.max(0.05, Math.min(0.95, +next.splitX)) : 0.5
  };
  requestRender();
}

export function getColorCompare() {
  return { ...colorCompare };
}

export function samplePreviewCanvas(maxW = 256) {
  const tl = state.timeline;
  if (!canvas || !tl || !canvas.width || !canvas.height) return null;
  const vp = C.viewport(tl, env);
  const w = Math.max(16, Math.min(maxW, Math.round(vp.W * vp.S)));
  const h = Math.max(16, Math.round((w * vp.H) / Math.max(1, vp.W)));
  if (!scopeSampleCanvas) {
    scopeSampleCanvas = document.createElement('canvas');
    scopeSampleCanvas.width = w;
    scopeSampleCanvas.height = h;
    scopeSampleCtx = scopeSampleCanvas.getContext('2d', { willReadFrequently: true });
  } else if (scopeSampleCanvas.width !== w || scopeSampleCanvas.height !== h) {
    scopeSampleCanvas.width = w;
    scopeSampleCanvas.height = h;
  }
  scopeSampleCtx.clearRect(0, 0, w, h);
  scopeSampleCtx.drawImage(canvas, vp.ox, vp.oy, vp.W * vp.S, vp.H * vp.S, 0, 0, w, h);
  return scopeSampleCtx.getImageData(0, 0, w, h);
}

export function getPreviewQualityInfo() {
  return { interactive: Boolean(env.interactive), reduced: Boolean(env.qualityReport?.reduced) };
}

/* ---------- Montagem ---------- */

export function mountPlayer(root) {
  canvas = h('canvas');
  ctx = canvas.getContext('2d', { willReadFrequently: false });
  selBox = h('div', { class: 'sel-box', style: { display: 'none' } },
    h('div', { class: 'rot', title: 'Girar' }), h('div', { class: 'hd nw' }), h('div', { class: 'hd ne' }), h('div', { class: 'hd sw' }), h('div', { class: 'hd se' }));
  guideV = h('div', { class: 'guide v', style: { display: 'none' } });
  guideH = h('div', { class: 'guide h', style: { display: 'none' } });
  trackSvg = svgEl('svg', { class: 'track-overlay', preserveAspectRatio: 'none' });
  polySvg = svgEl('svg', { class: 'poly-overlay', preserveAspectRatio: 'none' });
  motionSvg = svgEl('svg', { class: 'motion-overlay' });
  overlay = h('div', { class: 'overlay' }, guideV, guideH, trackSvg, selBox, polySvg, motionSvg);
  const guides = mountGuides(overlay);
  frameEl = h('div', { class: 'frame' }, canvas, overlay);
  emptyEl = h('div', { class: 'stage-empty' }, h('div', {}, h('div', { class: 'stage-empty-mark', html: icon('phanes', 34) }), h('div', { style: { marginTop: '8px' } }, 'Arraste mídias para a timeline para começar')));
  stageEl = h('div', { class: 'stage' }, frameEl, emptyEl);

  playBtn = h('button', { class: 'play-btn', title: 'Reproduzir / pausar (Espaço) · J, K e L tocam para trás, pausam e aceleram', onclick: togglePlay, html: icon('play') });
  const rateEl = h('span', { class: 'shuttle-rate', hidden: true, title: 'Velocidade (J/K/L)' });
  tcCur = h('button', { class: 'tc-cur', title: 'Clique para digitar um tempo: 1:30, 00:40:12, 90, +2 ou 48f', onclick: editTimecode });
  tcDur = h('span', { class: 'tc-dur' });
  tcEl = h('div', { class: 'tc' }, tcCur, ' / ', tcDur);
  qualityStatus = h('span', { class: 'muted preview-media-status', role: 'status', title: 'Estado da prévia durante a edição e a reprodução' });
  const aspect = h('select', { title: 'Proporção do vídeo', onchange: e => commit({ type: 'setSettings', aspectRatio: e.target.value }, `Proporção ${e.target.value}`) },
    ['16:9', '9:16', '1:1', '4:5'].map(v => h('option', { value: v }, v)));
  const quality = h('select', { title: 'Qualidade do preview', onchange: e => { state.quality = e.target.value; localStorage.setItem('cs.editor.quality', state.quality); layoutStage(); } },
    [['auto', 'Preview: Auto'], ['high', 'Alta'], ['medium', 'Média'], ['low', 'Baixa']].map(([v, l]) => h('option', { value: v }, l)));
  state.quality = localStorage.getItem('cs.editor.quality') || 'auto';
  quality.value = state.quality;
  zoomSel = h('select', {
    class: 'zoom-sel',
    title: 'Zoom do preview (pan com botão do meio ou Espaço+arraste quando > 100%)',
    onchange: e => {
      state.canvasZoom = e.target.value === 'fit' ? 'fit' : Number(e.target.value);
      panX = 0;
      panY = 0;
      layoutStage();
    }
  }, [['fit', 'Ajustar'], ['0.5', '50%'], ['1', '100%'], ['1.5', '150%'], ['2', '200%']].map(([v, l]) => h('option', { value: v }, l)));
  zoomSel.value = String(state.canvasZoom || 'fit');
  const vol = h('input', { type: 'range', class: 'vol', min: 0, max: 1, step: 0.01, value: 1, title: 'Volume de monitoramento', oninput: e => { monitorVolume = +e.target.value; if (master) master.gain.value = monitorMuted ? 0 : monitorVolume; requestRender(); } });
  const transport = h('div', { class: 'transport' },
    tcEl, qualityStatus, h('div', { class: 'sp' }),
    h('button', { class: 'ib', title: 'Quadro anterior (←)', onclick: () => stepFrame(-1), html: icon('prev') }),
    playBtn, rateEl,
    h('button', { class: 'ib', title: 'Próximo quadro (→)', onclick: () => stepFrame(1), html: icon('next') }),
    h('div', { class: 'sp' }),
    h('span', { class: 'muted', html: icon('vol', 14) }), vol, aspect, guides.button, zoomSel, quality,
    h('button', { class: 'ib', title: 'Visualização ampliada (F)', onclick: () => emit('toggle-full'), html: icon('expand') })
  );
  root.append(stageEl, transport);

  bindOverlay();
  new ResizeObserver(layoutStage).observe(stageEl);
  on('timeline', () => { aspect.value = state.timeline.settings.aspectRatio; guides.sync(aspect.value); layoutStage(); });
  on('selection', requestRender);
  on('medias', requestRender); // proxy pronto: a URL de preview muda e o quadro é refeito
  on('playhead', d => { if (!d?.playing) { if (state.playing && !d?.fromPlayer) clock = { wall: performance.now(), at: state.playhead }; requestRender(); } });
  on('playstate', () => {
    playBtn.innerHTML = icon(state.playing ? 'pause' : 'play');
    const r = playRate();
    rateEl.hidden = !r || r === 1;
    rateEl.textContent = r < 0 ? `◀ ${-r}×` : `${r}×`;
    playbackScale = 1;
    frameCost = 0;
    playbackSamples = 0;
    resizePreview = true;
  });
  on('livechange', requestRender);
  // texto novo ou clique duplo na timeline: se o texto está no quadro, edita-se no monitor (e não no painel)
  on('focus-text', d => {
    const c = clipById(d?.clipId);
    if (!c || state.playing || trackById(c.trackId)?.locked) return;
    if (state.playhead < c.start - 1e-6 || state.playhead >= c.start + c.duration) return;
    d.handled = true;
    pendingTextEd = c.id;
    requestRender();
  });
  on('clean-audio', requestRender);
  on('stabilize', requestRender);
  on('audio-bypass', requestRender);
  on('voice-ab', requestRender);
  on('project', () => {
    for (const id of [...pool.keys()]) disposeEntry(id);
    images.clear();
    lutCache.clear();
    picture = null;
    boxes = [];
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setPreviewTime(null);
    colorCompare = { clipId: null, mode: 'off', splitX: 0.5 };
    clearSolo();
  });
  requestAnimationFrame(loop);
}
