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
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '..');
const req = p => require(path.join(ROOT, p));

let n = 0;
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);

const { retention: R, RETENTION_FORMATS } = req('src/core/retention.js');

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

const { narrativeScenes: N } = req('src/core/narrative-scenes.js');
ok('cena roadmap: mapa (intro) e marcador (current) em 16:9 e 9:16, sem estouro nem item fora do quadro', () => {
  const { storage } = req('src/core/storage.js');
  const { artDirection, ART_SYSTEMS } = req('src/core/art-direction.js');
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
  const { editorialDirector: ED } = req('src/core/editorial-director.js');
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

const { visualCraft: V, CRAFT_FRAME } = req('src/core/visual-craft.js');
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
  assert.deepEqual(def.inputSchema.properties.action.enum, ['audit', 'reframe', 'blueprint', 'script-check', 'visual', 'targets']);
  assert.deepEqual(DEPTH_EDIT_ACTIONS.retention, ['reframe']);
  assert.equal(depthActionScope('retention', 'audit'), 'read');
  assert.equal(depthActionScope('retention', 'reframe'), 'edit');
  const bp = await executeDepthTool('retention', { action: 'blueprint', format: 'short', duration: 40 });
  assert.equal(bp.format, 'short');
  const tg = await executeDepthTool('retention', { action: 'targets' });
  assert.ok(tg.formats.ad && tg.reference.longform && tg.visual.reference.occupancy);
  const sc = await executeDepthTool('retention', { action: 'script-check', format: 'ad', text: 'Quanto custa um vídeo? Menos de 5 minutos. Link na bio.' });
  assert.equal(sc.sentences, 3);
  await assert.rejects(() => executeDepthTool('retention', { action: 'audit' }), /projectId/);
  await assert.rejects(() => executeDepthTool('retention', { action: 'script-check' }), /text/);
  const guide = req('src/mcp/guide.js');
  assert.match(guide.SERVER_INSTRUCTIONS, /retention action=audit/);
  assert.match(guide.SERVER_INSTRUCTIONS, /autoria livre/i);
  assert.match(guide.TIER_S_GUIDE, /roadmap/);
  assert.match(guide.TIER_S_GUIDE, /captionLine/);
  assert.ok(guide.SERVER_INSTRUCTIONS.length < 6000, 'instruções continuam curtas');
  const { techniques } = req('src/core/technique-catalog.js');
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

(async () => {
  for (const [name, fn] of tests) { await fn(); n++; console.log(`ok ${n} - ${name}`); }
  console.log(`\n${n} verificações de retenção, estrutura e acabamento visual passaram.`);
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error(`FALHOU: ${e.stack || e.message}`); process.exit(1); });
