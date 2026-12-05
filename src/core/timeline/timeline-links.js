'use strict';
const C = require('../../engine/compositor');
const copy = o => JSON.parse(JSON.stringify(o));
const same = (a, b) => Math.abs(a - b) < 1e-7;

function bindCaptions(timeline) {
  for (const cap of timeline.clips) {
    if (cap.type !== 'caption' || cap.sourceAnchor || !cap.words?.length) continue;
    const mid = cap.start + cap.duration / 2;
    const source = timeline.clips.filter(c => c.mediaName && !c.linkedAudioId && !c.audio?.muted && c.mediaKind !== 'image' && c.start <= mid && c.start + c.duration >= mid).sort((a, b) => (a.trackId === 'v1' || a.linkedTo ? -1 : 1) - (b.trackId === 'v1' || b.linkedTo ? -1 : 1))[0];
    if (!source) continue;
    cap.sourceAnchor = { clipId: source.id, mediaName: source.mediaName, start: C.sourceTime(source, cap.start - source.start), end: C.sourceTime(source, cap.start + cap.duration - source.start), words: cap.words.map(w => ({ start: C.sourceTime(source, cap.start + w.t - source.start), end: C.sourceTime(source, cap.start + w.t + w.d - source.start) })) };
  }
}

const STASH_EPS = 0.02, STASH_MAX = 400;
/** A origem do clipe ainda contém a fala inteira da âncora? */
function covers(source, anchor) {
  const a = Number(source.inPoint) || 0;
  return anchor.start >= a - STASH_EPS && anchor.end <= a + C.sourceSpan(source) + STASH_EPS;
}

/** Posiciona a legenda (e as palavras) pelo tempo de origem da âncora. Falso quando não sobra nada dela. */
function placeCaption(cap, source, anchor) {
  const start = source.start + C.localTimeForSource(source, anchor.start);
  const end = source.start + C.localTimeForSource(source, anchor.end);
  if (end <= start + 1e-8) return false;
  cap.start = start; cap.duration = end - start;
  if (cap.words && anchor.words) cap.words = cap.words.map((w, i) => anchor.words[i] ? { ...w, t: Math.max(0, source.start + C.localTimeForSource(source, anchor.words[i].start) - start), d: Math.max(0.001, C.localTimeForSource(source, anchor.words[i].end) - C.localTimeForSource(source, anchor.words[i].start)) } : w).filter(w => w.t < cap.duration);
  return true;
}

/**
 * Guarda em timeline.captionStash a legenda inteira (como estava antes do corte) quando aparar o clipe
 * de origem a encurta ou a remove. Uma entrada por legenda: a primeira guardada é a mais completa.
 */
function stashCaption(timeline, prev, wasDropped) {
  const stash = timeline.captionStash ||= [];
  const found = stash.find(s => s.id === prev.id);
  if (found) { if (wasDropped) found.stashDropped = true; return; }
  stash.push({ ...copy(prev), stashDropped: wasDropped });
  if (stash.length > STASH_MAX) stash.splice(0, stash.length - STASH_MAX);
}

/**
 * Devolve as legendas guardadas cuja fala voltou a caber num clipe da mesma mídia. Não devolve o que o
 * usuário editou (a âncora sai na edição) ou apagou, nem por cima de outra legenda já no lugar.
 */
