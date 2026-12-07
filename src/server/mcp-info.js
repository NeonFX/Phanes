'use strict';
// Painel do MCP: como conectar um cliente (comandos e configurações prontas) e o autoteste do servidor.
const fs = require('node:fs');
const path = require('node:path');
const { storage } = require('../core');
const { getAppDataDir } = require('../core/lib/desktop-settings');
const { resolveMcpLauncherBinary } = require('../integrations/tool-locator');
const { listActiveMcpSessions } = require('../mcp/security');
const { executeMcpTool } = require('../mcp/tools');
const { PUBLIC_TOOL_DEFINITIONS: TOOL_DEFINITIONS } = require('../mcp/surface');
const { RESOURCE_TEMPLATES } = require('../mcp/resources');
const { PROMPT_DEFINITIONS } = require('../mcp/prompts');
const { HOST, ROOT, PKG_VERSION } = require('./config');

const shellQuote = value => (/[\s"&|<>^]/.test(String(value)) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value));

function buildMcpIntegrationInfo(portNow) {
  const state = storage.getState();
  const launcher = resolveMcpLauncherBinary();
  const stdioLauncher = launcher.path || null;
  const httpUrl = `http://${HOST}:${portNow}/mcp`;
  const devCommand = {
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')]
  };

  const stdioCommand = stdioLauncher || process.execPath;
  const stdioArgs = stdioLauncher ? [] : [path.join(ROOT, 'src', 'mcp', 'stdio.js')];
  const envBlock = process.env.CREATIVE_STUDIO_APPDATA_DIR
    ? { env: { CREATIVE_STUDIO_APPDATA_DIR: getAppDataDir() } }
    : {};

  const clients = {
    claudeDesktop: {
      mcpServers: {
        'phanes': {
          command: stdioCommand,
          args: stdioArgs,
          ...envBlock
        }
      }
    },
    codex: {
      mcpServers: {
        'phanes': {
          type: 'stdio',
          command: stdioCommand,
          args: stdioArgs,
          ...envBlock
        }
      },
      // sem o env, o Codex abriria a pasta de dados padrão e não veria os projetos desta instalação
      // (string JSON é string básica válida em TOML: mesmas aspas e escapes)
      toml: `[mcp_servers.phanes]\ncommand = ${JSON.stringify(stdioCommand)}\nargs = ${JSON.stringify(stdioArgs)}${envBlock.env
        ? `\nenv = { ${Object.entries(envBlock.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }` : ''}`
    },
    genericStdio: {
      command: stdioCommand,
      args: stdioArgs,
      ...envBlock
    },
    genericHttp: {
      transport: 'streamable-http',
      url: httpUrl
    },
    // Claude Code registra o servidor com um comando só, colado no terminal
    claudeCode: `claude mcp add phanes${process.env.CREATIVE_STUDIO_APPDATA_DIR ? ` --env CREATIVE_STUDIO_APPDATA_DIR=${shellQuote(getAppDataDir())}` : ''} -- ${[stdioCommand, ...stdioArgs].map(shellQuote).join(' ')}`
  };

  return {
    ok: true,
    httpUrl,
    stdioLauncher,
    stdioLauncherAvailable: Boolean(stdioLauncher),
    devCommand,
    toolCount: TOOL_DEFINITIONS.length,
    tools: TOOL_DEFINITIONS.map(t => ({ name: t.name, description: t.description })),
    clients,
    activeSessions: listActiveMcpSessions(),
    recentOperations: (state.auditLog || []).slice(0, 30)
  };
}

async function performMcpSelfTest(portNow) {
  const started = Date.now();
  const launcher = resolveMcpLauncherBinary();
  let sampleToolOk = false;
  let sampleError = null;
  try {
    const res = await executeMcpTool('studio_get_status', {}, {
      clientName: 'mcp-self-test',
      transport: 'internal'
    });
    sampleToolOk = res?.status === 'online';
  } catch (err) {
    sampleError = err.message;
  }

  let httpReachable = false;
  let httpError = null;
  if (portNow) {
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-mcp-client': 'mcp-self-test'
      };
      if (process.env.CREATIVE_STUDIO_MCP_TOKEN) {
        headers['x-mcp-token'] = process.env.CREATIVE_STUDIO_MCP_TOKEN;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const resp = await fetch(`http://${HOST}:${portNow}/mcp`, {
          method: 'POST',
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'creative-studio-self-test', version: PKG_VERSION }
            }
          })
        });
        httpReachable = resp.ok;
        const sid = resp.headers.get('mcp-session-id');
        if (sid) {
          await fetch(`http://${HOST}:${portNow}/mcp`, {
            method: 'DELETE',
            headers: { ...headers, 'mcp-session-id': sid },
            signal: controller.signal
          }).catch(() => {});
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      httpError = err.message;
    }
  }

  return {
    ok: sampleToolOk && (httpReachable || !portNow),
    httpReachable,
    httpError,
    stdioLauncherAvailable: Boolean(launcher.path),
    stdioLauncherPath: launcher.path || null,
    stdioScriptAvailable: fs.existsSync(launcher.stdioScriptPath),
    toolCount: TOOL_DEFINITIONS.length,
    resourceCount: RESOURCE_TEMPLATES.length,
    promptCount: PROMPT_DEFINITIONS.length,
    sampleToolOk,
    sampleError,
    latencyMs: Date.now() - started,
    checkedAt: new Date().toISOString()
  };
}

module.exports = { buildMcpIntegrationInfo, performMcpSelfTest };
