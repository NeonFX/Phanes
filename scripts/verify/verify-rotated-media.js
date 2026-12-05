#!/usr/bin/env node
'use strict';
/**
 * Vídeo girado só nos metadados (celular gravado em pé: quadro deitado 640×360 com giro de 90° no arquivo). O probe
 * grava as dimensões de exibição (em pé) e as do arquivo; itens antigos do índice são sondados de novo UMA vez (ao
 * listar a mídia e antes de exportar) e os clipes antigos da timeline passam a ver a mídia em pé, sem revisão nova.
 * Confere que: a exportação sai em pé e igual à de um arquivo girado de verdade (transpose), em sequência e em
 * trechos, com a janela recortada (regionSpec) liberada para a mídia girada; um quadro avulso (renderStill) num
 * projeto 16:9 sai com as faixas laterais certas; um corte vertical de vídeo em pé (4:3, giro −90°) mede a mídia em
 * pé para o detector e enquadra igual ao arquivo girado de verdade; e o preview no navegador (Edge/Chrome sem
 * interface, o mesmo compositor) recebe as mesmas dimensões e compõe o mesmo quadro, do original e do proxy.
 * Storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-rotated-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fx = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const comp = require(path.join(ROOT, 'src/engine/compositor'));
const vc = require(path.join(ROOT, 'src/core/production/vertical-cuts'));
const depth = require(path.join(ROOT, 'src/core/vision/presenter-depth-service'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const C = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const W = 540, H = 960;
const at = f => path.join(OUT, f);

/** Luma média em blocos (gw×gh) de um quadro RGBA. */
const gray = (rgba, w, h, gw, gh) => {
  const out = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let s = 0, n = 0;
    for (let yy = Math.floor(y * h / gh); yy < Math.floor((y + 1) * h / gh); yy++) for (let xx = Math.floor(x * w / gw); xx < Math.floor((x + 1) * w / gw); xx++) {
      const i = (yy * w + xx) * 4; s += 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]; n++;
    }
    out[y * gw + x] = s / n;
  }
  return out;
};
const mae = (a, b) => { assert.equal(a.length, b.length); let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const psnr = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = a[i + k] - b[i + k]; s += d * d; n++; } return s ? 10 * Math.log10(255 * 255 * n / s) : Infinity; };
/** Deslocamento subpixel de B em relação a A (luma, passos de 1/8 px): a janela recortada caiu no lugar certo? */
const shiftOf = (a, b) => {
  const L = buf => { const o = new Float32Array(W * H); for (let i = 0; i < W * H; i++) o[i] = 0.2126 * buf[i * 4] + 0.7152 * buf[i * 4 + 1] + 0.0722 * buf[i * 4 + 2]; return o; };
  const la = L(a), lb = L(b);
  const err = (dx, dy) => {
    let s = 0, n = 0;
    for (let y = 8; y < H - 8; y += 3) for (let x = 8; x < W - 8; x += 3) {
      const fx0 = x + dx, fy0 = y + dy, x0 = Math.floor(fx0), y0 = Math.floor(fy0), u = fx0 - x0, v = fy0 - y0;
      const p = (1 - u) * (1 - v) * lb[y0 * W + x0] + u * (1 - v) * lb[y0 * W + x0 + 1] + (1 - u) * v * lb[(y0 + 1) * W + x0] + u * v * lb[(y0 + 1) * W + x0 + 1];
      const d = la[y * W + x] - p; s += d * d; n++;
    }
    return s / n;
  };
  let best = { dx: 0, e: Infinity };
  for (let dx = -2; dx <= 2; dx += 0.125) { const e = err(dx, 0); if (e < best.e) best = { dx, e }; }
  let by = { dy: 0, e: Infinity };
  for (let dy = -2; dy <= 2; dy += 0.125) { const e = err(best.dx, dy); if (e < by.e) by = { dy, e }; }
  return { dx: best.dx, dy: by.dy };
};
/** Quadros de um MP4 em luma 54×96 (ou gw×gh). */
const grayFrames = (file, gw = 54, gh = 96) => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vf', `scale=${gw}:${gh}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const n = Math.floor(r.stdout.length / (gw * gh));
  return Array.from({ length: n }, (_, i) => r.stdout.subarray(i * gw * gh, (i + 1) * gw * gh));
};
/** Quadros compostos (sem codificar), com ou sem a janela recortada; devolve também o plano por clipe. */
async function compose(pid, tl, times, region) {
  const src = new fx.FrameSource(pid, tl, { width: W, height: H, fps: 30, prefetch: false, region });
  const cv = C.createCanvas(W, H), ctx = cv.getContext('2d');
  const scratch = {};
  const env = { width: W, height: H, getFrame: (c, s, l) => src.getFrame(c, s, l), createCanvas: (w, h) => C.createCanvas(w, h), scratch: (n, w = W, h = H) => scratch[n + w + 'x' + h] || (scratch[n + w + 'x' + h] = C.createCanvas(w, h)), smoothing: 'high' };
  const frames = new Map();
  try {
    for (const t of times) {
      await src.prepare(comp.collectLayers(tl, t), t);
      comp.renderFrame(ctx, tl, t, env);
      frames.set(t, Buffer.from(ctx.getImageData(0, 0, W, H).data));
    }
    return { frames, specs: src.specs };
  } finally { src.close(); }
}
/** Quadro avulso (renderStill) decodificado em RGBA. DUMP_DIR=pasta guarda o PNG (conferência a olho). */
async function still(pid, tl, t, width, tag = null) {
  const s = await fx.renderStill(pid, tl, t, { width, format: 'png' });
  if (tag && process.env.DUMP_DIR) fs.writeFileSync(path.join(process.env.DUMP_DIR, `${tag}.png`), s.buffer);
  const img = await C.loadImage(s.buffer), cv = C.createCanvas(s.width, s.height), g = cv.getContext('2d');
  g.drawImage(img, 0, 0);
  return { w: s.width, h: s.height, px: g.getImageData(0, 0, s.width, s.height).data };
}
const ffprobeDims = file => {
  const r = spawnSync(path.join(path.dirname(ffmpeg), path.basename(ffmpeg).replace(/ffmpeg/i, 'ffprobe')), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_side_data=rotation', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' });
  const s = JSON.parse(r.stdout).streams[0];
  return { width: s.width, height: s.height, rotation: Number(s.side_data_list?.find(x => x.rotation !== undefined)?.rotation) || 0 };
};

