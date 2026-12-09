'use strict';

/**
 * Publicação: contas das redes sociais e o caminho de um vídeo exportado até a rede.
 *
 *   rascunho → aguardando aprovação → (aprovação do usuário) → enviando → agendada | publicada
 *                                                           └→ pronta para postar (modo assistido, sem conta conectada)
 *
 * Três regras valem para tudo aqui:
 *
 * 1. Só uma pessoa aprova. Toda função recebe um `actor` ({ kind: 'human' | 'agent', name }). O servidor MCP sempre
 *    passa 'agent'; só a interface local passa 'human'. Conectar conta, aprovar, reagendar um vídeo já enviado e apagar
 *    exigem 'human'. O agente prepara e propõe; o que ele cria ou altera volta para "aguardando aprovação". A aprovação
 *    vale para um retrato exato (fingerprint) de conta + arquivo + metadados: se algo mudou depois, é recusada.
 *
 * 2. Segredo não mora aqui. Este arquivo de estado (publishing/state.json) guarda nomes de canal, textos e datas.
 *    Tokens, chave do cliente OAuth e a sessão de upload ficam só no cofre (publishing-vault.js) e nunca entram em
 *    visão, resposta ou registro.
 *
 * 3. Cada rede é um provedor com a mesma forma (ver PROVIDERS). Com API: oauth, describeAccount, validate, send, check,
 *    setSchedule. Assistido: validate e texts. Acrescentar uma rede é registrar mais um provedor.
 *
 * Como no quadro, a interface e o MCP usam estas mesmas operações; toda escrita relê o disco antes (o MCP stdio é outro
 * processo) e aumenta `revision`. O envio em si roda no processo do servidor local, que é onde a aprovação acontece.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { STORAGE_ROOT, storage, atomicWriteJsonSync, atomicWriteFileSync, uid, safeId, isSubPath, getDesktopSettings } = require('../storage');
const vault = require('./publishing-vault');
const youtube = require('./publishing-youtube');
const instagram = require('./publishing-instagram');
const tiktok = require('./publishing-tiktok');

const { PublishError, redact } = youtube;

const ROOT_DIR = path.join(STORAGE_ROOT, 'publishing');
const STATE_FILE = path.join(ROOT_DIR, 'state.json');
const AVATAR_DIR = path.join(ROOT_DIR, 'avatars');
/** Retrato das legendas de cada publicação: o texto exato que o usuário aprovou é o que vai para a rede. */
const CAPTION_DIR = path.join(ROOT_DIR, 'captions');

/** Redes conhecidas, na ordem em que aparecem. Todas com API (app do próprio usuário); sem conta, o envio é manual. */
const PROVIDERS = new Map([youtube, instagram, tiktok].map(p => [p.id, p]));

const STATES = ['draft', 'awaiting_approval', 'ready', 'uploading', 'processing', 'scheduled', 'published', 'failed', 'canceled'];
const STATE_LABEL = { draft: 'Rascunho', awaiting_approval: 'Aguardando aprovação', ready: 'Pronta para postar', uploading: 'Enviando', processing: 'Em processamento', scheduled: 'Agendada', published: 'Publicada', failed: 'Falhou', canceled: 'Cancelada' };
/** Estados em que ainda dá para mudar os dados (nada foi para a rede). */
const EDITABLE = ['draft', 'awaiting_approval', 'ready', 'failed', 'canceled'];
const LIMITS = { title: 300, description: 20000, tags: 100, tag: 100, publications: 2000, history: 40, footer: 2000, playlists: 10, captionBytes: 5 * 1024 * 1024 };
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const IMAGE_EXT_RE = /\.(jpe?g|png)$/i;
const CONNECT_TIMEOUT_MS = 10 * 60 * 1000;
const PLAYLIST_TTL_MS = 10 * 60 * 1000;
/** Preferências da área (valem para todas as contas). */
const DEFAULT_SETTINGS = Object.freeze({ followCard: true, notify: true });

const iso = () => new Date().toISOString();
const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new PublishError(code, message, { status }), extra); };
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const b64url = buffer => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const HUMAN = Object.freeze({ kind: 'human', name: 'web-ui' });
const isHuman = actor => actor?.kind === 'human';
const actorName = actor => String(actor?.name || (isHuman(actor) ? 'web-ui' : 'agente')).slice(0, 80);
function requireHuman(actor, what) {
  if (!isHuman(actor)) fail('HUMAN_APPROVAL_REQUIRED', `${what} só pode ser feito pelo usuário, na página Publicação do Phanes. Deixe a proposta pronta e peça que ele confira e aprove lá.`, 403);
}

/* ══════════════ Estado em disco ══════════════ */

const emptyState = () => ({ schemaVersion: 1, revision: 0, updatedAt: iso(), lastChange: null, settings: { ...DEFAULT_SETTINGS }, clients: {}, accounts: [], publications: [] });
function sanitizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  s.schemaVersion = 1;
  s.revision = Number(s.revision) || 0;
  s.settings = Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(k => [k, typeof s.settings?.[k] === 'boolean' ? s.settings[k] : DEFAULT_SETTINGS[k]]));
  s.clients = s.clients && typeof s.clients === 'object' ? s.clients : {};
  s.accounts = (Array.isArray(s.accounts) ? s.accounts : []).filter(a => a && typeof a.id === 'string' && PROVIDERS.has(a.provider));
  s.publications = (Array.isArray(s.publications) ? s.publications : []).filter(p => p && typeof p.id === 'string' && PROVIDERS.has(p.provider) && STATES.includes(p.state));
  for (const p of s.publications) {
    p.metadata = p.metadata && typeof p.metadata === 'object' ? p.metadata : {};
    p.metadata.tags = Array.isArray(p.metadata.tags) ? p.metadata.tags.filter(t => typeof t === 'string') : [];
    p.metadata.playlistIds = Array.isArray(p.metadata.playlistIds) ? p.metadata.playlistIds.filter(t => typeof t === 'string') : [];
    p.metadata.captions = p.metadata.captions && typeof p.metadata.captions === 'object' ? p.metadata.captions : null;
    p.source = p.source && typeof p.source === 'object' ? p.source : {};
    p.approval = p.approval && typeof p.approval === 'object' ? p.approval : { status: 'none' };
    p.history = Array.isArray(p.history) ? p.history : [];
    if (p.variants && (typeof p.variants !== 'object' || !Array.isArray(p.variants.list) || !p.variants.list.length)) delete p.variants;
    // O TikTok podia gravar como concluído um envio que ainda aguardava resposta da rede.
    if (p.provider === 'tiktok' && p.mode === 'api' && p.remote?.id && p.remote.processing === 'processing' && !p.remote.posted && (p.state === 'published' || p.state === 'ready')) {
      p.state = 'processing';
      p.publishedAt = null;
      p.remote.url = null;
      p.warnings = p.warnings?.filter(w => w.code !== 'TIKTOK_PROCESSING' && w.code !== 'TIKTOK_DRAFT');
    }
  }
  return s;
}
function readState() {
  let raw;
  try { raw = fs.readFileSync(STATE_FILE, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return emptyState(); throw err; }
  try { return sanitizeState(JSON.parse(raw)); }
  catch {
    // ilegível: guarda uma cópia ao lado e recomeça, em vez de sobrescrever em silêncio
    try { fs.copyFileSync(STATE_FILE, path.join(ROOT_DIR, `state.corrompido-${Date.now()}.json`)); } catch {}
    return emptyState();
  }
}
/**
 * Relê, aplica e grava. `fn(state)` devolve { summary, ...resultado }; `quiet` não troca o "última mudança" (progresso de
 * envio, consulta sem novidade). `fn` pode decidir na hora devolvendo { quiet: true | false }.
 */
function mutate(by, fn, { quiet = false } = {}) {
  fs.mkdirSync(ROOT_DIR, { recursive: true });
  const state = readState();
  const { quiet: own, ...result } = fn(state) || {};
  const silent = typeof own === 'boolean' ? own : quiet;
  state.revision += 1;
  state.updatedAt = iso();
  if (!silent) state.lastChange = { by: by || 'local', summary: result.summary || '', at: state.updatedAt };
  atomicWriteJsonSync(STATE_FILE, state, { backup: !silent });
  return { ...result, revision: state.revision };
}
const findPub = (state, id) => state.publications.find(p => p.id === id) || fail('PUBLICATION_NOT_FOUND', `Publicação não encontrada: ${String(id).slice(0, 60)}. Use action=list para ver as que existem.`, 404);
const findAccount = (state, id) => state.accounts.find(a => a.id === id) || null;
function note(pub, actor, event, detail) {
  pub.history.push({ at: iso(), by: actorName(actor), event, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) });
  if (pub.history.length > LIMITS.history) pub.history.splice(0, pub.history.length - LIMITS.history);
  pub.updatedAt = iso();
}

function provider(id) {
  return PROVIDERS.get(String(id || '')) || fail('PROVIDER_UNKNOWN', `Rede desconhecida: "${String(id).slice(0, 40)}". Redes: ${[...PROVIDERS.keys()].join(', ')}.`);
}
function apiProvider(id) {
  const p = provider(id);
  if (p.mode !== 'api') fail('PROVIDER_ASSISTED', `${p.label} funciona em modo assistido: o programa prepara o texto e você posta pela página da rede. Não há conta para conectar.`);
  return p;
}

/* ══════════════ Cliente OAuth do usuário ══════════════ */

/** Guarda o Client ID (e a chave, se houver) do projeto do próprio usuário. A chave vai para o cofre. */
async function saveClient(providerId, { clientId, clientSecret } = {}, actor) {
  requireHuman(actor, 'Informar o cliente OAuth');
  const p = apiProvider(providerId);
  const id = p.oauth.validateClient({ clientId });
  const secret = typeof clientSecret === 'string' ? clientSecret.trim() : '';
  if (secret.length > 200) fail('CLIENT_INVALID', 'A chave do cliente é longa demais.');
  if (secret) await vault.put(`client-${p.id}`, { clientSecret: secret });
  else if (clientSecret === '' || clientSecret === null) vault.remove(`client-${p.id}`);
  const hasSecret = Boolean((await vault.get(`client-${p.id}`))?.clientSecret);
  return mutate(actorName(actor), state => {
    state.clients[p.id] = { clientId: id, hasSecret, savedAt: iso() };
    return { summary: `Cliente OAuth do ${p.label} salvo`, client: clientView(state, p) };
  });
}
async function removeClient(providerId, actor) {
  requireHuman(actor, 'Remover o cliente OAuth');
  const p = apiProvider(providerId);
  // a conta conectada renova o acesso com este cliente: apagar por baixo dela deixaria a conta quebrada sem aviso
  if (readState().accounts.some(a => a.provider === p.id)) fail('CLIENT_IN_USE', `Desconecte a conta do ${p.label} antes de apagar as credenciais do cliente.`, 409);
  vault.remove(`client-${p.id}`);
  return mutate(actorName(actor), state => { delete state.clients[p.id]; return { summary: `Cliente OAuth do ${p.label} removido` }; });
}
const clientView = (state, p) => {
  const c = state.clients[p.id];
  return c?.clientId ? { configured: true, clientId: c.clientId, hasSecret: c.hasSecret === true } : { configured: false };
};

/* ══════════════ Conectar conta (OAuth: navegador do sistema + retorno em 127.0.0.1 + PKCE) ══════════════ */

const connects = new Map(); // id → tentativa em andamento (só neste processo)

