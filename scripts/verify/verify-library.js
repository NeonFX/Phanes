#!/usr/bin/env node
'use strict';
/**
 * Biblioteca do editor (fase 4 do relatório de 2026-11-30), medida no quadro que sai:
 * - transições: uma lista só (compositor) alimenta editor, validação e MCP; cada tipo começa no clipe que sai,
 *   termina no que entra (sem salto) e no meio mostra os dois; cortinas, íris, relógio e empurrar revelam a
 *   área certa;
 * - stickers: cada forma desenha, os traços se desenham com o tempo, selos aceitam texto, a operação cria o clipe;
 * - títulos: todo preset de texto entra pela operação, usa animação conhecida e desenha;
 * - inventário de 2026-12-02: passagens pelo preto/branco, cortinas novas, transições com efeito de pixel,
 *   efeitos de estilo (glitch, mosaico, tremor…) e animações de entrada, saída e contínuas.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-library-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const C = require(path.join(ROOT, 'src/engine/compositor'));
const G = require(path.join(ROOT, 'src/engine/graphics'));
const { createCanvas } = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const RED = [220, 30, 30], BLUE = [30, 60, 220];
const near = (px, c, tol = 40) => Math.abs(px[0] - c[0]) < tol && Math.abs(px[1] - c[1]) < tol && Math.abs(px[2] - c[2]) < tol;

(async () => {
  const pid = storage.createProject({ title: 'QA biblioteca', format: '16:9', resolution: '1080p', fps: 30 }).id;
  const overlay = te.getTimeline(pid).tracks.find(t => t.type === 'overlay').id;
  // duas imagens lisas (vermelha e azul) emendadas na mesma faixa: A sai, B entra
  for (const [name, color] of [['a.png', '#dc1e1e'], ['b.png', '#1e3cdc']]) {
    const cv = createCanvas(320, 180), c = cv.getContext('2d');
    c.fillStyle = color; c.fillRect(0, 0, 320, 180);
    const file = path.join(OUT, name);
    fs.writeFileSync(file, cv.toBuffer('image/png'));
    await media.importLocalMedia(pid, file, { targetName: name, proxy: false });
  }
  te.applyOperations(pid, [{ type: 'addClip', clipId: 'A', mediaName: 'a.png', trackId: overlay, start: 0, duration: 2 }, { type: 'addClip', clipId: 'B', mediaName: 'b.png', trackId: overlay, start: 2, duration: 2 }], { client: 'teste' });
  const W = 480, H = 270;
  const frame = async (type, t) => {
    const tl = te.getTimeline(pid);
    tl.clips.find(c => c.id === 'B').transitionIn = { type, duration: 1 };
    const { canvas } = await fe.renderStill(pid, tl, t, { width: W });
    const data = canvas.getContext('2d').getImageData(0, 0, W, H).data;
    return (x, y) => { const i = (Math.round(y * (H - 1)) * W + Math.round(x * (W - 1))) * 4; return [data[i], data[i + 1], data[i + 2]]; };
  };
  const grid = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap(x => [0.15, 0.5, 0.85].map(y => [x, y]));

  await check('uma lista só: compositor, validação e MCP falam dos mesmos tipos', () => {
    const ids = C.TRANSITIONS.map(t => t.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(ids.length >= 45, `${ids.length} transições`);
    assert.deepEqual(C.TRANSITION_TYPES, ['none', ...ids]);
    for (const t of C.TRANSITIONS) assert.ok(t.label && t.group && t.letter, t.id);
    assert.deepEqual(C.OVERLAP_TRANSITIONS, C.TRANSITIONS.filter(t => t.overlap).map(t => t.id));
    const defs = require(path.join(ROOT, 'src/mcp/schemas/index.js'));
    const json = JSON.stringify(defs);
    for (const id of ids) assert.ok(json.includes(`"${id}"`), `MCP conhece ${id}`);
    // o editor não guarda mais listas próprias
    for (const f of ['web/editor/js/library.js', 'web/editor/js/inspector.js', 'web/editor/js/timeline.js', 'frontend/editor/panels/inspector/sections.tsx']) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(/CSCompositor\??\.TRANSITIONS/.test(src), `${f} lê a lista do compositor`);
      assert.ok(!/\['slideleft', 'Deslizar/.test(src), `${f} sem lista própria`);
    }
  });

  await check('cada transição: parada nas pontas (sem salto) e mexe no meio', () => {
    const still = o => o.alpha === 1 && !o.dx && !o.dy && o.sm === 1 && !o.rot && !o.blur && !o.flash;
    for (const { id, overlap } of C.TRANSITIONS) {
      const end = C.transitionPose(id, 1, 1920, 1080, false);
      assert.ok(Math.abs(end.alpha - 1) < 1e-9 && Math.abs(end.dx) < 1e-6 && Math.abs(end.dy) < 1e-6 && Math.abs(end.sm - 1) < 1e-9 && Math.abs(end.rot) < 1e-9 && end.blur < 1e-6 && !end.flash, `${id}: o clipe que entra termina no lugar`);
      if (end.wipe) assert.equal(end.wipe.p, 1, `${id}: cortina toda aberta no fim`);
      const mid = C.transitionPose(id, 0.5, 1920, 1080, false), midTail = C.transitionPose(id, 0.5, 1920, 1080, true);
      assert.ok(!still(mid) || mid.wipe || !still(midTail), `${id}: faz alguma coisa no meio`);
      if (overlap) assert.ok(still(C.transitionPose(id, 0, 1920, 1080, true)), `${id}: o clipe que sai começa parado`);
    }
  });

  await check('no quadro: começa em A, termina em B, e o meio tem os dois (todos os tipos)', async () => {
    for (const { id } of C.TRANSITIONS) {
      const r = te.applyOperations(pid, [{ type: 'addTransition', clipId: 'B', transitionType: id, duration: 1 }], { client: 'teste' });
      assert.equal(r.timeline.clips.find(c => c.id === 'B').transitionIn.type, id, `a operação aceita ${id}`);
      te.undo(pid, { client: 'teste' });
      const before = await frame(id, 1.9), mid = await frame(id, id.startsWith('whip') ? 2.15 : 2.5), after = await frame(id, 3.2);
      assert.ok(near(before(0.5, 0.5), RED), `${id}: antes é A`);
      for (const [x, y] of grid) assert.ok(near(after(x, y), BLUE), `${id}: depois é B em (${x},${y}) — ${after(x, y)}`);
      const px = grid.map(([x, y]) => mid(x, y));
      assert.ok(px.some(p => !near(p, BLUE, 25)), `${id}: no meio ainda não é só B`);
      assert.ok(px.some(p => !near(p, RED, 25)), `${id}: no meio já não é só A`);
    }
  });

  await check('cortinas e empurrar revelam a área certa', async () => {
    const iris = await frame('iris', 2.5);
    assert.ok(near(iris(0.5, 0.5), BLUE) && near(iris(0.03, 0.05), RED), 'íris abre do centro');
    const barn = await frame('barn', 2.5);
    assert.ok(near(barn(0.5, 0.5), BLUE) && near(barn(0.05, 0.5), RED) && near(barn(0.95, 0.5), RED), 'portas abrem do meio');
    const clock = await frame('clock', 2.5);
    assert.ok(near(clock(0.8, 0.5), BLUE) && near(clock(0.2, 0.5), RED), 'relógio varre o lado direito primeiro');
    const diag = await frame('wipediag', 2.5);
    assert.ok(near(diag(0.1, 0.1), BLUE) && near(diag(0.9, 0.9), RED), 'diagonal vem do canto de cima');
    const blinds = await frame('blinds', 2.5);
    assert.ok(near(blinds(0.5, 0.02), BLUE) && near(blinds(0.5, 0.11), RED), 'persianas em tiras');
    const push = await frame('pushleft', 2.5);
    assert.ok(near(push(0.2, 0.5), RED) && near(push(0.8, 0.5), BLUE), 'empurrar: A sai pela esquerda enquanto B entra');
    const slide = await frame('slideleft', 2.5);
    assert.ok(near(slide(0.2, 0.5), RED) && near(slide(0.8, 0.5), BLUE), 'deslizar cobre A parado');
  });

  await check('passagens e cortinas novas: cor e área certas; toda cortina abre o quadro inteiro', async () => {
    const dip = await frame('dipblack', 2.5), dipEarly = await frame('dipblack', 2.25), dipW = await frame('dipwhite', 2.5);
    assert.ok(near(dip(0.5, 0.5), [0, 0, 0], 30), `passar pelo preto: meio preto — ${dip(0.5, 0.5)}`);
    const de = dipEarly(0.5, 0.5);
    assert.ok(de[0] > 50 && de[0] < 180 && de[2] < 40, `passar pelo preto: A escurece antes — ${de}`);
    assert.ok(near(dipW(0.5, 0.5), [255, 255, 255], 30), `passar pelo branco: meio branco — ${dipW(0.5, 0.5)}`);
    const burn = (await frame('filmburn', 2.5))(0.2, 0.5);
    assert.ok(burn[0] > 200 && burn[0] > burn[2] + 40, `queima de filme: clarão quente — ${burn}`);
    const at = async (id, inside, outside) => {
      const fr = await frame(id, 2.5);
      for (const [x, y] of inside) assert.ok(near(fr(x, y), BLUE), `${id}: (${x},${y}) já é B — ${fr(x, y)}`);
      for (const [x, y] of outside) assert.ok(near(fr(x, y), RED), `${id}: (${x},${y}) ainda é A — ${fr(x, y)}`);
    };
    await at('barnv', [[0.5, 0.5]], [[0.5, 0.05], [0.5, 0.95]]);
    await at('blindsv', [[0.02, 0.5]], [[0.07, 0.5]]);
    await at('irisbox', [[0.5, 0.5]], [[0.05, 0.5], [0.5, 0.05]]);
    await at('diamond', [[0.5, 0.5]], [[0.04, 0.06], [0.96, 0.94]]);
    await at('wedge', [[0.5, 0.2]], [[0.5, 0.8]]);
    await at('checker', [[0.0625, 0.1]], [[0.1875, 0.1]]);
    await at('star', [[0.5, 0.5]], [[0.04, 0.94]]);
    await at('heart', [[0.5, 0.5]], [[0.04, 0.94], [0.96, 0.94]]);
    // p = 1: nenhuma cortina deixa canto ou borda de fora
    const cw = 192, ch = 108;
    for (const { id } of C.TRANSITIONS) {
      const wipe = C.transitionPose(id, 1, cw, ch, false).wipe;
      if (!wipe) continue;
      const cv = createCanvas(cw, ch), c = cv.getContext('2d');
      c.fillStyle = '#dc1e1e'; c.fillRect(0, 0, cw, ch);
      C.wipePath(c, wipe, cw, ch); c.fillStyle = '#1e3cdc'; c.fill();
      const d = c.getImageData(0, 0, cw, ch).data;
      for (const [x, y] of [[1, 1], [cw - 2, 1], [1, ch - 2], [cw - 2, ch - 2], [cw / 2, 1], [cw / 2, ch - 2], [1, ch / 2], [cw - 2, ch / 2], [cw / 2, ch / 2]]) {
        const i = (y * cw + x) * 4;
        assert.ok(near([d[i], d[i + 1], d[i + 2]], BLUE), `${id}: aberta cobre (${x},${y})`);
      }
    }
  });

  await check('efeitos de estilo: cada um muda o quadro, repete igual e some com intensidade zero', () => {
    const FX = require(path.join(ROOT, 'src/engine/optical-fx'));
    assert.deepEqual(C.EFFECT_TYPES, FX.ALL_EFFECT_TYPES, 'compositor e optical-fx listam os mesmos efeitos');
    assert.ok(FX.STYLE_EFFECT_TYPES.length >= 13);
    const w = 160, h = 90, base = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      base[i] = (x * 255) / w; base[i + 1] = (y * 255) / h; base[i + 2] = ((x >> 3) + (y >> 3)) % 2 ? 220 : 40; base[i + 3] = 255;
    }
    const run = (type, amount) => {
      const img = { data: new Uint8ClampedArray(base), width: w, height: h };
      FX.applyEffectsToImageData(img, FX.normalizeEffects([amount === undefined ? { type } : { type, amount }]), { frameTime: 0.05, fps: 30, scale: 1 });
      return img.data;
    };
    for (const type of FX.STYLE_EFFECT_TYPES) {
      const def = FX.EFFECT_DEFS[type];
      assert.ok(def && def.label && def.category === 'stylize', `${type}: definição com nome`);
      assert.ok(FX.OPTICAL_EFFECT_TYPES.includes(type), `${type}: entra na passada de pixels`);
      const a = run(type), b = run(type);
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i] - base[i]) + Math.abs(a[i + 1] - base[i + 1]) + Math.abs(a[i + 2] - base[i + 2]) > 12) changed++;
        assert.equal(a[i + 3], 255, `${type}: imagem opaca continua opaca`);
      }
      assert.ok(changed > 200, `${type}: muda o quadro (${changed} px)`);
      assert.deepEqual(Buffer.from(a), Buffer.from(b), `${type}: mesmo quadro, mesmo resultado`);
      assert.deepEqual(Buffer.from(run(type, 0)), Buffer.from(base), `${type}: intensidade zero não mexe`);
    }
    for (const [id, pr] of Object.entries(FX.OPTICAL_PRESETS)) assert.ok(FX.ALL_EFFECT_TYPES.includes(pr.type) && pr.label, `preset ${id}`);
    // camada com transparência: o que é vazio continua vazio onde o efeito não desloca nada
    const clear = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
    FX.applyEffectsToImageData(clear, FX.normalizeEffects(['posterize', 'duotone', 'sharpen', 'neon-edges', 'strobe', 'pixelate', 'rgb-split', 'glitch', 'zoom-blur', 'shake', 'mirror'].map(type => ({ type }))), { frameTime: 0.05, fps: 30, scale: 1 });
    assert.ok(clear.data.every(v => v === 0), 'camada vazia não ganha pixels');
  });

  await check('efeito de estilo entra pela operação e sai no quadro', async () => {
    const r = te.applyOperations(pid, [{ type: 'setEffects', clipId: 'A', effects: [{ type: 'duotone', params: { shadows: '#00ff00', highlights: '#00ff00' } }, { type: 'letterbox' }] }], { client: 'teste' });
    const fx = r.timeline.clips.find(c => c.id === 'A').effects;
    assert.deepEqual(fx.map(e => e.type), ['duotone', 'letterbox']);
    assert.equal(fx[1].params.ratio, '2.39');
    const { canvas } = await fe.renderStill(pid, r.timeline, 1, { width: W });
    const px = (x, y) => [...canvas.getContext('2d').getImageData(Math.round(x * (W - 1)), Math.round(y * (H - 1)), 1, 1).data].slice(0, 3);
    assert.ok(near(px(0.5, 0.5), [0, 255, 0]), `duotone recolore — ${px(0.5, 0.5)}`);
    assert.ok(near(px(0.5, 0.02), [0, 0, 0], 20) && near(px(0.5, 0.98), [0, 0, 0], 20), `barras de cinema em cima e embaixo — ${px(0.5, 0.02)}`);
    te.undo(pid, { client: 'teste' });
  });

  await check('animações: toda entrada e saída chega parada; contínuas mexem e ficam gravadas', async () => {
    const tl = te.getTimeline(pid), A = tl.clips.find(c => c.id === 'A');
    const state = (clip, lt) => C.evalState(tl, { clip, localT: lt, tail: false, transition: null });
    const rest = state({ ...A, animation: {} }, 1);
    const moved = s => s.alpha < 0.999 || Math.abs(s.dx) > 0.5 || Math.abs(s.dy) > 0.5 || Math.abs(s.sm - 1) > 0.002 || Math.abs(s.rotation - rest.rotation) > 0.05 || s.blur > 0.05 || Boolean(s.wipe && s.wipe.p < 0.999);
    assert.deepEqual(C.ANIMATION_TYPES, ['none', ...C.ANIMATIONS.map(a => a.id), ...C.TEXT_UNIT_ANIMS]);
    assert.ok(C.ANIMATIONS.length >= 14);
    for (const { id, label } of C.ANIMATIONS) {
      assert.ok(label, id);
      const clip = { ...A, animation: { in: { type: id, duration: 0.5 }, out: { type: id, duration: 0.5 } } };
      assert.ok(moved(state(clip, 0.02)), `${id}: a entrada começa fora do lugar`);
      assert.ok(!moved(state(clip, 0.4999)), `${id}: a entrada chega parada`);
      assert.ok(!moved(state(clip, 1)), `${id}: parada no meio do clipe`);
      assert.ok(moved(state(clip, 1.98)), `${id}: a saída mexe`);
      const r = te.applyOperations(pid, [{ type: 'setClip', clipId: 'A', animation: { in: { type: id, duration: 0.5 } } }], { client: 'teste' });
      assert.equal(r.timeline.clips.find(c => c.id === 'A').animation.in.type, id, `a operação aceita ${id}`);
      te.undo(pid, { client: 'teste' });
    }
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'A').animation?.loop, undefined, 'clipe antigo não ganha campo novo');
    for (const { id, label } of C.LOOP_ANIMATIONS) {
      assert.ok(label, id);
      const r = te.applyOperations(pid, [{ type: 'setClip', clipId: 'A', animation: { loop: { type: id, speed: 2 } } }], { client: 'teste' });
      const stored = r.timeline.clips.find(c => c.id === 'A');
      assert.deepEqual(stored.animation.loop, { type: id, speed: 2 }, `contínua ${id} gravada`);
      const seq = [0.1, 0.22, 0.37].map(lt => { const s = state(stored, lt); return [s.alpha, s.dx, s.dy, s.sm, s.rotation].map(v => v.toFixed(4)).join(','); });
      assert.ok(new Set(seq).size === 3, `contínua ${id} muda com o tempo`);
      const off = te.applyOperations(pid, [{ type: 'setClip', clipId: 'A', animation: { loop: { type: 'none' } } }], { client: 'teste' });
      assert.equal(off.timeline.clips.find(c => c.id === 'A').animation.loop, undefined, `contínua ${id} sai com none`);
      te.undo(pid, { client: 'teste' }); te.undo(pid, { client: 'teste' });
    }
    // "revelar" corta na caixa da própria camada: no começo só o lado esquerdo aparece
    const t2 = te.getTimeline(pid);
    t2.clips.find(c => c.id === 'A').animation = { in: { type: 'wipe', duration: 1 }, out: { type: 'none', duration: 0 } };
    const { canvas } = await fe.renderStill(pid, t2, 0.3, { width: W });
    const px = (x, y) => [...canvas.getContext('2d').getImageData(Math.round(x * (W - 1)), Math.round(y * (H - 1)), 1, 1).data].slice(0, 3);
    assert.ok(near(px(0.05, 0.5), RED) && near(px(0.95, 0.5), [0, 0, 0], 20), `revelar: ${px(0.05, 0.5)} / ${px(0.95, 0.5)}`);
  });

  const inked = (params, t = 1.5) => {
    const cv = createCanvas(200, 200), ctx = cv.getContext('2d');
    G.draw(ctx, { component: 'sticker', duration: 3, params }, t, 200, 200);
    const d = ctx.getImageData(0, 0, 200, 200).data;
    let n = 0, sum = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 20) { n++; sum += d[i - 3] + d[i - 2] * 3 + d[i - 1] * 7; }
    return { n, sum };
  };

  await check('stickers: toda forma desenha; traços se desenham; selo aceita texto', () => {
    const ids = Object.keys(G.STICKERS);
    assert.ok(ids.length >= 30, `${ids.length} stickers`);
    assert.deepEqual(G.COMPONENTS.sticker.params.shape.options, ids);
    for (const id of ids) {
      const st = G.STICKERS[id];
      assert.ok(st.label && st.group && /^#[0-9a-f]{6}$/i.test(st.color), id);
      const full = inked({ shape: id, color: st.color, size: 0.8 });
      assert.ok(full.n > 600, `${id} desenha (${full.n} px)`);
      if (st.line) assert.ok(inked({ shape: id, size: 0.8 }, 0.1).n < full.n * 0.6, `${id} se desenha aos poucos`);
      else assert.ok(inked({ shape: id, size: 0.8 }, 0.05).n < full.n, `${id} entra com salto`);
      if (st.text) assert.notEqual(inked({ shape: id, size: 0.8, text: 'XYZ' }).sum, full.sum, `${id} mostra o texto pedido`);
    }
    assert.equal(G.normalizeParams('sticker', { shape: 'nao-existe' }).shape, 'star');
    assert.equal(inked({ shape: 'star', size: 0.8, motion: 'none' }, 0).n, inked({ shape: 'star', size: 0.8, motion: 'none' }, 1.5).n, 'sem entrada: igual desde o primeiro quadro');
  });

  await check('sticker entra na timeline pela mesma operação dos gráficos e sai no quadro', async () => {
    const r = te.applyOperations(pid, [{ type: 'addGraphic', clipId: 'stk', component: 'sticker', label: 'Selo', start: 5, duration: 3, params: { shape: 'burst', color: '#ff4d4d', text: 'NOVO' } }], { client: 'teste' });
    const clip = r.timeline.clips.find(c => c.id === 'stk');
    assert.equal(clip.type, 'graphic');
    assert.equal(clip.params.shape, 'burst');
    assert.equal(clip.label, 'Selo');
    const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), 6.5, { width: W });
    const px = canvas.getContext('2d').getImageData(W / 2 - 32, H / 2, 1, 1).data;
    assert.ok(px[0] > 200 && px[1] < 120, `selo vermelho no centro (${[...px]})`);
  });

  await check('títulos: todo preset entra, anima com um tipo conhecido e desenha', async () => {
    const presets = Object.entries(C.TEXT_PRESETS).filter(([, p]) => !p.caption);
    assert.ok(presets.length >= 15, `${presets.length} presets de texto`);
    const fonts = new Set(['Inter', 'EB Garamond', 'JetBrains Mono', 'Segoe UI', 'Georgia']);
    const text = te.getTimeline(pid).tracks.find(t => t.type === 'text').id;
    let at = 10;
    for (const [key, p] of presets) {
      assert.ok(p.label && p.text, key);
      assert.ok(fonts.has(p.style.fontFamily), `${key}: fonte ${p.style.fontFamily}`);
      for (const side of ['in', 'out']) assert.ok(C.ANIMATION_TYPES.includes(p.animation[side].type), `${key}: animação ${p.animation[side].type}`);
      const r = te.applyOperations(pid, [{ type: 'addText', clipId: `t-${key}`, preset: key, trackId: text, start: at, duration: 3 }], { client: 'teste' });
      const clip = r.timeline.clips.find(c => c.id === `t-${key}`);
      assert.equal(clip.style.preset, key);
      assert.equal(clip.animation.in.type, p.animation.in.type);
      const { canvas } = await fe.renderStill(pid, r.timeline, at + 1.6, { width: W, format: 'png', transparent: true });
      const d = canvas.getContext('2d').getImageData(0, 0, W, H).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 40) n++;
      assert.ok(n > 150, `${key} desenha (${n} px)`);
      at += 3;
    }
    const editor = JSON.stringify(require(path.join(ROOT, 'src/mcp/schemas/editor.js')));
    for (const [key] of presets) assert.ok(editor.includes(`"${key}"`), `MCP conhece o preset ${key}`);
  });

  console.log(`\nverify-library: ${passed} verificações ok (${C.TRANSITIONS.length} transições · ${C.EFFECT_TYPES.length} efeitos · ${C.ANIMATIONS.length + C.LOOP_ANIMATIONS.length} animações · ${Object.keys(G.STICKERS).length} stickers · ${Object.entries(C.TEXT_PRESETS).filter(([, p]) => !p.caption).length} estilos de texto)`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} });
