#!/usr/bin/env node
'use strict';
/**
 * Exportação em trechos paralelos (frame-exporter): os quadros saem iguais aos da exportação em sequência (mesmos
 * índices, nada duplicado nem perdido nas emendas entre trechos), mesma duração e mesmo áudio; a pasta temporária
 * some; cancelar no meio para tudo e não deixa arquivo; um trecho que falha leva à exportação em sequência.
 * Projeto sintético (vídeo em movimento, texto, legenda, transição e um tom). Storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-parallel-export-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fx = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const GW = 96, GH = 54;
const grayFrames = file => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vf', `scale=${GW}:${GH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const n = Math.floor(r.stdout.length / (GW * GH));
  return Array.from({ length: n }, (_, i) => r.stdout.subarray(i * GW * GH, (i + 1) * GW * GH));
};
const pcm = file => { const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }); return new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2)); };
const mae = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const tempLeft = pid => { const d = storage.projectPaths(pid).temp; return fs.existsSync(d) ? fs.readdirSync(d).filter(n => n.startsWith('export-')) : []; };

(async () => {
  try {
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=12', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(OUT, 'cam.mp4')]);
    ff(['-f', 'lavfi', '-i', 'mandelbrot=s=640x360:r=30', '-t', '6', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(OUT, 'b.mp4')]);
    ff(['-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*330*t)*(0.6+0.4*sin(2*PI*0.5*t))':s=48000:d=12", '-c:a', 'pcm_s16le', path.join(OUT, 'tom.wav')]);
    const p = storage.createProject({ title: 'QA exportação paralela', format: '16:9', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['cam.mp4', 'b.mp4', 'tom.wav']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    te.applyOperations(pid, [
      { type: 'setSettings', width: 640, height: 360 },
      { type: 'addMedia', clipId: 'cam', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 7 },
      { type: 'addMedia', clipId: 'b', mediaName: 'b.mp4', trackId: 'v1', start: 7, duration: 5 },
      { type: 'addMedia', clipId: 'tom', mediaName: 'tom.wav', trackId: 'a1', duration: 12 },
      { type: 'addText', clipId: 'titulo', text: 'Trechos em paralelo', start: 1, duration: 9, trackId: 'tx1' },
      { type: 'applyKeyframes', clipId: 'cam', keyframes: { x: [{ t: 0, v: -40, e: 'ease' }, { t: 6.5, v: 40 }] } }
    ], { client: 'teste' });
    const tl = te.getTimeline(pid);
    const exportsDir = storage.projectPaths(pid).exports; fs.mkdirSync(exportsDir, { recursive: true });
    // direct: false — aqui se confere a composição em trechos; o caminho direto tem o verify-export-direct
    const base = { width: 640, height: 360, quality: 'high', encoder: 'libx264', direct: false };
    const seqFile = path.join(exportsDir, 'seq.mp4'), parFile = path.join(exportsDir, 'par.mp4');
    let seq, par;

    await check('em trechos: mesmos quadros, mesma contagem, nada duplicado nem perdido nas emendas', async () => {
      seq = await fx.exportTimelineToFile(pid, tl, seqFile, { ...base, workers: 1 });
      const ticks = [];
      par = await fx.exportTimelineToFile(pid, tl, parFile, { ...base, workers: 3, onProgress: (f, s, tel) => ticks.push(tel.renderedFrames) });
      assert.equal(seq.workers, 1); assert.equal(par.workers, 3);
      assert.equal(par.frames, 360); assert.equal(seq.frames, 360);
      const A = grayFrames(seqFile), B = grayFrames(parFile);
      assert.equal(A.length, 360, 'quadros na sequencial'); assert.equal(B.length, 360, 'quadros na paralela');
      let worst = 0;
      for (let i = 0; i < A.length; i++) worst = Math.max(worst, mae(A[i], B[i]));
      assert.ok(worst < 2.5, `diferença máxima por quadro ${worst.toFixed(2)} (só ruído de codificação)`);
      // alinhamento nas emendas (quadros 120 e 240): o quadro i bate com i, não com o vizinho
      for (const k of [119, 120, 239, 240]) {
        const same = mae(A[k], B[k]), prev = mae(A[k - 1], B[k]), next = mae(A[k + 1], B[k]);
        assert.ok(same < prev && same < next, `emenda no quadro ${k}: ${same.toFixed(2)} vs ${prev.toFixed(2)}/${next.toFixed(2)}`);
      }
      assert.ok(ticks.length > 10 && Math.max(...ticks) === 360, 'progresso somado dos trechos');
      for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] >= ticks[i - 1], 'progresso não volta');
    });

    await check('áudio: mesma duração e mesmo sinal (renderizado à parte e juntado sem recodificar)', async () => {
      const a = pcm(seqFile), b = pcm(parFile);
      assert.ok(a.length > 8000 * 11.9 && Math.abs(a.length - b.length) <= 8000 * 0.03, `duração ${a.length} × ${b.length}`);
      let diff = 0, energy = 0;
      for (let i = 0; i < Math.min(a.length, b.length); i++) { diff += (a[i] - b[i]) ** 2; energy += a[i] ** 2; }
      assert.ok(energy > 0 && diff / energy < 1e-3, `diferença de áudio ${(diff / energy).toExponential(2)}`);
    });

    await check('pasta temporária dos trechos removida', async () => {
      assert.deepEqual(tempLeft(pid), []);
    });

    await check('cancelar no meio: para os trechos e não deixa arquivo', async () => {
      const ac = new AbortController();
      const file = path.join(exportsDir, 'cancel.mp4');
      const run = fx.exportTimelineToFile(pid, tl, file, { ...base, workers: 3, signal: ac.signal, onProgress: f => { if (f > 0.2) ac.abort(); } });
      await assert.rejects(run, /cancelad/i);
      await new Promise(r => setTimeout(r, 400));
      assert.ok(!fs.existsSync(file), 'sem arquivo parcial');
      assert.deepEqual(tempLeft(pid), []);
    });

    await check('trecho que falha: refaz em sequência e o resultado sai inteiro', async () => {
      process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_SEGMENT = '120';
      const logs = [];
      const file = path.join(exportsDir, 'fallback.mp4');
      try {
        const r = await fx.exportTimelineToFile(pid, tl, file, { ...base, workers: 3, log: m => logs.push(m) });
        assert.equal(r.workers, 1);
      } finally { delete process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_SEGMENT; }
      assert.ok(logs.some(l => /refazendo em sequência/.test(l)), 'avisa no log');
      assert.equal(grayFrames(file).length, 360);
      assert.deepEqual(tempLeft(pid), []);
    });

    await check('política: exportação curta ou leve não divide; pedido explícito e variável de ambiente fixam o número', async () => {
      const hd = { width: 1920, height: 1080 };
      assert.equal(fx.exportWorkers(hd, 240), 1, '8 s de 1080p não compensam a partida dos processos');
      assert.equal(fx.exportWorkers({ width: 640, height: 360 }, 3600), 1, '2 min em 360p é trabalho leve');
      assert.equal(fx.exportWorkers({ ...hd, workers: 2 }, 3000), 2);
      assert.equal(fx.exportWorkers({ ...hd, workers: 3 }, 45), 1, 'sem trechos menores que 1 s');
      process.env.CREATIVE_STUDIO_EXPORT_WORKERS = '1';
      try { assert.equal(fx.exportWorkers(hd, 3000), 1); } finally { delete process.env.CREATIVE_STUDIO_EXPORT_WORKERS; }
      const auto = fx.exportWorkers(hd, 30000);
      assert.ok(auto >= 1 && auto <= 3);
      assert.ok(fx.exportWorkers({ width: 1080, height: 1920 }, 900) <= auto, 'corte de 30 s divide no máximo como o longo');
    });

    console.log(`\nverify-parallel-export: ${passed} verificações ok (sequencial ${seq.seconds.toFixed(1)} s · ${par.workers} trechos ${par.seconds.toFixed(1)} s)`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
