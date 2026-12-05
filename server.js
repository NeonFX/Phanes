'use strict';

/**
 * Phanes — Servidor Principal (Web + REST API + MCP Streamable HTTP)
 * Arquitetura 100% MCP-First e independente de provedores de IA.
 * Nenhum modelo de IA é executado internamente; agentes externos conectam-se via /mcp ou stdio.
 */
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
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
  backupRecoveryService,
  projectPackageService,
  publishAdapter
} = require('./src/core');

const { isDesktopMode } = require('./src/core/lib/storage-paths');
const { getAppDataDir, getDesktopDirectories, getDesktopSettings, saveDesktopSettings, validateDirectory, checkDirectoryWritable, writeRuntimeEndpoint } = require('./src/core/lib/desktop-settings');
const { normalizeMp4FileName } = require('./src/core/lib/ids');
const { writeFailure: storageWriteFailure } = require('./src/core/lib/atomic-fs');
const { dependencyManager } = require('./src/core/dependency-manager');
const { whisperModelManager } = require('./src/core/whisper-model-manager');
const { migrationService, getDirByteSize } = require('./src/core/migration-service');
const { resolveMcpLauncherBinary, getInstallDir, getRuntimeDir } = require('./src/integrations/tool-locator');
const { captionService } = require('./src/core/caption-service');
const { trackingService } = require('./src/core/tracking-service');
const { getStudioCapabilities } = require('./src/mcp/capabilities');
const { handleMcpHttpRequest, httpTransports } = require('./src/mcp/http');
const { listActiveMcpSessions, validateHttpOriginAndHost } = require('./src/mcp/security');
const { executeMcpTool } = require('./src/mcp/tools');
// o que os agentes enxergam (painel MCP, autoteste): a superfície pública organizada por área
const { PUBLIC_TOOL_DEFINITIONS: TOOL_DEFINITIONS } = require('./src/mcp/surface');
const { RESOURCE_TEMPLATES, listConcreteResources } = require('./src/mcp/resources');
const { PROMPT_DEFINITIONS } = require('./src/mcp/prompts');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = +process.env.PORT || 4177;
const ROOT = __dirname;
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '1.0.0';
  } catch {
    return '1.0.0';
  }
})();
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const INCOMING_PACKAGES_DIR = path.join(require('node:os').tmpdir(), 'creative-studio-incoming');
const SUPPORTED_UPLOAD_RE = /\.(mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|ogg|aac|flac|png|jpg|jpeg|webp|gif|json|lottie)$/i;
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

