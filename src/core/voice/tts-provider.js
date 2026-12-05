'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { killProcessTree } = require('../../integrations/tool-locator');
const models = require('./tts-model-manager');
const fail = (code, message) => Object.assign(new Error(message), { code });

/** One private NDJSON worker process (one Python runtime, one checkpoint loaded at a time). */
class WorkerTtsProvider {
  constructor(providerId = 'qwen3-tts') { this.providerId = providerId; this.child = null; this.pending = new Map(); this.sequence = 0; this.busy = false; this.metrics = null; this.tail = ''; this.workerReady = null; }
  get definition() { return models.PROVIDERS[this.providerId]; }
  async start(onProgress) {
    if (this.child) return this.workerReady;
    const python = models.pythonPath(this.providerId);
    if (!fs.existsSync(python)) throw fail('TTS_RUNTIME_MISSING', `Instale o runtime opcional ${this.definition.label} em Vozes IA / Modelos.`);
    const child = spawn(python, ['-u', path.resolve(__dirname, '../../tts', this.definition.worker)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } });
    this.child = child; this.tail = '';
    this.workerReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(fail('TTS_WORKER_TIMEOUT', this.tail || 'Runtime não iniciou')); this.stop(); }, 120000);
      const lines = readline.createInterface({ input: child.stdout });
      lines.on('line', line => {
        let msg; try { msg = JSON.parse(line); } catch { return; }
        if (msg.event) { this.metrics = msg; this.onProgress?.(msg); if (msg.event === 'ready') { clearTimeout(timer); resolve(msg); } return; }
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); msg.error ? p.reject(Object.assign(new Error(msg.error.message), msg.error)) : p.resolve(msg.result); }
      });
      child.stderr.on('data', c => { this.tail = (this.tail + c).slice(-4000); });
      const ended = code => { clearTimeout(timer); const e = fail('TTS_WORKER_EXIT', `Worker encerrado (${code}): ${this.tail.slice(-1200)}`); reject(e); for (const p of this.pending.values()) p.reject(e); this.pending.clear(); if (this.child === child) this.child = null; };
      child.on('error', ended); child.on('exit', ended);
    });
    return this.workerReady;
  }
  async request(data, onProgress) {
    if (onProgress) this.onProgress = onProgress;
    await this.start();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(fail('TTS_GENERATION_TIMEOUT', 'Tempo limite do segmento excedido; partes concluídas foram preservadas')); this.stop(); }, data.action === 'unload' ? 60000 : 30 * 60 * 1000);
      const done = fn => value => { clearTimeout(timer); fn(value); };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.child.stdin.write(JSON.stringify({ ...data, id }) + '\n', err => { if (err) { this.pending.delete(id); clearTimeout(timer); reject(err); } });
    });
  }
  /** Contract checks before anything reaches the worker. Subclasses state what each engine accepts. */
  validate() {}
  async generate(modelId, data, onProgress) {
    const m = models.model(modelId);
    if (m.provider !== this.providerId) throw fail('TTS_MODE_CONFLICT', 'Checkpoint de outro provedor de voz');
    if (data.mode !== m.mode || (data.revision && data.revision !== m.revision)) throw fail('TTS_MODE_CONFLICT', 'Checkpoint, revisão e tipo de geração incompatíveis');
    this.validate(m, data);
    if (!models.installed(modelId)) throw fail('TTS_MODEL_MISSING', 'Checkpoint não instalado. Consulte voice_models antes de gerar.');
    return this.request({ ...data, modelId, revision: m.revision, action: 'generate', modelDir: models.modelDir(modelId) }, onProgress);
  }
  async unload() { try { if (this.child) this.metrics = await this.request({ action: 'unload' }); } finally { this.stop(); } return { unloaded: true, metrics: this.metrics }; }
  stop() {
    const child = this.child; this.child = null;
    if (child) { try { child.stdin.end(); } catch {} killProcessTree(child); }
    for (const p of this.pending.values()) p.reject(fail('CANCELLED', 'Geração de voz cancelada'));
    this.pending.clear();
  }
  status() { return { busy: this.busy, workerPid: this.child?.pid || null, metrics: this.metrics }; }
}

