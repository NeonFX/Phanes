'use strict';
/**
 * Relatório de sincronia imagem ↔ fala ↔ som de um trecho.
 *
 * Responde, com medições, a perguntas que a revisão por quadros parados não responde:
 *   - as mudanças visuais (cortes, entradas de inserts, picos de movimento medidos no render)
 *     caem no início das frases/palavras que ilustram, antes ou depois? quanto?
 *   - cada efeito sonoro está ancorado num evento (corte, entrada, movimento, palavra) ou solto?
 *   - há sons demais num intervalo, ou o mesmo som repetido em sequência?
 * Limiares são declarados no próprio relatório. Nada aqui ouve o áudio: timbre, adequação e
 * mixagem percebida continuam dependendo de escuta humana (ver notJudged).
 */
const { timelineEngine } = require('../timeline/timeline-engine');
const { fail } = require('../creative/creative-engine');

const r3 = v => Math.round(v * 1000) / 1000;
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const LIMITS = { sfxAnchorEdge: .15, sfxAnchorWord: .12, insertLate: .35, sentenceWindow: 1.5, densityWindow: 10, densityMax: 6, repeatWindow: 20, repeatMax: 3 };

function nearest(list, t, key = x => x) { let best = null; for (const x of list) { const d = key(x) - t; if (!best || Math.abs(d) < Math.abs(best.d)) best = { x, d }; } return best; }

