'use strict';
/**
 * Quem está editando agora: o usuário (editor desktop/REST) ou um agente (MCP stdio/HTTP, scripts).
 *
 * As mesmas operações canônicas servem aos dois lados. A distinção só existe para as decisões que
 * pertencem ao usuário: trechos protegidos ("mantenha esse trecho exatamente como está") e a
 * concessão de autorização para alterá-los. O contexto é propagado por AsyncLocalStorage a partir de
 * executeMcpTool, de modo que serviços internos (sound design, legendas, workflows) chamados por um
 * agente herdam a mesma identidade sem precisar repassar `transport` em cada chamada.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const store = new AsyncLocalStorage();
// Transportes do editor manual. Tudo o mais (stdio, streamable-http, mcp, scripts) é agente.
const USER_TRANSPORTS = new Set(['web', 'rest-api', 'http', 'internal', 'web-ui']);

function describe(context = {}) {
  const transport = context.transport || 'mcp';
  const agent = !USER_TRANSPORTS.has(transport);
  // sessão e app do cliente MCP: agrupam o que o agente fez ("o que o agente fez" no Revisar)
  return { transport, clientName: context.clientName || 'mcp-client', agent, ...(agent && context.sessionId ? { sessionId: String(context.sessionId) } : {}), ...(agent && context.clientApp ? { clientApp: String(context.clientApp).slice(0, 60) } : {}) };
}
/** Executa fn dentro do contexto; um contexto externo (ex.: workflow iniciado pelo agente) prevalece. */
function run(context, fn) {
  if (store.getStore()) return fn();
  return store.run(describe(context), fn);
}
function current() { return store.getStore() || null; }
function isAgent() { return Boolean(store.getStore()?.agent); }
module.exports = { run, current, isAgent, describe, USER_TRANSPORTS };