function editorProjectSummary(project, stageCtx = null) {
  let tl = null;
  let tlCorrupted = false;
  try {
    tl = timelineEngine.getTimeline(project.id);
  } catch {
    tlCorrupted = true;
  }
  let integrity = null;
  try {
    integrity = migrationService.getProjectIntegrityReport(storage, project.id);
  } catch {}
  let paths = null;
  let sizeBytes = 0;
  try {
    paths = storage.projectPaths(project.id);
    if (paths?.base) {
      sizeBytes = getDirByteSize(paths.base);
    }
  } catch {}

  const missingMediaCount = integrity?.missingCount || 0;
  const corruptedFilesCount = (integrity?.corruptedFiles?.length || 0) + (tlCorrupted ? 1 : 0);
  const hasIssues = missingMediaCount > 0 || corruptedFilesCount > 0;
  const clipCount = tl?.clips?.length || 0;
  const duration = tl?.duration || 0;
  const thumbsDir = paths?.thumbs || (paths?.proxies ? path.join(paths.proxies, 'thumbs') : null);
  let hasThumb = false;
  try {
    const assetName = project.thumbnailAsset ? path.basename(String(project.thumbnailAsset)) : '';
    if (thumbsDir && assetName && fs.existsSync(path.join(thumbsDir, assetName))) {
      hasThumb = true;
    } else if (thumbsDir && fs.existsSync(path.join(thumbsDir, 'project-poster.jpg'))) {
      hasThumb = true;
    }
  } catch {}

  const thumbnailUrl = (hasThumb || (clipCount > 0 && (integrity?.missingInTimelineCount || 0) === 0))
    ? `/api/projects/${encodeURIComponent(project.id)}/thumbnail?r=${encodeURIComponent(tl?.revision || project.updatedAt || '1')}`
    : null;

  return {
    id: project.id,
    title: project.title,
    pinned: Boolean(project.pinned),
    brandKitId: project.brandKitId || null,
    brandName: tl?.brand?.name || null,
    templateId: project.templateId || null,
    templateWaiting: Boolean(tl?.template && !tl.template.filled),
    // exemplo antigo intocado (semente de versões anteriores): a tela inicial oferece removê-lo
    example: Boolean(project.demo) && clipCount === 0 && (integrity?.totalMediaCount || 0) === 0,
    tags: Array.isArray(project.tags) ? project.tags : [],
    format: tl?.settings?.aspectRatio || project.format || '16:9',
    resolution: tl?.settings?.resolution || project.resolution || '1080p',
    fps: tl?.settings?.fps || project.fps || 30,
    duration,
    clipCount,
    revision: tl?.revision || null,
    sizeBytes,
    mediaCount: integrity?.totalMediaCount || 0,
    presentMediaCount: integrity?.presentMediaCount || 0,
    missingMediaCount,
    missingInTimelineCount: integrity?.missingInTimelineCount || 0,
    corruptedFilesCount,
    corrupted: tlCorrupted || corruptedFilesCount > 0,
    hasIssues,
    thumbnailUrl,
    lastOpenedAt: project.lastOpenedAt || null,
    updatedAt: tl?.updatedAt || project.updatedAt,
    created: project.created,
    // etapa da produção (gravado, editando, exportado, publicado…): o Quadro e a tela de Projetos mostram a mesma
    stage: (() => { try { const ps = require('./src/core/production-stage'); return ps.stageOf({ id: project.id, mediaCount: integrity?.totalMediaCount || 0, clipCount, revision: tl?.revision ?? null, sequence: paths?.sequence }, stageCtx || ps.context()); } catch { return null; } })()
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
  sendJson(res, statusCode, { ok: false, error: message, ...extra });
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

/** Corpo binário (logo, fonte) com limite. */
async function readRawBody(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Arquivo maior que o limite permitido'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Erros dos módulos de marca e modelos trazem status; os demais seguem para o tratador geral. */
async function brandRoute(res, fn, okStatus = 200) {
  try { return sendJson(res, okStatus, await fn()); }
  catch (err) { if (err.status) return sendError(res, err.status, err.message, { code: err.code }); throw err; }
}

const FONT_TYPES = { '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };

/**
 * Ações da página Publicação. Quem chama esta rota é a interface local, então o ator é o usuário:
 * só aqui existem conectar conta, aprovar, recusar, mudar a data de um vídeo enviado e remover.
 */
async function handlePublishingAction(body) {
  const publishing = require('./src/core/publishing');
  const who = publishing.HUMAN;
  const { action, id, ...args } = body && typeof body === 'object' ? body : {};
  switch (action) {
    case 'save-client': return publishing.saveClient(args.provider, { clientId: args.clientId, clientSecret: args.clientSecret }, who);
    case 'remove-client': return publishing.removeClient(args.provider, who);
    case 'connect-start': return publishing.startConnect(args.provider, { manage: args.manage !== false, analytics: args.analytics !== false }, who);
    case 'connect-status': return publishing.connectStatus(args.connectId, who);
    case 'connect-cancel': return publishing.cancelConnect(args.connectId, who);
    case 'disconnect': return publishing.disconnect(args.accountId, who);
    case 'sources': return publishing.listSources({ projectId: args.projectId, limit: args.limit });
    case 'defaults': return publishing.defaultsFor({ projectId: args.projectId, accountId: args.accountId, provider: args.provider });
    case 'account-defaults': return publishing.setAccountDefaults(args.accountId, args, who);
    case 'playlists': return publishing.listPlaylists(args.accountId, { refresh: args.refresh === true });
    case 'settings': return publishing.setSettings(args, who);
    case 'quality': return publishing.checkQuality(id, who);
    case 'performance': return publishing.channelPerformance({ accountId: args.accountId, days: args.days, refresh: args.refresh === true });
    case 'video-performance': return publishing.videoPerformance({ accountId: args.accountId, videoId: args.videoId, refresh: args.refresh === true });
    case 'retention': return publishing.retentionFor({ projectId: args.projectId, publicationId: args.publicationId, refresh: args.refresh === true });
    case 'get': return { publication: publishing.getPublication(id, { full: true }) };
    case 'prepare': return publishing.prepare(args, who);
    case 'update': return publishing.update(id, args, who);
    case 'approve': return publishing.approve(id, { fingerprint: args.fingerprint }, who);
    case 'reject': return publishing.reject(id, { reason: args.reason }, who);
    case 'cancel': return publishing.cancel(id, { confirm: true }, who);
    case 'reschedule': return publishing.reschedule(id, { publishAt: args.publishAt }, who);
    case 'refresh': return publishing.refresh({ id: id || undefined, force: args.force === true }, who);
    case 'mark-published': return publishing.markPublished(id, { url: args.url }, who);
    case 'remove': return publishing.remove(id, who);
    case 'variants': return publishing.setVariants(id, { variants: args.variants, primary: args.primary }, who);
    case 'test-start': return publishing.startTest(id, who);
    case 'test-result': return publishing.recordTestResult(id, { winner: args.winner, shares: args.shares }, who);
    case 'test-history': return publishing.testHistory({ limit: args.limit });
    default: throw Object.assign(new Error('Ação de publicação desconhecida'), { statusCode: 400, code: 'INVALID_ARGUMENTS' });
  }
}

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

function mapErrorStatus(err) {
  if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
    return err.statusCode;
  }
  const code = err?.code || '';
  const msg = String(err?.message || '');
  if (
    err?.name === 'RevisionConflictError' ||
    ['REVISION_CONFLICT', 'PLAN_REVISION_CONFLICT', 'REVIEW_CYCLE_LIMIT_REACHED', 'FILE_EXISTS', 'OUTPUT_FILE_EXISTS', 'PROJECT_EXISTS', 'ACTIVE_PROJECT_JOBS'].includes(code) ||
    /em uso|conflito/i.test(msg)
  ) {
    return 409;
  }
  if (
    [
      'DIR_NOT_WRITABLE',
      'FORBIDDEN_FILE_TYPE',
      'SECURITY_FORBIDDEN_FILE_TYPE',
      'UNSAFE_ARCHIVE_PATH',
      'SECURITY_UNSAFE_PATH',
      'SECURITY_PATH_TRAVERSAL',
      'SECURITY_SYMLINK',
      'SECURITY_SYMLINK_FORBIDDEN',
      'SECURITY_EXTRACTION_ESCAPE'
    ].includes(code)
  ) {
    return 403;
  }
  if (
    ['PROJECT_NOT_FOUND', 'PLAN_NOT_FOUND', 'MEDIA_NOT_FOUND', 'SEGMENT_NOT_FOUND', 'OUTPUT_FILE_NOT_FOUND', 'SNAPSHOT_NOT_FOUND', 'BACKUP_NOT_FOUND', 'PACKAGE_NOT_FOUND', 'NO_STORYBOARD'].includes(code) ||
    /não encontrad[oa]|not found/i.test(msg)
  ) {
    return 404;
  }
  if (
    [
      'PAYLOAD_TOO_LARGE',
      'ZIP_BOMB',
      'SECURITY_ZIP_BOMB',
      'ARCHIVE_TOO_LARGE',
      'SECURITY_PACKAGE_TOO_LARGE',
      'SECURITY_METADATA_TOO_LARGE'
    ].includes(code)
  ) {
    return 413;
  }
  if (
    [
      'UNKNOWN_OPERATION',
      'INVALID_PROJECT',
      'INVALID_PLAN_ID',
      'BEAT_NOT_FOUND',
      'ITEM_NOT_FOUND',
      'INVALID_JSON',
      'INVALID_PLAN',
      'INVALID_DIRECTORY_PATH',
      'INVALID_SETTINGS_DIR',
      'INVALID_OUTPUT_DIR',
      'INVALID_PACKAGE',
      'INVALID_MANIFEST',
      'INTEGRITY_ERROR',
      'CONFIRMATION_REQUIRED',
      'NOT_A_DIRECTORY',
      'DIR_NOT_FOUND',
      'DIR_CREATE_FAILED',
      'ENCODER_UNAVAILABLE',
      'FFMPEG_UNAVAILABLE'
    ].includes(code) ||
    /inválid[oa]|obrigatóri[oa]|bloqueada|fora do clipe|Selecione|Informe|desconhecida|vazia|corrompid[oa]|Traversal/i.test(msg)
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
      '.flac': 'audio/flac',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.json': 'application/json; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.woff2': 'font/woff2'
    }[ext] || 'application/octet-stream'
  );
}

// Vídeo e áudio pedidos "daqui até o fim" (bytes=N-, como o <video> do navegador pede) saem em pedaços de até
// MEDIA_CHUNK_BYTES. Com a resposta sem fim, o navegador para de ler quando o elemento parado já tem o bastante e
// segura a conexão; ele só abre 6 por servidor. Num multicâmera de três gravações de 46 min mais o som externo, as 6
// ficavam com 4 mídias paradas, o canal de eventos e uma tira de miniaturas em geração, e o pedido seguinte (a busca
// de um visor, a própria API) esperava 37 s ou mais sem nem chegar aqui. Com o pedaço entregue a conexão volta para a
// fila e o navegador pede o seguinte quando precisa. Medido: 8 MB ainda prendia; 2 MB solta e não encarece a busca
// num 4K60 de 50 Mbps (mediana 57 ms contra 60 sem limite); 1 MB custa 82 ms, 512 KB 143 ms, 256 KB 554 ms.
// Faixas com fim declarado (a reserva de quadros do arrasto) saem inteiras.
const MEDIA_CHUNK_BYTES = 2 * 1024 * 1024;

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
      if (match[1] && !match[2] && /^(video|audio)\//.test(getMimeType(displayName))) end = Math.min(end, start + MEDIA_CHUNK_BYTES - 1);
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

function getActiveDesktopJobs() {
  const active = [];
  for (const job of renderService.listJobs()) {
    if (['running', 'queued'].includes(job.status)) {
      active.push({
        id: job.id,
        projectId: job.projectId,
        kind: job.kind || 'render',
        status: job.status,
        progress: job.progress || 0,
        step: job.step || '',
        startedAt: job.startedAt || job.createdAt || null
      });
    }
  }
  for (const job of captionService.jobs.values()) {
    if (job.status === 'running') {
      active.push({
        id: job.id,
        projectId: job.projectId,
        kind: 'captions',
        status: job.status,
        progress: job.progress || 0,
        step: job.step || '',
        startedAt: job.createdAt || null
      });
    }
  }
  for (const entry of mediaIntelligenceService.jobs.values()) {
    if (entry?.job?.status === 'running') {
      active.push({
        id: entry.job.id,
        projectId: entry.job.projectId,
        kind: 'analysis',
        status: entry.job.status,
        progress: entry.job.progress || 0,
        step: entry.job.step || '',
        startedAt: entry.job.createdAt || null
      });
    }
  }
  const whisperList = whisperModelManager.listModels();
  for (const m of whisperList.models) {
    if (m.status === 'downloading') {
      active.push({
        id: `whisper-${m.id}`,
        projectId: null,
        kind: 'whisper-download',
        status: 'running',
        progress: m.downloadProgress?.percent || 0,
        step: `Baixando modelo Whisper ${m.id}`
      });
    }
  }
  // Narração IA e instalação do runtime TTS: mesmos serviços usados pelo MCP (voice_narration/voice_models).
  try {
    const voiceActive = require('./src/core/voice-service').voiceService.active?.narration;
    if (voiceActive && ['running', 'queued'].includes(voiceActive.status)) {
      active.push({
        id: voiceActive.id,
        projectId: voiceActive.projectId,
        kind: 'tts',
        status: voiceActive.status,
        progress: voiceActive.progress || 0,
        step: voiceActive.step || 'Gerando narração',
        title: voiceActive.title || null,
        startedAt: voiceActive.createdAt || null
      });
    }
    const install = require('./src/core/tts-model-manager').status().installation;
    if (install?.status === 'running') {
      active.push({
        id: 'tts-install',
        projectId: null,
        kind: 'tts-install',
        status: 'running',
        progress: install.progress || 0,
        step: install.step || 'Instalando runtime de voz'
      });
    }
  } catch { /* módulo opcional de voz indisponível */ }
  // Render de composições do Creative Engine (mesmo job lido pelo MCP com creative_composition action=status):
  // progresso por quadros reais e ETA pela taxa observada — nada estimado por fórmula.
  try {
    const { creativeEngine } = require('./src/core/creative-engine');
    for (const job of creativeEngine.jobs.values()) {
      if (!['running', 'queued'].includes(job.status)) continue;
      const L = creativeEngine.liveProgress(job).live || null;
      active.push({
        id: job.id,
        projectId: job.projectId,
        kind: 'composition',
        status: job.status,
        progress: L?.percent ?? null,
        step: L?.phase ? (COMPOSITION_PHASES[L.phase] || L.phase) : 'Na fila',
        title: job.quality === 'draft' ? 'Rascunho de composição' : 'Render de composição',
        startedAt: job.createdAt || null,
        etaMs: L?.etaMs ?? null
      });
    }
  } catch { /* motor criativo indisponível */ }
  // Proxies 720p (geração em segundo plano após importar): progresso real do ffmpeg, sem cancelamento.
  for (const [key, job] of mediaService._proxyJobs || []) {
    if (job.status !== 'running') continue;
    const [projectId, ...rest] = key.split('/');
    active.push({ id: `proxy-${Buffer.from(key).toString('base64url').slice(0, 40)}`, projectId, kind: 'proxy', status: 'running', progress: job.progress || 0, step: job.queued ? `Proxy de ${rest.join('/')} na fila` : `Gerando proxy de ${rest.join('/')}` });
  }
  for (const job of active) job.cancellable = ACTIVE_JOB_CANCEL_KINDS.has(job.kind);
  return active;
}
// ---- Canal de eventos do editor (SSE) ----------------------------------------------------------------
// Um stream por janela de editor. Entrega: hello (revisão atual + bootId), timeline/medias/creative (do
// change-feed, incluindo gravações do MCP stdio em outro processo), jobs (dica de mudança na lista de jobs)
// e heartbeat a cada 15 s com a revisão REAL do disco, para o cliente detectar eventos perdidos.
// Não transporta playhead nem conteúdo da timeline: o cliente relê pelo REST canônico.
const changeFeed = require('./src/core/change-feed');
let jobsFingerprint = '';
let jobsWatchTimer = null;
function ensureJobsWatch() {
  if (jobsWatchTimer) return;
  jobsWatchTimer = setInterval(() => {
    if (changeFeed.subscriberCount() === 0) { clearInterval(jobsWatchTimer); jobsWatchTimer = null; jobsFingerprint = ''; return; }
    let fp = '';
    try { fp = getActiveDesktopJobs().map(j => `${j.id}:${j.status}`).sort().join('|'); } catch { return; }
    if (fp !== jobsFingerprint) { jobsFingerprint = fp; changeFeed.publishGlobal('jobs', { active: fp ? fp.split('|').length : 0 }); }
  }, 1000);
  jobsWatchTimer.unref?.();
}
function timelineRevisionOf(projectId) {
  try { const tl = timelineEngine.getTimeline(projectId); return { revision: tl.revision, revisionNumber: Number(tl.revisionNumber) || 0 }; } catch { return { revision: null, revisionNumber: 0 }; }
}
function serveProjectEvents(req, res, projectId) {
  if (!storage.getProject(projectId)) return sendJson(res, 404, { error: 'Projeto não encontrado' });
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  });
  const write = (event, data, id) => { try { res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
  res.write('retry: 2000\n\n');
  write('hello', { bootId: changeFeed.bootId, seq: changeFeed.currentSeq(), projectId, ...timelineRevisionOf(projectId) });
  const unsubscribe = changeFeed.subscribe(projectId, evt => write(evt.channel || evt.kind, evt, evt.seq));
  ensureJobsWatch();
  const beat = setInterval(() => write('heartbeat', { bootId: changeFeed.bootId, seq: changeFeed.currentSeq(), ...timelineRevisionOf(projectId) }), 15000);
  const close = () => { clearInterval(beat); unsubscribe(); };
  req.on('close', close);
  res.on('error', close);
}

const COMPOSITION_PHASES = { queued: 'Na fila', launch: 'Abrindo sandbox', load: 'Carregando composição', determinism: 'Verificando determinismo', render: 'Renderizando', frames: 'Renderizando quadros', encode: 'Codificando', concat: 'Montando blocos', finalize: 'Gravando resultado' };

// Cancelamento unificado: delega ao serviço dono do job (nenhuma lógica nova de execução).
const ACTIVE_JOB_CANCEL_KINDS = new Set(['render', 'export', 'captions', 'tts', 'tts-install', 'composition']);
function cancelActiveDesktopJob(id) {
  const job = getActiveDesktopJobs().find(j => j.id === id);
  if (!job) return { ok: false, code: 'JOB_NOT_ACTIVE' };
  if (!job.cancellable) return { ok: false, code: 'JOB_NOT_CANCELLABLE', kind: job.kind };
  if (job.kind === 'captions') captionService.cancelJob(id);
  else if (job.kind === 'tts') require('./src/core/voice-service').voiceService.cancel(job.projectId, id);
  else if (job.kind === 'tts-install') require('./src/core/tts-model-manager').cancelInstall();
  else if (job.kind === 'composition') require('./src/core/creative-engine').creativeEngine.cancel(id);
  else renderService.cancelJob(id);
  return { ok: true, id, kind: job.kind, cancelling: true };
}

const FORBIDDEN_OPEN_EXT_RE = /\.(exe|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|msi|msp|msc|com|scr|hta|cpl|jar|lnk|reg|ps2)$/i;

function appendBackendLog(level, message, details = '') {
  try {
    const logDir = path.join(getAppDataDir(), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'backend.log');
    const ts = new Date().toISOString();
    const detailBlock = details ? `\n${String(details).trim()}\n` : '\n';
    fs.appendFileSync(
      logPath,
      `[${ts}] [${String(level || 'ERROR').toUpperCase()}] ${String(message || '').trim()}${detailBlock}`,
      'utf8'
    );
    return logPath;
  } catch {
    return null;
  }
}

function stripCliXmlAndNoise(rawText) {
  let text = String(rawText || '');
  if (!text.trim()) return '';
  text = text
    .replace(/#< CLIXML[\r\n]*/gi, '\n')
    .replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>/gi, match => {
      const snippets = [];
      const errRe = /<S\s+S="(?:Error|Warning)"[^>]*>([\s\S]*?)<\/S>/gi;
      let m;
      while ((m = errRe.exec(match)) !== null) snippets.push(m[1]);
      const strRe = /<ToString>([\s\S]*?)<\/ToString>/gi;
      while ((m = strRe.exec(match)) !== null) snippets.push(m[1]);
      return snippets.length ? `\n${snippets.join('\n')}\n` : '\n';
    })
    .replace(/<\/?[A-Za-z0-9:_-]+(?:\s+[^>]*)?>/g, ' ')
    .replace(/_x000D__x000A_|_x000A_|_x000D_/g, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

  const kept = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => {
      if (!l) return false;
      if (/^System\.Management\.Automation/i.test(l)) return false;
      if (/^No linha:\d+ caractere:\d+/i.test(l)) return false;
      if (/^At line:\d+ char:\d+/i.test(l)) return false;
      if (/^\+\s*~+$/.test(l)) return false;
      if (/^\+\s*CategoryInfo\s*:/i.test(l)) return false;
      if (/^\+\s*FullyQualifiedErrorId\s*:/i.test(l)) return false;
      if (/^Preparing modules for first use\.?$/i.test(l)) return false;
      if (/^at\s+.+\(\S+:\d+:\d+\)$/.test(l)) return false;
      return true;
    });
  return kept.join(' ').replace(/\s{2,}/g, ' ').trim();
}

function sanitizeNativeError(rawErr, fallbackMsg = 'Erro ao executar operação nativa do sistema.') {
  const raw = rawErr instanceof Error ? rawErr.message : String(rawErr || '');
  if (!raw.trim()) return fallbackMsg;
  if (/#<\s*CLIXML|<Objs\b|System\.Management\.Automation|PropertyAssignmentException/i.test(raw)) {
    if (/UseDescriptionForTitle|PropertyAssignmentException/i.test(raw)) {
      return 'Não foi possível abrir o seletor nativo devido a uma propriedade incompatível no diálogo do Windows.';
    }
    if (/Access is denied|UnauthorizedAccessException|Acesso negado/i.test(raw)) {
      return 'Acesso negado pelo sistema operacional ao acessar o recurso solicitado.';
    }
    if (/STA|ThreadStateException/i.test(raw)) {
      return 'Falha ao inicializar a janela nativa do sistema em modo gráfico.';
    }
    return fallbackMsg;
  }
  const stripped = stripCliXmlAndNoise(raw);
  if (!stripped || stripped.length > 280) {
    return fallbackMsg;
  }
  return stripped;
}

function buildSanitizedTechnicalDetails(rawErr) {
  const raw = rawErr instanceof Error ? rawErr.message : String(rawErr || '');
  if (!raw.trim()) return undefined;
  const cleaned = stripCliXmlAndNoise(raw).slice(0, 240);
  return cleaned || undefined;
}

function resolveNearestExistingDir(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || /^\\\\[^?]/.test(raw) || !path.isAbsolute(raw)) return '';
  let cur = path.resolve(raw);
  while (cur) {
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isDirectory()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

function buildRenderEnqueueOptions(body = {}, tl = {}, defaultMode = 'export') {
  return {
    mode: body.mode || defaultMode,
    aspectRatio: body.aspectRatio || tl.settings?.aspectRatio || '16:9',
    resolution: body.resolution || tl.settings?.resolution || '1080p',
    fps: body.fps !== undefined ? body.fps : (tl.settings?.fps || 30),
    engine: body.engine,
    quality: body.quality,
    presetId: body.presetId,
    format: body.format,
    time: body.time,
    videoBitrate: body.videoBitrate,
    encoder: body.encoder,
    includeAudio: body.includeAudio,
    audioNormalize: body.audioNormalize,
    clippingProtection: body.clippingProtection,
    audioBitrate: body.audioBitrate,
    audioSampleRate: body.audioSampleRate,
    outputDir: body.outputDir,
    outputFileName: body.outputFileName,
    overwrite: body.overwrite,
    range: body.range,
    client: body.client || 'web-ui'
  };
}

function resolveSafeOpenTarget(body = {}) {
  const dirs = getDesktopDirectories();
  const settings = getDesktopSettings();
  let reveal = Boolean(body.reveal);
  let candidate = null;

  if (body.kind) {
    const map = {
      logs: dirs.logsDir,
      workspace: STORAGE_ROOT,
      projects: settings.projectsDir || path.join(STORAGE_ROOT, 'projects'),
      assets: settings.assetsDir || path.join(STORAGE_ROOT, 'assets'),
      exports: settings.exportsDir || path.join(STORAGE_ROOT, 'exports'),
      models: whisperModelManager.getModelsDir(),
      cache: settings.cacheDir || dirs.cacheDir,
      config: dirs.configDir,
      appdata: dirs.appDataDir
    };
    candidate = map[String(body.kind).toLowerCase()];
    if (!candidate) {
      throw Object.assign(new Error(`Tipo de pasta desconhecido: ${body.kind}`), { statusCode: 400 });
    }
    try { fs.mkdirSync(candidate, { recursive: true }); } catch {}
    reveal = false;
  } else if (body.projectId && body.mediaName) {
    reveal = body.reveal !== false;
    try {
      candidate = mediaService.resolveMediaFile(body.projectId, body.mediaName);
    } catch {
      const paths = storage.projectPaths(body.projectId);
      candidate = paths.raw;
      reveal = false;
    }
  } else if (body.projectId) {
    const paths = storage.projectPaths(body.projectId);
    const subMap = {
      root: paths.base,
      base: paths.base,
      raw: paths.raw,
      proxies: paths.proxies,
      thumbs: paths.thumbs || path.join(paths.proxies, 'thumbs'),
      exports: paths.exports,
      snapshots: paths.snapshots,
      compositions: paths.compositions,
      timeline: paths.timeline,
      analysis: paths.analysis,
      temp: paths.temp
    };
    const subKey = body.subDir ? String(body.subDir).toLowerCase() : '';
    candidate = (subKey && subMap[subKey]) || paths.base;
    reveal = false;
  } else if (body.jobId) {
    reveal = body.reveal !== false;
    const job = renderService.getJob(body.jobId);
    if (!job) {
      throw Object.assign(new Error(`Job não encontrado: ${body.jobId}`), { statusCode: 404 });
    }
    const paths = storage.projectPaths(job.projectId);
    const candidates = [
      job.outputPath,
      job.outputName ? path.join(paths.exports, job.outputName) : null,
      job.outputName ? path.join(paths.legacyOutputs, job.outputName) : null,
      job.outputName && settings.exportsDir ? path.join(settings.exportsDir, job.outputName) : null,
      paths.exports
    ].filter(Boolean);
    candidate = candidates.find(p => fs.existsSync(p)) || paths.exports;
  } else if (body.targetPath) {
    const raw = String(body.targetPath).trim();
    if (!raw || /[\0\r\n]/.test(raw) || /^\\\\[^?]/.test(raw) || !path.isAbsolute(raw)) {
      throw Object.assign(new Error('Caminho local inválido ou não permitido'), { statusCode: 400 });
    }
    candidate = path.resolve(raw);
  } else {
    throw Object.assign(new Error('Informe targetPath, kind, jobId ou projectId/mediaName'), { statusCode: 400 });
  }

  let resolved = path.resolve(candidate);
  if (!fs.existsSync(resolved)) {
    const parent = path.dirname(resolved);
    if (!reveal && fs.existsSync(parent)) {
      resolved = parent;
    } else {
      throw Object.assign(new Error(`Caminho não encontrado: ${resolved}`), { statusCode: 404 });
    }
  }
  return { resolved, reveal };
}

function resolveDesktopMediaFile(body = {}, { allowAnyRegularFile = false } = {}) {
  const settings = getDesktopSettings();
  let candidate = null;

  if (body.jobId) {
    const job = renderService.getJob(body.jobId);
    if (!job) {
      throw Object.assign(new Error(`Job não encontrado: ${body.jobId}`), { statusCode: 404 });
    }
    const paths = storage.projectPaths(job.projectId);
    const candidates = [
      job.outputPath,
      job.outputName ? path.join(paths.exports, job.outputName) : null,
      job.outputName ? path.join(paths.legacyOutputs, job.outputName) : null,
      job.outputName && settings.exportsDir ? path.join(settings.exportsDir, job.outputName) : null
    ].filter(Boolean);
    candidate = candidates.find(p => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (!candidate) {
      throw Object.assign(new Error('Arquivo exportado para este job não foi encontrado no disco.'), {
        statusCode: 404,
        code: 'OUTPUT_FILE_NOT_FOUND'
      });
    }
  } else if (body.targetPath || body.sourcePath) {
    const raw = String(body.targetPath || body.sourcePath || '').trim();
    if (!raw || /[\0\r\n"]/.test(raw) || /^\\\\[^?]/.test(raw) || !path.isAbsolute(raw)) {
      throw Object.assign(new Error('Caminho de arquivo inválido ou não permitido.'), { statusCode: 400 });
    }
    candidate = path.resolve(raw);
  } else {
    throw Object.assign(new Error('Informe jobId ou targetPath para localizar o arquivo.'), { statusCode: 400 });
  }

  const resolved = path.resolve(candidate);
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`Arquivo não encontrado: ${resolved}`), {
      statusCode: 404,
      code: 'OUTPUT_FILE_NOT_FOUND'
    });
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw Object.assign(new Error('O caminho informado aponta para uma pasta, não para um arquivo.'), {
      statusCode: 400,
      code: 'NOT_A_FILE'
    });
  }
  if (!allowAnyRegularFile && FORBIDDEN_OPEN_EXT_RE.test(resolved)) {
    throw Object.assign(new Error('Não é permitido executar este tipo de arquivo diretamente.'), {
      statusCode: 403,
      code: 'FORBIDDEN_FILE_TYPE'
    });
  }
  return resolved;
}

function openFileInDefaultApp(resolved) {
  if (!resolved || /[\0\r\n"]/.test(resolved) || FORBIDDEN_OPEN_EXT_RE.test(resolved)) {
    throw Object.assign(new Error('Caminho de arquivo inválido para abertura.'), { statusCode: 400 });
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw Object.assign(new Error('O destino selecionado não é um arquivo válido.'), { statusCode: 400 });
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${resolved}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true
    });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(opener, [resolved], { detached: true, stdio: 'ignore' });
  child.unref();
}

async function copyDesktopFile(body = {}) {
  const resolvedSource = resolveDesktopMediaFile(
    { jobId: body.jobId, targetPath: body.sourcePath },
    { allowAnyRegularFile: true }
  );
  const rawDest = String(body.destPath || '').trim();
  if (!rawDest || /[\0\r\n]/.test(rawDest) || /^\\\\[^?]/.test(rawDest) || !path.isAbsolute(rawDest)) {
    throw Object.assign(new Error('Caminho de destino inválido: informe um caminho absoluto completo.'), {
      statusCode: 400,
      code: 'INVALID_DEST_PATH'
    });
  }
  const resolvedDest = path.resolve(rawDest);
  if (path.normalize(resolvedDest).toLowerCase() === path.normalize(resolvedSource).toLowerCase()) {
    throw Object.assign(new Error('O destino informado é idêntico ao arquivo de origem.'), {
      statusCode: 400,
      code: 'SAME_SOURCE_AND_DEST'
    });
  }
  if (fs.existsSync(resolvedDest)) {
    if (fs.statSync(resolvedDest).isDirectory()) {
      throw Object.assign(new Error('O caminho de destino aponta para uma pasta. Informe o nome do arquivo.'), {
        statusCode: 400,
        code: 'DEST_IS_DIRECTORY'
      });
    }
    if (!body.overwrite) {
      throw Object.assign(new Error('Já existe um arquivo neste destino.'), {
        statusCode: 409,
        code: 'FILE_EXISTS',
        path: resolvedDest
      });
    }
  }
  validateDirectory(path.dirname(resolvedDest), { createIfMissing: true });
  await fsp.copyFile(resolvedSource, resolvedDest);
  const bytes = fs.statSync(resolvedDest).size;
  return { ok: true, path: resolvedDest, bytes };
}

function openPathInExplorer(resolved, reveal) {
  const stat = fs.statSync(resolved);
  const isFile = stat.isFile();
  if (process.platform === 'win32') {
    const args = reveal && isFile ? [`/select,${resolved}`] : [isFile ? path.dirname(resolved) : resolved];
    const child = spawn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const target = isFile && !reveal ? path.dirname(resolved) : resolved;
  const child = spawn(opener, [target], { detached: true, stdio: 'ignore' });
  child.unref();
}

function buildWinFormsFilterFromArray(filters) {
  if (!Array.isArray(filters) || !filters.length) return '';
  const parts = [];
  for (const item of filters) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const label = String(item[0] || 'Arquivos').replace(/\|/g, ' ').trim();
    const exts = (Array.isArray(item[1]) ? item[1] : [item[1]])
      .map(e => String(e || '').replace(/^\*?\./, '').replace(/[^a-z0-9_-]/gi, ''))
      .filter(Boolean);
    if (!exts.length) continue;
    const pattern = exts.map(e => `*.${e}`).join(';');
    parts.push(`${label} (${pattern})|${pattern}`);
  }
  if (parts.length && !parts.some(p => p.includes('*.*'))) {
    parts.push('Todos os arquivos (*.*)|*.*');
  }
  return parts.join('|');
}

function pickPathNativeDialog(opts = {}) {
  const mode = ['file', 'folder', 'save'].includes(opts.mode) ? opts.mode : 'folder';
  const title = String(opts.title || (mode === 'folder' ? 'Selecionar pasta' : 'Selecionar arquivo')).slice(0, 120);
  const initialDir = resolveNearestExistingDir(opts.initialDir);
  const defaultFilter = mode === 'save'
    ? 'Vídeos MP4 (*.mp4)|*.mp4|Pacote Phanes (*.zip)|*.zip|Todos os arquivos (*.*)|*.*'
    : 'Todos os arquivos (*.*)|*.*';
  const derivedFilter = buildWinFormsFilterFromArray(opts.filters);
  const filter = String(opts.filter || derivedFilter || defaultFilter).slice(0, 320);
  const rawDefaultName = String(opts.defaultName || opts.defaultFileName || opts.fileName || '').trim();
  const defaultFileName = rawDefaultName
    ? path.basename(rawDefaultName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 140)
    : '';

  if (process.platform !== 'win32') {
    return Promise.resolve({ cancelled: true, path: null, unsupported: true });
  }

  const psQuote = v => "'" + String(v).replace(/'/g, "''") + "'";
  let dialogBlock = '';
  if (mode === 'folder') {
    dialogBlock = `
      $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
      $dlg.Description = ${psQuote(title)}
      $dlg.ShowNewFolderButton = $true
      ${initialDir ? `$dlg.SelectedPath = ${psQuote(initialDir)}` : ''}
      try {
        if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
          Write-Output $dlg.SelectedPath
        }
      } finally {
        $dlg.Dispose()
      }
    `;
  } else if (mode === 'save') {
    const extMatch = /\.([a-z0-9]{2,8})$/i.exec(defaultFileName) || /\*\.([a-z0-9]{2,8})\b/i.exec(filter);
    const defaultExt = extMatch ? extMatch[1].toLowerCase() : '';
    dialogBlock = `
      $dlg = New-Object System.Windows.Forms.SaveFileDialog
      $dlg.Title = ${psQuote(title)}
      $dlg.Filter = ${psQuote(filter)}
      $dlg.OverwritePrompt = $true
      $dlg.AddExtension = $true
      ${defaultExt ? `$dlg.DefaultExt = ${psQuote(defaultExt)}` : ''}
      ${initialDir ? `$dlg.InitialDirectory = ${psQuote(initialDir)}` : ''}
      ${defaultFileName ? `$dlg.FileName = ${psQuote(defaultFileName)}` : ''}
      try {
        if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
          Write-Output $dlg.FileName
        }
      } finally {
        $dlg.Dispose()
      }
    `;
  } else {
    dialogBlock = `
      $dlg = New-Object System.Windows.Forms.OpenFileDialog
      $dlg.Title = ${psQuote(title)}
      $dlg.Filter = ${psQuote(filter)}
      ${initialDir ? `$dlg.InitialDirectory = ${psQuote(initialDir)}` : ''}
      ${defaultFileName ? `$dlg.FileName = ${psQuote(defaultFileName)}` : ''}
      try {
        if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
          Write-Output $dlg.FileName
        }
      } finally {
        $dlg.Dispose()
      }
    `;
  }

  const psScript = `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.WindowState = 'Minimized'
    $owner.StartPosition = 'Manual'
    $owner.Location = New-Object System.Drawing.Point(-32000, -32000)
    $owner.Size = New-Object System.Drawing.Size(1, 1)
    try {
      ${dialogBlock}
    } finally {
      $owner.Dispose()
    }
  `;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const proc = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-STA', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    proc.on('error', err => {
      appendBackendLog('ERROR', 'Falha ao iniciar PowerShell para pickPathNativeDialog', err?.stack || err?.message || String(err));
      reject(
        Object.assign(
          new Error(sanitizeNativeError(err, 'Não foi possível iniciar o seletor de pastas/arquivos do Windows.')),
          {
            statusCode: 500,
            code: 'NATIVE_DIALOG_ERROR',
            technicalDetails: buildSanitizedTechnicalDetails(err)
          }
        )
      );
    });
    proc.on('close', code => {
      const picked = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || null;
      if (code !== 0 && !picked) {
        const rawErr = stderr.trim() || `Diálogo de seleção falhou (código ${code})`;
        appendBackendLog('ERROR', `pickPathNativeDialog retornou código ${code}`, rawErr);
        return reject(
          Object.assign(
            new Error(sanitizeNativeError(rawErr, 'Não foi possível abrir o seletor nativo do Windows.')),
            {
              statusCode: 500,
              code: 'NATIVE_DIALOG_ERROR',
              technicalDetails: buildSanitizedTechnicalDetails(rawErr)
            }
          )
        );
      }
      resolve({ cancelled: !picked, path: picked });
    });
  });
}

