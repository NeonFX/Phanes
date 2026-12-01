'use strict';

/**
 * Em que etapa da produção está cada vídeo, deduzido do próprio projeto (nada para cadastrar à mão):
 *   ideia      → projeto sem mídia e sem clipes
 *   roteiro    → ainda sem mídia, mas com um roteiro escrito ligado a ele (tela Textos)
 *   gravado    → tem mídia importada ou gravada, timeline vazia
 *   editando   → tem clipes na timeline (e a última exportação, se houver, é de uma versão anterior)
 *   exportado  → a última exportação concluída é desta versão da timeline
 *   agendado   → uma publicação ligada ao projeto está agendada (ou pronta, com dia marcado)
 *   publicado  → uma publicação ligada ao projeto está no ar
 * O Quadro usa isto para mostrar o vídeo no cartão e sugerir a coluna certa; a tela de Projetos, para a etapa no card;
 * o agente lê a mesma etapa em kanban_board get. Tudo aqui é leitura e barato: nada de varrer mídia nem ffprobe.
 */
const fs = require('node:fs');

const STAGES = [
  { id: 'idea', label: 'Ideia' },
  { id: 'script', label: 'Roteiro' },
  { id: 'recorded', label: 'Gravado' },
  { id: 'editing', label: 'Editando' },
  { id: 'exported', label: 'Exportado' },
  { id: 'scheduled', label: 'Agendado' },
  { id: 'published', label: 'Publicado' }
];
const BY_ID = new Map(STAGES.map((s, i) => [s.id, { ...s, rank: i }]));

/** O que vale para todos os projetos de uma vez: exportações concluídas e publicações (uma leitura de cada). */
function context() {
  const exportsBy = new Map();
  try {
    const jobs = require('./storage').storage.getState().jobs || [];
    for (const j of jobs) {
      if (j?.kind !== 'export' || j.status !== 'completed' || !j.projectId) continue;
      const prev = exportsBy.get(j.projectId);
      const at = j.completedAt || j.updatedAt || j.createdAt || '';
      if (!prev || String(at) > String(prev.at)) exportsBy.set(j.projectId, { at, revision: j.revision ?? null });
    }
  } catch { /* sem histórico de renders: ninguém aparece como exportado */ }
  let pubs = {};
  try { pubs = require('./publishing').projectProgress(); } catch { /* sem a área de publicação */ }
  // projetos que têm um roteiro com texto ligado a eles: o vídeo vazio já saiu da ideia
  const scripted = new Set();
  try {
    for (const s of require('./organizer').listScripts()) if (s.projectId && s.kind !== 'note' && (s.words > 0 || s.excerpt)) scripted.add(s.projectId);
  } catch { /* sem a área de textos */ }
  return { exportsBy, pubs, scripted };
}

/**
 * Etapa de um projeto. `facts`: { id, mediaCount, clipCount, revision } (a revisão da timeline).
 * Devolve { id, label, rank } e, quando houver, exportedAt e exportStale (exportou, mas a timeline mudou depois).
 */
function stageOf(facts, ctx = context()) {
  const id = facts?.id;
  const pick = (stage, extra = {}) => ({ ...BY_ID.get(stage), ...extra });
  const pub = (id && ctx.pubs[id]) || {};
  const exp = id ? ctx.exportsBy.get(id) : null;
  const exportInfo = exp ? { exportedAt: exp.at || null } : {};
  if (pub.published) return pick('published', { ...exportInfo, publishedAt: pub.publishedAt || null });
  if (pub.scheduled) return pick('scheduled', { ...exportInfo, scheduledFor: pub.scheduledFor || null });
  const clips = Number(facts?.clipCount) || 0;
  if (exp && clips) {
    const current = exp.revision === null || facts.revision === null || facts.revision === undefined || exp.revision === facts.revision;
    return current ? pick('exported', exportInfo) : pick('editing', { ...exportInfo, exportStale: true });
  }
  if (clips) return pick('editing');
  if (Number(facts?.mediaCount) > 0) return pick('recorded');
  if (id && ctx.scripted?.has(id)) return pick('script');
  return pick('idea');
}

/** Etapa de um projeto só pelo id (para o quadro, que só conhece os projetos ligados aos cartões). */
function stageForProject(projectId, ctx) {
  try {
    const { storage } = require('./storage');
    if (!storage.getProject(projectId)) return null;
    let tl = null;
    try { tl = require('./timeline-engine').timelineEngine.getTimeline(projectId); } catch {}
    let mediaCount = 0;
    try {
      const paths = storage.projectPaths(projectId);
      for (const dir of [paths.raw, paths.legacyMedia].filter(Boolean)) {
        try { mediaCount += fs.readdirSync(dir).length; } catch {}
      }
    } catch {}
    return stageOf({ id: projectId, mediaCount, clipCount: tl?.clips?.length || 0, revision: tl?.revision ?? null }, ctx || context());
  } catch { return null; }
}

module.exports = { STAGES, context, stageOf, stageForProject };
