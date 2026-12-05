#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const QA_ROOT = path.join(ROOT, '.qa', 'block-b', 'b2', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(path.join(QA_ROOT, 'evidence'), { recursive: true });

process.env.CREATIVE_STUDIO_STORAGE = path.join(QA_ROOT, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(QA_ROOT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(QA_ROOT, 'legacy');

const { storage, mediaService, timelineEngine } = require('../../src/core');
const colorPipeline = require('../../src/engine/color-pipeline');
const opticalFx = require('../../src/engine/optical-fx');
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

function makeImg(w, h, fillFn) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a = 255] = fillFn(x, y, w, h);
      const p = (y * w + x) * 4;
      data[p] = r; data[p + 1] = g; data[p + 2] = b; data[p + 3] = a;
    }
  }
  return { width: w, height: h, data };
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

function patchDiff(bufA, bufB, w, x0, y0, pw, ph) {
  let sum = 0;
  for (let y = y0; y < y0 + ph; y++) {
    for (let x = x0; x < x0 + pw; x++) {
      const p = (y * w + x) * 4;
      sum += Math.abs(bufA[p] - bufB[p]) + Math.abs(bufA[p + 1] - bufB[p + 1]) + Math.abs(bufA[p + 2] - bufB[p + 2]);
    }
  }
  return sum / (pw * ph * 3);
}

