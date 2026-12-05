#!/usr/bin/env node
'use strict';
/**
 * Caminho direto da exportação (frame-exporter › planDirect): onde o quadro é um vídeo só, sem ajustes, o FFmpeg
 * decodifica e codifica sem passar pelo compositor. Confere que o plano só pega esses trechos (texto por cima,
 * transição, velocidade, efeito, transformação e propriedade desconhecida ficam compostos), que o arquivo sai com os
 * mesmos quadros da exportação toda composta (mesmos índices nas emendas, tempos regulares), que um trecho direto
 * que falha sai composto e que dá para desligar. Projeto sintético; storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-export-direct-'));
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
const mae = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
/** Tempo de apresentação de cada quadro do arquivo, em segundos e em ordem. */
const ptsOf = file => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'framecrc', '-'], { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const tb = /#tb 0: (\d+)\/(\d+)/.exec(r.stdout);
  const k = tb ? Number(tb[1]) / Number(tb[2]) : 1;
  return r.stdout.split(/\r?\n/).filter(l => /^0,/.test(l)).map(l => Number(l.split(',')[2]) * k).sort((a, b) => a - b);
};
const tempLeft = pid => { const d = storage.projectPaths(pid).temp; return fs.existsSync(d) ? fs.readdirSync(d).filter(n => n.startsWith('export-')) : []; };

