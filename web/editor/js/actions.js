// Ações de edição compartilhadas por barra de ferramentas, atalhos e menus.
import { state, C, commit, editCompound as storeEditCompound, toast, select, selectedClips, primaryClip, clipById, trackById, sortedTracks, mediaByName, setPlayhead, snapFrame, emit, clipKind, api, refreshMedias, reloadTimeline, fmtDecimal } from './store.js';
import { getActiveKeyframe, copyActiveKeyframe, pasteKeyframeAtPlayhead } from './timeline.js';

const unlocked = clip => !trackById(clip.trackId)?.locked;
const onMain = clip => trackById(clip.trackId)?.role === 'main';

/* ---------- Faixa principal magnética e ferramentas da timeline ---------- */
const MAGNET_KEY = 'cs-tl-magnet';
try { state.magnet = localStorage.getItem(MAGNET_KEY) !== '0'; } catch { state.magnet = true; }
state.tlTool = 'select';
/** Faixa principal magnética: aparar e excluir nela fecham o espaço e as outras faixas acompanham. */
export function toggleMagnet(on = !state.magnet) {
  state.magnet = Boolean(on);
  try { localStorage.setItem(MAGNET_KEY, state.magnet ? '1' : '0'); } catch {}
  emit('tl-tool');
  toast(state.magnet ? 'Faixa principal magnética' : 'Faixa principal livre (aparar deixa espaço)', false, { key: 'magnet' });
}
/** select | roll | slip | slide */
const TOOL_HINT = {
  roll: 'Rolar: arraste um corte entre dois clipes',
  slip: 'Slip: arraste o clipe para trocar o trecho mostrado',
  slide: 'Slide: arraste o clipe entre os vizinhos'
};
export function setTool(tool) {
  const next = ['select', 'roll', 'slip', 'slide'].includes(tool) ? tool : 'select';
  if (next === state.tlTool) return;
  state.tlTool = next;
  emit('tl-tool');
  if (TOOL_HINT[next]) toast(`${TOOL_HINT[next]} (V volta à seleção)`, false, { key: 'tool' });
}
/** Ripple (e sync com as outras faixas) para uma edição neste clipe, conforme o ímã e a tecla Ctrl. */
export function rippleFor(clip, { force = false } = {}) {
  const magnetMain = Boolean(state.magnet && clip && onMain(clip));
  return { ripple: force || magnetMain, sync: magnetMain };
}
const under = t => state.timeline.clips.filter(c => t > c.start + 0.04 && t < c.start + c.duration - 0.04 && unlocked(c));

export function splitAtPlayhead() {
  const t = snapFrame(state.playhead);
  let targets = selectedClips().filter(c => t > c.start + 0.04 && t < c.start + c.duration - 0.04);
  if (!targets.length) targets = under(t);
  if (!targets.length) return toast('Posicione o playhead sobre um clipe para dividir');
  return commit(targets.map(c => ({ type: 'splitClip', clipId: c.id, at: t })), `Dividir em ${fmtDecimal(t, 2)} s`);
}

export function deleteSelected(ripple = false) {
  const clips = selectedClips().filter(unlocked);
  if (!clips.length) return;
  // na faixa principal magnética, excluir fecha o espaço e o resto do vídeo acompanha
  const magnetMain = state.magnet && clips.every(onMain);
  const r = ripple || magnetMain;
  return commit({ type: 'deleteClips', clipIds: clips.map(c => c.id), ripple: r, ...(magnetMain ? { sync: true } : {}) }, r ? 'Excluir e fechar espaço' : 'Excluir');
}

export function duplicateSelected() {
  const clips = selectedClips();
  if (!clips.length) return;
  return commit(clips.map(c => ({ type: 'duplicateClip', clipId: c.id })), 'Duplicar');
}

export function copySelected() {
  if (getActiveKeyframe() && copyActiveKeyframe()) return;
  const clips = selectedClips();
  if (!clips.length) return;
  state.clipboard = { base: Math.min(...clips.map(c => c.start)), clips: JSON.parse(JSON.stringify(clips)) };
  state.lastCopyKind = 'clip';
  toast(`${clips.length} clipe(s) copiado(s)`);
}

