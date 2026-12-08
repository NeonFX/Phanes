'use strict';

/**
 * Cortes: vários vídeos curtos numa só timeline, um seguido do outro, cada um exportado como arquivo próprio.
 *
 * O trecho de um corte vem dos clipes marcados com `clip.cut` (CSCompositor.cutRanges): aparar, dividir, apagar
 * ou mover dentro dele leva os limites junto, sem nada para manter em dia. `timeline.cuts` guarda só o que é
 * do corte e não dos clipes: nome, cor, gancho, motivo, de onde veio na gravação longa, texto de publicação e
 * os avisos da revisão. Um corte sem nenhum clipe some da lista (desfazer traz os dois de volta).
 *
 * Operações (passam pela transação da timeline como qualquer outra):
 *   addCut    { cutId?, title, clipIds? | range?: {start, end}, ...dados }  cria e marca os clipes
 *   setCut    { cutId, ...dados }                                          renomeia / muda os dados (null apaga)
 *   tagCut    { cutId, clipIds, remove? }                                  põe ou tira clipes do corte
 *   removeCut { cutId, deleteClips? }                                      desfaz o corte (ou apaga o trecho e fecha o buraco)
 *   moveCut   { cutId, toIndex }                                           muda a ordem: o trecho inteiro, em todas as faixas
 */

// o compositor (CSCompositor.cutRanges) vem de quem chama: requerê-lo aqui poria este arquivo no ciclo de requires do core
const { safeId, uid } = require('../lib/ids');

const COLORS = ['#e9b872', '#7cc6fe', '#9be29b', '#f59fb0', '#c7a6ff', '#ffd166', '#6ee7d8', '#ff9f68'];
const round = v => Math.round((Number(v) || 0) * 1e6) / 1e6;
const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const text = (v, max) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const EPS = 0.0005;

function colorOf(v, fallback) {
  return /^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toLowerCase() : fallback;
}

/** Texto de publicação: título, descrição e hashtags (sem #, sem repetição). */
function normPublish(p) {
  if (!p || typeof p !== 'object') return null;
  const tags = (Array.isArray(p.hashtags) ? p.hashtags : String(p.hashtags || '').split(/[\s,]+/))
    .map(t => String(t).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '').slice(0, 40)).filter(Boolean);
  const out = { title: str(p.title, 150), description: text(p.description, 2200), hashtags: [...new Set(tags)].slice(0, 30) };
  return out.title || out.description || out.hashtags.length ? out : null;
}

function normSource(s) {
  if (!s || typeof s !== 'object') return null;
  const ranges = (Array.isArray(s.ranges) ? s.ranges : []).slice(0, 40)
    .map(r => (Array.isArray(r) ? r : [r?.start, r?.end]).map(Number))
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .map(([a, b]) => [round(a), round(b)]);
  const mediaName = str(s.mediaName, 200);
  const profileId = safeId(s.profileId);
  return mediaName || ranges.length ? { ...(mediaName ? { mediaName } : {}), ranges, ...(profileId ? { profileId } : {}) } : null;
}

function normReview(list) {
  if (!Array.isArray(list)) return null;
  const out = list.slice(0, 20).map(i => ({ code: str(i?.code, 40), level: ['error', 'warning', 'info'].includes(i?.level) ? i.level : 'warning', message: str(i?.message, 300) }))
    .filter(i => i.code || i.message);
  return out.length ? out : null;
}

/** Aplica os dados de um pedido ao corte; null apaga o campo opcional. */
function patchMeta(cut, op) {
  if (op.title !== undefined) cut.title = str(op.title, 120) || cut.title || 'Corte';
  if (op.color !== undefined) cut.color = colorOf(op.color, cut.color);
  for (const [k, max] of [['hook', 400], ['reason', 1200], ['payoff', 400], ['notes', 1200]]) {
    if (op[k] === undefined) continue;
    const v = text(op[k], max);
    if (v && op[k] !== null) cut[k] = v; else delete cut[k];
  }
  for (const [k, norm] of [['publish', normPublish], ['source', normSource], ['review', normReview]]) {
    if (op[k] === undefined) continue;
    const v = op[k] === null ? null : norm(op[k]);
    if (v) cut[k] = v; else delete cut[k];
  }
  if (op.headline !== undefined) { const v = str(op.headline, 120); if (v && op.headline !== null) cut.headline = v; else delete cut.headline; }
  // estilo com que o corte foi montado (highlight_clips look): legenda, movimento e som
  if (op.look !== undefined) { const v = str(op.look, 20); if (v && op.look !== null) cut.look = v; else delete cut.look; }
  if (op.finish !== undefined) { if (op.finish === 'editorial') cut.finish = op.finish; else delete cut.finish; }
  if (op.graphics !== undefined) {
    const value = require('../production/shorts-editorial').normalizeGraphics(op.graphics);
    if (value) cut.graphics = value; else delete cut.graphics;
  }
}

