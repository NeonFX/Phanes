'use strict';
const timebase = require('../../engine/timebase');

/**
 * Planos criativos: a ponte entre a decisão editorial do agente MCP externo e a timeline real.
 *
 * O agente descreve O QUE o vídeo deve ser (objetivo, estrutura narrativa, segmentos escolhidos,
 * cortes, B-roll, títulos, trilha). Este serviço:
 *   - persiste o plano com controle de revisão;
 *   - valida que tudo referencia mídias, segmentos e timecodes que existem de verdade;
 *   - compila o plano em operações em lote da timeline canônica (uma única transação), com IDs
 *     determinísticos, para que reaplicar o plano substitua seus próprios clipes sem duplicar.
 *
 * Nenhuma decisão criativa é tomada aqui.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, uid, safeId } = require('../storage');
const { timelineEngine, RevisionConflictError } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { mediaIntelligenceService: mi, mergeRanges } = require('../vision/media-intelligence-service');
const { productionService } = require('../production/production-service');
const compositor = require('../../engine/compositor');
const { speechEditingService: speech, fold } = require('../speech/speech-editing');
const styleProfiles = require('./style-profiles');
const soundLibrary = require('../audio/sound-library');
const graphicsLib = require('../../engine/graphics');
const { resolveDimensions } = require('../timeline/timeline-engine');
const direction = require('./motion-direction');

/** Passagens de aplicação do plano (Passagem A = análise, E = revisão acontecem fora do plano). */
const PASSES = ['assembly', 'visual', 'audio'];
const BEAT_ROLES = ['hook', 'intro', 'context', 'development', 'highlight', 'climax', 'cta', 'outro', 'other'];
const AUDIO_TRACK = { voice: 'a1', narration: 'a1', music: 'a2', sfx: 'a3', ambience: 'amb1' };
const TEXT_PRESETS = Object.entries(compositor.TEXT_PRESETS).filter(([, p]) => !p.caption).map(([k]) => k);
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const str = (v, n) => (v === undefined || v === null ? undefined : String(v).slice(0, n));
const fin = v => v !== undefined && v !== null && v !== '' && Number.isFinite(+v);

function planError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** Impressão do conteúdo editável de um clipe (chaves ordenadas): detecta ajustes manuais feitos depois de aplicar a passagem. */
const CLIP_FIELDS = ['trackId', 'start', 'duration', 'inPoint', 'speed', 'mediaName', 'text', 'words', 'style', 'params', 'theme', 'component', 'transform', 'audio', 'effects', 'cameraMove', 'transitionIn', 'keyframes', 'mask'];
function clipHash(cl) {
  const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
  const pick = {};
  for (const k of CLIP_FIELDS) if (cl[k] !== undefined) pick[k] = cl[k];
  return require('node:crypto').createHash('sha1').update(JSON.stringify(canon(pick))).digest('hex').slice(0, 12);
}

/** Assinatura do conteúdo compilado de cada passagem: diz se uma passagem já aplicada ainda corresponde ao plano atual. */
function passSignatures(c, plan) {
  const h = v => require('node:crypto').createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 16);
  const strip = arr => (arr || []).map(({ notes, label, ...x }) => x);
  return {
    assembly: h([plan.format || null, c.aspect, strip(c.main), strip(c.broll), c.titleClips, c.compClips, c.markers, c.jlOps]),
    visual: h([strip(c.gfxClips), c.cameraOps, c.captions, c.capStyle, c.capTransform, c.profile?.color || null, plan.direction?.colorGrade ?? null]),
    audio: h([strip(c.audioClips), c.profile?.audio?.music?.duckingDb ?? null])
  };
}

