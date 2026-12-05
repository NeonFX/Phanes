'use strict';

/**
 * Presenter Depth: infraestrutura ÚNICA de segmentação, tracking corporal e recorte do
 * apresentador, compartilhada por todos os efeitos de profundidade (texto atrás, órbita,
 * carrossel, fotos, freeze recortado, tela interativa, troca de fundo).
 *
 * Princípios
 *  - Barato primeiro: detectar apresentador usa 1 amostra a cada ~2 s com um detector de rosto
 *    leve. Segmentação pesada roda SÓ nos trechos que um efeito pede (com pequena margem).
 *  - Cache por segmento + hash: (mídia, impressão do arquivo, intervalo de origem alinhado ao
 *    quadro, fps do projeto, qualidade, versão do refino). Um pedido coberto por um segmento já
 *    pronto não recalcula nada; trocar a mídia invalida só os segmentos dela.
 *  - O resultado é uma mídia comum do projeto (matte_<hash>.webm, VP9 com alpha) + track.json.
 *    O compositor usa o quadro do clipe-base e aplica o matte: preview e export usam o mesmo
 *    caminho e os pixels do apresentador coincidem com o vídeo original por construção.
 *  - Sem runtime/modelo/navegador: erro claro (DEPTH_UNAVAILABLE) e o editor segue funcionando.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { storage, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const compositor = require('../../engine/compositor');
const timebase = require('../../engine/timebase');
const vision = require('./vision-models');
const { getToolCapabilities, killProcessTree } = require('../../integrations/tool-locator');

const VERSION = 'depth-refine/1';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = v => Math.round(v * 1000) / 1000;
const QUALITY = {
  draft: { model: 'person-fast', analysisSide: 384, matteMaxSide: 960, temporalRadius: 1 },
  final: { model: 'person-multiclass', analysisSide: 512, matteMaxSide: 1280, temporalRadius: 2 },
  max: { model: 'person-multiclass', analysisSide: 512, matteMaxSide: 1920, temporalRadius: 2 }
};
const fail = (code, message, extra = {}) => { throw Object.assign(new Error(message), { code, ...extra }); };

function browserPath() {
  return [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [path.join(p, 'Microsoft/Edge/Application/msedge.exe'), path.join(p, 'Google/Chrome/Application/chrome.exe')])].filter(Boolean).find(p => fs.existsSync(p)) || null;
}

function fpsOf(timeline) {
  const r = timeline.settings.fpsRate || timebase.rate(timeline.settings.fps || 30);
  return { num: r.num, den: r.den, value: r.num / r.den, arg: r.den === 1 ? String(r.num) : `${r.num}/${r.den}` };
}

function fingerprint(file) {
  const st = fs.statSync(file);
  return `${st.size}-${Math.round(st.mtimeMs)}`;
}

/** One Euro filter (Casiez et al.) para suavizar trajetórias com pouco atraso. */
function oneEuro(freq, minCutoff = 1.2, beta = 0.6, dCutoff = 1) {
  let x = null, dx = 0;
  const alpha = c => { const tau = 1 / (2 * Math.PI * c); const te = 1 / freq; return 1 / (1 + tau / te); };
  return v => {
    if (x === null) { x = v; return v; }
    const d = (v - x) * freq;
    dx += alpha(dCutoff) * (d - dx);
    const c = minCutoff + beta * Math.abs(dx);
    x += alpha(c) * (v - x);
    return x;
  };
}

class PresenterDepthService {
  constructor() { this.queue = Promise.resolve(); this.active = null; }

  dir(pid) { const d = path.join(storage.projectPaths(pid).analysis, 'depth'); fs.mkdirSync(d, { recursive: true }); return d; }
  indexFile(pid) { return path.join(this.dir(pid), 'segments.json'); }
  listSegments(pid) { try { return JSON.parse(fs.readFileSync(this.indexFile(pid), 'utf8')); } catch { return []; } }
  saveIndex(pid, list) { atomicWriteJsonSync(this.indexFile(pid), list); }
  loadSegment(pid, segId) {
    const seg = this.listSegments(pid).find(s => s.id === segId);
    if (!seg) return null;
    if (!seg._track) { try { seg._track = JSON.parse(fs.readFileSync(path.join(this.dir(pid), `${segId}.json`), 'utf8')); } catch { seg._track = null; } }
    return seg;
  }

