'use strict';

/**
 * Revisão técnica determinística da timeline e dos arquivos renderizados.
 *
 * Todo problema segue o mesmo formato: { code, severity (error|warning|info), category,
 * timeRange [início, fim] em segundos da timeline, clipId?, message, suggestedOperation? }.
 * Não há notas de retenção nem de qualidade criativa: só fatos mensuráveis. O julgamento
 * editorial fica com o agente externo, que pode pedir quadros e trechos renderizados.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, safeId } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const compositor = require('../../engine/compositor');
const { runExecutable } = require('../../integrations/tool-locator');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };

/** Luminância relativa (WCAG) de uma cor #rrggbb. */
function luminance(hex) {
  const h = String(hex || '').replace('#', '');
  if (!/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(h)) return null;
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const ch = i => {
    const v = parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(0) + 0.7152 * ch(2) + 0.0722 * ch(4);
}

class QAService {
  getReportFilePath(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.analysis, 'qa-report.json');
  }

  intel() { return require('../vision/media-intelligence-service').mediaIntelligenceService; }

  /** Instante da timeline correspondente a um instante da mídia de origem de um clipe (velocidade constante). */
  toTimeline(clip, srcT) { return clip.start + (srcT - clip.inPoint) / (Number(clip.speed) || 1); }

  textChecks(timeline, issues) {
    let ctx;
    try { ctx = require('@napi-rs/canvas').createCanvas(16, 16).getContext('2d'); } catch { return; }
    const W = timeline.settings.width, H = timeline.settings.height;
    const texts = timeline.clips.filter(c => (c.type === 'text' || c.type === 'caption') && String(c.text || '').trim());
    const hidden = new Set(timeline.tracks.filter(t => t.hidden).map(t => t.id));
    const boxes = [];
    for (const clip of texts) {
      if (hidden.has(clip.trackId)) continue;
      let lay;
      try { lay = compositor.layoutText(ctx, clip, timeline); } catch { continue; }
      const tf = clip.transform || {};
      const scale = Number(tf.scale) || 1;
      const w = lay.w * scale, h = lay.h * scale;
      const cx = W / 2 + (Number(tf.x) || 0), cy = H / 2 + (Number(tf.y) || 0);
      const box = { clip, x0: cx - w / 2, x1: cx + w / 2, y0: cy - h / 2, y1: cy + h / 2 };
      boxes.push(box);
      const range = [clip.start, r2(clip.start + clip.duration)];
      const what = clip.type === 'caption' ? 'Legenda' : 'Texto';
      const out = Math.max(0, -box.x0, box.x1 - W, -box.y0, box.y1 - H);
      const animated = clip.keyframes && Object.keys(clip.keyframes).some(k => ['x', 'y', 'scale'].includes(k) && clip.keyframes[k]?.length);
      if (out > 2 && !animated) {
        issues.push({
          severity: out > Math.min(w, h) * 0.25 ? 'error' : 'warning',
          code: clip.type === 'caption' ? 'CAPTION_OUT_OF_FRAME' : 'TEXT_OUT_OF_FRAME',
          category: 'legibility', clipId: clip.id, timeRange: range,
          message: `${what} "${String(clip.text).slice(0, 40)}" ultrapassa o quadro em ${Math.round(out)}px (caixa ${Math.round(w)}x${Math.round(h)} em ${W}x${H}).`,
          suggestedOperation: w > W * 0.96
            ? { type: 'setClip', clipId: clip.id, props: { style: { fontSize: Math.max(12, Math.floor((clip.style?.fontSize || 56) * (W * 0.9) / w)) } } }
            : { type: 'setClip', clipId: clip.id, props: { transform: { x: Math.round(Math.max(-(W - w) / 2, Math.min((W - w) / 2, tf.x || 0))), y: Math.round(Math.max(-(H - h) / 2, Math.min((H - h) / 2, tf.y || 0))) } } }
        });
      } else if (!animated && Math.min(box.x0, W - box.x1, box.y0, H - box.y1) < Math.min(W, H) * 0.02) {
        issues.push({ severity: 'info', code: 'TEXT_NEAR_EDGE', category: 'legibility', clipId: clip.id, timeRange: range, message: `${what} "${String(clip.text).slice(0, 40)}" está a menos de 2% da borda do quadro (pode ser cortado por áreas seguras da plataforma).` });
      }
      const px = (lay.lines[0]?.size || clip.style?.fontSize || 56) * scale;
      if (px < Math.min(W, H) * 0.024) {
        issues.push({ severity: 'warning', code: 'TEXT_TOO_SMALL', category: 'legibility', clipId: clip.id, timeRange: range, message: `${what} "${String(clip.text).slice(0, 40)}" tem ${Math.round(px)}px de altura de fonte em ${W}x${H}; abaixo de ${Math.round(Math.min(W, H) * 0.024)}px tende a ficar ilegível.`, suggestedOperation: { type: 'setClip', clipId: clip.id, props: { style: { fontSize: Math.round(Math.min(W, H) * 0.035 / scale) } } } });
      }
      const st = clip.style || {};
      if (st.bgColor && Number(st.bgOpacity) >= 0.6) {
        const a = luminance(st.color || '#ffffff'), b = luminance(st.bgColor);
        if (a !== null && b !== null) {
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          if (ratio < 3) issues.push({ severity: 'warning', code: 'TEXT_LOW_CONTRAST', category: 'legibility', clipId: clip.id, timeRange: range, message: `${what} "${String(clip.text).slice(0, 40)}" tem contraste ${ratio.toFixed(1)}:1 entre a cor do texto e o fundo (recomendado ≥ 3:1).` });
        }
      }
      if (clip.type !== 'caption' && clip.duration < Math.min(1.2, 0.4 + String(clip.text).length * 0.045)) {
        issues.push({ severity: 'info', code: 'TEXT_TOO_BRIEF', category: 'legibility', clipId: clip.id, timeRange: range, message: `Texto "${String(clip.text).slice(0, 40)}" fica ${clip.duration.toFixed(2)}s na tela; pode não dar tempo de ler.` });
      }
    }
    // textos simultâneos que se sobrepõem na tela (legendas entre si já são tratadas à parte)
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.clip.type === 'caption' && b.clip.type === 'caption') continue;
        const t0 = Math.max(a.clip.start, b.clip.start), t1 = Math.min(a.clip.start + a.clip.duration, b.clip.start + b.clip.duration);
        if (t1 - t0 < 0.15) continue;
        const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        if (ix > 8 && iy > 8) issues.push({ severity: 'warning', code: 'TEXT_OVERLAP', category: 'legibility', clipId: b.clip.id, relatedClipId: a.clip.id, timeRange: [r2(t0), r2(t1)], message: `Os textos "${String(a.clip.text).slice(0, 30)}" e "${String(b.clip.text).slice(0, 30)}" ocupam a mesma área da tela entre ${t0.toFixed(2)}s e ${t1.toFixed(2)}s.` });
      }
    }
    return boxes;
  }

  /**
   * Legenda sobre composição (lower third, card, gráfico): a área visível da composição vem dos
   * quadros da renderização aprovada (alfa > 32), mapeada para a timeline. Sugere mover a legenda
   * para cima ou para baixo da composição, o que couber no quadro.
   */
  async captionOverlayChecks(id, timeline, boxes, issues) {
    const caps = boxes.filter(b => b.clip.type === 'caption');
    if (!caps.length) return;
    const W = timeline.settings.width, H = timeline.settings.height;
    const hidden = new Set(timeline.tracks.filter(t => t.hidden).map(t => t.id));
    const comps = timeline.clips.filter(c => c.type === 'composition' && c.compositionId && !hidden.has(c.trackId));
    if (!comps.length) return;
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const root = storage.projectPaths(id).compositions;
    const cache = new Map();
    const alphaBox = async compId => {
      if (cache.has(compId)) return cache.get(compId);
      let out = null;
      try {
        const spec = JSON.parse(fs.readFileSync(path.join(root, safeId(compId), 'spec.json'), 'utf8'));
        const dir = spec.review?.evidenceId ? path.join(root, safeId(compId), 'cache', safeId(spec.review.evidenceId)) : null;
        const files = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^sample-\d+\.png$/.test(f)) : [];
        for (const file of files) {
          const img = await loadImage(fs.readFileSync(path.join(dir, file)));
          const c = createCanvas(img.width, img.height), x = c.getContext('2d'); x.drawImage(img, 0, 0);
          const d = x.getImageData(0, 0, img.width, img.height).data;
          let x0 = img.width, y0 = img.height, x1 = -1, y1 = -1;
          for (let y = 0; y < img.height; y += 2) for (let xx = 0; xx < img.width; xx += 2) if (d[(y * img.width + xx) * 4 + 3] > 32) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (y < y0) y0 = y; if (y > y1) y1 = y; }
          if (x1 < 0) continue;
          const k = spec.width / img.width; // amostras podem ter sido renderizadas menores
          const b = { x0: x0 * k, y0: y0 * k, x1: x1 * k, y1: y1 * k };
          out = out ? { x0: Math.min(out.x0, b.x0), y0: Math.min(out.y0, b.y0), x1: Math.max(out.x1, b.x1), y1: Math.max(out.y1, b.y1) } : b;
        }
        if (out) out.spec = { w: spec.width, h: spec.height };
      } catch { out = null; }
      cache.set(compId, out);
      return out;
    };
    let n = 0;
    for (const comp of comps) {
      const box = await alphaBox(comp.compositionId);
      if (!box || (box.x1 - box.x0) * (box.y1 - box.y0) > box.spec.w * box.spec.h * 0.85) continue; // composição de tela cheia: legenda por cima é esperada
      const tf = comp.transform || {}, sc = (Number(tf.scale) || 1) * Math.min(W / box.spec.w, H / box.spec.h);
      const cx = W / 2 + (Number(tf.x) || 0), cy = H / 2 + (Number(tf.y) || 0);
      const o = { x0: cx + (box.x0 - box.spec.w / 2) * sc, x1: cx + (box.x1 - box.spec.w / 2) * sc, y0: cy + (box.y0 - box.spec.h / 2) * sc, y1: cy + (box.y1 - box.spec.h / 2) * sc };
      for (const c of caps) {
        const t0 = Math.max(c.clip.start, comp.start), t1 = Math.min(c.clip.start + c.clip.duration, comp.start + comp.duration);
        if (t1 - t0 < 0.15) continue;
        const ix = Math.min(c.x1, o.x1) - Math.max(c.x0, o.x0), iy = Math.min(c.y1, o.y1) - Math.max(c.y0, o.y0);
        if (ix <= 8 || iy <= 8) continue;
        const h = c.y1 - c.y0, margin = H * 0.04;
        const above = o.y0 - 24 - h / 2, below = o.y1 + 24 + h / 2;
        const options = [above, below].filter(y => y - h / 2 >= margin && y + h / 2 <= H - margin);
        const cyNow = (c.y0 + c.y1) / 2;
        const target = options.sort((a, b) => Math.abs(a - cyNow) - Math.abs(b - cyNow))[0];
        issues.push({
          severity: 'warning', code: 'CAPTION_COVERS_OVERLAY', category: 'legibility', clipId: c.clip.id, relatedClipId: comp.id, timeRange: [r2(t0), r2(t1)],
          message: `A legenda "${String(c.clip.text).slice(0, 36)}" cobre a composição "${comp.label || comp.compositionId}" (${Math.round(ix)}x${Math.round(iy)}px em comum).`,
          suggestedOperation: target !== undefined ? { type: 'setClip', clipId: c.clip.id, props: { transform: { y: Math.round(target - H / 2) } } } : undefined
        });
        if (++n >= 20) return;
      }
    }
  }

  /** Cortes, áudio e imagem dos clipes confrontados com a análise das mídias de origem (quando existe). */
  sourceChecks(id, timeline, issues) {
    const intel = this.intel();
    const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));
    for (const clip of timeline.clips) {
      if (!clip.mediaName || clip.mediaKind === 'image' || clip.type === 'text' || clip.type === 'caption' || clip.compositionId) continue;
      if (clip.speedRamp || clip.freeze) continue;
      const record = intel.loadRecord(id, clip.mediaName);
      if (!record) continue;
      const track = trackMap.get(clip.trackId);
      const srcIn = clip.inPoint;
      const srcOut = clip.inPoint + compositor.sourceSpan(clip);
      const range = [clip.start, r2(clip.start + clip.duration)];
      const audible = track && !track.muted && !clip.audio?.muted && (clip.audio?.volume ?? 1) > 0.02 && record.info.hasAudio;
      const speechTrack = audible && !['music', 'sfx'].includes(track.role);

      if (speechTrack && record.transcript?.file) {
        for (const [edge, t, at] of [['left', srcIn, clip.start], ['right', srcOut, clip.start + clip.duration]]) {
          if (t < 0.05 || t > record.info.duration - 0.05) continue;
          const w = intel.wordAt(id, clip.mediaName, t);
          if (!w) continue;
          const to = edge === 'left' ? this.toTimeline(clip, Math.max(0, w.start - 0.05)) : this.toTimeline(clip, Math.min(record.info.duration, w.end + 0.05));
          issues.push({
            severity: 'warning', code: 'SPEECH_CUT_MID_WORD', category: 'audio', clipId: clip.id, timeRange: [r2(at - 0.2), r2(at + 0.2)],
            message: `O ${edge === 'left' ? 'início' : 'fim'} do clipe "${clip.id}" corta a palavra "${w.word}" (${w.start}–${w.end}s em "${clip.mediaName}").`,
            suggestedOperation: { type: 'trimEdge', clipId: clip.id, edge, to: r2(Math.max(0, to)), ripple: true }
          });
        }
      }
      if (audible) {
        const clipped = (record.audio?.clipping || []).filter(c => c.end > srcIn && c.start < srcOut);
        if (clipped.length) {
          const a = this.toTimeline(clip, Math.max(srcIn, clipped[0].start));
          issues.push({ severity: 'warning', code: 'SOURCE_AUDIO_CLIPPING', category: 'audio', clipId: clip.id, timeRange: [r2(a), r2(a + 0.3)], message: `O áudio de origem do clipe "${clip.id}" está saturado em ${clipped.length} ponto(s) (primeiro em ${a.toFixed(2)}s).` });
        }
        const peak = record.audio?.loudness?.truePeakDbfs;
        const vol = (clip.audio?.volume ?? 1) * (track.volume ?? 1);
        const over = Number.isFinite(peak) ? peak + 20 * Math.log10(Math.max(1e-6, vol)) : -Infinity;
        // mixagem em ponto flutuante + limitador de pico no master: até ~3 dB acima é contido pelo limitador
        // (picos curtos de fala), não distorce; acima disso o limitador passa a achatar a voz de forma audível
        const limited = timeline.settings?.audioNormalize && timeline.settings?.clippingProtection !== false;
        if (limited && vol > 1.05 && over > 0.5 && over <= 3.5) {
          issues.push({ severity: 'info', code: 'VOICE_PEAK_LIMITED', category: 'audio', clipId: clip.id, timeRange: range, message: `Volume ${vol.toFixed(2)}x no clipe "${clip.id}": pico ${r2(over)} dB acima de 0 dBFS antes do master; o limitador contém (mixagem em ponto flutuante).` });
        } else if (Number.isFinite(peak) && vol > 1.05 && over > 0.5) {
          issues.push({ severity: 'warning', code: 'VOLUME_TOO_HIGH', category: 'audio', clipId: clip.id, timeRange: range, message: `Volume ${vol.toFixed(2)}x no clipe "${clip.id}" leva o pico (${peak} dBFS na origem) acima de 0 dBFS: vai distorcer.`, suggestedOperation: { type: 'setClip', clipId: clip.id, props: { audio: { volume: r2(Math.max(0.1, 10 ** ((-1 - peak) / 20) / (track.volume ?? 1))) } } } });
        }
        if (speechTrack) {
          for (const s of record.audio?.silences || []) {
            const a = Math.max(srcIn, s.start), b = Math.min(srcOut, s.end);
            if (b - a < 2) continue;
            const t0 = this.toTimeline(clip, a), t1 = this.toTimeline(clip, b);
            const covered = timeline.clips.some(o => o.id !== clip.id && o.type === 'audio' && !o.audio?.muted && o.start <= t0 + 0.1 && o.start + o.duration >= t1 - 0.1);
            if (!covered) issues.push({ severity: 'warning', code: 'UNPLANNED_SILENCE', category: 'audio', clipId: clip.id, timeRange: [r2(t0), r2(t1)], message: `Silêncio de ${(t1 - t0).toFixed(1)}s dentro do clipe "${clip.id}" (${t0.toFixed(2)}–${t1.toFixed(2)}s) sem música ou outro áudio por baixo.` });
          }
        }
      }
      if (track && compositor.VISUAL_TRACK_TYPES.includes(track.type) && !track.hidden) {
        for (const [list, code, label] of [[record.visual?.black, 'SOURCE_BLACK_FRAMES', 'quadros pretos'], [record.visual?.frozen, 'SOURCE_FROZEN_FRAMES', 'imagem congelada']]) {
          for (const b of list || []) {
            const a = Math.max(srcIn, b.start), e = Math.min(srcOut, b.end);
            if (e - a < 0.4) continue;
            issues.push({ severity: code === 'SOURCE_BLACK_FRAMES' ? 'warning' : 'info', code, category: 'visual', clipId: clip.id, timeRange: [r2(this.toTimeline(clip, a)), r2(this.toTimeline(clip, e))], message: `O clipe "${clip.id}" usa um trecho com ${label} na origem (${a.toFixed(2)}–${e.toFixed(2)}s de "${clip.mediaName}").` });
          }
        }
      }
    }
  }

  // Ritmo visual (heurística derivada do Herk: short-form ≤ ~2,2 s sem evento visual;
  // long-form ≤ 30 s no início e ≤ 45 s no corpo sem beat). Eventos: cortes/entradas de
  // clipes visuais, gráficos/composições/textos (não legendas) e keyframes de transform.
  pacingChecks(timeline, picture, issues) {
    const dur = Number(timeline.duration) || 0;
    if (dur < 6) return;
    const vertical = Number(timeline.settings?.height) > Number(timeline.settings?.width);
    const short = vertical || dur <= 90;
    const events = new Set([0, dur]);
    const add = t => { if (Number.isFinite(t) && t > 0 && t < dur) events.add(Math.round(t * 100) / 100); };
    const captionTracks = new Set(timeline.tracks.filter(t => t.type === 'caption').map(t => t.id));
    for (const c of timeline.clips) {
      if (captionTracks.has(c.trackId) || c.type === 'caption') continue;
      const visual = picture.includes(c) || ['text', 'title', 'graphic', 'motion', 'composition', 'image', 'shape'].includes(c.type);
      if (!visual) continue;
      add(c.start); add(c.start + (c.duration || 0));
      for (const k of Object.values(c.keyframes || {}).flat()) if (k && Number.isFinite(k.time)) add(c.start + k.time);
      for (const k of (c.transform?.keyframes || [])) if (k && Number.isFinite(k.time)) add(c.start + k.time);
      // cena motion: os beats internos (revelações, contador) são eventos visuais, como no sound design
      if (c.type === 'motion' && c.graph) {
        try { for (const cue of require('../../engine/motion-graph').soundCues(c.graph, c.duration)) add(c.start + cue.t); } catch { /* grafo inválido: só início/fim */ }
      }
    }
    const times = [...events].sort((a, b) => a - b);
    let reported = 0;
    for (let i = 1; i < times.length && reported < 10; i++) {
      const gap = times[i] - times[i - 1];
      const limit = short ? 2.2 * (vertical ? 1 : 2.5) : (times[i - 1] < 60 ? 30 : 45);
      if (gap <= limit) continue;
      reported++;
      issues.push({ severity: 'info', code: 'VISUAL_PACING_GAP', category: 'pacing', timeRange: [times[i - 1], times[i]],
        message: `${gap.toFixed(1)} s sem evento visual (corte, gráfico, zoom ou keyframe); limite de referência ${limit.toFixed(1)} s para ${short ? (vertical ? 'short vertical' : 'vídeo curto') : 'long-form'}.`,
        suggestedFix: 'Considere um punch-in (camera focus), B-roll, lower third ou card no tópico; ignore se a pausa visual for intencional.' });
    }
  }

  async analyzeProject(projectId) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const project = storage.getProject(id);
    const timeline = timelineEngine.getTimeline(id);
    const medias = await mediaService.listMedia(id);
    const mediaMap = new Map(medias.map(m => [m.name, m]));
    const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));

    const issues = [];
    const visualTracks = timeline.tracks.filter(t => t.type === 'video' || t.type === 'overlay');
    const mainClips = timeline.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start);
    const brollClips = timeline.clips.filter(c => c.trackId === 'v2');
    const overlayClips = timeline.clips.filter(c => c.trackId === 'ov1');
    const captionClips = timeline.clips.filter(c => trackMap.get(c.trackId)?.type === 'caption').sort((a, b) => a.start - b.start);
    const musicClips = timeline.clips.filter(c => trackMap.get(c.trackId)?.role === 'music');
    const picture = timeline.clips.filter(c => visualTracks.some(t => t.id === c.trackId)).sort((a, b) => a.start - b.start);

    if (picture.length === 0) {
      issues.push({ severity: 'error', code: 'EMPTY_MAIN_TRACK', category: 'timeline', timeRange: [0, 0], message: 'Nenhuma faixa de vídeo possui clipes.', suggestedFix: 'Aplique um plano (creative_plan_apply) ou adicione clipes com timeline_apply_operations.' });
    }

    // 1. Buracos de imagem: instantes sem nenhum clipe visual em faixas de vídeo/sobreposição
    let cursor = 0;
    for (const clip of picture) {
      if (clip.start - cursor > 0.08) {
        issues.push({
          severity: 'error', code: 'TIMELINE_GAP', category: 'continuity', timeRange: [r2(cursor), r2(clip.start)], clipId: clip.id,
          message: `Buraco de ${(clip.start - cursor).toFixed(2)}s sem imagem (quadro preto) entre ${cursor.toFixed(2)}s e ${clip.start.toFixed(2)}s.`,
          suggestedOperation: mainClips.some(c => c.id === clip.id) ? { type: 'packTrack', trackId: 'v1' } : { type: 'move', clipId: clip.id, start: r2(cursor) }
        });
      }
      cursor = Math.max(cursor, clip.start + clip.duration);
    }

    // 2. Sobreposição indevida na mesma faixa
    for (const track of timeline.tracks) {
      if (track.type === 'caption') continue;
      const list = timeline.clips.filter(c => c.trackId === track.id).sort((a, b) => a.start - b.start);
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1], cur = list[i];
        const over = prev.start + prev.duration - cur.start;
        if (over > 0.05 && track.type !== 'audio') issues.push({ severity: 'error', code: 'CLIP_OVERLAP', category: 'continuity', clipId: cur.id, relatedClipId: prev.id, timeRange: [r2(cur.start), r2(cur.start + over)], message: `Os clipes "${prev.id}" e "${cur.id}" se sobrepõem por ${over.toFixed(2)}s na faixa ${track.id}; só um deles aparece/toca corretamente.`, suggestedOperation: { type: 'move', clipId: cur.id, start: r2(prev.start + prev.duration) } });
      }
    }

    // 3. Arquivos e limites da mídia de origem
    let compositions = null;
    for (const clip of timeline.clips) {
      const range = [clip.start, r2(clip.start + clip.duration)];
      if (clip.compositionId) {
        if (!compositions) { try { compositions = require('../creative/motion-service').motionService.listCompositions(id); } catch { compositions = []; } }
        if (!compositions.some(c => c.id === clip.compositionId)) issues.push({ severity: 'error', code: 'MISSING_COMPOSITION', category: 'media', clipId: clip.id, timeRange: range, message: `O clipe "${clip.id}" referencia a composição inexistente "${clip.compositionId}".` });
      } else if (clip.mediaName && (clip.type === 'media' || clip.type === 'audio')) {
        const m = mediaMap.get(clip.mediaName);
        if (!m) {
          issues.push({ severity: 'error', code: 'MISSING_MEDIA_FILE', category: 'media', clipId: clip.id, timeRange: range, message: `O clipe "${clip.id}" referencia a mídia inexistente "${clip.mediaName}".` });
        } else if (m.duration > 0 && !m.isImage && !clip.audio?.loop && clip.outPoint > m.duration + 0.15) {
          issues.push({ severity: 'warning', code: 'CLIP_EXCEEDS_SOURCE_DURATION', category: 'media', clipId: clip.id, timeRange: range, message: `O clipe "${clip.id}" termina em ${clip.outPoint.toFixed(2)}s na origem, mas "${clip.mediaName}" tem apenas ${m.duration.toFixed(2)}s.`, suggestedOperation: { type: 'trim', clipId: clip.id, duration: Math.max(0.2, Math.round((m.duration - clip.inPoint) * 1000) / 1000) } });
        }
      }
      if (clip.duration < 0.25 && clip.type !== 'caption' && clip.type !== 'audio' && timeline.tracks.find(t => t.id === clip.trackId)?.type !== 'audio') {
        issues.push({ severity: 'warning', code: 'FLASH_CUT_TOO_SHORT', category: 'pacing', clipId: clip.id, timeRange: range, message: `Clipe "${clip.id}" dura apenas ${clip.duration.toFixed(2)}s e pode parecer um corte piscante involuntário.` });
      }
    }

    // 4. Legendas: sobreposição e velocidade de leitura
    for (let i = 0; i < captionClips.length; i++) {
      const cap = captionClips[i];
      const text = String(cap.text || '');
      const range = [cap.start, r2(cap.start + cap.duration)];
      const cps = cap.duration > 0 ? text.length / cap.duration : 0;
      if (cps > 25) issues.push({ severity: 'warning', code: 'CAPTION_CPS_TOO_HIGH', category: 'legibility', clipId: cap.id, timeRange: range, message: `Legenda "${cap.id}" exige ${cps.toFixed(1)} caracteres/s (recomendado ≤ 22).` });
      if (text.length > 90) issues.push({ severity: 'info', code: 'CAPTION_TEXT_LONG', category: 'legibility', clipId: cap.id, timeRange: range, message: `Legenda "${cap.id}" tem ${text.length} caracteres em um único bloco; considere dividir.` });
      if (i > 0) {
        const prev = captionClips[i - 1];
        if (prev.trackId === cap.trackId && cap.start < prev.start + prev.duration - 0.05) {
          issues.push({ severity: 'error', code: 'CAPTION_OVERLAP', category: 'legibility', clipId: cap.id, relatedClipId: prev.id, timeRange: [cap.start, r2(prev.start + prev.duration)], message: `As legendas "${prev.id}" e "${cap.id}" se sobrepõem em ${cap.start.toFixed(2)}s.`, suggestedOperation: { type: 'trimEdge', clipId: prev.id, edge: 'right', to: r2(cap.start - 0.02) } });
        }
      }
      if (timeline.duration > 0 && cap.start >= timeline.duration - 0.01) issues.push({ severity: 'warning', code: 'CAPTION_AFTER_END', category: 'legibility', clipId: cap.id, timeRange: range, message: `Legenda "${cap.id}" começa depois do fim da imagem.` });
    }

    // 5. Texto: enquadramento, tamanho, contraste e colisões
    const textBoxes = this.textChecks(timeline, issues);
    try { await this.captionOverlayChecks(id, timeline, textBoxes || [], issues); } catch {}
    this.pacingChecks(timeline, picture, issues);

    // 6. Áudio
    if (musicClips.length > 0 && !timeline.settings?.audioDucking?.enabled) {
      const voice = timeline.clips.some(c => { const t = trackMap.get(c.trackId); return t && !['music', 'sfx'].includes(t.role) && c.mediaName && !c.audio?.muted && mediaMap.get(c.mediaName)?.audio; });
      if (voice) issues.push({ severity: 'warning', code: 'MUSIC_WITHOUT_DUCKING', category: 'audio', timeRange: [0, timeline.duration], message: 'Há trilha musical e fala, mas o ducking automático está desativado; a música pode encobrir a voz.', suggestedOperation: { type: 'configureDucking', enabled: true, reductionDb: -15 } });
    }
    const audible = timeline.clips.filter(c => {
      const t = trackMap.get(c.trackId);
      const m = mediaMap.get(c.mediaName);
      return t && !t.muted && !c.muted && !c.audio?.muted && m?.audio && (!c.freeze || c.audio?.playDuringFreeze) && (!c.speedRamp || !c.audio?.muteOnSpeedRamp);
    }).sort((a, b) => a.start - b.start);
    if (audible.length && timeline.duration > 0) {
      let at = 0;
      const gaps = [];
      for (const c of audible) { if (c.start - at > 1.5) gaps.push([at, c.start]); at = Math.max(at, c.start + c.duration); }
      if (timeline.duration - at > 1.5) gaps.push([at, timeline.duration]);
      for (const [a, b] of gaps) issues.push({ severity: 'warning', code: 'NO_AUDIO', category: 'audio', timeRange: [r2(a), r2(b)], message: `Nenhum áudio entre ${a.toFixed(2)}s e ${b.toFixed(2)}s (${(b - a).toFixed(1)}s de silêncio total).` });
    }
    for (const c of timeline.clips) {
      const t = trackMap.get(c.trackId);
      if (!t || t.muted || !mediaMap.get(c.mediaName)?.audio || c.muted || c.audio?.muted) continue;
      if (c.freeze && !c.audio?.playDuringFreeze) {
        issues.push({
          severity: 'info',
          code: 'AUDIO_MUTED_FREEZE_FRAME',
          category: 'audio',
          clipId: c.id,
          timeRange: [c.start, r2(c.start + c.duration)],
          message: `O clipe "${c.id}" está em quadro congelado: o áudio permanece silenciado a menos que audio.playDuringFreeze seja habilitado.`
        });
      } else if (c.speedRamp && c.audio?.muteOnSpeedRamp) {
        issues.push({
          severity: 'info',
          code: 'AUDIO_DROPPED_SPEED_RAMP',
          category: 'audio',
          clipId: c.id,
          timeRange: [c.start, r2(c.start + c.duration)],
          message: `O clipe "${c.id}" usa rampa de velocidade com audio.muteOnSpeedRamp ativado: o áudio original não é exportado.`
        });
      }
    }

    // 7. Cortes e áudio confrontados com a análise das mídias
    try { this.sourceChecks(id, timeline, issues); } catch {}

    // 8. Mixagem voz primeiro: voz efetiva, efeitos e trilha relativos à voz (loudness medida, BS.1770)
    let mix = null;
    // as medições de loudness que a checagem lê de forma síncrona são feitas antes, fora da thread principal
    try { await require('../audio/audio-balance').warm(id, timeline); } catch {}
    try { mix = require('../audio/mix-check').timelineMix(id, timeline); issues.push(...mix.issues); } catch {}
    // 8b. Prontidão sonora por formato: SFX, trilha, inserts mudos e densidade (o export não deve sair mudo)
    try { issues.push(...require('../audio/sound-design-service').soundDesignService.audit(id).issues); } catch {}
    // 8c. Retenção e estrutura (gancho, capítulos, ritmo, CTA): informativo aqui; a auditoria completa é a tool retention
    try { const rr = require('../direction/retention').retention.readiness(id); issues.push(...rr.warnings.map(w => ({ severity: 'info', code: `RETENTION_${w.code}`, category: 'retention', timeRange: w.timeRange, message: w.message, fix: w.fix ? `${w.fix.tool}${w.fix.action ? ` action=${w.fix.action}` : ''}${w.fix.hint ? `: ${w.fix.hint}` : ''}` : 'retention action=audit' }))); } catch {}
    // 9. Tempo de leitura medido nos renders das composições/mundos (texto que some antes de dar para ler)
    try { const rd = require('../creative/creative-engine').creativeEngine.timelineReadability(id); if (rd) issues.push(...rd.issues); } catch {}
    // 10. Clipe de composição tocando um render antigo (houve render novo, mas o clipe não foi atualizado)
    try {
      const { creativeEngine } = require('../creative/creative-engine');
      for (const c of timeline.clips.filter(x => x.compositionId)) {
        let spec = null; try { spec = creativeEngine.get(id, c.compositionId); } catch {}
        if (spec?.renderedMediaName && c.mediaName && spec.renderedMediaName !== c.mediaName) issues.push({ severity: 'warning', code: 'COMPOSITION_CLIP_OUTDATED', category: 'timeline', clipId: c.id, timeRange: [r2(c.start), r2(c.start + c.duration)], message: `O clipe usa um render antigo de "${c.compositionId}" (${c.mediaName}); o render atual é ${spec.renderedMediaName}. Revise e atualize (creative_composition action=review + refresh) antes de exportar.` });
      }
    } catch {}

    issues.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.timeRange?.[0] ?? 0) - (b.timeRange?.[0] ?? 0));
    const errorCount = issues.filter(i => i.severity === 'error').length;
    const warningCount = issues.filter(i => i.severity === 'warning').length;
    const byCategory = {};
    for (const i of issues) byCategory[i.category || 'other'] = (byCategory[i.category || 'other'] || 0) + 1;

    const report = {
      kind: 'project_timeline_qa',
      projectId: id,
      revision: timeline.revision,
      analyzedAt: new Date().toISOString(),
      passed: errorCount === 0,
      disclaimer: 'Verificação técnica determinística (continuidade, mídia, legibilidade, áudio). Não mede retenção nem qualidade criativa.',
      metrics: {
        timelineDuration: timeline.duration,
        targetDurationSeconds: project?.targetDurationSeconds || null,
        mainClipCount: mainClips.length,
        brollClipCount: brollClips.length,
        overlayClipCount: overlayClips.length,
        captionCount: captionClips.length,
        musicClipCount: musicClips.length,
        avgShotDurationSeconds: mainClips.length ? r2(mainClips.reduce((acc, c) => acc + c.duration, 0) / mainClips.length) : 0,
        errorCount,
        warningCount,
        infoCount: issues.length - errorCount - warningCount,
        issuesByCategory: byCategory
      },
      issues
    };

    await fsp.writeFile(this.getReportFilePath(id), JSON.stringify(report, null, 2), 'utf8');
    return report;
  }

  /** Localiza o arquivo renderizado: por jobId, por nome, ou o MP4 mais recente do projeto. */
  resolveExport(id, { exportFileName = null, jobId = null } = {}) {
    const paths = storage.projectPaths(id);
    let job = null;
    if (jobId) {
      job = (storage.getState().jobs || []).find(j => j.id === jobId && j.projectId === id) || null;
      if (!job) throw new Error(`Job de render não encontrado neste projeto: ${jobId}`);
      if (job.status !== 'completed' || !job.outputName) throw new Error(`O job ${jobId} ainda não gerou arquivo (status: ${job.status}).`);
      exportFileName = job.outputName;
    }
    let target = null;
    // Custom desktop destinations are validated when the render job is created.
    // Resolve only that registered output, never a caller-supplied absolute path.
    if (job?.outputPath && /\.mp4$/i.test(job.outputPath) && fs.existsSync(job.outputPath)) {
      target = job.outputPath;
    }
    if (exportFileName) {
      for (const dir of [paths.exports, paths.legacyOutputs]) {
        const candidate = path.join(dir, path.basename(exportFileName));
        if (!target && fs.existsSync(candidate)) { target = candidate; break; }
      }
    } else if (fs.existsSync(paths.exports)) {
      const files = fs.readdirSync(paths.exports).filter(f => f.endsWith('.mp4'));
      files.sort((a, b) => fs.statSync(path.join(paths.exports, b)).mtimeMs - fs.statSync(path.join(paths.exports, a)).mtimeMs);
      if (files.length) target = path.join(paths.exports, files[0]);
    }
    if (!target) throw new Error('Nenhum arquivo MP4 renderizado encontrado para inspeção. Gere um com render_preview ou render_export.');
    if (!job) job = (storage.getState().jobs || []).find(j => j.outputName === path.basename(target)) || null;
    return { target, job };
  }

  /**
   * Inspeciona um arquivo renderizado (preview ou exportação final). Compatível com a assinatura
   * antiga analyzeExport(projectId, exportFileName).
   */
  async analyzeExport(projectId, options = null) {
    const id = safeId(projectId);
    const opts = typeof options === 'string' ? { exportFileName: options } : options || {};
    const paths = storage.projectPaths(id);
    const { target: targetFile, job } = this.resolveExport(id, opts);
    const timeline = timelineEngine.getTimeline(id);
    const offset = job?.range?.start || 0; // previews parciais: converte tempos do arquivo para tempos da timeline
    const expected = job?.range ? job.range.end - job.range.start : (!job || job.revision === timeline.revision ? timeline.duration : null);

    const probeInfo = await mediaService.probeFile(targetFile);
    const blackIntervals = [];
    const silentIntervals = [];
    let integratedLufs = null;
    let truePeakDbfs = null;
    let analysisFailed = false;

    try {
      const args = ['-hide_banner', '-nostats', '-i', targetFile];
      if (probeInfo.video) args.push('-vf', 'blackdetect=d=0.5:pix_th=0.05');
      if (probeInfo.audio) args.push('-af', 'silencedetect=noise=-45dB:d=1.2,ebur128=peak=true');
      args.push('-f', 'null', '-');
      const { stderr } = await runExecutable('ffmpeg', args, { timeout: 10 * 60 * 1000 });
      let silStart = null;
      let inSummary = false;
      for (const line of stderr.split(/\r?\n/)) {
        let m;
        if ((m = /black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/.exec(line))) blackIntervals.push({ start: +m[1], end: +m[2], duration: +m[3] });
        else if ((m = /silence_start:\s*(-?[0-9.]+)/.exec(line))) silStart = Math.max(0, +m[1]);
        else if ((m = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/.exec(line))) { silentIntervals.push({ start: silStart ?? Math.max(0, +m[1] - +m[2]), end: +m[1], duration: +m[2] }); silStart = null; }
        else if (/Summary:/.test(line)) inSummary = true;
        else if (inSummary && (m = /\bI:\s*(-?[0-9.]+)\s*LUFS/.exec(line))) integratedLufs = +m[1];
        else if (inSummary && (m = /Peak:\s*(-?[0-9.]+)\s*dBFS/.exec(line))) truePeakDbfs = +m[1];
      }
      if (silStart !== null && probeInfo.duration > silStart + 1.2) silentIntervals.push({ start: silStart, end: probeInfo.duration, duration: r2(probeInfo.duration - silStart) });
    } catch {
      analysisFailed = true;
    }

    // quadros de inspeção distribuídos pelo arquivo (também devolvidos como folha de contato aos agentes)
    const qaFramesDir = path.join(paths.exports, 'qa-frames');
    await fsp.mkdir(qaFramesDir, { recursive: true });
    const sampleFrames = [];
    const count = Math.max(3, Math.min(12, Math.round(Number(opts.frames) || 6)));
    if (probeInfo.video && probeInfo.duration > 0) {
      for (let i = 0; i < count; i++) {
        const t = Math.max(0, Math.min(probeInfo.duration - 0.05, +(probeInfo.duration * (i + 0.5) / count).toFixed(2)));
        const fname = `${path.basename(targetFile, '.mp4')}-qa-${i + 1}.jpg`;
        const fpath = path.join(qaFramesDir, fname);
        try {
          await runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', targetFile, '-frames:v', '1', '-vf', 'scale=640:-2', fpath], { timeout: 20000 });
          sampleFrames.push({ index: i + 1, timestamp: t, timelineTime: r2(t + offset), fileName: fname, path: fpath });
        } catch {}
      }
    }

    const issues = [];
    const tr = (a, b) => [r2(a + offset), r2(b + offset)];
    if (!(probeInfo.duration > 0) || !probeInfo.video) {
      issues.push({ severity: 'error', code: 'EXPORT_INVALID', category: 'export', timeRange: [0, 0], message: 'O arquivo renderizado não contém um fluxo de vídeo válido.' });
    }
    if (analysisFailed) issues.push({ severity: 'warning', code: 'EXPORT_ANALYSIS_FAILED', category: 'export', timeRange: [0, 0], message: 'Não foi possível medir quadros pretos e áudio do arquivo (FFmpeg falhou); as verificações do arquivo ficaram incompletas.' });
    if (expected !== null && probeInfo.duration > 0 && Math.abs(probeInfo.duration - expected) > Math.max(0.25, expected * 0.01)) {
      issues.push({ severity: 'error', code: 'EXPORT_DURATION_MISMATCH', category: 'export', timeRange: tr(0, probeInfo.duration), message: `O arquivo tem ${probeInfo.duration.toFixed(2)}s, mas o esperado era ${expected.toFixed(2)}s.` });
    }
    if (job && job.revision && job.revision !== timeline.revision) {
      issues.push({ severity: 'info', code: 'EXPORT_OUTDATED', category: 'export', timeRange: [0, 0], message: `O arquivo foi renderizado na ${job.revision}; a timeline atual está na ${timeline.revision}. Renderize novamente para refletir as últimas alterações.` });
    }
    const intel = this.intel();
    for (const b of blackIntervals) {
      const [a, e] = tr(b.start, b.end);
      // preto esperado quando a própria origem é preta naquele trecho
      const src = timeline.clips.find(c => c.trackId === 'v1' && c.mediaName && c.start <= a + 0.05 && c.start + c.duration >= e - 0.05);
      const rec = src ? intel.loadRecord(id, src.mediaName) : null;
      const srcA = src ? src.inPoint + (a - src.start) * (src.speed || 1) : 0;
      const fromSource = Boolean(rec?.visual?.black?.some(x => x.start <= srcA + 0.3 && x.end >= srcA + 0.1));
      issues.push({ severity: fromSource ? 'warning' : 'error', code: 'EXPORT_BLACK_FRAMES', category: 'visual', clipId: src?.id, timeRange: [a, e], message: `Quadros pretos de ${a.toFixed(2)}s a ${e.toFixed(2)}s no arquivo renderizado${fromSource ? ' (a mídia de origem já é preta nesse trecho)' : src ? '' : ' (não há clipe na faixa principal nesse intervalo)'}.` });
    }
    const timelineHasAudio = timeline.clips.some(c => c.mediaName && !c.audio?.muted && mediaService.lookupMediaSync(id, c.mediaName)?.audio);
    if (!probeInfo.audio && timelineHasAudio) issues.push({ severity: 'error', code: 'EXPORT_MISSING_AUDIO', category: 'audio', timeRange: tr(0, probeInfo.duration || 0), message: 'A timeline tem áudio, mas o arquivo renderizado não possui faixa de áudio.' });
    for (const s of silentIntervals) {
      const [a, e] = tr(s.start, s.end);
      issues.push({ severity: 'warning', code: 'EXPORT_SILENCE', category: 'audio', timeRange: [a, e], message: `Silêncio de ${s.duration.toFixed(1)}s no arquivo renderizado (${a.toFixed(2)}–${e.toFixed(2)}s).` });
    }
    if (truePeakDbfs !== null && truePeakDbfs > -0.1) issues.push({ severity: 'warning', code: 'EXPORT_AUDIO_CLIPPING', category: 'audio', timeRange: tr(0, probeInfo.duration || 0), message: `Pico verdadeiro de ${truePeakDbfs} dBFS: o áudio do arquivo está saturando.` });
    if (integratedLufs !== null && integratedLufs > -9) issues.push({ severity: 'warning', code: 'EXPORT_TOO_LOUD', category: 'audio', timeRange: tr(0, probeInfo.duration || 0), message: `Volume integrado de ${integratedLufs} LUFS: excessivo (plataformas normalizam em torno de -14 LUFS).` });
    if (integratedLufs !== null && integratedLufs < -30 && integratedLufs > -70) issues.push({ severity: 'warning', code: 'EXPORT_TOO_QUIET', category: 'audio', timeRange: tr(0, probeInfo.duration || 0), message: `Volume integrado de ${integratedLufs} LUFS: muito baixo.` });

    // o que realmente se ouve: picos do arquivo acima do nível típico da fala
    let exportMix = null;
    if (probeInfo.audio && !analysisFailed) {
      try {
        // decodificado fora da thread principal (até 15 min de áudio): síncrono, travava o servidor por segundos
        const buf = await require('../audio/audio-levels').decodeAsync(targetFile, { maxSeconds: 900 });
        exportMix = buf ? require('../audio/mix-check').exportSpikes(id, targetFile, { offset, tl: timeline, buf }) : null;
        if (exportMix) issues.push(...exportMix.issues);
      } catch {}
    }

    const timelineQa = await this.analyzeProject(id);
    const allIssues = [...issues, ...timelineQa.issues].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.timeRange?.[0] ?? 0) - (b.timeRange?.[0] ?? 0));
    const blockingErrors = allIssues.filter(i => i.severity === 'error');
    let bytes = null;
    try { bytes = fs.statSync(targetFile).size; } catch {}
    const combinedReport = {
      kind: 'export_and_timeline_qa',
      projectId: id,
      exportFileName: path.basename(targetFile),
      exportPath: targetFile,
      exportKind: job?.kind || (/-preview-/.test(targetFile) ? 'preview' : 'export'),
      jobId: job?.id || null,
      range: job?.range || null,
      revision: timeline.revision,
      renderedRevision: job?.revision || null,
      analyzedAt: new Date().toISOString(),
      passed: blockingErrors.length === 0 && probeInfo.duration > 0,
      validVideo: Boolean(probeInfo.duration > 0 && probeInfo.video),
      disclaimer: timelineQa.disclaimer,
      exportProbe: { ...probeInfo, bytes },
      exportAudio: { integratedLufs, truePeakDbfs, silentIntervals, speechMomentaryMedianLufs: exportMix?.speechMomentaryMedianLufs ?? null, spikes: exportMix?.spikes || [] },
      blackIntervals,
      sampleFrames,
      metrics: { ...timelineQa.metrics, errorCount: blockingErrors.length, warningCount: allIssues.filter(i => i.severity === 'warning').length },
      timelineQa: { revision: timelineQa.revision, passed: timelineQa.passed, issueCount: timelineQa.issues.length },
      issues: allIssues
    };

    await fsp.writeFile(this.getReportFilePath(id), JSON.stringify(combinedReport, null, 2), 'utf8');
    return combinedReport;
  }

  async getReport(projectId) {
    const file = this.getReportFilePath(projectId);
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    return this.analyzeProject(projectId);
  }
}

const qaService = new QAService();

module.exports = {
  qaService,
  QAService
};
