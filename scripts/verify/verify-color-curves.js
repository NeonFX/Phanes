#!/usr/bin/env node
'use strict';
/**
 * Curvas de cor (mestre, R, G, B) e HSL por cor (fase 4 do relatório de 2026-11-30).
 * Confere que cor sem curvas continua idêntica à de antes, que a curva passa pelos pontos sem ondular, que cada
 * canal mexe só no seu, que o HSL muda só a cor escolhida (cinza e as outras cores ficam), que a operação
 * setColor emenda por canal e por cor, e que o quadro renderizado bate com a conta por pixel.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-curves-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const cp = require(path.join(ROOT, 'src/engine/color-pipeline'));
const { createCanvas } = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const px = (r, g, b, color) => cp.evaluatePixel(r, g, b, color, null, [0, 0, 0]);
const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const S_CURVE = [[0, 0], [0.25, 0.15], [0.75, 0.85], [1, 1]];

(async () => {
  await check('sem curvas nem HSL a cor é a de antes (nada novo no objeto)', () => {
    assert.deepEqual(cp.normalizeColor({}), cp.defaultColor());
    const straight = cp.normalizeColor({ curves: { master: [[0, 0], [0.5, 0.5], [1, 1]], r: [[0, 0], [1, 1]] }, hsl: { red: { h: 0, s: 0, l: 0 } } });
    assert.equal(straight.curves, undefined, 'curva reta não fica guardada');
    assert.equal(straight.hsl, undefined, 'faixa zerada não fica guardada');
    assert.ok(cp.isColorIdentity(straight));
    assert.ok(!cp.isColorIdentity(cp.normalizeColor({ curves: { master: S_CURVE } })));
    assert.ok(!cp.isColorIdentity(cp.normalizeColor({ hsl: { blue: { s: -40 } } })));
    assert.ok(!cp.isLegacyColor(cp.normalizeColor({ curves: { master: S_CURVE } })), 'cor com curva usa o pipeline novo');
  });

  await check('curva: passa pelos pontos, não ondula, pontas seguram o valor', () => {
    for (const [x, y] of S_CURVE) close(cp.sampleCurve(S_CURVE, x), y, 0.004, `ponto ${x}`);
    let prev = -1;
    for (let i = 0; i <= 200; i++) { const v = cp.sampleCurve(S_CURVE, i / 200); assert.ok(v >= prev - 1e-6, `monótona em ${i / 200}`); prev = v; }
    // pontos com platô: a cúbica comum passaria de 1; esta não
    const plateau = [[0, 0], [0.3, 0.9], [0.6, 0.9], [1, 1]];
    for (let i = 0; i <= 200; i++) { const v = cp.sampleCurve(plateau, i / 200); assert.ok(v >= 0 && v <= 1); if (i / 200 > 0.3 && i / 200 < 0.6) close(v, 0.9, 0.01, 'platô'); }
    // curva que não começa em 0 nem termina em 1 (preto levantado, branco cortado)
    const faded = [[0, 0.12], [1, 0.9]];
    close(cp.sampleCurve(faded, 0), 0.12, 1e-3, 'preto levantado');
    close(cp.sampleCurve(faded, 1), 0.9, 1e-3, 'branco cortado');
    // entrada fora de ordem, repetida ou em objeto é arrumada; lixo é recusado
    assert.deepEqual(cp.normCurve([{ x: 1, y: 1 }, [0.5, 0.7], [0, 0], [0.5, 0.2]]), [[0, 0], [0.5, 0.7], [1, 1]]);
    assert.equal(cp.normCurve([[0.5, 0.5]]), null);
    assert.equal(cp.normCurve('x'), null);
    assert.ok(cp.normCurve(Array.from({ length: 40 }, (_, i) => [i / 39, (i / 39) ** 2])).length <= 16);
  });

  await check('cada canal mexe só no seu; a curva mestre mexe nos três', () => {
    const red = cp.normalizeColor({ curves: { r: [[0, 0], [0.5, 0.8], [1, 1]] } });
    const a = px(0.5, 0.5, 0.5, red);
    close(a[0], 0.8, 0.005, 'R sobe'); close(a[1], 0.5, 1e-6, 'G fica'); close(a[2], 0.5, 1e-6, 'B fica');
    const m = px(0.25, 0.5, 0.75, cp.normalizeColor({ curves: { master: S_CURVE } }));
    close(m[0], 0.15, 0.005, 'sombras descem'); close(m[1], 0.5, 0.01, 'meio fica'); close(m[2], 0.85, 0.005, 'luzes sobem');
    // preto e branco continuam preto e branco numa curva em S
    assert.deepEqual(px(0, 0, 0, cp.normalizeColor({ curves: { master: S_CURVE } })).map(v => +v.toFixed(3)), [0, 0, 0]);
    assert.deepEqual(px(1, 1, 1, cp.normalizeColor({ curves: { master: S_CURVE } })).map(v => +v.toFixed(3)), [1, 1, 1]);
    // desativar a cor desliga as curvas junto
    assert.deepEqual(px(0.25, 0.5, 0.75, { ...cp.normalizeColor({ curves: { master: S_CURVE } }), enabled: false }), [0.25, 0.5, 0.75]);
  });

  await check('HSL: muda só a cor escolhida; cinza e as outras cores ficam', () => {
    const noBlue = cp.normalizeColor({ hsl: { blue: { s: -100 } } });
    const blue = px(0.1, 0.1, 0.9, noBlue);
    assert.ok(Math.max(...blue) - Math.min(...blue) < 0.02, `azul puro vira cinza (${blue.map(v => v.toFixed(2))})`);
    assert.deepEqual(px(0.9, 0.1, 0.1, noBlue).map(v => +v.toFixed(4)), [0.9, 0.1, 0.1], 'vermelho fica');
    assert.deepEqual(px(0.1, 0.8, 0.1, noBlue).map(v => +v.toFixed(4)), [0.1, 0.8, 0.1], 'verde fica');
    assert.deepEqual(px(0.5, 0.5, 0.5, cp.normalizeColor({ hsl: { red: { h: 100, s: 100, l: 100 } } })), [0.5, 0.5, 0.5], 'cinza fica');
    // matiz: laranja puxado para o amarelo ganha verde
    const orange = [0.9, 0.5, 0.1];
    const shifted = px(...orange, cp.normalizeColor({ hsl: { orange: { h: 100 } } }));
    assert.ok(shifted[1] > orange[1] + 0.2, `laranja → amarelo (${shifted.map(v => v.toFixed(2))})`);
    // luminância: clareia só a cor
    const lit = px(0.1, 0.1, 0.9, cp.normalizeColor({ hsl: { blue: { l: 100 } } }));
    assert.ok(lit[0] > 0.3 && lit[2] >= 0.9, `azul mais claro (${lit.map(v => v.toFixed(2))})`);
    // entre duas cores a mudança é proporcional (sem degrau): ciano-azulado recebe parte do ajuste do azul
    const mid = px(0.1, 0.5, 0.9, noBlue), sat = c => Math.max(...c) - Math.min(...c);
    assert.ok(sat(mid) < 0.8 - 0.2 && sat(mid) > 0.05, `transição suave (${sat(mid).toFixed(2)})`);
    assert.deepEqual(cp.normalizeColor({ hsl: { blue: { s: -500, h: 'x' }, nada: { s: 9 } } }).hsl, { blue: { h: 0, s: -100, l: 0 } });
  });

  const pid = storage.createProject({ title: 'QA curvas', format: '16:9', resolution: '1080p', fps: 30 }).id;
  const cv = createCanvas(320, 180), c2 = cv.getContext('2d');
  // três faixas: cinza médio, azul e laranja
  [['#808080', 0], ['#1a1ae6', 1], ['#e6801a', 2]].forEach(([color, i]) => { c2.fillStyle = color; c2.fillRect(0, i * 60, 320, 60); });
  fs.writeFileSync(path.join(OUT, 'faixas.png'), cv.toBuffer('image/png'));
  await media.importLocalMedia(pid, path.join(OUT, 'faixas.png'), { targetName: 'faixas.png', proxy: false });
  const track = te.getTimeline(pid).tracks.find(t => t.type === 'video').id;
  te.applyOperations(pid, [{ type: 'addClip', clipId: 'img', mediaName: 'faixas.png', trackId: track, start: 0, duration: 3 }], { client: 'teste' });
  const clipColor = () => te.getTimeline(pid).clips.find(c => c.id === 'img').color;

  await check('setColor: emenda por canal e por cor; null apaga; redefinir limpa tudo', () => {
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { curves: { master: S_CURVE } } }], { client: 'teste' });
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', curves: { r: [[0, 0], [0.5, 0.6], [1, 1]] }, hsl: { blue: { s: -100 } } }], { client: 'teste' });
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { hsl: { orange: { h: 20 } }, exposure: 10 } }], { client: 'teste' });
    let col = clipColor();
    assert.deepEqual(Object.keys(col.curves).sort(), ['master', 'r'], 'a segunda curva não apagou a primeira');
    assert.deepEqual(col.hsl, { blue: { h: 0, s: -100, l: 0 }, orange: { h: 20, s: 0, l: 0 } });
    assert.equal(col.exposure, 10);
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { hsl: { blue: { l: 30 } } } }], { client: 'teste' });
    assert.deepEqual(clipColor().hsl.blue, { h: 0, s: -100, l: 30 }, 'mexer na luminância guarda a saturação');
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { curves: { r: null }, hsl: { orange: null } } }], { client: 'teste' });
    col = clipColor();
    assert.deepEqual(Object.keys(col.curves), ['master']);
    assert.deepEqual(Object.keys(col.hsl), ['blue']);
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { curves: null } }], { client: 'teste' });
    assert.equal(clipColor().curves, undefined);
    assert.ok(clipColor().hsl.blue, 'apagar as curvas não apaga o HSL');
    te.undo(pid, { client: 'teste' });
    assert.ok(clipColor().curves.master, 'desfazer devolve a curva');
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', reset: true }], { client: 'teste' });
    assert.deepEqual(clipColor(), cp.defaultColor());
    // um look troca a cor inteira: as curvas antigas não sobrevivem por baixo dele
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { curves: { master: S_CURVE } } }, { type: 'setColor', clipId: 'img', look: cp.listBuiltInLooks()[0].id }], { client: 'teste' });
    assert.equal(clipColor().curves, undefined);
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', reset: true }], { client: 'teste' });
  });

  await check('no quadro: o que sai bate com a conta por pixel (curva + HSL)', async () => {
    const W = 480, H = 270;
    const grab = async () => {
      const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), 1, { width: W, format: 'png' });
      const d = canvas.getContext('2d').getImageData(0, 0, W, H).data;
      return y => { const i = (Math.round(y * H) * W + W / 2) * 4; return [d[i], d[i + 1], d[i + 2]]; };
    };
    const before = await grab();
    const rows = [0.16, 0.5, 0.84], src = rows.map(y => before(y));
    te.applyOperations(pid, [{ type: 'setColor', clipId: 'img', color: { curves: { master: S_CURVE, b: [[0, 0], [0.5, 0.35], [1, 1]] }, hsl: { blue: { s: -60 }, orange: { h: 40, l: 20 } } } }], { client: 'teste' });
    const after = await grab(), color = clipColor();
    rows.forEach((y, k) => {
      const want = px(src[k][0] / 255, src[k][1] / 255, src[k][2] / 255, color).map(v => v * 255), got = after(y);
      for (let ch = 0; ch < 3; ch++) close(got[ch], want[ch], 5, `faixa ${k} canal ${ch}`);
      assert.ok(got.some((v, ch) => Math.abs(v - src[k][ch]) > 6), `faixa ${k} mudou`);
    });
    // a tabela rápida do preview (17³) fica perto da conta exata
    const img = { data: new Uint8ClampedArray([128, 128, 128, 255, 26, 26, 230, 255, 230, 128, 26, 255]), width: 3, height: 1 };
    cp.applyColorToImageData(img, color, { interactive: true });
    [[128, 128, 128], [26, 26, 230], [230, 128, 26]].forEach((p, k) => {
      const want = px(p[0] / 255, p[1] / 255, p[2] / 255, color).map(v => v * 255);
      for (let ch = 0; ch < 3; ch++) close(img.data[k * 4 + ch], want[ch], 12, `preview rápido, pixel ${k} canal ${ch}`);
    });
  });

  await check('MCP descreve curvas e HSL; o editor usa a conta do motor para desenhar a curva', () => {
    const visual = JSON.stringify(require(path.join(ROOT, 'src/mcp/schemas/visual.js')));
    assert.ok(/curves \{master\|r\|g\|b/.test(visual) && /hsl \{red\|orange/.test(visual));
    const ui = fs.readFileSync(path.join(ROOT, 'frontend/editor/panels/inspector/ColorCurves.tsx'), 'utf8');
    assert.ok(ui.includes('sampleCurve'), 'a curva desenhada é a do pipeline');
    assert.deepEqual(cp.HSL_BANDS, ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta']);
    for (const band of cp.HSL_BANDS) assert.ok(ui.includes(`'${band}'`), `o painel tem a cor ${band}`);
  });

  console.log(`\nverify-color-curves: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} });
