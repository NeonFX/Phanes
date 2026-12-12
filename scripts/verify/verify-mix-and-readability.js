'use strict';
/**
 * Verifica as regras de mixagem "voz primeiro" e de tempo de leitura (sem projeto, sem render):
 *   node scripts/verify/verify-mix-and-readability.js
 */
const assert = require('node:assert/strict');
const levels = require('../../src/core/audio/audio-levels');
const tt = require('../../src/core/speech/text-timing');
const soundLibrary = require('../../src/core/audio/sound-library');

let n = 0; const ok = (name, fn) => { fn(); n++; console.log(`  ok  ${name}`); };

// ---- papéis: interface "drop" não é sub-drop
ok('roleOf separa sub-drop de drop de interface', () => {
  assert.equal(levels.roleOf({ category: 'impact', name: 'sub-drop' }), 'drop');
  assert.equal(levels.roleOf({ name: 'Bass Drop 03' }), 'drop');
  assert.equal(levels.roleOf({ category: 'ui', name: 'lib-k-interface-drop-002.wav' }), 'ui');
  assert.equal(levels.roleOf({ category: 'click', name: 'typing-burst' }), 'typing');
});

// ---- ganho relativo à voz: efeitos ficam abaixo dela pelo papel; sobre palavras, 3 dB a menos
ok('effectGain coloca o efeito no alvo do papel relativo à voz', () => {
  const a = { momentaryMaxLufs: -10 };
  const g = levels.effectGain({ analysis: a, role: 'whoosh', voiceLufs: -16 });
  assert.equal(g.targetMomentaryLufs, -23);
  assert.ok(Math.abs(20 * Math.log10(g.volume) - (-13)) < 0.2);
  const s = levels.effectGain({ analysis: a, role: 'whoosh', voiceLufs: -16, inSpeech: true });
  assert.equal(s.targetMomentaryLufs, -26);
  const imp = levels.effectGain({ analysis: a, role: 'impact', voiceLufs: -16 });
  assert.ok(imp.targetMomentaryLufs > g.targetMomentaryLufs, 'impacto fica mais perto da voz que whoosh');
  assert.ok(imp.targetMomentaryLufs < -16, 'mas abaixo da voz');
});

// ---- medição K-ponderada: senoide de 1 kHz a −20 dBFS ≈ −23 LUFS (referência BS.1770)
ok('analyzeBuffer mede loudness de referência', () => {
  const SR = 48000, N = SR * 3, L = new Float32Array(N), R = new Float32Array(N), amp = Math.pow(10, -20 / 20);
  for (let i = 0; i < N; i++) L[i] = R[i] = amp * Math.sin(2 * Math.PI * 1000 * i / SR);
  const a = levels.analyzeBuffer({ n: N, L, R });
  assert.ok(Math.abs(a.integratedLufs - (-20)) < 0.6, `integrada ${a.integratedLufs}`); // estéreo soma 2 canais: −23 + 3
});

// ---- kit moderno embarcado
ok('kit moderno de efeitos existe no catálogo', () => {
  for (const id of ['sub-drop', 'bass-boom', 'punch-hit', 'reverse-swell', 'swipe-short', 'whoosh-hit', 'glitch-stutter', 'typing-burst', 'shutter', 'notify-soft']) assert.ok(soundLibrary.getSound(id), id);
});

