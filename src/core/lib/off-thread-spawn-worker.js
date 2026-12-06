'use strict';
/**
 * Worker de off-thread-spawn.js: os processos filhos nascem aqui, longe do laço de eventos do servidor.
 * Mensagens de entrada: { type: 'spawn', id, command, args, options } e { type: 'kill' | 'pause' | 'resume', id }.
 * De saída, por processo: spawn, out/err (ArrayBuffer transferido), out-end/err-end, error, exit, close.
 */
const { parentPort } = require('node:worker_threads');
const { spawn } = require('node:child_process');

const children = new Map();
const send = (id, type, extra, transfer) => parentPort.postMessage({ id, type, ...extra }, transfer);
const plain = e => ({ message: String(e?.message || e), name: e?.name, code: e?.code, errno: e?.errno, syscall: e?.syscall, path: e?.path });
// cópia do pedaço: o Buffer do pipe pode ser fatia de um bloco maior, que não pode ser transferido
const copy = chunk => chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.length);

parentPort.on('message', msg => {
  if (msg.type === 'spawn') {
    const { id } = msg;
    let child;
    try { child = spawn(msg.command, msg.args, { ...msg.options, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { send(id, 'error', { error: plain(e) }); send(id, 'close', { code: null, signal: null }); return; }
    children.set(id, child);
    child.on('spawn', () => send(id, 'spawn', { pid: child.pid }));
    child.on('error', e => send(id, 'error', { error: plain(e) }));
    child.on('exit', (code, signal) => send(id, 'exit', { code, signal }));
    child.on('close', (code, signal) => { children.delete(id); send(id, 'close', { code, signal }); });
    for (const [name, stream] of [['out', child.stdout], ['err', child.stderr]]) {
      stream.on('data', chunk => { const data = copy(chunk); send(id, name, { data }, [data]); });
      stream.on('end', () => send(id, `${name}-end`));
    }
    return;
  }
  const child = children.get(msg.id);
  if (!child) return;
  if (msg.type === 'kill') { try { child.kill(msg.signal); } catch { /* já saiu */ } }
  else if (msg.type === 'pause') child.stdout.pause();
  else if (msg.type === 'resume') child.stdout.resume();
});
