'use strict';
/**
 * Desfocar rostos automaticamente (privacidade: gente na rua, crianças, quem não autorizou aparecer).
 *
 * 1. Detecta rostos no trecho que o clipe usa com o recurso opcional "faces" (YuNet, local, 0,2 MB):
 *    recortes 640x640 sobrepostos e o quadro inteiro, então rostos pequenos no fundo (~1% da largura) entram.
 * 2. Liga as detecções no tempo em trilhas (uma por pessoa): pontes curtas cobrem o rosto de perfil ou
 *    tampado por um instante, as pontas seguram um pouco, o tremor é suavizado e as chaves redundantes saem.
 * 3. Grava no clipe (setFaceBlur: desfaz com Ctrl+Z). O compositor desenha o desfoque igual no preview e na
 *    exportação; cada rosto pode ser mantido visível (o apresentador, por exemplo).
 *
 * As trilhas estão em tempo da FONTE: cortar, mudar a velocidade ou dividir o clipe não as desalinha.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MAX_SPAN = 600;
const MAX_FRAMES = 900;
const HANDLE = 0.5;
const MIN_SCORE = 0.6;
const MIN_W = 0.005;
const MODEL = 'face_detection_yunet_2023mar.onnx';
const MAX_GAP = 1.6;
const HOLD = 0.35;
const r3 = v => Math.round(v * 1000) / 1000;
const r4 = v => Math.round(v * 10000) / 10000;
const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, statusCode: status, ...extra }); };
const jobs = new Map(); // `${pid}|${clipId}` → job

/* ---------- trilhas ---------- */

/** Caixa do detector (testa ao queixo) → cabeça: um pouco maior, centro um pouco acima (cabelo). */
function headOf(f) {
  return { cx: f.x + f.w / 2, cy: f.y + f.h / 2 - f.h * 0.05, w: f.w * 1.15, h: f.h * 1.2, score: f.score || 0 };
}

/**
 * Detecções por instante → trilhas. times[i] (s da fonte), faces[i] = [{x,y,w,h,score}] em fração do quadro.
 * Puro (testável): devolve [{ id, label, on, from, to, score, keys: [[t,cx,cy,w,h]] }].
 */
function buildTracks(times, faces, { range = null } = {}) {
  const active = [], done = [];
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const dets = (faces[i] || []).filter(f => f && f.score >= MIN_SCORE && f.w >= MIN_W).map(headOf);
    for (let k = active.length - 1; k >= 0; k--) if (t - active[k].last.t > MAX_GAP) done.push(active.splice(k, 1)[0]);
    const pairs = [];
    active.forEach((tr, a) => dets.forEach((d, b) => {
      const gap = t - tr.last.t, size = Math.max(tr.last.w, d.w);
      const dist = Math.hypot(d.cx - tr.last.cx, d.cy - tr.last.cy) / size;
      const ratio = d.w / tr.last.w;
      if (ratio > 0.5 && ratio < 2 && dist < 0.9 + 1.6 * gap) pairs.push({ a, b, dist });
    }));
    pairs.sort((x, y) => x.dist - y.dist);
    const usedA = new Set(), usedB = new Set();
    for (const p of pairs) {
      if (usedA.has(p.a) || usedB.has(p.b)) continue;
      usedA.add(p.a); usedB.add(p.b);
      const tr = active[p.a], d = dets[p.b];
      tr.dets.push({ t, ...d }); tr.last = { t, ...d };
    }
    dets.forEach((d, b) => { if (!usedB.has(b)) { const det = { t, ...d }; active.push({ dets: [det], last: det }); } });
  }
  done.push(...active);
  const lo = range ? range[0] : -Infinity, hi = range ? range[1] : Infinity;
  const tracks = done
    .filter(tr => tr.dets.length >= 2 || tr.dets[0].score >= 0.75)
    .map(tr => {
      const d = tr.dets;
      // suaviza o tremor do detector (média de 3, pontas preservadas)
      const sm = d.map((p, i) => {
        if (i === 0 || i === d.length - 1) return p;
        const q = [d[i - 1], p, d[i + 1]];
        const avg = k => (q[0][k] + 2 * q[1][k] + q[2][k]) / 4;
        return { t: p.t, cx: avg('cx'), cy: avg('cy'), w: avg('w'), h: avg('h'), score: p.score };
      });
      const keys = simplify(sm.map(p => [r3(p.t), r4(p.cx), r4(p.cy), r4(p.w), r4(p.h)]));
      const score = d.reduce((s, p) => s + p.score, 0) / d.length;
      const seen = d[d.length - 1].t - d[0].t;
      const area = d.reduce((s, p) => s + p.w * p.h, 0) / d.length;
      return { from: r3(Math.max(lo, d[0].t - HOLD)), to: r3(Math.min(hi, d[d.length - 1].t + HOLD)), score: r4(score), keys, seen, area, best: d.reduce((a, b) => (b.score * b.w > a.score * a.w ? b : a)) };
    })
    // quem aparece mais (e maior) primeiro: em geral o apresentador
    .sort((a, b) => b.seen * Math.sqrt(b.area) - a.seen * Math.sqrt(a.area) || a.from - b.from);
  return tracks.map((tr, i) => ({ id: `f${i + 1}`, label: `Rosto ${i + 1}`, on: true, from: tr.from, to: tr.to, score: tr.score, keys: tr.keys, best: tr.best }));
}

