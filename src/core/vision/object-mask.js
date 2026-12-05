'use strict';
/**
 * Máscara de objeto: a pessoa clica num objeto no monitor e a máscara o segue pelo clipe.
 * Modelo local e opcional (recurso "objects", MobileSAM em ONNX, 45 MB, CPU): nada sai do computador.
 *
 * 1. preview: no quadro em que o playhead está, cada clique devolve a máscara na hora (o modelo fica aberto
 *    por uns minutos, então só o primeiro clique espera). Alt+clique tira uma parte; um clique só pode trocar
 *    de tamanho (parte, objeto, conjunto).
 * 2. start: segue o objeto pelo trecho que o clipe usa e grava a máscara como uma mídia do projeto
 *    (matte_obj_<hash>.webm, branco com alfa; imagem: .png). clip.objectMask aponta para ela.
 * 3. O compositor aplica a máscara igual no preview e na exportação: só o objeto, sem o objeto, ou os efeitos e
 *    a cor do clipe só no objeto ou só no fundo.
 *
 * A máscara está em tempo da FONTE (srcStart..srcEnd): cortar, dividir ou mudar a velocidade não a desalinha.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = 'object-mask/1';
const MAX_SPAN = 60;
const MAX_KEYS = 420;
const HANDLE = 0.5;
const KEY_RATE = 10;
const ENCODER = 'mobile_sam_image_encoder.onnx';
const DECODER = 'sam_mask_decoder_multi.onnx';
const MODES = ['isolate', 'remove', 'object', 'background'];
const IMAGE_RE = /\.(png|jpe?g|webp|bmp)$/i;
const r3 = v => Math.round(v * 1000) / 1000;
const r4 = v => Math.round(v * 10000) / 10000;
const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, statusCode: status, ...extra }); };
const jobs = new Map(); // `${pid}|${clipId}` → job
const sessions = new Map(); // `${pid}|${clipId}` → sessão de escolha (modelo aberto num quadro)
const SESSION_IDLE = 150000;

function models() {
  const addons = require('../addons');
  return { encoder: addons.addonPath('objects', ENCODER), decoder: addons.addonPath('objects', DECODER), python: addons.addonPython(), script: path.join(__dirname, '..', '..', 'addons', 'objects_worker.py') };
}
function availability() { return { addon: require('../addons').addonReady('objects') }; }

/** Cliques válidos: [{ x, y, add }] em fração da mídia (0..1); add=false tira uma parte. */
function normPoints(points) {
  const out = (Array.isArray(points) ? points : []).slice(0, 12).map(p => {
    const x = Number(Array.isArray(p) ? p[0] : p?.x), y = Number(Array.isArray(p) ? p[1] : p?.y);
    const add = Array.isArray(p) ? p[2] !== 0 && p[2] !== false : p?.add !== false && p?.positive !== false;
    return Number.isFinite(x) && Number.isFinite(y) ? [r4(Math.max(0, Math.min(1, x))), r4(Math.max(0, Math.min(1, y))), add ? 1 : 0] : null;
  }).filter(Boolean);
  if (!out.some(p => p[2] === 1)) fail('OBJECT_NO_POINT', 'Clique no objeto que a máscara deve seguir.');
  return out;
}

/** Confere se o clipe pode ter máscara de objeto e devolve a janela da origem a analisar. */
function plan(pid, clip) {
  const { mediaService } = require('../media/media-service');
  const C = require('../../engine/compositor');
  if (!clip) fail('CLIP_NOT_FOUND', 'Clipe não encontrado.', 404);
  if (!clip.mediaName || clip.type === 'audio' || clip.type === 'text' || clip.type === 'caption' || /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(clip.mediaName)) fail('OBJECT_NOT_VISUAL', 'Só vídeo ou imagem têm objetos para mascarar.');
  if (clip.compound || clip.compositionId || clip.sceneMedia || clip.subject) fail('OBJECT_NOT_VISUAL', 'Este clipe é uma composição; use a máscara no vídeo de origem.');
  if (clip.video?.stabilize) fail('OBJECT_STABILIZED', 'Desligue a estabilização deste clipe antes de criar a máscara: ela muda a posição dos objetos.');
  const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
  const image = Boolean(info.isImage) || clip.mediaKind === 'image' || IMAGE_RE.test(clip.mediaName);
  const width = Number(info.width) || Number(clip.mediaWidth) || 1920, height = Number(info.height) || Number(clip.mediaHeight) || 1080;
  if (image) return { kind: 'image', info, width, height, srcStart: 0, srcEnd: 0 };
  if (clip.freeze) { const t = r3(C.sourceTime(clip, 0)); return { kind: 'frame', info, width, height, srcStart: t, srcEnd: t }; }
  const fps = Math.min(60, Number(info.fps) > 0 ? Number(info.fps) : 30);
  const a = C.sourceTime(clip, 0), b = C.sourceTime(clip, Math.max(0, Number(clip.duration) - 1e-3));
  const md = Number(info.duration || clip.mediaDuration) || Math.max(a, b) + 1;
  const srcStart = r3(Math.max(0, Math.min(a, b) - HANDLE)), srcEnd = r3(Math.min(md, Math.max(a, b) + HANDLE));
  if (srcEnd - srcStart > MAX_SPAN) fail('OBJECT_TOO_LONG', `Trecho longo demais (${Math.round(srcEnd - srcStart)} s; máximo ${MAX_SPAN} s). Divida o clipe antes.`);
  const frames = Math.max(1, Math.round((srcEnd - srcStart) * fps));
  let stride = Math.max(1, Math.round(fps / KEY_RATE));
  while (Math.ceil(frames / stride) > MAX_KEYS) stride++;
  return { kind: 'video', info, width, height, fps, srcStart, srcEnd, frames, stride, keys: Math.ceil(frames / stride) + 1 };
}

