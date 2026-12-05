'use strict';
/**
 * Edição pela transcrição (painel "Transcrição" e ferramenta MCP transcript_edit).
 *
 * O texto é o que a timeline TOCA: as palavras de cada clipe de fala no tempo da timeline, em ordem
 * (review-evidence.editedWords). Apagar palavras vira a operação removeTimeRanges — corte em todas as
 * faixas com ripple sincronizado, numa transação (um desfazer) — com as bordas ajustadas à fala:
 *   - a pausa que fica na emenda é a maior das duas (antes e depois do trecho), até 0,45 s;
 *   - o corte para 30 ms antes do ataque da próxima palavra e começa 20 ms depois do fim da anterior;
 *   - trechos encostados viram um só.
 * As hesitações vêm de speech-editing (as mesmas regras de speech_find_edit_candidates), levadas da
 * mídia de origem para o tempo da timeline pelos clipes que tocam aquele trecho.
 */
const { timelineEngine } = require('../timeline/timeline-engine');
const compositor = require('../../engine/compositor');
const { speechEditingService: speech } = require('./speech-editing');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const { reviewEvidence } = require('../review/review-evidence');

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const JOIN_MAX = 0.45, ATTACK = 0.03, RELEASE = 0.02;
const WORD_MARKS = new Set(['filler', 'stutter', 'false_start_word', 'discourse_marker']);
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };

/** Palavras da timeline, na ordem em que tocam. */
function words(projectId, timeline = timelineEngine.getTimeline(projectId)) {
  const tl = { ...timeline, projectId };
  return reviewEvidence.editedWords(tl).map((w, i) => ({ i, text: w.text, start: w.start, end: w.end, clipId: w.clipId, mediaName: w.mediaName, src: r3(w.srcStart), src1: r3(w.srcEnd), p: w.p == null ? null : Math.round(w.p * 100) / 100 }));
}

/** Trecho da mídia de origem → trechos da timeline (um por clipe que toca aquele trecho). */
function sourceToTimeline(timeline, mediaName, s0, s1, clipIds = null) {
  const out = [];
  for (const c of timeline.clips) {
    if (c.mediaName !== mediaName || c.type === 'caption' || (clipIds && !clipIds.has(c.id))) continue;
    const a = c.inPoint || 0, b = a + compositor.sourceSpan(c);
    const lo = Math.max(a, s0), hi = Math.min(b, s1);
    if (hi - lo < Math.min(0.04, (s1 - s0) * 0.6)) continue;
    out.push({ clipId: c.id, start: r3(c.start + compositor.localTimeForSource(c, lo)), end: r3(c.start + compositor.localTimeForSource(c, hi)) });
  }
  return out;
}

