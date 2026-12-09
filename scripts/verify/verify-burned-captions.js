#!/usr/bin/env node
'use strict';
/**
 * Legenda que já vem gravada na imagem (src/core/vision/burned-captions.js) e a faixa desfocada (clip.regionBlur):
 * - o amostrador devolve um quadro por instante pedido (antes o vsync descartava metade);
 * - legenda que muda embaixo é achada, com a faixa cobrindo o texto; texto fixo, legenda no topo e vídeo sem texto não;
 *   vídeo vertical com legenda no meio é achado e não conta como cortado no 9:16;
 * - a medida fica guardada por mídia e é refeita quando o arquivo muda;
 * - o compositor desfoca só a faixa (fora fica igual), desligar volta ao original, outra mídia não herda a faixa, e o
 *   clipe com faixa sai do caminho direto da exportação;
 * - setClip regionBlur normaliza, ajuste parcial mantém as regiões, null remove.
 * Vídeos sintéticos (FFmpeg drawtext); storage temporário; nenhuma chamada à internet.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');

const OUT = makeTempDir('cs-burned-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';

const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const fe = require('../../src/core/export/frame-exporter');
const C = require('../../src/engine/compositor');
const { burnedCaptions, measure, sampleTimes } = require('../../src/core/vision/burned-captions');
const { grabFrames } = require('../../src/core/lib/signal-scan');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const ffmpeg = getToolCapabilities().ffmpeg.path;
const LINES = ['Hoje a gente fala de energia solar', 'e de quanto ela custa de verdade', 'porque ninguém conta essa parte', 'o painel é a parte mais barata',
  'o caro mesmo é a instalação', 'e a conta de luz não zera', 'mas em cinco anos se paga', 'e depois disso é lucro', 'então vale a pena sim', 'desde que você faça as contas'];
// fonte do sistema (Windows) rodando o FFmpeg na pasta dela, sem caminho com dois-pontos no filtro; senão a do projeto
const SYS_FONTS = 'C:/Windows/Fonts';
const FONT_DIR = fs.existsSync(path.join(SYS_FONTS, 'arial.ttf')) ? SYS_FONTS : path.join(__dirname, '../../src/assets/fonts');
const FONT = FONT_DIR === SYS_FONTS ? 'arial.ttf' : 'Inter-700.woff2';

function ff(args) {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { cwd: FONT_DIR, windowsHide: true, encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr.slice(-600));
}
const esc = s => s.replace(/'/g, '');
/** testsrc2 com texto: `lines` trocam a cada 3 s (legenda) ou ficam fixas (uma só, sem tempo). */
function video(name, { w = 960, h = 540, dur = 30, y = 0.84, lines = LINES, changing = true, size = 0.052, overlays = [], background = null, audio = false } = {}) {
  const file = path.join(OUT, name);
  const fs2 = Math.round(h * size);
  const draw = (text, a, b) => `drawtext=fontfile=${FONT}:text='${esc(text)}':fontsize=${fs2}:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=h*${y}${changing ? `:enable='between(t,${a},${b})'` : ''}`;
  const captions = !lines ? [] : changing ? lines.map((t, i) => draw(t, i * 3, i * 3 + 3)) : [draw(lines[0])];
  const vf = [...overlays, ...captions].join(',') || 'null';
  const source = background ? `color=c=${background}:` : 'testsrc2=';
  const sound = audio ? ['-f', 'lavfi', '-i', `sine=frequency=220:sample_rate=48000:duration=${dur}`] : [];
  ff(['-f', 'lavfi', '-i', `${source}s=${w}x${h}:r=6:d=${dur}`, ...sound, '-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '12', '-pix_fmt', 'yuv420p', file]);
  return file;
}

/** A medida pura, como o módulo faz numa mídia (sem projeto). */
async function measureFile(file, w, h, dur) {
  const land = w >= h, W = land ? 640 : 360, H = Math.round(W * h / w / 2) * 2;
  const frames = await grabFrames(file, sampleTimes(dur, []), { width: W, height: H });
  return measure(frames, W, H, { landscape: land });
}

const PW = 320, PH = 180;
const pixels = async (pid, t) => (await fe.renderStill(pid, te.getTimeline(pid), t, { width: PW, format: 'png' })).canvas.getContext('2d').getImageData(0, 0, PW, PH).data;
/** Variação local numa região (x/y em fração): desfoque abaixa, nitidez mantém. */
function detail(d, fx0, fy0, fx1, fy1) {
  const x0 = Math.round(fx0 * PW), x1 = Math.round(fx1 * PW), y0 = Math.round(fy0 * PH), y1 = Math.round(fy1 * PH);
  let s = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1 - 1; x++) { const i = (y * PW + x) * 4; s += Math.abs(d[i] - d[i + 4]) + Math.abs(d[i + 1] - d[i + 5]); n++; }
  return s / Math.max(1, n);
}
function regionDiff(a, b, fx0, fy0, fx1, fy1) {
  let s = 0, n = 0;
  for (let y = Math.round(fy0 * PH); y < Math.round(fy1 * PH); y++) for (let x = Math.round(fx0 * PW); x < Math.round(fx1 * PW); x++) {
    const i = (y * PW + x) * 4; s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); n++;
  }
  return s / Math.max(1, n) / 3;
}

