'use strict';
/**
 * Worker do recorte de fundo (processo separado: as contas de borda não travam o servidor).
 *
 *   node cutout-worker.js <request.json>
 *
 * Imagem: um quadro no tamanho original (até 2048 px) → PNG com alfa.
 * Vídeo: quadros de análise (lado maior 768) vão ao ISNet a cada `stride` quadros; os do meio são interpolados,
 * a máscara é estabilizada no tempo (mesmo filtro do recorte do apresentador) e refinada na resolução de saída
 * com guided filter guiado pelo próprio quadro; sai um WebM VP9 com alfa e o áudio do trecho em Opus.
 *
 * stdout: linhas JSON {"p":0..1} de progresso; o resultado vai para request.resultFile.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeGuided, temporalStabilize, upsample, RawReader } = require('./vision-worker');

const even = n => Math.max(2, Math.round(n / 2) * 2);
const r4 = v => Math.round(v * 10000) / 10000;
const progress = p => { try { process.stdout.write(`${JSON.stringify({ p: r4(Math.max(0, Math.min(1, p))) })}\n`); } catch {} };

/** Fala com o cutout_worker.py: um quadro RGB entra, uma máscara sai (na ordem). */
class MaskPipe {
  constructor(req, w, h) {
    this.size = w * h; this.queue = []; this.buf = Buffer.alloc(0); this.err = ''; this.dead = null;
    this.proc = spawn(req.python, ['-I', req.script, req.model, String(w), String(h)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', d => { this.err = (this.err + d).slice(-2000); });
    this.proc.stdout.on('data', c => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, c]) : c;
      while (this.buf.length >= this.size && this.queue.length) { this.queue.shift().resolve(Buffer.from(this.buf.subarray(0, this.size))); this.buf = this.buf.subarray(this.size); }
    });
    const die = code => { this.dead = new Error(`Recorte falhou (${code}): ${this.err.trim().split('\n').slice(-2).join(' ') || 'sem detalhe'}`); for (const q of this.queue.splice(0)) q.reject(this.dead); };
    this.proc.on('close', die); this.proc.on('error', e => die(e.message));
    this.proc.stdin.on('error', () => {});
  }
  mask(rgb) {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((resolve, reject) => { this.queue.push({ resolve, reject }); this.proc.stdin.write(rgb); });
  }
  close() { try { this.proc.stdin.end(); } catch {} }
}

function ffDecode(req, w, h, pixFmt, { still = false } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (!still) args.push('-ss', req.start.toFixed(6));
  args.push('-i', req.source);
  if (!still) args.push('-t', (req.end - req.start).toFixed(6));
  args.push('-an', '-sn', '-frames:v', still ? '1' : String(req.maxFrames || 1e6), '-vf', `${still ? '' : `fps=${req.fps},`}scale=${w}:${h}:flags=bicubic,setsar=1`, '-pix_fmt', pixFmt, '-f', 'rawvideo', 'pipe:1');
  return args;
}

function rgbaToGray(rgba, gray) {
  for (let k = 0, o = 0; k < gray.length; k++, o += 4) gray[k] = (rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8;
}
function rgbaToRgb(rgba, rgb) {
  for (let k = 0, o = 0, d = 0; k < rgba.length / 4; k++, o += 4, d += 3) { rgb[d] = rgba[o]; rgb[d + 1] = rgba[o + 1]; rgb[d + 2] = rgba[o + 2]; }
}
/** Alfa a partir da máscara refinada: limiar suave que fecha o halo e mantém fio de cabelo. */
function writeAlpha(ref, rgba, lo = 0.18, hi = 0.8) {
  let cov = 0;
  for (let k = 0, o = 3; k < ref.length; k++, o += 4) {
    let a = (ref[k] - lo) / (hi - lo); a = a <= 0 ? 0 : a >= 1 ? 1 : a * a * (3 - 2 * a);
    rgba[o] = Math.round(a * 255); if (a > 0.5) cov++;
  }
  return cov / ref.length;
}

async function image(req) {
  const t0 = Date.now();
  const long = Math.max(req.width, req.height), k = Math.min(1, 2048 / long);
  const w = even(req.width * k), h = even(req.height * k);
  const reader = new RawReader(req.ffmpegPath, ffDecode(req, w, h, 'rgba', { still: true }), w * h * 4);
  const rgba = await reader.read(); reader.close();
  if (!rgba) throw new Error('Não deu para ler a imagem.');
  const rgb = Buffer.alloc(w * h * 3); rgbaToRgb(rgba, rgb);
  const pipe = new MaskPipe(req, w, h);
  const m = await pipe.mask(rgb); pipe.close();
  progress(0.8);
  const gray = new Uint8Array(w * h); rgbaToGray(rgba, gray);
  const up = new Float32Array(w * h); for (let i = 0; i < up.length; i++) up[i] = m[i] / 255;
  const ref = new Float32Array(w * h);
  makeGuided(w, h)(gray, up, Math.max(2, Math.round(Math.min(w, h) / 220)), 1.5e-3, ref);
  const coverage = writeAlpha(ref, rgba);
  await encode(req, ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'png', req.outFile], [rgba]);
  return { ok: true, kind: 'image', width: w, height: h, frames: 1, coverage: r4(coverage), seconds: (Date.now() - t0) / 1000 };
}