function callbackPage(ok, title, text) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phanes</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#0e0e11;color:#ececf1;font:15px/1.5 system-ui,Segoe UI,sans-serif}
main{max-width:420px;padding:32px;text-align:center}i{display:inline-grid;place-items:center;width:44px;height:44px;border-radius:50%;font-style:normal;font-size:22px;margin-bottom:14px;background:${ok ? '#1f3a2a' : '#3a1f22'};color:${ok ? '#7ddc9c' : '#ff8d8d'}}
h1{font-size:18px;font-weight:600;margin:0 0 6px}p{margin:0;color:#a3a3ad}</style></head>
<body><main><i>${ok ? '✓' : '!'}</i><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`;
}

function finishConnect(entry, status, extra = {}) {
  if (entry.status !== 'waiting' && entry.status !== 'working') return;
  entry.status = status;
  Object.assign(entry, extra);
  clearTimeout(entry.timer);
  // o servidor de retorno fecha logo depois de responder; a tentativa fica consultável por mais alguns minutos
  setTimeout(() => { try { entry.server.close(); } catch {} try { entry.server.closeAllConnections?.(); } catch {} }, 300).unref?.();
  setTimeout(() => connects.delete(entry.id), 5 * 60 * 1000).unref?.();
}

async function completeConnect(entry, code) {
  const p = entry.provider;
  const tokens = await p.oauth.exchange({ clientId: entry.clientId, clientSecret: entry.clientSecret, code, verifier: entry.verifier, redirectUri: entry.redirectUri });
  const ctx = { token: async () => tokens.accessToken };
  try {
    if (!p.capabilitiesOf(tokens.scopes).upload) throw new PublishError('PERMISSION_MISSING', 'A permissão de enviar vídeos não foi marcada. Conecte de novo e aceite todas as permissões.', { status: 403 });
    const info = await p.describeAccount(ctx);
    const avatar = info.avatarUrl ? await p.fetchAvatar(info.avatarUrl) : null;
    const prior = readState().accounts.find(a => a.provider === p.id && a.remoteId === info.remoteId);
    const accountId = prior?.id || uid('acc');
    // primeiro o cofre: se ele falhar, não fica uma conta "conectada" sem credencial
    await vault.put(`account-${accountId}`, { ...tokens, clientId: entry.clientId, clientSecret: entry.clientSecret || undefined });
    let avatarFile = null;
    if (avatar) {
      fs.mkdirSync(AVATAR_DIR, { recursive: true });
      avatarFile = `${accountId}.${avatar.type === 'image/png' ? 'png' : avatar.type === 'image/webp' ? 'webp' : 'jpg'}`;
      atomicWriteFileSync(path.join(AVATAR_DIR, avatarFile), avatar.bytes);
    }
    const saved = mutate(actorName(entry.actor), state => {
      let account = state.accounts.find(a => a.id === accountId);
      if (!account) { account = { id: accountId, provider: p.id, connectedAt: iso() }; state.accounts.push(account); }
      Object.assign(account, { remoteId: info.remoteId, title: info.title, handle: info.handle, url: info.url, longUploads: info.longUploads, avatarFile: avatarFile || account.avatarFile || null,
        scopes: tokens.scopes, status: 'connected', problem: null, reconnectedAt: prior ? iso() : undefined, checkedAt: iso() });
      return { summary: `Conta ${p.label} conectada: ${info.title}`, account: accountView(account) };
    });
    return saved.account;
  } catch (err) {
    await p.oauth.revoke(tokens.refreshToken, { ...tokens, clientId: entry.clientId, clientSecret: entry.clientSecret }); // não deu para usar: não deixa uma autorização solta na rede
    throw err;
  }
}

/** Abre a tentativa de conexão e devolve o endereço que o navegador do usuário deve abrir. */
async function startConnect(providerId, { manage = true, analytics: metrics = true } = {}, actor) {
  requireHuman(actor, 'Conectar uma conta');
  const p = apiProvider(providerId);
  const client = readState().clients[p.id];
  if (!client?.clientId) fail('CLIENT_MISSING', `Informe antes o Client ID do seu projeto no ${p.label === 'YouTube' ? 'Google Cloud' : p.label}.`, 409);
  const clientSecret = (await vault.get(`client-${p.id}`))?.clientSecret || '';
  if (p.oauth.requiresSecret && !clientSecret) fail('CLIENT_INVALID', `Informe também ${p.setup?.secretLabel ? `o ${p.setup.secretLabel}` : 'a chave do cliente'}: o ${p.label} exige.`, 400, { field: 'clientSecret' });
  for (const other of connects.values()) if (other.provider === p && other.status === 'waiting') finishConnect(other, 'canceled');
  // porta fixa (TikTok, Instagram): a tentativa anterior ainda pode estar segurando a porta; fecha antes de abrir de novo
  if (p.oauth.redirect?.port) {
    await Promise.all([...connects.values()].filter(o => o.provider === p && o.server?.listening).map(o => new Promise(resolve => {
      o.server.close(() => resolve()); try { o.server.closeAllConnections?.(); } catch {} setTimeout(resolve, 1000).unref?.();
    })));
  }

  const entry = { id: uid('con'), provider: p, actor, clientId: client.clientId, clientSecret, status: 'waiting', state: b64url(crypto.randomBytes(24)), verifier: b64url(crypto.randomBytes(48)) };
  const challenge = p.oauth.challenge ? p.oauth.challenge(entry.verifier) : b64url(crypto.createHash('sha256').update(entry.verifier).digest());
  // Google aceita qualquer porta em 127.0.0.1; TikTok e Meta só o endereço cadastrado no app (porta e caminho fixos)
  const fixed = p.oauth.redirect || null, callbackPath = fixed?.path || '/';
  entry.server = http.createServer((req, res) => {
    const reply = (status, ok, title, text) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }); res.end(callbackPage(ok, title, text)); };
    let url;
    try { url = new URL(req.url, entry.redirectUri); } catch { return reply(400, false, 'Pedido inválido', 'Volte ao Phanes e tente de novo.'); }
    if (req.method !== 'GET' || url.pathname !== callbackPath) { res.writeHead(404); return res.end(); }
    if (entry.status !== 'waiting') return reply(409, false, 'Esta autorização já foi usada', 'Volte ao Phanes.');
    // comparação em tempo constante: o `state` prova que a volta é a resposta do pedido que este programa abriu
    const got = Buffer.from(String(url.searchParams.get('state') || '')), want = Buffer.from(entry.state);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return reply(400, false, 'Autorização não reconhecida', 'Volte ao Phanes e conecte de novo.');
    const denied = url.searchParams.get('error');
    if (denied) {
      const message = denied === 'access_denied' ? 'A autorização foi negada. Em modo Teste, só entram as contas cadastradas como usuário de teste.' : `O ${p.label} recusou a autorização (${redact(denied)}).`;
      finishConnect(entry, 'failed', { error: { code: 'ACCESS_DENIED', message } });
      return reply(200, false, 'Conta não conectada', message);
    }
    const code = url.searchParams.get('code');
    if (!code) return reply(400, false, 'Autorização incompleta', 'Volte ao Phanes e conecte de novo.');
    entry.status = 'working';
    completeConnect(entry, code).then(
      account => { finishConnect(entry, 'done', { account }); reply(200, true, 'Conta conectada', `${account.title} — pode fechar esta aba e voltar ao Phanes.`); },
      err => {
        const message = err instanceof PublishError || err.code === 'VAULT_UNAVAILABLE' ? err.message : 'Não foi possível concluir a conexão.';
        finishConnect(entry, 'failed', { error: { code: err.code || 'CONNECT_FAILED', message } });
        reply(200, false, 'Conta não conectada', message);
      }
    );
  });
  await new Promise((resolve, reject) => { entry.server.once('error', reject); entry.server.listen(fixed?.port || 0, '127.0.0.1', resolve); })
    .catch(() => fail('CONNECT_FAILED', fixed ? `A porta ${fixed.port} deste computador está ocupada por outro programa; feche-o e conecte de novo.` : 'Não foi possível abrir a porta local de retorno da autorização.', 500));
  entry.redirectUri = `http://127.0.0.1:${entry.server.address().port}${fixed ? callbackPath : ''}`;
  entry.expiresAt = new Date(Date.now() + CONNECT_TIMEOUT_MS).toISOString();
  entry.timer = setTimeout(() => finishConnect(entry, 'expired', { error: { code: 'CONNECT_TIMEOUT', message: 'A autorização não foi concluída a tempo. Conecte de novo.' } }), CONNECT_TIMEOUT_MS);
  entry.timer.unref?.();
  entry.server.unref?.();
  connects.set(entry.id, entry);
  const authUrl = p.oauth.authorizeUrl({ clientId: entry.clientId, redirectUri: entry.redirectUri, scopes: p.oauth.scopes({ manage: manage !== false, analytics: metrics !== false }), challenge, state: entry.state });
  return { connectId: entry.id, authUrl, expiresAt: entry.expiresAt };
}
function connectStatus(connectId, actor) {
  requireHuman(actor, 'Acompanhar a conexão');
  const entry = connects.get(String(connectId));
  if (!entry) return { status: 'expired', error: { code: 'CONNECT_TIMEOUT', message: 'A tentativa de conexão não existe mais. Conecte de novo.' } };
  return { status: entry.status === 'working' ? 'waiting' : entry.status, ...(entry.account ? { account: entry.account } : {}), ...(entry.error ? { error: entry.error } : {}) };
}
function cancelConnect(connectId, actor) {
  requireHuman(actor, 'Cancelar a conexão');
  const entry = connects.get(String(connectId));
  if (entry) finishConnect(entry, 'canceled');
  return { ok: true };
}

/** Desconecta: revoga na rede, apaga os tokens e a conta deste computador. */
async function disconnect(accountId, actor) {
  requireHuman(actor, 'Desconectar uma conta');
  const account = findAccount(readState(), accountId) || fail('ACCOUNT_NOT_FOUND', 'Conta não encontrada.', 404);
  const p = provider(account.provider);
  for (const [id, job] of uploads) if (job.accountId === account.id) { job.reason = 'ACCOUNT_REMOVED'; job.controller.abort(); uploads.delete(id); }
  const secret = await vault.get(`account-${account.id}`);
  const revoked = secret?.refreshToken && p.oauth ? await p.oauth.revoke(secret.refreshToken, secret) : false;
  vault.remove(`account-${account.id}`);
  if (account.avatarFile) { try { fs.rmSync(path.join(AVATAR_DIR, path.basename(account.avatarFile)), { force: true }); } catch {} }
  analytics.forgetAccount(account.id);
  const result = mutate(actorName(actor), state => {
    state.accounts = state.accounts.filter(a => a.id !== account.id);
    for (const pub of state.publications) {
      if (pub.accountId !== account.id) continue;
      if (pub.state === 'uploading') { pub.state = 'failed'; pub.error = { code: 'ACCOUNT_REMOVED', message: 'A conta foi desconectada durante o envio.', retryable: false, at: iso() }; note(pub, actor, 'failed', 'conta desconectada'); }
    }
    return { summary: `Conta ${p.label} desconectada: ${account.title}` };
  });
  return { ...result, revoked, ...(revoked ? {} : { warning: p.revokeHint ? `Os tokens foram apagados deste computador. ${p.revokeHint}` : `Os tokens foram apagados deste computador, mas ${p.label === 'YouTube' ? 'o Google' : p.label} não confirmou a revogação. Remova o acesso em myaccount.google.com/permissions.` }) };
}

/* ── token de acesso (renova quando preciso; uma renovação por conta de cada vez) ── */
const refreshing = new Map();
function markExpired(accountId, message) {
  try {
    mutate('sistema', state => {
      const account = findAccount(state, accountId);
      if (account && account.status !== 'expired') { account.status = 'expired'; account.problem = message; }
      return { summary: account ? `Conexão expirada: ${account.title}` : '' };
    });
  } catch { /* o erro original segue para quem chamou */ }
}
async function tokenFor(accountId, { force = false } = {}) {
  const name = `account-${accountId}`;
  const secret = await vault.get(name);
  const expired = () => new PublishError('TOKEN_EXPIRED', 'A conexão com a conta expirou ou foi revogada. Conecte a conta de novo na página Publicação.', { status: 401 });
  if (!secret?.refreshToken) {
    // cofre inexistente neste processo (pasta de dados diferente da do programa): não é a conta que expirou, então o estado não muda
    if (!vault.info().protection) throw new PublishError('VAULT_UNAVAILABLE', 'As credenciais ficam com o Phanes aberto. Consulte ou altere pela página Publicação.', { status: 409 });
    markExpired(accountId, 'As credenciais desta conta não estão mais neste computador. Conecte de novo.');
    throw expired();
  }
  const margin = PROVIDERS.get(findAccount(readState(), accountId)?.provider)?.oauth?.refreshMarginMs || 60000;
  if (!force && secret.accessToken && secret.expiresAt - Date.now() > margin) return secret.accessToken;
  if (!refreshing.has(accountId)) {
    refreshing.set(accountId, (async () => {
      const account = findAccount(readState(), accountId);
      if (!account) throw expired();
      try {
        const next = await provider(account.provider).oauth.refresh({ clientId: secret.clientId, clientSecret: secret.clientSecret, refreshToken: secret.refreshToken });
        await vault.put(name, { ...secret, ...next, scopes: next.scopes.length ? next.scopes : secret.scopes });
        return next.accessToken;
      } catch (err) {
        if (err.code === 'TOKEN_EXPIRED') { vault.remove(name); markExpired(accountId, err.message); }
        throw err;
      }
    })().finally(() => refreshing.delete(accountId)));
  }
  return refreshing.get(accountId);
}

function accountView(account) {
  const p = PROVIDERS.get(account.provider);
  return {
    id: account.id, provider: account.provider, providerLabel: p?.label || account.provider,
    title: account.title, handle: account.handle || null, url: account.url || null,
    status: account.status === 'expired' ? 'expired' : 'connected', ...(account.problem ? { problem: account.problem } : {}),
    capabilities: p?.capabilitiesOf ? p.capabilitiesOf(account.scopes) : {},
    longVideos: account.longUploads === 'allowed' ? true : account.longUploads ? false : null,
    hasAvatar: Boolean(account.avatarFile), connectedAt: account.connectedAt || null,
    defaults: defaultsView(account),
    playlists: (account.playlists?.items || []).map(pl => ({ id: pl.id, title: pl.title, privacy: pl.privacy || null, count: pl.count || 0 })),
    playlistsAt: account.playlists?.fetchedAt || null
  };
}

/* ══════════════ Padrões do canal, playlists e preferências ══════════════ */

/** O que entra sozinho em toda publicação nova desta conta. Sempre a forma completa, com os valores neutros onde nada foi definido. */
function defaultsView(account) {
  const d = account.defaults && typeof account.defaults === 'object' ? account.defaults : {};
  return { descriptionFooter: d.descriptionFooter || '', tags: Array.isArray(d.tags) ? d.tags : [], categoryId: d.categoryId || null, privacy: d.privacy || null, time: d.time || null,
    playlistIds: Array.isArray(d.playlistIds) ? d.playlistIds : [], captions: d.captions === true, captionLanguage: d.captionLanguage || null, notifySubscribers: d.notifySubscribers !== false };
}
const knownPlaylists = account => new Map((account?.playlists?.items || []).map(pl => [pl.id, pl]));
function cleanPlaylistIds(value, account, field = 'playlistIds') {
  if (value === undefined) return undefined;
  if (value === null) return [];
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) fail('INVALID_ARGUMENTS', `${field} deve ser uma lista de ids de playlist`, 400, { field: 'playlists' });
  const ids = [...new Set(value.map(v => v.trim()).filter(Boolean))];
  if (ids.length > LIMITS.playlists) fail('INVALID_ARGUMENTS', `${field} aceita até ${LIMITS.playlists} playlists`, 400, { field: 'playlists' });
  if (ids.length && !account) fail('INVALID_ARGUMENTS', 'Playlists só valem para envio com conta conectada.', 400, { field: 'playlists' });
  const known = knownPlaylists(account);
  for (const id of ids) {
    if (!/^[\w-]{6,64}$/.test(id)) fail('INVALID_ARGUMENTS', `Id de playlist inválido: ${id.slice(0, 40)}`, 400, { field: 'playlists' });
    // com a lista do canal em mãos, só entra o que existe nela
    if (known.size && !known.has(id)) fail('PLAYLIST_NOT_FOUND', `Playlist desconhecida neste canal: ${id}. Use action=playlists para ver as que existem.`, 404, { field: 'playlists' });
  }
  return ids;
}
function cleanLanguage(value, p, field = 'captionLanguage') {
  if (value === undefined || value === null || value === '') return null;
  const code = String(value).trim();
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(code)) fail('INVALID_ARGUMENTS', `${field} deve ser um código de idioma como pt-BR ou en.`, 400, { field: 'captions' });
  const known = (p.captionLanguages || []).find(([id]) => id.toLowerCase() === code.toLowerCase());
  return known ? known[0] : code;
}

