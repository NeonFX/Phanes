#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const QA_ROOT = path.join(ROOT, '.qa', 'block-b', 'b1', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(path.join(QA_ROOT, 'evidence'), { recursive: true });

process.env.CREATIVE_STUDIO_STORAGE = path.join(QA_ROOT, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(QA_ROOT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(QA_ROOT, 'legacy');

const { storage, mediaService, timelineEngine, projectPackageService } = require('../../src/core');
const colorPipeline = require('../../src/engine/color-pipeline');
const { lutService } = require('../../src/core/color/lut-service');
const compositor = require('../../src/engine/compositor');
const frameExporter = require('../../src/core/export/frame-exporter');
const { executeMcpTool } = require('../../src/mcp/tools');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const CINEMATIC_SRC = path.join(ROOT, '.qa', 'cinematic', 'production', 'footage', 'src', 'mixkit-2028-1080.mp4');
const PRESENTER_SRC = path.join(ROOT, '.qa', 'product-parity', 'inputs', 'presenter', 'presenter-raw.mp4');

function findBrowser() {
  return [
    process.env.CREATIVE_STUDIO_BROWSER,
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')
  ].filter(Boolean).find(p => fs.existsSync(p));
}

function buildTestCube(size = 17, title = 'Teal & Warm Contrast Test', fn) {
  const lines = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  const inv = 1 / (size - 1);
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const [or, og, ob] = fn(r * inv, g * inv, b * inv);
        lines.push(`${or.toFixed(6)} ${og.toFixed(6)} ${ob.toFixed(6)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function computeImageMetrics(bufA, bufB, w, h) {
  const n = w * h;
  let sumAbs = 0;
  let maxDiff = 0;
  let sumSq = 0;
  let meanA = 0, meanB = 0;
  const lumaA = new Float64Array(n);
  const lumaB = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const dr = Math.abs(bufA[p] - bufB[p]);
    const dg = Math.abs(bufA[p + 1] - bufB[p + 1]);
    const db = Math.abs(bufA[p + 2] - bufB[p + 2]);
    sumAbs += dr + dg + db;
    maxDiff = Math.max(maxDiff, dr, dg, db);
    sumSq += dr * dr + dg * dg + db * db;
    const ya = 0.2126 * bufA[p] + 0.7152 * bufA[p + 1] + 0.0722 * bufA[p + 2];
    const yb = 0.2126 * bufB[p] + 0.7152 * bufB[p + 1] + 0.0722 * bufB[p + 2];
    lumaA[i] = ya;
    lumaB[i] = yb;
    meanA += ya;
    meanB += yb;
  }
  meanA /= n;
  meanB /= n;
  let varA = 0, varB = 0, cov = 0;
  for (let i = 0; i < n; i++) {
    const da = lumaA[i] - meanA;
    const db = lumaB[i] - meanB;
    varA += da * da;
    varB += db * db;
    cov += da * db;
  }
  varA /= n;
  varB /= n;
  cov /= n;
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  const ssim = ((2 * meanA * meanB + c1) * (2 * cov + c2)) / ((meanA * meanA + meanB * meanB + c1) * (varA + varB + c2));
  return {
    meanAbsRgb: Number((sumAbs / (n * 3)).toFixed(3)),
    maxAbsRgb: maxDiff,
    rmse: Number(Math.sqrt(sumSq / (n * 3)).toFixed(3)),
    ssim: Number(ssim.toFixed(5))
  };
}

async function run() {
  const report = { stage: 'B1', checks: {}, parity: {}, startedAt: new Date().toISOString() };

  // 1. Unit tests for .cube parser, validation, interpolation & color identity
  const identity17 = buildTestCube(17, 'Identity 17', (r, g, b) => [r, g, b]);
  const parsedId = colorPipeline.parseCube(identity17);
  assert.equal(parsedId.type, '3d');
  assert.equal(parsedId.size, 17);
  for (const [r, g, b] of [[0, 0, 0], [0.13, 0.47, 0.89], [0.5, 0.5, 0.5], [1, 1, 1]]) {
    const [or, og, ob] = colorPipeline.sampleLut3D(parsedId, r, g, b);
    assert(Math.abs(or - r) < 1e-5 && Math.abs(og - g) < 1e-5 && Math.abs(ob - b) < 1e-5, 'Identity tetrahedral error');
  }

  // Custom DOMAIN_MIN/MAX + 1D LUT
  const lut1dText = [
    '# comment',
    'TITLE "Custom 1D"',
    'LUT_1D_SIZE 3',
    'DOMAIN_MIN 0.1 0.1 0.1',
    'DOMAIN_MAX 0.9 0.9 0.9',
    '0.0 0.0 0.0',
    '0.5 0.5 0.5',
    '1.0 1.0 1.0'
  ].join('\n');
  const parsed1d = colorPipeline.parseCube(lut1dText);
  assert.equal(parsed1d.type, '1d');
  const [m1] = colorPipeline.sampleLut1D(parsed1d, 0.5, 0.5, 0.5);
  assert(Math.abs(m1 - 0.5) < 1e-5);

  // Malformed rejection tests
  const invalidCases = [
    ['missing header', '0 0 0\n1 1 1\n'],
    ['bad size 66', 'LUT_3D_SIZE 66\n'],
    ['truncated', 'LUT_3D_SIZE 2\n0 0 0\n1 1 1\n'],
    ['nan entry', 'LUT_3D_SIZE 2\n0 0 0\nNaN 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n'],
    ['bad domain', 'LUT_3D_SIZE 2\nDOMAIN_MIN 0.8 0 0\nDOMAIN_MAX 0.2 1 1\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n']
  ];
  for (const [label, bad] of invalidCases) {
    assert.throws(() => colorPipeline.parseCube(bad), err => err.code === 'INVALID_LUT', `Should reject ${label}`);
  }

  // Identity & legacy compatibility
  assert.equal(colorPipeline.isColorIdentity(null), true);
  assert.equal(colorPipeline.isColorIdentity({ brightness: 0, contrast: 0, saturation: 0, temperature: 0, exposure: 0 }), true);
  assert.equal(colorPipeline.isColorIdentity({ exposure: 15 }), false);
  assert.equal(colorPipeline.isColorIdentity({ exposure: 35, enabled: false }), true);
  assert.equal(colorPipeline.listBuiltInLooks().length, 10);
  report.checks.parserAndMath = 'passed';

  // 2. Real project, media import, LUT import via MCP, grade + LUT + undo/redo + package portability
  assert(fs.existsSync(CINEMATIC_SRC), `Missing QA fixture: ${CINEMATIC_SRC}`);
  assert(fs.existsSync(PRESENTER_SRC), `Missing QA fixture: ${PRESENTER_SRC}`);

  const proj = storage.createProject({ title: 'QA B1 Color', format: '16:9', resolution: '1080p', fps: 25 });
  const mCin = (await mediaService.importLocalMedia(proj.id, CINEMATIC_SRC)).media;
  const mPres = (await mediaService.importLocalMedia(proj.id, PRESENTER_SRC)).media;
  timelineEngine.getTimeline(proj.id);

  let res = await executeMcpTool('timeline_apply_operations', {
    projectId: proj.id,
    operations: [
      { type: 'addMedia', clipId: 'clip-cin', trackId: 'v1', mediaName: mCin.name, start: 0, duration: 2.0, inPoint: 0.5 },
      { type: 'addMedia', clipId: 'clip-pres', trackId: 'v1', mediaName: mPres.name, start: 2.0, duration: 2.0, inPoint: 1.0 }
    ]
  }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit', 'render'] });
  const revAfterAdd = res.revision;

  // Write a real 33^3 stylized cinematic .cube file to QA folder and import via MCP filePath
  const cube33Text = buildTestCube(33, 'QA Warm Teal 33', (r, g, b) => {
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const sh = Math.max(0, 1 - y * 2.2);
    const hi = Math.max(0, (y - 0.45) / 0.55);
    const curve = v => v * v * (3 - 2 * v);
    const nr = (r * 0.75 + curve(r) * 0.25) + hi * 0.08 - sh * 0.04;
    const ng = (g * 0.78 + curve(g) * 0.22) + hi * 0.02 + sh * 0.015;
    const nb = (b * 0.75 + curve(b) * 0.25) - hi * 0.06 + sh * 0.055;
    return [Math.max(0, Math.min(1, nr)), Math.max(0, Math.min(1, ng)), Math.max(0, Math.min(1, nb))];
  });
  const cubeFile = path.join(QA_ROOT, 'qa-warm-teal-33.cube');
  fs.writeFileSync(cubeFile, cube33Text, 'utf8');

  const lutImp = await executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'lut-import',
    filePath: cubeFile,
    name: 'QA Warm Teal 33'
  }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(lutImp.ok, true);
  assert.equal(lutImp.lut.size, 33);
  const lutId = lutImp.lut.id;

  // Optimistic concurrency conflict check (stale revision -> error)
  await assert.rejects(() => executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'color-apply',
    clipId: 'clip-cin',
    expectedRevision: 'revision-1',
    color: { exposure: 10 }
  }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] }), /conflito|revisão/i);

  // Apply color + LUT via MCP
  const gradedRes = await executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'color-apply',
    clipId: 'clip-cin',
    expectedRevision: revAfterAdd,
    color: { exposure: 12, contrast: 16, temperature: 14, tint: -4, highlights: -15, shadows: 12, vibrance: 14, gamma: 1.04 },
    lut: { id: lutId, intensity: 85, enabled: true, colorSpace: 'srgb', inputRange: 'full' }
  }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(gradedRes.ok, true);
  assert.equal(gradedRes.color.lut.id, lutId);
  assert.equal(gradedRes.color.lut.intensity, 85);

  // LUT deletion blocked while in use (409)
  await assert.rejects(() => executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'lut-delete',
    lutId
  }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] }), err => err.code === 'LUT_IN_USE');

  // Test Undo / Redo
  const undoRes = await executeMcpTool('timeline_undo', { projectId: proj.id }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(undoRes.ok, true);
  let tlNow = timelineEngine.getTimeline(proj.id);
  assert.equal(colorPipeline.isColorIdentity(tlNow.clips.find(c => c.id === 'clip-cin').color), true);
  await executeMcpTool('timeline_redo', { projectId: proj.id }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] });
  tlNow = timelineEngine.getTimeline(proj.id);
  assert.equal(tlNow.clips.find(c => c.id === 'clip-cin').color.lut.id, lutId);

  // Test Look on presenter clip
  await executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'color-apply',
    clipId: 'clip-pres',
    look: 'documentary-clean'
  }, { clientName: 'qa-b1', transport: 'mcp', scopes: ['read', 'edit'] });
  tlNow = timelineEngine.getTimeline(proj.id);
  assert.equal(tlNow.clips.find(c => c.id === 'clip-pres').color.lookId, 'documentary-clean');
  report.checks.mcpCrudUndoRedo = 'passed';

  // Portable package export & re-import
  const zipPath = path.join(QA_ROOT, 'qa-b1-package.zip');
  const pkgOut = await projectPackageService.exportProjectPackage(proj.id, { mode: 'full', outputPath: zipPath });
  assert(pkgOut.manifest.files.some(f => f.category === 'luts' && f.archivePath.endsWith('.cube')), 'Package must include imported LUT');
  const importedPkg = await projectPackageService.importProjectPackage(zipPath, { conflictPolicy: 'new_project' });
  const importedLut = lutService.get(importedPkg.project.id, lutId);
  assert(importedLut && importedLut.parsed.size === 33, 'Imported project must preserve 33^3 .cube LUT');
  report.checks.packagePortability = 'passed';

  // 3. Preview vs Node Still vs Exported MP4 Parity
  // Trim timeline to first 1.6s of clip-cin for fast parity render
  const parityProj = storage.createProject({ title: 'QA B1 Parity', format: '16:9', resolution: '1080p', fps: 25 });
  const mPar = (await mediaService.importLocalMedia(parityProj.id, CINEMATIC_SRC)).media;
  timelineEngine.getTimeline(parityProj.id);
  const pLut = lutService.importFromText(parityProj.id, { name: 'WarmTeal33', content: cube33Text });
  timelineEngine.applyOperations(parityProj.id, [
    { type: 'addMedia', clipId: 'c1', trackId: 'v1', mediaName: mPar.name, start: 0, duration: 1.6, inPoint: 0.5 },
    {
      type: 'setColor', clipId: 'c1',
      color: { exposure: 12, contrast: 16, temperature: 14, tint: -4, highlights: -15, shadows: 12, vibrance: 14, gamma: 1.04 },
      lut: { id: pLut.lut.id, intensity: 85, enabled: true }
    }
  ], { client: 'qa-b1', summary: 'Parity clip' });
  const parityTl = timelineEngine.getTimeline(parityProj.id);

  const testTime = 0.8;
  const W = 960, H = 540;

  // 3a. Node renderStill (graded and ungraded)
  const stillGraded = await frameExporter.renderStill(parityProj.id, parityTl, testTime, { width: W, format: 'png' });
  const stillRaw = await frameExporter.renderStill(parityProj.id, parityTl, testTime, { width: W, format: 'png', bypassAllVisual: true });
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'b1-raw-still.png'), stillRaw.buffer);
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'b1-graded-still.png'), stillGraded.buffer);
  const stillGradedRgba = stillGraded.canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const stillRawRgba = stillRaw.canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const gradeDelta = computeImageMetrics(stillRawRgba, stillGradedRgba, W, H);
  assert(gradeDelta.meanAbsRgb > 4, `Expected visible color grade change, got meanAbsRgb=${gradeDelta.meanAbsRgb}`);

  // 3b. Browser canvas render using actual src/engine/color-pipeline.js + src/engine/compositor.js in headless Edge/Chrome
  const browserPath = findBrowser();
  assert(browserPath, 'Edge or Chrome executable required for browser parity verification');
  const puppeteer = require('puppeteer-core');
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true, pipe: true, userDataDir: path.join(QA_ROOT, 'browser'), args: ['--no-first-run', '--disable-extensions', '--disable-background-networking'] });
  let browserRgba;
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><body><canvas id="c"></canvas></body></html>');
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/timebase.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/graphics.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/color-pipeline.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/compositor.js'), 'utf8') });
    const rawB64 = stillRaw.buffer.toString('base64');
    const arr = await page.evaluate(async (rawImgB64, tlJson, cubeText, lutIdStr, tSec, w, h) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + rawImgB64; });
      const parsedLut = window.CSColorPipeline.parseCube(cubeText, { name: lutIdStr });
      const cv = document.getElementById('c');
      cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      const scratch = {};
      const env = {
        width: w, height: h, smoothing: 'high', interactive: false,
        createCanvas: (cw, ch) => { const c = document.createElement('canvas'); c.width = cw; c.height = ch; return c; },
        scratch: name => {
          let c = scratch[name];
          if (!c || c.width !== w || c.height !== h) {
            c = scratch[name] = env.createCanvas(w, h);
            c.getContext('2d', { willReadFrequently: true });
          }
          return c;
        },
        getFrame: () => ({ image: img, width: w, height: h }),
        getLut: id => (id === lutIdStr ? parsedLut : window.CSColorPipeline.getBuiltInLut(id))
      };
      window.CSCompositor.renderFrame(ctx, tlJson, tSec, env);
      return Array.from(ctx.getImageData(0, 0, w, h).data);
    }, rawB64, parityTl, cube33Text, pLut.lut.id, testTime, W, H);
    browserRgba = new Uint8ClampedArray(arr);
  } finally {
    await browser.close();
  }

  // 3c. Export real MP4 via frame-exporter and extract exact frame #20 (0.8s * 25fps = 20)
  const mp4Path = path.join(QA_ROOT, 'evidence', 'b1-parity.mp4');
  await frameExporter.exportTimelineToFile(parityProj.id, parityTl, mp4Path, {
    width: W, height: H, fps: 25, quality: 'high', encoder: 'libx264', includeAudio: false
  });
  const mp4FramePng = path.join(QA_ROOT, 'evidence', 'b1-mp4-frame.png');
  const ffmpeg = getToolCapabilities().ffmpeg.path;
  const ffExt = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', mp4Path, '-vf', 'select=eq(n\\,20)', '-vframes', '1', mp4FramePng
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(ffExt.status, 0, `FFmpeg extract failed: ${ffExt.stderr}`);

  const { loadImage, createCanvas } = require('@napi-rs/canvas');
  const mp4Img = await loadImage(mp4FramePng);
  const mc = createCanvas(W, H);
  mc.getContext('2d').drawImage(mp4Img, 0, 0, W, H);
  const mp4Rgba = mc.getContext('2d').getImageData(0, 0, W, H).data;

  const browserVsStill = computeImageMetrics(browserRgba, stillGradedRgba, W, H);
  const stillVsMp4 = computeImageMetrics(stillGradedRgba, mp4Rgba, W, H);
  const browserVsMp4 = computeImageMetrics(browserRgba, mp4Rgba, W, H);

  report.parity = {
    gradeDeltaFromRaw: gradeDelta,
    browserVsNodeStill: browserVsStill,
    nodeStillVsExportedMp4: stillVsMp4,
    browserVsExportedMp4: browserVsMp4
  };

  assert(browserVsStill.ssim >= 0.995 && browserVsStill.meanAbsRgb <= 1.0, `Browser vs Still mismatch: ${JSON.stringify(browserVsStill)}`);
  assert(stillVsMp4.ssim >= 0.95 && stillVsMp4.meanAbsRgb <= 4.0, `Still vs MP4 mismatch: ${JSON.stringify(stillVsMp4)}`);
  assert(browserVsMp4.ssim >= 0.95 && browserVsMp4.meanAbsRgb <= 4.0, `Browser vs MP4 mismatch: ${JSON.stringify(browserVsMp4)}`);

  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(QA_ROOT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

run().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
