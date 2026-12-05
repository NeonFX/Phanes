'use strict';
// O core não importa src/mcp. Quem no core precisa chamar uma ferramenta MCP (os fluxos profissionais de
// skill-execution) usa este registro; src/mcp/tools/index.js se registra ao carregar. Esses fluxos só rodam a partir
// de uma ferramenta MCP, então o despachante já está registrado quando são chamados.
const registry = { execute: null, authorize: null };

function registerToolDispatcher({ execute, authorize } = {}) {
  if (execute) registry.execute = execute;
  if (authorize) registry.authorize = authorize;
}

function need(name) {
  const fn = registry[name];
  if (!fn) throw Object.assign(new Error('O servidor MCP não foi carregado neste processo: não há como chamar ferramentas.'), { code: 'MCP_NOT_LOADED' });
  return fn;
}

module.exports = {
  registerToolDispatcher,
  executeTool: (...args) => need('execute')(...args),
  authorizeToolCall: (...args) => need('authorize')(...args)
};
