'use strict';
// Worker fixa e confiável: executa a verificação de dependências (rápida, completa ou de um componente) fora da
// thread principal do servidor. Recebe as capacidades já resolvidas e o cache de SHA da thread principal; devolve
// o manifesto (ou o componente) e o cache de SHA atualizado, só JSON.
const { parentPort, workerData } = require('node:worker_threads');
const { dependencyManager } = require('./dependency-manager');

(async () => {
  const { quick = true, caps = null, componentId = null, sha = [] } = workerData || {};
  try {
    for (const [k, v] of sha) dependencyManager.shaCache.set(k, v);
    if (componentId) {
      const component = await dependencyManager._checkComponent(componentId, { quick, caps });
      parentPort.postMessage({ ok: true, component, sha: [...dependencyManager.shaCache] });
    } else {
      const res = await dependencyManager.verifyAll({ quick, inline: true, caps });
      parentPort.postMessage({ ok: true, manifest: res.manifest, lastCheckedAt: res.lastCheckedAt, sha: [...dependencyManager.shaCache] });
    }
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err?.message || String(err), code: err?.code, statusCode: err?.statusCode });
  }
})();
