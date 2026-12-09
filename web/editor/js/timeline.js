// Timeline multitrilha: arraste, trim, snapping, marcadores, transições e edição visual de keyframes.
import { state, C, on, emit, h, toast, api, fps, fmtTime, snapFrame, setPlayhead, select, clipById, trackById, primaryClip, selectedClips, sortedTracks, mediaByName, commit, undo, redo, canUndo, canRedo, clipKind, thumbUrl, uploadFiles, editCompound, fmtDecimal, fmtNum } from './store.js';
import { icon } from './icons.js';
import { openMenu } from './ui.js';
import { openConfirmModal, openTextInputModal } from './home.js';
import * as A from './actions.js';
import { ANGLE_COLORS, groupOf, angleIndex, showAngles } from './multicam.js';
import { pause, requestRender, setPreviewTime } from './player.js';
import { toggleMixer, mixerOpen, mountMixer } from './mixer.js';
import { openVideoInsights } from './publishing-insights.js';
import { currentRange, setRange, markIn, markOut, clearMarks, copyForAgent } from './agent-focus.js';
import { openMarkerEditorFor, openMarkerList } from './markers.js';
import { openBeatMenu } from './beats.js';
import { graphLane, GRAPH_H } from './kf-graph.js';
import { sequenceStrip } from './sequences.js';
import { drawCutBands, openCutEditorFor, openCutList, cutMenu, createCutItems, goToCut } from './cuts.js';

const TL_HEAD_W_KEY = 'cs-editor-tl-head-w';
const HEAD_W_DEFAULT = 164;
const HEAD_W_MIN = 130;
const HEAD_W_MAX = 260;

function loadHeadWidth() {
  try {
    const saved = Number(localStorage.getItem(TL_HEAD_W_KEY) || NaN); // nada salvo: Number(null) seria 0 e prenderia no mínimo
    if (Number.isFinite(saved) && saved > 0) return Math.max(HEAD_W_MIN, Math.min(HEAD_W_MAX, Math.round(saved)));
  } catch {}
  return HEAD_W_DEFAULT;
}
const MARK_H = 16; // faixa dos marcadores, acima dos tempos (como nos editores profissionais)
const RULER_H = MARK_H + 24;
const LANE_H = { video: 54, overlay: 46, adjustment: 36, text: 30, caption: 30, audio: 52 };
const KF_ROW_H = 20;
const RET_H = 40;
const TL_RET_KEY = 'cs-editor-tl-retention';
const TL_HIDE_EMPTY_KEY = 'cs-editor-hide-empty-tracks';
const KF_LABELS = { x: 'Posição X', y: 'Posição Y', scale: 'Escala', rotation: 'Rotação', opacity: 'Opacidade', volume: 'Volume', 'mask.x': 'Máscara X', 'mask.y': 'Máscara Y', 'mask.w': 'Máscara L', 'mask.h': 'Máscara A', 'mask.feather': 'Suavização', 'adjustment.intensity': 'Intensidade' };
Object.assign(KF_LABELS, { 'camera.panX': 'Pan X', 'camera.panY': 'Pan Y', 'camera.zoom': 'Zoom da câmera', 'camera.roll': 'Rotação da câmera', 'camera.blur': 'Foco da câmera' });
const TR_META = Object.fromEntries(window.CSCompositor.TRANSITIONS.map(t => [t.id, t]));

let scrollEl, contentEl, headsInner, rulerCanvas, rulerEl, lanesEl, playheadEl, snapEl, rangeEl, rangeVeil, barEls = {};
const waveCache = new Map();
const waveEls = new Map(); // canvas da forma de onda por clipe: sobrevive ao redesenho, só é repintado quando o clipe muda
const stripCache = new Map();
let activeKf = null; // { clipId, prop, index }
// retenção real do vídeo publicado a partir deste projeto (YouTube Analytics), quando a conta permite
let retention = null, retentionProject = null, retentionAt = 0, retCanvas = null;
let showRetention = (() => { try { return localStorage.getItem(TL_RET_KEY) !== '0'; } catch { return true; } })();
let hideEmptyTracks = (() => { try { return localStorage.getItem(TL_HIDE_EMPTY_KEY) === '1'; } catch { return false; } })();
let dragReveal = false; // ao arrastar mídia/arquivos sobre a timeline, revela faixas vazias como alvos de soltura
let hiddenEmptyCount = 0;
let dragItem = null; // item arrastado da biblioteca
export const setDragItem = item => {
  dragItem = item;
  if (hideEmptyTracks) {
    const next = Boolean(item);
    if (next !== dragReveal) { dragReveal = next; render({ reuse: true }); }
  }
};

const px = t => t * state.zoom;
const timeAt = clientX => Math.max(0, (clientX - contentEl.getBoundingClientRect().left) / state.zoom);
// altura de cada faixa (arrastar a borda de baixo do cabeçalho), guardada por projeto neste computador
const TRACK_H_KEY = 'cs-editor-track-h';
const TRACK_H_MIN = 24, TRACK_H_MAX = 180;
let trackHeights = (() => { try { return JSON.parse(localStorage.getItem(TRACK_H_KEY) || '{}') || {}; } catch { return {}; } })();
const trackHKey = track => `${state.projectId || ''}:${track.id}`;
// faixa sem nenhum clipe fica baixa (sobra altura para as que têm conteúdo); a principal e as que a pessoa redimensionou não mudam
const EMPTY_LANE_H = 24;
let usedTracks = null; // ids das faixas com clipe, refeito a cada render
const laneHeight = track => trackHeights[trackHKey(track)] || (usedTracks && track.role !== 'main' && !usedTracks.has(track.id) ? EMPTY_LANE_H : LANE_H[track.type] || 44);
function saveTrackHeight(track, hgt) {
  const k = trackHKey(track);
  if (hgt === null) delete trackHeights[k]; else trackHeights[k] = Math.round(hgt);
  try { localStorage.setItem(TRACK_H_KEY, JSON.stringify(trackHeights)); } catch {}
}

function kfProps(clip) {
  const base = clip.type === 'audio' ? ['volume'] : ['x', 'y', 'scale', 'rotation', 'opacity'];
  if (clip.type !== 'audio' && clip.mediaName && clipKind(clip) === 'video') base.push('volume');
  for (const k of Object.keys(clip.keyframes || {})) if (!base.includes(k) && clip.keyframes[k].length) base.push(k);
  return base;
}

function showKfFor(track) {
  const c = primaryClip();
  return state.showKf && c && state.selection.size === 1 && c.trackId === track.id ? c : null;
}

/* ---------- Dados assíncronos (waveform / filmstrip) ---------- */

// Forma de onda e tira de miniaturas: o servidor só responde quando termina de gerar (36–51 s medidos numa gravação
// de 46 min com as prévias leves sendo feitas) e cada pedido em espera ocupa uma das 6 conexões que o navegador abre
// com o editor. No máximo 2 por vez, os outros na fila: sobram conexões para a busca dos vídeos e para a API.
const DERIVED_MAX = 2;
let derivedBusy = 0;
const derivedQueue = [];
function derived(path) {
  return new Promise((resolve, reject) => {
    const run = () => { derivedBusy++; api(path).then(resolve, reject).finally(() => { derivedBusy--; derivedQueue.shift()?.(); }); };
    if (derivedBusy < DERIVED_MAX) run(); else derivedQueue.push(run);
  });
}

function getWave(name) {
  if (!waveCache.has(name)) {
    waveCache.set(name, null);
    derived(`/media/waveform?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(name)}`)
      .then(w => { waveCache.set(name, w); scheduleDrawWaves(); }).catch(() => waveCache.set(name, { peaks: [], samplesPerSecond: 20 }));
  }
  return waveCache.get(name);
}
function getStrip(name) {
  if (!stripCache.has(name)) {
    stripCache.set(name, null);
    derived(`/media/filmstrip?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(name)}&meta=1`)
      .then(m => { stripCache.set(name, m); applyStrips(); }).catch(() => stripCache.set(name, false));
  }
  return stripCache.get(name);
}

function applyStrips() {
  for (const el of lanesEl.querySelectorAll('.clip.k-video')) {
    const clip = clipById(el.dataset.id);
    const meta = clip && stripCache.get(clip.mediaName);
    const strip = el.querySelector('.strip');
    if (!clip || !meta || !strip) continue;
    const speed = clip.speedRamp ? C.sourceSpan(clip) / clip.duration : (clip.speed || 1);
    const done = `${clip.mediaName}|${state.zoom}|${clip.inPoint}|${speed}|${Boolean(clip.freeze)}|${meta.duration}|${meta.count}`;
    if (strip._done === done) continue;
    strip._done = done;
    strip.style.backgroundImage = `url(/api/media/filmstrip?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(clip.mediaName)})`;
    if (clip.freeze) {
      strip.style.backgroundSize = `${(meta.count * 100).toFixed(0)}% 100%`;
      strip.style.backgroundPosition = `${-(clip.inPoint / meta.duration) * meta.count * 100}% 0`;
      continue;
    }
    strip.style.backgroundSize = `${px(meta.duration / speed)}px 100%`;
    strip.style.backgroundPosition = `${-px(clip.inPoint / speed)}px 0`;
  }
}

let waveRaf = null;
let lastScrollLeft = 0;

function scheduleDrawWaves() {
  if (waveRaf) return;
  waveRaf = requestAnimationFrame(() => {
    waveRaf = null;
    drawWaves();
  });
}

function drawWaves() {
  if (!scrollEl || !lanesEl) return;
  const viewLeft = scrollEl.scrollLeft - 200;
  const viewRight = scrollEl.scrollLeft + (scrollEl.clientWidth || 1200) + 200;
  for (const cv of lanesEl.querySelectorAll('canvas.wave')) {
    const clipEl = cv.closest('.clip');
    const clip = clipEl && clipById(clipEl.dataset.id);
    const wave = clip && waveCache.get(clip.mediaName);
    if (!clip || !wave || !wave.peaks?.length) continue;
    const leftPx = px(clip.start);
    const durPx = Math.max(2, px(clip.duration));
    if (leftPx + durPx < viewLeft || leftPx > viewRight) continue;
    const w = Math.max(2, Math.min(4096, Math.round(durPx)));
    const hgt = cv.parentElement.clientHeight || 40;
    const drawKey = `${clip.mediaName}:${w}x${hgt}:${clip.inPoint}:${clip.duration}:${clip.speed || 1}:${Boolean(clip.speedRamp)}:${Boolean(clip.freeze)}:${wave.peaks.length}`;
    if (cv.dataset.drawn === drawKey) continue;
    cv.dataset.drawn = drawKey;
    cv.width = w;
    cv.height = hgt;
    cv.style.width = '100%';
    const g = cv.getContext('2d');
    g.clearRect(0, 0, w, hgt);
    g.fillStyle = 'rgba(255,255,255,.72)';
    const sps = wave.samplesPerSecond || 20;
    const span = clip.freeze ? (clip.duration || 1) * (Number(clip.speed) || 1) : C.sourceSpan(clip);
    const mid = hgt * (clip.type === 'audio' ? 0.56 : 0.78);
    const amp = clip.type === 'audio' ? hgt * 0.4 : hgt * 0.2;
    for (let x = 0; x < w; x++) {
      const s0 = Math.floor((clip.inPoint + (x / w) * span) * sps);
      const s1 = Math.max(s0 + 1, Math.floor((clip.inPoint + ((x + 1) / w) * span) * sps));
      let p = 0;
      for (let i = s0; i < s1 && i < wave.peaks.length; i++) if (wave.peaks[i] > p) p = wave.peaks[i];
      const bar = Math.max(0.6, p * amp);
      g.fillRect(x, mid - bar, 1, bar * 2);
    }
  }
}

/* ---------- Renderização ---------- */

function totalWidth() {
  const dur = state.timeline?.duration || 0;
  return Math.max(px(dur + 20), scrollEl.clientWidth + 40, px(state.playhead + 5));
}

// Batidas da grade do projeto (timeline.settings.beatGrid: BPM fixo ou tempos medidos) entre a e b — a mesma conta de
// src/core/audio/beat-track.js › gridBeats, para a régua mostrar exatamente onde montage/retention consideram "no tempo".
function beatsIn(a, b) {
  const grid = state.timeline?.settings?.beatGrid;
  if (!grid) return [];
  const out = [];
  if (Array.isArray(grid.times) && grid.times.length >= 2) {
    const ts = grid.times, d0 = ts[1] - ts[0], d1 = ts[ts.length - 1] - ts[ts.length - 2];
    for (let t = ts[0] - d0; t >= a && d0 > 0.05; t -= d0) out.unshift(t);
    for (const t of ts) if (t >= a && t <= b) out.push(t);
    for (let t = ts[ts.length - 1] + d1; t <= b && d1 > 0.05; t += d1) out.push(t);
    return out.filter(t => t >= a);
  }
  if (!(grid.bpm > 0)) return [];
  const len = 60 / grid.bpm, off = Number(grid.offset) || 0;
  for (let k = Math.ceil((a - off) / len - 1e-6); off + k * len <= b; k++) out.push(off + k * len);
  return out;
}

function drawRuler() {
  const w = scrollEl.clientWidth;
  const dpr = window.devicePixelRatio || 1;
  rulerCanvas.width = w * dpr;
  rulerCanvas.height = RULER_H * dpr;
  rulerCanvas.style.width = `${w}px`;
  rulerCanvas.style.left = `${scrollEl.scrollLeft}px`;
  const g = rulerCanvas.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, RULER_H);
  g.fillStyle = '#0000001f'; g.fillRect(0, 0, w, MARK_H); // faixa dos marcadores um tom abaixo, separada dos tempos
  g.fillStyle = '#ffffff0d'; g.fillRect(0, MARK_H, w, 1);
  const steps = [1 / fps(), 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const major = steps.find(s => s * state.zoom >= 70) || 600;
  const minor = major / (major >= 1 ? 5 : 2);
  const t0 = scrollEl.scrollLeft / state.zoom;
  g.font = '10px "Segoe UI", sans-serif';
  g.textBaseline = 'top';
  for (let t = Math.floor(t0 / minor) * minor; px(t) - scrollEl.scrollLeft < w; t += minor) {
    const x = Math.round(px(t) - scrollEl.scrollLeft) + 0.5;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 0.001;
    g.fillStyle = isMajor ? '#6b6a66' : '#3a3a45';
    g.fillRect(x, MARK_H + (isMajor ? 12 : 17), 1, isMajor ? 12 : 7);
    if (isMajor) {
      g.fillStyle = '#9a9892';
      const m = Math.floor(t / 60);
      const s = t - m * 60;
      g.fillText(major < 1 ? `${m}:${s.toFixed(2).padStart(5, '0').replace('.', ',')}` : `${m}:${String(Math.round(s)).padStart(2, '0')}`, x + 4, MARK_H + 2);
    }
  }
  // grade de batidas: um traço âmbar na base da régua por batida; afastado demais do zoom, só uma a cada 2/4/8…
  const beats = beatsIn(Math.max(0, t0), t0 + w / state.zoom);
  if (beats.length > 1) {
    const gap = (beats[beats.length - 1] - beats[0]) / (beats.length - 1) * state.zoom;
    let every = 1; while (gap * every < 7 && every < 64) every *= 2;
    const first = beatsIn(0, beats[0] + 1e-3).length - 1; // índice global da primeira batida visível: a escolha não "anda" ao rolar
    g.fillStyle = '#eeb879';
    // o "1" do compasso (barPhase escolhido no menu Batidas) ganha um traço mais alto
    const phase = Number(state.timeline?.settings?.beatGrid?.barPhase) || 0;
    beats.forEach((t, i) => {
      const k = first + i;
      if (k % every !== 0) return;
      const bar = ((k - phase) % 4 + 4) % 4 === 0;
      g.fillRect(Math.round(px(t) - scrollEl.scrollLeft), RULER_H - (bar ? 8 : 4), bar ? 2 : 1, bar ? 8 : 4);
    });
  }
  drawRetention();
}

