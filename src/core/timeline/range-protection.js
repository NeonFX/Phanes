'use strict';
/**
 * Trechos protegidos da timeline canônica.
 *
 * Um trecho protegido registra uma decisão do usuário: "mantenha esse trecho exatamente como está".
 * Fica em timeline.protectedRanges (viaja com undo/redo, pacotes e revisões) e é imposto em
 * applyOperations, depois que as operações rodaram sobre a cópia de trabalho: comparamos o conteúdo
 * do trecho antes e depois. Isso cobre qualquer operação (inclusive as que chegam por serviços
 * internos como sound design ou legendas) sem enumerar tipos de operação.
 *
 * Regras:
 *  - O usuário (editor manual) edita livremente; a proteção vale para agentes (ver agent-context).
 *  - Um ripple que desloca o trecho inteiro sem alterá-lo é permitido; o trecho acompanha o conteúdo.
 *  - Criar, remover e mudar proteções é exclusivo do usuário. O agente pode pedir (direction request).
 *  - Uma concessão explícita do usuário (grant) libera um trecho para um pedido específico, com prazo.
 */
const r6 = v => Math.round(v * 1e6) / 1e6;
const EPS = 1e-4;

function fail(message, extra = {}) { throw Object.assign(new Error(message), { code: 'PROTECTED_RANGE', status: 409, ...extra }); }

function overlaps(clip, range) {
  if (range.trackIds?.length && !range.trackIds.includes(clip.trackId)) return false;
  return clip.start < range.end - EPS && clip.start + clip.duration > range.start + EPS;
}
function markerIn(marker, range) { const t = Number(marker.time ?? marker.t); return t >= range.start - EPS && t < range.end - EPS; }
/** Conteúdo comparável de um clipe, sem a posição (que pode mudar num ripple uniforme). */
function body(clip) { const { start, ...rest } = clip; return JSON.stringify(rest); }

