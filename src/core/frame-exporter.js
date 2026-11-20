'use strict';
const timebase = require('./timebase');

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
const { lutService } = require('./lut-service');
const { mediaService } = require('./media-service');
const { getToolCapabilities, killProcessTree } = require('../integrations/tool-locator');

let canvasLib = null;
function loadCanvas() {
  if (canvasLib) return canvasLib;
  try {
    canvasLib = require('@napi-rs/canvas');
    require('./fonts').registerBundledFonts(canvasLib);
  } catch (err) {
    throw new Error('Dependência "@napi-rs/canvas" ausente. Execute "npm install" na pasta do Creative Studio.');
  }
  return canvasLib;
}

const IMAGE_RE = /\.(png|jpg|jpeg|webp|gif)$/i;
const even = n => Math.max(2, Math.round(n / 2) * 2);

// Quadros decodificados que cada processo FFmpeg pode adiantar antes da contrapressão.
const READ_AHEAD = Math.max(2, Math.min(16, Number(process.env.CREATIVE_STUDIO_EXPORT_READAHEAD) || 3));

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
    if (!ffmpeg) throw new Error('FFmpeg local não encontrado para decodificar o vídeo');
    this.proc = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-ss', this.startSource.toFixed(9),
      // FFmpeg's native VP9 decoder discards alpha. Browser and export must both
      // preserve the transparent frames produced by Open Creative Engine.
      ...(/^(creative|matte)_.*\.webm$/i.test(path.basename(file)) ? ['-c:v', 'libvpx-vp9'] : []),
      '-i', file, '-an', '-sn',
      '-vf', `fps=${fps},scale=${width}:${height}:flags=lanczos,setsar=1`, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.proc.stdout.on('data', chunk => {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      if (this.buffered > this.frameSize * READ_AHEAD) this.proc.stdout.pause();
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
    if (this.buffered < this.frameSize * (READ_AHEAD - 1) && this.proc.stdout.isPaused()) this.proc.stdout.resume();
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
  constructor(projectId, timeline, { width, height, fps, prefetch }) {
    this.projectId = projectId;
    this.timeline = timeline;
    this.out = { width, height, fps, prefetch };
    this.decoders = new Map();
    this.images = new Map();
    this.current = new Map();
    this.files = new Map();
    this.started = 0;
    this.prefetched = 0;
    this.upcoming = new Set();
    this.visualTracks = new Set((timeline.tracks || []).filter(tr => tr.type !== 'audio' && !tr.hidden).map(tr => tr.id));
  }

  /**
   * Abre antes o decodificador dos clipes que entram em breve. Sem isso, cada corte espera o FFmpeg
   * abrir o arquivo, buscar o ponto e decodificar o primeiro quadro (centenas de ms por corte),
   * enquanto o quadro anterior já estava pronto. O decodificador adiantado preenche só o buffer
   * limitado (3 quadros) e fica parado pela contrapressão até o clipe entrar.
   */
  prefetch(t, lookahead = 1.0) {
    for (const clip of this.timeline.clips || []) {
      const ahead = clip.start - t;
      if (ahead <= 0 || ahead > lookahead) continue;
      if (!clip.mediaName || clip.type === 'text' || clip.type === 'caption' || clip.type === 'audio' || clip.disabled) continue;
      if (!this.visualTracks.has(clip.trackId) || IMAGE_RE.test(clip.mediaName) || this.decoders.has(clip.id)) continue;
      const file = this.resolve(clip.mediaName);
      if (!file) continue;
      const st = compositor.sourceTime(clip, 0);
      this.decoders.set(clip.id, new RawVideoDecoder({ file, startSource: st, fps: this.out.fps, ...this.decodeSize(clip) }));
      this.upcoming.add(clip.id);
      this.started++;
      this.prefetched++;
    }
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
    maxScale *= Math.max(1, ...(clip.keyframes?.['camera.zoom'] || []).map(k => k.v));
    let k = Math.min(2.5, Math.max(1, maxScale));
    const contain = Math.min(this.out.width / sw, this.out.height / sh);
    const cover = Math.max(this.out.width / sw, this.out.height / sh);
    const base = clip.transform?.fit === 'cover' ? cover : contain;
    const f = Math.min(1, base * k);
    return { width: even(sw * f), height: even(sh * f) };
  }

  async prepare(layers, t = null) {
    this.current.clear();
    if (t !== null && this.out.prefetch !== false) this.prefetch(t);
    const needed = new Set();
    for (const layer of layers) {
      const clip = layer.clip;
      if (!clip.mediaName || clip.type === 'text' || clip.type === 'caption') continue;
      const file = this.resolve(clip.mediaName);
      if (!file) throw new Error(`Mídia não encontrada no clipe ${clip.id}: ${clip.mediaName}`);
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
        this.started++;
      }
      this.upcoming.delete(clip.id);
      if (await dec.seekTo(st)) {
        this.current.set(clip.id, { image: dec.canvas, width: dec.width, height: dec.height });
      }
      else if (clip.compositionId) throw new Error(`Não foi possível decodificar a composição no clipe ${clip.id}`);
    }
    for (const [id, dec] of this.decoders) {
      if (needed.has(id)) continue;
      // decodificador adiantado de um clipe que ainda não entrou: mantém (até o clipe começar)
      if (this.upcoming.has(id) && t !== null) {
        const c = (this.timeline.clips || []).find(x => x.id === id);
        if (c && c.start > t) continue;
      }
      dec.close(); this.decoders.delete(id); this.upcoming.delete(id);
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

function makeEnv(source, width, height, extra = {}) {
  const { createCanvas } = loadCanvas();
  const scratch = {};
  return {
    width,
    height,
    getFrame: clip => source.getFrame(clip),
    getLut: extra.getLut || null,
    getTrack: extra.getTrack || null,
    createCanvas: (w, h) => createCanvas(w, h),
    scratch: (name, w = width, h = height) => {
      const key = w === width && h === height ? name : `${name}:${w}x${h}`;
      return scratch[key] || (scratch[key] = createCanvas(w, h));
    },
    smoothing: 'high'
  };
}

/* ---------- Áudio ---------- */

function atempoChain(speed, preservePitch = true, sampleRate = 48000) {
  if (!preservePitch) return [`asetrate=${sampleRate * speed}`, `aresample=${sampleRate}`];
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

function buildAudioGraph(projectId, timeline, total, firstInputIndex, opts = {}) {
  const sampleRate = Number(opts.sampleRate) === 44100 ? 44100 : 48000;
  const inputs = [];
  const filters = [];
  const buses = { voice: [], music: [], other: [] };
  const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  let n = 0, inputCount = 0;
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

    const idx = firstInputIndex + inputCount++;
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
          ...atempoChain(avgSpeed, clip.audio?.preservePitch !== false, sampleRate),
          `apad=whole_dur=${dur.toFixed(4)}`,
          `atrim=0:${dur.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
        );
      } else {
        const safeDur = Math.max(0.05, dur);
        const K = Math.max(4, Math.min(512, Math.ceil(safeDur / 0.25)));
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
            ...atempoChain(segSpeed, clip.audio?.preservePitch !== false, sampleRate),
            `apad=whole_dur=${segDur.toFixed(9)}`, `atrim=duration=${segDur.toFixed(9)}`,
            `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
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
          `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
        );
      }
    } else {
      const speed = clamp(Number(clip.speed) || 1, 0.1, 16);
      let endSrc = inP + dur * speed;
      if (mediaDur > 0 && !clip.audio?.loop) endSrc = Math.min(mediaDur, endSrc);
      if (endSrc <= inP + 0.005) continue;
      inputs.push('-i', file);
      preLabel = `[${idx}:a:0]`;
      chain.push(
        `aresample=${sampleRate}`,
        ...(clip.audio?.loop && mediaDur > inP ? [`atrim=start=${inP.toFixed(9)}:end=${mediaDur.toFixed(9)}`, 'asetpts=PTS-STARTPTS', `aloop=loop=-1:size=${Math.round((mediaDur - inP) * sampleRate)}`, `atrim=duration=${(dur * speed).toFixed(9)}`] : [`atrim=start=${inP.toFixed(9)}:end=${endSrc.toFixed(9)}`]),
        'asetpts=PTS-STARTPTS',
        ...atempoChain(speed, clip.audio?.preservePitch !== false, sampleRate),
        ...(clip.freeze ? [`apad=whole_dur=${dur.toFixed(4)}`, `atrim=0:${dur.toFixed(4)}`, 'asetpts=PTS-STARTPTS'] : []),
        `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
      );
    }

    n++;
    // tratamento de voz (clip.audio.voice): antes do ganho do clipe, para o limiar do compressor seguir a origem medida
    if (clip.audio?.voice?.enabled) chain.push(...require('./voice-processing').filters(clip.audio.voice));
    if (kf?.length) chain.push(`volume='${volumeExpr(kf, trackVol)}':eval=frame`);
    else chain.push(`volume=${(baseVol * trackVol).toFixed(4)}`);
    const fi = Math.min(dur, Number(clip.audio?.fadeIn) || 0);
    const fo = Math.min(dur, Number(clip.audio?.fadeOut) || 0);
    if (fi > 0.005) chain.push(`afade=t=in:st=0:d=${fi.toFixed(3)}`);
    if (fo > 0.005) chain.push(`afade=t=out:st=${Math.max(0, dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
    const pan = Math.max(-1, Math.min(1, Number(clip.audio?.pan) || 0));
    if (Math.abs(pan) > 0.01) chain.push(`pan=stereo|c0=${(pan > 0 ? 1 - pan : 1).toFixed(3)}*c0|c1=${(pan < 0 ? 1 + pan : 1).toFixed(3)}*c1`);
    const delay = Math.round(start * sampleRate);
    if (delay > 0) chain.push(`adelay=${delay}S:all=1`);
    const label = `[au${clipNum}]`;
    filters.push(`${preLabel}${chain.join(',')}${label}`);
    const bus = compositor.audioBus(track, timeline.settings.audioDucking);
    buses[bus].push(label);
  }

  const mix = (labels, out) => {
    if (labels.length === 1) filters.push(`${labels[0]}apad=whole_dur=${total},atrim=duration=${total}${out}`);
    else filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${total},atrim=duration=${total}${out}`);
  };
  const finals = [];
  const duck = timeline.settings.audioDucking;
  if (duck?.enabled && buses.voice.length && buses.music.length) {
    const spec = compositor.duckingSpec ? compositor.duckingSpec(duck) : { mode: 'broadband' };
    mix(buses.voice, '[voicebus]');
    mix(buses.music, '[musicbus]');
    const appendCarveFilters = (musicIn, scIn, musicOut) => {
      const threshold = Math.pow(10, spec.thresholdDb / 20).toFixed(4);
      const carveRatio = (spec.carveRatio || 20).toFixed(1);
      const w = (1 - spec.carveFloor).toFixed(6);
      filters.push(`[${scIn}]asplit=2[${scIn}_1][${scIn}_2]`);
      filters.push(`[${musicIn}]asplit=2[mdry][mbp_src]`);
      filters.push(`[mbp_src]bandpass=f=${spec.carveFreqHz}:t=q:w=${spec.carveQ}:csg=0,asplit=2[mbp_dry][mbp_wet]`);
      filters.push('[mbp_dry]volume=-1[mbp_neg]');
      filters.push(`[mbp_wet][${scIn}_1]sidechaincompress=threshold=${threshold}:ratio=${carveRatio}:attack=${spec.attackMs}:release=${spec.releaseMs}:knee=1:detection=rms[mbp_sc1]`);
      filters.push(`[mbp_sc1][${scIn}_2]sidechaincompress=threshold=${threshold}:ratio=${carveRatio}:attack=${spec.attackMs}:release=${spec.releaseMs}:knee=1:detection=rms[mbp_duck]`);
      filters.push(`[mdry][mbp_neg][mbp_duck]amix=inputs=3:weights='1 ${w} ${w}':normalize=0:duration=longest[${musicOut}]`);
      return threshold;
    };
    if (spec.mode === 'dynamic-eq') {
      filters.push('[voicebus]asplit=2[voiceout][voicesc]');
      appendCarveFilters('musicbus', 'voicesc', 'musicduck');
      finals.push('[voiceout]', '[musicduck]', ...buses.other);
    } else if (spec.mode === 'hybrid') {
      filters.push('[voicebus]asplit=3[voiceout][voicesc_eq][voicesc_bb]');
      const threshold = appendCarveFilters('musicbus', 'voicesc_eq', 'musiccarved');
      const bbRatio = spec.broadbandRatio.toFixed(1);
      const bbFloor = spec.broadbandFloor;
      filters.push('[musiccarved]asplit=2[musicdry][musicwet]');
      filters.push(`[musicwet][voicesc_bb]sidechaincompress=threshold=${threshold}:ratio=${bbRatio}:attack=${spec.attackMs}:release=${spec.releaseMs}:knee=1:detection=rms[compressed]`);
      filters.push(`[musicdry][compressed]amix=inputs=2:weights='${bbFloor} ${1 - bbFloor}':normalize=0:duration=longest[musicduck]`);
      finals.push('[voiceout]', '[musicduck]', ...buses.other);
    } else {
      filters.push('[voicebus]asplit=2[voiceout][voicesc]');
      const threshold = Math.pow(10, (Number(duck.thresholdDb) || -24) / 20).toFixed(4);
      const ratio = Math.max(2, Math.min(20, Math.abs(Number(duck.reductionDb) || 15) / 1.5)).toFixed(1);
      const floor = Math.pow(10, Number(duck.minGainDb ?? duck.reductionDb ?? -15) / 20);
      filters.push('[musicbus]asplit=2[musicdry][musicwet]');
      filters.push(`[musicwet][voicesc]sidechaincompress=threshold=${threshold}:ratio=${ratio}:attack=${Number(duck.attackMs) || 80}:release=${Number(duck.releaseMs) || 350}:knee=1:detection=rms[compressed]`);
      filters.push(`[musicdry][compressed]amix=inputs=2:weights='${floor} ${1-floor}':normalize=0:duration=longest[musicduck]`);
      finals.push('[voiceout]', '[musicduck]', ...buses.other);
    }
  } else {
    finals.push(...buses.voice, ...buses.music, ...buses.other);
  }
  return { inputs, filters, finals };
}

function normalizeQuality(raw) {
  const q = String(raw || '').toLowerCase();
  if (q === 'low' || q === 'draft') return 'draft';
  if (q === 'medium' || q === 'standard') return 'standard';
  if (q === 'max') return 'max';
  return 'high';
}

function parseVideoBitrate(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const kbps = Math.max(200, Math.min(200000, Math.round(raw > 500 ? raw : raw * 1000)));
    return { value: `${kbps}k`, maxrate: `${Math.round(kbps * 1.5)}k`, bufsize: `${Math.round(kbps * 2)}k` };
  }
  const s = String(raw).trim();
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || '').toUpperCase();
  const rawKbps = unit === 'M' ? n * 1000 : unit === 'K' ? n : (n <= 500 ? n * 1000 : n);
  const kbps = Math.max(200, Math.min(200000, Math.round(rawKbps)));
  return { value: `${kbps}k`, maxrate: `${Math.round(kbps * 1.5)}k`, bufsize: `${Math.round(kbps * 2)}k` };
}

