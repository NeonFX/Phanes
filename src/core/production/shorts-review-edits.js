'use strict';

const { audioBus, prop, sourceTime } = require('../../engine/compositor');
const { frameTime } = require('../../engine/timebase');
const { ENDING_BREATH } = require('./shorts-editorial');
const r3 = value => Math.round(value * 1000) / 1000;
const fail = (code, message) => { throw Object.assign(new Error(message), { code, statusCode: 422 }); };

function endingClip(tl, cut) {
  if (!cut.source?.ranges?.length || !cut.source.mediaName) return null;
  const last = tl.clips.filter(c => c.cut === cut.id && c.mediaName === cut.source.mediaName && c.type === 'media' && !c.freeze)
    .sort((a, b) => b.start + b.duration - a.start - a.duration)[0];
  if (!last || last.speedRamp || (last.speed || 1) !== 1) return null;
  return last;
}

function musicClips(tl, cut) {
  const tracks = new Map(tl.tracks.map(t => [t.id, t]));
  return tl.clips.filter(c => c.cut === cut.id && c.type === 'audio' && audioBus(tracks.get(c.trackId), tl.settings.audioDucking) === 'music');
}

function reusedFootage(tl, cut) {
  const clips = tl.clips.filter(c => c.cut === cut.id && c.type === 'media' && c.mediaKind === 'video' &&
    c.mediaName && !c.freeze && !c.multicam && !c.compound)
    .sort((a, b) => a.start - b.start)
    .map(clip => {
      const a = sourceTime(clip, 0), b = sourceTime(clip, clip.duration);
      return { clip, start: Math.min(a, b), end: Math.max(a, b) };
    });
  return clips.flatMap((later, index) => {
    const earlier = clips.slice(0, index).find(take => take.clip.mediaName === later.clip.mediaName &&
      take.clip.start + take.clip.duration <= later.clip.start + .001 &&
      Math.min(take.end, later.end) - Math.max(take.start, later.start) >= .5);
    return earlier ? [{ first: r3(earlier.clip.start - cut.start), repeat: r3(later.clip.start - cut.start) }] : [];
  });
}

function endBounds(last, cut, duration) {
  const end = r3(last.inPoint + last.duration);
  return { mediaName: last.mediaName, sourceEnd: end,
    min: r3(Math.max(last.inPoint + 0.28, last.inPoint + (5 - (last.start - cut.start)), end - 8)),
    max: r3(Math.min(duration, end + 8)), duration };
}

function freezeOps(last, id, start, duration, sourceEnd, fps) {
  const at = r3(Math.max(last.inPoint, sourceEnd - frameTime(1, fps)));
  const t = at - last.inPoint;
  const transform = { ...last.transform, x: prop(last, 'x', t), y: prop(last, 'y', t), scale: prop(last, 'scale', t) };
  const zoom = prop(last, 'camera.zoom', t);
  return [{ type: 'addMedia', clipId: id, trackId: last.trackId, mediaName: last.mediaName, start, duration,
    inPoint: at, freeze: true, transform, label: 'Respiro final', audio: { muted: true } },
  { type: 'setClip', clipId: id, props: { fill: last.fill ?? null, regionBlur: last.regionBlur ?? null, cameraAnchor: last.cameraAnchor ?? null } },
  ...(Number.isFinite(zoom) && zoom !== 1 ? [{ type: 'applyKeyframes', clipId: id, keyframes: { 'camera.zoom': [{ t: 0, v: zoom }] } }] : [])];
}

function retainedCaption(cap, end) {
  const duration = r3(end - cap.start);
  const retained = cap.words?.filter(w => w.t + w.d / 2 < duration);
  if (duration < 0.04 || (retained && !retained.length)) return { type: 'deleteClips', clipIds: [cap.id] };
  return { type: 'setClip', clipId: cap.id, props: { duration, ...(retained ? { text: retained.map(w => w.w).join(' '), words: retained } : {}) } };
}

