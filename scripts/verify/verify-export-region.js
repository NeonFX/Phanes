#!/usr/bin/env node
'use strict';
/**
 * Região visível na exportação (frame-exporter, FrameSource.regionSpec): quando a mídia aparece ampliada, reduzida
 * ou só em parte, o FFmpeg recorta a janela que aparece e já a entrega no tamanho de tela, e o compositor copia 1:1.
 * Confere que: o plano sai certo por clipe (e fica de fora o que não pode: giro, "fill", mídia com alfa; a girada só
 * nos metadados entra, medida em pé — scripts/verify/verify-rotated-media.js confere o enquadramento dela); os quadros
 * saem iguais aos do caminho antigo (quadro inteiro reamostrado pelo Skia) em clipe parado, reenquadramento em
 * movimento, transições sobrepostas, zoom, chicote com desfoque, recorte, punch-in e picture-in-picture; a cópia é
 * 1:1 de fato (parada, no pixel inteiro); e a exportação inteira, em sequência e em trechos, bate com a antiga.
 * Projeto sintético 9:16 (testsrc2 16:9). Storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-export-region-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fx = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const comp = require(path.join(ROOT, 'src/engine/compositor'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const C = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const W = 540, H = 960;

/** Quadros compostos (sem codificar) nos instantes pedidos, com ou sem a região; registra os drawImage. */
async function compose(pid, tl, times, region) {
  const src = new fx.FrameSource(pid, tl, { width: W, height: H, fps: 30, prefetch: false, region });
  const cv = C.createCanvas(W, H), ctx = cv.getContext('2d');
  const draws = [];
  const orig = ctx.drawImage.bind(ctx);
  ctx.drawImage = (...a) => { draws.push(a.length === 3 ? { copy: true, x: a[1], y: a[2] } : { copy: false }); return orig(...a); };
  const scratch = {};
  const env = { width: W, height: H, getFrame: (c, s, l) => src.getFrame(c, s, l), createCanvas: (w, h) => C.createCanvas(w, h), scratch: (n, w = W, h = H) => scratch[n + w + 'x' + h] || (scratch[n + w + 'x' + h] = C.createCanvas(w, h)), smoothing: 'high' };
  const frames = new Map();
  try {
    for (const t0 of times) {
      const t = Math.round(t0 * 30) / 30;
      await src.prepare(comp.collectLayers(tl, t), t);
      draws.length = 0;
      comp.renderFrame(ctx, tl, t, env);
      frames.set(t0, { px: Buffer.from(ctx.getImageData(0, 0, W, H).data), draws: draws.slice() });
    }
    return { frames, specs: src.specs };
  } finally { src.close(); }
}
const psnr = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = a[i + k] - b[i + k]; s += d * d; n++; } return s ? 10 * Math.log10(255 * 255 * n / s) : Infinity; };
/** Erro médio em blocos 6×6 (luma): ignora o reamostrador, pega janela no lugar errado. */
const blockMae = (a, b) => {
  const lum = (buf, x, y) => { const i = (y * W + x) * 4; return 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]; };
  let s = 0, n = 0;
  for (let by = 0; by + 6 <= H; by += 6) for (let bx = 0; bx + 6 <= W; bx += 6) {
    let sa = 0, sb = 0;
    for (let y = by; y < by + 6; y++) for (let x = bx; x < bx + 6; x++) { sa += lum(a, x, y); sb += lum(b, x, y); }
    s += Math.abs(sa - sb) / 36; n++;
  }
  return s / n;
};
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
  let best = { dx: 0, dy: 0, e: Infinity };
  for (let dx = -2; dx <= 2; dx += 0.125) { const e = err(dx, 0); if (e < best.e) best = { dx, dy: 0, e }; }
  let by = { dy: 0, e: Infinity };
  for (let dy = -2; dy <= 2; dy += 0.125) { const e = err(best.dx, dy); if (e < by.e) by = { dy, e }; }
  return { dx: best.dx, dy: by.dy };
};
const GW = 54, GH = 96;
const grayFrames = file => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vf', `scale=${GW}:${GH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const n = Math.floor(r.stdout.length / (GW * GH));
  return Array.from({ length: n }, (_, i) => r.stdout.subarray(i * GW * GH, (i + 1) * GW * GH));
};
const mae = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

