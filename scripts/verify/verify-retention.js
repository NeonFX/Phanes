#!/usr/bin/env node
'use strict';
/**
 * Verificação rápida (sem render, sem ffmpeg) da camada de retenção, estrutura e acabamento visual:
 * capítulos/promessas/CTA na fala, auditoria por formato, reenquadramento, roteiro, cena "roadmap",
 * mecanismos puros do kit 3, medição de quadros e exposição no MCP.
 * Dados sintéticos e armazenamento temporário: nada toca projetos reais nem depende das referências.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-retention-'));
// a pasta temporária some também quando a verificação falha (antes só sumia no sucesso e as sobras se acumulavam em %TEMP%); --keep preserva
process.on('exit', () => { if (!process.argv.includes('--keep')) try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '../..');
const req = p => require(path.join(ROOT, p));

let n = 0;
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);

const { retention: R, RETENTION_FORMATS } = req('src/core/direction/retention.js');

/** fala sintética: frases com tempo → palavras */
function speech(lines, { wps = 3.2, gap = 0.15 } = {}) {
  const words = [];
  for (const [at, text] of lines) { let t = at; for (const w of text.split(/\s+/)) { const d = 1 / wps; words.push({ text: w, start: +t.toFixed(3), end: +(t + d * 0.85).toFixed(3) }); t += d; } void gap; }
  return words;
}
const LIST_VIDEO = [
  [0.1, 'Eu já testei mais de 300 anúncios e aprendi o que realmente funciona.'],
  [5, 'Por isso vou mostrar 4 estratégias que mudam o seu resultado.'],
  [9, 'E uma delas eu explico como você aplica de graça depois.'],
  [14, 'A primeira estratégia é variar o criativo toda semana.'],
  [30, 'O primeiro cenário é quando o custo sobe.'], [34, 'O segundo cenário é quando o alcance cai.'],
  [60, 'A segunda estratégia é usar palavras específicas no título.'],
  [110, 'Assete estratégia é testar mais de um formato por campanha.'],
  [160, 'A quarta estratégia é olhar a página depois do clique.'],
  [200, 'E a forma de aplicar de graça é o modelo de planilha com os criativos da semana.'],
  [206, 'Me manda uma mensagem no Instagram que eu envio.']
];

ok('frases: corta em pontuação e em pausa', () => {
  const s = R.sentencesOf(speech([[0, 'Primeira frase aqui.'], [3, 'segunda sem ponto'], [8, 'terceira depois da pausa']]));
  assert.equal(s.length, 3);
  assert.ok(s[1].start >= 3 && s[2].start >= 8);
});

ok('capítulos: série anunciada, ordinal ilegível inferido e enumeração local ignorada', () => {
  const s = R.sentencesOf(speech(LIST_VIDEO));
  const c = R.detectChapters(s, 210);
  assert.equal(c.found, true);
  assert.equal(c.noun, 'estratégia');
  assert.deepEqual(c.chapters.map(x => x.n), [1, 2, 3, 4]);
  assert.equal(c.announced.count, 4);
  assert.equal(c.chapters[2].inferred, true, 'o 3º (ordinal errado na transcrição) é inferido pela posição');
  assert.ok(Math.abs(c.chapters[2].start - 110) < 0.5);
  assert.ok(!c.chapters.some(x => Math.abs(x.start - 34) < 1), '"o segundo cenário" não é capítulo');
  assert.ok(c.chapters[1].title.length > 3);
  // sem série: nada inventado
  assert.equal(R.detectChapters(R.sentencesOf(speech([[0, 'Hoje eu falo de um assunto só.'], [5, 'A primeira coisa é simples.'], [9, 'E é isso.']])), 12).found, false);
});

ok('promessa aberta com pagamento e CTA só em pedido (não em descrição)', () => {
  const s = R.sentencesOf(speech(LIST_VIDEO));
  const loops = R.detectOpenLoops(s);
  assert.equal(loops.length, 1);
  assert.ok(loops[0].paid && loops[0].paid.at >= 199, 'paga na frase que retoma o assunto');
  const ctas = R.detectCtas(s);
  assert.equal(ctas.length, 1);
  assert.ok(ctas[0].at >= 205);
  assert.equal(R.detectCtas(R.sentencesOf(speech([[0, 'Quando alguém clica no anúncio existe uma expectativa.'], [5, 'O custo por clique subiu.']]))).length, 0);
});

/** timeline sintética de apresentador com cortes secos e (opcional) inserts */
function presenterTimeline({ duration = 210, cut = 6, inserts = [], transforms = null } = {}) {
  const clips = [];
  for (let i = 0, t = 0; t < duration; i++, t += cut) clips.push({ id: `b${i}`, trackId: 'v1', type: 'media', mediaName: 'cam.mp4', mediaKind: 'video', start: t, duration: Math.min(cut, duration - t), inPoint: t, transform: transforms ? transforms(i) : { scale: 1, x: 0, y: 0 } });
  inserts.forEach(([a, d], i) => clips.push({ id: `k${i}`, trackId: 'sc1', type: 'composition', compositionId: `c${i}`, start: a, duration: d }));
  return { duration, settings: { width: 1920, height: 1080, fps: 30 }, tracks: [{ id: 'v1', type: 'video', role: 'main' }, { id: 'sc1', type: 'overlay', role: 'scenes' }], clips };
}
const byId = (r, id) => r.checks.find(c => c.id === id);
// o que aparece para quem edita (mensagem do check, base dos alvos, erros) não carrega sintaxe de ferramenta;
// o caminho de ferramenta para o agente vai em agentHint
const TOOL_SYNTAX = /action=|[a-z]+_[a-z_]+/;
const plainChecks = r => r.checks.filter(c => TOOL_SYNTAX.test(c.message)).map(c => `${c.id}: ${c.message}`);

ok('auditoria (vídeo longo cru): aponta gancho fraco, capítulos sem marcador, cortes sem reenquadre e trecho parado', () => {
  const tl = presenterTimeline({ cut: 40, duration: 240 });
  const r = R.analyze({ timeline: tl, words: speech(LIST_VIDEO) });
  assert.equal(r.format, 'longform');
  assert.equal(r.verdict, 'needs-work');
  assert.equal(byId(r, 'HOOK_DENSITY').status, 'warn');
  assert.equal(byId(r, 'CHAPTER_MARKERS').status, 'warn');
  assert.equal(byId(r, 'CHAPTER_MARKERS').unmarked.length, 4);
  assert.equal(byId(r, 'STATIC_BASE').status, 'warn');
  assert.equal(byId(r, 'OPEN_LOOP').status, 'pass');
  assert.equal(byId(r, 'CTA').status, 'pass');
  assert.equal(r.structure.chapters.count, 4);
  assert.ok(r.topFixes.length && r.topFixes.every(f => f.tool), 'cada correção aponta uma tool');
  assert.ok(/não prevê/i.test(r.notJudged));
  assert.ok(byId(r, 'CHAPTER_INFERRED') && /media_correct_transcript/.test(byId(r, 'CHAPTER_INFERRED').agentHint), 'capítulo inferido: correção de ferramenta em agentHint');
  assert.deepEqual(plainChecks(r), [], 'mensagens dos checks sem sintaxe de ferramenta');
});

ok('auditoria (vídeo longo editado): marcadores, inserts no começo e reenquadre passam', () => {
  const chapters = [14, 60, 110, 160];
  const inserts = [[0, 2.5], [5, 4], [10.2, 3], ...chapters.map(c => [c - 0.3, 3.2]), [22, 6], [40, 8], [75, 7], [95, 6], [125, 8], [145, 6], [175, 8], [190, 5]];
  const tl = presenterTimeline({ cut: 5, inserts, transforms: i => i % 2 ? { scale: 1.14, x: 0, y: 0 } : { scale: 1, x: 0, y: 0 } });
  const events = inserts.flatMap(([a, d]) => [{ t: a + 0.1, kind: 'reveal', strength: 0.5, source: 'scene' }, { t: a + d * 0.5, kind: 'card-in', strength: 0.4, source: 'scene' }]);
  const r = R.analyze({ timeline: tl, words: speech(LIST_VIDEO), events });
  assert.equal(byId(r, 'HOOK_FIRST_VISUAL').status, 'pass');
  assert.equal(byId(r, 'HOOK_DENSITY').status, 'pass');
  assert.equal(byId(r, 'CHAPTER_MARKERS').status, 'pass');
  assert.equal(byId(r, 'REFRAME_VARIETY').status, 'pass');
  assert.equal(byId(r, 'STATIC_BASE').status, 'pass');
  assert.equal(byId(r, 'PACE_OPENING').status, 'pass');
  assert.ok(r.measured.reframedCuts > 30 && r.measured.plainJumpCuts === 0);
});

ok('auditoria (anúncio motion): cadência de cenas, beats e cauda muda', () => {
  const words = speech([[0.2, 'Viu esses resultados?'], [2, 'Dá para chegar neles sem editor nenhum.'], [6, 'Você descreve a ideia e o vídeo sai pronto.'], [11, 'Link na bio.']], { wps: 2.4 });
  const scenes = [[0, 1.6], [1.6, 2.4], [4, 2], [6, 2.6], [8.6, 2.4], [11, 2]];
  const tl = { duration: 13, settings: { width: 1920, height: 1080, fps: 30 }, tracks: [{ id: 'ov1', type: 'overlay' }], clips: scenes.map(([a, d], i) => ({ id: `s${i}`, trackId: 'ov1', type: 'composition', compositionId: `c${i}`, start: a, duration: d })) };
  const events = []; for (let t = 0.2; t < 12.8; t += 0.8) events.push({ t: +t.toFixed(2), kind: 'land', strength: 0.5, source: 'composition', origin: 'declared' });
  const good = R.analyze({ timeline: tl, words, events });
  assert.equal(good.format, 'ad');
  assert.equal(byId(good, 'SCENE_CADENCE').status, 'pass');
  assert.equal(byId(good, 'BEAT_DENSITY').status, 'pass');
  assert.equal(byId(good, 'CTA').status, 'pass');
  // uma cena só, sem beats declarados: pede a declaração em vez de inventar um veredito
  const flat = R.analyze({ timeline: { ...tl, duration: 20, clips: [{ id: 'one', trackId: 'ov1', type: 'composition', compositionId: 'c', start: 0, duration: 14 }] }, words, events: [{ t: 0.05, kind: 'reveal', source: 'composition' }] });
  assert.equal(byId(flat, 'SCENE_CADENCE').status, 'info');
  assert.ok(!TOOL_SYNTAX.test(byId(flat, 'SCENE_CADENCE').message) && /creative_composition action=events/.test(byId(flat, 'SCENE_CADENCE').agentHint), 'cena única: texto simples, caminho de ferramenta em agentHint');
  assert.deepEqual([...plainChecks(good), ...plainChecks(flat)], []);
  assert.equal(byId(flat, 'DEAD_TAIL').status, 'warn', '20 s de peça com fala até ~12 s');
});

