'use strict';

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
const { storage, uid, safeId } = require('./storage');
const { timelineEngine, RevisionConflictError } = require('./timeline-engine');
const { mediaService } = require('./media-service');
const { mediaIntelligenceService: mi, mergeRanges } = require('./media-intelligence-service');
const { productionService } = require('./production-service');
const compositor = require('./compositor');

const BEAT_ROLES = ['hook', 'intro', 'context', 'development', 'highlight', 'climax', 'cta', 'outro', 'other'];
const AUDIO_TRACK = { voice: 'a1', narration: 'a1', music: 'a2', sfx: 'a3' };
const TEXT_PRESETS = ['minimal', 'cinematic', 'highlight', 'lower-third', 'caption'];
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const str = (v, n) => (v === undefined || v === null ? undefined : String(v).slice(0, n));
const fin = v => v !== undefined && v !== null && v !== '' && Number.isFinite(+v);

function planError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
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
    return out;
  }

  normItem(input = {}) {
    const item = this.normRef(input);
    if (input.id) item.id = safeId(String(input.id).slice(0, 40)) || undefined;
    if (Array.isArray(input.removeRanges)) item.removeRanges = input.removeRanges.filter(r => r && fin(r.start) && fin(r.end) && +r.end > +r.start).slice(0, 60).map(r => ({ start: +r.start, end: +r.end, reason: str(r.reason, 120) }));
    if (input.trimPauses !== undefined) item.trimPauses = Boolean(input.trimPauses);
    if (input.transition) item.transition = typeof input.transition === 'string' ? { type: input.transition } : { type: str(input.transition.type, 20), duration: fin(input.transition.duration) ? +input.transition.duration : undefined };
    if (input.framing && typeof input.framing === 'object') item.framing = input.framing;
    if (input.label) item.label = str(input.label, 100);
    if (input.rationale || input.reason) item.rationale = str(input.rationale || input.reason, 400);
    if (Array.isArray(input.broll)) {
      item.broll = input.broll.slice(0, 20).map(b => {
        const br = this.normRef(b);
        if (b.id) br.id = safeId(String(b.id).slice(0, 40)) || undefined;
        if (b.framing && typeof b.framing === 'object') br.framing = b.framing;
        if (b.transition) br.transition = typeof b.transition === 'string' ? { type: b.transition } : { type: str(b.transition.type, 20), duration: fin(b.transition.duration) ? +b.transition.duration : undefined };
        if (b.rationale || b.reason) br.rationale = str(b.rationale || b.reason, 300);
        return br;
      });
    }
    if (input.title) item.title = this.normTitle(typeof input.title === 'string' ? { text: input.title } : input.title);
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
    set('title', str(input.title, 160));
    set('objective', str(input.objective, 1200));
    set('audience', str(input.audience, 600));
    set('rationale', str(input.rationale || input.editorialRationale, 3000));
    set('notes', str(input.notes, 3000));
    if (input.format && typeof input.format === 'object') {
      const f = { ...(prev.format || {}) };
      if (['16:9', '9:16', '1:1'].includes(input.format.aspectRatio)) f.aspectRatio = input.format.aspectRatio;
      if (['720p', '1080p', '4k'].includes(input.format.resolution)) f.resolution = input.format.resolution;
      if ([24, 30, 60].includes(+input.format.fps)) f.fps = +input.format.fps;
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
        e.role = AUDIO_TRACK[a.role] ? a.role : 'music';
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
        mode: ['none', 'transcript', 'custom'].includes(c.mode) ? c.mode : 'none',
        stylePreset: ['caption', 'highlight', 'minimal'].includes(c.stylePreset) ? c.stylePreset : 'caption',
        maxChars: fin(c.maxChars) ? clamp(+c.maxChars, 12, 90) : 42,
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
    const fps = plan.format?.fps || timeline.settings.fps || 30;
    const aspect = plan.format?.aspectRatio || timeline.settings.aspectRatio || '16:9';
    const [aw, ah] = aspect.split(':').map(Number);
    const medias = await this.mediaMap(projectId);
    const errors = [];
    const warnings = [];
    const err = (code, message, where, extra) => errors.push({ code, severity: 'error', where, message, ...extra });
    const warn = (code, message, where, extra) => warnings.push({ code, severity: 'warning', where, message, ...extra });
    const info = (code, message, where, extra) => warnings.push({ code, severity: 'info', where, message, ...extra });
    const T = f => r3(f / fps);
    const F = s => Math.round(s * fps);
    const pid = plan.id;

    const resolve = (ref, where, { needVisual = false, needAudio = false } = {}) => {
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
      if (!fin(start)) start = 0;
      if (!fin(end)) end = fin(ref.duration) && !ref.segmentId ? +start + +ref.duration * (ref.speed || 1) : D;
      start = +start; end = +end;
      if (start < -0.001 || end > D + 0.05) { err('TIMECODE_OUT_OF_RANGE', `Intervalo ${r3(start)}–${r3(end)}s fora da mídia "${media.name}" (duração ${r3(D)}s).`, where, { mediaDuration: D }); return null; }
      end = Math.min(end, D);
      start = Math.max(0, start);
      if (!(end - start >= 0.08)) { err('EMPTY_RANGE', `Intervalo vazio ou invertido em "${media.name}": ${r3(start)}–${r3(end)}s.`, where); return null; }
      return { media, mediaName: media.name, isImage: false, start, end, segment };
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
    let cursor = F(Math.max(0, +startAt || 0));

    if (!Array.isArray(plan.structure) || !plan.structure.some(b => b.items?.length)) {
      err('EMPTY_PLAN', 'O plano não possui estrutura narrativa com segmentos (structure[].items).', 'structure');
    }

    for (const beat of plan.structure || []) {
      const beatStart = cursor;
      for (const item of beat.items || []) {
        const where = `structure.${beat.id}.${item.id}`;
        const src = resolve(item, where, { needVisual: true });
        if (!src) continue;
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
          if (item.trimPauses) {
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
          for (const c of mergeRanges(cuts, 0.02)) {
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
        if (!src.isImage && src.media.width && src.media.height && !item.framing) {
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
            framing: item.framing, transition: pi === 0 ? tr : null,
            label: item.label || src.segment?.transcript?.text?.slice(0, 60) || src.media.displayName || src.mediaName,
            notes: item.rationale || '', hasAudio: Boolean(src.media.audio)
          });
          cursor += durF;
        });
        itemPos.set(item.id, { startF: itemStart, endF: cursor });

        for (const b of item.broll || []) {
          const bw = `${where}.broll.${b.id}`;
          const bs = resolve(b, bw, { needVisual: true });
          if (!bs) continue;
          const bSpeed = clamp(fin(b.speed) ? +b.speed : 1, 0.1, 8);
          const offF = F(Math.max(0, fin(b.at) ? +b.at : fin(b.offset) ? +b.offset : 0));
          const avail = cursor - itemStart - offF;
          if (avail <= 1) { warn('BROLL_OUTSIDE_ITEM', `B-roll começa após o fim do item (at=${b.at}s; o item dura ${T(cursor - itemStart)}s) e foi ignorado.`, bw); continue; }
          let durF = Math.max(1, Math.round((fin(b.duration) ? +b.duration : (bs.end - bs.start) / bSpeed) * fps));
          if (!bs.isImage) durF = Math.min(durF, Math.max(1, Math.floor(((bs.end - bs.start) / bSpeed) * fps)));
          if (durF > avail) { info('BROLL_CLAMPED', `B-roll encurtado para caber no item (${T(durF)}s → ${T(avail)}s).`, bw); durF = avail; }
          broll.push({
            clipId: `${pid}.${b.id}`, mediaName: bs.mediaName, isImage: bs.isImage, startF: itemStart + offF, durF,
            srcIn: bs.isImage ? 0 : bs.start, speed: bs.isImage ? 1 : bSpeed,
            volume: fin(b.volume) ? clamp(+b.volume, 0, 3) : 0, muted: b.muted !== undefined ? b.muted : !(fin(b.volume) && +b.volume > 0),
            framing: b.framing || { fit: 'cover' }, transition: transitionOf(b.transition, bw),
            label: `B-roll · ${bs.media.displayName || bs.mediaName}`, notes: b.rationale || ''
          });
        }
        if (item.title?.text) titles.push({ ...item.title, id: item.title.id || `${item.id}-title`, atItem: item.id, offset: item.title.offset ?? item.title.start ?? 0, start: undefined });
      }
      beatPos.set(beat.id, { startF: beatStart, endF: cursor });
      if (cursor > beatStart) beatsOut.push({ id: beat.id, role: beat.role, title: beat.title || beat.role, start: T(beatStart), end: T(cursor), marker: beat.marker !== false });
    }
    const totalF = cursor;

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
    for (const a of plan.audio || []) {
      const where = `audio.${a.id}`;
      const src = resolve(a, where, { needAudio: true });
      if (!src) continue;
      let f = anchor(a, where);
      if (f === null) continue;
      const speed = clamp(fin(a.speed) ? +a.speed : 1, 0.1, 8);
      let srcIn = src.start;
      let durF = Math.max(1, Math.round((fin(a.duration) ? +a.duration : (src.end - src.start) / speed) * fps));
      durF = Math.min(durF, Math.max(1, Math.floor(((src.end - srcIn) / speed) * fps)));
      if (a.syncPeak) {
        // alinha o pico do efeito sonoro ao ponto de corte
        const rec = mi.loadRecord(projectId, src.mediaName);
        const pk = rec?.audio?.maxPeakTime;
        if (fin(pk) && pk >= srcIn && pk <= src.end) f -= Math.round(((pk - srcIn) / speed) * fps);
        else info('SYNC_PEAK_UNAVAILABLE', `syncPeak ignorado: "${src.mediaName}" não tem pico medido (analise a mídia).`, where);
      }
      if (f < 0) { srcIn += (-f / fps) * speed; durF += f; f = 0; }
      if (a.role === 'music') {
        hasMusic = true;
        if (a.fitToVideo !== false && totalF > 0 && f + durF > totalF) durF = Math.max(1, totalF - f);
      }
      if (durF < 1 || (totalF > 0 && f >= totalF)) { warn('AUDIO_AFTER_END', `O áudio "${a.id}" começa depois do fim do vídeo e foi ignorado.`, where); continue; }
      audioClips.push({
        clipId: `${pid}.${a.id}`, role: a.role, trackId: AUDIO_TRACK[a.role], mediaName: src.mediaName, startF: f, durF, srcIn, speed,
        volume: fin(a.volume) ? clamp(+a.volume, 0, 3) : a.role === 'music' ? 0.3 : 1,
        fadeIn: fin(a.fadeIn) ? +a.fadeIn : a.role === 'music' ? 0.5 : 0,
        fadeOut: fin(a.fadeOut) ? +a.fadeOut : a.role === 'music' ? 1.5 : 0,
        label: `${a.role === 'music' ? 'Música' : a.role === 'sfx' ? 'SFX' : 'Voz'} · ${src.media.displayName || src.mediaName}`, notes: a.rationale || ''
      });
    }

    const compClips = [];
    if (plan.compositions?.length) {
      const { motionService } = require('./motion-service');
      const comps = motionService.listCompositions(projectId);
      for (const c of plan.compositions) {
        const where = `compositions.${c.compositionId}`;
        const comp = comps.find(x => x.id === c.compositionId);
        if (!comp) { err('COMPOSITION_NOT_FOUND', `Composição inexistente: "${c.compositionId}". Crie com motion_create_composition antes de referenciá-la.`, where); continue; }
        const f = anchor(c, where);
        if (f === null) continue;
        compClips.push({ clipId: `${pid}.comp-${comp.id}`.slice(0, 90), compositionId: comp.id, trackId: c.trackId || 'ov1', startF: Math.max(0, f), durF: Math.max(1, F(fin(c.duration) ? +c.duration : comp.duration || 4)), label: comp.name || comp.id, text: comp.text });
      }
    }

    // legendas
    let captions = [];
    const cap = plan.captions || { mode: 'none' };
    if (cap.mode === 'custom') {
      captions = (cap.items || []).filter(i => i.text.trim()).map(i => ({ text: i.text, start: r3((+startAt || 0) + i.start), duration: r3(Math.max(0.25, i.duration)) }));
      if (!captions.length) warn('NO_CAPTIONS', 'captions.mode="custom" sem itens: nenhuma legenda será criada.', 'captions');
    } else if (cap.mode === 'transcript') {
      const { captionService } = require('./caption-service');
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

    const duration = T(totalF) - (r3(+startAt || 0));
    const target = plan.format?.targetDuration;
    if (fin(target) && +target > 0 && totalF > 0) {
      const diff = (duration - target) / target;
      if (Math.abs(diff) > 0.15) warn('DURATION_OFF_TARGET', `Duração estimada ${r3(duration)}s está ${diff > 0 ? 'acima' : 'abaixo'} da meta de ${target}s (${Math.round(Math.abs(diff) * 100)}%).`, 'format.targetDuration');
    }

    return {
      fps, errors, warnings, main, broll, titleClips, audioClips, compClips, captions, markers, hasMusic, totalF, T,
      estimate: {
        duration: r3(duration), targetDuration: fin(target) ? +target : null, fps,
        mainClips: main.length, brollClips: broll.length, audioClips: audioClips.length, titles: titleClips.length, captions: captions.length, compositions: compClips.length, markers: markers.length,
        beats: beatsOut.map(({ marker, ...b }) => b),
        sourcesUsed: [...new Set([...main, ...broll, ...audioClips].map(c => c.mediaName))]
      }
    };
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
    const timeline = timelineEngine.getTimeline(id);
    const prefix = `${plan.id}.`;
    const samePlan = plan.status === 'applied' && plan.appliedPlanRevision === plan.revision;
    if (samePlan && !opts.force && !opts.dryRun) {
      const unchanged = timeline.revision === plan.appliedTimelineRevision;
      return {
        ok: true, alreadyApplied: true, applied: false, planId: plan.id, planRevision: plan.revision,
        timelineRevision: timeline.revision, appliedTimelineRevision: plan.appliedTimelineRevision,
        note: unchanged
          ? 'Esta revisão do plano já está aplicada e a timeline não mudou desde então; nada a fazer.'
          : 'Esta revisão do plano já foi aplicada e a timeline recebeu ajustes depois. Nada foi alterado para não descartar esses ajustes. Para reconstruir a partir do plano, atualize o plano ou use force=true.'
      };
    }

    const c = await this.compile(id, plan, { startAt: opts.startAt });
    if (c.errors.length) {
      throw planError(`O plano tem ${c.errors.length} erro(s) e não pode ser aplicado: ${c.errors.slice(0, 3).map(e => e.message).join(' | ')}. Use creative_plan_validate para o relatório completo.`, 'PLAN_INVALID', { errors: c.errors });
    }

    const ops = [];
    const fmt = plan.format || {};
    if ((fmt.aspectRatio && fmt.aspectRatio !== timeline.settings.aspectRatio) || (fmt.resolution && fmt.resolution !== timeline.settings.resolution) || (fmt.fps && fmt.fps !== timeline.settings.fps)) {
      ops.push({ type: 'setSettings', aspectRatio: fmt.aspectRatio, resolution: fmt.resolution, fps: fmt.fps });
    }
    const notes = [];
    if (opts.clearTimeline) {
      for (const tr of timeline.tracks) if (timeline.clips.some(cl => cl.trackId === tr.id)) ops.push({ type: 'clearTrack', trackId: tr.id });
      for (const m of timeline.markers) ops.push({ type: 'removeMarker', markerId: m.id });
    } else {
      const old = timeline.clips.filter(cl => String(cl.id).startsWith(prefix)).map(cl => cl.id);
      if (old.length) ops.push({ type: 'deleteClips', clipIds: old });
      for (const m of timeline.markers) if (String(m.id).startsWith(prefix)) ops.push({ type: 'removeMarker', markerId: m.id });
      const foreign = timeline.clips.filter(cl => !String(cl.id).startsWith(prefix) && ['v1'].includes(cl.trackId));
      if (foreign.length && c.main.length) notes.push(`A faixa principal já tem ${foreign.length} clipe(s) que não pertencem a este plano; eles foram mantidos e podem se sobrepor ao plano. Use clearTimeline=true para montar do zero.`);
    }

    const { T } = c;
    const span = cl => ({ start: T(cl.startF), duration: r3(T(cl.startF + cl.durF) - T(cl.startF)) });
    const transform = fr => {
      if (!fr) return undefined;
      const t = {};
      for (const k of ['fit', 'scale', 'x', 'y', 'rotation', 'opacity', 'cropTop', 'cropBottom', 'cropLeft', 'cropRight']) if (fr[k] !== undefined) t[k] = fr[k];
      return Object.keys(t).length ? t : undefined;
    };
    const addVisual = (cl, trackId) => {
      ops.push({
        type: 'addMedia', clipId: cl.clipId, mediaName: cl.mediaName, trackId, ...span(cl), inPoint: r3(cl.srcIn), speed: cl.speed,
        audio: { volume: cl.volume, muted: Boolean(cl.muted), fadeIn: cl.fadeIn, fadeOut: cl.fadeOut },
        transform: transform(cl.framing), label: cl.label, notes: cl.notes
      });
    };
    for (const cl of c.main) addVisual(cl, 'v1');
    for (const cl of c.main) if (cl.transition) ops.push({ type: 'addTransition', clipId: cl.clipId, transitionType: cl.transition.type, duration: cl.transition.duration });
    for (const cl of c.broll) {
      addVisual(cl, 'v2');
      if (cl.transition) ops.push({ type: 'addTransition', clipId: cl.clipId, transitionType: cl.transition.type, duration: cl.transition.duration });
    }
    for (const a of c.audioClips) {
      ops.push({ type: 'addMedia', clipId: a.clipId, mediaName: a.mediaName, trackId: a.trackId, ...span(a), inPoint: r3(a.srcIn), speed: a.speed, audio: { volume: a.volume, fadeIn: a.fadeIn, fadeOut: a.fadeOut }, label: a.label, notes: a.notes });
    }
    if (c.compClips.length && !opts.dryRun) {
      const { motionService } = require('./motion-service');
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
    for (const t of c.titleClips) ops.push({ type: 'addText', clipId: t.clipId, text: t.text, preset: t.preset, ...span(t), style: t.style, transform: t.transform, animation: t.animation });
    if (c.captions.length) {
      const cap = plan.captions || {};
      ops.push({ type: 'addCaptions', trackId: 'cap1', replaceExisting: Boolean(opts.clearTimeline), stylePreset: cap.stylePreset || 'caption', style: cap.style, transform: cap.transform, captions: c.captions });
    }
    for (const m of c.markers) ops.push({ type: 'addMarker', ...m });
    const duck = plan.ducking;
    if (duck ? duck.enabled !== false : c.hasMusic) ops.push({ type: 'configureDucking', enabled: true, reductionDb: duck?.reductionDb ?? -15 });

    if (opts.dryRun) {
      return { ok: true, dryRun: true, planId: plan.id, planRevision: plan.revision, operationCount: ops.length, estimate: c.estimate, warnings: c.warnings, notes, operations: ops };
    }

    const result = timelineEngine.applyOperations(id, ops, {
      expectedRevision: opts.expectedRevision,
      summary: `Plano "${plan.title}" (rev. ${plan.revision}) aplicado: ${c.main.length} clipe(s), ${c.broll.length} B-roll, ${c.titleClips.length} título(s), ${c.captions.length} legenda(s)`,
      client, transport: opts.transport, tool: 'creative_plan_apply'
    });

    plan.status = 'applied';
    plan.appliedAt = new Date().toISOString();
    plan.appliedPlanRevision = plan.revision;
    plan.appliedTimelineRevision = result.revision;
    plan.snapshotRevision = result.previousRevision;
    plan.history = [...(plan.history || []), { revision: plan.revision, at: plan.appliedAt, by: client, summary: `Aplicado na timeline (${result.previousRevision} → ${result.revision})` }].slice(-60);
    this.save(plan);
    productionService.startRound(id, { planId: plan.id, planRevision: plan.revision, timelineRevision: result.revision, snapshotRevision: result.previousRevision, client, maxReviewCycles: plan.review?.maxCycles });

    return {
      ok: true, applied: true, planId: plan.id, planRevision: plan.revision,
      previousRevision: result.previousRevision, revision: result.revision,
      snapshot: { revision: result.previousRevision, restoreWith: 'timeline_restore_revision' },
      operationsApplied: result.operationsApplied, duration: result.duration,
      created: { mainClips: c.main.length, brollClips: c.broll.length, audioClips: c.audioClips.length, titles: c.titleClips.length, captions: c.captions.length, compositions: c.compClips.length, markers: c.markers.length },
      clipIdPrefix: prefix, beats: c.estimate.beats, warnings: c.warnings, notes,
      next: 'Revise: qa_analyze_project, render_frame em pontos-chave e render_preview (range para trechos curtos). Ajustes finos: timeline_apply_operations.'
    };
  }
}

const creativePlanService = new CreativePlanService();

module.exports = { creativePlanService, CreativePlanService, BEAT_ROLES, RevisionConflictError };