(async () => {
  try {
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=10', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', path.join(OUT, 'wide.mp4')]);
    // celular em pé: gravado deitado com giro de 90° nos metadados (o FFmpeg gira ao decodificar)
    ff(['-display_rotation', '90', '-i', path.join(OUT, 'wide.mp4'), '-c', 'copy', path.join(OUT, 'deitado.mp4')]);
    // sobreposição com transparência (metade esquerda vazia): QuickTime RLE guarda o alfa
    ff(['-f', 'lavfi', '-i', "testsrc2=s=320x180:r=30:d=1,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,160),0,255)'", '-c:v', 'qtrle', path.join(OUT, 'alfa.mov')]);
    const p = storage.createProject({ title: 'QA região na exportação', format: '9:16', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['wide.mp4', 'deitado.mp4', 'alfa.mov']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    const add = (clipId, mediaName, trackId, start, duration) => ({ type: 'addMedia', clipId, mediaName, trackId, start, duration });
    te.applyOperations(pid, [
      { type: 'setSettings', width: W, height: H },
      add('parado', 'wide.mp4', 'v1', 0, 2), add('reenquadre', 'wide.mp4', 'v1', 2, 2.5), add('zoom', 'wide.mp4', 'v1', 4.5, 1.5),
      add('chicote', 'wide.mp4', 'v1', 6, 1.5), add('punch', 'wide.mp4', 'v1', 7.5, 2),
      add('pip', 'wide.mp4', 'ov1', 0.5, 2.5), add('alfa', 'alfa.mov', 'ov1', 3.0, 0.5), add('giro', 'wide.mp4', 'ov1', 3.5, 1.5), add('fill', 'wide.mp4', 'ov1', 5.5, 1.5), add('deitado', 'deitado.mp4', 'ov1', 7.5, 2)
    ], { client: 'teste' });
    const tl = te.getTimeline(pid);
    // campos canônicos direto no modelo (o compositor lê exatamente estes)
    const clip = id => tl.clips.find(c => c.id === id);
    const tr = (id, t) => { const c = clip(id); c.transform = { ...c.transform, ...t }; };
    for (const id of ['parado', 'reenquadre', 'zoom', 'chicote', 'punch']) tr(id, { fit: 'cover' });
    tr('parado', { x: -3.333 });
    clip('reenquadre').keyframes = { x: [{ t: 0, v: -60 }, { t: 0.6, v: -60, e: 'ease' }, { t: 1.6, v: 60 }] };
    clip('reenquadre').transitionIn = { type: 'slideleft', duration: 0.4 };
    clip('zoom').transitionIn = { type: 'zoom', duration: 0.5 };
    clip('zoom').effects = [{ type: 'blur', amount: 20 }];
    clip('chicote').transitionIn = { type: 'whipleft', duration: 0.4 };
    tr('chicote', { cropLeft: 0.1, cropTop: 0.05 });
    clip('punch').keyframes = { scale: [{ t: 0, v: 1 }, { t: 0.6, v: 1.25, e: 'ease' }] };
    tr('pip', { fit: 'contain', scale: 0.4, x: 100, y: -200 }); clip('pip').video = { ...(clip('pip').video || {}), radius: 24 };
    tr('alfa', { fit: 'contain', scale: 0.5 });
    tr('giro', { fit: 'contain', scale: 0.6, rotation: 8 });
    tr('fill', { fit: 'fill', scale: 0.5 });
    tr('deitado', { fit: 'cover', scale: 0.5 });
    const times = [0.3, 1.0, 1.9, 2.1, 2.3, 2.5, 3.2, 3.9, 4.6, 4.8, 5.5, 6.1, 6.3, 7.0, 7.6, 7.9, 8.6, 9.4];

    await check('mídia: o probe guarda o giro e o pixel não quadrado', async () => {
      const rot = media.lookupMediaSync(pid, 'deitado.mp4'), wide = media.lookupMediaSync(pid, 'wide.mp4');
      assert.equal(Math.abs(rot.rotation) % 180, 90, `giro ${rot.rotation}`);
      assert.deepEqual([rot.width, rot.height, rot.codedWidth, rot.codedHeight], [360, 640, 640, 360], 'dimensões de exibição (em pé) e do arquivo');
      assert.equal(wide.rotation, 0); assert.equal(wide.sar, null);
    });

    let on, off;
    await check('plano por clipe: janela visível no tamanho de tela (também na mídia girada); giro, "fill" e alfa ficam no caminho antigo', async () => {
      on = await compose(pid, tl, times, true);
      off = await compose(pid, tl, times, false);
      const spec = id => on.specs.get(id);
      assert.equal(media.lookupMediaSync(pid, 'alfa.mov').videoCodec, 'qtrle');
      for (const id of ['parado', 'reenquadre', 'zoom', 'chicote', 'punch', 'pip', 'deitado']) assert.ok(spec(id)?.crop, `${id} sem região`);
      for (const id of ['giro', 'fill', 'alfa']) assert.ok(spec(id) && !spec(id).crop, `${id} não devia recortar`);
      assert.deepEqual(spec('deitado').natural, { width: 360, height: 640 }, 'janela da mídia girada medida em pé');
      for (const s of off.specs.values()) assert.ok(!s.crop, 'sem a opção, nada recorta');
      // clipe parado: só a faixa que aparece (≈ a tela, com folga), não o quadro inteiro ampliado 2,67×
      const a = spec('parado');
      assert.ok(a.width >= W && a.width <= W + 24 && a.height >= H && a.height <= H + 24, `parado ${a.width}×${a.height}`);
      assert.ok(a.crop.w < 640 * 0.6, `janela ${a.crop.w} px de 640`);
      // picture-in-picture reduzido: decodifica pequeno (o caminho antigo decodificava 640×360 e o Skia reduzia)
      const pip = spec('pip');
      assert.ok(pip.width <= 640 * 0.4 * (W / 640) + 8, `pip ${pip.width}×${pip.height}`);
      // o recorte do clipe fica fora da janela decodificada
      assert.ok(spec('chicote').crop.x >= 0.1 * 640 - 2, `chicote x ${spec('chicote').crop.x}`);
      // janelas na grade do croma 4:2:0 (posição e medida pares)
      for (const [id, s] of on.specs) if (s.crop) assert.ok([s.crop.x, s.crop.y, s.crop.w, s.crop.h].every(v => v % 2 === 0), `${id} ${JSON.stringify(s.crop)}`);
    });

    await check('mesmos quadros do caminho antigo: parado, movimento, transições, zoom, desfoque, recorte, punch-in e PiP', async () => {
      // o padrão sintético tem cores saturadas com bordas duras ampliadas 2,67×: o que sobra de diferença é o croma
      // (interpolado pela cúbica em vez de repetido; em gravação real fica a ~45 dB) e o arredondamento da posição
      // parada (≤ 0,5 px). Janela fora do lugar ou recorte em coluna ímpar (cor desalinhada: 25 dB) reprovam.
      const rows = times.map(t => { const A = on.frames.get(t).px, B = off.frames.get(t).px; return { t, q: psnr(A, B), m: blockMae(A, B), s: shiftOf(B, A) }; });
      const line = r => `t=${r.t}: PSNR ${r.q.toFixed(1)} dB, blocos ${r.m.toFixed(2)}, deslocamento ${r.s.dx}/${r.s.dy} px`;
      if (process.env.VERBOSE) for (const r of rows) console.log('      ' + line(r));
      if (process.env.DUMP_DIR) for (const t of times) for (const [tag, set] of [['on', on], ['off', off]]) fs.writeFileSync(path.join(process.env.DUMP_DIR, `region-${tag}-${t}.rgba`), set.frames.get(t).px);
      const bad = rows.filter(r => !(r.q > 30 && r.m < 1 && Math.abs(r.s.dx) <= 0.5 && Math.abs(r.s.dy) <= 0.5));
      assert.equal(bad.length, 0, bad.map(line).join('; '));
    });

    await check('cópia 1:1 de verdade: parado cai no pixel inteiro, movimento fica fracionário, escala diferente reamostra', async () => {
      const video = t => on.frames.get(t).draws;
      // t=1.0: só o clipe parado na tela → uma cópia 1:1 em posição inteira
      const d1 = video(1.0).filter(d => d.copy);
      assert.ok(d1.length >= 1 && d1.every(d => Number.isInteger(d.x) && Number.isInteger(d.y)), JSON.stringify(video(1.0)));
      // t=3.2: reenquadre andando (x de -60 a 60) → cópia 1:1, posição fracionária
      assert.ok(video(3.2).some(d => d.copy && !Number.isInteger(d.x)), JSON.stringify(video(3.2)));
      // t=3.9: reenquadre parado de novo → inteiro
      assert.ok(video(3.9).some(d => d.copy && Number.isInteger(d.x)), JSON.stringify(video(3.9)));
      // t=4.6: zoom no meio da transição (escala ≠ 1) → desenho escalado
      assert.ok(video(4.6).some(d => !d.copy), JSON.stringify(video(4.6)));
      // caminho antigo: nunca cópia 1:1 num corte 9:16 de mídia 16:9
      for (const t of times) assert.ok(off.frames.get(t).draws.every(d => !d.copy));
    });

    await check('exportação inteira: com e sem região, em sequência e em trechos, mesmos quadros e emendas no lugar', async () => {
      const dir = storage.projectPaths(pid).exports; fs.mkdirSync(dir, { recursive: true });
      const base = { width: W, height: H, quality: 'high', encoder: 'libx264', includeAudio: false };
      const fOn = path.join(dir, 'on.mp4'), fOff = path.join(dir, 'off.mp4'), fPar = path.join(dir, 'par.mp4');
      // o modelo em memória (com os campos acima) vai inteiro para a exportação e para os trechos
      const r1 = await fx.exportTimelineToFile(pid, tl, fOn, { ...base, workers: 1 });
      process.env.CREATIVE_STUDIO_EXPORT_REGION = '0';
      try { await fx.exportTimelineToFile(pid, tl, fOff, { ...base, workers: 1 }); } finally { delete process.env.CREATIVE_STUDIO_EXPORT_REGION; }
      const r3 = await fx.exportTimelineToFile(pid, tl, fPar, { ...base, workers: 2 });
      assert.equal(r3.workers, 2);
      const A = grayFrames(fOn), B = grayFrames(fOff), P = grayFrames(fPar);
      assert.equal(A.length, r1.frames); assert.equal(B.length, A.length); assert.equal(P.length, A.length);
      let worst = 0, worstPar = 0;
      for (let i = 0; i < A.length; i++) { worst = Math.max(worst, mae(A[i], B[i])); worstPar = Math.max(worstPar, mae(A[i], P[i])); }
      assert.ok(worst < 2.5, `com × sem região: ${worst.toFixed(2)} por quadro`);
      assert.ok(worstPar < 1.5, `sequência × trechos: ${worstPar.toFixed(2)} por quadro`);
      const k = Math.floor(A.length / 2); // emenda entre os dois trechos
      for (const i of [k - 1, k]) assert.ok(mae(A[i], P[i]) < mae(A[i + 1], P[i]) && mae(A[i], P[i]) < mae(A[i - 1], P[i]), `emenda no quadro ${i}`);
    });

    console.log(`\nRegião na exportação: ${passed} verificações ok.`);
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(err => { console.error(err); process.exit(1); });
