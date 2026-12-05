'use strict';
// Resumo de um projeto para a tela inicial e o editor.
const fs = require('node:fs');
const path = require('node:path');
const { storage, timelineEngine } = require('../core');
const { migrationService, getDirByteSize } = require('../core/project/migration-service');

function editorProjectSummary(project, stageCtx = null) {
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
  let paths = null;
  let sizeBytes = 0;
  try {
    paths = storage.projectPaths(project.id);
    if (paths?.base) {
      sizeBytes = getDirByteSize(paths.base);
    }
  } catch {}

  const missingMediaCount = integrity?.missingCount || 0;
  const corruptedFilesCount = (integrity?.corruptedFiles?.length || 0) + (tlCorrupted ? 1 : 0);
  const hasIssues = missingMediaCount > 0 || corruptedFilesCount > 0;
  const clipCount = tl?.clips?.length || 0;
  const duration = tl?.duration || 0;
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

  const thumbnailUrl = (hasThumb || (clipCount > 0 && (integrity?.missingInTimelineCount || 0) === 0))
    ? `/api/projects/${encodeURIComponent(project.id)}/thumbnail?r=${encodeURIComponent(tl?.revision || project.updatedAt || '1')}`
    : null;

  return {
    id: project.id,
    title: project.title,
    pinned: Boolean(project.pinned),
    brandKitId: project.brandKitId || null,
    brandName: tl?.brand?.name || null,
    templateId: project.templateId || null,
    templateWaiting: Boolean(tl?.template && !tl.template.filled),
    // exemplo antigo intocado (semente de versões anteriores): a tela inicial oferece removê-lo
    example: Boolean(project.demo) && clipCount === 0 && (integrity?.totalMediaCount || 0) === 0,
    tags: Array.isArray(project.tags) ? project.tags : [],
    format: tl?.settings?.aspectRatio || project.format || '16:9',
    resolution: tl?.settings?.resolution || project.resolution || '1080p',
    fps: tl?.settings?.fps || project.fps || 30,
    duration,
    clipCount,
    revision: tl?.revision || null,
    sizeBytes,
    mediaCount: integrity?.totalMediaCount || 0,
    presentMediaCount: integrity?.presentMediaCount || 0,
    missingMediaCount,
    missingInTimelineCount: integrity?.missingInTimelineCount || 0,
    corruptedFilesCount,
    corrupted: tlCorrupted || corruptedFilesCount > 0,
    hasIssues,
    thumbnailUrl,
    lastOpenedAt: project.lastOpenedAt || null,
    updatedAt: tl?.updatedAt || project.updatedAt,
    created: project.created,
    // etapa da produção (gravado, editando, exportado, publicado…): o Quadro e a tela de Projetos mostram a mesma
    stage: (() => { try { const ps = require('../core/project/production-stage'); return ps.stageOf({ id: project.id, mediaCount: integrity?.totalMediaCount || 0, clipCount, revision: tl?.revision ?? null, sequence: paths?.sequence }, stageCtx || ps.context()); } catch { return null; } })()
  };
}

module.exports = { editorProjectSummary };
