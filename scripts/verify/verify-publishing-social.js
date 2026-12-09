#!/usr/bin/env node
'use strict';
/**
 * Publicação no TikTok e no Instagram pela API, contra servidores falsos em 127.0.0.1 (nada fala com a internet nem
 * com conta de verdade). Confere o que dá para conferir sem as redes: o endereço de retorno fixo, o PKCE em hexadecimal
 * do TikTok, a troca do código curto do Instagram por um token de 60 dias, os blocos do envio do TikTok, o rascunho na
 * caixa de entrada, a visibilidade que a conta aceita, o contêiner retomável do Instagram (sem publicar duas vezes),
 * a renovação do token longo, a checagem que impede agendar e a desconexão. Storage temporário.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const tmp = makeTempDir('cs-social-');
process.env.CREATIVE_STUDIO_STORAGE = tmp;
delete process.env.CREATIVE_STUDIO_APPDATA_DIR;
const ROOT = path.resolve(__dirname, '../..');
let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const rejectsCode = async (promise, code) => {
  try { await promise; } catch (err) { assert.equal(err.code, code, `esperava ${code}, veio ${err.code}: ${err.message}`); return err; }
  assert.fail(`esperava erro ${code}`);
};
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

/* ══════════════ As redes de mentira ══════════════ */

