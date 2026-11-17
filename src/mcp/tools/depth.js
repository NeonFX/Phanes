'use strict';
const { DEPTH_TOOL_DEFINITIONS, DEPTH_EDIT_ACTIONS } = require('../schemas/depth');

const names = new Set(DEPTH_TOOL_DEFINITIONS.map(t => t.name));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const image = (buffer, mimeType = 'image/jpeg') => ({ data: buffer.toString('base64'), mimeType });

function depthActionScope(name, action) {
  if (!names.has(name)) return null;
  return DEPTH_EDIT_ACTIONS[name]?.includes(action) ? 'edit' : 'read';
}

async function executeDepthTool(name, args, context = {}) {
  if (!names.has(name)) return undefined;
  const { authorizeToolCall } = require('../security');
  const def = DEPTH_TOOL_DEFINITIONS.find(d => d.name === name);
  const action = args.action, pid = args.projectId;
  if (!def.inputSchema.properties.action.enum.includes(action)) fail('INVALID_ACTION', `Ação desconhecida em ${name}`);
  const GLOBAL = ['list', 'modes', 'looks', 'libraries', 'register-library', 'remove-library', 'status', 'install-models', 'art', 'sources', 'source-detect', 'source-import', 'index-status', 'blueprint', 'targets', 'script-check'];
  if (!pid && !GLOBAL.includes(action)) fail('PROJECT_REQUIRED', `${name} action=${action} exige projectId`);
  if (depthActionScope(name, action) === 'edit') authorizeToolCall('timeline_apply_operations', context.scopes);
  const ctx = { clientName: context.clientName, transport: context.transport, expectedRevision: args.expectedRevision };

  if (name === 'presenter_depth') {
    const { presenterDepthService: depth } = require('../../core/presenter-depth-service');
    if (action === 'status') return depth.status(pid);
    if (action === 'segments') return { segments: depth.status(pid).segments };
    if (action === 'install-models') {
      const { installVisionModels } = require('../../core/vision-models');
      return installVisionModels(args.models, { confirm: args.confirm === true });
    }
    if (action === 'detect') return depth.detect(pid, { clipIds: args.clipIds });
    if (action === 'prepare') {
      const tl = require('../../core/timeline-engine').timelineEngine.getTimeline(pid);
      const clip = tl.clips.find(c => c.id === args.clipId) || fail('CLIP_NOT_FOUND', 'clipId inexistente');
      return depth.prepare(pid, { clipId: clip.id, start: args.start ?? clip.start, end: args.end ?? clip.start + clip.duration, quality: args.quality, hands: args.hands, dryRun: args.dryRun });
    }
    if (action === 'review-mask') {
      const r = await depth.reviewSheet(pid, args.segmentId, { times: args.times, count: args.count });
      return { segment: r.segment, times: r.times, _images: r.image?.buffer ? [image(r.image.buffer, r.image.mime)] : [] };
    }
  }

  if (name === 'presenter_fx') {
    const { presenterFx } = require('../../core/presenter-fx');
    if (action === 'list') return { effects: presenterFx.list() };
    if (action === 'groups') return { groups: presenterFx.groups(pid).map(g => ({ group: g.group, effect: g.effect, window: g.window, disabled: g.disabled || undefined, clips: g.clips.length, baseClipId: g.baseClipId, segmentId: g.segmentId, events: (g.events || []).length, params: g.params })) };
    if (action === 'apply') return presenterFx.apply(pid, args, ctx);
    if (!args.group) fail('GROUP_REQUIRED', 'Informe group (presenter_fx action=groups).');
    if (action === 'update') { const { effect, group, action: _a, projectId: _p, ...patch } = args; return presenterFx.update(pid, group, patch, ctx); }
    if (action === 'toggle') return presenterFx.toggle(pid, args.group, args.enabled !== false, ctx);
    if (action === 'remove') return presenterFx.remove(pid, args.group, ctx);
  }

  if (name === 'sound_design') {
    const { soundDesignService: sd } = require('../../core/sound-design-service');
    if (action === 'events') return { mode: sd.mode(pid, args.mode), events: sd.events(pid, args.mode) };
    if (action === 'audit') return sd.audit(pid, { mode: args.mode });
    if (action === 'libraries') return sd.libraries();
    if (action === 'register-library') return sd.registerLibrary({ dir: args.dir, name: args.name, license: args.license, redistribution: args.redistribution, confirmRights: args.confirmRights });
    if (action === 'remove-library') return sd.removeLibrary(args.libraryId);
    if (action === 'sync-report') return { sfx: sd.syncReport(pid) };
    if (action === 'sources' || action === 'index-status') return { sources: require('../../core/sound-sources').status() };
    if (action === 'source-detect') return require('../../core/sound-sources').detect(args.sourceId || 'sonniss-gdc-2026', { dir: args.dir });
    if (action === 'source-import') return require('../../core/sound-sources').importSource(args.sourceId || 'sonniss-gdc-2026', { dir: args.dir, confirmLicense: args.confirmLicense, allowPartial: args.allowPartial });
    const opts = { mode: args.mode, style: args.style, maxPerMinute: args.maxPerMinute, minSpacing: args.minSpacing, sources: args.sources, events: args.events, music: args.music, musicUnderDb: args.musicUnderDb, risers: args.risers, dropouts: args.dropouts, expectedRevision: args.expectedRevision, dryRun: action === 'plan' };
    return sd.design(pid, opts, ctx);
  }

  if (name === 'retention') {
    const { retention, RETENTION_FORMATS, RETENTION_REFERENCE } = require('../../core/retention');
    if (action === 'targets') { const { VISUAL_CRAFT_TARGETS, VISUAL_CRAFT_REFERENCE } = require('../../core/visual-craft'); return { formats: RETENTION_FORMATS, reference: RETENTION_REFERENCE, visual: { targets: VISUAL_CRAFT_TARGETS, reference: VISUAL_CRAFT_REFERENCE }, note: 'Alvo = piso aceitável; reference = o que foi medido nas peças de referência. Passe targets para substituir campos.' }; }
    if (action === 'blueprint') return retention.blueprint({ format: args.format || 'ad', duration: args.duration, chapters: args.chapters, wpm: args.wpm });
    if (action === 'script-check') {
      if (!args.fromTimeline && !args.text) fail('SCRIPT_REQUIRED', 'Informe text (roteiro) ou fromTimeline=true (fala já na timeline).');
      if (!args.fromTimeline) return retention.scriptCheck({ text: args.text, format: args.format || 'ad', duration: args.duration, wpm: args.wpm });
      if (!pid) fail('PROJECT_REQUIRED', 'fromTimeline exige projectId');
      const tl = require('../../core/timeline-engine').timelineEngine.getTimeline(pid); tl.projectId = pid;
      const words = require('../../core/review-evidence').reviewEvidence.editedWords(tl);
      if (words.length < 3) fail('NO_TRANSCRIPT', 'Não há fala transcrita na timeline (voice_narration align ou media_transcribe).');
      return retention.scriptCheck({ words, format: args.format || retention.inferFormat(tl, null, words), duration: args.duration, wpm: args.wpm });
    }
    if (!pid) fail('PROJECT_REQUIRED', `retention action=${action} exige projectId`);
    if (action === 'audit') return retention.audit(pid, { format: args.format, targets: args.targets });
    if (action === 'reframe') return retention.reframe(pid, { format: args.format, minHold: args.minHold, maxStatic: args.maxStatic, levels: args.levels, point: args.point, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision, client: ctx.clientName || 'retention' });
    if (action === 'visual') return require('../../core/visual-craft').visualCraft.audit(pid, { compositionId: args.compositionId, mediaName: args.mediaName, start: args.start, end: args.end, format: args.format === 'ad' || args.format === 'short' ? 'ad' : args.format ? 'insert' : undefined, targets: args.targets });
  }
  if (name === 'editorial_director') {
    const { editorialDirector: ed } = require('../../core/editorial-director');
    const { editorialReview: er } = require('../../core/editorial-review');
    const { artDirection } = require('../../core/art-direction');
    const fs = require('node:fs');
    const imgs = list => (list || []).filter(f => f && fs.existsSync(f)).slice(0, 12).map(f => image(fs.readFileSync(f)));
    const compact = p => ({ mode: p.mode, analysis: p.analysis, art: p.art, coverage: p.coverage, coverageBudget: p.coverageBudget, dropped: p.dropped, lastReview: p.lastReview, scenes: p.scenes.map(s => ({ id: s.id, block: s.blockType, decision: s.decision, kind: s.kind, start: s.start, end: s.end, status: s.status, by: s.by, why: s.why, alternatives: s.alternatives, content: s.content, report: s.report && { minTextPx: s.report.minTextPx, maxVisible: s.report.maxVisible, occupancy: s.report.occupancy, states: s.report.states }, visualReview: s.visualReview, error: s.error })) });
    if (action === 'analyze') { const a = ed.analyze(pid, { brief: args.brief }); return { subject: a.subject, objective: a.objective, terms: a.terms, structure: a.structure, blocks: a.blocks.map(b => ({ id: b.id, type: b.type, start: b.start, end: b.end, importance: b.importance, text: b.text.slice(0, 300) })), sentences: a.sentences.map(s => ({ i: s.i, start: s.start, role: s.role, why: s.why, text: s.text })) }; }
    if (action === 'plan') return compact(ed.plan(pid, { mode: args.mode, brief: args.brief, assets: args.assets, art: { system: args.system, overrides: args.overrides } }));
    if (action === 'get') return compact(ed.get(pid));
    if (action === 'edit') return compact(ed.edit(pid, { sceneId: args.sceneId, patch: args.patch || {}, reason: args.reason, by: context.clientName ? `agent:${context.clientName}` : 'agent' }));
    if (action === 'art') return pid ? { current: artDirection.get(pid), systems: artDirection.systems() } : { systems: artDirection.systems() };
    if (action === 'set-art') return artDirection.set(pid, { system: args.system, overrides: args.overrides, reason: args.reason });
    if (action === 'build') { authorizeToolCall('render_preview', context.scopes); const r = await ed.build(pid, { sceneIds: args.sceneIds, width: args.width }); return { scenes: r.scenes, _images: imgs(r.scenes.flatMap(s => s.frames || [])) }; }
    if (action === 'approve') return compact(ed.approve(pid, { sceneId: args.sceneId, approved: args.approved !== false, notes: args.notes, reviewer: args.reviewer || context.clientName || 'agent' }));
    if (action === 'apply') return ed.apply(pid, { sceneIds: args.sceneIds, sound: args.sound !== false, client: context.clientName || 'mcp-client' });
    if (action === 'review') { const r = await er.review(pid, { sheet: args.sheet !== false }); return { ...r, _images: imgs([r.sheet]) }; }
    if (action === 'autofix') { authorizeToolCall('render_preview', context.scopes); return er.autofix(pid, args.issues || (await er.review(pid, { sheet: false, technical: false })).issues); }
    if (action === 'rough-cut') return ed.roughCut(pid, args.mediaName, { pauseMin: args.pauseMin, retakes: args.retakes !== false, client: context.clientName || 'mcp-client' });
  }

  if (name === 'direction_storyboard') {
    const { directionStoryboard: ds } = require('../../core/direction-storyboard');
    const styles = require('../../core/style-profiles');
    if (action === 'modes') return { modes: ds.modes() };
    if (action === 'looks') return { looks: Object.entries(styles.LOOKS).map(([id, l]) => ({ id, name: l.name, display: l.display, accent: l.accent, motion: l.motion, transitions: l.transitions, sound: l.sound.categories })), current: pid ? styles.resolveLook(null, pid)?.id || null : null };
    if (action === 'set-look') return { look: styles.saveLook(pid, args.look, args.overrides || {}) };
    if (action === 'generate') return ds.generate(pid, { mode: args.mode, look: args.look, assets: args.assets, depth: args.depth });
    if (action === 'get') return ds.get(pid, { full: args.full });
    if (action === 'edit') return ds.edit(pid, args.changes || []);
    if (action === 'apply') return ds.apply(pid, { sceneIds: args.sceneIds, dryRun: args.dryRun, quality: args.quality, sound: args.sound }, ctx);
    if (action === 'review') {
      const r = await ds.review(pid, { mode: args.mode, export: args.export, sheet: args.sheet, maxIssues: args.maxIssues });
      if (r.sheet?.buffer) { const img = image(r.sheet.buffer, r.sheet.mime); r.sheet = { times: r.sheet.times, file: r.sheet.file }; r._images = [img]; }
      return r;
    }
  }
  fail('INVALID_ACTION', 'Operação desconhecida');
}

module.exports = { executeDepthTool, depthActionScope, DEPTH_TOOL_DEFINITIONS };