/** Menu do trecho de multicam: trocar o trecho inteiro de câmera, mostrar o visor, desfazer o grupo. */
function multicamItems(c) {
  const mc = groupOf(c);
  if (!mc || c.multicam.audio || state.selection.size !== 1) return [];
  return [
    '-',
    ...mc.angles.filter(a => a.video && a.id !== c.multicam.angle).map(a => ({ label: `Trocar o trecho para ${a.name}`, icon: 'film', action: () => A.switchAngle(c, a.id) })),
    { label: 'Mostrar as câmeras', icon: 'eye', action: showAngles },
    { label: 'Desfazer multicam', action: () => A.breakMulticam(c) }
  ];
}

/** Miniatura do conteúdo de um clipe composto: uma linha por faixa de dentro, os clipes na janela que ele mostra. */
function compoundMap(clip) {
  const data = state.timeline.compounds?.[clip.compound];
  const map = h('div', { class: 'cmp-map' });
  if (!data) return map;
  const in0 = Number(clip.inPoint) || 0, in1 = in0 + clip.duration;
  const rows = [...(data.tracks || [])].sort((a, b) => a.index - b.index);
  const n = Math.max(1, rows.length);
  rows.forEach((tr, i) => {
    for (const c of data.clips || []) {
      if (c.trackId !== tr.id || c.start >= in1 || c.start + c.duration <= in0) continue;
      const a = Math.max(c.start, in0) - in0, b = Math.min(c.start + c.duration, in1) - in0;
      map.append(h('i', { class: `k-${c.type === 'audio' ? 'audio' : c.type === 'text' ? 'text' : c.type === 'graphic' ? 'graphic' : 'video'}`, style: { left: `${px(a)}px`, width: `${Math.max(2, px(b - a))}px`, top: `${(i / n) * 100}%`, height: `calc(${100 / n}% - 2px)` } }));
    }
  });
  return map;
}

function clipElement(clip, track, glue = {}) {
  const kind = clipKind(clip);
  const el = h('div', {
    class: `clip k-${kind}${clip.compound ? ' cmp' : ''}${state.selection.has(clip.id) ? ' sel' : ''}${clip.groupId ? ' grp' : ''}${clip.disabled ? ' disabled' : ''}${clip.audio?.muted && kind !== 'text' && kind !== 'caption' && kind !== 'image' && kind !== 'adjustment' && clip.type === 'audio' ? ' muted' : ''}`,
    dataset: { id: clip.id },
    style: { left: `${px(clip.start)}px`, width: `${Math.max(2, px(clip.duration))}px` }
  });
  // zoom afastado: um clipe de poucos pixels é só o bloco colorido (nada dentro dele caberia)
  if (px(clip.duration) < 6) return el;
  // multicam: a cor da câmera numa faixa no alto do clipe (o corte entre câmeras se lê de longe)
  const mc = groupOf(clip);
  if (mc) { el.classList.add('mc'); el.style.setProperty('--mc', ANGLE_COLORS[Math.max(0, angleIndex(mc, clip.multicam.angle)) % ANGLE_COLORS.length]); }
  if (clip.compound) el.append(compoundMap(clip));
  else if (kind === 'video') { el.append(h('div', { class: 'strip' })); getStrip(clip.mediaName); }
  if (kind === 'image') el.append(h('div', { class: 'strip', style: { backgroundImage: `url(${thumbUrl(clip.mediaName)})`, backgroundSize: 'auto 100%', backgroundRepeat: 'repeat-x' } }));
  const media = clip.mediaName ? mediaByName(clip.mediaName) : null;
  if ((kind === 'audio' || kind === 'music' || (kind === 'video' && media?.audio && !clip.audio?.muted)) && (!clip.freeze || clip.audio?.playDuringFreeze)) {
    let cv = waveEls.get(clip.id);
    if (!cv) { cv = h('canvas', { class: 'wave' }); waveEls.set(clip.id, cv); }
    el.append(cv);
    getWave(clip.mediaName);
  }
  el.append(h('div', { class: 'lbl' }, clip.label || clip.mediaName || 'Clipe'));
  const tags = [];
  const speed = clip.speed || 1;
  if (clip.speedRamp) tags.push('rampa');
  else if (Math.abs(speed - 1) > 0.01) tags.push(`${fmtNum(speed, 2)}x`);
  if (clip.compound) tags.push('composto');
  if (mc && !clip.multicam.audio) tags.push('multicam');
  if (clip.freeze) tags.push('congelado');
  if (clip.mask) tags.push('máscara');
  if (clip.objectMask && clip.objectMask.enabled !== false) tags.push('objeto');
  if (clip.chromaKey?.enabled) tags.push('chroma');
  if (clip.effects?.length) tags.push('fx');
  if (kind === 'adjustment') {
    if (clip.color?.lut?.id && clip.color.lut.enabled !== false) tags.push('LUT');
    if (clip.color?.enabled !== false && (clip.color?.lookId || clip.color?.exposure || clip.color?.contrast || clip.color?.saturation || clip.color?.temperature)) tags.push('Cor');
    if (clip.adjustment?.intensity !== undefined && clip.adjustment.intensity < 99.5) tags.push(`${Math.round(clip.adjustment.intensity)}%`);
    if (clip.disabled) tags.push('inativa');
  }
  if (clip.cameraMove) tags.push(clip.cameraMove.preset);
  if (clip.jlCut) tags.push(`${clip.jlCut.mode}-cut`);
  if (clip.words?.length && clip.style?.kinetic?.mode && clip.style.kinetic.mode !== 'none') tags.push('palavra');
  if (clip.audio?.muted && kind === 'video' && media?.audio) tags.push('sem áudio');
  if (tags.length) el.append(h('div', { class: 'tags' }, tags.map(t => h('i', {}, t))));
  const fin = Math.max(clip.audio?.fadeIn || 0, clip.video?.fadeIn || 0, clip.animation?.in?.duration || 0);
  const fout = Math.max(clip.audio?.fadeOut || 0, clip.video?.fadeOut || 0, clip.animation?.out?.duration || 0);
  if (fin > 0) el.append(h('div', { class: 'fade', style: { left: 0, width: `${px(fin)}px` } }));
  if (fout > 0) el.append(h('div', { class: 'fade out', style: { width: `${px(fout)}px` } }));
  const times = new Set();
  for (const list of Object.values(clip.keyframes || {})) for (const k of list) times.add(k.t);
  for (const t of times) el.append(h('div', { class: 'kfm', style: { left: `${px(t)}px` } }));
  if (hasEnvelope(clip, kind, media)) el.append(envelopeEl(clip, track));
  if (!track.locked) {
    const targets = fadeTargets(clip, kind, media);
    if (targets && px(clip.duration) >= 40) {
      const restL = fadeRest(glue.l), restR = fadeRest(glue.r);
      el.dataset.fl = restL;
      el.dataset.fr = restR;
      el.append(
        h('div', { class: 'fh l', title: 'Fade de entrada: arraste (duplo clique zera)', style: { left: `${Math.max(restL, px(fadeValue(clip, 'in')))}px` } }),
        h('div', { class: 'fh r', title: 'Fade de saída: arraste (duplo clique zera)', style: { right: `${Math.max(restR, px(fadeValue(clip, 'out')))}px` } }));
      el.querySelector('.lbl').style.left = `${restL + 9}px`;
    }
    el.append(h('div', { class: 'edge l' }), h('div', { class: 'edge r' }));
  }
  return el;
}

/* ---------- Fades pelas alças nos cantos do clipe ----------
 * Vídeo com som no próprio clipe: a alça faz o fade da imagem e do som juntos; áudio separado: só o som;
 * texto, imagem e gráficos: só a imagem. Camada de ajuste não tem fade. */
let linkedOf = null, linkedParents = null; // clipes com áudio separado (J/L-cut), por lista de clipes
function hasDetachedAudio(id) {
  const clips = state.timeline.clips;
  if (linkedOf !== clips) { linkedParents = new Set(); for (const c of clips) if (c.linkedTo) linkedParents.add(c.linkedTo); linkedOf = clips; }
  return linkedParents.has(id);
}
function fadeTargets(clip, kind, media) {
  if (kind === 'adjustment') return null;
  if (kind === 'audio' || kind === 'music') return ['audio'];
  if (kind === 'video' && media?.audio && !clip.audio?.muted && !hasDetachedAudio(clip.id)) return ['video', 'audio'];
  return ['video'];
}
const fadeRest = glued => (glued ? 15 : 6);
const fadeValue = (clip, side) => {
  const key = side === 'in' ? 'fadeIn' : 'fadeOut';
  return Math.max(Number(clip.video?.[key]) || 0, Number(clip.audio?.[key]) || 0);
};

/* ---------- Envelope de volume (rubber band) ----------
 * A linha sobre o clipe é o volume dele ao longo do tempo, em dB: sem pontos, arrastar muda o volume do clipe inteiro;
 * Ctrl+clique (ou Alt+clique) cria um ponto; pontos arrastam no tempo e no volume (Shift: só volume); duplo clique apaga.
 * Os pontos são os keyframes de "volume" do clipe: a prévia e a exportação já tocam exatamente esta curva. */
const ENV_MIN_DB = -48, ENV_MAX_DB = 12, ENV_TOP = 10, ENV_BOT = 92;
const ENV_KEY = 'cs-editor-env';
state.showEnv = (() => { try { return localStorage.getItem(ENV_KEY) !== '0'; } catch { return true; } })();
const gainDb = g => (g > 1e-5 ? 20 * Math.log10(g) : -Infinity);
function gainToY(g) {
  const db = gainDb(g);
  const pos = Number.isFinite(db) ? Math.max(0, Math.min(1, (db - ENV_MIN_DB) / (ENV_MAX_DB - ENV_MIN_DB))) : 0;
  return ENV_BOT - pos * (ENV_BOT - ENV_TOP);
}
function yToGain(y) {
  const pos = (ENV_BOT - y) / (ENV_BOT - ENV_TOP);
  if (pos <= 0.003) return 0;
  let db = ENV_MIN_DB + Math.min(1, pos) * (ENV_MAX_DB - ENV_MIN_DB);
  if (Math.abs(db) < 0.6) db = 0; // ímã no 0 dB
  return Math.min(4, Math.round(10 ** (db / 20) * 10000) / 10000);
}
export const fmtDb = g => { const db = gainDb(g); return Number.isFinite(db) ? `${db >= 0.05 ? '+' : db <= -0.05 ? '−' : ''}${fmtDecimal(Math.abs(db), 1)} dB` : '−∞ dB'; };
const envBase = clip => Number(clip.audio?.volume ?? 1);
const envList = clip => (clip.keyframes?.volume || []).slice().sort((a, b) => a.t - b.t);
const envValueAt = (clip, t) => { const list = envList(clip); return list.length ? C.interpolateKeyframes(list, t, envBase(clip)) : envBase(clip); };

function hasEnvelope(clip, kind, media) {
  if (!state.showEnv || !clip.mediaName || clip.audio?.muted) return false;
  if (clip.freeze && !clip.audio?.playDuringFreeze) return false;
  if (kind === 'audio' || kind === 'music') return true;
  // vídeo com som: só o clipe selecionado (a faixa de vídeo mostra a imagem; o envelope não deve cobri-la sempre)
  return kind === 'video' && Boolean(media?.audio) && state.selection.has(clip.id) && state.selection.size === 1;
}

