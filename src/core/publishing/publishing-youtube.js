'use strict';

/**
 * Provedor do YouTube (YouTube Data API v3), conforme a documentação oficial lida em 2026-11-17:
 *   - OAuth 2.0 de app instalado: navegador do sistema, retorno em http://127.0.0.1:<porta> e PKCE (S256);
 *   - videos.insert com upload retomável (blocos múltiplos de 256 KB, retomada em 500/502/503/504, sessão expirada = 404);
 *   - agendamento nativo: status.publishAt com privacyStatus=private (o vídeo vira público sozinho na data);
 *   - thumbnails.set para a miniatura; videos.list para consultar; videos.update para tirar ou mudar o agendamento;
 *   - captions.insert para a faixa de legendas (SRT), playlists.list e playlistItems.insert para as playlists;
 *   - YouTube Analytics API (reports.query) para as métricas do canal e a curva de retenção de cada vídeo
 *     (lida em 2026-11-18: não existem métricas de impressões nem de taxa de cliques da miniatura nessa API).
 *
 * Este módulo só fala com a rede. Quem guarda tokens, registra publicações e exige a aprovação é src/core/publishing/publishing.js.
 * Nenhum segredo sai daqui em mensagem de erro: todo texto vindo da rede passa por redact().
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ID = 'youtube';
const CHUNK_UNIT = 256 * 1024;
const DEFAULT_CHUNK = 32 * CHUNK_UNIT; // 8 MB
const MAX_BYTES = 256 * 1024 * 1024 * 1024;
const LONG_UPLOAD_SECONDS = 15 * 60;
const MAX_SECONDS = 12 * 3600;
const LIMITS = { title: 100, descriptionBytes: 5000, tagsChars: 500, thumbnailBytes: 50 * 1024 * 1024, thumbnailAdvisedBytes: 2 * 1024 * 1024 };

const SCOPE = {
  upload: 'https://www.googleapis.com/auth/youtube.upload',
  readonly: 'https://www.googleapis.com/auth/youtube.readonly',
  manage: 'https://www.googleapis.com/auth/youtube.force-ssl',
  full: 'https://www.googleapis.com/auth/youtube',
  analytics: 'https://www.googleapis.com/auth/yt-analytics.readonly'
};

const PRODUCTION = Object.freeze({
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  api: 'https://www.googleapis.com/youtube/v3',
  upload: 'https://www.googleapis.com/upload/youtube/v3',
  analytics: 'https://youtubeanalytics.googleapis.com/v2'
});
/** Endereços sem os quais o servidor de teste não vale; os demais, se faltarem, apontam para lugar nenhum (nunca para o Google). */
const SANDBOX_REQUIRED = ['auth', 'token', 'revoke', 'api', 'upload'];
const NOWHERE = 'http://127.0.0.1:9/sem-endereco';

const isLoopbackUrl = value => { try { const u = new URL(value); return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname); } catch { return false; } };

/**
 * Endereços da API. Para os testes automáticos, CREATIVE_STUDIO_PUBLISH_ENDPOINTS pode apontar para um servidor falso,
 * mas só neste computador (127.0.0.1): uma variável de ambiente nunca consegue desviar tokens para outra máquina.
 */
function settings() {
  const raw = process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS;
  if (raw) {
    try {
      const parsed = JSON.parse(raw), mine = parsed?.[ID];
      if (mine && SANDBOX_REQUIRED.every(k => isLoopbackUrl(mine[k]))) {
        const t = parsed.tuning || {};
        const chunk = Number(t.chunkBytes);
        return {
          endpoints: Object.fromEntries(Object.keys(PRODUCTION).map(k => [k, isLoopbackUrl(mine[k]) ? String(mine[k]).replace(/\/+$/, '') : NOWHERE])),
          sandbox: true,
          chunkBytes: Number.isFinite(chunk) && chunk >= CHUNK_UNIT && chunk % CHUNK_UNIT === 0 ? chunk : DEFAULT_CHUNK,
          retryBaseMs: Number.isFinite(Number(t.retryBaseMs)) ? Math.max(1, Number(t.retryBaseMs)) : 800
        };
      }
    } catch { /* valor inválido: endereços oficiais */ }
  }
  return { endpoints: PRODUCTION, sandbox: false, chunkBytes: DEFAULT_CHUNK, retryBaseMs: 800 };
}

class PublishError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'PublishError';
    this.code = code;
    this.status = this.statusCode = extra.status || 400;
    this.retryable = extra.retryable === true;
    if (extra.field) this.field = extra.field;
    if (extra.retryAt) this.retryAt = extra.retryAt;
    if (extra.reason) this.reason = extra.reason;
  }
}

/** Tira de um texto qualquer coisa com cara de credencial antes de ele virar mensagem, registro ou resposta. */
function redact(value) {
  return String(value ?? '')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [oculto]')
    .replace(/\bya29\.[\w.-]+/g, '[oculto]')
    .replace(/\b1\/\/[\w-]{10,}/g, '[oculto]')
    .replace(/\b(access_token|refresh_token|id_token|client_secret|code_verifier|code|upload_id|token)(["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, '$1$2[oculto]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 300);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(canceled());
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(canceled()); };
  signal?.addEventListener('abort', onAbort, { once: true });
});
const canceled = () => new PublishError('CANCELED', 'Envio cancelado.', { status: 409 });
const network = () => new PublishError('NETWORK', 'Sem conexão com o YouTube. Confira a internet e tente de novo; o envio continua de onde parou.', { status: 503, retryable: true });

async function request(url, { method = 'GET', headers = {}, body, signal, timeoutMs = 120000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const onAbort = () => ctl.abort();
  if (signal?.aborted) throw canceled();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { method, headers, body, signal: ctl.signal, redirect: 'manual' });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* corpo que não é JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  } catch {
    if (signal?.aborted) throw canceled();
    throw network();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Próxima meia-noite do horário do Pacífico (quando a cota diária da API zera), em ISO. */
function nextQuotaReset(now = new Date()) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
    const elapsed = ((parts.hour % 24) * 3600 + parts.minute * 60 + parts.second) * 1000;
    return new Date(now.getTime() - elapsed + 24 * 3600 * 1000).toISOString();
  } catch { return null; }
}

