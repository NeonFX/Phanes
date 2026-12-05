#!/usr/bin/env node
'use strict';
/**
 * Vídeo de celular no monitor do editor: quanto demora a busca de um quadro, quantas imagens por segundo o monitor
 * mostra arrastando o playhead para a frente e para trás, e quanto leva para assentar no quadro exato ao soltar.
 * Mede no editor de verdade (Chrome sem janela, servidor real, armazenamento isolado) com mídias no formato que os
 * celulares gravam: HEVC em pé (giro nos metadados), 4K a 60 qps, taxa de quadros variável, e uma câmera de GOP longo
 * para comparar. Cada mídia entra em dois projetos: só o original (o que o usuário tem logo depois de importar,
 * enquanto a prévia leve ainda não ficou pronta) e com a prévia leve pronta.
 *
 * Uso: node scripts/bench/bench-phone-preview.js [--out arquivo.json] [--throttle 4] [--only nome,nome] [--browser chrome|edge]
 *      [--keep] [--quick]
 *   --throttle N: freia a CPU da página N vezes (PC médio; a GPU não é freada)
 *   --quick: só 1080p e menos repetições
 *   --play: também toca 4 s de cada caso (quadros compostos por segundo e quadros perdidos)
 */
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync, execFile } = require('node:child_process');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const KEEP = process.argv.includes('--keep');
const QUICK = process.argv.includes('--quick');
const PLAY = process.argv.includes('--play');
const THROTTLE = Number(arg('throttle', 1)) || 1;
const ONLY = String(arg('only', '')).split(',').filter(Boolean);
const ROOT = path.resolve(__dirname, '../..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-celular-'));
const ENV = {
  CREATIVE_STUDIO_STORAGE: path.join(OUT, 'workspace'), CREATIVE_STUDIO_APPDATA_DIR: path.join(OUT, 'appdata'),
  CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(OUT, 'empty-legacy'), CREATIVE_STUDIO_AUTO_VERSIONS: '0', CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1'
};
const BROWSERS = { chrome: 'C:/Program Files/Google/Chrome/Application/chrome.exe', edge: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PROBE_SRC = fs.readFileSync(path.join(ROOT, 'scripts/bench/ui-perf-probe.js'), 'utf8').replace('export async function runUiPerfProbe', 'async function runUiPerfProbe');

// Confere no editor aberto: depois de arrastar e soltar, o monitor mostra o mesmo quadro de uma busca direta ao mesmo
// instante; e o quadro reduzido que a reserva mostra durante o arrasto para trás é o mesmo quadro (mesma orientação)
// do vídeo. Diferença média por canal (0–255) numa amostra de 240 px; "vizinho" = 3 quadros da timeline antes.
const EXACT_SRC = `async function checkExact() {
  const S = await import('/editor/js/store.js');
  const P = await import('/editor/js/player.js');
  const raf = () => new Promise(r => requestAnimationFrame(() => r()));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const settle = async () => { const end = performance.now() + 15000; await raf(); while (P.picturePending() && performance.now() < end) await raf(); await raf(); await raf(); };
  const grab = () => { const d = P.samplePreviewCanvas(240); return d ? new Uint8ClampedArray(d.data) : null; };
  const diff = (a, b) => { if (!a || !b || a.length !== b.length) return null; let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return +(s / (a.length / 4 * 3)).toFixed(2); };
  const dur = S.state.timeline.duration, tfps = S.state.timeline.settings?.fps || 30;
  const snap = t => Math.round(t * tfps) / tfps;
  // busca direta: sai para longe (à frente) e volta num salto só, sem arrasto
  const direct = async t => { S.setPlayhead(Math.min(dur - 0.1, snap(t + 3.4))); await settle(); await sleep(120); S.setPlayhead(t); await settle(); await sleep(60); await raf(); return grab(); };
  const out = { afterScrub: [], reserve: null };
  for (const dir of [1, -1]) for (const speed of [1, 4, 16]) {
    const span = speed * 0.8;
    const from = snap(Math.max(0.5, Math.min(dur * 0.3, dur - span - 4.5)) + (dir < 0 ? span : 0));
    S.setPlayhead(from); await settle(); await sleep(120);
    const t0 = performance.now(); let last = -1;
    while (performance.now() - t0 < 800) { const t = snap(from + dir * speed * (performance.now() - t0) / 1000); if (t !== last) { S.setPlayhead(Math.max(0, Math.min(dur - 0.1, t))); last = t; } await raf(); }
    await settle(); await sleep(160); await raf();
    const at = S.state.playhead, got = grab();
    const ref = await direct(at);
    const near = await direct(snap(at - 3 / tfps));
    const d = diff(got, ref), dn = diff(ref, near);
    out.afterScrub.push({ dir: dir > 0 ? 'frente' : 'tras', speed, at: +at.toFixed(3), diff: d, neighborDiff: dn, ok: d !== null && dn !== null && d <= Math.max(1.5, dn * 0.35) });
  }
  // quadros da reserva: passo de 1 quadro para trás a cada 2 desenhos; guarda a última imagem em que a reserva estava no monitor
  const start = snap(Math.min(dur - 1, dur * 0.7));
  S.setPlayhead(start); await settle(); await sleep(120);
  let t = start, img = null, imgAt = 0;
  const end = performance.now() + 1800;
  while (performance.now() < end && t > 1) {
    t = snap(t - 1 / tfps); S.setPlayhead(t); await raf(); await raf();
    if (P.backScrubStats().some(b => b.showing)) { const g = grab(); if (P.backScrubStats().some(b => b.showing) && S.state.playhead === t) { img = g; imgAt = t; } }
  }
  await settle(); await sleep(160);
  if (img) {
    const ref = await direct(imgAt), near = await direct(snap(imgAt - 3 / tfps));
    const d = diff(img, ref), dn = diff(ref, near);
    out.reserve = { at: +imgAt.toFixed(3), diff: d, neighborDiff: dn, ok: d !== null && dn !== null && d <= Math.max(4, dn * 0.6), stats: P.backScrubStats() };
  } else out.reserve = { shown: false, stats: P.backScrubStats() };
  return out;
}`;

function freePort() { return new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
function hardKill(pid) { return new Promise(r => (process.platform === 'win32' ? execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => r()) : (process.kill(pid, 'SIGKILL'), r()))); }

/** Mídias de teste no formato dos celulares. Ruído na imagem para a taxa de bits pedida ter o que gastar. */
function makeFixtures(tools) {
  const ffmpeg = tools.ffmpeg.path;
  const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr.slice(-600)); };
  const M = name => path.join(OUT, name);
  const src = (size, rate, d) => ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=${rate}:d=${d},noise=alls=12:allf=t`, '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=48000:duration=${d}`];
  const bt709 = ['-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];
  const nvenc = Boolean(tools.ffmpeg.encoders?.hevc_nvenc_functional);
  const hevc = (bitrate, gop) => (nvenc ? ['-c:v', 'hevc_nvenc', '-preset', 'p4', '-b:v', bitrate, '-g', String(gop), '-bf', '0'] : ['-c:v', 'libx265', '-preset', 'ultrafast', '-b:v', bitrate, '-x265-params', `keyint=${gop}:min-keyint=${gop}:log-level=error`]);
  const turn = (from, to, tag = []) => { ff(['-display_rotation:v:0', '-90', '-i', from, '-c', 'copy', ...tag, to]); fs.rmSync(from, { force: true }); };
  const D = 24;
  const list = [];
  // câmera: H.264 1080p30, um quadro-chave a cada 8 s
  ff([...src('1920x1080', 30, D), ...bt709, '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '8M', '-g', '240', '-keyint_min', '240', '-sc_threshold', '0', '-c:a', 'aac', '-shortest', M('camera-h264-gop8.mp4')]);
  list.push({ key: 'camera-h264-gop8', file: M('camera-h264-gop8.mp4'), format: '16:9', fps: 30, what: 'câmera H.264 1080p30, quadro-chave a cada 8 s' });
  // celular em pé: HEVC 1080p30, giro de 90° nos metadados, quadro-chave a cada 1 s, .mov como o iPhone grava
  ff([...src('1920x1080', 30, D), ...bt709, ...hevc('12M', 30), '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest', M('tmp-hevc.mp4')]);
  turn(M('tmp-hevc.mp4'), M('celular-hevc-1080p.mov'), ['-tag:v', 'hvc1']);
  list.push({ key: 'celular-hevc-1080p', file: M('celular-hevc-1080p.mov'), format: '9:16', fps: 30, what: 'celular HEVC 1080p30 em pé (.mov)' });
  // celular Android: H.264 1080p com taxa de quadros variável (quadros descartados ao acaso), em pé
  ff([...src('1920x1080', 60, D), '-vf', "select='gt(random(0)\\,0.45)'", '-fps_mode', 'vfr', ...bt709, '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '14M', '-g', '90', '-c:a', 'aac', '-shortest', M('tmp-vfr.mp4')]);
  turn(M('tmp-vfr.mp4'), M('celular-h264-vfr.mp4'));
  list.push({ key: 'celular-h264-vfr', file: M('celular-h264-vfr.mp4'), format: '9:16', fps: 30, what: 'celular H.264 1080p com taxa de quadros variável, em pé' });
  if (!QUICK) {
    // celular 4K a 60 qps em HEVC, em pé
    ff([...src('3840x2160', 60, 16), ...bt709, ...hevc('50M', 60), '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest', M('tmp-4k.mp4')]);
    turn(M('tmp-4k.mp4'), M('celular-hevc-4k60.mp4'), ['-tag:v', 'hvc1']);
    list.push({ key: 'celular-hevc-4k60', file: M('celular-hevc-4k60.mp4'), format: '9:16', fps: 60, what: 'celular HEVC 4K60 em pé' });
  }
  return list.filter(f => !ONLY.length || ONLY.includes(f.key));
}

(async () => {
  const report = { startedAt: new Date().toISOString(), throttle: THROTTLE, machine: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model }, cases: [] };
  let server = null, browser = null;
  try {
    Object.assign(process.env, ENV);
    const { storage, mediaService, timelineEngine } = require(path.join(ROOT, 'src/core'));
    const tools = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities();
    console.log('gerando mídias de teste…');
    const fixtures = makeFixtures(tools);

    // ---- projetos: original (sem prévia leve) e com prévia leve pronta
    const projects = [];
    for (const fx of fixtures) {
      for (const state of ['original', 'previa']) {
        const p = storage.createProject({ title: `${fx.key} · ${state}`, format: fx.format, resolution: '1080p', fps: fx.fps });
        const name = (await mediaService.importLocalMedia(p.id, fx.file, { proxy: false })).media.name;
        const info = mediaService.lookupMediaSync(p.id, name);
        const row = { key: fx.key, state, what: fx.what, projectId: p.id, media: (({ width, height, codedWidth, codedHeight, rotation, videoCodec, fps, bitRate, keyframeInterval, nominalFrameRate, duration }) => ({ width, height, codedWidth, codedHeight, rotation, videoCodec, fps, bitRate, keyframeInterval, nominalFrameRate, duration }))(info), needsProxy: mediaService.needsProxy(info) };
        timelineEngine.applyOperations(p.id, [
          { type: 'addMedia', trackId: 'v1', mediaName: name, start: 0, inPoint: 0, duration: info.duration - 0.2 },
          { type: 'addCaptions', captions: [{ text: 'Legenda sobre o vídeo do celular', start: 1, duration: 4 }] }
        ], { client: 'bench' });
        row.clips = timelineEngine.getTimeline(p.id).clips.length;
        if (state === 'previa') {
          const t0 = Date.now();
          mediaService.ensureProxy(p.id, name, { force: true });
          for (;;) {
            const st = mediaService.proxyState(p.id, mediaService.lookupMediaSync(p.id, name));
            if (st === 'ready') break;
            if (st === 'failed') throw new Error(`a prévia leve de ${fx.key} falhou`);
            await sleep(200);
          }
          row.proxySeconds = (Date.now() - t0) / 1000;
          row.proxyPerMinute = Math.round((row.proxySeconds / info.duration) * 600) / 10; // s de espera por minuto de vídeo
        }
        projects.push(row);
      }
    }
    try { storage.saveStateSync(); } catch { /* o servidor relê do disco */ }

    // ---- servidor e navegador reais
    const port = await freePort();
    server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, windowsHide: true, stdio: 'ignore', env: { ...process.env, ...ENV, PORT: String(port), HOST: '127.0.0.1' } });
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 400; i++) { try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* subindo */ } await sleep(50); }
    const { launch } = require(path.join(ROOT, 'node_modules/puppeteer-core'));
    const browserName = arg('browser', 'chrome');
    browser = await launch({ executablePath: BROWSERS[browserName], headless: true, pipe: true, userDataDir: path.join(OUT, 'profile'), args: ['--disable-extensions', '--disable-background-networking', '--autoplay-policy=no-user-gesture-required'] });
    report.browser = `${browserName} ${await browser.version()}`;

    for (const row of projects) {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)));
      await page.setViewport({ width: 1600, height: 1000 });
      await page.evaluateOnNewDocument(() => {
        window.__probeVideos = [];
        const orig = Document.prototype.createElement;
        Document.prototype.createElement = function (tag, ...rest) { const el = orig.call(this, tag, ...rest); if (String(tag).toLowerCase() === 'video') window.__probeVideos.push(el); return el; };
      });
      const cdp = await page.createCDPSession();
      if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
      try {
        await page.goto(`${url}/editor/#/project/${row.projectId}`, { waitUntil: 'domcontentloaded' });
        // até o primeiro quadro do vídeo composto no monitor (ou a mensagem de que não há imagem)
        row.open = await page.evaluate(async expected => {
          const raf = () => new Promise(r => requestAnimationFrame(r));
          const end = performance.now() + 60000;
          let S = null, P = null, frameMs = null, videoMs = null;
          const videoReady = () => (window.__probeVideos || []).some(v => v.videoWidth > 0 && v.readyState >= 2);
          while (performance.now() < end) {
            if (!S && document.readyState !== 'loading') { try { S = await import('/editor/js/store.js'); P = await import('/editor/js/player.js'); } catch { /* ainda carregando */ } }
            const loaded = S && S.state.timeline?.clips?.length === expected;
            if (loaded && frameMs === null && P && !P.picturePending() && (document.querySelector('.stage .frame canvas')?.width || 0) > 2) { await raf(); frameMs = performance.now(); }
            if (frameMs !== null && videoReady() && !P.picturePending()) { videoMs = performance.now(); break; }
            if (frameMs !== null && performance.now() - frameMs > 8000) break; // sem imagem: o navegador não decodifica este original
            await raf();
          }
          const st = S?.state;
          const m = st?.medias?.[0];
          return { firstFrameMs: frameMs && Math.round(frameMs), videoFrameMs: videoMs && Math.round(videoMs), status: document.querySelector('.preview-media-status')?.textContent || '', usingProxy: m?.proxy?.status === 'ready', canvas: [document.querySelector('.stage .frame canvas')?.width, document.querySelector('.stage .frame canvas')?.height] };
        }, row.clips);
        row.hasPicture = Boolean(row.open.videoFrameMs);
        if (row.hasPicture) {
          row.probe = await page.evaluate(`(async () => { ${PROBE_SRC}; const r = await runUiPerfProbe({ sections: ['seek', 'scrub', 'scrubBack'${PLAY ? ", 'play'" : ''}], playFrom: 2, seeks: ${QUICK ? 12 : 24}, scrubSeconds: 1.5 }); const P = await import('/editor/js/player.js'); r.backScrub = P.backScrubStats(); const S = await import('/editor/js/store.js'); r.proxyAtEnd = S.state.medias?.[0]?.proxy?.status || null; r.status = document.querySelector('.preview-media-status')?.textContent || ''; return r; })()`);
        }
        // só nos originais: com a prévia leve não há reserva nem perseguição, cada posição é uma busca curta
        if (row.hasPicture && row.state === 'original') row.exact = await page.evaluate(`(async () => { ${EXACT_SRC}; return checkExact(); })()`);
        row.errors = errors;
      } catch (err) { row.error = String(err.message || err).slice(0, 300); }
      await page.close().catch(() => {});
      report.cases.push(row);
      const p = row.probe;
      const sc = (o, k) => (o?.[k] ? `${String(o[k].updatesPerSec).padStart(5)}/s solta ${String(Math.round(o[k].settleMs)).padStart(4)} ms` : '      —');
      console.log(`${(row.key + ' · ' + row.state).padEnd(30)} ${!row.hasPicture ? `SEM IMAGEM (${row.open?.status || row.error || ''})` : `busca ${String(p.seekFrameMs.median).padStart(5)} ms (p90 ${p.seekFrameMs.p90}) | frente 1× ${sc(p.scrub, '1x')} 4× ${sc(p.scrub, '4x')} 16× ${sc(p.scrub, '16x')} | trás 1× ${sc(p.scrubBack, '1x')} 4× ${sc(p.scrubBack, '4x')} 16× ${sc(p.scrubBack, '16x')}${p.backScrub?.length ? ` | reserva ${p.backScrub.map(b => b.failed || `${b.frames} quadros ${b.hw}`).join('; ')}` : ''}`}${row.proxySeconds ? ` | prévia em ${row.proxySeconds.toFixed(1)} s` : ''}`);
      if (p?.playbackFps !== undefined) console.log(`${' '.repeat(30)} tocando: ${p.compositeFps} quadros compostos/s, ${p.droppedPct}% perdidos, ${p.videoDecoderDropped} descartados pelo decodificador`);
      if (row.exact) console.log(`${' '.repeat(30)} quadro ao soltar: ${row.exact.afterScrub.filter(x => x.ok).length}/${row.exact.afterScrub.length} iguais à busca direta (pior diferença ${Math.max(...row.exact.afterScrub.map(x => x.diff ?? 99))}; vizinho ${Math.min(...row.exact.afterScrub.map(x => x.neighborDiff ?? 0))}) | quadro da reserva: ${row.exact.reserve?.shown === false ? 'não apareceu' : `${row.exact.reserve.ok ? 'confere' : 'DIFERE'} (${row.exact.reserve.diff} contra vizinho ${row.exact.reserve.neighborDiff})`}`);
    }

    const ok = report.cases.filter(c => c.probe);
    const worst = (f, pick) => ok.length ? ok.map(c => ({ c: `${c.key} · ${c.state}`, v: pick(c) })).filter(x => Number.isFinite(x.v)).sort((a, b) => f * (b.v - a.v))[0] : null;
    report.totals = {
      cases: report.cases.length,
      withoutPicture: report.cases.filter(c => !c.hasPicture).map(c => `${c.key} · ${c.state}`),
      seekOver200ms: ok.filter(c => c.probe.seekFrameMs.median > 200).map(c => ({ case: `${c.key} · ${c.state}`, medianMs: c.probe.seekFrameMs.median, p90Ms: c.probe.seekFrameMs.p90 })),
      seekP90Over200ms: ok.filter(c => c.probe.seekFrameMs.p90 > 200).map(c => ({ case: `${c.key} · ${c.state}`, p90Ms: c.probe.seekFrameMs.p90 })),
      slowestSeek: worst(1, c => c.probe.seekFrameMs.median),
      backUnder15PerSec: ok.flatMap(c => Object.entries(c.probe.scrubBack || {}).filter(([, v]) => v.updatesPerSec < 15).map(([k, v]) => ({ case: `${c.key} · ${c.state}`, speed: k, perSec: v.updatesPerSec }))),
      slowestSettleBack: worst(1, c => Math.max(...Object.values(c.probe.scrubBack || {}).map(v => v.settleMs))),
      wrongFrameAfterScrub: report.cases.flatMap(c => (c.exact?.afterScrub || []).filter(x => !x.ok).map(x => ({ case: `${c.key} · ${c.state}`, ...x }))),
      reserveFrameWrong: report.cases.filter(c => c.exact?.reserve && c.exact.reserve.shown !== false && !c.exact.reserve.ok).map(c => `${c.key} · ${c.state}`),
      reserveShown: report.cases.filter(c => c.exact?.reserve && c.exact.reserve.shown !== false).map(c => `${c.key} · ${c.state}`),
      proxyWaitPerMinute: Object.fromEntries(report.cases.filter(c => c.proxyPerMinute).map(c => [c.key, c.proxyPerMinute]))
    };
    console.log('\n' + JSON.stringify(report.totals, null, 2));
  } catch (err) {
    report.fatal = err.stack || String(err);
    console.error(report.fatal);
  } finally {
    await browser?.close().catch(() => {});
    if (server) await hardKill(server.pid);
    const out = arg('out', null);
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2)); console.log(`relatório: ${path.resolve(out)}`); }
    // o motor grava o estado mais uma vez ao sair; a limpeza entra depois dele
    process.once('exit', () => { if (!KEEP) { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* fica no temp do sistema */ } } else console.log(`pasta mantida: ${OUT}`); });
    await sleep(300);
    process.exit(report.fatal ? 1 : 0);
  }
})();
