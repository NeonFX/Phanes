'use strict';

/**
 * Creative Studio — Servidor Principal (Web + REST API + MCP Streamable HTTP)
 * Arquitetura 100% MCP-First e independente de provedores de IA.
 * Nenhum modelo de IA é executado internamente; agentes externos conectam-se via /mcp ou stdio.
 */
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const {
  storage,
  STORAGE_ROOT,
  uid,
  safeId,
  cleanFileName,
  timelineEngine,
  mediaService,
  audioService,
  motionService,
  renderService,
  qaService,
  mediaIntelligenceService,
  productionService,
  creativePlanService,
  obsAdapter,
  robloxAdapter,
  publishAdapter
} = require('./src/core');

const { captionService } = require('./src/core/caption-service');
const { trackingService } = require('./src/core/tracking-service');
const { getStudioCapabilities } = require('./src/mcp/capabilities');
const { handleMcpHttpRequest } = require('./src/mcp/http');
const { listActiveMcpSessions, validateHttpOriginAndHost } = require('./src/mcp/security');
const { TOOL_DEFINITIONS } = require('./src/mcp/tools');
const { RESOURCE_TEMPLATES, listConcreteResources } = require('./src/mcp/resources');
const { PROMPT_DEFINITIONS } = require('./src/mcp/prompts');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = +process.env.PORT || 4177;
const ROOT = __dirname;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const SUPPORTED_UPLOAD_RE = /\.(mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|ogg|aac|flac|png|jpg|jpeg|webp|gif)$/i;
const EDITOR_DIR = path.join(ROOT, 'web', 'editor');

const PROJECT_TEMPLATES = [
  { id: 'blank-16x9', name: 'Em branco · Horizontal', description: 'YouTube, apresentações e vídeos longos', format: '16:9', fps: 30, type: 'longo' },
  { id: 'blank-9x16', name: 'Em branco · Vertical', description: 'Reels, Shorts e TikTok', format: '9:16', fps: 30, type: 'short' },
  { id: 'blank-1x1', name: 'Em branco · Quadrado', description: 'Feed e anúncios', format: '1:1', fps: 30, type: 'anuncio' },
  {
    id: 'title-intro', name: 'Abertura com título', description: 'Horizontal com título cinematográfico e lower-third prontos', format: '16:9', fps: 30, type: 'longo',
    operations: [
      { type: 'addText', preset: 'cinematic', text: 'SEU TÍTULO', start: 0, duration: 4 },
      { type: 'addText', preset: 'lower-third', text: 'Nome do canal\nAssunto do vídeo', start: 4.5, duration: 4 }
    ]
  },
  {
    id: 'vertical-captions', name: 'Vertical com legenda', description: 'Vertical com gancho no topo e legenda destacada', format: '9:16', fps: 30, type: 'short',
    operations: [
      { type: 'addText', preset: 'highlight', text: 'Gancho do vídeo', start: 0, duration: 3, transform: { y: -620 } }
    ]
  }
];

function editorProjectSummary(project) {
  let tl = null;
  try { tl = timelineEngine.getTimeline(project.id); } catch {}
  return {
    id: project.id,
    title: project.title,
    format: tl?.settings?.aspectRatio || project.format,
    fps: tl?.settings?.fps || project.fps,
    duration: tl?.duration || 0,
    clipCount: tl?.clips?.length || 0,
    revision: tl?.revision || null,
    updatedAt: tl?.updatedAt || project.updatedAt,
    created: project.created
  };
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(payload));
}

function sendError(res, statusCode, message, extra = {}) {
  sendJson(res, statusCode, { error: message, ...extra });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload da requisição excede o limite permitido');
      err.statusCode = 413;
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('JSON inválido no corpo da requisição'), { statusCode: 400, code: 'INVALID_JSON' });
  }
}

