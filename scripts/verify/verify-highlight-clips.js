#!/usr/bin/env node
'use strict';
/**
 * Cortes de vídeo longo (highlight_clips) e cortes na timeline (timeline.cuts + clip.cut).
 *
 * Motor: o trecho de cada corte vem dos clipes marcados (aparar, dividir, apagar movem os limites); addCut por
 * trecho, setCut, tagCut, removeCut (mantendo ou apagando o trecho), moveCut, colagem sem a marca, corte vazio
 * sai da lista, desfazer.
 * Serviço: sem transcrição pede prepare; leitura em páginas com tempo; resumo obrigatório; check/build recusam
 * sem a leitura completa; check acusa começo no meio da frase, abertura apoiada no que veio antes (aviso que
 * bloqueia até ser justificado), fim em pergunta, repetição entre cortes, aceita "mm:ss.s"; build cria a
 * sequência 9:16 no mesmo projeto com os cortes um seguido do outro, pausas encurtadas, legendas dentro do
 * corte, limpeza de voz da gravação, câmera seguindo o rosto (detector simulado, UMA leitura para todos os
 * trechos) e a sequência principal intacta; legenda exige decisão; escopos; exportação de um arquivo por corte
 * com a sequência fechada, duração de cada arquivo, .txt de publicação ao lado, um aviso pelo lote na tela inicial.
 * Fundo desfocado (clip.fill): a faixa do vídeo contido pode usar o próprio quadro desfocado por escolha do usuário;
 * a geração em quadro inteiro mantém o fundo do projeto e a legenda na faixa de baixo.
 * Visual (look): viral é o padrão no 9:16 (legenda grossa com a palavra falada, aproximações no ritmo da fala, trilha e
 * efeitos presos a cada corte, abaixando sob a voz); clean no quadro inteiro (sóbrio, sem efeitos); plain não mexe; nome
 * desconhecido é recusado.
 * Shorts pela interface (botão Shorts, card "Shorts de um vídeo"): suggest devolve trechos que passam no check e
 * marca o que já virou corte; a pessoa monta sem a leitura (o agente não), no fim da mesma sequência de cortes, com
 * um cartão por corte e datas no Quadro; a prévia 9:16 sai da gravação, não da sequência aberta.
 * Vídeo e fala sintéticos.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = makeTempDir('cs-hclips-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media, mediaIntelligenceService: mi } = require(path.join(ROOT, 'src/core'));
const seqs = require(path.join(ROOT, 'src/core/timeline/sequences'));
const comp = require(path.join(ROOT, 'src/engine/compositor'));
const depth = require(path.join(ROOT, 'src/core/vision/presenter-depth-service'));
const { renderService } = require(path.join(ROOT, 'src/core/export/render-service'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const caps = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities();
const ffmpeg = caps.ffmpeg.path, ffprobe = caps.ffprobe?.path || ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit', 'render'] };
const call = (args, ctx = agent) => executeMcpTool('highlight_clips', args, ctx);
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const apply = (pid, ops) => te.applyOperations(pid, ops, { client: 'teste', expectedRevision: te.getTimeline(pid).revision });
const isSrc = c => c.mediaName === 'live.mp4' && c.type !== 'audio' && !c.freeze;
const rangeOf = (pid, id) => comp.cutRanges(te.getTimeline(pid)).find(c => c.id === id);

// ---------- fala sintética de uma "live" ----------
// palavras de 0,3 s com 0,05 s de intervalo, 0,7 s entre frases; frases marcadas para os testes
const FILL = ['Então pessoal hoje a gente vai conversar sobre como fazer uma live que prende quem chega.', 'Eu vou passar por vários pontos com calma e responder o chat no caminho.',
  'Tem gente chegando agora então eu vou repetir rapidinho o tema da conversa.', 'A ideia é sair daqui com coisas práticas para aplicar já na próxima transmissão.',
  'Se você puder deixar um comentário dizendo de onde está assistindo ajuda bastante.', 'Vou dar uma olhada no chat aqui antes de seguir para o próximo assunto.'];
const MARK = {
  hook: 'Noventa por cento das lives perdem o público no primeiro minuto.',
  why1: 'O motivo é simples e quase ninguém percebe.',
  why2: 'A pessoa chega e encontra você arrumando o microfone.',
  payoff: 'Comece pelo assunto mais forte e arrume o resto depois.',
  pauseA: 'A segunda dica é sobre o som da sua voz.',
  pauseB: 'Microfone barato perto da boca ganha de microfone caro longe.',
  pauseC: 'Isso muda tudo na sensação de qualidade.',
  dangling: 'Mas isso não é o pior que pode acontecer na sua transmissão.',
  dangling2: 'O pior é falar sozinho por dez minutos sem olhar o chat.',
  dangling3: 'Responder uma pergunta do chat logo no começo segura quem chegou.',
  question: 'E sabe o que aconteceu depois disso tudo?'
};
const WORDS = [];
const SENT = []; // { text, start, end }
let t = 1.0;
const say = (text, gapAfter = 0.7) => {
  const start = t;
  for (const w of text.split(' ')) { WORDS.push({ word: w, start: +t.toFixed(3), end: +(t + 0.3).toFixed(3), probability: 0.95 }); t += 0.35; }
  SENT.push({ text, start: +start.toFixed(3), end: +(t - 0.05).toFixed(3) });
  t += gapAfter;
};
let k = 0;
const filler = n => { for (let i = 0; i < n; i++) say(FILL[k++ % FILL.length]); };
filler(8);
say(MARK.why1); say(MARK.why2); say(MARK.payoff, 1.4); say(MARK.hook);
filler(10);
say(MARK.pauseA, 1.6); say(MARK.pauseB); say(MARK.pauseC, 0);
filler(10);
say(MARK.dangling); say(MARK.dangling2); say(MARK.dangling3);
filler(6);
say(MARK.question);
while (WORDS.length < 1750) filler(1);
const SPEECH_END = WORDS[WORDS.length - 1].end;
const S = text => SENT.find(s => s.text === text);

(async () => {
  try {
    const DUR = +(SPEECH_END + 0.32).toFixed(3);
    ff(['-f', 'lavfi', '-i', `testsrc2=s=640x360:r=10:d=${DUR}`, '-f', 'lavfi', '-i', `aevalsrc='0.2*sin(2*PI*220*t)':s=48000:d=${DUR}`,
      '-vf', `drawbox=color=black:t=fill:enable='gte(t,${(SPEECH_END + 0.05).toFixed(3)})'`,
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', path.join(OUT, 'live.mp4')]);
    const p = storage.createProject({ title: 'Live de sábado', format: '16:9', resolution: '1080p', fps: 30 }), pid = p.id;
    await media.importLocalMedia(pid, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4' });
    te.applyOperations(pid, [
      { type: 'addMedia', clipId: 'longo', mediaName: 'live.mp4', trackId: 'v1', duration: DUR },
      { type: 'setClip', clipId: 'longo', props: { audio: { cleanup: { denoise: 0.4, hum: 0, declick: false, declip: false, gate: 0 } } } }
    ], { client: 'teste' });
    const mainRev = te.getTimeline(pid).revision;

    /* ───────── motor: cortes na timeline ───────── */
    await check('motor: limites vêm dos clipes marcados (aparar, dividir, apagar), addCut por trecho, setCut, tagCut, moveCut, removeCut, colagem, desfazer', async () => {
      const e = storage.createProject({ title: 'Motor', format: '9:16' }).id;
      await media.importLocalMedia(e, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4' });
      const add = (id, start, dur, inPoint) => ({ type: 'addMedia', clipId: id, mediaName: 'live.mp4', trackId: 'v1', start, duration: dur, inPoint });
      apply(e, [add('a1', 0, 5, 10), add('a2', 5, 4, 30), add('b1', 9, 6, 60), add('c1', 15, 3, 90),
        { type: 'addText', clipId: 'ta', text: 'Título A', start: 0, duration: 9 },
        { type: 'addCut', cutId: 'A', title: 'Corte A', clipIds: ['a1', 'a2', 'ta'], hook: 'gancho', publish: { title: 'A', hashtags: ['#live', 'dica', 'dica'] } },
        { type: 'addCut', cutId: 'B', title: 'Corte B', range: { start: 9, end: 15 } },
        { type: 'addCut', cutId: 'C', clipIds: ['c1'] }]);
      let r = comp.cutRanges(te.getTimeline(e));
      assert.deepEqual(r.map(c => [c.id, c.start, c.end, c.index]), [['A', 0, 9, 1], ['B', 9, 15, 2], ['C', 15, 18, 3]]);
      assert.deepEqual(r[0].publish.hashtags, ['live', 'dica'], 'hashtags sem # e sem repetição');
      assert.equal(r[2].title, 'Corte 3', 'nome padrão');
      // aparar o fim de a2 com ripple: A encolhe, B e C andam
      apply(e, [{ type: 'trimEdge', clipId: 'a2', edge: 'right', to: 8, ripple: true, sync: true }]);
      r = comp.cutRanges(te.getTimeline(e));
      near(r[0].end, 8, 0.01, 'A encolhe com o trim'); near(r[1].start, 8, 0.01, 'B anda');
      near(te.getTimeline(e).clips.find(c => c.id === 'ta').duration, 8, 0.01, 'título do corte encolhe junto');
      // dividir mantém a marca nos dois pedaços
      apply(e, [{ type: 'splitClip', clipId: 'b1', at: 10 }]);
      assert.equal(te.getTimeline(e).clips.filter(c => c.cut === 'B').length, 2, 'divisão mantém o corte');
      // tirar um clipe do corte e pôr de volta
      apply(e, [{ type: 'tagCut', cutId: 'A', clipIds: ['ta'], remove: true }]);
      assert.equal(te.getTimeline(e).clips.find(c => c.id === 'ta').cut, undefined);
      apply(e, [{ type: 'tagCut', cutId: 'A', clipIds: ['ta'] }, { type: 'setCut', cutId: 'A', title: 'Gancho forte', hook: null }]);
      r = comp.cutRanges(te.getTimeline(e));
      assert.equal(r[0].title, 'Gancho forte'); assert.equal(r[0].hook, undefined, 'null apaga o campo');
      // mover C para a primeira posição: o trecho inteiro vai junto e o resto anda
      const lenC = r[2].duration;
      apply(e, [{ type: 'moveCut', cutId: 'C', toIndex: 1 }]);
      r = comp.cutRanges(te.getTimeline(e));
      assert.deepEqual(r.map(c => c.id), ['C', 'A', 'B']);
      near(r[0].start, 0, 0.001, 'C no começo'); near(r[1].start, lenC, 0.01, 'A depois de C');
      assert.equal(te.getTimeline(e).clips.find(c => c.id === 'c1').inPoint, 90, 'conteúdo de C intacto');
      // colar um clipe de A fora não estende A
      const a1 = te.getTimeline(e).clips.find(c => c.id === 'a1');
      apply(e, [{ type: 'pasteClip', clip: a1, start: 40 }]);
      assert.ok(comp.cutRanges(te.getTimeline(e)).find(c => c.id === 'A').end < 40, 'colagem sem a marca do corte');
      // desfazer o corte mantém os clipes; apagar com o trecho fecha o buraco
      const before = te.getTimeline(e).clips.length;
      apply(e, [{ type: 'removeCut', cutId: 'A' }]);
      assert.equal(te.getTimeline(e).clips.length, before); assert.ok(!te.getTimeline(e).cuts.some(c => c.id === 'A'));
      const b = rangeOf(e, 'B'), dur0 = te.getTimeline(e).duration;
      apply(e, [{ type: 'removeCut', cutId: 'B', deleteClips: true }]);
      near(te.getTimeline(e).duration, dur0 - (b.end - b.start), 0.02, 'trecho apagado e buraco fechado');
      // apagar todos os clipes de um corte tira o corte da lista; desfazer traz de volta
      apply(e, [{ type: 'deleteClips', clipIds: te.getTimeline(e).clips.filter(c => c.cut === 'C').map(c => c.id) }]);
      assert.equal((te.getTimeline(e).cuts || []).length, 0, 'corte vazio sai');
      te.undo(e, { client: 'teste' });
      assert.ok(comp.cutRanges(te.getTimeline(e)).some(c => c.id === 'C'), 'desfazer traz o corte');
    });

    /* ───────── leitura ───────── */
    await check('sem transcrição: read pede prepare (NO_TRANSCRIPT)', async () => {
      await assert.rejects(call({ action: 'read', projectId: pid, page: 1 }), err => err.code === 'NO_TRANSCRIPT' && /prepare/.test(err.message));
    });
    const realRecord = mi.loadRecord.bind(mi), realWords = mi.wordsInRange.bind(mi);
    const SPOKEN = new Set([pid]); // projetos com a fala sintética
    mi.loadRecord = (id, name) => (SPOKEN.has(id) && name === 'live.mp4' ? { transcript: { file: 'sintetica.json', available: true, wordCount: WORDS.length }, updatedAt: 'x', audio: { silences: [] } } : realRecord(id, name));
    mi.wordsInRange = (id, name, a, b) => (SPOKEN.has(id) && name === 'live.mp4' ? WORDS.filter(w => w.end > a + 0.001 && w.start < b - 0.001) : realWords(id, name, a, b));

    let pages = 0;
    await check('read: páginas com tempo e progresso; resumo curto recusado; check recusa sem a leitura completa', async () => {
      const p1 = await call({ action: 'read', projectId: pid, page: 1 }, { ...agent, scopes: ['read'] });
      pages = p1.pages;
      assert.ok(pages >= 2, `páginas: ${pages}`);
      assert.match(p1.text, /^\[00:01\.0\] Então pessoal/m, 'frase com o tempo da gravação');
      assert.ok(p1.legend && p1.progress.read === 1 && !p1.progress.complete);
      await assert.rejects(call({ action: 'read', projectId: pid, page: 2, summary: 'curto' }), err => err.code === 'SUMMARY_SHORT');
      await assert.rejects(call({ action: 'check', projectId: pid, clips: [{ title: 'x', reason: 'y', segments: [{ start: 1, end: 9 }] }] }), err => err.code === 'READ_TRANSCRIPT_FIRST');
      for (let n = 2; n <= pages; n++) {
        const r = await call({ action: 'read', projectId: pid, page: n, summary: `Página ${n - 1}: abertura, dicas de começo de live, som da voz e a parte do chat.`, moments: [{ start: S(MARK.why1).start, end: S(MARK.hook).end, idea: 'por que lives perdem público' }] });
        assert.equal(r.page, n);
      }
      await assert.rejects(call({ action: 'build', projectId: pid, captions: false, clips: [{ title: 'x', reason: 'y', segments: [{ start: 1, end: 9 }] }] }), err => err.code === 'READ_TRANSCRIPT_FIRST', 'última página sem resumo');
      // momento em "mm:ss.s" vale; o sem fim recusado aparece na resposta (não some calado)
      const lastPage = (await call({ action: 'map', projectId: pid })).pages[pages - 1];
      const t0 = Math.ceil(Number(lastPage.span.split('–')[0].split(':')[0]) * 60 + Number(lastPage.span.split('–')[0].split(':')[1])) + 2;
      const mmss = s => `${Math.floor(s / 60)}:${String((s % 60).toFixed(1)).padStart(4, '0')}`;
      const last = await call({ action: 'read', projectId: pid, summary: 'Última página: encerramento, chat e a pergunta sobre o que aconteceu depois.',
        moments: [{ start: mmss(t0), end: mmss(t0 + 20), idea: 'despedida com pergunta' }, { start: mmss(t0 + 9), end: mmss(t0 + 3), idea: 'fim antes do começo' }] });
      assert.ok(last.saved && last.progress.complete, 'leitura completa');
      assert.equal(last.moments?.dropped, 1, 'momento recusado avisado');
      const m = await call({ action: 'map', projectId: pid });
      assert.equal(m.pages.length, pages); assert.ok(m.pages.every(x => x.summary && x.read)); assert.equal(m.pages[0].moments.length, 1);
      assert.equal(m.pages[pages - 1].moments.length, 1, 'momento em mm:ss.s guardado');
      near(m.pages[pages - 1].moments[0].start, t0, 0.05, 'mm:ss.s em segundos');
    });

    /* ───────── conferência ───────── */
    const good = { title: 'Por que sua live perde gente no primeiro minuto', hook: 'número forte', reason: 'Abre com o dado, explica o motivo e fecha com a solução.',
      segments: [{ start: S(MARK.hook).start, end: S(MARK.hook).end }, { start: S(MARK.why1).start, end: S(MARK.payoff).end }],
      publish: { title: 'Sua live perde gente no 1º minuto', description: 'O erro que quase todo mundo comete.', hashtags: ['live', 'dicas'] } };
    const pauses = { title: 'Microfone barato perto da boca', reason: 'Dica prática com desfecho claro.', segments: [{ start: S(MARK.pauseA).start, end: S(MARK.pauseC).end }] };
    const dangling = { title: 'Falar sozinho na live', reason: 'Problema e solução.', segments: [{ start: S(MARK.dangling).start, end: S(MARK.dangling3).end }] };
    await check('hesitação e abertura: "eh" e "é…" soltos contam, o verbo "é" no meio da frase não; "É assim" não é conectivo', async () => {
      const hcm = require('../../src/core/production/highlight-clips');
      const ws = (...list) => list.map(([text, start, end]) => ({ text, start, end }));
      const withoutPunctuation = ws(['É', 0, 0.2], ['assim', 0.2, 0.6], ['Fiquei', 0.6, 0.95], ['horas', 1, 1.4]);
      withoutPunctuation[2].startsSentence = true;
      for (const divide of [hcm.sentencesOf, require('../../src/core/production/vertical-cuts').sentencesOf]) {
        assert.deepEqual(divide(withoutPunctuation).map(s => [s.text, s.closed]), [['É assim', true], ['Fiquei horas', false]]);
      }
      const talk = ws(['O', 0, 0.1], ['difícil', 0.1, 0.4], ['é', 0.4, 0.5], ['transformar', 0.5, 1]);
      assert.equal(hcm.isFiller(talk, 2), false, 'verbo é');
      const hes = ws(['é…', 0, 0.3], ['eh', 0.4, 0.6], ['então', 0.6, 0.9], ['vamos', 1.5, 1.8]);
      assert.deepEqual([0, 1, 2].map(i => hcm.isFiller(hes, i)), [true, true, true], 'é…, eh, então + pausa');
      assert.equal(hcm.opensDangling('É'), false); assert.equal(hcm.opensDangling('E'), true); assert.equal(hcm.opensDangling('Isso'), true);
    });

    await check('check: meio da frase é erro; abertura apoiada e repetição bloqueiam até justificar; fim em pergunta; "mm:ss.s"; limites nas palavras', async () => {
      const mid = WORDS.findIndex(w => w.start === S(MARK.why2).start) + 2;
      const fmt = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;
      const r = await call({ action: 'check', projectId: pid, clips: [
        { title: 'Meio', reason: 'teste', segments: [{ start: WORDS[mid].start, end: S(MARK.payoff).end }] },
        dangling,
        { title: 'Pergunta', reason: 'teste', segments: [{ start: fmt(S(MARK.dangling3).start), end: fmt(S(MARK.question).end + 0.1) }] },
        good,
        { ...good, title: 'Repetido' }
      ] }, { ...agent, scopes: ['read'] });
      const by = i => r.clips[i].issues.map(x => x.code);
      assert.equal(r.ok, false);
      assert.ok(by(0).includes('starts-mid-sentence') && r.clips[0].issues.find(x => x.code === 'starts-mid-sentence').level === 'error');
      assert.ok(r.clips[1].issues.find(x => x.code === 'dangling-start')?.blocking, 'abertura com "Mas" bloqueia');
      assert.ok(by(2).includes("open-end"), "fim em pergunta: " + JSON.stringify(r.clips[2]).slice(0, 900));
      assert.ok(r.clips[3].issues.find(x => x.code === 'overlap')?.blocking && by(4).includes('overlap'), 'repetição entre cortes');
      assert.ok(by(3).includes('reordered'), 'gancho antes do contexto é informado');
      // limites ajustados às palavras: começa antes da primeira palavra, termina depois da última
      const seg = r.clips[3].segments[0];
      assert.ok(seg.start <= S(MARK.hook).start && seg.start >= S(MARK.hook).start - 0.13, `começo ${seg.start}`);
      assert.ok(seg.end >= S(MARK.hook).end && seg.end <= S(MARK.hook).end + 0.29, `fim ${seg.end}`);
      const ok = await call({ action: 'check', projectId: pid, clips: [good, pauses, { ...dangling, accept: { 'dangling-start': 'O "isso" retoma a dica anterior, que o título já diz.' } }] });
      assert.equal(ok.ok, true, JSON.stringify(ok.clips.map(c => c.issues)));
      assert.ok(ok.clips[2].issues.find(x => x.code === 'dangling-start').accepted);
    });

    /* ───────── montagem ───────── */
    await check('o respiro descarta o preto no fim da gravação e preserva a última palavra', async () => {
      const r = await call({ action: 'check', projectId: pid, tighten: 'off', clips: [{ title: 'Fim da gravação', reason: 'Conclusão completa.',
        segments: [{ start: SENT.at(-2).start, end: SPEECH_END }], accept: { 'open-end': 'Este teste isola o quadro final.' } }] });
      assert.ok(r.ok, JSON.stringify(r.clips[0].issues));
      const [start, end] = r.clips[0].source[0];
      assert.ok(end >= SPEECH_END && end <= SPEECH_END + 0.15, `limite antes do preto: ${end}`);
      near(r.clips[0].duration, SPEECH_END - start + 0.36, 0.02, 'a última palavra ainda recebe o respiro inteiro');
    });

    const calls = [];
    const realAvail = depth.presenterDepthService.availability.bind(depth.presenterDepthService), realRun = depth.presenterDepthService.runWorker.bind(depth.presenterDepthService);
    depth.presenterDepthService.availability = () => ({ ...realAvail(), face: true, browser: true, runtime: { available: true } });
    depth.presenterDepthService.runWorker = async req => {
      calls.push(req);
      const times = [], faces = [];
      // na primeira frase do corte 2 o detector "perde" o rosto: o pedaço não pode pular para outro enquadramento
      const blind = [S(MARK.pauseA).start - 0.3, S(MARK.pauseA).end + 0.4];
      for (const r of req.ranges) for (let x = r.start; x < r.end - 1e-6; x += 1 / req.fps) { times.push(+x.toFixed(3)); faces.push(x >= blind[0] && x <= blind[1] ? [] : [{ x: 0.62, y: 0.25, w: 0.1, h: 0.2, score: 0.92 }]); }
      return { out: { ok: true, times, faces, fps: req.fps }, dir: fs.mkdtempSync(path.join(OUT, 'vision-')) };
    };
    let built, seq;
    await check('build: legenda pede decisão; escopo; sequência 9:16 no mesmo projeto com os cortes em fila, pausas encurtadas, legendas, limpeza, câmera no rosto; principal intacta', async () => {
      const clips = [good, pauses, { ...dangling, accept: { 'dangling-start': 'O "isso" retoma a dica anterior, que o título já diz.' }, headline: 'O pior erro de uma live' }];
      await assert.rejects(call({ action: 'build', projectId: pid, clips }), err => err.code === 'CAPTIONS_NEED_DECISION');
      await assert.rejects(call({ action: 'build', projectId: pid, clips, captions: false, look: 'neon' }), err => err.code === 'INVALID_ARGUMENTS' && /viral/.test(err.message), 'visual desconhecido');
      await assert.rejects(call({ action: 'build', projectId: pid, clips, captions: false }, { ...agent, scopes: ['read'] }), /Permissão|escopo|scope/i);
      built = await call({ action: 'build', projectId: pid, clips, captions: true, captionReason: 'Cortes verticais são vistos sem som no feed.', wait: 110 });
      assert.equal(built.status, 'done', JSON.stringify(built).slice(0, 400));
      seq = built.result.sequence;
      assert.equal(seqs.list(pid).active, seq, 'a sequência dos cortes fica aberta');
      const tl = te.getTimeline(pid);
      assert.equal(tl.settings.width, 1080); assert.equal(tl.settings.height, 1920);
      const cuts = comp.cutRanges(tl);
      assert.deepEqual(cuts.map(c => c.title), clips.map(c => c.title));
      near(cuts[0].start, 0, 0.001, 'primeiro no começo');
      for (let i = 1; i < cuts.length; i++) near(cuts[i].start, cuts[i - 1].end, 0.01, 'um seguido do outro');
      // gancho primeiro: o primeiro clipe do corte 1 começa na frase do gancho
      const first = tl.clips.filter(c => c.cut === cuts[0].id && isSrc(c)).sort((a, b) => a.start - b.start)[0];
      near(first.inPoint, S(MARK.hook).start - 0.12, 0.05, 'gancho antes do contexto');
      // pausa de 1,6 s dentro do corte 2 encurtada (tight)
      const raw = S(MARK.pauseC).end - S(MARK.pauseA).start;
      assert.ok(cuts[1].duration < raw - 1.0, `pausa encurtada: ${cuts[1].duration} < ${raw}`);
      assert.ok(tl.clips.filter(c => c.cut === cuts[1].id && isSrc(c)).length >= 2, 'trecho dividido na pausa');
      // legendas dentro do corte, palavras da fala
      for (const c of cuts) {
        const caps2 = tl.clips.filter(x => x.type === 'caption' && x.cut === c.id);
        assert.ok(caps2.length >= 2, `legendas no corte ${c.index}`);
        assert.ok(caps2.every(x => x.start >= c.start - 0.001 && x.start + x.duration <= c.end + 0.1), 'legendas dentro do corte');
      }
      assert.ok(tl.clips.some(x => x.type === 'caption' && /Noventa/.test(x.text)), 'texto da fala');
      // título no topo só no corte 3, durante o corte inteiro
      const head = tl.clips.find(x => x.type === 'text' && x.cut === cuts[2].id);
      assert.ok(head && near(head.duration, cuts[2].duration, 0.01, 'título o corte todo') === undefined);
      // dados do corte
      assert.equal(cuts[0].publish.title, good.publish.title); assert.equal(cuts[0].source.mediaName, 'live.mp4');
      assert.equal(cuts[0].source.ranges.length, 2); assert.ok(cuts[2].review.some(x => /aceito/.test(x.message)), 'justificativa registrada');
      // limpeza de voz da gravação vai junto
      assert.ok(tl.clips.filter(isSrc).every(c => c.audio.cleanup?.denoise === 0.4), 'limpeza da voz');
      // câmera: uma leitura do detector para todos os trechos, keyframes de posição puxando para o rosto (à direita → x negativo)
      assert.equal(calls.length, 1, `uma leitura do detector (${calls.length})`);
      assert.ok(built.result.reframe.applied >= 3, JSON.stringify(built.result.reframe));
      const vids = tl.clips.filter(isSrc);
      assert.ok(vids.every(c => c.keyframes?.x?.length && c.keyframes.x.every(kf => kf.v < 0)), 'enquadramento segue o rosto (também no pedaço sem rosto detectado)');
      assert.ok(built.result.reframe.unified >= 1 && !built.result.reframe.layouts.contain, `um enquadramento por corte: ${JSON.stringify(built.result.reframe)}`);
      assert.ok(vids.every(c => !c.fill), 'recorte no rosto cobre o 9:16: sem fundo desfocado');
      assert.equal(tl.settings.audioNormalize, true);
      // Viral mantém as aproximações e as legendas cinéticas com o áudio da gravação.
      const lk = built.result.look;
      assert.equal(lk?.look, 'viral', JSON.stringify(lk));
      const capStyle = x => [x.style.kinetic?.mode, x.style.weight, Boolean(x.style.uppercase)].join('/');
      assert.ok(tl.clips.filter(x => x.type === 'caption').every(x => capStyle(x) === 'pop/900/true' && x.style.strokeWidth >= 6), `legenda do visual viral: ${[...new Set(tl.clips.filter(x => x.type === 'caption').map(capStyle))]}`);
      assert.ok(vids.every(c => c.cameraAnchor === 'view' && c.keyframes?.['camera.zoom']?.length >= 2), `todo trecho tem movimento: ${JSON.stringify(vids.map(c => [c.cameraAnchor, c.keyframes?.['camera.zoom']?.length]))}`);
      const zs = vids.flatMap(c => c.keyframes['camera.zoom'].map(k => k.v));
      assert.ok(Math.max(...zs) > 1.05 && Math.min(...zs) >= 1 && Math.max(...zs) <= 1.26, `aproximação de verdade, sem passar do limite: ${Math.min(...zs)}..${Math.max(...zs)}`);
      assert.equal(lk.music, 0); assert.equal(lk.sfx, 0);
      assert.ok(!tl.clips.some(c => c.sfx || c.type === 'audio'));
      assert.ok(!tl.settings.audioDucking?.enabled);
      const close = cuts[1], held = tl.clips.find(c => c.cut === close.id && c.freeze);
      const spoken = vids.filter(c => c.cut === close.id).at(-1);
      const lastWordEnd = S(MARK.pauseC).end;
      assert.ok(held?.audio.muted && held.duration >= 0.32, 'mantém o último quadro sem repetir o som');
      near(held.start, spoken.start + spoken.duration, 0.002, 'o quadro começa junto ao fim da gravação');
      assert.ok(spoken.inPoint + spoken.duration >= lastWordEnd && spoken.inPoint + spoken.duration < lastWordEnd + 0.05,
        'a última palavra sai inteira sem o início da próxima');
      assert.equal(spoken.audio.fadeOut, 0, 'sem fade em cima da última palavra');
      const heldAt = held.inPoint - spoken.inPoint;
      near(held.transform.x, comp.prop(spoken, 'x', heldAt), 0.01, 'conserva o enquadramento no quadro final');
      near(comp.prop(held, 'camera.zoom', 0), comp.prop(spoken, 'camera.zoom', heldAt), 0.001, 'conserva a aproximação final');
      const natural = vids.filter(c => c.cut === cuts[0].id).at(-1);
      assert.ok(natural.audio.fadeOut > 0 && natural.inPoint + natural.duration - natural.audio.fadeOut > S(MARK.payoff).end);
      assert.ok(vids.filter(c => c !== natural && c.cut === cuts[0].id).every(c => !c.audio.fadeOut), 'ritmo e áudio do miolo');
      // principal intacta
      assert.equal(seqs.read(pid, 'main').revision, mainRev);
      assert.equal(seqs.read(pid, 'main').clips.length, 1);
    });

    await check('fundo desfocado (clip.fill): tarja vira o próprio quadro desfocado e escurecido; mídia cobrindo não muda; setClip true/null', async () => {
      const { createCanvas } = require('@napi-rs/canvas');
      const vp = storage.createProject({ title: 'Fundo', format: '9:16', resolution: '1080p', fps: 30 }).id;
      await media.importLocalMedia(vp, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4' });
      te.applyOperations(vp, [{ type: 'addMedia', clipId: 'tela', mediaName: 'live.mp4', trackId: 'v1', duration: 4, fill: { blur: 0.5 } }], { client: 'teste' });
      assert.deepEqual(te.getTimeline(vp).clips.find(c => c.id === 'tela').fill, { blur: 0.5, dim: 0.35 }, 'addMedia leva o fill');
      // quadro sintético 16:9: metade esquerda vermelha, direita verde
      const src = createCanvas(320, 180), sx = src.getContext('2d');
      sx.fillStyle = '#e02020'; sx.fillRect(0, 0, 160, 180); sx.fillStyle = '#20e020'; sx.fillRect(160, 0, 160, 180);
      const EW = 270, EH = 480;
      const shot = patch => {
        apply(vp, [{ type: 'setClip', clipId: 'tela', props: patch }]);
        const cv = createCanvas(EW, EH), ctx = cv.getContext('2d');
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, EW, EH);
        comp.renderFrame(ctx, te.getTimeline(vp), 1, { width: EW, height: EH, createCanvas: (w, h) => createCanvas(w, h), getFrame: () => ({ image: src, width: 320, height: 180 }) });
        const d = ctx.getImageData(0, 0, EW, EH).data;
        return (x, y) => [d[(y * EW + x) * 4], d[(y * EW + x) * 4 + 1], d[(y * EW + x) * 4 + 2]];
      };
      // contido: a imagem ocupa y 164–316 de 480; tarja de cima em y 60
      const bare = shot({ fill: null, transform: { fit: 'contain' } });
      assert.ok(Math.max(...bare(60, 60)) < 20, `sem fill a tarja é o fundo escuro do projeto: ${bare(60, 60)}`);
      const filled = shot({ fill: true });
      const [lr, lg] = filled(60, 60), [rr, rg] = filled(210, 60);
      assert.ok(lr > 90 && lr > lg * 3 && rg > 90 && rg > rr * 3, `tarja com o próprio quadro: esq ${filled(60, 60)} dir ${filled(210, 60)}`);
      assert.ok(lr < 0xe0 * 0.8, `escurecido: ${lr}`);
      assert.deepEqual(filled(40, 240), bare(40, 240), 'a imagem contida não muda');
      assert.deepEqual(te.getTimeline(vp).clips.find(c => c.id === 'tela').fill, { blur: 0.6, dim: 0.35 }, 'true usa o padrão');
      // cobrindo o formato: o fundo não aparece
      const cover = shot({ fill: null, transform: { fit: 'cover' } }), coverFill = shot({ fill: true });
      assert.deepEqual(coverFill(60, 60), cover(60, 60)); assert.deepEqual(coverFill(210, 400), cover(210, 400));
      shot({ fill: null });
      assert.equal(te.getTimeline(vp).clips.find(c => c.id === 'tela').fill, undefined, 'null remove');
    });

    await check('list e update: sequências com cortes, dados do corte; read-only não altera', async () => {
      const l = await call({ action: 'list', projectId: pid }, { ...agent, scopes: ['read'] });
      assert.equal(l.sequences.length, 1); assert.equal(l.sequences[0].cuts.length, 3);
      const id = l.sequences[0].cuts[1].cutId;
      await assert.rejects(call({ action: 'update', projectId: pid, cutId: id, title: 'x' }, { ...agent, scopes: ['read'] }), /Permissão|escopo|scope/i);
      const u = await call({ action: 'update', projectId: pid, cutId: id, title: 'Microfone perto da boca', publish: { hashtags: ['audio'] } });
      assert.equal(u.cut.title, 'Microfone perto da boca'); assert.deepEqual(u.cut.publish.hashtags, ['audio']);
    });

    /* ───────── exportação ───────── */
    await check('export: um arquivo por corte com a sequência fechada, duração de cada um, .txt de publicação, escopo de render', async () => {
      seqs.activate(pid, 'main'); // exporta a sequência dos cortes sem abri-la
      const dir = path.join(OUT, 'saida');
      await assert.rejects(call({ action: 'export', projectId: pid, sequence: seq, outputDir: dir }, { ...agent, scopes: ['read', 'edit'] }), /Permissão|escopo|scope/i);
      const cuts = comp.cutRanges(seqs.read(pid, seq));
      // dois trechos em processos separados (frame-export-worker), como numa exportação longa de verdade
      process.env.CREATIVE_STUDIO_EXPORT_WORKERS = '2';
      const e = await call({ action: 'export', projectId: pid, sequence: seq, cutIds: [cuts[0].id, cuts[1].id], outputDir: dir, resolution: '720p', encoder: 'libx264' });
      assert.equal(e.total, 2);
      for (const item of e.items) {
        const job = renderService.getJob(item.jobId);
        assert.equal(job.sequence, seq); assert.ok(job.cut?.id && job.range);
      }
      // espera a fila (um de cada vez); o worker da exportação carrega o mesmo workspace e não pode dar o corte da fila
      // como interrompido (aparecia por um instante e o diálogo parava de acompanhar)
      const seen = new Set();
      for (let i = 0; i < 1200; i++) { const s = await call({ action: 'export-status', projectId: pid }); s.items.forEach(x => seen.add(x.status)); if (s.status !== 'running') break; await new Promise(r => setTimeout(r, 250)); }
      delete process.env.CREATIVE_STUDIO_EXPORT_WORKERS;
      const s = await call({ action: 'export-status', projectId: pid });
      assert.equal(s.done, 2, JSON.stringify(s.items.map(i => [i.status, i.error])));
      assert.ok(!seen.has('interrupted'), `corte na fila marcado como interrompido: ${[...seen]}`);
      for (const [i, item] of s.items.entries()) {
        assert.match(path.basename(item.outputPath), /^0[12] - .+\.mp4$/);
        const d = Number(spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', item.outputPath], { encoding: 'utf8' }).stdout);
        near(d, cuts[i].duration, 0.2, `duração do arquivo ${i + 1}`);
        const wh = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', item.outputPath], { encoding: 'utf8' }).stdout.trim();
        assert.equal(wh, '720,1280', 'vertical');
        const txt = item.outputPath.replace(/\.mp4$/, '.txt');
        assert.ok(fs.existsSync(txt), '.txt ao lado');
        // a descrição não repete o título (sugestões usam a primeira frase nos dois) nem termina pendurada numa vírgula
        const lines = fs.readFileSync(txt, 'utf8').split(/\r?\n/).filter(Boolean);
        assert.equal(new Set(lines).size, lines.length, `linha repetida no .txt: ${JSON.stringify(lines)}`);
        assert.ok(!lines.some(l => /[,;:]$/.test(l)), `linha terminando em vírgula no .txt: ${JSON.stringify(lines)}`);
      }
      assert.match(fs.readFileSync(s.items[0].outputPath.replace(/\.mp4$/, '.txt'), 'utf8'), /#live #dicas/);
      assert.equal(seqs.list(pid).active, 'main', 'exportar não troca a sequência aberta');
      const l = await call({ action: 'list', projectId: pid });
      assert.equal(l.sequences[0].cuts[0].export.status, 'completed');
      // aviso da tela inicial: um pelo lote, com a pasta, mostrando o primeiro arquivo
      const { hubAttention } = require(path.join(ROOT, 'src/core/agent/hub-attention'));
      const att = hubAttention.attention().items.filter(i => i.kind === 'export' && i.projectId === pid);
      assert.equal(att.length, 1, JSON.stringify(att));
      assert.equal(att[0].title, '2 cortes exportados'); assert.equal(att[0].outputPath, s.items[0].outputPath);
    });

    await check('export como o diálogo pede: subpasta do projeto, só um corte, opções de render (sem áudio, fps), chave desconhecida recusada', async () => {
      const dir = path.join(OUT, 'escolhida');
      const cuts = comp.cutRanges(seqs.read(pid, seq));
      const last = cuts[cuts.length - 1];
      await assert.rejects(call({ action: 'export', projectId: pid, sequence: seq, outputDir: dir, render: { bogus: 1 } }), /Argumentos inválidos|INVALID/);
      await call({ action: 'export', projectId: pid, sequence: seq, cutIds: [last.id], outputDir: dir, subfolder: true, resolution: '720p', quality: 'draft', encoder: 'libx264', fileFormat: 'mp4', render: { includeAudio: false, fps: 24 } });
      for (let i = 0; i < 600; i++) { const s = await call({ action: 'export-status', projectId: pid }); if (s.status !== 'running') break; await new Promise(r => setTimeout(r, 500)); }
      const s = await call({ action: 'export-status', projectId: pid });
      assert.equal(s.total, 1); assert.equal(s.done, 1, JSON.stringify(s.items.map(i => [i.status, i.error])));
      const seqName = seqs.list(pid).sequences.find(x => x.id === seq).name;
      assert.equal(path.dirname(s.items[0].outputPath), path.join(dir, `Live de sábado - ${seqName}`), 'subpasta "<projeto> - <sequência>"');
      assert.match(path.basename(s.items[0].outputPath), new RegExp(`^${String(last.index).padStart(2, '0')} - `), 'número do corte na sequência inteira');
      const probe = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,r_frame_rate', '-of', 'csv=p=0', s.items[0].outputPath], { encoding: 'utf8' }).stdout;
      assert.ok(!/audio/.test(probe), 'sem áudio');
      assert.match(probe, /24\/1/, '24 fps');
    });

    await check('quadro inteiro escolhido ou detectado: fundo do projeto e legenda abaixo da imagem', async () => {
      const reframe = require(path.join(ROOT, 'src/core/vision/continuous-reframe'));
      const orig = reframe.analyze;
      reframe.analyze = (p, a, o) => orig(p, { ...a, layout: 'contain' }, o);
      try {
        const b = await call({ action: 'build', projectId: pid, clips: [{ ...pauses, accept: { overlap: 'Teste do enquadramento, não vai ao ar.' } }], captions: true, captionReason: 'Sem som no feed.', look: 'clean', wait: 110 });
        assert.equal(b.status, 'done', JSON.stringify(b).slice(0, 400));
        assert.ok(b.result.reframe.layouts.contain >= 2 && b.result.reframe.captionsMoved >= 2, JSON.stringify(b.result.reframe));
        const tl = seqs.read(pid, b.result.sequence);
        const vids = tl.clips.filter(isSrc), caps2 = tl.clips.filter(c => c.type === 'caption');
        assert.ok(vids.length >= 2 && vids.every(c => !c.fill), 'reenquadramento em quadro inteiro sem desfoque');
        // Visual Limpo usa legenda sóbria e um avanço lento da câmera.
        assert.ok(caps2.every(c => c.style.kinetic?.mode === 'karaoke' && c.style.weight === 800 && !c.style.uppercase), `legenda do visual limpo: ${JSON.stringify(caps2[0].style)}`);
        const zs = vids.flatMap(c => c.keyframes?.['camera.zoom'] || []).map(k => k.v);
        assert.ok(zs.length && Math.max(...zs) <= 1.051 && vids.every(c => c.keyframes['camera.zoom'].length === 2), `avanço lento: ${zs}`);
        const cutId = b.result.cuts[0].cutId || b.result.cuts[0].id;
        assert.ok(!tl.clips.some(c => c.cut === cutId && (c.sfx || c.type === 'audio')), 'só o áudio da gravação');
        // 640×360 contido em 1080×1920: a imagem termina em y 1264; a legenda centra em ~1461 (y +501), abaixo de 78% da altura
        assert.ok(caps2.length >= 2 && caps2.every(c => c.transform.y > 1264 + 60 - 960 && c.transform.y + 960 <= 1920 * 0.78 + 1), `legenda na faixa de baixo: ${caps2.map(c => c.transform.y)}`);
      } finally { reframe.analyze = orig; }
      const manual = await call({ action: 'build', projectId: pid, clips: [{ ...pauses, accept: { overlap: 'Teste do quadro inteiro escolhido.' } }],
        framing: 'full', captions: false, wait: 110 });
      assert.equal(manual.status, 'done', JSON.stringify(manual).slice(0, 400));
      const videos = seqs.read(pid, manual.result.sequence).clips.filter(isSrc);
      assert.ok(videos.length && videos.every(c => c.transform.fit === 'contain' && !c.fill), 'escolher quadro inteiro só altera o enquadramento');
    });

    let shortsProject = null;
    await check('legenda Viral termina antes da próxima, mesmo quando a fala tem intervalos abaixo de 200 ms', () => {
      const { captionChunks } = require('../../src/core/production/highlight-clips');
      const words = [
        { text: 'Veja.', start: 20.02, end: 20.09 },
        { text: 'Aqui.', start: 20.11, end: 20.15 },
        { text: 'Agora.', start: 20.19, end: 20.27 }
      ];
      const cues = captionChunks(words, [{ start: 20, end: 20.31, at: 4, from: 0, to: 2 }], 'test', { words: 3, chars: 16 });
      assert.deepEqual(cues.map(c => [c.text, c.start, c.duration]), [
        ['Veja.', 4.02, 0.09], ['Aqui.', 4.11, 0.08], ['Agora.', 4.19, 0.12]
      ]);
      assert.ok(cues.every((c, i) => c.start + c.duration <= (cues[i + 1]?.start ?? 4.31) + 1e-8));
      const percent = captionChunks([{ text: '100', start: 0, end: .44 }, { text: '%.', start: .45, end: .74 }],
        [{ start: 0, end: 1, at: 5, from: 0, to: 1 }], 'percent', { words: 1, chars: 16 });
      assert.deepEqual(percent.map(c => [c.text, c.words[0].d]), [['100%.', .74]]);
    });
    await check('Shorts pela interface: suggest passa no check e marca o já cortado; a pessoa monta sem ler (o agente não), no fim da mesma sequência, com cartões e datas no Quadro', async () => {
      const web = { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit', 'render'] };
      // trechos sugeridos no projeto já lido: todos passam no check do agente, sem erro
      const sg0 = await call({ action: 'suggest', projectId: pid, length: 'mid' }, { ...agent, scopes: ['read'] });
      assert.ok(sg0.candidates.length >= 2, `sugestões: ${JSON.stringify(sg0).slice(0, 300)}`);
      assert.deepEqual(sg0.burnedCaptions, { detected: false }, 'gravação sem legenda na imagem');
      const asClip = c => ({ title: c.title, hook: c.hook, payoff: c.payoff, reason: c.reason, segments: c.segments });
      const ck = await call({ action: 'check', projectId: pid, clips: sg0.candidates.map(asClip) }, { ...agent, scopes: ['read'] });
      assert.ok(ck.clips.every(c => !c.issues.some(x => x.level === 'error')), JSON.stringify(ck.clips.map(c => c.issues)));
      assert.ok(sg0.candidates.every(c => c.duration >= 20 && c.duration <= 60 && c.segments.length >= 1 && c.start < c.end), 'faixa respeitada já com as pausas encurtadas');
      const shortInMedium = await call({ action: 'check', projectId: pid, length: 'mid', clips: [pauses] }, web);
      assert.ok(shortInMedium.clips[0].issues.some(issue => issue.code === 'outside-selected-duration' && issue.level === 'error'));
      // projeto novo, "Shorts de um vídeo": transcrito, nada lido
      const sp = storage.createProject({ title: 'Shorts de sábado', format: '16:9', resolution: '1080p', fps: 30 }).id;
      SPOKEN.add(sp); shortsProject = sp;
      await media.importLocalMedia(sp, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4' });
      const sg = await call({ action: 'suggest', projectId: sp, length: 'mid' }, web);
      assert.equal(sg.mediaName, 'live.mp4'); assert.equal(sg.sequence, null, 'ainda sem sequência de cortes'); assert.equal(sg.lastDue, null);
      assert.deepEqual(sg.sources.map(x => x.mediaName), ['live.mp4']);
      const [c1, c2, c3] = sg.candidates;
      assert.ok(c3, 'três trechos');
      await assert.rejects(call({ action: 'build', projectId: sp, clips: [asClip(c1)], captions: false }), err => err.code === 'READ_TRANSCRIPT_FIRST', 'o agente lê antes');
      const b = await call({ action: 'build', projectId: sp, mediaName: sg.mediaName, format: sg.format, length: 'mid', clips: [asClip(c1), { ...asClip(c2), title: 'Título que a pessoa escreveu' }], captions: true,
        board: true, schedule: { start: '2031-03-10', everyDays: 2 }, wait: 110 }, web);
      assert.equal(b.status, 'done', JSON.stringify(b).slice(0, 500));
      const seqId = b.result.sequence;
      assert.equal(seqs.list(sp).active, seqId, 'a sequência dos cortes fica aberta');
      let cuts = comp.cutRanges(seqs.read(sp, seqId));
      assert.deepEqual(cuts.map(c => c.title), [c1.title, 'Título que a pessoa escreveu']);
      apply(sp, [{ type: 'addMedia', clipId: 'som-manual', trackId: 'a2', mediaName: 'live.mp4',
        start: cuts[0].start, duration: 1, audio: { volume: 0.2 } },
      { type: 'tagCut', cutId: cuts[0].id, clipIds: ['som-manual'] }]);
      assert.ok(cuts.every(c => !(c.review || []).some(x => x.level === 'warning') || c.review.some(x => /escolhido por você/.test(x.message))), 'aviso anotado, não bloqueado');
      // um cartão por corte, ligado ao projeto, com as datas a cada 2 dias
      assert.deepEqual(b.result.cards.map(c => c.due), ['2031-03-10', '2031-03-12']);
      const org = require(path.join(ROOT, 'src/core/project/organizer'));
      const allCards = org.getBoard().columns.flatMap(c => c.cards);
      for (const card of b.result.cards) {
        const found = allCards.find(x => x.id === card.cardId);
        assert.ok(found && found.projectId === sp && found.labels.includes('Corte') && found.due === card.due, JSON.stringify(found));
      }
      // de novo: o que virou corte aparece feito, a série continua depois da última data, os novos entram no fim
      const sg2 = await call({ action: 'suggest', projectId: sp, length: 'mid' }, web);
      const by = id => sg2.candidates.find(x => x.id === id);
      assert.ok(by(c1.id)?.alreadyCut && by(c2.id)?.alreadyCut?.title === 'Título que a pessoa escreveu', 'já cortado marcado');
      assert.ok(!by(c3.id)?.alreadyCut, 'o resto continua livre');
      assert.deepEqual(sg2.sequence, { id: seqId, name: sg2.sequence.name, cuts: 2 }); assert.equal(sg2.lastDue, '2031-03-12');
      const end = cuts[cuts.length - 1].end;
      const b2 = await call({ action: 'build', projectId: sp, clips: [asClip(c3)], captions: false, appendTo: sg2.sequence.id, look: 'plain', wait: 110 }, web);
      assert.equal(b2.status, 'done', JSON.stringify(b2).slice(0, 500));
      // "sem estilo": nem movimento, nem trilha, nem efeito no corte novo (o agente dirige)
      const t3 = seqs.read(sp, seqId), id3 = comp.cutRanges(t3)[2].id;
      assert.ok(t3.clips.filter(c => c.cut === id3).every(c => !c.sfx && !c.keyframes?.['camera.zoom'] && !c.cameraAnchor), 'sem estilo não mexe');
      assert.ok(t3.clips.some(c => c.cut !== id3 && c.id === 'som-manual' && c.audio.volume === 0.2), 'o corte anterior mantém o áudio manual');
      assert.equal(b2.result.sequence, seqId); assert.equal(b2.result.cards, undefined, 'sem board, sem cartão');
      cuts = comp.cutRanges(seqs.read(sp, seqId));
      assert.equal(cuts.length, 3); near(cuts[2].start, end, 0.01, 'no fim da sequência');
      assert.equal(seqs.read(sp, 'main').clips.length, 0, 'principal intacta');
      // prévia 9:16 da gravação no tempo da gravação, com a sequência de cortes aberta
      const poster = await require(path.join(ROOT, 'src/core/production/vertical-cuts')).poster(sp, c3.start + 1, 'live.mp4');
      const wh = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', poster], { encoding: 'utf8' }).stdout.trim();
      assert.equal(wh, '216,384');
    });

    await check('Shorts prioriza conteúdo e sinaliza o trecho que pede inscrição ou like', async () => {
      const sp = storage.createProject({ title: 'Dicas de jogo', format: '16:9' }).id;
      await media.importLocalMedia(sp, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4', proxy: false });
      const transcript = [];
      for (const [start, sentences] of [
        [2, ['O começo da transmissão tem alguns avisos importantes para quem chegou agora.',
          'Se estiver gostando do vídeo, deixe um like e se inscreva no canal para ajudar.',
          'A inscrição ajuda a receber nossos próximos vídeos toda semana.']],
        [55, ['A escopeta perde alcance em corredores compridos e ganha força a curta distância.',
          'O caminho pelas escadas encurta a distância até o adversário e protege a sua posição.',
          'Use as escadas para se aproximar, dispare de perto e recue rapidamente.']]
      ]) {
        let at = start;
        for (const line of sentences) {
          for (const word of line.split(/\s+/)) {
            transcript.push({ word, start: at, end: at + 0.48 });
            at += 0.52;
          }
          at += 0.5;
        }
      }
      const before = mi.wordsInRange;
      mi.wordsInRange = (id, name, a, b) => id === sp ? transcript.filter(w => w.end > a && w.start < b) : before.call(mi, id, name, a, b);
      try {
        const web = { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit', 'render'] };
        const sg = await call({ action: 'suggest', projectId: sp, length: 'mid' }, web);
        const editorial = sg.candidates.find(c => c.start > 50);
        const promotion = sg.candidates.find(c => c.start < 40);
        assert.ok(editorial && promotion, JSON.stringify(sg.candidates));
        assert.ok(!editorial.channelPromotion && editorial.rank < promotion.rank);
        assert.equal(promotion.channelPromotion, true);
        assert.ok(promotion.review.some(note => /inscrição no canal/.test(note)));
      } finally { mi.wordsInRange = before; }
    });

    await check('Shorts abre com contexto e encerra a história antes da mudança de assunto', async () => {
      const projectId = storage.createProject({ title: 'Conversa com mudança de assunto', format: '16:9' }).id;
      await media.importLocalMedia(projectId, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4', proxy: false });
      const lines = [
        'Caramba, eu não fui ainda, não viu?',
        'A história do farol começa quando a lanterna se apaga durante a tempestade.',
        'O faroleiro desce até o depósito, recupera a bateria reserva e liga a lanterna novamente.',
        'No fim, a luz do farol volta a funcionar e o barco encontra a entrada do porto.',
        'E essa história do campeonato no deserto, vocês ouviram?',
        'Cara, é fantástico, porque assim, começa um piloto desconhecido.',
        'A história da corrida tem dois pontos.'
      ];
      let at = 5;
      const transcript = [];
      for (const line of lines) {
        for (const word of line.split(/\s+/)) {
          const shortLead = word === 'E' && line.includes('campeonato');
          transcript.push({ word, start: at, end: at + (shortLead ? .07 : .46), probability: .95 });
          at += shortLead ? .09 : .51;
        }
        if (!line.endsWith('porto.')) at += .35;
      }
      const before = mi.wordsInRange;
      mi.wordsInRange = (id, name, start, end) => id === projectId ? transcript.filter(w => w.end > start && w.start < end) : before.call(mi, id, name, start, end);
      try {
        const web = { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit', 'render'] };
        const report = await call({ action: 'suggest', projectId, length: 'short' }, web);
        const first = report.candidates.find(candidate => candidate.rank === 1);
        assert.ok(first, JSON.stringify(report.candidates));
        assert.match(first.hook, /^A história do farol/);
        assert.match(first.text, /recupera a bateria reserva/);
        assert.match(first.payoff, /barco encontra a entrada do porto/);
        assert.doesNotMatch(first.text, /campeonato|piloto/);
        assert.equal(first.needsEditorialReview, false);
        const fit = await call({ action: 'check', projectId, length: 'short', clips: [{ title: first.title, reason: first.reason, segments: first.segments }] }, web);
        assert.ok(fit.ok, JSON.stringify(fit.clips));
        assert.match(fit.clips[0].closing, /entrada do porto\.$/, 'a margem do snap mantém o início da próxima fala fora');
      } finally { mi.wordsInRange = before; }
    });

    await check('texto na imagem: detecção avisa e somente cover explícito aplica o desfoque', async () => {
      // camada de legenda (10 frases que trocam a cada 3 s) em loop por cima da mesma gravação
      const font = fs.existsSync('C:/Windows/Fonts/arial.ttf') ? { cwd: 'C:/Windows/Fonts', file: 'arial.ttf' } : { cwd: path.join(ROOT, 'src/assets/fonts'), file: 'Inter-700.woff2' };
      const lines = ['Hoje a gente fala de som na live', 'e de por que ninguém fica até o fim', 'o primeiro minuto decide quase tudo', 'comece pelo assunto mais forte', 'deixe o microfone perto da boca',
        'olhe o chat logo no começo', 'responda quem chegou agora', 'não fique dez minutos sozinho', 'e feche com uma pergunta', 'que puxa a próxima live'];
      const draw = lines.map((s, i) => `drawtext=fontfile=${font.file}:text='${s}':fontsize=19:fontcolor=white:borderw=2:bordercolor=black:x=(w-tw)/2:y=h*0.85:enable='between(t,${i * 3},${i * 3 + 3})'`).join(',');
      const layer = path.join(OUT, 'legenda.mov'), burned = path.join(OUT, 'live-legendada.mp4');
      const r1 = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black@0.0:s=640x360:r=10:d=30,format=rgba', '-vf', draw, '-c:v', 'qtrle', layer], { cwd: font.cwd, encoding: 'utf8' });
      assert.equal(r1.status, 0, r1.stderr);
      ff(['-i', path.join(OUT, 'live.mp4'), '-stream_loop', '-1', '-i', layer, '-filter_complex', '[0:v][1:v]overlay=0:0:shortest=1[v]', '-map', '[v]', '-map', '0:a',
        '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'copy', burned]);
      const web = { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit', 'render'] };
      const bp = storage.createProject({ title: 'Live legendada', format: '16:9', resolution: '1080p', fps: 30 }).id;
      SPOKEN.add(bp);
      await media.importLocalMedia(bp, burned, { targetName: 'live.mp4' });
      const sg = await call({ action: 'suggest', projectId: bp, length: 'mid' }, web);
      assert.equal(sg.burnedCaptions.detected, true, JSON.stringify(sg.burnedCaptions));
      assert.equal(sg.burnedCaptions.chopped, true); assert.equal(sg.burnedCaptions.mode, 'keep');
      const mp = await call({ action: 'map', projectId: bp }, { ...agent, scopes: ['read'] });
      assert.ok(mp.burnedCaptions?.detected && /cover/.test(mp.burnedCaptions.note), JSON.stringify(mp.burnedCaptions));
      const asClip = c => ({ title: c.title, hook: c.hook, payoff: c.payoff, reason: c.reason, segments: c.segments });
      const [c1, c2] = sg.candidates;
      // padrão no 9:16: cobre a da gravação e põe a nossa
      const b = await call({ action: 'build', projectId: bp, clips: [asClip(c1)], captions: true, wait: 110 }, web);
      assert.equal(b.status, 'done', JSON.stringify(b).slice(0, 500));
      assert.equal(b.burnedCaptions.mode, 'keep'); assert.equal(b.burnedCaptions.captions, true);
      let tl = seqs.read(bp, b.result.sequence);
      const cutA = b.result.cuts[0].cutId;
      const vids = id => tl.clips.filter(c => c.cut === id && c.mediaName === 'live.mp4' && c.type !== 'audio');
      assert.ok(vids(cutA).length && vids(cutA).every(c => !c.regionBlur), 'detectar a faixa não aplica desfoque');
      assert.ok(tl.clips.some(c => c.cut === cutA && c.type === 'caption'), 'as legendas geradas seguem a opção captions');
      const covered = await call({ action: 'build', projectId: bp, clips: [asClip(c1)], burnedCaptions: 'cover', captions: false, wait: 110 }, web);
      assert.equal(covered.status, 'done', JSON.stringify(covered).slice(0, 500));
      tl = seqs.read(bp, covered.result.sequence);
      const cutCovered = covered.result.cuts[0].cutId;
      assert.ok(vids(cutCovered).length && vids(cutCovered).every(c => c.regionBlur?.enabled && c.regionBlur.mediaName === 'live.mp4' && c.regionBlur.regions[0].y > 0.7));
      assert.ok(!tl.clips.some(c => c.cut === cutCovered && c.type === 'caption'), 'desfoque e legendas opcionais são independentes');
      // keep: a do vídeo fica, sem a nossa (sem pedir captions)
      const b2 = await call({ action: 'build', projectId: bp, clips: [asClip(c2)], burnedCaptions: 'keep', appendTo: b.result.sequence, wait: 110 }, web);
      assert.equal(b2.status, 'done', JSON.stringify(b2).slice(0, 500));
      assert.equal(b2.burnedCaptions.mode, 'keep'); assert.equal(b2.burnedCaptions.captions, false);
      tl = seqs.read(bp, b.result.sequence);
      const cutB = b2.result.cuts[0].cutId;
      assert.ok(vids(cutB).length && vids(cutB).every(c => !c.regionBlur), 'sem faixa');
      assert.ok(!tl.clips.some(c => c.cut === cutB && c.type === 'caption'), 'sem a nossa legenda');
      // update troca num corte já montado
      await call({ action: 'update', projectId: bp, cutId: cutB, burnedCaptions: 'cover' }, web);
      tl = seqs.read(bp, b.result.sequence);
      assert.ok(vids(cutB).every(c => c.regionBlur?.enabled), 'coberto depois');
      const capsB = tl.clips.filter(c => c.cut === cutB && c.type === 'caption');
      assert.ok(capsB.length >= 3, 'cobrir depois põe a nossa legenda no corte');
      const rgB = comp.cutRanges(tl).find(c => c.id === cutB);
      assert.ok(capsB.every(c => c.start >= rgB.start - 0.01 && c.start + c.duration <= rgB.end + 0.3), 'a nossa legenda dentro do corte');
      await call({ action: 'update', projectId: bp, cutId: cutB, burnedCaptions: 'keep' }, web);
      tl = seqs.read(bp, b.result.sequence);
      assert.ok(vids(cutB).every(c => !c.regionBlur), 'descoberto depois');
      assert.ok(!tl.clips.some(c => c.cut === cutB && c.type === 'caption'), 'manter tira a nossa: não ficam duas');
      // gravação sem legenda: cover pedido não cobre nada e avisa
      const plainCut = comp.cutRanges(seqs.read(shortsProject, seqs.list(shortsProject).active))[0].id;
      await assert.rejects(call({ action: 'update', projectId: shortsProject, cutId: plainCut, burnedCaptions: 'cover' }, web), err => err.code === 'NO_BURNED_CAPTIONS');
    });

    await check('perfil reutiliza marca, termos e trilha; revisão preserva legendas e desloca apenas o que vem após o fim ajustado', async () => {
      const web = { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit', 'render'] };
      const { brandKits } = require('../../src/core/project/brand-kits');
      const { createCanvas } = require('@napi-rs/canvas');
      const fill = createCanvas(48, 48);
      fill.getContext('2d').fillRect(0, 0, 48, 48);
      const song = path.join(OUT, 'trilha.wav');
      ff(['-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', song]);
      const kit = brandKits.save({ name: 'Canal Local', isDefault: false, logoOnVideos: false,
        shorts: { address: '@canallocal', look: 'clean', musicVolume: 0.2, vocabulary: [{ from: 'microfone barato', to: 'microfone acessível' }] } });
      await brandKits.setLogo(kit.id, { buffer: await fill.encode('png') });
      const saved = await brandKits.setShortsMusic(kit.id, { name: 'Trilha do Canal.wav', buffer: fs.readFileSync(song) });
      assert.equal(saved.shorts.music.name, 'Trilha do Canal.wav');
      assert.equal(brandKits.list().defaultId, null);
      assert.equal(brandKits.save({ id: kit.id, colors: { text: '#ffefdd' } }).shorts.music.file, saved.shorts.music.file);
      const run = async title => {
        const id = storage.createProject({ title, format: '9:16' }).id;
        SPOKEN.add(id);
        await media.importLocalMedia(id, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4' });
        const built = await call({ action: 'build', projectId: id, clips: [pauses, dangling], profileId: kit.id, captions: true, reframe: false, wait: 110 }, web);
        assert.equal(built.status, 'done', JSON.stringify(built));
        const cutId = built.result.cuts[0].cutId, sequence = built.result.sequence;
        const result = await call({ action: 'review', projectId: id, sequence, cutId }, web);
        const tl = te.getTimeline(id);
        const card = tl.clips.find(c => c.type === 'motion' && c.cut === cutId);
        const song = tl.clips.find(c => c.trackId === 'a2' && c.cut === cutId);
        assert.ok(result.active && result.captions.length);
        assert.match(result.captions.map(c => c.text).join(' '), /microfone acessível/);
        assert.ok(card?.graph.nodes.some(n => n.type === 'image' && n.mediaName));
        assert.ok(card.graph.nodes.some(n => n.text === '@canallocal'));
        assert.equal(built.result.look.look, 'clean');
        assert.ok(song?.audio.loop && song.audio.volume === 0.2);
        assert.ok(await media.listMedia(id).then(items => items.some(item => item.name === song.mediaName)));
        return { projectId: id, cutId, sequence, result, song };
      };
      const a = await run('Primeiro projeto'), b = await run('Outro projeto');
      assert.equal(a.song.mediaName, b.song.mediaName);
      const { projectId, cutId, sequence, result } = a;
      const action = { action: 'review-captions', projectId, cutId, sequence, expectedRevision: result.revision };
      const first = result.captions[0];
      await assert.rejects(call({ ...action, captionEdits: [{ id: first.id, text: 'Revisado' }, { id: 'outro-corte', text: 'Invasão' }] }, web),
        err => err.code === 'INVALID_ARGUMENTS');
      assert.equal(te.getTimeline(projectId).revision, result.revision);
      const revised = await call({ ...action, captionEdits: [{ id: first.id, text: 'Revisado' }] }, web);
      assert.deepEqual(revised.captions[0], { ...first, text: 'Revisado' });
      assert.deepEqual(te.getTimeline(projectId).clips.find(c => c.id === first.id).words.map(w => w.w), ['Revisado']);
      await assert.rejects(call({ ...action, captionEdits: [{ id: first.id, text: 'Antigo' }] }, web), err => err.code === 'REVISION_CONFLICT');
      const before = comp.cutRanges(te.getTimeline(projectId));
      const resized = await call({ action: 'review-ending', projectId, cutId, sequence, expectedRevision: revised.revision,
        sourceEnd: Math.min(revised.ending.sourceEnd + 1, revised.ending.max) }, web);
      assert.ok(resized.ending.sourceEnd > revised.ending.sourceEnd);
      assert.deepEqual(resized.captions[0], revised.captions[0]);
      const after = comp.cutRanges(te.getTimeline(projectId));
      near(after[1].start - before[1].start, after[0].end - before[0].end, 0.004, 'o corte seguinte anda com seus clipes');
      near(after[1].duration, before[1].duration, 0.004, 'o próximo corte mantém a duração');
      const mixed = await call({ action: 'review-audio', projectId, cutId, sequence, expectedRevision: resized.revision, musicVolume: 0.12 }, web);
      assert.equal(mixed.music.volume, 0.12);
      assert.ok(te.getTimeline(projectId).settings.audioDucking.enabled);
      assert.equal(te.getTimeline(projectId).clips.find(c => c.cut === after[1].id && c.trackId === 'a2').audio.volume, 0.2);
    });

    await check('edição gráfica monta abertura, destaque e desfecho e acompanha o novo fim do Short', async () => {
      const web = { clientName: 'web-ui', transport: 'web', scopes: ['read', 'edit', 'render'] };
      const { brandKits } = require('../../src/core/project/brand-kits');
      const kit = brandKits.save({ name: 'Canal · Edição gráfica QA', isDefault: false, shorts: { finish: 'editorial', look: 'clean' } });
      const projectId = storage.createProject({ title: 'Gráficos no Short', format: '9:16' }).id;
      SPOKEN.add(projectId);
      await media.importLocalMedia(projectId, path.join(OUT, 'live.mp4'), { targetName: 'live.mp4' });
      const graphics = { lead: 'MICROFONE', support: 'Perto da boca', moment: { title: '10 centímetros', at: 3, detail: 'Uma distância curta' },
        ending: { title: 'Melhor áudio', detail: 'A distância faz diferença', value: 2, total: 4 } };
      const built = await call({ action: 'build', projectId, clips: [{ ...pauses, graphics, headline: 'Som da voz' }], profileId: kit.id,
        captions: true, reframe: false, wait: 110 }, web);
      assert.equal(built.status, 'done', JSON.stringify(built));
      const selection = { projectId, sequence: built.result.sequence, cutId: built.result.cuts[0].cutId };
      const before = await call({ action: 'review', ...selection }, web);
      const layers = te.getTimeline(projectId).clips.filter(c => c.cut === selection.cutId && c.type === 'motion');
      assert.equal(layers.length, 4, 'identidade, abertura, destaque e desfecho');
      assert.match(JSON.stringify(layers), /Melhor áudio|MELHOR ÁUDIO/);
      assert.ok(before.cut.duration - before.captions.at(-1).start - before.captions.at(-1).duration > .7);
      const next = await call({ action: 'review-ending', ...selection, expectedRevision: before.revision, sourceEnd: before.ending.sourceEnd + .8 }, web);
      const end = te.getTimeline(projectId).clips.find(c => c.id === `${selection.cutId}-editorial-ending`);
      near(end.start + end.duration, next.cut.end, .004, 'o desfecho acompanha a nova posição');
      assert.deepEqual(next.captions[0], before.captions[0]);

      const natural = await call({ action: 'build', projectId, clips: [{ ...pauses, headline: 'Som da voz' }], profileId: kit.id,
        captions: true, reframe: false, wait: 110 }, web);
      assert.equal(natural.status, 'done', JSON.stringify(natural).slice(0, 500));
      const naturalSelection = { projectId, sequence: natural.result.sequence, cutId: natural.result.cuts[0].cutId };
      const naturalBefore = await call({ action: 'review', ...naturalSelection }, web);
      const naturalClips = () => te.getTimeline(projectId).clips.filter(c => c.cut === naturalSelection.cutId);
      assert.ok(naturalClips().some(c => c.id.endsWith('-editorial-opening')), 'mantém o gráfico de abertura');
      assert.ok(naturalClips().every(c => !c.freeze && !c.id.endsWith('-editorial-ending')), 'desfecho em vídeo, sem placa ou quadro parado');
      const sourceEnd = Math.min(naturalBefore.ending.max, naturalBefore.ending.sourceEnd + .4);
      const naturalAfter = await call({ action: 'review-ending', ...naturalSelection, expectedRevision: naturalBefore.revision, sourceEnd }, web);
      assert.ok(naturalAfter.ending.sourceEnd > naturalBefore.ending.sourceEnd);
      assert.ok(naturalClips().every(c => !c.freeze), 'revisar o ponto de saída mantém o final em movimento');
    });

    await check('revisão sinaliza os mesmos quadros reaproveitados em momentos diferentes', () => {
      const { reusedFootage } = require('../../src/core/production/shorts-review-edits');
      const base = { cut: 'qa', type: 'media', mediaKind: 'video', mediaName: 'game.mp4', duration: 3, speed: 1 };
      const cut = { id: 'qa', start: 10 };
      const clips = [
        { ...base, start: 10, inPoint: 36 },
        { ...base, start: 10, inPoint: 36, trackId: 'v2' },
        { ...base, start: 13, inPoint: 39 },
        { ...base, start: 16, inPoint: 36.1 },
        { ...base, start: 19, inPoint: 36, mediaName: 'other.mp4' },
        { ...base, start: 22, inPoint: 36.4, freeze: true }
      ];
      assert.deepEqual(reusedFootage({ clips }, cut), [{ first: 0, repeat: 6 }]);
    });

    depth.presenterDepthService.runWorker = realRun; depth.presenterDepthService.availability = realAvail;
    console.log(`\nverify-highlight-clips: ${passed} verificações ok`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    // a pasta temporária sai no exit (lib/temp-dir), com novas tentativas e aviso se ficar presa
    setTimeout(() => process.exit(process.exitCode || 0), 300);
  }
})();
