'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { projectDir, fail, sha } = require('../creative/creative-engine');
const { speechEditingService } = require('./speech-editing');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const timebase = require('../../engine/timebase');
const vendor = path.join(__dirname, '../../vendor/professional/herk-cut-silences.mjs');
function merge(ranges) {
  const out = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  return out;
}
function complement(deletes, duration) {
  const out = []; let at = 0;
  for (const r of merge(deletes)) { if (r.start > at) out.push({ start: at, end: r.start }); at = r.end; }
  if (at < duration) out.push({ start: at, end: duration });
  return out;
}
function plan(pid, mediaName, { gap = 0.65 } = {}) {
  const record = mi.loadRecord(pid, mediaName), words = speechEditingService.words(pid, mediaName);
  const duration = record?.info?.duration;
  if (!words.length || !(duration > 0)) fail('TRANSCRIPT_REQUIRED', 'Analyze and transcribe the actual source first');
  if (!Number.isFinite(gap) || gap < 0.4 || gap > 5) fail('INVALID_GAP', 'Silence gap must be 0.4–5 seconds');
  const key = sha(JSON.stringify({ mediaName, words, duration, gap, vendor: sha(fs.readFileSync(vendor)) }));
  const dir = path.join(projectDir(pid).analysis, 'professional-speech', key); fs.mkdirSync(dir, { recursive: true });
  const input = path.join(dir, 'source.json');
  atomicWriteJsonSync(input, { audio_duration_secs: duration, words });
  // Only this pinned, reviewed script can execute. No shell, user executable,
  // arbitrary flags, video input, FFmpeg branch, network or inherited credentials.
  execFileSync(process.execPath, [vendor, input, '--out-dir', dir, '--gap', String(gap), '--head-pad', '0.22', '--tail-pad', '0.34'], {
    timeout: 10000, windowsHide: true, maxBuffer: 256 * 1024,
    env: Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter(k => process.env[k]).map(k => [k, process.env[k]]))
  });
  const edl = JSON.parse(fs.readFileSync(path.join(dir, 'source.silence-edl.json'), 'utf8'));
  const silences = record.audio?.silences || [];
  const safe = [], preserved = [];
  for (const r of edl.delete_ranges) {
    const duration = r.end - r.start;
    const acoustic = merge(silences.map(s => ({ start: Math.max(r.start, s.start), end: Math.min(r.end, s.end) })).filter(s => s.end > s.start)).reduce((n, s) => n + s.end - s.start, 0);
    const headTail = r.start === 0 || Math.abs(r.end - edl.source_duration) < 0.001;
    if (!words.some(w => w.start < r.end && w.end > r.start) && (headTail || acoustic / duration >= 0.8)) safe.push(r);
    else preserved.push({ ...r, reason: 'Transcript gap lacks acoustic silence or overlaps a word; retained for review' });
  }
  const result = { id: key, mediaName, duration, words, deletes: safe, preserved, candidates: speechEditingService.candidates(pid, mediaName).candidates,
    provenance: { strategy: 'DIRECT', source: 'Herk Edit Kit cut-silences', version: '2.0.0 snapshot', sha256: sha(fs.readFileSync(vendor)), license: 'MIT', adaptation: 'Acoustic guard and canonical frame mapping; upstream render branch unused' }, upstreamEdl: path.join(dir, 'source.silence-edl.json') };
  atomicWriteJsonSync(path.join(dir, 'plan.json'), result);
  return result;
}
function conform(plan, { acceptedCutIds = [], rejectedSilenceIndexes = [], reviewedCuts = [] } = {}, rate) {
  const deletes = plan.deletes.filter((_, i) => !rejectedSilenceIndexes.includes(i)).map(r => ({ start: r.start, end: r.end }));
  for (const id of acceptedCutIds) {
    const c = plan.candidates.find(c => c.id === id);
    if (!c) fail('CUT_NOT_FOUND', `Unknown cut ${id}`);
    const r = c.cut;
    if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.start < 0 || r.end > plan.duration || r.end <= r.start) fail('UNSAFE_CUT', `Invalid cut ${id}`);
    if (plan.words.some(w => w.start < r.start - 0.001 && w.end > r.start + 0.001 || w.start < r.end - 0.001 && w.end > r.end + 0.001)) fail('WORD_TRUNCATION', `Cut ${id} would truncate a word; choose a complete phrase`);
    deletes.push(r);
  }
  if (!Array.isArray(reviewedCuts) || reviewedCuts.length > 100) fail('INVALID_REVIEWED_CUTS', 'Use at most 100 source-time reviewed cuts');
  for (const r of reviewedCuts) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.start < 0 || r.end > plan.duration || r.end <= r.start || !String(r.reason || '').trim()) fail('INVALID_REVIEWED_CUT', 'Reviewed source-time cuts require bounds and an editorial reason');
    if (plan.words.some(w => w.start < r.start - .001 && w.end > r.start + .001 || w.start < r.end - .001 && w.end > r.end + .001)) fail('WORD_TRUNCATION', 'A reviewed cut would truncate a source word');
    deletes.push({ start: r.start, end: r.end });
  }
  // Shrink silence deletes to frames: retained media expands outwards around
  // speech. All cut decisions stay in SOURCE time; editedWords maps from clips.
  const fps = timebase.value(rate);
  const frameDeletes = merge(deletes.map(r => ({ start: Math.ceil(r.start * fps - 1e-7) / fps, end: Math.floor(r.end * fps + 1e-7) / fps })).filter(r => r.end > r.start));
  const duration = Math.floor(plan.duration * fps + 1e-5) / fps;
  const keeps = complement(frameDeletes.map(r => ({ start: Math.min(duration, r.start), end: Math.min(duration, r.end) })), duration).filter(r => r.end - r.start >= 1 / fps - 1e-6);
  let at = 0;
  const mapped = keeps.map(r => { const k = { sourceStart: r.start, sourceEnd: r.end, start: at, duration: r.end - r.start }; at += k.duration; return k; });
  const retainedWords = plan.words.filter(w => !frameDeletes.some(r => r.start <= w.start + 1e-3 && r.end >= w.end - 1e-3));
  const partial = retainedWords.filter(w => !mapped.some(k => w.start >= k.sourceStart - 0.002 && w.end <= k.sourceEnd + 0.002));
  if (partial.length) fail('WORD_TRUNCATION', `Frame mapping truncates ${partial[0].text}; preserve more source handles`);
  return { keeps: mapped, deletes: frameDeletes, duration: at, retainedWords: retainedWords.length, fpsRate: timebase.rate(rate), sourceDuration: plan.duration, provenance: plan.provenance };
}
module.exports = { professionalSpeech: { plan, conform } };
