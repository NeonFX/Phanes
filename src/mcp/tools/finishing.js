'use strict';
const { FINISHING_TOOL_NAMES } = require('../schemas/finishing');
const names = new Set(FINISHING_TOOL_NAMES);
const READ = { audio_treatment: ['analyze', 'voice', 'status'], transcript_edit: ['get'], thumbnail_studio: ['frames', 'list'], vertical_cuts: ['propose', 'list', 'shorts-analyze', 'shorts-list'], highlight_clips: ['read', 'map', 'suggest', 'check', 'status', 'list', 'review', 'export-status'], color_grade: ['luts', 'measure'], stabilize: ['analyze', 'status'], recipes: ['list', 'get', 'journal'] };
function finishingActionScope(name, action) {
  if (!names.has(name)) return null;
  if (name === 'vertical_cuts' && ['shorts-export', 'shorts-cancel'].includes(action)) return 'render';
  if (name === 'highlight_clips' && ['preview', 'export', 'export-cancel'].includes(action)) return 'render';
  return (READ[name] || []).includes(action) ? 'read' : 'edit';
}

const need = (v, field) => { if (v === undefined || v === null || v === '') throw Object.assign(new Error(`Falta ${field}`), { code: 'INVALID_ARGUMENTS' }); return v; };

/** Acabamento pelo MCP e pela interface (mesmo caminho). */
async function executeFinishingTool(name, args = {}, ctx = {}) {
  if (!names.has(name)) return undefined;
  if (finishingActionScope(name, args.action) === 'edit') require('../security').authorizeToolCall('timeline_apply_operations', ctx.scopes);
  const who = { client: ctx.clientName || 'mcp-client', transport: ctx.transport || 'mcp' };
  if (name === 'color_grade') return colorGrade(args, who);
  if (name === 'recipes') return recipes(args, who, ctx);
  const pid = need(args.projectId, 'projectId');

  if (name === 'audio_treatment') {
    const at = require('../../core/audio/audio-treatment');
    if (args.action === 'analyze') return at.analyze(pid, args);
    if (args.action === 'voice') return at.analyzeVoice(pid, args);
    if (args.action === 'apply') return at.apply(pid, args, who);
    if (args.action === 'status') return at.overview(pid);
  }
  if (name === 'transcript_edit') {
    const te = require('../../core/speech/transcript-editing');
    if (args.action === 'get') return te.get(pid, { includeCandidates: args.includeCandidates !== false });
    if (args.action === 'delete') return te.remove(pid, args, who);
    if (args.action === 'fillers') return te.removeFillers(pid, args, who);
  }
  if (name === 'thumbnail_studio') {
    const ts = require('../../core/publishing/thumbnail-studio');
    if (args.action === 'frames') { const r = await ts.frames(pid, args); delete r._frames; return r; }
    if (args.action === 'propose') return ts.propose(pid, args, who);
    if (args.action === 'adjust') return ts.adjust(pid, args);
    if (args.action === 'list') return ts.list(pid, args);
    if (args.action === 'keep') return ts.keep(pid, args);
    if (args.action === 'remove') return ts.remove(pid, args);
  }
  if (name === 'stabilize') return stabilize(pid, args, who);
  if (name === 'highlight_clips') {
    // exportar e preparar (transcrição) usam a fila de renderização / análise local
    if (args.action === 'export') require('../security').authorizeToolCall('render_export', ctx.scopes);
    if (args.action === 'export-cancel') require('../security').authorizeToolCall('render_cancel', ctx.scopes);
    if (args.action === 'prepare') require('../security').authorizeToolCall('render_preview', ctx.scopes);
    return require('../../core/production/highlight-clips').run(pid, args, who);
  }
  if (name === 'vertical_cuts') {
    const vc = require('../../core/production/vertical-cuts');
    if (args.action === 'propose') return vc.propose(pid, args);
    if (args.action === 'create') {
      if (args.captions === true) {
        const block = require('../../core/direction/editorial-preferences').editorialPreferences.captionBlock(pid, 'full', { reason: args.captionReason, userAction: ctx.transport === 'web' });
        if (block) throw Object.assign(new Error(block.message), { code: block.code, statusCode: 409 });
      }
      return vc.create(pid, args, who);
    }
    if (args.action === 'list') return vc.list(pid);
    const shorts = require('../../core/production/multi-shorts');
    if (args.action === 'shorts-analyze') {
      if (args.analyzeMedia) require('../security').authorizeToolCall('render_preview', ctx.scopes);
      return shorts.analyze(pid, args);
    }
    if (args.action === 'shorts-propose') return shorts.propose(pid, args);
    if (args.action === 'shorts-decide') return shorts.decide(pid, args, who);
    if (args.action === 'shorts-create') return shorts.derive(pid, args, who);
    if (args.action === 'shorts-list') return shorts.list(pid, args);
    if (args.action === 'shorts-export' || args.action === 'shorts-cancel') {
      require('../security').authorizeToolCall(args.action === 'shorts-export' ? 'render_export' : 'render_cancel', ctx.scopes);
      return shorts.batch(pid, args, who);
    }
  }
  throw Object.assign(new Error(`Ação desconhecida: ${name}.${args.action}`), { code: 'INVALID_ARGUMENTS' });
}

