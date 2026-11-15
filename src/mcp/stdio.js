#!/usr/bin/env node
'use strict';

/**
 * Creative Studio MCP Server — Transporte stdio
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
    transport: 'stdio',
    scopes: DEFAULT_SCOPES
  });

  const server = createMcpServerInstance(session);
  const transport = new StdioServerTransport();

  process.on('SIGINT', () => {
    require('../core/voice-service').voiceService.shutdown();
    removeMcpSession(session.sessionId);
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    require('../core/voice-service').voiceService.shutdown();
    removeMcpSession(session.sessionId);
    process.exit(0);
  });

  await server.connect(transport);
  // Descoberta de FFmpeg/Python/GPU (~9 s a frio) num worker, antes da primeira chamada do agente:
  // sem isto a primeira tool que consulta capacidades bloqueava o processo com spawnSync.
  require('../integrations/tool-locator').getToolCapabilitiesAsync().catch(err => process.stderr.write(`[tool-discovery] ${err.message}\n`));
}

main().catch(err => {
  process.stderr.write(`[Creative Studio MCP stdio] Fatal error: ${err.message}\n`);
  process.exit(1);
});
