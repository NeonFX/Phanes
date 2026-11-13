'use strict';

/**
 * Exportação por quadros: decodifica as mídias com FFmpeg, compõe cada quadro com o
 * MESMO compositor usado no preview do editor (compositor.js) e codifica em H.264/MP4.
 * O áudio é mixado por um grafo de filtros do FFmpeg a partir do mesmo modelo de timeline.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const compositor = require('./compositor');
const { mediaService } = require('./media-service');
const { getToolCapabilities, killProcessTree } = require('../integrations/tool-locator');

let canvasLib = null;
function loadCanvas() {
  if (canvasLib) return canvasLib;
  try {
    canvasLib = require('@napi-rs/canvas');
  } catch (err) {
    throw new Error('Dependência "@napi-rs/canvas" ausente. Execute "npm install" na pasta do Creative Studio.');
  }
  return canvasLib;
}

const IMAGE_RE = /\.(png|jpg|jpeg|webp|gif)$/i;
const even = n => Math.max(2, Math.round(n / 2) * 2);

/** Lê quadros RGBA crus de um processo FFmpeg com contrapressão. */
class RawVideoDecoder {
  constructor({ file, startSource, fps, width, height }) {
    this.file = file;
    this.startSource = Math.max(0, startSource);
    this.fps = fps;
    this.width = width;
    this.height = height;
    this.frameSize = width * height * 4;
    this.chunks = [];
    this.buffered = 0;
    this.ended = false;
    this.readCount = 0;
    this.waiter = null;
    const { createCanvas } = loadCanvas();
    this.canvas = createCanvas(width, height);
    this.ctx = this.canvas.getContext('2d');
    this.hasFrame = false;
    const ffmpeg = getToolCapabilities().ffmpeg.path;
    this.proc = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-ss', this.startSource.toFixed(3), '-i', file, '-an', '-sn',
      '-vf', `fps=${fps},scale=${width}:${height}:flags=bilinear,setsar=1`, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.proc.stdout.on('data', chunk => {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      if (this.buffered > this.frameSize * 3) this.proc.stdout.pause();
      this.wake();
    });
    const finish = () => { this.ended = true; this.wake(); };
    this.proc.stdout.on('end', finish);
    this.proc.on('error', finish);
    this.proc.on('close', finish);
  }

  wake() {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }

  async readFrame() {
    while (this.buffered < this.frameSize) {
      if (this.ended) return null;
      await new Promise(resolve => { this.waiter = resolve; });
    }
    const out = Buffer.allocUnsafe(this.frameSize);
    let filled = 0;
    while (filled < this.frameSize) {
      const head = this.chunks[0];
      const need = this.frameSize - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, filled, 0, need);
        this.chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.buffered -= this.frameSize;
    if (this.buffered < this.frameSize * 2 && this.proc.stdout.isPaused()) this.proc.stdout.resume();
    return out;
  }

  /** Avança até o quadro correspondente ao tempo de origem pedido e o deixa no canvas. */
  async seekTo(sourceTime) {
    const target = Math.max(0, Math.round((sourceTime - this.startSource) * this.fps)) + 1;
    let last = null;
    while (this.readCount < target) {
      const buf = await this.readFrame();
      if (!buf) break; // fim da mídia: mantém o último quadro (congela)
      last = buf;
      this.readCount++;
    }
    if (last) {
      const { ImageData } = loadCanvas();
      this.ctx.putImageData(new ImageData(new Uint8ClampedArray(last.buffer, last.byteOffset, this.frameSize), this.width, this.height), 0, 0);
      this.hasFrame = true;
    }
    return this.hasFrame;
  }

  /** O pedido está atrás do que já foi lido? (exige reinício do decodificador) */
  isBehind(sourceTime) {
    const target = Math.round((sourceTime - this.startSource) * this.fps) + 1;
    return target < this.readCount - 1 || sourceTime < this.startSource - 0.5 / this.fps;
  }

  close() {
    this.ended = true;
    try { this.proc.stdout.destroy(); } catch {}
    killProcessTree(this.proc);
    this.wake();
  }
}

/** Fornece os quadros de origem (vídeo/imagem) que o compositor pede. */
class FrameSource {
  constructor(projectId, timeline, { width, height, fps }) {
    this.projectId = projectId;
    this.timeline = timeline;
    this.out = { width, height, fps };
    this.decoders = new Map();
    this.images = new Map();
    this.current = new Map();
    this.files = new Map();
  }

  resolve(mediaName) {
    if (!this.files.has(mediaName)) {
      let file = null;
      try { file = mediaService.resolveMediaFile(this.projectId, mediaName); } catch {}
      this.files.set(mediaName, file);
    }
    return this.files.get(mediaName);
  }

