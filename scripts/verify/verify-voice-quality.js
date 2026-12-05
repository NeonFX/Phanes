'use strict';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT ||= '0'; // áudio de teste não é fala: sem conferência por transcrição aqui
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict'), { spawnSync } = require('node:child_process');
const OUT = path.resolve(__dirname, '../../.qa/voice-quality', process.argv.includes('--real') ? 'real' : `directed-${Date.now()}`);
fs.mkdirSync(OUT, { recursive: true });
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'no-legacy');
process.env.CREATIVE_STUDIO_TTS_HOME = process.argv.includes('--real') ? path.join(process.env.LOCALAPPDATA, 'CreativeStudio/optional/qwen3-tts') : path.join(OUT, 'optional');
const { storage, uid, atomicWriteJsonSync } = require('../../src/core/storage');
const { voiceService: voice, config } = require('../../src/core/voice/voice-service');
const { mediaService, computeFileSha256 } = require('../../src/core/media/media-service');
const { timelineEngine } = require('../../src/core/timeline/timeline-engine');
const models = require('../../src/core/voice/tts-model-manager'), catalog = require('../../src/core/voice/voice-catalog'), audio = require('../../src/core/voice/voice-audio-management');
const { executeMcpTool } = require('../../src/mcp/tools');
const ctx = { scopes: ['read', 'edit'], clientName: 'voice-quality-directed' };
const call = (name, args, scopes = ctx.scopes) => executeMcpTool(name, args, { ...ctx, scopes });
const nv = (args, scopes) => call('voice_narration', args, scopes), lv = args => call('voice_library', args);
const source = path.resolve(__dirname, '../../dist/voice-studio-validation/fast-pt-BR.wav');
async function fixture(project, { preview = true, status = 'completed', speaker = 'Ryan' } = {}) {
  const id = uid('tts'), seg = uid('seg'), raw = storage.projectPaths(project.id).raw, segmentName = `tts-${id}-${seg}.wav`, masterName = `tts-${id}-narration.wav`;
  fs.copyFileSync(source, path.join(raw, segmentName)); fs.copyFileSync(source, path.join(raw, masterName));
  await mediaService.listMedia(project.id); const idx = mediaService.loadIndex(project.id);
  for (const name of [segmentName, masterName]) idx[name].syntheticVoice = { provider: 'qwen3-tts', narrationId: id, modelId: '0.6B-CustomVoice', synthetic: true }; mediaService.saveIndex(project.id, idx);
  const c = config({ modelId: '0.6B-CustomVoice', speaker }), sha256 = await computeFileSha256(source), fingerprint = require('node:crypto').createHash('sha256').update(id).digest('hex');
  const n = { id, projectId: project.id, title: `Fixture ${id}`, synthetic: true, preview, config: c, createdAt: new Date().toISOString(), status, version: 1, mediaName: masterName, duration: idx[masterName].duration, segments: [{ id: seg, text: 'Amostra sintética de teste.', status: 'completed', result: { mediaName: segmentName, fingerprint, sha256, bytes: fs.statSync(source).size, duration: idx[masterName].duration } }] };
  voice.persist(n); return n;
}
async function runDirected() {
  const p = storage.createProject({ title: 'QA Voice audio lifecycle' }), q = storage.createProject({ title: 'QA saved project references' });
  const checked = (await lv({ action: 'catalog', language: 'Portuguese', locale: 'pt-BR' })).speakers;
  assert.equal(checked.length, 9); assert(checked.every(s => s.nativeLocale !== 'pt-BR' && s.supportsPortuguese)); assert.match(checked.find(s => s.id === 'Eric').nativeLanguage, /Sichuan/);
  const a = await fixture(p), b = await fixture(p, { speaker: 'Aiden' }), used = await fixture(p, { preview: false }), interrupted = await fixture(p, { status: 'interrupted' });
  const review = await lv({ action: 'evaluate', projectId: p.id, narrationId: a.id, listened: true, scores: { naturalness: 4, narrationFitness: 4, pronunciation: 3 }, notes: 'QA fixture, not a human voice judgment', observedAccent: 'Fixture', approved: false });
  assert.equal(review.review.source, 'personal');
  assert.notEqual(catalog.identity(a.config).key, catalog.identity(config({ ...a.config, modelId: '1.7B-CustomVoice' })).key);
  assert.notEqual(catalog.identity(a.config).key, catalog.identity(config({ ...a.config, language: 'English', locale: 'en' })).key);
  const d = config({ modelId: '1.7B-VoiceDesign', instructions: catalog.DESIGN_STARTERS[0].instructions });
  assert.notEqual(catalog.identity(d).key, catalog.identity({ ...d, instructions: d.instructions + ' Mais grave.' }).key);
  assert.notEqual(catalog.identity(d).key, catalog.identity({ ...d, sampling: { temperature: .7 } }).key);
  await lv({ action: 'favorite', projectId: p.id, narrationId: a.id, favorite: true });
  const favs = await lv({ action: 'catalog', language: 'Portuguese', locale: 'pt-BR', modelId: a.config.modelId, favoritesOnly: true }); assert.equal(favs.entries.length, 1); assert.equal(favs.entries[0].id, 'Ryan');
  const restart = spawnSync(process.execPath, ['-e', "const c=require('./src/core/voice/voice-catalog');process.stdout.write(JSON.stringify(c.read().entries))"], { cwd: path.resolve(__dirname, '../..'), env: process.env, encoding: 'utf8', windowsHide: true }); assert.equal(restart.status, 0, restart.stderr); assert(JSON.parse(restart.stdout)[review.key].favorite);
  await assert.rejects(() => lv({ action: 'evaluate', projectId: p.id, narrationId: a.id, scores: { naturalness: 5 } }), /ouça|escuta|Ouça/);
  await assert.rejects(() => nv({ action: 'cleanup', projectId: p.id, narrationIds: [a.id], confirm: true, planToken: 'fake' }, ['read']), /Permissão negada/);
  await nv({ action: 'hide', projectId: p.id, narrationIds: [a.id] }); assert(voice.get(p.id, a.id).hiddenAt); await nv({ action: 'unhide', projectId: p.id, narrationIds: [a.id] }); assert(!voice.get(p.id, a.id).hiddenAt);
  // References in saved compositions and timeline recovery must protect bytes.
  const paths = storage.projectPaths(q.id); atomicWriteJsonSync(path.join(paths.compositions, 'fixture/spec.json'), { assets: [{ mediaName: used.mediaName }] });
  atomicWriteJsonSync(path.join(paths.revisions, 'revision-fixture.json'), { clips: [{ mediaName: used.segments[0].result.mediaName }] });
  let plan = await nv({ action: 'cleanup-plan', projectId: p.id, narrationIds: [used.id] }); assert.equal(plan.files.length, 0); assert(plan.blocked.some(b => b.reasons.some(r => /compositions|timeline/.test(r))));
  plan = await nv({ action: 'cleanup-plan', projectId: p.id, narrationIds: [interrupted.id] }); assert.equal(plan.files.length, 0);
  const inv = await nv({ action: 'assets', projectId: p.id, sort: 'size' }); assert(inv.assets.length >= 8); assert.equal(inv.totals.logicalBytes, audio.inventory().totals.logicalBytes);
  const segment = inv.assets.find(x => x.mediaName === a.segments[0].result.mediaName); plan = await nv({ action: 'cleanup-plan', projectId: p.id, assetIds: [segment.id] }); assert.equal(plan.files.length, 0);
  // Recoverable removal does not free bytes and can be restored after restart.
  const removeArgs = { projectId: p.id, narrationIds: [b.id], mode: 'remove-project' };
  plan = await nv({ action: 'cleanup-plan', ...removeArgs }); assert.equal(plan.files.length, 2);
  const removed = await nv({ action: 'cleanup', ...removeArgs, planToken: plan.planToken, confirm: true }); assert(removed.undoAvailable); assert.equal(removed.physicalRecoveredBytes, 0); assert(!fs.existsSync(path.join(storage.projectPaths(p.id).raw, b.mediaName)));
  await nv({ action: 'restore', projectId: p.id, narrationId: b.id }); assert.equal(voice.get(p.id, b.id).mediaName, b.mediaName);
  // Hardlinked imported original is excluded and survives deletion of the generated link.
  const human = path.join(storage.projectPaths(p.id).raw, 'imported-original.wav'); fs.linkSync(path.join(storage.projectPaths(p.id).raw, a.mediaName), human);
  plan = await nv({ action: 'cleanup-plan', projectId: p.id, narrationIds: [a.id, b.id] }); assert.equal(plan.files.length, 4); assert(plan.physicalRecoverableBytes < plan.logicalBytes);
  const confirmArgs = { projectId: p.id, narrationIds: [a.id, b.id], confirm: true, planToken: plan.planToken };
  const unconfirmed = await nv({ action: 'cleanup', projectId: p.id, narrationIds: [a.id, b.id] }); assert.equal(unconfirmed.code, 'CONFIRMATION_REQUIRED');
  const result = await nv({ action: 'cleanup', ...confirmArgs }); assert.equal(result.removed.length, 4); assert.equal(result.logicalUnlinkedBytes, plan.logicalBytes); assert.equal(result.physicalRecoveredBytes, plan.physicalRecoverableBytes); assert(fs.existsSync(human));
  const old = await fixture(p); old.createdAt = '2020-01-01T00:00:00.000Z'; voice.persist(old);
  const olderArgs = { projectId: p.id, previewsOnly: true, modelId: '0.6B-CustomVoice', olderThanDays: 30 };
  const oldPlan = await nv({ action: 'cleanup-plan', ...olderArgs }); assert.deepEqual(oldPlan.generations, [old.id]);
  const one = await nv({ action: 'cleanup', ...olderArgs, confirm: true, planToken: oldPlan.planToken }); assert.equal(one.removed.length, 2);
  // An interrupted job in any registered workspace protects its shared cache.
  const cache = path.join(models.rootDir(), 'cache'); fs.mkdirSync(cache, { recursive: true });
  const fp = interrupted.segments[0].result.fingerprint, cacheFile = path.join(cache, fp + '.wav'); fs.copyFileSync(source, cacheFile); atomicWriteJsonSync(path.join(cache, fp + '.json'), { managedAudioVersion: 1, sha256: await computeFileSha256(source) });
  plan = await nv({ action: 'cleanup-plan', projectId: p.id, cacheOnly: true }); assert(plan.blocked.length); assert(fs.existsSync(cacheFile));
  const orphan = 'a'.repeat(64); fs.copyFileSync(source, path.join(cache, orphan + '.wav')); atomicWriteJsonSync(path.join(cache, orphan + '.json'), { managedAudioVersion: 1 });
  const cleanCache = await nv({ action: 'cleanup-plan', projectId: p.id, cacheOnly: true }); assert(cleanCache.files.some(f => f.mediaName === orphan + '.wav')); const cacheResult = await nv({ action: 'cleanup', projectId: p.id, cacheOnly: true, confirm: true, planToken: cleanCache.planToken }); assert(cacheResult.logicalUnlinkedBytes > 0); assert(fs.existsSync(cacheFile));
  const pendingFp = 'b'.repeat(64), pendingFile = path.join(cache, pendingFp + '.tmp.wav'); fs.copyFileSync(source, pendingFile); atomicWriteJsonSync(path.join(cache, pendingFp + '.pending.json'), { managedAudioVersion: 1, narrationId: interrupted.id });
  assert((await nv({ action: 'cleanup-plan', projectId: p.id, cacheOnly: true })).blocked.some(b => b.mediaName === pendingFp + '.tmp.wav'));
  assert.equal((await nv({ action: 'discard', projectId: p.id, narrationId: interrupted.id })).code, 'CONFIRMATION_REQUIRED');
  await nv({ action: 'discard', projectId: p.id, narrationId: interrupted.id, confirm: true });
  const discarded = { projectId: p.id, narrationIds: [interrupted.id], cacheOnly: true }, discardPlan = await nv({ action: 'cleanup-plan', ...discarded });
  assert(discardPlan.files.some(f => f.mediaName === pendingFp + '.tmp.wav'));
  await nv({ action: 'cleanup', ...discarded, confirm: true, planToken: discardPlan.planToken }); assert(!fs.existsSync(pendingFile));
  // Validate token invalidation when a previously unused generation acquires a reference.
  const fresh = await fixture(p); const stale = await nv({ action: 'cleanup-plan', projectId: p.id, narrationIds: [fresh.id] });
  atomicWriteJsonSync(path.join(paths.snapshots, 'fixture.json'), { clips: [{ mediaName: fresh.mediaName }] }); await assert.rejects(() => nv({ action: 'cleanup', projectId: p.id, narrationIds: [fresh.id], confirm: true, planToken: stale.planToken }), /mudaram/);
  // A portable preserved project still reopens after unrelated cleanup.
  const { projectPackageService: packages } = require('../../src/core/project/project-package-service');
  timelineEngine.getTimeline(p.id); const zipped = packages.exportProjectPackage(p.id, { mode: 'full', outputPath: path.join(OUT, 'preserved.zip'), overwrite: true });
  const reopened = packages.importProjectPackage(zipped.outputPath, { conflictPolicy: 'new_project', customTitle: 'Reopened after audio cleanup' }); const reopenedId = reopened.project?.id || reopened.projectId; assert(storage.getProject(reopenedId)); assert(voice.list(reopenedId).narrations.some(n => n.id === used.id));
  const report = { ok: true, out: OUT, metadata: true, persistentIdentityAndFavorites: true, ratingsAreIsolatedFixtures: true, realInference: false, comparisonPlayback: 'covered by separate --real run', preservedSavedProjectAndComposition: true, protectedSegmentsAndResumableJobs: true, historyUndoAndProjectRestore: true, individualAndBatchCleanup: true, hardlinkedHumanOriginalPreserved: true, logicalUnlinkedBytes: result.logicalUnlinkedBytes, physicalRecoveredBytes: result.physicalRecoveredBytes, observedVolumeFreeDeltaBytes: result.observedVolumeFreeDeltaBytes, stalePlanRefused: true, portableReopened: reopenedId };
  atomicWriteJsonSync(path.join(OUT, 'validation.json'), report); console.log(JSON.stringify(report));
}
async function runReal() {
  assert(models.installed('0.6B-CustomVoice'), 'Existing model required; this script never downloads');
  const project = storage.createProject({ title: 'QA PT-BR Ryan vs Aiden · existing checkpoint' });
  const outputs = [];
  const text = 'Hoje vamos transformar uma ideia em resultado, com clareza e expressão.';
  for (const speaker of ['Ryan', 'Aiden', 'Ryan']) {
    const n = voice.start(project.id, { preview: true, text, speaker, seed: 241115, language: 'Portuguese', locale: 'pt-BR' }).narration;
    console.log(JSON.stringify({ event: 'started', speaker, id: n.id })); await voice.wait(); const final = voice.get(project.id, n.id); assert.equal(final.status, 'completed', JSON.stringify(final.error)); outputs.push(final);
  }
  assert(outputs[2].segments.every(s => s.result.cached));
  const hashesBefore = await Promise.all(outputs.slice(0, 2).map(n => computeFileSha256(mediaService.resolveMediaFile(project.id, n.mediaName))));
  const comparison = await nv({ action: 'compare', projectId: project.id, narrationIds: outputs.slice(0, 2).map(n => n.id) });
  assert(comparison.sameText && comparison.playbackOnly); assert(comparison.samples.every(s => s.playbackGain > 0 && s.playbackGain <= 1));
  const hashesAfter = await Promise.all(outputs.slice(0, 2).map(n => computeFileSha256(mediaService.resolveMediaFile(project.id, n.mediaName)))); assert.deepEqual(hashesAfter, hashesBefore);
  for (let i = 0; i < 2; i++) fs.copyFileSync(mediaService.resolveMediaFile(project.id, outputs[i].mediaName), path.join(OUT, `${outputs[i].config.speaker}-pt-BR.wav`));
  const report = { ok: true, projectId: project.id, existingCheckpointOnly: true, newVideos: false, sampleText: text, comparison, cachedRepeat: outputs[2].id, sourceWavsUnchanged: true, personalRatingsCreated: false, subjectiveQualityApproved: false, samples: outputs.slice(0, 2).map(n => ({ id: n.id, speaker: n.config.speaker, duration: n.duration, result: n.segments[0].result })) };
  atomicWriteJsonSync(path.join(OUT, 'comparison.json'), report); console.log(JSON.stringify({ ok: true, projectId: project.id, comparison: comparison.samples.map(s => ({ speaker: s.config.speaker, lufs: s.integratedLufs, playbackGain: s.playbackGain })), cachedRepeat: true }));
  voice.shutdown();
}
(process.argv.includes('--real') ? runReal() : runDirected()).catch(e => { console.error(e); voice.shutdown(); process.exitCode = 1; });