function restoreStashedCaptions(timeline, goneCapTracks) {
  const stash = timeline.captionStash;
  if (!stash?.length) { delete timeline.captionStash; return; }
  const byId = new Map(timeline.clips.map(c => [c.id, c]));
  const keep = [];
  for (const s of stash) {
    if (goneCapTracks.has(s.trackId)) continue;
    const anchor = s.sourceAnchor, existing = byId.get(s.id);
    if (existing ? !existing.sourceAnchor : !s.stashDropped) continue;
    let source = byId.get(existing?.sourceAnchor.clipId || anchor.clipId);
    if (!source || !covers(source, anchor)) {
      const candidates = timeline.clips.filter(c => c.mediaName === anchor.mediaName && !c.linkedTo && c.type !== 'caption');
      if (!candidates.length) continue;
      source = candidates.find(c => covers(c, anchor));
      if (!source) { keep.push(s); continue; }
    }
    const cap = existing || copy(s);
    const full = { ...copy(anchor), clipId: source.id };
    const probe = { words: copy(s.words) };
    if (!placeCaption(probe, source, full)) { keep.push(s); continue; }
    const taken = timeline.clips.some(c => c.type === 'caption' && c.trackId === s.trackId && c.id !== s.id && c.start < probe.start + probe.duration - 0.05 && c.start + c.duration > probe.start + 0.05);
    if (taken) { keep.push(s); continue; }
    delete cap.stashDropped;
    Object.assign(cap, { start: probe.start, duration: probe.duration, words: probe.words, sourceAnchor: full });
    if (!existing) { timeline.clips.push(cap); byId.set(cap.id, cap); }
  }
  if (keep.length) timeline.captionStash = keep; else delete timeline.captionStash;
}

function syncLinks(before, timeline, op) {
  const old = new Map(before.clips.map(c => [c.id, c]));
  // Video moves, trims and ripple edits carry their detached audio. Direct audio
  // edits remain independent, and a batch that already moved both is not doubled.
  // índice por id: projetos longos têm milhares de legendas ancoradas; buscas lineares por legenda
  // tornavam cada operação O(legendas × clipes)
  let byId = new Map(timeline.clips.map(c => [c.id, c]));
  for (const c of timeline.clips.filter(c => c.linkedAudioId)) {
    const prev = old.get(c.id), audio = byId.get(c.linkedAudioId);
    if (!prev || !audio || op.clipId === audio.id || op.type === 'jlCut' || op.type === 'switchAngle' || op.type === 'setMulticam') continue;
    const prevAudio = old.get(audio.id); if (!prevAudio) continue;
    if (audio.jlHandles && (c.start !== prev.start || c.duration !== prev.duration || c.inPoint !== prev.inPoint || c.speed !== prev.speed || JSON.stringify(c.speedRamp) !== JSON.stringify(prev.speedRamp))) {
      const firstSpeed = C.speedAt(c, 0), lastSpeed = C.speedAt(c, 1);
      const pre = Math.max(0, Math.min(audio.jlHandles.pre, c.start, c.inPoint / firstSpeed));
      const post = Math.max(0, Math.min(audio.jlHandles.post, (Number(c.mediaDuration || Infinity) - c.inPoint - C.sourceSpan(c)) / lastSpeed));
      audio.jlHandles = { pre, post };
      audio.start = c.start - pre; audio.duration = c.duration + pre + post;
      audio.inPoint = Math.max(0, c.inPoint + C.sourceOffset(c, -pre)); audio.speed = c.speed;
      if (c.speedRamp) {
        const w = c.speedRamp.window || { from: 0, to: 1 }, span = w.to - w.from;
        audio.speedRamp = { ...copy(c.speedRamp), window: { from: w.from - pre / c.duration * span, to: w.to + post / c.duration * span } };
      } else audio.speedRamp = null;
      continue;
    }
    if (same(audio.start, prevAudio.start)) audio.start = Math.max(0, audio.start + c.start - prev.start);
    if (same(audio.inPoint, prevAudio.inPoint)) audio.inPoint = Math.max(0, audio.inPoint + c.inPoint - prev.inPoint);
    if (same(audio.duration, prevAudio.duration)) audio.duration = Math.max(1/240, audio.duration + c.duration - prev.duration);
    if (c.speed !== prev.speed || JSON.stringify(c.speedRamp) !== JSON.stringify(prev.speedRamp)) { audio.speed = c.speed; audio.speedRamp = copy(c.speedRamp || null); }
  }
  const ids = new Set(timeline.clips.map(c => c.id));
  timeline.clips = timeline.clips.filter(c => !c.linkedTo || ids.has(c.linkedTo));
  byId = new Map(timeline.clips.map(c => [c.id, c]));
  const dropped = new Set();
  // legendas que o próprio usuário tirou nesta operação: o que estava guardado dessas faixas não volta
  const goneCapTracks = new Set(before.clips.filter(c => c.type === 'caption' && !byId.has(c.id)).map(c => c.trackId));
  for (const cap of timeline.clips) {
    const anchor = cap.sourceAnchor, prev = old.get(cap.id);
    if (!anchor || !prev || op.clipId === cap.id) continue;
    const source = byId.get(anchor.clipId);
    const prevSource = old.get(anchor.clipId);
    if (!source) { dropped.add(cap.id); continue; }
    // pedaço novo (divisão reancorou a legenda nele): reposiciona pela origem, nunca descarta
    if (prevSource && same(source.start, prevSource.start) && same(source.inPoint, prevSource.inPoint) && same(source.duration, prevSource.duration) && source.speed === prevSource.speed && JSON.stringify(source.speedRamp) === JSON.stringify(prevSource.speedRamp)) continue;
    // aparar cortou a fala desta legenda: guarda a versão inteira para devolver se o clipe for reestendido
    if (!covers(source, anchor)) stashCaption(timeline, prev, false);
    if (!placeCaption(cap, source, anchor)) { stashCaption(timeline, prev, true); dropped.add(cap.id); }
  }
  if (dropped.size) timeline.clips = timeline.clips.filter(c => !dropped.has(c.id));
  restoreStashedCaptions(timeline, goneCapTracks);
  bindCaptions(timeline);
  syncDepthGroups(old, timeline, op);
}

