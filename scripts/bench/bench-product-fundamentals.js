#!/usr/bin/env node
'use strict';

/**
 * Medição dos fundamentos de uso frequente (sem rede, workspace isolado).
 *
 *   node scripts/bench/bench-product-fundamentals.js [--out <pasta>] [--keep] [--media <video>] [--clips 2000]
 *
 * Mede: operações de timeline num projeto longo (1 op, lote, undo), coleta de camadas por quadro
 * (o custo que preview e exportação pagam a cada quadro) e a exportação de um corte típico com a
 * decomposição do tempo por etapa (decodificação, composição, leitura de pixels, codificação).
 * Não altera projetos reais: CREATIVE_STUDIO_STORAGE aponta para a pasta de saída.
 */
const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const ROOT = path.resolve(__dirname, '../..');
const qa = require('../verify/lib/qa');
const OUT = qa.outDir('bench-product-fundamentals');
const MEDIA = arg('media') ? path.resolve(arg('media')) : qa.fixture('editorial/pilot-raw.mp4');
const CLIPS = Number(arg('clips', 2000));
const EXPORT_SECONDS = Number(arg('export-seconds', 20));
fs.mkdirSync(OUT, { recursive: true });
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';

const core = require('../../src/core');
const { timelineEngine, mediaService, storage, compositor } = core;
const results = { at: new Date().toISOString(), media: path.relative(ROOT, MEDIA), clips: CLIPS };
const ms = (a) => Math.round((performance.now() - a) * 10) / 10;
const stat = arr => { const s = [...arr].sort((a, b) => a - b); return { median: s[Math.floor(s.length / 2)], p90: s[Math.floor(s.length * 0.9)], max: s[s.length - 1] }; };

async function main() {
  const project = storage.createProject({ title: 'bench-fundamentals', format: '16:9', resolution: '1080p', fps: 30 });
  const pid = project.id;
  let t = performance.now();
  await mediaService.importLocalMedia(pid, MEDIA);
  results.importMs = ms(t);
  const mediaName = path.basename(MEDIA);
  const info = mediaService.lookupMediaSync(pid, mediaName);

  /* ---------- projeto longo: corte de fala em muitos pedaços + legendas por frase ---------- */
  const ops = [];
  const caps = [];
  const pieces = Math.floor(CLIPS / 2);
  const span = Math.max(0.5, (info.duration - 1) / pieces);
  let cursor = 0;
  for (let i = 0; i < pieces; i++) {
    const inPoint = (i * span) % Math.max(1, info.duration - span);
    ops.push({ type: 'addClip', trackId: 'v1', mediaName, start: cursor, inPoint, duration: span * 0.9 });
    caps.push({ text: `Legenda ${i} palavra`, start: cursor, duration: span * 0.9, words: [{ w: 'Legenda', t: 0, d: span * 0.3 }, { w: String(i), t: span * 0.3, d: span * 0.3 }, { w: 'palavra', t: span * 0.6, d: span * 0.3 }] });
    cursor += span * 0.9;
  }
  // legendas por palavra ancoradas à fala (o caso real de uma edição com transcrição)
  ops.push({ type: 'addCaptions', captions: caps });
  t = performance.now();
  timelineEngine.applyOperations(pid, ops, { client: 'bench' });
  results.buildLongProjectMs = ms(t);
  const tl = timelineEngine.getTimeline(pid);
  results.longProject = { clips: tl.clips.length, duration: tl.duration, timelineBytes: fs.statSync(timelineEngine.getTimelineFilePath(pid)).size };

  // 1 operação (o gesto mais comum: mover/aparar/split de um clipe)
  const single = [];
  for (let i = 0; i < 8; i++) {
    const cur = timelineEngine.getTimeline(pid);
    const clip = cur.clips.filter(c => c.trackId === 'v1')[50 + i];
    t = performance.now();
    timelineEngine.applyOperations(pid, [{ type: 'trim', clipId: clip.id, duration: clip.duration - 0.05 }], { client: 'bench' });
    single.push(ms(t));
  }
  results.singleOpMs = stat(single);

  // lote de 60 operações (o padrão de um agente aplicando um plano de cortes)
  const cur = timelineEngine.getTimeline(pid);
  const batch = cur.clips.filter(c => c.trackId === 'v1').slice(100, 160).map(c => ({ type: 'trim', clipId: c.id, duration: c.duration - 0.02 }));
  t = performance.now();
  timelineEngine.applyOperations(pid, batch, { client: 'bench' });
  results.batch60OpsMs = ms(t);

  t = performance.now();
  timelineEngine.undo(pid, { client: 'bench' });
  results.undoMs = ms(t);

  t = performance.now();
  for (let i = 0; i < 5; i++) timelineEngine.getTimeline(pid);
  results.getTimelineMs = Math.round(ms(t) / 5 * 10) / 10;

  // custo por quadro de coletar camadas e áudio audível (preview e exportação pagam isso a cada quadro)
  const big = timelineEngine.getTimeline(pid);
  const collect = [];
  for (let i = 0; i < 300; i++) {
    const tt = (i / 300) * big.duration;
    const a = performance.now();
    compositor.collectLayers(big, tt);
    if (compositor.collectAudible) compositor.collectAudible(big, tt);
    collect.push(performance.now() - a);
  }
  results.collectPerFrameMs = Object.fromEntries(Object.entries(stat(collect)).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));

  if (arg('only') === 'timeline') { console.log(JSON.stringify(results, null, 2)); return; }
  /* ---------- exportação de um corte típico (vídeo + legendas + áudio) ---------- */
  const exp = storage.createProject({ title: 'bench-export', format: '16:9', resolution: '1080p', fps: 30 });
  await mediaService.importLocalMedia(exp.id, MEDIA);
  const eops = [];
  let c2 = 0;
  for (let i = 0; i < 6; i++) {
    const d = EXPORT_SECONDS / 6;
    eops.push({ type: 'addClip', trackId: 'v1', mediaName, start: c2, inPoint: 2 + i * 9, duration: d });
    eops.push({ type: 'addClip', trackId: 'cap1', text: `Trecho ${i + 1}: legenda de exemplo`, start: c2, duration: d });
    c2 += d;
  }
  timelineEngine.applyOperations(exp.id, eops, { client: 'bench' });
  const etl = timelineEngine.getTimeline(exp.id);
  const exporter = require('../../src/core/export/frame-exporter');
  const outFile = path.join(OUT, 'bench-export.mp4');
  const runs = [];
  for (const prefetch of [false, true]) {
    const a = performance.now();
    const r = await exporter.exportTimelineToFile(exp.id, etl, outFile, { width: 1920, height: 1080, fps: 30, quality: 'standard', encoder: arg('encoder', 'auto'), prefetch });
    runs.push({ prefetch, wallMs: ms(a), realtimeFactor: Math.round((etl.duration * 1000 / ms(a)) * 100) / 100, phaseMs: r.phaseMs, decoders: r.decoders, encoder: r.encoder });
  }
  results.export = { seconds: etl.duration, cuts: 6, runs };
  fs.writeFileSync(path.join(OUT, `bench-${Date.now()}.json`), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}

main().catch(err => { console.error(err); process.exitCode = 1; });
