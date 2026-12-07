#!/usr/bin/env node
'use strict';
/**
 * A pasta .qa fica fora do git, então nada do repositório pode depender de uma rodada antiga dela.
 *
 * - O manifesto das entradas (scripts/fixtures/qa-fixtures.json) está bem formado: caminho único e relativo, hash,
 *   tamanho, origem, licença e um jeito de obter (synth com receita, download com URL https, local).
 * - Nenhum script de verify/, bench/ ou tools/ monta caminho dentro de .qa por conta própria: entradas vêm de
 *   fixture(), saídas de outDir() (scripts/verify/lib/qa.js). Toda entrada pedida por fixture() existe no manifesto.
 * - fixture() sem o arquivo diz o comando a rodar; outDir() vai para pasta temporária sem --keep/--out e para
 *   .qa/runs com --keep ou em etapas.
 * Roda numa .qa temporária (PHANES_QA_DIR): não lê nem grava a .qa de verdade.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir, VERIFY_TMP_ROOT } = require('./lib/temp-dir');

const FAKE_QA = makeTempDir('qa-layout-');
process.env.PHANES_QA_DIR = FAKE_QA;
delete process.env.PHANES_QA_FIXTURES;
const qa = require('./lib/qa');
const ROOT = qa.ROOT;

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (err) { failed++; console.log(`  FALHA  ${name}\n        ${err.message.split('\n').join('\n        ')}`); }
}

const { files } = qa.loadManifest();

check('manifesto: cada entrada tem caminho, hash, tamanho, origem, licença e um jeito de obter', () => {
  const seen = new Set();
  for (const f of files) {
    assert.ok(typeof f.path === 'string' && f.path && !f.path.startsWith('/') && !f.path.includes('\\') && !f.path.split('/').includes('..'), `caminho inválido: ${f.path}`);
    assert.ok(!seen.has(f.path), `caminho repetido: ${f.path}`); seen.add(f.path);
    assert.match(f.sha256 || '', /^[0-9a-f]{64}$/, `${f.path}: sha256`);
    assert.ok(Number.isInteger(f.bytes) && f.bytes > 0, `${f.path}: bytes`);
    assert.ok(f.origin && f.license, `${f.path}: origem e licença`);
    assert.ok(['synth', 'download', 'local'].includes(f.how), `${f.path}: how = ${f.how}`);
    if (f.how === 'synth') assert.ok(f.recipe, `${f.path}: synth sem receita`);
    if (f.how === 'download') assert.match(f.url || '', /^https:\/\//, `${f.path}: download sem URL https`);
  }
  // nenhum caminho é prefixo de pasta de outro arquivo do manifesto (fixture('x') pegaria os dois)
  for (const f of files) assert.ok(!files.some(o => o !== f && o.path.startsWith(`${f.path}/`)), `${f.path} é arquivo e pasta ao mesmo tempo`);
});

const SCRIPT_DIRS = ['scripts/verify', 'scripts/bench', 'scripts/tools'];
const ALLOWED = new Set(['scripts/verify/lib/qa.js', 'scripts/tools/qa-fixtures.js', 'scripts/tools/qa-clean.js', 'scripts/verify/verify-qa-layout.js']);
const scripts = SCRIPT_DIRS.flatMap(d => fs.readdirSync(path.join(ROOT, d)).filter(n => /\.(c?js|mjs)$/.test(n)).map(n => `${d}/${n}`));
scripts.push('scripts/verify/lib/qa.js');

check('nenhum script monta caminho dentro de .qa por conta própria (usa fixture/outDir)', () => {
  const bad = [];
  for (const rel of scripts) {
    if (ALLOWED.has(rel)) continue;
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => { if (/(['"`]|\.\.[\/\\])\.qa(['"`\/\\])/.test(line.replace(/\/\/.*$/, ''))) bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`); });
  }
  assert.deepEqual(bad, [], `caminhos .qa montados à mão:\n${bad.join('\n')}`);
});

check('toda entrada pedida por fixture()/fixtureOptional() está no manifesto', () => {
  const missing = [];
  for (const rel of scripts) {
    if (ALLOWED.has(rel)) continue;
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of text.matchAll(/fixture(?:Optional)?\(\s*['"`]([^'"`$]+)['"`]\s*\)/g)) {
      const want = m[1].replace(/\/+$/, '');
      if (!files.some(f => f.path === want || f.path.startsWith(`${want}/`))) missing.push(`${rel}: ${want}`);
    }
  }
  assert.deepEqual(missing, [], `fora do manifesto:\n${missing.join('\n')}`);
});

check('fixture() sem o arquivo diz o comando; fixtureOptional() devolve null', () => {
  const synth = files.find(f => f.how === 'synth'), dl = files.find(f => f.how === 'download'), local = files.find(f => f.how === 'local');
  for (const [entry, hint] of [[synth, 'npm run qa:fixtures'], [dl, 'npm run qa:fixtures -- --download'], [local, 'PHANES_QA_FIXTURES']]) {
    if (!entry) continue;
    assert.throws(() => qa.fixture(entry.path), err => err.code === 'QA_FIXTURE_MISSING' && err.message.includes(hint), `${entry.path} deveria pedir "${hint}"`);
    assert.equal(qa.fixtureOptional(entry.path), null);
  }
  assert.throws(() => qa.fixture('nao/existe.mp4'), err => err.code === 'QA_FIXTURE_MISSING' && err.message.includes('manifesto'));
  // com o arquivo no lugar, devolve o caminho
  const f = files[0], full = path.join(qa.FIXTURES_DIR, f.path);
  fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, 'x');
  assert.equal(qa.fixture(f.path), full);
});

check('outDir(): temporária por padrão, .qa/runs com --keep ou em etapas, --out manda', () => {
  const temp = qa.outDir('qa-layout-probe');
  assert.ok(path.relative(VERIFY_TMP_ROOT, temp) && !path.relative(VERIFY_TMP_ROOT, temp).startsWith('..'), `temporária fora de ${VERIFY_TMP_ROOT}: ${temp}`);
  assert.equal(qa.outDir('etapas', { persistent: true }), path.join(FAKE_QA, 'runs', 'etapas'));
  const chosen = path.join(FAKE_QA, 'escolhida');
  assert.equal(qa.outDir('x', { out: chosen }), chosen);
  process.argv.push('--keep');
  try { assert.match(path.relative(path.join(FAKE_QA, 'runs', 'guardar'), qa.outDir('guardar')), /^\d{4}-\d{2}-\d{2}T/); }
  finally { process.argv.pop(); }
  assert.ok(!fs.existsSync(path.join(ROOT, '.qa', 'runs', 'qa-layout-probe')), 'gravou na .qa de verdade');
});

console.log(failed ? `\n${failed} falha(s)` : '\nlayout da .qa ok');
process.exitCode = failed ? 1 : 0;
