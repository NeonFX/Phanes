'use strict';

/**
 * Phanes — Servidor Principal (Web + REST API + MCP Streamable HTTP)
 * Arquitetura 100% MCP-First e independente de provedores de IA.
 * Nenhum modelo de IA é executado internamente; agentes externos conectam-se via /mcp ou stdio.
 *
 * O servidor e as rotas ficam em src/server/ (http.js monta; routes/ por área). Este arquivo fica na raiz porque o
 * Tauri, o stage-runtime e os verificadores apontam para ele: aqui só a partida (listen, endpoint de runtime,
 * encerramento) e as exportações de sempre.
 */
const { storage } = require('./src/core');
const { STORAGE_ROOT } = require('./src/core/lib/storage-paths');
const { writeRuntimeEndpoint } = require('./src/core/lib/desktop-settings');
const { dependencyManager } = require('./src/core/dependency-manager');
const { resolveMcpLauncherBinary } = require('./src/integrations/tool-locator');
const { HOST, PORT, PKG_VERSION } = require('./src/server/config');
const { createHttpServer } = require('./src/server/http');
const { sanitizeNativeError, appendBackendLog, pickPathNativeDialog } = require('./src/server/desktop-shell');

if (require.main === module) {
  try { storage.initSessionRecovery(); } catch {}
  // um envio que estava em andamento quando o programa fechou vira "retomar" (continua de onde parou)
  try { require('./src/core/publishing/publishing').recoverInterrupted(); } catch {}
  // com o programa aberto, confirma na rede quando um vídeo agendado vai ao ar (move o cartão e avisa)
  try { require('./src/core/publishing/publishing').startBackground(); } catch {}
  const server = createHttpServer();
  server.listen(PORT, HOST, () => {
    // sobras de uma queda nas pastas dos projetos (temporários de gravação e de envio de mídia); depois de o app
    // já estar respondendo, para não atrasar a abertura
    setImmediate(() => { try { storage.sweepProjectTempFiles(); } catch {} });
    const addr = server.address();
    const activePort = typeof addr === 'object' && addr ? addr.port : PORT;
    const launcher = resolveMcpLauncherBinary();
    try {
      writeRuntimeEndpoint({
        host: HOST,
        port: activePort,
        pid: process.pid,
        url: `http://${HOST}:${activePort}`,
        mcpHttpUrl: `http://${HOST}:${activePort}/mcp`,
        mcpStdioLauncher: launcher.path || null,
        storageRoot: STORAGE_ROOT,
        startedAt: new Date().toISOString(),
        version: PKG_VERSION
      });
    } catch (err) {
      console.error('[Phanes] Aviso ao gravar runtime-endpoint.json:', err.message);
    }
    require('./src/integrations/tool-locator').getToolCapabilitiesAsync().then(() => dependencyManager.verifyAll({ quick: true })).catch(err => console.error('[tool-discovery]', err.message));
    console.log(`Phanes Web & API: http://${HOST}:${activePort}`);
    console.log(`Phanes MCP (Streamable HTTP): http://${HOST}:${activePort}/mcp`);
    console.log(`Phanes MCP (stdio): ${launcher.path || 'node src/mcp/stdio.js'}`);
    console.log('Diagnóstico de FFmpeg/Python/GPU em segundo plano; servidor pronto.');
    console.log(`Armazenamento Local: ${STORAGE_ROOT}`);
  });

  const handleTerm = () => {
    try { require('./src/core/voice/voice-service').voiceService.shutdown(); } catch {}
    try { storage.flushOnShutdown(); } catch {}
    try {
      server.close(() => process.exit(0));
    } catch {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', handleTerm);
  process.on('SIGTERM', handleTerm);
}

module.exports = {
  createHttpServer,
  sanitizeNativeError,
  appendBackendLog,
  pickPathNativeDialog
};