const shellQuote = value => (/[\s"&|<>^]/.test(String(value)) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value));

function buildMcpIntegrationInfo(portNow) {
  const state = storage.getState();
  const launcher = resolveMcpLauncherBinary();
  const stdioLauncher = launcher.path || null;
  const httpUrl = `http://${HOST}:${portNow}/mcp`;
  const devCommand = {
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')]
  };

  const stdioCommand = stdioLauncher || process.execPath;
  const stdioArgs = stdioLauncher ? [] : [path.join(ROOT, 'src', 'mcp', 'stdio.js')];
  const envBlock = process.env.CREATIVE_STUDIO_APPDATA_DIR
    ? { env: { CREATIVE_STUDIO_APPDATA_DIR: getAppDataDir() } }
    : {};

  const clients = {
    claudeDesktop: {
      mcpServers: {
        'phanes': {
          command: stdioCommand,
          args: stdioArgs,
          ...envBlock
        }
      }
    },
    codex: {
      mcpServers: {
        'phanes': {
          type: 'stdio',
          command: stdioCommand,
          args: stdioArgs,
          ...envBlock
        }
      },
      toml: `[mcp_servers.phanes]\ncommand = ${JSON.stringify(stdioCommand)}\nargs = ${JSON.stringify(stdioArgs)}`
    },
    genericStdio: {
      command: stdioCommand,
      args: stdioArgs,
      ...envBlock
    },
    genericHttp: {
      transport: 'streamable-http',
      url: httpUrl
    },
    // Claude Code registra o servidor com um comando só, colado no terminal
    claudeCode: `claude mcp add phanes${process.env.CREATIVE_STUDIO_APPDATA_DIR ? ` --env CREATIVE_STUDIO_APPDATA_DIR=${shellQuote(getAppDataDir())}` : ''} -- ${[stdioCommand, ...stdioArgs].map(shellQuote).join(' ')}`
  };

  return {
    ok: true,
    httpUrl,
    stdioLauncher,
    stdioLauncherAvailable: Boolean(stdioLauncher),
    devCommand,
    toolCount: TOOL_DEFINITIONS.length,
    tools: TOOL_DEFINITIONS.map(t => ({ name: t.name, description: t.description })),
    clients,
    activeSessions: listActiveMcpSessions(),
    recentOperations: (state.auditLog || []).slice(0, 30)
  };
}

async function performMcpSelfTest(portNow) {
  const started = Date.now();
  const launcher = resolveMcpLauncherBinary();
  let sampleToolOk = false;
  let sampleError = null;
  try {
    const res = await executeMcpTool('studio_get_status', {}, {
      clientName: 'mcp-self-test',
      transport: 'internal'
    });
    sampleToolOk = res?.status === 'online';
  } catch (err) {
    sampleError = err.message;
  }

  let httpReachable = false;
  let httpError = null;
  if (portNow) {
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-mcp-client': 'mcp-self-test'
      };
      if (process.env.CREATIVE_STUDIO_MCP_TOKEN) {
        headers['x-mcp-token'] = process.env.CREATIVE_STUDIO_MCP_TOKEN;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const resp = await fetch(`http://${HOST}:${portNow}/mcp`, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'creative-studio-self-test', version: PKG_VERSION }
            }
          })
        });
        httpReachable = resp.ok;
        const sid = resp.headers.get('mcp-session-id');
        if (sid) {
          await fetch(`http://${HOST}:${portNow}/mcp`, {
            method: 'DELETE',
            headers: { ...headers, 'mcp-session-id': sid },
            signal: controller.signal
          }).catch(() => {});
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      httpError = err.message;
    }
  }

  return {
    ok: sampleToolOk && (httpReachable || !portNow),
    httpReachable,
    httpError,
    stdioLauncherAvailable: Boolean(launcher.path),
    stdioLauncherPath: launcher.path || null,
    stdioScriptAvailable: fs.existsSync(launcher.stdioScriptPath),
    toolCount: TOOL_DEFINITIONS.length,
    resourceCount: RESOURCE_TEMPLATES.length,
    promptCount: PROMPT_DEFINITIONS.length,
    sampleToolOk,
    sampleError,
    latencyMs: Date.now() - started,
    checkedAt: new Date().toISOString()
  };
}

