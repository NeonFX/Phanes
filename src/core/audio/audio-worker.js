'use strict';
/**
 * Processo filho para medições de áudio que usam spawnSync em série (voice-processing.analyze faz
 * dezenas de passadas do FFmpeg). Rodar no servidor travaria a interface por ~40 s; aqui o processo
 * pai só espera a resposta. Entrada: caminho de um JSON { task, files, overrides }. Saída: uma linha JSON.
 */
const fs = require('node:fs');

async function main() {
  const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (input.task === 'voice-analyze') {
    const vp = require('../voice/voice-processing');
    const r = vp.analyze(input.files, input.overrides || {});
    return { ok: true, result: { chain: r.chain, before: r.before, after: r.after, fundamental: r.fundamental, sampleRate: r.sampleRate } };
  }
  throw new Error(`Tarefa desconhecida: ${input.task}`);
}

if (require.main === module) {
  main().then(out => { process.stdout.write(JSON.stringify(out)); process.exit(0); }, err => { process.stdout.write(JSON.stringify({ ok: false, error: String(err.message || err), code: err.code || null })); process.exit(0); });
}

/** No processo pai: roda uma tarefa neste arquivo e devolve o resultado. */
module.exports.runTask = function runTask(payload, { timeout = 10 * 60 * 1000 } = {}) {
  const path = require('node:path'), os = require('node:os');
  const { spawn } = require('node:child_process');
  const file = path.join(os.tmpdir(), `cs-audio-task-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  fs.writeFileSync(file, JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [__filename, file], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(Object.assign(new Error('Análise de áudio demorou demais'), { code: 'AUDIO_TIMEOUT' })); }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      try { fs.rmSync(file, { force: true }); } catch {}
      let j = null; try { j = JSON.parse(out); } catch {}
      if (!j) return reject(Object.assign(new Error(`Análise de áudio falhou: ${err.slice(-300)}`), { code: 'AUDIO_WORKER_FAILED' }));
      if (!j.ok) return reject(Object.assign(new Error(j.error), { code: j.code || 'AUDIO_ANALYSIS_FAILED' }));
      resolve(j.result);
    });
  });
};
