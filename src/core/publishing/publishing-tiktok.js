'use strict';

/**
 * TikTok pela Content Posting API, com o app do próprio usuário (TikTok for Developers: Login Kit + Content Posting API).
 *
 * Dois caminhos, escolhidos na "visibilidade":
 *   draft    o vídeo vai para a caixa de entrada do TikTok da pessoa (permissão video.upload); ela abre o app, termina
 *            (som, capa, texto) e posta. Funciona com app ainda não auditado: é o padrão.
 *   private/friends/followers/public  postagem direta (video.publish). App não auditado pelo TikTok só posta como
 *            privado ("só eu"); a lista do que a conta aceita vem de creator_info e é respeitada antes de enviar.
 * Envio do arquivo em blocos (5 a 64 MB; o último leva o resto), depois o estado é consultado até sair da fila.
 * Não há agendamento na API. Páginas oficiais: developers.tiktok.com/doc/content-posting-api-* (lidas em 2026-11-29).
 * NÃO TESTADO com conta de verdade: só com o servidor falso de scripts/verify/verify-publishing-social.js.
 */

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const S = require('./publishing-social');
const { PublishError, redact } = S;

const ID = 'tiktok';
const PRODUCTION = Object.freeze({
  auth: 'https://www.tiktok.com/v2/auth/authorize/',
  token: 'https://open.tiktokapis.com/v2/oauth/token/',
  revoke: 'https://open.tiktokapis.com/v2/oauth/revoke/',
  api: 'https://open.tiktokapis.com/v2'
});
const REDIRECT = Object.freeze({ port: 47811, path: '/callback/' });
const SCOPES = ['user.info.basic', 'video.upload', 'video.publish'];
const MIN_CHUNK = 5 * 1024 * 1024, MAX_CHUNK = 64 * 1024 * 1024, DEFAULT_CHUNK = 16 * 1024 * 1024;
const MAX_BYTES = 4 * 1024 ** 3;
const PRIVACY_API = { private: 'SELF_ONLY', friends: 'MUTUAL_FOLLOW_FRIENDS', followers: 'FOLLOWER_OF_CREATOR', public: 'PUBLIC_TO_EVERYONE' };
const PRIVACY_BACK = Object.fromEntries(Object.entries(PRIVACY_API).map(([k, v]) => [v, k]));

const settings = () => S.endpointsFor(ID, PRODUCTION, ['auth', 'token', 'api']);
const isTikTokHost = host => /(^|\.)tiktokapis\.com$/.test(host);

/* ══════════════ Erros ══════════════ */

