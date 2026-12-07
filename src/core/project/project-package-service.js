'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { runIoSync, runIoAsync } = require('../lib/io-steps');
const {
  storage,
  uid,
  safeId,
  cleanFileName,
  isSubPath,
  atomicRenameSync,
  atomicWriteFileSync,
  atomicWriteJsonSync
} = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService, computeQuickFingerprintSync } = require('../media/media-service');
const { migrationService } = require('./migration-service');
const { FONT_DIR, BUNDLED_FONTS } = require('../fonts');

const { portableMetadata, verifyReview } = require('./portable-evidence');

const PACKAGE_FORMAT = 'creative-studio-project-package';
const PACKAGE_SCHEMA_VERSION = 2;
const APP_VERSION = '1.0.0';

const MAX_ZIP_ENTRIES = 2500;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 16 * 1024 * 1024 * 1024; // 16 GB
const MAX_SINGLE_METADATA_BYTES = 25 * 1024 * 1024; // 25 MB per JSON/HTML/text entry
const MAX_COMPRESSION_RATIO_METADATA = 200; // Guard against zip bombs on deflated files

const ALREADY_COMPRESSED_RE = /\.(mp4|mov|m4v|mkv|webm|avi|mp3|m4a|aac|ogg|flac|png|jpg|jpeg|webp|gif|woff2|woff|zip)$/i;
const FORBIDDEN_EXT_RE = /\.(exe|dll|sys|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|msi|msp|scr|com|cpl|hta|jar|sh|bash|zsh|py|rb|php|pl|lnk|reg|inf)$/i;
const ALLOWED_ARCHIVE_TOP_LEVEL = new Set(['timeline', 'analysis', 'compositions', 'raw', 'media', 'fonts', 'luts', 'plans', 'production']);
const ALLOWED_ARCHIVE_ROOT_FILES = new Set(['manifest.json', 'project.json']);

function toDosTimeDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = Math.max(1980, d.getFullYear()) - 1980;
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const mins = d.getMinutes();
  const secs = Math.floor(d.getSeconds() / 2);
  const dosTime = (hours << 11) | (mins << 5) | secs;
  const dosDate = (year << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function stripAbsolutePath(val) {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  // Return only portable basename — never leak host user directories
  return path.basename(trimmed.replace(/\\/g, '/'));
}

/**
 * Computes full SHA-256 and CRC-32 of a disk file in streaming chunks without buffering the entire file in RAM.
 */
/** SHA-256 e CRC-32 de um arquivo em blocos de 1 MB. Passos de E/S: ver src/core/lib/io-steps.js. */
function* hashFileSteps(filePath) {
  const stat = yield ['stat', filePath];
  const fd = yield ['open', filePath, 'r'];
  const sha = crypto.createHash('sha256');
  let crc = 0;
  const bufSize = 1024 * 1024;
  const buf = Buffer.allocUnsafe(Math.min(bufSize, Math.max(1, stat.size)));
  try {
    let offset = 0;
    while (offset < stat.size) {
      const n = yield ['read', fd, buf, 0, Math.min(buf.length, stat.size - offset), offset];
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      sha.update(slice);
      crc = zlib.crc32(slice, crc);
      offset += n;
    }
  } finally {
    yield ['close', fd];
  }
  return {
    bytes: stat.size,
    sha256: sha.digest('hex'),
    crc32: crc >>> 0,
    mtime: stat.mtime
  };
}

/**
 * Writes a standard ZIP file using STORE (method 0) for compressed media and DEFLATE (method 8) for metadata.
 * Streams disk files directly to the output descriptor so multi-hundred-MB packages stay low memory.
 * Passos de E/S (src/core/lib/io-steps.js): writeStandardZip roda síncrono, writeStandardZipAsync no pool de threads.
 */
function* writeZipSteps(outputPath, entries = []) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = yield ['open', tmpPath, 'w'];
  const cdRecords = [];
  let offset = 0;

  const writeChunk = function* (buf) {
    let written = 0;
    while (written < buf.length) {
      written += yield ['write', fd, buf, written, buf.length - written, offset + written];
    }
    offset += buf.length;
  };

  try {
    for (const entry of entries) {
      const normName = String(entry.archivePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!normName || normName.includes('..')) {
        throw new Error(`Caminho interno inválido no pacote: ${entry.archivePath}`);
      }
      const nameBuf = Buffer.from(normName, 'utf8');
      const { dosTime, dosDate } = toDosTimeDate(entry.mtime || new Date());

      let method = 0; // STORE
      let uncompSize = 0;
      let compSize = 0;
      let crc = 0;
      let memPayload = null;

      if (entry.buffer !== undefined) {
        const rawBuf = Buffer.isBuffer(entry.buffer) ? entry.buffer : Buffer.from(entry.buffer);
        uncompSize = rawBuf.length;
        crc = zlib.crc32(rawBuf) >>> 0;
        if (!ALREADY_COMPRESSED_RE.test(normName) && rawBuf.length > 64) {
          const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
          if (deflated.length < rawBuf.length) {
            method = 8;
            memPayload = deflated;
          } else {
            memPayload = rawBuf;
          }
        } else {
          memPayload = rawBuf;
        }
        compSize = memPayload.length;
      } else if (entry.filePath) {
        const meta = entry._hashed || (yield* hashFileSteps(entry.filePath));
        uncompSize = meta.bytes;
        crc = meta.crc32 >>> 0;
        if (!ALREADY_COMPRESSED_RE.test(normName) && meta.bytes > 64 && meta.bytes <= 32 * 1024 * 1024) {
          const rawBuf = yield ['readFile', entry.filePath];
          const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
          if (deflated.length < rawBuf.length) {
            method = 8;
            memPayload = deflated;
            compSize = deflated.length;
          } else {
            memPayload = rawBuf;
            compSize = rawBuf.length;
          }
        } else {
          method = 0; // STORE streaming directly from disk
          compSize = uncompSize;
        }
      } else {
        throw new Error(`Entrada de ZIP sem buffer nem filePath: ${normName}`);
      }

      if (uncompSize > 0xFFFFFFFF || compSize > 0xFFFFFFFF || offset > 0xFFFFFFFF) {
        throw Object.assign(
          new Error(`Arquivo excede o limite de 4 GB do formato ZIP padrão: ${normName}`),
          { statusCode: 400, code: 'ZIP_FILE_TOO_LARGE' }
        );
      }

      const localHeaderOffset = offset;
      const lfh = Buffer.alloc(30 + nameBuf.length);
      lfh.writeUInt32LE(0x04034b50, 0); // LFH signature
      lfh.writeUInt16LE(20, 4); // version needed 2.0
      lfh.writeUInt16LE(0x0800, 6); // UTF-8 bit 11
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt16LE(dosTime, 10);
      lfh.writeUInt16LE(dosDate, 12);
      lfh.writeUInt32LE(crc >>> 0, 14);
      lfh.writeUInt32LE(compSize >>> 0, 18);
      lfh.writeUInt32LE(uncompSize >>> 0, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28); // extra len
      nameBuf.copy(lfh, 30);
      yield* writeChunk(lfh);

      if (memPayload) {
        yield* writeChunk(memPayload);
      } else {
        // Stream from disk using bounded 1 MB chunk buffer
        const srcFd = yield ['open', entry.filePath, 'r'];
        try {
          const chunkBuf = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, uncompSize)));
          let pos = 0;
          while (pos < uncompSize) {
            const read = yield ['read', srcFd, chunkBuf, 0, Math.min(chunkBuf.length, uncompSize - pos), pos];
            if (read <= 0) break;
            yield* writeChunk(chunkBuf.subarray(0, read));
            pos += read;
          }
        } finally {
          yield ['close', srcFd];
        }
      }

      cdRecords.push({
        nameBuf,
        method,
        dosTime,
        dosDate,
        crc: crc >>> 0,
        compSize: compSize >>> 0,
        uncompSize: uncompSize >>> 0,
        localHeaderOffset: localHeaderOffset >>> 0
      });
    }

    const cdStart = offset;
    for (const rec of cdRecords) {
      const cdfh = Buffer.alloc(46 + rec.nameBuf.length);
      cdfh.writeUInt32LE(0x02014b50, 0);
      cdfh.writeUInt16LE(20, 4); // version made by
      cdfh.writeUInt16LE(20, 6); // version needed
      cdfh.writeUInt16LE(0x0800, 8); // UTF-8
      cdfh.writeUInt16LE(rec.method, 10);
      cdfh.writeUInt16LE(rec.dosTime, 12);
      cdfh.writeUInt16LE(rec.dosDate, 14);
      cdfh.writeUInt32LE(rec.crc, 16);
      cdfh.writeUInt32LE(rec.compSize, 20);
      cdfh.writeUInt32LE(rec.uncompSize, 24);
      cdfh.writeUInt16LE(rec.nameBuf.length, 28);
      cdfh.writeUInt16LE(0, 30); // extra
      cdfh.writeUInt16LE(0, 32); // comment
      cdfh.writeUInt16LE(0, 34); // disk start
      cdfh.writeUInt16LE(0, 36); // internal attrs
      cdfh.writeUInt32LE(0, 38); // external attrs
      cdfh.writeUInt32LE(rec.localHeaderOffset, 42);
      rec.nameBuf.copy(cdfh, 46);
      yield* writeChunk(cdfh);
    }

    const cdSize = offset - cdStart;
    if (cdStart > 0xFFFFFFFF || cdSize > 0xFFFFFFFF || cdRecords.length > 0xFFFF) {
      throw Object.assign(new Error('O pacote excedeu os limites do diretório central ZIP.'), { statusCode: 400 });
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(cdRecords.length, 8);
    eocd.writeUInt16LE(cdRecords.length, 10);
    eocd.writeUInt32LE(cdSize >>> 0, 12);
    eocd.writeUInt32LE(cdStart >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    yield* writeChunk(eocd);
  } catch (err) {
    try { yield ['close', fd]; } catch {}
    try { if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }

  yield ['close', fd];
  atomicRenameSync(tmpPath, outputPath);
  return fs.statSync(outputPath).size;
}
const writeStandardZip = (outputPath, entries = []) => runIoSync(writeZipSteps(outputPath, entries));
const writeStandardZipAsync = (outputPath, entries = []) => runIoAsync(writeZipSteps(outputPath, entries));

/**
 * Validates and parses a ZIP archive's central directory cleanly, enforcing path traversal,
 * symlink, extension whitelist, entry count, and zip-bomb bounds before extracting anything.
 */
function readAndValidateZipIndex(zipPath) {
  if (!zipPath || !fs.existsSync(zipPath)) {
    throw Object.assign(new Error(`Arquivo de pacote não encontrado: ${zipPath}`), {
      statusCode: 404,
      code: 'PACKAGE_NOT_FOUND'
    });
  }
  const stat = fs.statSync(zipPath);
  if (!stat.isFile() || stat.size < 22) {
    throw Object.assign(new Error('Arquivo .zip inválido ou vazio.'), {
      statusCode: 400,
      code: 'INVALID_ZIP_ARCHIVE'
    });
  }

  const fd = fs.openSync(zipPath, 'r');
  try {
    const tailSize = Math.min(stat.size, 65557);
    const tailBuf = Buffer.allocUnsafe(tailSize);
    fs.readSync(fd, tailBuf, 0, tailSize, stat.size - tailSize);

    let eocdOffsetInTail = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailSize) {
          eocdOffsetInTail = i;
          break;
        }
      }
    }
    if (eocdOffsetInTail < 0) {
      throw Object.assign(new Error('Pacote inválido: cabeçalho ZIP (EOCD) não encontrado ou corrompido.'), {
        statusCode: 400,
        code: 'INVALID_ZIP_EOCD'
      });
    }

    const totalEntries = tailBuf.readUInt16LE(eocdOffsetInTail + 10);
    const cdSize = tailBuf.readUInt32LE(eocdOffsetInTail + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdOffsetInTail + 16);

    if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
      throw Object.assign(new Error(`Pacote inválido ou excessivamente fragmentado (${totalEntries} entradas).`), {
        statusCode: 400,
        code: 'ZIP_ENTRY_LIMIT_EXCEEDED'
      });
    }
    if (cdSize > 32 * 1024 * 1024 || cdOffset + cdSize > stat.size) {
      throw Object.assign(new Error('Diretório central do pacote ZIP inválido ou truncado.'), {
        statusCode: 400,
        code: 'INVALID_ZIP_CENTRAL_DIR'
      });
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    const entries = [];
    const seenPaths = new Set();
    let totalUncompressedBytes = 0;
    let cursor = 0;

    for (let idx = 0; idx < totalEntries; idx++) {
      if (cursor + 46 > cdSize || cdBuf.readUInt32LE(cursor) !== 0x02014b50) {
        throw Object.assign(new Error('Entrada de diretório central ZIP corrompida.'), {
          statusCode: 400,
          code: 'CORRUPTED_ZIP_ENTRY'
        });
      }

      const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
      const flags = cdBuf.readUInt16LE(cursor + 8);
      const method = cdBuf.readUInt16LE(cursor + 10);
      const crc = cdBuf.readUInt32LE(cursor + 16);
      const compSize = cdBuf.readUInt32LE(cursor + 20);
      const uncompSize = cdBuf.readUInt32LE(cursor + 24);
      const nameLen = cdBuf.readUInt16LE(cursor + 28);
      const extraLen = cdBuf.readUInt16LE(cursor + 30);
      const commentLen = cdBuf.readUInt16LE(cursor + 32);
      const externalAttrs = cdBuf.readUInt32LE(cursor + 38);
      const localHeaderOffset = cdBuf.readUInt32LE(cursor + 42);

      if (cursor + 46 + nameLen + extraLen + commentLen > cdSize) {
        throw Object.assign(new Error('Metadados de entrada ZIP truncados.'), {
          statusCode: 400,
          code: 'TRUNCATED_ZIP_ENTRY'
        });
      }

      const rawName = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
      cursor += 46 + nameLen + extraLen + commentLen;

      // Reject encrypted ZIP entries
      if ((flags & 0x0001) !== 0) {
        throw Object.assign(new Error(`Pacote criptografado não é suportado (${rawName}).`), {
          statusCode: 400,
          code: 'ENCRYPTED_ZIP_NOT_SUPPORTED'
        });
      }

      // Reject Unix symlinks
      const madeHostOs = versionMadeBy >> 8;
      if (madeHostOs === 3 || madeHostOs === 19) {
        const mode = (externalAttrs >>> 16) & 0o170000;
        if (mode === 0o120000) {
          throw Object.assign(new Error(`[SECURITY_SYMLINK] Entrada simbólica (symlink) proibida no pacote: ${rawName}`), {
            statusCode: 403,
            code: 'SECURITY_SYMLINK'
          });
        }
      }

      // Security check: path traversal, drive letters, UNC paths, NUL bytes
      if (!rawName || /[\0\r\n]/.test(rawName) || rawName.startsWith('/') || rawName.startsWith('\\') || /^[a-zA-Z]:/.test(rawName) || rawName.startsWith('//')) {
        throw Object.assign(new Error(`[SECURITY_UNSAFE_PATH] Caminho inseguro detectado no pacote: "${rawName}"`), {
          statusCode: 403,
          code: 'SECURITY_UNSAFE_PATH'
        });
      }
      const norm = rawName.replace(/\\/g, '/');
      if (norm.endsWith('/')) continue; // skip harmless directory placeholders after validation

      const segments = norm.split('/');
      if (segments.some(s => !s || s === '.' || s === '..')) {
        throw Object.assign(new Error(`[SECURITY_PATH_TRAVERSAL] Tentativa de path traversal bloqueada: "${rawName}"`), {
          statusCode: 403,
          code: 'SECURITY_PATH_TRAVERSAL'
        });
      }

      if (seenPaths.has(norm)) {
        throw Object.assign(new Error(`[SECURITY_DUPLICATE_ENTRY] Entrada duplicada suspeita no pacote: "${norm}"`), {
          statusCode: 400,
          code: 'SECURITY_DUPLICATE_ENTRY'
        });
      }
      seenPaths.add(norm);

      // Strict structure whitelist (never allow stray system/config files)
      const isRootAllowed = segments.length === 1 && ALLOWED_ARCHIVE_ROOT_FILES.has(segments[0]);
      const isSubtreeAllowed = segments.length >= 2 && ALLOWED_ARCHIVE_TOP_LEVEL.has(segments[0]);
      if (!isRootAllowed && !isSubtreeAllowed) {
        throw Object.assign(new Error(`[SECURITY_UNEXPECTED_FILE] Arquivo inesperado fora da estrutura permitida do pacote: "${norm}"`), {
          statusCode: 400,
          code: 'SECURITY_UNEXPECTED_FILE'
        });
      }

      // Block forbidden executable/script/key file extensions and sensitive config files
      const leafName = segments[segments.length - 1];
      const inMediaFolder = segments[0] === 'raw' || segments[0] === 'media';
      const isSensitiveConfig =
        /(?:^|\/)\.(env|git|npmrc|ssh)/i.test(norm) ||
        /\.(pem|key|pfx|p12)$/i.test(norm) ||
        (!inMediaFolder && /(mcp-token|credentials|secrets?\.json|studio-state\.json|runtime-endpoint\.json)/i.test(leafName));
      if (FORBIDDEN_EXT_RE.test(norm) || isSensitiveConfig) {
        throw Object.assign(new Error(`[SECURITY_FORBIDDEN_FILE_TYPE] Tipo de arquivo proibido no pacote: "${norm}"`), {
          statusCode: 403,
          code: 'SECURITY_FORBIDDEN_FILE_TYPE'
        });
      }

      if (![0, 8].includes(method)) {
        throw Object.assign(new Error(`Método de compressão não suportado (${method}) para: "${norm}"`), {
          statusCode: 400,
          code: 'UNSUPPORTED_ZIP_METHOD'
        });
      }

      if (compSize > stat.size || localHeaderOffset + 30 > stat.size) {
        throw Object.assign(new Error(`Tamanhos declarados inválidos no pacote para: "${norm}"`), {
          statusCode: 400,
          code: 'INVALID_ZIP_SIZE'
        });
      }

      // Compression bomb guard on compressed entries
      if (method === 8) {
        const effectiveComp = Math.max(1, compSize);
        if (uncompSize / effectiveComp > MAX_COMPRESSION_RATIO_METADATA && uncompSize > 1024 * 1024) {
          throw Object.assign(new Error(`[SECURITY_ZIP_BOMB] Taxa de compressão suspeita (possível zip bomb) em: "${norm}"`), {
            statusCode: 413,
            code: 'SECURITY_ZIP_BOMB'
          });
        }
      }

      totalUncompressedBytes += uncompSize;
      if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw Object.assign(new Error('[SECURITY_PACKAGE_TOO_LARGE] O pacote excede o limite máximo seguro de descompactação (16 GB).'), {
          statusCode: 413,
          code: 'SECURITY_PACKAGE_TOO_LARGE'
        });
      }

      entries.push({
        archivePath: norm,
        segments,
        method,
        crc: crc >>> 0,
        compSize,
        uncompSize,
        localHeaderOffset
      });
    }

    return {
      packageBytes: stat.size,
      totalUncompressedBytes,
      entries
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readZipEntryBuffer(fd, entry, maxBytes = MAX_SINGLE_METADATA_BYTES) {
  if (entry.uncompSize > maxBytes || entry.compSize > maxBytes) {
    throw Object.assign(new Error(`[SECURITY_METADATA_TOO_LARGE] Arquivo de metadados excede o tamanho permitido: ${entry.archivePath}`), {
      statusCode: 413,
      code: 'SECURITY_METADATA_TOO_LARGE'
    });
  }
  const lfh = Buffer.allocUnsafe(30);
  fs.readSync(fd, lfh, 0, 30, entry.localHeaderOffset);
  if (lfh.readUInt32LE(0) !== 0x04034b50) {
    throw Object.assign(new Error(`Cabeçalho local corrompido para: ${entry.archivePath}`), {
      statusCode: 400,
      code: 'CORRUPTED_ZIP_LFH'
    });
  }
  const nameLen = lfh.readUInt16LE(26);
  const extraLen = lfh.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;

  const compBuf = Buffer.allocUnsafe(entry.compSize);
  let read = 0;
  while (read < entry.compSize) {
    const n = fs.readSync(fd, compBuf, read, entry.compSize - read, dataOffset + read);
    if (n <= 0) break;
    read += n;
  }
  if (read !== entry.compSize) {
    throw Object.assign(new Error(`Dados truncados para: ${entry.archivePath}`), { statusCode: 400 });
  }

  let outBuf;
  if (entry.method === 0) {
    outBuf = compBuf;
  } else {
    outBuf = zlib.inflateRawSync(compBuf, { maxOutputLength: Math.min(maxBytes, entry.uncompSize + 64) });
  }

  if (outBuf.length !== entry.uncompSize) {
    throw Object.assign(new Error(`Tamanho real difere do cabeçalho ZIP em: ${entry.archivePath}`), {
      statusCode: 400,
      code: 'ZIP_SIZE_MISMATCH'
    });
  }
  const actualCrc = zlib.crc32(outBuf) >>> 0;
  if (actualCrc !== (entry.crc >>> 0)) {
    throw Object.assign(new Error(`Checksum CRC-32 inválido em: ${entry.archivePath}`), {
      statusCode: 400,
      code: 'ZIP_CRC_MISMATCH'
    });
  }
  return outBuf;
}

/** Extrai uma entrada para destFile conferindo CRC-32 e SHA-256. Passos de E/S: ver src/core/lib/io-steps.js. */
function* extractZipEntrySteps(fd, entry, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });

  if (entry.method === 8 || entry.uncompSize <= 8 * 1024 * 1024) {
    const buf = readZipEntryBuffer(fd, entry, 512 * 1024 * 1024);
    atomicWriteFileSync(destFile, buf);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    return { bytes: buf.length, sha256 };
  }

  // Stream STORE large media file in 1 MB chunks, verifying CRC-32 and SHA-256 on the fly
  const lfh = Buffer.allocUnsafe(30);
  yield ['read', fd, lfh, 0, 30, entry.localHeaderOffset];
  if (lfh.readUInt32LE(0) !== 0x04034b50) {
    throw Object.assign(new Error(`Cabeçalho local corrompido para: ${entry.archivePath}`), { statusCode: 400 });
  }
  const nameLen = lfh.readUInt16LE(26);
  const extraLen = lfh.readUInt16LE(28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen;

  const tmpDest = `${destFile}.${process.pid}.${Date.now()}.tmp`;
  const outFd = yield ['open', tmpDest, 'w'];
  const sha = crypto.createHash('sha256');
  let crc = 0;
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let remaining = entry.compSize;
  let srcPos = dataOffset;
  let totalWritten = 0;

  try {
    while (remaining > 0) {
      const toRead = Math.min(buf.length, remaining);
      const n = yield ['read', fd, buf, 0, toRead, srcPos];
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      sha.update(slice);
      crc = zlib.crc32(slice, crc);
      let written = 0;
      while (written < n) {
        written += yield ['write', outFd, slice, written, n - written, null];
      }
      remaining -= n;
      srcPos += n;
      totalWritten += n;
    }
  } catch (err) {
    try { yield ['close', outFd]; } catch {}
    try { if (fs.existsSync(tmpDest)) fs.rmSync(tmpDest, { force: true }); } catch {}
    throw err;
  }
  yield ['close', outFd];

  if (totalWritten !== entry.uncompSize || (crc >>> 0) !== (entry.crc >>> 0)) {
    try { if (fs.existsSync(tmpDest)) fs.rmSync(tmpDest, { force: true }); } catch {}
    throw Object.assign(new Error(`Falha de integridade durante extração de: ${entry.archivePath}`), {
      statusCode: 400,
      code: 'ZIP_INTEGRITY_ERROR'
    });
  }

  atomicRenameSync(tmpDest, destFile);
  return { bytes: totalWritten, sha256: sha.digest('hex') };
}

