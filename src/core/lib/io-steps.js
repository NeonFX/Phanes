'use strict';
/**
 * E/S de arquivo escrita uma vez e executada de dois jeitos. Um gerador descreve o trabalho e, a cada operação de
 * disco, pede a operação com `yield`, por exemplo `const n = yield ['read', fd, buf, 0, len, pos]`.
 * - runIoSync executa com as versões *Sync. Serve para scripts, verificadores e quem já é síncrono.
 * - runIoAsync executa com as versões do pool de threads do libuv. No servidor, copiar ou ler gigabytes (pacote do
 *   projeto, duplicar, relinkar) não para a interface.
 * A lógica fica num corpo só, sem uma cópia "Async" que se descola da original com o tempo. É a ideia do gensync do
 * Babel, sem a dependência.
 *
 * Operações:
 * - open(path, flags) → fd
 * - close(fd)
 * - read(fd, buf, off, len, pos) → bytes lidos
 * - write(fd, buf, off, len, pos) → bytes escritos (pos null: na posição atual)
 * - readFile(path) → Buffer
 * - copy(src, dst)
 * - stat(path) → Stats
 * - readdir(path, opts) → nomes ou Dirents
 * Dentro do gerador, o resto (mkdir, rename, JSON pequeno) continua síncrono, porque é rápido. Um erro de operação é
 * lançado dentro do gerador, no ponto do `yield`, então try/finally fecha o que abriu nos dois modos.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const SYNC = {
  open: (p, flags) => fs.openSync(p, flags),
  close: fd => fs.closeSync(fd),
  read: (fd, buf, off, len, pos) => fs.readSync(fd, buf, off, len, pos),
  write: (fd, buf, off, len, pos) => fs.writeSync(fd, buf, off, len, pos),
  readFile: p => fs.readFileSync(p),
  copy: (src, dst) => fs.copyFileSync(src, dst),
  stat: p => fs.statSync(p),
  readdir: (p, opts) => fs.readdirSync(p, opts),
};

/** Versão em promessa das funções de callback que entregam um valor só (fd, bytes lidos, bytes escritos). */
const viaCallback = fn => (...args) => new Promise((resolve, reject) => fn(...args, (err, value) => (err ? reject(err) : resolve(value))));

const ASYNC = {
  open: viaCallback(fs.open),
  close: viaCallback(fs.close),
  read: viaCallback(fs.read),
  write: viaCallback(fs.write),
  readFile: p => fsp.readFile(p),
  copy: (src, dst) => fsp.copyFile(src, dst),
  stat: p => fsp.stat(p),
  readdir: (p, opts) => fsp.readdir(p, opts),
};

function operation(table, request) {
  const [op, ...args] = request;
  if (typeof table[op] !== 'function') throw new TypeError(`Operação de E/S desconhecida: ${op}`);
  return table[op](...args);
}

/** Roda o gerador até o fim com E/S síncrona e devolve o que ele retornar. */
function runIoSync(gen) {
  let step = gen.next();
  while (!step.done) {
    let value;
    let failed = false;
    try { value = operation(SYNC, step.value); } catch (err) { failed = true; value = err; }
    step = failed ? gen.throw(value) : gen.next(value);
  }
  return step.value;
}

/** Igual, com E/S assíncrona: a thread que chama fica livre entre uma operação e outra. */
async function runIoAsync(gen) {
  let step = gen.next();
  while (!step.done) {
    let value;
    let failed = false;
    try { value = await operation(ASYNC, step.value); } catch (err) { failed = true; value = err; }
    step = failed ? gen.throw(value) : gen.next(value);
  }
  return step.value;
}

module.exports = { runIoSync, runIoAsync };
