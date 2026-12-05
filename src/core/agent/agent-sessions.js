'use strict';
/**
 * O que o agente fez: as revisões da timeline gravadas por agentes (MCP) agrupadas em sessões, para o
 * usuário revisar e, se quiser, desfazer uma sessão inteira de uma vez.
 *
 * - Cada revisão sabe quem a gravou (timeline.lastActor → snapshot.by): usuário ou agente, com o id da
 *   sessão MCP e o nome que o cliente declarou (claude-ai, claude-code…).
 * - Sessão = revisões consecutivas do mesmo agente (mesma sessão MCP; sem id, o mesmo cliente) com no
 *   máximo 45 min entre elas. Edições do usuário no meio não quebram a sessão.
 * - Desfazer = restaurar a revisão imediatamente anterior à primeira mudança da sessão: é uma transação
 *   canônica (Ctrl+Z traz tudo de volta), mantém os trechos protegidos atuais e avisa antes quando
 *   houve outras mudanças depois, que também voltariam.
 */
const fs = require('node:fs');
const path = require('node:path');
const { timelineEngine } = require('../timeline/timeline-engine');
const { storage, atomicWriteJsonSync } = require('../storage');

const GAP_MS = 45 * 60 * 1000;
const APP_NAMES = { 'claude-ai': 'Claude', claude: 'Claude', 'claude-desktop': 'Claude', 'claude-code': 'Claude Code', cursor: 'Cursor', vscode: 'VS Code', 'visual-studio-code': 'VS Code', codex: 'Codex', windsurf: 'Windsurf', zed: 'Zed' };
const HISTORY_NAV = /^(Desfazer|Refazer|Desfeito o que|Restaurado de)\b/;
const GENERIC = new Set(['mcp-client', 'stdio-mcp-client', 'agent', 'agente']);

function fail(code, message, status = 400) { throw Object.assign(new Error(message), { code, status }); }

function displayName(by = {}) {
  for (const raw of [by.app, by.client]) {
    const k = String(raw || '').trim().toLowerCase();
    if (!k || GENERIC.has(k)) continue;
    if (APP_NAMES[k]) return APP_NAMES[k];
    return k.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 40);
  }
  return 'Agente';
}

const stateFile = pid => path.join(storage.projectPaths(pid).analysis, 'agent-sessions.json');
function readState(pid) { try { return JSON.parse(fs.readFileSync(stateFile(pid), 'utf8')); } catch { return { undone: {} }; } }
/** Um "desfazer sessão" só vale enquanto a revisão que ele gravou é a atual ou está no caminho de undo (Ctrl+Z o anula). */
function effectiveUndone(undone, current) {
  const live = {};
  const chain = new Set([Number(current.revisionNumber) || 0, ...(current.history?.undo || []).map(Number)]);
  for (const [id, u] of Object.entries(undone || {})) { const n = Number(/(\d+)$/.exec(u?.revision || '')?.[1]); if (chain.has(n)) live[id] = u; }
  return live;
}

function group(pid) {
  const hist = timelineEngine.getHistory(pid).slice().sort((a, b) => a.revisionNumber - b.revisionNumber);
  const byNumber = new Map(hist.map(h => [h.revisionNumber, h]));
  const sessions = [];
  let open = null;
  for (const h of hist) {
    if (!h.by?.agent) continue;
    const key = h.by.session || `${h.by.app || ''}|${h.by.client || ''}`;
    const at = Date.parse(h.savedAt) || 0;
    if (open && open.key === key && at - open.lastAt <= GAP_MS) { open.revs.push(h); open.lastAt = at; continue; }
    open = { key, by: h.by, revs: [h], firstAt: at, lastAt: at };
    sessions.push(open);
  }
  return { hist, byNumber, sessions };
}

function describe(s, ctx, current, undone) {
  const first = s.revs[0], last = s.revs[s.revs.length - 1];
  const before = ctx.byNumber.get(first.revisionNumber - 1) || null;
  const mine = new Set(s.revs.map(r => r.revisionNumber));
  // mudanças depois do começo da sessão que também voltariam; desfazer/refazer não são edições novas
  const later = ctx.hist.filter(h => h.revisionNumber > first.revisionNumber && !mine.has(h.revisionNumber) && !HISTORY_NAV.test(h.summary || ''));
  const summaries = [];
  for (const r of s.revs.slice().reverse()) {
    // para gente: sem ids internos de clipe entre parênteses
    const t = String(r.summary || '').replace(/\s*\((?:[a-z]+-)+[a-z0-9]{6,}\)/gi, '').replace(/\s+/g, ' ').trim();
    if (t && !summaries.includes(t)) summaries.push(t);
    if (summaries.length >= 14) break;
  }
  const id = `as-${first.revisionNumber}`;
  return {
    id, name: displayName(s.by), client: s.by.client || null, app: s.by.app || null,
    startedAt: first.savedAt, endedAt: last.savedAt, changes: s.revs.length, summaries,
    before: before ? { revision: before.revision, duration: before.duration, clips: before.clipCount } : null,
    after: { revision: last.revision, duration: last.duration, clips: last.clipCount },
    later: { user: later.filter(h => !h.by?.agent).length, agent: later.filter(h => h.by?.agent).length },
    latest: current.revision === last.revision,
    undoable: Boolean(before) && !undone[id],
    undone: undone[id] || null
  };
}

/** Sessões do agente, da mais recente para a mais antiga. */
function list(pid, { limit = 8 } = {}) {
  const ctx = group(pid);
  const current = timelineEngine.getTimeline(pid);
  const undone = effectiveUndone(readState(pid).undone, current);
  const sessions = ctx.sessions.slice().reverse().slice(0, Math.max(1, Math.min(50, Number(limit) || 8))).map(s => describe(s, ctx, current, undone));
  return { projectId: pid, revision: current.revision, sessions };
}

/** Volta a timeline ao estado de antes da sessão (desfazível com Ctrl+Z). */
function undo(pid, input = {}) {
  const ctx = group(pid);
  const current = timelineEngine.getTimeline(pid);
  const state = readState(pid);
  state.undone ||= {};
  const raw = ctx.sessions.find(s => `as-${s.revs[0].revisionNumber}` === input.sessionId);
  if (!raw) fail('SESSION_NOT_FOUND', 'Sessão do agente não encontrada', 404);
  const s = describe(raw, ctx, current, effectiveUndone(state.undone, current));
  if (s.undone) fail('ALREADY_UNDONE', 'Essa sessão já foi desfeita', 409);
  if (!s.before) fail('HISTORY_UNAVAILABLE', 'O estado de antes dessa sessão não está mais no histórico', 409);
  const result = timelineEngine.restoreRevision(pid, s.before.revision, {
    expectedRevision: input.expectedRevision, client: input.client || 'web-ui', transport: 'rest-api', keepProtectedRanges: true,
    summary: `Desfeito o que ${s.name} fez (${s.changes} mudança${s.changes === 1 ? '' : 's'})`
  });
  state.undone[s.id] = { at: new Date().toISOString(), revision: result.revision, restoredFrom: s.before.revision };
  atomicWriteJsonSync(stateFile(pid), state);
  return { ok: true, session: { ...s, undoable: false, undone: state.undone[s.id] }, revision: result.revision, previousRevision: result.previousRevision, timeline: result.timeline };
}

module.exports = { agentSessions: { list, undo, displayName } };
