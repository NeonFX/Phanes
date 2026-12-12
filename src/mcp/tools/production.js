'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { storage, renderService, qaService, mediaIntelligenceService: mi, creativePlanService, productionService, timelineEngine } = require('../../core');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const { correctWithCaptions } = require('../../core/speech/transcript-correction-service');
const image = (buffer, mimeType = 'image/jpeg') => ({ data: Buffer.isBuffer(buffer) ? buffer.toString('base64') : buffer, mimeType });
const SEV = { error: 0, warning: 1, info: 2 };

function filterSeverity(report, severity) {
  if (!SEV[severity] && severity !== 'error') return report;
  const max = SEV[severity];
  const all = report.issues || [];
  return { ...report, issues: all.filter(i => (SEV[i.severity] ?? 2) <= max), omittedIssues: all.filter(i => (SEV[i.severity] ?? 2) > max).length };
}

async function mediaNameOf(projectId, nameOrDisplay) {
  if (!nameOrDisplay) throw new Error('Informe "mediaName" (veja media_list).');
  return (await mi.resolveMedia(projectId, nameOrDisplay)).name;
}

async function waitRender(completionPromise, job, args) {
  if (args.waitForCompletion) return { job: await completionPromise, finished: true };
  const seconds = clamp(Number(args.waitSeconds) || 0, 0, 600);
  if (!seconds) { completionPromise.catch(() => {}); return { job, finished: false }; }
  let timer;
  const done = await Promise.race([
    completionPromise.then(j => ({ j }), err => ({ err })),
    new Promise(res => { timer = setTimeout(() => res(null), seconds * 1000); })
  ]);
  clearTimeout(timer);
  if (done?.err) throw done.err;
  return done ? { job: done.j, finished: true } : { job: renderService.getJob(job.id) || job, finished: false };
}

function renderResult({ job, finished }) {
  const out = { ok: true, finished, job: { id: job.id, kind: job.kind, status: job.status, progress: job.progress, step: job.step, sequence: job.sequence, revision: job.revision, range: job.range, resolution: job.resolution, width: job.width, height: job.height, fps: job.fps, outputName: job.outputName, outputPath: job.outputPath, outputBytes: job.outputBytes, outputDuration: job.outputDuration, encoder: job.encoder, renderSeconds: job.renderSeconds, error: job.error } };
  if (finished && job.status === 'completed') {
    out.downloadUrl = `/api/outputs/file?job=${encodeURIComponent(job.id)}`;
    out.next = 'Inspecione o arquivo com qa_analyze_export (jobId).';
  } else {
    out.statusTool = 'render_get_status';
    if (!finished) out.next = 'Ainda renderizando: acompanhe com render_get_status (jobId); qa_analyze_export só depois de concluir. (waitSeconds na chamada do render espera aqui mesmo.)';
  }
  return out;
}

