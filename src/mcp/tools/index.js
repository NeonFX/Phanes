'use strict';

const {
  storage,
  timelineEngine,
  mediaService,
  audioService,
  motionService,
  renderService,
  qaService,
  captionService,
  mediaIntelligenceService,
  backupRecoveryService,
  projectPackageService,
  migrationService,
  dependencyManager,
  publishAdapter
} = require('../../core');
const { capabilitiesForAgent } = require('../capabilities');
const { authorizeToolCall, listActiveMcpSessions } = require('../security');
const { TOOL_DEFINITIONS } = require('../schemas');
const { executeEditorTool } = require('./editor');
const { executeProductionTool } = require('./production');
const { productionService } = require('../../core');
const { TOOL_REQUIRED_SCOPE } = require('../security');

/** Resumo de uma linha do resultado, para o painel "Produção por Agente". */
function describeResult(result) {
  if (!result || typeof result !== 'object') return undefined;
  if (Array.isArray(result.summaries) && result.summaries.length) return result.summaries.slice(0, 2).join(' · ').slice(0, 220);
  if (result.dryRun) return `Simulação: ${result.operationCount} operação(ões), nada alterado`;
  if (result.applied && result.created) return `Plano aplicado: ${result.created.mainClips} clipe(s), ${result.created.brollClips} B-roll, ${result.created.titles} título(s), ${result.created.captions} legenda(s)`;
  if (result.created === true && result.plan) return `Plano "${result.plan.title}" criado`;
  if (typeof result.valid === 'boolean' && result.planId) return result.valid ? `Plano válido (${result.estimate?.duration}s estimados, ${result.warningCount} aviso(s))` : `Plano inválido: ${result.errorCount} erro(s)`;
  if (typeof result.updated === 'number') return `${result.updated} segmento(s) anotado(s)`;
  if (result.kind && Array.isArray(result.issues)) return `${result.metrics?.errorCount ?? 0} erro(s), ${result.metrics?.warningCount ?? 0} aviso(s)`;
  if (result.job?.step) return `${result.job.status}: ${result.job.step}`.slice(0, 220);
  if (typeof result.note === 'string') return result.note.slice(0, 220);
  if (typeof result.total === 'number') return `${result.total} resultado(s)`;
  return undefined;
}

