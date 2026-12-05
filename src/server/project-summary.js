'use strict';
// Resumo de um projeto para a tela inicial e o editor.
//
// A parte cara do resumo (ler e interpretar a timeline, conferir cada mídia, somar o tamanho da pasta) custa ~20 ms por
// projeto com o disco quente e bem mais com o disco frio, e roda a cada vez que a tela de projetos abre. Ela fica
// guardada por projeto junto com uma assinatura barata (datas e tamanhos de alguns arquivos e pastas do projeto): se a
// assinatura não mudou, o resumo guardado vale. O guardado vai para db/project-summaries.json, então a primeira
// abertura do programa também aproveita. O que a assinatura não vê (uma mídia de fora apagada, um arquivo novo no
// fundo de uma subpasta) é conferido em segundo plano: entradas lidas do disco ou com mais de 10 minutos são
// recalculadas aos poucos depois de servidas, e a próxima listagem já mostra o valor novo.
const fs = require('node:fs');
const path = require('node:path');
const { storage, timelineEngine } = require('../core');
const { migrationService, getDirByteSize } = require('../core/project/migration-service');
const { DB_DIR } = require('../core/lib/storage-paths');
const { atomicWriteJsonSync } = require('../core/lib/atomic-fs');

const CACHE_VERSION = 1;
const CACHE_FILE = path.join(DB_DIR, 'project-summaries.json');
const MAX_AGE_MS = 10 * 60 * 1000;
const REVALIDATE_DELAY_MS = 3000;

// id → { sig, heavy, at, checked } (checked: calculado neste processo, não só lido do disco)
const cache = new Map();
let cacheLoaded = false;
let saveTimer = null;
let revalidateTimer = null;

function projectsDirKey() {
  try { return path.resolve(storage.getProjectsDir()).toLowerCase(); } catch { return ''; }
}

function loadCache() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (data?.version !== CACHE_VERSION || data.projectsDir !== projectsDirKey() || !data.entries) return;
    for (const [id, e] of Object.entries(data.entries)) {
      if (e && typeof e.sig === 'string' && e.heavy) cache.set(id, { sig: e.sig, heavy: e.heavy, at: Number(e.at) || 0, checked: false });
    }
  } catch {}
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const entries = {};
      for (const [id, e] of cache) entries[id] = { sig: e.sig, heavy: e.heavy, at: e.at };
      atomicWriteJsonSync(CACHE_FILE, { version: CACHE_VERSION, projectsDir: projectsDirKey(), entries });
    } catch {}
  }, 1000);
  saveTimer.unref?.();
}

const statSig = file => {
  // a gravação atômica troca o arquivo inteiro: data com precisão total + tamanho + identificador do arquivo
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) return '-';
    return st.isFile() ? `${st.mtimeMs}:${st.size}:${st.ino}` : `${st.mtimeMs}`;
  } catch { return '?'; }
};

// Muda quando a timeline, os índices de mídia e composições ou o conteúdo das pastas do projeto mudam. Uma pasta muda
// de data quando ganha ou perde um arquivo direto nela. A pasta base fica de fora: cada gravação do estado reescreve
// nela o project-meta.json do projeto ativo, o que não muda nada do resumo.
function signature(project, paths) {
  return [
    project.updatedAt || '', project.thumbnailAsset || '', paths.sequence || '',
    statSig(path.join(paths.timeline, 'timeline.json')),
    statSig(path.join(paths.analysis, 'media-index.json')),
    statSig(path.join(paths.compositions, 'compositions-index.json')),
    ...[paths.timeline, paths.raw, paths.legacyMedia, paths.proxies, paths.thumbs, paths.analysis, paths.exports].map(statSig)
  ].join('|');
}

/** A parte cara do resumo: só o que vem da timeline, da conferência das mídias e do disco. */
function computeHeavy(project, paths) {
  let tl = null;
  let tlCorrupted = false;
  try {
    tl = timelineEngine.getTimeline(project.id);
  } catch {
    tlCorrupted = true;
  }
  let integrity = null;
  try {
    integrity = migrationService.getProjectIntegrityReport(storage, project.id);
  } catch {}
  let sizeBytes = 0;
  try {
    if (paths?.base) sizeBytes = getDirByteSize(paths.base);
  } catch {}
  const thumbsDir = paths?.thumbs || (paths?.proxies ? path.join(paths.proxies, 'thumbs') : null);
  let hasThumb = false;
  try {
    const assetName = project.thumbnailAsset ? path.basename(String(project.thumbnailAsset)) : '';
    if (thumbsDir && assetName && fs.existsSync(path.join(thumbsDir, assetName))) {
      hasThumb = true;
    } else if (thumbsDir && fs.existsSync(path.join(thumbsDir, 'project-poster.jpg'))) {
      hasThumb = true;
    }
  } catch {}
  return {
    tlCorrupted,
    clipCount: tl?.clips?.length || 0,
    duration: tl?.duration || 0,
    revision: tl?.revision ?? null,
    updatedAt: tl?.updatedAt || null,
    brandName: tl?.brand?.name || null,
    templateWaiting: Boolean(tl?.template && !tl.template.filled),
    aspectRatio: tl?.settings?.aspectRatio || null,
    resolution: tl?.settings?.resolution || null,
    fps: tl?.settings?.fps || null,
    totalMediaCount: integrity?.totalMediaCount || 0,
    presentMediaCount: integrity?.presentMediaCount || 0,
    missingCount: integrity?.missingCount || 0,
    missingInTimelineCount: integrity?.missingInTimelineCount || 0,
    corruptedFiles: integrity?.corruptedFiles?.length || 0,
    sizeBytes,
    hasThumb
  };
}

