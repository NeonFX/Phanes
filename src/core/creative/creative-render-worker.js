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
      ['runtime/gsap-module.js', { path: path.join(__dirname, '../../assets/creative-runtime/gsap-module.js'), mime: 'text/javascript' }],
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
        // peça sem WebGL: desenho direto em CPU; a GPU emulada custa ~10× por captura e só é necessária para WebGL
        ...(hardware ? ['--enable-gpu'] : req.raster === 'cpu' ? ['--disable-gpu'] : ['--use-gl=angle', '--use-angle=swiftshader'])] });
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
    await page.setViewport({ width: req.spec.width, height: req.spec.height, deviceScaleFactor: req.scan ? Math.max(.1, Math.min(1, 192 / Math.max(req.spec.width, req.spec.height))) : req.draft ? Math.max(.25, Math.min(1, req.width / req.spec.width)) : 1 });
    await page.setRequestInterception(true);
    page.on('request', r => {
      const url = r.url();
      if (url === `${new URL(host).origin}/favicon.ico`) { r.respond({ status: 204 }).catch(() => {}); return; }
      if (url === `${host}/host` || url === `${host}/composition` || (url.startsWith(`${host}/`) && resolveFile(url.slice(host.length + 1))) || url.startsWith('data:') || url.startsWith('blob:')) r.continue().catch(() => {});
      else { if (diagnostics.deniedRequests.length < 30) diagnostics.deniedRequests.push(url.slice(0, 180)); r.abort().catch(() => {}); }
    });
    page.on('pageerror', e => {
      if (diagnostics.errors.length >= 30) return;
      // linha e coluna dentro do documento da composição, quando o navegador informa (a pilha cita o endereço interno)
      const at = /\/composition:(\d+):(\d+)/.exec(String(e.stack || ''));
      const message = String(e.message || e).replace(/\s*https?:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\/\S*/g, '').trim();
      diagnostics.errors.push(`${message}${at ? ` (linha ${at[1]}, coluna ${at[2]} do documento montado)` : ''}`.slice(0, 500));
    });
    if (TRACE) page.on('console', m => { try { fs.appendFileSync(path.join(req.framesDir, 'mf-trace.log'), `${Date.now()} page: ${m.text()}
`); } catch {} });
    // will-change: transform (scale, rotate, translate) faz o Chromium guardar o desenho da camada na escala em que ela foi
    // pintada pela primeira vez e só esticar o bitmap depois: o mesmo instante sai mais ou menos nítido conforme o que foi
    // visitado antes (medido: título com scale 1,05→1, 26 mil pixels, Δ101). Trocado por will-change: filter, que mantém o
    // contexto de empilhamento e o bloco de contenção, mas é redesenhado na escala exata de cada quadro.
    const steadyRaster = () => {
      const bad = /\b(transform|scale|rotate|translate)\b/, fix = v => [...new Set(v.split(',').map(x => bad.test(x) ? 'filter' : x.trim()))].join(', ');
      const walk = rules => { for (const r of rules || []) { if (r.style && bad.test(r.style.willChange || '')) r.style.setProperty('will-change', fix(r.style.willChange), r.style.getPropertyPriority('will-change')); if (r.cssRules) walk(r.cssRules); } };
      for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch { /* folha sem acesso */ } }
      for (const e of document.querySelectorAll('[style*="will-change"]')) if (bad.test(e.style.willChange)) e.style.willChange = fix(e.style.willChange);
    };
    await page.goto(`${host}/host`, { waitUntil: 'load' });
    const frame = page.frames().find(f => f.url() === `${host}/composition`);
    if (!frame) throw new Error('Sandbox frame unavailable');
    const layerFrames = [];
    if (req.spec.mode === 'modular') {
      const all = await frame.evaluate(() => window.__creativeLayers || []);
      if (all.length > 24) throw new Error('Layer limit exceeded');
      // bloco de um vídeo em cenas: só as camadas que aparecem neste trecho são carregadas (req.layerIds, do engine)
      const layers = Array.isArray(req.layerIds) ? all.filter(l => req.layerIds.includes(l.id)) : all;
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
        await lf.evaluate(steadyRaster).catch(() => {});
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
    let spanStep = 1 / req.spec.fps; // a passada rápida amostra mais espaçado
    const trackText = async time => {
      const items = await frame.evaluate(collectText).catch(() => []);
      for (const { frame: child } of layerFrames) items.push(...await child.evaluate(collectText).catch(() => []));
      const seen = new Map();
      for (const [raw, px, alpha] of items) {
        const t = raw.replace(/\s+/g, ' ').trim(); if (t.replace(/[^\p{L}\p{N}]/gu, '').length < 2 || px < minPx || !(alpha >= 0.35)) continue;
        seen.set(t, Math.max(seen.get(t) || 0, px));
      }
      const step = spanStep;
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
    await frame.evaluate(steadyRaster).catch(() => {});
    const contract = await frame.evaluate(async () => {
      window.__creativeWaapi.discover();
      window.__creativeWaapi.pause();
      await document.fonts.ready;
      await Promise.all(['400 32px Inter', '700 32px Inter', '800 32px Inter', '900 32px Inter', '400 32px "EB Garamond"', '700 32px "EB Garamond"', '400 32px "JetBrains Mono"'].map(f => document.fonts.load(f)));
      await Promise.all([...document.images].map(i => i.decode()));
      return { custom: typeof window.__creativeRender === 'function', timelines: Object.keys(window.__timelines || {}), waapi: document.getAnimations().length, native: Boolean(window.__TAURI__ || window.require || window.process) };
    });
    timing.loadMs = Date.now() - tLoad;
    if (contract.native || (!contract.custom && !contract.timelines.length && !contract.waapi)) {
      if (diagnostics.errors.length) throw new Error(`Composition script error (nothing registered a timeline or __creativeRender because the script stopped): ${diagnostics.errors.slice(0, 3).join('; ')}`);
      if (diagnostics.deniedRequests.length) throw new Error(`Blocked requests (no network inside the render; only declared assets and the bundled gsap, three and creative/* modules load): ${diagnostics.deniedRequests.slice(0, 5).join(', ')}`);
      throw new Error('Composition must implement __creativeRender(t, params), WAAPI animations or a paused HyperFrames timeline');
    }
    // Checagem de quadro (aviso, nunca bloqueia): texto cortado pela borda e texto sem contraste com o fundo.
    // Só texto do DOM: o que é desenhado em canvas não tem caixa nem cor de fundo para medir.
    const collectLayout = () => {
      const W = innerWidth, H = innerHeight, out = [];
      const rgba = v => { const m = /rgba?\(([^)]+)\)/.exec(v || ''); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(parseFloat); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
      const lum = c => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
      const ratio = (a, b) => { const la = lum(a), lb = lum(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
      const hex = c => '#' + c.slice(0, 3).map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n = 0; const lines = [];
      for (let node = walker.nextNode(); node && n < 200; node = walker.nextNode()) {
        const txt = node.nodeValue.replace(/\s+/g, ' ').trim(); if (txt.replace(/[^\p{L}\p{N}]/gu, '').length < 2) continue;
        const el = node.parentElement; if (!el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue; n++;
        if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        const cs = getComputedStyle(el); const px = parseFloat(cs.fontSize) || 10;
        let op = 1; const masks = []; for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); op *= parseFloat(s.opacity); if (e !== document.body && e !== document.documentElement && /hidden|clip/.test(s.overflow)) masks.push(e.getBoundingClientRect()); }
        if (op < 0.9) continue; // em transição (entrando ou saindo): não é o estado a julgar
        const range = document.createRange(); range.selectNodeContents(node); const full = range.getBoundingClientRect(); if (!full.width || !full.height) continue;
        // o que um contêiner recorta de propósito (overflow:hidden) não conta: mede-se a parte que ele deixa aparecer
        const r = masks.reduce((a, m) => ({ left: Math.max(a.left, m.left), top: Math.max(a.top, m.top), right: Math.min(a.right, m.right), bottom: Math.min(a.bottom, m.bottom) }), { left: full.left, top: full.top, right: full.right, bottom: full.bottom });
        r.width = r.right - r.left; r.height = r.bottom - r.top; if (r.width <= 1 || r.height <= 1) continue;
        const iw = Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0)), ih = Math.max(0, Math.min(r.bottom, H) - Math.max(r.top, 0));
        const visible = (iw * ih) / (r.width * r.height);
        const item = { text: txt.slice(0, 60), px: Math.round(px), visible: +visible.toFixed(2) };
        // parte para fora do quadro (sem ancestral que recorte de propósito); totalmente fora é entrada/saída, não defeito
        if (visible > 0.02 && visible < 0.9) item.cut = { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) };
        // contraste: só com fundo de cor sólida conhecida (imagem ou degradê no caminho: não dá para medir daqui)
        const fg = rgba(cs.color); let bg = null, unknown = false;
        for (let e = el; e && !bg && !unknown; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage && s.backgroundImage !== 'none') unknown = true; else { const c = rgba(s.backgroundColor); if (c && c[3] >= 0.95) bg = c; else if (c && c[3] > 0.05) unknown = true; } }
        // o que está pintado ATRÁS do texto pode ser um irmão (bloco de cor, íris, cartão), não um ancestral: confere
        // pelo ponto central. Só avisa quando os dois caminhos dão o mesmo fundo; divergiu, não dá para afirmar.
        if (bg && !unknown) {
          const cx = Math.min(W - 1, Math.max(0, (r.left + r.right) / 2)), cy = Math.min(H - 1, Math.max(0, (r.top + r.bottom) / 2)); let hit = null, painted = false;
          for (const e of document.elementsFromPoint(cx, cy)) { if (e === el || el.contains(e)) painted = true; const st = getComputedStyle(e); if (/^(IMG|VIDEO|CANVAS|SVG|svg)$/.test(e.tagName) || (st.backgroundImage && st.backgroundImage !== 'none')) { hit = 'x'; break; } const c = rgba(st.backgroundColor); if (c && c[3] >= 0.95) { hit = c; break; } if (c && c[3] > 0.05) { hit = 'x'; break; } }
          // painted: o texto está mesmo pintado ali (recortado por clip-path ou máscara, ainda não apareceu)
          if (!painted || !hit || hit === 'x' || hex(hit) !== hex(bg)) unknown = true;
        }
        // texto que sai do cartão: ancestral mais próximo com fundo ou borda próprios e sem recorte
        for (let e = el; e && e !== document.body && !masks.length; e = e.parentElement) {
          const st = getComputedStyle(e), c = rgba(st.backgroundColor), boxed = (c && c[3] > 0.2) || parseFloat(st.borderTopWidth) > 0 || (st.backgroundImage && st.backgroundImage !== 'none'); if (!boxed) continue;
          const b = e.getBoundingClientRect(), over = Math.max(full.right - b.right, b.left - full.left, 0), overV = Math.max(full.bottom - b.bottom, b.top - full.top, 0);
          if (b.width > 40 && (over > Math.max(6, full.width * 0.06) || overV > Math.max(6, full.height * 0.25))) item.overflow = { box: { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom) }, by: Math.round(Math.max(over, overV)) };
          break;
        }
        if (visible > 0.5 && fg && fg[3] >= 0.5) for (const q of range.getClientRects()) if (q.width > 2 && q.height > 2) lines.push({ el, item, left: Math.max(q.left, r.left), top: Math.max(q.top + q.height * 0.2, r.top), right: Math.min(q.right, r.right), bottom: Math.min(q.bottom - q.height * 0.2, r.bottom) });
        if (visible > 0.1 && fg && fg[3] >= 0.9 && bg && !unknown && !/gradient|url/.test(cs.backgroundImage) && cs.webkitTextFillColor === cs.color) {
          const k = ratio(fg, bg), need = px >= 32 ? 3 : 4.5;
          if (k < need) { const white = ratio([255, 255, 255], bg), black = ratio([0, 0, 0], bg), to = white >= black ? [255, 255, 255] : [0, 0, 0]; let fix = to; /* a própria cor, levada em direção ao claro ou ao escuro até passar */ for (let m = 0.1; m <= 1; m += 0.1) { const c = fg.slice(0, 3).map((v, i) => v + (to[i] - v) * m); if (ratio(c, bg) >= need) { fix = c; break; } } item.contrast = { ratio: +k.toFixed(2), need, color: hex(fg), background: hex(bg), suggestedColor: hex(fix) }; }
        }
        // tamanho que chega ao vídeo (com a escala dos ancestrais): abaixo de ~24 px em 1080p ninguém lê
        const shown = px * (el.offsetHeight ? el.getBoundingClientRect().height / el.offsetHeight : 1), floor = H > W ? W * 0.0407 : Math.min(W, H) * 0.0259; /* horizontal: 28 px em 1080 de altura (o apoio mínimo do manual) */ // vertical é visto no celular: 44 px em 1080 de largura, o mesmo número do manual
        if (visible > 0.9 && shown < floor) item.small = { shown: Math.round(shown), floor: Math.round(floor) };
        // recortado por um contêiner (máscara de revelação): no meio do caminho é transição; parado assim é defeito (o worker mede a duração)
        if (masks.length && visible > 0.9) { const gt = full.top + full.height * 0.18, gb = full.bottom - full.height * 0.12, gh = Math.max(1, gb - gt); /* caixa dos glifos, sem a folga da entrelinha */ const part = (r.width * Math.max(0, Math.min(r.bottom, gb) - Math.max(r.top, gt))) / (full.width * gh); if (part > 0.08 && part < 0.85) item.masked = +part.toFixed(2); }
        if (item.cut || item.contrast || item.overflow || item.small || item.masked) out.push(item);
      }
      // palavras coladas: palavras animadas uma a uma (um elemento por palavra) em que o espaço entre duas sumiu
      for (const parent of document.querySelectorAll('body *')) {
        const kids = [...parent.children]; if (kids.length < 3 || kids.length > 40) continue;
        const words = kids.map(k => { const t = k.children.length ? '' : (k.textContent || ''); return /^[\p{L}\p{N}][\p{L}\p{N}.,!?:;%$'’-]*$/u.test(t.trim()) && t.trim().length >= 2 ? { k, t, r: k.getBoundingClientRect(), fs: parseFloat(getComputedStyle(k).fontSize) || 10 } : null; });
        if (words.filter(Boolean).length < 3) continue;
        const gaps = []; for (let i = 0; i + 1 < words.length; i++) { const a = words[i], b = words[i + 1]; if (!a || !b || !a.r.width || !b.r.width || Math.abs(a.r.top - b.r.top) > a.fs * 0.5) continue; gaps.push({ a, b, gap: (b.r.left - a.r.right) / a.fs }); }
        if (!gaps.some(g => g.gap >= 0.15)) continue; // sem nenhum espaço entre as partes: é divisão por letra ou sílaba, não por palavra
        for (const g of gaps) if (g.gap < 0.04 && g.gap > -0.2 && !/\s$/.test(g.a.t) && !/^\s/.test(g.b.t) && !/-$/.test(g.a.t.trim())) {
          let op = 1; for (let e = g.a.k; e; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity); if (op < 0.9) continue;
          out.push({ text: (g.a.t.trim() + g.b.t.trim()).slice(0, 60), px: Math.round(g.a.fs), glued: { first: g.a.t.trim(), second: g.b.t.trim() } });
        }
      }
      // os dois precisam estar pintados naquele ponto: um atrás de uma placa opaca, recortado ou fora da pilha não conta
      const bothSeen = (ea, eb, x, y) => { let sa = false, sb = false; for (const e of document.elementsFromPoint(x, y)) { if (e === ea || ea.contains(e)) sa = true; if (e === eb || eb.contains(e)) sb = true; if (sa && sb) return true; if (e === ea || e === eb || e.contains(ea) && e.contains(eb)) continue; const st = getComputedStyle(e), c = rgba(st.backgroundColor); if ((c && c[3] >= 0.5) || (st.backgroundImage && st.backgroundImage !== 'none') || /^(IMG|VIDEO|CANVAS)$/.test(e.tagName)) return false; } return false; };
      // texto por cima de texto: linhas de elementos diferentes que ocupam o mesmo lugar (entrelinha apertada não conta)
      for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
        const a = lines[i], b = lines[j]; if (a.el === b.el || a.item.overlap || a.el.contains(b.el) || b.el.contains(a.el) || a.el.parentElement === b.el.parentElement && a.item.text === b.item.text) continue;
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); if (w <= 0 || h <= 0) continue;
        const ha = a.bottom - a.top, hb = b.bottom - b.top, small = Math.min((a.right - a.left) * ha, (b.right - b.left) * hb);
        if (h > Math.min(ha, hb) * 0.5 && w * h > small * 0.4 && bothSeen(a.el, b.el, Math.max(a.left, b.left) + w / 2, Math.max(a.top, b.top) + h / 2)) { a.item.overlap = { with: b.item.text }; if (!out.includes(a.item)) out.push(a.item); }
      }
      // desenho por cima de texto: uma forma pintada (não texto) cobre parte da linha. Pontos em duas alturas da linha, a cada meia letra; coberta inteira não conta (está atrás de uma placa de propósito)
      { const memo = new Map(), hasText = new Map(), paints = e => { if (memo.has(e)) return memo.get(e); const v = paints0(e); memo.set(e, v); return v; }, texty = e => { if (hasText.has(e)) return hasText.get(e); const v = [...e.childNodes].some(c => c.nodeType === 3 && c.textContent.trim()); hasText.set(e, v); return v; }; const paints0 = e => { let op = 1; for (let p = e; p && p.nodeType === 1; p = p.parentElement) op *= parseFloat(getComputedStyle(p).opacity); if (op < 0.5) return false; const st = getComputedStyle(e); for (let p = e; p && p.nodeType === 1; p = p.parentElement) { const q = p === e ? st : getComputedStyle(p); if ((q.mixBlendMode && q.mixBlendMode !== 'normal') || (q.mask && q.mask !== 'none' && !/^none/.test(q.mask)) || (q.filter && /blur/.test(q.filter))) return false; } if (e instanceof SVGElement) { if (/^(svg|g|text|tspan|textPath)$/i.test(e.tagName)) return false; const f = rgba(st.fill), s = rgba(st.stroke); return (f && f[3] * parseFloat(st.fillOpacity || 1) >= 0.5) || (st.stroke !== 'none' && s && s[3] * parseFloat(st.strokeOpacity || 1) >= 0.5 && parseFloat(st.strokeWidth) >= 6); /* degradê ou padrão (fill url) não conta: não dá para saber o quanto tapa */ } const c = rgba(st.backgroundColor); return (c && c[3] >= 0.5) || (st.backgroundImage && st.backgroundImage !== 'none') || /^(IMG|VIDEO|CANVAS)$/.test(e.tagName); };
        const name = e => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/)[0] : e.className && e.className.baseVal ? '.' + e.className.baseVal.trim().split(/\s+/)[0] : '');
        const tone = e => { const st = getComputedStyle(e); return e instanceof SVGElement ? (st.fill !== 'none' ? rgba(st.fill) : rgba(st.stroke)) : rgba(st.backgroundColor); };
        for (const l of lines) { if (l.item.covered || l.right - l.left < 24) continue; const h = l.bottom - l.top, cols = Math.max(5, Math.min(48, Math.round((l.right - l.left) / Math.max(6, h * 0.3)))), fg = rgba(getComputedStyle(l.el).color); let hit = 0, under = 0, seen = 0, by = null, below = null, behind = false; /* behind: uma placa inteira (a cena seguinte) está na frente da linha; ela não aparece */
          for (const ry of [0.2, 0.8, 1.08]) { const y = l.top + h * ry; /* a última fileira fica na linha de base: pega o desenho que encosta por baixo */ if (y < 0 || y >= H) continue; for (let k = 0; k < cols; k++) { const x = l.left + (l.right - l.left) * (k + 0.5) / cols; if (x < 0 || x >= W) continue; seen++; let passed = false;
            for (const e of document.elementsFromPoint(x, y)) { if (e === l.el || l.el.contains(e)) { passed = true; continue; } if (e.contains(l.el)) { if (passed && paints(e)) break; continue; } if (texty(e)) continue; if (!paints(e)) continue; { const b = e.getBoundingClientRect(); if (b.height < h * 0.6) continue; /* traço fino: sublinhado, risco */ if (b.left <= l.left + 2 && b.right >= l.right - 2 && b.top <= l.top + 2 && b.bottom >= l.bottom - 2) { if (!passed) behind = true; break; } /* placa ou moldura que envolve a linha inteira: é onde o texto está apoiado, e o que fica atrás dela não aparece */ }
              if (!passed) { hit++; by = by || e; } else { const c = tone(e); if (fg && c && ratio(fg, c) < 2) { under++; below = below || e; } } break; } } }
          // por cima: parte da linha tapada. Por baixo: o texto está na frente, mas parte dele cai sobre uma forma de cor parecida com a dele
          if (behind) continue; if (seen >= cols && hit >= 2 && hit <= seen * 0.8) { l.item.covered = { by: name(by), part: +(hit / seen).toFixed(2), where: 'over' }; if (!out.includes(l.item)) out.push(l.item); }
          else if (seen >= cols && under >= 2 && under <= seen * 0.8) { l.item.covered = { by: name(below), part: +(under / seen).toFixed(2), where: 'under' }; if (!out.includes(l.item)) out.push(l.item); } } }
      // referência SVG quebrada: <use> que aponta para um id que não existe, ou que não ocupa área nenhuma
      for (const u of document.querySelectorAll('use')) { if (u.closest('defs,symbol,pattern,clipPath,mask') || (u.checkVisibility && !u.checkVisibility())) continue; const ref = u.getAttribute('href') || u.getAttribute('xlink:href') || ''; if (!ref.startsWith('#')) { out.push({ text: `<use href="${ref.slice(0, 40)}">`, px: 0, use: { reason: 'external' } }); continue; } const target = document.getElementById(ref.slice(1)); let area = 1; try { const b = u.getBBox(); area = b.width * b.height; } catch {} if (!target || !area) out.push({ text: `<use href="${ref.slice(0, 40)}">`, px: 0, use: { reason: target ? 'empty' : 'missing' } }); }
      // lista empilhada: quatro linhas ou mais do mesmo tamanho na tela ao mesmo tempo (palavras da mesma linha contam como uma)
      const rows = []; for (const l of lines) { const h = l.bottom - l.top, cy = (l.top + l.bottom) / 2; if (h < 4 || cy < 0 || cy > H) continue; const row = rows.find(q => Math.abs(q.cy - cy) < Math.max(q.h, h) * 0.5 && l.left < q.right + q.h * 2 && l.right > q.left - q.h * 2); if (row) { row.left = Math.min(row.left, l.left); row.right = Math.max(row.right, l.right); } else rows.push({ cy, h, left: l.left, right: l.right, text: l.item.text, px: l.item.px }); }
      rows.sort((a, b) => a.h - b.h); let best = [];
      for (let i = 0; i < rows.length; i++) { const g = rows.filter(q => q.h >= rows[i].h && q.h <= rows[i].h * 1.3); if (g.length > best.length) best = g; }
      // só conta bloco contínuo: linhas seguidas, uma embaixo da outra e na mesma coluna (rótulos espalhados de um gráfico não são lista)
      best.sort((a, b) => a.cy - b.cy); { let chain = [], top = []; for (const q of best) { const p = chain[chain.length - 1]; if (p && q.cy - p.cy <= Math.max(p.h, q.h) * 2.6 && Math.min(p.right, q.right) - Math.max(p.left, q.left) > 0) chain.push(q); else { if (chain.length > top.length) top = chain; chain = [q]; } } if (chain.length > top.length) top = chain; best = top; }
      if (best.length >= 4) { out.push({ text: best[0].text, px: best[0].px, stack: { lines: best.length, texts: best.slice(0, 6).map(q => q.text.slice(0, 30)) } }); }
      return out;
    };
    const layoutSeen = new Map(), maskRuns = new Map(), revealRuns = new Map(), coverRuns = new Map(); let stackRun = null;
    const checkLayout = async time => {
      if (req.spec.mode === 'modular') return;
      const items = await frame.evaluate(collectLayout).catch(() => []);
      for (const it of items) if (it.small) { const o = layoutSeen.get('small') || { kind: 'text_too_small', text: it.text, texts: [], count: 0, px: it.small.shown, floor: it.small.floor, times: [] }; if (!o.texts.includes(it.text)) { o.count++; if (o.texts.length < 8) o.texts.push(it.text); o.px = Math.min(o.px, it.small.shown); } if (o.times.length < 6 && !o.times.includes(+time.toFixed(2))) o.times.push(+time.toFixed(2)); layoutSeen.set('small', o); }
      // desenho por cima de texto: só conta se durar (cortina de troca de cena passa em 0,2 a 0,4 s e não é defeito para quem assiste)
      if (req.scan) for (const it of items) { if (!it.covered) continue; const run = coverRuns.get(it.text);
        if (run && time >= run.last && time - run.last <= spanStep * 1.6) { run.last = time; if (run.last - run.start >= 0.7) layoutSeen.set('covered|' + it.text, { kind: 'text_covered_by_shape', text: it.text, px: it.px, by: it.covered.by, where: it.covered.where, times: [+run.start.toFixed(2), +run.last.toFixed(2)] }); }
        else coverRuns.set(it.text, { start: time, last: time }); }
      // recorte por máscara: só conta parado (amostras seguidas da passada rápida), 0,7 s ou mais com a mesma parte à mostra
      // lista empilhada do mesmo tamanho: conta o tempo que fica na tela
      if (req.scan) { const st = items.find(it => it.stack); if (st) { if (stackRun && time - stackRun.last <= spanStep * 1.6 && time >= stackRun.last) { stackRun.last = time; stackRun.lines = Math.max(stackRun.lines, st.stack.lines); if (st.stack.lines >= stackRun.top.lines) stackRun.top = st.stack; } else stackRun = { start: time, last: time, lines: st.stack.lines, top: st.stack }; if (stackRun.last - stackRun.start >= 1.5) { const prev = layoutSeen.get('stack'); if (!prev || stackRun.last - stackRun.start >= prev.times[1] - prev.times[0]) layoutSeen.set('stack', { kind: 'text_stacked_same_size', text: st.text, px: st.px, lines: stackRun.lines, texts: stackRun.top.texts, times: [+stackRun.start.toFixed(2), +stackRun.last.toFixed(2)] }); } } }
      if (req.scan) for (const it of items) if (it.masked) {
        const slow = revealRuns.get(it.text);
        if (slow && time >= slow.last && time - slow.last <= spanStep * 1.6) { slow.last = time; if (slow.last - slow.start >= 0.5 && !layoutSeen.has('masked|' + it.text)) layoutSeen.set('reveal|' + it.text, { kind: 'text_reveal_slow', text: it.text, px: it.px, times: [+slow.start.toFixed(2), +slow.last.toFixed(2)] }); }
        else revealRuns.set(it.text, { start: time, last: time });
        const run = maskRuns.get(it.text);
        if (run && time >= run.last && time - run.last <= spanStep * 1.6 && Math.abs(run.part - it.masked) < 0.03) { run.last = time; if (run.last - run.start >= 0.7) layoutSeen.set('masked|' + it.text, { kind: 'text_cut_by_mask', text: it.text, px: it.px, shown: it.masked, times: [+run.start.toFixed(2), +run.last.toFixed(2)] }); }
        else maskRuns.set(it.text, { start: time, last: time, part: it.masked });
      }
      for (const it of items) for (const kind of ['cut', 'contrast', 'overflow', 'overlap', 'glued', 'use']) {
        if (!it[kind]) continue;
        const key = kind + '|' + it.text; const o = layoutSeen.get(key) || { kind: { cut: 'text_cut_by_frame', contrast: 'low_contrast', overflow: 'text_overflows_box', overlap: 'text_over_text', glued: 'words_glued', use: 'svg_use_broken' }[kind], text: it.text, px: it.px, times: [], ...(kind === 'cut' ? { box: it.cut, visible: it.visible } : it[kind]) };
        if (o.times.length < 6) o.times.push(+time.toFixed(2)); layoutSeen.set(key, o);
      }
    };
    const groupContrast = list => {
      const out = [], byPair = new Map();
      for (const o of list) {
        if (o.kind !== 'low_contrast') { out.push(o); continue; }
        const key = `${o.color}|${o.background}`, g = byPair.get(key);
        if (g) { if (g.texts.length < 8) g.texts.push(o.text); g.count++; g.times = [...new Set([...g.times, ...o.times])].sort((a, b) => a - b).slice(0, 6); }
        else { const { text, ...rest } = o; const first = { ...rest, text, texts: [text], count: 1 }; byPair.set(key, first); out.push(first); }
      }
      return out;
    };
    const layoutReport = () => groupContrast([...layoutSeen.values()].filter(o => !(req.scan && o.kind === 'words_glued' && o.times.length < 3))).slice(0, 20).map(o => ({ ...o,
      fix: o.kind === 'text_cut_by_frame'
        ? `Só ${Math.round(o.visible * 100)}% do texto está dentro do quadro ${req.spec.width}×${req.spec.height} (caixa ${o.box.left},${o.box.top} → ${o.box.right},${o.box.bottom}): reposicione, reduza a fonte ou limite a largura. Texto recortado de propósito por um contêiner com overflow:hidden não gera este aviso.`
        : o.kind === 'text_overflows_box' ? `O texto passa ${o.by} px da caixa que o contém (${o.box.left},${o.box.top} → ${o.box.right},${o.box.bottom}): reduza a fonte, quebre a linha ou aumente a caixa.`
        : o.kind === 'svg_use_broken' ? `${o.text} não desenha nada: ${o.reason === 'missing' ? 'o id apontado não existe no documento' : o.reason === 'external' ? 'só referência a um id do próprio documento (#id) é aceita' : 'o alvo existe mas não ocupa área (symbol sem viewBox ou sem width/height no use, ou alvo vazio)'}. Confira no look; se precisar, escreva o desenho completo em cada lugar.`
        : o.kind === 'text_stacked_same_size' ? `${o.lines} linhas de texto do mesmo tamanho ficam empilhadas na tela por ${(o.times[1] - o.times[0]).toFixed(1)} s: lê como lista, sem hierarquia. Dê a cada informação o seu momento (uma por vez, grande, com o objeto que a representa) e deixe no quadro final no máximo três níveis: um título dominante, uma linha de apoio, um rodapé.`
        : o.kind === 'text_covered_by_shape' ? o.where === 'under' ? `Parte deste texto fica por ${(o.times[1] - o.times[0]).toFixed(1)} s ou mais em cima de um desenho (${o.by}) de cor parecida com a dele: as letras se confundem com o desenho. Afaste um do outro; texto pede uma área lisa atrás.` : `Um desenho (${o.by}) passa por cima de parte deste texto por ${(o.times[1] - o.times[0]).toFixed(1)} s ou mais: a palavra fica cortada. Afaste o desenho ou o texto, ou ponha o texto na frente (z-index, ordem no SVG) sobre uma área lisa.`
        : o.kind === 'text_reveal_slow' ? `Este texto passa ${(o.times[1] - o.times[0]).toFixed(1)} s ou mais cortado pela máscara enquanto entra ou sai: em qualquer quadro desse intervalo ele aparece pela metade. Revelação por máscara dura até 0,4 s (ease de saída forte), ou troque por outra entrada.`
        : o.kind === 'text_too_small' ? `${o.count} texto(s) chegam ao vídeo com menos de ${o.floor} px (o menor com ${o.px} px): aumente o que deve ser lido e tire o que não deve.`
        : o.kind === 'words_glued' ? `"${o.first}" e "${o.second}" estão colados, sem espaço (as outras palavras da frase têm). Ao dividir a frase em um elemento por palavra, mantenha o espaço: margin-right de 0.25em em cada palavra, ou white-space: pre com o espaço dentro do elemento.`
        : o.kind === 'text_cut_by_mask' ? `Este texto fica com só ${Math.round(o.shown * 100)}% à mostra dentro da máscara (overflow:hidden) por ${(o.times[1] - o.times[0]).toFixed(1)} s ou mais: a máscara é menor que o texto (aumente a altura, cuide de descendentes como g, p, ç) ou a revelação parou no meio.`
        : o.kind === 'text_over_text' ? `Este texto está por cima de "${o.with}" no mesmo instante: afaste, ou tire um antes de o outro entrar.`
        : `Contraste ${o.ratio}:1 (mínimo ${o.need}:1) entre ${o.color} e o fundo ${o.background}: troque a cor do texto (por exemplo ${o.suggestedColor}).` }));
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
        const A = px(a), B = px(b); let pixels = 0, max = 0, x0 = a.width, y0 = a.height, x1 = -1, y1 = -1;
        for (let k = 0; k < A.length; k += 4) {
          const d = Math.max(Math.abs(A[k] - B[k]), Math.abs(A[k + 1] - B[k + 1]), Math.abs(A[k + 2] - B[k + 2]), Math.abs(A[k + 3] - B[k + 3]));
          if (d) { pixels++; if (d > max) max = d; const p = k / 4, x = p % a.width, y = (p - x) / a.width; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        // caixa da diferença, em pixels da imagem capturada (o erro de determinismo aponta onde foi)
        return { pixels, max, total: A.length / 4, box: pixels ? { left: x0, top: y0, right: x1 + 1, bottom: y1 + 1, imageWidth: a.width } : null };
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
      const png = Buffer.from(await page.screenshot({ type: "png", omitBackground: true, optimizeForSpeed: true }));
      if (TRACE) fs.appendFileSync(path.join(req.framesDir, 'mf-trace.log'), `${Date.now()} captured
`);
      const tRes = Date.now(); timing.captureMs += tRes - tCap;
      if (req.width === req.spec.width || req.draft || req.scan) return png;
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
    // Estado da página num instante: o que cada elemento É (transformação, opacidade, cores, geometria, traço, texto,
    // pixels de canvas 2D). Dois instantes com o mesmo estado podem sair com pixels um pouco diferentes: o Chromium
    // não rasteriza texto girado ou em escala sempre igual. Comparar o estado separa isso de estado guardado de verdade
    // e, quando há, diz qual elemento e qual propriedade mudaram.
    const collectState = () => {
      const P = ['transform', 'opacity', 'visibility', 'display', 'color', 'backgroundColor', 'backgroundImage', 'backgroundPosition', 'backgroundSize', 'clipPath', 'filter', 'maskImage', 'maskPosition', 'maskSize', 'fill', 'stroke', 'strokeDashoffset', 'strokeDasharray', 'strokeWidth', 'borderRadius', 'boxShadow', 'fontSize', 'letterSpacing', 'zIndex', 'mixBlendMode', 'content'];
      const out = [], n2 = v => Math.round(v * 100) / 100; let opaque = false;
      const short = e => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
      // sem id: posição entre os irmãos da mesma tag e o pai, para achar o elemento numa cena cheia de <g> e <div> iguais
      const label = e => { if (e.id || !e.parentElement || e.parentElement === document.documentElement) return short(e); let k = 1; for (let s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) k++; return `${short(e)} (${k}º ${e.tagName.toLowerCase()} dentro de ${short(e.parentElement)})`; };
      const all = document.querySelectorAll('body, body *');
      for (let i = 0; i < all.length && i < 4000; i++) {
        const e = all[i]; if (/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(e.tagName)) continue;
        const cs = getComputedStyle(e), b = e.getBoundingClientRect(), o = {};
        for (const p of P) if (p !== 'content') o[p] = cs[p];
        // identidade escrita pelo GSAP é o mesmo que nenhuma transformação; arredonda para não acusar ruído numérico
        o.transform = /^matrix\(1, 0, 0, 1, 0, 0\)$/.test(o.transform) ? 'none' : o.transform.replace(/-?\d+\.\d{4,}/g, v => String(Math.round(v * 1000) / 1000));
        o.box = [n2(b.left), n2(b.top), n2(b.width), n2(b.height)].join(',');
        for (const a of ['d', 'points', 'transform', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'viewBox', 'offset', 'stop-color', 'stop-opacity']) { const v = e.getAttribute(a); if (v != null && !(a === 'transform' && /^matrix\(1,\s*0,\s*0,\s*1,\s*0,\s*0\)$/.test(v.trim()))) o['@' + a] = v; }
        let text = ''; for (const c of e.childNodes) if (c.nodeType === 3) text += c.nodeValue; if (text.trim()) o.text = text.replace(/\s+/g, ' ').trim().slice(0, 80);
        for (const ps of ['::before', '::after']) { const s2 = getComputedStyle(e, ps); if (s2.content && s2.content !== 'none' && s2.content !== 'normal') o[ps] = [s2.content, s2.transform, s2.opacity, s2.backgroundColor, s2.width, s2.height, s2.left, s2.top, s2.clipPath].join('|'); }
        // canvas: a leitura dos pixels varia com o rasterizador mesmo com desenho igual; fica na regra por pixels
        if (e.tagName === 'CANVAS') opaque = true;
        // vídeo e WebGL não dão para ler daqui; iframe de camada é conferido à parte (stateAt)
        if (e.tagName === 'VIDEO' || (e.tagName === 'IFRAME' && !window.__creativeLayers)) opaque = true;
        out.push([label(e), o]);
      }
      return { items: out, opaque, truncated: all.length > 4000 };
    };
    const stateAt = async () => { const targets = [frame, ...layerFrames.map(l => l.frame)], out = []; for (const t of targets) out.push(await t.evaluate(collectState).catch(() => null)); return out; };
    // primeira diferença de estado entre duas visitas ao mesmo instante (null = estado idêntico; 'unknown' = não dá para afirmar)
    const stateDiff = (a, b) => {
      if (!a || !b || a.length !== b.length || a.some(x => !x) || b.some(x => !x)) return 'unknown';
      let unknown = false;
      for (let f = 0; f < a.length; f++) {
        if (a[f].items.length !== b[f].items.length) return { element: 'the page', property: 'element count', before: a[f].items.length, after: b[f].items.length };
        for (const own of [true, false]) for (let i = 0; i < a[f].items.length; i++) { const [name, x] = a[f].items[i], y = b[f].items[i][1]; for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if ((k !== 'box') === own && x[k] !== y[k]) return { element: name + (x.text ? ` "${x.text.slice(0, 30)}"` : ''), property: k === 'box' ? 'position and size (left,top,width,height)' : k.replace(/^@/, ''), before: String(x[k]).slice(0, 90), after: String(y[k]).slice(0, 90) }; }
        if (a[f].truncated || a[f].opaque) unknown = true;
      }
      return unknown ? 'unknown' : null;
    };
    const baseline = [], states = [];
    for (let i = 0; i < samples.length; i++) {
      const png = await renderAt(samples[i]); baseline.push(sha(png));
      const file = path.join(req.framesDir, `sample-${i}.png`); fs.writeFileSync(file, png);
      diagnostics.frames.push({ time: samples[i], file, hash: sha(png) });
      states.push(await stateAt());
      await checkLayout(samples[i]);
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
      // mesmo estado em todos os elementos e diferença pequena: é o desenho do navegador, não a composição
      const changed = stateDiff(states[i], await stateAt());
      // mesmo estado em todos os elementos: diferença fraca em até 2% dos pixels, ou forte em até 0,5% (texto que se move é
      // redesenhado em outra fração de pixel conforme o que veio antes: a borda da letra muda muito, em poucos pixels)
      // diferença que ninguém vê (até 8 níveis) com estado idêntico: texto ou forma girando é suavizado de outro jeito a cada
      // visita e pega uma área grande (medido: 48 mil pixels, Δ2, numa etiqueta girando com elastic); aceita até 30% do quadro
      if (changed === null && noise && ((noise.max <= 8 && noise.pixels <= noise.total * 0.3) || (noise.max <= 64 && noise.pixels <= noise.total * 0.02) || noise.pixels <= noise.total * 0.005)) { (diagnostics.rasterNoise = diagnostics.rasterNoise || []).push({ time: samples[i], pixels: noise.pixels, max: noise.max, sameState: true }); continue; }
      fs.writeFileSync(path.join(req.framesDir, `mismatch-${i}.png`), again);
      // onde foi: caixa da diferença em pixels da composição e o elemento que está ali (a página ainda está neste instante)
      let where = '';
      if (noise?.box) {
        const k = req.spec.width / noise.box.imageWidth, b = { left: Math.round(noise.box.left * k), top: Math.round(noise.box.top * k), right: Math.round(noise.box.right * k), bottom: Math.round(noise.box.bottom * k) };
        const el = await frame.evaluate(({ x, y }) => {
          const e = document.elementsFromPoint(x, y).find(n => n !== document.documentElement && n !== document.body); if (!e) return null;
          const cls = typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
          const text = e.tagName === 'CANVAS' ? '' : (e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
          return `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''}${cls}${text ? ` "${text}"` : ''}`;
        }, { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 }).catch(() => null);
        where = ` in region ${b.left},${b.top} → ${b.right},${b.bottom}${el ? ` (element there: ${el})` : ''}`;
      }
      if (changed && changed !== 'unknown') throw new Error(`Non-deterministic composition at ${+samples[i].toFixed(3)}s: ${changed.element} has ${changed.property} = ${changed.before} on the first visit and ${changed.after} after visiting a later time${where ? ` (pixels differ${where})` : ''}. Usual causes: two tweens on the same property of one element (give the later fromTo immediateRender:false, or write one tween with keyframes); a GSAP transform on an SVG element that already has a transform attribute (animate a wrapper instead); a value read from the page inside onUpdate; a counter or class changed per call and never restored. Derive everything from t.`);
      throw new Error(`Non-deterministic composition at ${+samples[i].toFixed(3)}s${where}${noise ? `: ${noise.pixels} px differ, max Δ${noise.max}` : ''}. The same instant drew differently after visiting a later time: something keeps state between frames (a value incremented per call, a canvas not cleared, unseeded randomness, a class or style changed in a callback and never restored). Derive everything from t.`);
    }
    diagnostics.deterministic = true;
    if (diagnostics.errors.length) throw new Error(`Composition script errors: ${diagnostics.errors.join('; ')}`);
    if (diagnostics.deniedRequests.length) throw new Error(`Undeclared dependencies/assets were blocked; localize them before rendering: ${diagnostics.deniedRequests.slice(0, 5).join(', ')}`);
    // ---------- passada rápida: a peça inteira em quadros pequenos, sem codificar vídeo ----------
    if (req.scan) {
      const { createCanvas, loadImage } = require('@napi-rs/canvas');
      const sfps = Math.max(2, Math.min(Number(req.scan.fps) || 10, req.spec.fps)), total = Math.max(1, Math.floor(req.spec.duration * sfps + 1e-6));
      const k = 192 / Math.max(req.spec.width, req.spec.height), gw = Math.max(16, Math.round(req.spec.width * k)), gh = Math.max(16, Math.round(req.spec.height * k));
      const cv = createCanvas(gw, gh), cx = cv.getContext('2d'), grays = [], revisit = [], tScan = Date.now();
      spanStep = 1 / sfps;
      for (let i = 0; i < total; i++) {
        const t = Math.min(i / sfps, req.spec.duration - 1 / req.spec.fps);
        const png = await renderAt(t);
        await trackText(t); await checkLayout(t);
        cx.fillStyle = '#000'; cx.fillRect(0, 0, gw, gh); cx.drawImage(await loadImage(png), 0, 0, gw, gh);
        const d = cx.getImageData(0, 0, gw, gh).data, g = new Uint8Array(gw * gh);
        for (let p = 0; p < g.length; p++) g[p] = (d[p * 4] * 77 + d[p * 4 + 1] * 150 + d[p * 4 + 2] * 29) >> 8;
        grays.push(g);
        // determinismo: um a cada dois instantes é revisitado de trás para a frente (antes eram ~10 e um tween que começa em cima de um quadro escapava)
        if (i % 2 === 0) revisit.push({ t, state: await stateAt() });
        if (i % 10 === 0) progress('scan', i, total);
      }
      for (const v of revisit.reverse()) {
        await renderAt(v.t);
        const changed = stateDiff(v.state, await stateAt());
        if (changed && changed !== 'unknown') throw new Error(`Non-deterministic composition at ${+v.t.toFixed(3)}s: ${changed.element} has ${changed.property} = ${changed.before} on the first visit and ${changed.after} after visiting a later time. Usual causes: two tweens on the same property of one element (give the later fromTo immediateRender:false, or write one tween with keyframes); a GSAP transform on an SVG element that already has a transform attribute (animate a wrapper instead); a value read from the page inside onUpdate. Derive everything from t.`);
      }
      diagnostics.scan = { ...require('./creative-scan').analyzeFrames(grays, { w: gw, h: gh, fps: sfps, duration: req.spec.duration }), ms: Date.now() - tScan };
      diagnostics.textSpans = [...closedSpans, ...textSpans.values()].map(o => ({ text: o.text.slice(0, 160), start: +o.start.toFixed(3), end: +(o.end + 1 / sfps).toFixed(3), px: Math.round(o.px) })).sort((a, b) => a.start - b.start).slice(0, 2000);
      if (diagnostics.errors.length) throw new Error(`Composition script errors: ${diagnostics.errors.join('; ')}`);
    }
    diagnostics.layout = layoutReport();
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