function mapErrorStatus(err) {
  if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
    return err.statusCode;
  }
  const code = err?.code || '';
  const msg = String(err?.message || '');
  if (
    err?.name === 'RevisionConflictError' ||
    ['REVISION_CONFLICT', 'PLAN_REVISION_CONFLICT', 'REVIEW_CYCLE_LIMIT_REACHED'].includes(code) ||
    /em uso|conflito/i.test(msg)
  ) {
    return 409;
  }
  if (
    ['PROJECT_NOT_FOUND', 'PLAN_NOT_FOUND', 'MEDIA_NOT_FOUND', 'SEGMENT_NOT_FOUND'].includes(code) ||
    /não encontrad[oa]|not found/i.test(msg)
  ) {
    return 404;
  }
  if (code === 'PAYLOAD_TOO_LARGE') {
    return 413;
  }
  if (
    ['UNKNOWN_OPERATION', 'INVALID_PROJECT', 'INVALID_PLAN_ID', 'BEAT_NOT_FOUND', 'ITEM_NOT_FOUND', 'INVALID_JSON', 'INVALID_PLAN'].includes(code) ||
    /inválid[oa]|obrigatóri[oa]|bloqueada|fora do clipe|Selecione|Informe|desconhecida|vazia/i.test(msg)
  ) {
    return 400;
  }
  return 500;
}

function getMimeType(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  return (
    {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.ogg': 'audio/ogg',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.json': 'application/json; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8'
    }[ext] || 'application/octet-stream'
  );
}

async function streamFileWithRange(req, res, filePath, displayName) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('Not a file');
  } catch {
    return sendError(res, 404, 'Arquivo não encontrado');
  }

  let start = 0;
  let end = stat.size - 1;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      start = match[1] ? +match[1] : 0;
      end = match[2] ? +match[2] : stat.size - 1;
      if (start > end || start >= stat.size) {
        return sendError(res, 416, 'Faixa de bytes inválida');
      }
      res.writeHead(206, {
        'content-type': getMimeType(displayName),
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store'
      });
    }
  }

  if (!res.headersSent) {
    res.writeHead(200, {
      'content-type': getMimeType(displayName),
      'content-length': stat.size,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store'
    });
  }

  fs.createReadStream(filePath, { start, end }).pipe(res);
}

