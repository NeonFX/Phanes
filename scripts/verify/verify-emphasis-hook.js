#!/usr/bin/env node
'use strict';
/**
 * Ênfase na fala e gancho (src/core/speech/speech-emphasis.js, retention action=emphasis|hook, publishing openingHistory).
 * Fala sintética com prosódia conhecida (palavras harmônicas com F0 e nível controlados): uma palavra mais alta, uma
 * mais aguda, uma alongada depois de pausa. Confere a medida (pitch e volume), a ordem dos candidatos com a evidência,
 * o cache, as frases de abertura fria (sem as que apontam para trás, CTA e saudação) e o histórico das aberturas.
 * Storage temporário; transcrição injetada.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-emphasis-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const { mediaIntelligenceService: mi } = require(path.join(ROOT, 'src/core/vision/media-intelligence-service'));
const se = require(path.join(ROOT, 'src/core/speech/speech-emphasis'));
const publishing = require(path.join(ROOT, 'src/core/publishing/publishing'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const tool = args => executeMcpTool('retention', args, { clientName: 'teste', transport: 'test', scopes: ['read', 'edit'] });

/* fala sintética: frases com palavras harmônicas (F0 ~120 Hz, -20 dBFS); três palavras marcadas */
const SENTENCES = [
  'Oi pessoal, tudo bem com vocês hoje.',
  'Hoje vamos falar de |edição de vídeo.',
  'Isso ajuda bastante no começo.',
  'Eu dobrei minha audiência em *30 dias com um truque simples.',
  'Ninguém fala sobre esse ^erro na edição?',
  'Deixa o like e se inscreve no canal.'
];
const SR = 16000;
function synth() {
  const words = [], parts = [];
  let t = 0.3;
  const syl = w => Math.max(1, (w.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '').match(/[aeiouy]+/g) || []).length);
  let k = 0;
  for (const s of SENTENCES) {
    for (let raw of s.split(' ')) {
      let loud = 1, f0 = 120 * (1 + 0.03 * Math.sin(k++ * 1.7)), stretch = 1;
      if (raw.startsWith('*')) { loud = 2.5; raw = raw.slice(1); }
      if (raw.startsWith('^')) { f0 = 170; raw = raw.slice(1); }
      if (raw.startsWith('|')) { stretch = 2; raw = raw.slice(1); t += 0.5; }
      const dur = (0.12 * syl(raw) + 0.06) * stretch;
      words.push({ word: raw, start: +t.toFixed(3), end: +(t + dur).toFixed(3), probability: 0.95, f0, loud });
      t += dur + 0.06;
    }
    t += 0.5;
  }
  const n = Math.ceil((t + 0.5) * SR), x = new Float32Array(n);
  for (const w of words) {
    const a = Math.floor(w.start * SR), b = Math.floor(w.end * SR);
    for (let i = a; i < b; i++) {
      const tt = (i - a) / SR, env = Math.min(1, tt / 0.02, (b - i) / SR / 0.04);
      let v = 0;
      for (let h = 1; h * w.f0 < 3000; h++) v += Math.sin(2 * Math.PI * w.f0 * h * tt) / h;
      x[i] = 0.1 * w.loud * env * v * 0.6;
    }
  }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(x[i] * 32767))), 44 + i * 2);
  return { words, wav: buf, duration: t + 0.5 };
}

