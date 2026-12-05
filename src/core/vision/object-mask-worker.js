'use strict';
/**
 * Worker da máscara de objeto (processo separado: as contas de pixel não travam o servidor).
 *
 *   node object-mask-worker.js <request.json>
 *
 * Vídeo: os quadros-chave (cerca de 10 por segundo, lado maior 1024) vão para um arquivo; o objects_worker.py
 * (MobileSAM) segue o objeto do quadro escolhido para a frente e para trás. Os quadros do meio são interpolados
 * acompanhando o deslocamento do objeto, a máscara é estabilizada no tempo e refinada na resolução de saída com
 * guided filter guiado pelo próprio quadro. Sai um WebM VP9 branco com alfa: o alfa é a máscara.
 * Imagem: um quadro → PNG branco com alfa.
 *
 * stdout: linhas JSON {"p":0..1} de progresso; o resultado vai para request.resultFile.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeGuided, upsample, RawReader } = require('./vision-worker');

const even = n => Math.max(2, Math.round(n / 2) * 2);
const r4 = v => Math.round(v * 10000) / 10000;
const progress = p => { try { process.stdout.write(`${JSON.stringify({ p: r4(Math.max(0, Math.min(1, p))) })}\n`); } catch {} };

/** Conversa com o objects_worker.py: uma linha JSON vai, linhas JSON voltam (progresso e a resposta). */
class Sam {
  constructor(req) {
    this.err = ''; this.buf = ''; this.waiter = null; this.dead = null; this.onProgress = null;
    this.proc = spawn(req.python, ['-I', req.script, req.encoder, req.decoder], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', d => { this.err = (this.err + d).slice(-2000); });
    this.proc.stdout.on('data', d => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        let m = null; try { m = JSON.parse(line); } catch { continue; }
        if (m && m.p !== undefined && Object.keys(m).length === 1) { this.onProgress?.(m.p); continue; }
        const w = this.waiter; this.waiter = null; w?.resolve(m);
      }
    });
    const die = code => {
      this.dead = new Error(`O modelo de objetos parou (${code}): ${this.err.trim().split('\n').slice(-2).join(' ') || 'sem detalhe'}`);
      const w = this.waiter; this.waiter = null; w?.reject(this.dead);
    };
    this.proc.on('close', die); this.proc.on('error', e => die(e.message));
    this.proc.stdin.on('error', () => {});
    this.ready = this.reply();
  }
  reply() {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }
  async call(msg, onProgress = null) {
    await this.ready;
    if (this.dead) throw this.dead;
    this.onProgress = onProgress;
    const p = this.reply();
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
    const out = await p;
    this.onProgress = null;
    if (!out || out.ok === false) throw new Error(out?.error || 'O modelo de objetos não respondeu.');
    return out;
  }
  close() { try { this.proc.stdin.write('{"op":"close"}\n'); this.proc.stdin.end(); } catch {} setTimeout(() => { try { this.proc.kill(); } catch {} }, 1500).unref?.(); }
}

function ffDecode(req, w, h, pixFmt, { still = false, at = null } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (!still) args.push('-ss', req.start.toFixed(6));
  else if (at !== null) args.push('-ss', Math.max(0, at).toFixed(6));
  args.push('-i', req.source);
  if (!still) args.push('-t', (req.end - req.start).toFixed(6));
  args.push('-an', '-sn', '-frames:v', still ? '1' : String(req.maxFrames || 1e6), '-vf', `${still ? '' : `fps=${req.fps},`}scale=${w}:${h}:flags=bicubic,setsar=1`, '-pix_fmt', pixFmt, '-f', 'rawvideo', 'pipe:1');
  return args;
}

/** Tamanho de análise: o codificador do MobileSAM quer o lado maior com 1024. */
function analysisSize(width, height) {
  const k = 1024 / Math.max(width, height);
  return width >= height ? { aw: 1024, ah: even(height * k) } : { aw: even(width * k), ah: 1024 };
}