export function paste() {
  if (state.lastCopyKind === 'kf' && state.kfClipboard && primaryClip()) {
    return pasteKeyframeAtPlayhead();
  }
  if (!state.clipboard) {
    if (state.kfClipboard && primaryClip()) return pasteKeyframeAtPlayhead();
    return;
  }
  const at = snapFrame(state.playhead);
  const ops = state.clipboard.clips.map(c => ({ type: 'pasteClip', clip: c, trackId: trackById(c.trackId) ? c.trackId : undefined, start: at + (c.start - state.clipboard.base) }));
  return commit(ops, 'Colar');
}

export function cutSelected() { copySelected(); return deleteSelected(false); }

// copiar/colar propriedades vivem em paste-props.js (painel para escolher o que colar)
export { copyProps, pasteProps, openPresets } from './paste-props.js';

/**
 * Q/W: apara até o playhead fechando o espaço (ripple), como nos editores profissionais. Sem seleção, vale
 * o clipe da faixa principal sob o playhead (ou os clipes sob ele, cada um na sua faixa). Q leva o playhead
 * ao ponto do corte, para continuar assistindo de onde o vídeo segue.
 */
export async function trimToPlayhead(edge) {
  const t = snapFrame(state.playhead);
  let targets = selectedClips().filter(c => unlocked(c) && t > c.start && t < c.start + c.duration);
  if (!targets.length) { const u = under(t).filter(c => c.type !== 'caption'); const main = u.find(onMain); targets = main ? [main] : u; }
  if (!targets.length) return;
  const one = targets.length === 1;
  const ops = targets.map(c => { const r = rippleFor(c, { force: true }); return { type: 'trimEdge', clipId: c.id, edge, to: t, ripple: true, ...(one && r.sync ? { sync: true } : {}) }; });
  const startAt = edge === 'left' ? Math.min(...targets.map(c => c.start)) : null;
  const tl = await commit(ops, edge === 'left' ? 'Aparar início' : 'Aparar fim');
  if (tl && startAt !== null) setPlayhead(startAt);
  return tl;
}

/** Alt+←/→: empurra os clipes selecionados alguns quadros, sem passar por cima do vizinho. */
export function nudgeSelected(frames) {
  const clips = selectedClips().filter(unlocked);
  if (!clips.length) return;
  const d = frames / (state.timeline.settings?.fps || 30);
  const ids = new Set(clips.map(c => c.id));
  for (const c of clips) {
    const s = c.start + d, e = s + c.duration;
    if (s < -1e-6) return toast('O clipe já está no começo', false, { key: 'nudge' });
    const hit = state.timeline.clips.find(o => !ids.has(o.id) && o.trackId === c.trackId && o.start < e - 1e-6 && o.start + o.duration > s + 1e-6);
    if (hit) return toast('Sem espaço: o clipe vizinho está colado', false, { key: 'nudge' });
  }
  return commit(clips.map(c => ({ type: 'moveClip', clipId: c.id, start: Math.round(Math.max(0, c.start + d) * 1e6) / 1e6 })), frames > 0 ? 'Empurrar para a direita' : 'Empurrar para a esquerda');
}

export function freezeFrame() {
  const t = snapFrame(state.playhead);
  const c = [primaryClip(), ...under(t)].find(x => x && clipKind(x) === 'video' && t >= x.start && t <= x.start + x.duration);
  if (!c) return toast('Posicione o playhead sobre um clipe de vídeo');
  return commit({ type: 'freezeFrame', clipId: c.id, at: t, duration: 2 }, 'Congelar quadro');
}

export function detachAudio() {
  const clips = selectedClips().filter(c => clipKind(c) === 'video' && mediaByName(c.mediaName)?.audio !== false);
  if (!clips.length) return toast('Selecione um clipe de vídeo com áudio');
  return commit(clips.map(c => ({ type: 'detachAudio', clipId: c.id })), 'Separar áudio');
}

export function groupSelected() {
  const ids = selectedClips().map(c => c.id);
  if (ids.length < 2) return toast('Selecione dois ou mais clipes para agrupar');
  return commit({ type: 'groupClips', clipIds: ids }, 'Agrupar');
}
export function ungroupSelected() {
  const ids = selectedClips().filter(c => c.groupId).map(c => c.id);
  if (!ids.length) return;
  return commit({ type: 'ungroupClips', clipIds: ids }, 'Desagrupar');
}

