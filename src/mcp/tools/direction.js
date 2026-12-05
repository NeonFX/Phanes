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
  const actor = require('../../core/agent/agent-context').current() || require('../../core/agent/agent-context').describe(context);
  const by = context.clientName || actor.clientName;

  if (name === 'creative_direction') {
    const d = require('../../core/direction/creative-direction').creativeDirection;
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
        const obs = r.take.observationId ? require('../../core/review/perceptual-review').perceptualReview.get(pid, r.take.observationId) : null;
        return { ...r, ...(obs ? { observation: { id: obs.id, measurements: obs.measurements, flags: obs.flags, notJudged: obs.notJudged }, _images: await Promise.all(obs.strips.slice(0, 2).map(s => jpeg(s.file))) } : {}) };
      }
      case 'takes': return d.takes(pid, args);
      case 'take-get': { const t = d.getTake(pid, args.takeId); return { ...t, clips: t.clips.map(c => ({ id: c.id, trackId: c.trackId, start: c.start, duration: c.duration, mediaName: c.mediaName, compositionId: c.compositionId })) }; }
      case 'take-restore': authorizeToolCall('timeline_apply_operations', context.scopes); return d.restoreTake(pid, args, actor);
      case 'take-compare': { const r = await d.compareTakes(pid, args); return { ...r, _images: [await jpeg(r.file, 1400)] }; }
      case 'intents-suggest': return d.suggestIntents(pid, args, by);
      case 'language': return d.language(pid, args);
      case 'sync-report': return d.syncReport(pid, args);
      case 'loop-start': authorizeToolCall('render_preview', context.scopes); return d.loopStart(pid, args, actor);
      case 'loop-step': {
        authorizeToolCall('render_preview', context.scopes);
        const r = await d.loopStep(pid, args, actor);
        const obs = r.iteration.observationId ? require('../../core/review/perceptual-review').perceptualReview.get(pid, r.iteration.observationId) : null;
        return { ...r, ...(obs ? { observation: { id: obs.id, measurements: obs.measurements, flags: obs.flags, notJudged: obs.notJudged }, _images: await Promise.all(obs.strips.slice(0, 2).map(s => jpeg(s.file))) } : {}) };
      }
      case 'loop-close': return d.closeLoop(pid, args, actor);
      case 'loops': return d.loops(pid, args);
      case 'loop-get': return d.getLoop(pid, args.loopId);
      case 'assess': return d.assess(pid, args, actor);
      case 'assessments': return d.assessments(pid, { beatId: args.beatId });
      case 'protections': return { protectedRanges: require('../../core/timeline/range-protection').active(require('../../core/timeline/timeline-engine').timelineEngine.getTimeline(pid)) };
    }
  }
  if (name === 'media_semantics') {
    const sem = require('../../core/vision/scene-semantics').sceneSemantics;
    const img = sh => sh ? { sheet: { width: sh.width, height: sh.height, columns: sh.columns, rows: sh.rows }, _images: [{ data: sh.buffer.toString('base64'), mimeType: sh.mime }] } : {};
    const withSheet = r => { const { sheet, ...rest } = r; return { ...rest, ...img(sheet) }; };
    switch (action) {
      case 'status': return sem.status(pid, { mediaNames: args.mediaNames });
      case 'pending': return withSheet(await sem.pending(pid, { mediaNames: args.mediaNames, limit: args.limit, temporal: args.temporal, sceneIds: args.sceneIds, offset: args.offset }));
      case 'record': return sem.record(pid, args.annotations, { client: by, provider: 'agent', model: actor.model || actor.clientName || by, temporal: args.temporal });
      case 'get': return withSheet(await sem.get(pid, { mediaName: args.mediaName, start: args.start ?? 0, end: args.end ?? Infinity, sceneIds: args.sceneIds, sheet: args.sheet }));
      case 'search': {
        const r = sem.search(pid, { query: args.query, mediaNames: args.mediaNames, limit: args.limit || 8, content: args.content, excludeIssues: args.excludeIssues, minDuration: args.minDuration, includeUnannotated: args.includeUnannotated, excludeSceneIds: args.excludeSceneIds });
        if (!args.sheet || !r.hits.length) return r;
        const g = await sem.get(pid, { sceneIds: r.hits.slice(0, 8).map(h => h.sceneId), sheet: true });
        return { ...r, ...img(g.sheet) };
      }
      case 'match': return sem.matchNarration(pid, { phrases: args.phrases, start: args.start ?? 0, end: args.end ?? Infinity, perPhrase: args.perPhrase || 3, minScore: args.minScore ?? 0.2, mediaNames: args.mediaNames, excludeMedia: args.excludeMedia, catalog: args.catalog !== false });
      case 'track': return require('../../core/vision/motion-track').motionTrack.track(pid, args, { client: by });
      case 'pin': return require('../../core/vision/motion-track').motionTrack.pin(pid, { clipId: args.clipId, hostClipId: args.hostClipId, rect: args.rect, time: args.time, followScale: args.followScale !== false, label: args.label }, { client: by });
      case 'unpin': return require('../../core/vision/motion-track').motionTrack.unpin(pid, args.clipId, { client: by });
    }
  }
  if (name === 'editorial_preferences') {
    const prefs = require('../../core/direction/editorial-preferences').editorialPreferences;
    if (action === 'get') return { preferences: prefs.get(pid), learned: prefs.learned(pid) }; // learned: lições do workspace (creative_preferences) que valem aqui
    if (action === 'set') return prefs.set(pid, args.preferences || {}, { source: context.transport === 'web' ? 'user' : 'agent', by, userInstruction: args.userInstruction, expectedRevision: args.expectedRevision });
  }
  if (name === 'creative_world') {
    const w = require('../../core/creative/creative-world').creativeWorld;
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
      case 'anchors': return w.anchors(pid, args.worldId);
    }
  }
  fail('INVALID_ACTION', 'Operação desconhecida');
}
module.exports = { executeDirectionTool, directionActionScope };
