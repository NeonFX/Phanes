#!/usr/bin/env node
'use strict';
/**
 * Aparar como nos editores profissionais (fase 1 do relatório de 2026-11-30):
 * - ripple nas duas bordas: o clipe fica no lugar e o que vem depois anda (fecha ou abre o espaço);
 *   com sync, as outras faixas desbloqueadas e os marcadores andam juntos; sem sync, só a faixa;
 * - rolar: o corte entre dois clipes colados anda, limitado pelo material de sobra dos dois lados;
 * - slip: o trecho da origem muda dentro do clipe, posição e duração ficam;
 * - slide: o clipe anda entre os vizinhos, que ajustam fim e início; o total não muda;
 * - áudio vinculado e legendas ancoradas seguem o vídeo; cada operação é um passo de desfazer.
 * Storage temporário; mídias simuladas (sem arquivos).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-trim-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));

// mídias simuladas: 20 s de vídeo com áudio
te.lookupMedia = () => ({ duration: 20, video: true, audio: true, width: 1280, height: 720, fps: 30 });

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const r3 = v => Math.round(v * 1000) / 1000;
const span = c => `${r3(c.start)}-${r3(c.start + c.duration)}`;
const apply = (pid, ops) => te.applyOperations(pid, Array.isArray(ops) ? ops : [ops], { client: 'teste' });

try {
  const fresh = (extra = []) => {
    const pid = storage.createProject({ title: 'QA aparar', format: '16:9', resolution: '720p', fps: 30 }).id;
    apply(pid, [
      { type: 'addClip', clipId: 'a', trackId: 'v1', mediaName: 'a.mp4', start: 0, duration: 10, inPoint: 0 },
      { type: 'addClip', clipId: 'b', trackId: 'v1', mediaName: 'b.mp4', start: 10, duration: 5, inPoint: 5 },
      { type: 'addText', clipId: 't', text: 'título', start: 12, duration: 2, trackId: 'tx1' },
      { type: 'addMarker', markerId: 'm', time: 11, label: 'Depois' },
      { type: 'addMarker', markerId: 'm0', time: 1, label: 'Antes' },
      ...extra
    ]);
    return pid;
  };
  const tl = pid => te.getTimeline(pid);
  const clip = (pid, id) => tl(pid).clips.find(c => c.id === id);
  const v1 = pid => tl(pid).clips.filter(c => c.trackId === 'v1').sort((x, y) => x.start - y.start);
  const marks = pid => Object.fromEntries(tl(pid).markers.map(m => [m.id, r3(m.time)]));

  check('ripple no início: o clipe fica no lugar, perde o começo e o seguinte encosta', () => {
    const pid = fresh();
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'left', to: 2, ripple: true });
    assert.deepEqual(v1(pid).map(span), ['0-8', '8-13']);
    assert.equal(clip(pid, 'a').inPoint, 2, 'o começo cortado sai da origem');
    assert.equal(span(clip(pid, 't')), '12-14', 'sem sync o título não anda');
    assert.deepEqual(marks(pid), { m: 11, m0: 1 });
  });

  check('ripple no início com sync leva as outras faixas e os marcadores depois do corte', () => {
    const pid = fresh();
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'left', to: 2, ripple: true, sync: true });
    assert.deepEqual(v1(pid).map(span), ['0-8', '8-13']);
    assert.equal(span(clip(pid, 't')), '10-12');
    assert.deepEqual(marks(pid), { m: 9, m0: 1 }, 'o marcador antes do trecho cortado fica');
  });

  check('ripple no fim com sync fecha o espaço em todas as faixas', () => {
    const pid = fresh();
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 7, ripple: true, sync: true });
    assert.deepEqual(v1(pid).map(span), ['0-7', '7-12']);
    assert.equal(span(clip(pid, 't')), '9-11');
    assert.deepEqual(marks(pid), { m: 8, m0: 1 });
  });

  check('ripple esticando o início usa o material antes do ponto de entrada e empurra o resto', () => {
    const pid = fresh();
    apply(pid, { type: 'trimEdge', clipId: 'b', edge: 'left', to: 7, ripple: true });
    const b = clip(pid, 'b');
    assert.equal(span(b), '10-18', 'o clipe não sai do lugar: cresce para a direita');
    assert.equal(b.inPoint, 2);
    apply(pid, { type: 'trimEdge', clipId: 'b', edge: 'left', to: 0, ripple: true });
    assert.equal(clip(pid, 'b').inPoint, 0, 'limitado ao início da mídia');
    assert.equal(span(clip(pid, 'b')), '10-20');
  });

  check('aparar sem ripple continua abrindo espaço (comportamento antigo)', () => {
    const pid = fresh();
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'left', to: 2 });
    assert.deepEqual(v1(pid).map(span), ['2-10', '10-15']);
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 8 });
    assert.deepEqual(v1(pid).map(span), ['2-8', '10-15']);
  });

  check('rolar move o corte entre dois clipes colados e nada mais anda', () => {
    const pid = fresh();
    apply(pid, { type: 'rollEdit', clipId: 'a', to: 12 });
    assert.deepEqual(v1(pid).map(span), ['0-12', '12-15']);
    assert.equal(clip(pid, 'b').inPoint, 7, 'o seguinte começa mais tarde na origem');
    assert.equal(span(clip(pid, 't')), '12-14');
    apply(pid, { type: 'rollEdit', clipId: 'a', to: 1 });
    assert.deepEqual(v1(pid).map(span), ['0-5', '5-15'], 'limitado pelo material antes do seguinte (5 s)');
    assert.equal(clip(pid, 'b').inPoint, 0);
  });

  check('rolar exige vizinho colado', () => {
    const pid = fresh();
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 9 });
    assert.throws(() => apply(pid, { type: 'rollEdit', clipId: 'a', to: 8 }), /colado/);
  });

  check('slip troca o trecho da origem sem mexer na posição nem na duração', () => {
    const pid = fresh();
    apply(pid, { type: 'slipClip', clipId: 'b', delta: 3 });
    assert.equal(clip(pid, 'b').inPoint, 8);
    assert.equal(span(clip(pid, 'b')), '10-15');
    apply(pid, { type: 'slipClip', clipId: 'b', delta: 100 });
    assert.equal(clip(pid, 'b').inPoint, 15, 'limitado ao fim da mídia (20 − 5)');
    apply(pid, { type: 'slipClip', clipId: 'b', inPoint: -4 });
    assert.equal(clip(pid, 'b').inPoint, 0);
  });

  check('slide anda o clipe entre os vizinhos e o total não muda', () => {
    const pid = fresh([{ type: 'addClip', clipId: 'c', trackId: 'v1', mediaName: 'c.mp4', start: 15, duration: 5, inPoint: 5 }]);
    const before = tl(pid).duration;
    apply(pid, { type: 'slideClip', clipId: 'b', delta: 2 });
    assert.deepEqual(v1(pid).map(span), ['0-12', '12-17', '17-20']);
    assert.equal(clip(pid, 'b').inPoint, 5, 'o conteúdo do clipe não muda');
    assert.equal(clip(pid, 'c').inPoint, 7);
    assert.equal(tl(pid).duration, before);
    apply(pid, { type: 'slideClip', clipId: 'b', delta: -20 });
    assert.deepEqual(v1(pid).map(span), ['0-5', '5-10', '10-20'], 'limitado pelo material antes do seguinte (7 s)');
    assert.equal(clip(pid, 'c').inPoint, 0);
    apply(pid, { type: 'trimEdge', clipId: 'c', edge: 'left', to: 19, ripple: false });
    apply(pid, { type: 'slideClip', clipId: 'b', delta: -20 });
    const [a, b] = v1(pid);
    assert.equal(r3(a.duration), r3(1 / 30), 'sem vizinho colado à direita, o limite é o anterior com um quadro');
    assert.equal(r3(b.start), r3(1 / 30));
    assert.equal(tl(pid).clips.find(c => c.id === 'c').start, 19, 'o clipe afastado não anda');
  });

  check('áudio separado e legenda ancorada seguem o vídeo no ripple', () => {
    const pid = fresh([
      { type: 'addClip', clipId: 'cap', trackId: 'cap1', text: 'olá mundo', start: 6, duration: 1 },
      { type: 'setClip', clipId: 'cap', words: [{ w: 'olá', t: 0, d: 0.5 }, { w: 'mundo', t: 0.5, d: 0.5 }] }
    ]);
    assert.equal(clip(pid, 'cap').sourceAnchor?.clipId, 'a', 'a legenda com palavras se ancora na fala do clipe');
    apply(pid, { type: 'jlCut', clipId: 'b', mode: 'L', offset: 0.4 });
    const audioId = clip(pid, 'a').linkedAudioId;
    const audioB = clip(pid, 'b').linkedAudioId;
    assert.ok(audioId && audioB, 'áudio vinculado pelo L-cut');
    assert.equal(span(clip(pid, audioId)), '0-10.4');
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'left', to: 2, ripple: true });
    const au = clip(pid, audioId);
    assert.equal(span(au), '0-8.4', 'o som do L-cut continua 0,4 s além do vídeo');
    assert.equal(au.inPoint, 2);
    assert.equal(r3(clip(pid, audioB).start), 8, 'o áudio do clipe seguinte anda com ele');
    const cap = clip(pid, 'cap');
    assert.ok(cap, 'a legenda continua');
    assert.equal(span(cap), '4-5', 'a legenda acompanha a fala (6 s da origem vira 4 s)');
  });

  const capOps = [
    { type: 'addClip', clipId: 'cap', trackId: 'cap1', text: 'olá mundo', start: 6, duration: 1 },
    { type: 'setClip', clipId: 'cap', words: [{ w: 'olá', t: 0, d: 0.5 }, { w: 'mundo', t: 0.5, d: 0.5 }] }
  ];

  check('legenda cortada pelo aparar volta inteira quando o clipe é reestendido', () => {
    const pid = fresh(capOps);
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 6.5 });
    assert.equal(clip(pid, 'cap').words.length, 1, 'aparar no meio da frase tira a palavra cortada');
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 5 });
    assert.equal(clip(pid, 'cap'), undefined, 'sem fala no clipe, a legenda sai');
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 6.5 });
    assert.equal(clip(pid, 'cap'), undefined, 'meia frase de volta ainda não devolve a legenda');
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 10 });
    const cap = clip(pid, 'cap');
    assert.ok(cap, 'a legenda volta');
    assert.equal(span(cap), '6-7');
    assert.deepEqual(cap.words.map(w => w.w), ['olá', 'mundo']);
    assert.equal(tl(pid).captionStash, undefined, 'nada fica guardado depois de devolver');
  });

  check('legenda encurtada volta com as palavras; a que o usuário editou ou apagou não volta', () => {
    let pid = fresh(capOps);
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 6.5 });
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 9 });
    assert.deepEqual(clip(pid, 'cap').words.map(w => w.w), ['olá', 'mundo']);
    assert.equal(span(clip(pid, 'cap')), '6-7');

    pid = fresh(capOps);
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 6.5 });
    apply(pid, { type: 'setClip', clipId: 'cap', text: 'oi' });
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 9 });
    assert.equal(clip(pid, 'cap').text, 'oi', 'o texto editado pelo usuário fica');

    pid = fresh(capOps);
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 6.5 });
    apply(pid, { type: 'deleteClips', clipIds: ['cap'] });
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 9 });
    assert.equal(clip(pid, 'cap'), undefined, 'legenda apagada pelo usuário não reaparece');
  });

  check('microfade de áudio só nas bordas que são corte de verdade', () => {
    const { edgeMicrofades } = require(path.join(ROOT, 'src/core/export/frame-exporter'));
    const pid = fresh();
    apply(pid, { type: 'split', clipId: 'a', at: 4 });
    const t = tl(pid);
    const [a1, a2, b] = v1(pid);
    assert.deepEqual(edgeMicrofades(t, a1), { in: 0.006, out: 0 }, 'divisão sem aparar: o som é contínuo, sem fade');
    assert.deepEqual(edgeMicrofades(t, a2), { in: 0, out: 0.006 }, 'troca de mídia é corte: fade na saída');
    assert.deepEqual(edgeMicrofades(t, b), { in: 0.006, out: 0.006 });
    apply(pid, { type: 'trimEdge', clipId: a2.id, edge: 'left', to: 5, ripple: true });
    const t2 = tl(pid);
    assert.equal(edgeMicrofades(t2, t2.clips.find(c => c.id === a2.id)).in, 0.006, 'aparado, o corte salta na origem: fade');
    assert.deepEqual(edgeMicrofades({ ...t2, settings: { ...t2.settings, audioMicrofades: false } }, b), { in: 0, out: 0 });
  });

  check('cada edição é um passo de desfazer com o nome certo', () => {
    const pid = fresh();
    te.applyOperations(pid, [{ type: 'rollEdit', clipId: 'a', to: 12 }], { client: 'teste', summary: 'Rolar corte' });
    te.applyOperations(pid, [{ type: 'slipClip', clipId: 'b', delta: 1 }], { client: 'teste', summary: 'Slip' });
    const u1 = te.undo(pid);
    assert.equal(u1.summary, 'Desfazer: Slip');
    const u2 = te.undo(pid);
    assert.equal(u2.summary, 'Desfazer: Rolar corte');
    assert.deepEqual(v1(pid).map(span), ['0-10', '10-15']);
    const r1 = te.redo(pid);
    assert.equal(r1.summary, 'Refazer: Rolar corte');
    const r2 = te.redo(pid);
    assert.equal(r2.summary, 'Refazer: Slip');
    assert.equal(clip(pid, 'b').inPoint, 8);
  });

  check('faixa bloqueada recusa e não anda com o sync', () => {
    const pid = fresh();
    apply(pid, { type: 'updateTrack', trackId: 'tx1', locked: true });
    apply(pid, { type: 'trimEdge', clipId: 'a', edge: 'right', to: 7, ripple: true, sync: true });
    assert.equal(span(clip(pid, 't')), '12-14', 'o título na faixa bloqueada fica');
    apply(pid, { type: 'updateTrack', trackId: 'v1', locked: true });
    assert.throws(() => apply(pid, { type: 'slipClip', clipId: 'b', delta: 1 }), /bloqueada/);
  });

  console.log(`verify-timeline-trim: ${passed} verificações ok`);
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
}
