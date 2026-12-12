'use strict';
// Conexão do agente (auditoria de 2026-12-10): o que fazia o agente errar sem perceber e o que o aplicativo mostrava
// errado sobre quem está conectado. Tudo numa pasta temporária, sem FFmpeg e sem processo filho.
//   - timeline_add_media sem duration põe a gravação inteira (antes: 4 s);
//   - projectId que não existe é recusado e não cria pasta;
//   - /mcp: sessão só nasce no initialize, sessão desconhecida responde 404, o nome vem do cliente;
//   - o processo stdio grava presença e o aplicativo lê a dos outros processos;
//   - salvar configuração que não é de ferramenta não apaga o cache de FFmpeg/Python;
//   - sair do projeto marca como visto o que mudou nele; erros levam código e próximo passo.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const TMP = makeTempDir('phanes-agent-conn-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(TMP, 'sem-legado');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
fs.mkdirSync(process.env.CREATIVE_STUDIO_APPDATA_DIR, { recursive: true });

const ROOT = path.join(__dirname, '../..');
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const security = require(path.join(ROOT, 'src/mcp/security'));
const { handleMcpHttpRequest } = require(path.join(ROOT, 'src/mcp/http'));
const { timelineEngine, storage } = require(path.join(ROOT, 'src/core'));
const { editorFocus } = require(path.join(ROOT, 'src/core/agent/editor-focus'));
const toolLocator = require(path.join(ROOT, 'src/integrations/tool-locator'));
const { saveDesktopSettings } = require(path.join(ROOT, 'src/core/lib/desktop-settings'));

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (err) { console.error(`FAIL ${name}\n     ${err.stack || err.message}`); process.exitCode = 1; }
}
const ctx = { clientName: 'verify', transport: 'internal' };
const rejectsWith = async (promise, code) => {
  try { await promise; } catch (err) { assert.equal(err.code, code, `código ${err.code}: ${err.message}`); return err; }
  assert.fail(`esperava o erro ${code}`);
};

