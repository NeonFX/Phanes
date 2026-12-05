#!/usr/bin/env node
'use strict';
/**
 * Versões automáticas: depois de editar, o projeto ganha um ponto de restauração "Versão automática"
 * no máximo a cada 10 min e só quando a timeline mudou; restaurar volta ao estado daquela versão.
 * Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-autover-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0'; // o temporizador fica de fora; o teste chama autoVersion direto
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const { backupRecoveryService: br, AUTO_VERSION_GAP_MS: GAP } = require(path.join(ROOT, 'src/core/project/backup-recovery-service'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

try {
  const pid = storage.createProject({ title: 'QA versões', format: '16:9', resolution: '720p', fps: 30 }).id;
  const autos = () => br._readAllSnapshotHeaders(pid).filter(s => s.kind === 'auto');
  const t0 = Date.now();

  check('projeto vazio não gera versão', () => {
    assert.equal(br.autoVersion(pid, { now: t0 }), null);
  });

  te.applyOperations(pid, [{ type: 'addText', clipId: 't', text: 'um', start: 0, duration: 3, trackId: 'tx1' }], { client: 'teste' });

  check('primeira edição gera "Versão automática"', () => {
    const r = br.autoVersion(pid, { now: t0 });
    assert.ok(r?.snapshotId);
    assert.equal(autos().length, 1);
    assert.equal(autos()[0].label, 'Versão automática');
  });

  check('dentro de 10 min não gera outra', () => {
    te.applyOperations(pid, [{ type: 'setClip', clipId: 't', text: 'dois' }], { client: 'teste' });
    assert.equal(br.autoVersion(pid, { now: t0 + GAP - 1000 }), null);
    assert.equal(autos().length, 1);
  });

  check('passados 10 min com mudança, gera a segunda', () => {
    assert.ok(br.autoVersion(pid, { now: t0 + GAP + 1000 }));
    assert.equal(autos().length, 2);
  });

  check('sem mudança desde a última, não repete', () => {
    assert.equal(br.autoVersion(pid, { now: t0 + 3 * GAP }), null);
  });

  check('restaurar a primeira volta o texto "um"', () => {
    const first = autos().at(-1);
    br.restoreSnapshot(pid, first.snapshotId, { client: 'teste' });
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 't').text, 'um');
  });

  console.log(`\nverify-auto-versions: ${passed} checks ok`);
} catch (err) {
  console.error('FALHOU:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
