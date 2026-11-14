'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { storage, renderService, qaService, mediaIntelligenceService: mi, creativePlanService, productionService, timelineEngine } = require('../../core');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const foldWord = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^[^\p{L}\p{N}$%]+|[^\p{L}\p{N}$%]+$/gu, '');

/**
 * Leva correções da transcrição (tempos da mídia) às legendas já colocadas na timeline: mapeia o
 * tempo da palavra para cada uso da mídia na timeline e troca a palavra na legenda que a exibe.
 * Só altera a palavra que confere com o texto antigo; edições manuais diferentes ficam intactas.
 */
function captionCorrectionOps(timeline, mediaName, changed) {
  const r3 = v => Math.round(v * 1000) / 1000;
  const sources = (timeline.clips || []).filter(c => c.type === 'media' && c.mediaName === mediaName);
  const capTracks = new Set((timeline.tracks || []).filter(t => t.type === 'caption').map(t => t.id));
  const caps = (timeline.clips || []).filter(c => c.type === 'caption' || capTracks.has(c.trackId));
  const work = new Map();
  const toTimeline = t => sources.flatMap(c => {
    const sp = c.speed || 1;
    return t >= c.inPoint - 0.01 && t <= c.inPoint + c.duration * sp + 0.01 ? [c.start + (t - c.inPoint) / sp] : [];
  });
  for (const ch of changed) {
    const mid = (ch.oldWords[0].start + ch.oldWords[ch.oldWords.length - 1].end) / 2;
    for (const T of toTimeline(mid)) {
      const cap = caps.find(c => T >= c.start - 0.05 && T <= c.start + c.duration + 0.05);
      if (!cap) continue;
      const cur = work.get(cap.id) || { text: String(cap.text || ''), words: Array.isArray(cap.words) ? cap.words.map(w => ({ ...w })) : null };
      if (cur.words?.length) {
        // primeira palavra antiga: a entrada da legenda mais próxima do seu tempo com o mesmo texto
        const t0 = toTimeline((ch.oldWords[0].start + ch.oldWords[0].end) / 2).sort((a, b) => Math.abs(a - T) - Math.abs(b - T))[0];
        let k = -1, best = 0.3;
        cur.words.forEach((w, i) => { const d = Math.abs(cap.start + w.t + (w.d || 0) / 2 - t0); if (d < best && foldWord(w.w) === foldWord(ch.oldWords[0].word)) { best = d; k = i; } });
        if (k < 0) continue;
        const n = ch.oldWords.length;
        if (!ch.oldWords.every((o, j) => cur.words[k + j] && foldWord(cur.words[k + j].w) === foldWord(o.word))) continue;
        const span = cur.words.slice(k, k + n);
        const a = span[0].t, b = span[n - 1].t + (span[n - 1].d || 0.05);
        const repl = ch.words.length === n
          ? span.map((w, j) => ({ ...w, w: ch.words[j].word }))
          : ch.words.map((w, j) => ({ ...span[0], w: w.word, t: r3(a + (b - a) * j / ch.words.length), d: r3((b - a) / ch.words.length) }));
        cur.words.splice(k, n, ...repl);
        cur.text = cur.words.map(w => w.w).join(' ');
      } else {
        const esc = ch.oldWords.map(o => o.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
        const re = new RegExp(`(^|[^\\p{L}\\p{N}])${esc}(?=$|[^\\p{L}\\p{N}])`, 'iu');
        if (!re.test(cur.text)) continue;
        cur.text = cur.text.replace(re, (m, pre) => `${pre}${ch.to}`);
      }
      work.set(cap.id, cur);
    }
  }
  return [...work.entries()].map(([clipId, v]) => ({ type: 'setClip', clipId, props: v.words ? { text: v.text, words: v.words } : { text: v.text } }));
}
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
  const out = { ok: true, finished, job: { id: job.id, kind: job.kind, status: job.status, progress: job.progress, step: job.step, revision: job.revision, range: job.range, resolution: job.resolution, width: job.width, height: job.height, fps: job.fps, outputName: job.outputName, outputPath: job.outputPath, outputBytes: job.outputBytes, outputDuration: job.outputDuration, encoder: job.encoder, renderSeconds: job.renderSeconds, error: job.error } };
  if (finished && job.status === 'completed') {
    out.downloadUrl = `/api/outputs/file?job=${encodeURIComponent(job.id)}`;
    out.next = 'Inspecione o arquivo com qa_analyze_export (jobId).';
  } else {
    out.statusTool = 'render_get_status';
  }
  return out;
}

/** Retorna undefined quando a tool não pertence a este módulo. */
async function executeProductionTool(toolName, args = {}, { clientName, transport } = {}) {
  const pid = args.projectId;

  switch (toolName) {
    /* ---------------------------------------------------------- inteligência de mídia */
    case 'media_analyze_project':
    case 'media_transcribe': {
      const opts = { ...args, client: clientName };
      if (toolName === 'media_transcribe') {
        if (!mi.whisperAvailable()) return { ok: false, available: false, reason: 'Faster-Whisper não está instalado neste computador (opcional). Instale com: .venv\\Scripts\\python -m pip install faster-whisper. Nenhum texto foi gerado.' };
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
      const res = mi.correctTranscript(pid, name, args.corrections, { client: clientName, dryRun: Boolean(args.dryRun) });
      const out = { ...res, changed: undefined, captions: { updated: 0 } };
      if (!res.dryRun && res.changed.length && args.updateCaptions !== false) {
        const ops = captionCorrectionOps(timelineEngine.getTimeline(pid), name, res.changed);
        out.captions.updated = ops.length;
        if (ops.length) {
          const applied = timelineEngine.applyOperations(pid, ops, { expectedRevision: args.expectedRevision, client: clientName, transport, tool: toolName });
          out.revision = applied.revision;
          out.captions.clipIds = ops.map(o => o.clipId);
        }
      }
      if (res.changed.length) storage.recordAudit({ client: clientName, transport, tool: toolName, projectId: pid, summary: `Transcrição corrigida em ${name}: ${res.changes.map(c => `"${c.from}"→"${c.to}"`).join(', ').slice(0, 200)}` });
      out.note = res.changed.length
        ? 'Transcrição salva com as correções (original preservado). Legendas já existentes foram atualizadas; planos reaplicados usam o texto corrigido.'
        : undefined;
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
      const { job, completionPromise } = renderService.enqueueRenderJob(pid, {
        ...args,
        mode: preview ? 'preview' : 'export',
        resolution: preview ? '720p' : args.resolution || undefined,
        client: clientName
      });
      return renderResult(await waitRender(completionPromise, job, args));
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
      return require('./director').executeDirectorTool(toolName, args, { clientName, transport });
  }
}

module.exports = { executeProductionTool };
