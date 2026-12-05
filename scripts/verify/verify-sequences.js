#!/usr/bin/env node
'use strict';
/**
 * Várias timelines por projeto (fase 4 do relatório de 2026-11-30).
 * Confere que um projeto de uma timeline só continua igual, que cada sequência tem clipes, formato e histórico
 * próprios, que trocar só muda o ponteiro (nada é movido), que a cópia começa do zero, que uma edição pensada para
 * outra sequência é recusada, que excluir guarda a pasta, e que o MCP e o editor estão ligados.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-seq-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const sequences = require(path.join(ROOT, 'src/core/timeline/sequences'));
const feed = require(path.join(ROOT, 'src/core/project/change-feed'));
const { createCanvas } = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const ids = pid => te.getTimeline(pid).clips.map(c => c.id).sort();

(async () => {
  const pid = storage.createProject({ title: 'QA sequências', format: '16:9', resolution: '1080p', fps: 30 }).id;
  const cv = createCanvas(320, 180); const g = cv.getContext('2d'); g.fillStyle = '#39c'; g.fillRect(0, 0, 320, 180);
  fs.writeFileSync(path.join(OUT, 'azul.png'), cv.toBuffer('image/png'));
  await media.importLocalMedia(pid, path.join(OUT, 'azul.png'), { targetName: 'azul.png', proxy: false });
  const track = te.getTimeline(pid).tracks.find(t => t.type === 'video').id;
  const ops = (list, extra = {}) => te.applyOperations(pid, list, { client: 'teste', ...extra });
  const add = (clipId, start) => ops([{ type: 'addClip', clipId, mediaName: 'azul.png', trackId: track, start, duration: 2 }]);
  add('a1', 0); add('a2', 2);
  const root = storage.projectPaths(pid).timelineRoot;

  await check('projeto de uma timeline só: nada muda no disco nem nos caminhos', () => {
    const paths = storage.projectPaths(pid);
    assert.equal(paths.sequence, 'main');
    assert.equal(paths.timeline, paths.timelineRoot);
    assert.ok(!fs.existsSync(path.join(root, 'sequences.json')), 'sem arquivo de sequências até criar uma');
    const l = sequences.list(pid);
    assert.equal(l.active, 'main');
    assert.equal(l.sequences.length, 1);
    assert.equal(l.sequences[0].clipCount, 2);
  });

  const mainRevision = te.getTimeline(pid).revision;
  let vertical;
  await check('sequência vazia em outro formato: clipes, formato e histórico próprios', () => {
    vertical = sequences.create(pid, { name: 'Vertical', from: 'empty', aspectRatio: '9:16' });
    assert.equal(vertical.active, vertical.id);
    const tl = te.getTimeline(pid);
    assert.equal(tl.clips.length, 0);
    assert.equal(tl.revision, 'revision-1');
    assert.equal(tl.settings.aspectRatio, '9:16');
    assert.ok(tl.settings.height > tl.settings.width, 'em pé');
    assert.deepEqual(tl.tracks.map(t => t.type), te.getTimeline(pid).tracks.map(t => t.type));
    add('v1', 0);
    assert.deepEqual(ids(pid), ['v1']);
    const paths = storage.projectPaths(pid);
    assert.equal(paths.timeline, path.join(root, 'sequences', vertical.id));
    assert.ok(fs.existsSync(path.join(paths.revisions, 'revision-2.json')), 'revisões na pasta da sequência');
  });

  await check('trocar de sequência só muda o ponteiro: a primeira está intacta, com a revisão dela', () => {
    const mainFile = path.join(root, 'timeline.json');
    const before = fs.readFileSync(mainFile, 'utf8');
    sequences.activate(pid, 'main');
    assert.equal(fs.readFileSync(mainFile, 'utf8'), before, 'arquivo da primeira não foi tocado');
    assert.deepEqual(ids(pid), ['a1', 'a2']);
    assert.equal(te.getTimeline(pid).revision, mainRevision);
    assert.equal(te.getTimeline(pid).settings.aspectRatio, '16:9');
    sequences.activate(pid, vertical.id);
    assert.deepEqual(ids(pid), ['v1']);
  });

  await check('desfazer vale só para a sequência aberta', () => {
    te.undo(pid, { client: 'teste' });
    assert.deepEqual(ids(pid), [], 'desfez o clipe da vertical');
    sequences.activate(pid, 'main');
    assert.deepEqual(ids(pid), ['a1', 'a2'], 'a primeira não desfez nada');
    te.undo(pid, { client: 'teste' });
    assert.deepEqual(ids(pid), ['a1']);
    te.redo(pid, { client: 'teste' });
    assert.deepEqual(ids(pid), ['a1', 'a2']);
  });

  let copy;
  await check('cópia: mesmos clipes, revisão 1, sem o histórico da origem, e independente', () => {
    copy = sequences.create(pid, { from: 'main' });
    assert.equal(copy.name, 'Principal (cópia)');
    const tl = te.getTimeline(pid);
    assert.deepEqual(ids(pid), ['a1', 'a2']);
    assert.equal(tl.revision, 'revision-1');
    assert.deepEqual(tl.history, { undo: [], redo: [] });
    ops([{ type: 'deleteClips', clipIds: ['a2'] }]);
    assert.deepEqual(ids(pid), ['a1']);
    sequences.activate(pid, 'main');
    assert.deepEqual(ids(pid), ['a1', 'a2'], 'a origem não mudou');
    const again = sequences.create(pid, { from: 'main', activate: false });
    assert.equal(again.name, 'Principal (cópia) 2', 'nome repetido ganha número');
    assert.equal(again.active, 'main', 'activate=false não abre');
    sequences.remove(pid, again.id);
  });

  await check('edição pensada para outra sequência é recusada, mesmo com a revisão coincidindo', () => {
    sequences.activate(pid, vertical.id);
    const rev = te.getTimeline(pid).revision;
    assert.throws(() => ops([{ type: 'addClip', clipId: 'x', mediaName: 'azul.png', trackId: track, start: 9, duration: 1 }], { sequence: 'main', expectedRevision: rev }), e => e.code === 'SEQUENCE_CHANGED' && e.activeSequence === vertical.id);
    assert.throws(() => te.undo(pid, { client: 'teste', sequence: 'main' }), e => e.code === 'SEQUENCE_CHANGED');
    assert.ok(!ids(pid).includes('x'), 'nada foi gravado');
    ops([{ type: 'addClip', clipId: 'v2', mediaName: 'azul.png', trackId: track, start: 0, duration: 1 }], { sequence: vertical.id, expectedRevision: rev });
    assert.ok(ids(pid).includes('v2'));
  });

  await check('o editor é avisado da troca e as revisões novas continuam chegando', () => {
    const events = [];
    const off = feed.subscribe(pid, e => events.push(e));
    try {
      sequences.activate(pid, 'main'); // revisão alta
      add('a3', 4);
      sequences.activate(pid, vertical.id); // revisão baixa: o aviso não pode ser engolido
      add('v3', 4);
      const kinds = events.map(e => e.kind);
      assert.equal(kinds.filter(k => k === 'sequence').length, 2);
      assert.equal(kinds.filter(k => k === 'timeline').length, 2, 'cada edição avisou, nas duas sequências');
      assert.equal(events.filter(e => e.kind === 'sequence').pop().active, vertical.id);
    } finally { off(); }
  });

  await check('renomear, listar e excluir: a primeira não sai e a pasta excluída fica guardada', () => {
    sequences.rename(pid, vertical.id, '  Corte   vertical ');
    const l = sequences.list(pid);
    const v = l.sequences.find(s => s.id === vertical.id);
    assert.equal(v.name, 'Corte vertical');
    assert.equal(v.aspectRatio, '9:16');
    assert.ok(v.active && v.clipCount >= 1);
    assert.throws(() => sequences.remove(pid, 'main'), /primeira/);
    assert.throws(() => sequences.activate(pid, 'nao-existe'), /não encontrada/);
    const after = sequences.remove(pid, vertical.id);
    assert.equal(after.active, 'main', 'excluir a aberta volta para a primeira');
    assert.deepEqual(ids(pid), ['a1', 'a2', 'a3']);
    assert.ok(!fs.existsSync(path.join(root, 'sequences', vertical.id)));
    assert.equal(fs.readdirSync(path.join(root, 'sequences', '.removed')).filter(n => n.startsWith(vertical.id)).length, 1, 'pasta recuperável');
    assert.deepEqual(after.sequences.map(s => s.id), ['main', copy.id]);
  });

  await check('outro processo trocando a sequência: os caminhos acompanham sem reiniciar', async () => {
    // como o MCP stdio faria: só o arquivo muda, sem passar pelo módulo deste processo
    const file = path.join(root, 'sequences.json');
    const index = JSON.parse(fs.readFileSync(file, 'utf8'));
    index.active = copy.id;
    fs.writeFileSync(file, JSON.stringify(index));
    await new Promise(r => setTimeout(r, 320));
    assert.equal(storage.projectPaths(pid).sequence, copy.id);
    assert.deepEqual(ids(pid), ['a1'], 'timeline da cópia, não o cache da anterior');
    add('c9', 6);
    assert.deepEqual(ids(pid), ['a1', 'c9']);
    sequences.activate(pid, 'main');
    assert.deepEqual(ids(pid), ['a1', 'a2', 'a3']);
  });

  await check('MCP: project sequences / sequence-create / sequence-open pela superfície pública', async () => {
    const surface = require(path.join(ROOT, 'src/mcp/surface'));
    const src = fs.readFileSync(path.join(ROOT, 'src/mcp/surface.js'), 'utf8');
    for (const a of ['sequences:', "'sequence-create'", "'sequence-open'", "'sequence-rename'", "'sequence-remove'"]) assert.ok(src.includes(a), a);
    assert.ok(surface, 'superfície carrega');
    const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
    const agent = { scopes: ['read', 'edit', 'render', 'admin'], clientName: 'teste', transport: 'test' };
    const made = await executeMcpTool('project_sequences', { action: 'create', projectId: pid, name: 'Teaser', from: 'empty' }, agent);
    assert.equal(made.active, made.id);
    const listed = await executeMcpTool('project_sequences', { action: 'list', projectId: pid }, agent);
    assert.ok(listed.sequences.some(s => s.name === 'Teaser' && s.active));
    await executeMcpTool('project_sequences', { action: 'open', projectId: pid, sequenceId: 'main' }, agent);
    assert.equal(sequences.activeId(pid), 'main');
    await assert.rejects(() => executeMcpTool('project_sequences', { action: 'open', projectId: pid }, agent), /sequenceId/);
  });

  await check('o editor tem as abas e manda a sequência em cada edição', () => {
    const store = fs.readFileSync(path.join(ROOT, 'web/editor/js/store.js'), 'utf8');
    const tl = fs.readFileSync(path.join(ROOT, 'web/editor/js/timeline.js'), 'utf8');
    const rt = fs.readFileSync(path.join(ROOT, 'web/editor/js/realtime.js'), 'utf8');
    assert.ok(tl.includes('sequenceStrip()'), 'faixa de abas na timeline');
    assert.ok(store.includes('sequence: state.sequences?.active'), 'edição diz a sequência');
    assert.ok(store.includes("code === 'SEQUENCE_CHANGED'"), 'recusa vira troca de timeline');
    assert.ok(rt.includes("addEventListener('sequence'"), 'acompanha a troca feita por outro');
  });

  console.log(`\nverify-sequences: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} });