// ---- leitura
ok('readTime: texto não falado x falado', () => {
  assert.ok(Math.abs(tt.readTime('MAPA MONTADO') - 1.06) < 0.01);
  assert.equal(tt.readTime('OK'), 0.8);
  assert.equal(tt.readTime('SEMANA', { spoken: true }), 0.45);
});
ok('analyze marca texto rápido e aceita legenda que repete a fala', () => {
  const r = tt.analyze([{ text: 'Plataforma caiu', start: 10, end: 10.4, px: 50 }, { text: 'SEMANA', start: 20, end: 20.55, px: 90 }], { words: [{ text: 'semana', start: 20.05, end: 20.5 }] });
  assert.equal(r.tooFast, 1);
  assert.equal(r.items[0].text, 'Plataforma caiu');
  assert.equal(r.issues[0].code, 'TEXT_TOO_FAST');
});
ok('analyze: "1 SEMANA" casa com "uma semana" falado', () => {
  const r = tt.analyze([{ text: '1 SEMANA', start: 5, end: 5.8, px: 80 }], { words: [{ text: 'uma', start: 4.9, end: 5.1 }, { text: 'semana', start: 5.1, end: 5.5 }] });
  assert.equal(r.tooFast, 0);
});
ok('máquina de escrever vira um único texto (desde a primeira letra)', () => {
  const steps = ['um', 'um o', 'um ob', 'um obby', 'um obby de lava'].map((t, i) => ({ text: t, start: 1 + i * 0.1, end: 1.1 + i * 0.1, px: 40 }));
  steps[steps.length - 1].end = 3.5;
  const m = tt.mergeSpans(steps);
  assert.equal(m.length, 1); assert.equal(m[0].text, 'um obby de lava'); assert.equal(m[0].start, 1); assert.equal(m[0].end, 3.5);
});
ok('número que corre vira um único texto com o valor final (dois contadores lado a lado não se misturam)', () => {
  const spans = [{ text: 'Vendas', start: 0, end: 4, px: 40 }, { text: '0%', start: 0, end: 2, px: 90 }];
  for (let i = 0; i < 30; i++) spans.push({ text: `${i * 3 + 1}%`, start: 2 + i / 30, end: 2 + (i + 1) / 30, px: 90 }, { text: `R$ ${1000 + i * 7},50`, start: 2 + i / 30, end: 2 + (i + 1) / 30, px: 60 });
  spans.push({ text: '91%', start: 3, end: 4, px: 90 }, { text: 'R$ 1.210,50', start: 3, end: 4, px: 60 });
  const m = tt.mergeSpans(spans);
  assert.deepEqual(m.map(s => s.text).sort(), ['91%', 'R$ 1.210,50', 'Vendas']);
  const pct = m.find(s => s.text === '91%'); assert.equal(pct.start, 0); assert.equal(pct.end, 4); assert.equal(pct.counter, true);
  assert.equal(tt.analyze(spans).tooFast, 0);
  // rótulo miúdo de desenho que surge junto não disputa o olho: só texto de tamanho parecido (≥ 60% do corpo) soma tempo
  { const lab = ['19h', '20h', '21h', '22h', '23h'].map((t, i) => ({ text: t, start: 2 + i * 0.05, end: 6, px: 30 })), big = { text: '13 de fevereiro', start: 2, end: 3.5, px: 96 };
    const one = tt.analyze([big, ...lab]).items.find(i => i.text === big.text); assert.equal(one, undefined, 'rótulos miúdos não somam: ' + JSON.stringify(one));
    const riv = tt.analyze([big, ...lab.map(l => ({ ...l, px: 80 }))]).items.find(i => i.text === big.text); assert.ok(riv && riv.together === 6 && riv.required > 2, 'textos do mesmo porte somam: ' + JSON.stringify(riv)); }
  // números diferentes que NÃO se sucedem (dois preços fixos na tela) continuam dois textos
  assert.equal(tt.mergeSpans([{ text: 'R$ 10', start: 0, end: 2, px: 40 }, { text: 'R$ 20', start: 0, end: 2, px: 40 }]).length, 2);
});
ok('fragmento de 1 quadro dentro de outro texto não é leitura', () => {
  const m = tt.mergeSpans([{ text: 'RIS', start: 2, end: 2.03 }, { text: 'LAVA_RISE', start: 1, end: 4 }]);
  assert.deepEqual(m.map(x => x.text), ['LAVA_RISE']);
});
ok('texto que continua entre composições vizinhas não "some" no corte', () => {
  const r = tt.analyze([{ text: 'MAPA MONTADO', start: 20, end: 21.0 }, { text: 'MAPA MONTADO', start: 21.0, end: 22.2 }], {});
  assert.equal(r.tooFast, 0);
});

console.log(`[verify-mix-and-readability] ${n} verificações ok`);