const FIELD_OF = { invalidTitle: 'title', invalidDescription: 'description', invalidTags: 'tags', invalidCategoryId: 'categoryId', invalidPublishAt: 'publishAt', invalidVideoMetadata: 'metadata', defaultLanguageNotSet: 'metadata' };
const FIELD_TEXT = { title: 'o título', description: 'a descrição', tags: 'as tags', categoryId: 'a categoria', publishAt: 'a data de publicação', metadata: 'os dados do vídeo' };

/** Traduz uma resposta de erro da API em um erro com código estável e mensagem para o usuário. */
function apiError(res, context = 'O YouTube', { analytics = false } = {}) {
  const err = res.json?.error;
  const first = Array.isArray(err?.errors) ? err.errors[0] : null;
  const reason = first?.reason || (typeof err === 'string' ? err : err?.status) || '';
  const status = res.status;
  if (['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded'].includes(reason) || status === 429) {
    const retryAt = nextQuotaReset();
    return new PublishError('QUOTA_EXCEEDED', 'A cota diária do seu projeto na API do YouTube acabou (100 envios por dia). Ela zera à meia-noite do horário do Pacífico; o envio pode ser retomado depois disso.', { status: 429, retryable: true, retryAt, reason });
  }
  if (reason === 'uploadLimitExceeded' || reason === 'uploadRateLimitExceeded') return new PublishError('UPLOAD_LIMIT', 'O canal atingiu o limite de envios do YouTube por agora. Tente de novo mais tarde.', { status: 429, retryable: true, reason });
  if (FIELD_OF[reason]) return new PublishError('INVALID_METADATA', `O YouTube recusou ${FIELD_TEXT[FIELD_OF[reason]]}. Revise e envie de novo.`, { field: FIELD_OF[reason], reason });
  if (reason === 'youtubeSignupRequired') return new PublishError('NO_CHANNEL', 'Esta conta Google ainda não tem um canal no YouTube. Crie o canal e conecte de novo.', { status: 409, reason });
  if (status === 401 || reason === 'authError' || reason === 'UNAUTHENTICATED') return new PublishError('TOKEN_EXPIRED', 'A conexão com o YouTube expirou ou foi revogada. Conecte a conta de novo.', { status: 401, reason });
  if (reason === 'forbiddenPrivacySetting') return new PublishError('INVALID_METADATA', 'O YouTube não aceitou essa visibilidade para este canal.', { field: 'privacy', reason });
  if (reason === 'insufficientPermissions' || reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') return new PublishError('PERMISSION_DENIED', analytics ? 'A conta não deu a permissão de ver as métricas do canal. Conecte de novo com “Ver o desempenho do canal” marcado.' : 'A conta não deu a permissão necessária para isso. Conecte de novo e aceite todas as permissões pedidas.', { status: 403, reason });
  if (reason === 'playlistNotFound') return new PublishError('PLAYLIST_NOT_FOUND', 'A playlist não existe mais no canal.', { status: 404, reason });
  if (reason === 'videoNotFound' || status === 404) return new PublishError('REMOTE_NOT_FOUND', 'O vídeo não existe mais no YouTube.', { status: 404, reason });
  if (reason === 'accessNotConfigured' || reason === 'SERVICE_DISABLED') return new PublishError('API_DISABLED', `A ${analytics ? 'YouTube Analytics API' : 'YouTube Data API v3'} não está ativada no seu projeto do Google Cloud. Ative em APIs e serviços › Biblioteca.`, { status: 403, reason });
  if (analytics && status === 403) return new PublishError('PERMISSION_DENIED', 'A conta não deu a permissão de ver as métricas do canal. Conecte de novo com “Ver o desempenho do canal” marcado.', { status: 403, reason });
  if (status === 403) return new PublishError('PERMISSION_DENIED', `${context} recusou a operação para esta conta${reason ? ` (${redact(reason)})` : ''}.`, { status: 403, reason });
  if (status >= 500) return new PublishError('PROVIDER_UNAVAILABLE', 'O YouTube está fora do ar ou instável. Tente de novo em alguns minutos.', { status: 503, retryable: true, reason });
  return new PublishError('PROVIDER_ERROR', `${context} recusou o pedido${reason ? ` (${redact(reason)})` : ` (HTTP ${status})`}.`, { status: 502, reason });
}

/** Erros do servidor de autorização (formato OAuth: { error, error_description }). */
function oauthError(res) {
  const code = typeof res.json?.error === 'string' ? res.json.error : '';
  if (code === 'invalid_grant') return new PublishError('TOKEN_EXPIRED', 'A autorização do YouTube expirou ou foi revogada. Conecte a conta de novo. (Com a tela de consentimento em modo Teste, o Google encerra a autorização a cada 7 dias.)', { status: 401, reason: code });
  if (code === 'invalid_client' || code === 'unauthorized_client') return new PublishError('CLIENT_INVALID', 'O Google recusou o Client ID. Confira o ID e, se o seu cliente tiver chave (client secret), informe-a também.', { status: 400, reason: code });
  if (code === 'redirect_uri_mismatch') return new PublishError('CLIENT_INVALID', 'O cliente OAuth precisa ser do tipo “App para computador”. Crie um cliente desse tipo no Google Cloud.', { status: 400, reason: code });
  if (code === 'access_denied') return new PublishError('ACCESS_DENIED', 'A autorização foi negada. Em modo Teste, só entram as contas cadastradas como usuário de teste.', { status: 403, reason: code });
  if (res.status >= 500) return new PublishError('PROVIDER_UNAVAILABLE', 'O Google não respondeu ao pedido de autorização. Tente de novo em instantes.', { status: 503, retryable: true });
  return new PublishError('OAUTH_ERROR', `O Google recusou a autorização${code ? ` (${redact(code)})` : ''}.`, { status: 400, reason: code });
}

const form = data => new URLSearchParams(Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

/* ══════════════ OAuth ══════════════ */

const oauth = {
  /** Permissões pedidas: enviar sempre; com manage, também alterar o vídeo (data, legendas, playlists); com analytics, ler as métricas. */
  scopes: ({ manage = true, analytics = true } = {}) => [SCOPE.upload, manage ? SCOPE.manage : SCOPE.readonly, ...(analytics ? [SCOPE.analytics] : [])],
  validateClient({ clientId }) {
    const id = String(clientId || '').trim();
    if (!id) throw new PublishError('CLIENT_INVALID', 'Informe o Client ID do seu cliente OAuth do Google.', { field: 'clientId' });
    if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) throw new PublishError('CLIENT_INVALID', 'Esse não parece um Client ID do Google: ele termina em “.apps.googleusercontent.com”.', { field: 'clientId' });
    return id;
  },
  authorizeUrl({ clientId, redirectUri, scopes, challenge, state, loginHint }) {
    const query = form({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '), code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent', login_hint: loginHint });
    return `${settings().endpoints.auth}?${query}`;
  },
  async exchange({ clientId, clientSecret, code, verifier, redirectUri }) {
    const res = await request(settings().endpoints.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri }), timeoutMs: 30000 });
    if (res.status !== 200 || !res.json?.access_token) throw oauthError(res);
    if (!res.json.refresh_token) throw new PublishError('OAUTH_ERROR', 'O Google não devolveu a autorização duradoura. Remova o acesso antigo em myaccount.google.com/permissions e conecte de novo.', { status: 400 });
    return tokenSet(res.json);
  },
  async refresh({ clientId, clientSecret, refreshToken }) {
    const res = await request(settings().endpoints.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }), timeoutMs: 30000 });
    if (res.status !== 200 || !res.json?.access_token) throw oauthError(res);
    return tokenSet({ refresh_token: refreshToken, ...res.json });
  },
  /** Revoga no Google (o refresh token leva junto os tokens de acesso). true = o Google confirmou. */
  async revoke(token) {
    if (!token) return false;
    try {
      const res = await request(`${settings().endpoints.revoke}?${form({ token })}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: 20000 });
      return res.status === 200 || res.json?.error === 'invalid_token'; // já inválido = não há mais o que revogar
    } catch { return false; }
  }
};
function tokenSet(json) {
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt: Date.now() + Math.max(60, Number(json.expires_in) || 3600) * 1000,
    scopes: String(json.scope || '').split(/\s+/).filter(Boolean)
  };
}

const capabilitiesOf = scopes => {
  const has = s => (scopes || []).includes(s);
  const all = has(SCOPE.manage) || has(SCOPE.full);
  return { upload: all || has(SCOPE.upload), read: all || has(SCOPE.readonly), manage: all, analytics: has(SCOPE.analytics) };
};

/* ══════════════ Chamadas autenticadas ══════════════ */

/** ctx.token({ force }) devolve o token de acesso (renovando quando preciso). Um 401 força uma renovação e repete uma vez. */
async function authed(ctx, url, options = {}) {
  let token = await ctx.token();
  let res = await request(url, { ...options, signal: options.signal || ctx.signal, headers: { ...(options.headers || {}), authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    token = await ctx.token({ force: true });
    res = await request(url, { ...options, signal: options.signal || ctx.signal, headers: { ...(options.headers || {}), authorization: `Bearer ${token}` } });
  }
  return res;
}

/** Canal da conta autorizada: nome, endereço, foto e se aceita vídeos com mais de 15 minutos. */
async function describeAccount(ctx) {
  const res = await authed(ctx, `${settings().endpoints.api}/channels?${form({ part: 'snippet,status', mine: 'true' })}`, { timeoutMs: 30000 });
  if (res.status !== 200) throw apiError(res);
  const channel = res.json?.items?.[0];
  if (!channel) throw new PublishError('NO_CHANNEL', 'Esta conta Google ainda não tem um canal no YouTube. Crie o canal e conecte de novo.', { status: 409 });
  const thumbs = channel.snippet?.thumbnails || {};
  return {
    remoteId: String(channel.id),
    title: String(channel.snippet?.title || 'Canal'),
    handle: channel.snippet?.customUrl ? String(channel.snippet.customUrl) : null,
    avatarUrl: (thumbs.default || thumbs.medium || thumbs.high)?.url || null,
    url: `https://www.youtube.com/channel/${encodeURIComponent(channel.id)}`,
    longUploads: channel.status?.longUploadsStatus || null
  };
}

/** Baixa a foto do canal (só de endereço https do Google, ou do servidor de teste local). null se não der. */
async function fetchAvatar(url) {
  try {
    const u = new URL(url);
    const ok = settings().sandbox ? isLoopbackUrl(url) : u.protocol === 'https:' && /(^|\.)(ggpht\.com|googleusercontent\.com|ytimg\.com)$/.test(u.hostname);
    if (!ok) return null;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
    const type = String(res.headers.get('content-type') || '');
    if (!res.ok || !/^image\/(jpeg|png|webp)/.test(type)) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length && bytes.length < 2 * 1024 * 1024 ? { bytes, type: type.split(';')[0] } : null;
  } catch { return null; }
}

/* ══════════════ Validação dos metadados ══════════════ */

const utf8Bytes = text => Buffer.byteLength(String(text || ''), 'utf8');
/** Como o YouTube conta as tags: soma dos textos, vírgulas entre elas e aspas em volta das que têm espaço. */
const tagsLength = tags => (tags || []).reduce((sum, tag, i) => sum + tag.length + (/\s/.test(tag) ? 2 : 0) + (i ? 1 : 0), 0);
const CHAPTER_LINE = /^\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+\S/;
function chaptersInDescription(description) {
  const out = [];
  for (const line of String(description || '').split('\n')) {
    const m = CHAPTER_LINE.exec(line);
    if (m) out.push((Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  }
  return out;
}

/**
 * Confere o que dá para conferir antes de enviar. errors impedem o envio; warnings só avisam.
 * `account` pode ser null (modo assistido): valem os limites de texto e de arquivo.
 */
function validate(pub, account) {
  const errors = [], warnings = [], m = pub.metadata || {}, src = pub.source || {};
  const err = (code, field, message) => errors.push({ code, field, message });
  const warn = (code, field, message) => warnings.push({ code, field, message });
  const title = String(m.title || '').trim();
  if (!title) err('TITLE_REQUIRED', 'title', 'Dê um título ao vídeo.');
  else if (title.length > LIMITS.title) err('TITLE_TOO_LONG', 'title', `O título passa de ${LIMITS.title} caracteres (tem ${title.length}).`);
  if (/[<>]/.test(title)) err('TITLE_INVALID', 'title', 'O título não pode ter os sinais < e >.');
  const descBytes = utf8Bytes(m.description);
  if (descBytes > LIMITS.descriptionBytes) err('DESCRIPTION_TOO_LONG', 'description', `A descrição passa do limite do YouTube (${descBytes} de ${LIMITS.descriptionBytes} bytes).`);
  if (/[<>]/.test(String(m.description || ''))) err('DESCRIPTION_INVALID', 'description', 'A descrição não pode ter os sinais < e >.');
  const tagLen = tagsLength(m.tags);
  if (tagLen > LIMITS.tagsChars) err('TAGS_TOO_LONG', 'tags', `As tags passam de ${LIMITS.tagsChars} caracteres somados (têm ${tagLen}).`);
  if ((m.tags || []).some(t => /[<>]/.test(t))) err('TAGS_INVALID', 'tags', 'As tags não podem ter os sinais < e >.');
  if (m.publishAt && m.privacy && m.privacy !== 'public') warn('SCHEDULE_PUBLIC', 'privacy', 'Vídeo agendado fica privado até a data e depois público.');

  const stamps = chaptersInDescription(m.description);
  if (stamps.length && (stamps.length < 3 || stamps[0] !== 0 || stamps.some((s, i) => i && s - stamps[i - 1] < 10))) {
    warn('CHAPTERS_IGNORED', 'description', 'O YouTube só mostra capítulos com 3 ou mais marcas, a primeira em 00:00 e pelo menos 10 s entre elas.');
  }

  if (Number(src.bytes) > MAX_BYTES) err('FILE_TOO_LARGE', 'source', 'O arquivo passa do limite do YouTube (256 GB).');
  const seconds = Number(src.durationSeconds) || 0;
  if (seconds > MAX_SECONDS) err('VIDEO_TOO_LONG', 'source', 'O vídeo passa do limite do YouTube (12 horas).');
  else if (seconds > LONG_UPLOAD_SECONDS && account) {
    if (account.longUploads === 'disallowed' || account.longUploads === 'eligible') err('VIDEO_TOO_LONG', 'source', 'Este canal só pode enviar vídeos de até 15 minutos. Verifique o canal em youtube.com/verify para liberar vídeos longos.');
    else if (account.longUploads !== 'allowed') warn('LONG_VIDEO_UNCHECKED', 'source', 'Vídeos com mais de 15 minutos exigem canal verificado (youtube.com/verify).');
  }
  if (seconds > 0 && seconds <= 180 && Number(src.height) > Number(src.width)) warn('SHORT', 'source', 'Vertical e com até 3 minutos: o YouTube publica como Short.');

  if (m.thumbnail?.path) {
    if (!/\.(jpe?g|png)$/i.test(m.thumbnail.path)) err('THUMBNAIL_INVALID', 'thumbnail', 'A miniatura precisa ser JPG ou PNG.');
    else if (Number(m.thumbnail.bytes) > LIMITS.thumbnailBytes) err('THUMBNAIL_TOO_LARGE', 'thumbnail', 'A miniatura passa de 50 MB.');
    else if (Number(m.thumbnail.bytes) > LIMITS.thumbnailAdvisedBytes) warn('THUMBNAIL_HEAVY', 'thumbnail', 'O YouTube recomenda miniatura de até 2 MB.');
  }
  if (m.captions?.enabled && !(Number(m.captions.cues) > 0)) err('CAPTIONS_EMPTY', 'captions', 'Não há legendas para enviar: o projeto não tem legendas nem transcrição. Desligue “Enviar legendas” ou escolha um arquivo SRT.');
  if (account) {
    const caps = capabilitiesOf(account.scopes);
    if (!caps.upload) err('PERMISSION_MISSING', 'account', 'Esta conta não deu permissão para enviar vídeos. Conecte de novo e aceite a permissão de envio.');
    if (!caps.manage && (m.playlistIds || []).length) err('PERMISSION_MISSING', 'playlists', 'Esta conta foi conectada sem a permissão de alterar vídeos, e sem ela o programa não põe o vídeo em playlists. Conecte de novo ou tire as playlists.');
    if (!caps.manage && m.captions?.enabled) err('PERMISSION_MISSING', 'captions', 'Esta conta foi conectada sem a permissão de alterar vídeos, e sem ela o programa não envia legendas. Conecte de novo ou desligue “Enviar legendas”.');
  }
  return { errors, warnings };
}

/* ══════════════ Upload retomável ══════════════ */

function videoResource(pub) {
  const m = pub.metadata;
  const status = { privacyStatus: m.publishAt ? 'private' : (m.privacy || 'private'), selfDeclaredMadeForKids: m.madeForKids === true };
  if (m.publishAt) status.publishAt = new Date(m.publishAt).toISOString();
  if (m.syntheticMedia === true) status.containsSyntheticMedia = true;
  const snippet = { title: String(m.title).trim(), description: String(m.description || '') };
  if (m.tags?.length) snippet.tags = m.tags;
  if (m.categoryId) snippet.categoryId = String(m.categoryId);
  return { snippet, status };
}

function assertSessionUri(uri) {
  const s = settings();
  let ok = false;
  try { const u = new URL(uri); ok = s.sandbox ? isLoopbackUrl(uri) : u.protocol === 'https:' && /(^|\.)googleapis\.com$/.test(u.hostname); } catch { /* inválido */ }
  if (!ok) throw new PublishError('PROVIDER_ERROR', 'O YouTube devolveu um endereço de envio inesperado. O envio foi interrompido por segurança.', { status: 502 });
  return uri;
}

async function openSession(ctx, pub, total) {
  const s = settings();
  const url = `${s.endpoints.upload}/videos?${form({ uploadType: 'resumable', part: 'snippet,status', notifySubscribers: pub.metadata.notifySubscribers === false ? 'false' : 'true' })}`;
  const res = await authed(ctx, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(total), 'x-upload-content-type': 'video/*' },
    body: JSON.stringify(videoResource(pub))
  });
  if (res.status !== 200 && res.status !== 201) throw apiError(res);
  const location = res.headers.get('location');
  if (!location) throw new PublishError('PROVIDER_ERROR', 'O YouTube não abriu a sessão de envio. Tente de novo.', { status: 502, retryable: true });
  return assertSessionUri(location);
}

/** Lê "Range: bytes=0-N" de uma resposta 308: quantos bytes o servidor já guardou. */
const receivedBytes = res => { const m = /bytes=0-(\d+)/.exec(res.headers.get('range') || ''); return m ? Number(m[1]) + 1 : 0; };

/** Pergunta ao YouTube em que ponto o envio está. { done, video } | { offset } | { expired } */
async function sessionStatus(ctx, uri, total) {
  const res = await authed(ctx, uri, { method: 'PUT', headers: { 'content-length': '0', 'content-range': `bytes */${total}` }, timeoutMs: 60000 });
  if (res.status === 200 || res.status === 201) return { done: true, video: res.json };
  if (res.status === 308) return { offset: receivedBytes(res) };
  if (res.status === 404 || res.status === 410) return { expired: true };
  if ([500, 502, 503, 504].includes(res.status)) throw new PublishError('PROVIDER_UNAVAILABLE', 'O YouTube está instável.', { status: 503, retryable: true });
  throw apiError(res);
}

/**
 * Envia o arquivo em blocos, retomando de onde o YouTube confirmar.
 * ctx: { token, signal, session: { get, set, clear }, onProgress(bytes, total), onSession() }.
 * Devolve o recurso do vídeo criado.
 */
async function uploadVideo(ctx, pub) {
  const s = settings();
  const file = pub.source.file;
  let stat;
  try { stat = await fsp.stat(file); } catch { throw new PublishError('FILE_MISSING', 'O arquivo do vídeo não está mais no lugar. Exporte de novo ou escolha outro arquivo.', { status: 404, field: 'source' }); }
  const total = stat.size;
  if (!total) throw new PublishError('FILE_MISSING', 'O arquivo do vídeo está vazio.', { status: 400, field: 'source' });
  const signature = `${total}:${Math.round(stat.mtimeMs)}`;

  let session = await ctx.session.get();
  let offset = 0;
  if (session?.uri && session.signature === signature) {
    const st = await sessionStatus(ctx, assertSessionUri(session.uri), total).catch(err => { if (err.retryable) return { offset: null }; throw err; });
    if (st.done) return st.video;
    if (st.expired) session = null;
    else if (st.offset === null) throw network();
    else offset = st.offset;
  } else session = null;

  let restarts = 0;
  const begin = async () => { session = { uri: await openSession(ctx, pub, total), signature }; await ctx.session.set(session); offset = 0; };
  if (!session) await begin();
  ctx.onProgress?.(offset, total);

  const handle = await fsp.open(file, 'r');
  try {
    let failures = 0;
    while (offset < total) {
      if (ctx.signal?.aborted) throw canceled();
      const size = Math.min(s.chunkBytes, total - offset);
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, offset);
      if (bytesRead !== size) throw new PublishError('FILE_MISSING', 'O arquivo do vídeo mudou durante o envio. Exporte de novo e reenvie.', { status: 409, field: 'source' });
      let res = null, failed = null;
      try {
        res = await authed(ctx, session.uri, { method: 'PUT', headers: { 'content-type': 'video/*', 'content-range': `bytes ${offset}-${offset + size - 1}/${total}` }, body: buffer, timeoutMs: 10 * 60 * 1000 });
      } catch (err) { if (err.code !== 'NETWORK') throw err; failed = err; }

      if (res && (res.status === 200 || res.status === 201)) { ctx.onProgress?.(total, total); return res.json; }
      if (res && res.status === 308) { offset = receivedBytes(res); failures = 0; ctx.onProgress?.(offset, total); continue; }
      if (res && (res.status === 404 || res.status === 410)) {
        if (restarts++ >= 1) throw new PublishError('SESSION_EXPIRED', 'A sessão de envio do YouTube expirou. Envie de novo.', { status: 409, retryable: true });
        await begin(); ctx.onProgress?.(0, total); continue;
      }
      if (res && ![500, 502, 503, 504].includes(res.status)) throw apiError(res);

      // queda de rede ou 5xx: espera, pergunta ao YouTube até onde chegou e continua dali
      if (++failures > 6) throw failed || new PublishError('PROVIDER_UNAVAILABLE', 'O YouTube está instável. O envio pode ser retomado depois, de onde parou.', { status: 503, retryable: true });
      await sleep(Math.min(60000, s.retryBaseMs * 2 ** (failures - 1)) * (0.75 + Math.random() * 0.5), ctx.signal);
      const st = await sessionStatus(ctx, session.uri, total).catch(err => { if (err.retryable) return null; throw err; });
      if (!st) continue;
      if (st.done) { ctx.onProgress?.(total, total); return st.video; }
      if (st.expired) { if (restarts++ >= 1) throw new PublishError('SESSION_EXPIRED', 'A sessão de envio do YouTube expirou. Envie de novo.', { status: 409, retryable: true }); await begin(); }
      else offset = st.offset;
      ctx.onProgress?.(offset, total);
    }
  } finally { await handle.close().catch(() => {}); }
  // o servidor disse ter tudo mas não devolveu o vídeo: consulta final
  const st = await sessionStatus(ctx, session.uri, total);
  if (st.done) return st.video;
  throw new PublishError('PROVIDER_ERROR', 'O YouTube recebeu o arquivo mas não confirmou o vídeo. Consulte o estado em instantes.', { status: 502, retryable: true });
}

