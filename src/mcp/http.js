'use strict';

const crypto = require('node:crypto');
const {
  registerMcpSession,
  touchMcpSession,
  removeMcpSession,
  trackMcpStream,
  localMcpSessions,
  validateHttpOriginAndHost,
  DEFAULT_SCOPES
} = require('./security');

const httpTransports = new Map();

// O SDK do MCP (com zod e ajv) é ~240 dos ~340 arquivos que o servidor leria ao abrir. Ele só carrega quando um agente
// se conecta pela primeira vez, para não atrasar a abertura do programa (com o disco frio, ~2 s a menos).
let sdk = null;
function mcpSdk() {
  if (!sdk) {
    sdk = {
      StreamableHTTPServerTransport: require('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport,
      createMcpServerInstance: require('./server').createMcpServerInstance
    };
  }
  return sdk;
}

async function parseJsonBodyIfNeeded(req) {
  if (req.body !== undefined) return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('Payload MCP HTTP excede 4 MB');
    chunks.push(chunk);
  }
  if (!chunks.length) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

async function handleMcpHttpRequest(req, res) {
  try {
    validateHttpOriginAndHost(req);
  } catch (err) {
    const code = err.statusCode || 403;
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: err.message }));
    return;
  }

  const sessionIdHeader = req.headers['mcp-session-id'];
  // x-mcp-client é um nome dado de propósito; o user-agent só vale enquanto o cliente não se apresenta no initialize
  const explicitClientName = req.headers['x-mcp-client'] ? String(req.headers['x-mcp-client']).slice(0, 80) : null;
  const clientNameHeader = explicitClientName || String(req.headers['user-agent'] || 'http-mcp-client').slice(0, 80);

  if (req.method === 'DELETE' && sessionIdHeader) {
    const existing = httpTransports.get(sessionIdHeader);
    if (existing) {
      try {
        await existing.transport.close();
      } catch {}
      httpTransports.delete(sessionIdHeader);
      removeMcpSession(sessionIdHeader);
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, closedSession: sessionIdHeader }));
    return;
  }

  let parsedBody;
  if (req.method === 'POST') {
    try {
      parsedBody = await parseJsonBodyIfNeeded(req);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message }, id: null }));
      return;
    }
  }

  if (sessionIdHeader) {
    const entry = httpTransports.get(sessionIdHeader);
    if (!entry) {
      // Sessão que este processo não conhece (o Phanes foi reiniciado, ou ela ficou parada demais): 404 é o sinal
      // do protocolo para o cliente abrir uma sessão nova sozinho. Antes saía 400 e o cliente ficava preso ao id velho.
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Sessão MCP não encontrada (o Phanes foi reiniciado?). Inicie uma nova sessão.' }, id: null }));
      return;
    }
    touchMcpSession(sessionIdHeader, explicitClientName);
    if (req.method === 'GET') {
      trackMcpStream(sessionIdHeader, 1);
      res.once('close', () => trackMcpStream(sessionIdHeader, -1));
    }
    await entry.transport.handleRequest(req, res, parsedBody);
    return;
  }

  // Sem sessão, só o initialize abre uma. Qualquer outro pedido solto registrava um "agente conectado" que nunca saía.
  const opensSession = req.method === 'POST' && [].concat(parsedBody || []).some(m => m && m.method === 'initialize');
  if (!opensSession) {
    res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Server not initialized' }, id: null }));
    return;
  }

  const { StreamableHTTPServerTransport, createMcpServerInstance } = mcpSdk();
  const newSessionId = crypto.randomUUID();
  const declared = [].concat(parsedBody || []).find(m => m && m.method === 'initialize')?.params?.clientInfo?.name;
  const sessionMeta = registerMcpSession({
    sessionId: newSessionId,
    clientName: clientNameHeader,
    clientApp: typeof declared === 'string' ? declared.trim().slice(0, 80) : null,
    nameFixed: Boolean(explicitClientName),
    transport: 'streamable-http',
    scopes: DEFAULT_SCOPES
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => newSessionId,
    onsessioninitialized: sid => {
      httpTransports.set(sid, { transport, server, sessionMeta });
    }
  });

  transport.onclose = () => {
    httpTransports.delete(newSessionId);
    removeMcpSession(newSessionId);
  };

  const server = createMcpServerInstance(sessionMeta);
  await server.connect(transport);

  await transport.handleRequest(req, res, parsedBody);
  // initialize recusado (versão de protocolo inválida, corpo malformado): a sessão não nasceu, nada fica registrado
  if (!httpTransports.has(newSessionId)) {
    removeMcpSession(newSessionId);
    try { await server.close(); } catch {}
  }
  sweepIdleSessions();
}

// Cliente que fecha sem mandar DELETE deixava transporte e servidor na memória até o Phanes fechar.
const IDLE_CLOSE_MS = 12 * 60 * 60 * 1000;
let lastSweepAt = 0;
function sweepIdleSessions(now = Date.now()) {
  if (now - lastSweepAt < 10 * 60 * 1000) return;
  lastSweepAt = now;
  for (const meta of localMcpSessions()) {
    if (meta.transport !== 'streamable-http' || meta.streams > 0) continue;
    if (now - (Date.parse(meta.lastActiveAt) || 0) < IDLE_CLOSE_MS) continue;
    const entry = httpTransports.get(meta.sessionId);
    httpTransports.delete(meta.sessionId);
    removeMcpSession(meta.sessionId);
    try { entry?.transport.close(); } catch {}
  }
}

module.exports = {
  handleMcpHttpRequest,
  httpTransports
};