const API_ERRORS = {
  access_token_invalid: ['TOKEN_EXPIRED', 'A conexão com o TikTok expirou ou foi revogada. Conecte a conta de novo.', 401],
  scope_not_authorized: ['PERMISSION_DENIED', 'A conta não deu a permissão necessária para isso. Conecte de novo e aceite todas as permissões.', 403],
  scope_permission_missed: ['PERMISSION_DENIED', 'O seu app do TikTok não tem a Content Posting API ativada para esta permissão. Ative em developers.tiktok.com › seu app › Produtos.', 403],
  rate_limit_exceeded: ['RATE_LIMITED', 'O TikTok pediu para esperar: muitos pedidos em pouco tempo. Tente de novo em alguns minutos.', 429, true],
  spam_risk_too_many_posts: ['UPLOAD_LIMIT', 'A conta atingiu o limite de postagens do TikTok por hoje. Tente amanhã.', 429, true],
  spam_risk_too_many_pending_share: ['UPLOAD_LIMIT', 'Há rascunhos demais esperando na caixa de entrada do TikTok. Poste ou apague alguns no app e tente de novo.', 429, true],
  spam_risk_user_banned_from_posting: ['PERMISSION_DENIED', 'O TikTok bloqueou postagens desta conta por enquanto.', 403],
  reached_active_user_cap: ['UPLOAD_LIMIT', 'O seu app do TikTok atingiu o limite diário de contas que podem postar por ele.', 429, true],
  unaudited_client_can_only_post_to_private_accounts: ['PRIVACY_NOT_ALLOWED', 'O seu app do TikTok ainda não foi auditado: por ele, só dá para postar como privado ou mandar como rascunho para o app.', 403],
  privacy_level_option_mismatch: ['PRIVACY_NOT_ALLOWED', 'Esta conta não aceita essa visibilidade. Escolha outra.', 400],
  file_format_check_failed: ['INVALID_FILE', 'O TikTok não aceitou o arquivo. Exporte em MP4 (H.264) e tente de novo.', 400],
  duration_check_failed: ['VIDEO_TOO_LONG', 'O vídeo passa da duração que esta conta pode postar.', 400],
  frame_rate_check_failed: ['INVALID_FILE', 'O TikTok não aceitou a taxa de quadros do vídeo (use 23 a 60 qps).', 400],
  picture_size_check_failed: ['INVALID_FILE', 'O TikTok não aceitou a resolução do vídeo (mínimo 360 px).', 400],
  invalid_params: ['PROVIDER_ERROR', 'O TikTok recusou os dados do envio.', 400]
};
function apiError(res) {
  const code = String(res.json?.error?.code || '');
  const known = API_ERRORS[code];
  if (known) return new PublishError(known[0], known[1], { status: known[2], retryable: known[3] === true, reason: code });
  if (res.status === 401) return new PublishError('TOKEN_EXPIRED', API_ERRORS.access_token_invalid[1], { status: 401, reason: code });
  if (res.status === 429) return new PublishError('RATE_LIMITED', API_ERRORS.rate_limit_exceeded[1], { status: 429, retryable: true, reason: code });
  if (res.status >= 500) return new PublishError('PROVIDER_UNAVAILABLE', 'O TikTok está fora do ar ou instável. Tente de novo em alguns minutos.', { status: 503, retryable: true, reason: code });
  return new PublishError('PROVIDER_ERROR', `O TikTok recusou o pedido${code ? ` (${redact(code)})` : ` (HTTP ${res.status})`}.`, { status: 502, reason: code });
}
const ok = res => res.status === 200 && (!res.json?.error?.code || res.json.error.code === 'ok');
function oauthError(res) {
  const code = String(res.json?.error || '');
  if (code === 'invalid_grant') return new PublishError('TOKEN_EXPIRED', 'A autorização do TikTok expirou ou foi revogada. Conecte a conta de novo.', { status: 401, reason: code });
  if (code === 'invalid_client') return new PublishError('CLIENT_INVALID', 'O TikTok recusou a chave do app (Client key) ou o segredo (Client secret). Confira os dois em developers.tiktok.com.', { status: 400, reason: code });
  if (code === 'invalid_request' && /redirect/i.test(String(res.json?.error_description || ''))) return new PublishError('CLIENT_INVALID', `Cadastre no seu app do TikTok (Login Kit › Desktop › Redirect URI) exatamente: http://127.0.0.1:${REDIRECT.port}${REDIRECT.path}`, { status: 400, reason: code });
  if (res.status >= 500) return new PublishError('PROVIDER_UNAVAILABLE', 'O TikTok não respondeu ao pedido de autorização. Tente de novo em instantes.', { status: 503, retryable: true });
  return new PublishError('OAUTH_ERROR', `O TikTok recusou a autorização${code ? ` (${redact(code)})` : ''}.`, { status: 400, reason: code });
}

/* ══════════════ OAuth (Login Kit para desktop: PKCE com o desafio em hexadecimal) ══════════════ */

