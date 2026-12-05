#!/usr/bin/env node
'use strict';

/**
 * Superfície pública do MCP, de ponta a ponta por stdio (cliente MCP real, dados isolados num diretório temporário):
 * - tools/list devolve só as ferramentas públicas, organizadas por área, dentro do orçamento de tamanho;
 * - instruções curtas; manual sob demanda (studio action=guide);
 * - ações de área chegam à ferramenta interna (escopos e transações continuam nela);
 * - respostas, erros, prompts e o guia citam só nomes públicos; nomes internos seguem aceitos.
 * Uso: node scripts/verify/verify-mcp-surface.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.join(__dirname, '../..');
const surface = require(path.join(ROOT, 'src/mcp/surface'));
const { TOOL_DEFINITIONS: INTERNAL } = require(path.join(ROOT, 'src/mcp/schemas'));

const MAX_PUBLIC_TOOLS = 50;
const MAX_PUBLIC_BYTES = 120 * 1024;

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n     ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

const hiddenNames = INTERNAL.map(t => t.name).filter(n => !surface.PUBLIC_NAMES.has(n));
const citesHidden = text => hiddenNames.filter(n => new RegExp(`\\b${n}\\b`).test(text));
const parse = res => JSON.parse(res.content.find(c => c.type === 'text').text);

(async () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'phanes-mcp-surface-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'src/mcp/stdio.js')],
    cwd: ROOT,
    env: {
      ...process.env,
      CREATIVE_STUDIO_APPDATA_DIR: appData,
      CREATIVE_STUDIO_STORAGE: path.join(appData, 'workspace'),
      MCP_CLIENT_NAME: 'mcp-surface-verifier'
    },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'mcp-surface-verifier', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  try {
    let tools = [];
    await check('tools/list: só as ferramentas públicas, por área, dentro do orçamento', async () => {
      tools = (await client.listTools()).tools;
      assert.equal(tools.length, surface.PUBLIC_TOOL_DEFINITIONS.length);
      assert.ok(tools.length <= MAX_PUBLIC_TOOLS, `${tools.length} ferramentas`);
      const bytes = JSON.stringify(tools).length;
      assert.ok(bytes <= MAX_PUBLIC_BYTES, `${bytes} bytes de definições`);
      for (const area of ['studio', 'project', 'media', 'timeline', 'captions', 'audio', 'graphics', 'render', 'qa', 'plan']) {
        assert.ok(tools.some(t => t.name === area), `área ${area}`);
      }
      assert.deepEqual(tools.filter(t => hiddenNames.includes(t.name)).map(t => t.name), [], 'nenhuma ferramenta interna na lista');
      assert.deepEqual(citesHidden(JSON.stringify(tools)), [], 'descrições citam só nomes públicos');
      for (const t of tools) assert.ok(t.description && t.description.length <= 1400, `${t.name}: descrição curta`);
    });

    await check('instruções curtas apontam para o manual', async () => {
      const instructions = client.getInstructions();
      assert.ok(instructions.length < 4500, `${instructions.length} caracteres`);
      assert.match(instructions, /studio action=guide/);
      assert.deepEqual(citesHidden(instructions), []);
    });

    await check('studio action=guide: temas, tema e manual de ferramenta e ação', async () => {
      const index = parse(await client.callTool({ name: 'studio', arguments: { action: 'guide' } }));
      assert.ok(index.topics.length >= 10 && index.topics.some(t => t.id === 'som'));
      const som = parse(await client.callTool({ name: 'studio', arguments: { action: 'guide', topic: 'som' } }));
      assert.match(som.text, /Gramática/);
      const split = parse(await client.callTool({ name: 'studio', arguments: { action: 'guide', topic: 'timeline.split' } }));
      assert.match(split.text, /timeline action=split/);
      assert.match(split.text, /clipId/);
      const words = parse(await client.callTool({ name: 'studio', arguments: { action: 'guide', topic: 'speech_edit.words' } }));
      assert.match(words.text, /speech_edit action=words/);
      for (const t of index.topics) {
        const body = parse(await client.callTool({ name: 'studio', arguments: { action: 'guide', topic: t.id } })).text;
        assert.deepEqual(citesHidden(body), [], `tema ${t.id}`);
      }
      const bad = await client.callTool({ name: 'studio', arguments: { action: 'guide', topic: 'nada-disso' } });
      assert.equal(bad.isError, true);
    });

    let projectId;
    await check('project/timeline: ações de área chegam às ferramentas internas', async () => {
      const created = parse(await client.callTool({ name: 'project', arguments: { action: 'create', title: 'Superfície MCP', format: '16:9' } }));
      projectId = created.project?.id || created.id;
      assert.ok(projectId, JSON.stringify(created).slice(0, 200));
      const got = parse(await client.callTool({ name: 'project', arguments: { action: 'get', projectId } }));
      assert.equal(got.project?.id || got.id, projectId);
      const tl = parse(await client.callTool({ name: 'timeline', arguments: { action: 'get', projectId } }));
      assert.ok(Array.isArray(tl.tracks || tl.timeline?.tracks), 'timeline com faixas');
      const marker = parse(await client.callTool({ name: 'timeline', arguments: { action: 'marker', projectId, time: 1, label: 'Gancho' } }));
      assert.ok(!marker.error, JSON.stringify(marker).slice(0, 200));
      const undo = parse(await client.callTool({ name: 'timeline', arguments: { action: 'undo', projectId } }));
      assert.ok(!undo.error);
      const status = parse(await client.callTool({ name: 'project', arguments: { action: 'status', projectId } }));
      assert.deepEqual(citesHidden(JSON.stringify(status)), [], 'resposta cita só nomes públicos');
    });

    await check('extensões: speech_edit words e publishing package-status', async () => {
      const words = await client.callTool({ name: 'speech_edit', arguments: { action: 'words', projectId } });
      assert.ok(!words.isError, words.content[0].text.slice(0, 300));
      const pkg = await client.callTool({ name: 'publishing', arguments: { action: 'package-status', projectId } });
      assert.ok(!pkg.isError, pkg.content[0].text.slice(0, 300));
    });

    await check('erros claros: ação inválida e obrigatórios ausentes', async () => {
      const bad = await client.callTool({ name: 'timeline', arguments: { action: 'voar', projectId } });
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /Ações: get, selection/);
      const missing = await client.callTool({ name: 'timeline', arguments: { action: 'split', projectId } });
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /precisa de: clipId, at/);
    });

    await check('nomes internos continuam aceitos (clientes antigos, receitas)', async () => {
      const res = await client.callTool({ name: 'render_get_status', arguments: { projectId } });
      assert.ok(!res.isError, res.content[0].text.slice(0, 200));
    });

    await check('prompts e recurso do guia citam só nomes públicos', async () => {
      const { prompts } = await client.listPrompts();
      for (const p of prompts) {
        const args = Object.fromEntries((p.arguments || []).map(a => [a.name, a.name === 'projectId' ? projectId : 'short']));
        const got = await client.getPrompt({ name: p.name, arguments: args });
        const text = got.messages.map(m => m.content?.text || '').join('\n');
        assert.deepEqual(citesHidden(text), [], `prompt ${p.name}`);
      }
      const guideRes = await client.readResource({ uri: 'studio://guide/tier-s' });
      assert.deepEqual(citesHidden(guideRes.contents[0].text), []);
    });
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(appData, { recursive: true, force: true });
  }

  console.log(`\nverify-mcp-surface: ${passed} verificações ok${process.exitCode ? ' (com falhas)' : ''}`);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
