'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Keep editorial data, discard machine-local paths and secret-bearing fields.
function portableMetadata(value, key = '') {
  if (/^(password|secret|clientSecret|privateKey|apiKey|token|accessToken|refreshToken|authorization|credentials|environment|env)$/i.test(key.replace(/[_-]/g, ''))) return undefined;
  if (Array.isArray(value)) return value.map(v => portableMetadata(v)).filter(v => v !== undefined);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, portableMetadata(v, k)]).filter(([, v]) => v !== undefined));
  if (typeof value === 'string') {
    if (/^(?:[a-z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|mnt)\/)/i.test(value)) return path.basename(value.replace(/\\/g, '/'));
    // A drive letter needs a token boundary: the trailing s:/ in https://
    // is not a Windows path. Corrupting public provenance URLs changes the
    // source hash of an adapter composition and invalidates portable approval.
    return value.replace(/(^|[^a-z0-9])([a-z]:[\\/][^\s"<>]+)/gi, (_, prefix) => `${prefix}[local-path]`).replace(/([?&](?:token|key|secret)=)[^&#\s]+/gi, '$1[redacted]');
  }
  return value;
}

const RENDER_MODES = [
  { backend: 'software', choice: 'software' },
  { backend: 'software', choice: 'auto' },
  { backend: 'hardware', choice: 'auto' },
  { backend: 'hardware', choice: 'hardware' }
];

function matchingRenderKey(expected, input, runtime, renderer, renderEvidenceKey) {
  if (renderer !== undefined) {
    if (!renderer || typeof renderer.mediaFrames !== 'boolean' || !Number.isFinite(renderer.browserBuild) ||
        !RENDER_MODES.some(mode => mode.backend === renderer.backend && mode.choice === renderer.choice)) return false;
    const { backend, choice, browserBuild, mediaFrames, raster } = renderer;
    // raster (desenho em CPU ou GPU emulada) entrou na chave em 12/2026; evidência anterior não tem o campo
    if (raster !== undefined && !(backend === 'software' && ['cpu', 'gl'].includes(raster))) return false;
    return renderEvidenceKey(input, runtime, { backend, choice, browserBuild, mediaFrames, ...(raster ? { raster } : {}) }) === expected;
  }
  // Older evidence either predates the renderer fields or omitted them from the
  // result even though the render key already included them.
  if (renderEvidenceKey(input, runtime) === expected) return true;
  return Number.isFinite(runtime.browserBuild) && RENDER_MODES.some(mode => [false, true].some(mediaFrames =>
    [undefined, 'cpu', 'gl'].some(raster => (!raster || mode.backend === 'software') && renderEvidenceKey(input, runtime, { ...mode, browserBuild: runtime.browserBuild, mediaFrames, ...(raster ? { raster } : {}) }) === expected)));
}

function verifyReview(projectId, spec, evidence, engine) {
  const { compositionHash, fileHashSync, renderKeyRuntime, renderEvidenceKey } = require('../creative/creative-engine');
  const { storage } = require('../storage');
  const { mediaService } = require('../media/media-service');
  try {
    if (!spec.review?.approved || !evidence?.ok || evidence.draft || !evidence.diagnostics?.deterministic ||
        evidence.start !== 0 || evidence.end !== spec.duration) return false;
    const html = engine.source(projectId, spec.id);
    if (compositionHash(spec, html) !== spec.sourceHash || evidence.sourceHash !== spec.sourceHash || spec.review.sourceHash !== spec.sourceHash) return false;
    const assets = (spec.assets || []).map(a => fileHashSync(mediaService.resolveMediaFile(projectId, a.mediaName)));
    const key = spec.review.evidenceId;
    const input = { hash: spec.sourceHash, html, assets, width: evidence.width, start: evidence.start, end: evidence.end, stillsOnly: false };
    if (key !== evidence.evidenceId || key !== spec.renderEvidenceId ||
        !matchingRenderKey(key, input, renderKeyRuntime(engine), evidence.renderer, renderEvidenceKey)) return false;
    const output = path.join(storage.projectPaths(projectId).raw, path.basename(spec.renderedMediaName || ''));
    return spec.review.renderedMediaName === spec.renderedMediaName && spec.review.outputHash === evidence.outputHash && fileHashSync(output) === evidence.outputHash;
  } catch { return false; }
}
module.exports = { portableMetadata, verifyReview };
