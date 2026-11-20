'use strict';

/**
 * Worker de visão (processo separado, uma tarefa por execução).
 *
 *   node vision-worker.js <request.json>
 *
 * Tarefas:
 *   detect  — amostra instantes de uma mídia e devolve rostos (presença de apresentador).
 *   segment — para UM trecho da mídia: matte de pessoa (+ rosto/cabelo) e, opcionalmente, mãos.
 *             Estabiliza no tempo, refina bordas com guided filter guiado pelo quadro original e
 *             grava o matte como WebM VP9 com alpha (matte_<hash>.webm), mais track.json.
 *
 * Isolamento: Chromium headless com sandbox, sem perfil herdado, sem rede externa (apenas um
 * servidor HTTP local em 127.0.0.1 com token aleatório que serve o runtime MediaPipe, os modelos e
 * os quadros desta tarefa). Inferência com delegate CPU (WASM) para resultados reprodutíveis.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const even = n => Math.max(2, Math.round(n / 2) * 2);
const r4 = v => Math.round(v * 10000) / 10000;

/* ------------------------------------------------------------------ ffmpeg */

class RawReader {
  constructor(ffmpeg, args, frameSize) {
    this.frameSize = frameSize;
    this.chunks = []; this.buffered = 0; this.ended = false; this.waiter = null; this.err = '';
    this.proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', c => { this.chunks.push(c); this.buffered += c.length; if (this.buffered > frameSize * 4) this.proc.stdout.pause(); this.wake(); });
    this.proc.stderr.on('data', d => { this.err = (this.err + d).slice(-2000); });
    const fin = () => { this.ended = true; this.wake(); };
    this.proc.stdout.on('end', fin); this.proc.on('close', fin); this.proc.on('error', fin);
  }
  wake() { if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } }
  async read() {
    while (this.buffered < this.frameSize) { if (this.ended) return null; await new Promise(r => { this.waiter = r; }); }
    const out = Buffer.allocUnsafe(this.frameSize);
    let filled = 0;
    while (filled < this.frameSize) {
      const head = this.chunks[0], need = this.frameSize - filled;
      if (head.length <= need) { head.copy(out, filled); filled += head.length; this.chunks.shift(); }
      else { head.copy(out, filled, 0, need); this.chunks[0] = head.subarray(need); filled += need; }
    }
    this.buffered -= this.frameSize;
    if (this.buffered < this.frameSize * 2 && this.proc.stdout.isPaused()) this.proc.stdout.resume();
    return out;
  }
  close() { try { this.proc.kill(); } catch {} }
}

function decodeArgs(req, w, h, pixFmt) {
  return ['-hide_banner', '-loglevel', 'error', '-ss', req.start.toFixed(6), '-i', req.source, '-t', (req.end - req.start).toFixed(6), '-an', '-sn',
    '-vf', `fps=${req.fps},scale=${w}:${h}:flags=bicubic,setsar=1`, '-pix_fmt', pixFmt, '-f', 'rawvideo', 'pipe:1'];
}

/* ------------------------------------------------------------------ página MediaPipe */