/** Define os padrões de uma conta. Só o usuário: é a configuração do canal dele. */
function setAccountDefaults(accountId, input = {}, actor) {
  requireHuman(actor, 'Definir os padrões do canal');
  return mutate(actorName(actor), state => {
    const account = findAccount(state, String(accountId)) || fail('ACCOUNT_NOT_FOUND', 'Conta não encontrada.', 404);
    const p = provider(account.provider), d = { ...defaultsView(account) };
    if (input.descriptionFooter !== undefined) d.descriptionFooter = cleanText(input.descriptionFooter, 'descriptionFooter', LIMITS.footer, { multiline: true });
    if (input.tags !== undefined) d.tags = cleanTags(input.tags);
    if (input.categoryId !== undefined) {
      const id = input.categoryId === null || input.categoryId === '' ? null : String(input.categoryId);
      if (id && !(p.categories || []).some(([cid]) => cid === id)) fail('INVALID_ARGUMENTS', 'Categoria desconhecida.', 400, { field: 'categoryId' });
      d.categoryId = id;
    }
    if (input.privacy !== undefined) {
      if (input.privacy !== null && input.privacy !== '' && !p.privacyOptions.includes(input.privacy)) fail('INVALID_ARGUMENTS', `privacy deve ser: ${p.privacyOptions.join(', ')}.`, 400, { field: 'privacy' });
      d.privacy = input.privacy || null;
    }
    if (input.time !== undefined) {
      if (input.time !== null && input.time !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.time))) fail('INVALID_ARGUMENTS', 'time deve ser um horário como 18:00.', 400, { field: 'time' });
      d.time = input.time || null;
    }
    if (input.playlistIds !== undefined) d.playlistIds = cleanPlaylistIds(input.playlistIds, account);
    if (input.captions !== undefined) d.captions = input.captions === true;
    if (input.captionLanguage !== undefined) d.captionLanguage = cleanLanguage(input.captionLanguage, p);
    if (input.notifySubscribers !== undefined) d.notifySubscribers = input.notifySubscribers !== false;
    account.defaults = d;
    return { summary: `Padrões do canal atualizados: ${account.title}`, account: accountView(account) };
  });
}

/**
 * Playlists do canal. A lista fica guardada com a conta (nomes, sem credencial) e é renovada de tempos em tempos.
 * Sem cofre neste processo (MCP por stdio) ou sem rede, sai a última lista guardada.
 */
async function listPlaylists(accountId, { refresh: force = false } = {}) {
  const state = readState();
  const capable = state.accounts.filter(a => typeof provider(a.provider).listPlaylists === 'function');
  const account = accountId ? (findAccount(state, String(accountId)) || fail('ACCOUNT_NOT_FOUND', 'Conta não encontrada. Use action=accounts.', 404))
    : capable.length === 1 ? capable[0] : fail(capable.length ? 'ACCOUNT_AMBIGUOUS' : 'ACCOUNT_REQUIRED', capable.length ? `Informe accountId: ${capable.map(a => `${a.id} (${a.title})`).join(', ')}.` : 'Nenhuma conta conectada.', 409);
  const p = provider(account.provider);
  if (typeof p.listPlaylists !== 'function') fail('PROVIDER_ASSISTED', `${p.label} não tem playlists por aqui.`, 409);
  const view = (acc, extra = {}) => ({ accountId: acc.id, playlists: accountView(acc).playlists, fetchedAt: acc.playlists?.fetchedAt || null, canAdd: p.capabilitiesOf(acc.scopes).manage === true, ...extra });
  const fresh = account.playlists?.fetchedAt && Date.now() - Date.parse(account.playlists.fetchedAt) < PLAYLIST_TTL_MS;
  if (fresh && !force) return view(account);
  try {
    const items = await p.listPlaylists({ token: opts => tokenFor(account.id, opts) });
    let saved = account;
    mutate('sistema', st => { const cur = findAccount(st, account.id); if (cur) { cur.playlists = { items, fetchedAt: iso() }; saved = cur; } return {}; }, { quiet: true });
    return view(saved);
  } catch (err) {
    if (account.playlists?.items && (err.code === 'VAULT_UNAVAILABLE' || err.code === 'NETWORK' || err.retryable === true)) return view(account, { stale: true });
    throw err;
  }
}

function setSettings(input = {}, actor) {
  requireHuman(actor, 'Mudar as preferências de publicação');
  return mutate(actorName(actor), state => {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (input[key] === undefined) continue;
      if (typeof input[key] !== 'boolean') fail('INVALID_ARGUMENTS', `${key} deve ser true ou false`);
      state.settings[key] = input[key];
    }
    return { summary: 'Preferências de publicação atualizadas', settings: { ...state.settings } };
  });
}
function avatarFile(accountId) {
  const account = findAccount(readState(), accountId);
  if (!account?.avatarFile) return null;
  const file = path.join(AVATAR_DIR, path.basename(account.avatarFile));
  return fs.existsSync(file) ? file : null;
}

/* ══════════════ Origem: o vídeo exportado ══════════════ */

function jobFile(job) {
  if (!job || (!job.outputPath && !job.outputName)) return null;
  let paths; try { paths = storage.projectPaths(job.projectId); } catch { return null; }
  let exportsDir = null; try { exportsDir = getDesktopSettings().exportsDir || null; } catch {}
  return [job.outputPath, job.outputName && path.join(paths.exports, job.outputName), job.outputName && path.join(paths.legacyOutputs, job.outputName), job.outputName && exportsDir && path.join(exportsDir, job.outputName)]
    .filter(Boolean).find(file => { try { return fs.statSync(file).isFile(); } catch { return false; } }) || null;
}
const exportJobs = projectId => {
  const { renderService } = require('../export/render-service');
  // só vídeo vai para as redes: GIF, áudio e quadro exportados ficam de fora
  return renderService.listJobs(projectId || null).filter(j => j.kind === 'export' && ['completed', 'done'].includes(j.status)
    && require('../export/export-formats').formatInfo(j.format).kind === 'video');
};
/** Exportações prontas que podem ser publicadas (as mais novas primeiro). */
function listSources({ projectId, limit = 30 } = {}) {
  const pid = projectId ? safeId(projectId) : null;
  if (projectId && !storage.getProject(pid)) fail('PROJECT_NOT_FOUND', `Projeto não encontrado: ${String(projectId).slice(0, 60)}. Use project_list para ver os ids.`, 404);
  const titles = new Map();
  const title = id => { if (!titles.has(id)) titles.set(id, storage.getProject(id)?.title || id); return titles.get(id); };
  const out = [];
  for (const job of exportJobs(pid)) {
    const file = jobFile(job);
    if (!file) continue;
    let stat; try { stat = fs.statSync(file); } catch { continue; }
    const meta = job.outputMeta || {};
    out.push({ jobId: job.id, projectId: job.projectId, projectTitle: title(job.projectId), fileName: path.basename(file), bytes: stat.size,
      sequence: job.sequence || 'main', revision: job.revision || null, durationSeconds: Number(meta.duration) || null, width: meta.width || job.width || null, height: meta.height || job.height || null, fps: meta.fps || job.fps || null, completedAt: job.completedAt || job.updatedAt || null });
    if (out.length >= Math.max(1, Math.min(100, Number(limit) || 30))) break;
  }
  return { sources: out, ...(out.length ? {} : { hint: 'Nenhuma exportação pronta. Exporte o vídeo (render_export) antes de preparar a publicação.' }) };
}

function videoStat(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { fail('FILE_MISSING', 'O arquivo do vídeo não existe mais. Exporte de novo ou escolha outro.', 404, { field: 'source' }); }
  if (!stat.isFile() || !stat.size) fail('FILE_MISSING', 'O arquivo do vídeo está vazio ou não é um arquivo.', 400, { field: 'source' });
  return stat;
}

async function videoIdentity(file, { signal } = {}) {
  const stat = videoStat(file);
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) digest.update(chunk);
  const after = videoStat(file);
  if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs || stat.ino !== after.ino) {
    fail('STALE_APPROVAL', 'O arquivo mudou durante a leitura. Confira a exportação e tente novamente.', 409, { field: 'source' });
  }
  return { bytes: stat.size, mtimeMs: Math.round(stat.mtimeMs), sha256: digest.digest('hex') };
}

async function describeFile(file, known = {}) {
  const identity = await videoIdentity(file);
  let info = known;
  if (!Number(info.durationSeconds) || !info.width) {
    try { const probed = await require('../media/media-service').mediaService.probeFile(file); info = { durationSeconds: probed.duration || known.durationSeconds || null, width: probed.width || known.width || null, height: probed.height || known.height || null, fps: probed.fps || known.fps || null }; } catch {}
  }
  return { file, fileName: path.basename(file), ...identity, durationSeconds: Number(info.durationSeconds) || null, width: info.width || null, height: info.height || null, fps: info.fps || null };
}
/**
 * De onde vem o vídeo. O agente só pode apontar para uma exportação do próprio programa (jobId, ou um arquivo da pasta
 * de exportações do projeto); escolher um arquivo qualquer do computador é só do usuário.
 */
async function resolveSource(input, actor) {
  if (input.jobId) {
    const { renderService } = require('../export/render-service');
    const job = renderService.getJob(String(input.jobId));
    if (!job) fail('SOURCE_NOT_FOUND', `Exportação não encontrada: ${String(input.jobId).slice(0, 60)}. Use action=sources.`, 404);
    if (job.kind !== 'export') fail('SOURCE_NOT_ALLOWED', 'Só uma exportação final pode ser publicada (render_export). Prévias não.');
    if (!['completed', 'done'].includes(job.status)) fail('SOURCE_NOT_READY', 'Essa exportação ainda não terminou.', 409);
    const file = jobFile(job) || fail('FILE_MISSING', 'O arquivo dessa exportação não está mais no disco. Exporte de novo.', 404);
    const meta = job.outputMeta || {};
    return { jobId: job.id, projectId: job.projectId, sequence: job.sequence || 'main', revision: job.revision || null, ...(await describeFile(file, { durationSeconds: meta.duration, width: meta.width, height: meta.height, fps: meta.fps })) };
  }
  if (input.exportFile) {
    const pid = safeId(input.projectId) || fail('INVALID_ARGUMENTS', 'exportFile precisa de projectId.');
    if (!storage.getProject(pid)) fail('PROJECT_NOT_FOUND', `Projeto não encontrado: ${String(input.projectId).slice(0, 60)}.`, 404);
    const name = path.basename(String(input.exportFile));
    if (!VIDEO_EXT_RE.test(name)) fail('SOURCE_NOT_ALLOWED', 'exportFile deve ser um vídeo da pasta de exportações do projeto.');
    return { jobId: null, projectId: pid, ...(await describeFile(path.join(storage.projectPaths(pid).exports, name))) };
  }
  if (input.filePath) {
    if (!isHuman(actor)) fail('SOURCE_NOT_ALLOWED', 'O agente só pode publicar uma exportação do Phanes: informe jobId (veja action=sources).', 403);
    const file = path.resolve(String(input.filePath));
    if (!VIDEO_EXT_RE.test(file)) fail('SOURCE_NOT_ALLOWED', 'Escolha um arquivo de vídeo (MP4, MOV, WebM, MKV).');
    return { jobId: null, projectId: input.projectId ? safeId(input.projectId) : null, ...(await describeFile(file)) };
  }
  return null;
}

/* ══════════════ Metadados ══════════════ */

function cleanText(value, field, max, { multiline = false } = {}) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('INVALID_ARGUMENTS', `${field} deve ser texto`, 400, { field });
  const clean = multiline ? value.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim() : value.replace(/\s+/g, ' ').trim();
  if (clean.length > max) fail('INVALID_ARGUMENTS', `${field} passa de ${max} caracteres`, 400, { field });
  return clean;
}
function cleanTags(value) {
  if (value === undefined || value === null) return [];
  const list = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(list)) fail('INVALID_ARGUMENTS', 'tags deve ser uma lista de textos', 400, { field: 'tags' });
  const out = [];
  for (const item of list) {
    const tag = cleanText(item, 'tags', LIMITS.tag).replace(/^#+/, '').replace(/,/g, ' ').trim();
    if (tag && !out.some(t => t.toLowerCase() === tag.toLowerCase())) out.push(tag);
  }
  if (out.length > LIMITS.tags) fail('INVALID_ARGUMENTS', `tags aceita até ${LIMITS.tags} itens`, 400, { field: 'tags' });
  return out;
}
/** Data de publicação: instante exato (ISO 8601 com fuso), para não depender do relógio de quem lê. */
function cleanPublishAt(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(value.trim()) || Number.isNaN(Date.parse(value))) {
    fail('INVALID_ARGUMENTS', 'publishAt deve ser data e hora com fuso, por exemplo 2026-12-01T18:00:00-03:00.', 400, { field: 'publishAt' });
  }
  return new Date(value).toISOString();
}
function cleanThumbnail(value, projectId, actor) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const file = path.resolve(String(value));
  if (!IMAGE_EXT_RE.test(file)) fail('INVALID_ARGUMENTS', 'A miniatura precisa ser JPG ou PNG.', 400, { field: 'thumbnail' });
  if (!isHuman(actor)) {
    // o agente só usa imagem que já está no projeto (por exemplo um quadro exportado), nunca um arquivo qualquer do computador
    let base = null; try { base = projectId ? storage.projectPaths(projectId).base : null; } catch {}
    if (!base || !isSubPath(file, base)) fail('SOURCE_NOT_ALLOWED', 'A miniatura proposta pelo agente precisa estar dentro da pasta do projeto.', 403, { field: 'thumbnail' });
  }
  let stat; try { stat = fs.statSync(file); } catch { fail('FILE_MISSING', 'A imagem da miniatura não foi encontrada.', 404, { field: 'thumbnail' }); }
  if (!stat.isFile()) fail('FILE_MISSING', 'A imagem da miniatura não foi encontrada.', 404, { field: 'thumbnail' });
  return { path: file, name: path.basename(file), bytes: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
}
const withFooter = (description, footer) => { const d = String(description || ''), f = String(footer || '').trim(); return !f || d.includes(f) ? d : (d.trim() ? `${d.trim()}\n\n${f}` : f); };
const mergeTags = (base, extra) => { const out = [...(base || [])]; for (const tag of extra || []) if (!out.some(t => t.toLowerCase() === tag.toLowerCase())) out.push(tag); return out; };

