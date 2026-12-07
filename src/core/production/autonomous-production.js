'use strict';
/**
 * Produção autônoma (Bloco D): o ESTADO de uma produção conduzida por um agente conectado pelo MCP.
 *
 * Não é um segundo pipeline nem uma política fixa. O agente decide; aqui ficam:
 *   - o objetivo editorial, o nível de autonomia e o orçamento aprovados (aplicados no gateway MCP,
 *     não por boa vontade do agente: `guard` bloqueia o que a autonomia/orçamento não permitem);
 *   - o plano hierárquico: vídeo → sequências → cenas (= beats do creative_direction, ligados por
 *     sequenceId) → detalhe (keyframes/sincronia, que vivem na própria timeline). O planejamento é
 *     progressivo: uma sequência pode ser detalhada, executada e revisada antes da próxima;
 *   - o registro de decisões: objetivo narrativo, trecho de origem, evidência, intenção visual, técnica,
 *     motivo, dependências, relação com a fala, resultado esperado, artefatos aplicados, execução,
 *     revisão, restrições e alternativas. Vocabulário aberto: nada mapeia gênero → cena;
 *   - fases (concluídas/pendentes, sem ordem imposta), recuperação, idempotência e métricas operacionais;
 *   - entregas verificadas e a validação humana (separada do julgamento do modelo e do QA técnico).
 *
 * As operações de edição continuam sendo as ferramentas existentes (timeline canônica, Creative Engine,
 * creative_world, sound design...). Este módulo só registra, conecta, limita e mede.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { timelineEngine } = require('../timeline/timeline-engine');
const { projectDir, readJson, fail, stable } = require('../creative/creative-engine');

const AUTONOMY = {
  // propor: lê, analisa, planeja e registra decisões; não muda a timeline nem renderiza vídeo
  propose: { cut: false, visual: false, preview: false, export: false },
  // primeiro corte: estrutura editável (cortes, ordem, B-roll, áudio básico) + previews de revisão
  'first-cut': { cut: true, visual: false, preview: true, export: false },
  // direção visual e revisão: tudo o que muda a imagem/som, sem exportar
  'direct-review': { cut: true, visual: true, preview: true, export: false },
  // produzir e exportar dentro do orçamento aprovado
  'produce-export': { cut: true, visual: true, preview: true, export: true }
};
const AUTONOMY_LABEL = { propose: 'Propor direção sem aplicar', 'first-cut': 'Montar primeiro corte editável', 'direct-review': 'Executar direção visual e revisão', 'produce-export': 'Produzir e exportar dentro do orçamento' };
const PHASES = ['brief', 'preferences', 'inventory', 'analysis', 'understanding', 'structure', 'selection', 'rhythm', 'art-direction', 'resources', 'first-cut', 'visual-treatment', 'compositions', 'sound', 'review', 'reconstruction', 'export', 'verify', 'delivery'];
const PHASE_STATES = ['pending', 'active', 'done', 'skipped', 'blocked'];
const EXECUTION = ['planned', 'in-progress', 'applied', 'failed', 'drifted', 'superseded', 'dropped'];
const REVIEW = ['unreviewed', 'keep', 'adjust', 'rebuild', 'approved-by-user', 'rejected-by-user'];
const LEVELS = ['video', 'sequence', 'scene', 'detail'];
const EVIDENCE_KINDS = ['transcript', 'frame', 'semantics', 'observation', 'audio', 'tracking', 'reference', 'user', 'measure', 'script', 'take'];
// Capacidades conhecidas (vocabulário aberto: outras são aceitas e contadas como "other")
const CAPABILITIES = ['keep-original', 'cut', 'reorder', 'text-edit', 'broll', 'real-evidence', 'composition', 'world', '3d', 'camera', 'reframe', 'color', 'lut', 'adjustment-layer', 'depth', 'tracking', 'shader', 'typography', 'captions', 'sfx', 'music', 'voice-treatment', 'overdub', 'narration', 'procedural', 'transition', 'speed', 'silence'];
const DEFAULT_BUDGET = { mcpCalls: 600, modelReviewCycles: 24, inspectSegments: 40, renderSeconds: 3600, exports: 3, wallMinutes: 360, externalCostUsd: 0 };
const BUDGET_CAP = { mcpCalls: 5000, modelReviewCycles: 200, inspectSegments: 400, renderSeconds: 36000, exports: 20, wallMinutes: 2880, externalCostUsd: 1000 };

const r3 = v => Math.round(v * 1000) / 1000;
const now = () => new Date().toISOString();
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const str = (v, n) => v === undefined || v === null ? undefined : String(v).slice(0, n);
const hash = v => crypto.createHash('sha256').update(typeof v === 'string' ? v : stable(v)).digest('hex').slice(0, 16);
// leitura não cria pastas (o gateway consulta o projeto a cada chamada); escrita cria
const base = pid => path.join(projectDir(pid).analysis, 'production-runs');
function dir(pid) { const d = base(pid); fs.mkdirSync(d, { recursive: true }); return d; }
const runFile = (pid, id) => path.join(base(pid), `${String(id).replace(/[^\w-]/g, '')}.json`);
const meterFile = (pid, id) => path.join(base(pid), `${String(id).replace(/[^\w-]/g, '')}.meter.json`);
const indexFile = pid => path.join(base(pid), 'index.json');

/* ------------------------------------------------------------ famílias de ferramentas (para autonomia) */
// planejamento/análise que não mexe na timeline (permitidos mesmo em "propose")
const PLAN_ACTIONS = {
  creative_direction: ['plan-brief', 'beat', 'beat-remove', 'objects', 'need-asset', 'observe', 'intents-suggest', 'assess', 'request-update'],
  creative_reference: ['analyze', 'save', 'blueprint-measure', 'blueprint-save', 'blueprint-update', 'blueprint-delete', 'adapt', 'detach'],
  media_semantics: ['record', 'run'],
  editorial_director: ['analyze', 'plan', 'edit', 'art', 'set-art'],
  direction_storyboard: ['generate', 'edit', 'set-look'],
  edit_brief: ['set', 'calibrate'],
  creative_composition: ['create', 'update'], // autoria em rascunho: não entra na timeline sem attach
  creative_world: ['save', 'shot', 'shot-remove', 'sync-shots'],
  creative_assets: ['register', 'select'],
  creative_preferences: ['propose']
};
const PLAN_TOOLS = new Set(['creative_production', 'media_analyze_project', 'media_transcribe', 'media_analyze', 'media_detect_scenes', 'media_detect_silences', 'media_tag_segments', 'media_correct_transcript', 'creative_plan_create', 'creative_plan_update', 'creative_plan_validate', 'audio_analyze', 'audio_detect_beats', 'media_get_storyboard', 'speakers']);
const PREVIEW = { render_preview: true, render_frame: true, creative_direction: ['take-save', 'loop-start', 'loop-step'], creative_review: ['observe', 'compare', 'framing', 'regions', 'packet'], creative_composition: ['look', 'sheet'], visual_pipeline: ['reframe-preview', 'direction-audition'] };
const EXPORT = { render_export: true, publish_prepare_package: true, vertical_cuts: ['shorts-export'], highlight_clips: ['export'], creative_interchange: ['export'], publishing: ['prepare', 'schedule'] };
// mudam a imagem/som de forma autoral (além do corte): exigem "direct-review"
const VISUAL = {
  creative_composition: ['render', 'attach', 'refresh', 'resync', 'revert', 'review'], creative_world: ['revert'],
  visual_pipeline: ['color-apply', 'fx-apply', 'adjustment-add', 'camera-apply', 'reframe-apply', 'screen-zoom', 'lut-import'],
  presenter_fx: ['apply', 'update', 'toggle', 'remove'], presenter_depth: ['prepare', 'install-models'], color_grade: ['apply', 'remove', 'import', 'match'], stabilize: ['apply', 'remove'],
  sound_design: ['apply'], direction_storyboard: ['apply'], editorial_director: ['build', 'apply', 'autofix'], retention: ['reframe', 'hook', 'emphasis'],
  voice_narration: ['generate', 'regenerate', 'insert', 'treat'], audio_treatment: ['apply', 'voice'], graphics_add: true, motion_create_composition: true, motion_update_composition: true, motion_render_composition: true, motion_attach_to_timeline: true,
  timeline_set_motion: true, style_apply_profile: true, montage: ['build'], creative_review: ['render', 'correct']
};
const hit = (map, tool, action) => { const v = map[tool]; return v === true || (Array.isArray(v) && v.includes(action)); };
// operações canônicas que tratam imagem/som (câmera, cor, texto, efeitos…): pela mesma porta da timeline, mas exigem direct-review
const VISUAL_OPS = new Set(['setCamera', 'set_camera', 'addText', 'add_text', 'setColor', 'set_color', 'setEffects', 'set_effects', 'addAdjustmentLayer', 'add_adjustment_layer', 'setAdjustment', 'set_adjustment', 'setMask', 'set_mask', 'setChromaKey', 'set_chroma_key', 'setBlend', 'set_blend', 'addTransition', 'add_transition', 'setSpeedRamp', 'set_speed_ramp', 'styleAllCaptions', 'style_all_captions']);
const VISUAL_PATCH = ['color', 'effects', 'video', 'mask', 'style', 'animation', 'transform', 'blendMode', 'chromaKey', 'depth', 'fx'];
function opIsVisual(op = {}) {
  const type = op.type || op.op;
  if (VISUAL_OPS.has(type)) return true;
  if (['setKeyframe', 'set_keyframe', 'applyKeyframes', 'apply_keyframes'].includes(type)) { const props = op.keyframes ? Object.keys(op.keyframes) : [op.property || op.prop]; return props.some(p => p && p !== 'volume'); }
  if (['setClip', 'set_clip', 'setClipProps'].includes(type)) { const p = op.props || op.properties || op; return VISUAL_PATCH.some(k => p[k] !== undefined); }
  if (['addClip', 'add_clip', 'addMedia'].includes(type)) { const c = op.clip || op; return Boolean(c.compositionId || c.text || c.video || c.color || c.effects || (c.transform && ['cropLeft', 'cropRight', 'cropTop', 'cropBottom', 'scale'].some(k => c.transform[k] !== undefined && c.transform[k] !== (k === 'scale' ? 1 : 0)))); }
  return false;
}
const VISUAL_TOOLS_DIRECT = { timeline_add_text: true, sound_library_place: true, speech_edit: ['highlight-keyword', 'overdub-apply'] };
/** Família de uma chamada: read | plan | preview | cut | visual | export | capture. */
function familyOf(tool, args = {}, scope = 'read') {
  const action = args.action;
  if (scope === 'capture') return 'capture';
  if (tool === 'creative_production') return 'plan';
  if (hit(EXPORT, tool, action)) return 'export';
  if (hit(PREVIEW, tool, action)) return 'preview';
  if (scope === 'read') return 'read';
  if (PLAN_TOOLS.has(tool) || hit(PLAN_ACTIONS, tool, action)) return 'plan';
  if (hit(VISUAL, tool, action) || hit(VISUAL_TOOLS_DIRECT, tool, action)) return 'visual';
  if (tool === 'timeline_set_keyframe' && args.property && args.property !== 'volume') return 'visual';
  if (tool === 'timeline_apply_operations' && Array.isArray(args.operations) && args.operations.some(opIsVisual)) return 'visual';
  if (scope === 'render') return 'visual';
  return 'cut';
}

/* ------------------------------------------------------------ medição do orçamento */
function readMeter(pid, id) { return readJson(meterFile(pid, id), { calls: 0, byFamily: {}, byTool: {}, failures: 0, ms: { read: 0, plan: 0, preview: 0, cut: 0, visual: 0, export: 0 }, reviewCycles: 0, inspectSegments: 0, exportJobs: [], idem: {}, peakRssMb: 0, lastRevision: null, lastCallAt: null, blocked: [] }); }
function writeMeter(pid, id, m) { dir(pid); atomicWriteJsonSync(meterFile(pid, id), m); }
function renderSecondsSince(pid, sinceIso) {
  let s = 0, n = 0;
  try {
    const { renderService } = require('../export/render-service');
    for (const j of renderService.listJobs(pid)) {
      if (!j.startedAt || Date.parse(j.createdAt || j.startedAt) < Date.parse(sinceIso)) continue;
      const end = j.completedAt ? Date.parse(j.completedAt) : (j.status === 'running' ? Date.now() : Date.parse(j.updatedAt || j.startedAt));
      s += Math.max(0, (end - Date.parse(j.startedAt)) / 1000); n++;
    }
  } catch {}
  return { seconds: r3(s), jobs: n };
}

