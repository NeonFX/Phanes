#!/usr/bin/env node
'use strict';
/**
 * Piloto editorial autônomo (60–90 s) — Diretor Editorial + cenas narrativas + revisor criativo.
 *
 *   node scripts/verify/verify-editorial-pilot.js build    → importa, transcreve, corta, planeja, constrói
 *                                                     e revisa (sem aprovar nada); para para inspeção
 *   node scripts/verify/verify-editorial-pilot.js finish   → lê .qa/runs/editorial-pilot/agent-review.json
 *                                                     (edições e aprovações visuais do agente), aplica,
 *                                                     revisa de novo, exporta e revisa o MP4
 *
 * Tudo passa pelas ferramentas MCP (as mesmas de um agente). Armazenamento isolado em
 * .qa/runs/editorial-pilot/workspace. Entrada: fixture editorial/pilot-raw.mp4 (gravação real do
 * editor + narração TTS local; npm run qa:fixtures). Evidências em .qa/runs/editorial-pilot/evidence.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PHASE = process.argv[2] || 'build';
const ROOT = path.resolve(__dirname, '../..');
const qa = require('./lib/qa');
// em etapas (build → prepare → finish): a pasta fica em .qa/runs/editorial-pilot entre uma e outra
const OUT = qa.outDir('editorial-pilot', { persistent: true });
const EVD = path.join(OUT, 'evidence');
if (PHASE === 'build' && !qa.argValue('out')) fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(EVD, { recursive: true });
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'no-legacy');

const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const { mediaIntelligenceService: mi } = require(path.join(ROOT, 'src/core/vision/media-intelligence-service'));
const call = (tool, args) => executeMcpTool(tool, args, { scopes: ['read', 'edit', 'render'], clientName: 'pilot-agent' });
const r3 = v => Math.round(v * 1000) / 1000;
const stateFile = path.join(OUT, 'state.json');
const ev = fs.existsSync(path.join(EVD, 'evidence.json')) && PHASE !== 'build' ? JSON.parse(fs.readFileSync(path.join(EVD, 'evidence.json'), 'utf8')) : { steps: [], checks: [] };
const save = () => fs.writeFileSync(path.join(EVD, 'evidence.json'), JSON.stringify(ev, null, 2));
async function step(name, fn) {
  const t = Date.now();
  try { const r = await fn(); ev.steps.push({ phase: PHASE, name, ok: true, s: r3((Date.now() - t) / 1000) }); console.log(`✔ ${name} (${r3((Date.now() - t) / 1000)} s)`); return r; }
  catch (e) { ev.steps.push({ phase: PHASE, name, ok: false, error: `${e.code || ''} ${e.message}`.trim() }); console.log(`✘ ${name}: ${e.code || ''} ${e.message}`); save(); throw e; }
}
const check = (name, ok, detail) => { ev.checks.push({ phase: PHASE, name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail).slice(0, 220) : ''}`); };
const strip = r => { if (r && r._images) delete r._images; return r; };

// regiões da gravação anotadas pelo agente depois de olhar os quadros brutos (1920×1080)
const REGIONS = [
  { label: 'Transcrição com horário clicável', rect: [0.03, 0.05, 0.14, 0.6], keywords: ['transcri', 'horario', 'frase'] },
  { label: 'Preview do vídeo', rect: [0.23, 0.05, 0.54, 0.55], keywords: ['video', 'trecho'] },
  { label: 'Direção, som e revisão', rect: [0.835, 0.2, 0.165, 0.32], keywords: ['revisor', 'direcao'] }
];

async function build() {
  const t0 = Date.now();
  const pid = storage.createProject({ title: 'Piloto editorial — Phanes', format: '16:9', resolution: '1080p', fps: 30 }).id;
  ev.projectId = pid; fs.writeFileSync(stateFile, JSON.stringify({ pid }));
  await step('Importar gravação bruta', () => media.importLocalMedia(pid, qa.fixture('editorial/pilot-raw.mp4'), { targetName: 'pilot-raw.mp4' }));
  await step('Transcrever (Whisper local)', async () => {
    const { job } = await mi.startAnalysis(pid, { mediaNames: ['pilot-raw.mp4'], transcribe: true, language: 'pt' });
    await mi.waitJob(job.id, 600);
    if (!mi.loadRecord(pid, 'pilot-raw.mp4')?.transcript?.file) throw Object.assign(new Error('sem transcrição'), { code: 'NO_TRANSCRIPT' });
  });
  const cut = await step('Corte natural (editorial_director rough-cut)', () => call('editorial_director', { projectId: pid, action: 'rough-cut', mediaName: 'pilot-raw.mp4' }));
  ev.cut = cut;
  check('Corte remove pausas/retomadas', cut.removedSeconds > 1.5, { removed: cut.removedSeconds, takes: cut.removedTakes.map(t => `${t.type}:${t.removes}`) });
  check('Duração editada 60–90 s', cut.editedSeconds >= 60 && cut.editedSeconds <= 90, cut.editedSeconds);
  await step('Legendas', () => call('captions_generate', { projectId: pid, language: 'pt', reason: 'Piloto testa legendas: pedidas explicitamente' }).catch(e => ({ fallback: e.message })));
  const an = await step('Análise editorial (analyze)', () => call('editorial_director', { projectId: pid, action: 'analyze' }));
  ev.analysis = { subject: an.subject, objective: an.objective, structure: an.structure, blocks: an.blocks, sentences: an.sentences.map(s => `${s.start}s [${s.role}] ${s.text}`) };
  const plan = await step('Plano editorial (plan, modo motion — explainer de produto)', () => call('editorial_director', { projectId: pid, action: 'plan', mode: 'motion', assets: { baseIsScreen: true, regions: REGIONS } }));
  ev.plan1 = plan;
  check('Nem todo bloco vira cena (fala que se sustenta fica no plano base)', plan.scenes.some(s => s.decision === 'base'), plan.scenes.map(s => `${s.id}:${s.block}→${s.kind || 'base'}`));
  check('Há uma composição progressiva (fluxo/comparação)', plan.scenes.some(s => ['flow', 'comparison'].includes(s.kind)));
  check('Há evidência real', plan.scenes.some(s => s.kind === 'evidence'));
  const built = await step('Construir cenas (Creative Engine, sandbox)', () => call('editorial_director', { projectId: pid, action: 'build' }).then(strip));
  ev.build1 = built.scenes;
  const rev = await step('Revisão criativa 1 (antes de qualquer aprovação)', () => call('editorial_director', { projectId: pid, action: 'review' }).then(strip));
  ev.review1 = { verdict: rev.verdict, scores: rev.scores, issues: rev.issues.map(i => `${i.severity}:${i.code}:${i.sceneId || ''}:${i.message}`) };
  check('Sem aprovação visual, o veredito não é "approved"', rev.verdict !== 'approved', rev.verdict);
  const fixable = rev.issues.filter(i => i.fix);
  if (fixable.length) {
    const fx = await step(`Autofix local (${fixable.length} problema(s) mecânico(s))`, () => call('editorial_director', { projectId: pid, action: 'autofix', issues: fixable }));
    ev.autofix1 = { done: fx.done, refused: fx.refused };
    const rev2 = await step('Revisão criativa 2', () => call('editorial_director', { projectId: pid, action: 'review' }).then(strip));
    ev.review2 = { verdict: rev2.verdict, scores: rev2.scores, issues: rev2.issues.map(i => `${i.severity}:${i.code}:${i.sceneId || ''}:${i.message}`) };
  }
  ev.buildSeconds = r3((Date.now() - t0) / 1000);
  // quadros de todas as cenas numa folha para a inspeção do agente
  const p = await call('editorial_director', { projectId: pid, action: 'get' });
  const cells = [];
  const dir = path.join(storage.projectPaths(pid).analysis, 'direction', 'scenes');
  for (const s of p.scenes.filter(x => x.decision === 'scene')) for (let k = 0; k < 3; k++) { const f = path.join(dir, `${s.id}-${k}.jpg`); if (fs.existsSync(f)) cells.push({ buffer: fs.readFileSync(f), label: `${s.id} ${s.kind} ${k}` }); }
  if (cells.length) fs.writeFileSync(path.join(EVD, 'scenes-before-approval.jpg'), (await mi.sheetFromFiles(cells, 9 / 16)).buffer);
  ev.planAfterBuild = p;
  save();
}

async function finish() {
  const { pid } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const decisions = JSON.parse(fs.readFileSync(path.join(OUT, 'agent-review.json'), 'utf8'));
  ev.agent = decisions;
  const t0 = Date.now();
  const edited = [];
  for (const e of decisions.edits || []) { await step(`Agente edita ${e.sceneId}: ${e.reason}`, () => call('editorial_director', { projectId: pid, action: 'edit', sceneId: e.sceneId, patch: e.patch, reason: e.reason })); if (!e.patch.skip) edited.push(e.sceneId); }
  if (edited.length) {
    const b = await step(`Reconstruir só as cenas editadas (${edited.join(', ')})`, () => call('editorial_director', { projectId: pid, action: 'build', sceneIds: edited }).then(strip));
    ev.rebuild = b.scenes;
    if (decisions.inspectRebuild) { save(); console.log('Inspecione as cenas reconstruídas e rode finish novamente sem inspectRebuild.'); return; }
  }
  for (const a of decisions.approvals || []) await step(`Aprovação visual ${a.sceneId}`, () => call('editorial_director', { projectId: pid, action: 'approve', sceneId: a.sceneId, approved: a.approved !== false, notes: a.notes, reviewer: 'agente (inspeção dos quadros)' }));
  const ap = await step('Aplicar cenas aprovadas + som pontual', () => call('editorial_director', { projectId: pid, action: 'apply' }));
  ev.apply = ap;
  let rev = await step('Revisão criativa após aplicar', () => call('editorial_director', { projectId: pid, action: 'review' }).then(strip));
  const fixable = rev.issues.filter(i => i.fix && ['hide-captions', 'join', 'extend'].includes(i.fix));
  if (fixable.length) {
    const fx = await step('Autofix pós-aplicação', () => call('editorial_director', { projectId: pid, action: 'autofix', issues: fixable }));
    ev.autofix2 = { done: fx.done, refused: fx.refused };
    rev = await step('Revisão criativa final', () => call('editorial_director', { projectId: pid, action: 'review' }).then(strip));
  }
  ev.reviewFinal = { verdict: rev.verdict, scores: rev.scores, coverage: rev.coverage, summary: rev.summary, issues: rev.issues.map(i => `${i.severity}:${i.code}:${i.sceneId || ''}:${i.message}`) };
  if (rev.sheet) fs.copyFileSync(rev.sheet, path.join(EVD, 'editorial-review-sheet.jpg'));
  check('Revisão final sem erros', rev.summary.errors === 0, rev.issues.filter(i => i.severity === 'error').map(i => i.code));
  const exp = await step('Exportar MP4 (render_export)', () => call('render_export', { projectId: pid, resolution: '1080p', quality: 'high', waitForCompletion: true }));
  const out = exp.outputPath || exp.job?.outputPath || exp.result?.outputPath;
  ev.export = { file: out, seconds: exp.job?.durationSeconds ?? null };
  if (out && fs.existsSync(out)) {
    fs.copyFileSync(out, path.join(EVD, 'pilot-final.mp4'));
    const q = await step('QA do arquivo exportado (adaptive QA)', () => call('direction_storyboard', { projectId: pid, action: 'review', export: true, sheet: false }));
    ev.exportQa = { summary: q.summary, issues: (q.issues || []).map(i => `${i.severity}:${i.code}:${i.message}`) };
    check('Export sem erros técnicos', !(q.issues || []).some(i => i.severity === 'error'), q.summary);
    // quadros do export ao longo do vídeo (progressão visual completa)
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString().trim());
    ev.export.duration = r3(dur);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', out, '-vf', `fps=${(24 / dur).toFixed(5)},scale=480:-1,tile=4x6`, '-frames:v', '1', path.join(EVD, 'export-progression.jpg')]);
    check('Duração final 60–90 s', dur >= 60 && dur <= 90, r3(dur));
  }
  ev.finishSeconds = r3((Date.now() - t0) / 1000);
  ev.finalPlan = await call('editorial_director', { projectId: pid, action: 'get' });
  save();
}

(PHASE === 'build' ? build() : finish()).then(() => {
  const fails = ev.checks.filter(c => c.phase === PHASE && !c.ok);
  console.log(`\n${PHASE}: ${ev.checks.filter(c => c.phase === PHASE && c.ok).length}/${ev.checks.filter(c => c.phase === PHASE).length} verificações`);
  process.exit(fails.length ? 1 : 0);
}).catch(e => { console.error(e); save(); process.exit(1); });
