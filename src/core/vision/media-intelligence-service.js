'use strict';

/**
 * Inteligência de mídia: transforma gravações brutas em dados consultáveis por agentes MCP externos.
 *
 * Para cada arquivo do projeto produz (e mantém em cache, invalidado pelo conteúdo do arquivo):
 *   - análise visual  → cenas, trechos pretos/congelados, nível de movimento (FFmpeg, uma passada)
 *   - análise de áudio → silêncios, loudness, clipping, picos de intensidade, batidas (FFmpeg + PCM)
 *   - transcrição      → Faster-Whisper local com tempos por palavra (opcional, reutiliza o cache de legendas)
 *   - quadros          → frames representativos por segmento (storyboard)
 *   - segmentos        → unidades reutilizáveis com ID estável, timecodes reais e qualidade técnica
 *
 * Nenhum modelo de IA decide nada aqui: o serviço mede e descreve; a interpretação editorial
 * (tags, descrições, papéis narrativos) é gravada pelo agente externo via `annotate()`.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');
const { storage, uid, safeId } = require('../storage');
const { mediaService } = require('../media/media-service');
const { getToolCapabilities, getToolCapabilitiesAsync, quickToolPath, toolCapabilitiesReady, killProcessTree } = require('../../integrations/tool-locator');

const SCHEMA = 2;
const SEGMENT_VERSION = 3; // muda quando a regra de segmentação muda: os segmentos são regerados sem reanalisar o arquivo
const ANALYSIS_VERSION = `${SCHEMA}.${SEGMENT_VERSION}`;
const PCM_RATE = 16000;
const WIN = 320; // 20 ms
const WIN_HZ = PCM_RATE / WIN; // 50 janelas/s
const MAX_FRAMES_PER_MEDIA = 80;
const MEDIA_CONCURRENCY = 2;
const HEARTBEAT_MS = 4000;
const STALE_MS = 20000;

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const r1 = v => Math.round((Number(v) || 0) * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sha1 = s => crypto.createHash('sha1').update(s).digest('hex');
const mediaKeyOf = name => sha1(String(name)).slice(0, 10);
const norm = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const abortError = () => Object.assign(new Error('Análise cancelada'), { code: 'CANCELLED' });

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** Executa o FFmpeg entregando o stderr linha a linha (sem acumular) e, opcionalmente, o stdout bruto. */
function runFfmpeg(args, { onStderrLine, onStdout, signal, timeout = 60 * 60 * 1000 } = {}) {
  // a análise começa logo depois da importação, quando a descoberta das ferramentas pode estar rodando na worker: o
  // caminho sai dos arquivos (quickToolPath), sem refazer a descoberta na thread do servidor
  const ffmpeg = quickToolPath('ffmpeg') || (toolCapabilitiesReady() ? getToolCapabilities().ffmpeg.path : null);
  if (!ffmpeg) return Promise.reject(new Error('FFmpeg não está disponível neste computador'));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', onStdout ? 'pipe' : 'ignore', 'pipe'] });
    let buf = '';
    let tail = '';
    let done = false;
    const finish = err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err); else resolve();
    };
    const onAbort = () => { killProcessTree(proc); finish(abortError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { killProcessTree(proc); finish(new Error('Tempo limite da análise excedido')); }, timeout);
    if (onStdout) proc.stdout.on('data', onStdout);
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', text => {
      buf += text;
      const lines = buf.split(/\r?\n|\r/);
      buf = lines.pop();
      for (const l of lines) { if (l.trim()) tail = l; onStderrLine?.(l); }
    });
    proc.on('error', finish);
    proc.on('close', code => {
      if (buf) onStderrLine?.(buf);
      finish(code === 0 ? null : new Error(`FFmpeg falhou (código ${code}): ${tail.slice(-300)}`));
    });
  });
}

/** Une intervalos {start,end} sobrepostos ou separados por até `gap` segundos. */
function mergeRanges(list, gap = 0) {
  const sorted = list.filter(r => r.end > r.start).sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + gap) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

const coverage = (ranges, a, b) => (b > a ? ranges.reduce((n, r) => n + overlap(a, b, r.start, r.end), 0) / (b - a) : 0);

class MediaIntelligenceService {
  constructor() {
    this.jobs = new Map(); // jobId -> { job, controller, promise }
    this.recordCache = new Map(); // file -> { mtimeMs, record }
    this.whisperChain = Promise.resolve();
  }

  /* ---------------------------------------------------------------- caminhos */