  decodeSize(clip) {
    const info = mediaService.lookupMediaSync(this.projectId, clip.mediaName) || {};
    const sw = info.width || clip.mediaWidth || this.out.width;
    const sh = info.height || clip.mediaHeight || this.out.height;
    let maxScale = Number(clip.transform?.scale) || 1;
    for (const k of clip.keyframes?.scale || []) maxScale = Math.max(maxScale, k.v);
    let k = Math.min(2.5, Math.max(1, maxScale));
    const contain = Math.min(this.out.width / sw, this.out.height / sh);
    const cover = Math.max(this.out.width / sw, this.out.height / sh);
    const base = clip.transform?.fit === 'cover' ? cover : contain;
    const f = Math.min(1, base * k);
    return { width: even(sw * f), height: even(sh * f) };
  }

  async prepare(layers) {
    this.current.clear();
    const needed = new Set();
    for (const layer of layers) {
      const clip = layer.clip;
      if (!clip.mediaName || clip.type === 'text' || clip.type === 'caption') continue;
      const file = this.resolve(clip.mediaName);
      if (!file) continue;
      if (IMAGE_RE.test(clip.mediaName)) {
        if (!this.images.has(clip.mediaName)) {
          try {
            const img = await loadCanvas().loadImage(file);
            this.images.set(clip.mediaName, { image: img, width: img.width, height: img.height });
          } catch { this.images.set(clip.mediaName, null); }
        }
        const im = this.images.get(clip.mediaName);
        if (im) this.current.set(clip.id, im);
        continue;
      }
      needed.add(clip.id);
      const st = compositor.sourceTime(clip, layer.localT);
      let dec = this.decoders.get(clip.id);
      if (dec && dec.isBehind(st)) { dec.close(); dec = null; }
      if (!dec) {
        const size = this.decodeSize(clip);
        dec = new RawVideoDecoder({ file, startSource: st, fps: this.out.fps, ...size });
        this.decoders.set(clip.id, dec);
      }
      if (await dec.seekTo(st)) this.current.set(clip.id, { image: dec.canvas, width: dec.width, height: dec.height });
    }
    for (const [id, dec] of this.decoders) {
      if (!needed.has(id)) { dec.close(); this.decoders.delete(id); }
    }
  }

  getFrame(clip) {
    return this.current.get(clip.id) || null;
  }

  close() {
    for (const dec of this.decoders.values()) dec.close();
    this.decoders.clear();
  }
}

function makeEnv(source, width, height) {
  const { createCanvas } = loadCanvas();
  const scratch = {};
  return {
    width,
    height,
    getFrame: clip => source.getFrame(clip),
    createCanvas: (w, h) => createCanvas(w, h),
    scratch: (name, w = width, h = height) => {
      const key = w === width && h === height ? name : `${name}:${w}x${h}`;
      return scratch[key] || (scratch[key] = createCanvas(w, h));
    },
    smoothing: 'high'
  };
}

/* ---------- Áudio ---------- */

function atempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s > 2.0001) { parts.push('atempo=2.0'); s /= 2; }
  while (s < 0.4999) { parts.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 0.001) parts.push(`atempo=${s.toFixed(4)}`);
  return parts;
}

function volumeExpr(list, scale) {
  // expressão por partes (linear / hold) em função de t (tempo local do clipe)
  const f = v => (v * scale).toFixed(4);
  let expr = f(list[list.length - 1].v);
  for (let i = list.length - 2; i >= 0; i--) {
    const a = list[i];
    const b = list[i + 1];
    const span = Math.max(0.001, b.t - a.t);
    const seg = a.e === 'hold' ? f(a.v) : `(${f(a.v)}+(${f(b.v - a.v)})*(t-${a.t.toFixed(3)})/${span.toFixed(3)})`;
    expr = `if(lt(t,${b.t.toFixed(3)}),${seg},${expr})`;
  }
  return `if(lt(t,${list[0].t.toFixed(3)}),${f(list[0].v)},${expr})`;
}