function envelopeEl(clip, track) {
  const wrap = h('div', { class: `env${track.locked ? ' locked' : ''}${envList(clip).length ? ' has-pts' : ''}`, dataset: { env: clip.id } });
  paintEnvelope(wrap, clip);
  if (!track.locked) {
    wrap.addEventListener('pointerdown', ev => envPointerDown(ev, clip.id));
    wrap.addEventListener('dblclick', ev => {
      const pt = ev.target.closest('.env-pt');
      if (!pt) return;
      ev.stopPropagation();
      const c = clipById(clip.id);
      const list = envList(c).filter((_, i) => i !== +pt.dataset.i);
      commitEnvelope(c, list);
    });
    wrap.addEventListener('contextmenu', ev => {
      if (!ev.target.closest('.env-pt, .env-hit')) return;
      ev.preventDefault(); ev.stopPropagation();
      envMenu(ev, clip.id, ev.target.closest('.env-pt'));
    });
  }
  return wrap;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function paintEnvelope(wrap, clip) {
  const W = Math.max(2, px(clip.duration));
  const list = envList(clip);
  const step = Math.max(2, W / 500);
  const coords = [];
  for (let x = 0; x <= W + 0.01; x += step) coords.push(`${x.toFixed(1)},${gainToY(envValueAt(clip, Math.min(clip.duration, x / state.zoom))).toFixed(2)}`);
  if (!coords.length || !coords[coords.length - 1].startsWith(W.toFixed(1))) coords.push(`${W.toFixed(1)},${gainToY(envValueAt(clip, clip.duration)).toFixed(2)}`);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'env-svg');
  svg.setAttribute('viewBox', `0 0 ${W.toFixed(1)} 100`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const poly = (cls, extra = {}) => { const p = document.createElementNS(SVG_NS, 'polyline'); p.setAttribute('class', cls); p.setAttribute('points', coords.join(' ')); for (const [k, v] of Object.entries(extra)) p.setAttribute(k, v); return p; };
  const unity = document.createElementNS(SVG_NS, 'line');
  unity.setAttribute('class', 'env-unity'); unity.setAttribute('x1', '0'); unity.setAttribute('x2', W.toFixed(1));
  unity.setAttribute('y1', gainToY(1).toFixed(2)); unity.setAttribute('y2', gainToY(1).toFixed(2));
  svg.append(unity, poly('env-line'), poly('env-hit'));
  const hit = svg.lastChild;
  hit.setAttribute('data-tip', '1');
  wrap.replaceChildren(svg, ...list.map((k, i) => h('i', { class: 'env-pt', dataset: { i }, title: `${fmtDb(k.v)} · ${fmtDecimal(k.t, 2)} s`, style: { left: `${px(k.t)}px`, top: `${gainToY(k.v)}%` } })));
  wrap.classList.toggle('has-pts', list.length > 0);
  wrap.title = list.length ? '' : `Volume ${fmtDb(envBase(clip))} · arraste a linha · Ctrl+clique cria um ponto`;
}
function repaintEnvelope(clipId) {
  const wrap = lanesEl?.querySelector(`.env[data-env="${CSS.escape(clipId)}"]`);
  const clip = clipById(clipId);
  if (wrap && clip) paintEnvelope(wrap, clip);
  return wrap;
}
function envTip(wrap, text, x, y) {
  let tip = document.querySelector('.env-tip');
  if (!tip) { tip = h('div', { class: 'env-tip' }); document.body.append(tip); }
  if (text == null) { tip.remove(); return; }
  tip.textContent = text;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}
function commitEnvelope(clip, list) {
  if (!list.length) return commit({ type: 'clearKeyframes', clipId: clip.id, property: 'volume' }, 'Envelope de volume');
  return commit({ type: 'applyKeyframes', clipId: clip.id, keyframes: { volume: list.map(k => ({ t: k.t, v: k.v, e: k.e || 'linear' })) }, replaceProperty: true }, 'Envelope de volume');
}
function envMenu(ev, clipId, ptEl) {
  const clip = clipById(clipId);
  if (!clip) return;
  const wrapRect = ev.target.closest('.env').getBoundingClientRect();
  const t = Math.max(0, Math.min(clip.duration, (ev.clientX - wrapRect.left) / state.zoom));
  const list = envList(clip);
  openMenu(ev.clientX, ev.clientY, [
    ptEl ? { label: 'Remover ponto', icon: 'trash', action: () => commitEnvelope(clip, list.filter((_, i) => i !== +ptEl.dataset.i)) }
      : { label: 'Adicionar ponto aqui', icon: 'plus', action: () => commitEnvelope(clip, [...list, { t, v: envValueAt(clip, t), e: 'linear' }]) },
    list.length ? { label: 'Remover todos os pontos', icon: 'reset', action: () => commitEnvelope(clip, []) } : null,
    { label: 'Volume em 0 dB', icon: 'vol', action: () => list.length ? commitEnvelope(clip, list.map(k => ({ ...k, v: 1 }))) : commit({ type: 'setAudio', clipId: clip.id, audio: { volume: 1 } }, 'Volume do clipe') }
  ].filter(Boolean));
}
function envPointerDown(ev, clipId) {
  if (ev.button !== 0) return;
  const onPt = ev.target.closest('.env-pt');
  const onLine = ev.target.closest('.env-hit');
  if (!onPt && !onLine) return; // fora da linha: o clipe se comporta como sempre (mover, aparar)
  ev.preventDefault(); ev.stopPropagation();
  let clip = clipById(clipId);
  if (!clip) return;
  pause();
  if (!state.selection.has(clip.id)) { select(clip.id); clip = clipById(clipId); }
  const rectNow = () => (lanesEl.querySelector(`.env[data-env="${CSS.escape(clipId)}"]`) || ev.target).getBoundingClientRect();
  const r0 = rectNow();
  const tAt = x => Math.max(0, Math.min(clip.duration, (x - r0.left) / state.zoom));
  const yPct = y => ((y - r0.top) / Math.max(1, r0.height)) * 100;
  let list = envList(clip);
  const original = JSON.stringify({ list, base: envBase(clip) });
  let drag;
  if (onPt) {
    drag = { kind: 'point', i: +onPt.dataset.i };
  } else if (ev.ctrlKey || ev.metaKey || ev.altKey) {
    const t = tAt(ev.clientX);
    // primeiro ponto: o início e o fim ficam presos no nível atual, para a linha dobrar só onde se puxa
    if (!list.length) {
      const base = envBase(clip);
      list = [{ t: 0, v: base, e: 'linear' }, { t: clip.duration, v: base, e: 'linear' }].filter(k => Math.abs(k.t - t) > 0.05);
    }
    list = [...list, { t, v: envValueAt(clip, t), e: 'linear' }].sort((a, b) => a.t - b.t);
    drag = { kind: 'point', i: list.findIndex(k => k.t === t), created: true };
  } else if (!list.length) {
    drag = { kind: 'base', y0: gainToY(envBase(clip)) };
  } else {
    const t = tAt(ev.clientX);
    let b = list.findIndex(k => k.t >= t);
    const idx = b <= 0 ? [b === -1 ? list.length - 1 : 0] : [b - 1, b];
    drag = { kind: 'segment', idx, ys: idx.map(i => gainToY(list[i].v)) };
  }
  const startY = ev.clientY;
  if (!clip.keyframes) clip.keyframes = {};
  const apply = () => { if (list.length) clip.keyframes.volume = list; else delete clip.keyframes.volume; };
  if (drag.created) apply();
  const move = e => {
    const dy = yPct(e.clientY) - yPct(startY);
    let label;
    if (drag.kind === 'base') {
      const g = yToGain(drag.y0 + dy);
      clip.audio = { ...(clip.audio || {}), volume: Math.min(3, g) };
      label = fmtDb(clip.audio.volume);
    } else if (drag.kind === 'segment') {
      drag.idx.forEach((i, n) => { list[i] = { ...list[i], v: yToGain(drag.ys[n] + dy) }; });
      label = fmtDb(list[drag.idx[0]].v);
    } else {
      const i = drag.i, k = list[i];
      const lo = i > 0 ? list[i - 1].t + 0.01 : 0, hi = i < list.length - 1 ? list[i + 1].t - 0.01 : clip.duration;
      const t = e.shiftKey ? k.t : Math.max(lo, Math.min(hi, tAt(e.clientX)));
      list[i] = { ...k, t: Math.round(t * 1000) / 1000, v: yToGain(yPct(e.clientY)) };
      label = `${fmtDb(list[i].v)} · ${fmtDecimal(list[i].t, 2)} s`;
    }
    apply();
    repaintEnvelope(clipId);
    envTip(null, label, e.clientX + 14, e.clientY - 26);
    requestRender();
    drag.moved = true;
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    envTip(null, null);
    const now = JSON.stringify({ list, base: envBase(clip) });
    if (now === original) return;
    if (drag.kind === 'base') commit({ type: 'setAudio', clipId: clip.id, audio: { volume: clip.audio.volume } }, 'Volume do clipe');
    else commitEnvelope(clip, list);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

/* ---------- Retenção do público (vídeo publicado) ---------- */

const clock = t => { t = Math.max(0, t); return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`; };
const cssVar = (name, fallback) => { try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; } catch { return fallback; } };
const withAlpha = (color, a) => { const m = /^#([0-9a-f]{6})$/i.exec(color); if (!m) return color; const n = parseInt(m[1], 16); return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`; };

/** Busca a curva do último vídeo enviado deste projeto. Sem vídeo, sem conta ou sem permissão: a faixa simplesmente não aparece. */
async function loadRetention() {
  const pid = state.projectId;
  if (!pid) return;
  retentionProject = pid; retentionAt = Date.now();
  let next = null;
  try { const r = await api('/publishing', { json: { action: 'retention', projectId: pid } }); next = r?.available && r.points?.length ? r : null; }
  catch { next = null; }
  if (pid !== state.projectId) return;
  const changed = Boolean(next) !== Boolean(retention) || (next && (next.fetchedAt !== retention?.fetchedAt || next.timelineChanged !== retention?.timelineChanged));
  retention = next;
  if (changed) render(); else updateBar();
}

const retentionNear = t => retention.points.reduce((best, p) => (Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best), retention.points[0]);
const retentionBand = t => [...(retention.insights?.drops || []).map(d => ({ ...d, kind: 'drop' })), ...(retention.insights?.peaks || []).map(d => ({ ...d, kind: 'peak' }))].find(b => t >= b.at - 0.3 && t <= b.until + 0.3) || null;

function retentionText(t) {
  const p = retentionNear(t), band = retentionBand(t);
  const parts = [clock(p.t), `${Math.round(p.watch * 100)}% assistindo`];
  if (Number.isFinite(p.relative)) parts.push(p.relative >= 0.6 ? 'acima do típico' : p.relative <= 0.4 ? 'abaixo do típico' : 'na média');
  if (band) parts.push(`${band.kind === 'drop' ? 'queda' : 'volta'} de ${Math.round(Math.abs(band.change) * 100)} pts${band.spoken ? ` · “${band.spoken}”` : ''}`);
  return { p, text: parts.join(' · ') };
}

function retentionRow() {
  const r = retention, changed = r.timelineChanged === true;
  const avg = Number.isFinite(r.averageViewPercentage) ? ` · média de ${Math.round(r.averageViewPercentage)}% assistido` : '';
  const title = `Retenção do vídeo publicado (${r.views || 0} visualizações${avg}): quanto do público ainda assiste em cada instante. Vermelho: onde saíram; verde: onde voltaram. Clique para ir ao ponto.${changed ? ' A timeline mudou depois do envio: os instantes podem não bater com o que está aqui.' : ''}`;
  const head = h('div', { class: `th ret-h${changed ? ' changed' : ''}`, style: { height: `${RET_H}px` }, title },
    h('span', { class: 'dot', style: { background: 'var(--cs-chart-1)' } }),
    h('span', { class: 'nm' }, 'Retenção'),
    changed ? h('span', { class: 'ret-warn', 'aria-label': 'A timeline mudou depois do envio', html: icon('alert', 12) }) : null,
    r.accountId && r.videoId ? h('button', { class: 'ib', title: 'Desempenho do vídeo', 'aria-label': 'Desempenho do vídeo', html: icon('insight'), onclick: () => openVideoInsights({ accountId: r.accountId, videoId: r.videoId, title: r.title }) }) : null,
    h('button', { class: 'ib', title: 'Ocultar a retenção', 'aria-label': 'Ocultar a retenção', html: icon('eyeoff'), onclick: () => toggleRetention(false) }));
  retCanvas = h('canvas', { class: 'ret-canvas' });
  const read = h('div', { class: 'ret-read', hidden: true });
  const cursor = h('div', { class: 'ret-cursor', hidden: true });
  const lane = h('div', { class: 'lane ret-lane', style: { height: `${RET_H}px` }, 'aria-label': 'Retenção do público' }, retCanvas, cursor, read);
  lane.addEventListener('pointermove', ev => {
    const { p, text } = retentionText(timeAt(ev.clientX));
    read.textContent = text; read.hidden = false; cursor.hidden = false;
    const x = px(p.t);
    cursor.style.transform = `translateX(${x}px)`;
    const room = scrollEl.scrollLeft + scrollEl.clientWidth - x;
    read.style.left = `${x}px`;
    read.classList.toggle('flip', room < read.offsetWidth + 24);
  });
  lane.addEventListener('pointerleave', () => { read.hidden = true; cursor.hidden = true; });
  return [head, lane];
}

function drawRetention() {
  if (!retention || !retCanvas?.isConnected) return;
  const w = scrollEl.clientWidth, hgt = RET_H - 1, dpr = window.devicePixelRatio || 1;
  retCanvas.width = w * dpr; retCanvas.height = hgt * dpr;
  retCanvas.style.width = `${w}px`; retCanvas.style.height = `${hgt}px`; retCanvas.style.left = `${scrollEl.scrollLeft}px`;
  const g = retCanvas.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, hgt);
  const x0 = scrollEl.scrollLeft, X = t => px(t) - x0;
  const pts = retention.points, top = Math.max(1, ...pts.map(p => p.watch));
  const Y = v => hgt - 2 - (v / top) * (hgt - 6);
  const series = cssVar('--cs-chart-1', '#3987e5');
  for (const [list, color] of [[retention.insights?.drops, cssVar('--cs-danger', '#ec6b5f')], [retention.insights?.peaks, cssVar('--cs-ok', '#62c48b')]]) {
    g.fillStyle = withAlpha(color, 0.16);
    for (const b of list || []) g.fillRect(Math.round(X(b.at)), 0, Math.max(2, Math.round(X(b.until) - X(b.at))), hgt);
  }
  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p.watch)) : g.moveTo(X(p.t), Y(p.watch))));
  g.lineJoin = 'round'; g.lineCap = 'round'; g.lineWidth = 2; g.strokeStyle = series;
  g.stroke();
  g.lineTo(X(pts[pts.length - 1].t), hgt); g.lineTo(X(pts[0].t), hgt); g.closePath();
  g.fillStyle = withAlpha(series, 0.18);
  g.fill();
}

function toggleRetention(on = !showRetention) {
  showRetention = on;
  try { localStorage.setItem(TL_RET_KEY, on ? '1' : '0'); } catch {}
  render();
}

// nomes padrão cabem na coluna estreita; os renomeados pelo usuário aparecem como estão
const SHORT_TRACK = { 'Vídeo principal': 'Principal', 'Vídeo 2': 'B-roll', 'Sobreposição': 'Sobrepor', 'Áudio / Voz': 'Voz', 'Efeitos sonoros': 'Efeitos' };

function resizeTrack(ev, track) {
  ev.preventDefault();
  ev.stopPropagation();
  const grip = ev.currentTarget;
  const head = grip.parentElement;
  const lane = lanesEl.querySelector(`.lane[data-track="${CSS.escape(track.id)}"]:not(.kfl)`);
  const y0 = ev.clientY, h0 = laneHeight(track);
  let hgt = h0;
  try { grip.setPointerCapture(ev.pointerId); } catch {}
  grip.classList.add('drag');
  const move = e => {
    hgt = Math.max(TRACK_H_MIN, Math.min(TRACK_H_MAX, h0 + e.clientY - y0));
    head.style.height = `${hgt}px`;
    if (lane) lane.style.height = `${hgt}px`;
  };
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    grip.removeEventListener('pointercancel', up);
    grip.classList.remove('drag');
    if (Math.abs(hgt - h0) >= 1) { saveTrackHeight(track, hgt === (LANE_H[track.type] || 44) ? null : hgt); render(); }
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
  grip.addEventListener('pointercancel', up);
}

/* ---------- Janela de clipes ----------
 * Só os clipes perto da área visível viram elementos (a área visível mais uma tela de folga de cada lado). Num
 * projeto de 2.000 clipes isso é a diferença entre montar ~100 elementos e montar todos a cada edição. Ao rolar
 * para fora da folga a janela é refeita; durante um arraste ela só cresce, para não trocar o elemento arrastado.
 *
 * Depois de uma edição (evento 'timeline') o elemento de um clipe que não mudou é reaproveitado: o servidor devolve
 * só os clipes alterados e os outros continuam sendo os mesmos objetos. `domEpoch` sobe em todo redesenho pedido
 * à mão (zoom, altura de faixa, fim de arraste...) e invalida tudo de uma vez.
 */
let laneRows = []; // { lane, key, track, clips (ordenados por início) } de cada faixa, na ordem da tela
let win = { l: 0, r: 0, pad: 0 };
let domEpoch = 0;
function fillLanes({ keep = false } = {}) {
  const view = scrollEl.clientWidth || 1200;
  const pad = Math.max(600, view * 0.6);
  const l = scrollEl.scrollLeft - pad, r = scrollEl.scrollLeft + view + pad;
  win = { l, r, pad };
  const have = keep ? new Set([...lanesEl.querySelectorAll('.clip')].map(e => e.dataset.id)) : null;
  for (const { lane, track, clips } of laneRows) {
    const old = new Map();
    for (const el of [...lane.children]) {
      if (el.classList.contains('trans')) el.remove();
      else if (!keep && el.classList.contains('clip')) old.set(el.dataset.id, el);
    }
    const canTrans = track.type !== 'audio' && track.type !== 'caption' && !track.locked;
    const frag = document.createDocumentFragment(), marks = [];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const x = px(clip.start);
      if (x > r) break;
      if (x + Math.max(2, px(clip.duration)) < l) continue;
      const prev = clips[i - 1], next = clips[i + 1];
      if (!have?.has(clip.id)) {
        // colado no vizinho: a alça de fade fica mais para dentro e não cobre o "+" da transição no corte
        const glue = { l: Boolean(prev && Math.abs(prev.start + prev.duration - clip.start) < NEAR), r: Boolean(next && Math.abs(clip.start + clip.duration - next.start) < NEAR) };
        // tudo de que o elemento depende além do próprio clipe; composto mostra clipes de dentro: sempre refeito
        const media = clip.mediaName ? mediaByName(clip.mediaName) : null;
        const key = clip.compound ? null : `${domEpoch}|${state.zoom}|${glue.l ? 1 : 0}${glue.r ? 1 : 0}|${track.locked ? 1 : 0}|${track.role || ''}|${media?.audio ? 1 : 0}|${hasDetachedAudio(clip.id) ? 1 : 0}|${state.showEnv && hasEnvelope(clip, clipKind(clip), media) ? 1 : 0}`;
        const was = old.get(clip.id);
        if (was && key && was._clip === clip && was._key === key) {
          old.delete(clip.id);
          was.classList.toggle('sel', state.selection.has(clip.id));
        } else {
          const el = clipElement(clip, track, glue);
          el._clip = clip; el._key = key;
          frag.append(el);
        }
      }
      if (!canTrans) continue;
      const has = clip.transitionIn?.type && clip.transitionIn.type !== 'none';
      if (!has && !clips.some(o => o !== clip && Math.abs(o.start + o.duration - clip.start) < 0.045)) continue;
      marks.push(h('div', { class: `trans${has ? '' : ' empty'}`, dataset: { clip: clip.id }, title: has ? `Transição: ${TR_META[clip.transitionIn.type]?.label || clip.transitionIn.type} (${clip.transitionIn.duration}s)` : 'Adicionar transição', style: { left: `${x}px` } }, has ? (TR_META[clip.transitionIn.type]?.letter || 'T') : '+'));
    }
    for (const el of old.values()) el.remove();
    frag.append(...marks);
    lane.append(frag);
  }
  if (!keep) for (const [id, cv] of waveEls) if (!cv.isConnected) waveEls.delete(id);
}
/** Refaz a janela quando a área visível chega perto da borda do que está montado. */
function checkWindow(dragging = false) {
  if (!laneRows.length) return;
  const sl = scrollEl.scrollLeft, edge = win.pad / 3;
  if (sl >= win.l + edge && sl + (scrollEl.clientWidth || 1200) <= win.r - edge) return;
  fillLanes({ keep: dragging });
  applyStrips();
  scheduleDrawWaves();
}