function createHttpServer(options = {}) {
  let serverInstance = null;
  const resolveReqPort = req => {
    const addrPort = serverInstance?.address?.()?.port;
    if (addrPort) return addrPort;
    const hostPort = Number(String(req.headers.host || '').split(':').pop());
    return Number.isInteger(hostPort) && hostPort > 0 ? hostPort : PORT;
  };

  serverInstance = http.createServer(async (req, res) => {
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

      if (pathname === '/api/desktop/account' && req.method === 'POST') {
        res.setHeader('Cache-Control', 'no-store');
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
            req.headers.origin !== 'http://' + req.headers.host ||
            req.headers['x-phanes-account'] !== '1' ||
            String(req.headers['content-type']).split(';')[0] !== 'application/json') {
          return sendError(res, 403, 'Abra a conta na interface local do Phanes.');
        }
        const body = await readJsonBody(req, 2048);
        const result = await require('./src/core/phanes-account').accountAction(body?.action, body?.deviceName);
        return sendJson(res, 200, result);
      }

      // The capture process lives in Tauri. This route only consumes its
      // completed, project-bound manifest from the app data directory.
      if (pathname === '/api/screen-studio' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid) return sendError(res, 400, 'Projeto inválido');
        const screen = require('./src/core/screen-studio');
        if (body.action === 'pending') return sendJson(res, 200, { pending: screen.pending(pid) });
        if (body.action === 'import') {
          const result = await require('./src/core/agent-context').run({ clientName: 'desktop-user', transport: 'web' }, () => screen.importRecording(pid, body));
          return sendJson(res, 200, result);
        }
        return sendError(res, 404, 'Ação do Screen Studio inválida');
      }

      // Manual controls and MCP share the same authorization, validation and
      // canonical operations. No arbitrary backend command/tool dispatch.
      if (pathname.startsWith('/api/creative/') && req.method === 'POST') {
        const name = pathname.slice('/api/creative/'.length);
        const allowed = new Set([
          ...require('./src/mcp/schemas/creative').CREATIVE_TOOL_DEFINITIONS,
          ...require('./src/mcp/schemas/visual').VISUAL_TOOL_DEFINITIONS,
          ...require('./src/mcp/schemas/depth').DEPTH_TOOL_DEFINITIONS,
          ...require('./src/mcp/schemas/workflow').WORKFLOW_TOOL_DEFINITIONS,
          ...require('./src/mcp/schemas/direction').DIRECTION_TOOL_DEFINITIONS,
          ...require('./src/mcp/schemas/autonomy').AUTONOMY_TOOL_DEFINITIONS
        ].map(t => t.name));
        allowed.add('speech_edit');
        allowed.add('audio_balance');
        allowed.add('creative_plan_apply'); // aplicar pela tela o plano que o agente montou
        if (!allowed.has(name)) return sendError(res, 404, 'Operação criativa desconhecida');
        const body = await readJsonBody(req);
        const result = await executeMcpTool(name, body, { clientName: 'desktop-user', transport: 'web', scopes: ['read', 'edit', 'render'] });
        return sendJson(res, 200, result);
      }

      // 2. Arquivos estáticos da interface Web
      // A casa do programa (projetos, agente, modelos, armazenamento, sistema) e o editor são uma única interface em /editor/.
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(302, { location: `/editor/${url.search || ''}`, 'cache-control': 'no-store' });
        return res.end();
      }
      if (pathname === '/editor' || pathname === '/editor/') {
        return await streamFileWithRange(req, res, path.join(EDITOR_DIR, 'index.html'), 'index.html');
      }
      if (pathname.startsWith('/editor/')) {
        const rel = pathname.slice('/editor/'.length);
        if (!/^[\w./-]+$/.test(rel) || rel.includes('..')) return sendError(res, 400, 'Caminho inválido');
        return await streamFileWithRange(req, res, path.join(EDITOR_DIR, rel), rel);
      }
      if (pathname === '/core/timebase.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'timebase.js'), 'timebase.js');
      }
      if (pathname === '/core/color-pipeline.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'color-pipeline.js'), 'color-pipeline.js');
      }
      if (pathname === '/core/optical-fx.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'optical-fx.js'), 'optical-fx.js');
      }
      if (pathname === '/core/director-camera.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'director-camera.js'), 'director-camera.js');
      }
      if (pathname === '/core/compositor.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'compositor.js'), 'compositor.js');
      }
      if (pathname === '/core/motion.js' || pathname === '/core/color-lut.js' || pathname === '/core/motion-graph.js' || pathname === '/core/motion-render.js' || pathname === '/core/motion-components.js' || pathname === '/core/script-markup.js') {
        const base = path.basename(pathname);
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', base), base);
      }
      if (pathname === '/core/graphics.js') {
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'graphics.js'), 'graphics.js');
      }
      if (pathname.startsWith('/core/fonts/')) {
        const rel = pathname.slice('/core/fonts/'.length);
        if (!/^[\w.-]+\.woff2$/.test(rel)) return sendError(res, 400, 'Fonte inválida');
        return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'assets', 'fonts', rel), rel);
      }

      // 2b. Editor de Vídeo — projetos e modelos
      // tela inicial: o que mudou ou espera você em todos os projetos
      if (pathname === '/api/hub/attention' && req.method === 'GET') {
        return sendJson(res, 200, require('./src/core/hub-attention').hubAttention.attention());
      }
      // o que o usuário está olhando (o agente lê com project action=context); sendBeacon manda text/plain
      if (pathname === '/api/editor/focus' && req.method === 'POST') {
        try { return sendJson(res, 200, require('./src/core/editor-focus').editorFocus.setLive(await readJsonBody(req))); }
        catch (err) { if (err.status) return sendError(res, err.status, err.message, { code: err.code }); throw err; }
      }
      if (pathname === '/api/editor/projects' && req.method === 'GET') {
        const { projectTemplates } = require('./src/core/project-templates');
        const stageCtx = require('./src/core/production-stage').context();
        return sendJson(res, 200, { projects: storage.listProjects().map(p => editorProjectSummary(p, stageCtx)), templates: PROJECT_TEMPLATES.map(({ operations, ...t }) => t), userTemplates: projectTemplates.list().templates });
      }
      if (pathname === '/api/editor/projects' && req.method === 'POST') {
        const body = await readJsonBody(req);
        // modelo do usuário: vinheta, encerramento, trilha e marca já montados, espaço para a gravação
        if (body.userTemplateId) {
          return brandRoute(res, async () => {
            const out = await require('./src/core/project-templates').projectTemplates.create(String(body.userTemplateId), { title: body.title });
            return { project: editorProjectSummary(out.project), template: out.template };
          }, 201);
        }
        const template = PROJECT_TEMPLATES.find(t => t.id === body.templateId) || PROJECT_TEMPLATES[0];
        const project = storage.createProject({
          title: body.title || 'Novo vídeo',
          format: body.format || template.format,
          resolution: body.resolution || '1080p',
          fps: body.fps || template.fps,
          type: body.type || template.type,
          stage: 'edicao',
          pinned: Boolean(body.pinned)
        });
        timelineEngine.getTimeline(project.id);
        // nasce com o kit de marca padrão (antes dos textos do modelo, que já saem na marca)
        if (body.brand !== false) { try { await require('./src/core/brand-kits').brandKits.applyDefault(project.id); } catch (err) { console.warn('[brand] kit padrão:', err.message); } }
        if (template.operations?.length) {
          timelineEngine.applyOperations(project.id, template.operations, { client: 'web-ui', summary: `Modelo "${template.name}" aplicado` });
        }
        return sendJson(res, 201, { project: editorProjectSummary(project) });
      }
      // Presets de clipe: o visual de um clipe salvo com nome, para qualquer projeto
      if (pathname === '/api/clip-presets' || pathname.startsWith('/api/clip-presets/')) {
        const { clipPresets } = require('./src/core/clip-presets');
        const id = decodeURIComponent(pathname.slice('/api/clip-presets/'.length));
        try {
          if (pathname === '/api/clip-presets' && req.method === 'GET') return sendJson(res, 200, { presets: clipPresets.list() });
          if (pathname === '/api/clip-presets' && req.method === 'POST') return sendJson(res, 201, { preset: clipPresets.save(await readJsonBody(req, 1024 * 1024)) });
          if (id && req.method === 'DELETE') return sendJson(res, 200, clipPresets.remove(id));
        } catch (err) { return sendError(res, err.status || 400, err.message); }
      }
      // Kit de marca: logo, cores, fontes, estilo de legenda (aplicado por padrão em projetos novos)
      if (pathname.startsWith('/api/brand/')) {
        const { brandKits } = require('./src/core/brand-kits');
        const seg = pathname.slice('/api/brand/'.length).split('/').map(decodeURIComponent);
        if (seg[0] === 'kits') {
          if (seg.length === 1 && req.method === 'GET') return brandRoute(res, () => brandKits.list());
          if (seg.length === 1 && req.method === 'POST') return brandRoute(res, async () => brandKits.save({ ...(await readJsonBody(req)), id: undefined }), 201);
          if (seg.length === 2 && req.method === 'GET') return brandRoute(res, () => brandKits.get(seg[1]));
          if (seg.length === 2 && req.method === 'PATCH') return brandRoute(res, async () => brandKits.save({ ...(await readJsonBody(req)), id: seg[1] }));
          if (seg.length === 2 && req.method === 'DELETE') return brandRoute(res, () => brandKits.remove(seg[1]));
          if (seg.length === 3 && seg[2] === 'logo') {
            if (req.method === 'GET') {
              const file = brandKits.logoPath(seg[1]);
              if (!file) return sendError(res, 404, 'Sem logo');
              res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' });
              return fs.createReadStream(file).pipe(res);
            }
            if (req.method === 'POST') return brandRoute(res, async () => brandKits.setLogo(seg[1], { buffer: await readRawBody(req, 15 * 1024 * 1024) }));
            if (req.method === 'DELETE') return brandRoute(res, () => brandKits.clearLogo(seg[1]));
          }
        }
        if (seg[0] === 'fonts') {
          if (seg.length === 1 && req.method === 'GET') return brandRoute(res, () => ({ fonts: brandKits.fontList().map(f => ({ ...f, url: `/api/brand/fonts/${encodeURIComponent(f.file)}` })) }));
          if (seg.length === 1 && req.method === 'POST') return brandRoute(res, async () => brandKits.addFont({ name: url.searchParams.get('name'), buffer: await readRawBody(req) }), 201);
          if (seg.length === 2 && req.method === 'GET') {
            const file = brandKits.fontPath(seg[1]);
            if (!file || !fs.existsSync(file)) return sendError(res, 404, 'Fonte não encontrada');
            res.writeHead(200, { 'content-type': FONT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' });
            return fs.createReadStream(file).pipe(res);
          }
        }
        return sendError(res, 404, 'Rota de marca não encontrada');
      }
      // Modelos do usuário ("Salvar como modelo")
      if (pathname === '/api/templates' && req.method === 'GET') {
        return brandRoute(res, () => require('./src/core/project-templates').projectTemplates.list());
      }
      if (pathname.startsWith('/api/templates/')) {
        const { projectTemplates } = require('./src/core/project-templates');
        const tid = decodeURIComponent(pathname.slice('/api/templates/'.length));
        if (req.method === 'PATCH') return brandRoute(res, async () => projectTemplates.rename(tid, await readJsonBody(req)));
        if (req.method === 'DELETE') return brandRoute(res, () => projectTemplates.remove(tid));
        return sendError(res, 405, 'Método não suportado');
      }
      if (pathname === '/api/editor/fonts' && req.method === 'GET') {
        let families = ['Segoe UI', 'Arial', 'Georgia', 'Impact', 'Verdana', 'Times New Roman', 'Courier New', 'Trebuchet MS'];
        try { families = require('@napi-rs/canvas').GlobalFonts.families.map(x => x.family).sort(); } catch {}
        const symbols = /font ?awesome|material (design )?icons|^marlett$|webdings|wingdings|symbol|^mt extra$|^ms outlook$|ms reference specialty|^phosphor$|segoe mdl2|segoe fluent icons|holomdl2|^codicon/i;
        families = families.filter(f => !symbols.test(f));
        return sendJson(res, 200, { families });
      }

      // 3. Status, Capacidades, Sistema Desktop e Monitor MCP
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { status: 'ready', mcp: { enabled: true }, storage: STORAGE_ROOT, pid: process.pid, version: PKG_VERSION });
      }
      if (pathname === '/api/status' && req.method === 'GET') {
        await require('./src/integrations/tool-locator').getToolCapabilitiesAsync();
        const portNow = resolveReqPort(req);
        const caps = getStudioCapabilities();
        const state = storage.getState();
        const settings = getDesktopSettings();
        const launcher = resolveMcpLauncherBinary();
        const depSummary = await dependencyManager.verifyAll({ quick: true });
        return sendJson(res, 200, {
          node: caps.node || process.version,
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
          mcp: {
            enabled: true,
            httpEndpoint: `http://${HOST}:${portNow}/mcp`,
            stdioCommand: 'node src/mcp/stdio.js',
            stdioLauncher: launcher.path || null,
            toolCount: TOOL_DEFINITIONS.length,
            resourceTemplateCount: RESOURCE_TEMPLATES.length,
            promptCount: PROMPT_DEFINITIONS.length,
            activeSessions: listActiveMcpSessions()
          },
          desktop: {
            isDesktop: isDesktopMode(),
            version: PKG_VERSION,
            pid: process.pid,
            port: portNow,
            appDataDir: getAppDataDir(),
            installDir: getInstallDir(),
            runtimeDir: getRuntimeDir(),
            exportsDir: settings.exportsDir,
            onboardingCompleted: Boolean(settings.onboardingCompleted),
            whisperDefaultModel: settings.whisperDefaultModel || 'small'
          },
          dependencySummary: depSummary.summary,
          activeWorkspaceId: state.activeWorkspaceId,
          activeProjectId: state.activeProjectId,
          storage: STORAGE_ROOT
        });
      }

      if (pathname === '/api/capabilities' && req.method === 'GET') {
        await require('./src/integrations/tool-locator').getToolCapabilitiesAsync(url.searchParams.get('refresh') === '1');
        return sendJson(res, 200, getStudioCapabilities());
      }

      // 3b. Sistema, Dependências, Armazenamento, Whisper e Desktop Shell
      if (pathname === '/api/system/dependencies' && req.method === 'GET') {
        const quick = url.searchParams.get('full') !== '1';
        return sendJson(res, 200, await dependencyManager.verifyAll({ quick }));
      }

      if (pathname === '/api/system/dependencies/verify' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.componentId) {
          return sendJson(res, 200, await dependencyManager.verifyComponent(body.componentId));
        }
        return sendJson(res, 200, await dependencyManager.verifyAll({ quick: Boolean(body.quick) }));
      }

      if (pathname === '/api/system/dependencies/diagnose' && req.method === 'POST') {
        return sendJson(res, 200, await dependencyManager.runFullDiagnostics());
      }

      if (pathname === '/api/system/dependencies/repair' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await dependencyManager.repairComponent(body.componentId || body.id));
      }

      if (pathname === '/api/system/storage' && req.method === 'GET') {
        return sendJson(res, 200, await dependencyManager.getStorageUsage());
      }

      if (pathname === '/api/system/storage/cleanup-preview' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const activeProjectIds = getActiveDesktopJobs().map(j => j.projectId).filter(Boolean);
        return sendJson(res, 200, await dependencyManager.previewStorageCleanup({
          categories: body.categories,
          projectIds: body.projectIds,
          confirmExports: Boolean(body.confirmExports),
          confirmBackups: Boolean(body.confirmBackups),
          activeProjectIds
        }));
      }

      if (pathname === '/api/system/storage/cleanup' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const activeProjectIds = getActiveDesktopJobs().map(j => j.projectId).filter(Boolean);
        return sendJson(res, 200, await dependencyManager.executeStorageCleanup({
          categories: body.categories,
          projectIds: body.projectIds,
          confirmExports: Boolean(body.confirmExports),
          confirmBackups: Boolean(body.confirmBackups),
          activeProjectIds
        }));
      }

      if (pathname === '/api/system/cache/clear' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const activeProjectIds = getActiveDesktopJobs().map(j => j.projectId).filter(Boolean);
        return sendJson(res, 200, await dependencyManager.clearCache({
          ...(body || {}),
          activeProjectIds
        }));
      }

      if (pathname === '/api/system/recovery' && req.method === 'GET') {
        return sendJson(res, 200, backupRecoveryService.getSystemRecoveryReport());
      }

      if (pathname === '/api/system/recovery/dismiss' && req.method === 'POST') {
        return sendJson(res, 200, backupRecoveryService.dismissSystemRecoveryReport());
      }

      if (pathname === '/api/system/recovery/deleted' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, backups: storage.listDeletedProjectBackups() });
      }

      const deletedRestoreMatch = /^\/api\/system\/recovery\/deleted\/([\w.-]+)\/restore$/.exec(pathname);
      if (deletedRestoreMatch && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, backupRecoveryService.restoreDeletedProjectBackup(deletedRestoreMatch[1], { title: body.title }));
      }

      if (pathname === '/api/packages/inspect' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pkgPath = body.packagePath || body.path;
        if (!pkgPath) return sendError(res, 400, 'Informe "packagePath" para inspecionar o pacote .zip.', { code: 'INVALID_PACKAGE' });
        return sendJson(res, 200, await projectPackageService.inspectProjectPackage(pkgPath));
      }

      if (pathname === '/api/packages/import' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pkgPath = body.packagePath || body.path;
        if (!pkgPath) return sendError(res, 400, 'Informe "packagePath" para importar o pacote .zip.', { code: 'INVALID_PACKAGE' });
        const result = await projectPackageService.importProjectPackage(pkgPath, {
          conflictPolicy: body.conflictPolicy || 'new_project',
          confirmReplace: Boolean(body.confirmReplace),
          customTitle: body.customTitle || body.title,
          pinned: body.pinned,
          searchMediaDirectory: body.searchMediaDirectory,
          client: body.client || 'web-ui'
        });
        const importedSummary = result.project ? editorProjectSummary(result.project) : null;
        // pacote que chegou por arrastar-e-soltar fica numa pasta temporária: some depois de importado
        if (path.dirname(path.resolve(pkgPath)) === INCOMING_PACKAGES_DIR) fsp.rm(pkgPath, { force: true }).catch(() => {});
        return sendJson(res, 201, { ...result, summary: importedSummary });
      }

      // Pacote .zip solto na janela: o WebView não entrega o caminho do arquivo, então os bytes sobem para uma pasta temporária.
      if (pathname === '/api/packages/upload' && req.method === 'POST') {
        const original = cleanFileName(url.searchParams.get('name') || 'pacote.zip');
        if (!/\.zip$/i.test(original)) return sendError(res, 415, 'Solte um pacote .zip exportado pelo Phanes.', { code: 'INVALID_PACKAGE' });
        if ((+req.headers['content-length'] || 0) > MAX_UPLOAD_BYTES) return sendError(res, 413, 'Pacote excede o limite de 8 GB');
        await fsp.mkdir(INCOMING_PACKAGES_DIR, { recursive: true });
        for (const name of await fsp.readdir(INCOMING_PACKAGES_DIR).catch(() => [])) { // sobras de importações canceladas
          const full = path.join(INCOMING_PACKAGES_DIR, name);
          const st = await fsp.stat(full).catch(() => null);
          if (st && Date.now() - st.mtimeMs > 24 * 3600 * 1000) await fsp.rm(full, { force: true }).catch(() => {});
        }
        const dest = path.join(INCOMING_PACKAGES_DIR, `${uid('pkg')}_${original}`);
        const limit = new Transform({
          transform(chunk, enc, cb) {
            this.total = (this.total || 0) + chunk.length;
            cb(this.total > MAX_UPLOAD_BYTES ? new Error('Pacote excede 8 GB') : null, chunk);
          }
        });
        try { await pipeline(req, limit, fs.createWriteStream(dest, { flags: 'wx' })); }
        catch (err) { await fsp.rm(dest, { force: true }); throw err; }
        return sendJson(res, 200, { ok: true, packagePath: dest, name: original });
      }

      if (pathname === '/api/system/settings' && req.method === 'GET') {
        const settings = getDesktopSettings();
        return sendJson(res, 200, { ok: true, ...settings, settings });
      }

      if (pathname === '/api/system/settings' && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST')) {
        const body = await readJsonBody(req);
        const patch = body.settings && typeof body.settings === 'object' ? body.settings : body;
        const saved = saveDesktopSettings(patch);
        return sendJson(res, 200, { ok: true, ...saved, settings: saved });
      }

      if (pathname === '/api/whisper/models' && req.method === 'GET') {
        return sendJson(res, 200, whisperModelManager.listModels());
      }

      // recursos opcionais (modelos grandes instalados e removidos pela pessoa)
      if (pathname === '/api/addons' && req.method === 'GET') {
        return sendJson(res, 200, require('./src/core/addons').addonStatus());
      }
      const addonMatch = /^\/api\/addons\/([a-z]+)(?:\/(install|cancel))?$/.exec(pathname);
      if (addonMatch) {
        const addons = require('./src/core/addons');
        const [, id, action] = addonMatch;
        if (action === 'install' && req.method === 'POST') { await readJsonBody(req); return sendJson(res, 202, addons.installAddon(id, { confirm: true })); }
        if (action === 'cancel' && req.method === 'POST') return sendJson(res, 200, { ok: true, addon: addons.cancelAddon(id) });
        if (!action && req.method === 'DELETE') return sendJson(res, 200, addons.removeAddon(id, { confirm: true }));
        if (!action && req.method === 'GET') return sendJson(res, 200, addons.addonStatus(id));
      }

      if (pathname === '/api/whisper/models/default' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const modelId = body.modelId || body.id || body.model;
        return sendJson(res, 200, whisperModelManager.setDefaultModel(modelId));
      }

      const whisperActionMatch = /^\/api\/whisper\/models\/([\w.-]+)\/(download|cancel)$/.exec(pathname);
      if (whisperActionMatch && req.method === 'POST') {
        const [, modelId, action] = whisperActionMatch;
        if (action === 'download') {
          const body = await readJsonBody(req);
          const result = whisperModelManager.startDownload(modelId, { force: Boolean(body.force) });
          return sendJson(res, result.started ? 202 : 200, { ok: true, ...result });
        }
        return sendJson(res, 200, { ok: true, model: whisperModelManager.cancelDownload(modelId) });
      }

      const whisperItemMatch = /^\/api\/whisper\/models\/([\w.-]+)$/.exec(pathname);
      if (whisperItemMatch && req.method === 'DELETE') {
        const includeHfCache = url.searchParams.get('includeHfCache') === '1';
        return sendJson(res, 200, await whisperModelManager.deleteModel(whisperItemMatch[1], { includeHfCache }));
      }

      if (pathname === '/api/mcp/integration-info' && req.method === 'GET') {
        return sendJson(res, 200, buildMcpIntegrationInfo(resolveReqPort(req)));
      }

      if (pathname === '/api/mcp/test-connection' && req.method === 'POST') {
        return sendJson(res, 200, await performMcpSelfTest(resolveReqPort(req)));
      }

      if (pathname === '/api/desktop/active-jobs' && req.method === 'GET') {
        const jobs = getActiveDesktopJobs();
        return sendJson(res, 200, {
          ok: true,
          hasActiveJobs: jobs.length > 0,
          activeCount: jobs.length,
          jobs
        });
      }
      const activeJobCancel = /^\/api\/desktop\/active-jobs\/([\w-]+)\/cancel$/.exec(pathname);
      if (activeJobCancel && req.method === 'POST') {
        const result = cancelActiveDesktopJob(activeJobCancel[1]);
        return sendJson(res, result.ok ? 200 : 409, result.ok ? result : { ...result, error: result.code === 'JOB_NOT_ACTIVE' ? 'O job já terminou' : 'Este tipo de tarefa não pode ser cancelado aqui' });
      }

      const projectEvents = /^\/api\/projects\/([\w-]+)\/events$/.exec(pathname);
      if (projectEvents && req.method === 'GET') return serveProjectEvents(req, res, projectEvents[1]);

      if (pathname === '/api/desktop/open-path' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { resolved, reveal } = resolveSafeOpenTarget(body);
        openPathInExplorer(resolved, reveal);
        return sendJson(res, 200, { ok: true, openedPath: resolved, reveal });
      }

      if (pathname === '/api/desktop/open-file' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const resolved = resolveDesktopMediaFile(body);
        openFileInDefaultApp(resolved);
        return sendJson(res, 200, { ok: true, openedPath: resolved });
      }

      if (pathname === '/api/desktop/copy-file' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await copyDesktopFile(body);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/desktop/validate-dir' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rawDir = String(body.path || body.dirPath || '').trim();
        if (!rawDir || !path.isAbsolute(rawDir) || /^\\\\[^?]/.test(rawDir)) {
          return sendError(res, 400, 'Caminho de pasta inválido: informe um caminho absoluto.', {
            code: 'INVALID_DIRECTORY_PATH'
          });
        }
        const createIfMissing = body.createIfMissing !== undefined ? Boolean(body.createIfMissing) : false;
        const result = validateDirectory(rawDir, { createIfMissing });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/desktop/check-export-target' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const settings = getDesktopSettings();
        let pid = null;
        if (body.projectId) {
          pid = safeId(body.projectId);
          if (!pid) {
            return sendError(res, 400, 'projectId inválido.', { code: 'INVALID_PROJECT' });
          }
        }
        const rawOutDir = typeof body.outputDir === 'string' ? body.outputDir.trim() : '';
        if (rawOutDir && (!path.isAbsolute(rawOutDir) || /[\0\r\n]/.test(rawOutDir) || /^\\\\[^?]/.test(rawOutDir))) {
          return sendError(res, 400, 'Pasta de saída inválida: informe um caminho absoluto.', {
            code: 'INVALID_OUTPUT_DIR'
          });
        }
        const fallbackDir = settings.exportsDir || (pid ? storage.projectPaths(pid).exports : path.join(STORAGE_ROOT, 'exports'));
        const resolvedDir = path.resolve(rawOutDir || fallbackDir);
        const projectObj = pid ? storage.getProject(pid) : null;
        const fileName = require('./src/core/export-formats').exportFileName(body.fileName || body.outputFileName, projectObj?.title || pid || 'video-exportado', body.format);
        const fullPath = path.join(resolvedDir, fileName);
        const writeCheck = checkDirectoryWritable(resolvedDir);
        const exists = fs.existsSync(fullPath);
        return sendJson(res, 200, {
          ok: true,
          fullPath,
          outputDir: resolvedDir,
          fileName,
          exists,
          writable: writeCheck.writable,
          ...(writeCheck.error ? { error: writeCheck.error } : {})
        });
      }

      if (pathname === '/api/desktop/pick-path' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const picked = await pickPathNativeDialog(body);
        if (!picked || picked.cancelled || !picked.path) {
          return sendJson(res, 200, { ok: true, cancelled: true, path: null });
        }
        return sendJson(res, 200, { ok: true, cancelled: false, path: picked.path });
      }

      if (pathname === '/api/desktop/shutdown' && req.method === 'POST') {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          try { require('./src/core/voice-service').voiceService.shutdown(); } catch {}
          try { storage.flushOnShutdown(); } catch {}
          for (const entry of httpTransports.values()) {
            try { entry.transport.close(); } catch {}
          }
          if (typeof options.onShutdown === 'function') {
            options.onShutdown();
            return;
          }
          try {
            serverInstance.close(() => {
              if (!options.disableProcessExit) process.exit(0);
            });
          } catch {}
          if (!options.disableProcessExit) {
            setTimeout(() => process.exit(0), 600).unref();
          }
        }, 40);
        return;
      }

      if (pathname === '/api/mcp/monitor' && req.method === 'GET') {
        const portNow = resolveReqPort(req);
        const state = storage.getState();
        return sendJson(res, 200, {
          serverName: 'phanes',
          version: PKG_VERSION,
          transports: {
            stdio: { command: 'node', args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')] },
            streamableHttp: { url: `http://${HOST}:${portNow}/mcp` }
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
                const still = await renderService.renderStill(projectId, Math.min(1, (tl.duration || 0) / 2), {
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
            const result = await projectPackageService.exportProjectPackage(projectId, {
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
          const sequences = require('./src/core/sequences');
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
          const copy = storage.duplicateProject(projectId, { title: body.title });
          try { await mediaService.listMedia(copy.id); } catch {}
          return sendJson(res, 201, { project: editorProjectSummary(copy) });
        }

        if (sub1 === 'media' && sub2 === 'relink-scan' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = migrationService.scanRelinkCandidates(storage, projectId, {
            searchDirectory: body.searchDirectory || body.dirPath || body.directory,
            maxDepth: body.maxDepth
          });
          return sendJson(res, 200, result);
        }

        if (sub1 === 'media' && sub2 === 'relink' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = migrationService.relinkProjectMedia(storage, projectId, body);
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
          const cached = await require('./src/core/voice-processing').ensureDenoisedAudio(pid, mediaName, { nrDb, noiseFloorDb });
          return await streamFileWithRange(req, res, cached.file, path.basename(cached.file));
        }

        if (sub1 === 'audio' && sub2 === 'calibrate-voice' && !sub3 && req.method === 'POST') {
          const pid = safeId(projectId);
          if (!pid || !storage.getProject(pid)) return sendError(res, 404, 'Projeto não encontrado');
          const body = await readJsonBody(req);
          const tl = timelineEngine.getTimeline(pid);
          const clip = body.clipId ? tl.clips.find(c => c.id === body.clipId) : null;
          if (body.clipId && !clip) return sendError(res, 404, `Clipe não encontrado: ${body.clipId}`);
          const mediaName = clip?.mediaName || body.mediaName;
          if (!mediaName) return sendError(res, 400, 'Informe clipId ou mediaName para calibrar a voz');
          const file = mediaService.resolveMediaFile(pid, mediaName);
          const vp = require('./src/core/voice-processing');
          const overrides = body.denoise !== undefined ? { denoise: body.denoise } : {};
          const analysis = vp.analyze([file], overrides);
          const voice = { ...analysis.chain, enabled: true };
          let tlRes = null;
          if (clip) {
            try {
              tlRes = timelineEngine.applyOperations(pid, [
                { type: 'setClip', clipId: clip.id, audio: { voice } }
              ], {
                expectedRevision: body.expectedRevision,
                client: 'web-ui',
                transport: 'rest-api',
                tool: 'voice_calibrate',
                summary: `Studio Sound calibrado em "${clip.label || clip.id}"`
              });
            } catch (err) {
              if (err.code === 'REVISION_CONFLICT' || err.name === 'RevisionConflictError') {
                return sendError(res, 409, err.message, { code: 'REVISION_CONFLICT', expectedRevision: err.expectedRevision, currentRevision: err.currentRevision });
              }
              throw err;
            }
          }
          return sendJson(res, 200, {
            ok: true,
            projectId: pid,
            clipId: clip?.id || null,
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

        if (sub1 === 'tracking' && sub2 === 'paths' && req.method === 'GET') {
          return sendJson(res, 200, { paths: require('./src/core/motion-track').motionTrack.list(projectId) });
        }
        if (sub1 === 'tracking' && sub2 === 'paths' && req.method === 'POST') {
          const input = await readJsonBody(req);
          const clip = timelineEngine.getTimeline(projectId).clips.find(c => c.id === input.clipId);
          if (!clip?.mediaName || clip.type === 'audio' || clip.subject || clip.freeze) return sendError(res, 400, 'Selecione um clipe de vídeo para rastrear.');
          const C = require('./src/core/compositor');
          const at = C.sourceTime(clip, C.clamp((Number(input.time) || 0) - clip.start, 0, Math.max(0, clip.duration - 0.04)));
          const result = await require('./src/core/motion-track').motionTrack.track(projectId, {
            mediaName: clip.mediaName, rect: input.rect, at, from: Math.max(C.sourceTime(clip, 0), at - 15),
            to: Math.min(C.sourceTime(clip, clip.duration), at + 15), label: 'Região selecionada'
          }, { client: 'desktop-user' });
          return sendJson(res, 200, result);
        }
        // fixar num objeto: o clipe segue a região (posição e tamanho); soltar e refazer usam o vínculo salvo no clipe
        if (sub1 === 'tracking' && ['pin', 'unpin', 'repin'].includes(sub2) && req.method === 'POST') {
          const { motionTrack } = require('./src/core/motion-track');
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
          const { lutService } = require('./src/core/lut-service');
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
          const { executeDirectorTool } = require('./src/mcp/tools/director');
          const out = await executeDirectorTool(sub2, { ...body, projectId }, { clientName: 'web-ui', transport: 'web' });
          if (out && typeof out === 'object') { delete out._audio; if (!body.images) delete out._images; }
          return sendJson(res, 200, out);
        }
        // marca do projeto: aplica um kit (kitId null tira)
        if (sub1 === 'brand' && !sub2 && req.method === 'POST') {
          return brandRoute(res, async () => {
            const body = await readJsonBody(req);
            const r = await require('./src/core/brand-kits').brandKits.applyToProject(projectId, body.kitId || null, { restyle: body.restyle !== false, logo: body.logo !== false, expectedRevision: body.expectedRevision, client: 'web-ui' });
            return { ok: true, timeline: r.timeline, brand: r.brand };
          });
        }
        // salvar como modelo: GET mostra as mídias e a gravação sugerida, POST salva; fill põe a gravação no espaço
        if (sub1 === 'template') {
          const { projectTemplates } = require('./src/core/project-templates');
          if (!sub2 && req.method === 'GET') return brandRoute(res, () => projectTemplates.inspect(projectId));
          if (!sub2 && req.method === 'POST') return brandRoute(res, async () => { const b = await readJsonBody(req); return projectTemplates.save(projectId, { name: b.name, description: b.description, contentMedia: b.contentMedia, id: b.replaceId || null }); }, 201);
          if (sub2 === 'fill' && req.method === 'POST') return brandRoute(res, async () => { const b = await readJsonBody(req); const r = projectTemplates.fill(projectId, b.mediaNames, { client: 'web-ui', expectedRevision: b.expectedRevision }); return { ok: true, timeline: r.timeline }; });
        }
        // "Copiar para o agente": a referência que a pessoa cola no chat
        if (sub1 === 'focus' && sub2 === 'reference' && req.method === 'POST') {
          try { return sendJson(res, 200, require('./src/core/editor-focus').editorFocus.makeRef(projectId, await readJsonBody(req))); }
          catch (err) { if (err.status) return sendError(res, err.status, err.message, { code: err.code }); throw err; }
        }
        // o que o agente fez: sessões (MCP) e desfazer uma sessão inteira
        if (sub1 === 'agent-sessions') {
          const { agentSessions } = require('./src/core/agent-sessions');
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
          const r = await require('./src/core/reverse-clip').toggleReverse(projectId, String(body.clipId || ''), { client: 'web-ui' });
          return sendJson(res, 200, { ...r, timeline: timelineEngine.getTimeline(projectId) });
        }

        // limpeza de imagem e câmera lenta suave: geram a mídia tratada do trecho e trocam no clipe (ou voltam)
        if (sub1 === 'clips' && (sub2 === 'clean-image' || sub2 === 'smooth-slow') && req.method === 'POST') {
          const body = await readJsonBody(req);
          const derive = require('./src/core/clip-derive');
          const opts = sub2 === 'clean-image' ? { denoise: body.denoise, deflicker: body.deflicker === true, deband: body.deband === true } : { on: typeof body.on === 'boolean' ? body.on : undefined };
          return sendJson(res, 202, derive.start(projectId, String(body.clipId || ''), sub2 === 'clean-image' ? 'clean' : 'smooth', opts, { client: 'web-ui' }));
        }
        if (sub1 === 'clips' && sub2 === 'derive') {
          const derive = require('./src/core/clip-derive');
          if (req.method === 'GET') return sendJson(res, 200, derive.status(projectId, String(url.searchParams.get('clipId') || '')));
          if (req.method === 'DELETE') return sendJson(res, 200, derive.cancel(projectId, String(url.searchParams.get('clipId') || '')));
        }

        // versões em outros formatos (9:16, 1:1, 4:5…), cada uma reenquadrada
        if (sub1 === 'formats' && !sub2) {
          const { formatVersions } = require('./src/core/format-versions');
          if (req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, formatVersions.start(projectId, body.formats)); }
          if (req.method === 'GET') return sendJson(res, 200, formatVersions.status(projectId));
        }

        // ajustar a música ao vídeo: corta ou repete compassos para o final cair no fim do vídeo
        if (sub1 === 'music' && sub2 === 'fit' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const r = await require('./src/core/music-fit').fitMusic(projectId, String(body.clipId || ''), { end: body.end, dryRun: Boolean(body.dryRun), client: 'web-ui' });
          return sendJson(res, 200, { ...r, timeline: body.dryRun ? undefined : timelineEngine.getTimeline(projectId) });
        }

        // separar voz e música (recurso opcional): job por mídia, depois aplica no clipe
        if (sub1 === 'stems') {
          const { stemsService } = require('./src/core/stems-service');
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
          const r = await require('./src/core/color-match').matchColor(projectId, {
            referenceClipId: String(body.referenceClipId || ''), clipIds: Array.isArray(body.clipIds) ? body.clipIds : [], all: body.all === true,
            strength: body.strength, keepLook: body.keepLook === true, dryRun: body.dryRun === true, expectedRevision: body.expectedRevision
          }, { client: 'web-ui' });
          return sendJson(res, 200, { ...r, timeline: r.applied ? timelineEngine.getTimeline(projectId) : undefined });
        }

        // igualar o timbre de clipes a uma referência (EQ por clipe; off tira)
        if (sub1 === 'timbre-match' && !sub2 && req.method === 'POST') {
          const body = await readJsonBody(req);
          const r = await require('./src/core/audio-match').matchTimbre(projectId, {
            referenceClipId: String(body.referenceClipId || ''), clipIds: Array.isArray(body.clipIds) ? body.clipIds.map(String) : [], off: body.off === true,
            strength: body.strength, sameMedia: body.sameMedia !== false, dryRun: body.dryRun === true, expectedRevision: body.expectedRevision
          }, { client: 'web-ui' });
          return sendJson(res, 200, { ...r, timeline: r.applied ? timelineEngine.getTimeline(projectId) : undefined });
        }

        // multicam automático: corta para a câmera de quem fala (pelo volume de cada câmera ou pelos turnos de fala)
        if (sub1 === 'multicam' && sub2 === 'auto' && req.method === 'POST') {
          const body = await readJsonBody(req);
          try {
            const r = await require('./src/core/multicam-auto').autoSwitch(projectId, {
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
          const r = await require('./src/core/multicam-service').createMulticam(projectId, {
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
          const cs = require('./src/core/compound-service');
          if (sub2 === 'open') {
            const r = cs.openCompound(projectId, { clipId: body.clipId ? String(body.clipId) : undefined, compoundId: body.compoundId ? String(body.compoundId) : undefined, client: 'web-ui' });
            return sendJson(res, 200, { ...r, timeline: { ...timelineEngine.getTimeline(projectId), sequence: r.active } });
          }
          const r = await cs.closeCompound(projectId, { discard: body.discard === true, sequenceId: body.sequenceId ? String(body.sequenceId) : undefined }, { client: 'web-ui' });
          return sendJson(res, 200, { ...r, timeline: { ...r.timeline, sequence: r.active } });
        }
        if (sub1 === 'compound' && req.method === 'POST' && (!sub2 || sub2 === 'break')) {
          const body = await readJsonBody(req);
          const cs = require('./src/core/compound-service');
          const r = sub2 === 'break'
            ? cs.breakCompound(projectId, { clipId: String(body.clipId || ''), expectedRevision: body.expectedRevision }, { client: 'web-ui' })
            : await cs.createCompound(projectId, { clipIds: Array.isArray(body.clipIds) ? body.clipIds.map(String) : [], name: body.name ? String(body.name) : undefined, expectedRevision: body.expectedRevision }, { client: 'web-ui' });
          return sendJson(res, 200, r);
        }

        // busca por conteúdo da imagem (recurso opcional "search"): buscar, indexar em segundo plano e miniatura do instante
        if (sub1 === 'visual-search') {
          const vs = require('./src/core/visual-search');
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
          const { faceBlur } = require('./src/core/face-blur');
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
          const { objectMask } = require('./src/core/object-mask');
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
          const { cutoutService } = require('./src/core/cutout-service');
          if (req.method === 'POST') { const body = await readJsonBody(req); return sendJson(res, 202, cutoutService.start(projectId, String(body.clipId || ''), { client: 'web-ui' })); }
          if (req.method === 'GET') return sendJson(res, 200, cutoutService.status(projectId, String(url.searchParams.get('clipId') || '')));
        }

        // pacote copiável: textos prontos por rede (nada é enviado)
        if (sub1 === 'publish' && sub2 === 'copy') {
          const { copyPackage, saveCopyInput } = require('./src/integrations/publish-adapter');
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

      // 5. Rotas de Mídia, Upload e Jobs (Compatíveis com Web UI e fluxos existentes)
      // Prévia de um som do catálogo (mesmo arquivo materializado que entra na timeline).
      if (pathname === '/api/voice' && req.method === 'GET') {
        const { voiceService } = require('./src/core/voice-service');
        const pid = url.searchParams.get('project');
        return sendJson(res, 200, { ...require('./src/core/tts-model-manager').status(), ...voiceService.voices({ language: url.searchParams.get('language') || 'Portuguese', locale: url.searchParams.get('locale') || undefined, cloneMode: url.searchParams.get('cloneMode') || undefined }), ...(pid ? voiceService.list(pid) : {}), providerState: require('./src/core/tts-provider').ttsProvider.status() });
      }
      // Quadro kanban e roteiros: a interface usa as mesmas operações que os agentes (kanban_board, script_documents).
      if (pathname === '/api/organizer/revision' && req.method === 'GET') {
        // o Calendário do quadro mostra também as publicações com data: a revisão delas vem junto
        let publishingRevision = 0;
        try { publishingRevision = require('./src/core/publishing').revision(); } catch {}
        return sendJson(res, 200, { ...require('./src/core/organizer').revisions(), publishing: publishingRevision });
      }
      // Publicação: contas das redes e publicações. Esta rota é a interface do usuário: é por ela que ele conecta a conta
      // e aprova o envio. Os agentes usam a ferramenta MCP "publishing", que não tem essas ações.
      if (pathname === '/api/publishing' && req.method === 'GET') {
        return sendJson(res, 200, require('./src/core/publishing').overview());
      }
      if (pathname === '/api/publishing' && req.method === 'POST') {
        try { return sendJson(res, 200, await handlePublishingAction(await readJsonBody(req))); }
        catch (err) {
          if (!(err instanceof require('./src/core/publishing').PublishError) && err.code !== 'VAULT_UNAVAILABLE') throw err;
          return sendError(res, mapErrorStatus(err), err.message, { code: err.code, ...(err.field ? { field: err.field } : {}), ...(err.errors ? { errors: err.errors } : {}), ...(err.retryAt ? { retryAt: err.retryAt } : {}) });
        }
      }
      if (pathname === '/api/publishing/avatar' && req.method === 'GET') {
        const file = require('./src/core/publishing').avatarFile(String(url.searchParams.get('account') || ''));
        if (!file) return sendError(res, 404, 'Sem foto');
        return await streamFileWithRange(req, res, file, path.basename(file));
      }
      if (pathname === '/api/publishing/thumbnail' && req.method === 'GET') {
        const file = require('./src/core/publishing').thumbnailFile(String(url.searchParams.get('id') || ''), url.searchParams.get('variant') || null);
        if (!file) return sendError(res, 404, 'Sem miniatura');
        return await streamFileWithRange(req, res, file, path.basename(file));
      }
      // Exportar um texto (página Textos) para o arquivo que a pessoa escolheu no diálogo de salvar: .md como está, .txt sem formatação.
      if (pathname === '/api/organizer/export' && req.method === 'POST') {
        const { script, format, path: dest } = await readJsonBody(req);
        if (typeof dest !== 'string' || !path.isAbsolute(dest)) return sendError(res, 400, 'Caminho inválido');
        const ext = format === 'txt' ? '.txt' : '.md';
        const target = /\.(md|markdown|txt)$/i.test(dest) ? dest : `${dest}${ext}`;
        const doc = require('./src/core/organizer').getScript(script);
        const markup = require('./src/core/script-markup');
        const content = ext === '.txt' ? `${doc.title}\n\n${markup.plainText(doc.body)}` : (doc.body.endsWith('\n') ? doc.body : `${doc.body}\n`);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, content, 'utf8');
        return sendJson(res, 200, { ok: true, path: target });
      }
      if (pathname === '/api/organizer' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { tool, ...args } = body;
        if (!['kanban_board', 'script_documents'].includes(tool)) return sendJson(res, 400, { error: 'Domínio de organização inválido' });
        return sendJson(res, 200, await require('./src/mcp/tools').executeMcpTool(tool, args, { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit'] }));
      }
      // Acabamento pela interface (tratamento de áudio, edição por texto, miniaturas, cortes verticais): as mesmas
      // ferramentas que o agente usa pelo MCP, chamadas como o usuário.
      if (pathname === '/api/finishing' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { tool, ...args } = body;
        if (!require('./src/mcp/schemas/finishing').FINISHING_TOOL_NAMES.includes(tool)) return sendJson(res, 400, { error: 'Ferramenta de acabamento inválida' });
        // imagens em base64 são para o agente; a interface busca os arquivos pela rota própria
        const scopes = tool === 'vertical_cuts' ? ['read', 'edit', 'render'] : ['read', 'edit'];
        const { _images, _audio, ...out } = (await require('./src/mcp/tools').executeMcpTool(tool, args, { clientName: 'web-ui', transport: 'web', scopes })) || {};
        return sendJson(res, 200, out);
      }
      // LUT de cor do projeto (.cube) para o preview aplicar a mesma tabela da exportação
      if (pathname === '/api/color/lut' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = String(url.searchParams.get('name') || '');
        const cg = require('./src/core/color-grade');
        if (!pid || !cg.NAME_RE.test(name) || name.startsWith('.')) return sendError(res, 400, 'Parâmetros inválidos');
        let file;
        try { file = cg.resolve(pid, name); } catch { return sendError(res, 404, 'LUT não encontrada'); }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-cache' });
        return fs.createReadStream(file).pipe(res);
      }
      // miniaturas criadas no programa (candidatas em <projeto>/thumbnails/)
      if (pathname === '/api/thumbnails/file' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const id = String(url.searchParams.get('id') || '');
        if (!pid || !/^th-[a-f0-9]{10}$/.test(id)) return sendError(res, 400, 'Parâmetros inválidos');
        const file = require('./src/core/thumbnail-studio').fileFor(pid, id);
        if (!fs.existsSync(file)) return sendError(res, 404, 'Miniatura não encontrada');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=86400, immutable' });
        return fs.createReadStream(file).pipe(res);
      }
      // cortes verticais: prévia 9:16 de um instante da timeline longa (cache no projeto)
      if (pathname === '/api/vertical-cuts/poster' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const t = Number(url.searchParams.get('t'));
        if (!pid || !Number.isFinite(t) || t < 0) return sendError(res, 400, 'Parâmetros inválidos');
        let file;
        try { file = await require('./src/core/vertical-cuts').poster(pid, t); }
        catch (err) { return sendError(res, err.status || 500, err.message || 'Falha na prévia'); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=3600' });
        return fs.createReadStream(file).pipe(res);
      }
      // áudio limpo: estado (e geração em segundo plano) de vários pares mídia + limpeza, e o arquivo para o preview
      if (pathname === '/api/audio/clean' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid) return sendError(res, 400, 'Projeto inválido');
        const ac = require('./src/core/audio-cleanup');
        const items = [];
        for (const it of (Array.isArray(body.items) ? body.items : []).slice(0, 40)) {
          try { const r = await ac.ensure(pid, String(it.mediaName || ''), it.spec); items.push({ mediaName: it.mediaName, status: r.status, key: r.key || null, progress: r.progress ?? null, error: r.error || null }); }
          catch (err) { items.push({ mediaName: it.mediaName, status: 'failed', error: String(err.message || err).slice(0, 200) }); }
        }
        return sendJson(res, 200, { items });
      }
      // vídeo estabilizado: estado (e geração em segundo plano) dos clipes e o arquivo derivado para o preview
      if (pathname === '/api/video/stabilize' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid) return sendError(res, 400, 'Projeto inválido');
        const st = require('./src/core/stabilize');
        const tl = timelineEngine.getTimeline(pid);
        const items = [];
        for (const id of (Array.isArray(body.clipIds) ? body.clipIds : []).slice(0, 40)) {
          const clip = (tl.clips || []).find(c => c.id === String(id));
          if (!clip) { items.push({ clipId: id, status: 'off' }); continue; }
          try { const r = await st.ensure(pid, clip); items.push({ clipId: id, status: r.status, key: r.key || null, offset: r.offset ?? null, end: r.end ?? null, progress: r.progress ?? null, error: r.error || null, mediaName: clip.mediaName }); }
          catch (err) { items.push({ clipId: id, status: 'failed', error: String(err.message || err).slice(0, 200) }); }
        }
        return sendJson(res, 200, { items });
      }
      if (pathname === '/api/video/stabilized-file' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        const key = String(url.searchParams.get('key') || '');
        if (!pid || !name || !/^[a-f0-9]{16}$/.test(key)) return sendError(res, 400, 'Parâmetros inválidos');
        return await streamFileWithRange(req, res, require('./src/core/stabilize').fileFor(pid, path.basename(name), key), 'stabilized.mp4');
      }
      // espectro de uma mídia para o visualizador de áudio (analisa uma vez e guarda em cache)
      if (pathname === '/api/audio/spectrum' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        if (!pid || !name) return sendError(res, 400, 'Parâmetros inválidos');
        return sendJson(res, 200, await require('./src/core/audio-spectrum').ensure(pid, path.basename(name)));
      }
      if (pathname === '/api/audio/clean-file' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        const name = url.searchParams.get('name');
        const key = String(url.searchParams.get('key') || '');
        if (!pid || !name || !/^[a-f0-9]{16}$/.test(key)) return sendError(res, 400, 'Parâmetros inválidos');
        return await streamFileWithRange(req, res, require('./src/core/audio-cleanup').fileFor(pid, path.basename(name), key), 'clean.flac');
      }
      if (pathname === '/api/voice' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { tool, ...args } = body;
        if (!['voice_models', 'voice_library', 'voice_narration'].includes(tool)) return sendJson(res, 400, { error: 'Domínio de voz inválido' });
        return sendJson(res, 200, await require('./src/mcp/tools').executeMcpTool(tool, args, { clientName: 'voice-studio-ui', transport: 'http', scopes: ['read', 'edit'] }));
      }
      const sndAudio = /^\/api\/sound-library\/([\w.-]+)\/audio$/.exec(pathname);
      if (sndAudio && req.method === 'GET') {
        const lib = require('./src/core/sound-library');
        const snd = lib.getSound(sndAudio[1]);
        if (!snd) return sendError(res, 404, 'Som inexistente na biblioteca');
        const mat = lib.materializeSound(snd.id, { duration: snd.variableDuration ? 20 : undefined });
        return await streamFileWithRange(req, res, mat.file, mat.fileName);
      }
      // bibliotecas profissionais: o usuário baixa da página oficial; aqui só detecta e importa os zips dele
      if (pathname === '/api/sound-sources' && req.method === 'GET') {
        return sendJson(res, 200, { sources: require('./src/core/sound-sources').status() });
      }
      const srcAct = /^\/api\/sound-sources\/([\w-]+)\/(detect|import)$/.exec(pathname);
      if (srcAct && req.method === 'POST') {
        const body = await readJsonBody(req);
        const ss = require('./src/core/sound-sources');
        if (srcAct[2] === 'detect') return sendJson(res, 200, ss.detect(srcAct[1], { dir: body.dir }));
        return sendJson(res, 200, ss.importSource(srcAct[1], { dir: body.dir, confirmLicense: body.confirmLicense === true, allowPartial: body.allowPartial === true }));
      }
      if (pathname === '/api/sound-library-local/audio' && req.method === 'GET') {
        const item = require('./src/core/sound-design-service').soundDesignService.findLocal(String(url.searchParams.get('id') || ''));
        if (!item?.file) return sendError(res, 404, 'Som local não encontrado');
        return await streamFileWithRange(req, res, item.file, require('node:path').basename(item.file));
      }
      if (pathname === '/api/sound-library' && req.method === 'GET') {
        return sendJson(res, 200, { sounds: require('./src/core/sound-library').listSounds({ category: url.searchParams.get('category') || undefined }) });
      }
      if (pathname === '/api/media' && req.method === 'GET') {
        const pid = safeId(url.searchParams.get('project'));
        if (!pid) return sendError(res, 400, 'Projeto inválido');
        const rawMedias = await mediaService.listMedia(pid);
        let tl = null;
        try { tl = timelineEngine.getTimeline(pid); } catch {}
        return sendJson(res, 200, migrationService.augmentProjectMediasWithMissing(storage, pid, rawMedias, tl));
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
        let storedName = `${uid('m')}_${original}`;
        let destPath = path.join(paths.raw, storedName);

        const byteCounter = new Transform({
          transform(chunk, enc, cb) {
            this.total = (this.total || 0) + chunk.length;
            if (this.total > MAX_UPLOAD_BYTES) cb(new Error('Arquivo excede 8 GB'));
            else cb(null, chunk);
          }
        });

        // grava com outro nome e só troca quando o envio chega inteiro: uma queda no meio não deixa meia mídia na
        // biblioteca (o .tmp some na próxima abertura do projeto, media-service.listMedia)
        const partPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
        try {
          await pipeline(req, byteCounter, fs.createWriteStream(partPath, { flags: 'wx' }));
          await fsp.rename(partPath, destPath);
        } catch (err) {
          await fsp.rm(partPath, { force: true });
          throw storageWriteFailure(err, destPath, { subject: 'a mídia não foi importada', retry: 'importe de novo' });
        }

        // Lottie: o arquivo enviado vira um vídeo com transparência e o .json/.lottie não fica na biblioteca
        if (/\.(json|lottie)$/i.test(original)) {
          try {
            const made = await mediaService.importLocalMedia(pid, destPath, { targetName: original, proxy: false });
            await fsp.rm(destPath, { force: true });
            storedName = made.media.name;
            destPath = path.join(paths.raw, storedName);
          } catch (err) {
            await fsp.rm(destPath, { force: true });
            if (!err.code) throw err;
            return sendError(res, 415, err.message);
          }
        }

        const probed = await mediaService.probeFile(destPath);
        const listed = (await mediaService.listMedia(pid)).find(m => m.name === storedName);
        if (listed?.audio) mediaService.getWaveform(pid, storedName).catch(() => {});
        if (listed?.video || listed?.isImage) mediaService.ensureThumbnail(pid, storedName).catch(() => {});
        if (listed?.video) {
          mediaService.ensureFilmstrip(pid, storedName).catch(() => {});
          try { mediaService.ensureProxy(pid, storedName); } catch {}
        }
        // gravação com som: a fala começa a ser transcrita sozinha (legendas, corte pelo texto e Revisar prontos)
        if (listed?.audio && !listed?.isImage) mediaIntelligenceService.scheduleAutoAnalysis(pid);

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
        // v=o fixa o original mesmo depois que o proxy fica pronto: a URL nunca troca de arquivo no meio da leitura
        const filePath = useProxy && url.searchParams.get('v') !== 'o' ? mediaService.resolvePreviewFile(pid, name) : mediaService.resolveMediaFile(pid, name);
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
        const st = body.multicam === true
          ? mediaService.ensureAngleProxy(pid, body.name, { priority: body.priority === true })
          : mediaService.ensureProxy(pid, body.name, { force: true, priority: body.priority === true });
        return sendJson(res, 200, { status: st.status, progress: st.progress || 0, queued: st.queued === true });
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

      // biblioteca: pastas e favoritos (guardados no índice de mídia do projeto)
      if (pathname === '/api/media/organize' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        const names = Array.isArray(body.names) ? body.names.slice(0, 500) : body.name ? [body.name] : [];
        if (!pid || !names.length) return sendError(res, 400, 'Parâmetros inválidos');
        const patch = {};
        if (body.folder !== undefined) patch.folder = body.folder;
        if (body.starred !== undefined) patch.starred = Boolean(body.starred);
        return sendJson(res, 200, mediaService.organizeMedia(pid, names, patch));
      }
      if (pathname === '/api/media/folder' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid || !body.from) return sendError(res, 400, 'Parâmetros inválidos');
        return sendJson(res, 200, mediaService.renameMediaFolder(pid, body.from, body.to || ''));
      }

      // banco de mídia (Pexels / Openverse): só a busca sai da máquina; a importação baixa o que o provedor indicou
      if (pathname === '/api/stock/providers' && req.method === 'GET') {
        return sendJson(res, 200, await require('./src/core/stock-media').stockMedia.providers());
      }
      if (pathname === '/api/stock/search' && req.method === 'GET') {
        const q = k => url.searchParams.get(k);
        try {
          return sendJson(res, 200, await require('./src/core/stock-media').stockMedia.search({ kind: q('kind'), query: q('q'), page: q('page'), aspect: q('aspect'), provider: q('provider') || undefined }));
        } catch (err) { return sendError(res, err.status || 500, err.message, { code: err.code }); }
      }
      if (pathname === '/api/stock/key' && req.method === 'POST') {
        const body = await readJsonBody(req);
        try { return sendJson(res, 200, await require('./src/core/stock-media').stockMedia.setKey(body.provider, body.key)); }
        catch (err) { return sendError(res, err.status || 500, err.message, { code: err.code }); }
      }
      if (pathname === '/api/stock/import' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const pid = safeId(body.projectId);
        if (!pid || !body.id) return sendError(res, 400, 'Parâmetros inválidos');
        try { return sendJson(res, 200, await require('./src/core/stock-media').stockMedia.importItem(pid, body.id)); }
        catch (err) { return sendError(res, err.status || 500, err.message, { code: err.code }); }
      }
      if (pathname === '/api/stock/downloads' && req.method === 'GET') {
        return sendJson(res, 200, require('./src/core/stock-media').stockMedia.downloadsState());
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

        const inferredMode =
          body.mode ||
          (body.resolution === '720p' && !body.outputDir && !body.outputFileName && !body.presetId && !body.quality
            ? 'preview'
            : 'export');
        const { job, completionPromise } = renderService.enqueueRenderJob(
          pid,
          buildRenderEnqueueOptions(body, tl, inferredMode)
        );
        completionPromise.catch(() => {});
        return sendJson(res, 202, { ok: true, job });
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
        if (!job || !['completed', 'done'].includes(job.status) || (!job.outputPath && !job.outputName)) {
          return sendError(res, 404, 'Arquivo de saída ainda indisponível');
        }
        const paths = storage.projectPaths(job.projectId);
        const settings = getDesktopSettings();
        const candidates = [
          job.outputPath,
          job.outputName ? path.join(paths.exports, job.outputName) : null,
          job.outputName ? path.join(paths.legacyOutputs, job.outputName) : null,
          job.outputName && settings.exportsDir ? path.join(settings.exportsDir, job.outputName) : null
        ].filter(Boolean);
        const finalFile = candidates.find(p => fs.existsSync(p));
        if (!finalFile) {
          return sendError(res, 404, 'Arquivo de saída não encontrado no disco');
        }
        const downloadName = job.outputName || path.basename(finalFile);
        if (url.searchParams.get('download') === '1') {
          const proj = storage.getProject(job.projectId);
          const nice = cleanFileName(`${proj?.title || job.projectId}-${job.resolution}.${require('./src/core/export-formats').formatInfo(job.format).ext}`);
          res.setHeader('content-disposition', `attachment; filename="${nice}"`);
        }
        return await streamFileWithRange(req, res, finalFile, downloadName);
      }

      // Amostras curtas de uma produção autônoma (bruto, primeira edição, revisada) para avaliação humana.
      // Só arquivos registrados na própria execução, dentro da pasta do projeto.
      if (pathname === '/api/production/sample' && req.method === 'GET') {
        const projectId = url.searchParams.get('project') || '';
        if (!/^[\w-]+$/.test(projectId) || !storage.getProject(projectId)) return sendError(res, 404, 'Projeto não encontrado');
        const { autonomousProduction } = require('./src/core/autonomous-production');
        let file = null;
        // ?obs=<id>: render real de um trecho observado (antes/depois de um pedido de ajuste), dentro do projeto
        const obsId = url.searchParams.get('obs');
        if (obsId) { try { file = require('./src/core/perceptual-review').perceptualReview.get(projectId, obsId).video; if (file && !fs.existsSync(file)) file = null; } catch { file = null; } }
        else try { file = autonomousProduction.sampleFile(projectId, url.searchParams.get('run') || undefined, url.searchParams.get('sample') || ''); } catch { file = null; }
        if (!file) return sendError(res, 404, 'Amostra não encontrada');
        return await streamFileWithRange(req, res, file, path.basename(file));
      }

      if (pathname === '/api/composition' && req.method === 'GET') {
        const jobId = url.searchParams.get('job');
        const job = renderService.getJob(jobId);
        if (!job || !job.compositionDir) return sendError(res, 404, 'Composição não encontrada');
        return await streamFileWithRange(req, res, path.join(job.compositionDir, 'index.html'), 'index.html');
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
        console.error('[Phanes Server]', err);
        appendBackendLog('ERROR', `${req.method} ${req.url || '/'} (${statusCode})`, err?.stack || err?.message || String(err));
      }
      if (!res.headersSent) {
        const extra = {};
        if (err.code) extra.code = err.code;
        if (err.path) extra.path = err.path;
        if (err.field) extra.field = err.field;
        if (err.technicalDetails) extra.technicalDetails = err.technicalDetails;
        if (err.review !== undefined) extra.review = err.review;
        if (err.expectedRevision !== undefined) extra.expectedRevision = err.expectedRevision;
        if (err.currentRevision !== undefined) extra.currentRevision = err.currentRevision;
        const safeMessage = sanitizeNativeError(err, 'Erro interno no servidor');
        sendError(res, statusCode, safeMessage, extra);
      } else {
        res.end();
      }
    }
  });

  return serverInstance;
}

if (require.main === module) {
  try { storage.initSessionRecovery(); } catch {}
  // um envio que estava em andamento quando o programa fechou vira "retomar" (continua de onde parou)
  try { require('./src/core/publishing').recoverInterrupted(); } catch {}
  // com o programa aberto, confirma na rede quando um vídeo agendado vai ao ar (move o cartão e avisa)
  try { require('./src/core/publishing').startBackground(); } catch {}
  const server = createHttpServer();
  server.listen(PORT, HOST, () => {
    // sobras de uma queda nas pastas dos projetos (temporários de gravação e de envio de mídia); depois de o app
    // já estar respondendo, para não atrasar a abertura
    setImmediate(() => { try { storage.sweepProjectTempFiles(); } catch {} });
    const addr = server.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : PORT;
    const launcher = resolveMcpLauncherBinary();
    try {
      writeRuntimeEndpoint({
        host: HOST,
        port: activePort,
        pid: process.pid,
        url: `http://${HOST}:${activePort}`,
        mcpHttpUrl: `http://${HOST}:${activePort}/mcp`,
        mcpStdioLauncher: launcher.path || null,
        storageRoot: STORAGE_ROOT,
        startedAt: new Date().toISOString(),
        version: PKG_VERSION
      });
    } catch (err) {
      console.error('[Phanes] Aviso ao gravar runtime-endpoint.json:', err.message);
    }
    require('./src/integrations/tool-locator').getToolCapabilitiesAsync().then(() => dependencyManager.verifyAll({ quick: true })).catch(err => console.error('[tool-discovery]', err.message));
    console.log(`Phanes Web & API: http://${HOST}:${activePort}`);
    console.log(`Phanes MCP (Streamable HTTP): http://${HOST}:${activePort}/mcp`);
    console.log(`Phanes MCP (stdio): ${launcher.path || 'node src/mcp/stdio.js'}`);
    console.log('Diagnóstico de FFmpeg/Python/GPU em segundo plano; servidor pronto.');
    console.log(`Armazenamento Local: ${STORAGE_ROOT}`);
  });

  const handleTerm = () => {
    try { require('./src/core/voice-service').voiceService.shutdown(); } catch {}
    try { storage.flushOnShutdown(); } catch {}
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', handleTerm);
  process.on('SIGTERM', handleTerm);
}

module.exports = {
  createHttpServer,
  sanitizeNativeError,
  appendBackendLog,
  pickPathNativeDialog
};