/** Tira chaves que a interpolação entre as vizinhas já reproduz (posição e tamanho). */
function simplify(keys, tolPos = 0.004, tolSize = 0.006) {
  if (keys.length <= 2) return keys;
  const out = [keys[0]];
  for (let i = 1; i < keys.length - 1; i++) {
    const a = out[out.length - 1], b = keys[i + 1], c = keys[i];
    const u = (c[0] - a[0]) / Math.max(1e-6, b[0] - a[0]);
    const lerp = j => a[j] + (b[j] - a[j]) * u;
    if (Math.abs(lerp(1) - c[1]) > tolPos || Math.abs(lerp(2) - c[2]) > tolPos || Math.abs(lerp(3) - c[3]) > tolSize || Math.abs(lerp(4) - c[4]) > tolSize) out.push(c);
  }
  out.push(keys[keys.length - 1]);
  return out;
}

/** Ao refazer a análise, rostos que a pessoa tinha deixado visíveis continuam visíveis. */
function carryOff(tracks, prev) {
  const off = (prev?.tracks || []).filter(t => t.on === false);
  if (!off.length) return tracks;
  const at = (tr, t) => { const K = tr.keys; let best = K[0]; for (const k of K) if (Math.abs(k[0] - t) < Math.abs(best[0] - t)) best = k; return best; };
  for (const tr of tracks) {
    for (const o of off) {
      const a = Math.max(tr.from, o.from), b = Math.min(tr.to, o.to);
      if (b - a < 0.5 * Math.min(tr.to - tr.from, o.to - o.from)) continue;
      const m = (a + b) / 2, p = at(tr, m), q = at(o, m);
      if (Math.hypot(p[1] - q[1], p[2] - q[2]) < Math.max(p[3], q[3])) { tr.on = false; tr.label = o.label || tr.label; break; }
    }
  }
  return tracks;
}

/* ---------- análise ---------- */

function plan(pid, clip) {
  const { mediaService } = require('../media/media-service');
  const C = require('../../engine/compositor');
  if (!clip) fail('CLIP_NOT_FOUND', 'Clipe não encontrado.', 404);
  if (!clip.mediaName || clip.type === 'audio' || clip.type === 'text' || clip.type === 'caption' || /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(clip.mediaName)) fail('FACES_NOT_VISUAL', 'Só vídeo ou imagem têm rostos para desfocar.');
  if (clip.compositionId || clip.sceneMedia || clip.subject) fail('FACES_NOT_VISUAL', 'Este clipe é uma composição; desfoque os rostos no vídeo de origem.');
  const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
  const image = Boolean(info.isImage) || clip.type === 'image' || /\.(png|jpe?g|webp|bmp|gif)$/i.test(clip.mediaName);
  if (image || clip.freeze) {
    const t = image ? 0 : C.sourceTime(clip, 0);
    return { image, info, start: t, end: t, still: true };
  }
  const a = C.sourceTime(clip, 0), b = C.sourceTime(clip, Math.max(0, Number(clip.duration) - 1e-3));
  const md = Number(info.duration || clip.mediaDuration) || Math.max(a, b) + 1;
  const start = r3(Math.max(0, Math.min(a, b) - HANDLE)), end = r3(Math.min(md, Math.max(a, b) + HANDLE));
  if (end - start > MAX_SPAN) fail('FACES_TOO_LONG', `Trecho longo demais (${Math.round((end - start) / 60)} min; máximo ${MAX_SPAN / 60} min). Divida o clipe antes.`);
  // 4 amostras/s cobrem gente andando; trechos longos amostram menos para caber no limite
  const fps = Math.max(1, Math.min(4, MAX_FRAMES / Math.max(0.5, end - start)));
  return { image, info, start, end, fps: r3(fps), frames: Math.ceil((end - start) * fps) };
}

/** Segundos estimados (CPU): ~0,1 s por quadro analisado (3 passadas do modelo) + partida do Python. */
function estimate(p) { return p.still ? 3 : Math.round(3 + p.frames * 0.1); }

function availability() {
  const addons = require('../addons');
  return { addon: addons.addonReady('faces') };
}

