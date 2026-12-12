'use strict';
const timebase = require('../../engine/timebase');

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, uid, safeId, validateDirectory, normalizeMp4FileName, getDesktopSettings } = require('../storage');
const { timelineEngine, resolveDimensions } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { motionService } = require('../creative/motion-service');
const { getToolCapabilities, runExecutable } = require('../../integrations/tool-locator');
const frameExporter = require('./frame-exporter');
const exportFormats = require('./export-formats');

function escapeDrawtext(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, '')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/\r?\n/g, ' ');
}

/** Contagem de quadros como a tela mostra ao lado ("1.184", não "1184"). */
const quadros = n => Number(n || 0).toLocaleString('pt-BR');

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const TEMP_EXT_RE = /\.(ppm|wav|rgba|tmp|part(?:\.mp4)?)$/i;
const STALE_ORPHAN_MS = 90 * 1000;

/**
 * Falha de exportação nas palavras de quem exporta. "FFmpeg finalizou com código 1: " (codificador que fechou, disco
 * de destino cheio) chegava cru ao diálogo de exportação; o texto técnico continua no registro do job e em errorDetail.
 */
function plainExportError(err, job) {
  const raw = String(err?.message || err || '');
  const drive = job?.targetDir ? path.parse(path.resolve(job.targetDir)).root.replace(/[\\/]+$/, '') : '';
  if (err?.code === 'ENOSPC' || /no space left on device|not enough space|disk full|ENOSPC/i.test(raw)) {
    return `Sem espaço no disco de destino${drive ? ` (${drive})` : ''}: a exportação parou e nenhum arquivo pela metade ficou lá. Libere espaço ou escolha outra pasta e exporte de novo.`;
  }
  if (['EPERM', 'EACCES', 'EROFS'].includes(err?.code) || /permission denied|access is denied|acesso negado/i.test(raw)) {
    return 'Sem permissão para gravar na pasta de destino: a exportação parou e nenhum arquivo pela metade ficou lá. Escolha outra pasta e exporte de novo.';
  }
  if (/^FFmpeg finalizou com código/i.test(raw)) {
    return 'A exportação parou no meio: o codificador de vídeo fechou antes de terminar. Nenhum arquivo pela metade ficou no destino. Exporte de novo; se repetir, troque o Codificador para CPU nas configurações avançadas.';
  }
  return raw;
}

class RenderService {
  constructor() {
    this.activeControllers = new Map();
    this.runningCount = 0;
    this.maxConcurrency = 1;
    this.queue = [];
    try {
      this.cleanupOrphanedJobs();
    } catch {}
  }