class AutonomousProduction {
  /* ------------------------------------------------------------ persistência */
  index(pid) { return readJson(indexFile(pid), { activeRunId: null, runs: [] }); }
  // sem runId: a produção ativa ou, depois da entrega, a mais recente
  get(pid, id) { const idx = this.index(pid); const r = readJson(runFile(pid, id || idx.activeRunId || idx.runs[0]?.id || '-'), null); if (!r) fail('PRODUCTION_NOT_FOUND', 'Produção não encontrada (creative_production action=start)', 404); return r; }
  active(pid) { const id = this.index(pid).activeRunId; return id ? readJson(runFile(pid, id), null) : null; }
  save(run, entry, expectedVersion) {
    const cur = readJson(runFile(run.projectId, run.id), null);
    if (expectedVersion !== undefined && cur && cur.version !== expectedVersion) fail('PRODUCTION_CONFLICT', `A produção está na versão ${cur.version}; recarregue (status)`, 409);
    run.version = (cur?.version || 0) + 1; run.updatedAt = now();
    if (entry) run.log = [...(run.log || []), { v: run.version, at: run.updatedAt, ...entry }].slice(-400);
    dir(run.projectId); atomicWriteJsonSync(runFile(run.projectId, run.id), run);
    const idx = this.index(run.projectId);
    const row = { id: run.id, goal: str(run.goal.instruction, 160), status: run.status, autonomy: run.autonomy, createdAt: run.createdAt, updatedAt: run.updatedAt };
    idx.runs = [row, ...idx.runs.filter(r => r.id !== run.id)].slice(0, 50);
    if (['active', 'paused', 'budget-exhausted'].includes(run.status)) idx.activeRunId = run.id;
    else if (idx.activeRunId === run.id) idx.activeRunId = null;
    atomicWriteJsonSync(indexFile(run.projectId), idx);
    try { require('../project/change-feed').publish(run.projectId, 'creative', { kind: 'production', runId: run.id, version: run.version }); } catch {}
    return run;
  }

  /* ------------------------------------------------------------ início */
  start(pid, input = {}, actor = {}) {
    const instruction = str(typeof input.goal === 'string' ? input.goal : (input.goal?.instruction ?? input.instruction), 4000);
    if (!instruction || !instruction.trim()) fail('GOAL_REQUIRED', 'goal.instruction: o pedido do usuário em linguagem natural (ex.: "transforme essas gravações em 8 min sobre…")');
    const idx = this.index(pid);
    if (input.idempotencyKey) { const prev = idx.runs.map(r => readJson(runFile(pid, r.id), null)).find(r => r?.idempotencyKey === input.idempotencyKey); if (prev) return { run: this.view(pid, prev), replayed: true }; }
    const act = idx.activeRunId ? readJson(runFile(pid, idx.activeRunId), null) : null;
    if (act && ['active', 'paused', 'budget-exhausted'].includes(act.status) && !input.replaceActive) fail('PRODUCTION_ACTIVE', `Já existe uma produção em andamento (${act.id}). Retome (resume) ou encerre (close) antes; replaceActive=true pausa a anterior.`, 409);
    const autonomy = input.autonomy || 'first-cut';
    if (!AUTONOMY[autonomy]) fail('INVALID_AUTONOMY', `autonomy: ${Object.keys(AUTONOMY).join(' | ')}`);
    // agente não concede a si mesmo autonomia de exportação: só o usuário (UI) ou um pedido explícito registrado
    if (actor.agent && autonomy === 'produce-export' && !str(input.userApproval, 600)) fail('USER_APPROVAL_REQUIRED', 'produce-export exige userApproval: a frase do usuário que autoriza produzir e exportar sozinho');
    const budget = this.normalizeBudget(input.budget);
    const tl = timelineEngine.getTimeline(pid);
    let prefs = null; try { prefs = require('../direction/editorial-preferences').editorialPreferences.digest(pid); } catch {}
    if (act && input.replaceActive) { act.status = 'paused'; act.pausedReason = 'replaced'; this.save(act, { by: actor.clientName, change: 'pausada por nova produção' }); }
    const g = typeof input.goal === 'object' && input.goal ? input.goal : {};
    const run = {
      id: uid('prod'), projectId: pid, version: 0, status: 'active', createdAt: now(), createdBy: actor.clientName || 'agent', createdFrom: actor.agent ? 'agent' : 'user', model: str(input.model || actor.model, 120),
      idempotencyKey: str(input.idempotencyKey, 120),
      goal: { instruction, durationTarget: Number(g.durationTarget) || undefined, format: str(g.format, 60), audience: str(g.audience, 300), notes: str(g.notes, 2000) },
      autonomy, userApproval: str(input.userApproval, 600), budget,
      baseline: { revision: tl.revision, duration: r3(tl.duration), clipCount: tl.clips.length, at: now() },
      preferencesAtStart: prefs,
      reference: null,
      plan: { revision: 0, video: null, sequences: [] },
      decisions: [], phases: Object.fromEntries(PHASES.map(p => [p, { state: 'pending' }])),
      inventory: null, deliveries: [], recoveries: [], samples: [], humanReviews: [], limitations: [], log: []
    };
    if (run.goal.format) run.contract = { revision: 1, format: run.goal.format, criteria: [], interpretations: [], updatedAt: now(), by: run.createdBy };
    // o alvo do pedido vira o alvo do projeto (o QA técnico lê targetDurationSeconds; antes ficava o padrão de 600 s)
    if (run.goal.durationTarget) { try { require('../storage').storage.updateProject(pid, { targetDurationSeconds: run.goal.durationTarget }); } catch {} }
    run.phases.brief = { state: 'done', at: now(), note: 'objetivo registrado' };
    if (prefs) run.phases.preferences = { state: 'done', at: now(), note: `legendas: ${prefs.captions}${prefs.intensity ? ', intensidade ' + prefs.intensity : ''}` };
    this.save(run, { by: run.createdBy, change: 'início', autonomy });
    writeMeter(pid, run.id, { ...readMeter(pid, run.id), lastRevision: tl.revision });
    return { run: this.view(pid, run), next: 'Inventarie (action=inventory), complete as análises que faltarem e escreva o plano do vídeo (action=plan level=video). Nada aqui obriga uma técnica: decida pela intenção.' };
  }
  normalizeBudget(b = {}) {
    const out = {};
    for (const [k, d] of Object.entries(DEFAULT_BUDGET)) { const v = Number(b?.[k]); out[k] = Number.isFinite(v) && v >= 0 ? Math.min(BUDGET_CAP[k], v) : d; }
    return out;
  }

  /* ------------------------------------------------------------ inventário e entendimento */
  async inventory(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    const { mediaService } = require('../media/media-service');
    const mi = require('../vision/media-intelligence-service').mediaIntelligenceService;
    const media = (await mediaService.listMedia(pid)).filter(m => !/^comp-|^w-|^obs-/.test(m.name));
    let semStatus = null; try { semStatus = require('../vision/scene-semantics').sceneSemantics.status(pid, {}); } catch {}
    const semBy = new Map(Object.entries(semStatus?.byMedia || {}));
    const items = media.map(m => {
      let rec = null; try { rec = mi.loadRecord(pid, m.name); } catch {}
      let missing = false; try { missing = !fs.existsSync(mediaService.resolveMediaFile(pid, m.name)); } catch { missing = true; }
      const sem = semBy.get(m.name);
      const words = rec?.transcript?.words?.length || rec?.words?.length || 0;
      const scenes = rec?.visual?.scenes?.length || rec?.scenes?.length || 0;
      return { name: m.name, kind: m.kind || (m.video ? 'video' : m.audio ? 'audio' : 'image'), duration: r3(m.duration || 0), width: m.width, height: m.height, audio: Boolean(m.audio), missing: missing || undefined,
        transcript: Boolean(m.hasTranscript || words || rec?.transcript?.file), words: words || undefined, scenesAnalyzed: Boolean(m.hasScenesAnalysis || scenes || rec?.visual?.scenes), scenes: scenes || rec?.visual?.scenes?.length || undefined,
        semantics: sem ? { annotated: sem.annotated, total: sem.scenes } : undefined, audioEvents: Boolean(rec?.audio), duplicateOf: m.duplicateOf || undefined };
    });
    const gaps = [];
    for (const m of items) {
      if (m.missing) gaps.push({ mediaName: m.name, gap: 'missing-file', fix: 'media_relink (ou peça o arquivo ao usuário)' });
      if (m.kind === 'video' || m.kind === 'audio') { if (m.audio !== false && !m.transcript) gaps.push({ mediaName: m.name, gap: 'transcript', fix: 'media_analyze_project / media_transcribe' }); }
      if (m.kind === 'video' && !m.scenesAnalyzed) gaps.push({ mediaName: m.name, gap: 'scenes', fix: 'media_analyze_project (cenas, eventos visuais e sonoros)' });
      if (m.kind === 'video' && m.scenesAnalyzed && !(m.semantics?.annotated >= (m.semantics?.total || 1))) gaps.push({ mediaName: m.name, gap: 'semantics', coverage: m.semantics ? `${m.semantics.annotated}/${m.semantics.total}` : '0', fix: 'media_semantics pending → olhe a folha → record (o que a imagem MOSTRA, não só o que é dito)' });
    }
    const tl = timelineEngine.getTimeline(pid);
    const protection = require('../timeline/range-protection');
    let directionPlan = null; try { const p = require('../direction/creative-direction').creativeDirection.plan(pid); directionPlan = { revision: p.revision, brief: Boolean(p.brief), beats: p.beats.length, openAssetNeeds: p.assetNeeds.filter(n => n.status === 'open').length }; } catch {}
    let blueprints = []; try { blueprints = require('../direction/reference-direction').referenceDirection.blueprints(pid).blueprints.map(b => ({ id: b.id, name: b.name, mediaName: b.provenance?.mediaName })); } catch {}
    let compositions = 0; try { compositions = require('../creative/creative-engine').creativeEngine.list(pid).length; } catch {}
    const totals = { media: items.length, videoSeconds: r3(items.filter(m => m.kind === 'video').reduce((a, m) => a + m.duration, 0)), audioOnlySeconds: r3(items.filter(m => m.kind === 'audio').reduce((a, m) => a + m.duration, 0)), images: items.filter(m => m.kind === 'image').length };
    const inv = {
      at: now(), totals, media: items, gaps,
      timeline: { revision: tl.revision, duration: r3(tl.duration), clips: tl.clips.length, tracks: tl.tracks.map(t => ({ id: t.id, type: t.type, locked: t.locked || undefined })), lockedTracks: tl.tracks.filter(t => t.locked).map(t => t.id) },
      protectedRanges: protection.active(tl).map(r => ({ id: r.id, start: r.start, end: r.end, note: r.note })),
      preferences: (() => { try { return require('../direction/editorial-preferences').editorialPreferences.digest(pid); } catch { return null; } })(),
      direction: directionPlan, referenceBlueprints: blueprints, compositions,
      capabilities: this.capabilityDigest()
    };
    run.inventory = { at: inv.at, totals, gaps: gaps.length, media: items.length };
    run.phases.inventory = { state: 'done', at: inv.at, note: `${items.length} mídia(s), ${gaps.length} lacuna(s)` };
    if (!gaps.some(g => ['transcript', 'scenes'].includes(g.gap))) run.phases.analysis = { ...run.phases.analysis, state: 'done', at: run.phases.analysis.at || inv.at, note: 'transcrição e cenas disponíveis' };
    this.save(run, { by: actor.clientName, change: 'inventário' });
    return { ...inv, next: gaps.length ? 'Feche as lacunas que importam para o objetivo (fix de cada uma). Sem semântica, a escolha de B-roll vira coincidência de palavras.' : 'Leia o material (creative_direction context; media_semantics get/search/match) e escreva o plano do vídeo.' };
  }
  /** O que o ecossistema oferece, por família, com a ferramenta que executa. Nada é obrigatório. */
  capabilityDigest() {
    return {
      cut: ['speech_edit / transcript_edit (por palavra)', 'timeline_apply_operations (cortes, ordem, J/L, velocidade)', 'editorial_director rough-cut'],
      evidence: ['media_semantics search/match (o que a imagem mostra)', 'media_get_frame', 'tracking (media_semantics track)'],
      authoring: ['creative_composition mode=code (Canvas/DOM/GSAP/Three.js livres)', 'creative_world (objetos persistentes entre planos)', 'shader GLSL (creative_composition shader)'],
      image: ['visual_pipeline color-apply/fx-apply/adjustment-add/camera-apply/reframe-*', 'color_grade (LUTs)', 'presenter_depth/presenter_fx (2.5D)', 'stabilize'],
      sound: ['sound_design plan/apply/audit', 'sound_library_place', 'audio_treatment (Studio Sound)', 'audio_balance', 'voice_narration (Qwen3/Chatterbox local)'],
      text: ['timeline_add_text / composições (tipografia editorial)', 'captions_* só por preferência/decisão (transcrição ≠ legenda)'],
      review: ['creative_review observe/packet (vídeo+áudio reais do trecho)', 'creative_direction assess/loop-*/take-*', 'qa_analyze_export (técnico)'],
      reference: ['creative_reference blueprint-measure/blueprint-save/adapt/compare']
    };
  }