/* ── legendas: o SRT do projeto (ou um arquivo do usuário) vira a faixa de legendas do vídeo ── */
const captionFile = id => path.join(CAPTION_DIR, `${path.basename(String(id))}.srt`);
const countCues = srt => (String(srt || '').match(/^\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/gm) || []).length;
/** O que o projeto tem para virar faixa: as legendas da timeline ou, sem elas, a transcrição da fala editada. */
function projectCaptions(projectId) {
  const none = { srt: '', cues: 0, burned: false };
  if (!projectId) return none;
  try {
    const srt = require('../speech/caption-service').captionService.exportSrt(projectId);
    let burned = false;
    try { burned = require('../timeline/timeline-engine').timelineEngine.getTimeline(projectId).clips.some(c => c.type === 'caption'); } catch {}
    return { srt, cues: countCues(srt), burned };
  } catch { return none; }
}
/**
 * Liga, desliga ou refaz as legendas da publicação. O texto é copiado para publishing/captions/<id>.srt quando se decide
 * enviar: é esse retrato (pelo hash) que entra na aprovação, e é ele que vai para a rede.
 */
function applyCaptions(pub, input, p, actor) {
  if (input.captions !== undefined && input.captions !== null && typeof input.captions !== 'boolean') fail('INVALID_ARGUMENTS', 'captions deve ser true ou false', 400, { field: 'captions' });
  const prev = pub.metadata.captions;
  const language = input.captionLanguage !== undefined ? cleanLanguage(input.captionLanguage, p) : null;
  const wants = pub.mode === 'api' && (input.captions === undefined || input.captions === null ? prev?.enabled === true : input.captions === true);
  if (!wants) {
    pub.metadata.captions = prev || language ? { enabled: false, language: language || prev?.language || null } : null;
    try { fs.rmSync(captionFile(pub.id), { force: true }); } catch {}
    return;
  }
  if (!p.captionLanguages) fail('INVALID_ARGUMENTS', `${p.label} não recebe legendas por aqui.`, 400, { field: 'captions' });
  let source = prev?.source === 'file' ? 'file' : 'project', fileName = source === 'file' ? prev.fileName || null : null, srt = null;
  if (input.captionsPath) {
    if (!isHuman(actor)) fail('SOURCE_NOT_ALLOWED', 'O agente envia as legendas do próprio projeto; escolher um arquivo SRT é do usuário.', 403, { field: 'captions' });
    const file = path.resolve(String(input.captionsPath));
    if (!/\.srt$/i.test(file)) fail('INVALID_ARGUMENTS', 'O arquivo de legendas precisa ser SRT.', 400, { field: 'captions' });
    let stat; try { stat = fs.statSync(file); } catch { fail('FILE_MISSING', 'O arquivo de legendas não foi encontrado.', 404, { field: 'captions' }); }
    if (!stat.isFile() || stat.size > LIMITS.captionBytes) fail('INVALID_ARGUMENTS', 'O arquivo de legendas é grande demais (até 5 MB).', 400, { field: 'captions' });
    srt = fs.readFileSync(file, 'utf8'); source = 'file'; fileName = path.basename(file);
  } else if (input.captionsPath === null || (source === 'file' && !fs.existsSync(captionFile(pub.id)))) { source = 'project'; fileName = null; }
  // as legendas do projeto são refeitas a cada gravação: o retrato acompanha a timeline até a hora de aprovar
  if (source === 'project') srt = projectCaptions(pub.projectId).srt;
  const lang = language || prev?.language || p.captionLanguages[0][0];
  if (srt === null) { pub.metadata.captions = { ...prev, enabled: true, language: lang }; return; }
  srt = srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  // as legendas do projeto valem para a timeline de agora; se o vídeo foi exportado antes de uma mudança, podem não bater
  let matchesExport = null;
  if (source === 'project' && pub.source?.jobId) {
    try {
      const job = require('../export/render-service').renderService.getJob(pub.source.jobId);
      const tl = require('../timeline/timeline-engine').timelineEngine.getTimeline(pub.projectId);
      if (job?.revision && tl?.revision) matchesExport = job.revision === tl.revision && (job.sequence || 'main') === storage.projectPaths(pub.projectId).sequence;
    } catch { /* sem como comparar: não avisa */ }
  }
  fs.mkdirSync(CAPTION_DIR, { recursive: true });
  atomicWriteFileSync(captionFile(pub.id), Buffer.from(srt, 'utf8'));
  pub.metadata.captions = { enabled: true, language: lang, source, ...(fileName ? { fileName } : {}), cues: countCues(srt), hash: crypto.createHash('sha256').update(srt).digest('hex').slice(0, 16), generatedAt: iso(), ...(matchesExport === null ? {} : { matchesExport }) };
}

/** Aplica sobre `meta` só os campos que vieram em `input`. `account` valida o que depende do canal (playlists). */
function applyMetadata(meta, input, p, projectId, actor, account = null) {
  const playlists = cleanPlaylistIds(input.playlistIds, account);
  if (playlists !== undefined) meta.playlistIds = playlists;
  if (input.title !== undefined) meta.title = cleanText(input.title, 'title', LIMITS.title);
  if (input.description !== undefined) meta.description = cleanText(input.description, 'description', LIMITS.description, { multiline: true });
  if (input.tags !== undefined) meta.tags = cleanTags(input.tags);
  if (input.categoryId !== undefined) {
    const id = input.categoryId === null || input.categoryId === '' ? null : String(input.categoryId);
    if (id && p.categories?.length && !p.categories.some(([cid]) => cid === id)) fail('INVALID_ARGUMENTS', `Categoria desconhecida: ${id.slice(0, 20)}. Opções: ${p.categories.map(([cid, name]) => `${cid} ${name}`).join('; ')}.`, 400, { field: 'categoryId' });
    meta.categoryId = id;
  }
  if (input.privacy !== undefined && input.privacy !== null) {
    if (!p.privacyOptions.includes(input.privacy)) fail('INVALID_ARGUMENTS', `privacy deve ser: ${p.privacyOptions.join(', ')}.`, 400, { field: 'privacy' });
    meta.privacy = input.privacy;
  }
  if (input.publishAt !== undefined) meta.publishAt = cleanPublishAt(input.publishAt);
  for (const key of ['madeForKids', 'syntheticMedia', 'notifySubscribers']) {
    if (input[key] === undefined || input[key] === null) continue;
    if (typeof input[key] !== 'boolean') fail('INVALID_ARGUMENTS', `${key} deve ser true ou false`, 400, { field: key });
    meta[key] = input[key];
  }
  const thumb = cleanThumbnail(input.thumbnailPath, projectId, actor);
  if (thumb !== undefined) meta.thumbnail = thumb;
  // agendar é sempre "fica privado até a data e então público"
  if (meta.publishAt && p.privacyOptions.includes('public')) meta.privacy = 'public';
  return meta;
}

/** Retrato do que o usuário aprova: conta, arquivo e cada campo que vai para a rede. Mudou qualquer um, a aprovação cai. */
function fingerprintOf(pub) {
  const m = pub.metadata || {}, s = pub.source || {};
  const snapshot = [pub.provider, pub.accountId || null, s.file || null, s.bytes || 0, s.mtimeMs || 0, m.title || '', m.description || '', m.tags || [], m.categoryId || null, m.privacy || null,
    m.publishAt || null, m.madeForKids === true, m.syntheticMedia === true, m.notifySubscribers !== false, m.thumbnail?.path || null, m.thumbnail?.mtimeMs || 0,
    [...(m.playlistIds || [])].sort(), m.captions?.enabled ? [m.captions.language || null, m.captions.hash || null] : null];
  if (s.sha256) snapshot.push(s.sha256, s.jobId || null, s.sequence || null, s.revision || null);
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 20);
}

/* ══════════════ Visões (o que sai para a interface e para o MCP) ══════════════ */

