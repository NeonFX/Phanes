#!/usr/bin/env node
'use strict';
/**
 * Importar Lottie como clipe com transparência, medido nos quadros.
 * Usa uma animação feita aqui: um círculo vermelho que anda da esquerda para a direita em 2 s, fundo transparente.
 * - o vídeo gerado tem alfa de verdade (fora do círculo é transparente), o círculo está onde deveria em cada
 *   instante, e o quadro é ampliado para ~1080 px;
 * - importar pelo caminho comum de mídia cria a mídia -lottie-<hash>.webm sem proxy, e reimportar não duplica;
 * - sobre outro clipe na timeline, o quadro composto mostra o fundo em volta e o círculo por cima;
 * - com repetir em loop, o clipe estica além da mídia e a animação recomeça (quadro e vídeo exportado);
 * - .lottie (zip) abre igual; .json que não é Lottie e animação longa demais são recusados com mensagem clara.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lottie-qa-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const lottie = require(path.join(ROOT, 'src/core/media/lottie-import'));
const { createCanvas } = require(path.join(ROOT, 'node_modules/@napi-rs/canvas'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || 'valor'}: ${a} ≈ ${b}`);

/** Círculo vermelho de 60 px que vai de x=50 a x=150 (linear) num quadro de 200×200, a 30 qps. */
function animation({ frames = 60 } = {}) {
  const fixed = k => ({ a: 0, k });
  return {
    v: '5.7.0', fr: 30, ip: 0, op: frames, w: 200, h: 200, nm: 'bolinha', ddd: 0, assets: [],
    layers: [{
      ddd: 0, ind: 1, ty: 4, nm: 'círculo', sr: 1, ao: 0, ip: 0, op: frames, st: 0, bm: 0,
      ks: {
        o: fixed(100), r: fixed(0), a: fixed([0, 0, 0]), s: fixed([100, 100, 100]),
        p: { a: 1, k: [{ t: 0, s: [50, 100, 0], e: [150, 100, 0], i: { x: [1], y: [1] }, o: { x: [0], y: [0] } }, { t: frames, s: [150, 100, 0] }] }
      },
      shapes: [{ ty: 'gr', it: [
        { ty: 'el', p: fixed([0, 0]), s: fixed([60, 60]) },
        { ty: 'fl', c: fixed([1, 0, 0, 1]), o: fixed(100) },
        { ty: 'tr', p: fixed([0, 0]), a: fixed([0, 0]), s: fixed([100, 100]), r: fixed(0), o: fixed(100) }
      ] }]
    }]
  };
}