/** M: marca a agulha; com um marcador já ali, abre o editor dele (M de novo = renomear, colorir, virar capítulo). */
export async function addMarker() {
  const markers = await import('./markers.js');
  const here = markers.markerAtPlayhead();
  if (here) return markers.openMarkerEditorFor(here.id);
  // próximo número livre (apagar o 2 e marcar de novo não repete "Marcador 3")
  const n = 1 + Math.max(0, ...state.timeline.markers.map(m => Number(/^Marcador (\d+)$/i.exec(m.label || '')?.[1]) || 0));
  return commit({ type: 'addMarker', time: snapFrame(state.playhead), label: `Marcador ${n}` }, 'Marcador');
}

export function selectAll() { select(state.timeline.clips.map(c => c.id)); }

export function jumpEdit(dir) {
  const pts = new Set([0, state.timeline.duration]);
  for (const c of state.timeline.clips) { pts.add(c.start); pts.add(Math.round((c.start + c.duration) * 1000) / 1000); }
  for (const m of state.timeline.markers) pts.add(m.time);
  const sorted = [...pts].sort((a, b) => a - b);
  const t = state.playhead;
  const next = dir > 0 ? sorted.find(p => p > t + 0.01) : [...sorted].reverse().find(p => p < t - 0.01);
  if (next !== undefined) setPlayhead(next);
}

export function addKeyframesAtPlayhead() {
  const c = primaryClip();
  if (!c) return toast('Selecione um clipe para adicionar keyframes');
  const t = Math.round(Math.max(0, Math.min(c.duration, state.playhead - c.start)) * 1000) / 1000;
  const props = c.type === 'audio' ? ['volume'] : ['x', 'y', 'scale', 'rotation', 'opacity'];
  state.showKf = true;
  return commit(props.map(p => ({ type: 'setKeyframe', clipId: c.id, property: p, t, value: C.prop(c, p, t) })), 'Adicionar keyframes');
}

/* ---------- Inserção de itens da biblioteca ---------- */

function freeAt(trackId, start, dur, ignoreId = null) {
  return !state.timeline.clips.some(c => c.trackId === trackId && c.id !== ignoreId && c.start < start + dur - 0.001 && c.start + c.duration > start + 0.001);
}
function trackEnd(trackId) {
  return state.timeline.clips.filter(c => c.trackId === trackId).reduce((m, c) => Math.max(m, c.start + c.duration), 0);
}

/** Ajusta o ponto de inserção: dentro de um clipe existente vira inserção magnética (ripple). */
export function resolveDrop(trackId, start, dur, ignoreId = null) {
  if (freeAt(trackId, start, dur, ignoreId)) return { start, ripple: false };
  const hit = state.timeline.clips.find(c => c.trackId === trackId && c.id !== ignoreId && start > c.start && start < c.start + c.duration);
  if (hit) return { start: start < hit.start + hit.duration / 2 ? hit.start : Math.round((hit.start + hit.duration) * 1000) / 1000, ripple: true };
  return { start, ripple: true };
}

/* ---------- Trecho da origem (entrada/saída marcadas na mídia antes de inserir) ---------- */
// Vale para todo jeito de pôr a mídia na timeline: clique duplo, arrastar, inserir (,) e sobrescrever (.).
const sourceRanges = new Map(); // nome da mídia → { in, out } em segundos da origem
let sourceOpen = null;
export const sourceRange = name => sourceRanges.get(name) || null;
/** Marca (ou limpa, com null) o trecho da mídia. Aceita só um dos lados: o outro fica na borda da mídia. */
export function setSourceRange(name, range) {
  const media = mediaByName(name);
  const total = Math.max(0, Number(media?.duration) || 0);
  if (!range || !total) sourceRanges.delete(name);
  else {
    const lo = Math.max(0, Math.min(total, Number(range.in) || 0));
    let hi = Math.max(0, Math.min(total, range.out == null ? total : Number(range.out)));
    if (hi <= lo + 0.04) hi = Math.min(total, lo + 0.04);
    if (lo <= 0.001 && hi >= total - 0.001) sourceRanges.delete(name); else sourceRanges.set(name, { in: Math.round(lo * 1000) / 1000, out: Math.round(hi * 1000) / 1000 });
  }
  emit('source-range', { name });
}
/** Ponto de entrada na origem para a mídia entrar na timeline (0 sem trecho marcado). */
export const sourceIn = media => (media.kind === 'image' ? 0 : sourceRanges.get(media.name)?.in || 0);
/** Monitor de origem: a mídia aberta para ver, ouvir e marcar o trecho antes de inserir. */
export const sourceMedia = () => (sourceOpen ? mediaByName(sourceOpen) : null);
export function openSource(media) {
  if (!media || media.kind === 'image' || media.missingMedia || media.missing || media.status === 'missing') return;
  holdMedia(media);
  sourceOpen = media.name;
  emit('source', { name: media.name });
}
export function closeSource() {
  if (!sourceOpen) return;
  sourceOpen = null;
  emit('source', { name: null });
}

