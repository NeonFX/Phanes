#!/usr/bin/env node
'use strict';
/**
 * Edição pela transcrição (transcript_edit + operação removeTimeRanges): texto da timeline, corte por
 * palavras com bordas ajustadas à fala, sincronia entre faixas (vídeo, voz, trilha, texto, legendas,
 * marcadores), hesitações, citação, conflito de revisão, faixa bloqueada, desfazer e escopos.
 * A transcrição é sintética (sem Whisper). Roda num storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-transcript-edit-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media, mediaIntelligenceService: mi } = require(path.join(ROOT, 'src/core'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
const call = (args, ctx = agent) => executeMcpTool('transcript_edit', args, ctx);
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const near = (a, b, tol = 0.002, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} ≠ ${b}`);

// fala sintética: "Olá ahn pessoal hoje vamos falar de edição pelo texto. | E isso é muito simples. Tchau"
const WORDS = [['Olá', 0.5, 0.8], ['ahn', 1.1, 1.4], ['pessoal', 1.7, 2.2], ['hoje', 2.5, 2.8], ['vamos', 2.85, 3.2], ['falar', 3.25, 3.6], ['de', 3.62, 3.75], ['edição', 3.8, 4.4], ['pelo', 4.45, 4.7], ['texto.', 4.75, 5.3],
  ['E', 6.3, 6.45], ['isso', 6.5, 6.8], ['é', 6.85, 6.95], ['muito', 7.0, 7.3], ['simples.', 7.35, 8.0], ['Tchau', 9.0, 9.4]].map(([word, start, end]) => ({ word, start, end, probability: 0.95 }));

(async () => {
  try {
    const p = storage.createProject({ title: 'QA edição por texto', resolution: '720p', fps: 30 }), pid = p.id;
    ff(['-f', 'lavfi', '-i', "aevalsrc='0.2*sin(2*PI*220*t)':s=48000:d=12", '-c:a', 'pcm_s16le', path.join(OUT, 'voz.wav')]);
    ff(['-f', 'lavfi', '-i', "aevalsrc='0.05*sin(2*PI*110*t)':s=48000:d=12", '-c:a', 'pcm_s16le', path.join(OUT, 'trilha.wav')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=12', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(OUT, 'cam.mp4')]);
    for (const f of ['voz.wav', 'trilha.wav', 'cam.mp4']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    // a gravação "voz.wav" tem transcrição (sintética); as outras não
    const realRecord = mi.loadRecord.bind(mi), realWords = mi.wordsInRange.bind(mi);
    mi.loadRecord = (id, name) => (id === pid && name === 'voz.wav' ? { transcript: { file: 'sintetica.json', available: true, wordCount: WORDS.length }, updatedAt: 'x', audio: { silences: [] } } : realRecord(id, name));
    mi.wordsInRange = (id, name, a, b) => (id === pid && name === 'voz.wav' ? WORDS.filter(w => w.end > a + 0.001 && w.start < b - 0.001) : realWords(id, name, a, b));

    te.applyOperations(pid, [
      { type: 'setSettings', width: 320, height: 180 },
      { type: 'addMedia', clipId: 'cam', mediaName: 'cam.mp4', trackId: 'v1', duration: 12 },
      { type: 'addMedia', clipId: 'voz', mediaName: 'voz.wav', trackId: 'a1', duration: 12 },
      { type: 'addMedia', clipId: 'bed', mediaName: 'trilha.wav', trackId: 'a2', duration: 12 },
      { type: 'addText', clipId: 'titulo', text: 'Edição pelo texto', start: 0, duration: 6, trackId: 'tx1' },
      { type: 'addCaptions', captions: [{ id: 'leg1', text: 'pessoal hoje vamos falar', start: 1.7, duration: 1.9, words: [{ w: 'pessoal', t: 0, d: 0.5 }, { w: 'hoje', t: 0.8, d: 0.3 }, { w: 'vamos', t: 1.15, d: 0.35 }, { w: 'falar', t: 1.55, d: 0.35 }] }] },
      { type: 'addMarker', markerId: 'm7', time: 7, label: 'Segunda parte' },
      { type: 'addMarker', markerId: 'm3', time: 3, label: 'Dentro do corte' }
    ], { client: 'qa' });
    const clips = () => te.getTimeline(pid).clips;
    const byTrack = t => clips().filter(c => c.trackId === t).sort((a, b) => a.start - b.start);

    let g;
    await check('get: palavras no tempo da timeline, parágrafos, hesitação marcada e estado da transcrição', async () => {
      g = await call({ action: 'get', projectId: pid });
      assert.equal(g.words.length, WORDS.length);
      assert.deepEqual(g.words.slice(0, 3).map(w => w.text), ['Olá', 'ahn', 'pessoal']);
      assert.equal(g.paragraphs.length, 3, JSON.stringify(g.paragraphs));
      const ahn = g.marks.find(m => m.type === 'filler');
      assert.ok(ahn && ahn.recommended && ahn.words.includes(1), JSON.stringify(g.marks));
      assert.equal(g.fillers.count, 1);
      assert.deepEqual(g.medias.find(m => m.mediaName === 'voz.wav').transcribed, true);
      assert.equal(g.medias.find(m => m.mediaName === 'cam.mp4').transcribed, false);
      assert.equal(g.joins.length, 0);
    });

    await check('escopos: ler é leitura, cortar exige edição', async () => {
      await call({ action: 'get', projectId: pid }, { ...agent, scopes: ['read'] });
      await assert.rejects(call({ action: 'delete', projectId: pid, words: [3] }, { ...agent, scopes: ['read'] }), /Permissão negada/);
    });

    await check('dryRun: bordas na fala — fica a maior pausa, o corte para antes do ataque da próxima palavra', async () => {
      const d = await call({ action: 'delete', projectId: pid, words: [3, 4], dryRun: true });
      assert.equal(d.dryRun, true);
      assert.equal(d.ranges.length, 1);
      assert.equal(d.ranges[0].text, 'hoje vamos');
      near(d.ranges[0].start, 2.5, 0.002, 'início');            // mantém os 0,30 s depois de "pessoal"
      near(d.ranges[0].end, 3.225, 0.002, 'fim');               // 25 ms antes de "falar"
      assert.equal(te.getTimeline(pid).revision, g.revision, 'dryRun mudou a timeline');
    });

    let rev1;
    await check('delete: corta em todas as faixas, em sincronia, numa transação', async () => {
      const dur0 = te.getTimeline(pid).duration;
      const r = await call({ action: 'delete', projectId: pid, words: [3, 4], expectedRevision: g.revision });
      rev1 = r.revision;
      near(r.seconds, 0.725, 0.002, 'segundos');
      const tl = te.getTimeline(pid);
      near(tl.duration, dur0 - 0.725, 0.01, 'duração');
      // vídeo e voz divididos: o pedaço depois do corte começa onde o corte começou e retoma a origem no fim do corte
      for (const t of ['v1', 'a1']) {
        const [a, b] = byTrack(t);
        assert.equal(byTrack(t).length, 2, `${t}: ${byTrack(t).length} clipes`);
        near(a.start + a.duration, 2.5, 0.002, `${t} fim do 1º`);
        near(b.start, 2.5, 0.002, `${t} início do 2º`);
        near(b.inPoint, 3.225, 0.002, `${t} origem do 2º`);
        assert.ok(a.audio.fadeOut >= 0.012 && b.audio.fadeIn >= 0.012, 'emenda sem fade');
      }
      // trilha e título só encolhem (a trilha não pula)
      const [bed] = byTrack('a2'); assert.equal(byTrack('a2').length, 1); near(bed.duration, 12 - 0.725, 0.002, 'trilha'); assert.equal(bed.inPoint || 0, 0);
      const [tit] = byTrack('tx1'); near(tit.duration, 6 - 0.725, 0.002, 'título');
      // legenda perde as palavras cortadas e continua alinhada a "falar"
      const leg = byTrack('cap1');
      assert.equal(leg.length, 1);
      assert.equal(leg[0].text, 'pessoal falar');
      near(leg[0].start + leg[0].words[1].t, 2.525, 0.01, 'legenda "falar"');
      // marcadores: o de dentro do corte sai, o de depois anda junto
      const marks = tl.markers.map(m => [m.id, m.time]);
      assert.deepEqual(marks.map(m => m[0]), ['m7']);
      near(marks[0][1], 7 - 0.725, 0.002, 'marcador');
      // o texto da timeline agora lê sem as palavras
      const after = await call({ action: 'get', projectId: pid });
      assert.deepEqual(after.words.slice(2, 4).map(w => w.text), ['pessoal', 'falar']);
      near(after.words[3].start - after.words[2].end, 0.325, 0.003, 'pausa na emenda');
      assert.equal(after.joins.length, 2, JSON.stringify(after.joins)); // vídeo e voz
      // nenhum clipe sobreposto ou com duração inválida
      for (const t of tl.tracks) { const l = byTrack(t.id); for (let i = 1; i < l.length; i++) assert.ok(l[i].start >= l[i - 1].start + l[i - 1].duration - 0.001, `sobreposição em ${t.id}`); }
      assert.ok(tl.clips.every(c => c.duration > 0));
    });

    await check('revisão antiga é recusada (o texto mudou)', async () => {
      await assert.rejects(call({ action: 'delete', projectId: pid, words: [0], expectedRevision: g.revision }), e => e.code === 'REVISION_CONFLICT' || /revis/i.test(e.message));
      assert.equal(te.getTimeline(pid).revision, rev1);
    });

    await check('hesitações: fillers tira o "ahn" recomendado', async () => {
      const r = await call({ action: 'fillers', projectId: pid });
      assert.equal(r.removed, 1);
      const words = (await call({ action: 'get', projectId: pid })).words.map(w => w.text);
      assert.ok(!words.includes('ahn'));
      assert.equal((await call({ action: 'get', projectId: pid })).fillers.count, 0);
    });

    await check('por citação: "isso é" até "simples" (sem acento nem pontuação)', async () => {
      const d = await call({ action: 'delete', projectId: pid, fromText: 'isso e', toText: 'simples', dryRun: true });
      assert.equal(d.ranges[0].text, 'isso é muito simples.');
      await call({ action: 'delete', projectId: pid, fromText: 'isso e', toText: 'simples' });
      const words = (await call({ action: 'get', projectId: pid })).words.map(w => w.text);
      assert.deepEqual(words.slice(-2), ['E', 'Tchau']);
      await assert.rejects(call({ action: 'delete', projectId: pid, fromText: 'palavra inexistente' }), e => e.code === 'QUOTE_NOT_FOUND');
    });

    await check('faixa bloqueada: corte recusado e nada muda', async () => {
      const rev = te.getTimeline(pid).revision;
      te.applyOperations(pid, [{ type: 'updateTrack', trackId: 'a2', locked: true }], { client: 'qa' });
      const lockedRev = te.getTimeline(pid).revision;
      await assert.rejects(call({ action: 'delete', projectId: pid, words: [0] }), /bloqueada/);
      assert.equal(te.getTimeline(pid).revision, lockedRev);
      te.applyOperations(pid, [{ type: 'updateTrack', trackId: 'a2', locked: false }], { client: 'qa' });
      assert.notEqual(rev, lockedRev);
    });

    await check('desfazer volta cada corte, um por vez', async () => {
      // 2 travas (bloquear/desbloquear) + citação + hesitações + primeiro corte
      for (let i = 0; i < 5; i++) te.undo(pid, { client: 'qa' });
      const tl = te.getTimeline(pid);
      assert.equal(byTrack('v1').length, 1);
      near(tl.duration, 12, 0.01, 'duração original');
      assert.equal(byTrack('cap1')[0].text, 'pessoal hoje vamos falar');
      assert.deepEqual(tl.markers.map(m => m.id).sort(), ['m3', 'm7']);
    });

    await check('removeTimeRanges direto: trechos juntos viram um, fora da timeline não quebra', async () => {
      const r = te.applyOperations(pid, [{ type: 'removeTimeRanges', ranges: [{ start: 9.5, end: 10 }, { start: 10, end: 10.5 }, { start: 30, end: 31 }] }], { client: 'qa' });
      assert.match(r.summaries[0], /^2 trecho/);
      near(te.getTimeline(pid).duration, 11, 0.01, 'duração');
      await assert.rejects(Promise.resolve().then(() => te.applyOperations(pid, [{ type: 'removeTimeRanges', ranges: [] }], { client: 'qa' })), /ranges/);
    });

    await check('dividir + apagar com ripple (como "Encurtar pausas"): legenda depois da divisão segue a fala', async () => {
      te.undo(pid, { client: 'qa' });
      const leg = byTrack('cap1')[0], src = leg.sourceAnchor?.clipId;
      assert.ok(src, 'legenda ancorada');
      te.applyOperations(pid, [{ type: 'splitClip', clipId: src, at: 1.5, newClipId: 'resto' }, { type: 'deleteClips', clipIds: [src], ripple: true }], { client: 'qa' });
      const after = byTrack('cap1');
      assert.equal(after.length, 1, 'a legenda reancorada no pedaço novo não pode sumir');
      assert.equal(after[0].sourceAnchor.clipId, 'resto');
      near(after[0].start, 0.2, 0.002, 'legenda acompanha o ripple');
      assert.equal(after[0].words.length, 4);
      te.undo(pid, { client: 'qa' });
    });

    await check('retomada curta atravessa grupos de respiração, mas pede revisão explícita', async () => {
      const { SpeechEditingService, token } = require(path.join(ROOT, 'src/core/speech/speech-editing'));
      const speech = new SpeechEditingService();
      const words = [
        ['palavra.', 16, 16.41], ['Depois,', 16.87, 17.33], ['usa', 17.73, 17.91], ['essa.', 17.91, 18.31],
        ['Depois,', 18.93, 19.31], ['usa', 19.77, 19.99], ['essa', 19.99, 20.29],
        ['transcrição', 20.29, 20.97], ['para', 20.97, 21.21], ['cortar.', 21.21, 21.59]
      ].map(([text, start, end], index) => ({ text, start, end, index, token: token(text) }));
      speech.words = () => words;
      const candidate = speech.candidates(pid, 'voz.wav').candidates.find(c => c.type === 'false_start');
      assert.equal(candidate?.removes, 'Depois, usa essa.');
      assert.match(candidate.keeps, /Depois, usa essa transcrição/);
      assert.equal(candidate.requiresExplicitDecision, true);
      assert.ok(candidate.cut.start > words[0].end && candidate.cut.end < words[4].start);
      assert.ok(!speech.rangesToRemove(pid, 'voz.wav', 0, 22, 'recommended').some(c => c.candidateId === candidate.id));
      words[6].text = 'essa.';
      assert.ok(!speech.candidates(pid, 'voz.wav').candidates.some(c => c.type === 'false_start'), 'repetição de frases completas não é falso início');
    });

    console.log(`[verify-transcript-edit] ${passed} verificações passaram.`);
  } catch (err) {
    console.error('[verify-transcript-edit] FALHOU:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
