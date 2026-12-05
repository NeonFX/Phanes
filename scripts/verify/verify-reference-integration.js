'use strict';
// Verificação rápida (sem Chromium, sem modelos) das capacidades da integração de referências:
// catálogo de técnicas, primitivas puras do creative-kit 2, análise de enquadramento em quadro sintético,
// segmentação de movimentos e carga CORS de mídia declarada. docs/historico/CREATIVE_STUDIO_REFERENCE_INTEGRATION.md
//   node scripts/verify/verify-reference-integration.js
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  let n = 0; const ok = (name, fn) => { fn(); n++; console.log('ok', name); };

  // 1) catálogo de técnicas: descobrível, entradas completas, rejeitados explícitos
  const { techniques } = require('../../src/core/creative/technique-catalog');
  const all = techniques({});
  ok('catalog lists techniques', () => { assert.ok(all.total >= 20); assert.ok(all.techniques.length >= 10); });
  const one = techniques({ techniqueId: 'real-media.face-safe-framing' });
  const t = (one.techniques || one.items || [])[0];
  ok('catalog entry has contract fields', () => ['what', 'when', 'limits', 'cost', 'example', 'provenance'].forEach(k => assert.ok(t?.[k], `missing ${k}`)));
  ok('catalog keeps rejected list', () => assert.ok((techniques({ includeRejected: true }).rejected || []).length >= 3));

  // 2) kit 2: funções puras (sem DOM)
  const k = await import(pathToFileURL(path.join(__dirname, '../../src/assets/creative-runtime/creative-kit.js')).href);
  ok('kit version', () => assert.equal(k.VERSION, 'creative-kit/2'));
  const seq = k.sequence([['a', 1], ['b', 1, { overlap: .3 }]]);
  ok('sequence overlap', () => { assert.equal(+seq.start('b').toFixed(3), .7); assert.equal(+seq.total.toFixed(3), 1.7); });
  ok('springTrack settles on last key', () => assert.ok(Math.abs(k.springTrack([[0, 0], [1, 10]], 6) - 10) < .05));
  ok('springTrack is continuous at retarget', () => assert.ok(Math.abs(k.springTrack([[0, 0], [1, 10]], 1.0001) - k.springTrack([[0, 0], [1, 10]], .9999)) < .01));
  const fr = k.frameRegions({ width: 1920, height: 1080 }, { keep: [[440, 57, 1040, 585]], avoid: [[872, 180, 217, 217]], margin: 0 });
  ok('frameRegions keeps region and never cuts the face', () => { assert.ok(fr.fits); assert.equal(fr.cut.length, 0); });
  const fr2 = k.frameRegions({ width: 1920, height: 1080 }, { keep: [[100, 300, 500, 200]], avoid: [[560, 280, 200, 200]], margin: 0 });
  ok('frameRegions resolves a partial face cut', () => assert.equal(fr2.cut.length, 0));
  ok('morph resamples to n points', () => assert.equal(k.morph(k.circlePoints(0, 0, 10, 32), k.rectPoints([-10, -10, 20, 20]), .5, 24).length, 24));
  ok('boxMix interpolates boxes', () => assert.deepEqual(k.boxMix([0, 0, 10, 10, 0], [10, 10, 20, 20, 4], .5), [5, 5, 15, 15, 2]));

  // 3) enquadramento: quadro sintético (fundo escuro, 3 linhas de texto, um bloco de conteúdo)
  const { analyzeRGB } = require('../../src/core/vision/visual-framing');
  const W = 960, H = 540, rgb = Buffer.alloc(W * H * 3, 12);
  const fill = (x, y, w, h, v) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) rgb.fill(v, (j * W + i) * 3, (j * W + i) * 3 + 3); };
  for (let line = 0; line < 3; line++) for (let c = 0; c < 50; c++) fill(100 + c * 7, 120 + line * 40, 3, 26, 230);
  fill(600, 300, 200, 150, 180);
  const a = analyzeRGB(rgb, W, H);
  ok('analyzeRGB finds content', () => assert.ok(a.occupancy > .03 && a.occupancy < .6, `occupancy ${a.occupancy}`));
  ok('analyzeRGB finds text lines', () => assert.ok(a.textLines >= 2, `textLines ${a.textLines}`));
  const empty = analyzeRGB(Buffer.alloc(W * H * 3, 12), W, H);
  ok('analyzeRGB empty frame', () => { assert.ok(empty.occupancy < .01); assert.equal(empty.textLines, 0); });

  // 4) movimentos: início, fim e parada brusca
  const { movementSegments } = require('../../src/core/review/perceptual-review');
  const fps = 12, frames = Array.from({ length: 48 }, (_, i) => ({ t: i / fps, motion: i >= 12 && i < 30 ? (i < 26 ? .3 + (i - 12) * .08 : 1.5) : 0 }));
  const segs = movementSegments(frames, fps, []);
  ok('movementSegments finds one movement', () => assert.equal(segs.length, 1));
  ok('movementSegments reports a hard end', () => assert.ok(segs[0].endRatio > .7, `endRatio ${segs[0].endRatio}`));

  const soft = Array.from({ length: 48 }, (_, i) => ({ t: i / fps, motion: i >= 12 && i < 36 ? 2 * Math.sin(Math.PI * (i - 12) / 24) : 0 }));
  ok('movementSegments: ease in/out is not a hard stop', () => { const s = movementSegments(soft, fps, []); assert.equal(s.length, 1); assert.ok(s[0].endRatio < .7 && s[0].startRatio < .7, JSON.stringify(s[0])); });

  // 5) mídia declarada carregada em modo CORS (pixels legíveis no frame de origem opaca)
  const { prepareDocument } = require('../../src/core/creative/creative-source');
  const html = await prepareDocument('<video id="v" src="asset:rec"></video><img src="asset:pic"><img src="data:image/png;base64,AA==">', { assets: [{ id: 'rec' }, { id: 'pic' }], parameters: {}, width: 640, height: 360, duration: 1, fps: 30 }, { nonce: 'n', host: 'http://127.0.0.1:1/t' });
  ok('declared media get crossorigin=anonymous', () => { assert.match(html, /<video[^>]*crossorigin="anonymous"/); assert.match(html, /<img src="http:\/\/127\.0\.0\.1:1\/t\/assets\/pic"[^>]*crossorigin/); assert.doesNotMatch(html, /data:image[^>]*crossorigin/); });

  console.log(`REFERENCE INTEGRATION OK (${n} checks)`);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