export function defaultDuration(media) {
  if (media.kind === 'image') return 5;
  const r = sourceRanges.get(media.name);
  return Math.max(0.2, r ? r.out - r.in : media.duration || 5);
}

export function compatibleTrack(media, track) {
  if (!track || track.locked) return false;
  if (media.kind === 'audio') return track.type === 'audio';
  return track.type !== 'audio';
}

function pickTrack(media, start, dur) {
  const tracks = sortedTracks().filter(t => compatibleTrack(media, t));
  if (media.kind === 'audio') {
    const music = tracks.find(t => t.role === 'music');
    const order = [music, ...tracks.filter(t => t !== music)].filter(Boolean);
    return order.find(t => freeAt(t.id, start, dur)) || null;
  }
  if (media.kind === 'image') {
    const order = tracks.filter(t => t.type === 'overlay').concat(tracks.filter(t => t.type === 'video' && t.role !== 'main'));
    return order.find(t => freeAt(t.id, start, dur)) || null;
  }
  return tracks.find(t => t.role === 'main') || tracks.find(t => t.type === 'video') || null;
}

/** Adiciona uma mídia à timeline. Sem trackId usa a faixa padrão do tipo, no playhead. */
export async function addMedia(media, { trackId = null, start = null } = {}) {
  holdMedia(media);
  const dur = defaultDuration(media);
  let at = start ?? snapFrame(state.playhead);
  let track = trackId ? trackById(trackId) : null;
  // Primeira gravação de um projeto vazio vai para a faixa principal, no zero, como em qualquer editor.
  // Solta em V2 ou no meio da régua, virava B-roll (fora do texto e da fala) com preto antes.
  const main = state.timeline.tracks.find(t => t.role === 'main' && !t.locked);
  if (media.kind === 'video' && main && !state.timeline.clips.some(c => c.mediaName && c.type !== 'caption')) { track = main; at = 0; }
  const ops = [];
  let appended = false;
  if (!track || !compatibleTrack(media, track)) {
    track = pickTrack(media, at, dur);
    if (!track) {
      const type = media.kind === 'audio' ? 'audio' : media.kind === 'image' ? 'overlay' : 'video';
      const id = `${type.slice(0, 1)}${Date.now().toString(36)}`;
      ops.push({ type: 'addTrack', trackId: id, trackType: type, name: { audio: 'Áudio', overlay: 'Sobreposição', video: 'Vídeo' }[type] + ' ' + (state.timeline.tracks.filter(t => t.type === type).length + 1) });
      track = { id };
    } else if (start === null && media.kind === 'video' && !freeAt(track.id, at, dur)) {
      at = Math.round(trackEnd(track.id) * 1000) / 1000; // faixa principal ocupada no playhead: anexa ao final
      appended = true;
    }
  }
  const pos = ops.length ? { start: at, ripple: false } : resolveDrop(track.id, at, dur);
  ops.push({ type: 'addClip', trackId: track.id, mediaName: media.name, label: media.displayName || media.name, start: pos.start, duration: dur, inPoint: sourceIn(media), ripple: pos.ripple });
  const before = new Set(state.timeline.clips.map(c => c.id));
  const tl = await commit(ops, `Adicionar ${media.displayName || media.name}`);
  const added = tl?.clips.find(c => !before.has(c.id));
  if (added) { select(added.id); closeSource(); }
  // diz onde foi parar e como pôr no playhead (o botão não corta o que já está na faixa)
  if (added && appended) toast('Adicionado ao fim da faixa principal · a tecla , insere no playhead', false, { key: 'add-appended' });
  return added;
}

