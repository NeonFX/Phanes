'use strict';
const path = require('node:path');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { timelineEngine } = require('../timeline/timeline-engine');
const { renderService } = require('../export/render-service');
const { productionService } = require('../production/production-service');
const { projectDir, readJson, fail } = require('./creative-engine');
const fileOf = pid => path.join(projectDir(pid).analysis, 'creative-reviews.json');
class CreativeReview {
  list(pid) { return readJson(fileOf(pid), { version: 1, reviews: [] }); }
  range(pid, input) { const t = timelineEngine.getTimeline(pid); const start = Number(input.start), end = Number(input.end); if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > t.duration || end - start > 30) fail('INVALID_RANGE', 'Review interval must be within the timeline and at most 30 seconds'); return { timeline: t, start, end }; }
  async inspect(pid, input) {
    const { timeline, start, end } = this.range(pid, input);
    const limit = Math.max(1, Math.min(6, Number(input.imageLimit) || 3));
    const times = (input.times || [start, (start + end) / 2, Math.max(start, end - 1 / timeline.settings.fps)]).slice(0, limit), frames = [];
    for (const t of times) { if (!Number.isFinite(t) || t < start || t >= end) fail('INVALID_RANGE', 'Frame outside inspection interval'); const frame = await renderService.renderStill(pid, t, { width: Math.min(1280, Math.max(160, +input.width || 640)), format: 'jpeg' }); frames.push({ time: t, buffer: frame.buffer }); }
    return { revision: timeline.revision, start, end, clips: timeline.clips.filter(c => c.start < end && c.start + c.duration > start).map(c => ({ clipId: c.id, start: c.start, duration: c.duration, mediaName: c.mediaName, compositionId: c.compositionId, text: c.text, trackId: c.trackId })), frames };
  }
  begin(pid, input) {
    const { timeline, start, end } = this.range(pid, input);
    if (!input.issue || !input.reviewer) fail('ISSUE_REQUIRED', 'State observed issue and inspecting agent');
    if (input.expectedRevision && input.expectedRevision !== timeline.revision) fail('REVISION_CONFLICT', 'Timeline changed since inspection', 409);
    const data = this.list(pid), review = { id: uid('review'), state: 'open', revisionBefore: timeline.revision, start, end, issue: String(input.issue).slice(0, 3000), reviewer: String(input.reviewer).slice(0, 120), corrections: [], createdAt: new Date().toISOString() }; data.reviews.push(review);
    productionService.recordReview(pid, { kind: 'creative-interval', revision: timeline.revision, issues: [{ severity: 'warning', message: review.issue }] });
    atomicWriteJsonSync(fileOf(pid), data); return { ok: true, review };
  }
  get(pid, id) { const data = this.list(pid), review = data.reviews.find(r => r.id === id); if (!review) fail('REVIEW_NOT_FOUND', 'Unknown review'); return { data, review }; }
  correct(pid, input) {
    const { data, review } = this.get(pid, input.reviewId);
    if (review.state !== 'open') fail('REVIEW_CLOSED', 'Review is already closed');
    if (!input.expectedRevision || !Array.isArray(input.operations) || !input.operations.length || input.operations.length > 100) fail('CORRECTION_REQUIRED', 'Provide expectedRevision and 1–100 explicit operations');
    const result = timelineEngine.applyOperations(pid, input.operations, { expectedRevision: input.expectedRevision, summary: `Correção: ${review.issue.slice(0, 100)}`, client: input.reviewer || review.reviewer, tool: 'creative_review' });
    review.corrections.push({ operations: input.operations, previousRevision: result.previousRevision, revision: result.revision, at: new Date().toISOString() }); review.revisionAfter = result.revision; atomicWriteJsonSync(fileOf(pid), data);
    return { ok: true, result: { ok: result.ok, revision: result.revision, previousRevision: result.previousRevision, operationsApplied: result.operationsApplied, summaries: result.summaries }, review };
  }
  async render(pid, input) {
    const { data, review } = this.get(pid, input.reviewId);
    if (review.state !== 'open') fail('REVIEW_CLOSED', 'Review is already closed');
    const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'preview', range: { start: review.start, end: review.end }, resolution: '720p', engine: 'canvas' });
    review.previewJobId = job.id; review.previewRevision = job.revision; atomicWriteJsonSync(fileOf(pid), data);
    if (input.wait === true) return { job: await completionPromise, review };
    completionPromise.catch(() => {}); return { job, review };
  }
  close(pid, input) {
    const { data, review } = this.get(pid, input.reviewId), job = renderService.getJob(input.jobId || review.previewJobId);
    if (!job || job.id !== review.previewJobId || job.projectId !== pid || job.status !== 'completed' || job.revision !== timelineEngine.getTimeline(pid).revision) fail('CURRENT_PREVIEW_REQUIRED', 'Inspect completed interval preview for current timeline revision before closing');
    if (!input.observations || !input.reviewer) fail('OBSERVATIONS_REQUIRED', 'Record actual observations and inspecting agent');
    review.state = input.resolved === true ? 'resolved' : 'unresolved'; review.observations = String(input.observations).slice(0, 5000); review.closedBy = String(input.reviewer).slice(0, 120); review.closedAt = new Date().toISOString(); review.revisionAfter = job.revision; atomicWriteJsonSync(fileOf(pid), data); return { ok: true, review };
  }
}
module.exports = { creativeReview: new CreativeReview() };
