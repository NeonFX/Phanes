'use strict';
const method = { custom: 'generate_custom_voice', design: 'generate_voice_design', clone: 'generate_voice_clone' };
/** Chatterbox pt-BR: recibo próprio (um motor, um método; a voz vem da embutida ou do áudio de referência). */
function matchesChatterbox(execution, c) {
  if (!execution || execution.contractVersion !== 2 || execution.fallbackUsed !== false || execution.provider !== 'chatterbox' || execution.actualModelType !== 'chatterbox_multilingual' || execution.languageId !== 'pt' || execution.modelId !== c.modelId || execution.revision !== c.revision || execution.mode !== c.mode || execution.sdkMethod !== 'ChatterboxMultilingualTTS.generate') return false;
  const ordered = value => JSON.stringify(Object.fromEntries(Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b))));
  if (execution.seed !== c.seed || ordered(execution.sampling) !== ordered(c.sampling)) return false;
  if (c.mode === 'clone') return c.cloneMode === 'prompt' && execution.cloneMode === 'prompt' && execution.voiceId === c.voiceId && execution.referenceHash === c.referenceHash && execution.referenceRead === true && execution.transcriptUsed === false && execution.transcriptHash === null && execution.embeddingElements > 0;
  return c.mode === 'custom' && execution.speaker === c.speaker && execution.builtinVoice === true;
}
const isChatterbox = c => { try { return require('./tts-model-manager').model(c.modelId).provider === 'chatterbox'; } catch { return false; } };
function matches(execution, c) {
  if (isChatterbox(c)) return matchesChatterbox(execution, c);
  if (!execution || execution.contractVersion !== 2 || execution.fallbackUsed !== false || execution.actualModelType !== ({ custom: 'custom_voice', clone: 'base', design: 'voice_design' })[c.mode] || execution.modelId !== c.modelId || execution.revision !== c.revision || execution.mode !== c.mode || execution.sdkMethod !== method[c.mode]) return false;
  const ordered = value => JSON.stringify(Object.fromEntries(Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b))));
  if (execution.seed !== c.seed || ordered(execution.sampling) !== ordered(c.sampling)) return false;
  if (c.mode === 'clone') return execution.voiceId === c.voiceId && execution.referenceHash === c.referenceHash && execution.cloneMode === c.cloneMode && execution.referenceRead === true && execution.transcriptHash === c.referenceTextHash && execution.transcriptUsed === (c.cloneMode === 'icl') && execution.referenceCodesPresent === (c.cloneMode === 'icl') && execution.embeddingElements > 0 && execution.iclMode === (c.cloneMode === 'icl') && execution.xVectorOnly === (c.cloneMode === 'x-vector');
  if (c.mode === 'custom') return execution.speaker === c.speaker;
  return execution.instructionsHash === require('./voice-reference').textHash(c.instructions);
}
function identity(n) {
  const c = n.config, completed = n.segments.filter(s => s.result), proofs = completed.map(s => s.result.execution), proven = n.status === 'completed' && completed.length === n.segments.length && completed.every(s => matches(s.result.execution, c) && s.result.usage?.jobId === n.id && s.result.usage?.generationId === n.generationId && s.result.usage?.segmentId === s.id);
  if (!proven) return { verified: false, type: c.mode, label: c.mode === 'custom' ? `${c.modelId} · ${c.speaker} · execução sem recibo` : `${c.modelId} · ${c.mode === 'clone' ? 'referência registrada' : 'descrição registrada'} · execução sem recibo`, voiceId: c.voiceId || null, cloneMode: null, reason: 'Metadados de configuração não comprovam parâmetros efetivos do SDK; gerações antigas não são reclassificadas.' };
  const e = proofs[0], voice = c.mode === 'custom' ? e.speaker : e.voiceName || (c.mode === 'design' ? `Descrição: ${String(c.instructions).slice(0, 100)}` : e.voiceId);
  return { verified: true, type: c.mode, label: `${c.modelId} · ${voice} · ${c.locale || c.language}${c.mode === 'clone' ? ` · ${e.cloneMode === 'icl' ? 'ICL' : e.cloneMode === 'prompt' ? 'áudio de referência' : 'X-vector'}` : ''}`, voiceId: e.voiceId || null, voiceName: e.voiceName || null, cloneMode: e.cloneMode || null, sdkMethod: e.sdkMethod, jobId: n.id, generationId: n.generationId, version: n.version, allCached: completed.every(s => s.result.cached), sourceExecutions: proofs.map(e => ({ jobId: e.jobId, generationId: e.generationId, segmentId: e.segmentId })), perceptualSimilarityApproved: false };
}
module.exports = { matches, identity };