/** Receitas (src/mcp/recipes.js): diário → receita → repetir em outro projeto, pelas próprias ferramentas. */
async function recipes(args, who, ctx) {
  const r = require('../recipes');
  const id = () => need(args.recipeId, 'recipeId');
  switch (args.action) {
    case 'list': return r.list({ folder: args.folder, tag: args.tags?.[0], query: args.query, limit: args.limit });
    case 'get': return r.get(id());
    case 'journal': return r.journal(need(args.projectId, 'projectId'), { limit: args.limit });
    case 'save': return r.save(args, who);
    case 'capture': return r.capture(need(args.projectId, 'projectId'), args, who);
    case 'update': return r.update(id(), args);
    case 'duplicate': return r.duplicate(id(), { name: args.name });
    case 'delete': return r.remove(id());
    case 'run': return r.run(id(), need(args.projectId, 'projectId'), { params: args.params && !Array.isArray(args.params) ? args.params : {}, dryRun: args.dryRun === true, startAt: args.startAt, includeNonPortable: args.includeNonPortable === true },
      { clientName: ctx.clientName, transport: ctx.transport, scopes: ctx.scopes });
    case 'export': return r.exportRecipe(id(), { projectId: args.projectId });
    case 'import': return r.importRecipe({ document: args.document, file: args.file, projectId: args.projectId }, who);
  }
  throw Object.assign(new Error(`Ação desconhecida: recipes.${args.action}`), { code: 'INVALID_ARGUMENTS' });
}