function fakeNetworks() {
  const n = {
    tt: { codes: new Map(), tokens: new Map(), uploads: new Map(), posts: new Map(), privacyOptions: ['SELF_ONLY'], scope: 'user.info.basic,video.upload,video.publish', revoked: [], chunkLog: [], failChunkOnce: false },
    ig: { codes: new Map(), short: new Map(), long: new Map(), containers: new Map(), media: new Map(), uploads: [], publishes: 0, refreshes: 0, accountType: 'MEDIA_CREATOR', dropUploadOnce: false, statusReads: 0 },
    seq: 0, secrets: new Set()
  };
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const readBody = req => new Promise(resolve => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
  const token = prefix => { const t = `${prefix}-${++n.seq}-${crypto.randomBytes(6).toString('hex')}`; n.secrets.add(t); return t; };
  const bearer = req => /^(?:Bearer|OAuth) (.+)$/.exec(req.headers.authorization || '')?.[1];
  n.server = http.createServer(async (req, res) => {
    const url = new URL(req.url, n.base), p = url.pathname, body = await readBody(req);
    const formBody = () => Object.fromEntries(new URLSearchParams(body.toString()));
    const jsonBody = () => { try { return JSON.parse(body.toString() || '{}'); } catch { return {}; } };
    // como o TikTok: o id do post sai como inteiro cru de 64 bits (o JSON do JavaScript arredondaria)
    const ttOk = data => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data, error: { code: 'ok', message: '', log_id: 'x' } }).replace(/"publicaly_available_post_id":\["(\d+)"\]/, '"publicaly_available_post_id":[$1]')); };
    const ttErr = (status, code) => json(res, status, { data: {}, error: { code, message: code, log_id: 'x' } });

    /* ── TikTok ── */
    if (p === '/tt/auth') {
      const q = url.searchParams;
      n.tt.lastAuth = Object.fromEntries(q);
      const code = token('ttcode'); n.tt.codes.set(code, { challenge: q.get('code_challenge'), redirect: q.get('redirect_uri') });
      res.writeHead(302, { location: `${q.get('redirect_uri')}?${new URLSearchParams({ code, state: q.get('state'), scopes: n.tt.scope })}` }); return res.end();
    }
    if (p === '/tt/token') {
      const f = formBody();
      if (f.client_key !== 'ttkey12345' || f.client_secret !== 'tt-secret-xyz') return json(res, 401, { error: 'invalid_client', error_description: 'bad client' });
      if (f.grant_type === 'authorization_code') {
        const c = n.tt.codes.get(f.code); n.tt.codes.delete(f.code);
        if (!c || sha(f.code_verifier) !== c.challenge || f.redirect_uri !== c.redirect) return json(res, 400, { error: 'invalid_grant', error_description: 'pkce' });
      } else if (f.grant_type === 'refresh_token') {
        if (!n.tt.tokens.has(f.refresh_token)) return json(res, 400, { error: 'invalid_grant' });
      }
      const access = token('act'), refresh = token('rft');
      n.tt.tokens.set(access, true); n.tt.tokens.set(refresh, true);
      return json(res, 200, { access_token: access, expires_in: 86400, open_id: 'open-123', refresh_token: refresh, refresh_expires_in: 31536000, scope: n.tt.scope, token_type: 'Bearer' });
    }
    if (p === '/tt/revoke') { n.tt.revoked.push(formBody().token); return json(res, 200, {}); }
    if (p.startsWith('/tt/api/')) {
      const t = bearer(req);
      if (!t || !n.tt.tokens.has(t)) return ttErr(401, 'access_token_invalid');
      const route = p.slice('/tt/api'.length);
      if (route === '/user/info/') return ttOk({ user: { open_id: 'open-123', display_name: 'Cauã Edita', avatar_url: `${n.base}/avatar.png` } });
      if (route === '/post/publish/creator_info/query/') {
        if (!n.tt.scope.includes('video.publish')) return ttErr(403, 'scope_not_authorized');
        return ttOk({ creator_username: 'caua.edita', creator_nickname: 'Cauã Edita', creator_avatar_url: `${n.base}/avatar.png`, privacy_level_options: n.tt.privacyOptions, max_video_post_duration_sec: 600 });
      }
      if (route === '/post/publish/inbox/video/init/' || route === '/post/publish/video/init/') {
        const b = jsonBody(), info = b.source_info || {};
        if (route.includes('/inbox/') ? !n.tt.scope.includes('video.upload') : !n.tt.scope.includes('video.publish')) return ttErr(403, 'scope_not_authorized');
        if (!route.includes('/inbox/') && b.post_info?.privacy_level !== 'SELF_ONLY' && n.tt.privacyOptions.length === 1) return ttErr(403, 'unaudited_client_can_only_post_to_private_accounts');
        const id = `v_pub_${++n.seq}`;
        n.tt.uploads.set(id, { info, post: b.post_info || null, inbox: route.includes('/inbox/'), got: [], bytes: Buffer.alloc(0), status: n.tt.initialStatus });
        return ttOk({ publish_id: id, upload_url: `${n.base}/tt/upload/${id}` });
      }
      if (route === '/post/publish/status/fetch/') {
        const up = n.tt.uploads.get(jsonBody().publish_id);
        if (!up) return ttErr(400, 'invalid_params');
        const complete = up.bytes.length === up.info.video_size;
        if (!complete) return ttOk({ status: 'PROCESSING_UPLOAD' });
        if (up.status) return ttOk({ status: up.status });
        if (up.inbox) return ttOk(up.postedByUser ? { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: ['7000000000000000001'] } : { status: 'SEND_TO_USER_INBOX' });
        return ttOk({ status: 'PUBLISH_COMPLETE', publicaly_available_post_id: ['7000000000000000002'] });
      }
    }
    if (p.startsWith('/tt/upload/')) {
      const up = n.tt.uploads.get(p.split('/').pop());
      if (!up || req.method !== 'PUT') return json(res, 404, {});
      if (req.headers.authorization) return json(res, 400, { error: 'o endereço já é assinado' });
      if (n.tt.failChunkOnce && up.got.length === 1) { n.tt.failChunkOnce = false; return json(res, 503, {}); }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers['content-range'] || '');
      if (!m || Number(m[1]) !== up.bytes.length || Number(m[2]) - Number(m[1]) + 1 !== body.length) return json(res, 416, {});
      up.got.push(body.length); up.bytes = Buffer.concat([up.bytes, body]);
      n.tt.chunkLog.push(req.headers['content-range']);
      return json(res, up.bytes.length === up.info.video_size ? 201 : 206, {});
    }

    /* ── Instagram ── */
    if (p === '/ig/auth') {
      const q = url.searchParams; n.ig.lastAuth = Object.fromEntries(q);
      const code = token('igcode'); n.ig.codes.set(code, q.get('redirect_uri'));
      res.writeHead(302, { location: `${q.get('redirect_uri')}?${new URLSearchParams({ code: `${code}#_`, state: q.get('state') })}` }); return res.end();
    }
    if (p === '/ig/token') {
      const f = formBody();
      if (f.client_id !== '1234567890123' || f.client_secret !== 'ig-secret-abc') return json(res, 400, { error_type: 'OAuthException', code: 400, error_message: 'Invalid platform app' });
      if (n.ig.codes.get(f.code) !== f.redirect_uri) return json(res, 400, { error_type: 'OAuthException', code: 400, error_message: 'Error validating verification code. Please make sure your redirect_uri is identical' });
      n.ig.codes.delete(f.code);
      const short = token('IGshort'); n.ig.short.set(short, true);
      return json(res, 200, { data: [{ access_token: short, user_id: '17841400000000001', permissions: 'instagram_business_basic,instagram_business_content_publish' }] });
    }
    if (p === '/ig/graph/access_token') {
      const t = bearer(req);
      if (url.searchParams.get('grant_type') !== 'ig_exchange_token' || url.searchParams.get('client_secret') !== 'ig-secret-abc' || !n.ig.short.has(t)) return json(res, 400, { error: { message: 'bad exchange', code: 190 } });
      const long = token('IGlong'); n.ig.long.set(long, { expires: Date.now() + 60 * 86400000 });
      return json(res, 200, { access_token: long, token_type: 'bearer', expires_in: n.ig.longLife ?? 5183944 });
    }
    if (p === '/ig/graph/refresh_access_token') {
      const t = bearer(req);
      if (!n.ig.long.has(t)) return json(res, 400, { error: { message: 'expired', code: 190 } });
      n.ig.refreshes++;
      const long = token('IGlong'); n.ig.long.set(long, { expires: Date.now() + 60 * 86400000 });
      return json(res, 200, { access_token: long, token_type: 'bearer', expires_in: 5183944 });
    }
    if (p.startsWith('/ig/api/')) {
      const t = bearer(req);
      if (!t || !n.ig.long.has(t)) return json(res, 401, { error: { message: 'Invalid OAuth access token', type: 'OAuthException', code: 190 } });
      const parts = p.slice('/ig/api/'.length).split('/');
      if (parts[0] === 'me') return json(res, 200, { user_id: '17841400000000001', id: '9000', username: 'caua.edita', name: 'Cauã Edita', profile_picture_url: `${n.base}/avatar.png`, account_type: n.ig.accountType });
      if (parts[1] === 'media' && req.method === 'POST') {
        const b = jsonBody();
        if (b.media_type !== 'REELS' || b.upload_type !== 'resumable') return json(res, 400, { error: { message: 'bad container', code: 100 } });
        const id = `1790${++n.seq}`;
        n.ig.containers.set(id, { caption: b.caption, bytes: 0, size: null, status: 'IN_PROGRESS', reads: 0 });
        return json(res, 200, { id, uri: `${n.base}/ig/rupload/${id}` });
      }
      if (parts[1] === 'media_publish') {
        const c = n.ig.containers.get(jsonBody().creation_id);
        if (!c || c.status !== 'FINISHED') return json(res, 400, { error: { message: 'Media ID is not available', code: 9007, error_subcode: 2207027 } });
        c.status = 'PUBLISHED'; n.ig.publishes++;
        const mid = `1800${++n.seq}`; n.ig.media.set(mid, { caption: c.caption });
        return json(res, 200, { id: mid });
      }
      const c = n.ig.containers.get(parts[0]);
      if (c) {
        n.ig.statusReads++;
        // processa depois de duas consultas com o arquivo inteiro
        if (c.status === 'IN_PROGRESS' && c.size && c.bytes === c.size && ++c.reads >= 2) c.status = 'FINISHED';
        return json(res, 200, { status_code: c.status, id: parts[0] });
      }
      const media = n.ig.media.get(parts[0]);
      if (media) return json(res, 200, { id: parts[0], permalink: `https://www.instagram.com/reel/ABC${parts[0].slice(-4)}/`, like_count: 42, comments_count: 3, media_product_type: 'REELS' });
      return json(res, 404, { error: { message: 'Unsupported get request', code: 100 } });
    }
    if (p.startsWith('/ig/rupload/')) {
      const c = n.ig.containers.get(p.split('/').pop());
      const t = /^OAuth (.+)$/.exec(req.headers.authorization || '')?.[1];
      if (!c || !t || !n.ig.long.has(t)) return json(res, 401, { error: { message: 'auth', code: 190 } });
      if (req.method === 'GET') return json(res, 200, { offset: c.bytes });
      const offset = Number(req.headers.offset), size = Number(req.headers.file_size);
      if (offset !== c.bytes) return json(res, 400, { debug_info: { message: 'offset' } });
      c.size = size;
      n.ig.uploads.push({ offset, length: body.length });
      if (n.ig.dropUploadOnce) {
        // guarda metade e derruba a conexão: o programa pergunta até onde chegou e continua dali
        n.ig.dropUploadOnce = false; c.bytes += Math.floor(body.length / 2); req.socket.destroy(); return;
      }
      c.bytes += body.length;
      return json(res, 200, { success: true, message: 'Upload successful' });
    }
    if (p === '/avatar.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')); }
    json(res, 404, { error: 'rota falsa desconhecida' });
  });
  n.start = () => new Promise(resolve => n.server.listen(0, '127.0.0.1', () => { n.base = `http://127.0.0.1:${n.server.address().port}`; resolve(n); }));
  n.stop = () => new Promise(resolve => { n.server.closeAllConnections?.(); n.server.close(() => resolve()); });
  return n;
}

