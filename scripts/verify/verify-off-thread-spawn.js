#!/usr/bin/env node
'use strict';
/**
 * Processo filho criado numa worker thread (src/core/lib/off-thread-spawn.js). No Windows o spawn do ffmpeg.exe
 * trava a thread que chama por ~850 ms; o reenquadramento da montagem de cortes chamava isso uma vez por trecho.
 * Aqui, com o próprio node como filho (sem FFmpeg):
 *   - saída inteira e na ordem, stderr, código de saída, eventos spawn/exit/close e pid;
 *   - contrapressão: com o leitor parado, o stdout não acumula a saída toda na memória;
 *   - abortar pelo signal emite AbortError (como o spawn do Node) e mata o filho;
 *   - comando inexistente emite error (ENOENT) e close;
 *   - o ambiente vai o da hora do spawn, não o de quando a worker nasceu;
 *   - killProcessTree (tool-locator) encerra um processo daqui pedido antes de o pid chegar;
 *   - runExecutable (tool-locator), por onde passam o ffprobe da importação de mídia e a maioria dos FFmpeg do
 *     servidor, cria o processo por spawnOffThread (lido no código: rodá-lo exigiria a descoberta das ferramentas);
 *   - ociosa, a worker não segura o processo aberto (o script termina sozinho).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawnOffThread } = require(path.resolve(__dirname, '../../src/core/lib/off-thread-spawn'));

const NODE = process.execPath;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
// trava de segurança: se algo segurar o processo, falha em vez de pendurar o npm run check
const guard = setTimeout(() => { console.error('verify-off-thread-spawn: não terminou em 60 s'); process.exit(1); }, 60000);
guard.unref();

// filho que escreve N MB de bytes conhecidos (contador módulo 251), "aviso" no stderr e sai com 3
const writer = mb => `const n=${mb}*1048576,b=Buffer.alloc(65536);let i=0;process.stderr.write('aviso');
function go(){while(i<n){for(let k=0;k<b.length;k++)b[k]=(i+k)%251;const ok=process.stdout.write(Buffer.from(b));i+=b.length;if(!ok)return process.stdout.once('drain',go);}process.stdout.end(()=>process.exit(3));}go();`;
const expected = mb => { const h = crypto.createHash('sha256'), b = Buffer.alloc(65536); for (let i = 0; i < mb * 1048576; i += b.length) { for (let k = 0; k < b.length; k++) b[k] = (i + k) % 251; h.update(b); } return h.digest('hex'); };

(async () => {
  console.log('verify-off-thread-spawn');

  await check('saída inteira e na ordem, stderr, código de saída e eventos', async () => {
    const child = spawnOffThread(NODE, ['-e', writer(4)]);
    const seen = [];
    child.on('spawn', () => seen.push('spawn'));
    child.on('exit', code => seen.push(`exit ${code}`));
    const done = once(child, 'close');
    let err = '';
    child.stderr.on('data', d => { err += d; });
    const h = crypto.createHash('sha256');
    let total = 0;
    for await (const chunk of child.stdout) { h.update(chunk); total += chunk.length; }
    const [code, signal] = await done;
    assert.equal(total, 4 * 1048576);
    assert.equal(h.digest('hex'), expected(4), 'bytes iguais aos escritos');
    assert.equal(err, 'aviso');
    assert.equal(code, 3); assert.equal(signal, null); assert.equal(child.exitCode, 3);
    assert.ok(Number.isInteger(child.pid) && child.pid > 0, `pid: ${child.pid}`);
    assert.deepEqual(seen, ['spawn', 'exit 3']);
  });

  await check('contrapressão: leitor parado não acumula a saída toda', async () => {
    const child = spawnOffThread(NODE, ['-e', writer(48)]);
    const done = once(child, 'close');
    await once(child, 'spawn');
    await sleep(1500);
    const buffered = child.stdout.readableLength;
    assert.ok(buffered < 8 * 1048576, `com o leitor parado ficaram ${(buffered / 1048576).toFixed(1)} MB na memória`);
    const h = crypto.createHash('sha256');
    for await (const chunk of child.stdout) h.update(chunk);
    assert.equal(h.digest('hex'), expected(48), 'depois de retomar, nada perdido');
    assert.equal((await done)[0], 3);
  });

  await check('abortar pelo signal: AbortError e o filho morre', async () => {
    const child = spawnOffThread(NODE, ['-e', 'setTimeout(() => {}, 30000)'], { signal: AbortSignal.timeout(300) });
    const t = Date.now();
    await assert.rejects(once(child, 'close'), e => e.name === 'AbortError' && e.code === 'ABORT_ERR');
    assert.equal(child.killed, true);
    if (!child.closed) await once(child, 'close');
    assert.ok(Date.now() - t < 10000, 'filho encerrado logo depois do aborto');
    assert.notEqual(child.exitCode === 0 && child.signalCode === null, true, 'não saiu como se tivesse terminado bem');
  });

  await check('comando inexistente: error ENOENT e close', async () => {
    const child = spawnOffThread(path.join(__dirname, 'nao-existe-off-thread.exe'), []);
    const [err] = await once(child, 'error');
    assert.equal(err.code, 'ENOENT');
    if (!child.closed) await once(child, 'close');
  });

  await check('o ambiente vai o da hora do spawn', async () => {
    process.env.OFF_THREAD_SPAWN_TESTE = `valor-${process.pid}`;
    const child = spawnOffThread(NODE, ['-e', 'process.stdout.write(process.env.OFF_THREAD_SPAWN_TESTE || "")']);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    await once(child, 'close');
    assert.equal(out, `valor-${process.pid}`);
  });

  const TOOL_LOCATOR = path.resolve(__dirname, '../../src/integrations/tool-locator.js');
  await check('killProcessTree antes de o pid chegar: espera o spawn e encerra', async () => {
    const { killProcessTree } = require(TOOL_LOCATOR);
    const child = spawnOffThread(NODE, ['-e', 'setTimeout(() => {}, 30000)']);
    assert.equal(child.pid, undefined, 'o pid só chega com o evento spawn');
    const t = Date.now();
    killProcessTree(child);
    const [code, signal] = await once(child, 'close');
    assert.ok(Date.now() - t < 10000, 'filho encerrado logo');
    assert.ok(Number.isInteger(child.pid), 'chegou a nascer');
    assert.notEqual(code === 0 && signal === null, true, 'não saiu como se tivesse terminado bem');
  });

  await check('runExecutable cria o processo fora da thread principal', async () => {
    const src = fs.readFileSync(TOOL_LOCATOR, 'utf8');
    const bodyOf = name => {
      const start = src.indexOf(`function ${name}(`);
      assert.ok(start >= 0, `${name} existe`);
      const end = src.indexOf('\nfunction ', start + 1);
      return src.slice(start, end > start ? end : undefined).replace(/\/\/.*$/gm, '');
    };
    const spawnsHere = /(^|[^\w.])spawn\(|\bexecFile\(|\bexec\(/;
    // runExecutable só espera a descoberta das ferramentas (na partida) e passa para runExecutableNow, que cria o processo
    const outer = bodyOf('runExecutable'), inner = bodyOf('runExecutableNow');
    assert.match(outer, /\brunExecutableNow\(/, 'runExecutable passa para runExecutableNow');
    assert.doesNotMatch(outer, spawnsHere, 'runExecutable não cria o processo na thread que chama');
    assert.match(inner, /\bspawnOffThread\(/, 'usa spawnOffThread');
    assert.doesNotMatch(inner, spawnsHere, 'não cria o processo na thread que chama (spawn/execFile/exec)');
  });

  console.log(`\nverify-off-thread-spawn: ${passed} verificações ok`);
  // sem process.exit: se a worker ociosa segurasse o processo, a trava de 60 s acusaria
})().catch(e => { console.error(e); process.exit(1); });