ok('formato: inferência e alvos coerentes', () => {
  assert.equal(R.inferFormat(presenterTimeline({ duration: 600 })), 'longform');
  assert.equal(R.inferFormat(presenterTimeline({ duration: 45 })), 'short');
  assert.equal(R.inferFormat({ duration: 30, settings: {}, tracks: [], clips: [{ id: 'k', trackId: 'ov1', compositionId: 'c', type: 'composition', start: 0, duration: 28 }] }), 'ad');
  for (const f of ['longform', 'short', 'ad']) { const T = RETENTION_FORMATS[f]; assert.ok(T.hook.minEvents >= 3 && T.pace.openingPerMin >= T.pace.bodyPerMin && T.speech.wpm[0] < T.speech.wpm[1], f); }
  assert.throws(() => R.analyze({ timeline: { duration: 0, clips: [] } }), /vazia/);
});

ok('roteiro: estrutura por formato com orçamento de palavras', () => {
  const ad = R.blueprint({ format: 'ad', duration: 30 });
  assert.deepEqual(ad.beats.map(b => b.id).slice(0, 3), ['hook', 'stakes', 'objection']);
  assert.equal(ad.beats[ad.beats.length - 1].id, 'cta');
  assert.ok(ad.beats[0].end <= 2.5 && ad.beats.every(b => b.say && b.show && b.words >= 1));
  assert.ok(Math.abs(ad.totalWords - 70) <= 5, '~140 palavras/min');
  const long = R.blueprint({ format: 'longform', duration: 600, chapters: 5 });
  assert.equal(long.beats.filter(b => /^chapter-/.test(b.id)).length, 5);
  assert.ok(long.beats.find(b => b.id === 'roadmap') && long.beats.find(b => b.id === 'open-loop'));
  assert.equal(R.blueprint({ format: 'reels' }).format, 'short');
  assert.throws(() => R.blueprint({ format: 'opera' }), /format/);
});

ok('checagem de roteiro: saudação, tamanho, CTA e cues por frase', () => {
  const weak = R.scriptCheck({ format: 'ad', duration: 15, text: 'Olá pessoal, tudo bem? Hoje eu quero falar sobre uma ferramenta que pode ajudar bastante no trabalho de quem edita vídeo todos os dias da semana sem parar. Ela é muito boa.' });
  assert.equal(weak.verdict, 'revise');
  const codes = weak.issues.map(i => i.code);
  assert.ok(codes.includes('WEAK_OPENER') && codes.includes('NO_CTA'));
  const good = R.scriptCheck({ format: 'ad', duration: 12, text: 'Quanto tempo você perde editando? Em média, 6 horas por vídeo. Aqui você descreve a ideia. E o vídeo sai pronto. Link na bio.' });
  assert.equal(good.verdict, 'ready', JSON.stringify(good.issues));
  assert.equal(good.cues.length, 5);
  assert.equal(good.cues[1].accent, '6');
  assert.ok(good.cues.every((c, i, a) => !i || c.start > a[i - 1].start));
  const timed = R.scriptCheck({ format: 'ad', words: speech([[0.2, 'Quanto tempo você perde?'], [2, 'Link na bio.']]) });
  assert.equal(timed.timed, true);
  assert.ok(Math.abs(timed.cues[1].start - 2) < 0.01, 'tempos reais da fala');
});

ok('modelo de atenção: reenquadre por transform, punch-in com hold e corte seco contado à parte', () => {
  const tl = presenterTimeline({ duration: 24, cut: 6, transforms: i => (i === 1 ? { scale: 1.15, x: 0, y: 0 } : { scale: 1, x: 0, y: 0 }) });
  tl.clips[3].keyframes = { scale: [{ t: 0, v: 1, e: 'hold' }, { t: 2, v: 1.18, e: 'hold' }, { t: 5, v: 1, e: 'hold' }] };
  const m = R.attentionModel(tl);
  assert.equal(m.cuts, 3);
  assert.equal(m.reframes, 2, 'b0→b1 e b1→b2 mudam a escala');
  assert.equal(m.jumpCuts.length, 1);
  assert.ok(m.events.some(e => e.type === 'reframe' && Math.abs(e.t - 20) < 0.01), 'punch-in dentro do clipe conta como mudança');
});

const { narrativeScenes: N } = req('src/core/creative/narrative-scenes.js');
ok('cena roadmap: mapa (intro) e marcador (current) em 16:9 e 9:16, sem estouro nem item fora do quadro', () => {
  const { storage } = req('src/core/storage.js');
  const { artDirection, ART_SYSTEMS } = req('src/core/direction/art-direction.js');
  assert.ok(N.KINDS.includes('roadmap'));
  for (const format of ['16:9', '9:16']) {
    const p = storage.createProject({ name: `roadmap ${format}`, format });
    const art = artDirection.build(p.id, Object.keys(ART_SYSTEMS)[0]);
    for (const count of [3, 8, 12]) {
      const items = Array.from({ length: count }, (_, i) => ({ n: i + 1, label: ['Volume de criativos', 'Palavras específicas', 'Vários formatos'][i % 3], at: 0.6 + i * 0.3 }));
      const intro = N.layout({ kind: 'roadmap', duration: 6.5, heading: `${count} estratégias`, items, current: null }, art);
      assert.equal(intro.report.outOfFrame.length, 0, `${format} intro ${count}`);
      assert.equal(intro.report.textOverflow.length, 0);
      assert.equal(intro.plan.elements.filter(e => e.type === 'card').length, count);
      const mark = N.layout({ kind: 'roadmap', duration: 3.2, eyebrow: `Estratégia 2 de ${count}`, items, current: 2, focusAt: 0.6 }, art);
      assert.equal(mark.report.outOfFrame.length, 0, `${format} marcador ${count}`);
      const cards = mark.plan.elements.filter(e => e.type === 'card');
      assert.ok(cards[0].events.some(e => e.action === 'dim') && cards[1].events.some(e => e.action === 'active') && !cards[2].events.some(e => e.action === 'active' || e.action === 'dim'));
      assert.ok(mark.report.camera.zoomRange[1] > mark.report.camera.zoomRange[0], 'a câmera vai até o capítulo atual');
    }
  }
  assert.throws(() => N.layout({ kind: 'roadmap', items: [] }, {}), /sem itens/);
});

ok('diretor editorial: capítulos viram mapa + marcadores e as cenas que colidem cedem o lugar', () => {
  const { editorialDirector: ED } = req('src/core/direction/editorial-director.js');
  const sents = R.sentencesOf(speech(LIST_VIDEO)), ch = R.detectChapters(sents, 210);
  const an = { total: 210, sentences: sents, blocks: [], chapters: { noun: ch.noun, announced: ch.announced, items: ch.chapters } };
  const scenes = [{ id: 's1', decision: 'scene', kind: 'statement', blockType: 'hook', start: 0, end: 4.5, content: { kind: 'statement' } }, { id: 's2', decision: 'scene', kind: 'list', blockType: 'list', start: 59.5, end: 70, content: { kind: 'list', items: [] } }];
  ED.chapterScenes(an, scenes);
  const maps = scenes.filter(s => s.kind === 'roadmap');
  assert.equal(maps.length, 5, '1 mapa de abertura + 4 marcadores');
  assert.equal(maps[0].content.current, null);
  assert.deepEqual(maps.slice(1).map(s => s.content.current), [1, 2, 3, 4]);
  assert.ok(maps.every(s => s.blockType === 'chapter' && s.end - s.start >= 2.4));
  assert.match(maps[2].content.eyebrow, /2 de 4/);
  const list = scenes.find(s => s.blockType === 'list');
  assert.ok(list.start >= maps[2].end - 1e-6, 'a lista começa depois do marcador do capítulo 2');
  assert.deepEqual(scenes.map(s => s.id), scenes.map((_, i) => `s${i + 1}`));
});

const { visualCraft: V, CRAFT_FRAME } = req('src/core/review/visual-craft.js');
ok('acabamento visual: ocupação, escala, quadros parados e disciplina de cor em quadros sintéticos', () => {
  const { W, H } = CRAFT_FRAME, size = W * H * 3;
  const frame = (boxes, bg = [16, 18, 24]) => { const b = Buffer.alloc(size); for (let i = 0; i < size; i += 3) { b[i] = bg[0]; b[i + 1] = bg[1]; b[i + 2] = bg[2]; } for (const [x, y, w, h, c] of boxes) for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) { const i = (yy * W + xx) * 3; b[i] = c[0]; b[i + 1] = c[1]; b[i + 2] = c[2]; } return b; };
  const white = [240, 240, 240];
  // bloco grande que se move: dentro da faixa
  const moving = Buffer.concat(Array.from({ length: 18 }, (_, f) => frame([[10 + f * 2, 10, 40, 34, white]])));
  const a = V.assess(V.measureFrames(moving));
  assert.equal(a.verdict, 'in-range', JSON.stringify(a.checks.filter(c => c.status === 'warn')));
  assert.ok(a.measured.occupancy.median > 0.2 && a.measured.heroHeight.max > 0.55 && a.measured.longestStill === 0);
  // texto pequeno parado, começando em quadro vazio, com três cores disputando
  const weak = Buffer.concat([...Array.from({ length: 6 }, () => frame([])), ...Array.from({ length: 24 }, () => frame([[18, 22, 14, 8, [230, 40, 40]], [40, 22, 14, 8, [40, 200, 60]], [62, 22, 14, 8, [50, 80, 240]]]))]);
  const w = V.assess(V.measureFrames(weak));
  const st = id => w.checks.find(c => c.id === id).status;
  assert.equal(w.verdict, 'look-again');
  assert.equal(st('FRAME_OCCUPANCY'), 'warn');
  assert.equal(st('HERO_SCALE'), 'warn');
  assert.equal(st('NO_FROZEN_FRAMES'), 'warn');
  assert.equal(st('FIRST_FRAME'), 'warn');
  assert.equal(st('ACCENT_DISCIPLINE'), 'warn');
  assert.ok(w.checks.filter(c => c.status === 'warn').every(c => c.fix));
});

