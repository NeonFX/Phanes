#!/usr/bin/env node
'use strict';
/**
 * Inserir e sobrescrever (teclas , e . no editor): addClip com edit 'insert' divide o clipe no ponto e empurra
 * tudo depois em todas as faixas desbloqueadas (e os marcadores); 'overwrite' substitui só o trecho na faixa.
 * O ripple antigo (só a faixa de destino) continua igual. Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-insert-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const span = c => `${c.start}-${Math.round((c.start + c.duration) * 1000) / 1000}`;

try {
  const fresh = () => {
    const pid = storage.createProject({ title: 'QA inserir', format: '16:9', resolution: '720p', fps: 30 }).id;
    te.applyOperations(pid, [
      { type: 'addClip', clipId: 'a', trackId: 'v1', mediaName: 'a.mp4', start: 0, duration: 10, inPoint: 0 },
      { type: 'addClip', clipId: 'b', trackId: 'v1', mediaName: 'b.mp4', start: 10, duration: 5 },
      { type: 'addText', clipId: 't', text: 'título', start: 12, duration: 2, trackId: 'tx1' },
      { type: 'addMarker', markerId: 'm', time: 11, label: 'Depois' },
      { type: 'addMarker', markerId: 'm0', time: 2, label: 'Antes' }
    ], { client: 'teste' });
    return pid;
  };
  const tl = pid => te.getTimeline(pid);
  const clip = (pid, id) => tl(pid).clips.find(c => c.id === id);
  const v1 = pid => tl(pid).clips.filter(c => c.trackId === 'v1').sort((x, y) => x.start - y.start);

  check('inserir no meio divide o clipe e empurra as outras faixas e os marcadores', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'n', trackId: 'v1', mediaName: 'n.mp4', start: 4, duration: 3, edit: 'insert' }], { client: 'teste' });
    assert.deepEqual(v1(pid).map(span), ['0-4', '4-7', '7-13', '13-18']);
    const tail = v1(pid)[2];
    assert.equal(tail.inPoint, 4, 'a segunda metade continua do ponto de corte da mídia');
    assert.equal(span(clip(pid, 't')), '15-17', 'o título acompanha o vídeo');
    const marks = Object.fromEntries(tl(pid).markers.map(m => [m.id, m.time]));
    assert.deepEqual(marks, { m: 14, m0: 2 });
  });

  check('inserir não mexe em faixa bloqueada', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'updateTrack', trackId: 'tx1', locked: true }], { client: 'teste' });
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'n', trackId: 'v1', mediaName: 'n.mp4', start: 10, duration: 2, edit: 'insert' }], { client: 'teste' });
    assert.equal(span(clip(pid, 't')), '12-14');
    assert.equal(span(clip(pid, 'b')), '12-17');
  });

  check('sobrescrever substitui só o trecho, sem empurrar nada', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'n', trackId: 'v1', mediaName: 'n.mp4', start: 8, duration: 4, edit: 'overwrite' }], { client: 'teste' });
    assert.deepEqual(v1(pid).map(span), ['0-8', '8-12', '12-15']);
    assert.equal(v1(pid)[2].inPoint, 2, 'o resto de b começa 2 s dentro da mídia');
    assert.equal(span(clip(pid, 't')), '12-14');
    assert.equal(tl(pid).markers.find(m => m.id === 'm').time, 11);
  });

  check('sobrescrever um clipe inteiro o remove', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'n', trackId: 'v1', mediaName: 'n.mp4', start: 10, duration: 5, edit: 'overwrite' }], { client: 'teste' });
    assert.equal(clip(pid, 'b'), undefined);
    assert.deepEqual(v1(pid).map(c => c.id), ['a', 'n']);
  });

  check('ripple antigo continua empurrando só a faixa de destino', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'n', trackId: 'v1', mediaName: 'n.mp4', start: 10, duration: 2, ripple: true }], { client: 'teste' });
    assert.equal(span(clip(pid, 'b')), '12-17');
    assert.equal(span(clip(pid, 't')), '12-14');
  });

  check('desfazer volta o inserir inteiro', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'n', trackId: 'v1', mediaName: 'n.mp4', start: 4, duration: 3, edit: 'insert' }], { client: 'teste' });
    te.undo(pid);
    assert.deepEqual(v1(pid).map(span), ['0-10', '10-15']);
    assert.equal(tl(pid).markers.find(m => m.id === 'm').time, 11);
  });

  console.log(`\nverify-insert-overwrite: ${passed} checks ok`);
} catch (err) {
  console.error('FALHOU:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
