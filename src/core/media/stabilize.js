'use strict';
/**
 * Estabilização de imagem (clip.video.stabilize), não destrutiva.
 *
 * Câmera na mão treme; o espectador sente a tremida antes de entender o quadro. A correção usa o vid.stab do FFmpeg
 * em duas passadas (detectar o movimento entre quadros → suavizar o caminho da câmera e compensar), com o deshake
 * como reserva quando a compilação do FFmpeg não traz o vid.stab. Como nenhum dos dois existe no navegador, o
 * resultado é um ARQUIVO DERIVADO, como a limpeza de áudio: o preview toca esse arquivo e a exportação decodifica o
 * mesmo arquivo — os dois lados veem exatamente os mesmos quadros.
 *
 * O derivado cobre só o trecho da mídia que o clipe usa (com 1 s de folga para a suavização e arredondado em
 * passos de 2 s, para que um ajuste fino de corte não refaça tudo): estabilizar 10 s de uma gravação de 1 h não
 * pode custar a gravação inteira. O derivado começa em `offset` segundos da mídia original; quem lê subtrai.
 *
 * measureShake dá a evidência para o agente decidir: quanto a câmera treme (desvio do caminho em relação ao
 * caminho suavizado, em % da largura do quadro) e quanto ela anda de propósito (panorâmica, em % por segundo).
 *
 * Modos: smooth (suaviza o caminho e mantém o movimento intencional) e tripod (trava o quadro no primeiro, como
 * tripé — para plano parado tremido). Bordas: static (um zoom só para o clipe inteiro, sem borda preta),
 * adaptive (o zoom varia com a correção; corta menos) e none (sem zoom; a borda aparece em preto).
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const VERSION = 1;
const MODES = ['smooth', 'tripod'];
const ZOOMS = ['static', 'adaptive', 'none'];
const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = (v, d) => (Number.isFinite(+v) && v !== null && v !== '' ? +v : d);
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;

/** Normaliza o que vem do inspetor ou do agente. null/false desliga; true liga com o padrão. */
function normalize(v) {
  if (v === null || v === false) return null;
  if (v === true) v = {};
  if (!v || typeof v !== 'object') return null;
  if (v.enabled === false) return { enabled: false };
  const out = {
    enabled: true,
    mode: MODES.includes(v.mode) ? v.mode : 'smooth',
    strength: r2(clamp(fin(v.strength, 0.6), 0, 1)),
    zoom: ZOOMS.includes(v.zoom) ? v.zoom : 'static'
  };
  if (v.measured && typeof v.measured === 'object') {
    const m = v.measured;
    out.measured = Object.fromEntries(['shakePct', 'panPctPerSec'].filter(k => Number.isFinite(+m[k])).map(k => [k, r2(+m[k])]));
  }
  return out;
}
const active = spec => Boolean(spec && spec.enabled !== false);

/* ── FFmpeg ─────────────────────────────────────────────────────────────────────────────── */

const caps = () => require('../../integrations/tool-locator').getToolCapabilities();
function run(args, { cwd = undefined, signal = null, onLine = null, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(caps().ffmpeg.path, args, { windowsHide: true, cwd });
    let err = '', out = '', size = 0, buf = '';
    const kill = () => { try { p.kill('SIGKILL'); } catch {} };
    signal?.addEventListener?.('abort', kill, { once: true });
    p.stdout.on('data', d => {
      const s = d.toString('utf8');
      if (size < maxBuffer) { out += s; size += s.length; }
      if (onLine) { buf += s; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); } }
    });
    p.stderr.on('data', d => { err = (err + d).slice(-1200); });
    p.on('error', reject);
    p.on('close', code => {
      signal?.removeEventListener?.('abort', kill);
      if (signal?.aborted) return reject(new Error('Cancelado'));
      code === 0 ? resolve(out) : reject(new Error(`FFmpeg: ${err.trim().split('\n').slice(-2).join(' ') || code}`));
    });
  });
}

let filterSet = null;
async function filters() {
  if (filterSet) return filterSet;
  try {
    const out = await run(['-hide_banner', '-filters']);
    filterSet = { vidstab: /\bvidstabdetect\b/.test(out) && /\bvidstabtransform\b/.test(out), deshake: /\bdeshake\b/.test(out) };
  } catch { filterSet = { vidstab: false, deshake: false }; }
  return filterSet;
}

/* ── medida da tremida (evidência) ──────────────────────────────────────────────────────── */