/** Ponto de entrada das tools MCP: autoriza, executa e registra a operação recebida no projeto. */
async function executeMcpTool(toolName, args = {}, context = {}) {
  const started = Date.now();
  // projectId que não existe: antes a timeline nascia vazia em disco e o agente recebia "timeline vazia" de um
  // projeto que nunca existiu. Recusa aqui, antes do registro de atividade (que também criaria a pasta).
  if (args && typeof args.projectId === 'string' && args.projectId && !storage.getProject(args.projectId)) {
    throw Object.assign(new Error(`Projeto não encontrado: ${String(args.projectId).slice(0, 80)}`), {
      code: 'PROJECT_NOT_FOUND', status: 404,
      agentHint: 'Confira o id com project_list; para o projeto que o usuário tem aberto, project_get_editor_context sem projectId.'
    });
  }
  const scopeOf = () => { try { return require('./autonomy').autonomyActionScope(toolName, args.action) || require('./organizer').organizerActionScope(toolName, args.action) || require('./publishing').publishingActionScope(toolName, args.action) || require('./finishing').finishingActionScope(toolName, args.action) || require('./voice').voiceActionScope(toolName, args.action) || require('./workflow').workflowActionScope(toolName, args) || require('./creative').creativeActionScope(toolName, args.action) || require('./direction').directionActionScope(toolName, args.action) || require('./depth').depthActionScope(toolName, args.action) || require('./motion').motionActionScope(toolName, args.action) || require('./visual').visualActionScope(toolName, args.action) || require('./director').directorActionScope(toolName, args) || TOOL_REQUIRED_SCOPE[toolName] || 'read'; } catch { return 'read'; } };
  const readOnly = !args || typeof args.projectId !== 'string' ? true : scopeOf() === 'read';
  const log = (ok, extra) => {
    if (!args || typeof args.projectId !== 'string') return;
    try {
      productionService.logActivity(args.projectId, {
        client: context.clientName || 'mcp-client', transport: context.transport || 'mcp', tool: toolName, ok,
        readOnly: readOnly || undefined, ms: Date.now() - started, ...extra
      });
    } catch {}
  };
  // diário das receitas: o que mudou o projeto, com os clipes referenciados já traduzidos em seletores
  let journalPre = null;
  if (!readOnly) { try { journalPre = require('../recipes').before(args.projectId, toolName, args); } catch {} }
  // IDs de clipes antes de uma mutação: a resposta compacta informa o que foi criado/removido
  const mutating = toolName !== 'timeline_get' && args && typeof args.projectId === 'string' && /^(timeline|audio|motion|captions|graphics|sound|style|tracking)_/.test(toolName);
  let beforeIds = null;
  if (mutating && args.includeTimeline !== true) { try { beforeIds = new Set(timelineEngine.getTimeline(args.projectId).clips.map(c => c.id)); } catch {} }
  // produção autônoma ativa no projeto: autonomia, orçamento e idempotência aplicados aqui (não por boa vontade do agente)
  let prodToken = null;
  const prod = () => require('../../core/production/autonomous-production').autonomousProduction;
  try {
    if (args && typeof args.projectId === 'string') {
      const g = prod().guard(args.projectId, toolName, args, scopeOf(), require('../../core/agent/agent-context').describe(context));
      if (g?.replay) { log(true, { summary: 'repetição idempotente (nada reexecutado)' }); return g.replay; }
      prodToken = g;
    }
    const result = await require('../../core/agent/agent-context').run(context, () => runMcpTool(toolName, args, context));
    if (prodToken) { try { prod().after(args.projectId, prodToken, toolName, args, result, true); } catch {} }
    // A timeline inteira (centenas de KB num vídeo longo) só volta quando pedida: a resposta traz
    // revisão, duração, contagens e os clipes criados/removidos; timeline_get continua completo.
    if (beforeIds && result && typeof result === 'object' && result.timeline && Array.isArray(result.timeline.clips)) {
      const t = result.timeline, after = new Set(t.clips.map(c => c.id));
      result.timeline = {
        revision: t.revision, duration: t.duration, durationInfo: t.durationInfo, fpsRate: t.settings.fpsRate, clipCount: t.clips.length,
        tracks: (t.tracks || []).map(tr => `${tr.id}:${tr.type}`),
        createdClipIds: [...after].filter(id => !beforeIds.has(id)).slice(0, 200),
        removedClipIds: [...beforeIds].filter(id => !after.has(id)).slice(0, 200),
        note: 'Resumo. Use timeline_get (ou includeTimeline=true) para o JSON completo.'
      };
    }
    // argumento desconhecido não é erro (compatibilidade), mas o agente precisa saber que foi ignorado
    const known = TOOL_DEFINITIONS.find(t => t.name === toolName)?.inputSchema?.properties;
    const ignored = known && args && typeof args === 'object' ? Object.keys(args).filter(k => !Object.hasOwn(known, k)) : [];
    if (ignored.length && result && typeof result === 'object' && !Array.isArray(result) && !result.ignoredArguments) result.ignoredArguments = ignored;
    log(true, { revision: result?.revision && typeof result.revision === 'string' ? result.revision : undefined, summary: describeResult(result) });
    if (journalPre && !result?.dryRun) { try { require('../recipes').record(journalPre, result && typeof result === 'object' ? { ...result, note: result.note || describeResult(result) } : result); } catch {} }
    return result;
  } catch (err) {
    if (prodToken) { try { prod().after(args.projectId, prodToken, toolName, args, null, false); } catch {} }
    log(false, { error: String(err.message || err).slice(0, 300) });
    throw err;
  }
}

// Schemas anunciados são contrato: sem isto, enums inválidos (ex.: fps 25) eram trocados em silêncio
// por padrões. Valida tipo, enum e obrigatórios; propriedades extras continuam aceitas.
// Compilado por ferramenta, na primeira chamada de cada uma: compilar todos os schemas de uma vez custava
// ~280 ms de thread principal na primeira ação da interface (medido em 2026-12-07).
let ajv = null;
const argValidators = new Map();
function validatorFor(toolName) {
  if (argValidators.has(toolName)) return argValidators.get(toolName);
  const def = TOOL_DEFINITIONS.find(t => t.name === toolName);
  if (!def) return null; // nome desconhecido não entra no cache (viria de fora, sem limite)
  let check = null;
  try { ajv ||= new (require('ajv'))({ strict: false, allErrors: true }); check = ajv.compile(def.inputSchema || { type: 'object' }); } catch {}
  argValidators.set(toolName, check);
  return check;
}
function validateToolArgs(toolName, args) {
  const check = validatorFor(toolName);
  if (!check) {
    if (!TOOL_DEFINITIONS.some(t => t.name === toolName)) throw Object.assign(new Error(`Ferramenta desconhecida: ${toolName}`), { code: 'UNKNOWN_TOOL' });
    return;
  }
  if (check(args || {})) return;
  // "confirm" ausente fica para a própria operação, que responde CONFIRMATION_REQUIRED explicando o risco
  const relevant = check.errors.filter(e => !(e.keyword === 'required' && e.params?.missingProperty === 'confirm'));
  if (!relevant.length) return;
  const errors = relevant.slice(0, 12).map(e => `${e.instancePath || '(raiz)'} ${e.message}${e.params?.allowedValues ? ` [${e.params.allowedValues.join(', ')}]` : ''}`);
  throw Object.assign(new Error(`Argumentos inválidos para ${toolName}: ${errors.join('; ')}`), { code: 'INVALID_ARGUMENTS', errors });
}