  /* ------------------------------------------------------------ plano hierárquico */
  plan(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    if (input.expectedPlanRevision !== undefined && input.expectedPlanRevision !== run.plan.revision) fail('PLAN_CONFLICT', `Plano na revisão ${run.plan.revision}; recarregue`, 409);
    const level = input.level || (input.video ? 'video' : input.sequences || input.sequence ? 'sequence' : null);
    if (level === 'video') {
      const v = input.video; if (!v || typeof v !== 'object') fail('VIDEO_PLAN_REQUIRED', 'video: { objective, audience, narrative, artLanguage, globalRhythm, continuity, soundIdentity, visualIdentity, durationTarget?, rationale }');
      if (!str(v.objective, 10) || !str(v.narrative, 10)) fail('VIDEO_PLAN_INCOMPLETE', 'objective e narrative são obrigatórios: o que o vídeo faz pelo espectador e como a ideia progride');
      if (Buffer.byteLength(stable(v)) > 24 * 1024) fail('PLAN_TOO_LARGE', 'video excede 24 KiB');
      run.plan.video = { ...(run.plan.video || {}), ...clone(v), updatedAt: now(), by: actor.clientName };
      run.phases.structure = { state: run.plan.sequences.length ? 'done' : 'active', at: now() };
      if (v.artLanguage || v.visualIdentity) run.phases['art-direction'] = { state: 'done', at: now(), note: 'linguagem do vídeo definida' };
      if (v.globalRhythm) run.phases.rhythm = { state: 'done', at: now() };
    } else if (level === 'sequence') {
      const list = Array.isArray(input.sequences) ? input.sequences : input.sequence ? [input.sequence] : [];
      if (!list.length || list.length > 60) fail('SEQUENCES_REQUIRED', '1–60 sequências: { id?, function, start/end ou startQuote/endQuote, progression, transitions, intensity, persistentElements[], resourceNeeds[], status? }');
      let ws = null; const cd = require('../direction/creative-direction');
      for (const raw of list) {
        const id = String(raw.id || uid('seq')).replace(/[^\w-]/g, '').slice(0, 64);
        const old = run.plan.sequences.find(s => s.id === id);
        if (old?.status === 'approved' && !raw.reason) fail('APPROVED_SEQUENCE', `A sequência ${id} foi aprovada; informe reason para revisá-la`);
        const next = { ...(old || { id, createdAt: now(), status: 'planned' }), ...clone(raw), id, updatedAt: now() };
        if (raw.startQuote || raw.endQuote) {
          ws ||= (() => { const tl = timelineEngine.getTimeline(pid); tl.projectId = pid; return require('../review/review-evidence').reviewEvidence.editedWords(tl).sort((a, b) => a.start - b.start); })();
          const loc = (q, after, edge) => { const t = cd.locateQuote ? cd.locateQuote(ws, q, after, edge) : null; if (t === null || t === undefined) fail('QUOTE_NOT_FOUND', `Citação não encontrada na fala editada: ${q}`); return t; };
          if (raw.startQuote) next.start = loc(raw.startQuote, raw.after || 0, 'start');
          if (raw.endQuote) next.end = loc(raw.endQuote, next.start || 0, 'end');
        }
        if (next.start !== undefined || next.end !== undefined) { next.start = r3(Number(next.start)); next.end = r3(Number(next.end)); if (!(next.end > next.start)) fail('INVALID_SEQUENCE', `Sequência ${id}: intervalo inválido`); }
        if (!str(next.function, 3)) fail('INVALID_SEQUENCE', `Sequência ${id}: function (função narrativa) é obrigatória`);
        if (Buffer.byteLength(stable(next)) > 16 * 1024) fail('PLAN_TOO_LARGE', `Sequência ${id} excede 16 KiB`);
        run.plan.sequences = [...run.plan.sequences.filter(s => s.id !== id), next].sort((a, b) => (a.start ?? a.order ?? 0) - (b.start ?? b.order ?? 0));
      }
      run.phases.structure = { state: 'done', at: now(), note: `${run.plan.sequences.length} sequência(s)` };
    } else if (input.removeSequenceId) {
      const s = run.plan.sequences.find(x => x.id === input.removeSequenceId); if (!s) fail('SEQUENCE_NOT_FOUND', 'Sequência não encontrada');
      if (s.status === 'approved' && !input.reason) fail('APPROVED_SEQUENCE', 'Sequência aprovada: informe reason');
      run.plan.sequences = run.plan.sequences.filter(x => x.id !== input.removeSequenceId);
    } else fail('LEVEL_REQUIRED', 'level: video | sequence (cenas = creative_direction beat com sequenceId; detalhe = timeline/keyframes)');
    run.plan.revision++;
    this.save(run, { by: actor.clientName, change: `plano ${level || 'remover sequência'}`, reason: str(input.reason, 500) });
    return { plan: this.planView(pid, run), next: level === 'video' ? 'Divida em sequências (level=sequence) com função narrativa; depois detalhe as cenas de UMA sequência por vez como beats (creative_direction beat com sequenceId).' : 'Detalhe as cenas da próxima sequência (creative_direction beat sequenceId=…), registre as decisões (action=decide) e execute.' };
  }
  /** Plano com as cenas (beats) agrupadas por sequência e o que falta detalhar. */
  planView(pid, run) {
    let beats = []; try { beats = require('../direction/creative-direction').creativeDirection.plan(pid).beats; } catch {}
    const seqs = run.plan.sequences.map(s => {
      const scenes = beats.filter(b => b.sequenceId === s.id || (!b.sequenceId && s.end > s.start && b.start >= s.start - 0.05 && b.end <= s.end + 0.05));
      const dec = run.decisions.filter(d => d.sequenceId === s.id && !['superseded', 'dropped'].includes(d.execution));
      return { ...s, scenes: scenes.map(b => ({ id: b.id, start: b.start, end: b.end, intents: (b.intents || []).map(i => i.kind), treatment: b.treatment?.kind, status: b.status })), decisions: { total: dec.length, applied: dec.filter(d => d.execution === 'applied').length, reviewed: dec.filter(d => d.review !== 'unreviewed').length }, detailed: scenes.length > 0 };
    });
    return { revision: run.plan.revision, video: run.plan.video, sequences: seqs, undetailed: seqs.filter(s => !s.detailed).map(s => s.id), orphanScenes: beats.filter(b => !seqs.some(s => s.scenes.some(x => x.id === b.id))).map(b => b.id).slice(0, 50) };
  }

