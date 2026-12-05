#!/usr/bin/env node
'use strict';
/**
 * Gráfico de keyframes (fase 4 do relatório de 2026-11-30).
 * Confere que as alças mostradas para uma curva com nome descrevem a mesma curva (erro pequeno), que curvas que não
 * cabem numa cúbica não ganham alças, que o texto gravado pelo arraste é uma curva válida e presa aos limites, que
 * mover um ponto (tempo e valor) e moldar um trecho (curva) passam pelo motor como uma operação desfazível, que o
 * quadro renderizado segue a curva moldada, e que a timeline está ligada ao gráfico.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-kfgraph-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const M = require(path.join(ROOT, 'src/engine/motion'));
const C = require(path.join(ROOT, 'src/engine/compositor'));
const { createCanvas } = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const NAMED = ['linear', 'ease'].concat(['sine', 'quad', 'cubic', 'quart', 'quint', 'expo', 'circ'].flatMap(f => [`${f}-in`, `${f}-out`, `${f}-in-out`]));

(async () => {
  await check('as alças de cada curva com nome descrevem a mesma curva (erro abaixo de 5%)', () => {
    for (const name of NAMED) {
      const bz = M.bezierOf(name);
      assert.ok(Array.isArray(bz) && bz.length === 4, `${name} tem alças`);
      const fn = M.cubicBezier(...bz);
      let worst = 0;
      for (let i = 0; i <= 200; i++) worst = Math.max(worst, Math.abs(fn(i / 200) - M.ease(name, i / 200)));
      assert.ok(worst < 0.05, `${name}: erro ${worst.toFixed(4)}`);
    }
    assert.deepEqual(M.bezierOf(undefined), M.bezierOf('linear'), 'sem curva é linear');
    assert.deepEqual(M.bezierOf('cubic-bezier(0.2,-0.5,0.4,1.4)'), [0.2, -0.5, 0.4, 1.4], 'cubic-bezier devolve as próprias alças');
  });

  await check('curvas que não cabem numa cúbica não ganham alças', () => {
    for (const e of ['hold', 'steps(4)', 'spring(0.3)', 'back-out', 'elastic-out', 'bounce-out']) assert.equal(M.bezierOf(e), null, e);
  });

  await check('o texto gravado pelo arraste é uma curva válida e presa aos limites', () => {
    const s = M.bezierString(1.4, -9, -0.2, 1.23456);
    assert.equal(s, 'cubic-bezier(1,-1,0,1.235)');
    assert.ok(M.isValid(s), 'o motor aceita');
    assert.deepEqual(M.bezierOf(s), [1, -1, 0, 1.235], 'ida e volta');
    assert.ok(M.overshoots(M.bezierString(0.3, 0, 0.3, 1.8)), 'alça acima de 1 ultrapassa o valor');
    assert.ok(Math.abs(M.ease(M.bezierString(0.333, 0.333, 0.667, 0.667), 0.37) - 0.37) < 0.002, 'alças retas dão linha reta');
  });

  // imagem branca lisa: a opacidade animada vira o brilho do quadro sobre o fundo
  const pid = storage.createProject({ title: 'QA gráfico', format: '16:9', resolution: '1080p', fps: 30 }).id;
  const cv = createCanvas(320, 180); const g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 320, 180);
  fs.writeFileSync(path.join(OUT, 'branco.png'), cv.toBuffer('image/png'));
  await media.importLocalMedia(pid, path.join(OUT, 'branco.png'), { targetName: 'branco.png', proxy: false });
  const track = te.getTimeline(pid).tracks.find(t => t.type === 'video').id;
  const ops = list => te.applyOperations(pid, list, { client: 'teste' });
  ops([{ type: 'addClip', clipId: 'img', mediaName: 'branco.png', trackId: track, start: 0, duration: 4 }]);
  ops([
    { type: 'setKeyframe', clipId: 'img', property: 'opacity', t: 0, value: 0, easing: 'linear' },
    { type: 'setKeyframe', clipId: 'img', property: 'opacity', t: 2, value: 1, easing: 'linear' },
    { type: 'setKeyframe', clipId: 'img', property: 'opacity', t: 4, value: 0.5 }
  ]);
  const kf = () => te.getTimeline(pid).clips.find(c => c.id === 'img').keyframes.opacity;

  await check('mover um ponto muda tempo e valor numa operação só, e desfaz', () => {
    ops([{ type: 'moveKeyframe', clipId: 'img', property: 'opacity', index: 1, newT: 2.5, value: 0.8 }]);
    assert.deepEqual(kf().map(k => [k.t, k.v]), [[0, 0], [2.5, 0.8], [4, 0.5]]);
    assert.equal(kf()[1].e, 'linear', 'a curva do trecho fica');
    te.undo(pid, { client: 'teste' });
    assert.deepEqual(kf().map(k => [k.t, k.v]), [[0, 0], [2, 1], [4, 0.5]]);
    ops([{ type: 'moveKeyframe', clipId: 'img', property: 'opacity', index: 1, newT: 2, value: 7 }]);
    assert.equal(kf()[1].v, 1, 'valor preso ao limite da propriedade');
  });

  const SHAPED = M.bezierString(0.8, 0, 0.9, 0.2);
  await check('moldar um trecho grava a curva no keyframe de saída, sem mexer nos pontos', () => {
    ops([{ type: 'moveKeyframe', clipId: 'img', property: 'opacity', index: 0, easing: SHAPED }]);
    assert.equal(kf()[0].e, SHAPED);
    assert.deepEqual(kf().map(k => [k.t, k.v]), [[0, 0], [2, 1], [4, 0.5]]);
    assert.equal(kf()[1].e, 'linear', 'o trecho seguinte não muda');
    const mid = C.interpolateKeyframes(kf(), 1, 0);
    assert.ok(mid < 0.15, `curva lenta no começo: ${mid} no meio (linear daria 0,5)`);
    assert.ok(Math.abs(mid - M.ease(SHAPED, 0.5)) < 1e-6, 'o gráfico desenha com a mesma conta do quadro');
  });

  await check('o quadro renderizado segue a curva moldada', async () => {
    const lum = async t => {
      const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), t, { width: 320, format: 'png' });
      const d = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
      return d[0] / 255;
    };
    const bg = await lum(0); // opacidade 0: só o fundo do quadro
    const over = v => bg + (1 - bg) * v;
    const shaped = await lum(1);
    assert.ok(Math.abs(shaped - over(C.interpolateKeyframes(kf(), 1, 0))) < 0.02, `quadro ${shaped} vs curva`);
    ops([{ type: 'moveKeyframe', clipId: 'img', property: 'opacity', index: 0, easing: 'linear' }]);
    const linear = await lum(1);
    assert.ok(Math.abs(linear - over(0.5)) < 0.02, `linear no meio: ${linear}`);
    assert.ok(linear - shaped > 0.3, 'a curva muda o quadro');
  });

  await check('a timeline abre a linha como gráfico e o gráfico grava pelo motor', () => {
    const tl = fs.readFileSync(path.join(ROOT, 'web/editor/js/timeline.js'), 'utf8');
    const kg = fs.readFileSync(path.join(ROOT, 'web/editor/js/kf-graph.js'), 'utf8');
    assert.ok(/import \{ graphLane, GRAPH_H \} from '\.\/kf-graph\.js'/.test(tl), 'timeline importa o gráfico');
    assert.ok(tl.includes('state.kfGraph === prop') && tl.includes('graphLane(kc, prop'), 'linha vira gráfico');
    assert.ok(kg.includes('C.interpolateKeyframes'), 'a curva desenhada é a do motor');
    assert.ok(kg.includes("type: 'moveKeyframe'") && kg.includes('bezierString'), 'arraste vira moveKeyframe');
    assert.ok(/kfl kfg/.test(kg) && kg.includes("dataset: { kfclip: clip.id, prop }"), 'clique duplo e menu da timeline continuam valendo');
  });

  console.log(`\nverify-keyframe-graph: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} });