ok('MCP: tool retention exposta, ações de edição protegidas, guia e catálogo atualizados', async () => {
  const { TOOL_DEFINITIONS } = req('src/mcp/schemas/index.js');
  const { DEPTH_EDIT_ACTIONS } = req('src/mcp/schemas/depth.js');
  const { executeDepthTool, depthActionScope } = req('src/mcp/tools/depth.js');
  const def = TOOL_DEFINITIONS.find(t => t.name === 'retention');
  assert.deepEqual(def.inputSchema.properties.action.enum, ['audit', 'reframe', 'blueprint', 'script-check', 'visual', 'targets', 'emphasis', 'hook']);
  assert.deepEqual(DEPTH_EDIT_ACTIONS.retention, ['reframe']);
  assert.equal(depthActionScope('retention', 'audit'), 'read');
  assert.equal(depthActionScope('retention', 'reframe'), 'edit');
  assert.equal(depthActionScope('retention', 'emphasis'), 'read');
  assert.equal(depthActionScope('retention', 'hook'), 'read');
  const bp = await executeDepthTool('retention', { action: 'blueprint', format: 'short', duration: 40 });
  assert.equal(bp.format, 'short');
  const tg = await executeDepthTool('retention', { action: 'targets' });
  assert.ok(tg.formats.ad && tg.reference.longform && tg.visual.reference.occupancy);
  const sc = await executeDepthTool('retention', { action: 'script-check', format: 'ad', text: 'Quanto custa um vídeo? Menos de 5 minutos. Link na bio.' });
  assert.equal(sc.sentences, 3);
  await assert.rejects(() => executeDepthTool('retention', { action: 'audit' }), e => e.code === 'PROJECT_REQUIRED' && !/projectId/.test(e.message) && /projectId/.test(e.agentHint));
  // pelo protocolo MCP o agente recebe a mensagem simples e o agentHint no mesmo erro
  {
    const { createMcpServerInstance } = req('src/mcp/server.js');
    const { InMemoryTransport } = require(path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/inMemory.js'));
    const { Client } = require(path.join(ROOT, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js'));
    const [ct, st] = InMemoryTransport.createLinkedPair(), srv = createMcpServerInstance({ transport: 'test', clientName: 'verify-retention' });
    const client = new Client({ name: 'verify-retention', version: '1.0.0' });
    await srv.connect(st); await client.connect(ct);
    try {
      const res = await client.callTool({ name: 'retention', arguments: { action: 'audit' } });
      const body = JSON.parse(res.content[0].text);
      assert.equal(res.isError, true); assert.equal(body.code, 'PROJECT_REQUIRED');
      assert.ok(!/projectId/.test(body.message) && /retention action=audit exige projectId/.test(body.agentHint), JSON.stringify(body));
    } finally { await client.close(); await srv.close(); }
  }
  await assert.rejects(() => executeDepthTool('retention', { action: 'script-check' }), /text/);
  const guide = req('src/mcp/guide.js');
  assert.match(guide.SERVER_INSTRUCTIONS, /retention audit/);
  assert.match(guide.TIER_S_GUIDE, /Cenas prontas são o piso/);
  assert.match(guide.TIER_S_GUIDE, /roadmap/);
  assert.match(guide.TIER_S_GUIDE, /captionLine/);
  assert.ok(guide.SERVER_INSTRUCTIONS.length < 6000, 'instruções continuam curtas');
  const { techniques } = req('src/core/creative/technique-catalog.js');
  const all = techniques({ limit: 40 });
  for (const id of ['typography.caption-line', 'real-media.device-frame', 'motion.shutter-blur']) assert.ok(JSON.stringify(all).includes(id), id);
  const ed = TOOL_DEFINITIONS.find(t => t.name === 'editorial_director');
  assert.match(ed.description, /roadmap/);
});

ok('palco 3D: tela viva e aparelho exportados, técnica no catálogo e no guia', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/assets/creative-runtime/stage-kit.js'), 'utf8');
  for (const name of ['liveScreen', 'phone', 'createStage', 'cameraRig', 'enter']) assert.ok(src.includes(`export function ${name}(`), name);
  assert.ok(/toneMapped: false/.test(src), 'a tela não passa pelo tone mapping (cor exata)');
  const T = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/assets/creative-runtime/techniques.json'), 'utf8')).techniques;
  const t = T.find(x => x.id === 'real-media.live-screen-3d');
  assert.ok(t && t.requires.includes('creative/stage') && /liveScreen/.test(t.example));
  assert.ok(req('src/mcp/guide.js').TIER_S_GUIDE.includes('liveScreen'));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts/fixtures/stage3d-showcase.html')));
});

ok('biblioteca visual CC0: catálogo íntegro, licenças presentes, busca pelo MCP e exports do palco', () => {
  const dir = path.join(ROOT, 'src/assets/visual-library'), cat = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'));
  assert.ok(cat.items.length >= 600 && cat.packs.length >= 9);
  for (const p of cat.packs) { assert.equal(p.license, 'CC0-1.0'); assert.ok(/CC0|Creative Commons Zero/i.test(fs.readFileSync(path.join(dir, p.licenseFile), 'utf8')), p.id); assert.ok(/^https:\/\/(kenney\.nl|polyhaven\.com)\//.test(p.source), p.source); for (const s of p.sheets) assert.ok(fs.existsSync(path.join(dir, s)), s); }
  const ids = new Set();
  for (const i of cat.items) { assert.ok(!ids.has(i.id), i.id); ids.add(i.id); assert.equal(i.license, 'CC0-1.0'); assert.ok(/\.(glb|png|hdr)$/.test(i.file) && fs.statSync(path.join(dir, i.file)).size === i.bytes, i.file); }
  // nenhum arquivo fora dos tipos de dados esperados
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(dir)) assert.ok(/\.(glb|png|hdr|jpg|json|txt)$/i.test(f), f);
  const chars = cat.items.filter(i => i.kind === 'character');
  assert.ok(chars.length >= 20 && chars.every(c => c.animations.includes('walk') && c.animations.includes('idle')));
  const rc = req('src/core/creative/resource-catalog.js');
  const r = rc.searchResources({ kind: 'visual-asset', query: 'laptop' });
  assert.equal(r.items[0].id, 'kenney-furniture-kit/laptop'); assert.ok(/loadModel\(/.test(r.items[0].parameters.use));
  assert.equal(rc.searchResources({ kind: 'visual-asset', category: 'hdri' }).total, 2);
  assert.ok(rc.searchResources({ kind: 'visual-asset', query: 'entrega' }).total > 10, 'tema do pacote em português casa');
  const src = fs.readFileSync(path.join(ROOT, 'src/assets/creative-runtime/stage-kit.js'), 'utf8');
  for (const name of ['loadModel', 'environment', 'post']) assert.ok(src.includes(`export async function ${name}(`), name);
  assert.ok(src.includes('export const libraryUrl'));
  // sandbox: addons do Three.js e biblioteca servidos; rede externa continua fechada
  const worker = fs.readFileSync(path.join(ROOT, 'src/core/creative/creative-render-worker.js'), 'utf8');
  assert.ok(worker.includes("'runtime/three-addons/'") && worker.includes("'library/'"));
  assert.ok(/connect-src data: blob: \$\{host\}\/assets\/ \$\{host\}\/library\/;/.test(worker) && !/connect-src[^;]*https?:\/\/(?!127)/.test(worker));
  assert.ok(fs.readFileSync(path.join(ROOT, 'src/core/creative/creative-source.js'), 'utf8').includes("'three/addons/'"));
  const T = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/assets/creative-runtime/techniques.json'), 'utf8')).techniques.map(t => t.id);
  for (const id of ['3d.library-models', '3d.animated-characters', 'look.environment-lighting', 'workflow.look-loop']) assert.ok(T.includes(id), id);
});

ok('look: ação exposta no MCP e guia orienta a iterar olhando', () => {
  const { CREATIVE_TOOL_DEFINITIONS } = req('src/mcp/schemas/creative.js');
  const comp = CREATIVE_TOOL_DEFINITIONS.find(t => t.name === 'creative_composition');
  assert.ok(comp.inputSchema.properties.action.enum.includes('look'));
  for (const p of ['times', 'at', 'span', 'count']) assert.ok(comp.inputSchema.properties[p], p);
  assert.ok(/visual-asset/.test(CREATIVE_TOOL_DEFINITIONS.find(t => t.name === 'creative_catalog').description));
  const g = req('src/mcp/guide.js');
  assert.ok(g.SERVER_INSTRUCTIONS.includes('action=look') && g.SERVER_INSTRUCTIONS.length < 4500);
  assert.ok(g.TIER_S_GUIDE.includes('loadModel') && g.TIER_S_GUIDE.includes('action=look') && g.TIER_S_GUIDE.includes('visual-asset'));
  assert.equal(typeof req('src/core/creative/creative-engine.js').creativeEngine.look, 'function');
});

ok('kit 3: mecanismos puros (frases, cursor, tremor, squash, passo) e exports', async () => {
  globalThis.window = globalThis.window || {}; globalThis.document = globalThis.document || {};
  const kit = await import(require('node:url').pathToFileURL(path.join(ROOT, 'src/assets/creative-runtime/creative-kit.js')).href);
  for (const f of ['phrases', 'captionLine', 'cursorTrack', 'drawCursor', 'burst', 'deviceFrame', 'drawCover', 'highlight', 'spotlight', 'rollDigits', 'stepAt', 'shake', 'squash', 'sheen', 'softShadow', 'shutter']) assert.equal(typeof kit[f], 'function', f);
  const words = 'Esse número entrou sozinho. Sem abrir nenhum painel. Olha a linha que mudou tudo.'.split(' ').map((w, i) => ({ text: w, start: i * 0.3, end: i * 0.3 + 0.25 }));
  const ph = kit.phrases(words);
  assert.deepEqual(ph.map(p => p.text), ['Esse número entrou sozinho.', 'Sem abrir nenhum painel.', 'Olha a linha que mudou tudo.'], 'sem palavra órfã no fim da frase');
  assert.ok(ph.every(p => p.start === p.words[0].start));
  const before = kit.cursorTrack([{ t: 1, x: 0, y: 0 }, { t: 2, x: 100, y: 50, click: true }], 1.2);
  const after = kit.cursorTrack([{ t: 1, x: 0, y: 0 }, { t: 2, x: 100, y: 50, click: true }], 2.1);
  assert.ok(before.x === 0 && before.clicks.length === 0, 'só viaja nos instantes finais');
  assert.ok(after.x === 100 && after.y === 50 && after.press > 0.5 && after.clicks.length === 1);
  assert.deepEqual(kit.shake(0.5, 1), [0, 0, 0]);
  assert.ok(Math.abs(kit.shake(1.05, 1)[0]) > 0 && kit.shake(2, 1)[0] === 0, 'decai e termina');
  const [sx, sy] = kit.squash(1.02, 1); assert.ok(Math.abs(sx * sy - 1) < 1e-9, 'volume preservado');
  assert.deepEqual(kit.stepAt([1, 2, 3], 0.5), { index: -1, k: 0 });
  assert.equal(kit.stepAt([1, 2, 3], 2.5).index, 1);
  const html = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/kit3-showcase.html'), 'utf8');
  assert.match(html, /from 'creative\/kit'/);
});

ok('kit 4: néon, traço à mão, ramos, roda, painel em perspectiva e foco — exports, geometria pura e catálogo', async () => {
  globalThis.window = globalThis.window || {}; globalThis.document = globalThis.document || {};
  const kit = await import(require('node:url').pathToFileURL(path.join(ROOT, 'src/assets/creative-runtime/creative-kit.js')).href);
  for (const f of ['neon', 'mixColor', 'withAlpha', 'sparkle', 'sparkles', 'dust', 'gridBackdrop', 'scribble', 'branchPoints', 'arcPoints', 'typed', 'wheel', 'plane3d', 'tiltQuad', 'focusBand']) assert.equal(typeof kit[f], 'function', f);
  assert.equal(kit.mixColor('#ff0000', '#ffffff', 0.5), 'rgba(255,128,128,1.000)');
  assert.equal(kit.mixColor('rgba(0,0,0,.5)', '#fff', 0), 'rgba(0,0,0,0.500)');
  // traço à mão: determinístico por seed, muda com o seed, passa do início (volta de caneta) e contém a caixa
  const box = [100, 100, 400, 80], e1 = kit.scribble('ellipse', box, { seed: 2 }), e2 = kit.scribble('ellipse', box, { seed: 2 }), e3 = kit.scribble('ellipse', box, { seed: 9 });
  assert.deepEqual(e1, e2); assert.notDeepEqual(e1, e3);
  const xs = e1.map(p => p[0]), ys = e1.map(p => p[1]);
  assert.ok(Math.min(...xs) < 100 && Math.max(...xs) > 500 && Math.min(...ys) < 100 && Math.max(...ys) > 180, 'a elipse envolve a caixa');
  assert.equal(kit.scribble('cross', box).length, 2, 'cross = duas polilinhas');
  assert.ok(kit.scribble('underline', box).every(p => p[1] > 180), 'sublinhado fica abaixo do texto');
  // ramo: começa na origem, termina exatamente no rótulo e chega reto
  const br = kit.branchPoints([0, 0], [600, 240], { flat: .3 });
  assert.deepEqual(br[0], [0, 0]); assert.deepEqual(br[br.length - 1], [600, 240]);
  assert.ok(Math.abs(br[br.length - 2][1] - 240) < 1e-6, 'trecho final horizontal');
  const arc = kit.arcPoints(0, 0, 100, 0, 90, 8);
  assert.ok(Math.abs(arc[0][0]) < 1e-9 && Math.abs(arc[0][1] + 100) < 1e-9 && Math.abs(arc[8][0] - 100) < 1e-9, '0° = topo, sentido horário');
  assert.deepEqual(kit.typed('abc', 0.1, 0, { cps: 24 }), { text: 'ab', done: 2 / 3, caret: true });
  assert.equal(kit.typed('abc', -1, 0).text, '');
  // roda: foco nítido e inteiro, vizinhos esmaecem, longe some
  const wh = kit.wheel(8, 3);
  assert.ok(wh[3].opacity === 1 && wh[3].blur === 0 && wh[3].y === 0 && wh[3].scale === 1);
  assert.ok(wh[4].opacity < 1 && wh[4].opacity > wh[5].opacity && wh[5].blur > wh[4].blur && wh[7].opacity === 0);
  // painel: sem rotação é o retângulo; anchor leva o ponto do painel ao centro pedido; rx afasta o topo
  const flat = kit.tiltQuad([960, 540], 800, 400);
  assert.deepEqual(flat.quad.map(p => p.map(Math.round)), [[560, 340], [1360, 340], [1360, 740], [560, 740]]);
  const tl = kit.tiltQuad([960, 540], 800, 400, { rx: 40, ry: -20, anchor: [0.25, 0.25] });
  const [ax, ay, az] = tl.at(0.25, 0.25); assert.ok(Math.abs(ax - 960) < 1e-6 && Math.abs(ay - 540) < 1e-6 && Math.abs(az) < 1e-6);
  const tilted = kit.tiltQuad([960, 540], 800, 400, { rx: 50 });
  assert.ok(tilted.depth[0] !== tilted.depth[3] && (tilted.quad[1][0] - tilted.quad[0][0]) !== (tilted.quad[2][0] - tilted.quad[3][0]), 'perspectiva: borda de cima e de baixo com larguras diferentes');
  const { techniques } = req('src/core/creative/technique-catalog.js');
  const ids = 'look.neon,typography.hot-words,reveal.hand-drawn-mark,composition.branch-diagram,typography.wheel-list,space.perspective-panel,look.selective-focus,transition.rack-focus,look.dark-stage,typography.typed-line,real-media.presenter-keyword';
  const found = techniques({ techniqueId: ids }).techniques;
  assert.equal(found.length, ids.split(',').length);
  const all = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'src/assets/creative-runtime/techniques.json'), 'utf8')).techniques.map(t => t.id));
  for (const t of found) { assert.ok(t.example && t.what && t.when && t.limits, t.id); for (const c of t.combines) assert.ok(all.has(c), `${t.id} combina com técnica inexistente: ${c}`); }
  assert.ok(techniques({ query: 'néon' }).techniques.some(t => t.id === 'look.neon'));
  const g = req('src/mcp/guide.js');
  assert.ok(g.TIER_S_GUIDE.includes('plane3d') && g.TIER_S_GUIDE.includes('effect=keyword'));
  const html = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/kit4-showcase.html'), 'utf8');
  for (const f of ['plane3d', 'tiltQuad', 'focusBand', 'scribble', 'branchPoints', 'wheel', 'neon', 'typed']) assert.ok(html.includes(f), f);
});

