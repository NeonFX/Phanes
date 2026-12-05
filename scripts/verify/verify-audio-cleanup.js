#!/usr/bin/env node
'use strict';
/**
 * Tratamento de áudio (audio_treatment): medida da gravação, limpeza em arquivo derivado alinhado amostra a
 * amostra, exportação usando o derivado, voz por predefinição, transação única (um desfazer) e escopos.
 * Gera uma narração sintética com ruído rosa, zumbido de 60 Hz e 2 s só de fundo. Roda num storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-audio-cleanup-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const cleanup = require(path.join(ROOT, 'src/core/audio/audio-cleanup'));
const { exportTimelineToFile } = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
const call = (args, ctx = agent) => executeMcpTool('audio_treatment', args, ctx);
function ff(args, raw = false) {
  const r = spawnSync(ffmpeg, args, { windowsHide: true, encoding: raw ? undefined : 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || String(r.stderr));
  return r.stdout;
}
const pcm = (file, start = 0, dur = null) => {
  const buf = ff(['-v', 'error', '-ss', String(start), '-i', file, ...(dur ? ['-t', String(dur)] : []), '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'], true);
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
};
const rmsDb = s => { let a = 0; for (const v of s) a += v * v; return 10 * Math.log10(a / Math.max(1, s.length) + 1e-20); };
const tone = (s, hz) => { let re = 0, im = 0; const N = s.length; for (let i = 0; i < N; i++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)); re += s[i] * w * Math.cos(2 * Math.PI * hz * i / 48000); im += s[i] * w * Math.sin(2 * Math.PI * hz * i / 48000); } return 4 * Math.hypot(re, im) / N; };
/** Atraso (em amostras) de b em relação a a, pela correlação cruzada normalizada em ±maxLag. */
function lag(a, b, maxLag = 2400) {
  let best = 0, bestV = -Infinity;
  const n = Math.min(a.length, b.length) - maxLag * 2;
  for (let L = -maxLag; L <= maxLag; L++) {
    let s = 0;
    for (let i = maxLag; i < maxLag + n; i += 2) s += a[i] * b[i + L];
    if (s > bestV) { bestV = s; best = L; }
  }
  return best;
}

