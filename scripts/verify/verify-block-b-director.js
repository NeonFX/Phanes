'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const out = path.join(root, '.qa/block-b/director', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(out, { recursive: true });
Object.assign(process.env, {
  CREATIVE_STUDIO_STORAGE: path.join(out, 'storage'),
  CREATIVE_STUDIO_APPDATA_DIR: path.join(out, 'appdata'),
  CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(out, 'legacy')
});

const { storage, mediaService, timelineEngine } = require('../../src/core');
const { motionTrack } = require('../../src/core/vision/motion-track');
const { presenterDepthService } = require('../../src/core/vision/presenter-depth-service');
const { creativeEngine } = require('../../src/core/creative/creative-engine');
const { mediaIntelligenceService } = require('../../src/core/vision/media-intelligence-service');
const { renderStill, exportTimelineToFile } = require('../../src/core/export/frame-exporter');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const { executeMcpTool } = require('../../src/mcp/tools');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { createHttpServer } = require('../../server');
const { launch } = require('puppeteer-core');
const width = 480, height = 270;
const report = {};
const save = () => fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
const fixture = name => path.join(root, '.qa', name);
const film = fixture('cinematic/production/footage/src/mixkit-2028-1080.mp4');
const dayPlate = fixture('cinematic/production/footage/src/mixkit-1618-1080.mp4');
const screen = fixture('product-parity/inputs/demo/screen-demo-raw.mp4');
// verify-presenter-depth.js recria este workspace a cada execução (o id do projeto muda): procura a pasta com o par fala + recorte
const depth = (() => {
  const projects = fixture('presenter-depth/scenario-a/workspace/projects');
  const dirs = fs.existsSync(projects) ? fs.readdirSync(projects).map(id => path.join(projects, id, 'raw')) : [];
  return dirs.find(dir => ['scenario-a-talk.mp4', 'matte_6715d4331ee4.webm'].every(name => fs.existsSync(path.join(dir, name)))) || path.join(projects, '(sem projeto com scenario-a-talk.mp4)', 'raw');
})();
const ffmpeg = () => getToolCapabilities().ffmpeg.path;
const call = (projectId, action, args = {}, scopes = ['read', 'edit', 'render']) => executeMcpTool('visual_pipeline', { projectId, action, ...args }, { clientName: 'block-b-qa', transport: 'mcp', scopes });

async function media(pid, file) {
  assert(fs.existsSync(file), `Missing fixture ${file}`);
  return (await mediaService.importLocalMedia(pid, file)).media.name;
}

async function pixels(source) {
  const canvas = createCanvas(width, height), ctx = canvas.getContext('2d');
  ctx.drawImage(await loadImage(source), 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

function metric(a, b) {
  let sum = 0, over20 = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let color = 0; color < 3; color++) {
      const delta = Math.abs(a[i + color] - b[i + color]);
      sum += delta;
      if (delta > 20) over20++;
    }
  }
  return { mae: +(4 * sum / (3 * a.length)).toFixed(3), over20Pct: +(400 * over20 / (3 * a.length)).toFixed(2) };
}

async function still(pid, name, time, tl = timelineEngine.getTimeline(pid)) {
  const frame = await renderStill(pid, tl, time, { width, format: 'png' });
  const file = path.join(out, name + '.png');
  fs.writeFileSync(file, frame.buffer);
  return { file, buffer: frame.buffer, label: name };
}