function pageHtml(token, opts) {
  return `<!doctype html><meta charset="utf-8"><body><script type="module">
const H = location.origin + '/${token}';
const O = ${JSON.stringify(opts)};
const log = m => fetch(H + '/log', { method: 'POST', body: String(m) });
try {
  const V = await import(H + '/rt/vision_bundle.mjs');
  const files = await V.FilesetResolver.forVisionTasks(H + '/rt/wasm');
  const cv = document.createElement('canvas'); cv.width = O.w; cv.height = O.h;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  if (O.task === 'detect') {
    const fd = await V.FaceDetector.createFromOptions(files, { baseOptions: { modelAssetPath: H + '/model/face', delegate: 'CPU' }, runningMode: 'IMAGE', minDetectionConfidence: 0.5 });
    const out = [];
    for (let i = 0; i < O.count; i++) {
      const buf = await (await fetch(H + '/frame/' + i)).arrayBuffer();
      if (!buf.byteLength) { out.push(null); continue; }
      cx.putImageData(new ImageData(new Uint8ClampedArray(buf), O.w, O.h), 0, 0);
      const r = fd.detect(cv);
      out.push(r.detections.map(d => ({ x: d.boundingBox.originX / O.w, y: d.boundingBox.originY / O.h, w: d.boundingBox.width / O.w, h: d.boundingBox.height / O.h, score: d.categories[0]?.score || 0 })));
    }
    await fetch(H + '/result', { method: 'POST', body: JSON.stringify(out) });
  } else {
    const seg = await V.ImageSegmenter.createFromOptions(files, { baseOptions: { modelAssetPath: H + '/model/seg', delegate: O.delegate }, runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false });
    const hands = O.hands ? await V.HandLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: H + '/model/hands', delegate: O.delegate }, runningMode: 'VIDEO', numHands: 2, minHandDetectionConfidence: 0.45, minTrackingConfidence: 0.45 }) : null;
    const handOut = [];
    const n = O.w * O.h;
    for (let i = 0; i < O.count; i++) {
      const buf = await (await fetch(H + '/frame/' + i)).arrayBuffer();
      if (!buf.byteLength) break;
      cx.putImageData(new ImageData(new Uint8ClampedArray(buf), O.w, O.h), 0, 0);
      const ts = Math.round(i * 1000 / O.fpsNum) + 1;
      const packed = new Uint8Array(n * 2);
      await new Promise(resolve => seg.segmentForVideo(cv, ts, res => {
        const masks = res.confidenceMasks;
        const bg = masks[0].getAsFloat32Array();
        const multi = masks.length >= 6;
        const face = multi ? masks[3].getAsFloat32Array() : null;
        for (let k = 0; k < n; k++) {
          const p = multi ? 1 - bg[k] : bg[k];
          packed[k] = p <= 0 ? 0 : p >= 1 ? 255 : Math.round(p * 255);
          packed[n + k] = face ? Math.round(Math.max(0, Math.min(1, face[k])) * 255) : 0;
        }
        for (const m of masks) m.close();
        resolve();
      }));
      if (hands && i % O.handStride === 0) {
        const hr = hands.detectForVideo(cv, ts);
        handOut.push({ i, hands: hr.landmarks.map((lm, j) => ({ side: hr.handedness[j]?.[0]?.categoryName || '?', score: hr.handedness[j]?.[0]?.score || 0, pts: [0, 4, 5, 8, 9, 12, 13, 17].map(q => [Math.round(lm[q].x * 10000) / 10000, Math.round(lm[q].y * 10000) / 10000]) })) });
      }
      await fetch(H + '/mask/' + i, { method: 'POST', body: packed });
    }
    await fetch(H + '/result', { method: 'POST', body: JSON.stringify({ hands: handOut }) });
  }
} catch (e) { await log('ERROR ' + (e && e.stack || e)); await fetch(H + '/result', { method: 'POST', body: JSON.stringify({ error: String(e && e.message || e) }) }); }
</script>`;
}