/** Estabilização (src/core/media/stabilize.js): medir, ligar com os parâmetros, acompanhar o derivado. */
async function stabilize(pid, args, who) {
  const st = require('../../core/media/stabilize');
  const { timelineEngine } = require('../../core/timeline/timeline-engine');
  const list = Array.isArray(args.clipIds) && args.clipIds.length ? args.clipIds.map(String) : args.clipId ? [String(args.clipId)] : [];
  if (!list.length) need(null, 'clipIds');
  const clipsOf = () => { const tl = timelineEngine.getTimeline(pid); return list.map(id => { const c = (tl.clips || []).find(x => x.id === id); if (!c) throw Object.assign(new Error(`Clipe não encontrado: ${id}`), { code: 'NOT_FOUND', status: 404 }); return c; }); };
  const state = c => { const s = st.status(pid, c); return { clipId: c.id, status: s.status, progress: s.progress ?? null, error: s.error || null, range: s.offset !== undefined ? { start: s.offset, end: s.end } : null, settings: c.video?.stabilize || null }; };
  switch (args.action) {
    case 'analyze': {
      const out = [];
      for (const c of clipsOf()) out.push(await st.analyzeClip(pid, c));
      return { clips: out };
    }
    case 'status': return { clips: clipsOf().map(state) };
    case 'apply': case 'remove': {
      const clips = clipsOf();
      for (const c of clips) if (!st.eligible({ ...c, video: { stabilize: true } })) throw Object.assign(new Error(`O clipe ${c.id} não tem vídeo para estabilizar.`), { code: 'INVALID_ARGUMENTS' });
      const value = args.action === 'remove' ? null : st.normalize({ mode: args.mode, strength: args.strength, zoom: args.zoom });
      const res = timelineEngine.applyOperations(pid, clips.map(c => ({ type: 'setClip', clipId: c.id, props: { video: { stabilize: value } } })), { ...who, expectedRevision: args.expectedRevision || undefined, summary: args.action === 'remove' ? `Sem estabilização (${clips.length} clipe(s))` : `Estabilizar ${clips.length} clipe(s)` });
      const now = clipsOf();
      if (args.action === 'apply') {
        if (args.wait) for (const c of now) await st.ensure(pid, c, { wait: true });
        else for (const c of now) await st.ensure(pid, c);
      }
      return { revision: res?.revision || res?.timeline?.revision || null, clips: now.map(state) };
    }
  }
  throw Object.assign(new Error(`Ação desconhecida: stabilize.${args.action}`), { code: 'INVALID_ARGUMENTS' });
}

/** Cor: LUTs e igualar cor (src/core/color/color-grade.js). A biblioteca não precisa de projeto; o resto, sim. */
async function colorGrade(args, who) {
  const cg = require('../../core/color/color-grade');
  const { timelineEngine } = require('../../core/timeline/timeline-engine');
  const pid = args.projectId || null;
  const ids = () => { const l = Array.isArray(args.clipIds) ? args.clipIds : args.clipId ? [args.clipId] : []; if (!l.length) need(null, 'clipIds'); return l.map(String); };
  switch (args.action) {
    case 'luts': return { luts: cg.list(pid) };
    case 'import': return cg.importLut({ projectId: pid, file: args.file || null, text: args.text ?? null, name: args.name || null, library: args.library !== false });
    case 'delete': return cg.removeLut({ projectId: pid, name: need(args.name, 'name'), library: Boolean(args.library) });
    case 'measure': { need(pid, 'projectId'); const s = await cg.measure(pid, { clipId: args.clipId || null, mediaName: args.mediaName || null, at: args.at, time: args.time }); return { stats: s, reading: cg.reading(s) }; }
    case 'match': need(pid, 'projectId'); return cg.match(pid, { clipIds: ids(), reference: args.reference || {}, strength: args.intensity ?? 1, name: args.name || null, apply: args.apply !== false, expectedRevision: args.expectedRevision });
    case 'apply': case 'remove': {
      need(pid, 'projectId');
      const lut = args.action === 'remove' ? null : { name: need(args.name, 'name'), intensity: args.intensity ?? 1 };
      if (lut) cg.resolve(pid, lut.name); // copia da biblioteca para o projeto (vai junto no pacote)
      const list = ids();
      const res = timelineEngine.applyOperations(pid, list.map(clipId => ({ type: 'setClip', clipId, props: { color: { lut } } })), { ...who, expectedRevision: args.expectedRevision || undefined, summary: lut ? `LUT ${lut.name} em ${list.length} clipe(s)` : `LUT removida de ${list.length} clipe(s)` });
      return { ok: true, clipIds: list, lut, revision: res.revision };
    }
  }
  throw Object.assign(new Error(`Ação desconhecida: color_grade.${args.action}`), { code: 'INVALID_ARGUMENTS' });
}

module.exports = { executeFinishingTool, finishingActionScope };
