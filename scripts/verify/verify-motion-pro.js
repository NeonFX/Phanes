#!/usr/bin/env node
'use strict';
/**
 * Movimento profissional (src/engine/motion.js + compositor): curvas (bezier, spring, overshoot, famílias),
 * trajetória curva com orientação, desfoque de movimento por obturador e o volume com as mesmas curvas no FFmpeg.
 * Confere que: as curvas fecham exatas nas pontas e 'ease' continua idêntica à antiga; o modelo grava a curva
 * canônica (inválida → linear; overshoot em rampa → ease); a trajetória passa pelos keyframes e curva entre eles; o
 * desfoque espalha a borda pelo obturador sem mudar a energia, não mexe em nada parado (byte a byte) nem no fundo
 * fora do rastro; a expressão de volume do FFmpeg segue a curva do preview; e a exportação em sequência e em trechos
 * sai igual ao quadro composto. Projeto sintético; storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-motion-pro-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fx = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const comp = require(path.join(ROOT, 'src/engine/compositor'));
const M = require(path.join(ROOT, 'src/engine/motion'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const C = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const W = 640, H = 360;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (±${tol})`);

async function compose(pid, tl, times) {
  const src = new fx.FrameSource(pid, tl, { width: W, height: H, fps: 30, prefetch: false, region: false });
  const cv = C.createCanvas(W, H), ctx = cv.getContext('2d');
  const scratch = {};
  const env = { width: W, height: H, getFrame: (c, s, l) => src.getFrame(c, s, l), createCanvas: (w, h) => C.createCanvas(w, h), scratch: (n, w = W, h = H) => scratch[n + w + 'x' + h] || (scratch[n + w + 'x' + h] = C.createCanvas(w, h)), smoothing: 'high' };
  const out = new Map();
  try {
    for (const t of times) {
      await src.prepare(comp.collectLayers(tl, t), t);
      comp.renderFrame(ctx, tl, t, env);
      out.set(t, Buffer.from(ctx.getImageData(0, 0, W, H).data));
    }
    return out;
  } finally { src.close(); }
}
const lum = (buf, x, y) => { const i = (y * W + x) * 4; return 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]; };
const GW = 64, GH = 36;
const grayFrames = file => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-i', file, '-vf', `scale=${GW}:${GH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const n = Math.floor(r.stdout.length / (GW * GH));
  return Array.from({ length: n }, (_, i) => r.stdout.subarray(i * GW * GH, (i + 1) * GW * GH));
};
// mesmo caminho de cor da exportação (RGBA → yuv420p → luma), para comparar o quadro composto com o codificado
const gray = buf => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-i', 'pipe:0', '-vf', `format=yuv420p,scale=${GW}:${GH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { input: buf, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.stdout;
};
const mae = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

(async () => {
  try {
    await check('curvas: pontas exatas, "ease" idêntica à antiga, parâmetros canônicos e aliases', async () => {
      const legacy = p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
      for (let i = 0; i <= 100; i++) assert.equal(M.ease('ease', i / 100), i === 0 ? 0 : i === 100 ? 1 : legacy(i / 100));
      const all = [...M.PRESETS, 'spring(0.6)', 'back-out(3)', 'cubic-bezier(0.2,0,0,1)', 'cubic-bezier(0.3,-0.4,0.5,1.6)', 'steps(5)'];
      for (const e of all) {
        if (e === 'hold') continue;
        assert.ok(M.isValid(e), e);
        assert.equal(M.ease(e, 0), 0, `${e} em 0`); assert.equal(M.ease(e, 1), 1, `${e} em 1`);
        near(M.ease(e, 1e-6), 0, 0.01, `${e} contínua na entrada`);
        if (!e.startsWith('steps')) near(M.ease(e, 1 - 1e-6), 1, 0.01, `${e} contínua na saída`);
      }
      assert.equal(M.normalize('Spring'), 'spring(0.3)');
      assert.equal(M.normalize('overshoot'), 'back-out');
      assert.equal(M.normalize('ease-in-out'), 'ease');
      assert.equal(M.normalize([0.25, 0.1, 0.25, 1]), 'cubic-bezier(0.25,0.1,0.25,1)');
      assert.equal(M.normalize('cubic-bezier(2, 5, -1, 0)'), 'cubic-bezier(1,2,0,0)', 'x presa em 0..1, y em -1..2');
      assert.equal(M.normalize('nada-disso'), 'linear');
      assert.ok(M.overshoots('back-out') && M.overshoots('spring(0.3)') && !M.overshoots('expo-out') && !M.overshoots('bounce-out'));
      // a área tabelada fecha com a integração numérica fina
      for (const e of ['expo-in-out', 'sine-in', 'cubic-bezier(0.2,0,0,1)', 'quint-out']) {
        let s = 0; const n = 20000; for (let i = 0; i < n; i++) s += M.ease(e, (i + 0.5) / n) / n;
        near(M.integral(e, 1), s, 1e-4, `área de ${e}`);
      }
      // bezier igual à definição paramétrica (x(t), y(t))
      const bz = M.cubicBezier(0.3, -0.4, 0.5, 1.6);
      for (const t of [0.1, 0.35, 0.6, 0.9]) {
        const x = 3 * (1 - t) ** 2 * t * 0.3 + 3 * (1 - t) * t * t * 0.5 + t ** 3, y = 3 * (1 - t) ** 2 * t * -0.4 + 3 * (1 - t) * t * t * 1.6 + t ** 3;
        near(bz(x), y, 1e-5, `bezier em t=${t}`);
      }
    });

    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=4', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', path.join(OUT, 'fundo.mp4')]);
    { const cv = C.createCanvas(80, 80), c = cv.getContext('2d'); c.fillStyle = '#ffffff'; c.fillRect(0, 0, 80, 80); fs.writeFileSync(path.join(OUT, 'quadrado.png'), cv.toBuffer('image/png')); }
    const p = storage.createProject({ title: 'QA movimento profissional', format: '16:9', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['fundo.mp4', 'quadrado.png']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    const add = (clipId, mediaName, trackId, start, duration) => ({ type: 'addMedia', clipId, mediaName, trackId, start, duration });
    te.applyOperations(pid, [
      { type: 'setSettings', width: W, height: H, backgroundColor: '#000000' },
      add('fundo', 'fundo.mp4', 'v1', 2, 2),
      add('voa', 'quadrado.png', 'ov1', 0, 1), add('parado', 'quadrado.png', 'ov1', 1, 1),
      add('passa', 'quadrado.png', 'ov1', 2, 1), add('gira', 'quadrado.png', 'ov1', 3, 1),
      { type: 'setClip', clipId: 'voa', props: { transform: { fit: 'contain', scale: 80 / 360 }, motionBlur: { shutter: 180 } } },
      // 800 px/s em x: a 30 fps e obturador de 180°, o rastro tem 800/30/2 ≈ 13,3 px
      { type: 'applyKeyframes', clipId: 'voa', keyframes: { x: [{ t: 0, v: -400 }, { t: 1, v: 400 }] } },
      { type: 'setClip', clipId: 'parado', props: { transform: { fit: 'contain', scale: 80 / 360, x: 50 }, motionBlur: true } },
      { type: 'setClip', clipId: 'passa', props: { transform: { fit: 'contain', scale: 80 / 360 }, motionBlur: { shutter: 180, samples: 16 } } },
      { type: 'applyKeyframes', clipId: 'passa', keyframes: { x: [{ t: 0, v: -300, e: 'expo-in-out' }, { t: 1, v: 300 }] } },
      { type: 'setClip', clipId: 'gira', props: { transform: { fit: 'contain', scale: 80 / 360 }, motionBlur: { shutter: 360 } } },
      { type: 'applyKeyframes', clipId: 'gira', keyframes: { rotation: [{ t: 0, v: 0 }, { t: 1, v: 720 }] } }
    ], { client: 'teste' });
    let tl = te.getTimeline(pid);
    const clip = id => tl.clips.find(c => c.id === id);

    await check('modelo: curva canônica gravada, inválida vira linear, overshoot em rampa vira ease, blur e trajetória normalizados', async () => {
      te.applyOperations(pid, [
        { type: 'setKeyframe', clipId: 'parado', property: 'scale', t: 0.2, value: 0.3, easing: 'Spring(0.45)' },
        { type: 'setKeyframe', clipId: 'parado', property: 'scale', t: 0.6, value: 0.25, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
        { type: 'setKeyframe', clipId: 'parado', property: 'scale', t: 0.8, value: 0.22, easing: 'qualquer' },
        { type: 'setClip', clipId: 'parado', props: { motionPath: { mode: 'smooth', tension: 3, orient: true } } },
        { type: 'setSpeedRamp', clipId: 'fundo', points: [{ t: 0, speed: 1, e: 'back-out' }, { t: 0.5, speed: 2, e: 'expo-in-out' }, { t: 1, speed: 1 }], keepDuration: true }
      ], { client: 'teste' });
      tl = te.getTimeline(pid);
      assert.deepEqual(clip('parado').keyframes.scale.map(k => k.e), ['spring(0.45)', 'cubic-bezier(0.16,1,0.3,1)', 'linear']);
      assert.deepEqual(clip('parado').motionBlur, { shutter: 180, samples: 12 });
      assert.deepEqual(clip('parado').motionPath, { mode: 'smooth', tension: 1, orient: true, orientOffset: 0 });
      assert.deepEqual(clip('fundo').speedRamp.points.map(k => k.e), ['ease', 'expo-in-out', 'ease']);
      te.applyOperations(pid, [{ type: 'clearKeyframes', clipId: 'parado' }, { type: 'setClip', clipId: 'parado', props: { motionPath: null } }, { type: 'setSpeedRamp', clipId: 'fundo', speedRamp: null, keepDuration: true }], { client: 'teste' });
      tl = te.getTimeline(pid);
      assert.equal(clip('parado').motionPath, undefined);
      assert.equal(clip('fundo').speedRamp, null);
    });

    await check('rampa com curva nova: a origem é a integral exata da velocidade que o preview toca', async () => {
      const c = { duration: 2, inPoint: 0, speed: 1, speedRamp: { points: [{ t: 0, speed: 0.5, e: 'expo-in-out' }, { t: 0.6, speed: 3, e: 'sine-out' }, { t: 1, speed: 1 }] } };
      let s = 0; const n = 40000; for (let i = 0; i < n; i++) s += comp.instantSpeed(c, ((i + 0.5) / n) * 2) * (2 / n);
      near(comp.sourceOffset(c, 2), s, 2e-3, 'origem no fim');
    });

    await check('trajetória: passa pelos keyframes, curva entre eles e orienta a camada', async () => {
      const c = { duration: 2, transform: {}, keyframes: { x: [{ t: 0, v: -300, e: 'ease' }, { t: 1, v: 0, e: 'ease' }, { t: 2, v: 300 }], y: [{ t: 0, v: 100, e: 'ease' }, { t: 1, v: -100, e: 'ease' }, { t: 2, v: 100 }] }, motionPath: { mode: 'smooth', tension: 0, orient: true } };
      for (const [t, x, y] of [[0, -300, 100], [1, 0, -100], [2, 300, 100]]) { const q = comp.position(c, t); near(q.x, x, 1e-9, 'x no keyframe'); near(q.y, y, 1e-9, 'y no keyframe'); }
      const mid = comp.position(c, 0.5), straight = { x: -150, y: 0 };
      assert.ok(Math.hypot(mid.x - straight.x, mid.y - straight.y) > 20, `curva entre os pontos: ${JSON.stringify(mid)}`);
      near(comp.position(c, 1).angle, 0, 1e-6, 'no topo do arco a direção é horizontal');
      assert.ok(comp.position(c, 0.5).angle < -10, 'subindo: ângulo negativo (y para cima)');
      const st = comp.evalState({ settings: { width: W, height: H } }, { clip: c, localT: 1.5, tail: false, transition: null });
      near(st.rotation, comp.position(c, 1.5).angle, 1e-9, 'orient soma a direção ao giro');
      // tempos diferentes em x e y: cada eixo sozinho (reta), sem inventar caminho
      const d = { ...c, keyframes: { x: c.keyframes.x, y: [{ t: 0, v: 0 }, { t: 2, v: 0 }] } };
      near(comp.position(d, 0.5).x, comp.prop(d, 'x', 0.5), 1e-12, 'fallback por eixo');
    });

    await check('desfoque: rastro do tamanho do obturador, mesma energia, nada muda no que está parado', async () => {
      const t = 0.5; // quadrado no centro, a 800 px/s
      const blurred = (await compose(pid, tl, [t])).get(t);
      const sharpTl = JSON.parse(JSON.stringify(tl)); for (const c of sharpTl.clips) delete c.motionBlur;
      const sharp = (await compose(pid, sharpTl, [t])).get(t);
      const row = H / 2, mid = buf => { let n = 0, e = 0; for (let x = 0; x < W; x++) { const v = lum(buf, x, row); e += v; if (v > 20 && v < 235) n++; } return { n, e }; };
      const B = mid(blurred), S = mid(sharp);
      assert.ok(S.n <= 4, `sem desfoque a borda é seca: ${S.n} px intermediários`);
      near(B.n, 2 * 13.3, 6, 'pixels de transição nas duas bordas');
      near(B.e / S.e, 1, 0.02, 'energia da linha');
      // clipe com motionBlur mas parado: byte a byte igual
      const still = await compose(pid, tl, [1.5]), stillSharp = await compose(pid, sharpTl, [1.5]);
      assert.ok(still.get(1.5).equals(stillSharp.get(1.5)), 'parado sai idêntico');
    });

    await check('desfoque sobre vídeo: o fundo fora do rastro fica intacto; curva expo e giro também desfocam', async () => {
      const times = [2.5, 3.5];
      const on = await compose(pid, tl, times);
      const offTl = JSON.parse(JSON.stringify(tl)); for (const c of offTl.clips) delete c.motionBlur;
      const off = await compose(pid, offTl, times);
      const bgTl = JSON.parse(JSON.stringify(tl)); bgTl.clips = bgTl.clips.filter(c => c.id === 'fundo');
      const bg = await compose(pid, bgTl, times);
      for (const t of times) {
        const a = on.get(t), b = off.get(t), g = bg.get(t);
        // máscara do quadrado nítido, dilatada pelo rastro (e pelo arco do giro)
        const R = t === 2.5 ? 40 : 70, mask = new Uint8Array(W * H);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (Math.abs(b[i] - g[i]) + Math.abs(b[i + 1] - g[i + 1]) + Math.abs(b[i + 2] - g[i + 2]) > 6) for (let dy = -R; dy <= R; dy += 4) for (let dx = -R; dx <= R; dx += 4) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < W && Y < H) mask[Y * W + X] = 1; } }
        let worst = 0, outside = 0, moved = 0;
        for (let i = 0; i < W * H; i++) {
          const d = Math.abs(a[i * 4] - g[i * 4]) + Math.abs(a[i * 4 + 1] - g[i * 4 + 1]) + Math.abs(a[i * 4 + 2] - g[i * 4 + 2]);
          if (!mask[i]) { worst = Math.max(worst, d); outside++; }
          if (Math.abs(a[i * 4] - b[i * 4]) > 8) moved++;
        }
        assert.ok(outside > W * H * 0.5, 'sobra fundo fora do rastro para medir');
        assert.ok(worst <= 1, `fundo fora do rastro em t=${t}: diferença ${worst}`);
        assert.ok(moved > 300, `t=${t}: o desfoque mudou a camada (${moved} px)`);
      }
    });

    await check('volume: a expressão do FFmpeg segue a mesma curva do preview', async () => {
      const kf = [{ t: 0, v: 0, e: 'spring(0.4)' }, { t: 0.8, v: 1, e: 'hold' }, { t: 1.2, v: 0.4, e: 'cubic-bezier(0.2,0,0,1)' }, { t: 2, v: 1 }];
      const expr = fx.volumeExpr(kf, 1);
      const evalExpr = new Function('t', 'IF', 'lt', `return ${expr.replace(/if\(/g, 'IF(')};`);
      const c = { keyframes: { volume: kf }, audio: { volume: 1 } };
      let worst = 0;
      for (let t = 0; t <= 2.2; t += 0.01) worst = Math.max(worst, Math.abs(evalExpr(t, (q, a, b) => (q ? a : b), (a, b) => (a < b ? 1 : 0)) - comp.prop(c, 'volume', t)));
      assert.ok(worst < 0.02, `maior diferença ${worst.toFixed(4)}`);
    });

    await check('exportação: em sequência e em trechos, igual ao quadro composto (desfoque, curvas e trajetória)', async () => {
      te.applyOperations(pid, [
        { type: 'addText', clipId: 'titulo', text: 'MOVIMENTO', start: 0, duration: 2, preset: 'cinematic' },
        { type: 'setClip', clipId: 'titulo', props: { motionBlur: { shutter: 240 }, motionPath: { mode: 'smooth', orient: false } } },
        { type: 'applyKeyframes', clipId: 'titulo', keyframes: { x: [{ t: 0, v: -260, e: 'spring(0.4)' }, { t: 0.7, v: 0, e: 'back-in' }, { t: 1.6, v: 260 }], y: [{ t: 0, v: 120, e: 'spring(0.4)' }, { t: 0.7, v: -40, e: 'back-in' }, { t: 1.6, v: 120 }] } }
      ], { client: 'teste' });
      tl = te.getTimeline(pid);
      const dir = storage.projectPaths(pid).exports; fs.mkdirSync(dir, { recursive: true });
      const base = { width: W, height: H, quality: 'high', encoder: 'libx264', includeAudio: false };
      const fSeq = path.join(dir, 'seq.mp4'), fPar = path.join(dir, 'par.mp4');
      const r1 = await fx.exportTimelineToFile(pid, tl, fSeq, { ...base, workers: 1 });
      const r2 = await fx.exportTimelineToFile(pid, tl, fPar, { ...base, workers: 2 });
      assert.equal(r2.workers, 2);
      const A = grayFrames(fSeq), P = grayFrames(fPar);
      assert.equal(A.length, r1.frames); assert.equal(P.length, A.length);
      let worstPar = 0; for (let i = 0; i < A.length; i++) worstPar = Math.max(worstPar, mae(A[i], P[i]));
      assert.ok(worstPar < 1.5, `sequência × trechos: ${worstPar.toFixed(2)}`);
      const idx = [5, 15, 24, 45, 75, 100];
      const frames = await compose(pid, tl, idx.map(i => i / 30));
      const errs = idx.map(i => [i, mae(gray(frames.get(i / 30)), A[i])]);
      for (const [i, e] of errs) assert.ok(e < 3, `quadro ${i}: composto × exportado ${e.toFixed(2)}`);
    });

    console.log(`\nMovimento profissional: ${passed} verificações ok.`);
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(err => { console.error(err); process.exit(1); });