async function runPage(req, opts, frameProvider, onMask) {
  const puppeteer = require('puppeteer-core');
  const token = crypto.randomBytes(16).toString('hex');
  const files = {
    '/rt/vision_bundle.mjs': path.join(req.runtimeDir, 'vision_bundle.mjs'),
    '/rt/wasm/vision_wasm_internal.js': path.join(req.runtimeDir, 'wasm', 'vision_wasm_internal.js'),
    '/rt/wasm/vision_wasm_internal.wasm': path.join(req.runtimeDir, 'wasm', 'vision_wasm_internal.wasm'),
    '/rt/wasm/vision_wasm_module_internal.js': path.join(req.runtimeDir, 'wasm', 'vision_wasm_module_internal.js'),
    '/rt/wasm/vision_wasm_module_internal.wasm': path.join(req.runtimeDir, 'wasm', 'vision_wasm_module_internal.wasm')
  };
  for (const [k, v] of Object.entries(req.models || {})) if (v) files[`/model/${k}`] = v;
  let result = null, resultWaiter = null;
  const logs = [];
  const server = http.createServer(async (r, s) => {
    try {
      if (!r.url.startsWith(`/${token}/`)) { s.writeHead(404); return s.end(); }
      const p = r.url.slice(token.length + 1).split('?')[0];
      if (p === '/page') { s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return s.end(pageHtml(token, opts)); }
      if (files[p]) {
        const type = p.endsWith('.wasm') ? 'application/wasm' : /\.(m?js)$/.test(p) ? 'text/javascript' : 'application/octet-stream';
        s.writeHead(200, { 'Content-Type': type }); return fs.createReadStream(files[p]).pipe(s);
      }
      const fm = /^\/frame\/(\d+)$/.exec(p);
      if (fm) { const buf = await frameProvider(+fm[1]); s.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return s.end(buf || Buffer.alloc(0)); }
      if (r.method === 'POST') {
        const chunks = []; for await (const c of r) chunks.push(c);
        const body = Buffer.concat(chunks);
        const mm = /^\/mask\/(\d+)$/.exec(p);
        if (mm) { onMask(+mm[1], body); s.writeHead(204); return s.end(); }
        if (p === '/log') { logs.push(body.toString('utf8').slice(0, 2000)); s.writeHead(204); return s.end(); }
        if (p === '/result') { result = JSON.parse(body.toString('utf8')); s.writeHead(204); s.end(); if (resultWaiter) resultWaiter(); return; }
      }
      s.writeHead(404); s.end();
    } catch (e) { try { s.writeHead(500); s.end(String(e.message)); } catch {} }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: req.browserPath, headless: true, pipe: true, protocolTimeout: 60000,
      env: Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'LOCALAPPDATA', 'USERPROFILE'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
      args: ['--enable-sandbox', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-default-apps', '--renderer-process-limit=1', '--js-flags=--max-old-space-size=768', ...(req.delegate === 'GPU' ? ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11'] : ['--disable-gpu']), '--disable-background-timer-throttling', '--disable-renderer-backgrounding']
    });
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', rq => { if (rq.url().startsWith(`${origin}/${token}/`)) rq.continue().catch(() => {}); else rq.abort().catch(() => {}); });
    page.on('pageerror', e => logs.push(`pageerror ${e.message}`));
    const done = new Promise(resolve => { resultWaiter = resolve; });
    await page.goto(`${origin}/${token}/page`, { waitUntil: 'domcontentloaded' });
    const timeoutMs = Math.max(60000, (req.timeoutSeconds || 900) * 1000);
    await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('Tempo limite da análise de visão excedido')), timeoutMs))]);
    if (result?.error) throw new Error(`MediaPipe: ${result.error} ${logs.join(' | ').slice(0, 600)}`);
    return { result, logs };
  } finally {
    try { await browser?.close(); } catch {}
    server.close();
  }
}

/* ------------------------------------------------------------------ processamento do matte */

