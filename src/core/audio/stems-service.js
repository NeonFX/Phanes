'use strict';
/**
 * Separar voz e música (recurso opcional "stems"): a mídia inteira passa pelo MDX-Net (stems_worker.py) e
 * vira duas mídias novas do projeto, visíveis na biblioteca:
 *   <base>-voz-<k>.m4a          a voz (ou o canto)
 *   <base>-instrumental-<k>.m4a o resto (música, ambiente); voz + instrumental = original
 * O arquivo é separado inteiro (não só o trecho do clipe), então o tempo bate com a origem e os cortes do
 * clipe continuam valendo. O resultado fica em cache pela impressão da origem.
 *
 * No clipe (applyStems):
 *   keep=voice | music  o som do clipe passa a ser só aquele stem (clip.stemOf guarda a origem; "original"
 *                       volta). Em vídeo, o áudio do clipe é silenciado e o stem entra numa faixa de áudio.
 *   keep=both           voz e instrumental em clipes de áudio separados, com o mesmo tempo do clipe.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const addons = require('../addons');

const VERSION = 'stems/1';
const MAX_SECONDS = 30 * 60;
const AUDIO_RE = /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i;
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };

function ffmpegPath() {
  const r = require('../../integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) fail('FFMPEG_MISSING', 'FFmpeg não encontrado', 500);
  return p;
}

function run(cmd, args, { onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let err = '', buf = '', last = null;
    child.stderr.on('data', d => { err = (err + d).slice(-6000); });
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { last = JSON.parse(line); onLine?.(last); } catch {}
      }
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) return resolve(last);
      reject(new Error(last?.error || `Falhou (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

function names(mediaName, file) {
  const st = fs.statSync(file);
  const key = crypto.createHash('sha1').update(`${VERSION}|${mediaName}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 8);
  const base = path.parse(mediaName).name.replace(/-(voz|instrumental)-[a-f0-9]{8}$/, '').slice(0, 80);
  return { voice: `${base}-voz-${key}.m4a`, music: `${base}-instrumental-${key}.m4a`, key };
}

const jobs = new Map(); // `${pid}|${mediaName}` → { state, progress, result, error, promise }

async function separate(pid, mediaName, { onProgress } = {}) {
  const { storage } = require('../storage');
  const { mediaService } = require('../index');
  const raw = storage.projectPaths(pid).raw;
  const src = path.join(raw, path.basename(mediaName));
  if (!fs.existsSync(src)) fail('MEDIA_NOT_FOUND', `Mídia não encontrada: ${mediaName}`, 404);
  const info = mediaService.lookupMediaSync(pid, mediaName) || {};
  if (info.audio === false) fail('NO_AUDIO', 'Esta mídia não tem som para separar.');
  if (Number(info.duration) > MAX_SECONDS) fail('STEMS_TOO_LONG', `Mídia longa demais para separar (máximo ${MAX_SECONDS / 60} min).`);
  const model = addons.addonPath('stems', 'Kim_Vocal_2.onnx');
  const n = names(mediaName, src);
  const out = { voice: n.voice, music: n.music };
  const have = k => fs.existsSync(path.join(raw, out[k])) && fs.statSync(path.join(raw, out[k])).size > 0;
  const display = path.parse(info.displayName || mediaName).name;
  const register = async () => {
    for (const k of ['voice', 'music']) {
      if (!mediaService.lookupMediaSync(pid, out[k])) await mediaService.importLocalMedia(pid, path.join(raw, out[k]), { targetName: out[k] });
    }
    const index = mediaService.loadIndex(pid);
    for (const [k, label] of [['voice', 'Voz'], ['music', 'Instrumental']]) {
      if (index[out[k]]) Object.assign(index[out[k]], { displayName: `${label} · ${display}`.slice(0, 100), stemOf: { mediaName, part: k } });
    }
    mediaService.saveIndex(pid, index);
  };
  if (have('voice') && have('music')) { await register(); return { ...out, cached: true }; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-stems-'));
  try {
    const ff = ffmpegPath();
    const mix = path.join(tmp, 'mix.f32'), v = path.join(tmp, 'v.f32'), m = path.join(tmp, 'm.f32');
    await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vn', '-map', '0:a:0', '-ac', '2', '-ar', '44100', '-f', 'f32le', mix]);
    onProgress?.(0.03);
    const worker = path.resolve(__dirname, '..', '..', 'addons', 'stems_worker.py');
    const res = await run(addons.addonPython(), [worker, model, mix, v, m, '2'], { onLine: l => { if (l.progress != null) onProgress?.(0.05 + l.progress * 0.88); } });
    if (!res?.done) fail('STEMS_FAILED', 'A separação não terminou.', 500);
    for (const [k, f] of [['voice', v], ['music', m]]) {
      await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'f32le', '-ar', '44100', '-ac', '2', '-i', f, '-c:a', 'aac', '-b:a', '256k', path.join(raw, out[k])]);
    }
    onProgress?.(0.98);
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
  await register();
  return { ...out, cached: false };
}

/** Inicia (ou reaproveita) a separação de uma mídia em segundo plano. */
function start(pid, mediaName) {
  const key = `${pid}|${mediaName}`;
  const cur = jobs.get(key);
  if (cur?.state === 'running') return publicJob(key, cur);
  addons.addonPath('stems'); // erro claro (412) se o recurso não estiver instalado
  const job = { state: 'running', progress: 0, result: null, error: null, mediaName, startedAt: Date.now() };
  jobs.set(key, job);
  job.promise = separate(pid, mediaName, { onProgress: p => { job.progress = r3(p); } })
    .then(r => { Object.assign(job, { state: 'done', progress: 1, result: r }); return r; })
    .catch(e => { Object.assign(job, { state: 'failed', error: { code: e.code || 'STEMS_FAILED', message: e.message } }); throw e; });
  job.promise.catch(() => {});
  return publicJob(key, job);
}