async function setThumbnail(ctx, videoId, thumbnailPath) {
  const bytes = await fsp.readFile(thumbnailPath);
  const type = /\.png$/i.test(thumbnailPath) ? 'image/png' : 'image/jpeg';
  const res = await authed(ctx, `${settings().endpoints.upload}/thumbnails/set?${form({ videoId, uploadType: 'media' })}`, { method: 'POST', headers: { 'content-type': type }, body: bytes, timeoutMs: 120000 });
  if (res.status !== 200) throw apiError(res);
}

const REJECTION = { length: 'o vídeo passa do tamanho permitido para o canal', duplicate: 'é cópia de um vídeo já enviado', copyright: 'violação de direitos autorais', claim: 'reivindicação de direitos', inappropriate: 'conteúdo inadequado', legal: 'motivo legal', termsOfUse: 'violação dos termos de uso', trademark: 'violação de marca', uploaderAccountClosed: 'conta encerrada', uploaderAccountSuspended: 'conta suspensa' };
const FAILURE = { codec: 'formato de vídeo não suportado', conversion: 'falha ao converter o vídeo', emptyFile: 'arquivo vazio', invalidFile: 'arquivo inválido', tooSmall: 'arquivo pequeno demais', uploadAborted: 'envio interrompido' };

/** Estado remoto resumido a partir do recurso do vídeo. */
function remoteOf(video) {
  const st = video?.status || {};
  const remote = {
    id: String(video.id),
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`,
    studioUrl: `https://studio.youtube.com/video/${encodeURIComponent(video.id)}/edit`,
    privacy: st.privacyStatus || null,
    publishAt: st.publishAt || null,
    uploadStatus: st.uploadStatus || null,
    processing: video.processingDetails?.processingStatus || null,
    checkedAt: new Date().toISOString()
  };
  if (st.uploadStatus === 'rejected') remote.problem = `O YouTube rejeitou o vídeo: ${REJECTION[st.rejectionReason] || 'motivo não informado'}.`;
  else if (st.uploadStatus === 'failed') remote.problem = `O YouTube não conseguiu processar o vídeo: ${FAILURE[st.failureReason] || 'motivo não informado'}.`;
  if (st.rejectionReason === 'length') remote.problemCode = 'VIDEO_TOO_LONG';
  return remote;
}