ok('apresentador: efeito keyword sem recorte, fundo de destaque (backdrop) e modo cinético heat', () => {
  const compositor = req('src/engine/compositor.js');
  assert.ok(compositor.KINETIC_MODES.includes('heat'));
  const { PRESENTER_EFFECTS } = req('src/core/creative/presenter-fx.js');
  assert.equal(PRESENTER_EFFECTS.keyword.depth, false, 'keyword não pede segmentação');
  const { DEPTH_TOOL_DEFINITIONS } = req('src/mcp/schemas/depth.js');
  const fx = DEPTH_TOOL_DEFINITIONS.find(t => t.name === 'presenter_fx');
  assert.ok(fx.inputSchema.properties.effect.enum.includes('keyword') && /keyword NÃO usa recorte/.test(fx.description));
  const { storage } = req('src/core/storage.js'); const { timelineEngine: te } = req('src/core/timeline/timeline-engine.js');
  const p = storage.createProject({ name: 'backdrop' });
  te.applyOperations(p.id, [{ type: 'addText', clipId: 'kw', text: 'custo menor', start: 0, duration: 2, words: [{ w: 'custo', t: 0, d: .3 }, { w: 'menor', t: .4, d: .3 }], style: { kinetic: { mode: 'heat', activeColor: '#ffb020', cool: .5 } }, backdrop: { dim: 2, blur: .5, glow: '#ffb020', tint: 'nope', fadeOut: 0 } }], { client: 'qa' });
  let c = te.getTimeline(p.id).clips.find(x => x.id === 'kw');
  assert.deepEqual(c.backdrop, { dim: 1, blur: 0.5, desaturate: 0.3, fadeIn: 0.3, fadeOut: 0, glow: '#ffb020' }, 'normalizado: limites, cor inválida descartada');
  assert.equal(c.style.kinetic.mode, 'heat'); assert.equal(c.style.kinetic.cool, 0.5);
  te.applyOperations(p.id, [{ type: 'setClip', clipId: 'kw', props: { backdrop: null } }], { client: 'qa' });
  c = te.getTimeline(p.id).clips.find(x => x.id === 'kw');
  assert.equal(c.backdrop, undefined, 'null remove');
});

ok('gêneros × níveis: catálogo íntegro, perfis resolvidos, roteiro por gênero e sugestão pelo pedido/material', () => {
  const G = req('src/core/direction/edit-genres.js');
  assert.equal(G.GENRE_IDS.length, 17); assert.deepEqual(G.LEVEL_IDS, ['clean', 'polished', 'produced', 'showcase']);
  const { DEPTH_TOOL_DEFINITIONS } = req('src/mcp/schemas/depth.js');
  const brief = DEPTH_TOOL_DEFINITIONS.find(t => t.name === 'edit_brief');
  assert.deepEqual(brief.inputSchema.properties.genre.enum, G.GENRE_IDS, 'o enum do MCP acompanha o catálogo');
  const KNOWN = new Set(['HOOK_SPEECH_START', 'HOOK_OPENER', 'HOOK_PROMISE', 'HOOK_FIRST_VISUAL', 'HOOK_DENSITY', 'HOOK_ON_SCREEN', 'CHAPTER_MARKERS', 'CHAPTER_MAP', 'CHAPTER_COUNT', 'CHAPTER_INFERRED', 'OPEN_LOOP_UNPAID', 'OPEN_LOOP', 'CTA', 'CTA_EARLY', 'CTA_SHORT', 'DEAD_TAIL', 'PACE_OPENING', 'PACE_BODY', 'PACE_FRONT_LOAD', 'STATIC_BASE', 'BASE_RUN', 'INSERT_SHARE', 'INSERT_LONG', 'INSERT_STILL', 'REFRAME_VARIETY', 'SCENE_CADENCE', 'BEAT_DENSITY', 'WORD_SYNC', 'SPEECH_PACE', 'DEAD_AIR', 'BEAT_SYNC', 'SHOT_LENGTH', 'SHOT_VARIETY', 'FOCUS_ZOOM', 'SPEAKER_ID']);
  for (const id of G.GENRE_IDS) {
    const g = G.GENRES[id], d = G.describe(id);
    assert.ok(g.staysFor.length > 40 && g.when && g.words.length, `${id}: mecanismo de retenção e quando usar`);
    assert.ok(g.moves.length >= 3 && g.avoid.length >= 3 && g.approaches.length === 3, `${id}: movimentos, o que evitar e três abordagens`);
    for (const c of [...g.skip, ...g.soften]) assert.ok(KNOWN.has(c), `${id}: checagem desconhecida ${c}`);
    assert.ok(RETENTION_FORMATS[g.base], `${id}: formato-base`);
    assert.ok(d.path.length >= 4 && d.path.every(s => s.do && s.level), `${id}: caminho de ferramentas`);
    const bp = R.blueprint({ genre: id });
    assert.ok(bp.beats.length >= 3 && bp.genre === id && bp.staysFor === g.staysFor, `${id}: estrutura`);
    assert.ok(bp.beats.every((b, i) => b.seconds > 0 && (!G.BEATS[id] || !i || b.start >= bp.beats[i - 1].start)), `${id}: beats em ordem`);
    for (const lv of G.LEVEL_IDS) { const p = R.profileOf(id, lv); assert.ok(p.targets.hook && p.targets.pace && p.sound.mode, `${id}/${lv}: perfil completo`); }
  }
  for (const lv of G.LEVEL_IDS) for (const c of [...G.LEVELS[lv].skip, ...G.LEVELS[lv].soften]) assert.ok(KNOWN.has(c), `nível ${lv}: checagem desconhecida ${c}`);
  // níveis: a profundidade muda a exigência, não o gênero
  const clean = R.profileOf('explainer', 'clean'), full = R.profileOf('explainer', 'produced'), pol = R.profileOf('explainer', 'polished');
  assert.ok(clean.skip.PACE_BODY && clean.skip.STATIC_BASE && !full.skip.PACE_BODY);
  assert.ok(pol.targets.pace.bodyPerMin < full.targets.pace.bodyPerMin && pol.targets.pace.maxStaticBase > full.targets.pace.maxStaticBase, 'acabado pede menos densidade que produzido');
  assert.equal(clean.sound.music, 'optional'); assert.equal(full.sound.music, 'required'); assert.equal(full.sound.sfx, 'required');
  assert.equal(R.profileOf('montage', 'clean').sound.music, 'required', 'música conduz a montagem em qualquer nível');
  assert.equal(R.profileOf('podcast', 'showcase').sound.sfx, 'optional', 'conversa não ganha efeito por beat nem no nível máximo');
  const raised = G.resolve({ genre: 'motion-ad', level: 'clean' });
  assert.equal(raised.level, 'produced'); assert.match(raised.raised, /começa no nível/);
  assert.equal(G.genreKey('screencast'), 'tutorial'); assert.equal(G.levelKey('simples'), 'clean'); assert.equal(G.genreKey('nada'), null);
  // sugestão: o pedido manda; o material desempata
  const s1 = G.suggest({ request: 'corta esse podcast pra mim, coisa simples', duration: 3000, speechCoverage: 0.9, speakers: 2, videoFiles: 1 });
  assert.equal(s1.candidates[0].genre, 'podcast'); assert.equal(s1.level, 'clean');
  assert.equal(G.suggest({ hasBaseVideo: false, videoFiles: 0, duration: 30, synthetic: true }).candidates[0].genre, 'motion-ad');
  assert.equal(G.suggest({ screenLike: true, speechCoverage: 0.7, duration: 500, videoFiles: 1 }).candidates[0].genre, 'tutorial');
  assert.equal(G.suggest({ speechCoverage: 0.04, duration: 80, videoFiles: 9 }).candidates[0].genre, 'montage');
  assert.equal(G.suggest({ request: 'quero um trailer impressionante do curso' }).level, 'showcase');
  assert.equal(G.suggest({}).candidates.length, 0);
  // roteiro: gênero sem fala não tem orçamento de palavras e ganha contagem de planos
  const m = R.blueprint({ genre: 'montage', duration: 40 });
  assert.equal(m.totalWords, 0); assert.ok(m.beats.every(b => b.shots >= 1)); assert.match(m.next, /montage action=build/);
  const sc = R.scriptCheck({ text: 'Olá pessoal, hoje a aula é sobre juros compostos. Vamos entender a fórmula com um exemplo.', genre: 'course-lesson' });
  assert.ok(!sc.issues.some(i => i.code === 'WEAK_OPENER'), 'aula pode abrir com saudação');
  assert.ok(R.scriptCheck({ text: 'Olá pessoal, hoje eu vou falar de juros. Compre agora.', format: 'short' }).issues.some(i => i.code === 'WEAK_OPENER'));
});

