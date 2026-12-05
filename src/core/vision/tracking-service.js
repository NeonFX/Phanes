'use strict';

/**
 * Motion tracking (P2): acompanha uma região de um clipe de vídeo por casamento de
 * padrão (template matching em tons de cinza) e converte a trajetória em keyframes de
 * posição (x/y) para um texto ou overlay. Roda 100% local, sem modelos de IA.
 */
const { spawn } = require('node:child_process');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const compositor = require('../../engine/compositor');
const { getToolCapabilities } = require('../../integrations/tool-locator');

const TRACK_FPS = 15;
const ANALYSIS_WIDTH = 320;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function decodeGray(file, start, duration, fps, width, height) {
  return new Promise((resolve, reject) => {
    const ffmpeg = getToolCapabilities().ffmpeg.path;
    if (!ffmpeg) return reject(new Error('FFmpeg não encontrado'));
    const proc = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-ss', start.toFixed(3), '-i', file, '-t', duration.toFixed(3), '-an',
      '-vf', `fps=${fps.toFixed(4)},scale=${width}:${height}:flags=bilinear,format=gray`, '-f', 'rawvideo', 'pipe:1'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    proc.stdout.on('data', c => chunks.push(c));
    proc.stderr.on('data', c => { err += c.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0 && !chunks.length) return reject(new Error(`Falha ao decodificar vídeo para tracking: ${err.slice(-300)}`));
      resolve(Buffer.concat(chunks));
    });
  });
}

class TrackingService {
  /**
   * Rastreia `region` (x,y,w,h normalizados 0..1 no quadro da mídia) a partir do instante
   * `at` da timeline até o fim do clipe (ou `until`).
   * Retorna pontos { time (timeline), nx, ny (centro normalizado), score }.
   */
  async trackRegion(projectId, { clipId, region, at, until } = {}) {
    const timeline = timelineEngine.getTimeline(projectId);
    const clip = timeline.clips.find(c => c.id === clipId);
    if (!clip) throw new Error(`Clipe de origem não encontrado: ${clipId}`);
    if (!clip.mediaName || clip.mediaKind === 'image' || clip.type === 'audio') throw new Error('O tracking exige um clipe de vídeo');
    if (clip.speedRamp || clip.freeze) throw new Error('Tracking não suporta clipes com rampa de velocidade ou congelados');
    const info = mediaService.lookupMediaSync(projectId, clip.mediaName);
    if (!info?.width || !info?.height) throw new Error('Dimensões da mídia desconhecidas');
    const file = mediaService.resolveMediaFile(projectId, clip.mediaName);

    const r = {
      x: clamp(Number(region?.x) || 0, 0, 0.98), y: clamp(Number(region?.y) || 0, 0, 0.98),
      w: clamp(Number(region?.w) || 0.15, 0.02, 1), h: clamp(Number(region?.h) || 0.15, 0.02, 1)
    };
    const startT = clamp(Number(at ?? clip.start), clip.start, clip.start + clip.duration - 0.1);
    const endT = clamp(Number(until) > startT ? Number(until) : clip.start + clip.duration, startT + 0.1, clip.start + clip.duration);
    const span = Math.min(120, endT - startT);
    const speed = Number(clip.speed) || 1;

    const W = ANALYSIS_WIDTH;
    const H = Math.max(16, Math.round((W * info.height) / info.width / 2) * 2);
    const frameSize = W * H;
    const srcStart = compositor.sourceTime(clip, startT - clip.start);
    const raw = await decodeGray(file, srcStart, span * speed, TRACK_FPS / speed, W, H);
    const frames = Math.floor(raw.length / frameSize);
    if (frames < 2) throw new Error('Trecho curto demais para rastrear');

    const tw = clamp(Math.round(r.w * W), 6, W);
    const th = clamp(Math.round(r.h * H), 6, H);
    let px = clamp(Math.round(r.x * W), 0, W - tw);
    let py = clamp(Math.round(r.y * H), 0, H - th);
    const template = new Float32Array(tw * th);
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) template[y * tw + x] = raw[(py + y) * W + px + x];

    const step = tw * th > 2400 ? 2 : 1; // subamostragem para regiões grandes
    const search = Math.max(8, Math.round(Math.max(tw, th) * 0.6));
    const points = [{ time: startT, nx: (px + tw / 2) / W, ny: (py + th / 2) / H, score: 1 }];

