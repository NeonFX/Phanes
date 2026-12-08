#!/usr/bin/env node
'use strict';
/**
 * Divisão da fala em legendas (caption-segmenter), tempo de cada legenda na tela, quebra de linha
 * equilibrada do compositor e vocabulário de nomes. Sem Whisper: as palavras são sintéticas.
 * A régua com gravações reais é scripts/bench/bench-captions-ptbr.js.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');

const OUT = makeTempDir('cs-capseg-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const seg = require(path.join(ROOT, 'src/core/speech/caption-segmenter'));
const { storage, timelineEngine: te, captionService } = require(path.join(ROOT, 'src/core'));
const compositor = require(path.join(ROOT, 'src/engine/compositor'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
/** "palavra|pausa" → palavras com tempo: 0,3 s por palavra, pausa (s) depois de quem tiver "|n". */
function speak(text, at = 0) {
  let t = at;
  return text.split(/\s+/).map(tok => {
    const [word, pause] = tok.split('|');
    const w = { word, start: Math.round(t * 1000) / 1000, end: Math.round((t + 0.3) * 1000) / 1000 };
    t += 0.3 + (Number(pause) || 0);
    return w;
  });
}
const texts = list => list.map(c => c.text);
const lastWord = t => t.split(' ').pop().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

try {
  check('fecha em fim de frase e em vírgula, sem artigo ou preposição no fim', () => {
    const out = seg.segmentWords(speak('Hoje eu vou te mostrar como eu edito um vídeo inteiro em menos de vinte minutos. Antes de começar, um aviso: tudo o que você vai ver aqui roda no seu computador, sem precisar de conta nem de internet.'), { maxChars: 42 });
    for (const c of out) { assert.ok(c.text.length <= 42, c.text); assert.ok(!seg.DANGLERS.has(lastWord(c.text)) || /[.,!?:;]$/.test(c.text), `pendurada: "${c.text}"`); }
    assert.ok(texts(out).some(t => t.endsWith('minutos.')));
    assert.ok(!texts(out).some(t => /minutos\. \S/.test(t)), 'duas frases na mesma legenda');
  });

  check('pausa longa sempre fecha a legenda, mesmo com espaço sobrando', () => {
    const out = seg.segmentWords(speak('Vai tudo|0.9 embora agora'), { maxChars: 42 });
    assert.deepEqual(texts(out), ['Vai tudo', 'embora agora']);
  });

  check('número com unidade, moeda com valor e nome próprio não se separam', () => {
    const words = speak('Segundo a pesquisa mais de 80 % das pessoas gastou R$ 250 no curso do Cauã Migotto em São Paulo ontem');
    const out = seg.segmentWords(words, { maxChars: 26 });
    const all = texts(out);
    assert.ok(all.join(' ').includes('80%'), 'o sinal de porcentagem cola no número');
    assert.ok(all.some(t => t.includes('R$ 250')), all.join(' | '));
    assert.ok(all.some(t => t.includes('Cauã Migotto')), all.join(' | '));
    assert.ok(all.some(t => t.includes('São Paulo')), all.join(' | '));
  });

  check('hífen solto cola na palavra anterior e as palavras guardam os tempos', () => {
    const out = seg.segmentWords([{ word: 'inscreve', start: 0, end: 0.4 }, { word: '-se', start: 0.4, end: 0.6 }, { word: 'no', start: 0.6, end: 0.7 }, { word: 'canal.', start: 0.7, end: 1.1 }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].text, 'inscreve-se no canal.');
    assert.equal(out[0].words[0].end, 0.6);
    assert.equal(out[0].end, 1.1);
  });

  check('tempo na tela: entra um instante antes, fica para ler, encosta na próxima sem piscar', () => {
    const out = seg.timeCaptions([
      { text: 'Primeiro,', start: 1, end: 1.3, words: [{ w: 'Primeiro,', t: 0, d: 0.3 }] },
      { text: 'eu importo a gravação do celular.', start: 1.45, end: 3, words: [{ w: 'eu', t: 0, d: 0.1 }] },
      { text: 'Depois eu corto.', start: 6, end: 7 }
    ]);
    assert.equal(out[0].start, 0.96);
    assert.equal(out[0].words[0].t, 0.04, 'a palavra continua no mesmo instante da fala');
    assert.ok(Math.abs(out[0].start + out[0].duration - out[1].start) < 0.002, 'intervalo curto é fechado');
    assert.ok(out[1].start >= 1.3, 'não invade a fala da legenda anterior');
    assert.ok(out[1].start + out[1].duration >= 3.2 - 0.001 && out[1].start + out[1].duration < 6, 'fica 0,2 s depois da fala');
    const quick = seg.timeCaptions([{ text: 'Uma frase bem comprida dita depressa demais', start: 0, end: 0.9 }, { text: 'fim', start: 9, end: 9.3 }]);
    assert.ok(quick[0].duration >= seg.readingTime(quick[0].text) - 0.001, 'tempo mínimo de leitura quando há silêncio depois');
  });

  check('compositor: duas linhas equilibradas, sem palavra órfã nem artigo no fim da linha', () => {
    const lib = require('@napi-rs/canvas');
    require(path.join(ROOT, 'src/core/fonts')).registerBundledFonts(lib);
    const ctx = lib.createCanvas(8, 8).getContext('2d');
    const pid = storage.createProject({ title: 'QA quebra', format: '9:16', resolution: '1080p', fps: 30 }).id;
    te.applyOperations(pid, [{ type: 'addCaptions', captions: [{ id: 'c1', text: 'mais tende a performance dele cair também.', start: 0, duration: 2 }, { id: 'c2', text: 'existe um incentivo próprio da plataforma', start: 2, duration: 2 }] }], { client: 'teste' });
    const tl = te.getTimeline(pid);
    for (const id of ['c1', 'c2']) {
      const clip = tl.clips.find(c => c.id === id);
      const L = compositor.layoutText(ctx, clip, tl);
      assert.equal(L.lines.length, 2, clip.text);
      const [a, b] = L.lines.map(l => l.width);
      assert.ok(Math.min(a, b) / Math.max(a, b) > 0.55, `desequilibrada: ${L.lines.map(l => l.text).join(' / ')}`);
      assert.ok(!/\b(o|a|da|de|do|um|uma|e|que)$/.test(L.lines[0].text), `linha pendurada: ${L.lines[0].text}`);
      // título com o mesmo texto continua enchendo a primeira linha (só a legenda é equilibrada)
      const title = compositor.layoutText(ctx, { ...clip, type: 'text' }, tl);
      assert.ok(title.lines[0].width >= L.lines[0].width);
    }
    // palavra a palavra usa a mesma quebra
    te.applyOperations(pid, [{ type: 'addCaptions', replaceExisting: true, stylePreset: 'cap-karaoke', captions: [{ id: 'k1', text: 'mais tende a performance dele cair também.', start: 0, duration: 2, words: 'mais tende a performance dele cair também.'.split(' ').map((w, i) => ({ w, t: i * 0.25, d: 0.25 })) }] }], { client: 'teste' });
    const tl2 = te.getTimeline(pid);
    const frame = compositor.collectLayers(tl2, 0.5, { ctx });
    const k1 = tl2.clips.find(c => c.id === 'k1');
    assert.ok(k1.words.length === 7 && frame, 'legenda cinética montada');

    const text = 'Mais de 80% das pessoas assistem';
    te.applyOperations(pid, [{ type: 'addCaptions', replaceExisting: true, stylePreset: 'cap-pop', captions: [
      { id: 'pop', text, start: 0, duration: 2, words: text.split(' ').map((w, i) => ({ w, t: i * 0.25, d: 0.25 })) }
    ] }], { client: 'teste' });
    const tl3 = te.getTimeline(pid);
    const layout = compositor.layoutClipText(ctx, tl3.clips.find(c => c.id === 'pop'), tl3);
    assert.equal(layout.kinetic, true);
    assert.equal(layout.lines.length, 2);
    assert.ok(layout.lines.some(l => l.words.map(w => w.text).join(' ').includes('DAS PESSOAS')));
    const [a, b] = layout.lines.map(l => l.width);
    assert.ok(Math.min(a, b) / Math.max(a, b) >= 0.55);
  });

  check('limite por legenda acompanha o estilo e o formato (no máximo duas linhas)', () => {
    const pid = storage.createProject({ title: 'QA limite', format: '9:16', resolution: '1080p', fps: 30 }).id;
    const tl = te.getTimeline(pid);
    const plain = captionService.captionLimit(tl, { stylePreset: 'caption' });
    const pop = captionService.captionLimit(tl, { stylePreset: 'cap-pop' });
    assert.equal(plain.maxChars, 42);
    const big = captionService.captionLimit(tl, { stylePreset: 'cap-pop', style: { fontSize: 110 } });
    assert.ok(pop.maxChars <= 42 && big.maxChars < pop.maxChars && big.maxChars >= 10, `letra grande cabe menos: ${big.maxChars} < ${pop.maxChars}`);
    for (const c of captionService.fitChunks(speak('existe um incentivo próprio da plataforma pra distribuir esse formato'), big)) assert.ok(big.lines(c.text) <= 2 || c.words.length === 1, `3 linhas: ${c.text}`);
    const words = speak('existe um incentivo próprio da plataforma pra distribuir esse formato de anúncio para todo mundo que precisa');
    for (const c of captionService.fitChunks(words, pop)) assert.ok(pop.lines(c.text) <= 2, `3 linhas: ${c.text}`);
    assert.equal(captionService.captionLimit(tl, { stylePreset: 'caption', maxChars: 20 }).maxChars, 20, 'o limite pedido continua valendo');
  });

  check('vocabulário: aprende nomes corrigidos, ignora palavra comum, corrige a caixa', () => {
    assert.deepEqual(captionService.learnVocabulary(['Phanes', 'legenda', 'CapCut,', 'Cauã Migotto', 'de novo', '4K']), ['Phanes', 'CapCut', 'Cauã Migotto', '4K']);
    assert.deepEqual(captionService.learnVocabulary(['phanes', 'Phanes']), [], 'sem repetir');
    assert.equal(storage.getDesktopSettings().whisperVocabulary, 'Phanes, CapCut, Cauã Migotto, 4K');
    const fixed = captionService.applyVocabularySpelling({ segments: [{ text: 'o CAPCut e o phanes.', words: [{ word: 'o' }, { word: 'CAPCut' }, { word: 'e' }, { word: 'o' }, { word: 'phanes.' }] }] }, captionService.vocabulary());
    assert.equal(fixed.segments[0].text, 'o CapCut e o Phanes.');
    // nome partido em pedaços, nome de duas palavras sem acento e o engano que o usuário já corrigiu uma vez
    assert.equal(captionService.learnAliases([{ from: 'Fano', to: 'Phanes' }, { from: 'phanes', to: 'Phanes' }, { from: 'gato', to: 'cachorro' }]), 1);
    const heard = captionService.applyVocabularySpelling({ segments: [{ text: 'x', words: [{ word: 'o', start: 0, end: 0.1 }, { word: 'CAP', start: 0.1, end: 0.3 }, { word: 'CUT', start: 0.3, end: 0.5 }, { word: 'pelo', start: 0.5, end: 0.7 }, { word: 'Fano,', start: 0.7, end: 1 }, { word: 'do', start: 1, end: 1.1 }, { word: 'caua', start: 1.1, end: 1.4 }, { word: 'migotto.', start: 1.4, end: 1.9 }, { word: 'fano', start: 2, end: 2.3 }] }] }, captionService.vocabulary(), storage.getDesktopSettings().whisperAliases);
    assert.equal(heard.segments[0].text, 'o CapCut pelo Phanes, do Cauã Migotto. fano');
    assert.deepEqual([heard.segments[0].words[1].start, heard.segments[0].words[1].end], [0.1, 0.5], 'o nome juntado cobre o tempo dos pedaços');
    storage.saveDesktopSettings({ whisperVocabulary: ' Phanes;  phanes\nCapCut ,, ' });
    assert.equal(storage.getDesktopSettings().whisperVocabulary, 'Phanes, CapCut');
  });

  check('trocar o estilo depois de gerar: a legenda que passaria de duas linhas é dividida sem perder palavra nem tempo', () => {
    const lib = require('@napi-rs/canvas');
    const ctx = lib.createCanvas(8, 8).getContext('2d');
    const pid = storage.createProject({ title: 'QA troca de estilo', format: '9:16', resolution: '1080p', fps: 30 }).id;
    const text = 'mais tende a performance dele cair também.';
    const words = text.split(' ').map((w, i) => ({ w, t: 0.04 + i * 0.3, d: 0.28 }));
    te.applyOperations(pid, [{ type: 'addCaptions', captions: [
      { id: 'longa', text, start: 1, duration: 2.4, words },
      { id: 'curta', text: 'Isso é fato.', start: 3.4, duration: 1, words: 'Isso é fato.'.split(' ').map((w, i) => ({ w, t: i * 0.3, d: 0.28 })) },
      { id: 'editada', text: 'mais tende a performance dele despencar de vez também.', start: 5, duration: 2.4, words }
    ] }], { client: 'teste' });
    assert.equal(te.getTimeline(pid).clips.filter(c => c.type === 'caption').length, 3);
    const res = te.applyOperations(pid, [{ type: 'styleAllCaptions', preset: 'cap-pop' }], { client: 'teste' });
    const tl = te.getTimeline(pid);
    const caps = tl.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start);
    const parts = caps.filter(c => c.start >= 1 && c.start < 3.4);
    assert.ok(parts.length >= 2, `a legenda longa foi dividida (${parts.length})`);
    for (const c of parts) assert.ok(compositor.layoutText(ctx, c, tl).lines.length <= 2, `3 linhas: ${c.text}`);
    assert.equal(parts.map(c => c.text).join(' '), text, 'nenhuma palavra perdida');
    assert.equal(parts[0].id, 'longa', 'a primeira parte mantém o id');
    assert.equal(parts[0].start, 1);
    for (let i = 1; i < parts.length; i++) assert.ok(Math.abs(parts[i - 1].start + parts[i - 1].duration - parts[i].start) < 0.002, 'as partes ficam encostadas');
    assert.ok(Math.abs(parts.at(-1).start + parts.at(-1).duration - 3.4) < 0.002, 'termina onde a original terminava');
    // cada palavra continua no mesmo instante do vídeo
    const spoken = parts.flatMap(c => c.words.map(w => Math.round((c.start + w.t) * 1000) / 1000));
    assert.deepEqual(spoken, words.map(w => Math.round((1 + w.t) * 1000) / 1000));
    assert.equal(caps.find(c => c.id === 'curta').text, 'Isso é fato.');
    assert.equal(caps.filter(c => c.start >= 5).length, 1, 'texto editado à mão não é dividido');
    assert.ok(/dividida/.test(JSON.stringify(res)), 'o resumo conta a divisão');
  });

  console.log(`\nverify-caption-segmenter: ${passed} checks ok`);
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* o sistema limpa depois */ }
}