function tokenSet(json) {
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + Math.max(60, Number(json.expires_in) || 86400) * 1000,
    scopes: String(json.scope || '').split(/[\s,]+/).filter(Boolean),
    openId: json.open_id || undefined
  };
}
const oauth = {
  redirect: REDIRECT,
  requiresSecret: true,
  scopes: () => SCOPES.slice(),
  /** O Login Kit para desktop pede o SHA-256 do verificador em hexadecimal (não em base64url como o Google). */
  challenge: verifier => crypto.createHash('sha256').update(verifier).digest('hex'),
  validateClient({ clientId }) {
    const id = String(clientId || '').trim();
    if (!id) throw new PublishError('CLIENT_INVALID', 'Informe a Client key do seu app no TikTok for Developers.', { field: 'clientId' });
    if (!/^[A-Za-z0-9]{8,40}$/.test(id)) throw new PublishError('CLIENT_INVALID', 'Essa não parece uma Client key do TikTok (letras e números, sem espaços).', { field: 'clientId' });
    return id;
  },
  authorizeUrl({ clientId, redirectUri, scopes, challenge, state }) {
    return `${settings().endpoints.auth}?${S.form({ client_key: clientId, response_type: 'code', scope: scopes.join(','), redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256' })}`;
  },
  async exchange({ clientId, clientSecret, code, verifier, redirectUri }) {
    const res = await S.request(settings().endpoints.token, { method: 'POST', label: 'o TikTok', headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: 30000,
      body: S.form({ client_key: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: verifier }) });
    if (res.status !== 200 || !res.json?.access_token) throw oauthError(res);
    return tokenSet(res.json);
  },
  async refresh({ clientId, clientSecret, refreshToken }) {
    const res = await S.request(settings().endpoints.token, { method: 'POST', label: 'o TikTok', headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: 30000,
      body: S.form({ client_key: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }) });
    if (res.status !== 200 || !res.json?.access_token) throw oauthError(res);
    return tokenSet(res.json);
  },
  /** Revoga a autorização (o TikTok pede o token de acesso e as credenciais do app). */
  async revoke(_refreshToken, secret = {}) {
    if (!secret.accessToken || !secret.clientId) return false;
    try {
      const res = await S.request(settings().endpoints.revoke, { method: 'POST', label: 'o TikTok', headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: 20000,
        body: S.form({ client_key: secret.clientId, client_secret: secret.clientSecret, token: secret.accessToken }) });
      return res.status === 200 && !res.json?.error;
    } catch { return false; }
  }
};

const capabilitiesOf = scopes => {
  const has = s => (scopes || []).includes(s);
  return { upload: has('video.upload') || has('video.publish'), draft: has('video.upload'), direct: has('video.publish'), read: has('user.info.basic'), manage: false, analytics: false };
};

/* ══════════════ Conta ══════════════ */

const api = path => `${settings().endpoints.api}${path}`;
const postJson = (ctx, path, body, timeoutMs = 30000) => S.authed(ctx, api(path), { method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body || {}), timeoutMs, label: 'o TikTok' });

async function creatorInfo(ctx) {
  const res = await postJson(ctx, '/post/publish/creator_info/query/', {});
  if (!ok(res)) throw apiError(res);
  return res.json?.data || {};
}

async function describeAccount(ctx) {
  const res = await S.authed(ctx, `${api('/user/info/')}?${S.form({ fields: 'open_id,avatar_url,display_name' })}`, { timeoutMs: 30000, label: 'o TikTok' });
  if (!ok(res)) throw apiError(res);
  const user = res.json?.data?.user || {};
  if (!user.open_id) throw new PublishError('PROVIDER_ERROR', 'O TikTok não devolveu a conta autorizada.', { status: 502 });
  // o @ só vem de creator_info (permissão de postar direto); sem ela a conta fica só com o nome
  let creator = null;
  try { creator = await creatorInfo(ctx); } catch { /* sem video.publish: segue sem o @ */ }
  const username = creator?.creator_username ? String(creator.creator_username).replace(/^@/, '') : null;
  return {
    remoteId: String(user.open_id),
    title: String(creator?.creator_nickname || user.display_name || 'TikTok'),
    handle: username ? `@${username}` : null,
    avatarUrl: user.avatar_url || creator?.creator_avatar_url || null,
    url: username ? `https://www.tiktok.com/@${encodeURIComponent(username)}` : null,
    longUploads: null
  };
}
const fetchAvatar = url => S.fetchAvatarFrom(url, /(^|\.)(tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|ibyteimg\.com)$/, settings().sandbox);

/* ══════════════ Checagem ══════════════ */

