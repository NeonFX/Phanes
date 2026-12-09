'use strict';
// Estado, workspaces e projetos: tudo em /api/projects e /api/projects/:id.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const {
  storage,
  timelineEngine,
  mediaService,
  motionService,
  renderService,
  qaService,
  mediaIntelligenceService,
  productionService,
  creativePlanService,
  backupRecoveryService,
  projectPackageService,
  publishAdapter
} = require('../../core');
const { uid, safeId } = require('../../core/lib/ids');
const { migrationService } = require('../../core/project/migration-service');
const { captionService } = require('../../core/speech/caption-service');
const { trackingService } = require('../../core/vision/tracking-service');
const { executeMcpTool } = require('../../mcp/tools');
const { editorProjectSummary } = require('../project-summary');
const { sendJson, sendError, readJsonBody, brandRoute, streamFileWithRange, NEXT } = require('../respond');
const { getActiveDesktopJobs, buildRenderEnqueueOptions } = require('../jobs');

/**
 * O que aconteceu com o projeto enquanto o app estava fechado e o usuário precisa saber ao abrir: timeline restaurada
 * de uma cópia e exportações que uma queda interrompeu. Cada aviso some quando o editor confirma que mostrou.
 */
function projectNotices(projectId) {
  const notices = [];
  try {
    const rec = timelineEngine.recoveryNotice(projectId);
    if (rec) notices.push({ id: `recovery:${rec.at}`, kind: 'timeline-recovered', message: rec.message, at: rec.at });
  } catch {}
  try {
    for (const job of renderService.pendingInterruptedExports(projectId)) {
      const name = job.targetFileName && job.isCustomOutputTarget ? `de "${job.targetFileName}" ` : '';
      notices.push({ id: `export:${job.id}`, kind: 'export-interrupted', jobId: job.id, at: job.completedAt || job.updatedAt, message: `A exportação ${name}não terminou: o app fechou no meio. Nenhum arquivo pela metade ficou na pasta de destino.` });
    }
  } catch {}
  return notices;
}

function acknowledgeProjectNotices(projectId, ids = []) {
  const list = Array.isArray(ids) ? ids.map(String) : [];
  if (list.some(id => id.startsWith('recovery:'))) timelineEngine.recoveryNotice(projectId, { clear: true });
  const jobIds = list.filter(id => id.startsWith('export:')).map(id => id.slice(7));
  const mine = new Set(renderService.pendingInterruptedExports(projectId).map(j => j.id));
  renderService.markInterruptedSeen(jobIds.filter(id => mine.has(id)));
  return { ok: true, pending: projectNotices(projectId).length };
}

