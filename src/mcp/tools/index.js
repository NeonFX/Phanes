'use strict';

const {
  storage,
  timelineEngine,
  mediaService,
  audioService,
  motionService,
  renderService,
  qaService,
  obsAdapter,
  robloxAdapter,
  publishAdapter
} = require('../../core');
const { getStudioCapabilities } = require('../capabilities');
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
  const log = (ok, extra) => {
    if (!args || typeof args.projectId !== 'string') return;
    try {
      productionService.logActivity(args.projectId, {
        client: context.clientName || 'mcp-client', transport: context.transport || 'mcp', tool: toolName, ok,
        readOnly: (TOOL_REQUIRED_SCOPE[toolName] || 'read') === 'read' || undefined, ms: Date.now() - started, ...extra
      });
    } catch {}
  };
  try {
    const result = await runMcpTool(toolName, args, context);
    log(true, { revision: result?.revision && typeof result.revision === 'string' ? result.revision : undefined, summary: describeResult(result) });
    return result;
  } catch (err) {
    log(false, { error: String(err.message || err).slice(0, 300) });
    throw err;
  }
}

async function runMcpTool(toolName, args = {}, context = {}) {
  const clientName = context.clientName || 'mcp-client';
  const transport = context.transport || 'mcp';
  authorizeToolCall(toolName, context.scopes);

  const produced = await executeProductionTool(toolName, args, { clientName, transport });
  if (produced !== undefined) return produced;

  switch (toolName) {
    // 1. Sistema e projetos
    case 'studio_get_capabilities':
      return getStudioCapabilities(Boolean(args.refresh));

    case 'studio_get_status': {
      const state = storage.getState();
      return {
        status: 'online',
        activeWorkspaceId: state.activeWorkspaceId,
        activeProjectId: state.activeProjectId,
        workspaceCount: state.workspaces.length,
        projectCount: state.projects.length,
        runningJobs: state.jobs.filter(j => ['running', 'queued'].includes(j.status)),
        recentJobs: state.jobs.slice(0, 10),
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
      const state = storage.getState();
      const pid = args.projectId || state.activeProjectId || state.projects[0]?.id;
      if (!pid) throw new Error('Nenhum projeto ativo encontrado');
      const project = storage.getProject(pid);
      const selectionContext = timelineEngine.getSelectionContext(pid);
      return {
        project: project ? { id: project.id, title: project.title, workspaceId: project.workspaceId, stage: project.stage, format: project.format } : null,
        editorContext: selectionContext
      };
    }

    case 'project_set_editor_context': {
      const updated = storage.setEditorContext(args.projectId, { ...args, updatedBy: clientName });
      return { ok: true, editorContext: timelineEngine.getSelectionContext(updated.projectId) };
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
      return audioService.configureDucking(args.projectId, { ...args, client: clientName });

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

    // 7. Captação e publicação
    case 'capture_get_capabilities':
      return {
        obs: await obsAdapter.getStatus(),
        robloxDeepCore: robloxAdapter.getCapabilities()
      };

    case 'obs_get_status':
      return await obsAdapter.getStatus();

    case 'obs_list_scenes': {
      if (args.sceneName) {
        await obsAdapter.setCurrentScene(args.sceneName);
      }
      return await obsAdapter.listScenes();
    }

    case 'obs_start_recording':
      return await obsAdapter.startRecording(args.projectId || null);

    case 'obs_stop_recording':
      return await obsAdapter.stopRecording(args.projectId || null, args.importToProject !== false);

    case 'roblox_generate_cinematic':
      return await robloxAdapter.saveCinematicPackage(args.projectId, args);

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

module.exports = {
  TOOL_DEFINITIONS,
  executeMcpTool
};