  /* ------------------------------------------------------------ decisões */
  async decide(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    const list = Array.isArray(input.decisions) ? input.decisions : input.decision ? [input.decision] : [];
    if (!list.length || list.length > 60) fail('DECISIONS_REQUIRED', '1–60 decisões por chamada');
    const tl = timelineEngine.getTimeline(pid), out = [];
    const protection = require('../timeline/range-protection');
    let mediaNames = null;
    for (const raw of list) {
      const id = String(raw.id || uid('dec')).replace(/[^\w-]/g, '').slice(0, 64);
      const old = run.decisions.find(d => d.id === id);
      if (old && ['approved-by-user'].includes(old.review) && actor.agent && !raw.userInstruction) fail('USER_APPROVED_DECISION', `A decisão ${id} foi aprovada pelo usuário; o agente não a substitui sem um pedido do usuário (userInstruction)`, 409);
      const level = raw.level || old?.level || 'scene';
      if (!LEVELS.includes(level)) fail('INVALID_DECISION', `level: ${LEVELS.join(' | ')}`);
      const d = { ...(old || { id, createdAt: now(), createdBy: actor.clientName, execution: 'planned', review: 'unreviewed', history: [] }), ...clone(raw), id, level };
      delete d.userInstruction;
      // campos essenciais: decisão = intenção antes da técnica, com evidência
      if (!str(d.narrativeGoal, 3)) fail('INVALID_DECISION', `${id}: narrativeGoal (o que o trecho faz pelo espectador) é obrigatório`);
      if (!d.technique || (typeof d.technique === 'string' ? !d.technique.trim() : !str(d.technique.approach, 3))) fail('INVALID_DECISION', `${id}: technique { approach (texto livre), capabilities[] }`);
      if (typeof d.technique === 'string') d.technique = { approach: d.technique };
      d.technique.capabilities = [...new Set((d.technique.capabilities || []).map(c => String(c).toLowerCase().slice(0, 40)))].slice(0, 16);
      if (!str(d.rationale, 3)) fail('INVALID_DECISION', `${id}: rationale (por que esta técnica serve à intenção)`);
      if (level !== 'video') {
        const ev = Array.isArray(d.evidence) ? d.evidence : [];
        if (!ev.length) fail('EVIDENCE_REQUIRED', `${id}: evidence [{kind, ref, note}] — o que você leu/viu/ouviu que sustenta a decisão (${EVIDENCE_KINDS.join(', ')})`);
        d.evidence = ev.slice(0, 20).map(e => ({ kind: EVIDENCE_KINDS.includes(e.kind) ? e.kind : 'other', ref: str(e.ref, 300), note: str(e.note, 600) }));
      }
      if (d.range) { d.range = { start: r3(Number(d.range.start)), end: r3(Number(d.range.end)) }; if (!(d.range.end > d.range.start)) fail('INVALID_DECISION', `${id}: range inválido`); }
      // evidência real: decisão que afirma DEMONSTRAR algo precisa de mídia importada, não de composição gerada
      if (d.demonstrates) {
        mediaNames ||= new Set((await require('../media/media-service').mediaService.listMedia(pid)).map(x => x.name));
        const real = (d.assets || []).filter(a => a && a.mediaName && !/^comp-|^w-/.test(a.mediaName) && mediaNames.has(a.mediaName));
        if (!real.length) fail('EVIDENCE_NOT_REAL', `${id}: demonstrates=true exige assets [{mediaName}] de material real importado. Composição autoral pode ILUSTRAR, não comprovar; sem material, need-asset ou outro tratamento.`);
      }
      // legendas: preferência do usuário vale aqui também (transcrição ≠ legenda)
      const warnings = [];
      if (d.technique.capabilities.includes('captions')) {
        let block = null; try { block = require('../direction/editorial-preferences').editorialPreferences.captionBlock(pid, 'full', { reason: d.rationale }); } catch {}
        if (block) warnings.push({ code: block.code, detail: block.message });
      }
      if (d.range) { const c = protection.conflicts(tl, d.range.start, d.range.end); if (c.length) { d.protectedRanges = c.map(r => r.id); warnings.push({ code: 'PROTECTED_RANGE', detail: `O trecho cruza ${c.length} faixa(s) protegida(s) pelo usuário: o agente não pode alterá-las.` }); } }
      // reconstrução: substituir outra decisão
      if (raw.supersedes) {
        const prev = run.decisions.find(x => x.id === raw.supersedes); if (!prev) fail('DECISION_NOT_FOUND', `supersedes: ${raw.supersedes} não existe`);
        if (prev.review === 'approved-by-user' && actor.agent && !raw.userInstruction) fail('USER_APPROVED_DECISION', `${prev.id} foi aprovada pelo usuário`, 409);
        const change = raw.change || 'rebuild';
        if (!['rebuild', 'adjust'].includes(change)) fail('INVALID_DECISION', 'change: rebuild | adjust');
        if (change === 'rebuild') {
          const a = new Set(prev.technique?.capabilities || []), b = new Set(d.technique.capabilities);
          const sameCaps = a.size === b.size && [...a].every(x => b.has(x));
          const sameApproach = normText(prev.technique?.approach) === normText(d.technique.approach);
          if (sameApproach || (sameCaps && similarity(prev.technique?.approach, d.technique.approach) > 0.6)) fail('REBUILD_SAME_APPROACH', `Rebuild de ${prev.id} mantém a mesma abordagem (${[...b].join(', ') || 'mesmas capacidades'}). Reconstrução muda a ideia (ex.: gráfico → demonstração real, 3D → tipografia, B-roll → composição, outra metáfora, outro ritmo, remover efeitos). Para ajuste pontual use change=adjust.`);
          if (!str(raw.whyRebuild || d.whyRebuild, 10)) fail('INVALID_DECISION', `${id}: whyRebuild — o que falhou na abordagem anterior (causa) e por que a nova resolve`);
        }
        d.supersedes = prev.id; d.change = change; d.whyRebuild = str(raw.whyRebuild || d.whyRebuild, 1500);
        prev.execution = 'superseded'; prev.supersededBy = id; prev.history = [...(prev.history || []), { at: now(), by: actor.clientName, change: `substituída por ${id} (${change})` }].slice(-30);
        if (change === 'rebuild') d.sequenceId ||= prev.sequenceId, d.beatId ||= prev.beatId, d.range ||= prev.range;
      }
      if (d.execution && !EXECUTION.includes(d.execution)) fail('INVALID_DECISION', `execution: ${EXECUTION.join(', ')}`);
      if (d.review && !REVIEW.includes(d.review)) fail('INVALID_DECISION', `review: ${REVIEW.join(', ')}`);
      if (actor.agent && ['approved-by-user', 'rejected-by-user'].includes(raw.review)) fail('USER_DECISION_REQUIRED', 'Só o usuário aprova ou rejeita uma decisão (pela interface)');
      if (Buffer.byteLength(stable(d)) > 20 * 1024) fail('DECISION_TOO_LARGE', `${id} excede 20 KiB`);
      d.updatedAt = now(); d.updatedBy = actor.clientName;
      d.history = [...(d.history || []), { at: d.updatedAt, by: actor.clientName, change: old ? 'atualizada' : 'criada' }].slice(-30);
      run.decisions = [...run.decisions.filter(x => x.id !== id), d];
      out.push({ id, created: !old, warnings: warnings.length ? warnings : undefined });
    }
    const caps = new Set(run.decisions.filter(d => !['superseded', 'dropped'].includes(d.execution)).flatMap(d => d.technique?.capabilities || []));
    if (run.decisions.some(d => d.level === 'scene')) run.phases.selection = { ...run.phases.selection, state: 'done', at: run.phases.selection.at || now() };
    if (caps.has('composition') || caps.has('world') || caps.has('3d')) run.phases.compositions = { ...run.phases.compositions, state: run.phases.compositions.state === 'done' ? 'done' : 'active' };
    if (run.decisions.some(d => d.assets?.some(a => a.need))) run.phases.resources = { state: 'active', at: now(), note: 'há recursos ausentes declarados' };
    this.save(run, { by: actor.clientName, change: `decisões: ${out.map(o => o.id).join(', ')}`.slice(0, 300) });
    return { decisions: out, total: run.decisions.length, next: 'Execute com as ferramentas existentes e ligue o resultado (action=link decisionId artifacts{clipIds,compositionIds,worldShotIds,takeIds}).' };
  }
  /** Liga o que foi aplicado à decisão e verifica que existe na timeline canônica. */
  link(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    const d = run.decisions.find(x => x.id === input.decisionId); if (!d) fail('DECISION_NOT_FOUND', 'Decisão não encontrada');
    const tl = timelineEngine.getTimeline(pid), ids = new Set(tl.clips.map(c => c.id));
    const a = input.artifacts || {};
    const clipIds = [...new Set([...(d.artifacts?.clipIds || []), ...(a.clipIds || [])])].slice(0, 200);
    const missing = clipIds.filter(id => !ids.has(id));
    if ((a.clipIds || []).some(id => !ids.has(id))) fail('ARTIFACT_NOT_FOUND', `Clipes inexistentes na timeline: ${(a.clipIds || []).filter(id => !ids.has(id)).join(', ')}`);
    let comps = new Set(); try { comps = new Set(require('../creative/creative-engine').creativeEngine.list(pid).map(c => c.id)); } catch {}
    if ((a.compositionIds || []).some(id => !comps.has(id))) fail('ARTIFACT_NOT_FOUND', `Composições inexistentes: ${(a.compositionIds || []).filter(id => !comps.has(id)).join(', ')}`);
    d.artifacts = { clipIds: clipIds.filter(id => ids.has(id)), compositionIds: [...new Set([...(d.artifacts?.compositionIds || []), ...(a.compositionIds || [])])], worldShotIds: [...new Set([...(d.artifacts?.worldShotIds || []), ...(a.worldShotIds || [])])], takeIds: [...new Set([...(d.artifacts?.takeIds || []), ...(a.takeIds || [])])], revision: tl.revision };
    if (missing.length) d.artifacts.lost = missing;
    d.execution = input.execution && EXECUTION.includes(input.execution) ? input.execution : 'applied';
    if (input.error) d.error = str(input.error, 600);
    d.history = [...(d.history || []), { at: now(), by: actor.clientName, change: `execução: ${d.execution}` }].slice(-30);
    const applied = run.decisions.filter(x => x.execution === 'applied');
    if (applied.some(x => (x.technique?.capabilities || []).some(c => ['cut', 'reorder', 'text-edit', 'broll', 'keep-original'].includes(c)))) run.phases['first-cut'] = { ...run.phases['first-cut'], state: 'done', at: run.phases['first-cut'].at || now() };
    if (applied.some(x => (x.technique?.capabilities || []).some(c => ['color', 'lut', 'camera', 'depth', 'shader', 'adjustment-layer', 'reframe'].includes(c)))) run.phases['visual-treatment'] = { state: 'done', at: now() };
    if (applied.some(x => (x.technique?.capabilities || []).some(c => ['composition', 'world', '3d'].includes(c)))) run.phases.compositions = { state: 'done', at: now() };
    if (applied.some(x => (x.technique?.capabilities || []).some(c => ['sfx', 'music', 'voice-treatment'].includes(c)))) run.phases.sound = { state: 'done', at: now() };
    this.save(run, { by: actor.clientName, change: `${d.id}: ${d.execution}` });
    return { decision: d, lostArtifacts: missing.length ? missing : undefined };
  }
  /** Fases: o agente declara o estado; nada impõe ordem. */
  phase(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    const updates = Array.isArray(input.phases) ? input.phases : [{ phase: input.phase, state: input.state, note: input.note }];
    for (const u of updates) {
      if (!PHASES.includes(u.phase)) fail('INVALID_PHASE', `phase: ${PHASES.join(', ')}`);
      if (!PHASE_STATES.includes(u.state)) fail('INVALID_PHASE', `state: ${PHASE_STATES.join(', ')}`);
      if (u.state === 'skipped' && !str(u.note, 5)) fail('SKIP_REASON_REQUIRED', `${u.phase}: diga por que esta fase não se aplica (ex.: "sem música por pedido do usuário")`);
      run.phases[u.phase] = { state: u.state, at: now(), note: str(u.note, 600), by: actor.clientName, startedAt: u.state === 'active' ? now() : run.phases[u.phase]?.startedAt };
    }
    this.save(run, { by: actor.clientName, change: `fases: ${updates.map(u => `${u.phase}=${u.state}`).join(', ')}` });
    return { phases: run.phases };
  }

  /* ------------------------------------------------------------ revisão (derivada) */
  /** Liga as avaliações (creative_direction assess) às decisões do mesmo trecho; fontes separadas. */
  reviewState(pid, run) {
    let asm = []; try { asm = require('../direction/creative-direction').creativeDirection.assessments(pid).assessments; } catch {}
    const since = Date.parse(run.createdAt);
    const mine = asm.filter(a => Date.parse(a.at) >= since);
    const byDecision = {};
    for (const d of run.decisions) {
      // janela da decisão: da criação até a decisão que a substitui (a avaliação que motivou o ajuste fica na antiga)
      const from = Date.parse(d.createdAt) || since, next = d.supersededBy && run.decisions.find(x => x.id === d.supersededBy), until = next ? Date.parse(next.createdAt) || Infinity : Infinity;
      const rel = mine.filter(a => { const t = Date.parse(a.at); return t >= from && t < until; }).filter(a => (d.beatId && a.beatId === d.beatId) || (d.range && a.end > d.range.start + 0.05 && a.start < d.range.end - 0.05));
      if (!rel.length) continue;
      const last = { model: rel.filter(a => a.source === 'model').pop(), human: rel.filter(a => a.source === 'human').pop() };
      byDecision[d.id] = { model: last.model ? { verdict: last.model.verdict, causes: last.model.causes.map(c => c.kind), id: last.model.id, at: last.model.at } : null, human: last.human ? { verdict: last.human.verdict, id: last.human.id } : null };
    }
    let loops = []; try { loops = require('../direction/creative-direction').creativeDirection.loops(pid).loops.filter(l => String(l.id) >= '') ; } catch {}
    return { byDecision, assessments: { model: mine.filter(a => a.source === 'model').length, human: mine.filter(a => a.source === 'human').length, rebuild: mine.filter(a => a.verdict === 'rebuild').length, adjust: mine.filter(a => a.verdict === 'adjust').length, keep: mine.filter(a => a.verdict === 'keep').length }, openLoops: loops.filter(l => l.status === 'open').map(l => ({ id: l.id, beatId: l.beatId, iterations: l.iterations })) };
  }

  /* ------------------------------------------------------------ preferências × resultado */
  compliance(pid, run) {
    const tl = timelineEngine.getTimeline(pid);
    let prefs = null; try { prefs = require('../direction/editorial-preferences').editorialPreferences.digest(pid); } catch {}
    const out = [];
    const captionClips = tl.clips.filter(c => c.type === 'caption' || c.type === 'captions' || tl.tracks.find(t => t.id === c.trackId)?.type === 'caption');
    const speechCaptioned = captionClips.reduce((a, c) => a + (c.duration || 0), 0);
    if (prefs?.captions === 'none' && captionClips.length) out.push({ code: 'PREFERENCE_CAPTIONS_VIOLATED', severity: 'error', detail: `O usuário pediu sem legendas e há ${captionClips.length} clipe(s) de legenda (${r3(speechCaptioned)} s).` });
    if (prefs?.captions === 'selective' && speechCaptioned > tl.duration * 0.6) out.push({ code: 'PREFERENCE_CAPTIONS_SELECTIVE', severity: 'warning', detail: `Destaques seletivos pedidos, mas ${Math.round(speechCaptioned / Math.max(1, tl.duration) * 100)}% da duração tem legenda.` });
    if (prefs?.captions === 'full' && !captionClips.length) out.push({ code: 'PREFERENCE_CAPTIONS_MISSING', severity: 'warning', detail: 'O usuário espera legendas completas e não há nenhuma.' });
    // densidade de efeitos: medida, não nota — o agente compara com a intensidade pedida
    const fx = tl.clips.filter(c => c.compositionId || (c.type === 'graphic' || c.type === 'motion') || c.effects?.length || (c.transition && c.transition.type && c.transition.type !== 'cut') || c.keyframes && Object.keys(c.keyframes).length);
    // taxa instável em peças curtas: janela mínima de 30 s (2 elementos em 14 s não é "intenso")
    const perMin = r3(fx.length / Math.max(0.5, tl.duration / 60));
    if (['minimal', 'restrained'].includes(prefs?.intensity) && perMin > 6) out.push({ code: 'PREFERENCE_INTENSITY_CHECK', severity: 'warning', detail: `Intensidade "${prefs.intensity}" pedida; há ${perMin} elementos tratados por minuto (${fx.length} no total; composições, gráficos, efeitos, transições, keyframes). Confirme se cada um tem função.` });
    // decisões aprovadas pelo usuário cujos clipes sumiram
    for (const d of run.decisions.filter(x => x.review === 'approved-by-user')) {
      const ids = new Set(tl.clips.map(c => c.id)), lost = (d.artifacts?.clipIds || []).filter(id => !ids.has(id));
      if (lost.length) out.push({ code: 'APPROVED_DECISION_CHANGED', severity: 'error', detail: `${d.id} (aprovada pelo usuário) perdeu ${lost.length} clipe(s): ${lost.slice(0, 6).join(', ')}` });
    }
    // duração alvo
    const target = run.plan.video?.durationTarget || run.goal.durationTarget;
    if (target && Math.abs(tl.duration - target) > Math.max(5, target * 0.15)) out.push({ code: 'DURATION_OFF_TARGET', severity: 'info', detail: `Timeline com ${r3(tl.duration)} s; alvo ${target} s.` });
    return { preferences: prefs, effectsPerMinute: perMin, captionSeconds: r3(speechCaptioned), checks: out };
  }