ok('auditoria por gênero: a mesma timeline muda de veredito conforme a régua; checagens próprias (batida, planos, zoom, identificação)', () => {
  const words = []; let t = 0.4;
  while (t < 590) { for (let k = 0; k < 30 && t < 590; k++) { words.push({ text: k === 29 ? 'fim.' : 'palavra', start: +t.toFixed(2), end: +(t + 0.3).toFixed(2) }); t += 0.38; } t += 1.2; }
  words[1].text = 'você';
  const base = { settings: { width: 1920, height: 1080 }, tracks: [{ id: 'v1', type: 'video', role: 'main' }, { id: 'ov1', type: 'overlay' }, { id: 'a2', type: 'audio' }], markers: [] };
  const talk = { ...base, duration: 592, clips: [{ id: 'c1', trackId: 'v1', type: 'media', mediaName: 'conversa.mp4', mediaKind: 'video', start: 0, duration: 592, inPoint: 0 }] };
  const st = (r, id) => r.checks.find(c => c.id === id)?.status;
  const raw = R.analyze({ timeline: talk, words });
  assert.equal(st(raw, 'DEAD_AIR'), 'warn'); assert.equal(st(raw, 'STATIC_BASE'), 'warn'); assert.ok(raw.summary.warn >= 5);
  const pod = R.analyze({ timeline: talk, words, genre: 'podcast', level: 'clean' });
  assert.equal(pod.genre, 'podcast'); assert.equal(pod.level, 'clean'); assert.equal(pod.verdict, 'ready', 'conversa em corte limpo não é reprovada por não ter inserts');
  assert.equal(st(pod, 'DEAD_AIR'), 'pass', 'pausa de 1,2 s é respiração de conversa'); assert.equal(st(pod, 'STATIC_BASE'), 'na'); assert.equal(st(pod, 'INSERT_SHARE'), 'na');
  assert.ok(pod.checks.filter(c => c.status === 'na').every(c => /^\(/.test(c.message) && !c.fix), 'o que não se aplica diz por quê e não sugere correção');
  assert.ok(pod.checks.every(c => !/refer[êe]ncia/i.test(c.message)), 'gênero sem peça medida não cita a referência');
  assert.equal(pod.reference, null); assert.match(pod.targetBasis, /convenção/);
  assert.ok(!TOOL_SYNTAX.test(pod.targetBasis) && /edit_brief action=calibrate/.test(pod.agentHint), 'base dos alvos em texto simples; calibrate fica em agentHint');
  const pol = R.analyze({ timeline: talk, words, genre: 'podcast', level: 'polished' });
  assert.equal(st(pol, 'SPEAKER_ID'), 'info'); assert.equal(st(pol, 'HOOK_FIRST_VISUAL'), 'warn', 'no nível acabado a abertura precisa de imagem');
  const named = R.analyze({ timeline: { ...talk, clips: [...talk.clips, { id: 'lt', trackId: 'ov1', type: 'graphic', component: 'lower-third', start: 3, duration: 4 }] }, words, genre: 'podcast', level: 'polished' });
  assert.equal(st(named, 'SPEAKER_ID'), 'pass');
  const exp = R.analyze({ timeline: talk, words, genre: 'explainer' });
  assert.equal(st(exp, 'DEAD_AIR'), 'warn'); assert.ok(exp.reference && exp.checks.some(c => /refer[êe]ncia/i.test(c.message)), 'gênero medido mantém a referência');
  // montagem: cortes na grade, fora dela, e sem grade
  const mk = (starts, grid = { bpm: 120, offset: 0 }) => ({ ...base, duration: 40, settings: { ...base.settings, ...(grid ? { beatGrid: grid } : {}) }, clips: starts.map((s, i) => ({ id: `m${i}`, trackId: 'v1', type: 'media', mediaName: `v${i % 3}.mp4`, mediaKind: 'video', start: s, duration: (starts[i + 1] ?? 40) - s, inPoint: i * 7 })) });
  const on = []; for (let s = 0; s < 40; s += (s < 16 ? 2 : s < 30 ? 1 : 0.5)) on.push(s);
  const good = R.analyze({ timeline: mk(on), genre: 'montage' });
  assert.equal(st(good, 'BEAT_SYNC'), 'pass'); assert.equal(good.measured.beatSync.share, 1); assert.equal(st(good, 'SHOT_LENGTH'), 'pass'); assert.equal(st(good, 'SHOT_VARIETY'), 'pass');
  assert.equal(good.verdict, 'ready'); assert.equal(st(good, 'CTA'), undefined, 'montagem sem fala não é cobrada por CTA');
  const off = R.analyze({ timeline: mk(on.map((s, i) => i ? +(s + 0.21).toFixed(2) : 0)), genre: 'montage' });
  assert.equal(st(off, 'BEAT_SYNC'), 'warn'); assert.equal(off.checks.find(c => c.id === 'BEAT_SYNC').fix.action, 'snap');
  assert.match(off.checks.find(c => c.id === 'BEAT_SYNC').agentHint, /montage action=snap/);
  const shifted = R.analyze({ timeline: mk(on.map((s, i) => i ? +(s + 0.21).toFixed(2) : 0), { bpm: 120, offset: 0.21 }), genre: 'montage' });
  assert.equal(st(shifted, 'BEAT_SYNC'), 'pass', 'a fase da grade conta');
  const metro = R.analyze({ timeline: mk(Array.from({ length: 10 }, (_, i) => i * 4), null), genre: 'montage' });
  assert.equal(st(metro, 'BEAT_SYNC'), 'warn'); assert.equal(st(metro, 'SHOT_LENGTH'), 'warn'); assert.equal(st(metro, 'SHOT_VARIETY'), 'info');
  const marks = R.analyze({ timeline: { ...mk(on, null), markers: Array.from({ length: 80 }, (_, i) => ({ time: i * 0.5, category: 'beat' })) }, genre: 'montage' });
  assert.equal(st(marks, 'BEAT_SYNC'), 'pass', 'marcadores de batida também servem de grade');
  // a mesma mídia cortada em trechos distantes é troca de plano em material bruto, jump cut em apresentador
  const same = starts => ({ ...mk(starts), clips: mk(starts).clips.map((c, i) => ({ ...c, mediaName: 'viagem.mp4', inPoint: i * 40 })) });
  assert.equal(R.analyze({ timeline: same(on), genre: 'montage' }).measured.plainJumpCuts, 0);
  assert.ok(R.analyze({ timeline: same(on), format: 'short' }).measured.plainJumpCuts > 10);
  // tutorial: tela parada é reprovada; com aproximações passa
  const tut = z => ({ ...base, duration: 300, clips: Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, trackId: 'v1', type: 'media', mediaName: 'tela.mp4', mediaKind: 'video', start: i * 30, duration: 30, inPoint: i * 30, ...(i < z ? { keyframes: { scale: [{ t: 2, v: 1, e: 'ease' }, { t: 3, v: 1.6 }, { t: 20, v: 1.6, e: 'ease' }, { t: 21, v: 1 }] } } : {}) })) });
  const tw = words.filter(w => w.start < 295);
  const flat = R.analyze({ timeline: tut(0), words: tw, genre: 'tutorial' });
  assert.equal(st(flat, 'FOCUS_ZOOM'), 'warn'); assert.equal(st(flat, 'REFRAME_VARIETY'), 'na'); assert.equal(st(flat, 'INSERT_SHARE'), 'na');
  assert.equal(st(R.analyze({ timeline: tut(8), words: tw, genre: 'tutorial' }), 'FOCUS_ZOOM'), 'pass');
  assert.equal(st(R.analyze({ timeline: tut(0), words: tw, genre: 'tutorial', level: 'clean' }), 'FOCUS_ZOOM'), undefined, 'corte limpo não cobra zoom');
  assert.deepEqual([raw, pod, pol, named, exp, good, off, shifted, metro, marks, flat].flatMap(plainChecks), [], 'mensagens dos checks sem sintaxe de ferramenta');
  assert.throws(() => R.analyze({ timeline: talk, genre: 'inexistente' }), e => e.code === 'UNKNOWN_GENRE' && !TOOL_SYNTAX.test(e.message) && /genre: use/.test(e.agentHint));
});

