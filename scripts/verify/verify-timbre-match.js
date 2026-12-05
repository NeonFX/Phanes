#!/usr/bin/env node
'use strict';
/**
 * Igualar timbre entre clipes, medido no som.
 * - um clipe que é a referência passada por um EQ conhecido (mais grave, menos agudo, mais baixo) volta a ter o
 *   espectro da referência: a diferença de timbre cai, o EQ achado é o inverso do aplicado e o volume não muda;
 * - no arquivo exportado o trecho do clipe fica com o espectro do trecho da referência;
 * - os outros clipes da mesma gravação recebem o mesmo EQ, a referência não é tocada, sameMedia=false limita;
 * - gravação sem agudos (telefone) não tem os agudos empurrados; clipe em silêncio dá erro claro;
 * - o EQ convive com o tratamento de voz e com o nível travado, e off volta ao som original;
 * - os estágios do preview (compositor.matchChain) são os mesmos filtros da exportação.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-timbre-qa-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const am = require(path.join(ROOT, 'src/core/audio/audio-match'));
const compositor = require(path.join(ROOT, 'src/engine/compositor'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  const ffmpeg = getToolCapabilities().ffmpeg.path;
  assert.ok(ffmpeg, 'FFmpeg disponível');
  const ff = (args, binary) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 28, ...(binary ? {} : { encoding: 'utf8' }) });
  // "fala": ruído rosa em rajadas (0,7 s de som, 0,3 s de pausa)
  const voice = (seed, extra) => `anoisesrc=c=pink:r=48000:d=8:a=0.4:seed=${seed},volume='if(lt(mod(t,1),0.7),1,0)':eval=frame${extra ? ',' + extra : ''}`;
  const make = (name, graph) => { const f = path.join(OUT, name); ff(['-f', 'lavfi', '-i', graph, '-c:a', 'pcm_s16le', f]); return f; };
  const files = {
    'ref.wav': make('ref.wav', voice(1)),
    'cam.wav': make('cam.wav', voice(2, 'equalizer=f=250:t=q:w=1:g=6,equalizer=f=4000:t=q:w=1:g=-7,volume=-6dB')),
    'fone.wav': make('fone.wav', voice(3, 'lowpass=f=3000:p=2,lowpass=f=3000:p=2,lowpass=f=3000:p=2,lowpass=f=3000:p=2')),
    'mudo.wav': make('mudo.wav', 'anullsrc=r=48000:cl=mono:d=4')
  };
  const pid = storage.createProject({ title: 'timbre', format: '16:9', resolution: '1080p', fps: 30 }).id;
  for (const [name, f] of Object.entries(files)) await media.importLocalMedia(pid, f, { targetName: name });
  const a1 = te.getTimeline(pid).tracks.find(t => t.type === 'audio').id;
  te.applyOperations(pid, [
    { type: 'addMedia', clipId: 'ref', mediaName: 'ref.wav', trackId: a1, start: 0, duration: 4 },
    { type: 'addMedia', clipId: 'cam1', mediaName: 'cam.wav', trackId: a1, start: 4, duration: 4 },
    { type: 'addMedia', clipId: 'cam2', mediaName: 'cam.wav', trackId: a1, start: 8, duration: 3, inPoint: 4 },
    { type: 'addMedia', clipId: 'fone', mediaName: 'fone.wav', trackId: a1, start: 11, duration: 4 },
    { type: 'addMedia', clipId: 'mudo', mediaName: 'mudo.wav', trackId: a1, start: 15, duration: 3 }
  ], { client: 't' });
  const clip = id => te.getTimeline(pid).clips.find(c => c.id === id);
  const gainAt = (m, f) => m.bands.find(b => b.freq === f)?.gainDb ?? 0;
  const decode = (file, start, dur) => {
    const buf = ff(['-ss', String(start), '-t', String(dur), '-i', file, '-vn', '-ac', '1', '-ar', String(am.RATE), '-f', 'f32le', 'pipe:1'], true);
    return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4)).slice();
  };

  await check('o clipe volta a ter o espectro da referência; o EQ achado é o inverso do aplicado', async () => {
    te.applyOperations(pid, [{ type: 'setClip', clipId: 'cam1', audio: { levelLocked: true, volume: 0.8 } }], { client: 't' });
    const dry = await am.matchTimbre(pid, { referenceClipId: 'ref', clipIds: ['cam1'], dryRun: true });
    assert.equal(dry.applied, false); assert.ok(!clip('cam1').audio.match, 'dryRun não aplica');
    const r = await am.matchTimbre(pid, { referenceClipId: 'ref', clipIds: ['cam1'] });
    assert.equal(r.applied, true);
    const res = r.results[0];
    assert.ok(res.before > 3, `diferença antes ${res.before}`);
    assert.ok(res.after < 1.2, `diferença depois ${res.after}`);
    const m = clip('cam1').audio.match;
    assert.ok(gainAt(m, 250) < -3, `250 Hz ${gainAt(m, 250)}`);
    assert.ok(gainAt(m, 4000) > 4, `4 kHz ${gainAt(m, 4000)}`);
    assert.equal(m.ref, 'ref.wav'); assert.equal(m.refClipId, 'ref');
    assert.equal(clip('cam1').audio.volume, 0.8, 'volume intacto');
    assert.equal(clip('cam1').audio.levelLocked, true, 'nível travado intacto');
  });

  await check('mesma gravação recebe o mesmo EQ; a referência fica como estava', async () => {
    assert.deepEqual(clip('cam2').audio.match.bands, clip('cam1').audio.match.bands);
    assert.ok(!clip('ref').audio.match);
    await am.matchTimbre(pid, { clipIds: ['cam2'], off: true, sameMedia: false });
    assert.ok(!clip('cam2').audio.match && clip('cam1').audio.match, 'sameMedia=false tira só do clipe pedido');
    const again = await am.matchTimbre(pid, { referenceClipId: 'ref', clipIds: ['cam2'], sameMedia: false });
    assert.equal(again.clips, 1);
    assert.ok(clip('cam2').audio.match);
  });

  await check('no arquivo exportado o trecho do clipe soa como o da referência', async () => {
    const mp4 = path.join(OUT, 'out.mp4');
    const tl = te.getTimeline(pid);
    await fe.exportTimelineToFile(pid, tl, mp4, { width: 320, height: 180, fps: 30, quality: 'draft', encoder: 'libx264' });
    const ref = am.spectrum(decode(mp4, 0.2, 3.6)).db, cam = am.spectrum(decode(mp4, 4.2, 3.6)).db;
    const raw = am.spectrum(decode(files['cam.wav'], 0.2, 3.6)).db, src = am.spectrum(decode(files['ref.wav'], 0.2, 3.6)).db;
    const before = am.distance(src, raw), after = am.distance(ref, cam);
    assert.ok(before > 3 && after < 1.5, `exportado: antes ${before.toFixed(2)} depois ${after.toFixed(2)}`);
  });

  await check('estágios do preview = filtros da exportação; forma guardada é limpa', async () => {
    const m = clip('cam1').audio.match;
    const stages = compositor.matchChain(m), filters = am.filters(m);
    assert.equal(stages.length, m.bands.length); assert.equal(filters.length, stages.length);
    assert.ok(stages.every(s => s.type === 'peaking' && Math.abs(s.gainDb) <= 12));
    assert.match(filters[0], /^equalizer=f=\d+:t=q:w=1\.50:g=-?\d/);
    assert.equal(am.normalize({ bands: [{ freq: 1000, gainDb: 0 }] }), null);
    assert.equal(am.normalize({ bands: [{ freq: 1000, gainDb: 99, q: 50 }] }).bands[0].gainDb, 12);
    assert.deepEqual(compositor.matchChain(null), []);
  });

  await check('gravação sem agudos não tem os agudos empurrados; silêncio dá erro claro', async () => {
    const r = await am.matchTimbre(pid, { referenceClipId: 'ref', clipIds: ['fone', 'mudo'] });
    const m = clip('fone').audio.match;
    assert.ok(gainAt(m, 10000) <= 3.5 && gainAt(m, 6300) <= 9, `agudos ${gainAt(m, 6300)} / ${gainAt(m, 10000)}`);
    const mudo = r.results.find(x => x.clipId === 'mudo');
    assert.match(mudo.error.message, /som de menos/);
    assert.ok(!clip('mudo').audio.match);
    await assert.rejects(am.matchTimbre(pid, { referenceClipId: 'nao', clipIds: ['fone'] }), /referência não encontrado/);
    await assert.rejects(am.matchTimbre(pid, { referenceClipId: 'ref', clipIds: [] }), /Escolha ao menos um clipe/);
  });

  await check('convive com o tratamento de voz e com outros ajustes de áudio; off volta ao original', async () => {
    te.applyOperations(pid, [{ type: 'setClip', clipId: 'cam1', audio: { voice: { enabled: true, presenceGain: 3 } } }, { type: 'setAudio', clipId: 'cam1', fadeIn: 0.2 }], { client: 't' });
    assert.ok(clip('cam1').audio.match && clip('cam1').audio.voice?.enabled, 'o EQ sobrevive a outros ajustes');
    // refazer com a voz ligada mede o som já tratado
    const r = await am.matchTimbre(pid, { referenceClipId: 'ref', clipIds: ['cam1'] });
    assert.ok(r.results[0].after < 1.5, `com voz: ${r.results[0].after}`);
    const off = await am.matchTimbre(pid, { clipIds: ['cam1'], off: true });
    assert.equal(off.applied, true); assert.ok(off.removed >= 2);
    assert.ok(!clip('cam1').audio.match && !clip('cam2').audio.match);
    assert.ok(clip('cam1').audio.voice?.enabled, 'o tratamento de voz fica');
    assert.equal((await am.matchTimbre(pid, { clipIds: ['cam1'], off: true })).applied, false);
  });

  console.log(`verify-timbre-match: ${passed} verificações ok`);
})().catch(err => { console.error('verify-timbre-match FALHOU:', err); process.exit(1); });
