#!/usr/bin/env node
'use strict';
/**
 * Estabilização (src/core/media/stabilize.js, MCP stabilize).
 * Confere que: a medida separa câmera tremida de câmera parada e de panorâmica; o derivado reduz a tremida de verdade
 * no trecho do clipe; a exportação decodifica o derivado no instante certo (offset do trecho); um ajuste fino de corte
 * reaproveita o derivado e um corte fora do trecho pede outro; desligar volta ao original.
 * Vídeo sintético (recorte que treme sobre uma cena maior); storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-stabilize-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fx = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const comp = require(path.join(ROOT, 'src/engine/compositor'));
const st = require(path.join(ROOT, 'src/core/media/stabilize'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const C = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const W = 640, H = 360;
const tool = args => executeMcpTool('stabilize', args, { clientName: 'teste', transport: 'test', scopes: ['read', 'edit'] });
const grab = (file, t) => spawnSync(ffmpeg, ['-v', 'error', '-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=bicubic,format=rgba`, '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 1e8 }).stdout;
const mae = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { s += Math.abs(a[i + k] - b[i + k]); n++; } return s / n; };

async function compose(pid, tl, t, stabilized = null) {
  const src = new fx.FrameSource(pid, tl, { width: W, height: H, fps: 30, prefetch: false, region: false, stabilized });
  const cv = C.createCanvas(W, H), ctx = cv.getContext('2d');
  const env = { width: W, height: H, getFrame: (c, s, l) => src.getFrame(c, s, l), createCanvas: (w, h) => C.createCanvas(w, h), smoothing: 'high' };
  try {
    await src.prepare(comp.collectLayers(tl, t), t);
    comp.renderFrame(ctx, tl, t, env);
    return Buffer.from(ctx.getImageData(0, 0, W, H).data);
  } finally { src.close(); }
}

(async () => {
  try {
    await check('medida: caminho da câmera, tremida × panorâmica (unidade)', async () => {
      // 90 quadros parados com tremida de ±6 px alternando; depois uma panorâmica lisa de 3 px/quadro
      const shaky = Array.from({ length: 90 }, (_, i) => ({ dx: i % 2 ? 6 : -6, dy: 0, n: 30 }));
      const pan = Array.from({ length: 90 }, () => ({ dx: 3, dy: 0, n: 30 }));
      const a = st.summarizeShake(shaky, 480, 3), b = st.summarizeShake(pan, 480, 3);
      assert.ok(a.shakePct > 0.4, `tremida ${a.shakePct}`);
      assert.ok(b.shakePct < 0.05, `panorâmica lisa não é tremida (${b.shakePct})`);
      assert.ok(b.panPctPerSec > 15 && a.panPctPerSec < 1, `pan ${a.panPctPerSec} / ${b.panPctPerSec}`);
      assert.equal(st.recommend(b).stabilize, false);
      const r = st.recommend(a);
      assert.equal(r.stabilize, true); assert.equal(r.mode, 'tripod');
      const trf = 'VID.STAB 1\nFrame 1 (List 0 [])\nFrame 2 (List 3 [(LM 4 -2 10 10 32 0.5 0.1),(LM 5 -1 40 10 32 0.5 0.1),(LM 90 90 70 10 32 0.5 0.1)])\n';
      assert.deepEqual(st.parseTrf(trf), [null, { dx: 5, dy: -1, n: 3 }]);
      assert.deepEqual(st.normalize({ mode: 'x', strength: 7, zoom: 'y' }), { enabled: true, mode: 'smooth', strength: 1, zoom: 'static' });
      assert.equal(st.normalize(null), null);
    });

    // mundo parado com textura de cena real: um quadro do testsrc2 (o padrão dele rola sozinho) misturado a um padrão
    // aleatório ampliado — o testsrc2 puro tem áreas chapadas e repetidas que enganam qualquer rastreio. A "câmera" é
    // um recorte que treme (senoides rápidas) e anda devagar para a direita: o caminho verdadeiro é conhecido.
    ff(['-filter_complex', `testsrc2=s=${W + 400}x${H + 100}:d=1,format=yuv420p[a];life=s=${(W + 400) / 4}x${(H + 100) / 4}:ratio=0.5:random_seed=7:life_color=white:death_color=black:mold=0,scale=${W + 400}:${H + 100}:flags=bicubic,format=yuv420p[b];[a][b]blend=all_mode=average,format=rgb24`, '-frames:v', '1', path.join(OUT, 'mundo.png')]);
    const scene = ['-loop', '1', '-framerate', '30', '-t', '8', '-i', path.join(OUT, 'mundo.png')];
    ff([...scene, '-vf', `crop=${W}:${H}:x='40+n*0.6+14*sin(n*1.9)+9*sin(n*3.7)':y='50+11*sin(n*2.3+1)+7*cos(n*4.1)'`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-g', '30', path.join(OUT, 'tremido.mp4')]);
    ff([...scene, '-vf', `crop=${W}:${H}:80:50`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', path.join(OUT, 'parado.mp4')]);
    const p = storage.createProject({ title: 'QA estabilizar', format: '16:9', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['tremido.mp4', 'parado.mp4']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    te.applyOperations(pid, [
      { type: 'setSettings', width: W, height: H },
      { type: 'addMedia', clipId: 'tr', mediaName: 'tremido.mp4', trackId: 'v1', start: 0, duration: 2, inPoint: 3.2 },
      { type: 'addMedia', clipId: 'pa', mediaName: 'parado.mp4', trackId: 'v1', start: 2, duration: 2, inPoint: 1 },
      { type: 'addMedia', clipId: 'tp', mediaName: 'tremido.mp4', trackId: 'v1', start: 4, duration: 1.5, inPoint: 0.5 }
    ], { client: 'teste' });
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'tr').inPoint, 3.2);

    let before, panBefore;
    await check('analyze: câmera tremida pede estabilizar, câmera parada não', async () => {
      const r = await tool({ action: 'analyze', projectId: pid, clipIds: ['tr', 'pa'] });
      const [a, b] = r.clips;
      before = a.shakePct; panBefore = a.panPctPerSec;
      // a medida bate com o caminho verdadeiro do recorte (convertido para a largura analisada)
      const X = n => 40 + n * 0.6 + 14 * Math.sin(n * 1.9) + 9 * Math.sin(n * 3.7), Y = n => 50 + 11 * Math.sin(n * 2.3 + 1) + 7 * Math.cos(n * 4.1);
      const truth = [null]; for (let n = 97; n < 156; n++) truth.push({ dx: -(X(n) - X(n - 1)) * 0.75, dy: -(Y(n) - Y(n - 1)) * 0.75, n: 1 });
      const tv = st.summarizeShake(truth, 480, 2);
      assert.ok(Math.abs(a.shakePct - tv.shakePct) < 0.25, `medida ${a.shakePct}% × verdade ${tv.shakePct}%`);
      assert.ok(Math.abs(a.panPctPerSec - tv.panPctPerSec) < 0.6, `panorâmica medida ${a.panPctPerSec} × verdade ${tv.panPctPerSec}`);
      assert.ok(a.shakePct > 0.45, `tremido: ${a.shakePct}%`);
      assert.ok(b.shakePct < 0.12, `parado: ${b.shakePct}%`);
      assert.equal(a.recommendation.stabilize, true);
      assert.equal(a.recommendation.mode, 'smooth', 'a câmera anda: suavizar, não travar');
      assert.equal(b.recommendation.stabilize, false);
      assert.deepEqual(a.range, { start: 3.2, end: 5.2 });
    });

    let ready;
    await check('apply: derivado do trecho usado (offset), tremida bem menor', async () => {
      const r = await tool({ action: 'apply', projectId: pid, clipIds: ['tr'], mode: 'smooth', strength: 0.7, wait: true });
      ready = r.clips[0];
      assert.equal(ready.status, 'ready', JSON.stringify(ready));
      assert.deepEqual(ready.range, { start: 2, end: 8 });
      assert.deepEqual(ready.settings, { enabled: true, mode: 'smooth', strength: 0.7, zoom: 'static' });
      const clip = te.getTimeline(pid).clips.find(c => c.id === 'tr');
      const s = st.status(pid, clip);
      const after = await st.measureShake(s.file, { start: 3.2 - s.offset, duration: 2 });
      assert.ok(after.shakePct < before * 0.15, `tremida ${before}% → ${after.shakePct}%`);
      // a panorâmica intencional continua (o zoom estático amplia um pouco o movimento)
      assert.ok(after.panPctPerSec > panBefore * 0.7, `panorâmica ${panBefore} → ${after.panPctPerSec}%/s`);
      const probe = spawnSync(ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', s.file], { encoding: 'utf8' });
      const streams = JSON.parse(probe.stdout).streams;
      assert.ok(streams.some(x => x.codec_type === 'video' && x.width === W && x.height === H));
      // tripé: trava o quadro (a panorâmica some junto com a tremida)
      const t = (await tool({ action: 'apply', projectId: pid, clipIds: ['tp'], mode: 'tripod', strength: 0.7, wait: true })).clips[0];
      assert.equal(t.status, 'ready');
      const ts = st.status(pid, te.getTimeline(pid).clips.find(c => c.id === 'tp'));
      const lock = await st.measureShake(ts.file, { start: 0.5 - ts.offset, duration: 1.5 });
      assert.ok(lock.shakePct < 0.2 && lock.panPctPerSec < 0.6, `tripé: tremida ${lock.shakePct}%, movimento ${lock.panPctPerSec}%/s`);
    });

    await check('exportação: decodifica o derivado no instante certo (render_frame e exportação iguais)', async () => {
      const tl = te.getTimeline(pid), clip = tl.clips.find(c => c.id === 'tr');
      const s = st.status(pid, clip);
      const prepared = await st.prepareTimeline(pid, tl);
      assert.deepEqual(Object.keys(prepared.map).sort(), ['tp', 'tr']);
      for (const t of [0.4, 1.3]) {
        const srcT = comp.sourceTime(clip, t);
        const direct = grab(s.file, srcT - s.offset), raw = grab(path.join(OUT, 'tremido.mp4'), srcT);
        const lazy = await compose(pid, tl, t), eager = await compose(pid, tl, t, prepared.map);
        assert.ok(lazy.equals(eager), 'derivado pronto: render_frame = exportação');
        assert.ok(mae(lazy, direct) < 2, `t=${t}: quadro do derivado ${mae(lazy, direct).toFixed(2)}`);
        assert.ok(mae(lazy, raw) > 4, `e não o original (${mae(lazy, raw).toFixed(2)})`);
      }
      const out = path.join(OUT, 'estavel.mp4');
      const r = await fx.exportTimelineToFile(pid, tl, out, { width: W, height: H, quality: 'high', encoder: 'libx264', includeAudio: false, range: { start: 0, end: 1.5 }, workers: 1 });
      assert.equal(r.frames, 45);
      // textura fina perde um pouco no H.264; o quadro certo é o mais parecido (um quadro antes ou depois fica longe)
      const exported = grab(out, 1.0);
      const [here, prev, next] = await Promise.all([1.0, 1.0 - 1 / 30, 1.0 + 1 / 30].map(async t => mae(exported, await compose(pid, tl, t))));
      assert.ok(here < 4.5 && here < prev * 0.7 && here < next * 0.7, `arquivo exportado × composição: ${here.toFixed(2)} (vizinhos ${prev.toFixed(2)} / ${next.toFixed(2)})`);
    });

    await check('corte: ajuste fino reaproveita o derivado; sair do trecho pede outro', async () => {
      te.applyOperations(pid, [{ type: 'trimClip', clipId: 'tr', inPoint: 3.5, duration: 1.8 }], { client: 'teste' });
      let clip = te.getTimeline(pid).clips.find(c => c.id === 'tr');
      const s1 = st.status(pid, clip);
      assert.equal(s1.status, 'ready'); assert.equal(s1.key, st.status(pid, { ...clip, inPoint: 3.2, duration: 2 }).key);
      te.applyOperations(pid, [{ type: 'trimClip', clipId: 'tr', inPoint: 0.2 }], { client: 'teste' });
      clip = te.getTimeline(pid).clips.find(c => c.id === 'tr');
      const s2 = st.status(pid, clip);
      assert.equal(s2.status, 'missing'); assert.equal(s2.offset, 0);
      const lazy = await compose(pid, te.getTimeline(pid), 0.5);
      assert.ok(mae(lazy, grab(path.join(OUT, 'tremido.mp4'), comp.sourceTime(clip, 0.5))) < 2, 'sem derivado pronto: o original');
    });

    await check('remove: desliga e volta ao original', async () => {
      const r = await tool({ action: 'remove', projectId: pid, clipIds: ['tr'] });
      assert.equal(r.clips[0].status, 'off');
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'tr').video?.stabilize, undefined);
      await assert.rejects(() => tool({ action: 'apply', projectId: pid, clipIds: ['nada'] }), /não encontrado/);
    });

    console.log(`\nEstabilização: ${passed} verificações ok.`);
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(err => { console.error(err); process.exit(1); });