(async () => {
  try {
    const p = storage.createProject({ title: 'QA tratamento de áudio', resolution: '720p', fps: 30 }), pid = p.id;
    // "fala": fundamental que desliza de 150 a 850 Hz (não periódica: a correlação tem um pico só) com
    // harmônicos, em sílabas (envelope de 3 Hz) e frases (portadora lenta), a partir de 2 s
    const src = path.join(OUT, 'gravacao.wav');
    const ph = '(150*t+25*t*t)';
    const speech = `aevalsrc='0.22*(sin(2*PI*${ph})+0.5*sin(4*PI*${ph})+0.35*sin(8*PI*${ph})+0.2*sin(16*PI*${ph}))*gt(t\\,2)*(0.55+0.45*sin(2*PI*3*t))*gt(sin(2*PI*0.35*t)\\,-0.5)':s=48000:d=14`;
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', speech, '-f', 'lavfi', '-i', 'anoisesrc=c=pink:a=0.02:r=48000:d=14:seed=3', '-f', 'lavfi', '-i', "aevalsrc='0.006*sin(2*PI*60*t)':s=48000:d=14",
      '-filter_complex', '[0][1][2]amix=inputs=3:normalize=0[a]', '-map', '[a]', '-c:a', 'pcm_s16le', src]);
    await media.importLocalMedia(pid, src, { targetName: 'gravacao.wav' });
    te.applyOperations(pid, [{ type: 'setSettings', width: 320, height: 180, audioNormalize: false }, { type: 'addMedia', clipId: 'g1', mediaName: 'gravacao.wav', trackId: 'a1', duration: 14 }, { type: 'split', clipId: 'g1', at: 7, newClipId: 'g2' }], { client: 'audio-qa' });
    const orig = pcm(media.resolveMediaFile(pid, 'gravacao.wav'));

    let analysis;
    await check('analyze mede fundo, fala, zumbido e sugere a limpeza com perfil do ruído', async () => {
      analysis = await call({ action: 'analyze', projectId: pid, mediaName: 'gravacao.wav' });
      assert.equal(analysis.available, true);
      assert.ok(analysis.noiseFloorDb > -60 && analysis.noiseFloorDb < -30, `piso ${analysis.noiseFloorDb}`);
      assert.ok(analysis.snrDb > 10, `margem ${analysis.snrDb}`);
      assert.ok(['light', 'noisy', 'very-noisy'].includes(analysis.level), analysis.level);
      assert.equal(analysis.hum?.freq, 60, JSON.stringify(analysis.hum));
      assert.equal(analysis.recommended.enabled, true);
      assert.equal(analysis.recommended.hum, 60);
      assert.ok(analysis.recommended.denoise > 0.3);
      assert.ok(analysis.profile && analysis.profile.end <= 2.05, `perfil ${JSON.stringify(analysis.profile)}`);
      assert.ok(analysis.reasons.denoise && analysis.reasons.hum);
      assert.equal(analysis.after, null);
      assert.equal(analysis.current.clips, 2);
    });

    await check('escopos: medir é leitura, aplicar exige edição', async () => {
      await call({ action: 'status', projectId: pid }, { ...agent, scopes: ['read'] });
      await assert.rejects(call({ action: 'apply', projectId: pid, mediaName: 'gravacao.wav', cleanup: 'recommended' }, { ...agent, scopes: ['read'] }), /Permissão negada/);
    });

    let rev0, applied;
    await check('apply recomendado grava nos dois clipes da gravação numa transação', async () => {
      rev0 = te.getTimeline(pid).revision;
      const undoBefore = te.getTimeline(pid).history?.undo?.length ?? null;
      applied = await call({ action: 'apply', projectId: pid, mediaName: 'gravacao.wav', cleanup: 'recommended' });
      assert.equal(applied.clips, 2);
      const tl = te.getTimeline(pid);
      for (const id of ['g1', 'g2']) assert.equal(tl.clips.find(c => c.id === id).audio.cleanup.hum, 60);
      assert.notEqual(tl.revision, rev0);
      if (undoBefore !== null) assert.equal(tl.history.undo.length, undoBefore + 1);
      assert.ok(['queued', 'rendering', 'ready'].includes(applied.clean[0].status), JSON.stringify(applied.clean));
    });

    let cleanFile;
    await check('arquivo limpo: alinhado amostra a amostra, mesma duração, fundo −10 dB ou mais, fala preservada', async () => {
      const spec = te.getTimeline(pid).clips.find(c => c.id === 'g1').audio.cleanup;
      const st = await cleanup.ensure(pid, 'gravacao.wav', spec, { wait: true });
      assert.equal(st.status, 'ready', JSON.stringify(st));
      cleanFile = st.file;
      const clean = pcm(cleanFile);
      assert.ok(Math.abs(clean.length - orig.length) <= 1, `amostras ${clean.length} vs ${orig.length}`);
      const a = orig.subarray(48000 * 3, 48000 * 9), b = clean.subarray(48000 * 3, 48000 * 9);
      assert.equal(lag(a, b), 0, 'derivado fora de sincronia');
      const bgBefore = rmsDb(orig.subarray(48000 * 0.3, 48000 * 1.7)), bgAfter = rmsDb(clean.subarray(48000 * 0.3, 48000 * 1.7));
      assert.ok(bgBefore - bgAfter >= 10, `fundo ${bgBefore.toFixed(1)} → ${bgAfter.toFixed(1)} dB`);
      const spBefore = rmsDb(a), spAfter = rmsDb(b);
      assert.ok(Math.abs(spBefore - spAfter) < 2, `fala ${spBefore.toFixed(1)} → ${spAfter.toFixed(1)} dB`);
      const humBefore = tone(orig.subarray(48000 * 0.3, 48000 * 1.7), 60), humAfter = tone(clean.subarray(48000 * 0.3, 48000 * 1.7), 60);
      assert.ok(20 * Math.log10(humAfter / humBefore) < -12, `zumbido ${humBefore} → ${humAfter}`);
      console.log(`      fundo ${bgBefore.toFixed(1)} → ${bgAfter.toFixed(1)} dB · fala ${spBefore.toFixed(1)} → ${spAfter.toFixed(1)} dB · 60 Hz ${(20 * Math.log10(humAfter / humBefore)).toFixed(1)} dB`);
    });

    await check('analyze depois da limpeza traz o antes → depois', async () => {
      const a = await call({ action: 'analyze', projectId: pid, mediaName: 'gravacao.wav' });
      assert.ok(a.after, 'sem medida do resultado');
      assert.ok(a.after.noiseFloorDb < a.noiseFloorDb - 10, `${a.noiseFloorDb} → ${a.after.noiseFloorDb}`);
      assert.equal(a.current.clean.status, 'ready');
    });

    await check('exportação ouve o arquivo limpo (fundo e zumbido saem no MP4)', async () => {
      const file = path.join(OUT, 'export.mp4');
      const stages = [];
      await exportTimelineToFile(pid, te.getTimeline(pid), file, { width: 320, height: 180, fps: 30, quality: 'draft', encoder: 'libx264', onStage: s => stages.push(s) });
      const out = pcm(file);
      const bg = rmsDb(out.subarray(48000 * 0.3, 48000 * 1.7)), bgOrig = rmsDb(orig.subarray(48000 * 0.3, 48000 * 1.7));
      assert.ok(bgOrig - bg >= 10, `fundo exportado ${bg.toFixed(1)} dB vs original ${bgOrig.toFixed(1)} dB`);
      assert.ok(stages.includes('audio-cleanup'), `etapas ${stages.join(',')}`);
      // a limpeza não desloca o áudio exportado: mesmo atraso da exportação sem limpeza (o do limitador do master),
      // inclusive na emenda do corte em 7 s
      const tl = te.getTimeline(pid);
      const plain = { ...tl, clips: tl.clips.map(c => ({ ...c, audio: { ...c.audio, cleanup: { enabled: false } } })) };
      const ref = path.join(OUT, 'export-sem-limpeza.mp4');
      await exportTimelineToFile(pid, plain, ref, { width: 320, height: 180, fps: 30, quality: 'draft', encoder: 'libx264' });
      const base = pcm(ref);
      const w = (s, a, b) => s.subarray(48000 * a, 48000 * b);
      const L = lag(w(orig, 6, 9), w(out, 6, 9), 1200), L0 = lag(w(orig, 6, 9), w(base, 6, 9), 1200);
      assert.ok(Math.abs(L - L0) <= 2, `áudio limpo deslocado: ${L} amostras vs ${L0} sem limpeza`);
      assert.ok(rmsDb(w(base, 0.3, 1.7)) - bg >= 10, 'a exportação sem limpeza deveria ter o fundo original');
    });

    await check('voz por predefinição: cadeia gravada com o ponto de partida e o limiar pela fala medida', async () => {
      const st = await call({ action: 'status', projectId: pid });
      assert.ok(st.presets.voice.length >= 3 && st.presets.voice.every(v => v.id && v.label));
      const r = await call({ action: 'apply', projectId: pid, mediaName: 'gravacao.wav', voice: 'podcast' });
      const v = te.getTimeline(pid).clips.find(c => c.id === 'g2').audio.voice;
      assert.equal(v.preset, 'podcast');
      assert.equal(v.enabled, true);
      assert.ok(Math.abs(v.thresholdDb - Math.max(-40, Math.min(-8, r.measured.speechDb + 1))) < 0.2, `limiar ${v.thresholdDb} fala ${r.measured.speechDb}`);
      // a limpeza continua lá
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'g2').audio.cleanup.hum, 60);
    });

    await check('só um clipe (clipIds) e desligar a limpeza', async () => {
      await call({ action: 'apply', projectId: pid, clipIds: ['g2'], cleanup: null });
      const tl = te.getTimeline(pid);
      assert.equal(tl.clips.find(c => c.id === 'g2').audio.cleanup.enabled, false);
      assert.equal(tl.clips.find(c => c.id === 'g1').audio.cleanup.hum, 60);
      const cur = (await call({ action: 'status', projectId: pid })).medias[0];
      assert.equal(cur.mixed, true);
    });

    await check('desfazer volta ao estado anterior, um passo por aplicação', async () => {
      te.undo(pid, { client: 'audio-qa' }); // desfaz o "só g2"
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'g2').audio.cleanup.hum, 60);
      te.undo(pid, { client: 'audio-qa' }); // desfaz a voz
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'g1').audio.voice?.preset, undefined);
      te.undo(pid, { client: 'audio-qa' }); // desfaz a limpeza
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'g1').audio.cleanup, undefined);
    });

    await check('chave do derivado muda com os filtros e o cache antigo é podado', async () => {
      const a = cleanup.normalize({ enabled: true, denoise: 0.4, hum: 60 }), b = cleanup.normalize({ enabled: true, denoise: 0.8, hum: 60 });
      assert.notEqual(cleanup.keyFor(pid, 'gravacao.wav', a), cleanup.keyFor(pid, 'gravacao.wav', b));
      assert.equal(cleanup.keyFor(pid, 'gravacao.wav', { ...a, measured: { noiseFloorDb: -40 } }), cleanup.keyFor(pid, 'gravacao.wav', a), 'medida não muda o som');
      te.applyOperations(pid, [{ type: 'setClip', clipId: 'g1', audio: { cleanup: b } }, { type: 'setClip', clipId: 'g2', audio: { cleanup: b } }], { client: 'audio-qa' });
      const st = await cleanup.ensure(pid, 'gravacao.wav', b, { wait: true });
      assert.equal(st.status, 'ready');
      await new Promise(r => setTimeout(r, 300));
      assert.equal(fs.existsSync(cleanFile), false, 'derivado antigo continuou no disco');
      assert.equal(fs.existsSync(st.file), true);
    });

    await check('sem limpeza ativa não há derivado nem etapa extra', async () => {
      assert.equal(cleanup.status(pid, 'gravacao.wav', { enabled: false }).status, 'off');
      assert.equal(cleanup.active(cleanup.normalize({ enabled: true, denoise: 0, hum: 0 })), false);
      const r = await cleanup.prepareTimeline(pid, { clips: [{ id: 'x', mediaName: 'gravacao.wav', audio: {} }] });
      assert.equal(r.files.size, 0);
    });

    console.log(`[verify-audio-cleanup] ${passed} verificações passaram.`);
  } catch (err) {
    console.error('[verify-audio-cleanup] FALHOU:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
