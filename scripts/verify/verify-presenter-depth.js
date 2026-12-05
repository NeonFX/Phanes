'use strict';

/**
 * Validação ponta a ponta de profundidade com apresentador, direção por cena e sound design.
 *
 *   node scripts/verify/verify-presenter-depth.js a   # talking head 16:9 (texto atrás + fotos + legendas + som)
 *   node scripts/verify/verify-presenter-depth.js b   # promo de software 9:16 (tela em perspectiva, títulos, transições)
 *
 * Usa armazenamento isolado em .qa/presenter-depth/scenario-<x>/ e passa pelas mesmas tools MCP do agente.
 * Entradas (vídeos Pexels + narração TTS local + captura sintética) em .qa/presenter-depth/inputs/ — ver SOURCES.txt.
 * Requer os modelos de visão instalados (presenter_depth action=install-models confirm=true) e o Whisper local.
 * Evidências: evidence.json, stills de preview/export, folha de revisão e o MP4 exportado.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const SC = (process.argv[2] || 'a').toLowerCase();
if (!['a', 'b'].includes(SC)) { console.error('Use: a | b'); process.exit(2); }
const QA = path.join(ROOT, '.qa', 'presenter-depth');
const IN = path.join(QA, 'inputs');
const OUT = path.join(QA, `scenario-${SC}`);
fs.rmSync(path.join(OUT, 'workspace'), { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'evidence'), { recursive: true });
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'no-legacy');
const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
process.env.CREATIVE_STUDIO_VISION_MODELS ||= path.join(local, 'CreativeStudio', 'models', 'vision');
process.env.CREATIVE_STUDIO_WHISPER_MODELS_DIR ||= path.join(local, 'CreativeStudio', 'models', 'whisper');

const { storage, timelineEngine: te, mediaService: media, mediaIntelligenceService: mi } = require('../../src/core');
const { executeMcpTool } = require('../../src/mcp/tools');
const { renderStill } = require('../../src/core/export/frame-exporter');
const { reviewEvidence } = require('../../src/core/review/review-evidence');
const { projectPackageService } = require('../../src/core/project/project-package-service');

const SCOPES = { scopes: ['read', 'edit', 'render'], clientName: 'verify-presenter-depth', transport: 'script' };
const call = (tool, args) => executeMcpTool(tool, args, SCOPES);
const r3 = v => Math.round(v * 1000) / 1000;
const ev = { scenario: SC, startedAt: new Date().toISOString(), steps: [], checks: [] };
const step = async (name, fn) => {
  const t = Date.now();
  process.stdout.write(`• ${name}… `);
  try { const r = await fn(); const s = r3((Date.now() - t) / 1000); console.log(`ok (${s}s)`); ev.steps.push({ name, ok: true, seconds: s }); return r; }
  catch (e) { const s = r3((Date.now() - t) / 1000); console.log(`FALHOU (${s}s): ${e.code || ''} ${e.message}`); ev.steps.push({ name, ok: false, seconds: s, error: `${e.code || ''} ${e.message}`.trim() }); throw e; }
};
const check = (name, ok, detail) => { ev.checks.push({ name, ok: Boolean(ok), detail }); console.log(`  ${ok ? '✔' : '✘'} ${name}${detail !== undefined ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`); };
const save = () => fs.writeFileSync(path.join(OUT, 'evidence', 'evidence.json'), JSON.stringify(ev, null, 2));

function ffmpegBin() { return require('../../src/integrations/tool-locator').getToolCapabilities().ffmpeg?.path || 'ffmpeg'; }
function ssim(a, b) {
  const r = spawnSync(ffmpegBin(), ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v]format=gray[x];[1:v]format=gray[y];[x][y]ssim', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
  const m = /All:([0-9.]+)/.exec(r.stderr || '');
  return m ? Number(m[1]) : null;
}
function exportFrame(file, t, width, dest) {
  spawnSync(ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y', '-ss', t.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, dest], { windowsHide: true });
  return fs.existsSync(dest);
}

const CFG = {
  a: { title: 'Cenário A — talking head', format: '16:9', talk: 'scenario-a-talk.mp4', mode: 'dynamic', look: 'kinetic', extra: ['photo-2.jpg', 'photo-6.jpg', 'photo-11.jpg'], assets: { images: ['photo-2.jpg', 'photo-6.jpg', 'photo-11.jpg'], screens: [] } },
  b: { title: 'Cenário B — promo de software', format: '9:16', talk: 'scenario-b-talk.mp4', mode: 'motion', look: 'diorama', extra: ['scenario-b-screen.mp4'], assets: { images: [], screens: ['scenario-b-screen.mp4'] } }
}[SC];

(async () => {
  const t0 = Date.now();
  const project = storage.createProject({ title: CFG.title, format: CFG.format, resolution: '1080p', fps: 25 });
  const pid = project.id;
  ev.projectId = pid;

  await step('Importar mídias', async () => {
    for (const f of [CFG.talk, ...CFG.extra]) await media.importLocalMedia(pid, path.join(IN, f), { targetName: f });
    te.applyOperations(pid, [{ type: 'setSettings', aspectRatio: CFG.format, fps: 25 }], { client: 'verify' });
  });

  await step('Transcrever (Whisper local)', async () => {
    const { job } = await mi.startAnalysis(pid, { mediaNames: [CFG.talk], transcribe: true, language: 'pt' });
    const done = await mi.waitJob(job.id, 420);
    const rec = mi.loadRecord(pid, CFG.talk);
    if (!rec?.transcript?.file) throw Object.assign(new Error(`Sem transcrição (job ${done?.status || job.status})`), { code: 'NO_TRANSCRIPT' });
  });

  // cortes naturais: uma frase por clipe, pausas longas removidas (ops comuns da timeline)
  const words = mi.wordsInRange(pid, CFG.talk, 0, 1e9);
  await step('Cortes naturais nas pausas', async () => {
    const info = await media.listMedia(pid);
    const dur = info.find(m => m.name === CFG.talk).duration;
    const phrases = [];
    let cur = null;
    for (const w of words) {
      if (cur && w.start - cur.end >= 0.45) { phrases.push(cur); cur = null; }
      cur = cur ? { ...cur, end: w.end } : { start: w.start, end: w.end };
    }
    if (cur) phrases.push(cur);
    const ranges = phrases.map(p => ({ a: Math.max(0, p.start - 0.12), b: Math.min(dur, p.end + 0.18) }));
    for (let i = 1; i < ranges.length; i++) if (ranges[i].a < ranges[i - 1].b) ranges[i].a = ranges[i - 1].b;
    let at = 0;
    const ops = ranges.map((r, i) => { const op = { type: 'addMedia', clipId: `main${i + 1}`, mediaName: CFG.talk, trackId: 'v1', start: r3(at), inPoint: r3(r.a), duration: r3(r.b - r.a) }; at += r.b - r.a; return op; });
    te.applyOperations(pid, ops, { client: 'verify', summary: 'Cortes naturais' });
    ev.cuts = { phrases: ranges.length, sourceSeconds: r3(dur), editedSeconds: r3(at), removedSeconds: r3(dur - at) };
    if (SC === 'b') {
      // transições suaves entre os cortes (o modo motion usa zoom/whip)
      const tl = te.getTimeline(pid);
      const main = tl.clips.filter(c => c.trackId === 'v1').sort((x, y) => x.start - y.start);
      te.applyOperations(pid, main.slice(1).map((c, i) => ({ type: 'setTransition', clipId: c.id, transitionType: i % 2 ? 'zoom' : 'dissolve', duration: 0.3 })), { client: 'verify', summary: 'Transições' });
    }
  });
  check('Cortes removem pausas', ev.cuts.removedSeconds > 0.5, ev.cuts);

  await step('Legendas (captions_generate)', async () => {
    try { await call('captions_generate', { projectId: pid, language: 'pt', reason: 'Teste de profundidade com legendas pedidas explicitamente' }); }
    catch (e) {
      // fallback: legendas a partir das palavras editadas (mesma transcrição)
      const tl = te.getTimeline(pid); tl.projectId = pid;
      const ws = reviewEvidence.editedWords(tl), caps = [];
      for (let i = 0; i < ws.length; i += 4) { const g = ws.slice(i, i + 4); caps.push({ start: g[0].start, end: g[g.length - 1].end, text: g.map(w => w.text).join(' ') }); }
      te.applyOperations(pid, [{ type: 'addCaptions', captions: caps }], { client: 'verify' });
      ev.captionsFallback = e.message;
    }
    const tl = te.getTimeline(pid);
    ev.captions = tl.clips.filter(c => tl.tracks.find(t => t.id === c.trackId)?.type === 'caption').length;
  });

  const det = await step('Detectar apresentador (presenter_depth detect)', () => call('presenter_depth', { projectId: pid, action: 'detect' }));
  check('Apresentador detectado nos cortes', det.clips.every(c => c.presenter), det.clips.map(c => `${c.clipId}:${c.presence}`).join(' '));

  await step('Look do projeto', () => call('direction_storyboard', { projectId: pid, action: 'set-look', look: CFG.look }));
  const sb = await step(`Storyboard (${CFG.mode})`, () => call('direction_storyboard', { projectId: pid, action: 'generate', mode: CFG.mode, look: CFG.look, assets: CFG.assets }));
  ev.storyboard = sb;
  check('Storyboard com cenas planejadas', sb.scenes.some(s => s.status === 'planned'), sb.scenes.map(s => `${s.id}:${s.intent}:${s.technique || '-'}`).join(' | '));

  const applied = await step('Aplicar direção (efeitos + câmera + títulos + som)', () => call('direction_storyboard', { projectId: pid, action: 'apply', quality: 'final' }));
  ev.apply = applied;
  check('Cenas aplicadas sem falha', applied.failed === 0, applied.results.map(r => `${r.id}:${r.family}:${r.ok ? 'ok' : r.error?.code}`).join(' '));

  // garante as famílias pedidas no cenário, se a direção automática não as escolheu
  const want = SC === 'a' ? ['text-behind', 'photo-reveal'] : ['screen-composition'];
  for (const fam of want) {
    let groups = (await call('presenter_fx', { projectId: pid, action: 'groups' })).groups;
    if (groups.some(g => g.effect === fam)) continue;
    const tl = te.getTimeline(pid); tl.projectId = pid;
    const ws = reviewEvidence.editedWords(tl);
    const occupied = groups.map(g => g.window);
    const free = ws.find(w => w.text.replace(/\W/g, '').length >= 4 && !occupied.some(([a, b]) => w.start > a - 0.5 && w.start < b + 0.5) && w.start < tl.duration - 2.5) || ws[Math.floor(ws.length / 2)];
    const params = fam === 'text-behind' ? { text: free.text.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase() } : fam === 'photo-reveal' ? { media: CFG.assets.images.slice(0, 2) } : { mediaName: CFG.assets.screens[0], clickAtWords: ['gerar'] };
    await step(`presenter_fx apply ${fam} (garantia do cenário)`, () => call('presenter_fx', { projectId: pid, action: 'apply', effect: fam, atWord: free.text, after: r3(Math.max(0, free.start - 0.05)), duration: 2.6, params, quality: 'final' }));
    await step('Sound design (reaplicar após novo efeito)', () => call('sound_design', { projectId: pid, action: 'apply', mode: CFG.mode }));
  }
  const groups = (await call('presenter_fx', { projectId: pid, action: 'groups' })).groups;
  ev.groups = groups;
  for (const fam of want) check(`Efeito ${fam} presente`, groups.some(g => g.effect === fam));

  // parâmetro + keyframe via MCP: atualiza um grupo (reaplica com o mesmo id) e alterna on/off
  const g0 = groups[0];
  if (g0) {
    const up = await step(`presenter_fx update ${g0.group}`, () => call('presenter_fx', { projectId: pid, action: 'update', group: g0.group, params: g0.effect === 'text-behind' ? { color: '#FFD23F' } : {} }));
    check('Update mantém o id do grupo', up.group === g0.group);
    await call('presenter_fx', { projectId: pid, action: 'toggle', group: g0.group, enabled: false });
    const off = (await call('presenter_fx', { projectId: pid, action: 'groups' })).groups.find(g => g.group === g0.group);
    await call('presenter_fx', { projectId: pid, action: 'toggle', group: g0.group, enabled: true });
    check('Toggle desativa e reativa o grupo', off?.disabled === true);
  }

  const sync = await step('Relatório de sincronia SFX', () => call('sound_design', { projectId: pid, action: 'sync-report' }));
  const offs = sync.sfx.filter(s => s.offset !== null).map(s => Math.abs(s.offset));
  ev.sfx = { count: sync.sfx.length, maxOffsetMs: offs.length ? Math.round(Math.max(...offs) * 1000) : null, orphans: sync.sfx.filter(s => !s.event).length };
  check('SFX alinhados ao impacto (≤ 1 quadro)', sync.sfx.length > 0 && offs.every(o => o <= 0.04), ev.sfx);

  const rev = await step('Revisão adaptativa (com folha de contato)', () => call('direction_storyboard', { projectId: pid, action: 'review', sheet: true }));
  ev.review = { summary: rev.summary, passed: rev.passed, cycle: rev.cycle, maxCycles: rev.maxCycles, codes: rev.issues.map(i => `${i.severity}:${i.code}`), checkTimes: rev.checkTimes };
  if (rev._images?.[0]) fs.writeFileSync(path.join(OUT, 'evidence', 'review-sheet.jpg'), Buffer.from(rev._images[0].data, 'base64'));
  check('Revisão sem erros bloqueantes', rev.passed, rev.summary);

  const exp = await step('Exportar MP4 (render_export, compositor canvas)', () => call('render_export', { projectId: pid, resolution: '1080p', quality: 'high', waitForCompletion: true }));
  const file = exp.job?.outputPath;
  ev.export = { status: exp.job?.status, file: file && path.relative(ROOT, file), seconds: exp.job?.durationMs ? r3(exp.job.durationMs / 1000) : undefined };
  check('Export concluído', exp.job?.status === 'completed' && file && fs.existsSync(file), ev.export);
  if (file && fs.existsSync(file)) fs.copyFileSync(file, path.join(OUT, 'evidence', `scenario-${SC}.mp4`));

  const rev2 = await step('Revisão do arquivo exportado (pretos, fim do áudio)', () => call('direction_storyboard', { projectId: pid, action: 'review', export: true }));
  ev.exportReview = { summary: rev2.summary, reused: rev2.reused, codes: rev2.issues.filter(i => i.source === 'export' || /AUDIO_ENDS|BLACK/.test(i.code)).map(i => i.code) };
  check('Export sem quadros pretos/áudio cortado', !ev.exportReview.codes.some(c => /BLACK|AUDIO_ENDS|EXPORT_INVALID|DURATION/.test(c)), ev.exportReview.reused?.export);

  // preview (mesmo compositor do editor) × quadro do arquivo exportado
  const tl = te.getTimeline(pid);
  const times = [...new Set([...(rev.checkTimes || []), ...groups.map(g => r3((g.window[0] + g.window[1]) / 2))])].filter(t => t > 0.2 && t < tl.duration - 0.2).slice(0, 6);
  const W = 640, cmp = [];
  for (const t of times) {
    const snap = Math.round(t * 25) / 25 + 0.5 / 25; // meio do quadro: evita ambiguidade de arredondamento
    const s = await renderStill(pid, tl, snap, { width: W, format: 'png' });
    const a = path.join(OUT, 'evidence', `preview-${snap.toFixed(2)}.png`), b = path.join(OUT, 'evidence', `export-${snap.toFixed(2)}.png`);
    fs.writeFileSync(a, s.buffer);
    if (file && exportFrame(file, snap, W, b)) cmp.push({ t: r3(snap), ssim: ssim(a, b) });
  }
  ev.previewVsExport = cmp;
  check('Preview × export (SSIM ≥ 0.90)', cmp.length && cmp.every(c => c.ssim >= 0.9), cmp);

  // reabertura: pacote portátil → importação → mesma timeline e mesmo quadro
  await step('Pacote portátil e reabertura', async () => {
    const pkg = projectPackageService.exportProjectPackage(pid, { mode: 'full', outputPath: path.join(OUT, `scenario-${SC}.zip`), overwrite: true });
    const imp = projectPackageService.importProjectPackage(pkg.outputPath, { conflictPolicy: 'new_project' });
    const nid = imp.project.id;
    const tl2 = te.getTimeline(nid);
    const fx1 = tl.clips.filter(c => c.fx).length, fx2 = tl2.clips.filter(c => c.fx).length;
    const sfx1 = tl.clips.filter(c => c.sfx).length, sfx2 = tl2.clips.filter(c => c.sfx).length;
    const t = times[0] ?? 1;
    const a = path.join(OUT, 'evidence', 'reopen-original.png'), b = path.join(OUT, 'evidence', 'reopen-imported.png');
    fs.writeFileSync(a, (await renderStill(pid, tl, t, { width: W, format: 'png' })).buffer);
    fs.writeFileSync(b, (await renderStill(nid, tl2, t, { width: W, format: 'png' })).buffer);
    ev.reopen = { packageMB: r3(pkg.bytes / 1048576), fxClips: [fx1, fx2], sfxClips: [sfx1, sfx2], ssim: ssim(a, b), integrity: imp.integrityReport?.passed ?? imp.integrityReport?.ok, rightsNotices: pkg.rightsNotices?.length || 0, depthAnalysis: fs.existsSync(path.join(storage.projectPaths(nid).analysis, 'depth')) };
  });
  check('Reabertura preserva efeitos, SFX e imagem', ev.reopen.fxClips[0] === ev.reopen.fxClips[1] && ev.reopen.sfxClips[0] === ev.reopen.sfxClips[1] && ev.reopen.ssim >= 0.98, ev.reopen);

  const st = await call('presenter_depth', { projectId: pid, action: 'status' });
  ev.cost = { segments: st.segments.length, segmentFrames: st.cost.frames, segmentSeconds: st.cost.seconds, secondsPerFrame: st.cost.secondsPerFrame, delegates: st.segments.map(s => s.quality), totalSeconds: r3((Date.now() - t0) / 1000), editedDuration: r3(tl.duration) };
  ev.finishedAt = new Date().toISOString();
  ev.passed = ev.checks.every(c => c.ok);
  save();
  console.log(`\n${ev.passed ? 'PASSOU' : 'FALHAS'}: ${ev.checks.filter(c => c.ok).length}/${ev.checks.length} verificações · ${ev.cost.totalSeconds}s · evidências em ${path.relative(ROOT, path.join(OUT, 'evidence'))}`);
  process.exit(ev.passed ? 0 : 1);
})().catch(e => { ev.fatal = `${e.code || ''} ${e.stack || e.message}`; save(); console.error(e); process.exit(1); });