/** Mídia "na mão": a última escolhida na biblioteca; `,` insere e `.` sobrescreve com ela. */
let mediaInHand = null;
export const holdMedia = media => { mediaInHand = media?.name || null; };
export const heldMedia = () => (mediaInHand ? mediaByName(mediaInHand) : null);

/**
 * Edição de três pontos simples: com trecho marcado (I/O) a mídia entra nele (e dura no máximo o trecho);
 * sem trecho, entra no playhead. `insert` abre espaço e empurra o resto; `overwrite` substitui o que estiver ali.
 */
export async function placeMedia(media, mode = 'insert') {
  media = media || heldMedia();
  if (!media) return toast('Escolha uma mídia na biblioteca primeiro');
  if (media.missingMedia || media.missing || media.status === 'missing') return toast('Arquivo ausente: relinke a mídia antes', true);
  holdMedia(media);
  const { currentRange } = await import('./agent-focus.js');
  const range = currentRange();
  const marks = range?.source === 'marks' ? range : null;
  const at = snapFrame(marks ? marks.start : state.playhead);
  let dur = defaultDuration(media);
  if (marks) dur = media.kind === 'image' ? marks.end - marks.start : Math.min(dur, marks.end - marks.start);
  const tracks = sortedTracks().filter(t => compatibleTrack(media, t));
  const track = media.kind === 'audio'
    ? tracks.find(t => t.role === 'music') || tracks[0]
    : tracks.find(t => t.role === 'main') || tracks.find(t => t.type === 'video');
  if (!track) return toast('Nenhuma faixa desbloqueada para essa mídia', true);
  const before = new Set(state.timeline.clips.map(c => c.id));
  const name = media.displayName || media.name;
  const tl = await commit({ type: 'addClip', trackId: track.id, mediaName: media.name, label: name, start: at, duration: dur, inPoint: sourceIn(media), edit: mode }, `${mode === 'overwrite' ? 'Sobrescrever' : 'Inserir'} ${name}`);
  const added = tl?.clips.find(c => !before.has(c.id));
  if (added) { select(added.id); closeSource(); setPlayhead(added.start + added.duration); }
  return added;
}

export async function addText(preset, { start = null, trackId = null, text } = {}) {
  const before = new Set(state.timeline.clips.map(c => c.id));
  const tl = await commit({ type: 'addText', preset, text, start: start ?? snapFrame(state.playhead), duration: 4, trackId: trackId || undefined }, 'Adicionar texto');
  const added = tl?.clips.find(c => !before.has(c.id));
  if (added) { select(added.id); emit('focus-text', { clipId: added.id }); }
  return added;
}

export async function addAdjustmentLayer(opts = {}) {
  const before = new Set(state.timeline.clips.map(c => c.id));
  const start = opts.start ?? snapFrame(state.playhead);
  const tl = await commit({
    type: 'addAdjustmentLayer',
    start,
    ...(opts.duration !== undefined ? { duration: opts.duration } : {}),
    ...(opts.trackId ? { trackId: opts.trackId } : {}),
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.look ? { look: opts.look } : {}),
    ...(opts.intensity !== undefined ? { intensity: opts.intensity } : {})
  }, 'Adicionar Camada de Ajuste');
  const added = tl?.clips.find(c => !before.has(c.id));
  if (added) select(added.id);
  return added;
}

export function applyTransition(type, duration = 0.5, clipId = null) {
  let clip = clipId ? clipById(clipId) : primaryClip();
  if (!clip) {
    // sem seleção: usa o clipe que começa mais perto do playhead na faixa principal
    const cands = state.timeline.clips.filter(c => c.type !== 'audio' && c.type !== 'caption').sort((a, b) => Math.abs(a.start - state.playhead) - Math.abs(b.start - state.playhead));
    clip = cands[0];
  }
  if (!clip || clip.type === 'audio') return toast('Selecione o clipe que entra na transição');
  select(clip.id);
  if (type === 'none') return commit({ type: 'removeTransition', clipId: clip.id }, 'Corte seco');
  return commit({ type: 'addTransition', clipId: clip.id, transitionType: type, duration }, `Transição ${type}`);
}