function normalize(op, timeline, actor) {
  const start = Number(op.start), end = Number(op.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new Error('Trecho protegido exige start < end (segundos)');
  if (end - start > 6 * 3600) throw new Error('Trecho protegido longo demais');
  const trackIds = Array.isArray(op.trackIds) && op.trackIds.length ? op.trackIds.map(String) : null;
  if (trackIds) for (const id of trackIds) if (!timeline.tracks.some(t => t.id === id)) throw new Error(`Faixa desconhecida: ${id}`);
  return {
    id: String(op.rangeId || op.protectionId || `prot-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`).replace(/[^\w-]/g, '').slice(0, 64),
    start: r6(start), end: r6(end), ...(trackIds ? { trackIds } : {}),
    note: String(op.note || '').slice(0, 500), reason: String(op.reason || 'approved').slice(0, 40),
    createdBy: actor?.clientName || 'desktop-user', createdAt: new Date().toISOString()
  };
}

/** Operações de proteção. Recusadas quando quem chama é um agente. */
function execute(timeline, op, actor) {
  if (!['protectRange', 'unprotectRange', 'grantRange', 'revokeGrant'].includes(op.type)) return undefined;
  if (actor?.agent) throw Object.assign(new Error('Somente o usuário pode proteger, liberar ou conceder trechos protegidos. Peça ao usuário pelo editor (Direção) ou registre um pedido em creative_direction.'), { code: 'USER_DECISION_REQUIRED' });
  timeline.protectedRanges ||= [];
  if (op.type === 'protectRange') {
    const range = normalize(op, timeline, actor);
    timeline.protectedRanges = timeline.protectedRanges.filter(r => r.id !== range.id);
    timeline.protectedRanges.push(range);
    timeline.protectedRanges.sort((a, b) => a.start - b.start);
    return `Trecho ${range.start.toFixed(2)}–${range.end.toFixed(2)} s protegido`;
  }
  if (op.type === 'unprotectRange') {
    const n = timeline.protectedRanges.length;
    timeline.protectedRanges = timeline.protectedRanges.filter(r => r.id !== op.rangeId);
    if (n === timeline.protectedRanges.length) throw new Error(`Trecho protegido não encontrado: ${op.rangeId}`);
    return 'Proteção removida';
  }
  const range = timeline.protectedRanges.find(r => r.id === op.rangeId);
  if (!range) throw new Error(`Trecho protegido não encontrado: ${op.rangeId}`);
  if (op.type === 'grantRange') {
    const minutes = Math.max(1, Math.min(24 * 60, Number(op.minutes) || 60));
    range.grant = { requestId: op.requestId ? String(op.requestId).slice(0, 64) : null, note: String(op.note || '').slice(0, 300), until: new Date(Date.now() + minutes * 60000).toISOString(), by: actor?.clientName || 'desktop-user' };
    return `Trecho ${range.id} liberado para o agente por ${minutes} min`;
  }
  delete range.grant;
  return `Liberação de ${range.id} revogada`;
}

/**
 * Compara a timeline-base com a de trabalho. Para agentes, recusa qualquer mudança dentro de um
 * trecho protegido; um deslocamento uniforme (ripple) move o trecho junto.
 */
/** Trechos fora de um pedido de ajuste LOCAL aberto (refinamento): travados para o agente. */
function scopeRanges(timeline) {
  if (!timeline?.projectId) return [];
  try { return require('../direction/refinement').refinement.agentScopes(timeline.projectId, timeline.duration); } catch { return []; }
}
/** Há algo a impor nesta timeline para este ator? (evita clonar a timeline à toa) */
function needsEnforcement(timeline, actor) {
  return Boolean((timeline.protectedRanges || []).length || (actor?.agent && scopeRanges(timeline).length));
}
/** Clipe inteiro dentro do trecho (escopo de pedido: clipes na borda podem ser ajustados). */
function inside(clip, range) { return clip.start >= range.start - EPS && clip.start + clip.duration <= range.end + EPS; }

function enforce(baseline, working, actor) {
  const ranges = baseline.protectedRanges || [];
  const agent = Boolean(actor?.agent);
  const scoped = agent ? scopeRanges(baseline) : [];
  if (!ranges.length && !scoped.length) return;
  // Proteções não podem ser alteradas por fora das operações próprias (ex.: restore de snapshot).
  if (agent && JSON.stringify((working.protectedRanges || []).map(({ id, start, end, trackIds }) => ({ id, trackIds }))) !== JSON.stringify(ranges.map(({ id, start, end, trackIds }) => ({ id, trackIds })))) fail('Agentes não podem criar nem remover trechos protegidos.');
  if (!agent) return;
  const now = Date.now();
  const after = new Map(working.clips.map(c => [c.id, c]));
  for (const range of [...ranges, ...scoped]) {
    if (range.grant && Date.parse(range.grant.until) > now) continue;
    const hit = range.virtual ? inside : overlaps;
    const before = baseline.clips.filter(c => hit(c, range));
    const ids = new Set(before.map(c => c.id));
    let delta = null;
    const problems = [];
    for (const c of before) {
      const next = after.get(c.id);
      if (!next) { problems.push(`removeria ${c.id}`); continue; }
      if (body(next) !== body(c)) { problems.push(`alteraria ${c.id}`); continue; }
      const d = next.start - c.start;
      if (delta === null) delta = d; else if (Math.abs(d - delta) > EPS) problems.push(`deslocaria ${c.id} de forma diferente do restante do trecho`);
    }
    delta = delta || 0;
    const moved = { ...range, start: range.start + delta, end: range.end + delta };
    for (const c of working.clips) if (!ids.has(c.id) && hit(c, moved)) {
      const old = baseline.clips.find(o => o.id === c.id);
      problems.push(old ? `levaria ${c.id} para dentro do trecho` : `inseriria ${c.id} dentro do trecho`);
    }
    if (!range.virtual) {
      const mb = (baseline.markers || []).filter(m => markerIn(m, range)).map(m => JSON.stringify({ ...m, time: undefined, t: undefined }));
      const ma = (working.markers || []).filter(m => markerIn(m, moved)).map(m => JSON.stringify({ ...m, time: undefined, t: undefined }));
      if (JSON.stringify(mb.sort()) !== JSON.stringify(ma.sort())) problems.push('alteraria marcadores');
    }
    if (problems.length && range.virtual) fail(`Pedido de ajuste local aberto: a operação ${problems.slice(0, 4).join('; ')} fora do trecho pedido (${range.note}). Mude só dentro do trecho do pedido (o que vem depois pode deslocar inteiro), ou marque o pedido como needs-user para pedir escopo maior.`, { code: 'OUT_OF_REQUEST_SCOPE', rangeId: range.id, range: { start: range.start, end: range.end } });
    if (problems.length) fail(`Trecho protegido ${range.id} (${range.start.toFixed(2)}–${range.end.toFixed(2)} s${range.note ? `: ${range.note}` : ''}) — a operação ${problems.slice(0, 4).join('; ')}. Ajuste o escopo para fora do trecho ou peça liberação ao usuário.`, { rangeId: range.id, range: { start: range.start, end: range.end } });
    if (Math.abs(delta) > EPS) {
      const target = working.protectedRanges?.find(r => r.id === range.id);
      if (target) { target.start = r6(range.start + delta); target.end = r6(range.end + delta); }
    }
  }
}

function active(timeline, at = Date.now()) {
  return (timeline.protectedRanges || []).map(r => ({ ...r, granted: Boolean(r.grant && Date.parse(r.grant.until) > at) }));
}
/** Interseção de um intervalo com os trechos protegidos (para o agente planejar fora deles). */
function conflicts(timeline, start, end, trackIds) {
  return active(timeline).filter(r => !r.granted && r.start < end && r.end > start && (!trackIds || !r.trackIds || r.trackIds.some(t => trackIds.includes(t))));
}
module.exports = { execute, enforce, active, conflicts, overlaps, needsEnforcement, scopeRanges };
