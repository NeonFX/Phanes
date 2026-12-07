#!/usr/bin/env node
'use strict';
/**
 * Cache em disco da descoberta das ferramentas (tool-locator: appdata/cache/tool-capabilities.json).
 *   - uma descoberta com FFmpeg vai para o disco e volta igual;
 *   - vencida (mais de 12 h), só volta quando pedida como vencida (a partida a usa já e revalida na worker);
 *   - sem FFmpeg, ou com uma sondagem que esgotou o tempo, não é gravada nem lida: um "não encontrado" de uma
 *     partida lenta (antivírus lendo o .exe na primeira vez, máquina ocupada) não pode valer por 12 h;
 *   - outro executável no mesmo caminho (mtime mudou) invalida.
 * Sem rodar a descoberta de verdade: o cache só olha caminho e mtime, então o "FFmpeg" aqui é um arquivo qualquer.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const OUT = makeTempDir('cs-toolcache-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
const { capabilityDiskCache: cache } = require('../../src/integrations/tool-locator');

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

const exe = path.join(OUT, 'ffmpeg.exe');
fs.writeFileSync(exe, 'não é um FFmpeg');
const caps = (ffmpeg = {}) => ({
  ffmpeg: { available: true, path: exe, probeTimedOut: false, ...ffmpeg },
  ffprobe: { available: true, path: exe },
  python: { available: false, path: null }
});
const entry = () => JSON.parse(fs.readFileSync(cache.file(), 'utf8'));
const rewrite = change => { const e = entry(); change(e); fs.writeFileSync(cache.file(), JSON.stringify(e)); };
const clear = () => fs.rmSync(cache.file(), { force: true });

check('descoberta com FFmpeg vai para o disco e volta igual', () => {
  clear();
  cache.write(caps());
  assert.ok(fs.existsSync(cache.file()), 'gravou');
  assert.deepEqual(cache.read(), caps());
});

check('vencida (13 h): só volta quando pedida como vencida', () => {
  rewrite(e => { e.at = Date.now() - 13 * 3600 * 1000; });
  assert.equal(cache.read(), null, 'a leitura comum não aceita');
  assert.deepEqual(cache.read({ allowStale: true }), caps(), 'a partida aceita e revalida');
});

check('sem FFmpeg: a descoberta não vai para o disco', () => {
  clear();
  cache.write(caps({ available: false, path: null }));
  assert.equal(fs.existsSync(cache.file()), false);
});

check('sondagem do FFmpeg que esgotou o tempo: não vai para o disco', () => {
  clear();
  cache.write(caps({ probeTimedOut: true }));
  assert.equal(fs.existsSync(cache.file()), false);
});

check('um cache antigo dizendo "sem FFmpeg" não é lido, nem como vencido', () => {
  clear();
  cache.write(caps());
  rewrite(e => { e.caps.ffmpeg.available = false; });
  assert.equal(cache.read(), null);
  assert.equal(cache.read({ allowStale: true }), null);
});

check('outro executável no mesmo caminho (mtime mudou) invalida, mesmo vencido', () => {
  clear();
  cache.write(caps());
  const t = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(exe, t, t);
  assert.equal(cache.read({ allowStale: true }), null);
});

console.log(`\nverify-tool-cache: ${passed} verificações ok`);