async function handle({ req, res, url, pathname }) {
  // Sincronização de Estado Geral, Workspaces e Projetos
  if (pathname === '/api/state' && req.method === 'GET') {
    return sendJson(res, 200, storage.getState());
  }

  if (pathname === '/api/state/import-legacy' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = storage.importLegacyBrowserData(body, { preserveExisting: Boolean(body.preserveExisting) });
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/workspaces' && req.method === 'GET') {
    return sendJson(res, 200, { workspaces: storage.listWorkspaces(), activeWorkspaceId: storage.getState().activeWorkspaceId });
  }

  if (pathname === '/api/workspaces' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const ws = storage.createWorkspace(body);
    return sendJson(res, 201, { workspace: ws });
  }

  if (pathname === '/api/projects' && req.method === 'GET') {
    const projects = storage.listProjects({
      workspaceId: url.searchParams.get('workspaceId') || undefined,
      stage: url.searchParams.get('stage') || undefined,
      type: url.searchParams.get('type') || undefined,
      search: url.searchParams.get('search') || undefined
    });
    return sendJson(res, 200, { projects });
  }

  if (pathname === '/api/projects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const project = storage.createProject(body);
    const timeline = timelineEngine.getTimeline(project.id);
    return sendJson(res, 201, { project, timeline });
  }

  const projectRouteMatch = /^\/api\/projects\/([\w.-]+)(?:\/([\w-]+))?(?:\/([\w.-]+))?(?:\/([\w-]+))?$/.exec(pathname);
  if (projectRouteMatch) {
    const [, projectId, sub1, sub2, sub3] = projectRouteMatch;

    if (!sub1) {
      if (req.method === 'GET') {
        let project = storage.getProject(projectId);
        if (!project) return sendError(res, 404, 'Projeto não encontrado');
        if (url.searchParams.get('open') === '1' || url.searchParams.get('touch') === '1') {
          try { project = storage.touchProjectOpened(projectId); } catch {}
        }
        const timeline = timelineEngine.getTimeline(projectId);
        const rawMedias = await mediaService.listMedia(projectId);
        const medias = migrationService.augmentProjectMediasWithMissing(storage, projectId, rawMedias, timeline);
        const compositions = motionService.listCompositions(projectId);
        const editorContext = timelineEngine.getSelectionContext(projectId);
        return sendJson(res, 200, {
          project,
          summary: editorProjectSummary(project),
          timeline,
          medias,
          compositions,
          editorContext,
          notices: projectNotices(projectId)
        });
      }
      if (req.method === 'PATCH' || req.method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = storage.updateProject(projectId, body);
        if (body.format || body.resolution || body.fps) {
          try {
            timelineEngine.applyOperations(
              updated.id,
              [{ type: 'setSettings', aspectRatio: body.format, resolution: body.resolution, fps: body.fps }],
              { client: 'web-ui', transport: 'rest-api', summary: 'Configurações de formato sincronizadas' }
            );
          } catch {}
        }
        return sendJson(res, 200, { ok: true, project: updated, summary: editorProjectSummary(updated) });
      }
      if (req.method === 'DELETE') {
        const activeForProject = getActiveDesktopJobs().filter(j => j.projectId === projectId);
        if (activeForProject.length) {
          return sendError(res, 409, 'Há uma renderização, legenda ou análise em andamento neste projeto. Aguarde ou cancele antes de excluir.', {
            code: 'ACTIVE_PROJECT_JOBS',
            jobs: activeForProject
          });
        }
        let body = {};
        try { body = await readJsonBody(req); } catch {}
        const createBackup = body.createBackup !== undefined
          ? Boolean(body.createBackup)
          : url.searchParams.get('createBackup') !== '0';
        const deleteFiles = body.deleteFiles !== undefined
          ? Boolean(body.deleteFiles)
          : url.searchParams.get('deleteFiles') !== '0';
        const removed = storage.deleteProject(projectId, { deleteFiles, createBackup });
        return sendJson(res, 200, { ok: true, removed });
      }
    }

    if (sub1 === 'pin' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const updated = storage.togglePinProject(projectId, body.pinned);
      return sendJson(res, 200, { ok: true, project: updated, summary: editorProjectSummary(updated) });
    }

    if (sub1 === 'thumbnail' && req.method === 'GET') {
      const project = storage.getProject(projectId);
      if (!project) return sendError(res, 404, 'Projeto não encontrado');
      const paths = storage.projectPaths(projectId);
      const thumbsDir = paths.thumbs || path.join(paths.proxies, 'thumbs');
      const explicitName = project.thumbnailAsset ? path.basename(String(project.thumbnailAsset)) : '';
      const explicitPoster = explicitName ? path.join(thumbsDir, explicitName) : null;
      if (explicitPoster && fs.existsSync(explicitPoster)) {
        return await streamFileWithRange(req, res, explicitPoster, explicitName);
      }
      let tl = null;
      try { tl = timelineEngine.getTimeline(projectId); } catch {}
      const posterPath = path.join(thumbsDir, 'project-poster.jpg');
      const markerPath = path.join(thumbsDir, 'project-poster.rev');
      const currentRev = String(tl?.revision || project.updatedAt || '1');
      let cachedRev = '';
      try { cachedRev = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').trim() : ''; } catch {}
      if (fs.existsSync(posterPath) && cachedRev === currentRev) {
        return await streamFileWithRange(req, res, posterPath, 'project-poster.jpg');
      }
      if (tl && Array.isArray(tl.clips) && tl.clips.length > 0) {
        try {
          const integrity = migrationService.getProjectIntegrityReport(storage, projectId);
          if ((integrity?.missingInTimelineCount || 0) === 0) {
            const trackType = new Map((tl.tracks || []).map(t => [t.id, t.type]));
            const firstVisual = tl.clips
              .filter(c => !c.disabled && trackType.get(c.trackId) !== 'audio' && c.type !== 'audio')
              .sort((a, b) => (a.start || 0) - (b.start || 0))[0];
            const sampleTime = firstVisual
              ? (Number(firstVisual.start) || 0) + Math.min(1, (Number(firstVisual.duration) || 0) * 0.25)
              : Math.min(1, (tl.duration || 0) / 2);
            const still = await renderService.renderStill(projectId, sampleTime, {
              width: 480,
              format: 'jpeg'
            });
            fs.mkdirSync(thumbsDir, { recursive: true });
            fs.writeFileSync(posterPath, still.buffer);
            fs.writeFileSync(markerPath, currentRev, 'utf8');
            res.writeHead(200, { 'content-type': still.mime, 'content-length': still.buffer.length, 'cache-control': 'no-store' });
            return res.end(still.buffer);
          }
        } catch {}
      }
      if (fs.existsSync(posterPath)) {
        return await streamFileWithRange(req, res, posterPath, 'project-poster.jpg');
      }
      // Projeto com mídia importada mas ainda sem clipes na timeline: reaproveita a primeira miniatura gerada.
      try {
        if (fs.existsSync(thumbsDir)) {
          const fallbackThumb = fs.readdirSync(thumbsDir)
            .find(f => /\.(jpe?g|png|webp)$/i.test(f) && !f.endsWith('.strip.jpg') && f !== 'project-poster.jpg');
          if (fallbackThumb) {
            return await streamFileWithRange(req, res, path.join(thumbsDir, fallbackThumb), fallbackThumb);
          }
        }
      } catch {}
      return sendError(res, 404, 'Miniatura indisponível');
    }

    if (sub1 === 'integrity' && req.method === 'GET') {
      return sendJson(res, 200, migrationService.getProjectIntegrityReport(storage, projectId));
    }

    if (sub1 === 'snapshots') {
      if (!sub2 && req.method === 'GET') {
        const snapRes = backupRecoveryService.listSnapshots(projectId);
        return sendJson(res, 200, {
          ok: true,
          projectId: snapRes?.projectId || projectId,
          snapshots: Array.isArray(snapRes?.snapshots) ? snapRes.snapshots : [],
          revisions: Array.isArray(snapRes?.revisions) ? snapRes.revisions : []
        });
      }
      if (!sub2 && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = backupRecoveryService.createSnapshot(projectId, {
          label: body.label,
          kind: body.kind || 'manual',
          createdBy: body.client || 'web-ui'
        });
        return sendJson(res, 201, result);
      }
      if (sub2 && sub3 === 'restore' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = backupRecoveryService.restoreSnapshot(projectId, sub2, {
          createSafetySnapshot: body.createSafetySnapshot !== false,
          client: body.client || 'web-ui'
        });
        const project = storage.getProject(projectId);
        return sendJson(res, 200, {
          ...result,
          summary: project ? editorProjectSummary(project) : null
        });
      }
      if (sub2 && !sub3 && req.method === 'DELETE') {
        return sendJson(res, 200, backupRecoveryService.deleteSnapshot(projectId, sub2));
      }
    }

    if (sub1 === 'package') {
      if (sub2 === 'estimate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, projectPackageService.estimateExportPackage(projectId, {
          mode: body.mode || 'full'
        }));
      }
      if (sub2 === 'export' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await projectPackageService.exportProjectPackageAsync(projectId, {
          includePrivateVoiceReferences: body.includePrivateVoiceReferences === true,
          mode: body.mode || 'full',
          outputPath: body.outputPath || undefined,
          overwrite: Boolean(body.overwrite),
          client: body.client || 'web-ui'
        });
        return sendJson(res, 200, result);
      }
    }

    // várias timelines por projeto: lista, cria (vazia ou cópia), abre, renomeia, reordena e exclui
    if (sub1 === 'sequences') {
      const sequences = require('../../core/timeline/sequences');
      const withTimeline = r => ({ ...r, timeline: { ...timelineEngine.getTimeline(projectId), sequence: r.active } });
      if (!sub2 && req.method === 'GET') return sendJson(res, 200, sequences.list(projectId));
      if (!sub2 && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, withTimeline(sequences.create(projectId, { name: body.name, from: body.from, aspectRatio: body.aspectRatio, resolution: body.resolution, activate: body.activate, client: body.client || 'web-ui' })));
      }
      if (sub2 === 'order' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sequences.reorder(projectId, Array.isArray(body.ids) ? body.ids : []));
      }
      if (sub2 && sub3 === 'activate' && req.method === 'POST') return sendJson(res, 200, withTimeline(sequences.activate(projectId, sub2)));
      if (sub2 && !sub3 && (req.method === 'PATCH' || req.method === 'PUT')) {
        const body = await readJsonBody(req);
        return sendJson(res, 200, sequences.rename(projectId, sub2, body.name));
      }
      if (sub2 && !sub3 && req.method === 'DELETE') return sendJson(res, 200, withTimeline(sequences.remove(projectId, sub2)));
    }

    // o editor confirma que mostrou os avisos de abertura (recuperação da timeline, exportação interrompida)
    if (sub1 === 'notices' && sub2 === 'ack' && !sub3 && req.method === 'POST') {
      if (!storage.getProject(projectId)) return sendError(res, 404, 'Projeto não encontrado');
      const body = await readJsonBody(req);
      return sendJson(res, 200, acknowledgeProjectNotices(projectId, body.ids));
    }

    if (sub1 === 'timeline') {
      // quem edita diz em qual sequência estava; se a ativa mudou, a edição é recusada (409) em vez de cair na errada
      const sequenceChanged = err => err.code === 'SEQUENCE_CHANGED' && (sendError(res, 409, err.message, { code: err.code, activeSequence: err.activeSequence }), true);
      if (!sub2 && req.method === 'GET') {
        return sendJson(res, 200, { ...timelineEngine.getTimeline(projectId), sequence: storage.projectPaths(projectId).sequence });
      }
      if ((sub2 === 'undo' || sub2 === 'redo') && req.method === 'POST') {
        const stepOpts = { client: 'web-ui', transport: 'rest-api', sequence: url.searchParams.get('sequence') || undefined };
        let result;
        try { result = sub2 === 'undo' ? timelineEngine.undo(projectId, stepOpts) : timelineEngine.redo(projectId, stepOpts); } catch (err) { if (sequenceChanged(err)) return; throw err; }
        // ?delta=1: só os clipes que mudaram (o editor emenda no que já tem)
        return sendJson(res, 200, url.searchParams.get('delta') === '1' ? timelineEngine.deltaResponse(result) : result);
      }
      if ((sub2 === 'operations' || sub2 === 'ops') && req.method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const result = timelineEngine.applyOperations(projectId, body.operations || [], {
            expectedRevision: body.expectedRevision,
            sequence: body.sequence,
            summary: body.summary,
            client: body.client || 'web-ui',
            transport: 'rest-api',
            tool: 'timeline_apply_operations'
          });
          return sendJson(res, 200, body.delta === true ? timelineEngine.deltaResponse(result) : result);
        } catch (err) {
          if (sequenceChanged(err)) return;
          if (err.code === 'REVISION_CONFLICT') {
            return sendError(res, 409, err.message, {
              code: err.code,
              expectedRevision: err.expectedRevision,
              currentRevision: err.currentRevision
            });
          }
          throw err;
        }
      }
      if (sub2 === 'history' && req.method === 'GET') {
        return sendJson(res, 200, { projectId, revisions: timelineEngine.getHistory(projectId) });
      }
      if (sub2 === 'restore' && req.method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const result = timelineEngine.restoreRevision(projectId, body.targetRevision || body.revision, {
            expectedRevision: body.expectedRevision,
            sequence: body.sequence,
            client: body.client || 'web-ui',
            transport: 'rest-api'
          });
          return sendJson(res, 200, result);
        } catch (err) {
          if (sequenceChanged(err)) return;
          if (err.code === 'REVISION_CONFLICT' || err.name === 'RevisionConflictError') {
            return sendError(res, 409, err.message, {
              code: err.code || 'REVISION_CONFLICT',
              expectedRevision: err.expectedRevision,
              currentRevision: err.currentRevision
            });
          }
          throw err;
        }
      }
      if (sub2 === 'compare' && req.method === 'GET') {
        const fromRev = url.searchParams.get('from') || 'revision-1';
        const toRev = url.searchParams.get('to') || 'current';
        return sendJson(res, 200, timelineEngine.compareRevisions(projectId, fromRev, toRev));
      }
    }

    if (sub1 === 'duplicate' && req.method === 'POST') {
      let body = {};
      try { body = await readJsonBody(req); } catch {}
      const copy = await storage.duplicateProjectAsync(projectId, { title: body.title });
      try { await mediaService.listMedia(copy.id); } catch {}
      return sendJson(res, 201, { project: editorProjectSummary(copy) });
    }

    if (sub1 === 'media' && sub2 === 'relink-scan' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await migrationService.scanRelinkCandidatesAsync(storage, projectId, {
        searchDirectory: body.searchDirectory || body.dirPath || body.directory,
        maxDepth: body.maxDepth
      });
      return sendJson(res, 200, result);
    }

    if (sub1 === 'media' && sub2 === 'relink' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await migrationService.relinkProjectMediaAsync(storage, projectId, body);
      const timeline = timelineEngine.getTimeline(projectId);
      const rawMedias = await mediaService.listMedia(projectId);
      const medias = migrationService.augmentProjectMediasWithMissing(storage, projectId, rawMedias, timeline);
      const integrity = migrationService.getProjectIntegrityReport(storage, projectId);
      return sendJson(res, 200, { ...result, medias, integrity });
    }

    if (sub1 === 'media' && sub2 === 'record-voiceover' && !sub3 && req.method === 'POST') {
      const pid = safeId(projectId);
      if (!pid || !storage.getProject(pid)) return sendError(res, 404, 'Projeto não encontrado');
      const MAX_VO_BYTES = 512 * 1024 * 1024;
      const contentLen = +req.headers['content-length'] || 0;
      if (contentLen > MAX_VO_BYTES) return sendError(res, 413, 'Gravação excede o limite de 512 MB');
      const paths = storage.projectPaths(pid);
      const tempDir = path.join(paths.temp, 'voiceover-in');
      await fsp.mkdir(tempDir, { recursive: true });
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      const ext = ctype.includes('webm') ? '.webm' : ctype.includes('ogg') ? '.ogg' : '.wav';
      const tmpFile = path.join(tempDir, `${uid('vo_up')}${ext}`);
      let receivedBytes = 0;
      const byteCounter = new Transform({
        transform(chunk, enc, cb) {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_VO_BYTES) cb(Object.assign(new Error('Gravação excede 512 MB'), { statusCode: 413, code: 'PAYLOAD_TOO_LARGE' }));
          else cb(null, chunk);
        }
      });
      try {
        await pipeline(req, byteCounter, fs.createWriteStream(tmpFile, { flags: 'wx' }));
        if (receivedBytes < 16) return sendError(res, 400, 'Payload de gravação vazio ou inválido');
        const parseBool = (v, def = false) => v === undefined || v === null || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
        const q = url.searchParams;
        const rawStart = q.get('start') ?? req.headers['x-start'];
        const start = rawStart !== undefined && rawStart !== null && rawStart !== '' && Number.isFinite(+rawStart) ? +rawStart : undefined;
        const rawName = q.get('name') ?? req.headers['x-voiceover-name'] ?? '';
        const rawDevice = q.get('deviceLabel') ?? req.headers['x-device-label'] ?? '';
        const safeDecode = s => { try { return decodeURIComponent(String(s)); } catch { return String(s); } };
        const result = await mediaService.importRecordedVoiceover(pid, { filePath: tmpFile }, {
          mimeType: ctype,
          name: q.get('name') ? String(rawName) : safeDecode(rawName),
          autoPlace: parseBool(q.get('autoPlace') ?? req.headers['x-auto-place'], false),
          trackId: String(q.get('trackId') || req.headers['x-track-id'] || 'a1'),
          start,
          deviceLabel: q.get('deviceLabel') ? String(rawDevice) : safeDecode(rawDevice),
          treatVoice: parseBool(q.get('treatVoice') ?? req.headers['x-treat-voice'], false),
          expectedRevision: q.get('expectedRevision') || req.headers['x-expected-revision'] || undefined,
          client: 'web-ui',
          transport: 'rest-api'
        });
        return sendJson(res, 201, result);
      } catch (err) {
        if (err.code === 'REVISION_CONFLICT' || err.name === 'RevisionConflictError') {
          return sendError(res, 409, err.message, { code: 'REVISION_CONFLICT', expectedRevision: err.expectedRevision, currentRevision: err.currentRevision });
        }
        throw err;
      } finally {
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
      }
    }

    if (sub1 === 'audio' && sub2 === 'denoised' && !sub3 && req.method === 'GET') {
      const pid = safeId(projectId);
      if (!pid || !storage.getProject(pid)) return sendError(res, 404, 'Projeto não encontrado');
      const mediaName = url.searchParams.get('media');
      const nrRaw = url.searchParams.get('nr');
      const nfRaw = url.searchParams.get('nf');
      if (!mediaName) return sendError(res, 400, 'Parâmetro "media" é obrigatório');
      const nrDb = nrRaw !== null && nrRaw !== '' ? Number(nrRaw) : 12;
      const noiseFloorDb = nfRaw !== null && nfRaw !== '' ? Number(nfRaw) : -50;
      if (!Number.isFinite(nrDb) || !Number.isFinite(noiseFloorDb)) return sendError(res, 400, 'Parâmetros "nr" e "nf" inválidos');
      const cached = await require('../../core/voice/voice-processing').ensureDenoisedAudio(pid, mediaName, { nrDb, noiseFloorDb });
      return await streamFileWithRange(req, res, cached.file, path.basename(cached.file));
    }

    if (sub1 === 'audio' && sub2 === 'calibrate-voice' && !sub3 && req.method === 'POST') {
      const pid = safeId(projectId);
      if (!pid || !storage.getProject(pid)) return sendError(res, 404, 'Projeto não encontrado');
      const body = await readJsonBody(req);
      const tl = timelineEngine.getTimeline(pid);
      // clipIds: vários clipes da mesma mídia (uma gravação cortada em pedaços) com uma análise só e um passo de desfazer
      const ids = Array.isArray(body.clipIds) ? body.clipIds.map(String).slice(0, 2000) : body.clipId ? [String(body.clipId)] : [];
      const clips = ids.map(id => tl.clips.find(c => c.id === id));
      const missing = ids.find((id, i) => !clips[i]);
      if (missing) return sendError(res, 404, `Clipe não encontrado: ${missing}`);
      const clip = clips[0] || null;
      const mediaName = clip?.mediaName || body.mediaName;
      if (!mediaName) return sendError(res, 400, 'Informe clipId ou mediaName para calibrar a voz');
      if (clips.some(c => c.mediaName !== mediaName)) return sendError(res, 400, 'Os clipes precisam ser da mesma mídia: a análise é de uma gravação por vez');
      const file = mediaService.resolveMediaFile(pid, mediaName);
      const vp = require('../../core/voice/voice-processing');
      const overrides = body.denoise !== undefined ? { denoise: body.denoise } : {};
      const conflict = err => sendError(res, 409, err.message, { code: 'REVISION_CONFLICT', expectedRevision: err.expectedRevision, currentRevision: err.currentRevision });
      // a revisão pedida vale agora; a análise leva segundos e editar nesse meio-tempo não pode descartá-la
      try { timelineEngine.assertRevision(pid, body.expectedRevision); }
      catch (err) { if (err.code === 'REVISION_CONFLICT') return conflict(err); throw err; }
      const analysis = await vp.analyzeAsync([file], overrides);
      const voice = { ...analysis.chain, enabled: true };
      let tlRes = null;
      let applied = clips;
      if (clip) {
        // aplica na timeline de agora, nos clipes que continuam lá com a mesma mídia
        const fresh = timelineEngine.getTimeline(pid);
        applied = clips.map(c => fresh.clips.find(x => x.id === c.id && x.mediaName === mediaName)).filter(Boolean);
        if (!applied.length) return sendError(res, 409, 'Os clipes foram removidos ou trocados durante a análise: nada foi aplicado.', { code: 'CLIPS_CHANGED' });
        try {
          tlRes = timelineEngine.applyOperations(pid, applied.map(c => ({ type: 'setClip', clipId: c.id, audio: { voice } })), {
            expectedRevision: fresh.revision,
            client: 'web-ui',
            transport: 'rest-api',
            tool: 'voice_calibrate',
            summary: applied.length > 1 ? `Studio Sound calibrado em ${applied.length} clipes` : `Studio Sound calibrado em "${applied[0].label || applied[0].id}"`
          });
        } catch (err) {
          if (err.code === 'REVISION_CONFLICT' || err.name === 'RevisionConflictError') return conflict(err);
          throw err;
        }
      }
      return sendJson(res, 200, {
        ok: true,
        projectId: pid,
        clipId: applied[0]?.id || null,
        clipIds: applied.map(c => c.id),
        mediaName,
        voice,
        noise: analysis.noise,
        before: analysis.before,
        after: analysis.after,
        revision: tlRes?.revision || tl.revision,
        timeline: tlRes?.timeline || null
      });
    }

    if (sub1 === 'overdub' && sub2 === 'preview' && !sub3 && req.method === 'GET') {
      const pid = safeId(projectId);
      if (!pid || !storage.getProject(pid)) return sendError(res, 404, 'Projeto não encontrado');
      const rawId = String(url.searchParams.get('id') || '').replace(/\.wav$/i, '');
      const cleanId = safeId(rawId);
      if (!cleanId) return sendError(res, 400, 'Parâmetro "id" inválido');
      const previewsDir = path.resolve(storage.projectPaths(pid).analysis, 'overdub-previews');
      const targetFile = path.resolve(previewsDir, `${cleanId}.wav`);
      const rel = path.relative(previewsDir, targetFile);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return sendError(res, 403, 'Caminho de prévia não permitido');
      return await streamFileWithRange(req, res, targetFile, `${cleanId}.wav`);
    }

    if (sub1 === 'render-frame' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const still = await renderService.renderStill(projectId, Number(body.time ?? body.t ?? 0), {
        width: Number(body.width) || 640,
        format: body.format === 'jpeg' ? 'jpeg' : 'png'
      });
      if (body.binary || (req.headers.accept && req.headers.accept.startsWith('image/'))) {
        res.writeHead(200, { 'content-type': still.mime, 'content-length': still.buffer.length, 'cache-control': 'no-store' });
        return res.end(still.buffer);
      }
      return sendJson(res, 200, {
        ok: true,
        mime: still.mime,
        bytes: still.buffer.length,
        width: still.width || Number(body.width) || 640,
        height: still.height || null,
        base64: still.buffer.toString('base64')
      });
    }

    if ((sub1 === 'export' || sub1 === 'render') && req.method === 'POST') {
      const body = await readJsonBody(req);
      const tl = timelineEngine.getTimeline(projectId);
      const { job, completionPromise } = renderService.enqueueRenderJob(
        projectId,
        buildRenderEnqueueOptions(body, tl, 'export')
      );
      if (body.wait === true) {
        const done = await completionPromise;
        return sendJson(res, 200, { ok: true, job: done });
      }
      completionPromise.catch(() => {});
      return sendJson(res, 202, { ok: true, job });
    }

    if (sub1 === 'frame' && req.method === 'GET') {
      const still = await renderService.renderStill(projectId, Number(url.searchParams.get('t')) || 0, {
        width: Number(url.searchParams.get('w')) || 640,
        format: url.searchParams.get('format') === 'png' ? 'png' : 'jpeg'
      });
      res.writeHead(200, { 'content-type': still.mime, 'content-length': still.buffer.length, 'cache-control': 'no-store' });
      return res.end(still.buffer);
    }

    if (sub1 === 'captions') {
      if (sub2 === 'status' && req.method === 'GET') {
        return sendJson(res, 200, captionService.whisperStatus());
      }
      if (sub2 === 'preflight' && req.method === 'POST') {
        const body = await readJsonBody(req);
        timelineEngine.assertSequence(projectId, body.sequence);
        timelineEngine.assertRevision(projectId, body.expectedRevision);
        const clips = captionService.resolveTargets(timelineEngine.getTimeline(projectId), body);
        const { burnedCaptions } = require('../../core/vision/burned-captions');
        for (const name of new Set(clips.map(clip => clip.mediaName))) {
          if (!mediaService.lookupMediaSync(projectId, name)?.video) continue;
          const result = await burnedCaptions.detect(projectId, name).catch(() => null);
          if (result?.detected) return sendJson(res, 200, { detected: true });
        }
        return sendJson(res, 200, { detected: false });
      }
      if (sub2 === 'import' && req.method === 'POST') {
        const body = await readJsonBody(req, 8 * 1024 * 1024);
        const result = captionService.importSrt(projectId, body.text || body.srt || '', { ...body, client: 'web-ui', transport: 'rest-api' });
        return sendJson(res, 200, result);
      }
      if (sub2 === 'export' && req.method === 'GET') {
        const out = captionService.exportSubtitles(projectId, { format: url.searchParams.get('format') || 'srt', source: url.searchParams.get('source') || 'auto' });
        res.writeHead(200, { 'content-type': `${out.mime}; charset=utf-8`, 'content-disposition': `attachment; filename="${projectId}.${out.format}"` });
        return res.end(out.text);
      }
      if (sub2 === 'generate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 202, { job: captionService.startGenerateJob(projectId, { ...body, client: 'web-ui', transport: 'rest-api' }) });
      }
      if (sub2 === 'jobs' && sub3 && req.method === 'GET') {
        const job = captionService.getJob(sub3);
        if (!job) return sendError(res, 404, 'Job de legendas não encontrado');
        return sendJson(res, 200, { job });
      }
      if (sub2 === 'jobs' && sub3 && req.method === 'DELETE') {
        return sendJson(res, 200, { job: captionService.cancelJob(sub3) });
      }
    }

    // Comentários com tempo ("0:32 troca a música") viram marcadores na timeline
    if (sub1 === 'markers' && sub2 === 'import-comments' && req.method === 'POST') {
      const body = await readJsonBody(req, 1024 * 1024);
      return sendJson(res, 200, require('../../core/review/comment-markers').importComments(projectId, body.text, {
        expectedRevision: body.expectedRevision, client: body.client || 'web-ui', transport: 'rest-api'
      }));
    }

    if (sub1 === 'tracking' && sub2 === 'paths' && req.method === 'GET') {
      return sendJson(res, 200, { paths: require('../../core/vision/motion-track').motionTrack.list(projectId) });
    }
    if (sub1 === 'tracking' && sub2 === 'paths' && req.method === 'POST') {
      const input = await readJsonBody(req);
      const clip = timelineEngine.getTimeline(projectId).clips.find(c => c.id === input.clipId);
      if (!clip?.mediaName || clip.type === 'audio' || clip.subject || clip.freeze) return sendError(res, 400, 'Selecione um clipe de vídeo para rastrear.');
      const C = require('../../engine/compositor');
      const at = C.sourceTime(clip, C.clamp((Number(input.time) || 0) - clip.start, 0, Math.max(0, clip.duration - 0.04)));
      const result = await require('../../core/vision/motion-track').motionTrack.track(projectId, {
        mediaName: clip.mediaName, rect: input.rect, at, from: Math.max(C.sourceTime(clip, 0), at - 15),
        to: Math.min(C.sourceTime(clip, clip.duration), at + 15), label: 'Região selecionada'
      }, { client: 'desktop-user' });
      return sendJson(res, 200, result);
    }
    // fixar num objeto: o clipe segue a região (posição e tamanho); soltar e refazer usam o vínculo salvo no clipe
    if (sub1 === 'tracking' && ['pin', 'unpin', 'repin'].includes(sub2) && req.method === 'POST') {
      const { motionTrack } = require('../../core/vision/motion-track');
      const body = await readJsonBody(req);
      const clipId = String(body.clipId || '');
      if (sub2 === 'unpin') return sendJson(res, 200, motionTrack.unpin(projectId, clipId, { client: 'web-ui' }));
      if (sub2 === 'repin') return sendJson(res, 200, await motionTrack.repin(projectId, clipId, { followScale: body.followScale, client: 'web-ui' }));
      return sendJson(res, 200, await motionTrack.pin(projectId, { clipId, hostClipId: body.hostClipId, rect: body.rect, time: body.time, followScale: body.followScale !== false }, { client: 'web-ui' }));
    }
    if (sub1 === 'tracking' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await trackingService.trackAndAttach(projectId, { ...body, client: 'web-ui', transport: 'rest-api' });
      return sendJson(res, 200, result);
    }

    if (sub1 === 'luts') {
      const { lutService } = require('../../core/color/lut-service');
      if (!sub2 && req.method === 'GET') {
        return sendJson(res, 200, lutService.list(projectId));
      }
      if (sub2 === 'import' && req.method === 'POST') {
        const body = await readJsonBody(req, 10 * 1024 * 1024);
        const result = body.content !== undefined
          ? lutService.importFromText(projectId, body)
          : lutService.importFromFile(projectId, body.filePath, body);
        return sendJson(res, 201, result);
      }
      if (sub2 && sub3 === 'cube' && req.method === 'GET') {
        const text = lutService.getCubeText(projectId, sub2);
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(text);
      }
      if (sub2 && !sub3 && req.method === 'DELETE') {
        const force = url.searchParams.get('force') === '1';
        return sendJson(res, 200, lutService.delete(projectId, sub2, { force }));
      }
    }

    if (sub1 === 'context') {
      if (req.method === 'GET') {
        return sendJson(res, 200, timelineEngine.getSelectionContext(projectId));
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        storage.setEditorContext(projectId, { ...body, updatedBy: 'web-ui' });
        return sendJson(res, 200, timelineEngine.getSelectionContext(projectId));
      }
    }

    if (sub1 === 'analyze' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const report = await mediaService.analyzeMedia(projectId, body.mediaName || null, body);
      return sendJson(res, 200, report);
    }

    if (sub1 === 'transcribe' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await mediaService.transcribeMedia(projectId, body.mediaName || null, body);
      return sendJson(res, 200, result);
    }

    if (sub1 === 'waveform' && req.method === 'GET') {
      const mediaName = url.searchParams.get('name');
      if (!mediaName) return sendError(res, 400, 'Parâmetro "name" é obrigatório');
      const wf = await mediaService.getWaveform(projectId, mediaName);
      return sendJson(res, 200, wf);
    }

    if (sub1 === 'storyboard' && sub2 && req.method === 'GET') {
      const paths = storage.projectPaths(projectId);
      const framePath = path.join(paths.proxies, 'storyboard', path.basename(sub2));
      return await streamFileWithRange(req, res, framePath, sub2);
    }

    if (sub1 === 'compositions') {
      if (!sub2 && req.method === 'GET') {
        return sendJson(res, 200, { compositions: motionService.listCompositions(projectId) });
      }
      if (!sub2 && req.method === 'POST') {
        const body = await readJsonBody(req);
        const created = await motionService.createComposition(projectId, { ...body, client: 'web-ui' });
        return sendJson(res, 201, created);
      }
      if (sub2 && sub3 === 'html' && req.method === 'GET') {
        const paths = storage.projectPaths(projectId);
        const htmlFile = path.join(paths.compositions, safeId(sub2), 'index.html');
        // Never execute arbitrary composition code in Tauri's native WebView
        // or on the backend origin. Source is available as a text download.
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
        res.setHeader('Content-Disposition', 'attachment; filename="composition.html.txt"');
        return await streamFileWithRange(req, res, htmlFile, 'composition.txt');
      }
      if (sub2 && sub3 === 'attach' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const attached = await motionService.attachToTimeline(projectId, {
          ...body,
          compositionId: sub2,
          client: 'web-ui'
        });
        return sendJson(res, 200, attached);
      }
    }

    // Inteligência de mídia (mesmo serviço consultado pelos agentes via MCP)
    if (sub1 === 'intelligence') {
      const q = url.searchParams;
      if (!sub2 && req.method === 'GET') {
        return sendJson(res, 200, await mediaIntelligenceService.overview(projectId));
      }
      if (sub2 === 'correct-transcript' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await executeMcpTool('media_correct_transcript', { ...body, projectId }, {clientName:'desktop-user',transport:'web',scopes:['read','edit']});
        return sendJson(res, 200, result);
      }
      if (sub2 === 'analyze' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 202, await mediaIntelligenceService.startAnalysis(projectId, { ...body, client: 'web-ui' }));
      }
      if (sub2 === 'analyze' && req.method === 'DELETE') {
        return sendJson(res, 200, mediaIntelligenceService.cancelAnalysis(projectId));
      }
      if (sub2 === 'segments' && req.method === 'GET') {
        return sendJson(res, 200, mediaIntelligenceService.listSegments(projectId, {
          mediaName: q.get('media') || undefined, kind: q.get('kind') || undefined, query: q.get('query') || undefined,
          includePauses: q.get('pauses') === '1', tagged: q.get('tagged') === '1' ? true : undefined,
          offset: q.get('offset'), limit: q.get('limit') || 80, textLimit: 220
        }));
      }
      if (sub2 === 'media' && req.method === 'GET') {
        return sendJson(res, 200, mediaIntelligenceService.getMediaAnalysis(projectId, q.get('media')));
      }
      if (sub2 === 'frame' && req.method === 'GET') {
        const media = await mediaIntelligenceService.resolveMedia(projectId, q.get('media'));
        const fr = await mediaIntelligenceService.extractFrame(projectId, media.name, Number(q.get('t')) || 0, Number(q.get('w')) || 320);
        const buf = await fsp.readFile(fr.file);
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length, 'cache-control': 'private, max-age=86400' });
        return res.end(buf);
      }
      if (sub2 === 'tags' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await mediaIntelligenceService.annotate(projectId, body.segments, 'web-ui'));
      }
    }

    // Produção conduzida por agentes: estado persistido, planos e atividade MCP
    if (sub1 === 'production' && req.method === 'GET') {
      return sendJson(res, 200, await productionService.status(projectId, { activityLimit: Number(url.searchParams.get('activity')) || 40 }));
    }
    // Diretor de IA: as mesmas tools MCP de estilo, gráficos, sons e evidência, chamadas pela interface
    if (sub1 === 'director' && sub2 && req.method === 'POST') {
      const allowed = ['style_list_profiles', 'style_apply_profile', 'style_save_profile', 'sound_library_place', 'audio_balance', 'graphics_add', 'review_get_evidence', 'speech_find_edit_candidates', 'media_get_overview'];
      if (!allowed.includes(sub2)) return sendError(res, 404, 'Ação do diretor desconhecida');
      const body = await readJsonBody(req);
      const { executeDirectorTool } = require('../../mcp/tools/director');
      const out = await executeDirectorTool(sub2, { ...body, projectId }, { clientName: 'web-ui', transport: 'web' });
      if (out && typeof out === 'object') { delete out._audio; if (!body.images) delete out._images; }
      return sendJson(res, 200, out);
    }
    // marca do projeto: aplica um kit (kitId null tira)
    if (sub1 === 'brand' && !sub2 && req.method === 'POST') {
      return brandRoute(res, async () => {
        const body = await readJsonBody(req);
        const r = await require('../../core/project/brand-kits').brandKits.applyToProject(projectId, body.kitId || null, { restyle: body.restyle !== false, logo: body.logo !== false, expectedRevision: body.expectedRevision, client: 'web-ui' });
        return { ok: true, timeline: r.timeline, brand: r.brand };
      });
    }
    // salvar como modelo: GET mostra as mídias e a gravação sugerida, POST salva; fill põe a gravação no espaço
    if (sub1 === 'template') {
      const { projectTemplates } = require('../../core/project/project-templates');
      if (!sub2 && req.method === 'GET') return brandRoute(res, () => projectTemplates.inspect(projectId));
      if (!sub2 && req.method === 'POST') return brandRoute(res, async () => { const b = await readJsonBody(req); return projectTemplates.save(projectId, { name: b.name, description: b.description, contentMedia: b.contentMedia, id: b.replaceId || null }); }, 201);
      if (sub2 === 'fill' && req.method === 'POST') return brandRoute(res, async () => { const b = await readJsonBody(req); const r = projectTemplates.fill(projectId, b.mediaNames, { client: 'web-ui', expectedRevision: b.expectedRevision }); return { ok: true, timeline: r.timeline }; });
    }
    // "Copiar para o agente": a referência que a pessoa cola no chat
    if (sub1 === 'focus' && sub2 === 'reference' && req.method === 'POST') {
      try { return sendJson(res, 200, require('../../core/agent/editor-focus').editorFocus.makeRef(projectId, await readJsonBody(req))); }
      catch (err) { if (err.status) return sendError(res, err.status, err.message, { code: err.code }); throw err; }
    }
    // o que o agente fez: sessões (MCP) e desfazer uma sessão inteira
    if (sub1 === 'agent-sessions') {
      const { agentSessions } = require('../../core/agent/agent-sessions');
      try {
        if (!sub2 && req.method === 'GET') return sendJson(res, 200, agentSessions.list(projectId, { limit: url.searchParams.get('limit') }));
        if (sub2 === 'undo' && req.method === 'POST') return sendJson(res, 200, agentSessions.undo(projectId, await readJsonBody(req)));
      } catch (err) {
        if (err.code === 'REVISION_CONFLICT' || err.name === 'RevisionConflictError') return sendError(res, 409, err.message, { code: 'REVISION_CONFLICT', currentRevision: err.currentRevision });
        if (err.status) return sendError(res, err.status, err.message, { code: err.code });
        throw err;
      }
    }
    if (sub1 === 'plans' && req.method === 'GET') {
      if (!sub2) return sendJson(res, 200, { plans: creativePlanService.list(projectId) });
      return sendJson(res, 200, creativePlanService.get(projectId, sub2));
    }

    if (sub1 === 'qa') {
      if (req.method === 'GET') {
        return sendJson(res, 200, await qaService.getReport(projectId));
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const maxCycles = body.maxReviewCycles ?? body.maxCycles;
        if (body.reviewCycle === true) {
          productionService.assertReviewAllowed(projectId, { maxCycles });
        }
        const report = body.analyzeExport
          ? await qaService.analyzeExport(projectId, body.exportFileName || null)
          : await qaService.analyzeProject(projectId);
        if (body.reviewCycle === true) {
          report.review = productionService.recordReview(projectId, report, {
            kind: body.analyzeExport ? (report.exportKind === 'preview' ? 'preview' : 'export') : 'timeline',
            client: body.client || 'web-ui',
            maxCycles,
            enforce: false
          });
        }
        return sendJson(res, 200, report);
      }
    }

    // tocar ao contrário: gera a mídia invertida do trecho e troca no clipe (ou volta ao normal)
    if (sub1 === 'clips' && sub2 === 'reverse' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const r = await require('../../core/media/reverse-clip').toggleReverse(projectId, String(body.clipId || ''), { client: 'web-ui' });
      return sendJson(res, 200, { ...r, timeline: timelineEngine.getTimeline(projectId) });
    }

    // limpeza de imagem e câmera lenta suave: geram a mídia tratada do trecho e trocam no clipe (ou voltam)
    if (sub1 === 'clips' && (sub2 === 'clean-image' || sub2 === 'smooth-slow') && req.method === 'POST') {
      const body = await readJsonBody(req);
      const derive = require('../../core/media/clip-derive');
      const opts = sub2 === 'clean-image'
        ? { denoise: body.denoise, deflicker: body.deflicker === true, deband: body.deband === true }
        : { on: typeof body.on === 'boolean' ? body.on : undefined, mode: body.mode === 'blend' ? 'blend' : 'optical' };
      return sendJson(res, 202, derive.start(projectId, String(body.clipId || ''), sub2 === 'clean-image' ? 'clean' : 'smooth', opts, { client: 'web-ui' }));
    }
    if (sub1 === 'clips' && sub2 === 'derive') {
      const derive = require('../../core/media/clip-derive');
      if (req.method === 'GET') return sendJson(res, 200, derive.status(projectId, String(url.searchParams.get('clipId') || '')));
      if (req.method === 'DELETE') return sendJson(res, 200, derive.cancel(projectId, String(url.searchParams.get('clipId') || '')));
    }

    // versões em outros formatos (9:16, 1:1, 4:5…), cada uma reenquadrada
    if (sub1 === 'formats' && !sub2) {
      const { formatVersions } = require('../../core/production/format-versions');
      if (req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, formatVersions.start(projectId, body.formats)); }
      if (req.method === 'GET') return sendJson(res, 200, formatVersions.status(projectId));
    }

    // ajustar a música ao vídeo: corta ou repete compassos para o final cair no fim do vídeo
    if (sub1 === 'music' && sub2 === 'fit' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const r = await require('../../core/audio/music-fit').fitMusic(projectId, String(body.clipId || ''), { end: body.end, dryRun: Boolean(body.dryRun), client: 'web-ui' });
      return sendJson(res, 200, { ...r, timeline: body.dryRun ? undefined : timelineEngine.getTimeline(projectId) });
    }

    // separar voz e música (recurso opcional): job por mídia, depois aplica no clipe
    if (sub1 === 'stems') {
      const { stemsService } = require('../../core/audio/stems-service');
      if (!sub2 && req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, stemsService.start(projectId, String(body.mediaName || ''))); }
      if (!sub2 && req.method === 'GET') return sendJson(res, 200, stemsService.status(projectId, String(url.searchParams.get('mediaName') || '')));
      if (sub2 === 'apply' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const r = await stemsService.applyStems(projectId, String(body.clipId || ''), { keep: String(body.keep || 'voice'), client: 'web-ui' });
        return sendJson(res, 200, { ...r, timeline: timelineEngine.getTimeline(projectId) });
      }
    }

    // remover o fundo de um clipe (recurso opcional "cutout"); de novo devolve o fundo original
    // igualar a cor de clipes a uma referência (ajusta os controles editáveis de cada um)
    if (sub1 === 'color-match' && !sub2 && req.method === 'POST') {
      const body = await readJsonBody(req);
      const r = await require('../../core/color/color-match').matchColor(projectId, {
        referenceClipId: String(body.referenceClipId || ''), clipIds: Array.isArray(body.clipIds) ? body.clipIds : [], all: body.all === true,
        strength: body.strength, keepLook: body.keepLook === true, dryRun: body.dryRun === true, expectedRevision: body.expectedRevision
      }, { client: 'web-ui' });
      return sendJson(res, 200, { ...r, timeline: r.applied ? timelineEngine.getTimeline(projectId) : undefined });
    }

    // igualar o timbre de clipes a uma referência (EQ por clipe; off tira)
    if (sub1 === 'timbre-match' && !sub2 && req.method === 'POST') {
      const body = await readJsonBody(req);
      const r = await require('../../core/audio/audio-match').matchTimbre(projectId, {
        referenceClipId: String(body.referenceClipId || ''), clipIds: Array.isArray(body.clipIds) ? body.clipIds.map(String) : [], off: body.off === true,
        strength: body.strength, sameMedia: body.sameMedia !== false, dryRun: body.dryRun === true, expectedRevision: body.expectedRevision
      }, { client: 'web-ui' });
      return sendJson(res, 200, { ...r, timeline: r.applied ? timelineEngine.getTimeline(projectId) : undefined });
    }

    // multicam automático: corta para a câmera de quem fala (pelo volume de cada câmera ou pelos turnos de fala)
    if (sub1 === 'multicam' && sub2 === 'auto' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const r = await require('../../core/timeline/multicam-auto').autoSwitch(projectId, {
          multicamId: body.multicamId ? String(body.multicamId) : undefined, clipId: body.clipId ? String(body.clipId) : undefined,
          method: body.method, minShot: body.minShot, lead: body.lead, wide: body.wide, map: body.map,
          clipIds: Array.isArray(body.clipIds) ? body.clipIds.map(String) : undefined, dryRun: body.dryRun === true, expectedRevision: body.expectedRevision
        }, { client: 'web-ui' });
        return sendJson(res, 200, r);
      } catch (err) {
        if (!err.code) throw err;
        return sendError(res, err.status || 400, err.message);
      }
    }

    // multicam: sincroniza as câmeras pelo som e cria o grupo (trocar de câmera é uma operação comum de timeline)
    if (sub1 === 'multicam' && req.method === 'POST' && !sub2) {
      const body = await readJsonBody(req);
      const r = await require('../../core/timeline/multicam-service').createMulticam(projectId, {
        clipIds: Array.isArray(body.clipIds) ? body.clipIds.map(String) : [], medias: Array.isArray(body.medias) ? body.medias.map(String) : [],
        sync: body.sync ? String(body.sync) : undefined, audio: body.audio === undefined ? undefined : String(body.audio), name: body.name ? String(body.name) : undefined,
        at: body.at, trackId: body.trackId ? String(body.trackId) : undefined, expectedRevision: body.expectedRevision
      }, { client: 'web-ui' });
      return sendJson(res, 200, r);
    }

    // clipe composto: juntar a seleção num clipe só (grava a mixagem de som) ou desfazer
    // editar o composto por dentro: abre o conteúdo como a timeline do editor; fechar grava de volta (ou descarta)
    if (sub1 === 'compound' && req.method === 'POST' && (sub2 === 'open' || sub2 === 'close')) {
      const body = await readJsonBody(req);
      const cs = require('../../core/timeline/compound-service');
      if (sub2 === 'open') {
        const r = cs.openCompound(projectId, { clipId: body.clipId ? String(body.clipId) : undefined, compoundId: body.compoundId ? String(body.compoundId) : undefined, client: 'web-ui' });
        return sendJson(res, 200, { ...r, timeline: { ...timelineEngine.getTimeline(projectId), sequence: r.active } });
      }
      const r = await cs.closeCompound(projectId, { discard: body.discard === true, sequenceId: body.sequenceId ? String(body.sequenceId) : undefined }, { client: 'web-ui' });
      return sendJson(res, 200, { ...r, timeline: { ...r.timeline, sequence: r.active } });
    }
    if (sub1 === 'compound' && req.method === 'POST' && (!sub2 || sub2 === 'break')) {
      const body = await readJsonBody(req);
      const cs = require('../../core/timeline/compound-service');
      const r = sub2 === 'break'
        ? cs.breakCompound(projectId, { clipId: String(body.clipId || ''), expectedRevision: body.expectedRevision }, { client: 'web-ui' })
        : await cs.createCompound(projectId, { clipIds: Array.isArray(body.clipIds) ? body.clipIds.map(String) : [], name: body.name ? String(body.name) : undefined, expectedRevision: body.expectedRevision }, { client: 'web-ui' });
      return sendJson(res, 200, r);
    }

    // busca por conteúdo da imagem (recurso opcional "search"): buscar, indexar em segundo plano e miniatura do instante
    if (sub1 === 'visual-search') {
      const vs = require('../../core/vision/visual-search');
      if (!sub2 && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await vs.search(projectId, { query: body.query, limit: body.limit, mediaNames: body.mediaNames, perMedia: body.perMedia }));
      }
      if (sub2 === 'index' && req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, await vs.start(projectId, { mediaNames: body.mediaNames })); }
      if (sub2 === 'index' && req.method === 'GET') return sendJson(res, 200, await vs.status(projectId));
      if (sub2 === 'index' && req.method === 'DELETE') { vs.cancel(projectId); return sendJson(res, 200, await vs.status(projectId)); }
      if (sub2 === 'thumb' && req.method === 'GET') {
        const file = await vs.thumb(projectId, String(url.searchParams.get('name') || ''), Number(url.searchParams.get('t')) || 0);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=86400, immutable' });
        return fs.createReadStream(file).pipe(res);
      }
    }

    // desfocar rostos: análise em segundo plano (recurso opcional "faces"), miniaturas de cada rosto
    if (sub1 === 'faces') {
      const { faceBlur } = require('../../core/vision/face-blur');
      if (!sub2 && req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, faceBlur.start(projectId, String(body.clipId || ''), { client: 'web-ui' })); }
      if (!sub2 && req.method === 'GET') return sendJson(res, 200, faceBlur.status(projectId, String(url.searchParams.get('clipId') || '')));
      if (sub2 === 'thumb' && req.method === 'GET') {
        const file = faceBlur.thumbPath(projectId, String(url.searchParams.get('name') || ''));
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=86400, immutable' });
        return fs.createReadStream(file).pipe(res);
      }
    }

    // máscara de objeto: escolher no quadro (resposta na hora) e seguir pelo clipe em segundo plano (recurso "objects")
    if (sub1 === 'object-mask') {
      const { objectMask } = require('../../core/vision/object-mask');
      if (sub2 === 'preview' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await objectMask.preview(projectId, String(body.clipId || ''), { time: Number(body.time), points: body.points, size: Number.isInteger(body.size) ? body.size : null }));
      }
      if (sub2 === 'cancel' && req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 200, objectMask.cancelPick(projectId, String(body.clipId || ''))); }
      if (!sub2 && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 202, objectMask.start(projectId, String(body.clipId || ''), { time: Number(body.time), points: body.points, size: Number.isInteger(body.size) ? body.size : null, mode: body.mode ? String(body.mode) : undefined, client: 'web-ui' }));
      }
      if (!sub2 && req.method === 'GET') return sendJson(res, 200, objectMask.status(projectId, String(url.searchParams.get('clipId') || '')));
    }

    if (sub1 === 'cutout' && !sub2) {
      const { cutoutService } = require('../../core/vision/cutout-service');
      if (req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, cutoutService.start(projectId, String(body.clipId || ''), { client: 'web-ui' })); }
      if (req.method === 'GET') return sendJson(res, 200, cutoutService.status(projectId, String(url.searchParams.get('clipId') || '')));
    }

    // pacote copiável: textos prontos por rede (nada é enviado)
    if (sub1 === 'publish' && sub2 === 'copy') {
      const { copyPackage, saveCopyInput } = require('../../integrations/publish-adapter');
      if (req.method === 'GET') return sendJson(res, 200, copyPackage(projectId));
      if (req.method === 'PUT' || req.method === 'POST') return sendJson(res, 200, saveCopyInput(projectId, await readJsonBody(req)));
    }
    if (sub1 === 'publish') {
      if (req.method === 'GET') {
        return sendJson(res, 200, publishAdapter.getStatus(projectId));
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const pkg = await publishAdapter.preparePackage(projectId, { ...body, client: 'web-ui' });
        return sendJson(res, 200, pkg);
      }
    }
  }

  return NEXT;
}

module.exports = { handle };