/** Envia (ou agenda) e devolve { remote, warnings }. O agendamento é do próprio YouTube: o programa pode estar fechado na data. */
async function send(pub, ctx) {
  const warnings = [];
  const video = await uploadVideo(ctx, pub);
  if (!video?.id) throw new PublishError('PROVIDER_ERROR', 'O YouTube não devolveu o vídeo criado. Consulte o estado em instantes.', { status: 502, retryable: true });
  await ctx.session.clear();
  const remote = remoteOf(video);
  const wanted = pub.metadata.publishAt ? 'private' : (pub.metadata.privacy || 'private');
  if (remote.privacy && remote.privacy !== wanted) {
    warnings.push({ code: 'PRIVACY_OVERRIDDEN', field: 'privacy', message: remote.privacy === 'private' ? 'O YouTube manteve o vídeo como privado. Confira a visibilidade no YouTube Studio.' : `O YouTube definiu a visibilidade como “${remote.privacy}”.` });
  }
  if (pub.metadata.publishAt && !remote.publishAt) warnings.push({ code: 'SCHEDULE_MISSING', field: 'publishAt', message: 'O YouTube não confirmou a data agendada. Confira no YouTube Studio.' });
  // Daqui em diante o vídeo já existe na rede: os complementos não obedecem mais ao "cancelar" (interromper agora deixaria
  // um vídeo enviado marcado como cancelado) e a falha de um deles vira aviso, nunca falha do envio.
  const after = { ...ctx, signal: undefined };
  if (pub.metadata.thumbnail?.path) {
    try { await setThumbnail(after, remote.id, pub.metadata.thumbnail.path); remote.thumbnailSet = true; }
    catch (err) {
      warnings.push({ code: 'THUMBNAIL_FAILED', field: 'thumbnail', message: err.code === 'PERMISSION_DENIED' ? 'O vídeo foi enviado, mas o canal não pode usar miniatura personalizada (exige canal verificado).' : `O vídeo foi enviado, mas a miniatura não: ${err.message}` });
    }
  }
  if (ctx.captions?.srt) {
    try { await uploadCaption(after, remote.id, ctx.captions); remote.captionsSet = true; }
    catch (err) { warnings.push({ code: 'CAPTIONS_FAILED', field: 'captions', message: `O vídeo foi enviado, mas as legendas não: ${err.message}` }); }
  }
  const added = [];
  for (const playlistId of pub.metadata.playlistIds || []) {
    try { await addToPlaylist(after, playlistId, remote.id); added.push(playlistId); }
    catch (err) { warnings.push({ code: 'PLAYLIST_FAILED', field: 'playlists', message: `O vídeo foi enviado, mas não entrou em uma das playlists: ${err.message}` }); }
  }
  if (added.length) remote.playlistsAdded = added;
  return { remote, warnings };
}

