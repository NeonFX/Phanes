#!/usr/bin/env node
'use strict';

// Episódio PT-BR pelo MCP público. Usa a mídia de QA descrita em .qa/product-parity/inputs/PROVENANCE.md.
// Uso: node scripts/verify/verify-tier-s-journey.js [arquivo de mídia] [diretório de saída novo] [--http]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const ROOT = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
const useHttp = argv.includes('--http');
const [mediaArg, outArg] = argv.filter(arg => arg !== '--http');
const source = path.resolve(mediaArg || path.join(ROOT, '.qa/product-parity/inputs/presenter/presenter-raw.mp4'));
const out = path.resolve(outArg || path.join(ROOT, '.qa', `tier-s-episode-${Date.now()}`));
const report = { fixture: path.basename(source), transport: useHttp ? 'streamable-http' : 'stdio', checks: [], calls: [] };
const scriptBody = [
  '# Abertura',
  'Hoje eu vou te mostrar como criar um atalho de teclado no editor.',
  '# Passo a passo',
  'Primeiro, abra o menu de configurações. Depois procure a aba atalhos e clique em adicionar. Agora digite o comando que você quer. Escolha a combinação de teclas e salve.',
  '# Encerramento',
  'Pronto. O atalho já funciona em todos os projetos.'
].join('\n');

const sha256 = async file => {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};

async function main() {
  assert.ok(fs.statSync(source).isFile(), 'A mídia de QA precisa existir');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.mkdirSync(out);
  report.inputSha256 = await sha256(source);
  const started = Date.now();
  const client = new Client({ name: 'phanes-tier-s-journey', version: '1.0.0' }, { capabilities: {} });
  const isolated = {
    CREATIVE_STUDIO_APPDATA_DIR: path.join(out, 'appdata'),
    CREATIVE_STUDIO_STORAGE: path.join(out, 'workspace'),
    CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(out, 'empty'),
    CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1',
    HF_HUB_OFFLINE: '1'
  };
  let server;
  async function call(name, action, args = {}) {
    const start = Date.now();
    const result = await client.callTool({ name, arguments: { action, ...args } }, undefined, { timeout: 10 * 60 * 1000 });
    report.calls.push({ name, action, ms: Date.now() - start, error: Boolean(result.isError) });
    const data = JSON.parse(result.content.find(item => item.type === 'text')?.text || '{}');
    assert.ok(!result.isError && data.ok !== false, `${name}.${action}: ${data.error?.message || data.reason || JSON.stringify(data).slice(0, 400)}`);
    return data;
  }
  const pass = name => { report.checks.push(name); console.log(`OK ${name}`); };
  try {
    let transport;
    if (useHttp) {
      Object.assign(process.env, isolated);
      server = require('../../server').createHttpServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`));
    } else {
      transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src/mcp/stdio.js')], cwd: ROOT, env: { ...process.env, ...isolated } });
    }
    await client.connect(transport);
    const { script } = await call('script_documents', 'create', { title: 'Atalho de teclado', body: scriptBody });
    const { projectId, markers } = await call('script_documents', 'start-video', { script: script.id });
    const { card } = await call('kanban_board', 'add-card', { scriptId: script.id, projectId, title: script.title });
    const boardStage = async () => {
      const { columns } = await call('kanban_board', 'get');
      return columns.flatMap(column => column.cards).find(item => item.id === card.id)?.projectStage?.id;
    };
    assert.equal(markers, 3);
    assert.equal(await boardStage(), 'script');
    pass('Roteiro ligado a projeto e cartão, com três seções');

    await call('media', 'import', { projectId, filePath: source });
    assert.equal(await boardStage(), 'recorded');
    const { job: analysis } = await call('media', 'analyze', { projectId, language: 'pt', transcribe: true, waitSeconds: 120 });
    assert.equal(analysis.status, 'completed', JSON.stringify(analysis.items));
    const takes = await call('script_documents', 'takes', { script: script.id, projectId });
    assert.ok(takes.segments.length > 0, 'A gravação precisa corresponder ao roteiro');
    report.takes = takes.summary;
    pass('Importação, transcrição local e escolha de tomadas');

    const before = await call('timeline', 'get', { projectId });
    const draft = await call('script_documents', 'rough-cut', { script: script.id, projectId, dryRun: true });
    assert.equal((await call('timeline', 'get', { projectId })).revision, before.revision);
    const cut = await call('script_documents', 'rough-cut', { script: script.id, projectId, expectedRevision: before.revision });
    assert.ok(cut.duration > 0 && cut.clips === draft.operations.filter(op => op.type === 'addMedia').length);
    assert.equal(await boardStage(), 'editing');
    pass('Corte simulado sem alteração e aplicado na timeline canônica');

    const { srt } = await call('captions', 'export-srt', { projectId });
    assert.match(srt, /-->/);
    fs.writeFileSync(path.join(out, 'episodio.srt'), srt);
    const { candidates } = await call('thumbnail_studio', 'propose', { projectId, text: 'Atalho em minutos', count: 1, evidence: false });
    assert.ok(fs.statSync(candidates[0].file).size > 0);
    const { job: render } = await call('render', 'export', { projectId, resolution: '1080p', waitForCompletion: true });
    assert.equal(render.status, 'completed', render.error);
    assert.equal(render.revision, cut.revision);
    assert.equal(await boardStage(), 'exported');
    const qa = await call('qa', 'export', { projectId, jobId: render.id, reviewCycle: false });
    assert.equal(qa.passed, true, JSON.stringify(qa.issues));
    report.export = { revision: render.revision, jobId: render.id, file: render.outputPath, sha256: await sha256(render.outputPath), probe: qa.exportProbe, issues: (qa.issues || []).map(({ severity, code }) => ({ severity, code })) };
    pass('SRT, capa, MP4 e QA associados ao projeto');

    const { publication } = await call('publishing', 'prepare', { projectId, cardId: card.id, jobId: render.id, provider: 'youtube', assisted: true, thumbnailPath: candidates[0].file });
    assert.equal(publication.state, 'awaiting_approval');
    assert.equal(publication.source.jobId, render.id);
    assert.equal(publication.source.sequence, render.sequence);
    assert.equal(publication.source.revision, render.revision);
    assert.equal(publication.source.sha256, report.export.sha256);
    assert.equal(publication.cardId, card.id);
    assert.equal(await boardStage(), 'exported');
    report.publication = { id: publication.id, state: publication.state, mode: publication.mode, title: publication.metadata.title };
    pass('Proposta local vinculada ao arquivo e ao cartão, pendente de aprovação');
  } finally {
    await client.close();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    report.elapsedMs = Date.now() - started;
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