function resolveVideoEncoder(requestedEncoder, caps, width, height) {
  const req = String(requestedEncoder || 'auto').toLowerCase();
  const nvencReady = Boolean(caps.ffmpeg?.encoders?.h264_nvenc_functional);
  const fitsNvenc = width <= 4096 && height <= 4096;

  if (req === 'h264_nvenc' || req === 'nvenc' || req === 'gpu') {
    if (!nvencReady) {
      const detail = caps.ffmpeg?.encoders?.nvencError ? ` (${caps.ffmpeg.encoders.nvencError})` : '';
      throw Object.assign(
        new Error(`Encoder GPU (h264_nvenc) selecionado não está disponível nesta máquina${detail}. Selecione "Automático" ou "CPU (libx264)".`),
        { statusCode: 400, code: 'ENCODER_UNAVAILABLE' }
      );
    }
    if (!fitsNvenc) {
      throw Object.assign(
        new Error('O encoder GPU (h264_nvenc) suporta resoluções até 4096×4096. Selecione "CPU (libx264)" ou reduza a resolução.'),
        { statusCode: 400, code: 'ENCODER_UNSUPPORTED_RESOLUTION' }
      );
    }
    return 'h264_nvenc';
  }

  if (req === 'libx264' || req === 'cpu') {
    return 'libx264';
  }

  return caps.ffmpeg?.preferredVideoEncoder === 'h264_nvenc' && nvencReady && fitsNvenc
    ? 'h264_nvenc'
    : 'libx264';
}