ok('brief do projeto e montagem na batida: persistência, régua em audit e som, variedade, grade, snap e MCP', async () => {
  const G = req('src/core/direction/edit-genres.js');
  const { storage } = req('src/core/storage.js'); const { timelineEngine: te } = req('src/core/timeline/timeline-engine.js');
  const { executeDepthTool } = req('src/mcp/tools/depth.js');
  const { soundDesignService } = req('src/core/audio/sound-design-service.js');
  const { DEPTH_TOOL_DEFINITIONS, DEPTH_EDIT_ACTIONS } = req('src/mcp/schemas/depth.js');
  assert.deepEqual(DEPTH_EDIT_ACTIONS.edit_brief, ['set', 'clear', 'calibrate']); assert.deepEqual(DEPTH_EDIT_ACTIONS.montage, ['grid', 'build', 'snap']);
  assert.ok(DEPTH_TOOL_DEFINITIONS.find(t => t.name === 'retention').inputSchema.properties.genre.enum.includes('documentary'));
  const cat = await executeDepthTool('edit_brief', { action: 'genres' });
  assert.equal(cat.genres.length, 17); assert.equal(cat.levels.length, 4);
  const det = await executeDepthTool('edit_brief', { action: 'genres', genre: 'documentary', level: 'polished' });
  assert.ok(det.path.some(s => s.level === 'polished') && !det.path.some(s => s.level === 'produced') && det.approaches.length === 3 && det.notApplicable.includes('DEAD_AIR'));
  assert.equal((await executeDepthTool('edit_brief', { action: 'suggest', request: 'faz um recap do evento com música' })).candidates[0].genre, 'montage');
  const p = storage.createProject({ name: 'brief-a' }), pid = p.id;
  te.applyOperations(pid, [{ type: 'addText', clipId: 'tt', text: 'título', start: 0, duration: 6 }], { client: 'qa' });
  assert.equal((await executeDepthTool('edit_brief', { projectId: pid, action: 'get' })).declared, false);
  const before = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
  assert.ok(before.brief && before.brief.declared === false && !before.genre, 'sem brief a auditoria avisa que a régua é inferida');
  const set = await executeDepthTool('edit_brief', { projectId: pid, action: 'set', genre: 'podcast', level: 'simples', approach: 'conversa', look: 'sóbrio', goal: 'episódio 12' });
  assert.equal(set.brief.genre, 'podcast'); assert.equal(set.brief.level, 'clean'); assert.ok(set.profile.path.length >= 4);
  const after = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
  assert.equal(after.genre, 'podcast'); assert.equal(after.level, 'clean'); assert.equal(after.brief, undefined);
  assert.equal((await executeDepthTool('retention', { projectId: pid, action: 'audit', format: 'ad' })).genre, undefined, 'formato explícito vence o brief');
  assert.equal((await executeDepthTool('retention', { projectId: pid, action: 'audit', level: 'polished' })).level, 'polished', 'nível avulso usa o gênero do brief');
  assert.equal((await executeDepthTool('retention', { projectId: pid, action: 'blueprint' })).genre, 'podcast', 'estrutura segue o brief');
  // som: o brief decide o que é exigido
  let sa = soundDesignService.audit(pid);
  assert.equal(sa.mode, 'natural'); assert.equal(sa.brief.music, 'optional'); assert.ok(!sa.issues.some(i => i.severity === 'warning'), 'corte limpo de conversa não exige trilha nem efeitos');
  await executeDepthTool('edit_brief', { projectId: pid, action: 'set', genre: 'montage' });
  sa = soundDesignService.audit(pid);
  assert.equal(sa.mode, 'cinematic'); assert.ok(sa.issues.some(i => i.code === 'NO_MUSIC_BED' && i.severity === 'warning' && i.fix.tool === 'montage'), 'montagem sem música é reprovada');
  await executeDepthTool('edit_brief', { projectId: pid, action: 'set', genre: 'motion-ad', level: 'clean' });
  assert.equal(G.editBrief.get(pid).level, 'produced', 'nível abaixo do mínimo do gênero é elevado');
  assert.equal(G.editBrief.get(pid).approach, null, 'a abordagem não vaza de um gênero para outro');
  // estilo vem do tipo de vídeo: style_list_profiles indica os perfis do gênero declarado
  const styles = await req('src/mcp/tools').executeMcpTool('style_list_profiles', { projectId: pid }, { scopes: ['read'] });
  assert.deepEqual(styles.recommended, G.describe('motion-ad').styleProfiles); assert.ok(styles.recommended.every(id => styles.profiles.some(p => p.id === id)));
  assert.throws(() => G.editBrief.set(pid, { genre: 'xyz' }), e => e.code === 'UNKNOWN_GENRE' && !/genre:/.test(e.message) && /genre: use/.test(e.agentHint));
  // variedade: a terceira peça igual no workspace recebe o aviso
  const mkP = name => { const q = storage.createProject({ name, workspaceId: p.workspaceId }); return q.id; };
  const a = mkP('serie-1'), b = mkP('serie-2'), c = mkP('serie-3');
  for (const id of [a, b]) G.editBrief.set(id, { genre: 'short', approach: 'lista-rapida', look: 'neon' });
  const third = await executeDepthTool('edit_brief', { projectId: c, action: 'set', genre: 'short', approach: 'lista-rapida', look: 'neon' });
  assert.equal(third.variety?.code, 'SAME_AS_RECENT'); assert.equal(third.variety.count, 2);
  const varied = await executeDepthTool('edit_brief', { projectId: c, action: 'set', approach: 'historia' });
  assert.equal(varied.variety, undefined);
  assert.ok((await executeDepthTool('edit_brief', { projectId: c, action: 'get' })).recentInWorkspace.length >= 2);
  // voltar ao automático (Revisar → Trocar → Automático): o brief some e a auditoria volta ao formato inferido
  assert.deepEqual(await executeDepthTool('edit_brief', { projectId: c, action: 'clear' }), { ok: true, cleared: true });
  assert.equal((await executeDepthTool('edit_brief', { projectId: c, action: 'get' })).declared, false);
  // montagem: padrões, ajuste de grade a batidas detectadas, grade persistida e snap
  const { montage, fitGrid } = req('src/core/direction/montage.js');
  assert.ok((await executeDepthTool('montage', { action: 'patterns' })).patterns.some(x => x.id === 'crescendo'));
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const beats = Array.from({ length: 64 }, (_, i) => 0.31 + i * (60 / 128) + (rnd() - 0.5) * 0.02).filter((_, i) => i % 9 !== 4);
  const fit = fitGrid(beats);
  assert.ok(Math.abs(fit.bpm - 128) < 0.6 && Math.abs(fit.offset - 0.31) < 0.03 && fit.confidence > 0.9, JSON.stringify(fit));
  assert.equal(fitGrid([0, 1, 2]), null);
  const m = storage.createProject({ name: 'montagem' }), mid = m.id;
  const cuts = [0, 2.1, 3.9, 6.2, 8.0, 9.45, 12];
  te.applyOperations(mid, cuts.slice(0, -1).map((s, i) => ({ type: 'addClip', clipId: `s${i}`, trackId: 'v1', clipType: 'media', text: undefined, label: `plano ${i}`, start: s, duration: cuts[i + 1] - s, inPoint: 10 + i * 20 })), { client: 'qa' });
  assert.throws(() => montage.snap(mid), /Sem grade/);
  const g = await executeDepthTool('montage', { projectId: mid, action: 'grid', bpm: 120, offset: 0 });
  assert.equal(g.grid.bpm, 120); assert.equal(te.getTimeline(mid).settings.beatGrid.bpm, 120);
  const dry = await executeDepthTool('montage', { projectId: mid, action: 'snap', dryRun: true });
  assert.equal(dry.wouldMove, 4, 'quatro cortes fora da grade (2,1 · 3,9 · 6,2 · 9,45)');
  const total = te.getTimeline(mid).duration;
  const sn = await executeDepthTool('montage', { projectId: mid, action: 'snap' });
  assert.equal(sn.moved, 4);
  const tl = te.getTimeline(mid), v = tl.clips.filter(x => x.trackId === 'v1').sort((x, y) => x.start - y.start);
  assert.deepEqual(v.map(x => x.start), [0, 2, 4, 6, 8, 9.5]); assert.equal(tl.duration, total, 'a duração total não muda');
  assert.ok(v.every((x, i) => !i || Math.abs(v[i - 1].start + v[i - 1].duration - x.start) < 1e-6), 'sem buracos nem sobreposição');
  assert.equal(v[1].inPoint, 29.9, 'o material acompanha o corte (roll edit)');
  // fala: levar um corte à batida não pode cortar uma palavra nem devolver uma que a edição tirou
  const se = req('src/core/speech/speech-editing.js').speechEditingService, realWords = se.words;
  const fid = storage.createProject({ name: 'montagem com fala' }).id;
  te.applyOperations(fid, [
    { type: 'addClip', clipId: 'f0', trackId: 'v1', clipType: 'media', mediaName: 'fala.mp4', start: 0, duration: 2.1, inPoint: 10 },
    { type: 'addClip', clipId: 'f1', trackId: 'v1', clipType: 'media', mediaName: 'fala.mp4', start: 2.1, duration: 1.9, inPoint: 30 },
    { type: 'setSettings', beatGrid: { bpm: 120, offset: 0 } }
  ], { client: 'qa' });
  try {
    se.words = (p, name) => (name === 'fala.mp4' ? [{ start: 11.6, end: 12.06, text: 'palavra' }] : []); // a última palavra de f0 termina no trecho que o corte recuaria
    const kept = montage.snap(fid, { dryRun: true });
    assert.equal(kept.moved, 0); assert.equal(kept.keptSpeech, 1); assert.match(kept.note, /fala/);
    se.words = () => [{ start: 5, end: 6, text: 'longe' }];
    assert.equal(montage.snap(fid, { dryRun: true }).wouldMove, 1, 'sem fala na borda o corte vai para a batida');
  } finally { se.words = realWords; }
  te.applyOperations(mid, [{ type: 'setSettings', beatGrid: null }], { client: 'qa' });
  assert.equal(te.getTimeline(mid).settings.beatGrid, undefined);
  assert.throws(() => te.applyOperations(mid, [{ type: 'setSettings', beatGrid: { bpm: 900 } }], { client: 'qa' }), /beatGrid/);
});