  /* ------------------------------------------------------------ guarda no gateway MCP */
  /**
   * Chamado por executeMcpTool antes de executar uma ferramenta de AGENTE num projeto com produção ativa.
   * Bloqueia o que a autonomia/orçamento não permitem e devolve um replay quando a chave de idempotência
   * já foi usada. Ferramentas de leitura e a própria creative_production sempre passam.
   */
  guard(pid, tool, args, scope, ctx = {}) {
    if (!pid || !ctx.agent) return null;
    const idx = (() => { try { return this.index(pid); } catch { return null; } })();
    if (!idx?.activeRunId) {
      // depois da entrega: só registra o QA técnico na produção mais recente (sem contar nem bloquear), para anexá-lo a uma nova entrega
      if (tool === 'qa_analyze_export' && idx?.runs?.[0]?.status === 'delivered') return { runId: idx.runs[0].id, family: 'read', started: Date.now(), metaOnly: true };
      return null;
    }
    const run = readJson(runFile(pid, idx.activeRunId), null); if (!run) return null;
    const fam = familyOf(tool, args, scope);
    const m = readMeter(pid, run.id);
    m.calls++; m.byFamily[fam] = (m.byFamily[fam] || 0) + 1; m.byTool[tool] = (m.byTool[tool] || 0) + 1; m.lastCallAt = now();
    if (tool === 'creative_direction' && ['assess', 'loop-step'].includes(args.action)) m.reviewCycles++;
    if ((tool === 'creative_review' && ['observe', 'packet'].includes(args.action)) || (tool === 'creative_direction' && ['take-save', 'loop-start', 'loop-step'].includes(args.action) && args.observe !== false)) m.inspectSegments++;
    try { m.peakRssMb = Math.max(m.peakRssMb || 0, Math.round(process.memoryUsage().rss / 1048576)); } catch {}
    const block = (code, message) => { m.blocked = [...(m.blocked || []), { at: now(), tool, action: args.action, code }].slice(-50); writeMeter(pid, run.id, m); throw Object.assign(new Error(message), { code, status: 409 }); };
    const free = fam === 'read' || tool === 'creative_production';
    if (fam === 'capture') block('CAPTURE_REQUIRES_USER', 'Uma produção autônoma não inicia gravação de tela, câmera ou microfone: isso exige ação explícita do usuário no editor.');
    if (!free && run.status === 'paused') block('PRODUCTION_PAUSED', `Produção ${run.id} pausada (${run.pausedReason || 'pelo usuário'}). Retome com creative_production action=resume.`);
    if (!free && run.status === 'budget-exhausted') block('PRODUCTION_BUDGET_EXHAUSTED', 'Orçamento da produção esgotado. Entregue o que existe (deliver) ou peça ao usuário mais orçamento (budget, pela interface).');
    // idempotência: a mesma chave devolve o resultado gravado, sem repetir a mutação
    if (args.idempotencyKey && !free) {
      const key = String(args.idempotencyKey).slice(0, 120), argsHash = hash({ tool, ...args, idempotencyKey: undefined });
      const prev = m.idem?.[key];
      if (prev) { writeMeter(pid, run.id, m); if (prev.argsHash !== argsHash) block('IDEMPOTENCY_KEY_REUSED', `A chave ${key} já foi usada com outros argumentos (${prev.tool}).`); return { replay: { replayed: true, idempotencyKey: key, at: prev.at, tool: prev.tool, result: prev.result, note: 'Chamada repetida: a mutação original NÃO foi executada de novo.' } }; }
      m.pendingIdem = { key, argsHash, tool };
    }
    if (!free) {
      const allow = AUTONOMY[run.autonomy] || AUTONOMY['first-cut'];
      if (fam === 'cut' && !allow.cut) block('AUTONOMY_LIMIT', `Autonomia "${AUTONOMY_LABEL[run.autonomy]}": ${tool}${args.action ? ' ' + args.action : ''} altera a timeline. Registre a proposta (decide/plan) para o usuário aprovar ou peça mais autonomia.`);
      if (fam === 'visual' && !allow.visual) block('AUTONOMY_LIMIT', `Autonomia "${AUTONOMY_LABEL[run.autonomy]}": tratamento visual/sonoro autoral (${tool}${args.action ? ' ' + args.action : ''}) fica para o nível "direct-review".`);
      if (fam === 'preview' && !allow.preview) block('AUTONOMY_LIMIT', `Autonomia "${AUTONOMY_LABEL[run.autonomy]}": sem renders. Use quadros (media_get_frame, creative_composition look) para propor.`);
      if (fam === 'export' && !allow.export) block('AUTONOMY_LIMIT', `Autonomia "${AUTONOMY_LABEL[run.autonomy]}": exportar exige "produce-export" aprovado pelo usuário.`);
      const b = run.budget, rs = renderSecondsSince(pid, run.createdAt);
      const over = [];
      if (m.calls > b.mcpCalls) over.push(`chamadas MCP ${m.calls}/${b.mcpCalls}`);
      if (m.reviewCycles > b.modelReviewCycles) over.push(`ciclos de revisão ${m.reviewCycles}/${b.modelReviewCycles}`);
      if (m.inspectSegments > b.inspectSegments) over.push(`trechos inspecionados ${m.inspectSegments}/${b.inspectSegments}`);
      if (rs.seconds + ((m.ms.visual || 0) + (m.ms.preview || 0)) / 1000 > b.renderSeconds) over.push(`render ${Math.round(rs.seconds + ((m.ms.visual || 0) + (m.ms.preview || 0)) / 1000)}/${b.renderSeconds} s`);
      if (fam === 'export' && (m.exportJobs?.length || 0) >= b.exports) over.push(`exportações ${m.exportJobs.length}/${b.exports}`);
      if ((Date.now() - Date.parse(run.createdAt)) / 60000 > b.wallMinutes) over.push(`tempo ${Math.round((Date.now() - Date.parse(run.createdAt)) / 60000)}/${b.wallMinutes} min`);
      if (over.length) {
        run.status = 'budget-exhausted'; run.budgetExhausted = { at: now(), over };
        this.save(run, { by: 'gateway', change: `orçamento esgotado: ${over.join(', ')}` });
        block('PRODUCTION_BUDGET_EXHAUSTED', `Orçamento da produção esgotado (${over.join(', ')}). Leituras continuam liberadas; entregue o melhor estado (deliver) ou peça mais orçamento ao usuário.`);
      }
    }
    writeMeter(pid, run.id, m);
    return { runId: run.id, family: fam, started: Date.now() };
  }
  /** Depois da chamada: custo, idempotência, jobs de exportação. */
  after(pid, token, tool, args, result, ok) {
    if (!token?.runId) return;
    const m = readMeter(pid, token.runId);
    if (token.metaOnly) {
      if (ok && tool === 'qa_analyze_export' && result && typeof result === 'object') { const jobId = String(result.jobId || args.jobId || ''); if (jobId) { m.qaByJob = { ...(m.qaByJob || {}), [jobId]: { at: now(), passed: result.passed, errors: result.metrics?.errorCount, warnings: result.metrics?.warningCount, revision: result.renderedRevision || result.revision, afterDelivery: true } }; writeMeter(pid, token.runId, m); } }
      return;
    }
    const ms = Date.now() - token.started;
    m.ms[token.family] = (m.ms[token.family] || 0) + ms;
    if (!ok) m.failures++;
    if (ok && m.pendingIdem && m.pendingIdem.tool === tool) {
      const { _images, _audio, timeline, ...slim } = result && typeof result === 'object' ? result : { value: result };
      let stored = slim; try { if (Buffer.byteLength(JSON.stringify(slim)) > 48 * 1024) stored = { truncated: true, revision: slim.revision, summary: slim.summary || slim.note }; } catch { stored = { truncated: true }; }
      m.idem = { ...(m.idem || {}), [m.pendingIdem.key]: { argsHash: m.pendingIdem.argsHash, tool, at: now(), result: stored } };
      const keys = Object.keys(m.idem); if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete m.idem[k];
    }
    delete m.pendingIdem;
    if (ok && tool === 'qa_analyze_export' && result && typeof result === 'object') {
      const jobId = String(result.jobId || args.jobId || ''); if (jobId) m.qaByJob = { ...(m.qaByJob || {}), [jobId]: { at: now(), passed: result.passed, errors: result.metrics?.errorCount, warnings: result.metrics?.warningCount, revision: result.renderedRevision || result.revision } };
    }
    if (ok && token.family === 'export') { const jobId = result?.jobId || result?.job?.id || result?.id; m.exportJobs = [...(m.exportJobs || []), { at: now(), tool, jobId: jobId ? String(jobId) : null }].slice(-50); }
    try { m.lastRevision = timelineEngine.getTimeline(pid).revision; } catch {}
    writeMeter(pid, token.runId, m);
  }

