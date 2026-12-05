'use strict';

/**
 * O que o TikTok e o Instagram têm em comum como provedores com API (publishing-tiktok.js, publishing-instagram.js):
 * endereços (com o servidor falso dos testes, só em 127.0.0.1), chamadas autenticadas, foto da conta, a legenda de
 * vídeo curto e a checagem dela. Os dois usam o app do próprio usuário (chave e segredo dele, como no YouTube) e um
 * endereço de retorno fixo neste computador, que precisa estar cadastrado no app da rede.
 */

const fsp = require('node:fs/promises');
const { Readable, Transform } = require('node:stream');
const { PublishError, redact } = require('./publishing-youtube');
const { caption, hashtag } = require('./publishing-assisted');

const NOWHERE = 'http://127.0.0.1:9/sem-endereco';
const isLoopbackUrl = value => { try { const u = new URL(value); return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname); } catch { return false; } };

/** Endereços oficiais, ou (testes) os do servidor falso: CREATIVE_STUDIO_PUBLISH_ENDPOINTS[id], só se todos forem 127.0.0.1. */
function endpointsFor(id, production, required) {
  const raw = process.env.CREATIVE_STUDIO_PUBLISH_ENDPOINTS;
  if (raw) {
    try {
      const parsed = JSON.parse(raw), mine = parsed?.[id];
      if (mine && required.every(k => isLoopbackUrl(mine[k]))) {
        const t = parsed.tuning || {};
        return {
          endpoints: Object.fromEntries(Object.keys(production).map(k => [k, isLoopbackUrl(mine[k]) ? String(mine[k]).replace(/\/+$/, '') : NOWHERE])),
          sandbox: true,
          chunkBytes: Number(t.chunkBytes) > 0 ? Number(t.chunkBytes) : null,
          pollMs: Number(t.pollMs) > 0 ? Number(t.pollMs) : 30,
          retryBaseMs: Number(t.retryBaseMs) > 0 ? Number(t.retryBaseMs) : 5
        };
      }
    } catch { /* valor inválido: endereços oficiais */ }
  }
  return { endpoints: production, sandbox: false, chunkBytes: null, pollMs: null, retryBaseMs: 800 };
}