function removeFileWithRetries(filePath) {
  if (!filePath) return;
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
      return;
    } catch {}
  }
}

/**
 * Renderiza [range.start, range.end] da timeline em outPath (MP4 H.264 + AAC).
 * opts: { width, height, fps, quality, videoBitrate, encoder, includeAudio, audioNormalize, clippingProtection, audioBitrate, audioSampleRate, range, signal, onStart, onProgress(fraction, fpsSpeed, telemetry), log }
 */
async function exportTimelineToFile(projectId, timeline, outPath, opts = {}) {
  if (opts.signal?.aborted) throw new Error('Exportação cancelada');
  loadCanvas();
  const caps = getToolCapabilities();
  if (!caps.ffmpeg.available) throw new Error('FFmpeg não encontrado no sistema local');
  const width = even(opts.width);
  const height = even(opts.height);
  const fpsRate = timebase.rate(opts.fpsRate ?? opts.fps ?? timeline.settings.fpsRate ?? timeline.settings.fps ?? 30);
  const fps = timebase.value(fpsRate);
  const fpsArg = timebase.ffmpeg(fpsRate);
  const t0 = Math.max(0, Number(opts.range?.start) || 0);
  const t1 = Math.min(timeline.duration, Number(opts.range?.end) > t0 ? Number(opts.range.end) : timeline.duration);
  const total = Math.max(1 / fps, t1 - t0);
  const totalFrames = Math.max(1, Math.ceil(total * fps - 1e-7));
  const signal = opts.signal;

  const quality = normalizeQuality(opts.quality);
  const vBitrate = parseVideoBitrate(opts.videoBitrate);
  const resolvedEncoder = resolveVideoEncoder(opts.encoder, caps, width, height);
  const useNvenc = resolvedEncoder === 'h264_nvenc';

  let videoArgs;
  if (useNvenc) {
    const nvPreset = { draft: 'p4', standard: 'p5', high: 'p5', max: 'p6' }[quality];
    if (vBitrate) {
      videoArgs = ['-c:v', 'h264_nvenc', '-preset', nvPreset, '-rc', 'vbr', '-b:v', vBitrate.value, '-maxrate', vBitrate.maxrate, '-bufsize', vBitrate.bufsize];
    } else {
      const cq = { draft: '29', standard: '24', high: '19', max: '15' }[quality];
      videoArgs = ['-c:v', 'h264_nvenc', '-preset', nvPreset, '-rc', 'vbr', '-cq', cq, '-b:v', '0'];
    }
  } else {
    const x264Preset = { draft: 'veryfast', standard: 'veryfast', high: 'medium', max: 'slow' }[quality];
    if (vBitrate) {
      videoArgs = ['-c:v', 'libx264', '-preset', x264Preset, '-b:v', vBitrate.value, '-maxrate', vBitrate.maxrate, '-bufsize', vBitrate.bufsize];
    } else {
      const crf = { draft: '27', standard: '22', high: '18', max: '15' }[quality];
      videoArgs = ['-c:v', 'libx264', '-preset', x264Preset, '-crf', crf];
    }
  }

  const includeAudio = opts.includeAudio !== false;
  const audioSampleRate = Number(opts.audioSampleRate) === 44100 ? 44100 : 48000;
  const audioBitrate = /^(96|128|160|192|256|320)k$/i.test(String(opts.audioBitrate || ''))
    ? String(opts.audioBitrate).toLowerCase()
    : (String(opts.quality || '').toLowerCase() === 'low' ? '128k' : '192k');
  const audioNormalize = opts.audioNormalize !== undefined ? Boolean(opts.audioNormalize) : Boolean(timeline.settings?.audioNormalize);
  const clippingProtection = opts.clippingProtection !== undefined ? Boolean(opts.clippingProtection) : (timeline.settings?.clippingProtection !== false);

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', fpsArg, '-i', 'pipe:0'
  ];

  const bt709VideoArgs = [
    '-vf', 'scale=in_range=full:out_color_matrix=bt709:out_range=tv,format=yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'
  ];

  if (includeAudio) {
    const audio = buildAudioGraph(projectId, timeline, timeline.duration, 2, { sampleRate: audioSampleRate });
    const filterParts = [...audio.filters];
    const all = ['[1:a]', ...audio.finals];
    let masterSuffix = '';
    if (audioNormalize) {
      const lt = Number.isFinite(Number(timeline.settings?.loudnessTarget)) ? Number(timeline.settings.loudnessTarget) : require('./audio-levels').DEFAULT_MASTER_LUFS;
      const tp = Number.isFinite(Number(timeline.settings?.truePeakMax)) ? Number(timeline.settings.truePeakMax) : -1.5;
      masterSuffix = `,loudnorm=I=${lt}:TP=${tp}:LRA=11`;
    }
    // limitador no teto do perfil (0,3 dB de folga para o AAC); mesma especificação que o monitor do preview usa
    const lim = clippingProtection ? compositor.masterLimiter({ ...timeline.settings, audioNormalize, clippingProtection }) : null;
    if (lim) masterSuffix += `,alimiter=limit=${audioNormalize ? lim.ceiling.toFixed(3) : String(lim.ceiling)}:attack=${lim.attackMs}:release=${lim.releaseMs}:level=disabled`;
    filterParts.push(`${all.join('')}amix=inputs=${all.length}:duration=first:dropout_transition=0:normalize=0,atrim=start=${t0.toFixed(3)}:end=${t1.toFixed(3)},asetpts=PTS-STARTPTS${masterSuffix}[aout]`);
    args.push(
      '-f', 'lavfi', '-i', `anullsrc=r=${audioSampleRate}:cl=stereo:d=${Math.max(1, timeline.duration + 1).toFixed(3)}`,
      ...audio.inputs,
      '-filter_complex', filterParts.join(';'),
      '-map', '0:v', '-map', '[aout]',
      ...bt709VideoArgs,
      ...videoArgs, '-r', fpsArg,
      '-c:a', 'aac', '-b:a', audioBitrate, '-ar', String(audioSampleRate),
      '-movflags', '+faststart', '-t', total.toFixed(3), '-f', 'mp4', outPath
    );
  } else {
    args.push(
      '-map', '0:v', '-an',
      ...bt709VideoArgs,
      ...videoArgs, '-r', fpsArg,
      '-movflags', '+faststart', '-t', total.toFixed(3), '-f', 'mp4', outPath
    );
  }

  opts.log?.(`Codificador: ${useNvenc ? 'h264_nvenc (GPU)' : 'libx264 (CPU)'} · ${width}x${height} @ ${fps}fps · ${totalFrames} quadros · áudio=${includeAudio ? `${audioBitrate}/${audioSampleRate}Hz` : 'desativado'}`);
  opts.onStart?.({ totalFrames, encoder: resolvedEncoder, width, height, fps, duration: total });

  if (signal?.aborted) throw new Error('Exportação cancelada');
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

  const source = new FrameSource(projectId, timeline, { width, height, fps, prefetch: opts.prefetch });
  const getLut = lutService.preloadForTimeline(projectId, timeline);
  const { createCanvas } = loadCanvas();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const env = makeEnv(source, width, height, { getLut });
  const abort = () => { source.close(); killProcessTree(encoder); };
  if (signal) signal.addEventListener('abort', abort, { once: true });

  const started = Date.now();
  // tempo por etapa (ms): espera de quadros de origem, composição, leitura de pixels e espera do codificador
  const phases = { decode: 0, compose: 0, readback: 0, encodeWait: 0 };
  let mark = performance.now();
  const lap = key => { const now = performance.now(); phases[key] += now - mark; mark = now; };
  try {
    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) throw new Error('Exportação cancelada');
      if (encoderClosed) break;
      const t = t0 + i / fps;
      mark = performance.now();
      await source.prepare(compositor.collectDecodeLayers(timeline, t), t);
      lap('decode');
      if (signal?.aborted) throw new Error('Exportação cancelada');
      compositor.renderFrame(ctx, timeline, t, env);
      lap('compose');
      const data = ctx.getImageData(0, 0, width, height).data;
      const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      lap('readback');
      if (!encoder.stdin.write(buf)) await Promise.race([new Promise(res => encoder.stdin.once('drain', res)), encoderDone.catch(() => {})]);
      lap('encodeWait');
      const rendered = i + 1;
      if (i === 0 || i % 3 === 0 || rendered === totalFrames) {
        const elapsedSeconds = Math.max(0.01, (Date.now() - started) / 1000);
        const renderFps = rendered / elapsedSeconds;
        const remainingFrames = Math.max(0, totalFrames - rendered);
        const etaSeconds = renderFps > 0.05 ? Math.round((remainingFrames / renderFps) * 10) / 10 : null;
        const fraction = rendered / totalFrames;
        opts.onProgress?.(fraction, renderFps, {
          renderedFrames: rendered,
          totalFrames,
          fraction,
          renderFps: Math.round(renderFps * 10) / 10,
          elapsedSeconds: Math.round(elapsedSeconds * 10) / 10,
          etaSeconds,
          encoder: resolvedEncoder
        });
      }
    }
    if (signal?.aborted) throw new Error('Exportação cancelada');
    encoder.stdin.end();
    await encoderDone;
    if (signal?.aborted) throw new Error('Exportação cancelada');
  } catch (err) {
    if (encoderClosed && !signal?.aborted) { try { await encoderDone; } catch (e) { err = e; } }
    abort();
    await Promise.race([encoderDone.catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
    removeFileWithRetries(outPath);
    throw err;
  } finally {
    source.close();
    if (signal) signal.removeEventListener('abort', abort);
  }
  const phaseMs = Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v)]));
  return { outPath, width, height, fps, frames: totalFrames, duration: total, encoder: resolvedEncoder, seconds: (Date.now() - started) / 1000, phaseMs, decoders: { started: source.started, prefetched: source.prefetched } };
}

