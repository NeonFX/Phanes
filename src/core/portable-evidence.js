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

// Rebuild the original render key: source, exact asset bytes, runtime libraries,
// adapter, worker and render interval must all still match the reviewed evidence.
function verifyReview(projectId, spec, evidence, engine) {
  const { sha, stable, compositionHash, fileHashSync } = require('./creative-engine');
  const { storage } = require('./storage');
  const { mediaService } = require('./media-service');
  try {
    if (!spec.review?.approved || !evidence?.ok || !evidence.diagnostics?.deterministic || evidence.start !== 0 || evidence.end !== spec.duration) return false;
    const html = engine.source(projectId, spec.id);
    if (compositionHash(spec, html) !== spec.sourceHash || evidence.sourceHash !== spec.sourceHash || spec.review.sourceHash !== spec.sourceHash) return false;
    const assets = (spec.assets || []).map(a => fileHashSync(mediaService.resolveMediaFile(projectId, a.mediaName)));
    const key = sha(stable({ hash: spec.sourceHash, html, assets, width: evidence.width, start: evidence.start, end: evidence.end, stillsOnly: false, worker: sha(fs.readFileSync(path.join(__dirname, 'creative-render-worker.js'))), adapter: sha(fs.readFileSync(path.join(__dirname, 'creative-source.js'))), libraries: engine.capabilities().contract.libraries }));
    const output = path.join(storage.projectPaths(projectId).raw, path.basename(spec.renderedMediaName || ''));
    return key === spec.review.evidenceId && key === spec.renderEvidenceId && spec.review.renderedMediaName === spec.renderedMediaName && spec.review.outputHash === evidence.outputHash && fileHashSync(output) === evidence.outputHash;
  } catch { return false; }
}
module.exports = { portableMetadata, verifyReview };
