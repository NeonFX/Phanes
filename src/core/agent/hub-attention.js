'use strict';
/**
 * "Precisa de você": o que mudou ou espera uma decisão em todos os projetos, para a tela inicial.
 *
 * Fontes (só leitura, baratas):
 *  - revisões gravadas por agentes depois da última vez que você abriu o projeto (lastOpenedAt);
 *  - exportações concluídas ou com falha desde então (últimos 3 dias);
 *  - publicações que o agente preparou e esperam sua aprovação, e envios que falharam.
 * Cada item diz onde agir (Revisar, Publicação, pasta do vídeo).
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage } = require('../storage');
const { agentSessions } = require('./agent-sessions');

const RECENT_MS = 3 * 24 * 3600 * 1000;
const clean = s => String(s || '').replace(/\s*\((?:[a-z]+-)+[a-z0-9]{6,}\)/gi, '').replace(/\s+/g, ' ').trim();
const ms = iso => Date.parse(iso || '') || 0;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }

/** Revisões do agente gravadas depois de `since` (lê só os instantâneos mais novos que isso). */
function agentChangesSince(pid, since) {
  const dir = storage.projectPaths(pid).revisions;
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^revision-\d+\.json$/.test(f)); } catch { return null; }
  const fresh = [];
  for (const f of files) {
    try { const st = fs.statSync(path.join(dir, f)); if (st.mtimeMs > since) fresh.push({ f, t: st.mtimeMs }); } catch {}
  }
  fresh.sort((a, b) => b.t - a.t);
  let count = 0, last = null;
  for (const { f } of fresh.slice(0, 40)) {
    const snap = readJson(path.join(dir, f), null);
    if (!snap?.by?.agent) continue;
    count++;
    if (!last) last = { at: snap.savedAt, summary: clean(snap.summary), name: agentSessions.displayName(snap.by) };
  }
  return count ? { count, ...last } : null;
}

function attention() {
  const projects = storage.listProjects();
  const titles = new Map(projects.map(p => [p.id, p.title || 'Sem título']));
  const byProject = {};
  const items = [];
  const now = Date.now();
  const add = item => items.push({ ...item, projectTitle: item.projectId ? titles.get(item.projectId) || null : null });

  for (const p of projects) {
    const st = { agent: null, exported: null };
    try {
      const ag = agentChangesSince(p.id, ms(p.lastOpenedAt));
      if (ag) {
        st.agent = ag;
        add({ kind: 'agent', projectId: p.id, at: ag.at, count: ag.count, title: `${ag.name} editou`, detail: `${plural(ag.count, 'mudança', 'mudanças')}${ag.summary ? ` · ${ag.summary}` : ''}`, action: 'review' });
      }
    } catch {}
    byProject[p.id] = st;
  }

  // exportações (fila global de renders)
  try {
    const { renderService } = require('../export/render-service');
    const lastByProject = new Set();
    const jobs = renderService.listJobs();
    for (const j of jobs) {
      if (j.kind !== 'export' || !j.projectId || !byProject[j.projectId] || lastByProject.has(j.projectId)) continue;
      // lote de cortes (highlight_clips): um aviso pelo lote inteiro, só quando o último corte termina
      if (j.cut?.batch) {
        const batch = jobs.filter(x => x.cut?.batch === j.cut.batch);
        lastByProject.add(j.projectId);
        if (batch.some(x => ['queued', 'running'].includes(x.status))) continue;
        const ok = batch.filter(x => x.status === 'completed' && x.outputPath).sort((a, b) => (a.cut.index || 0) - (b.cut.index || 0));
        const bad = batch.filter(x => ['failed', 'interrupted'].includes(x.status)).length;
        const at = Math.max(...batch.map(x => ms(x.completedAt || x.updatedAt)));
        if (now - at > RECENT_MS) continue;
        const seen = ms(projects.find(p => p.id === j.projectId)?.lastOpenedAt);
        const folder = ok.length ? path.basename(path.dirname(ok[0].outputPath)) : '';
        if (ok.length) byProject[j.projectId].exported = { at: new Date(at).toISOString(), file: folder };
        if (at <= seen) continue;
        if (ok.length) add({ kind: 'export', projectId: j.projectId, at: new Date(at).toISOString(), title: ok.length === 1 ? 'Corte exportado' : `${ok.length} cortes exportados`, detail: `${folder}${bad ? ` · ${bad} ${bad === 1 ? 'falhou' : 'falharam'}` : ''}`, outputPath: ok[0].outputPath, action: 'reveal' });
        else if (bad) add({ kind: 'export-failed', projectId: j.projectId, at: new Date(at).toISOString(), title: 'A exportação dos cortes falhou', detail: clean(batch.find(x => ['failed', 'interrupted'].includes(x.status))?.error || 'Interrompida').slice(0, 160), action: 'open' });
        continue;
      }
      const at = ms(j.completedAt || j.updatedAt);
      if (!['completed', 'failed'].includes(j.status) || now - at > RECENT_MS) continue;
      const seen = ms(projects.find(p => p.id === j.projectId)?.lastOpenedAt);
      lastByProject.add(j.projectId);
      if (j.status === 'completed') {
        // "exportado" (selo do card, pronto para publicar) é só vídeo; áudio, GIF e quadro só avisam
        const kind = require('../export/export-formats').formatInfo(j.format).kind;
        if (kind === 'video') byProject[j.projectId].exported = { at: j.completedAt, file: j.outputPath ? path.basename(j.outputPath) : j.outputName || null };
        else lastByProject.delete(j.projectId);
        if (at > seen) add({ kind: 'export', projectId: j.projectId, at: j.completedAt, title: { audio: 'Áudio exportado', gif: 'GIF exportado', still: 'Quadro exportado' }[kind] || 'Vídeo exportado', detail: j.outputPath ? path.basename(j.outputPath) : (j.outputName || ''), outputPath: j.outputPath || null, action: 'reveal' });
      } else if (at > seen) add({ kind: 'export-failed', projectId: j.projectId, at: j.completedAt || j.updatedAt, title: 'A exportação falhou', detail: clean(j.error).slice(0, 160), action: 'open' });
    }
  } catch {}

  // publicações que esperam você
  try {
    const pub = require('../publishing/publishing');
    const list = fn => { try { return pub.listPublications(fn).publications || []; } catch { return []; } };
    for (const v of list({ state: 'awaiting_approval', limit: 20 })) add({ kind: 'publish-approve', projectId: v.projectId, publicationId: v.id, at: v.approval?.requestedAt || v.updatedAt, title: `Publicação para aprovar · ${v.providerLabel}`, detail: v.metadata?.title || v.cardTitle || '', action: 'publish' });
    for (const v of list({ state: 'failed', limit: 20 })) if (now - ms(v.updatedAt) <= RECENT_MS) add({ kind: 'publish-failed', projectId: v.projectId, publicationId: v.id, at: v.updatedAt, title: `Envio falhou · ${v.providerLabel}`, detail: v.metadata?.title || '', action: 'publish' });
  } catch {}

  items.sort((a, b) => ms(b.at) - ms(a.at));
  return { items: items.slice(0, 30), projects: byProject, at: new Date(now).toISOString() };
}

module.exports = { hubAttention: { attention } };
