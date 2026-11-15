'use strict';

// TRUSTED worker. Never eval/require/import composition source in Node.
// The Windows supervisor places this worker and every descendant in a bounded Job.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const puppeteer = require('puppeteer-core');
const { prepareDocument } = require('./creative-source');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

async function main(requestFile) {
  const req = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  let browser, encoder, server;
  const diagnostics = { errors: [], deniedRequests: [], frames: [], deterministic: false };
  // medição por fase: o agente vê onde o tempo foi (carga, composição/seek, captura, redimensionamento, encoder)
  const timing = { launchMs: 0, loadMs: 0, seekMs: 0, captureMs: 0, resizeMs: 0, encodeWaitMs: 0, frames: 0, t0: Date.now() };
  const finishTiming = () => { const total = Date.now() - timing.t0; const { t0, ...rest } = timing; return { ...rest, totalMs: total, msPerFrame: timing.frames ? Math.round((timing.seekMs + timing.captureMs + timing.resizeMs + timing.encodeWaitMs) / timing.frames) : null }; };
  // Progresso observável: fase e quadro atual num arquivo ao lado do resultado (lido pelo motor, ≤ 4 escritas/s).
  const progressFile = path.join(req.framesDir, 'progress.json'); let lastProgress = 0;
  const progress = (phase, frame = 0, count = 0, force = false) => { const now = Date.now(); if (!force && now - lastProgress < 250) return; lastProgress = now; try { fs.writeFileSync(progressFile, JSON.stringify({ phase, frame, count, at: now, pid: process.pid })); } catch {} };
  const fail = e => { fs.writeFileSync(req.resultFile, JSON.stringify({ ok: false, error: String(e.message || e), diagnostics, timing: finishTiming() })); };
  try {
    const token = crypto.randomBytes(24).toString('hex');
    const nonce = crypto.randomBytes(24).toString('hex');
    const files = new Map([
      ['runtime/gsap.js', { path: require.resolve('gsap/dist/gsap.min.js'), mime: 'text/javascript' }],
      ['runtime/three.module.js', { path: path.join(path.dirname(require.resolve('three')), 'three.module.js'), mime: 'text/javascript' }],
      ['runtime/three.core.js', { path: path.join(path.dirname(require.resolve('three')), 'three.core.js'), mime: 'text/javascript' }],
      // Original Creative Studio stage kit (lit set, clay primitives, camera rig, seek-safe motion).
      ['runtime/stage-kit.js', { path: path.join(__dirname, '../assets/creative-runtime/stage-kit.js'), mime: 'text/javascript' }],
      // Creative Kit: tempo/sincronia/câmera/tipografia reutilizáveis (extraídos da produção "A linha")
      ['runtime/creative-kit.js', { path: path.join(__dirname, '../assets/creative-runtime/creative-kit.js'), mime: 'text/javascript' }],
      ['runtime/hyperframes-waapi.js', { path: path.join(__dirname, '../vendor/professional/hyperframes-waapi.js'), mime: 'text/javascript' }],
      ['runtime/hyperframes-path-traveler.js', { path: path.join(__dirname, '../vendor/professional/hyperframes-path-traveler.js'), mime: 'text/javascript' }]
    ]);
    for (const f of req.assets) files.set(`assets/${f.id}`, { path: f.path, mime: f.mime });
    for (const name of ['Inter-400', 'Inter-700', 'EBGaramond-400', 'EBGaramond-700', 'JetBrainsMono-400']) files.set(`assets/${name}.woff2`, { path: path.join(__dirname, '../assets/fonts', `${name}.woff2`), mime: 'font/woff2' });
    let host, html;
    server = http.createServer((r, s) => {
      const relative = r.url?.startsWith(`/${token}/`) ? r.url.slice(token.length + 2) : null;
      s.setHeader('Access-Control-Allow-Origin', '*');
      s.setHeader('Cache-Control', 'no-store');
      s.setHeader('X-Content-Type-Options', 'nosniff');
      if (relative === 'host') { s.setHeader('Content-Type', 'text/html; charset=utf-8'); s.end(`<style>html,body{margin:0;background:transparent;overflow:hidden}iframe{border:0;width:100vw;height:100vh}</style><iframe sandbox="allow-scripts" src="${host}/composition"></iframe>`); return; }
      if (relative === 'composition') {
        s.setHeader('Content-Type', 'text/html; charset=utf-8');
        s.setHeader('Content-Security-Policy', `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}' ${host}/runtime/; style-src 'unsafe-inline'; img-src data: ${host}/assets/; font-src ${host}/assets/; media-src ${host}/assets/; connect-src 'none'; worker-src 'none'; frame-src about:; object-src 'none'; base-uri 'none'; form-action 'none'`);
        s.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), clipboard-read=(), clipboard-write=()');
        s.end(html); return;
      }
      const file = files.get(relative);
      if (!file) { s.writeHead(404); s.end(); return; }
      s.setHeader('Content-Type', file.mime);
      // Range (206) para mídia: sem isso o Chromium rebaixa o arquivo inteiro a cada seek de <video>.
      s.setHeader('Accept-Ranges', 'bytes');
      let size; try { size = fs.statSync(file.path).size; } catch { s.writeHead(404); s.end(); return; }
      const m = /^bytes=(\d*)-(\d*)$/.exec(r.headers.range || '');
      let start = 0, end = size - 1;
      if (m && (m[1] || m[2])) {
        if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(size - 1, Number(m[2])); }
        else start = Math.max(0, size - Number(m[2]));
        if (start > end || start >= size) { s.writeHead(416, { 'Content-Range': `bytes */${size}` }); s.end(); return; }
        s.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      } else s.writeHead(200, { 'Content-Length': size });
      if (r.method === 'HEAD') { s.end(); return; }
      const stream = fs.createReadStream(file.path, { start, end }); stream.on('error', () => s.destroy()); stream.pipe(s);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    host = `http://127.0.0.1:${server.address().port}/${token}`;
    html = await prepareDocument(req.html, req.spec, { nonce, host });
    // No --no-sandbox, --disable-web-security, file access, extensions, inherited
    // profile, CDP TCP listener, Node bindings or native host APIs.
    const tLaunch = Date.now(); progress('launch', 0, 0, true);
    browser = await puppeteer.launch({ executablePath: req.browserPath, headless: true, pipe: true, protocolTimeout: 15000,
      env: Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'LOCALAPPDATA', 'USERPROFILE'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
      args: ['--enable-sandbox', '--deterministic-mode', '--disable-lcd-text', '--font-render-hinting=none', '--disable-threaded-animation', '--disable-threaded-scrolling', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-default-apps', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=128', '--force-color-profile=srgb', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu-shader-disk-cache'] });
    const page = await browser.newPage();
    timing.launchMs = Date.now() - tLaunch; const tLoad = Date.now(); progress('load', 0, 0, true);
    page.setDefaultTimeout(10000);
    // rascunho: a página é rasterizada direto na largura reduzida (captura/PNG ~4x mais baratos); o final continua 1:1
    await page.setViewport({ width: req.spec.width, height: req.spec.height, deviceScaleFactor: req.draft ? Math.max(.25, Math.min(1, req.width / req.spec.width)) : 1 });
    await page.setRequestInterception(true);
    page.on('request', r => {
      const url = r.url();
      if (url === `${new URL(host).origin}/favicon.ico`) { r.respond({ status: 204 }).catch(() => {}); return; }
      if (url === `${host}/host` || url === `${host}/composition` || (url.startsWith(`${host}/`) && files.has(url.slice(host.length + 1))) || url.startsWith('data:image/')) r.continue().catch(() => {});
      else { if (diagnostics.deniedRequests.length < 30) diagnostics.deniedRequests.push(url.slice(0, 180)); r.abort().catch(() => {}); }
    });
    page.on('pageerror', e => { if (diagnostics.errors.length < 30) diagnostics.errors.push(e.message); });
    await page.goto(`${host}/host`, { waitUntil: 'networkidle0' });
    const frame = page.frames().find(f => f.url() === `${host}/composition`);
    if (!frame) throw new Error('Sandbox frame unavailable');
    const layerFrames = [];
    if (req.spec.mode === 'modular') {
      const layers = await frame.evaluate(() => window.__creativeLayers || []);
      if (layers.length > 24) throw new Error('Layer limit exceeded');
      for (const layer of layers) {
        layer.source = layer.source.replaceAll('__MODULAR_NONCE__', nonce).replaceAll('__MODULAR_HOST__', host);
        await frame.evaluate(l => {
          const el = document.getElementById(l.id);
          el.style.width = `${l.width}px`; el.style.height = `${l.height}px`;
          if (l.parent) document.getElementById(l.parent).append(el);
          const iframe = document.createElement('iframe');
          iframe.name = `creative-layer-${l.id}`;
          iframe.setAttribute('sandbox', 'allow-scripts');
          iframe.style.cssText = 'width:100%;height:100%;border:0;background:transparent';
          iframe.srcdoc = l.source; el.append(iframe);
        }, layer);
        const lf = await page.waitForFrame(f => f.name() === `creative-layer-${layer.id}`);
        await lf.waitForFunction(() => typeof window.__creativeRender === 'function' || Object.keys(window.__timelines || {}).length > 0);
        await lf.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map(i => i.decode())); });
        layerFrames.push({ frame: lf, layer });
      }
    }
    // tempo de leitura: registra o texto desenhado em cada quadro (só medição; não altera o desenho)
    const instrument = () => {
      if (window.__textProbe) return;
      const log = []; window.__textProbe = log;
      const wrap = proto => {
        if (!proto) return;
        for (const m of ['fillText', 'strokeText']) {
          const orig = proto[m];
          proto[m] = function (text, ...rest) {
            try {
              const px = parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] || '10');
              const tr = this.getTransform ? this.getTransform() : null;
              const sc = tr ? Math.sqrt(Math.abs(tr.a * tr.d - tr.b * tr.c)) : 1;
              if (log.length < 600) log.push([String(text), px * sc, this.globalAlpha]);
            } catch {}
            return orig.call(this, text, ...rest);
          };
        }
      };
      wrap(window.CanvasRenderingContext2D?.prototype); wrap(window.OffscreenCanvasRenderingContext2D?.prototype);
    };
    const collectText = () => {
      const out = (window.__textProbe || []).splice(0);
      // texto DOM visível (opacidade efetiva ≥ 0,35, dentro do quadro)
      const W = innerWidth, H = innerHeight; let n = 0;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node && n < 300; node = walker.nextNode()) {
        const txt = node.nodeValue.trim(); if (txt.length < 2) continue;
        const el = node.parentElement; if (!el || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(el.tagName)) continue; n++;
        if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        let op = 1; for (let e = el; e && op > 0.05; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity);
        const r = el.getBoundingClientRect(); if (r.right < 0 || r.bottom < 0 || r.left > W || r.top > H || !r.width) continue;
        const fs = parseFloat(getComputedStyle(el).fontSize) || 10; const k = el.offsetHeight ? r.height / el.offsetHeight : 1;
        out.push([txt, fs * k, op]);
      }
      return out;
    };
    await frame.evaluate(instrument);
    for (const { frame: child } of layerFrames) await child.evaluate(instrument).catch(() => {});
    const textSpans = new Map(), closedSpans = [];
    const minPx = Math.min(req.spec.width, req.spec.height) * 0.028; // abaixo disso é textura/detalhe, não algo a ler
    const trackText = async time => {
      const items = await frame.evaluate(collectText).catch(() => []);
      for (const { frame: child } of layerFrames) items.push(...await child.evaluate(collectText).catch(() => []));
      const seen = new Map();
      for (const [raw, px, alpha] of items) {
        const t = raw.replace(/\s+/g, ' ').trim(); if (t.replace(/[^\p{L}\p{N}]/gu, '').length < 2 || px < minPx || !(alpha >= 0.35)) continue;
        seen.set(t, Math.max(seen.get(t) || 0, px));
      }
      const step = 1 / req.spec.fps;
      for (const [t, px] of seen) { const o = textSpans.get(t); if (o && time - o.end <= step * 2.5) { o.end = time; o.px = Math.max(o.px, px); } else { if (o) closedSpans.push(o); textSpans.set(t, { text: t, start: time, end: time, px }); } }
      for (const [t, o] of textSpans) if (!seen.has(t) && time - o.end > step * 2.5) { closedSpans.push(o); textSpans.delete(t); }
    };
    const contract = await frame.evaluate(async () => {
      window.__creativeWaapi.discover();
      window.__creativeWaapi.pause();
      await document.fonts.ready;
      await Promise.all(['400 32px Inter', '700 32px Inter', '400 32px "EB Garamond"', '700 32px "EB Garamond"', '400 32px "JetBrains Mono"'].map(f => document.fonts.load(f)));
      await Promise.all([...document.images].map(i => i.decode()));
      return { custom: typeof window.__creativeRender === 'function', timelines: Object.keys(window.__timelines || {}), waapi: document.getAnimations().length, native: Boolean(window.__TAURI__ || window.require || window.process) };
    });
    timing.loadMs = Date.now() - tLoad;
    if (contract.native || (!contract.custom && !contract.timelines.length && !contract.waapi)) throw new Error('Composition must implement __creativeRender(t, params), WAAPI animations or a paused HyperFrames timeline');
    const seekFrame = async (target, time) => {
      await target.evaluate(async t => {
        window.__creativeTime = t;
        for (const tl of Object.values(window.__timelines || {})) tl.pause().totalTime(t, false);
        window.gsap?.ticker.sleep();
        const pending = [];
        window.dispatchEvent(new CustomEvent('hf-seek', { detail: { time: t, waitUntil: p => pending.push(p) } }));
        for (const el of document.querySelectorAll('.clip[data-start][data-duration]')) {
          const start = Number(el.dataset.start), duration = Number(el.dataset.duration);
          el.style.visibility = t >= start && t < start + duration ? 'visible' : 'hidden';
        }
        // Original HyperFrames adapter preserves authored offsets and animations
        // created on a later seek; setting every currentTime=t loses both.
        window.__creativeWaapi.seek({ time: t });
        if (window.__creativeRender) await window.__creativeRender(t, window.__creativeParams);
        await Promise.all(pending);
        window.__creativeWaapi.seek({ time: t });
        for (const v of document.querySelectorAll('video, audio')) {
          if (v.tagName === 'AUDIO' || !v.muted) throw new Error('Composition audio must be placed on the canonical audio timeline');
          v.pause();
          const target = Math.max(0, t - Number(v.dataset.start || 0) + Number(v.dataset.mediaStart || 0));
          if (Math.abs(v.currentTime - target) > 0.001 || v.__presentedFor !== target) {
            // 'seeked' does not guarantee the new frame is composited yet; also wait for the
            // presented frame (requestVideoFrameCallback) so captures never show the previous frame.
            // The first seek after load can present a stale decoded frame (observed ~1 s early in
            // Chromium): verify the presented mediaTime and re-seek until it matches the target.
            for (let attempt = 0; attempt < 4; attempt++) {
              const presented = v.requestVideoFrameCallback ? new Promise(resolve => { const id = v.requestVideoFrameCallback((now, meta) => resolve(meta?.mediaTime)); setTimeout(() => { v.cancelVideoFrameCallback?.(id); resolve(null); }, 1500); }) : Promise.resolve(null);
              await new Promise((resolve, reject) => { v.addEventListener('seeked', resolve, { once: true }); v.addEventListener('error', reject, { once: true }); v.currentTime = attempt % 2 ? target + 1e-4 : target; });
              const mediaTime = await presented;
              if (mediaTime == null || Math.abs(mediaTime - target) <= 0.1) break;
            }
            v.__presentedFor = target;
          }
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, time);
    };
    const rasterDiff = async (pngA, pngB) => {
      try {
        const { createCanvas, loadImage } = require('@napi-rs/canvas');
        const [a, b] = [await loadImage(pngA), await loadImage(pngB)];
        if (a.width !== b.width || a.height !== b.height) return null;
        const px = im => { const c = createCanvas(im.width, im.height), x = c.getContext('2d'); x.drawImage(im, 0, 0); return x.getImageData(0, 0, im.width, im.height).data; };
        const A = px(a), B = px(b); let pixels = 0, max = 0;
        for (let k = 0; k < A.length; k += 4) {
          const d = Math.max(Math.abs(A[k] - B[k]), Math.abs(A[k + 1] - B[k + 1]), Math.abs(A[k + 2] - B[k + 2]), Math.abs(A[k + 3] - B[k + 3]));
          if (d) { pixels++; if (d > max) max = d; }
        }
        return { pixels, max, total: A.length / 4 };
      } catch { return null; }
    };
    const renderAt = async time => {
      const tSeek = Date.now();
      await seekFrame(frame, time);
      for (const { frame: child, layer } of layerFrames) {
        await frame.evaluate(({ l, t }) => {
          const el = document.getElementById(l.id), local = t - l.start;
          let x = l.x, y = l.y, scale = l.scale, opacity = l.opacity;
          const keys = [...l.keyframes].sort((a, b) => a.time - b.time);
          for (const property of ['x', 'y', 'scale', 'opacity']) {
            const points = keys.filter(k => Number.isFinite(k[property]) && Number.isFinite(k.time));
            if (!points.length) continue;
            const a = [...points].reverse().find(k => k.time <= local) || points[0], b = points.find(k => k.time >= local) || points.at(-1);
            const p = a.time === b.time ? 0 : Math.max(0, Math.min(1, (local - a.time) / (b.time - a.time)));
            const value = a[property] + (b[property] - a[property]) * p;
            if (property === 'x') x = value; if (property === 'y') y = value; if (property === 'scale') scale = value; if (property === 'opacity') opacity = value;
          }
          el.style.transformOrigin = '0 0'; el.style.transform = `translate(${x}px,${y}px) scale(${scale * l.baseScale})`;
          el.style.opacity = opacity; el.style.visibility = local >= 0 && local < l.duration ? 'visible' : 'hidden';
        }, { l: layer, t: time });
        await seekFrame(child, Math.max(0, Math.min(layer.duration - 0.00001, time - layer.start)));
      }
      const tCap = Date.now(); timing.seekMs += tCap - tSeek; timing.frames++;
      const png = Buffer.from(await page.screenshot({ type: 'png', omitBackground: true, optimizeForSpeed: true }));
      const tRes = Date.now(); timing.captureMs += tRes - tCap;
      if (req.width === req.spec.width || req.draft) return png;
      // Avoid fractional browser device scale and adaptive text raster caches.
      // Decode at design resolution, then use a fixed raster resampler for output.
      const { createCanvas, loadImage } = require('@napi-rs/canvas');
      const output = createCanvas(req.width, Math.round(req.spec.height * req.width / req.spec.width / 2) * 2);
      output.getContext('2d').drawImage(await loadImage(png), 0, 0, output.width, output.height);
      const out = output.toBuffer('image/png'); timing.resizeMs += Date.now() - tRes;
      return out;
    };
    progress('determinism', 0, 0, true);
    const samples = [...new Set([req.start, (req.start + req.end) / 2, Math.max(req.start, req.end - 1 / req.spec.fps)])];
    const baseline = [];
    for (let i = 0; i < samples.length; i++) {
      const png = await renderAt(samples[i]); baseline.push(sha(png));
      const file = path.join(req.framesDir, `sample-${i}.png`); fs.writeFileSync(file, png);
      diagnostics.frames.push({ time: samples[i], file, hash: sha(png) });
    }
    // Reverse order detects state accumulation, not just a stable first frame.
    for (let i = samples.length - 1; i >= 0; i--) {
      const again = await renderAt(samples[i]);
      if (sha(again) === baseline[i]) continue;
      // Chromium rasteriza texto/curvas com ruído de ±1 em poucos pixels entre capturas idênticas.
      // Ruído assim não é estado acumulado (que desloca/acumula e gera Δ grande): aceita Δ1 em até 5%
      // dos pixels ou Δ2 em até 0,05%, e registra em diagnostics.rasterNoise.
      const noise = await rasterDiff(fs.readFileSync(diagnostics.frames[i].file), again);
      if (noise && ((noise.max <= 1 && noise.pixels <= noise.total * 0.05) || (noise.max <= 2 && noise.pixels <= noise.total * 0.0005))) { (diagnostics.rasterNoise = diagnostics.rasterNoise || []).push({ time: samples[i], pixels: noise.pixels, max: noise.max }); continue; }
      fs.writeFileSync(path.join(req.framesDir, `mismatch-${i}.png`), again);
      throw new Error(`Non-deterministic composition at ${samples[i]}s${noise ? ` (${noise.pixels} px differ, max Δ${noise.max})` : ''}`);
    }
    diagnostics.deterministic = true;
    if (diagnostics.errors.length) throw new Error(`Composition script errors: ${diagnostics.errors.join('; ')}`);
    if (diagnostics.deniedRequests.length) throw new Error('Undeclared dependencies/assets were blocked; localize them before rendering');
    if (req.stillsOnly) { fs.writeFileSync(req.resultFile, JSON.stringify({ ok: true, diagnostics, contract, timing: finishTiming() })); return; }
    encoder = spawn(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-vcodec', 'png', '-framerate', `${req.spec.fpsRate?.num || req.spec.fps}/${req.spec.fpsRate?.den || 1}`, '-i', 'pipe:0', '-an', '-c:v', 'libvpx-vp9', '-lossless', '1', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-row-mt', '1', '-threads', '2', '-f', 'webm', req.outputFile], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; encoder.stderr.on('data', b => { err = (err + b).slice(-3000); });
    const done = once(encoder, 'close');
    let encoderClosed = false; encoder.on('close', () => { encoderClosed = true; });
    encoder.stdin.on('error', () => {});
    const count = Math.max(1, Math.ceil((req.end - req.start) * req.spec.fps - 1e-7));
    progress('frames', 0, count, true);
    await frame.evaluate(() => { window.__textProbe?.splice(0); }).catch(() => {});
    for (const { frame: child } of layerFrames) await child.evaluate(() => { window.__textProbe?.splice(0); }).catch(() => {});
    for (let n = 0; n < count; n++) {
      progress('frames', n, count);
      const png = await renderAt(req.start + n / req.spec.fps);
      await trackText(req.start + n / req.spec.fps);
      if (encoderClosed) throw new Error(`Composition encoder exited early at frame ${n}/${count}: ${err.trim() || 'no stderr (likely memory limit of the sandbox job)'}`);
      if (!encoder.stdin.write(png)) { const tw = Date.now(); await once(encoder.stdin, 'drain'); timing.encodeWaitMs += Date.now() - tw; }
    }
    progress('encode', count, count, true);
    encoder.stdin.end();
    const [code] = await done;
    if (code !== 0) throw new Error(`Composition encoder failed: ${err}`);
    if (diagnostics.errors.length || diagnostics.deniedRequests.length) throw new Error('Composition failed during render; see diagnostics');
    // intervalos de visibilidade de cada texto (tempo da composição; o fim inclui o último quadro)
    diagnostics.textSpans = [...closedSpans, ...textSpans.values()].map(o => ({ text: o.text.slice(0, 160), start: +o.start.toFixed(3), end: +(o.end + 1 / req.spec.fps).toFixed(3), px: Math.round(o.px) })).sort((a, b) => a.start - b.start).slice(0, 2000);
    fs.writeFileSync(req.resultFile, JSON.stringify({ ok: true, diagnostics, contract, frameCount: count, bytes: fs.statSync(req.outputFile).size, outputHash: sha(fs.readFileSync(req.outputFile)), timing: finishTiming() }));
  } catch (e) { fail(e); process.exitCode = 1; }
  finally { encoder?.kill(); await browser?.close().catch(() => {}); server?.closeAllConnections(); server?.close(); }
}
if (require.main === module) main(process.argv[2]).catch(e => { console.error(e.message); process.exitCode = 1; });
