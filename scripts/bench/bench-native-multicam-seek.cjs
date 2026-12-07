'use strict';
// Latência de busca no WebView2 com o visor de câmeras do multicam aberto.
// node scripts/bench/bench-native-multicam-seek.cjs [--out <pasta>] [--keep] [--fixture <pasta de uma rodada do verify-multicam-long>] [--proxies close|all] [--height 720|1080] [--no-tiles] [--port 49365]
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { connect } = require('puppeteer-core');
const qa = require('../verify/lib/qa');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const FFMPEG = path.resolve('build-runtime/runtime/ffmpeg/ffmpeg.exe');

function proxyFor(name, source, height) {
  const cache = path.join(qa.CACHE_DIR, 'native-multicam-proxy');
  fs.mkdirSync(cache, { recursive: true });
  const out = path.join(cache, `${name}.${height}.proxy.mp4`);
  if (fs.existsSync(out)) return out;
  const tmp = `${out}.part.mp4`;
  const started = Date.now();
  // mesmos argumentos de MediaService.ensureProxy, com a altura como parâmetro
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', source,
    '-vf', `scale=-2:'min(${height},ih)':out_range=tv:out_color_matrix=bt709,format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-g', '15', '-pix_fmt', 'yuv420p',
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp], { stdio: 'inherit' });
  assert.equal(r.status, 0, `proxy de ${name}`);
  fs.renameSync(tmp, out);
  console.log(`proxy ${name} ${height}p em ${Math.round((Date.now() - started) / 1000)} s`);
  return out;
}

async function run() {
  const proxies = arg('proxies', 'close');
  const height = Number(arg('height', 720));
  const noTiles = process.argv.includes('--no-tiles');
  const out = qa.outDir('bench-native-multicam-seek');
  const storage = path.join(out, 'storage');
  fs.rmSync(storage, { recursive: true, force: true });
  // projeto multicam longo: --fixture <pasta de uma rodada do verify-multicam-long>, ou o de .qa/cache (gerado na primeira vez)
  const fixture = arg('fixture') ? path.resolve(arg('fixture')) : path.join(qa.CACHE_DIR, 'multicam-long');
  if (!fs.existsSync(path.join(fixture, 'report.json'))) qa.prepareWith('verify-multicam-long.js', [fixture]);
  fs.cpSync(path.join(fixture, 'storage'), storage, { recursive: true });
  const pid = JSON.parse(fs.readFileSync(path.join(fixture, 'report.json'))).projectId;
  const proj = path.join(storage, 'projects', pid);
  const names = proxies === 'all' ? ['Wide.mp4', 'Side.mp4', 'Close.mp4'] : proxies === 'none' ? [] : ['Close.mp4'];
  for (const name of ['Wide.mp4', 'Side.mp4', 'Close.mp4']) {
    const target = path.join(proj, 'proxies', `${name}.proxy.mp4`);
    if (!names.includes(name)) { fs.rmSync(target, { force: true }); continue; }
    if (height === 720 && name === 'Close.mp4' && fs.existsSync(target)) continue;
    fs.copyFileSync(proxyFor(name, path.join(proj, 'raw', name), height), target);
  }
  const exe = path.join(out, 'Phanes.exe');
  fs.copyFileSync(path.resolve('build-runtime/Phanes.exe'), exe);
  const debugging = Number(arg('port', 49365));
  const appdata = path.join(out, 'appdata');
  const env = { ...process.env,
    CREATIVE_STUDIO_STORAGE: storage,
    CREATIVE_STUDIO_APPDATA_DIR: appdata,
    CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(out, 'empty'),
    CREATIVE_STUDIO_FFMPEG_PATH: FFMPEG,
    CREATIVE_STUDIO_FFPROBE_PATH: path.resolve('build-runtime/runtime/ffmpeg/ffprobe.exe'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugging} --remote-debugging-address=127.0.0.1 --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`,
    WEBVIEW2_USER_DATA_FOLDER: path.join(out, 'webview')
  };
  delete env.CREATIVE_STUDIO_RUNTIME_DIR;
  const child = spawn(exe, [], { env, windowsHide: true, stdio: 'ignore', cwd: out });
  let browser, page;
  const events = [];
  try {
    const endpoint = path.join(appdata, 'config/runtime-endpoint.json');
    const deadline = Date.now() + 60000;
    let version;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Desktop exited early: ${child.exitCode}`);
      version = await fetch(`http://127.0.0.1:${debugging}/json/version`).then(r => r.json()).catch(() => null);
      if (version?.webSocketDebuggerUrl && fs.existsSync(endpoint)) break;
      await delay(500);
    }
    assert.ok(version?.webSocketDebuggerUrl && fs.existsSync(endpoint), 'O WebView2 e o backend devem iniciar');
    const info = JSON.parse(fs.readFileSync(endpoint));
    assert.equal(path.resolve(info.storageRoot || info.storage_root), storage);
    browser = await connect({ browserWSEndpoint: version.webSocketDebuggerUrl, defaultViewport: null, isPageTarget: target => ['page', 'webview', 'other'].includes(target.type()) });
    for (let i = 0; i < 40 && !page; i++) { [page] = await browser.pages(); if (!page) await delay(250); }
    assert.ok(page, 'janela do WebView2');
    page.on('console', event => { if (event.type() === 'error') events.push(event.text()); });
    page.on('pageerror', err => events.push(String(err)));
    await page.waitForFunction(expected => location.origin === expected, { timeout: 20000, polling: 200 }, info.url);
    await page.goto(`${info.url.replace(/\/$/, '')}/editor/#/project/${pid}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(async () => (await import('/editor/js/store.js')).state.timeline?.duration > 2700, { timeout: 40000, polling: 100 });
    // --export: uma exportação da timeline inteira roda durante todas as buscas
    // --shot: só fotografa o visor com a barra do arquivo leve em preparo (precisa de --proxies none ou close)
    if (process.argv.includes('--shot')) {
      await page.evaluate(async () => { document.querySelector('.ob-modal')?.closest('.modal-backdrop, .overlay, [class*=backdrop]')?.remove(); document.querySelector('.ob-modal')?.remove(); document.querySelectorAll('.shade').forEach(el => el.remove()); (await import('/editor/js/store.js')).setPlayhead(1385); });
      await page.waitForFunction(() => [...document.querySelectorAll('.mc-tile.px')].some(el => parseFloat(el.style.getPropertyValue('--px')) > 0), { timeout: 90000, polling: 500 });
      const state = await page.$$eval('.mc-tile', els => els.map(el => ({ px: el.classList.contains('px'), value: el.style.getPropertyValue('--px'), title: el.title, bar: getComputedStyle(el.querySelector('.mc-px')).width, barBox: (r => [r.left, r.top, r.width, r.height].map(Math.round))(el.querySelector('.mc-px').getBoundingClientRect()), tileBox: (r => [r.left, r.top, r.width, r.height].map(Math.round))(el.getBoundingClientRect()), badge: Math.round(el.querySelector('.mc-n').getBoundingClientRect().width) })));
      await page.evaluate(() => document.querySelectorAll('.mc-tile.px').forEach((el, i) => el.style.setProperty('--px', `${30 + i * 25}%`)));
      await page.evaluate(() => document.querySelectorAll('.mc-px').forEach(el => { el.style.transition = 'none'; }));
      { const r = state[0].tileBox; await page.screenshot({ path: path.join(out, 'camera-1.png'), clip: { x: r[0] - 4, y: r[1] - 4, width: r[2] + 8, height: r[3] + 8, scale: 4 } }); }
      await page.screenshot({ path: path.join(out, 'janela.png') });
      const extra = await page.evaluate(async () => {
        const { state, api } = await import('/editor/js/store.js');
        const { activePiece } = await import('/editor/js/multicam.js');
        const r = document.querySelector('.mc-view').getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { angle: activePiece()?.multicam, medias: state.medias.map(m => [m.name, m.proxy]), jobs: await api('/jobs?project=' + state.projectId).catch(e => String(e)), rect: [r.left, r.top, r.width, r.height], top: top?.className, dialogs: [...document.querySelectorAll('[role=dialog], dialog[open]')].map(d => d.className + ' | ' + d.innerText.slice(0, 80)) };
      });
      fs.writeFileSync(path.join(out, 'extra.json'), JSON.stringify(extra, null, 2));
      await (await page.$('.mc-view')).screenshot({ path: path.join(out, 'visor.png') });
      fs.writeFileSync(path.join(out, 'visor.json'), JSON.stringify(state, null, 2));
      console.log(JSON.stringify(state));
      return;
    }
    let exportJob = null;
    const jobState = id => page.evaluate(async id => { const { api } = await import('/editor/js/store.js'); return api('/jobs/' + id).catch(e => ({ error: String(e.message || e) })); }, id);
    if (process.argv.includes('--export')) {
      const outputDir = path.join(out, 'export').split(path.sep).join('/');
      fs.mkdirSync(outputDir, { recursive: true });
      exportJob = await page.evaluate(async outputDir => { const { api, state } = await import('/editor/js/store.js'); return api('/jobs', { json: { projectId: state.projectId, mode: 'export', outputDir } }); }, outputDir);
      const id = exportJob.id || exportJob.jobId || exportJob.job?.id;
      assert.ok(id, 'job de exportação: ' + JSON.stringify(exportJob).slice(0, 300));
      exportJob = { id };
      for (const end = Date.now() + 60000; Date.now() < end;) {
        const st = await jobState(id);
        const job = st.job || st;
        if (job.status === 'running' && (job.progress || job.percent || 0) > 0) { exportJob.before = { status: job.status, progress: job.progress ?? job.percent }; break; }
        assert.ok(!['failed', 'error', 'done', 'completed'].includes(job.status), 'exportação: ' + JSON.stringify(st).slice(0, 300));
        await delay(500);
      }
      assert.ok(exportJob.before, 'a exportação deve estar renderizando antes das buscas');
    }
    const result = await page.evaluate(async (hideTiles, settle, readback) => {
      const { setPlayhead } = await import('/editor/js/store.js');
      const { picturePending } = await import('/editor/js/player.js');
      const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
      // leitura de cor fora do tempo cronometrado e por uma cópia: getImageData direto no canvas do monitor custa
      // dezenas de ms e, repetido, faz o Chromium tirar o canvas da GPU (o medidor antigo somava isso à busca)
      const scratch = Object.assign(document.createElement('canvas'), { width: 8, height: 8 }).getContext('2d', { willReadFrequently: true });
      const sample = () => {
        const c = document.querySelector('.stage .frame canvas');
        if (!c) return null;
        if (readback) return [...c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data].slice(0, 3);
        scratch.drawImage(c, (c.width >> 1) - 4, (c.height >> 1) - 4, 8, 8, 0, 0, 8, 8);
        return [...scratch.getImageData(4, 4, 1, 1).data].slice(0, 3);
      };
      const blue = () => { const rgb = sample(); return rgb?.[2] > 120 && rgb[0] < 55 && rgb[1] < 55; };
      setPlayhead(1385);
      for (const end = performance.now() + 20000; picturePending() || !blue();) { if (performance.now() > end) throw new Error('sem quadro inicial'); await nextFrame(); }
      if (hideTiles) { document.querySelector('.mc-x')?.click(); await nextFrame(); }
      const tileVideos = [...document.querySelectorAll('.mc-view:not([hidden]) .mc-tile video')];
      const raf = []; { let last = performance.now(); for (let i = 0; i < 60; i++) { await nextFrame(); const n = performance.now(); raf.push(n - last); last = n; } }
      raf.sort((x, y) => x - y);
      const results = [];
      // sonda: toda escrita em currentTime e o seeked correspondente, por elemento
      let probe = [], probeStart = 0, rendered = [];
      (await import('/editor/js/store.js')).on('rendered', () => rendered.push(Math.round(performance.now() - probeStart)));
      const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
      const label = el => el.tagName[0] + (el.isConnected ? 'dom' : 'off') + ':' + (new URL(el.currentSrc || el.src, location.href).searchParams.get('name') || '?');
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...desc, set(v) {
        const rec = { el: label(this), set: Math.round(performance.now() - probeStart), to: Math.round(v * 1000) / 1000 };
        Object.defineProperty(rec, 'node', { value: this, enumerable: false });
        probe.push(rec);
        this.addEventListener('seeked', () => { rec.seeked = Math.round(performance.now() - probeStart); }, { once: true });
        desc.set.call(this, v);
      } });
      for (let i = 0; i < 51; i++) {
        const t = 1385 + (i * 73) % 1240;
        const start = performance.now();
        probe = []; probeStart = start; rendered = [];
        setPlayhead(t);
        const deadline = start + 15000;
        for (;;) {
          if (!picturePending() && (!readback || blue())) break;
          if (performance.now() >= deadline) throw new Error('Sem quadro em ' + t);
          await nextFrame();
        }
        // o desenho foi feito neste quadro de animação; o seguinte é o que chega à tela
        if (!readback) await nextFrame();
        const ms = Math.round(performance.now() - start);
        const main = probe.find(p => p.el.startsWith('Voff'));
        const exact = main ? !main.node.seeking && Math.abs(desc.get.call(main.node) - main.to) < 0.017 : null;
        const color = blue();
        if (settle) await new Promise(resolve => setTimeout(resolve, 250));
        if (settle) for (const end = performance.now() + 5000; tileVideos.some(v => v.seeking) && performance.now() < end;) await nextFrame();
        const tilesDone = Math.max(0, ...probe.filter(p => p.el.startsWith('Vdom')).map(p => p.seeked ?? 9999));
        if (i) results.push({ t, ms, rendered: rendered[0] ?? null, mainSeeked: main?.seeked ?? null, exact, color, tilesDone, probe });
      }
      return {
        seeks: results,
        rafMs: Math.round(raf[30] * 10) / 10,
        tiles: tileVideos.map(v => ({ v: new URL(v.currentSrc).searchParams.get('v'), w: v.videoWidth, h: v.videoHeight })),
        viewport: { visibility: document.visibilityState, width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
        canvas: (() => { const c = document.querySelector('.stage .frame canvas'); return { w: c.width, h: c.height }; })()
      };
    }, noTiles, process.argv.includes('--settle'), process.argv.includes('--readback'));
    if (exportJob) {
      const st = await jobState(exportJob.id);
      const job = st.job || st;
      exportJob.after = { status: job.status, progress: job.progress ?? job.percent };
      assert.equal(job.status, 'running', 'a exportação deve durar a medição inteira');
      await page.evaluate(async id => { const { api } = await import('/editor/js/store.js'); return api('/jobs/' + id + '/cancel', { method: 'POST' }).catch(() => null); }, exportJob.id);
    }
    const pct = list => { const s = [...list].filter(v => v !== null).sort((x, y) => x - y); return s.length ? { min: s[0], p50: s[Math.floor(s.length / 2)], p95: s[Math.ceil(s.length * 0.95) - 1], max: s.at(-1) } : null; };
    const stats = pct(result.seeks.map(s => s.ms));
    const detail = { rendered: pct(result.seeks.map(s => s.rendered)), mainSeeked: pct(result.seeks.map(s => s.mainSeeked)), tilesDone: pct(result.seeks.map(s => s.tilesDone)) };
    const wrong = result.seeks.filter(s => s.exact === false || !s.color).map(s => s.t);
    const method = process.argv.includes('--readback') ? 'getImageData no canvas do monitor a cada quadro (medidor de 1/12)' : 'gesto ate o quadro de animacao seguinte ao desenho do quadro exato';
    const report = { webview: version.Browser, pid, proxies, height, noTiles, exportJob, method, stats, detail, wrong, ...result, events };
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ out, proxies, height, noTiles, exportJob, stats, detail, wrong, tiles: result.tiles, rafMs: result.rafMs }));
    assert.deepEqual(wrong, [], 'todo quadro deve ser o exato');
  } catch (err) {
    fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify({ error: String(err), events }, null, 2));
    throw err;
  } finally {
    if (browser) {
      const pages = await browser.pages().catch(() => []);
      await Promise.race([Promise.all(pages.map(p => p.evaluate(() => { window.close(); }).catch(() => {}))), delay(1500)]);
      browser.disconnect();
    }
    if (child.exitCode === null) child.kill();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
