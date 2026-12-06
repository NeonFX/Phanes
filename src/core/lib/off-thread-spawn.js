'use strict';
/**
 * Processo filho criado fora da thread principal.
 *
 * No Windows, child_process.spawn cria o processo (CreateProcess) na thread que chama. Para o ffmpeg.exe desta
 * máquina isso leva ~850 ms (medido em 2026-12-06, igual a cada chamada), e o servidor, que serve a interface no
 * mesmo processo, fica parado esse tempo a cada FFmpeg: na montagem de cortes eram ~40 s de solavancos só no
 * enquadramento. Aqui o spawn acontece numa worker thread compartilhada e a saída volta por mensagens.
 *
 * spawnOffThread(command, args, { cwd, env, windowsHide = true, signal, killSignal }) devolve um objeto no jeito
 * do ChildProcess: stdout (com contrapressão) e stderr legíveis, eventos 'spawn', 'exit', 'close' e 'error'
 * (abortar pelo signal emite AbortError, como no Node), kill(), pid, exitCode e signalCode. A entrada fica
 * sempre fechada (stdin 'ignore'). Sem worker disponível, cai no spawn comum.
 */
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const IDLE_MS = 30000; // worker sem processo por esse tempo é encerrada (volta sozinha na próxima chamada)
let worker = null, idleTimer = null, nextId = 1;
const active = new Map();

function revive(e) {
  const err = new Error(e?.message || 'Falha no processo.');
  for (const k of ['name', 'code', 'errno', 'syscall', 'path']) if (e?.[k] !== undefined) err[k] = e[k];
  return err;
}

function settle() {
  if (!worker) return;
  clearTimeout(idleTimer); idleTimer = null;
  if (active.size) { worker.ref(); return; }
  // ociosa: não segura o processo aberto e sai depois de um tempo
  worker.unref();
  idleTimer = setTimeout(() => { if (!active.size && worker) { const w = worker; worker = null; w.terminate().catch(() => {}); } }, IDLE_MS);
  idleTimer.unref();
}

function finish(c, code, signal) {
  if (c.closed) return;
  c.closed = true;
  active.delete(c.id);
  if (!c.outEnded) { c.outEnded = true; c.stdout.push(null); }
  if (!c.errEnded) { c.errEnded = true; c.stderr.push(null); }
  if (c.exitCode === null && c.signalCode === null) { c.exitCode = code; c.signalCode = signal; }
  c.emit('close', code, signal);
  settle();
}

function onMessage(msg) {
  const c = active.get(msg.id);
  if (!c) return;
  switch (msg.type) {
    case 'spawn': c.pid = msg.pid; c.emit('spawn'); break;
    case 'out':
      if (!c.outEnded && !c.stdout.push(Buffer.from(msg.data)) && !c.paused) { c.paused = true; c.worker.postMessage({ type: 'pause', id: c.id }); }
      break;
    case 'err': if (!c.errEnded) c.stderr.push(Buffer.from(msg.data)); break;
    case 'out-end': if (!c.outEnded) { c.outEnded = true; c.stdout.push(null); } break;
    case 'err-end': if (!c.errEnded) { c.errEnded = true; c.stderr.push(null); } break;
    case 'exit': c.exitCode = msg.code; c.signalCode = msg.signal; c.emit('exit', msg.code, msg.signal); break;
    case 'error': c.emit('error', revive(msg.error)); break;
    case 'close': finish(c, msg.code, msg.signal); break;
  }
}

/** A worker caiu (ou foi encerrada com processos vivos): cada processo dela termina com erro, sem derrubar o servidor. */
function lost(w, why) {
  if (worker === w) worker = null;
  for (const c of [...active.values()]) {
    if (c.worker !== w) continue;
    if (c.listenerCount('error')) c.emit('error', why);
    finish(c, null, null);
  }
}

function ensureWorker() {
  if (worker) return worker;
  const { Worker } = require('node:worker_threads');
  const w = new Worker(path.join(__dirname, 'off-thread-spawn-worker.js'));
  w.on('message', onMessage);
  w.on('error', e => lost(w, e));
  w.on('exit', code => lost(w, Object.assign(new Error(`A thread dos processos saiu (${code}).`), { code: 'SPAWN_WORKER_EXIT' })));
  worker = w;
  return w;
}

function spawnOffThread(command, args = [], options = {}) {
  if (typeof command !== 'string' || !command) throw new TypeError('command precisa ser texto.');
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) throw new TypeError('args precisa ser uma lista de textos.');
  const { signal, killSignal = 'SIGTERM', cwd, env, windowsHide = true } = options;
  let w;
  try { w = ensureWorker(); }
  catch { return require('node:child_process').spawn(command, args, { cwd, env, windowsHide, signal, killSignal, stdio: ['ignore', 'pipe', 'pipe'] }); }
  const c = new EventEmitter();
  Object.assign(c, { id: nextId++, worker: w, pid: undefined, exitCode: null, signalCode: null, killed: false, closed: false,
    paused: false, outEnded: false, errEnded: false, spawnfile: command, spawnargs: [command, ...args] });
  c.stdout = new Readable({ highWaterMark: 1 << 20, read() { if (c.paused) { c.paused = false; c.worker.postMessage({ type: 'resume', id: c.id }); } } });
  c.stderr = new Readable({ read() {} });
  c.stdin = null;
  c.kill = (sig = 'SIGTERM') => {
    if (c.closed || c.exitCode !== null || c.signalCode !== null) return false;
    c.killed = true;
    c.worker.postMessage({ type: 'kill', id: c.id, signal: sig });
    return true;
  };
  active.set(c.id, c);
  // o ambiente da worker é uma cópia do de quando ela nasceu: manda o atual
  w.postMessage({ type: 'spawn', id: c.id, command, args, options: { windowsHide, env: env || { ...process.env }, ...(cwd ? { cwd } : {}) } });
  settle();
  if (signal) {
    const abort = () => {
      if (!c.kill(killSignal)) return;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError'; err.code = 'ABORT_ERR'; err.cause = signal.reason;
      c.emit('error', err);
    };
    if (signal.aborted) process.nextTick(abort);
    else { signal.addEventListener('abort', abort, { once: true }); c.once('exit', () => signal.removeEventListener('abort', abort)); c.once('close', () => signal.removeEventListener('abort', abort)); }
  }
  return c;
}

module.exports = { spawnOffThread };