async function main() {
  assert(ffmpeg(), 'FFmpeg local is required');
  const shot = storage.createProject({ title: 'Bloco B · cortes de QA', format: '16:9', resolution: '1080p', fps: 25 });
  const pid = shot.id;
  const [broll, desktop] = await Promise.all([media(pid, film), media(pid, screen)]);
  const add = [
    { type: 'addMedia', trackId: 'v1', clipId: 'film', mediaName: broll, start: 0, inPoint: 0.4, duration: 1.44 },
    { type: 'addMedia', trackId: 'v1', clipId: 'screen', mediaName: desktop, start: 1.44, inPoint: 0.6, duration: 1.56 }
  ];
  timelineEngine.applyOperations(pid, add);
  const base = timelineEngine.getTimeline(pid);
  const initial = await still(pid, 'film-original', 0.8);
  const initialScreen = await still(pid, 'screen-original', 2.08);
  const lutRows = ['TITLE "SDR warm tone"', 'LUT_3D_SIZE 3'];
  for (const b of [0, 0.5, 1]) for (const g of [0, 0.5, 1]) for (const r of [0, 0.5, 1]) {
    lutRows.push(`${r + 0.04 * r * (1 - r)} ${g} ${b - 0.06 * b * (1 - b)}`);
  }
  const imported = await call(pid, 'lut-import', { content: lutRows.join('\n'), name: 'Tonalidade quente' });

  const context = await call(pid, 'direction-context', { start: 0, end: 3 });
  assert.equal(context.revision, base.revision);
  assert.equal(context.clips.length, 2);
  const audition = await call(pid, 'direction-audition', {
    start: 0, end: 1.44, expectedRevision: base.revision, count: 3,
    intent: 'Aproximar gradualmente o olhar da cidade à noite e preservar a separação entre as luzes e as silhuetas.',
    operations: [
      { type: 'setColor', clipId: 'film', color: { highlights: -8, shadows: 4, saturation: -4 }, lut: { id: imported.lut.id, intensity: 65 } },
      { type: 'setCamera', clipId: 'film', camera: { preset: 'push-in', intensity: 65, target: { x: 0.57, y: 0.47 } } },
      { type: 'setEffects', clipId: 'film', effects: [{ type: 'halation', amount: 12, params: { threshold: 0.82, radius: 18, spread: 0.55 } }] }
    ]
  });
  fs.copyFileSync(audition.comparison, path.join(out, 'film-audition.jpg'));
  assert.equal(timelineEngine.getTimeline(pid).revision, base.revision);
  await assert.rejects(call(pid, 'direction-review', { auditionId: audition.id, decision: 'accept', observation: 'sem escopo edit' }, ['read', 'render']));
  const result = await call(pid, 'direction-review', { auditionId: audition.id, decision: 'accept', observation: 'A aproximação é gradual e a correção preserva textura e separação de tons. Verificar cadência no trecho e reenquadrar se o sujeito encostar na borda.' });
  assert.equal(result.status, 'accepted');

  const after = timelineEngine.getTimeline(pid);
  assert(after.clips.find(c => c.id === 'film').keyframes['camera.zoom'].at(-1).v > 1);
  const edited = await still(pid, 'film-adjusted', 0.8);
  const editedAgain = await renderStill(pid, after, 0.8, { width, format: 'png' });
  assert(editedAgain.buffer.equals(edited.buffer), 'Repeated frame must be deterministic');
  await assert.rejects(call(pid, 'camera-apply', { clipId: 'film', camera: { reset: true }, expectedRevision: base.revision }));
  timelineEngine.undo(pid);
  assert.equal(timelineEngine.getTimeline(pid).clips.find(c => c.id === 'film').keyframes['camera.zoom'], undefined);
  timelineEngine.redo(pid);
  assert(timelineEngine.getTimeline(pid).clips.find(c => c.id === 'film').keyframes['camera.zoom']);

  const pitch = await call(pid, 'direction-audition', {
    start: 1.44, end: 3, count: 2, intent: 'Preservar hierarquia e legibilidade da captura de tela.',
    operations: [{ type: 'setEffects', clipId: 'screen', effects: [{ type: 'chromatic-aberration', amount: 80, params: { shift: 18 } }] }]
  });
  fs.copyFileSync(pitch.comparison, path.join(out, 'screen-rejected.jpg'));
  await call(pid, 'direction-review', { auditionId: pitch.id, decision: 'reject', observation: 'Franja cromática cria contornos em texto e reduz a leitura. Manter a captura limpa.' });
  const unchanged = await still(pid, 'screen-kept', 2.08);
  assert.equal(metric(await pixels(initialScreen.file), await pixels(unchanged.file)).mae, 0);
  report.direction = { accepted: audition.id, rejected: pitch.id, originalToAccepted: metric(await pixels(initial.file), await pixels(edited.file)), samples: audition.samples };
  save();

  // Real browser, served React inspector, canonical API and the actual HTMLVideoElement player.
  const server = createHttpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    const executablePath = process.env.CREATIVE_STUDIO_BROWSER || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
    browser = await launch({ executablePath, headless: true, pipe: true, userDataDir: path.join(out, 'browser'), args: ['--disable-extensions', '--disable-background-networking'] });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setViewport({ width: 1600, height: 1020 });
    const lutLoaded = page.waitForResponse(response => response.url().includes(`/luts/${imported.lut.id}/cube`) && response.ok());
    await page.goto(`http://127.0.0.1:${server.address().port}/editor/#/project/${pid}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.cs-inspector');
    await page.evaluate(async () => {
      const store = await import('/editor/js/store.js');
      store.select('film');
      store.setPlayhead(0.8);
    });
    await page.waitForFunction(() => document.querySelector('.cs-inspector')?.textContent.includes('Câmera'));
    await lutLoaded;
    await page.waitForFunction(async () => !(await import('/editor/js/player.js')).mediaPending());
    const capture = await page.evaluate(async () => {
      const player = await import('/editor/js/player.js');
      const store = await import('/editor/js/store.js');
      const next = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new Error('Player did not render')); }, 5000);
        const off = store.subscribe('rendered', () => { clearTimeout(timer); off(); resolve(); });
      });
      player.requestRender();
      await next;
      const sample = player.samplePreviewCanvas(480);
      const canvas = document.createElement('canvas'); canvas.width = sample.width; canvas.height = sample.height;
      canvas.getContext('2d').putImageData(sample, 0, 0);
      return canvas.toDataURL();
    });
    const preview = path.join(out, 'film-live-editor.png');
    fs.writeFileSync(preview, Buffer.from(capture.split(',')[1], 'base64'));
    const applyCamera = await call(pid, 'camera-apply', { clipId: 'film', camera: { preset: 'push-in', intensity: 85 }, expectedRevision: timelineEngine.getTimeline(pid).revision });
    await page.waitForFunction(async rev => (await import('/editor/js/store.js')).state.timeline.revision === rev, {}, applyCamera.revision);
    await page.evaluate(() => {
      const header = Array.from(document.querySelectorAll('.cs-inspector button')).find(b => b.textContent.trim().startsWith('Câmera'));
      if (header?.getAttribute('aria-expanded') === 'false') header.click();
    });
    await page.waitForSelector('select[aria-label="Movimento de câmera"]', { visible: true });
    await page.select('select[aria-label="Movimento de câmera"]', 'pull-out');
    await page.locator('::-p-text(Aplicar movimento)').click();
    await page.waitForFunction(async rev => (await import('/editor/js/store.js')).state.timeline.revision !== rev, {}, applyCamera.revision);
    const manual = await call(pid, 'direction-context', { start: 0, end: 1.4 });
    const zoom = manual.clips.find(c => c.id === 'film').keyframes['camera.zoom'];
    assert(zoom[0].v > zoom.at(-1).v, 'Manual camera edit must be visible in MCP');
    const preset = await call(pid, 'camera-preset-save', { clipId: 'film', name: 'Recuo revisado', expectedRevision: manual.revision });
    assert((await call(pid, 'camera-presets')).presets.some(p => p.id === preset.preset.id));
    const reuse = await call(pid, 'camera-apply', { clipId: 'film', camera: { savedPresetId: preset.preset.id } });
    assert.deepEqual(reuse.cameraKeyframes['camera.zoom'], zoom);
    await page.screenshot({ path: path.join(out, 'editor-camera.png') });
    const dialogProposal = await call(pid, 'direction-audition', {
      start: 1.44, end: 3, count: 1, intent: 'Conferir na interface se a gravação precisa de brilho extra.',
      operations: [{ type: 'setColor', clipId: 'screen', color: { exposure: 6 } }]
    });
    await page.click('.lib-tab[data-group="ai"]');
    await page.click('.lib-sub [data-tab="direction"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.direction-panel details')].some(d => d.textContent.includes('Conferir na interface')));
    await page.evaluate(() => {
      const details = [...document.querySelectorAll('.direction-panel details')].find(d => d.textContent.includes('Conferir na interface'));
      details.open = true;
      const row = [...details.querySelectorAll('.pn-row')].find(item => item.textContent.includes('Conferir na interface'));
      row.querySelector('button').click();
    });
    const observation = 'textarea[aria-label="Observação visual"]';
    await page.waitForSelector(observation, { visible: true });
    await page.type(observation, 'Comparação de QA: manter a hierarquia e a luminosidade da captura original.');
    await page.locator('::-p-text(Descartar)').click();
    await page.waitForFunction(() => document.body.innerText.includes('Proposta descartada.'));
    assert.equal((await call(pid, 'direction-get', { auditionId: dialogProposal.id })).status, 'rejected');
    await page.screenshot({ path: path.join(out, 'editor-visual-review.png') });
    const regionTrack = await page.evaluate(async () => {
      const { api, state } = await import('/editor/js/store.js');
      return api(`/projects/${state.projectId}/tracking/paths`, { json: { clipId: 'screen', time: 2.08, rect: [0.38, 0.18, 0.12, 0.19] } });
    });
    assert(regionTrack.id && regionTrack.summary.coverage > 0.7);

    const playback = await page.evaluate(async () => {
      const store = await import('/editor/js/store.js'), player = await import('/editor/js/player.js');
      const canvas = document.querySelector('.stage .frame canvas');
      const original = canvas.width, widths = [];
      store.setPlayhead(0.2);
      const unsubscribe = store.subscribe('rendered', () => { if (store.state.playing) widths.push(canvas.width); });
      player.play();
      await new Promise(resolve => setTimeout(resolve, 930));
      player.pause();
      unsubscribe();
      // o quadro do pause pode esperar a busca do vídeo: a primeira composição parada tem de sair em resolução plena
      const paused = new Promise(resolve => {
        const timer = setTimeout(() => { off(); resolve(null); }, 5000);
        const off = store.subscribe('rendered', () => { clearTimeout(timer); off(); resolve(canvas.width); });
      });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const restored = canvas.width;
      return { original, min: Math.min(original, ...widths), restored, pausedRender: await paused, rendered: widths.length };
    });
    assert(playback.rendered > 2 && playback.restored === playback.original && playback.pausedRender === playback.original, `Pause must restore normal preview resolution: ${JSON.stringify(playback)}`);
    assert.deepEqual(errors, []);
    const encoded = path.join(out, 'film-parity.mp4');
    await exportTimelineToFile(pid, after, encoded, { fps: 25, width, height, range: { start: 0, end: 1.44 }, encoder: 'libx264', includeAudio: false });
    const decoded = path.join(out, 'film-export-frame.png');
    const extract = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', encoded, '-vf', 'select=eq(n\\,20)', '-frames:v', '1', decoded], { windowsHide: true, encoding: 'utf8' });
    assert.equal(extract.status, 0, extract.stderr);
    const previewPixels = await pixels(preview), stillPixels = await pixels(edited.file), exportPixels = await pixels(decoded);
    report.liveEditor = { browserToStill: metric(previewPixels, stillPixels), browserToMp4: metric(previewPixels, exportPixels), stillToMp4: metric(stillPixels, exportPixels), mcpToUi: true, uiToMcp: true, reviewDialog: true, regionTrack: regionTrack.id, playback };
    save();
    assert(report.liveEditor.browserToMp4.mae < 10, `Preview/export mismatch: ${JSON.stringify(report.liveEditor)}`);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }

  const track = await motionTrack.track(pid, { mediaName: desktop, at: 1.0, rect: [0.38, 0.18, 0.12, 0.19], from: 0.6, to: 2.15, label: 'Rosto na prévia da interface' });
  const follows = await call(pid, 'camera-apply', { clipId: 'screen', camera: { trackId: track.id, intensity: 38, zoom: 1.19, target: { x: 0.42, y: 0.38 } }, expectedRevision: timelineEngine.getTimeline(pid).revision });
  assert(follows.cameraKeyframes['camera.panX'].length >= 2);
  report.tracking = { id: track.id, summary: track.summary, keys: follows.cameraKeyframes['camera.panX'].length };
  await still(pid, 'screen-tracking', 2.08);
  save();

  const two = storage.createProject({ title: 'Bloco B · recorte e fundo', format: '16:9', resolution: '1080p', fps: 25 });
  const [presenter, matte, background] = await Promise.all([
    media(two.id, path.join(depth, 'scenario-a-talk.mp4')),
    media(two.id, path.join(depth, 'matte_6715d4331ee4.webm')),
    media(two.id, dayPlate)
  ]);
  timelineEngine.applyOperations(two.id, [
    ...presenterDepthService.trackOps(timelineEngine.getTimeline(two.id)),
    { type: 'updateTrack', trackId: 'v1', hidden: true },
    { type: 'addMedia', trackId: 'v1', clipId: 'speaker', mediaName: presenter, start: 0, duration: 1.6, transform: { scale: 0.88, x: -250, y: 74 } },
    { type: 'addMedia', trackId: 'ov1', clipId: 'background', mediaName: background, start: 0, duration: 1.6, transform: { fit: 'cover' }, audio: { muted: true } },
    { type: 'addMedia', trackId: 'dp1', clipId: 'cutout', mediaName: matte, subject: { sourceClipId: 'speaker', segmentId: 'seg-6715d4331ee4', srcStart: 0 }, start: 0, duration: 1.6, audio: { muted: true } }
  ]);
  const face = await motionTrack.track(two.id, { mediaName: presenter, at: 0.6, rect: [0.373, 0.14, 0.195, 0.37], from: 0, to: 1.6, label: 'Rosto do apresentador' });
  const followFace = await call(two.id, 'camera-apply', { clipId: 'speaker', camera: { trackId: face.id, zoom: 1.45, target: { x: 0.44, y: 0.42 } } });
  assert(face.summary.travel > 0.01 && new Set(followFace.cameraKeyframes['camera.panY'].map(k => k.v)).size > 1, 'Face motion must drive camera keyframes');
  report.tracking.face = { summary: face.summary, keys: followFace.cameraKeyframes['camera.panY'].length };
  await call(two.id, 'camera-apply', { clipId: 'speaker', camera: { reset: true } });
  await call(two.id, 'color-apply', { clipId: 'cutout', color: { highlights: -12, saturation: -7, temperature: 4 } });
  const depthBase = await still(two.id, 'depth-neutral', 0.8);
  const parallax = await call(two.id, 'camera-apply', { clipId: 'cutout', camera: { depthPreset: 'parallax', backgroundClipId: 'background', intensity: 70 } });
  assert(parallax.cameraKeyframes['camera.panX'][0].v !== parallax.cameraKeyframes['camera.panX'].at(-1).v);
  const depthEdit = await still(two.id, 'depth-parallax', 0.8);
  await call(two.id, 'camera-apply', { clipId: 'cutout', camera: { depthPreset: 'rack-focus', backgroundClipId: 'background', intensity: 75 } });
  const rack = await Promise.all([still(two.id, 'depth-focus-start', 0.12), still(two.id, 'depth-focus-end', 1.44)]);
  report.depth = { change: metric(await pixels(depthBase.file), await pixels(depthEdit.file)), actualMatte: matte };
  assert(report.depth.change.mae > 0.7);
  const sheet = await mediaIntelligenceService.sheetFromFiles([depthBase, depthEdit, ...rack]);
  fs.writeFileSync(path.join(out, 'depth-comparison.jpg'), sheet.buffer);
  save();

  // The normal composition worker proves seek determinism with shuffled times inside its sandbox.
  const html = `<script type="module">
  import { createStage, directorCamera, post } from 'creative/stage';
  import * as THREE from 'three';
  const stage = createStage({ width:640, height:360, fov:32 });
  const hero = new THREE.Mesh(new THREE.IcosahedronGeometry(1.35, 1), new THREE.MeshStandardMaterial({color:0x517881, roughness:0.38}));
  hero.position.set(0,1.5,0); hero.castShadow = true; stage.scene.add(hero);
  for (let i = 0; i < 7; i++) {
    const tile = new THREE.Mesh(new THREE.BoxGeometry(0.85, 0.13, 0.85), new THREE.MeshStandardMaterial({color:i % 2 ? 0xdbc2a2 : 0x9f8870, roughness:0.75}));
    tile.position.set((i-3)*1.12,0.07,-1.1-(i%3)*1.15); tile.receiveShadow=true; stage.scene.add(tile);
  }
  const { dof } = await post(stage, { dof: { aperture: 0.0015, maxblur: 0.012 } });
  const move = directorCamera(stage, window.__creativeParams.camera, { targetObject: hero, dof });
  window.__creativeRender = t => { move(t); stage.render(); };
  </script>`;
  const comp = (await creativeEngine.create(two.id, {
    html, width: 640, height: 360, duration: 1.6, fps: 25,
    parameters: { camera: { preset: 'orbit', duration: 1.6, fov: 32, endFov: 28, position: [1, 4, 9] } },
    parameterSchema: { type: 'object', properties: { camera: { type: 'object', title: 'Câmera 3D' } } }
  })).composition;
  const scene = await creativeEngine.render(two.id, comp.id, { width: 640, stillsOnly: true, times: [0, 0.8, 1.52] });
  assert(scene.diagnostics.deterministic);
  assert(new Set(scene.diagnostics.frames.map(f => f.hash)).size >= 3);
  const stage = await mediaIntelligenceService.sheetFromFiles(scene.diagnostics.frames.slice(0, 3).map(f => ({ file: f.file, label: `Órbita · ${f.time.toFixed(2)} s` })));
  fs.writeFileSync(path.join(out, 'stage-orbit.jpg'), stage.buffer);
  report.stage = { id: comp.id, deterministic: scene.diagnostics.deterministic, frames: scene.diagnostics.frames.map(f => f.time) };
  save();
  console.log(JSON.stringify({ out, ...report }, null, 2));
}

main().catch(err => { console.error(err); console.error(`QA: ${out}`); process.exitCode = 1; });