const count = value => (Number.isFinite(Number(value)) ? Number(value) : null);
/** Duração ISO 8601 da API (PT1H2M3S) em segundos. */
const isoDuration = value => { const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(value || '')); return m ? (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600 + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0) : null; };

/** Consulta o vídeo no YouTube (estado e, de quebra, os números públicos). */
async function check(pub, ctx) {
  const res = await authed(ctx, `${settings().endpoints.api}/videos?${form({ part: 'status,processingDetails,statistics', id: pub.remote.id })}`, { timeoutMs: 30000 });
  if (res.status !== 200) throw apiError(res);
  const video = res.json?.items?.[0];
  if (!video) return { remote: { ...pub.remote, missing: true, checkedAt: new Date().toISOString() } };
  const stats = video.statistics ? { views: count(video.statistics.viewCount), likes: count(video.statistics.likeCount), comments: count(video.statistics.commentCount) } : pub.remote.stats;
  return { remote: { ...pub.remote, ...remoteOf(video), ...(stats ? { stats } : {}) } };
}

/* ══════════════ Legendas e playlists ══════════════ */

/** Envia o SRT como faixa de legendas do vídeo (captions.insert, envio em duas partes: dados + arquivo). */
async function uploadCaption(ctx, videoId, { srt, language, name = '' }) {
  const boundary = `cs-${crypto.randomBytes(12).toString('hex')}`;
  const meta = JSON.stringify({ snippet: { videoId, language, name, isDraft: false } });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, 'utf8'),
    Buffer.from(String(srt), 'utf8'),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  ]);
  const res = await authed(ctx, `${settings().endpoints.upload}/captions?${form({ uploadType: 'multipart', part: 'snippet' })}`, { method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body, timeoutMs: 120000 });
  if (res.status === 409) return { existed: true }; // uma nova tentativa de envio encontra a faixa que a anterior já criou
  if (res.status !== 200 && res.status !== 201) throw apiError(res);
  return { id: res.json?.id || null };
}

