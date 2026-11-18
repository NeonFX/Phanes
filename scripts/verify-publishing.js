#!/usr/bin/env node
'use strict';
/**
 * Publicação: cofre de credenciais, provedor do YouTube, trava de aprovação humana, ferramenta MCP e rotas da interface.
 *
 * Nada aqui fala com a internet nem com conta de verdade. Um servidor falso em 127.0.0.1 faz o papel do Google
 * (autorização OAuth com PKCE, tokens, revogação, canal, upload retomável, miniatura, videos.list/update) e o
 * programa é apontado para ele por CREATIVE_STUDIO_PUBLISH_ENDPOINTS. Roda num storage temporário; nada do usuário é tocado.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert');

// O servidor falso também serve a validação da interface (require deste arquivo): o teste em si só roda quando ele é o ponto de entrada.
const MAIN = require.main === module;
const tmp = MAIN ? fs.mkdtempSync(path.join(os.tmpdir(), 'cs-publishing-')) : null;
if (MAIN) { process.env.CREATIVE_STUDIO_STORAGE = tmp; delete process.env.CREATIVE_STUDIO_APPDATA_DIR; }
const ROOT = path.resolve(__dirname, '..');
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const rejectsCode = async (promise, code) => {
  try { await promise; } catch (err) { assert.strictEqual(err.code, code, `esperava ${code}, veio ${err.code}: ${err.message}`); return err; }
  assert.fail(`esperava erro ${code}`);
};
const sha = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const b64url = buffer => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const KB256 = 256 * 1024;

/* ══════════════ O "Google" de mentira ══════════════ */

function fakeGoogle() {
  const g = {
    codes: new Map(), access: new Map(), refresh: new Map(), sessions: new Map(), videos: new Map(), thumbnails: new Map(),
    secrets: new Set(), log: [], revoked: [], seq: 0,
    quotaExhausted: false, uploadLimit: false, denyConsent: false, grantScopes: null,
    failChunksAfter: null,   // { bytes, status, times }: responde erro aos blocos a partir de `bytes`
    dropChunkOnce: null,     // offset em que a conexão cai uma vez, depois de o bloco ter sido guardado
    expireAccessOnce: false, // o próximo pedido autenticado recebe 401 uma vez
    refreshDead: false,      // refresh token revogado: invalid_grant
    rejectTitle: false       // a rede recusa o título ao abrir o envio (invalidTitle)
  };
  const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const apiError = (res, status, reason) => json(res, status, { error: { code: status, message: reason, errors: [{ domain: 'youtube', reason }] } });
  const readBody = req => new Promise(resolve => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); });
  const issue = (refreshToken, scope) => {
    const token = `ya29.fake-access-${++g.seq}-${crypto.randomBytes(6).toString('hex')}`;
    g.access.set(token, { refreshToken, scope }); g.secrets.add(token);
    return token;
  };
  const authed = (req, res) => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token || !g.access.has(token)) { apiError(res, 401, 'authError'); return null; }
    if (g.expireAccessOnce) { g.expireAccessOnce = false; g.access.delete(token); apiError(res, 401, 'authError'); return null; }
    return g.access.get(token);
  };

  g.server = http.createServer(async (req, res) => {
    const url = new URL(req.url, g.base);
    const route = `${req.method} ${url.pathname}`;
    g.log.push({ route, query: url.search, range: req.headers['content-range'] || null, auth: Boolean(req.headers.authorization) });
    try {
      if (route === 'GET /auth') {
        const q = Object.fromEntries(url.searchParams);
        assert.strictEqual(q.response_type, 'code');
        assert.strictEqual(q.code_challenge_method, 'S256', 'PKCE com S256');
        assert.ok(q.code_challenge && q.code_challenge.length >= 43, 'desafio PKCE presente');
        assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(q.redirect_uri), `retorno em 127.0.0.1 com porta: ${q.redirect_uri}`);
        assert.ok(q.state && q.state.length >= 20, 'state presente');
        assert.strictEqual(q.access_type, 'offline');
        g.lastAuth = q;
        if (g.denyConsent) { res.writeHead(302, { location: `${q.redirect_uri}?error=access_denied&state=${encodeURIComponent(q.state)}` }); return res.end(); }
        const code = `4/fake-code-${++g.seq}-${crypto.randomBytes(8).toString('hex')}`;
        g.codes.set(code, { challenge: q.code_challenge, redirectUri: q.redirect_uri, clientId: q.client_id, scope: g.grantScopes || q.scope });
        g.secrets.add(code);
        res.writeHead(302, { location: `${q.redirect_uri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(q.state)}` });
        return res.end();
      }
      if (route === 'POST /token') {
        const form = Object.fromEntries(new URLSearchParams((await readBody(req)).toString('utf8')));
        if (form.client_secret) g.lastClientSecret = form.client_secret;
        if (form.grant_type === 'authorization_code') {
          const entry = g.codes.get(form.code);
          g.codes.delete(form.code);
          if (!entry || entry.redirectUri !== form.redirect_uri || entry.clientId !== form.client_id) return json(res, 400, { error: 'invalid_grant' });
          // PKCE: o verificador precisa bater com o desafio mandado na autorização
          g.secrets.add(form.code_verifier);
          if (b64url(crypto.createHash('sha256').update(String(form.code_verifier || '')).digest()) !== entry.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'pkce' });
          g.pkceVerified = (g.pkceVerified || 0) + 1;
          const refreshToken = `1//fake-refresh-${++g.seq}-${crypto.randomBytes(8).toString('hex')}`;
          g.refresh.set(refreshToken, { scope: entry.scope }); g.secrets.add(refreshToken);
          return json(res, 200, { access_token: issue(refreshToken, entry.scope), refresh_token: refreshToken, expires_in: 3600, scope: entry.scope, token_type: 'Bearer' });
        }
        if (form.grant_type === 'refresh_token') {
          const entry = g.refresh.get(form.refresh_token);
          if (!entry || g.refreshDead) return json(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
          g.refreshed = (g.refreshed || 0) + 1;
          return json(res, 200, { access_token: issue(form.refresh_token, entry.scope), expires_in: 3600, scope: entry.scope, token_type: 'Bearer' });
        }
        return json(res, 400, { error: 'unsupported_grant_type' });
      }
      if (route === 'POST /revoke') {
        const token = url.searchParams.get('token');
        g.revoked.push(token);
        for (const [access, info] of g.access) if (info.refreshToken === token) g.access.delete(access);
        return json(res, g.refresh.delete(token) ? 200 : 400, g.refresh.has(token) ? {} : { error: 'invalid_token' });
      }
      if (route === 'GET /avatar.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')); }

      if (route === 'GET /api/channels') {
        if (!authed(req, res)) return;
        return json(res, 200, { items: g.noChannel ? [] : [{ id: 'UCfakeChannel0001', snippet: { title: 'Canal de Teste', customUrl: '@canaldeteste', thumbnails: { default: { url: `${g.base}/avatar.png` } } }, status: { longUploadsStatus: g.longUploads || 'allowed' } }] });
      }
      if (route === 'POST /upload/videos') {
        if (!authed(req, res)) return;
        if (g.quotaExhausted) return apiError(res, 403, 'quotaExceeded');
        if (g.uploadLimit) return apiError(res, 400, 'uploadLimitExceeded');
        assert.strictEqual(url.searchParams.get('uploadType'), 'resumable');
        const meta = JSON.parse((await readBody(req)).toString('utf8'));
        if (g.rejectTitle || !meta.snippet?.title || meta.snippet.title.length > 100) return apiError(res, 400, 'invalidTitle');
        const id = `sess${++g.seq}`;
        const secret = crypto.randomBytes(12).toString('hex');
        g.sessions.set(id, { id, meta, total: Number(req.headers['x-upload-content-length']), received: Buffer.alloc(0), puts: [], notify: url.searchParams.get('notifySubscribers') });
        g.secrets.add(secret);
        res.writeHead(200, { location: `${g.base}/upload/session/${id}?upload_id=${secret}` });
        return res.end();
      }
      const sess = /^PUT \/upload\/session\/(\w+)$/.exec(route);
      if (sess) {
        if (!authed(req, res)) return;
        const s = g.sessions.get(sess[1]);
        if (!s || s.expired) { res.writeHead(404); return res.end(); }
        const range = String(req.headers['content-range'] || '');
        const resume = () => { res.writeHead(308, s.received.length ? { range: `bytes=0-${s.received.length - 1}` } : {}); res.end(); };
        const finish = () => {
          const id = `vid${++g.seq}`;
          const st = s.meta.status || {};
          const video = { id, snippet: s.meta.snippet, status: { uploadStatus: 'uploaded', privacyStatus: g.forcePrivate ? 'private' : st.privacyStatus, ...(st.publishAt ? { publishAt: st.publishAt } : {}), selfDeclaredMadeForKids: st.selfDeclaredMadeForKids === true, embeddable: true, license: 'youtube', publicStatsViewable: true }, sha256: sha(s.received), bytes: s.received.length };
          g.videos.set(id, video); s.videoId = id;
          return json(res, 201, { id, snippet: video.snippet, status: video.status });
        };
        if (/^bytes \*\/\d+$/.test(range)) { s.puts.push('status'); return s.received.length === s.total && s.videoId ? json(res, 200, g.videos.get(s.videoId)) : s.received.length === s.total ? finish() : resume(); }
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        if (!m) { res.writeHead(400); return res.end(); }
        const start = Number(m[1]), end = Number(m[2]);
        const body = await readBody(req);
        if (g.chunkDelayMs) await new Promise(resolve => setTimeout(resolve, g.chunkDelayMs)); // rede lenta, para ver o progresso na interface
        s.puts.push(`${start}-${end}`);
        assert.strictEqual(body.length, end - start + 1, 'tamanho do bloco bate com Content-Range');
        if (end + 1 < s.total) assert.strictEqual(body.length % KB256, 0, 'bloco intermediário é múltiplo de 256 KB');
        if (g.failChunksAfter && start >= g.failChunksAfter.bytes && g.failChunksAfter.times > 0) { g.failChunksAfter.times--; res.writeHead(g.failChunksAfter.status); return res.end(); }
        if (start !== s.received.length) return resume();
        s.received = Buffer.concat([s.received, body]);
        if (g.dropChunkOnce !== null && start === g.dropChunkOnce) { g.dropChunkOnce = null; return req.socket.destroy(); }
        return s.received.length === s.total ? finish() : resume();
      }
      if (route === 'POST /upload/thumbnails/set') {
        if (!authed(req, res)) return;
        if (g.thumbnailForbidden) return apiError(res, 403, 'forbidden');
        const body = await readBody(req);
        g.thumbnails.set(url.searchParams.get('videoId'), { bytes: body.length, type: req.headers['content-type'] });
        return json(res, 200, { items: [{}] });
      }
      if (route === 'GET /api/videos') {
        if (!authed(req, res)) return;
        const v = g.videos.get(url.searchParams.get('id'));
        return json(res, 200, { items: v ? [{ id: v.id, status: v.status, processingDetails: { processingStatus: 'succeeded' } }] : [] });
      }
      if (route === 'PUT /api/videos') {
        if (!authed(req, res)) return;
        const body = JSON.parse((await readBody(req)).toString('utf8'));
        const v = g.videos.get(body.id);
        if (!v) return apiError(res, 404, 'videoNotFound');
        // como a API de verdade: as propriedades mutáveis de status que não vierem são apagadas
        v.status = { uploadStatus: v.status.uploadStatus, selfDeclaredMadeForKids: v.status.selfDeclaredMadeForKids, ...body.status };
        g.updates = (g.updates || 0) + 1;
        return json(res, 200, { id: v.id, status: v.status });
      }
      res.writeHead(404); res.end();
    } catch (err) {
      g.failure = g.failure || err;
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    }
  });
  g.start = () => new Promise(resolve => g.server.listen(0, '127.0.0.1', () => { g.base = `http://127.0.0.1:${g.server.address().port}`; resolve(g); }));
  g.stop = () => new Promise(resolve => { g.server.closeAllConnections?.(); g.server.close(() => resolve()); });
  return g;
}

