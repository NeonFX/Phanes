#!/usr/bin/env node
'use strict';
/**
 * Abertura rápida do programa:
 *  - o servidor sobe sem ler o SDK do MCP (nenhum arquivo de node_modules na partida); o MCP carrega no primeiro
 *    pedido a /mcp e responde normalmente;
 *  - o resumo de projetos da tela inicial vem do cache quando nada mudou, muda na hora quando a timeline muda, é
 *    reaproveitado do disco na abertura seguinte e é revalidado em segundo plano (o que a assinatura não vê aparece
 *    depois). A segunda parte roda num processo filho, como uma nova abertura do programa.
 * Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const SECOND = process.argv[2] === '--second-open';
const OUT = SECOND ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), 'cs-startup-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';

const { createHttpServer } = require(path.join(ROOT, 'server.js'));
const bootModules = Object.keys(require.cache);
const { storage, timelineEngine } = require(path.join(ROOT, 'src/core'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STATE = path.join(OUT, 'state.json');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

async function withServer(fn) {
  const server = createHttpServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // fecha também as conexões keep-alive do fetch: sair com uma ainda fechando derruba o Node no Windows (libuv async.c)
  try { return await fn(base); } finally { server.closeAllConnections(); await new Promise(r => server.close(r)); await sleep(50); }
}
const listProjects = async base => (await (await fetch(`${base}/api/editor/projects`)).json()).projects;

async function firstOpen() {
  await check('a partida não lê o SDK do MCP (nenhum arquivo de node_modules)', () => {
    const ext = bootModules.filter(f => f.includes(`${path.sep}node_modules${path.sep}`));
    assert.deepEqual(ext, [], `carregados na partida:\n${ext.slice(0, 5).join('\n')}`);
  });

  await withServer(async base => {
    await check('o MCP carrega no primeiro pedido a /mcp e abre a sessão', async () => {
      const r = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-startup', version: '1' } } })
      });
      const text = await r.text();
      assert.equal(r.status, 200, text.slice(0, 200));
      assert.ok(r.headers.get('mcp-session-id'), 'sem mcp-session-id');
      assert.match(text, /"serverInfo"/);
      assert.ok(Object.keys(require.cache).some(f => f.includes('@modelcontextprotocol')), 'o SDK deveria estar carregado agora');
    });

    const p = storage.createProject({ title: 'Abertura', format: '16:9', resolution: '1080p', fps: 30 });
    const paths = storage.projectPaths(p.id);
    fs.writeFileSync(path.join(paths.raw, 'a.wav'), Buffer.alloc(4000));
    fs.mkdirSync(path.join(paths.analysis, 'fundo', 'mais'), { recursive: true });
    const first = (await listProjects(base)).find(x => x.id === p.id);

    await check('listagem repetida sem mudança devolve o mesmo resumo', async () => {
      assert.deepEqual((await listProjects(base)).find(x => x.id === p.id), first);
    });

    await check('uma edição da timeline aparece na listagem seguinte', async () => {
      timelineEngine.applyOperations(p.id, [{ type: 'addText', text: 'Teste', start: 0, duration: 3 }]);
      const after = (await listProjects(base)).find(x => x.id === p.id);
      assert.notEqual(after.revision, first.revision);
      assert.equal(after.clipCount, first.clipCount + 1);
      assert.ok(after.duration > 0);
    });

    await check('listar não cria pastas que faltam no projeto', async () => {
      fs.rmSync(paths.temp, { recursive: true, force: true });
      await listProjects(base);
      assert.equal(fs.existsSync(paths.temp), false);
      storage.projectPaths(p.id); // quem usa a pasta a cria
    });

    await sleep(1400); // o cache vai para o disco depois de 1 s
    await check('o resumo fica guardado em db/project-summaries.json', () => {
      const file = path.join(process.env.CREATIVE_STUDIO_STORAGE, 'db', 'project-summaries.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(data.entries[p.id]?.heavy, 'projeto ausente do cache');
    });
    const last = (await listProjects(base)).find(x => x.id === p.id);
    fs.writeFileSync(STATE, JSON.stringify({ id: p.id, summary: last }));
  });

  // a abertura seguinte, num processo novo
  const r = spawnSync(process.execPath, [__filename, '--second-open', OUT], { encoding: 'utf8', timeout: 60000 });
  process.stdout.write(r.stdout || '');
  if (r.status !== 0) throw new Error(`abertura seguinte falhou:\n${r.stderr || r.stdout}`);
  passed += Number((r.stdout.match(/^PASSED (\d+)$/m) || [])[1] || 0);
}

async function secondOpen() {
  const { id, summary } = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  await withServer(async base => {
    // um arquivo novo no fundo de uma subpasta: nenhuma pasta observada pela assinatura muda de data
    fs.writeFileSync(path.join(storage.projectPaths(id).analysis, 'fundo', 'mais', 'novo.bin'), Buffer.alloc(12345));
    await check('a abertura seguinte usa o resumo guardado no disco', async () => {
      assert.deepEqual((await listProjects(base)).find(x => x.id === id), summary);
    });
    await sleep(3800);
    await check('a revalidação em segundo plano pega o que a assinatura não vê', async () => {
      const after = (await listProjects(base)).find(x => x.id === id);
      assert.equal(after.sizeBytes, summary.sizeBytes + 12345);
      assert.deepEqual({ ...after, sizeBytes: 0 }, { ...summary, sizeBytes: 0 });
    });
  });
  console.log(`PASSED ${passed}`);
}

(SECOND ? secondOpen() : firstOpen())
  .then(() => {
    if (!SECOND) {
      console.log(`\nverify-startup: ${passed} verificações ok`);
      fs.rmSync(OUT, { recursive: true, force: true });
    }
    end(0);
  })
  .catch(err => { console.error(`\nFALHOU: ${err.stack || err.message}`); end(1); });

// Sai deixando o laço esvaziar, sem process.exit: depois de fetch, o process.exit no Windows às vezes derruba o Node
// com "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), async.c" (tarefas de fundo do V8 postando para um
// processo já desmontando; ~1 em 4 aberturas com a CPU ocupada). A saída natural espera essas tarefas. A trava
// (sem segurar o processo) só age se algo deixar o laço vivo.
function end(code) { process.exitCode = code; setTimeout(() => process.exit(code), 5000).unref(); }