/** Tocar ao contrário (ou voltar ao normal): o servidor gera a mídia invertida do trecho e troca no clipe. */
/**
 * Clipe composto: junta a seleção (de várias faixas) num clipe só. O servidor grava a mixagem do som antes,
 * então a edição pode levar um instante; Ctrl+Z desfaz como qualquer outra.
 */
let compounding = false;
export async function compoundSelected() {
  const clips = selectedClips().filter(c => c.type !== 'caption');
  if (clips.length < 2) return toast('Selecione dois ou mais clipes para juntar num composto');
  if (compounding) return false;
  compounding = true;
  toast('Juntando os clipes…');
  try {
    const r = await api(`/projects/${state.projectId}/compound`, { json: { clipIds: clips.map(c => c.id) } });
    await refreshMedias();
    await reloadTimeline(true);
    select(r.clipId);
    toast(`${r.clips} clipes viraram um composto`);
    return true;
  } catch (err) {
    toast(err.message || 'Não deu para criar o composto', true);
    return false;
  } finally { compounding = false; }
}
export async function breakCompound(c = primaryClip()) {
  if (!c?.compound) return false;
  try {
    await api(`/projects/${state.projectId}/compound/break`, { json: { clipId: c.id } });
    await reloadTimeline(true);
    select([]);
    toast('Composto desfeito: os clipes voltaram às faixas');
    return true;
  } catch (err) {
    toast(err.message || 'Não deu para desfazer o composto', true);
    return false;
  }
}
/**
 * Multicam: os clipes selecionados (uma câmera por clipe, mais o som externo) viram um grupo sincronizado pelo som.
 * Fica um clipe só na timeline; trocar de câmera é no visor embaixo do monitor (multicam.js).
 */
let syncing = false;
export async function multicamSelected() {
  const clips = selectedClips().filter(c => c.type !== 'caption' && !c.linkedTo);
  if (clips.length < 2) return toast('Selecione os clipes das câmeras (dois ou mais) para criar o multicam');
  if (syncing) return false;
  syncing = true;
  toast('Sincronizando as câmeras pelo som…', false, { key: 'multicam' });
  try {
    const r = await api(`/projects/${state.projectId}/multicam`, { json: { clipIds: clips.map(c => c.id) } });
    await reloadTimeline(true);
    select(r.clipId);
    refreshMedias().catch(() => {}); // as câmeras começam a gerar o arquivo leve: a biblioteca passa a acompanhar
    const cams = r.angles.filter(a => a.video).length;
    toast(r.unsynced.length ? `Multicam criado, mas o som de ${r.unsynced.join(' e ')} não bateu: ficou pela posição na timeline (dá para acertar no painel)` : `Multicam com ${cams} câmera${cams === 1 ? '' : 's'}, sincronizado pelo som`, false, { key: 'multicam' });
    return true;
  } catch (err) {
    toast(err.message || 'Não deu para criar o multicam', true, { key: 'multicam' });
    return false;
  } finally { syncing = false; }
}
export const breakMulticam = (c = primaryClip()) => (c?.multicam ? commit([{ type: 'breakMulticam', clipId: c.id }], 'Desfazer multicam') : null);
/** Troca a câmera do trecho inteiro (o corte no playhead é pelo visor de câmeras ou pelas teclas 1 a 9). */
export const switchAngle = (c, angle) => (c?.multicam ? commit([{ type: 'switchAngle', clipId: c.id, angle }], 'Trocar de câmera') : null);
export const setMulticam = (multicamId, patch) => commit([{ type: 'setMulticam', multicamId, ...patch }], 'Ajustar multicam');
/** Corta o multicam para a câmera de quem fala. opts: { minShot, wide }. Uma entrada no histórico. */
export async function autoMulticam(multicamId, opts = {}) {
  try {
    const r = await api(`/projects/${state.projectId}/multicam/auto`, { json: { multicamId, ...opts, expectedRevision: state.timeline?.revision } });
    if (!r.applied) { toast(r.note || 'Nada a cortar'); return r; }
    await reloadTimeline(true);
    toast(`${r.cuts} corte${r.cuts === 1 ? '' : 's'} por quem fala · ${r.method === 'level' ? 'pelo som de cada câmera' : 'pelos turnos de fala'}`);
    return r;
  } catch (err) { toast(err.message, true); return null; }
}

