#!/usr/bin/env node
'use strict';
/**
 * Nome que a pessoa vê para a mídia guardada no projeto (biblioteca) e rótulo automático dos clipes (timeline).
 *   - só sai o prefixo do envio ("m-<12 hex>_", "seg-…_", "vo-…_"): o vídeo de celular Samsung
 *     "20241207_153012.mp4" aparecia como "153012.mp4", porque um segundo corte tirava qualquer "hex_" do começo;
 *   - o índice com o nome da regra antiga é refeito na listagem; nome próprio (narração gravada) fica;
 *   - clipe inserido pelo agente ou pelas ferramentas, sem rótulo, leva o nome de exibição, não o nome guardado;
 *   - na leitura da timeline, rótulos automáticos antigos (o nome guardado ou o da regra antiga) viram o nome de
 *     exibição; rótulo dado por alguém não muda;
 *   - nome longo (vídeo baixado com o título) encurta antes da extensão: antes perdia o ".mp4" e era recusado;
 *   - o arquivo é guardado em ASCII, mas a biblioteca mostra o nome com que foi enviado ou importado ("Gravação…");
 *   - importado pelo caminho (agente): outro arquivo com o mesmo nome (C0001.MP4 de duas câmeras) não sobrescreve o
 *     primeiro, e o mesmo arquivo importado de novo não duplica.
 * Arquivos de mentira com o índice já preenchido (mesmo tamanho e data, então ninguém sonda de novo); só a
 * importação pelo caminho sonda o arquivo copiado, que sai ilegível e é listado do mesmo jeito.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const OUT = makeTempDir('cs-medianames-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';

const { storage } = require('../../src/core/storage');
const { mediaService } = require('../../src/core/media/media-service');
const { timelineEngine } = require('../../src/core/timeline/timeline-engine');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

const SAMSUNG = 'm-f5112a4ef97b_20241207_153012.mp4';
const PLAIN = 'm-263af14351c7_tutorial.mp4';
const VOICE = 'vo-0123456789ab_narracao.wav';

(async () => {
  const project = storage.createProject({ title: 'Nomes', fps: 30 });
  const pid = project.id;
  const raw = storage.projectPaths(pid).raw;
  fs.mkdirSync(raw, { recursive: true });
  const index = {};
  for (const [name, extra] of [[SAMSUNG, { displayName: '153012.mp4' }], [PLAIN, { displayName: 'tutorial.mp4' }],
    [VOICE, { displayName: 'Narração 1', origin: 'recorded-voiceover' }]]) {
    const file = path.join(raw, name);
    fs.writeFileSync(file, `não é mídia: ${name}`);
    const st = fs.statSync(file);
    const audio = name.endsWith('.wav');
    index[name] = { name, bytes: st.size, mtimeMs: st.mtimeMs, sha256: 'x', fingerprint: `fp-${name}`, missing: false,
      video: false, audio: true, duration: 10, kind: audio ? 'audio' : 'video', isImage: false, ...extra };
  }
  mediaService.saveIndex(pid, index);

  await check('biblioteca: nome da regra antiga refeito, nome próprio mantido', async () => {
    const list = await mediaService.listMedia(pid);
    const shown = Object.fromEntries(list.map(m => [m.name, m.displayName]));
    assert.equal(shown[SAMSUNG], '20241207_153012.mp4');
    assert.equal(shown[PLAIN], 'tutorial.mp4');
    assert.equal(shown[VOICE], 'Narração 1');
    assert.equal(mediaService.loadIndex(pid)[SAMSUNG].displayName, '20241207_153012.mp4', 'gravado no índice');
  });

  await check('clipe sem rótulo leva o nome de exibição', async () => {
    timelineEngine.applyOperations(pid, [
      { type: 'addMedia', clipId: 'a', mediaName: SAMSUNG, trackId: 'a1', start: 0, duration: 2 },
      { type: 'addMedia', clipId: 'b', mediaName: VOICE, trackId: 'a1', start: 2, duration: 2 },
      { type: 'addMedia', clipId: 'c', mediaName: 'm-aaaaaaaaaaaa_sem-indice.wav', trackId: 'a1', start: 4, duration: 2 },
      { type: 'addMedia', clipId: 'd', mediaName: PLAIN, trackId: 'a1', start: 6, duration: 2, label: 'Abertura' }
    ]);
    const labels = Object.fromEntries(timelineEngine.getTimeline(pid).clips.map(c => [c.id, c.label]));
    assert.deepEqual(labels, { a: '20241207_153012.mp4', b: 'Narração 1', c: 'sem-indice.wav', d: 'Abertura' });
  });

  await check('rótulos automáticos antigos viram o nome de exibição na leitura', async () => {
    const file = timelineEngine.getTimelineFilePath(pid);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    const set = (id, label) => { stored.clips.find(c => c.id === id).label = label; };
    set('a', '153012.mp4'); set('c', 'm-aaaaaaaaaaaa_sem-indice.wav'); set('d', 'Abertura');
    fs.writeFileSync(file, JSON.stringify(stored));
    const labels = Object.fromEntries(timelineEngine.getTimeline(pid).clips.map(c => [c.id, c.label]));
    assert.deepEqual(labels, { a: '20241207_153012.mp4', b: 'Narração 1', c: 'sem-indice.wav', d: 'Abertura' });
  });

  await check('nome longo encurta antes da extensão (não vira "formato não suportado")', async () => {
    const { cleanFileName } = require('../../src/core/lib/ids');
    const long = cleanFileName(`Como editar vídeos para o YouTube — tutorial completo para iniciantes, passo a passo, do zero ao avançado (2024) [1080p].mp4`);
    assert.ok(long.length <= 110 && long.endsWith('.mp4'), long);
    const stored = cleanFileName('Como editar vídeos para o YouTube — tutorial completo para iniciantes, passo a passo (2024).mp4', 'video.mp4', 80);
    assert.ok(stored.length <= 80 && stored.endsWith('.mp4'), `envio guarda até 80: ${stored}`);
    assert.equal(cleanFileName('Gravação da reunião.mp4'), 'Gravacao_da_reuniao.mp4', 'nome curto como antes');
    assert.equal(cleanFileName('a'.repeat(200)).length, 110, 'sem extensão, como antes');
  });

  await check('enviado com acento: guardado em ASCII, mostrado como enviado', async () => {
    const stored = 'm-bbbbbbbbbbbb_Gravacao_da_reuniao.mp4';
    fs.writeFileSync(path.join(raw, stored), 'não é mídia');
    const known = { [stored]: { video: false, audio: true, duration: 3, uploadName: 'Gravação da reunião.mp4' } };
    const item = (await mediaService.listMedia(pid, { known })).find(m => m.name === stored);
    assert.equal(item.displayName, 'Gravação da reunião.mp4');
    const again = (await mediaService.listMedia(pid)).find(m => m.name === stored);
    assert.equal(again.displayName, 'Gravação da reunião.mp4', 'fica no índice');
  });

  await check('importado pelo caminho (agente): mostrado com o nome do arquivo', async () => {
    const src = path.join(OUT, 'Entrevista com João.mp4');
    fs.writeFileSync(src, 'não é mídia');
    const res = await mediaService.importLocalMedia(pid, src, { proxy: false });
    assert.equal(res.media.name, 'Entrevista_com_Joao.mp4');
    assert.equal(res.media.displayName, 'Entrevista com João.mp4');
    assert.equal((await mediaService.listMedia(pid)).find(m => m.name === res.media.name).displayName, 'Entrevista com João.mp4');
  });

  await check('duas câmeras com o mesmo nome (C0001.MP4) convivem; importar de novo não duplica', async () => {
    const a = path.join(OUT, 'camA', 'C0001.MP4'), b = path.join(OUT, 'camB', 'C0001.MP4');
    for (const [f, t] of [[a, 'câmera A'], [b, 'câmera B']]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); }
    const ra = (await mediaService.importLocalMedia(pid, a, { proxy: false })).media;
    const rb = (await mediaService.importLocalMedia(pid, b, { proxy: false })).media;
    assert.notEqual(ra.name, rb.name, 'a segunda câmera não sobrescreve a primeira');
    assert.equal(fs.readFileSync(path.join(raw, ra.name), 'utf8'), 'câmera A');
    assert.equal(fs.readFileSync(path.join(raw, rb.name), 'utf8'), 'câmera B');
    assert.equal(rb.displayName, 'C0001.MP4 (camB)', 'a pasta distingue na biblioteca');
    assert.equal((await mediaService.importLocalMedia(pid, a, { proxy: false })).media.name, ra.name, 'A de novo: mesmo nome');
    const againB = (await mediaService.importLocalMedia(pid, b, { proxy: false })).media;
    assert.equal(againB.name, rb.name, 'B de novo: mesmo nome');
    assert.equal(againB.displayName, 'C0001.MP4 (camB)', 'B de novo: mesmo nome de exibição');
    assert.equal(fs.readdirSync(raw).filter(n => /C0001\.MP4$/i.test(n)).length, 2);
  });

  console.log(`verify-media-names: ${passed} verificações OK`);
})().catch(err => { console.error(err); process.exitCode = 1; });
