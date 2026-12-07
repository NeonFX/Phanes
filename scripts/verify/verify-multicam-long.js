#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { launch } = require('puppeteer-core');

const out = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : require('./lib/qa').outDir('multicam-long');
const mode = process.argv[3];
process.env.CREATIVE_STUDIO_STORAGE = path.join(out, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(out, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(out, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
fs.mkdirSync(out, { recursive: true });

const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const multicam = require('../../src/core/timeline/multicam-service');
const { exportTimelineToFile } = require('../../src/core/export/frame-exporter');
const { createHttpServer } = require('../../server');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const tools = getToolCapabilities();

const duration = 2760;
const fps = '30000/1001';
const sampleRate = 8000;
const cameras = [
  { name: 'Wide.mp4', color: 'red', size: '3840x2160', sceneStart: 2, gain: 0.75 },
  { name: 'Side.mp4', color: 'green', size: '1920x1080', sceneStart: 5.375, gain: 0.42, vfr: true },
  { name: 'Close.mp4', color: 'blue', size: '1280x720', sceneStart: 0.75, gain: 0.6 }
];
const recorder = 'Recorder.wav';
const file = name => path.join(out, name);
const ff = args => execFileSync(tools.ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
const probe = (f, ...args) => JSON.parse(execFileSync(tools.ffprobe.path, ['-v', 'error', ...args, '-of', 'json', f], { windowsHide: true }));
const names = cameras.map(c => c.name);
const round = n => Math.round(n * 1000) / 1000;

function makeScene() {
  let seed = 78291;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const audio = new Int16Array((duration + 8) * sampleRate);
  for (let i = 1200; i < audio.length - sampleRate; i += Math.floor(sampleRate * (0.12 + random() * 0.52))) {
    const count = Math.floor(sampleRate * (0.07 + random() * 0.1));
    const gain = 0.25 + random() * 0.58;
    const pitch = 240 + random() * 800;
    for (let j = 0; j < count; j++) {
      const envelope = gain * Math.exp(-j * 4 / count);
      audio[i + j] += Math.round(12000 * envelope * (Math.sin(j * pitch * 2 * Math.PI / sampleRate) + random() - 0.5));
    }
  }
  return audio;
}

function writeWav(dest, audio, start, seconds, gain) {
  const samples = audio.subarray(Math.round(start * sampleRate), Math.round((start + seconds) * sampleRate));
  const pcm = Buffer.allocUnsafe(44 + samples.length * 2);
  pcm.write('RIFF', 0); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(sampleRate, 24); pcm.writeUInt32LE(sampleRate * 2, 28);
  pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.round(samples[i] * gain), 44 + i * 2);
  fs.writeFileSync(dest, pcm);
}

function fixtures() {
  if (fs.existsSync(file('fixtures.json'))) return;
  const audio = makeScene();
  writeWav(file(recorder), audio, 0, duration + 8, 1);
  for (const c of cameras) {
    const stem = c.name.slice(0, -4);
    const video = file(`${stem}-loop.mp4`);
    const track = file(`${stem}.wav`);
    const filter = 'drawbox=x=iw/16:y=ih/12:w=iw/4:h=ih/6:c=white:t=fill:enable=lt(mod(t\\,2)\\,1)';
    const vfr = ",select='not(eq(mod(n,5),4))'";
    ff(['-f', 'lavfi', '-i', `color=${c.color}:s=${c.size}:r=${fps}:d=8.008`, '-vf', filter + (c.vfr ? vfr : ''),
      '-fps_mode', 'vfr', '-c:v', 'libx264', '-threads', '6', '-preset', 'ultrafast', '-g', '120', '-keyint_min', '120', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', video]);
    writeWav(track, audio, c.sceneStart, duration, c.gain);
    ff(['-stream_loop', '-1', '-i', video, '-i', track, '-t', String(duration), '-c:v', 'copy', '-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart', file(c.name)]);
    fs.rmSync(video);
    fs.rmSync(track);
    console.log(`Fonte de ${duration / 60} min pronta: ${c.name}`);
  }
  fs.writeFileSync(file('fixtures.json'), JSON.stringify({ duration, fps, sampleRate, cameras, recorder }, null, 2));
}

function assertColor(rgb, camera) {
  const channel = ['red', 'green', 'blue'].indexOf(camera.color);
  assert.ok(rgb[channel] > 72 && rgb.every((v, i) => i === channel || v < 55), `${camera.name}: RGB ${rgb}`);
}

function exportAudioAlignment(exported, rangeStart) {
  const pcm = f => ['-i', f, '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', 'pipe:1'];
  const actual = ff(pcm(exported));
  const expected = ff(['-ss', String(rangeStart + 2 - 0.1), '-t', '8.2', ...pcm(file(recorder))]);
  let best = { score: 0, lagMs: null };
  // Correlaciona o PCM dentro da janela. Desconsidera os extremos do corte de exportação.
  for (let lag = -320; lag <= 320; lag++) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 600; i < Math.min(actual.length / 2, 32000) - 600; i += 4) {
      const a = actual.readInt16LE(i * 2), b = expected.readInt16LE((400 + i + lag) * 2);
      ab += a * b; aa += a * a; bb += b * b;
    }
    const score = ab / Math.sqrt(aa * bb);
    if (score > best.score) best = { score, lagMs: lag / 4 };
  }
  assert.ok(best.score > 0.85 && Math.abs(best.lagMs) <= 30, `Atraso no áudio de ${exported}: ${JSON.stringify(best)}`);
  return { ...best, score: round(best.score) };
}

async function verify() {
  const report = { host: os.cpus()[0]?.model, tools: { node: process.version }, duration, fps, sources: [], preview: [], exports: [] };
  const write = () => fs.writeFileSync(file('report.json'), JSON.stringify(report, null, 2));
  const pid = storage.createProject({ title: 'Multicâmera 46 min', format: '16:9', resolution: '1080p', fps }).id;
  report.projectId = pid;
  for (const name of [...names, recorder]) {
    await media.importLocalMedia(pid, file(name), { proxy: false });
    const source = probe(file(name), '-show_entries', 'format=duration,size:stream=width,height,r_frame_rate,avg_frame_rate,codec_name');
    assert.ok(+source.format.duration >= duration - 0.05, `${name}: duração real insuficiente`);
    report.sources.push({ name, ...source });
  }
  const vfr = probe(file('Side.mp4'), '-select_streams', 'v:0', '-read_intervals', '%+2', '-show_entries', 'packet=pts_time');
  const pts = vfr.packets.map(p => +p.pts_time).sort((a, b) => a - b);
  report.vfrFrameDurations = [...new Set(pts.slice(1).map((t, i) => round(t - pts[i])))];
  assert.ok(report.vfrFrameDurations.length > 1, 'a fonte Side deve ter cadence variável');
  const proxyStarted = Date.now();
  media.ensureProxy(pid, 'Close.mp4', { force: true });
  const beforeSync = Date.now();
  const made = await multicam.createMulticam(pid, { medias: [...names, recorder], sync: 'audio' });
  assert.deepEqual(made.unsynced, []);
  assert.equal(made.audio, 'a4');
  for (const [i, sceneStart] of [...cameras.map(c => c.sceneStart), 0].entries()) {
    const error = Math.abs(made.angles[i].offset - (2 - sceneStart));
    assert.ok(error <= 0.03, `${made.angles[i].name}: erro de ${error} s`);
  }
  report.sync = { ms: Date.now() - beforeSync, angles: made.angles };
  console.log('Sincronismo encontrado nas quatro fontes');
  const timeline = () => te.getTimeline(pid);
  const pieces = () => multicam.describeMulticams(timeline())[0].pieces;
  const end = timeline().duration;
  assert.ok(end >= duration - 0.05, `Duração da montagem: ${end}`);
  const cuts = [{ at: 110, angle: 2 }, { at: 1380, angle: 3 }, { at: 2640, angle: 1 }, { at: 2720, angle: 2 }];
  const samplePoints = [8, 109.5, 110.5, 1379.5, 1380.5, 2639.5, 2640.5, 2719.5, 2720.5, end - 1];
  for (const { at, angle } of cuts.slice(0, -1)) {
    const piece = pieces().find(p => at >= p.start && at < p.start + p.duration);
    te.applyOperations(pid, [{ type: 'switchAngle', clipId: piece.clipId, angle: `a${angle}`, at }]);
  }
  const beforeLastCut = pieces();
  write();

  const server = createHttpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = await launch({ executablePath: process.env.CREATIVE_STUDIO_BROWSER, headless: true, pipe: true });
    report.tools.browser = await browser.version();
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e)));
    await page.setViewport({ width: 1420, height: 930 });
    await page.goto(`http://127.0.0.1:${server.address().port}/editor/#/project/${pid}`, { waitUntil: 'domcontentloaded' });
    const go = t => page.evaluate(async at => (await import('/editor/js/store.js')).setPlayhead(at), t);
    await page.waitForSelector('.stage .frame canvas');
    const lastCut = cuts.at(-1);
    await go(lastCut.at);
    await page.waitForSelector('.mc-tile:nth-child(2)', { visible: true });
    await page.click('.mc-tile:nth-child(2)');
    await page.waitForFunction(async at => (await import('/editor/js/store.js')).state.timeline.clips.some(c => c.multicam?.angle === 'a2' && Math.abs(c.start - at) < 0.08), {}, lastCut.at);
    assert.equal(pieces().length, 5);
    const saved = pieces();
    te.undo(pid, { client: 'QA multicam longa' });
    assert.deepEqual(pieces(), beforeLastCut);
    te.redo(pid, { client: 'QA multicam longa' });
    assert.deepEqual(pieces(), saved);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(async at => (await import('/editor/js/store.js')).state.timeline?.clips.some(c => c.multicam?.angle === 'a2' && Math.abs(c.start - at) < 0.08), {}, lastCut.at);
    report.cuts = saved;
    report.undoRedoAndReopen = true;

    async function readAt(t) {
      const active = pieces().find(p => t >= p.start && t < p.start + p.duration);
      const channel = Number(active.angle.slice(1)) - 1;
      const started = Date.now();
      await go(t);
      const expectedVideo = made.angles.slice(0, 3).map(a => t + a.offset);
      const handle = await page.waitForFunction(async ({ channel, t, expectedVideo }) => {
        const player = await import('/editor/js/player.js');
        const { state } = await import('/editor/js/store.js');
        if (player.picturePending() || state.playhead !== t) return false;
        const canvas = document.querySelector('.stage .frame canvas');
        const rgb = [...canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data].slice(0, 3);
        if (rgb[channel] <= 72 || rgb.some((v, i) => i !== channel && v >= 55)) return false;
        const tiles = [...document.querySelectorAll('.mc-tile')];
        if (tiles.length !== 3) return false;
        const samples = [];
        for (const [i, tile] of tiles.entries()) {
          const v = tile.querySelector('video');
          if (tile.classList.contains('off')) samples.push({ off: true });
          // os visores buscam depois do monitor: espera cada câmera chegar ao instante pedido
          else if (v.seeking || v.readyState < 2 || Math.abs(v.currentTime - expectedVideo[i]) > 0.07) return false;
          else samples.push({ at: v.currentTime, w: v.videoWidth, proxy: new URL(v.currentSrc).searchParams.get('v') });
        }
        return { rgb, tiles: samples };
      }, { timeout: 35000, polling: 80 }, { channel, t, expectedVideo }).catch(async err => {
        const seen = await page.evaluate(async () => {
          const player = await import('/editor/js/player.js');
          const { state } = await import('/editor/js/store.js');
          return { playhead: state.playhead, pending: player.picturePending(), status: document.querySelector('.preview-media-status')?.textContent,
            medias: state.medias.map(m => [m.name, m.proxy?.status, m.proxy?.progress]),
            tiles: [...document.querySelectorAll('.mc-tile')].map(tile => { const v = tile.querySelector('video'); return { cls: tile.className, at: v.currentTime, seeking: v.seeking, ready: v.readyState, error: v.error?.message || null, src: new URL(v.currentSrc || v.src, location.href).search }; }) };
        }).catch(e => String(e));
        throw new Error(`Monitor e visores não chegaram a ${t} (esperado ${JSON.stringify(expectedVideo)}): ${JSON.stringify(seen)}`, { cause: err });
      });
      const sample = await handle.jsonValue();
      await handle.dispose();
      sample.tiles.forEach((tile, i) => {
        const expected = expectedVideo[i];
        if (expected >= duration - 0.05 || expected < -0.02) assert.equal(tile.off, true);
        else assert.ok(Math.abs(expected - tile.at) <= 0.07, `Visor ${i + 1} a ${t}: ${JSON.stringify(tile)} esperado ${expected}`);
      });
      report.preview.push({ t: round(t), angle: active.angle, ms: Date.now() - started, ...sample });
      write();
    }
    for (const t of samplePoints) await readAt(t);
    console.log('Preview e três visores conferidos em dez pontos da sequência');

    for (const [i, cut] of [cuts[0], cuts[1], cuts[3]].entries()) {
      const at = pieces().find(p => Math.abs(p.start - cut.at) < 0.08).start;
      const range = { start: at - 4, end: at + 4 };
      const dest = file(`cut-${i + 1}.mp4`);
      await exportTimelineToFile(pid, timeline(), dest, { width: 1280, height: 720, fpsRate: fps, range, workers: 1 });
      const summary = probe(dest, '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate');
      assert.ok(Math.abs(+summary.format.duration - 8) < 0.1);
      const angleBefore = Number(pieces().find(p => p.start <= at - 1 && p.start + p.duration > at - 1).angle.slice(1));
      for (const [offset, angle] of [[3.9, angleBefore], [4.1, cut.angle]]) {
        const rgb = [...ff(['-ss', String(offset), '-i', dest, '-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'])];
        assertColor(rgb, cameras[angle - 1]);
      }
      report.exports.push({ at, sample: path.basename(dest), streams: summary.streams, audio: exportAudioAlignment(dest, range.start) });
      write();
    }

    const proxyDeadline = proxyStarted + 20 * 60 * 1000;
    for (;;) {
      const job = media.ensureProxy(pid, 'Close.mp4', { force: true });
      if (job.status === 'ready') break;
      assert.ok(job.status === 'running' && Date.now() < proxyDeadline, `Proxy: ${JSON.stringify(job)}`);
      await delay(3000);
    }
    const proxy = probe(media.proxyPath(pid, 'Close.mp4'), '-show_entries', 'format=duration:stream=codec_type,width,height');
    assert.ok(+proxy.format.duration >= duration - 0.05);
    await page.evaluate(async () => (await import('/editor/js/store.js')).refreshMedias());
    await readAt(1380.5);
    assert.equal(report.preview.at(-1).tiles[2].proxy, 'p', 'o visor deve migrar para o proxy pronto');
    report.proxy = { mediaName: 'Close.mp4', ms: Date.now() - proxyStarted, ...proxy };
    assert.deepEqual(pageErrors, []);
    report.passed = true;
    write();
    console.log(`Projeto longo passou: ${out}`);
  } finally {
    write();
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

async function main() {
  fixtures();
  if (mode !== '--fixtures-only') await verify();
}

main().catch(error => { console.error(error); process.exitCode = 1; });
