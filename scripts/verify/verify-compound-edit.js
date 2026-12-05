#!/usr/bin/env node
'use strict';
/**
 * Composto editável no lugar (fase 4 do relatório de 2026-11-30).
 * Confere que abrir um composto põe o conteúdo dele como a timeline aberta sem tocar a timeline de fora, que
 * concluir grava o conteúdo novo numa edição só (com mixagem nova, e desfazível), que o quadro de fora passa a
 * mostrar o que foi editado dentro, que descartar e "sem mudanças" não gravam nada, que um composto sem imagem é
 * recusado, e que o conteúdo não se perde se o composto sumir de fora enquanto estava aberto.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cmpedit-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const compound = require(path.join(ROOT, 'src/core/timeline/compound-service'));
const sequences = require(path.join(ROOT, 'src/core/timeline/sequences'));
const { createCanvas } = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const solid = (name, color) => { const cv = createCanvas(320, 180); const g = cv.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 320, 180); const f = path.join(OUT, name); fs.writeFileSync(f, cv.toBuffer('image/png')); return f; };
const centre = async (pid, t) => {
  const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), t, { width: 320, format: 'png' });
  const d = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
  return [d[0], d[1], d[2]];
};
const isRed = p => p[0] > 180 && p[1] < 80 && p[2] < 80;
const isBlue = p => p[2] > 180 && p[0] < 80;
const isGreen = p => p[1] > 150 && p[0] < 80 && p[2] < 80;

(async () => {
  const pid = storage.createProject({ title: 'QA composto por dentro', format: '16:9', resolution: '1080p', fps: 30 }).id;
  for (const [n, c] of [['red.png', '#ff0000'], ['blue.png', '#0000ff'], ['green.png', '#00c000']]) await media.importLocalMedia(pid, solid(n, c), { targetName: n, proxy: false });
  const ops = list => te.applyOperations(pid, list, { client: 'teste' });
  const track = te.getTimeline(pid).tracks.find(t => t.type === 'video').id;
  ops([
    { type: 'addClip', clipId: 'r', mediaName: 'red.png', trackId: track, start: 1, duration: 2 },
    { type: 'addClip', clipId: 'b', mediaName: 'blue.png', trackId: track, start: 3, duration: 2 },
    { type: 'addClip', clipId: 'fora', mediaName: 'green.png', trackId: track, start: 9, duration: 1 }
  ]);
  const made = await compound.createCompound(pid, { clipIds: ['r', 'b'], name: 'Abertura' }, { client: 'teste' });
  const outer = () => te.getTimeline(pid);
  const cmpClip = () => outer().clips.find(c => c.compound === made.compoundId);
  const outerFile = path.join(storage.projectPaths(pid).timelineRoot, 'timeline.json');

  let opened;
  await check('abrir: o conteúdo vira a timeline aberta, em tempo próprio, e a de fora não é tocada', () => {
    const before = fs.readFileSync(outerFile, 'utf8');
    opened = compound.openCompound(pid, { clipId: made.clipId });
    assert.equal(opened.active, opened.sequenceId);
    const seq = sequences.list(pid).sequences.find(s => s.id === opened.sequenceId);
    assert.deepEqual(seq.compound, { id: made.compoundId, parent: 'main' });
    assert.equal(seq.name, 'Abertura');
    const inner = te.getTimeline(pid);
    assert.deepEqual(inner.clips.map(c => [c.id, c.start, c.duration]).sort(), [['b', 2, 2], ['r', 0, 2]]);
    assert.equal(inner.revision, 'revision-1');
    assert.equal(inner.settings.width, 1920);
    assert.equal(fs.readFileSync(outerFile, 'utf8'), before);
  });

  await check('abrir de novo o mesmo composto volta para a edição em andamento', () => {
    ops([{ type: 'moveClip', clipId: 'b', start: 2.5 }]);
    sequences.activate(pid, 'main');
    const again = compound.openCompound(pid, { compoundId: made.compoundId });
    assert.equal(again.sequenceId, opened.sequenceId);
    assert.equal(again.reopened, true);
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'b').start, 2.5, 'a edição em andamento está lá');
    ops([{ type: 'moveClip', clipId: 'b', start: 2 }]);
  });

  await check('descartar: volta para fora sem gravar nada', async () => {
    const rev = (sequences.activate(pid, 'main'), outer().revision);
    sequences.activate(pid, opened.sequenceId);
    const r = await compound.closeCompound(pid, { discard: true }, { client: 'teste' });
    assert.equal(r.saved, false);
    assert.equal(r.active, 'main');
    assert.equal(outer().revision, rev);
    assert.ok(!r.sequences.some(s => s.compound), 'a sequência do composto saiu');
  });

  await check('concluir sem ter mudado nada não cria revisão', async () => {
    const rev = outer().revision;
    compound.openCompound(pid, { clipId: made.clipId });
    const r = await compound.closeCompound(pid, {}, { client: 'teste' });
    assert.equal(r.saved, false);
    assert.equal(outer().revision, rev);
  });

  const oldMix = cmpClip().mediaName;
  await check('editar por dentro e concluir: uma edição só fora, conteúdo e mixagem novos, clipe acompanha o tamanho', async () => {
    assert.ok(isRed(await centre(pid, 1.5)) && isBlue(await centre(pid, 3.5)), 'antes: vermelho e azul');
    const revN = outer().revisionNumber;
    compound.openCompound(pid, { clipId: made.clipId });
    // dentro: o vermelho sai, o verde entra no lugar e mais um no fim (o composto cresce de 4 s para 6 s)
    ops([{ type: 'deleteClips', clipIds: ['r'] }]);
    ops([{ type: 'addClip', clipId: 'g', mediaName: 'green.png', trackId: te.getTimeline(pid).clips.find(c => c.id === 'b').trackId, start: 0, duration: 2 },
      { type: 'addClip', clipId: 'g2', mediaName: 'green.png', trackId: te.getTimeline(pid).clips.find(c => c.id === 'b').trackId, start: 4, duration: 2 }]);
    const r = await compound.closeCompound(pid, {}, { client: 'teste' });
    assert.equal(r.saved, true);
    assert.equal(r.active, 'main');
    assert.equal(outer().revisionNumber, revN + 1, 'uma revisão');
    const data = outer().compounds[made.compoundId];
    assert.deepEqual(data.clips.map(c => c.id).sort(), ['b', 'g', 'g2']);
    assert.equal(data.duration, 6);
    const c = cmpClip();
    assert.equal(c.duration, 6, 'mostrava o composto inteiro: acompanha');
    assert.equal(c.start, 1);
    assert.notEqual(c.mediaName, oldMix, 'mixagem nova');
    assert.ok(fs.existsSync(path.join(storage.projectPaths(pid).raw, c.mediaName)));
    assert.ok(!sequences.list(pid).sequences.some(s => s.compound));
  });

  await check('o quadro de fora mostra o que foi editado dentro', async () => {
    assert.ok(isGreen(await centre(pid, 1.5)), 'onde era vermelho agora é verde');
    assert.ok(isBlue(await centre(pid, 3.5)));
    assert.ok(isGreen(await centre(pid, 6)), 'o trecho novo aparece');
  });

  await check('desfazer fora volta o conteúdo e a mixagem de antes', async () => {
    te.undo(pid, { client: 'teste' });
    assert.deepEqual(outer().compounds[made.compoundId].clips.map(c => c.id).sort(), ['b', 'r']);
    assert.equal(cmpClip().mediaName, oldMix);
    assert.equal(cmpClip().duration, 4);
    assert.ok(isRed(await centre(pid, 1.5)));
    te.redo(pid, { client: 'teste' });
    assert.equal(cmpClip().duration, 6);
  });

  await check('o clipe não cresce por cima do vizinho, e um recorte continua recorte', async () => {
    ops([{ type: 'moveClip', clipId: 'fora', start: 8 }]); // vizinho a 1 s do fim do composto
    compound.openCompound(pid, { clipId: made.clipId });
    const tr = te.getTimeline(pid).clips[0].trackId;
    ops([{ type: 'addClip', clipId: 'g3', mediaName: 'green.png', trackId: tr, start: 6, duration: 4 }]);
    await compound.closeCompound(pid, {}, { client: 'teste' });
    assert.equal(outer().compounds[made.compoundId].duration, 10);
    assert.equal(cmpClip().duration, 7, 'cresce só até o vizinho');
    const all = outer().clips.filter(c => c.trackId === cmpClip().trackId).sort((a, b) => a.start - b.start);
    for (let i = 1; i < all.length; i++) assert.ok(all[i].start >= all[i - 1].start + all[i - 1].duration - 0.001, 'sem sobreposição');
  });

  await check('composto sem imagem é recusado e o usuário continua dentro', async () => {
    compound.openCompound(pid, { clipId: made.clipId });
    ops([{ type: 'deleteClips', clipIds: te.getTimeline(pid).clips.map(c => c.id) }]);
    await assert.rejects(compound.closeCompound(pid, {}, { client: 'teste' }), e => e.code === 'COMPOUND_EMPTY');
    assert.ok(sequences.list(pid).sequences.find(s => s.active).compound, 'ainda dentro');
    await compound.closeCompound(pid, { discard: true }, { client: 'teste' });
    assert.equal(outer().compounds[made.compoundId].clips.length, 4, 'nada mudou fora');
  });

  await check('se o composto some de fora enquanto estava aberto, o conteúdo fica como sequência comum', async () => {
    const open = compound.openCompound(pid, { clipId: made.clipId });
    ops([{ type: 'deleteClips', clipIds: ['g3'] }]);
    sequences.activate(pid, 'main');
    compound.breakCompound(pid, { clipId: cmpClip().id }, { client: 'teste' });
    await assert.rejects(compound.closeCompound(pid, { sequenceId: open.sequenceId }, { client: 'teste' }), e => e.code === 'COMPOUND_GONE');
    const kept = sequences.list(pid).sequences.find(s => s.id === open.sequenceId);
    assert.ok(kept && !kept.compound, 'virou sequência comum');
    sequences.activate(pid, open.sequenceId);
    assert.deepEqual(te.getTimeline(pid).clips.map(c => c.id).sort(), ['b', 'g', 'g2'], 'o que foi editado está lá');
  });

  await check('MCP e editor: abrir e concluir estão ligados', async () => {
    const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
    const agent = { clientName: 'agente-teste', transport: 'stdio', scopes: ['read', 'edit'] };
    sequences.activate(pid, 'main');
    const ids = te.getTimeline(pid).clips.filter(c => c.mediaName && !c.compound).slice(0, 2).map(c => c.id);
    const m = await executeMcpTool('timeline_compound', { projectId: pid, clipIds: ids }, agent);
    const o = await executeMcpTool('timeline_compound', { projectId: pid, mode: 'open', clipId: m.clipId }, agent);
    assert.equal(o.editing, m.compoundId);
    const c = await executeMcpTool('timeline_compound', { projectId: pid, mode: 'close', discard: true }, agent);
    assert.equal(c.active, 'main');
    const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(read('web/editor/js/timeline.js').includes("ev.target.closest('.clip.cmp')"), 'duplo clique abre');
    assert.ok(read('web/editor/js/sequences.js').includes('leaveCompound()'), 'Concluir na faixa de abas');
    assert.ok(read('web/editor/js/store.js').includes('/compound/close'), 'store fecha pelo servidor');
    assert.ok(read('frontend/editor/panels/inspector/CompoundSection.tsx').includes('Editar por dentro'), 'botão no inspector');
  });

  console.log(`\nverify-compound-edit: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} });
