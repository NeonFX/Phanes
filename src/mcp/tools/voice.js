'use strict';
const { VOICE_TOOL_DEFINITIONS } = require('../schemas/voice');
const names = new Set(VOICE_TOOL_DEFINITIONS.map(t => t.name));
const READ = { voice_models: ['status', 'list', 'plan'], voice_library: ['list', 'catalog'], voice_narration: ['list', 'status', 'assets', 'cleanup-plan', 'compare'] };
function voiceActionScope(name, action) { return names.has(name) ? (READ[name].includes(action) ? 'read' : 'edit') : null; }
// conferência do texto falado por trecho: o que foi ouvido e onde difere (sem tempos internos de alinhamento)
const publicFidelity = f => !f ? null : !f.checked ? { checked: false, reason: f.reason } : { checked: true, verdict: f.verdict, words: f.words, errors: f.errors, heard: f.heard, substitutions: f.substitutions, missing: f.missing, extra: f.extra, uncutTail: f.cutAt == null ? f.tailWords : [], attempts: f.attempts, trimmedSeconds: f.trimmedSeconds };
function publicNarration(n, { offset = 0, limit = 20 } = {}) {
  const take = Math.min(50, Math.max(0, limit));
  return { id: n.id, projectId: n.projectId, title: n.title, status: n.status, progress: n.progress, step: n.step, error: n.error || null, version: n.version, generationId: n.generationId, identity: require('../../core/voice/voice-identity').identity(n), fidelity: require('../../core/voice/voice-fidelity').summary(n.segments), duration: n.duration, mediaName: n.mediaName, config: n.config, totalSeconds: n.totalSeconds, totalSegments: n.segments.length, completedSegments: n.segments.filter(s => s.status === 'completed').length, offset, nextOffset: offset + take < n.segments.length && take ? offset + take : null,
    ...(take ? { segments: n.segments.slice(offset, offset + take).map(s => ({ id: s.id, text: s.text.slice(0, 480), textTruncated: s.text.length > 480 || undefined, status: s.status, start: s.start, result: s.result ? { mediaName: s.result.mediaName, execution: s.result.execution || null, usage: s.result.usage || null, sha256: s.result.sha256, duration: s.result.duration, bytes: s.result.bytes, cached: s.result.cached, fidelity: publicFidelity(s.result.fidelity), generationSeconds: s.result.generationSeconds, realTimeFactor: s.result.realTimeFactor, peakVramBytes: s.result.memory?.peakVramBytes, peakRamBytes: s.result.memory?.peakRamBytes, gpu: s.result.memory?.gpu } : null })) } : {}) };
}
async function executeVoiceTool(name, args, ctx = {}) {
  if (!names.has(name)) return undefined;
  if (voiceActionScope(name, args.action) === 'edit') require('../security').authorizeToolCall('timeline_apply_operations', ctx.scopes);
  const models = require('../../core/voice/tts-model-manager');
  const { voiceService: voice } = require('../../core/voice/voice-service');
  const { ttsProvider } = require('../../core/voice/tts-provider');
  const a = args.action, pid = args.projectId;
  if (name === 'voice_models') {
    if (['status', 'list'].includes(a)) return { ...models.status(), providerState: ttsProvider.status() };
    if (a === 'plan') return models.installPlan(args.modelId);
    if (a === 'install') return models.beginInstall(args.modelId, args);
    if (a === 'setup-runtime') return models.setupRuntime(args);
    if (a === 'verify') return models.verify(args.modelId);
    if (a === 'unload') { if (ttsProvider.busy) throw Object.assign(new Error('Cancele o job antes de descarregar'), { code: 'TTS_BUSY' }); return ttsProvider.unload(); }
    if (a === 'remove' || a === 'remove-runtime') return models.remove(args.modelId, { confirm: args.confirm, runtime: a === 'remove-runtime', provider: args.provider });
    if (a === 'cancel-install') return models.cancelInstall();
  }
  if (name === 'voice_library') {
    if (a === 'list' || a === 'catalog') return voice.voices(args);
    if (a === 'evaluate' || a === 'favorite') return voice.evaluate(args);
    if (a === 'settings') return require('../../core/voice/voice-catalog').settings(args);
    if (a === 'save') return voice.saveVoice(args);
    if (a === 'delete') return voice.deleteVoice(args.voiceId);
    if (a === 'transcribe-reference') return voice.referenceTranscript(pid, args.mediaName);
  }
  if (name === 'voice_narration') {
    if (!pid) throw Object.assign(new Error('projectId é obrigatório'), { code: 'PROJECT_REQUIRED' });
    if (a === 'discard') {
      const n = voice.get(pid, args.narrationId);
      if (!['interrupted', 'cancelled', 'failed'].includes(n.status)) throw new Error('Somente jobs interrompidos, cancelados ou falhos podem ser marcados como descartáveis');
      if (args.confirm !== true) return { code: 'CONFIRMATION_REQUIRED', consequence: 'Encerra a proteção da retomada. Não apaga arquivos; permite solicitar limpeza posterior. Enquanto preservada, a narração ainda pode ser regenerada.' };
      n.status = 'abandoned'; n.step = 'Marcada como descartável por solicitação explícita'; voice.persist(n); return { ok: true, audioDeleted: false };
    }
    if (['assets', 'cleanup-plan', 'cleanup', 'hide', 'unhide', 'restore'].includes(a)) {
      const audio = require('../../core/voice/voice-audio-management');
      if (a === 'assets') return audio.inventory(args);
      if (a === 'cleanup-plan') return audio.plan(args);
      if (a === 'cleanup') return audio.execute(args);
      if (a === 'restore') return audio.restore(pid, args.narrationId);
      return audio.history(pid, args.narrationIds || [args.narrationId], a === 'hide');
    }
    if (a === 'compare') return voice.comparison(pid, args.narrationIds);
    if (a === 'list') { const all = voice.list(pid).narrations, offset = args.offset || 0, limit = args.limit || 20; return { total: all.length, offset, nextOffset: offset + limit < all.length ? offset + limit : null, narrations: all.slice(offset, offset + limit).map(n => publicNarration(n, { limit: 0 })) }; }
    if (a === 'status') return { narration: publicNarration(voice.get(pid, args.narrationId), args), providerState: ttsProvider.status() };
    if (a === 'generate' || a === 'preview') { const r = voice.start(pid, { ...args, preview: a === 'preview' }); return { ...r, narration: publicNarration(r.narration, args) }; }
    if (a === 'resume' || a === 'regenerate') { const r = voice.resume(pid, args.narrationId, args.changes || []); return { ...r, narration: publicNarration(r.narration, args) }; }
    if (a === 'cancel') return voice.cancel(pid, args.narrationId);
    if (a === 'insert') return voice.insert(pid, args.narrationId, args);
    if (a === 'align') return voice.align(pid, args.narrationId, args);
    if (a === 'treat') {
      const n = voice.get(pid, args.narrationId), vp = require('../../core/voice/voice-processing'), { mediaService } = require('../../core/media/media-service'), { timelineEngine } = require('../../core/timeline/timeline-engine');
      if (n.status !== 'completed') throw Object.assign(new Error('Conclua a geração antes de tratar a voz'), { code: 'TTS_NOT_READY' });
      const files = n.segments.filter(s => s.result).map(s => mediaService.resolveMediaFile(pid, s.result.mediaName));
      // a revisão pedida vale antes da análise; depois aplica na timeline relida (editar no meio não descarta a análise)
      if (!args.dryRun) timelineEngine.assertRevision(pid, args.expectedRevision);
      const r = await vp.analyzeAsync(files, args.voice || {});
      const previews = await vp.writePreviewsAsync(files, r.chain, require('node:path').join(require('../../core/storage').storage.projectPaths(pid).base, 'voice', n.id, 'treatment'));
      if (args.dryRun) return { dryRun: true, ...r, previews };
      const ids = new Set((n.placements || []).flatMap(p => p.clipIds)), tl = timelineEngine.getTimeline(pid);
      const ops = tl.clips.filter(c => ids.has(c.id)).map(c => ({ type: 'setClipProps', clipId: c.id, props: { audio: { voice: r.chain } } }));
      if (!ops.length) throw Object.assign(new Error('Insira a narração na timeline antes de tratar (insert)'), { code: 'TTS_NOT_PLACED' });
      const applied = timelineEngine.applyOperations(pid, ops, { expectedRevision: tl.revision, tool: 'voice_narration', summary: `Tratamento de voz em ${ops.length} clipe(s)` });
      return { ...r, previews, revision: applied.revision, clipIds: ops.map(o => o.clipId) };
    }
    if (a === 'analyze') {
      const n = voice.get(pid, args.narrationId), { audioService } = require('../../core/audio/audio-service');
      return { segments: await Promise.all(n.segments.filter(s => s.result).map(s => audioService.analyzeAudio(pid, s.result.mediaName))) };
    }
  }
  throw Object.assign(new Error('Ação de voz inválida'), { code: 'TTS_INVALID_ACTION' });
}
module.exports = { executeVoiceTool, voiceActionScope };
