'use strict';
// Respostas e corpo dos pedidos: JSON, erro com status, arquivo com Range. NEXT é o que uma rota devolve quando o
// pedido não é dela (http.js passa para a seguinte).
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const NEXT = Symbol('próxima rota');

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(JSON.stringify(payload));
}

function sendError(res, statusCode, message, extra = {}) {
  sendJson(res, statusCode, { ok: false, error: message, ...extra });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload da requisição excede o limite permitido');
      err.statusCode = 413;
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('JSON inválido no corpo da requisição'), { statusCode: 400, code: 'INVALID_JSON' });
  }
}

/** Corpo binário (logo, fonte) com limite. */
async function readRawBody(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Arquivo maior que o limite permitido'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Erros dos módulos de marca e modelos trazem status; os demais seguem para o tratador geral. */
async function brandRoute(res, fn, okStatus = 200) {
  try { return sendJson(res, okStatus, await fn()); }
  catch (err) { if (err.status) return sendError(res, err.status, err.message, { code: err.code }); throw err; }
}

function mapErrorStatus(err) {
  if (Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600) {
    return err.statusCode;
  }
  const code = err?.code || '';
  const msg = String(err?.message || '');
  if (
    err?.name === 'RevisionConflictError' ||
    ['REVISION_CONFLICT', 'PLAN_REVISION_CONFLICT', 'REVIEW_CYCLE_LIMIT_REACHED', 'FILE_EXISTS', 'OUTPUT_FILE_EXISTS', 'PROJECT_EXISTS', 'ACTIVE_PROJECT_JOBS'].includes(code) ||
    /em uso|conflito/i.test(msg)
  ) {
    return 409;
  }
  if (
    [
      'DIR_NOT_WRITABLE',
      'FORBIDDEN_FILE_TYPE',
      'SECURITY_FORBIDDEN_FILE_TYPE',
      'UNSAFE_ARCHIVE_PATH',
      'SECURITY_UNSAFE_PATH',
      'SECURITY_PATH_TRAVERSAL',
      'SECURITY_SYMLINK',
      'SECURITY_SYMLINK_FORBIDDEN',
      'SECURITY_EXTRACTION_ESCAPE'
    ].includes(code)
  ) {
    return 403;
  }
  if (
    ['PROJECT_NOT_FOUND', 'PLAN_NOT_FOUND', 'MEDIA_NOT_FOUND', 'SEGMENT_NOT_FOUND', 'OUTPUT_FILE_NOT_FOUND', 'SNAPSHOT_NOT_FOUND', 'BACKUP_NOT_FOUND', 'PACKAGE_NOT_FOUND', 'NO_STORYBOARD'].includes(code) ||
    /não encontrad[oa]|not found/i.test(msg)
  ) {
    return 404;
  }
  if (
    [
      'PAYLOAD_TOO_LARGE',
      'ZIP_BOMB',
      'SECURITY_ZIP_BOMB',
      'ARCHIVE_TOO_LARGE',
      'SECURITY_PACKAGE_TOO_LARGE',
      'SECURITY_METADATA_TOO_LARGE'
    ].includes(code)
  ) {
    return 413;
  }
  if (
    [
      'UNKNOWN_OPERATION',
      'INVALID_PROJECT',
      'INVALID_PLAN_ID',
      'BEAT_NOT_FOUND',
      'ITEM_NOT_FOUND',
      'INVALID_JSON',
      'INVALID_PLAN',
      'INVALID_DIRECTORY_PATH',
      'INVALID_SETTINGS_DIR',
      'INVALID_OUTPUT_DIR',
      'INVALID_PACKAGE',
      'INVALID_MANIFEST',
      'INTEGRITY_ERROR',
      'CONFIRMATION_REQUIRED',
      'NOT_A_DIRECTORY',
      'DIR_NOT_FOUND',
      'DIR_CREATE_FAILED',
      'ENCODER_UNAVAILABLE',
      'FFMPEG_UNAVAILABLE'
    ].includes(code) ||
    /inválid[oa]|obrigatóri[oa]|bloqueada|fora do clipe|Selecione|Informe|desconhecida|vazia|corrompid[oa]|Traversal/i.test(msg)
  ) {
    return 400;
  }
  return 500;
}

function getMimeType(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  return (
    {
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.ogg': 'audio/ogg',
      '.flac': 'audio/flac',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.json': 'application/json; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.woff2': 'font/woff2'
    }[ext] || 'application/octet-stream'
  );
}

// Vídeo e áudio pedidos "daqui até o fim" (bytes=N-, como o <video> do navegador pede) saem em pedaços de até
// MEDIA_CHUNK_BYTES. Com a resposta sem fim, o navegador para de ler quando o elemento parado já tem o bastante e
// segura a conexão; ele só abre 6 por servidor. Num multicâmera de três gravações de 46 min mais o som externo, as 6
// ficavam com 4 mídias paradas, o canal de eventos e uma tira de miniaturas em geração, e o pedido seguinte (a busca
// de um visor, a própria API) esperava 37 s ou mais sem nem chegar aqui. Com o pedaço entregue a conexão volta para a
// fila e o navegador pede o seguinte quando precisa. Medido: 8 MB ainda prendia; 2 MB solta e não encarece a busca
// num 4K60 de 50 Mbps (mediana 57 ms contra 60 sem limite); 1 MB custa 82 ms, 512 KB 143 ms, 256 KB 554 ms.
// Faixas com fim declarado (a reserva de quadros do arrasto) saem inteiras.
const MEDIA_CHUNK_BYTES = 2 * 1024 * 1024;

async function streamFileWithRange(req, res, filePath, displayName) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('Not a file');
  } catch {
    return sendError(res, 404, 'Arquivo não encontrado');
  }

  let start = 0;
  let end = stat.size - 1;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      start = match[1] ? +match[1] : 0;
      end = match[2] ? +match[2] : stat.size - 1;
      if (start > end || start >= stat.size) {
        return sendError(res, 416, 'Faixa de bytes inválida');
      }
      if (match[1] && !match[2] && /^(video|audio)\//.test(getMimeType(displayName))) end = Math.min(end, start + MEDIA_CHUNK_BYTES - 1);
      res.writeHead(206, {
        'content-type': getMimeType(displayName),
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store'
      });
    }
  }

  if (!res.headersSent) {
    res.writeHead(200, {
      'content-type': getMimeType(displayName),
      'content-length': stat.size,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store'
    });
  }

  fs.createReadStream(filePath, { start, end }).pipe(res);
}

module.exports = {
  NEXT,
  sendJson,
  sendError,
  readJsonBody,
  readRawBody,
  brandRoute,
  mapErrorStatus,
  streamFileWithRange
};
