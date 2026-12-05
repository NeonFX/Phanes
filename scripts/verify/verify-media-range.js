#!/usr/bin/env node
'use strict';
/**
 * Como o servidor entrega vídeo e áudio ao navegador (/api/media/file). O <video> pede "daqui até o fim" (bytes=N-) e,
 * parado, deixa de ler no meio da resposta: a conexão fica presa, e o navegador só abre 6 por servidor. Num multicâmera
 * de gravações longas isso deixava o visor de uma câmera 37 s ou mais sem imagem (scripts/verify/verify-multicam-long.js é a
 * régua longa). Aqui, com um servidor de verdade e armazenamento isolado:
 *   - faixa sem fim num vídeo sai em pedaços de no máximo 2 MB, com o total certo, e os pedaços emendados dão o arquivo;
 *   - faixa com fim declarado (a reserva de quadros do arrasto lê GOPs inteiros assim) sai inteira;
 *   - pedido sem faixa devolve o arquivo todo; imagem não é cortada;
 *   - com 6 respostas de vídeo abertas e não lidas (as 6 conexões do navegador), um sétimo pedido ainda é atendido.
 */
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { once } = require('node:events');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-faixa-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '../..');
const { storage } = require(path.join(ROOT, 'src/core'));
const { createHttpServer } = require(path.join(ROOT, 'server'));

const CHUNK = 2 * 1024 * 1024;
const SIZE = 5 * 1024 * 1024 + 4321; // três pedaços, o último incompleto
const sha = buf => crypto.createHash('sha1').update(buf).digest('hex');

/** Pedido HTTP numa conexão própria; devolve status, cabeçalhos e corpo. */
function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers, agent: false }, res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error(`sem resposta em 15 s: ${urlPath}`)));
  });
}
/** Abre o pedido, lê só os cabeçalhos e para de ler o corpo (o <video> parado). Devolve a resposta para fechar depois. */
function openAndStall(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers, agent: false }, res => { res.pause(); resolve({ req, res }); });
    req.on('error', reject);
  });
}

(async () => {
  let server = null, failed = null;
  try {
    // um "vídeo" de bytes ao acaso: o servidor entrega bytes, não confere o conteúdo
    const bytes = crypto.randomBytes(SIZE);
    const video = path.join(OUT, 'gravacao.mp4'), image = path.join(OUT, 'foto.png');
    fs.writeFileSync(video, bytes);
    fs.writeFileSync(image, bytes.subarray(0, 3 * 1024 * 1024));
    const pid = storage.createProject({ title: 'Faixas de bytes', format: '16:9', resolution: '1080p', fps: 30 }).id;
    const raw = storage.projectPaths(pid).raw;
    fs.mkdirSync(raw, { recursive: true });
    fs.copyFileSync(video, path.join(raw, 'gravacao.mp4'));
    fs.copyFileSync(image, path.join(raw, 'foto.png'));

    server = createHttpServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const file = name => `/api/media/file?project=${pid}&name=${encodeURIComponent(name)}&proxy=1&v=o`;

    // faixa sem fim: pedaços de até 2 MB que, emendados, dão o arquivo
    const parts = [];
    for (let at = 0, n = 0; at < SIZE; n++) {
      const r = await get(port, file('gravacao.mp4'), { Range: `bytes=${at}-` });
      assert.equal(r.status, 206, `pedaço ${n}: status ${r.status}`);
      assert.ok(r.body.length <= CHUNK, `pedaço ${n}: ${r.body.length} bytes, mais que ${CHUNK}`);
      assert.equal(r.headers['content-range'], `bytes ${at}-${at + r.body.length - 1}/${SIZE}`, `pedaço ${n}: content-range`);
      assert.equal(+r.headers['content-length'], r.body.length, `pedaço ${n}: content-length`);
      parts.push(r.body);
      at += r.body.length;
      assert.ok(n < 10, 'pedaços demais');
    }
    assert.equal(parts.length, 3, `esperava 3 pedaços, vieram ${parts.length}`);
    assert.equal(sha(Buffer.concat(parts)), sha(bytes), 'os pedaços emendados não dão o arquivo');
    console.log('  ok  faixa sem fim num vídeo: 3 pedaços de até 2 MB, emendados dão o arquivo');

    // faixa com fim declarado: inteira, mesmo maior que um pedaço
    const whole = await get(port, file('gravacao.mp4'), { Range: `bytes=1000-${SIZE - 2000}` });
    assert.equal(whole.status, 206);
    assert.equal(whole.body.length, SIZE - 2999, `faixa com fim: ${whole.body.length} bytes`);
    assert.equal(sha(whole.body), sha(bytes.subarray(1000, SIZE - 1999)), 'faixa com fim: bytes errados');
    console.log('  ok  faixa com fim declarado sai inteira (4,9 MB)');

    // sem faixa: o arquivo todo
    const full = await get(port, file('gravacao.mp4'));
    assert.equal(full.status, 200);
    assert.equal(full.body.length, SIZE);
    console.log('  ok  pedido sem faixa devolve o arquivo todo');

    // imagem: faixa sem fim não é cortada (só vídeo e áudio)
    const img = await get(port, file('foto.png'), { Range: 'bytes=0-' });
    assert.equal(img.status, 206);
    assert.equal(img.body.length, 3 * 1024 * 1024, `imagem cortada em ${img.body.length} bytes`);
    console.log('  ok  imagem não é cortada');

    // faixa impossível
    assert.equal((await get(port, file('gravacao.mp4'), { Range: `bytes=${SIZE + 10}-` })).status, 416);

    // seis respostas de vídeo abertas e não lidas: o servidor terminou de escrever cada uma (pedaço entregue), então
    // um pedido novo é atendido na hora e as seis fecham sozinhas quando lidas
    const stalled = await Promise.all(Array.from({ length: 6 }, () => openAndStall(port, file('gravacao.mp4'), { Range: 'bytes=0-' })));
    const t0 = Date.now();
    const seventh = await get(port, file('gravacao.mp4'), { Range: `bytes=${CHUNK}-` });
    assert.equal(seventh.status, 206);
    assert.ok(Date.now() - t0 < 2000, `sétimo pedido levou ${Date.now() - t0} ms`);
    let drained = 0;
    await Promise.all(stalled.map(({ res }) => new Promise(resolve => { let n = 0; res.on('data', d => { n += d.length; }); res.on('end', () => { drained += n <= CHUNK ? 1 : 0; resolve(); }); res.resume(); })));
    assert.equal(drained, 6, 'uma das respostas paradas passou de um pedaço');
    console.log(`  ok  com 6 respostas de vídeo paradas, o sétimo pedido saiu em ${Date.now() - t0} ms`);
  } catch (err) {
    failed = err;
    console.error(`  !!  ${err.message}`);
  } finally {
    if (server) { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
    // o motor grava o estado mais uma vez ao sair; a limpeza entra depois dele
    process.once('exit', () => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch { /* fica no temp do sistema */ } });
    console.log(failed ? '\nfaixas de bytes: FALHOU' : '\nfaixas de bytes: ok');
    process.exit(failed ? 1 : 0);
  }
})();
