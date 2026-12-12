'use strict';

/**
 * Estado da produção conduzida por agentes MCP externos.
 *
 * Guarda, por projeto, o que um agente precisa para retomar o trabalho depois de uma interrupção
 * e o que a interface mostra em "Produção por Agente": operações MCP recebidas, ciclos de revisão,
 * plano aplicado e arquivos exportados. Nada aqui decide o que editar — apenas registra e resume.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, safeId } = require('../storage');

const DEFAULT_MAX_REVIEW_CYCLES = 2;
const ACTIVITY_MAX_BYTES = 600 * 1024;
const STALE_RENDER_MS = 90 * 1000;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

class ProductionService {
  dir(projectId) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const d = path.join(storage.projectPaths(id).base, 'production');
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  statePath(projectId) { return path.join(this.dir(projectId), 'state.json'); }
  activityPath(projectId) { return path.join(this.dir(projectId), 'activity.jsonl'); }

  loadState(projectId) {
    const st = readJson(this.statePath(projectId), null) || {};
    return {
      maxReviewCycles: Number.isInteger(st.maxReviewCycles) ? st.maxReviewCycles : DEFAULT_MAX_REVIEW_CYCLES,
      round: st.round || 1,
      reviews: Array.isArray(st.reviews) ? st.reviews : [],
      activePlanId: st.activePlanId || null,
      lastApply: st.lastApply || null,
      updatedAt: st.updatedAt || null
    };
  }

  saveState(projectId, state) {
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.statePath(projectId), state);
    return state;
  }

  /* ------------------------------------------------------------ atividade MCP */

  /** Registra uma chamada MCP recebida (uma linha JSON por operação). */
  logActivity(projectId, entry) {
    try {
      const file = this.activityPath(projectId);
      try {
        if (fs.statSync(file).size > ACTIVITY_MAX_BYTES) {
          const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
          fs.writeFileSync(file, `${lines.slice(-600).join('\n')}\n`, 'utf8');
        }
      } catch {}
      fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
    } catch {}
  }

  readActivity(projectId, { limit = 60, writesOnly = false } = {}) {
    let lines = [];
    try { lines = fs.readFileSync(this.activityPath(projectId), 'utf8').trim().split('\n'); } catch { return []; }
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        const e = JSON.parse(lines[i]);
        if (writesOnly && e.readOnly) continue;
        out.push(e);
      } catch {}
    }
    return out;
  }

  /* ------------------------------------------------------------ ciclos de revisão */

  /** Nova rodada de produção (um plano foi aplicado): os ciclos de revisão recomeçam. */
  startRound(projectId, info = {}) {
    const st = this.loadState(projectId);
    if (st.reviews.some(r => r.round === st.round)) st.round += 1;
    st.activePlanId = info.planId || st.activePlanId;
    st.lastApply = { at: new Date().toISOString(), ...info };
    if (Number.isInteger(info.maxReviewCycles) && info.maxReviewCycles >= 0) st.maxReviewCycles = Math.min(10, info.maxReviewCycles);
    return this.saveState(projectId, st);
  }

  /** Registra passagens aplicadas (B montagem, C visual, D áudio) para retomada. */
  recordPasses(projectId, info = {}) {
    const st = this.loadState(projectId);
    st.passes = st.passes || {};
    for (const x of info.passes || []) st.passes[x] = { at: new Date().toISOString(), planId: info.planId, planRevision: info.planRevision, timelineRevision: info.timelineRevision, client: info.client };
    st.activePlanId = info.planId || st.activePlanId;
    st.lastApply = { at: new Date().toISOString(), ...info };
    return this.saveState(projectId, st);
  }

  /** Marca o momento em que a evidência de revisão foi consultada (Passagem E). */
  recordEvidence(projectId, info = {}) {
    const st = this.loadState(projectId);
    st.lastEvidence = { at: new Date().toISOString(), ...info };
    return this.saveState(projectId, st);
  }

  setMaxReviewCycles(projectId, n) {
    const st = this.loadState(projectId);
    if (Number.isInteger(+n) && +n >= 0) st.maxReviewCycles = Math.min(10, +n);
    return this.saveState(projectId, st);
  }

  reviewSummary(projectId, st = this.loadState(projectId)) {
    const used = st.reviews.filter(r => r.round === st.round).length;
    return {
      round: st.round,
      cyclesUsed: used,
      maxCycles: st.maxReviewCycles,
      remaining: Math.max(0, st.maxReviewCycles - used),
      limitReached: used >= st.maxReviewCycles
    };
  }

  /** Verifica se um novo ciclo de revisão é permitido nesta rodada; lança 409 REVIEW_CYCLE_LIMIT_REACHED quando esgotado. */
  assertReviewAllowed(projectId, { maxCycles, maxReviewCycles } = {}) {
    const st = this.loadState(projectId);
    const mc = maxCycles !== undefined ? maxCycles : maxReviewCycles;
    if (mc !== undefined && mc !== null && mc !== '' && Number.isInteger(+mc) && +mc >= 0) {
      st.maxReviewCycles = Math.max(0, Math.min(10, +mc));
      this.saveState(projectId, st);
    }
    const used = st.reviews.filter(r => r.round === st.round).length;
    if (used >= st.maxReviewCycles) {
      const err = new Error(`Limite de ciclos de revisão atingido (${used}/${st.maxReviewCycles}) nesta rodada (REVIEW_CYCLE_LIMIT_REACHED). Exporte o vídeo final (render_export + qa_analyze_export com reviewCycle: false), aplique um novo plano criativo (creative_plan_apply) ou aumente explicitamente maxReviewCycles.`);
      err.code = 'REVIEW_CYCLE_LIMIT_REACHED';
      err.statusCode = 409;
      err.review = { round: st.round, cyclesUsed: used, maxCycles: st.maxReviewCycles, remaining: 0, limitReached: true };
      throw err;
    }
    return this.reviewSummary(projectId, st);
  }

  /** Registra um ciclo de revisão (análise técnica da timeline ou de um arquivo renderizado). */
  recordReview(projectId, arg2 = {}, opts = {}) {
    const isWrapped = arg2 && typeof arg2 === 'object' && ('report' in arg2 || ('kind' in arg2 && !('issues' in arg2)));
    const report = (isWrapped ? arg2.report : arg2) || {};
    const kind = (isWrapped ? arg2.kind : opts.kind) || (report.exportKind === 'preview' ? 'preview' : report.kind) || 'timeline';
    const client = (isWrapped ? arg2.client : opts.client) || 'mcp-client';
    const maxCycles = isWrapped ? (arg2.maxCycles ?? arg2.maxReviewCycles) : (opts.maxCycles ?? opts.maxReviewCycles);
    const enforce = isWrapped ? arg2.enforce : opts.enforce;

    if (enforce !== false) {
      this.assertReviewAllowed(projectId, { maxCycles });
    }
    const st = this.loadState(projectId);
    if (maxCycles !== undefined && maxCycles !== null && maxCycles !== '' && Number.isInteger(+maxCycles) && +maxCycles >= 0) {
      st.maxReviewCycles = Math.max(0, Math.min(10, +maxCycles));
    }
    const issues = report.issues || [];
    const count = sev => issues.filter(i => i.severity === sev).length;
    st.reviews.push({
      round: st.round,
      cycle: st.reviews.filter(r => r.round === st.round).length + 1,
      at: new Date().toISOString(),
      kind,
      client: client || 'mcp-client',
      revision: report.revision || report.timelineQa?.revision || null,
      exportFileName: report.exportFileName || null,
      passed: Boolean(report.passed),
      errors: count('error'),
      warnings: count('warning'),
      infos: count('info'),
      codes: [...new Set(issues.map(i => i.code))].slice(0, 30)
    });
    st.reviews = st.reviews.slice(-40);
    this.saveState(projectId, st);
    const sum = this.reviewSummary(projectId, st);
    return {
      ...sum,
      cycle: sum.cyclesUsed,
      guidance: sum.limitReached
        ? `Limite de ${sum.maxCycles} ciclo(s) de revisão atingido nesta rodada. Corrija apenas erros bloqueantes restantes e exporte; para continuar revisando, informe maxReviewCycles maior.`
        : `Ciclo ${sum.cyclesUsed} de ${sum.maxCycles}. Corrija os problemas listados em lote (timeline_apply_operations) e revise novamente se necessário.`
    };
  }

  /* ------------------------------------------------------------ status / recuperação */

  listExports(projectId) {
    const dir = storage.projectPaths(projectId).exports;
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => /\.mp4$/i.test(f)); } catch {}
    return files.map(f => {
      const st = fs.statSync(path.join(dir, f));
      return { fileName: f, path: path.join(dir, f), bytes: st.size, modifiedAt: new Date(st.mtimeMs).toISOString(), kind: /-preview-/.test(f) ? 'preview' : 'export' };
    }).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  /**
   * Resumo único para um agente retomar o trabalho: análise, planos, timeline, renders,
   * revisões e arquivos exportados — sempre a partir dos dados persistidos.
   */
  async status(projectId, { activityLimit = 25 } = {}) {
    const id = safeId(projectId);
    const project = storage.getProject(id);
    if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);
    const { mediaIntelligenceService } = require('../vision/media-intelligence-service');
    const { creativePlanService } = require('../direction/creative-plan-service');
    const { timelineEngine } = require('../timeline/timeline-engine');
    const { renderService } = require('../export/render-service');
    const { qaService } = require('../review/qa-service');

    const st = this.loadState(id);
    const overview = await mediaIntelligenceService.overview(id);
    const plans = creativePlanService.list(id);
    const timeline = timelineEngine.getTimeline(id);
    const now = Date.now();
    const jobs = renderService.listJobs(id).slice(0, 12).map(j => {
      const item = { id: j.id, kind: j.kind, status: j.status, progress: j.progress, step: j.step, revision: j.revision, range: j.range || null, resolution: j.resolution, outputName: j.outputName, createdAt: j.createdAt, completedAt: j.completedAt, error: j.error };
      if (['running', 'queued'].includes(j.status) && now - Date.parse(j.updatedAt || j.createdAt) > STALE_RENDER_MS) {
        item.status = 'interrupted';
        item.note = 'O processo que renderizava foi encerrado. Solicite o render novamente (render_preview/render_export).';
      }
      return item;
    });
    const exportsList = this.listExports(id);
    const finalExports = exportsList.filter(e => e.kind === 'export');
    const lastExportJob = jobs.find(j => j.kind === 'export' && j.status === 'completed');
    let lastReport = null;
    try {
      const file = qaService.getReportFilePath(id);
      if (fs.existsSync(file)) {
        const r = readJson(file, null);
        if (r) lastReport = { kind: r.kind, analyzedAt: r.analyzedAt, passed: r.passed, revision: r.revision || r.timelineQa?.revision, exportFileName: r.exportFileName || null, errors: (r.issues || []).filter(i => i.severity === 'error').length, warnings: (r.issues || []).filter(i => i.severity === 'warning').length };
      }
    } catch {}

    const activePlan = plans.find(p => p.id === st.activePlanId) || plans.find(p => p.status === 'applied') || plans.find(p => p.valid === true) || plans[0] || null;
    const review = this.reviewSummary(id, st);
    const planCurrent = activePlan && activePlan.status === 'applied';
    const exportCurrent = Boolean(lastExportJob && lastExportJob.revision === timeline.revision);

    let phase;
    let next;
    if (!overview.mediaCount) { phase = 'empty'; next = 'Comece com um roteiro: voice_models status → voice_narration generate → insert → align; ou importe gravações com media_import. Nenhuma gravação própria é obrigatória.'; }
    else if (overview.status === 'running') { phase = 'analyzing'; next = 'Acompanhe com media_get_analysis_status até concluir.'; }
    // análise e plano preparam a montagem; com a timeline já montada a etapa é a da timeline (a análise que falta vai como aviso)
    else if (overview.status !== 'ready' && !timeline.clips.length) { phase = 'needs_analysis'; next = 'Chame media_analyze_project (o que já foi analisado é reaproveitado).'; }
    // plano é um dos caminhos, não uma etapa obrigatória: quem montou direto (speech_edit, timeline, highlight_clips)
    // segue para revisão e export. Antes o painel ficava em "Aguardando plano" e o agente era mandado criar um.
    else if (!plans.length && !timeline.clips.length) { phase = 'needs_plan'; next = 'Monte a timeline: direto (timeline_add_media, speech_edit, highlight_clips) ou por um plano (media_list_segments / media_get_storyboard → creative_plan_create).'; }
    else if (!planCurrent && !timeline.clips.length) { phase = 'needs_apply'; next = `Valide e aplique o plano: creative_plan_validate → creative_plan_apply (planId ${activePlan.id}).`; }
    else if (!timeline.clips.length) { phase = 'needs_apply'; next = 'A timeline está vazia. Aplique o plano com creative_plan_apply.'; }
    else if (activePlan && activePlan.status === 'partial') {
      const pend = Object.entries(activePlan.appliedPasses || {}).filter(([, v]) => !v?.current).map(([k]) => k);
      phase = 'needs_pass'; next = `Aplique as passagens pendentes do plano ${activePlan.id}: creative_plan_apply com passes=${JSON.stringify(pend)}.`;
    }
    else if (jobs.some(j => j.status === 'running' || j.status === 'queued')) { phase = 'rendering'; next = 'Acompanhe com render_get_status.'; }
    else if (exportCurrent) { phase = 'exported'; next = 'Vídeo final exportado para a revisão atual da timeline. Opcional: qa_analyze_export para o relatório final.'; }
    else if (!review.cyclesUsed) { phase = 'needs_review'; next = 'Revise: qa_analyze_project, render_frame em pontos-chave e render_preview (use range para trechos curtos).'; }
    else { phase = 'needs_export'; next = review.limitReached ? 'Limite de revisões atingido: exporte com render_export.' : 'Corrija os problemas pendentes ou exporte com render_export.'; }

    if (overview.mediaCount && overview.status !== 'ready' && overview.status !== 'running' && timeline.clips.length) next += ' A mídia ainda não foi analisada: media_analyze_project antes de decidir cortes pelo conteúdo.';

    return {
      projectId: id,
      project: { title: project.title, format: project.format, stage: project.stage, targetDurationSeconds: project.targetDurationSeconds || null },
      phase,
      nextSuggestedStep: next,
      editBrief: (() => { try { const b = require('../direction/edit-genres').editBrief.get(id); return b.explicit ? { genre: b.genre, level: b.level, approach: b.approach || null } : { declared: false, hint: 'Antes de editar: edit_brief action=suggest (request = pedido do usuário) → set. Define a régua de retenção, o som e o caminho de ferramentas pelo tipo de vídeo e pela profundidade.' }; } catch { return undefined; } })(),
      analysis: { status: overview.status, mediaCount: overview.mediaCount, analyzedCount: overview.analyzedCount, totalSegments: overview.totalSegments, taggedSegments: overview.taggedSegments, whisperAvailable: overview.whisperAvailable, job: overview.job ? { id: overview.job.id, status: overview.job.status, progress: overview.job.progress, step: overview.job.step, resumable: overview.job.resumable || undefined } : null },
      plans: plans.map(p => ({ ...p, active: p.id === activePlan?.id })),
      timeline: { revision: timeline.revision, duration: timeline.duration, clipCount: timeline.clips.length, markerCount: timeline.markers.length, updatedAt: timeline.updatedAt, updatedBy: timeline.updatedBy, lastSummary: timeline.lastSummary, settings: { aspectRatio: timeline.settings.aspectRatio, resolution: timeline.settings.resolution, fps: timeline.settings.fps } },
      lastApply: st.lastApply,
      passes: (() => {
        const ap = activePlan?.appliedPasses || {};
        const done = k => Boolean(ap[k]?.current);
        return [
          { id: 'A', name: 'analysis', label: 'Análise', done: overview.status === 'ready' },
          { id: 'B', name: 'assembly', label: 'Montagem', done: done('assembly'), at: ap.assembly?.at || null },
          { id: 'C', name: 'visual', label: 'Visual', done: done('visual'), at: ap.visual?.at || null },
          { id: 'D', name: 'audio', label: 'Áudio', done: done('audio'), at: ap.audio?.at || null },
          { id: 'E', name: 'review', label: 'Revisão', done: review.cyclesUsed > 0 || Boolean(st.lastEvidence && st.lastEvidence.revision === timeline.revision), at: st.lastEvidence?.at || null }
        ];
      })(),
      review: { ...review, history: st.reviews.filter(r => r.round === st.round), lastReport },
      renders: jobs,
      exports: exportsList.slice(0, 8),
      finalVideo: finalExports[0] ? { ...finalExports[0], matchesCurrentTimeline: exportCurrent, downloadUrl: lastExportJob && lastExportJob.outputName === finalExports[0].fileName ? `/api/outputs/file?job=${encodeURIComponent(lastExportJob.id)}` : null } : null,
      recentActivity: this.readActivity(id, { limit: activityLimit })
    };
  }
}

const productionService = new ProductionService();

module.exports = { productionService, ProductionService, DEFAULT_MAX_REVIEW_CYCLES };
