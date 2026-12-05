'use strict';
/**
 * Remover o fundo de qualquer clipe (pessoa, produto, bicho, objeto), com o recurso opcional "cutout" (ISNet).
 *
 * Como "tocar ao contrário": o trecho que o clipe usa vira uma mídia nova com transparência (vídeo VP9 com alfa e o
 * áudio do trecho; imagem PNG com alfa) e o clipe passa a apontar para ela (clip.cutoutOf guarda a origem). Corte,
 * camadas, efeitos, preview e exportação seguem sem caso especial: o que está embaixo aparece onde era fundo.
 * "Fundo original" volta para a mídia de antes no trecho equivalente, mesmo depois de cortes.
 *
 * O resultado fica em cache pelo trecho da origem; refazer, desfazer e refazer não roda o modelo de novo.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = 'cutout/1';
const MAX_SPAN = 120;
const HANDLE = 0.25;
const IMAGE_RE = /\.(png|jpe?g|webp|bmp)$/i;
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const jobs = new Map(); // `${pid}|${clipId}` → job

function cutoutName(mediaName, srcStart, srcEnd, image) {
  const key = crypto.createHash('sha1').update(`${VERSION}|${mediaName}|${r3(srcStart)}|${r3(srcEnd)}`).digest('hex').slice(0, 8);
  const base = path.parse(mediaName).name.replace(/-sem-fundo-[a-f0-9]{8}$/, '').slice(0, 80);
  return `${base}-sem-fundo-${key}${image ? '.png' : '.webm'}`;
}

function isImage(clip, info) { return clip.mediaKind === 'image' || IMAGE_RE.test(clip.mediaName) || info?.kind === 'image'; }

/** Confere se o clipe pode perder o fundo; devolve a janela da origem que será processada. */
function plan(pid, clip) {
  const { mediaService } = require('../index');
  const C = require('../../engine/compositor');
  if (!clip?.mediaName) fail('CLIP_NOT_FOUND', 'Clipe não encontrado.', 404);
  if (clip.type === 'audio' || clip.type === 'text' || clip.type === 'caption' || /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(clip.mediaName)) fail('CUTOUT_NOT_VISUAL', 'Só vídeo ou imagem têm fundo para remover.');
  if (clip.subject || clip.compositionId || clip.sceneMedia) fail('CUTOUT_NOT_VISUAL', 'Este clipe já é um recorte ou uma composição.');
  if (clip.speedRamp) fail('CUTOUT_RAMP', 'Tire a rampa de velocidade antes de remover o fundo.');
  const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
  const image = isImage(clip, info);
  if (image) return { image, info, srcStart: 0, srcEnd: 0 };
  const fps = Math.min(60, Number(info.fps) > 0 ? Number(info.fps) : 30);
  const inPoint = Number(clip.inPoint || 0);
  const span = clip.freeze ? 1 / fps : C.sourceSpan(clip);
  if (span > MAX_SPAN) fail('CUTOUT_TOO_LONG', `Trecho longo demais (${Math.round(span)} s; máximo ${MAX_SPAN / 60} min). Corte o clipe antes.`);
  const md = Number(info.duration || clip.mediaDuration) || inPoint + span;
  const srcStart = r3(Math.max(0, inPoint - HANDLE)), srcEnd = r3(Math.min(md, inPoint + span + HANDLE));
  return { image, info, fps, srcStart, srcEnd, frames: Math.round((srcEnd - srcStart) * fps) };
}

/** Estimativa em segundos (CPU): ~0,9 s por quadro-chave do modelo + refino. */
function estimate(p) {
  if (p.image) return 3;
  const stride = Math.max(1, Math.round(p.fps / 8));
  return Math.round(p.frames / stride * 0.9 + p.frames * 0.06 + 3);
}

/** A mídia nova aparece na biblioteca com nome de gente, ao lado da original. */
function label(pid, name, clip, info) {
  const { mediaService } = require('../index');
  const index = mediaService.loadIndex(pid);
  if (!index[name]) return;
  const display = path.parse(info?.displayName || clip.mediaName).name;
  Object.assign(index[name], { displayName: `Sem fundo · ${display}`.slice(0, 100), cutoutOf: { mediaName: clip.mediaName } });
  mediaService.saveIndex(pid, index);
}