function render({ reuse = false } = {}) {
  const tl = state.timeline;
  if (!tl || !scrollEl) return;
  if (!reuse) domEpoch++;
  const tracks = sortedTracks();
  contentEl.style.width = `${totalWidth()}px`;
  headsInner.replaceChildren();
  const oldLanes = new Map(laneRows.map(r => [r.key, r.lane]));
  const rows = []; // filhos de lanesEl, na ordem
  laneRows = [];
  const byTrack = new Map();
  for (const c of tl.clips) (byTrack.get(c.trackId) || byTrack.set(c.trackId, []).get(c.trackId)).push(c);
  usedTracks = new Set(byTrack.keys());
  retCanvas = null;
  if (retention && showRetention) { const [head, lane] = retentionRow(); headsInner.append(head); rows.push(lane); }

  hiddenEmptyCount = 0;
  for (const track of tracks) {
    const isEmpty = track.role !== 'main' && !usedTracks.has(track.id) && !showKfFor(track);
    if (hideEmptyTracks && !dragReveal && isEmpty) { hiddenEmptyCount++; continue; }
    const hgt = laneHeight(track);
    const isAudio = track.type === 'audio';
    const color = { video: 'var(--c-video)', overlay: 'var(--c-image)', adjustment: '#a78bfa', text: 'var(--c-text)', caption: 'var(--c-caption)', audio: track.role === 'music' ? 'var(--c-music)' : 'var(--c-audio)' }[track.type];
    const upd = patch => commit({ type: 'updateTrack', trackId: track.id, ...patch }, 'Faixa atualizada');
    headsInner.append(h('div', { class: 'th', style: { height: `${hgt}px` }, dataset: { track: track.id }, oncontextmenu: ev => trackMenu(ev, track) },
      h('span', { class: 'dot', style: { background: color } }),
      h('span', { class: `nm${track.role === 'main' ? ' main' : ''}`, title: `${track.name} (${track.type || 'faixa'}) — clique direito para opções` }, SHORT_TRACK[track.name] || track.name),
      h('button', { class: `ib${track.locked ? ' on' : ''}`, title: track.locked ? 'Desbloquear faixa' : 'Bloquear faixa', onclick: () => upd({ locked: !track.locked }), html: icon(track.locked ? 'lock' : 'unlock') }),
      isAudio ? null : h('button', { class: `ib${track.hidden ? ' on' : ''}`, title: track.hidden ? 'Mostrar faixa' : 'Ocultar faixa', onclick: () => upd({ hidden: !track.hidden }), html: icon(track.hidden ? 'eyeoff' : 'eye') }),
      track.type === 'text' || track.type === 'caption' ? null : h('button', { class: `ib${track.muted ? ' on' : ''}`, title: track.muted ? 'Ativar som' : 'Silenciar faixa', onclick: () => upd({ muted: !track.muted }), html: icon(track.muted ? 'mute' : 'vol') }),
      h('div', { class: 'th-grip', title: 'Arraste para mudar a altura da faixa (duplo clique volta ao padrão)', onpointerdown: ev => resizeTrack(ev, track), ondblclick: () => { saveTrackHeight(track, null); render(); } })
    ));
    const laneKey = `${domEpoch}|${track.id}|${hgt}|${track.locked ? 1 : 0}`;
    const lane = oldLanes.get(laneKey) || h('div', { class: `lane${track.locked ? ' locked' : ''}`, style: { height: `${hgt}px` }, dataset: { track: track.id } });
    laneRows.push({ lane, key: laneKey, track, clips: (byTrack.get(track.id) || []).sort((a, b) => a.start - b.start) });
    rows.push(lane);

    const kc = showKfFor(track);
    if (kc) {
      for (const prop of kfProps(kc)) {
        // clicar no nome abre a linha como gráfico de valor (uma propriedade por vez)
        const graph = state.kfGraph === prop;
        headsInner.append(h('button', { type: 'button', class: `th kfh${graph ? ' on' : ''}`, style: { height: `${graph ? GRAPH_H : KF_ROW_H}px` }, title: graph ? 'Fechar o gráfico' : 'Abrir o gráfico de valor: arraste os pontos e as alças da curva', 'aria-expanded': graph ? 'true' : 'false', onclick: () => { state.kfGraph = graph ? null : prop; render({ reuse: true }); } },
          h('span', { class: 'kfh-caret' }, graph ? '▾' : '▸'), KF_LABELS[prop] || prop));
        if (graph) { rows.push(graphLane(kc, prop, px, KF_LABELS[prop] || prop)); continue; }
        const row = h('div', { class: 'lane kfl', style: { height: `${KF_ROW_H}px` }, dataset: { kfclip: kc.id, prop } },
          h('div', { class: 'kf-span', style: { left: `${px(kc.start)}px`, width: `${px(kc.duration)}px` } }));
        (kc.keyframes?.[prop] || []).forEach((k, i) => {
          const on2 = activeKf && activeKf.clipId === kc.id && activeKf.prop === prop && activeKf.index === i;
          row.append(h('div', { class: `kfd${on2 ? ' on' : ''}`, dataset: { index: i }, title: `${KF_LABELS[prop] || prop}: ${typeof k.v === 'number' ? fmtNum(k.v, 3) : k.v} em ${fmtDecimal(k.t, 2)} s (${k.e || 'linear'})`, style: { left: `${px(kc.start + k.t)}px` } }));
        });
        rows.push(row);
      }
    }
  }
  if (hiddenEmptyCount > 0) {
    headsInner.append(h('button', {
      type: 'button',
      class: 'th th-hidden-note',
      title: 'Mostrar todas as faixas vazias',
      onclick: () => {
        hideEmptyTracks = false;
        try { localStorage.setItem(TL_HIDE_EMPTY_KEY, '0'); } catch {}
        render();
      }
    }, `+ ${hiddenEmptyCount} ${hiddenEmptyCount === 1 ? 'faixa vazia oculta' : 'faixas vazias ocultas'}`));
    rows.push(h('div', { class: 'lane lane-hidden-note', style: { height: '24px' } }));
  }
  // as faixas só são recolocadas quando a sequência muda (recolocar refaz o layout de tudo dentro delas)
  if (rows.length !== lanesEl.children.length || rows.some((n, i) => lanesEl.children[i] !== n)) lanesEl.replaceChildren(...rows);

  // marcadores
  rulerEl.querySelectorAll('.marker, .prot-range').forEach(m => m.remove());
  // trechos protegidos pelo usuário (Direção): faixa no topo da régua
  for (const r of tl.protectedRanges || []) rulerEl.append(h('div', { class: `prot-range${r.grant && Date.parse(r.grant.until) > Date.now() ? ' granted' : ''}`, title: `Protegido: ${r.note || 'trecho aprovado'} (${fmtDecimal(r.start, 2)}–${fmtDecimal(r.end, 2)} s)`, style: { left: `${px(r.start)}px`, width: `${Math.max(2, px(r.end) - px(r.start))}px` } }));
  // nome ao lado da bandeira quando cabe até o próximo marcador; capítulo tem bandeira própria
  const sortedMarkers = [...(tl.markers || [])].sort((a, b) => a.time - b.time);
  sortedMarkers.forEach((m, i) => {
    const next = sortedMarkers[i + 1];
    const room = (next ? px(next.time) : px(tl.duration) + 400) - px(m.time) - 14;
    const color = m.color || '#eeb879';
    const tip = [m.label, m.category === 'chapter' ? 'Capítulo' : null, m.note].filter(Boolean).join(' · ');
    rulerEl.append(h('div', { class: `marker${m.category === 'chapter' ? ' is-chapter' : ''}`, title: `${tip}\nDuplo clique para editar`, dataset: { marker: m.id }, style: { left: `${px(m.time)}px` } },
      h('i', { class: 'marker-flag', style: { background: color } }),
      h('i', { class: 'marker-stem', style: { background: color } }),
      room > 36 ? h('span', { class: 'marker-label', style: { maxWidth: `${Math.min(180, room)}px`, borderLeftColor: color } }, m.label) : null));
  });
  // cortes: faixa colorida no alto da régua e linha onde cada um começa
  const nCuts = drawCutBands(rulerEl, contentEl, px);
  if (barEls.cuts) { barEls.cuts.hidden = !nCuts; barEls.cuts.textContent = nCuts ? `Cortes ${nCuts}` : 'Cortes'; }
  let empty = contentEl.querySelector('.tl-empty');
  if (!tl.clips.length) {
    if (!empty) contentEl.append(h('div', { class: 'tl-empty' }, 'Arraste vídeos, imagens, áudios ou textos da biblioteca para cá'));
  } else empty?.remove();

  fillLanes();
  drawRuler();
  drawRange();
  updatePlayhead();
  applyStrips();
  scheduleDrawWaves();
  updateBar();
}

/** Trecho marcado (I/O ou texto selecionado na transcrição): faixa na régua e véu sobre as faixas. */
function drawRange() {
  if (!rangeEl) return;
  const r = currentRange();
  rangeEl.hidden = rangeVeil.hidden = !r;
  if (!r) return;
  const left = px(r.start), width = Math.max(2, px(r.end) - px(r.start));
  for (const el of [rangeEl, rangeVeil]) Object.assign(el.style, { left: `${left}px`, width: `${width}px` });
  rangeEl.classList.toggle('from-text', r.source === 'transcript');
  rangeEl.title = `${r.source === 'transcript' ? 'Texto selecionado' : 'Trecho marcado'}: ${fmtTime(r.start)}–${fmtTime(r.end)} (${fmtDecimal(r.end - r.start, 1)} s) · Ctrl+Shift+C copia para o agente`;
}

function updatePlayhead(follow = false) {
  if (!playheadEl) return;
  const x = px(state.playhead);
  playheadEl.style.transform = `translateX(${x}px)`;
  if (follow) {
    const left = scrollEl.scrollLeft;
    const w = scrollEl.clientWidth;
    if (x > left + w - 30 || x < left) scrollEl.scrollLeft = Math.max(0, x - 60);
  }
}

function updateBar() {
  if (!barEls.undo) return;
  barEls.undo.disabled = !canUndo();
  barEls.redo.disabled = !canRedo();
  // o nome da edição que o Ctrl+Z vai desfazer fica no tooltip (o aviso some rápido)
  const last = String(state.timeline?.lastSummary || '');
  const name = /^((Desfazer|Refazer): )+/.test(last) ? (state.timeline.originSummary || '') : last;
  barEls.undo.title = canUndo() && name ? `Desfazer: ${name} (Ctrl+Z)` : 'Desfazer (Ctrl+Z)';
  const has = state.selection.size > 0;
  for (const k of ['del', 'ripple', 'dup']) barEls[k].disabled = !has;
  barEls.snap.classList.toggle('on', state.snap);
  barEls.magnet?.classList.toggle('on', Boolean(state.magnet));
  barEls.magnet?.setAttribute('aria-pressed', String(Boolean(state.magnet)));
  const tool = state.tlTool || 'select';
  const TRIM_LABELS = { roll: ['Rolar (R)', 'roll'], slip: ['Slip (Y)', 'slip'], slide: ['Slide (U)', 'slide'] };
  if (barEls.tools?.select) {
    barEls.tools.select.classList.toggle('on', tool === 'select');
    barEls.tools.select.setAttribute('aria-pressed', String(tool === 'select'));
  }
  if (barEls.trimMenu) {
    const activeTrim = TRIM_LABELS[tool];
    barEls.trimMenu.classList.toggle('on', Boolean(activeTrim));
    barEls.trimMenu.setAttribute('aria-pressed', String(Boolean(activeTrim)));
    barEls.trimMenu.innerHTML = `${icon(activeTrim ? activeTrim[1] : 'roll', 13)}<span>${activeTrim ? activeTrim[0] : 'Aparar'}</span>${icon('chevron', 11)}`;
  }
  if (scrollEl) for (const t of ['roll', 'slip', 'slide']) scrollEl.classList.toggle(`tool-${t}`, t === tool);
  if (barEls.emptyTracks) {
    const totalEmpty = (state.timeline?.tracks || []).filter(tr => tr.role !== 'main' && !(usedTracks && usedTracks.has(tr.id))).length;
    barEls.emptyTracks.classList.toggle('on', hideEmptyTracks);
    barEls.emptyTracks.setAttribute('aria-pressed', String(hideEmptyTracks));
    barEls.emptyTracks.disabled = !hideEmptyTracks && totalEmpty === 0;
    barEls.emptyTracks.textContent = hideEmptyTracks
      ? (hiddenEmptyCount ? `Mostrar vazias (+${hiddenEmptyCount})` : 'Ocultando vazias')
      : (totalEmpty ? `Ocultar vazias (${totalEmpty})` : 'Ocultar vazias');
  }
  if (barEls.ret) { barEls.ret.hidden = !retention; barEls.ret.classList.toggle('on', showRetention); }
  barEls.kf.classList.toggle('on', Boolean(state.showKf));
  barEls.env?.classList.toggle('on', Boolean(state.showEnv));
  barEls.mixer?.classList.toggle('on', mixerOpen());
  barEls.zoom.value = Math.log(state.zoom);
}

function setZoom(z, anchorClientX = null) {
  const prev = state.zoom;
  const next = Math.max(4, Math.min(600, z));
  if (Math.abs(next - prev) < 0.001) return;
  const rect = scrollEl.getBoundingClientRect();
  const ax = anchorClientX === null ? px(state.playhead) - scrollEl.scrollLeft : anchorClientX - rect.left;
  const t = (scrollEl.scrollLeft + ax) / prev;
  state.zoom = next;
  // a rolagem vai para o lugar antes de desenhar: a janela de clipes é montada em torno dela
  contentEl.style.width = `${totalWidth()}px`;
  scrollEl.scrollLeft = Math.max(0, t * next - ax);
  render();
  drawRuler();
}

export function zoomBy(f) { setZoom(state.zoom * f); }
export function zoomFit() {
  const dur = Math.max(1, state.timeline?.duration || 10);
  setZoom((scrollEl.clientWidth - 60) / dur);
  scrollEl.scrollLeft = 0;
}

/* ---------- Snapping ---------- */

