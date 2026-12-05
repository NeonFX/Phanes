#!/usr/bin/env node
'use strict';
/**
 * Quadro ligado aos vídeos: a etapa de cada projeto (ideia → gravado → editando → exportado → agendado → publicado)
 * é deduzida do próprio projeto, aparece no cartão do quadro (kanban_board get → projectStage) e na lista de projetos.
 * Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-stage-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const stage = require(path.join(ROOT, 'src/core/project/production-stage'));
const organizer = require(path.join(ROOT, 'src/core/project/organizer'));
const { storage } = require(path.join(ROOT, 'src/core/storage'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const ctx = (exportsBy = {}, pubs = {}) => ({ exportsBy: new Map(Object.entries(exportsBy).map(([id, info]) => [`${id}:main`, info])), pubs });

try {
  check('etapas a partir dos fatos do projeto', () => {
    assert.equal(stage.stageOf({ id: 'p', mediaCount: 0, clipCount: 0 }, ctx()).id, 'idea');
    assert.equal(stage.stageOf({ id: 'p', mediaCount: 2, clipCount: 0 }, ctx()).id, 'recorded');
    assert.equal(stage.stageOf({ id: 'p', mediaCount: 2, clipCount: 5, revision: 3 }, ctx()).id, 'editing');
    const exported = stage.stageOf({ id: 'p', mediaCount: 2, clipCount: 5, revision: 3 }, ctx({ p: { at: '2026-11-28T10:00:00Z', revision: 3 } }));
    assert.equal(exported.id, 'exported');
    assert.equal(exported.label, 'Exportado');
  });

  check('exportado antes da última edição volta a "editando", marcado', () => {
    const st = stage.stageOf({ id: 'p', mediaCount: 2, clipCount: 5, revision: 4 }, ctx({ p: { at: '2026-11-28T10:00:00Z', revision: 3 } }));
    assert.equal(st.id, 'editing');
    assert.equal(st.exportStale, true);
  });

  check('publicação manda: agendado e publicado passam na frente', () => {
    assert.equal(stage.stageOf({ id: 'p', mediaCount: 1, clipCount: 1 }, ctx({}, { p: { scheduled: true } })).id, 'scheduled');
    assert.equal(stage.stageOf({ id: 'p', mediaCount: 1, clipCount: 1 }, ctx({}, { p: { scheduled: true, published: true } })).id, 'published');
    assert.deepEqual(stage.STAGES.map(s => s.id), ['idea', 'script', 'recorded', 'editing', 'exported', 'scheduled', 'published']);
  });

  check('vídeo vazio com roteiro escrito está na etapa Roteiro, e o cartão já vem com o texto', () => {
    const project = storage.createProject({ title: 'Do roteiro' });
    const doc = organizer.createScript({ title: 'Do roteiro', body: '# Gancho\nUma fala de verdade.', projectId: project.id }, 'teste').script;
    assert.equal(stage.stageForProject(project.id).id, 'script');
    const card = organizer.addCard({ title: 'Do roteiro', projectId: project.id }, 'teste').card;
    assert.equal(card.scriptId, doc.id);
    assert.equal(card.projectStage.id, 'script');
    // roteiro sem texto não muda a etapa
    const empty = storage.createProject({ title: 'Vazio' });
    organizer.createScript({ title: 'Vazio', body: '', projectId: empty.id }, 'teste');
    assert.equal(stage.stageForProject(empty.id).id, 'idea');
    // com mídia, a etapa do vídeo manda
    fs.writeFileSync(path.join(storage.projectPaths(project.id).raw, 'take1.mp4'), 'x');
    assert.equal(stage.stageForProject(project.id).id, 'recorded');
  });

  check('o cartão do quadro traz a etapa real do vídeo ligado', () => {
    const project = storage.createProject({ title: 'Vídeo do teste' });
    const card = organizer.addCard({ title: 'Vídeo do teste', projectId: project.id }, 'teste').card;
    assert.equal(card.projectStage.id, 'idea');
    // mídia importada: o mesmo cartão passa a "gravado", sem ninguém mexer no quadro
    fs.writeFileSync(path.join(storage.projectPaths(project.id).raw, 'take1.mp4'), 'x');
    const again = organizer.getBoard().columns.flatMap(c => c.cards).find(c => c.id === card.id);
    assert.equal(again.projectStage.id, 'recorded');
    // cartão arquivado: o vídeo não é oferecido de novo como "fora do quadro"
    organizer.archiveCard(card.id, true, 'teste');
    assert.ok(organizer.getBoard().archivedProjectIds.includes(project.id));
  });

  check('texto ligado ao cartão: tempo de fala e tipo vêm junto', () => {
    const doc = organizer.createScript({ title: 'Roteiro', body: '# Gancho\n' + 'palavra '.repeat(50) }, 'teste').script;
    const card = organizer.addCard({ title: 'Com roteiro', scriptId: doc.id }, 'teste').card;
    assert.equal(card.scriptKind, 'script');
    assert.equal(card.scriptSeconds, 20);
  });

  check('apenas vídeo da sequência ativa conta como exportado, inclusive com jobs antigos', () => {
    const pid = storage.createProject({ title: 'Versões de entrega' }).id;
    const te = require(path.join(ROOT, 'src/core/timeline/timeline-engine')).timelineEngine;
    const sequences = require(path.join(ROOT, 'src/core/timeline/sequences'));
    const addText = { type: 'addText', trackId: 'tx1', text: 'Entrega', start: 0, duration: 2 };
    const main = te.applyOperations(pid, [addText]).timeline;
    const jobs = storage.getState().jobs;
    jobs.unshift(
      { projectId: pid, kind: 'export', status: 'completed', format: 'wav', revision: main.revision, completedAt: '2026-11-28T11:00:00Z' },
      { projectId: pid, kind: 'export', status: 'completed', format: 'png', revision: main.revision, completedAt: '2026-11-28T12:00:00Z' }
    );
    assert.equal(stage.stageForProject(pid).id, 'editing');
    jobs.unshift({ projectId: pid, kind: 'export', status: 'completed', format: 'mp4', revision: main.revision, completedAt: '2026-11-28T10:00:00Z' });
    assert.equal(stage.stageForProject(pid).id, 'exported');
    sequences.create(pid, { name: 'Outro corte' });
    const other = te.applyOperations(pid, [addText]).timeline;
    assert.equal(other.revision, main.revision);
    assert.equal(stage.stageForProject(pid).id, 'editing');
    sequences.activate(pid, 'main');
    assert.equal(stage.stageForProject(pid).id, 'exported');
  });

  console.log(`\nverify-production-stage: ${passed} checks ok`);
} catch (err) {
  console.error('FALHOU:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
