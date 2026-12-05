'use strict';
const { ORGANIZER_TOOL_DEFINITIONS } = require('../schemas/organizer');
const names = new Set(ORGANIZER_TOOL_DEFINITIONS.map(t => t.name));
const READ = { kanban_board: ['get', 'agenda'], script_documents: ['list', 'get', 'folders', 'versions', 'version', 'takes'] };
function organizerActionScope(name, action) { return names.has(name) ? (READ[name].includes(action) ? 'read' : 'edit') : null; }

const needConfirm = (what, hint) => ({ code: 'CONFIRMATION_REQUIRED', message: `${what} Repita com confirm=true.${hint ? ` ${hint}` : ''}` });
const required = (value, field, action) => { if (value === undefined || value === null || value === '') throw Object.assign(new Error(`${action} precisa de ${field}`), { code: 'INVALID_ARGUMENTS' }); return value; };

/** Quadro kanban e roteiros: a interface (transporte "web") e os agentes passam pelo mesmo caminho. */
async function executeOrganizerTool(name, args = {}, ctx = {}) {
  if (!names.has(name)) return undefined;
  const a = args.action, edit = organizerActionScope(name, a) === 'edit';
  if (edit) require('../security').authorizeToolCall('timeline_apply_operations', ctx.scopes);
  const organizer = require('../../core/project/organizer');
  const by = ctx.clientName || 'mcp-client';
  let result;

  if (name === 'kanban_board') {
    if (a === 'get') return organizer.getBoard({ includeArchived: args.includeArchived === true, query: args.query });
    if (a === 'agenda') {
      // o que tem data no período inclui o que está para publicar: as publicações agendadas ou planejadas entram junto
      const agenda = organizer.getAgenda({ from: args.from, to: args.to });
      const publications = require('./publishing').agendaPublications(agenda);
      return publications.length ? { ...agenda, publications } : agenda;
    }
    if (a === 'add-card') result = organizer.addCard(args, by);
    else if (a === 'update-card') result = organizer.updateCard(required(args.card, 'card', a), args, by);
    else if (a === 'move-card') result = organizer.moveCard(required(args.card, 'card', a), { column: args.column, position: args.position }, by);
    else if (a === 'archive-card') result = organizer.archiveCard(required(args.card, 'card', a), args.archived !== false, by);
    else if (a === 'delete-card') {
      if (args.confirm !== true) return needConfirm('Excluir apaga o cartão de vez.', 'Para só tirar do quadro, use archive-card.');
      result = organizer.deleteCard(required(args.card, 'card', a), by);
    }
    else if (a === 'add-column') result = organizer.addColumn({ name: args.name, position: args.position, done: args.done }, by);
    else if (a === 'update-column') result = organizer.updateColumn(required(args.column, 'column', a), { name: args.name, done: args.done }, by);
    else if (a === 'rename-column') result = organizer.renameColumn(required(args.column, 'column', a), args.name, by);
    else if (a === 'move-column') result = organizer.moveColumn(required(args.column, 'column', a), args.position, by);
    else if (a === 'delete-column') result = organizer.deleteColumn(required(args.column, 'column', a), { moveCardsTo: args.moveCardsTo }, by);
  } else {
    if (a === 'list') { const scripts = organizer.listScripts({ query: args.query, projectId: args.projectId || undefined, folder: args.folder || undefined, unfiled: args.unfiled === true }); return { total: scripts.length, scripts }; }
    if (a === 'get') return organizer.getScript(required(args.script, 'script', a), { offset: args.offset, limit: args.limit });
    if (a === 'folders') return organizer.listFolders();
    if (a === 'versions') return organizer.listVersions(required(args.script, 'script', a));
    if (a === 'version') return organizer.getVersion(required(args.script, 'script', a), required(args.revision, 'revision', a));
    if (a === 'takes' || a === 'rough-cut') return scriptTakes(organizer, a, args, { by, ctx, name });
    if (a === 'start-video') return startVideo(organizer, args, { by, ctx, name });
    if (a === 'create') result = organizer.createScript(args, by);
    else if (a === 'update') result = organizer.updateScript(required(args.script, 'script', a), { title: args.title, body: args.body, tags: args.tags, projectId: args.projectId, targetSeconds: args.targetSeconds, folder: args.folder, pinned: args.pinned, kind: args.kind, baseRevision: args.baseRevision, keepPrevious: args.keepPrevious }, by);
    else if (a === 'append') result = organizer.updateScript(required(args.script, 'script', a), { append: required(args.text, 'text', a), baseRevision: args.baseRevision, keepPrevious: args.keepPrevious }, by);
    else if (a === 'delete') {
      if (args.confirm !== true) return needConfirm('O roteiro vai para a lixeira do organizador.', 'restore traz de volta.');
      result = organizer.deleteScript(required(args.script, 'script', a));
    }
    else if (a === 'restore') result = organizer.restoreScript(required(args.script, 'script', a));
    else if (a === 'create-folder') result = organizer.createFolder({ name: args.name, brief: args.brief, targetSeconds: args.targetSeconds });
    else if (a === 'update-folder') result = organizer.updateFolder(required(args.folder, 'folder', a), { name: args.name, brief: args.brief, targetSeconds: args.targetSeconds, position: args.position });
    else if (a === 'delete-folder') {
      if (args.confirm !== true) return needConfirm('Excluir a pasta tira os roteiros dela (eles continuam existindo, sem pasta).', 'Com deleteScripts=true os roteiros vão para a lixeira.');
      result = organizer.deleteFolder(required(args.folder, 'folder', a), { deleteScripts: args.deleteScripts === true }, by);
    }
    else if (a === 'restore-version') result = organizer.restoreVersion(required(args.script, 'script', a), required(args.revision, 'revision', a), by);
  }
  if (!result) throw Object.assign(new Error(`Ação desconhecida em ${name}: ${a}`), { code: 'INVALID_ARGUMENTS' });

  // O que o agente fez aparece em "Atividade"; o que a própria interface fez não precisa ser registrado.
  if (ctx.transport !== 'web') {
    try { require('../../core').storage.recordAudit({ client: by, transport: ctx.transport || 'mcp', tool: name, summary: result.summary || a }); } catch {}
  }
  return { ok: true, note: result.summary, ...result };
}