/** Segundos estimados (CPU): ~0,5 s por quadro-chave do modelo + refino e gravação. */
function estimate(p) { return p.kind === 'video' ? Math.round(6 + p.keys * 0.5 + p.frames * 0.06) : 5; }

function matteName(clip, p, sourceT, points, size) {
  const key = crypto.createHash('sha1').update(JSON.stringify([VERSION, clip.mediaName, p.srcStart, p.srcEnd, r3(sourceT), points, size ?? null])).digest('hex').slice(0, 12);
  return `matte_obj_${key}${p.kind === 'video' ? '.webm' : '.png'}`;
}

function sourceFile(pid, clip) {
  const { storage } = require('../storage');
  return path.join(storage.projectPaths(pid).raw, path.basename(clip.mediaName));
}
function tempDir(pid, tag) {
  const { storage } = require('../storage');
  const d = path.join(storage.projectPaths(pid).temp, `${tag}-${crypto.randomBytes(5).toString('hex')}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Instante da origem para o instante `time` do clipe (segundos a partir do começo do clipe). */
function sourceAt(clip, p, time) {
  if (p.kind !== 'video') return p.srcStart;
  const C = require('../../engine/compositor');
  const lt = Math.max(0, Math.min(Number(clip.duration) - 1e-3, Number.isFinite(Number(time)) ? Number(time) : Number(clip.duration) / 2));
  return r3(Math.max(p.srcStart, Math.min(p.srcEnd, C.sourceTime(clip, lt))));
}

/* ---------- escolher o objeto (um quadro, resposta na hora) ---------- */

function closeSession(key) {
  const s = sessions.get(key);
  if (!s) return;
  sessions.delete(key);
  clearTimeout(s.timer);
  try { s.sam?.close(); } catch {}
  setTimeout(() => { try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch {} }, 2500).unref?.();
}

async function openSession(pid, clip, p, sourceT) {
  const key = `${pid}|${clip.id}`;
  const id = `${clip.mediaName}|${sourceT}`;
  let s = sessions.get(key);
  if (s && s.id !== id) { closeSession(key); s = null; }
  if (!s) {
    const { Sam, analysisSize } = require('./object-mask-worker');
    const { RawReader } = require('./vision-worker');
    const m = models();
    const { aw, ah } = analysisSize(p.width, p.height);
    const dir = tempDir(pid, 'objpick');
    const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
    const args = ['-hide_banner', '-loglevel', 'error', ...(p.kind === 'image' ? [] : ['-ss', sourceT.toFixed(6)]), '-i', sourceFile(pid, clip), '-an', '-sn', '-frames:v', '1', '-vf', `scale=${aw}:${ah}:flags=bicubic,setsar=1`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'];
    s = { id, dir, aw, ah, sam: null, timer: null, busy: Promise.resolve() };
    sessions.set(key, s);
    s.opening = (async () => {
      const reader = new RawReader(ffmpeg, args, aw * ah * 3);
      const rgb = await reader.read(); reader.close();
      if (!rgb) fail('OBJECT_DECODE', 'Não consegui ler o quadro do vídeo.');
      fs.writeFileSync(path.join(dir, 'frames.raw'), rgb);
      s.sam = new Sam(m);
      await s.sam.call({ op: 'open', frames: path.join(dir, 'frames.raw'), w: aw, h: ah, n: 1 });
    })();
    s.opening.catch(() => closeSession(key));
  }
  clearTimeout(s.timer);
  s.timer = setTimeout(() => closeSession(key), SESSION_IDLE);
  s.timer.unref?.();
  await s.opening;
  return s;
}

/**
 * Máscara do objeto no quadro do instante `time` do clipe. Devolve a máscara reduzida (para o monitor pintar por
 * cima do vídeo), a nota do modelo e, com um clique só, os tamanhos possíveis.
 */
async function preview(pid, clipId, { time, points, size } = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  const p = plan(pid, clip);
  const pts = normPoints(points);
  const sourceT = sourceAt(clip, p, time);
  const s = await openSession(pid, clip, p, sourceT);
  const run = async () => {
    const out = path.join(s.dir, 'mask.raw');
    const r = await s.sam.call({ op: 'pick', i: 0, points: pts.map(q => [q[0] * s.aw, q[1] * s.ah, q[2]]), size: Number.isInteger(size) ? size : null, out });
    const m = fs.readFileSync(out);
    // metade da resolução basta para o contorno no monitor
    const w = s.aw >> 1, h = s.ah >> 1, small = Buffer.allocUnsafe(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) small[y * w + x] = m[(y * 2) * s.aw + x * 2];
    return { clipId, sourceTime: sourceT, score: r.score, area: r.area, box: r.box, sizes: r.sizes, pick: r.pick, points: pts.map(q => ({ x: q[0], y: q[1], add: q[2] === 1 })), mask: { width: w, height: h, data: small.toString('base64') } };
  };
  const next = s.busy.then(run, run);
  s.busy = next.catch(() => {});
  return next;
}

/* ---------- seguir o objeto pelo clipe ---------- */

async function render(pid, clip, p, sourceT, points, size, { onProgress } = {}) {
  const { mediaService } = require('../media/media-service');
  const { storage } = require('../storage');
  const name = matteName(clip, p, sourceT, points, size);
  const dest = path.join(storage.projectPaths(pid).raw, name);
  const metaFile = path.join(storage.projectPaths(pid).analysis, 'object-masks', `${name}.json`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0 && fs.existsSync(metaFile)) {
    if (!mediaService.lookupMediaSync(pid, name)) await mediaService.importLocalMedia(pid, dest, { targetName: name });
    try { return { name, cached: true, result: JSON.parse(fs.readFileSync(metaFile, 'utf8')) }; } catch {}
  }
  const m = models();
  const dir = tempDir(pid, 'objmask');
  const fps = p.fps || 30;
  const req = {
    kind: p.kind, source: sourceFile(pid, clip), ffmpegPath: require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path,
    python: m.python, script: m.script, encoder: m.encoder, decoder: m.decoder, width: p.width, height: p.height,
    start: p.srcStart, end: p.srcEnd, fps: String(fps), fpsArg: String(fps), fpsValue: fps, stride: p.stride || 1,
    refFrame: p.kind === 'video' ? Math.round((sourceT - p.srcStart) * fps) : 0, points, size: size ?? null, matteSide: 1280,
    tmpDir: dir, outFile: path.join(dir, name), resultFile: path.join(dir, 'result.json')
  };
  const reqFile = path.join(dir, 'request.json');
  fs.writeFileSync(reqFile, JSON.stringify(req));
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, 'object-mask-worker.js'), reqFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '', line = '';
      child.stderr.on('data', d => { err = (err + d).slice(-1500); });
      child.stdout.on('data', d => {
        line += d; let i;
        while ((i = line.indexOf('\n')) >= 0) { const s = line.slice(0, i); line = line.slice(i + 1); try { const msg = JSON.parse(s); if (Number.isFinite(msg.p)) onProgress?.(msg.p); } catch {} }
      });
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, (estimate(p) * 6 + 180) * 1000);
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', () => { clearTimeout(timer); fs.existsSync(req.resultFile) ? resolve() : reject(new Error(`A máscara terminou sem resultado ${err.slice(-300)}`)); });
    });
    const out = JSON.parse(fs.readFileSync(req.resultFile, 'utf8'));
    if (!out.ok) fail('OBJECT_FAILED', out.error || 'A máscara de objeto falhou.', 500);
    fs.copyFileSync(req.outFile, dest);
    await mediaService.importLocalMedia(pid, dest, { targetName: name });
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    fs.writeFileSync(metaFile, JSON.stringify(out));
    return { name, cached: false, result: out };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

async function track(pid, clipId, { time, points, size, mode, client = 'editor', onProgress } = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { mediaService } = require('../media/media-service');
  let clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  await mediaService.ensureGeometry?.(pid).catch(() => {});
  const p = plan(pid, clip);
  const pts = normPoints(points);
  const sz = Number.isInteger(size) && pts.length === 1 ? Math.max(0, Math.min(2, size)) : null;
  const sourceT = sourceAt(clip, p, time);
  closeSession(`${pid}|${clipId}`); // o modelo da escolha sai da memória antes de o rastreio abrir o dele
  const r = await render(pid, clip, p, sourceT, pts, sz, { onProgress });
  const out = r.result;
  // pode ter levado minutos: confere o clipe de novo antes de gravar
  clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  if (!clip) fail('CLIP_NOT_FOUND', 'O clipe foi removido durante a análise.', 404);
  if (!(out.coverage > 2e-5)) {
    return { clipId, applied: false, coverage: 0, note: 'Não achei um objeto nesse ponto. Clique bem em cima dele.' };
  }
  const prev = clip.objectMask || {};
  const objectMask = {
    enabled: true, mode: MODES.includes(mode) ? mode : MODES.includes(prev.mode) ? prev.mode : 'isolate', feather: prev.feather ?? 0,
    mediaName: clip.mediaName, matte: r.name, still: p.kind !== 'video', srcStart: p.srcStart, srcEnd: p.kind === 'video' ? r3(p.srcStart + out.frames / p.fps) : p.srcEnd,
    width: out.width, height: out.height, at: sourceT, points: pts.map(q => ({ x: q[0], y: q[1], add: q[2] === 1 })), ...(sz !== null ? { size: sz } : {}),
    coverage: out.coverage, lost: (out.lost || []).slice(0, 40), analysis: { keys: out.keyframes, frames: out.frames, at: new Date().toISOString() }
  };
  const lostSeconds = objectMask.lost.reduce((s, g) => s + Math.max(0, g[1] - g[0]), 0);
  timelineEngine.applyOperations(pid, [{ type: 'setObjectMask', clipId, objectMask }], { client, summary: 'Máscara de objeto' });
  return {
    clipId, applied: true, cached: r.cached, matte: r.name, mode: objectMask.mode, coverage: out.coverage, frames: out.frames, keyframes: out.keyframes,
    lost: objectMask.lost, lostSeconds: r3(lostSeconds), seconds: r3(out.timings?.totalSeconds ?? out.seconds ?? 0),
    ...(lostSeconds > 0.3 ? { note: `O objeto sumiu ou ficou encoberto por ${lostSeconds.toFixed(1).replace('.', ',')} s; nesses trechos a máscara fica vazia.` } : {})
  };
}

/** Em segundo plano, com progresso (interface e MCP). */
function start(pid, clipId, opts = {}) {
  const key = `${pid}|${clipId}`;
  if (jobs.get(key)?.state === 'running') return status(pid, clipId);
  const { timelineEngine } = require('../timeline/timeline-engine');
  const clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  const p = plan(pid, clip);
  normPoints(opts.points);
  models();
  const job = { state: 'running', progress: 0, result: null, error: null, startedAt: Date.now(), estimate: estimate(p) };
  jobs.set(key, job);
  job.promise = track(pid, clipId, { ...opts, onProgress: v => { job.progress = v; } })
    .then(r => { job.state = 'done'; job.progress = 1; job.result = r; })
    .catch(e => { job.state = 'failed'; job.error = { code: e.code || 'OBJECT_FAILED', message: e.message }; });
  return status(pid, clipId);
}

function status(pid, clipId) {
  const j = jobs.get(`${pid}|${clipId}`);
  if (!j) return { state: 'idle', clipId };
  return { state: j.state, clipId, progress: Math.round(j.progress * 1000) / 1000, estimateSeconds: j.estimate, elapsedSeconds: Math.round((Date.now() - j.startedAt) / 1000), result: j.result, error: j.error };
}

async function wait(pid, clipId) { await jobs.get(`${pid}|${clipId}`)?.promise; return status(pid, clipId); }

/** Fecha a escolha em andamento (a pessoa cancelou ou trocou de clipe). */
function cancelPick(pid, clipId) { closeSession(`${pid}|${clipId}`); return { ok: true }; }

module.exports = { objectMask: { preview, start, status, wait, track, plan, estimate, availability, cancelPick }, OBJECT_MASK_MODES: MODES, OBJECT_MASK_VERSION: VERSION, normPoints };