/**
 * Grupos de efeito de profundidade seguem o clipe-base pelo TEMPO DE ORIGEM da âncora
 * (fx.anchorSource): mover, aparar ou fazer ripple no apresentador desloca recorte, elementos e
 * sons do grupo juntos. Divisão do clipe: reassocia ao pedaço que contém a âncora. Se a âncora
 * deixa de existir na edição, o grupo é removido (nunca fica um recorte órfão fora de sincronia).
 */
function syncDepthGroups(old, timeline, op) {
  const heads = timeline.clips.filter(c => c.subject && c.fx?.role === 'subject' && c.fx.baseClipId && Number.isFinite(c.fx.anchorSource));
  for (const head of heads) {
    const group = head.fx.group;
    const members = timeline.clips.filter(c => c.fx?.group === group || c.sfx?.group === group);
    if (members.some(m => m.id === op.clipId) && op.type !== 'rippleDelete') continue; // edição direta do próprio efeito
    let base = timeline.clips.find(c => c.id === head.fx.baseClipId);
    const prevBase = old.get(head.fx.baseClipId);
    const covers = c => c && c.mediaName === (prevBase || base)?.mediaName && !c.subject && !c.fx && c.inPoint <= head.fx.anchorSource + 1e-6 && c.inPoint + C.sourceSpan(c) >= head.fx.anchorSource - 1e-6;
    if (!covers(base)) {
      const ref = prevBase || base;
      base = ref ? timeline.clips.find(c => c.trackId === ref.trackId && covers(c)) : null;
      if (!base) { timeline.clips = timeline.clips.filter(c => !members.includes(c)); continue; }
      head.fx.baseClipId = base.id;
      if (head.subject.sourceClipId === (prevBase?.id || head.subject.sourceClipId) && !head.freeze) head.subject.sourceClipId = base.id;
      if (head.fx.punch) head.fx.punch.clipId = base.id;
    }
    const newT0 = base.start + C.localTimeForSource(base, head.fx.anchorSource);
    const delta = newT0 - head.fx.window[0];
    if (Math.abs(delta) < 1e-4) continue;
    for (const m of members) m.start = Math.max(0, Math.round((m.start + delta) * 1e9) / 1e9);
    head.fx.window = head.fx.window.map(t => Math.round((t + delta) * 1000) / 1000);
    if (Array.isArray(head.fx.allEvents)) for (const e of head.fx.allEvents) e.t = Math.round((e.t + delta) * 1000) / 1000;
  }
}
module.exports = { bindCaptions, syncLinks, syncDepthGroups };
