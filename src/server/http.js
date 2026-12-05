'use strict';
// O servidor HTTP: cabeçalhos, /mcp, checagem de Host/Origin e as rotas, em ordem. Cada rota devolve NEXT quando o
// pedido não é dela; a primeira que responde encerra. Erro vira JSON com status (mapErrorStatus) e mensagem limpa.
const http = require('node:http');
const { handleMcpHttpRequest } = require('../mcp/http');
const { validateHttpOriginAndHost } = require('../mcp/security');
const { PORT } = require('./config');
const { sendError, mapErrorStatus, NEXT } = require('./respond');
const { appendBackendLog, sanitizeNativeError } = require('./desktop-shell');

// Em ordem: a primeira que responde encerra o pedido. Rotas com caminhos que se sobrepõem dependem desta ordem.
const ROUTES = [
  require('./routes/ui-actions'),
  require('./routes/static'),
  require('./routes/editor'),
  require('./routes/system'),
  require('./routes/desktop'),
  require('./routes/projects'),
  require('./routes/media')
];

function createHttpServer(options = {}) {
  let serverInstance = null;
  const resolveReqPort = req => {
    const addrPort = serverInstance?.address?.()?.port;
    if (addrPort) return addrPort;
    const hostPort = Number(String(req.headers.host || '').split(':').pop());
    return Number.isInteger(hostPort) && hostPort > 0 ? hostPort : PORT;
  };

  serverInstance = http.createServer(async (req, res) => {
    try {
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');

      const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;

      // Endpoint MCP Universal (Streamable HTTP)
      if (pathname === '/mcp') {
        return await handleMcpHttpRequest(req, res);
      }

      // Validação de Host/Origin para todas as rotas locais
      validateHttpOriginAndHost(req);

      const ctx = { req, res, url, pathname, options, serverInstance, resolveReqPort };
      for (const route of ROUTES) {
        if ((await route.handle(ctx)) !== NEXT) return;
      }

      return sendError(res, 404, `Endpoint não encontrado: ${pathname}`);
    } catch (err) {
      const statusCode = mapErrorStatus(err);
      if (statusCode >= 500) {
        console.error('[Phanes Server]', err);
        appendBackendLog('ERROR', `${req.method} ${req.url || '/'} (${statusCode})`, err?.stack || err?.message || String(err));
      }
      if (!res.headersSent) {
        const extra = {};
        if (err.code) extra.code = err.code;
        if (err.path) extra.path = err.path;
        if (err.field) extra.field = err.field;
        if (err.technicalDetails) extra.technicalDetails = err.technicalDetails;
        if (err.review !== undefined) extra.review = err.review;
        if (err.expectedRevision !== undefined) extra.expectedRevision = err.expectedRevision;
        if (err.currentRevision !== undefined) extra.currentRevision = err.currentRevision;
        const safeMessage = sanitizeNativeError(err, 'Erro interno no servidor');
        sendError(res, statusCode, safeMessage, extra);
      } else {
        res.end();
      }
    }
  });

  return serverInstance;
}

module.exports = { createHttpServer };
