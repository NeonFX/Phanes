#!/usr/bin/env node
'use strict';
process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT ||= '0'; // áudio de teste não é fala: sem conferência por transcrição aqui
// Small directed checks, never used as a substitute for real inference/listening.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const ROOT = path.resolve(__dirname, '../..'), OUT = require('./lib/qa').outDir('qwen-tts');
process.env.CREATIVE_STUDIO_TTS_HOME ||= path.join(process.env.LOCALAPPDATA, 'CreativeStudio/optional/qwen3-tts');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const { voiceService: voice, segmentText, config } = require('../../src/core/voice/voice-service');
const { storage, atomicWriteJsonSync } = require('../../src/core/storage');
const { ttsProvider } = require('../../src/core/voice/tts-provider');
const { mediaService, computeFileSha256 } = require('../../src/core/media/media-service');
const { timelineEngine } = require('../../src/core/timeline/timeline-engine');
const { executeMcpTool: call } = require('../../src/mcp/tools');
const { renderService } = require('../../src/core/export/render-service');
const ctx = { scopes: ['read', 'edit', 'render'], clientName: 'tts-directed-validation' };
const text = 'Hoje vamos montar um vídeo completo, do roteiro até a exportação.';
const reportFile = path.join(OUT, 'validation.json');
const report = require('../../src/core/voice/tts-model-manager').read(reportFile, {});
const save = () => atomicWriteJsonSync(reportFile, report);
const pause = ms => new Promise(r => setTimeout(r, ms));
async function preflight() {
  // os cinco checkpoints do Qwen3-TTS (o Chatterbox entra na mesma lista com outro provider)
  assert.equal(require('../../src/core/voice/tts-model-manager').MODELS.filter(m => m.provider === 'qwen3-tts').length, 5);
  assert.throws(() => config({ modelId: '0.6B-CustomVoice', instructions: 'happy' }), e => e.code === 'TTS_UNSUPPORTED_CONTROL');
  assert.throws(() => config({ modelId: '0.6B-Base' }), e => e.code === 'TTS_INVALID_ID' || e.code === 'TTS_CONSENT_REQUIRED');
  assert.deepEqual(segmentText('Uma frase. Outra frase!'), ['Uma frase.', 'Outra frase!']);
  const long = 'palavra '.repeat(1000).trim(); assert.equal(segmentText(long).join(' '), long);
  const plan = await call('voice_models', { action: 'install', modelId: '0.6B-CustomVoice' }, ctx); assert.equal(plan.code, 'CONFIRMATION_REQUIRED');
  await assert.rejects(call('voice_models', { action: 'remove-runtime', confirm: true }, { scopes: ['read'] }), /scope|escopo|permiss/i);
  await assert.rejects(call('voice_narration', { action: 'generate', projectId: 'qa', text: 'Oi', executable: 'arbitrary.exe' }, ctx), /inválid/i);
  report.preflight = { ok: true, checkedAt: new Date().toISOString(), realInference: false, checks: ['five official checkpoints', '0.6B capabilities', 'clone authorization', 'sentence/word boundaries', 'download confirmation', 'MCP read scope', 'reject arbitrary arguments'] }; save(); console.log(JSON.stringify(report.preflight));
}
async function generate(label, modelId, script, instructions) {
  const p = storage.createProject({ title: `QA TTS ${label}`, resolution: '720p', fps: 30 });
  const r = await call('voice_narration', { action: 'generate', projectId: p.id, modelId, text: script, language: 'Portuguese', speaker: 'Ryan', seed: 12345, ...(instructions ? { instructions } : {}) }, ctx);
  await voice.wait(); const n = voice.get(p.id, r.narration.id);
  report[label] = { projectId: p.id, narrationId: n.id, status: n.status, modelId, error: n.error, segments: n.segments, duration: n.duration, totalSeconds: n.totalSeconds, workerAfter: ttsProvider.status(), realInference: n.status === 'completed', listening: 'pending human assessment' }; save();
  assert.equal(n.status, 'completed', JSON.stringify(n.error)); assert.equal(ttsProvider.status().workerPid, null);
  const source = mediaService.resolveMediaFile(p.id, n.mediaName);
  fs.copyFileSync(source, path.join(OUT, `${label}-pt-BR.wav`));
  const info = await mediaService.probeFile(source); assert(info.audio && info.duration > 0 && info.channels === 1 && info.sampleRate === 24000);
  return { p, n };
}
async function align(p, n) {
  const r = await call('voice_narration', { action: 'align', projectId: p.id, narrationId: n.id }, ctx);
  const mi = require('../../src/core/vision/media-intelligence-service').mediaIntelligenceService;
  for (;;) {
    const j = mi.getJob(p.id, r.analysisJob.id);
    if (!j || !['running', 'queued'].includes(j.status)) { if (j?.status === 'failed') throw Error(JSON.stringify(j.error)); break; }
    await pause(1000);
  }
  return r;
}
async function exportShort(p, label) {
  const { job, completionPromise } = renderService.enqueueRenderJob(p.id, { mode: 'export', engine: 'canvas', encoder: 'libx264', resolution: '720p', range: { start: 0, end: Math.min(6, timelineEngine.getTimeline(p.id).duration) } });
  await completionPromise; assert.equal(job.status, 'completed', job.error);
  fs.copyFileSync(job.outputPath, path.join(OUT, `${label}.mp4`));
  return { jobId: job.id, file: path.join(OUT, `${label}.mp4`), sha256: await computeFileSha256(job.outputPath) };
}
async function fast() {
  const { p, n } = await generate('fast', '0.6B-CustomVoice', text);
  await call('voice_narration', { action: 'insert', projectId: p.id, narrationId: n.id }, ctx);
  report.fast.alignment = await align(p, n); report.fast.export = await exportShort(p, 'fast-export'); save();
}
async function quality() { await generate('quality', '1.7B-VoiceDesign', text, 'Voz masculina brasileira, adulta, natural, tom conversacional, ritmo moderado, boa dicção e expressividade discreta.'); }
async function corpus() {
  const script = [text, 'Você percebeu a diferença? Ótimo! Então vamos revisar as pausas antes de publicar.', 'Com 8 GB de VRAM, a GPU processa o Qwen3-TTS no Windows 11, enquanto o FFmpeg prepara o render em 30 FPS para o YouTube.', 'Neste tutorial do Phanes, vamos comparar o preview com o resultado final e explicar por que uma boa narração precisa manter clareza, ritmo e estabilidade, mesmo quando o roteiro combina termos em inglês com palavras em português brasileiro.', 'O modelo gerou quatorze verificações, mas três precisaram ser revisadas.', 'Agora observe a diferença entre a primeira versão e o resultado final.'].join('\n\n');
  fs.writeFileSync(path.join(OUT, 'portuguese-corpus.txt'), script);
  await generate('fast-corpus', '0.6B-CustomVoice', script);
  await generate('quality-corpus', '1.7B-VoiceDesign', script, 'Voz masculina brasileira, adulta, natural, tom conversacional, ritmo moderado, boa dicção e expressividade discreta.');
}
async function segments() {
  const script = `${text}\n\nO modelo gerou quatorze verificações, mas três precisaram ser revisadas.\n\nAgora observe a diferença entre a primeira versão e o resultado final.`;
  const { p, n } = await generate('segments', '0.6B-CustomVoice', script);
  await call('voice_narration', { action: 'insert', projectId: p.id, narrationId: n.id }, ctx);
  await align(p, n);
  const { creativeEngine: engine } = require('../../src/core/creative/creative-engine');
  const comp = await engine.create(p.id, { id: 'tts-sync-proof', name: 'TTS sync check', mode: 'code', duration: Math.min(15, n.duration), width: 640, height: 360, html: '<!doctype html><body style="background:#151518;color:white"><h1>Narração em português</h1><script>window.__creativeRender=t=>{};</script></body>', sync: { timelineStart: 0, envelope: true } });
  assert.equal((await engine.syncState(p.id, comp.composition)).stale, false);
  const before = n.segments.map(s => ({ id: s.id, sha256: s.result.sha256 }));
  await call('voice_narration', { action: 'regenerate', projectId: p.id, narrationId: n.id, changes: [{ segmentId: n.segments[1].id, text: 'O modelo gerou quinze verificações, e duas precisaram ser revisadas com atenção antes da publicação do vídeo.', fresh: true }] }, ctx);
  await voice.wait(); const next = voice.get(p.id, n.id); assert.equal(next.status, 'completed', JSON.stringify(next.error));
  assert.equal(next.segments[0].result.sha256, before[0].sha256); assert.equal(next.segments[2].result.sha256, before[2].sha256); assert.notEqual(next.segments[1].result.sha256, before[1].sha256);
  assert(Math.abs(next.segments[1].result.duration - n.segments[1].result.duration) > .1, 'Use a measurably different duration for the timing test');
  fs.copyFileSync(mediaService.resolveMediaFile(p.id, next.mediaName), path.join(OUT, 'segments-after-regeneration.wav'));
  const stale = await engine.syncState(p.id, comp.composition); assert.equal(stale.stale, true);
  const tl = timelineEngine.getTimeline(p.id), clips = tl.clips.filter(c => c.syntheticVoice?.narrationId === n.id).sort((a,b)=>a.start-b.start);
  assert(Math.abs(clips[2].start - clips[1].start - clips[1].duration) < .05);
  report.segments.regeneration = { unaffectedHashesPreserved: true, changedHash: next.segments[1].result.sha256, stale, timings: clips.map(c => ({ start: c.start, duration: c.duration })) };
  report.segments.alignment = await align(p, next);
  report.segments.export = await exportShort(p, 'segments-export');
  await packageSegments(p);
}
async function packageSegments(p) {
  const { projectPackageService: packages } = require('../../src/core/project/project-package-service');
  const packaged = packages.exportProjectPackage(p.id, { mode: 'full', outputPath: path.join(OUT, 'tts-segments.zip'), overwrite: true });
  report.segments.package = packaged;
  const reopened = packages.importProjectPackage(packaged.outputPath || packaged.filePath || packaged.path, { conflictPolicy: 'new_project', customTitle: 'QA TTS reaberto' });
  report.segments.reopened = { projectId: reopened.project.id, clips: timelineEngine.getTimeline(reopened.project.id).clips.length, narrations: voice.list(reopened.project.id).narrations.length };
  assert(report.segments.reopened.narrations > 0); save();
}
(async () => {
  await preflight();
  if (process.argv.includes('--fast')) await fast();
  if (process.argv.includes('--quality')) await quality();
  if (process.argv.includes('--corpus')) await corpus();
  if (process.argv.includes('--segments')) await segments();
  if (process.argv.includes('--finish-segments')) await packageSegments({ id: report.segments.projectId });
  if (process.argv.includes('--measure')) {
    for (const label of ['fast', 'quality', 'segments']) {
      const entry = report[label], n = voice.get(entry.projectId, entry.narrationId);
      entry.audioAnalysis = await require('../../src/core/audio/audio-service').audioService.analyzeAudio(entry.projectId, n.mediaName);
      assert.notEqual(entry.audioAnalysis.integratedLufs, null); assert.notEqual(entry.audioAnalysis.truePeakDbfs, null);
      save();
    }
  }
  console.log(JSON.stringify({ ok: true, report: reportFile }));
})().catch(e => { console.error(e); save(); voice.shutdown(); process.exitCode = 1; });
