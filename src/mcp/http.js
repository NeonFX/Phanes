'use strict';

const crypto = require('node:crypto');
const {
  registerMcpSession,
  touchMcpSession,
  removeMcpSession,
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
  const clientNameHeader = String(req.headers['x-mcp-client'] || req.headers['user-agent'] || 'http-mcp-client').slice(0, 80);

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

  if (sessionIdHeader && httpTransports.has(sessionIdHeader)) {
    const entry = httpTransports.get(sessionIdHeader);
    touchMcpSession(sessionIdHeader, clientNameHeader);
    await entry.transport.handleRequest(req, res, parsedBody);
    return;
  }

  // Create a new StreamableHTTPServerTransport session
  const { StreamableHTTPServerTransport, createMcpServerInstance } = mcpSdk();
  const newSessionId = crypto.randomUUID();
  const sessionMeta = registerMcpSession({
    sessionId: newSessionId,
    clientName: clientNameHeader,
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
  httpTransports.set(newSessionId, { transport, server, sessionMeta });

  await transport.handleRequest(req, res, parsedBody);
}

module.exports = {
  handleMcpHttpRequest,
  httpTransports
};