function lookups() {
  let projects = null, cards = null;
  return {
    project(id) {
      if (!projects) { projects = new Map(); try { for (const p of storage.listProjects()) projects.set(p.id, p.title || p.id); } catch {} }
      return projects.get(id) || null;
    },
    card(id) {
      if (!cards) {
        cards = new Map();
        try { const board = require('../project/organizer').getBoard({ includeArchived: true }); for (const c of [...board.columns.flatMap(col => col.cards), ...(board.archived || [])]) cards.set(c.id, c); } catch {}
      }
      return cards.get(id) || null;
    }
  };
}
const awaitingRemoteConfirmation = pub => pub.state === 'scheduled' && Date.parse(pub.remote?.publishAt || pub.metadata?.publishAt || '') <= Date.now();
// Depois de publicada, vale o momento em que foi ao ar (uma postagem manual planejada para outro dia fica no dia em que saiu).
const whenOf = pub => (pub.state === 'published' && pub.publishedAt) || pub.remote?.publishAt || pub.metadata?.publishAt || pub.publishedAt || null;
function validationOf(pub, state) {
  const p = PROVIDERS.get(pub.provider), account = pub.accountId ? findAccount(state, pub.accountId) : null;
  const result = p.validate(pub, pub.mode === 'api' ? account : null);
  const errors = [...result.errors], warnings = [...result.warnings];
  if (!pub.source?.file) errors.push({ code: 'SOURCE_REQUIRED', field: 'source', message: 'Escolha o vídeo exportado.' });
  if (pub.mode === 'api') {
    if (!account) errors.push({ code: 'ACCOUNT_REQUIRED', field: 'account', message: 'A conta desta publicação não está mais conectada. Escolha outra ou conecte de novo.' });
    else if (account.status === 'expired') errors.push({ code: 'TOKEN_EXPIRED', field: 'account', message: 'A conexão com a conta expirou. Conecte de novo.' });
  }
  if (pub.metadata?.publishAt && !pub.remote?.id && Date.parse(pub.metadata.publishAt) <= Date.now() + 60000) errors.push({ code: 'PUBLISH_AT_PAST', field: 'publishAt', message: 'A data de publicação já passou. Escolha uma data futura ou publique agora.' });
  if (pub.metadata?.captions?.enabled && pub.metadata.captions.matchesExport === false) warnings.push({ code: 'CAPTIONS_OUTDATED', field: 'captions', message: 'A timeline mudou depois desta exportação: as legendas podem não bater com o vídeo. Exporte de novo para garantir.' });
  const known = knownPlaylists(account);
  if (known.size && (pub.metadata?.playlistIds || []).some(id => !known.has(id))) errors.push({ code: 'PLAYLIST_NOT_FOUND', field: 'playlists', message: 'Uma das playlists escolhidas não existe mais no canal. Tire-a da lista.' });
  const quality = qualityOf(pub);
  if (quality?.status === 'done' && quality.errors) warnings.push({ code: 'QUALITY_ERRORS', field: 'source', message: `A checagem encontrou ${quality.errors === 1 ? 'um problema' : `${quality.errors} problemas`} no arquivo: ${quality.issues.find(i => i.severity === 'error')?.message || 'veja a checagem'}` });
  return { errors, warnings };
}
/** A checagem guardada só vale para o arquivo que ela leu (mesmo tamanho e data) e, se ficou "rodando", para este processo. */
function qualityOf(pub) {
  const q = pub.quality, src = pub.source || {};
  if (!q || q.signature !== (src.sha256 || `${src.bytes}:${src.mtimeMs}`)) return null;
  if (q.status === 'running' && !qualityJobs.has(pub.id)) return null;
  return q;
}
function pubView(pub, state, look, { full = false } = {}) {
  const p = PROVIDERS.get(pub.provider), m = pub.metadata, src = pub.source || {};
  const account = pub.accountId ? findAccount(state, pub.accountId) : null;
  const card = pub.cardId ? look.card(pub.cardId) : null;
  const st = pub.state, when = whenOf(pub), unconfirmed = awaitingRemoteConfirmation(pub);
  const sent = Boolean(pub.remote?.id) || st === 'published';
  let missing = false;
  if (src.file && !sent) { try { missing = !fs.statSync(src.file).isFile(); } catch { missing = true; } }
  const check = EDITABLE.includes(pub.state) && !pub.remote?.id ? validationOf(pub, state) : { errors: [], warnings: [] };
  const total = Number(pub.upload?.bytesTotal) || Number(src.bytes) || 0, done = Number(pub.upload?.bytesSent) || 0;
  const lists = knownPlaylists(account), quality = qualityOf(pub);
  return {
    id: pub.id, provider: pub.provider, providerLabel: p.label, mode: pub.mode, state: st, stateLabel: unconfirmed ? 'Aguardando confirmação' : STATE_LABEL[st],
    ...(unconfirmed ? { unconfirmed: true } : {}),
    account: account ? { id: account.id, title: account.title, handle: account.handle || null, status: account.status === 'expired' ? 'expired' : 'connected' } : null,
    projectId: pub.projectId || null, projectTitle: pub.projectId ? look.project(pub.projectId) : null,
    cardId: pub.cardId || null, cardTitle: card?.title || null, ...(card?.due && !m.publishAt && !sent ? { suggestedDate: card.due } : {}),
    source: src.fileName ? { jobId: src.jobId || null, fileName: src.fileName, bytes: src.bytes || 0, sha256: src.sha256 || null, sequence: src.sequence || null, revision: src.revision || null, durationSeconds: src.durationSeconds || null, width: src.width || null, height: src.height || null, ...(missing ? { missing: true } : {}), ...(full ? { file: src.file } : {}) } : null,
    metadata: { title: m.title || '', description: m.description || '', tags: m.tags || [], categoryId: m.categoryId || null, privacy: m.privacy || null, publishAt: m.publishAt || null,
      madeForKids: m.madeForKids === true, syntheticMedia: m.syntheticMedia === true, notifySubscribers: m.notifySubscribers !== false,
      thumbnail: m.thumbnail ? { name: m.thumbnail.name, bytes: m.thumbnail.bytes, ...(full ? { path: m.thumbnail.path } : {}) } : null,
      playlistIds: m.playlistIds || [], playlists: (m.playlistIds || []).map(pid => ({ id: pid, title: lists.get(pid)?.title || pid })),
      captions: m.captions ? { enabled: m.captions.enabled === true, language: m.captions.language || null, source: m.captions.source || 'project', cues: m.captions.cues || 0, ...(m.captions.fileName ? { fileName: m.captions.fileName } : {}) } : null },
    when, day: when ? dayKey(new Date(when)) : null,
    ...(quality ? { quality: { status: quality.status, ...(quality.checkedAt ? { checkedAt: quality.checkedAt } : {}), ...(quality.status === 'done' ? { passed: quality.errors === 0, errors: quality.errors, warnings: quality.warnings, issues: quality.issues, loudness: quality.loudness ?? null, truePeak: quality.truePeak ?? null } : {}), ...(quality.message ? { message: quality.message } : {}) } } : {}),
    approval: { status: pub.approval.status || 'none', ...(pub.approval.requestedBy ? { requestedBy: pub.approval.requestedBy, requestedAt: pub.approval.requestedAt } : {}), ...(pub.approval.decidedAt ? { decidedAt: pub.approval.decidedAt } : {}) },
    fingerprint: fingerprintOf(pub),
    ...(pub.state === 'uploading' || (pub.state === 'failed' && done) ? { upload: { bytesSent: done, bytesTotal: total, percent: total ? Math.min(100, Math.round(done / total * 100)) : 0 } } : {}),
    ...(pub.remote ? { remote: { id: pub.remote.id || null, url: pub.remote.url || null, studioUrl: pub.remote.studioUrl || null, privacy: pub.remote.privacy || null, publishAt: pub.remote.publishAt || null, uploadStatus: pub.remote.uploadStatus || null,
      processing: pub.remote.processing || null, checkedAt: pub.remote.checkedAt || null, ...(pub.remote.inbox ? { inbox: true } : {}), ...(pub.remote.problem ? { problem: pub.remote.problem } : {}), ...(pub.remote.manual ? { manual: true } : {}), ...(pub.remote.missing ? { missing: true } : {}),
      ...(pub.remote.stats ? { stats: pub.remote.stats } : {}), ...(pub.remote.thumbnailSet ? { thumbnailSet: true } : {}), ...(pub.remote.captionsSet ? { captionsSet: true } : {}), ...(pub.remote.playlistsAdded?.length ? { playlistsAdded: pub.remote.playlistsAdded.length } : {}) } } : {}),
    ...(pub.error ? { error: pub.error } : {}),
    ...(pub.warnings?.length ? { warnings: pub.warnings } : {}),
    validation: check,
    ...(pub.variants ? { variants: { status: pub.variants.status, primary: pub.variants.primary, ...(pub.variants.startedAt ? { startedAt: pub.variants.startedAt } : {}), ...(pub.variants.endedAt ? { endedAt: pub.variants.endedAt, winner: pub.variants.winner, shares: pub.variants.shares || null } : {}),
      list: pub.variants.list.map(v => ({ id: v.id, title: v.title, note: v.note || '', thumbnail: v.thumbnail ? { name: v.thumbnail.name, bytes: v.thumbnail.bytes, ...(full ? { path: v.thumbnail.path } : {}) } : null })) } } : {}),
    ...(pub.mode === 'assisted' ? { assisted: { texts: p.texts(pub), links: p.links } } : {}),
    createdBy: pub.createdBy, createdAt: pub.createdAt, updatedAt: pub.updatedAt,
    ...(full ? { history: pub.history.slice(-12) } : {})
  };
}
function networkView(state, p, { full = false } = {}) {
  const accounts = state.accounts.filter(a => a.provider === p.id);
  return {
    id: p.id, label: p.label, mode: p.mode, nativeScheduling: p.nativeScheduling === true, limits: p.limits, privacyOptions: p.privacyOptions,
    shortForm: p.shortForm === true, thumbnails: p.thumbnails !== false, options: p.options || ['notifySubscribers', 'madeForKids', 'syntheticMedia'], ...(p.defaultPrivacy ? { defaultPrivacy: p.defaultPrivacy } : {}),
    connected: accounts.some(a => a.status !== 'expired'), accounts: accounts.length,
    ...(p.mode === 'api' ? { client: full ? clientView(state, p) : { configured: Boolean(state.clients[p.id]?.clientId) } } : {}),
    ...(full ? { links: p.links, categories: p.categories || [], ...(p.captionLanguages ? { captionLanguages: p.captionLanguages } : {}), ...(p.setup ? { setup: p.setup } : {}), ...(p.note ? { note: p.note } : {}) } : {}),
    ...(p.mode === 'assisted' ? { assistedOnly: true } : {})
  };
}

/** Tudo de que a página Publicação precisa, de uma vez. */
function overview() {
  const state = readState(), look = lookups();
  const order = pub => (['uploading', 'processing'].includes(pub.state) ? 0 : pub.state === 'awaiting_approval' ? 1 : 2);
  const publications = [...state.publications].sort((a, b) => order(a) - order(b) || String(b.updatedAt).localeCompare(String(a.updatedAt))).map(pub => pubView(pub, state, look, { full: true }));
  return { revision: state.revision, lastChange: state.lastChange, settings: { ...state.settings }, vault: { protection: vault.info().protection || vault.info().expected },
    networks: [...PROVIDERS.values()].map(p => networkView(state, p, { full: true })), accounts: state.accounts.map(accountView), publications };
}
/** Contas e redes, sem nenhuma credencial (é o que o agente enxerga). */
function listAccounts() {
  const state = readState();
  return { networks: [...PROVIDERS.values()].map(p => networkView(state, p)), accounts: state.accounts.map(accountView) };
}
function listPublications({ state: wanted, projectId, cardId, provider: providerId, from, to, limit = 50 } = {}) {
  const state = readState(), look = lookups();
  if (wanted && !STATES.includes(wanted)) fail('INVALID_ARGUMENTS', `state deve ser: ${STATES.join(', ')}.`);
  const list = state.publications.filter(pub => (!wanted || pub.state === wanted) && (!projectId || pub.projectId === projectId) && (!cardId || pub.cardId === cardId) && (!providerId || pub.provider === providerId))
    .map(pub => pubView(pub, state, look)).filter(v => (!from || (v.day && v.day >= from)) && (!to || (v.day && v.day <= to)))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  return { revision: state.revision, total: list.length, publications: list.slice(0, max) };
}
function getPublication(id, { full = false } = {}) {
  const state = readState();
  return pubView(findPub(state, id), state, lookups(), { full });
}
/** Publicações com data num período (AAAA-MM-DD, inclusive), para a agenda do quadro. */
function agenda({ from, to } = {}) {
  const state = readState(), look = lookups();
  return state.publications.filter(pub => pub.state !== 'canceled').map(pub => pubView(pub, state, look)).filter(v => v.day && (!from || v.day >= from) && (!to || v.day <= to))
    .sort((a, b) => String(a.when).localeCompare(String(b.when)))
    .map(v => ({ id: v.id, day: v.day, when: v.when, provider: v.provider, providerLabel: v.providerLabel, state: v.state, stateLabel: v.stateLabel, title: v.metadata.title, mode: v.mode, cardId: v.cardId, projectId: v.projectId, ...(v.remote?.url ? { url: v.remote.url } : {}) }));
}
/** Por projeto: se alguma publicação ligada está no ar ou agendada (a etapa do vídeo no Quadro e em Projetos). */
function projectProgress() {
  const out = {};
  for (const pub of readState().publications) {
    if (!pub.projectId || pub.state === 'canceled') continue;
    const st = pub.state, when = whenOf(pub), cur = out[pub.projectId] || (out[pub.projectId] = {});
    if (st === 'published') { cur.published = true; if (when && (!cur.publishedAt || when > cur.publishedAt)) cur.publishedAt = when; }
    else if (st === 'scheduled') { cur.scheduled = true; if (when && (!cur.scheduledFor || when < cur.scheduledFor)) cur.scheduledFor = when; }
  }
  return out;
}
const revision = () => readState().revision;

/* ══════════════ Preparar e alterar ══════════════ */

/**
 * Textos do projeto para uma rede. Parte do pacote do projeto (título, capítulos dos marcadores); o que a pessoa escreveu
 * no pacote de textos do editor (título, abertura, tags) passa por cima, e Instagram e TikTok recebem a legenda com
 * hashtags no lugar da descrição do YouTube.
 */
function projectTexts(projectId, providerId = 'youtube') {
  const adapter = require('../../integrations/publish-adapter');
  const pkg = adapter.buildPackage(projectId);
  const out = { title: pkg.title, description: pkg.description, tags: pkg.tags, chapters: pkg.chapters, chaptersValid: pkg.chaptersValid };
  try {
    const written = storage.getProject(projectId)?.publishText, copy = adapter.copyPackage(projectId);
    const social = providerId === 'instagram' || providerId === 'tiktok';
    if (written) {
      if (copy.input.title) out.title = copy.input.title;
      if (copy.input.tags.length) out.tags = copy.input.tags;
      if (!social) out.description = copy.youtube.description;
    }
    if (social && copy[providerId]?.caption) out.description = copy[providerId].caption;
  } catch { /* sem o pacote de textos: fica o do projeto */ }
  return out;
}

/** Ponto de partida do diálogo "Publicar": os textos do projeto e o cartão do quadro ligado a ele (a data do cartão é a sugestão). */
function defaultsFor({ projectId, accountId, provider: providerId } = {}) {
  const pid = projectId ? safeId(projectId) : null;
  const account = accountId ? findAccount(readState(), String(accountId)) : null;
  const d = account ? defaultsView(account) : null;
  const out = { projectId: pid, title: '', description: '', tags: [], chapters: [], chaptersValid: false, card: null,
    categoryId: d?.categoryId || null, privacy: d?.privacy || null, time: d?.time || null, playlistIds: d?.playlistIds || [], notifySubscribers: d ? d.notifySubscribers : true,
    captions: { available: false, cues: 0, burned: false, enabled: false, language: d?.captionLanguage || null } };
  if (pid && storage.getProject(pid)) {
    try { Object.assign(out, projectTexts(pid, PROVIDERS.has(providerId) ? providerId : account?.provider || 'youtube')); } catch {}
    const cardId = linkCard(null, pid), card = cardId ? lookups().card(cardId) : null;
    if (card) out.card = { id: card.id, title: card.title, due: card.due || null };
    const found = projectCaptions(pid);
    out.captions = { ...out.captions, available: found.cues > 0, cues: found.cues, burned: found.burned, enabled: Boolean(d?.captions && found.cues > 0) };
  } else out.projectId = null;
  // os padrões do canal entram por cima dos textos do projeto
  if (d) { out.description = withFooter(out.description, d.descriptionFooter); out.tags = mergeTags(out.tags, d.tags); }
  return out;
}

function linkCard(cardId, projectId) {
  const look = lookups();
  if (cardId) return (look.card(String(cardId)) || fail('CARD_NOT_FOUND', `Cartão não encontrado: ${String(cardId).slice(0, 60)}. Use kanban_board action=get.`, 404)).id;
  if (!projectId) return null;
  // sem cartão informado: se exatamente um cartão ativo do quadro aponta para este projeto, a publicação fica ligada a ele
  try {
    const cards = require('../project/organizer').getBoard().columns.flatMap(c => c.cards).filter(c => c.projectId === projectId);
    return cards.length === 1 ? cards[0].id : null;
  } catch { return null; }
}
function requestApprovalEntry(pub, actor) {
  try {
    const item = storage.createApprovalRequest({ projectId: pub.projectId || null, actionType: 'publication', title: `Aprovar publicação no ${PROVIDERS.get(pub.provider).label}: "${pub.metadata.title}"`,
      details: { publicationId: pub.id, provider: pub.provider, publishAt: pub.metadata.publishAt || null, where: 'Página Publicação' }, requestedBy: actorName(actor) });
    return item.id;
  } catch { return null; }
}
function resolveApprovalEntry(pub, decision) {
  if (!pub.approval?.requestId) return;
  try { storage.resolveApprovalRequest(pub.approval.requestId, decision); } catch {}
}
/** Depois de qualquer mudança: o que o agente mexe volta a esperar o usuário; o que o usuário mexe vira rascunho dele. */
function settleAfterEdit(pub, actor) {
  if (isHuman(actor)) {
    if (pub.state !== 'awaiting_approval') { pub.state = 'draft'; pub.approval = { status: 'none' }; }
  } else {
    const requestId = pub.approval?.status === 'pending' ? pub.approval.requestId : null;
    pub.state = 'awaiting_approval';
    pub.approval = { status: 'pending', requestedBy: actorName(actor), requestedAt: iso(), requestId: requestId || requestApprovalEntry(pub, actor) };
  }
  pub.error = null;
  pub.cancelRequested = false;
}

