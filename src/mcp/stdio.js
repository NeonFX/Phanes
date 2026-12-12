#!/usr/bin/env node
'use strict';

/**
 * Phanes MCP Server — Transporte stdio
 * Uso por clientes MCP (Claude Desktop, Codex, Gemini/Argon, IDEs):
 *   node src/mcp/stdio.js
 */
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { createMcpServerInstance } = require('./server');
const { registerMcpSession, removeMcpSession, DEFAULT_SCOPES } = require('./security');

async function main() {
  const clientName = process.env.MCP_CLIENT_NAME || 'stdio-mcp-client';
  const session = registerMcpSession({
    clientName,
    nameFixed: Boolean(process.env.MCP_CLIENT_NAME),
    transport: 'stdio',
    scopes: DEFAULT_SCOPES
  });

  const server = createMcpServerInstance(session);
  const transport = new StdioServerTransport();

  const shutdown = () => {
    try { require('../core/voice/voice-service').voiceService.shutdown(); } catch {}
    removeMcpSession(session.sessionId);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // O cliente fechou o stdin: fim da sessão (no stdio, a especificação MCP encerra assim antes de mandar SIGTERM).
  // Sai já; antes o worker de descoberta de ferramentas mantinha o processo vivo ~19 s a frio, segurando os pipes.
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);

  await server.connect(transport);
  // Descoberta de FFmpeg/Python/GPU (~9 s a frio) num worker, antes da primeira chamada do agente:
  // sem isto a primeira tool que consulta capacidades bloqueava o processo com spawnSync.
  require('../integrations/tool-locator').getToolCapabilitiesAsync().catch(err => process.stderr.write(`[tool-discovery] ${err.message}\n`));
}

main().catch(err => {
  process.stderr.write(`[Phanes MCP stdio] Fatal error: ${err.message}\n`);
  process.exit(1);
});