  availability() {
    const st = vision.visionStatus();
    const browser = browserPath();
    const ffmpeg = getToolCapabilities().ffmpeg?.path || null;
    return { ...st, browser: Boolean(browser), ffmpeg: Boolean(ffmpeg), ready: Boolean(st.ready && browser && ffmpeg) };
  }

  /** Estado compacto: modelos, segmentos prontos, custo acumulado. */
  status(pid) {
    const av = this.availability();
    const segs = pid ? this.listSegments(pid) : [];
    const totals = segs.reduce((a, s) => ({ frames: a.frames + (s.frames || 0), seconds: a.seconds + (s.timings?.totalSeconds || 0) }), { frames: 0, seconds: 0 });
    return {
      ready: av.ready, segmentation: av.segmentation, hands: av.hands, face: av.face, browser: av.browser, runtime: av.runtime, models: av.models, note: av.note,
      active: this.active ? { ...this.active, elapsedSeconds: r3((Date.now() - this.active.startedAt) / 1000) } : null,
      segments: segs.map(s => ({ id: s.id, mediaName: s.mediaName, matte: s.matteMediaName, src: [s.srcStart, s.srcEnd], frames: s.frames, quality: s.quality, hands: s.hands, stale: this.isStale(pid, s), stability: s.stability, dropouts: s.dropouts, seconds: s.timings?.totalSeconds })),
      cost: { frames: totals.frames, seconds: r3(totals.seconds), secondsPerFrame: totals.frames ? r3(totals.seconds / totals.frames) : null }
    };
  }

  isStale(pid, seg) {
    try { return fingerprint(mediaService.resolveMediaFile(pid, seg.mediaName)) !== seg.fingerprint; } catch { return true; }
  }

