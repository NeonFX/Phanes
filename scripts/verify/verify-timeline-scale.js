#!/usr/bin/env node
'use strict';
/**
 * Escala da timeline (fase 2 do relatório de 2026-11-30): cada edição grava e responde só o necessário.
 * Confere o "delta" (quais clipes mudaram/saíram numa edição, num desfazer e num refazer), a resposta enxuta do
 * editor, que uma operação que falha não grava nada, que o arquivo continua JSON comum (um clipe por linha) e é
 * relido quando outro processo o altera, e o tempo de uma edição num projeto de 2.000 clipes.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-timeline-scale-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const ms = fn => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

try {
  const pid = storage.createProject({ title: 'QA escala', format: '16:9', resolution: '1080p', fps: 30 }).id;
  const file = te.getTimelineFilePath(pid);
  const texts = n => Array.from({ length: n }, (_, i) => ({ type: 'addText', clipId: `t${i}`, trackId: 'tx1', text: `Título ${i}`, start: i * 2, duration: 1.5 }));
  te.applyOperations(pid, texts(40), { client: 'teste' });

  check('delta: só o clipe editado; resposta do editor sem a lista inteira', () => {
    const r = te.applyOperations(pid, [{ type: 'setClip', clipId: 't7', text: 'Mudou' }], { client: 'teste' });
    assert.deepEqual(r.delta.changed, ['t7']);
    assert.deepEqual(r.delta.removed, []);
    assert.equal(r.delta.base, r.previousRevision);
    assert.ok(!Object.keys(r).includes('delta'), 'o delta não entra no JSON das ferramentas');
    assert.equal(r.timeline.clips.length, 40, 'quem chama o motor continua recebendo a timeline inteira');
    const lean = te.deltaResponse(r);
    assert.equal(lean.timeline.clips, undefined);
    assert.equal(lean.timeline.revision, r.revision);
    assert.deepEqual(lean.delta.clips.map(c => [c.id, c.text]), [['t7', 'Mudou']]);
    assert.equal(lean.delta.count, 40);
    assert.ok(JSON.stringify(lean).length < JSON.stringify(r).length / 5, 'resposta enxuta');
  });

  check('delta: clipe novo, clipe apagado e os que andaram junto', () => {
    const add = te.applyOperations(pid, [{ type: 'addText', clipId: 'novo', trackId: 'tx1', text: 'Novo', start: 200, duration: 1 }], { client: 'teste' });
    assert.deepEqual(add.delta.changed, ['novo']);
    const del = te.applyOperations(pid, [{ type: 'deleteClips', clipIds: ['t3', 'novo'] }], { client: 'teste' });
    assert.deepEqual(del.delta.removed.sort(), ['novo', 't3']);
    assert.deepEqual(del.delta.changed, []);
    // emendar o estado do editor com o delta dá a timeline do servidor
    const before = te.getRevisionSnapshot(pid, del.previousRevision).timeline, lean = te.deltaResponse(del);
    const gone = new Set(lean.delta.removed), fresh = new Map(lean.delta.clips.map(c => [c.id, c]));
    const merged = before.clips.filter(c => !gone.has(c.id)).map(c => fresh.get(c.id) || c);
    assert.deepEqual(merged.map(c => c.id).sort(), del.timeline.clips.map(c => c.id).sort());
    assert.equal(merged.length, lean.delta.count);
  });

  check('desfazer e refazer também respondem só com o que mudou', () => {
    const u = te.undo(pid, { client: 'teste' });
    assert.deepEqual(u.delta.changed.sort(), ['novo', 't3'], 'os dois clipes apagados voltam');
    assert.deepEqual(u.delta.removed, []);
    const r = te.redo(pid, { client: 'teste' });
    assert.deepEqual(r.delta.removed.sort(), ['novo', 't3']);
    assert.equal(te.deltaResponse(r).timeline.clips, undefined);
    assert.equal(te.getTimeline(pid).clips.length, 39);
  });

  check('lote em projeto pequeno ainda vai enxuto (até 60 clipes)', () => {
    const all = te.getTimeline(pid).clips.map(c => ({ type: 'setClip', clipId: c.id, text: 'Todos' }));
    const r = te.applyOperations(pid, all, { client: 'teste' });
    assert.equal(r.delta.changed.length, 39);
    assert.equal(te.deltaResponse(r).delta.clips.length, 39);
  });

  check('operação que falha não grava nada (a transação continua atômica sem o clone)', () => {
    const before = fs.readFileSync(file, 'utf8'), rev = te.getTimeline(pid).revision;
    assert.throws(() => te.applyOperations(pid, [{ type: 'setClip', clipId: 't1', text: 'Meio' }, { type: 'setClip', clipId: 'nao-existe', text: 'x' }], { client: 'teste' }), /Nenhuma alteração foi persistida/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const tl = te.getTimeline(pid);
    assert.equal(tl.revision, rev);
    assert.notEqual(tl.clips.find(c => c.id === 't1').text, 'Meio');
    // prévia (previewOnly) não grava nem contamina a leitura seguinte
    const pv = te.applyOperations(pid, [{ type: 'setClip', clipId: 't1', text: 'Prévia' }], { previewOnly: true });
    assert.equal(pv.timeline.clips.find(c => c.id === 't1').text, 'Prévia');
    assert.notEqual(te.getTimeline(pid).clips.find(c => c.id === 't1').text, 'Prévia');
  });

  check('arquivo: JSON comum, um clipe por linha; instantâneo da revisão inteiro', () => {
    const raw = fs.readFileSync(file, 'utf8');
    const tl = JSON.parse(raw);
    assert.equal(tl.clips.length, 39);
    assert.ok(raw.split('\n').length >= 39 + 3 && raw.split('\n').length <= 39 + 6, 'um clipe por linha');
    const snap = te.getRevisionSnapshot(pid, tl.revision);
    assert.equal(snap.revision, tl.revision);
    assert.equal(snap.clipCount, 39);
    assert.deepEqual(snap.timeline.clips, tl.clips);
    assert.equal(snap.timeline.settings.fps, tl.settings.fps);
    // quem lê recebe sempre uma cópia: mexer nela não muda a próxima leitura
    const a = te.getTimeline(pid); a.clips[0].text = 'mexido fora'; a.clips.pop();
    assert.equal(te.getTimeline(pid).clips.length, 39);
    assert.notEqual(te.getTimeline(pid).clips[0].text, 'mexido fora');
  });

  check('arquivo alterado por outro processo é relido (e o delta seguinte parte dele)', () => {
    const tl = JSON.parse(fs.readFileSync(file, 'utf8'));
    tl.clips.find(c => c.id === 't5').text = 'De fora';
    tl.revisionNumber += 1; tl.revision = `revision-${tl.revisionNumber}`;
    fs.writeFileSync(file, JSON.stringify(tl, null, 2)); // formato antigo, indentado
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 't5').text, 'De fora');
    const r = te.applyOperations(pid, [{ type: 'setClip', clipId: 't6', text: 'Depois' }], { client: 'teste', expectedRevision: tl.revision });
    assert.deepEqual(r.delta.changed, ['t6']);
    assert.equal(r.delta.base, tl.revision);
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 't5').text, 'De fora');
  });

  check('auditoria fora do caminho da resposta chega ao disco', () => {
    const st = storage.getState();
    assert.ok(st.auditLog.some(a => a.tool === 'timeline_apply_operations' && a.projectId === pid), 'na memória na hora');
    storage.saveStateSync();
    const disk = JSON.parse(fs.readFileSync(path.join(process.env.CREATIVE_STUDIO_STORAGE, 'db', 'studio-state.json'), 'utf8'));
    assert.ok(disk.auditLog.some(a => a.tool === 'timeline_apply_operations' && a.projectId === pid));
  });

  check('temporário de uma gravação interrompida some na próxima abertura (o de um processo vivo e recente fica)', () => {
    const sid = storage.createProject({ title: 'QA temporários', format: '16:9', resolution: '1080p', fps: 30 }).id;
    te.applyOperations(sid, texts(3), { client: 'teste' });
    const tlDir = path.dirname(te.getTimelineFilePath(sid)), revDir = storage.projectPaths(sid).revisions;
    const now = Date.now();
    // 999999 não é PID válido no Windows (múltiplos de 4) nem costuma existir no Linux
    const dead = path.join(tlDir, `timeline.json.999999.${now}.abc123.tmp`);
    const liveRecent = path.join(tlDir, `timeline.json.${process.pid}.${now}.abcdef.tmp`);
    const liveOld = path.join(tlDir, `timeline.json.${process.pid}.${now - 1}.fedcba.tmp`);
    const deadRev = path.join(revDir, `rev-x.json.999999.${now}.aaaaaa.tmp`);
    const other = path.join(tlDir, 'notas.tmp');
    for (const f of [dead, liveRecent, liveOld, deadRev, other]) fs.writeFileSync(f, '{"meio":');
    const old = new Date(now - 20 * 60 * 1000);
    fs.utimesSync(liveOld, old, old);
    const r = require('node:child_process').spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(ROOT, 'src/core'))}).timelineEngine.getTimeline(${JSON.stringify(sid)})`], { env: process.env, encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(dead), 'temporário de processo morto');
    assert.ok(!fs.existsSync(liveOld), 'temporário antigo');
    assert.ok(!fs.existsSync(deadRev), 'temporário na pasta de revisões');
    assert.ok(fs.existsSync(liveRecent), 'temporário recente de processo vivo deve ficar');
    assert.ok(fs.existsSync(other), 'arquivo que não é temporário de gravação deve ficar');
    assert.equal(te.getTimeline(sid).clips.length, 3);
  });

  let big;
  check('2.000 clipes: uma edição grava e responde em tempo de interface', () => {
    const big2 = storage.createProject({ title: 'QA escala 2000', format: '16:9', resolution: '1080p', fps: 30 }).id;
    te.applyOperations(big2, texts(2000), { client: 'teste' });
    const times = [], sizes = [];
    for (let i = 0; i < 25; i++) {
      let r;
      times.push(ms(() => { r = te.applyOperations(big2, [{ type: 'setClip', clipId: `t${100 + i * 7}`, text: `e${i}` }], { client: 'teste' }); sizes.push(JSON.stringify(te.deltaResponse(r)).length); }));
      assert.deepEqual(r.delta.changed, [`t${100 + i * 7}`]);
    }
    const undo = [];
    for (let i = 0; i < 6; i++) undo.push(ms(() => te.undo(big2, { client: 'teste' })));
    big = { edit: median(times.slice(3)), undo: median(undo), bytes: median(sizes), full: fs.statSync(te.getTimelineFilePath(big2)).size };
    assert.equal(te.getTimeline(big2).clips.length, 2000);
    // edição que mexe em boa parte do projeto (mais de 60 clipes e de 40%) devolve a timeline inteira
    const wide = te.applyOperations(big2, Array.from({ length: 900 }, (_, i) => ({ type: 'setClip', clipId: `t${i}`, text: 'Muitos' })), { client: 'teste' });
    assert.equal(wide.delta.changed.length, 900);
    assert.equal(te.deltaResponse(wide).timeline.clips.length, 2000);
    const some = te.applyOperations(big2, Array.from({ length: 300 }, (_, i) => ({ type: 'setClip', clipId: `t${i}`, text: 'Alguns' })), { client: 'teste' });
    assert.equal(te.deltaResponse(some).delta.clips.length, 300);
    assert.ok(big.bytes < 20000, `resposta de ${big.bytes} bytes`);
    // folga larga: a medida de referência é ~20 ms (era ~70 ms antes desta fase); o limite pega só regressão grossa
    assert.ok(big.edit < 60, `edição mediana ${big.edit.toFixed(1)} ms`);
    assert.ok(big.undo < 90, `desfazer mediano ${big.undo.toFixed(1)} ms`);
  });

  console.log(`\nverify-timeline-scale: ${passed} verificações ok (2.000 clipes: edição ${big.edit.toFixed(1)} ms · desfazer ${big.undo.toFixed(1)} ms · resposta ${(big.bytes / 1024).toFixed(1)} KB de ${(big.full / 1024).toFixed(0)} KB)`);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
}