async function render(pid, clip, { onProgress } = {}) {
  const { storage } = require('../storage');
  const { mediaService } = require('../index');
  const addons = require('../addons');
  const model = addons.addonPath('cutout', 'isnet-general-use.onnx');
  await mediaService.ensureGeometry(pid).catch(() => {});
  const p = plan(pid, clip);
  const name = cutoutName(clip.mediaName, p.srcStart, p.srcEnd, p.image);
  const raw = storage.projectPaths(pid).raw;
  const dest = path.join(raw, name);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    if (!mediaService.lookupMediaSync(pid, name)) await mediaService.importLocalMedia(pid, dest, { targetName: name });
    label(pid, name, clip, p.info);
    return { mediaName: name, cached: true, ...p };
  }
  const info = p.info;
  const tmp = path.join(storage.projectPaths(pid).temp, `cutout-${crypto.randomBytes(5).toString('hex')}`);
  fs.mkdirSync(tmp, { recursive: true });
  const { getToolCapabilities } = require('../../integrations/tool-locator');
  const req = {
    kind: p.image ? 'image' : 'video', source: path.join(raw, path.basename(clip.mediaName)),
    ffmpegPath: getToolCapabilities().ffmpeg.path, python: addons.addonPython(), script: path.join(__dirname, '..', '..', 'addons', 'cutout_worker.py'), model,
    width: Number(info.width) || Number(clip.mediaWidth) || 1920, height: Number(info.height) || Number(clip.mediaHeight) || 1080,
    start: p.srcStart, end: p.srcEnd, fps: p.fps ? String(p.fps) : undefined, fpsArg: p.fps ? String(p.fps) : undefined, fpsValue: p.fps,
    stride: p.fps ? Math.max(1, Math.round(p.fps / 8)) : 1, outSide: 1920, audio: !p.image && info.audio !== false,
    outFile: path.join(tmp, name), resultFile: path.join(tmp, 'result.json')
  };
  const reqFile = path.join(tmp, 'request.json');
  fs.writeFileSync(reqFile, JSON.stringify(req));
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, 'cutout-worker.js'), reqFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '', line = '';
      child.stderr.on('data', d => { err = (err + d).slice(-1500); });
      child.stdout.on('data', d => {
        line += d; let i;
        while ((i = line.indexOf('\n')) >= 0) { const s = line.slice(0, i); line = line.slice(i + 1); try { const m = JSON.parse(s); if (Number.isFinite(m.p)) onProgress?.(m.p); } catch {} }
      });
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, (estimate(p) * 6 + 120) * 1000);
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', () => { clearTimeout(timer); fs.existsSync(req.resultFile) ? resolve() : reject(new Error(`O recorte terminou sem resultado ${err.slice(-300)}`)); });
    });
    const out = JSON.parse(fs.readFileSync(req.resultFile, 'utf8'));
    if (!out.ok) fail('CUTOUT_FAILED', out.error || 'O recorte falhou.', 500);
    fs.copyFileSync(req.outFile, dest);
    await mediaService.importLocalMedia(pid, dest, { targetName: name });
    // a mídia nova aparece na biblioteca com nome de gente, ao lado da original
    label(pid, name, clip, info);
    return { mediaName: name, cached: false, result: out, ...p };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/** Remove o fundo do clipe (ou devolve o original, se ele já estiver sem fundo). */
async function toggle(pid, clipId, { client = 'editor', onProgress } = {}) {
  const { timelineEngine } = require('../index');
  const tl = timelineEngine.getTimeline(pid);
  const clip = (tl.clips || []).find(c => c.id === clipId);
  if (!clip) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${clipId}`, 404);
  if (clip.cutoutOf) {
    const co = clip.cutoutOf;
    const inPoint = isImage(clip) ? 0 : r3(Number(clip.inPoint || 0) + Number(co.srcStart || 0));
    timelineEngine.applyOperations(pid, [{ type: 'replaceClipSource', clipId, mediaName: co.mediaName, inPoint, cutoutOf: null, ...(co.mediaDuration ? { mediaDuration: co.mediaDuration } : {}) }], { client, summary: 'Fundo original' });
    return { cutout: false, clipId, mediaName: co.mediaName };
  }
  const r = await render(pid, clip, { onProgress });
  const inPoint = r.image ? 0 : r3(Math.max(0, Number(clip.inPoint || 0) - r.srcStart));
  const fresh = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  if (!fresh || fresh.mediaName !== clip.mediaName) fail('CLIP_CHANGED', 'O clipe mudou enquanto o fundo era removido. Tente de novo.', 409);
  timelineEngine.applyOperations(pid, [{
    type: 'replaceClipSource', clipId, mediaName: r.mediaName, inPoint, ...(r.image ? {} : { mediaDuration: r3(r.srcEnd - r.srcStart) }),
    cutoutOf: { mediaName: clip.mediaName, srcStart: r.srcStart, mediaDuration: clip.mediaDuration }
  }], { client, summary: 'Fundo removido' });
  return { cutout: true, clipId, mediaName: r.mediaName, cached: r.cached, ...(r.result ? { coverage: r.result.coverage, seconds: r.result.timings?.totalSeconds ?? r.result.seconds } : {}) };
}

/** Em segundo plano, com progresso (interface e MCP). */
function start(pid, clipId, opts = {}) {
  const key = `${pid}|${clipId}`;
  const cur = jobs.get(key);
  if (cur?.state === 'running') return status(pid, clipId);
  const { timelineEngine } = require('../index');
  const clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  if (!clip) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${clipId}`, 404);
  if (!clip.cutoutOf) { plan(pid, clip); require('../addons').addonPath('cutout', 'isnet-general-use.onnx'); }
  const job = { state: 'running', progress: 0, result: null, error: null, startedAt: Date.now(), estimate: clip.cutoutOf ? 0 : estimate(plan(pid, clip)) };
  jobs.set(key, job);
  job.promise = toggle(pid, clipId, { ...opts, onProgress: p => { job.progress = p; } })
    .then(r => { job.state = 'done'; job.progress = 1; job.result = r; })
    .catch(e => { job.state = 'failed'; job.error = { code: e.code || 'CUTOUT_FAILED', message: e.message }; });
  return status(pid, clipId);
}

function status(pid, clipId) {
  const j = jobs.get(`${pid}|${clipId}`);
  if (!j) return { state: 'idle', clipId };
  return { state: j.state, clipId, progress: Math.round(j.progress * 1000) / 1000, estimateSeconds: j.estimate, elapsedSeconds: Math.round((Date.now() - j.startedAt) / 1000), result: j.result, error: j.error };
}

async function wait(pid, clipId) { await jobs.get(`${pid}|${clipId}`)?.promise; return status(pid, clipId); }

module.exports = { cutoutService: { start, status, wait, toggle, render, plan, estimate }, cutoutName, CUTOUT_VERSION: VERSION };