(async () => {
  const { project } = await executeMcpTool('project_create', { title: 'Conexão do agente' }, ctx);
  const pid = project.id;

  await check('add-media sem duration: vídeo entra do inPoint ao fim; imagem segue com 4 s', async () => {
    const realLookup = timelineEngine.lookupMedia;
    try {
      timelineEngine.lookupMedia = (_p, name) => (name === 'foto.png'
        ? { isImage: true, video: false, audio: false, displayName: name }
        : { duration: 39.4, video: true, audio: true, isImage: false, displayName: name });
      const whole = await executeMcpTool('timeline_add_media', { projectId: pid, mediaName: 'gravacao.mp4', includeTimeline: true }, ctx);
      const first = whole.timeline.clips[0];
      assert.ok(Math.abs(first.duration - 39.4) < 0.05, `gravação inteira, veio ${first.duration}s`);
      const part = await executeMcpTool('timeline_add_media', { projectId: pid, mediaName: 'gravacao.mp4', inPoint: 30, includeTimeline: true }, ctx);
      const second = part.timeline.clips.find(c => c.id !== first.id);
      assert.ok(Math.abs(second.duration - 9.4) < 0.05, `do inPoint ao fim, veio ${second.duration}s`);
      const fixed = await executeMcpTool('timeline_add_media', { projectId: pid, mediaName: 'gravacao.mp4', duration: 2, includeTimeline: true }, ctx);
      assert.ok(fixed.timeline.clips.some(c => Math.abs(c.duration - 2) < 0.01), 'duration pedida é respeitada');
      const image = await executeMcpTool('timeline_add_media', { projectId: pid, mediaName: 'foto.png', trackId: 'v2', includeTimeline: true }, ctx);
      assert.ok(image.timeline.clips.some(c => c.mediaName === 'foto.png' && Math.abs(c.duration - 4) < 0.01), 'imagem com 4 s');
    } finally { timelineEngine.lookupMedia = realLookup; }
  });

  await check('projectId inexistente: recusado com código e dica, sem criar pasta', async () => {
    const ghost = path.join(process.env.CREATIVE_STUDIO_STORAGE, 'projects', 'proj-naoexiste');
    for (const [tool, args] of [['timeline_get', {}], ['render_export', {}], ['production_get_status', {}], ['timeline_add_text', { text: 'x' }]]) {
      const err = await rejectsWith(executeMcpTool(tool, { projectId: 'proj-naoexiste', ...args }, ctx), 'PROJECT_NOT_FOUND');
      assert.ok(err.agentHint, `${tool}: sem próximo passo`);
    }
    assert.equal(fs.existsSync(ghost), false, 'a pasta do projeto fantasma foi criada');
  });

  await check('erros com código e próximo passo: clipe inexistente e contexto sem projeto', async () => {
    const err = await rejectsWith(executeMcpTool('timeline_split_clip', { projectId: pid, clipId: 'nao-existe', at: 1 }, ctx), 'CLIP_NOT_FOUND');
    assert.ok(/timeline_get/.test(err.agentHint || ''), 'dica aponta para timeline_get');
  });

  await check('sair do projeto marca como visto o que mudou nele', async () => {
    storage.updateProject(pid, { lastOpenedAt: '2026-01-01T00:00:00.000Z', _preserveUpdatedAt: true });
    editorFocus.setLive({ view: 'editor', projectId: pid, playhead: 0 });
    assert.equal(storage.getProject(pid).lastOpenedAt, '2026-01-01T00:00:00.000Z', 'ficar no projeto não mexe na data');
    const left = editorFocus.setLive({ view: 'home' });
    assert.equal(storage.getProject(pid).lastOpenedAt, left.at, 'voltar à tela inicial marca o projeto como visto');
  });

  await check('etapa do projeto segue a timeline: montada sem plano ou sem análise não volta para "aguardando"', async () => {
    const mi = require(path.join(ROOT, 'src/core/vision/media-intelligence-service')).mediaIntelligenceService;
    const realOverview = mi.overview;
    const overview = status => ({ status, mediaCount: 1, analyzedCount: status === 'ready' ? 1 : 0, totalSegments: 0, taggedSegments: 0, whisperAvailable: false, job: null });
    try {
      // timeline já montada (os clipes do primeiro teste), nenhum plano
      mi.overview = async () => overview('ready');
      const built = await executeMcpTool('production_get_status', { projectId: pid }, ctx);
      assert.equal(built.phase, 'needs_review', `montada sem plano: ${built.phase}`);
      assert.ok(!/creative_plan_create/.test(built.nextSuggestedStep), 'mandou criar plano com a timeline pronta');
      mi.overview = async () => overview('not_analyzed');
      const raw = await executeMcpTool('production_get_status', { projectId: pid }, ctx);
      assert.equal(raw.phase, 'needs_review', `montada sem análise: ${raw.phase}`);
      assert.ok(/media_analyze_project/.test(raw.nextSuggestedStep), 'a análise que falta segue como aviso');

      // timeline vazia: aí sim análise e montagem são o próximo passo
      const { project: blank } = await executeMcpTool('project_create', { title: 'Vazio' }, ctx);
      const needAnalysis = await executeMcpTool('production_get_status', { projectId: blank.id }, ctx);
      assert.equal(needAnalysis.phase, 'needs_analysis');
      mi.overview = async () => overview('ready');
      const needBuild = await executeMcpTool('production_get_status', { projectId: blank.id }, ctx);
      assert.equal(needBuild.phase, 'needs_plan');
      assert.ok(/timeline_add_media/.test(needBuild.nextSuggestedStep), 'montar direto é um caminho');
    } finally { mi.overview = realOverview; }
  });

  await check('salvar configuração que não é de ferramenta mantém o cache de FFmpeg/Python', async () => {
    saveDesktopSettings({});
    const cacheFile = toolLocator.capabilityDiskCache.file();
    const fake = { ffmpeg: { available: true, path: null }, ffprobe: { path: null }, python: { path: null } };
    toolLocator.capabilityDiskCache.write(fake);
    assert.ok(fs.existsSync(cacheFile), 'cache de teste não foi gravado');
    saveDesktopSettings({ onboardingCompleted: true });
    saveDesktopSettings({ whisperVocabulary: 'Phanes, Protogonos' });
    assert.ok(fs.existsSync(cacheFile), 'fechar o "Primeiros passos" ou salvar o vocabulário apagou o cache');
    saveDesktopSettings({ externalToolPaths: { ffmpeg: 'C:\\outro\\ffmpeg.exe' } });
    assert.equal(fs.existsSync(cacheFile), false, 'mudar o caminho de uma ferramenta precisa refazer a descoberta');
    saveDesktopSettings({ externalToolPaths: { ffmpeg: '' } });
  });

  await check('stdio: presença gravada com o nome do cliente; outros processos aparecem; arquivo parado sai', async () => {
    const dir = path.join(process.env.CREATIVE_STUDIO_APPDATA_DIR, 'config', 'mcp-sessions');
    const own = path.join(dir, `${process.pid}.json`);
    const s = security.registerMcpSession({ clientName: 'stdio-mcp-client', transport: 'stdio' });
    assert.ok(fs.existsSync(own), 'o processo stdio não gravou a presença');
    security.noteClientInfo(s.sessionId, { name: 'claude-ai', version: '1' });
    assert.equal(JSON.parse(fs.readFileSync(own, 'utf8')).clientApp, 'claude-ai');
    const me = security.listActiveMcpSessions().find(x => x.sessionId === s.sessionId);
    assert.equal(me.clientName, 'claude-ai'); assert.equal(me.label, 'Claude');

    const other = { sessionId: 'mcp-sess-outro', clientName: 'codex', clientApp: 'codex', label: 'Codex', transport: 'stdio', scopes: [], connectedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), requestCount: 3 };
    fs.writeFileSync(path.join(dir, '999991.json'), JSON.stringify({ ...other, pid: 999991, at: Date.now() }));
    fs.writeFileSync(path.join(dir, '999992.json'), JSON.stringify({ ...other, sessionId: 'mcp-sess-morto', pid: 999992, at: Date.now() - 5 * 60 * 1000 }));
    const list = security.listActiveMcpSessions();
    assert.ok(list.some(x => x.sessionId === 'mcp-sess-outro'), 'sessão stdio de outro processo não apareceu');
    assert.ok(!list.some(x => x.sessionId === 'mcp-sess-morto'), 'processo que parou de bater continua conectado');
    assert.equal(fs.existsSync(path.join(dir, '999992.json')), false, 'arquivo parado não foi limpo');
    assert.equal(list.filter(x => x.sessionId === s.sessionId).length, 1, 'a própria sessão apareceu duas vezes');

    security.removeMcpSession(s.sessionId);
    assert.equal(fs.existsSync(own), false, 'a presença ficou depois de encerrar');
    fs.rmSync(path.join(dir, '999991.json'), { force: true });
  });

  const server = http.createServer((req, res) => { handleMcpHttpRequest(req, res).catch(err => { res.statusCode = 500; res.end(String(err.message)); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const post = (body, extra = {}) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const init = name => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name, version: '1' } } });
  const httpSessions = () => security.localMcpSessions().filter(s => s.transport === 'streamable-http');

  await check('/mcp: sessão desconhecida responde 404 e pedido solto não vira "agente conectado"', async () => {
    const stale = await post({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }, { 'mcp-session-id': 'sessao-de-antes-do-reinicio' });
    assert.equal(stale.status, 404, 'sem 404 o cliente não reabre a sessão sozinho');
    assert.equal((await stale.json()).error.code, -32001);
    const loose = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'studio', arguments: { action: 'status' } } });
    assert.equal(loose.status, 400); await loose.text();
    const get = await fetch(url, { method: 'GET', headers: { accept: 'text/event-stream' } });
    assert.equal(get.status, 400); await get.text();
    assert.equal(httpSessions().length, 0, 'pedido sem initialize registrou sessão');
  });

  await check('/mcp: initialize abre a sessão com o nome que o cliente declarou; DELETE encerra', async () => {
    const res = await post(init('claude-code'));
    assert.equal(res.status, 200); await res.text();
    const sid = res.headers.get('mcp-session-id');
    assert.ok(sid, 'sem id de sessão');
    const listed = security.listActiveMcpSessions().find(s => s.sessionId === sid);
    assert.equal(listed.clientName, 'claude-code', 'nome veio do user-agent, não do cliente');
    assert.equal(listed.label, 'Claude Code');
    const named = await post(init('qualquer'), { 'x-mcp-client': 'mcp-self-test' });
    await named.text();
    const sid2 = named.headers.get('mcp-session-id');
    assert.equal(security.listActiveMcpSessions().find(s => s.sessionId === sid2).clientName, 'mcp-self-test', 'nome dado no cabeçalho vale mais');
    for (const id of [sid, sid2]) await (await fetch(url, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': id } })).text();
    assert.equal(httpSessions().length, 0, 'DELETE não encerrou a sessão');
  });

  await check('sessão HTTP parada e sem canal aberto sai da lista de conectados', async () => {
    const res = await post(init('cursor')); await res.text();
    const sid = res.headers.get('mcp-session-id');
    const meta = security.localMcpSessions().find(s => s.sessionId === sid);
    meta.lastActiveAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    assert.ok(!security.listActiveMcpSessions().some(s => s.sessionId === sid), 'cliente parado há 30 min ainda conta como conectado');
    security.trackMcpStream(sid, 1);
    assert.ok(security.listActiveMcpSessions().some(s => s.sessionId === sid), 'com o canal de eventos aberto o cliente está conectado');
    security.trackMcpStream(sid, -1);
    await (await fetch(url, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': sid } })).text();
  });

  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  try { storage.flushOnShutdown?.(); } catch {}
  console.log(`\nverify-agent-connection: ${passed} verificações ok${process.exitCode ? ' (com falhas)' : ''}`);
})().catch(err => { console.error(err); process.exitCode = 1; });
