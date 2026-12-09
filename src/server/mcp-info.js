'use strict';
// Painel do MCP: como conectar um cliente (comandos e configurações prontas) e o autoteste do servidor.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { storage } = require('../core');
const { atomicWriteFileSync, atomicWriteJsonSync } = require('../core/lib/atomic-fs');
const { getAppDataDir } = require('../core/lib/desktop-settings');
const { resolveMcpLauncherBinary } = require('../integrations/tool-locator');
const { listActiveMcpSessions } = require('../mcp/security');
const { executeMcpTool } = require('../mcp/tools');
const { PUBLIC_TOOL_DEFINITIONS: TOOL_DEFINITIONS } = require('../mcp/surface');
const { RESOURCE_TEMPLATES } = require('../mcp/resources');
const { PROMPT_DEFINITIONS } = require('../mcp/prompts');
const { HOST, ROOT, PKG_VERSION } = require('./config');

const shellQuote = value => (/[\s"&|<>^]/.test(String(value)) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value));

function resolveStdioEntry() {
  const launcher = resolveMcpLauncherBinary();
  const stdioLauncher = launcher.path || null;
  const stdioCommand = stdioLauncher || process.execPath;
  const stdioArgs = stdioLauncher ? [] : [path.join(ROOT, 'src', 'mcp', 'stdio.js')];
  const envBlock = process.env.CREATIVE_STUDIO_APPDATA_DIR
    ? { env: { CREATIVE_STUDIO_APPDATA_DIR: getAppDataDir() } }
    : {};
  const serverEntry = { command: stdioCommand, args: stdioArgs, ...envBlock };
  const toml = `[mcp_servers.phanes]\ncommand = ${JSON.stringify(stdioCommand)}\nargs = ${JSON.stringify(stdioArgs)}${envBlock.env
    ? `\nenv = { ${Object.entries(envBlock.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }` : ''}`;
  return { launcher, stdioLauncher, stdioCommand, stdioArgs, envBlock, serverEntry, toml };
}

/**
 * Pasta de configuração do Claude Desktop. Instalado pela Microsoft Store (pacote MSIX), o aplicativo lê e grava em
 * %LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude, não em %APPDATA%\Claude: gravar só na segunda
 * mostraria "configurado" sem o Claude enxergar o servidor.
 */
function claudeDesktopDir(appData, localAppData) {
  try {
    const packages = path.join(localAppData, 'Packages');
    for (const name of fs.readdirSync(packages)) {
      if (!/^Claude_/i.test(name)) continue;
      const dir = path.join(packages, name, 'LocalCache', 'Roaming', 'Claude');
      if (fs.existsSync(dir)) return dir;
    }
  } catch { /* sem pacote da loja: instalação comum */ }
  return path.join(appData, 'Claude');
}

function resolveInstallSpecs(opts = {}) {
  const home = opts.homeDir || process.env.USERPROFILE || os.homedir();
  const appData = opts.appDataDir || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = opts.localAppDataDir || (opts.homeDir ? path.join(home, 'AppData', 'Local') : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
  const claudeDir = claudeDesktopDir(appData, localAppData);
  return [
    {
      id: 'claudeDesktop',
      label: 'Claude Desktop',
      format: 'json',
      configPath: path.join(claudeDir, 'claude_desktop_config.json'),
      detectPaths: [claudeDir],
      restartHint: 'Feche e abra novamente o Claude Desktop para carregar o Phanes.'
    },
    {
      id: 'cursor',
      label: 'Cursor',
      format: 'json',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      detectPaths: [path.join(home, '.cursor')],
      restartHint: 'Abra Configurações › MCP no Cursor (ou reinicie o Cursor) para ativar o Phanes.'
    },
    {
      id: 'codex',
      label: 'Codex',
      format: 'toml',
      configPath: path.join(home, '.codex', 'config.toml'),
      detectPaths: [path.join(home, '.codex')],
      restartHint: 'Reinicie o Codex CLI / app para reconhecer o servidor Phanes.'
    },
    {
      id: 'claudeCode',
      label: 'Claude Code',
      format: 'json',
      configPath: path.join(home, '.claude.json'),
      detectPaths: [path.join(home, '.claude'), path.join(home, '.claude.json')],
      restartHint: 'Abra uma nova sessão do Claude Code para carregar o servidor Phanes.'
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      format: 'json',
      configPath: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      detectPaths: [path.join(home, '.gemini', 'antigravity')],
      restartHint: 'Recarregue os servidores MCP no Antigravity para ativar o Phanes.'
    }
  ];
}

function sameJsonEntry(a, b) {
  if (!a || typeof a !== 'object') return false;
  return JSON.stringify({ command: a.command, args: a.args || [], ...(a.env ? { env: a.env } : {}) }) ===
    JSON.stringify({ command: b.command, args: b.args || [], ...(b.env ? { env: b.env } : {}) });
}

function extractTomlSection(raw, header) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n');
  const esc = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\[${esc}\\][^\\n]*\\n([\\s\\S]*?)(?=\\n\\[|(?![\\s\\S]))`, 'm').exec(normalized);
  return m ? m[0].trim() : null;
}

function mergeCodexToml(raw, tomlBlock) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n');
  const cleanBlock = `${tomlBlock.trim()}\n`;
  if (!normalized.trim()) return cleanBlock;
  const re = /^\[mcp_servers\.phanes\][^\n]*\n[\s\S]*?(?=\n\[|(?![\s\S]))/m;
  if (re.test(normalized)) {
    return normalized.replace(re, `${tomlBlock.trim()}\n`).replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }
  return `${normalized.trimEnd()}\n\n${cleanBlock}`;
}

function inspectMcpInstallTargets(opts = {}) {
  const { serverEntry, toml } = resolveStdioEntry();
  return resolveInstallSpecs(opts).map(spec => {
    const fileExists = fs.existsSync(spec.configPath);
    const detected = fileExists || spec.detectPaths.some(p => fs.existsSync(p));
    let configured = false;
    let upToDate = false;
    let parseError = null;
    if (fileExists) {
      try {
        const raw = fs.readFileSync(spec.configPath, 'utf8');
        if (spec.format === 'json') {
          const parsed = raw.trim() ? JSON.parse(raw) : {};
          const existing = parsed?.mcpServers?.phanes;
          configured = Boolean(existing && typeof existing === 'object');
          upToDate = configured && sameJsonEntry(existing, serverEntry);
        } else {
          const section = extractTomlSection(raw, 'mcp_servers.phanes');
          configured = Boolean(section);
          upToDate = Boolean(section && section.replace(/\r\n/g, '\n').trim() === toml.replace(/\r\n/g, '\n').trim());
        }
      } catch (err) {
        parseError = err.message;
      }
    }
    return {
      id: spec.id,
      label: spec.label,
      format: spec.format,
      configPath: spec.configPath,
      detected,
      fileExists,
      configured,
      upToDate,
      parseError,
      restartHint: spec.restartHint
    };
  });
}

function installMcpClient(clientId, portNow, opts = {}) {
  const id = String(clientId || '').trim();
  const spec = resolveInstallSpecs(opts).find(s => s.id === id);
  if (!spec) {
    const err = new Error(`Cliente MCP desconhecido: "${id}".`);
    err.code = 'INVALID_MCP_CLIENT';
    err.statusCode = 400;
    throw err;
  }
  const { serverEntry, toml } = resolveStdioEntry();
  const exists = fs.existsSync(spec.configPath);
  const backupPath = exists ? `${spec.configPath}.bak` : null;

  if (spec.format === 'json') {
    let doc = {};
    if (exists) {
      const raw = fs.readFileSync(spec.configPath, 'utf8');
      if (raw.trim()) {
        try {
          doc = JSON.parse(raw);
          if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
            throw new Error('O arquivo de configuração não é um objeto JSON.');
          }
        } catch (parseErr) {
          const err = new Error(`Não foi possível ler ${path.basename(spec.configPath)} porque o JSON atual tem erro de sintaxe. Corrija o arquivo ou use a configuração manual.`);
          err.code = 'CONFIG_PARSE_ERROR';
          err.statusCode = 409;
          err.cause = parseErr;
          throw err;
        }
      }
    }
    const existing = doc.mcpServers?.phanes;
    const alreadyUpToDate = Boolean(existing && sameJsonEntry(existing, serverEntry));
    if (!alreadyUpToDate) {
      const next = {
        ...doc,
        mcpServers: {
          ...(doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) ? doc.mcpServers : {}),
          phanes: serverEntry
        }
      };
      atomicWriteJsonSync(spec.configPath, next, { backup: true });
    }
    return {
      ok: true,
      clientId: spec.id,
      label: spec.label,
      configPath: spec.configPath,
      backupPath: !alreadyUpToDate && backupPath && fs.existsSync(backupPath) ? backupPath : null,
      alreadyUpToDate,
      restartHint: spec.restartHint,
      info: opts.skipInfo ? undefined : buildMcpIntegrationInfo(portNow, opts)
    };
  }

  // TOML (Codex)
  const raw = exists ? fs.readFileSync(spec.configPath, 'utf8') : '';
  const currentSection = extractTomlSection(raw, 'mcp_servers.phanes');
  const alreadyUpToDate = Boolean(currentSection && currentSection.replace(/\r\n/g, '\n').trim() === toml.replace(/\r\n/g, '\n').trim());
  if (!alreadyUpToDate) {
    const merged = mergeCodexToml(raw, toml);
    atomicWriteFileSync(spec.configPath, merged, { encoding: 'utf8', backup: true });
  }
  return {
    ok: true,
    clientId: spec.id,
    label: spec.label,
    configPath: spec.configPath,
    backupPath: !alreadyUpToDate && backupPath && fs.existsSync(backupPath) ? backupPath : null,
    alreadyUpToDate,
    restartHint: spec.restartHint,
    info: opts.skipInfo ? undefined : buildMcpIntegrationInfo(portNow, opts)
  };
}

/**
 * Desfaz o "Conectar": tira só o servidor "phanes" da configuração do cliente e guarda a cópia anterior.
 * Enquanto está conectado, o cliente carrega as ferramentas do Phanes em toda conversa; quem não quer isso
 * o tempo todo precisa de um caminho de volta tão curto quanto o de ida.
 */
function uninstallMcpClient(clientId, portNow, opts = {}) {
  const id = String(clientId || '').trim();
  const spec = resolveInstallSpecs(opts).find(s => s.id === id);
  if (!spec) {
    const err = new Error(`Cliente MCP desconhecido: "${id}".`);
    err.code = 'INVALID_MCP_CLIENT';
    err.statusCode = 400;
    throw err;
  }
  const done = removed => ({
    ok: true,
    clientId: spec.id,
    label: spec.label,
    configPath: spec.configPath,
    removed,
    backupPath: removed && fs.existsSync(`${spec.configPath}.bak`) ? `${spec.configPath}.bak` : null,
    restartHint: spec.restartHint,
    info: opts.skipInfo ? undefined : buildMcpIntegrationInfo(portNow, opts)
  });
  if (!fs.existsSync(spec.configPath)) return done(false);
  const raw = fs.readFileSync(spec.configPath, 'utf8');

  if (spec.format === 'json') {
    let doc;
    try {
      doc = raw.trim() ? JSON.parse(raw) : {};
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('O arquivo de configuração não é um objeto JSON.');
    } catch (parseErr) {
      const err = new Error(`Não foi possível ler ${path.basename(spec.configPath)} porque o JSON atual tem erro de sintaxe. Corrija o arquivo ou remova o servidor "phanes" à mão.`);
      err.code = 'CONFIG_PARSE_ERROR';
      err.statusCode = 409;
      err.cause = parseErr;
      throw err;
    }
    if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || !('phanes' in doc.mcpServers)) return done(false);
    const { phanes: _removed, ...others } = doc.mcpServers;
    atomicWriteJsonSync(spec.configPath, { ...doc, mcpServers: others }, { backup: true });
    return done(true);
  }

  // TOML (Codex): sai a seção do Phanes e as subseções dela ([mcp_servers.phanes.env]); o resto fica como está
  const normalized = raw.replace(/\r\n/g, '\n');
  const re = /^\[mcp_servers\.phanes(?:\.[^\]\n]+)?\][^\n]*\n?(?:(?!\[)[^\n]*\n?)*/gm;
  if (!re.test(normalized)) return done(false);
  const next = normalized.replace(re, '').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
  atomicWriteFileSync(spec.configPath, next.trim() ? `${next.trimEnd()}\n` : '', { encoding: 'utf8', backup: true });
  return done(true);
}

function buildMcpIntegrationInfo(portNow, opts = {}) {
  const state = storage.getState();
  const { stdioLauncher, stdioCommand, stdioArgs, envBlock, serverEntry, toml } = resolveStdioEntry();
  const httpUrl = `http://${HOST}:${portNow}/mcp`;
  const devCommand = {
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')]
  };

  const clients = {
    claudeDesktop: {
      mcpServers: {
        phanes: { ...serverEntry }
      }
    },
    cursor: {
      mcpServers: {
        phanes: { ...serverEntry }
      }
    },
    antigravity: {
      mcpServers: {
        phanes: { ...serverEntry }
      }
    },
    codex: {
      mcpServers: {
        phanes: {
          type: 'stdio',
          ...serverEntry
        }
      },
      // sem o env, o Codex abriria a pasta de dados padrão e não veria os projetos desta instalação
      // (string JSON é string básica válida em TOML: mesmas aspas e escapes)
      toml
    },
    genericStdio: {
      ...serverEntry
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
    installTargets: inspectMcpInstallTargets(opts),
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

module.exports = { buildMcpIntegrationInfo, performMcpSelfTest, inspectMcpInstallTargets, installMcpClient, uninstallMcpClient };