function encode(req, args, buffers) {
  return new Promise((resolve, reject) => {
    const enc = spawn(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; enc.stderr.on('data', d => { err = (err + d).slice(-1500); });
    enc.on('error', reject);
    enc.on('close', code => code === 0 ? resolve() : reject(new Error(`Falha ao gravar o recorte: ${err.slice(-300)}`)));
    if (buffers) { for (const b of buffers) enc.stdin.write(b); enc.stdin.end(); }
    else resolve(enc);
  });
}

async function video(req) {
  const t0 = Date.now();
  const long = Math.max(req.width, req.height);
  const ak = Math.min(1, 768 / long), aw = even(req.width * ak), ah = even(req.height * ak);
  const mk = Math.min(1, (req.outSide || 1920) / long), mw = even(req.width * mk), mh = even(req.height * mk);
  const total = Math.max(1, Math.round((req.end - req.start) * req.fpsValue));
  const stride = Math.max(1, req.stride || 1);
  const n = aw * ah;

  // 1) máscaras nos quadros-chave (o resto é interpolado)
  const reader = new RawReader(req.ffmpegPath, ffDecode(req, aw, ah, 'rgb24'), n * 3);
  const pipe = new MaskPipe(req, aw, ah);
  const keys = new Map();
  let frames = 0, last = null;
  for (;;) {
    const buf = await reader.read();
    if (!buf) break;
    if (frames % stride === 0) keys.set(frames, new Uint8Array(await pipe.mask(buf)));
    last = buf; frames++;
    if (frames % stride === 0 || frames === 1) progress(0.75 * frames / total);
  }
  reader.close();
  if (!frames) { pipe.close(); throw new Error('Nenhum quadro decodificado.'); }
  if (!keys.has(frames - 1)) keys.set(frames - 1, new Uint8Array(await pipe.mask(last)));
  pipe.close();
  const ks = [...keys.keys()].sort((a, b) => a - b);
  const masks = new Array(frames);
  for (let j = 0; j < ks.length; j++) {
    const a = ks[j], b = ks[j + 1];
    masks[a] = keys.get(a);
    if (b === undefined) continue;
    const A = keys.get(a), B = keys.get(b);
    for (let i = a + 1; i < b; i++) {
      const t = (i - a) / (b - a), m = new Uint8Array(n);
      for (let k = 0; k < n; k++) m[k] = Math.round(A[k] + (B[k] - A[k]) * t);
      masks[i] = m;
    }
  }
  const stable = temporalStabilize(masks, n, stride > 1 ? 2 : 1);
  const inferSeconds = (Date.now() - t0) / 1000;

  // 2) refino na resolução de saída + gravação (VP9 com alfa; o áudio do trecho vai junto)
  const full = new RawReader(req.ffmpegPath, ffDecode(req, mw, mh, 'rgba'), mw * mh * 4);
  const args = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${mw}x${mh}`, '-r', req.fpsArg, '-i', 'pipe:0'];
  if (req.audio) args.push('-ss', req.start.toFixed(6), '-t', (req.end - req.start).toFixed(6), '-i', req.source, '-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'libopus', '-b:a', '192k');
  args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '20', '-b:v', '0', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-auto-alt-ref', '0', '-g', '60', '-metadata:s:v:0', 'alpha_mode=1', '-shortest', req.outFile);
  const enc = await encode(req, args, null);
  let encErr = ''; enc.stderr.on('data', d => { encErr = (encErr + d).slice(-1500); });
  const done = new Promise(resolve => enc.on('close', resolve));
  enc.stdin.on('error', () => {});
  const guided = makeGuided(mw, mh), up = new Float32Array(mw * mh), ref = new Float32Array(mw * mh), gray = new Uint8Array(mw * mh);
  const r = Math.max(2, Math.round(Math.min(mw, mh) / 180));
  let cov = 0, written = 0, jitter = 0, prev = null;
  for (let i = 0; i < frames; i++) {
    const rgba = await full.read();
    if (!rgba) break;
    upsample(stable[i], aw, ah, mw, mh, up);
    rgbaToGray(rgba, gray);
    guided(gray, up, r, 2e-3, ref);
    const c = writeAlpha(ref, rgba);
    cov += c; if (prev !== null) jitter += Math.abs(c - prev); prev = c;
    if (!enc.stdin.write(rgba)) await new Promise(res => enc.stdin.once('drain', res));
    written++;
    if (i % 4 === 0) progress(0.75 + 0.25 * i / frames);
  }
  full.close();
  enc.stdin.end();
  const code = await done;
  if (code !== 0 || !fs.existsSync(req.outFile)) throw new Error(`Falha ao gravar o recorte: ${encErr.slice(-300)}`);
  return { ok: true, kind: 'video', width: mw, height: mh, frames: written, keyframes: ks.length, stride, coverage: r4(cov / Math.max(1, written)), jitter: r4(jitter / Math.max(1, written - 1)),
    timings: { inferenceSeconds: inferSeconds, totalSeconds: (Date.now() - t0) / 1000 } };
}

async function main() {
  const req = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  let out;
  try {
    fs.mkdirSync(path.dirname(req.outFile), { recursive: true });
    out = req.kind === 'image' ? await image(req) : await video(req);
  } catch (e) {
    out = { ok: false, error: String(e?.message || e).slice(0, 1500) };
  }
  fs.writeFileSync(req.resultFile, JSON.stringify(out));
  process.exit(0);
}

if (require.main === module) main();
module.exports = { MaskPipe };