let passed = 0;
const check = async (name, fn) => { const t0 = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t0} ms)`); };

(async () => {
  console.log('verify-burned-captions: legenda gravada na imagem e faixa desfocada');
  const tf = Date.now();
  const pos = video('legenda.mp4', { audio: true });
  const fixed = video('fixo.mp4', { changing: false, lines: ['Phanes ao vivo · episódio 12'] });
  const top = video('topo.mp4', { y: 0.06 });
  const plain = video('limpo.mp4', { lines: null, audio: true });
  const vertical = video('vertical.mp4', { w: 540, h: 960, y: 0.64, size: 0.034, lines: LINES.map(l => l.split(' ').slice(0, 4).join(' ')) });
  console.log(`  (vídeos de teste: ${Date.now() - tf} ms)`);

  await check('amostrador: um quadro por instante pedido (o vsync descartava metade)', async () => {
    const fr = await grabFrames(pos, [1, 4, 7, 10, 13, 16, 19, 22], { width: 64, height: 36 });
    assert.equal(fr.length, 8);
    const rgba = await grabFrames(pos, [2, 5, 8], { width: 32, height: 18, pix: 'rgba' });
    assert.equal(rgba.length, 3); assert.equal(rgba[0].length, 32 * 18 * 4);
  });

  let found;
  await check('legenda que muda embaixo: achada, faixa cobre o texto, cortada no 9:16 e inteira no 16:9', async () => {
    found = await measureFile(pos, 960, 540, 30);
    assert.ok(found.detected, JSON.stringify(found));
    const b = found.band;
    assert.ok(b.y0 <= 0.84 && b.y1 >= 0.885 && b.y1 - b.y0 <= 0.2, `faixa ${JSON.stringify(b)}`);
    assert.ok(Math.abs((b.x0 + b.x1) / 2 - 0.5) < 0.01 && b.x1 - b.x0 > 0.4, `centrada ${JSON.stringify(b)}`);
    assert.equal(burnedCaptions.chopped(found, { width: 960, height: 540 }, '9:16'), true);
    assert.equal(burnedCaptions.chopped(found, { width: 960, height: 540 }, '16:9'), false);
  });

  await check('texto fixo, legenda no topo e vídeo sem texto: não', async () => {
    for (const [file, label] of [[fixed, 'fixo'], [top, 'topo'], [plain, 'limpo']]) {
      const r = await measureFile(file, 960, 540, 30);
      assert.equal(r.detected, false, `${label}: ${JSON.stringify(r)}`);
    }
  });

  await check('vertical com legenda no meio: achada e não conta como cortada no 9:16', async () => {
    const r = await measureFile(vertical, 540, 960, 30);
    assert.ok(r.detected, JSON.stringify(r));
    assert.ok(r.band.y0 < 0.66 && r.band.y1 > 0.66, JSON.stringify(r.band));
    assert.equal(burnedCaptions.chopped(r, { width: 540, height: 960 }, '9:16'), false);
  });

  await check('HUD persistente à esquerda não desloca a detecção da legenda no pé', async () => {
    const hud = [
      `drawtext=fontfile=${FONT}:text='HUD':fontsize=42:fontcolor=white:borderw=3:bordercolor=black:x=w*0.075:y=h*0.925`,
      `drawtext=fontfile=${FONT}:text='125        ENERGIA        08':fontsize=33:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=h*0.72`
    ];
    const withHud = video('hud.mp4', { y: 0.916, size: 0.059, background: '0x38414b', lines: LINES, overlays: hud });
    const r = await measureFile(withHud, 960, 540, 30);
    assert.ok(r.detected && r.band.y0 > 0.86 && r.band.y0 <= 0.925 && r.band.y1 >= 0.964, JSON.stringify(r));
  });

  const p = storage.createProject({ title: 'legenda gravada' });
  await media.importLocalMedia(p.id, pos, { targetName: 'live.mp4', proxy: false });
  await media.importLocalMedia(p.id, plain, { targetName: 'outra.mp4', proxy: false });
  await check('na mídia do projeto: mede uma vez, guarda, e refaz quando o arquivo muda', async () => {
    const r = await burnedCaptions.detect(p.id, 'live.mp4');
    assert.ok(r.detected && r.frames >= 20, JSON.stringify(r));
    assert.deepEqual(burnedCaptions.cached(p.id, 'live.mp4')?.band, r.band);
    const t0 = Date.now();
    const again = await burnedCaptions.detect(p.id, 'live.mp4');
    assert.ok(Date.now() - t0 < 200 && again.at === r.at, 'segunda vez vem do arquivo guardado');
    const file = media.resolveMediaFile(p.id, 'live.mp4');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    assert.equal(burnedCaptions.cached(p.id, 'live.mp4'), null, 'arquivo mudou: medida velha não vale');
    assert.equal((await burnedCaptions.detect(p.id, 'outra.mp4')).detected, false);
  });

  const band = found.band;
  const rb = { mediaName: 'live.mp4', amount: 70, regions: [{ x: band.x0, y: band.y0, w: band.x1 - band.x0, h: band.y1 - band.y0 }] };
  te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'v', mediaName: 'live.mp4', trackId: 'v1', start: 0, duration: 6 }], { client: 'test' });
  await check('aviso usa a seleção e não altera a revisão nem cria legendas', async () => {
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'sem-legenda', mediaName: 'outra.mp4', trackId: 'v1', start: 6, duration: 6 }]);
    const expectedRevision = te.getTimeline(p.id).revision;
    const server = require('../../server').createHttpServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const preflight = async body => {
      const endpoint = `http://127.0.0.1:${server.address().port}/api/projects/${p.id}/captions/preflight`;
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      return response.json();
    };
    try {
      assert.deepEqual(await preflight({ expectedRevision }), { detected: true });
      assert.deepEqual(await preflight({ expectedRevision, clipIds: ['sem-legenda'] }), { detected: false });
      assert.equal(te.getTimeline(p.id).revision, expectedRevision);
      assert.ok(!te.getTimeline(p.id).clips.some(c => c.type === 'caption'));
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
  const before = await pixels(p.id, 1.5);
  await check('compositor: só a faixa perde detalhe; acima dela fica igual', async () => {
    te.applyOperations(p.id, [{ type: 'setClip', clipId: 'v', props: { regionBlur: rb } }], { client: 'test' });
    const after = await pixels(p.id, 1.5);
    const inBand = [0.2, band.y0 + (band.y1 - band.y0) * 0.3, 0.8, band.y0 + (band.y1 - band.y0) * 0.7];
    assert.ok(detail(after, ...inBand) < detail(before, ...inBand) * 0.45, `detalhe na faixa ${detail(before, ...inBand).toFixed(1)} → ${detail(after, ...inBand).toFixed(1)}`);
    assert.ok(regionDiff(after, before, 0, 0, 1, band.y0 - 0.06) < 0.5, 'acima da faixa igual');
  });

  await check('setClip regionBlur: normaliza, ajuste parcial mantém a faixa, desligar volta ao original, null remove', async () => {
    let clip = te.getTimeline(p.id).clips.find(c => c.id === 'v');
    assert.equal(clip.regionBlur.enabled, true); assert.equal(clip.regionBlur.regions.length, 1); assert.equal(clip.regionBlur.label, 'Legenda da gravação');
    te.applyOperations(p.id, [{ type: 'setClip', clipId: 'v', props: { regionBlur: { enabled: false, amount: 140 } } }], { client: 'test' });
    clip = te.getTimeline(p.id).clips.find(c => c.id === 'v');
    assert.equal(clip.regionBlur.enabled, false); assert.equal(clip.regionBlur.amount, 100); assert.equal(clip.regionBlur.regions.length, 1);
    assert.ok(regionDiff(await pixels(p.id, 1.5), before, 0, 0, 1, 1) < 0.3, 'desligada = original');
    assert.equal(C.blurRegionsOf(clip), null);
    te.applyOperations(p.id, [{ type: 'setClip', clipId: 'v', props: { regionBlur: { enabled: true } } }], { client: 'test' });
    clip = te.getTimeline(p.id).clips.find(c => c.id === 'v');
    assert.equal(C.blurRegionsOf(clip)?.length, 1);
    assert.equal(C.blurRegionsOf({ ...clip, mediaName: 'outra.mp4' }), null, 'outra mídia não herda a faixa');
    assert.equal(fe.directClip(clip, te.getTimeline(p.id).tracks.find(t => t.id === 'v1')), false, 'faixa desfocada é composta, não direta');
    te.applyOperations(p.id, [{ type: 'setClip', clipId: 'v', props: { regionBlur: { regions: [{ x: -1, y: 0.95, w: 3, h: 0.4 }] } } }], { client: 'test' });
    clip = te.getTimeline(p.id).clips.find(c => c.id === 'v');
    assert.deepEqual(clip.regionBlur.regions[0], { x: 0, y: 0.95, w: 1, h: 0.05 });
    te.applyOperations(p.id, [{ type: 'setClip', clipId: 'v', props: { regionBlur: null } }], { client: 'test' });
    assert.equal(te.getTimeline(p.id).clips.find(c => c.id === 'v').regionBlur, undefined);
  });

  console.log(`verify-burned-captions: ${passed} verificações ok`);
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  process.exit(0);
})().catch(err => { console.error('verify-burned-captions FALHOU:', err); process.exit(1); });
