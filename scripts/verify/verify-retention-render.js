#!/usr/bin/env node
'use strict';
/**
 * Verificação lenta (ffmpeg + render no Chromium isolado) da camada de retenção e do kit 3:
 *   1. projeto descartável com uma "gravação" sintética e transcrição: retention audit → reframe (dryRun e
 *      aplicado) → audit de novo; confere que os punch-ins viram keyframes válidos e que o aviso de cortes some;
 *   2. composições autorais de prova (scripts/fixtures/kit3-showcase.html em Canvas 2D e stage3d-showcase.html
 *      em Three.js com tela viva) renderizadas pelo Creative Engine real, com a medição de acabamento visual;
 *   3. vocabulário de explicação (kit4-showcase.html: painel em perspectiva com foco, néon, traço à mão, ramos,
 *      roda) e a frase-chave sobre o apresentador (presenter_fx keyword com fundo escurecido) em quadros reais.
 * Armazenamento temporário; nada toca projetos reais. Uso: node scripts/verify/verify-retention-render.js [--keep]
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const TMP = makeTempDir('cs-retention-render-');
// a pasta temporária some também quando a verificação falha (antes só sumia no sucesso e as sobras se acumulavam em %TEMP%); --keep preserva
// a pasta temporária é apagada por temp-dir.js depois que o processo sai (um FFmpeg filho ainda pode segurar arquivo)
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '../..');
// vitrines só com --keep, em .qa/runs/retention-render/<data> (uma pasta por rodada)
let kept = null;
const keepDir = () => kept || (kept = require('./lib/qa').outDir('retention-render'));
const req = p => require(path.join(ROOT, p));
const { storage } = req('src/core/storage.js');
const { timelineEngine: te } = req('src/core/timeline/timeline-engine.js');
const { mediaService: media } = req('src/core/media/media-service.js');
const { mediaIntelligenceService: mi } = req('src/core/vision/media-intelligence-service.js');
const { creativeEngine } = req('src/core/creative/creative-engine.js');
const { getToolCapabilities } = req('src/integrations/tool-locator.js');
const { executeDepthTool } = req('src/mcp/tools/depth.js');
const { visualCraft } = req('src/core/review/visual-craft.js');

const ff = args => { const r = spawnSync(getToolCapabilities().ffmpeg.path, args, { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
let n = 0;
async function check(name, fn) { const t = Date.now(); const info = await fn(); n++; console.log(`ok ${n} - ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`, info ? JSON.stringify(info) : ''); }

async function main() {
  const p = storage.createProject({ title: 'QA retenção', resolution: '720p', fps: 30 }), pid = p.id;
  const cam = path.join(TMP, 'cam.mp4');
  ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=48', '-f', 'lavfi', '-i', 'sine=f=220:d=48', '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', cam]);
  await media.importLocalMedia(pid, cam, { targetName: 'cam.mp4' });
  // fala contínua: uma frase a cada 4 s
  const lines = ['Eu testei trezentos anúncios este ano.', 'A maioria perdeu dinheiro pelo mesmo motivo.', 'O criativo era igual ao da semana anterior.', 'Quem variou o gancho pagou menos por clique.', 'O teste leva dez minutos por campanha.', 'Você troca só a primeira frase do vídeo.', 'Depois compara o custo de cada versão.', 'Mantém a que segurou mais gente.', 'E repete na semana seguinte.', 'Em um mês o custo cai pela metade.', 'Comece pelo anúncio que mais gasta.', 'Me manda uma mensagem que eu envio o modelo.'];
  const segs = lines.map((text, i) => { const ws = text.split(' '), a = i * 4 + 0.1, d = 3.6 / ws.length; return { start: a, end: a + 3.6, text, words: ws.map((w, k) => ({ word: ` ${w}`, start: +(a + k * d).toFixed(3), end: +(a + k * d + d * 0.9).toFixed(3) })) }; });
  fs.writeFileSync(path.join(storage.projectPaths(pid).analysis, 'cam.mp4.whisper.small.pt.json'), JSON.stringify({ segments: segs }));
  mi.saveRecord(pid, { schema: 2, mediaName: 'cam.mp4', displayName: 'cam.mp4', fingerprint: mi.fingerprint(media.resolveMediaFile(pid, 'cam.mp4')), transcript: { file: 'cam.mp4.whisper.small.pt.json', language: 'pt' }, utterances: segs.map(s => ({ start: s.start, end: s.end })) });
  // 12 cortes secos de 4 s (mesmo enquadramento): o caso que a auditoria precisa apontar
  te.applyOperations(pid, lines.map((_, i) => ({ type: 'addMedia', clipId: `b${i}`, mediaName: 'cam.mp4', trackId: 'v1', start: i * 4, inPoint: i * 4, duration: 4 })), { client: 'retention-qa' });

  await check('audit pelo MCP: apresentador sem reenquadre e gancho sem imagem são apontados', async () => {
    const r = await executeDepthTool('retention', { projectId: pid, action: 'audit', format: 'short' });
    const st = id => r.checks.find(c => c.id === id)?.status;
    assert.equal(r.verdict, 'needs-work');
    assert.equal(st('REFRAME_VARIETY'), 'warn');
    assert.equal(st('HOOK_DENSITY'), 'warn');
    assert.ok(r.measured.speech.words > 60 && r.measured.plainJumpCuts === 11);
    return { warn: r.summary.warn, wpm: r.measured.speech.wordsPerMinute };
  });

  await check('reframe: dryRun não altera; aplicado cria punch-ins válidos e o aviso de cortes some', async () => {
    const before = te.getTimeline(pid).revision;
    const dry = await executeDepthTool('retention', { projectId: pid, action: 'reframe', format: 'short', dryRun: true }, { scopes: ['read', 'edit', 'admin'] });
    assert.ok(dry.dryRun && dry.wouldApply >= 4);
    assert.equal(te.getTimeline(pid).revision, before);
    const done = await executeDepthTool('retention', { projectId: pid, action: 'reframe', format: 'short', expectedRevision: before }, { scopes: ['read', 'edit', 'admin'] });
    assert.equal(done.applied, dry.wouldApply);
    const tl = te.getTimeline(pid);
    const moved = tl.clips.filter(c => c.cameraMove?.preset === 'punch-in');
    assert.equal(moved.length, done.applied);
    assert.ok(moved.every(c => c.keyframes?.scale?.length >= 1 && c.keyframes.scale.some(k => (k.v ?? k.value) > 1.05)));
    const r = await executeDepthTool('retention', { projectId: pid, action: 'audit', format: 'short' });
    assert.equal(r.checks.find(c => c.id === 'REFRAME_VARIETY').status, 'pass');
    const again = await executeDepthTool('retention', { projectId: pid, action: 'reframe', format: 'short', dryRun: true }, { scopes: ['read', 'edit', 'admin'] });
    assert.ok((again.wouldApply || 0) < dry.wouldApply, 'não reaplica em clipes que já têm movimento');
    return { punchIns: done.applied, reframed: `${r.measured.reframedCuts}/${r.measured.baseCuts}` };
  });

  await check('script-check com a fala da timeline devolve cues reais', async () => {
    const r = await executeDepthTool('retention', { projectId: pid, action: 'script-check', fromTimeline: true, format: 'short' });
    assert.equal(r.timed, true);
    assert.equal(r.sentences, 12);
    assert.ok(Math.abs(r.cues[3].start - 12.1) < 0.05);
    return { sentences: r.sentences, wpm: r.wordsPerMinute };
  });

  await check('kit 3: composição autoral de prova renderiza no motor real e é medida', async () => {
    const text = 'Esse número entrou sozinho. Sem abrir nenhum painel. Olha a linha que mudou tudo. Agora em todos os formatos.';
    const starts = [0.3, 0.6, 0.95, 1.35, 2.3, 2.6, 2.9, 3.2, 4.3, 4.55, 4.75, 5.1, 5.35, 5.75, 6.1, 8.2, 8.5, 8.75, 9.0, 9.2];
    const words = text.split(' ').map((w, i) => ({ text: w, start: starts[i], end: starts[i] + 0.25 }));
    const html = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/kit3-showcase.html'), 'utf8');
    const comp = (await creativeEngine.create(pid, { mode: 'code', name: 'kit3 showcase', html, width: 1920, height: 1080, fps: 30, duration: 11, parameters: { words } })).composition;
    const r = await creativeEngine.render(pid, comp.id || comp.compositionId, { width: 960 });
    assert.ok(r.ok !== false && fs.existsSync(r.videoPath) && r.frameCount >= 300);
    const craft = visualCraft.measureFile(r.videoPath, { format: 'ad' });
    const st = id => craft.checks.find(c => c.id === id).status;
    assert.equal(st('HERO_SCALE'), 'pass');
    assert.equal(st('CONTRAST'), 'pass');
    assert.equal(st('ACCENT_DISCIPLINE'), 'pass');
    if (process.argv.includes('--keep')) { const out = path.join(keepDir(), 'kit3-showcase.mp4'); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.copyFileSync(r.videoPath, out); }
    return { frames: r.frameCount, renderSeconds: r.renderSeconds, craft: craft.verdict, warn: craft.checks.filter(c => c.status === 'warn').map(c => c.id) };
  });

  await check('palco 3D: tela viva (canvas em função de t dentro do aparelho) renderiza no motor real e muda no tempo', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/stage3d-showcase.html'), 'utf8');
    const comp = (await creativeEngine.create(pid, { mode: 'code', name: 'stage3d showcase', html, width: 1920, height: 1080, fps: 30, duration: 8 })).composition;
    const r = await creativeEngine.render(pid, comp.id || comp.compositionId, { width: 960 });
    assert.ok(r.ok !== false && fs.existsSync(r.videoPath) && r.frameCount >= 230);
    const craft = visualCraft.measureFile(r.videoPath, { format: 'ad' });
    const st = id => craft.checks.find(c => c.id === id).status;
    assert.equal(st('FIRST_FRAME'), 'pass', 'há conteúdo desde o primeiro quadro');
    assert.equal(st('NO_FROZEN_FRAMES'), 'pass', 'câmera e tela nunca param');
    if (process.argv.includes('--keep')) fs.copyFileSync(r.videoPath, path.join(keepDir(), 'stage3d-showcase.mp4'));
    return { frames: r.frameCount, renderSeconds: r.renderSeconds, craft: craft.verdict, warn: craft.checks.filter(c => c.status === 'warn').map(c => c.id) };
  });

  await check('biblioteca 3D: modelos, personagens animados e HDRI carregam no sandbox; look devolve quadros sem render', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/library3d-showcase.html'), 'utf8');
    const comp = (await creativeEngine.create(pid, { mode: 'code', name: 'library3d showcase', html, width: 1920, height: 1080, fps: 30, duration: 8 })).composition;
    const cid = comp.id || comp.compositionId;
    const look = await creativeEngine.look(pid, cid, { times: [0.1, 2.4, 3.3, 6.2, 7.8], width: 960 });
    assert.equal(look.times.length, 5); assert.ok(look.deterministic && fs.existsSync(look.sheet) && look.frames.every(f => fs.existsSync(f.file)));
    const strip = await creativeEngine.look(pid, cid, { at: 6, span: 0.4, count: 5, width: 640 });
    assert.equal(strip.times.length, 5); assert.ok(strip.times[4] - strip.times[0] > 0.35 && strip.times[4] - strip.times[0] < 0.45);
    // o personagem anda: os quadros da tira diferem entre si
    const hashes = new Set(strip.frames.map(f => require('node:crypto').createHash('sha1').update(fs.readFileSync(f.file)).digest('hex'))); assert.ok(hashes.size >= 4, 'animação muda no tempo');
    const r = await creativeEngine.render(pid, cid, { width: 960 });
    assert.ok(r.ok !== false && fs.existsSync(r.videoPath) && r.frameCount >= 230);
    const craft = visualCraft.measureFile(r.videoPath, { format: 'ad' });
    if (process.argv.includes('--keep')) { fs.copyFileSync(r.videoPath, path.join(keepDir(), 'library3d-showcase.mp4')); fs.copyFileSync(look.sheet, path.join(keepDir(), 'library3d-look.jpg')); }
    return { lookSeconds: look.seconds, stripSeconds: strip.seconds, frames: r.frameCount, renderSeconds: r.renderSeconds, craft: craft.verdict, warn: craft.checks.filter(c => c.status === 'warn').map(c => c.id) };
  });

  await check('kit 4: vocabulário de explicação em fundo escuro renderiza determinístico (painel em perspectiva, foco, néon, traço, ramos, roda)', async () => {
    const html = fs.readFileSync(path.join(ROOT, 'scripts/fixtures/kit4-showcase.html'), 'utf8');
    const comp = (await creativeEngine.create(pid, { mode: 'code', name: 'kit4 showcase', html, width: 1920, height: 1080, fps: 30, duration: 16.5 })).composition;
    const cid = comp.id || comp.compositionId;
    const look = await creativeEngine.look(pid, cid, { times: [0.1, 1.5, 3.0, 4.9, 6.5, 8.6, 10.8, 12.6, 15.2, 16.3], width: 960 });
    assert.equal(look.times.length, 10); assert.ok(look.deterministic && look.frames.every(f => fs.existsSync(f.file)));
    // cada estado é um quadro diferente; o primeiro quadro já tem conteúdo
    const sha = f => require('node:crypto').createHash('sha1').update(fs.readFileSync(f)).digest('hex');
    assert.equal(new Set(look.frames.map(f => sha(f.file))).size, 10);
    assert.ok(fs.statSync(look.frames[0].file).size > 12000, 'primeiro quadro com conteúdo');
    const swap = await creativeEngine.look(pid, cid, { at: 5.95, span: 0.6, count: 6, width: 640 });
    assert.ok(new Set(swap.frames.map(f => sha(f.file))).size >= 5, 'a frase troca e o traço se redesenha');
    const r = await creativeEngine.render(pid, cid, { width: 960 });
    assert.ok(r.ok !== false && fs.existsSync(r.videoPath) && r.frameCount >= 490);
    const craft = visualCraft.measureFile(r.videoPath, { format: 'longform' });
    if (process.argv.includes('--keep')) { fs.copyFileSync(r.videoPath, path.join(keepDir(), 'kit4-showcase.mp4')); fs.copyFileSync(look.sheet, path.join(keepDir(), 'kit4-look.jpg')); }
    return { lookSeconds: look.seconds, frames: r.frameCount, renderSeconds: r.renderSeconds, craft: craft.verdict, warn: craft.checks.filter(c => c.status === 'warn').map(c => c.id) };
  });

  await check('frase-chave sobre o apresentador: sem recorte, no tempo da fala, fundo escurece e a remoção restaura', async () => {
    const { renderStill } = req('src/core/export/frame-exporter.js');
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const luma = async t => { const s = await renderStill(pid, te.getTimeline(pid), t, { width: 320, format: 'png' }), img = await loadImage(s.buffer), cv = createCanvas(img.width, img.height), cx = cv.getContext('2d'); cx.drawImage(img, 0, 0); const d = cx.getImageData(0, 0, img.width, img.height).data; let sum = 0; for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; return sum / (d.length / 4); };
    const before = te.getTimeline(pid).clips.length;
    const dry = await executeDepthTool('presenter_fx', { projectId: pid, action: 'apply', effect: 'keyword', atWord: 'variou', duration: 3, dryRun: true, params: { text: 'x' } });
    assert.ok(dry.dryRun && dry.depth === null, 'dryRun não pede segmentação');
    const r = await executeDepthTool('presenter_fx', { projectId: pid, action: 'apply', effect: 'keyword', atWord: 'variou', duration: 3, params: { text: 'variou o gancho|pagou menos', dim: 0.8, accent: '#ffb020', emphasis: 'menos' } });
    assert.ok(r.ok && r.clips.length === 2 && r.info.spoken === 2, 'as duas frases foram achadas na fala');
    assert.equal(r.segment, undefined, 'nenhum segmento de profundidade criado');
    const tl = te.getTimeline(pid), [a, b] = r.clips.map(id => tl.clips.find(c => c.id === id));
    assert.ok(Math.abs(a.start + a.duration - b.start) < 1e-3, 'a segunda frase entra onde a primeira sai');
    assert.ok(a.backdrop.fadeIn > 0 && a.backdrop.fadeOut === 0 && b.backdrop.fadeIn === 0 && b.backdrop.fadeOut > 0, 'o fundo não pisca na troca');
    assert.equal(a.style.kinetic.mode, 'heat'); assert.ok(b.words.some(w => w.e === 1), 'palavra de ênfase marcada');
    assert.ok(b.words[0].t >= 0 && b.words.every((w, i) => !i || w.t > b.words[i - 1].t), 'palavras no tempo da fala');
    const [w0, w1] = r.window, clean = await luma(w0 - 0.2), inside = await luma((w0 + w1) / 2), swap = await luma(b.start + 0.02);
    assert.ok(inside < clean * 0.5 && swap < clean * 0.5, `fundo escurece (${clean.toFixed(1)} → ${inside.toFixed(1)}) e continua escuro na troca (${swap.toFixed(1)})`);
    const groups = await executeDepthTool('presenter_fx', { projectId: pid, action: 'groups' });
    assert.ok(groups.groups.some(g => g.group === r.group && g.effect === 'keyword'));
    const light = await executeDepthTool('presenter_fx', { projectId: pid, action: 'update', group: r.group, params: { dim: 0 } });
    assert.ok(light.ok && light.info.dim === 0 && light.info.position === 'lower');
    assert.ok(await luma((w0 + w1) / 2) > clean * 0.85, 'sem dim a imagem fica limpa');
    await executeDepthTool('presenter_fx', { projectId: pid, action: 'remove', group: r.group });
    assert.equal(te.getTimeline(pid).clips.length, before, 'remoção devolve a timeline ao estado anterior');
    return { window: r.window, luma: { clean: +clean.toFixed(1), inside: +inside.toFixed(1), swap: +swap.toFixed(1) } };
  });

  await check('gênero montagem pelo MCP: sugestão pelo material, brief, planos na grade da trilha, auditoria do gênero e cortes conferidos em quadros reais', async () => {
    const { renderStill } = req('src/core/export/frame-exporter.js');
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const m = storage.createProject({ title: 'QA montagem', resolution: '720p', fps: 30 }), mid = m.id;
    // quatro "planos" distinguíveis pela cor, sem áudio
    const colors = [['plano-a', '0xc0392b'], ['plano-b', '0x27ae60'], ['plano-c', '0x2980b9'], ['plano-d', '0xf1c40f']];
    for (const [name, c] of colors) { const f = path.join(TMP, `${name}.mp4`); ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${c}:s=640x360:r=30:d=30`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f]); await media.importLocalMedia(mid, f, { targetName: `${name}.mp4` }); }
    const sug = await executeDepthTool('edit_brief', { projectId: mid, action: 'suggest' });
    assert.equal(sug.candidates[0].genre, 'montage', 'material sem áudio nenhum → montagem'); assert.equal(sug.measured.videoFiles, 4);
    const brief = await executeDepthTool('edit_brief', { projectId: mid, action: 'set', genre: 'montage', level: 'polished', approach: 'crescendo' });
    assert.ok(brief.profile.path.some(s => /montage action=build/.test(s.do)));
    const dry = await executeDepthTool('montage', { projectId: mid, action: 'build', music: 'bed-drive', duration: 24, dryRun: true });
    assert.ok(dry.dryRun && dry.bpm === 100 && te.getTimeline(mid).clips.length === 0, 'dryRun não altera');
    const r = await executeDepthTool('montage', { projectId: mid, action: 'build', music: 'bed-drive', duration: 24, pattern: 'crescendo' });
    assert.ok(r.ok && r.shots >= 10 && r.bpm === 100);
    const tl = te.getTimeline(mid), beat = 0.6;
    const v = tl.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start);
    assert.equal(v.length, r.shots);
    assert.ok(v.every(c => Math.abs(c.start / beat - Math.round(c.start / beat)) < 1e-3), 'todo corte numa batida');
    assert.ok(v.every((c, i) => !i || Math.abs(v[i - 1].start + v[i - 1].duration - c.start) < 1e-3), 'sem buracos');
    const beatsPer = v.map(c => Math.round(c.duration / beat));
    assert.ok(beatsPer[0] === 4 && beatsPer.includes(2) && beatsPer.includes(1) && beatsPer[beatsPer.length - 1] >= 2, `padrão crescendo (${beatsPer.join(',')})`);
    assert.ok(v.every(c => c.audio.muted === true), 'som das fontes mudo');
    assert.ok(new Set(v.filter(c => c.mediaName === 'plano-a.mp4').map(c => c.inPoint)).size > 1, 'trechos diferentes da mesma fonte');
    assert.ok(tl.clips.some(c => c.trackId === 'a2' && /^lib-bed-drive/.test(c.mediaName)), 'trilha na faixa de música');
    assert.equal(tl.settings.beatGrid.bpm, 100);
    assert.ok(v.filter(c => c.keyframes?.scale?.length).length >= 2, 'avanço lento nos planos de 2+ tempos');
    await assert.rejects(() => executeDepthTool('montage', { projectId: mid, action: 'build', music: 'bed-drive', duration: 24 }), /já tem clipes/);
    // a régua do gênero: batida e duração de plano passam; nada de CTA/fala cobrado
    const a = await executeDepthTool('retention', { projectId: mid, action: 'audit' });
    const st = id => a.checks.find(c => c.id === id)?.status;
    assert.equal(a.genre, 'montage'); assert.equal(st('BEAT_SYNC'), 'pass'); assert.equal(a.measured.beatSync.share, 1); assert.equal(st('SHOT_LENGTH'), 'pass');
    assert.equal(a.verdict, 'ready', JSON.stringify(a.checks.filter(c => c.status === 'warn').map(c => c.id)));
    const sa = req('src/core/audio/sound-design-service.js').soundDesignService.audit(mid);
    assert.ok(!sa.issues.some(i => i.code === 'NO_MUSIC_BED' && i.severity === 'warning'), 'trilha presente');
    // quadros reais: a cor muda exatamente em cada corte e se mantém dentro do plano
    const mean = async t => { const s = await renderStill(mid, te.getTimeline(mid), t, { width: 160, format: 'png' }), img = await loadImage(s.buffer), cv = createCanvas(img.width, img.height), cx = cv.getContext('2d'); cx.drawImage(img, 0, 0); const d = cx.getImageData(0, 0, img.width, 40).data; let R = 0, G = 0, B = 0; for (let i = 0; i < d.length; i += 4) { R += d[i]; G += d[i + 1]; B += d[i + 2]; } const n = d.length / 4; return [R / n, G / n, B / n]; };
    const dist = (x, y) => Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
    let checked = 0;
    for (const i of [1, 2, 4, 7, v.length - 1]) {
      const cut = v[i].start, pre = await mean(cut - 0.07), post = await mean(cut + 0.07), hold = await mean(Math.min(cut + v[i].duration - 0.07, cut + 0.4));
      assert.ok(dist(pre, post) > 60, `a imagem troca no corte de ${cut} s`); assert.ok(dist(post, hold) < 25, `e se mantém dentro do plano`); checked++;
    }
    // desloca dois cortes à mão; a auditoria aponta e o snap devolve à grade
    te.applyOperations(mid, [{ type: 'trim', clipId: v[2].id, duration: +(v[2].duration + 0.2).toFixed(3) }, { type: 'trim', clipId: v[3].id, start: +(v[3].start + 0.2).toFixed(3), inPoint: +(v[3].inPoint + 0.2).toFixed(3), duration: +(v[3].duration - 0.2).toFixed(3) }], { client: 'qa' });
    assert.ok((await executeDepthTool('retention', { projectId: mid, action: 'audit' })).measured.beatSync.share < 1);
    const sn = await executeDepthTool('montage', { projectId: mid, action: 'snap' });
    assert.equal(sn.moved, 1);
    assert.equal((await executeDepthTool('retention', { projectId: mid, action: 'audit' })).measured.beatSync.share, 1);
    if (process.argv.includes('--keep')) {
      const times = v.slice(0, 12).map(c => +(c.start + c.duration / 2).toFixed(2)), sheet = createCanvas(4 * 320, Math.ceil(times.length / 4) * 180), sx = sheet.getContext('2d');
      for (const [i, t] of times.entries()) { const s = await renderStill(mid, te.getTimeline(mid), t, { width: 320, format: 'png' }); sx.drawImage(await loadImage(s.buffer), (i % 4) * 320, Math.floor(i / 4) * 180, 320, 180); sx.fillStyle = 'rgba(0,0,0,.6)'; sx.fillRect((i % 4) * 320, Math.floor(i / 4) * 180, 150, 24); sx.fillStyle = '#fff'; sx.font = 'bold 15px sans-serif'; sx.fillText(`${v[i].start.toFixed(1)} s · ${beatsPer[i]} tempo(s)`, (i % 4) * 320 + 6, Math.floor(i / 4) * 180 + 17); }
      fs.writeFileSync(path.join(keepDir(), 'montage-look.jpg'), sheet.toBuffer('image/jpeg', 88));
    }
    return { shots: r.shots, bpm: r.bpm, pattern: beatsPer.join(','), beatSync: 1, cutsChecked: checked };
  });

  await check('gênero × nível no projeto real: o mesmo corte de apresentador muda de veredito com o brief (clean × produced) e o som acompanha', async () => {
    // pid: a gravação de apresentador já reenquadrada pelas verificações acima
    const sd = req('src/core/audio/sound-design-service.js').soundDesignService;
    await executeDepthTool('edit_brief', { projectId: pid, action: 'set', genre: 'short', level: 'produced' });
    const full = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
    const soundFull = sd.audit(pid);
    await executeDepthTool('edit_brief', { projectId: pid, action: 'set', level: 'clean' });
    const clean = await executeDepthTool('retention', { projectId: pid, action: 'audit' });
    const soundClean = sd.audit(pid);
    assert.equal(full.genre, 'short'); assert.equal(clean.level, 'clean');
    assert.ok(full.summary.warn > clean.summary.warn, `produzido cobra mais que corte limpo (${full.summary.warn} > ${clean.summary.warn})`);
    assert.ok(clean.checks.filter(c => c.status === 'na').length >= 5 && clean.checks.some(c => c.id === 'DEAD_AIR' && c.status !== 'na'), 'corte limpo ainda confere a fala');
    assert.equal(soundFull.verdict, 'needs-sound'); assert.equal(soundClean.verdict, 'ready');
    return { produced: { warn: full.summary.warn, sound: soundFull.verdict }, clean: { warn: clean.summary.warn, na: clean.checks.filter(c => c.status === 'na').length, sound: soundClean.verdict } };
  });

  // WAV mono 16 bits a partir de amostras em ponto flutuante (trilhas e vozes sintéticas com gabarito)
  const writeWav = (file, x, rate) => { const b = Buffer.alloc(44 + x.length * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(x.length * 2, 40); for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32000), 44 + i * 2); fs.writeFileSync(file, b); };

  await check('montagem com o melhor trecho: andamento MEDIDO no arquivo, olheiro aponta a tela preta, select=best a evita e select=spread não', async () => {
    const m = storage.createProject({ title: 'QA olheiro', resolution: '720p', fps: 30 }), mid = m.id;
    // trilha de nome neutro (BPM desconhecido do catálogo): bumbo a 110 BPM começando em 0,30 s
    const rate = 22050, bpm = 110, x = new Float32Array(rate * 30); let seed = 5; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5;
    for (let i = 0; i < x.length; i++) x[i] = rnd() * 0.01;
    for (let t = 0.3; t < 30; t += 60 / bpm) { const a = Math.round(t * rate); for (let i = 0; i < rate * 0.12 && a + i < x.length; i++) x[a + i] += Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-i / 600)) * i / rate) * Math.exp(-i / 1000) * 0.8; }
    const wav = path.join(TMP, 'trilha.wav'); writeWav(wav, x, rate); await media.importLocalMedia(mid, wav, { targetName: 'trilha.wav' });
    // duas fontes: uma boa inteira; outra com 12 s de tela preta no começo (tampa da lente)
    const good = path.join(TMP, 'boa.mp4'), cap = path.join(TMP, 'tampa.mp4');
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', good]);
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=640x360:r=30', '-t', '30', '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='lt(t,12)'", '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', cap]);
    await media.importLocalMedia(mid, good, { targetName: 'boa.mp4' }); await media.importLocalMedia(mid, cap, { targetName: 'tampa.mp4' });
    await executeDepthTool('edit_brief', { projectId: mid, action: 'set', genre: 'montage', level: 'polished' });
    const g = await executeDepthTool('montage', { projectId: mid, action: 'grid', music: 'trilha.wav', dryRun: true });
    assert.equal(g.grid.source, 'detectado'); assert.ok(Math.abs(g.grid.bpm - bpm) < 0.6 && g.grid.confidence > 0.8 && g.measured.stable, JSON.stringify(g.grid));
    const beat = 60 / g.grid.bpm, ph = (((g.grid.offset - 0.3) % beat) + beat) % beat;
    assert.ok(Math.min(ph, beat - ph) < 0.04, 'a fase medida cai no bumbo (' + g.grid.offset + ')');
    const sc = await executeDepthTool('montage', { projectId: mid, action: 'scout' });
    const sGood = sc.sources.find(s => s.mediaName === 'boa.mp4'), sCap = sc.sources.find(s => s.mediaName === 'tampa.mp4');
    assert.ok(sCap.weak.some(w => w.why.includes('tela preta') && w.start < 1 && w.end > 10) && sCap.usable < sGood.usable - 0.2, JSON.stringify({ cap: sCap.usable, good: sGood.usable, weak: sCap.weak }));
    assert.ok(sCap.best.every(b => b.start >= 12), 'os melhores trechos da fonte ficam depois da tela preta');
    const spread = await executeDepthTool('montage', { projectId: mid, action: 'build', music: 'trilha.wav', duration: 20, select: 'spread' });
    const capIn = () => te.getTimeline(mid).clips.filter(c => c.trackId === 'v1' && c.mediaName === 'tampa.mp4').map(c => c.inPoint);
    assert.ok(capIn().some(t => t < 11), 'sem olhar o material, a tela preta entra na montagem');
    const best = await executeDepthTool('montage', { projectId: mid, action: 'build', music: 'trilha.wav', duration: 20, select: 'best', replace: true });
    assert.equal(best.selection.mode, 'best'); assert.ok(best.selection.scored === best.shots && best.selection.meanScore > 0.4);
    assert.ok(capIn().length >= 3 && capIn().every(t => t >= 12), 'com o olheiro, nenhum plano sai da tela preta (' + capIn().join(', ') + ')');
    // quadros reais: nenhum plano preto, e os cortes caem nas batidas medidas
    const { renderStill } = req('src/core/export/frame-exporter.js'), { loadImage, createCanvas } = require('@napi-rs/canvas');
    const tl = te.getTimeline(mid), v = tl.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start);
    let dark = 0;
    for (const c of v) { const s = await renderStill(mid, tl, c.start + c.duration / 2, { width: 160, format: 'png' }), img = await loadImage(s.buffer), cv = createCanvas(img.width, img.height), cx = cv.getContext('2d'); cx.drawImage(img, 0, 0); const d = cx.getImageData(0, 0, img.width, img.height).data; let L = 0; for (let i = 0; i < d.length; i += 4) L += d[i] + d[i + 1] + d[i + 2]; if (L / (d.length / 4) / 3 < 12) dark++; }
    assert.equal(dark, 0, 'nenhum plano preto nos quadros renderizados');
    const a = await executeDepthTool('retention', { projectId: mid, action: 'audit' });
    assert.equal(a.measured.beatSync.share, 1); assert.ok(Math.abs(a.measured.beatSync.bpm - bpm) < 0.6);
    return { bpm: g.grid.bpm, offset: g.grid.offset, usable: { boa: sGood.usable, tampa: sCap.usable }, shots: best.shots, meanScore: best.selection.meanScore, spreadShots: spread.shots };
  });

  await check('falantes no arquivo: duas vozes sintéticas alternadas são separadas pelo áudio e os turnos batem com o gabarito', async () => {
    const s = storage.createProject({ title: 'QA falantes', resolution: '720p', fps: 30 }), sid = s.id;
    // "voz": harmônicos de uma fundamental com envelope de formantes próprio, modulados em sílabas (4/s)
    const rate = 16000, truth = [[0, 9, 0], [9, 17, 1], [17, 27, 0], [27, 36, 1], [36, 44, 0]], x = new Float32Array(rate * 44);
    const voices = [{ f0: 112, formants: [[600, 1], [1100, 0.5], [2500, 0.25]] }, { f0: 215, formants: [[850, 1], [1900, 0.7], [3100, 0.4]] }];
    let seed = 9; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5;
    for (const [a, b, who] of truth) {
      const vo = voices[who]; let ph = 0;
      for (let i = Math.round(a * rate); i < Math.round(b * rate); i++) {
        const t = i / rate, f = vo.f0 * (1 + 0.04 * Math.sin(2 * Math.PI * 0.7 * t)); ph += f / rate;
        const syll = Math.max(0, Math.sin(2 * Math.PI * 2 * (t - a))) ** 0.6, edge = Math.min(1, (t - a) * 6, (b - t) * 6);
        let y = 0; for (let h = 1; h * f < 3800; h++) { let g = 0; for (const [fc, amp] of vo.formants) g += amp * Math.exp(-(((h * f - fc) / 220) ** 2)); y += (g + 0.03) * Math.sin(2 * Math.PI * h * ph); }
        x[i] = y * 0.22 * syll * edge + rnd() * 0.004;
      }
    }
    const wav = path.join(TMP, 'vozes.wav'), mp4 = path.join(TMP, 'conversa.mp4'); writeWav(wav, x, rate);
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=44', '-i', wav, '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', mp4]);
    await media.importLocalMedia(sid, mp4, { targetName: 'conversa.mp4' });
    te.applyOperations(sid, [{ type: 'addMedia', clipId: 'conv', mediaName: 'conversa.mp4', trackId: 'v1', start: 0, inPoint: 0, duration: 44 }], { client: 'qa' });
    await executeDepthTool('edit_brief', { projectId: sid, action: 'set', genre: 'podcast', level: 'polished' });
    const d = await executeDepthTool('speakers', { projectId: sid, action: 'detect', mediaName: 'conversa.mp4', faces: false });
    assert.equal(d.speakers.length, 2, JSON.stringify(d.evidence.voice)); assert.ok(d.evidence.voice.silhouette >= 0.25);
    const low = d.speakers.slice().sort((p, q) => p.pitchHz - q.pitchHz);
    assert.ok(Math.abs(low[0].pitchHz - 112) < 12 && Math.abs(low[1].pitchHz - 215) < 20, 'altura de cada voz (' + low.map(p => p.pitchHz).join(', ') + ' Hz)');
    assert.equal(d.turns.length, truth.length, JSON.stringify(d.turns));
    const worst = Math.max(...truth.slice(1).map(([a], i) => Math.abs(d.turns[i + 1].start - a)));
    assert.ok(worst <= 1, 'fronteiras de turno a menos de 1 s do gabarito (pior: ' + worst.toFixed(2) + ' s)');
    assert.ok(d.turns.every((t, i) => !i || t.speaker !== d.turns[i - 1].speaker));
    // sem rosto associado, o enquadramento não inventa posição: pede as regiões
    const fr = await executeDepthTool('speakers', { projectId: sid, action: 'frame', dryRun: true });
    assert.ok(!fr.plan.length && fr.skipped.some(k => /regions/.test(k.why)));
    // fonte pequena demais para o quadro: o plano individual não existe e a ferramenta diz por quê (sem keyframes inúteis)
    const small = storage.createProject({ title: 'QA falantes fonte pequena', resolution: '1080p', fps: 30 }), smid = small.id, lowres = path.join(TMP, 'conversa-baixa.mp4');
    ff(['-v', 'error', '-y', '-i', mp4, '-t', '20', '-vf', 'scale=480:270', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'copy', lowres]);
    await media.importLocalMedia(smid, lowres, { targetName: 'conversa-baixa.mp4' });
    te.applyOperations(smid, [{ type: 'addMedia', clipId: 'low', mediaName: 'conversa-baixa.mp4', trackId: 'v1', start: 0, inPoint: 0, duration: 20 }], { client: 'qa' });
    await executeDepthTool('speakers', { projectId: smid, action: 'set', mediaName: 'conversa-baixa.mp4', turns: [{ start: 0, end: 9, speaker: 'S1' }, { start: 9, end: 17, speaker: 'S2' }], regions: { S1: { x: 0.15, y: 0.3, w: 0.1, h: 0.18 }, S2: { x: 0.72, y: 0.3, w: 0.1, h: 0.18 } } });
    const lowFr = await executeDepthTool('speakers', { projectId: smid, action: 'frame' });
    assert.ok(!lowFr.applied && lowFr.skipped.some(k => /não tem pixels/.test(k.why)) && !te.getTimeline(smid).clips[0].keyframes?.scale?.length, JSON.stringify(lowFr));
    await executeDepthTool('speakers', { projectId: sid, action: 'set', mediaName: 'conversa.mp4', regions: { [low[0].id]: { x: 0.15, y: 0.3, w: 0.1, h: 0.18 }, [low[1].id]: { x: 0.72, y: 0.3, w: 0.1, h: 0.18 } } });
    const ap = await executeDepthTool('speakers', { projectId: sid, action: 'frame' });
    assert.ok(ap.plan.filter(p => p.framing !== 'aberto').length >= 4);
    const a = await executeDepthTool('retention', { projectId: sid, action: 'audit' });
    assert.equal(a.checks.find(c => c.id === 'SPEAKER_FRAMING').status, 'pass');
    return { speakers: d.speakers.map(p => ({ id: p.id, hz: p.pitchHz, share: p.share })), silhouette: d.evidence.voice.silhouette, worstBoundary: +worst.toFixed(2), framed: ap.plan.length };
  });

  console.log(`\n${n} verificações com render passaram.`);
  process.exit(0);
}
main().catch(e => { console.error(`FALHOU: ${e.stack || e.message}`); process.exit(1); });