function validate(pub, account) {
  const out = S.shortValidate(pub, account, { label: 'TikTok', captionMax: 2200, minSeconds: 3, maxSeconds: 60 * 60, maxBytes: MAX_BYTES });
  const m = pub.metadata || {};
  if (account) {
    const caps = capabilitiesOf(account.scopes);
    const privacy = m.privacy || 'draft';
    if (privacy === 'draft' && !caps.draft) out.errors.push({ code: 'PERMISSION_MISSING', field: 'privacy', message: 'Esta conta não deu a permissão de mandar rascunhos (video.upload). Conecte de novo ou poste direto.' });
    if (privacy !== 'draft' && !caps.direct) out.errors.push({ code: 'PERMISSION_MISSING', field: 'privacy', message: 'Esta conta não deu a permissão de postar direto (video.publish). Mande como rascunho para o app ou conecte de novo.' });
    if (privacy === 'draft') out.warnings.push({ code: 'TIKTOK_DRAFT', field: 'privacy', message: 'Vai como rascunho: o TikTok avisa no celular e você termina e posta pelo app.' });
  }
  return out;
}

/* ══════════════ Envio ══════════════ */

/** Blocos como o TikTok pede: de 5 a 64 MB, o último leva o resto (até 128 MB); arquivo menor que 5 MB vai inteiro. */
function chunkPlan(total) {
  const tuned = settings().chunkBytes;
  let size = tuned || DEFAULT_CHUNK;
  if (!tuned) size = Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, size));
  if (total <= (tuned || MIN_CHUNK)) return { size: total, count: 1 };
  const count = Math.max(1, Math.floor(total / size));
  return { size, count };
}

function assertUploadUrl(uri) {
  let good = false;
  try { const u = new URL(uri); good = settings().sandbox ? S.isLoopbackUrl(uri) : u.protocol === 'https:' && isTikTokHost(u.hostname); } catch { /* inválido */ }
  if (!good) throw new PublishError('PROVIDER_ERROR', 'O TikTok devolveu um endereço de envio inesperado. O envio foi interrompido por segurança.', { status: 502 });
  return uri;
}

