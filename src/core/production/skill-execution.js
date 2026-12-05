'use strict';
// One executor, one canonical timeline, existing MCP operations. A workflow is
// an executable contract, not a second editing model or an unrestricted script.
const fs = require('node:fs');
const path = require('node:path');
const { storage, uid, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { projectDir, validId, readJson, fail, sha, stable, creativeEngine } = require('../creative/creative-engine');
const { professionalSpeech } = require('../speech/professional-speech');
const { reviewEvidence } = require('../review/review-evidence');
const toolDispatch = require('../tool-dispatch');
const STAGES = ['inspect', 'transcribe', 'speech-plan', 'cut-review', 'rough-cut', 'story', 'story-review', 'build', 'visual-review', 'assemble', 'mix', 'review', 'export', 'verify', 'delivery-review'];
const GATES = new Set(['cut-review', 'story-review', 'visual-review', 'delivery-review']);
const RENDER = new Set(['build', 'review', 'export', 'verify']);
const active = new Set();
const provenance = { source: 'https://github.com/nateherkai/herk-edit-kit', version: '2.0.0 snapshot', license: 'MIT + pipeline use permission', references: ['edit-video', 'short-form-edit', 'video-storytelling', 'docs/WORKFLOW.md', 'docs/EDITING-PLAYBOOK.md'], changes: 'Existing Phanes operations, canonical EDL, scoped preferences, evidence checkpoints; house style is not a universal rule.' };
const CONTRACT_ROWS = [
  ['professional-talking-head', 'Professional Talking Head Edit', ['talking-head', 'screen-with-narration'], 'Preserve speech intent, cut reviewed retakes, support the argument and deliver a measured mix.'],
  ['narrative-explainer', 'Narrative Explainer', ['narration', 'talking-head', 'screen-with-narration'], 'Show a concept transforming through persistent visual states synchronized to the actual words.'],
  ['software-demonstration', 'Software Demonstration', ['screen-with-narration'], 'Show real software evidence with an explicitly reviewed region, action and readable consequence.']
];
// Papéis LÓGICOS de um mesmo agente (não multi-agente): quem decide o quê em cada etapa e com quais
// ferramentas. Qualquer modelo conectado pelo MCP pode assumir todos; a separação torna explícito
// quando se está decidindo (diretor), executando (editor/autor) ou julgando (revisor).
const ROLES = {
  director: { stages: ['inspect', 'speech-plan', 'story'], decides: 'o que cada trecho precisa fazer (intents), onde respirar, o que é evidência real e o que falta (need-asset)', tools: ['creative_direction context|intents-suggest|plan-brief|beat|need-asset', 'editorial_director analyze'] },
  editor: { stages: ['transcribe', 'cut-review', 'rough-cut', 'assemble', 'mix'], decides: 'cortes por palavra inteira, retomadas, duração de cada plano, punch-ins, J/L cuts, B-roll e legendas; mixagem com voz primeiro', tools: ['speech_find_edit_candidates', 'timeline_apply_operations', 'captions_generate', 'sound_library_place', 'audio_balance'] },
  author: { stages: ['build'], decides: 'como mostrar: composição original no sandbox (HTML/CSS/Canvas/SVG/WAAPI/GSAP/Three.js/kit) ou mundo persistente; o catálogo é ponto de partida, não teto', tools: ['creative_composition', 'creative_world', 'creative_catalog'] },
  reviewer: { stages: ['story-review', 'visual-review', 'review', 'verify', 'delivery-review'], decides: 'se o resultado cumpre a intenção, com evidência temporal (observe, sheet, sync-report, language) e ciclos com orçamento (loop-start/step/close); aprovação humana continua final', tools: ['creative_review observe|compare', 'creative_direction loop-*|sync-report|language|take-*', 'qa_analyze_export'] }
};
// Competência convencional por tipo de material: princípios verificáveis, não estilo da casa.
const MATERIAL_GUIDANCE = {
  'professional-talking-head': ['Ficar no apresentador é o padrão; inserir só quando a fala aponta para algo que a imagem explica melhor.', 'Cortar em palavra inteira e respiração; retomadas só com decisão explícita.', 'Punch-in alternado para esconder jump cuts e dar ênfase — não em todo corte.', 'J/L cut quando a próxima ideia começa antes da imagem (sync-report mede a antecipação).', 'B-roll e capturas reais antes de animação abstrata; nada de evidência simulada.'],
  'narrative-explainer': ['Uma ideia por estado visual; o mesmo objeto evolui em vez de ser trocado (creative_world).', 'Revelar no instante em que a fala diz (âncoras de citação, não números fixos).', 'Retomar (callback) o que foi construído para fechar o argumento.', 'Variar a forma entre seções; repetir só como motivo declarado.'],
  'software-demonstration': ['Mostrar o software real: região, ação e consequência legível (evidenceRegions).', 'Foco/zoom só na região citada; manter contexto suficiente para o espectador se localizar.', 'Pausas da fala viram tempo de leitura da interface, não cortes automáticos.', 'Nunca inventar números, telas ou resultados; faltando material, need-asset.']
};
const contracts = CONTRACT_ROWS.map(([id, name, compatibleMaterial, objective]) => ({
  id, version: 1, name, objective, compatibleMaterial, roles: ROLES, materialGuidance: MATERIAL_GUIDANCE[id],
  preconditions: ['Imported authorized source', 'Empty unlocked canonical timeline', 'Local transcription available or verified source transcript', 'No downloads or paid services'],
  inputs: ['mediaName OR narration? {text,modelId,language,speaker,instructions,voiceId,seed,device} OR narrationId?', 'materialType (narration for synthetic speech)', 'language?', 'mode?', 'profileId?', 'captions? (true = legendas da fala inteira; padrão: nenhuma — transcrição não é legenda)', 'captionsReason?', 'compositions? [{id,start|startQuote,duration,componentId,parameters,cueQuotes?}]', 'evidenceRegions? [{rect,sourceTextPx,minOutputTextPx,action,sourceInterval}]', 'audioProfile? {lufs,truePeak}', 'captions?'],
  dependencies: ['Existing local media intelligence/Whisper', 'Canonical timeline and captions', 'CreativeEngine sandbox for compositions', 'Existing editorial/technical reviewers', 'FFmpeg'],
  operations: ['media_get_info', 'media_analyze_project', 'speech_find_edit_candidates', 'timeline_apply_operations', 'captions_generate', 'editorial_director', 'creative_composition', 'sound_design', 'render_export', 'qa_analyze_export'],
  outputs: ['Canonical clips with source map', 'Editable compositions + reviewed rendered assets', 'Retimed transcript', 'MP4', 'Source/license manifest', 'Editorial decisions, actual frames, review and delivery hash'],
  checkpoints: [...GATES], stages: STAGES, reviewCriteria: ['Whole words and natural breaths', 'Argument/evidence match', 'Meaningful first frames', 'Readable UI and visual hierarchy', 'Persistent transformations', 'Measured delivered loudness', 'Contextual agent visual review with actual evidence', 'Listening status disclosed'],
  errorPolicy: 'Stop at the failed step; retain receipts. No automatic replay after an ambiguous mutation. Never clear existing edits. No silent fallback to an inferior engine.',
  resumePolicy: 'Run/revision CAS and process lease; completed steps retained; interrupted mutations require reconciliation against the canonical timeline.', provenance
}));
function dir(pid) { const d = path.join(projectDir(pid).analysis, 'professional-workflows'); fs.mkdirSync(d, { recursive: true }); return d; }
function file(pid, id) { return path.join(dir(pid), `${validId(id)}.json`); }
function save(run) { run.updatedAt = new Date().toISOString(); run.version++; atomicWriteJsonSync(file(run.projectId, run.id), run); return run; }
function get(pid, id) {
  const r = readJson(file(pid, id), null); if (!r) fail('WORKFLOW_NOT_FOUND', 'Unknown workflow run', 404);
  if (r.status === 'running' && !active.has(`${pid}/${id}`)) {
    let alive = false; try { process.kill(r.ownerPid, 0); alive = true; } catch {}
    if (!alive || r.ownerPid === process.pid) { r.status = 'interrupted'; r.error = { code: 'RECONCILIATION_REQUIRED', message: 'Inspect canonical edits before accepting or retrying the interrupted step' }; save(r); }
  }
  return r;
}
function view(run) {
  let next = null;
  if (run.status === 'awaiting-review') next = { tool: 'creative_workflow', action: 'checkpoint', gate: STAGES[run.cursor], runId: run.id, expectedVersion: run.version, requires: 'Review actual evidence; decisions include notes and gate-specific fields.' };
  else if (['failed', 'interrupted'].includes(run.status)) next = { tool: 'creative_workflow', action: 'reconcile', runId: run.id, expectedVersion: run.version, requires: 'Inspect current timeline revision and receipts. A local repair requires a resolved creative_review and current preview.' };
  else if (!['complete', 'cancelled'].includes(run.status)) next = { tool: 'creative_workflow', action: 'resume', runId: run.id, expectedVersion: run.version };
  return { ...run, next, autonomy: 'Deterministic steps execute automatically. The external agent supplies contextual decisions and visual reviews; this is not unattended creative judgment.' };
}
function definition(id) { return contracts.find(c => c.id === id) || fail('WORKFLOW_UNKNOWN', 'Unknown professional workflow'); }
function requireScope(ctx, scope) { toolDispatch.authorizeToolCall(scope === 'render' ? 'render_export' : scope === 'edit' ? 'timeline_apply_operations' : 'timeline_get', ctx.scopes); }
function cas(run, v) { if (v !== run.version) fail('WORKFLOW_CONFLICT', `Reload workflow version ${run.version}`, 409); }
function timelineGuard(run) { if (timelineEngine.getTimeline(run.projectId).revision !== run.timelineRevision) fail('WORKFLOW_TIMELINE_CHANGED', 'Timeline changed outside the workflow. Inspect and explicitly reconcile at a checkpoint.', 409); }
async function start(pid, input, ctx) {
  requireScope(ctx, 'edit'); const c = definition(input.workflowId), timeline = timelineEngine.getTimeline(pid);
  if (timeline.clips.length) fail('EMPTY_TIMELINE_REQUIRED', 'Start this workflow on a new disposable project; it never clears an existing edit');
  if (!input.inputs || !c.compatibleMaterial.includes(input.inputs.materialType) || (!input.inputs.narration && !input.inputs.narrationId && (typeof input.inputs.mediaName !== 'string' || path.basename(input.inputs.mediaName) !== input.inputs.mediaName))) fail('INVALID_WORKFLOW_INPUT', 'Use imported mediaName or optional narration {text,modelId,...} with compatible materialType');
  if (!input.inputs.narration && !input.inputs.narrationId) require('../media/media-service').mediaService.resolveMediaFile(pid, input.inputs.mediaName);
  const inputs = JSON.parse(JSON.stringify(input.inputs));
  if (Buffer.byteLength(JSON.stringify(inputs)) > 128 * 1024) fail('WORKFLOW_INPUT_LIMIT', 'Workflow inputs exceed 128 KiB');
  if (c.id === 'software-demonstration' && (!inputs.evidenceRegions?.length || inputs.evidenceRegions.some(r => !Array.isArray(r.rect) || r.rect.length !== 4 || r.rect.some(n => !Number.isFinite(n) || n < 0 || n > 1) || r.rect[0] + r.rect[2] > 1 || r.rect[1] + r.rect[3] > 1 || r.rect[2] <= 0 || r.rect[3] <= 0 || !r.action || !Number.isFinite(r.sourceTextPx)))) fail('EVIDENCE_REGION_REQUIRED', 'Software demonstration requires a real source region, measured source text size and visible action');
  const profile = inputs.audioProfile || { lufs: -16, truePeak: -1.5 };
  if (!Number.isFinite(profile.lufs) || profile.lufs < -24 || profile.lufs > -12 || !Number.isFinite(profile.truePeak) || profile.truePeak < -6 || profile.truePeak > -1) fail('INVALID_AUDIO_PROFILE', 'Specify an explicit profile: -24..-12 LUFS, -6..-1 dBTP');
  inputs.audioProfile = profile;
  if (inputs.narration) {
    if (inputs.materialType !== 'narration') fail('INVALID_WORKFLOW_INPUT', 'Synthetic narration requires materialType=narration');
    const generated = require('../voice/voice-service').voiceService.start(pid, inputs.narration);
    inputs.narrationId = generated.narration.id; delete inputs.narration;
  }
  const run = { id: uid('wf'), projectId: pid, workflowId: c.id, contractVersion: c.version, version: 0, cursor: 0, status: 'ready', inputs, timelineRevision: timeline.revision, results: {}, decisions: {}, receipts: [], createdAt: new Date().toISOString(), ownerPid: null, provenance };
  return view(save(run));
}
async function operation(run, ctx, tool, args) {
  const result = await toolDispatch.executeTool(tool, { projectId: run.projectId, ...args }, ctx);
  const { _images, ...data } = result || {};
  // Individual operation receipts survive an interrupted multi-operation stage.
  run.receipts.push({ stage: STAGES[run.cursor], tool, action: args.action, at: new Date().toISOString(), revision: timelineEngine.getTimeline(run.projectId).revision, jobId: data.job?.id, compositionId: args.compositionId });
  run.timelineRevision = timelineEngine.getTimeline(run.projectId).revision; save(run);
  return data;
}
function locateQuote(words, quote, after = 0) {
  const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  const needle = String(quote).split(/\s+/).map(norm).filter(Boolean);
  for (let i = 0; i <= words.length - needle.length; i++) if (words[i].start >= after && needle.every((w, k) => norm(words[i + k].text) === w)) return words[i].start;
  fail('ANCHOR_NOT_FOUND', `Quote not found in edited speech: ${quote}`);
}
function scenesOf(run) {
  const t = timelineEngine.getTimeline(run.projectId); t.projectId = run.projectId;
  const words = reviewEvidence.editedWords(t);
  const scenes = run.decisions['story-review']?.compositions ?? run.inputs.compositions ?? [];
  // Sem teto artificial de "6 cenas": o limite é operacional (cada cena é um render revisado).
  if (!Array.isArray(scenes) || scenes.length > 60) fail('SCENE_LIMIT', 'Maximum 60 explicit compositions per workflow run');
  const ids = new Set();
  return scenes.map(s => {
    if (!s.id || ids.has(s.id)) fail('SCENE_ID_REQUIRED', 'Unique scene id required'); ids.add(s.id); validId(s.id);
    const start = s.startQuote ? locateQuote(words, s.startQuote) : s.start;
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(s.duration) || s.duration < .5 || start + s.duration > t.duration + 1 / t.settings.fps) fail('SCENE_OUT_OF_TIMELINE', `Invalid scene interval ${s.id}`);
    const parameters = { ...s.parameters };
    // Três formas, todas pelo mesmo Creative Engine: (1) composição já autorada pelo agente (código livre,
    // modular, plano de creative_world) via compositionId; (2) componente de catálogo via componentId;
    // (3) studio.signal-to-story com cueQuotes (contrato anterior, preservado).
    if (s.compositionId) { creativeEngine.get(run.projectId, s.compositionId); return { ...s, start, parameters, authored: true }; }
    if (s.cueQuotes) { if (s.cueQuotes.length !== 3) fail('INVALID_CUES', 'Use three word quotes after the initial cue'); parameters.cues = [0, ...s.cueQuotes.map(q => locateQuote(words, q, start) - start)]; }
    if (!s.componentId) fail('SCENE_SOURCE_REQUIRED', `Scene ${s.id}: give compositionId (authored composition/world shot) or componentId`);
    return { ...s, start, parameters, compositionId: `${run.id}-${s.id}` };
  });
}
function evidenceFraming(tl, regions, mediaName) {
  const operations = [], evidence = [], W = tl.settings.width, H = tl.settings.height;
  for (const region of regions || []) {
    const [rx, ry, rw, rh] = region.rect;
    for (const c of tl.clips.filter(c => c.trackId === 'v1' && c.mediaName === mediaName)) {
      const sourceA = region.sourceInterval?.[0] ?? 0, sourceB = region.sourceInterval?.[1] ?? Number.MAX_SAFE_INTEGER;
      const a = Math.max(0, sourceA - c.inPoint), b = Math.min(c.duration, sourceB - c.inPoint);
      if (b - a < .5) continue;
      const minText = region.minOutputTextPx || 28, sourceScale = Math.min(W / c.mediaWidth, H / c.mediaHeight);
      const zoom = Math.min(6, .9 / rw, .9 / rh, Math.max(1, minText / (region.sourceTextPx * sourceScale)));
      const px = region.sourceTextPx * sourceScale * zoom;
      if (!Number.isFinite(px) || px < minText - .01) fail('UI_UNREADABLE_SOURCE', `Region "${region.action}" cannot keep the action visible at ${minText}px. Select a tighter meaningful region or recapture.`);
      const x = Math.max(-(zoom - 1) * W / 2, Math.min((zoom - 1) * W / 2, -((rx + rw / 2) - .5) * W * zoom));
      const y = Math.max(-(zoom - 1) * H / 2, Math.min((zoom - 1) * H / 2, -((ry + rh / 2) - .5) * H * zoom));
      const ramp = Math.min(.7, (b - a) / 3), end = Math.max(a + ramp, b - ramp);
      const points = (base, target) => [{ t: 0, v: base, e: 'linear' }, { t: a, v: base, e: 'ease' }, { t: a + ramp, v: target, e: 'linear' }, { t: end, v: target, e: 'ease' }, { t: b, v: base, e: 'linear' }];
      operations.push({ type: 'applyKeyframes', clipId: c.id, keyframes: { scale: points(1, zoom), x: points(0, x), y: points(0, y) } });
      evidence.push({ action: region.action, sourceInterval: [sourceA, sourceB], rect: region.rect, clipId: c.id, zoom, sourceTextPx: region.sourceTextPx, outputTextPx: px, minOutputTextPx: minText, estimateOnly: 'Agent must verify actual captured glyphs and action in the frames.' });
    }
  }
  return { operations, evidence };
}
async function step(run, ctx) {
  const pid = run.projectId, I = run.inputs, name = STAGES[run.cursor];
  const call = (tool, args) => operation(run, ctx, tool, args);
  if (name === 'inspect') {
    if (I.narrationId) {
      const n = require('../voice/voice-service').voiceService.get(pid, I.narrationId);
      if (['queued', 'running'].includes(n.status)) return { pending: true, jobId: n.id, provider: require('../voice/tts-model-manager').providerOf(n.config.modelId).id };
      if (n.status !== 'completed') fail('NARRATION_INCOMPLETE', 'Inspect voice_narration status and resume the existing narration before continuing');
      I.mediaName = n.mediaName; save(run);
    }
    return call('media_get_info', { mediaName: I.mediaName });
  }
  if (name === 'transcribe') {
    const record = require('../vision/media-intelligence-service').mediaIntelligenceService.loadRecord(pid, I.mediaName);
    if (record?.transcript?.file && record.steps?.audio?.status === 'done') return { cached: true, transcript: record.transcript, sourceInfo: record.info };
    const r = await call('media_analyze_project', { mediaNames: [I.mediaName], transcribe: true, language: I.language || 'pt', waitSeconds: 120 });
    if (r.job?.status === 'running') return { pending: true, jobId: r.job.id };
    const next = require('../vision/media-intelligence-service').mediaIntelligenceService.loadRecord(pid, I.mediaName);
    if (!next?.transcript?.file || next.steps?.audio?.status !== 'done') fail('ANALYSIS_INCOMPLETE', 'A source transcript and acoustic analysis are required');
    return { jobId: r.job?.id, transcript: next.transcript, sourceInfo: next.info };
  }
  if (name === 'speech-plan') {
    const p = professionalSpeech.plan(pid, I.mediaName, { gap: I.silenceGap ?? .65 });
    atomicWriteJsonSync(path.join(dir(pid), `${run.id}-speech.json`), p);
    return { planId: p.id, sourceDuration: p.duration, silenceDeletes: p.deletes, preservedGaps: p.preserved, candidates: p.candidates, provenance: p.provenance, review: 'Cuts are proposals; preserve meaning, breathing and natural pauses. Empty acceptedCutIds is valid.' };
  }
  if (name === 'rough-cut') {
    const p = readJson(path.join(dir(pid), `${run.id}-speech.json`), null), tl = timelineEngine.getTimeline(pid);
    if (tl.clips.length) fail('WORKFLOW_ALREADY_EDITED', 'Rough cut expects the original empty timeline; inspect receipts before retrying');
    const edl = professionalSpeech.conform(p, run.decisions['cut-review'], tl.settings.fpsRate || tl.settings.fps);
    const source = require('../media/media-service').mediaService.lookupMediaSync(pid, I.mediaName);
    await call('timeline_apply_operations', { expectedRevision: tl.revision, operations: edl.keeps.map((k, i) => ({ type: 'addMedia', clipId: `${run.id}-cut${i}`, mediaName: I.mediaName, trackId: source?.audio && !source.video ? 'a1' : 'v1', start: k.start, duration: k.duration, inPoint: k.sourceStart })) });
    atomicWriteJsonSync(path.join(dir(pid), `${run.id}-edl.json`), edl);
    return edl;
  }
  if (name === 'story') {
    const preferences = require('../direction/editorial-learning').editorialLearning.applicable(pid, { profileId: I.profileId, materialType: I.materialType });
    // legendas só quando pedidas (input captions=true com reason, ou preferência do usuário = full)
    const capPref = require('../direction/editorial-preferences').editorialPreferences.get(pid).captions;
    if (I.captions === true || capPref === 'full') await call('captions_generate', { language: I.language || 'pt', reason: I.captionsReason || (capPref === 'full' ? 'Preferência do usuário: legendas completas' : undefined) });
    const analysis = await call('editorial_director', { action: 'analyze' });
    const plan = await call('editorial_director', { action: 'plan', mode: I.mode || 'natural', assets: { baseIsScreen: I.materialType === 'screen-with-narration' } });
    let direction = null; try { const d = require('../direction/creative-direction').creativeDirection; direction = { plan: d.plan(pid), analysis: d.analyze(pid) }; } catch {}
    return { argument: { subject: analysis.subject, objective: analysis.objective, structure: analysis.structure }, directorScenes: plan.scenes, directionPlan: direction, preferences,
      choices: 'Director scenes are SUGGESTIONS from a closed heuristic vocabulary, not a requirement. Prefer your own direction: write the brief and beats in creative_direction, author compositions or creative_world shots freely, then pass them at story-review as compositions [{id, compositionId, start|startQuote, duration, trackId?, inPoint?, captions?: hide|keep, events?}]. An empty compositions list with director scenes skipped is valid when staying on the base footage serves the material better. Every visual needs a rationale and evidence.' };
  }
  if (name === 'build') {
    const scenes = scenesOf(run);
    if (!scenes.length) {
      // "ficar no material base" é uma decisão válida: sem cenas e sem diretor heurístico
      if (run.decisions['story-review']?.useDirector === false || I.useDirector === false) return { director: false, scenes: [], note: 'No added compositions by decision' };
      const r = await call('editorial_director', { action: 'build' });
      if (r.scenes.some(s => s.status === 'failed')) fail('SCENE_BUILD_FAILED', 'A director scene failed; inspect the existing director result');
      return { director: true, ...r };
    }
    const out = [];
    for (const s of scenes) {
      if (s.authored) {
        // composição autoral: o workflow não reescreve a fonte; só garante o render final atual
        const spec = creativeEngine.get(pid, s.compositionId);
        const render = spec.renderedMediaName && spec.renderEvidenceId && spec.review?.sourceHash === spec.sourceHash ? { sourceHash: spec.sourceHash, evidenceId: spec.renderEvidenceId, videoPath: spec.renderedVideoPath, diagnostics: { frames: [], deterministic: true } } : await call('creative_composition', { action: 'render', compositionId: s.compositionId });
        out.push({ ...s, sourceHash: render.sourceHash, evidenceId: render.evidenceId, videoPath: render.videoPath, frames: render.diagnostics.frames, deterministic: render.diagnostics.deterministic });
        run.results.build = { director: false, scenes: out }; save(run);
        continue;
      }
      let old; try { old = creativeEngine.get(pid, s.compositionId); } catch {}
      const prepared = require('../creative/professional-components').prepare({ mode: 'library', componentId: s.componentId, parameters: s.parameters, duration: s.duration });
      if (!old || stable(old.parameters) !== stable(prepared.parameters)) await call('creative_composition', { action: 'create', compositionId: s.compositionId, mode: 'library', componentId: s.componentId, duration: s.duration, parameters: s.parameters, rationale: s.rationale || 'Persistent transformation synchronized to narration', ...(old ? { expectedHash: old.sourceHash } : {}) });
      const render = await call('creative_composition', { action: 'render', compositionId: s.compositionId });
      out.push({ ...s, sourceHash: render.sourceHash, evidenceId: render.evidenceId, videoPath: render.videoPath, frames: render.diagnostics.frames, deterministic: render.diagnostics.deterministic });
      run.results.build = { director: false, scenes: out }; save(run);
    }
    return { director: false, scenes: out };
  }
  if (name === 'assemble') {
    if (run.results.build.director) {
      const applied = await call('editorial_director', { action: 'apply', sound: false });
      const framing = evidenceFraming(timelineEngine.getTimeline(pid), I.evidenceRegions, I.mediaName);
      if (framing.operations.length) await call('timeline_apply_operations', { operations: framing.operations, expectedRevision: run.timelineRevision });
      return { ...applied, evidenceFraming: framing.evidence };
    }
    const tl = timelineEngine.getTimeline(pid), ops = [];
    for (const s of run.results.build.scenes) {
      const spec = creativeEngine.ready(pid, s.compositionId);
      const clipId = `${run.id}-${s.id}-clip`;
      if (tl.clips.some(c => c.id === clipId)) fail('WORKFLOW_ALREADY_ASSEMBLED', 'Composition exists; reconcile interrupted assemble instead of replaying it');
      // eventos de som só quando a cena declara pontos (cues ou events); nada é inventado para cenas autorais
      const cues = Array.isArray(spec.parameters?.cues) ? spec.parameters.cues : null;
      const events = Array.isArray(s.events) ? s.events.slice(0, 40) : cues ? cues.slice(1).map((t, i) => ({ t, kind: i === 2 ? 'land' : 'slide', strength: .4, label: spec.parameters.steps?.[i + 1] })) : [];
      ops.push({ type: 'addClip', clipId, trackId: s.trackId || 'ov1', clipType: 'composition', compositionId: spec.id, mediaName: spec.renderedMediaName, start: s.start, duration: Math.min(s.duration, spec.duration), inPoint: Number(s.inPoint) || 0, ...(s.transform ? { transform: s.transform } : {}), scene: { sceneId: s.id, events } });
      // legendas sob a cena: o contrato antigo (cards em tela cheia) ocultava sempre; agora é decisão da cena
      const hide = s.captions === 'hide' || (s.captions === undefined && !s.authored);
      if (hide) for (const c of tl.clips.filter(c => c.type === 'caption' && c.start + c.duration / 2 >= s.start && c.start + c.duration / 2 < s.start + s.duration)) ops.push({ type: 'setClipProps', clipId: c.id, props: { disabled: true } });
    }
    const framing = evidenceFraming(tl, I.evidenceRegions, I.mediaName); ops.push(...framing.operations);
    if (!ops.length) return { skipped: true, note: 'Nothing to assemble: base footage kept by decision', evidenceFraming: [] };
    return { ...await call('timeline_apply_operations', { operations: ops, expectedRevision: tl.revision }), evidenceFraming: framing.evidence };
  }
  if (name === 'mix') {
    await call('timeline_apply_operations', { expectedRevision: run.timelineRevision, operations: [{ type: 'setSettings', audioNormalize: true, clippingProtection: true, loudnessTarget: I.audioProfile.lufs, truePeakMax: I.audioProfile.truePeak }] });
    return call('sound_design', { action: 'apply', mode: I.mode || 'natural' });
  }
  if (name === 'review') return require('../review/editorial-review').editorialReview.professional(pid, { run });
  if (name === 'export') {
    const r = await call('render_export', { resolution: '1080p', quality: 'high', waitForCompletion: true, audioNormalize: true });
    if (r.job?.status !== 'completed') fail('EXPORT_FAILED', r.job?.error || 'Export did not complete');
    return r.job;
  }
  if (name === 'verify') {
    const q = await call('qa_analyze_export', { jobId: run.results.export.id, reviewCycle: false, frames: 8 });
    const report = q.report || q;
    const a = report.exportAudio, profile = I.audioProfile;
    if (!report.validVideo || report.metrics?.errorCount > 0 || !a || !Number.isFinite(a.integratedLufs) || Math.abs(a.integratedLufs - profile.lufs) > 1 || !Number.isFinite(a.truePeakDbfs) || a.truePeakDbfs > profile.truePeak + .6) fail('DELIVERY_QA_FAILED', 'Encoded MP4 failed video/audio profile checks; inspect qa_analyze_export and make a local repair');
    const output = run.results.export.outputPath;
    return { report, outputHash: sha(fs.readFileSync(output)), bytes: fs.statSync(output).size, output, review: 'Measured signal integrity does not certify perceived quality. Inspect frames/sequences; disclose listening status.' };
  }
  fail('WORKFLOW_STAGE_UNKNOWN', name);
}
async function resume(pid, input, ctx) {
  requireScope(ctx, 'edit'); const key = `${pid}/${input.runId}`;
  if (active.has(key)) fail('WORKFLOW_BUSY', 'Workflow is already executing', 409);
  let run = get(pid, input.runId); cas(run, input.expectedVersion); timelineGuard(run);
  if (!['ready', 'waiting'].includes(run.status)) fail('WORKFLOW_NOT_READY', `Workflow is ${run.status}; inspect its checkpoint or error`);
  const stage = STAGES[run.cursor]; if (RENDER.has(stage)) requireScope(ctx, 'render');
  active.add(key); let ownsLease = false;
  const leaseFile = file(pid, run.id) + '.lease';
  try {
    try { const fd = fs.openSync(leaseFile, 'wx'); ownsLease = true; fs.writeFileSync(fd, JSON.stringify({ pid: process.pid })); fs.closeSync(fd); }
    catch (e) { if (e.code === 'EEXIST') fail('WORKFLOW_BUSY', 'Workflow lease exists; reconcile the previous owner', 409); throw e; }
    run.status = 'running'; run.ownerPid = process.pid; save(run);
    if (GATES.has(stage)) { run.status = 'awaiting-review'; return view(save(run)); }
    const result = await step(run, ctx);
    run.results[stage] = result;
    if (result?.pending) run.status = 'waiting';
    else { run.cursor++; run.status = GATES.has(STAGES[run.cursor]) ? 'awaiting-review' : 'ready'; }
    return view(save(run));
  } catch (e) {
    // A failed operation can have mutated before throwing. Stop; don't retry
    // automatically. Read-only/transcription/cache work can be reconciled.
    if (run.status === 'running') { run.status = 'failed'; run.error = { stage, code: e.code || 'WORKFLOW_STEP_FAILED', message: e.message }; save(run); }
    throw e;
  } finally { active.delete(key); if (ownsLease) fs.rmSync(leaseFile, { force: true }); }
}
async function checkpoint(pid, input, ctx) {
  requireScope(ctx, 'edit'); const run = get(pid, input.runId); cas(run, input.expectedVersion); timelineGuard(run);
  const gate = STAGES[run.cursor], d = input.decisions;
  if (run.status !== 'awaiting-review' || input.gate !== gate || !GATES.has(gate)) fail('CHECKPOINT_MISMATCH', 'Review the current checkpoint');
  if (!d || !String(d.notes || '').trim() || !String(d.reviewer || ctx.clientName || '').trim()) fail('REVIEW_REQUIRED', 'Name the reviewer and record actual observations');
  if (gate === 'cut-review' && !Array.isArray(d.acceptedCutIds)) fail('CUT_DECISIONS_REQUIRED', 'Explicit acceptedCutIds required; [] preserves all potential retakes');
  if (gate === 'story-review') {
    if (!d.argument || !d.visualRationale) fail('STORY_REVIEW_REQUIRED', 'Record the argument and why each visual/evidence is needed');
    if (d.evidenceRegions) {
      if (!Array.isArray(d.evidenceRegions) || d.evidenceRegions.length > 8 || d.evidenceRegions.some(r => !r.action || !Array.isArray(r.rect) || r.rect.length !== 4 || r.rect.some(n => !Number.isFinite(n) || n < 0 || n > 1) || r.rect[2] <= 0 || r.rect[3] <= 0 || r.rect[0] + r.rect[2] > 1 || r.rect[1] + r.rect[3] > 1 || !(r.sourceTextPx > 0) || !(r.minOutputTextPx >= 18 && r.minOutputTextPx <= 80) || !Array.isArray(r.sourceInterval) || r.sourceInterval.length !== 2 || r.sourceInterval.some(t => !Number.isFinite(t) || t < 0) || r.sourceInterval[1] <= r.sourceInterval[0])) fail('INVALID_EVIDENCE_REGION', 'Use measured source regions with source intervals, action and readable text size');
      run.inputs.evidenceRegions = d.evidenceRegions;
    }
    run.decisions[gate] = d;
    const scenes = scenesOf(run);
    for (let i = 1; i < scenes.length; i++) if (scenes[i].start < scenes[i - 1].start + scenes[i - 1].duration) fail('SCENE_OVERLAP', 'Explicit compositions overlap');
  }
  if (gate === 'visual-review') {
    const built = run.results.build;
    if (!Array.isArray(d.scenes) || d.scenes.length !== built.scenes.length) fail('SCENE_REVIEWS_REQUIRED', 'Review every built scene using its evidence id');
    for (const s of built.scenes) {
      const r = d.scenes.find(r => r.id === s.id);
      if (!r || r.evidenceId !== (s.evidenceId || creativeEngine.get(pid, `ed-${s.id}`).renderEvidenceId) || !r.notes || r.approved !== true) fail('SCENE_REVIEW_REQUIRED', `Inspect and approve the exact evidence of ${s.id}`);
      if (built.director) await operation(run, ctx, 'editorial_director', { action: 'approve', sceneId: s.id, approved: true, notes: r.notes, reviewer: d.reviewer || ctx.clientName });
      else await operation(run, ctx, 'creative_composition', { action: 'review', compositionId: s.compositionId, sourceHash: s.sourceHash, evidenceId: s.evidenceId, approved: true, notes: r.notes, reviewer: d.reviewer || ctx.clientName });
    }
  }
  if (gate === 'delivery-review') {
    if (d.outputHash !== run.results.verify.outputHash || d.approved !== true || !d.visual || !d.narrative || !['listened', 'not-listened'].includes(d.audioReview)) fail('DELIVERY_REVIEW_REQUIRED', 'Review the current MP4 hash, visual/narrative observations and explicit listening status');
    if (run.results.review.issues.some(i => i.severity === 'error')) fail('EDITORIAL_ERRORS_REMAIN', 'Resolve concrete review errors before delivery');
    run.status = 'complete'; run.completedAt = new Date().toISOString();
  } else { run.cursor++; run.status = 'ready'; }
  run.decisions[gate] = { ...d, reviewer: d.reviewer || ctx.clientName, at: new Date().toISOString() };
  return view(save(run));
}
function reconcile(pid, input, ctx) {
  requireScope(ctx, 'edit'); const run = get(pid, input.runId); cas(run, input.expectedVersion);
  if (!['interrupted', 'failed', 'awaiting-review'].includes(run.status) || !input.decisions?.notes) fail('RECONCILIATION_REQUIRED', 'Document inspected state before reconciliation');
  const stage = STAGES[run.cursor], current = timelineEngine.getTimeline(pid);
  if (input.expectedRevision !== current.revision) fail('REVISION_CONFLICT', 'Inspect the current timeline revision', 409);
  if ((stage === 'delivery-review' || stage === 'verify' && run.status === 'failed') && input.decisions.reviewId) {
    const { review } = require('../creative/creative-review').creativeReview.get(pid, input.decisions.reviewId);
    const job = require('../export/render-service').renderService.getJob(review.previewJobId);
    if (review.state !== 'resolved' || review.revisionBefore !== run.timelineRevision || review.revisionAfter !== current.revision || !review.corrections.length || !job || job.status !== 'completed' || job.revision !== current.revision) fail('CURRENT_REPAIR_EVIDENCE_REQUIRED', 'Resolve an existing creative_review with an inspected preview from the workflow revision to the current revision');
    if ((run.repairCycles || 0) >= 2) fail('WORKFLOW_REPAIR_LIMIT', 'Two local repair cycles already used; stop and revise the production plan');
    run.previousDeliveries ||= []; run.previousDeliveries.push({ export: run.results.export, verification: run.results.verify, reviewId: review.id });
    for (const k of ['review', 'export', 'verify']) delete run.results[k];
    run.repairCycles = (run.repairCycles || 0) + 1; run.cursor = STAGES.indexOf('review'); run.status = 'ready'; run.timelineRevision = current.revision;
    delete run.error;
    run.receipts.push({ stage, tool: 'creative_review', reviewId: review.id, notes: input.decisions.notes, revision: current.revision });
    return view(save(run));
  }
  // Retrying deterministic/cache-only stages is safe. Mutating stages are
  // accepted only when their durable operation receipts prove completion.
  if (['inspect', 'transcribe', 'speech-plan', 'build', 'review', 'verify'].includes(stage) && run.timelineRevision === current.revision) run.status = 'ready';
  else if (stage === 'rough-cut') {
    const edl = readJson(path.join(dir(pid), `${run.id}-edl.json`), null);
    if (!edl || !edl.keeps.every((k, i) => current.clips.some(c => c.id === `${run.id}-cut${i}` && Math.abs(c.inPoint - k.sourceStart) < .002 && Math.abs(c.start - k.start) < .002 && Math.abs(c.duration - k.duration) < .002))) fail('AMBIGUOUS_MUTATION', 'No complete EDL receipt. Inspect/restore the isolated project; automatic replay is blocked');
    run.results[stage] = edl; run.cursor++; run.status = 'ready';
  } else fail('AMBIGUOUS_MUTATION', 'This interrupted mutation requires manual inspection/recovery with existing timeline history; no automatic replay');
  run.timelineRevision = current.revision; delete run.error;
  run.receipts.push({ stage, tool: 'reconcile', notes: input.decisions.notes, revision: current.revision });
  const lease = file(pid, run.id) + '.lease';
  if (fs.existsSync(lease)) { const owner = readJson(lease, {}); let alive = false; try { process.kill(owner.pid, 0); alive = true; } catch {} if (alive && owner.pid !== process.pid) fail('WORKFLOW_BUSY', 'Previous owner is still alive'); fs.rmSync(lease); }
  return view(save(run));
}
module.exports = { skillExecution: { contracts, definition, get, view, start, resume, checkpoint, reconcile, stages: STAGES }, _scenesOf: scenesOf };