function publicJob(key, j) {
  return { mediaName: j.mediaName, state: j.state, progress: j.progress, result: j.result, error: j.error, seconds: r3((Date.now() - j.startedAt) / 1000) };
}

function status(pid, mediaName) {
  const key = `${pid}|${mediaName}`;
  const j = jobs.get(key);
  return j ? publicJob(key, j) : { mediaName, state: 'idle' };
}

async function wait(pid, mediaName) {
  const j = jobs.get(`${pid}|${mediaName}`);
  if (j?.promise) await j.promise;
  return status(pid, mediaName);
}

/** Aplica os stems a um clipe (ver o cabeçalho). keep=original volta ao som de antes. */
async function applyStems(pid, clipId, { keep = 'voice', client = 'editor' } = {}) {
  const { timelineEngine } = require('../index');
  const tl = timelineEngine.getTimeline(pid);
  const clip = (tl.clips || []).find(c => c.id === clipId);
  if (!clip) fail('CLIP_NOT_FOUND', `Clipe não encontrado: ${clipId}`, 404);
  if (!clip.mediaName || clip.mediaKind === 'image' || clip.freeze) fail('NO_AUDIO', 'Só clipes com som podem ser separados.');
  if (keep === 'original') {
    if (!clip.stemOf) fail('NOT_SEPARATED', 'Este clipe já toca o som original.');
    timelineEngine.applyOperations(pid, [{ type: 'replaceClipSource', clipId, mediaName: clip.stemOf.mediaName, inPoint: clip.inPoint, stemOf: null }], { client, summary: 'Som original' });
    return { keep, clipId };
  }
  if (!['voice', 'music', 'both'].includes(keep)) fail('INVALID_ARGUMENT', 'keep deve ser voice, music, both ou original.');
  const source = clip.stemOf?.mediaName || clip.mediaName;
  const r = await separate(pid, source);
  const isAudio = clip.type === 'audio' || clip.mediaKind === 'audio' || AUDIO_RE.test(clip.mediaName);
  const stemClip = (part, trackHint) => ({
    type: 'addMedia', mediaName: r[part], trackId: trackHint, start: clip.start, duration: clip.duration, inPoint: clip.inPoint || 0, speed: clip.speed || 1,
    label: `${part === 'voice' ? 'Voz' : 'Instrumental'} · ${clip.label || clip.mediaName}`.slice(0, 100),
    audio: { volume: clip.audio?.volume ?? 1, fadeIn: clip.audio?.fadeIn || 0, fadeOut: clip.audio?.fadeOut || 0 }, stemOf: { mediaName: source, part }
  });
  const ops = [];
  const used = new Set();
  const track = () => {
    let t = freeAudioTrack(tl, clip, used);
    if (!t) { t = `a${crypto.randomBytes(3).toString('hex')}`; ops.push({ type: 'addTrack', trackId: t, kind: 'audio', name: 'Stems' }); }
    used.add(t);
    return t;
  };
  if (isAudio) {
    const first = keep === 'music' ? 'music' : 'voice';
    ops.push({ type: 'replaceClipSource', clipId, mediaName: r[first], inPoint: clip.inPoint || 0, stemOf: { mediaName: source, part: first } });
    if (keep === 'both') ops.push(stemClip('music', track()));
  } else {
    ops.push({ type: 'setAudio', clipId, muted: true });
    for (const p of keep === 'both' ? ['voice', 'music'] : [keep]) ops.push(stemClip(p, track()));
  }
  timelineEngine.applyOperations(pid, ops, { client, summary: keep === 'voice' ? 'Só a voz' : keep === 'music' ? 'Só a música' : 'Voz e música separadas' });
  return { keep, clipId, ...r };
}

/** Faixa de áudio livre no intervalo do clipe (undefined = o motor cria uma nova). */
function freeAudioTrack(tl, clip, skip = new Set()) {
  const end = clip.start + clip.duration;
  const t = (tl.tracks || []).filter(x => x.type === 'audio' && !x.locked && x.id !== clip.trackId && !skip.has(x.id))
    .sort((a, b) => a.index - b.index)
    .find(x => !(tl.clips || []).some(c => c.trackId === x.id && c.start < end - 1e-3 && c.start + c.duration > clip.start + 1e-3));
  return t?.id;
}

module.exports = { stemsService: { start, status, wait, separate, applyStems, names }, STEMS_VERSION: VERSION };
