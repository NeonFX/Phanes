'use strict';
// Metadata/validation for composition engines. Execution remains in CreativeEngine's
// existing Chromium sandbox; preview/export consume its reviewed canonical asset.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vendor = path.join(__dirname, '../vendor/professional');
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const ADAPTERS = Object.freeze({
  native: { id: 'native', version: '1', editable: 'source-and-parameters', dependencies: [], license: 'Creative Studio original' },
  'hyperframes-waapi': { id: 'hyperframes-waapi', version: '1', editable: 'source-and-parameters', dependencies: ['hyperframes-waapi', 'hyperframes-path-traveler'], license: 'Apache-2.0', origin: 'https://github.com/heygen-com/hyperframes', commit: 'e426ce4eb44517db3f65105f1e05cb7b762cd950' },
  three: { id: 'three', version: '1', editable: 'source-and-parameters', dependencies: ['three', 'creative/stage'], license: 'MIT / original stage kit' }
});
function runtimeFingerprint() {
  return hash(['hyperframes-waapi.js', 'hyperframes-path-traveler.js'].map(f => fs.readFileSync(path.join(vendor, f))).map(b => hash(b)).join(':'));
}
function resolveAdapter(input = {}) {
  const id = input.id || 'native', adapter = ADAPTERS[id];
  if (!adapter) throw Object.assign(new Error(`Unsupported composition adapter: ${id}`), { code: 'ADAPTER_UNAVAILABLE' });
  if (input.version && input.version !== adapter.version) throw Object.assign(new Error('Unsupported adapter version'), { code: 'ADAPTER_VERSION' });
  if (input.dependencies?.some(d => !adapter.dependencies.includes(d))) throw Object.assign(new Error('Undeclared adapter dependency'), { code: 'DEPENDENCY_UNAVAILABLE' });
  return { ...adapter, resources: { network: false, audio: 'canonical-tracks', memoryMiB: 1536, deadlineSeconds: 600 }, fonts: ['Inter', 'EB Garamond', 'JetBrains Mono'], fallback: 'error-preserve-current-timeline', cache: 'shared-content-hash', ...(id === 'hyperframes-waapi' ? { runtimeHash: runtimeFingerprint() } : {}) };
}
module.exports = { resolveAdapter, runtimeFingerprint, ADAPTERS };