function cutsOf(timeline) {
  if (!Array.isArray(timeline.cuts)) timeline.cuts = [];
  return timeline.cuts;
}

function findCut(timeline, id) {
  const cut = cutsOf(timeline).find(c => c.id === id);
  if (!cut) throw new Error(`Corte não encontrado: ${id}`);
  return cut;
}

function clipIdsOf(timeline, op) {
  if (Array.isArray(op.clipIds)) {
    const ids = new Set(timeline.clips.map(c => c.id));
    const missing = op.clipIds.filter(id => !ids.has(id));
    if (missing.length) throw new Error(`Clipe(s) não encontrado(s): ${missing.slice(0, 5).join(', ')}`);
    return new Set(op.clipIds);
  }
  const r = op.range;
  if (r && Number(r.end) > Number(r.start)) {
    const a = Number(r.start), b = Number(r.end);
    return new Set(timeline.clips.filter(c => c.start >= a - EPS && c.start + c.duration <= b + EPS).map(c => c.id));
  }
  return new Set();
}

/** Tira da lista os cortes que ficaram sem clipe (chamado no fim de cada transação). */
function prune(timeline, compositor) {
  if (!Array.isArray(timeline.cuts)) return;
  const used = new Set();
  for (const c of timeline.clips || []) if (c.cut) used.add(c.cut);
  timeline.cuts = timeline.cuts.filter(c => c && used.has(c.id));
  if (!timeline.cuts.length) delete timeline.cuts;
  // marca de um corte que não existe mais (cópia de outra sequência, colagem) sai do clipe
  const known = new Set((timeline.cuts || []).map(c => c.id));
  for (const c of timeline.clips || []) if (c.cut && !known.has(c.cut)) delete c.cut;
  // texto, legenda e gráfico do corte não passam do fim da mídia dele (vídeo aparado com ripple: o título encolhe
  // junto em vez de invadir o corte seguinte); o que ficou inteiro depois do fim deixa de ser do corte
  const spans = new Map(compositor.cutRanges(timeline).filter(r => r.media).map(r => [r.id, r]));
  for (const c of timeline.clips || []) {
    const r = c.cut && !(c.mediaName && (c.type === 'media' || c.type === 'audio')) ? spans.get(c.cut) : null;
    if (!r) continue;
    if (c.start >= r.end - 0.01) { delete c.cut; continue; }
    if (c.start + c.duration > r.end + 0.01) {
      c.duration = round(r.end - c.start);
      if (c.keyframes) for (const [k, list] of Object.entries(c.keyframes)) { c.keyframes[k] = list.filter(kf => kf.t <= c.duration + 0.001); if (!c.keyframes[k].length) delete c.keyframes[k]; }
      if (Array.isArray(c.words)) c.words = c.words.filter(w => w.t < c.duration).map(w => ({ ...w, d: Math.min(w.d, Math.max(0.04, round(c.duration - w.t))) }));
    }
  }
}

function lockedAfter(timeline, t) {
  return timeline.tracks.filter(tr => tr.locked && timeline.clips.some(c => c.trackId === tr.id && c.start + c.duration > t + EPS));
}