async function uploadChunks(ctx, uploadUrl, { file, total }, plan) {
  const s = settings();
  const handle = await fsp.open(file, 'r');
  try {
    for (let i = 0; i < plan.count; i++) {
      const start = i * plan.size, end = i === plan.count - 1 ? total - 1 : start + plan.size - 1;
      const length = end - start + 1;
      for (let attempt = 0; ; attempt++) {
        if (ctx.signal?.aborted) throw S.canceled();
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        if (bytesRead !== length) throw new PublishError('FILE_MISSING', 'O arquivo do vídeo mudou durante o envio. Exporte de novo e reenvie.', { status: 409, field: 'source' });
        let res = null, failed = null;
        try {
          // o endereço de envio já é assinado: não leva o token da conta
          res = await S.request(uploadUrl, { method: 'PUT', label: 'o TikTok', signal: ctx.signal, timeoutMs: 10 * 60 * 1000, body: buffer,
            headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${start}-${end}/${total}` } });
        } catch (err) { if (err.code !== 'NETWORK') throw err; failed = err; }
        if (res && (res.status === 201 || res.status === 206 || res.status === 200)) { ctx.onProgress?.(end + 1, total); break; }
        if (res && ![408, 429, 500, 502, 503, 504].includes(res.status)) throw apiError(res);
        if (attempt >= 4) throw failed || new PublishError('PROVIDER_UNAVAILABLE', 'O TikTok está instável e não recebeu o vídeo. Tente de novo depois.', { status: 503, retryable: true });
        await S.sleep(Math.min(30000, s.retryBaseMs * 2 ** attempt), ctx.signal);
      }
    }
  } finally { await handle.close().catch(() => {}); }
}

/** Estado remoto a partir de status/fetch. */
function remoteOf(pub, data, { publishId, inbox, handle }) {
  const status = String(data?.status || 'PROCESSING_UPLOAD');
  const postId = Array.isArray(data?.publicaly_available_post_id) ? data.publicaly_available_post_id[0] : data?.publicly_available_post_id?.[0];
  const user = handle ? String(handle).replace(/^@/, '') : null;
  const remote = {
    id: publishId,
    url: postId && user ? `https://www.tiktok.com/@${encodeURIComponent(user)}/video/${encodeURIComponent(postId)}` : null,
    studioUrl: 'https://www.tiktok.com/tiktokstudio/content',
    privacy: inbox ? null : (pub.metadata.privacy || 'private'),
    publishAt: null,
    uploadStatus: status === 'FAILED' ? 'failed' : status === 'PROCESSING_UPLOAD' || status === 'PROCESSING_DOWNLOAD' ? 'uploaded' : 'processed',
    processing: status === 'PUBLISH_COMPLETE' || status === 'SEND_TO_USER_INBOX' ? 'succeeded' : status === 'FAILED' ? 'terminated' : 'processing',
    tiktokStatus: status,
    checkedAt: new Date().toISOString()
  };
  if (postId) remote.postId = String(postId);
  if (inbox) { remote.inbox = true; if (status === 'PUBLISH_COMPLETE') remote.posted = true; }
  if (status === 'FAILED') remote.problem = `O TikTok não conseguiu publicar o vídeo${data?.fail_reason ? ` (${redact(data.fail_reason)})` : ''}.`;
  return remote;
}

async function fetchStatus(ctx, publishId) {
  const res = await postJson(ctx, '/post/publish/status/fetch/', { publish_id: publishId });
  if (!ok(res)) throw apiError(res);
  // o id do post é um inteiro de 64 bits: o JSON do JavaScript arredonda, então ele sai do texto da resposta
  const raw = /"publicaly_available_post_id"\s*:\s*\[\s*"?(\d+)/.exec(res.text || '')?.[1];
  return { ...(res.json?.data || {}), ...(raw ? { publicaly_available_post_id: [raw] } : {}) };
}

/** Envia e devolve { remote, warnings, state? }. Rascunho termina como "pronta para postar" (falta a pessoa postar pelo app). */
async function send(pub, ctx) {
  const warnings = [], m = pub.metadata;
  const inbox = (m.privacy || 'draft') === 'draft';
  const video = await S.videoFile(pub);
  const plan = chunkPlan(video.total);
  const source_info = { source: 'FILE_UPLOAD', video_size: video.total, chunk_size: plan.size, total_chunk_count: plan.count };
  let init;
  if (inbox) init = await postJson(ctx, '/post/publish/inbox/video/init/', { source_info });
  else {
    // o que a conta aceita agora (visibilidade e duração): o TikTok exige consultar antes de cada postagem direta
    const creator = await creatorInfo(ctx);
    const wanted = PRIVACY_API[m.privacy] || 'SELF_ONLY';
    const options = Array.isArray(creator.privacy_level_options) ? creator.privacy_level_options : [];
    if (options.length && !options.includes(wanted)) {
      const only = options.map(o => PRIVACY_BACK[o]).filter(Boolean);
      throw new PublishError('PRIVACY_NOT_ALLOWED', only.length === 1 && only[0] === 'private'
        ? 'Por este app, a conta só pode postar como privado (o TikTok ainda não auditou o app). Escolha Privado ou mande como rascunho para o app.'
        : `Esta conta não aceita essa visibilidade agora. Opções: ${only.join(', ')}.`, { status: 400, field: 'privacy' });
    }
    const max = Number(creator.max_video_post_duration_sec) || 0;
    if (max && Number(pub.source.durationSeconds) > max) throw new PublishError('VIDEO_TOO_LONG', `Esta conta posta vídeos de até ${Math.round(max / 60)} min pelo app.`, { status: 400, field: 'source' });
    init = await postJson(ctx, '/post/publish/video/init/', {
      post_info: { title: S.caption(pub).slice(0, 2200), privacy_level: wanted, disable_comment: false, disable_duet: false, disable_stitch: false, is_aigc: m.syntheticMedia === true, brand_content_toggle: false, brand_organic_toggle: false },
      source_info
    });
  }
  if (!ok(init)) throw apiError(init);
  const publishId = String(init.json?.data?.publish_id || '');
  const uploadUrl = assertUploadUrl(String(init.json?.data?.upload_url || ''));
  if (!publishId) throw new PublishError('PROVIDER_ERROR', 'O TikTok não abriu o envio. Tente de novo.', { status: 502, retryable: true });
  ctx.onProgress?.(0, video.total);
  await uploadChunks(ctx, uploadUrl, video, plan);

  // fila do TikTok: espera um pouco pelo resultado; o resto o "Atualizar" consulta depois
  const s = settings(), after = { ...ctx, signal: undefined }, handle = ctx.account?.handle || null;
  let data = {};
  for (let i = 0; i < 40; i++) {
    try { data = await fetchStatus(after, publishId); } catch (err) { if (!err.retryable) throw err; }
    if (['PUBLISH_COMPLETE', 'SEND_TO_USER_INBOX', 'FAILED'].includes(data.status)) break;
    await S.sleep(s.pollMs || 3000);
  }
  const remote = remoteOf(pub, data, { publishId, inbox, handle });
  if (remote.problem) throw new PublishError('REMOTE_REJECTED', remote.problem, { status: 502 });
  if (inbox) {
    warnings.push({ code: 'TIKTOK_DRAFT', field: 'privacy', message: 'O vídeo está no TikTok como rascunho: abra o app no celular (Caixa de entrada) para terminar e postar.' });
    return { remote, warnings, state: 'ready' };
  }
  if (remote.processing !== 'succeeded') warnings.push({ code: 'TIKTOK_PROCESSING', field: 'source', message: 'O TikTok ainda está processando o vídeo. Use Atualizar em instantes para ver o link.' });
  return { remote, warnings };
}

async function check(pub, ctx) {
  const data = await fetchStatus(ctx, pub.remote.id);
  return { remote: { ...pub.remote, ...remoteOf(pub, data, { publishId: pub.remote.id, inbox: pub.remote.inbox === true, handle: ctx.account?.handle || null }) } };
}

module.exports = {
  id: ID,
  label: 'TikTok',
  mode: 'api',
  shortForm: true,
  thumbnails: false,
  options: ['syntheticMedia'],
  nativeScheduling: false,
  links: [{ label: 'TikTok Studio', url: 'https://www.tiktok.com/tiktokstudio/upload' }],
  limits: { captionChars: 2200, maxBytes: MAX_BYTES },
  privacyOptions: ['draft', 'private', 'friends', 'followers', 'public'],
  defaultPrivacy: 'draft',
  categories: [],
  revokeHint: 'Remova o acesso no app do TikTok: Configurações › Segurança › Apps e serviços.',
  setup: {
    console: 'https://developers.tiktok.com/apps',
    consoleLabel: 'TikTok for Developers',
    clientLabel: 'Client key',
    secretLabel: 'Client secret',
    permissions: false,
    redirectUri: `http://127.0.0.1:${REDIRECT.port}${REDIRECT.path}`,
    steps: [
      'Em developers.tiktok.com, crie um app e adicione os produtos Login Kit e Content Posting API.',
      `Em Login Kit › Desktop, cadastre o Redirect URI: http://127.0.0.1:${REDIRECT.port}${REDIRECT.path}`,
      'Peça as permissões user.info.basic, video.upload e video.publish e ative Direct Post na Content Posting API.',
      'Cole aqui a Client key e o Client secret do app.'
    ],
    notes: ['Sem a auditoria do TikTok o app só posta como privado; mandar como rascunho para o app funciona desde já.', 'O TikTok não agenda pela API.']
  },
  note: 'Com a conta conectada o vídeo vai direto: como rascunho na caixa de entrada do TikTok (você termina pelo app) ou postado, conforme o que o seu app tem liberado.',
  texts: pub => [{ id: 'caption', label: 'Legenda', value: S.caption(pub) }],
  oauth, capabilitiesOf, describeAccount, fetchAvatar, validate, send, check,
  settings, chunkPlan
};
