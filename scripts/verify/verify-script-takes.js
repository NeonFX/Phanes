#!/usr/bin/env node
'use strict';
/**
 * Corte pelo roteiro: casamento roteiro × gravação (núcleo) e as ações takes / rough-cut de script_documents (MCP).
 * A transcrição é sintética (palavras com tempo); não precisa de modelo. Roda num storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-takes-'));
process.env.CREATIVE_STUDIO_STORAGE = tmp;
const ROOT = path.resolve(__dirname, '../..');
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

const SCRIPT = [
  '# Gancho',
  '[câmera fechada] Você grava, o agente edita. Em sessenta segundos eu mostro como.',
  '',
  '# Passo a passo',
  'Primeiro, conecte o agente ao programa. [corte para a tela]',
  'Depois, descreva o vídeo que você quer: formato, ritmo e tom.',
  '',
  '# Chamada final',
  'Se curtiu, se inscreva para a parte dois.'
].join('\n');

/** Fala sintética: frases separadas por pausa; cada palavra dura 0,3 s. */
function speak(phrases, { pause = 0.8 } = {}) {
  const words = [];
  let t = 0.5;
  for (const phrase of phrases) {
    for (const w of phrase.split(/\s+/)) { words.push({ word: w, start: +t.toFixed(3), end: +(t + 0.26).toFixed(3) }); t += 0.3; }
    t += pause;
  }
  return words;
}
// sessão 1: grava fora de ordem, erra, regrava e improvisa
const SESSION = speak([
  'se curtiu se inscreva para a parte dois',            // fala 4, tomada 1
  'você grava o agente edita',                           // fala 0, tomada 1
  'em sessenta segundos eu',                             // fala 1, começo abandonado
  'em sessenta segundos eu mostro como',                 // fala 1, inteira
  'deixa eu beber uma água rapidinho aqui',              // fora do roteiro
  'primeiro tipo conecta o agente no programa',          // fala 2, com tropeços
  'primeiro conecte o agente ao programa',               // fala 2, limpa
  'se curtiu se inscreva para a parte dois'              // fala 4, tomada 2
]);
// sessão 2: o gancho de novo, de uma vez só (as duas frases coladas)
const RETAKE = speak(['você grava o agente edita em sessenta segundos eu mostro como']);