/**
 * Começa o vídeo de um roteiro: projeto novo, ligado ao roteiro, com um marcador de capítulo por seção no tempo estimado
 * de fala (o esqueleto do vídeo). Se o roteiro já tem um projeto, devolve esse (force=true cria outro).
 */
async function startVideo(organizer, args, { by, ctx, name }) {
  const { storage, timelineEngine } = require('../../core');
  const script = organizer.getScript(required(args.script, 'script', 'start-video'));
  const current = script.projectId ? storage.getProject(script.projectId) : null;
  if (current && args.force !== true) return { ok: true, existing: true, projectId: current.id, project: { id: current.id, title: current.title, format: current.format }, note: `“${script.title}” já tem o vídeo “${current.title}”. force=true cria outro.` };
  const project = storage.createProject({ title: args.title || script.title, format: args.format || '16:9', resolution: args.resolution || '1080p', fps: args.fps || 30, stage: 'edicao' });
  timelineEngine.getTimeline(project.id);
  const ops = [];
  let t = 0;
  for (const s of script.sections || []) { ops.push({ type: 'addMarker', time: Math.round(t * 100) / 100, label: s.title, category: 'chapter' }); t += s.estimatedSeconds || 0; }
  if (ops.length) timelineEngine.applyOperations(project.id, ops, { client: by, transport: ctx.transport || 'mcp', tool: name, summary: `Seções do roteiro “${script.title}”` });
  organizer.updateScript(script.id, { projectId: project.id }, by);
  const note = `Vídeo “${project.title}” criado a partir do roteiro${ops.length ? `, com ${ops.length} seç${ops.length === 1 ? 'ão marcada' : 'ões marcadas'}` : ''}`;
  if (ctx.transport !== 'web') { try { storage.recordAudit({ client: by, transport: ctx.transport || 'mcp', tool: name, projectId: project.id, summary: note }); } catch {} }
  return { ok: true, note, projectId: project.id, project: { id: project.id, title: project.title, format: project.format }, markers: ops.length, estimatedSeconds: script.estimatedSeconds,
    next: 'Narrado por IA: voice_narration com a fala do roteiro. Gravado pelo usuário: media_import + media_analyze_project (transcribe=true) e então rough-cut.' };
}

/**
 * Corte pelo roteiro. takes: o que foi gravado de cada fala (todas as tomadas, a escolhida, o que falta, o que saiu do roteiro).
 * rough-cut: monta a timeline com as tomadas escolhidas, na ordem do roteiro, com um marcador por seção.
 */
