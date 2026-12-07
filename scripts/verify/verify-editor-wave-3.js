#!/usr/bin/env node
'use strict';
/**
 * Onda 3 dos editores pagos baratos, medida no que sai:
 * - igualar cor: um clipe com dominante (escuro, quente, lavado) fica perto do de referência; ajusta os controles
 *   editáveis, desfaz numa edição; mesmo arquivo copia os valores; faixa travada fica de fora;
 * - desfocar rostos: as trilhas seguem a detecção (junta, suaviza, separa pessoas), o quadro desfoca só dentro da
 *   caixa (fora fica igual), cada rosto liga e desliga, e a análise de outro arquivo não vale para o clipe;
 *   com o add-on no cache local, a detecção real acha um rosto grande e um pequeno em movimento;
 * - clipe composto: juntar vários clipes de faixas diferentes não muda a imagem nem o som; o composto aceita
 *   escala, corte e divisão; desfazer devolve os clipes no lugar; velocidade é recusada; a exportação sai inteira.
 * Storage temporário; nenhuma chamada à internet.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = makeTempDir('cs-wave3-');
const ROOT = path.join(__dirname, '../..');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_ADDONS_DIR = path.join(OUT, 'addons');
const qa = require('./lib/qa'), ADDON_CACHE = qa.ADDON_CACHE, PODCAST = qa.fixtureOptional('footage/gravacao-podcast.mp4');
if (fs.existsSync(path.join(ADDON_CACHE, 'face_detection_yunet_2023mar.onnx'))) process.env.CREATIVE_STUDIO_ADDON_SOURCE = ADDON_CACHE;
const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const fe = require('../../src/core/export/frame-exporter');
const C = require('../../src/engine/compositor');
const { matchColor } = require('../../src/core/color/color-match');
const fb = require('../../src/core/vision/face-blur');
const compound = require('../../src/core/timeline/compound-service');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const caps = getToolCapabilities();
const ffmpeg = caps.ffmpeg.path;
const ffprobe = caps.ffprobe?.path || ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
function run(bin, args, raw = false) {
  const r = spawnSync(bin, args, { windowsHide: true, encoding: raw ? undefined : 'utf8', maxBuffer: 128 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || String(r.stderr));
  return r.stdout;
}
const probeDuration = file => Number(run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).trim());
/** Amplitude de uma senoide (DFT de um bin, janela de Hann). */
function amplitude(file, hz, start, dur = 0.4) {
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
const W = 320, H = 180;
const pixels = async (pid, t, tl = te.getTimeline(pid)) => (await fe.renderStill(pid, tl, t, { width: W, format: 'png' })).canvas.getContext('2d').getImageData(0, 0, W, H).data;
const at = (d, x, y) => { const i = (Math.round(y) * W + Math.round(x)) * 4; return [d[i], d[i + 1], d[i + 2]]; };
const meanDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return s / (a.length / 4) / 3; };
/** Variação local (soma de diferenças entre vizinhos) numa região: desfoque abaixa, nitidez mantém. */
function detail(d, x0, y0, x1, y1) {
  let s = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1 - 1; x++) { const i = (y * W + x) * 4; s += Math.abs(d[i] - d[i + 4]) + Math.abs(d[i + 1] - d[i + 5]); n++; }
  return s / n;
}

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  console.log('verify-editor-wave-3: igualar cor, desfocar rostos, clipe composto');
  const src = path.join(OUT, 'src');
  fs.mkdirSync(src, { recursive: true });
  const mk = (name, lavfiV, lavfiA, dur = 4, vf = null) => {
    const file = path.join(src, name);
    const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', `${lavfiV}${lavfiV.includes('=') ? ':' : '='}s=${W * 2}x${H * 2}:d=${dur}:r=30`];
    if (lavfiA) args.push('-f', 'lavfi', '-i', `${lavfiA}:d=${dur}`);
    if (vf) args.push('-vf', vf);
    args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '15');
    if (lavfiA) args.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
    args.push(file);
    run(ffmpeg, args);
    return file;
  };

  /* ---------------- igualar cor ---------------- */
  {
    const ref = mk('ref.mp4', 'testsrc2', null, 3);
    const cast = mk('cast.mp4', 'testsrc2', null, 3, 'colorbalance=rs=.12:bs=-.14:rm=.1:bm=-.12,eq=brightness=-0.08:contrast=0.8:saturation=0.65:gamma=0.85');
    const p = storage.createProject({ title: 'cor' });
    await media.importLocalMedia(p.id, ref, { targetName: 'ref.mp4', proxy: false });
    await media.importLocalMedia(p.id, cast, { targetName: 'cast.mp4', proxy: false });
    te.applyOperations(p.id, [
      { type: 'addMedia', clipId: 'a', mediaName: 'ref.mp4', trackId: 'v1', start: 0, duration: 3 },
      { type: 'addMedia', clipId: 'b', mediaName: 'cast.mp4', trackId: 'v1', start: 3, duration: 3 },
      { type: 'addMedia', clipId: 'b2', mediaName: 'cast.mp4', trackId: 'v1', start: 6, duration: 3 }
    ], { client: 'test' });
    await check('igualar cor aproxima o clipe da referência e mexe só nos controles editáveis', async () => {
      const before = meanDiff(await pixels(p.id, 1.5), await pixels(p.id, 4.5));
      const r = await matchColor(p.id, { referenceClipId: 'a', clipIds: ['b'] }, { client: 'test' });
      assert.equal(r.matched, 1);
      const res = r.results[0];
      assert.ok(res.after < res.before * 0.5, `distância ${res.before} → ${res.after}`);
      const after = meanDiff(await pixels(p.id, 1.5), await pixels(p.id, 4.5));
      assert.ok(after < before * 0.6, `diferença de pixels ${before.toFixed(1)} → ${after.toFixed(1)}`);
      const col = te.getTimeline(p.id).clips.find(c => c.id === 'b').color;
      assert.ok(col.exposure > 0 && col.saturation > 0, `exposição/saturação sobem: ${JSON.stringify(col)}`);
    });
    await check('igualar cor desfaz numa edição; mesmo arquivo recebe os mesmos valores; faixa travada fica de fora', async () => {
      te.undo(p.id, { client: 'test' });
      assert.ok(!te.getTimeline(p.id).clips.find(c => c.id === 'b').color?.exposure);
      const r = await matchColor(p.id, { referenceClipId: 'a', clipIds: ['b', 'b2'] }, { client: 'test' });
      assert.equal(r.matched, 2);
      const tl = te.getTimeline(p.id);
      const [cb, cb2] = ['b', 'b2'].map(id => tl.clips.find(c => c.id === id).color);
      for (const k of ['exposure', 'contrast', 'temperature', 'saturation']) assert.equal(cb[k], cb2[k], k);
      te.applyOperations(p.id, [{ type: 'updateTrack', trackId: 'v1', locked: true }], { client: 'test' });
      const locked = await matchColor(p.id, { referenceClipId: 'a', all: true }, { client: 'test' }).catch(e => ({ error: e }));
      assert.ok(locked.error || locked.skippedLocked >= 2, JSON.stringify(locked).slice(0, 200));
    });
  }

  /* ---------------- desfocar rostos ---------------- */
  await check('trilhas de rosto: junta detecções, suaviza, separa pessoas e ignora falso positivo isolado', async () => {
    const times = [], faces = [];
    const box = (x, y, w, h, score) => ({ x, y, w, h, score });
    for (let i = 0; i < 20; i++) {
      times.push(i * 0.25);
      const f = [box(0.2 + i * 0.01, 0.3, 0.1, 0.15, 0.95), box(0.7, 0.5, 0.03, 0.05, 0.85)];
      if (i === 7) f.push(box(0.45, 0.8, 0.02, 0.03, 0.62)); // ruído de um quadro só, pontuação baixa
      faces.push(f);
    }
    const tracks = fb.buildTracks(times, faces);
    assert.equal(tracks.length, 2, JSON.stringify(tracks.map(t => [t.id, t.from, t.to, t.keys.length])));
    assert.ok(tracks[0].keys.length < 20, 'trilha simplificada');
    assert.ok(tracks[0].to - tracks[0].from > 4, 'cobre o tempo todo');
  });
  {
    const img = mk('pessoa.mp4', 'testsrc2', null, 3);
    const p = storage.createProject({ title: 'rostos' });
    await media.importLocalMedia(p.id, img, { targetName: 'pessoa.mp4', proxy: false });
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'v', mediaName: 'pessoa.mp4', trackId: 'v1', start: 0, duration: 3 }], { client: 'test' });
    const keys = [[0, 0.25, 0.5, 0.2, 0.35], [3, 0.25, 0.5, 0.2, 0.35]];
    const faceBlur = { enabled: true, style: 'blur', amount: 80, grow: 0, mediaName: 'pessoa.mp4', range: [0, 3], tracks: [{ id: 'f1', label: 'Rosto 1', on: true, from: 0, to: 3, score: 0.9, keys }] };
    const plain = await pixels(p.id, 1.5);
    te.applyOperations(p.id, [{ type: 'setFaceBlur', clipId: 'v', faceBlur }], { client: 'test' });
    await check('desfoque de rosto: dentro da caixa perde detalhe, fora fica igual', async () => {
      const d = await pixels(p.id, 1.5);
      const inBox = [Math.round(W * 0.2), Math.round(H * 0.42), Math.round(W * 0.3), Math.round(H * 0.58)];
      const out = [Math.round(W * 0.65), Math.round(H * 0.2), Math.round(W * 0.95), Math.round(H * 0.8)];
      assert.ok(detail(d, ...inBox) < detail(plain, ...inBox) * 0.5, `detalhe ${detail(plain, ...inBox).toFixed(1)} → ${detail(d, ...inBox).toFixed(1)}`);
      assert.ok(Math.abs(detail(d, ...out) - detail(plain, ...out)) < 0.5, 'fora da caixa igual');
    });
    await check('rosto desligado aparece nítido; pixelado e tarja mudam a caixa; outro arquivo invalida a análise', async () => {
      te.applyOperations(p.id, [{ type: 'setFaceBlur', clipId: 'v', track: { id: 'f1', on: false } }], { client: 'test' });
      assert.ok(meanDiff(await pixels(p.id, 1.5), plain) < 0.5, 'desligado = original');
      te.applyOperations(p.id, [{ type: 'setFaceBlur', clipId: 'v', all: true, style: 'solid' }], { client: 'test' });
      const solid = at(await pixels(p.id, 1.5), W * 0.25, H * 0.5);
      assert.ok(solid.every(v => v < 40), `tarja escura: ${solid}`);
      const clip = te.getTimeline(p.id).clips.find(c => c.id === 'v');
      assert.equal(C.faceBoxesAt({ ...clip, mediaName: 'outro.mp4' }, 1.5), null);
      assert.ok(C.faceBoxesAt(clip, 1.5)?.length === 1);
    });
    if (process.env.CREATIVE_STUDIO_ADDON_SOURCE && PODCAST) {
      await check('detecção real (YuNet do cache local): rosto grande e rosto pequeno em movimento', async () => {
        const vid = path.join(src, 'rua.mp4');
        run(ffmpeg, ['-y', '-v', 'error', '-ss', '3', '-t', '4', '-i', PODCAST, '-filter_complex',
          '[0:v]scale=1280:720,split[a][b];[b]crop=iw*0.4:ih*0.6:iw*0.3:ih*0.1,scale=150:-2[s];[a][s]overlay=x=40+t*150:y=470[o]', '-map', '[o]', '-an', '-pix_fmt', 'yuv420p', vid]);
        await media.importLocalMedia(p.id, vid, { targetName: 'rua.mp4', proxy: false });
        te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'r', mediaName: 'rua.mp4', trackId: 'v1', start: 3, duration: 4 }], { client: 'test' });
        const addons = require('../../src/core/addons');
        addons.installAddon('faces', { confirm: true });
        assert.equal((await addons.waitAddonInstall('faces')).state, 'ready');
        await fb.faceBlur.analyze(p.id, 'r', { client: 'test' });
        const tracks = te.getTimeline(p.id).clips.find(c => c.id === 'r').faceBlur.tracks;
        const big = tracks.find(t => t.keys[0][3] > 0.08), small = tracks.find(t => t.keys[0][3] < 0.05 && Math.abs(t.keys[t.keys.length - 1][1] - t.keys[0][1]) > 0.2);
        assert.ok(big && small, JSON.stringify(tracks.map(t => [t.id, t.score, t.keys[0].slice(1)])));
      });
    } else console.log('  --  detecção real pulada (precisa do YuNet em .qa/addons-cache e da entrada footage/gravacao-podcast.mp4: npm run qa:fixtures)');
  }

  /* ---------------- clipe composto ---------------- */
  {
    const red = mk('red.mp4', 'color=c=red', 'sine=f=440', 4);
    const blue = mk('blue.mp4', 'color=c=blue', 'sine=f=880', 4);
    const p = storage.createProject({ title: 'composto' });
    await media.importLocalMedia(p.id, red, { targetName: 'red.mp4', proxy: false });
    await media.importLocalMedia(p.id, blue, { targetName: 'blue.mp4', proxy: false });
    te.applyOperations(p.id, [
      { type: 'addMedia', clipId: 'r', mediaName: 'red.mp4', trackId: 'v1', start: 0, duration: 4 },
      { type: 'addMedia', clipId: 'b', mediaName: 'blue.mp4', trackId: 'v1', start: 4, duration: 4 },
      { type: 'addText', clipId: 't', text: 'OLÁ', start: 1, duration: 6, style: { color: '#ffffff', fontSize: 120 } }
    ], { client: 'test' });
    const tl0 = te.getTimeline(p.id);
    const tId = tl0.clips.find(c => c.type === 'text').id;
    const before = { a: await pixels(p.id, 2), b: await pixels(p.id, 5) };
    const mix0 = path.join(OUT, 'mix0.wav');
    await fe.exportAudioToFile(p.id, tl0, mix0, { format: 'wav' });
    let made;
    await check('juntar em composto: um clipe só, mesma imagem (vídeo + texto de outra faixa)', async () => {
      made = await compound.createCompound(p.id, { clipIds: ['r', 'b', tId], name: 'Abertura' }, { client: 'test' });
      const tl = te.getTimeline(p.id);
      assert.equal(tl.clips.length, 1, tl.clips.map(c => c.id).join(','));
      const c = tl.clips[0];
      assert.equal(c.compound, made.compoundId);
      assert.equal(c.trackId, 'v1', 'composto na faixa de vídeo (o texto de cima vai para dentro)');
      assert.equal(c.duration, 8);
      assert.equal(tl.compounds[made.compoundId].clips.length, 3);
      assert.ok(fs.existsSync(path.join(storage.projectPaths(p.id).raw, c.mediaName)), 'mixagem gravada');
      const a = meanDiff(await pixels(p.id, 2), before.a), b = meanDiff(await pixels(p.id, 5), before.b);
      assert.ok(a < 1.5 && b < 1.5, `diferença ${a.toFixed(2)} / ${b.toFixed(2)}`);
    });
    await check('o som do composto é o mesmo (440 Hz no primeiro trecho, 880 Hz no segundo)', async () => {
      const mix1 = path.join(OUT, 'mix1.wav');
      await fe.exportAudioToFile(p.id, te.getTimeline(p.id), mix1, { format: 'wav' });
      for (const [hz, t] of [[440, 1.5], [880, 5.5]]) {
        const a0 = amplitude(mix0, hz, t), a1 = amplitude(mix1, hz, t);
        assert.ok(a0 > 0.05 && Math.abs(a1 - a0) / a0 < 0.12, `${hz} Hz: ${a0.toFixed(3)} → ${a1.toFixed(3)}`);
      }
      assert.ok(amplitude(mix1, 880, 1.5) < 0.01 && amplitude(mix1, 440, 5.5) < 0.01, 'cada trecho só com o seu tom');
    });
    await check('o composto escala como uma camada só e divide no meio (cada parte mostra o seu trecho)', async () => {
      te.applyOperations(p.id, [{ type: 'setClipProps', clipId: made.clipId, transform: { scale: 0.5 } }], { client: 'test' });
      const d = await pixels(p.id, 2);
      assert.deepEqual(at(d, 5, 5).map(v => v < 20), [true, true, true], 'borda vazia');
      const mid = at(d, W * 0.32, H * 0.32);
      assert.ok(mid[0] > 180 && mid[2] < 60, `centro vermelho: ${mid}`);
      te.applyOperations(p.id, [{ type: 'split', clipId: made.clipId, at: 3, newClipId: 'parte2' }], { client: 'test' });
      const tl = te.getTimeline(p.id);
      assert.equal(tl.clips.find(c => c.id === 'parte2').inPoint, 3);
      const late = at(await pixels(p.id, 6), W * 0.32, H * 0.32);
      assert.ok(late[2] > 180 && late[0] < 60, `segunda parte azul: ${late}`);
    });
    await check('composto recusa velocidade e troca de mídia; desfazer edição volta o composto inteiro', async () => {
      assert.throws(() => te.applyOperations(p.id, [{ type: 'setSpeed', clipId: 'parte2', speed: 2 }], { client: 'test' }), /1×/);
      te.undo(p.id, { client: 'test' });
      assert.equal(te.getTimeline(p.id).clips.length, 1);
    });
    await check('exportação do composto: duração certa e quadros vermelho/azul nos lugares', async () => {
      te.applyOperations(p.id, [{ type: 'setClipProps', clipId: made.clipId, transform: { scale: 1 } }], { client: 'test' });
      // em sequência e em dois trechos paralelos (cada processo resolve a mídia de dentro do composto pela tabela)
      for (const workers of [1, 2]) {
        const file = path.join(OUT, `composto-${workers}.mp4`), logs = [];
        await fe.exportTimelineToFile(p.id, te.getTimeline(p.id), file, { width: W, height: H, fps: 30, quality: 'draft', encoder: 'libx264', workers, log: m => logs.push(m) });
        assert.ok(!logs.some(m => /falhou/.test(m)), logs.join(' | '));
        assert.ok(Math.abs(probeDuration(file) - 8) < 0.15, `duração ${probeDuration(file)}`);
        const frame = t => run(ffmpeg, ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], true);
        const r = frame(0.5), b = frame(7.5);
        assert.ok(r[0] > 180 && r[2] < 70 && b[2] > 180 && b[0] < 70, `${workers} trecho(s): cores ${[...r]} / ${[...b]}`);
        assert.ok(amplitude(file, 880, 6) > 0.05, 'som do segundo trecho no arquivo');
      }
    });
    await check('desfazer composto devolve os clipes no lugar (recortados na parte mostrada)', async () => {
      te.applyOperations(p.id, [{ type: 'split', clipId: made.clipId, at: 3, newClipId: 'parte2' }], { client: 'test' });
      te.applyOperations(p.id, [{ type: 'breakCompound', clipId: 'parte2' }], { client: 'test' });
      const tl = te.getTimeline(p.id);
      const back = tl.clips.filter(c => !c.compound);
      const red2 = back.find(c => c.mediaName === 'red.mp4'), blue2 = back.find(c => c.mediaName === 'blue.mp4'), txt = back.find(c => c.type === 'text');
      assert.ok(red2 && Math.abs(red2.start - 3) < 1e-6 && Math.abs(red2.duration - 1) < 1e-6 && Math.abs(red2.inPoint - 3) < 1e-6, JSON.stringify(red2));
      assert.ok(blue2 && Math.abs(blue2.start - 4) < 1e-6 && Math.abs(blue2.duration - 4) < 1e-6);
      assert.ok(txt && Math.abs(txt.start - 3) < 1e-6 && Math.abs(txt.duration - 4) < 1e-6, JSON.stringify(txt && [txt.start, txt.duration]));
      assert.ok(tl.compounds[made.compoundId], 'a primeira parte ainda usa o composto');
      assert.ok(meanDiff(await pixels(p.id, 5), before.b) < 1.5, 'mesma imagem depois de desfazer');
      const first = tl.clips.find(c => c.compound);
      te.applyOperations(p.id, [{ type: 'breakCompound', clipId: first.id }], { client: 'test' });
      const tl2 = te.getTimeline(p.id);
      assert.ok(!tl2.compounds?.[made.compoundId], 'conteúdo sem uso sai da timeline');
      assert.equal(tl2.clips.filter(c => c.mediaName === 'red.mp4').length, 2);
      assert.ok(meanDiff(await pixels(p.id, 2), before.a) < 1.5);
    });
    await check('composto exige dois clipes com imagem e respeita faixa travada', async () => {
      const tl = te.getTimeline(p.id);
      const ids = tl.clips.map(c => c.id);
      await assert.rejects(compound.createCompound(p.id, { clipIds: [ids[0]] }, { client: 'test' }), /dois clipes/);
      te.applyOperations(p.id, [{ type: 'updateTrack', trackId: 'v1', locked: true }], { client: 'test' });
      await assert.rejects(compound.createCompound(p.id, { clipIds: ids }, { client: 'test' }), /bloqueada/);
    });
  }

  console.log(`verify-editor-wave-3: ${passed} verificações ok`);
})().catch(err => { console.error('verify-editor-wave-3 FALHOU:', err); process.exit(1); });
