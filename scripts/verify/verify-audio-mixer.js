#!/usr/bin/env node
'use strict';
/**
 * Áudio no editor: o que o mixer e o envelope desenhado mostram é o que sai no arquivo.
 * - fader da faixa (updateTrack volume) e envelope do clipe (keyframes de volume) entram no mesmo ganho do compositor;
 * - o mute da faixa vale para a exportação; o solo é só monitoração e nunca é gravado na timeline;
 * - exportação real com um tom: o nível medido no MP4 segue fader × envelope (±1 dB).
 * Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mixer-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const C = require('../../src/engine/compositor');
const { exportTimelineToFile: render } = require('../../src/core/export/frame-exporter');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const ffmpeg = getToolCapabilities().ffmpeg.path;
function ff(args, raw = false) {
  const r = spawnSync(ffmpeg, args, { windowsHide: true, encoding: raw ? undefined : 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || String(r.stderr));
  return r.stdout;
}
/** Amplitude de uma senoide de `hz` numa janela do arquivo (DFT de um bin, janela de Hann). */
function amplitude(file, hz, start, duration = 0.25) {
  const pcm = ff(['-v', 'error', '-ss', String(start), '-i', file, '-t', String(duration), '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'], true);
  let re = 0, im = 0;
  const N = Math.floor(pcm.length / 4);
  for (let i = 0; i < N; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    const v = pcm.readFloatLE(i * 4) * w;
    re += v * Math.cos(2 * Math.PI * hz * i / 48000);
    im += v * Math.sin(2 * Math.PI * hz * i / 48000);
  }
  return 4 * Math.hypot(re, im) / N;
}
const db = g => 20 * Math.log10(g);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

async function main() {
  const p = storage.createProject({ title: 'QA mixer' });
  const pid = p.id;
  const tone = path.join(OUT, 'tone.wav');
  ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*440*t):s=48000:d=4', tone]);
  await media.importLocalMedia(pid, tone, { targetName: 'tone.wav' });
  te.applyOperations(pid, [
    { type: 'setSettings', width: 320, height: 180, audioNormalize: false, clippingProtection: false },
    { type: 'addMedia', clipId: 'bed', mediaName: 'tone.wav', trackId: 'a2', duration: 4 }
  ], { client: 'mixer-qa' });

  await check('fader da faixa e envelope do clipe multiplicam no mesmo ganho', () => {
    // −6 dB no fader; envelope: 0 dB até 1,5 s, desce a −12 dB em 2,5 s e fica
    te.applyOperations(pid, [
      { type: 'updateTrack', trackId: 'a2', volume: Math.pow(10, -6 / 20) },
      { type: 'applyKeyframes', clipId: 'bed', replaceProperty: true, keyframes: { volume: [
        { t: 0, v: 1, e: 'linear' }, { t: 1.5, v: 1, e: 'linear' }, { t: 2.5, v: Math.pow(10, -12 / 20), e: 'linear' }, { t: 4, v: Math.pow(10, -12 / 20), e: 'linear' }
      ] } }
    ], { client: 'mixer-qa' });
    const tl = te.getTimeline(pid);
    const clip = tl.clips.find(c => c.id === 'bed');
    const track = tl.tracks.find(t => t.id === 'a2');
    near(db(C.audioGain(clip, track, 0.5)), -6, 0.01, 'antes do envelope descer');
    near(db(C.audioGain(clip, track, 3.2)), -18, 0.01, 'depois do envelope descer');
    const mid = db(C.audioGain(clip, track, 2));
    assert.ok(mid < -6 && mid > -18, `meio da rampa ${mid}`);
  });

  await check('fader limita em +8 dB e o mute vale para a exportação', () => {
    te.applyOperations(pid, [{ type: 'updateTrack', trackId: 'a2', volume: 9 }], { client: 'mixer-qa' });
    assert.equal(te.getTimeline(pid).tracks.find(t => t.id === 'a2').volume, 2.5);
    te.applyOperations(pid, [{ type: 'updateTrack', trackId: 'a2', muted: true }], { client: 'mixer-qa' });
    const tl = te.getTimeline(pid);
    assert.equal(C.audioGain(tl.clips[0], tl.tracks.find(t => t.id === 'a2'), 0.5), 0);
    assert.deepEqual(C.collectAudible(tl, 0.5).map(a => a.gain), [0]);
    te.applyOperations(pid, [{ type: 'updateTrack', trackId: 'a2', muted: false, volume: Math.pow(10, -6 / 20) }], { client: 'mixer-qa' });
  });

  await check('solo nunca entra na timeline (só monitoração)', () => {
    const tl = te.getTimeline(pid);
    for (const t of tl.tracks) assert.equal('solo' in t, false, `faixa ${t.id} tem solo gravado`);
    const src = fs.readFileSync(path.join(__dirname, '../../web/editor/js/mixer.js'), 'utf8');
    assert.ok(!/updateTrack[^)]*solo/.test(src), 'o mixer grava solo na timeline');
  });

  await check('exportação real: nível no MP4 segue fader × envelope', async () => {
    const file = path.join(OUT, 'mix.mp4');
    await render(pid, te.getTimeline(pid), file, { width: 320, height: 180, quality: 'draft', encoder: 'libx264' });
    const ref = 0.2;
    const before = db(amplitude(file, 440, 0.5) / ref);
    const after = db(amplitude(file, 440, 3.1) / ref);
    near(before, -6, 1, 'trecho com o envelope em 0 dB');
    near(after, -18, 1, 'trecho com o envelope em −12 dB');
  });

  console.log(`\nverify-audio-mixer: ${passed} checks ok`);
}

main().catch(err => { console.error('FALHOU:', err.stack || err); process.exitCode = 1; })
  .finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} });
