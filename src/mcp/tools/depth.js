'use strict';
const { DEPTH_TOOL_DEFINITIONS, DEPTH_EDIT_ACTIONS } = require('../schemas/depth');

const names = new Set(DEPTH_TOOL_DEFINITIONS.map(t => t.name));
const fail = (code, message, agentHint) => { throw Object.assign(new Error(message), { code }, agentHint ? { agentHint } : {}); };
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
  const GLOBAL = ['list', 'modes', 'looks', 'libraries', 'register-library', 'remove-library', 'status', 'install-models', 'art', 'sources', 'source-detect', 'source-import', 'index-status', 'blueprint', 'targets', 'script-check', 'genres', 'suggest', 'patterns'];
  if (!pid && !GLOBAL.includes(action)) fail('PROJECT_REQUIRED', 'Abra um projeto primeiro.', `${name} action=${action} exige projectId`);
  if (depthActionScope(name, action) === 'edit') authorizeToolCall('timeline_apply_operations', context.scopes);
  const ctx = { clientName: context.clientName, transport: context.transport, expectedRevision: args.expectedRevision };

  if (name === 'presenter_depth') {
    const { presenterDepthService: depth } = require('../../core/vision/presenter-depth-service');
    if (action === 'status') return depth.status(pid);
    if (action === 'segments') return { segments: depth.status(pid).segments };
    if (action === 'install-models') {
      const { installVisionModels } = require('../../core/vision/vision-models');
      return installVisionModels(args.models, { confirm: args.confirm === true });
    }
    if (action === 'detect') return depth.detect(pid, { clipIds: args.clipIds });
    if (action === 'prepare') {
      const tl = require('../../core/timeline/timeline-engine').timelineEngine.getTimeline(pid);
      const clip = tl.clips.find(c => c.id === args.clipId) || fail('CLIP_NOT_FOUND', 'clipId inexistente');
      return depth.prepare(pid, { clipId: clip.id, start: args.start ?? clip.start, end: args.end ?? clip.start + clip.duration, quality: args.quality, hands: args.hands, dryRun: args.dryRun });
    }
    if (action === 'review-mask') {
      const r = await depth.reviewSheet(pid, args.segmentId, { times: args.times, count: args.count });
      return { segment: r.segment, times: r.times, _images: r.image?.buffer ? [image(r.image.buffer, r.image.mime)] : [] };
    }
  }

  if (name === 'presenter_fx') {
    const { presenterFx } = require('../../core/creative/presenter-fx');
    if (action === 'list') return { effects: presenterFx.list() };
    if (action === 'groups') return { groups: presenterFx.groups(pid).map(g => ({ group: g.group, effect: g.effect, window: g.window, disabled: g.disabled || undefined, clips: g.clips.length, baseClipId: g.baseClipId, segmentId: g.segmentId, events: (g.events || []).length, params: g.params })) };
    if (action === 'apply') return presenterFx.apply(pid, args, ctx);
    if (!args.group) fail('GROUP_REQUIRED', 'Informe group (presenter_fx action=groups).');
    if (action === 'update') { const { effect, group, action: _a, projectId: _p, ...patch } = args; return presenterFx.update(pid, group, patch, ctx); }
    if (action === 'toggle') return presenterFx.toggle(pid, args.group, args.enabled !== false, ctx);
    if (action === 'remove') return presenterFx.remove(pid, args.group, ctx);
  }

  if (name === 'sound_design') {
    const { soundDesignService: sd } = require('../../core/audio/sound-design-service');
    if (action === 'events') return { mode: sd.mode(pid, args.mode), events: sd.events(pid, args.mode) };
    if (action === 'audit') return sd.audit(pid, { mode: args.mode });
    if (action === 'libraries') return sd.libraries();
    if (action === 'register-library') return sd.registerLibrary({ dir: args.dir, name: args.name, license: args.license, redistribution: args.redistribution, confirmRights: args.confirmRights });
    if (action === 'remove-library') return sd.removeLibrary(args.libraryId);
    if (action === 'sync-report') return { sfx: sd.syncReport(pid) };
    if (action === 'sources' || action === 'index-status') return { sources: require('../../core/audio/sound-sources').status() };
    if (action === 'source-detect') return require('../../core/audio/sound-sources').detect(args.sourceId || 'sonniss-gdc-2026', { dir: args.dir });
    if (action === 'source-import') return require('../../core/audio/sound-sources').importSource(args.sourceId || 'sonniss-gdc-2026', { dir: args.dir, confirmLicense: args.confirmLicense, allowPartial: args.allowPartial });
    const opts = { mode: args.mode, style: args.style, maxPerMinute: args.maxPerMinute, minSpacing: args.minSpacing, sources: args.sources, events: args.events, music: args.music, musicUnderDb: args.musicUnderDb, risers: args.risers, dropouts: args.dropouts, expectedRevision: args.expectedRevision, dryRun: action === 'plan' };
    return sd.design(pid, opts, ctx);
  }

  if (name === 'retention') {
    const { retention, RETENTION_FORMATS, RETENTION_REFERENCE } = require('../../core/direction/retention');
    if (action === 'targets') { const { VISUAL_CRAFT_TARGETS, VISUAL_CRAFT_REFERENCE } = require('../../core/review/visual-craft'); return { formats: RETENTION_FORMATS, reference: RETENTION_REFERENCE, visual: { targets: VISUAL_CRAFT_TARGETS, reference: VISUAL_CRAFT_REFERENCE }, note: 'Alvo = piso aceitável; reference = o que foi medido nas peças de referência. Passe targets para substituir campos.' }; }
    if (action === 'blueprint') return retention.blueprint({ format: args.format || 'ad', genre: args.genre || (pid && !args.format ? require('../../core/direction/edit-genres').editBrief.get(pid).genre : undefined) || undefined, level: args.level, duration: args.duration, chapters: args.chapters, wpm: args.wpm });
    if (action === 'script-check') {
      if (!args.fromTimeline && !args.text) fail('SCRIPT_REQUIRED', 'Informe text (roteiro) ou fromTimeline=true (fala já na timeline).');
      const briefGenre = args.genre || (pid && !args.format ? require('../../core/direction/edit-genres').editBrief.get(pid).genre : undefined) || undefined;
      if (!args.fromTimeline) return retention.scriptCheck({ text: args.text, format: args.format || 'ad', genre: briefGenre, level: args.level, duration: args.duration, wpm: args.wpm });
      if (!pid) fail('PROJECT_REQUIRED', 'fromTimeline exige projectId');
      const tl = require('../../core/timeline/timeline-engine').timelineEngine.getTimeline(pid); tl.projectId = pid;
      const words = require('../../core/review/review-evidence').reviewEvidence.editedWords(tl);
      if (words.length < 3) fail('NO_TRANSCRIPT', 'Não há fala transcrita na timeline (voice_narration align ou media_transcribe).');
      return retention.scriptCheck({ words, format: args.format || retention.inferFormat(tl, null, words), genre: briefGenre, level: args.level, duration: args.duration, wpm: args.wpm });
    }
    if (!pid) fail('PROJECT_REQUIRED', 'Abra um projeto primeiro.', `retention action=${action} exige projectId`);
    if (action === 'audit') return retention.audit(pid, { format: args.format, targets: args.targets, genre: args.genre, level: args.level });
    if (action === 'emphasis') return require('../../core/speech/speech-emphasis').emphasis(pid, { from: args.start ?? 0, to: args.end ?? Infinity, limit: args.limit ?? 40, minScore: args.minScore ?? 0.35 });
    if (action === 'hook') return require('../../core/speech/speech-emphasis').hook(pid, { limit: args.limit ?? 6 });
    if (action === 'reframe') return retention.reframe(pid, { format: args.format, minHold: args.minHold, maxStatic: args.maxStatic, levels: args.levels, point: args.point, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision, client: ctx.clientName || 'retention' });
    if (action === 'visual') return require('../../core/review/visual-craft').visualCraft.audit(pid, { compositionId: args.compositionId, mediaName: args.mediaName, start: args.start, end: args.end, format: args.format === 'ad' || args.format === 'short' ? 'ad' : args.format ? 'insert' : undefined, targets: args.targets });
  }
  if (name === 'edit_brief') {
    const G = require('../../core/direction/edit-genres');
    if (action === 'genres') return args.genre ? G.describe(args.genre, args.level) : G.catalog();
    const features = async () => {
      const f = { request: args.request, screenLike: args.screenLike === true || undefined, speakers: Number(args.speakers) || undefined };
      if (!pid) return f;
      const tl = require('../../core/timeline/timeline-engine').timelineEngine.getTimeline(pid);
      const media = await require('../../core/media/media-service').mediaService.listMedia(pid);
      const refName = pid ? G.editBrief.get(pid).calibration?.source?.name : null;
      const own = media.filter(m => !/^lib-/i.test(m.name) && m.name !== refName && m.name !== args.reference);
      const vids = own.filter(m => m.video && !m.isImage && !/\.webm$/i.test(m.name)), imgs = own.filter(m => m.isImage), auds = own.filter(m => m.audio && !m.video && !m.isImage);
      f.videoFiles = vids.length; f.imageFiles = imgs.length; f.audioFiles = auds.length; f.hasBaseVideo = vids.length > 0;
      f.vertical = (tl.settings?.height || 0) > (tl.settings?.width || 1) || (vids.length > 0 && vids.every(m => (m.height || 0) > (m.width || 1)));
      f.synthetic = own.some(m => m.syntheticVoice) || undefined;
      if (f.screenLike === undefined && vids.length) {
        // medido nos quadros (cores exatas chapadas + linhas de texto): os maiores arquivos decidem
        const kinds = [];
        for (const m of vids.slice().sort((a, b) => (b.duration || 0) - (a.duration || 0)).slice(0, 4)) { try { const k = await require('../../core/vision/shot-scout').kindOf(pid, m.name); if (k) kinds.push({ mediaName: m.name, duration: Number(m.duration) || 0, ...k }); } catch {} }
        if (kinds.length) {
          const total = kinds.reduce((a, k) => a + (k.duration || 1), 0), screen = kinds.filter(k => k.content === 'screen').reduce((a, k) => a + (k.duration || 1), 0);
          f.screenShare = Math.round(screen / total * 100) / 100; f.screenLike = f.screenShare >= 0.6; f.screenEvidence = kinds.map(k => ({ mediaName: k.mediaName, content: k.content, screen: k.screen, source: k.source }));
        } else if (vids.every(m => /screen|tela|obs|capture|captura|gravacao|recording|screencast/i.test(m.name))) { f.screenLike = true; f.screenEvidence = 'nome do arquivo (quadros não puderam ser lidos)'; }
      }
      // fala: da timeline editada quando existe; senão, da transcrição das gravações
      const mi = require('../../core/vision/media-intelligence-service').mediaIntelligenceService;
      let spoken = 0, span = tl.duration > 0 ? tl.duration : 0;
      if (tl.duration > 0) { try { tl.projectId = pid; const ws = require('../../core/review/review-evidence').reviewEvidence.editedWords(tl); spoken = ws.reduce((s, w) => s + Math.max(0, w.end - w.start), 0); } catch {} }
      if (!(span > 0)) { for (const m of vids.length ? vids : auds) { span += Number(m.duration) || 0; try { const r = mi.loadRecord(pid, m.name); const t = r ? mi.loadTranscript(pid, r) : null; for (const seg of t?.segments || []) spoken += Math.max(0, (seg.end || 0) - (seg.start || 0)); } catch {} } }
      if (vids.length && vids.every(m => !m.audio) && !auds.length) { spoken = 0; f.speechCoverage = 0; } // nenhum arquivo tem som: não há fala
      if (f.speakers === undefined) { try { const st = require('../../core/speech/speaker-turns').speakerTurns; const ns = vids.concat(auds).map(m => st.get(pid, m.name)?.speakers?.length || 0); if (Math.max(0, ...ns) > 0) f.speakers = Math.max(...ns); } catch {} }
      f.duration = span || undefined; if (f.speechCoverage === undefined && span > 0 && (spoken > 0 || tl.duration > 0)) f.speechCoverage = Math.min(1, spoken / span);
      return f;
    };
    if (action === 'suggest') { const f = await features(); return { ...G.suggest(f), measured: { duration: f.duration, speechCoverage: f.speechCoverage === undefined ? null : Math.round(f.speechCoverage * 100) / 100, videoFiles: f.videoFiles, imageFiles: f.imageFiles, audioFiles: f.audioFiles, vertical: f.vertical, screenLike: f.screenLike, screenEvidence: f.screenEvidence }, current: pid ? G.editBrief.get(pid) : undefined, levels: G.catalog().levels }; }
    if (action === 'set') {
      const r = G.editBrief.set(pid, { genre: args.genre, level: args.level, approach: args.approach, goal: args.goal, audience: args.audience, platform: args.platform, look: args.look, notes: args.notes }, { by: ctx.clientName || 'agent' });
      const recent = G.editBrief.recent(pid), same = G.sameness(r.brief, recent);
      const reusable = r.brief.calibration ? [] : recent.filter(x => x.calibrated && x.calibrated.genre === r.brief.genre).map(x => ({ projectId: x.projectId, project: x.project, source: x.calibrated.source }));
      if (r.brief.calibration) { r.profile = G.describe(r.brief.genre, r.brief.level, r.brief.calibration); r.brief = { ...r.brief, calibration: { ...r.brief.calibration, measured: undefined } }; }
      return { ...r, ...(reusable.length ? { calibrationAvailable: reusable } : {}), variety: same || undefined, next: `Siga profile.path (caminho do nível ${r.brief.level}). Estrutura: retention action=blueprint. A auditoria (retention action=audit) e o som (sound_design) já usam a régua de ${r.brief.genre}.` };
    }
    if (action === 'clear') return G.editBrief.clear(pid);
    if (action === 'calibrate') return G.editBrief.calibrate(pid, { mediaName: args.mediaName, start: args.start, end: args.end, fromProject: args.fromProject, clear: args.clear === true, genre: args.genre }, { by: ctx.clientName || 'agent' });
    if (action === 'get') {
      const b = G.editBrief.get(pid), recent = G.editBrief.recent(pid);
      if (!b.explicit) return { declared: false, recentInWorkspace: recent, next: 'edit_brief action=suggest (com request = o pedido do usuário) e depois action=set.' };
      const reusable = b.calibration ? undefined : recent.filter(r => r.calibrated && r.calibrated.genre === b.genre).map(r => ({ projectId: r.projectId, project: r.project, source: r.calibrated.source, at: r.calibrated.at }));
      return { declared: true, brief: { ...b, history: undefined, calibration: b.calibration ? { ...b.calibration, measured: undefined } : undefined }, profile: G.describe(b.genre, b.level, b.calibration), recentInWorkspace: recent, variety: G.sameness(b, recent) || undefined, ...(reusable?.length ? { calibrationAvailable: reusable, calibrationHint: 'Outro projeto do workspace já mediu uma referência deste gênero: edit_brief action=calibrate fromProject=<projectId> reaproveita.' } : {}) };
    }
  }
  if (name === 'speakers') {
    const { speakerTurns } = require('../../core/speech/speaker-turns');
    const mediaName = args.mediaName || await speakerTurns.defaultMedia(pid);
    const brief = r => ({ ...r, turns: (r.turns || []).slice(0, 400), turnCount: (r.turns || []).length, evidence: r.evidence });
    if (action === 'detect') { const r = await speakerTurns.detect(pid, { mediaName, speakers: args.speakers, maxSpeakers: args.maxSpeakers, faces: args.faces !== false, force: args.force === true }); return { ...brief(r), next: r.speakers.length >= 2 ? (r.speakers.some(x => x.face) ? 'speakers action=frame dryRun=true mostra o enquadramento por pessoa; identifique cada pessoa na tela (graphics_add lower-third) com o nome que o usuário informar.' : 'Sem rosto associado: informe regions com action=set (rosto de cada falante) para enquadrar por pessoa.') : 'Uma voz só: não há o que alternar por falante. Se você sabe que há mais pessoas, repita com speakers=N.' }; }
    if (action === 'get') { const r = speakerTurns.get(pid, mediaName); return r ? brief(r) : { detected: false, mediaName, next: 'speakers action=detect' }; }
    if (action === 'set') return brief(speakerTurns.set(pid, { mediaName, names: args.names, regions: args.regions, turns: args.turns }));
    if (action === 'frame') return speakerTurns.frame(pid, { mediaName: args.mediaName, minTurn: args.minTurn, minHold: args.minHold, zoom: args.zoom, wide: args.wide !== false, replace: args.replace === true, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision, client: ctx.clientName || 'speakers', transport: ctx.transport });
  }
  if (name === 'montage') {
    const { montage } = require('../../core/direction/montage');
    if (action === 'patterns') return { patterns: montage.patterns(), note: 'pattern também aceita uma lista de tempos por plano, repetida até o fim (ex.: [4,4,2,2,1,1,1,1]).' };
    const base = { bpm: args.bpm, offset: args.offset, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision, client: ctx.clientName || 'montage', transport: ctx.transport };
    if (action === 'grid') return montage.grid(pid, { ...base, music: args.music });
    if (action === 'scout') return montage.scout(pid, { sources: args.sources, window: args.window });
    if (action === 'build') return montage.build(pid, { ...base, select: args.select, music: args.music, sources: args.sources, pattern: args.pattern, duration: args.duration, start: Number(args.start) || 0, mute: args.mute !== false, push: args.push !== false, replace: args.replace === true });
    if (action === 'snap') return montage.snap(pid, { ...base, maxShift: args.maxShift, clipIds: args.clipIds });
  }
  if (name === 'editorial_director') {
    const { editorialDirector: ed } = require('../../core/direction/editorial-director');
    const { editorialReview: er } = require('../../core/review/editorial-review');
    const { artDirection } = require('../../core/direction/art-direction');
    const fs = require('node:fs');
    const imgs = list => (list || []).filter(f => f && fs.existsSync(f)).slice(0, 12).map(f => image(fs.readFileSync(f)));
    const compact = p => ({ mode: p.mode, analysis: p.analysis, art: p.art, coverage: p.coverage, coverageBudget: p.coverageBudget, dropped: p.dropped, lastReview: p.lastReview, scenes: p.scenes.map(s => ({ id: s.id, block: s.blockType, decision: s.decision, kind: s.kind, start: s.start, end: s.end, status: s.status, by: s.by, why: s.why, alternatives: s.alternatives, content: s.content, report: s.report && { minTextPx: s.report.minTextPx, maxVisible: s.report.maxVisible, occupancy: s.report.occupancy, states: s.report.states }, visualReview: s.visualReview, error: s.error })) });
    if (action === 'analyze') { const a = ed.analyze(pid, { brief: args.brief }); return { subject: a.subject, objective: a.objective, terms: a.terms, structure: a.structure, blocks: a.blocks.map(b => ({ id: b.id, type: b.type, start: b.start, end: b.end, importance: b.importance, text: b.text.slice(0, 300) })), sentences: a.sentences.map(s => ({ i: s.i, start: s.start, role: s.role, why: s.why, text: s.text })) }; }
    // sem mode explícito, o brief do projeto (gênero × nível) escolhe a densidade do plano
    const briefMode = (() => { if (args.mode) return args.mode; try { const p = require('../../core/direction/edit-genres').editBrief.profile(pid); if (!p) return undefined; const d = require('../../core/direction/edit-genres').GENRES[p.genre].direction; return p.level === 'polished' || d === 'cinematic' ? 'natural' : d; } catch { return undefined; } })();
    // a paleta tirada do material pede vários FFmpeg: amostrados fora da thread antes do plano/da direção síncronos
    if ((action === 'plan' && (args.system || args.overrides || !artDirection.get(pid))) || action === 'set-art') await artDirection.prefetch(pid, { system: args.system, overrides: args.overrides || {} });
    if (action === 'plan') return compact(ed.plan(pid, { mode: briefMode, brief: args.brief, assets: args.assets, art: { system: args.system, overrides: args.overrides } }));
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
    const { directionStoryboard: ds } = require('../../core/direction/direction-storyboard');
    const styles = require('../../core/direction/style-profiles');
    if (action === 'modes') return { modes: ds.modes() };
    if (action === 'looks') return { looks: Object.entries(styles.LOOKS).map(([id, l]) => ({ id, name: l.name, display: l.display, accent: l.accent, motion: l.motion, transitions: l.transitions, sound: l.sound.categories })), current: pid ? styles.resolveLook(null, pid)?.id || null : null };
    if (action === 'set-look') return { look: styles.saveLook(pid, args.look, args.overrides || {}) };
    if (action === 'generate') return ds.generate(pid, { mode: args.mode || (() => { try { const p = require('../../core/direction/edit-genres').editBrief.profile(pid); return p ? require('../../core/direction/edit-genres').GENRES[p.genre].direction : undefined; } catch { return undefined; } })(), look: args.look, assets: args.assets, depth: args.depth });
    // projeto sem storyboard é um estado normal (todo projeto novo), não um erro: a tela consultava e recebia 404
    if (action === 'get') { try { return ds.get(pid, { full: args.full }); } catch (err) { if (err.code === 'NO_STORYBOARD') return { storyboard: null, hint: 'Nenhum storyboard ainda: use action=generate.' }; throw err; } }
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
