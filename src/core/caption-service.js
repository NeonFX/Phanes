'use strict';

/**
 * Legendas: importação de SRT e geração local com Faster-Whisper.
 * As legendas viram clipes "caption" no modelo canônico da timeline (faixa cap1),
 * portanto aparecem no preview, são editáveis e entram na exportação.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, uid, getDesktopSettings } = require('./storage');
const { timelineEngine } = require('./timeline-engine');
const { mediaService } = require('./media-service');
const compositor = require('./compositor');
const { whisperModelManager } = require('./whisper-model-manager');
const { getToolCapabilities, runExecutable, resolveWhisperModelsDir } = require('../integrations/tool-locator');

const round = v => Math.round(v * 1000) / 1000;

class CaptionService {
  constructor() {
    this.jobs = new Map();
  }

  /** Importa texto SRT como legendas na timeline. `offset` desloca todos os tempos (segundos). */
  importSrt(projectId, srtText, options = {}) {
    const subs = require('./subtitle-formats');
    const format = subs.FORMATS.includes(options.format) ? options.format : subs.detect(srtText, options.fileName);
    const segments = subs.parse(srtText, format);
    if (!segments.length) throw new Error(`Nenhuma legenda válida encontrada no arquivo ${format.toUpperCase()}`);
    const offset = Number(options.offset) || 0;
    const captions = segments
      .map(s => ({ text: s.text, start: Math.max(0, s.start + offset), duration: Math.max(0.2, s.end - s.start) }))
      .filter(c => c.start >= 0);
    const result = timelineEngine.applyOperations(
      projectId,
      [{ type: 'addCaptions', trackId: options.trackId || 'cap1', replaceExisting: Boolean(options.replaceExisting), stylePreset: options.stylePreset || 'caption', style: options.style, captions }],
      { expectedRevision: options.expectedRevision, client: options.client || 'web-ui', transport: options.transport, tool: 'captions_import_srt', summary: `${captions.length} legendas importadas de ${format.toUpperCase()}` }
    );
    return { ...result, imported: captions.length, format };
  }

  /** Legendas em SRT, VTT ou ASS (mesma origem do SRT). O ASS leva o estilo da primeira legenda da timeline. */
  exportSubtitles(projectId, { format = 'srt', source = 'auto' } = {}) {
    const subs = require('./subtitle-formats');
    const fmt = subs.FORMATS.includes(format) ? format : 'srt';
    if (fmt === 'srt') return { format: fmt, mime: subs.MIME.srt, text: this.exportSrt(projectId, { source }) };
    const items = subs.parse(this.exportSrt(projectId, { source }), 'srt');
    const tl = timelineEngine.getTimeline(projectId);
    const first = tl.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start)[0];
    const W = tl.settings?.width || 1920, H = tl.settings?.height || 1080;
    const s = first?.style || {};
    const y = Number(first?.transform?.y) || 0;
    const style = {
      fontFamily: s.fontFamily, fontSize: s.fontSize ? Math.round(s.fontSize * Math.min(W, H) / 1080) : undefined, bold: s.bold,
      primaryColor: s.color || s.primaryColor, accentColor: s.accentColor, outlineColor: s.strokeColor,
      outlineWidth: s.strokeWidth !== undefined ? Math.min(8, s.strokeWidth / 2) : undefined,
      // mesmas alturas dos kits de marca: topo −0.3, meio 0.16, base = padrão do preset
      position: y <= -0.15 ? 'top' : y > 0.08 && y < 0.24 ? 'middle' : 'bottom'
    };
    return { format: fmt, mime: subs.MIME[fmt], text: subs.serialize(items, fmt, { width: W, height: H, style }) };
  }

  /** Exporta as legendas atuais da timeline em formato SRT. */
  exportSrt(projectId, { source = "auto" } = {}) {
    const tl = timelineEngine.getTimeline(projectId);
    const fmt = s => {
      const ms = Math.round(s * 1000);
      const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), sec = Math.floor((ms % 60000) / 1000);
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
    };
    // SRT é um arquivo de acessibilidade/plataforma: sai das legendas visíveis quando existem e, sem
    // legendas na tela, da transcrição da fala editada (a transcrição não precisa estar visível)
    let items = tl.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start).map(c => ({ start: c.start, end: c.start + c.duration, text: c.text }));
    if (source === 'transcript' || (source !== 'captions' && !items.length)) {
      tl.projectId = projectId;
      const ws = require('./review-evidence').reviewEvidence.editedWords(tl).sort((a, b) => a.start - b.start);
      const segs = []; let cur = null;
      for (const w of ws) {
        if (cur && (w.start - cur.end > 0.6 || cur.words.length >= 12)) { segs.push(cur); cur = null; }
        if (!cur) cur = { start: w.start, end: w.end, words: [] };
        cur.words.push({ word: w.text, start: w.start, end: w.end }); cur.end = w.end;
      }
      if (cur) segs.push(cur);
      items = [];
      for (const s of segs) for (const c of this.chunkSegments([{ start: s.start, end: s.end, text: s.words.map(w => w.word).join(' '), words: s.words }], 42)) items.push({ start: c.start, end: c.end, text: c.text });
    }
    return items.map((c, i) => `${i + 1}\n${fmt(c.start)} --> ${fmt(c.end)}\n${c.text}\n`).join('\n');
  }

  whisperStatus() {
    const caps = getToolCapabilities();
    const list = whisperModelManager.listModels();
    const readyModels = list.models.filter(m => m.status === 'ready').map(m => m.id);
    return {
      available: Boolean(caps.python.available && caps.python.fasterWhisper),
      python: caps.python.path || null,
      defaultModel: list.defaultModel,
      modelsDir: resolveWhisperModelsDir(),
      modelsReady: readyModels,
      device: caps.python.recommendedDevice || 'cpu'
    };
  }

  /** Transcreve uma mídia (com cache em analysis/<nome>.whisper.json). */
  async transcribeFile(projectId, mediaName, { language = 'auto', model, signal, onProgress, localFilesOnly, reuseExisting = false } = {}) {
    const status = this.whisperStatus();
    if (!status.available) {
      throw new Error('Faster-Whisper não está disponível. Instale com: .venv\\Scripts\\python -m pip install faster-whisper (ou importe um arquivo SRT).');
    }
    const selectedModel = model || getDesktopSettings().whisperDefaultModel || 'small';
    const resolvedModel = whisperModelManager.resolveModelPath(selectedModel);
    const paths = storage.projectPaths(projectId);
    const filePath = mediaService.resolveMediaFile(projectId, mediaName);
    const outFile = path.join(paths.analysis, `${path.basename(mediaName)}.whisper.${selectedModel}.${language}.json`);
    if (fs.existsSync(outFile)) {
      try { return JSON.parse(await fsp.readFile(outFile, 'utf8')); } catch {}
    }
    // sem modelo escolhido: a fala já transcrita (pela análise automática da importação, com outro modelo) serve
    if (reuseExisting) {
      const base = `${path.basename(mediaName)}.whisper.`;
      let names = []; try { names = fs.readdirSync(paths.analysis); } catch {}
      const other = names.filter(n => n.startsWith(base) && (language === 'auto' || n.endsWith(`.${language}.json`) || n.endsWith('.auto.json')) && n.endsWith('.json'))
        .map(n => path.join(paths.analysis, n)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (other) { try { return JSON.parse(await fsp.readFile(other, 'utf8')); } catch {} }
    }
    const script = path.resolve(__dirname, '..', '..', 'transcribe_json.py');
    const tmp = `${outFile}.${uid('whisper')}.tmp`;
    const pyArgs = [script, filePath, tmp, language, selectedModel];
    if (localFilesOnly) {
      if (!resolvedModel?.path) throw Object.assign(new Error('Instale um modelo local de transcrição em Configurações para analisar esta mídia.'), { code: 'WHISPER_MODEL_LOCAL_REQUIRED' });
      pyArgs.push('--local-files-only');
    }
    if (resolvedModel?.path) {
      pyArgs.push('--model-dir', resolvedModel.path);
    }
    let release;
    const requestedDevice = process.env.CREATIVE_STUDIO_WHISPER_DEVICE || 'auto';
    if (requestedDevice !== 'cpu') {
      try { release = require('./gpu-lease').acquire('whisper'); }
      catch (error) {
        if (error.code !== 'GPU_BUSY') throw error;
        pyArgs.push('--device', 'cpu');
      }
    }
    try {
      await runExecutable(status.python, pyArgs, {
        timeout: 2 * 60 * 60 * 1000,
        signal,
        env: {
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          CREATIVE_STUDIO_FFMPEG: getToolCapabilities().ffmpeg.path || 'ffmpeg',
          CREATIVE_STUDIO_WHISPER_MODELS_DIR: resolveWhisperModelsDir()
        },
        onStdoutLine: line => {
          const m = /^PROGRESS\s+([0-9.]+)/.exec(line.trim());
          if (m && onProgress) onProgress(Math.min(1, +m[1]), null);
          else if (onProgress && line.trim()) onProgress(null, line.trim().slice(0, 160));
        }
      });
      await fsp.rename(tmp, outFile);
    } finally {
      release?.();
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    return JSON.parse(await fsp.readFile(outFile, 'utf8'));
  }

  /** Quebra segmentos longos em legendas curtas usando os tempos por palavra. */
  chunkSegments(segments, maxChars = 42) {
    const out = [];
    for (const seg of segments) {
      const words = Array.isArray(seg.words) ? seg.words : [];
      if (!words.length || seg.text.length <= maxChars) {
        out.push({ start: seg.start, end: seg.end, text: seg.text, words });
        continue;
      }
      let cur = [];
      const flush = () => {
        if (!cur.length) return;
        out.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map(w => w.word).join(' ').replace(/\s+([,.!?;:])/g, '$1').replace(/ -(?=\p{L})/gu, '-'), words: [...cur] });
        cur = [];
      };
      for (const w of words) {
        const len = cur.reduce((n, x) => n + x.word.length + 1, 0) + w.word.length;
        // uma última palavra curta que fecha a frase fica na mesma legenda em vez de virar órfã
        if (cur.length && len > maxChars && !(/[.!?]$/.test(w.word) && len <= maxChars + 12)) flush();
        cur.push(w);
        if (/[.!?]$/.test(w.word) && len > maxChars * 0.55) flush();
      }
      flush();
    }
    return out;
  }

  /** Clipes da timeline cujo áudio deve ser transcrito. */
  resolveTargets(timeline, options = {}) {
    const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));
    let clips = timeline.clips.filter(c => c.mediaName && c.mediaKind !== 'image' && c.type !== 'text' && c.type !== 'caption' && !c.freeze);
    if (options.clipId) clips = clips.filter(c => c.id === options.clipId);
    else if (Array.isArray(options.clipIds) && options.clipIds.length) clips = clips.filter(c => options.clipIds.includes(c.id));
    else if (options.trackId) clips = clips.filter(c => c.trackId === options.trackId);
    else {
      clips = clips.filter(c => {
        const tr = trackMap.get(c.trackId);
        return tr && !tr.muted && !c.audio?.muted && !['music', 'sfx'].includes(tr.role);
      });
    }
    return clips.filter(c => {
      const info = mediaService.lookupMediaSync(timeline.projectId, c.mediaName);
      return !info || info.audio;
    });
  }

  async generateCaptions(projectId, options = {}, hooks = {}) {
    const timeline = timelineEngine.getTimeline(projectId);
    const targets = this.resolveTargets(timeline, options);
    if (!targets.length) throw new Error('Nenhum clipe com áudio de fala encontrado na timeline para gerar legendas');
    const medias = [...new Set(targets.map(c => c.mediaName))];
    const transcripts = new Map();
    for (let i = 0; i < medias.length; i++) {
      hooks.onProgress?.(i / medias.length, `Transcrevendo ${medias[i]}`);
      const tr = await this.transcribeFile(projectId, medias[i], {
        language: options.language || 'auto',
        model: options.model || getDesktopSettings().whisperDefaultModel || 'small',
        reuseExisting: !options.model,
        signal: hooks.signal,
        onProgress: (p, msg) => hooks.onProgress?.(p !== null ? (i + p) / medias.length : null, msg)
      });
      transcripts.set(medias[i], tr);
    }

    const captions = [];
    for (const clip of targets) {
      const tr = transcripts.get(clip.mediaName);
      const speed = Number(clip.speed) || 1;
      const srcIn = clip.inPoint;
      const srcOut = clip.inPoint + compositor.sourceSpan(clip);
      for (const seg of this.chunkSegments(tr.segments || [], Number(options.maxChars) || 42)) {
        if (seg.end <= srcIn + 0.05 || seg.start >= srcOut - 0.05) continue;
        const s = Math.max(seg.start, srcIn);
        const e = Math.min(seg.end, srcOut);
        const start = clip.start + compositor.localTimeForSource(clip, s);
        const duration = Math.max(1/240, compositor.localTimeForSource(clip, e) - compositor.localTimeForSource(clip, s));
        const words = (seg.words || []).filter(w => (w.start+w.end)/2 >= srcIn && (w.start+w.end)/2 <= srcOut).map(w => ({ w: w.word.trim(), t: Math.max(0, clip.start + compositor.localTimeForSource(clip, w.start) - start), d: Math.max(0.001, compositor.localTimeForSource(clip, w.end) - compositor.localTimeForSource(clip, w.start)) }));
        captions.push({ text: words.length ? words.map(w=>w.w).join(' ') : seg.text, start, duration, words });
      }
    }
    captions.sort((a, b) => a.start - b.start);
    // evita sobreposição entre legendas consecutivas
    for (let i = 0; i < captions.length - 1; i++) {
      const gap = captions[i + 1].start - captions[i].start;
      if (captions[i].duration > gap) captions[i].duration = Math.max(0.2, round(gap - 0.02));
    }
    if (!captions.length) throw new Error('A transcrição não encontrou fala nos trechos usados na timeline');

    const result = timelineEngine.applyOperations(
      projectId,
      [{ type: 'addCaptions', trackId: options.trackId && timeline.tracks.find(t => t.id === options.trackId)?.type === 'caption' ? options.trackId : 'cap1', replaceExisting: options.replaceExisting !== false, stylePreset: options.stylePreset || 'caption', style: options.style, captions }],
      { client: options.client || 'web-ui', transport: options.transport, tool: 'captions_generate', summary: `${captions.length} legendas geradas com Faster-Whisper` }
    );
    return { ok: true, generated: captions.length, language: [...transcripts.values()][0]?.language || null, revision: result.revision, timeline: result.timeline };
  }

  /** Versão assíncrona com acompanhamento (usada pela interface web). */
  startGenerateJob(projectId, options = {}) {
    const job = { id: uid('capjob'), projectId, status: 'running', progress: 0, step: 'Preparando transcrição', error: null, result: null, createdAt: new Date().toISOString() };
    const controller = new AbortController();
    job.cancel = () => controller.abort();
    this.jobs.set(job.id, job);
    this.generateCaptions(projectId, options, {
      signal: controller.signal,
      onProgress: (p, msg) => {
        if (p !== null && Number.isFinite(p)) job.progress = Math.round(p * 100);
        if (msg) job.step = msg;
      }
    }).then(res => {
      job.status = 'completed';
      job.progress = 100;
      job.step = `${res.generated} legendas geradas`;
      job.result = { generated: res.generated, language: res.language, revision: res.revision };
    }).catch(err => {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.error = String(err.message || err).slice(0, 600);
      job.step = job.status === 'cancelled' ? 'Cancelado' : 'Falha na geração de legendas';
    });
    return this.publicJob(job);
  }

  publicJob(job) {
    if (!job) return null;
    const { cancel, ...rest } = job;
    return rest;
  }

  getJob(id) { return this.publicJob(this.jobs.get(id)); }

  cancelJob(id) {
    const job = this.jobs.get(id);
    if (job && job.status === 'running') job.cancel();
    return this.publicJob(job);
  }
}

const captionService = new CaptionService();
module.exports = { captionService, CaptionService };