/** Playlists do canal (até 200), para o usuário escolher onde o vídeo entra. */
async function listPlaylists(ctx) {
  const out = [];
  let pageToken;
  for (let page = 0; page < 4; page++) {
    const res = await authed(ctx, `${settings().endpoints.api}/playlists?${form({ part: 'snippet,status,contentDetails', mine: 'true', maxResults: 50, pageToken })}`, { timeoutMs: 30000 });
    if (res.status !== 200) throw apiError(res);
    for (const item of res.json?.items || []) out.push({ id: String(item.id), title: String(item.snippet?.title || 'Playlist').slice(0, 150), privacy: item.status?.privacyStatus || null, count: Number(item.contentDetails?.itemCount) || 0 });
    pageToken = res.json?.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

async function addToPlaylist(ctx, playlistId, videoId) {
  const res = await authed(ctx, `${settings().endpoints.api}/playlistItems?${form({ part: 'snippet' })}`, { method: 'POST', headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } }), timeoutMs: 30000 });
  if (res.status !== 200 && res.status !== 201) throw apiError(res);
}

/* ══════════════ Métricas ══════════════ */

/** Título, data, duração e números públicos de vários vídeos de uma vez (Map por id). */
async function videoDetails(ctx, ids) {
  const out = new Map(), list = [...new Set((ids || []).map(String).filter(Boolean))];
  for (let i = 0; i < list.length; i += 50) {
    const res = await authed(ctx, `${settings().endpoints.api}/videos?${form({ part: 'snippet,contentDetails,statistics,status', id: list.slice(i, i + 50).join(','), maxResults: 50 })}`, { timeoutMs: 30000 });
    if (res.status !== 200) throw apiError(res);
    for (const v of res.json?.items || []) {
      out.set(String(v.id), { id: String(v.id), title: String(v.snippet?.title || '').slice(0, 200), publishedAt: v.snippet?.publishedAt || null, durationSeconds: isoDuration(v.contentDetails?.duration), privacy: v.status?.privacyStatus || null,
        views: count(v.statistics?.viewCount), likes: count(v.statistics?.likeCount), comments: count(v.statistics?.commentCount) });
    }
  }
  return out;
}