function heavyFor(project, paths) {
  if (!paths) return computeHeavy(project, null);
  loadCache();
  const sig = signature(project, paths);
  const hit = cache.get(project.id);
  if (hit && hit.sig === sig) {
    if (!hit.checked || Date.now() - hit.at > MAX_AGE_MS) scheduleRevalidate();
    return hit.heavy;
  }
  const heavy = computeHeavy(project, paths);
  cache.set(project.id, { sig, heavy, at: Date.now(), checked: true });
  scheduleSave();
  return heavy;
}

// Recalcula em segundo plano, um projeto por vez, o que foi servido do disco ou envelheceu. Começa depois da abertura
// para não disputar com ela.
function scheduleRevalidate() {
  if (revalidateTimer) return;
  revalidateTimer = setTimeout(() => {
    const ids = [...cache.entries()].filter(([, e]) => !e.checked || Date.now() - e.at > MAX_AGE_MS).map(([id]) => id);
    const next = () => {
      const id = ids.shift();
      if (!id) { revalidateTimer = null; return; }
      try {
        const project = storage.getProject(id);
        if (!project) cache.delete(id);
        else {
          const paths = storage.projectPaths(id);
          cache.set(id, { sig: signature(project, paths), heavy: computeHeavy(project, paths), at: Date.now(), checked: true });
        }
        scheduleSave();
      } catch { cache.delete(id); }
      setImmediate(next);
    };
    next();
  }, REVALIDATE_DELAY_MS);
  revalidateTimer.unref?.();
}

function editorProjectSummary(project, stageCtx = null) {
  let paths = null;
  try {
    // só os caminhos: listar os projetos não cria pastas (quem for usar uma pasta a cria)
    paths = storage.projectPaths(project.id, { ensure: false });
  } catch {}
  const s = heavyFor(project, paths);

  const missingMediaCount = s.missingCount;
  const corruptedFilesCount = s.corruptedFiles + (s.tlCorrupted ? 1 : 0);
  const hasIssues = missingMediaCount > 0 || corruptedFilesCount > 0;
  const clipCount = s.clipCount;

  const thumbnailUrl = (s.hasThumb || (clipCount > 0 && s.missingInTimelineCount === 0))
    ? `/api/projects/${encodeURIComponent(project.id)}/thumbnail?r=${encodeURIComponent(s.revision || project.updatedAt || '1')}`
    : null;

  return {
    id: project.id,
    title: project.title,
    pinned: Boolean(project.pinned),
    brandKitId: project.brandKitId || null,
    brandName: s.brandName,
    templateId: project.templateId || null,
    templateWaiting: s.templateWaiting,
    // exemplo antigo intocado (semente de versões anteriores): a tela inicial oferece removê-lo
    example: Boolean(project.demo) && clipCount === 0 && s.totalMediaCount === 0,
    tags: Array.isArray(project.tags) ? project.tags : [],
    format: s.aspectRatio || project.format || '16:9',
    resolution: s.resolution || project.resolution || '1080p',
    fps: s.fps || project.fps || 30,
    duration: s.duration,
    clipCount,
    revision: s.revision || null,
    sizeBytes: s.sizeBytes,
    mediaCount: s.totalMediaCount,
    presentMediaCount: s.presentMediaCount,
    missingMediaCount,
    missingInTimelineCount: s.missingInTimelineCount,
    corruptedFilesCount,
    corrupted: s.tlCorrupted || corruptedFilesCount > 0,
    hasIssues,
    thumbnailUrl,
    lastOpenedAt: project.lastOpenedAt || null,
    updatedAt: s.updatedAt || project.updatedAt,
    created: project.created,
    // etapa da produção (gravado, editando, exportado, publicado…): o Quadro e a tela de Projetos mostram a mesma
    stage: (() => { try { const ps = require('../core/project/production-stage'); return ps.stageOf({ id: project.id, mediaCount: s.totalMediaCount, clipCount, revision: s.revision ?? null, sequence: paths?.sequence }, stageCtx || ps.context()); } catch { return null; } })()
  };
}

module.exports = { editorProjectSummary };