/** Movimento por quadro (mediana dos vetores locais do vid.stab), em pixels da análise. */
function parseTrf(text) {
  const frames = [];
  const LM = /\(LM (-?\d+) (-?\d+) (\d+) (\d+) (\d+) ([\d.]+) ([\d.]+)\)/g;
  for (const line of text.split('\n')) {
    if (!line.startsWith('Frame ')) continue;
    const xs = [], ys = [];
    let m;
    LM.lastIndex = 0;
    while ((m = LM.exec(line))) { xs.push(+m[1]); ys.push(+m[2]); }
    if (!xs.length) { frames.push(null); continue; }
    const med = a => { a.sort((p, q) => p - q); const h = a.length >> 1; return a.length % 2 ? a[h] : (a[h - 1] + a[h]) / 2; };
    frames.push({ dx: med(xs), dy: med(ys), n: xs.length });
  }
  return frames;
}

/**
 * Tremida de um trecho de vídeo. Caminho da câmera = soma dos movimentos por quadro; tremida = distância desse
 * caminho ao caminho suavizado (média móvel de 0,5 s), em % da largura analisada. Panorâmica = velocidade do caminho
 * suavizado. Também a tremida por segundo, para achar o trecho pior.
 */
async function measureShake(file, { start = 0, duration = null, signal = null } = {}) {
  const fx = await filters();
  if (!fx.vidstab) return { available: false, reason: 'O FFmpeg instalado não tem o vid.stab; a medida de tremida não está disponível.' };
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-shake-'));
  const AW = 480;
  try {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostats'];
    if (start > 0) args.push('-ss', start.toFixed(3));
    if (duration > 0) args.push('-t', duration.toFixed(3));
    args.push('-i', file, '-map', '0:v:0', '-an', '-vf', `scale=${AW}:-2,vidstabdetect=shakiness=6:accuracy=9:stepsize=6:mincontrast=0.2:fileformat=ascii:result=s.trf`, '-f', 'null', '-');
    await run(args, { cwd: dir, signal });
    const frames = parseTrf(await fsp.readFile(path.join(dir, 's.trf'), 'utf8'));
    return summarizeShake(frames, AW, duration);
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function summarizeShake(frames, AW, duration) {
  const n = frames.length;
  if (n < 6) return { available: true, frames: n, shakePct: 0, peakPct: 0, panPctPerSec: 0, perSecond: [], note: 'trecho curto demais para medir' };
  const fps = duration > 0 ? n / duration : 30;
  const px = [0], py = [0];
  let tracked = 0;
  for (let i = 1; i < n; i++) {
    const f = frames[i];
    if (f) tracked++;
    px.push(px[i - 1] + (f ? f.dx : 0)); py.push(py[i - 1] + (f ? f.dy : 0));
  }
  const w = Math.max(2, Math.round(fps * 0.25)); // meia janela: 0,5 s no total
  const sx = [], sy = [];
  for (let i = 0; i < n; i++) {
    // janela simétrica (encolhe nas pontas): uma panorâmica lisa fica igual à média dela mesma, sem falsa tremida
    const h = Math.min(w, i, n - 1 - i);
    let a = 0, b = 0, c = 0;
    for (let j = i - h; j <= i + h; j++) { a += px[j]; b += py[j]; c++; }
    sx.push(a / c); sy.push(b / c);
  }
  const dev = px.map((x, i) => Math.hypot(x - sx[i], py[i] - sy[i]));
  const rms = Math.sqrt(dev.reduce((s, d) => s + d * d, 0) / n);
  const sorted = [...dev].sort((a, b) => a - b);
  const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
  // panorâmica: velocidade do caminho médio de 1 s, só onde a janela cabe inteira (as pontas não inventam movimento)
  const w2 = Math.max(2, Math.round(fps * 0.5));
  // amostrado a cada meio segundo: o resíduo quadro a quadro da média (tremida rápida) não vira movimento
  let pan = 0, steps = 0, prev = null;
  for (let i = w2; i < n - w2; i += w2) {
    let a = 0, b = 0;
    for (let j = i - w2; j <= i + w2; j++) { a += px[j]; b += py[j]; }
    const cur = [a / (2 * w2 + 1), b / (2 * w2 + 1)];
    if (prev) { pan += Math.hypot(cur[0] - prev[0], cur[1] - prev[1]); steps += w2; }
    prev = cur;
  }
  if (!steps) { pan = Math.hypot(px[n - 1] - px[0], py[n - 1] - py[0]); steps = n - 1; }
  const perSecond = [];
  const per = Math.max(1, Math.round(fps));
  for (let i = 0; i < n && perSecond.length < 240; i += per) {
    const sl = dev.slice(i, i + per);
    perSecond.push(r2(Math.sqrt(sl.reduce((s, d) => s + d * d, 0) / sl.length) / AW * 100));
  }
  return {
    available: true, frames: n, trackedShare: r2(tracked / Math.max(1, n - 1)),
    shakePct: r2(rms / AW * 100), peakPct: r2(p95 / AW * 100),
    panPctPerSec: r2(pan / Math.max(1, steps) * fps / AW * 100),
    perSecond
  };
}

/** Leitura da medida para o agente (o agente decide; isto só traduz o número). */
function recommend(m) {
  if (!m?.available) return { stabilize: false, reasons: [m?.reason || 'sem medida'] };
  const reasons = [];
  if (m.trackedShare !== undefined && m.trackedShare < 0.5) reasons.push(`pouca textura rastreável (${Math.round(m.trackedShare * 100)}% dos quadros): a medida e a correção ficam menos confiáveis`);
  if (m.shakePct < 0.12) { reasons.push(`tremida de ${m.shakePct}% da largura: imperceptível`); return { stabilize: false, reasons }; }
  const strong = m.shakePct >= 0.45;
  const still = m.panPctPerSec < 0.5; // a medida por blocos subestima panorâmica lenta: tripé só com a câmera de fato parada
  reasons.push(`tremida de ${m.shakePct}% da largura (pico ${m.peakPct}%): ${strong ? 'forte, salta aos olhos' : 'leve, mas visível em tela grande e em zoom'}`);
  reasons.push(still ? `câmera quase parada (${m.panPctPerSec}%/s): o modo tripé trava o quadro` : `movimento intencional de ${m.panPctPerSec}%/s: suavizar mantém a panorâmica`);
  if (strong) reasons.push('correção forte corta mais da borda (o zoom estático cobre o pior quadro)');
  return { stabilize: true, mode: still ? 'tripod' : 'smooth', strength: strong ? 0.8 : 0.55, zoom: 'static', reasons };
}

/* ── arquivo estabilizado (derivado) ─────────────────────────────────────────────────────── */

const jobs = new Map(); // chave → { status, progress, promise, error }
let queue = Promise.resolve();

function cacheDir(projectId) {
  const d = path.join(require('../storage').storage.projectPaths(projectId).proxies, 'stabilized');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function mediaInfo(projectId, mediaName) {
  const ms = require('./media-service').mediaService;
  return { file: ms.resolveMediaFile(projectId, mediaName), info: ms.lookupMediaSync(projectId, mediaName) || {} };
}

/** Trecho da mídia que o clipe usa, com folga e arredondado em passos de 2 s. */
function sourceRange(clip, mediaDuration = 0) {
  const comp = require('../../engine/compositor');
  let lo = Infinity, hi = -Infinity;
  const d = Math.max(0, Number(clip.duration) || 0);
  for (let i = 0; i <= 64; i++) { const s = comp.sourceTime(clip, d * i / 64); if (Number.isFinite(s)) { lo = Math.min(lo, s); hi = Math.max(hi, s); } }
  if (!Number.isFinite(lo)) { lo = Number(clip.inPoint) || 0; hi = lo + d; }
  const start = Math.max(0, Math.floor((lo - 1) / 2) * 2);
  let end = Math.ceil((hi + 1) / 2) * 2;
  if (mediaDuration > 0) end = Math.min(end, Math.ceil(mediaDuration * 1000) / 1000);
  if (end - start < 0.5) end = start + 0.5;
  return { start, end };
}

function keyFor(projectId, clip, spec) {
  const { file, info } = mediaInfo(projectId, clip.mediaName);
  const st = fs.statSync(file);
  const range = sourceRange(clip, info.duration || 0);
  const s = normalize(spec);
  const key = crypto.createHash('sha1').update(JSON.stringify({ v: VERSION, m: clip.mediaName, s: st.size, t: Math.round(st.mtimeMs), mode: s.mode, k: s.strength, z: s.zoom, r: [range.start, range.end] })).digest('hex').slice(0, 16);
  return { key, range, file, info };
}
const fileFor = (projectId, mediaName, key) => path.join(cacheDir(projectId), `${path.basename(mediaName).replace(/[^\w.-]+/g, '_')}.${key}.mp4`);

function eligible(clip) {
  return Boolean(clip?.mediaName && !IMAGE_RE.test(clip.mediaName) && clip.type !== 'audio' && clip.type !== 'text' && clip.type !== 'caption' && !clip.compositionId && active(normalize(clip.video?.stabilize)));
}

/** Estado do derivado do clipe: off | missing | queued | rendering | ready | failed. */
function status(projectId, clip) {
  if (!eligible(clip)) return { status: 'off' };
  let k;
  try { k = keyFor(projectId, clip, clip.video.stabilize); } catch (err) { return { status: 'failed', error: String(err.message || err) }; }
  const file = fileFor(projectId, clip.mediaName, k.key);
  const base = { key: k.key, offset: k.range.start, end: k.range.end };
  if (fs.existsSync(file)) return { status: 'ready', file, ...base, method: jobs.get(k.key)?.method || null };
  const job = jobs.get(k.key);
  if (job) return { status: job.status, progress: job.progress, error: job.error || undefined, ...base };
  return { status: 'missing', ...base };
}

/** Derivado pronto agora (sem gerar): { file, offset } ou null. É o que render_frame e o preview usam. */
function readySync(projectId, clip) {
  const s = status(projectId, clip);
  return s.status === 'ready' ? { file: s.file, offset: s.offset, end: s.end } : null;
}

async function ensure(projectId, clip, { wait = false, signal = null } = {}) {
  const now = status(projectId, clip);
  if (now.status === 'ready' || now.status === 'off') return now;
  if (now.status === 'failed' && !jobs.get(now.key)) return now;
  let job = jobs.get(now.key);
  if (!job || job.status === 'failed') {
    job = { status: 'queued', progress: 0, error: null };
    jobs.set(now.key, job);
    const snapshot = JSON.parse(JSON.stringify(clip));
    const go = () => render(projectId, snapshot, now.key, job, signal);
    job.promise = (queue = queue.then(go, go));
  }
  if (!wait) return { status: job.status, key: now.key, progress: job.progress, offset: now.offset, end: now.end };
  await job.promise;
  return status(projectId, clip);
}

/**
 * Passada 2. optalgo=gauss explícito: o padrão do vid.stab 1.4 (opt, otimização L1 do caminho) gasta um orçamento de
 * zoom grande (≈1,7× num plano bem tremido, medido) e deixa mais tremida que o caminho gaussiano (≈1,3×, 10× menos
 * tremida que o original no mesmo plano). Suavização em segundos, convertida em quadros pela taxa da mídia.
 */
function transformArgs(spec, fps, width, tripod) {
  const s = normalize(spec);
  const smoothing = Math.round(clamp((0.25 + s.strength * 1.5) * fps, 3, 120));
  const optzoom = s.zoom === 'none' ? 0 : s.zoom === 'adaptive' ? 2 : 1;
  const maxshift = Math.round(Math.max(16, width * (0.03 + s.strength * 0.06)));
  return `vidstabtransform=input=t.trf:smoothing=${smoothing}:optalgo=gauss:optzoom=${optzoom}:zoomspeed=0.2:interpol=bicubic:crop=black:maxshift=${maxshift}:maxangle=${(0.02 + s.strength * 0.06).toFixed(3)}${tripod ? ':tripod=1' : ''}`;
}

async function render(projectId, clip, key, job, signal) {
  const { file, info } = mediaInfo(projectId, clip.mediaName);
  const range = sourceRange(clip, info.duration || 0);
  const out = fileFor(projectId, clip.mediaName, key);
  const tmp = `${out}.part`;
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-stab-'));
  const dur = range.end - range.start;
  const spec = normalize(clip.video.stabilize);
  const fps = Number(info.fps) > 0 ? Number(info.fps) : 30;
  const width = Number(info.width) || 1920;
  const gop = Math.max(6, Math.round(fps / 2)); // chave a cada 0,5 s: o preview busca rápido no derivado
  job.status = 'rendering';
  const progress = (from, span) => line => { const m = /^out_time_us=(\d+)/.exec(line); if (m) job.progress = Math.min(0.99, from + span * Math.min(1, +m[1] / 1e6 / dur)); };
  try {
    const fx = await filters();
    const input = ['-ss', range.start.toFixed(3), '-t', dur.toFixed(3), '-i', file];
    const encode = ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-pix_fmt', 'yuv420p', '-g', String(gop), '-c:a', 'aac', '-b:a', '192k', '-fps_mode', 'passthrough', '-movflags', '+faststart', '-f', 'mp4', tmp];
    const EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2'; // H.264 4:2:0 pede medidas pares (o scale sai sem custo quando já são)
    const head = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y'];
    if (fx.vidstab) {
      const tripod = spec.mode === 'tripod';
      job.method = 'vidstab';
      await run([...head, ...input, '-map', '0:v:0', '-an', '-vf', `vidstabdetect=shakiness=${Math.round(4 + spec.strength * 5)}:accuracy=15:stepsize=6:mincontrast=0.2${tripod ? ':tripod=1' : ''}:fileformat=ascii:result=t.trf`, '-f', 'null', '-'], { cwd: work, signal, onLine: progress(0, 0.45) });
      await run([...head, ...input, '-vf', `${transformArgs(spec, fps, width, tripod)},unsharp=5:5:${(0.3 + spec.strength * 0.4).toFixed(2)}:3:3:0.2,${EVEN}`, ...encode], { cwd: work, signal, onLine: progress(0.45, 0.55) });
    } else if (fx.deshake) {
      job.method = 'deshake';
      const r = Math.round(clamp(width * 0.02 * (0.5 + spec.strength), 8, 64) / 4) * 4;
      await run([...head, ...input, '-vf', `deshake=rx=${r}:ry=${r}:edge=${spec.zoom === 'none' ? 'blank' : 'mirror'},${EVEN}`, ...encode], { cwd: work, signal, onLine: progress(0, 1) });
    } else throw new Error('O FFmpeg instalado não tem vid.stab nem deshake.');
    await fsp.rename(tmp, out);
    job.status = 'ready'; job.progress = 1;
    prune(projectId, clip.mediaName).catch(() => {});
  } catch (err) {
    job.status = 'failed'; job.error = String(err.message || err).slice(0, 300);
    fsp.rm(tmp, { force: true }).catch(() => {});
  } finally {
    fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    setTimeout(() => { if (jobs.get(key) === job && job.status === 'ready') jobs.delete(key); }, 60000).unref?.();
  }
}

/** Apaga derivados desta mídia que nenhum clipe usa mais. */
async function prune(projectId, mediaName) {
  let timeline;
  try { timeline = require('../timeline/timeline-engine').timelineEngine.getTimeline(projectId); } catch { return; }
  const keep = new Set();
  for (const c of timeline.clips || []) if (c.mediaName === mediaName && eligible(c)) { try { keep.add(keyFor(projectId, c, c.video.stabilize).key); } catch {} }
  const prefix = `${path.basename(mediaName).replace(/[^\w.-]+/g, '_')}.`;
  for (const name of await fsp.readdir(cacheDir(projectId)).catch(() => [])) {
    if (!name.startsWith(prefix) || !name.endsWith('.mp4')) continue;
    const key = name.slice(prefix.length, -'.mp4'.length);
    const job = jobs.get(key);
    if (keep.has(key) || (job && (job.status === 'queued' || job.status === 'rendering'))) continue;
    jobs.delete(key);
    await fsp.rm(path.join(cacheDir(projectId), name), { force: true }).catch(() => {});
  }
}

/**
 * Para a exportação: garante os derivados que a timeline usa e devolve clipId → { file, offset }.
 * Um derivado que falhe não derruba a exportação: o clipe sai sem estabilizar e o aviso volta em `failed`.
 */
async function prepareTimeline(projectId, timeline, { signal = null, onProgress = null } = {}) {
  const map = {}, failed = [];
  const need = (timeline.clips || []).filter(eligible);
  let done = 0;
  for (const c of need) {
    if (signal?.aborted) throw new Error('Exportação cancelada');
    const r = await ensure(projectId, c, { wait: true, signal });
    if (r.status === 'ready') map[c.id] = { file: r.file, offset: r.offset, end: r.end };
    else failed.push({ clipId: c.id, mediaName: c.mediaName, error: r.error || r.status });
    onProgress?.(++done / need.length);
  }
  return { map, failed };
}

/** Medida da tremida de um clipe (o trecho que ele usa, sem a folga). */
async function analyzeClip(projectId, clip, { signal = null } = {}) {
  if (!clip?.mediaName || IMAGE_RE.test(clip.mediaName) || clip.type === 'audio') throw Object.assign(new Error(`O clipe ${clip?.id} não tem vídeo para medir.`), { code: 'INVALID_ARGUMENTS', status: 400 });
  const { file } = mediaInfo(projectId, clip.mediaName);
  const comp = require('../../engine/compositor');
  const a = comp.sourceTime(clip, 0), b = comp.sourceTime(clip, Math.max(0, clip.duration));
  const start = Math.max(0, Math.min(a, b)), duration = Math.max(0.2, Math.min(600, Math.abs(b - a) || clip.duration));
  const m = await measureShake(file, { start, duration, signal });
  return { clipId: clip.id, mediaName: clip.mediaName, range: { start: r3(start), end: r3(start + duration) }, ...m, recommendation: recommend(m) };
}

module.exports = { normalize, active, eligible, status, readySync, ensure, prepareTimeline, analyzeClip, measureShake, parseTrf, summarizeShake, recommend, sourceRange, keyFor, fileFor, filters, VERSION, MODES, ZOOMS };