/**
 * Um relatório do YouTube Analytics (reports.query) do canal da conta. Devolve as linhas como objetos { coluna: valor }.
 * metrics é lista; dimensions, filters e sort seguem a sintaxe da API (ex.: filters "video==ID").
 */
async function analyticsReport(ctx, { startDate, endDate, metrics, dimensions, filters, sort, maxResults } = {}) {
  const res = await authed(ctx, `${settings().endpoints.analytics}/reports?${form({ ids: 'channel==MINE', startDate, endDate, metrics: (metrics || []).join(','), dimensions, filters, sort, maxResults })}`, { timeoutMs: 30000 });
  if (res.status !== 200) throw apiError(res, 'O YouTube Analytics', { analytics: true });
  const names = (res.json?.columnHeaders || []).map(h => String(h.name));
  return (res.json?.rows || []).map(row => Object.fromEntries(names.map((name, i) => [name, row[i]])));
}

/**
 * Muda o agendamento de um vídeo já enviado: publishAt = nova data, ou null para tirar (o vídeo fica privado).
 * videos.update com part=status apaga o que não for reenviado, então os outros campos de status são lidos antes.
 */
async function setSchedule(pub, ctx, publishAt) {
  const s = settings();
  const current = await authed(ctx, `${s.endpoints.api}/videos?${form({ part: 'status', id: pub.remote.id })}`, { timeoutMs: 30000 });
  if (current.status !== 200) throw apiError(current);
  const video = current.json?.items?.[0];
  if (!video) throw new PublishError('REMOTE_NOT_FOUND', 'O vídeo não existe mais no YouTube.', { status: 404 });
  if (video.status?.privacyStatus !== 'private') throw new PublishError('ALREADY_PUBLISHED', 'O vídeo já foi publicado no YouTube; não há mais agendamento para mudar.', { status: 409 });
  const status = { privacyStatus: 'private' };
  for (const key of ['embeddable', 'license', 'publicStatsViewable']) if (video.status[key] !== undefined) status[key] = video.status[key];
  if (publishAt) status.publishAt = new Date(publishAt).toISOString();
  const res = await authed(ctx, `${s.endpoints.api}/videos?${form({ part: 'status' })}`, { method: 'PUT', headers: { 'content-type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ id: pub.remote.id, status }), timeoutMs: 30000 });
  if (res.status !== 200) throw apiError(res);
  return { remote: { ...pub.remote, ...remoteOf(res.json?.id ? res.json : { id: pub.remote.id, status }) } };
}

module.exports = {
  id: ID,
  label: 'YouTube',
  mode: 'api',
  nativeScheduling: true,
  links: [{ label: 'YouTube Studio', url: 'https://www.youtube.com/upload' }],
  limits: { title: LIMITS.title, descriptionBytes: LIMITS.descriptionBytes, tagsChars: LIMITS.tagsChars, maxBytes: MAX_BYTES, maxSeconds: MAX_SECONDS },
  privacyOptions: ['public', 'unlisted', 'private'],
  /** Categorias que aceitam envio (ids estáveis da API). */
  categories: [['1', 'Filmes e animação'], ['2', 'Automóveis'], ['10', 'Música'], ['15', 'Animais'], ['17', 'Esportes'], ['19', 'Viagens e eventos'], ['20', 'Jogos'], ['22', 'Pessoas e blogs'], ['23', 'Comédia'], ['24', 'Entretenimento'], ['25', 'Notícias e política'], ['26', 'Instruções e estilo'], ['27', 'Educação'], ['28', 'Ciência e tecnologia'], ['29', 'Sem fins lucrativos e ativismo']],
  setup: {
    console: 'https://console.cloud.google.com/apis/credentials',
    steps: ['Crie um projeto no Google Cloud e ative a YouTube Data API v3 e a YouTube Analytics API.', 'Configure a tela de consentimento OAuth (tipo Externo) e adicione sua conta como usuário de teste.', 'Crie uma credencial “ID do cliente OAuth” do tipo “App para computador”.', 'Cole aqui o Client ID e a chave do cliente que o Google mostra junto com ele.'],
    notes: ['Em modo Teste, a autorização vale 7 dias; publique o app (Em produção) para não reconectar toda semana.', 'Cota padrão: 100 envios por dia. Cada faixa de legendas gasta 400 das 10.000 unidades diárias das outras chamadas.']
  },
  /** Idiomas oferecidos para a faixa de legendas (códigos BCP-47 que o YouTube aceita). */
  captionLanguages: [['pt-BR', 'Português (Brasil)'], ['pt-PT', 'Português (Portugal)'], ['en', 'Inglês'], ['es', 'Espanhol'], ['fr', 'Francês'], ['de', 'Alemão'], ['it', 'Italiano'], ['ja', 'Japonês'], ['ko', 'Coreano'], ['zh-Hans', 'Chinês simplificado'], ['hi', 'Hindi'], ['ar', 'Árabe'], ['ru', 'Russo']],
  /** Textos para copiar quando o envio é manual (sem conta conectada). */
  texts: pub => [
    { id: 'title', label: 'Título', value: String(pub.metadata?.title || '') },
    { id: 'description', label: 'Descrição', value: String(pub.metadata?.description || '') },
    { id: 'tags', label: 'Tags', value: (pub.metadata?.tags || []).join(', ') }
  ].filter(t => t.value),
  oauth, capabilitiesOf, describeAccount, fetchAvatar, validate, send, check, setSchedule,
  listPlaylists, videoDetails, analyticsReport, SCOPE,
  settings, redact, PublishError, nextQuotaReset, chaptersInDescription, tagsLength
};