const STATE_ONLY_TOOLS = new Set(['studio_get_status', 'workspace_list', 'project_list', 'project_get_editor_context', 'timeline_get', 'timeline_get_selection', 'timeline_get_history']);

async function runMcpTool(toolName, args = {}, context = {}) {
  const clientName = context.clientName || 'mcp-client';
  const transport = context.transport || 'mcp';
  authorizeToolCall(toolName, context.scopes);
  validateToolArgs(toolName, args);
  // transcrição ≠ legenda: texto da fala na tela só por decisão editorial (preferência do usuário)
  if (args && typeof args.projectId === 'string' && transport !== 'web' && ['captions_generate', 'timeline_add_captions', 'timeline_apply_operations'].includes(toolName)) {
    const capOps = toolName === 'timeline_apply_operations' ? (args.operations || []).filter(o => o && (o.type === 'addCaptions' || o.type === 'add_captions')) : [];
    if (toolName !== 'timeline_apply_operations' || capOps.length) {
      const kind = toolName === 'captions_generate' ? 'full' : 'selective';
      const block = require('../../core/direction/editorial-preferences').editorialPreferences.captionBlock(args.projectId, kind, { reason: args.reason });
      if (block) throw Object.assign(new Error(block.message), { code: block.code, status: 409 });
    }
  }
  const organizerResult = await require('./organizer').executeOrganizerTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (organizerResult !== undefined) return organizerResult;
  const publishingResult = await require('./publishing').executePublishingTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (publishingResult !== undefined) return publishingResult;
  const finishingResult = await require('./finishing').executeFinishingTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (finishingResult !== undefined) return finishingResult;
  const voiceResult = await require('./voice').executeVoiceTool(toolName, args, context);
  if (voiceResult !== undefined) return voiceResult;
  const autonomyResult = await require('./autonomy').executeAutonomyTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (autonomyResult !== undefined) return autonomyResult;
  const workflowResult = await require('./workflow').executeWorkflowTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (workflowResult !== undefined) return workflowResult;
  // garante o cache de capacidades sem travar o event loop (o caminho síncrono usa spawnSync). As leituras de estado
  // abaixo não usam FFmpeg/Python: num processo novo sem cache em disco, a primeira pergunta do agente ("o que está
  // aberto?") esperava ~11 s pela descoberta inteira antes de responder.
  if (!STATE_ONLY_TOOLS.has(toolName)) { try { await require('../../integrations/tool-locator').getToolCapabilitiesAsync(); } catch {} }

  const directionTool = await require('./direction').executeDirectionTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (directionTool !== undefined) return directionTool;

  const depthTool = await require('./depth').executeDepthTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (depthTool !== undefined) return depthTool;

  const motionTool = await require('./motion').executeMotionTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (motionTool !== undefined) return motionTool;

  const creative = await require('./creative').executeCreativeTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (creative !== undefined) return creative;

  const visual = await require('./visual').executeVisualTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (visual !== undefined) return visual;

  const produced = await executeProductionTool(toolName, args, { clientName, transport, scopes: context.scopes });
  if (produced !== undefined) return produced;

  switch (toolName) {
    // 1. Sistema e projetos
    case 'studio_get_capabilities':
      return capabilitiesForAgent(Boolean(args.refresh), typeof args.section === 'string' && args.section.trim() ? args.section.trim() : null);

    case 'studio_get_status': {
      const state = storage.getState();
      // o job inteiro tem ~1 KB (caminhos, tempos por fase, logs): aqui vai o que diz em que pé está; o resto em render_get_status
      const jobLine = j => ({ id: j.id, projectId: j.projectId, kind: j.kind, status: j.status, progress: j.progress, step: j.step, range: j.range || undefined, outputName: j.outputName || undefined, error: j.error || undefined, createdAt: j.createdAt, completedAt: j.completedAt || undefined });
      return {
        status: 'online',
        activeWorkspaceId: state.activeWorkspaceId,
        activeProjectId: state.activeProjectId,
        workspaceCount: state.workspaces.length,
        projectCount: state.projects.length,
        runningJobs: state.jobs.filter(j => ['running', 'queued'].includes(j.status)).map(jobLine),
        recentJobs: state.jobs.slice(0, 10).map(jobLine),
        connectedMcpSessions: listActiveMcpSessions(),
        pendingApprovals: state.pendingApprovals.filter(a => a.status === 'pending'),
        recentAuditLog: state.auditLog.slice(0, 12)
      };
    }

    case 'workspace_list':
      return { workspaces: storage.listWorkspaces() };

    case 'workspace_create': {
      const ws = storage.createWorkspace(args);
      storage.recordAudit({ client: clientName, transport, tool: toolName, summary: `Workspace "${ws.name}" criado` });
      return { ok: true, workspace: ws };
    }

    case 'project_list':
      return { projects: storage.listProjects(args) };

    case 'project_create': {
      const project = storage.createProject(args);
      const timeline = timelineEngine.getTimeline(project.id);
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: project.id,
        revisionAfter: timeline.revision,
        summary: `Projeto "${project.title}" (${project.id}) criado`
      });
      return { ok: true, project, timelineRevision: timeline.revision };
    }

    case 'project_get': {
      const project = storage.getProject(args.projectId);
      if (!project) throw new Error(`Projeto não encontrado: ${args.projectId}`);
      const timeline = timelineEngine.getTimeline(project.id);
      const medias = await mediaService.listMedia(project.id);
      const compositions = motionService.listCompositions(project.id);
      const jobs = renderService.listJobs(project.id).slice(0, 10);
      return {
        project,
        mediaCount: medias.length,
        medias,
        timelineSummary: {
          revision: timeline.revision,
          duration: timeline.duration,
          aspectRatio: timeline.settings.aspectRatio,
          resolution: timeline.settings.resolution,
          fps: timeline.settings.fps,
          trackCount: timeline.tracks.length,
          clipCount: timeline.clips.length,
          markerCount: timeline.markers.length
        },
        compositionsCount: compositions.length,
        recentJobs: jobs
      };
    }

    case 'project_update': {
      const project = storage.updateProject(args.projectId, args);
      if (args.format || args.resolution || args.fps) {
        timelineEngine.applyOperations(
          project.id,
          [{ type: 'setSettings', aspectRatio: args.format, resolution: args.resolution, fps: args.fps }],
          { client: clientName, transport, tool: toolName, summary: 'Configurações de formato sincronizadas' }
        );
      }
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: project.id,
        summary: `Projeto "${project.title}" atualizado`
      });
      return { ok: true, project };
    }

    case 'project_get_editor_context': {
      // o que o usuário aponta: o "agora" do editor e as referências que ele colou no chat
      const { editorFocus } = require('../../core/agent/editor-focus');
      const refs = editorFocus.parseRefs([].concat(args.ref || [], args.refs || []).join(' ')).slice(0, 12);
      const live = editorFocus.live();
      const state = storage.getState();
      const pid = args.projectId || refs[0]?.projectId || (live?.view === 'editor' && live.projectId) || state.activeProjectId || state.projects[0]?.id;
      if (!pid) throw Object.assign(new Error('Nenhum projeto ativo encontrado'), { code: 'NO_ACTIVE_PROJECT', agentHint: 'project_list mostra os projetos; project_create começa um novo.' });
      const project = storage.getProject(pid);
      if (!project) throw Object.assign(new Error(`Projeto "${pid}" não encontrado`), { status: 404, code: 'NOT_FOUND' });
      const timeline = timelineEngine.getTimeline(pid);
      let script = null;
      try {
        const linked = require('../../core/project/organizer').listScripts({ projectId: pid })[0];
        if (linked) script = { id: linked.id, title: linked.title, estimatedSeconds: linked.estimatedSeconds, targetSeconds: linked.targetSeconds || null, folder: linked.folderName || null, read: 'script_documents get (texto, seções e briefing da pasta) · takes (o que já foi gravado de cada fala)' };
      } catch {}
      return {
        project: { id: project.id, title: project.title, workspaceId: project.workspaceId, stage: project.stage, format: project.format },
        revision: timeline.revision, duration: timeline.duration,
        now: editorFocus.now(pid),
        ...(refs.length ? { refs: refs.map(r => editorFocus.resolveRef(r)) } : (args.ref || args.refs) ? { refs: [], refNote: 'Nenhuma referência phanes:… encontrada no texto.' } : {}),
        script,
        brand: require('../../core/project/brand-kits').brandKits.summary(timeline),
        ...(timeline.template && !timeline.template.filled ? { template: { name: timeline.template.name, waiting: 'A gravação ainda não entrou: importe e use project action=template-fill' } } : {}),
        recent: timelineEngine.getHistory(pid).slice(0, 6).map(h => ({ revision: h.revision, at: h.savedAt || h.at, summary: h.summary, ...(h.by?.agent ? { byAgent: true } : {}) }))
      };
    }

    case 'project_sequences': {
      const sequences = require('../../core/timeline/sequences');
      if (args.action !== 'list') authorizeToolCall('timeline_apply_operations', context.scopes);
      const need = () => { if (!args.sequenceId) throw Object.assign(new Error(`sequenceId é obrigatório em ${args.action}`), { code: 'INVALID_ARGUMENTS' }); return args.sequenceId; };
      switch (args.action) {
        case 'list': return sequences.list(args.projectId);
        case 'create': return sequences.create(args.projectId, { name: args.name, from: args.from, aspectRatio: args.aspectRatio, resolution: args.resolution, activate: args.activate, client: clientName });
        case 'open': return sequences.activate(args.projectId, need());
        case 'rename': return sequences.rename(args.projectId, need(), args.name);
        case 'remove': return sequences.remove(args.projectId, need());
        default: throw Object.assign(new Error('Ação desconhecida em project_sequences'), { code: 'INVALID_ACTION' });
      }
    }

    case 'clip_presets': {
      const { clipPresets } = require('../../core/timeline/clip-presets');
      if (args.action === 'list') return { presets: clipPresets.list() };
      authorizeToolCall('timeline_apply_operations', context.scopes);
      if (args.action === 'save') {
        if (!args.projectId || !args.clipId) throw Object.assign(new Error('projectId e clipId são obrigatórios em save'), { code: 'INVALID_ARGUMENTS' });
        const clip = require('../../core').timelineEngine.getTimeline(args.projectId).clips.find(c => c.id === args.clipId);
        if (!clip) throw Object.assign(new Error(`Clipe não encontrado: ${args.clipId}`), { code: 'CLIP_NOT_FOUND' });
        const kind = clip.type === 'text' || clip.type === 'caption' ? 'text' : clip.type === 'audio' ? 'audio' : clip.type === 'graphic' ? 'graphic' : 'video';
        return { preset: clipPresets.save({ name: args.name, kind, src: clip, groups: args.groups }) };
      }
      if (args.action === 'remove') return clipPresets.remove(args.presetId);
      throw Object.assign(new Error('Ação desconhecida em clip_presets'), { code: 'INVALID_ACTION' });
    }

    case 'brand_kits': {
      const { brandKits } = require('../../core/project/brand-kits');
      if (['save', 'logo', 'apply'].includes(args.action)) authorizeToolCall('timeline_apply_operations', context.scopes);
      switch (args.action) {
        case 'list': return brandKits.list();
        case 'get': return brandKits.get(args.kitId);
        case 'save': return brandKits.save({ id: args.kitId, name: args.name, colors: args.colors, fonts: args.fonts, captions: args.captions, titles: args.titles, logoPlacement: args.logoPlacement, logoOnVideos: args.logoOnVideos, isDefault: args.isDefault });
        case 'logo': return brandKits.setLogo(args.kitId, { sourcePath: args.logoPath });
        case 'apply': {
          if (!args.projectId) throw Object.assign(new Error('projectId é obrigatório em apply'), { code: 'INVALID_ARGUMENTS' });
          return brandKits.applyToProject(args.projectId, args.kitId || null, { restyle: args.restyle !== false, logo: args.logo !== false, expectedRevision: args.expectedRevision, client: clientName, transport });
        }
        default: throw Object.assign(new Error('Ação desconhecida em brand_kits'), { code: 'INVALID_ACTION' });
      }
    }

    case 'project_templates': {
      const { projectTemplates } = require('../../core/project/project-templates');
      if (['save', 'create', 'fill', 'delete'].includes(args.action)) authorizeToolCall('timeline_apply_operations', context.scopes);
      switch (args.action) {
        case 'list': return projectTemplates.list();
        case 'inspect': return projectTemplates.inspect(args.projectId);
        case 'save': return projectTemplates.save(args.projectId, { name: args.name, contentMedia: args.contentMedia, id: args.templateId });
        case 'create': return projectTemplates.create(args.templateId, { title: args.title });
        case 'fill': return projectTemplates.fill(args.projectId, args.mediaNames, { client: clientName, transport, expectedRevision: args.expectedRevision });
        case 'delete': return projectTemplates.remove(args.templateId);
        default: throw Object.assign(new Error('Ação desconhecida em project_templates'), { code: 'INVALID_ACTION' });
      }
    }

    case 'project_set_editor_context': {
      const updated = storage.setEditorContext(args.projectId, { ...args, updatedBy: clientName });
      return { ok: true, editorContext: timelineEngine.getSelectionContext(updated.projectId) };
    }

    case 'project_duplicate': {
      const copy = await storage.duplicateProjectAsync(args.projectId, { title: args.title });
      try { await mediaService.listMedia(copy.id); } catch {}
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: copy.id,
        summary: `Projeto duplicado para "${copy.title}" (${copy.id})`
      });
      return { ok: true, project: copy };
    }

    case 'project_formats': {
      const { formatVersions } = require('../../core/production/format-versions');
      if (args.action === 'create') {
        const started = formatVersions.start(args.projectId, args.formats);
        storage.recordAudit({ client: clientName, transport, tool: toolName, projectId: args.projectId, summary: `Versões em ${started.queue.join(', ')}` });
        return args.wait === true ? formatVersions.wait(args.projectId) : started;
      }
      return formatVersions.status(args.projectId);
    }

    case 'project_delete': {
      if (args.confirm !== true) {
        throw Object.assign(new Error('Operação destrutiva bloqueada: informe confirm: true explicitamente para excluir o projeto.'), {
          code: 'CONFIRMATION_REQUIRED'
        });
      }
      const removed = storage.deleteProject(args.projectId, {
        deleteFiles: args.deleteFiles !== false,
        createBackup: args.createBackup !== false
      });
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Projeto ${args.projectId} excluído (backup=${args.createBackup !== false})`
      });
      return { ok: true, removed };
    }

    case 'project_inspect_integrity': {
      const report = migrationService.getProjectIntegrityReport(storage, args.projectId);
      const snapRes = backupRecoveryService.listSnapshots(args.projectId);
      const snapshots = Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : (Array.isArray(snapRes) ? snapRes : []);
      const recovery = backupRecoveryService.getSystemRecoveryReport();
      return {
        ...report,
        snapshotCount: snapshots.length,
        latestSnapshot: snapshots[0] || null,
        systemRecovery: recovery
      };
    }

    case 'project_create_snapshot': {
      const res = backupRecoveryService.createSnapshot(args.projectId, {
        label: args.label,
        kind: args.kind || 'manual',
        createdBy: clientName
      });
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Snapshot ${res.snapshotId || res.snapshot?.id} criado`
      });
      return res;
    }

    case 'project_list_snapshots': {
      const snapRes = backupRecoveryService.listSnapshots(args.projectId);
      return {
        ok: true,
        projectId: snapRes?.projectId || args.projectId,
        snapshots: Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : [],
        revisions: Array.isArray(snapRes?.revisions) ? snapRes.revisions : []
      };
    }

    case 'project_restore_snapshot': {
      if (args.confirm !== true) {
        throw Object.assign(new Error('Restauração de snapshot requer confirm: true explicitamente.'), {
          code: 'CONFIRMATION_REQUIRED'
        });
      }
      const res = backupRecoveryService.restoreSnapshot(args.projectId, args.snapshotId, {
        createSafetySnapshot: args.createSafetySnapshot !== false,
        client: clientName
      });
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Snapshot ${args.snapshotId} restaurado`
      });
      return res;
    }

    case 'project_export_package': {
      const res = await projectPackageService.exportProjectPackageAsync(args.projectId, {
        mode: args.mode || 'full',
        outputPath: args.outputPath,
        overwrite: Boolean(args.overwrite),
        excludeRestricted: Boolean(args.excludeRestricted),
        includePrivateVoiceReferences: args.includePrivateVoiceReferences === true,
        client: clientName
      });
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Pacote portátil (${res.mode}) exportado para ${res.outputPath || res.packagePath}`
      });
      return res;
    }

    case 'project_import_package': {
      if ((args.conflictPolicy === 'replace_existing' || args.conflictPolicy === 'replace') && args.confirmReplace !== true) {
        throw Object.assign(new Error('Substituir um projeto existente durante importação exige confirmReplace: true.'), {
          statusCode: 400,
          code: 'CONFIRMATION_REQUIRED'
        });
      }
      const res = await projectPackageService.importProjectPackageAsync(args.packagePath, {
        conflictPolicy: args.conflictPolicy || 'new_project',
        confirmReplace: Boolean(args.confirmReplace),
        customTitle: args.customTitle,
        searchMediaDirectory: args.searchMediaDirectory,
        client: clientName
      });
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: res.project?.id,
        summary: `Pacote importado como "${res.project?.title}" (${res.project?.id})`
      });
      return res;
    }

    // 2. Mídia e análise
    case 'media_import': {
      const res = await mediaService.importLocalMedia(args.projectId, args.filePath, args);
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Mídia importada: ${res.media.name}`
      });
      return res;
    }

    case 'media_list':
      return {
        projectId: args.projectId,
        medias: await mediaService.listMedia(args.projectId)
      };

    case 'media_get_info':
      return await mediaService.getMediaInfo(args.projectId, args.mediaName || args.mediaId);

    case 'media_analyze': {
      const res = await mediaService.analyzeMedia(args.projectId, args.mediaName || args.mediaId || null, args);
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Análise audiovisual concluída (${res.analyzedCount} arquivo(s))`
      });
      return res;
    }

    case 'media_transcribe': {
      const res = await mediaService.transcribeMedia(args.projectId, args.mediaName || args.mediaId || null, args);
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Transcrição processada (${res.filesTranscribed} arquivo(s))`
      });
      return res;
    }

    case 'media_detect_silences':
      return await mediaService.detectSilences(args.projectId, args.mediaName || args.mediaId, args);

    case 'media_detect_scenes':
      return await mediaService.detectScenes(args.projectId, args.mediaName || args.mediaId, args);

    case 'media_get_storyboard':
      return await mediaService.generateStoryboard(args.projectId, args.mediaName || args.mediaId, args);

    case 'media_search_segments':
      return await mediaService.searchSegments(args.projectId, args.query || '', args);

    case 'media_extract_segment': {
      const res = await mediaService.extractSegment(args.projectId, args);
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Segmento extraído: ${res.extractedMediaName}`
      });
      return res;
    }

    case 'media_relink': {
      if (args.scanOnly) {
        return migrationService.scanRelinkCandidatesAsync(storage, args.projectId, {
          searchDirectory: args.searchDirectory
        });
      }
      const res = await migrationService.relinkProjectMediaAsync(storage, args.projectId, {
        assetId: args.assetId,
        mediaName: args.mediaName,
        newPath: args.newPath,
        searchDirectory: args.searchDirectory,
        mappings: args.mappings,
        allowAmbiguous: Boolean(args.allowAmbiguous)
      });
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        projectId: args.projectId,
        summary: `Reconexão de mídia: ${res.relinked?.length || 0} reconectada(s)`
      });
      return res;
    }

    case 'storage_get_usage':
      return await dependencyManager.getStorageUsage();

    case 'studio_addons': {
      const addons = require('../../core/addons');
      const id = args.addon;
      if (args.action === 'status' || !args.action) return id ? addons.addonStatus(id) : addons.addonStatus();
      if (!id) throw Object.assign(new Error('Informe addon (stems | cutout | faces).'), { code: 'INVALID_ARGUMENT' });
      if (args.action === 'install') return addons.installAddon(id, { confirm: args.confirm === true });
      if (args.action === 'cancel') return addons.cancelAddon(id);
      if (args.action === 'remove') return addons.removeAddon(id, { confirm: args.confirm === true });
      throw Object.assign(new Error(`Ação desconhecida: ${args.action}`), { code: 'INVALID_ARGUMENT' });
    }

    case 'storage_cleanup': {
      const activeIds = new Set();
      for (const job of renderService.listJobs()) {
        if (['running', 'queued'].includes(job.status) && job.projectId) activeIds.add(job.projectId);
      }
      if (captionService?.jobs) {
        for (const job of captionService.jobs.values()) {
          if (job.status === 'running' && job.projectId) activeIds.add(job.projectId);
        }
      }
      if (mediaIntelligenceService?.jobs) {
        for (const entry of mediaIntelligenceService.jobs.values()) {
          if (entry?.job?.status === 'running' && entry.job.projectId) activeIds.add(entry.job.projectId);
        }
      }
      const opts = {
        categories: args.categories,
        projectIds: args.projectIds,
        confirmExports: Boolean(args.confirmExports),
        confirmBackups: Boolean(args.confirmBackups),
        activeProjectIds: [...activeIds]
      };
      if (args.dryRun !== false) {
        return await dependencyManager.previewStorageCleanup(opts);
      }
      if (args.confirm !== true) {
        throw Object.assign(new Error('Executar limpeza real de armazenamento requer dryRun: false e confirm: true explicitamente.'), {
          code: 'CONFIRMATION_REQUIRED'
        });
      }
      const res = await dependencyManager.executeStorageCleanup(opts);
      storage.recordAudit({
        client: clientName,
        transport,
        tool: toolName,
        summary: `Limpeza de armazenamento: ${res.bytesFreed ?? res.freedBytes ?? 0} bytes liberados`
      });
      return res;
    }

    // 3. Timeline profissional
    case 'timeline_get':
      return timelineEngine.getTimeline(args.projectId);

    case 'timeline_get_selection': {
      const customRange = (args.start !== undefined && args.end !== undefined)
        ? { start: +args.start, end: +args.end }
        : null;
      return timelineEngine.getSelectionContext(args.projectId, customRange);
    }

    case 'timeline_apply_operations':
      return timelineEngine.applyOperations(args.projectId, args.operations, {
        expectedRevision: args.expectedRevision,
        summary: args.summary,
        client: clientName,
        transport,
        tool: toolName
      });

    case 'timeline_split_clip':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'split', clipId: args.clipId, at: args.at }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_trim_clip':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'trim', clipId: args.clipId, start: args.start, inPoint: args.inPoint, duration: args.duration, speed: args.speed }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_move_clip':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'move', clipId: args.clipId, start: args.start, trackId: args.trackId }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_add_track':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'addTrack', trackId: args.trackId, name: args.name, trackType: args.trackType, role: args.role, volume: args.volume }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_add_media':
      return timelineEngine.applyOperations(
        args.projectId,
        [
          {
            type: 'addMedia',
            mediaName: args.mediaName,
            trackId: args.trackId || 'v1',
            start: args.start,
            inPoint: args.inPoint ?? 0,
            duration: args.duration,
            label: args.label,
            volume: args.volume,
            transform: args.transform,
            transition: args.transition
          }
        ],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_set_transform':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'setTransform', ...args }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_set_transition':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'setTransition', clipId: args.clipId, transitionType: args.transitionType, duration: args.duration, side: args.side }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_add_captions':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'addCaptions', trackId: args.trackId || 'cap1', stylePreset: args.stylePreset, replaceExisting: args.replaceExisting, captions: args.captions }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_add_marker':
      return timelineEngine.applyOperations(
        args.projectId,
        [{ type: 'addMarker', time: args.time, duration: args.duration, label: args.label, color: args.color, category: args.category }],
        { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName }
      );

    case 'timeline_get_history':
      return {
        projectId: args.projectId,
        revisions: timelineEngine.getHistory(args.projectId)
      };

    case 'timeline_restore_revision':
      return timelineEngine.restoreRevision(args.projectId, args.targetRevision, {
        expectedRevision: args.expectedRevision,
        client: clientName,
        transport
      });

    case 'timeline_compare_revisions':
      return timelineEngine.compareRevisions(args.projectId, args.fromRevision, args.toRevision || 'current');

    // 4. Motion graphics
    case 'motion_list_templates':
      return motionService.listTemplates();

    case 'motion_create_composition':
      return await motionService.createComposition(args.projectId, { ...args, client: clientName });

    case 'motion_update_composition':
      return await motionService.updateComposition(args.projectId, args.compositionId, { ...args, client: clientName });

    case 'motion_render_composition':
      return await motionService.renderComposition(args.projectId, args.compositionId, args);

    case 'motion_attach_to_timeline':
      return await motionService.attachToTimeline(args.projectId, { ...args, client: clientName });

    // 5. Áudio
    case 'audio_analyze':
      return await audioService.analyzeAudio(args.projectId, args.mediaName || args.mediaId);

    case 'audio_detect_beats':
      return await audioService.detectBeats(args.projectId, args.mediaName || args.mediaId, { ...args, client: clientName });

    case 'audio_add_track':
      return audioService.addAudioTrack(args.projectId, { ...args, client: clientName });

    case 'audio_set_volume':
      return audioService.setVolume(args.projectId, { ...args, client: clientName });

    case 'audio_apply_fades':
      return audioService.applyFades(args.projectId, { ...args, client: clientName });

    case 'audio_configure_ducking':
      return audioService.configureDucking(args.projectId, {
        ...args,
        mode: args.mode,
        carveFreqHz: args.carveFreqHz,
        carveQ: args.carveQ,
        carveDb: args.carveDb,
        client: clientName
      });

    case 'audio_mix_project':
      return await audioService.mixProjectAudioSummary(args.projectId, { ...args, client: clientName });

    // 6. Renderização e revisão
    case 'render_preview': {
      const { job, completionPromise } = renderService.enqueueRenderJob(args.projectId, {
        ...args,
        mode: 'preview',
        resolution: '720p',
        client: clientName
      });
      if (args.waitForCompletion) {
        const finished = await completionPromise;
        return { ok: true, job: finished, downloadUrl: `/api/outputs/file?job=${encodeURIComponent(finished.id)}` };
      }
      return { ok: true, job, statusTool: 'render_get_status' };
    }

    case 'render_export': {
      const { job, completionPromise } = renderService.enqueueRenderJob(args.projectId, {
        ...args,
        mode: 'export',
        resolution: args.resolution || '1080p',
        client: clientName
      });
      if (args.waitForCompletion) {
        const finished = await completionPromise;
        return { ok: true, job: finished, downloadUrl: `/api/outputs/file?job=${encodeURIComponent(finished.id)}` };
      }
      return { ok: true, job, statusTool: 'render_get_status' };
    }

    case 'render_get_status': {
      if (args.jobId) {
        const job = renderService.getJob(args.jobId);
        if (!job) throw new Error(`Job não encontrado: ${args.jobId}`);
        return { job };
      }
      return { jobs: renderService.listJobs(args.projectId || null) };
    }

    case 'render_cancel':
      return { ok: true, job: renderService.cancelJob(args.jobId) };

    case 'qa_analyze_project':
      return await qaService.analyzeProject(args.projectId);

    case 'qa_analyze_export':
      return await qaService.analyzeExport(args.projectId, args.exportFileName || null);

    case 'qa_get_report':
      return await qaService.getReport(args.projectId);

    // 7. Publicação
    case 'publish_prepare_package':
      return await publishAdapter.preparePackage(args.projectId, { ...args, client: clientName });

    case 'publish_get_status':
      return publishAdapter.getStatus(args.projectId);

    default: {
      const result = await executeEditorTool(toolName, args, { clientName, transport });
      if (result !== undefined) return result;
      throw new Error(`Ferramenta MCP não reconhecida: "${toolName}"`);
    }
  }
}

// O core (fluxos profissionais de skill-execution) chama ferramentas por este registro, sem importar src/mcp.
require('../../core/tool-dispatch').registerToolDispatcher({ execute: executeMcpTool, authorize: authorizeToolCall });

module.exports = {
  TOOL_DEFINITIONS,
  executeMcpTool
};