class ProjectPackageService {
  constructor(deps = {}) {
    this.storage = deps.storage || storage;
    this.timelineEngine = deps.timelineEngine || timelineEngine;
    this.mediaService = deps.mediaService || mediaService;
    this.migrationService = deps.migrationService || migrationService;
  }

  _collectProjectExportPlan(projectId, mode = 'full', planOptions = {}) {
    return runIoSync(this._exportPlanSteps(projectId, mode, planOptions));
  }

  *_exportPlanSteps(projectId, mode = 'full', planOptions = {}) {
    const id = safeId(projectId);
    const project = this.storage.getProject(id);
    if (!project) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), {
        statusCode: 404,
        code: 'PROJECT_NOT_FOUND'
      });
    }
    const cleanMode = mode === 'lightweight' ? 'lightweight' : 'full';
    const paths = this.storage.projectPaths(id);
    const timeline = JSON.parse(JSON.stringify(this.timelineEngine.getTimeline(id)));
    const rawMediaIndex = readJsonSafe(path.join(paths.analysis, 'media-index.json'), {}) || {};

    // Identify physical media files present in raw/ or legacyMedia/
    const mediaDiskMap = new Map();
    for (const dir of [paths.raw, paths.legacyMedia]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (mediaDiskMap.has(name)) continue;
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) {
            mediaDiskMap.set(name, { name, filePath: full, bytes: st.size, mtime: st.mtime });
          }
        } catch {}
      }
    }

    // Build portable media index + references (no host absolute paths!)
    const portableMediaIndex = {};
    const allMediaNames = new Set([
      ...mediaDiskMap.keys(),
      ...Object.keys(rawMediaIndex || {})
    ]);
    for (const clip of timeline.clips || []) {
      if (clip?.mediaName) {
        allMediaNames.add(path.basename(String(clip.mediaName)));
      }
    }

    const mediaReferences = [];
    const missingMediaItems = [];
    const mediaEntries = [];
    let mediaBytes = 0;
    // Direitos de efeitos sonoros de bibliotecas locais (sound design): uso nas próprias produções não
    // implica redistribuição. Pacote marca esses arquivos; excludeRestricted=true os deixa de fora.
    const soundRights = readJsonSafe(path.join(paths.analysis, 'sound-provenance.json'), {}) || {};
    const rightsNotices = [];

    for (const name of allMediaNames) {
      const cleanName = path.basename(String(name));
      if (!cleanName) continue;
      const disk = mediaDiskMap.get(cleanName) || null;
      const idxMeta = rawMediaIndex[cleanName] || {};

      let sha256 = idxMeta.sha256 || null;
      let fingerprint = idxMeta.fingerprint || null;
      let bytes = disk ? disk.bytes : (Number(idxMeta.bytes) || 0);
      let diskStats = null;

      if (disk) {
        if (!sha256 || cleanMode === 'full') {
          diskStats = yield* hashFileSteps(disk.filePath);
          sha256 = diskStats.sha256;
          bytes = diskStats.bytes;
        }
        if (!fingerprint) {
          try {
            fingerprint = computeQuickFingerprintSync(disk.filePath).fingerprint;
          } catch {}
        }
      } else {
        missingMediaItems.push({
          mediaName: cleanName,
          displayName: idxMeta.displayName || cleanName,
          expectedBytes: bytes,
          sha256
        });
      }

      const portableEntry = {
        name: cleanName,
        displayName: idxMeta.displayName || cleanName.replace(/^(m|seg)-[a-f0-9]{12}_/i, ''),
        kind: idxMeta.kind || (idxMeta.isImage ? 'image' : idxMeta.video ? 'video' : 'audio'),
        bytes,
        sha256,
        fingerprint,
        duration: Number(idxMeta.duration) || 0,
        width: idxMeta.width || null,
        height: idxMeta.height || null,
        fps: idxMeta.fps || null, fpsRate: idxMeta.fpsRate || null, sourceTimebase: idxMeta.sourceTimebase || null,
        bitRate: idxMeta.bitRate || null,
        video: Boolean(idxMeta.video),
        audio: Boolean(idxMeta.audio),
        isImage: Boolean(idxMeta.isImage),
        videoCodec: idxMeta.videoCodec || null,
        audioCodec: idxMeta.audioCodec || null,
        sampleRate: idxMeta.sampleRate || null,
        channels: idxMeta.channels || null,
        originalFileName: stripAbsolutePath(idxMeta.originalPath || idxMeta.displayName || cleanName),
        includedInPackage: Boolean(cleanMode === 'full' && disk)
      };
      if (idxMeta.syntheticVoice) portableEntry.syntheticVoice = idxMeta.syntheticVoice;
      if (idxMeta.privateVoiceReference) {
        portableEntry.privateVoiceReference = true;
        portableEntry.includedInPackage = planOptions.includePrivateVoiceReferences === true && portableEntry.includedInPackage;
        rightsNotices.push({ mediaName: cleanName, included: portableEntry.includedInPackage, message: 'Referência privada de voz; excluída por padrão. Compartilhamento exige escolha explícita.' });
      }
      const rights = soundRights[cleanName]?.rights;
      const restricted = rights && rights.redistribution === false;
      if (restricted) {
        portableEntry.rights = { license: rights.license, redistribution: false, source: soundRights[cleanName].source };
        if (planOptions.excludeRestricted) portableEntry.includedInPackage = false;
        rightsNotices.push({ mediaName: cleanName, license: rights.license, included: portableEntry.includedInPackage, message: portableEntry.includedInPackage ? 'Som de biblioteca licenciada sem direito de redistribuição: o pacote serve para mover SEU projeto; não compartilhe com terceiros.' : 'Excluído do pacote (sem direito de redistribuição); reassocie a biblioteca local ao importar.' });
      }
      portableMediaIndex[cleanName] = portableEntry;
      mediaReferences.push(portableEntry);

      if (cleanMode === 'full' && disk && portableEntry.includedInPackage) {
        mediaBytes += disk.bytes;
        mediaEntries.push({
          archivePath: `raw/${cleanName}`,
          category: 'media',
          filePath: disk.filePath,
          _hashed: diskStats
        });
      }
    }

    // Sanitize timeline clips (strip any absolute host paths)
    timeline.revision = 'revision-1';
    timeline.revisionNumber = 1;
    timeline.history = { undo: [], redo: [] };
    for (const clip of timeline.clips || []) {
      if (!clip || typeof clip !== 'object') continue;
      if (clip.mediaName) {
        const baseName = path.basename(String(clip.mediaName));
        clip.mediaName = baseName;
        const ref = portableMediaIndex[baseName];
        if (ref) {
          clip.mediaBytes = ref.bytes || clip.mediaBytes || 0;
          if (ref.sha256) clip.mediaSha256 = ref.sha256;
          if (ref.fingerprint) clip.mediaFingerprint = ref.fingerprint;
        }
      }
      if (clip.originalPath) clip.originalPath = stripAbsolutePath(clip.originalPath);
      if (clip.relinkedFrom) delete clip.relinkedFrom;
      if (clip.resolvedPath) delete clip.resolvedPath;
      if (clip.filePath) delete clip.filePath;
      if (clip.externalPath) delete clip.externalPath;
      if (clip.sourcePath) delete clip.sourcePath;
      if (cleanMode === 'lightweight' && clip.mediaName) {
        clip.missingMedia = true;
      }
    }

    // Sanitize project metadata
    const sanitizedProject = {
      id: project.id,
      workspaceId: project.workspaceId,
      title: project.title,
      type: project.type,
      format: project.format,
      resolution: project.resolution,
      fps: timeline.settings.fps || project.fps, fpsRate: timeline.settings.fpsRate || project.fpsRate,
      topic: project.topic || '',
      hook: project.hook || '',
      stage: project.stage || 'edicao',
      duration: project.duration || '0:00',
      targetDurationSeconds: project.targetDurationSeconds || 0,
      scenes: Array.isArray(project.scenes) ? project.scenes : [],
      capture: project.capture || {},
      editing: project.editing || {},
      editingNotes: project.editingNotes || '',
      thumbStatus: project.thumbStatus || 'pendente',
      thumbConcept: project.thumbConcept || '',
      altTitle: project.altTitle || '',
      expectedRetention: project.expectedRetention || 50,
      tags: Array.isArray(project.tags) ? project.tags : [],
      created: project.created,
      updatedAt: project.updatedAt
    };

    // Collect analysis JSONs (*.transcript.json, *.scenes.json, *.silences.json, *.storyboard.json)
    const analysisEntries = [];
    let analysisBytes = 0;
    const collectMetadata = (dir, prefix) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name), rel = `${prefix}/${ent.name}`;
          if (ent.isDirectory() && ['intelligence', 'depth', 'direction', 'professional-workflows', 'professional-speech', 'narrations'].includes(ent.name)) collectMetadata(full, rel);
        if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name === 'media-index.json' || /jobs|lease|request/i.test(ent.name)) continue;
        const data = readJsonSafe(full);
        if (!data || fs.statSync(full).size > MAX_SINGLE_METADATA_BYTES) continue;
        const buffer = Buffer.from(JSON.stringify(portableMetadata(data)));
        analysisBytes += buffer.length;
        analysisEntries.push({ archivePath: rel, category: 'analysis', buffer });
      }
    };
    collectMetadata(paths.analysis, 'analysis');
    collectMetadata(path.join(paths.base, 'plans'), 'plans');
    collectMetadata(path.join(paths.base, 'production'), 'production');

    // Collect compositions & sanitize spec/index
    const compEntries = [];
    let compositionsBytes = 0;
    let compositionsCount = 0;
    const compIndexPath = path.join(paths.compositions, 'compositions-index.json');
    if (fs.existsSync(compIndexPath)) {
      const rawCompIdx = readJsonSafe(compIndexPath, []);
      const sanitizeCompMeta = item => {
        if (!item || typeof item !== 'object') return item;
        const copy = portableMetadata(item);
        if (copy.renderedVideoPath) delete copy.renderedVideoPath;
        if (copy.htmlPath) delete copy.htmlPath;
        return copy;
      };
      const cleanCompIdx = Array.isArray(rawCompIdx)
        ? rawCompIdx.map(sanitizeCompMeta)
        : rawCompIdx;
      compositionsCount = Array.isArray(cleanCompIdx) ? cleanCompIdx.length : 0;
      const compIdxBuf = Buffer.from(JSON.stringify(cleanCompIdx, null, 2), 'utf8');
      compositionsBytes += compIdxBuf.length;
      compEntries.push({
        archivePath: 'compositions/compositions-index.json',
        category: 'compositions',
        buffer: compIdxBuf
      });

      const compList = Array.isArray(cleanCompIdx) ? cleanCompIdx : (cleanCompIdx?.items || []);
      for (const c of compList) {
        const compId = safeId(c?.id);
        if (!compId) continue;
        const compDir = path.join(paths.compositions, compId);
        if (!fs.existsSync(compDir)) continue;
        const spec = readJsonSafe(path.join(compDir, 'spec.json'), {});
        const evidenceId = spec.review?.evidenceId;
        if (/^[a-f0-9]{64}$/.test(evidenceId || '')) {
          const cacheDir = path.join(compDir, 'cache', evidenceId);
          const result = readJsonSafe(path.join(cacheDir, 'result.json'));
          if (result) {
            const portable = portableMetadata(result);
            if (portable.diagnostics?.frames) portable.diagnostics.frames = portable.diagnostics.frames.map(f => ({ ...f, file: path.basename(f.file || '') }));
            const buffer = Buffer.from(JSON.stringify(portable));
            compEntries.push({ archivePath: `compositions/${compId}/cache/${evidenceId}/result.json`, category: 'evidence', buffer });
            compositionsBytes += buffer.length;
            for (const sample of fs.readdirSync(cacheDir).filter(f => /^sample-\d+\.png$/.test(f))) {
              const full = path.join(cacheDir, sample);
              if (fs.statSync(full).size > MAX_SINGLE_METADATA_BYTES) continue;
              compEntries.push({ archivePath: `compositions/${compId}/cache/${evidenceId}/${sample}`, category: 'evidence', filePath: full });
              compositionsBytes += fs.statSync(full).size;
            }
          }
        }
        for (const fName of fs.readdirSync(compDir)) {
          if (FORBIDDEN_EXT_RE.test(fName)) continue;
          const full = path.join(compDir, fName);
          try {
            const st = fs.statSync(full);
            if (!st.isFile() || st.size > MAX_SINGLE_METADATA_BYTES) continue;
            if (fName === 'spec.json') {
              const spec = sanitizeCompMeta(readJsonSafe(full, {}));
              const buf = Buffer.from(JSON.stringify(spec, null, 2), 'utf8');
              compositionsBytes += buf.length;
              compEntries.push({
                archivePath: `compositions/${compId}/spec.json`,
                category: 'compositions',
                buffer: buf
              });
            } else {
              compositionsBytes += st.size;
              compEntries.push({
                archivePath: `compositions/${compId}/${fName}`,
                category: 'compositions',
                filePath: full
              });
            }
          } catch {}
        }
      }
    }

    // Collect custom/redistributable fonts used by project + bundled OFL fonts
    const fontEntries = [];
    const customFontsMeta = [];
    let fontsBytes = 0;
    const seenFontNames = new Set();

    const addFontFile = (fullPath, licenseSource = 'project-local') => {
      const base = path.basename(fullPath);
      if (seenFontNames.has(base) || !/\.(ttf|otf|woff2|woff|txt)$/i.test(base)) return;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile() || st.size > MAX_SINGLE_METADATA_BYTES) return;
        seenFontNames.add(base);
        fontsBytes += st.size;
        fontEntries.push({
          archivePath: `fonts/${base}`,
          category: 'fonts',
          filePath: fullPath
        });
        if (!base.endsWith('.txt')) {
          customFontsMeta.push({ file: base, bytes: st.size, source: licenseSource });
        }
      } catch {}
    };

    const projectFontsDir = path.join(paths.base, 'fonts');
    if (fs.existsSync(projectFontsDir)) {
      for (const f of fs.readdirSync(projectFontsDir)) {
        addFontFile(path.join(projectFontsDir, f), 'project-local');
      }
    }
    if (fs.existsSync(FONT_DIR)) {
      for (const bf of BUNDLED_FONTS) {
        const fp = path.join(FONT_DIR, bf.file);
        if (fs.existsSync(fp)) addFontFile(fp, 'bundled-ofl');
      }
      for (const f of fs.readdirSync(FONT_DIR)) {
        if (/^OFL.*\.txt$/i.test(f)) addFontFile(path.join(FONT_DIR, f), 'bundled-ofl');
      }
    }

    // Collect project 3D LUTs (.cube + luts-index.json)
    const lutEntries = [];
    let lutsBytes = 0;
    if (paths.luts && fs.existsSync(paths.luts)) {
      for (const f of fs.readdirSync(paths.luts)) {
        if (!/(\.cube|luts-index\.json)$/i.test(f) || FORBIDDEN_EXT_RE.test(f)) continue;
        const full = path.join(paths.luts, f);
        try {
          const st = fs.statSync(full);
          if (!st.isFile() || st.size > MAX_SINGLE_METADATA_BYTES) continue;
          lutsBytes += st.size;
          lutEntries.push({
            archivePath: `luts/${f}`,
            category: 'luts',
            filePath: full
          });
        } catch {}
      }
    }

    const projectJsonBuf = Buffer.from(JSON.stringify(portableMetadata(sanitizedProject), null, 2), 'utf8');
    const timelineJsonBuf = Buffer.from(JSON.stringify(portableMetadata(timeline), null, 2), 'utf8');
    const mediaIndexBuf = Buffer.from(JSON.stringify(portableMediaIndex, null, 2), 'utf8');

    const metadataBytes = projectJsonBuf.length + timelineJsonBuf.length + mediaIndexBuf.length;
    const dataEntries = [
      { archivePath: 'project.json', category: 'metadata', buffer: projectJsonBuf },
      { archivePath: 'timeline/timeline.json', category: 'timeline', buffer: timelineJsonBuf },
      { archivePath: 'analysis/media-index.json', category: 'analysis', buffer: mediaIndexBuf },
      ...analysisEntries,
      ...compEntries,
      ...fontEntries,
      ...lutEntries,
      ...mediaEntries
    ];

    const totalUncompressedBytes = metadataBytes + analysisBytes + compositionsBytes + fontsBytes + lutsBytes + mediaBytes;

    return {
      project: sanitizedProject,
      timeline,
      mode: cleanMode,
      mediaReferences,
      missingMediaItems,
      rightsNotices,
      customFonts: customFontsMeta,
      dataEntries,
      counts: {
        mediaFiles: mediaEntries.length,
        mediaReferences: mediaReferences.length,
        compositions: compositionsCount,
        analysisFiles: analysisEntries.length + 1,
        fonts: customFontsMeta.length,
        luts: lutEntries.filter(e => e.archivePath.endsWith('.cube')).length,
        missingMedia: missingMediaItems.length
      },
      breakdown: {
        metadataBytes,
        mediaBytes,
        compositionsBytes,
        analysisBytes,
        fontsBytes,
        lutsBytes
      },
      totalUncompressedBytes
    };
  }

  estimateExportPackage(projectId, options = {}) {
    const id = safeId(projectId);
    const project = this.storage.getProject(id);
    if (!project) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), {
        statusCode: 404,
        code: 'PROJECT_NOT_FOUND'
      });
    }

    const paths = this.storage.projectPaths(id);
    const tl = this.timelineEngine.getTimeline(id);
    const rawMediaIndex = readJsonSafe(path.join(paths.analysis, 'media-index.json'), {}) || {};

    let mediaBytes = 0;
    let mediaCount = 0;
    const diskNames = new Set();
    for (const dir of [paths.raw, paths.legacyMedia]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (diskNames.has(name)) continue;
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) {
            diskNames.add(name);
            mediaCount++;
            mediaBytes += st.size;
          }
        } catch {}
      }
    }

    let analysisBytes = 0;
    let analysisFiles = 1;
    if (fs.existsSync(paths.analysis)) {
      for (const f of fs.readdirSync(paths.analysis)) {
        if (!f.endsWith('.json')) continue;
        try {
          const st = fs.statSync(path.join(paths.analysis, f));
          if (st.isFile()) {
            analysisBytes += st.size;
            if (f !== 'media-index.json') analysisFiles++;
          }
        } catch {}
      }
    }

    let compositionsBytes = 0;
    let compositionsCount = 0;
    const compList = readJsonSafe(path.join(paths.compositions, 'compositions-index.json'), []);
    if (Array.isArray(compList)) compositionsCount = compList.length;
    if (fs.existsSync(paths.compositions)) {
      const walkSize = d => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isFile()) compositionsBytes += fs.statSync(p).size;
          else if (e.isDirectory()) walkSize(p);
        }
      };
      try { walkSize(paths.compositions); } catch {}
    }

    let fontsBytes = 0;
    let fontCount = 0;
    const seenFonts = new Set();
    for (const dir of [path.join(paths.base, 'fonts'), FONT_DIR]) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (seenFonts.has(f) || !/\.(ttf|otf|woff2|woff|txt)$/i.test(f)) continue;
        try {
          const st = fs.statSync(path.join(dir, f));
          if (st.isFile()) {
            seenFonts.add(f);
            fontsBytes += st.size;
            if (!f.endsWith('.txt')) fontCount++;
          }
        } catch {}
      }
    }

    let timelineBytes = 0;
    try { timelineBytes = fs.statSync(path.join(paths.timeline, 'timeline.json')).size; } catch {}

    const report = this.migrationService.getProjectIntegrityReport(this.storage, id);
    const metaBytes = timelineBytes + 4096;
    const lightRaw = metaBytes + analysisBytes + compositionsBytes + fontsBytes;
    const fullRaw = lightRaw + mediaBytes;

    // Estimated compressed size: text/JSON compresses ~65%, media STORE ~100%
    const textEstimatedZip = Math.max(2048, Math.round((metaBytes + analysisBytes + compositionsBytes) * 0.4) + fontsBytes);
    const fullEstimatedZip = textEstimatedZip + mediaBytes;

    const requestedMode = options.mode === 'lightweight' ? 'lightweight' : 'full';
    const defaultFileName = `${cleanFileName(project.title || project.id, 'projeto')}-${requestedMode}.zip`;

    return {
      ok: true,
      projectId: id,
      title: project.title,
      mode: requestedMode,
      defaultFileName,
      totalReferencesCount: Object.keys(rawMediaIndex).length || mediaCount + report.missingCount,
      missingMediaCount: report.missingCount,
      missingMediaItems: report.missingItems,
      counts: {
        mediaFiles: mediaCount,
        compositions: compositionsCount,
        analysisFiles,
        fonts: fontCount,
        clipCount: Array.isArray(tl.clips) ? tl.clips.length : 0
      },
      estimates: {
        full: {
          mode: 'full',
          rawBytes: fullRaw,
          estimatedZipBytes: fullEstimatedZip,
          mediaBytes,
          otherBytes: lightRaw,
          includesMedia: true
        },
        lightweight: {
          mode: 'lightweight',
          rawBytes: lightRaw,
          estimatedZipBytes: textEstimatedZip,
          mediaBytes: 0,
          otherBytes: lightRaw,
          includesMedia: false
        }
      }
    };
  }

  exportProjectPackage(projectId, options = {}) {
    return runIoSync(this._exportSteps(projectId, options));
  }

  /** Igual a exportProjectPackage, sem parar o servidor: hash, leitura e escrita do ZIP rodam no pool de threads. */
  exportProjectPackageAsync(projectId, options = {}) {
    return runIoAsync(this._exportSteps(projectId, options));
  }

  *_exportSteps(projectId, options = {}) {
    const cleanMode = options.mode === 'lightweight' ? 'lightweight' : 'full';
    const overwrite = Boolean(options.overwrite);
    const plan = yield* this._exportPlanSteps(projectId, cleanMode, { excludeRestricted: options.excludeRestricted !== false, includePrivateVoiceReferences: options.includePrivateVoiceReferences === true });

    let outPath = String(options.outputPath || '').trim();
    if (!outPath) {
      const exportsDir = this.storage.getDesktopSettings().exportsDir || path.join(this.storage.projectPaths(projectId).exports);
      fs.mkdirSync(exportsDir, { recursive: true });
      const slug = cleanFileName(plan.project.title || plan.project.id, 'projeto');
      outPath = path.join(exportsDir, `${slug}-${cleanMode}.zip`);
    } else {
      outPath = path.resolve(outPath);
      if (!/\.zip$/i.test(outPath)) outPath = `${outPath}.zip`;
    }

    if (fs.existsSync(outPath) && !overwrite) {
      throw Object.assign(new Error(`O arquivo de destino já existe: ${outPath}`), {
        statusCode: 409,
        code: 'DESTINATION_EXISTS'
      });
    }

    // Arquivos pequenos que não são mídia (composições, amostras da revisão, fontes, LUTs) entram como lidos agora.
    // Na exportação assíncrona o projeto continua editável: um arquivo regravado entre o hash do manifesto e a escrita
    // do ZIP quebraria a integridade na importação. As mídias são lidas na escrita (não mudam depois de importadas).
    for (const entry of plan.dataEntries) {
      if (!entry.filePath || entry.buffer !== undefined || entry.category === 'media') continue;
      const st = yield ['stat', entry.filePath];
      if (st.size > 32 * 1024 * 1024) continue;
      entry.buffer = yield ['readFile', entry.filePath];
      delete entry.filePath;
      delete entry._hashed;
    }

    const fileManifestEntries = [];
    for (const entry of plan.dataEntries) {
      if (entry.buffer) {
        const sha256 = crypto.createHash('sha256').update(entry.buffer).digest('hex');
        fileManifestEntries.push({
          archivePath: entry.archivePath,
          category: entry.category,
          bytes: entry.buffer.length,
          sha256
        });
      } else if (entry.filePath) {
        const stats = entry._hashed || (yield* hashFileSteps(entry.filePath));
        entry._hashed = stats;
        fileManifestEntries.push({
          archivePath: entry.archivePath,
          category: entry.category,
          bytes: stats.bytes,
          sha256: stats.sha256
        });
      }
    }

    const manifest = {
      packageFormat: PACKAGE_FORMAT,
      schemaVersion: PACKAGE_SCHEMA_VERSION,
      appVersion: APP_VERSION,
      exportedAt: new Date().toISOString(),
      mode: cleanMode,
      projectSummary: {
        id: plan.project.id,
        title: plan.project.title,
        format: plan.project.format,
        resolution: plan.project.resolution,
        fps: plan.project.fps,
        durationSeconds: plan.timeline.duration || 0,
        clipCount: Array.isArray(plan.timeline.clips) ? plan.timeline.clips.length : 0,
        mediaCount: plan.counts.mediaReferences,
        includedMediaCount: plan.counts.mediaFiles,
        compositionCount: plan.counts.compositions
      },
      customFonts: plan.customFonts,
      mediaReferences: plan.mediaReferences,
      rightsNotices: plan.rightsNotices.length ? plan.rightsNotices : undefined,
      files: fileManifestEntries
    };

    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    const allZipEntries = [
      { archivePath: 'manifest.json', buffer: manifestBuf },
      ...plan.dataEntries
    ];

    const writtenBytes = yield* writeZipSteps(outPath, allZipEntries);

    this.storage.recordAudit({
      client: options.client || 'user',
      transport: 'internal',
      tool: 'project_export_package',
      projectId,
      status: 'ok',
      summary: `Pacote portátil (${cleanMode}) exportado para ${path.basename(outPath)} (${fileManifestEntries.length + 1} arquivos)`
    });

    return {
      ok: true,
      projectId,
      mode: cleanMode,
      outputPath: outPath,
      bytes: writtenBytes,
      fileCount: allZipEntries.length,
      missingMediaCount: plan.counts.missingMedia,
      missingMediaItems: plan.missingMediaItems,
      rightsNotices: plan.rightsNotices.length ? plan.rightsNotices : undefined,
      manifest
    };
  }

  inspectProjectPackage(packagePath) {
    const resolvedZip = path.resolve(String(packagePath || '').trim());
    const index = readAndValidateZipIndex(resolvedZip);

    const manifestEntry = index.entries.find(e => e.archivePath === 'manifest.json');
    const projectEntry = index.entries.find(e => e.archivePath === 'project.json');
    const timelineEntry = index.entries.find(e => e.archivePath === 'timeline/timeline.json');

    if (!manifestEntry || !projectEntry || !timelineEntry) {
      throw Object.assign(
        new Error('Pacote inválido: faltam arquivos obrigatórios (manifest.json, project.json ou timeline/timeline.json).'),
        { statusCode: 400, code: 'PACKAGE_MISSING_REQUIRED_FILES' }
      );
    }

    const fd = fs.openSync(resolvedZip, 'r');
    let manifest;
    let project;
    let timeline;
    try {
      manifest = JSON.parse(readZipEntryBuffer(fd, manifestEntry).toString('utf8'));
      project = JSON.parse(readZipEntryBuffer(fd, projectEntry).toString('utf8'));
      timeline = JSON.parse(readZipEntryBuffer(fd, timelineEntry).toString('utf8'));
    } catch (err) {
      if (err.code) throw err;
      throw Object.assign(new Error(`Metadados JSON corrompidos no pacote: ${err.message}`), {
        statusCode: 400,
        code: 'PACKAGE_CORRUPTED_JSON'
      });
    } finally {
      fs.closeSync(fd);
    }

    if (manifest?.packageFormat !== PACKAGE_FORMAT || !Number.isInteger(manifest?.schemaVersion) || manifest.schemaVersion > PACKAGE_SCHEMA_VERSION) {
      throw Object.assign(new Error('Formato ou versão de manifesto incompatível com Phanes.'), {
        statusCode: 400,
        code: 'UNSUPPORTED_PACKAGE_FORMAT'
      });
    }
    if (!project?.title || !Array.isArray(timeline?.clips) || !Array.isArray(timeline?.tracks)) {
      throw Object.assign(new Error('Dados de projeto ou timeline inválidos dentro do pacote.'), {
        statusCode: 400,
        code: 'INVALID_PACKAGE_PAYLOAD'
      });
    }

    // Verify all files listed in manifest.files exist inside the ZIP archive with matching declared sizes
    const entryMap = new Map(index.entries.map(e => [e.archivePath, e]));
    if (!Array.isArray(manifest.files)) {
      throw Object.assign(new Error('Manifesto inválido: lista "files" ausente.'), {
        statusCode: 400,
        code: 'INVALID_MANIFEST_FILES'
      });
    }
    for (const mf of manifest.files) {
      const zipRec = entryMap.get(mf.archivePath);
      if (!zipRec) {
        throw Object.assign(new Error(`Arquivo declarado no manifesto não encontrado no pacote: ${mf.archivePath}`), {
          statusCode: 400,
          code: 'PACKAGE_MISSING_DECLARED_FILE'
        });
      }
      if (Number.isFinite(mf.bytes) && zipRec.uncompSize !== mf.bytes) {
        throw Object.assign(new Error(`Tamanho divergente para "${mf.archivePath}" (${zipRec.uncompSize} vs ${mf.bytes}).`), {
          statusCode: 400,
          code: 'PACKAGE_SIZE_MISMATCH'
        });
      }
    }

    const existingProjects = this.storage.listProjects();
    const idMatch = existingProjects.find(p => p.id === project.id) || null;
    const existingTitles = new Set(
      existingProjects.map(p => String(p.title || '').trim().toLowerCase()).filter(Boolean)
    );
    const titleMatch = existingProjects.find(p => String(p.title || '').trim().toLowerCase() === String(project.title || '').trim().toLowerCase()) || null;
    let suggestedTitle = project.title;
    if (titleMatch) {
      let candidate = `${project.title} (Importado)`.slice(0, 160);
      let n = 2;
      while (existingTitles.has(candidate.toLowerCase())) {
        candidate = `${project.title} (Importado ${n})`.slice(0, 160);
        n++;
      }
      suggestedTitle = candidate;
    }

    const mediaRefs = Array.isArray(manifest.mediaReferences) ? manifest.mediaReferences : [];
    const includedCount = mediaRefs.filter(m => m.includedInPackage).length;
    const externalCount = mediaRefs.length - includedCount;

    return {
      ok: true,
      packagePath: resolvedZip,
      packageBytes: index.packageBytes,
      totalUncompressedBytes: index.totalUncompressedBytes,
      fileCount: index.entries.length,
      manifest,
      projectSummary: {
        originalId: project.id,
        title: project.title,
        format: project.format || timeline.settings?.aspectRatio || '16:9',
        resolution: project.resolution || timeline.settings?.resolution || '1080p',
        fps: project.fps || timeline.settings?.fps || 30,
        durationSeconds: timeline.duration || 0,
        clipCount: timeline.clips.length,
        compositionCount: manifest.projectSummary?.compositionCount || 0
      },
      conflicts: {
        hasConflict: Boolean(idMatch || titleMatch),
        idExists: Boolean(idMatch),
        titleExists: Boolean(titleMatch),
        existingProjectId: idMatch?.id || titleMatch?.id || null,
        existingProjectTitle: idMatch?.title || titleMatch?.title || null,
        suggestedTitle
      },
      mediaSummary: {
        totalCount: mediaRefs.length,
        includedCount,
        externalCount,
        references: mediaRefs
      },
      securityCheck: {
        passed: true,
        checks: ['zip_structure', 'path_traversal_blocked', 'symlink_blocked', 'extension_whitelist', 'zip_bomb_guard', 'manifest_integrity']
      }
    };
  }

  importProjectPackage(packagePath, options = {}) {
    return runIoSync(this._importSteps(packagePath, options));
  }

  /** Igual a importProjectPackage, sem parar o servidor: extração, hash e cópias rodam no pool de threads. */
  importProjectPackageAsync(packagePath, options = {}) {
    return runIoAsync(this._importSteps(packagePath, options));
  }

  *_importSteps(packagePath, options = {}) {
    const rawPolicy = String(options.conflictPolicy || 'new_project').trim().toLowerCase();
    let conflictPolicy;
    if (rawPolicy === 'new' || rawPolicy === 'new_project') {
      conflictPolicy = 'new_project';
    } else if (rawPolicy === 'replace' || rawPolicy === 'replace_existing') {
      conflictPolicy = 'replace_existing';
    } else if (rawPolicy === 'abort') {
      conflictPolicy = 'abort';
    } else {
      throw Object.assign(
        new Error(`Política de conflito inválida: "${options.conflictPolicy}". Use "new_project", "replace_existing" ou "abort".`),
        { statusCode: 400, code: 'INVALID_CONFLICT_POLICY' }
      );
    }

    if (conflictPolicy === 'replace_existing' && options.confirmReplace !== true) {
      throw Object.assign(new Error('Substituir um projeto existente exige confirmação explícita (confirmReplace: true).'), {
        statusCode: 400,
        code: 'CONFIRMATION_REQUIRED'
      });
    }

    const inspected = this.inspectProjectPackage(packagePath);
    if (conflictPolicy === 'abort' && inspected.conflicts?.hasConflict) {
      throw Object.assign(
        new Error(
          `Importação abortada por conflito: já existe um projeto correspondente (${inspected.conflicts.existingProjectTitle || inspected.conflicts.existingProjectId}).`
        ),
        {
          statusCode: 409,
          code: 'PROJECT_EXISTS'
        }
      );
    }

    const resolvedZip = inspected.packagePath;
    const index = readAndValidateZipIndex(resolvedZip);
    const manifestMap = new Map((inspected.manifest.files || []).map(f => [f.archivePath, f]));

    const projectsRoot = path.resolve(this.storage.getProjectsDir());
    fs.mkdirSync(projectsRoot, { recursive: true });
    const stagingId = `.import-staging-${uid('pkg')}`;
    const stagingDir = path.join(projectsRoot, stagingId);
    fs.mkdirSync(stagingDir, { recursive: true });

    const fd = yield ['open', resolvedZip, 'r'];
    try {
      for (const entry of index.entries) {
        if (entry.archivePath === 'manifest.json') continue;
        const targetDest = path.resolve(stagingDir, ...entry.segments);
        if (!isSubPath(targetDest, stagingDir)) {
          throw Object.assign(new Error(`[SECURITY_EXTRACTION_ESCAPE] Caminho de extração inválido detectado: ${entry.archivePath}`), {
            statusCode: 403,
            code: 'SECURITY_EXTRACTION_ESCAPE'
          });
        }

        const extracted = yield* extractZipEntrySteps(fd, entry, targetDest);
        const mf = manifestMap.get(entry.archivePath);
        if (mf) {
          if (Number.isFinite(mf.bytes) && extracted.bytes !== mf.bytes) {
            throw Object.assign(new Error(`Integridade comprometida (tamanho) em: ${entry.archivePath}`), {
              statusCode: 400,
              code: 'INTEGRITY_SIZE_MISMATCH'
            });
          }
          if (mf.sha256 && extracted.sha256 !== mf.sha256) {
            throw Object.assign(new Error(`Integridade comprometida (SHA-256) em: ${entry.archivePath}`), {
              statusCode: 400,
              code: 'INTEGRITY_SHA256_MISMATCH'
            });
          }
        }
      }
    } catch (err) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      throw err;
    } finally {
      yield ['close', fd];
    }

    // Parse staged files & reconstruct references into a clean project
    let createdProject = null;
    try {
      const stagedProject = JSON.parse(fs.readFileSync(path.join(stagingDir, 'project.json'), 'utf8'));
      const stagedTimeline = JSON.parse(fs.readFileSync(path.join(stagingDir, 'timeline', 'timeline.json'), 'utf8'));
      const stagedMediaIdxPath = path.join(stagingDir, 'analysis', 'media-index.json');
      const stagedMediaIdx = readJsonSafe(stagedMediaIdxPath, {});

      const customTitle = String(options.customTitle || '').trim();
      const baseTitle = String(stagedProject.title || 'Projeto Importado').trim().slice(0, 160) || 'Projeto Importado';

      let newProjectId = uid('proj');
      let targetTitle = (customTitle || baseTitle).slice(0, 160);
      const idBusy = Boolean(this.storage.getProject(stagedProject.id));
      const conflictTargetId = inspected.conflicts?.existingProjectId || null;

      if (conflictPolicy === 'replace_existing' && options.confirmReplace === true) {
        if (conflictTargetId && this.storage.getProject(conflictTargetId)) {
          try {
            const { backupRecoveryService } = require('./backup-recovery-service');
            backupRecoveryService.createSnapshot(conflictTargetId, {
              label: 'Backup automático antes de importar pacote por cima',
              kind: 'pre-import',
              createdBy: options.client || 'package-import'
            });
          } catch {}
          this.storage.deleteProject(conflictTargetId, { deleteFiles: true, createBackup: true });
          newProjectId = conflictTargetId;
        } else {
          newProjectId = (!idBusy && safeId(stagedProject.id)) || uid('proj');
        }
      } else if (conflictPolicy === 'new_project') {
        while (this.storage.getProject(newProjectId)) {
          newProjectId = uid('proj');
        }
        if (!customTitle && inspected.conflicts?.titleExists) {
          const existingTitles = new Set(
            this.storage.listProjects().map(p => String(p.title || '').trim().toLowerCase()).filter(Boolean)
          );
          let candidate = `${baseTitle} (Importado)`.slice(0, 160);
          let n = 2;
          while (existingTitles.has(candidate.toLowerCase())) {
            candidate = `${baseTitle} (Importado ${n})`.slice(0, 160);
            n++;
          }
          targetTitle = candidate;
        }
      } else {
        newProjectId = (!idBusy && safeId(stagedProject.id)) || uid('proj');
      }

      // Resolve workspace ID (fall back to active/first workspace if imported from another installation with custom workspace)
      const workspaces = this.storage.listWorkspaces();
      const hasWorkspace = workspaces.some(w => w.id === stagedProject.workspaceId);
      const workspaceId = hasWorkspace ? stagedProject.workspaceId : (this.storage.getState().activeWorkspaceId || workspaces[0].id);

      createdProject = this.storage.createProject({
        ...stagedProject,
        id: newProjectId,
        workspaceId,
        title: targetTitle,
        pinned: Boolean(options.pinned)
      });

      const dstPaths = this.storage.projectPaths(createdProject.id);

      // Move extracted directories into project base (preserving strict sandbox)
      const moveFolderContents = (srcSub, dstSub) => {
        if (!fs.existsSync(srcSub)) return;
        fs.mkdirSync(dstSub, { recursive: true });
        for (const item of fs.readdirSync(srcSub, { withFileTypes: true })) {
          const s = path.join(srcSub, item.name);
          const d = path.join(dstSub, item.name);
          if (item.isDirectory()) {
            moveFolderContents(s, d);
          } else if (item.isFile()) {
            atomicRenameSync(s, d);
          }
        }
      };

      moveFolderContents(path.join(stagingDir, 'raw'), dstPaths.raw);
      moveFolderContents(path.join(stagingDir, 'media'), dstPaths.raw); // Normalize legacy media/ into raw/
      moveFolderContents(path.join(stagingDir, 'analysis'), dstPaths.analysis);
      moveFolderContents(path.join(stagingDir, 'compositions'), dstPaths.compositions);
      moveFolderContents(path.join(stagingDir, 'fonts'), path.join(dstPaths.base, 'fonts'));
      moveFolderContents(path.join(stagingDir, 'luts'), dstPaths.luts);
      for (const dir of ['plans', 'production']) moveFolderContents(path.join(stagingDir, dir), path.join(dstPaths.base, dir));

      // Reconstruct internal references in timeline.json
      const nowIso = new Date().toISOString();
      stagedTimeline.projectId = createdProject.id;
      stagedTimeline.revision = 'revision-1';
      stagedTimeline.revisionNumber = 1;
      stagedTimeline.history = { undo: [], redo: [] };
      stagedTimeline.updatedAt = nowIso;
      stagedTimeline.updatedBy = 'package-import';
      stagedTimeline.lastSummary = `Importado de pacote (${inspected.manifest.mode})`;

      for (const clip of stagedTimeline.clips || []) {
        if (!clip || typeof clip !== 'object') continue;
        if (clip.mediaName) {
          const cleanName = path.basename(String(clip.mediaName));
          clip.mediaName = cleanName;
          const existsInRaw = fs.existsSync(path.join(dstPaths.raw, cleanName));
          if (existsInRaw) {
            delete clip.missingMedia;
            delete clip.missing;
          } else {
            clip.missingMedia = true;
          }
        }
      }

      this.timelineEngine.saveTimelineToDisk(createdProject.id, stagedTimeline, { saveRevisionSnapshot: true });

      // Reconstruct media-index.json with actual local status
      const rebuiltMediaIndex = {};
      if (stagedMediaIdx && typeof stagedMediaIdx === 'object') {
        for (const [k, meta] of Object.entries(stagedMediaIdx)) {
          if (!meta || typeof meta !== 'object') continue;
          const cleanName = path.basename(k);
          const rawFile = path.join(dstPaths.raw, cleanName);
          const exists = fs.existsSync(rawFile);
          rebuiltMediaIndex[cleanName] = {
            ...meta,
            name: cleanName,
            missing: !exists,
            mtimeMs: exists ? fs.statSync(rawFile).mtimeMs : null,
            originalPath: exists ? rawFile : (meta.originalFileName || cleanName)
          };
        }
      }
      atomicWriteJsonSync(path.join(dstPaths.analysis, 'media-index.json'), rebuiltMediaIndex);

      // Reconstruct compositions-index.json and spec.json projectIds
      const compIdxPath = path.join(dstPaths.compositions, 'compositions-index.json');
      if (fs.existsSync(compIdxPath)) {
        const compIdx = readJsonSafe(compIdxPath, []);
        const updateComp = item => {
          if (!item || typeof item !== 'object') return item;
          const next = { ...item, projectId: createdProject.id };
          if (next.renderedMediaName) {
            next.renderedVideoPath = path.join(dstPaths.raw, path.basename(next.renderedMediaName));
          }
          if (safeId(next.id)) {
            const specPath = path.join(dstPaths.compositions, safeId(next.id), 'spec.json');
            if (fs.existsSync(specPath)) {
              const spec = readJsonSafe(specPath, {});
              spec.projectId = createdProject.id;
              if (spec.renderedMediaName) {
                spec.renderedVideoPath = path.join(dstPaths.raw, path.basename(spec.renderedMediaName));
              }
              atomicWriteJsonSync(specPath, spec);
            }
          }
          return next;
        };
        if (Array.isArray(compIdx)) {
          atomicWriteJsonSync(compIdxPath, compIdx.map(updateComp));
        }
      }

      // Optional auto-relink if caller supplied searchMediaDirectory (especially helpful for lightweight imports)
      let relinkResult = null;
      if (options.searchMediaDirectory && fs.existsSync(options.searchMediaDirectory)) {
        try {
          relinkResult = yield* this.migrationService.relinkSteps(this.storage, createdProject.id, {
            searchDirectory: options.searchMediaDirectory,
            allowAmbiguous: false
          });
        } catch {}
      }

      const evidenceValidation = { preserved: [], invalidated: [] };
      const { creativeEngine } = require('../creative/creative-engine');
      if (fs.existsSync(dstPaths.compositions)) for (const entry of fs.readdirSync(dstPaths.compositions, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const specFile = path.join(dstPaths.compositions, entry.name, 'spec.json');
        const spec = readJsonSafe(specFile);
        if (!spec || spec.engine !== 'open-creative/1') continue;
        spec.projectId = createdProject.id;
        const evidenceId = spec.review?.evidenceId;
        const dir = /^[a-f0-9]{64}$/.test(evidenceId || '') ? path.join(dstPaths.compositions, entry.name, 'cache', evidenceId) : null;
        const result = dir && readJsonSafe(path.join(dir, 'result.json'));
        let framesValid = Boolean(result?.diagnostics?.frames?.length);
        if (result?.diagnostics?.frames) for (const f of result.diagnostics.frames) {
          f.file = path.join(dir, path.basename(f.file || ''));
          if (!fs.existsSync(f.file) || (yield* hashFileSteps(f.file)).sha256 !== f.hash) framesValid = false;
        }
        const approved = framesValid && verifyReview(createdProject.id, spec, result, creativeEngine);
        if (spec.review?.approved) {
          if (approved) evidenceValidation.preserved.push(spec.id);
          else { spec.review = { ...spec.review, approved: false, invalidatedReason: 'Portable source, assets, runtime or rendered evidence do not match', invalidatedAt: new Date().toISOString() }; evidenceValidation.invalidated.push(spec.id); }
        }
        if (approved) {
          yield ['copy', path.join(dstPaths.raw, path.basename(spec.renderedMediaName)), path.join(dir, 'composition.webm')];
          result.videoPath = path.join(dir, 'composition.webm');
        }
        if (result) atomicWriteJsonSync(path.join(dir, 'result.json'), result);
        atomicWriteJsonSync(specFile, spec);
      }
      if (Array.isArray(readJsonSafe(compIdxPath))) {
        const idx = readJsonSafe(compIdxPath).map(c => readJsonSafe(path.join(dstPaths.compositions, safeId(c.id), 'spec.json'), c));
        atomicWriteJsonSync(compIdxPath, idx);
      }
      const rebindMetadata = dir => {
        if (!fs.existsSync(dir)) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, e.name);
          if (e.isDirectory()) rebindMetadata(file);
          else if (e.isFile() && e.name.endsWith('.json')) {
            const data = readJsonSafe(file); if (!data) continue;
            const visit = o => { if (!o || typeof o !== 'object') return; if (o.projectId) o.projectId = createdProject.id; for (const v of Object.values(o)) visit(v); };
            visit(data); atomicWriteJsonSync(file, data);
          }
        }
      };
      for (const dir of [dstPaths.analysis, path.join(dstPaths.base, 'plans'), path.join(dstPaths.base, 'production')]) rebindMetadata(dir);
      const integrityReport = this.migrationService.getProjectIntegrityReport(this.storage, createdProject.id);
      this.storage.updateProject(createdProject.id, {
        missingMedia: integrityReport.missingCount > 0,
        missingMediaFiles: integrityReport.missingItems.map(m => ({
          mediaName: m.mediaName,
          originalPath: m.lastKnownPath || m.displayName
        }))
      });

      this.storage.recordAudit({
        client: options.client || 'user',
        transport: 'internal',
        tool: 'project_import_package',
        projectId: createdProject.id,
        status: 'ok',
        summary: `Pacote portátil (${inspected.manifest.mode}) importado como "${createdProject.title}"`
      });

      return {
        ok: true,
        project: this.storage.getProject(createdProject.id),
        importedMode: inspected.manifest.mode,
        integrityReport,
        evidenceValidation,
        relinkResult
      };
    } catch (err) {
      if (createdProject?.id) {
        try { this.storage.deleteProject(createdProject.id, { deleteFiles: true, createBackup: false }); } catch {}
      }
      throw err;
    } finally {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
  }
}

const projectPackageService = new ProjectPackageService();

module.exports = {
  projectPackageService,
  ProjectPackageService,
  writeStandardZip,
  writeStandardZipAsync,
  readAndValidateZipIndex,
  PACKAGE_FORMAT,
  PACKAGE_SCHEMA_VERSION
};
