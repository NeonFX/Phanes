'use strict';
// Conectar o agente em 1 clique (src/server/mcp-info.js): grava o servidor "phanes" na configuração de um cliente
// MCP. Tudo roda numa pasta temporária que faz as vezes do perfil do usuário: o perfil de verdade não é tocado.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const TMP = makeTempDir('cs-mcp-install-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
fs.mkdirSync(process.env.CREATIVE_STUDIO_APPDATA_DIR, { recursive: true });
const { inspectMcpInstallTargets, installMcpClient, uninstallMcpClient } = require('../../src/server/mcp-info');

let n = 0;
const ok = name => { n++; console.log(`  ok  ${name}`); };
const profile = name => {
  const homeDir = path.join(TMP, name);
  const o = { homeDir, appDataDir: path.join(homeDir, 'AppData', 'Roaming'), localAppDataDir: path.join(homeDir, 'AppData', 'Local'), skipInfo: true };
  fs.mkdirSync(o.appDataDir, { recursive: true });
  fs.mkdirSync(o.localAppDataDir, { recursive: true });
  return o;
};
const target = (o, id) => inspectMcpInstallTargets(o).find(t => t.id === id);
const read = f => fs.readFileSync(f, 'utf8');

// 1. perfil vazio: nada detectado, nada gravado só por olhar, e todo caminho fica dentro da pasta de teste
{
  const o = profile('vazio');
  const list = inspectMcpInstallTargets(o);
  assert.deepEqual(list.map(t => t.id).sort(), ['antigravity', 'claudeCode', 'claudeDesktop', 'codex', 'cursor']);
  for (const t of list) {
    assert.ok(t.configPath.startsWith(TMP), `caminho fora da pasta de teste: ${t.configPath}`);
    assert.equal(t.detected, false); assert.equal(t.configured, false);
    assert.equal(fs.existsSync(t.configPath), false);
  }
  ok('perfil vazio: cinco clientes, nenhum detectado, nenhum arquivo criado ao consultar');
}

// 2. JSON com outros servidores: preserva tudo, guarda a cópia anterior, repetir não regrava
{
  const o = profile('json');
  const file = target(o, 'claudeDesktop').configPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = JSON.stringify({ theme: 'dark', mcpServers: { outro: { command: 'x', args: ['a'] } } }, null, 2);
  fs.writeFileSync(file, before);
  const res = installMcpClient('claudeDesktop', 0, o);
  const doc = JSON.parse(read(file));
  assert.equal(doc.theme, 'dark');
  assert.deepEqual(doc.mcpServers.outro, { command: 'x', args: ['a'] });
  assert.ok(doc.mcpServers.phanes.command);
  assert.equal(doc.mcpServers.phanes.env.CREATIVE_STUDIO_APPDATA_DIR, process.env.CREATIVE_STUDIO_APPDATA_DIR);
  assert.equal(res.alreadyUpToDate, false);
  assert.equal(read(res.backupPath), before);
  const t = target(o, 'claudeDesktop');
  assert.equal(t.configured, true); assert.equal(t.upToDate, true);
  const stamp = fs.statSync(file).mtimeMs, again = installMcpClient('claudeDesktop', 0, o);
  assert.equal(again.alreadyUpToDate, true);
  assert.equal(fs.statSync(file).mtimeMs, stamp);
  assert.equal(read(res.backupPath), before);
  ok('JSON: outros servidores e chaves preservados, cópia anterior guardada, segunda vez não regrava');
}

// 3. JSON com erro de sintaxe: recusa e não toca no arquivo
{
  const o = profile('quebrado');
  const file = target(o, 'cursor').configPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ "mcpServers": { "a": 1, }');
  assert.ok(target(o, 'cursor').parseError);
  assert.throws(() => installMcpClient('cursor', 0, o), e => e.code === 'CONFIG_PARSE_ERROR' && e.statusCode === 409);
  assert.equal(read(file), '{ "mcpServers": { "a": 1, }');
  assert.equal(fs.existsSync(`${file}.bak`), false);
  ok('JSON inválido: erro claro e arquivo intacto');
}

