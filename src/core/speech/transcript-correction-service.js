'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { storage, atomicWriteFileSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const C = require('../../engine/compositor');
const foldWord = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^[^\p{L}\p{N}$%]+|[^\p{L}\p{N}$%]+$/gu, '');

/**
 * Leva correções da transcrição (tempos da mídia) às legendas já colocadas na timeline: mapeia o
 * tempo da palavra para cada uso da mídia na timeline e troca a palavra na legenda que a exibe.
 * Só altera a palavra que confere com o texto antigo; edições manuais diferentes ficam intactas.
 */
function captionCorrectionOps(timeline, mediaName, changed) {
  const r3 = v => Math.round(v * 1000) / 1000;
  const sources = (timeline.clips || []).filter(c => c.mediaName === mediaName && !c.linkedAudioId && (c.type === 'audio' || c.type === 'media') && !c.audio?.muted);
  const capTracks = new Set((timeline.tracks || []).filter(t => t.type === 'caption').map(t => t.id));
  const caps = (timeline.clips || []).filter(c => c.type === 'caption' || capTracks.has(c.trackId));
  const work = new Map();
  const toTimeline = t => sources.flatMap(c => {
    return t >= c.inPoint - 0.01 && t <= c.inPoint + C.sourceSpan(c) + 0.01 ? [c.start + C.localTimeForSource(c, t)] : [];
  });
  for (const ch of changed) {
    const mid = (ch.oldWords[0].start + ch.oldWords[ch.oldWords.length - 1].end) / 2;
    for (const T of toTimeline(mid)) {
      const cap = caps.find(c => T >= c.start - 0.05 && T <= c.start + c.duration + 0.05);
      if (!cap) continue;
      const cur = work.get(cap.id) || { text: String(cap.text || ''), words: Array.isArray(cap.words) ? cap.words.map(w => ({ ...w })) : null };
      if (cur.words?.length) {
        // primeira palavra antiga: a entrada da legenda mais próxima do seu tempo com o mesmo texto
        const t0 = toTimeline((ch.oldWords[0].start + ch.oldWords[0].end) / 2).sort((a, b) => Math.abs(a - T) - Math.abs(b - T))[0];
        let k = -1, best = 0.3;
        cur.words.forEach((w, i) => { const d = Math.abs(cap.start + w.t + (w.d || 0) / 2 - t0); if (d < best && foldWord(w.w) === foldWord(ch.oldWords[0].word)) { best = d; k = i; } });
        if (k < 0) continue;
        const n = ch.oldWords.length;
        if (!ch.oldWords.every((o, j) => cur.words[k + j] && foldWord(cur.words[k + j].w) === foldWord(o.word))) continue;
        const span = cur.words.slice(k, k + n);
        const a = span[0].t, b = span[n - 1].t + (span[n - 1].d || 0.05);
        const repl = ch.words.length === n
          ? span.map((w, j) => ({ ...w, w: ch.words[j].word }))
          : ch.words.map((w, j) => ({ ...span[0], w: w.word, t: r3(a + (b - a) * j / ch.words.length), d: r3((b - a) / ch.words.length) }));
        cur.words.splice(k, n, ...repl);
        cur.text = cur.words.map(w => w.w).join(' ');
      } else {
        const esc = ch.oldWords.map(o => o.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
        const re = new RegExp(`(^|[^\\p{L}\\p{N}])${esc}(?=$|[^\\p{L}\\p{N}])`, 'iu');
        if (!re.test(cur.text)) continue;
        cur.text = cur.text.replace(re, (m, pre) => `${pre}${ch.to}`);
      }
      work.set(cap.id, cur);
    }
  }
  return [...work.entries()].map(([clipId, v]) => ({ type: 'setClip', clipId, props: v.words ? { text: v.text, words: v.words } : { text: v.text } }));
}

function correctWithCaptions(pid, mediaName, corrections, options = {}) {
  const current = timelineEngine.getTimeline(pid);
  const expected = timelineEngine.normalizeRevisionId(options.expectedRevision);
  if (expected && expected !== current.revision) throw Object.assign(new Error('Conflito de revisão; recarregue a timeline.'), { code: 'REVISION_CONFLICT', statusCode: 409 });
  const prepared = mi.correctTranscript(pid, mediaName, corrections, { client: options.client, dryRun: true });
  const ops = options.updateCaptions === false || !prepared.ok ? [] : captionCorrectionOps(current, mediaName, prepared.changed);
  if (prepared.ok && options.updateCaptions !== false) {
    for (const ch of prepared.changed) {
      const sources = current.clips.filter(c => c.mediaName === mediaName && !c.linkedAudioId && !c.audio?.muted);
      const inUse = sources.some(c => ch.oldWords.some(w => {
        if (w.end <= c.inPoint || w.start >= c.inPoint + C.sourceSpan(c)) return false;
        const t = c.start + C.localTimeForSource(c, (w.start+w.end)/2);
        return current.clips.some(cap => cap.type === 'caption' && t >= cap.start && t <= cap.start+cap.duration);
      }));
      if (inUse && !captionCorrectionOps(current, mediaName, [ch]).length) {
        return { ok: false, applied: false, dryRun: Boolean(options.dryRun), mediaName, changes: prepared.changes, errors: [{ code: 'CAPTION_CORRECTION_AMBIGUOUS', message: 'A correção atravessa legendas ou diverge de uma edição manual. Corrija um trecho por legenda ou use updateCaptions=false explicitamente.' }], captions: { updated: 0 } };
      }
    }
  }
  // Validate every caption/lock before touching the transcript.
  const working = JSON.parse(JSON.stringify(current));
  for (const op of ops) timelineEngine.executeSingleOperation(working, op);
  const compact = r => ({ ...r, changed: undefined, captions: { updated: ops.length, clipIds: ops.map(o => o.clipId) } });
  if (options.dryRun || !prepared.ok) return compact({ ...prepared, dryRun: Boolean(options.dryRun) });
  const paths = storage.projectPaths(pid), record = mi.requireRecord(pid, mediaName);
  const files = [mi.transcriptFile(pid, record), mi.recordPath(pid, mediaName), mi.annotationsPath(pid), timelineEngine.getTimelineFilePath(pid), `${timelineEngine.getTimelineFilePath(pid)}.bak`];
  const revisionFile = timelineEngine.getRevisionFilePath(pid, `revision-${Number(current.revisionNumber) + 1}`);
  files.push(revisionFile);
  const before = new Map(files.filter(Boolean).map(f => [f, fs.existsSync(f) ? fs.readFileSync(f) : null]));
  try {
    const result = mi.correctTranscript(pid, mediaName, corrections, { client: options.client });
    if (!result.applied) return compact(result);
    const applied = ops.length ? timelineEngine.applyOperations(pid, ops, { ...options, expectedRevision: current.revision, tool: 'media_correct_transcript' }) : null;
    // nome corrigido uma vez vale para as próximas transcrições
    try { const cs = require('./caption-service').captionService; cs.learnVocabulary(prepared.changed.flatMap(ch => { const old = new Set(ch.oldWords.map(w => w.word)); const fresh = ch.words.map(w => w.word).filter(w => !old.has(w)); return fresh.length ? [ch.to, ...fresh] : []; })); cs.learnAliases(prepared.changed.map(ch => ({ from: ch.from, to: ch.to }))); } catch { /* aprender é opcional */ }
    return compact({ ...result, revision: applied?.revision || current.revision });
  } catch (error) {
    for (const [file, bytes] of before) { if (bytes) atomicWriteFileSync(file, bytes); else if (fs.existsSync(file)) fs.rmSync(file, { force: true }); }
    mi.recordCache.clear(); mi.wordCache = null;
    throw error;
  }
}
module.exports = { correctWithCaptions, captionCorrectionOps };
