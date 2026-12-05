#!/usr/bin/env node
'use strict';
/**
 * Busca por conteúdo da imagem (recurso opcional "search").
 * Sempre:
 * - sem o recurso, buscar e indexar respondem ADDON_MISSING (412) com o tamanho do download;
 * - a amostragem é de 1 quadro por segundo, com teto de 600 nas mídias longas, e imagem vale 1 quadro;
 * - quadros vizinhos acima do corte viram um trecho só, com início, fim e o melhor instante.
 * Com o modelo em .qa/addons-cache (não vai no repositório; sem ele estas partes são puladas e o script avisa):
 * - o recurso instala da pasta local com tamanho e SHA-256 conferidos;
 * - um vídeo com duas metades diferentes é indexado e cada busca acha a metade certa;
 * - a busca em português acha a imagem certa entre as mídias e uma busca sem nada parecido volta vazia;
 * - indexar de novo não refaz o que está pronto; trocar o arquivo refaz; cancelar não deixa índice pela metade;
 * - a miniatura do instante é um JPEG.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-vsearch-qa-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_ADDONS_DIR = path.join(OUT, 'addons');
const ROOT = path.resolve(__dirname, '../..');
const ADDON_CACHE = path.join(ROOT, '.qa', 'addons-cache');
const addons = require(path.join(ROOT, 'src/core/addons'));
const HAS_MODEL = addons.ADDONS.find(a => a.id === 'search').files.every(f => fs.existsSync(path.join(ADDON_CACHE, f.name)));
if (HAS_MODEL) process.env.CREATIVE_STUDIO_ADDON_SOURCE = ADDON_CACHE;
const { storage, mediaService: media } = require(path.join(ROOT, 'src/core'));
const vs = require(path.join(ROOT, 'src/core/vision/visual-search'));
const { createCanvas } = require(path.join(ROOT, 'node_modules/@napi-rs/canvas'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  const ffmpeg = getToolCapabilities().ffmpeg.path;
  assert.ok(ffmpeg, 'FFmpeg disponível');
  const ff = args => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 26 });
  const png = (name, draw) => { const cv = createCanvas(640, 360), g = cv.getContext('2d'); draw(g); const f = path.join(OUT, name); fs.writeFileSync(f, cv.toBuffer('image/png')); return f; };
  const word = (name, text, bg, fg) => png(name, g => { g.fillStyle = bg; g.fillRect(0, 0, 640, 360); g.fillStyle = fg; g.font = 'bold 150px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(text, 320, 180); });
  const pizza = word('pizza.png', 'PIZZA', '#ffffff', '#000000');
  const taxi = word('taxi.png', 'TAXI', '#ffd400', '#000000');
  // vídeo de 8 s: 4 s de barras de teste e 4 s do cartaz "PIZZA"
  const video = path.join(OUT, 'duas-metades.mp4');
  ff(['-f', 'lavfi', '-i', 'smptebars=s=640x360:r=10:d=4', '-loop', '1', '-t', '4', '-r', '10', '-i', pizza,
    '-filter_complex', '[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', '-g', '10', video]);
  const pid = storage.createProject({ title: 'busca visual', format: '16:9', resolution: '1080p', fps: 30 }).id;
  await media.importLocalMedia(pid, video, { targetName: 'duas-metades.mp4', proxy: false });
  await media.importLocalMedia(pid, taxi, { targetName: 'taxi.png' });

  await check('sem o recurso: ADDON_MISSING com o tamanho, e o estado diz o que falta', async () => {
    await assert.rejects(vs.search(pid, { query: 'barras coloridas' }), e => e.code === 'ADDON_MISSING' && e.status === 412 && e.bytes > 2e8);
    await assert.rejects(vs.start(pid), e => e.code === 'ADDON_MISSING');
    const st = await vs.status(pid);
    assert.equal(st.addon, false); assert.equal(st.medias, 2); assert.equal(st.indexed, 0); assert.equal(st.pending, 2);
    await assert.rejects(vs.search(pid, { query: ' ' }), e => e.code === 'QUERY_REQUIRED');
  });

  await check('amostragem: 1 quadro por segundo, teto de 600, imagem vale 1', async () => {
    const short = vs.plan({ kind: 'video', duration: 8 });
    assert.equal(short.times.length, 8); assert.equal(short.step, 1); assert.equal(short.times[0], 0.5);
    const long = vs.plan({ kind: 'video', duration: 3600 });
    assert.equal(long.times.length, 600); assert.equal(long.step, 6); assert.ok(long.times[599] < 3600);
    assert.deepEqual(vs.plan({ kind: 'image' }), { step: 0, times: [0] });
  });

  await check('quadros vizinhos acima do corte viram um trecho com o melhor instante', async () => {
    const entry = { meta: { times: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5], step: 1, duration: 8 } };
    const m = vs.moments(entry, Float32Array.from([0.1, 0.3, 0.2, 0.32, 0.1, 0.1, 0.1, 0.29]), 0.28);
    assert.equal(m.length, 2);
    assert.deepEqual([m[0].start, m[0].end, m[0].time], [1, 4, 3.5]);
    assert.ok(Math.abs(m[0].score - 0.32) < 1e-3);
    assert.deepEqual([m[1].start, m[1].end], [7, 8]);
  });

  if (!HAS_MODEL) {
    console.log('  --  modelo ausente em .qa/addons-cache: indexação e busca reais NÃO foram verificadas');
    console.log(`verify-visual-search: ${passed} verificações ok (sem o modelo)`);
    return;
  }

  await check('o recurso instala da pasta local com tamanho e hash conferidos', async () => {
    addons.installAddon('search', { confirm: true });
    const st = await addons.waitAddonInstall('search');
    assert.equal(st.state, 'ready', JSON.stringify(st.error));
    assert.equal(st.diskBytes > 2.2e8, true);
  });

  await check('indexa em segundo plano e cada busca acha a metade certa do vídeo', async () => {
    const started = await vs.start(pid);
    assert.equal(started.state, 'running');
    const st = await vs.wait(pid);
    assert.equal(st.state, 'done'); assert.equal(st.indexed, 2); assert.equal(st.pending, 0); assert.deepEqual(st.failed, []);
    const bars = await vs.search(pid, { query: 'barras coloridas' });
    assert.equal(bars.hits[0]?.mediaName, 'duas-metades.mp4', JSON.stringify(bars.hits));
    assert.ok(bars.hits[0].start === 0 && bars.hits[0].end <= 4.5 && bars.hits[0].time < 4, `barras em ${bars.hits[0].start}–${bars.hits[0].end}`);
    const pz = await vs.search(pid, { query: 'pizza' });
    assert.equal(pz.hits[0]?.mediaName, 'duas-metades.mp4', JSON.stringify(pz.hits));
    assert.ok(pz.hits[0].start >= 3.5 && pz.hits[0].end === 8 && pz.hits[0].time > 4, `pizza em ${pz.hits[0].start}–${pz.hits[0].end}`);
  });

  await check('acha a imagem certa entre as mídias; sem nada parecido, volta vazio', async () => {
    const tx = await vs.search(pid, { query: 'táxi' });
    assert.equal(tx.hits[0]?.mediaName, 'taxi.png', JSON.stringify(tx.hits));
    assert.equal(tx.hits[0].kind, 'image');
    const none = await vs.search(pid, { query: 'cachorro correndo na praia' });
    assert.deepEqual(none.hits, [], `melhor ${none.best}`);
    const only = await vs.search(pid, { query: 'pizza', mediaNames: ['taxi.png'] });
    assert.ok(only.hits.every(h => h.mediaName === 'taxi.png'));
  });

  await check('não refaz o que está pronto; arquivo trocado refaz; cancelar não deixa índice pela metade', async () => {
    const again = await vs.start(pid);
    assert.notEqual(again.state, 'running'); assert.equal(again.pending, 0);
    const raw = path.join(storage.projectPaths(pid).raw, 'taxi.png');
    fs.copyFileSync(pizza, raw);
    assert.equal((await vs.status(pid)).pending, 1, 'arquivo trocado sai do índice');
    await vs.start(pid); await vs.wait(pid);
    const pz = await vs.search(pid, { query: 'pizza', mediaNames: ['taxi.png'] });
    assert.equal(pz.hits[0]?.mediaName, 'taxi.png', 'o índice novo enxerga a imagem nova');
    // cancelar no meio de uma mídia nova
    const long = path.join(OUT, 'longo.mp4');
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=10:d=120', '-c:v', 'libx264', '-preset', 'ultrafast', long]);
    await media.importLocalMedia(pid, long, { targetName: 'longo.mp4', proxy: false });
    await vs.start(pid);
    assert.equal(vs.cancel(pid), true);
    const st = await vs.wait(pid);
    assert.equal(st.state, 'cancelled'); assert.equal(st.pending, 1);
    const dir = path.join(storage.projectPaths(pid).analysis, 'visual-search');
    assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')), []);
  });

  await check('miniatura do instante é um JPEG e fica em cache', async () => {
    const f = await vs.thumb(pid, 'duas-metades.mp4', 6);
    const b = fs.readFileSync(f);
    assert.ok(b[0] === 0xff && b[1] === 0xd8 && b.length > 800);
    assert.equal(await vs.thumb(pid, 'duas-metades.mp4', 6), f);
    assert.throws(() => vs.thumb(pid, 'nao-existe.mp4', 0), /ausente/);
  });

  console.log(`verify-visual-search: ${passed} verificações ok`);
})().catch(err => { console.error('verify-visual-search FALHOU:', err); process.exit(1); });