// 4. TOML do Codex: só a seção do Phanes muda; seções vizinhas ficam como estavam
{
  const o = profile('toml');
  const file = target(o, 'codex').configPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = 'model = "x"\n\n[mcp_servers.outro]\ncommand = "o"\nargs = []\n';
  const tail = '\n[projects.\'C:\\repo\']\ntrust_level = "trusted"\n';
  fs.writeFileSync(file, `${head}\n[mcp_servers.phanes]\ncommand = "antigo.exe"\nargs = []\n${tail}`);
  let t = target(o, 'codex');
  assert.equal(t.configured, true); assert.equal(t.upToDate, false);
  installMcpClient('codex', 0, o);
  const text = read(file);
  assert.ok(text.includes('[mcp_servers.outro]\ncommand = "o"'));
  assert.ok(text.includes('[projects.\'C:\\repo\']\ntrust_level = "trusted"'));
  assert.ok(!text.includes('antigo.exe'));
  assert.equal(text.match(/^\[mcp_servers\.phanes\]/gm).length, 1);
  t = target(o, 'codex');
  assert.equal(t.upToDate, true);
  assert.equal(installMcpClient('codex', 0, o).alreadyUpToDate, true);
  ok('TOML: seção do Phanes trocada no lugar, uma só, vizinhas preservadas');
}

// 5. Claude Desktop da Microsoft Store: a configuração fica na pasta do pacote
{
  const o = profile('loja');
  const dir = path.join(o.localAppDataDir, 'Packages', 'Claude_abc123', 'LocalCache', 'Roaming', 'Claude');
  fs.mkdirSync(dir, { recursive: true });
  const t = target(o, 'claudeDesktop');
  assert.equal(t.configPath, path.join(dir, 'claude_desktop_config.json'));
  assert.equal(t.detected, true);
  installMcpClient('claudeDesktop', 0, o);
  assert.ok(JSON.parse(read(t.configPath)).mcpServers.phanes);
  assert.equal(fs.existsSync(path.join(o.appDataDir, 'Claude')), false);
  ok('Claude Desktop empacotado: grava na pasta do pacote, não em %APPDATA%');
}

// 6. desconectar: sai só o Phanes, o resto fica; repetir não regrava; arquivo ausente não é criado
{
  const o = profile('sair');
  const json = target(o, 'claudeCode').configPath;
  fs.mkdirSync(path.dirname(json), { recursive: true });
  fs.writeFileSync(json, JSON.stringify({ numStartups: 3, mcpServers: { outro: { command: 'x' } } }));
  installMcpClient('claudeCode', 0, o);
  const res = uninstallMcpClient('claudeCode', 0, o);
  assert.equal(res.removed, true);
  assert.ok(JSON.parse(read(res.backupPath)).mcpServers.phanes, 'a cópia guarda a versão com o Phanes');
  assert.deepEqual(JSON.parse(read(json)), { numStartups: 3, mcpServers: { outro: { command: 'x' } } });
  assert.equal(target(o, 'claudeCode').configured, false);
  const stamp = fs.statSync(json).mtimeMs;
  assert.equal(uninstallMcpClient('claudeCode', 0, o).removed, false);
  assert.equal(fs.statSync(json).mtimeMs, stamp);

  const toml = target(o, 'codex').configPath;
  fs.mkdirSync(path.dirname(toml), { recursive: true });
  const rest = 'model = "x"\n\n[mcp_servers.outro]\ncommand = "o"\n\n[projects.\'C:\\repo\']\ntrust_level = "trusted"\n';
  fs.writeFileSync(toml, rest);
  installMcpClient('codex', 0, o);
  fs.appendFileSync(toml, '\n[mcp_servers.phanes.env]\nX = "1"\n\n[outra]\na = 1\n');
  assert.equal(uninstallMcpClient('codex', 0, o).removed, true);
  const after = read(toml);
  assert.ok(!/phanes/.test(after), 'a seção do Phanes e a subseção env saem');
  assert.ok(after.includes('[mcp_servers.outro]\ncommand = "o"') && after.includes('trust_level = "trusted"') && after.includes('[outra]\na = 1'));
  assert.equal(target(o, 'codex').configured, false);

  const cursor = target(o, 'cursor').configPath;
  assert.equal(uninstallMcpClient('cursor', 0, o).removed, false);
  assert.equal(fs.existsSync(cursor), false);
  ok('desconectar: remove só o Phanes (JSON e TOML), guarda a cópia, não cria arquivo que não existia');
}

// 7. cliente desconhecido
assert.throws(() => installMcpClient('nada', 0, profile('x')), e => e.code === 'INVALID_MCP_CLIENT');
assert.throws(() => uninstallMcpClient('nada', 0, profile('y')), e => e.code === 'INVALID_MCP_CLIENT');
ok('cliente desconhecido é recusado');

console.log(`\nverify-mcp-install: ${n} verificações ok`);
process.exitCode = 0;
