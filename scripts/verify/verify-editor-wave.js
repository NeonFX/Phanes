#!/usr/bin/env node
'use strict';
/**
 * Onda 1 dos editores pagos baratos: cada recurso medido no que sai, não só no que a interface mostra.
 * - tocar ao contrário: o trecho invertido roda de trás para frente, desfazer volta ao trecho certo mesmo depois de um corte;
 * - efeitos de voz: os mesmos ids na interface e no servidor; o arquivo derivado mantém a duração e muda o som
 *   (rádio corta grave, voz grave desce o tom);
 * - títulos palavra a palavra / letra a letra / máquina de escrever: no meio da animação aparece só parte do texto;
 * - visualizador de áudio: a análise acha o grave e o agudo onde eles estão; as barras seguem o som;
 * - exportação transparente: ProRes 4444 com alfa e PNG com fundo transparente; o vídeo normal continua opaco;
 * - pastas e favoritos da biblioteca e pastas de projetos: gravam, renomeiam e desfazem; créditos do banco de mídia
 *   entram na descrição da publicação.
 * Storage temporário; nenhuma chamada à internet.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-wave1-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.join(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const fe = require('../../src/core/export/frame-exporter');
const ac = require('../../src/core/audio/audio-cleanup');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const caps = getToolCapabilities();
const ffmpeg = caps.ffmpeg.path;
const ffprobe = caps.ffprobe?.path || ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
function run(bin, args, raw = false) {
  const r = spawnSync(bin, args, { windowsHide: true, encoding: raw ? undefined : 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || String(r.stderr));
  return r.stdout;
}
const duration = file => Number(run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).trim());
/** Amplitude de uma senoide (DFT de um bin, janela de Hann). */
function amplitude(file, hz, start = 0.5, dur = 0.5) {
  const pcm = run(ffmpeg, ['-v', 'error', '-ss', String(start), '-i', file, '-t', String(dur), '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'], true);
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
const opaqueCount = (data, min = 200) => { let n = 0; for (let i = 3; i < data.length; i += 4) if (data[i] > min) n++; return n; };

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  console.log('verify-editor-wave: onda 1 (reverso, voz, títulos, visualizador, alfa, organização)');

  await check('tocar ao contrário: quadros invertidos, duração igual, desfazer volta ao trecho certo', async () => {
    const src = path.join(OUT, 'ramp.mp4');
    // brilho cresce 30 níveis por segundo: invertido, decresce
    run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', "color=c=black:s=160x90:r=30:d=8,geq=lum='min(255\\,T*30)':cb=128:cr=128", '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t):s=48000:d=8',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
    const p = storage.createProject({ title: 'reverse' });
    await media.importLocalMedia(p.id, src, { targetName: 'ramp.mp4', proxy: false });
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'v', mediaName: 'ramp.mp4', trackId: 'v1', duration: 4, inPoint: 2 }], { client: 'verify' });
    const rev = require('../../src/core/media/reverse-clip');
    const r = await rev.toggleReverse(p.id, 'v');
    assert.equal(r.reversed, true);
    const c = te.getTimeline(p.id).clips.find(x => x.id === 'v');
    assert.ok(c.reversedFrom && c.reversedFrom.mediaName === 'ramp.mp4' && c.inPoint === 0, 'clipe aponta para a cópia invertida');
    const file = path.join(storage.projectPaths(p.id).raw, c.mediaName);
    assert.ok(Math.abs(duration(file) - 4) < 0.08, `duração ${duration(file)}`);
    const lum = t => run(ffmpeg, ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', 'pipe:1'], true)[0];
    const l = [0.2, 1.5, 3.8].map(lum);
    assert.ok(l[0] > l[1] + 20 && l[1] > l[2] + 20, `brilho deveria cair: ${l}`);
    // corta 1 s do começo do invertido e desfaz: sobra o trecho original 2..5 s
    te.applyOperations(p.id, [{ type: 'trimEdge', clipId: 'v', edge: 'left', to: 1 }], { client: 'verify' });
    const back = await rev.toggleReverse(p.id, 'v');
    assert.equal(back.reversed, false);
    const c2 = te.getTimeline(p.id).clips.find(x => x.id === 'v');
    assert.equal(c2.mediaName, 'ramp.mp4');
    assert.ok(!c2.reversedFrom);
    assert.ok(Math.abs(c2.inPoint - 2) < 0.02 && Math.abs(c2.duration - 3) < 0.02, `in ${c2.inPoint} dur ${c2.duration}`);
  });

  await check('efeitos de voz: mesmos ids na interface; arquivo com a mesma duração e som mudado', async () => {
    const uiSrc = fs.readFileSync(path.join(ROOT, 'web/editor/js/clean-audio.js'), 'utf8');
    const block = /export const VOICE_FX = \[([\s\S]*?)\];/.exec(uiSrc);
    assert.ok(block, 'VOICE_FX na interface');
    const uiIds = [...block[1].matchAll(/\['([a-z]+)'/g)].map(m => m[1]).sort();
    assert.deepEqual(uiIds, Object.keys(ac.VOICE_FX).sort(), 'ids da interface = ids do servidor');
    const src = path.join(OUT, 'voice.wav');
    run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*150*t)+0.3*sin(2*PI*1000*t):s=48000:d=3', src]);
    const p = storage.createProject({ title: 'fx' });
    await media.importLocalMedia(p.id, src, { targetName: 'voice.wav' });
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'a', mediaName: 'voice.wav', trackId: 'a1', duration: 3 }, { type: 'setAudio', clipId: 'a', fx: 'radio' }], { client: 'verify' });
    assert.equal(te.getTimeline(p.id).clips[0].audio.fx, 'radio', 'fx gravado no clipe');
    assert.throws(() => te.applyOperations(p.id, [{ type: 'setAudio', clipId: 'a', fx: 'inexistente' }], { client: 'verify' }), /Efeito de voz desconhecido/);
    assert.equal(te.getTimeline(p.id).clips[0].audio.fx, 'radio', 'id desconhecido não apaga o efeito');
    const radio = await ac.ensure(p.id, 'voice.wav', ac.specFor({ fx: 'radio' }), { wait: true });
    assert.equal(radio.status, 'ready', radio.error);
    assert.ok(Math.abs(duration(radio.file) - 3) < 0.03, 'rádio mantém a duração');
    const lowIn = amplitude(src, 150), lowOut = amplitude(radio.file, 150), midOut = amplitude(radio.file, 1000);
    assert.ok(lowOut < lowIn * 0.35 && midOut > lowOut * 3, `rádio corta o grave: 150 Hz ${lowIn.toFixed(3)}→${lowOut.toFixed(3)}, 1 kHz ${midOut.toFixed(3)}`);
    const grave = await ac.ensure(p.id, 'voice.wav', ac.specFor({ fx: 'grave' }), { wait: true });
    assert.equal(grave.status, 'ready', grave.error);
    assert.ok(Math.abs(duration(grave.file) - 3) < 0.03, 'voz grave mantém a duração');
    // 1000 Hz × 40320/48000 = 840 Hz
    assert.ok(amplitude(grave.file, 840) > amplitude(grave.file, 1000) * 2, 'voz grave desce o tom');
    assert.equal(JSON.stringify(ac.specFor({ cleanup: { enabled: true, denoise: 0.4 } })), JSON.stringify({ enabled: true, denoise: 0.4 }), 'sem efeito, a limpeza fica igual');
  });

  await check('títulos por partes: no meio aparece só parte do texto, no fim tudo', async () => {
    const p = storage.createProject({ title: 'units' });
    te.applyOperations(p.id, [{ type: 'setSettings', width: 640, height: 360 }], { client: 'verify' });
    for (const [i, type] of ['words', 'letters', 'typewriter'].entries()) {
      te.applyOperations(p.id, [{ type: 'addText', clipId: `t${i}`, text: 'UMA FRASE DE TESTE AQUI', start: i * 10, duration: 6, trackId: 'v1' },
        { type: 'setClip', clipId: `t${i}`, style: { fontSize: 64 }, animation: { in: { type, duration: 2 } } }], { client: 'verify' });
      const tl = te.getTimeline(p.id);
      const px = async t => opaqueCount((await fe.renderStill(p.id, tl, i * 10 + t, { width: 640, format: 'png', transparent: true })).canvas.getContext('2d').getImageData(0, 0, 640, 360).data);
      const mid = await px(0.9), end = await px(3.5);
      assert.ok(end > 500, `${type}: texto completo visível (${end})`);
      assert.ok(mid > 0 && mid < end * 0.8, `${type}: no meio só uma parte (${mid} de ${end})`);
    }
  });

  await check('visualizador de áudio: grave e agudo nas bandas certas, barras seguem o som', async () => {
    const src = path.join(OUT, 'tones.wav');
    run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*120*t)*lt(t\\,2)+0.5*sin(2*PI*4000*t)*gte(t\\,2):s=48000:d=4', src]);
    const p = storage.createProject({ title: 'vis' });
    await media.importLocalMedia(p.id, src, { targetName: 'tones.wav' });
    te.applyOperations(p.id, [
      { type: 'setSettings', width: 640, height: 360 },
      { type: 'addMedia', clipId: 'a', mediaName: 'tones.wav', trackId: 'a1', duration: 4 },
      { type: 'addGraphic', component: 'audio-visualizer', start: 0, duration: 4, params: { style: 'bars', bars: 16, y: 0.8, size: 0.5, width: 0.9 } }
    ], { client: 'verify' });
    const spec = await require('../../src/core/audio/audio-spectrum').ensure(p.id, 'tones.wav');
    const f = Buffer.from(spec.data, 'base64');
    const row = i => Array.from(f.subarray(i * spec.bands, (i + 1) * spec.bands));
    const peak = r => r.indexOf(Math.max(...r));
    const low = peak(row(Math.round(1 * spec.fps))), high = peak(row(Math.round(3 * spec.fps)));
    assert.ok(low <= 8 && high >= 22, `bandas de pico: grave ${low}, agudo ${high}`);
    // quadro em 1 s (grave): barras da esquerda mais altas que as da direita; em 3 s (agudo), o contrário
    const tl = te.getTimeline(p.id);
    const heights = async t => {
      const d = (await fe.renderStill(p.id, tl, t, { width: 640, format: 'png', transparent: true })).canvas.getContext('2d').getImageData(0, 0, 640, 360).data;
      const col = x => { let n = 0; for (let y = 0; y < 360; y++) if (d[(y * 640 + x) * 4 + 3] > 128) n++; return n; };
      let left = 0, right = 0;
      for (let x = 40; x < 200; x++) left += col(x);
      for (let x = 440; x < 600; x++) right += col(x);
      return { left, right };
    };
    const g = await heights(1), a = await heights(3);
    assert.ok(g.left > g.right * 1.5, `grave à esquerda: ${JSON.stringify(g)}`);
    assert.ok(a.right > a.left * 1.5, `agudo à direita: ${JSON.stringify(a)}`);
  });

  await check('exportação transparente: ProRes 4444 com alfa e PNG sem fundo; normal continua opaco', async () => {
    const p = storage.createProject({ title: 'alpha' });
    te.applyOperations(p.id, [
      { type: 'setSettings', width: 320, height: 180, backgroundColor: '#ff0000' },
      { type: 'addText', clipId: 't', text: 'ALFA', start: 0, duration: 1, trackId: 'v1' },
      { type: 'setClip', clipId: 't', style: { fontSize: 60 } }
    ], { client: 'verify' });
    const tl = te.getTimeline(p.id);
    const mov = path.join(OUT, 'alpha.mov');
    await fe.exportTimelineToFile(p.id, tl, mov, { width: 320, height: 180, fps: 30, alpha: true, includeAudio: false });
    const probe = run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', mov]).trim();
    assert.match(probe, /^prores,yuva444p/, probe);
    const raw = run(ffmpeg, ['-v', 'error', '-ss', '0.5', '-i', mov, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], true);
    assert.equal(raw[3], 0, 'canto transparente no vídeo');
    const solid = opaqueCount(raw);
    assert.ok(solid > 300 && solid < raw.length / 4 / 4, `texto opaco, fundo não: ${solid}`);
    const png = await fe.renderStill(p.id, tl, 0.5, { width: 320, format: 'png', transparent: true });
    assert.equal(png.canvas.getContext('2d').getImageData(0, 0, 1, 1).data[3], 0, 'PNG transparente');
    const normal = await fe.renderStill(p.id, tl, 0.5, { width: 320, format: 'png' });
    assert.deepEqual(Array.from(normal.canvas.getContext('2d').getImageData(0, 0, 1, 1).data), [255, 0, 0, 255], 'sem alfa: fundo do projeto');
    const formats = require('../../src/core/export/export-formats');
    assert.equal(formats.normalizeFormat('transparent'), 'alpha');
    assert.equal(formats.formatInfo('alpha').ext, 'mov');
    assert.equal(formats.formatInfo('pngalpha').kind, 'still');
  });

  await check('pastas e favoritos (mídia e projetos) e créditos do banco na publicação', async () => {
    const p = storage.createProject({ title: 'org' });
    const img = path.join(OUT, 'sky.png');
    run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=64x36', '-frames:v', '1', img]);
    await media.importLocalMedia(p.id, img, { targetName: 'sky.png' });
    await media.importLocalMedia(p.id, img, { targetName: 'sea.png' });
    let r = media.organizeMedia(p.id, ['sky.png', 'sea.png'], { folder: '  Céu / mar  ' });
    assert.deepEqual(r.folders, [{ name: 'Céu mar', count: 2 }], 'nome de pasta limpo, sem barras');
    media.organizeMedia(p.id, ['sky.png'], { starred: true });
    let list = await media.listMedia(p.id);
    assert.equal(list.find(m => m.name === 'sky.png').starred, true);
    assert.equal(list.find(m => m.name === 'sea.png').starred, undefined);
    assert.deepEqual(media.renameMediaFolder(p.id, 'Céu mar', 'Paisagens').folders, [{ name: 'Paisagens', count: 2 }]);
    media.organizeMedia(p.id, ['sea.png'], { folder: null });
    assert.deepEqual(media.mediaFolders(p.id), [{ name: 'Paisagens', count: 1 }]);
    assert.deepEqual(media.renameMediaFolder(p.id, 'Paisagens', '').folders, [], 'desfazer a pasta');
    list = await media.listMedia(p.id);
    assert.equal(list.find(m => m.name === 'sky.png').starred, true, 'favorito sobrevive à pasta desfeita');

    // projeto: pasta não conta como edição
    const before = storage.getProject(p.id).updatedAt;
    storage.updateProject(p.id, { folder: 'Clientes', _preserveUpdatedAt: true });
    assert.equal(storage.getProject(p.id).folder, 'Clientes');
    assert.equal(storage.getProject(p.id).updatedAt, before, 'mudar de pasta não mexe em "editado"');
    storage.updateProject(p.id, { folder: '', _preserveUpdatedAt: true });
    assert.equal(storage.getProject(p.id).folder, undefined);

    // créditos: mídia marcada como do banco e usada na timeline entra na descrição
    const index = media.loadIndex(p.id);
    index['sky.png'].stock = { id: 'openverse-i-x', provider: 'openverse', title: 'Céu azul', creator: 'Ana', license: 'by', licenseLabel: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/', credit: true };
    media.saveIndex(p.id, index);
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'i', mediaName: 'sky.png', trackId: 'v1', duration: 2 }], { client: 'verify' });
    const pkg = require('../../src/integrations/publish-adapter').copyPackage(p.id);
    assert.match(pkg.youtube.description, /Créditos:\n“Céu azul” — Ana, CC BY 4\.0/);
    assert.match(pkg.instagram.caption, /Céu azul — Ana \(CC BY 4\.0\)/);
    assert.equal(pkg.credits.length, 1);
    assert.ok(pkg.credits[0].required);
    // busca no banco sem texto falha antes de sair da máquina
    await assert.rejects(require('../../src/core/media/stock-media').stockMedia.search({ kind: 'image', query: '  ' }), /Digite/);
    await assert.rejects(require('../../src/core/media/stock-media').stockMedia.importItem(p.id, 'pexels-v-1'), /expirado/);
  });

  console.log(`verify-editor-wave: ${passed} verificações ok`);
  fs.rmSync(OUT, { recursive: true, force: true });
})().catch(err => {
  console.error('verify-editor-wave FALHOU:', err?.stack || err);
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