/** Caminho do modelo; sem o recurso instalado, ADDON_MISSING (412) com o tamanho, como os outros recursos. */
function requireDetector() { return require('../addons').addonPath('faces', MODEL); }

/** Tamanho da análise: lado menor = 640 (o recorte do modelo), pares; fonte pequena amplia no máximo 2×. */
function analysisSize(info) {
  const sw = Number(info.width) || 1920, sh = Number(info.height) || 1080;
  const k = Math.min(2, 640 / Math.min(sw, sh));
  return { W: Math.max(2, Math.round(sw * k / 2) * 2), H: Math.max(2, Math.round(sh * k / 2) * 2) };
}

/** FFmpeg (quadros BGR pequenos) → faces_worker.py (YuNet) → uma linha JSON de rostos por quadro. */
async function detect(pid, clip, p, job) {
  const { storage } = require('../storage');
  const addons = require('../addons');
  const model = requireDetector();
  const file = path.join(storage.projectPaths(pid).raw, path.basename(clip.mediaName));
  const { W, H } = analysisSize(p.info);
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  const total = p.still ? 1 : p.frames;
  const dec = p.still
    ? ['-hide_banner', '-loglevel', 'error', ...(p.image ? [] : ['-ss', p.start.toFixed(3)]), '-i', file, '-frames:v', '1', '-an', '-vf', `scale=${W}:${H}:flags=area,format=bgr24`, '-f', 'rawvideo', 'pipe:1']
    : ['-hide_banner', '-loglevel', 'error', '-ss', p.start.toFixed(3), '-i', file, '-t', (p.end - p.start).toFixed(3), '-an', '-sn',
      '-vf', `fps=${p.fps},scale=${W}:${H}:flags=area,format=bgr24`, '-frames:v', String(total), '-f', 'rawvideo', 'pipe:1'];
  const t0 = Date.now();
  const script = path.join(__dirname, '..', '..', 'addons', 'faces_worker.py');
  const faces = await new Promise((resolve, reject) => {
    const ff = spawn(ffmpeg, dec, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const py = spawn(addons.addonPython(), ['-I', script, model, String(W), String(H), '0.5'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const rows = []; let buf = '', err = '', ffErr = '';
    ff.stdout.pipe(py.stdin);
    py.stdin.on('error', () => {});
    ff.stderr.on('data', d => { ffErr = (ffErr + d).slice(-800); });
    py.stderr.on('data', d => { err = (err + d).slice(-1500); });
    py.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { rows.push(JSON.parse(line)); } catch {}
        job.progress = Math.min(0.95, rows.length / Math.max(1, total));
      }
    });
    ff.on('error', reject); py.on('error', reject);
    py.on('close', code => {
      const last = s => s.trim().split('\n').pop();
      if (code !== 0) return reject(Object.assign(new Error(`O detector de rostos falhou: ${last(err) || code}`), { code: 'FACES_FAILED' }));
      if (!rows.length) return reject(Object.assign(new Error(`Não consegui ler quadros do vídeo${ffErr ? `: ${last(ffErr)}` : ''}.`), { code: 'FACES_DECODE' }));
      resolve(rows);
    });
  });
  const times = faces.map((_, i) => r3(p.still ? p.start : p.start + i / p.fps));
  return { times, faces: faces.map(list => list.map(([x, y, w, h, score]) => ({ x, y, w, h, score }))), seconds: (Date.now() - t0) / 1000 };
}

/* ---------- miniaturas ---------- */