  /* ------------------------------------------------------------ retomada */
  async resume(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    if (['delivered', 'cancelled'].includes(run.status)) fail('PRODUCTION_CLOSED', `Produção ${run.status}; inicie outra para continuar editando com orçamento novo`);
    const tl = timelineEngine.getTimeline(pid), m = readMeter(pid, run.id);
    const ids = new Set(tl.clips.map(c => c.id)), report = { drifted: [], failedRenders: [], missingMedia: [], openLoops: [], staleCompositions: [], manualEdits: [], pendingDecisions: [] };
    for (const d of run.decisions) {
      if (['superseded', 'dropped'].includes(d.execution)) continue;
      const lost = (d.artifacts?.clipIds || []).filter(id => !ids.has(id));
      if (lost.length && d.execution === 'applied') { d.execution = 'drifted'; d.artifacts.lost = lost; report.drifted.push({ id: d.id, lost }); }
      if (['planned', 'in-progress', 'failed', 'drifted'].includes(d.execution)) report.pendingDecisions.push({ id: d.id, execution: d.execution, level: d.level, sequenceId: d.sequenceId, narrativeGoal: str(d.narrativeGoal, 120) });
    }
    try { const { renderService } = require('../export/render-service'); for (const j of renderService.listJobs(pid)) if (Date.parse(j.createdAt || 0) >= Date.parse(run.createdAt) && ['failed', 'cancelled', 'interrupted'].includes(j.status)) report.failedRenders.push({ id: j.id, kind: j.kind, status: j.status, error: str(j.error, 200) }); } catch {}
    try { const { mediaService } = require('../media/media-service'); for (const md of await mediaService.listMedia(pid)) { let ok = true; try { ok = fs.existsSync(mediaService.resolveMediaFile(pid, md.name)); } catch { ok = false; } if (!ok) report.missingMedia.push(md.name); } } catch {}
    try { report.openLoops = require('../direction/creative-direction').creativeDirection.loops(pid).loops.filter(l => l.status === 'open').map(l => ({ id: l.id, beatId: l.beatId, iterations: l.iterations })); } catch {}
    try { const ce = require('../creative/creative-engine').creativeEngine; for (const cid of new Set(run.decisions.flatMap(d => d.artifacts?.compositionIds || []))) { try { const c = ce.get(pid, cid); const st = c.render?.status || c.renderStatus; if (st === 'failed' || (c.review && c.review.sourceHash !== c.sourceHash)) report.staleCompositions.push({ id: cid, status: st || 'unreviewed-change' }); } catch { report.staleCompositions.push({ id: cid, status: 'missing' }); } } } catch {}
    try { for (const h of timelineEngine.getHistory(pid)) { if (Date.parse(h.savedAt || 0) < Date.parse(run.createdAt)) continue; if (/desktop-user|web-ui|local|user/i.test(h.updatedBy || '')) report.manualEdits.push({ revision: h.revision, at: h.savedAt, summary: str(h.summary, 160), by: h.updatedBy }); } } catch {}
    const reason = str(input.reason, 400) || (m.lastRevision && m.lastRevision !== tl.revision ? 'timeline mudou desde a última chamada do agente' : 'retomada');
    const prevStatus = run.status;
    if (run.status === 'paused' && (!actor.agent || input.userInstruction)) run.status = 'active';
    run.recoveries = [...(run.recoveries || []), { at: now(), by: actor.clientName, reason, fromStatus: prevStatus, drifted: report.drifted.length, failedRenders: report.failedRenders.length, manualEdits: report.manualEdits.length, missingMedia: report.missingMedia.length }].slice(-50);
    this.save(run, { by: actor.clientName, change: 'retomada', reason });
    const order = PHASES.filter(p => !['done', 'skipped'].includes(run.phases[p]?.state));
    return { run: this.view(pid, run), recovery: report, resumeFrom: { pendingPhases: order.slice(0, 6), pendingDecisions: report.pendingDecisions.slice(0, 30) },
      guidance: [report.manualEdits.length ? 'O usuário editou à mão desde o início: leia as mudanças (timeline_compare_revisions) e NÃO desfaça; trate-as como decisões aprovadas.' : null, report.drifted.length ? 'Decisões com artefatos perdidos: reaplique só se o usuário não removeu de propósito.' : null, report.failedRenders.length ? 'Renders falharam: repita só o necessário (render parcial/regional).' : null, report.missingMedia.length ? 'Mídia ausente: media_relink ou peça o arquivo; não substitua por material inventado.' : null, report.openLoops.length ? 'Ciclos de revisão abertos: feche (loop-close) ou continue.' : null].filter(Boolean) };
  }
  pause(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    if (run.status !== 'active') fail('PRODUCTION_NOT_ACTIVE', `Produção ${run.status}`);
    run.status = 'paused'; run.pausedReason = str(input.reason, 300) || (actor.agent ? 'agente' : 'usuário');
    this.save(run, { by: actor.clientName, change: 'pausa', reason: run.pausedReason });
    return { run: this.view(pid, run) };
  }
  /** Usuário (UI) muda autonomia/orçamento. O agente só pode REDUZIR. */
  configure(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    const order = Object.keys(AUTONOMY);
    if (input.autonomy) {
      if (!AUTONOMY[input.autonomy]) fail('INVALID_AUTONOMY', order.join(' | '));
      if (actor.agent && order.indexOf(input.autonomy) > order.indexOf(run.autonomy)) fail('USER_DECISION_REQUIRED', 'Só o usuário aumenta a autonomia da produção');
      run.autonomy = input.autonomy;
    }
    // identificação do modelo conectado (produção iniciada pela interface): registra, não amplia permissão
    if (input.model && (!run.model || !actor.agent)) run.model = str(input.model, 120);
    if (input.budget) {
      const nb = this.normalizeBudget({ ...run.budget, ...input.budget });
      if (actor.agent && Object.keys(nb).some(k => nb[k] > run.budget[k])) fail('USER_DECISION_REQUIRED', 'Só o usuário aumenta o orçamento da produção');
      run.budget = nb;
      if (run.status === 'budget-exhausted' && !actor.agent) { run.status = 'active'; run.budgetExhausted = null; }
    }
    this.save(run, { by: actor.clientName, change: 'configuração', autonomy: run.autonomy });
    return { run: this.view(pid, run) };
  }

  /* ------------------------------------------------------------ entrega */
  async deliver(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    if (actor.agent && !AUTONOMY[run.autonomy].export && !input.exportPath && !input.jobId && !String(input.notes || '').trim()) fail('DELIVERY_NOTES_REQUIRED', 'Sem autonomia de export, a entrega é o estado editável da timeline: descreva em notes o que foi feito e o que falta (ou peça produce-export ao usuário).');
    let file = input.exportPath ? path.resolve(String(input.exportPath)) : null;
    if (file) {
      // só arquivos produzidos para este projeto: saída de um export concluído dele ou algo dentro da pasta do projeto
      const { renderService } = require('../export/render-service'), base = require('../storage').storage.projectPaths(pid).base;
      const fromJob = renderService.listJobs(pid).some(j => j.status === 'completed' && j.outputPath && path.resolve(j.outputPath) === file);
      if (!fromJob && !file.toLowerCase().startsWith(path.resolve(base).toLowerCase() + path.sep)) fail('EXPORT_PATH_NOT_ALLOWED', 'exportPath precisa ser a saída de um export deste projeto (prefira jobId)');
    }
    if (input.jobId) { const { renderService } = require('../export/render-service'); const j = renderService.getJob(String(input.jobId)); if (!j || j.projectId !== pid) fail('JOB_NOT_FOUND', 'Job de exportação não encontrado neste projeto'); if (j.status !== 'completed') fail('EXPORT_NOT_COMPLETED', `Job ${j.status}`); file = j.outputPath; }
    const tl = timelineEngine.getTimeline(pid);
    const delivery = { id: uid('dlv'), at: now(), by: actor.clientName, revision: tl.revision, timelineDuration: r3(tl.duration), editable: true, notes: str(input.notes, 3000), limitations: (input.limitations || []).map(x => str(x, 600)).slice(0, 30) };
    if (file) {
      if (!fs.existsSync(file)) fail('EXPORT_NOT_FOUND', 'Arquivo exportado não existe');
      const probe = await probe_(file);
      if (!probe.video) fail('EXPORT_INVALID', 'O arquivo não tem vídeo legível');
      delivery.file = file; delivery.bytes = fs.statSync(file).size; delivery.sha256 = await sha256File(file); delivery.probe = probe;
      delivery.durationMatches = Math.abs((probe.duration || 0) - tl.duration) <= 0.5;
      if (!delivery.durationMatches) delivery.limitations.push(`Duração exportada ${probe.duration} s ≠ timeline ${r3(tl.duration)} s`);
      const dup = run.deliveries.find(x => x.sha256 === delivery.sha256);
      if (dup) {
        const qa = input.qaReport ? { passed: input.qaReport.passed, errors: input.qaReport.errorCount ?? input.qaReport.metrics?.errorCount, warnings: input.qaReport.warningCount ?? input.qaReport.metrics?.warningCount } : (input.jobId ? readMeter(pid, run.id).qaByJob?.[String(input.jobId)] : null);
        if (qa && !dup.technicalQa) { dup.technicalQa = { passed: qa.passed, errors: qa.errors, warnings: qa.warnings }; this.save(run, { by: actor.clientName, change: 'QA técnico anexado à entrega' }); }
        return { delivery: dup, replayed: true };
      }
    }
    const qaSeen = input.jobId ? readMeter(pid, run.id).qaByJob?.[String(input.jobId)] : null;
    const qaNow = input.qaReport ? { passed: input.qaReport.passed, errors: input.qaReport.errorCount ?? input.qaReport.metrics?.errorCount } : qaSeen;
    if (qaNow && qaNow.passed === false && input.final !== false && !str(input.acceptQaFailure, 400)) fail('QA_FAILED', `O QA técnico deste arquivo reprovou (${qaNow.errors ?? '?'} erro(s)). Corrija e exporte de novo, ou entregue como parcial (final:false) com limitations; acceptQaFailure exige o motivo.`);
    if (!input.qaReport && qaSeen) delivery.technicalQa = { passed: qaSeen.passed, errors: qaSeen.errors, warnings: qaSeen.warnings, source: 'qa_analyze_export registrado pelo gateway' };
    if (input.qaReport) delivery.technicalQa = { passed: input.qaReport.passed, errors: input.qaReport.errorCount ?? input.qaReport.metrics?.errorCount, warnings: input.qaReport.warningCount ?? input.qaReport.metrics?.warningCount };
    delivery.compliance = this.compliance(pid, run).checks;
    // fidelidade ao pedido antes de fechar: restrição dura violada bloqueia a entrega final (como o QA reprovado)
    const fid = require('../direction/creative-contract').creativeContract.fidelity(pid, run);
    if (fid.hardFailures.length && input.final !== false && !str(input.acceptFidelityGap, 400)) fail('BRIEF_FIDELITY_FAILED', `A entrega viola o que o usuário pediu: ${fid.checks.filter(c => c.hard && c.status === 'fail').map(c => `${c.label} (${c.detail})`).join('; ')}. Corrija, entregue como parcial (final:false) ou explique em acceptFidelityGap.`);
    delivery.fidelity = { verdict: fid.verdict, checks: fid.checks.map(c => ({ id: c.id, label: c.label, status: c.status, hard: c.hard || undefined, detail: c.detail })), acceptedGap: str(input.acceptFidelityGap, 400) || undefined };
    for (const c of fid.checks.filter(x => ['fail', 'warn'].includes(x.status))) delivery.limitations.push(`Fidelidade (${c.status === 'fail' ? 'fora' : 'atenção'}): ${c.label} — ${c.detail}`);
    run.deliveries = [...run.deliveries, delivery].slice(-20);
    run.limitations = [...new Set([...(run.limitations || []), ...delivery.limitations])].slice(-60);
    if (file) { run.phases.export = { state: 'done', at: now() }; run.phases.verify = { state: 'done', at: now(), note: `ffprobe ${delivery.probe.duration} s, ${delivery.probe.width}×${delivery.probe.height}` }; }
    run.phases.delivery = { state: 'done', at: now() };
    if (input.final !== false) run.status = 'delivered';
    this.save(run, { by: actor.clientName, change: 'entrega', file: file ? path.basename(file) : null });
    return { delivery, run: this.view(pid, run), note: 'A timeline continua editável; uma nova produção pode partir deste estado. Validação humana segue pendente até alguém avaliar (human-review pela interface).' };
  }
  close(pid, input = {}, actor = {}) {
    const run = this.get(pid, input.runId);
    run.status = 'cancelled'; run.closedReason = str(input.reason, 400);
    this.save(run, { by: actor.clientName, change: 'encerrada', reason: run.closedReason });
    return { run: this.view(pid, run) };
  }