/** Renderiza um único quadro da timeline (PNG/JPEG) — útil para QA, capas e agentes MCP. */
async function renderStill(projectId, timeline, time, opts = {}) {
  const { createCanvas } = loadCanvas();
  const maxW = Math.max(160, Math.min(3840, Number(opts.width) || 960));
  const k = Math.min(1, maxW / timeline.settings.width);
  const width = even(timeline.settings.width * k);
  const height = even(timeline.settings.height * k);
  const source = new FrameSource(projectId, timeline, { width, height, fps: timeline.settings.fps || 30 });
  const getLut = lutService.preloadForTimeline(projectId, timeline);
  try {
    const t = Math.max(0, Math.min(Math.max(0, timeline.duration - 0.001), Number(time) || 0));
    const layers = compositor.collectDecodeLayers(timeline, t);
    await source.prepare(layers);
    const canvas = createCanvas(width, height);
    const env = makeEnv(source, width, height, { getLut });
    if (opts.bypassAllVisual) env.bypassAllVisual = true;
    compositor.renderFrame(canvas.getContext('2d'), timeline, t, env);
    const format = opts.format === 'png' ? 'image/png' : 'image/jpeg';
    const buffer = format === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg', 86);
    return { buffer, mime: format, width, height, time: t, canvas };
  } finally {
    source.close();
  }
}

module.exports = { exportTimelineToFile, renderStill, buildAudioGraph, FrameSource };