function thumbDir(pid) {
  const { storage } = require('../storage');
  const d = path.join(storage.projectPaths(pid).analysis, 'faces');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const thumbName = (mediaName, best) => `${crypto.createHash('sha1').update(`${mediaName}|${best.t}|${r4(best.cx)}|${r4(best.cy)}`).digest('hex').slice(0, 16)}.jpg`;

/** Um FFmpeg para todas: recorte quadrado da cabeça no melhor instante de cada trilha. */
async function makeThumbs(pid, clip, info, tracks) {
  const { storage } = require('../storage');
  const file = path.join(storage.projectPaths(pid).raw, path.basename(clip.mediaName));
  const W = Number(info.width) || 1920, H = Number(info.height) || 1080;
  const dir = thumbDir(pid);
  const todo = tracks.filter(t => t.best).slice(0, 24).map(t => ({ t, name: thumbName(clip.mediaName, t.best) })).filter(x => !fs.existsSync(path.join(dir, x.name)));
  if (todo.length) {
    const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    todo.forEach(({ t }) => args.push('-ss', Math.max(0, t.best.t).toFixed(3), '-i', file));
    const graph = todo.map(({ t }, i) => {
      const b = t.best, side = Math.max(b.w * W, b.h * H) * 1.15;
      const s = Math.max(16, Math.min(Math.min(W, H), Math.round(side / 2) * 2));
      const x = Math.round(Math.max(0, Math.min(W - s, b.cx * W - s / 2))), y = Math.round(Math.max(0, Math.min(H - s, b.cy * H - s / 2)));
      return `[${i}:v:0]trim=end_frame=1,crop=${s}:${s}:${x}:${y},scale=96:96:flags=area[o${i}]`;
    }).join(';');
    args.push('-filter_complex', graph);
    todo.forEach(({ name }, i) => args.push('-map', `[o${i}]`, '-frames:v', '1', '-q:v', '4', path.join(dir, name)));
    await new Promise(resolve => {
      const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
      p.on('close', resolve); p.on('error', resolve);
    });
  }
  for (const t of tracks) if (t.best) t.thumb = thumbName(clip.mediaName, t.best);
}

function thumbPath(pid, name) {
  const n = String(name || '');
  if (!/^[a-f0-9]{16}\.jpg$/.test(n)) fail('FACES_THUMB', 'Miniatura inválida.', 404);
  const f = path.join(thumbDir(pid), n);
  if (!fs.existsSync(f)) fail('FACES_THUMB', 'Miniatura não encontrada.', 404);
  return f;
}

/* ---------- fluxo ---------- */

async function analyze(pid, clipId, { client = 'editor', onProgress } = {}, job = { progress: 0 }) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  let clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  const p = plan(pid, clip);
  requireDetector();
  const det = await detect(pid, clip, p, job);
  const range = [p.start, p.end];
  let tracks = buildTracks(det.times, det.faces, { range: p.still ? null : range });
  if (p.still) for (const t of tracks) { t.from = 0; t.to = 1e6; }
  // a análise pode ter levado minutos: confere de novo o clipe antes de gravar
  clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  if (!clip) fail('CLIP_NOT_FOUND', 'O clipe foi removido durante a análise.', 404);
  await makeThumbs(pid, clip, p.info, tracks).catch(() => {});
  tracks = carryOff(tracks, clip.faceBlur);
  const prev = clip.faceBlur || {};
  const faceBlur = {
    enabled: true, style: prev.style || 'blur', amount: prev.amount ?? 60, grow: prev.grow ?? 20,
    mediaName: clip.mediaName, range: [r3(range[0]), r3(range[1])],
    analysis: { fps: p.still ? 0 : p.fps, samples: det.times.length, at: new Date().toISOString() },
    tracks: tracks.map(({ best, ...t }) => t)
  };
  onProgress?.(0.98);
  if (!tracks.length) {
    return { clipId, faces: 0, tracks: [], samples: det.times.length, seconds: r3(det.seconds || 0), applied: false, note: 'Nenhum rosto encontrado neste trecho.' };
  }
  timelineEngine.applyOperations(pid, [{ type: 'setFaceBlur', clipId, faceBlur }], { client, summary: `${tracks.length} rosto(s) desfocado(s)` });
  return {
    clipId, faces: tracks.length, samples: det.times.length, seconds: r3(det.seconds || 0), applied: true,
    tracks: faceBlur.tracks.map(t => ({ id: t.id, label: t.label, on: t.on, from: t.from, to: t.to, score: t.score, keys: t.keys.length, thumb: t.thumb || null }))
  };
}

/** Em segundo plano, com progresso (interface e MCP). */
function start(pid, clipId, opts = {}) {
  const key = `${pid}|${clipId}`;
  if (jobs.get(key)?.state === 'running') return status(pid, clipId);
  const { timelineEngine } = require('../timeline/timeline-engine');
  const clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId);
  const p = plan(pid, clip);
  requireDetector();
  const job = { state: 'running', progress: 0, result: null, error: null, startedAt: Date.now(), estimate: estimate(p) };
  jobs.set(key, job);
  job.promise = analyze(pid, clipId, { ...opts, onProgress: v => { job.progress = v; } }, job)
    .then(r => { job.state = 'done'; job.progress = 1; job.result = r; })
    .catch(e => { job.state = 'failed'; job.error = { code: e.code || 'FACES_FAILED', message: e.message }; });
  return status(pid, clipId);
}

function status(pid, clipId) {
  const j = jobs.get(`${pid}|${clipId}`);
  if (!j) return { state: 'idle', clipId };
  return { state: j.state, clipId, progress: Math.round(j.progress * 1000) / 1000, estimateSeconds: j.estimate, elapsedSeconds: Math.round((Date.now() - j.startedAt) / 1000), result: j.result, error: j.error };
}

async function wait(pid, clipId) { await jobs.get(`${pid}|${clipId}`)?.promise; return status(pid, clipId); }

module.exports = { faceBlur: { start, status, wait, analyze, plan, estimate, availability, thumbPath }, buildTracks, simplify, carryOff };
