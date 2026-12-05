'use strict';

/**
 * Instagram (Reels) pela Instagram API com login do Instagram, com o app do próprio usuário (Meta for Developers).
 *
 * Só conta profissional (empresa ou criador de conteúdo). Fluxo de publicação:
 *   1. cria o contêiner REELS com envio retomável (upload_type=resumable) e a legenda;
 *   2. envia o arquivo para rupload.facebook.com (cabeçalhos offset/file_size; retoma do ponto que o servidor confirmar);
 *   3. espera o Instagram processar (status_code FINISHED) e publica (media_publish); o link vem do permalink.
 * O token é o "de longa duração" (60 dias), renovado sozinho quando faltam menos de 7 dias. Não há agendamento na API,
 * e o limite é de 100 publicações pela API em 24 h. Páginas oficiais: developers.facebook.com/docs/instagram-platform
 * (lidas em 2026-11-29). NÃO TESTADO com conta de verdade: só com o servidor falso de scripts/verify/verify-publishing-social.js.
 */

const fsp = require('node:fs/promises');
const S = require('./publishing-social');
const { PublishError, redact } = S;

const ID = 'instagram';
const VERSION = 'v22.0';
const PRODUCTION = Object.freeze({
  auth: 'https://www.instagram.com/oauth/authorize',
  token: 'https://api.instagram.com/oauth/access_token',
  graph: 'https://graph.instagram.com',
  api: `https://graph.instagram.com/${VERSION}`
});
const REDIRECT = Object.freeze({ port: 47812, path: '/callback/' });
const SCOPES = ['instagram_business_basic', 'instagram_business_content_publish'];
const MAX_BYTES = 1024 ** 3, ADVISED_BYTES = 300 * 1024 ** 2;

const settings = () => S.endpointsFor(ID, PRODUCTION, ['auth', 'token', 'graph', 'api']);

/* ══════════════ Erros (formato da Graph API: { error: { code, error_subcode, message } }) ══════════════ */

function apiError(res) {
  const e = res.json?.error || {}, code = Number(e.code) || 0, sub = Number(e.error_subcode) || 0;
  const reason = [code || null, sub || null].filter(Boolean).join('/');
  if (code === 190 || res.status === 401) return new PublishError('TOKEN_EXPIRED', 'A conexão com o Instagram expirou ou foi revogada. Conecte a conta de novo.', { status: 401, reason });
  if (sub === 2207042 || code === 9) return new PublishError('UPLOAD_LIMIT', 'A conta atingiu o limite de 100 publicações pela API em 24 horas. Tente de novo mais tarde.', { status: 429, retryable: true, reason });
  if ([4, 17, 32, 613].includes(code) || res.status === 429) return new PublishError('RATE_LIMITED', 'O Instagram pediu para esperar: muitos pedidos em pouco tempo. Tente de novo em alguns minutos.', { status: 429, retryable: true, reason });
  if (sub === 2207026 || sub === 2207009) return new PublishError('INVALID_FILE', 'O Instagram não aceitou o vídeo. Exporte em MP4 (H.264, AAC), vertical, entre 3 s e 15 min.', { status: 400, field: 'source', reason });
  if (sub === 2207004 || sub === 2207005) return new PublishError('INVALID_FILE', 'O arquivo é grande demais para o Instagram. Exporte com menos bitrate.', { status: 400, field: 'source', reason });
  if (code === 10 || code === 200 || res.status === 403) return new PublishError('PERMISSION_DENIED', 'A conta não deu a permissão de publicar (instagram_business_content_publish). Conecte de novo e aceite todas as permissões.', { status: 403, reason });
  if (code === 100 && /caption/i.test(String(e.message || ''))) return new PublishError('INVALID_METADATA', 'O Instagram recusou a legenda. Revise e tente de novo.', { status: 400, field: 'description', reason });
  if (res.status === 404) return new PublishError('REMOTE_NOT_FOUND', 'O post não existe mais no Instagram.', { status: 404, reason });
  if (res.status >= 500 || e.is_transient) return new PublishError('PROVIDER_UNAVAILABLE', 'O Instagram está fora do ar ou instável. Tente de novo em alguns minutos.', { status: 503, retryable: true, reason });
  return new PublishError('PROVIDER_ERROR', `O Instagram recusou o pedido${e.message ? ` (${redact(e.message)})` : ` (HTTP ${res.status})`}.`, { status: 502, reason });
}
function oauthError(res) {
  const msg = String(res.json?.error_message || res.json?.error?.message || res.json?.error_description || '');
  if (/redirect/i.test(msg)) return new PublishError('CLIENT_INVALID', `Cadastre no seu app da Meta (Instagram › Login com Instagram › URIs de redirecionamento) exatamente: http://127.0.0.1:${REDIRECT.port}${REDIRECT.path}`, { status: 400 });
  if (/client|app id|secret/i.test(msg) || res.status === 400 && /OAuthException/.test(String(res.json?.error_type || res.json?.error?.type || ''))) return new PublishError('CLIENT_INVALID', 'A Meta recusou o ID do app do Instagram ou a chave secreta. Confira os dois no painel do app.', { status: 400 });
  if (res.status >= 500) return new PublishError('PROVIDER_UNAVAILABLE', 'O Instagram não respondeu ao pedido de autorização. Tente de novo em instantes.', { status: 503, retryable: true });
  return new PublishError('OAUTH_ERROR', `O Instagram recusou a autorização${msg ? ` (${redact(msg)})` : ''}.`, { status: 400 });
}