function report(pid, input = {}) {
  const tl = timelineEngine.getTimeline(pid); tl.projectId = pid;
  const start = Number(input.start ?? 0), end = Math.min(tl.duration, Number(input.end ?? tl.duration));
  if (!(end > start)) fail('INVALID_RANGE', 'end > start');
  const tracks = new Map(tl.tracks.map(t => [t.id, t]));
  const words = require('./review-evidence').reviewEvidence.editedWords(tl).filter(w => w.end > start - 2 && w.start < end + 2).sort((a, b) => a.start - b.start);
  const sentences = require('../direction/creative-direction').sentences(words).map(s => s.start);
  // eventos de edição (exatos): entrada/saída de clipes visuais (não legendas)
  const visual = tl.clips.filter(c => { const t = tracks.get(c.trackId); return t && !t.hidden && !['audio', 'caption'].includes(t.type); });
  const edits = [];
  for (const c of visual) {
    const a = c.start, b = c.start + c.duration, base = c.trackId === 'v1';
    if (a > start + 1e-3 && a < end) edits.push({ t: r3(a), type: base ? 'cut' : 'insert-in', clipId: c.id, trackId: c.trackId, compositionId: c.compositionId || undefined });
    if (!base && b > start && b < end - 1e-3) edits.push({ t: r3(b), type: 'insert-out', clipId: c.id, trackId: c.trackId });
  }
  // um corte/entrada escondido sob um clipe opaco de tela cheia numa faixa ACIMA não é mudança de imagem visível
  const order = id => { const i = tl.tracks.findIndex(t => t.id === id); return i < 0 ? 999 : i; };
  const opaque = c => (c.type === 'composition' || c.compositionId || c.type === 'media') && Number(c.transform?.opacity ?? 1) >= .99 && Number(c.transform?.scale ?? 1) >= .999 && !c.disabled;
  for (const e of edits) {
    const above = visual.filter(c => c.id !== e.clipId && order(c.trackId) < order(e.trackId) && opaque(c) && c.start < e.t - .02 && c.start + c.duration > e.t + .02);
    if (above.length) e.coveredBy = above[0].id;
  }
  edits.sort((x, y) => x.t - y.t);
  // eventos medidos no render (opcional): cortes e picos de movimento da observação
  let motion = [];
  if (input.observationId) {
    const obs = require('./perceptual-review').perceptualReview.get(pid, input.observationId);
    if (obs.revision !== null && obs.revision !== tl.revision) motion.stale = true;
    motion = [...(obs.measurements.cuts || []).map(c => ({ t: c.t, type: 'measured-cut', motion: c.motion })), ...((obs.flags || []).filter(f => f.code === 'ABRUPT_MOTION').map(f => ({ t: f.t, type: 'motion-spike' })))].filter(e => e.t >= start && e.t <= end);
  }
  // efeitos sonoros: faixas de áudio com papel sfx ou clipes com metadado sfx
  const sfx = tl.clips.filter(c => { const t = tracks.get(c.trackId); return t?.type === 'audio' && !t.muted && (c.sfx || t.role === 'sfx') && t.role !== 'music' && c.start < end && c.start + c.duration > start; })
    .map(c => ({ clipId: c.id, label: c.label || c.mediaName, soundId: c.sfx?.soundId || c.mediaName, // pico no tempo da timeline segue o clipe se ele for movido (hitOffset é medido no arquivo)
    hit: r3(Number.isFinite(c.sfx?.hitOffset) ? c.start - (c.inPoint || 0) + c.sfx.hitOffset : (c.sfx?.hitAt ?? c.start)) }))
    .filter(s => s.hit >= start - .05 && s.hit <= end + .05).sort((a, b) => a.hit - b.hit);
  const flags = [];
  // 1) imagem x fala: cada entrada/corte em relação à frase mais próxima
  const editRows = edits.map(e => {
    const s = nearest(sentences, e.t), w = nearest(words, e.t, x => x.start);
    const snd = nearest(sfx, e.t, x => x.hit);
    const row = { ...e, sentenceOnsetDelta: s && Math.abs(s.d) <= LIMITS.sentenceWindow ? r3(-s.d) : null, nearestWord: w ? { text: String(w.x.text).trim(), start: r3(w.x.start), delta: r3(-w.d) } : null, sfx: snd && Math.abs(snd.d) <= LIMITS.sfxAnchorEdge ? { clipId: snd.x.clipId, delta: r3(snd.d) } : null };
    // delta > 0: a imagem muda DEPOIS do início da frase (atraso); < 0: antecipa (J-cut visual)
    // saída de insert também muda a imagem (revela a base); a exceção "cai numa palavra" vale só para entrar/cortar NA palavra ilustrada
    if (e.coveredBy) return row;
    // só a saída de um insert OPACO de tela cheia troca a imagem da frase; texto/sobreposição pequena saindo não
    if (e.type === 'insert-out' && !opaque(visual.find(c => c.id === e.clipId) || {})) return row;
    if (row.sentenceOnsetDelta !== null && row.sentenceOnsetDelta > LIMITS.insertLate && !(e.type !== 'insert-out' && row.nearestWord && Math.abs(row.nearestWord.delta) <= .12)) flags.push({ code: 'VISUAL_LATE', kind: 'heuristic', severity: 'info', t: e.t, detail: e.type === 'insert-out' ? `insert ${e.clipId} sai ${row.sentenceOnsetDelta.toFixed(2)} s depois do início da frase: a imagem da frase (a base revelada) chega atrasada. Saia na frase ou declare o L-cut.` : `${e.type} ${e.clipId} entra ${row.sentenceOnsetDelta.toFixed(2)} s depois do início da frase e longe de qualquer palavra. Se ilustra a frase, antecipe.` });
    if (e.type !== 'insert-out' && row.sentenceOnsetDelta === null && !(row.nearestWord && Math.abs(row.nearestWord.delta) <= .3)) flags.push({ code: 'EDIT_OFF_SPEECH', kind: 'heuristic', severity: 'info', t: e.t, detail: `${e.type} ${e.clipId} não coincide com frase nem palavra (±0,3 s). Intencional (pausa, respiro)?` });
    return row;
  });
  // 2) som x eventos: âncora mais próxima
  const anchors = [...edits.map(e => ({ t: e.t, type: e.type, ref: e.clipId })), ...motion.map(m => ({ t: m.t, type: m.type }))];
  const sfxRows = sfx.map(s => {
    const a = nearest(anchors, s.hit, x => x.t), w = nearest(words, s.hit, x => x.start);
    let anchor = null;
    if (a && Math.abs(a.d) <= LIMITS.sfxAnchorEdge) anchor = { type: a.x.type, t: a.x.t, delta: r3(s.hit - a.x.t), ref: a.x.ref };
    else if (w && Math.abs(w.d) <= LIMITS.sfxAnchorWord) anchor = { type: 'word', t: r3(w.x.start), delta: r3(s.hit - w.x.start), word: String(w.x.text).trim() };
    if (!anchor) flags.push({ code: 'SFX_UNANCHORED', kind: 'heuristic', severity: 'warning', t: s.hit, detail: `${s.label} bate em ${s.hit.toFixed(2)} s sem evento visual (±${LIMITS.sfxAnchorEdge} s) nem início de palavra (±${LIMITS.sfxAnchorWord} s) próximo.${motion.length ? '' : ' (Sem observação do render: picos de movimento dentro de composições não foram considerados.)'}` });
    return { ...s, anchor };
  });
  // 3) densidade e repetição
  for (let i = 0; i < sfx.length; i++) {
    const inWin = sfx.filter(s => s.hit >= sfx[i].hit && s.hit < sfx[i].hit + LIMITS.densityWindow);
    if (inWin.length > LIMITS.densityMax) { flags.push({ code: 'SFX_DENSE', kind: 'heuristic', severity: 'warning', t: sfx[i].hit, detail: `${inWin.length} efeitos em ${LIMITS.densityWindow} s a partir de ${sfx[i].hit.toFixed(1)} s (limite declarado ${LIMITS.densityMax}). O som deve marcar o que importa, não tudo.` }); i += inWin.length - 1; }
  }
  const seen = new Set();
  for (const s of sfx) {
    if (seen.has(s.soundId)) continue;
    const same = sfx.filter(x => x.soundId === s.soundId && x.hit >= s.hit && x.hit < s.hit + LIMITS.repeatWindow);
    if (same.length > LIMITS.repeatMax) { seen.add(s.soundId); flags.push({ code: 'SFX_REPEATED', kind: 'heuristic', severity: 'info', t: s.hit, detail: `"${s.soundId}" ${same.length}× em ${LIMITS.repeatWindow} s. Repetição percebida como mecânica; varie ou declare como motivo sonoro.` }); }
  }
  const leads = editRows.filter(r => r.type !== 'insert-out' && !r.coveredBy && r.sentenceOnsetDelta !== null).map(r => r.sentenceOnsetDelta);
  return {
    range: { start, end }, revision: tl.revision, limits: LIMITS,
    summary: {
      edits: editRows.length, sentenceOnsets: sentences.filter(t => t >= start && t <= end).length,
      editToSentenceMedian: leads.length ? r3(median(leads)) : null,
      editsOnSentence: leads.filter(d => Math.abs(d) <= .25).length,
      sfx: sfxRows.length, sfxAnchored: sfxRows.filter(s => s.anchor).length,
      sfxPerMinute: r3(sfxRows.length / Math.max(1e-6, (end - start) / 60)),
      measuredEvents: motion.length, observationStale: Boolean(motion.stale)
    },
    edits: editRows.slice(0, 300), sfx: sfxRows.slice(0, 300), flags,
    notJudged: ['timbre e adequação do som (exige escuta)', 'se o atraso/antecipação é expressivo ou erro', 'eventos visuais internos a composições sem observação do render'],
    note: 'delta > 0 = a imagem muda depois do início da frase; < 0 = antecipa. Sem observationId só eventos de edição exatos são considerados.'
  };
}
module.exports = { syncReport: report, SYNC_LIMITS: LIMITS };
