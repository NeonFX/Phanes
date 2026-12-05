'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { storage, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { mediaIntelligenceService } = require('../vision/media-intelligence-service');
const { sceneSemantics } = require('../vision/scene-semantics');
const { artDirection } = require('./art-direction');
const { editorialPreferences } = require('./editorial-preferences');
const { editorialLearning } = require('./editorial-learning');
const { creativePlanService } = require('./creative-plan-service');
const { reviewEvidence } = require('../review/review-evidence');
const { motionTrack } = require('../vision/motion-track');
const { lutService } = require('../color/lut-service');
const { computeScopes } = require('../../engine/color-pipeline');
const { renderStill } = require('../export/frame-exporter');
const compositor = require('../../engine/compositor');

const EDIT_TYPES = new Set(['setColor', 'setEffects', 'setCamera', 'addAdjustmentLayer', 'setAdjustment']);
const fail = (code, message, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };

function rangeOf(tl, input) {
  const start = Number(input.start ?? 0), end = Number(input.end ?? tl.duration);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.002 || end > tl.duration + 0.001) {
    fail('VISUAL_RANGE', 'Forneça start e end dentro da duração da timeline.');
  }
  return { start, end };
}

async function context(pid, input) {
  const tl = timelineEngine.getTimeline(pid);
  const range = rangeOf(tl, input);
  const clips = tl.clips.filter(c => c.start < range.end && c.start + c.duration > range.start).slice(0, 40);
  const names = [...new Set(clips.map(c => c.mediaName).filter(Boolean))];
  const scenes = sceneSemantics.scenes(pid, { mediaNames: names }).flatMap(({ seg }) => {
    const intersects = clips.some(c => c.mediaName === seg.mediaName
      && seg.end >= compositor.sourceTime(c, Math.max(0, range.start - c.start))
      && seg.start <= compositor.sourceTime(c, Math.min(c.duration, range.end - c.start)));
    return intersects ? [{ id: seg.id, mediaName: seg.mediaName, start: seg.start, end: seg.end, analysis: sceneSemantics.entryFor(pid, seg.id) }] : [];
  }).slice(0, 14);
  return {
    revision: tl.revision, range, clips,
    context: {
      scenes, art: artDirection.get(pid), projectPreferences: editorialPreferences.get(pid),
      applicableFeedback: editorialLearning.applicable(pid, { profileId: input.profileId, materialType: input.materialType }),
      plans: creativePlanService.list(pid).slice(0, 8),
      words: reviewEvidence.editedWords(tl).filter(w => w.start < range.end && w.end > range.start).slice(0, 100),
      markers: tl.markers.filter(m => m.time >= range.start && m.time <= range.end),
      trackPaths: motionTrack.list(pid).filter(t => names.includes(t.mediaName)),
      protectedRanges: tl.protectedRanges || []
    },
    review: 'Declare a intenção e o detalhe que deve permanecer legível. Compare o original e a proposta por quadros e tempo. Considere manter o original. Use creative_direction para criar e comparar takes completos e creative_review para um trecho em movimento.'
  };
}

function filesDigest(pid, before, candidate, times) {
  const files = new Map();
  for (const tl of [before, candidate]) {
    for (const t of times) for (const { clip } of compositor.collectDecodeLayers(tl, t)) {
      if (clip.mediaName) {
        const file = mediaService.resolveMediaFile(pid, clip.mediaName);
        if (!file) fail('VISUAL_MEDIA_MISSING', `Mídia ausente: ${clip.mediaName}`, 409);
        const stat = fs.statSync(file);
        files.set(clip.mediaName, [stat.size, stat.mtimeMs]);
      }
      const lut = clip.color?.lut;
      if (lut?.id && !lut.id.startsWith('builtin:')) files.set(lut.id, lutService.get(pid, lut.id)?.meta?.sha256 || null);
    }
  }
  const state = tl => [tl.settings, tl.tracks, tl.clips];
  return createHash('sha256').update(JSON.stringify([state(before), state(candidate), [...files]])).digest('hex');
}

function inspectOperations(input, id) {
  const operations = input.operations;
  if (!Array.isArray(operations) || !operations.length || operations.length > 16 || Buffer.byteLength(JSON.stringify(operations)) > 96 * 1024 || operations.some(op => !EDIT_TYPES.has(op?.type))) {
    fail('VISUAL_OPERATIONS', `Forneça 1–16 operações visuais: ${[...EDIT_TYPES].join(', ')}.`);
  }
  return operations.map((op, index) => {
    if (op.type !== 'addAdjustmentLayer') return op;
    if (!op.trackId) fail('VISUAL_TRACK_REQUIRED', 'Escolha uma faixa existente para testar a camada de ajuste.');
    return { ...op, clipId: op.clipId || `adj-${id.slice(3)}-${index}` };
  });
}

function receiptPath(pid, id, file) {
  if (!/^vd-[a-f0-9]{32}$/.test(id || '')) fail('VISUAL_RECEIPT', 'Identificador de proposta inválido.');
  return path.join(storage.projectPaths(pid).analysis, 'direction', 'auditions', id, file);
}

