'use strict';
// Worker fixa e confiável: executa a verificação rápida de dependências fora da thread principal do servidor.
// Recebe as capacidades já resolvidas e o cache de SHA da thread principal; devolve só o manifesto (JSON).
const { parentPort, workerData } = require('node:worker_threads');
const { dependencyManager } = require('./dependency-manager');

(async () => {
  try {
    for (const [k, v] of workerData?.sha || []) dependencyManager.shaCache.set(k, v);
    const res = await dependencyManager.verifyAll({ quick: true, inline: true, caps: workerData?.caps || null });
    parentPort.postMessage({ ok: true, manifest: res.manifest, lastCheckedAt: res.lastCheckedAt });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err?.message || String(err) });
  }
})();