/**
 * Cria uma publicação. Sem título, descrição ou tags, parte do pacote do projeto (título do projeto, descrição com
 * capítulos tirados dos marcadores da timeline). Do agente, nasce "aguardando aprovação"; do usuário, rascunho.
 */
async function prepare(input = {}, actor) {
  const p = provider(input.provider || 'youtube');
  const resolved = await resolveSource(input, actor);
  const { projectId: sourceProjectId, ...source } = resolved || {};
  const projectId = sourceProjectId || (input.projectId ? safeId(input.projectId) : null);
  if (projectId && !storage.getProject(projectId)) fail('PROJECT_NOT_FOUND', `Projeto não encontrado: ${String(input.projectId).slice(0, 60)}. Use project_list para ver os ids.`, 404);
  if (!resolved && !isHuman(actor)) fail('INVALID_ARGUMENTS', 'Informe jobId: a exportação que será publicada (veja action=sources).');

  const before = readState();
  let account = null;
  if (input.accountId) {
    account = findAccount(before, String(input.accountId)) || fail('ACCOUNT_NOT_FOUND', 'Conta não encontrada. Use action=accounts para ver as contas conectadas.', 404);
    if (account.provider !== p.id) fail('INVALID_ARGUMENTS', `Essa conta é do ${PROVIDERS.get(account.provider).label}, não do ${p.label}.`);
  } else if (p.mode === 'api' && input.assisted !== true) {
    const usable = before.accounts.filter(a => a.provider === p.id && a.status !== 'expired');
    if (usable.length === 1) account = usable[0];
    else if (usable.length > 1) fail('ACCOUNT_AMBIGUOUS', `Há ${usable.length} contas do ${p.label} conectadas. Informe accountId: ${usable.map(a => `${a.id} (${a.title})`).join(', ')}.`, 409);
  }

  // ponto de partida: o pacote do projeto (capítulos dos marcadores); o que veio em `input` passa por cima
  let base = { title: '', description: '', tags: [] };
  if (projectId) { try { const t = projectTexts(projectId, p.id); base = { title: t.title, description: t.description, tags: t.tags }; } catch {} }
  // os padrões do canal preenchem o que não veio; no texto do agente, o rodapé e as tags fixas entram sempre (o usuário revisa antes de aprovar)
  const d = account ? defaultsView(account) : null, agent = !isHuman(actor);
  const canManage = Boolean(account && p.capabilitiesOf?.(account.scopes).manage);
  const lists = knownPlaylists(account);
  const metadata = applyMetadata({ title: base.title, description: base.description, tags: base.tags, categoryId: d?.categoryId || null,
    privacy: d?.privacy && p.privacyOptions.includes(d.privacy) ? d.privacy : p.defaultPrivacy || (p.privacyOptions.includes('private') ? 'private' : p.privacyOptions[0]),
    publishAt: null, madeForKids: false, syntheticMedia: false, notifySubscribers: d ? d.notifySubscribers : true, thumbnail: null,
    playlistIds: d && canManage ? d.playlistIds.filter(id => !lists.size || lists.has(id)) : [], captions: null },
    input, p, projectId, actor, account);
  if (d && (agent || input.description === undefined)) metadata.description = withFooter(metadata.description, d.descriptionFooter);
  if (d && (agent || input.tags === undefined)) metadata.tags = mergeTags(metadata.tags, d.tags);
  const cardId = linkCard(input.cardId, projectId);

  const now = iso();
  const pub = { id: uid('pub'), provider: p.id, accountId: account?.id || null, mode: account ? 'api' : 'assisted', projectId, cardId,
    source,
    metadata, state: 'draft', approval: { status: 'none' }, upload: null, remote: null, error: null, warnings: [], history: [], createdBy: actorName(actor), createdAt: now, updatedAt: now };
  if (p.captionLanguages) {
    // legendas: o que veio no pedido; sem pedido, o padrão do canal — e só quando o projeto tem o que enviar
    const byDefault = input.captions === undefined && d?.captions && canManage && projectCaptions(projectId).cues > 0;
    applyCaptions(pub, { ...input, ...(byDefault ? { captions: true } : {}), ...(input.captionLanguage === undefined && d?.captionLanguage ? { captionLanguage: d.captionLanguage } : {}) }, p, actor);
  }
  return mutate(actorName(actor), state => {
    if (state.publications.length >= LIMITS.publications) fail('LIMIT_REACHED', 'Há publicações demais guardadas. Remova as antigas na página Publicação.', 409);
    settleAfterEdit(pub, actor);
    note(pub, actor, isHuman(actor) ? 'created' : 'proposed');
    state.publications.unshift(pub);
    return { summary: `${isHuman(actor) ? 'Publicação preparada' : 'Publicação proposta'}: “${pub.metadata.title || pub.source.fileName || p.label}” (${p.label})`, publication: pubView(pub, state, lookups(), { full: isHuman(actor) }) };
  });
}

/** Altera uma publicação que ainda não foi para a rede. */
async function update(id, input = {}, actor) {
  const current = findPub(readState(), id);
  if (!EDITABLE.includes(current.state) || current.remote?.id) {
    fail('INVALID_STATE', current.state === 'uploading' ? 'O envio está em andamento. Cancele antes de alterar.' : 'Este vídeo já foi enviado; título e descrição agora se mudam na própria rede.', 409);
  }
  const p = provider(current.provider);
  const resolved = await resolveSource({ ...input, projectId: input.projectId || current.projectId }, actor);
  const { projectId: sourceProjectId, ...source } = resolved || {};
  if (resolved && (source.file !== current.source?.file || source.sha256 !== current.source?.sha256)) vault.remove(`upload-${current.id}`);
  const result = mutate(actorName(actor), state => {
    const pub = findPub(state, id);
    if (!EDITABLE.includes(pub.state) || pub.remote?.id) fail('INVALID_STATE', 'A publicação mudou de estado. Consulte de novo.', 409);
    if (resolved) { pub.source = source; pub.upload = null; if (sourceProjectId) pub.projectId = sourceProjectId; }
    if (input.accountId !== undefined) {
      if (input.accountId === null || input.accountId === '') { pub.accountId = null; pub.mode = 'assisted'; }
      else {
        const account = findAccount(state, String(input.accountId)) || fail('ACCOUNT_NOT_FOUND', 'Conta não encontrada. Use action=accounts.', 404);
        if (account.provider !== pub.provider) fail('INVALID_ARGUMENTS', 'Essa conta é de outra rede.');
        pub.accountId = account.id; pub.mode = 'api';
      }
    }
    if (input.cardId !== undefined) pub.cardId = input.cardId === null || input.cardId === '' ? null : linkCard(input.cardId, null);
    const account = pub.accountId ? findAccount(state, pub.accountId) : null;
    if (pub.mode !== 'api') pub.metadata.playlistIds = []; // playlists e legendas só existem no envio pela conta
    applyMetadata(pub.metadata, pub.mode === 'api' ? input : { ...input, playlistIds: undefined }, p, pub.projectId, actor, account);
    if (p.captionLanguages) applyCaptions(pub, input, p, actor);
    // a versão principal do teste A/B é o título e a miniatura da proposta: editar um muda o outro
    const main = pub.variants?.list.find(v => v.id === pub.variants.primary);
    if (main && pub.variants.status !== 'done') { main.title = pub.metadata.title || main.title; main.thumbnail = pub.metadata.thumbnail || null; }
    settleAfterEdit(pub, actor);
    note(pub, actor, 'edited');
    return { summary: `Publicação alterada: “${pub.metadata.title}”`, publication: pubView(pub, state, lookups(), { full: isHuman(actor) }) };
  });
  return result;
}

/* ══════════════ Aprovar (só o usuário) e enviar ══════════════ */

const uploads = new Map(); // id → { controller, accountId, reason } — envios em andamento neste processo

function persistProgress(id, sent, total) {
  try {
    mutate('sistema', state => {
      const pub = state.publications.find(x => x.id === id);
      if (pub && pub.state === 'uploading') pub.upload = { ...(pub.upload || {}), bytesSent: sent, bytesTotal: total, at: iso() };
      return {};
    }, { quiet: true });
  } catch { /* progresso é só informação */ }
}

async function runUpload(id, job) {
  const pub = readState().publications.find(x => x.id === id);
  if (!pub) return;
  const p = provider(pub.provider);
  // outro processo (o MCP) pode pedir o cancelamento gravando a marca no estado
  const watcher = setInterval(() => {
    const cur = readState().publications.find(x => x.id === id);
    if (!cur || cur.cancelRequested || cur.state !== 'uploading') job.controller.abort();
  }, 2500);
  watcher.unref?.();
  let lastWrite = 0;
  const progress = { sent: 0, total: 0 }; // o último ponto que a rede confirmou (gravado em disco no máximo a cada 1,5 s)
  // as legendas aprovadas: o retrato guardado quando a publicação foi preparada
  let captions = null, captionsLost = false;
  if (pub.metadata.captions?.enabled) {
    try { const srt = fs.readFileSync(captionFile(id), 'utf8'); if (srt.trim()) captions = { srt, language: pub.metadata.captions.language, name: '' }; } catch { /* tratado abaixo */ }
    captionsLost = !captions;
  }
  const ctx = {
    signal: job.controller.signal,
    captions,
    token: opts => tokenFor(pub.accountId, opts),
    account: findAccount(readState(), pub.accountId),
    session: { get: () => vault.get(`upload-${id}`), set: value => vault.put(`upload-${id}`, value), clear: async () => vault.remove(`upload-${id}`) },
    onProgress: (sent, total) => { progress.sent = sent; progress.total = total; const now = Date.now(); if (sent >= total || now - lastWrite > 1500) { lastWrite = now; persistProgress(id, sent, total); } }
  };
  try {
    const identity = await videoIdentity(pub.source.file, { signal: job.controller.signal });
    // publicação aprovada antes de o SHA-256 existir: vale a conferência antiga (tamanho e data)
    const changed = pub.source.sha256 ? identity.sha256 !== pub.source.sha256 : identity.bytes !== pub.source.bytes || identity.mtimeMs !== pub.source.mtimeMs;
    if (changed) fail('STALE_APPROVAL', 'O arquivo mudou depois da aprovação. Confira e aprove outra vez.', 409, { field: 'source' });
    const { remote, warnings, state: landed } = await p.send(pub, ctx);
    if (captionsLost) warnings.push({ code: 'CAPTIONS_FAILED', field: 'captions', message: 'O vídeo foi enviado, mas as legendas não: o arquivo guardado não está mais neste computador.' });
    let sent = null;
    const done = mutate('sistema', state => {
      const cur = findPub(state, id);
      cur.remote = remote; cur.warnings = warnings; cur.error = null; cur.cancelRequested = false;
      cur.upload = { ...(cur.upload || {}), bytesSent: cur.source.bytes, bytesTotal: cur.source.bytes, finishedAt: iso() };
      cur.state = landed ?? (remote.publishAt && remote.privacy === 'private' && Date.parse(remote.publishAt) > Date.now() ? 'scheduled' : 'published');
      if (cur.state === 'published') cur.publishedAt = iso();
      note(cur, { name: 'sistema' }, cur.state, cur.state === 'scheduled' ? remote.publishAt : remote.url);
      sent = cur;
      return { summary: cur.state === 'scheduled' ? `Vídeo agendado no ${p.label}: “${cur.metadata.title}”` : cur.state === 'ready' ? `Rascunho no ${p.label}: “${cur.metadata.title}” (termine pelo app)` : `Vídeo enviado ao ${p.label}: “${cur.metadata.title}”`, state: cur.state, projectId: cur.projectId, url: remote.url, when: whenOf(cur) };
    });
    followCard(sent);
    if (done.projectId && done.state !== 'processing') { try { storage.updateProject(done.projectId, { publishUrl: done.url, publishDate: done.when ? dayKey(new Date(done.when)) : dayKey(new Date()) }); } catch {} }
    try { storage.recordAudit({ client: 'creative-studio', tool: 'publishing', projectId: done.projectId || null, summary: done.summary }); } catch {}
  } catch (err) {
    const canceled = err.code === 'CANCELED' || err.name === 'AbortError';
    if (canceled) vault.remove(`upload-${id}`);
    try {
      mutate('sistema', state => {
        const cur = state.publications.find(x => x.id === id);
        if (!cur || cur.state !== 'uploading') return {};
        if (canceled && job.reason === 'ACCOUNT_REMOVED') {
          cur.state = 'failed'; cur.error = { code: 'ACCOUNT_REMOVED', message: 'A conta foi desconectada durante o envio.', retryable: false, at: iso() }; note(cur, { name: 'sistema' }, 'failed', 'conta desconectada');
          return { summary: `Envio interrompido: “${cur.metadata.title}” — conta desconectada` };
        }
        if (canceled) {
          cur.state = 'canceled'; cur.upload = null; cur.cancelRequested = false; note(cur, { name: cur.cancelBy || 'sistema' }, 'canceled', 'envio interrompido');
          return { summary: `Envio cancelado: “${cur.metadata.title}”` };
        }
        const known = err instanceof PublishError || err.code === 'VAULT_UNAVAILABLE';
        cur.state = 'failed';
        if (progress.total) cur.upload = { ...(cur.upload || {}), bytesSent: progress.sent, bytesTotal: progress.total, at: iso() };
        cur.error = { code: known ? err.code : 'UNEXPECTED', message: known ? err.message : 'O envio falhou por um erro inesperado. Tente de novo.', retryable: known ? err.retryable === true || ['TOKEN_EXPIRED', 'SESSION_EXPIRED'].includes(err.code) : true, ...(err.retryAt ? { retryAt: err.retryAt } : {}), ...(err.field ? { field: err.field } : {}), at: iso() };
        note(cur, { name: 'sistema' }, 'failed', cur.error.code);
        return { summary: `Envio falhou: “${cur.metadata.title}” — ${cur.error.message}` };
      });
    } catch { /* o estado fica como estava; recoverInterrupted() resolve na próxima abertura */ }
  } finally {
    clearInterval(watcher);
    uploads.delete(id);
  }
}
/**
 * O cartão do quadro acompanha a publicação: o prazo vai para o dia em que o vídeo sai e, quando ele está no ar, o cartão
 * vai para a etapa final. Preferência do usuário (settings.followCard); um cartão arquivado ou apagado fica como está.
 */