/** Hesitações, gaguejos e retomadas da fala que a timeline toca, no tempo da timeline. */
function candidates(projectId, timeline, list, { mode = 'all' } = {}) {
  const clipIds = new Set(list.map(w => w.clipId));
  const medias = [...new Set(list.map(w => w.mediaName))];
  const out = [];
  for (const m of medias) {
    let res;
    try { res = speech.candidates(projectId, m); } catch { continue; }
    for (const c of res.candidates) {
      const recommended = c.recommend === 'cut' && c.phraseSafe !== false;
      if (mode === 'recommended' && !recommended) continue;
      if (mode === 'high' && !(recommended && c.confidence === 'high')) continue;
      for (const r of sourceToTimeline(timeline, m, c.cut.start, c.cut.end, clipIds)) {
        out.push({ id: c.id, type: c.type, confidence: c.confidence, recommended, removes: String(c.removes || '').slice(0, 120), keeps: c.keeps ? String(c.keeps).slice(0, 120) : undefined, note: c.note, start: r.start, end: r.end, clipId: r.clipId });
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Parágrafos para leitura: pausa longa, ou fim de frase com pausa, ou parágrafo comprido demais. */
function paragraphs(list) {
  const out = [];
  let cur = null;
  for (const w of list) {
    const prev = cur && list[cur.wordEnd];
    const gap = prev ? w.start - prev.end : 0;
    const sentenceEnd = prev && /[.!?…]$/.test(prev.text);
    if (!cur || gap >= 1.2 || (sentenceEnd && gap >= 0.55) || (sentenceEnd && cur.wordEnd - cur.wordStart > 60)) {
      if (cur) out.push(cur);
      cur = { wordStart: w.i, wordEnd: w.i, start: w.start, end: w.end };
    } else { cur.wordEnd = w.i; cur.end = w.end; }
  }
  if (cur) out.push(cur);
  return out;
}

/** Emendas: onde dois clipes seguidos da mesma gravação pulam um trecho da origem (cortes já feitos). */
function joins(timeline) {
  const byTrack = new Map();
  for (const c of timeline.clips) if (c.mediaName && c.type !== 'caption' && !c.linkedTo && c.mediaKind !== 'image') (byTrack.get(c.trackId) || byTrack.set(c.trackId, []).get(c.trackId)).push(c);
  const out = [];
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      if (a.mediaName !== b.mediaName || Math.abs(a.start + a.duration - b.start) > 0.02) continue;
      const skipped = (b.inPoint || 0) - ((a.inPoint || 0) + compositor.sourceSpan(a));
      if (skipped > 0.05) out.push({ at: r3(b.start), skipped: r3(skipped), clipId: b.id });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Tudo o que o painel mostra (e o agente lê): palavras, parágrafos, marcas e o estado da transcrição. */
function get(projectId, { includeCandidates = true } = {}) {
  const timeline = timelineEngine.getTimeline(projectId);
  const list = words(projectId, timeline);
  const speechClips = timeline.clips.filter(c => c.mediaName && c.type !== 'caption' && c.mediaKind !== 'image' && !c.linkedAudioId);
  const medias = [...new Set(speechClips.map(c => c.mediaName))].map(name => {
    let rec = null; try { rec = mi.loadRecord(projectId, name); } catch {}
    const info = timeline.clips.find(c => c.mediaName === name);
    return { mediaName: name, kind: info?.mediaKind || null, transcribed: Boolean(rec?.transcript?.available), hasAudio: rec?.info ? rec.info.hasAudio !== false : null, words: rec?.transcript?.wordCount || 0, reason: rec?.transcript && !rec.transcript.available ? rec.transcript.reason || null : null };
  });
  const job = mi.activeJob ? mi.activeJob(projectId) : null;
  const marks = includeCandidates ? candidates(projectId, timeline, list) : [];
  const recommended = marks.filter(m => m.recommended);
  return {
    revision: timeline.revision, duration: timeline.duration,
    words: list, paragraphs: paragraphs(list), joins: joins(timeline),
    marks: marks.map(m => ({ ...m, words: list.filter(w => w.start + (w.end - w.start) / 2 >= m.start && w.start + (w.end - w.start) / 2 <= m.end).map(w => w.i), wordLevel: WORD_MARKS.has(m.type) })),
    fillers: { count: recommended.length, seconds: r3(recommended.reduce((s, m) => s + m.end - m.start, 0)) },
    medias, transcribing: job ? { id: job.id, status: job.status, progress: job.progress ?? null, items: (job.items || []).map(i => ({ mediaName: i.mediaName, status: i.status, progress: i.progress })) } : null
  };
}

/**
 * Trechos a cortar a partir de palavras. Cada trecho pedido é ajustado às bordas da fala: começa depois
 * da palavra anterior e para antes da próxima, deixando na emenda a maior das duas pausas (até 0,45 s).
 */
function snapRanges(list, ranges, duration = Infinity) {
  const out = [];
  for (const r of ranges) {
    const a = +r.start, b = +r.end;
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
    const inside = list.filter(w => { const mid = (w.start + w.end) / 2; return mid >= a - 0.005 && mid <= b + 0.005; });
    if (!inside.length) { out.push({ start: r3(a), end: r3(b), text: '' }); continue; } // pausa ou som sem palavra: corta o que foi pedido
    const first = inside[0], last = inside[inside.length - 1];
    const prev = list.filter(w => w.end <= first.start + 0.001 && w.i !== first.i).pop() || null;
    const next = list.find(w => w.start >= last.end - 0.001 && w.i !== last.i) || null;
    const gapBefore = prev ? Math.max(0, first.start - prev.end) : first.start;
    const gapAfter = next ? Math.max(0, next.start - last.end) : Math.max(0, Math.min(1, duration - last.end));
    const keep = Math.min(JOIN_MAX, Math.max(gapBefore, gapAfter));
    const keepBefore = Math.min(gapBefore, keep), keepAfter = Math.min(gapAfter, Math.max(0, keep - keepBefore));
    let start = prev ? Math.max(prev.end + Math.min(RELEASE, gapBefore / 2), first.start - gapBefore + keepBefore) : Math.max(0, first.start - Math.min(keepBefore, 0.05) - 0.02);
    let end = next ? Math.min(next.start - Math.min(ATTACK, gapAfter / 2), last.end + gapAfter - keepAfter) : Math.min(duration, last.end + Math.min(gapAfter, 0.08));
    if (!(end > start + 0.01)) { start = first.start; end = last.end; }
    out.push({ start: r3(start), end: r3(end), text: inside.map(w => w.text).join(' ') });
  }
  out.sort((x, y) => x.start - y.start);
  return out.reduce((acc, r) => { const l = acc[acc.length - 1]; if (l && r.start <= l.end + 0.01) { l.end = Math.max(l.end, r.end); l.text = [l.text, r.text].filter(Boolean).join(' '); } else acc.push({ ...r }); return acc; }, []);
}

/**
 * Apaga palavras: por índices (words, da leitura com aquela revisão), por trechos de tempo (ranges, em
 * bordas de palavra) ou por citação (fromText/toText, ignorando acentos e pontuação).
 */
function remove(projectId, args = {}, { client = 'mcp-client', transport = 'core' } = {}) {
  const timeline = timelineEngine.getTimeline(projectId);
  if (args.expectedRevision && args.expectedRevision !== timeline.revision) fail('REVISION_CONFLICT', 'A timeline mudou desde a leitura do texto. Leia de novo (transcript_edit get).', 409);
  const list = words(projectId, timeline);
  if (!list.length) fail('NO_TRANSCRIPT', 'A timeline não tem fala transcrita. Transcreva a gravação primeiro.');
  let ranges = [];
  if (Array.isArray(args.words) && args.words.length) {
    const idx = [...new Set(args.words.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < list.length))].sort((a, b) => a - b);
    if (!idx.length) fail('INVALID_ARGUMENTS', 'Índices de palavras fora da transcrição.');
    // índices seguidos viram um trecho só
    for (const i of idx) { const l = ranges[ranges.length - 1]; if (l && l.last === i - 1) { l.end = list[i].end; l.last = i; } else ranges.push({ start: list[i].start, end: list[i].end, last: i }); }
  } else if (Array.isArray(args.ranges) && args.ranges.length) ranges = args.ranges.slice(0, 500);
  else if (args.fromText) {
    const seq = q => String(q || '').split(/\s+/).map(require('./speech-editing').token).filter(Boolean);
    const a = seq(args.fromText), b = seq(args.toText);
    const at = (toks, from) => { for (let i = from; i <= list.length - toks.length; i++) if (toks.every((t, j) => require('./speech-editing').token(list[i + j].text) === t)) return i; return -1; };
    const i0 = at(a, 0);
    if (i0 < 0) fail('QUOTE_NOT_FOUND', `"${args.fromText}" não aparece no texto da timeline.`, 404);
    let i1 = i0 + a.length - 1;
    if (b.length) { const j = at(b, i0); if (j < 0) fail('QUOTE_NOT_FOUND', `"${args.toText}" não aparece depois de "${args.fromText}".`, 404); i1 = j + b.length - 1; }
    ranges = [{ start: list[i0].start, end: list[i1].end }];
  } else fail('INVALID_ARGUMENTS', 'Informe words (índices), ranges ou fromText/toText.');
  const cut = snapRanges(list, ranges, timeline.duration);
  if (!cut.length) fail('INVALID_ARGUMENTS', 'Nada para cortar.');
  const seconds = r3(cut.reduce((s, r) => s + r.end - r.start, 0));
  if (args.dryRun) return { dryRun: true, ranges: cut, seconds, revision: timeline.revision };
  const label = cut.length === 1 && cut[0].text ? `“${cut[0].text.slice(0, 48)}${cut[0].text.length > 48 ? '…' : ''}”` : `${cut.length} trechos`;
  const res = timelineEngine.applyOperations(projectId, [{ type: 'removeTimeRanges', ranges: cut.map(({ start, end }) => ({ start, end })) }], { expectedRevision: args.expectedRevision, client, transport, tool: 'transcript_edit', summary: `Texto: cortou ${label} (${seconds}s)` });
  return { ok: true, revision: res.revision, ranges: cut, seconds, duration: res.timeline?.duration ?? timelineEngine.getTimeline(projectId).duration };
}

/** Tira as hesitações recomendadas (ou as de alta confiança) de toda a timeline, numa transação. */
function removeFillers(projectId, args = {}, who = {}) {
  const timeline = timelineEngine.getTimeline(projectId);
  const list = words(projectId, timeline);
  const mode = args.mode === 'high' ? 'high' : 'recommended';
  const found = candidates(projectId, timeline, list, { mode }).filter(m => !args.types || args.types.includes(m.type));
  if (!found.length) return { ok: true, removed: 0, seconds: 0, revision: timeline.revision };
  const ranges = found.map(m => ({ start: m.start, end: m.end }));
  if (args.dryRun) return { dryRun: true, ranges: found, seconds: r3(found.reduce((s, m) => s + m.end - m.start, 0)) };
  // os cortes dos candidatos já respeitam a fala (meio do silêncio): vão direto, sem novo ajuste
  const res = timelineEngine.applyOperations(projectId, [{ type: 'removeTimeRanges', ranges }], { expectedRevision: args.expectedRevision, client: who.client || 'mcp-client', transport: who.transport || 'core', tool: 'transcript_edit', summary: `Texto: ${found.length} hesitação(ões) removida(s)` });
  return { ok: true, removed: found.length, seconds: r3(found.reduce((s, m) => s + m.end - m.start, 0)), revision: res.revision, items: found.map(m => ({ type: m.type, removes: m.removes, start: m.start, end: m.end })) };
}

module.exports = { get, words, remove, removeFillers, snapRanges, candidates, paragraphs, joins, sourceToTimeline };
