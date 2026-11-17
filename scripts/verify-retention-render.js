#!/usr/bin/env node
'use strict';
/**
 * Verificação lenta (ffmpeg + render no Chromium isolado) da camada de retenção e do kit 3:
 *   1. projeto descartável com uma "gravação" sintética e transcrição: retention audit → reframe (dryRun e
 *      aplicado) → audit de novo; confere que os punch-ins viram keyframes válidos e que o aviso de cortes some;
 *   2. composições autorais de prova (scripts/fixtures/kit3-showcase.html em Canvas 2D e stage3d-showcase.html
 *      em Three.js com tela viva) renderizadas pelo Creative Engine real, com a medição de acabamento visual.
 * Armazenamento temporário; nada toca projetos reais. Uso: node scripts/verify-retention-render.js [--keep]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-retention-render-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'storage');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '..');
const req = p => require(path.join(ROOT, p));
const { storage } = req('src/core/storage.js');
const { timelineEngine: te } = req('src/core/timeline-engine.js');
const { mediaService: media } = req('src/core/media-service.js');
const { mediaIntelligenceService: mi } = req('src/core/media-intelligence-service.js');
const { creativeEngine } = req('src/core/creative-engine.js');
const { getToolCapabilities } = req('src/integrations/tool-locator.js');
const { executeDepthTool } = req('src/mcp/tools/depth.js');
const { visualCraft } = req('src/core/visual-craft.js');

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
    if (process.argv.includes('--keep')) { const out = path.join(ROOT, '.qa', 'kit3-showcase.mp4'); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.copyFileSync(r.videoPath, out); }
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
    if (process.argv.includes('--keep')) fs.copyFileSync(r.videoPath, path.join(ROOT, '.qa', 'stage3d-showcase.mp4'));
    return { frames: r.frameCount, renderSeconds: r.renderSeconds, craft: craft.verdict, warn: craft.checks.filter(c => c.status === 'warn').map(c => c.id) };
  });

  console.log(`\n${n} verificações com render passaram.`);
  if (!process.argv.includes('--keep')) fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
}
main().catch(e => { console.error(`FALHOU: ${e.stack || e.message}`); process.exit(1); });