/** Filtro de caixa separável (raio r) com bordas replicadas. */
function boxFilter(src, w, h, r, out, tmp) {
  const d = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += src[row + clamp(k, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc / d;
      acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let k = -r; k <= r; k++) acc += tmp[clamp(k, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / d;
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
}

function makeGuided(w, h) {
  const n = w * h;
  const A = () => new Float32Array(n);
  const I = A(), P = A(), II = A(), IP = A(), mI = A(), mP = A(), mII = A(), mIP = A(), a = A(), b = A(), tmp = A();
  return function guided(gray, mask, r, eps, out) {
    for (let k = 0; k < n; k++) { const g = gray[k] / 255; const p = mask[k]; I[k] = g; P[k] = p; II[k] = g * g; IP[k] = g * p; }
    boxFilter(I, w, h, r, mI, tmp); boxFilter(P, w, h, r, mP, tmp); boxFilter(II, w, h, r, mII, tmp); boxFilter(IP, w, h, r, mIP, tmp);
    for (let k = 0; k < n; k++) {
      const v = mII[k] - mI[k] * mI[k], c = mIP[k] - mI[k] * mP[k];
      a[k] = c / (v + eps); b[k] = mP[k] - a[k] * mI[k];
    }
    boxFilter(a, w, h, r, mI, tmp); boxFilter(b, w, h, r, mP, tmp);
    for (let k = 0; k < n; k++) out[k] = mI[k] * I[k] + mP[k];
  };
}

/** Upsample bilinear de uma máscara Uint8 (aw×ah) para Float32 0..1 (mw×mh). */
function upsample(src, aw, ah, mw, mh, out) {
  const sx = aw / mw, sy = ah / mh;
  for (let y = 0; y < mh; y++) {
    const fy = Math.max(0, (y + 0.5) * sy - 0.5), y0 = Math.min(ah - 1, fy | 0), y1 = Math.min(ah - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < mw; x++) {
      const fx = Math.max(0, (x + 0.5) * sx - 0.5), x0 = Math.min(aw - 1, fx | 0), x1 = Math.min(aw - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * aw + x0], b = src[y0 * aw + x1], c = src[y1 * aw + x0], d = src[y1 * aw + x1];
      out[y * mw + x] = ((a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty) / 255;
    }
  }
}

/**
 * Estabilização temporal com preservação de movimento: média ponderada em ±R quadros com peso
 * gaussiano no tempo × similaridade de valor (bilateral temporal). Remove o tremor do matte sem
 * arrastar o recorte quando a pessoa se move.
 */
function temporalStabilize(masks, n, R = 2, sigmaV = 48) {
  const out = masks.map(() => new Uint8Array(n));
  const wt = []; for (let k = -R; k <= R; k++) wt.push(Math.exp(-(k * k) / (2 * 1.1 * 1.1)));
  const inv = 1 / (2 * sigmaV * sigmaV);
  const lut = new Float32Array(256); for (let d = 0; d < 256; d++) lut[d] = Math.exp(-(d * d) * inv);
  for (let t = 0; t < masks.length; t++) {
    const cur = masks[t], dst = out[t];
    for (let k = 0; k < n; k++) {
      const c = cur[k];
      let s = 0, ws = 0;
      for (let j = -R; j <= R; j++) {
        const m = masks[clamp(t + j, 0, masks.length - 1)];
        const v = m[k];
        const w = wt[j + R] * lut[v > c ? v - c : c - v];
        s += v * w; ws += w;
      }
      dst[k] = Math.round(s / ws);
    }
  }
  return out;
}

function frameStats(mask, face, w, h) {
  let cov = 0, minX = w, maxX = -1, minY = h, maxY = -1, sx = 0, sy = 0;
  let fcov = 0, fsx = 0, fsy = 0, fminY = h, fmaxY = -1, fminX = w, fmaxX = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = y * w + x;
    if (mask[k] > 127) { cov++; sx += x; sy += y; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    if (face && face[k] > 127) { fcov++; fsx += x; fsy += y; if (y < fminY) fminY = y; if (y > fmaxY) fmaxY = y; if (x < fminX) fminX = x; if (x > fmaxX) fmaxX = x; }
  }
  const out = { c: r4(cov / (w * h)) };
  if (cov) { out.b = [r4(minX / w), r4(minY / h), r4((maxX - minX + 1) / w), r4((maxY - minY + 1) / h)]; out.m = [r4(sx / cov / w), r4(sy / cov / h)]; }
  if (fcov > 12) out.f = [r4(fminX / w), r4(fminY / h), r4((fmaxX - fminX + 1) / w), r4((fmaxY - fminY + 1) / h)];
  return out;
}

async function segment(req) {
  const t0 = Date.now();
  const timings = {};
  const { width: sw, height: sh } = req.sourceSize;
  const long = Math.max(sw, sh);
  const ak = Math.min(1, (req.analysisSide || 512) / long);
  const aw = even(sw * ak), ah = even(sh * ak);
  const mk = Math.min(1, (req.matteMaxSide || 1280) / long);
  const mw = even(sw * mk), mh = even(sh * mk);
  const count = Math.max(1, Math.round((req.end - req.start) * req.fpsValue));
  const masks = new Array(count).fill(null), faces = new Array(count).fill(null);
  const n = aw * ah;

  // 1) inferência (quadros de análise pedidos em sequência pela página)
  const reader = new RawReader(req.ffmpegPath, decodeArgs(req, aw, ah, 'rgba'), n * 4);
  let lastIndex = -1, lastBuf = null;
  const provider = async i => {
    while (lastIndex < i) { const b = await reader.read(); if (!b) break; lastBuf = b; lastIndex++; }
    return lastIndex >= i ? lastBuf : null;
  };
  const { result } = await runPage(req, { task: 'segment', delegate: req.delegate === 'GPU' ? 'GPU' : 'CPU', w: aw, h: ah, count, fpsNum: req.fpsValue, hands: Boolean(req.models?.hands && req.hands), handStride: req.handStride || 1 }, provider, (i, body) => {
    if (i < count && body.length === n * 2) { masks[i] = new Uint8Array(body.subarray(0, n)); faces[i] = new Uint8Array(body.subarray(n)); }
  });
  reader.close();
  timings.inferenceSeconds = (Date.now() - t0) / 1000;
  let frames = masks.findIndex(m => !m); if (frames < 0) frames = count;
  if (!frames) throw new Error('Nenhum quadro foi segmentado.');
  masks.length = frames; faces.length = frames;

  // 2) quadros sem detecção: mantém o último matte válido (fallback temporal)
  const cov = masks.map(m => { let c = 0; for (let k = 0; k < n; k++) if (m[k] > 127) c++; return c / n; });
  const sorted = cov.slice().sort((a, b) => a - b), median = sorted[sorted.length >> 1] || 0;
  const dropouts = [];
  for (let i = 0; i < frames; i++) {
    if (median > 0.02 && cov[i] < median * 0.25) {
      let j = i - 1; while (j >= 0 && cov[j] < median * 0.25) j--;
      if (j < 0) { j = i + 1; while (j < frames && cov[j] < median * 0.25) j++; }
      if (j >= 0 && j < frames) { masks[i] = masks[j].slice(); faces[i] = faces[j].slice(); dropouts.push(i); }
    }
  }
  const t1 = Date.now();
  const stable = temporalStabilize(masks, n, req.temporalRadius ?? 2);
  timings.temporalSeconds = (Date.now() - t1) / 1000;

  // 3) refino de borda no tamanho do matte, guiado pela luminância do quadro original
  const t2 = Date.now();
  const gray = new RawReader(req.ffmpegPath, decodeArgs(req, mw, mh, 'gray'), mw * mh);
  const guided = makeGuided(mw, mh);
  const up = new Float32Array(mw * mh), ref = new Float32Array(mw * mh);
  const rgba = Buffer.alloc(mw * mh * 4);
  const outFile = path.join(req.outDir, req.matteName);
  const tmpOut = `${outFile}.${process.pid}.tmp.webm`;
  const enc = spawn(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${mw}x${mh}`, '-r', req.fpsArg, '-i', 'pipe:0',
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', String(req.crf ?? 14), '-b:v', '0', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-auto-alt-ref', '0', '-g', '30', '-metadata:s:v:0', 'alpha_mode=1', tmpOut], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let encErr = ''; enc.stderr.on('data', d => { encErr = (encErr + d).slice(-1500); });
  const encDone = new Promise(resolve => enc.on('close', resolve));
  const r = Math.max(2, Math.round(Math.min(mw, mh) / 180)), eps = req.eps ?? 2e-3;
  const lo = req.choke ?? 0.22, hi = req.soft ?? 0.82;
  const stats = [];
  for (let i = 0; i < frames; i++) {
    const g = await gray.read();
    upsample(stable[i], aw, ah, mw, mh, up);
    if (g) guided(g, up, r, eps, ref); else ref.set(up);
    for (let k = 0, o = 3; k < mw * mh; k++, o += 4) {
      let a = (ref[k] - lo) / (hi - lo); a = a <= 0 ? 0 : a >= 1 ? 1 : a * a * (3 - 2 * a);
      rgba[o] = Math.round(a * 255);
    }
    if (!enc.stdin.write(rgba)) await new Promise(res => enc.stdin.once('drain', res));
    stats.push(frameStats(stable[i], faces[i], aw, ah));
  }
  gray.close();
  enc.stdin.end();
  const code = await encDone;
  if (code !== 0 || !fs.existsSync(tmpOut)) throw new Error(`Falha ao gravar o matte: ${encErr.slice(-300)}`);
  fs.renameSync(tmpOut, outFile);
  timings.refineEncodeSeconds = (Date.now() - t2) / 1000;

  // estabilidade: variação média da cobertura entre quadros (tremor residual)
  let jitter = 0; for (let i = 1; i < stats.length; i++) jitter += Math.abs(stats[i].c - stats[i - 1].c);
  return {
    ok: true, frames, fps: req.fpsArg, start: req.start, end: req.start + frames / req.fpsValue,
    analysis: { width: aw, height: ah }, matte: { width: mw, height: mh, file: req.matteName },
    model: req.modelId, dropouts: dropouts.length, dropoutFrames: dropouts.slice(0, 50),
    stability: { coverageMedian: r4(median), coverageJitter: r4(jitter / Math.max(1, stats.length - 1)) },
    stats, hands: result?.hands || [], timings: { ...timings, totalSeconds: (Date.now() - t0) / 1000 }
  };
}

async function detect(req) {
  const t0 = Date.now();
  const { width: sw, height: sh } = req.sourceSize;
  const k = Math.min(1, 512 / Math.max(sw, sh));
  const w = even(sw * k), h = even(sh * k);
  const cache = new Map();
  // tiles: o detector de curta distância perde rostos pequenos (rosto dentro de uma UI gravada, plano aberto).
  // Com tiles=true cada instante também é analisado em 9 recortes sobrepostos (metade do quadro), mapeados de volta.
  const tiles = [[0, 0, 1, 1]];
  if (req.tiles) for (const ty of [0, .25, .5]) for (const tx of [0, .25, .5]) tiles.push([tx, ty, .5, .5]);
  const jobs = (req.times || []).flatMap((t, ti) => tiles.map((tile, k) => ({ t, ti, tile, k })));
  const decode = (t, W, H) => new Promise(resolve => {
    const p = spawn(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-ss', t.toFixed(3), '-i', req.source, '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=bilinear`, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const c = []; p.stdout.on('data', d => c.push(d)); p.on('close', () => { const b = Buffer.concat(c); resolve(b.length >= W * H * 4 ? b.subarray(0, W * H * 4) : null); });
  });
  // com tiles, cada instante é decodificado UMA vez em 2w×2h: um recorte de meio quadro tem exatamente w×h
  // (cópia de linhas) e o quadro inteiro é a média 2×2. Antes: uma busca do FFmpeg por recorte (10× mais lento).
  const big = new Map();
  const grab = async i => {
    const { t, ti, tile } = jobs[i];
    if (!req.tiles) return decode(t, w, h);
    if (!big.has(ti)) { for (const k of big.keys()) if (k < ti) big.delete(k); big.set(ti, await decode(t, 2 * w, 2 * h)); }
    const B = big.get(ti); if (!B) return null;
    const out = Buffer.alloc(w * h * 4), BW = 2 * w;
    if (tile[2] >= 1) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) { const a = ((2 * y) * BW + 2 * x) * 4 + c; out[(y * w + x) * 4 + c] = (B[a] + B[a + 4] + B[a + BW * 4] + B[a + BW * 4 + 4] + 2) >> 2; }
    } else {
      const ox = Math.round(tile[0] * BW), oy = Math.round(tile[1] * 2 * h);
      for (let y = 0; y < h; y++) B.copy(out, y * w * 4, ((oy + y) * BW + ox) * 4, ((oy + y) * BW + ox + w) * 4);
    }
    return out;
  };
  // range { start, end, fps }: amostras contínuas (reenquadramento) num ÚNICO FFmpeg sequencial, em vez de uma
  // busca por instante — num trecho de 30 s a 4 amostras/s são 120 processos a menos.
  // ranges [{ start, end }] + fps: vários trechos lidos em sequência na mesma página (um navegador só).
  if ((req.range || req.ranges) && !req.tiles) {
    const fps = Math.max(0.5, Math.min(12, Number(req.fps || req.range?.fps) || 4));
    let left = 4000;
    const plan = [];
    for (const r of req.ranges || [req.range]) {
      const n = Math.min(left, Math.max(1, Math.floor((r.end - r.start) * fps + 1e-6)));
      if (n <= 0) break;
      left -= n;
      plan.push({ start: r.start, end: r.end, n, times: Array.from({ length: n }, (_, i) => +(r.start + i / fps).toFixed(3)) });
    }
    const total = plan.reduce((s, r) => s + r.n, 0);
    let ri = 0, got = 0, reader = null;
    const next = async () => {
      while (ri < plan.length) {
        const r = plan[ri];
        if (got >= r.n) { reader?.close(); reader = null; ri++; got = 0; continue; }
        if (!reader) reader = new RawReader(req.ffmpegPath, decodeArgs({ ...req, start: r.start, end: r.end, fps }, w, h, 'rgba'), w * h * 4);
        got++;
        return reader.read(); // null se o arquivo acabou antes: vira amostra vazia
      }
      return null;
    };
    try {
      const { result } = await runPage(req, { task: 'detect', w, h, count: total }, next, () => {});
      return { ok: true, times: plan.flatMap(r => r.times), faces: result, fps, seconds: (Date.now() - t0) / 1000 };
    } finally { reader?.close(); }
  }
  const provider = async i => { if (!cache.has(i)) cache.set(i, await grab(i)); const b = cache.get(i); cache.delete(i); return b; };
  const { result } = await runPage(req, { task: 'detect', w, h, count: jobs.length }, provider, () => {});
  if (!req.tiles) return { ok: true, times: req.times, faces: result, seconds: (Date.now() - t0) / 1000 };
  const iou = (a, b) => { const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h); const i = Math.max(0, x2 - x) * Math.max(0, y2 - y); return i / (a.w * a.h + b.w * b.h - i || 1); };
  const faces = req.times.map(() => []);
  jobs.forEach((j, i) => {
    for (const f of result[i] || []) {
      const [tx, ty, tw, th] = j.tile, e = .01;
      // rosto cortado pela borda do recorte (que não é borda do quadro) é descartado: o recorte vizinho o vê inteiro
      if (tw < 1 && ((f.x < e && tx > 0) || (f.y < e && ty > 0) || (f.x + f.w > 1 - e && tx + tw < 1) || (f.y + f.h > 1 - e && ty + th < 1))) continue;
      faces[j.ti].push({ x: tx + f.x * tw, y: ty + f.y * th, w: f.w * tw, h: f.h * th, score: f.score, tile: j.k });
    }
  });
  const merged = faces.map(list => { const out = []; for (const f of list.sort((a, b) => b.score - a.score)) if (!out.some(o => iou(o, f) > .3)) out.push(f); return out; });
  return { ok: true, times: req.times, faces: merged, tiles: tiles.length, seconds: (Date.now() - t0) / 1000 };
}

async function main() {
  const reqFile = process.argv[2];
  const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  let out;
  try {
    out = req.task === 'detect' ? await detect(req) : await segment(req);
  } catch (e) {
    out = { ok: false, error: String(e && e.message || e).slice(0, 1500) };
  }
  fs.writeFileSync(req.resultFile, JSON.stringify(out));
  process.exit(0);
}

if (require.main === module) main();
module.exports = { boxFilter, makeGuided, temporalStabilize, upsample };
