'use strict';
// Gravação atômica e utilitários de arquivo. Sem dependências do projeto: pode ser importado por qualquer módulo.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { runIoSync } = require('./io-steps');

function isSubPath(candidate, parent) {
  if (!candidate || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, Math.max(1, ms));
  } catch {}
}

function atomicRenameSync(tmpPath, targetPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code) && attempt < 4) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  if (lastErr && ['EPERM', 'EBUSY', 'EACCES', 'EXDEV'].includes(lastErr.code)) {
    fs.copyFileSync(tmpPath, targetPath);
    try { fs.unlinkSync(tmpPath); } catch {}
    return;
  }
  throw lastErr;
}

/**
 * Grava o temporário e força os dados ao disco (fsync) antes do rename: sem isso, uma queda de energia logo depois da
 * troca podia deixar o arquivo novo com o nome certo e o conteúdo ainda no cache do sistema (zerado ou truncado).
 * Custo medido: ~2 ms numa timeline de 1,9 MB (2.000 clipes) e ~0,6 ms numa pequena (.qa/perf-round2-player).
 * O fsync do diretório (que tornaria o próprio rename durável) não existe no Windows; não é simulado aqui.
 */
function writeFileDurableSync(file, data, encoding) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, data, encoding);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// durable: false = sem fsync, para cópias que podem se perder numa queda (instantâneos de revisão do histórico)
function atomicWriteFileSync(targetPath, data, { encoding = 'utf8', backup = false, durable = true } = {}) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpFile = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    if (durable) writeFileDurableSync(tmpFile, data, encoding);
    else fs.writeFileSync(tmpFile, data, encoding);
    if (backup && fs.existsSync(targetPath)) {
      try {
        const st = fs.statSync(targetPath);
        if (st.size > 0) {
          fs.copyFileSync(targetPath, `${targetPath}.bak`);
        }
      } catch {}
    }
    atomicRenameSync(tmpFile, targetPath);
  } catch (err) {
    // disco cheio ou pasta sem permissão: o temporário pela metade não fica na pasta e o arquivo anterior segue inteiro
    try { fs.unlinkSync(tmpFile); } catch {}
    throw writeFailure(err, targetPath);
  }
}

/**
 * Falha de gravação nas palavras de quem edita. "ENOSPC: no space left on device, write" chegava cru ao aviso do
 * editor; o código do sistema continua em err.code e o erro original em err.cause.
 */
function writeFailure(err, targetPath, { subject = 'a alteração não foi salva', retry = 'repita a edição' } = {}) {
  if (!err || err.saveFailure) return err;
  const where = path.dirname(path.resolve(targetPath));
  const drive = path.parse(where).root.replace(/[\\/]+$/, '');
  let message = null;
  if (err.code === 'ENOSPC' || err.code === 'EDQUOT') {
    message = `Sem espaço no disco${drive ? ` ${drive}` : ''}: ${subject}. Libere espaço e ${retry}. O que já estava salvo continua inteiro.`;
  } else if (['EPERM', 'EACCES', 'EROFS', 'EBUSY'].includes(err.code)) {
    message = `Sem permissão para gravar: ${subject}. Veja se a pasta está protegida contra gravação ou aberta em outro programa.`;
  } else if (err.code === 'ENOENT') {
    message = `A pasta não está acessível: ${subject}. Veja se o disco continua conectado.`;
  }
  if (!message) return err;
  // a pasta entra na frase quando cabe no aviso do editor (ele corta em 260 caracteres); sempre vai em err.path
  if (err.code !== 'ENOSPC' && err.code !== 'EDQUOT' && message.length + where.length < 230) message = `${message} Pasta: ${where}`;
  const out = new Error(message, { cause: err });
  out.code = err.code;
  out.path = targetPath;
  out.saveFailure = true;
  if (err.code === 'ENOSPC' || err.code === 'EDQUOT') out.statusCode = 507;
  return out;
}

/**
 * Temporários de gravações atômicas interrompidas (processo morto entre o write e o rename) ficavam para sempre ao
 * lado do arquivo. Remove os de um processo que já não existe e os com mais de 10 min (nenhuma gravação demora isso);
 * os recentes de um processo vivo (o servidor MCP pode gravar na mesma pasta) ficam. Uma vez por pasta por processo.
 */
const STALE_TMP_RE = /\.(\d+)\.(\d{12,})(?:\.[0-9a-f]{6})?\.tmp$/;
const sweptTmpDirs = new Set();
function pidAlive(pid) {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}
function sweepStaleTempFiles(dir, { maxAgeMs = 10 * 60 * 1000 } = {}) {
  const key = path.resolve(dir).toLowerCase();
  if (sweptTmpDirs.has(key)) return 0;
  sweptTmpDirs.add(key);
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  const now = Date.now();
  for (const name of names) {
    const m = STALE_TMP_RE.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      const age = now - fs.statSync(file).mtimeMs;
      if (age < maxAgeMs && pidAlive(Number(m[1]))) continue;
      fs.unlinkSync(file);
      removed++;
    } catch {}
  }
  return removed;
}

function atomicWriteJsonSync(targetPath, obj, options = {}) {
  return atomicWriteFileSync(targetPath, JSON.stringify(obj, null, 2), { encoding: 'utf8', ...options });
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (num === process.pid) return true;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Copia uma pasta inteira. Passos de E/S (./io-steps.js): a cópia de cada arquivo é pedida com yield. */
function* copyDirSteps(srcDir, dstDir, { link = false } = {}) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      yield* copyDirSteps(srcPath, dstPath, { link });
    } else if (entry.isFile()) {
      if (link) { try { fs.linkSync(srcPath, dstPath); continue; } catch { /* outro volume ou sem permissão: copia */ } }
      yield ['copy', srcPath, dstPath];
    }
  }
}

function copyDirRecursiveSync(srcDir, dstDir, opts = {}) {
  return runIoSync(copyDirSteps(srcDir, dstDir, opts));
}

module.exports = {
  isSubPath,
  atomicRenameSync,
  writeFileDurableSync,
  atomicWriteFileSync,
  writeFailure,
  sweepStaleTempFiles,
  atomicWriteJsonSync,
  isPidAlive,
  copyDirSteps,
  copyDirRecursiveSync
};