ok('batida medida no áudio: andamento fixo, contratempo, andamento variável, ruído sem pulso e grade por lista de batidas', async () => {
  const bt = req('src/core/audio/beat-track.js'), RATE = bt.BEAT_RATE;
  const { executeDepthTool } = req('src/mcp/tools/depth.js');
  const { storage } = req('src/core/storage.js'), { timelineEngine: te } = req('src/core/timeline/timeline-engine.js');
  // bumbo sintético (seno grave com queda) nos instantes dados; chimbal opcional no contratempo
  const synth = (times, dur, { hat = false, noise = 0.02 } = {}) => {
    const n = Math.round(dur * RATE), x = new Float32Array(n); let s = 3;
    const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5;
    for (let i = 0; i < n; i++) x[i] = rnd() * noise;
    times.forEach((t, k) => {
      const a = Math.round(t * RATE); for (let i = 0; i < RATE * 0.12 && a + i < n; i++) x[a + i] += Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-i / 300)) * i / RATE) * Math.exp(-i / 500) * 0.8;
      if (hat && k < times.length - 1) { const h = Math.round((t + (times[k + 1] - t) / 2) * RATE); for (let i = 0; i < RATE * 0.03 && h + i < n; i++) x[h + i] += rnd() * 0.5 * Math.exp(-i / 80); }
    });
    return x;
  };
  const errOf = (r, ts) => { const e = r.times.map(t => Math.min(...ts.map(x => Math.abs(x - t)))).sort((a, b) => a - b); return e[e.length >> 1]; };
  let ts = []; for (let t = 0.21; t < 40; t += 60 / 128) ts.push(t);
  const fixed = bt.analyzeBeats(synth(ts, 40));
  assert.ok(fixed && Math.abs(fixed.bpm - 128) < 0.5 && fixed.stable && !fixed.variable && fixed.confidence > 0.8, JSON.stringify(fixed && { bpm: fixed.bpm, c: fixed.confidence }));
  const len = 60 / fixed.bpm, ph = (((fixed.offset - 0.21) % len) + len) % len;
  assert.ok(Math.min(ph, len - ph) < 0.03, 'a fase da grade cai no bumbo (' + fixed.offset + ')');
  const withHat = bt.analyzeBeats(synth(ts, 40, { hat: true }));
  assert.ok(Math.abs(withHat.bpm - 128) < 0.5 && errOf(withHat, ts) < 0.03, 'com chimbal no contratempo a batida continua no bumbo');
  // accelerando 96 → 132 BPM: nenhuma grade fixa serve; o resultado é a lista de batidas
  ts = []; for (let t = 0.3; t < 60;) { ts.push(t); t += 60 / (96 + 36 * t / 60); }
  const accel = bt.analyzeBeats(synth(ts, 60));
  assert.ok(accel && accel.variable && accel.tempo.max - accel.tempo.min > 15, JSON.stringify(accel && accel.tempo));
  assert.ok(errOf(accel, ts) < 0.04, 'batidas medidas a menos de 40 ms das reais');
  assert.equal(bt.analyzeBeats(synth([], 30, { noise: 0.3 })), null, 'ruído não tem pulso');
  // grade por fórmula e por lista
  assert.deepEqual(bt.gridBeats({ bpm: 120, offset: 0.25 }, 0, 2), [0.25, 0.75, 1.25, 1.75]);
  assert.equal(bt.nearestBeat({ bpm: 120, offset: 0 }, 1.2).time, 1);
  const list = { bpm: 100, times: [0, 0.5, 1.1, 1.8, 2.6] };
  assert.equal(bt.nearestBeat(list, 1.7).time, 1.8); assert.ok(Math.abs(bt.nearestBeat(list, 1.7).beatLen - 0.7) < 1e-6);
  assert.deepEqual(bt.gridBeats(list, 2.5, 4.3), [2.6, 3.4, 4.2], 'depois da última batida medida a lista segue no último intervalo');
  // a timeline guarda a lista; auditoria e snap usam a lista (não a fórmula)
  const p = storage.createProject({ name: 'andamento variável' }), pid = p.id;
  const times = accel.times.filter(t => t < 20), cutsAt = [0, times[4], times[8], times[13], times[19], times[24]];
  te.applyOperations(pid, cutsAt.slice(0, -1).map((s, i) => ({ type: 'addClip', clipId: 'v' + i, trackId: 'v1', clipType: 'media', label: 'plano ' + i, start: s, duration: +(cutsAt[i + 1] - s).toFixed(3), inPoint: 5 + i * 9 })), { client: 'qa' });
  te.applyOperations(pid, [{ type: 'setSettings', beatGrid: { bpm: accel.bpm, offset: 0, times } }], { client: 'qa' });
  assert.equal(te.getTimeline(pid).settings.beatGrid.times.length, times.length);
  assert.throws(() => te.applyOperations(pid, [{ type: 'setSettings', beatGrid: { bpm: 100, times: [1, 0.5, 2, 3] } }], { client: 'qa' }), /beatGrid\.times/);
  await executeDepthTool('edit_brief', { projectId: pid, action: 'set', genre: 'montage', level: 'polished' });
  let a = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
  assert.equal(a.measured.beatSync.share, 1); assert.equal(a.measured.beatSync.variableTempo, true);
  // um corte 0,22 s fora: numa grade FIXA de mesmo BPM ele poderia cair "na batida" por acaso; na lista não
  const v2 = te.getTimeline(pid).clips.find(c => c.id === 'v2'), v1 = te.getTimeline(pid).clips.find(c => c.id === 'v1');
  te.applyOperations(pid, [{ type: 'trim', clipId: 'v1', duration: +(v1.duration + 0.22).toFixed(3) }, { type: 'trim', clipId: 'v2', start: +(v2.start + 0.22).toFixed(3), inPoint: +(v2.inPoint + 0.22).toFixed(3), duration: +(v2.duration - 0.22).toFixed(3) }], { client: 'qa' });
  a = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
  assert.ok(a.measured.beatSync.share < 1);
  const sn = await executeDepthTool('montage', { projectId: pid, action: 'snap' });
  assert.equal(sn.moved, 1);
  assert.ok(Math.abs(te.getTimeline(pid).clips.find(c => c.id === 'v2').start - times[8]) < 2e-3, 'o corte volta para a batida MEDIDA');
});

ok('olheiro de planos: nota por janela, corte interno com a incerteza da amostragem, melhor trecho por faixa e vizinhos quase iguais', () => {
  const S = req('src/core/vision/shot-scout.js');
  // curvas sintéticas a 4 amostras/s, 40 s: preto até 6 s, bom de 6 a 20, corte em 20, parado de 20 a 28, bom de 28 a 40
  const fps = 4, n = 160, t = [], sharp = [], motion = [], luma = [], lo = [], hi = [], color = [], sig = [];
  const sigOf = v => Buffer.from(Uint8Array.from({ length: 48 }, (_, k) => Math.max(0, Math.min(255, v + (k % 8) * 6)))).toString('base64');
  for (let i = 0; i < n; i++) {
    const x = i / fps; t.push(x);
    const black = x < 6, still = x >= 20 && x < 28;
    sharp.push(black ? 0.2 : 10 + (i % 5)); motion.push(black || still ? 0.0004 : 0.012 + (i % 3) * 0.002);
    luma.push(black ? 4 : 120); lo.push(black ? 1 : 0.03); hi.push(0.01); color.push(black ? 1 : 30);
    sig.push(sigOf(black ? 2 : x < 20 ? 90 + Math.floor(x) * 4 : still ? 200 : 30 + Math.floor(x - 28) * 9));
  }
  const s = { mediaName: 'fonte.mp4', fps, samples: n, duration: 40, t, sharp, motion, luma, lo, hi, color, sig, cuts: [20], medians: { sharp: 11, motion: 0.012, color: 30 } };
  const dark = S.scoreWindow(s, 1, 2), good = S.scoreWindow(s, 10, 2), still = S.scoreWindow(s, 22, 2);
  assert.ok(dark.score < 0.1 && dark.why.includes('tela preta')); assert.ok(good.score > 0.6 && !good.why);
  assert.ok(still.score < good.score - 0.15 && still.why.includes('imagem parada'));
  // o salto é visto na amostra SEGUINTE ao corte: a janela que termina entre as duas amostras ainda pode conter o corte
  assert.ok(S.scoreWindow(s, 18, 1.9).why?.some(w => /corte interno/.test(w)), 'janela que termina dentro do intervalo do corte');
  assert.ok(!S.scoreWindow(s, 17.5, 2).why, 'janela que termina antes do intervalo do corte'); assert.ok(!S.scoreWindow(s, 20, 2).why?.some(w => /corte/.test(w)), 'janela que começa no corte');
  // quatro planos de 2 s: a primeira faixa (0–10 s) é quase toda preta ⇒ o trecho sai da parte boa dela
  const picks = S.pick(s, [2, 2, 2, 2]);
  assert.ok(picks[0].start >= 6, 'não escolhe a tela preta (' + picks[0].start + ')');
  assert.ok(picks.every(w => w.score >= 0.3 && !(w.why || []).some(y => /corte|preta/.test(y))), JSON.stringify(picks.map(w => [w.start, w.score, w.why])));
  assert.ok(picks.every((w, i) => picks.every((o, k) => k === i || w.start + w.duration <= o.start || o.start + o.duration <= w.start)), 'sem trechos sobrepostos');
  const sum = S.summarize(s);
  assert.ok(sum.usable > 0.4 && sum.usable < 0.9 && sum.internalCuts === 1 && sum.weak.some(w => w.why.includes('tela preta')) && sum.best[0].score > 0.6);
  // vizinhos quase iguais: a troca procura um trecho com outra imagem
  const a = { center: 40 }, same = { center: 41 }, other = { center: 130 };
  assert.ok(S.lookalike(s, a, s, same) >= S.LOOKALIKE && S.lookalike(s, a, s, other) < S.LOOKALIKE);
  const alt = S.repick(s, 2, {}, [], [S.sigOf(s, 40)]);
  assert.ok(alt && alt.near < S.LOOKALIKE && alt.score >= 0.3, JSON.stringify(alt));
});