/** Retorna undefined quando a tool não pertence a este módulo. */
async function executeProductionTool(toolName, args = {}, { clientName, transport, scopes } = {}) {
  const pid = args.projectId;

  switch (toolName) {
    /* ---------------------------------------------------------- inteligência de mídia */
    case 'media_analyze_project':
    case 'media_transcribe': {
      const opts = { ...args, client: clientName };
      if (toolName === 'media_transcribe') {
        if (!mi.whisperAvailable()) return { ok: false, available: false, reason: 'Faster-Whisper não está pronto neste computador. Peça à pessoa para abrir Configurações › Sistema no Phanes e usar Reparar no Faster-Whisper. Nenhum texto foi gerado.' };
        opts.transcribe = true;
        opts.mediaNames = args.mediaName ? [args.mediaName] : args.mediaNames;
      }
      const { job, reused } = await mi.startAnalysis(pid, opts);
      const wait = clamp(args.waitSeconds === undefined ? 20 : Number(args.waitSeconds) || 0, 0, 120);
      if (job.status === 'running' && wait) await mi.waitJob(job.id, wait);
      const current = mi.getJob(pid, job.id) || job;
      const out = { ok: true, reusedRunningJob: reused, job: current };
      if (current.status === 'completed') {
        const ov = await mi.overview(pid);
        out.analysis = { status: ov.status, mediaCount: ov.mediaCount, analyzedCount: ov.analyzedCount, totalSegments: ov.totalSegments, whisperAvailable: ov.whisperAvailable };
        out.next = 'Consulte media_list_segments, media_get_storyboard e media_get_transcript_range para conhecer o material.';
      } else if (current.status === 'running') {
        out.next = 'Análise em andamento. Acompanhe com media_get_analysis_status (waitSeconds para aguardar).';
      }
      return out;
    }

    case 'media_get_analysis_status': {
      const wait = clamp(Number(args.waitSeconds) || 0, 0, 120);
      const job = mi.getJob(pid, args.jobId || null);
      if (wait && job?.status === 'running') await mi.waitJob(job.id, wait);
      const ov = await mi.overview(pid);
      if (args.jobId) ov.job = mi.getJob(pid, args.jobId);
      return ov;
    }

    case 'media_cancel_analysis':
      return mi.cancelAnalysis(pid, args.jobId || null);

    case 'media_search_segments': // nome antigo: mesma consulta do índice novo
    case 'media_list_segments': {
      const filter = { ...args };
      if (args.mediaName) filter.mediaName = await mediaNameOf(pid, args.mediaName);
      const res = mi.listSegments(pid, filter);
      if (!res.total) {
        const ov = await mi.overview(pid);
        if (ov.status !== 'ready') res.note = `Análise do projeto: ${ov.status} (${ov.analyzedCount}/${ov.mediaCount} mídias). Execute media_analyze_project para gerar os segmentos.`;
      }
      // evidência visual dos resultados: um quadro por segmento (o do meio), numerado na ordem da lista
      if (args.evidence && res.segments.length) {
        const cells = [];
        const { mediaService: ms } = require('../../core/media/media-service');
        for (const [i, s] of res.segments.entries()) {
          if (cells.length >= 24) break;
          // só trechos com imagem: segmento de mídia só de áudio viraria um quadro vazio na folha
          if (s.kind === 'audio' || s.kind === 'pause' || ms.lookupMediaSync(pid, s.media || s.mediaName)?.video === false) continue;
          const t = Math.round(((s.start + s.end) / 2) * 1000) / 1000;
          let file = null;
          try { file = (await mi.extractFrame(pid, s.media || s.mediaName, t, 480)).file; } catch {}
          const tc = `${Math.floor(s.start / 60)}:${(s.start % 60).toFixed(1).padStart(4, '0')}`;
          cells.push({ file, label: `#${i + 1}  ${tc}  ${String(s.media || s.mediaName).replace(/^(m|seg)-[a-f0-9]{12}_/i, '').slice(0, 22)}` });
        }
        if (cells.length) try {
          const sheet = await mi.sheetFromFiles(cells, 9 / 16);
          res.evidence = { columns: sheet.columns, rows: sheet.rows, note: 'Imagem anexa: #n = n-ésimo segmento desta página (trechos só de áudio não entram na folha).' };
          res._images = [image(sheet.buffer, sheet.mime)];
        } catch (err) { res.evidenceError = String(err.message || err).slice(0, 200); }
      }
      return res;
    }

    case 'media_get_segment': {
      const seg = mi.getSegment(pid, args.segmentId, { words: Boolean(args.words) });
      if (args.includeFrames && seg.frames?.length) {
        const images = [];
        for (const f of seg.frames.slice(0, 4)) {
          try { images.push(image(fs.readFileSync((await mi.extractFrame(pid, seg.mediaName, f.time, 480)).file))); } catch {}
        }
        if (images.length) seg._images = images;
      }
      return seg;
    }

    case 'media_get_storyboard': {
      const name = await mediaNameOf(pid, args.mediaName || args.mediaId);
      const res = await mi.storyboard(pid, name, { ...args, maxFrames: args.maxFrames || args.count });
      const { sheet, ...rest } = res;
      if (sheet) {
        rest.sheet = { width: sheet.width, height: sheet.height, columns: sheet.columns, rows: sheet.rows, note: 'Imagem anexa: quadros numerados (#n) na ordem de "frames".' };
        rest._images = [image(sheet.buffer, sheet.mime)];
      }
      return rest;
    }

    case 'media_get_frame': {
      const name = await mediaNameOf(pid, args.mediaName);
      const fr = await mi.extractFrame(pid, name, Number(args.time) || 0, clamp(Number(args.width) || 640, 160, 1920));
      return { ok: true, projectId: pid, mediaName: name, time: fr.time, width: fr.width, path: fr.file, url: mi.frameUrl(pid, name, fr.time, fr.width), _images: [image(fs.readFileSync(fr.file))] };
    }

    case 'media_get_transcript_range':
      return mi.transcriptRange(pid, await mediaNameOf(pid, args.mediaName), args);

    case 'media_search_transcript':
      return mi.searchTranscript(pid, args.query, { ...args, mediaName: args.mediaName ? await mediaNameOf(pid, args.mediaName) : null });

    case 'media_get_audio_events':
      return mi.audioEvents(pid, await mediaNameOf(pid, args.mediaName), args);

    case 'media_get_visual_events':
      return mi.visualEvents(pid, await mediaNameOf(pid, args.mediaName), args);

    case 'media_correct_transcript': {
      const name = await mediaNameOf(pid, args.mediaName);
      const out = correctWithCaptions(pid, name, args.corrections, { ...args, client: clientName, transport });
      return out;
    }

    case 'media_tag_segments': {
      const res = await mi.annotate(pid, args.segments || args.items, clientName);
      storage.recordAudit({ client: clientName, transport, tool: toolName, projectId: pid, summary: `${res.updated} segmento(s) anotado(s) pelo agente` });
      return res;
    }

    /* ---------------------------------------------------------- planejamento criativo */
    case 'creative_plan_create': {
      const res = creativePlanService.create(pid, args, clientName);
      return { ...res, next: 'Valide com creative_plan_validate antes de aplicar.' };
    }

    case 'creative_plan_get':
      if (!args.planId) return { projectId: pid, plans: creativePlanService.list(pid) };
      return creativePlanService.get(pid, args.planId);

    case 'creative_plan_update': {
      const { plan, changes } = creativePlanService.update(pid, args.planId, args, clientName);
      return { ok: true, planId: plan.id, revision: plan.revision, status: plan.status, changes, summary: creativePlanService.summary(plan), next: 'Valide novamente com creative_plan_validate.' };
    }

    case 'creative_plan_validate':
      return creativePlanService.validate(pid, args.planId, clientName);

    case 'creative_plan_apply':
      return creativePlanService.apply(pid, args.planId, { ...args, transport }, clientName);

    /* ---------------------------------------------------------- produção */
    case 'production_get_status': {
      if (args.maxReviewCycles !== undefined) productionService.setMaxReviewCycles(pid, args.maxReviewCycles);
      return productionService.status(pid, { activityLimit: clamp(Number(args.activityLimit) || 25, 0, 200) });
    }

    /* ---------------------------------------------------------- render e revisão */
    case 'render_frame': {
      const format = args.format === 'png' ? 'png' : 'jpeg';
      const dir = path.join(storage.projectPaths(pid).analysis, 'frames');
      fs.mkdirSync(dir, { recursive: true });
      const times = Array.isArray(args.times) && args.times.length ? args.times.slice(0, 12).map(Number).filter(Number.isFinite) : null;
      if (times) {
        const cells = [];
        let ratio = 9 / 16;
        for (const t of times) {
          const still = await renderService.renderStill(pid, t, { width: 480, format: 'jpeg' });
          ratio = still.height / still.width;
          cells.push({ buffer: still.buffer, label: `${still.time.toFixed(2)}s` });
        }
        const sheet = await mi.sheetFromFiles(cells, ratio);
        return { ok: true, projectId: pid, times, frameCount: cells.length, sheet: { width: sheet.width, height: sheet.height, columns: sheet.columns, rows: sheet.rows }, _images: [image(sheet.buffer, sheet.mime)] };
      }
      const time = Number(args.time) || 0;
      const still = await renderService.renderStill(pid, time, { width: Number(args.width) || 960, format });
      const file = path.join(dir, `frame-${String(Math.round(time * 1000)).padStart(7, '0')}.${format === 'png' ? 'png' : 'jpg'}`);
      fs.writeFileSync(file, still.buffer);
      return { ok: true, path: file, mime: still.mime, time: still.time, width: still.width, height: still.height, bytes: still.buffer.length, url: `/api/projects/${pid}/frame?t=${time}&w=${Number(args.width) || 960}`, _images: [image(still.buffer, still.mime)] };
    }

    case 'render_preview':
    case 'render_export': {
      const preview = toolName === 'render_preview';
      // start/end soltos são o palpite natural de quem acabou de usar a timeline: valem como range (antes eram
      // ignorados e o preview "de um trecho" renderizava o vídeo inteiro)
      const { start: rs, end: re, ...renderArgs } = args;
      if (!renderArgs.range && Number.isFinite(+rs) && Number.isFinite(+re) && rs != null && re != null && +re > +rs) renderArgs.range = { start: +rs, end: +re };
      const { job, completionPromise } = renderService.enqueueRenderJob(pid, {
        ...renderArgs,
        mode: preview ? 'preview' : 'export',
        resolution: preview ? '720p' : args.resolution || undefined,
        client: clientName
      });
      const out = renderResult(await waitRender(completionPromise, job, args));
      // aviso (não bloqueia): peça sem SFX/trilha ou inserts mudos chegam ao agente junto com o job
      if (!preview) { try { const a = require('../../core/audio/sound-design-service').soundDesignService.audit(pid); if (a.verdict !== 'ready') out.soundReadiness = { verdict: a.verdict, mode: a.mode, issues: a.issues.filter(i => i.severity === 'warning').map(i => ({ code: i.code, message: i.message, fix: i.fix })) }; } catch {} }
      // idem para retenção e estrutura (gancho, capítulos, ritmo, CTA): aviso, não bloqueio
      if (!preview) { try { const rr = require('../../core/direction/retention').retention.readiness(pid); if (rr.verdict !== 'ready') out.retentionReadiness = { verdict: rr.verdict, format: rr.format, genre: rr.genre, level: rr.level, issues: rr.warnings.map(w => ({ code: w.code, message: w.message, fix: w.fix })), next: 'retention action=audit' }; } catch {} }
      return out;
    }

    case 'qa_analyze_project': {
      if (args.reviewCycle) {
        productionService.assertReviewAllowed(pid, { maxCycles: args.maxReviewCycles });
      }
      const report = await qaService.analyzeProject(pid);
      const out = filterSeverity(report, args.severity);
      if (args.reviewCycle) out.review = productionService.recordReview(pid, { kind: 'timeline', report, client: clientName, maxReviewCycles: args.maxReviewCycles });
      else out.review = productionService.reviewSummary(pid);
      return out;
    }

    case 'qa_analyze_export': {
      if (args.reviewCycle !== false) {
        productionService.assertReviewAllowed(pid, { maxCycles: args.maxReviewCycles });
      }
      // sem jobId nem arquivo, a análise pega o MP4 mais recente em disco: com um render em andamento isso seria o
      // arquivo anterior (ou nenhum), e o agente julgaria o vídeo errado
      if (!args.jobId && !args.exportFileName) {
        const running = renderService.listJobs(pid).find(j => ['running', 'queued'].includes(j.status) && ['export', 'preview'].includes(j.kind));
        if (running) throw Object.assign(new Error(`Há um render em andamento (${running.id}, ${Math.round(running.progress || 0)}%). Espere terminar antes de inspecionar.`), { code: 'RENDER_IN_PROGRESS', status: 409, agentHint: `render_get_status com jobId=${running.id}; depois qa_analyze_export com esse jobId.` });
      }
      const report = await qaService.analyzeExport(pid, { exportFileName: args.exportFileName || null, jobId: args.jobId || null, frames: args.frames });
      const out = filterSeverity(report, args.severity);
      if (args.reviewCycle !== false) out.review = productionService.recordReview(pid, { kind: report.exportKind === 'preview' ? 'preview' : 'export', report, client: clientName, maxReviewCycles: args.maxReviewCycles });
      else out.review = productionService.reviewSummary(pid);
      if (report.sampleFrames?.length) {
        try {
          const probe = report.exportProbe || {};
          const sheet = await mi.sheetFromFiles(report.sampleFrames.map(f => ({ file: f.path, label: `#${f.index}  ${f.timelineTime.toFixed(1)}s` })), probe.width && probe.height ? probe.height / probe.width : 9 / 16);
          out._images = [image(sheet.buffer, sheet.mime)];
        } catch {}
      }
      return out;
    }

    default:
      return require('./director').executeDirectorTool(toolName, args, { clientName, transport, scopes });
  }
}

module.exports = { executeProductionTool };
