'use strict';
/**
 * Dois tratamentos de imagem que viram mídia nova por trás do clipe (o mesmo caminho de tocar ao contrário:
 * preview, proxy, forma de onda e exportação funcionam sem caso especial, e desfazer volta à mídia original).
 *
 * 1. Limpeza de imagem (clip.cleanedFrom): ruído (hqdn3d), tremulação de luz (deflicker) e faixas de cor em
 *    degradês (deband). O arquivo cobre o trecho usado mais uma sobra de cada lado, para a borda do clipe ainda
 *    poder ser esticada um pouco. Ruído: 1 leve (hqdn3d), 2 e 3 por semelhança entre regiões (nlmeans). clip.cleanedFrom = { mediaName, inPoint (onde o arquivo limpo começa na
 *    original), span, denoise 0–3, deflicker, deband }.
 *
 * 2. Câmera lenta suave (clip.smoothFrom): um clipe em velocidade menor que 1 repete quadros; aqui os quadros do
 *    meio são calculados pelo movimento (minterpolate) e o clipe passa a tocar o arquivo novo em velocidade 1, com a
 *    mesma duração na timeline. clip.smoothFrom = { mediaName, inPoint, span, speed }.
 *
 * Ordem: a limpeza vem antes do movimento suave, e os dois vêm antes de inverter, remover fundo ou separar voz.
 * Mexer num tratamento com outro posterior ligado é recusado com a instrução do que desligar.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const HANDLE = 2;                 // sobra de cada lado no arquivo limpo (s)
const MAX_CLEAN = 20 * 60;        // trecho máximo da limpeza (s)
const MAX_SMOOTH = 120;           // duração máxima do resultado em câmera lenta (s): o cálculo é lento
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|svg)$/i;
const AUDIO_RE = /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i;
// forças medidas contra a imagem sem ruído (PSNR): a leve é rápida; média e forte usam nlmeans, bem mais lento
// (cerca de 10 quadros/s em 1080p) e bem mais eficaz em ruído de câmera
const DENOISE = { 1: 'hqdn3d=4:3:6:4.5', 2: 'nlmeans=s=5:p=5:r=5', 3: 'hqdn3d=10:8:20:14,nlmeans=s=6:p=5:r=7' };
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message) => Object.assign(new Error(message), { code, status: 400 });
const cancelled = () => Object.assign(new Error('Cancelado'), { code: 'CANCELLED', status: 409 });

function ffmpeg() {
  const r = require('../../integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) throw Object.assign(new Error('FFmpeg não encontrado'), { code: 'FFMPEG_MISSING' });
  return p;
}

/** Roda o FFmpeg; onProgress recebe 0..1 pelo tempo de saída já escrito (total em segundos). */
function run(args, { total, onProgress, ctl } = {}) {
  return new Promise((resolve, reject) => {
    if (ctl?.cancelled) return reject(cancelled());
    const child = spawn(ffmpeg(), ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', ...(onProgress && total ? ['-progress', 'pipe:1'] : []), ...args], { windowsHide: true });
    let err = '';
    if (ctl) ctl.child = child;
    child.stdout.on('data', d => {
      const m = /out_time_us=(\d+)/.exec(String(d));
      if (m && onProgress && total) onProgress(Math.max(0, Math.min(1, Number(m[1]) / 1e6 / total)));
    });
    child.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    child.on('error', reject);
    child.on('close', code => {
      if (ctl) ctl.child = null;
      if (ctl?.cancelled) return reject(cancelled());
      code === 0 ? resolve() : reject(new Error(`FFmpeg falhou (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

/** Opções de limpeza normalizadas; null quando nada está ligado. */
function cleanSpec(o = {}) {
  const denoise = Math.max(0, Math.min(3, Math.round(Number(o.denoise) || 0)));
  const spec = { denoise, deflicker: o.deflicker === true, deband: o.deband === true };
  return spec.denoise || spec.deflicker || spec.deband ? spec : null;
}

/** Cadeia de filtros da limpeza: a luz primeiro (o ruído atrapalha menos a média do quadro que o contrário), depois ruído, depois degradês. */
function cleanFilters(spec) {
  const f = [];
  if (spec.deflicker) f.push('deflicker=size=7:mode=am');
  if (spec.denoise) f.push(DENOISE[spec.denoise]);
  if (spec.deband) f.push('deband=1thr=0.03:2thr=0.03:3thr=0.03:range=20:blur=1', 'noise=alls=1:allf=t');
  return f.join(',');
}

function derivedName(mediaName, tag, key) {
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 8);
  const base = path.parse(mediaName).name.replace(/-(limpo|suave|invertido)-[a-f0-9]{8}$/, '').slice(0, 80);
  return `${base}-${tag}-${hash}.mp4`;
}

function context(projectId, clipId) {
  const { timelineEngine, mediaService } = require('../index');
  const { storage } = require('../storage');
  const tl = timelineEngine.getTimeline(projectId);
  const clip = (tl.clips || []).find(c => c.id === clipId);
  if (!clip) throw Object.assign(new Error(`Clipe não encontrado: ${clipId}`), { code: 'CLIP_NOT_FOUND', status: 404 });
  const raw = storage.projectPaths(projectId).raw;
  return { timelineEngine, mediaService, tl, clip, raw };
}

function assertVideo(clip, what) {
  if (!clip.mediaName || IMAGE_RE.test(clip.mediaName) || AUDIO_RE.test(clip.mediaName) || clip.mediaKind === 'image') throw fail('INVALID_ARGUMENT', `${what} vale só para clipes de vídeo.`);
  if (clip.compound || clip.multicam) throw fail('INVALID_ARGUMENT', `${what} não se aplica a clipe composto ou multicam: use nos clipes de dentro.`);
  if (clip.freeze) throw fail('INVALID_ARGUMENT', 'Quadro congelado não tem movimento para tratar.');
  const later = clip.reversedFrom ? 'tocar ao contrário' : clip.cutoutOf ? 'remover fundo' : clip.stemOf ? 'separar voz e música' : null;
  if (later) throw fail('DERIVE_ORDER', `Desligue "${later}" neste clipe antes de mexer em ${what.toLowerCase()}.`);
}

async function register(mediaService, projectId, dest, name) {
  if (!mediaService.lookupMediaSync(projectId, name)) await mediaService.importLocalMedia(projectId, dest, { targetName: name });
}

/** Grava num temporário e só então move para o destino: um arquivo pela metade nunca vira cache. */
async function render(dest, args, progress) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-derive-'));
  try {
    const out = path.join(tmp, 'out.mp4');
    await run([...args, '-movflags', '+faststart', out], progress);
    fs.copyFileSync(out, dest);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Liga, troca ou desliga a limpeza de imagem do clipe. opts: { denoise 0–3, deflicker, deband } (tudo desligado
 * = voltar à mídia original). Uma operação na timeline, desfazível.
 */
async function cleanImage(projectId, clipId, opts = {}, { client = 'editor', onProgress, ctl } = {}) {
  const { timelineEngine, mediaService, clip, raw } = context(projectId, clipId);
  assertVideo(clip, 'Limpeza de imagem');
  if (clip.smoothFrom) throw fail('DERIVE_ORDER', 'Desligue o movimento suave deste clipe antes de mexer na limpeza de imagem (a limpeza vem primeiro).');
  const C = require('../../engine/compositor');
  const spec = cleanSpec(opts);
  const cur = clip.cleanedFrom || null;
  if (!spec && !cur) return { cleaned: false, changed: false, mediaName: clip.mediaName };
  // o trecho na mídia original, mesmo que o clipe já esteja limpo e tenha sido cortado depois
  const origin = cur ? cur.mediaName : clip.mediaName;
  const inOrig = r3((cur ? Number(cur.inPoint) : 0) + Number(clip.inPoint || 0));
  const span = C.sourceSpan(clip);
  if (!spec) {
    timelineEngine.applyOperations(projectId, [{ type: 'replaceClipSource', clipId, mediaName: origin, inPoint: inOrig, cleanedFrom: null, ...(cur.mediaDuration ? { mediaDuration: cur.mediaDuration } : {}) }], { client, summary: 'Tirar a limpeza de imagem', expectedRevision: opts.expectedRevision });
    return { cleaned: false, changed: true, mediaName: origin };
  }
  if (cur && cur.denoise === spec.denoise && Boolean(cur.deflicker) === spec.deflicker && Boolean(cur.deband) === spec.deband) return { cleaned: true, changed: false, mediaName: clip.mediaName, ...spec };
  if (span > MAX_CLEAN) throw fail('INVALID_ARGUMENT', `Trecho longo demais para limpar (${Math.round(span)} s; máximo ${MAX_CLEAN / 60} min). Corte o clipe antes.`);
  const info = mediaService.lookupMediaSync(projectId, origin) || {};
  const src = path.join(raw, path.basename(origin));
  if (!fs.existsSync(src)) throw fail('MEDIA_NOT_FOUND', `Mídia não encontrada: ${origin}`);
  const total = Number(info.duration) > 0 ? Number(info.duration) : inOrig + span;
  const h0 = r3(Math.max(0, inOrig - HANDLE)), h1 = r3(Math.min(total, inOrig + span + HANDLE));
  const name = derivedName(origin, 'limpo', `${origin}|${h0}|${h1}|${spec.denoise}|${spec.deflicker}|${spec.deband}|v2`);
  const dest = path.join(raw, name);
  let cached = true;
  if (!fs.existsSync(dest) || !fs.statSync(dest).size) {
    cached = false;
    const args = ['-ss', String(h0), '-t', String(r3(h1 - h0)), '-i', src, '-map', '0:v:0', '-vf', cleanFilters(spec), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-pix_fmt', 'yuv420p'];
    if (info.audio !== false) args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', '256k');
    await render(dest, args, { total: h1 - h0, onProgress, ctl });
  }
  await register(mediaService, projectId, dest, name);
  const made = mediaService.lookupMediaSync(projectId, name) || {};
  const prevDuration = cur ? cur.mediaDuration : (Number(clip.mediaDuration) > 0 ? Number(clip.mediaDuration) : undefined);
  timelineEngine.applyOperations(projectId, [{
    type: 'replaceClipSource', clipId, mediaName: name, inPoint: r3(inOrig - h0), ...(Number(made.duration) > 0 ? { mediaDuration: r3(Number(made.duration)) } : {}),
    cleanedFrom: { mediaName: origin, inPoint: h0, span: r3(h1 - h0), ...spec, ...(prevDuration ? { mediaDuration: prevDuration } : {}) }
  }], { client, summary: 'Limpeza de imagem', expectedRevision: opts.expectedRevision });
  return { cleaned: true, changed: true, cached, mediaName: name, ...spec };
}

/** atempo aceita 0,5 a 2 por estágio: encadeia para velocidades menores. */
function tempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s < 0.5 - 1e-9) { parts.push('atempo=0.5'); s /= 0.5; }
  parts.push(`atempo=${r3(s)}`);
  return parts.join(',');
}

/**
 * Liga ou desliga a câmera lenta suave. Ligar exige velocidade constante menor que 1. opts.on (padrão: alterna).
 */
async function smoothSlow(projectId, clipId, opts = {}, { client = 'editor', onProgress, ctl } = {}) {
  const { timelineEngine, mediaService, tl, clip, raw } = context(projectId, clipId);
  assertVideo(clip, 'Movimento suave');
  const cur = clip.smoothFrom || null;
  const want = opts.on === undefined ? !cur : opts.on === true;
  if (want === Boolean(cur)) return { smooth: want, changed: false, mediaName: clip.mediaName };
  if (!want) {
    // se a velocidade do clipe suave foi mexida depois, ela se soma à original
    const base = Number(cur.speed) || 1, speed = Math.max(0.1, Math.min(8, r3(base * (Number(clip.speed) || 1))));
    const inPoint = r3(Number(cur.inPoint) + Number(clip.inPoint || 0) * base);
    timelineEngine.applyOperations(projectId, [{ type: 'replaceClipSource', clipId, mediaName: cur.mediaName, inPoint, smoothFrom: null, speed, ...(cur.mediaDuration ? { mediaDuration: cur.mediaDuration } : {}) }], { client, summary: 'Tirar o movimento suave', expectedRevision: opts.expectedRevision });
    return { smooth: false, changed: true, mediaName: cur.mediaName, speed };
  }
  const speed = Number(clip.speed) || 1;
  if (clip.speedRamp) throw fail('INVALID_ARGUMENT', 'O movimento suave vale para velocidade constante: tire a rampa ou use um trecho sem rampa.');
  if (!(speed < 0.999)) throw fail('INVALID_ARGUMENT', 'O movimento suave é para câmera lenta: reduza a velocidade do clipe (por exemplo 0,5x) antes.');
  const duration = Number(clip.duration);
  if (duration > MAX_SMOOTH) throw fail('INVALID_ARGUMENT', `Trecho longo demais para o movimento suave (${Math.round(duration)} s na timeline; máximo ${MAX_SMOOTH} s). Corte o clipe antes.`);
  const inPoint = Number(clip.inPoint || 0), span = r3(duration * speed);
  const info = mediaService.lookupMediaSync(projectId, clip.mediaName) || {};
  const src = path.join(raw, path.basename(clip.mediaName));
  if (!fs.existsSync(src)) throw fail('MEDIA_NOT_FOUND', `Mídia não encontrada: ${clip.mediaName}`);
  const fps = Math.max(12, Math.min(60, Number(tl.settings?.fps) || 30));
  const mode = opts.mode === 'blend' ? 'blend' : 'optical';
  const name = derivedName(clip.mediaName, 'suave', `${clip.mediaName}|${r3(inPoint)}|${span}|${r3(speed)}|${fps}|${mode}|v2`);
  const dest = path.join(raw, name);
  let cached = true;
  if (!fs.existsSync(dest) || !fs.statSync(dest).size) {
    cached = false;
    const interp = mode === 'blend'
      ? `minterpolate=fps=${fps}:mi_mode=blend`
      : `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`;
    const vf = `setpts=PTS/${r3(speed)},${interp}`;
    const args = ['-ss', String(r3(inPoint)), '-t', String(span), '-i', src, '-map', '0:v:0', '-vf', vf, '-t', String(r3(duration)), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-pix_fmt', 'yuv420p'];
    if (info.audio !== false) args.push('-map', '0:a:0?', '-af', tempoChain(speed), '-c:a', 'aac', '-b:a', '256k');
    await render(dest, args, { total: duration, onProgress, ctl });
  }
  await register(mediaService, projectId, dest, name);
  const made = mediaService.lookupMediaSync(projectId, name) || {};
  timelineEngine.applyOperations(projectId, [{
    type: 'replaceClipSource', clipId, mediaName: name, inPoint: 0, speed: 1, ...(Number(made.duration) > 0 ? { mediaDuration: r3(Number(made.duration)) } : {}),
    smoothFrom: { mediaName: clip.mediaName, inPoint: r3(inPoint), span, speed: r3(speed), mode, ...(Number(clip.mediaDuration) > 0 ? { mediaDuration: Number(clip.mediaDuration) } : {}) }
  }], { client, summary: mode === 'blend' ? 'Mesclar quadros na câmera lenta' : 'Fluxo óptico na câmera lenta', expectedRevision: opts.expectedRevision });
  return { smooth: true, changed: true, cached, mediaName: name, speed: r3(speed), fps, mode };
}

/* ---- em segundo plano, com progresso e cancelar (interface). Uma tarefa por clipe. ---- */
const jobs = new Map(); // `${pid}|${clipId}` → tarefa

/** kind: 'clean' | 'smooth'. Erros de validação aparecem no estado 'failed' da tarefa. */
function start(projectId, clipId, kind, opts = {}, { client = 'editor' } = {}) {
  const key = `${projectId}|${clipId}`;
  const cur = jobs.get(key);
  if (cur?.state === 'running') return status(projectId, clipId);
  const ctl = { cancelled: false, child: null };
  const job = { state: 'running', kind, progress: 0, result: null, error: null, startedAt: Date.now(), ctl };
  jobs.set(key, job);
  const ctx = { client, ctl, onProgress: p => { job.progress = p; } };
  job.promise = Promise.resolve().then(() => kind === 'smooth' ? smoothSlow(projectId, clipId, opts, ctx) : cleanImage(projectId, clipId, opts, ctx))
    .then(r => { job.state = 'done'; job.progress = 1; job.result = r; })
    .catch(e => { job.state = e.code === 'CANCELLED' ? 'cancelled' : 'failed'; job.error = { code: e.code || 'DERIVE_FAILED', message: e.message }; });
  return status(projectId, clipId);
}

function status(projectId, clipId) {
  const j = jobs.get(`${projectId}|${clipId}`);
  if (!j) return { state: 'idle', clipId };
  const elapsed = (Date.now() - j.startedAt) / 1000;
  // tempo restante pelo ritmo até aqui; só depois de um começo mensurável
  const remaining = j.state === 'running' && j.progress > 0.03 && elapsed > 1.5 ? Math.round(elapsed * (1 - j.progress) / j.progress) : null;
  return { state: j.state, kind: j.kind, clipId, progress: Math.round(j.progress * 1000) / 1000, elapsedSeconds: Math.round(elapsed), remainingSeconds: remaining, result: j.result, error: j.error };
}

/** Para a tarefa do clipe: o FFmpeg é encerrado, o arquivo pela metade é descartado e a timeline não muda. */
function cancel(projectId, clipId) {
  const j = jobs.get(`${projectId}|${clipId}`);
  if (!j || j.state !== 'running') return status(projectId, clipId);
  j.ctl.cancelled = true;
  try { j.ctl.child?.kill(); } catch {}
  return status(projectId, clipId);
}

async function wait(projectId, clipId) { await jobs.get(`${projectId}|${clipId}`)?.promise; return status(projectId, clipId); }

module.exports = { cleanImage, smoothSlow, start, status, cancel, wait, cleanSpec, cleanFilters, tempoChain, HANDLE, MAX_CLEAN, MAX_SMOOTH };