  runWorker(req, label) {
    const job = async () => {
      const release = req.delegate === 'GPU' ? require('../gpu-lease').acquire('vision') : null;
      try {
        const dir = path.join(storage.projectPaths(req.projectId).temp, `vision-${crypto.randomBytes(5).toString('hex')}`);
        fs.mkdirSync(dir, { recursive: true });
        const reqFile = path.join(dir, 'request.json');
        req.resultFile = path.join(dir, 'result.json');
        req.outDir = req.outDir || dir;
        fs.writeFileSync(reqFile, JSON.stringify(req));
        this.active = { label, startedAt: Date.now(), task: req.task };
        await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [path.join(__dirname, 'vision-worker.js'), reqFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
          let err = ''; child.stderr.on('data', d => { err = (err + d).slice(-1500); });
          let expired = false;
          const timer = setTimeout(() => { expired = true; killProcessTree(child); }, (req.timeoutSeconds || 900) * 1000 + 30000);
          child.on('error', e => { clearTimeout(timer); reject(e); });
          child.on('close', () => {
            clearTimeout(timer);
            if (expired) reject(new Error('Análise de visão excedeu o tempo limite'));
            else if (fs.existsSync(req.resultFile)) resolve();
            else reject(new Error(`Worker de visão terminou sem resultado ${err.slice(-400)}`));
          });
        });
        const out = JSON.parse(fs.readFileSync(req.resultFile, 'utf8'));
        if (!out.ok) fail('DEPTH_ANALYSIS_FAILED', out.error || 'Falha na análise de visão');
        return { out, dir };
      } finally {
        this.active = null;
        release?.();
      }
    };
    const p = this.queue.then(job, job);
    this.queue = p.catch(() => {});
    return p;
  }

  /* ------------------------------------------------------------ presença (barato) */

  /** Detecta quais clipes de vídeo têm um apresentador (rosto) — 1 amostra a cada ~2 s, cache por mídia. */
  async detect(pid, { clipIds } = {}) {
    const av = this.availability();
    if (!av.face || !av.browser || !av.runtime.available) fail('DEPTH_UNAVAILABLE', 'Detector de rosto, runtime MediaPipe ou navegador indisponível. Veja presenter_depth action=status.');
    await mediaService.ensureGeometry(pid); // o vision-worker decodifica no tamanho de exibição (celular em pé)
    const timeline = timelineEngine.getTimeline(pid);
    const clips = timeline.clips.filter(c => c.mediaName && c.mediaKind === 'video' && c.type !== 'audio' && !c.subject && !/^(matte|creative)_/i.test(c.mediaName) && (!clipIds || clipIds.includes(c.id)));
    const cacheFile = path.join(this.dir(pid), 'presence.json');
    let cache = {}; try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
    const byMedia = new Map();
    for (const c of clips) {
      const span = compositor.sourceSpan(c), n = clamp(Math.ceil(span / 2), 2, 24);
      const times = Array.from({ length: n }, (_, i) => r3(c.inPoint + (span * (i + 0.5)) / n));
      const list = byMedia.get(c.mediaName) || []; list.push(...times); byMedia.set(c.mediaName, list);
    }
    let analyzed = 0, seconds = 0;
    for (const [mediaName, wanted] of byMedia) {
      const file = mediaService.resolveMediaFile(pid, mediaName);
      const fp = fingerprint(file);
      const entry = cache[mediaName]?.fingerprint === fp ? cache[mediaName] : { fingerprint: fp, samples: [] };
      const have = new Set(entry.samples.map(s => Math.round(s.t * 2)));
      const need = [...new Set(wanted.map(t => Math.round(t * 2)))].filter(k => !have.has(k)).slice(0, 60).map(k => k / 2);
      if (need.length) {
        const info = mediaService.lookupMediaSync(pid, mediaName) || {};
        const { out } = await this.runWorker({ projectId: pid, task: 'detect', browserPath: browserPath(), ffmpegPath: getToolCapabilities().ffmpeg.path, runtimeDir: vision.runtimeDir(), models: { face: vision.modelPath('face') }, source: file, sourceSize: { width: info.width || 1920, height: info.height || 1080 }, times: need, timeoutSeconds: 300 }, `detect ${mediaName}`);
        need.forEach((t, i) => entry.samples.push({ t, faces: out.faces[i] || [] }));
        analyzed += need.length; seconds += out.seconds;
      }
      entry.samples.sort((a, b) => a.t - b.t);
      cache[mediaName] = entry;
    }
    atomicWriteJsonSync(cacheFile, cache);
    const result = clips.map(c => {
      const s = (cache[c.mediaName]?.samples || []).filter(x => x.t >= c.inPoint - 0.25 && x.t <= c.inPoint + compositor.sourceSpan(c) + 0.25);
      const hits = s.map(x => (x.faces || []).filter(f => f.w >= 0.04 && f.score >= 0.5).sort((a, b) => b.w * b.h - a.w * a.h)[0]).filter(Boolean);
      const ratio = s.length ? hits.length / s.length : 0;
      const mean = k => hits.length ? r3(hits.reduce((a, f) => a + f[k], 0) / hits.length) : null;
      return { clipId: c.id, mediaName: c.mediaName, start: r3(c.start), duration: r3(c.duration), samples: s.length, presenter: ratio >= 0.6, presence: r3(ratio), face: hits.length ? { x: mean('x'), y: mean('y'), w: mean('w'), h: mean('h') } : null };
    });
    return { clips: result, analyzedSamples: analyzed, seconds: r3(seconds), cached: !analyzed };
  }

  /* ------------------------------------------------------------ segmentação sob demanda */

  baseClip(timeline, clipId) {
    const c = timeline.clips.find(x => x.id === clipId);
    if (!c) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${clipId}`);
    if (!c.mediaName || c.mediaKind !== 'video' || c.subject) fail('DEPTH_NOT_VIDEO', 'Profundidade exige um clipe de vídeo do apresentador (não imagem, áudio ou recorte).');
    if (c.speedRamp) fail('DEPTH_RAMP_UNSUPPORTED', 'Clipes com rampa de velocidade ainda não recebem recorte; aplique o efeito num trecho sem rampa.');
    return c;
  }

  /** Intervalo de origem (alinhado ao quadro do projeto) para uma janela da timeline sobre o clipe-base. */
  sourceWindow(timeline, clip, t0, t1, handle = 0.4) {
    const fps = fpsOf(timeline);
    const a = clamp(t0, clip.start, clip.start + clip.duration), b = clamp(t1, a + 1 / fps.value, clip.start + clip.duration);
    const s0 = compositor.sourceTime(clip, a - clip.start), s1 = compositor.sourceTime(clip, Math.max(0, b - clip.start - 1e-6));
    const md = Number(clip.mediaDuration) || Infinity;
    const lo = Math.floor(Math.max(0, s0 - handle) * fps.value) / fps.value;
    const hi = Math.ceil(Math.min(md, s1 + handle) * fps.value) / fps.value;
    return { srcStart: r3(lo), srcEnd: r3(Math.max(lo + 2 / fps.value, hi)), fps };
  }

  findSegment(pid, { mediaName, srcStart, srcEnd, fpsArg, quality, hands }) {
    const rank = { draft: 0, final: 1, max: 2 };
    return this.listSegments(pid).find(s => s.mediaName === mediaName && s.fps === fpsArg && rank[s.quality] >= rank[quality] && (!hands || s.hands) && s.srcStart <= srcStart + 1e-3 && s.srcEnd >= srcEnd - 1e-3 && !this.isStale(pid, s)) || null;
  }

  /** Prepara matte (+ mãos) para a janela [start,end] da timeline sobre o clipe. Reaproveita cache. */
  async prepare(pid, { clipId, start, end, quality = 'final', hands = false, dryRun = false } = {}) {
    await mediaService.ensureGeometry(pid);
    const timeline = timelineEngine.getTimeline(pid);
    const clip = this.baseClip(timeline, clipId);
    const q = QUALITY[quality] ? quality : 'final';
    const t0 = Number.isFinite(+start) ? +start : clip.start, t1 = Number.isFinite(+end) ? +end : clip.start + clip.duration;
    const win = this.sourceWindow(timeline, clip, t0, t1);
    const cached = this.findSegment(pid, { mediaName: clip.mediaName, srcStart: win.srcStart, srcEnd: win.srcEnd, fpsArg: win.fps.arg, quality: q, hands });
    const frames = Math.round((win.srcEnd - win.srcStart) * win.fps.value);
    const prior = this.status(pid).cost.secondsPerFrame;
    const estimate = r3(frames * (prior || (hands ? 0.32 : 0.22)) + 4);
    if (cached) return { cached: true, segment: this.publicSegment(cached), estimateSeconds: 0 };
    if (dryRun) return { cached: false, wouldProcess: { mediaName: clip.mediaName, src: [win.srcStart, win.srcEnd], frames, quality: q, hands }, estimateSeconds: estimate };
    if (win.srcEnd - win.srcStart > 120) fail('DEPTH_WINDOW_TOO_LONG', 'Peça a profundidade só para o trecho do efeito (máx. 120 s por segmento).');
    const av = this.availability();
    const modelId = vision.modelPath(QUALITY[q].model) ? QUALITY[q].model : vision.modelPath('person-fast') ? 'person-fast' : null;
    if (!av.browser || !av.ffmpeg || !av.runtime.available || !modelId) fail('DEPTH_UNAVAILABLE', av.note || 'Runtime de visão indisponível (navegador, FFmpeg ou modelo de segmentação).', { status: av });
    if (hands && !av.hands) fail('DEPTH_HANDS_UNAVAILABLE', 'Modelo de mãos não instalado (presenter_depth action=install-models).');
    const file = mediaService.resolveMediaFile(pid, clip.mediaName);
    const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
    const fp = fingerprint(file);
    const key = crypto.createHash('sha1').update(JSON.stringify([VERSION, clip.mediaName, fp, win.srcStart, win.srcEnd, win.fps.arg, q, modelId, Boolean(hands)])).digest('hex');
    const segId = `seg-${key.slice(0, 12)}`;
    const matteName = `matte_${key.slice(0, 12)}.webm`;
    const P = QUALITY[q];
    const preferred = String(process.env.CREATIVE_STUDIO_VISION_DELEGATE || 'GPU').toUpperCase() === 'CPU' ? 'CPU' : 'GPU';
    const segReq = delegate => ({ delegate,
      projectId: pid, task: 'segment', browserPath: browserPath(), ffmpegPath: getToolCapabilities().ffmpeg.path, runtimeDir: vision.runtimeDir(),
      models: { seg: vision.modelPath(modelId), hands: hands ? vision.modelPath('hands') : null }, hands, handStride: win.fps.value > 40 ? 2 : 1, modelId,
      source: file, sourceSize: { width: info.width || clip.mediaWidth || 1920, height: info.height || clip.mediaHeight || 1080 },
      start: win.srcStart, end: win.srcEnd, fps: win.fps.arg, fpsArg: win.fps.arg, fpsValue: win.fps.value,
      analysisSide: P.analysisSide, matteMaxSide: P.matteMaxSide, temporalRadius: P.temporalRadius, matteName, timeoutSeconds: Math.max(300, frames * 2)
    });
    let run, delegate = preferred, fallback;
    try { run = await this.runWorker(segReq(preferred), `segment ${clip.mediaName} ${win.srcStart}-${win.srcEnd}`); }
    catch (e) {
      if (preferred !== 'GPU') throw e;
      fallback = String(e.message).slice(0, 200); delegate = 'CPU';
      run = await this.runWorker(segReq('CPU'), `segment(cpu) ${clip.mediaName} ${win.srcStart}-${win.srcEnd}`);
    }
    const { out, dir } = run;
    const media = await mediaService.listMedia(pid);
    if (!media.some(m => m.name === matteName)) await mediaService.importLocalMedia(pid, path.join(dir, matteName), { targetName: matteName });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    const seg = {
      id: segId, version: VERSION, mediaName: clip.mediaName, fingerprint: fp, srcStart: win.srcStart, srcEnd: r3(win.srcStart + out.frames / win.fps.value), fps: win.fps.arg,
      quality: q, model: modelId, delegate, gpuFallback: fallback, hands: Boolean(hands), matteMediaName: matteName, matte: out.matte, analysis: out.analysis, frames: out.frames,
      dropouts: out.dropouts, stability: out.stability, timings: out.timings, createdAt: new Date().toISOString(),
      source: { width: info.width || clip.mediaWidth, height: info.height || clip.mediaHeight }
    };
    atomicWriteJsonSync(path.join(this.dir(pid), `${segId}.json`), { stats: out.stats, hands: out.hands, dropoutFrames: out.dropoutFrames });
    const list = this.listSegments(pid).filter(s => s.id !== segId);
    list.push(seg);
    this.saveIndex(pid, list);
    return { cached: false, segment: this.publicSegment(seg) };
  }

  publicSegment(s) {
    return { id: s.id, mediaName: s.mediaName, matteMediaName: s.matteMediaName, src: [s.srcStart, s.srcEnd], frames: s.frames, fps: s.fps, quality: s.quality, model: s.model, delegate: s.delegate, gpuFallback: s.gpuFallback, hands: s.hands, dropouts: s.dropouts, stability: s.stability, seconds: s.timings?.totalSeconds, matte: s.matte };
  }

  /** Garante um segmento que cubra [t0,t1] do clipe (prepara se preciso). */
  async ensure(pid, clipId, t0, t1, opts = {}) {
    const r = await this.prepare(pid, { clipId, start: t0, end: t1, quality: opts.quality || 'final', hands: Boolean(opts.hands) });
    return this.loadSegment(pid, r.segment.id);
  }

  /* ------------------------------------------------------------ dados por instante */

  frameIndex(seg, clip, t) {
    const fps = timebase.value ? timebase.value(seg.fps) : Number(seg.fps) || 30;
    const s = compositor.sourceTime(clip, clamp(t - clip.start, 0, clip.duration));
    return clamp(Math.round((s - seg.srcStart) * fps), 0, seg.frames - 1);
  }

  /** Converte coordenadas normalizadas da mídia em deslocamento do projeto (mesma conta do tracking). */
  toProject(timeline, clip, nx, ny, t) {
    const W = timeline.settings.width, H = timeline.settings.height;
    const mw = clip.mediaWidth || W, mh = clip.mediaHeight || H;
    const fit = clip.transform?.fit || 'contain';
    const k = fit === 'cover' ? Math.max(W / mw, H / mh) : Math.min(W / mw, H / mh);
    const bw = fit === 'fill' ? W : mw * k, bh = fit === 'fill' ? H : mh * k;
    const lt = clamp(t - clip.start, 0, clip.duration);
    const scale = compositor.prop(clip, 'scale', lt), rot = (compositor.prop(clip, 'rotation', lt) * Math.PI) / 180;
    const lx = (nx - 0.5) * bw * scale, ly = (ny - 0.5) * bh * scale;
    return { x: compositor.prop(clip, 'x', lt) + lx * Math.cos(rot) - ly * Math.sin(rot), y: compositor.prop(clip, 'y', lt) + lx * Math.sin(rot) + ly * Math.cos(rot), unit: bw * scale };
  }

  /**
   * Âncoras corporais no instante t (coordenadas do projeto, offset a partir do centro):
   * head (topo da cabeça), face (centro/caixa do rosto), body (centro de massa/caixa), chest.
   * Sem rosto no quadro: estimado a partir da caixa do corpo (18% superiores).
   */
  anchors(timeline, clip, seg, t) {
    const st = seg._track?.stats || [];
    const i = this.frameIndex(seg, clip, t);
    const s = st[i] || st.find(Boolean) || { c: 0 };
    if (!s.b) return null;
    const [bx, by, bw, bh] = s.b;
    const face = s.f || [bx + bw * 0.3, by, bw * 0.4, bh * 0.22];
    const P = (nx, ny) => this.toProject(timeline, clip, nx, ny, t);
    const head = P(face[0] + face[2] / 2, by);
    const faceC = P(face[0] + face[2] / 2, face[1] + face[3] / 2);
    const faceTL = P(face[0], face[1]), faceBR = P(face[0] + face[2], face[1] + face[3]);
    const body = P(s.m ? s.m[0] : bx + bw / 2, s.m ? s.m[1] : by + bh / 2);
    const bodyTL = P(bx, by), bodyBR = P(bx + bw, by + bh);
    const chest = P(face[0] + face[2] / 2, Math.min(by + bh, face[1] + face[3] * 1.9));
    return { coverage: s.c, head, face: { ...faceC, w: faceBR.x - faceTL.x, h: faceBR.y - faceTL.y }, body: { ...body, left: bodyTL.x, right: bodyBR.x, top: bodyTL.y, bottom: bodyBR.y }, chest, estimatedFace: !s.f };
  }

  /**
   * Trajetória suavizada das mãos (lado esquerdo/direito da TELA), por quadro do segmento.
   * Falhas curtas (≤ 0,5 s) mantêm a última posição com confiança decrescente; depois, null.
   */
  handTrack(seg) {
    if (seg._hands) return seg._hands;
    const fps = timebase.value ? timebase.value(seg.fps) : Number(seg.fps) || 30;
    const raw = seg._track?.hands || [];
    const byFrame = new Map(raw.map(h => [h.i, h.hands]));
    const stats = seg._track?.stats || [];
    const filters = { L: [oneEuro(fps), oneEuro(fps), oneEuro(fps, 1, 0.3)], R: [oneEuro(fps), oneEuro(fps), oneEuro(fps, 1, 0.3)] };
    const last = { L: null, R: null }, gap = { L: 0, R: 0 };
    const out = [];
    for (let i = 0; i < seg.frames; i++) {
      const hands = byFrame.get(i);
      const mid = stats[i]?.m?.[0] ?? 0.5;
      const cur = { L: null, R: null };
      for (const h of hands || []) {
        if (h.score < 0.5) continue;
        const pts = h.pts; // [wrist, thumbTip, indexMcp, indexTip, middleMcp, middleTip, ringMcp, pinkyMcp]
        const palm = [0, 2, 4, 6, 7].reduce((a, k) => [a[0] + pts[k][0] / 5, a[1] + pts[k][1] / 5], [0, 0]);
        const size = Math.hypot(pts[4][0] - pts[0][0], pts[4][1] - pts[0][1]) || 0.05;
        const open = clamp((Math.hypot(pts[5][0] - pts[0][0], pts[5][1] - pts[0][1]) / size - 1.1) / 0.9, 0, 1);
        const side = palm[0] < mid ? 'L' : 'R';
        if (!cur[side] || h.score > cur[side].conf) cur[side] = { x: palm[0], y: palm[1], open, conf: h.score };
      }
      const frame = {};
      for (const side of ['L', 'R']) {
        const v = cur[side];
        if (v) {
          gap[side] = 0;
          const [fx, fy, fo] = filters[side];
          last[side] = { x: fx(v.x), y: fy(v.y), open: fo(v.open), conf: v.conf };
          frame[side] = { ...last[side] };
        } else if (last[side] && (gap[side] += 1) <= fps * 0.5) {
          frame[side] = { ...last[side], conf: r3(last[side].conf * (1 - gap[side] / (fps * 0.5))), held: true };
        } else frame[side] = null;
      }
      out.push(frame);
    }
    const detected = out.filter(f => (f.L && !f.L.held) || (f.R && !f.R.held)).length;
    seg._hands = { fps, frames: out, coverage: r3(detected / Math.max(1, out.length)) };
    return seg._hands;
  }

  /* ------------------------------------------------------------ timeline */

  /** Operações para garantir a faixa do recorte (à frente das sobreposições, atrás de textos e legendas). */
  trackOps(timeline) {
    const ops = [];
    if (!timeline.tracks.some(t => t.id === 'dp1')) {
      const ov = timeline.tracks.find(t => t.id === 'ov1') || timeline.tracks.find(t => t.type === 'overlay');
      ops.push({ type: 'addTrack', trackId: 'dp1', kind: 'video', name: 'Apresentador (recorte)', role: 'subject', index: ov ? ov.index : 0 });
    }
    return ops;
  }

  /** Operação que cria o clipe de recorte para [t0,t1] (o matte segue o tempo de origem do clipe-base). */
  subjectOp(timeline, base, seg, { clipId, start, end, freezeSourceTime, fx, outline, shadow } = {}) {
    const a = Math.max(start, base.freeze ? base.start : base.start), b = base.freeze ? end : Math.min(end, base.start + base.duration);
    const src = freezeSourceTime ?? compositor.sourceTime(base, a - base.start);
    const inPoint = r3(clamp(src - seg.srcStart, 0, Math.max(0, seg.srcEnd - seg.srcStart - 0.001)));
    const op = {
      type: 'addMedia', clipId, mediaName: seg.matteMediaName, trackId: 'dp1', start: r3(a), duration: r3(Math.max(0.04, b - a)), inPoint, speed: base.freeze || freezeSourceTime !== undefined ? 1 : base.speed || 1,
      label: `Recorte · ${base.label || base.mediaName}`.slice(0, 100), audio: { muted: true, volume: 0 }, pass: 'depth',
      subject: { sourceClipId: base.id, segmentId: seg.id, srcStart: seg.srcStart }, fx
    };
    if (freezeSourceTime !== undefined || base.freeze) op.freeze = true;
    if (outline || shadow) op.video = { outline: outline || undefined, shadow: shadow || 0 };
    return op;
  }

  /* ------------------------------------------------------------ revisão da máscara */

  /** Folha de contato: recorte sobre magenta + original, para revisar bordas, halos e cabelo. */
  async reviewSheet(pid, segId, { times, count = 6 } = {}) {
    const seg = this.loadSegment(pid, segId);
    if (!seg) fail('SEGMENT_NOT_FOUND', `Segmento inexistente: ${segId}`);
    const ff = getToolCapabilities().ffmpeg.path;
    const src = mediaService.resolveMediaFile(pid, seg.mediaName), matte = mediaService.resolveMediaFile(pid, seg.matteMediaName);
    const span = seg.srcEnd - seg.srcStart;
    const list = (Array.isArray(times) && times.length ? times.map(Number) : Array.from({ length: count }, (_, i) => seg.srcStart + (span * (i + 0.5)) / count)).slice(0, 9);
    const W = 480, H = Math.round((W * (seg.matte?.height || 9)) / (seg.matte?.width || 16) / 2) * 2;
    const cells = [];
    for (const s of list) {
      const rel = clamp(s - seg.srcStart, 0, span - 0.01);
      const buf = await new Promise(resolve => {
        const p = spawn(ff, ['-hide_banner', '-loglevel', 'error', '-ss', s.toFixed(3), '-i', src, '-c:v', 'libvpx-vp9', '-ss', rel.toFixed(3), '-i', matte, '-filter_complex',
          `[0:v]scale=${W}:${H},format=rgba[s];[1:v]scale=${W}:${H},format=rgba,alphaextract[a];[s][a]alphamerge[c];color=c=0xff00ff:s=${W}x${H}[bg];[bg][c]overlay=format=auto[o]`,
          '-map', '[o]', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '3', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        const c = []; p.stdout.on('data', d => c.push(d)); p.on('close', () => resolve(Buffer.concat(c)));
      });
      if (buf.length) cells.push({ buffer: buf, label: `${r3(s)}s` });
    }
    const { mediaIntelligenceService } = require('./media-intelligence-service');
    const sheet = await mediaIntelligenceService.sheetFromFiles(cells, H / W);
    return { segment: this.publicSegment(seg), times: list.map(r3), image: sheet };
  }
}

const presenterDepthService = new PresenterDepthService();
module.exports = { presenterDepthService, PresenterDepthService, oneEuro, QUALITY, browserPath };