function followCard(pub) {
  try {
    if (!pub?.cardId || readState().settings.followCard === false) return null;
    const st = pub.state;
    // agendada na rede, no ar, ou (envio manual) aprovada com dia marcado
    if (st !== 'scheduled' && st !== 'published' && !(st === 'ready' && pub.metadata?.publishAt)) return null;
    const organizer = require('../project/organizer');
    const board = organizer.getBoard();
    const column = board.columns.find(col => col.cards.some(c => c.id === pub.cardId));
    const card = column?.cards.find(c => c.id === pub.cardId);
    if (!card) return null;
    const when = whenOf(pub), day = when ? dayKey(new Date(when)) : null;
    const changes = [];
    if (day && card.due !== day) { organizer.updateCard(card.id, { due: day }, 'Publicação'); changes.push('due'); }
    if (st === 'published' && !column.done) {
      const target = board.columns.find(col => col.done);
      if (target) { organizer.moveCard(card.id, { column: target.id, position: 0 }, 'Publicação'); changes.push('column'); }
    }
    return changes;
  } catch { return null; /* o quadro é conveniência: nunca derruba uma publicação */ }
}

function startUpload(pub) {
  if (uploads.has(pub.id)) return;
  const job = { controller: new AbortController(), accountId: pub.accountId, reason: null };
  uploads.set(pub.id, job);
  job.promise = runUpload(pub.id, job);
}

/**
 * A aprovação do usuário. `fingerprint` é o retrato que a tela mostrou: se a publicação mudou depois disso, recusa.
 * Com conta conectada o envio começa em seguida, em segundo plano; no modo assistido ela fica "pronta para postar".
 */
async function approve(id, { fingerprint } = {}, actor) {
  requireHuman(actor, 'Aprovar e enviar');
  const before = findPub(readState(), id);
  if (before.remote?.id) fail('INVALID_STATE', 'Este vídeo já foi enviado.', 409);
  if (!EDITABLE.includes(before.state)) fail('INVALID_STATE', before.state === 'uploading' ? 'O envio já está em andamento.' : 'Esta publicação já foi concluída.', 409);
  // o arquivo pode ter sido exportado de novo depois da proposta: o retrato guardado precisa refletir o que está no disco
  if (before.source?.file) {
    const identity = await videoIdentity(before.source.file);
    if (identity.sha256 !== before.source.sha256 || identity.bytes !== before.source.bytes || identity.mtimeMs !== before.source.mtimeMs) {
      const fresh = identity.sha256 === before.source.sha256 || !before.source.sha256 ? identity : await describeFile(before.source.file);
      mutate('sistema', state => {
        const pub = findPub(state, id);
        if (!EDITABLE.includes(pub.state) || pub.remote?.id || fingerprintOf(pub) !== fingerprintOf(before)) fail('STALE_APPROVAL', 'A publicação mudou. Abra de novo antes de aprovar.', 409);
        Object.assign(pub.source, fresh);
        pub.upload = null;
        if (pub.approval?.status === 'approved') settleAfterEdit(pub, { kind: 'system', name: 'sistema' });
        return {};
      }, { quiet: true });
      vault.remove(`upload-${before.id}`);
      fail('STALE_APPROVAL', 'Confira a versão do vídeo no rascunho e aprove outra vez.', 409);
    }
  }
  let started = null, planned = null;
  const result = mutate(actorName(actor), state => {
    const pub = findPub(state, id);
    if (!EDITABLE.includes(pub.state) || pub.remote?.id) fail('INVALID_STATE', 'A publicação mudou de estado. Abra de novo.', 409);
    if (!fingerprint || fingerprint !== fingerprintOf(pub)) fail('STALE_APPROVAL', 'A publicação mudou depois que você abriu. Confira os dados e aprove de novo.', 409);
    const check = validationOf(pub, state);
    if (check.errors.length) fail('INVALID_METADATA', check.errors[0].message, 400, { field: check.errors[0].field, errors: check.errors });
    resolveApprovalEntry(pub, 'approved');
    pub.approval = { ...pub.approval, status: 'approved', decidedAt: iso(), decidedBy: actorName(actor), fingerprint };
    pub.error = null; pub.cancelRequested = false; pub.cancelBy = null; pub.warnings = [];
    if (pub.mode === 'api') {
      pub.state = 'uploading';
      pub.upload = { bytesSent: Number(pub.upload?.bytesSent) || 0, bytesTotal: pub.source.bytes, startedAt: iso(), attempts: (Number(pub.upload?.attempts) || 0) + 1 };
      note(pub, actor, 'approved', 'envio iniciado');
      started = pub;
    } else {
      pub.state = 'ready';
      note(pub, actor, 'approved', 'pronta para postar');
      planned = pub;
    }
    return { summary: pub.mode === 'api' ? `Publicação aprovada, enviando: “${pub.metadata.title}”` : `Publicação aprovada: “${pub.metadata.title}”`, publication: pubView(pub, state, lookups(), { full: true }) };
  });
  if (started) startUpload(started);
  if (planned) followCard(planned);
  try { storage.recordAudit({ client: actorName(actor), tool: 'publishing', projectId: before.projectId || null, summary: result.summary }); } catch {}
  return result;
}

/** O usuário recusa uma proposta do agente. */
function reject(id, { reason } = {}, actor) {
  requireHuman(actor, 'Recusar uma proposta');
  return mutate(actorName(actor), state => {
    const pub = findPub(state, id);
    if (pub.state !== 'awaiting_approval') fail('INVALID_STATE', 'Esta publicação não está aguardando aprovação.', 409);
    resolveApprovalEntry(pub, 'rejected');
    pub.approval = { ...pub.approval, status: 'rejected', decidedAt: iso(), decidedBy: actorName(actor), ...(reason ? { reason: cleanText(reason, 'reason', 300) } : {}) };
    pub.state = 'canceled';
    note(pub, actor, 'rejected', reason);
    return { summary: `Proposta recusada: “${pub.metadata.title}”`, publication: pubView(pub, state, lookups(), { full: true }) };
  });
}

/* ══════════════ Consultar, cancelar, reagendar ══════════════ */

function remoteContext(pub, state) {
  const p = provider(pub.provider);
  if (pub.mode !== 'api' || !pub.remote?.id) fail('INVALID_STATE', 'Esta publicação não tem vídeo enviado pela API.', 409);
  const account = findAccount(state, pub.accountId) || fail('ACCOUNT_REQUIRED', 'A conta desta publicação foi desconectada; consulte e altere pelo site da rede.', 409);
  return { p, account, ctx: { token: opts => tokenFor(account.id, opts), account } };
}
/** Atualiza o estado local a partir do que a rede diz. */
function absorbRemote(pub, remote, actor, landed) {
  pub.remote = remote;
  if (remote.missing) {
    pub.state = 'failed'; pub.error = { code: 'REMOTE_NOT_FOUND', message: 'O vídeo não está mais na rede (foi apagado por lá).', retryable: false, at: iso() };
  } else if (remote.problem) {
    pub.state = 'failed'; pub.error = { code: remote.problemCode || 'REMOTE_REJECTED', message: remote.problem, retryable: false, at: iso() };
  } else if (landed && landed !== pub.state && (pub.state === 'processing' || (pub.state === 'ready' && landed === 'published'))) {
    pub.state = landed;
    if (landed === 'published') pub.publishedAt = iso();
    note(pub, actor, landed, remote.url);
  } else if (remote.privacy === 'private' && remote.publishAt && Date.parse(remote.publishAt) > Date.now()) {
    pub.state = 'scheduled';
  } else if (pub.state === 'scheduled') {
    const planned = Date.parse(remote.publishAt || pub.metadata.publishAt || '') || 0;
    if (remote.privacy && remote.privacy !== 'private') { pub.state = 'published'; pub.publishedAt = pub.publishedAt || remote.publishAt || iso(); }
    // continua privado e sem data futura: o agendamento foi tirado por fora, ou a data passou e a rede não publicou
    else if (!remote.publishAt && planned > Date.now()) { pub.state = 'canceled'; note(pub, actor, 'canceled', 'agendamento removido na rede'); }
    else if (Date.now() - planned > 15 * 60 * 1000) { pub.state = 'failed'; pub.error = { code: 'NOT_PUBLISHED', message: 'A data passou e o vídeo continua privado na rede. Confira no site da rede.', retryable: false, at: iso() }; }
  }
  pub.updatedAt = iso();
}
/** Consulta a rede. Sem `id`, confere as que precisam (agendadas com a data vencida, vídeos ainda em processamento). */
async function refresh({ id, force = false } = {}, actor) {
  const state = readState();
  const due = pub => pub.mode === 'api' && pub.remote?.id && findAccount(state, pub.accountId)?.status === 'connected' && (['processing', 'scheduled', 'published'].includes(pub.state) || (pub.state === 'ready' && pub.remote.inbox)) && !pub.remote.missing
    && (force || !pub.remote.checkedAt || Date.now() - Date.parse(pub.remote.checkedAt) > 5 * 60 * 1000)
    && (force || awaitingRemoteConfirmation(pub) || (pub.remote.processing && pub.remote.processing !== 'succeeded' && pub.remote.processing !== 'terminated') || (!pub.remote.processing && pub.remote.uploadStatus === 'uploaded'));
  const targets = id ? [findPub(state, id)] : state.publications.filter(due).slice(0, 8);
  const results = [];
  for (const pub of targets) {
    if (id && (pub.mode !== 'api' || !pub.remote?.id)) continue;
    try {
      const { p, ctx } = remoteContext(pub, state);
      const { remote, state: landed } = await p.check(pub, ctx);
      let after = null, confirmedTikTok = false;
      mutate(actorName(actor), st => {
        const cur = findPub(st, pub.id), was = cur.state;
        // Uma consulta do TikTok pode terminar depois de outra já ter confirmado o mesmo envio.
        if (landed && (cur.remote?.id !== pub.remote.id || was !== pub.state)) return { quiet: true };
        absorbRemote(cur, remote, actor, landed);
        after = cur;
        confirmedTikTok = landed === 'published' && was !== cur.state && cur.state === 'published';
        // só a virada de estado vira "última mudança" (é ela que a interface avisa); consulta sem novidade passa em silêncio
        if (was === cur.state) return { quiet: true };
        return { quiet: false, summary: cur.state === 'published' ? `“${cur.metadata.title}” está no ar no ${p.label}` : `“${cur.metadata.title}”: ${STATE_LABEL[cur.state].toLowerCase()}` };
      });
      followCard(after);
      if (confirmedTikTok && after.projectId) {
        try { storage.updateProject(after.projectId, { publishUrl: remote.url, publishDate: dayKey(new Date(after.publishedAt)) }); } catch {}
      }
      results.push({ id: pub.id, ok: true });
    } catch (err) {
      if (id) throw err;
      results.push({ id: pub.id, ok: false, code: err.code || 'ERROR' });
    }
  }
  return { checked: results.length, ...(id ? { publication: getPublication(id, { full: isHuman(actor) }) } : {}) };
}

/**
 * Cancela. O que ainda não foi para a rede só muda de estado. Um envio em andamento é interrompido.
 * Um vídeo já agendado perde a data e fica privado na rede (nada é apagado). Do agente, exige confirm=true.
 */
async function cancel(id, { confirm = false } = {}, actor) {
  const state = readState(), pub = findPub(state, id);
  const st = pub.state;
  if (st === 'canceled') return { summary: '', publication: pubView(pub, state, lookups(), { full: isHuman(actor) }), already: true };
  if (st === 'processing') fail('REMOTE_CONFIRMATION_PENDING', 'O vídeo já foi enviado e está em processamento. Consulte o estado na rede.', 409);
  if (awaitingRemoteConfirmation(pub)) fail('REMOTE_CONFIRMATION_PENDING', 'O horário agendado passou. Atualize o estado na rede antes de alterar a publicação.', 409);
  if (st === 'published') fail('ALREADY_PUBLISHED', 'O vídeo já está publicado. Para tirar do ar, use o site da rede.', 409);
  if (!isHuman(actor) && (st === 'uploading' || st === 'scheduled') && confirm !== true) {
    fail('CONFIRMATION_REQUIRED', st === 'scheduled' ? 'Isto tira o agendamento que o usuário aprovou (o vídeo fica privado na rede). Confirme com o usuário e repita com confirm=true.' : 'Isto interrompe um envio que o usuário aprovou. Confirme com o usuário e repita com confirm=true.', 409);
  }
  if (st === 'scheduled') {
    const { p, account, ctx } = remoteContext(pub, state);
    if (!p.capabilitiesOf(account.scopes).manage) fail('PERMISSION_DENIED', `Esta conta foi conectada sem a permissão de alterar vídeos. Tire o agendamento pelo site da rede${pub.remote.studioUrl ? `: ${pub.remote.studioUrl}` : ''}.`, 403);
    const { remote } = await p.setSchedule(pub, ctx, null);
    return mutate(actorName(actor), s => {
      const cur = findPub(s, id);
      cur.remote = remote; cur.state = 'canceled'; note(cur, actor, 'canceled', 'agendamento removido; vídeo privado');
      return { summary: `Agendamento cancelado: “${cur.metadata.title}” (o vídeo continua privado no ${p.label})`, publication: pubView(cur, s, lookups(), { full: isHuman(actor) }), remoteKept: true };
    });
  }
  const result = mutate(actorName(actor), s => {
    const cur = findPub(s, id);
    if (cur.state === 'processing') fail('REMOTE_CONFIRMATION_PENDING', 'O vídeo já foi enviado e está em processamento. Consulte o estado na rede.', 409);
    if (cur.state === 'uploading') {
      cur.cancelRequested = true; cur.cancelBy = actorName(actor);
      // sem envio vivo neste processo e sem servidor rodando, a marca resolve na próxima abertura; aqui já fica como cancelada
      if (!uploads.has(id)) { cur.state = 'canceled'; cur.upload = null; cur.cancelRequested = false; }
    } else {
      if (cur.state === 'awaiting_approval') { resolveApprovalEntry(cur, 'rejected'); cur.approval = { ...cur.approval, status: 'withdrawn', decidedAt: iso() }; }
      cur.state = 'canceled';
    }
    note(cur, actor, 'canceled');
    return { summary: `Publicação cancelada: “${cur.metadata.title}”`, publication: pubView(cur, s, lookups(), { full: isHuman(actor) }) };
  });
  const job = uploads.get(id);
  if (job) { job.controller.abort(); await job.promise?.catch(() => {}); return { ...result, publication: getPublication(id, { full: isHuman(actor) }) }; }
  vault.remove(`upload-${id}`);
  return result;
}

