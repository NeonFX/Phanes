'use strict';
/**
 * Roda um script Node num processo filho e espera a resposta: para trabalho síncrono longo (dezenas de FFmpeg em
 * série) que travaria o servidor, e com ele a interface. O script lê o JSON do caminho em process.argv[2] e escreve
 * uma linha JSON { ok, result } ou { ok: false, error, code }.
 *
 * Fica em lib para quem chama não precisar importar o módulo do script: só o caminho dele. Importar o módulo junta
 * as dependências do script (que só rodam no filho) ao grafo de quem chama.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * runNodeTask(script, payload, { timeout, label, codePrefix }) → Promise do result.
 * Erros: `${label} demorou demais` (código PREFIXO_TIMEOUT), `${label} falhou: …` (PREFIXO_WORKER_FAILED) e o
 * erro do próprio script (código dele ou PREFIXO_ANALYSIS_FAILED).
 */
function runNodeTask(script, payload, { timeout = 10 * 60 * 1000, label = 'Tarefa', codePrefix = 'TASK' } = {}) {
  const file = path.join(os.tmpdir(), `cs-task-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
  fs.writeFileSync(file, JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script, file], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(Object.assign(new Error(`${label} demorou demais`), { code: `${codePrefix}_TIMEOUT` })); }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('error', e => { clearTimeout(timer); try { fs.rmSync(file, { force: true }); } catch {} reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      try { fs.rmSync(file, { force: true }); } catch {}
      let j = null; try { j = JSON.parse(out); } catch {}
      if (!j) return reject(Object.assign(new Error(`${label} falhou: ${err.slice(-300)}`), { code: `${codePrefix}_WORKER_FAILED` }));
      if (!j.ok) return reject(Object.assign(new Error(j.error), { code: j.code || `${codePrefix}_ANALYSIS_FAILED` }));
      resolve(j.result);
    });
  });
}

module.exports = { runNodeTask };
