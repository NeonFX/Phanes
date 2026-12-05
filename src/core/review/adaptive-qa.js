'use strict';

/**
 * Revisão audiovisual adaptativa (Phanes).
 *
 * Soma às verificações existentes (qaService.analyzeProject / analyzeExport e reviewEvidence.gather,
 * reaproveitadas sem duplicar) as checagens específicas de profundidade, direção e sound design:
 * recorte/segmento ausente ou desatualizado, apresentador perdido, elemento frontal sobre o rosto,
 * efeitos sobre as legendas, legibilidade/escala dos elementos, poluição, repetição e densidade por
 * modo, sincronia com a palavra e do SFX, primeiro momento e áudio durante o congelamento.
 * Limiares variam conforme o modo de direção (natural, dynamic, motion, cinematic).
 * O resultado é compacto: problemas ordenados, tempos sugeridos para checagem visual e, se pedido,
 * uma folha de contato renderizada pelo mesmo compositor do export.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const compositor = require('../../engine/compositor');

const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;
const SEV = { error: 0, warning: 1, info: 2 };

const LIMITS = {
  natural: { perMinute: 2, maxSimultaneous: 3, maxRepeat: 1, firstMoment: 3, firstSeverity: 'info' },
  dynamic: { perMinute: 5, maxSimultaneous: 4, maxRepeat: 2, firstMoment: 1.5, firstSeverity: 'warning' },
  motion: { perMinute: 8, maxSimultaneous: 6, maxRepeat: 2, firstMoment: 1, firstSeverity: 'warning' },
  cinematic: { perMinute: 3, maxSimultaneous: 3, maxRepeat: 1, firstMoment: 2.5, firstSeverity: 'info' }
};

function overlap(a, b) {
  const w = Math.min(a.r, b.r) - Math.max(a.l, b.l), h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Caixa aproximada (coordenadas do projeto, origem no centro) de um elemento visual no instante t. */
function rectAt(timeline, clip, t) {
  const W = timeline.settings.width, H = timeline.settings.height;
  const lt = Math.max(0, Math.min(clip.duration, t - clip.start));
  const s = compositor.prop(clip, 'scale', lt), x = compositor.prop(clip, 'x', lt), y = compositor.prop(clip, 'y', lt);
  let w, h;
  if (clip.type === 'text') {
    const fsz = clip.style?.fontSize || 64;
    const lines = String(clip.text || '').split('\n');
    w = Math.min(W, Math.max(...lines.map(l => l.length)) * fsz * 0.58); h = lines.length * fsz * 1.1;
  } else {
    const mw = clip.mediaWidth || W, mh = clip.mediaHeight || H;
    const fit = clip.transform?.fit || 'contain';
    const k = fit === 'cover' ? Math.max(W / mw, H / mh) : Math.min(W / mw, H / mh);
    w = fit === 'fill' ? W : mw * k; h = fit === 'fill' ? H : mh * k;
  }
  w *= s; h *= s;
  return { l: x - w / 2, r: x + w / 2, t: y - h / 2, b: y + h / 2, w, h };
}