const canceled = () => new PublishError('CANCELED', 'Envio cancelado.', { status: 409 });
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(canceled());
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(canceled()); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** fetch com tempo limite, cancelamento e corpo JSON lido; queda de rede vira NETWORK (retomável). */
async function request(url, { method = 'GET', headers = {}, body, signal, timeoutMs = 120000, label = 'a rede', duplex } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const onAbort = () => ctl.abort();
  if (signal?.aborted) throw canceled();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, { method, headers, body, signal: ctl.signal, redirect: 'manual', ...(duplex ? { duplex } : {}) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* corpo que não é JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  } catch {
    if (signal?.aborted) throw canceled();
    throw new PublishError('NETWORK', `Sem conexão com ${label}. Confira a internet e tente de novo.`, { status: 503, retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Chamada com o token da conta; um 401 renova o token e repete uma vez. */
async function authed(ctx, url, options = {}, scheme = 'Bearer') {
  const go = token => request(url, { ...options, signal: options.signal || ctx.signal, headers: { ...(options.headers || {}), authorization: `${scheme} ${token}` } });
  let res = await go(await ctx.token());
  if (res.status === 401) res = await go(await ctx.token({ force: true }));
  return res;
}

const form = data => new URLSearchParams(Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

/** Foto da conta: só de https nos domínios da rede (ou do servidor de teste). null se não der. */
async function fetchAvatarFrom(url, hostRe, sandbox) {
  try {
    const u = new URL(url);
    if (!(sandbox ? isLoopbackUrl(url) : u.protocol === 'https:' && hostRe.test(u.hostname))) return null;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
    const type = String(res.headers.get('content-type') || '');
    if (!res.ok || !/^image\/(jpeg|png|webp)/.test(type)) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length && bytes.length < 2 * 1024 * 1024 ? { bytes, type: type.split(';')[0] } : null;
  } catch { return null; }
}

/** Arquivo do vídeo: tamanho e assinatura (para não retomar um envio sobre um arquivo que mudou). */
async function videoFile(pub) {
  let stat;
  try { stat = await fsp.stat(pub.source.file); } catch { throw new PublishError('FILE_MISSING', 'O arquivo do vídeo não está mais no lugar. Exporte de novo ou escolha outro arquivo.', { status: 404, field: 'source' }); }
  if (!stat.size) throw new PublishError('FILE_MISSING', 'O arquivo do vídeo está vazio.', { status: 400, field: 'source' });
  return { file: pub.source.file, total: stat.size, signature: `${stat.size}:${Math.round(stat.mtimeMs)}` };
}

/** Corpo de envio em fluxo (o arquivo não vai inteiro para a memória), contando os bytes que saem. */
function streamBody(handle, start, end, onBytes) {
  let sent = 0;
  const counter = new Transform({ transform(chunk, _enc, cb) { sent += chunk.length; onBytes?.(sent); cb(null, chunk); } });
  return Readable.toWeb(handle.createReadStream({ start, end, autoClose: false }).pipe(counter));
}

/**
 * Checagem do vídeo curto: legenda, hashtags, formato, duração e, com conta, o que a rede não faz pela API.
 * Erros impedem o envio; avisos só avisam.
 */
function shortValidate(pub, account, { label, captionMax, hashtagMax, minSeconds, maxSeconds, maxBytes, advisedBytes }) {
  const warnings = [], errors = [], m = pub.metadata || {}, src = pub.source || {};
  if (!String(m.title || '').trim() && !String(m.description || '').trim()) errors.push({ code: 'TITLE_REQUIRED', field: 'title', message: 'Escreva o texto da publicação.' });
  const text = caption(pub);
  const tooLong = { code: 'CAPTION_TOO_LONG', field: 'description', message: `A legenda passa de ${captionMax} caracteres (tem ${text.length}).` };
  if (text.length > captionMax) (account ? errors : warnings).push(tooLong);
  const count = (text.match(/#[\p{L}\p{N}_]+/gu) || []).length;
  if (hashtagMax && count > hashtagMax) (account ? errors : warnings).push({ code: 'TOO_MANY_HASHTAGS', field: 'tags', message: `A legenda tem ${count} hashtags; o limite é ${hashtagMax}.` });
  if (Number(src.width) > Number(src.height)) warnings.push({ code: 'NOT_VERTICAL', field: 'source', message: `Vídeo horizontal: no ${label} ele aparece pequeno. O formato da rede é vertical (9:16).` });
  const seconds = Number(src.durationSeconds) || 0;
  if (account) {
    if (m.publishAt) errors.push({ code: 'NO_NATIVE_SCHEDULING', field: 'publishAt', message: `O ${label} não agenda pela API. Envie agora, ou planeje sem a conta (o Calendário lembra e você posta pelo app).` });
    if (seconds && minSeconds && seconds < minSeconds) errors.push({ code: 'VIDEO_TOO_SHORT', field: 'source', message: `O ${label} só aceita vídeo a partir de ${minSeconds} s pela API.` });
    if (seconds && maxSeconds && seconds > maxSeconds) errors.push({ code: 'VIDEO_TOO_LONG', field: 'source', message: `O ${label} aceita até ${Math.round(maxSeconds / 60)} min pela API.` });
    if (maxBytes && Number(src.bytes) > maxBytes) errors.push({ code: 'FILE_TOO_LARGE', field: 'source', message: `O arquivo passa do limite do ${label} (${Math.round(maxBytes / 1024 ** 2)} MB).` });
    else if (advisedBytes && Number(src.bytes) > advisedBytes) warnings.push({ code: 'FILE_HEAVY', field: 'source', message: `Arquivo grande para o ${label}: exporte com menos bitrate se o envio falhar.` });
  }
  return { errors, warnings };
}

module.exports = { endpointsFor, request, authed, form, sleep, canceled, fetchAvatarFrom, videoFile, streamBody, shortValidate, caption, hashtag, isLoopbackUrl, PublishError, redact };
