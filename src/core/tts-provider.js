'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { killProcessTree } = require('../integrations/tool-locator');
const models = require('./tts-model-manager');
const fail = (code, message) => Object.assign(new Error(message), { code });

class QwenTtsProvider {
  constructor() { this.child = null; this.pending = new Map(); this.sequence = 0; this.busy = false; this.metrics = null; this.tail = ''; this.workerReady = null; }
  async start(onProgress) {
    if (this.child) return this.workerReady;
    if (!fs.existsSync(models.pythonPath())) throw fail('TTS_RUNTIME_MISSING', 'Instale o runtime opcional Qwen3-TTS em Vozes IA / Modelos.');
    const child = spawn(models.pythonPath(), ['-u', path.resolve(__dirname, '../tts/qwen_worker.py')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } });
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
  async generate(modelId, data, onProgress) {
    const m = models.model(modelId);
    if (data.mode !== m.mode || (data.revision && data.revision !== m.revision)) throw fail('TTS_MODE_CONFLICT', 'Checkpoint, revisão e tipo de geração incompatíveis');
    if (m.mode !== 'custom' && data.speaker) throw fail('TTS_MODE_CONFLICT', 'Clonagem e VoiceDesign não recebem speaker oficial');
    if (m.mode === 'custom' && !models.SPEAKERS.includes(data.speaker)) throw fail('TTS_SPEAKER', 'CustomVoice exige speaker oficial');
    if (m.mode === 'design' && !data.instructions?.trim()) throw fail('TTS_DESCRIPTION_REQUIRED', 'VoiceDesign exige descrição vocal');
    if (m.mode === 'clone' && (!data.voiceId || !data.referencePath || !data.referenceHash || !['icl', 'x-vector'].includes(data.cloneMode) || data.instructions)) throw fail('TTS_CLONE_CONTRACT', 'Base exige referência válida e modo ICL/x-vector, sem speaker ou estilo CustomVoice');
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
const ttsProvider = new QwenTtsProvider();
process.once('exit', () => { try { ttsProvider.child?.kill(); } catch {} });
module.exports = { QwenTtsProvider, ttsProvider };