(async () => {
  try {
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=14', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(OUT, 'cam.mp4')]);
    ff(['-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*330*t)':s=48000:d=12", '-c:a', 'pcm_s16le', path.join(OUT, 'tom.wav')]);
    const p = storage.createProject({ title: 'QA exportação direta', format: '16:9', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['cam.mp4', 'tom.wav']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    // A 0–5 s · B 5–9 s (outro ponto da mídia: é um corte) com um texto por cima em 6–7 s · C 9–12 s entrando em dissolve
    te.applyOperations(pid, [
      { type: 'setSettings', width: 640, height: 360 },
      { type: 'addMedia', clipId: 'a', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 5, inPoint: 0 },
      { type: 'addMedia', clipId: 'b', mediaName: 'cam.mp4', trackId: 'v1', start: 5, duration: 4, inPoint: 8 },
      { type: 'addMedia', clipId: 'c', mediaName: 'cam.mp4', trackId: 'v1', start: 9, duration: 3, inPoint: 2 },
      { type: 'setTransition', clipId: 'c', side: 'in', transitionType: 'dissolve', duration: 0.5 },
      { type: 'addMedia', clipId: 'tom', mediaName: 'tom.wav', trackId: 'a1', duration: 12 },
      { type: 'addText', clipId: 'titulo', text: 'Por cima', start: 6, duration: 1, trackId: 'tx1' }
    ], { client: 'teste' });
    const tl = te.getTimeline(pid);
    const cIn = tl.clips.find(c => c.id === 'c').transitionIn;
    assert.ok(cIn && cIn.type === 'dissolve' && cIn.duration > 0, 'o projeto de teste tem a transição de entrada');
    const exportsDir = storage.projectPaths(pid).exports; fs.mkdirSync(exportsDir, { recursive: true });
    const base = { width: 640, height: 360, quality: 'high', encoder: 'libx264', workers: 2 };
    const info = media.lookupMediaSync(pid, 'cam.mp4');
    const table = { 'cam.mp4': { file: media.resolveMediaFile(pid, 'cam.mp4'), width: info.width, height: info.height, codedWidth: info.codedWidth, rotation: info.rotation || 0, sar: info.sar || null, videoCodec: info.videoCodec } };
    const job = (timeline, opts = {}) => ({ opts, width: 640, height: 360, fps: 30, t0: 0, totalFrames: Math.round(timeline.duration * 30), stabilized: {} });
    const spans = list => list.map(r => `${r.clipId}:${r.from}-${r.to}`).join(' ');

    await check('plano: só os trechos de um vídeo sozinho e sem ajustes; texto por cima e transição ficam compostos', async () => {
      const plan = fx.planDirect(pid, tl, job(tl), table);
      // A inteiro; B antes e depois do texto; C depois do dissolve de 0,5 s
      assert.equal(spans(plan), 'a:0-150 b:150-180 b:210-270 c:285-360');
      assert.ok(Math.abs(plan[1].ss - 8) < 1e-6 && Math.abs(plan[2].ss - 10) < 1e-6 && Math.abs(plan[3].ss - 2.5) < 1e-6, 'cada trecho busca o ponto certo da mídia');
      const runs = fx.directRuns(plan, 30);
      assert.deepEqual(runs.map(r => [r.from, r.to, r.parts.length]), [[0, 180, 2], [210, 270, 1], [285, 360, 1]], 'clipes seguidos viram uma tarefa só');
    });

    await check('o que mexe na imagem tira o clipe do caminho direto; o que é só som não tira', async () => {
      const track = tl.tracks.find(t => t.id === 'v1'), a = tl.clips.find(c => c.id === 'a');
      const no = patch => assert.equal(fx.directClip({ ...a, ...patch }, track), false, JSON.stringify(patch));
      const yes = patch => assert.equal(fx.directClip({ ...a, ...patch }, track), true, JSON.stringify(patch));
      yes({});
      yes({ audio: { ...a.audio, volume: 0.4, fadeIn: 1 } });
      yes({ keyframes: { volume: [{ t: 0, v: 1 }, { t: 2, v: 0.2 }] } });
      yes({ video: { fadeIn: 0, fadeOut: 0, borderWidth: 0, borderColor: '#ffffff', radius: 0, shadow: 0 } });
      no({ speed: 1.5 });
      no({ transform: { ...a.transform, scale: 1.2 } });
      no({ transform: { ...a.transform, x: 10 } });
      no({ transform: { ...a.transform, opacity: 0.8 } });
      no({ transform: { ...a.transform, cropLeft: 0.1 } });
      no({ effects: [{ type: 'bw', amount: 100 }] });
      no({ color: { exposure: 0.2 } });
      no({ video: { fadeIn: 0.5 } });
      no({ keyframes: { x: [{ t: 0, v: 0 }, { t: 1, v: 50 }] } });
      no({ transitionOut: { type: 'fade', duration: 0.4 } });
      no({ freeze: true });
      no({ propriedadeNova: { ligado: true } });
      assert.equal(fx.directClip(a, { ...track, type: 'overlay' }), false, 'só faixa de vídeo');
      assert.equal(fx.directClip(a, { ...track, opacidadeNova: 0.5 }), false, 'propriedade desconhecida na faixa');
      // tela de exportação que não é o quadro do projeto inteiro (9:16 de um projeto 16:9): nada direto
      assert.deepEqual(fx.planDirect(pid, tl, { ...job(tl), width: 360, height: 640 }, table), []);
    });

    const refFile = path.join(exportsDir, 'composto.mp4'), dirFile = path.join(exportsDir, 'direto.mp4');
    let ref, dir;
    await check('arquivo: os mesmos quadros da exportação toda composta, alinhados nas emendas, com tempos regulares', async () => {
      ref = await fx.exportTimelineToFile(pid, tl, refFile, { ...base, direct: false });
      const logs = [];
      dir = await fx.exportTimelineToFile(pid, tl, dirFile, { ...base, log: m => logs.push(m) });
      assert.equal(ref.direct?.frames || 0, 0);
      assert.equal(dir.direct.frames, 315, 'quadros que foram direto (150 + 30 + 60 + 75)');
      assert.ok(logs.some(l => /direto no FFmpeg/.test(l)), 'o log diz quanto foi direto');
      const A = grayFrames(refFile), B = grayFrames(dirFile);
      assert.equal(A.length, 360); assert.equal(B.length, 360);
      let worst = 0;
      for (let i = 0; i < 360; i++) worst = Math.max(worst, mae(A[i], B[i]));
      assert.ok(worst < 2.5, `diferença máxima por quadro ${worst.toFixed(2)} (só ruído de codificação)`);
      // nas emendas entre trecho direto e composto (e no corte A→B dentro de uma tarefa direta) o quadro i bate com i
      for (const k of [149, 150, 179, 180, 209, 210, 269, 270, 284, 285]) {
        const same = mae(A[k], B[k]), prev = mae(A[k - 1], B[k]), next = mae(A[k + 1], B[k]);
        assert.ok(same < prev && same < next, `emenda no quadro ${k}: ${same.toFixed(2)} vs ${prev.toFixed(2)}/${next.toFixed(2)}`);
      }
      const pts = ptsOf(dirFile);
      assert.equal(pts.length, 360);
      for (let i = 1; i < pts.length; i++) assert.ok(Math.abs(pts[i] - pts[i - 1] - 1 / 30) < 2e-4, `quadro ${i} a ${(pts[i] - pts[i - 1]).toFixed(5)} s do anterior`);
      assert.deepEqual(tempLeft(pid), []);
    });

    await check('trecho direto que falha sai composto, sem refazer a exportação inteira', async () => {
      process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_DIRECT = '1';
      const logs = [], file = path.join(exportsDir, 'recuo.mp4');
      let r;
      try { r = await fx.exportTimelineToFile(pid, tl, file, { ...base, log: m => logs.push(m) }); }
      finally { delete process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_DIRECT; }
      assert.equal(r.direct.frames, 0);
      assert.ok(logs.some(l => /compondo esse trecho/.test(l)), 'avisa no log');
      assert.ok(!logs.some(l => /refazendo em sequência/.test(l)), 'não refaz tudo');
      const A = grayFrames(refFile), B = grayFrames(file);
      assert.equal(B.length, 360);
      let worst = 0;
      for (let i = 0; i < 360; i++) worst = Math.max(worst, mae(A[i], B[i]));
      assert.ok(worst < 2.5, `diferença máxima ${worst.toFixed(2)}`);
    });

    await check('desligar: variável de ambiente e opção', async () => {
      process.env.CREATIVE_STUDIO_EXPORT_DIRECT = '0';
      try { assert.deepEqual(fx.planDirect(pid, tl, job(tl), table), []); } finally { delete process.env.CREATIVE_STUDIO_EXPORT_DIRECT; }
      assert.deepEqual(fx.planDirect(pid, tl, job(tl, { direct: false }), table), []);
      assert.deepEqual(fx.planDirect(pid, tl, job(tl, { alpha: true }), table), [], 'com alfa sai tudo composto');
    });

    console.log(`\nverify-export-direct: ${passed} verificações ok (composto ${ref.seconds.toFixed(1)} s · com trechos diretos ${dir.seconds.toFixed(1)} s)`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
