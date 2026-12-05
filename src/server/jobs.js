'use strict';
// Jobs em andamento (exportação, legendas, voz, composição…), o cancelamento e o canal de eventos do editor.
const { storage, timelineEngine, mediaService, renderService, mediaIntelligenceService } = require('../core');
const { whisperModelManager } = require('../core/speech/whisper-model-manager');
const { captionService } = require('../core/speech/caption-service');
const changeFeed = require('../core/project/change-feed');
const { sendJson } = require('./respond');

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
    const voiceActive = require('../core/voice/voice-service').voiceService.active?.narration;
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
    const install = require('../core/voice/tts-model-manager').status().installation;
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
    const { creativeEngine } = require('../core/creative/creative-engine');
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
  else if (job.kind === 'tts') require('../core/voice/voice-service').voiceService.cancel(job.projectId, id);
  else if (job.kind === 'tts-install') require('../core/voice/tts-model-manager').cancelInstall();
  else if (job.kind === 'composition') require('../core/creative/creative-engine').creativeEngine.cancel(id);
  else renderService.cancelJob(id);
  return { ok: true, id, kind: job.kind, cancelling: true };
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

module.exports = {
  getActiveDesktopJobs,
  serveProjectEvents,
  cancelActiveDesktopJob,
  buildRenderEnqueueOptions
};