  dir(projectId) {
    const d = path.join(storage.projectPaths(projectId).analysis, 'intelligence');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  framesDir(projectId, mediaName) {
    const d = path.join(storage.projectPaths(projectId).proxies, 'intel-frames', mediaKeyOf(mediaName));
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  recordPath(projectId, mediaName) { return path.join(this.dir(projectId), `media-${mediaKeyOf(mediaName)}.json`); }
  annotationsPath(projectId) { return path.join(this.dir(projectId), 'annotations.json'); }
  jobsPath(projectId) { return path.join(this.dir(projectId), 'jobs.json'); }

  /* ---------------------------------------------------------------- registros */

  _loadRecordRaw(projectId, mediaName) {
    const file = this.recordPath(projectId, mediaName);
    let stat;
    try { stat = fs.statSync(file); } catch { return null; }
    const hit = this.recordCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.record;
    const record = readJson(file);
    if (!record || record.schema !== SCHEMA) return null;
    record.analysisVersion = record.analysisVersion || `${record.schema}.${record.segmentVersion || SEGMENT_VERSION}`;
    this.recordCache.set(file, { mtimeMs: stat.mtimeMs, record });
    return record;
  }

  /** Procura um arquivo .whisper.*.json já salvo em analysis/ para a mídia (ex.: gerado pela aba Legendas). */
  findWhisperFile(projectId, mediaName) {
    if (!projectId || !mediaName) return null;
    const dir = storage.projectPaths(projectId).analysis;
    const base = `${path.basename(mediaName)}.whisper.`;
    try {
      const files = fs.readdirSync(dir)
        .filter(n => n.startsWith(base) && n.endsWith('.json') && !n.includes('.tmp'))
        .map(n => ({ n, mtimeMs: fs.statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      return files[0]?.n || null;
    } catch { return null; }
  }

  /**
   * Sincroniza uma transcrição .whisper.*.json (gerada por Legendas ou análise) no índice de inteligência da mídia,
   * para que Fala → Transcrição, Shorts e busca vejam a mesma fala sem transcrever duas vezes.
   */
  syncTranscriptFile(projectId, mediaName, fileName, transcriptData = null) {
    if (!projectId || !mediaName || !fileName) return null;
    const tf = path.basename(fileName);
    const fullPath = path.join(storage.projectPaths(projectId).analysis, tf);
    const data = transcriptData || readJson(fullPath);
    if (!data || !Array.isArray(data.segments)) return null;
    const m = /\.whisper\.([^.]+)\.([^.]+)\.json$/i.exec(tf);
    const model = m?.[1] || 'small';
    const requestedLanguage = m?.[2] || 'auto';
    const segs = data.segments || [];
    const probs = [];
    for (const s of segs) for (const w of s.words || []) if (Number.isFinite(w.probability)) probs.push(w.probability);
    const built = this.buildUtterances(data);
    const existing = this._loadRecordRaw(projectId, mediaName);
    let info = existing?.info;
    let fp = existing?.fingerprint;
    if (!info || !fp) {
      let mediaInfo = null;
      try { mediaInfo = mediaService.lookupMediaSync(projectId, mediaName); } catch {}
      let filePath = null;
      try { filePath = mediaService.resolveMediaFile(projectId, mediaName); } catch {}
      if (!fp && filePath && fs.existsSync(filePath)) { try { fp = this.fingerprint(filePath); } catch {} }
      info = info || {
        duration: Number(mediaInfo?.duration) || (segs.length ? Math.max(...segs.map(s => Number(s.end) || 0)) : 0),
        width: mediaInfo?.width || null,
        height: mediaInfo?.height || null,
        fps: mediaInfo?.fps || null,
        hasVideo: mediaInfo ? mediaInfo.kind === 'video' : !/\.(wav|mp3|m4a|aac|ogg|flac)$/i.test(mediaName),
        hasAudio: mediaInfo ? mediaInfo.audio !== false : true,
        orientation: mediaInfo?.width && mediaInfo?.height ? (mediaInfo.height > mediaInfo.width ? 'vertical' : mediaInfo.width === mediaInfo.height ? 'square' : 'horizontal') : null
      };
    }
    const record = existing ? { ...existing } : {
      schema: SCHEMA,
      segmentVersion: SEGMENT_VERSION,
      analysisVersion: ANALYSIS_VERSION,
      projectId,
      mediaName,
      fingerprint: fp || { bytes: 0, mtimeMs: 0, hash: '' },
      info,
      steps: {},
      visual: null,
      audio: null,
      segments: [],
      frames: []
    };
    record.transcript = {
      available: true,
      source: 'faster-whisper',
      file: tf,
      model,
      requestedLanguage,
      language: data.language || null,
      segmentCount: segs.length,
      wordCount: segs.reduce((n, s) => n + (s.words?.length || String(s.text || '').split(/\s+/).filter(Boolean).length), 0),
      wordTimestamps: segs.some(s => s.words?.length),
      confidence: probs.length ? r3(probs.reduce((a, b) => a + b, 0) / probs.length) : null
    };
    record.utterances = built.utterances;
    record.steps = { ...(record.steps || {}), transcript: { status: 'done', at: new Date().toISOString() } };
    this.saveRecord(projectId, record);
    this.wordCache = null;
    return record;
  }

  loadRecord(projectId, mediaName) {
    const record = this._loadRecordRaw(projectId, mediaName);
    if (record?.transcript?.available && record.transcript.file) return record;
    // Se já existe um .whisper.*.json (ex.: gerado pela aba Legendas), adota automaticamente no índice.
    // loadRecord é chamado em laço (busca, biblioteca, Shorts): a procura sem resultado fica guardada até a
    // pasta de análise mudar (a data da pasta muda quando um arquivo entra ou sai), para não listar o disco a cada vez.
    const key = `${projectId}\n${mediaName}`;
    let dirStamp = 0;
    try { dirStamp = fs.statSync(storage.projectPaths(projectId).analysis).mtimeMs; } catch { return record; }
    this.noWhisperFile = this.noWhisperFile || new Map();
    if (this.noWhisperFile.get(key) === dirStamp) return record;
    const wf = this.findWhisperFile(projectId, mediaName);
    if (wf) {
      try {
        const synced = this.syncTranscriptFile(projectId, mediaName, wf);
        if (synced) return synced;
      } catch {}
    }
    if (this.noWhisperFile.size > 4000) this.noWhisperFile.clear();
    this.noWhisperFile.set(key, dirStamp);
    return record;
  }

  saveRecord(projectId, record) {
    const file = this.recordPath(projectId, record.mediaName);
    record.updatedAt = new Date().toISOString();
    writeJsonAtomic(file, record);
    this.recordCache.delete(file);
  }

  /** Impressão digital do conteúdo: tamanho + hash das bordas do arquivo (barato mesmo em arquivos grandes). */
  fingerprint(filePath) {
    const stat = fs.statSync(filePath);
    const chunk = 256 * 1024;
    const hash = crypto.createHash('sha1');
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(Math.min(chunk, stat.size));
      fs.readSync(fd, head, 0, head.length, 0);
      hash.update(head);
      if (stat.size > chunk) {
        const tailBuf = Buffer.alloc(Math.min(chunk, stat.size - chunk));
        fs.readSync(fd, tailBuf, 0, tailBuf.length, stat.size - tailBuf.length);
        hash.update(tailBuf);
      }
    } finally { fs.closeSync(fd); }
    return { bytes: stat.size, mtimeMs: Math.round(stat.mtimeMs), hash: `${stat.size}-${hash.digest('hex').slice(0, 20)}` };
  }

  /** fresh | stale | partial | missing — sem reler o arquivo quando tamanho e data não mudaram. */
  freshness(projectId, media, wantTranscript = null) {
    const record = this.loadRecord(projectId, media.name);
    if (!record) return { state: 'missing', record: null };
    let stat;
    try { stat = fs.statSync(mediaService.resolveMediaFile(projectId, media.name)); } catch { return { state: 'missing', record: null }; }
    if (record.fingerprint.bytes !== stat.size) return { state: 'stale', record };
    if (record.fingerprint.mtimeMs !== Math.round(stat.mtimeMs)) {
      const fp = this.fingerprint(mediaService.resolveMediaFile(projectId, media.name));
      if (fp.hash !== record.fingerprint.hash) return { state: 'stale', record };
      record.fingerprint = fp; // mesmo conteúdo, apenas a data mudou
      this.saveRecord(projectId, record);
    }
    const steps = record.steps || {};
    const need = [];
    if (record.info.hasVideo && steps.visual?.status !== 'done') need.push('visual');
    if (record.info.hasAudio && steps.audio?.status !== 'done') need.push('audio');
    if (record.info.hasAudio && wantTranscript !== false && !['done', 'unavailable'].includes(steps.transcript?.status)) need.push('transcript');
    if (record.info.hasAudio && wantTranscript === true && steps.transcript?.status === 'unavailable' && this.whisperAvailable()) need.push('transcript');
    if (steps.segments?.status !== 'done' || record.segmentVersion !== SEGMENT_VERSION) need.push('segments');
    // índice visual ausente (registros anteriores): só ele é calculado, sobre os quadros já extraídos
    if (record.info.hasVideo && (!['done', 'failed'].includes(steps.look?.status) || (steps.look?.status === 'done' && record.looks?.v !== require('./visual-index').DESCRIPTOR_VERSION))) need.push('look');
    return { state: need.length ? 'partial' : 'fresh', record, need };
  }

  whisperAvailable() {
    const caps = getToolCapabilities();
    return Boolean(caps.python?.available && caps.python?.fasterWhisper);
  }

  async resolveMedia(projectId, nameOrDisplay) {
    const list = await mediaService.listMedia(projectId);
    const found = list.find(m => m.name === nameOrDisplay) || list.find(m => m.displayName === nameOrDisplay);
    if (!found) {
      const err = new Error(`Mídia não encontrada no projeto: "${nameOrDisplay}". Use media_list para ver os nomes disponíveis.`);
      err.code = 'MEDIA_NOT_FOUND';
      throw err;
    }
    return found;
  }

  requireRecord(projectId, mediaName) {
    const record = this.loadRecord(projectId, mediaName);
    if (!record) {
      const err = new Error(`A mídia "${mediaName}" ainda não foi analisada. Chame media_analyze_project primeiro.`);
      err.code = 'NOT_ANALYZED';
      throw err;
    }
    return record;
  }

  /* ---------------------------------------------------------------- análise visual */

  async analyzeVisual(file, info, opts, signal, onProgress) {
    const threshold = clamp(Number(opts.sceneThreshold) || 0.3, 0.08, 0.85);
    const scores = [];
    const black = [];
    const frozen = [];
    let freezeStart = null;
    let curT = null;
    let lastReport = 0;
    await runFfmpeg([
      '-hide_banner', '-nostats', '-i', file, '-an', '-sn',
      '-vf', "scale=320:-2,blackdetect=d=0.4:pix_th=0.10,freezedetect=n=0.003:d=2,select='gte(scene,0)',metadata=print",
      '-f', 'null', '-'
    ], {
      signal,
      onStderrLine: line => {
        let m;
        if ((m = /Parsed_metadata.*pts_time:(-?[0-9.]+)/.exec(line))) {
          curT = Math.max(0, +m[1]);
          if (info.duration > 0 && curT - lastReport > 2) { lastReport = curT; onProgress?.(Math.min(1, curT / info.duration)); }
        } else if ((m = /lavfi\.scene_score=([0-9.]+)/.exec(line))) {
          if (curT !== null) scores.push([curT, +m[1]]);
        } else if ((m = /black_start:([0-9.]+)\s+black_end:([0-9.]+)/.exec(line))) {
          black.push({ start: r3(+m[1]), end: r3(+m[2]) });
        } else if ((m = /freeze_start:\s*([0-9.]+)/.exec(line))) {
          freezeStart = +m[1];
        } else if ((m = /freeze_end:\s*([0-9.]+)/.exec(line))) {
          if (freezeStart !== null) frozen.push({ start: r3(freezeStart), end: r3(+m[1]) });
          freezeStart = null;
        }
      }
    });
    const duration = info.duration || (scores.length ? scores[scores.length - 1][0] : 0);
    if (freezeStart !== null && duration > freezeStart) frozen.push({ start: r3(freezeStart), end: r3(duration) });

    // cortes de cena: quadros cuja diferença para o anterior supera o limiar
    const cuts = [0];
    for (const [t, s] of scores) {
      if (s > threshold && t - cuts[cuts.length - 1] >= 0.5 && duration - t >= 0.3) cuts.push(r3(t));
    }
    cuts.push(r3(duration));
    const scenes = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      if (cuts[i + 1] - cuts[i] > 0.05) scenes.push({ index: scenes.length + 1, start: cuts[i], end: cuts[i + 1], duration: r3(cuts[i + 1] - cuts[i]) });
    }

    // movimento aproximado: média da diferença entre quadros em janelas de 0,5 s (ignora os cortes)
    const buckets = new Array(Math.max(1, Math.ceil(duration * 2))).fill(0);
    const counts = new Array(buckets.length).fill(0);
    for (const [t, s] of scores) {
      if (s > threshold) continue;
      const i = Math.min(buckets.length - 1, Math.floor(t * 2));
      buckets[i] += s;
      counts[i]++;
    }
    const samples = buckets.map((v, i) => (counts[i] ? Math.round((v / counts[i]) * 10000) / 10000 : 0));
    const level = v => (v < 0.0015 ? 'static' : v < 0.008 ? 'low' : v < 0.03 ? 'medium' : 'high');
    const smooth = samples.map((_, i) => {
      const w = samples.slice(Math.max(0, i - 1), i + 2).sort((a, b) => a - b);
      return w[Math.floor(w.length / 2)];
    });
    const changes = [];
    let cur = smooth.length ? level(smooth[0]) : 'static';
    let pending = null;
    for (let i = 1; i < smooth.length; i++) {
      const lv = level(smooth[i]);
      if (lv === cur) { pending = null; continue; }
      if (!pending || pending.level !== lv) pending = { level: lv, at: i };
      if (i - pending.at >= 2) { // mudança sustentada por 1,5 s
        changes.push({ time: r3(pending.at / 2), from: cur, to: lv });
        cur = lv;
        pending = null;
      }
    }
    const avg = samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : 0;
    return {
      sceneThreshold: threshold,
      scenes,
      black: black.map(b => ({ ...b, duration: r3(b.end - b.start) })),
      frozen: frozen.map(b => ({ ...b, duration: r3(b.end - b.start) })),
      motion: { rate: 2, average: Math.round(avg * 10000) / 10000, level: level(avg), samples },
      motionChanges: changes.slice(0, 400)
    };
  }

  /* ---------------------------------------------------------------- análise de áudio */

  async analyzeAudio(file, info, opts, signal, onProgress) {
    const noiseDb = Number.isFinite(+opts.noiseDb) ? +opts.noiseDb : -35;
    const minSilence = Math.max(0.15, Number(opts.minSilence) || 0.3);
    const winRms = [];
    const winPeak = [];
    const winClip = [];
    let sumSq = 0, peak = 0, clip = 0, n = 0;
    let topPeak = 0, topPeakAt = 0, sampleIndex = 0;
    let carry = null;
    const silences = [];
    let silStart = null;
    let inSummary = false;
    const loud = { integratedLufs: null, loudnessRangeLu: null, truePeakDbfs: null };
    let lastReport = 0;

    await runFfmpeg([
      '-hide_banner', '-nostats', '-i', file, '-vn', '-sn', '-map', '0:a:0',
      '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilence},ebur128=peak=true:framelog=verbose`,
      '-ac', '1', '-ar', String(PCM_RATE), '-f', 's16le', 'pipe:1'
    ], {
      signal,
      onStdout: chunk => {
        let buf = chunk;
        if (carry) { buf = Buffer.concat([carry, chunk]); carry = null; }
        const total = buf.length >> 1;
        for (let i = 0; i < total; i++) {
          const v = Math.abs(buf.readInt16LE(i << 1));
          sumSq += v * v;
          if (v > peak) peak = v;
          if (v > topPeak) { topPeak = v; topPeakAt = sampleIndex; }
          sampleIndex++;
          if (v >= 31780) clip++;
          if (++n === WIN) {
            winRms.push(Math.sqrt(sumSq / WIN) / 32768);
            winPeak.push(peak / 32768);
            winClip.push(clip);
            sumSq = 0; peak = 0; clip = 0; n = 0;
          }
        }
        if (buf.length & 1) carry = buf.subarray(buf.length - 1);
        const t = winRms.length / WIN_HZ;
        if (info.duration > 0 && t - lastReport > 5) { lastReport = t; onProgress?.(Math.min(1, t / info.duration)); }
      },
      onStderrLine: line => {
        let m;
        if ((m = /silence_start:\s*(-?[0-9.]+)/.exec(line))) silStart = Math.max(0, +m[1]);
        else if ((m = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/.exec(line))) {
          const end = +m[1];
          const start = silStart !== null ? silStart : Math.max(0, end - +m[2]);
          silences.push({ start: r3(start), end: r3(end), duration: r3(end - start) });
          silStart = null;
        } else if (/Summary:/.test(line)) inSummary = true;
        else if (inSummary && (m = /\bI:\s*(-?[0-9.]+)\s*LUFS/.exec(line))) loud.integratedLufs = +m[1];
        else if (inSummary && (m = /LRA:\s*(-?[0-9.]+)\s*LU/.exec(line))) loud.loudnessRangeLu = +m[1];
        else if (inSummary && (m = /Peak:\s*(-?[0-9.]+|-?inf)\s*dBFS/.exec(line))) loud.truePeakDbfs = m[1].includes('inf') ? -99 : +m[1];
      }
    });

    const duration = info.duration || winRms.length / WIN_HZ;
    if (silStart !== null && duration > silStart) silences.push({ start: r3(silStart), end: r3(duration), duration: r3(duration - silStart) });
    const toDb = v => (v > 0.00003 ? Math.max(-90, 20 * Math.log10(v)) : -90);

    // envelope em 10 Hz (dB RMS) para consultas e para a interface
    const envelope = [];
    for (let i = 0; i < winRms.length; i += 5) {
      let s = 0, c = 0;
      for (let j = i; j < Math.min(winRms.length, i + 5); j++) { s += winRms[j] * winRms[j]; c++; }
      envelope.push(Math.round(toDb(Math.sqrt(s / Math.max(1, c)))));
    }

    // clipping: janelas com várias amostras no teto (aproximado — medido no mono 16 kHz)
    const clipWins = [];
    for (let i = 0; i < winClip.length; i++) if (winClip[i] >= 3) clipWins.push({ start: i / WIN_HZ, end: (i + 1) / WIN_HZ });
    const clipping = mergeRanges(clipWins, 0.1).map(c => ({ start: r3(c.start), end: r3(c.end), duration: r3(c.end - c.start) }));

    // picos de intensidade: máximos locais do nível médio em 1 s acima da mediana
    const sec = [];
    for (let i = 0; i < winRms.length; i += WIN_HZ / 2) {
      let s = 0, c = 0;
      for (let j = i; j < Math.min(winRms.length, i + WIN_HZ); j++) { s += winRms[j] * winRms[j]; c++; }
      sec.push(toDb(Math.sqrt(s / Math.max(1, c))));
    }
    const audible = sec.filter(v => v > -60).sort((a, b) => a - b);
    const median = audible.length ? audible[Math.floor(audible.length / 2)] : -90;
    let peaks = [];
    for (let i = 1; i < sec.length - 1; i++) {
      const lo = Math.max(0, i - 3), hi = Math.min(sec.length - 1, i + 3);
      let isMax = sec[i] >= median + 6;
      for (let j = lo; j <= hi && isMax; j++) if (sec[j] > sec[i]) isMax = false;
      if (isMax && (!peaks.length || i / 2 - peaks[peaks.length - 1].time >= 1.5)) peaks.push({ time: r3(i / 2 + 0.5), db: r1(sec[i]), aboveMedianDb: r1(sec[i] - median) });
    }
    peaks = peaks.sort((a, b) => b.aboveMedianDb - a.aboveMedianDb).slice(0, 40).sort((a, b) => a.time - b.time);

    const rhythm = this.detectRhythm(winRms);
    const silentTotal = silences.reduce((a, s) => a + s.duration, 0);
    return {
      noiseDb,
      minSilence,
      loudness: loud,
      medianDb: r1(median),
      maxPeak: r3(winPeak.reduce((a, b) => Math.max(a, b), 0)),
      maxPeakTime: r3(topPeakAt / PCM_RATE),
      activeRatio: duration > 0 ? r3(clamp(1 - silentTotal / duration, 0, 1)) : 0,
      silences,
      clipping,
      peaks,
      rhythm,
      envelope: { rate: 10, rmsDb: envelope }
    };
  }

  /** Batidas aproximadas por fluxo de energia + autocorrelação (sem dependências externas). */
  detectRhythm(winRms) {
    const N = winRms.length;
    if (N < WIN_HZ * 4) return { bpm: null, confidence: 0, kind: 'none', times: [] };
    const onset = new Float32Array(N);
    let prev = Math.log10(1e-4 + winRms[0]);
    for (let i = 1; i < N; i++) {
      const e = Math.log10(1e-4 + winRms[i]);
      onset[i] = Math.max(0, e - prev);
      prev = e;
    }
    let mean = 0;
    for (let i = 0; i < N; i++) mean += onset[i];
    mean /= N;
    let variance = 0;
    for (let i = 0; i < N; i++) variance += (onset[i] - mean) ** 2;
    const std = Math.sqrt(variance / N);
    if (std < 1e-4) return { bpm: null, confidence: 0, kind: 'none', times: [] };

    const span = Math.min(N, WIN_HZ * 90); // até 90 s bastam para estimar o andamento
    const ac = lag => {
      let s = 0;
      for (let i = 0; i + lag < span; i++) s += (onset[i] - mean) * (onset[i + lag] - mean);
      return s / (span - lag);
    };
    const zero = ac(0) || 1;
    let best = 0, bestLag = 0;
    const lagMin = Math.round((WIN_HZ * 60) / 190), lagMax = Math.round((WIN_HZ * 60) / 62);
    const acs = {};
    for (let lag = lagMin; lag <= lagMax; lag++) {
      acs[lag] = ac(lag) / zero;
      if (acs[lag] > best) { best = acs[lag]; bestLag = lag; }
    }
    let bpm = null;
    if (bestLag && best >= 0.12) {
      const a = acs[bestLag - 1] ?? best, c = acs[bestLag + 1] ?? best;
      const shift = a - 2 * best + c !== 0 ? (0.5 * (a - c)) / (a - 2 * best + c) : 0;
      bpm = Math.round(((WIN_HZ * 60) / (bestLag + shift)) * 10) / 10;
    }
    const minGap = bpm ? Math.max(6, Math.round(bestLag * 0.5)) : 12;
    const times = [];
    let last = -minGap;
    for (let i = 2; i < N - 2; i++) {
      if (onset[i] < mean + std * 1.2) continue;
      if (onset[i] < onset[i - 1] || onset[i] < onset[i + 1]) continue;
      if (i - last < minGap) continue;
      times.push(r3(i / WIN_HZ));
      last = i;
      if (times.length >= 1200) break;
    }
    return { bpm, confidence: r3(Math.max(0, best)), kind: bpm ? 'beat' : 'onset', times };
  }

  /* ---------------------------------------------------------------- transcrição */

  transcriptFile(projectId, record) {
    if (!record?.transcript?.file) return null;
    return path.join(storage.projectPaths(projectId).analysis, record.transcript.file);
  }

  loadTranscript(projectId, record) {
    const file = this.transcriptFile(projectId, record);
    if (!file) return null;
    return readJson(file);
  }

  purgeTranscriptCache(projectId, mediaName) {
    const dir = storage.projectPaths(projectId).analysis;
    const prefix = `${path.basename(mediaName)}.whisper.`;
    try {
      for (const f of fs.readdirSync(dir)) if (f.startsWith(prefix)) fs.rmSync(path.join(dir, f), { force: true });
    } catch {}
  }

  /** Whisper usa a GPU: uma transcrição por vez, mesmo com vários arquivos em análise. */
  transcribe(projectId, mediaName, opts, signal, onProgress) {
    const { captionService } = require('../speech/caption-service');
    const language = String(opts.language || 'auto').slice(0, 8);
    const model = ['base', 'small', 'medium', 'large-v3'].includes(opts.whisperModel) ? opts.whisperModel : 'small';
    const run = async () => {
      if (signal?.aborted) throw abortError();
      const result = await captionService.transcribeFile(projectId, mediaName, { language, model, signal, localFilesOnly: opts.localFilesOnly, force: opts.force,
        onProgress: p => { if (p !== null) onProgress?.(p); } });
      return { result, file: `${path.basename(mediaName)}.whisper.${model}.${language}.json`, model, language };
    };
    const next = this.whisperChain.then(run, run);
    this.whisperChain = next.catch(() => {});
    return next;
  }

  /** Agrupa palavras em falas (frases ou blocos separados por pausa) — a unidade atômica dos segmentos de fala. */
  buildUtterances(transcript) {
    const words = [];
    for (const seg of transcript?.segments || []) {
      if (Array.isArray(seg.words) && seg.words.length) for (const w of seg.words) words.push(w);
      else if (seg.text) words.push({ start: seg.start, end: seg.end, word: seg.text, probability: undefined, whole: true });
    }
    const out = [];
    let cur = [];
    const flush = () => {
      if (!cur.length) return;
      const probs = cur.map(w => w.probability).filter(p => Number.isFinite(p));
      // reconhecimento quase aleatório sobre trechos sem fala (alucinação do modelo) não vira segmento de fala
      if (probs.length && probs.reduce((a, b) => a + b, 0) / probs.length < 0.3) { for (const w of cur) w.discarded = true; cur = []; return; }
      out.push({
        start: r3(cur[0].start),
        end: r3(cur[cur.length - 1].end),
        text: cur.map(w => w.word).join(' ').replace(/\s+([,.!?;:])/g, '$1').replace(/\s+/g, ' ').trim(),
        wordCount: cur.reduce((n, w) => n + (w.whole ? String(w.word).split(/\s+/).length : 1), 0),
        confidence: probs.length ? r3(probs.reduce((a, b) => a + b, 0) / probs.length) : null
      });
      cur = [];
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!(w.end > w.start)) continue;
      const prev = cur[cur.length - 1];
      if (prev) {
        const gap = w.start - prev.end;
        const len = prev.end - cur[0].start;
        const sentenceEnd = /[.!?…]["')\]]?$/.test(prev.word);
        if (gap >= 0.6 || (sentenceEnd && (gap >= 0.12 || len > 6)) || len > 18 || (len > 10 && /[,;:]$/.test(prev.word))) flush();
      }
      cur.push(w);
      if (w.whole) flush();
    }
    flush();
    for (const u of out) u.text = u.text.replace(/ -(?=\p{L})/gu, '-');
    return { utterances: out, words: words.filter(w => !w.discarded) };
  }

  /** Pausas na fala, classificadas para que o corte de silêncios preserve as pausas narrativas. */
  buildPauses(words, silences, duration, hasTranscript) {
    const pauses = [];
    const acoustic = (a, b) => {
      // parte realmente silenciosa do intervalo (se o detector acústico confirmou)
      let best = null;
      for (const s of silences) {
        const o = overlap(a, b, s.start, s.end);
        if (o > 0.12 && (!best || o > best.o)) best = { o, start: Math.max(a, s.start), end: Math.min(b, s.end) };
      }
      return best;
    };
    const push = (start, end, type) => {
      const dur = end - start;
      if (dur < 0.35) return;
      const rule = {
        mid_sentence: { min: 0.45, keep: 0.14, narrative: false },
        clause: { min: 0.7, keep: 0.25, narrative: false },
        sentence_boundary: { min: 1.0, keep: 0.45, narrative: true },
        leading: { min: 0.4, keep: 0.1, narrative: false },
        trailing: { min: 0.4, keep: 0.15, narrative: false },
        acoustic: { min: 0.8, keep: 0.25, narrative: false }
      }[type];
      const sil = acoustic(start, end);
      const base = sil || { start, end };
      const removable = base.end - base.start - rule.keep;
      const trim = dur >= rule.min && removable >= 0.15;
      // Som sem palavra dentro da pausa (o Whisper costuma omitir "ahn", "hum", respirações fortes):
      // a pausa não é silenciosa, e só o maior trecho silencioso é cortado. Marca para revisão.
      const silentCover = silences.reduce((n, s) => n + overlap(start, end, s.start, s.end), 0);
      const pause = {
        start: r3(start), end: r3(end), duration: r3(dur), type,
        narrative: rule.narrative && !trim,
        acousticallySilent: Boolean(sil) && silentCover >= dur * 0.8,
        suggestedAction: trim ? 'trim' : 'keep'
      };
      if (sil && type !== 'acoustic' && dur - silentCover >= 0.15) pause.untranscribedSound = r3(dur - silentCover);
      if (trim) {
        // remove o miolo e preserva uma respiração dividida entre as duas bordas
        const head = type === 'leading' ? 0 : rule.keep * 0.4;
        const tailKeep = type === 'trailing' ? 0 : rule.keep - head;
        pause.cut = { start: r3(base.start + head), end: r3(base.end - tailKeep) };
        pause.savesSeconds = r3(pause.cut.end - pause.cut.start);
      }
      pauses.push(pause);
    };

    if (hasTranscript && words.length) {
      const list = words.filter(w => w.end > w.start);
      if (list[0].start > 0.4) push(0, list[0].start, 'leading');
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1];
        const type = /[.!?…]["')\]]?$/.test(prev.word) ? 'sentence_boundary' : /[,;:]$/.test(prev.word) ? 'clause' : 'mid_sentence';
        push(prev.end, list[i].start, type);
      }
      const lastEnd = list[list.length - 1].end;
      if (duration - lastEnd > 0.4) push(lastEnd, duration, 'trailing');
    } else {
      for (const s of silences) push(s.start, s.end, 'acoustic');
    }
    return pauses;
  }

  /* ---------------------------------------------------------------- segmentos */

  buildSegments(record, transcript) {
    const info = record.info;
    const D = info.duration;
    const key = record.mediaKey;
    const scenes = record.visual?.scenes?.length ? record.visual.scenes : [{ index: 1, start: 0, end: D, duration: D }];
    const silences = record.audio?.silences || [];
    const black = record.visual?.black || [];
    const frozen = record.visual?.frozen || [];
    const clipping = record.audio?.clipping || [];
    const env = record.audio?.envelope;
    const motion = record.visual?.motion;

    if (info.kind === 'image') {
      return {
        utterances: [], pauses: [],
        segments: [{
          id: `seg-${key}-img`, mediaName: record.mediaName, kind: 'image', start: 0, end: 0, duration: 0, sceneIndex: 1,
          visual: { width: info.width, height: info.height, orientation: info.orientation },
          quality: { usable: true, issues: [] }, hints: ['still-image']
        }]
      };
    }

    const { utterances, words } = this.buildUtterances(transcript);
    const hasTranscript = utterances.length > 0;
    const pauses = info.hasAudio ? this.buildPauses(words, silences, D, hasTranscript) : [];

    const pieces = [];
    const sceneAt = t => scenes.find(s => t >= s.start - 0.001 && t < s.end) || scenes[scenes.length - 1];
    const addGap = (a, b, nearSpeech) => {
      if (b - a < 0.25) return;
      const cuts = [a, ...scenes.map(s => s.start).filter(t => t > a + 0.3 && t < b - 0.3), b];
      for (let i = 0; i < cuts.length - 1; i++) {
        let s = cuts[i];
        const e = cuts[i + 1];
        const silentRatio = coverage(silences, s, e);
        let kind;
        if (!info.hasVideo) kind = silentRatio > 0.85 ? 'pause' : 'audio';
        else if (nearSpeech && e - s < 2.5 && cuts.length === 2) kind = 'pause';
        else kind = 'visual';
        const maxLen = kind === 'audio' ? Infinity : 20;
        const parts = Math.max(1, Math.ceil((e - s) / maxLen));
        const step = (e - s) / parts;
        for (let p = 0; p < parts; p++) pieces.push({ start: s + p * step, end: p === parts - 1 ? e : s + (p + 1) * step, kind });
      }
    };
    if (hasTranscript) {
      let cursor = 0;
      for (const u of utterances) {
        const start = Math.max(cursor, u.start);
        if (u.end - start < 0.1) continue;
        addGap(cursor, start, true);
        pieces.push({ start, end: u.end, kind: 'speech', utterance: u });
        cursor = u.end;
      }
      addGap(cursor, D, true);
    } else {
      addGap(0, D, false);
    }

    const dbAt = (a, b) => {
      if (!env?.rmsDb?.length) return null;
      const i0 = Math.floor(a * env.rate), i1 = Math.max(i0 + 1, Math.ceil(b * env.rate));
      let s = 0, c = 0, mx = -90;
      for (let i = i0; i < Math.min(env.rmsDb.length, i1); i++) { s += env.rmsDb[i]; c++; if (env.rmsDb[i] > mx) mx = env.rmsDb[i]; }
      return c ? { avg: Math.round(s / c), max: mx } : null;
    };
    const motionAt = (a, b) => {
      if (!motion?.samples?.length) return null;
      const i0 = Math.floor(a * motion.rate), i1 = Math.max(i0 + 1, Math.ceil(b * motion.rate));
      let s = 0, c = 0;
      for (let i = i0; i < Math.min(motion.samples.length, i1); i++) { s += motion.samples[i]; c++; }
      const v = c ? s / c : 0;
      return { value: Math.round(v * 10000) / 10000, level: v < 0.0015 ? 'static' : v < 0.008 ? 'low' : v < 0.03 ? 'medium' : 'high' };
    };

    const segments = pieces.map(p => {
      const start = r3(p.start), end = r3(p.end);
      const seg = {
        id: `seg-${key}-${Math.round(start * 1000)}-${Math.round(end * 1000)}`,
        mediaName: record.mediaName,
        kind: p.kind,
        start, end, duration: r3(end - start),
        sceneIndex: sceneAt(start + 0.01).index
      };
      const issues = [];
      const hints = [];
      if (p.utterance) {
        seg.transcript = { text: p.utterance.text, wordCount: p.utterance.wordCount, confidence: p.utterance.confidence };
        if (p.utterance.confidence !== null && p.utterance.confidence < 0.55) issues.push('low_transcript_confidence');
      }
      if (info.hasVideo) {
        const mv = motionAt(start, end);
        const blackRatio = r3(coverage(black, start, end));
        const frozenRatio = r3(coverage(frozen, start, end));
        seg.visual = { motion: mv?.level || null, motionValue: mv?.value ?? null, blackRatio, frozenRatio };
        if (blackRatio > 0.5) issues.push('black_frames');
        if (frozenRatio > 0.6) issues.push('static_image');
      }
      if (info.hasAudio) {
        const db = dbAt(start, end);
        const silentRatio = r3(coverage(silences, start, end));
        const clipRatio = coverage(clipping, start, end);
        seg.audio = { rmsDb: db?.avg ?? null, peakDb: db?.max ?? null, silentRatio, clipping: clipRatio > 0 };
        if (clipRatio > 0) issues.push('audio_clipping');
        if (p.kind === 'speech' && silentRatio > 0.6) issues.push('speech_mostly_silent');
      }
      if (p.kind === 'speech') hints.push(info.hasVideo ? 'a-roll' : 'voice-over');
      if (p.kind === 'visual') {
        if (!issues.includes('black_frames') && !issues.includes('static_image')) hints.push('b-roll-candidate');
        if (seg.audio && seg.audio.silentRatio < 0.3) hints.push('has-ambient-audio');
      }
      if (p.kind === 'audio' && record.audio?.rhythm?.bpm) hints.push('music-like');
      if (p.kind === 'pause') hints.push(pauses.some(x => x.suggestedAction === 'trim' && overlap(start, end, x.start, x.end) > 0.1) ? 'trimmable-pause' : 'natural-pause');
      seg.quality = { usable: p.kind !== 'pause' && !issues.includes('black_frames'), issues };
      seg.hints = hints;
      return seg;
    });
    return { utterances, pauses, segments };
  }

  /* ---------------------------------------------------------------- quadros */

  frameFile(projectId, mediaName, time, width = 480) {
    return path.join(this.framesDir(projectId, mediaName), `${String(Math.round(time * 1000)).padStart(8, '0')}-w${width}.jpg`);
  }

  /** Extrai (com cache) um quadro da mídia original no instante pedido. */
  async extractFrame(projectId, mediaName, time, width = 480, signal) {
    const w = clamp(Math.round(Number(width) || 480), 160, 1920);
    const info = mediaService.lookupMediaSync(projectId, mediaName) || {};
    const t = clamp(Number(time) || 0, 0, Math.max(0, (info.duration || 0) - 0.05));
    const out = this.frameFile(projectId, mediaName, t, w);
    if (fs.existsSync(out)) return { file: out, time: r3(t), width: w };
    const src = mediaService.resolveMediaFile(projectId, mediaName);
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (!info.isImage) args.push('-ss', t.toFixed(3));
    args.push('-i', src, '-frames:v', '1', '-vf', `scale=${w}:-2`, '-q:v', '5', out);
    await runFfmpeg(args, { signal, timeout: 30000 });
    if (!fs.existsSync(out)) throw new Error(`Não foi possível extrair o quadro de "${mediaName}" em ${t.toFixed(2)}s`);
    return { file: out, time: r3(t), width: w };
  }

  planFrames(record, segments) {
    if (!record.info.hasVideo) return [];
    const wanted = [];
    for (const seg of segments) {
      if (seg.kind === 'pause') continue;
      const ratios = seg.duration > 24 ? [0.12, 0.5, 0.88] : seg.duration > 9 ? [0.25, 0.75] : [0.5];
      for (const r of ratios) wanted.push({ time: r3(seg.start + seg.duration * r), segmentId: seg.id, sceneIndex: seg.sceneIndex, primary: r === 0.5 || ratios.length > 1 && r === ratios[0] });
    }
    let list = wanted;
    if (list.length > MAX_FRAMES_PER_MEDIA) list = list.filter(f => f.primary);
    if (list.length > MAX_FRAMES_PER_MEDIA) {
      const step = list.length / MAX_FRAMES_PER_MEDIA;
      list = Array.from({ length: MAX_FRAMES_PER_MEDIA }, (_, i) => list[Math.floor(i * step)]);
    }
    return list.map(f => ({ id: `fr-${record.mediaKey}-${Math.round(f.time * 1000)}`, time: f.time, segmentId: f.segmentId, sceneIndex: f.sceneIndex }));
  }

  async extractFrames(projectId, record, frames, signal, onProgress) {
    let done = 0;
    const queue = [...frames];
    const worker = async () => {
      while (queue.length) {
        const f = queue.shift();
        try { await this.extractFrame(projectId, record.mediaName, f.time, 480, signal); } catch (err) { if (err.code === 'CANCELLED') throw err; f.failed = true; }
        onProgress?.(++done / frames.length);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return frames.filter(f => !f.failed);
  }

  /* ---------------------------------------------------------------- pipeline por arquivo */

  async analyzeMediaFile(projectId, media, opts = {}, hooks = {}) {
    const file = mediaService.resolveMediaFile(projectId, media.name);
    const fp = this.fingerprint(file);
    let record = this.loadRecord(projectId, media.name);
    if (record && (record.fingerprint.hash !== fp.hash || opts.force)) {
      if (record.fingerprint.hash !== fp.hash) {
        this.purgeTranscriptCache(projectId, media.name);
        try { fs.rmSync(this.framesDir(projectId, media.name), { recursive: true, force: true }); } catch {}
      }
      record = null;
    }
    const kind = media.isImage ? 'image' : media.video ? 'video' : 'audio';
    if (!record) {
      record = {
        schema: SCHEMA,
        analysisVersion: ANALYSIS_VERSION,
        mediaName: media.name,
        displayName: media.displayName || media.name,
        mediaKey: mediaKeyOf(media.name),
        fingerprint: fp,
        createdAt: new Date().toISOString(),
        info: {
          kind,
          duration: kind === 'image' ? 0 : media.duration || 0,
          width: media.width || null,
          height: media.height || null,
          fps: kind === 'video' ? media.fps || null : null, fpsRate: media.fpsRate || null,
          orientation: media.width && media.height ? (media.width > media.height ? 'landscape' : media.width < media.height ? 'portrait' : 'square') : null,
          hasVideo: kind === 'video',
          hasAudio: kind !== 'image' && Boolean(media.audio),
          videoCodec: media.videoCodec || null,
          audioCodec: media.audioCodec || null,
          sampleRate: media.sampleRate || null,
          channels: media.channels || null,
          bitRate: media.bitRate || null,
          bytes: fp.bytes,
          generated: /^motion_comp-/.test(media.name)
        },
        steps: {}
      };
    } else {
      record.fingerprint = fp;
    }
    const step = async (name, weight, fn) => {
      const startedAt = Date.now();
      hooks.onStep?.(name, 0);
      try {
        await fn(p => hooks.onStep?.(name, p));
        record.steps[name] = { status: 'done', at: new Date().toISOString(), ms: Date.now() - startedAt };
      } catch (err) {
        if (err.code === 'CANCELLED') throw err;
        record.steps[name] = { status: 'failed', at: new Date().toISOString(), error: String(err.message || err).slice(0, 300) };
      }
      this.saveRecord(projectId, record);
      hooks.onStep?.(name, 1);
    };
    const signal = hooks.signal;
    const info = record.info;

    if (info.hasVideo && record.steps.visual?.status !== 'done') {
      await step('visual', 3, async p => { record.visual = await this.analyzeVisual(file, info, opts, signal, p); });
    }
    if (info.hasAudio && record.steps.audio?.status !== 'done') {
      await step('audio', 2, async p => { record.audio = await this.analyzeAudio(file, info, opts, signal, p); });
    }
    const wantTranscript = opts.transcribe !== false && info.hasAudio;
    const tStatus = record.steps.transcript?.status;
    const langChanged = opts.language && record.transcript?.requestedLanguage && opts.language !== record.transcript.requestedLanguage;
    if (wantTranscript && (tStatus !== 'done' || langChanged) && !(tStatus === 'unavailable' && !this.whisperAvailable())) {
      if (!this.whisperAvailable()) {
        record.transcript = { available: false, reason: 'O reconhecimento de fala (Faster-Whisper) não está pronto neste computador. Em Configurações › Sistema, use Reparar.' };
        record.steps.transcript = { status: 'unavailable', at: new Date().toISOString() };
        this.saveRecord(projectId, record);
      } else if ((record.audio?.activeRatio ?? 1) < 0.02) {
        record.transcript = { available: true, file: null, segmentCount: 0, wordCount: 0, note: 'Áudio praticamente silencioso; transcrição dispensada.' };
        record.steps.transcript = { status: 'done', at: new Date().toISOString(), ms: 0 };
        this.saveRecord(projectId, record);
      } else {
        delete record.steps.transcript;
        await step('transcript', 6, async p => {
          const { result, file: tf, model, language } = await this.transcribe(projectId, media.name, opts, signal, p);
          const segs = result.segments || [];
          const probs = [];
          for (const s of segs) for (const w of s.words || []) if (Number.isFinite(w.probability)) probs.push(w.probability);
          record.transcript = {
            available: true,
            source: 'faster-whisper',
            file: tf,
            model,
            requestedLanguage: language,
            language: result.language || null,
            segmentCount: segs.length,
            wordCount: segs.reduce((n, s) => n + (s.words?.length || String(s.text || '').split(/\s+/).filter(Boolean).length), 0),
            wordTimestamps: segs.some(s => s.words?.length),
            confidence: probs.length ? r3(probs.reduce((a, b) => a + b, 0) / probs.length) : null
          };
        });
      }
    }

    await step('segments', 1, async p => {
      const transcript = record.transcript?.file ? this.loadTranscript(projectId, record) : null;
      const built = this.buildSegments(record, transcript);
      record.utterances = built.utterances;
      record.pauses = built.pauses;
      record.segments = built.segments;
      const frames = await this.extractFrames(projectId, record, this.planFrames(record, built.segments), signal, p);
      record.frames = frames;
      const bySeg = new Map();
      for (const f of frames) { if (!bySeg.has(f.segmentId)) bySeg.set(f.segmentId, []); bySeg.get(f.segmentId).push(f.id); }
      for (const s of record.segments) s.frames = bySeg.get(s.id) || [];
      record.segmentVersion = SEGMENT_VERSION;
      record.analysisVersion = ANALYSIS_VERSION;
      record.analyzedAt = new Date().toISOString();
    });
    // índice visual: descritores medidos nos quadros já extraídos (+ rostos quando o detector local existe)
    if (info.hasVideo && opts.visualIndex !== false) {
      await step('look', 2, async p => {
        const transcript = record.transcript?.file ? this.loadTranscript(projectId, record) : null;
        const words = transcript ? this.buildUtterances(transcript).words : [];
        const wantFaces = opts.faces !== false;
        record.lookSummary = await require('./visual-index').indexRecord(record, {
          words, signal, onProgress: p,
          getFrameFile: async f => (await this.extractFrame(projectId, record.mediaName, f.time, 480, signal)).file,
          detectFaces: wantFaces ? times => require('./visual-framing').detectFacesInMedia(projectId, file, times, { width: info.width || 1920, height: info.height || 1080 }) : null
        });
      });
    }
    this.remapAnnotations(projectId, record);
    return record;
  }

  /* ---------------------------------------------------------------- jobs */

  loadJobs(projectId) { return readJson(this.jobsPath(projectId), []) || []; }

  persistJob(job) {
    const list = this.loadJobs(job.projectId).filter(j => j.id !== job.id);
    list.unshift(job);
    writeJsonAtomic(this.jobsPath(job.projectId), list.slice(0, 15));
  }

  /** Normaliza um job persistido: marca como interrompido se o processo que o executava morreu. */
  reconcile(job) {
    if (!job || !['running', 'queued'].includes(job.status)) return job;
    const live = this.jobs.get(job.id);
    if (live) return live.job;
    const stale = Date.now() - Date.parse(job.heartbeatAt || job.updatedAt || job.createdAt) > STALE_MS;
    if (job.pid === process.pid || stale) {
      job.status = 'interrupted';
      job.step = 'Interrompido (processo encerrado). Chame media_analyze_project novamente: o que já foi analisado é reaproveitado.';
      job.resumable = true;
      for (const it of job.items || []) if (it.status === 'running' || it.status === 'queued') it.status = 'pending';
      try { this.persistJob(job); } catch {}
    }
    return job;
  }

  publicJob(job) {
    if (!job) return null;
    const { options, ...rest } = job;
    return { ...rest, options: { transcribe: options?.transcribe, language: options?.language, whisperModel: options?.whisperModel, force: options?.force } };
  }

  getJob(projectId, jobId = null) {
    const list = this.loadJobs(projectId).map(j => this.reconcile(j));
    if (jobId) {
      const live = this.jobs.get(jobId);
      return this.publicJob(live ? live.job : list.find(j => j.id === jobId) || null);
    }
    return this.publicJob(list[0] || null);
  }

  activeJob(projectId) {
    for (const { job } of this.jobs.values()) if (job.projectId === projectId && job.status === 'running') return job;
    const other = this.loadJobs(projectId).map(j => this.reconcile(j)).find(j => j.status === 'running');
    return other || null;
  }

  /**
   * Transcrição automática ao importar pela interface: legendas, corte pelo texto, Revisar e o agente
   * dependem da fala, e antes ela só existia depois de um clique em cada painel. Só roda com o modelo de
   * transcrição já instalado (nunca baixa nada por conta própria), espera a análise em curso do projeto
   * terminar e junta importações seguidas numa análise só. CREATIVE_STUDIO_NO_AUTO_TRANSCRIBE=1 desliga.
   */
  scheduleAutoAnalysis(projectId, delay = 1500) {
    const id = safeId(projectId);
    if (!id || process.env.CREATIVE_STUDIO_NO_AUTO_TRANSCRIBE === '1') return false;
    if (!this._autoTimers) this._autoTimers = new Map();
    clearTimeout(this._autoTimers.get(id));
    const timer = setTimeout(async () => {
      this._autoTimers.delete(id);
      if (this.activeJob(id)) { this.scheduleAutoAnalysis(id, 8000); return; }
      try {
        const { whisperModelManager } = require('../speech/whisper-model-manager');
        const preferred = whisperModelManager.getDefaultModelId();
        const model = ['base', 'small', 'medium', 'large-v3'].includes(preferred) ? preferred : 'small';
        if (!whisperModelManager.resolveModelPath(model).local) return;
        await this.startAnalysis(id, { transcribe: true, whisperModel: model, localFilesOnly: true, client: 'auto-import' });
      } catch (err) { console.warn(`[Análise automática] ${id}: ${err.message}`); }
    }, delay);
    timer.unref?.();
    this._autoTimers.set(id, timer);
    return true;
  }

  /**
   * Inicia (ou reaproveita) a análise do projeto. Idempotente: arquivos já analisados e inalterados
   * não são reprocessados; se já existe um job em execução para o projeto, ele é retornado.
   */
  async startAnalysis(projectId, opts = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const running = this.activeJob(id);
    if (running) return { job: this.publicJob(running), reused: true };

    let medias = (await mediaService.listMedia(id)).filter(m => !/^lib-/.test(m.name)); // sons da biblioteca não são gravações
    if (Array.isArray(opts.mediaNames) && opts.mediaNames.length) {
      const wanted = [];
      for (const n of opts.mediaNames) wanted.push(await this.resolveMedia(id, n));
      medias = wanted;
    }
    if (!medias.length) throw new Error('O projeto não possui mídias. Importe arquivos com media_import antes de analisar.');

    const options = {
      transcribe: opts.transcribe !== false,
      language: opts.language || 'auto',
      whisperModel: opts.whisperModel || opts.model || 'small',
      localFilesOnly: opts.localFilesOnly === true,
      force: Boolean(opts.force),
      sceneThreshold: opts.sceneThreshold,
      noiseDb: opts.noiseDb,
      minSilence: opts.minSilence
    };
    const items = medias.map(m => {
      const fresh = options.force ? { state: 'missing' } : this.freshness(id, m, options.transcribe ? null : false);
      return { mediaName: m.name, displayName: m.displayName || m.name, kind: m.kind, duration: m.duration || 0, status: fresh.state === 'fresh' ? 'cached' : 'queued', step: fresh.state === 'fresh' ? 'Reaproveitado do cache' : 'Na fila', progress: fresh.state === 'fresh' ? 100 : 0 };
    });
    const now = new Date().toISOString();
    const job = {
      id: uid('ajob'), projectId: id, kind: 'media-analysis', status: 'running', pid: process.pid,
      createdAt: now, updatedAt: now, heartbeatAt: now, startedBy: opts.client || 'local',
      options, items, progress: 0, step: 'Preparando análise', error: null
    };
    const pending = items.filter(i => i.status === 'queued');
    if (!pending.length) {
      job.status = 'completed';
      job.progress = 100;
      job.step = 'Todas as mídias já estavam analisadas (cache reaproveitado)';
      job.completedAt = now;
      job.cached = true;
      this.persistJob(job);
      return { job: this.publicJob(job), reused: false };
    }

    const controller = new AbortController();
    const entry = { job, controller, promise: null };
    this.jobs.set(job.id, entry);
    this.persistJob(job);
    entry.promise = this.runJob(entry, medias).finally(() => setTimeout(() => this.jobs.delete(job.id), 30000).unref());
    entry.promise.catch(() => {});
    return { job: this.publicJob(job), reused: false };
  }

  async runJob(entry, medias) {
    // whisperAvailable (síncrona) lê a descoberta completa: na partida, espera a da worker em vez de refazê-la aqui
    if (!toolCapabilitiesReady()) await getToolCapabilitiesAsync().catch(() => null);
    const { job, controller } = entry;
    const byName = new Map(medias.map(m => [m.name, m]));
    let lastPersist = 0;
    const touch = (force = false) => {
      const active = job.items.filter(i => i.status !== 'cached');
      const total = active.reduce((n, i) => n + Math.max(1, i.duration), 0) || 1;
      job.progress = Math.round(active.reduce((n, i) => n + (Math.max(1, i.duration) * i.progress) / 100, 0) / total * 100);
      job.updatedAt = job.heartbeatAt = new Date().toISOString();
      if (force || Date.now() - lastPersist > 1200) { lastPersist = Date.now(); try { this.persistJob(job); } catch {} }
    };
    const beat = setInterval(() => touch(true), HEARTBEAT_MS);
    const weights = { visual: [0, 35], audio: [35, 50], transcript: [50, 88], segments: [88, 100] };
    const labels = { visual: 'Analisando imagem (cenas, preto, movimento)', audio: 'Analisando áudio (silêncio, picos, batidas)', transcript: 'Transcrevendo fala (Faster-Whisper)', segments: 'Gerando segmentos e quadros' };
    const queue = job.items.filter(i => i.status === 'queued');
    const worker = async () => {
      while (queue.length && !controller.signal.aborted) {
        const item = queue.shift();
        item.status = 'running';
        try {
          const record = await this.analyzeMediaFile(job.projectId, byName.get(item.mediaName), job.options, {
            signal: controller.signal,
            onStep: (name, p) => {
              const [a, b] = weights[name] || [0, 100];
              item.step = labels[name] || name;
              item.progress = Math.round(a + (b - a) * clamp(p, 0, 1));
              job.step = `${item.displayName}: ${item.step}`;
              touch();
            }
          });
          const failed = Object.entries(record.steps).filter(([, s]) => s.status === 'failed');
          item.status = failed.length ? 'partial' : 'done';
          item.step = failed.length ? `Concluído com falhas: ${failed.map(([k, s]) => `${k} (${s.error})`).join('; ')}`.slice(0, 300) : 'Concluído';
          item.progress = 100;
          item.segmentCount = record.segments?.length || 0;
        } catch (err) {
          if (err.code === 'CANCELLED' || controller.signal.aborted) { item.status = 'cancelled'; item.step = 'Cancelado'; }
          else { item.status = 'failed'; item.step = String(err.message || err).slice(0, 300); }
        }
        touch(true);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(MEDIA_CONCURRENCY, queue.length) }, worker));
    } finally {
      clearInterval(beat);
    }
    for (const it of job.items) if (it.status === 'queued') it.status = controller.signal.aborted ? 'cancelled' : 'pending';
    const failed = job.items.filter(i => i.status === 'failed').length;
    job.status = controller.signal.aborted ? 'cancelled' : failed === job.items.filter(i => i.status !== 'cached').length && failed ? 'failed' : 'completed';
    job.step = job.status === 'cancelled' ? 'Cancelado (o que já foi analisado permanece em cache)' : failed ? `Concluído com ${failed} falha(s)` : 'Análise concluída';
    if (job.status !== 'cancelled') job.progress = 100;
    job.completedAt = new Date().toISOString();
    touch(true);
    try {
      storage.recordAudit({ client: job.startedBy, tool: 'media_analyze_project', projectId: job.projectId, status: job.status === 'completed' ? 'ok' : job.status, summary: `Análise de mídia: ${job.items.filter(i => i.status === 'done').length} analisada(s), ${job.items.filter(i => i.status === 'cached').length} em cache${failed ? `, ${failed} com falha` : ''}` });
    } catch {}
    return job;
  }

  /** Aguarda o job terminar por até `seconds` (para clientes MCP com limite de duração por chamada). */
  async waitJob(jobId, seconds) {
    const entry = this.jobs.get(jobId);
    if (!entry?.promise || !(seconds > 0)) return;
    let timer;
    await Promise.race([entry.promise.catch(() => {}), new Promise(res => { timer = setTimeout(res, seconds * 1000); })]);
    clearTimeout(timer);
  }

  cancelAnalysis(projectId, jobId = null) {
    for (const entry of this.jobs.values()) {
      if (entry.job.projectId === projectId && (!jobId || entry.job.id === jobId) && entry.job.status === 'running') {
        entry.controller.abort();
        return { ok: true, job: this.publicJob(entry.job), note: 'Cancelamento solicitado.' };
      }
    }
    const job = this.getJob(projectId, jobId);
    return { ok: false, job, note: job?.status === 'running' ? 'O job está em execução em outro processo do Phanes; cancele pela mesma conexão que o iniciou.' : 'Nenhuma análise em execução.' };
  }

  /* ---------------------------------------------------------------- anotações editoriais */

  loadAnnotations(projectId) { return readJson(this.annotationsPath(projectId), {}) || {}; }

  /** Após reanálise, reata anotações cujos segmentos mudaram de limites ao segmento com maior sobreposição. */
  remapAnnotations(projectId, record) {
    const ann = this.loadAnnotations(projectId);
    const ids = new Set((record.segments || []).map(s => s.id));
    let dirty = false;
    for (const [id, a] of Object.entries(ann)) {
      if (a.mediaName !== record.mediaName || a.custom || ids.has(id)) continue;
      let best = null;
      for (const s of record.segments || []) {
        const o = overlap(a.start, a.end, s.start, s.end) / Math.max(0.01, a.end - a.start);
        if (o >= 0.6 && (!best || o > best.o)) best = { o, s };
      }
      if (best && !ann[best.s.id]) { ann[best.s.id] = { ...a, start: best.s.start, end: best.s.end, remappedFrom: id }; delete ann[id]; }
      else { a.custom = true; a.orphaned = true; } // mantém o trecho anotado como segmento personalizado
      dirty = true;
    }
    if (dirty) writeJsonAtomic(this.annotationsPath(projectId), ann);
  }

  /**
   * Grava tags/descrições editoriais. Cada item referencia um segmento existente (segmentId) ou
   * define um trecho próprio (mediaName + start + end), que passa a existir como segmento "custom".
   */
  async annotate(projectId, items = [], client = 'mcp-client') {
    if (!Array.isArray(items) || !items.length) throw new Error('Informe "segments": lista de { segmentId | mediaName+start+end, tags, description, role, rating, notes }');
    const ann = this.loadAnnotations(projectId);
    const results = [];
    const cleanTags = list => [...new Set((Array.isArray(list) ? list : [list]).map(t => String(t || '').trim().toLowerCase().slice(0, 40)).filter(Boolean))];
    for (const item of items.slice(0, 200)) {
      let id = item.segmentId || item.id;
      let base;
      try {
        if (id) {
          base = this.findSegment(projectId, id);
          if (!base) throw new Error(`Segmento não encontrado: ${id}`);
        } else {
          const media = await this.resolveMedia(projectId, item.mediaName);
          const record = this.requireRecord(projectId, media.name);
          const start = r3(item.start), end = r3(item.end);
          if (!(end > start) || start < 0 || end > record.info.duration + 0.05) throw new Error(`Intervalo inválido para "${media.name}": ${item.start}–${item.end}s (duração ${record.info.duration}s)`);
          id = `seg-${record.mediaKey}-${Math.round(start * 1000)}-${Math.round(end * 1000)}`;
          base = this.findSegment(projectId, id) || { id, mediaName: media.name, start, end, custom: true };
        }
      } catch (err) {
        results.push({ segmentId: id || null, ok: false, error: err.message });
        continue;
      }
      const prev = ann[id] || { mediaName: base.mediaName, start: base.start, end: base.end, tags: [], custom: Boolean(base.custom) };
      let tags = item.tags !== undefined ? cleanTags(item.tags) : prev.tags || [];
      if (item.addTags) tags = [...new Set([...tags, ...cleanTags(item.addTags)])];
      if (item.removeTags) { const rm = new Set(cleanTags(item.removeTags)); tags = tags.filter(t => !rm.has(t)); }
      const next = { ...prev, tags: tags.slice(0, 24), updatedAt: new Date().toISOString(), updatedBy: client };
      if (item.description !== undefined) next.description = String(item.description || '').slice(0, 600);
      if (item.role !== undefined) next.role = String(item.role || '').slice(0, 60);
      if (item.notes !== undefined) next.notes = String(item.notes || '').slice(0, 600);
      if (item.rating !== undefined) next.rating = item.rating === null ? null : clamp(Math.round(+item.rating), 1, 5);
      if (item.relevant !== undefined) next.relevant = Boolean(item.relevant);
      const empty = !next.tags.length && !next.description && !next.role && !next.notes && !next.rating && !next.relevant;
      if (empty && !next.custom) delete ann[id]; else ann[id] = next;
      results.push({ segmentId: id, ok: true, tags: next.tags, custom: Boolean(next.custom) });
    }
    writeJsonAtomic(this.annotationsPath(projectId), ann);
    return { ok: results.every(r => r.ok), updated: results.filter(r => r.ok).length, results };
  }

  removeAnnotation(projectId, segmentId) {
    const ann = this.loadAnnotations(projectId);
    if (!ann[segmentId]) return { ok: false };
    delete ann[segmentId];
    writeJsonAtomic(this.annotationsPath(projectId), ann);
    return { ok: true };
  }

  /* ---------------------------------------------------------------- consultas */

  recordsFor(projectId, mediaName = null) {
    const index = mediaService.loadIndex(projectId);
    const names = mediaName ? [mediaName] : Object.keys(index);
    return names.map(n => this.loadRecord(projectId, n)).filter(Boolean);
  }

  /** Todos os segmentos (analisados + personalizados) com as anotações editoriais aplicadas. */
  allSegments(projectId, mediaName = null) {
    const ann = this.loadAnnotations(projectId);
    let sem = new Map(); try { sem = require('./scene-semantics').sceneSemantics.decorateMap(projectId); } catch {}
    const out = [];
    const seen = new Set();
    for (const record of this.recordsFor(projectId, mediaName)) {
      for (const s of record.segments || []) {
        seen.add(s.id);
        out.push(this.decorate(s, ann[s.id], record, sem.get(s.id)));
      }
    }
    for (const [id, a] of Object.entries(ann)) {
      if (seen.has(id) || !a.custom || (mediaName && a.mediaName !== mediaName)) continue;
      const record = this.loadRecord(projectId, a.mediaName);
      if (!record) continue;
      out.push(this.decorate({ id, mediaName: a.mediaName, kind: 'custom', start: a.start, end: a.end, duration: r3(a.end - a.start), quality: { usable: true, issues: [] }, hints: [], frames: [] }, a, record));
    }
    return out;
  }

  decorate(seg, a, record, se = null) {
    const out = { ...seg, displayName: record.displayName };
    // leitura semântica (scene-semantics): só vale para o mesmo conteúdo de mídia
    if (se && se.fingerprint === record.fingerprint?.hash) out.semantic = { summary: se.observed?.summary, setting: se.observed?.setting, objects: se.observed?.objects, actions: se.observed?.actions, terms: se.terms, by: se.by?.provider };
    if (seg.kind === 'custom') {
      const text = (record.utterances || []).filter(u => overlap(seg.start, seg.end, u.start, u.end) > 0.2).map(u => u.text).join(' ');
      if (text) out.transcript = { text, wordCount: text.split(/\s+/).length, confidence: null };
      out.frames = (record.frames || []).filter(f => f.time >= seg.start && f.time <= seg.end).map(f => f.id);
    }
    out.tags = a?.tags || [];
    if (a?.description) out.description = a.description;
    if (a?.role) out.role = a.role;
    if (a?.notes) out.notes = a.notes;
    if (a?.rating) out.rating = a.rating;
    if (a?.relevant) out.relevant = true;
    return out;
  }

  findSegment(projectId, segmentId) {
    const m = /^seg-([0-9a-f]{10})-/.exec(String(segmentId || ''));
    if (!m) return null;
    const index = mediaService.loadIndex(projectId);
    const name = Object.keys(index).find(n => mediaKeyOf(n) === m[1]);
    if (!name) return null;
    return this.allSegments(projectId, name).find(s => s.id === segmentId) || null;
  }

  compactSegment(s, textLimit = 160) {
    const out = { id: s.id, media: s.mediaName, kind: s.kind, start: s.start, end: s.end, duration: s.duration };
    if (s.transcript?.text) out.text = s.transcript.text.length > textLimit ? `${s.transcript.text.slice(0, textLimit)}…` : s.transcript.text;
    if (s.tags?.length) out.tags = s.tags;
    if (s.role) out.role = s.role;
    if (s.description) out.description = s.description;
    if (s.rating) out.rating = s.rating;
    if (s.semantic?.summary) out.sees = s.semantic.summary.length > 160 ? `${s.semantic.summary.slice(0, 160)}…` : s.semantic.summary;
    if (s.relevant) out.relevant = true;
    if (s.visual?.motion) out.motion = s.visual.motion;
    if (s.quality?.issues?.length) out.issues = s.quality.issues;
    if (s.quality && !s.quality.usable) out.usable = false;
    if (s.hints?.length) out.hints = s.hints;
    const look = s.visual?.look;
    if (look) {
      out.look = { content: look.content, sharpness: look.sharpness };
      if (look.people) out.look.people = look.people.presence;
      if (look.people?.framing) out.look.framing = `${look.people.framing.size}/${look.people.framing.side}`;
      if (look.textLines) out.look.textLines = look.textLines;
      if (look.changes?.length) out.look.changes = look.changes.map(c => (c.word ? `${c.t}s "${c.word}"` : `${c.t}s`));
    }
    if (Number.isFinite(s.quality?.technicalScore)) out.technicalScore = s.quality.technicalScore;
    if (s.frames?.length) out.frames = s.frames;
    return out;
  }

  listSegments(projectId, f = {}) {
    let list = this.allSegments(projectId, f.mediaName || null);
    const kinds = f.kind ? (Array.isArray(f.kind) ? f.kind : String(f.kind).split(',')).map(k => k.trim()) : null;
    if (kinds) list = list.filter(s => kinds.includes(s.kind));
    else if (!f.includePauses) list = list.filter(s => s.kind !== 'pause');
    if (f.tags?.length) { const want = (Array.isArray(f.tags) ? f.tags : [f.tags]).map(t => String(t).toLowerCase()); list = list.filter(s => want.every(t => s.tags.includes(t))); }
    if (f.anyTags?.length) { const want = (Array.isArray(f.anyTags) ? f.anyTags : [f.anyTags]).map(t => String(t).toLowerCase()); list = list.filter(s => want.some(t => s.tags.includes(t))); }
    if (f.role) list = list.filter(s => s.role === f.role);
    if (f.tagged === true) list = list.filter(s => s.tags.length || s.description || s.role);
    if (f.tagged === false) list = list.filter(s => !s.tags.length && !s.description && !s.role);
    if (f.usableOnly) list = list.filter(s => s.quality?.usable !== false);
    if (Number.isFinite(+f.minDuration)) list = list.filter(s => s.duration >= +f.minDuration || s.kind === 'image');
    if (Number.isFinite(+f.maxDuration)) list = list.filter(s => s.duration <= +f.maxDuration);
    if (Number.isFinite(+f.start) || Number.isFinite(+f.end)) {
      const a = Number.isFinite(+f.start) ? +f.start : 0, b = Number.isFinite(+f.end) ? +f.end : Infinity;
      list = list.filter(s => s.end > a && s.start < b);
    }
    // índice visual (visual-index.js): dicas medidas, tipo de conteúdo, plano e qualidade técnica
    const asList = v => (Array.isArray(v) ? v : String(v).split(',')).map(x => String(x).trim().toLowerCase()).filter(Boolean);
    if (f.hints) { const want = asList(f.hints); list = list.filter(s => want.every(h => (s.hints || []).includes(h))); }
    if (f.anyHints) { const want = asList(f.anyHints); list = list.filter(s => want.some(h => (s.hints || []).includes(h))); }
    if (f.excludeIssues) { const bad = asList(f.excludeIssues); list = list.filter(s => !(s.quality?.issues || []).some(i => bad.includes(i))); }
    if (f.content) { const want = asList(f.content); list = list.filter(s => want.includes(s.visual?.look?.content)); }
    if (f.framing) { const want = asList(f.framing); list = list.filter(s => want.includes(s.visual?.look?.people?.framing?.size)); }
    if (f.people === true) list = list.filter(s => (s.visual?.look?.people?.presence || 0) >= 0.6);
    if (f.people === false) list = list.filter(s => s.visual?.look?.people && s.visual.look.people.presence === 0);
    if (Number.isFinite(+f.minTechnicalScore)) list = list.filter(s => (s.quality?.technicalScore ?? 1) >= +f.minTechnicalScore);
    let scored = null;
    if (f.query) {
      const terms = norm(f.query).split(/\s+/).filter(Boolean);
      // camadas pesadas de forma diferente: o que o agente/usuário anotou > fala > dicas medidas > nome
      const fields = s => [
        [3, `${s.tags.join(' ')} ${s.description || ''} ${s.role || ''} ${s.notes || ''} ${s.semantic ? [s.semantic.summary, s.semantic.setting, ...(s.semantic.objects || []), ...(s.semantic.actions || []), ...(s.semantic.terms || [])].join(' ') : ''}`],
        [2, s.transcript?.text || ''],
        [1, `${(s.hints || []).join(' ')} ${s.visual?.look?.content || ''} ${s.visual?.look?.people?.framing?.size || ''} ${(s.visual?.look?.changes || []).map(c => c.word || '').join(' ')}`],
        [0.5, s.displayName || '']
      ].map(([w, t]) => [w, norm(t)]);
      const any = f.match === 'any';
      scored = new Map();
      list = list.filter(s => {
        const fs_ = fields(s);
        let score = 0, hit = 0;
        for (const t of terms) { const best = Math.max(0, ...fs_.filter(([, h]) => h.includes(t)).map(([w]) => w)); if (best) { hit++; score += best; } }
        if (any ? hit === 0 : hit < terms.length) return false;
        scored.set(s.id, r3(score + (s.rating || 0) * 0.2 + (s.quality?.technicalScore ?? 0.5) * 0.3));
        return true;
      });
    }
    if (scored && (f.match === 'any' || f.rank)) list.sort((a, b) => scored.get(b.id) - scored.get(a.id) || a.start - b.start);
    else list.sort((a, b) => a.mediaName.localeCompare(b.mediaName) || a.start - b.start);
    const total = list.length;
    const offset = Math.max(0, Math.floor(+f.offset || +f.cursor || 0));
    const limit = clamp(Math.floor(+f.limit || 40), 1, 200);
    const page = list.slice(offset, offset + limit);
    return {
      projectId, total, offset, limit,
      nextOffset: offset + limit < total ? offset + limit : null,
      totalDuration: r3(list.reduce((n, s) => n + s.duration, 0)),
      segments: (f.detail === 'full' ? page : page.map(s => this.compactSegment(s, clamp(+f.textLimit || 160, 40, 2000)))).map(s => (scored ? { ...s, score: scored.get(s.id) } : s))
    };
  }

  frameUrl(projectId, mediaName, time, width = 480) {
    return `/api/projects/${encodeURIComponent(projectId)}/intelligence/frame?media=${encodeURIComponent(mediaName)}&t=${time}&w=${width}`;
  }

  getSegment(projectId, segmentId, opts = {}) {
    const seg = this.findSegment(projectId, segmentId);
    if (!seg) {
      const err = new Error(`Segmento não encontrado: ${segmentId}. Os IDs vêm de media_list_segments.`);
      err.code = 'SEGMENT_NOT_FOUND';
      throw err;
    }
    const record = this.requireRecord(projectId, seg.mediaName);
    const out = { ...seg, media: { name: record.mediaName, displayName: record.displayName, ...record.info } };
    out.frames = (record.frames || []).filter(f => (seg.frames || []).includes(f.id) || (f.time >= seg.start && f.time <= seg.end)).map(f => ({ id: f.id, time: f.time, url: this.frameUrl(projectId, record.mediaName, f.time) }));
    out.pauses = (record.pauses || []).filter(p => p.start >= seg.start - 0.01 && p.end <= seg.end + 0.01);
    out.events = {
      sceneCuts: (record.visual?.scenes || []).map(s => s.start).filter(t => t > seg.start && t < seg.end),
      audioPeaks: (record.audio?.peaks || []).filter(p => p.time >= seg.start && p.time <= seg.end),
      beats: (record.audio?.rhythm?.times || []).filter(t => t >= seg.start && t <= seg.end).slice(0, 60)
    };
    if (opts.words && record.transcript?.file) out.words = this.transcriptRange(projectId, seg.mediaName, { start: seg.start, end: seg.end, words: true }).words;
    return out;
  }

  /** Falas de um intervalo, sem carregar a transcrição inteira no contexto do agente. */
  transcriptRange(projectId, mediaName, opts = {}) {
    const record = this.requireRecord(projectId, mediaName);
    const start = Math.max(0, Number(opts.start) || 0);
    const end = Number.isFinite(+opts.end) && +opts.end > start ? +opts.end : record.info.duration;
    const base = { projectId, mediaName: record.mediaName, start: r3(start), end: r3(end), language: record.transcript?.language || null };
    if (!record.transcript?.available) return { ...base, available: false, reason: record.transcript?.reason || 'Transcrição não executada para esta mídia', utterances: [] };
    const maxChars = clamp(Math.floor(+opts.maxChars || 6000), 500, 40000);
    const utterances = [];
    let chars = 0;
    let nextStart = null;
    for (const u of record.utterances || []) {
      if (u.end <= start || u.start >= end) continue;
      if (chars + u.text.length > maxChars && utterances.length) { nextStart = u.start; break; }
      chars += u.text.length;
      utterances.push({ start: u.start, end: u.end, text: u.text, confidence: u.confidence });
    }
    const out = { ...base, available: true, model: record.transcript.model, confidence: record.transcript.confidence, utteranceCount: utterances.length, utterances, nextStart, truncated: nextStart !== null };
    if (opts.words) {
      const limitEnd = nextStart ?? end;
      const transcript = this.loadTranscript(projectId, record);
      const words = [];
      for (const s of transcript?.segments || []) {
        for (const w of s.words || []) {
          if (w.end <= start || w.start >= limitEnd) continue;
          const item = { s: w.start, e: w.end, w: w.word };
          if (Number.isFinite(w.probability)) item.p = Math.round(w.probability * 100) / 100;
          words.push(item);
        }
      }
      out.words = words.slice(0, 3000);
      out.wordFormat = 's=início, e=fim (segundos na mídia), w=palavra, p=probabilidade (0–1, quando disponível)';
      out.lowConfidenceWords = words.filter(w => w.p !== undefined && w.p < 0.5).length;
    }
    return out;
  }

  /** Palavra cuja pronúncia atravessa o instante t da mídia (corte ali interromperia a fala). */
  wordAt(projectId, mediaName, t, margin = 0.06) {
    const record = this.loadRecord(projectId, mediaName);
    if (!record?.transcript?.file) return null;
    const key = `${projectId}/${mediaName}/${record.updatedAt}`;
    if (this.wordCache?.key !== key) {
      const words = [];
      for (const s of this.loadTranscript(projectId, record)?.segments || []) for (const w of s.words || []) if (!(Number.isFinite(w.probability) && w.probability < 0.15)) words.push(w);
      this.wordCache = { key, words };
    }
    const w = this.wordCache.words.find(x => t > x.start + margin && t < x.end - margin);
    return w ? { word: w.word, start: w.start, end: w.end } : null;
  }

  /**
   * Corrige palavras mal reconhecidas na transcrição salva, sem retranscrever e sem mexer nos tempos
   * de palavras não corrigidas. Cada correção: { find, replace, near?, all? } (texto citado) ou
   * { start, end, replace } (palavras cujo meio cai no intervalo). As correções ficam registradas no
   * arquivo de transcrição (original → novo) e sobrevivem a reanálises que reutilizam esse arquivo
   * (mesmo modelo e idioma); transcrever com outro modelo gera um arquivo novo, sem as correções.
   * Devolve as palavras alteradas, em tempos da mídia, para propagar às legendas da timeline.
   */
  correctTranscript(projectId, mediaName, corrections = [], { client = 'mcp-client', dryRun = false } = {}) {
    const record = JSON.parse(JSON.stringify(this.requireRecord(projectId, mediaName)));
    const file = this.transcriptFile(projectId, record);
    const transcript = file ? readJson(file) : null;
    if (!transcript?.segments?.length) throw Object.assign(new Error(`"${mediaName}" não tem transcrição salva. Execute media_analyze_project (transcribe=true) antes de corrigir.`), { code: 'TRANSCRIPT_MISSING' });
    if (!Array.isArray(corrections) || !corrections.length) throw Object.assign(new Error('Informe ao menos uma correção.'), { code: 'INVALID_ARGUMENTS' });
    const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^[^\p{L}\p{N}$%]+|[^\p{L}\p{N}$%]+$/gu, '');
    const flat = [];
    transcript.segments.forEach((s, si) => (s.words || []).forEach((w, wi) => { if (w.end > w.start) flat.push({ w, si, wi }); }));
    const changes = [], errors = [];
    corrections.slice(0, 200).forEach((c, ci) => {
      const replace = String(c?.replace ?? c?.text ?? '').trim();
      if (!replace) { errors.push({ index: ci, code: 'EMPTY_REPLACE', message: 'replace vazio: para remover uma fala use removeRanges no plano, não a correção da transcrição.' }); return; }
      let spans = [];
      if (c.find !== undefined) {
        const toks = String(c.find).split(/\s+/).map(norm).filter(Boolean);
        if (!toks.length) { errors.push({ index: ci, code: 'EMPTY_FIND', message: 'find vazio.' }); return; }
        for (let i = 0; i + toks.length <= flat.length; i++) if (toks.every((t, j) => norm(flat[i + j].w.word) === t)) spans.push([i, i + toks.length - 1]);
        if (!spans.length) { errors.push({ index: ci, code: 'NOT_FOUND', message: `"${c.find}" não aparece na transcrição de "${mediaName}".` }); return; }
        if (Number.isFinite(+c.near) && c.near !== null && c.near !== '') {
          const t = +c.near;
          spans.sort((a, b) => Math.abs(flat[a[0]].w.start - t) - Math.abs(flat[b[0]].w.start - t));
          spans = [spans[0]];
        } else if (spans.length > 1 && !c.all) {
          errors.push({ index: ci, code: 'AMBIGUOUS', message: `"${c.find}" aparece ${spans.length} vezes; informe near (segundos da mídia) ou all=true.`, occurrences: spans.slice(0, 20).map(s => r3(flat[s[0]].w.start)) });
          return;
        }
      } else if (Number.isFinite(+c.start) && Number.isFinite(+c.end) && +c.end > +c.start) {
        const idx = flat.map((f, i) => [i, (f.w.start + f.w.end) / 2]).filter(([, m]) => m >= +c.start && m <= +c.end).map(([i]) => i);
        if (!idx.length) { errors.push({ index: ci, code: 'NOT_FOUND', message: `Nenhuma palavra entre ${c.start}s e ${c.end}s.` }); return; }
        spans = [[idx[0], idx[idx.length - 1]]];
      } else { errors.push({ index: ci, code: 'INVALID_CORRECTION', message: 'Cada correção precisa de find (texto) ou start+end (segundos da mídia).' }); return; }
      for (const [i0, i1] of spans) {
        const span = flat.slice(i0, i1 + 1);
        const from = span.map(f => f.w.word.trim()).join(' ');
        // pontuação colada ao fim do trecho original é preservada se a correção não trouxer a sua
        const trail = (/[.,!?;:…]+$/.exec(span[span.length - 1].w.word.trim()) || [''])[0];
        const outWords = replace.split(/\s+/);
        const findHasPunct = c.find !== undefined && /[.,!?;:…]$/.test(String(c.find).trim());
        if (trail && !findHasPunct && !/[.,!?;:…]$/.test(outWords[outWords.length - 1])) outWords[outWords.length - 1] += trail;
        const t0 = span[0].w.start, t1 = span[span.length - 1].w.end;
        let timed;
        if (outWords.length === span.length) timed = span.map((f, k) => ({ word: outWords[k], start: f.w.start, end: f.w.end, probability: f.w.probability }));
        else {
          // redistribui o intervalo do trecho pelo tamanho das novas palavras
          const total = outWords.reduce((n, w) => n + w.length + 1, 0);
          let at = t0;
          timed = outWords.map(w => { const d = (t1 - t0) * (w.length + 1) / total; const o = { word: w, start: r3(at), end: r3(at + d) }; at += d; return o; });
        }
        changes.push({ index: ci, span: [i0, i1], from, to: outWords.join(' '), start: r3(t0), end: r3(t1), words: timed, oldWords: span.map(f => ({ word: f.w.word.trim(), start: f.w.start, end: f.w.end })) });
      }
    });
    // conflitos: duas correções no mesmo trecho
    changes.sort((a, b) => a.span[0] - b.span[0]);
    for (let k = 1; k < changes.length; k++) if (changes[k].span[0] <= changes[k - 1].span[1]) { errors.push({ index: changes[k].index, code: 'OVERLAP', message: `A correção sobrepõe outra no trecho ${changes[k].start}s.` }); changes.splice(k--, 1); }
    const summary = changes.map(c => ({ from: c.from, to: c.to, start: c.start, end: c.end }));
    // lote atômico: com qualquer erro nada é gravado (o agente corrige o pedido e reenvia)
    if (dryRun || !changes.length || errors.length) return { ok: errors.length === 0 && changes.length > 0, applied: false, dryRun: Boolean(dryRun), mediaName, changes: summary, errors, changed: errors.length ? [] : changes.map(c => ({ from: c.from, to: c.to, oldWords: c.oldWords, words: c.words })) };

    // aplica de trás para frente (índices estáveis) segmento a segmento
    for (const ch of [...changes].reverse()) {
      const first = flat[ch.span[0]], last = flat[ch.span[1]];
      const at = new Date().toISOString();
      const fresh = ch.words.map(w => ({ ...w, word: ` ${w.word}`, corrected: true, probability: w.probability ?? 1 }));
      fresh[0].original = ch.from;
      if (first.si === last.si) transcript.segments[first.si].words.splice(first.wi, ch.span[1] - ch.span[0] + 1, ...fresh);
      else {
        // trecho atravessa segmentos: as novas palavras ficam no primeiro, o resto é removido dos seguintes
        const segs = transcript.segments;
        segs[first.si].words.splice(first.wi, segs[first.si].words.length - first.wi, ...fresh);
        for (let s = first.si + 1; s < last.si; s++) segs[s].words = [];
        segs[last.si].words.splice(0, last.wi + 1);
      }
      (transcript.corrections = transcript.corrections || []).push({ at, client, from: ch.from, to: ch.to, start: ch.start, end: ch.end });
    }
    for (const s of transcript.segments) if (Array.isArray(s.words) && s.words.length) {
      s.text = ` ${s.words.map(w => w.word.trim()).join(' ')}`;
      s.start = Math.min(s.start, s.words[0].start); s.end = Math.max(s.end, s.words[s.words.length - 1].end);
    }
    transcript.segments = transcript.segments.filter(s => !Array.isArray(s.words) || s.words.length);
    writeJsonAtomic(file, transcript);

    // índice: falas, pausas e segmentos refletem o texto corrigido (tempos e quadros preservados)
    const oldFrames = new Map((record.segments || []).map(s => [s.id, s.frames]));
    const built = this.buildSegments(record, transcript);
    record.utterances = built.utterances;
    record.pauses = built.pauses;
    record.segments = built.segments.map(s => ({ ...s, frames: oldFrames.get(s.id) || s.frames || [] }));
    record.transcript = { ...record.transcript, segmentCount: transcript.segments.length, wordCount: transcript.segments.reduce((n,s)=>n+(s.words?.length || 0),0), corrections: (transcript.corrections || []).length, correctedAt: new Date().toISOString() };
    this.saveRecord(projectId, record);
    this.wordCache = null;
    this.remapAnnotations(projectId, record);
    return { ok: true, applied: true, mediaName, changes: summary, errors, changed: changes.map(c => ({ from: c.from, to: c.to, oldWords: c.oldWords, words: c.words })) };
  }

  /** Palavras (com tempos) de um intervalo da mídia — base das legendas geradas a partir de um plano. */
  wordsInRange(projectId, mediaName, start, end, { confidence = false, boundaries = false } = {}) {
    const record = this.loadRecord(projectId, mediaName);
    if (!record?.transcript?.file) return [];
    const out = [];
    for (const s of this.loadTranscript(projectId, record)?.segments || []) {
      for (const [i, w] of (s.words || []).entries()) {
        const mid = (w.start + w.end) / 2;
        if (mid < start || mid > end) continue;
        if (!(record.utterances || []).some(u => mid >= u.start - 0.02 && mid <= u.end + 0.02)) continue; // ignora alucinações descartadas
        const text = String(w.word || '').trim();
        const startsSentence = boundaries && i === 0 && /^\p{Lu}(?:\p{Ll}|\W|$)/u.test(text) &&
          !/^(?:e|ou|que|de|para|como|porque|sendo)[,.]?$/iu.test(text);
        out.push({ start: w.start, end: w.end, word: w.word,
          ...(confidence && Number.isFinite(w.probability) ? { probability: w.probability } : {}),
          ...(startsSentence ? { startsSentence: true } : {}) });
      }
    }
    return out;
  }

  /** Busca termos/frases na fala de todas as mídias analisadas (ignora acentos e maiúsculas). */
  searchTranscript(projectId, query, opts = {}) {
    const q = norm(query).replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
    if (!q.length) throw new Error('Informe "query" com ao menos um termo');
    const limit = clamp(Math.floor(+opts.limit || 20), 1, 100);
    const matches = [];
    let total = 0;
    const searched = [];
    for (const record of this.recordsFor(projectId, opts.mediaName || null)) {
      if (!record.transcript?.file) continue;
      searched.push(record.mediaName);
      const transcript = this.loadTranscript(projectId, record);
      const words = [];
      for (const s of transcript?.segments || []) {
        if (s.words?.length) for (const w of s.words) words.push({ t: norm(w.word).replace(/[^\p{L}\p{N}]/gu, ''), start: w.start, end: w.end });
        else words.push({ t: norm(s.text), start: s.start, end: s.end, whole: true });
      }
      const hit = (start, end) => {
        total++;
        if (matches.length >= limit) return;
        const utter = (record.utterances || []).find(u => start >= u.start - 0.05 && start < u.end) || null;
        const seg = (record.segments || []).find(s => start >= s.start - 0.05 && start < s.end) || null;
        matches.push({ mediaName: record.mediaName, start: r3(start), end: r3(end), text: utter?.text || null, utterance: utter ? { start: utter.start, end: utter.end } : null, segmentId: seg?.id || null });
      };
      for (let i = 0; i < words.length; i++) {
        if (words[i].whole) { if (q.every(t => words[i].t.includes(t))) hit(words[i].start, words[i].end); continue; }
        if (opts.anyTerm) { if (q.some(t => words[i].t === t || (t.length > 3 && words[i].t.startsWith(t)))) hit(words[i].start, words[i].end); continue; }
        let ok = true;
        for (let k = 0; k < q.length && ok; k++) {
          const w = words[i + k];
          ok = Boolean(w) && !w.whole && (w.t === q[k] || (q[k].length > 3 && w.t.startsWith(q[k])));
        }
        if (ok) hit(words[i].start, words[i + q.length - 1].end);
      }
    }
    return { projectId, query, mediasSearched: searched.length, totalMatches: total, returned: matches.length, matches, note: searched.length ? undefined : 'Nenhuma mídia com transcrição disponível. Execute media_analyze_project (transcribe=true).' };
  }

  audioEvents(projectId, mediaName, opts = {}) {
    const record = this.requireRecord(projectId, mediaName);
    if (!record.audio) return { projectId, mediaName: record.mediaName, available: false, reason: record.info.hasAudio ? (record.steps.audio?.error || 'Análise de áudio pendente') : 'A mídia não possui áudio', events: [] };
    const start = Math.max(0, Number(opts.start) || 0);
    const end = Number.isFinite(+opts.end) && +opts.end > start ? +opts.end : record.info.duration;
    const all = ['silence', 'pause', 'clipping', 'peak', 'beat'];
    const types = opts.types?.length ? (Array.isArray(opts.types) ? opts.types : String(opts.types).split(',')).map(t => t.trim()).filter(t => all.includes(t)) : ['silence', 'pause', 'clipping', 'peak'];
    const events = [];
    const inRange = (a, b = a) => b >= start && a <= end;
    if (types.includes('silence')) for (const s of record.audio.silences) if (inRange(s.start, s.end)) events.push({ type: 'silence', start: s.start, end: s.end, duration: s.duration });
    if (types.includes('pause')) for (const p of record.pauses || []) if (inRange(p.start, p.end)) events.push({ type: 'pause', start: p.start, end: p.end, duration: p.duration, pauseType: p.type, narrative: p.narrative, suggestedAction: p.suggestedAction, cut: p.cut });
    if (types.includes('clipping')) for (const c of record.audio.clipping) if (inRange(c.start, c.end)) events.push({ type: 'clipping', start: c.start, end: c.end, duration: c.duration });
    if (types.includes('peak')) for (const p of record.audio.peaks) if (inRange(p.time)) events.push({ type: 'peak', start: p.time, db: p.db, aboveMedianDb: p.aboveMedianDb });
    if (types.includes('beat')) for (const t of record.audio.rhythm.times) if (inRange(t)) events.push({ type: record.audio.rhythm.kind === 'beat' ? 'beat' : 'onset', start: t });
    events.sort((a, b) => a.start - b.start);
    const offset = Math.max(0, Math.floor(+opts.offset || 0));
    const limit = clamp(Math.floor(+opts.limit || 120), 1, 600);
    const trims = (record.pauses || []).filter(p => p.suggestedAction === 'trim');
    return {
      projectId, mediaName: record.mediaName, available: true, range: { start: r3(start), end: r3(end) }, types,
      summary: {
        duration: record.info.duration,
        loudness: record.audio.loudness,
        medianDb: record.audio.medianDb,
        activeRatio: record.audio.activeRatio,
        silenceCount: record.audio.silences.length,
        clippingDetected: record.audio.clipping.length > 0 || (record.audio.loudness.truePeakDbfs ?? -99) > -0.1,
        tempo: { bpm: record.audio.rhythm.bpm, confidence: record.audio.rhythm.confidence, kind: record.audio.rhythm.kind, count: record.audio.rhythm.times.length },
        removablePauses: { count: trims.length, seconds: r3(trims.reduce((n, p) => n + (p.savesSeconds || 0), 0)) },
        thresholds: { silenceNoiseDb: record.audio.noiseDb, minSilence: record.audio.minSilence }
      },
      total: events.length, offset, limit, nextOffset: offset + limit < events.length ? offset + limit : null,
      events: events.slice(offset, offset + limit),
      notes: 'Pausas com suggestedAction="trim" trazem "cut" (intervalo na mídia que pode ser removido preservando a respiração). Pausas narrativas (narrative=true) devem ser mantidas. Clipping e batidas são aproximados.'
    };
  }

  visualEvents(projectId, mediaName, opts = {}) {
    const record = this.requireRecord(projectId, mediaName);
    if (!record.visual) return { projectId, mediaName: record.mediaName, available: false, reason: record.info.hasVideo ? (record.steps.visual?.error || 'Análise visual pendente') : 'A mídia não possui vídeo', info: record.info, events: [] };
    const start = Math.max(0, Number(opts.start) || 0);
    const end = Number.isFinite(+opts.end) && +opts.end > start ? +opts.end : record.info.duration;
    const all = ['scene', 'black', 'frozen', 'motion_change'];
    const types = opts.types?.length ? (Array.isArray(opts.types) ? opts.types : String(opts.types).split(',')).map(t => t.trim()).filter(t => all.includes(t)) : all;
    const events = [];
    const inRange = (a, b = a) => b >= start && a <= end;
    if (types.includes('scene')) for (const s of record.visual.scenes) if (inRange(s.start, s.end)) events.push({ type: 'scene', index: s.index, start: s.start, end: s.end, duration: s.duration });
    if (types.includes('black')) for (const b of record.visual.black) if (inRange(b.start, b.end)) events.push({ type: 'black', start: b.start, end: b.end, duration: b.duration });
    if (types.includes('frozen')) for (const b of record.visual.frozen) if (inRange(b.start, b.end)) events.push({ type: 'frozen', start: b.start, end: b.end, duration: b.duration });
    if (types.includes('motion_change')) for (const c of record.visual.motionChanges) if (inRange(c.time)) events.push({ type: 'motion_change', start: c.time, from: c.from, to: c.to });
    events.sort((a, b) => a.start - b.start);
    const offset = Math.max(0, Math.floor(+opts.offset || 0));
    const limit = clamp(Math.floor(+opts.limit || 120), 1, 600);
    return {
      projectId, mediaName: record.mediaName, available: true, range: { start: r3(start), end: r3(end) }, types,
      info: { duration: record.info.duration, width: record.info.width, height: record.info.height, fps: record.info.fps, orientation: record.info.orientation },
      summary: {
        sceneCount: record.visual.scenes.length,
        blackSeconds: r3(record.visual.black.reduce((n, b) => n + b.duration, 0)),
        frozenSeconds: r3(record.visual.frozen.reduce((n, b) => n + b.duration, 0)),
        motion: { average: record.visual.motion.average, level: record.visual.motion.level },
        sceneThreshold: record.visual.sceneThreshold
      },
      total: events.length, offset, limit, nextOffset: offset + limit < events.length ? offset + limit : null,
      events: events.slice(offset, offset + limit)
    };
  }

  /** Storyboard por tempo. Com sheet=true devolve também uma folha de contato (uma única imagem com todos os quadros). */
  async storyboard(projectId, mediaName, opts = {}) {
    const record = this.requireRecord(projectId, mediaName);
    if (!record.info.hasVideo && record.info.kind !== 'image') return { projectId, mediaName: record.mediaName, frames: [], note: 'Mídia somente de áudio: não há quadros.' };
    const start = Math.max(0, Number(opts.start) || 0);
    const end = Number.isFinite(+opts.end) && +opts.end > start ? +opts.end : record.info.duration;
    const max = clamp(Math.floor(+opts.maxFrames || 12), 1, 30);
    let frames;
    if (record.info.kind === 'image') frames = [{ id: `fr-${record.mediaKey}-0`, time: 0, segmentId: record.segments?.[0]?.id || null, sceneIndex: 1 }];
    else if (Number.isFinite(+opts.interval) && +opts.interval > 0) {
      const step = Math.max(+opts.interval, (end - start) / max);
      frames = [];
      for (let t = start + step / 2; t < end && frames.length < max; t += step) frames.push({ id: `fr-${record.mediaKey}-${Math.round(t * 1000)}`, time: r3(t), segmentId: (record.segments || []).find(s => t >= s.start && t < s.end)?.id || null, sceneIndex: (record.visual?.scenes || []).find(s => t >= s.start && t < s.end)?.index || 1 });
    } else {
      frames = (record.frames || []).filter(f => f.time >= start && f.time <= end);
      if (frames.length > max) { const step = frames.length / max; frames = Array.from({ length: max }, (_, i) => frames[Math.floor(i * step)]); }
    }
    const segById = new Map(this.allSegments(projectId, record.mediaName).map(s => [s.id, s]));
    const items = frames.map((f, i) => {
      const seg = segById.get(f.segmentId);
      const item = { n: i + 1, id: f.id, time: f.time, sceneIndex: f.sceneIndex, segmentId: f.segmentId, url: this.frameUrl(projectId, record.mediaName, f.time) };
      if (seg?.transcript?.text) item.speech = seg.transcript.text.slice(0, 120);
      if (seg?.tags?.length) item.tags = seg.tags;
      return item;
    });
    const out = { projectId, mediaName: record.mediaName, displayName: record.displayName, duration: record.info.duration, range: { start: r3(start), end: r3(end) }, sceneCount: record.visual?.scenes?.length || 1, frameCount: items.length, frames: items };
    if (opts.sheet !== false && items.length) {
      try {
        out.sheet = await this.contactSheet(projectId, record, items, opts.signal);
      } catch (err) {
        out.sheetError = String(err.message || err).slice(0, 200);
      }
    }
    return out;
  }

  async contactSheet(projectId, record, items, signal) {
    const tc = t => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
    const cells = [];
    for (const it of items) {
      let file = null;
      try { file = (await this.extractFrame(projectId, record.mediaName, it.time, 480, signal)).file; } catch {}
      cells.push({ file, label: `#${it.n}  ${tc(it.time)}` });
    }
    const ratio = record.info.width && record.info.height ? record.info.height / record.info.width : 9 / 16;
    return this.sheetFromFiles(cells, ratio);
  }

  /** Monta uma única imagem (folha de contato) a partir de arquivos/buffers de quadros já extraídos. */
  async sheetFromFiles(items, ratio = 9 / 16, { columns } = {}) {
    const { createCanvas, loadImage } = require('@napi-rs/canvas');
    const cols = columns || (items.length <= 4 ? items.length : items.length <= 9 ? 3 : 4);
    const rows = Math.ceil(items.length / cols);
    const cw = 320;
    const ch = Math.round(cw * clamp(ratio, 0.4, 1.8));
    const gap = 6;
    const canvas = createCanvas(cols * cw + (cols + 1) * gap, rows * ch + (rows + 1) * gap);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#111114';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < items.length; i++) {
      const x = gap + (i % cols) * (cw + gap);
      const y = gap + Math.floor(i / cols) * (ch + gap);
      try {
        const img = await loadImage(items[i].buffer || items[i].file);
        ctx.drawImage(img, x, y, cw, ch);
      } catch {
        ctx.fillStyle = '#2a2a30';
        ctx.fillRect(x, y, cw, ch);
      }
      const label = String(items[i].label || `#${i + 1}`);
      ctx.font = 'bold 15px Arial, sans-serif';
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(0,0,0,0.72)';
      ctx.fillRect(x, y, tw + 12, 22);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label, x + 6, y + 16);
    }
    const buffer = canvas.toBuffer('image/jpeg', 78);
    return { mime: 'image/jpeg', buffer, width: canvas.width, height: canvas.height, columns: cols, rows };
  }

  /** Visão geral compacta: estado da análise e resumo por mídia (base da recuperação de contexto). */
  async overview(projectId) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const medias = await mediaService.listMedia(id);
    const ann = this.loadAnnotations(id);
    const items = medias.map(m => {
      // sons gerados pela biblioteca do Phanes não são gravações: não precisam de análise
      if (/^lib-/.test(m.name)) return { mediaName: m.name, displayName: m.displayName || m.name, kind: m.kind, duration: m.duration || 0, analysis: 'library' };
      const fresh = this.freshness(id, m);
      const rec = fresh.record;
      const item = { mediaName: m.name, displayName: m.displayName || m.name, kind: m.kind, duration: m.duration || 0, width: m.width || null, height: m.height || null, fps: m.kind === 'video' ? m.fps : null, analysis: fresh.state };
      if (fresh.need?.length) item.pendingSteps = fresh.need;
      if (!rec || fresh.state === 'stale') return item;
      const segs = rec.segments || [];
      const count = k => segs.filter(s => s.kind === k).length;
      item.analysisVersion = rec.analysisVersion || `${rec.schema || SCHEMA}.${rec.segmentVersion || SEGMENT_VERSION}`;
      item.analyzedAt = rec.analyzedAt || rec.updatedAt;
      item.orientation = rec.info.orientation;
      item.segments = { total: segs.filter(s => s.kind !== 'pause').length, speech: count('speech'), visual: count('visual'), audio: count('audio'), pauses: count('pause') };
      item.sceneCount = rec.visual?.scenes?.length || 0;
      item.frameCount = rec.frames?.length || 0;
      if (rec.transcript) item.transcript = rec.transcript.available ? { language: rec.transcript.language, words: rec.transcript.wordCount, confidence: rec.transcript.confidence, speechSeconds: r3((rec.utterances || []).reduce((n, u) => n + (u.end - u.start), 0)) } : { available: false, reason: rec.transcript.reason };
      if (rec.audio) item.audio = { integratedLufs: rec.audio.loudness.integratedLufs, truePeakDbfs: rec.audio.loudness.truePeakDbfs, activeRatio: rec.audio.activeRatio, silenceCount: rec.audio.silences.length, clipping: rec.audio.clipping.length > 0, bpm: rec.audio.rhythm.bpm };
      const issues = [];
      if (rec.visual?.black?.length) issues.push(`${rec.visual.black.length} trecho(s) preto(s)`);
      if (rec.visual?.frozen?.length) issues.push(`${rec.visual.frozen.length} trecho(s) estático(s)`);
      if (rec.audio?.clipping?.length) issues.push(`clipping em ${rec.audio.clipping.length} ponto(s)`);
      for (const [k, s] of Object.entries(rec.steps)) if (s.status === 'failed') issues.push(`falha em ${k}: ${s.error}`);
      if (issues.length) item.technicalIssues = issues;
      item.taggedSegments = Object.values(ann).filter(a => a.mediaName === m.name).length;
      return item;
    });
    const job = this.getJob(id);
    const analyzed = items.filter(i => i.analysis === 'fresh' || i.analysis === 'library').length;
    return {
      projectId: id,
      analysisVersion: ANALYSIS_VERSION,
      status: job?.status === 'running' ? 'running' : !items.length ? 'no_media' : analyzed === items.length ? 'ready' : analyzed ? 'partial' : 'not_analyzed',
      mediaCount: items.length,
      analyzedCount: analyzed,
      whisperAvailable: this.whisperAvailable(),
      totalSegments: items.reduce((n, i) => n + (i.segments?.total || 0), 0),
      taggedSegments: Object.keys(ann).length,
      job,
      medias: items
    };
  }

  async getOverview(projectId) {
    return this.overview(projectId);
  }

  getMediaAnalysis(projectId, mediaName) {
    const record = this.requireRecord(projectId, mediaName);
    return {
      analysisVersion: record.analysisVersion || `${record.schema || SCHEMA}.${record.segmentVersion || SEGMENT_VERSION}`,
      schema: record.schema || SCHEMA,
      segmentVersion: record.segmentVersion || SEGMENT_VERSION,
      mediaName: record.mediaName,
      displayName: record.displayName,
      info: record.info,
      analyzedAt: record.analyzedAt,
      transcript: record.transcript || null,
      utterances: record.utterances || [],
      pauses: record.pauses || [],
      silences: record.audio?.silences || [],
      scenes: record.visual?.scenes || [],
      black: record.visual?.black || [],
      frozen: record.visual?.frozen || [],
      frames: record.frames || [],
      loudness: record.audio?.loudness || null,
      rhythm: record.audio ? { bpm: record.audio.rhythm.bpm, kind: record.audio.rhythm.kind } : null
    };
  }

  /** Remove os dados de inteligência de uma mídia excluída do projeto. */
  forget(projectId, mediaName) {
    try { fs.rmSync(this.recordPath(projectId, mediaName), { force: true }); } catch {}
    try { fs.rmSync(this.framesDir(projectId, mediaName), { recursive: true, force: true }); } catch {}
    this.purgeTranscriptCache(projectId, mediaName);
  }
}

const mediaIntelligenceService = new MediaIntelligenceService();

module.exports = { mediaIntelligenceService, MediaIntelligenceService, mediaKeyOf, mergeRanges, ANALYSIS_VERSION };