/** Zip mínimo (deflate) com as entradas dadas: o formato de um .lottie. */
function zip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content), comp = zlib.deflateRawSync(data), n = Buffer.from(name);
    const crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8); head.writeUInt32LE(crc, 14); head.writeUInt32LE(comp.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(n.length, 26);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(8, 10); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(n.length, 28); cen.writeUInt32LE(offset, 42);
    locals.push(head, n, comp); central.push(cen, n);
    offset += 30 + n.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

(async () => {
  const ffmpeg = getToolCapabilities().ffmpeg.path;
  assert.ok(ffmpeg, 'FFmpeg disponível');
  const json = path.join(OUT, 'Bolinha.json');
  fs.writeFileSync(json, JSON.stringify(animation()));
  /** Quadro do vídeo em RGBA no instante t (decodificado com libvpx, que entende o alfa). */
  const frame = (file, t, w, h) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-c:v', 'libvpx-vp9', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 1 << 26 });
  const px = (buf, w, x, y) => [...buf.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)];
  /** Centro horizontal do que é opaco na linha do meio. */
  const centre = (buf, w, h) => { let s = 0, n = 0; for (let x = 0; x < w; x++) if (buf[((h >> 1) * w + x) * 4 + 3] > 128) { s += x; n++; } return n ? s / n : NaN; };

  await check('o vídeo tem alfa de verdade, o círculo está no lugar certo em cada instante e o quadro é ampliado', async () => {
    const out = path.join(OUT, 'direto.webm');
    const r = await lottie.renderLottie(json, out);
    assert.deepEqual([r.width, r.height, r.fps, r.frames, r.duration], [1080, 1080, 30, 60, 2]);
    const a = frame(out, 0, 200, 200), b = frame(out, 1, 200, 200);
    assert.deepEqual(px(a, 200, 5, 5)[3], 0, 'canto transparente');
    const c = px(a, 200, 50, 100);
    assert.ok(c[0] > 200 && c[1] < 60 && c[2] < 60 && c[3] > 240, `círculo vermelho e opaco: ${c}`);
    near(centre(a, 200, 200), 50, 2, 'começo'); near(centre(b, 200, 200), 100, 3, 'meio (1 s)');
    assert.equal(px(b, 200, 50, 100)[3] < 20, true, 'onde o círculo estava ficou transparente');
  });

  const pid = storage.createProject({ title: 'QA Lottie', format: '16:9', resolution: '1080p', fps: 30 }).id;
  let name;
  await check('importar como mídia: vídeo com transparência, sem proxy; reimportar não duplica', async () => {
    const r = await media.importLocalMedia(pid, json, {});
    name = r.media.name;
    assert.match(name, /^Bolinha-lottie-[a-f0-9]{8}\.webm$/);
    assert.equal(r.media.video, true);
    near(r.media.duration, 2, 0.05, 'duração'); assert.equal(r.media.width, 1080);
    assert.equal(media.needsProxy(media.lookupMediaSync(pid, name)), false, 'mídia com alfa não ganha proxy');
    assert.ok(!fs.existsSync(path.join(storage.projectPaths(pid).raw, 'Bolinha.json')), 'o .json não vira mídia');
    const again = await media.importLocalMedia(pid, json, {});
    assert.equal(again.media.name, name);
    assert.equal(again.lottie.cached, true);
    assert.equal((await media.listMedia(pid)).filter(m => /lottie/.test(m.name)).length, 1);
  });

  await check('na timeline: o fundo aparece em volta e o círculo por cima', async () => {
    const cv = createCanvas(320, 180), g = cv.getContext('2d');
    g.fillStyle = '#0000ff'; g.fillRect(0, 0, 320, 180);
    const bg = path.join(OUT, 'azul.png');
    fs.writeFileSync(bg, cv.toBuffer('image/png'));
    await media.importLocalMedia(pid, bg, { targetName: 'azul.png' });
    const tl = te.getTimeline(pid);
    const overlay = tl.tracks.find(t => t.type === 'overlay').id;
    te.applyOperations(pid, [
      { type: 'addMedia', clipId: 'bg', mediaName: 'azul.png', trackId: 'v1', duration: 2 },
      { type: 'addMedia', clipId: 'lot', mediaName: name, trackId: overlay, duration: 2 }
    ], { client: 'verify' });
    const at = async t => {
      const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), t, { width: 640, format: 'png' });
      const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data, W = canvas.width, H = canvas.height;
      const p = (x, y) => [...d.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)];
      let s = 0, n = 0;
      for (let x = 0; x < W; x++) { const [r, , b] = p(x, H >> 1); if (r > 180 && b < 90) { s += x; n++; } }
      return { corner: p(20, 20), x: n ? s / n / W : NaN, width: n / W };
    };
    const a = await at(0.05), b = await at(1.5);
    assert.ok(a.corner[2] > 200 && a.corner[0] < 60, `fundo azul em volta: ${a.corner}`);
    assert.ok(a.width > 0.05, 'o círculo aparece por cima do fundo');
    assert.ok(b.x > a.x + 0.05, `o círculo andou para a direita: ${a.x.toFixed(3)} → ${b.x.toFixed(3)}`);
  });

  await check('repetir em loop: o clipe estica além da mídia e a animação recomeça, no quadro e no vídeo exportado', async () => {
    assert.throws(() => { te.applyOperations(pid, [{ type: 'trimEdge', clipId: 'lot', edge: 'right', to: 6 }], { client: 'verify' }); if (te.getTimeline(pid).clips.find(c => c.id === 'lot').duration > 2.01) return; throw new Error('limite'); }, /./, 'sem loop a borda não passa do fim da mídia');
    te.applyOperations(pid, [{ type: 'setClip', clipId: 'lot', props: { audio: { loop: true } } }, { type: 'trimEdge', clipId: 'lot', edge: 'right', to: 6 }, { type: 'trimEdge', clipId: 'bg', edge: 'right', to: 6 }], { client: 'verify' });
    near(te.getTimeline(pid).clips.find(c => c.id === 'lot').duration, 6, 0.001, 'duração com loop');
    const xOf = (d, W, H) => { let s = 0, n = 0; for (let x = 0; x < W; x++) { const i = ((H >> 1) * W + x) * 4; if (d[i] > 180 && d[i + 2] < 90) { s += x; n++; } } return n ? s / n / W : NaN; };
    const still = async t => { const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), t, { width: 320, format: 'png' }); return xOf(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height); };
    const a = await still(0.5), b = await still(1.5);
    assert.ok(b > a + 0.05, 'dentro da primeira volta o círculo anda');
    near(await still(2.5), a, 0.01, 'segunda volta, mesmo ponto'); near(await still(5.5), b, 0.01, 'terceira volta');
    const mp4 = path.join(OUT, 'loop.mp4');
    await fe.exportTimelineToFile(pid, te.getTimeline(pid), mp4, { width: 320, height: 180, fps: 30, quality: 'draft', encoder: 'libx264', includeAudio: false });
    const shot = t => xOf(execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', mp4, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 1 << 26 }), 320, 180);
    near(shot(0.5), a, 0.02, 'exportado, primeira volta'); near(shot(4.5), a, 0.02, 'exportado, terceira volta'); near(shot(3.5), b, 0.02, 'exportado, segunda volta');
  });

  await check('.lottie (zip) abre igual; o que não é Lottie e animação longa demais são recusados', async () => {
    const dot = path.join(OUT, 'Pacote.lottie');
    fs.writeFileSync(dot, zip([['manifest.json', JSON.stringify({ version: '1', animations: [{ id: 'anim' }] })], ['animations/anim.json', JSON.stringify(animation())]]));
    const r = await media.importLocalMedia(pid, dot, {});
    assert.match(r.media.name, /^Pacote-lottie-[a-f0-9]{8}\.webm$/);
    near(r.media.duration, 2, 0.05, 'duração');
    const file = path.join(storage.projectPaths(pid).raw, r.media.name);
    near(centre(frame(file, 1, 200, 200), 200, 200), 100, 3, 'mesma animação');
    const other = path.join(OUT, 'config.json');
    fs.writeFileSync(other, JSON.stringify({ name: 'x', version: '1.0.0' }));
    await assert.rejects(media.importLocalMedia(pid, other, {}), /não é uma animação Lottie/);
    const broken = path.join(OUT, 'quebrado.json');
    fs.writeFileSync(broken, '{ isto não é json');
    await assert.rejects(media.importLocalMedia(pid, broken, {}), /não é uma animação Lottie/);
    const long = path.join(OUT, 'longa.json');
    fs.writeFileSync(long, JSON.stringify(animation({ frames: 30 * 90 })));
    await assert.rejects(media.importLocalMedia(pid, long, {}), /longa demais/);
    const notZip = path.join(OUT, 'falso.lottie');
    fs.writeFileSync(notZip, 'nada');
    await assert.rejects(media.importLocalMedia(pid, notZip, {}), /inválido/);
    assert.equal((await media.listMedia(pid)).filter(m => /config|quebrado|longa|falso/.test(m.name)).length, 0, 'nada recusado fica na biblioteca');
  });

  console.log(`verify-lottie-import: ${passed} verificações ok`);
})().catch(err => { console.error('verify-lottie-import FALHOU:', err); process.exit(1); });