/** Muda a data de um vídeo já agendado na rede. Só o usuário (é uma nova decisão de publicação). */
async function reschedule(id, { publishAt } = {}, actor) {
  requireHuman(actor, 'Mudar a data de um vídeo já enviado');
  const state = readState(), pub = findPub(state, id);
  if (pub.state !== 'scheduled') fail('INVALID_STATE', 'Só um vídeo agendado pode ter a data mudada.', 409);
  if (awaitingRemoteConfirmation(pub)) fail('REMOTE_CONFIRMATION_PENDING', 'O horário agendado passou. Atualize o estado na rede antes de alterar a publicação.', 409);
  const when = cleanPublishAt(publishAt) || fail('INVALID_ARGUMENTS', 'Informe a nova data.', 400, { field: 'publishAt' });
  if (Date.parse(when) <= Date.now() + 60000) fail('INVALID_ARGUMENTS', 'A nova data precisa estar no futuro.', 400, { field: 'publishAt' });
  const { p, account, ctx } = remoteContext(pub, state);
  if (!p.capabilitiesOf(account.scopes).manage) fail('PERMISSION_DENIED', 'Esta conta foi conectada sem a permissão de alterar vídeos. Mude a data pelo site da rede.', 403);
  const { remote } = await p.setSchedule(pub, ctx, when);
  let moved = null;
  const result = mutate(actorName(actor), s => {
    const cur = findPub(s, id);
    cur.remote = remote; cur.metadata.publishAt = when; note(cur, actor, 'rescheduled', when);
    moved = cur;
    return { summary: `Data alterada: “${cur.metadata.title}”`, publication: pubView(cur, s, lookups(), { full: true }) };
  });
  followCard(moved);
  return result;
}

/** Modo assistido: o usuário postou pela página da rede e registra isso aqui (com o link, se quiser). */
function markPublished(id, { url } = {}, actor) {
  requireHuman(actor, 'Marcar como publicado');
  let link = null, posted = null;
  if (url) { try { const u = new URL(String(url).trim()); if (!/^https?:$/.test(u.protocol)) throw new Error(); link = u.toString().slice(0, 500); } catch { fail('INVALID_ARGUMENTS', 'O link precisa começar com http:// ou https://.', 400, { field: 'url' }); } }
  const result = mutate(actorName(actor), state => {
    const pub = findPub(state, id);
    // rascunho mandado ao app da rede (TikTok): quem posta é a pessoa, então ela também pode marcar daqui
    const draft = pub.state === 'ready' && pub.remote?.inbox;
    if ((pub.remote?.id && !draft) || pub.state === 'uploading') fail('INVALID_STATE', 'Esta publicação é enviada pelo programa.', 409);
    pub.state = 'published'; pub.publishedAt = iso(); pub.remote = draft ? { ...pub.remote, url: link || pub.remote.url || null, posted: true, checkedAt: iso() } : { url: link, manual: true, checkedAt: iso() }; pub.error = null;
    note(pub, actor, 'published', 'postado manualmente');
    posted = pub;
    return { summary: `Marcada como publicada: “${pub.metadata.title}”`, publication: pubView(pub, state, lookups(), { full: true }), projectId: pub.projectId };
  });
  followCard(posted);
  if (result.projectId) { try { storage.updateProject(result.projectId, { ...(link ? { publishUrl: link } : {}), publishDate: dayKey(new Date()) }); } catch {} }
  return result;
}

/** Tira o registro da lista. Não apaga nada na rede. */
function remove(id, actor) {
  requireHuman(actor, 'Remover uma publicação da lista');
  const result = mutate(actorName(actor), state => {
    const pub = findPub(state, id);
    if (pub.state === 'uploading') fail('INVALID_STATE', 'O envio está em andamento. Cancele antes de remover.', 409);
    // Com a data vencida não dá mais para cancelar (falta a rede confirmar). Se a conta foi desconectada essa
    // confirmação nunca vem, então o registro pode sair da lista: remover não apaga nada na rede.
    if (pub.state === 'scheduled' && !awaitingRemoteConfirmation(pub)) fail('INVALID_STATE', 'O vídeo está agendado na rede. Cancele o agendamento antes de remover.', 409);
    resolveApprovalEntry(pub, 'rejected');
    state.publications = state.publications.filter(x => x.id !== id);
    return { summary: `Publicação removida da lista: “${pub.metadata.title}”` };
  });
  vault.remove(`upload-${id}`);
  try { fs.rmSync(captionFile(id), { force: true }); } catch { /* nada a apagar */ }
  return result;
}

/* ══════════════ Checagem do arquivo antes de enviar ══════════════ */

const qualityJobs = new Map(); // id → checagem em andamento neste processo

/**
 * Passa o arquivo pela mesma inspeção do qa_analyze_export (vídeo válido, duração, quadros pretos, áudio ausente, silêncios,
 * volume e pico) e guarda o resultado na publicação. Nunca impede o envio: é informação para quem aprova.
 * `wait` espera terminar (o agente quer a resposta); sem ele a tela acompanha pelo estado.
 */
async function checkQuality(id, actor, { wait = false } = {}) {
  const pub = findPub(readState(), id);
  if (!pub.source?.file) fail('SOURCE_REQUIRED', 'Escolha o vídeo antes de checar.', 409, { field: 'source' });
  if (!pub.projectId || !pub.source.jobId) fail('QUALITY_UNAVAILABLE', 'A checagem funciona com as exportações do Phanes; este vídeo veio de um arquivo avulso.', 409, { field: 'source' });
  if (!qualityJobs.has(id)) {
    const signature = pub.source.sha256 || `${pub.source.bytes}:${pub.source.mtimeMs}`;
    const store = quality => { try { mutate('sistema', st => { const cur = st.publications.find(x => x.id === id); if (cur) cur.quality = quality; return {}; }, { quiet: true }); } catch { /* a publicação pode ter sido removida */ } };
    const job = (async () => {
      try {
        await null; // o registro "checando" abaixo é gravado antes de qualquer resultado
        const report = await require('../review/qa-service').qaService.analyzeExport(pub.projectId, { jobId: pub.source.jobId, frames: 3 });
        // só o que é do arquivo: os achados da timeline atual não descrevem o que vai ser enviado
        let issues = (report.issues || []).filter(i => /^EXPORT_/.test(String(i.code)) && i.severity !== 'info');
        // o limite geral (-30 LUFS) é de arquivo quebrado; para rede o que importa é soar como os vizinhos do feed:
        // as redes tocam perto de -14 LUFS e o YouTube só abaixa vídeo alto, não aumenta o baixo
        const lufs = Number(report.exportAudio?.integratedLufs);
        if (Number.isFinite(lufs) && lufs < -20 && lufs > -70 && !issues.some(i => i.code === 'EXPORT_TOO_QUIET')) {
          issues.push({ severity: 'warning', code: 'EXPORT_QUIET_FOR_PLATFORM', timeRange: [0, 0],
            message: `Volume de ${lufs.toFixed(1)} LUFS: no ${PROVIDERS.get(pub.provider)?.label || 'feed'} vai soar mais baixo que os outros vídeos (as redes tocam perto de -14 LUFS). Exporte com "Normalizar sonoridade" ou use Equilibrar no mixer.` });
        }
        store({ status: 'done', signature, checkedAt: iso(), errors: issues.filter(i => i.severity === 'error').length, warnings: issues.filter(i => i.severity === 'warning').length,
          issues: issues.slice(0, 12).map(i => ({ severity: i.severity, code: i.code, message: String(i.message).slice(0, 240), at: Number.isFinite(i.timeRange?.[0]) && i.timeRange[1] > i.timeRange[0] ? i.timeRange[0] : null })),
          loudness: report.exportAudio?.integratedLufs ?? null, truePeak: report.exportAudio?.truePeakDbfs ?? null });
      } catch {
        store({ status: 'failed', signature, checkedAt: iso(), message: 'Não foi possível checar o arquivo.' });
      } finally { qualityJobs.delete(id); }
    })();
    qualityJobs.set(id, job);
    try { mutate('sistema', st => { const cur = findPub(st, id); cur.quality = { status: 'running', signature, startedAt: iso() }; return {}; }, { quiet: true }); } catch (err) { qualityJobs.delete(id); throw err; }
  }
  if (wait) await qualityJobs.get(id);
  return { publication: getPublication(id, { full: isHuman(actor) }) };
}

/* ══════════════ Acompanhar em segundo plano ══════════════ */

let background = null;
/**
 * Enquanto o programa está aberto, confirma envios em processamento e agendamentos vencidos.
 * A consulta respeita o intervalo de cinco minutos por vídeo.
 */
function startBackground() {
  if (background) return;
  const tick = async () => {
    try {
      if (readState().publications.some(pub => pub.state === 'processing' || awaitingRemoteConfirmation(pub))) await refresh({}, { kind: 'system', name: 'sistema' });
    } catch { /* tenta de novo no próximo minuto */ }
  };
  background = setInterval(tick, 60 * 1000);
  background.unref?.();
  setTimeout(tick, 5000).unref?.();
}
function stopBackground() { clearInterval(background); background = null; }

/** Miniatura escolhida para a publicação (para a interface mostrar). */
function thumbnailFile(id, variant = null) {
  const pub = readState().publications.find(x => x.id === id);
  const file = variant ? pub?.variants?.list.find(v => v.id === String(variant).toUpperCase())?.thumbnail?.path : pub?.metadata?.thumbnail?.path;
  return file && IMAGE_EXT_RE.test(file) && fs.existsSync(file) ? file : null;
}

/**
 * Ao abrir o servidor: um envio que ficou "enviando" de uma execução anterior não está mais rodando.
 * Fica como falha retomável; o YouTube guarda o que já recebeu e o envio continua dali quando o usuário retomar.
 */
function recoverInterrupted() {
  const stuck = readState().publications.filter(p => p.state === 'uploading' && !uploads.has(p.id));
  if (!stuck.length) return { recovered: 0 };
  mutate('sistema', state => {
    for (const pub of state.publications) {
      if (pub.state !== 'uploading' || uploads.has(pub.id)) continue;
      if (pub.cancelRequested) { pub.state = 'canceled'; pub.cancelRequested = false; pub.upload = null; note(pub, { name: 'sistema' }, 'canceled'); continue; }
      pub.state = 'failed';
      pub.error = { code: 'INTERRUPTED', message: 'O envio parou quando o programa foi fechado. Retome para continuar de onde parou.', retryable: true, at: iso() };
      note(pub, { name: 'sistema' }, 'failed', 'INTERRUPTED');
    }
    return { summary: 'Envios interrompidos marcados para retomar' };
  });
  return { recovered: stuck.length };
}

/** Só para os testes: espera os envios e as checagens deste processo terminarem. */
const idle = async () => {
  while (uploads.size || qualityJobs.size) await Promise.allSettled([...[...uploads.values()].map(j => j.promise), ...qualityJobs.values()]);
};

/* ══════════════ Desempenho (métricas do canal e retenção) ══════════════ */

const analytics = require('./publishing-analytics')({ rootDir: ROOT_DIR, readState, findAccount, provider, tokenFor, fail, atomicWriteJsonSync });
const variants = require('./publishing-variants')({ readState, mutate, findPub, note, pubView, lookups, cleanText, cleanThumbnail, LIMITS, EDITABLE, settleAfterEdit, isHuman, actorName, fail, iso });

module.exports = {
  HUMAN, STATES, STATE_LABEL, ROOT_DIR, PROVIDERS, PublishError,
  overview, listAccounts, listSources, listPublications, getPublication, agenda, revision, projectProgress,
  saveClient, removeClient, startConnect, connectStatus, cancelConnect, disconnect,
  setAccountDefaults, listPlaylists, setSettings,
  defaultsFor, prepare, update, approve, reject, cancel, reschedule, refresh, markPublished, remove, checkQuality,
  channelPerformance: analytics.channelPerformance, videoPerformance: analytics.videoPerformance, retentionFor: analytics.retentionFor, openingHistory: analytics.openingHistory, PERIODS: analytics.PERIODS,
  setVariants: variants.setVariants, startTest: variants.startTest, recordTestResult: variants.recordResult, testHistory: variants.history,
  avatarFile, thumbnailFile, recoverInterrupted, startBackground, stopBackground, fingerprintOf, idle
};
