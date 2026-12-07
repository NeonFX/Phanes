'use strict';
/**
 * Processo filho para o trabalho de áudio que usa spawnSync em série (voice-processing.analyze e writePreviews
 * passam o áudio inteiro pelo FFmpeg várias vezes). Rodar no servidor travaria a interface pelo tempo todo; aqui o
 * processo pai só espera a resposta. Entrada: caminho de um JSON { task, ... }. Saída: uma linha JSON.
 */
const fs = require('node:fs');

async function main() {
  const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (input.task === 'voice-analyze') {
    const vp = require('../voice/voice-processing');
    return { ok: true, result: await vp.analyzeParallel(input.files, input.overrides || {}) };
  }
  if (input.task === 'voice-previews') return { ok: true, result: require('../voice/voice-processing').writePreviews(input.files, input.chain, input.dir) };
  throw new Error(`Tarefa desconhecida: ${input.task}`);
}

if (require.main === module) {
  main().then(out => { process.stdout.write(JSON.stringify(out)); process.exit(0); }, err => { process.stdout.write(JSON.stringify({ ok: false, error: String(err.message || err), code: err.code || null })); process.exit(0); });
}

/**
 * No processo pai: roda uma tarefa neste arquivo e devolve o resultado. Quem está no grafo grande do core
 * (audio-balance) chama lib/node-task com o caminho deste arquivo, para não importar a análise de voz.
 */
module.exports.runTask = function runTask(payload, { timeout = 10 * 60 * 1000 } = {}) {
  return require('../lib/node-task').runNodeTask(__filename, payload, { timeout, label: 'Análise de áudio', codePrefix: 'AUDIO' });
};