  /* ------------------------------------------------------------ amostras e validação humana (D4) */
  /** Amostras curtas para julgamento humano: bruto, primeira edição, edição revisada, referência. */
  async sample(pid, input = {}, actor = {}) {
    let run = this.get(pid, input.runId);
    const KINDS = ['raw', 'first-cut', 'revised', 'reference', 'final'];
    if (!KINDS.includes(input.kind)) fail('INVALID_SAMPLE', `kind: ${KINDS.join(' | ')}`);
    let file = input.file ? String(input.file) : null;
    if (input.observationId) file = require('../review/perceptual-review').perceptualReview.get(pid, input.observationId).video;
    if (input.takeId) { const t = require('../direction/creative-direction').creativeDirection.getTake(pid, input.takeId); if (!t.observationId) fail('OBSERVATION_REQUIRED', 'O take não tem observação renderizada'); file = require('../review/perceptual-review').perceptualReview.get(pid, t.observationId).video; }
    if (input.mediaName) { const { mediaService } = require('../media/media-service'); file = mediaService.resolveMediaFile(pid, input.mediaName); }
    if (!file || !fs.existsSync(file)) fail('SAMPLE_FILE_REQUIRED', 'Informe observationId, takeId, mediaName ou file existente');
    // cópia dentro do projeto: a amostra continua comparável mesmo se o preview/observação for limpo
    const d = path.join(dir(pid), 'samples'); fs.mkdirSync(d, { recursive: true });
    const id = uid('smp'), dest = path.join(d, `${id}${path.extname(file) || '.mp4'}`);
    const start = Number(input.start) || 0, end = Number(input.end) || 0;
    if (input.mediaName && end > start) { await cutSegment(file, dest, start, end); run = this.get(pid, run.id); } else fs.copyFileSync(file, dest);
    const s = { id, kind: input.kind, label: str(input.label, 160) || input.kind, group: str(input.group, 80) || 'default', file: dest, range: end > start ? { start, end } : undefined, at: now(), by: actor.clientName, note: str(input.note, 800), probe: await probe_(dest) };
    run.samples = [...(run.samples || []).filter(x => !(x.group === s.group && x.kind === s.kind && input.replace)), s].slice(-60);
    this.save(run, { by: actor.clientName, change: `amostra ${s.kind}` });
    return { sample: s };
  }
  /** Avaliação humana: só pela interface (pessoa real). O modelo que editou não se avalia como humano. */
  humanReview(pid, input = {}, actor = {}) {
    if (actor.agent) fail('HUMAN_ONLY', 'Avaliação humana é registrada por uma pessoa na interface. Um modelo não se declara avaliador humano; use creative_direction assess (fonte model).', 403);
    const run = this.get(pid, input.runId);
    // E6: fidelidade ao pedido, narrativa, qualidade visual, movimento, áudio, originalidade, satisfação geral (+ critérios antigos)
    const CRIT = ['brief-fidelity', 'narrative', 'visual-quality', 'motion', 'audio', 'originality', 'overall', 'clarity', 'visual-fit', 'animation', 'cuts', 'framing', 'continuity', 'sound', 'rhythm'];
    const rate = obj => { const o = {}; for (const [k, v] of Object.entries(obj || {})) { if (!CRIT.includes(k)) continue; const n = Number(v); if (Number.isInteger(n) && n >= 1 && n <= 5) o[k] = n; } return o; };
    const ratings = rate(input.ratings);
    let blind = null;
    if (input.pairId) {
      const pair = (run.blindPairs || []).find(p => p.id === input.pairId); if (!pair) fail('PAIR_NOT_FOUND', 'Comparação às cegas não encontrada');
      const A = rate(input.versions?.A), B = rate(input.versions?.B);
      if (!Object.keys(A).length || !Object.keys(B).length) fail('RATINGS_REQUIRED', `Avalie A e B (1–5) em: ${CRIT.slice(0, 7).join(', ')}`);
      // a pessoa vê só A/B; o mapeamento para primeira edição/revisada é resolvido aqui e fica gravado
      blind = { pairId: pair.id, group: pair.group, A: { sampleId: pair.A, kind: pair.kinds.A, ratings: A }, B: { sampleId: pair.B, kind: pair.kinds.B, ratings: B }, preferred: ['A', 'B', 'equal'].includes(input.preferred) ? input.preferred : undefined };
      blind.preferredKind = blind.preferred === 'equal' ? 'equal' : blind.preferred ? pair.kinds[blind.preferred] : undefined;
    } else if (!Object.keys(ratings).length) fail('RATINGS_REQUIRED', `ratings 1–5 em: ${CRIT.join(', ')}`);
    const seg = input.segmentToFix;
    const r = { id: uid('hum'), at: now(), reviewer: str(input.reviewer, 80) || 'pessoa', sampleId: str(input.sampleId, 64), group: str(input.group, 80) || blind?.group, ratings: Object.keys(ratings).length ? ratings : undefined, blind: blind || undefined,
      mainProblem: str(input.mainProblem, 600), mainQuality: str(input.mainQuality, 600), segmentToFix: seg && typeof seg === 'object' ? { start: Number(seg.start) || 0, end: Number(seg.end) || 0, note: str(seg.note, 300) } : str(seg, 300),
      wouldPublish: ['yes', 'with-changes', 'no'].includes(input.wouldPublish) ? input.wouldPublish : undefined, manualWork: str(input.manualWork, 600),
      manualInterventionNeeded: ['none', 'minor', 'major'].includes(input.manualInterventionNeeded) ? input.manualInterventionNeeded : undefined, approved: input.approved === true ? true : input.approved === false ? false : undefined, notes: str(input.notes, 3000) };
    run.humanReviews = [...(run.humanReviews || []), r].slice(-200);
    this.save(run, { by: 'human:' + r.reviewer, change: blind ? 'avaliação humana às cegas' : 'avaliação humana' });
    return { review: r };
  }
  /** Par às cegas (primeira edição × revisada, ordem sorteada) para o benchmark humano. Só pela interface. */
  blindPair(pid, input = {}, actor = {}) {
    if (actor.agent) fail('HUMAN_ONLY', 'A comparação às cegas é montada para uma pessoa na interface.', 403);
    const run = this.get(pid, input.runId), group = str(input.group, 80) || 'default';
    const list = (run.samples || []).filter(s => s.group === group);
    const first = [...list].reverse().find(s => s.kind === 'first-cut'), rev = [...list].reverse().find(s => ['revised', 'final'].includes(s.kind));
    if (!first || !rev) fail('SAMPLES_REQUIRED', 'O grupo precisa de uma primeira edição e de uma revisada (sample kind first-cut e revised/final).');
    const flip = crypto.randomInt(2) === 1;
    const pair = { id: uid('pair'), at: now(), group, A: flip ? rev.id : first.id, B: flip ? first.id : rev.id, kinds: { A: flip ? rev.kind : 'first-cut', B: flip ? 'first-cut' : rev.kind } };
    run.blindPairs = [...(run.blindPairs || []), pair].slice(-50);
    this.save(run, { by: 'user', change: 'comparação às cegas' });
    return { pair: { id: pair.id, group, A: pair.A, B: pair.B } };
  }
  /** Aprovação/rejeição de decisão pelo usuário (UI). */
  userDecision(pid, input = {}, actor = {}) {
    if (actor.agent) fail('USER_DECISION_REQUIRED', 'Só o usuário aprova ou rejeita decisões', 403);
    const run = this.get(pid, input.runId);
    const d = run.decisions.find(x => x.id === input.decisionId); if (!d) fail('DECISION_NOT_FOUND', 'Decisão não encontrada');
    if (!['approved-by-user', 'rejected-by-user', 'unreviewed'].includes(input.review)) fail('INVALID_DECISION', 'review: approved-by-user | rejected-by-user | unreviewed');
    d.review = input.review; d.userNote = str(input.note, 1000);
    d.history = [...(d.history || []), { at: now(), by: 'user', change: `usuário: ${input.review}` }].slice(-30);
    this.save(run, { by: 'user', change: `${d.id}: ${input.review}` });
    return { decision: d };
  }