function getReceipt(pid, id) {
  const file = receiptPath(pid, id, 'receipt.json');
  if (!fs.existsSync(file)) fail('VISUAL_RECEIPT_MISSING', 'Proposta visual não encontrada', 404);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function list(pid) {
  const folder = path.join(storage.projectPaths(pid).analysis, 'direction', 'auditions');
  if (!fs.existsSync(folder)) return { auditions: [] };
  const ids = fs.readdirSync(folder, { withFileTypes: true }).filter(item => item.isDirectory() && /^vd-[a-f0-9]{32}$/.test(item.name))
    .map(item => ({ id: item.name, file: receiptPath(pid, item.name, 'receipt.json') })).filter(item => fs.existsSync(item.file))
    .map(item => ({ id: item.id, time: fs.statSync(item.file).mtimeMs })).sort((a, b) => b.time - a.time).slice(0, 24);
  return { auditions: ids.map(({ id }) => {
    const { intent, status, at, expectedRevision } = getReceipt(pid, id);
    return { id, intent, status, at, expectedRevision };
  }) };
}

function get(pid, id) {
  const { intent, status, note, samples, expectedRevision } = getReceipt(pid, id);
  const sheet = fs.readFileSync(receiptPath(pid, id, 'comparison.jpg'));
  return { id, intent, status, note, samples, expectedRevision, _images: [{ data: sheet.toString('base64'), mimeType: 'image/jpeg' }] };
}

async function audition(pid, input) {
  const intent = String(input.intent || '').trim().slice(0, 700);
  if (!intent) fail('VISUAL_INTENT_REQUIRED', 'Descreva o que a imagem precisa comunicar ou preservar.');
  const before = timelineEngine.getTimeline(pid);
  const { start, end } = rangeOf(before, input);
  const count = Math.min(3, Math.max(1, Math.round(Number(input.count) || 3)));
  const fps = before.settings.fps;
  const times = [...new Set(Array.from({ length: count }, (_, i) => Math.min(end - 0.001, Math.max(start, Math.round((start + (end - start) * (i + 0.5) / count) * fps) / fps))))];
  const id = `vd-${randomUUID().replace(/-/g, '')}`;
  const operations = inspectOperations(input, id);
  const expectedRevision = input.expectedRevision || before.revision;
  const candidate = timelineEngine.applyOperations(pid, operations, { expectedRevision, previewOnly: true }).timeline;
  const digest = filesDigest(pid, before, candidate, times);
  const frames = [], samples = [];
  for (const t of times) {
    const stats = [];
    for (const [tag, tl] of [['Original', before], ['Proposta', candidate]]) {
      const still = await renderStill(pid, tl, t, { width: 480, format: 'png' });
      const pixels = still.canvas.getContext('2d').getImageData(0, 0, still.width, still.height);
      stats.push(computeScopes(pixels, { maxWidth: 200, maxHeight: 112 }).stats);
      frames.push({ buffer: still.buffer, label: `${tag} · ${t.toFixed(2)} s` });
    }
    samples.push({ time: t, original: stats[0], candidate: stats[1] });
  }
  const sheet = await mediaIntelligenceService.sheetFromFiles(frames, before.settings.height / before.settings.width, { columns: 2 });
  if (timelineEngine.getTimeline(pid).revision !== expectedRevision || filesDigest(pid, before, candidate, times) !== digest) {
    fail('VISUAL_STALE', 'A timeline ou a mídia mudou durante a revisão. Gere uma nova comparação.', 409);
  }
  const file = receiptPath(pid, id, 'comparison.jpg');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, sheet.buffer);
  const receipt = { id, expectedRevision, intent, operations, digest, samples, times, status: 'ready', at: new Date().toISOString() };
  atomicWriteJsonSync(receiptPath(pid, id, 'receipt.json'), receipt);
  require('../project/change-feed').publish(pid, 'creative', { kind: 'visual-audition', auditionId: id });
  return { id, expectedRevision, intent, samples, summaries: operations.map(op => `${op.type} ${op.clipId || ''}`.trim()),
    comparison: file, _images: [{ data: sheet.buffer.toString('base64'), mimeType: sheet.mime }] };
}

function finish(pid, input, options) {
  const name = receiptPath(pid, input.auditionId, 'receipt.json');
  const receipt = getReceipt(pid, input.auditionId);
  if (receipt.status !== 'ready') fail('VISUAL_ALREADY_REVIEWED', 'Esta proposta já foi revisada.', 409);
  const note = String(input.observation || '').trim().slice(0, 1400);
  if (!note || !['accept', 'reject'].includes(input.decision)) fail('VISUAL_REVIEW_REQUIRED', 'Informe decisão e observação sobre enquadramento, legibilidade, cor ou movimento.');
  if (input.decision === 'reject') {
    atomicWriteJsonSync(name, { ...receipt, status: 'rejected', note, reviewer: options.client });
    require('../project/change-feed').publish(pid, 'creative', { kind: 'visual-audition', auditionId: receipt.id });
    return { ok: true, id: receipt.id, status: 'rejected', observation: note };
  }
  const before = timelineEngine.getTimeline(pid);
  const expectedRevision = receipt.expectedRevision;
  const candidate = timelineEngine.applyOperations(pid, receipt.operations, { expectedRevision, previewOnly: true }).timeline;
  if (filesDigest(pid, before, candidate, receipt.times) !== receipt.digest) fail('VISUAL_STALE', 'A mídia ou a proposta mudou desde a revisão. Gere uma nova comparação.', 409);
  const result = timelineEngine.applyOperations(pid, receipt.operations, { ...options, expectedRevision, summary: `Direção visual: ${receipt.intent}` });
  atomicWriteJsonSync(name, { ...receipt, status: 'accepted', note, reviewer: options.client, revision: result.revision });
  require('../project/change-feed').publish(pid, 'creative', { kind: 'visual-audition', auditionId: receipt.id });
  return { ...result, id: receipt.id, status: 'accepted', observation: note };
}

module.exports = { context, audition, list, get, finish };