class AdaptiveQa {
  /**
   * @param {string} pid
   * @param {{mode?:string, storyboard?:object, include?:string[], export?:boolean|object, sheet?:boolean, maxIssues?:number}} opts
   */
  async review(pid, opts = {}) {
    const mode = LIMITS[opts.mode] ? opts.mode : 'dynamic';
    const L = LIMITS[mode];
    const timeline = timelineEngine.getTimeline(pid);
    timeline.projectId = pid;
    const W = timeline.settings.width, H = timeline.settings.height;
    const issues = [];
    const issue = (code, severity, category, message, extra = {}) => issues.push({ code, severity, category, message, ...extra });
    const checkTimes = new Set();
    const { presenterFx } = require('../creative/presenter-fx');
    const { presenterDepthService: depth } = require('../vision/presenter-depth-service');
    const groups = presenterFx.groups(pid);
    const segs = new Map(depth.listSegments(pid).map(s => [s.id, s]));
    const byId = new Map(timeline.clips.map(c => [c.id, c]));
    const total = timeline.duration || 0;
    const minutes = Math.max(total, 30) / 60; // vídeos curtos avaliados como 30 s (densidade)

    /* ------------------------------------------------ profundidade: integridade */
    const active = groups.filter(g => !g.disabled);
    for (const g of active) {
      const head = timeline.clips.find(c => c.fx?.group === g.group && c.fx.role === 'subject');
      const win = g.window || [0, 0];
      const mid = r2((win[0] + win[1]) / 2);
      checkTimes.add(mid);
      if (!head) { issue('DEPTH_NO_SUBJECT', 'error', 'depth', `Grupo ${g.group} (${g.effect}) sem o clipe do apresentador recortado; os elementos "atrás" ficariam por cima de tudo.`, { group: g.group, timeRange: win, fix: { tool: 'presenter_fx', action: 'update', group: g.group } }); continue; }
      const seg = segs.get(head.subject?.segmentId);
      if (!seg) { issue('DEPTH_SEGMENT_MISSING', 'error', 'depth', `Segmento de máscara ${head.subject?.segmentId} do grupo ${g.group} não existe mais.`, { group: g.group, timeRange: win, fix: { tool: 'presenter_fx', action: 'update', group: g.group } }); continue; }
      if (depth.isStale(pid, seg)) issue('DEPTH_SEGMENT_STALE', 'error', 'depth', `A mídia "${seg.mediaName}" mudou depois da segmentação; a máscara do grupo ${g.group} pode estar dessincronizada.`, { group: g.group, timeRange: win, fix: { tool: 'presenter_fx', action: 'update', group: g.group } });
      const base = byId.get(g.baseClipId) || byId.get(head.subject?.sourceClipId);
      if (!base) issue('DEPTH_BASE_MISSING', 'error', 'depth', `O clipe base do grupo ${g.group} foi removido.`, { group: g.group, timeRange: win });
      else {
        // o recorte cobre a mesma origem que o clipe base mostra? (corte/trim posterior desalinha)
        const srcBase = compositor.sourceTime(base, Math.max(0, head.start - base.start));
        const srcSubj = head.subject.srcStart + (head.inPoint || 0);
        if (Math.abs(srcBase - srcSubj) > 1.5 / (timeline.settings.fps || 30)) issue('DEPTH_MATTE_DESYNC', 'error', 'depth', `O recorte do grupo ${g.group} está ${r3(srcSubj - srcBase)}s fora do vídeo base (houve trim/corte depois do efeito).`, { group: g.group, timeRange: win, fix: { tool: 'presenter_fx', action: 'update', group: g.group } });
        if (head.fx?.effect === 'cutout-freeze' && (base.audio?.muted || (base.audio?.volume ?? 1) < 0.05) && !base.linkedAudioId) issue('FREEZE_AUDIO_LOST', 'warning', 'audio', `O congelamento ${g.group} cai num trecho sem áudio do clipe base.`, { group: g.group, timeRange: win });
      }
      const full = depth.loadSegment(pid, seg.id);
      if (full?._track?.stats?.length && base) {
        const cov = [];
        for (let t = win[0]; t < win[1]; t += 0.2) { const a = depth.anchors(timeline, base, full, t); cov.push(a ? a.coverage : 0); }
        cov.sort((a, b) => a - b);
        const med = cov[Math.floor(cov.length / 2)] || 0;
        if (med < 0.03) issue('DEPTH_SUBJECT_LOST', 'warning', 'depth', `Pouco ou nenhum apresentador detectado na janela de ${g.group} (cobertura mediana ${r3(med)}); a oclusão não terá efeito.`, { group: g.group, timeRange: win });
      }
      if (seg.dropouts && seg.frames && seg.dropouts / seg.frames > 0.08) issue('DEPTH_MASK_UNSTABLE', 'info', 'depth', `${seg.dropouts}/${seg.frames} quadros sem segmentação no segmento ${seg.id} (preenchidos com o último válido). Revise a máscara.`, { group: g.group, timeRange: win, fix: { tool: 'presenter_depth', action: 'review-mask', segmentId: seg.id } });
      if (g.notes?.length) for (const n of g.notes.slice(0, 2)) issue('FX_NOTE', 'info', 'depth', `${g.group}: ${n}`, { group: g.group, timeRange: win });
    }

    /* ------------------------------------------------ geometria: rosto, legendas, escala, poluição */
    const fxClips = timeline.clips.filter(c => c.fx?.group && !c.disabled && c.fx.role !== 'subject' && !/freeze-bg|background/.test(c.fx.role || ''));
    const captions = timeline.clips.filter(c => timeline.tracks.find(t => t.id === c.trackId)?.type === 'caption' && !c.disabled);
    const seen = new Set();
    for (const c of fxClips) {
      const g = active.find(x => x.group === c.fx.group);
      if (!g) continue;
      const head = timeline.clips.find(x => x.fx?.group === g.group && x.fx.role === 'subject');
      const base = byId.get(g.baseClipId);
      const seg = head && depth.loadSegment(pid, head.subject?.segmentId);
      const samples = [c.start + c.duration * 0.25, c.start + c.duration * 0.5, c.start + c.duration * 0.8];
      for (const t of samples) {
        const lt = t - c.start;
        const d = compositor.prop(c, 'depth', lt);
        const alpha = compositor.prop(c, 'opacity', lt);
        if (alpha < 0.2) continue;
        const R = rectAt(timeline, c, t);
        if (d >= 0 && base && seg && !seen.has(`${c.id}:face`)) {
          const a = depth.anchors(timeline, base, seg, t);
          if (a?.face) {
            const F = { l: a.face.x - a.face.w / 2, r: a.face.x + a.face.w / 2, t: a.face.y - a.face.h / 2, b: a.face.y + a.face.h / 2 };
            const frac = overlap(R, F) / Math.max(1, a.face.w * a.face.h);
            if (frac > 0.25) { seen.add(`${c.id}:face`); issue('FRONT_OVER_FACE', 'warning', 'depth', `"${c.id}" passa na frente do rosto (${Math.round(frac * 100)}% da face) em ${r2(t)}s.`, { clipId: c.id, group: g.group, timeRange: [r2(t - 0.2), r2(t + 0.2)] }); checkTimes.add(r2(t)); }
          }
        }
        for (const cap of captions) {
          if (seen.has(`${c.id}:cap`) || t < cap.start || t > cap.start + cap.duration) continue;
          const CR = rectAt(timeline, cap, t);
          if (overlap(R, CR) > 0.15 * CR.w * CR.h) { seen.add(`${c.id}:cap`); issue('FX_OVER_CAPTIONS', 'warning', 'legibility', `"${c.id}" cobre a legenda "${cap.id}" em ${r2(t)}s.`, { clipId: c.id, relatedClipId: cap.id, group: g.group, timeRange: [r2(t - 0.2), r2(t + 0.2)] }); checkTimes.add(r2(t)); }
        }
        if (!seen.has(`${c.id}:size`)) {
          if (c.type === 'text' && (c.style?.fontSize || 64) * compositor.prop(c, 'scale', lt) < Math.min(W, H) * 0.04) { seen.add(`${c.id}:size`); issue('FX_TEXT_SMALL', 'warning', 'legibility', `Texto "${String(c.text).slice(0, 24)}" pequeno demais para leitura (${Math.round(c.style?.fontSize || 64)}px).`, { clipId: c.id, group: g.group }); }
          else if (c.type !== 'text' && R.w < W * 0.07) { seen.add(`${c.id}:size`); issue('FX_CARD_SMALL', 'info', 'scale', `Card "${c.id}" ocupa só ${Math.round((R.w / W) * 100)}% da largura.`, { clipId: c.id, group: g.group }); }
          else if (c.type !== 'text' && d >= 0 && R.w * R.h > W * H * 0.4) { seen.add(`${c.id}:size`); issue('FX_CARD_DOMINANT', 'warning', 'scale', `Card "${c.id}" na frente cobre ${Math.round((R.w * R.h * 100) / (W * H))}% do quadro.`, { clipId: c.id, group: g.group }); }
          const out = Math.max(0, -W / 2 - R.l, R.r - W / 2) > R.w * 0.45 || Math.max(0, -H / 2 - R.t, R.b - H / 2) > R.h * 0.45;
          if (out && alpha > 0.6 && t > c.start + 0.3 && t < c.start + c.duration - 0.3) { seen.add(`${c.id}:size`); issue('FX_OFF_FRAME', 'info', 'scale', `"${c.id}" fica quase metade fora do quadro em ${r2(t)}s.`, { clipId: c.id, group: g.group }); }
        }
      }
    }
    for (let t = 0; t < total; t += 0.25) {
      const n = fxClips.filter(c => t >= c.start && t < c.start + c.duration).length;
      if (n > L.maxSimultaneous) { issue('FX_CLUTTER', 'warning', 'occupation', `${n} elementos de efeito simultâneos em ${r2(t)}s (limite do modo ${mode}: ${L.maxSimultaneous}).`, { timeRange: [r2(t), r2(t + 0.25)] }); checkTimes.add(r2(t)); break; }
    }

    /* ------------------------------------------------ repetição e densidade */
    const ordered = [...active].sort((a, b) => (a.window?.[0] || 0) - (b.window?.[0] || 0));
    let run = 1;
    for (let i = 1; i < ordered.length; i++) {
      run = ordered[i].effect === ordered[i - 1].effect ? run + 1 : 1;
      if (run > L.maxRepeat + 1) issue('TECHNIQUE_REPEATED', 'warning', 'repetition', `"${ordered[i].effect}" usado ${run}x seguidas (modo ${mode} recomenda até ${L.maxRepeat + 1}).`, { group: ordered[i].group, timeRange: ordered[i].window });
      if (i && ordered[i].window && ordered[i - 1].window && ordered[i].window[0] - ordered[i - 1].window[1] < 0.3) issue('FX_BACK_TO_BACK', 'info', 'pacing', `${ordered[i - 1].group} e ${ordered[i].group} quase colados (${r2(ordered[i].window[0] - ordered[i - 1].window[1])}s); sem respiro entre efeitos.`, { group: ordered[i].group, timeRange: [ordered[i - 1].window[1], ordered[i].window[0]] });
    }
    const perMin = active.length / minutes;
    if (perMin > L.perMinute * 1.4) issue('FX_DENSITY_HIGH', 'warning', 'pacing', `${active.length} efeitos de profundidade (${r2(perMin)}/min) acima do ritmo do modo ${mode} (~${L.perMinute}/min).`);
    else if (total > 40 && (mode === 'dynamic' || mode === 'motion') && perMin < L.perMinute * 0.25) issue('FX_DENSITY_LOW', 'info', 'pacing', `Só ${r2(perMin)} efeito(s)/min para o modo ${mode}; trechos longos podem ficar estáticos.`);

    /* ------------------------------------------------ sincronia: palavra e SFX */
    const { spokenAt } = require('../creative/presenter-fx');
    for (const g of active) {
      const head = timeline.clips.find(c => c.fx?.group === g.group && c.fx.role === 'subject');
      const atWord = head?.fx?.args?.atWord;
      if (!atWord) continue;
      const w = spokenAt(timeline, atWord, Number(head.fx.args.after) || 0);
      if (!w) { issue('WORD_SYNC_LOST', 'warning', 'sync', `A palavra "${atWord}" do grupo ${g.group} não é mais dita na timeline editada.`, { group: g.group, timeRange: g.window }); continue; }
      const ev = (g.events || []).find(e => /title-reveal|reveal|card-in|freeze|ui-confirm/.test(e.kind));
      if (ev && Math.abs(ev.t - w.start) > 0.35) issue('WORD_SYNC_OFF', 'warning', 'sync', `O efeito ${g.group} acontece ${r2(ev.t - w.start)}s fora da palavra "${atWord}" (${r2(w.start)}s).`, { group: g.group, timeRange: [r2(Math.min(ev.t, w.start)), r2(Math.max(ev.t, w.start))], fix: { tool: 'presenter_fx', action: 'update', group: g.group, atWord } });
    }
    let sfx = [];
    try { sfx = require('../audio/sound-design-service').soundDesignService.syncReport(pid); } catch {}
    for (const s of sfx) {
      if (!s.event) issue('SFX_ORPHAN', 'info', 'sync', `SFX "${s.clipId}" não corresponde mais a nenhum evento visual (o efeito mudou).`, { clipId: s.clipId, timeRange: [r2(s.hit - 0.1), r2(s.hit + 0.1)], fix: { tool: 'sound_design', action: 'apply' } });
      else if (Math.abs(s.offset) > 0.045) issue('SFX_SYNC_OFF', 'warning', 'sync', `Impacto do SFX "${s.clipId}" ${Math.round(s.offset * 1000)} ms fora do evento ${s.event.kind}.`, { clipId: s.clipId, timeRange: [r2(s.event.t - 0.1), r2(s.event.t + 0.1)], fix: { tool: 'sound_design', action: 'apply' } });
    }

    /* ------------------------------------------------ primeiro momento */
    const firstEvents = [];
    for (const g of active) for (const e of g.events || []) firstEvents.push(e.t);
    for (const c of timeline.clips) {
      if (c.disabled || c.fx || c.sfx) continue;
      const tr = timeline.tracks.find(t => t.id === c.trackId);
      if (c.type === 'text' && tr?.type !== 'caption') firstEvents.push(c.start);
      if ((c.type === 'graphic' || c.type === 'motion') || c.compositionId) firstEvents.push(c.start);
      if (c.cameraMove) firstEvents.push(c.start + (c.cameraMove.at || 0));
      if (c.trackId === 'v1' && c.start > 0.05) firstEvents.push(c.start);
    }
    const first = firstEvents.length ? Math.min(...firstEvents) : null;
    if (total > 8 && (first === null || first > L.firstMoment)) issue('FIRST_MOMENT_LATE', L.firstSeverity, 'hook', first === null ? 'Nenhum acontecimento visual (corte, título, efeito ou movimento) no vídeo.' : `O primeiro acontecimento visual chega em ${r2(first)}s; o modo ${mode} pede algo até ${L.firstMoment}s.`, { timeRange: [0, r2(first ?? L.firstMoment)] });
    if (first !== null) checkTimes.add(r2(Math.min(first + 0.3, total)));

    /* ------------------------------------------------ storyboard: cenas falhas */
    const sb = opts.storyboard;
    if (sb?.scenes) for (const s of sb.scenes.filter(x => x.status === 'failed')) issue('SCENE_FAILED', 'warning', 'direction', `Cena ${s.id} ("${s.phrase.slice(0, 40)}") falhou: ${s.error?.code} ${s.error?.message || ''}`.trim(), { timeRange: [s.start, s.end], fix: { tool: 'direction_storyboard', action: 'edit', id: s.id } });

    /* ------------------------------------------------ verificações existentes (reaproveitadas) */
    const reused = {};
    if (!opts.include || opts.include.includes('timeline')) {
      try {
        const { qaService } = require('./qa-service');
        const rep = await qaService.analyzeProject(pid);
        reused.timeline = { passed: rep.passed, errors: rep.metrics?.errorCount, warnings: rep.metrics?.warningCount };
        for (const i of rep.issues || []) if (i.severity !== 'info') issues.push({ ...i, source: 'qa' });
      } catch (e) { reused.timeline = { error: e.code || e.message }; }
      try {
        const { reviewEvidence } = require('./review-evidence');
        const ev = reviewEvidence.gather(pid, {});
        reused.evidence = { issues: ev.issues?.length || 0 };
        for (const i of ev.issues || []) if (i.severity !== 'info' && !issues.some(x => x.code === i.code && JSON.stringify(x.timeRange) === JSON.stringify(i.timeRange))) issues.push({ ...i, source: 'evidence' });
      } catch (e) { reused.evidence = { error: e.code || e.message }; }
    }
    if (opts.export) {
      try {
        const { qaService } = require('./qa-service');
        const rep = await qaService.analyzeExport(pid, typeof opts.export === 'object' ? opts.export : null);
        reused.export = { passed: rep.passed, duration: rep.exportProbe?.duration, lufs: rep.exportAudio?.integratedLufs, black: rep.blackIntervals?.length || 0, silent: rep.exportAudio?.silentIntervals?.length || 0 };
        for (const i of rep.issues || []) if (i.category === 'export' || i.code === 'EXPORT_BLACK_FRAMES' || i.code === 'NO_AUDIO') issues.push({ ...i, source: 'export' });
        // fim do áudio: silêncio total colado no fim do arquivo
        const tail = (rep.exportAudio?.silentIntervals || []).find(s => s[1] >= (rep.exportProbe?.duration || 0) - 0.05 && s[1] - s[0] > 1.2);
        if (tail) issue('AUDIO_ENDS_EARLY', 'warning', 'audio', `O áudio termina ${r2(tail[1] - tail[0])}s antes do fim da imagem.`, { timeRange: tail.map(r2) });
      } catch (e) { reused.export = { error: e.code || e.message }; }
    }

    issues.sort((a, b) => SEV[a.severity] - SEV[b.severity] || (a.timeRange?.[0] ?? 0) - (b.timeRange?.[0] ?? 0));
    const max = Math.max(5, Math.min(80, opts.maxIssues || 40));
    const times = [...checkTimes].filter(t => t >= 0 && t <= total).sort((a, b) => a - b).slice(0, 12);
    const out = {
      mode, revision: timeline.revision, duration: r2(total),
      summary: { errors: issues.filter(i => i.severity === 'error').length, warnings: issues.filter(i => i.severity === 'warning').length, info: issues.filter(i => i.severity === 'info').length, depthGroups: active.length, disabledGroups: groups.length - active.length, sfx: sfx.length },
      passed: !issues.some(i => i.severity === 'error'),
      issues: issues.slice(0, max), truncated: issues.length > max ? issues.length - max : undefined,
      checkTimes: times, reused
    };
    if (opts.sheet && times.length) out.sheet = await this.sheet(pid, timeline, times.slice(0, 9));
    return out;
  }

  /** Folha de contato dos instantes de checagem, renderizada pelo compositor de export. */
  async sheet(pid, timeline, times) {
    const { renderStill } = require('../export/frame-exporter');
    const { mediaIntelligenceService } = require('../vision/media-intelligence-service');
    const cells = [];
    for (const t of times) {
      try { const s = await renderStill(pid, timeline, t, { width: 480, format: 'jpeg' }); cells.push({ buffer: s.buffer, label: `${t}s` }); } catch {}
    }
    if (!cells.length) return null;
    const img = await mediaIntelligenceService.sheetFromFiles(cells, timeline.settings.height / timeline.settings.width);
    const dir = path.join(storage.projectPaths(pid).analysis, 'direction');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-sheet.jpg');
    if (!img?.buffer) return null;
    fs.writeFileSync(file, img.buffer);
    return { times, file: 'analysis/direction/review-sheet.jpg', absPath: file, mime: img.mime, buffer: img.buffer, width: img.width, height: img.height };
  }
}

const adaptiveQa = new AdaptiveQa();
module.exports = { adaptiveQa, QA_LIMITS: LIMITS };