function snapPoints(excludeIds = new Set()) {
  const pts = [0, state.playhead];
  for (const c of state.timeline.clips) {
    if (excludeIds.has(c.id)) continue;
    pts.push(c.start, c.start + c.duration);
  }
  for (const m of state.timeline.markers || []) pts.push(m.time);
  // com grade de batidas no projeto, arrastar e aparar também encaixam na batida (só quando elas estão separadas o bastante para escolher)
  const grid = state.timeline.settings?.beatGrid, beatLen = grid?.bpm > 0 ? 60 / grid.bpm : 0;
  if (beatLen * state.zoom >= 20 && scrollEl) pts.push(...beatsIn(Math.max(0, scrollEl.scrollLeft / state.zoom - 2), (scrollEl.scrollLeft + scrollEl.clientWidth) / state.zoom + 2));
  return pts;
}

function snapTime(t, pts, disabled = false) {
  if (!state.snap || disabled) return { t, hit: null };
  const thr = 8 / state.zoom;
  let best = null;
  for (const p of pts) if (Math.abs(p - t) <= thr && (best === null || Math.abs(p - t) < Math.abs(best - t))) best = p;
  return best === null ? { t, hit: null } : { t: best, hit: best };
}

function showSnap(t) {
  if (t === null || t === undefined) { snapEl.style.display = 'none'; return; }
  snapEl.style.display = 'block';
  snapEl.style.left = `${px(t)}px`;
}

/* ---------- Aparar: limites e prévia (espelham timeline-ops-ext no servidor) ---------- */

const NEAR = 0.045; // mesma tolerância do servidor para "clipes colados"
const frameLen = () => 1 / fps();
const usesSource = c => Boolean(c.mediaName && c.mediaKind !== 'image' && !c.freeze);
const mediaLen = c => +c.mediaDuration || mediaByName(c.mediaName)?.duration || 0;
const clipSpeed = c => (c.speedRamp ? C.sourceSpan(c) / Math.max(0.001, c.duration) : (Number(c.speed) || 1));

function maxDurOf(c) {
  if (!usesSource(c) || c.audio?.loop || !(mediaLen(c) > 0)) return Infinity;
  return Math.max(1 / 240, (mediaLen(c) - (Number(c.inPoint) || 0)) / clipSpeed(c));
}
/** Quanto o início pode recuar (material antes do ponto de entrada). */
function headRoomOf(c) {
  if (!usesSource(c)) return Infinity;
  const speed = c.speedRamp ? C.speedAt(c, 0) : (Number(c.speed) || 1);
  return Math.max(0, (Number(c.inPoint) || 0) / speed);
}
const tailRoomOf = c => Math.max(0, maxDurOf(c) - c.duration);

/** Vizinhos na mesma faixa: `p`/`n` os mais próximos, `prev`/`next` só quando colados. */
function neighborsOf(c) {
  const end = c.start + c.duration;
  const others = state.timeline.clips.filter(o => o.trackId === c.trackId && o.id !== c.id).sort((a, b) => a.start - b.start);
  const before = others.filter(o => o.start + o.duration <= c.start + NEAR);
  const p = before[before.length - 1] || null;
  const n = others.find(o => o.start >= end - NEAR) || null;
  return { p, n, prev: p && Math.abs(p.start + p.duration - c.start) < NEAR ? p : null, next: n && Math.abs(n.start - end) < NEAR ? n : null };
}

/** Cópia da timeline com os clipes alterados (só para o monitor; nada é enviado). */
function previewTimeline(patches) {
  const tl = state.timeline;
  return { ...tl, clips: tl.clips.map(c => (patches[c.id] ? { ...c, ...patches[c.id] } : c)) };
}
/** Novo início de um clipe de origem aparado pela esquerda em `delta` segundos de timeline. */
const inPointAfter = (c, delta) => (usesSource(c) && !c.speedRamp ? Math.max(0, (Number(c.inPoint) || 0) + delta * (Number(c.speed) || 1)) : c.inPoint);

/** Elementos que andam junto num ripple: mesma faixa e, com sync, as outras faixas desbloqueadas (áudio vinculado segue o pai). */
function rippleCandidates(clip, sync) {
  const locked = new Set(state.timeline.tracks.filter(t => t.locked).map(t => t.id));
  const kidsOf = new Map();
  for (const k of state.timeline.clips) if (k.linkedTo) (kidsOf.get(k.linkedTo) || kidsOf.set(k.linkedTo, []).get(k.linkedTo)).push(k);
  const els = new Map([...lanesEl.querySelectorAll('.clip')].map(e => [e.dataset.id, e]));
  const list = [];
  for (const c of state.timeline.clips) {
    if (c.id === clip.id || c.linkedTo) continue;
    if (c.trackId !== clip.trackId && (!sync || locked.has(c.trackId))) continue;
    list.push({ c, el: els.get(c.id), start: c.start, kids: (kidsOf.get(c.id) || []).map(k => ({ c: k, el: els.get(k.id), start: k.start })) });
  }
  return list;
}
function applyRipple(list, cutPoint, d) {
  const patches = {};
  for (const r of list) {
    const shift = r.start >= cutPoint - 0.0005 ? d : 0;
    if (r.el) r.el.style.left = `${px(r.start + shift)}px`;
    if (shift) patches[r.c.id] = { start: r.start + shift };
    for (const k of r.kids) {
      if (k.el) k.el.style.left = `${px(k.start + shift)}px`;
      if (shift) patches[k.c.id] = { start: k.start + shift };
    }
  }
  return patches;
}

let trimTip = null;
const signedTc = d => `${d < -1e-6 ? '−' : '+'}${fmtTime(Math.abs(d), fps())}`;
function showTrimTip(clientX, lines) {
  if (!lines) { trimTip?.remove(); trimTip = null; return; }
  if (!trimTip) { trimTip = h('div', { class: 'tl-trim-tip' }); scrollEl.parentElement.append(trimTip); }
  trimTip.textContent = lines;
  const host = scrollEl.parentElement.getBoundingClientRect();
  const lanes = scrollEl.getBoundingClientRect();
  trimTip.style.left = `${Math.max(4, Math.min(host.width - trimTip.offsetWidth - 4, clientX - host.left + 12))}px`;
  trimTip.style.top = `${lanes.top - host.top + RULER_H + 4}px`;
}

function commitFade(clip, side, targets, v) {
  const key = side === 'in' ? 'fadeIn' : 'fadeOut';
  const op = { type: 'setClip', clipId: clip.id };
  for (const sec of targets) op[sec] = { [key]: Math.round(v * 1000) / 1000 };
  return commit(op, side === 'in' ? 'Fade de entrada' : 'Fade de saída');
}

/* ---------- Interações por ponteiro ---------- */

