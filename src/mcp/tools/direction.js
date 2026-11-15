'use strict';
const fs = require('node:fs');
const { DIRECTION_TOOL_DEFINITIONS, DIRECTION_EDIT_ACTIONS } = require('../schemas/direction');
const names = new Set(DIRECTION_TOOL_DEFINITIONS.map(t => t.name));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function directionActionScope(name, action) {
  if (!names.has(name)) return null;
  return DIRECTION_EDIT_ACTIONS[name]?.includes(action) ? 'edit' : 'read';
}
async function jpeg(file, max = 1600) {
  try {
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const img = await loadImage(fs.readFileSync(file)), k = Math.min(1, max / Math.max(img.width, img.height));
    const c = createCanvas(Math.round(img.width * k), Math.round(img.height * k)); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return { data: (await c.encode('jpeg', 85)).toString('base64'), mimeType: 'image/jpeg' };
  } catch { return { data: fs.readFileSync(file).toString('base64'), mimeType: 'image/jpeg' }; }
}

async function executeDirectionTool(name, args, context = {}) {
  if (!names.has(name)) return undefined;
  const { authorizeToolCall } = require('../security');
  const def = DIRECTION_TOOL_DEFINITIONS.find(d => d.name === name), action = args.action, pid = args.projectId;
  if (!def.inputSchema.properties.action.enum.includes(action)) fail('INVALID_ACTION', `Ação desconhecida em ${name}`);
  if (directionActionScope(name, action) === 'edit') authorizeToolCall('timeline_apply_operations', context.scopes);
  const actor = require('../../core/agent-context').current() || require('../../core/agent-context').describe(context);
  const by = context.clientName || actor.clientName;

  if (name === 'creative_direction') {
    const d = require('../../core/creative-direction').creativeDirection;
    switch (action) {
      case 'context': return d.context(pid, args);
      case 'plan': return d.plan(pid);
      case 'plan-brief': return d.setBrief(pid, args, by);
      case 'beat': return d.upsertBeats(pid, args, by);
      case 'beat-remove': return d.removeBeat(pid, args, by);
      case 'objects': return d.upsertObjects(pid, args, by);
      case 'need-asset': return d.needAsset(pid, args, by);
      case 'observe': return d.observe(pid, args, by);
      case 'analyze': return d.analyze(pid);
      case 'request-create': return d.createRequest(pid, args, actor);
      case 'requests': return d.requests(pid);
      case 'request-update': return d.updateRequest(pid, args, actor);
      case 'take-save': {
        authorizeToolCall('render_preview', context.scopes);
        const r = await d.saveTake(pid, args, actor);
        const obs = r.take.observationId ? require('../../core/perceptual-review').perceptualReview.get(pid, r.take.observationId) : null;
        return { ...r, ...(obs ? { observation: { id: obs.id, measurements: obs.measurements, flags: obs.flags, notJudged: obs.notJudged }, _images: await Promise.all(obs.strips.slice(0, 2).map(s => jpeg(s.file))) } : {}) };
      }
      case 'takes': return d.takes(pid, args);
      case 'take-get': { const t = d.getTake(pid, args.takeId); return { ...t, clips: t.clips.map(c => ({ id: c.id, trackId: c.trackId, start: c.start, duration: c.duration, mediaName: c.mediaName, compositionId: c.compositionId })) }; }
      case 'take-restore': authorizeToolCall('timeline_apply_operations', context.scopes); return d.restoreTake(pid, args, actor);
      case 'take-compare': { const r = await d.compareTakes(pid, args); return { ...r, _images: [await jpeg(r.file, 1400)] }; }
      case 'protections': return { protectedRanges: require('../../core/range-protection').active(require('../../core/timeline-engine').timelineEngine.getTimeline(pid)) };
    }
  }
  if (name === 'creative_world') {
    const w = require('../../core/creative-world').creativeWorld;
    switch (action) {
      case 'save': return w.save(pid, args, by);
      case 'get': return { world: w.get(pid, args.worldId), html: w.source(pid, args.worldId) };
      case 'list': return { worlds: w.list(pid).map(x => ({ id: x.id, name: x.name, intent: x.intent, worldHash: x.worldHash, shots: x.shots.length, objects: (x.objects || []).map(o => o.id) })) };
      case 'shot': return w.shot(pid, args, by);
      case 'shot-remove': return w.removeShot(pid, args);
      case 'sync-shots': return w.syncShots(pid, args, by);
      case 'status': return w.status(pid, args.worldId);
      case 'history': return w.history(pid, args.worldId);
      case 'revert': return w.revert(pid, args, by);
    }
  }
  fail('INVALID_ACTION', 'Operação desconhecida');
}
module.exports = { executeDirectionTool, directionActionScope };