function endingOps(tl, cut, last, { end, duration, words, extraCaptions }) {
  const bounds = endBounds(last, cut, duration);
  if (!Number.isFinite(end) || end < bounds.min - 0.001 || end > bounds.max + 0.001) {
    fail('SHORT_END_RANGE', `Escolha um fim entre ${bounds.min.toFixed(2)} s e ${bounds.max.toFixed(2)} s da gravação.`);
  }
  if (Math.abs(end - bounds.sourceEnd) < 0.005) return [];
  const previous = words.findLast(w => w.start < end - 0.008);
  // Keep the selected room tone or gameplay reaction and extend a selection inside a word to its end.
  const sourceEnd = r3(Math.min(duration, Math.max(end, previous?.end || end)));
  const air = Math.max(0, sourceEnd - (previous?.end ?? sourceEnd));
  const endingCard = tl.clips.find(c => c.cut === cut.id && c.id === `${cut.id}-editorial-ending`);
  const breath = cut.finish === 'editorial' ? (endingCard ? ENDING_BREATH : 0) : .36;
  const hold = r3(Math.max(0, breath - air));
  const videoEnd = r3(last.start + sourceEnd - last.inPoint);
  const cutEnd = r3(videoEnd + (hold >= 0.04 ? hold : 0));
  const delta = r3(cutEnd - cut.end);
  const tracks = new Map(tl.tracks.map(t => [t.id, t]));
  if (delta && tl.clips.some(c => c.start >= cut.end - 0.0005 && tracks.get(c.trackId)?.locked)) {
    fail('SHORT_END_LOCKED', 'Desbloqueie as faixas que contêm clipes depois deste corte para ajustar o final.');
  }
  const holdId = `${cut.id}hold`;
  const members = tl.clips.filter(c => c.cut === cut.id && c.id !== last.id && c.id !== holdId);
  const ops = delta ? [{ type: 'shiftClips', from: cut.end, delta }] : [];
  for (const m of tl.markers || []) {
    if (delta && m.time >= cut.end - 0.0005) ops.push({ type: 'updateMarker', markerId: m.id, time: r3(m.time + delta) });
  }
  if (tl.clips.some(c => c.id === holdId && c.cut === cut.id && c.freeze)) ops.push({ type: 'deleteClips', clipIds: [holdId] });
  ops.push({ type: 'trimEdge', clipId: last.id, edge: 'right', to: videoEnd },
    { type: 'setClip', clipId: last.id, props: { audio: { fadeOut: r3(Math.min(0.16, Math.max(0, air - 0.018))) } } });
  if (hold >= 0.04) ops.push(...freezeOps(last, holdId, videoEnd, hold, sourceEnd, tl.settings.fpsRate || tl.settings.fps),
    { type: 'tagCut', cutId: cut.id, clipIds: [holdId] });
  for (const c of members) {
    if (c.type === 'caption') {
      if (c.start + c.duration > videoEnd) ops.push(retainedCaption(c, videoEnd));
    } else if (c.id === `${cut.id}-trilha` && c.audio?.loop) {
      ops.push({ type: 'setClip', clipId: c.id, props: { duration: r3(cutEnd - c.start) } });
    } else if (c.id === `${cut.id}-editorial-base`) {
      ops.push({ type: 'setClip', clipId: c.id, props: { duration: r3(cutEnd - c.start) } });
    } else if (c.id === `${cut.id}-editorial-ending`) {
      ops.push({ type: 'moveClip', clipId: c.id, start: r3(cutEnd - c.duration) });
    } else if (c.id === `${cut.id}-editorial-moment` && c.start + c.duration > cutEnd - (endingCard?.duration || 0) - .1) {
      ops.push({ type: 'deleteClips', clipIds: [c.id] });
    } else if (c.id === `${cut.id}-canal`) {
      ops.push({ type: 'moveClip', clipId: c.id, start: r3(Math.max(cut.start, c.start + delta)) });
    } else if (c.start + c.duration > cutEnd) {
      if (c.start >= cutEnd - 0.04) fail('SHORT_END_HAS_EDIT', 'Há um elemento editado depois desse ponto. Mova-o na timeline para encurtar o corte.');
      ops.push({ type: 'trimEdge', clipId: c.id, edge: 'right', to: cutEnd });
    }
  }
  if (sourceEnd > bounds.sourceEnd) ops.push(...extraCaptions(bounds.sourceEnd, sourceEnd));
  const ranges = cut.source.ranges.map(range => [...range]);
  ranges[ranges.length - 1][1] = sourceEnd;
  ops.push({ type: 'setCut', cutId: cut.id, source: { ...cut.source, ranges } });
  return ops;
}

module.exports = { endBounds, endingClip, endingOps, musicClips, reusedFootage };
