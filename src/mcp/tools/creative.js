'use strict';
const fs = require('node:fs');
const { creativeEngine: engine, fail } = require('../../core/creative-engine');
const { creativeAssets: assets } = require('../../core/creative-assets');
const { editorialLearning: prefs } = require('../../core/editorial-learning');
const { referenceDirection: refs } = require('../../core/reference-direction');
const { creativeReview: reviews } = require('../../core/creative-review');
const { mediaIntelligenceService: mi } = require('../../core/media-intelligence-service');
const { CREATIVE_TOOL_DEFINITIONS } = require('../schemas/creative');
const toolNames = new Set(CREATIVE_TOOL_DEFINITIONS.map(t => t.name));
const image = (buffer, mimeType) => ({ data: buffer.toString('base64'), mimeType });
// Agent-facing previews: full-resolution PNG evidence stays on disk (paths in diagnostics);
// the tool returns a ≤720 px JPEG so several portrait frames fit in one MCP response.
async function preview(file, max = 720) {
  try {
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const img = await loadImage(fs.readFileSync(file)), k = Math.min(1, max / Math.max(img.width, img.height));
    const c = createCanvas(Math.round(img.width * k), Math.round(img.height * k)); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return image(await c.encode('jpeg', 85), 'image/jpeg');
  } catch { return image(fs.readFileSync(file), 'image/png'); }
}
function creativeActionScope(name, action) {
  if (!toolNames.has(name)) return null;
  if (['render', 'cancel'].includes(action) && ['creative_composition', 'creative_review'].includes(name)) return 'render';
  return { creative_composition: ['create', 'update', 'review', 'attach', 'refresh'], creative_assets: ['register', 'select', 'generation-request'], creative_preferences: ['propose', 'activate', 'reject', 'retire', 'undo'], creative_reference: ['analyze', 'save'], creative_review: ['begin', 'correct', 'close'], creative_interchange: ['export'] }[name]?.includes(action) ? 'edit' : 'read';
}
async function executeCreativeTool(name, args, context) {
  if (!toolNames.has(name)) return undefined;
  const { authorizeToolCall } = require('../security');
  const pid = args.projectId, action = args.action;
  const definition = CREATIVE_TOOL_DEFINITIONS.find(d => d.name === name);
  if (!definition.inputSchema.properties.action.enum.includes(action)) fail('INVALID_ACTION', `Unknown ${name} action`);
  const edit = () => authorizeToolCall('timeline_apply_operations', context.scopes);
  const render = () => authorizeToolCall('render_preview', context.scopes);
  if (name === 'creative_catalog') return action === 'capabilities' ? engine.capabilities() : action === 'workflows' ? engine.workflows(args.workflowId) : engine.search(args);
  if (name === 'creative_composition') {
    if (action === 'list') return { compositions: engine.list(pid) };
    if (action === 'get') return { composition: engine.get(pid, args.compositionId), html: engine.source(pid, args.compositionId) };
    if (['create', 'update'].includes(action)) {
      edit();
      if (action === 'update') { const spec = engine.get(pid, args.compositionId); return engine.create(pid, { ...spec, html: engine.source(pid, spec.id), ...args, client: context.clientName }); }
      return engine.create(pid, { ...args, client: context.clientName });
    }
    if (action === 'render') {
      render();
      const promise = engine.render(pid, args.compositionId, args);
      if (args.wait === false) {
        const job = [...engine.jobs.values()].reverse().find(j => j.projectId === pid && j.compositionId === args.compositionId && ['queued', 'running'].includes(j.status));
        if (job) { promise.catch(() => {}); return { job, note: 'Poll status by jobId, then retrieve render evidence with render again (cached).' }; }
      }
      const result = await promise;
      return { ...result, _images: await Promise.all(result.diagnostics.frames.slice(0, Math.max(1, Math.min(6, +args.imageLimit || 3))).map(f => preview(f.file))) };
    }
    if (action === 'status') return { job: engine.jobStatus(pid, args.jobId) };
    if (action === 'cancel') { render(); const job = engine.jobs.get(args.jobId); if (!job || job.projectId !== pid) fail('JOB_NOT_FOUND', 'Unknown composition job'); return engine.cancel(args.jobId); }
    edit();
    if (action === 'review') return engine.review(pid, args.compositionId, { ...args, reviewer: args.reviewer || context.clientName });
    if (action === 'attach') return engine.attach(pid, args.compositionId, { ...args, client: context.clientName });
    if (action === 'refresh') return engine.refresh(pid, args.compositionId, { ...args, client: context.clientName });
  }
  if (name === 'creative_assets') {
    if (action === 'providers') return assets.providers();
    if (action === 'search') return assets.search(pid, args);
    if (action === 'history') return assets.load(pid);
    if (action === 'ledger') return assets.ledger(pid);
    edit();
    if (action === 'register') return assets.register(pid, args);
    if (action === 'select') return assets.decision(pid, args);
    if (action === 'generation-request') return assets.generation(pid, args);
  }
  if (name === 'creative_preferences') { if (action === 'get') return prefs.get(pid); edit(); return prefs.apply(pid, args); }
  if (name === 'creative_interchange') { const otio = require('../../integrations/otio-adapter'); if (action === 'status') return otio.status(); edit(); return otio.exportTimeline(pid); }
  if (name === 'creative_reference') {
    if (action === 'list') return refs.list(pid);
    if (action === 'profiles') { const direction = require('../../core/motion-direction'); const list = direction.listProfiles(pid); return args.profileId ? { profile: list.find(p => p.id === args.profileId) || fail('PROFILE_NOT_FOUND', 'Unknown direction profile') } : { profiles: list.map(p => ({ id: p.id, name: p.name, source: p.source, rhythm: p.rhythm })), usage: 'Read one profile with profileId, plan with its decisionRules, then set creative_plan direction.referenceProfile so validation audits the compiled shots against it. For 3D, compositions can import { createStage, ... } from "creative/stage".' }; }
    if (action === 'measure') return refs.measure(pid, args);
    if (action === 'inspect') { const result = await refs.inspect(pid, args); return { ...result, _images: result.frames.map(f => image(fs.readFileSync(f.file), 'image/jpeg')) }; }
    edit();
    if (action === 'save') return refs.save(pid, { ...args, reviewer: args.reviewer || context.clientName });
    if (action === 'analyze') { const { job } = await mi.startAnalysis(pid, { mediaNames: [args.mediaName], transcribe: false }); if (args.waitSeconds) await mi.waitJob(job.id, Math.min(60, args.waitSeconds)); return { job: mi.getJob(pid, job.id) }; }
  }
  if (name === 'creative_review') {
    if (action === 'list') return reviews.list(pid);
    if (action === 'inspect') { const result = await reviews.inspect(pid, args); return { ...result, frames: result.frames.map(({ time }) => ({ time })), _images: result.frames.map(f => image(f.buffer, 'image/jpeg')) }; }
    if (action === 'render') { render(); return reviews.render(pid, args); }
    edit();
    if (action === 'begin') return reviews.begin(pid, { ...args, reviewer: args.reviewer || context.clientName });
    if (action === 'correct') return reviews.correct(pid, args);
    if (action === 'close') return reviews.close(pid, { ...args, reviewer: args.reviewer || context.clientName });
  }
  fail('INVALID_ACTION', 'Unknown creative operation');
}
module.exports = { executeCreativeTool, creativeActionScope };