/* ══════════════ OAuth (sem PKCE; o código curto vira um token de 60 dias) ══════════════ */

const scopesOf = value => (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/)).map(String).filter(Boolean);
const longToken = (json, scopes) => ({
  accessToken: json.access_token,
  refreshToken: json.access_token, // o Instagram não tem refresh token: o próprio token longo é renovado
  expiresAt: Date.now() + Math.max(3600, Number(json.expires_in) || 60 * 86400) * 1000,
  scopes
});
const oauth = {
  redirect: REDIRECT,
  requiresSecret: true,
  /** Renova com folga: o token longo só renova enquanto vale (e depois de 24 h de vida). */
  refreshMarginMs: 7 * 86400 * 1000,
  scopes: () => SCOPES.slice(),
  validateClient({ clientId }) {
    const id = String(clientId || '').trim();
    if (!id) throw new PublishError('CLIENT_INVALID', 'Informe o ID do app do Instagram (Meta for Developers › seu app › Instagram › Configurar o login).', { field: 'clientId' });
    if (!/^\d{6,25}$/.test(id)) throw new PublishError('CLIENT_INVALID', 'O ID do app do Instagram é só de números.', { field: 'clientId' });
    return id;
  },
  authorizeUrl({ clientId, redirectUri, scopes, state }) {
    return `${settings().endpoints.auth}?${S.form({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(','), state, enable_fb_login: '0', force_reauth: 'true' })}`;
  },
  async exchange({ clientId, clientSecret, code, redirectUri }) {
    const s = settings();
    const short = await S.request(s.endpoints.token, { method: 'POST', label: 'o Instagram', headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: 30000,
      body: S.form({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', redirect_uri: redirectUri, code: String(code).replace(/#_$/, '') }) });
    const first = Array.isArray(short.json?.data) ? short.json.data[0] : short.json;
    if (short.status !== 200 || !first?.access_token) throw oauthError(short);
    const long = await S.request(`${s.endpoints.graph}/access_token?${S.form({ grant_type: 'ig_exchange_token', client_secret: clientSecret })}`, { label: 'o Instagram', timeoutMs: 30000, headers: { authorization: `Bearer ${first.access_token}` } });
    if (long.status !== 200 || !long.json?.access_token) throw oauthError(long);
    return { ...longToken(long.json, scopesOf(first.permissions)), userId: first.user_id ? String(first.user_id) : undefined };
  },
  async refresh({ refreshToken }) {
    const res = await S.request(`${settings().endpoints.graph}/refresh_access_token?${S.form({ grant_type: 'ig_refresh_token' })}`, { label: 'o Instagram', timeoutMs: 30000, headers: { authorization: `Bearer ${refreshToken}` } });
    if (res.status === 400 || res.status === 401) throw new PublishError('TOKEN_EXPIRED', 'A conexão com o Instagram expirou (o token dura 60 dias sem uso). Conecte a conta de novo.', { status: 401 });
    if (res.status !== 200 || !res.json?.access_token) throw oauthError(res);
    return longToken(res.json, []);
  },
  /** O Instagram não tem revogação pela API: o acesso sai pelo app (Configurações › Apps e sites). */
  async revoke() { return false; }
};

const capabilitiesOf = scopes => {
  const has = s => (scopes || []).includes(s);
  return { upload: has('instagram_business_content_publish'), read: has('instagram_business_basic'), manage: false, analytics: false };
};

/* ══════════════ Conta ══════════════ */

const api = path => `${settings().endpoints.api}${path}`;
const get = (ctx, path, fields, timeoutMs = 30000) => S.authed(ctx, `${api(path)}?${S.form({ fields })}`, { timeoutMs, label: 'o Instagram' });
const post = (ctx, path, body, timeoutMs = 60000) => S.authed(ctx, api(path), { method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body), timeoutMs, label: 'o Instagram' });

async function describeAccount(ctx) {
  const res = await get(ctx, '/me', 'user_id,username,name,profile_picture_url,account_type');
  if (res.status !== 200) throw apiError(res);
  const me = res.json || {};
  const kind = String(me.account_type || '').toUpperCase();
  if (kind && !['BUSINESS', 'MEDIA_CREATOR', 'CREATOR'].includes(kind)) throw new PublishError('NOT_PROFESSIONAL', 'Esta conta do Instagram é pessoal. A API só publica em conta profissional: mude em Configurações › Tipo de conta e conecte de novo.', { status: 409 });
  const username = me.username ? String(me.username) : null;
  return {
    remoteId: String(me.user_id || me.id || ''),
    title: String(me.name || username || 'Instagram'),
    handle: username ? `@${username}` : null,
    avatarUrl: me.profile_picture_url || null,
    url: username ? `https://www.instagram.com/${encodeURIComponent(username)}/` : null,
    longUploads: null
  };
}
const fetchAvatar = url => S.fetchAvatarFrom(url, /(^|\.)(cdninstagram\.com|fbcdn\.net)$/, settings().sandbox);

/* ══════════════ Checagem ══════════════ */

function validate(pub, account) {
  return S.shortValidate(pub, account, { label: 'Instagram', captionMax: 2200, hashtagMax: 30, minSeconds: 3, maxSeconds: 15 * 60, maxBytes: MAX_BYTES, advisedBytes: ADVISED_BYTES });
}

/* ══════════════ Envio ══════════════ */

function assertUploadUri(uri) {
  let good = false;
  try { const u = new URL(uri); good = settings().sandbox ? S.isLoopbackUrl(uri) : u.protocol === 'https:' && u.hostname === 'rupload.facebook.com'; } catch { /* inválido */ }
  if (!good) throw new PublishError('PROVIDER_ERROR', 'O Instagram devolveu um endereço de envio inesperado. O envio foi interrompido por segurança.', { status: 502 });
  return uri;
}

/** Quanto o servidor de envio já guardou (GET no endereço do contêiner). null se não souber. */
async function uploadedBytes(ctx, uri) {
  try {
    const res = await S.authed(ctx, uri, { timeoutMs: 30000, label: 'o Instagram' }, 'OAuth');
    const n = Number(res.json?.offset ?? res.json?.bytes_received);
    return res.status === 200 && Number.isFinite(n) ? n : null;
  } catch { return null; }
}

/** Envia o arquivo a partir de `offset` em um pedido só, em fluxo; queda de rede retoma do que o servidor confirmar. */
async function uploadFile(ctx, uri, video) {
  const s = settings();
  let offset = 0;
  for (let attempt = 0; ; attempt++) {
    if (ctx.signal?.aborted) throw S.canceled();
    const handle = await fsp.open(video.file, 'r');
    let res = null, failed = null;
    try {
      const token = await ctx.token();
      res = await S.request(uri, { method: 'POST', label: 'o Instagram', signal: ctx.signal, timeoutMs: 30 * 60 * 1000, duplex: 'half',
        headers: { authorization: `OAuth ${token}`, offset: String(offset), file_size: String(video.total), 'content-type': 'application/octet-stream' },
        body: S.streamBody(handle, offset, video.total - 1, n => ctx.onProgress?.(Math.min(video.total, offset + n), video.total)) });
    } catch (err) { if (err.code !== 'NETWORK') throw err; failed = err; }
    finally { await handle.close().catch(() => {}); }
    if (res && res.status === 200 && res.json?.success !== false) { ctx.onProgress?.(video.total, video.total); return; }
    if (res && ![408, 429, 500, 502, 503, 504].includes(res.status)) throw apiError(res);
    if (attempt >= 4) throw failed || new PublishError('PROVIDER_UNAVAILABLE', 'O Instagram está instável e não recebeu o vídeo. Tente de novo depois.', { status: 503, retryable: true });
    await S.sleep(Math.min(30000, s.retryBaseMs * 2 ** attempt), ctx.signal);
    const got = await uploadedBytes(ctx, uri);
    offset = got !== null && got <= video.total ? got : 0;
    if (offset >= video.total) return;
  }
}

/** Espera o Instagram terminar de processar o contêiner (até ~10 min). */
async function waitContainer(ctx, containerId) {
  const s = settings();
  const deadline = Date.now() + (s.sandbox ? 20000 : 10 * 60 * 1000);
  for (;;) {
    const res = await get({ ...ctx, signal: undefined }, `/${encodeURIComponent(containerId)}`, 'status_code,status');
    if (res.status !== 200) throw apiError(res);
    const code = String(res.json?.status_code || '');
    if (code === 'FINISHED' || code === 'PUBLISHED') return code;
    if (code === 'ERROR') throw new PublishError('INVALID_FILE', `O Instagram não conseguiu processar o vídeo${res.json?.status ? ` (${redact(res.json.status)})` : ''}. Exporte em MP4 vertical (H.264, AAC) e tente de novo.`, { status: 400, field: 'source' });
    if (code === 'EXPIRED') throw new PublishError('SESSION_EXPIRED', 'O envio ao Instagram expirou antes de ser publicado. Envie de novo.', { status: 409, retryable: true });
    if (Date.now() > deadline) throw new PublishError('PROVIDER_ERROR', 'O Instagram ainda está processando o vídeo. Tente de novo em alguns minutos: o envio continua de onde parou.', { status: 503, retryable: true });
    await S.sleep(s.pollMs || 4000);
  }
}

async function mediaInfo(ctx, mediaId) {
  const res = await get(ctx, `/${encodeURIComponent(mediaId)}`, 'permalink,shortcode,like_count,comments_count,media_product_type,timestamp');
  if (res.status !== 200) throw apiError(res);
  return res.json || {};
}
const remoteOf = (mediaId, info) => ({
  id: String(mediaId), url: info.permalink || null, studioUrl: 'https://business.facebook.com/latest/content_calendar', privacy: 'public', publishAt: null,
  uploadStatus: 'processed', processing: 'succeeded', checkedAt: new Date().toISOString(),
  ...(info.like_count != null || info.comments_count != null ? { stats: { views: null, likes: Number(info.like_count) || 0, comments: Number(info.comments_count) || 0 } } : {})
});

/**
 * Cria o contêiner, envia, espera e publica. A sessão (contêiner e endereço) fica guardada: um envio interrompido
 * retoma o mesmo contêiner em vez de criar outro (e nunca publica duas vezes o mesmo arquivo).
 */
async function send(pub, ctx) {
  const warnings = [];
  const igId = ctx.account?.remoteId;
  if (!igId) throw new PublishError('ACCOUNT_REQUIRED', 'A conta do Instagram desta publicação não está mais conectada.', { status: 409 });
  const video = await S.videoFile(pub);
  let session = await ctx.session.get();
  if (!(session?.containerId && session.signature === video.signature && session.igId === igId)) session = null;
  if (!session) {
    const res = await post(ctx, `/${encodeURIComponent(igId)}/media`, { media_type: 'REELS', upload_type: 'resumable', caption: S.caption(pub).slice(0, 2200), share_to_feed: true });
    if (res.status !== 200 || !res.json?.id) throw apiError(res);
    session = { containerId: String(res.json.id), uri: assertUploadUri(String(res.json.uri || '')), signature: video.signature, igId };
    await ctx.session.set(session);
  }
  if (!session.uploaded) {
    ctx.onProgress?.(0, video.total);
    await uploadFile(ctx, assertUploadUri(session.uri), video);
    session = { ...session, uploaded: true };
    await ctx.session.set(session);
  } else ctx.onProgress?.(video.total, video.total);
  const status = await waitContainer(ctx, session.containerId);
  let mediaId = session.mediaId;
  if (!mediaId && status !== 'PUBLISHED') {
    const res = await post({ ...ctx, signal: undefined }, `/${encodeURIComponent(igId)}/media_publish`, { creation_id: session.containerId });
    if (res.status !== 200 || !res.json?.id) throw apiError(res);
    mediaId = String(res.json.id);
    await ctx.session.set({ ...session, mediaId });
  }
  if (!mediaId) throw new PublishError('PROVIDER_ERROR', 'O Instagram publicou, mas não devolveu o post. Confira no app.', { status: 502 });
  await ctx.session.clear();
  let info = {};
  try { info = await mediaInfo({ ...ctx, signal: undefined }, mediaId); } catch { warnings.push({ code: 'LINK_PENDING', field: 'source', message: 'Publicado. O link do post ainda não veio: use Atualizar em instantes.' }); }
  return { remote: remoteOf(mediaId, info), warnings };
}

async function check(pub, ctx) {
  try {
    const info = await mediaInfo(ctx, pub.remote.id);
    return { remote: { ...pub.remote, ...remoteOf(pub.remote.id, info) } };
  } catch (err) {
    if (err.code === 'REMOTE_NOT_FOUND') return { remote: { ...pub.remote, missing: true, checkedAt: new Date().toISOString() } };
    throw err;
  }
}

module.exports = {
  id: ID,
  label: 'Instagram',
  mode: 'api',
  shortForm: true,
  thumbnails: false,
  options: [],
  nativeScheduling: false,
  links: [{ label: 'Instagram', url: 'https://www.instagram.com/' }, { label: 'Meta Business Suite', url: 'https://business.facebook.com/latest/home' }],
  limits: { captionChars: 2200, hashtags: 30, maxBytes: MAX_BYTES },
  privacyOptions: ['public'],
  categories: [],
  revokeHint: 'Remova o acesso no Instagram: Configurações › Apps e sites.',
  setup: {
    console: 'https://developers.facebook.com/apps/',
    consoleLabel: 'Meta for Developers',
    clientLabel: 'ID do app do Instagram',
    secretLabel: 'Chave secreta do app do Instagram',
    permissions: false,
    redirectUri: `http://127.0.0.1:${REDIRECT.port}${REDIRECT.path}`,
    steps: [
      'Sua conta do Instagram precisa ser profissional (empresa ou criador de conteúdo).',
      'Em developers.facebook.com, crie um app do tipo Empresa e adicione o produto Instagram › API com login do Instagram.',
      `Em Configurar o login de empresas, cadastre a URI de redirecionamento: http://127.0.0.1:${REDIRECT.port}${REDIRECT.path}`,
      'Em Funções do app, adicione a sua conta do Instagram como testadora e aceite o convite no Instagram.',
      'Cole aqui o ID e a chave secreta do app do Instagram (não os do app da Meta).'
    ],
    notes: ['O token vale 60 dias e é renovado sozinho quando o programa é usado.', 'O Instagram não agenda pela API; o limite é de 100 publicações em 24 h.']
  },
  note: 'Com a conta profissional conectada, o Reel vai direto para o perfil.',
  texts: pub => [{ id: 'caption', label: 'Legenda', value: S.caption(pub) }],
  oauth, capabilitiesOf, describeAccount, fetchAvatar, validate, send, check,
  settings
};