class QwenTtsProvider extends WorkerTtsProvider {
  constructor() { super('qwen3-tts'); }
  validate(m, data) {
    if (m.mode !== 'custom' && data.speaker) throw fail('TTS_MODE_CONFLICT', 'Clonagem e VoiceDesign não recebem speaker oficial');
    if (m.mode === 'custom' && !models.SPEAKERS.includes(data.speaker)) throw fail('TTS_SPEAKER', 'CustomVoice exige speaker oficial');
    if (m.mode === 'design' && !data.instructions?.trim()) throw fail('TTS_DESCRIPTION_REQUIRED', 'VoiceDesign exige descrição vocal');
    if (m.mode === 'clone' && (!data.voiceId || !data.referencePath || !data.referenceHash || !['icl', 'x-vector'].includes(data.cloneMode) || data.instructions)) throw fail('TTS_CLONE_CONTRACT', 'Base exige referência válida e modo ICL/x-vector, sem speaker ou estilo CustomVoice');
  }
}

/** Chatterbox Multilingual pt-BR: built-in voice (custom) or zero-shot from an authorized reference (clone, audio prompt only). */
class ChatterboxTtsProvider extends WorkerTtsProvider {
  constructor() { super('chatterbox'); }
  validate(m, data) {
    if (data.instructions?.trim()) throw fail('TTS_UNSUPPORTED_CONTROL', 'Chatterbox não aceita instruções de estilo; use sampling.exaggeration');
    if (data.language !== 'Portuguese') throw fail('TTS_LANGUAGE', 'Chatterbox pt-BR gera apenas português do Brasil');
    if (m.mode === 'custom' && !models.speakersOf(m.id).includes(data.speaker)) throw fail('TTS_SPEAKER', 'A voz embutida do Chatterbox pt-BR é "Padrao"');
    if (m.mode === 'clone' && (data.speaker || !data.voiceId || !data.referencePath || !data.referenceHash || data.cloneMode !== 'prompt' || data.referenceText || data.referenceTextHash)) throw fail('TTS_CLONE_CONTRACT', 'Chatterbox clona pelo áudio de referência autorizado (cloneMode=prompt), sem transcrição nem speaker');
  }
}

/** Routes each checkpoint to its engine. One generation at a time across engines (shared GPU lease in voice-service). */
class TtsRouter {
  constructor() { this.workers = { 'qwen3-tts': new QwenTtsProvider(), chatterbox: new ChatterboxTtsProvider() }; this.busy = false; this.metrics = null; }
  workerFor(modelId) { return this.workers[models.model(modelId).provider]; }
  get child() { return Object.values(this.workers).find(w => w.child)?.child || null; }
  async generate(modelId, data, onProgress) { const w = this.workerFor(modelId); const r = await w.generate(modelId, data, onProgress); this.metrics = w.metrics; return r; }
  async unload() { let last = { unloaded: true, metrics: this.metrics }; for (const w of Object.values(this.workers)) if (w.child) { last = await w.unload(); this.metrics = last.metrics; } return last; }
  stop() { for (const w of Object.values(this.workers)) w.stop(); }
  status() { const active = Object.values(this.workers).find(w => w.child); return { busy: this.busy, workerPid: active?.child?.pid || null, provider: active?.providerId || null, metrics: active?.metrics || this.metrics }; }
}
const ttsProvider = new TtsRouter();
process.once('exit', () => { for (const w of Object.values(ttsProvider.workers)) { try { w.child?.kill(); } catch {} } });
module.exports = { WorkerTtsProvider, QwenTtsProvider, ChatterboxTtsProvider, TtsRouter, ttsProvider };