async function scriptTakes(organizer, a, args, { by, ctx, name }) {
  const takes = require('../../core/speech/script-takes');
  const script = organizer.getScript(required(args.script, 'script', a));
  const projectId = args.projectId || script.projectId;
  if (!projectId) throw Object.assign(new Error('Este roteiro não está ligado a um projeto. Informe projectId (ou ligue os dois com update projectId).'), { code: 'INVALID_ARGUMENTS' });
  const found = await takes.projectAlignment(projectId, script.body, { mediaName: args.mediaName, prefer: args.prefer, minScore: args.minScore });
  const about = { script: { id: script.id, title: script.title, revision: script.revision }, projectId };
  if (!found.ok) return { ...found, ...about };
  const { alignment } = found;
  if (a === 'takes') {
    // sem "lines" (compact) a resposta cabe mesmo com roteiro longo; com ele, cada fala traz todas as tomadas
    const lines = args.compact === true ? alignment.lines.filter(l => l.status !== 'recorded' || l.takes.length > 1) : alignment.lines;
    return { ok: true, ...about, medias: found.medias, summary: alignment.summary, lines, segments: alignment.segments, offScript: alignment.offScript,
      next: alignment.summary.missing ? 'Há falas sem gravação (status "missing"): avise o usuário antes de montar.' : 'rough-cut monta a timeline com as tomadas escolhidas (dryRun=true mostra as operações antes).' };
  }
  const { timelineEngine } = require('../../core');
  // gravação só de áudio (narração) vai para a faixa de voz; com vídeo, para a faixa principal
  const kind = new Map();
  const trackId = mediaName => {
    if (args.trackId) return args.trackId;
    if (!kind.has(mediaName)) { let info = null; try { info = timelineEngine.lookupMedia(projectId, mediaName); } catch {} kind.set(mediaName, info && !info.video && info.audio ? 'a1' : 'v1'); }
    return kind.get(mediaName);
  };
  const timeline = timelineEngine.getTimeline(projectId);
  const tracks = new Set(alignment.segments.map(s => trackId(s.mediaName)));
  const trackEnd = (timeline.clips || []).filter(c => tracks.has(c.trackId)).reduce((m, c) => Math.max(m, c.start + c.duration), 0);
  const start = Number.isFinite(Number(args.start)) && args.start !== null && args.start !== undefined ? Math.max(0, Number(args.start)) : trackEnd;
  const cut = takes.roughCutOperations(alignment, { trackId, start, markers: args.markers !== false });
  if (args.markers !== false) {
    // os capítulos com nome de seção do roteiro (esqueleto de start-video ou um corte anterior) dão lugar aos deste corte
    const sections = new Set((script.sections || []).map(s => s.title));
    const stale = (timeline.markers || []).filter(m => m.category === 'chapter' && sections.has(m.label) && (start === 0 || m.time >= start));
    cut.operations.unshift(...stale.map(m => ({ type: 'removeMarker', markerId: m.id })));
  }
  if (!cut.operations.some(o => o.type === 'addMedia')) return { ok: false, code: 'NOTHING_RECORDED', reason: 'Nenhuma fala do roteiro foi encontrada na gravação.', ...about, summary: alignment.summary };
  const missing = alignment.lines.filter(l => l.status === 'missing').map(l => ({ index: l.index, section: l.section, text: l.text }));
  if (args.dryRun === true) return { ok: true, dryRun: true, ...about, start, duration: cut.duration, operations: cut.operations, summary: alignment.summary, missing };
  const applied = timelineEngine.applyOperations(projectId, cut.operations, { expectedRevision: args.expectedRevision, client: by, transport: ctx.transport || 'mcp', tool: name });
  if (!script.projectId) { try { organizer.updateScript(script.id, { projectId }, by); } catch {} }
  const clips = cut.operations.filter(o => o.type === 'addMedia').length;
  const note = `Corte pelo roteiro “${script.title}”: ${clips} trecho${clips === 1 ? '' : 's'}, ${Math.round(cut.duration)} s${missing.length ? `, ${missing.length} fala${missing.length === 1 ? '' : 's'} sem gravação` : ''}`;
  if (ctx.transport !== 'web') { try { require('../../core').storage.recordAudit({ client: by, transport: ctx.transport || 'mcp', tool: name, summary: note }); } catch {} }
  return { ok: true, note, ...about, start, duration: cut.duration, clips, revision: applied.revision, previousRevision: applied.previousRevision, summary: alignment.summary, missing, offScript: alignment.offScript.slice(0, 10),
    next: 'Confira com render_preview/qa; speech_find_edit_candidates limpa hesitações dentro das tomadas; captions_generate legenda.' };
}

module.exports = { executeOrganizerTool, organizerActionScope };