function rgbaToGray(rgba, gray) {
  for (let k = 0, o = 0; k < gray.length; k++, o += 4) gray[k] = (rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8;
}
/** Quadro branco cujo alfa é a máscara refinada (limiar suave: fecha o halo, mantém a borda macia). */
function writeMatte(ref, rgba, lo = 0.2, hi = 0.8) {
  let cov = 0;
  for (let k = 0, o = 0; k < ref.length; k++, o += 4) {
    let a = (ref[k] - lo) / (hi - lo); a = a <= 0 ? 0 : a >= 1 ? 1 : a * a * (3 - 2 * a);
    rgba[o] = rgba[o + 1] = rgba[o + 2] = 255;
    rgba[o + 3] = Math.round(a * 255); if (a > 0.5) cov++;
  }
  return cov / ref.length;
}

function encode(req, args, buffers) {
  return new Promise((resolve, reject) => {
    const enc = spawn(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; enc.stderr.on('data', d => { err = (err + d).slice(-1500); });
    enc.on('error', reject);
    if (buffers) {
      enc.on('close', code => code === 0 ? resolve() : reject(new Error(`Falha ao gravar a máscara: ${err.slice(-300)}`)));
      for (const b of buffers) enc.stdin.write(b); enc.stdin.end();
    } else resolve(enc);
  });
}

/** Centro e área (limiar 127) de uma máscara. */
function centroid(m, w, h) {
  let n = 0, sx = 0, sy = 0;
  for (let y = 0; y < h; y += 2) for (let x = 0, k = y * w; x < w; x += 2) if (m[k + x] > 127) { n++; sx += x; sy += y; }
  return n ? { x: sx / n, y: sy / n, n } : null;
}

/**
 * Máscara entre dois quadros-chave. Com o objeto nos dois, cada chave é deslocada na direção do movimento antes
 * da mistura (senão um objeto em movimento viraria dois fantasmas meio transparentes); sem ele em um dos lados,
 * a máscara só some aos poucos.
 */
function between(A, B, cA, cB, u, w, h, out) {
  const n = w * h;
  if (u <= 0) { out.set(A); return; }
  if (u >= 1) { out.set(B); return; }
  if (!cA || !cB) { for (let k = 0; k < n; k++) out[k] = Math.round(A[k] + (B[k] - A[k]) * u); return; }
  const dx = cB.x - cA.x, dy = cB.y - cA.y;
  const ax = Math.round(dx * u), ay = Math.round(dy * u), bx = Math.round(-dx * (1 - u)), by = Math.round(-dy * (1 - u));
  for (let y = 0; y < h; y++) {
    const ya = y - ay, yb = y - by, row = y * w;
    for (let x = 0; x < w; x++) {
      const xa = x - ax, xb = x - bx;
      const a = ya >= 0 && ya < h && xa >= 0 && xa < w ? A[ya * w + xa] : 0;
      const b = yb >= 0 && yb < h && xb >= 0 && xb < w ? B[yb * w + xb] : 0;
      out[row + x] = Math.round(a + (b - a) * u);
    }
  }
}

async function image(req) {
  const t0 = Date.now();
  const { aw, ah } = analysisSize(req.width, req.height);
  const still = { still: true, at: req.kind === 'frame' ? req.start : null };
  const reader = new RawReader(req.ffmpegPath, ffDecode(req, aw, ah, 'rgb24', still), aw * ah * 3);
  const rgb = await reader.read(); reader.close();
  if (!rgb) throw new Error('Não deu para ler a imagem.');
  const framesFile = path.join(req.tmpDir, 'frames.raw'), maskFile = path.join(req.tmpDir, 'mask.raw');
  fs.writeFileSync(framesFile, rgb);
  const sam = new Sam(req);
  let pick;
  try {
    await sam.call({ op: 'open', frames: framesFile, w: aw, h: ah, n: 1 });
    pick = await sam.call({ op: 'pick', i: 0, points: req.points.map(p => [p[0] * aw, p[1] * ah, p[2]]), size: req.size ?? null, out: maskFile });
  } finally { sam.close(); }
  progress(0.7);
  const m = fs.readFileSync(maskFile);
  const long = Math.max(req.width, req.height), k = Math.min(1, 2048 / long);
  const w = even(req.width * k), h = even(req.height * k);
  const full = new RawReader(req.ffmpegPath, ffDecode(req, w, h, 'rgba', still), w * h * 4);
  const rgba = await full.read(); full.close();
  if (!rgba) throw new Error('Não deu para ler a imagem.');
  const gray = new Uint8Array(w * h); rgbaToGray(rgba, gray);
  const up = new Float32Array(w * h), ref = new Float32Array(w * h);
  upsample(m, aw, ah, w, h, up);
  makeGuided(w, h)(gray, up, Math.max(2, Math.round(Math.min(w, h) / 220)), 1.5e-3, ref);
  const coverage = writeMatte(ref, rgba);
  await encode(req, ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'png', req.outFile], [rgba]);
  return { ok: true, kind: 'image', width: w, height: h, frames: 1, keyframes: 1, coverage: r4(coverage), score: pick.score, lost: [], seconds: (Date.now() - t0) / 1000 };
}

async function video(req) {
  const t0 = Date.now();
  const { aw, ah } = analysisSize(req.width, req.height);
  const long = Math.max(req.width, req.height);
  const mk = Math.min(1, (req.matteSide || 1280) / long), mw = even(req.width * mk), mh = even(req.height * mk);
  const total = Math.max(1, Math.round((req.end - req.start) * req.fpsValue));
  const stride = Math.max(1, req.stride || 1);
  const n = aw * ah;
  const framesFile = path.join(req.tmpDir, 'frames.raw'), masksFile = path.join(req.tmpDir, 'masks.raw');

  // 1) quadros-chave em disco, na grade que passa pelo quadro em que a pessoa clicou
  const reader = new RawReader(req.ffmpegPath, ffDecode(req, aw, ah, 'rgb24'), n * 3);
  const fd = fs.openSync(framesFile, 'w');
  const keys = [];
  let frames = 0, last = null;
  const phase = ((req.refFrame % stride) + stride) % stride;
  for (;;) {
    const buf = await reader.read();
    if (!buf) break;
    if (frames === 0 || frames % stride === phase) { fs.writeSync(fd, buf); keys.push(frames); }
    last = buf; frames++;
    if (frames % 15 === 0) progress(0.06 * Math.min(1, frames / total));
  }
  reader.close();
  if (!frames) { fs.closeSync(fd); throw new Error('Nenhum quadro decodificado.'); }
  if (keys[keys.length - 1] !== frames - 1) { fs.writeSync(fd, last); keys.push(frames - 1); }
  if (keys[0] !== 0) throw new Error('Grade de quadros-chave inválida.');
  fs.closeSync(fd);
  const refFrame = Math.max(0, Math.min(frames - 1, req.refFrame));
  let refKey = 0;
  for (let j = 0; j < keys.length; j++) if (Math.abs(keys[j] - refFrame) < Math.abs(keys[refKey] - refFrame)) refKey = j;

  // 2) o modelo segue o objeto pelos quadros-chave
  const sam = new Sam(req);
  let tr;
  try {
    await sam.call({ op: 'open', frames: framesFile, w: aw, h: ah, n: keys.length });
    tr = await sam.call({ op: 'track', i: refKey, points: req.points.map(p => [p[0] * aw, p[1] * ah, p[2]]), size: req.size ?? null, out: masksFile }, p => progress(0.06 + 0.66 * p));
  } finally { sam.close(); }
  const inferSeconds = (Date.now() - t0) / 1000;
  try { fs.rmSync(framesFile, { force: true }); } catch {}

  // 3) máscara de cada quadro (interpolada entre as chaves), estabilizada com os vizinhos, refinada e gravada
  const mfd = fs.openSync(masksFile, 'r');
  const keyCache = new Map();
  const keyMask = j => {
    let e = keyCache.get(j);
    if (!e) {
      const m = Buffer.allocUnsafe(n);
      fs.readSync(mfd, m, 0, n, j * n);
      e = { m, c: centroid(m, aw, ah) };
      keyCache.set(j, e);
      for (const k of keyCache.keys()) if (k < j - 3) keyCache.delete(k);
    }
    return e;
  };
  const interp = new Map();
  const maskAt = i => {
    i = Math.max(0, Math.min(frames - 1, i));
    let m = interp.get(i);
    if (m) return m;
    let j = 0;
    while (j + 1 < keys.length && keys[j + 1] <= i) j++;
    m = new Uint8Array(n);
    const a = keyMask(j);
    if (keys[j] === i || j + 1 >= keys.length) m.set(a.m);
    else { const b = keyMask(j + 1); between(a.m, b.m, a.c, b.c, (i - keys[j]) / (keys[j + 1] - keys[j]), aw, ah, m); }
    interp.set(i, m);
    for (const k of interp.keys()) if (k < i - 3) interp.delete(k);
    return m;
  };
  // bilateral no tempo (±1 quadro): tira o tremor da borda sem arrastar a máscara de quem se move
  const lut = new Float32Array(256); for (let d = 0; d < 256; d++) lut[d] = 0.55 * Math.exp(-(d * d) / (2 * 48 * 48));
  const stable = new Uint8Array(n);
  const stabilize = i => {
    const p = maskAt(i - 1), c = maskAt(i), q = maskAt(i + 1);
    for (let k = 0; k < n; k++) {
      const v = c[k], a = p[k], b = q[k];
      const wa = lut[a > v ? a - v : v - a], wb = lut[b > v ? b - v : v - b];
      stable[k] = Math.round((v + a * wa + b * wb) / (1 + wa + wb));
    }
    return stable;
  };

  const full = new RawReader(req.ffmpegPath, ffDecode(req, mw, mh, 'rgba'), mw * mh * 4);
  const args = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${mw}x${mh}`, '-r', req.fpsArg, '-i', 'pipe:0',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '30', '-b:v', '0', '-deadline', 'good', '-cpu-used', '6', '-row-mt', '1', '-auto-alt-ref', '0', '-g', '30', '-metadata:s:v:0', 'alpha_mode=1', '-an', req.outFile];
  const enc = await encode(req, args, null);
  let encErr = ''; enc.stderr.on('data', d => { encErr = (encErr + d).slice(-1500); });
  const done = new Promise(resolve => enc.on('close', resolve));
  enc.stdin.on('error', () => {});
  const guided = makeGuided(mw, mh), up = new Float32Array(mw * mh), ref = new Float32Array(mw * mh), gray = new Uint8Array(mw * mh);
  const r = Math.max(2, Math.round(Math.min(mw, mh) / 180));
  let cov = 0, written = 0, empty = 0;
  for (let i = 0; i < frames; i++) {
    const rgba = await full.read();
    if (!rgba) break;
    upsample(stabilize(i), aw, ah, mw, mh, up);
    rgbaToGray(rgba, gray);
    guided(gray, up, r, 2e-3, ref);
    const c = writeMatte(ref, rgba);
    cov += c; if (c < 2e-5) empty++;
    if (!enc.stdin.write(rgba)) await new Promise(res => enc.stdin.once('drain', res));
    written++;
    if (i % 4 === 0) progress(0.72 + 0.28 * i / frames);
  }
  full.close();
  fs.closeSync(mfd);
  enc.stdin.end();
  const code = await done;
  if (code !== 0 || !fs.existsSync(req.outFile)) throw new Error(`Falha ao gravar a máscara: ${encErr.slice(-300)}`);
  // trechos em que o objeto se perdeu, em segundos da origem
  const lostKeys = new Set(tr.lost || []);
  const gaps = [];
  for (let j = 0; j < keys.length; j++) {
    if (!lostKeys.has(j)) continue;
    const t = req.start + keys[j] / req.fpsValue;
    const g = gaps[gaps.length - 1];
    if (g && j > 0 && lostKeys.has(j - 1)) g[1] = t; else gaps.push([t, t]);
  }
  return {
    ok: true, kind: 'video', width: mw, height: mh, frames: written, keyframes: keys.length, stride,
    coverage: r4(cov / Math.max(1, written)), score: tr.scores?.[refKey] ?? null, emptyFrames: empty,
    lost: gaps.map(g => [Math.round(g[0] * 1000) / 1000, Math.round((g[1] + stride / req.fpsValue) * 1000) / 1000]),
    lostRatio: r4(lostKeys.size / Math.max(1, keys.length)),
    timings: { inferenceSeconds: inferSeconds, totalSeconds: (Date.now() - t0) / 1000 }
  };
}

async function main() {
  const req = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  let out;
  try {
    fs.mkdirSync(path.dirname(req.outFile), { recursive: true });
    out = req.kind === 'video' ? await video(req) : await image(req);
  } catch (e) {
    out = { ok: false, error: String(e?.message || e).slice(0, 1500) };
  }
  fs.writeFileSync(req.resultFile, JSON.stringify(out));
  process.exit(0);
}

if (require.main === module) main();
module.exports = { Sam, analysisSize, between, centroid };
