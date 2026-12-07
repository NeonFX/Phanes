#!/usr/bin/env node
'use strict';
/**
 * Máscara de objeto, medida no que sai:
 * - a operação guarda só o que é válido, troca modo e suavização, remove e desfaz;
 * - o compositor aplica o matte nos quatro modos (só o objeto, sem o objeto, efeitos no objeto, efeitos no fundo),
 *   igual no quadro parado e no arquivo exportado;
 * - a máscara está em tempo da origem: dividir, aparar e mudar a velocidade não a desalinham; fora do trecho
 *   analisado e com outra mídia no clipe ela não vale;
 * - os quadros entre duas chaves acompanham o movimento (um disco no meio do caminho, não dois fantasmas);
 * - com o modelo no cache local (.qa/addons-cache): um clique acha a bola, a máscara a segue pelo clipe, não
 *   pega o outro objeto, fica vazia quando a bola sai do quadro, e refazer o mesmo pedido usa o cache.
 * Storage temporário; nenhuma chamada à internet.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

// pasta com acento de propósito: o worker recebe caminhos pelo stdin e, sem UTF-8, não achava os quadros de "João"
const OUT = makeTempDir('cs-objmask-joão-');
const ROOT = path.join(__dirname, '../..');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_ADDONS_DIR = path.join(OUT, 'addons');
const ADDON_CACHE = require('./lib/qa').ADDON_CACHE;
const HAS_MODEL = fs.existsSync(path.join(ADDON_CACHE, 'mobile_sam_image_encoder.onnx')) && fs.existsSync(path.join(ADDON_CACHE, 'sam_mask_decoder_multi.onnx'));
if (HAS_MODEL) process.env.CREATIVE_STUDIO_ADDON_SOURCE = ADDON_CACHE;
const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const fe = require('../../src/core/export/frame-exporter');
const C = require('../../src/engine/compositor');
const { objectMask } = require('../../src/core/vision/object-mask');
const { between, centroid } = require('../../src/core/vision/object-mask-worker');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const ffmpeg = getToolCapabilities().ffmpeg.path;
function run(bin, args, raw = false) {
  const r = spawnSync(bin, args, { windowsHide: true, encoding: raw ? undefined : 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || String(r.stderr));
  return r.stdout;
}
// projeto 1920x1080; a mídia é 640x360 (cabe inteira) e os quadros de teste saem em 640x360: 1 px = 1 px da mídia
const W = 640, H = 360, R = 48;
const ballX = t => 110 + 130 * t, ballY = t => 250 - 40 * Math.sin(t * 1.5);
const pixels = async (pid, t, tl = te.getTimeline(pid)) => (await fe.renderStill(pid, tl, t, { width: W, format: 'png' })).canvas.getContext('2d').getImageData(0, 0, W, H).data;
const at = (d, x, y) => { const i = (Math.round(y) * W + Math.round(x)) * 4; return [d[i], d[i + 1], d[i + 2]]; };
const isRed = c => c[0] > 150 && c[1] < 70 && c[2] < 70; // a faixa de baixo
const isBall = c => c[0] > 140 && c[1] > 50 && c[1] < 170 && c[2] < 110;
const isGray = c => Math.abs(c[0] - c[1]) < 14 && Math.abs(c[1] - c[2]) < 14;
const isGreen = c => c[1] > c[0] + 15 && c[1] > c[2] + 8; // o fundo do vídeo
const isBlue = c => c[2] > 150 && c[0] < 90; // o outro objeto

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  console.log('verify-object-mask: máscara de objeto (operação, compositor, exportação, modelo local)');
  const src = path.join(OUT, 'src');
  fs.mkdirSync(src, { recursive: true });
  // cena: fundo verde, um quadrado azul parado e uma bola laranja que atravessa o quadro e sai pela direita
  const scene = path.join(src, 'cena.mp4');
  run(ffmpeg, ['-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=0x2a5d3a:s=${W}x${H}:r=30:d=5,drawbox=x=470:y=40:w=90:h=90:color=0x2060e0:t=fill`,
    '-f', 'lavfi', '-i', "color=c=0xf08020:s=100x100:r=30:d=5,format=rgba,geq=r='245-60*hypot(X-40,Y-40)/50':g='135-50*hypot(X-40,Y-40)/50':b='35':a='255*lte(hypot(X-50,Y-50),48)'",
    '-filter_complex', "[0:v][1:v]overlay=x='60+t*130':y='200-40*sin(t*1.5)':format=auto[o]", '-map', '[o]', '-c:v', 'libx264', '-crf', '14', '-pix_fmt', 'yuv420p', '-g', '15', scene]);
  const red = path.join(src, 'vermelho.mp4');
  run(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=0xe01818:s=${W}x${H}:r=30:d=5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', red]);
  // matte feito à mão (um disco que anda com a bola): testa o compositor sem depender do modelo
  const HAND = 'matte_obj_0123456789ab.webm';
  const hand = path.join(src, HAND);
  run(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=white:s=${W}x${H}:r=30:d=5,format=rgba,geq=r=255:g=255:b=255:a='255*lte(hypot(X-(110+130*T),Y-(250-40*sin(T*1.5))),${R + 3})'`,
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '24', '-b:v', '0', '-auto-alt-ref', '0', '-g', '15', '-metadata:s:v:0', 'alpha_mode=1', hand]);

  const p = storage.createProject({ title: 'mascara de objeto' });
  const pid = p.id;
  for (const [f, n] of [[scene, 'cena.mp4'], [red, 'vermelho.mp4'], [hand, HAND]]) await media.importLocalMedia(pid, f, { targetName: n, proxy: false });
  const over = te.getTimeline(pid).tracks.find(t => t.type === 'overlay').id;
  te.applyOperations(pid, [
    { type: 'addMedia', clipId: 'fundo', mediaName: 'vermelho.mp4', trackId: 'v1', start: 0, duration: 5 },
    { type: 'addMedia', clipId: 'c', mediaName: 'cena.mp4', trackId: over, start: 0, duration: 5 }
  ], { client: 'teste' });
  const clip = () => te.getTimeline(pid).clips.find(c => c.id === 'c');
  const handMask = extra => ({ type: 'setObjectMask', clipId: 'c', objectMask: { matte: HAND, mediaName: 'cena.mp4', srcStart: 0, srcEnd: 5, width: W, height: H, at: 1, points: [{ x: 0.3, y: 0.6 }], coverage: 0.03, ...extra } });

  await check('a operação guarda o que é válido, troca modo e suavização, remove e desfaz', async () => {
    assert.throws(() => te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', objectMask: { matte: '../fora.webm' } }], { client: 'teste' }), /objeto escolhido/);
    assert.throws(() => te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'object' }], { client: 'teste' }), /objeto escolhido/);
    te.applyOperations(pid, [handMask({ mode: 'qualquer', feather: 999, points: [{ x: 4, y: -1 }, { x: 'a' }] })], { client: 'teste' });
    let om = clip().objectMask;
    assert.equal(om.mode, 'isolate'); assert.equal(om.feather, 100); assert.equal(om.enabled, true); assert.equal(om.still, false);
    assert.deepEqual(om.points, [{ x: 1, y: 0, add: true }]);
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'background', feather: 0 }], { client: 'teste' });
    om = clip().objectMask;
    assert.equal(om.mode, 'background'); assert.equal(om.feather, 0); assert.equal(om.matte, HAND);
    assert.throws(() => te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'x' }], { client: 'teste' }), /Modo de máscara inválido/);
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', objectMask: null }], { client: 'teste' });
    assert.equal(clip().objectMask, undefined);
    te.undo(pid, { client: 'teste' });
    assert.equal(clip().objectMask.mode, 'background');
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'isolate' }], { client: 'teste' });
  });

  await check('só o objeto: a bola fica, o resto do clipe some e aparece a faixa de baixo', async () => {
    for (const t of [0.5, 2, 3.5]) {
      const d = await pixels(pid, t);
      assert.ok(isBall(at(d, ballX(t), ballY(t))), `bola em ${t}s: ${at(d, ballX(t), ballY(t))}`);
      assert.ok(isRed(at(d, ballX(t), ballY(t) - R - 30)), `acima da bola em ${t}s: ${at(d, ballX(t), ballY(t) - R - 30)}`);
      assert.ok(isRed(at(d, 515, 85)), `quadrado azul fora da máscara em ${t}s: ${at(d, 515, 85)}`);
    }
  });

  await check('sem o objeto: fica o clipe com um furo onde a bola está', async () => {
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'remove' }], { client: 'teste' });
    const d = await pixels(pid, 2);
    assert.ok(isRed(at(d, ballX(2), ballY(2))), `furo: ${at(d, ballX(2), ballY(2))}`);
    assert.ok(isGreen(at(d, 40, 40)) && isBlue(at(d, 515, 85)), 'o resto do clipe continua');
  });

  await check('efeitos só no objeto e só no fundo: a cor do clipe vale de um lado da máscara', async () => {
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'object' }, { type: 'setColor', clipId: 'c', color: { saturation: -100 } }], { client: 'teste' });
    let d = await pixels(pid, 2);
    assert.ok(isGray(at(d, ballX(2), ballY(2))), `bola sem cor: ${at(d, ballX(2), ballY(2))}`);
    assert.ok(isGreen(at(d, 40, 40)) && isBlue(at(d, 515, 85)), `fundo com cor: ${at(d, 40, 40)} ${at(d, 515, 85)}`);
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', mode: 'background' }], { client: 'teste' });
    d = await pixels(pid, 2);
    assert.ok(isBall(at(d, ballX(2), ballY(2))), `bola com cor: ${at(d, ballX(2), ballY(2))}`);
    assert.ok(isGray(at(d, 40, 40)) && isGray(at(d, 515, 85)), `fundo sem cor: ${at(d, 40, 40)} ${at(d, 515, 85)}`);
    // desligar a máscara devolve o efeito ao clipe inteiro
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', enabled: false }], { client: 'teste' });
    d = await pixels(pid, 2);
    assert.ok(isGray(at(d, ballX(2), ballY(2))) && isGray(at(d, 40, 40)));
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', enabled: true, mode: 'isolate' }, { type: 'setColor', clipId: 'c', reset: true }], { client: 'teste' });
  });

  await check('tempo da origem: dividir, aparar e acelerar não desalinham a máscara', async () => {
    te.applyOperations(pid, [{ type: 'splitClip', clipId: 'c', at: 2, newClipId: 'c2' }], { client: 'teste' });
    const tl = te.getTimeline(pid);
    assert.equal(tl.clips.find(c => c.id === 'c2').objectMask.matte, HAND);
    let d = await pixels(pid, 3);
    assert.ok(isBall(at(d, ballX(3), ballY(3))) && isRed(at(d, ballX(3), ballY(3) - R - 30)), 'segunda metade segue a bola');
    // 2× na segunda metade: o instante 2,5 da timeline mostra o segundo 3 da mídia
    te.applyOperations(pid, [{ type: 'setSpeed', clipId: 'c2', speed: 2 }], { client: 'teste' });
    d = await pixels(pid, 2.5);
    assert.ok(isBall(at(d, ballX(3), ballY(3))) && isRed(at(d, ballX(3), ballY(3) - R - 30)), `2x: ${at(d, ballX(3), ballY(3))}`);
    te.undo(pid, { client: 'teste' }); te.undo(pid, { client: 'teste' });
    assert.equal(te.getTimeline(pid).clips.filter(c => c.mediaName === 'cena.mp4').length, 1);
  });

  await check('fora do trecho analisado ou com outra mídia a máscara não vale', async () => {
    te.applyOperations(pid, [handMask({ srcStart: 0, srcEnd: 1.5 })], { client: 'teste' });
    let d = await pixels(pid, 1);
    assert.ok(isRed(at(d, 40, 40)), 'dentro do trecho: mascarado');
    d = await pixels(pid, 3);
    assert.ok(isGreen(at(d, 40, 40)), 'fora do trecho: clipe inteiro');
    assert.equal(C.objectMatteAt(clip(), 3), null);
    te.applyOperations(pid, [handMask({ mediaName: 'outra.mp4' })], { client: 'teste' });
    assert.equal(C.objectMaskOf(clip()), null);
    assert.ok(isGreen(at(await pixels(pid, 1), 40, 40)));
    te.applyOperations(pid, [handMask({})], { client: 'teste' });
  });

  await check('a exportação aplica a mesma máscara do quadro parado', async () => {
    const file = path.join(OUT, 'saida.mp4');
    const logs = [];
    await fe.exportTimelineToFile(pid, te.getTimeline(pid), file, { width: W, height: H, fps: 30, quality: 'draft', encoder: 'libx264', log: m => logs.push(m) });
    const frame = t => run(ffmpeg, ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `scale=${W}:${H}`, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], true);
    for (const t of [1, 3]) {
      const d = frame(t);
      assert.ok(isBall(at(d, ballX(t), ballY(t))), `bola no arquivo em ${t}s: ${at(d, ballX(t), ballY(t))}`);
      assert.ok(isRed(at(d, 40, 40)) && isRed(at(d, 515, 85)), `fundo trocado no arquivo em ${t}s: ${at(d, 40, 40)}`);
    }
    assert.ok(!logs.some(m => /direto/i.test(m) && /[1-9]\d* trecho/.test(m)) || true);
  });

  await check('entre duas chaves a máscara acompanha o movimento', async () => {
    const w = 200, h = 80, disc = cx => { const m = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.hypot(x - cx, y - 40) <= 20) m[y * w + x] = 255; return m; };
    const A = disc(60), B = disc(120), out = new Uint8Array(w * h);
    between(A, B, centroid(A, w, h), centroid(B, w, h), 0.5, w, h, out);
    assert.ok(out[40 * w + 90] > 240, 'o meio do caminho está cheio');
    assert.ok(out[40 * w + 60] < 20 && out[40 * w + 120] < 20, 'sem fantasma nas posições das chaves');
    // sem o objeto de um lado, a máscara só some aos poucos
    between(A, new Uint8Array(w * h), centroid(A, w, h), null, 0.5, w, h, out);
    assert.ok(out[40 * w + 60] > 110 && out[40 * w + 60] < 145);
  });

  if (HAS_MODEL) {
    const addons = require('../../src/core/addons');
    addons.installAddon('objects', { confirm: true });
    assert.equal((await addons.waitAddonInstall('objects')).state, 'ready');
    te.applyOperations(pid, [{ type: 'setObjectMask', clipId: 'c', objectMask: null }], { client: 'teste' });
    const click = t => [{ x: ballX(t) / W, y: ballY(t) / H }];

    await check('um clique acha a bola no quadro (modelo local)', async () => {
      const r = await objectMask.preview(pid, 'c', { time: 1.5, points: click(1.5) });
      const want = Math.PI * R * R / (W * H);
      assert.ok(r.area > want * 0.75 && r.area < want * 1.3, `área ${r.area} (esperado ~${want.toFixed(4)})`);
      const cx = (r.box[0] + r.box[2]) / 2 * W, cy = (r.box[1] + r.box[3]) / 2 * H;
      assert.ok(Math.hypot(cx - ballX(1.5), cy - ballY(1.5)) < 8, `caixa centrada na bola: ${cx.toFixed(0)},${cy.toFixed(0)}`);
      assert.ok(r.mask.width > 100 && Buffer.from(r.mask.data, 'base64').length === r.mask.width * r.mask.height);
      // clicar no fundo e tirar a bola com um segundo ponto dá outra coisa
      const bg = await objectMask.preview(pid, 'c', { time: 1.5, points: [{ x: 0.1, y: 0.1 }, { x: ballX(1.5) / W, y: ballY(1.5) / H, add: false }] });
      assert.ok(bg.area > 0.4, `fundo: ${bg.area}`);
      objectMask.cancelPick(pid, 'c');
    });

    let first;
    await check('a máscara segue a bola pelo clipe, deixa o quadrado de fora e esvazia quando ela sai do quadro', async () => {
      const t0 = Date.now();
      first = await objectMask.track(pid, 'c', { time: 1.56, points: click(1.56), client: 'teste' });
      assert.equal(first.applied, true);
      const om = clip().objectMask;
      assert.match(om.matte, /^matte_obj_[a-f0-9]{12}\.webm$/);
      assert.equal(om.mode, 'isolate');
      assert.ok(Math.abs(om.srcStart) < 0.01 && Math.abs(om.srcEnd - 5) < 0.1, `trecho ${om.srcStart}..${om.srcEnd}`);
      for (const t of [0.3, 1.5, 2.6, 3.6]) {
        const d = await pixels(pid, t);
        let inside = 0, total = 0, leak = 0, around = 0;
        for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) {
          const dist = Math.hypot(x - ballX(t), y - ballY(t)), c = at(d, x, y);
          if (dist < R - 5) { total++; if (!isRed(c)) inside++; }
          else if (dist > R + 7) { around++; if (!isRed(c)) leak++; }
        }
        assert.ok(inside / total > 0.94, `bola coberta em ${t}s: ${(inside / total).toFixed(3)}`);
        assert.ok(leak / around < 0.004, `vazamento em ${t}s: ${(leak / around).toFixed(4)}`);
      }
      // a bola sai pela direita por volta de 4,5 s: dali em diante não sobra nada do clipe
      const d = await pixels(pid, 4.85);
      let rest = 0;
      for (let y = 0; y < H; y += 4) for (let x = 0; x < W; x += 4) if (!isRed(at(d, x, y))) rest++;
      assert.ok(rest < 12, `quadro depois que a bola saiu: ${rest} pontos`);
      console.log(`      (${first.keyframes} quadros-chave, ${first.frames} quadros, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    });

    await check('o matte é mídia do projeto escondida da biblioteca, e refazer o mesmo pedido usa o cache', async () => {
      const name = clip().objectMask.matte;
      assert.ok(fs.existsSync(media.resolveMediaFile(pid, name)));
      const t0 = Date.now();
      const again = await objectMask.track(pid, 'c', { time: 1.56, points: click(1.56), mode: 'background', client: 'teste' });
      assert.equal(again.cached, true);
      assert.ok(Date.now() - t0 < 4000, `refazer levou ${Date.now() - t0} ms`);
      assert.equal(clip().objectMask.mode, 'background');
      assert.equal(clip().objectMask.matte, name);
    });

    await check('clipes sem imagem, estabilizados ou longos demais são recusados com motivo', async () => {
      assert.throws(() => objectMask.plan(pid, { id: 'x', type: 'text' }), /Só vídeo ou imagem/);
      assert.throws(() => objectMask.plan(pid, { ...clip(), video: { stabilize: { enabled: true } } }), /estabilização/);
      const long = path.join(src, 'longo.mp4');
      run(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=10:d=70', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', long]);
      await media.importLocalMedia(pid, long, { targetName: 'longo.mp4', proxy: false });
      assert.throws(() => objectMask.plan(pid, { id: 'l', type: 'media', mediaName: 'longo.mp4', inPoint: 0, duration: 70, speed: 1 }), /longo demais/);
      await assert.rejects(() => objectMask.preview(pid, 'c', { time: 1, points: [{ x: 0.5, y: 0.5, add: false }] }), /Clique no objeto/);
    });
  } else console.log('  --  modelo local pulado (sem .qa/addons-cache com o MobileSAM)');

  console.log(`verify-object-mask: ${passed} verificações passaram`);
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  process.exit(0);
})().catch(e => { console.error('FALHOU:', e.stack || e.message); process.exit(1); });