    for (let f = 1; f < frames; f++) {
      const base = f * frameSize;
      let best = Infinity;
      let bx = px;
      let by = py;
      const x0 = Math.max(0, px - search), x1 = Math.min(W - tw, px + search);
      const y0 = Math.max(0, py - search), y1 = Math.min(H - th, py + search);
      for (let sy = y0; sy <= y1; sy++) {
        for (let sx = x0; sx <= x1; sx++) {
          let sad = 0;
          for (let y = 0; y < th && sad < best; y += step) {
            const row = base + (sy + y) * W + sx;
            const trow = y * tw;
            for (let x = 0; x < tw; x += step) sad += Math.abs(raw[row + x] - template[trow + x]);
          }
          // leve preferência por pequenos deslocamentos reduz saltos em regiões uniformes
          sad += (Math.abs(sx - px) + Math.abs(sy - py)) * 0.6;
          if (sad < best) { best = sad; bx = sx; by = sy; }
        }
      }
      px = bx;
      py = by;
      const samples = Math.ceil(tw / step) * Math.ceil(th / step);
      const score = clamp(1 - best / (samples * 96), 0, 1);
      // adapta o padrão lentamente para tolerar mudanças de iluminação/escala
      if (score > 0.55) {
        for (let y = 0; y < th; y++) {
          const row = base + (py + y) * W + px;
          for (let x = 0; x < tw; x++) template[y * tw + x] = template[y * tw + x] * 0.9 + raw[row + x] * 0.1;
        }
      }
      points.push({ time: Math.round((startT + f / TRACK_FPS) * 1000) / 1000, nx: (px + tw / 2) / W, ny: (py + th / 2) / H, score: Math.round(score * 100) / 100 });
    }
    return { projectId, clipId, mediaName: clip.mediaName, region: r, fps: TRACK_FPS, points, averageScore: Math.round((points.reduce((a, p) => a + p.score, 0) / points.length) * 100) / 100 };
  }

  /** Converte um ponto normalizado do quadro da mídia em coordenadas do projeto (offset a partir do centro). */
  toProjectOffset(timeline, clip, info, nx, ny, localT) {
    const W = timeline.settings.width;
    const H = timeline.settings.height;
    const fit = clip.transform?.fit || 'contain';
    const k = fit === 'cover' ? Math.max(W / info.width, H / info.height) : Math.min(W / info.width, H / info.height);
    const bw = fit === 'fill' ? W : info.width * k;
    const bh = fit === 'fill' ? H : info.height * k;
    const scale = compositor.prop(clip, 'scale', localT);
    const rot = (compositor.prop(clip, 'rotation', localT) * Math.PI) / 180;
    const lx = (nx - 0.5) * bw * scale;
    const ly = (ny - 0.5) * bh * scale;
    return {
      x: compositor.prop(clip, 'x', localT) + lx * Math.cos(rot) - ly * Math.sin(rot),
      y: compositor.prop(clip, 'y', localT) + lx * Math.sin(rot) + ly * Math.cos(rot)
    };
  }

  /** Rastreia e vincula um texto/overlay à trajetória, gravando keyframes x/y no clipe alvo. */
  async trackAndAttach(projectId, params = {}) {
    const track = await this.trackRegion(projectId, params);
    if (!params.targetClipId) return { ok: true, ...track };
    const timeline = timelineEngine.getTimeline(projectId);
    const source = timeline.clips.find(c => c.id === params.clipId);
    const target = timeline.clips.find(c => c.id === params.targetClipId);
    if (!target) throw new Error(`Clipe alvo não encontrado: ${params.targetClipId}`);
    const info = mediaService.lookupMediaSync(projectId, source.mediaName);
    const offX = Number(params.offsetX) || 0;
    const offY = Number(params.offsetY) || 0;

    const inRange = track.points.filter(p => p.time >= target.start - 0.001 && p.time <= target.start + target.duration + 0.001);
    if (inRange.length < 2) throw new Error('O clipe alvo não se sobrepõe ao trecho rastreado; posicione-o sobre o vídeo e tente novamente');
    const stride = Math.max(1, Math.ceil(inRange.length / 180));
    const xs = [];
    const ys = [];
    inRange.forEach((p, i) => {
      if (i % stride !== 0 && i !== inRange.length - 1) return;
      const pos = this.toProjectOffset(timeline, source, info, p.nx, p.ny, p.time - source.start);
      const t = Math.max(0, Math.round((p.time - target.start) * 1000) / 1000);
      xs.push({ t, v: Math.round(pos.x + offX), e: 'linear' });
      ys.push({ t, v: Math.round(pos.y + offY), e: 'linear' });
    });
    const result = timelineEngine.applyOperations(
      projectId,
      [{ type: 'applyKeyframes', clipId: target.id, keyframes: { x: xs, y: ys } }],
      { client: params.client || 'web-ui', transport: params.transport, tool: 'tracking_attach', summary: `Tracking aplicado em "${target.label}" (${xs.length} keyframes, confiança ${track.averageScore})` }
    );
    return { ok: true, keyframes: xs.length, averageScore: track.averageScore, pointCount: track.points.length, revision: result.revision, timeline: result.timeline };
  }
}

const trackingService = new TrackingService();
module.exports = { trackingService, TrackingService };