(async () => {
  try {
    await check('medida: altura (autocorrelação) e sinais de texto', async () => {
      for (const f0 of [95, 150, 280]) {
        const x = new Float32Array(4000);
        for (let i = 0; i < x.length; i++) { let v = 0; for (let h = 1; h * f0 < 3500; h++) v += Math.sin(2 * Math.PI * f0 * h * i / 8000) / h; x[i] = v; }
        const p = se.pitchAt(x, 400);
        assert.ok(Math.abs(p - f0) / f0 < 0.02, `F0 ${f0} → ${p}`);
      }
      let seed = 3; const noise = new Float32Array(4000).map(() => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5));
      assert.equal(se.pitchAt(noise, 400), null, 'ruído não tem altura');
      assert.deepEqual(se.lexicalOf('30'), ['número']);
      assert.ok(se.lexicalOf('ninguém').includes('negação'));
      assert.equal(se.syllables('edição'), 3);
    });

    const S = synth();
    fs.writeFileSync(path.join(OUT, 'voz.wav'), S.wav);
    const p = storage.createProject({ title: 'QA ênfase', resolution: '720p', fps: 30 }), pid = p.id;
    await media.importLocalMedia(pid, path.join(OUT, 'voz.wav'), { targetName: 'voz.wav' });
    const WORDS = S.words.map(({ word, start, end, probability }) => ({ word, start, end, probability }));
    const realRecord = mi.loadRecord.bind(mi), realWords = mi.wordsInRange.bind(mi);
    mi.loadRecord = (id, name) => (id === pid && name === 'voz.wav' ? { transcript: { file: 'sintetica.json', available: true, wordCount: WORDS.length }, updatedAt: 'x', audio: { silences: [] } } : realRecord(id, name));
    mi.wordsInRange = (id, name, a, b) => (id === pid && name === 'voz.wav' ? WORDS.filter(w => w.end > a + 0.001 && w.start < b - 0.001) : realWords(id, name, a, b));
    te.applyOperations(pid, [{ type: 'addMedia', clipId: 'voz', mediaName: 'voz.wav', trackId: 'a1', duration: +S.duration.toFixed(3) }], { client: 'teste' });

    await check('prosódia por palavra: o volume e a altura medidos batem com o sintetizado', async () => {
      const feats = await se.mediaFeatures(pid, 'voz.wav');
      assert.equal(feats.length, WORDS.length);
      const byWord = w => feats.find(f => f.text === w);
      const base = feats.filter(f => !['30', 'erro'].includes(f.text)).map(f => f.db).sort((a, b) => a - b)[Math.floor(feats.length / 2)];
      assert.ok(Math.abs(byWord('30').db - base - 8) < 1.5, `+8 dB: ${byWord('30').db} − ${base}`);
      assert.ok(Math.abs(byWord('erro').f0 - 170) < 5, `F0 170: ${byWord('erro').f0}`);
      const normal = feats.filter(f => f.text !== 'erro' && f.f0);
      assert.ok(normal.length > WORDS.length * 0.8 && normal.every(f => Math.abs(f.f0 - 120) < 8), 'as demais perto de 120 Hz');
      const files = fs.readdirSync(path.join(storage.projectPaths(pid).proxies, 'speech-features'));
      assert.equal(files.length, 1, 'medida em cache');
    });

    await check('emphasis: as três palavras marcadas no topo, com a evidência certa', async () => {
      const r = await tool({ action: 'emphasis', projectId: pid });
      const get = w => r.words.find(x => x.text.replace(/[^\wÀ-ú]/g, '') === w);
      const n30 = get('30'), erro = get('erro'), edicao = r.words.find(x => x.text === 'edição' && x.evidence.pauseBefore > 0.4);
      assert.ok(n30 && n30.score >= 0.55 && n30.evidence.loudDb >= 6, `30: ${JSON.stringify(n30)}`);
      assert.ok(erro && erro.score >= 0.45 && erro.evidence.pitchSt >= 5, `erro: ${JSON.stringify(erro)}`);
      assert.ok(edicao && edicao.evidence.stretch >= 1.6 && edicao.why.some(x => /pausa/.test(x)), `edição: ${JSON.stringify(edicao)}`);
      for (const w of ['canal', 'bastante', 'vocês']) { const x = get(w); assert.ok(!x || x.score < 0.4, `${w} não é ênfase (${x?.score})`); }
      const s4 = r.perSentence.find(s => /30/.test(s.text));
      assert.equal(s4.word, '30');
      assert.equal(r.coverage.share, 1);
      const again = Date.now(); await tool({ action: 'emphasis', projectId: pid }); assert.ok(Date.now() - again < 1500, 'segunda leitura vem do cache');
    });

    await check('hook: frases que abrem sozinhas; as que apontam para trás, CTA e saudação ficam de fora', async () => {
      const r = await tool({ action: 'hook', projectId: pid, limit: 6 });
      assert.equal(r.opener.type, 'saudação');
      assert.ok(r.current.some(c => c.id === 'HOOK_OPENER' && c.status === 'warn'));
      const texts = r.candidates.map(c => c.text);
      assert.ok(/30 dias/.test(texts[0]) || /erro/.test(texts[0]), `primeira: ${texts[0]}`);
      assert.ok(texts.some(t => /30 dias/.test(t)) && texts.some(t => /erro/.test(t)));
      assert.ok(!texts.some(t => /^Isso/.test(t)), 'referência ao que veio antes');
      assert.ok(!texts.some(t => /inscreve/.test(t)), 'CTA');
      const c = r.candidates.find(x => /30 dias/.test(x.text));
      assert.equal(c.source.length, 1);
      assert.equal(c.source[0].mediaName, 'voz.wav');
      const first = WORDS.find(w => w.word === 'Eu'), last = WORDS.find(w => w.word === 'simples.');
      assert.ok(Math.abs(c.source[0].srcIn - first.start) < 0.01 && Math.abs(c.source[0].srcOut - last.end) < 0.01, JSON.stringify(c.source));
      assert.ok(c.reasons.includes('número ou valor concreto'));
      assert.ok(r.history.note, 'sem publicações: diz como trazer a curva');
    });

    await check('histórico: aberturas publicadas (retrato em disco) por tipo de abertura', async () => {
      // openingHistory lê só o retrato em disco do desempenho do vídeo
      const root = path.join(OUT, 'pubroot');
      const createAnalytics = require(path.join(ROOT, 'src/core/publishing/publishing-analytics'));
      const pts = Array.from({ length: 100 }, (_, i) => ({ ratio: i / 99, watch: 1 - i / 99 * 0.6, relative: null }));
      fs.mkdirSync(path.join(root, 'analytics', 'acc1'), { recursive: true });
      fs.writeFileSync(path.join(root, 'analytics', 'acc1', 'video-vid1.json'), JSON.stringify({ videoId: 'vid1', title: 'Vídeo 1', publishedAt: '2026-10-01T10:00:00Z', durationSeconds: 300, totals: { views: 900 }, retention: { points: pts }, fetchedAt: '2026-10-05T00:00:00Z' }));
      const an = createAnalytics({ rootDir: root, readState: () => ({ publications: [{ id: 'p1', mode: 'api', accountId: 'acc1', projectId: pid, remote: { id: 'vid1' } }, { id: 'p2', mode: 'api', accountId: 'acc1', remote: { id: 'nada' } }], accounts: [] }), findAccount: () => null, provider: () => ({}), tokenFor: () => null, fail: (c, m) => { throw new Error(m); }, atomicWriteJsonSync: () => {} });
      const h = an.openingHistory();
      assert.equal(h.length, 1);
      assert.ok(Math.abs(h[0].intro.at - 30) < 2, `intro em ${h[0].intro.at} s`);
      assert.ok(Math.abs(h[0].intro.watch - (1 - 30 / 300 * 0.6)) < 0.02, `intro ${h[0].intro.watch}`);
      // o gancho cruza o histórico com o tipo de abertura de cada projeto (mesma duração = timeline do vídeo publicado)
      const dur = te.getTimeline(pid).duration;
      const real = publishing.openingHistory;
      publishing.openingHistory = () => [
        { publicationId: 'a', projectId: pid, title: 'A', publishedAt: '2026-10-02', durationSeconds: dur, views: 10, intro: { at: 8, watch: 0.5 }, end: { watch: 0.2 }, firstDrop: null },
        { publicationId: 'b', projectId: pid, title: 'B', publishedAt: '2026-10-01', durationSeconds: dur, views: 10, intro: { at: 8, watch: 0.6 }, end: { watch: 0.2 }, firstDrop: null },
        { publicationId: 'c', projectId: null, title: 'C', publishedAt: '2026-09-01', durationSeconds: 100, views: 10, intro: { at: 25, watch: 0.7 }, end: { watch: 0.3 }, firstDrop: null }
      ];
      try {
        const r = await tool({ action: 'hook', projectId: pid });
        assert.equal(r.history.videos.length, 3);
        assert.equal(r.history.videos[0].opener.type, 'saudação');
        assert.ok(!r.history.videos[2].opener, 'sem projeto: sem tipo de abertura');
        assert.deepEqual(r.history.byOpener, [{ type: 'saudação', videos: 2, introWatch: 0.55 }]);
      } finally { publishing.openingHistory = real; }
    });

    console.log(`\nÊnfase e gancho: ${passed} verificações ok.`);
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(err => { console.error(err); process.exit(1); });