function createHttpServer() {
  return http.createServer(async (req, res) => {
    try {
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');

      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      // 1. Endpoint MCP Universal (Streamable HTTP)
      if (pathname === '/mcp') {
        return await handleMcpHttpRequest(req, res);
      }

      // Validação de Host/Origin para todas as rotas locais
      validateHttpOriginAndHost(req);

      // 2. Arquivos estáticos da interface Web
      if (pathname === '/' || pathname === '/index.html') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'index.html'), 'index.html');
      }
      if (pathname === '/studio-ui.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'studio-ui.js'), 'studio-ui.js');
      }
      if (pathname === '/editor' || pathname === '/editor/') {
        return await streamFileWithRange(req, res, path.join(EDITOR_DIR, 'index.html'), 'index.html');
      }
      if (pathname.startsWith('/editor/')) {
        const rel = pathname.slice('/editor/'.length);
        if (!/^[\w./-]+$/.test(rel) || rel.includes('..')) return sendError(res, 400, 'Caminho inválido');
        return await streamFileWithRange(req, res, path.join(EDITOR_DIR, rel), rel);
      }
      if (pathname === '/core/compositor.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'compositor.js'), 'compositor.js');
      }

      // 2b. Editor de Vídeo — projetos e modelos
      if (pathname === '/api/editor/projects' && req.method === 'GET') {
        return sendJson(res, 200, { projects: storage.listProjects().map(editorProjectSummary), templates: PROJECT_TEMPLATES.map(({ operations, ...t }) => t) });
      }
      if (pathname === '/api/editor/projects' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const template = PROJECT_TEMPLATES.find(t => t.id === body.templateId) || PROJECT_TEMPLATES[0];
        const project = storage.createProject({
          title: body.title || 'Novo vídeo',
          format: body.format || template.format,
          fps: body.fps || template.fps,
          type: template.type,
          stage: 'edicao'
        });
        timelineEngine.getTimeline(project.id);
        if (template.operations?.length) {
          timelineEngine.applyOperations(project.id, template.operations, { client: 'web-ui', summary: `Modelo "${template.name}" aplicado` });
        }
        return sendJson(res, 201, { project: editorProjectSummary(project) });
      }
      if (pathname === '/api/editor/fonts' && req.method === 'GET') {
        let families = ['Segoe UI', 'Arial', 'Georgia', 'Impact', 'Verdana', 'Times New Roman', 'Courier New', 'Trebuchet MS'];
        try { families = require('@napi-rs/canvas').GlobalFonts.families.map(x => x.family).sort(); } catch {}
        return sendJson(res, 200, { families });
      }

      // 3. Status, Capacidades e Monitor MCP
      if (pathname === '/api/status' && req.method === 'GET') {
        const caps = getStudioCapabilities();
        const state = storage.getState();
        return sendJson(res, 200, {
          node: caps.mediaEngine.ffmpeg ? process.version : process.version,
          ffmpeg: caps.mediaEngine.ffmpeg.available,
          ffmpegVersion: caps.mediaEngine.ffmpeg.version,
          ffmpegPath: caps.mediaEngine.ffmpeg.path,
          ffmpegFilters: caps.mediaEngine.ffmpeg.filters,
          ffmpegEncoders: caps.mediaEngine.ffmpeg.encoders,
          preferredVideoEncoder: caps.mediaEngine.ffmpeg.preferredVideoEncoder,
          ffprobe: caps.mediaEngine.ffprobe.available,
          hyperframes: caps.motionCapabilities.hyperframesAvailable,
          fasterWhisper: caps.analysisCapabilities.fasterWhisperLocal,
          blender: caps.motionCapabilities.blenderAvailable,
          obsConfigured: caps.captureAndIntegrations.obsWebsocket.configured,
          mcp: {
            enabled: true,
            httpEndpoint: `http://${HOST}:${PORT}/mcp`,
            stdioCommand: 'node src/mcp/stdio.js',
            toolCount: TOOL_DEFINITIONS.length,
            resourceTemplateCount: RESOURCE_TEMPLATES.length,
            promptCount: PROMPT_DEFINITIONS.length,
            activeSessions: listActiveMcpSessions()
          },
          activeWorkspaceId: state.activeWorkspaceId,
          activeProjectId: state.activeProjectId,
          storage: STORAGE_ROOT
        });
      }

      if (pathname === '/api/capabilities' && req.method === 'GET') {
        return sendJson(res, 200, getStudioCapabilities(url.searchParams.get('refresh') === '1'));
      }

      if (pathname === '/api/mcp/monitor' && req.method === 'GET') {
        const state = storage.getState();
        return sendJson(res, 200, {
          serverName: 'creative-studio-mcp',
          version: '1.0.0',
          transports: {
            stdio: { command: 'node', args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')] },
            streamableHttp: { url: `http://${HOST}:${PORT}/mcp` }
          },
          activeSessions: listActiveMcpSessions(),
          tools: TOOL_DEFINITIONS.map(t => ({ name: t.name, description: t.description })),
          resources: listConcreteResources(),
          resourceTemplates: RESOURCE_TEMPLATES,
          prompts: PROMPT_DEFINITIONS,
          activeProjectId: state.activeProjectId,
          editorContexts: state.editorContexts,
          auditLog: state.auditLog.slice(0, 60),
          pendingApprovals: state.pendingApprovals
        });
      }

      // 4. Sincronização de Estado Geral, Workspaces e Projetos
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
            const project = storage.getProject(projectId);
            if (!project) return sendError(res, 404, 'Projeto não encontrado');
            const timeline = timelineEngine.getTimeline(projectId);
            const medias = await mediaService.listMedia(projectId);
            const compositions = motionService.listCompositions(projectId);
            const editorContext = timelineEngine.getSelectionContext(projectId);
            return sendJson(res, 200, { project, timeline, medias, compositions, editorContext });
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
            const removed = storage.deleteProject(projectId);
            return sendJson(res, 200, { ok: true, removed });
          }
        }

        if (sub1 === 'timeline') {
          if (!sub2 && req.method === 'GET') {
            return sendJson(res, 200, timelineEngine.getTimeline(projectId));
          }
          if ((sub2 === 'undo' || sub2 === 'redo') && req.method === 'POST') {
            const result = sub2 === 'undo'
              ? timelineEngine.undo(projectId, { client: 'web-ui', transport: 'rest-api' })
              : timelineEngine.redo(projectId, { client: 'web-ui', transport: 'rest-api' });
            return sendJson(res, 200, result);
          }
          if ((sub2 === 'operations' || sub2 === 'ops') && req.method === 'POST') {
            const body = await readJsonBody(req);
            try {
              const result = timelineEngine.applyOperations(projectId, body.operations || [], {
                expectedRevision: body.expectedRevision,
                summary: body.summary,
                client: body.client || 'web-ui',
                transport: 'rest-api',
                tool: 'timeline_apply_operations'
              });
              return sendJson(res, 200, result);
            } catch (err) {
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
                client: body.client || 'web-ui',
                transport: 'rest-api'
              });
              return sendJson(res, 200, result);
            } catch (err) {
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
          const srcProject = storage.getProject(projectId);
          if (!srcProject) return sendError(res, 404, 'Projeto não encontrado');
          const copy = storage.createProject({ ...srcProject, id: undefined, title: `${srcProject.title} (cópia)` });
          const srcPaths = storage.projectPaths(projectId);
          const dstPaths = storage.projectPaths(copy.id);
          await fsp.cp(srcPaths.raw, dstPaths.raw, { recursive: true });
          await fsp.cp(srcPaths.proxies, dstPaths.proxies, { recursive: true }).catch(() => {});
          await mediaService.listMedia(copy.id);
          const srcTl = timelineEngine.getTimeline(projectId);
          const dstTl = { ...JSON.parse(JSON.stringify(srcTl)), projectId: copy.id, revision: 'revision-1', revisionNumber: 1, history: { undo: [], redo: [] }, updatedAt: new Date().toISOString(), lastSummary: 'Projeto duplicado' };
          timelineEngine.saveTimelineToDisk(copy.id, dstTl, { saveRevisionSnapshot: true });
          return sendJson(res, 201, { project: editorProjectSummary(copy) });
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
          if (sub2 === 'import' && req.method === 'POST') {
            const body = await readJsonBody(req, 8 * 1024 * 1024);
            const result = captionService.importSrt(projectId, body.srt || '', { ...body, client: 'web-ui', transport: 'rest-api' });
            return sendJson(res, 200, result);
          }
          if (sub2 === 'export' && req.method === 'GET') {
            const srt = captionService.exportSrt(projectId);
            res.writeHead(200, { 'content-type': 'application/x-subrip; charset=utf-8', 'content-disposition': `attachment; filename="${projectId}.srt"` });
            return res.end(srt);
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

        if (sub1 === 'tracking' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await trackingService.trackAndAttach(projectId, { ...body, client: 'web-ui', transport: 'rest-api' });
          return sendJson(res, 200, result);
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
            if (body.attachToTimeline) {
              await motionService.attachToTimeline(projectId, {
                compositionId: created.composition.id,
                trackId: body.trackId || 'ov1',
                start: body.start ?? 0,
                duration: body.duration ?? created.composition.duration,
                client: 'web-ui'
              });
            }
            return sendJson(res, 201, created);
          }
          if (sub2 && sub3 === 'html' && req.method === 'GET') {
            const paths = storage.projectPaths(projectId);
            const htmlFile = path.join(paths.compositions, safeId(sub2), 'index.html');
            return await streamFileWithRange(req, res, htmlFile, 'index.html');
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

        if (sub1 === 'roblox' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const pkg = await robloxAdapter.saveCinematicPackage(projectId, body);
          return sendJson(res, 200, pkg);
        }
      }

      // 5. Rotas de Mídia, Upload e Jobs (Compatíveis com Web UI e fluxos existentes)
      if (pathname === '/api/media' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        if (!pid) return sendError(res, 400, 'Projeto inválido');
        return sendJson(res, 200, await mediaService.listMedia(pid));
      }

      if (pathname === '/api/upload' && req.method === 'POST') {
        const pid = safeId(url.searchParams.get('project'));
        if (!pid) return sendError(res, 400, 'Projeto inválido');
        const contentLen = +req.headers['content-length'] || 0;
        if (contentLen > MAX_UPLOAD_BYTES) return sendError(res, 413, 'Arquivo excede o limite de 8 GB');

        const original = cleanFileName(url.searchParams.get('name') || 'video.mp4');
        if (!SUPPORTED_UPLOAD_RE.test(original)) {
          return sendError(res, 415, 'Formato de mídia não suportado');
        }

        const paths = storage.projectPaths(pid);
        const storedName = `${uid('m')}_${original}`;
        const destPath = path.join(paths.raw, storedName);

        const byteCounter = new Transform({
          transform(chunk, enc, cb) {
            this.total = (this.total || 0) + chunk.length;
            if (this.total > MAX_UPLOAD_BYTES) cb(new Error('Arquivo excede 8 GB'));
            else cb(null, chunk);
          }
        });

        try {
          await pipeline(req, byteCounter, fs.createWriteStream(destPath, { flags: 'wx' }));
        } catch (err) {
          await fsp.rm(destPath, { force: true });
          throw err;
        }

        const probed = await mediaService.probeFile(destPath);
        const listed = (await mediaService.listMedia(pid)).find(m => m.name === storedName);
        if (listed?.audio) mediaService.getWaveform(pid, storedName).catch(() => {});
        if (listed?.video || listed?.isImage) mediaService.ensureThumbnail(pid, storedName).catch(() => {});
        if (listed?.video) {
          mediaService.ensureFilmstrip(pid, storedName).catch(() => {});
          try { mediaService.ensureProxy(pid, storedName); } catch {}
        }

        storage.recordAudit({
          client: 'web-ui',
          transport: 'rest-api',
          tool: 'media_upload',
          projectId: pid,
          summary: `Mídia importada: ${original} (${storedName})`
        });

        return sendJson(res, 201, {
          ...probed,
          ...(listed || {}),
          name: storedName,
          original,
          bytes: (await fsp.stat(destPath)).size
        });
      }

      if (pathname === '/api/media/file' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
        const useProxy = url.searchParams.get('proxy') === '1';
        const filePath = useProxy ? mediaService.resolvePreviewFile(pid, name) : mediaService.resolveMediaFile(pid, name);
        return await streamFileWithRange(req, res, filePath, filePath.endsWith('.proxy.mp4') ? 'proxy.mp4' : name);
      }

      if (pathname === '/api/media/thumb' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
        const file = await mediaService.ensureThumbnail(pid, name);
        return await streamFileWithRange(req, res, file, 'thumb.jpg');
      }

      if (pathname === '/api/media/filmstrip' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
        const strip = await mediaService.ensureFilmstrip(pid, name);
        if (url.searchParams.get('meta') === '1') {
          const { file, ...meta } = strip;
          return sendJson(res, 200, meta);
        }
        return await streamFileWithRange(req, res, strip.file, 'strip.jpg');
      }

      if (pathname === '/api/media/waveform' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
        return sendJson(res, 200, await mediaService.getWaveform(pid, name));
      }

      if (pathname === '/api/media/proxy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid || !body.name) return sendError(res, 400, 'Parâmetros inválidos');
        const st = mediaService.ensureProxy(pid, body.name, { force: true });
        return sendJson(res, 200, { status: st.status, progress: st.progress || 0 });
      }

      if (pathname === '/api/media/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        const name = body.name;
        if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
        const tlNow = timelineEngine.getTimeline(pid);
        const inUse = tlNow.clips.filter(c => c.mediaName === name).length;
        if (inUse && !body.force) return sendError(res, 409, `Esta mídia é usada por ${inUse} clipe(s) na timeline`, { inUse });
        if (inUse) {
          timelineEngine.applyOperations(pid, [{ type: 'deleteClips', clipIds: tlNow.clips.filter(c => c.mediaName === name).map(c => c.id) }], { client: 'web-ui', summary: `Mídia ${name} removida do projeto` });
        }
        await mediaService.deleteMedia(pid, name);
        mediaIntelligenceService.forget(pid, name);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/jobs' && req.method === 'GET') {
        const pid = url.searchParams.get('project') || null;
        return sendJson(res, 200, renderService.listJobs(pid));
      }

      if (pathname === '/api/jobs' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid) return sendError(res, 400, 'Projeto inválido');

        // Se a timeline ainda estiver vazia e o usuário pedir montagem rápida pela UI, popula a timeline com as mídias do projeto
        let tl = timelineEngine.getTimeline(pid);
        if (tl.clips.length === 0) {
          const medias = await mediaService.listMedia(pid);
          const videos = medias.filter(m => m.video && m.duration > 0.2);
          if (videos.length > 0) {
            const ops = [];
            let cursor = 0;
            for (const v of videos) {
              const dur = Math.min(v.duration, Number(body.duration) || v.duration);
              ops.push({ type: 'addMedia', trackId: 'v1', mediaName: v.name, start: cursor, inPoint: 0, duration: dur, label: v.displayName });
              cursor += dur;
            }
            if (body.musicName) {
              ops.push({ type: 'addMedia', trackId: 'a2', clipType: 'audio', mediaName: body.musicName, start: 0, inPoint: 0, duration: cursor, volume: 0.28 });
            }
            tl = timelineEngine.applyOperations(pid, ops, {
              client: 'web-ui',
              summary: 'Timeline populada automaticamente com mídias do projeto'
            }).timeline;
          }
        }

        const { job } = renderService.enqueueRenderJob(pid, {
          mode: body.mode || (body.resolution === '720p' ? 'preview' : 'export'),
          aspectRatio: body.aspectRatio || tl.settings.aspectRatio || '16:9',
          resolution: body.resolution || '1080p',
          fps: Number(body.fps) || tl.settings.fps || 30,
          engine: body.engine,
          quality: body.quality,
          range: body.range,
          client: 'web-ui'
        });
        return sendJson(res, 202, { job });
      }

      const jobGetMatch = /^\/api\/jobs\/([\w-]+)$/.exec(pathname);
      if (jobGetMatch && req.method === 'GET') {
        const job = renderService.getJob(jobGetMatch[1]);
        if (!job) return sendError(res, 404, 'Job não encontrado');
        return sendJson(res, 200, { job });
      }

      const jobCancelMatch = /^\/api\/jobs\/([\w-]+)\/cancel$/.exec(pathname);
      if (jobCancelMatch && req.method === 'POST') {
        const cancelled = renderService.cancelJob(jobCancelMatch[1]);
        return sendJson(res, 200, { ok: true, job: cancelled });
      }

      if (pathname === '/api/outputs/file' && req.method === 'GET') {
        const jobId = url.searchParams.get('job');
        const job = renderService.getJob(jobId);
        if (!job || !['completed', 'done'].includes(job.status) || !job.outputName) {
          return sendError(res, 404, 'Arquivo de saída ainda indisponível');
        }
        const paths = storage.projectPaths(job.projectId);
        const expCandidate = path.join(paths.exports, job.outputName);
        const legCandidate = path.join(paths.legacyOutputs, job.outputName);
        const finalFile = fs.existsSync(expCandidate) ? expCandidate : legCandidate;
        if (url.searchParams.get('download') === '1') {
          const proj = storage.getProject(job.projectId);
          const nice = cleanFileName(`${proj?.title || job.projectId}-${job.resolution}.mp4`);
          res.setHeader('content-disposition', `attachment; filename="${nice}"`);
        }
        return await streamFileWithRange(req, res, finalFile, job.outputName);
      }

      if (pathname === '/api/composition' && req.method === 'GET') {
        const jobId = url.searchParams.get('job');
        const job = renderService.getJob(jobId);
        if (!job || !job.compositionDir) return sendError(res, 404, 'Composição não encontrada');
        return await streamFileWithRange(req, res, path.join(job.compositionDir, 'index.html'), 'index.html');
      }

      if (pathname === '/api/obs' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.action === 'status') return sendJson(res, 200, await obsAdapter.getStatus());
        if (body.action === 'scenes') return sendJson(res, 200, await obsAdapter.listScenes());
        if (body.action === 'set-scene') return sendJson(res, 200, await obsAdapter.setCurrentScene(body.sceneName));
        if (body.action === 'start') return sendJson(res, 200, await obsAdapter.startRecording(body.projectId));
        if (body.action === 'stop') return sendJson(res, 200, await obsAdapter.stopRecording(body.projectId, true));
        return sendError(res, 400, 'Ação OBS inválida');
      }

      const approvalMatch = /^\/api\/approvals\/([\w-]+)\/resolve$/.exec(pathname);
      if (approvalMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resolved = storage.resolveApprovalRequest(approvalMatch[1], body.decision || 'approved');
        return sendJson(res, 200, { ok: true, approval: resolved });
      }

      return sendError(res, 404, `Endpoint não encontrado: ${pathname}`);
    } catch (err) {
      const statusCode = mapErrorStatus(err);
      if (statusCode >= 500) {
        console.error('[Creative Studio Server]', err);
      }
      if (!res.headersSent) {
        const extra = {};
        if (err.code) extra.code = err.code;
        if (err.review !== undefined) extra.review = err.review;
        if (err.expectedRevision !== undefined) extra.expectedRevision = err.expectedRevision;
        if (err.currentRevision !== undefined) extra.currentRevision = err.currentRevision;
        sendError(res, statusCode, err.message || 'Erro interno no servidor', extra);
      } else {
        res.end();
      }
    }
  });
}

if (require.main === module) {
  const server = createHttpServer();
  server.listen(PORT, HOST, () => {
    const caps = getStudioCapabilities();
    console.log(`Creative Studio Web & API: http://${HOST}:${PORT}`);
    console.log(`Creative Studio MCP (Streamable HTTP): http://${HOST}:${PORT}/mcp`);
    console.log(`Creative Studio MCP (stdio): node src/mcp/stdio.js`);
    console.log(`FFmpeg Ativo: ${caps.mediaEngine.ffmpeg.path || 'Não encontrado'} (${caps.mediaEngine.ffmpeg.preferredVideoEncoder})`);
    console.log(`Armazenamento Local: ${STORAGE_ROOT}`);
  });
}

module.exports = {
  createHttpServer
};