(async () => {
  let server = null, browser = null;
  try {
    // o "sensor" grava deitado; o celular marca o giro nos metadados (-c copy: mesmos quadros) e a referência é o
    // mesmo vídeo girado de verdade nos pixels. -display_rotation 90 = transpose=2; −90 = transpose=1.
    const enc = ['-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '8', '-g', '30'];
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=5', ...enc, at('sensor.mp4')]);
    ff(['-display_rotation', '90', '-i', at('sensor.mp4'), '-c', 'copy', at('celular.mp4')]);
    ff(['-i', at('sensor.mp4'), '-vf', 'transpose=2', ...enc, at('transposto.mp4')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=30:d=8', ...enc, at('sensor43.mp4')]);
    ff(['-display_rotation', '-90', '-i', at('sensor43.mp4'), '-c', 'copy', at('cel43.mp4')]);
    ff(['-i', at('sensor43.mp4'), '-vf', 'transpose=1', ...enc, at('ref43.mp4')]);
    fs.copyFileSync(at('celular.mp4'), at('velho.mp4'));
    const p = storage.createProject({ title: 'QA celular em pé', format: '9:16', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['celular.mp4', 'transposto.mp4', 'velho.mp4']) await media.importLocalMedia(pid, at(f), { targetName: f, proxy: false });

    // sondagens contadas: nenhuma por quadro, uma por item antigo
    let probes = 0, fullProbes = 0;
    const realGeo = media.probeGeometry.bind(media), realProbe = media.probeFile.bind(media);
    media.probeGeometry = async f => { probes++; return realGeo(f); };
    media.probeFile = async f => { fullProbes++; return realProbe(f); };

    await check('probe: dimensões de exibição (em pé) e as do arquivo; proxy decidido pelas do arquivo, como antes', async () => {
      const cel = media.lookupMediaSync(pid, 'celular.mp4'), ref = media.lookupMediaSync(pid, 'transposto.mp4');
      assert.deepEqual([cel.width, cel.height, cel.codedWidth, cel.codedHeight], [360, 640, 640, 360]);
      assert.equal(Math.abs(cel.rotation), 90);
      assert.deepEqual([ref.width, ref.height, ref.codedWidth, ref.codedHeight, ref.rotation], [360, 640, 360, 640, 0]);
      const list = await media.listMedia(pid);
      assert.deepEqual(list.filter(m => m.name === 'celular.mp4').map(m => [m.width, m.height]), [[360, 640]], 'a biblioteca mostra a resolução em pé');
      // celular 1080p em pé não passa a pedir proxy só por ter virado; gravado em pé nos pixels continua pedindo
      assert.equal(media.needsProxy({ video: true, width: 1080, height: 1920, codedWidth: 1920, codedHeight: 1080 }), false);
      assert.equal(media.needsProxy({ video: true, width: 1080, height: 1920, codedWidth: 1080, codedHeight: 1920 }), true);
      assert.equal(media.needsProxy({ video: true, width: 1080, height: 1920 }), true, 'item antigo, sem codedWidth: como antes');
    });

    await check('item antigo do índice: sondado de novo uma vez (listagem e antes de exportar); clipes antigos em pé na leitura, sem revisão', async () => {
      const stale = name => {
        const idx = media.loadIndex(pid), e = idx[name];
        Object.assign(e, { width: e.codedWidth, height: e.codedHeight });
        for (const k of ['codedWidth', 'codedHeight', 'rotation', 'sar']) delete e[k];
        media.saveIndex(pid, idx);
      };
      stale('velho.mp4');
      te.applyOperations(pid, [{ type: 'addMedia', clipId: 'velho', mediaName: 'velho.mp4', trackId: 'v1', start: 0, duration: 2, transform: { fit: 'contain' } }], { client: 'teste' });
      const before = te.getTimeline(pid);
      const vel = before.clips.find(c => c.id === 'velho');
      assert.deepEqual([vel.mediaWidth, vel.mediaHeight], [640, 360], 'clipe inserido com o índice antigo leva as dimensões do arquivo');
      const n0 = probes;
      await media.listMedia(pid);
      assert.equal(probes - n0, 1, 'uma sondagem de geometria para o item antigo');
      const e = media.lookupMediaSync(pid, 'velho.mp4');
      assert.deepEqual([e.width, e.height, e.codedWidth, e.codedHeight, Math.abs(e.rotation)], [360, 640, 640, 360, 90]);
      const after = te.getTimeline(pid), v2 = after.clips.find(c => c.id === 'velho');
      assert.deepEqual([v2.mediaWidth, v2.mediaHeight], [360, 640], 'getTimeline corrige o clipe antigo');
      assert.equal(after.revision, before.revision, 'sem revisão nova');
      const disk = JSON.parse(fs.readFileSync(te.getTimelineFilePath(pid), 'utf8')).clips.find(c => c.id === 'velho');
      assert.deepEqual([disk.mediaWidth, disk.mediaHeight], [640, 360], 'a correção é só na leitura');
      await media.listMedia(pid); assert.deepEqual(await media.ensureGeometry(pid), []);
      assert.equal(probes - n0, 1, 'não sonda de novo');
      // antes do quadro avulso / da exportação: o próprio exportador sonda o item antigo, uma vez
      stale('velho.mp4');
      const s = await still(pid, te.getTimeline(pid), 1, 540);
      assert.equal(probes - n0, 2, 'renderStill sondou o item antigo');
      assert.equal(media.lookupMediaSync(pid, 'velho.mp4').codedWidth, 640);
      // em pé num projeto 9:16: preenche a altura toda (deitado e achatado deixava faixas pretas em cima e embaixo)
      const g = gray(s.px, s.w, s.h, 54, 96);
      const top = g.slice(0, 54 * 8).reduce((a, b) => a + b, 0) / (54 * 8);
      assert.ok(top > 20, `alto do quadro preto (${top.toFixed(1)}): mídia deitada`);
      te.applyOperations(pid, [{ type: 'deleteClip', clipId: 'velho' }], { client: 'teste' });
    });

    // timeline A (celular girado nos metadados) e B (girado de verdade), mesmos clipes
    te.applyOperations(pid, [
      { type: 'addMedia', clipId: 'cheio', mediaName: 'celular.mp4', trackId: 'v1', start: 0, duration: 1.5 },
      { type: 'addMedia', clipId: 'punch', mediaName: 'celular.mp4', trackId: 'v1', start: 1.5, duration: 1.5, inPoint: 1 },
      { type: 'addMedia', clipId: 'reenquadre', mediaName: 'celular.mp4', trackId: 'v1', start: 3, duration: 1.5, inPoint: 2 },
      { type: 'addMedia', clipId: 'pip', mediaName: 'celular.mp4', trackId: 'ov1', start: 1.8, duration: 1.8, inPoint: 0.5 }
    ], { client: 'teste' });
    const tlA = te.getTimeline(pid);
    const clip = id => tlA.clips.find(c => c.id === id);
    const tr = (id, t) => { const c = clip(id); c.transform = { ...c.transform, ...t }; };
    tr('cheio', { fit: 'contain' });
    tr('punch', { fit: 'cover', x: 20, y: -30 }); clip('punch').keyframes = { scale: [{ t: 0, v: 1.1 }, { t: 0.8, v: 1.35, e: 'ease' }] };
    tr('reenquadre', { fit: 'cover', scale: 1.4 }); clip('reenquadre').keyframes = { x: [{ t: 0, v: -50 }, { t: 0.5, v: -50, e: 'ease' }, { t: 1.3, v: 60 }] };
    clip('reenquadre').transitionIn = { type: 'slideleft', duration: 0.4 };
    tr('pip', { fit: 'contain', scale: 0.4, x: 110, y: -220 }); clip('pip').video = { ...(clip('pip').video || {}), radius: 20 };
    const tlB = JSON.parse(JSON.stringify(tlA));
    for (const c of tlB.clips) if (c.mediaName === 'celular.mp4') c.mediaName = 'transposto.mp4';
    const times = [0.2, 0.9, 1.6, 2.0, 2.6, 3.1, 3.3, 4.0, 4.4];

    let A, B, Aoff;
    await check('plano: a janela recortada vale para a mídia girada, medida em pé, igual à do arquivo girado de verdade', async () => {
      A = await compose(pid, tlA, times, true);
      B = await compose(pid, tlB, times, true);
      Aoff = await compose(pid, tlA, times, false);
      for (const id of ['cheio', 'punch', 'reenquadre', 'pip']) {
        const a = A.specs.get(id), b = B.specs.get(id);
        assert.ok(a?.crop, `${id} sem janela`);
        assert.deepEqual(a, b, `${id}: plano da girada ≠ do arquivo em pé`);
        assert.deepEqual(a.natural, { width: 360, height: 640 });
        assert.ok(a.crop.x + a.crop.w <= 360 && a.crop.y + a.crop.h <= 640, `${id} janela fora da mídia em pé ${JSON.stringify(a.crop)}`);
        assert.ok([a.crop.x, a.crop.y, a.crop.w, a.crop.h].every(v => v % 2 === 0), `${id} janela fora da grade do croma`);
        const full = Aoff.specs.get(id);
        assert.ok(!full.crop && Math.abs(full.width / full.height - 360 / 640) < 0.01, `${id}: quadro inteiro deitado ${full.width}×${full.height}`);
      }
    });

    await check('quadros em pé: iguais aos do arquivo girado de verdade e aos do quadro inteiro (sem a janela)', async () => {
      const rows = times.map(t => {
        const a = A.frames.get(t), b = B.frames.get(t), o = Aoff.frames.get(t);
        return { t, qB: psnr(a, b), sB: shiftOf(b, a), qO: psnr(a, o), mO: mae(gray(a, W, H, 90, 160), gray(o, W, H, 90, 160)), sO: shiftOf(o, a) };
      });
      const line = r => `t=${r.t}: × girado de verdade ${r.qB.toFixed(1)} dB (desl. ${r.sB.dx}/${r.sB.dy}), × quadro inteiro ${r.qO.toFixed(1)} dB / blocos ${r.mO.toFixed(2)} / desl. ${r.sO.dx}/${r.sO.dy}`;
      if (process.env.VERBOSE) for (const r of rows) console.log('      ' + line(r));
      // × girado de verdade: o mesmo plano sobre os mesmos pixels (só a recodificação da referência separa os dois).
      // × quadro inteiro: a diferença é o croma da cúbica contra o do Skia (verify-export-region), não o lugar
      const bad = rows.filter(r => !(r.qB > 38 && Math.abs(r.sB.dx) <= 0.25 && Math.abs(r.sB.dy) <= 0.25 && r.qO > 28 && r.mO < 1.5 && Math.abs(r.sO.dx) <= 0.5 && Math.abs(r.sO.dy) <= 0.5));
      assert.equal(bad.length, 0, bad.map(line).join('; '));
      // "contain" de mídia 9:16 num projeto 9:16: preenche o quadro (deitada, sobrariam faixas pretas)
      const g = gray(A.frames.get(0.2), W, H, 54, 96);
      for (const band of [g.slice(0, 54 * 10), g.slice(54 * 86)]) assert.ok(band.reduce((x, y) => x + y, 0) / band.length > 20, 'faixa preta: mídia deitada');
    });

    await check('exportação inteira em pé: sequência e trechos iguais ao arquivo girado de verdade, sem sondar nada', async () => {
      const dir = storage.projectPaths(pid).exports; fs.mkdirSync(dir, { recursive: true });
      const base = { width: W, height: H, quality: 'high', encoder: 'libx264', includeAudio: false };
      const fA = path.join(dir, 'girado.mp4'), fP = path.join(dir, 'girado-trechos.mp4'), fB = path.join(dir, 'transposto.mp4');
      const n0 = probes, f0 = fullProbes;
      const r1 = await fx.exportTimelineToFile(pid, tlA, fA, { ...base, workers: 1 });
      const r2 = await fx.exportTimelineToFile(pid, tlA, fP, { ...base, workers: 2 });
      await fx.exportTimelineToFile(pid, tlB, fB, { ...base, workers: 1 });
      assert.equal(r2.workers, 2);
      assert.equal(probes - n0 + fullProbes - f0, 0, 'a exportação não sonda (índice já em dia)');
      assert.deepEqual(ffprobeDims(fA), { width: W, height: H, rotation: 0 });
      const a = grayFrames(fA), pp = grayFrames(fP), b = grayFrames(fB);
      assert.equal(a.length, r1.frames); assert.equal(pp.length, a.length); assert.equal(b.length, a.length);
      let worstB = 0, worstP = 0;
      for (let i = 0; i < a.length; i++) { worstB = Math.max(worstB, mae(a[i], b[i])); worstP = Math.max(worstP, mae(a[i], pp[i])); }
      if (process.env.VERBOSE) console.log(`      pior quadro: × girado de verdade ${worstB.toFixed(2)}, × trechos ${worstP.toFixed(2)}`);
      assert.ok(worstB < 1.5, `girado × girado de verdade: ${worstB.toFixed(2)} por quadro`);
      assert.ok(worstP < 1.5, `sequência × trechos: ${worstP.toFixed(2)} por quadro`);
      if (process.env.DUMP_DIR) for (const f of [fA, fB]) fs.copyFileSync(f, path.join(process.env.DUMP_DIR, path.basename(f)));
    });

    await check('quadro avulso num projeto 16:9: vídeo em pé no meio, faixas pretas dos lados, igual ao girado de verdade', async () => {
      const p3 = storage.createProject({ title: 'QA em pé no 16:9', format: '16:9', resolution: '720p', fps: 30 }).id;
      for (const f of ['celular.mp4', 'transposto.mp4']) await media.importLocalMedia(p3, at(f), { targetName: f, proxy: false });
      te.applyOperations(p3, [
        { type: 'setSettings', width: 960, height: 540 },
        { type: 'addMedia', clipId: 'a', mediaName: 'celular.mp4', trackId: 'v1', start: 0, duration: 1 },
        { type: 'addMedia', clipId: 'b', mediaName: 'transposto.mp4', trackId: 'v1', start: 1, duration: 1 }
      ], { client: 'teste' });
      const tl3 = te.getTimeline(p3);
      const a = await still(p3, tl3, 0.5, 960, 'still-16x9-girado'), b = await still(p3, tl3, 1.5, 960, 'still-16x9-transposto');
      assert.deepEqual([a.w, a.h], [960, 540]);
      const ga = gray(a.px, a.w, a.h, 96, 54), gb = gray(b.px, b.w, b.h, 96, 54);
      assert.ok(mae(ga, gb) < 1.5, `girado × girado de verdade: ${mae(ga, gb).toFixed(2)}`);
      // caixa em pé: 304×540 centrada (x 328–632); deitada ocuparia a largura toda. As faixas são o fundo do projeto
      const col = x => { let s = 0; for (let y = 0; y < 54; y++) s += ga[y * 96 + x]; return s / 54; };
      for (const x of [2, 20, 30, 66, 75, 93]) assert.ok(col(x) < 15, `coluna ${x * 10} px devia ser faixa do fundo (${col(x).toFixed(1)})`);
      for (const x of [36, 48, 60]) assert.ok(col(x) > 20, `coluna ${x * 10} px devia ter imagem (${col(x).toFixed(1)})`);
    });

    await check('corte vertical de vídeo em pé (4:3, giro −90°): detector recebe a medida em pé, enquadra e mostra igual ao girado de verdade', async () => {
      const p4 = storage.createProject({ title: 'QA corte de celular', format: '16:9', resolution: '1080p', fps: 30 }).id;
      for (const f of ['cel43.mp4', 'ref43.mp4']) await media.importLocalMedia(p4, at(f), { targetName: f, proxy: false });
      const g43 = media.lookupMediaSync(p4, 'cel43.mp4');
      assert.deepEqual([g43.width, g43.height, Math.abs(g43.rotation)], [480, 640, 90]);
      te.applyOperations(p4, [
        { type: 'addMedia', clipId: 'cel', mediaName: 'cel43.mp4', trackId: 'v1', start: 0, duration: 8 },
        { type: 'addMedia', clipId: 'ref', mediaName: 'ref43.mp4', trackId: 'v1', start: 8, duration: 8 }
      ], { client: 'teste' });
      // detector simulado: rosto à direita (x 0,7 do quadro em pé)
      const calls = [];
      const realAvail = depth.presenterDepthService.availability.bind(depth.presenterDepthService), realRun = depth.presenterDepthService.runWorker.bind(depth.presenterDepthService);
      depth.presenterDepthService.availability = () => ({ ...realAvail(), face: true, browser: true, runtime: { available: true } });
      depth.presenterDepthService.runWorker = async req => {
        calls.push(req);
        const times = [], faces = [];
        for (const r of req.ranges) for (let t = r.start; t < r.end - 1e-6; t += 1 / req.fps) { times.push(+t.toFixed(3)); faces.push([{ x: 0.65, y: 0.25, w: 0.1, h: 0.2, score: 0.92 }]); }
        return { out: { ok: true, times, faces, fps: req.fps }, dir: fs.mkdtempSync(path.join(OUT, 'vision-')) };
      };
      let made;
      try { made = await vc.create(p4, { segments: [{ start: 1, end: 6 }, { start: 9, end: 14 }], captions: false, board: false, schedule: false }, { client: 'teste' }); }
      finally { depth.presenterDepthService.availability = realAvail; depth.presenterDepthService.runWorker = realRun; }
      assert.equal(calls.length, 2);
      for (const c of calls) assert.deepEqual(c.sourceSize, { width: 480, height: 640 }, 'o detector decodifica a mídia em pé');
      const shots = [];
      for (const cut of made.cuts) {
        const tl = te.getTimeline(cut.projectId), v = tl.clips.find(c => c.mediaKind === 'video');
        assert.deepEqual([tl.settings.width, tl.settings.height], [1080, 1920]);
        assert.deepEqual([v.mediaWidth, v.mediaHeight], [480, 640], `${v.mediaName} medido deitado`);
        // em pé, "cover" num 9:16: a mídia tem 1440 de largura no quadro (1080 visíveis); rosto à direita → câmera no limite, x = −180
        const xs = [v.transform.x, ...(v.keyframes?.x || []).map(k => k.v)];
        assert.ok(xs.every(x => x === -180), `${v.mediaName} x ${JSON.stringify(xs)} (deitado sairia −512)`);
        shots.push(await still(cut.projectId, tl, 2, 270, `corte-${v.mediaName}`));
      }
      const [ga, gb] = shots.map(s => gray(s.px, s.w, s.h, 27, 48));
      assert.ok(mae(ga, gb) < 2, `corte do girado × do girado de verdade: ${mae(ga, gb).toFixed(2)}`);
      // prévia 9:16 da proposta de corte (poster): recorte em pé, igual nos dois
      const posters = [];
      for (const t of [3, 11]) {
        const file = await vc.poster(p4, t);
        const img = await C.loadImage(fs.readFileSync(file)), cv = C.createCanvas(img.width, img.height), g = cv.getContext('2d');
        g.drawImage(img, 0, 0); assert.deepEqual([img.width, img.height], [216, 384]);
        posters.push(gray(g.getImageData(0, 0, img.width, img.height).data, img.width, img.height, 27, 48));
      }
      assert.ok(mae(posters[0], posters[1]) < 3, `prévia do girado × do girado de verdade: ${mae(posters[0], posters[1]).toFixed(2)}`);
    });

    await check('preview no navegador: mesmas dimensões (original e proxy) e o mesmo quadro composto', async () => {
      const exe = depth.browserPath();
      if (!exe) { console.log('      (sem Edge/Chrome nesta máquina: preview não conferido)'); return; }
      const types = { '.js': 'text/javascript', '.mp4': 'video/mp4' };
      server = http.createServer((req, res) => {
        try {
          const u = decodeURIComponent(req.url.split('?')[0]);
          if (u === '/page') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end('<!doctype html><meta charset="utf-8"><body><script src="/compositor.js"></script>'); }
          // o mesmo arquivo que o editor toca: o proxy quando existe, senão o original
          const m = /^\/m\/([^/]+)$/.exec(u);
          const file = u === '/compositor.js' ? path.join(ROOT, 'src/engine/compositor.js') : m ? media.resolvePreviewFile(pid, m[1]) : null;
          if (!file) { res.writeHead(404); return res.end(); }
          const size = fs.statSync(file).size, type = types[path.extname(file)] || 'application/octet-stream';
          const r = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
          if (r) {
            const a = r[1] ? +r[1] : 0, b = r[2] ? Math.min(+r[2], size - 1) : size - 1;
            res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
            return fs.createReadStream(file, { start: a, end: b }).pipe(res);
          }
          res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
          fs.createReadStream(file).pipe(res);
        } catch (e) { try { res.writeHead(500); res.end(String(e.message)); } catch {} }
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const origin = `http://127.0.0.1:${server.address().port}`;
      browser = await require('puppeteer-core').launch({
        executablePath: exe, headless: true, pipe: true, protocolTimeout: 60000,
        env: Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'LOCALAPPDATA', 'USERPROFILE'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
        args: ['--disable-gpu', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--disable-default-apps', '--mute-audio', '--user-data-dir=' + fs.mkdtempSync(path.join(OUT, 'browser-'))]
      });
      // compõe no navegador, com <video> e o compositor do editor, os instantes pedidos da timeline A
      const preview = async ts => {
        const page = await browser.newPage();
        try {
          await page.goto(origin + '/page');
          const out = await page.evaluate(async (tl, ts, W, H) => {
            const Cmp = window.CSCompositor, videos = new Map();
            const video = async clip => {
              if (videos.has(clip.id)) return videos.get(clip.id);
              const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.src = '/m/' + clip.mediaName; document.body.appendChild(v);
              await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('vídeo: ' + (v.error && v.error.message))); });
              videos.set(clip.id, v); return v;
            };
            const seek = (v, t) => new Promise(res => {
              const done = () => { if (v.requestVideoFrameCallback) { let ok = false; v.requestVideoFrameCallback(() => { ok = true; res(); }); setTimeout(() => { if (!ok) res(); }, 250); } else res(); };
              v.addEventListener('seeked', done, { once: true }); v.currentTime = t;
            });
            const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const ctx = cv.getContext('2d');
            const frames = [];
            for (const t of ts) {
              const cur = new Map(), dims = {};
              for (const l of Cmp.collectLayers(tl, t)) {
                if (!l.clip.mediaName) continue;
                const v = await video(l.clip); await seek(v, Cmp.sourceTime(l.clip, l.localT));
                cur.set(l.clip.id, { image: v, width: v.videoWidth, height: v.videoHeight }); dims[l.clip.id] = [v.videoWidth, v.videoHeight];
              }
              const env = { width: W, height: H, getFrame: c => cur.get(c.id) || null, getDims: c => (c.mediaWidth && c.mediaHeight ? { width: c.mediaWidth, height: c.mediaHeight } : null), createCanvas: (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }, smoothing: 'high' };
              Cmp.renderFrame(ctx, tl, t, env);
              const d = ctx.getImageData(0, 0, W, H).data;
              let s = ''; for (let i = 0; i < d.length; i += 32768) s += String.fromCharCode.apply(null, d.subarray(i, i + 32768));
              frames.push({ t, dims, rgba: btoa(s) });
            }
            return frames;
          }, tlA, ts, W, H);
          return out.map(f => ({ ...f, rgba: Buffer.from(f.rgba, 'base64') }));
        } finally { await page.close(); }
      };
      const ts = [0.2, 1.6, 2.6];
      const node = await compose(pid, tlA, ts.flatMap(t => [t - 1 / 30, t, t + 1 / 30]), true);
      const compare = (label, frames, limit) => {
        for (const f of frames) {
          for (const [id, d] of Object.entries(f.dims)) {
            assert.deepEqual(d, [360, 640], `${label}: <video> de ${id} com ${d.join('×')}`);
            const c = tlA.clips.find(x => x.id === id);
            assert.deepEqual([c.mediaWidth, c.mediaHeight], d, 'clipe com as dimensões do <video>');
            assert.deepEqual([A.specs.get(id).natural.width, A.specs.get(id).natural.height], d, 'exportação com as dimensões do <video>');
          }
          // o seek do navegador pode cair no quadro vizinho: o mais próximo dos três
          const gb = gray(f.rgba, W, H, 54, 96);
          const best = Math.min(...[-1, 0, 1].map(k => mae(gb, gray(node.frames.get(f.t + k / 30), W, H, 54, 96))));
          if (process.env.VERBOSE) console.log(`      ${label} t=${f.t}: ${best.toFixed(2)} por bloco`);
          assert.ok(best < limit, `${label} t=${f.t}: preview × exportação ${best.toFixed(2)} por bloco`);
        }
      };
      compare('original', await preview(ts), 6);
      // proxy (celular costuma precisar: faixa completa, HEVC, 4K): gerado em pé, o preview o toca no lugar do original
      media.ensureProxy(pid, 'celular.mp4', { force: true });
      const proxy = media.proxyPath(pid, 'celular.mp4');
      for (let i = 0; i < 600 && !fs.existsSync(proxy); i++) await new Promise(r => setTimeout(r, 100));
      assert.ok(fs.existsSync(proxy), 'proxy não ficou pronto');
      assert.deepEqual(ffprobeDims(proxy), { width: 360, height: 640, rotation: 0 }, 'proxy em pé nos pixels');
      compare('proxy', await preview(ts), 8);
    });

    console.log(`\nMídia girada (celular em pé): ${passed} verificações ok.`);
  } finally {
    try { await browser?.close(); } catch {}
    try { server?.close(); } catch {}
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(err => { console.error(err); process.exit(1); });