async function run() {
  const report = { stage: 'B2', checks: {}, parity: {}, startedAt: new Date().toISOString() };

  // 1. Film Grain determinism + animation stability
  const basePlate = makeImg(128, 72, (x, y) => [Math.round((x / 127) * 180 + 30), Math.round((y / 71) * 140 + 40), 110]);
  const grainFx = opticalFx.normalizeEffects([{ type: 'film-grain', amount: 45, params: { seed: 42, animate: true, size: 1.2, monochrome: true } }]);
  const gA = { ...basePlate, data: new Uint8ClampedArray(basePlate.data) };
  const gB = { ...basePlate, data: new Uint8ClampedArray(basePlate.data) };
  const gC = { ...basePlate, data: new Uint8ClampedArray(basePlate.data) };
  opticalFx.applyEffectsToImageData(gA, grainFx, { frameTime: 0.4, fps: 25 });
  opticalFx.applyEffectsToImageData(gB, grainFx, { frameTime: 0.4, fps: 25 });
  opticalFx.applyEffectsToImageData(gC, grainFx, { frameTime: 0.8, fps: 25 });
  const grainRepeat = computeImageMetrics(gA.data, gB.data, 128, 72);
  const grainNextFrame = computeImageMetrics(gA.data, gC.data, 128, 72);
  assert.equal(grainRepeat.maxAbsRgb, 0, `Film grain at same frame must be 100% deterministic: ${JSON.stringify(grainRepeat)}`);
  assert(grainNextFrame.meanAbsRgb > 2, `Animated film grain should evolve across frames: ${JSON.stringify(grainNextFrame)}`);
  report.checks.filmGrainDeterminism = { sameFrameMaxDiff: grainRepeat.maxAbsRgb, nextFrameMeanDiff: grainNextFrame.meanAbsRgb };

  // 2. Halation & Bloom luminance reactivity (must glow around bright highlights, not darken/tint dark field uniformly)
  const spot = makeImg(160, 90, (x, y) => {
    const inHot = Math.hypot(x - 120, y - 45) <= 10;
    return inHot ? [252, 248, 240] : [20, 22, 26];
  });
  const halFx = opticalFx.normalizeEffects([{ type: 'halation', amount: 80, params: { threshold: 0.72, radius: 18, color: '#ff3b1f', spread: 0.7 } }]);
  const bloomFx = opticalFx.normalizeEffects([{ type: 'bloom', amount: 80, params: { threshold: 0.68, radius: 20, softness: 0.5, tint: '#ffffff', desaturate: 0.1 } }]);
  const spotHal = { ...spot, data: new Uint8ClampedArray(spot.data) };
  const spotBloom = { ...spot, data: new Uint8ClampedArray(spot.data) };
  opticalFx.applyEffectsToImageData(spotHal, halFx, { time: 0, fps: 25 });
  opticalFx.applyEffectsToImageData(spotBloom, bloomFx, { time: 0, fps: 25 });
  const darkPatchHal = patchDiff(spot.data, spotHal.data, 160, 10, 10, 24, 24);
  const haloPatchHal = patchDiff(spot.data, spotHal.data, 160, 96, 35, 12, 20); // right outside bright disc
  const darkPatchBloom = patchDiff(spot.data, spotBloom.data, 160, 10, 10, 24, 24);
  const haloPatchBloom = patchDiff(spot.data, spotBloom.data, 160, 96, 35, 12, 20);
  assert(haloPatchHal > darkPatchHal * 8 && haloPatchHal > 5, `Halation not luminance-reactive: dark=${darkPatchHal}, halo=${haloPatchHal}`);
  assert(haloPatchBloom > darkPatchBloom * 8 && haloPatchBloom > 5, `Bloom not luminance-reactive: dark=${darkPatchBloom}, halo=${haloPatchBloom}`);
  report.checks.luminanceReactivity = {
    halation: { darkRegionDelta: Number(darkPatchHal.toFixed(3)), highlightRingDelta: Number(haloPatchHal.toFixed(3)) },
    bloom: { darkRegionDelta: Number(darkPatchBloom.toFixed(3)), highlightRingDelta: Number(haloPatchBloom.toFixed(3)) }
  };

  // 3. A stationary layer stays sharp. Transform velocity produces directional blur.
  const bars = makeImg(160, 90, x => (x >= 70 && x <= 78 ? [240, 240, 240] : [20, 20, 20]));
  const mbFx = opticalFx.normalizeEffects([{ type: 'motion-blur', amount: 80, params: { shutterAngle: 180, samples: 7 } }]);
  const mbStatic = { ...bars, data: new Uint8ClampedArray(bars.data) };
  opticalFx.applyEffectsToImageData(mbStatic, mbFx, { velocity: { dx: 0, dy: 0, dScale: 0, dRot: 0 } });
  const mbStaticDiff = computeImageMetrics(bars.data, mbStatic.data, 160, 90);
  assert(mbStaticDiff.meanAbsRgb < 0.05, `Static motion-blur must be zero blur, got ${mbStaticDiff.meanAbsRgb}`);

  const mbMove = { ...bars, data: new Uint8ClampedArray(bars.data) };
  opticalFx.applyEffectsToImageData(mbMove, mbFx, { velocity: { dx: 32, dy: 0, dScale: 0, dRot: 0 } });
  const mbMoveDiff = computeImageMetrics(bars.data, mbMove.data, 160, 90);
  assert(mbMoveDiff.meanAbsRgb > 2.0, `Transform motion-blur must smear along motion, got ${mbMoveDiff.meanAbsRgb}`);

  // Quality reduction telemetry under interactive scrub
  const qRep = {};
  const qImg = { ...basePlate, data: new Uint8ClampedArray(basePlate.data) };
  opticalFx.applyEffectsToImageData(qImg, halFx, { interactive: true, qualityReport: qRep });
  assert.equal(qRep.reduced, true, 'Interactive render should report qualityReport.reduced=true');

  // Exercise remaining optical FX types without error
  for (const fxType of ['chromatic-aberration', 'vignette-pro', 'light-leak', 'lens-distortion', 'vhs-crt']) {
    const copy = { ...basePlate, data: new Uint8ClampedArray(basePlate.data) };
    const norm = opticalFx.normalizeEffects([{ type: fxType, amount: 55 }]);
    opticalFx.applyEffectsToImageData(copy, norm, { time: 0.4, fps: 25 });
    const d = computeImageMetrics(basePlate.data, copy.data, 128, 72);
    assert(d.meanAbsRgb > 0.4, `Effect ${fxType} had no visible effect (${d.meanAbsRgb})`);
  }
  report.checks.opticalFxAll = 'passed';

  // 4. Adjustment Layer + Track Reordering + MCP fx-apply/adjustment-add/scopes + Keyframes + Undo/Redo
  assert(fs.existsSync(CINEMATIC_SRC) && fs.existsSync(PRESENTER_SRC), 'Missing QA media fixtures');
  const proj = storage.createProject({ title: 'QA B2 FX & Layers', format: '16:9', resolution: '1080p', fps: 25 });
  const mCin = (await mediaService.importLocalMedia(proj.id, CINEMATIC_SRC)).media;
  const mPres = (await mediaService.importLocalMedia(proj.id, PRESENTER_SRC)).media;
  timelineEngine.getTimeline(proj.id);

  await executeMcpTool('timeline_apply_operations', {
    projectId: proj.id,
    operations: [
      { type: 'addMedia', clipId: 'clip-a', trackId: 'v1', mediaName: mCin.name, start: 0, duration: 1.5, inPoint: 0.4 },
      { type: 'addMedia', clipId: 'clip-b', trackId: 'v1', mediaName: mPres.name, start: 1.5, duration: 1.5, inPoint: 0.8 }
    ]
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });

  // Measure scopes BEFORE adjustment
  const scopesBefore = await executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'scopes',
    time: 0.8,
    width: 320
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'render'] });
  assert.equal(scopesBefore.ok, true);
  assert(scopesBefore.histogram?.luma?.length === 256);
  assert(scopesBefore.waveform?.data?.length === 64 * 32);
  assert(scopesBefore.vectorscope?.data?.length === 48 * 48);

  // Add Adjustment Layer spanning across both clips [0.5 .. 2.3] via MCP visual_pipeline
  const adjAdd = await executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'adjustment-add',
    clipId: 'adj-grade',
    start: 0.5,
    duration: 1.8,
    label: 'Look Quente + Óptico',
    look: 'film-warm',
    intensity: 100,
    effects: [{ preset: 'tungsten-halation' }, { preset: '35mm-subtle' }]
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(adjAdd.ok, true);
  assert.equal(adjAdd.adjustmentLayer.id, 'adj-grade');

  // Confirm clips underneath were NOT destructively altered
  let tlNow = timelineEngine.getTimeline(proj.id);
  const clipA = tlNow.clips.find(c => c.id === 'clip-a');
  const clipB = tlNow.clips.find(c => c.id === 'clip-b');
  assert(!clipA.color?.lookId && !(clipA.effects || []).length, 'Underlying clip-a was unexpectedly mutated');
  assert(!clipB.color?.lookId && !(clipB.effects || []).length, 'Underlying clip-b was unexpectedly mutated');

  // Verify adjustment affects t=0.8 (clip-a) & t=1.8 (clip-b), while t=0.2 (outside) stays equal to raw
  const stillRaw02 = await frameExporter.renderStill(proj.id, tlNow, 0.2, { width: 480, bypassAllVisual: true });
  const stillAdj02 = await frameExporter.renderStill(proj.id, tlNow, 0.2, { width: 480 });
  const outDiff = computeImageMetrics(
    stillRaw02.canvas.getContext('2d').getImageData(0, 0, 480, 270).data,
    stillAdj02.canvas.getContext('2d').getImageData(0, 0, 480, 270).data, 480, 270
  );
  assert.equal(outDiff.maxAbsRgb, 0, `Adjustment leaked outside its range at t=0.2s: ${JSON.stringify(outDiff)}`);

  const stillRaw08 = await frameExporter.renderStill(proj.id, tlNow, 0.8, { width: 480, bypassAllVisual: true });
  const stillAdj08 = await frameExporter.renderStill(proj.id, tlNow, 0.8, { width: 480 });
  const inADiff = computeImageMetrics(
    stillRaw08.canvas.getContext('2d').getImageData(0, 0, 480, 270).data,
    stillAdj08.canvas.getContext('2d').getImageData(0, 0, 480, 270).data, 480, 270
  );
  assert(inADiff.meanAbsRgb > 5, `Adjustment did not affect clip-a at t=0.8s: ${JSON.stringify(inADiff)}`);

  const stillRaw18 = await frameExporter.renderStill(proj.id, tlNow, 1.8, { width: 480, bypassAllVisual: true });
  const stillAdj18 = await frameExporter.renderStill(proj.id, tlNow, 1.8, { width: 480 });
  const inBDiff = computeImageMetrics(
    stillRaw18.canvas.getContext('2d').getImageData(0, 0, 480, 270).data,
    stillAdj18.canvas.getContext('2d').getImageData(0, 0, 480, 270).data, 480, 270
  );
  assert(inBDiff.meanAbsRgb > 5, `Adjustment did not affect clip-b at t=1.8s: ${JSON.stringify(inBDiff)}`);

  // Scopes AFTER adjustment must shift measurably vs scopesBefore
  const scopesAfter = await executeMcpTool('visual_pipeline', {
    projectId: proj.id,
    action: 'scopes',
    time: 0.8,
    width: 320
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'render'] });
  assert(Math.abs(scopesAfter.stats.tempBiasRB - scopesBefore.stats.tempBiasRB) > 0.01 || Math.abs(scopesAfter.stats.meanLuma - scopesBefore.stats.meanLuma) > 0.005, 'Scopes did not reflect graded frame change');

  // Reorder adj1 BELOW v1 -> stops affecting v1; move UP -> affects v1 again!
  const adjTrack = tlNow.tracks.find(t => t.type === 'adjustment');
  await executeMcpTool('timeline_apply_operations', {
    projectId: proj.id,
    operations: [{ type: 'reorderTrack', trackId: adjTrack.id, index: tlNow.tracks.length - 1 }]
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  tlNow = timelineEngine.getTimeline(proj.id);
  const stillBelow08 = await frameExporter.renderStill(proj.id, tlNow, 0.8, { width: 480 });
  const belowDiff = computeImageMetrics(
    stillRaw08.canvas.getContext('2d').getImageData(0, 0, 480, 270).data,
    stillBelow08.canvas.getContext('2d').getImageData(0, 0, 480, 270).data, 480, 270
  );
  assert.equal(belowDiff.maxAbsRgb, 0, `Adjustment reordered below v1 must NOT affect v1: ${JSON.stringify(belowDiff)}`);

  // Undo track reorder so adj1 returns above v1
  timelineEngine.undo(proj.id);
  tlNow = timelineEngine.getTimeline(proj.id);

  // Keyframe adjustment.intensity (0 -> 100 over 0..1.0) + MCP fx-apply add/toggle/reorder/remove
  await executeMcpTool('timeline_set_keyframe', {
    projectId: proj.id,
    clipId: 'adj-grade',
    property: 'adjustment.intensity',
    time: 0,
    value: 0,
    easing: 'ease-out'
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  await executeMcpTool('timeline_set_keyframe', {
    projectId: proj.id,
    clipId: 'adj-grade',
    property: 'adjustment.intensity',
    time: 1.0,
    value: 100,
    easing: 'ease-out'
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });

  tlNow = timelineEngine.getTimeline(proj.id);
  const stillKf0 = await frameExporter.renderStill(proj.id, tlNow, 0.5, { width: 480 }); // local t=0 => intensity=0
  const stillKfRaw0 = await frameExporter.renderStill(proj.id, tlNow, 0.5, { width: 480, bypassAllVisual: true });
  const kf0Diff = computeImageMetrics(
    stillKfRaw0.canvas.getContext('2d').getImageData(0, 0, 480, 270).data,
    stillKf0.canvas.getContext('2d').getImageData(0, 0, 480, 270).data, 480, 270
  );
  assert.equal(kf0Diff.maxAbsRgb, 0, `Keyframed adjustment intensity=0 must leave image ungraded: ${JSON.stringify(kf0Diff)}`);

  // MCP fx-apply lifecycle on clip-a
  let fxRes = await executeMcpTool('visual_pipeline', {
    projectId: proj.id, action: 'fx-apply', clipId: 'clip-a', mode: 'add',
    effect: { preset: 'dream-bloom' }
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(fxRes.effects.length, 1);
  const fxId = fxRes.effects[0].id;
  fxRes = await executeMcpTool('visual_pipeline', {
    projectId: proj.id, action: 'fx-apply', clipId: 'clip-a', mode: 'toggle', effectId: fxId, enabled: false
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(fxRes.effects[0].enabled, false);
  fxRes = await executeMcpTool('visual_pipeline', {
    projectId: proj.id, action: 'fx-apply', clipId: 'clip-a', mode: 'remove', effectId: fxId
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  assert.equal(fxRes.effects.length, 0);

  // Split & Duplicate Adjustment Layer + Undo check
  await executeMcpTool('timeline_apply_operations', {
    projectId: proj.id,
    operations: [
      { type: 'split', clipId: 'adj-grade', at: 1.5 },
      { type: 'duplicateClip', clipId: 'adj-grade', start: 2.4 }
    ]
  }, { clientName: 'qa-b2', transport: 'mcp', scopes: ['read', 'edit'] });
  tlNow = timelineEngine.getTimeline(proj.id);
  const adjClips = tlNow.clips.filter(c => c.type === 'adjustment');
  assert.equal(adjClips.length, 3, 'Split + duplicate should yield 3 non-destructive adjustment clips');
  timelineEngine.undo(proj.id);
  tlNow = timelineEngine.getTimeline(proj.id);
  assert.equal(tlNow.clips.filter(c => c.type === 'adjustment').length, 1, 'Undo should restore single adjustment clip');

  report.checks.adjustmentAndMcp = {
    outsideMaxDiff: outDiff.maxAbsRgb,
    overClipAMeanDiff: inADiff.meanAbsRgb,
    overClipBMeanDiff: inBDiff.meanAbsRgb,
    reorderedBelowV1MaxDiff: belowDiff.maxAbsRgb,
    keyframeZeroIntensityMaxDiff: kf0Diff.maxAbsRgb,
    scopesTempShift: Number((scopesAfter.stats.tempBiasRB - scopesBefore.stats.tempBiasRB).toFixed(4))
  };

  // 5. Browser Preview vs Node Still vs Exported MP4 parity with Optical FX + Adjustment Layer
  const pProj = storage.createProject({ title: 'QA B2 Parity', format: '16:9', resolution: '1080p', fps: 25 });
  const mPar = (await mediaService.importLocalMedia(pProj.id, CINEMATIC_SRC)).media;
  timelineEngine.getTimeline(pProj.id);
  timelineEngine.applyOperations(pProj.id, [
    { type: 'addMedia', clipId: 'c1', trackId: 'v1', mediaName: mPar.name, start: 0, duration: 1.6, inPoint: 0.5 },
    {
      type: 'addAdjustmentLayer',
      clipId: 'adj1',
      start: 0,
      duration: 1.6,
      intensity: 100,
      color: { exposure: 8, contrast: 14, saturation: 10, temperature: 10 },
      effects: [
        { type: 'halation', amount: 42, params: { threshold: 0.72, radius: 16, color: '#ff3b1f', spread: 0.55 } },
        { type: 'vignette-pro', amount: 45, params: { midpoint: 0.55, roundness: 0.15, feather: 0.45, color: '#000000', highlights: 0.35 } },
        { type: 'film-grain', amount: 26, params: { size: 1.2, roughness: 0.45, monochrome: true, shadowBias: 0.35, seed: 31, animate: true } }
      ]
    }
  ], { client: 'qa-b2', summary: 'Parity B2' });
  const pTl = timelineEngine.getTimeline(pProj.id);
  const testTime = 0.8;
  const W = 960, H = 540;

  const stillRaw = await frameExporter.renderStill(pProj.id, pTl, testTime, { width: W, format: 'png', bypassAllVisual: true });
  const stillFx = await frameExporter.renderStill(pProj.id, pTl, testTime, { width: W, format: 'png' });
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'b2-raw-still.png'), stillRaw.buffer);
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'b2-fx-still.png'), stillFx.buffer);
  const stillRawRgba = stillRaw.canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const stillFxRgba = stillFx.canvas.getContext('2d').getImageData(0, 0, W, H).data;
  const fxDelta = computeImageMetrics(stillRawRgba, stillFxRgba, W, H);
  // A restrained grade on dark footage need only be perceptible here. The targeted
  // grain and highlight tests above verify the effect behavior more directly.
  assert(fxDelta.meanAbsRgb > 1.5 && fxDelta.maxAbsRgb > 20, `Expected a visible optical stack, got ${JSON.stringify(fxDelta)}`);

  const browserPath = findBrowser();
  assert(browserPath, 'Edge or Chrome required');
  const puppeteer = require('puppeteer-core');
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true, pipe: true, userDataDir: path.join(QA_ROOT, 'browser'), args: ['--no-first-run', '--disable-extensions', '--disable-background-networking'] });
  let browserRgba;
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><body><canvas id="c"></canvas></body></html>');
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/timebase.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/graphics.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/color-pipeline.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/optical-fx.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT, 'src/engine/compositor.js'), 'utf8') });
    const rawB64 = stillRaw.buffer.toString('base64');
    const arr = await page.evaluate(async (rawImgB64, tlJson, tSec, w, h) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,' + rawImgB64; });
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
        getLut: id => window.CSColorPipeline.getBuiltInLut(id)
      };
      window.CSCompositor.renderFrame(ctx, tlJson, tSec, env);
      return Array.from(ctx.getImageData(0, 0, w, h).data);
    }, rawB64, pTl, testTime, W, H);
    browserRgba = new Uint8ClampedArray(arr);
  } finally {
    await browser.close();
  }

  const mp4Path = path.join(QA_ROOT, 'evidence', 'b2-parity.mp4');
  await frameExporter.exportTimelineToFile(pProj.id, pTl, mp4Path, {
    width: W, height: H, fps: 25, quality: 'high', encoder: 'libx264', includeAudio: false
  });
  const mp4FramePng = path.join(QA_ROOT, 'evidence', 'b2-mp4-frame.png');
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

  const browserVsStill = computeImageMetrics(browserRgba, stillFxRgba, W, H);
  const stillVsMp4 = computeImageMetrics(stillFxRgba, mp4Rgba, W, H);
  const browserVsMp4 = computeImageMetrics(browserRgba, mp4Rgba, W, H);

  report.parity = {
    fxDeltaFromRaw: fxDelta,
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
