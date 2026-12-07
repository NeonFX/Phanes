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
const { mediaIndex, frameAt, FrameStream, colorHypotheses, colorFilter } = require('./media-frame-source');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

async function main(requestFile) {
  const req = JSON.parse(fs.readFileSync(requestFile, 'utf8'));
  const TRACE = Boolean(process.env.CREATIVE_MF_TRACE || req.trace); // diagnóstico: passos do quadro + console da página em framesDir/mf-trace.log
  let browser, encoder, server;
  const diagnostics = { errors: [], deniedRequests: [], frames: [], deterministic: false };
  // medição por fase: o agente vê onde o tempo foi (carga, composição/seek, captura, redimensionamento, encoder)
  const timing = { launchMs: 0, loadMs: 0, seekMs: 0, captureMs: 0, resizeMs: 0, encodeWaitMs: 0, frames: 0, videoSeekMs: 0, videoSeeks: 0, mediaPresentMs: 0, mediaFramesUsed: 0, mediaWaitMs: 0, mediaVerifyMs: 0, t0: Date.now() };
  const finishTiming = () => { const total = Date.now() - timing.t0; const { t0, ...rest } = timing; return { ...rest, totalMs: total, msPerFrame: timing.frames ? Math.round((timing.seekMs + timing.captureMs + timing.resizeMs + timing.encodeWaitMs) / timing.frames) : null }; };
  // Progresso observável: fase e quadro atual num arquivo ao lado do resultado (lido pelo motor, ≤ 4 escritas/s).
  const progressFile = path.join(req.framesDir, 'progress.json'); let lastProgress = 0;
  const progress = (phase, frame = 0, count = 0, force = false) => { const now = Date.now(); if (!force && now - lastProgress < 250) return; lastProgress = now; try { fs.writeFileSync(progressFile, JSON.stringify({ phase, frame, count, at: now, pid: process.pid })); } catch {} };
  const fail = e => { fs.writeFileSync(req.resultFile, JSON.stringify({ ok: false, error: String(e.message || e), diagnostics, timing: finishTiming() })); };
  try {
    const token = crypto.randomBytes(24).toString('hex');
    const nonce = crypto.randomBytes(24).toString('hex');
    const files = new Map([
      ['runtime/procedural-shader.js', { path: path.join(__dirname, '../../assets/creative-runtime/procedural-shader.js'), mime: 'text/javascript' }],
      ['runtime/gsap.js', { path: require.resolve('gsap/dist/gsap.min.js'), mime: 'text/javascript' }],
      ['runtime/three.module.js', { path: path.join(path.dirname(require.resolve('three')), 'three.module.js'), mime: 'text/javascript' }],
      ['runtime/three.core.js', { path: path.join(path.dirname(require.resolve('three')), 'three.core.js'), mime: 'text/javascript' }],
      ['runtime/three-global.js', { path: path.join(__dirname, '../../assets/creative-runtime/three-global.js'), mime: 'text/javascript' }],
      // Original Phanes stage kit (lit set, clay primitives, camera rig, seek-safe motion).
      ['runtime/stage-kit.js', { path: path.join(__dirname, '../../assets/creative-runtime/stage-kit.js'), mime: 'text/javascript' }],
      ['runtime/director-camera.js', { path: path.join(__dirname, '..', '..', 'engine', 'director-camera.js'), mime: 'text/javascript' }],
      // Creative Kit: tempo/sincronia/câmera/tipografia reutilizáveis (extraídos da produção "A linha")
      ['runtime/creative-kit.js', { path: path.join(__dirname, '../../assets/creative-runtime/creative-kit.js'), mime: 'text/javascript' }],
      // quadros pré-decodificados no lugar do seek de <video> (media-frame-source.js)
      ['runtime/media-frames.js', { path: path.join(__dirname, '../../assets/creative-runtime/media-frames.js'), mime: 'text/javascript' }],
      ['runtime/hyperframes-waapi.js', { path: path.join(__dirname, '../../vendor/professional/hyperframes-waapi.js'), mime: 'text/javascript' }],
      ['runtime/hyperframes-path-traveler.js', { path: path.join(__dirname, '../../vendor/professional/hyperframes-path-traveler.js'), mime: 'text/javascript' }]
    ]);
    for (const f of req.assets) files.set(`assets/${f.id}`, { path: f.path, mime: f.mime });
    // Árvores somente-leitura servidas por prefixo: addons oficiais do Three.js (loaders, ambientes, pós-processamento)
    // e a biblioteca visual embutida (modelos/HDRIs/ilustrações CC0). Sem "..", só extensões conhecidas.
    const TREES = [
      ['runtime/three-addons/', path.join(path.dirname(require.resolve('three')), '../examples/jsm'), { '.js': 'text/javascript' }],
      ['library/', path.join(__dirname, '../../assets/visual-library'), { '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.hdr': 'application/octet-stream', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json' }]
    ];
    const resolveFile = raw => {
      let rel; try { rel = decodeURIComponent(String(raw || '').split(/[?#]/)[0]); } catch { return null; }
      if (files.has(rel)) return files.get(rel);
      for (const [prefix, root, mimes] of TREES) {
        if (!rel.startsWith(prefix)) continue;
        const sub = rel.slice(prefix.length);
        if (!sub || sub.includes(String.fromCharCode(0)) || sub.split(/[\\/]/).some(p => p === '..' || p === '')) return null;
        const full = path.resolve(root, sub), mime = mimes[path.extname(full).toLowerCase()];
        if (!mime || !full.startsWith(path.resolve(root) + path.sep)) return null;
        try { if (!fs.statSync(full).isFile()) return null; } catch { return null; }
        return { path: full, mime };
      }
      return null;
    };
    for (const name of ['Inter-400', 'Inter-700', 'Inter-800', 'Inter-900', 'EBGaramond-400', 'EBGaramond-700', 'JetBrainsMono-400']) files.set(`assets/${name}.woff2`, { path: path.join(__dirname, '../../assets/fonts', `${name}.woff2`), mime: 'font/woff2' });
    let host, html;
    server = http.createServer((r, s) => {
      const relative = r.url?.startsWith(`/${token}/`) ? r.url.slice(token.length + 2) : null;
      s.setHeader('Access-Control-Allow-Origin', '*');
      s.setHeader('Cache-Control', 'no-store');
      s.setHeader('X-Content-Type-Options', 'nosniff');
      if (relative === 'host') { s.setHeader('Content-Type', 'text/html; charset=utf-8'); s.end(`<style>html,body{margin:0;background:transparent;overflow:hidden}iframe{border:0;width:100vw;height:100vh}</style><iframe sandbox="allow-scripts" src="${host}/composition"></iframe>`); return; }
      if (relative === 'composition') {
        s.setHeader('Content-Type', 'text/html; charset=utf-8');
        s.setHeader('Content-Security-Policy', `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}' ${host}/runtime/; style-src 'unsafe-inline'; img-src data: blob: ${host}/assets/ ${host}/library/; font-src ${host}/assets/; media-src ${host}/assets/; connect-src data: blob: ${host}/assets/ ${host}/library/; worker-src 'none'; frame-src about:; object-src 'none'; base-uri 'none'; form-action 'none'`);
        s.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), clipboard-read=(), clipboard-write=()');
        s.end(html); return;
      }
      const file = resolveFile(relative);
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
    const hardware = req.backend === 'hardware';
    browser = await puppeteer.launch({ executablePath: req.browserPath, headless: true, pipe: true, protocolTimeout: 15000, dumpio: Boolean(TRACE),
      env: Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'LOCALAPPDATA', 'USERPROFILE'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
      args: ['--enable-sandbox', '--deterministic-mode', '--disable-lcd-text', '--font-render-hinting=none', '--disable-threaded-animation', '--disable-threaded-scrolling', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-default-apps', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=128', '--force-color-profile=srgb', '--disable-gpu-shader-disk-cache',
        ...(hardware ? ['--enable-gpu'] : ['--use-gl=angle', '--use-angle=swiftshader'])] });
    const page = await browser.newPage();
    const gpuSession = await browser.target().createCDPSession();
    try {
      const { gpu } = await gpuSession.send('SystemInfo.getInfo');
      const renderer = String(gpu.auxAttributes?.glRenderer || '');
      const webgl2 = hardware ? await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: true });
        const extension = gl?.getExtension('WEBGL_debug_renderer_info');
        const actual = extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : null;
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
        return { available: Boolean(gl), renderer: actual };
      }) : { status: gpu.featureStatus?.webgl2 || 'unknown' };
      diagnostics.backend = { mode: hardware ? 'hardware' : 'software', renderer, webgl2, devices: gpu.devices.map(d => ({
        vendorId: d.vendorId, deviceId: d.deviceId, deviceString: d.deviceString, driverVersion: d.driverVersion
      })) };
      if (hardware && (!renderer || /swiftshader|warp|basic render|software|llvmpipe/i.test(`${renderer} ${webgl2.renderer || ''}`) || !webgl2.available)) {
        throw new Error('Hardware WebGL2 unavailable under Chromium GPU restrictions');
      }
    } catch (error) {
      if (hardware) throw new Error(`Hardware WebGL2 unavailable: ${error.message}`);
      diagnostics.backend = { mode: 'software', probeError: error.message };
    } finally { await gpuSession.detach().catch(() => {}); }
    timing.launchMs = Date.now() - tLaunch; const tLoad = Date.now(); progress('load', 0, 0, true);
    page.setDefaultTimeout(10000);
    // rascunho: a página é rasterizada direto na largura reduzida (captura/PNG ~4x mais baratos); o final continua 1:1
    await page.setViewport({ width: req.spec.width, height: req.spec.height, deviceScaleFactor: req.draft ? Math.max(.25, Math.min(1, req.width / req.spec.width)) : 1 });
    await page.setRequestInterception(true);
    page.on('request', r => {
      const url = r.url();
      if (url === `${new URL(host).origin}/favicon.ico`) { r.respond({ status: 204 }).catch(() => {}); return; }
      if (url === `${host}/host` || url === `${host}/composition` || (url.startsWith(`${host}/`) && resolveFile(url.slice(host.length + 1))) || url.startsWith('data:') || url.startsWith('blob:')) r.continue().catch(() => {});
      else { if (diagnostics.deniedRequests.length < 30) diagnostics.deniedRequests.push(url.slice(0, 180)); r.abort().catch(() => {}); }
    });
    page.on('pageerror', e => { if (diagnostics.errors.length < 30) diagnostics.errors.push(e.message); });
    if (TRACE) page.on('console', m => { try { fs.appendFileSync(path.join(req.framesDir, 'mf-trace.log'), `${Date.now()} page: ${m.text()}
`); } catch {} });
    await page.goto(`${host}/host`, { waitUntil: 'load' });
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
    if (TRACE) await frame.evaluate(() => { window.__mfTrace = true; });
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
    // Um <script type="module"> com await no topo (ex.: `await post(stage, …)` do creative/stage) define __creativeRender
    // só quando termina, depois do evento load. Sem esperar, a verificação abaixo corria contra ele e falhava conforme a
    // carga da máquina (verify-block-b-director: 3 de 3 com a máquina ociosa, verde com o console instrumentado).
    if (req.spec.mode !== 'modular') {
      await frame.waitForFunction(() => typeof window.__creativeRender === 'function' || Object.keys(window.__timelines || {}).length > 0
        || (!document.querySelector('script[type="module"]') && document.getAnimations().length > 0), { timeout: 3000 }).catch(() => {});
    }
    const contract = await frame.evaluate(async () => {
      window.__creativeWaapi.discover();
      window.__creativeWaapi.pause();
      await document.fonts.ready;
      await Promise.all(['400 32px Inter', '700 32px Inter', '800 32px Inter', '900 32px Inter', '400 32px "EB Garamond"', '700 32px "EB Garamond"', '400 32px "JetBrains Mono"'].map(f => document.fonts.load(f)));
      await Promise.all([...document.images].map(i => i.decode()));
      return { custom: typeof window.__creativeRender === 'function', timelines: Object.keys(window.__timelines || {}), waapi: document.getAnimations().length, native: Boolean(window.__TAURI__ || window.require || window.process) };
    });
    timing.loadMs = Date.now() - tLoad;
    if (contract.native || (!contract.custom && !contract.timelines.length && !contract.waapi)) throw new Error('Composition must implement __creativeRender(t, params), WAAPI animations or a paused HyperFrames timeline');
    // mf: { [índice do <video>]: { url, target, src } } = quadros pré-decodificados para este instante (ou null = seek real)
    const seekFrame = async (target, time, mf = null) => target.evaluate(async ({ t, mf }) => {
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
        const MF = window.__creativeMediaFrames, now = () => Performance.prototype.now.call(performance); // performance.now da página é o relógio da composição
        const report = { used: 0, seeks: 0, seekMs: 0, presentMs: 0, misses: [] };
        const realSeek = async v => {
          const target = MF.targetFor(v, t);
          if (Math.abs(MF.CT.get.call(v) - target) <= 0.001 && v.__presentedFor === target) return;
          const t0 = now(); report.seeks++;
          await MF.seek(v, target); // seeked + quadro apresentado conferido (media-frames.js)
          report.seekMs += now() - t0;
        };
        // vídeos são resolvidos ANTES do render (canvas que desenha o quadro do vídeo vê o quadro certo,
        // drawMedia do kit) e conferidos de novo depois (render pode criar/alterar <video>)
        const seekVideos = async phase => {
          for (const v of document.querySelectorAll('audio')) throw new Error('Composition audio must be placed on the canonical audio timeline');
          const vids = [...document.querySelectorAll('video')];
          for (let i = 0; i < vids.length; i++) {
            const v = vids[i];
            if (!v.muted) throw new Error('Composition audio must be placed on the canonical audio timeline');
            v.pause();
            // data-segments='[[t0, src0, rate?], ...]': o mesmo vídeo seguindo os cortes da edição (a partir de t0 toca desde src0)
            const target = MF.targetFor(v, t), p = mf?.[i];
            if (p && p.src === (v.currentSrc || v.src) && Math.abs(p.target - target) < 1e-9) {
              if (phase === 'pre') { const t0 = now(); MF.present(v, p.frame, target); report.presentMs += now() - t0; report.used++; }
              // aparece no DOM (não só via canvas): o próprio elemento precisa mostrar o quadro; coberto: sai da captura
              else if (MF.domVisible(v)) await realSeek(v); else MF.park(v);
            } else { MF.clear(v); await realSeek(v); }
          }
        };
        MF.unparkAll(); // a composição sempre vê o estilo original
        await seekVideos('pre');
        if (window.__mfTrace) console.log('render', t);
        if (window.__creativeRender) await window.__creativeRender(t, window.__creativeParams);
        if (window.__mfTrace) console.log('post', t);
        await Promise.all(pending);
        window.__creativeWaapi.seek({ time: t });
        await seekVideos('post');
        if (window.__mfTrace) console.log('done', t);
        report.misses = MF.takeMisses();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (window.__mfTrace) console.log('raf', t);
        return report;
      }, { t: time, mf });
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
    // mfs: Map(frame da composição/camada → mapa de quadros pré-decodificados) ou null (seek real)
    let lastMisses = [];
    const account = (r, f) => { if (!r) return; timing.videoSeekMs += r.seekMs; timing.videoSeeks += r.seeks; timing.mediaPresentMs += r.presentMs; timing.mediaFramesUsed += r.used; if (r.misses.length) lastMisses.push({ frame: f, videos: r.misses }); };
    const renderAt = async (time, mfs = null) => {
      const tSeek = Date.now(); lastMisses = [];
      account(await seekFrame(frame, time, mfs?.get(frame) || null), frame);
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
        account(await seekFrame(child, Math.max(0, Math.min(layer.duration - 0.00001, time - layer.start)), mfs?.get(child) || null), child);
      }
      const tCap = Date.now(); timing.seekMs += tCap - tSeek; timing.frames++;
      if (TRACE) fs.appendFileSync(path.join(req.framesDir, 'mf-trace.log'), `${Date.now()} capture ${time}
`);
      const png = Buffer.from(await page.screenshot({ type: 'png', omitBackground: true, optimizeForSpeed: true }));
      if (TRACE) fs.appendFileSync(path.join(req.framesDir, 'mf-trace.log'), `${Date.now()} captured
`);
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
    // look: instantes pedidos pelo agente (iteração visual rápida); senão início/meio/fim
    const samples = Array.isArray(req.times) && req.times.length ? [...new Set(req.times.map(Number).filter(t => Number.isFinite(t) && t >= 0 && t <= req.spec.duration))] : [...new Set([req.start, (req.start + req.end) / 2, Math.max(req.start, req.end - 1 / req.spec.fps)])];
    const baseline = [];
    for (let i = 0; i < samples.length; i++) {
      const png = await renderAt(samples[i]); baseline.push(sha(png));
      const file = path.join(req.framesDir, `sample-${i}.png`); fs.writeFileSync(file, png);
      diagnostics.frames.push({ time: samples[i], file, hash: sha(png) });
    }
    // Reverse order detects state accumulation, not just a stable first frame.
    for (let i = samples.length - 1; i >= 0; i--) {
      if (req.times && i !== 0 && i !== samples.length - 1) continue;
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
    const count = Math.max(1, Math.ceil((req.end - req.start) * req.spec.fps - 1e-7));
    // ---------- quadros de mídia pré-decodificados (media-frame-source.js) ----------
    // Plano: quais quadros da ORIGEM cada <video> mostra em cada quadro do bloco (mesma regra do seek).
    // Cada vídeo é decodificado em sequência por FFmpeg com janela limitada; antes do bloco, a equivalência
    // com o seek real do Chromium é conferida no próprio sandbox (quadro escolhido vs vizinhos ±1).
    // Qualquer dúvida → este vídeo (ou o bloco) volta ao seek real, e o motivo fica em diagnostics.media.
    const media = { mode: 'seek', reason: null, videos: [] }; diagnostics.media = media;
    const trace = TRACE ? m => fs.appendFileSync(path.join(req.framesDir, 'mf-trace.log'), `${Date.now()} ${m} ${streams.map(s => s.stream ? `[bytes ${(s.stream.bytes / 1048576).toFixed(0)} ready ${s.stream.ready.size} paused ${s.stream.paused} dec ${s.stream.decoded} run ${s.stream.runIndex}]` : '').join('')}
`) : () => {};
    const streams = [];
    // quadro → argumento do evaluate (CDP, já usado para tudo no sandbox): pixels crus em base64.
    // Nada de rota HTTP nova nem decodificação de imagem no Chromium (o cache de imagens decodificadas
    // não é liberado dentro do Job e o renderer estourava a memória; medido).
    const pack = (buf, st) => ({ b64: buf.toString('base64'), w: st.width, h: st.height, rgba: st.kind === 'rgba' });
    const times = Array.from({ length: count }, (_, n) => req.start + n / req.spec.fps);
    const targetsOf = [{ f: frame, tOf: t => t }, ...layerFrames.map(({ frame: f, layer }) => ({ f, tOf: t => Math.max(0, Math.min(layer.duration - 0.00001, t - layer.start)) }))];
    const startStream = (s, color = {}) => { s.stream?.close(); s.stream = new FrameStream({ ffmpeg: req.ffmpegPath, file: s.asset.path, idx: s.idx, uses: s.uses, scale: s.scale, color, threads: 1, ...(req.mediaWindowMB ? { windowBytes: req.mediaWindowMB * 1048576 } : {}) }); };
    // hipótese de cor vencedora por arquivo (hash): começa por ela no próximo bloco; a verificação continua obrigatória
    const colorMemo = hash => path.join(req.mediaIndexDir || req.framesDir, `${hash}.color.json`);
    const readMemo = hash => { try { return JSON.parse(fs.readFileSync(colorMemo(hash), 'utf8')).hypothesis; } catch { return null; } };
    if (!req.mediaFrames) media.reason = 'disabled (default; experimental opt-in mediaFrames=true)';
    else if (!req.ffprobePath) media.reason = 'ffprobe unavailable';
    else {
      const tVerify = Date.now();
      try {
        const scale = req.draft ? Math.max(.25, Math.min(1, req.width / req.spec.width)) : 1;
        const prefix = `${host}/assets/`;
        for (const { f, tOf } of targetsOf) {
          const inv = await f.evaluate(ts => window.__creativeMediaFrames?.plan(ts) || [], times.map(tOf));
          for (const v of inv) {
            const id = v.src?.startsWith(prefix) ? decodeURIComponent(v.src.slice(prefix.length)) : null;
            const asset = id && req.assets.find(a => a.id === id);
            if (!asset || !/^video\//.test(asset.mime) || !v.w) { media.videos.push({ index: v.index, mode: 'seek', reason: !asset ? 'source is not a declared asset' : !v.w ? 'metadata unavailable' : 'not a video asset' }); continue; }
            const idx = await mediaIndex(req.ffprobePath, asset.path, asset.hash, req.mediaIndexDir);
            const s = { f, index: v.index, src: v.src, asset, idx, targets: v.targets, uses: v.targets.map(T => frameAt(idx.pts, T)), scale, stream: null, disabled: null, report: { index: v.index, asset: asset.id, mode: 'frames' } };
            startStream(s, readMemo(asset.hash) || {}); streams.push(s);
          }
        }
        // verificação no sandbox: seek real vs quadro escolhido e vizinhos, no primeiro e no último uso do bloco,
        // para cada hipótese de cor até uma passar (desalinhamento temporal reprova na hora: nunca troca de quadro)
        for (const s of streams) {
          const checks = [...new Set([0, s.uses.length - 1])], tried = [];
          for (const hyp of colorHypotheses(s.idx, readMemo(s.asset.hash))) {
            const results = [];
            for (const k of checks) {
              const fi = s.uses[k], cand = [fi - 1, fi, fi + 1].filter(x => x >= 0 && x < s.idx.pts.length);
              // sempre em escala 1: alinhamento e cor são do decodificador; a redução do rascunho é a mesma cadeia + scale
              const probe = new FrameStream({ ffmpeg: req.ffmpegPath, file: s.asset.path, idx: s.idx, uses: cand, scale: 1, color: hyp, threads: 1 });
              const frames = [];
              try { for (let j = 0; j < cand.length; j++) frames.push(pack(await probe.take(j), probe)); } finally { probe.close(); }
              const d = await s.f.evaluate(async o => window.__creativeMediaFrames.compare(o), { index: s.index, target: s.targets[k], frames, debug: Boolean(process.env.CREATIVE_MF_DEBUG) });
              if (d.shots) d.shots.forEach((u, j) => fs.writeFileSync(path.join(req.framesDir, `mf-debug-${k}-${tried.length}-${j}.png`), Buffer.from(u.split(',')[1], 'base64')));
              const at = cand.indexOf(fi), mine = d.diffs[at], others = d.diffs.filter((_, j) => j !== at);
              // alinhado: nenhum vizinho fica mais perto do seek real; fiel: diferença média pequena (arredondamento de cor)
              results.push({ k, sourceFrame: fi, target: +s.targets[k].toFixed(6), presented: d.presented, means: d.means, diff: +mine.toFixed(3), neighbors: others.map(x => +x.toFixed(3)), aligned: others.every(x => x >= mine - 0.02) && (d.presented == null || Math.abs(d.presented - s.idx.pts[fi]) < 0.0005), faithful: mine <= 2 });
            }
            tried.push({ hypothesis: hyp, results });
            if (results.every(r => r.aligned && r.faithful)) {
              if (JSON.stringify(hyp) !== JSON.stringify(s.stream.hypothesis)) startStream(s, hyp);
              try { fs.mkdirSync(path.dirname(colorMemo(s.asset.hash)), { recursive: true }); fs.writeFileSync(colorMemo(s.asset.hash), JSON.stringify({ hypothesis: hyp, at: new Date().toISOString() })); } catch {}
              break;
            }
            if (results.some(r => !r.aligned)) break;
          }
          const last = tried[tried.length - 1];
          s.report.verify = last.results; s.report.hypothesesTried = tried.length; s.report.color = colorFilter(s.idx, last.hypothesis);
          if (!last.results.every(r => r.aligned && r.faithful)) { s.disabled = `equivalence check failed: ${JSON.stringify(tried.map(x => ({ h: x.hypothesis, r: x.results.map(r => [r.diff, r.neighbors, r.aligned]) })))}`; s.report.mode = 'seek'; s.report.reason = s.disabled.slice(0, 900); s.stream.close(); }
        }
        if (streams.some(s => !s.disabled)) media.mode = 'frames';
        else media.reason ||= streams.length ? 'no video passed the equivalence check' : 'no declared video assets in use';
      } catch (e) { media.mode = 'seek'; media.reason = `media frames unavailable: ${String(e.message || e).slice(0, 300)}`; for (const s of streams) { s.stream?.close(); s.disabled ||= 'planning failed'; } }
      timing.mediaVerifyMs = Date.now() - tVerify;
    }
    const provide = async n => {
      if (media.mode !== 'frames') return null;
      const t0 = Date.now(), mfs = new Map();
      for (const s of streams) {
        if (s.disabled) continue;
        const buf = await s.stream.take(n);
        if (!mfs.has(s.f)) mfs.set(s.f, {});
        mfs.get(s.f)[s.index] = { frame: pack(buf, s.stream), target: s.targets[n], src: s.src };
      }
      timing.mediaWaitMs += Date.now() - t0;
      return { mfs };
    };
    encoder = spawn(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-vcodec', 'png', '-framerate', `${req.spec.fpsRate?.num || req.spec.fps}/${req.spec.fpsRate?.den || 1}`, '-i', 'pipe:0', '-an', '-c:v', 'libvpx-vp9', '-lossless', '1', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-lag-in-frames', '0', '-row-mt', '1', '-threads', '2', '-f', 'webm', req.outputFile], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; encoder.stderr.on('data', b => { err = (err + b).slice(-3000); });
    const done = once(encoder, 'close');
    let encoderClosed = false; encoder.on('close', () => { encoderClosed = true; });
    encoder.stdin.on('error', () => {});
    progress('frames', 0, count, true);
    await frame.evaluate(() => { window.__textProbe?.splice(0); }).catch(() => {});
    for (const { frame: child } of layerFrames) await child.evaluate(() => { window.__textProbe?.splice(0); }).catch(() => {});
    for (let n = 0; n < count; n++) {
      progress('frames', n, count);
      trace(`frame ${n} provide`);
      const supply = await provide(n);
      trace(`frame ${n} render`);
      let png = await renderAt(times[n], supply?.mfs);
      trace(`frame ${n} rendered`);
      if (lastMisses.length) {
        // a composição usou um <video> por um caminho que não sabemos substituir: refaz com seek real e desliga esses vídeos no bloco
        for (const m of lastMisses) for (const i of m.videos) for (const s of streams) if (s.f === m.frame && s.index === i && !s.disabled) { s.disabled = `unsupported use at ${times[n].toFixed(3)} s`; s.report.mode = 'seek'; s.report.reason = s.disabled; }
        for (const s of streams) if (s.disabled && s.stream) { Object.assign(s.report, s.stream.stats()); s.stream.close(); s.stream = null; }
        png = await renderAt(times[n], null); timing.missRerenders = (timing.missRerenders || 0) + 1;
      }
      await trackText(times[n]);
      if (encoderClosed) throw new Error(`Composition encoder exited early at frame ${n}/${count}: ${err.trim() || 'no stderr (likely memory limit of the sandbox job)'}`);
      if (!encoder.stdin.write(png)) { const tw = Date.now(); await once(encoder.stdin, 'drain'); timing.encodeWaitMs += Date.now() - tw; }
    }
    for (const s of streams) { if (s.stream) Object.assign(s.report, s.stream.stats()); s.stream?.close(); }
    media.videos.push(...streams.map(s => s.report));
    progress('encode', count, count, true);
    encoder.stdin.end();
    const [code] = await done;
    if (code !== 0) throw new Error(`Composition encoder failed: ${err}`);
    if (diagnostics.errors.length || diagnostics.deniedRequests.length) throw new Error('Composition failed during render; see diagnostics');
    // intervalos de visibilidade de cada texto (tempo da composição; o fim inclui o último quadro)
    diagnostics.textSpans = [...closedSpans, ...textSpans.values()].map(o => ({ text: o.text.slice(0, 160), start: +o.start.toFixed(3), end: +(o.end + 1 / req.spec.fps).toFixed(3), px: Math.round(o.px) })).sort((a, b) => a.start - b.start).slice(0, 2000);
    const outputDigest = crypto.createHash('sha256');
    for await (const block of fs.createReadStream(req.outputFile)) outputDigest.update(block);
    fs.writeFileSync(req.resultFile, JSON.stringify({ ok: true, diagnostics, contract, frameCount: count, bytes: fs.statSync(req.outputFile).size, outputHash: outputDigest.digest('hex'), timing: finishTiming() }));
  } catch (e) { fail(e); process.exitCode = 1; }
  finally { encoder?.kill(); await browser?.close().catch(() => {}); server?.closeAllConnections(); server?.close(); }
}
if (require.main === module) main(process.argv[2]).catch(e => { console.error(e.message); process.exitCode = 1; });
