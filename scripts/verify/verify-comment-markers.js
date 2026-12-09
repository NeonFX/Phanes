'use strict';
// Comentários com tempo → marcadores (src/core/review/comment-markers.js): o que a pessoa cola de verdade
// (anotações, mensagem, conversa exportada) vira marcador no instante certo, numa transação desfazível.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const OUT = makeTempDir('cs-comment-markers-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const { parseComments, importComments } = require(path.join(ROOT, 'src/core/review/comment-markers'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const times = text => parseComments(text).comments.map(c => [c.time, c.text]);

check('formatos de tempo: m:ss, mm:ss, h:mm:ss, fração, entre colchetes e com traço', () => {
  assert.deepEqual(times('0:15 baixar a música\n01:05 - cortar a pausa\n[1:02:03] trocar a cena\n0:07,5: entrada seca\n(2:10) ok'), [
    [15, 'baixar a música'], [65, 'cortar a pausa'], [3723, 'trocar a cena'], [7.5, 'entrada seca'], [130, 'ok']
  ]);
});

check('tempo no meio da frase, como numa mensagem', () => {
  assert.deepEqual(times('aos 0:32 troca a música\nNo 1:10 o texto some rápido demais\nacho que em 2:05 dá pra cortar'), [
    [32, 'troca a música'], [70, 'o texto some rápido demais'], [125, 'acho que dá pra cortar']
  ]);
});

check('linha sem tempo continua o comentário anterior; antes do primeiro tempo é ignorada', () => {
  const r = parseComments('Oi! vi o vídeo, ficou ótimo\n0:20 a música está alta\nprincipalmente quando ele fala\n\n0:45 corta aqui');
  assert.deepEqual(r.comments.map(c => [c.time, c.text]), [[20, 'a música está alta principalmente quando ele fala'], [45, 'corta aqui']]);
  assert.equal(r.skipped, 1);
});

check('conversa exportada do WhatsApp: a hora da mensagem não vira tempo e o nome vira autor', () => {
  const r = parseComments('[12/09/2026, 14:32:10] Ana Paula: 0:32 troca a música\n12/09/2026 14:33 - Ana Paula: 1:05 gostei dessa parte\n[12/09/2026, 14:35:02] Ana Paula: valeu!');
  assert.deepEqual(r.comments.map(c => [c.time, c.author, c.text]), [[32, 'Ana Paula', 'troca a música'], [65, 'Ana Paula', 'gostei dessa parte']]);
  assert.equal(r.skipped, 1);
});

check('etiqueta opcional de tipo e autor; colchete que não é tipo fica no texto', () => {
  const r = parseComments('0:10 [Áudio · João] ruído no fundo\n0:20 [Aprovado] perfeito\n0:30 [B-roll] falta imagem').comments;
  assert.deepEqual(r.map(c => [c.category, c.author, c.text]), [['audio', 'João', 'ruído no fundo'], ['aprovado', '', 'perfeito'], ['geral', '', '[B-roll] falta imagem']]);
});

check('não confunde número comum, hora inválida nem linha só com tempo', () => {
  const r = parseComments('preço 12:345 errado\n0:75 segundo inválido\n0:40\n10:30:15:20 nada');
  assert.equal(r.comments.length, 0);
  assert.equal(r.skipped, 4);
});

const pid = storage.createProject({ title: 'Comentários', resolution: '1080p', fps: 30 }).id;
te.applyOperations(pid, [{ type: 'addText', text: 'Cena', start: 0, duration: 90 }], { client: 'web-ui' });

check('importa como marcadores no instante certo, com cor do tipo, e um Ctrl+Z desfaz tudo', () => {
  const before = te.getTimeline(pid).markers.length;
  const res = importComments(pid, '0:15 baixar a música\n0:40 [Corte · Ana] tirar a pausa\n1:10 fecha bem\ngostei muito\n5:00 isso é de outro vídeo', { client: 'web-ui' });
  assert.deepEqual([res.imported, res.outOfRange, res.skipped], [3, 1, 0]);
  const made = te.getTimeline(pid).markers.slice(before).sort((a, b) => a.time - b.time);
  assert.deepEqual(made.map(m => m.time), [15, 40, 70]);
  assert.equal(made[0].label, 'baixar a música');
  assert.equal(made[0].note, undefined, 'nota igual ao rótulo não é gravada');
  assert.equal(made[1].label, 'Ana: tirar a pausa');
  assert.equal(made[1].color, '#f5a524');
  assert.match(made[1].note, /Corte · Ana · tirar a pausa/);
  assert.equal(made[2].label, 'fecha bem gostei muito', 'linha sem tempo entra no comentário anterior');
  te.undo(pid, { client: 'web-ui' });
  assert.equal(te.getTimeline(pid).markers.length, before);
});

check('texto sem tempo ou todo fora do vídeo: erro claro e nada muda', () => {
  const rev = te.getTimeline(pid).revision;
  assert.throws(() => importComments(pid, 'ficou ótimo, parabéns'), e => e.code === 'NO_TIMED_COMMENTS' && e.statusCode === 400);
  assert.throws(() => importComments(pid, '9:00 troca\n12:30 corta'), e => e.code === 'COMMENTS_OUT_OF_RANGE' && /1:30/.test(e.message));
  assert.equal(te.getTimeline(pid).revision, rev);
});

check('o pacote de revisão para terceiros não existe mais: sem gerador, sem rota, sem botão', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'src/core/review/client-review-export.js')), false);
  assert.ok(!/review-export|client-review/.test(fs.readFileSync(path.join(ROOT, 'src/server/routes/projects.js'), 'utf8')));
  assert.ok(!/review-export|Revisão externa/.test(fs.readFileSync(path.join(ROOT, 'web/editor/js/exporter.js'), 'utf8')));
});

console.log(`\nverify-comment-markers: ${passed} verificações ok`);
process.exitCode = 0;
