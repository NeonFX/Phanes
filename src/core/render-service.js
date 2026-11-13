'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, uid, safeId } = require('./storage');
const { timelineEngine, resolveDimensions } = require('./timeline-engine');
const { mediaService } = require('./media-service');
const { motionService } = require('./motion-service');
const { getToolCapabilities, runExecutable } = require('../integrations/tool-locator');
const frameExporter = require('./frame-exporter');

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

const TEMP_EXT_RE = /\.(ppm|wav|rgba|tmp|part)$/i;
const STALE_ORPHAN_MS = 90 * 1000;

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
    let removed = 0;
    let paths;
    try { paths = storage.projectPaths(job.projectId); } catch { return 0; }
    if (job.status !== 'completed') {
      const candidates = [
        job.outputPath,
        path.join(paths.exports, `${job.projectId}-${job.kind || 'export'}-${job.id}.mp4`),
        path.join(paths.exports, `${job.projectId}-${job.kind || 'preview'}-${job.id}.mp4`),
        path.join(paths.legacyOutputs, `${job.projectId}-${job.kind || 'export'}-${job.id}.mp4`),
        path.join(paths.legacyOutputs, `${job.projectId}-${job.kind || 'preview'}-${job.id}.mp4`)
      ].filter(Boolean);
      for (const f of candidates) {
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
        if (job.status === 'completed' && name.endsWith('.mp4')) continue;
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
          if (/\.(tmp|part)$/i.test(name)) {
            let stale = false;
            try { stale = now - fs.statSync(full).mtimeMs > STALE_ORPHAN_MS; } catch {}
            if (stale || [...deadJobIds].some(id => name.includes(id))) {
              try { fs.rmSync(full, { force: true }); removed++; } catch {}
            }
            continue;
          }
          const m = /-(?:export|preview)-(job-[^.]+)\.mp4$/i.exec(name);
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
    const list = state.jobs || [];
    if (!projectId) return list.slice(0, 100);
    return list.filter(j => j.projectId === projectId).slice(0, 100);
  }

  getJob(jobId) {
    const live = this.liveJobs?.get(jobId);
    if (live) return live;
    const state = storage.getState();
    return (state.jobs || []).find(j => j.id === jobId) || null;
  }

  /** Renderiza um quadro único da timeline com o compositor (para capas, QA e agentes MCP). */
  async renderStill(projectId, time, options = {}) {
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
    const job = (state.jobs || []).find(j => j.id === jobId);
    if (!job) throw new Error(`Job não encontrado: ${jobId}`);

    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.step = 'Cancelado na fila';
      job.completedAt = new Date().toISOString();
      this.queue = this.queue.filter(q => q.job.id !== jobId);
      this.cleanupJobFiles(job);
      storage.saveStateSync();
      return job;
    }

    if (job.status === 'running') {
      const controller = this.activeControllers.get(jobId);
      if (controller) controller.abort();
      job.status = 'cancelled';
      job.step = 'Cancelado pelo usuário/MCP';
      job.completedAt = new Date().toISOString();
      this.cleanupJobFiles(job);
      storage.saveStateSync();
      return job;
    }

    return job;
  }

  enqueueRenderJob(projectId, options = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const timeline = timelineEngine.getTimeline(id);
    if (!timeline.clips.length) {
      throw new Error('A timeline está vazia. Adicione clipes ou composições antes de renderizar.');
    }

    const mode = options.mode === 'preview' ? 'preview' : 'export';
    const aspectRatio = ['16:9', '9:16', '1:1'].includes(options.aspectRatio)
      ? options.aspectRatio
      : (timeline.settings.aspectRatio || '16:9');
    const reqRes = String(options.resolution || '').toLowerCase().replace('2160p', '4k');
    const resolution = ['720p', '1080p', '4k'].includes(reqRes) ? reqRes : (mode === 'preview' ? '720p' : (timeline.settings.resolution || '1080p'));
    const [width, height] = resolveDimensions(aspectRatio, resolution);
    const fps = [24, 30, 60].includes(Number(options.fps)) ? Number(options.fps) : (timeline.settings.fps || 30);
    // "canvas" = compositor compartilhado com o preview (padrão). "ffmpeg-legacy" = grafo de filtros antigo.
    const engine = options.engine === 'ffmpeg-legacy' ? 'ffmpeg-legacy' : 'canvas';
    const quality = ['low', 'medium', 'high'].includes(options.quality) ? options.quality : (mode === 'preview' ? 'low' : 'high');
    const range = options.range && Number(options.range.end) > Number(options.range.start)
      ? { start: Math.max(0, Number(options.range.start)), end: Number(options.range.end) }
      : null;

    const state = storage.getState();
    const job = {
      id: uid('job'),
      projectId: id,
      kind: mode,
      engine,
      aspectRatio,
      resolution,
      width,
      height,
      fps,
      quality,
      range,
      revision: timeline.revision,
      status: 'queued',
      progress: 0,
      step: 'Aguardando na fila de renderização',
      outputName: null,
      outputPath: null,
      compositionDir: null,
      mime: 'video/mp4',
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

    this.queue.push({ job, options, resolvePromise, rejectPromise });
    setImmediate(() => this.processQueue());

    return { job, completionPromise };
  }

  async processQueue() {
    if (this.runningCount >= this.maxConcurrency || this.queue.length === 0) return;
    const nextItem = this.queue.shift();
    if (!nextItem) return;

    const { job, options, resolvePromise, rejectPromise } = nextItem;
    if (job.status === 'cancelled') {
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
      await this.executeRenderJob(job, options, controller.signal);
      resolvePromise(job);
    } catch (err) {
      rejectPromise(err);
    } finally {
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
<title>Creative Studio HyperFrames Composition — ${escapeHtml(projectId)}</title>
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

  async executeRenderJob(job, options = {}, signal) {
    const projectId = job.projectId;
    const paths = storage.projectPaths(projectId);
    const timeline = timelineEngine.getTimeline(projectId);
    const medias = await mediaService.listMedia(projectId);
    const mediaMap = new Map(medias.map(m => [m.name, m]));

    job.status = 'running';
    job.pid = process.pid;
    job.progress = 5;
    job.step = 'Preparando composições e validando mídias da timeline';
    job.startedAt = new Date().toISOString();
    storage.saveStateSync();

    try {
      // Ensure all motion compositions attached to timeline are rendered to video assets
      for (const clip of timeline.clips) {
        if (clip.compositionId) {
          const compRender = await motionService.renderComposition(projectId, clip.compositionId);
          clip.mediaName = compRender.renderedMediaName;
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
      storage.saveStateSync();

      const outFileName = `${projectId}-${job.kind}-${job.id}.mp4`;
      const outPath = path.join(paths.exports, outFileName);
      await fsp.mkdir(paths.exports, { recursive: true });
      await fsp.mkdir(paths.legacyOutputs, { recursive: true });

      if (job.engine === 'ffmpeg-legacy') {
        await this.compileFfmpegTimeline(projectId, timeline, mediaMap, job, outPath, signal);
      } else {
        let lastSave = 0;
        const info = await frameExporter.exportTimelineToFile(projectId, timeline, outPath, {
          width: job.width,
          height: job.height,
          fps: job.fps,
          quality: job.quality,
          range: job.range,
          signal,
          log: line => this.pushJobLog(job, line),
          onProgress: (fraction, speed) => {
            const pct = Math.min(99, Math.max(3, Math.round(3 + fraction * 96)));
            job.progress = pct;
            job.renderFps = Math.round(speed * 10) / 10;
            job.step = `Renderizando ${pct}% · ${job.renderFps} qps`;
            job.updatedAt = new Date().toISOString();
            if (Date.now() - lastSave > 1500) { lastSave = Date.now(); storage.saveStateSync(); }
          }
        });
        job.encoder = info.encoder;
        job.renderSeconds = Math.round(info.seconds * 10) / 10;
        job.outputDuration = info.duration;
      }
      try { job.outputBytes = fs.statSync(outPath).size; } catch {}

      // Copy also to legacyOutputs for backward compatibility with older links
      try {
        await fsp.copyFile(outPath, path.join(paths.legacyOutputs, outFileName));
      } catch {}

      job.status = 'completed';
      job.progress = 100;
      job.step = 'Concluído';
      job.outputName = outFileName;
      job.outputPath = outPath;
      job.completedAt = new Date().toISOString();
      storage.saveStateSync();

      storage.recordAudit({
        client: options.client || 'render-service',
        tool: job.kind === 'preview' ? 'render_preview' : 'render_export',
        projectId,
        status: 'ok',
        summary: `Render ${job.kind} finalizado: ${outFileName} (${job.width}x${job.height} @ ${job.fps}fps)`
      });

      return job;
    } catch (err) {
      if (signal?.aborted || job.status === 'cancelled') {
        job.status = 'cancelled';
        job.step = 'Cancelado';
      } else {
        job.status = 'failed';
        job.step = 'Falha na renderização';
        job.error = String(err.message || err);
        this.pushJobLog(job, job.error);
      }
      job.completedAt = new Date().toISOString();
      this.cleanupJobFiles(job);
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

    const inputArgs = [];
    const filterParts = [];

    // Input 0: Base background canvas matching full timeline duration
    inputArgs.push('-f', 'lavfi', '-i', `color=c=${bgHex}:s=${w}x${h}:r=${fps}:d=${totalDuration.toFixed(3)}`);
    // Input 1: Base silent stereo bed matching full timeline duration
    inputArgs.push('-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${totalDuration.toFixed(3)}`);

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
            `aresample=48000`,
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
      aChain.push(`volume=${vol.toFixed(3)}`, `aresample=48000`, `adelay=${delayMs}|${delayMs}`);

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
    const allAudioInputs = ['[1:a]', ...voiceAudioLabels, ...musicAudioLabels, ...sfxAudioLabels];
    if (allAudioInputs.length === 1) {
      filterParts.push(`[1:a]atrim=duration=${totalDuration.toFixed(3)},asetpts=PTS-STARTPTS[aout]`);
    } else {
      filterParts.push(
        `${allAudioInputs.join('')}amix=inputs=${allAudioInputs.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`
      );
    }

    const useNvenc = job.kind === 'export' && caps.ffmpeg.preferredVideoEncoder === 'h264_nvenc';
    const videoCodecArgs = useNvenc
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '20', '-pix_fmt', 'yuv420p']
      : ['-c:v', 'libx264', '-preset', job.kind === 'preview' ? 'ultrafast' : 'veryfast', '-crf', job.kind === 'preview' ? '24' : '20', '-pix_fmt', 'yuv420p'];

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel', 'error',
      '-progress', 'pipe:1',
      '-y',
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      '-map', '[aout]',
      ...videoCodecArgs,
      '-c:a', 'aac',
      '-b:a', '160k',
      '-movflags', '+faststart',
      '-t', totalDuration.toFixed(3),
      outPath
    ];

    job.step = `Renderizando com FFmpeg (${useNvenc ? 'GPU NVENC' : 'CPU libx264'})`;
    storage.saveStateSync();

    await runExecutable('ffmpeg', ffmpegArgs, {
      timeout: 35 * 60 * 1000,
      signal,
      log: line => this.pushJobLog(job, line),
      onStdoutLine: line => {
        const m = /^out_time_us=(\d+)/.exec(line.trim());
        if (m) {
          const sec = (+m[1]) / 1_000_000;
          const pct = Math.min(98, Math.max(15, Math.round(15 + (sec / totalDuration) * 83)));
          if (pct !== job.progress) {
            job.progress = pct;
            job.step = `Renderizando (${pct}%)`;
          }
        }
      }
    });

    return outPath;
  }
}

const renderService = new RenderService();

module.exports = {
  renderService,
  RenderService
};