  /* ------------------------------------------------------------ métricas e relatório (D4) */
  metrics(pid, input = {}) {
    const run = this.get(pid, input.runId), m = readMeter(pid, run.id);
    const since = Date.parse(run.createdAt), until = run.status === 'delivered' ? Date.parse(run.deliveries[run.deliveries.length - 1]?.at || run.updatedAt) : Date.now();
    let activity = []; try { activity = require('./production-service').productionService.readActivity(pid, { limit: 5000 }).filter(e => Date.parse(e.ts) >= since && Date.parse(e.ts) <= until + 1000); } catch {}
    const agentCalls = activity.filter(e => e.transport !== 'web');
    const userCalls = activity.filter(e => e.transport === 'web' && !e.readOnly);
    const phaseTimes = {};
    for (const p of PHASES) { const s = run.phases[p]; if (s?.state === 'done' && s.startedAt) phaseTimes[p] = r3((Date.parse(s.at) - Date.parse(s.startedAt)) / 1000); }
    const familyMs = { ...m.ms };
    const toolMs = {}; for (const e of agentCalls) toolMs[e.tool] = (toolMs[e.tool] || 0) + (e.ms || 0);
    const stage = (re) => r3(agentCalls.filter(e => re.test(e.tool + ' ' + (e.summary || ''))).reduce((a, e) => a + (e.ms || 0), 0) / 1000);
    const rs = renderSecondsSince(pid, run.createdAt);
    let manual = []; try { manual = timelineEngine.getHistory(pid).filter(h => Date.parse(h.savedAt || 0) >= since && /desktop-user|web-ui|user/i.test(h.updatedBy || '')); } catch {}
    const rv = this.reviewState(pid, run);
    return {
      runId: run.id, model: run.model || null, wallSeconds: r3((until - since) / 1000),
      mcp: { calls: m.calls, logged: agentCalls.length, failures: agentCalls.filter(e => e.ok === false).length, byFamily: m.byFamily, topTools: Object.entries(m.byTool).sort((a, b) => b[1] - a[1]).slice(0, 15), blocked: (m.blocked || []).length },
      seconds: { analysis: stage(/^media_(analyze|transcribe|semantics)|media_semantics|audio_analyze|media_get_storyboard|creative_reference/), assembly: stage(/^timeline_|speech_edit|transcript_edit|editorial_director|creative_plan_apply|montage/), visualCreation: stage(/creative_composition|creative_world|visual_pipeline|presenter_|color_grade|graphics_add|motion_/), review: stage(/creative_review|creative_direction|qa_analyze/), export: stage(/render_export|qa_analyze_export/), byFamily: Object.fromEntries(Object.entries(familyMs).map(([k, v]) => [k, r3(v / 1000)])), renderJobs: rs },
      phaseSeconds: phaseTimes,
      manualInterventions: { timelineEdits: manual.length, uiCalls: userCalls.length, detail: manual.slice(0, 20).map(h => ({ revision: h.revision, at: h.savedAt, summary: str(h.summary, 120) })) },
      rebuilds: run.decisions.filter(d => d.change === 'rebuild').length, adjustments: run.decisions.filter(d => d.change === 'adjust').length, assessments: rv.assessments,
      recoveries: (run.recoveries || []).length, exports: (m.exportJobs || []).length, deliveries: run.deliveries.length,
      resources: { peakServerRssMb: m.peakRssMb || null, gpu: 'lease compartilhada (render/visão/TTS); uso por chamada não medido aqui' },
      externalCostUsd: 0, externalCostNote: 'Nenhum provedor pago faz parte do fluxo; se o usuário configurar um provedor de visão, o custo aparece no relatório dele.',
      note: 'Métricas operacionais. Não medem qualidade: número de efeitos, ferramentas ou transições não indica uma boa edição.'
    };
  }
  /** Relatório de validação da produção: o que o agente decidiu, com que evidência, o que revisou e o que falta. */
  report(pid, input = {}) {
    const run = this.get(pid, input.runId);
    const live = run.decisions.filter(d => !['superseded', 'dropped'].includes(d.execution));
    const caps = {}; for (const d of live) for (const c of d.technique?.capabilities || []) caps[c] = (caps[c] || 0) + 1;
    const ev = {}; for (const d of live) for (const e of d.evidence || []) ev[e.kind] = (ev[e.kind] || 0) + 1;
    const rv = this.reviewState(pid, run), human = run.humanReviews || [];
    const humanStatus = human.length ? (human.some(h => h.approved === true) ? 'avaliado por humano (há aprovação)' : 'avaliado por humano (sem aprovação)') : 'não validado por humano';
    return {
      runId: run.id, goal: run.goal, autonomy: run.autonomy, model: run.model || null, status: run.status,
      decisions: { total: run.decisions.length, live: live.length, byLevel: Object.fromEntries(LEVELS.map(l => [l, live.filter(d => d.level === l).length])), applied: live.filter(d => d.execution === 'applied').length, pending: live.filter(d => ['planned', 'in-progress', 'failed', 'drifted'].includes(d.execution)).length, rebuilt: run.decisions.filter(d => d.change === 'rebuild').map(d => ({ id: d.id, supersedes: d.supersedes, why: str(d.whyRebuild, 300), from: str(run.decisions.find(x => x.id === d.supersedes)?.technique?.approach, 200), to: str(d.technique?.approach, 200) })) },
      capabilitiesUsed: caps, evidenceKinds: ev,
      review: { byDecision: rv.byDecision, counts: rv.assessments, openLoops: rv.openLoops },
      compliance: this.compliance(pid, run),
      deliveries: run.deliveries.map(d => ({ id: d.id, at: d.at, file: d.file, duration: d.probe?.duration, sha256: d.sha256, technicalQa: d.technicalQa, limitations: d.limitations })),
      samples: (run.samples || []).map(s => ({ id: s.id, kind: s.kind, group: s.group, label: s.label, duration: s.probe?.duration })),
      validation: { technical: run.deliveries.some(d => d.technicalQa) ? 'QA técnico registrado na entrega' : 'sem QA técnico registrado', model: rv.assessments.model ? `${rv.assessments.model} avaliação(ões) do modelo` : 'sem avaliação do modelo', human: humanStatus, humanReviews: human.length },
      benchmark: (() => {
        // só avaliações humanas às cegas; médias por versão real (revelada depois da nota)
        const blind = human.filter(h => h.blind); if (!blind.length) return { blindReviews: 0, note: 'Sem comparação às cegas registrada por pessoa.' };
        const agg = {}, pref = {};
        for (const h of blind) { for (const side of ['A', 'B']) { const v = h.blind[side]; const a = agg[v.kind] ||= {}; for (const [k, n] of Object.entries(v.ratings)) (a[k] ||= []).push(n); } const p = h.blind.preferredKind || 'sem preferência'; pref[p] = (pref[p] || 0) + 1; }
        const mean = xs => Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 100) / 100;
        return { blindReviews: blind.length, preferred: pref, meanRatings: Object.fromEntries(Object.entries(agg).map(([kind, a]) => [kind, Object.fromEntries(Object.entries(a).map(([k, xs]) => [k, mean(xs)]))])), wouldPublish: blind.reduce((o, h) => { if (h.wouldPublish) o[h.wouldPublish] = (o[h.wouldPublish] || 0) + 1; return o; }, {}) };
      })(),
      fidelity: (() => { try { const f = require('../direction/creative-contract').creativeContract.fidelity(pid, run); return { verdict: f.verdict, checks: f.checks.map(c => ({ id: c.id, status: c.status, detail: c.detail })) }; } catch { return null; } })(),
      limitations: run.limitations,
      separation: 'QA técnico (medições), avaliação do modelo (julgamento com evidência) e avaliação humana (pessoa real) são fontes separadas e não se somam.'
    };
  }

  /* ------------------------------------------------------------ visão compacta */
  view(pid, run) {
    const m = readMeter(pid, run.id), rs = renderSecondsSince(pid, run.createdAt);
    const live = run.decisions.filter(d => !['superseded', 'dropped'].includes(d.execution));
    return {
      id: run.id, version: run.version, status: run.status, autonomy: run.autonomy, autonomyLabel: AUTONOMY_LABEL[run.autonomy], goal: run.goal, model: run.model, createdAt: run.createdAt, updatedAt: run.updatedAt,
      budget: run.budget, spent: { mcpCalls: m.calls, modelReviewCycles: m.reviewCycles, inspectSegments: m.inspectSegments, renderSeconds: r3(rs.seconds + ((m.ms.visual || 0) + (m.ms.preview || 0)) / 1000), exports: (m.exportJobs || []).length, wallMinutes: r3((Date.now() - Date.parse(run.createdAt)) / 60000) }, budgetExhausted: run.budgetExhausted || undefined,
      phases: run.phases, reference: run.reference ? { blueprintId: run.reference.blueprintId, mode: run.reference.mode, features: run.reference.features, name: run.reference.name } : null,
      plan: { revision: run.plan.revision, video: Boolean(run.plan.video), sequences: run.plan.sequences.length },
      decisions: { total: live.length, applied: live.filter(d => d.execution === 'applied').length, pending: live.filter(d => ['planned', 'in-progress'].includes(d.execution)).length, failed: live.filter(d => ['failed', 'drifted'].includes(d.execution)).length, reviewed: live.filter(d => d.review !== 'unreviewed').length },
      deliveries: run.deliveries.length, recoveries: (run.recoveries || []).length, samples: (run.samples || []).length, humanReviews: (run.humanReviews || []).length
    };
  }
  status(pid, input = {}) {
    const run = this.get(pid, input.runId);
    const rv = this.reviewState(pid, run);
    for (const d of run.decisions) { const r = rv.byDecision[d.id]; if (r?.model && d.review === 'unreviewed') d.reviewDerived = r.model.verdict; }
    const pend = run.decisions.filter(d => ['planned', 'in-progress', 'failed', 'drifted'].includes(d.execution));
    const needs = run.decisions.filter(d => rv.byDecision[d.id]?.model && ['adjust', 'rebuild'].includes(rv.byDecision[d.id].model.verdict) && !run.decisions.some(x => x.supersedes === d.id));
    const next = [];
    if (!run.inventory) next.push('inventory');
    else if (!run.plan.video) next.push('plan level=video');
    else if (!run.plan.sequences.length) next.push('plan level=sequence');
    const pv = this.planView(pid, run);
    if (pv.undetailed.length) next.push(`detalhar cenas de ${pv.undetailed.slice(0, 3).join(', ')} (creative_direction beat sequenceId)`);
    if (pend.length) next.push(`executar ${pend.length} decisão(ões) pendente(s)`);
    if (needs.length) next.push(`reconstruir/ajustar ${needs.map(d => d.id).slice(0, 4).join(', ')} (decide supersedes=… change=rebuild|adjust)`);
    if (!rv.assessments.model && run.decisions.some(d => d.execution === 'applied')) next.push('revisar com evidência (creative_review packet → creative_direction assess)');
    let fidelity = null; try { fidelity = require('../direction/creative-contract').creativeContract.fidelity(pid, run); } catch {}
    if (fidelity?.hardFailures.length) next.push(`corrigir o que viola o pedido: ${fidelity.hardFailures.join(', ')} (action=fidelity)`);
    let openRequests = []; try { openRequests = require('../direction/creative-direction').creativeDirection.requests(pid).requests.filter(r => ['open', 'revise'].includes(r.status) && Date.parse(r.at) >= Date.parse(run.createdAt)); } catch {}
    if (openRequests.length) next.push(`atender ${openRequests.length} pedido(s) de ajuste do usuário (creative_direction requests; só dentro do trecho de cada um)`);
    if (!run.deliveries.length && run.decisions.some(d => d.execution === 'applied')) next.push(AUTONOMY[run.autonomy].export ? 'checar fidelidade (action=fidelity), exportar, qa_analyze_export e deliver' : 'deliver (estado editável) ou pedir produce-export ao usuário');
    return {
      run: this.view(pid, run), plan: pv,
      decisions: run.decisions.slice(-120).map(d => ({ id: d.id, level: d.level, sequenceId: d.sequenceId, beatId: d.beatId, range: d.range, narrativeGoal: str(d.narrativeGoal, 200), visualIntent: str(d.visualIntent, 200), approach: str(d.technique?.approach, 200), capabilities: d.technique?.capabilities, execution: d.execution, review: d.review, modelReview: rv.byDecision[d.id]?.model?.verdict, humanReview: rv.byDecision[d.id]?.human?.verdict, supersedes: d.supersedes, change: d.change, supersededBy: d.supersededBy, assetNeeds: (d.assets || []).filter(a => a.need).length || undefined })),
      review: { counts: rv.assessments, openLoops: rv.openLoops },
      compliance: this.compliance(pid, run).checks,
      fidelity: fidelity ? { verdict: fidelity.verdict, checks: fidelity.checks.map(c => ({ id: c.id, label: c.label, status: c.status, hard: c.hard || undefined, detail: c.detail })) } : null,
      deliveries: run.deliveries.map(d => ({ id: d.id, at: d.at, file: d.file, duration: d.probe?.duration, durationMatches: d.durationMatches, limitations: d.limitations, fidelity: d.fidelity?.verdict })),
      samples: (run.samples || []).map(s => ({ id: s.id, kind: s.kind, label: s.label, group: s.group, duration: s.probe?.duration })),
      humanReviews: run.humanReviews || [], limitations: run.limitations, recentLog: (run.log || []).slice(-12),
      next
    };
  }
  /* ------------------------------------------------------------ contrato de intenção e fidelidade (E2) */
  contract(pid, input = {}, actor = {}) {
    const cc = require('../direction/creative-contract').creativeContract;
    const changes = ['sound', 'format', 'criteria', 'removeCriteria', 'interpretations', 'notes'].some(k => input[k] !== undefined);
    if (changes) return cc.set(pid, input, actor);
    const run = this.get(pid, input.runId);
    return { contract: cc.build(pid, run), fidelity: cc.fidelity(pid, run) };
  }
  fidelity(pid, input = {}) {
    const cc = require('../direction/creative-contract').creativeContract, run = this.get(pid, input.runId);
    return { fidelity: cc.fidelity(pid, run), contract: cc.build(pid, run) };
  }
  /* ------------------------------------------------------------ refino em linguagem natural (E5) */
  async refine(pid, input = {}, actor = {}) {
    const r = require('../direction/refinement').refinement;
    if (input.requestId) {
      // decisão do usuário sobre a proposta: aceitar | desfazer (volta ao antes) | revisar (nova instrução)
      if (actor.agent && ['accepted', 'rejected', 'revise'].includes(input.status)) fail('USER_DECISION_REQUIRED', 'Aceitar, desfazer ou pedir revisão é decisão do usuário (interface).', 403);
      return require('../direction/creative-direction').creativeDirection.updateRequest(pid, { requestId: input.requestId, status: input.status, message: input.message, takeId: input.takeId }, actor);
    }
    if (actor.agent && !str(input.userInstruction, 600)) fail('USER_INSTRUCTION_REQUIRED', 'Refino parte de palavras do usuário: informe userInstruction (a frase dele) — o agente não cria pedido para si mesmo.');
    return r.request(pid, { ...input, instruction: input.instruction || input.userInstruction }, actor);
  }
  /** Pedidos de ajuste desta produção, com o antes/depois para a interface. */
  refinements(pid, input = {}) {
    let run = null; try { run = this.get(pid, input.runId); } catch {}
    const cd = require('../direction/creative-direction').creativeDirection;
    const since = run ? Date.parse(run.createdAt) : 0; // refino também vale sem produção (edição comum)
    const list = cd.requests(pid).requests.filter(r => Date.parse(r.at) >= since).slice(-30).reverse();
    return { requests: list.map(r => {
      let after = null;
      for (const id of [...(r.takes || [])].reverse()) { try { const t = cd.getTake(pid, id); if (t.observationId) { after = { takeId: t.id, observationId: t.observationId, label: t.label }; break; } } catch {} }
      return { id: r.id, instruction: r.instruction, start: r.start, end: r.end, status: r.status, preserve: r.preserve, scope: r.scope, intent: r.intent, locator: r.locator, at: r.at, before: r.baselineObservationId ? { observationId: r.baselineObservationId, range: r.baselineObservedRange } : null, after, responses: (r.responses || []).slice(-3).map(x => ({ from: x.from, message: x.message, at: x.at })), protectedRangeId: r.protectedRangeId };
    }) };
  }
  list(pid) { return this.index(pid); }
  decision(pid, input = {}) { const run = this.get(pid, input.runId); const d = run.decisions.find(x => x.id === input.decisionId); if (!d) fail('DECISION_NOT_FOUND', 'Decisão não encontrada'); return { decision: d }; }
  sampleFile(pid, runId, sampleId) { const run = this.get(pid, runId); const s = (run.samples || []).find(x => x.id === sampleId); return s?.file && fs.existsSync(s.file) ? s.file : null; }
}

/* ------------------------------------------------------------ utilidades */
function normText(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
function similarity(a, b) {
  const A = new Set(normText(a).split(' ').filter(w => w.length > 3)), B = new Set(normText(b).split(' ').filter(w => w.length > 3));
  if (!A.size || !B.size) return 0; let n = 0; for (const w of A) if (B.has(w)) n++; return n / Math.min(A.size, B.size);
}
function ffprobePath() { const ff = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path; const p = path.join(path.dirname(ff), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'); return fs.existsSync(p) ? p : 'ffprobe'; }
// FFmpeg/FFprobe fora da thread principal: as ferramentas do agente rodam no processo que serve a interface (~1 s por processo no Windows)
async function probe_(file) {
  const r = await require('../lib/off-thread-spawn').runTool(ffprobePath(), ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', file]);
  try { const j = JSON.parse(r.stdout.toString('utf8')); const v = j.streams.find(s => s.codec_type === 'video'), a = j.streams.find(s => s.codec_type === 'audio'); return { duration: r3(Number(j.format.duration) || 0), video: Boolean(v), audio: Boolean(a), width: v?.width, height: v?.height, fps: v?.r_frame_rate, vcodec: v?.codec_name, acodec: a?.codec_name }; } catch { return { duration: null, video: false, audio: false }; }
}
async function cutSegment(src, dest, start, end) {
  const ff = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  const r = await require('../lib/off-thread-spawn').runTool(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-i', src, '-t', String(end - start), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '160k', dest], { windowsHide: true });
  if (r.status !== 0) fail('FFMPEG_FAILED', String(r.stderr || '').slice(0, 300));
}
function sha256File(file) { return new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); }); }

module.exports = { autonomousProduction: new AutonomousProduction(), familyOf, AUTONOMY, AUTONOMY_LABEL, PHASES, CAPABILITIES, DEFAULT_BUDGET };