function moveCut(timeline, op, compositor) {
  const ranges = compositor.cutRanges(timeline);
  const from = ranges.find(r => r.id === op.cutId);
  if (!from) throw new Error(`Corte não encontrado ou vazio: ${op.cutId}`);
  const to = Math.max(1, Math.min(ranges.length, Math.round(Number(op.toIndex) || 1)));
  if (to === from.index) return `"${from.title}" já está na posição ${to}`;
  const s = from.start, e = from.end, len = round(e - s);
  const first = Math.min(s, ranges[to - 1].start);
  const locked = lockedAfter(timeline, first);
  if (locked.length) throw new Error(`Faixa bloqueada: ${locked.map(t => t.name || t.id).join(', ')}. Desbloqueie para mudar a ordem dos cortes.`);
  const inBlock = c => c.cut === from.id || (c.start >= s - EPS && c.start + c.duration <= e + EPS);
  const block = timeline.clips.filter(inBlock);
  const rest = timeline.clips.filter(c => !inBlock(c));
  const markers = Array.isArray(timeline.markers) ? timeline.markers : [];
  const blockMarkers = markers.filter(m => m.time >= s - EPS && m.time < e - EPS);
  const otherMarkers = markers.filter(m => !blockMarkers.includes(m));
  // 1) tira o bloco e fecha o espaço
  for (const c of rest) if (c.start >= e - EPS) c.start = round(c.start - len);
  for (const m of otherMarkers) if (m.time >= e - EPS) m.time = round(m.time - len);
  // 2) onde entra, já com o espaço fechado
  const others = ranges.filter(r => r.id !== from.id).map(r => r.start >= e - EPS ? { ...r, start: round(r.start - len), end: round(r.end - len) } : r);
  const at = to - 1 < others.length ? others[to - 1].start : others[others.length - 1].end;
  // 3) abre o espaço e põe o bloco
  for (const c of rest) if (c.start >= at - EPS) c.start = round(c.start + len);
  for (const m of otherMarkers) if (m.time >= at - EPS) m.time = round(m.time + len);
  for (const c of block) c.start = round(at + (c.start - s));
  for (const m of blockMarkers) m.time = round(at + (m.time - s));
  timeline.clips = [...rest, ...block];
  return `"${from.title}" movido para a posição ${to}`;
}

function execute(engine, timeline, op, compositor) {
  switch (op.type) {
    case 'addCut': {
      const list = cutsOf(timeline);
      const id = safeId(op.cutId || op.id) || uid('cut');
      if (list.some(c => c.id === id)) throw new Error(`Já existe um corte com o id ${id}`);
      const ids = clipIdsOf(timeline, op);
      if (!ids.size) throw new Error('addCut precisa de clipIds ou de um range com clipes dentro');
      const cut = { id, title: 'Corte', color: COLORS[list.length % COLORS.length], createdAt: new Date().toISOString() };
      if (op.createdBy) cut.createdBy = str(op.createdBy, 60);
      patchMeta(cut, { ...op, title: op.title ?? `Corte ${list.length + 1}` });
      list.push(cut);
      for (const c of timeline.clips) if (ids.has(c.id)) c.cut = id;
      return `Corte "${cut.title}" criado com ${ids.size} clipe(s)`;
    }
    case 'setCut': {
      const cut = findCut(timeline, op.cutId);
      patchMeta(cut, op);
      return `Corte "${cut.title}" atualizado`;
    }
    case 'tagCut': {
      const cut = findCut(timeline, op.cutId);
      const ids = clipIdsOf(timeline, op);
      let n = 0;
      for (const c of timeline.clips) {
        if (!ids.has(c.id)) continue;
        if (op.remove) { if (c.cut === cut.id) { delete c.cut; n++; } }
        else if (c.cut !== cut.id) { c.cut = cut.id; n++; }
      }
      return op.remove ? `${n} clipe(s) fora do corte "${cut.title}"` : `${n} clipe(s) no corte "${cut.title}"`;
    }
    case 'removeCut': {
      const cut = findCut(timeline, op.cutId);
      const range = compositor.cutRanges(timeline).find(r => r.id === cut.id);
      if (op.deleteClips && range) {
        engine.executeSingleOperation(timeline, { type: 'removeTimeRanges', ranges: [{ start: range.start, end: range.end }] });
      }
      for (const c of timeline.clips) if (c.cut === cut.id) delete c.cut;
      timeline.cuts = cutsOf(timeline).filter(c => c.id !== cut.id);
      return op.deleteClips ? `Corte "${cut.title}" apagado com o trecho` : `Corte "${cut.title}" desfeito (os clipes ficam)`;
    }
    case 'moveCut':
      return moveCut(timeline, op, compositor);
    default:
      return undefined;
  }
}

module.exports = { execute, prune, normPublish, COLORS };