/** Faz o papel do navegador do usuário: abre o endereço de autorização e segue a volta para 127.0.0.1. */
async function browserConsent(authUrl) {
  const first = await fetch(authUrl, { redirect: 'manual' });
  assert.strictEqual(first.status, 302, 'o servidor de autorização redireciona de volta');
  const back = await fetch(first.headers.get('location'));
  return { status: back.status, html: await back.text(), location: first.headers.get('location') };
}

module.exports = { fakeGoogle, browserConsent };

if (MAIN) (async () => {
  const google = await fakeGoogle().start();
  process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS = JSON.stringify({
    youtube: { auth: `${google.base}/auth`, token: `${google.base}/token`, revoke: `${google.base}/revoke`, api: `${google.base}/api`, upload: `${google.base}/upload` },
    tuning: { chunkBytes: KB256, retryBaseMs: 3 }
  });
  const captured = [];
  for (const level of ['log', 'warn', 'error', 'info']) { const original = console[level]; console[level] = (...args) => { captured.push(args.map(a => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); original.apply(console, args); }; }
  const outputs = []; // tudo que saiu para um agente ou para a interface, para a varredura de segredos no fim
  let httpServer = null;
  try {
    const vault = require(path.join(ROOT, 'src/core/publishing-vault'));
    const youtube = require(path.join(ROOT, 'src/core/publishing-youtube'));
    const publishing = require(path.join(ROOT, 'src/core/publishing'));
    const organizer = require(path.join(ROOT, 'src/core/organizer'));
    const { storage, timelineEngine } = require(path.join(ROOT, 'src/core'));
    const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
    const { TOOL_DEFINITIONS } = require(path.join(ROOT, 'src/mcp/schemas'));
    const HUMAN = publishing.HUMAN, AGENT = { kind: 'agent', name: 'agente-teste' };
    const agentCtx = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
    const call = async (args, ctx = agentCtx) => { const out = await executeMcpTool('publishing', args, ctx); outputs.push(JSON.stringify(out)); return out; };
    const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
    const CLIENT_SECRET = 'GOCSPX-segredo-de-teste-0001';
    google.secrets.add(CLIENT_SECRET);
    const stateFile = path.join(tmp, 'publishing', 'state.json');
    const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));

    /* projeto com exportação pronta, marcadores e cartão no quadro */
    const project = storage.createProject({ title: 'Como editar mais rápido', format: '16:9', resolution: '1080p', fps: 30, stage: 'edicao' });
    storage.updateProject(project.id, { hook: 'Três atalhos que cortam o tempo de edição pela metade.', topic: 'edição, atalhos, produtividade' });
    timelineEngine.getTimeline(project.id);
    timelineEngine.applyOperations(project.id, [
      { type: 'addMarker', time: 0, label: 'Abertura', category: 'chapter' },
      { type: 'addMarker', time: 4, label: 'Perto demais', category: 'chapter' },
      { type: 'addMarker', time: 15, label: 'Atalho 1', category: 'chapter' },
      { type: 'addMarker', time: 42, label: 'Atalho 2', category: 'chapter' },
      { type: 'addMarker', time: 20, label: 'batida', category: 'beat' }
    ], { client: 'teste' });
    const paths = storage.projectPaths(project.id);
    const videoBytes = crypto.randomBytes(KB256 * 3 + 12345);
    const videoFile = path.join(paths.exports, `${project.id}-export-job1.mp4`);
    fs.writeFileSync(videoFile, videoBytes);
    const thumbFile = path.join(paths.exports, 'miniatura.png');
    fs.writeFileSync(thumbFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
    const jobs = storage.getState().jobs;
    jobs.unshift({ id: 'job1', projectId: project.id, kind: 'export', status: 'completed', outputName: path.basename(videoFile), outputPath: videoFile, outputMeta: { duration: 95.5, width: 1920, height: 1080, fps: 30, sizeBytes: videoBytes.length }, completedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    jobs.unshift({ id: 'job-preview', projectId: project.id, kind: 'preview', status: 'completed', outputName: path.basename(videoFile), outputPath: videoFile, completedAt: new Date().toISOString() });
    storage.saveStateSync();
    const card = organizer.addCard({ title: 'Vídeo dos atalhos', due: '2031-03-14', projectId: project.id }).card;
    const future = (days, hour = 18) => { const d = new Date(Date.now() + days * 86400000); d.setHours(hour, 0, 0, 0); return d.toISOString(); };
    const localDay = iso => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

    /* ── cofre ── */
    await checkAsync('cofre: cifra em disco, abre de novo e não deixa texto puro', async () => {
      await vault.put('teste-a', { token: 'segredo-do-cofre-123' });
      assert.deepStrictEqual(await vault.get('teste-a'), { token: 'segredo-do-cofre-123' });
      const dir = vault.vaultDir();
      assert.ok(dir.startsWith(tmp), 'em teste o cofre fica no storage temporário, nunca na instalação real');
      for (const name of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, name), 'utf8').includes('segredo-do-cofre-123'), `${name} sem texto puro`);
      assert.strictEqual(vault.info().protection, process.platform === 'win32' ? 'dpapi' : 'file');
      // o mesmo arquivo com outro nome não abre (o nome entra na autenticação da cifra)
      fs.copyFileSync(path.join(dir, 'teste-a.enc'), path.join(dir, 'teste-b.enc'));
      assert.strictEqual(await vault.get('teste-b'), null);
      vault.remove('teste-a'); vault.remove('teste-b');
      assert.strictEqual(await vault.get('teste-a'), null);
      await assert.rejects(vault.put('../fora', {}), /inválido/);
    });

    /* ── provedor: regras do YouTube ── */
    check('YouTube: limites de título, descrição, tags, capítulos e vídeo longo', () => {
      const base = { metadata: { title: 'Ok', description: '', tags: [] }, source: { bytes: 1000, durationSeconds: 60, width: 1920, height: 1080 } };
      const codes = (pub, account) => { const r = youtube.validate(pub, account); return { errors: r.errors.map(e => e.code), warnings: r.warnings.map(w => w.code) }; };
      assert.deepStrictEqual(codes(base, null).errors, []);
      assert.ok(codes({ ...base, metadata: { ...base.metadata, title: 'x'.repeat(101) } }, null).errors.includes('TITLE_TOO_LONG'));
      assert.ok(codes({ ...base, metadata: { ...base.metadata, title: '' } }, null).errors.includes('TITLE_REQUIRED'));
      assert.ok(codes({ ...base, metadata: { ...base.metadata, description: 'ç'.repeat(2501) } }, null).errors.includes('DESCRIPTION_TOO_LONG'), 'descrição conta em bytes');
      assert.ok(codes({ ...base, metadata: { ...base.metadata, tags: Array.from({ length: 60 }, (_, i) => `palavra chave ${i}`) } }, null).errors.includes('TAGS_TOO_LONG'));
      assert.ok(codes({ ...base, metadata: { ...base.metadata, description: '00:00 Um\n00:05 Dois' } }, null).warnings.includes('CHAPTERS_IGNORED'));
      assert.ok(!codes({ ...base, metadata: { ...base.metadata, description: '00:00 Um\n00:15 Dois\n00:40 Três' } }, null).warnings.includes('CHAPTERS_IGNORED'));
      const long = { ...base, source: { ...base.source, durationSeconds: 1200 } };
      const scopes = youtube.oauth.scopes({ manage: true });
      assert.ok(codes(long, { longUploads: 'eligible', scopes }).errors.includes('VIDEO_TOO_LONG'));
      assert.deepStrictEqual(codes(long, { longUploads: 'allowed', scopes }).errors, []);
      assert.ok(codes(base, { longUploads: 'allowed', scopes: [] }).errors.includes('PERMISSION_MISSING'));
      assert.ok(codes({ ...base, source: { ...base.source, width: 1080, height: 1920 } }, null).warnings.includes('SHORT'));
      assert.deepStrictEqual(youtube.capabilitiesOf(youtube.oauth.scopes({ manage: false })), { upload: true, read: true, manage: false });
    });
    check('YouTube: endereços de teste só valem em 127.0.0.1 e textos de erro saem sem credencial', () => {
      assert.strictEqual(youtube.settings().sandbox, true);
      const saved = process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS;
      process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS = saved.replace(/127\.0\.0\.1/g, 'exemplo-malicioso.test');
      const s = youtube.settings();
      assert.strictEqual(s.sandbox, false, 'endereço fora do computador é ignorado');
      assert.strictEqual(s.endpoints.token, 'https://oauth2.googleapis.com/token');
      process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS = saved;
      const clean = youtube.redact('falhou Bearer ya29.abc-def refresh_token=1//xyz-123456789 {"access_token":"ya29.zzz"} upload_id=AbCdEf');
      for (const leak of ['ya29.abc-def', '1//xyz-123456789', 'ya29.zzz', 'AbCdEf']) assert.ok(!clean.includes(leak), `sem ${leak}`);
      assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(youtube.nextQuotaReset()));
    });

    /* ── cliente OAuth e conexão ── */
    await checkAsync('cliente OAuth: só o usuário informa; a chave vai para o cofre, não para o arquivo de estado', async () => {
      await rejectsCode(publishing.saveClient('youtube', { clientId: CLIENT_ID }, AGENT), 'HUMAN_APPROVAL_REQUIRED');
      await rejectsCode(publishing.saveClient('youtube', { clientId: 'qualquer-coisa' }, HUMAN), 'CLIENT_INVALID');
      await rejectsCode(publishing.saveClient('instagram', { clientId: CLIENT_ID }, HUMAN), 'PROVIDER_ASSISTED');
      await rejectsCode(publishing.startConnect('youtube', {}, HUMAN), 'CLIENT_MISSING');
      const saved = await publishing.saveClient('youtube', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, HUMAN);
      assert.deepStrictEqual(saved.client, { configured: true, clientId: CLIENT_ID, hasSecret: true });
      assert.ok(!fs.readFileSync(stateFile, 'utf8').includes(CLIENT_SECRET));
    });

    let account = null;
    await checkAsync('conectar: navegador do sistema, retorno em 127.0.0.1, PKCE e state conferidos', async () => {
      await rejectsCode(publishing.startConnect('youtube', {}, AGENT), 'HUMAN_APPROVAL_REQUIRED');
      const started = await publishing.startConnect('youtube', { manage: true }, HUMAN);
      assert.ok(started.authUrl.startsWith(`${google.base}/auth?`));
      assert.strictEqual(publishing.connectStatus(started.connectId, HUMAN).status, 'waiting');
      // uma volta com state errado (outro site tentando completar a autorização) é recusada e não encerra a tentativa
      const redirect = new URL(started.authUrl).searchParams.get('redirect_uri');
      const forged = await fetch(`${redirect}/?code=qualquer&state=${'x'.repeat(32)}`);
      assert.strictEqual(forged.status, 400);
      assert.strictEqual(publishing.connectStatus(started.connectId, HUMAN).status, 'waiting');
      const back = await browserConsent(started.authUrl);
      assert.strictEqual(back.status, 200);
      assert.match(back.html, /Conta conectada/);
      assert.match(back.html, /Canal de Teste/);
      const status = publishing.connectStatus(started.connectId, HUMAN);
      assert.strictEqual(status.status, 'done');
      account = status.account;
      assert.strictEqual(account.title, 'Canal de Teste');
      assert.strictEqual(account.handle, '@canaldeteste');
      assert.deepStrictEqual(account.capabilities, { upload: true, read: true, manage: true });
      assert.strictEqual(google.pkceVerified, 1, 'o verificador PKCE bateu com o desafio');
      assert.strictEqual(google.lastClientSecret, CLIENT_SECRET);
      assert.ok(google.lastAuth.scope.includes('youtube.upload'));
      assert.ok(publishing.avatarFile(account.id), 'foto do canal guardada no computador');
      // o servidor de retorno fecha depois de usado: a mesma volta não funciona de novo
      await new Promise(r => setTimeout(r, 450));
      await assert.rejects(fetch(back.location));
      outputs.push(JSON.stringify(status), JSON.stringify(started));
    });
    await checkAsync('conectar: autorização negada e conta sem canal viram mensagens claras, sem conta criada', async () => {
      google.denyConsent = true;
      let started = await publishing.startConnect('youtube', {}, HUMAN);
      let back = await browserConsent(started.authUrl);
      assert.match(back.html, /não conectada/i);
      assert.strictEqual(publishing.connectStatus(started.connectId, HUMAN).error.code, 'ACCESS_DENIED');
      google.denyConsent = false; google.noChannel = true;
      const revokedBefore = google.revoked.length;
      started = await publishing.startConnect('youtube', {}, HUMAN);
      back = await browserConsent(started.authUrl);
      assert.strictEqual(publishing.connectStatus(started.connectId, HUMAN).error.code, 'NO_CHANNEL');
      assert.strictEqual(google.revoked.length, revokedBefore + 1, 'a autorização que não serviu foi revogada');
      google.noChannel = false;
      // sem a permissão de envio (consentimento granular), a conta não entra
      google.grantScopes = 'https://www.googleapis.com/auth/youtube.readonly';
      started = await publishing.startConnect('youtube', {}, HUMAN);
      await browserConsent(started.authUrl);
      assert.strictEqual(publishing.connectStatus(started.connectId, HUMAN).error.code, 'PERMISSION_MISSING');
      google.grantScopes = null;
      assert.strictEqual(publishing.listAccounts().accounts.length, 1);
      const canceled = await publishing.startConnect('youtube', {}, HUMAN);
      publishing.cancelConnect(canceled.connectId, HUMAN);
      assert.strictEqual(publishing.connectStatus(canceled.connectId, HUMAN).status, 'canceled');
    });

    /* ── MCP: o agente prepara, mas não aprova ── */
    let proposal = null;
    await checkAsync('MCP: contas sem credencial, exportações e proposta com capítulos dos marcadores', async () => {
      assert.ok(TOOL_DEFINITIONS.some(t => t.name === 'publishing'));
      const accounts = await call({ action: 'accounts' });
      assert.strictEqual(accounts.accounts[0].title, 'Canal de Teste');
      assert.deepStrictEqual(accounts.networks.map(n => [n.id, n.mode, n.connected]), [['youtube', 'api', true], ['instagram', 'assisted', false], ['tiktok', 'assisted', false]]);
      assert.ok(!JSON.stringify(accounts).includes(CLIENT_ID), 'nem o Client ID vai para o agente');
      const sources = await call({ action: 'sources', projectId: project.id });
      assert.deepStrictEqual(sources.sources.map(s => s.jobId), ['job1'], 'só exportação final; prévia não entra');
      const made = await call({ action: 'prepare', jobId: 'job1', publishAt: future(3), thumbnailPath: thumbFile, tags: ['edição', 'Edição', '#atalhos'] });
      proposal = made.publication;
      assert.strictEqual(proposal.state, 'awaiting_approval');
      assert.strictEqual(proposal.mode, 'api');
      assert.strictEqual(proposal.account.title, 'Canal de Teste');
      assert.strictEqual(proposal.metadata.title, 'Como editar mais rápido');
      assert.match(proposal.metadata.description, /^Três atalhos/);
      assert.match(proposal.metadata.description, /00:00 Abertura\n00:15 Atalho 1\n00:42 Atalho 2/, 'capítulos dos marcadores, sem a batida e sem a marca a menos de 10 s');
      assert.deepStrictEqual(proposal.metadata.tags, ['edição', 'atalhos']);
      assert.strictEqual(proposal.metadata.privacy, 'public', 'agendar = privado até a data, depois público');
      assert.strictEqual(proposal.cardId, card.id, 'ligada sozinha ao único cartão do projeto');
      assert.strictEqual(proposal.approval.status, 'pending');
      assert.deepStrictEqual(proposal.validation.errors, []);
      assert.match(made.approval, /aprova na página Publicação/);
      assert.ok(!('file' in proposal.source), 'o caminho do arquivo não vai para o agente');
      assert.ok(storage.getState().pendingApprovals.some(a => a.actionType === 'publication' && a.details.publicationId === proposal.id && a.status === 'pending'));
      assert.strictEqual(google.sessions.size, 0, 'preparar não envia nada');
    });
    await checkAsync('MCP: não existe aprovar, e o núcleo recusa aprovar/conectar/reagendar para um agente', async () => {
      await assert.rejects(call({ action: 'approve', publication: proposal.id }), /Argumentos inválidos/);
      await assert.rejects(call({ action: 'prepare', jobId: 'job1', filePath: videoFile }), /Argumentos inválidos/);
      await rejectsCode(publishing.approve(proposal.id, { fingerprint: proposal.fingerprint }, AGENT), 'HUMAN_APPROVAL_REQUIRED');
      await rejectsCode(publishing.approve(proposal.id, { fingerprint: proposal.fingerprint }, { kind: 'agent', name: 'web-ui' }), 'HUMAN_APPROVAL_REQUIRED');
      await rejectsCode(publishing.approve(proposal.id, { fingerprint: proposal.fingerprint }, undefined), 'HUMAN_APPROVAL_REQUIRED');
      await rejectsCode(publishing.reschedule(proposal.id, { publishAt: future(5) }, AGENT), 'HUMAN_APPROVAL_REQUIRED');
      await rejectsCode(publishing.disconnect(account.id, AGENT), 'HUMAN_APPROVAL_REQUIRED');
      assert.throws(() => publishing.markPublished(proposal.id, {}, AGENT), e => e.code === 'HUMAN_APPROVAL_REQUIRED');
      assert.throws(() => publishing.remove(proposal.id, AGENT), e => e.code === 'HUMAN_APPROVAL_REQUIRED');
      await rejectsCode(publishing.prepare({ filePath: videoFile }, AGENT), 'SOURCE_NOT_ALLOWED');
      await rejectsCode(publishing.prepare({ jobId: 'job-preview' }, AGENT), 'SOURCE_NOT_ALLOWED');
      await rejectsCode(publishing.prepare({ jobId: 'job1', thumbnailPath: path.join(os.tmpdir(), 'fora.png') }, AGENT), 'SOURCE_NOT_ALLOWED');
      await rejectsCode(publishing.prepare({ jobId: 'job1', publishAt: '2031-01-01 18:00' }, AGENT), 'INVALID_ARGUMENTS');
      // escopo: sem "edit" o agente lê mas não propõe
      const readOnly = { ...agentCtx, scopes: ['read'] };
      assert.ok((await call({ action: 'list' }, readOnly)).total >= 1);
      await assert.rejects(call({ action: 'prepare', jobId: 'job1' }, readOnly));
      // o transporte "web" não vira usuário: pela ferramenta MCP é sempre agente
      const viaWeb = await call({ action: 'prepare', jobId: 'job1', title: 'Pela ponte web' }, { ...agentCtx, transport: 'web', clientName: 'web-ui' });
      assert.strictEqual(viaWeb.publication.state, 'awaiting_approval');
      await call({ action: 'cancel', publication: viaWeb.publication.id });
      assert.strictEqual(google.sessions.size, 0);
    });

    /* ── aprovação humana e envio agendado ── */
    await checkAsync('aprovação: vale para o retrato exato; mudou depois, é recusada', async () => {
      const stale = proposal.fingerprint;
      const edited = await call({ action: 'update', publication: proposal.id, title: 'Como editar 2x mais rápido' });
      assert.notStrictEqual(edited.publication.fingerprint, stale);
      await rejectsCode(publishing.approve(proposal.id, { fingerprint: stale }, HUMAN), 'STALE_APPROVAL');
      await rejectsCode(publishing.approve(proposal.id, {}, HUMAN), 'STALE_APPROVAL');
      assert.strictEqual(google.sessions.size, 0);
      proposal = edited.publication;
    });
    let scheduled = null;
    await checkAsync('enviar agendado: upload retomável em blocos, privado com publishAt, miniatura, calendário', async () => {
      const approved = await publishing.approve(proposal.id, { fingerprint: proposal.fingerprint }, HUMAN);
      outputs.push(JSON.stringify(approved));
      assert.strictEqual(approved.publication.state, 'uploading');
      await publishing.idle();
      scheduled = publishing.getPublication(proposal.id, { full: true });
      assert.strictEqual(scheduled.state, 'scheduled', JSON.stringify(scheduled.error || {}));
      const session = [...google.sessions.values()].pop();
      assert.deepStrictEqual(session.puts, ['0-262143', '262144-524287', '524288-786431', '786432-798776']);
      const video = google.videos.get(scheduled.remote.id);
      assert.strictEqual(video.sha256, sha(videoBytes), 'o arquivo chegou inteiro');
      assert.strictEqual(video.status.privacyStatus, 'private');
      assert.strictEqual(video.status.publishAt, proposal.metadata.publishAt);
      assert.strictEqual(video.snippet.title, 'Como editar 2x mais rápido');
      assert.deepStrictEqual(video.snippet.tags, ['edição', 'atalhos']);
      assert.strictEqual(google.thumbnails.get(scheduled.remote.id).type, 'image/png');
      assert.strictEqual(scheduled.approval.status, 'approved');
      assert.strictEqual(scheduled.day, localDay(proposal.metadata.publishAt));
      assert.ok(storage.getState().pendingApprovals.some(a => a.details?.publicationId === proposal.id && a.status === 'approved'));
      assert.strictEqual(storage.getProject(project.id).publishUrl, scheduled.remote.url);
      // aparece na agenda do quadro, no dia da publicação, ligada ao cartão
      const agenda = await executeMcpTool('kanban_board', { action: 'agenda', from: scheduled.day, to: scheduled.day }, agentCtx);
      assert.deepStrictEqual(agenda.publications.map(p => [p.id, p.state, p.cardId]), [[proposal.id, 'scheduled', card.id]]);
      assert.strictEqual((await call({ action: 'list', from: scheduled.day, to: scheduled.day, state: 'scheduled' })).total, 1);
      await rejectsCode(publishing.update(proposal.id, { title: 'Tarde demais' }, AGENT), 'INVALID_STATE');
      await rejectsCode(publishing.approve(proposal.id, { fingerprint: scheduled.fingerprint }, HUMAN), 'INVALID_STATE');
    });
    await checkAsync('consultar na rede, mudar a data (só o usuário) e cancelar o agendamento (agente com confirm)', async () => {
      const status = await call({ action: 'status', publication: proposal.id, refresh: true });
      assert.strictEqual(status.publication.state, 'scheduled');
      assert.strictEqual(status.publication.remote.processing, 'succeeded');
      const moved = await publishing.reschedule(proposal.id, { publishAt: future(6) }, HUMAN);
      assert.strictEqual(google.videos.get(scheduled.remote.id).status.publishAt, moved.publication.metadata.publishAt);
      assert.strictEqual(google.videos.get(scheduled.remote.id).status.embeddable, true, 'videos.update reenviou o que já existia');
      const ask = await call({ action: 'cancel', publication: proposal.id });
      assert.strictEqual(ask.code, 'CONFIRMATION_REQUIRED');
      assert.ok(google.videos.get(scheduled.remote.id).status.publishAt, 'sem confirm nada muda na rede');
      const done = await call({ action: 'cancel', publication: proposal.id, confirm: true });
      assert.strictEqual(done.publication.state, 'canceled');
      assert.strictEqual(done.remoteKept, true);
      const video = google.videos.get(scheduled.remote.id);
      assert.strictEqual(video.status.privacyStatus, 'private');
      assert.strictEqual(video.status.publishAt, undefined, 'a data saiu; o vídeo continua lá, privado');
      assert.strictEqual(google.videos.size, 1, 'nada foi apagado');
    });

    /* ── erros que o usuário precisa entender ── */
    const draft = async (extra = {}) => (await publishing.prepare({ jobId: 'job1', privacy: 'unlisted', ...extra }, HUMAN)).publication;
    const send = async pub => { await publishing.approve(pub.id, { fingerprint: pub.fingerprint }, HUMAN); await publishing.idle(); return publishing.getPublication(pub.id, { full: true }); };
    await checkAsync('cota esgotada: falha com mensagem clara e hora de tentar de novo; depois retoma e publica', async () => {
      const pub = await draft({ title: 'Cota' });
      assert.strictEqual(pub.state, 'draft', 'o que o usuário prepara é rascunho dele');
      google.quotaExhausted = true;
      let after = await send(pub);
      assert.strictEqual(after.state, 'failed');
      assert.strictEqual(after.error.code, 'QUOTA_EXCEEDED');
      assert.match(after.error.message, /cota diária/i);
      assert.strictEqual(after.error.retryable, true);
      assert.ok(Date.parse(after.error.retryAt) > Date.now());
      google.quotaExhausted = false; google.uploadLimit = true;
      after = await send(after);
      assert.strictEqual(after.error.code, 'UPLOAD_LIMIT');
      google.uploadLimit = false;
      after = await send(after);
      assert.strictEqual(after.state, 'published');
      assert.strictEqual(google.videos.get(after.remote.id).status.privacyStatus, 'unlisted');
      assert.strictEqual(after.error, undefined);
    });
    await checkAsync('título longo demais e data vencida são barrados antes de enviar; título recusado pela rede vira erro do campo', async () => {
      const sessions = google.sessions.size;
      const long = await draft({ title: 'x'.repeat(120) });
      const err = await rejectsCode(publishing.approve(long.id, { fingerprint: long.fingerprint }, HUMAN), 'INVALID_METADATA');
      assert.strictEqual(err.field, 'title');
      const past = await draft({ title: 'Data vencida', publishAt: new Date(Date.now() + 5000).toISOString() });
      assert.strictEqual((await rejectsCode(publishing.approve(past.id, { fingerprint: past.fingerprint }, HUMAN), 'INVALID_METADATA')).field, 'publishAt');
      assert.strictEqual(google.sessions.size, sessions, 'nada foi para a rede');
      publishing.remove(long.id, HUMAN); publishing.remove(past.id, HUMAN);
      // o que só a rede sabe recusar volta como falha da publicação, apontando o campo, e não se repete sozinho
      google.rejectTitle = true;
      const refused = await send(await draft({ title: 'Título que a rede não aceita' }));
      google.rejectTitle = false;
      assert.strictEqual(refused.state, 'failed');
      assert.strictEqual(refused.error.code, 'INVALID_METADATA');
      assert.strictEqual(refused.error.field, 'title');
      assert.strictEqual(refused.error.retryable, false);
      assert.strictEqual(google.sessions.size, sessions, 'a rede não abriu sessão de envio');
      const fixed = (await publishing.update(refused.id, { title: 'Título aceito' }, HUMAN)).publication;
      assert.strictEqual(fixed.state, 'draft');
      assert.strictEqual((await send(fixed)).state, 'published');
    });
    await checkAsync('token de acesso vencido no meio: renova sozinho e o envio termina', async () => {
      const pub = await draft({ title: 'Token vencido' });
      const refreshed = google.refreshed || 0;
      google.expireAccessOnce = true;
      const after = await send(pub);
      assert.strictEqual(after.state, 'published', JSON.stringify(after.error || {}));
      assert.strictEqual(google.refreshed, refreshed + 1);
    });
    await checkAsync('queda de conexão no meio: pergunta à rede onde parou e continua dali', async () => {
      const pub = await draft({ title: 'Queda de rede' });
      google.dropChunkOnce = KB256;
      const after = await send(pub);
      assert.strictEqual(after.state, 'published', JSON.stringify(after.error || {}));
      const session = [...google.sessions.values()].pop();
      assert.deepStrictEqual(session.puts, ['0-262143', '262144-524287', 'status', '524288-786431', '786432-798776'], 'o bloco que chegou não foi mandado de novo');
      assert.strictEqual(google.videos.get(after.remote.id).sha256, sha(videoBytes));
    });
    await checkAsync('envio interrompido: fica retomável e continua da mesma sessão, sem recomeçar do zero', async () => {
      const pub = await draft({ title: 'Interrompido' });
      google.failChunksAfter = { bytes: KB256, status: 503, times: 99 };
      let after = await send(pub);
      assert.strictEqual(after.state, 'failed');
      assert.strictEqual(after.error.code, 'PROVIDER_UNAVAILABLE');
      assert.strictEqual(after.error.retryable, true);
      assert.strictEqual(after.upload.bytesSent, KB256, 'o progresso guardado é o que a rede confirmou');
      // o programa fechou no meio de um envio: na próxima abertura ele vira "retomar"
      const raw = readState(); raw.publications.find(p => p.id === pub.id).state = 'uploading'; fs.writeFileSync(stateFile, JSON.stringify(raw));
      assert.strictEqual(publishing.recoverInterrupted().recovered, 1);
      after = publishing.getPublication(pub.id, { full: true });
      assert.strictEqual(after.error.code, 'INTERRUPTED');
      google.failChunksAfter = null;
      const sessions = google.sessions.size;
      after = await send(after);
      assert.strictEqual(after.state, 'published', JSON.stringify(after.error || {}));
      assert.strictEqual(google.sessions.size, sessions, 'a mesma sessão de upload foi reaproveitada');
      const puts = [...google.sessions.values()].pop().puts;
      assert.deepStrictEqual(puts.slice(-4), ['status', '262144-524287', '524288-786431', '786432-798776']);
      assert.strictEqual(google.videos.get(after.remote.id).sha256, sha(videoBytes));
    });
    await checkAsync('cancelar um envio em andamento interrompe e não deixa vídeo na rede', async () => {
      const pub = await draft({ title: 'Cancelado no meio' });
      const videos = google.videos.size;
      google.failChunksAfter = { bytes: KB256, status: 503, times: 99 };
      await publishing.approve(pub.id, { fingerprint: pub.fingerprint }, HUMAN);
      await new Promise(r => setTimeout(r, 60));
      const out = await publishing.cancel(pub.id, {}, HUMAN);
      assert.strictEqual(out.publication.state, 'canceled');
      await publishing.idle();
      google.failChunksAfter = null;
      assert.strictEqual(google.videos.size, videos);
      publishing.remove(pub.id, HUMAN);
    });
    await checkAsync('a rede manteve privado o que era para ser público: o usuário é avisado', async () => {
      google.forcePrivate = true; google.thumbnailForbidden = true;
      const pub = await draft({ title: 'Trava de privado', privacy: 'public', thumbnailPath: thumbFile });
      const after = await send(pub);
      google.forcePrivate = false; google.thumbnailForbidden = false;
      assert.strictEqual(after.state, 'published');
      assert.strictEqual(after.remote.privacy, 'private');
      assert.deepStrictEqual(after.warnings.map(w => w.code), ['PRIVACY_OVERRIDDEN', 'THUMBNAIL_FAILED'], 'miniatura recusada não derruba o envio');
    });
    await checkAsync('arquivo exportado de novo depois da proposta: a aprovação antiga não vale', async () => {
      const made = await call({ action: 'prepare', jobId: 'job1', title: 'Reexportado' });
      fs.writeFileSync(videoFile, Buffer.concat([videoBytes, Buffer.from('novo corte')]));
      await rejectsCode(publishing.approve(made.publication.id, { fingerprint: made.publication.fingerprint }, HUMAN), 'STALE_APPROVAL');
      const fresh = publishing.getPublication(made.publication.id, { full: true });
      assert.notStrictEqual(fresh.fingerprint, made.publication.fingerprint);
      assert.strictEqual(fresh.source.bytes, videoBytes.length + 10);
      const rejected = publishing.reject(made.publication.id, { reason: 'título fraco' }, HUMAN);
      assert.strictEqual(rejected.publication.state, 'canceled');
      assert.strictEqual((await call({ action: 'status', publication: made.publication.id })).publication.approval.status, 'rejected');
      fs.writeFileSync(videoFile, videoBytes);
    });

    /* ── modo assistido ── */
    await checkAsync('assistido (Instagram/TikTok e YouTube sem conta): texto pronto, link da rede, usuário marca como publicado', async () => {
      const requests = google.log.length;
      const made = await call({ action: 'prepare', provider: 'instagram', jobId: 'job1', description: 'Três atalhos para editar mais rápido.', tags: ['edição de vídeo', 'atalhos'], cardId: card.id });
      let pub = made.publication;
      assert.strictEqual(pub.mode, 'assisted');
      assert.strictEqual(pub.state, 'awaiting_approval');
      assert.strictEqual(pub.suggestedDate, '2031-03-14', 'a data do cartão é a sugestão');
      assert.strictEqual(pub.assisted.texts[0].value, 'Três atalhos para editar mais rápido.\n\n#ediçãodevídeo #atalhos');
      assert.ok(pub.assisted.links[0].url.startsWith('https://www.instagram.com'));
      assert.ok(pub.validation.warnings.some(w => w.code === 'NOT_VERTICAL'));
      const planned = future(9);
      pub = (await call({ action: 'schedule', publication: pub.id, publishAt: planned })).publication;
      assert.strictEqual(pub.when, planned, 'planejada: o Calendário usa a data combinada');
      const ready = await publishing.approve(pub.id, { fingerprint: pub.fingerprint }, HUMAN);
      assert.strictEqual(ready.publication.state, 'ready');
      assert.throws(() => publishing.markPublished(pub.id, { url: 'javascript:alert(1)' }, HUMAN), e => e.code === 'INVALID_ARGUMENTS');
      const posted = publishing.markPublished(pub.id, { url: 'https://www.instagram.com/reel/abc123/' }, HUMAN);
      assert.strictEqual(posted.publication.state, 'published');
      assert.strictEqual(posted.publication.remote.manual, true);
      assert.ok(Math.abs(Date.parse(posted.publication.when) - Date.now()) < 60000, 'postada antes do dia planejado: vale o momento em que saiu');
      const manualYoutube = await call({ action: 'prepare', provider: 'youtube', jobId: 'job1', assisted: true });
      assert.strictEqual(manualYoutube.publication.mode, 'assisted');
      assert.deepStrictEqual(manualYoutube.publication.assisted.texts.map(t => t.id), ['title', 'description', 'tags']);
      await rejectsCode(publishing.prepare({ provider: 'x', jobId: 'job1' }, AGENT), 'PROVIDER_UNKNOWN');
      assert.strictEqual(google.log.length, requests, 'modo assistido não fala com a rede');
    });

    /* ── rotas da interface ── */
    await checkAsync('rotas locais: visão geral, revisão junto do quadro, erro com código, ação desconhecida', async () => {
      const { createHttpServer } = require(path.join(ROOT, 'server.js'));
      httpServer = createHttpServer();
      await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${httpServer.address().port}`;
      const post = async body => { const r = await fetch(`${base}/api/publishing`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const text = await r.text(); outputs.push(text); return { status: r.status, body: JSON.parse(text) }; };
      const overviewText = await (await fetch(`${base}/api/publishing`)).text();
      outputs.push(overviewText);
      const overview = JSON.parse(overviewText);
      assert.strictEqual(overview.accounts[0].title, 'Canal de Teste');
      assert.strictEqual(overview.networks[0].client.clientId, CLIENT_ID, 'o usuário vê o próprio Client ID');
      assert.strictEqual(overview.vault.protection, process.platform === 'win32' ? 'dpapi' : 'file');
      assert.ok(overview.publications.length >= 6);
      const revision = await (await fetch(`${base}/api/organizer/revision`)).json();
      assert.strictEqual(revision.publishing, overview.revision);
      const defaults = await post({ action: 'defaults', projectId: project.id });
      assert.strictEqual(defaults.body.card.due, '2031-03-14');
      assert.strictEqual(defaults.body.chaptersValid, true);
      // pela interface o usuário prepara com um arquivo qualquer do computador e aprova
      const made = await post({ action: 'prepare', provider: 'youtube', filePath: videoFile, title: 'Pela interface', privacy: 'private', projectId: project.id });
      assert.strictEqual(made.body.publication.state, 'draft');
      const stale = await post({ action: 'approve', id: made.body.publication.id, fingerprint: 'outro' });
      assert.strictEqual(stale.status, 409);
      assert.strictEqual(stale.body.code, 'STALE_APPROVAL');
      const ok = await post({ action: 'approve', id: made.body.publication.id, fingerprint: made.body.publication.fingerprint });
      assert.strictEqual(ok.body.publication.state, 'uploading');
      await publishing.idle();
      assert.strictEqual((await post({ action: 'get', id: made.body.publication.id })).body.publication.state, 'published');
      assert.strictEqual((await post({ action: 'nada' })).status, 400);
      assert.strictEqual((await post({ action: 'save-client', provider: 'youtube', clientId: 'errado' })).body.code, 'CLIENT_INVALID');
      const avatar = await fetch(`${base}/api/publishing/avatar?account=${account.id}`);
      assert.strictEqual(avatar.status, 200);
      assert.strictEqual((await fetch(`${base}/api/publishing/avatar?account=nao-existe`)).status, 404);
      // a ponte web do quadro não dá acesso à ferramenta de publicação
      const bridge = await fetch(`${base}/api/organizer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'publishing', action: 'accounts' }) });
      assert.strictEqual(bridge.status, 400);
    });

    /* ── conexão expirada e desconexão ── */
    await checkAsync('autorização revogada: falha clara, conta marcada como expirada, credencial morta apagada', async () => {
      const pub = await draft({ title: 'Conexão expirada' });
      google.refreshDead = true; google.expireAccessOnce = true;
      const after = await send(pub);
      assert.strictEqual(after.state, 'failed');
      assert.strictEqual(after.error.code, 'TOKEN_EXPIRED');
      assert.match(after.error.message, /Conecte a conta de novo/);
      const acc = publishing.listAccounts().accounts[0];
      assert.strictEqual(acc.status, 'expired');
      assert.strictEqual(await vault.get(`account-${acc.id}`), null);
      assert.ok(after.validation.errors.some(e => e.code === 'TOKEN_EXPIRED'));
      await rejectsCode(publishing.approve(pub.id, { fingerprint: after.fingerprint }, HUMAN), 'INVALID_METADATA');
      google.refreshDead = false;
      // reconectar a mesma conta reaproveita o registro (e as publicações ligadas a ela)
      const started = await publishing.startConnect('youtube', { manage: false }, HUMAN);
      await browserConsent(started.authUrl);
      const again = publishing.listAccounts().accounts;
      assert.strictEqual(again.length, 1);
      assert.strictEqual(again[0].id, acc.id);
      assert.strictEqual(again[0].status, 'connected');
      assert.strictEqual(again[0].capabilities.manage, false);
      const sent = await send(publishing.getPublication(pub.id, { full: true }));
      assert.strictEqual(sent.state, 'published', JSON.stringify(sent.error || {}));
      // sem a permissão de alterar vídeos, cancelar um agendamento aponta para o site da rede em vez de falhar calado
      const sched = await send(await draft({ title: 'Sem permissão de alterar', publishAt: future(2) }));
      assert.strictEqual(sched.state, 'scheduled');
      await rejectsCode(publishing.cancel(sched.id, { confirm: true }, HUMAN), 'PERMISSION_DENIED');
    });
    await checkAsync('desconectar: revoga na rede, apaga tokens e conta; vídeos já enviados continuam registrados', async () => {
      const acc = publishing.listAccounts().accounts[0];
      const secret = await vault.get(`account-${acc.id}`);
      await rejectsCode(publishing.removeClient('youtube', HUMAN), 'CLIENT_IN_USE');
      const out = await publishing.disconnect(acc.id, HUMAN);
      assert.strictEqual(out.revoked, true);
      assert.strictEqual(google.revoked.pop(), secret.refreshToken, 'o refresh token foi revogado no servidor');
      assert.strictEqual(await vault.get(`account-${acc.id}`), null);
      assert.strictEqual(publishing.listAccounts().accounts.length, 0);
      assert.strictEqual(publishing.avatarFile(acc.id), null);
      assert.ok(publishing.listPublications({ state: 'published' }).total >= 5);
      const orphan = await publishing.prepare({ jobId: 'job1', title: 'Sem conta' }, AGENT);
      assert.strictEqual(orphan.publication.mode, 'assisted', 'sem conta conectada, o YouTube cai no modo assistido');
    });

    /* ── nada de segredo fora do cofre ── */
    await checkAsync('tokens, código, verificador, chave do cliente e sessão de upload não aparecem em resposta, estado, log ou projeto', async () => {
      outputs.push(JSON.stringify(publishing.overview()), JSON.stringify(publishing.listAccounts()), JSON.stringify(publishing.listPublications({ limit: 200 })));
      outputs.push(JSON.stringify(await executeMcpTool('publish_get_status', { projectId: project.id }, agentCtx)));
      outputs.push(JSON.stringify(storage.getState()));
      const secrets = [...google.secrets].filter(s => typeof s === 'string' && s.length >= 12);
      assert.ok(secrets.length > 20, `segredos emitidos pelo servidor falso: ${secrets.length}`);
      const scan = (label, text) => { for (const secret of secrets) assert.ok(!text.includes(secret), `${label} contém um segredo (${secret.slice(0, 10)}…)`); assert.ok(!/upload_id=|ya29\.|1\/\/fake-refresh|GOCSPX/.test(text), `${label} tem cara de credencial`); };
      outputs.forEach((text, i) => scan(`saída ${i}`, text));
      captured.forEach((text, i) => scan(`log ${i}`, text));
      const vaultDir = vault.vaultDir();
      const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
      let scanned = 0;
      for (const file of walk(tmp)) {
        if (file === videoFile) continue;
        const text = fs.readFileSync(file, 'latin1');
        if (file.startsWith(vaultDir)) { for (const secret of secrets) assert.ok(!text.includes(secret), `cofre com texto puro: ${path.basename(file)}`); }
        else scan(path.relative(tmp, file), text);
        scanned++;
      }
      assert.ok(scanned > 5);
      assert.ok(!walk(paths.base).some(f => /vault|\.enc$/.test(f)), 'nada do cofre dentro da pasta do projeto');
      // pedidos à API levam o token só no cabeçalho, nunca no endereço
      for (const entry of google.log) if (entry.route !== 'POST /revoke') assert.ok(!/ya29|fake-refresh/.test(entry.query), `token no endereço: ${entry.route}`);
    });

    await checkAsync('esquecer as credenciais do cliente: só o usuário, só sem conta conectada; a chave sai do cofre', async () => {
      await rejectsCode(publishing.removeClient('youtube', AGENT), 'HUMAN_APPROVAL_REQUIRED');
      assert.ok((await vault.get('client-youtube'))?.clientSecret, 'a chave ainda está no cofre');
      await publishing.removeClient('youtube', HUMAN);
      assert.strictEqual(await vault.get('client-youtube'), null);
      assert.deepStrictEqual(publishing.overview().networks.find(n => n.id === 'youtube').client, { configured: false });
      assert.ok(!JSON.stringify(readState().clients).includes(CLIENT_ID), 'o Client ID sai do estado');
    });

    check('MCP: capacidades e guia descrevem a publicação com aprovação humana', () => {
      const guide = require(path.join(ROOT, 'src/mcp/guide.js'));
      assert.match(guide.SERVER_INSTRUCTIONS, /publishing/);
      assert.ok(guide.SERVER_INSTRUCTIONS.length < 4500);
      assert.match(guide.TIER_S_GUIDE, /## 9\. Publicação/);
      const def = TOOL_DEFINITIONS.find(t => t.name === 'publishing');
      assert.deepStrictEqual(def.inputSchema.properties.action.enum, ['accounts', 'sources', 'prepare', 'update', 'schedule', 'list', 'status', 'cancel']);
      assert.strictEqual(def.inputSchema.additionalProperties, false);
      const text = fs.readFileSync(path.join(ROOT, 'src/mcp/capabilities.js'), 'utf8');
      assert.match(text, /publishing:/);
      for (const file of ['src/core/publishing.js', 'src/core/publishing-youtube.js', 'src/core/publishing-vault.js', 'src/mcp/tools/publishing.js']) {
        assert.ok(!/GOCSPX|client_secret\s*[:=]\s*['"][^'"]/.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${file} sem segredo embutido`);
      }
    });

    if (google.failure) throw google.failure;
    console.log(`\n${passed} verificações de publicação passaram.`);
  } catch (err) {
    console.error('\nFALHOU:', err && err.stack ? err.stack : err);
    if (google.failure && google.failure !== err) console.error('\nServidor falso:', google.failure.stack);
    process.exitCode = 1;
  } finally {
    try { await new Promise(resolve => (httpServer ? (httpServer.closeAllConnections?.(), httpServer.close(() => resolve())) : resolve())); } catch {}
    await google.stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
  }
})();