/** Abre o composto para editar por dentro (o conteúdo vira a timeline do editor até "Concluir"). */
export const editCompound = clipId => storeEditCompound(clipId);
export function toggleCompound() {
  const sel = selectedClips();
  return sel.length === 1 && sel[0].compound ? breakCompound(sel[0]) : compoundSelected();
}

/* Tratamentos que geram mídia nova (limpeza de imagem, câmera lenta suave): rodam em segundo plano no servidor. */
const deriving = new Map(); // clipId → { kind, progress, remaining }
export const deriveJob = clipId => deriving.get(clipId) || null;
/** Cancela o tratamento em andamento do clipe; a timeline fica como estava. */
export const cancelDerive = clipId => api(`/projects/${state.projectId}/clips/derive?clipId=${encodeURIComponent(clipId)}`, { method: 'DELETE' }).catch(() => null);
async function runDerive(c, kind, route, body) {
  if (deriving.has(c.id)) return null;
  const pid = state.projectId;
  const job = { kind, progress: 0, remaining: null };
  deriving.set(c.id, job);
  emit('derive', c.id);
  try {
    let st = await api(`/projects/${pid}/clips/${route}`, { json: { clipId: c.id, ...body } });
    while (st.state === 'running') {
      job.progress = st.progress || 0; job.remaining = st.remainingSeconds ?? null;
      emit('derive', c.id);
      await new Promise(r => setTimeout(r, 500));
      st = await api(`/projects/${pid}/clips/derive?clipId=${encodeURIComponent(c.id)}`);
    }
    if (st.state === 'cancelled') { toast('Cancelado · o clipe ficou como estava'); return null; }
    if (st.state !== 'done') throw new Error(st.error?.message || 'O tratamento falhou');
    if (pid !== state.projectId) return null;
    // a tarefa acabou antes de a timeline recarregar: o inspetor reconstruído já mostra o estado final
    deriving.delete(c.id);
    await refreshMedias();
    await reloadTimeline(true);
    return st.result || {};
  } finally {
    deriving.delete(c.id);
    emit('derive', c.id);
  }
}

/** Limpeza de imagem do clipe (ruído 0–3, tremulação, faixas de cor); tudo desligado volta à mídia original. */
export async function cleanImage(c, opts) {
  try {
    const r = await runDerive(c, 'clean', 'clean-image', opts);
    if (!r) return false;
    if (r.changed) toast(r.cleaned ? 'Imagem limpa' : 'O clipe voltou à imagem original');
    return true;
  } catch (err) {
    toast(err.message || 'Não deu para limpar a imagem', true);
    return false;
  }
}
/** Liga ou desliga os quadros intermediários calculados na câmera lenta. */
export async function smoothSlow(c = primaryClip(), on = undefined, extra = {}) {
  if (!c?.mediaName) return false;
  const want = typeof on === 'boolean' ? on : !c.smoothFrom;
  const mode = extra?.mode === 'blend' ? 'blend' : 'optical';
  try {
    const r = await runDerive(c, 'smooth', 'smooth-slow', { on: want, mode });
    if (!r) return false;
    toast(r.smooth ? (r.mode === 'blend' ? 'Câmera lenta com mesclagem de quadros' : 'Câmera lenta com fluxo óptico') : 'O clipe voltou aos quadros originais');
    return true;
  } catch (err) {
    toast(err.message || 'Não deu para suavizar o movimento', true);
    return false;
  }
}

export async function reverseClip(c = primaryClip()) {
  if (!c?.mediaName || c.freeze || c.compound) return false;
  const on = Boolean(c.reversedFrom);
  if (!on) toast('Invertendo o clipe…');
  try {
    await api(`/projects/${state.projectId}/clips/reverse`, { json: { clipId: c.id } });
    await refreshMedias();
    await reloadTimeline(true);
    toast(on ? 'O clipe voltou a tocar normal' : 'O clipe toca ao contrário');
    return true;
  } catch (err) {
    toast(err.message || 'Não deu para inverter o clipe', true);
    return false;
  }
}