  cleanupJobFiles(job) {
    if (!job || !job.projectId || !job.id) return 0;
    if (job.kind === 'tts') return 0; // narration segments are durable assets, including after cancellation
    let removed = 0;
    let paths;
    try { paths = storage.projectPaths(job.projectId); } catch { return 0; }
    if (job.tempOutputPath && fs.existsSync(job.tempOutputPath)) {
      try { fs.rmSync(job.tempOutputPath, { force: true }); removed++; } catch {}
    }
    if (job.status !== 'completed') {
      const candidates = [];
      if (job.outputOwnedByJob && job.outputPath) {
        candidates.push(job.outputPath);
      }
      if (!job.isCustomOutputTarget) {
        const ext = exportFormats.formatInfo(job.format).ext;
        candidates.push(
          path.join(paths.exports, `${job.projectId}-${job.kind || 'export'}-${job.id}.${ext}`),
          path.join(paths.exports, `${job.projectId}-${job.kind || 'preview'}-${job.id}.${ext}`),
          path.join(paths.legacyOutputs, `${job.projectId}-${job.kind || 'export'}-${job.id}.${ext}`),
          path.join(paths.legacyOutputs, `${job.projectId}-${job.kind || 'preview'}-${job.id}.${ext}`)
        );
      }
      for (const f of candidates.filter(Boolean)) {
        try {
          if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); removed++; }
        } catch {}
      }
      const compDir = job.compositionDir || path.join(paths.compositions, `hyperframes-${job.id}`);
      if (compDir && fs.existsSync(compDir)) {
        try { fs.rmSync(compDir, { recursive: true, force: true }); removed++; } catch {}
      }
    }
    for (const dir of [paths.temp, paths.renders, paths.exports, paths.legacyOutputs].filter(d => d && fs.existsSync(d))) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch { continue; }
      for (const name of entries) {
        if (!name.includes(job.id)) continue;
        // a saída de um job concluído fica; só o que ainda é ".part" (mestre, temporário) sai
        if (job.status === 'completed' && !exportFormats.PART_RE.test(name) && !/\.part\./i.test(name)) continue;
        try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); removed++; } catch {}
      }
    }
    return removed;
  }

  cleanupOrphanedTempFiles(projectId = null) {
    let removed = 0;
    let state;
    try { state = storage.getState(); } catch { return 0; }
    const jobs = Array.isArray(state.jobs) ? state.jobs : [];
    const activeIds = new Set([...this.activeControllers.keys(), ...this.queue.map(q => q.job.id)]);
    const deadJobIds = new Set(jobs.filter(j => ['interrupted', 'cancelled', 'failed'].includes(j.status) && !activeIds.has(j.id)).map(j => j.id));
    const liveJobIds = new Set(jobs.filter(j => ['running', 'queued'].includes(j.status)).map(j => j.id));
    const projectIds = projectId
      ? [safeId(projectId)].filter(Boolean)
      : [...new Set([...(state.projects || []).map(p => p.id), ...jobs.map(j => j.projectId).filter(Boolean)])];

    const now = Date.now();
    for (const pid of projectIds) {
      let paths;
      try { paths = storage.projectPaths(pid); } catch { continue; }
      for (const dir of [paths.temp, paths.renders].filter(d => d && fs.existsSync(d))) {
        let entries = [];
        try { entries = fs.readdirSync(dir); } catch { continue; }
        for (const name of entries) {
          const full = path.join(dir, name);
          if ([...activeIds].some(id => name.includes(id))) continue;
          const isDead = [...deadJobIds].some(id => name.includes(id));
          const isLiveOther = [...liveJobIds].some(id => name.includes(id));
          let stale = false;
          try { stale = now - fs.statSync(full).mtimeMs > STALE_ORPHAN_MS; } catch {}
          if (isDead || (!isLiveOther && (TEMP_EXT_RE.test(name) || stale))) {
            try { fs.rmSync(full, { recursive: true, force: true }); removed++; } catch {}
          }
        }
      }
      for (const dir of [paths.exports, paths.legacyOutputs].filter(d => d && fs.existsSync(d))) {
        let entries = [];
        try { entries = fs.readdirSync(dir); } catch { continue; }
        for (const name of entries) {
          const full = path.join(dir, name);
          if ([...activeIds].some(id => name.includes(id))) continue;
          if (/\.tmp$/i.test(name) || exportFormats.PART_RE.test(name)) {
            let stale = false;
            try { stale = now - fs.statSync(full).mtimeMs > STALE_ORPHAN_MS; } catch {}
            if (stale || [...deadJobIds].some(id => name.includes(id))) {
              try { fs.rmSync(full, { force: true }); removed++; } catch {}
            }
            continue;
          }
          const m = exportFormats.DEFAULT_OUTPUT_RE.exec(name);
          if (m && deadJobIds.has(m[1])) {
            try { fs.rmSync(full, { force: true }); removed++; } catch {}
          }
        }
      }
    }
    return removed;
  }

  cleanupOrphanedJobs() {
    let state;
    try { state = storage.getState(); } catch { return { cleanedJobs: 0, cleanedFiles: 0 }; }
    const activeIds = new Set([...this.activeControllers.keys(), ...this.queue.map(q => q.job.id)]);
    const now = Date.now();
    const iso = new Date(now).toISOString();
    let cleanedJobs = 0;
    for (const job of state.jobs || []) {
      if (job.kind === 'tts') continue; // reconciled by the owning voice service
      if (['running', 'queued'].includes(job.status) && !activeIds.has(job.id)) {
        const ageMs = now - Date.parse(job.updatedAt || job.createdAt || 0);
        const ownerDead = job.pid ? (job.pid === process.pid || !isPidAlive(job.pid)) : ageMs > STALE_ORPHAN_MS;
        if (ownerDead || ageMs > STALE_ORPHAN_MS) {
          job.status = 'interrupted';
          job.step = 'Interrompido pelo reinício do servidor';
          job.updatedAt = iso;
          job.completedAt = job.completedAt || iso;
          cleanedJobs++;
          this.cleanupJobFiles(job);
        }
      } else if (['interrupted', 'cancelled', 'failed'].includes(job.status)) {
        this.cleanupJobFiles(job);
      }
    }
    if (cleanedJobs > 0) {
      try { storage.saveStateSync(); } catch {}
    }
    const cleanedFiles = this.cleanupOrphanedTempFiles();
    return { cleanedJobs, cleanedFiles };
  }

  listJobs(projectId = null) {
    const state = storage.getState();
    const rawList = state.jobs || [];
    const list = rawList.map(j => this.liveJobs?.get(j.id) || j);
    if (!projectId) return list.slice(0, 100);
    return list.filter(j => j.projectId === projectId).slice(0, 100);
  }

  /**
   * Exportações do projeto que uma queda do app interrompeu e de que o usuário ainda não foi avisado. O arquivo
   * parcial já foi apagado por cleanupOrphanedJobs; sem este aviso a exportação simplesmente sumia.
   */
  pendingInterruptedExports(projectId) {
    const id = safeId(projectId);
    return (storage.getState().jobs || []).filter(j => j.projectId === id && j.kind === 'export' && j.status === 'interrupted' && !j.noticeSeen);
  }

  markInterruptedSeen(jobIds = []) {
    const ids = new Set(jobIds);
    let changed = 0;
    for (const job of storage.getState().jobs || []) {
      if (ids.has(job.id) && job.status === 'interrupted' && !job.noticeSeen) { job.noticeSeen = true; changed++; }
    }
    if (changed) { try { storage.saveStateSync(); } catch {} }
    return changed;
  }

  getJob(jobId) {
    const live = this.liveJobs?.get(jobId);
    if (live) return live;
    const state = storage.getState();
    return (state.jobs || []).find(j => j.id === jobId) || null;
  }

  _syncJobToState(job) {
    if (!job || !job.id) return;
    const state = storage.getState();
    if (!Array.isArray(state.jobs)) state.jobs = [];
    const idx = state.jobs.findIndex(j => j.id === job.id);
    if (idx >= 0) {
      if (state.jobs[idx] !== job) {
        Object.assign(state.jobs[idx], job);
      }
    } else {
      state.jobs.unshift(job);
    }
  }

  /** Renderiza um quadro único da timeline com o compositor (para capas, QA e agentes MCP). */
  async renderStill(projectId, time, options = {}) {
    await mediaService.ensureGeometry(projectId); // itens antigos: dimensões de exibição antes de ler a timeline
    const timeline = timelineEngine.getTimeline(projectId);
    return frameExporter.renderStill(projectId, timeline, time, options);
  }

  pushJobLog(job, message) {
    const lines = String(message || '')
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);
    if (!lines.length) return;
    if (!Array.isArray(job.logs)) job.logs = [];
    job.logs.push(...lines.map(l => l.slice(0, 350)));
    job.logs = job.logs.slice(-80);
    job.updatedAt = new Date().toISOString();
  }

  cancelJob(jobId) {
    const state = storage.getState();
    const stateJob = (state.jobs || []).find(j => j.id === jobId) || null;
    const job = this.getJob(jobId) || stateJob;
    if (!job) throw Object.assign(new Error(`Job não encontrado: ${jobId}`), { statusCode: 404 });
    if (job.kind === 'tts') return require('../voice/voice-service').voiceService.cancel(job.projectId, job.id);

    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.step = 'Cancelado na fila';
      job.updatedAt = new Date().toISOString();
      job.completedAt = job.updatedAt;
      const index = this.queue.findIndex(q => q.job.id === jobId);
      const queued = index < 0 ? null : this.queue.splice(index, 1)[0];
      this.cleanupJobFiles(job);
      this._syncJobToState(job);
      storage.saveStateSync();
      queued?.resolvePromise(job);
      return job;
    }

    if (job.status === 'running') {
      const controller = this.activeControllers.get(jobId);
      job.status = 'cancelled';
      job.step = 'Cancelado pelo usuário/MCP';
      job.updatedAt = new Date().toISOString();
      job.completedAt = job.updatedAt;
      if (controller) controller.abort();
      this.cleanupJobFiles(job);
      this._syncJobToState(job);
      storage.saveStateSync();
      return job;
    }

    return job;
  }

  enqueueRenderJob(projectId, options = {}) {
    const id = safeId(projectId);
    if (!id) throw Object.assign(new Error(`projectId inválido: ${projectId}`), { statusCode: 400 });
    const paths = storage.projectPaths(id);
    // sequence: exporta uma sequência que não está aberta (cortes de outra timeline do projeto). Quem pede já leu
    // a timeline dela (sequences.read) e manda em sequenceTimeline: ler aqui puxaria sequences.js para o ciclo de requires.
    const wantedSequence = options.sequence ? String(options.sequence) : null;
    const otherSequence = wantedSequence && wantedSequence !== paths.sequence;
    if (otherSequence && !Array.isArray(options.sequenceTimeline?.clips)) {
      throw Object.assign(new Error(`A sequência ${wantedSequence} não está aberta: abra-a antes de exportar.`), { statusCode: 409, code: 'SEQUENCE_NOT_ACTIVE' });
    }
    const timeline = otherSequence ? options.sequenceTimeline : timelineEngine.getTimeline(id);
    if (!timeline.clips.length) {
      throw Object.assign(
        new Error('A timeline está vazia. Adicione clipes ou composições antes de renderizar.'),
        { statusCode: 400, code: 'EMPTY_TIMELINE', agentHint: 'Monte a timeline antes: timeline_add_media, speech_edit ou creative_plan_apply.' }
      );
    }

    const mode = options.mode === 'preview' ? 'preview' : 'export';
    const format = mode === 'export' ? exportFormats.normalizeFormat(options.format) : 'mp4';
    const fmt = exportFormats.formatInfo(format);
    const aspectRatio = ['16:9', '9:16', '1:1', '4:5'].includes(options.aspectRatio)
      ? options.aspectRatio
      : (timeline.settings.aspectRatio || '16:9');
    const reqRes = String(options.resolution || '').toLowerCase().replace('2160p', '4k');
    const resolution = ['720p', '1080p', '4k'].includes(reqRes) ? reqRes : (mode === 'preview' ? '720p' : (timeline.settings.resolution || '1080p'));
    const [width, height] = resolveDimensions(aspectRatio, resolution);
    const fps = timebase.value(options.fpsRate ?? options.fps ?? timeline.settings.fpsRate ?? timeline.settings.fps ?? 30);
    // "canvas" = compositor compartilhado com o preview (padrão). "ffmpeg-legacy" = grafo de filtros antigo.
    const engine = options.engine === 'ffmpeg-legacy' && format !== 'prores' ? 'ffmpeg-legacy' : 'canvas';

    const reqQuality = String(options.quality || '').trim().toLowerCase();
    const quality = ['draft', 'standard', 'high', 'max', 'low', 'medium'].includes(reqQuality)
      ? reqQuality
      : (mode === 'preview' ? 'low' : 'high');

    const presetId = options.presetId ? String(options.presetId).trim().slice(0, 80) : null;
    const rawVideoBitrate = options.videoBitrate ? String(options.videoBitrate).trim() : '';
    const videoBitrate = /^\d+(?:\.\d+)?[kKmM]?$/.test(rawVideoBitrate) ? rawVideoBitrate : null;

    const reqEncoder = String(options.encoder || 'auto').trim().toLowerCase();
    const encoder = ['auto', 'h264_nvenc', 'hevc_nvenc', 'libx264', 'libx265', 'cpu', 'gpu'].includes(reqEncoder) ? reqEncoder : 'auto';
    if ((encoder === 'h264_nvenc' || encoder === 'hevc_nvenc' || encoder === 'gpu') && format !== 'prores' && format !== 'alpha') {
      const caps = getToolCapabilities();
      if (!caps.ffmpeg?.available) {
        throw Object.assign(new Error('FFmpeg não encontrado no sistema local.'), {
          statusCode: 400,
          code: 'FFMPEG_UNAVAILABLE'
        });
      }
      if (caps.ffmpeg?.encoders && caps.ffmpeg.encoders.h264_nvenc_functional === false) {
        throw Object.assign(
          // mesma mensagem do frame-exporter (resolveVideoEncoder); o texto da sondagem do FFmpeg vai em details
          new Error('O codificador da GPU (NVENC) não está disponível nesta máquina. Escolha o codificador "Automático" ou "CPU x264".'),
          { statusCode: 400, code: 'ENCODER_UNAVAILABLE', details: caps.ffmpeg.encoders.nvencError || null }
        );
      }
    }

    const includeAudio = options.includeAudio !== undefined ? Boolean(options.includeAudio) : true;
    const audioNormalize = options.audioNormalize !== undefined
      ? Boolean(options.audioNormalize)
      : Boolean(timeline.settings.audioNormalize);
    const clippingProtection = options.clippingProtection !== undefined
      ? Boolean(options.clippingProtection)
      : Boolean(timeline.settings.clippingProtection);
    const reqAudioBitrate = String(options.audioBitrate || '192k').trim().toLowerCase();
    const audioBitrate = ['128k', '160k', '192k', '256k', '320k'].includes(reqAudioBitrate)
      ? reqAudioBitrate
      : '192k';
    const audioSampleRate = Number(options.audioSampleRate) === 44100 ? 44100 : 48000;

    const range = options.range && Number(options.range.end) > Number(options.range.start)
      ? { start: Math.max(0, Number(options.range.start)), end: Number(options.range.end) }
      : null;

    const stillTime = fmt.kind === 'still'
      ? Math.max(0, Math.min(Math.max(0, timeline.duration - 0.001), Number(options.time ?? range?.start ?? 0) || 0))
      : null;

    const overwrite = Boolean(options.overwrite);
    const jobId = uid('job');
    const rawOutDir = typeof options.outputDir === 'string' ? options.outputDir.trim() : '';
    const rawOutFileName = typeof options.outputFileName === 'string' ? options.outputFileName.trim() : '';
    const isCustomOutputTarget = Boolean(rawOutDir || rawOutFileName);

    let targetDir = paths.exports;
    // nome padrão (exportação do agente ou da API sem nome): começa pelo título do projeto, que é o que a pessoa vê em
    // Publicação e na pasta; o "-export-<job>" do fim fica porque a limpeza de órfãos (DEFAULT_OUTPUT_RE) lê o job dali
    const titleBase = String(storage.getProject(id)?.title || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 60).replace(/^[. ]+|[. ]+$/g, '');
    const nameBase = titleBase && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(titleBase) ? titleBase : id;
    let targetFileName = `${nameBase}-${mode}-${jobId}.${fmt.ext}`;

    if (isCustomOutputTarget) {
      if (rawOutDir) {
        if (!path.isAbsolute(rawOutDir)) {
          throw Object.assign(new Error('Pasta de saída inválida: informe um caminho absoluto.'), {
            statusCode: 400,
            code: 'INVALID_OUTPUT_DIR'
          });
        }
        const checkedDir = validateDirectory(rawOutDir, { createIfMissing: true });
        targetDir = checkedDir.path;
      } else {
        const settings = getDesktopSettings();
        const checkedDir = validateDirectory(settings.exportsDir || paths.exports, { createIfMissing: true });
        targetDir = checkedDir.path;
      }
      const proj = storage.getProject(id);
      targetFileName = exportFormats.exportFileName(rawOutFileName, `${proj?.title || id}-${fmt.kind === 'audio' ? 'audio' : resolution}`, format);
    }

    const targetOutputPath = path.join(targetDir, targetFileName);
    if (isCustomOutputTarget && !overwrite && fs.existsSync(targetOutputPath)) {
      throw Object.assign(
        new Error(`Já existe um arquivo em "${targetOutputPath}". Habilite sobrescrever ou escolha outro nome.`),
        { statusCode: 409, code: 'OUTPUT_FILE_EXISTS', path: targetOutputPath }
      );
    }

    const baseNoExt = targetFileName.replace(/\.[a-z0-9]{3,4}$/i, '') || 'export';
    const tempOutputPath = path.join(targetDir, `.${baseNoExt}.${jobId}.part.${fmt.ext}`);
    const estDuration = range ? Math.max(0.1, range.end - range.start) : Math.max(0.5, timeline.duration || 1);
    const estTotalFrames = Math.max(1, Math.round(estDuration * fps));

    const state = storage.getState();
    const job = {
      id: jobId,
      projectId: id,
      // dono desde a fila: outro processo no mesmo workspace (o worker da exportação) não trata como abandonado
      pid: process.pid,
      kind: mode,
      engine,
      presetId,
      format,
      stillTime,
      aspectRatio,
      resolution,
      width,
      height,
      fps,
      quality,
      videoBitrate,
      encoder: encoder === 'auto' ? null : encoder,
      requestedEncoder: encoder,
      includeAudio,
      audioNormalize,
      clippingProtection,
      audioBitrate,
      audioSampleRate,
      range,
      overwrite,
      isCustomOutputTarget,
      targetDir,
      targetFileName,
      targetOutputPath,
      tempOutputPath,
      outputOwnedByJob: false,
      sequence: wantedSequence || paths.sequence,
      revision: timeline.revision,
      ...(options.cut && options.cut.id ? { cut: { id: String(options.cut.id).slice(0, 80), title: String(options.cut.title || '').slice(0, 120), index: Number(options.cut.index) || null, batch: options.cut.batch ? String(options.cut.batch).slice(0, 80) : null } } : {}),
      status: 'queued',
      progress: 0,
      renderedFrames: 0,
      totalFrames: estTotalFrames,
      renderFps: 0,
      elapsedSeconds: 0,
      etaSeconds: null,
      step: 'Aguardando na fila de renderização',
      outputName: null,
      outputPath: null,
      outputMeta: null,
      compositionDir: null,
      mime: fmt.mime,
      logs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null
    };

    state.jobs.unshift(job);
    state.jobs = state.jobs.slice(0, 300);
    storage.saveStateSync();

    let resolvePromise, rejectPromise;
    const completionPromise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    // A timeline lida já é um snapshot. Outra edição ou troca de sequência não muda o conteúdo deste job.
    this.queue.push({ job, timeline, client: options.client, resolvePromise, rejectPromise });
    setImmediate(() => this.processQueue());

    return { job, completionPromise };
  }

  async processQueue() {
    if (this.runningCount >= this.maxConcurrency || this.queue.length === 0) return;
    let release;
    try { release = require('../gpu-lease').acquire('render'); }
    catch (e) { if (e.code !== 'GPU_BUSY') throw e; setTimeout(() => this.processQueue(), 1000).unref(); return; }
    const nextItem = this.queue.shift();
    if (!nextItem) { release(); return; }

    const { job, timeline, client, resolvePromise, rejectPromise } = nextItem;
    if (job.status === 'cancelled') {
      release();
      resolvePromise(job);
      setImmediate(() => this.processQueue());
      return;
    }

    this.runningCount++;
    const controller = new AbortController();
    this.activeControllers.set(job.id, controller);
    if (!this.liveJobs) this.liveJobs = new Map();
    this.liveJobs.set(job.id, job);

    try {
      await this.executeRenderJob(job, timeline, client, controller.signal);
      resolvePromise(job);
    } catch (err) {
      rejectPromise(err);
    } finally {
      release();
      this.activeControllers.delete(job.id);
      setTimeout(() => this.liveJobs.delete(job.id), 5000);
      this.runningCount--;
      setImmediate(() => this.processQueue());
    }
  }

  async writeHyperframesTimelineMirror(projectId, timeline, job) {
    const paths = storage.projectPaths(projectId);
    const dir = path.join(paths.compositions, `hyperframes-${job.id}`);
    await fsp.mkdir(dir, { recursive: true });
    const relativeRaw = '../../raw/';
    const elements = [];

    for (const clip of timeline.clips) {
      const start = clip.start.toFixed(3);
      const dur = clip.duration.toFixed(3);
      if ((clip.type === 'media' || clip.type === 'composition') && clip.mediaName) {
        const src = escapeHtml(relativeRaw + encodeURIComponent(clip.mediaName));
        const z = clip.trackId === 'ov1' ? 4 : clip.trackId === 'v2' ? 2 : 1;
        elements.push(
          `<video id="${escapeHtml(clip.id)}" class="clip layer-video" style="z-index:${z}" src="${src}" data-start="${start}" data-duration="${dur}" data-media-start="${(clip.inPoint || 0).toFixed(3)}" data-track-id="${escapeHtml(clip.trackId)}" playsinline></video>`
        );
      } else if (clip.type === 'caption' && clip.text) {
        elements.push(
          `<div id="${escapeHtml(clip.id)}" class="clip caption-layer" style="z-index:6" data-start="${start}" data-duration="${dur}" data-track-id="cap1"><span>${escapeHtml(clip.text)}</span></div>`
        );
      } else if (clip.type === 'audio' && clip.mediaName) {
        const src = escapeHtml(relativeRaw + encodeURIComponent(clip.mediaName));
        elements.push(
          `<audio id="${escapeHtml(clip.id)}" src="${src}" data-start="${start}" data-duration="${dur}" data-volume="${clip.audio?.volume ?? 1}"></audio>`
        );
      }
    }

    const html = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<title>Phanes HyperFrames Composition — ${escapeHtml(projectId)}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #0a0a09; color: #fff; font-family: Inter, Arial, sans-serif; }
  #film { position: relative; width: ${job.width}px; height: ${job.height}px; overflow: hidden; background: ${timeline.settings.backgroundColor || '#0a0a09'}; }
  .layer-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  .caption-layer { position: absolute; left: 8%; right: 8%; bottom: 8%; display: flex; justify-content: center; text-align: center; pointer-events: none; }
  .caption-layer span { background: rgba(10,10,9,0.78); color: #f3f0e9; border: 1px solid rgba(238,184,121,0.45); padding: 14px 28px; border-radius: 12px; font-size: 42px; font-weight: 700; }
</style>
</head>
<body>
  <div id="film" data-composition-id="studio-${escapeHtml(projectId)}" data-start="0" data-width="${job.width}" data-height="${job.height}" data-fps="${job.fps}" data-duration="${Math.max(1, timeline.duration).toFixed(3)}">
    ${elements.join('\n    ')}
  </div>
</body>
</html>`;

    await fsp.writeFile(path.join(dir, 'index.html'), html, 'utf8');
    return dir;
  }

  async executeRenderJob(job, timeline, client, signal) {
    const projectId = job.projectId;
    const paths = storage.projectPaths(projectId);
    const medias = await mediaService.listMedia(projectId);
    const mediaMap = new Map(medias.map(m => [m.name, m]));

    job.status = 'running';
    job.pid = process.pid;
    job.progress = 2;
    job.step = 'Preparando composições e validando mídias da timeline';
    job.startedAt = new Date().toISOString();
    job.updatedAt = job.startedAt;
    this._syncJobToState(job);
    storage.saveStateSync();

    try {
      // A composition clip binds an explicitly rendered/reviewed media version.
      // Preserve that binding: rerendering here can replace manual edits with a
      // newer draft, and an incompatible result shape used to drop mediaName.
      for (const clip of timeline.clips) {
        if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
        if (clip.compositionId) {
          let boundFile = null;
          try { if (clip.mediaName) boundFile = mediaService.resolveMediaFile(projectId, clip.mediaName); } catch {}
          if (!boundFile || !fs.existsSync(boundFile)) throw Object.assign(new Error(`Composição "${clip.compositionId}" sem mídia vinculada no clipe "${clip.id}". Renderize, revise e atualize explicitamente esse clipe antes de exportar.`), { code: 'COMPOSITION_MEDIA_MISSING' });
        }
      }

      // Refresh media list after any composition renders
      const refreshedMedias = await mediaService.listMedia(projectId);
      for (const m of refreshedMedias) mediaMap.set(m.name, m);

      if (job.engine === 'ffmpeg-legacy') {
        const hfDir = await this.writeHyperframesTimelineMirror(projectId, timeline, job);
        job.compositionDir = hfDir;
      }
      job.progress = 3;
      job.step = 'Preparando composição';
      job.updatedAt = new Date().toISOString();
      this._syncJobToState(job);
      storage.saveStateSync();

      const fmt = exportFormats.formatInfo(job.format);
      const outFileName = job.targetFileName || `${projectId}-${job.kind}-${job.id}.${fmt.ext}`;
      const outPath = job.targetOutputPath || path.join(paths.exports, outFileName);
      const outDir = path.dirname(outPath);
      const baseNoExt = outFileName.replace(/\.[a-z0-9]{3,4}$/i, '') || 'export';
      const tempOutPath = job.tempOutputPath || path.join(outDir, `.${baseNoExt}.${job.id}.part.${fmt.ext}`);
      job.tempOutputPath = tempOutPath;
      job.targetOutputPath = outPath;
      job.targetFileName = outFileName;

      await fsp.mkdir(outDir, { recursive: true });
      if (!job.isCustomOutputTarget) {
        await fsp.mkdir(paths.legacyOutputs, { recursive: true });
      }

      // Apenas o GIF passa por uma conversão final (paleta de cores). H.264, HEVC e ProRes recebem os quadros diretamente.
      const masterPath = fmt.transcode ? path.join(outDir, `.${baseNoExt}.${job.id}.master.part.mp4`) : tempOutPath;
      const renderShare = fmt.transcode ? 0.8 : 1;
      const saveJob = () => { job.updatedAt = new Date().toISOString(); this._syncJobToState(job); storage.saveStateSync(); };

      if (fmt.kind === 'audio') {
        job.step = 'Mixando o áudio da timeline';
        saveJob();
        const info = await frameExporter.exportAudioToFile(projectId, timeline, tempOutPath, {
          format: job.format,
          audioBitrate: job.audioBitrate,
          audioSampleRate: job.audioSampleRate,
          audioNormalize: job.audioNormalize,
          clippingProtection: job.clippingProtection,
          range: job.range,
          signal,
          log: line => this.pushJobLog(job, line),
          onProgress: f => { job.progress = Math.min(99, Math.round(3 + f * 96)); saveJob(); }
        });
        job.encoder = info.encoder;
        job.renderSeconds = Math.round(info.seconds * 10) / 10;
        job.elapsedSeconds = job.renderSeconds;
        job.etaSeconds = 0;
        job.outputDuration = info.duration;
        job.renderedFrames = null;
        job.totalFrames = null;
      } else if (fmt.kind === 'still') {
        job.step = 'Renderizando o quadro';
        saveJob();
        const started = Date.now();
        const still = await frameExporter.renderStill(projectId, timeline, job.stillTime || 0, { format: 'png', width: job.width, transparent: Boolean(fmt.alpha) });
        await fsp.writeFile(tempOutPath, still.buffer);
        job.encoder = 'png';
        job.renderedFrames = 1;
        job.totalFrames = 1;
        job.renderSeconds = Math.round((Date.now() - started) / 100) / 10;
        job.elapsedSeconds = job.renderSeconds;
        job.etaSeconds = 0;
        job.outputDuration = 0;
      } else if (job.engine === 'ffmpeg-legacy') {
        await this.compileFfmpegTimeline(projectId, timeline, mediaMap, job, tempOutPath, signal);
      } else {
        let lastSave = 0;
        const info = await frameExporter.exportTimelineToFile(projectId, timeline, masterPath, {
          width: job.width,
          height: job.height,
          fps: job.fps,
          // o mestre de uma conversão sai no máximo: a qualidade escolhida vale para o arquivo final
          quality: fmt.transcode ? 'max' : job.quality,
          videoBitrate: fmt.transcode ? null : job.videoBitrate,
          encoder: job.requestedEncoder || 'auto',
          alpha: Boolean(fmt.alpha),
          prores: job.format === 'prores',
          hevc: job.format === 'hevc',
          includeAudio: fmt.kind === 'gif' ? false : job.includeAudio !== false,
          audioNormalize: job.audioNormalize,
          clippingProtection: job.clippingProtection,
          audioBitrate: job.audioBitrate,
          audioSampleRate: job.audioSampleRate,
          range: job.range,
          signal,
          log: line => this.pushJobLog(job, line),
          onStart: meta => {
            if (meta?.totalFrames) job.totalFrames = meta.totalFrames;
            if (meta?.encoder) job.encoder = meta.encoder;
            job.step = `Renderizando quadro 0 de ${quadros(job.totalFrames || 0)}...`;
            job.updatedAt = new Date().toISOString();
            this._syncJobToState(job);
            storage.saveStateSync();
          },
          onProgress: (fraction, speed, telemetry = {}) => {
            const pct = Math.min(99, Math.max(3, Math.round(3 + fraction * 96 * renderShare)));
            const rendered = telemetry.renderedFrames ?? Math.min(job.totalFrames || 1, Math.round(fraction * (job.totalFrames || 1)));
            const totalF = telemetry.totalFrames || job.totalFrames || 1;
            job.progress = pct;
            job.renderedFrames = rendered;
            job.totalFrames = totalF;
            job.renderFps = telemetry.renderFps ?? (Math.round(speed * 10) / 10);
            if (telemetry.elapsedSeconds !== undefined) job.elapsedSeconds = telemetry.elapsedSeconds;
            if (telemetry.etaSeconds !== undefined) job.etaSeconds = telemetry.etaSeconds;
            if (telemetry.encoder) job.encoder = telemetry.encoder;
            job.step = `Renderizando quadro ${quadros(rendered)} de ${quadros(totalF)} (${pct}%)`;
            job.updatedAt = new Date().toISOString();
            if (Date.now() - lastSave > 1000) {
              lastSave = Date.now();
              this._syncJobToState(job);
              storage.saveStateSync();
            }
          }
        });
        job.encoder = info.encoder;
        job.renderedFrames = info.frames;
        job.totalFrames = info.frames;
        job.renderSeconds = Math.round(info.seconds * 10) / 10;
        job.elapsedSeconds = job.renderSeconds;
        job.etaSeconds = 0;
        job.outputDuration = info.duration;
        // onde o tempo foi (decodificar, compor, ler a GPU, esperar o encoder): diagnóstico de velocidade
        if (info.phaseMs) job.phaseMs = info.phaseMs;
        if (info.decoders) job.decoders = info.decoders;
        // exportação em trechos paralelos: quantos e onde foi o tempo (partida, trechos, áudio, junção)
        job.workers = info.workers || 1;
        if (info.timings) job.timings = info.timings;

        if (fmt.transcode) {
          if (signal?.aborted) throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
          const caps = getToolCapabilities();
          const nvencHevc = job.requestedEncoder === 'h264_nvenc' && Boolean(caps.ffmpeg?.encoders?.hevc_nvenc ?? caps.ffmpeg?.encoders?.h264_nvenc_functional);
          const encoder = job.format === 'hevc' ? (nvencHevc ? 'hevc_nvenc' : 'libx265') : 'gif';
          job.step = { hevc: 'Convertendo para HEVC', gif: 'Criando o GIF' }[job.format];
          job.encoder = encoder;
          saveJob();
          const started = Date.now();
          const args = exportFormats.transcodeArgs(job.format, masterPath, tempOutPath, {
            quality: job.quality, encoder,
            gifWidth: Math.min(job.width, job.height >= job.width ? 540 : 720),
            gifFps: Math.min(15, job.fps)
          });
          let last = 0;
          try {
            await exportFormats.runTranscode(caps.ffmpeg.path, args, info.duration || job.outputDuration || 0, f => {
              job.progress = Math.min(99, Math.round(3 + 96 * (renderShare + (1 - renderShare) * f)));
              if (Date.now() - last > 800) { last = Date.now(); saveJob(); }
            }, signal);
          } finally {
            await fsp.unlink(masterPath).catch(() => {});
          }
          job.renderSeconds = Math.round((job.renderSeconds + (Date.now() - started) / 1000) * 10) / 10;
          job.elapsedSeconds = job.renderSeconds;
        }
      }

      if (signal?.aborted || job.status === 'cancelled') {
        throw Object.assign(new Error('Render cancelado'), { name: 'AbortError' });
      }

      if (job.isCustomOutputTarget && !job.overwrite && fs.existsSync(outPath)) {
        throw Object.assign(
          new Error(`Já existe um arquivo em "${outPath}". Habilite sobrescrever ou escolha outro nome.`),
          { statusCode: 409, code: 'OUTPUT_FILE_EXISTS', path: outPath }
        );
      }

      if (fs.existsSync(outPath)) {
        try { await fsp.unlink(outPath); } catch {}
      }
      try {
        await fsp.rename(tempOutPath, outPath);
      } catch (err) {
        if (err?.code === 'EXDEV') {
          await fsp.copyFile(tempOutPath, outPath);
          await fsp.unlink(tempOutPath).catch(() => {});
        } else {
          throw err;
        }
      }
      job.outputOwnedByJob = true;

      try { job.outputBytes = fs.statSync(outPath).size; } catch {}

      if (!job.isCustomOutputTarget) {
        try {
          await fsp.copyFile(outPath, path.join(paths.legacyOutputs, outFileName));
        } catch {}
      }

      // o que o arquivo tem de fato: só áudio, só imagem, vídeo sem som (GIF) ou vídeo com som
      const hasVideo = fmt.kind !== 'audio';
      const hasAudio = fmt.kind === 'audio' || (fmt.kind === 'video' && job.includeAudio !== false);
      const fallbackVideoCodec = { mp4: 'h264', hevc: 'hevc', prores: 'prores', alpha: 'prores', gif: 'gif', png: 'png', pngalpha: 'png' }[job.format] || null;
      const fallbackAudioCodec = { mp3: 'mp3', wav: 'pcm_s24le', prores: 'pcm_s24le' }[job.format] || 'aac';
      try {
        const probed = await mediaService.probeFile(outPath);
        job.outputMeta = {
          format: job.format,
          width: hasVideo ? (probed.width || job.width) : null,
          height: hasVideo ? (probed.height || job.height) : null,
          fps: hasVideo && fmt.kind !== 'still' ? (probed.fps || job.fps) : null,
          duration: fmt.kind === 'still' ? 0 : (probed.duration || job.outputDuration || null),
          videoCodec: hasVideo ? (probed.videoCodec || fallbackVideoCodec) : null,
          audioCodec: hasAudio ? (probed.audioCodec || fallbackAudioCodec) : null,
          sampleRate: hasAudio ? (probed.sampleRate || job.audioSampleRate || null) : null,
          channels: hasAudio ? (probed.channels || null) : 0,
          sizeBytes: job.outputBytes || null,
          bitrate: Number(probed.bitRate) || null
        };
      } catch {
        job.outputMeta = {
          format: job.format,
          width: hasVideo ? job.width : null,
          height: hasVideo ? job.height : null,
          fps: hasVideo && fmt.kind !== 'still' ? job.fps : null,
          duration: fmt.kind === 'still' ? 0 : (job.outputDuration || null),
          videoCodec: hasVideo ? fallbackVideoCodec : null,
          audioCodec: hasAudio ? fallbackAudioCodec : null,
          sampleRate: hasAudio ? job.audioSampleRate : null,
          channels: hasAudio ? 2 : 0,
          sizeBytes: job.outputBytes || null,
          bitrate: null
        };
      }

      job.status = 'completed';
      job.progress = 100;
      job.etaSeconds = 0;
      job.step = 'Concluído';
      job.outputName = outFileName;
      job.outputPath = outPath;
      job.completedAt = new Date().toISOString();
      job.updatedAt = job.completedAt;
      this._syncJobToState(job);
      storage.saveStateSync();

      storage.recordAudit({
        client: client || 'render-service',
        tool: job.kind === 'preview' ? 'render_preview' : 'render_export',
        projectId,
        status: 'ok',
        summary: `Render ${job.kind} finalizado: ${outFileName} (${job.width}x${job.height} @ ${job.fps}fps)`
      });

      return job;
    } catch (err) {
      if (signal?.aborted || job.status === 'cancelled' || err?.name === 'AbortError') {
        job.status = 'cancelled';
        job.step = 'Cancelado';
      } else {
        job.status = 'failed';
        job.step = 'Falha na renderização';
        const technical = String(err.message || err);
        job.error = plainExportError(err, job);
        if (job.error !== technical) job.errorDetail = technical.slice(-900);
        this.pushJobLog(job, technical);
      }
      job.completedAt = new Date().toISOString();
      job.updatedAt = job.completedAt;
      this.cleanupJobFiles(job);
      this._syncJobToState(job);
      storage.saveStateSync();
      throw err;
    }
  }

  async compileFfmpegTimeline(projectId, timeline, mediaMap, job, outPath, signal) {
    const caps = getToolCapabilities();
    if (!caps.ffmpeg.available) {
      throw new Error('FFmpeg não encontrado no sistema local');
    }

    const w = job.width;
    const h = job.height;
    const fps = job.fps;
    const totalDuration = Math.max(0.5, timeline.duration || 5);
    const bgHex = String(timeline.settings.backgroundColor || '#0a0a09').replace('#', '0x');

    const sampleRate = job.audioSampleRate === 44100 ? 44100 : 48000;
    const includeAudio = job.includeAudio !== false;

    const inputArgs = [];
    const filterParts = [];

    // Input 0: Base background canvas matching full timeline duration
    inputArgs.push('-f', 'lavfi', '-i', `color=c=${bgHex}:s=${w}x${h}:r=${fps}:d=${totalDuration.toFixed(3)}`);
    // Input 1: Base silent stereo bed matching full timeline duration
    inputArgs.push('-f', 'lavfi', '-i', `anullsrc=r=${sampleRate}:cl=stereo:d=${totalDuration.toFixed(3)}`);

    let nextInputIndex = 2;
    let currentVideoLabel = '[0:v]';
    const voiceAudioLabels = [];
    const musicAudioLabels = [];
    const sfxAudioLabels = [];

    const activeTrackIds = new Set(timeline.tracks.filter(t => !t.hidden).map(t => t.id));
    const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));

    // Sort visual clips by layer order: v1 first, then v2 (B-roll), then ov1 (Motion 2D/3D)
    const layerPriority = { v1: 1, v2: 2, ov1: 3 };
    const visualClips = timeline.clips
      .filter(c => activeTrackIds.has(c.trackId) && (c.type === 'media' || c.type === 'composition') && c.mediaName)
      .sort((a, b) => (layerPriority[a.trackId] || 2) - (layerPriority[b.trackId] || 2) || a.start - b.start);

    for (let i = 0; i < visualClips.length; i++) {
      const clip = visualClips[i];
      const track = trackMap.get(clip.trackId);
      const mediaInfo = mediaMap.get(clip.mediaName);
      let filePath;
      try {
        filePath = mediaService.resolveMediaFile(projectId, clip.mediaName);
      } catch {
        continue;
      }

      const idx = nextInputIndex++;
      inputArgs.push('-i', filePath);

      const start = Math.max(0, clip.start);
      const dur = Math.max(0.1, clip.duration);
      const inPt = Math.max(0, clip.inPoint || 0);
      const speed = Math.max(0.25, Math.min(4.0, Number(clip.speed) || 1.0));
      const scaleFactor = Math.max(0.1, Math.min(4.0, Number(clip.transform?.scale) || 1.0));
      const targetW = Math.max(16, Math.round((w * scaleFactor) / 2) * 2);
      const targetH = Math.max(16, Math.round((h * scaleFactor) / 2) * 2);
      const offsetX = Math.round(Number(clip.transform?.x) || 0);
      const offsetY = Math.round(Number(clip.transform?.y) || 0);

      const vChain = [
        `trim=start=${inPt.toFixed(3)}:duration=${(dur * speed).toFixed(3)}`,
        `setpts=(PTS-STARTPTS)/${speed.toFixed(3)}`
      ];

      // Optional crop
      const ct = Number(clip.transform?.cropTop) || 0;
      const cb = Number(clip.transform?.cropBottom) || 0;
      const cl = Number(clip.transform?.cropLeft) || 0;
      const cr = Number(clip.transform?.cropRight) || 0;
      if (ct > 0 || cb > 0 || cl > 0 || cr > 0) {
        const cwFactor = Math.max(0.1, 1 - cl - cr).toFixed(3);
        const chFactor = Math.max(0.1, 1 - ct - cb).toFixed(3);
        vChain.push(`crop=iw*${cwFactor}:ih*${chFactor}:iw*${cl.toFixed(3)}:ih*${ct.toFixed(3)}`);
      }

      vChain.push(
        `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease`,
        `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
        `setsar=1`,
        `fps=${fps}`,
        `format=yuv420p`
      );

      if (clip.transitionIn?.type && clip.transitionIn.type !== 'none') {
        const fDur = Math.min(dur * 0.45, Number(clip.transitionIn.duration) || 0.4);
        vChain.push(`fade=t=in:st=0:d=${fDur.toFixed(3)}`);
      }
      if (clip.transitionOut?.type && clip.transitionOut.type !== 'none') {
        const fDur = Math.min(dur * 0.45, Number(clip.transitionOut.duration) || 0.35);
        vChain.push(`fade=t=out:st=${Math.max(0, dur - fDur).toFixed(3)}:d=${fDur.toFixed(3)}`);
      }

      // Shift clip timestamps to its timeline start position
      vChain.push(`setpts=PTS+${start.toFixed(3)}/TB`);

      const clipVLabel = `[cv${i}]`;
      const nextCanvasLabel = `[bgv${i}]`;
      filterParts.push(`[${idx}:v]${vChain.join(',')}${clipVLabel}`);
      filterParts.push(
        `${currentVideoLabel}${clipVLabel}overlay=x=(W-w)/2+${offsetX}:y=(H-h)/2+${offsetY}:enable='between(t,${start.toFixed(3)},${(start + dur).toFixed(3)})':eof_action=pass${nextCanvasLabel}`
      );
      currentVideoLabel = nextCanvasLabel;

      // Include clip audio if present and not muted
      if (mediaInfo?.audio && !track?.muted && !clip.audio?.muted) {
        const vol = Math.max(0, Math.min(3, (Number(track?.volume ?? 1) * Number(clip.audio?.volume ?? 1))));
        if (vol > 0.001) {
          const delayMs = Math.round(start * 1000);
          const aChain = [
            `atrim=start=${inPt.toFixed(3)}:duration=${(dur * speed).toFixed(3)}`,
            `asetpts=PTS-STARTPTS`
          ];
          if (Math.abs(speed - 1.0) > 0.01) {
            const clampedTempo = Math.max(0.5, Math.min(2.0, speed));
            aChain.push(`atempo=${clampedTempo.toFixed(3)}`);
          }
          if (clip.audio?.fadeIn > 0) {
            aChain.push(`afade=t=in:st=0:d=${Math.min(dur, +clip.audio.fadeIn).toFixed(3)}`);
          }
          if (clip.audio?.fadeOut > 0) {
            const fo = Math.min(dur, +clip.audio.fadeOut);
            aChain.push(`afade=t=out:st=${Math.max(0, dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
          }
          aChain.push(
            `volume=${vol.toFixed(3)}`,
            `aresample=${sampleRate}`,
            `adelay=${delayMs}|${delayMs}`
          );
          const aLabel = `[ca${i}]`;
          filterParts.push(`[${idx}:a]${aChain.join(',')}${aLabel}`);
          voiceAudioLabels.push(aLabel);
        }
      }
    }

    // Audio-only clips on tracks a1, a2, a3 (or any audio track)
    const audioClips = timeline.clips.filter(c => c.type === 'audio' && c.mediaName);
    for (let i = 0; i < audioClips.length; i++) {
      const clip = audioClips[i];
      const track = trackMap.get(clip.trackId);
      if (track?.muted || clip.audio?.muted) continue;

      let filePath;
      try {
        filePath = mediaService.resolveMediaFile(projectId, clip.mediaName);
      } catch {
        continue;
      }

      const idx = nextInputIndex++;
      inputArgs.push('-stream_loop', '-1', '-i', filePath);

      const start = Math.max(0, clip.start);
      const dur = Math.max(0.1, Math.min(clip.duration, totalDuration - start));
      const inPt = Math.max(0, clip.inPoint || 0);
      const delayMs = Math.round(start * 1000);
      let vol = Math.max(0, Math.min(3, Number(track?.volume ?? 1) * Number(clip.audio?.volume ?? 1)));

      // Apply automatic ducking attenuation on music tracks when speech is active
      if ((track?.role === 'music' || clip.trackId === 'a2') && timeline.settings.audioDucking?.enabled && voiceAudioLabels.length > 0) {
        const reductionDb = Number(timeline.settings.audioDucking.reductionDb) || -15;
        const duckFactor = Math.pow(10, reductionDb / 20);
        vol = vol * Math.max(0.15, Math.min(0.65, duckFactor * 1.8));
      }

      const aChain = [
        `atrim=start=${inPt.toFixed(3)}:duration=${dur.toFixed(3)}`,
        `asetpts=PTS-STARTPTS`
      ];
      if (clip.audio?.fadeIn > 0) {
        aChain.push(`afade=t=in:st=0:d=${Math.min(dur, +clip.audio.fadeIn).toFixed(3)}`);
      }
      if (clip.audio?.fadeOut > 0) {
        const fo = Math.min(dur, +clip.audio.fadeOut);
        aChain.push(`afade=t=out:st=${Math.max(0, dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
      }
      aChain.push(`volume=${vol.toFixed(3)}`, `aresample=${sampleRate}`, `adelay=${delayMs}|${delayMs}`);

      const aLabel = `[aud${i}]`;
      filterParts.push(`[${idx}:a]${aChain.join(',')}${aLabel}`);
      if (track?.role === 'music' || clip.trackId === 'a2') musicAudioLabels.push(aLabel);
      else if (track?.role === 'voice' || clip.trackId === 'a1') voiceAudioLabels.push(aLabel);
      else sfxAudioLabels.push(aLabel);
    }

    // Caption clips on cap1 using Gyan.FFmpeg drawtext filter
    const captionClips = timeline.clips.filter(
      c => activeTrackIds.has(c.trackId) && c.type === 'caption' && String(c.text || '').trim()
    );
    if (captionClips.length > 0 && caps.ffmpeg.filters?.drawtext) {
      const winFont = 'C:/Windows/Fonts/arial.ttf';
      const fontOpt = fs.existsSync(winFont) ? `fontfile='C\\:/Windows/Fonts/arial.ttf':` : '';
      const dtFilters = [];
      for (const cap of captionClips) {
        const txt = escapeDrawtext(cap.text).slice(0, 110);
        if (!txt) continue;
        const st = cap.start.toFixed(3);
        const en = (cap.start + cap.duration).toFixed(3);
        const fSize = Math.max(20, Math.round((h / 1080) * (Number(cap.style?.fontSize) || 42)));
        const fColor = String(cap.style?.primaryColor || '#FFFFFF').replace('#', '0x');
        dtFilters.push(
          `drawtext=${fontOpt}expansion=none:text='${txt}':fontcolor=${fColor}:fontsize=${fSize}:box=1:boxcolor=0x0a0a09@0.75:boxborderw=14:x=(w-text_w)/2:y=h-text_h-${Math.round(h * 0.085)}:enable='between(t,${st},${en})'`
        );
      }
      if (dtFilters.length) {
        const capOutLabel = '[vcap]';
        filterParts.push(`${currentVideoLabel}${dtFilters.join(',')}${capOutLabel}`);
        currentVideoLabel = capOutLabel;
      }
    }

    // Final video format normalization
    filterParts.push(`${currentVideoLabel}trim=duration=${totalDuration.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p[vout]`);

    // Mix all audio streams onto base stereo bed [1:a]
    if (includeAudio) {
      const allAudioInputs = ['[1:a]', ...voiceAudioLabels, ...musicAudioLabels, ...sfxAudioLabels];
      const postFilters = [];
      if (job.audioNormalize) { const lt = Number(timeline?.settings?.loudnessTarget); postFilters.push(`loudnorm=I=${Number.isFinite(lt) ? lt : require('../audio/audio-levels').DEFAULT_MASTER_LUFS}:TP=-1.5:LRA=11`); }
      if (job.clippingProtection !== false) postFilters.push('alimiter=limit=0.95:level=disabled');
      const postSuffix = postFilters.length ? `,${postFilters.join(',')}` : '';
      if (allAudioInputs.length === 1) {
        filterParts.push(`[1:a]atrim=duration=${totalDuration.toFixed(3)},asetpts=PTS-STARTPTS${postSuffix}[aout]`);
      } else {
        filterParts.push(
          `${allAudioInputs.join('')}amix=inputs=${allAudioInputs.length}:duration=first:dropout_transition=0:normalize=0${postSuffix}[aout]`
        );
      }
    }

    const reqEnc = job.requestedEncoder || 'auto';
    const nvencAvailable = Boolean(caps.ffmpeg?.encoders?.h264_nvenc_functional ?? (caps.ffmpeg.preferredVideoEncoder === 'h264_nvenc'));
    if (reqEnc === 'h264_nvenc' && !nvencAvailable) {
      throw Object.assign(new Error('O codificador da GPU (NVENC) não está disponível nesta máquina. Escolha o codificador "Automático" ou "CPU x264".'), { statusCode: 400, code: 'ENCODER_UNAVAILABLE', details: caps.ffmpeg?.encoders?.nvencError || null });
    }
    const useNvenc = reqEnc === 'h264_nvenc' || (reqEnc === 'auto' && job.kind === 'export' && nvencAvailable);
    const chosenEncoder = useNvenc ? 'h264_nvenc' : 'libx264';
    const bitrateArgs = job.videoBitrate ? ['-b:v', job.videoBitrate, '-maxrate', job.videoBitrate, '-bufsize', job.videoBitrate] : [];
    const videoCodecArgs = useNvenc
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', ...(bitrateArgs.length ? bitrateArgs : ['-cq', '20']), '-pix_fmt', 'yuv420p']
      : ['-c:v', 'libx264', '-preset', job.kind === 'preview' ? 'ultrafast' : 'veryfast', ...(bitrateArgs.length ? bitrateArgs : ['-crf', job.kind === 'preview' ? '24' : '20']), '-pix_fmt', 'yuv420p'];

    const audioCodecArgs = includeAudio
      ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', job.audioBitrate || '192k', '-ar', String(sampleRate)]
      : ['-an'];

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel', 'error',
      '-progress', 'pipe:1',
      '-y',
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      ...videoCodecArgs,
      ...audioCodecArgs,
      '-f', 'mp4',
      '-movflags', '+faststart',
      '-t', totalDuration.toFixed(3),
      outPath
    ];

    const totalFrames = Math.max(1, Math.round(totalDuration * fps));
    const startedAtMs = Date.now();
    job.encoder = chosenEncoder;
    job.totalFrames = totalFrames;
    job.step = `Renderizando quadro 0 de ${quadros(totalFrames)}...`;
    storage.saveStateSync();

    await runExecutable('ffmpeg', ffmpegArgs, {
      timeout: 35 * 60 * 1000,
      signal,
      log: line => this.pushJobLog(job, line),
      onStdoutLine: line => {
        const trimmed = line.trim();
        const mf = /^frame=(\d+)/.exec(trimmed);
        if (mf) {
          const rf = Math.min(totalFrames, Number(mf[1]) || 0);
          job.renderedFrames = rf;
          const elapsed = Math.max(0.05, (Date.now() - startedAtMs) / 1000);
          job.elapsedSeconds = Math.round(elapsed * 10) / 10;
          job.renderFps = Math.round((rf / elapsed) * 10) / 10;
          job.etaSeconds = rf > 2 ? Math.max(0, Math.round(((totalFrames - rf) / (rf / elapsed)) * 10) / 10) : null;
        }
        const m = /^out_time_us=(\d+)/.exec(trimmed);
        if (m) {
          const sec = (+m[1]) / 1_000_000;
          const pct = Math.min(98, Math.max(15, Math.round(15 + (sec / totalDuration) * 83)));
          job.progress = pct;
          job.step = `Renderizando quadro ${quadros(job.renderedFrames || 0)} de ${quadros(totalFrames)} (${pct}%)`;
          job.updatedAt = new Date().toISOString();
        }
      }
    });
    job.elapsedSeconds = Math.round(((Date.now() - startedAtMs) / 1000) * 10) / 10;
    job.outputDuration = totalDuration;

    return outPath;
  }
}

const renderService = new RenderService();

module.exports = {
  renderService,
  RenderService
};
