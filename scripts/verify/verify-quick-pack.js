#!/usr/bin/env node
'use strict';
/**
 * Pacote rápido do editor, medido no que sai:
 * - legendas em SRT, VTT e ASS: cada formato é lido (com marcação, cabeçalhos e vírgulas no texto), a detecção
 *   acerta pelo conteúdo, e exportar e ler de volta devolve os mesmos tempos e textos;
 * - localizar e substituir (replaceText): troca em legendas e títulos numa edição, respeita maiúsculas, palavra
 *   inteira com acento, escopo e faixa travada, não esvazia legenda e desfaz inteiro;
 * - presets de clipe: salvar o visual, aplicar noutro clipe (só o que cabe no tipo), mesmo nome substitui, apagar;
 * - barra de progresso: nasce do começo ao fim do vídeo, enche na proporção do tempo no quadro exportado e se
 *   divide nos capítulos.
 * Storage temporário; nenhuma chamada à internet.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-quickpack-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const { storage, timelineEngine: te } = require('../../src/core');
const subs = require('../../src/core/speech/subtitle-formats');
const { captionService } = require('../../src/core/speech/caption-service');
const { clipPresets } = require('../../src/core/timeline/clip-presets');
const fe = require('../../src/core/export/frame-exporter');

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { console.error(`FAIL ${name}`); throw err; }
}
const tri = list => list.map(s => [s.start, s.end, s.text]);
const VTT = 'WEBVTT - teste\n\nNOTE comentário\n\nSTYLE\n::cue { color: red }\n\n1\n00:01.000 --> 00:03.500 align:start position:10%\n<v Ana>Olá, <i>mundo</i>\n\n01:00:00.000 --> 01:00:02.000\nSegunda &amp; última\n';
const ASS = '[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nComment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ignorado\nDialogue: 0,0:00:05.00,0:00:07.50,Default,,0,0,0,,{\\an8\\b1}Linha um,\\Ncom vírgula\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Primeira\nDialogue: 0,0:00:08.00,0:00:09.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}\n';
const SRT = '﻿1\r\n00:00:01,000 --> 00:00:02,000\r\n<b>Um</b>\r\n\r\n2\r\n00:00:02,500 --> 00:00:04,000\r\nDois\r\nlinhas\r\n';

(async () => {
  const p = storage.createProject({ title: 'Pacote rápido', format: '9:16', resolution: '1080p', fps: 30 });
  const ops = list => te.applyOperations(p.id, list, { client: 'test' });
  const texts = () => te.getTimeline(p.id).clips.filter(c => c.type === 'caption' || c.type === 'text').sort((a, b) => a.start - b.start || a.type.localeCompare(b.type)).map(c => c.text);

  await check('formatos: detecção e leitura de SRT, VTT e ASS', async () => {
    assert.equal(subs.detect(VTT), 'vtt');
    assert.equal(subs.detect(ASS), 'ass');
    assert.equal(subs.detect(SRT), 'srt');
    assert.equal(subs.detect('texto qualquer', 'legenda.VTT'), 'vtt');
    assert.deepEqual(tri(subs.parse(VTT)), [[1, 3.5, 'Olá, mundo'], [3600, 3602, 'Segunda & última']]);
    assert.deepEqual(tri(subs.parse(ASS)), [[1, 2, 'Primeira'], [5, 7.5, 'Linha um, com vírgula']]);
    assert.deepEqual(tri(subs.parse(SRT)), [[1, 2, 'Um'], [2.5, 4, 'Dois linhas']]);
    assert.deepEqual(subs.parse('nada aqui'), []);
  });

  await check('formatos: escrever e ler de volta dá o mesmo', async () => {
    const items = [{ start: 0.04, end: 1.96, text: 'Ação rápida & direta' }, { start: 3725.5, end: 3727.25, text: 'Depois de uma hora' }];
    for (const f of subs.FORMATS) {
      const text = subs.serialize(items, f, { width: 1080, height: 1920, style: { fontFamily: 'Inter, sans-serif', fontSize: 60, primaryColor: '#ffcc00', outlineColor: '#102030' } });
      assert.deepEqual(tri(subs.parse(text, f)), tri(items), f);
    }
    const ass = subs.serialize(items, 'ass', { width: 1080, height: 1920, style: { fontFamily: 'Inter, sans-serif', primaryColor: '#ffcc00' } });
    assert.match(ass, /PlayResX: 1080/);
    assert.match(ass, /Style: Default,Inter,\d+,&H0000CCFF,/); // ASS guarda a cor em BGR
    assert.match(subs.serialize(items, 'vtt'), /^WEBVTT\n\n1\n00:00:00\.040 --> 00:00:01\.960\nAção rápida &amp; direta/);
    // no VTT os sinais de menor e maior são escapados e voltam inteiros
    assert.equal(subs.parse(subs.serialize([{ start: 0, end: 1, text: 'a < b > c' }], 'vtt'), 'vtt')[0].text, 'a < b > c');
  });

  await check('importar ASS e VTT vira legenda; exportar nos três formatos', async () => {
    const r = captionService.importSrt(p.id, ASS, { fileName: 'x.ass', replaceExisting: true });
    assert.equal(r.imported, 2);
    assert.equal(r.format, 'ass');
    assert.deepEqual(texts(), ['Primeira', 'Linha um, com vírgula']);
    for (const f of subs.FORMATS) {
      const out = captionService.exportSubtitles(p.id, { format: f });
      assert.equal(out.format, f);
      assert.deepEqual(tri(subs.parse(out.text, f)), [[1, 2, 'Primeira'], [5, 7.5, 'Linha um, com vírgula']], f);
    }
    assert.equal(captionService.exportSubtitles(p.id, { format: 'srt' }).text, captionService.exportSrt(p.id));
    const v = captionService.importSrt(p.id, VTT, { replaceExisting: true });
    assert.equal(v.format, 'vtt');
    assert.deepEqual(texts(), ['Olá, mundo', 'Segunda & última']);
    assert.throws(() => captionService.importSrt(p.id, 'WEBVTT\n\n'), /VTT/);
    captionService.importSrt(p.id, ASS, { replaceExisting: true });
  });

  await check('replaceText: troca em legendas e títulos numa edição e desfaz', async () => {
    ops([{ type: 'addText', clipId: 'titulo', text: 'Primeira coisa: a primeira', start: 0, duration: 2 }]);
    const rev = te.getTimeline(p.id).revision;
    ops([{ type: 'replaceText', find: 'primeira', replace: 'Última' }]);
    assert.deepEqual(texts(), ['Última coisa: a Última', 'Última', 'Linha um, com vírgula']);
    assert.equal(te.getTimeline(p.id).clips.find(c => c.id === 'titulo').label, 'Última coisa: a Última');
    te.undo(p.id, { client: 'test' });
    assert.deepEqual(texts(), ['Primeira coisa: a primeira', 'Primeira', 'Linha um, com vírgula']);
    assert.notEqual(te.getTimeline(p.id).revision, rev);
  });

  await check('replaceText: maiúsculas, palavra inteira com acento, escopo e limites', async () => {
    ops([{ type: 'replaceText', find: 'primeira', replace: 'X', matchCase: true }]);
    assert.deepEqual(texts(), ['Primeira coisa: a X', 'Primeira', 'Linha um, com vírgula']);
    ops([{ type: 'setClip', clipId: 'titulo', text: 'ação e reação: ação' }]);
    ops([{ type: 'replaceText', find: 'ação', replace: 'gesto', wholeWord: true }]);
    assert.equal(texts()[0], 'gesto e reação: gesto');
    ops([{ type: 'replaceText', find: 'Primeira', replace: 'Legenda', scope: 'captions' }, { type: 'replaceText', find: 'gesto', replace: 'ato', scope: 'texts' }]);
    assert.deepEqual(texts(), ['ato e reação: ato', 'Legenda', 'Linha um, com vírgula']);
    assert.throws(() => ops([{ type: 'replaceText', find: 'inexistente', replace: 'a' }]), /Nada encontrado/);
    assert.throws(() => ops([{ type: 'replaceText', find: '  ', replace: 'a' }]), /find/);
    // apagar o texto inteiro de uma legenda não é substituição: fica como estava
    ops([{ type: 'replaceText', find: 'Legenda', replace: '' }]);
    assert.ok(texts().includes('Legenda'));
    // caracteres de regex são literais
    ops([{ type: 'setClip', clipId: 'titulo', text: 'custa R$ 10 (dez)' }, { type: 'replaceText', find: 'R$ 10 (dez)', replace: 'R$ 12' }]);
    assert.equal(texts()[0], 'custa R$ 12');
    const cap = te.getTimeline(p.id).clips.find(c => c.type === 'caption' && c.text === 'Legenda');
    ops([{ type: 'updateTrack', trackId: cap.trackId, locked: true }, { type: 'replaceText', find: 'Legenda', replace: 'Trocada' }, { type: 'updateTrack', trackId: cap.trackId, locked: false }]);
    assert.ok(texts().includes('Legenda'), 'faixa travada fica de fora');
  });

  await check('replaceText mantém os tempos por palavra da legenda', async () => {
    ops([{ type: 'addCaptions', captions: [{ id: 'kw', text: 'um dois tres', start: 10, duration: 3, words: [{ w: 'um', t: 0, d: 1 }, { w: 'dois', t: 1, d: 1 }, { w: 'tres', t: 2, d: 1 }] }] }]);
    ops([{ type: 'replaceText', find: 'dois', replace: 'duas', clipIds: ['kw'] }]);
    const c = te.getTimeline(p.id).clips.find(x => x.id === 'kw');
    assert.equal(c.text, 'um duas tres');
    assert.deepEqual(c.words.map(w => [w.w, w.t, w.d]), [['um', 0, 1], ['duas', 1, 1], ['tres', 2, 1]]);
    ops([{ type: 'deleteClips', clipIds: ['kw'] }]);
  });

  await check('presets: salvar o visual, aplicar no que cabe, substituir e apagar', async () => {
    ops([
      { type: 'addText', clipId: 'origem', text: 'Origem', start: 12, duration: 2 },
      { type: 'addText', clipId: 'destino', text: 'Destino', start: 14, duration: 2 }
    ]);
    ops([{ type: 'setClip', clipId: 'origem', props: { style: { color: '#ff0066', fontSize: 90 }, effects: [{ type: 'glitch', amount: 40 }], transform: { x: 0.2, scale: 1.5 }, animation: { in: { type: 'pop', duration: 0.4 } } } }]);
    const src = te.getTimeline(p.id).clips.find(c => c.id === 'origem');
    assert.throws(() => clipPresets.save({ name: '', src }), /nome/);
    const saved = clipPresets.save({ name: 'Título rosa', kind: 'text', src });
    assert.ok(saved.groups.includes('text') && saved.groups.includes('effects') && saved.groups.includes('anim'));
    assert.ok(!saved.groups.includes('frame'), 'posição não entra sem pedir');
    ops([{ type: 'applyPreset', preset: 'título rosa', clipIds: ['destino'] }]);
    const dst = te.getTimeline(p.id).clips.find(c => c.id === 'destino');
    assert.equal(dst.style.color, '#ff0066');
    assert.equal(dst.effects[0].type, 'glitch');
    assert.equal(dst.animation.in.type, 'pop');
    assert.equal(dst.transform.scale, 1, 'tamanho do destino fica como estava');
    assert.equal(dst.text, 'Destino');
    // mesmo nome substitui; com frame, a posição vai junto
    const again = clipPresets.save({ name: 'TÍTULO ROSA', kind: 'text', src, groups: ['text', 'frame'] });
    assert.equal(again.id, saved.id);
    assert.equal(clipPresets.list().length, 1);
    ops([{ type: 'applyPreset', preset: saved.id, clipId: 'destino' }]);
    assert.equal(te.getTimeline(p.id).clips.find(c => c.id === 'destino').transform.scale, 1.5);
    assert.throws(() => ops([{ type: 'applyPreset', preset: 'não existe', clipIds: ['destino'] }]), /não encontrado/);
    assert.throws(() => clipPresets.save({ name: 'Vazio', src: { transform: {} } }), /padrão/);
    clipPresets.remove(saved.id);
    assert.equal(clipPresets.list().length, 0);
    assert.throws(() => clipPresets.remove(saved.id), /não encontrado/);
    ops([{ type: 'deleteClips', clipIds: ['origem', 'destino', 'titulo'] }]);
  });

  await check('barra de progresso: do começo ao fim, enche com o tempo e se divide nos capítulos', async () => {
    ops([
      { type: 'addMarker', time: 0, label: 'Abertura', category: 'chapter' },
      { type: 'addMarker', time: 3, label: 'Meio', category: 'chapter' },
      { type: 'addGraphic', component: 'progress-bar', clipId: 'pb', params: { style: 'chapters', thickness: 16, margin: 0.03, color: '#ff3355', labels: false } }
    ]);
    const tl = te.getTimeline(p.id);
    const pb = tl.clips.find(c => c.id === 'pb');
    const end = Math.max(...tl.clips.filter(c => c.id !== 'pb').map(c => c.start + c.duration));
    assert.equal(pb.start, 0);
    assert.ok(Math.abs(pb.duration - end) < 0.01, `duração ${pb.duration} × conteúdo ${end}`);
    const W = tl.settings.width, H = tl.settings.height;
    const y = Math.round(H - W * 0.03 - 8 * (Math.min(W, H) / 1080));
    const row = async t => {
      const c = (await fe.renderStill(p.id, tl, t, { width: W })).canvas.getContext('2d');
      const d = c.getImageData(0, y, W, 1).data;
      return Array.from({ length: W }, (_, x) => d[x * 4] > 200 && d[x * 4 + 1] < 110 && d[x * 4 + 2] < 140);
    };
    const frac = r => r.filter(Boolean).length / W;
    const a = await row(1), b = await row(end / 2), c = await row(end - 0.05);
    assert.ok(frac(a) < frac(b) && frac(b) < frac(c), `${frac(a)} ${frac(b)} ${frac(c)}`);
    assert.ok(Math.abs(frac(b) - 0.47) < 0.06, `meio do vídeo ≈ metade da barra (${frac(b)})`);
    assert.ok(frac(c) > 0.85);
    // no fim, o corte do capítulo (3 s) aparece como um vão sem cor dentro da barra
    const cut = Math.round(W * 0.03 + (3 / end) * (W * 0.94));
    assert.ok(!c[cut] && c[cut - 20] && c[cut + 20], 'vão no capítulo');
    // estilo simples: sem vão; acompanhando só o clipe, a fração segue o tempo local
    ops([{ type: 'updateGraphic', clipId: 'pb', params: { style: 'bar', scope: 'clip' } }, { type: 'setClip', clipId: 'pb', duration: 2 }]);
    const tl2 = te.getTimeline(p.id);
    const c2 = (await fe.renderStill(p.id, tl2, 1, { width: W })).canvas.getContext('2d').getImageData(0, y, W, 1).data;
    const half = Array.from({ length: W }, (_, x) => c2[x * 4] > 200 && c2[x * 4 + 1] < 110).filter(Boolean).length / W;
    assert.ok(Math.abs(half - 0.47) < 0.06, `clipe de 2 s em 1 s ≈ metade (${half})`);
  });

  console.log(`verify-quick-pack: ${passed} verificações ok`);
})().catch(err => { console.error('verify-quick-pack FALHOU:', err); process.exit(1); });