async function browserConsent(authUrl) {
  const first = await fetch(authUrl, { redirect: 'manual' });
  assert.equal(first.status, 302);
  const back = await fetch(first.headers.get('location'));
  return { status: back.status, html: await back.text(), location: first.headers.get('location') };
}

(async () => {
  console.log('verify-publishing-social: TikTok e Instagram pela API (servidores falsos)');
  const net = await fakeNetworks().start();
  process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS = JSON.stringify({
    tiktok: { auth: `${net.base}/tt/auth`, token: `${net.base}/tt/token`, revoke: `${net.base}/tt/revoke`, api: `${net.base}/tt/api` },
    instagram: { auth: `${net.base}/ig/auth`, token: `${net.base}/ig/token`, graph: `${net.base}/ig/graph`, api: `${net.base}/ig/api` },
    tuning: { chunkBytes: 100000, pollMs: 5, retryBaseMs: 2 }
  });
  try {
    const publishing = require(path.join(ROOT, 'src/core/publishing/publishing'));
    const vault = require(path.join(ROOT, 'src/core/publishing/publishing-vault'));
    const { storage } = require(path.join(ROOT, 'src/core'));
    const organizer = require(path.join(ROOT, 'src/core/project/organizer'));
    const HUMAN = publishing.HUMAN, AGENT = { kind: 'agent', name: 'agente-teste' };
    const project = storage.createProject({ title: 'Reel dos atalhos' });
    const paths = storage.projectPaths(project.id);
    const videoBytes = crypto.randomBytes(354321);
    const videoFile = path.join(paths.exports, `${project.id}-export-job1.mp4`);
    fs.mkdirSync(paths.exports, { recursive: true });
    fs.writeFileSync(videoFile, videoBytes);
    storage.getState().jobs.unshift({ id: 'job1', projectId: project.id, kind: 'export', status: 'completed', outputName: path.basename(videoFile), outputPath: videoFile, outputMeta: { duration: 24.5, width: 1080, height: 1920, fps: 30, sizeBytes: videoBytes.length }, completedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    storage.saveStateSync();
    const send = async (input, { expectState } = {}) => {
      const made = await publishing.prepare({ jobId: 'job1', projectId: project.id, title: 'Três atalhos', description: 'Três atalhos para editar mais rápido.', tags: ['edição', 'atalhos'], ...input }, HUMAN);
      await publishing.approve(made.publication.id, { fingerprint: made.publication.fingerprint }, HUMAN);
      await publishing.idle();
      const pub = publishing.getPublication(made.publication.id, { full: true });
      if (expectState) assert.equal(pub.state, expectState, JSON.stringify(pub.error || pub.validation));
      return pub;
    };

    await check('redes: as três com API; sem conta continua o envio manual', async () => {
      const o = publishing.overview();
      assert.deepEqual(o.networks.map(n => [n.id, n.mode]), [['youtube', 'api'], ['instagram', 'api'], ['tiktok', 'api']]);
      const tt = o.networks.find(n => n.id === 'tiktok');
      assert.deepEqual(tt.privacyOptions, ['draft', 'private', 'friends', 'followers', 'public']);
      assert.equal(tt.shortForm, true); assert.equal(tt.thumbnails, false);
      const manual = await publishing.prepare({ provider: 'instagram', jobId: 'job1', description: 'Legenda', tags: ['a'] }, HUMAN);
      assert.equal(manual.publication.mode, 'assisted');
      assert.match(manual.publication.assisted.texts[0].value, /#a/);
      publishing.remove(manual.publication.id, HUMAN);
    });

    await check('TikTok: credenciais (chave e segredo), endereço de retorno fixo e PKCE em hexadecimal', async () => {
      await rejectsCode(publishing.saveClient('tiktok', { clientId: 'tem espaço' }, HUMAN), 'CLIENT_INVALID');
      await rejectsCode(publishing.saveClient('tiktok', { clientId: 'ttkey12345' }, AGENT), 'HUMAN_APPROVAL_REQUIRED');
      await publishing.saveClient('tiktok', { clientId: 'ttkey12345' }, HUMAN);
      await rejectsCode(publishing.startConnect('tiktok', {}, HUMAN), 'CLIENT_INVALID'); // sem o segredo
      await publishing.saveClient('tiktok', { clientId: 'ttkey12345', clientSecret: 'tt-secret-xyz' }, HUMAN);
      const started = await publishing.startConnect('tiktok', {}, HUMAN);
      const q = new URL(started.authUrl).searchParams;
      assert.equal(q.get('client_key'), 'ttkey12345');
      assert.equal(q.get('redirect_uri'), 'http://127.0.0.1:47811/callback/');
      assert.match(q.get('code_challenge'), /^[0-9a-f]{64}$/);
      assert.equal(q.get('scope'), 'user.info.basic,video.upload,video.publish');
      // a raiz não é o retorno: só o caminho cadastrado
      assert.equal((await fetch('http://127.0.0.1:47811/')).status, 404);
      const back = await browserConsent(started.authUrl);
      assert.equal(back.status, 200, back.html);
      const st = publishing.connectStatus(started.connectId, HUMAN);
      assert.equal(st.status, 'done', JSON.stringify(st.error));
      assert.equal(st.account.title, 'Cauã Edita'); assert.equal(st.account.handle, '@caua.edita');
      assert.equal(st.account.url, 'https://www.tiktok.com/@caua.edita');
      assert.ok(st.account.hasAvatar);
      assert.deepEqual(st.account.capabilities, { upload: true, draft: true, direct: true, read: true, manage: false, analytics: false });
    });

    const ttAccount = () => publishing.listAccounts().accounts.find(a => a.provider === 'tiktok');
    await check('TikTok: rascunho na caixa de entrada em blocos; fica pronto para postar e vira publicado quando a pessoa posta', async () => {
      net.tt.failChunkOnce = true;
      const pub = await send({ provider: 'tiktok' }, { expectState: 'ready' });
      const up = [...net.tt.uploads.values()].pop();
      assert.equal(up.inbox, true);
      assert.ok(up.bytes.equals(videoBytes), 'o arquivo chegou inteiro e na ordem');
      assert.equal(up.info.total_chunk_count, 3); assert.equal(up.info.chunk_size, 100000);
      assert.deepEqual(up.got, [100000, 100000, 154321], 'o último bloco leva o resto');
      assert.equal(pub.remote.id, [...net.tt.uploads.keys()].pop());
      assert.equal(pub.metadata.privacy, 'draft');
      // a pessoa posta pelo app: a consulta percebe
      up.postedByUser = true;
      await publishing.refresh({ id: pub.id, force: true }, HUMAN);
      const after = publishing.getPublication(pub.id, { full: true });
      assert.equal(after.state, 'published');
      assert.equal(after.remote.url, 'https://www.tiktok.com/@caua.edita/video/7000000000000000001');
    });

    await check('TikTok: postar direto respeita o que a conta aceita (app não auditado = só privado); "Já postei" no rascunho', async () => {
      const err = await send({ provider: 'tiktok', privacy: 'public' }, { expectState: 'failed' });
      assert.equal(err.error.code, 'PRIVACY_NOT_ALLOWED');
      assert.match(err.error.message, /privado/);
      const priv = await send({ provider: 'tiktok', privacy: 'private', syntheticMedia: true }, { expectState: 'published' });
      const up = [...net.tt.uploads.values()].pop();
      assert.equal(up.post.privacy_level, 'SELF_ONLY'); assert.equal(up.post.is_aigc, true);
      assert.match(up.post.title, /^Três atalhos para editar mais rápido\.\n\n#edição #atalhos$/);
      assert.equal(priv.remote.url, 'https://www.tiktok.com/@caua.edita/video/7000000000000000002');
      net.tt.privacyOptions = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'];
      const pub = await send({ provider: 'tiktok', privacy: 'public' }, { expectState: 'published' });
      assert.equal([...net.tt.uploads.values()].pop().post.privacy_level, 'PUBLIC_TO_EVERYONE');
      assert.equal(pub.remote.privacy, 'public');
      // rascunho que a pessoa postou: marca daqui, com o link
      const draft = await send({ provider: 'tiktok' }, { expectState: 'ready' });
      const marked = publishing.markPublished(draft.id, { url: 'https://www.tiktok.com/@caua.edita/video/1' }, HUMAN);
      assert.equal(marked.publication.state, 'published'); assert.equal(marked.publication.remote.url, 'https://www.tiktok.com/@caua.edita/video/1');
    });

    await check('TikTok: envio em processamento aguarda confirmação, inclusive quando salvo pela versão anterior', async () => {
      const card = organizer.addCard({ title: 'Vídeo em processamento', projectId: project.id }).card;
      const cardDone = () => organizer.getBoard().columns.some(col => col.done && col.cards.some(c => c.id === card.id));
      net.tt.initialStatus = 'PROCESSING_UPLOAD';
      const pending = await send({ provider: 'tiktok', privacy: 'private', cardId: card.id }, { expectState: 'processing' });
      net.tt.initialStatus = null;
      const id = pending.id, providerUpload = net.tt.uploads.get(pending.remote.id);
      assert.equal(pending.stateLabel, 'Em processamento');
      assert.equal(pending.remote.processing, 'processing');
      assert.equal(pending.remote.url, null);
      assert.equal(cardDone(), false);
      assert.ok(!publishing.listPublications({ state: 'published' }).publications.some(pub => pub.id === id));
      await rejectsCode(publishing.approve(id, { fingerprint: pending.fingerprint }, HUMAN), 'INVALID_STATE');
      await rejectsCode(publishing.cancel(id, {}, HUMAN), 'REMOTE_CONFIRMATION_PENDING');

      const stateFile = path.join(tmp, 'publishing', 'state.json');
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const legacy = saved.publications.find(pub => pub.id === id);
      legacy.state = 'published';
      legacy.publishedAt = new Date().toISOString();
      fs.writeFileSync(stateFile, JSON.stringify(saved));
      assert.equal(publishing.recoverInterrupted().recovered, 0);
      assert.equal(publishing.getPublication(id).state, 'processing');
      assert.equal((await publishing.refresh({ id }, HUMAN)).publication.state, 'processing');
      assert.equal(cardDone(), false);

      providerUpload.status = null;
      await publishing.refresh({ force: true }, HUMAN);
      const confirmed = publishing.getPublication(id);
      assert.equal(confirmed.state, 'published');
      assert.equal(confirmed.remote.processing, 'succeeded');
      assert.equal(confirmed.remote.url, 'https://www.tiktok.com/@caua.edita/video/7000000000000000002');
      assert.ok(confirmed.when);
      assert.equal(cardDone(), true);
    });

    await check('TikTok: rascunho só fica pronto quando a caixa de entrada confirma; falha posterior fica visível', async () => {
      net.tt.initialStatus = 'PROCESSING_DOWNLOAD';
      const draft = await send({ provider: 'tiktok' }, { expectState: 'processing' });
      const direct = await send({ provider: 'tiktok', privacy: 'private' }, { expectState: 'processing' });
      net.tt.initialStatus = null;

      net.tt.uploads.get(draft.remote.id).status = 'SEND_TO_USER_INBOX';
      const inbox = (await publishing.refresh({ id: draft.id }, HUMAN)).publication;
      assert.equal(inbox.state, 'ready');
      assert.equal(inbox.remote.inbox, true);
      assert.equal(inbox.when, null);

      net.tt.uploads.get(direct.remote.id).status = 'FAILED';
      const rejected = (await publishing.refresh({ id: direct.id }, HUMAN)).publication;
      assert.equal(rejected.state, 'failed');
      assert.equal(rejected.error.code, 'REMOTE_REJECTED');
      assert.equal(rejected.remote.id, direct.remote.id);
    });

    await check('TikTok: sem agendamento pela API, a checagem barra antes de enviar', async () => {
      const at = new Date(Date.now() + 3 * 86400000).toISOString();
      const made = await publishing.prepare({ provider: 'tiktok', jobId: 'job1', projectId: project.id, title: 'x', publishAt: at }, HUMAN);
      assert.ok(made.publication.validation.errors.some(e => e.code === 'NO_NATIVE_SCHEDULING'));
      await assert.rejects(publishing.approve(made.publication.id, { fingerprint: made.publication.fingerprint }, HUMAN));
      publishing.remove(made.publication.id, HUMAN);
    });

    await check('TikTok: desconectar revoga com as credenciais do app e apaga os tokens', async () => {
      const acc = ttAccount();
      const r = await publishing.disconnect(acc.id, HUMAN);
      assert.equal(r.revoked, true);
      assert.equal(net.tt.revoked.length, 1);
      assert.equal(await vault.get(`account-${acc.id}`), null);
    });

    await check('Instagram: ID do app numérico, segredo obrigatório, código curto vira token de 60 dias; conta pessoal recusada', async () => {
      await rejectsCode(publishing.saveClient('instagram', { clientId: 'abc' }, HUMAN), 'CLIENT_INVALID');
      await publishing.saveClient('instagram', { clientId: '1234567890123', clientSecret: 'ig-secret-abc' }, HUMAN);
      net.ig.accountType = 'PERSONAL';
      let started = await publishing.startConnect('instagram', {}, HUMAN);
      await browserConsent(started.authUrl);
      assert.equal(publishing.connectStatus(started.connectId, HUMAN).error.code, 'NOT_PROFESSIONAL');
      net.ig.accountType = 'MEDIA_CREATOR';
      started = await publishing.startConnect('instagram', {}, HUMAN);
      const q = new URL(started.authUrl).searchParams;
      assert.equal(q.get('redirect_uri'), 'http://127.0.0.1:47812/callback/');
      assert.equal(q.get('scope'), 'instagram_business_basic,instagram_business_content_publish');
      assert.equal(q.get('code_challenge'), null, 'sem PKCE no login do Instagram');
      await browserConsent(started.authUrl);
      const st = publishing.connectStatus(started.connectId, HUMAN);
      assert.equal(st.status, 'done', JSON.stringify(st.error));
      assert.equal(st.account.handle, '@caua.edita'); assert.equal(st.account.url, 'https://www.instagram.com/caua.edita/');
      const secret = await vault.get(`account-${st.account.id}`);
      assert.match(secret.accessToken, /^IGlong-/); assert.equal(secret.refreshToken, secret.accessToken);
      assert.ok(secret.expiresAt - Date.now() > 50 * 86400000);
    });

    await check('Instagram: Reel em contêiner retomável, queda no meio continua do ponto confirmado, publica uma vez, link e números', async () => {
      net.ig.dropUploadOnce = true;
      const pub = await send({ provider: 'instagram' }, { expectState: 'published' });
      const c = [...net.ig.containers.values()].pop();
      assert.equal(c.bytes, videoBytes.length);
      assert.equal(net.ig.uploads.length, 2); assert.equal(net.ig.uploads[1].offset, Math.floor(videoBytes.length / 2), 'retomou do meio');
      assert.equal(net.ig.publishes, 1);
      assert.match(c.caption, /^Três atalhos para editar mais rápido\.\n\n#edição #atalhos$/);
      assert.match(pub.remote.url, /^https:\/\/www\.instagram\.com\/reel\/ABC/);
      assert.equal(pub.remote.stats.likes, 42);
      net.ig.media.delete(pub.remote.id);
      await publishing.refresh({ id: pub.id, force: true }, HUMAN);
      assert.equal(publishing.getPublication(pub.id).state, 'failed', 'apagado no Instagram');
    });

    await check('Instagram: o token longo renova sozinho quando faltam menos de 7 dias', async () => {
      const acc = publishing.listAccounts().accounts.find(a => a.provider === 'instagram');
      const secret = await vault.get(`account-${acc.id}`);
      await vault.put(`account-${acc.id}`, { ...secret, expiresAt: Date.now() + 3 * 86400000 });
      const before = net.ig.refreshes;
      await send({ provider: 'instagram', description: 'Outro reel', tags: [] }, { expectState: 'published' });
      assert.equal(net.ig.refreshes, before + 1);
      assert.notEqual((await vault.get(`account-${acc.id}`)).accessToken, secret.accessToken);
    });

    await check('Instagram: desconectar apaga os tokens e diz onde tirar o acesso (não há revogação pela API)', async () => {
      const acc = publishing.listAccounts().accounts.find(a => a.provider === 'instagram');
      const r = await publishing.disconnect(acc.id, HUMAN);
      assert.equal(r.revoked, false); assert.match(r.warning, /Apps e sites/);
    });

    await check('nenhum token apareceu no estado salvo nem nas visões', async () => {
      const state = fs.readFileSync(path.join(publishing.ROOT_DIR, 'state.json'), 'utf8');
      const views = JSON.stringify([publishing.overview(), publishing.listPublications({ limit: 50 })]);
      for (const s of net.secrets) { assert.ok(!state.includes(s), `token no estado: ${s.slice(0, 8)}`); assert.ok(!views.includes(s), `token na visão: ${s.slice(0, 8)}`); }
    });
  } finally {
    await net.stop();
    try { require(path.join(ROOT, 'src/core/publishing/publishing')).stopBackground?.(); } catch {}
  }
  console.log(`verify-publishing-social: ${passed} verificações ok`);
  fs.rmSync(tmp, { recursive: true, force: true });
  end(0);
})().catch(err => { console.error('verify-publishing-social FALHOU:', err); end(1); });

// Sai deixando o laço esvaziar: depois de fetch, process.exit no Windows às vezes derruba o Node (libuv async.c,
// UV_HANDLE_CLOSING; ver verify-startup). A trava só age se algo deixar o laço vivo.
function end(code) { process.exitCode = code; setTimeout(() => process.exit(code), 5000).unref(); }