(async () => {
  try {
    const takes = require(path.join(ROOT, 'src/core/speech/script-takes'));
    const medias = [{ mediaName: 'sessao-1.mp4', words: SESSION }, { mediaName: 'sessao-2.mp4', words: RETAKE }];

    check('falas do roteiro: uma por frase, sem títulos nem marcações', () => {
      const lines = takes.scriptLines(SCRIPT);
      assert.strictEqual(lines.length, 5);
      assert.deepStrictEqual(lines.map(l => l.section), ['Gancho', 'Gancho', 'Passo a passo', 'Passo a passo', 'Chamada final']);
      assert.ok(!lines.some(l => /câmera|corte para/.test(l.text)), 'marcação entrou como fala');
      assert.deepStrictEqual(lines[0].tokens, ['voce', 'grava', 'o', 'agente', 'edita']);
      // frase curta demais junta-se à vizinha
      assert.strictEqual(takes.scriptLines('Olá. Hoje eu mostro o programa novo.').length, 1);
    });

    const result = takes.alignScript(SCRIPT, medias);
    const line = i => result.lines[i];
    const chosen = i => line(i).takes[line(i).chosen - 1];

    check('acha todas as tomadas, a abandonada vale menos e a fala não gravada aparece como faltando', () => {
      assert.strictEqual(result.summary.lines, 5);
      assert.strictEqual(result.summary.recorded, 4);
      assert.strictEqual(result.summary.missing, 1);
      assert.strictEqual(line(3).status, 'missing');
      assert.strictEqual(line(1).takes.length, 3, 'começo abandonado + inteira + regravação');
      const abandoned = line(1).takes[0];
      assert.ok(!abandoned.complete && abandoned.score < 0.82, `tomada abandonada com nota ${abandoned.score}`);
      assert.strictEqual(line(2).takes.length, 2);
      assert.ok(line(2).takes[0].score < line(2).takes[1].score, 'a tomada com tropeços vale menos que a limpa');
      assert.strictEqual(line(2).takes[1].score, 1);
      assert.ok(result.summary.retaken >= 4);
    });

    check('escolhe a última tomada boa; "best" fica com a primeira de nota máxima', () => {
      assert.strictEqual(chosen(0).mediaName, 'sessao-2.mp4');
      assert.strictEqual(chosen(1).mediaName, 'sessao-2.mp4');
      assert.strictEqual(chosen(2).score, 1);
      assert.ok(chosen(4).start > line(4).takes[0].start, 'devia ficar com a regravação');
      const best = takes.alignScript(SCRIPT, medias, { prefer: 'best' });
      assert.strictEqual(best.lines[4].chosen, 1);
      assert.strictEqual(best.lines[0].takes[best.lines[0].chosen - 1].mediaName, 'sessao-1.mp4');
      const strict = takes.alignScript(SCRIPT, medias, { minScore: 0.9 });
      assert.strictEqual(strict.lines[1].takes.length, 2, 'com nota mínima alta a tomada abandonada some');
    });

    check('trechos saem na ordem do roteiro, falas coladas viram um corte só e o improviso é listado', () => {
      const seg = result.segments;
      assert.deepStrictEqual(seg.map(s => s.lines), [[0, 1], [2], [4]]);
      assert.deepStrictEqual(seg.map(s => s.mediaName), ['sessao-2.mp4', 'sessao-1.mp4', 'sessao-1.mp4']);
      assert.strictEqual(seg[0].at, 0);
      for (let i = 1; i < seg.length; i++) assert.ok(Math.abs(seg[i].at - (seg[i - 1].at + seg[i - 1].duration)) < 0.002, 'trechos encostados');
      assert.strictEqual(result.offScript.length, 1);
      assert.match(result.offScript[0].text, /água/);
      assert.ok(result.summary.cutSeconds < result.summary.recordedSeconds / 2, 'o corte tem de ser bem menor que o bruto');
    });

    check('pontos de corte ficam no silêncio, nunca dentro de uma palavra vizinha', () => {
      for (const l of result.lines) for (const t of l.takes) {
        assert.ok(t.cutIn <= t.start + 1e-6 && t.cutOut >= t.end - 1e-6, 'o corte comeu a fala');
        const words = medias.find(m => m.mediaName === t.mediaName).words;
        const before = words.filter(w => w.end <= t.start).pop(), after = words.find(w => w.start >= t.end);
        if (before) assert.ok(t.cutIn >= before.end, `cutIn ${t.cutIn} entra na palavra anterior (${before.end})`);
        if (after) assert.ok(t.cutOut <= after.start, `cutOut ${t.cutOut} entra na palavra seguinte (${after.start})`);
      }
    });

    check('operações de timeline: um clipe por trecho e um marcador por seção gravada', () => {
      const cut = takes.roughCutOperations(result, { start: 10 });
      const clips = cut.operations.filter(o => o.type === 'addMedia'), marks = cut.operations.filter(o => o.type === 'addMarker');
      assert.strictEqual(clips.length, 3);
      assert.deepStrictEqual(marks.map(m => m.label), ['Gancho', 'Passo a passo', 'Chamada final']);
      assert.strictEqual(clips[0].start, 10);
      assert.strictEqual(marks[0].time, 10);
      assert.ok(Math.abs(cut.duration - result.summary.cutSeconds) < 0.002);
      assert.strictEqual(takes.roughCutOperations(result, { markers: false }).operations.length, 3);
    });

    check('palavras parecidas contam; falas curtíssimas só valem inteiras', () => {
      assert.ok(takes.similar('conecte', 'conecta') && takes.similar('videos', 'video') && !takes.similar('grava', 'edita') && !takes.similar('que', 'quem'));
      const words = speak(['muito obrigado', 'muito bom', 'obrigado']).map((w, i) => ({ ...w, token: takes.tokens(w.word)[0], i }));
      assert.strictEqual(takes.findTakes(['muito', 'obrigado'], words, 0.6).length, 1);
    });

    check('reconhecimento real: palavras coladas ou partidas e números em algarismos ainda casam', () => {
      // o que o Whisper devolveu para a voz sintética lendo "Você grava, o agente edita. Em sessenta segundos eu mostro como."
      const heard = speak(['Vocangrava, o agente é dita.', 'Em 60 segundos eu mostro como.', 'A parte 2 sai em 2026.']);
      const got = takes.alignScript('Você grava, o agente edita.\nEm sessenta segundos eu mostro como.\nA parte dois sai em dois mil e vinte e seis.', [{ mediaName: 'm', words: heard }]);
      assert.deepStrictEqual(got.lines.map(l => l.status), ['recorded', 'recorded', 'recorded']);
      assert.ok(got.lines[0].takes[0].score >= 0.82, `colar/partir: nota ${got.lines[0].takes[0].score}`);
      assert.strictEqual(got.lines[1].takes[0].score, 1, '"60" tem de casar com "sessenta"');
      assert.strictEqual(got.lines[2].takes[0].score, 1);
      assert.strictEqual(got.lines[0].takes[0].text, 'Vocangrava, o agente é dita.');
      assert.strictEqual(got.offScript.length, 0);
      // o inverso: roteiro com algarismo, fala por extenso; e inglês
      assert.strictEqual(takes.alignScript('Em 60 segundos eu mostro como.', [{ mediaName: 'm', words: speak(['em sessenta segundos eu mostro como']) }]).lines[0].takes[0].score, 1);
      assert.strictEqual(takes.alignScript('You get 42 templates and the agent edits it for you.', [{ mediaName: 'm', words: speak(['you get forty two templates and the agent edits it for you']) }]).lines[0].takes[0].score, 1);
      // colar não pode apagar uma palavra curta: "agente ao" não é "agente"
      const none = takes.alignScript('Primeiro, conecte o agente ao programa.', [{ mediaName: 'm', words: speak(['você grava o agente edita']) }]);
      assert.strictEqual(none.lines[0].status, 'missing');
    });

    // ── MCP: script_documents takes / rough-cut num projeto de verdade, com a transcrição injetada ──
    const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
    const { TOOL_DEFINITIONS } = require(path.join(ROOT, 'src/mcp/schemas'));
    const { organizerActionScope } = require(path.join(ROOT, 'src/mcp/tools/organizer'));
    const { mediaIntelligenceService: mi } = require(path.join(ROOT, 'src/core/vision/media-intelligence-service'));
    const { speechEditingService: speech } = require(path.join(ROOT, 'src/core/speech/speech-editing'));
    const { timelineEngine } = require(path.join(ROOT, 'src/core'));
    const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
    const call = (tool, args, ctx = agent) => executeMcpTool(tool, args, ctx);

    await checkAsync('MCP: ações anunciadas, takes é leitura e rough-cut é edição', async () => {
      const def = TOOL_DEFINITIONS.find(t => t.name === 'script_documents');
      for (const a of ['takes', 'rough-cut']) assert.ok(def.inputSchema.properties.action.enum.includes(a), `${a} não anunciada`);
      assert.strictEqual(organizerActionScope('script_documents', 'takes'), 'read');
      assert.strictEqual(organizerActionScope('script_documents', 'rough-cut'), 'edit');
    });

    let projectId, scriptId;
    await checkAsync('MCP: sem projeto ou sem transcrição a resposta diz o que falta', async () => {
      const made = await call('script_documents', { action: 'create', title: 'Vídeo do agente', body: SCRIPT });
      scriptId = made.script.id;
      await assert.rejects(() => call('script_documents', { action: 'takes', script: scriptId }), err => err.code === 'INVALID_ARGUMENTS');
      const project = await call('project_create', { title: 'Gravação do roteiro', format: '16:9' });
      projectId = project.project?.id || project.id || project.projectId;
      assert.ok(projectId, 'project_create não devolveu id');
      const none = await call('script_documents', { action: 'takes', script: scriptId, projectId });
      assert.strictEqual(none.ok, false);
      assert.strictEqual(none.code, 'NO_TRANSCRIPT');
    });

    await checkAsync('MCP: start-video cria o projeto ligado, com as seções marcadas, e o contexto do editor mostra o roteiro', async () => {
      const made = await call('script_documents', { action: 'create', title: 'Short das seções', body: SCRIPT });
      const started = await call('script_documents', { action: 'start-video', script: made.script.id, format: '9:16' });
      assert.strictEqual(started.ok, true);
      assert.strictEqual(started.project.format, '9:16');
      assert.strictEqual(started.markers, 3);
      const markers = timelineEngine.getTimeline(started.projectId).markers;
      assert.deepStrictEqual(markers.map(m => m.label), ['Gancho', 'Passo a passo', 'Chamada final']);
      assert.strictEqual(markers[0].time, 0);
      assert.ok(markers[1].time > 0 && markers[2].time > markers[1].time, 'marcadores no tempo estimado de fala');
      assert.strictEqual((await call('script_documents', { action: 'get', script: made.script.id })).projectId, started.projectId);
      const again = await call('script_documents', { action: 'start-video', script: made.script.id });
      assert.strictEqual(again.existing, true);
      assert.strictEqual(again.projectId, started.projectId);
      const context = await call('project_get_editor_context', { projectId: started.projectId });
      assert.strictEqual(context.script.id, made.script.id);
      assert.strictEqual((await call('project_get_editor_context', { projectId })).script, null);
      await assert.rejects(() => call('script_documents', { action: 'start-video', script: made.script.id, force: true }, { ...agent, scopes: ['read'] }));
    });

    // a partir daqui o projeto "tem" as duas gravações transcritas
    const realOverview = mi.overview.bind(mi), realRecord = mi.loadRecord.bind(mi), realWords = speech.words.bind(speech);
    const realResolve = mi.resolveMedia.bind(mi);
    mi.resolveMedia = async (pid, name) => (pid === projectId && medias.some(m => m.mediaName === name) ? { name } : realResolve(pid, name));
    mi.overview = async pid => (pid === projectId ? { medias: medias.map(m => ({ mediaName: m.mediaName })) } : realOverview(pid));
    mi.loadRecord = (pid, name) => (pid === projectId && medias.some(m => m.mediaName === name) ? { transcript: { file: 'sintetica.json' }, updatedAt: 'x' } : realRecord(pid, name));
    speech.words = (pid, name) => (pid === projectId ? medias.find(m => m.mediaName === name).words.map((w, index) => ({ index, text: w.word, token: takes.tokens(w.word)[0] || '', start: w.start, end: w.end })) : realWords(pid, name));

    await checkAsync('MCP: takes devolve o mapa da gravação; compact deixa só o que pede atenção', async () => {
      const full = await call('script_documents', { action: 'takes', script: scriptId, projectId });
      assert.strictEqual(full.ok, true);
      assert.strictEqual(full.summary.missing, 1);
      assert.strictEqual(full.lines.length, 5);
      assert.strictEqual(full.segments.length, 3);
      const compact = await call('script_documents', { action: 'takes', script: 'Vídeo do agente', projectId, compact: true });
      assert.ok(compact.lines.some(l => l.status === 'missing') && compact.lines.every(l => l.status !== 'recorded' || l.takes.length > 1));
      const single = await call('script_documents', { action: 'takes', script: scriptId, projectId, mediaName: 'sessao-2.mp4', compact: true });
      assert.ok(!single.lines.some(l => l.index === 0), 'fala gravada uma vez só não pede atenção');
      assert.strictEqual(single.summary.recorded, 2);
      // só leitura basta para olhar
      const reader = await call('script_documents', { action: 'takes', script: scriptId, projectId }, { ...agent, scopes: ['read'] });
      assert.strictEqual(reader.ok, true);
    });

    await checkAsync('MCP: rough-cut — dryRun não mexe; aplicar monta a timeline na ordem do roteiro e liga o roteiro ao projeto', async () => {
      // um capítulo antigo com nome de seção (esqueleto) e uma anotação do usuário já estão na timeline
      timelineEngine.applyOperations(projectId, [{ type: 'addMarker', time: 5, label: 'Gancho', category: 'chapter' }, { type: 'addMarker', time: 1, label: 'Nota minha', category: 'editorial' }], { client: 'teste' });
      const before = timelineEngine.getTimeline(projectId);
      const dry = await call('script_documents', { action: 'rough-cut', script: scriptId, projectId, dryRun: true });
      assert.strictEqual(dry.dryRun, true);
      assert.strictEqual(dry.operations.filter(o => o.type === 'addMedia').length, 3);
      assert.strictEqual(dry.missing.length, 1);
      assert.strictEqual(timelineEngine.getTimeline(projectId).revision, before.revision, 'dryRun alterou a timeline');
      await assert.rejects(() => call('script_documents', { action: 'rough-cut', script: scriptId, projectId }, { ...agent, scopes: ['read'] }));
      const done = await call('script_documents', { action: 'rough-cut', script: scriptId, projectId });
      assert.strictEqual(done.ok, true);
      assert.strictEqual(done.clips, 3);
      const after = timelineEngine.getTimeline(projectId);
      assert.notStrictEqual(after.revision, before.revision);
      const clips = after.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start);
      assert.deepStrictEqual(clips.map(c => c.mediaName), ['sessao-2.mp4', 'sessao-1.mp4', 'sessao-1.mp4']);
      for (let i = 1; i < clips.length; i++) assert.ok(Math.abs(clips[i].start - (clips[i - 1].start + clips[i - 1].duration)) < 0.05, 'clipes encostados');
      const chapters = after.markers.filter(m => m.category === 'chapter').sort((a, b) => a.time - b.time);
      assert.deepStrictEqual(chapters.map(m => m.label), ['Gancho', 'Passo a passo', 'Chamada final'], 'o capítulo antigo dá lugar ao do corte, sem duplicar');
      assert.strictEqual(chapters[0].time, 0);
      assert.ok(after.markers.some(m => m.label === 'Nota minha'), 'a anotação do usuário fica');
      const linked = await call('script_documents', { action: 'get', script: scriptId });
      assert.strictEqual(linked.projectId, projectId, 'o roteiro devia ficar ligado ao projeto');
      // montar de novo começa onde a faixa termina (não empilha em cima)
      const again = await call('script_documents', { action: 'rough-cut', script: scriptId, dryRun: true });
      assert.ok(Math.abs(again.start - (clips[2].start + clips[2].duration)) < 0.05);
    });

    console.log(`\nverify-script-takes: ${passed} verificações passaram`);
  } catch (err) {
    console.error('\nFALHOU:', err.stack || err.message);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
})();