class CreativePlanService {
  dir(projectId) {
    const id = safeId(projectId);
    if (!id) throw planError(`projectId inválido: ${projectId}`, 'INVALID_PROJECT');
    if (!storage.getProject(id)) throw planError(`Projeto não encontrado: ${projectId}`, 'PROJECT_NOT_FOUND');
    const d = path.join(storage.projectPaths(id).base, 'plans');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  file(projectId, planId) {
    const pid = safeId(planId);
    if (!pid) throw planError(`planId inválido: ${planId}`, 'INVALID_PLAN_ID');
    return path.join(this.dir(projectId), `${pid}.json`);
  }

  load(projectId, planId) {
    let plan;
    try { plan = JSON.parse(fs.readFileSync(this.file(projectId, planId), 'utf8')); } catch { plan = null; }
    if (!plan) throw planError(`Plano não encontrado: ${planId}. Use creative_plan_get sem planId para listar os planos do projeto.`, 'PLAN_NOT_FOUND');
    return plan;
  }

  save(plan) {
    const file = this.file(plan.projectId, plan.id);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(plan, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return plan;
  }

  summary(plan) {
    const beats = plan.structure || [];
    return {
      id: plan.id,
      title: plan.title,
      status: plan.status,
      revision: plan.revision,
      objective: plan.objective || null,
      targetDuration: plan.format?.targetDuration || null,
      beatCount: beats.length,
      itemCount: beats.reduce((n, b) => n + (b.items?.length || 0), 0),
      estimatedDuration: plan.lastValidation?.estimate?.duration ?? null,
      valid: plan.lastValidation && plan.lastValidation.planRevision === plan.revision ? plan.lastValidation.valid : null,
      appliedTimelineRevision: plan.appliedTimelineRevision || null,
      appliedPlanRevision: plan.appliedPlanRevision || null,
      appliedPasses: Object.fromEntries(PASSES.map(x => [x, plan.appliedPasses?.[x] ? { planRevision: plan.appliedPasses[x].planRevision, current: plan.appliedPasses[x].planRevision === plan.revision, at: plan.appliedPasses[x].at } : null])),
      direction: plan.direction ? { styleProfile: plan.direction.styleProfile || null, audience: plan.direction.audience || null, goal: plan.direction.goal || plan.direction.objective || null, pace: plan.direction.pace || plan.direction.rhythm || null } : null,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      updatedBy: plan.updatedBy
    };
  }

  list(projectId) {
    let files = [];
    try { files = fs.readdirSync(this.dir(projectId)).filter(f => f.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const f of files) {
      try { out.push(this.summary(JSON.parse(fs.readFileSync(path.join(this.dir(projectId), f), 'utf8')))); } catch {}
    }
    return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  /* ------------------------------------------------------------ normalização */

  normRef(input = {}) {
    const out = {};
    if (input.segmentId) out.segmentId = str(input.segmentId, 90);
    if (input.mediaName || input.media) out.mediaName = str(input.mediaName || input.media, 200);
    for (const k of ['start', 'end', 'sourceIn', 'sourceOut', 'duration', 'speed', 'volume', 'fadeIn', 'fadeOut', 'offset', 'at']) if (fin(input[k])) out[k] = +input[k];
    if (input.muted !== undefined) out.muted = Boolean(input.muted);
    if (input.library) out.library = str(input.library, 60);
    for (const k of ['fromText', 'toText', 'atWord']) if (input[k]) out[k] = str(input[k], 240);
    if (fin(input.lead)) out.lead = clamp(+input.lead, -2, 2);
    return out;
  }

  normCamera(c) {
    const src = typeof c === 'string' ? { preset: c } : c || {};
    const out = { preset: str(src.preset || src.move || 'push-in', 20) };
    for (const k of ['intensity', 'at', 'duration']) if (fin(src[k])) out[k] = +src[k];
    if (src.atWord) out.atWord = str(src.atWord, 120);
    if (src.point && typeof src.point === 'object') out.point = { x: clamp(+src.point.x || 0.5, 0, 1), y: clamp(+src.point.y || 0.5, 0, 1) };
    return out;
  }

  normGraphic(g = {}) {
    const out = { component: str(g.component || g.type, 40) };
    if (g.id) out.id = safeId(String(g.id).slice(0, 40)) || undefined;
    if (g.params && typeof g.params === 'object') out.params = JSON.parse(JSON.stringify(g.params));
    if (g.theme && typeof g.theme === 'object') out.theme = g.theme;
    for (const k of ['start', 'at', 'offset', 'duration', 'lead']) if (fin(g[k])) out[k] = +g[k];
    for (const k of ['atItem', 'atBeat', 'trackId']) if (g[k]) out[k] = str(g[k], 60);
    if (g.atWord) out.atWord = str(g.atWord, 120);
    if (g.align === 'end') out.align = 'end';
    if (g.transform && typeof g.transform === 'object') out.transform = g.transform;
    if (g.rationale || g.reason) out.rationale = str(g.rationale || g.reason, 300);
    return out;
  }

  normDirection(d = {}, prev = {}) {
    const out = { ...(prev || {}) };
    if (d.colorGrade !== undefined) out.colorGrade = Boolean(d.colorGrade);
    const sp = d.styleProfile || d.style || d.profile;
    if (sp) out.styleProfile = safeId(String(sp).slice(0, 40));
    if (d.styleOverrides && typeof d.styleOverrides === 'object') out.styleOverrides = JSON.parse(JSON.stringify(d.styleOverrides));
    for (const k of ['audience', 'goal', 'objective', 'pace', 'rhythm', 'narrative', 'effectsIntensity', 'visualIdentity', 'captionStrategy', 'music', 'ambience', 'broll', 'explainerMoments', 'tone', 'hook', 'notes']) {
      if (d[k] === undefined) continue;
      out[k] = typeof d[k] === 'string' ? str(d[k], 1200) : JSON.parse(JSON.stringify(d[k]).slice(0, 6000) || 'null');
    }
    if (fin(d.targetDuration)) out.targetDuration = +d.targetDuration;
    if (d.referenceProfile) out.referenceProfile = str(d.referenceProfile, 90);
    if (d.presenter !== undefined) out.presenter = Boolean(d.presenter);
    if (Array.isArray(d.callbacks)) out.callbacks = d.callbacks.slice(0, 10).map(x => str(typeof x === 'string' ? x : JSON.stringify(x), 300));
    return out;
  }

  normItem(input = {}) {
    const item = this.normRef(input);
    if (input.id) item.id = safeId(String(input.id).slice(0, 40)) || undefined;
    if (Array.isArray(input.removeRanges)) item.removeRanges = input.removeRanges.filter(r => r && fin(r.start) && fin(r.end) && +r.end > +r.start).slice(0, 60).map(r => ({ start: +r.start, end: +r.end, reason: str(r.reason, 120) }));
    if (input.trimPauses !== undefined) item.trimPauses = Boolean(input.trimPauses);
    if (input.transition) item.transition = typeof input.transition === 'string' ? { type: input.transition } : { type: str(input.transition.type, 20), duration: fin(input.transition.duration) ? +input.transition.duration : undefined };
    if (input.framing && typeof input.framing === 'object') item.framing = input.framing;
    if (input.layout) item.layout = direction.normLayout(input.layout);
    if (input.mode) item.mode = direction.normMode(input.mode);
    if (input.label) item.label = str(input.label, 100);
    if (input.rationale || input.reason) item.rationale = str(input.rationale || input.reason, 400);
    if (Array.isArray(input.broll)) {
      item.broll = input.broll.slice(0, 20).map(b => {
        const br = this.normRef(b);
        if (b.id) br.id = safeId(String(b.id).slice(0, 40)) || undefined;
        if (b.framing && typeof b.framing === 'object') br.framing = b.framing;
        if (b.layout) br.layout = direction.normLayout(b.layout);
        if (b.mode) br.mode = direction.normMode(b.mode);
        if (b.transition) br.transition = typeof b.transition === 'string' ? { type: b.transition } : { type: str(b.transition.type, 20), duration: fin(b.transition.duration) ? +b.transition.duration : undefined };
        if (b.rationale || b.reason) br.rationale = str(b.rationale || b.reason, 300);
        if (b.camera) br.camera = this.normCamera(b.camera);
        return br;
      });
    }
    if (input.title) item.title = this.normTitle(typeof input.title === 'string' ? { text: input.title } : input.title);
    if (input.removeDisfluencies !== undefined) {
      const v = input.removeDisfluencies;
      item.removeDisfluencies = Array.isArray(v) ? v.map(x => str(x, 60)).slice(0, 200) : ['recommended', 'high', 'all'].includes(v) ? v : v ? 'recommended' : false;
    }
    if (input.snapToPhrases !== undefined) item.snapToPhrases = Boolean(input.snapToPhrases);
    if (input.camera) item.camera = this.normCamera(input.camera);
    for (const k of ['audioLead', 'audioLag']) if (fin(input[k])) item[k] = clamp(+input[k], 0.04, 3);
    if (Array.isArray(input.graphics)) item.graphics = input.graphics.slice(0, 20).map(g => this.normGraphic(g));
    return item;
  }

  normTitle(t = {}) {
    const out = { text: str(t.text, 500) || '' };
    if (t.id) out.id = safeId(String(t.id).slice(0, 40)) || undefined;
    if (TEXT_PRESETS.includes(t.preset)) out.preset = t.preset;
    for (const k of ['start', 'offset', 'duration']) if (fin(t[k])) out[k] = +t[k];
    for (const k of ['atBeat', 'atItem']) if (t[k]) out[k] = str(t[k], 60);
    if (t.align === 'end') out.align = 'end';
    for (const k of ['style', 'transform', 'animation']) if (t[k] && typeof t[k] === 'object') out[k] = t[k];
    return out;
  }

  normalize(input = {}, prev = {}) {
    const p = { ...prev };
    const set = (k, v) => { if (v !== undefined) p[k] = v; };
    if (input.direction && typeof input.direction === 'object') p.direction = this.normDirection(input.direction, prev.direction);
    if (Array.isArray(input.graphics)) p.graphics = input.graphics.slice(0, 150).map(g => this.normGraphic(g));
    set('title', str(input.title, 160));
    set('objective', str(input.objective, 1200));
    set('audience', str(input.audience, 600));
    set('rationale', str(input.rationale || input.editorialRationale, 3000));
    set('notes', str(input.notes, 3000));
    if (input.format && typeof input.format === 'object') {
      const f = { ...(prev.format || {}) };
      if (['16:9', '9:16', '1:1', '4:5'].includes(input.format.aspectRatio)) f.aspectRatio = input.format.aspectRatio;
      if (['720p', '1080p', '4k'].includes(input.format.resolution)) f.resolution = input.format.resolution;
      if (input.format.fps !== undefined || input.format.fpsRate !== undefined) { f.fpsRate = timebase.rate(input.format.fpsRate ?? input.format.fps); f.fps = timebase.value(f.fpsRate); }
      const td = input.format.targetDuration ?? input.format.targetDurationSeconds;
      if (fin(td)) f.targetDuration = +td;
      if (input.format.platform) f.platform = str(input.format.platform, 60);
      p.format = f;
    }
    const structure = input.structure || input.beats;
    if (Array.isArray(structure)) {
      p.structure = structure.slice(0, 80).map(b => ({
        id: safeId(String(b.id || '').slice(0, 40)) || undefined,
        role: BEAT_ROLES.includes(b.role) ? b.role : 'other',
        title: str(b.title || b.name, 120),
        purpose: str(b.purpose || b.description, 500),
        marker: b.marker === false ? false : undefined,
        items: (Array.isArray(b.items) ? b.items : Array.isArray(b.segments) ? b.segments : []).slice(0, 200).map(i => this.normItem(i))
      }));
    }
    if (Array.isArray(input.audio)) {
      p.audio = input.audio.slice(0, 60).map(a => {
        const e = this.normRef(a);
        e.role = AUDIO_TRACK[a.role] ? a.role : a.library && soundLibrary.getSound(a.library)?.category !== 'music' ? (soundLibrary.getSound(a.library)?.category === 'ambience' ? 'ambience' : 'sfx') : 'music';
        if (a.id) e.id = safeId(String(a.id).slice(0, 40)) || undefined;
        for (const k of ['atBeat', 'atItem']) if (a[k]) e[k] = str(a[k], 60);
        if (a.align === 'end') e.align = 'end';
        if (a.syncPeak !== undefined) e.syncPeak = Boolean(a.syncPeak);
        if (a.fitToVideo !== undefined) e.fitToVideo = Boolean(a.fitToVideo);
        if (a.rationale || a.reason) e.rationale = str(a.rationale || a.reason, 300);
        return e;
      });
    }
    if (Array.isArray(input.titles)) p.titles = input.titles.slice(0, 80).map(t => this.normTitle(t));
    if (input.captions !== undefined) {
      const c = typeof input.captions === 'string' ? { mode: input.captions } : input.captions || {};
      p.captions = {
        mode: ['none', 'transcript', 'custom', 'phrases'].includes(c.mode) ? c.mode : 'none',
        reason: str(c.reason || c.rationale, 400) || undefined,
        phrases: Array.isArray(c.phrases) ? c.phrases.slice(0, 120).map(p => typeof p === 'string' ? { quote: str(p, 200) } : { quote: str(p?.quote || p?.text, 200), nth: fin(p?.nth) ? Math.max(0, Math.round(+p.nth)) : undefined, kinetic: compositor.KINETIC_MODES.includes(p?.kinetic) ? p.kinetic : undefined, emphasis: Array.isArray(p?.emphasis) ? p.emphasis.map(x => str(x, 40)).slice(0, 20) : undefined }).filter(p => p.quote) : undefined,
        stylePreset: require('../../engine/compositor').CAPTION_PRESETS.includes(c.stylePreset) ? c.stylePreset : 'caption',
        maxChars: fin(c.maxChars) ? clamp(+c.maxChars, 8, 90) : 42,
        maxWords: fin(c.maxWords) ? clamp(Math.round(+c.maxWords), 1, 16) : undefined,
        kinetic: compositor.KINETIC_MODES.includes(c.kinetic) ? c.kinetic : undefined,
        emphasis: Array.isArray(c.emphasis) ? c.emphasis.map(x => str(x, 40)).slice(0, 200) : undefined,
        useProfileStyle: c.useProfileStyle === false ? false : undefined,
        style: c.style && typeof c.style === 'object' ? c.style : undefined,
        transform: c.transform && typeof c.transform === 'object' ? c.transform : undefined,
        items: Array.isArray(c.items) ? c.items.slice(0, 600).map(i => ({ text: str(i.text, 300) || '', start: +i.start || 0, duration: fin(i.duration) ? +i.duration : fin(i.end) ? +i.end - (+i.start || 0) : 2.5 })) : undefined
      };
    }
    if (Array.isArray(input.compositions)) {
      p.compositions = input.compositions.slice(0, 30).map(c => {
        const e = { compositionId: str(c.compositionId || c.id, 90) };
        for (const k of ['start', 'offset', 'duration']) if (fin(c[k])) e[k] = +c[k];
        for (const k of ['atBeat', 'atItem']) if (c[k]) e[k] = str(c[k], 60);
        if (c.trackId) e.trackId = str(c.trackId, 40);
        if (c.atWord) e.atWord = str(c.atWord, 120);
        if (fin(c.lead)) e.lead = clamp(+c.lead, -2, 2);
        if (c.mode) e.mode = direction.normMode(c.mode);
        if (c.layout) e.layout = direction.normLayout(c.layout);
        if (c.hold !== undefined) e.hold = Boolean(c.hold);
        if (c.callback !== undefined) e.callback = Boolean(c.callback);
        if (c.rationale || c.reason) e.rationale = str(c.rationale || c.reason, 300);
        return e;
      });
    }
    if (Array.isArray(input.markers)) {
      p.markers = input.markers.slice(0, 120).map(m => {
        const e = { label: str(m.label, 100) || 'Marcador', category: str(m.category, 30) || 'editorial' };
        for (const k of ['start', 'time', 'offset']) if (fin(m[k])) e[k === 'time' ? 'start' : k] = +m[k];
        for (const k of ['atBeat', 'atItem']) if (m[k]) e[k] = str(m[k], 60);
        return e;
      });
    }
    if (input.rhythmMarkers !== undefined) p.rhythmMarkers = input.rhythmMarkers ? { every: clamp(Math.round(+input.rhythmMarkers.every || 4), 1, 32) } : null;
    if (input.ducking !== undefined) p.ducking = typeof input.ducking === 'object' && input.ducking ? { enabled: input.ducking.enabled !== false, reductionDb: fin(input.ducking.reductionDb) ? +input.ducking.reductionDb : undefined } : { enabled: Boolean(input.ducking) };
    if (input.visualResources !== undefined) p.visualResources = Array.isArray(input.visualResources) ? input.visualResources.slice(0, 60).map(v => (typeof v === 'string' ? { description: str(v, 400) } : { type: str(v.type, 40), description: str(v.description, 400), mediaName: str(v.mediaName, 200), compositionId: str(v.compositionId, 90) })) : undefined;
    if (input.review && typeof input.review === 'object' && Number.isInteger(+input.review.maxCycles)) p.review = { maxCycles: clamp(+input.review.maxCycles, 0, 10) };
    return p;
  }

  /** Garante IDs estáveis para beats e itens (base dos IDs determinísticos dos clipes). */
  assignIds(plan) {
    const seenB = new Set();
    const seenI = new Set();
    let n = 0;
    const fresh = (prefix, seen, wanted) => {
      let id = wanted && !seen.has(wanted) ? wanted : null;
      while (!id || seen.has(id)) id = `${prefix}${++n}`;
      seen.add(id);
      return id;
    };
    for (const beat of plan.structure || []) {
      beat.id = fresh('b', seenB, beat.id);
      for (const item of beat.items || []) {
        item.id = fresh('i', seenI, item.id);
        (item.broll || []).forEach((b, k) => { b.id = b.id || `${item.id}-br${k + 1}`; });
      }
    }
    (plan.audio || []).forEach((a, k) => { a.id = a.id || `au${k + 1}`; });
    (plan.titles || []).forEach((t, k) => { t.id = t.id || `t${k + 1}`; });
    return plan;
  }

  /* ------------------------------------------------------------ CRUD */

  create(projectId, input = {}, client = 'mcp-client') {
    const id = safeId(projectId);
    this.dir(id);
    const wanted = input.planId ? safeId(String(input.planId).slice(0, 40)) : null;
    if (wanted && fs.existsSync(this.file(id, wanted))) {
      // idempotência: recriar com o mesmo planId devolve o plano existente
      const existing = this.load(id, wanted);
      return { ok: true, created: false, note: 'Já existe um plano com este planId; nada foi alterado. Use creative_plan_update para modificá-lo.', plan: existing };
    }
    const now = new Date().toISOString();
    const plan = this.assignIds({
      id: wanted || uid('plan'),
      projectId: id,
      revision: 1,
      status: 'draft',
      createdAt: now,
      updatedAt: now,
      createdBy: client,
      updatedBy: client,
      structure: [],
      captions: { mode: 'none', stylePreset: 'caption', maxChars: 42 },
      history: [{ revision: 1, at: now, by: client, summary: 'Plano criado' }],
      ...this.normalize(input)
    });
    if (!plan.title) plan.title = 'Plano criativo';
    this.save(plan);
    storage.recordAudit({ client, tool: 'creative_plan_create', projectId: id, summary: `Plano criativo "${plan.title}" (${plan.id}) criado` });
    return { ok: true, created: true, plan };
  }

  get(projectId, planId) { return this.load(projectId, planId); }

  /**
   * Atualiza o plano. `patch` substitui campos de primeiro nível (structure inteira, audio, titles…);
   * `operations` faz alterações pontuais sem reenviar o plano: upsertBeat, removeBeat, upsertItem, removeItem.
   */
  update(projectId, planId, { patch = {}, operations = [], expectedPlanRevision, summary } = {}, client = 'mcp-client') {
    const plan = this.load(projectId, planId);
    if (expectedPlanRevision !== undefined && expectedPlanRevision !== null && +expectedPlanRevision !== plan.revision) {
      throw planError(`Conflito de revisão do plano: esperado ${expectedPlanRevision}, atual ${plan.revision}. Leia o plano novamente com creative_plan_get.`, 'PLAN_REVISION_CONFLICT', { expectedRevision: expectedPlanRevision, currentRevision: plan.revision });
    }
    let next = this.normalize(patch, plan);
    const applied = [];
    for (const op of Array.isArray(operations) ? operations : []) {
      const type = op.op || op.type;
      const beats = next.structure || (next.structure = []);
      if (type === 'upsertBeat') {
        const beat = this.normalize({ structure: [op.beat || {}] }).structure[0];
        const idx = beats.findIndex(b => b.id === beat.id);
        if (idx >= 0) beats[idx] = { ...beats[idx], ...beat, items: (op.beat?.items || op.beat?.segments) ? beat.items : beats[idx].items };
        else beats.splice(fin(op.position) ? clamp(+op.position, 0, beats.length) : beats.length, 0, beat);
        applied.push(`beat ${beat.id || '(novo)'} ${idx >= 0 ? 'atualizado' : 'inserido'}`);
      } else if (type === 'removeBeat') {
        const idx = beats.findIndex(b => b.id === op.beatId);
        if (idx < 0) throw planError(`Beat não encontrado: ${op.beatId}`, 'BEAT_NOT_FOUND');
        beats.splice(idx, 1);
        applied.push(`beat ${op.beatId} removido`);
      } else if (type === 'moveBeat') {
        const idx = beats.findIndex(b => b.id === op.beatId);
        if (idx < 0) throw planError(`Beat não encontrado: ${op.beatId}`, 'BEAT_NOT_FOUND');
        const [b] = beats.splice(idx, 1);
        beats.splice(clamp(+op.position || 0, 0, beats.length), 0, b);
        applied.push(`beat ${op.beatId} movido`);
      } else if (type === 'upsertItem') {
        const item = this.normItem(op.item || {});
        let done = false;
        for (const b of beats) {
          const idx = (b.items || []).findIndex(i => item.id && i.id === item.id);
          if (idx >= 0) { b.items[idx] = { ...b.items[idx], ...item }; done = true; break; }
        }
        if (!done) {
          const beat = beats.find(b => b.id === op.beatId) || (op.beatId ? null : beats[beats.length - 1]);
          if (!beat) throw planError(`Beat não encontrado: ${op.beatId}`, 'BEAT_NOT_FOUND');
          beat.items = beat.items || [];
          beat.items.splice(fin(op.position) ? clamp(+op.position, 0, beat.items.length) : beat.items.length, 0, item);
        }
        applied.push(`item ${item.id || '(novo)'} ${done ? 'atualizado' : 'inserido'}`);
      } else if (type === 'removeItem') {
        let done = false;
        for (const b of beats) {
          const idx = (b.items || []).findIndex(i => i.id === op.itemId);
          if (idx >= 0) { b.items.splice(idx, 1); done = true; break; }
        }
        if (!done) throw planError(`Item não encontrado: ${op.itemId}`, 'ITEM_NOT_FOUND');
        applied.push(`item ${op.itemId} removido`);
      } else {
        throw planError(`Operação de plano desconhecida: "${type}". Use upsertBeat, removeBeat, moveBeat, upsertItem ou removeItem.`, 'UNKNOWN_PLAN_OPERATION');
      }
    }
    next = this.assignIds(next);
    next.revision = plan.revision + 1;
    next.status = 'draft';
    next.updatedAt = new Date().toISOString();
    next.updatedBy = client;
    next.history = [...(plan.history || []), { revision: next.revision, at: next.updatedAt, by: client, summary: str(summary, 200) || applied.slice(0, 4).join('; ') || `Campos atualizados: ${Object.keys(patch).slice(0, 8).join(', ')}` }].slice(-60);
    this.save(next);
    return { ok: true, plan: next, changes: applied };
  }

  /* ------------------------------------------------------------ compilação */

  async mediaMap(projectId) {
    const list = await mediaService.listMedia(projectId);
    const byName = new Map(list.map(m => [m.name, m]));
    const byDisplay = new Map(list.map(m => [m.displayName, m]));
    return { list, find: n => byName.get(n) || byDisplay.get(n) || null };
  }

  /**
   * Resolve o plano em clipes concretos (tempos em quadros inteiros) e coleta erros/avisos.
   * É a única fonte de verdade para validate() e apply().
   */
  async compile(projectId, plan, { startAt = 0 } = {}) {
    const timeline = timelineEngine.getTimeline(projectId);
    const errors = [];
    const warnings = [];
    const err = (code, message, where, extra) => errors.push({ code, severity: 'error', where, message, ...extra });
    const warn = (code, message, where, extra) => warnings.push({ code, severity: 'warning', where, message, ...extra });
    const info = (code, message, where, extra) => warnings.push({ code, severity: 'info', where, message, ...extra });
    let profile = null;
    if (plan.direction?.styleProfile) {
      try { profile = styleProfiles.resolveProfile(plan.direction.styleProfile, plan.direction.styleOverrides, styleProfiles.workspaceOf(projectId)); }
      catch (e) { err('STYLE_PROFILE_NOT_FOUND', e.message, 'direction.styleProfile'); }
    }
    const fps = plan.format?.fps || timeline.settings.fps || 30;
    const aspect = plan.format?.aspectRatio || (profile?.formats?.[0]) || timeline.settings.aspectRatio || '16:9';
    const resolution = plan.format?.resolution || timeline.settings.resolution || '1080p';
    const [dimW, dimH] = resolveDimensions(aspect, resolution);
    const dims = { width: dimW, height: dimH };
    const [aw, ah] = aspect.split(':').map(Number);
    const medias = await this.mediaMap(projectId);
    const speechWarned = new Set();
    const T = f => f / fps;
    const F = s => Math.round(s * fps);
    const pid = plan.id;

    const resolve = (ref, where, { needVisual = false, needAudio = false } = {}) => {
      if (ref.library) {
        const snd = soundLibrary.getSound(ref.library);
        if (!snd) { err('SOUND_NOT_FOUND', `Som inexistente na biblioteca: "${ref.library}". Use sound_library_list (nunca invente arquivos).`, where); return null; }
        if (needVisual) { err('MEDIA_HAS_NO_VIDEO', `"${ref.library}" é um som e não pode ir para uma faixa de vídeo.`, where); return null; }
        const dur = snd.variableDuration ? clamp(Math.round(fin(ref.duration) ? +ref.duration : snd.duration), 5, 1200) : snd.duration;
        const name = soundLibrary.projectMediaName(snd.id, dur);
        return { media: { name, displayName: snd.id, duration: dur, audio: true }, mediaName: name, isImage: false, start: 0, end: dur, segment: null, library: snd.id, libraryDuration: dur, category: snd.category };
      }
      let mediaName = ref.mediaName;
      let start = ref.start;
      let end = ref.end;
      let segment = null;
      if (ref.segmentId) {
        segment = mi.findSegment(projectId, ref.segmentId);
        if (!segment) { err('SEGMENT_NOT_FOUND', `Segmento inexistente: "${ref.segmentId}". Os IDs vêm de media_list_segments (analise o projeto antes).`, where); return null; }
        mediaName = segment.mediaName;
        if (!fin(start)) start = segment.start;
        if (!fin(end)) end = segment.end;
      }
      if (!mediaName) { err('MISSING_REFERENCE', 'Informe segmentId ou mediaName (+ start/end).', where); return null; }
      const media = medias.find(mediaName);
      if (!media) {
        const hint = medias.list.slice(0, 8).map(m => m.name).join(', ');
        err('MEDIA_NOT_FOUND', `Mídia inexistente no projeto: "${mediaName}". Disponíveis: ${hint || '(nenhuma)'}.`, where);
        return null;
      }
      if (needVisual && !media.video && !media.isImage) { err('MEDIA_HAS_NO_VIDEO', `"${media.name}" é somente áudio e não pode ir para uma faixa de vídeo.`, where); return null; }
      if (needAudio && !media.audio) { err('MEDIA_HAS_NO_AUDIO', `"${media.name}" não possui áudio.`, where); return null; }
      if (media.isImage) return { media, mediaName: media.name, isImage: true, start: 0, end: fin(ref.duration) ? +ref.duration : 3, segment };
      const D = media.duration || 0;
      if (fin(ref.sourceIn)) start = +ref.sourceIn;
      if (fin(ref.sourceOut)) end = +ref.sourceOut;
      let quote = null;
      if (ref.fromText || ref.toText) {
        if (!mi.loadRecord(projectId, media.name)?.transcript?.file) { err('QUOTE_WITHOUT_TRANSCRIPT', `"${media.name}" não tem transcrição; fromText/toText exigem media_analyze_project com transcrição.`, where); return null; }
        const lo = segment ? segment.start - 0.05 : fin(ref.start) ? +ref.start - 0.05 : 0;
        const hi = segment ? segment.end + 0.05 : fin(ref.end) ? +ref.end + 0.05 : 1e9;
        const q = speech.findQuote(projectId, media.name, ref.fromText, ref.toText, { after: lo, before: hi });
        if (!q) { err('QUOTE_NOT_FOUND', `Trecho citado não encontrado na fala de "${media.name}": "${ref.fromText || '…'}" → "${ref.toText || '…'}". Confira o texto exato com media_search_transcript ou media_get_transcript_range.`, where); return null; }
        start = q.start; end = q.end; quote = q.text;
      }
      if (!fin(start)) start = 0;
      if (!fin(end)) end = fin(ref.duration) && !ref.segmentId ? +start + +ref.duration * (ref.speed || 1) : D;
      start = +start; end = +end;
      if (start < -0.001 || end > D + 0.05) { err('TIMECODE_OUT_OF_RANGE', `Intervalo ${r3(start)}–${r3(end)}s fora da mídia "${media.name}" (duração ${r3(D)}s).`, where, { mediaDuration: D }); return null; }
      end = Math.min(end, D);
      start = Math.max(0, start);
      if (!(end - start >= 0.08)) { err('EMPTY_RANGE', `Intervalo vazio ou invertido em "${media.name}": ${r3(start)}–${r3(end)}s.`, where); return null; }
      return { media, mediaName: media.name, isImage: false, start, end, segment, quote };
    };

    const transitionOf = (tr, where) => {
      if (!tr || !tr.type || tr.type === 'none' || tr.type === 'cut') return null;
      if (!compositor.TRANSITION_TYPES.includes(tr.type)) { err('UNKNOWN_TRANSITION', `Transição desconhecida: "${tr.type}". Válidas: ${compositor.TRANSITION_TYPES.join(', ')}.`, where); return null; }
      return { type: tr.type, duration: clamp(fin(tr.duration) ? +tr.duration : 0.5, 0.1, 3) };
    };

    const main = [];
    const broll = [];
    const titles = [];
    const beatsOut = [];
    const itemPos = new Map(); // itemId -> { startF, endF }
    const beatPos = new Map();
    const itemSrc = new Map(); // itemId -> trecho de origem resolvido
    const disfluencyCuts = [];
    const brollUse = [];
    const voiceOverItems = [];
    // tempo da mídia de origem (dentro de um item) -> quadro da timeline, respeitando os cortes internos
    const mapSrc = (itemId, srcT) => {
      for (const m of main) if (m.itemId === itemId && srcT >= m.srcIn - 0.001 && srcT <= m.srcOut + 0.001) return { clipId: m.clipId, f: m.startF + Math.round(((srcT - m.srcIn) / m.speed) * fps), part: m };
      return null;
    };
    const wordF = (itemId, word, where) => {
      const src = itemSrc.get(itemId);
      if (!src || src.isImage) { warn('WORD_ANCHOR_UNAVAILABLE', `atWord "${word}" exige um item de vídeo com fala.`, where); return null; }
      if (!mi.loadRecord(projectId, src.mediaName)?.transcript?.file) { if (!speechWarned.has(src.mediaName)) warn('WORD_ANCHOR_WITHOUT_TRANSCRIPT', `"${src.mediaName}" não tem transcrição; âncoras por palavra (atWord) foram ignoradas.`, where); speechWarned.add(src.mediaName); return null; }
      // primeira ocorrência que sobreviveu aos cortes internos do item
      let wt = speech.wordTime(projectId, src.mediaName, word, src.start, src.end);
      if (!wt) { warn('WORD_NOT_FOUND', `A expressão "${word}" não é dita no trecho do item ${itemId}.`, where); return null; }
      let m = mapSrc(itemId, wt.time);
      for (let guard = 0; !m && wt && guard < 20; guard++) {
        wt = speech.wordTime(projectId, src.mediaName, word, Math.max(wt.end, wt.time + 0.1), src.end);
        if (wt) m = mapSrc(itemId, wt.time);
      }
      if (!m) { warn('WORD_CUT_OUT', `"${word}" só aparece em trechos removidos do item ${itemId}.`, where); return null; }
      return { f: m.f, clipId: m.clipId, part: m.part, text: wt.text, srcTime: wt.time };
    };
    let cursor = F(Math.max(0, +startAt || 0));

    if (!Array.isArray(plan.structure) || !plan.structure.some(b => b.items?.length)) {
      err('EMPTY_PLAN', 'O plano não possui estrutura narrativa com segmentos (structure[].items).', 'structure');
    }

    for (const beat of plan.structure || []) {
      const beatStart = cursor;
      for (const item of beat.items || []) {
        const where = `structure.${beat.id}.${item.id}`;
        const src = resolve(item, where, { needAudio: false });
        if (!src) continue;
        // narração sem vídeo (voice-over): passa pelos mesmos cortes de fala e vai para a faixa de voz;
        // a imagem vem do B-roll do item (cobertura incompleta vira aviso VOICEOVER_UNCOVERED)
        src.audioOnly = !src.isImage && !src.media.video;
        if (src.audioOnly && !src.media.audio) { err('MEDIA_HAS_NO_VIDEO', `"${src.mediaName}" não tem vídeo nem áudio utilizável.`, where); continue; }
        if (src.audioOnly && (item.layout || item.framing || item.camera)) info('VOICEOVER_VISUAL_IGNORED', 'layout/framing/camera não se aplicam a uma narração sem vídeo; use-os no B-roll.', where);
        if (item.snapToPhrases && !src.isImage) {
          if (!mi.loadRecord(projectId, src.mediaName)?.transcript?.file) info('SNAP_WITHOUT_TRANSCRIPT', `snapToPhrases ignorado: "${src.mediaName}" não tem transcrição.`, where);
          else {
            const a = speech.snap(projectId, src.mediaName, src.start, 'in');
            const b = speech.snap(projectId, src.mediaName, src.end, 'out');
            if (b.time - a.time >= 0.1) { src.start = Math.max(0, a.time); src.end = Math.min(src.media.duration || b.time, b.time); }
          }
        }
        itemSrc.set(item.id, src);
        const speed = clamp(fin(item.speed) ? +item.speed : 1, 0.1, 8);
        let parts;
        if (src.isImage) parts = [{ in: 0, out: src.end }];
        else {
          const cuts = [];
          for (const r of item.removeRanges || []) {
            const a = Math.max(src.start, r.start), b = Math.min(src.end, r.end);
            if (b - a > 0.02) cuts.push({ start: a, end: b });
            else warn('REMOVE_RANGE_OUTSIDE_ITEM', `removeRanges ${r.start}–${r.end}s está fora do trecho usado (${r3(src.start)}–${r3(src.end)}s) e foi ignorado. Os tempos são da mídia de origem.`, where);
          }
          if (item.removeDisfluencies) {
            if (!mi.loadRecord(projectId, src.mediaName)?.transcript?.file) info('DISFLUENCIES_WITHOUT_TRANSCRIPT', `removeDisfluencies ignorado: "${src.mediaName}" não tem transcrição.`, where);
            else {
              // IDs pedidos explicitamente valem mesmo encostados na borda do item (aparam a borda);
              // modos automáticos continuam só no miolo. Nada pedido é descartado em silêncio.
              const explicit = Array.isArray(item.removeDisfluencies);
              const ranges = speech.rangesToRemove(projectId, src.mediaName, src.start, src.end, item.removeDisfluencies);
              for (const r of ranges) {
                const a = Math.max(src.start, r.start), b = Math.min(src.end, r.end);
                if (b - a > 0.03 && (explicit || (a > src.start + 0.01 && b < src.end - 0.01))) { cuts.push({ start: a, end: b }); disfluencyCuts.push({ item: item.id, ...r }); }
              }
              if (explicit) {
                const found = new Set(ranges.map(r => r.candidateId));
                const missing = item.removeDisfluencies.filter(id => !found.has(id));
                if (missing.length) warn('DISFLUENCY_NOT_APPLIED', `Candidatos não aplicados (ID inexistente ou fora de ${r3(src.start)}–${r3(src.end)}s): ${missing.join(', ')}. IDs vêm de speech_find_edit_candidates e mudam se a transcrição mudar.`, where);
              }
            }
          }
          // sem valor explícito no item, vale o perfil de estilo (pacing.trimPauses)
          if (item.trimPauses ?? (src.isImage ? false : profile?.pacing?.trimPauses)) {
            const rec = mi.loadRecord(projectId, src.mediaName);
            if (!rec) info('TRIM_PAUSES_WITHOUT_ANALYSIS', `trimPauses ignorado: "${src.mediaName}" não foi analisada.`, where);
            for (const p of rec?.pauses || []) {
              if (p.suggestedAction !== 'trim' || !p.cut) continue;
              const a = Math.max(src.start, p.cut.start), b = Math.min(src.end, p.cut.end);
              if (b - a > 0.12 && a > src.start + 0.01 && b < src.end - 0.01) cuts.push({ start: a, end: b });
            }
          }
          parts = [];
          let at = src.start;
          const merged = mergeRanges(cuts, 0.02).map(c => ({ ...c }));
          // sobra curta SEM palavra entre dois cortes (respiração entre pausa aparada e retomada removida)
          // viraria um "flash" de poucos quadros: entra no corte. Sobra com palavra fica (é conteúdo).
          for (let k = merged.length - 1; k > 0; k--) {
            const gap = merged[k].start - merged[k - 1].end;
            if (gap > 0 && gap < 0.4 && !mi.wordsInRange(projectId, src.mediaName, merged[k - 1].end, merged[k].start).length) {
              merged[k - 1].end = merged[k].end;
              merged.splice(k, 1);
            }
          }
          for (const c of merged) {
            if (c.start - at >= 0.1) parts.push({ in: at, out: c.start });
            at = Math.max(at, c.end);
          }
          if (src.end - at >= 0.1) parts.push({ in: at, out: src.end });
          if (!parts.length) { err('ITEM_FULLY_REMOVED', 'removeRanges elimina todo o trecho do item.', where); continue; }

          // corte no meio de uma palavra (só nas bordas definidas pelo plano, não nas do arquivo)
          for (const p of parts) {
            for (const [edge, t] of [['início', p.in], ['fim', p.out]]) {
              if (t < 0.05 || t > (src.media.duration || 0) - 0.05) continue;
              const w = mi.wordAt(projectId, src.mediaName, t);
              if (w) warn('CUT_INSIDE_WORD', `O ${edge} do trecho (${r3(t)}s em "${src.mediaName}") corta a palavra "${w.word}" (${w.start}–${w.end}s).`, where, { suggestedTime: edge === 'início' ? r3(Math.max(0, w.start - 0.05)) : r3(w.end + 0.05) });
            }
          }
          const rec = mi.loadRecord(projectId, src.mediaName);
          if (rec) {
            const cov = (list, a, b) => (list || []).reduce((n, x) => n + Math.max(0, Math.min(b, x.end) - Math.max(a, x.start)), 0);
            if (cov(rec.visual?.black, src.start, src.end) > 0.4) warn('SOURCE_BLACK_FRAMES', `O trecho ${r3(src.start)}–${r3(src.end)}s de "${src.mediaName}" contém quadros pretos.`, where);
            if (!item.muted && cov(rec.audio?.clipping, src.start, src.end) > 0) warn('SOURCE_AUDIO_CLIPPING', `O trecho ${r3(src.start)}–${r3(src.end)}s de "${src.mediaName}" tem áudio saturado (clipping).`, where);
          }
        }
        if (!src.isImage && src.media.width && src.media.height && !item.framing && !item.layout) {
          const mr = src.media.width / src.media.height, tr = aw / ah;
          if (Math.abs(mr - tr) / tr > 0.12) info('ASPECT_MISMATCH', `"${src.mediaName}" (${src.media.width}x${src.media.height}) não tem a proporção ${aspect}; ficará com barras. Use framing: { fit: "cover" } para preencher o quadro.`, where);
        }
        const itemStart = cursor;
        const tr = transitionOf(item.transition, where);
        parts.forEach((p, pi) => {
          const durF = Math.max(1, Math.round(((p.out - p.in) / (src.isImage ? 1 : speed)) * fps));
          main.push({
            clipId: `${pid}.${item.id}${pi ? `.p${pi + 1}` : ''}`,
            itemId: item.id, beatId: beat.id, mediaName: src.mediaName, isImage: src.isImage,
            startF: cursor, durF, srcIn: p.in, srcOut: p.out, speed: src.isImage ? 1 : speed,
            volume: fin(item.volume) ? clamp(+item.volume, 0, 3) : 1, muted: Boolean(item.muted),
            fadeIn: item.fadeIn, fadeOut: item.fadeOut,
            framing: item.framing || (item.layout && !src.isImage ? direction.layoutFraming(item.layout, { mw: src.media.width, mh: src.media.height, W: dimW, H: dimH, focus: item.layout.focus, role: 'subject' }) : undefined),
            layout: item.layout, mode: item.mode, transition: pi === 0 ? tr : null,
            label: item.label || src.segment?.transcript?.text?.slice(0, 60) || src.media.displayName || src.mediaName,
            notes: item.rationale || '', hasAudio: Boolean(src.media.audio), mediaDuration: src.media.duration,
            ...(src.audioOnly ? { audioOnly: true, framing: undefined, layout: undefined, transition: null } : {})
          });
          cursor += durF;
        });
        itemPos.set(item.id, { startF: itemStart, endF: cursor });
        if (src.audioOnly) voiceOverItems.push({ id: item.id, where, startF: itemStart, endF: cursor });

        for (const b of item.broll || []) {
          const bw = `${where}.broll.${b.id}`;
          const bs = resolve(b, bw, { needVisual: true });
          if (!bs) continue;
          const bSpeed = clamp(fin(b.speed) ? +b.speed : 1, 0.1, 8);
          let offF = F(Math.max(0, fin(b.at) ? +b.at : fin(b.offset) ? +b.offset : 0));
          if (b.atWord) {
            const wa = wordF(item.id, b.atWord, bw);
            if (wa) offF = Math.max(0, wa.f - itemStart + F(fin(b.lead) ? -b.lead : 0));
          }
          const avail = cursor - itemStart - offF;
          if (avail <= 1) { warn('BROLL_OUTSIDE_ITEM', `B-roll começa após o fim do item (at=${b.at}s; o item dura ${T(cursor - itemStart)}s) e foi ignorado.`, bw); continue; }
          let durF = Math.max(1, Math.round((fin(b.duration) ? +b.duration : (bs.end - bs.start) / bSpeed) * fps));
          if (!bs.isImage) durF = Math.min(durF, Math.max(1, Math.floor(((bs.end - bs.start) / bSpeed) * fps)));
          if (durF > avail) { info('BROLL_CLAMPED', `B-roll encurtado para caber no item (${T(durF)}s → ${T(avail)}s).`, bw); durF = avail; }
          if (durF < F(0.7)) warn('BROLL_TOO_SHORT', `B-roll de ${T(durF)}s é curto demais para ser lido (mínimo ~0,7 s).`, bw);
          const maxB = profile?.broll?.maxSeconds;
          if (maxB && T(durF) > maxB * 1.5) info('BROLL_LONGER_THAN_STYLE', `B-roll de ${T(durF)}s; o estilo "${profile.name}" sugere até ${maxB}s.`, bw);
          if (!bs.isImage) {
            const dup = brollUse.find(u => u.mediaName === bs.mediaName && Math.min(u.end, bs.start + (durF / fps) * bSpeed) - Math.max(u.start, bs.start) > 0.3);
            if (dup && profile?.broll?.oncePerVideo !== false) warn('BROLL_REUSED', `O mesmo trecho de "${bs.mediaName}" já foi usado como B-roll em ${dup.where}.`, bw);
            brollUse.push({ mediaName: bs.mediaName, start: bs.start, end: bs.start + (durF / fps) * bSpeed, where: bw });
          }
          broll.push({
            camera: b.camera, isBroll: true,
            clipId: `${pid}.${b.id}`, mediaName: bs.mediaName, isImage: bs.isImage, startF: itemStart + offF, durF,
            srcIn: bs.isImage ? 0 : bs.start, speed: bs.isImage ? 1 : bSpeed,
            volume: fin(b.volume) ? clamp(+b.volume, 0, 3) : 0, muted: b.muted !== undefined ? b.muted : !(fin(b.volume) && +b.volume > 0),
            framing: b.framing || (b.layout && bs.media?.width ? direction.layoutFraming(b.layout, { mw: bs.media.width, mh: bs.media.height, W: dimW, H: dimH, focus: b.layout.focus, role: 'visual' }) : null) || { fit: 'cover' },
            layout: b.layout, mode: b.mode, transition: transitionOf(b.transition, bw),
            label: `B-roll · ${bs.media.displayName || bs.mediaName}`, notes: b.rationale || ''
          });
        }
        if (item.title?.text) titles.push({ ...item.title, id: item.title.id || `${item.id}-title`, atItem: item.id, offset: item.title.offset ?? item.title.start ?? 0, start: undefined });
      }
      beatPos.set(beat.id, { startF: beatStart, endF: cursor });
      if (cursor > beatStart) beatsOut.push({ id: beat.id, role: beat.role, title: beat.title || beat.role, start: T(beatStart), end: T(cursor), marker: beat.marker !== false });
    }
    let totalF = cursor;

    // âncora temporal de títulos, áudio, composições e marcadores
    const anchor = (e, where) => {
      let base = 0;
      if (e.atItem) {
        const p = itemPos.get(e.atItem);
        if (!p) { err('ANCHOR_NOT_FOUND', `atItem "${e.atItem}" não corresponde a nenhum item do plano.`, where); return null; }
        base = e.align === 'end' ? p.endF : p.startF;
      } else if (e.atBeat) {
        const p = beatPos.get(e.atBeat);
        if (!p) { err('ANCHOR_NOT_FOUND', `atBeat "${e.atBeat}" não corresponde a nenhum beat do plano.`, where); return null; }
        base = e.align === 'end' ? p.endF : p.startF;
      } else base = F((+startAt || 0) + (fin(e.start) ? +e.start : 0));
      return base + F(fin(e.offset) ? +e.offset : 0);
    };

    const titleClips = [];
    for (const t of [...(plan.titles || []), ...titles]) {
      const where = `titles.${t.id}`;
      if (!String(t.text || '').trim()) { err('EMPTY_TITLE', 'Título sem texto.', where); continue; }
      let f = anchor(t, where);
      if (f === null) continue;
      f = Math.max(0, f);
      const durF = Math.max(F(0.3), F(fin(t.duration) ? +t.duration : 3));
      if (f >= totalF && totalF > 0) warn('TITLE_AFTER_END', `O título "${t.text.slice(0, 40)}" começa em ${T(f)}s, depois do fim do vídeo (${T(totalF)}s).`, where);
      titleClips.push({ clipId: `${pid}.${t.id}`, text: t.text, preset: t.preset || 'minimal', startF: f, durF, style: t.style, transform: t.transform, animation: t.animation });
    }

    const audioClips = [];
    let hasMusic = false;
    const voiceLufs = (() => {
      const vals = [...new Set(main.filter(m => m.hasAudio && !m.muted).map(m => m.mediaName))].map(n => mi.loadRecord(projectId, n)?.audio?.loudness?.integratedLufs).filter(Number.isFinite);
      return vals.length ? vals.sort((a, b) => a - b)[Math.floor(vals.length / 2)] : null;
    })();
    for (const a0 of plan.audio || []) {
      const snd = a0.library ? soundLibrary.getSound(a0.library) : null;
      const a = snd?.variableDuration && !fin(a0.duration) ? { ...a0, duration: Math.max(5, Math.ceil(totalF / fps) + 1) } : a0;
      const where = `audio.${a.id}`;
      const src = resolve(a, where, { needAudio: true });
      if (!src) continue;
      let f = anchor(a, where);
      if (f === null) continue;
      const speed = clamp(fin(a.speed) ? +a.speed : 1, 0.1, 8);
      let srcIn = src.start;
      let durF = Math.max(1, Math.round((fin(a.duration) ? +a.duration : (src.end - src.start) / speed) * fps));
      durF = Math.min(durF, Math.max(1, Math.floor(((src.end - srcIn) / speed) * fps)));
      if (a.atWord) {
        const owner = a.atItem;
        const wa = owner ? wordF(owner, a.atWord, where) : null;
        if (!owner) err('ANCHOR_NOT_FOUND', 'atWord exige atItem.', where);
        if (wa) f = wa.f + F(fin(a.offset) ? +a.offset : 0);
      }
      if (a.syncPeak) {
        // alinha o pico do efeito sonoro ao ponto de corte
        const rec = src.library ? null : mi.loadRecord(projectId, src.mediaName);
        const pk = src.library ? soundLibrary.peakTime(src.library) : rec?.audio?.maxPeakTime;
        if (fin(pk) && pk >= srcIn && pk <= src.end) f -= Math.round(((pk - srcIn) / speed) * fps);
        else info('SYNC_PEAK_UNAVAILABLE', `syncPeak ignorado: "${src.mediaName}" não tem pico medido (analise a mídia).`, where);
      }
      if (f < 0) { srcIn += (-f / fps) * speed; durF += f; f = 0; }
      if (a.role === 'music') {
        hasMusic = true;
        if (a.fitToVideo !== false && totalF > 0 && f + durF > totalF) durF = Math.max(1, totalF - f);
      }
      if (durF < 1 || (totalF > 0 && f >= totalF)) { warn('AUDIO_AFTER_END', `O áudio "${a.id}" começa depois do fim do vídeo e foi ignorado.`, where); continue; }
      let volume = fin(a.volume) ? clamp(+a.volume, 0, 3) : null;
      let mixNote;
      if (volume === null && a.role === 'music') {
        // nível pela meta do estilo: música N dB abaixo da voz durante a fala (já contando o ducking)
        const musicLufs = src.library ? soundLibrary.getSound(src.library) && this.libraryLoudness(src.library, src.libraryDuration) : mi.loadRecord(projectId, src.mediaName)?.audio?.loudness?.integratedLufs;
        const under = profile?.audio?.music?.levelUnderVoiceDb ?? 12;
        const duck = Math.abs(plan.ducking?.reductionDb ?? profile?.audio?.music?.duckingDb ?? -12);
        if (Number.isFinite(musicLufs) && Number.isFinite(voiceLufs)) {
          volume = clamp(Math.pow(10, ((voiceLufs - under + duck) - musicLufs) / 20), 0.02, 1.5);
          mixNote = `volume calculado: voz ${voiceLufs} LUFS, música ${musicLufs} LUFS, alvo ${under} dB abaixo da voz com ducking de ${duck} dB`;
        } else volume = 0.3;
      }
      if (volume === null) volume = a.role === 'sfx' && src.library ? 0.5 : a.role === 'ambience' ? (profile?.audio?.ambience?.level ?? 0.12) : 1;
      const prof = profile?.audio?.music || {};
      audioClips.push({
        clipId: `${pid}.${a.id}`, role: a.role, fitToVideo: a.role === 'music' && a.fitToVideo !== false, trackId: AUDIO_TRACK[a.role], mediaName: src.mediaName, startF: f, durF, srcIn, speed, library: src.library, libraryDuration: src.libraryDuration, category: src.category,
        volume: r3(volume), mixNote,
        fadeIn: fin(a.fadeIn) ? +a.fadeIn : a.role === 'music' ? (prof.fadeIn ?? 0.5) : a.role === 'ambience' ? 1 : 0,
        fadeOut: fin(a.fadeOut) ? +a.fadeOut : a.role === 'music' ? (prof.fadeOut ?? 1.5) : a.role === 'ambience' ? 1 : 0,
        label: `${a.role === 'music' ? 'Música' : a.role === 'sfx' ? 'SFX' : a.role === 'ambience' ? 'Ambiente' : 'Voz'} · ${src.media.displayName || src.mediaName}`, notes: a.rationale || ''
      });
    }

    // componentes gráficos nativos (itens e lista geral)
    const theme = profile ? styleProfiles.graphicsTheme(profile) : undefined;
    const gfxClips = [];
    const gfxSpecs = [];
    for (const beat of plan.structure || []) for (const item of beat.items || []) for (const g of item.graphics || []) gfxSpecs.push({ g, item });
    for (const g of plan.graphics || []) gfxSpecs.push({ g, item: null });
    gfxSpecs.forEach(({ g, item }, gi) => {
      const gid = g.id || `g${gi + 1}`;
      const where = item ? `structure.${item.id}.graphics.${gid}` : `graphics.${gid}`;
      const comp = graphicsLib.COMPONENTS[g.component];
      if (!comp) { err('COMPONENT_UNKNOWN', `Componente gráfico desconhecido: "${g.component}". Disponíveis: ${Object.keys(graphicsLib.COMPONENTS).join(', ')}.`, where); return; }
      let f = null;
      const ownerItem = item ? item.id : g.atItem;
      if (g.atWord) {
        if (!ownerItem) { err('ANCHOR_NOT_FOUND', 'atWord exige atItem (ou o gráfico dentro de um item).', where); return; }
        const wa = wordF(ownerItem, g.atWord, where);
        if (!wa) return;
        f = wa.f - F(fin(g.lead) ? +g.lead : 0.25) + F(fin(g.offset) ? +g.offset : 0);
      } else if (item) {
        const ip = itemPos.get(item.id);
        if (!ip) return;
        f = ip.startF + F(fin(g.at) ? +g.at : fin(g.offset) ? +g.offset : fin(g.start) ? +g.start : 0);
      } else {
        f = anchor(g, where);
        if (f === null) return;
      }
      f = Math.max(0, f);
      const durF = Math.max(F(0.5), F(fin(g.duration) ? +g.duration : comp.defaultDuration));
      if (totalF > 0 && f >= totalF) { warn('GRAPHIC_AFTER_END', `O componente ${gid} começa depois do fim do vídeo.`, where); return; }
      let params;
      try { params = graphicsLib.normalizeParams(comp.id, g.params || {}); } catch (e) { err('COMPONENT_PARAMS_INVALID', e.message, where); return; }
      const unknown = graphicsLib.unknownParams(comp.id, g.params);
      if (unknown.length) warn('COMPONENT_PARAM_UNKNOWN', `"${comp.id}" não tem o(s) parâmetro(s) ${unknown.join(', ')} (ignorados). Válidos: ${Object.keys(comp.params).join(', ')}.`, where);
      if (profile?.graphics?.avoid?.includes(comp.id)) info('COMPONENT_OFF_STYLE', `"${comp.id}" não combina com o estilo "${profile.name}" (lista "avoid").`, where);
      gfxClips.push({ clipId: `${pid}.gfx-${gid}`, component: comp.id, category: comp.category, params, theme: g.theme || theme, startF: f, durF: Math.min(durF, totalF > 0 ? Math.max(F(0.5), totalF - f) : durF), trackId: g.trackId, transform: g.transform, label: comp.label, notes: g.rationale || '', userY: g.params?.y });
    });
    gfxClips.sort((a, b) => a.startF - b.startF);
    for (let i = 1; i < gfxClips.length; i++) {
      const a = gfxClips[i - 1], b = gfxClips[i];
      const heavy = x => ['data', 'explainer'].includes(x.category) || x.component === 'chapter-card';
      if (b.startF < a.startF + a.durF && heavy(a) && heavy(b)) warn('GRAPHICS_OVERLAP', `"${a.clipId}" e "${b.clipId}" ocupam a tela ao mesmo tempo (${T(b.startF)}s).`, b.clipId);
      else if (b.startF < a.startF + a.durF) info('GRAPHICS_SIMULTANEOUS', `"${a.clipId}" e "${b.clipId}" se sobrepõem por ${r3(T(a.startF + a.durF - b.startF))}s em ${T(b.startF)}s; confira se disputam atenção.`, b.clipId);
      const minGap = profile?.graphics?.minGapSeconds;
      if (minGap && b.startF - (a.startF + a.durF) >= 0 && b.startF - (a.startF + a.durF) < F(minGap) * 0.5) info('GRAPHICS_TOO_CLOSE', `Pouco respiro entre "${a.clipId}" e "${b.clipId}" (estilo sugere ≥ ${minGap}s).`, b.clipId);
    }
    if (profile && totalF > 0) {
      const perMin = gfxClips.length / Math.max(1, T(totalF) / 60);
      if (perMin > profile.graphics.maxPerMinute * 1.25) warn('GRAPHICS_DENSITY_HIGH', `${gfxClips.length} componente(s) em ${r3(T(totalF))}s (${r3(perMin)}/min); o estilo "${profile.name}" sugere até ${profile.graphics.maxPerMinute}/min.`, 'graphics');
    }

    // movimentos de câmera (itens e B-roll)
    const cameraOps = [];
    const addCamera = (cam, itemId, partList, where) => {
      if (!cam || !partList.length) return;
      let f;
      if (cam.atWord) { const wa = wordF(itemId, cam.atWord, where); if (!wa) return; f = wa.f - F(0.08); }
      else f = partList[0].startF + F(fin(cam.at) ? +cam.at : 0);
      const part = partList.find(p0 => f >= p0.startF && f < p0.startF + p0.durF) || partList[0];
      const local = Math.max(0, (f - part.startF) / fps);
      const remaining = part.durF / fps - local;
      const dflt = cam.preset === 'punch-in' ? Math.min(remaining, 1.8) : remaining;
      cameraOps.push({ type: 'applyCameraMove', clipId: part.clipId, preset: cam.preset, intensity: fin(cam.intensity) ? +cam.intensity : (cam.preset === 'punch-in' ? profile?.camera?.punchIn?.intensity : profile?.camera?.pushIn?.intensity) ?? 0.4, at: r3(local), duration: r3(Math.max(0.2, Math.min(remaining, fin(cam.duration) ? +cam.duration : dflt))), point: cam.point });
    };
    for (const beat of plan.structure || []) for (const item of beat.items || []) {
      if (item.camera) addCamera(item.camera, item.id, main.filter(m => m.itemId === item.id && !m.audioOnly), `structure.${item.id}.camera`);
    }
    for (const b of broll) if (b.camera) cameraOps.push({ type: 'applyCameraMove', clipId: b.clipId, preset: b.camera.preset, intensity: fin(b.camera.intensity) ? +b.camera.intensity : 0.4, at: 0, duration: r3(b.durF / fps), point: b.camera.point });
    const punches = cameraOps.filter(o => o.preset === 'punch-in').length;
    if (profile && totalF > 0 && punches / Math.max(1, T(totalF) / 60) > profile.camera.punchIn.perMinute * 1.5) warn('CAMERA_DENSITY_HIGH', `${punches} punch-in(s) em ${r3(T(totalF))}s; o estilo sugere até ${profile.camera.punchIn.perMinute}/min.`, 'camera');

    // voice-over sem imagem: trechos da narração que nenhum B-roll do plano cobre (ficariam pretos)
    for (const vo of voiceOverItems) {
      const spans = broll.map(b => [b.startF, b.startF + b.durF]).sort((a, b) => a[0] - b[0]);
      const gaps = [];
      let at = vo.startF;
      for (const [a, b] of spans) { if (b <= at) continue; if (a > at) gaps.push([at, Math.min(a, vo.endF)]); at = Math.max(at, b); if (at >= vo.endF) break; }
      if (at < vo.endF) gaps.push([at, vo.endF]);
      const open = gaps.filter(([a, b]) => b - a >= F(0.5));
      if (open.length) warn('VOICEOVER_UNCOVERED', `Narração sem imagem em ${open.length} trecho(s) (${r3(T(open.reduce((n, [a, b]) => n + b - a, 0)))}s): adicione B-roll no item.`, vo.where, { gaps: open.slice(0, 12).map(([a, b]) => ({ start: r3(T(a)), end: r3(T(b)) })) });
    }

    // J-cuts e L-cuts
    const jlOps = [];
    const order = [];
    for (const beat of plan.structure || []) for (const item of beat.items || []) if (itemPos.has(item.id)) order.push(item);
    order.forEach((item, idx) => {
      const mode = item.audioLead ? 'J' : item.audioLag ? 'L' : null;
      if (!mode) return;
      const where = `structure.${item.id}`;
      const first = main.find(m => m.itemId === item.id);
      const prevItem = order[idx - 1];
      const prevLast = prevItem ? [...main].reverse().find(m => m.itemId === prevItem.id) : null;
      if (!first || !prevLast || prevLast.startF + prevLast.durF !== first.startF) { warn('JL_WITHOUT_PREVIOUS', `${mode}-cut ignorado: o item ${item.id} não vem logo depois de outro trecho na faixa principal.`, where); return; }
      if (!first.hasAudio || !prevLast.hasAudio || first.isImage || prevLast.isImage) { warn('JL_WITHOUT_AUDIO', `${mode}-cut ignorado: os dois trechos precisam ter áudio.`, where); return; }
      if (first.transition) info('JL_WITH_TRANSITION', `${mode}-cut combinado com transição em ${item.id}; confira o resultado.`, where);
      // material disponível: J precisa de áudio antes da entrada do item; L precisa de áudio depois da saída do anterior
      const want = item.audioLead || item.audioLag;
      const handle = mode === 'J' ? first.srcIn / (first.speed || 1) : (fin(prevLast.mediaDuration) ? (prevLast.mediaDuration - prevLast.srcOut) / (prevLast.speed || 1) : want);
      const offset = r3(Math.min(want, handle));
      if (offset < 0.04) { warn('JL_NO_HANDLE', `${mode}-cut ignorado em ${item.id}: não há material ${mode === 'J' ? `antes de ${r3(first.srcIn)}s em "${first.mediaName}"` : `depois de ${r3(prevLast.srcOut)}s em "${prevLast.mediaName}"`} para ${mode === 'J' ? 'antecipar' : 'estender'} o áudio. Use ${mode === 'J' ? 'audioLag no item anterior ou comece o item mais cedo' : 'audioLead neste item'}.`, where); return; }
      if (offset < want - 0.01) info('JL_SHORTENED', `${mode}-cut em ${item.id} reduzido de ${want}s para ${offset}s (material disponível).`, where);
      jlOps.push({ type: 'jlCut', clipId: first.clipId, mode, offset });
    });

    // faixas de SFX sem sobreposição (efeitos próximos vão para faixas extras) e validadores sonoros
    const lanes = {};
    for (const a of audioClips.filter(x => x.role === 'sfx').sort((x, y) => x.startF - y.startF)) {
      let lane = 0;
      while ((lanes[lane] || []).some(o => a.startF < o.startF + o.durF && o.startF < a.startF + a.durF)) lane++;
      (lanes[lane] = lanes[lane] || []).push(a);
      if (lane > 0) a.trackId = `a3${String.fromCharCode(97 + lane)}`;
    }
    const sfx = audioClips.filter(x => x.role === 'sfx').sort((x, y) => x.startF - y.startF);
    for (let i = 2; i < sfx.length; i++) {
      if (sfx[i].mediaName === sfx[i - 1].mediaName && sfx[i].mediaName === sfx[i - 2].mediaName) { warn('SFX_REPEATED_FILE', `O mesmo efeito "${sfx[i].mediaName}" toca 3 vezes seguidas; alterne arquivos (ex.: tap-soft, tap-wood, tap-glass).`, sfx[i].clipId); break; }
    }
    if (profile && totalF > 0 && sfx.length / Math.max(1, T(totalF) / 60) > (profile.audio?.sfx?.perMinuteMax || 6) * 1.25) warn('SFX_DENSITY_HIGH', `${sfx.length} efeito(s) sonoro(s) em ${r3(T(totalF))}s; o estilo sugere até ${profile.audio.sfx.perMinuteMax}/min.`, 'audio');
    for (const a of sfx) if (a.category && profile?.audio?.sfx?.avoid?.includes(a.category)) info('SFX_OFF_STYLE', `Efeito da categoria "${a.category}" fora do estilo "${profile.name}".`, a.clipId);

    const compClips = [];
    if (plan.compositions?.length) {
      const { motionService } = require('../creative/motion-service');
      const comps = motionService.listCompositions(projectId);
      for (const c of plan.compositions) {
        const where = `compositions.${c.compositionId}`;
        const comp = comps.find(x => x.id === c.compositionId);
        if (!comp) { err('COMPOSITION_NOT_FOUND', `Composição inexistente: "${c.compositionId}". Crie com motion_create_composition antes de referenciá-la.`, where); continue; }
        if (comp.engine === 'open-creative/1' && (!comp.review?.approved || comp.review.sourceHash !== comp.sourceHash || !comp.renderedMediaName)) { err('COMPOSITION_REVIEW_REQUIRED', `Renderize e revise a composição atual "${comp.id}" antes de aplicar o plano.`, where); continue; }
        let f = anchor(c, where);
        if (f === null) continue;
        if (c.atWord) {
          if (!c.atItem) warn('WORD_ANCHOR_NEEDS_ITEM', `atWord "${c.atWord}" exige atItem (o item cuja fala contém a palavra).`, where);
          else { const wa = wordF(c.atItem, c.atWord, where); if (wa) f = wa.f + F(fin(c.offset) ? +c.offset : 0) - F(fin(c.lead) ? +c.lead : 0); }
        }
        const sameComp = plan.compositions.filter(x => x.compositionId === c.compositionId).indexOf(c);
        compClips.push({ clipId: `${pid}.comp-${comp.id}${sameComp > 0 ? `-${sameComp + 1}` : ''}`.slice(0, 90), compositionId: comp.id, trackId: c.trackId || 'ov1', startF: Math.max(0, f), durF: Math.max(1, F(fin(c.duration) ? +c.duration : comp.duration || 4)), label: comp.name || comp.id, text: comp.text, mode: c.mode, layout: c.layout, hold: c.hold, callback: c.callback });
      }
    }

    // legendas
    let captions = [];
    const cap = plan.captions || { mode: 'none' };
    // transcrição ≠ legenda: inserir texto da fala é decisão editorial sujeita à preferência do usuário
    {
      const prefs = require('./editorial-preferences').editorialPreferences;
      const kind = cap.mode === 'transcript' ? 'full' : cap.mode === 'none' ? null : 'selective';
      const block = kind ? prefs.captionBlock(projectId, kind, { reason: cap.reason }) : null;
      if (block) err(block.code, block.message, 'captions');
      if (!kind && prefs.get(projectId).captions === 'full') warn('CAPTIONS_PREFERENCE_FULL', 'O usuário pediu legendas completas (editorial_preferences captions=full) e o plano não tem legendas.', 'captions');
    }
    const capKinetic = cap.kinetic ?? (profile && cap.useProfileStyle !== false ? profile.captions?.kinetic : undefined) ?? (cap.mode === 'phrases' ? 'reveal' : 'none');
    const capMaxWords = cap.maxWords || (profile && cap.useProfileStyle !== false ? profile.captions?.maxWords : 0) || 0;
    const capMaxChars = cap.maxChars && plan.captions?.maxChars !== 42 ? cap.maxChars : (profile?.captions?.maxChars || cap.maxChars || 42);
    const wordLevel = (cap.mode === 'transcript' && (capKinetic !== 'none' || capMaxWords > 0)) || cap.mode === 'phrases';
    let capStyle = cap.style;
    let capTransform = cap.transform;
    if (profile && cap.useProfileStyle !== false && cap.mode !== 'none') {
      const cs = styleProfiles.captionStyle(profile, dims);
      capStyle = { ...cs.style, ...(cap.style || {}) };
      capTransform = cap.transform || cs.transform;
    }
    if (capKinetic !== 'none') capStyle = { ...(capStyle || {}), kinetic: { ...(capStyle?.kinetic || {}), mode: capKinetic } };
    if (wordLevel) {
      const emph = new Set((cap.emphasis || []).map(w => fold(w).replace(/[^\w%$]/g, '')));
      const autoNumbers = (profile?.captions?.emphasisRatio || 0) > 0;
      const all = [];
      const missing = new Set();
      const wsources = [
        ...main.filter(m => !m.isImage && !m.muted && m.hasAudio),
        ...audioClips.filter(a => a.role === 'voice' || a.role === 'narration').map(a => ({ ...a, srcOut: a.srcIn + (a.durF / fps) * a.speed }))
      ];
      for (const c of wsources) {
        const rec = mi.loadRecord(projectId, c.mediaName);
        if (!rec?.transcript?.file) { missing.add(c.mediaName); continue; }
        const t0 = c.startF / fps, t1 = (c.startF + c.durF) / fps;
        for (const w of mi.wordsInRange(projectId, c.mediaName, c.srcIn, c.srcOut)) {
          const ts = Math.max(t0, t0 + (w.start - c.srcIn) / c.speed);
          const te = Math.min(t1, t0 + (w.end - c.srcIn) / c.speed);
          if (te - ts < 0.02) continue;
          const tok = fold(w.word).replace(/[^\w%$]/g, '');
          all.push({ text: String(w.word).trim(), ts, te, clip: c.clipId, e: emph.has(tok) || (autoNumbers && /\d/.test(tok)) });
        }
      }
      if (missing.size) warn('TRANSCRIPT_MISSING', `Sem transcrição para: ${[...missing].join(', ')}. Execute media_analyze_project (transcribe=true) para legendar esses trechos.`, 'captions');
      all.sort((a, b) => a.ts - b.ts);
      const maxW = cap.mode === 'phrases' ? 99 : capMaxWords || 7;
      if (cap.mode === 'phrases') {
        // destaques seletivos: só as frases citadas viram texto na tela, nos tempos reais da fala editada
        const toks = all.map(w => fold(w.text).replace(/[^\w%$]/g, ''));
        const used = new Set();
        for (const p of cap.phrases || []) {
          const needle = fold(p.quote).split(/\s+/).map(t => t.replace(/[^\w%$]/g, '')).filter(Boolean);
          let hit = -1, seen = 0;
          for (let i = 0; i + needle.length <= all.length && hit < 0; i++) {
            if (!needle.every((n, k) => toks[i + k] === n)) continue;
            if (seen++ === (p.nth || 0)) hit = i;
          }
          if (hit < 0 || !needle.length) { warn('PHRASE_NOT_FOUND', `Frase não encontrada na fala editada: "${p.quote}"`, 'captions.phrases'); continue; }
          if (used.has(hit)) continue; used.add(hit);
          const ws = all.slice(hit, hit + needle.length), emph = new Set((p.emphasis || []).map(w => fold(w).replace(/[^\w%$]/g, '')));
          for (let i = 0; i < ws.length; i += 9) {
            const part = ws.slice(i, i + 9), start = part[0].ts, end = part[part.length - 1].te + 0.35;
            captions.push({ text: part.map(w => w.text).join(' '), start: r3(start), duration: r3(Math.max(0.6, end - start)), style: p.kinetic ? { kinetic: { ...(capStyle?.kinetic || {}), mode: p.kinetic } } : undefined, words: part.map(w => ({ w: w.text, t: r3(w.ts - start), d: r3(Math.max(0.05, w.te - w.ts)), e: w.e || emph.has(fold(w.text).replace(/[^\w%$]/g, '')) ? 1 : undefined })) });
          }
        }
        captions.sort((a, b) => a.start - b.start);
        if (!captions.length) warn('NO_CAPTIONS', 'captions.mode="phrases" sem frases encontradas: nenhum texto será criado.', 'captions');
      }
      let cur = [];
      const flush = () => {
        if (!cur.length) return;
        const start = cur[0].ts;
        const end = cur[cur.length - 1].te + 0.08;
        captions.push({ text: cur.map(w => w.text).join(' '), start: r3(start), duration: r3(Math.max(0.3, end - start)), words: cur.map(w => ({ w: w.text, t: r3(w.ts - start), d: r3(Math.max(0.05, w.te - w.ts)), e: w.e ? 1 : undefined })) });
        cur = [];
      };
      for (const w of cap.mode === 'phrases' ? [] : all) {
        const prev = cur[cur.length - 1];
        if (prev) {
          const chars = cur.reduce((n, x) => n + x.text.length + 1, 0) + w.text.length;
          const brk = cur.length >= maxW || chars > capMaxChars || w.ts - prev.te > 0.35 || /[.!?…]$/.test(prev.text) || (/[,;:]$/.test(prev.text) && cur.length >= Math.ceil(maxW / 2)) || prev.clip !== w.clip && w.ts - prev.te > 0.05;
          if (brk) flush();
        }
        cur.push(w);
      }
      flush();
      for (let i = 0; i < captions.length - 1; i++) {
        const gap = captions[i + 1].start - captions[i].start;
        if (captions[i].duration > gap - 0.02) captions[i].duration = r3(Math.max(0.2, gap - 0.02));
      }
      if (!captions.length && !missing.size) info('NO_SPEECH_FOR_CAPTIONS', 'Nenhuma fala encontrada nos trechos selecionados; nenhuma legenda será criada.', 'captions');
    } else
    if (cap.mode === 'custom') {
      captions = (cap.items || []).filter(i => i.text.trim()).map(i => ({ text: i.text, start: r3((+startAt || 0) + i.start), duration: r3(Math.max(0.25, i.duration)) }));
      if (!captions.length) warn('NO_CAPTIONS', 'captions.mode="custom" sem itens: nenhuma legenda será criada.', 'captions');
    } else if (cap.mode === 'transcript') {
      const { captionService } = require('../speech/caption-service');
      const sources = [
        ...main.filter(c => !c.isImage && !c.muted && c.hasAudio),
        ...audioClips.filter(a => a.role === 'voice' || a.role === 'narration').map(a => ({ ...a, srcOut: a.srcIn + (a.durF / fps) * a.speed }))
      ];
      const missing = new Set();
      for (const c of sources) {
        const rec = mi.loadRecord(projectId, c.mediaName);
        if (!rec?.transcript?.file) { if (!rec || rec.transcript?.available !== true) missing.add(c.mediaName); continue; }
        const words = mi.wordsInRange(projectId, c.mediaName, c.srcIn, c.srcOut);
        if (!words.length) continue;
        const pseudo = [{ start: words[0].start, end: words[words.length - 1].end, text: words.map(w => w.word).join(' '), words }];
        for (const seg of captionService.chunkSegments(pseudo, cap.maxChars || 42)) {
          const s = Math.max(seg.start, c.srcIn), e = Math.min(seg.end, c.srcOut);
          if (e - s < 0.05) continue;
          captions.push({ text: seg.text, start: r3(c.startF / fps + (s - c.srcIn) / c.speed), duration: r3(Math.max(0.3, (e - s) / c.speed)) });
        }
      }
      if (missing.size) warn('TRANSCRIPT_MISSING', `Sem transcrição para: ${[...missing].join(', ')}. Execute media_analyze_project (transcribe=true) para legendar esses trechos.`, 'captions');
      captions.sort((a, b) => a.start - b.start);
      for (let i = 0; i < captions.length - 1; i++) {
        const gap = captions[i + 1].start - captions[i].start;
        if (captions[i].duration > gap - 0.02) captions[i].duration = r3(Math.max(0.2, gap - 0.02));
      }
      if (!captions.length && !missing.size) info('NO_SPEECH_FOR_CAPTIONS', 'Nenhuma fala encontrada nos trechos selecionados; nenhuma legenda será criada.', 'captions');
    }
    captions = captions.map((c, i) => ({ ...c, id: `${pid}.cap${String(i + 1).padStart(3, '0')}` }));

    // área das legendas: componentes com posição vertical (lower-third etc.) sobem para não colidir com elas
    if (captions.length && fin(capTransform?.y) && capTransform.y > 0) {
      const capTop = 0.5 + capTransform.y / dims.height - 0.07;
      for (const g of gfxClips) {
        const spec = graphicsLib.COMPONENTS[g.component]?.params?.y;
        if (!spec || g.userY !== undefined || !fin(g.params.y) || g.params.y <= capTop - 0.08) continue;
        if (captions.some(cp => cp.start < T(g.startF + g.durF) && cp.start + cp.duration > T(g.startF))) {
          g.params = { ...g.params, y: r3(Math.max(0.5, capTop - 0.1)) };
          info('GRAPHIC_MOVED_ABOVE_CAPTIONS', `${g.component} (${g.clipId}) subiu para y=${g.params.y} para não cobrir as legendas.`, g.clipId);
        }
      }
    }

    // marcadores
    const markers = beatsOut.filter(b => b.marker).map(b => ({ markerId: `${pid}.mk-${b.id}`, time: b.start, label: b.title, category: 'chapter', color: '#7aa2f7' }));
    (plan.markers || []).forEach((m, i) => {
      const f = anchor(m, `markers.${i}`);
      if (f !== null) markers.push({ markerId: `${pid}.mk-x${i + 1}`, time: T(Math.max(0, f)), label: m.label, category: m.category || 'editorial' });
    });
    if (plan.rhythmMarkers) {
      const music = audioClips.find(a => a.role === 'music');
      const rec = music && mi.loadRecord(projectId, music.mediaName);
      const beatsT = rec?.audio?.rhythm?.kind === 'beat' ? rec.audio.rhythm.times : null;
      if (!beatsT) info('RHYTHM_UNAVAILABLE', 'rhythmMarkers ignorado: não há música analisada com batida detectada.', 'rhythmMarkers');
      else {
        let n = 0;
        for (let i = 0; i < beatsT.length && n < 80; i += plan.rhythmMarkers.every) {
          const t = music.startF / fps + (beatsT[i] - music.srcIn) / music.speed;
          if (beatsT[i] < music.srcIn || t > T(music.startF + music.durF)) continue;
          markers.push({ markerId: `${pid}.mk-r${++n}`, time: r3(t), label: `Batida ${i + 1}`, category: 'rhythm', color: '#9ece6a' });
        }
      }
    }

    let directionReview = null;
    if (plan.direction?.referenceProfile) {
      const ref = direction.getProfile(projectId, plan.direction.referenceProfile);
      if (!ref) err('REFERENCE_PROFILE_NOT_FOUND', `Perfil de direção inexistente: "${plan.direction.referenceProfile}". Liste com creative_reference action=profiles.`, 'direction.referenceProfile');
      else {
        const spokenText = (fa, fb) => main.filter(m => m.startF < fb && m.startF + m.durF > fa && m.hasAudio).map(m => {
          const a = m.srcIn + (Math.max(fa, m.startF) - m.startF) / fps * m.speed, b = m.srcIn + (Math.min(fb, m.startF + m.durF) - m.startF) / fps * m.speed;
          return speech.words(projectId, m.mediaName).filter(w => w.end > a && w.start < b).map(w => w.text).join(' ');
        }).join(' ');
        directionReview = direction.review({ fps, totalF, main, broll, compClips, titleClips }, plan, ref, { spokenText });
        for (const x of directionReview.findings) (x.severity === 'warning' ? warn : info)(x.code, x.message, x.where);
      }
    }

    totalF = Math.max(totalF, ...[...broll, ...titleClips, ...compClips, ...gfxClips].map(c => c.startF + c.durF));
    for (const a of audioClips) if (a.fitToVideo) a.durF = Math.max(1, totalF - a.startF);
    const duration = T(totalF) - (+startAt || 0);
    const target = plan.format?.targetDuration;
    if (fin(target) && +target > 0 && totalF > 0) {
      const diff = (duration - target) / target;
      if (Math.abs(diff) > 0.15) warn('DURATION_OFF_TARGET', `Duração estimada ${r3(duration)}s está ${diff > 0 ? 'acima' : 'abaixo'} da meta de ${target}s (${Math.round(Math.abs(diff) * 100)}%).`, 'format.targetDuration');
    }

    return {
      fps, errors, warnings, main, broll, titleClips, audioClips, compClips, captions, markers, hasMusic, totalF, T,
      aspect, resolution, profile, gfxClips, cameraOps, jlOps, capStyle, capTransform, disfluencyCuts,
      estimate: {
        styleProfile: profile ? { id: profile.id, name: profile.name } : null,
        graphics: gfxClips.length, cameraMoves: cameraOps.length, jlCuts: jlOps.length, disfluencyCuts: disfluencyCuts.length,
        disfluencySeconds: r3(disfluencyCuts.reduce((n, c) => n + (c.end - c.start), 0)),
        librarySounds: [...new Set(audioClips.filter(a => a.library).map(a => a.library))],
        duration: r3(duration), targetDuration: fin(target) ? +target : null, fps,
        mainClips: main.length, brollClips: broll.length, audioClips: audioClips.length, titles: titleClips.length, captions: captions.length, compositions: compClips.length, markers: markers.length,
        beats: beatsOut.map(({ marker, ...b }) => b),
        direction: directionReview ? { profileId: directionReview.profileId, stats: directionReview.stats, shots: directionReview.shots } : undefined,
        sourcesUsed: [...new Set([...main, ...broll, ...audioClips].map(c => c.mediaName))]
      }
    };
  }

  /** LUFS de um som da biblioteca (sintetiza/mede uma vez; fica em cache no disco). */
  libraryLoudness(soundId, duration) {
    try { return soundLibrary.materializeSound(soundId, { duration }).loudness?.integratedLufs ?? null; } catch { return null; }
  }

  /* ------------------------------------------------------------ validar / aplicar */

  async validate(projectId, planId, client = 'mcp-client') {
    const plan = this.load(projectId, planId);
    const c = await this.compile(projectId, plan);
    const result = {
      planId: plan.id, planRevision: plan.revision, valid: c.errors.length === 0, validatedAt: new Date().toISOString(),
      errorCount: c.errors.length, warningCount: c.warnings.filter(w => w.severity === 'warning').length,
      errors: c.errors, warnings: c.warnings, estimate: c.estimate
    };
    plan.lastValidation = result;
    if (plan.status !== 'applied' || plan.appliedPlanRevision !== plan.revision) plan.status = result.valid ? 'validated' : 'draft';
    plan.validatedBy = client;
    this.save(plan);
    return {
      ...result,
      status: plan.status,
      next: result.valid ? 'Plano válido. Aplique com creative_plan_apply (uma única transação na timeline, com snapshot para restauração).' : 'Corrija os erros com creative_plan_update e valide novamente.'
    };
  }

  /**
   * Converte o plano em operações reais da timeline, em uma única transação.
   * - mode "replace" (padrão): troca apenas os clipes criados por este plano; edições manuais em outros clipes ficam.
   * - clearTimeline=true: esvazia a timeline antes (produção do zero).
   * - dryRun=true: devolve as operações sem aplicar.
   */
  async apply(projectId, planId, opts = {}, client = 'mcp-client') {
    const id = safeId(projectId);
    const plan = this.load(id, planId);
    if (opts.expectedPlanRevision !== undefined && opts.expectedPlanRevision !== null && +opts.expectedPlanRevision !== plan.revision) {
      throw planError(`Conflito de revisão do plano: esperado ${opts.expectedPlanRevision}, atual ${plan.revision}.`, 'PLAN_REVISION_CONFLICT', { expectedRevision: opts.expectedPlanRevision, currentRevision: plan.revision });
    }
    // passagens: assembly (B: montagem), visual (C: gráficos, câmera, legendas, cor), audio (D: música, SFX, ambiente, mixagem)
    const requested = Array.isArray(opts.passes) && opts.passes.length ? opts.passes : typeof opts.passes === 'string' ? [opts.passes] : PASSES;
    const bad = requested.filter(x => !PASSES.includes(x));
    if (bad.length) throw planError(`Passagem desconhecida: ${bad.join(', ')}. Use ${PASSES.join(', ')}.`, 'UNKNOWN_PASS');
    const passes = PASSES.filter(x => requested.includes(x));
    const has = x => passes.includes(x);
    const timeline = timelineEngine.getTimeline(id);
    const prefix = `${plan.id}.`;
    const applied = plan.appliedPasses || (plan.status === 'applied' && plan.appliedPlanRevision ? Object.fromEntries(PASSES.map(x => [x, { planRevision: plan.appliedPlanRevision, timelineRevision: plan.appliedTimelineRevision }])) : {});
    const passCurrent = x => applied[x]?.planRevision === plan.revision;
    if (passes.every(passCurrent) && !opts.force && !opts.dryRun) {
      const unchanged = timeline.revision === plan.appliedTimelineRevision;
      return {
        ok: true, alreadyApplied: true, applied: false, planId: plan.id, planRevision: plan.revision, passes,
        timelineRevision: timeline.revision, appliedTimelineRevision: plan.appliedTimelineRevision,
        note: unchanged
          ? 'Estas passagens já estão aplicadas nesta revisão do plano e a timeline não mudou; nada a fazer.'
          : 'Estas passagens já foram aplicadas nesta revisão do plano e a timeline recebeu ajustes depois. Nada foi alterado para não descartar esses ajustes. Para reconstruir, atualize o plano ou use force=true.'
      };
    }

    const c = await this.compile(id, plan, { startAt: opts.startAt });
    if (c.errors.length) {
      throw planError(`O plano tem ${c.errors.length} erro(s) e não pode ser aplicado: ${c.errors.slice(0, 3).map(e => e.message).join(' | ')}. Use creative_plan_validate para o relatório completo.`, 'PLAN_INVALID', { errors: c.errors });
    }

    const ops = [];
    const notes = [];
    const passOf = cl => cl.pass || (cl.type === 'graphic' || cl.type === 'caption' ? 'visual' : cl.type === 'audio' ? 'audio' : 'assembly');
    if (has('assembly')) {
      const fmt = plan.format || {};
      const wantAspect = fmt.aspectRatio || (c.profile ? c.aspect : null);
      if ((wantAspect && wantAspect !== timeline.settings.aspectRatio) || (fmt.resolution && fmt.resolution !== timeline.settings.resolution) || (fmt.fps && fmt.fps !== timeline.settings.fps)) {
        ops.push({ type: 'setSettings', aspectRatio: wantAspect || undefined, resolution: fmt.resolution, fps: fmt.fps });
      }
      // loudness final do perfil (ex.: -14 LUFS para YouTube) aplicado na exportação
      const pa = c.profile?.audio;
      if (pa && pa.normalize !== undefined && (Boolean(pa.normalize) !== Boolean(timeline.settings.audioNormalize) || (pa.normalize && (pa.loudnessTarget !== timeline.settings.loudnessTarget || pa.truePeakMax !== timeline.settings.truePeakMax)))) {
        ops.push({ type: 'setSettings', audioNormalize: Boolean(pa.normalize), loudnessTarget: pa.loudnessTarget, truePeakMax: pa.truePeakMax, clippingProtection: pa.clippingProtection });
      }
    }
    if (opts.clearTimeline && has('assembly')) {
      for (const tr of timeline.tracks) if (timeline.clips.some(cl => cl.trackId === tr.id)) ops.push({ type: 'clearTrack', trackId: tr.id });
      for (const m of timeline.markers) ops.push({ type: 'removeMarker', markerId: m.id });
    } else {
      // troca só os clipes deste plano que pertencem às passagens pedidas
      const old = timeline.clips.filter(cl => String(cl.id).startsWith(prefix) && !cl.linkedTo && passes.includes(passOf(cl))).map(cl => cl.id);
      if (old.length) ops.push({ type: 'deleteClips', clipIds: old });
      if (has('assembly')) {
        for (const m of timeline.markers) if (String(m.id).startsWith(prefix)) ops.push({ type: 'removeMarker', markerId: m.id });
        const foreign = timeline.clips.filter(cl => !String(cl.id).startsWith(prefix) && ['v1'].includes(cl.trackId));
        if (foreign.length && c.main.length) notes.push(`A faixa principal já tem ${foreign.length} clipe(s) que não pertencem a este plano; eles foram mantidos e podem se sobrepor ao plano. Use clearTimeline=true para montar do zero.`);
      } else if (has('visual')) {
        // a montagem fica; limpa os movimentos de câmera anteriores do plano antes de reaplicar
        for (const cl of timeline.clips) if (String(cl.id).startsWith(prefix) && cl.cameraMove && passOf(cl) === 'assembly') ops.push({ type: 'applyCameraMove', clipId: cl.id, preset: 'none' });
      }
    }
    if (!has('assembly')) {
      const missing = c.main.filter(m => !timeline.clips.some(cl => cl.id === m.clipId));
      if (missing.length) throw planError(`A montagem deste plano não está na timeline (${missing.length} clipe(s) ausentes). Aplique a passagem "assembly" primeiro.`, 'PASS_ORDER', { missing: missing.slice(0, 5).map(m => m.clipId) });
      const moved = c.main.filter(m => { const cl = timeline.clips.find(x => x.id === m.clipId); return cl && Math.abs(cl.start - c.T(m.startF)) > 0.02; });
      if (moved.length) notes.push(`${moved.length} clipe(s) da montagem foram movidos manualmente; âncoras de palavras e gráficos usam os tempos do plano. Reaplique "assembly" para realinhar tudo.`);
    } else {
      const stale = PASSES.filter(x => x !== 'assembly' && !has(x) && applied[x]);
      if (stale.length) notes.push(`A montagem foi refeita; reaplique também ${stale.join(', ')} para que gráficos, legendas e sons sigam os novos tempos.`);
    }

    const { T } = c;
    const span = cl => ({ start: T(cl.startF), duration: T(cl.durF) });
    const transform = fr => {
      if (!fr) return undefined;
      const t = {};
      for (const k of ['fit', 'scale', 'x', 'y', 'rotation', 'opacity', 'cropTop', 'cropBottom', 'cropLeft', 'cropRight']) if (fr[k] !== undefined) t[k] = fr[k];
      return Object.keys(t).length ? t : undefined;
    };
    const addVisual = (cl, trackId, pass) => {
      ops.push({
        type: 'addMedia', clipId: cl.clipId, mediaName: cl.mediaName, trackId, ...span(cl), inPoint: r3(cl.srcIn), speed: cl.speed,
        audio: { volume: cl.volume, muted: Boolean(cl.muted), fadeIn: cl.fadeIn, fadeOut: cl.fadeOut },
        transform: transform(cl.framing), label: cl.label, notes: cl.notes, pass
      });
    };

    if (has('assembly')) {
      // voice-over vai para a faixa de voz (a1); o restante da montagem para a principal (v1)
      for (const cl of c.main) addVisual(cl, cl.audioOnly ? 'a1' : 'v1', 'assembly');
      for (const cl of c.main) if (cl.transition && !cl.audioOnly) ops.push({ type: 'addTransition', clipId: cl.clipId, transitionType: cl.transition.type, duration: cl.transition.duration });
      for (const cl of c.broll) {
        addVisual(cl, 'v2', 'assembly');
        if (cl.transition) ops.push({ type: 'addTransition', clipId: cl.clipId, transitionType: cl.transition.type, duration: cl.transition.duration });
      }
      for (const op of c.jlOps) ops.push(op);
      if (c.compClips.length && !opts.dryRun) {
        const { motionService } = require('../creative/motion-service');
        for (const cc of c.compClips) {
          let comp = motionService.listCompositions(id).find(x => x.id === cc.compositionId);
          if (!comp.renderedMediaName || !fs.existsSync(path.join(storage.projectPaths(id).raw, comp.renderedMediaName))) {
            await motionService.renderComposition(id, cc.compositionId);
            comp = motionService.listCompositions(id).find(x => x.id === cc.compositionId);
          }
          cc.mediaName = comp.renderedMediaName;
        }
      }
      for (const cc of c.compClips) ops.push({ type: 'addClip', clipId: cc.clipId, trackId: cc.trackId, clipType: 'composition', compositionId: cc.compositionId, mediaName: cc.mediaName, label: cc.label, ...span(cc) });
      for (const t of c.titleClips) ops.push({ type: 'addText', clipId: t.clipId, text: t.text, preset: t.preset, ...span(t), style: t.style, transform: t.transform, animation: t.animation, pass: 'assembly' });
      for (const m of c.markers) ops.push({ type: 'addMarker', ...m });
    }

    if (has('visual')) {
      for (const g of c.gfxClips) ops.push({ type: 'addGraphic', clipId: g.clipId, component: g.component, params: g.params, theme: g.theme, ...span(g), trackId: g.trackId, transform: g.transform, notes: g.notes, pass: 'visual' });
      for (const op of c.cameraOps) ops.push(op);
      if (c.captions.length) {
        const cap = plan.captions || {};
        ops.push({ type: 'addCaptions', trackId: 'cap1', replaceExisting: Boolean(opts.clearTimeline), stylePreset: cap.stylePreset || 'caption', style: c.capStyle, transform: c.capTransform, captions: c.captions.map(x => ({ ...x, pass: 'visual' })) });
      }
      const grade = c.profile?.color;
      if (grade && plan.direction?.colorGrade !== false) {
        for (const cl of [...c.main, ...c.broll]) if (!cl.isImage && !cl.audioOnly) ops.push({ type: 'setEffects', clipId: cl.clipId, color: grade });
      }
    }

    const imports = [];
    if (has('audio')) {
      const trackIds = new Set(timeline.tracks.map(t => t.id));
      const needTracks = [...new Set(c.audioClips.map(a => a.trackId))].filter(t => !trackIds.has(t));
      for (const t of needTracks) ops.push({ type: 'addTrack', trackId: t, kind: 'audio', name: t === 'amb1' ? 'Ambiente' : `SFX ${t.slice(2).toUpperCase()}` });
      for (const a of c.audioClips) {
        ops.push({ type: 'addMedia', clipId: a.clipId, mediaName: a.mediaName, trackId: a.trackId, ...span(a), inPoint: r3(a.srcIn), speed: a.speed, audio: { volume: a.volume, fadeIn: a.fadeIn, fadeOut: a.fadeOut, fitToVideo: a.fitToVideo, loop: a.fitToVideo }, label: a.label, notes: [a.notes, a.mixNote].filter(Boolean).join(' · ').slice(0, 300), pass: 'audio' });
        if (a.library && !imports.some(x => x.mediaName === a.mediaName)) imports.push({ soundId: a.library, duration: a.libraryDuration, mediaName: a.mediaName });
      }
      const duck = plan.ducking;
      const duckDb = duck?.reductionDb ?? c.profile?.audio?.music?.duckingDb ?? -15;
      if (duck ? duck.enabled !== false : c.hasMusic) ops.push({ type: 'configureDucking', enabled: true, reductionDb: duckDb });
    }

    // ajustes manuais (interface ou timeline_apply_operations) em clipes do plano são preservados ao reaplicar a passagem
    const preserved = new Set();
    if (!opts.discardManualEdits && !opts.clearTimeline) {
      for (const x of passes) {
        const stored = applied[x]?.clips;
        if (!stored) continue;
        for (const cl of timeline.clips) if (stored[cl.id] && !cl.linkedTo && passOf(cl) === x && clipHash(cl) !== stored[cl.id]) preserved.add(cl.id);
      }
      if (preserved.size) {
        for (let i = ops.length - 1; i >= 0; i--) {
          const op = ops[i];
          if (op.type === 'deleteClips') { op.clipIds = op.clipIds.filter(cid => !preserved.has(cid)); if (!op.clipIds.length) ops.splice(i, 1); }
          else if (op.type === 'addCaptions') op.captions = op.captions.filter(x => !preserved.has(x.id));
          else if (op.clipId && preserved.has(op.clipId)) ops.splice(i, 1);
        }
        notes.push(`${preserved.size} clipe(s) do plano foram ajustados depois de aplicados e foram mantidos como estão: ${[...preserved].slice(0, 8).join(', ')}. Para descartar esses ajustes e usar o plano, reaplique com discardManualEdits=true.`);
      }
    }

    if (opts.dryRun) {
      return { ok: true, dryRun: true, planId: plan.id, planRevision: plan.revision, passes, operationCount: ops.length, preservedEdits: [...preserved], estimate: c.estimate, warnings: c.warnings, notes, libraryImports: imports, operations: ops };
    }

    // sons da biblioteca: gerados localmente e copiados para a pasta de mídia do projeto (gravações originais nunca são tocadas)
    if (imports.length) {
      const mediaNow = await mediaService.listMedia(id);
      for (const im of imports) {
        if (mediaNow.some(m => m.name === im.mediaName)) continue;
        const out = soundLibrary.materializeSound(im.soundId, { duration: im.duration });
        await mediaService.importLocalMedia(id, out.file, { targetName: im.mediaName });
      }
    }

    const parts = [];
    if (has('assembly')) parts.push(`${c.main.length} clipe(s), ${c.broll.length} B-roll`);
    if (has('visual')) parts.push(`${c.gfxClips.length} gráfico(s), ${c.cameraOps.length} câmera(s), ${c.captions.length} legenda(s)`);
    if (has('audio')) parts.push(`${c.audioClips.length} áudio(s)`);
    const result = timelineEngine.applyOperations(id, ops, {
      expectedRevision: opts.expectedRevision,
      summary: `Plano "${plan.title}" (rev. ${plan.revision}) · ${passes.join(' + ')}: ${parts.join('; ')}`,
      client, transport: opts.transport, tool: 'creative_plan_apply'
    });

    const at = new Date().toISOString();
    plan.appliedPasses = { ...applied };
    const sigs = passSignatures(c, plan);
    const after = timelineEngine.getTimeline(id);
    for (const x of passes) {
      const clips = {};
      for (const cl of after.clips) if (String(cl.id).startsWith(prefix) && !cl.linkedTo && passOf(cl) === x) clips[cl.id] = preserved.has(cl.id) ? applied[x].clips[cl.id] : clipHash(cl);
      plan.appliedPasses[x] = { planRevision: plan.revision, timelineRevision: result.revision, at, by: client, sig: sigs[x], clips };
    }
    // passagem não reaplicada cujo conteúdo compilado não mudou continua em dia (ex.: só os gráficos mudaram → a montagem segue válida)
    for (const x of PASSES) if (!passes.includes(x) && applied[x]?.sig && applied[x].sig === sigs[x]) plan.appliedPasses[x] = { ...applied[x], planRevision: plan.revision };
    const complete = PASSES.every(x => plan.appliedPasses[x]?.planRevision === plan.revision);
    plan.status = complete ? 'applied' : 'partial';
    plan.appliedAt = at;
    if (complete) plan.appliedPlanRevision = plan.revision;
    plan.appliedTimelineRevision = result.revision;
    plan.snapshotRevision = result.previousRevision;
    plan.history = [...(plan.history || []), { revision: plan.revision, at, by: client, summary: `Passagens ${passes.join(', ')} aplicadas (${result.previousRevision} → ${result.revision})` }].slice(-60);
    this.save(plan);
    productionService.recordPasses(id, { planId: plan.id, planRevision: plan.revision, passes, timelineRevision: result.revision, snapshotRevision: result.previousRevision, client });
    if (complete) productionService.startRound(id, { planId: plan.id, planRevision: plan.revision, timelineRevision: result.revision, snapshotRevision: result.previousRevision, client, maxReviewCycles: plan.review?.maxCycles });

    const pending = PASSES.filter(x => plan.appliedPasses[x]?.planRevision !== plan.revision);
    return {
      ok: true, applied: true, planId: plan.id, planRevision: plan.revision, passes, pendingPasses: pending, preservedEdits: [...preserved],
      previousRevision: result.previousRevision, revision: result.revision,
      snapshot: { revision: result.previousRevision, restoreWith: 'timeline_restore_revision' },
      operationsApplied: result.operationsApplied, duration: result.duration,
      created: {
        mainClips: has('assembly') ? c.main.length : 0, brollClips: has('assembly') ? c.broll.length : 0, jlCuts: has('assembly') ? c.jlOps.length : 0,
        titles: has('assembly') ? c.titleClips.length : 0, compositions: has('assembly') ? c.compClips.length : 0, markers: has('assembly') ? c.markers.length : 0,
        graphics: has('visual') ? c.gfxClips.length : 0, cameraMoves: has('visual') ? c.cameraOps.length : 0, captions: has('visual') ? c.captions.length : 0,
        audioClips: has('audio') ? c.audioClips.length : 0, librarySoundsImported: imports.length
      },
      styleProfile: c.estimate.styleProfile, clipIdPrefix: prefix, beats: c.estimate.beats, warnings: c.warnings, notes,
      next: pending.length
        ? `Aplique as próximas passagens: creative_plan_apply com passes=${JSON.stringify(pending)} (revise esta antes, se quiser, com review_get_evidence).`
        : 'Passagem E (revisão): review_get_evidence, qa_analyze_project, render_frame em pontos-chave e render_preview com range. Ajustes finos: timeline_apply_operations.'
    };
  }

}

const creativePlanService = new CreativePlanService();

module.exports = { creativePlanService, CreativePlanService, BEAT_ROLES, PASSES, RevisionConflictError };