ok('falantes: vozes separadas por timbre, turnos, enquadramento por quem fala (horizontal e vertical) e a régua SPEAKER_FRAMING', async () => {
  const SP = req('src/core/speech/speaker-turns.js');
  const { executeDepthTool } = req('src/mcp/tools/depth.js');
  const { DEPTH_TOOL_DEFINITIONS, DEPTH_EDIT_ACTIONS } = req('src/mcp/schemas/depth.js');
  const { storage } = req('src/core/storage.js'), { timelineEngine: te } = req('src/core/timeline/timeline-engine.js');
  // janelas sintéticas: duas vozes com timbre e altura diferentes alternando a cada 8 s; depois uma voz só
  let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  const win = (t, who) => { const v = new Float64Array(26); for (let k = 0; k < 12; k++) { v[k] = (who ? 1 : -1) * (k % 3 === 0 ? 4 : 1.5) + rnd() * 1.2; v[12 + k] = 2 + rnd() * 0.4; } v[24] = Math.log2(who ? 210 : 115) + rnd() * 0.05; v[25] = 0.2 + rnd() * 0.05; return { t, speech: true, v, pitch: who ? 210 : 115, voiced: 0.8 }; };
  const two = []; for (let t = 0.8; t < 64; t += 0.4) two.push(win(t, Math.floor(t / 8) % 2));
  const c2 = SP.cluster(two, {});
  assert.equal(c2.k, 2); assert.ok(c2.silhouette > 0.4, 'separação clara (' + c2.silhouette + ')');
  const turns = SP.turnsFrom(two, c2.labels, {});
  assert.equal(turns.length, 8); assert.ok(turns.every((x, i) => !i || x.speaker !== turns[i - 1].speaker) && turns.every((x, i) => !i || Math.abs(x.start - i * 8) < 0.5), JSON.stringify(turns.map(x => x.start)));
  const one = []; for (let t = 0.8; t < 64; t += 0.4) one.push(win(t, 0));
  assert.equal(SP.cluster(one, {}).k, 1, 'uma voz só não é dividida');
  assert.equal(SP.cluster(one, { speakers: 2 }).k, 2, 'o número informado pelo usuário prevalece');
  // MCP: ferramenta, ações de edição e esquema
  const def = DEPTH_TOOL_DEFINITIONS.find(d => d.name === 'speakers');
  assert.deepEqual(def.inputSchema.properties.action.enum, ['detect', 'get', 'set', 'frame']); assert.deepEqual(DEPTH_EDIT_ACTIONS.speakers, ['detect', 'set', 'frame']);
  const turnsIn = [{ start: 0, end: 9, speaker: 'S1' }, { start: 9, end: 10.4, speaker: 'S2' }, { start: 10.4, end: 12, speaker: 'S1' }, { start: 12, end: 24, speaker: 'S2' }, { start: 24, end: 40, speaker: 'S1' }];
  const regions = { S1: { x: 0.16, y: 0.3, w: 0.1, h: 0.18 }, S2: { x: 0.72, y: 0.32, w: 0.1, h: 0.18 } };
  // a gravação é 16:9 (1920×1080) nos dois casos; sem arquivo real, a biblioteca de mídia é simulada
  const ms = req('src/core/media/media-service.js').mediaService, listMedia = ms.listMedia;
  ms.listMedia = async () => [{ name: 'conversa.mp4', width: 1920, height: 1080, duration: 40, video: true }];
  try {
  for (const vertical of [false, true]) {
    const p = vertical ? storage.createProject({ name: 'conversa vertical', type: 'short', format: '9:16', resolution: '1080p', fps: 30 }) : storage.createProject({ name: 'conversa' }), pid = p.id;
    const tl0 = te.getTimeline(pid); assert.equal(tl0.settings.height > tl0.settings.width, vertical);
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'conv', trackId: 'v1', clipType: 'media', mediaName: 'conversa.mp4', label: 'conversa', start: 0, duration: 40, inPoint: 0 }], { client: 'qa' });
    await executeDepthTool('edit_brief', { projectId: pid, action: 'set', genre: 'podcast', level: 'polished' });
    let a = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
    const st = r => r.checks.find(c => c.id === 'SPEAKER_FRAMING');
    assert.equal(st(a).status, 'info', 'sem detecção: a régua pede speakers detect');
    await assert.rejects(() => executeDepthTool('speakers', { projectId: pid, action: 'set', mediaName: 'conversa.mp4', regions: { S9: regions.S1 } }), /não existe/);
    const set = await executeDepthTool('speakers', { projectId: pid, action: 'set', mediaName: 'conversa.mp4', turns: turnsIn, regions, names: { S1: 'Ana', S2: 'Bruno' } });
    assert.ok(set.speakers.length === 2 && set.speakers[0].name === 'Ana' && set.speakers[0].side === 'left' && set.speakers[1].side === 'right');
    a = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
    assert.notEqual(st(a).status, 'pass', 'plano único para duas pessoas: a régua aponta');
    if (vertical) assert.equal(st(a).status, 'warn', 'no vertical com duas pessoas a falta de enquadramento é aviso');
    const dry = await executeDepthTool('speakers', { projectId: pid, action: 'frame', dryRun: true });
    assert.ok(dry.dryRun && dry.plan.length >= 3 && !te.getTimeline(pid).clips[0].keyframes?.scale?.length, 'dryRun não altera');
    const fr = await executeDepthTool('speakers', { projectId: pid, action: 'frame' });
    assert.ok(fr.ok && fr.plan.some(x => x.framing === 'S1') && fr.plan.some(x => x.framing === 'S2'), JSON.stringify(fr.plan));
    assert.ok(!fr.plan.some(x => x.framing === 'S2' && x.at > 8 && x.at < 11.5), 'a fala curta (1,4 s) não ganha plano próprio');
    const c = te.getTimeline(pid).clips.find(x => x.id === 'conv'), kx = c.keyframes.x, ks = c.keyframes.scale;
    assert.ok(ks.length >= 3 && ks.every(k => k.e === 'hold'), 'troca seca de enquadramento (keyframes hold)');
    const at = (list, time) => list.filter(k => k.t <= time + 1e-6).pop().v;
    assert.ok(at(kx, 4) > 0 && at(kx, 18) < 0, 'quem está à esquerda puxa o quadro para a direita e vice-versa (' + at(kx, 4) + ', ' + at(kx, 18) + ')');
    if (!vertical) assert.ok(at(ks, 4) > 1.1 && at(ks, 18) > 1.1, 'plano individual amplia');
    else {
      // 16:9 num quadro 9:16 já está ampliado 1,78× para cobrir: não há pixels para ampliar mais, o recorte só desliza
      assert.equal(c.transform.fit, 'cover', 'no vertical a fonte cobre o quadro e o recorte segue quem fala');
      assert.ok(at(ks, 4) === 1 && fr.plan.some(x => x.soft) && fr.warnings.some(w => /poucos pixels/.test(w)), 'limite de pixels da fonte declarado');
    }
    a = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
    assert.equal(st(a).status, 'pass', st(a).message);
    const again = await executeDepthTool('speakers', { projectId: pid, action: 'frame' });
    assert.ok(again.skipped?.some(x => /replace=true/.test(x.why)), 'não sobrescreve enquadramento existente sem replace');
    const got = await executeDepthTool('speakers', { projectId: pid, action: 'get', mediaName: 'conversa.mp4' });
    assert.equal(got.turns.length, 5);
  }
  } finally { ms.listMedia = listMedia; }
});

ok('calibração por referência medida: alvos tolerantes só nos campos medidos, perfil calibrado, reaproveitamento e limpeza', async () => {
  const cal = req('src/core/direction/genre-calibration.js'), G = req('src/core/direction/edit-genres.js');
  const { executeDepthTool } = req('src/mcp/tools/depth.js');
  const { storage } = req('src/core/storage.js');
  const m = { range: { start: 0, end: 300 }, seconds: 300,
    shots: { count: 61, cuts: 60, sampleRate: 12, resolution: 0.08, seconds: { median: 3.2, p25: 1.8, p75: 6, p90: 12, max: 20 }, cutsPerMinute: { all: 12, opening: 20, body: 10 }, firstCut: 1.7 },
    music: { pulse: true, bpm: 120, cutsOnBeat: { share: 0.9, chance: 0.4, tolerance: 0.1 } },
    speech: { coverage: 0.95, speakers: 2, wordsPerMinute: 180, pausesPerMinute: 2, pauseP90: 0.6, longestPause: 1.1, speechStart: 0.4 } };
  const t = cal.targetsFrom(m, { genre: 'podcast' });
  assert.deepEqual(t.targets.pace, { openingPerMin: 12, bodyPerMin: 6, maxStaticBase: 18 }, 'piso = 60% da taxa de cortes; parado = 1,5× o p90');
  assert.deepEqual(t.targets.hook, { firstVisualMax: 2.7, speechStartMax: 0.9 }); assert.deepEqual(t.targets.speech.wpm, [144, 216]);
  assert.deepEqual(t.extra.shotLength, [1.44, 7.5]); assert.equal(t.extra.beatSync, 0.72); assert.equal(t.derived.length, 6);
  // batida perto do acaso não vira alvo; poucos cortes não calibram ritmo; trecho do meio não calibra abertura
  const weak = cal.targetsFrom({ ...m, music: { pulse: true, cutsOnBeat: { share: 0.45, chance: 0.4 } } }, {});
  assert.equal(weak.extra.beatSync, undefined); assert.ok(weak.derived.some(d => /perto do acaso/.test(d)));
  const few = cal.targetsFrom({ range: { start: 0 }, shots: { ...m.shots, cuts: 3 }, speech: { coverage: 0.9 } }, {});
  assert.equal(few.targets.pace, undefined); assert.ok(few.notes.length === 2);
  const mid = cal.targetsFrom({ ...m, range: { start: 60, end: 200 } }, {});
  assert.equal(mid.targets.hook, undefined); assert.ok(mid.notes.some(n => /não começa no início/.test(n)));
  // perfil: calibração substitui só o que mediu
  const base = G.resolve({ genre: 'podcast', level: 'polished' }), calibration = { version: 1, genre: 'podcast', source: { name: 'ref.mp4' }, targets: t.targets, extra: t.extra, derived: t.derived, at: '2026-11-17T00:00:00.000Z' };
  const r = G.resolve({ genre: 'podcast', level: 'polished', calibration });
  assert.equal(r.basis, 'calibrated'); assert.equal(r.targets.pace.bodyPerMin, 6); assert.equal(r.extra.beatSync, 0.72);
  assert.equal(r.targets.pace.minFramingHold, base.targets.pace.minFramingHold, 'o que não foi medido continua vindo do gênero');
  assert.ok(r.calibration.fields.length >= 4 && r.calibration.source.name === 'ref.mp4');
  // brief: guarda, reaproveita em outro projeto do workspace, recusa gênero diferente, limpa
  const p = storage.createProject({ name: 'cal-origem' }), q = storage.createProject({ name: 'cal-destino', workspaceId: p.workspaceId });
  G.editBrief.set(p.id, { genre: 'podcast', level: 'polished', calibration });
  const got = await executeDepthTool('edit_brief', { projectId: p.id, action: 'get' });
  assert.ok(got.profile.basis.includes('calibrados pela referência do projeto') && got.profile.basis.includes('ref.mp4'), got.profile.basis); assert.ok(got.profile.calibration.fields.includes('pace.bodyPerMin'));
  await executeDepthTool('edit_brief', { projectId: q.id, action: 'set', genre: 'podcast' });
  const seen = await executeDepthTool('edit_brief', { projectId: q.id, action: 'get' });
  assert.ok(seen.calibrationAvailable?.some(x => x.projectId === p.id), 'o outro projeto vê a calibração disponível');
  const copy = await executeDepthTool('edit_brief', { projectId: q.id, action: 'calibrate', fromProject: p.id });
  assert.ok(copy.copied && /calibrados/.test(copy.profile.basis) && copy.calibration.copiedFrom === p.id);
  req('src/core/timeline/timeline-engine.js').timelineEngine.applyOperations(q.id, [{ type: 'addClip', clipId: 'c0', trackId: 'v1', clipType: 'media', label: 'conversa', start: 0, duration: 30, inPoint: 0 }], { client: 'qa' });
  const a = await executeDepthTool('retention', { projectId: q.id, action: 'audit' });
  assert.match(a.targetBasis, /refer/i);
  const other = storage.createProject({ name: 'cal-outro', workspaceId: p.workspaceId });
  await executeDepthTool('edit_brief', { projectId: other.id, action: 'set', genre: 'vlog' });
  await assert.rejects(() => executeDepthTool('edit_brief', { projectId: other.id, action: 'calibrate', fromProject: p.id }), /gênero/);
  const changed = await executeDepthTool('edit_brief', { projectId: q.id, action: 'set', genre: 'vlog' });
  assert.ok(changed.calibrationDropped, 'trocar o gênero descarta a calibração do gênero anterior');
  const cl = await executeDepthTool('edit_brief', { projectId: p.id, action: 'calibrate', clear: true });
  assert.ok(cl.cleared && !/calibrados/.test(cl.profile.basis) && !cl.profile.calibration); assert.equal(G.editBrief.get(p.id).calibration, undefined);
  await assert.rejects(() => executeDepthTool('edit_brief', { projectId: p.id, action: 'calibrate', mediaName: 'nao-existe.mp4' }), /referência/);
});

(async () => {
  for (const [name, fn] of tests) { await fn(); n++; console.log(`ok ${n} - ${name}`); }
  console.log(`\n${n} verificações de retenção, estrutura e acabamento visual passaram.`);
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error(`FALHOU: ${e.stack || e.message}`); process.exit(1); });
