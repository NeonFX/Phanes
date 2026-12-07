#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { launch } = require('puppeteer-core');

const out = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : require('./lib/qa').outDir('preview-decoding');
process.env.CREATIVE_STUDIO_STORAGE = path.join(out, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(out, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(out, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
fs.mkdirSync(out, { recursive: true });

const { storage, timelineEngine, mediaService } = require('../../src/core');
const { createHttpServer } = require('../../server');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

async function run() {
  const report = {};
  const ffmpeg = getToolCapabilities().ffmpeg.path;
  const pid = storage.createProject({ title: 'QA do monitor', format: '16:9', resolution: '720p', fps: 30 }).id;
  for (const [file, source] of [['first.mp4', 'color=red:s=320x180:r=30:d=8'], ['slow.mp4', 'color=blue:s=320x180:r=30:d=8,drawbox=x=0:y=0:w=iw:h=ih:c=green:t=fill:enable=between(t\\,4\\,6)']]) {
    const input = path.join(out, file);
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', source, '-c:v', 'libx264', '-g', '60', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', input]);
    await mediaService.importLocalMedia(pid, input, { proxy: false });
  }
  const unavailable = path.join(out, 'unavailable.mp4');
  fs.copyFileSync(path.join(out, 'slow.mp4'), unavailable);
  await mediaService.importLocalMedia(pid, unavailable, { proxy: false });
  timelineEngine.applyOperations(pid, [
    { type: 'addClip', mediaName: 'first.mp4', trackId: 'v1', start: 0, duration: 5 },
    { type: 'addClip', mediaName: 'slow.mp4', trackId: 'v1', start: 5, duration: 8 },
    { type: 'addClip', mediaName: 'unavailable.mp4', trackId: 'v1', start: 16, duration: 3 }
  ]);
  const server = createHttpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = await launch({ executablePath: process.env.CREATIVE_STUDIO_BROWSER, headless: true, pipe: true });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.setCacheEnabled(false);
    await page.setRequestInterception(true);
    let release;
    let gate = new Promise(resolve => { release = resolve; });
    page.on('request', req => {
      const url = new URL(req.url());
      const name = url.searchParams.get('name');
      if (url.pathname !== '/api/media/file') return req.continue().catch(() => {});
      if (name === 'slow.mp4') return gate.then(() => req.continue().catch(() => {}));
      if (name === 'unavailable.mp4') return req.abort().catch(() => {});
      return req.continue().catch(() => {});
    });
    await page.evaluateOnNewDocument(() => {
      window.qaPicture = () => {
        const c = document.querySelector('.stage .frame canvas');
        if (!c) return null;
        const rgb = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
        if (rgb[0] > 120 && rgb[1] < 50 && rgb[2] < 50) return 'red';
        if (rgb[1] > 80 && rgb[0] < 50 && rgb[2] < 50) return 'green';
        if (rgb[2] > 120 && rgb[0] < 50 && rgb[1] < 50) return 'blue';
        return rgb[0] < 15 && rgb[1] < 15 && rgb[2] < 15 ? 'black' : [...rgb].join(',');
      };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/editor/#/project/${pid}`, { waitUntil: 'domcontentloaded' });
    const ready = color => page.waitForFunction(expected => window.qaPicture() === expected, { timeout: 12000 }, color);
    const seek = async (t) => page.evaluate(async t => (await import('/editor/js/store.js')).setPlayhead(t), t);
    const snapshot = async (key) => {
      const data = await page.evaluate(() => document.querySelector('.stage .frame canvas').toDataURL());
      fs.writeFileSync(path.join(out, `${key}.png`), Buffer.from(data.split(',')[1], 'base64'));
    };
    await ready('red');
    await seek(7);
    await delay(300);
    report.blockedCut = await page.evaluate(() => window.qaPicture());
    report.loadingStatus = await page.evaluate(() => document.querySelector('.preview-media-status')?.textContent || '');
    await snapshot('cut-while-loading');
    await page.setViewport({ width: 1450, height: 1000 });
    await delay(100);
    report.resizeWhileBlocked = await page.evaluate(() => window.qaPicture());
    await seek(10);
    await seek(5);
    await seek(10);
    await delay(100);
    report.latestSeekWhileBlocked = await page.evaluate(() => window.qaPicture());
    release();
    await ready('green');
    await snapshot('latest-frame');
    report.latestSeek = 'green';
    await seek(7);
    await ready('blue');
    await seek(10);
    await ready('green');
    report.sameFileSeek = ['blue', 'green'];
    await seek(14);
    await ready('black');
    report.emptyGap = 'black';
    await seek(2);
    await ready('red');
    await seek(17);
    await ready('black');
    report.missingSource = await page.evaluate(() => document.querySelector('.preview-media-status')?.textContent || '');

    gate = new Promise(resolve => { release = resolve; });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ready('red');
    await seek(4.5);
    await page.click('.play-btn');
    await page.waitForFunction(async () => (await import('/editor/js/store.js')).state.playhead > 5.25);
    report.cutDuringPlayback = await page.evaluate(() => window.qaPicture());
    release();
    await ready('blue');
    await page.click('.play-btn');

    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
    assert.equal(report.blockedCut, 'red', 'a decodificação pendente não pode apagar o quadro anterior');
    assert.match(report.loadingStatus, /carregando quadro/i);
    assert.equal(report.resizeWhileBlocked, 'red');
    assert.equal(report.latestSeekWhileBlocked, 'red');
    assert.match(report.missingSource, /indisponível/i);
    assert.equal(report.cutDuringPlayback, 'red', 'o corte em reprodução também deve manter a última imagem disponível');
    console.log(`Preview: nove verificações passaram. ${out}`);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
