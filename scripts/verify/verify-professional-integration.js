'use strict';
// Focused engineering contracts; real productions are exercised by the stdio
// runner. Does not write to the user's projects or run the reference kit scripts.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), vm = require('node:vm');
const root = path.resolve(__dirname, '../..'), out = require('./lib/qa').outDir('professional-integration');
fs.mkdirSync(out, { recursive: true });
process.env.CREATIVE_STUDIO_STORAGE = path.join(out, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(out, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(out, 'no-legacy');
const { storage, timelineEngine } = require('../../src/core');
const { executeMcpTool } = require('../../src/mcp/tools');
const { professionalSpeech } = require('../../src/core/speech/professional-speech');
const { editorialLearning } = require('../../src/core/direction/editorial-learning');
const { compositionHash, sha } = require('../../src/core/creative/creative-engine');
const checks = [];
const pass = n => { checks.push(n); console.log('PASS', n); };
async function main() {
  const p = storage.createProject({ title: 'Professional contract QA', fps: '30000/1001' }), q = storage.createProject({ title: 'Other project' });
  const ctx = { scopes: ['read'], clientName: 'contracts' };
  const discovery = await executeMcpTool('creative_workflow', { action: 'discover' }, ctx);
  assert.equal(discovery.workflows.length, 3); assert(discovery.workflows.every(w => w.checkpoints.length === 4)); pass('MCP discovers executable workflow contracts');
  await assert.rejects(() => executeMcpTool('creative_workflow', { action: 'start', projectId: p.id, workflowId: 'narrative-explainer', inputs: { mediaName: 'test.mp4', materialType: 'narration' } }, ctx), /permiss|scope|autoriz/i); pass('Read scope cannot start or mutate a workflow');
  const before = timelineEngine.getTimeline(p.id).revision;
  const f = editorialLearning.apply(p.id, { action: 'propose', feedback: 'A interface aparece pequena demais.', condition: { materialType: 'screen-with-narration' }, rules: { minUiTextPx: 28 }, sceneId: 'demo', origin: { kind: 'user-comment', evidence: 'frame-1' }, correction: { reviewId: 'review-local' } }).pending.at(-1);
  editorialLearning.apply(p.id, { action: 'activate', preferenceId: f.id });
  assert.equal(editorialLearning.applicable(p.id, { materialType: 'screen-with-narration' }).length, 1);
  assert.equal(editorialLearning.applicable(p.id, { materialType: 'narration' }).length, 0);
  assert.equal(editorialLearning.applicable(q.id, { materialType: 'screen-with-narration' }).length, 0);
  assert.equal(timelineEngine.getTimeline(p.id).revision, before); pass('Feedback scope/condition prevents project leakage and silent edits');
  editorialLearning.apply(p.id, { action: 'retire', preferenceId: f.id }); assert.equal(editorialLearning.applicable(p.id, { materialType: 'screen-with-narration' }).length, 0); pass('Editorial rule can be retired');
  const fps = { num: 30000, den: 1001 }, d = 120 * fps.den / fps.num;
  const speech = { duration: d, words: [{ text: 'Uma', start: .3, end: .8 }, { text: 'frase.', start: 2, end: 2.5 }], deletes: [{ start: .9, end: 1.9 }], candidates: [], provenance: {} };
  const edl = professionalSpeech.conform(speech, { acceptedCutIds: [] }, fps);
  assert(edl.keeps.every(k => Math.abs(k.start * fps.num / fps.den - Math.round(k.start * fps.num / fps.den)) < 1e-6));
  assert(edl.keeps.some(k => k.sourceStart <= 2 && k.sourceEnd >= 2.5)); pass('Rational FPS EDL retains complete words on frame boundaries');
  assert.throws(() => professionalSpeech.conform({ ...speech, candidates: [{ id: 'bad', cut: { start: .4, end: 2.2 } }] }, { acceptedCutIds: ['bad'] }, fps), /truncate/); pass('Explicit cuts cannot silently truncate source words');
  const legacy = { version: 'creative-composition/1', mode: 'code', duration: 2, fps: 30, width: 1280, height: 720, parameters: {}, parameterSchema: {}, assets: [], seed: 1 };
  assert.equal(compositionHash(legacy, 'source'), compositionHash({ ...legacy, provenance: { license: 'legacy' } }, 'source')); pass('Legacy composition source hash contract is preserved');
  const { portableMetadata } = require('../../src/core/project/portable-evidence');
  assert.equal(portableMetadata('Original + https://github.com/heygen-com/hyperframes'), 'Original + https://github.com/heygen-com/hyperframes');
  assert.equal(portableMetadata('From C:\\private\\file.mp4'), 'From [local-path]');
  assert.equal(portableMetadata('https://example.com/asset?token=secret'), 'https://example.com/asset?token=[redacted]');
  const external = { ...legacy, adapter: require('../../src/core/creative/composition-adapters').resolveAdapter({ id: 'hyperframes-waapi' }), provenance: { source: 'https://github.com/heygen-com/hyperframes', license: 'Apache-2.0' } };
  assert.equal(compositionHash(external, 'source'), compositionHash(portableMetadata(external), 'source')); pass('Portability preserves public provenance/hash while redacting local paths and credentials');
  assert.throws(() => require('../../src/core/creative/composition-adapters').resolveAdapter({ id: 'motion-canvas' }), /Unsupported/); pass('Unavailable engines fail explicitly without placeholder fallback');
  assert.throws(() => require('../../src/core/creative/professional-components').prepare({ parameters: { cues: [0, 2, 1, 4] } }), /ordered/); pass('Persistent scene rejects inconsistent narration cues');
  assert.equal(require('../../src/core/creative/professional-components').prepare({ duration: 15 }).parameters.cues.at(-1), 12); pass('Catalog minimum duration has a valid editable default timing');
  const art = require('../../src/core/direction/art-direction').artDirection.set(p.id, { system: 'night-lab' });
  const emptyIntro = require('../../src/core/creative/narrative-scenes').narrativeScenes.layout({ kind: 'comparison', duration: 7, eyebrow: 'Comparação', sides: { before: { title: 'Antes', at: 2, items: [{ label: 'Pequeno', at: 2 }] }, after: { title: 'Agora', at: 4, items: [{ label: 'Legível', at: 4 }] } } }, art);
  assert(emptyIntro.report.firstMeaningfulAt >= 2); pass('Empty-intro control exposes late explanatory content despite an early eyebrow');
  // Regressions from the actual upstream WAAPI adapter: wall-clock drift at
  // discovery, authored paused offset, late animation and reverse seek.
  class Anim { constructor(t = 0, state = 'running') { this.currentTime = t; this.playState = state; this.playbackRate = 1; this.timeline = timeline; this.effect = { getComputedTiming: () => ({ endTime: 3000 }) }; } addEventListener() {} pause() { this.playState = 'paused'; } }
  const timeline = {}, a = new Anim(137), b = new Anim(350, 'paused'), list = [a, b];
  class Element { animate() { const v = new Anim(); list.push(v); return v; } }
  const sandbox = { window: {}, Element, document: { timeline, getAnimations: () => list }, console, Animation: Anim };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/vendor/professional/hyperframes-waapi.js'), 'utf8'), sandbox);
  const adapter = sandbox.window.__creativeWaapi; adapter.discover(); adapter.seek({ time: 2 }); assert.equal(a.currentTime, 2000); assert.equal(b.currentTime, 2350);
  const late = new Element().animate(); adapter.seek({ time: 3 }); assert.equal(late.currentTime, 1000); adapter.seek({ time: 1 }); assert.equal(a.currentTime, 1000); assert.equal(b.currentTime, 1350); pass('Original HyperFrames adapter preserves offset, late baseline and reverse seeking');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/vendor/professional/manifest.json')));
  for (const f of manifest.outputs) assert.equal(sha(fs.readFileSync(path.join(root, 'src/vendor/professional', f.file))), f.sha256);
  pass('Incorporated code matches the licensed dependency manifest');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ checks, count: checks.length }, null, 2));
}
main().catch(e => { console.error(e); process.exitCode = 1; });
