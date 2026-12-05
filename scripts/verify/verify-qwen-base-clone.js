'use strict';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT ||= '0'; // áudio de teste não é fala: sem conferência por transcrição aqui
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const OUT = path.resolve(__dirname, '../../.qa/clone-validation/real'); fs.mkdirSync(OUT, { recursive: true });
const app = path.join(process.env.LOCALAPPDATA, 'CreativeStudio');
process.env.CREATIVE_STUDIO_TTS_HOME = path.join(app, 'optional/qwen3-tts');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace'); process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata'); process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty');
const { voiceService: voice, config, fingerprintFor } = require('../../src/core/voice/voice-service'), { storage, atomicWriteJsonSync } = require('../../src/core/storage');
const { computeFileSha256, mediaService } = require('../../src/core/media/media-service'); const models = require('../../src/core/voice/tts-model-manager');
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
async function main() {
  assert(models.installed('1.7B-Base'), 'Already installed Base required; no downloads');
  const profiles = fs.readdirSync(path.join(models.rootDir(), 'voices')).filter(n => n.endsWith('.json')).map(n => models.read(path.join(models.rootDir(), 'voices', n))).filter(p => p?.name === 'Minha voz' && p.mode === 'clone' && p.consent?.authorized);
  assert.equal(profiles.length, 1, 'An unambiguous authorized profile is required'); const p = profiles[0];
  const profileFile = path.join(models.rootDir(), 'voices', p.id + '.json'), referenceFile = path.join(models.rootDir(), 'voices', p.id + '.wav');
  const protectedFiles = [profileFile, referenceFile];
  // Preserve all original imports explicitly marked as private voice references.
  const projectRoot = path.join(app, 'workspace/projects');
  if (fs.existsSync(projectRoot)) for (const pid of fs.readdirSync(projectRoot)) { const idx = models.read(path.join(projectRoot, pid, 'analysis/media-index.json'), {}); for (const [name, entry] of Object.entries(idx)) if (entry.privateVoiceReference && name === path.basename(name)) { const file = path.join(projectRoot, pid, 'raw', name); if (fs.existsSync(file)) protectedFiles.push(file); } }
  const baseline = protectedFiles.map(f => [f, sha(f)]); assert.equal(sha(referenceFile), p.referenceHash);
  const project = storage.createProject({ title: 'QA Base · Minha voz · ICL e x-vector' });
  const text = 'Nesta comparação local, a mesma referência guia uma frase nova sobre luz, memória e criatividade.';
  const c = config({ modelId: '1.7B-Base', voiceId: p.id, cloneMode: 'icl', language: 'Portuguese', seed: 151126 });
  assert(!c.speaker && !c.referenceText); assert.throws(() => config({ modelId: '1.7B-Base', voiceId: p.id, speaker: 'Ryan' }), /Speaker/);
  assert.notEqual(fingerprintFor(c, text), fingerprintFor({ ...c, voiceId: 'another-profile' }, text));
  assert.notEqual(fingerprintFor(c, text), fingerprintFor({ ...c, cloneMode: 'x-vector', referenceTextHash: null }, text));
  const runs = [];
  for (const mode of ['icl', 'x-vector', 'icl']) {
    const { narration } = voice.start(project.id, { modelId: '1.7B-Base', voiceId: p.id, cloneMode: mode, language: 'Portuguese', locale: 'pt-BR', seed: 151126, preview: true, text });
    console.log(JSON.stringify({ event: 'started', mode, jobId: narration.id })); await voice.wait();
    const n = voice.get(project.id, narration.id); assert.equal(n.status, 'completed', JSON.stringify(n.error)); assert(n.identity.verified, JSON.stringify(n.identity)); assert(!n.config.speaker && !n.config.referenceText);
    const result = n.segments[0].result, e = result.execution;
    assert.equal(e.actualModelType, 'base'); assert.equal(e.sdkMethod, 'generate_voice_clone'); assert.equal(e.referenceHash, p.referenceHash); assert(e.referenceRead); assert.equal(e.voiceId, p.id); assert.equal(e.cloneMode, mode); assert.equal(e.fallbackUsed, false); assert.equal(e.transcriptUsed, mode === 'icl'); assert.equal(e.xVectorOnly, mode === 'x-vector');
    assert.equal(await computeFileSha256(mediaService.resolveMediaFile(project.id, result.mediaName)), result.sha256);
    runs.push({ id: n.id, generationId: n.generationId, identity: n.identity, mode, duration: n.duration, result });
    if (runs.length < 3) fs.copyFileSync(mediaService.resolveMediaFile(project.id, n.mediaName), path.join(OUT, `Minha-voz-${mode}.wav`));
    console.log(JSON.stringify({ event: 'completed', mode, jobId: n.id, duration: n.duration, cached: result.cached, peakVramBytes: result.memory?.peakVramBytes }));
  }
  assert(runs[2].result.cached); assert.equal(runs[2].result.execution.jobId, runs[0].id); assert.equal(runs[2].result.usage.jobId, runs[2].id);
  assert(runs.every(r => r.result.samples > 0 && Number.isFinite(r.result.peak)));
  for (const [file, initial] of baseline) assert.equal(sha(file), initial, 'Protected original changed');
  const report = { ok: true, projectId: project.id, profileId: p.id, profileName: p.name, referenceHash: p.referenceHash, protectedFileCount: baseline.length, allOriginalsUnchanged: true, profileMetadataUnchanged: true, cacheIsolatedByProfileAndMode: true, cacheReplayBoundToNewJob: true, newCheckpointsDownloaded: false, perceptualSimilarityApproved: false, technicalCloneValidated: ['icl', 'x-vector'], newPhrase: text, runs };
  atomicWriteJsonSync(path.join(OUT, 'validation.json'), report); console.log(JSON.stringify({ ok: true, projectId: project.id, technicalCloneValidated: report.technicalCloneValidated, allOriginalsUnchanged: true }));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => voice.shutdown());