function bindPointer() {
  let drag = null;

  scrollEl.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    const target = ev.target;
    const tNow = timeAt(ev.clientX);

    if (target.closest('.ruler')) {
      const marker = target.closest('.marker');
      const band = !marker && target.closest('.cut-band');
      if (band) { // clique na faixa do corte: marca o trecho dele e leva a agulha ao começo
        pause();
        goToCut(band.dataset.cut);
        return;
      }
      if (marker) {
        const m = state.timeline.markers.find(x => x.id === marker.dataset.marker);
        drag = { type: 'marker', marker: m, el: marker, moved: false };
      } else {
        pause();
        drag = { type: 'scrub' };
        setPlayhead(snapFrame(tNow), { scrub: true });
      }
      scrollEl.setPointerCapture(ev.pointerId);
      return;
    }

    if (target.closest('.ret-lane')) { // a faixa de retenção funciona como a régua: clique leva o playhead ao ponto
      pause();
      drag = { type: 'scrub' };
      setPlayhead(snapFrame(tNow), { scrub: true });
      scrollEl.setPointerCapture(ev.pointerId);
      return;
    }

    const kfd = target.closest('.kfd');
    if (kfd) {
      const row = kfd.closest('.kfl');
      const clip = clipById(row.dataset.kfclip);
      const index = +kfd.dataset.index;
      activeKf = { clipId: clip.id, prop: row.dataset.prop, index };
      drag = { type: 'kf', clip, prop: row.dataset.prop, index, el: kfd, t0: clip.keyframes[row.dataset.prop][index].t, moved: false };
      state.busy = true;
      scrollEl.setPointerCapture(ev.pointerId);
      lanesEl.querySelectorAll('.kfd.on').forEach(e => e.classList.remove('on'));
      kfd.classList.add('on');
      return;
    }

    const trans = target.closest('.trans');
    if (trans) {
      // escolha rápida ali mesmo: o painel da esquerda só muda se o usuário pedir "Mais transições…"
      openTransitionMenu(trans);
      return;
    }

    const clipEl = target.closest('.clip');
    if (clipEl) {
      const clip = clipById(clipEl.dataset.id);
      const track = clip && trackById(clip.trackId);
      if (!clip || !track) return; // DOM obsoleto (troca de projeto/re-render em andamento)
      if (track.locked) { select(clip.id); return; }
      if (ev.altKey && state.selection.has(clip.id)) { // Alt+clique: cria keyframes no ponto clicado
        setPlayhead(snapFrame(Math.max(clip.start, Math.min(clip.start + clip.duration, tNow))));
        A.addKeyframesAtPlayhead();
        return;
      }
      const fh = target.closest('.fh');
      if (fh) {
        if (!state.selection.has(clip.id)) select(clip.id);
        const side = fh.classList.contains('l') ? 'in' : 'out';
        const targets = fadeTargets(clip, clipKind(clip), clip.mediaName ? mediaByName(clip.mediaName) : null) || ['video'];
        drag = { type: 'fade', clip, side, targets, v0: fadeValue(clip, side), t0: tNow, v: null, moved: false, el: laneClip(clip.id) };
        scrollEl.classList.add('trimming');
        state.busy = true;
        scrollEl.setPointerCapture(ev.pointerId);
        return;
      }
      const edge = target.closest('.edge');
      const tool = state.tlTool || 'select';
      if (edge) {
        if (!state.selection.has(clip.id)) select(clip.id);
        const side = edge.classList.contains('l') ? 'left' : 'right';
        const nb = neighborsOf(clip);
        // Rolar: o corte entre dois clipes colados anda; um encolhe e o outro cresce
        const pair = tool === 'roll' ? (side === 'right' ? (nb.next && [clip, nb.next]) : (nb.prev && [nb.prev, clip])) : null;
        if (pair && !trackById(pair[0].trackId)?.locked) {
          const [a, b] = pair;
          const f = frameLen();
          drag = {
            type: 'roll', a, b, aEl: laneClip(a.id), bEl: laneClip(b.id), cut0: b.start, grab: tNow - b.start, moved: false, to: null,
            lo: Math.max(a.start + f, b.start - headRoomOf(b)), hi: Math.min(a.start + a.duration + tailRoomOf(a), b.start + b.duration - f),
            pts: snapPoints(new Set([a.id, b.id]))
          };
        } else {
          // na faixa principal com o ímã ligado o trim fecha o espaço e as outras faixas acompanham; Ctrl inverte
          const main = track.role === 'main';
          const ripple = Boolean(state.magnet && main) !== Boolean(ev.ctrlKey || ev.metaKey);
          const sync = ripple && main && Boolean(state.magnet);
          drag = {
            type: 'trim', edge: side, clip, el: laneClip(clip.id), pts: snapPoints(new Set([clip.id])), moved: false, to: null,
            ripple, sync, nb, start0: clip.start, end0: clip.start + clip.duration, grab: tNow - (side === 'left' ? clip.start : clip.start + clip.duration),
            followers: ripple ? rippleCandidates(clip, sync) : []
          };
        }
        scrollEl.classList.add('trimming');
      } else if ((tool === 'slip' && usesSource(clip)) || tool === 'slide') {
        if (!state.selection.has(clip.id) || state.selection.size > 1) select(clip.id);
        if (tool === 'slip') {
          const span = C.sourceSpan(clip);
          const len = mediaLen(clip);
          drag = { type: 'slip', clip, startT: tNow, in0: Number(clip.inPoint) || 0, hiIn: len > 0 && !clip.audio?.loop ? Math.max(0, len - span) : Infinity, moved: false, inPoint: null };
        } else {
          const nb = neighborsOf(clip);
          const f = frameLen();
          const end = clip.start + clip.duration;
          let lo = -clip.start, hi = Infinity;
          if (nb.prev) { lo = Math.max(lo, -(nb.prev.duration - f)); hi = Math.min(hi, tailRoomOf(nb.prev)); }
          else if (nb.p) lo = Math.max(lo, nb.p.start + nb.p.duration - clip.start);
          if (nb.next) { hi = Math.min(hi, nb.next.duration - f); lo = Math.max(lo, -headRoomOf(nb.next)); }
          else if (nb.n) hi = Math.min(hi, nb.n.start - end);
          drag = {
            type: 'slide', clip, startT: tNow, lo, hi, nb, moved: false, d: 0, el: laneClip(clip.id),
            prevEl: nb.prev && laneClip(nb.prev.id), nextEl: nb.next && laneClip(nb.next.id), pts: snapPoints(new Set([clip.id]))
          };
        }
        scrollEl.classList.add('trimming');
      } else {
        const wasSelected = state.selection.has(clip.id);
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey) select(clip.id, { toggle: true });
        else if (!wasSelected) select(clip.id);
        const moving = selectedClips().filter(c => !trackById(c.trackId)?.locked);
        if (!moving.some(c => c.id === clip.id)) return;
        const ids = new Set(moving.map(c => c.id));
        drag = {
          type: 'move', clip, moving, ids, startT: tNow, moved: false, wasSelected, single: moving.length === 1,
          origin: new Map(moving.map(c => [c.id, { start: c.start, trackId: c.trackId }])),
          pts: snapPoints(ids), targetTrack: clip.trackId, dt: 0
        };
      }
      state.busy = true;
      scrollEl.setPointerCapture(ev.pointerId);
      return;
    }

    const kfRow = target.closest('.kfl');
    if (kfRow) return; // duplo clique cria keyframe

    // área vazia: seleção por retângulo (ou clique para mover o playhead)
    const crect = contentEl.getBoundingClientRect();
    drag = { type: 'marquee', x0: ev.clientX - crect.left, y0: ev.clientY - crect.top, el: null, moved: false, additive: ev.shiftKey };
    scrollEl.setPointerCapture(ev.pointerId);
  });

  scrollEl.addEventListener('pointermove', ev => {
    if (!drag) return;
    const tNow = timeAt(ev.clientX);
    if (drag.type === 'scrub') { setPlayhead(snapFrame(tNow), { scrub: true }); return; }

    if (drag.type === 'marker') {
      drag.moved = true;
      drag.time = snapFrame(tNow);
      drag.el.style.left = `${px(drag.time)}px`;
      return;
    }

    if (drag.type === 'kf') {
      const { clip } = drag;
      let t = Math.max(0, Math.min(clip.duration, tNow - clip.start));
      const s = snapTime(clip.start + t, [state.playhead, clip.start, clip.start + clip.duration], ev.altKey);
      t = Math.max(0, Math.min(clip.duration, s.t - clip.start));
      if (Math.abs(t - drag.t0) * state.zoom > 2) drag.moved = true;
      drag.t = t;
      drag.el.style.left = `${px(clip.start + t)}px`;
      showSnap(s.hit);
      return;
    }

    if (drag.type === 'trim') {
      const { clip, el, start0, end0, ripple, nb } = drag;
      const s = snapTime(tNow - drag.grab, drag.pts, ev.altKey);
      let to = snapFrame(s.t);
      const f = frameLen();
      let patches = {}, at;
      if (drag.edge === 'left') {
        // com ripple o clipe fica no lugar e o resto anda; sem ripple ele para no vizinho de trás
        let min = start0 - headRoomOf(clip);
        if (!ripple) min = Math.max(min, 0, nb.p ? Math.min(start0, nb.p.start + nb.p.duration) : 0);
        to = Math.max(min, Math.min(end0 - f, to));
        const delta = to - start0;
        const dur = end0 - to;
        if (el) { el.style.left = `${px(ripple ? start0 : to)}px`; el.style.width = `${px(dur)}px`; }
        if (ripple) patches = applyRipple(drag.followers, start0 + Math.max(0, delta), -delta);
        patches[clip.id] = { start: ripple ? start0 : to, duration: dur, inPoint: inPointAfter(clip, delta) };
        at = ripple ? start0 : to;
        drag.delta = delta;
        drag.dur = dur;
      } else {
        let max = start0 + maxDurOf(clip);
        if (!ripple && nb.n) max = Math.min(max, Math.max(end0, nb.n.start));
        to = Math.max(start0 + f, Math.min(max, to));
        const dur = to - start0;
        if (el) el.style.width = `${px(dur)}px`;
        if (ripple) patches = applyRipple(drag.followers, end0, to - end0);
        patches[clip.id] = { duration: dur };
        at = Math.max(start0, to - f);
        drag.delta = to - end0;
        drag.dur = dur;
      }
      drag.to = to;
      drag.moved = true;
      showSnap(s.hit !== null && Math.abs(s.hit - to) < 0.02 ? s.hit : null);
      // o monitor mostra o quadro novo da borda (speed ramp: só o instante, sem recalcular a origem)
      setPreviewTime(at, clip.speedRamp ? null : previewTimeline(patches));
      showTrimTip(ev.clientX, `${signedTc(drag.delta)}  ·  ${fmtTime(drag.dur, fps())}${ripple ? (drag.sync ? '  ·  todas as faixas' : '  ·  ripple') : ''}`);
      return;
    }

    if (drag.type === 'fade') {
      const { clip, side, el } = drag;
      const raw = drag.v0 + (side === 'in' ? 1 : -1) * (tNow - drag.t0); // segue o deslocamento do mouse (a alça em repouso fica um pouco para dentro)
      let v = Math.max(0, Math.min(clip.duration, 10, Math.round(raw * fps()) / fps()));
      if (px(v) < 4) v = 0;
      drag.v = v;
      drag.moved = true;
      if (el) {
        const handle = el.querySelector(side === 'in' ? '.fh.l' : '.fh.r');
        if (handle) handle.style[side === 'in' ? 'left' : 'right'] = `${Math.max(+el.dataset[side === 'in' ? 'fl' : 'fr'] || 6, px(v))}px`;
        let shade = el.querySelector(side === 'in' ? '.fade:not(.out)' : '.fade.out');
        if (!shade) { shade = h('div', { class: side === 'in' ? 'fade' : 'fade out', style: side === 'in' ? { left: 0 } : {} }); el.append(shade); }
        shade.style.width = `${px(v)}px`;
      }
      showTrimTip(ev.clientX, `${side === 'in' ? 'Fade de entrada' : 'Fade de saída'}  ·  ${v ? fmtTime(v, fps()) : 'sem fade'}`);
      return;
    }

    if (drag.type === 'roll') {
      const { a, b, lo, hi, cut0 } = drag;
      if (lo > hi) return;
      const s = snapTime(tNow - drag.grab, drag.pts, ev.altKey);
      const t = Math.max(lo, Math.min(hi, snapFrame(s.t)));
      const bEnd = b.start + b.duration;
      if (drag.aEl) drag.aEl.style.width = `${px(t - a.start)}px`;
      if (drag.bEl) { drag.bEl.style.left = `${px(t)}px`; drag.bEl.style.width = `${px(bEnd - t)}px`; }
      drag.to = t;
      drag.moved = true;
      showSnap(s.hit !== null && Math.abs(s.hit - t) < 0.02 ? s.hit : null);
      const patches = { [a.id]: { duration: t - a.start }, [b.id]: { start: t, duration: bEnd - t, inPoint: inPointAfter(b, t - cut0) } };
      setPreviewTime(t, a.speedRamp || b.speedRamp ? null : previewTimeline(patches));
      showTrimTip(ev.clientX, `${signedTc(t - cut0)}  ·  ${fmtTime(t - a.start, fps())} | ${fmtTime(bEnd - t, fps())}`);
      return;
    }

    if (drag.type === 'slip') {
      const { clip, in0, hiIn } = drag;
      const dt = tNow - drag.startT;
      if (!drag.moved && Math.abs(dt) * state.zoom < 3) return;
      drag.moved = true;
      // o conteúdo acompanha o mouse: arrastar para a direita mostra material de antes
      const step = 1 / fps();
      const raw = in0 - dt * clipSpeed(clip);
      const inPoint = Math.round(Math.max(0, Math.min(hiIn, raw)) / step) * step;
      drag.inPoint = Math.min(hiIn, Math.max(0, inPoint));
      setPreviewTime(clip.start, previewTimeline({ [clip.id]: { inPoint: drag.inPoint } }));
      showTrimTip(ev.clientX, `Entrada ${fmtTime(drag.inPoint, fps())}  ·  ${signedTc(drag.inPoint - in0)}`);
      return;
    }

    if (drag.type === 'slide') {
      const { clip, lo, hi, nb } = drag;
      if (lo > hi) return;
      let dt = tNow - drag.startT;
      if (!drag.moved && Math.abs(dt) * state.zoom < 3) return;
      drag.moved = true;
      const sA = snapTime(clip.start + dt, drag.pts, ev.altKey);
      const sB = snapTime(clip.start + clip.duration + dt, drag.pts, ev.altKey);
      if (sA.hit !== null) dt = sA.t - clip.start;
      else if (sB.hit !== null) dt = sB.t - clip.start - clip.duration;
      const d = Math.max(lo, Math.min(hi, snapFrame(clip.start + dt) - clip.start));
      const ns = clip.start + d;
      if (drag.el) drag.el.style.left = `${px(ns)}px`;
      const patches = { [clip.id]: { start: ns } };
      if (nb.prev) {
        if (drag.prevEl) drag.prevEl.style.width = `${px(nb.prev.duration + d)}px`;
        patches[nb.prev.id] = { duration: nb.prev.duration + d };
      }
      if (nb.next) {
        const nEnd = nb.next.start + nb.next.duration;
        if (drag.nextEl) { drag.nextEl.style.left = `${px(ns + clip.duration)}px`; drag.nextEl.style.width = `${px(nEnd - ns - clip.duration)}px`; }
        patches[nb.next.id] = { start: ns + clip.duration, duration: nEnd - ns - clip.duration, inPoint: inPointAfter(nb.next, d) };
      }
      drag.d = d;
      showSnap(sA.hit ?? sB.hit ?? null);
      setPreviewTime(ns, clip.speedRamp || nb.next?.speedRamp ? null : previewTimeline(patches));
      showTrimTip(ev.clientX, `${signedTc(d)}  ·  início ${fmtTime(ns, fps())}`);
      return;
    }

    if (drag.type === 'move') {
      let dt = tNow - drag.startT;
      if (!drag.moved && Math.abs(dt) * state.zoom < 4 && (!drag.single || !laneUnder(ev) || laneUnder(ev).dataset.track === drag.clip.trackId)) return;
      if (!drag.moved) { drag.moved = true; for (const c of drag.moving) laneClip(c.id)?.classList.add('dragging'); }
      const o = drag.origin.get(drag.clip.id);
      const startProp = o.start + dt;
      const sA = snapTime(startProp, drag.pts, ev.altKey);
      const sB = snapTime(startProp + drag.clip.duration, drag.pts, ev.altKey);
      let hit = null;
      if (sA.hit !== null && (sB.hit === null || Math.abs(sA.t - startProp) <= Math.abs(sB.t - (startProp + drag.clip.duration)))) { dt = sA.t - o.start; hit = sA.hit; }
      else if (sB.hit !== null) { dt = sB.t - drag.clip.duration - o.start; hit = sB.hit; }
      const minStart = Math.min(...drag.moving.map(c => drag.origin.get(c.id).start));
      if (minStart + dt < 0) { dt = -minStart; hit = null; }
      drag.dt = dt;
      showSnap(hit);
      for (const c of drag.moving) {
        const el = laneClip(c.id);
        if (el) el.style.left = `${px(drag.origin.get(c.id).start + dt)}px`;
      }
      if (drag.single) {
        const lane = laneUnder(ev);
        const tr = lane && trackById(lane.dataset.track);
        lanesEl.querySelectorAll('.lane.droptarget').forEach(l => l.classList.remove('droptarget'));
        if (tr && !tr.locked && (tr.type === 'audio') === (drag.clip.type === 'audio')) {
          drag.targetTrack = tr.id;
          const el = laneClip(drag.clip.id);
          if (el && el.parentElement !== lane) lane.append(el);
          if (tr.id !== drag.clip.trackId) lane.classList.add('droptarget');
        }
      }
      return;
    }

    if (drag.type === 'marquee') {
      const crect = contentEl.getBoundingClientRect();
      const x = ev.clientX - crect.left;
      const y = ev.clientY - crect.top;
      if (!drag.moved && Math.hypot(x - drag.x0, y - drag.y0) < 5) return;
      drag.moved = true;
      if (!drag.el) { drag.el = h('div', { class: 'marquee' }); contentEl.append(drag.el); }
      const l = Math.min(x, drag.x0), t = Math.min(y, drag.y0), w = Math.abs(x - drag.x0), hh = Math.abs(y - drag.y0);
      Object.assign(drag.el.style, { left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${hh}px` });
      const mr = drag.el.getBoundingClientRect();
      const ids = [];
      for (const el of lanesEl.querySelectorAll('.clip')) {
        const r = el.getBoundingClientRect();
        const inside = r.left < mr.right && r.right > mr.left && r.top < mr.bottom && r.bottom > mr.top;
        el.classList.toggle('sel', inside);
        if (inside) ids.push(el.dataset.id);
      }
      drag.ids = ids;
    }
  });

  const finish = ev => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.moved) domEpoch++; // o arraste mexeu no estilo de elementos na mão: o próximo redesenho refaz todos
    state.busy = false;
    showSnap(null);
    lanesEl.querySelectorAll('.lane.droptarget').forEach(l => l.classList.remove('droptarget'));

    if (d.type === 'marker') {
      if (d.moved) commit({ type: 'updateMarker', markerId: d.marker.id, time: d.time }, 'Mover marcador');
      else setPlayhead(d.marker.time);
      return;
    }
    if (d.type === 'kf') {
      const k = d.clip.keyframes[d.prop][d.index];
      if (d.moved) {
        // move juntos os keyframes de outras propriedades no mesmo instante (ex.: X e Y)
        const ops = [];
        for (const [prop, list] of Object.entries(d.clip.keyframes)) {
          const i = list.findIndex(o => Math.abs(o.t - d.t0) < 0.0006);
          if (i >= 0 && (prop === d.prop || ev.shiftKey)) ops.push({ type: 'moveKeyframe', clipId: d.clip.id, property: prop, index: i, newT: Math.round(d.t * 1000) / 1000 });
        }
        activeKf = null;
        commit(ops, 'Mover keyframe');
      } else {
        setPlayhead(d.clip.start + k.t);
        render();
      }
      return;
    }
    if (d.type === 'trim' || d.type === 'roll' || d.type === 'slip' || d.type === 'slide' || d.type === 'fade') {
      scrollEl.classList.remove('trimming');
      showTrimTip(null);
      setPreviewTime(null);
    }
    if (d.type === 'trim') {
      if (!d.moved || d.to === null) return;
      const unchanged = Math.abs(d.to - (d.edge === 'left' ? d.start0 : d.end0)) < 0.0005;
      if (unchanged) { render(); return; }
      const op = { type: 'trimEdge', clipId: d.clip.id, edge: d.edge, to: Math.round(d.to * 1e6) / 1e6 };
      if (d.ripple) Object.assign(op, { ripple: true, sync: d.sync });
      commit(op, d.edge === 'left' ? 'Aparar início' : 'Aparar fim');
      return;
    }
    if (d.type === 'fade') {
      if (!d.moved || d.v === null || Math.abs(d.v - d.v0) < 0.001) { render(); return; }
      commitFade(d.clip, d.side, d.targets, d.v);
      return;
    }
    if (d.type === 'roll') {
      if (!d.moved || d.to === null || Math.abs(d.to - d.cut0) < 0.0005) { render(); return; }
      commit({ type: 'rollEdit', clipId: d.a.id, to: Math.round(d.to * 1e6) / 1e6 }, 'Rolar corte');
      return;
    }
    if (d.type === 'slip') {
      if (!d.moved || d.inPoint === null || Math.abs(d.inPoint - d.in0) < 0.0005) return;
      commit({ type: 'slipClip', clipId: d.clip.id, inPoint: Math.round(d.inPoint * 1e6) / 1e6 }, 'Deslizar conteúdo');
      return;
    }
    if (d.type === 'slide') {
      if (!d.moved || Math.abs(d.d) < 0.0005) { render(); return; }
      commit({ type: 'slideClip', clipId: d.clip.id, delta: Math.round(d.d * 1e6) / 1e6 }, 'Deslizar clipe');
      return;
    }
    if (d.type === 'move') {
      if (!d.moved) {
        if (d.wasSelected && !(ev.shiftKey || ev.ctrlKey || ev.metaKey) && state.selection.size > 1 && !d.clip.groupId) select(d.clip.id);
        return;
      }
      if (d.single) {
        const c = d.clip;
        const o = d.origin.get(c.id);
        let start = snapFrame(o.start + d.dt);
        const pos = A.resolveDrop(d.targetTrack, start, c.duration, c.id);
        if (pos.ripple) {
          const same = d.targetTrack === o.trackId;
          if (same && start > o.start) start = Math.max(0, start - c.duration);
          commit({ type: 'moveClip', clipId: c.id, trackId: d.targetTrack, start: Math.round((same ? start : o.start + d.dt) * 1000) / 1000, insert: true, rippleSource: same }, 'Reordenar clipe');
        } else if (Math.abs(start - o.start) > 0.0005 || d.targetTrack !== o.trackId) {
          commit({ type: 'moveClip', clipId: c.id, trackId: d.targetTrack, start }, 'Mover clipe');
        } else render();
      } else {
        const ops = d.moving.map(c => ({ type: 'moveClip', clipId: c.id, start: snapFrame(d.origin.get(c.id).start + d.dt) }));
        commit(ops, 'Mover clipes');
      }
      return;
    }
    if (d.type === 'marquee') {
      d.el?.remove();
      if (d.moved) select(d.ids || [], { additive: d.additive });
      else { if (!d.additive) select([]); setPlayhead(snapFrame(timeAt(ev.clientX))); }
    }
  };
  scrollEl.addEventListener('pointerup', finish);
  scrollEl.addEventListener('pointercancel', finish);

  scrollEl.addEventListener('dblclick', ev => {
    const fh = ev.target.closest('.fh');
    if (fh) {
      const c = clipById(fh.closest('.clip')?.dataset.id);
      const side = fh.classList.contains('l') ? 'in' : 'out';
      if (c && fadeValue(c, side) > 0) commitFade(c, side, fadeTargets(c, clipKind(c), c.mediaName ? mediaByName(c.mediaName) : null) || ['video'], 0);
      return;
    }
    const mk = ev.target.closest('.ruler .marker');
    if (mk) { openMarkerEditorFor(mk.dataset.marker); return; }
    const band = ev.target.closest('.ruler .cut-band');
    if (band) { openCutEditorFor(band.dataset.cut); return; }
    // duplo clique num composto: abre para editar por dentro
    const cmp = ev.target.closest('.clip.cmp');
    if (cmp && !ev.target.closest('.kfd, .env-pt')) { const c = clipById(cmp.dataset.id); if (c?.compound) { editCompound(c.id); return; } }
    const row = ev.target.closest('.kfl');
    if (row && !ev.target.closest('.kfd')) {
      const clip = clipById(row.dataset.kfclip);
      const t = timeAt(ev.clientX) - clip.start;
      if (t < 0 || t > clip.duration) return;
      const tt = Math.round(snapFrame(clip.start + t) * 1000) / 1000 - clip.start;
      commit({ type: 'setKeyframe', clipId: clip.id, property: row.dataset.prop, t: Math.max(0, Math.round(tt * 1000) / 1000), value: C.prop(clip, row.dataset.prop, tt) }, 'Adicionar keyframe');
      return;
    }
    const kfd = ev.target.closest('.kfd');
    if (kfd) {
      const r = kfd.closest('.kfl');
      activeKf = null;
      commit({ type: 'removeKeyframe', clipId: r.dataset.kfclip, property: r.dataset.prop, index: +kfd.dataset.index }, 'Remover keyframe');
      return;
    }
    const clipEl = ev.target.closest('.clip');
    if (clipEl) {
      const c = clipById(clipEl.dataset.id);
      if (c && (c.type === 'text' || c.type === 'caption')) emit('focus-text', { clipId: c.id });
    }
  });

  scrollEl.addEventListener('contextmenu', ev => {
    ev.preventDefault();
    const kfd = ev.target.closest('.kfd');
    if (kfd) {
      const r = kfd.closest('.kfl');
      const base = { clipId: r.dataset.kfclip, property: r.dataset.prop, index: +kfd.dataset.index };
      activeKf = { clipId: base.clipId, prop: base.property, index: base.index };
      lanesEl.querySelectorAll('.kfd.on').forEach(e => e.classList.remove('on'));
      kfd.classList.add('on');
      const clip = clipById(base.clipId);
      const kf = clip?.keyframes?.[base.property]?.[base.index];
      const ease = e => () => commit({ type: 'moveKeyframe', ...base, easing: e }, 'Interpolação do keyframe');
      return openMenu(ev.clientX, ev.clientY, [
        { label: 'Editar valor…', action: () => {
          if (!kf) return;
          openTextInputModal({
            title: 'Editar valor do keyframe',
            label: `${KF_LABELS[base.property] || base.property} em ${fmtDecimal(kf.t, 2)} s`,
            value: String(kf.v).replace('.', ','),
            confirmLabel: 'Aplicar',
            onSubmit: async raw => {
              const v = Number(String(raw).trim().replace(',', '.'));
              if (!Number.isFinite(v)) throw new Error('Valor numérico inválido');
              await commit({ type: 'moveKeyframe', ...base, value: v }, 'Editar valor do keyframe');
            }
          });
        } },
        { label: 'Copiar keyframe', icon: 'copy', kbd: 'Ctrl+C', action: () => copyActiveKeyframe() },
        { label: 'Colar keyframe no playhead', kbd: 'Ctrl+V', disabled: !state.kfClipboard, action: () => pasteKeyframeAtPlayhead(clip) },
        '-',
        { label: 'Interpolação linear', action: ease('linear') }, { label: 'Suavizar (ease)', action: ease('ease') }, { label: 'Manter valor (hold)', action: ease('hold') }, '-',
        { label: 'Remover keyframe', icon: 'trash', action: () => { activeKf = null; commit({ type: 'removeKeyframe', ...base }, 'Remover keyframe'); } }
      ]);
    }
    const marker = ev.target.closest('.marker');
    if (marker) {
      const m = state.timeline.markers.find(x => x.id === marker.dataset.marker);
      const chapter = m?.category === 'chapter';
      return openMenu(ev.clientX, ev.clientY, [
        { label: 'Editar marcador', icon: 'edit', action: () => openMarkerEditorFor(marker.dataset.marker) },
        { label: chapter ? 'Deixar de ser capítulo' : 'Marcar como capítulo', icon: 'bracket', action: () => commit({ type: 'updateMarker', markerId: marker.dataset.marker, category: chapter ? 'editorial' : 'chapter' }, chapter ? 'Desmarcar capítulo' : 'Marcar como capítulo') },
        { label: 'Lista de marcadores', icon: 'checklist', action: () => openMarkerList(barEls.markerList) }, '-',
        { label: 'Remover marcador', icon: 'trash', action: () => commit({ type: 'removeMarker', markerId: marker.dataset.marker }, 'Remover marcador') }
      ]);
    }
    const band = ev.target.closest('.cut-band');
    if (band) return cutMenu(ev, band.dataset.cut);
    const clipEl = ev.target.closest('.clip');
    if (clipEl && clipById(clipEl.dataset.id)) {
      if (!state.selection.has(clipEl.dataset.id)) select(clipEl.dataset.id);
      const c = clipById(clipEl.dataset.id);
      const isVideo = clipKind(c) === 'video';
      return openMenu(ev.clientX, ev.clientY, [
        { label: 'Dividir no playhead', icon: 'split', kbd: 'Ctrl+B', action: A.splitAtPlayhead },
        { label: 'Duplicar', icon: 'copy', kbd: 'Ctrl+D', action: A.duplicateSelected },
        { label: 'Copiar', kbd: 'Ctrl+C', action: A.copySelected },
        { label: 'Excluir', icon: 'trash', kbd: 'Del', action: () => A.deleteSelected(false) },
        { label: 'Excluir e fechar espaço', icon: 'ripple', kbd: 'Shift+Del', action: () => A.deleteSelected(true) }, '-',
        isVideo ? { label: 'Separar áudio', icon: 'detach', action: A.detachAudio } : null,
        isVideo ? { label: 'Congelar quadro (2s)', icon: 'freeze', action: A.freezeFrame } : null,
        c.mediaName && !c.freeze && !c.compound && (isVideo || clipKind(c) === 'audio') ? { label: c.reversedFrom ? 'Tocar normal' : 'Tocar ao contrário', icon: 'undo', action: () => A.reverseClip(c) } : null,
        { label: 'Adicionar keyframes aqui', icon: 'keyframe', kbd: 'Shift+K', action: A.addKeyframesAtPlayhead }, '-',
        { label: 'Copiar propriedades', kbd: 'Ctrl+Alt+C', action: A.copyProps },
        { label: 'Colar propriedades…', kbd: 'Ctrl+Alt+V', disabled: !state.propsClipboard, action: () => A.pasteProps({ x: ev.clientX, y: ev.clientY }) },
        { label: 'Presets…', kbd: 'Ctrl+Alt+P', action: () => A.openPresets({ x: ev.clientX, y: ev.clientY }) },
        { label: c.groupId ? 'Desagrupar' : 'Agrupar', icon: 'group', kbd: 'Ctrl+G', action: c.groupId ? A.ungroupSelected : A.groupSelected },
        c.compound && state.selection.size === 1 ? { label: 'Editar por dentro', icon: 'edit', kbd: 'duplo clique', action: () => editCompound(c.id) } : null,
        c.compound && state.selection.size === 1
          ? { label: 'Desfazer composto', icon: 'layers', kbd: 'Ctrl+Alt+G', action: () => A.breakCompound(c) }
          : state.selection.size > 1 ? { label: 'Criar clipe composto', icon: 'layers', kbd: 'Ctrl+Alt+G', action: A.compoundSelected } : null,
        state.selection.size > 1 && !c.multicam ? { label: 'Criar multicam (sincroniza pelo som)', icon: 'film', action: A.multicamSelected } : null,
        ...multicamItems(c), '-',
        ...createCutItems(),
        { label: 'Copiar para o agente', icon: 'agent', kbd: 'Ctrl+Shift+C', action: () => copyForAgent({ clipIds: [...state.selection] }) }
      ]);
    }
    const lane = ev.target.closest('.lane');
    const t = snapFrame(timeAt(ev.clientX));
    const r = currentRange();
    const inRange = r && t >= r.start && t <= r.end;
    setPlayhead(t);
    openMenu(ev.clientX, ev.clientY, [
      { label: 'Colar', kbd: 'Ctrl+V', disabled: !state.clipboard, action: A.paste },
      { label: 'Adicionar marcador', icon: 'marker', kbd: 'M', action: A.addMarker }, '-',
      { label: 'Marcar entrada aqui', kbd: 'I', action: markIn },
      { label: 'Marcar saída aqui', kbd: 'O', action: markOut },
      r ? { label: 'Limpar trecho marcado', kbd: 'Ctrl+Shift+X', action: clearMarks } : null,
      { label: inRange ? 'Copiar o trecho para o agente' : 'Copiar este ponto para o agente', icon: 'agent', kbd: inRange ? 'Ctrl+Shift+C' : null, action: () => copyForAgent(inRange ? { start: r.start, end: r.end } : { time: t }) },
      ...(inRange ? createCutItems(r) : []), '-',
      lane?.dataset.track ? { label: 'Fechar espaços desta faixa', action: () => commit({ type: 'packTrack', trackId: lane.dataset.track }, 'Fechar espaços') } : null
    ]);
  });

  scrollEl.addEventListener('wheel', ev => {
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      setZoom(state.zoom * (ev.deltaY < 0 ? 1.15 : 1 / 1.15), ev.clientX);
    } else if (ev.shiftKey && !ev.deltaX) {
      ev.preventDefault();
      scrollEl.scrollLeft += ev.deltaY;
    }
  }, { passive: false });

  scrollEl.addEventListener('scroll', () => {
    headsInner.style.transform = `translateY(${-scrollEl.scrollTop}px)`;
    drawRuler();
    if (scrollEl.scrollLeft !== lastScrollLeft) {
      lastScrollLeft = scrollEl.scrollLeft;
      checkWindow(Boolean(drag));
      scheduleDrawWaves();
    }
  });
}

const TR_QUICK = ['dissolve', 'fade', 'slideleft', 'pushleft', 'wipeleft', 'iris', 'zoom', 'whipleft', 'flash'].map(id => [id, TR_META[id].label.replace(/ [←→↑↓]$/, '')]);
function openTransitionMenu(el) {
  const clip = clipById(el.dataset.clip);
  if (!clip) return;
  const cur = clip.transitionIn?.type && clip.transitionIn.type !== 'none' ? clip.transitionIn : null;
  const r = el.getBoundingClientRect();
  const dur = cur?.duration || 0.5;
  const fmtD = d => `${String(d).replace('.', ',')} s`;
  openMenu(r.left, r.bottom + 4, [
    ...TR_QUICK.map(([type, label]) => ({ label: cur?.type === type ? `${label} ✓` : label, action: () => A.applyTransition(type, dur, clip.id) })),
    cur ? '-' : null,
    ...(cur ? [0.25, 0.5, 1].map(d => ({ label: `Duração ${fmtD(d)}${Math.abs(d - dur) < 0.01 ? ' ✓' : ''}`, action: () => A.applyTransition(cur.type, d, clip.id) })) : []),
    cur ? { label: 'Remover transição', icon: 'trash', action: () => A.applyTransition('none', 0, clip.id) } : null,
    '-',
    { label: 'Mais transições…', action: () => { select(clip.id); state.libraryTab = 'transitions'; emit('library-tab'); } }
  ]);
}

const laneClip = id => lanesEl.querySelector(`.clip[data-id="${CSS.escape(id)}"]`);
function laneUnder(ev) {
  const els = document.elementsFromPoint(ev.clientX, ev.clientY);
  return els.find(e => e.classList?.contains('lane') && e.dataset.track) || null;
}

function trackMenu(ev, track) {
  ev.preventDefault();
  const add = (type, name) => () => commit({ type: 'addTrack', trackType: type, name: `${name} ${state.timeline.tracks.filter(t => t.type === type).length + 1}` }, 'Nova faixa');
  const hasClips = state.timeline.clips.some(c => c.trackId === track.id);
  openMenu(ev.clientX, ev.clientY, [
    { label: 'Nova faixa de vídeo', icon: 'plus', action: add('video', 'Vídeo') },
    { label: 'Nova faixa de sobreposição', icon: 'plus', action: add('overlay', 'Sobreposição') },
    { label: 'Nova faixa de ajuste', icon: 'plus', action: add('adjustment', 'Camada de Ajuste') },
    { label: 'Nova faixa de texto', icon: 'plus', action: add('text', 'Texto') },
    { label: 'Nova faixa de áudio', icon: 'plus', action: add('audio', 'Áudio') }, '-',
    ...(track ? [
      { label: 'Mover faixa para cima', action: () => commit({ type: 'reorderTrack', trackId: track.id, direction: 'up' }, 'Mover faixa para cima') },
      { label: 'Mover faixa para baixo', action: () => commit({ type: 'reorderTrack', trackId: track.id, direction: 'down' }, 'Mover faixa para baixo') }, '-',
      { label: 'Renomear faixa', action: () => openTextInputModal({
        title: 'Renomear faixa',
        label: 'Nome da faixa',
        value: track.name,
        confirmLabel: 'Renomear',
        onSubmit: async n => { if (n !== track.name) await commit({ type: 'updateTrack', trackId: track.id, name: n }, 'Renomear faixa'); }
      }) },
      { label: 'Fechar espaços', action: () => commit({ type: 'packTrack', trackId: track.id }, 'Fechar espaços') },
      { label: 'Remover faixa', icon: 'trash', action: () => {
        if (!hasClips) return commit({ type: 'removeTrack', trackId: track.id, force: true }, 'Remover faixa');
        openConfirmModal({
          title: `Remover a faixa “${track.name}”?`,
          message: 'Todos os clipes desta faixa serão removidos da timeline. Ctrl+Z desfaz.',
          danger: true,
          confirmLabel: 'Remover',
          onConfirm: () => commit({ type: 'removeTrack', trackId: track.id, force: true }, 'Remover faixa')
        });
      } }
    ] : [])
  ]);
}

/* ---------- Arrastar da biblioteca / arquivos externos ---------- */

function bindDrop() {
  let ghost = null;
  const clear = () => {
    ghost?.remove(); ghost = null;
    lanesEl.querySelectorAll('.droptarget').forEach(l => l.classList.remove('droptarget'));
    showSnap(null);
    if (dragReveal) { dragReveal = false; render({ reuse: true }); }
  };

  scrollEl.addEventListener('dragover', ev => {
    const hasFiles = [...(ev.dataTransfer?.types || [])].includes('Files');
    if (!dragItem && !hasFiles) return;
    if (hideEmptyTracks && !dragReveal) { dragReveal = true; render({ reuse: true }); }
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
    if (!dragItem) return;
    const lane = laneUnder(ev);
    if (dragItem.kind === 'transition') {
      lanesEl.querySelectorAll('.droptarget').forEach(l => l.classList.remove('droptarget'));
      return;
    }
    const dur = dragItem.kind === 'media' ? A.defaultDuration(dragItem.media) : dragItem.duration || 4;
    const s = snapTime(timeAt(ev.clientX), snapPoints());
    const start = snapFrame(s.t);
    showSnap(s.hit);
    const tr = lane && trackById(lane.dataset.track);
    // Itens do catálogo (sons, componentes) declaram as faixas que aceitam e se inserem pela mesma operação dos botões.
    const ok = tr && (dragItem.kind === 'media' ? A.compatibleTrack(dragItem.media, tr) : dragItem.accepts ? dragItem.accepts(tr) && !tr.locked : tr.type !== 'audio' && !tr.locked);
    if (!ok) { ghost?.remove(); ghost = null; return; }
    if (!ghost) ghost = h('div', { class: 'tl-ghost' });
    if (ghost.parentElement !== lane) lane.append(ghost);
    ghost.style.left = `${px(start)}px`;
    ghost.style.width = `${px(dur)}px`;
  });
  scrollEl.addEventListener('dragleave', ev => { if (!scrollEl.contains(ev.relatedTarget)) clear(); });
  scrollEl.addEventListener('drop', async ev => {
    ev.preventDefault();
    const item = dragItem;
    dragItem = null;
    const lane = laneUnder(ev);
    const start = snapFrame(snapTime(timeAt(ev.clientX), snapPoints()).t);
    clear();
    if (!item) {
      if (ev.dataTransfer?.files?.length) {
        const added = await uploadFiles(ev.dataTransfer.files, msg => msg && toast(msg));
        let at = start, trackId = lane?.dataset.track;
        for (const a of added) {
          const media = state.medias.find(m => m.name === a.name);
          if (!media) continue;
          const clip = await A.addMedia(media, { trackId, start: at });
          if (clip) { at = clip.start + clip.duration; trackId = clip.trackId; } // as próximas seguem a primeira
        }
      }
      return;
    }
    if (item.place) { const tr = lane && trackById(lane.dataset.track); return item.place({ start, trackId: tr && item.accepts?.(tr) ? tr.id : null }); }
    if (item.kind === 'media') return A.addMedia(item.media, { trackId: lane?.dataset.track, start });
    if (item.kind === 'text') {
      const tr = lane && trackById(lane.dataset.track);
      return A.addText(item.preset, { start, trackId: tr && tr.type !== 'audio' && tr.type !== 'caption' ? tr.id : null });
    }
    if (item.kind === 'transition') {
      const el = document.elementsFromPoint(ev.clientX, ev.clientY).find(e => e.classList?.contains('clip'));
      if (!el) return toast('Solte a transição sobre o clipe que entra');
      return A.applyTransition(item.type, 0.5, el.dataset.id);
    }
  });
}

export function getActiveKeyframe() {
  if (!activeKf) return null;
  const clip = clipById(activeKf.clipId);
  const kf = clip?.keyframes?.[activeKf.prop]?.[activeKf.index];
  if (!clip || !kf) { activeKf = null; return null; }
  return { clipId: clip.id, prop: activeKf.prop, index: activeKf.index, clip, keyframe: kf };
}

export function copyActiveKeyframe() {
  const ak = getActiveKeyframe();
  if (!ak) return false;
  state.kfClipboard = { prop: ak.prop, value: ak.keyframe.v, easing: ak.keyframe.e || 'linear' };
  state.lastCopyKind = 'kf';
  toast(`Keyframe de ${KF_LABELS[ak.prop] || ak.prop} copiado`);
  return true;
}

export function pasteKeyframeAtPlayhead(targetClip = null) {
  const src = state.kfClipboard;
  if (!src) return false;
  const clip = targetClip || primaryClip() || (activeKf ? clipById(activeKf.clipId) : null);
  if (!clip) { toast('Selecione um clipe para colar o keyframe'); return false; }
  if (trackById(clip.trackId)?.locked) { toast('A faixa deste clipe está bloqueada', true); return false; }
  if (src.prop === 'volume' && clip.type !== 'audio' && !(clip.mediaName && clipKind(clip) === 'video')) {
    toast('Este clipe não suporta keyframes de volume', true);
    return false;
  }
  if (src.prop.startsWith('mask.') && !clip.mask) {
    toast('Ative uma máscara neste clipe antes de colar keyframes de máscara', true);
    return false;
  }
  const t = Math.round(Math.max(0, Math.min(clip.duration, snapFrame(state.playhead) - clip.start)) * 1000) / 1000;
  return commit({ type: 'setKeyframe', clipId: clip.id, property: src.prop, t, value: src.value, easing: src.easing || 'linear' }, `Colar keyframe (${KF_LABELS[src.prop] || src.prop})`);
}

export function deleteActiveKeyframe() {
  if (!activeKf) return false;
  const k = activeKf;
  activeKf = null;
  commit({ type: 'removeKeyframe', clipId: k.clipId, property: k.prop, index: k.index }, 'Remover keyframe');
  return true;
}

export function mountTimeline(root) {
  const ib = (name, title, fn) => h('button', { class: 'ib', title, onclick: fn, html: icon(name) });
  barEls.undo = ib('undo', 'Desfazer (Ctrl+Z)', undo);
  barEls.redo = ib('redo', 'Refazer (Ctrl+Shift+Z)', redo);
  barEls.split = ib('split', 'Dividir no playhead (Ctrl+B)', A.splitAtPlayhead);
  barEls.del = ib('trash', 'Excluir (Del)', () => A.deleteSelected(false));
  barEls.ripple = ib('ripple', 'Excluir e fechar espaço (Shift+Del)', () => A.deleteSelected(true));
  barEls.dup = ib('copy', 'Duplicar (Ctrl+D)', A.duplicateSelected);
  barEls.freeze = ib('freeze', 'Congelar quadro', A.freezeFrame);
  barEls.adj = h('button', { class: 'ib-txt', title: 'Inserir Camada de Ajuste não destrutiva no playhead', onclick: () => A.addAdjustmentLayer() }, '+ Ajuste');
  barEls.kf = ib('keyframe', 'Mostrar/ocultar trilhas de keyframes do clipe selecionado', () => { state.showKf = !state.showKf; render(); });
  barEls.env = ib('wave', 'Envelope de volume nos clipes de áudio (arraste a linha; Ctrl+clique cria um ponto)', () => {
    state.showEnv = !state.showEnv;
    try { localStorage.setItem(ENV_KEY, state.showEnv ? '1' : '0'); } catch {}
    render();
  });
  barEls.mixer = h('button', { class: 'ib-txt tl-mixer-btn', title: 'Mixer: volume, mudo e solo por faixa, com medidores e loudness (Shift+M)', onclick: () => { toggleMixer(); updateBar(); } }, 'Mixer');
  barEls.emptyTracks = h('button', {
    class: 'ib-txt tl-empty-btn',
    title: 'Oculta faixas sem clipes para ganhar altura vertical (arrastar mídia revela todas automaticamente)',
    onclick: () => {
      hideEmptyTracks = !hideEmptyTracks;
      try { localStorage.setItem(TL_HIDE_EMPTY_KEY, hideEmptyTracks ? '1' : '0'); } catch {}
      render();
    }
  }, 'Ocultar vazias');
  barEls.snap = ib('magnet', 'Encaixe automático / Snapping (N): alinha clipes ao playhead, cortes e batidas', () => { state.snap = !state.snap; updateBar(); });
  barEls.magnet = h('button', {
    class: 'ib-txt tl-pill-btn',
    title: 'Faixa principal magnética: aparar e excluir na principal fecham o espaço e as outras faixas acompanham (Shift+N; Ctrl ao aparar inverte)',
    onclick: () => A.toggleMagnet(),
    html: `${icon('mainmagnet', 13)}<span>Magnética</span>`
  });
  barEls.tools = {};
  barEls.tools.select = ib('cursor', 'Seleção (V)', () => A.setTool('select'));
  barEls.trimMenu = h('button', {
    type: 'button',
    class: 'ib-txt tl-trim-btn',
    'aria-haspopup': 'menu',
    title: 'Ferramentas de corte avançado: Rolar (R), Slip (Y) e Slide (U)',
    onclick: e => {
      const r = e.currentTarget.getBoundingClientRect();
      const cur = state.tlTool || 'select';
      openMenu(r.left, r.bottom + 4, [
        { label: `Seleção${cur === 'select' ? ' ✓' : ''}`, icon: 'cursor', kbd: 'V', action: () => A.setTool('select') },
        '-',
        { label: `Rolar corte${cur === 'roll' ? ' ✓' : ''} — move o ponto de corte`, icon: 'roll', kbd: 'R', action: () => A.setTool('roll') },
        { label: `Slip${cur === 'slip' ? ' ✓' : ''} — desliza conteúdo interno`, icon: 'slip', kbd: 'Y', action: () => A.setTool('slip') },
        { label: `Slide${cur === 'slide' ? ' ✓' : ''} — move clipe entre vizinhos`, icon: 'slide', kbd: 'U', action: () => A.setTool('slide') }
      ]);
    },
    html: `${icon('roll', 13)}<span>Aparar</span>${icon('chevron', 11)}`
  });
  const tools = h('div', { class: 'tl-tools', role: 'group', 'aria-label': 'Ferramenta de edição' }, barEls.tools.select, barEls.trimMenu);
  barEls.cuts = h('button', { class: 'ib-txt tl-cuts-btn', hidden: true, title: 'Cortes desta sequência: ir para, editar e exportar cada um como arquivo', onclick: e => openCutList(e.currentTarget) }, 'Cortes');
  barEls.beats = h('button', { class: 'ib-txt tl-beats-btn', title: 'Batidas da música: marcar, encaixar cortes e acertar a grade (Shift+B encaixa a seleção)', onclick: e => openBeatMenu(e.currentTarget) }, 'Batidas');
  barEls.marker = ib('marker', 'Adicionar marcador (M) · M de novo edita', A.addMarker);
  barEls.markerList = ib('checklist', 'Marcadores e capítulos', () => openMarkerList(barEls.markerList));
  barEls.agent = ib('agent', 'Copiar para o agente (Ctrl+Shift+C): o trecho marcado com I/O, os clipes selecionados ou o ponto do playhead. Cole no chat do Claude, Codex…', () => copyForAgent());
  barEls.ret = ib('insight', 'Retenção do público do vídeo publicado', () => toggleRetention());
  barEls.ret.hidden = true;
  barEls.zoom = h('input', { type: 'range', class: 'zoom', min: Math.log(4), max: Math.log(600), step: 0.01, title: 'Zoom da timeline (Ctrl+roda do mouse)', oninput: e => setZoom(Math.exp(+e.target.value)) });
  const bar = h('div', { class: 'tl-bar' },
    barEls.undo, barEls.redo, h('span', { class: 'sep' }), tools, h('span', { class: 'sep' }),
    barEls.split, barEls.del, barEls.ripple, barEls.dup, barEls.freeze, barEls.adj, h('span', { class: 'sep' }),
    barEls.kf, barEls.env, barEls.marker, barEls.markerList, barEls.magnet, barEls.snap, barEls.ret, h('span', { class: 'sep' }), barEls.agent,
    h('span', { class: 'sp' }), barEls.emptyTracks, barEls.cuts, barEls.beats, barEls.mixer, h('span', { class: 'sep' }),
    ib('zoomout', 'Reduzir zoom (-)', () => zoomBy(1 / 1.3)), barEls.zoom, ib('zoomin', 'Aumentar zoom (+)', () => zoomBy(1.3)), ib('fit', 'Ajustar à janela (Shift+Z)', zoomFit));

  let headW = loadHeadWidth();
  const headSplit = h('div', {
    class: 'tl-head-split',
    title: 'Arraste para ajustar a largura dos cabeçalhos (duplo clique restaura padrão)'
  });
  headsInner = h('div', { class: 'inner' });
  const heads = h('div', { class: 'tl-heads' },
    h('div', { class: 'ruler-pad' }, h('button', { class: 'ib', title: 'Adicionar faixa', style: { width: '20px', height: '20px' }, html: icon('plus', 13), onclick: ev => trackMenu(ev, sortedTracks()[0]) })),
    headsInner,
    headSplit);
  const applyHeadWidth = (w, persist = false) => {
    headW = Math.max(HEAD_W_MIN, Math.min(HEAD_W_MAX, Math.round(w)));
    heads.style.setProperty('--tl-head-w', `${headW}px`);
    if (persist) {
      try { localStorage.setItem(TL_HEAD_W_KEY, String(headW)); } catch {}
    }
  };
  applyHeadWidth(headW, false);
  headSplit.addEventListener('dblclick', ev => {
    ev.stopPropagation();
    applyHeadWidth(HEAD_W_DEFAULT, true);
  });
  headSplit.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    const startX = ev.clientX;
    const startW = headW;
    headSplit.classList.add('drag');
    try { headSplit.setPointerCapture?.(ev.pointerId); } catch {}
    const onMove = moveEv => applyHeadWidth(startW + (moveEv.clientX - startX), false);
    const onUp = () => {
      headSplit.classList.remove('drag');
      try { headSplit.releasePointerCapture?.(ev.pointerId); } catch {}
      applyHeadWidth(headW, true);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (state.timeline) {
        contentEl.style.width = `${totalWidth()}px`;
        drawRuler();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
  rulerCanvas = h('canvas', { style: { position: 'absolute', top: 0 } });
  rangeEl = h('div', { class: 'io-range', hidden: true, onpointerdown: e => e.stopPropagation(), onclick: e => { e.stopPropagation(); const r = currentRange(); if (r) setPlayhead(r.start); },
    oncontextmenu: e => { e.preventDefault(); e.stopPropagation(); openMenu(e.clientX, e.clientY, [{ label: 'Copiar o trecho para o agente', icon: 'agent', kbd: 'Ctrl+Shift+C', action: () => copyForAgent() }, { label: 'Limpar trecho marcado', kbd: 'Ctrl+Shift+X', action: clearMarks }]); } });
  rangeVeil = h('div', { class: 'io-veil', hidden: true });
  rulerEl = h('div', { class: 'ruler' }, rulerCanvas, rangeEl);
  lanesEl = h('div', { class: 'lanes' });
  playheadEl = h('div', { class: 'playhead' });
  snapEl = h('div', { class: 'snapline', style: { display: 'none' } });
  contentEl = h('div', { class: 'tl-content' }, rulerEl, lanesEl, rangeVeil, playheadEl, snapEl);
  scrollEl = h('div', { class: 'tl-scroll' }, contentEl);
  const mixHost = h('aside', { class: 'tl-mixer', hidden: true, 'aria-label': 'Mixer' });
  root.append(bar, sequenceStrip(), h('div', { class: 'tl-main' }, heads, scrollEl, mixHost));
  mountMixer(mixHost, { onToggle: updateBar });

  bindPointer();
  bindDrop();
  new ResizeObserver(() => { if (state.timeline) { contentEl.style.width = `${totalWidth()}px`; drawRuler(); checkWindow(); } }).observe(scrollEl);

  on('timeline', () => render({ reuse: true }));
  on('range', drawRange);
  on('tl-tool', updateBar);
  on('medias', () => render());
  on('selection', () => {
    const c = primaryClip();
    if (c && Object.values(c.keyframes || {}).some(l => l.length) && state.showKf === undefined) state.showKf = true;
    activeKf = null;
    // sem trilhas de keyframes nem envelope na tela, mudar a seleção só troca o contorno dos clipes
    const kfRows = state.showKf && c && state.selection.size === 1;
    if (kfRows || state.showEnv || lanesEl.querySelector('.kfl')) return render();
    for (const el of lanesEl.querySelectorAll('.clip')) el.classList.toggle('sel', state.selection.has(el.dataset.id));
    updateBar();
  });
  on('playhead', d => { updatePlayhead(Boolean(d?.playing)); if (px(state.playhead) > contentEl.clientWidth - 40) contentEl.style.width = `${totalWidth()}px`; });
  on('livechange', () => {});
  // ajusta o zoom ao abrir o projeto e quando a primeira mídia entra na timeline
  let hadMedia = false;
  on('project', () => { waveCache.clear(); waveEls.clear(); stripCache.clear(); state.zoom = 60; scrollEl.scrollLeft = 0; hadMedia = false; retention = null; retentionProject = null; });
  // a curva muda devagar (a rede fecha os dias com atraso): busca ao abrir o projeto e ao voltar ao app depois de um tempo
  on('timeline', () => { if (state.projectId && retentionProject !== state.projectId) loadRetention(); });
  window.addEventListener('focus', () => { if (state.projectId && Date.now() - retentionAt > 20 * 60 * 1000) loadRetention(); });
  on('timeline', () => {
    const has = state.timeline.clips.some(c => c.mediaName);
    if (has && !hadMedia) setTimeout(zoomFit, 60);
    hadMedia = has;
  });
}