function buildAudioGraph(projectId, timeline, total, firstInputIndex) {
  const inputs = [];
  const filters = [];
  const buses = { voice: [], music: [], other: [] };
  const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  let n = 0;
  for (const clip of timeline.clips) {
    if (!clip.mediaName || clip.type === 'text' || clip.type === 'caption' || IMAGE_RE.test(clip.mediaName)) continue;
    const track = trackMap.get(clip.trackId);
    if (!track || track.muted || clip.muted || clip.audio?.muted) continue;
    if (clip.freeze && !clip.audio?.playDuringFreeze) continue;
    const hasRamp = Boolean(clip.speedRamp && Array.isArray(clip.speedRamp.points) && clip.speedRamp.points.length >= 2);
    if (hasRamp && clip.audio?.muteOnSpeedRamp) continue;
    const info = mediaService.lookupMediaSync(projectId, clip.mediaName);
    if (info && !info.audio) continue;
    let file;
    try { file = mediaService.resolveMediaFile(projectId, clip.mediaName); } catch { continue; }
    const trackVol = Number(track.volume ?? 1);
    const baseVol = Number(clip.audio?.volume ?? 1);
    const kf = clip.keyframes?.volume;
    if (!kf?.length && baseVol * trackVol <= 0.0005) continue;
    const start = Math.max(0, Number(clip.start) || 0);
    if (start >= total) continue;

    const dur = Math.min(Number(clip.duration) || 0, total - start);
    if (dur <= 0.01) continue;
    const inP = Math.max(0, Number(clip.inPoint) || 0);
    const mediaDur = Number(info?.duration) || Number(clip.mediaDuration) || 0;
    if (mediaDur > 0 && inP >= mediaDur - 0.005) continue;

    const idx = firstInputIndex + inputs.length / 2;
    const clipNum = n;
    let preLabel = null;
    const chain = [];

    if (hasRamp) {
      if (dur < 0.4) {
        const srcStart = Math.max(0, compositor.sourceTime(clip, 0));
        let srcEnd = Math.max(srcStart + 0.02, compositor.sourceTime(clip, dur));
        if (mediaDur > 0) srcEnd = Math.min(mediaDur, srcEnd);
        if (srcEnd <= srcStart + 0.005) continue;
        const avgSpeed = clamp((srcEnd - srcStart) / Math.max(0.02, dur), 0.1, 16);
        inputs.push('-i', file);
        preLabel = `[${idx}:a:0]`;
        chain.push(
          `atrim=start=${srcStart.toFixed(4)}:end=${srcEnd.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          ...atempoChain(avgSpeed),
          `apad=whole_dur=${dur.toFixed(4)}`,
          `atrim=0:${dur.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'
        );
      } else {
        const safeDur = Math.max(0.05, dur);
        const K = Math.max(4, Math.min(16, Math.ceil(safeDur / 0.35)));
        const segLabels = [];
        const segFilters = [];
        for (let sIdx = 0; sIdx < K; sIdx++) {
          const t0 = (sIdx / K) * safeDur;
          const t1 = ((sIdx + 1) / K) * safeDur;
          const segDur = Math.max(0.02, t1 - t0);
          const src0 = Math.max(0, compositor.sourceTime(clip, t0));
          let src1 = Math.max(src0 + 0.01, compositor.sourceTime(clip, t1));
          if (mediaDur > 0) {
            if (src0 >= mediaDur - 0.005) break;
            src1 = Math.min(mediaDur, src1);
            if (src0 >= src1 - 0.005) break;
          }
          const segSpeed = clamp((src1 - src0) / segDur, 0.1, 16);
          const segLabel = `[ars_${clipNum}_${sIdx}]`;
          const segChain = [
            `atrim=start=${src0.toFixed(4)}:end=${src1.toFixed(4)}`,
            'asetpts=PTS-STARTPTS',
            ...atempoChain(segSpeed),
            'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'
          ];
          segFilters.push(`[${idx}:a:0]${segChain.join(',')}${segLabel}`);
          segLabels.push(segLabel);
        }
        if (!segLabels.length) continue;
        inputs.push('-i', file);
        filters.push(...segFilters);
        if (segLabels.length === 1) {
          preLabel = segLabels[0];
        } else {
          const concatLabel = `[arc_${clipNum}]`;
          filters.push(`${segLabels.join('')}concat=n=${segLabels.length}:v=0:a=1${concatLabel}`);
          preLabel = concatLabel;
        }
        chain.push(
          `apad=whole_dur=${safeDur.toFixed(4)}`,
          `atrim=0:${safeDur.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'
        );
      }
    } else {
      const speed = clamp(Number(clip.speed) || 1, 0.1, 16);
      let endSrc = inP + dur * speed;
      if (mediaDur > 0) endSrc = Math.min(mediaDur, endSrc);
      if (endSrc <= inP + 0.005) continue;
      inputs.push('-i', file);
      preLabel = `[${idx}:a:0]`;
      chain.push(
        `atrim=start=${inP.toFixed(3)}:end=${endSrc.toFixed(3)}`,
        'asetpts=PTS-STARTPTS',
        ...atempoChain(speed),
        ...(clip.freeze ? [`apad=whole_dur=${dur.toFixed(4)}`, `atrim=0:${dur.toFixed(4)}`, 'asetpts=PTS-STARTPTS'] : []),
        'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'
      );
    }

    n++;
    if (kf?.length) chain.push(`volume='${volumeExpr(kf, trackVol)}':eval=frame`);
    else chain.push(`volume=${(baseVol * trackVol).toFixed(4)}`);
    const fi = Math.min(dur, Number(clip.audio?.fadeIn) || 0);
    const fo = Math.min(dur, Number(clip.audio?.fadeOut) || 0);
    if (fi > 0.005) chain.push(`afade=t=in:st=0:d=${fi.toFixed(3)}`);
    if (fo > 0.005) chain.push(`afade=t=out:st=${Math.max(0, dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
    const pan = Math.max(-1, Math.min(1, Number(clip.audio?.pan) || 0));
    if (Math.abs(pan) > 0.01) chain.push(`pan=stereo|c0=${(pan > 0 ? 1 - pan : 1).toFixed(3)}*c0|c1=${(pan < 0 ? 1 + pan : 1).toFixed(3)}*c1`);
    const delay = Math.round(start * 1000);
    if (delay > 0) chain.push(`adelay=${delay}:all=1`);
    const label = `[au${clipNum}]`;
    filters.push(`${preLabel}${chain.join(',')}${label}`);
    const bus = track.role === 'music' ? 'music' : track.role === 'voice' || track.type !== 'audio' ? 'voice' : 'other';
    buses[bus].push(label);
  }

  const mix = (labels, out) => {
    if (labels.length === 1) filters.push(`${labels[0]}anull${out}`);
    else filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0${out}`);
  };
  const finals = [];
  const duck = timeline.settings.audioDucking;
  if (duck?.enabled && buses.voice.length && buses.music.length) {
    mix(buses.voice, '[voicebus]');
    mix(buses.music, '[musicbus]');
    filters.push('[voicebus]asplit=2[voiceout][voicesc]');
    const threshold = Math.pow(10, (Number(duck.thresholdDb) || -24) / 20).toFixed(4);
    const ratio = Math.max(2, Math.min(20, Math.abs(Number(duck.reductionDb) || 15) / 1.5)).toFixed(1);
    filters.push(`[musicbus][voicesc]sidechaincompress=threshold=${threshold}:ratio=${ratio}:attack=${Number(duck.attackMs) || 80}:release=${Number(duck.releaseMs) || 350}[musicduck]`);
    finals.push('[voiceout]', '[musicduck]', ...buses.other);
  } else {
    finals.push(...buses.voice, ...buses.music, ...buses.other);
  }
  return { inputs, filters, finals };
}

/**
 * Renderiza [range.start, range.end] da timeline em outPath (MP4 H.264 + AAC).
 * opts: { width, height, fps, quality, range, signal, onProgress(fraction, fpsSpeed), log }
 */
async function exportTimelineToFile(projectId, timeline, outPath, opts = {}) {
  loadCanvas();
  const caps = getToolCapabilities();
  if (!caps.ffmpeg.available) throw new Error('FFmpeg não encontrado no sistema local');
  const width = even(opts.width);
  const height = even(opts.height);
  const fps = opts.fps || timeline.settings.fps || 30;
  const t0 = Math.max(0, Number(opts.range?.start) || 0);
  const t1 = Math.min(timeline.duration, Number(opts.range?.end) > t0 ? Number(opts.range.end) : timeline.duration);
  const total = Math.max(1 / fps, t1 - t0);
  const totalFrames = Math.max(1, Math.round(total * fps));
  const signal = opts.signal;

  const audio = buildAudioGraph(projectId, timeline, timeline.duration, 2);
  const filterParts = [...audio.filters];
  const all = ['[1:a]', ...audio.finals];
  let masterSuffix = '';
  if (timeline.settings?.audioNormalize) {
    masterSuffix = ',loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95:attack=5:release=50';
  } else if (timeline.settings?.clippingProtection !== false) {
    masterSuffix = ',alimiter=limit=0.98:attack=5:release=50';
  }
  filterParts.push(`${all.join('')}amix=inputs=${all.length}:duration=first:dropout_transition=0:normalize=0,atrim=start=${t0.toFixed(3)}:end=${t1.toFixed(3)},asetpts=PTS-STARTPTS${masterSuffix}[aout]`);

  const quality = ['low', 'medium', 'high'].includes(opts.quality) ? opts.quality : 'high';
  const useNvenc = opts.encoder !== 'cpu' && caps.ffmpeg.preferredVideoEncoder === 'h264_nvenc' && width <= 4096 && height <= 4096;
  const videoArgs = useNvenc
    ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', { low: '29', medium: '24', high: '19' }[quality], '-b:v', '0']
    : ['-c:v', 'libx264', '-preset', quality === 'high' ? 'medium' : 'veryfast', '-crf', { low: '27', medium: '22', high: '18' }[quality]];

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
    '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${Math.max(1, timeline.duration + 1).toFixed(3)}`,
    ...audio.inputs,
    '-filter_complex', filterParts.join(';'),
    '-map', '0:v', '-map', '[aout]',
    ...videoArgs, '-pix_fmt', 'yuv420p', '-r', String(fps),
    '-c:a', 'aac', '-b:a', quality === 'low' ? '128k' : '192k', '-ar', '48000',
    '-movflags', '+faststart', '-t', total.toFixed(3), outPath
  ];
  opts.log?.(`Codificador: ${useNvenc ? 'h264_nvenc (GPU)' : 'libx264 (CPU)'} · ${width}x${height} @ ${fps}fps · ${totalFrames} quadros`);

  const encoder = spawn(caps.ffmpeg.path, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let encErr = '';
  encoder.stderr.on('data', d => { encErr = (encErr + d.toString('utf8')).slice(-4000); });
  let encoderClosed = false;
  const encoderDone = new Promise((resolve, reject) => {
    encoder.on('error', reject);
    encoder.on('close', code => { encoderClosed = true; code === 0 ? resolve() : reject(new Error(`FFmpeg finalizou com código ${code}: ${encErr.slice(-900)}`)); });
  });
  encoderDone.catch(() => {});
  encoder.stdin.on('error', () => {});

  const source = new FrameSource(projectId, timeline, { width, height, fps });
  const { createCanvas } = loadCanvas();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const env = makeEnv(source, width, height);
  const abort = () => { source.close(); killProcessTree(encoder); };
  if (signal) signal.addEventListener('abort', abort, { once: true });

  const started = Date.now();
  try {
    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) throw new Error('Exportação cancelada');
      if (encoderClosed) break;
      const t = t0 + i / fps;
      await source.prepare(compositor.collectLayers(timeline, t));
      compositor.renderFrame(ctx, timeline, t, env);
      const data = ctx.getImageData(0, 0, width, height).data;
      const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      if (!encoder.stdin.write(buf)) await Promise.race([new Promise(res => encoder.stdin.once('drain', res)), encoderDone.catch(() => {})]);
      if (i % 5 === 0 || i === totalFrames - 1) {
        const elapsed = (Date.now() - started) / 1000;
        opts.onProgress?.((i + 1) / totalFrames, elapsed > 0 ? (i + 1) / elapsed : 0);
      }
    }
    encoder.stdin.end();
    await encoderDone;
    if (signal?.aborted) throw new Error('Exportação cancelada');
    if (signal?.aborted) throw new Error('Exportação cancelada');
  } catch (err) {
    if (encoderClosed && !signal?.aborted) { try { await encoderDone; } catch (e) { err = e; } }
    abort();
    try { fs.rmSync(outPath, { force: true }); } catch {}
    throw err;
  } finally {
    source.close();
    if (signal) signal.removeEventListener('abort', abort);
  }
  return { outPath, width, height, fps, frames: totalFrames, duration: total, encoder: useNvenc ? 'h264_nvenc' : 'libx264', seconds: (Date.now() - started) / 1000 };
}

/** Renderiza um único quadro da timeline (PNG/JPEG) — útil para QA, capas e agentes MCP. */
async function renderStill(projectId, timeline, time, opts = {}) {
  const { createCanvas } = loadCanvas();
  const maxW = Math.max(160, Math.min(3840, Number(opts.width) || 960));
  const k = Math.min(1, maxW / timeline.settings.width);
  const width = even(timeline.settings.width * k);
  const height = even(timeline.settings.height * k);
  const source = new FrameSource(projectId, timeline, { width, height, fps: timeline.settings.fps || 30 });
  try {
    const t = Math.max(0, Math.min(Math.max(0, timeline.duration - 0.001), Number(time) || 0));
    await source.prepare(compositor.collectLayers(timeline, t));
    const canvas = createCanvas(width, height);
    compositor.renderFrame(canvas.getContext('2d'), timeline, t, makeEnv(source, width, height));
    const format = opts.format === 'png' ? 'image/png' : 'image/jpeg';
    const buffer = format === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg', 86);
    return { buffer, mime: format, width, height, time: t };
  } finally {
    source.close();
  }
}

module.exports = { exportTimelineToFile, renderStill, buildAudioGraph, FrameSource };
