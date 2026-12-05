#!/usr/bin/env node
'use strict';
/**
 * Cortes verticais (vertical_cuts): trechos que fecham sozinhos, caminho da câmera (zona morta, mediana,
 * continuidade, movimento suave), projeto 9:16 derivado com a mídia por hardlink, clipes do trecho com a limpeza
 * da voz, reenquadramento pelo rosto em keyframes dentro dos limites (detector simulado com um rosto que muda de
 * lado: UMA chamada por mídia, leitura em trechos), legendas no tempo do corte, cartões com datas distribuídas,
 * registro e "já feito", escopos, prévia 9:16 e o caminho sem detector (pele). Vídeo e fala sintéticos.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-vcuts-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media, mediaIntelligenceService: mi } = require(path.join(ROOT, 'src/core'));
const vc = require(path.join(ROOT, 'src/core/production/vertical-cuts'));
const depth = require(path.join(ROOT, 'src/core/vision/presenter-depth-service'));
const org = require(path.join(ROOT, 'src/core/project/organizer'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
const call = (args, ctx = agent) => executeMcpTool('vertical_cuts', args, ctx);
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };

// fala sintética: frases com pausa de 0,9 s entre elas (as palavras têm 0,32 s e 0,06 s de intervalo)
const SENTENCES = [
  'Você sabia que 3 erros simples destroem o seu vídeo?', 'O primeiro é começar devagar demais.', 'Ninguém espera dez segundos por uma introdução.',
  'O segundo é deixar o áudio sujo.', 'Ruído de fundo cansa quem assiste.', 'E o terceiro erro é não cortar as pausas.',
  'Agora vamos falar de iluminação.', 'A luz da janela funciona muito bem.', 'Coloque a câmera na altura dos olhos.',
  'Mas cuidado com o fundo bagunçado.', 'Por que isso importa tanto?', 'Porque o fundo conta uma história também.',
  'Teste tudo antes de gravar de verdade.', 'Esse é o segredo dos vídeos profissionais.'
];
const WORDS = [];
{ let t = 0.6; for (const s of SENTENCES) { for (const w of s.split(' ')) { WORDS.push({ word: w, start: +t.toFixed(3), end: +(t + 0.32).toFixed(3), probability: 0.95 }); t += 0.38; } t += 0.9; } }
const SPEECH_END = WORDS[WORDS.length - 1].end;

(async () => {
  try {
    const DUR = Math.ceil(SPEECH_END + 2);
    ff(['-f', 'lavfi', '-i', `testsrc2=s=1920x1080:r=10:d=${DUR}`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(OUT, 'cam.mp4')]);
    ff(['-f', 'lavfi', '-i', `aevalsrc='0.2*sin(2*PI*220*t)':s=48000:d=${DUR}`, '-c:a', 'pcm_s16le', path.join(OUT, 'voz.wav')]);
    const p = storage.createProject({ title: 'Três erros que destroem o seu vídeo', format: '16:9', resolution: '1080p', fps: 30 }), pid = p.id;
    for (const f of ['cam.mp4', 'voz.wav']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    const realRecord = mi.loadRecord.bind(mi), realWords = mi.wordsInRange.bind(mi);
    mi.loadRecord = (id, name) => (id === pid && name === 'voz.wav' ? { transcript: { file: 'sintetica.json', available: true, wordCount: WORDS.length }, updatedAt: 'x', audio: { silences: [] } } : realRecord(id, name));
    mi.wordsInRange = (id, name, a, b) => (id === pid && name === 'voz.wav' ? WORDS.filter(w => w.end > a + 0.001 && w.start < b - 0.001) : realWords(id, name, a, b));
    te.applyOperations(pid, [
      { type: 'addMedia', clipId: 'cam', mediaName: 'cam.mp4', trackId: 'v1', duration: DUR },
      { type: 'addMedia', clipId: 'voz', mediaName: 'voz.wav', trackId: 'a1', duration: DUR },
      { type: 'setClip', clipId: 'voz', props: { audio: { cleanup: { denoise: 0.5, hum: 0, declick: false, declip: false, gate: 0 } } } }
    ], { client: 'teste' });
    const srcRev = te.getTimeline(pid).revision;

    let prop;
    await check('propose: trechos que fecham sozinhos, sem sobrepor, com gancho e pontuação declarada (só leitura)', async () => {
      prop = await call({ action: 'propose', projectId: pid, minSeconds: 10, maxSeconds: 20, count: 4 }, { ...agent, scopes: ['read'] });
      assert.ok(prop.segments.length >= 2, 'trechos');
      const ends = new Set(WORDS.filter(w => /[.?!]$/.test(w.word)).map(w => w.end));
      for (const s of prop.segments) {
        assert.ok(s.duration >= 10 && s.duration <= 20.5, `duração ${s.duration}`);
        assert.ok([...ends].some(e => Math.abs(s.end - 0.25 - e) < 0.02), `termina no fim de uma frase (${s.end})`);
        assert.ok(SENTENCES.some(x => x.startsWith(s.hook.split(' ')[0])), 'gancho é a primeira frase');
        assert.ok(s.parts && typeof s.score === 'number');
      }
      for (let i = 1; i < prop.segments.length; i++) assert.ok(prop.segments[i].start >= prop.segments[i - 1].end - 0.4, 'não se sobrepõem');
      assert.match(prop.note, /não o assunto/);
      assert.equal(te.getTimeline(pid).revision, srcRev, 'não mexe no longo');
    });

    await check('cameraPath: parado não anda; tremor fica na zona morta; pico isolado sai na mediana; troca de lado é UM movimento suave', async () => {
      const mk = fn => Array.from({ length: 40 }, (_, k) => ({ t: k * 0.25, faces: fn(k) }));
      const face = cx => [{ x: cx - 0.05, y: 0.3, w: 0.1, h: 0.18, score: 0.9 }];
      const still = vc.cameraPath(mk(() => face(0.5)), { window: 0.32 });
      assert.equal(still.moves, 0); assert.equal(still.keys.length, 1); assert.equal(still.found, 40);
      const jitter = vc.cameraPath(mk(k => face(0.5 + (k % 2 ? 0.03 : -0.03))), { window: 0.32 });
      assert.equal(jitter.moves, 0, 'tremor dentro da zona morta');
      const spike = vc.cameraPath(mk(k => face(k === 20 ? 0.9 : 0.5)), { window: 0.32 });
      assert.equal(spike.moves, 0, 'pico isolado filtrado');
      const swap = vc.cameraPath(mk(k => face(k < 20 ? 0.3 : 0.7)), { window: 0.32 });
      assert.equal(swap.moves, 1);
      const last = swap.keys[swap.keys.length - 1], before = swap.keys[swap.keys.length - 2];
      assert.ok(Math.abs(last.v - 0.7) < 0.02 && Math.abs(before.v - 0.3) < 0.02, 'vai de 0,3 a 0,7');
      const dur = last.t - before.t; assert.ok(dur >= 0.35 && dur <= 1.1, `movimento suave (${dur} s)`);
      const lost = vc.cameraPath(mk(k => (k > 10 && k < 30 ? [] : face(0.4))), { window: 0.32 });
      assert.equal(lost.moves, 0, 'rosto perdido: segura'); assert.equal(lost.found, 21);
      // dois rostos: fica no que já seguia (continuidade), não no maior
      const two = vc.cameraPath(mk(k => [...face(0.3), ...(k > 5 ? [{ x: 0.65, y: 0.3, w: 0.14, h: 0.24, score: 0.95 }] : [])]), { window: 0.32 });
      assert.equal(two.moves, 0, 'continuidade do rosto principal');
    });

    await check('mergeRanges junta trechos próximos; nearestSample respeita a tolerância', async () => {
      assert.deepEqual(vc.mergeRanges([{ start: 11, end: 15 }, { start: 0, end: 4 }, { start: 18, end: 20 }]), [{ start: 0, end: 4 }, { start: 11, end: 20 }]);
      const times = [0, 0.25, 0.5, 0.75, 10, 10.25];
      assert.equal(vc.nearestSample(times, 0.3, 0.2), 1);
      assert.equal(vc.nearestSample(times, 10.2, 0.2), 5);
      assert.equal(vc.nearestSample(times, 5, 0.2), -1);
    });

    // detector simulado: rosto à esquerda até 20 s do arquivo, à direita depois
    const calls = [];
    const realAvail = depth.presenterDepthService.availability.bind(depth.presenterDepthService), realRun = depth.presenterDepthService.runWorker.bind(depth.presenterDepthService);
    depth.presenterDepthService.availability = () => ({ ...realAvail(), face: true, browser: true, runtime: { available: true } });
    depth.presenterDepthService.runWorker = async req => {
      calls.push(req);
      assert.equal(req.task, 'detect'); assert.ok(Array.isArray(req.ranges) && req.fps > 0, 'leitura em trechos');
      const times = [], faces = [];
      for (const r of req.ranges) for (let t = r.start; t < r.end - 1e-6; t += 1 / req.fps) { times.push(+t.toFixed(3)); const cx = t < 20 ? 0.3 : 0.7; faces.push([{ x: cx - 0.05, y: 0.25, w: 0.1, h: 0.2, score: 0.92 }]); }
      const dir = fs.mkdtempSync(path.join(OUT, 'vision-'));
      return { out: { ok: true, times, faces, fps: req.fps }, dir };
    };

    let made;
    await check('create: projeto 9:16 por hardlink, clipes do trecho com a limpeza, câmera segue o rosto em keyframes, legendas, cartões com datas', async () => {
      await assert.rejects(call({ action: 'create', projectId: pid, segments: [{ start: 12, end: 27 }] }, { ...agent, scopes: ['read'] }), /Permissão negada|escopo|scope/i);
      made = await call({ action: 'create', projectId: pid, segments: [{ start: 12, end: 27, title: 'Erro número dois' }, { start: 30, end: 42 }], schedule: { start: '2027-01-10', everyDays: 3 }, captions: true, captionReason: 'Exercitar o fluxo explícito de legendas na prova técnica.' });
      assert.equal(made.cuts.length, 2);
      assert.equal(calls.length, 2, 'uma leitura do detector por corte (uma mídia de vídeo)');
      const [a, b] = made.cuts;
      assert.equal(a.title, 'Erro número dois');
      assert.deepEqual([a.due, b.due], ['2027-01-10', '2027-01-13'], 'datas distribuídas');
      const tl = te.getTimeline(a.projectId);
      assert.equal(tl.settings.width, 1080); assert.equal(tl.settings.height, 1920);
      assert.ok(Math.abs(tl.duration - 15) < 0.05, `duração ${tl.duration}`);
      // mídia por hardlink (mesmo arquivo, sem cópia)
      const srcFile = media.resolveMediaFile(pid, 'cam.mp4'), dstFile = media.resolveMediaFile(a.projectId, 'cam.mp4');
      assert.notEqual(srcFile, dstFile);
      const s1 = fs.statSync(srcFile), s2 = fs.statSync(dstFile);
      assert.ok(s2.nlink >= 2 || (s1.ino && s1.ino === s2.ino), 'hardlink');
      const v = tl.clips.find(c => c.trackId === 'v1');
      assert.equal(v.transform.fit, 'cover'); assert.ok(Math.abs(v.inPoint - 12) < 0.01, 'trecho certo da origem');
      const voice = tl.clips.find(c => c.mediaName === 'voz.wav');
      assert.ok(voice && voice.audio?.cleanup?.denoise === 0.5, 'limpeza da voz vem junto');
      // rosto em 0,3 → 0,7 aos 20 s do arquivo (8 s no corte): x positivo e depois negativo, dentro dos limites
      const bw = 1920 * Math.max(1080 / 1920, 1920 / 1080), lim = (bw - 1080) / 2;
      const kx = v.keyframes?.x || [];
      assert.ok(kx.length >= 3, 'keyframes de x');
      for (const k of kx) assert.ok(Math.abs(k.v) <= lim + 0.01 && k.t >= 0 && k.t <= 15.01, 'dentro do quadro e do clipe');
      assert.ok(kx[0].v > 0 && kx[kx.length - 1].v < 0, 'a câmera vai para onde o rosto foi');
      const turn = kx.find(k => k.v < 0); assert.ok(turn.t > 7.5 && turn.t < 9.6, `move perto dos 8 s (${turn.t})`);
      assert.equal(a.reframe.method, 'rosto'); assert.equal(a.reframe.moves, 1); assert.equal(a.reframe.faceShare, 1);
      // legendas: palavras do trecho, no tempo do corte
      const caps = tl.clips.filter(c => c.trackId === 'cap1');
      assert.ok(caps.length >= 6 && a.captions === caps.length, 'legendas');
      const inCut = WORDS.filter(w => (w.start + w.end) / 2 >= 12 && (w.start + w.end) / 2 <= 27).map(w => w.word).join(' ');
      assert.equal(caps.sort((x, y) => x.start - y.start).map(c => c.text).join(' '), inCut, 'texto das legendas');
      for (const c of caps) assert.ok(c.start >= 0 && c.start + c.duration <= 15.05);
      // cartões no Quadro com a data (Calendário)
      const cards = org.getBoard().columns.flatMap(c => c.cards);
      for (const cut of made.cuts) { const card = cards.find(c => c.id === cut.cardId); assert.ok(card, 'cartão'); assert.equal(card.due, cut.due); assert.equal(card.projectId, cut.projectId); }
      assert.equal(te.getTimeline(pid).revision, srcRev, 'o longo continua igual');
    });

    await check('list e propose marcam o que já foi feito; projeto apagado libera o trecho', async () => {
      const l = await call({ action: 'list', projectId: pid }, { ...agent, scopes: ['read'] });
      assert.equal(l.cuts.length, 2); assert.ok(l.cuts.every(c => c.exists));
      const seg = { start: made.cuts[1].range[0], end: made.cuts[1].range[1] };
      assert.equal(seg.start, 30);
      // um trecho proposto igual ao feito aparece como já feito
      const again = await vc.create(pid, { segments: [{ start: prop.segments[0].start, end: prop.segments[0].end }], schedule: false, captions: false, board: false });
      assert.equal(again.cuts[0].due, null, 'sem data');
      const p2 = await call({ action: 'propose', projectId: pid, minSeconds: 10, maxSeconds: 20, count: 4 });
      assert.equal(p2.segments[0].alreadyCut, again.cuts[0].projectId);
      storage.deleteProject(again.cuts[0].projectId, { createBackup: false, deleteFiles: true });
      const p3 = await call({ action: 'propose', projectId: pid, minSeconds: 10, maxSeconds: 20, count: 4 });
      assert.equal(p3.segments[0].alreadyCut, undefined, 'apagado libera');
    });

    await check('sem detector: enquadra pela pele e diz qual método usou', async () => {
      depth.presenterDepthService.availability = () => ({ ...realAvail(), face: false });
      const r = await vc.create(pid, { segments: [{ start: 2, end: 9 }], schedule: false, board: false, captions: false });
      assert.equal(r.cuts[0].reframe.method, 'pele');
      const v = te.getTimeline(r.cuts[0].projectId).clips.find(c => c.trackId === 'v1');
      const bw = 1920 * (1920 / 1080), lim = (bw - 1080) / 2;
      assert.ok(Math.abs(v.transform.x) <= lim + 0.01);
    });

    await check('prévia 9:16 de um instante da timeline longa (cache)', async () => {
      const f = await vc.poster(pid, 14.2);
      const b = fs.readFileSync(f); assert.equal(b[0], 0xff); assert.equal(b[1], 0xd8);
      let i = 2, size = null; while (i < b.length) { const m = b[i + 1], len = b.readUInt16BE(i + 2); if (m === 0xc0 || m === 0xc2) { size = [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; break; } i += 2 + len; }
      assert.deepEqual(size, [216, 384]);
      assert.equal(await vc.poster(pid, 14.22), f, 'mesmo instante (0,1 s) reaproveita');
      await assert.rejects(vc.poster(pid, 9999).then(() => vc.poster('proj-nao-existe', 1)), /./);
    });

    depth.presenterDepthService.runWorker = realRun;
    await check('sem fala transcrita: erro claro', async () => {
      const q = storage.createProject({ title: 'Mudo', format: '16:9', resolution: '720p', fps: 30 });
      await assert.rejects(call({ action: 'propose', projectId: q.id }), e => e.code === 'NO_TRANSCRIPT');
    });

    await check('Multi-Shorts vincula o plano à sequência mesmo com revisão coincidente', async () => {
      const sequences = require(path.join(ROOT, 'src/core/timeline/sequences'));
      const plan = await call({ action: 'shorts-propose', projectId: pid, segments: [{ start: 1, end: 12, reason: 'Introduz erros comuns de edição.' }] });
      assert.equal(plan.sequence, 'main');
      const operations = [{ type: 'addMedia', clipId: 'cam-alt', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 12 }];
      sequences.create(pid, { name: 'Versão alternativa' });
      te.applyOperations(pid, operations);
      assert.equal(te.getTimeline(pid).revision, plan.revision);
      const decide = { action: 'shorts-decide', projectId: pid, planId: plan.id, candidateIds: [plan.candidates[0].id], expectedRevision: plan.revision, decision: 'reject' };
      await assert.rejects(call(decide), e => e.code === 'SHORTS_STALE');
      sequences.activate(pid, 'main');
      assert.equal((await call(decide)).candidates[0].decision, 'reject');
    });

    await check('Shorts (shorts-create): título editado, data no Calendário, registro e "já feito"', async () => {
      const before = (await call({ action: 'list', projectId: pid })).cuts.filter(c => c.exists);
      const plan = await call({ action: 'shorts-propose', projectId: pid, segments: [
        { start: 1, end: 12, reason: 'Abre com a pergunta dos três erros.' },
        { start: 30, end: 42, reason: 'Fecha o terceiro erro.' }
      ] });
      const [first, second] = plan.candidates;
      const earlier = before.find(c => Math.abs(c.range[0] - 30) < 1 && Math.abs(c.range[1] - 42) < 1);
      assert.equal(second.alreadyCut, earlier?.projectId, 'trecho igual a um Short existente vem marcado');
      assert.equal(first.alreadyCut, undefined);
      const out = await call({ action: 'shorts-create', projectId: pid, planId: plan.id, expectedRevision: plan.revision, candidateIds: [first.id],
        titles: { [first.id]: 'Três erros que destroem o vídeo' }, board: true, schedule: { start: '2027-02-01', everyDays: 2 },
        captions: true, captionReason: 'Shorts pedem a fala legendada.' });
      const made1 = out.candidates.find(c => c.id === first.id);
      assert.equal(made1.status, 'ready', made1.error);
      assert.equal(made1.title, 'Três erros que destroem o vídeo');
      assert.equal(storage.getProject(made1.projectId).title, 'Três erros que destroem o vídeo');
      assert.equal(made1.due, '2027-02-01');
      const card = org.getBoard().columns.flatMap(c => c.cards).find(c => c.id === made1.cardId);
      assert.ok(card && card.due === '2027-02-01' && card.projectId === made1.projectId, 'cartão com a data');
      const listed = (await call({ action: 'list', projectId: pid })).cuts;
      assert.ok(listed.some(c => c.projectId === made1.projectId && c.exists), 'entra no registro dos Shorts');
      const caps = te.getTimeline(made1.projectId).clips.filter(c => c.type === 'caption');
      assert.ok(caps.length > 0 && made1.captions === caps.length, 'legendas no Short');
      const again = await call({ action: 'shorts-propose', projectId: pid, segments: [{ start: 1, end: 12, reason: 'De novo.' }] });
      assert.equal(again.candidates[0].alreadyCut, made1.projectId, 'próxima análise mostra como feito');
    });

    await check('corte herda o instantâneo da marca, com logo ajustado ao quadro e legenda', async () => {
      const { brandKits } = require(path.join(ROOT, 'src/core/project/brand-kits'));
      const logo = path.join(OUT, 'logo.png');
      const surface = require('@napi-rs/canvas').createCanvas(100, 40);
      const ctx = surface.getContext('2d'); ctx.fillStyle = '#ff4488'; ctx.fillRect(0, 0, 100, 40);
      fs.writeFileSync(logo, await surface.encode('png'));
      const kit = brandKits.save({ name: 'Marca do episódio', colors: { primary: '#ff4488' }, captions: { preset: 'highlight' }, logoPlacement: { corner: 'bottom-left' } });
      await brandKits.setLogo(kit.id, { sourcePath: logo });
      await brandKits.applyToProject(pid, kit.id);
      const source = te.getTimeline(pid);
      brandKits.save({ id: kit.id, colors: { primary: '#001122' } });
      const { cuts: [derived] } = await vc.create(pid, { segments: [{ start: 3, end: 11 }], board: false, schedule: false, captions: true });
      const timeline = te.getTimeline(derived.projectId);
      assert.deepEqual(timeline.brand, source.brand);
      assert.equal(storage.getProject(derived.projectId).brandKitId, kit.id);
      assert.ok(fs.existsSync(media.resolveMediaFile(derived.projectId, timeline.brand.logo.mediaName)));
      const logos = timeline.clips.filter(c => c.brandLogo);
      assert.equal(logos.length, 1);
      assert.ok(logos[0].transform.x < 0 && logos[0].transform.y > 0);
      const captions = timeline.clips.filter(c => c.type === 'caption');
      assert.ok(captions.length && captions.every(c => c.style.preset === 'highlight' && c.style.kinetic.activeColor === '#ff4488'));
    });

    console.log(`\nverify-vertical-cuts: ${passed} verificações ok`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
