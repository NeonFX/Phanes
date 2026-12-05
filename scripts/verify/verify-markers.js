#!/usr/bin/env node
'use strict';
/**
 * Marcadores: nota, cor e capítulo entram e saem pelo motor (addMarker/updateMarker) e desfazem; os capítulos do
 * YouTube preferem os marcadores de capítulo e ignoram o nome automático "Marcador N". Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-markers-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const { chaptersOf } = require(path.join(ROOT, 'src/integrations/publish-adapter'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

try {
  const pid = storage.createProject({ title: 'QA marcadores', format: '16:9', resolution: '720p', fps: 30 }).id;
  te.applyOperations(pid, [{ type: 'addText', clipId: 't', text: 'x', start: 0, duration: 120, trackId: 'tx1' }], { client: 'teste' });
  const ops = list => te.applyOperations(pid, list, { client: 'teste' });
  const mk = id => te.getTimeline(pid).markers.find(m => m.id === id);

  check('addMarker guarda nota e capítulo', () => {
    ops([{ type: 'addMarker', markerId: 'a', time: 0, label: 'Abertura', note: 'gancho forte', category: 'chapter', color: '#46a758' }]);
    assert.deepEqual({ ...mk('a') }, { id: 'a', time: 0, duration: 0, label: 'Abertura', color: '#46a758', category: 'chapter', note: 'gancho forte' });
  });

  check('updateMarker: nome vazio mantém o anterior, nota vazia apaga, categoria troca', () => {
    ops([{ type: 'updateMarker', markerId: 'a', label: '', note: '', category: 'editorial' }]);
    assert.equal(mk('a').label, 'Abertura');
    assert.equal(mk('a').note, undefined);
    assert.equal(mk('a').category, 'editorial');
  });

  check('capítulos: sem marcador de capítulo, valem os nomeados; "Marcador 2" não vira título', () => {
    ops([
      { type: 'addMarker', markerId: 'b', time: 30, label: 'Marcador 2' },
      { type: 'addMarker', markerId: 'c', time: 45, label: 'Primeira dica' },
      { type: 'addMarker', markerId: 'd', time: 80, label: 'Segunda dica' }
    ]);
    const r = chaptersOf(te.getTimeline(pid));
    assert.deepEqual(r.chapters.map(c => c.title), ['Abertura', 'Primeira dica', 'Segunda dica']);
    assert.equal(r.valid, true);
  });

  check('capítulos: com algum marcador de capítulo, só eles contam', () => {
    ops([{ type: 'updateMarker', markerId: 'a', category: 'chapter' }, { type: 'updateMarker', markerId: 'd', category: 'chapter' }]);
    const r = chaptersOf(te.getTimeline(pid));
    assert.deepEqual(r.chapters.map(c => `${c.time} ${c.title}`), ['00:00 Abertura', '01:20 Segunda dica']);
    assert.equal(r.valid, false, 'só 2: o YouTube pede 3');
  });

  check('desfazer volta o lote inteiro (os dois deixam de ser capítulo)', () => {
    te.undo(pid);
    assert.equal(mk('d').category, 'editorial');
    assert.equal(mk('a').category, 'editorial');
  });

  console.log(`\nverify-markers: ${passed} checks ok`);
} catch (err) {
  console.error('FALHOU:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
