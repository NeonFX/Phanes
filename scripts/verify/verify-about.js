#!/usr/bin/env node
'use strict';
/**
 * Configurações › Sobre e o inventário de licenças do instalador, sem servidor e sem rede:
 *   - aboutInfo traz versão, commit (do runtime ou de .git) e componentes; avisos só por id conhecido;
 *   - com um runtime de teste, versões, aviso do FFmpeg e a lista de pacotes vêm dos arquivos do build;
 *   - license-inventory classifica licenças (SPDX com OR/AND, copyleft, restritiva, ausente) e lê npm e Python.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const ROOT = path.resolve(__dirname, '..', '..');
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['ok', name]); console.log(`  ok  ${name}`); }
  catch (err) { results.push(['FAIL', name]); console.log(`  FALHOU  ${name}\n        ${err.stack || err}`); }
}
const fresh = id => { delete require.cache[require.resolve(id)]; return require(id); };

(async () => {
  const tmp = makeTempDir('about');
  const rt = path.join(tmp, 'runtime');
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(rt, rel)), { recursive: true }); fs.writeFileSync(path.join(rt, rel), text); };

  await check('sem runtime: versão do package.json, commit lido de .git, avisos do repositório', () => {
    delete process.env.CREATIVE_STUDIO_RUNTIME_DIR;
    const about = fresh(path.join(ROOT, 'src/server/about.js'));
    const info = about.aboutInfo();
    assert.equal(info.version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
    if (fs.existsSync(path.join(ROOT, '.git'))) {
      assert.match(info.build.commit || '', /^[0-9a-f]{40}$/, 'commit de 40 hex');
      assert.equal(info.build.short, info.build.commit.slice(0, 7));
    }
    assert.ok(info.components.some(c => c.id === 'ffmpeg' && c.license === 'GPL-3.0'));
    assert.ok(info.notices.some(n => n.id === 'third-party'), 'THIRD_PARTY_NOTICES.md listado');
    assert.equal(info.packages, null);
  });

  await check('avisos só por id conhecido: caminho, protótipo e id vazio não abrem nada', () => {
    const about = fresh(path.join(ROOT, 'src/server/about.js'));
    for (const id of ['../package.json', '..\\server.js', 'toString', '__proto__', 'constructor', '', 'packages']) assert.equal(about.noticeText(id), null, id);
    const t = about.noticeText('third-party');
    assert.ok(t && t.text.length > 100 && t.label);
  });

  await check('com runtime: versões do manifesto, build do commit gravado, aviso do FFmpeg e lista de pacotes', () => {
    write('manifest.json', JSON.stringify({ version: '9.9.9', stagedAt: '2026-12-07T10:00:00.000Z', build: { commit: 'a'.repeat(40), short: 'aaaaaaa', branch: 'main', dirty: true },
      versions: { node: 'v24.15.0', ffmpeg: 'ffmpeg version 9.0.2-full_build-www.gyan.dev Copyright (c) 2000-2026', python: '3.12.3', mcpSdk: '1.32.2' } }));
    write('ffmpeg/LICENSE-FFMPEG.txt', 'GPLv3 aviso de teste');
    write('licenses.json', JSON.stringify({ generatedAt: 'x', totals: { npm: 1, python: 1 }, review: [], packages: [{ ecosystem: 'npm', name: 'a', version: '1.0.0', license: 'MIT' }, { ecosystem: 'python', name: 'b', version: '2.0', license: '' }] }));
    process.env.CREATIVE_STUDIO_RUNTIME_DIR = rt;
    const about = fresh(path.join(ROOT, 'src/server/about.js'));
    const info = about.aboutInfo();
    assert.deepEqual([info.build.short, info.build.dirty, info.build.source, info.build.builtAt], ['aaaaaaa', true, 'runtime', '2026-12-07T10:00:00.000Z']);
    const ff = info.components.find(c => c.id === 'ffmpeg');
    assert.deepEqual([ff.version, ff.notice, ff.bundled], ['9.0.2', 'ffmpeg', true]);
    assert.equal(info.components.find(c => c.id === 'python').notice, null, 'sem LICENSE-PYTHON.txt, sem botão');
    assert.equal(about.noticeText('ffmpeg').text, 'GPLv3 aviso de teste');
    const pk = about.noticeText('packages');
    assert.equal(pk.license, '1 npm · 1 Python');
    assert.match(pk.text, /npm {3}\s*a 1\.0\.0 — MIT/);
    assert.match(pk.text, /b 2\.0 — \(sem licença declarada\)/);
    delete process.env.CREATIVE_STUDIO_RUNTIME_DIR;
  });

  await check('classify: SPDX com OR/AND, copyleft, restritiva e ausente', () => {
    const { classify } = fresh(path.join(ROOT, 'scripts/build/license-inventory.js'));
    const g = l => classify(l).group;
    assert.equal(g('MIT'), 'permissive');
    assert.equal(g('(MIT OR GPL-3.0)'), 'permissive');
    assert.equal(g('BSD-3-Clause AND 0BSD AND MIT'), 'permissive');
    assert.equal(g('MPL-2.0 AND MIT'), 'copyleft');
    assert.equal(g('GPL-3.0-only'), 'copyleft');
    assert.equal(g('LGPL-2.1'), 'copyleft');
    assert.equal(g('CC-BY-NC-4.0'), 'restricted');
    assert.equal(g('UNLICENSED'), 'restricted');
    assert.equal(g(''), 'unknown');
    assert.equal(g("Standard 'no charge' license"), 'unknown');
  });

  await check('inventário lê node_modules (escopo e aninhado), METADATA do Python e o wheel do pip no ensurepip', () => {
    const nm = path.join(rt, 'backend', 'node_modules');
    const pkg = (dir, json) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(json)); };
    pkg(path.join(nm, 'plain'), { name: 'plain', version: '1.0.0', license: 'MIT' });
    pkg(path.join(nm, '@s', 'scoped'), { name: '@s/scoped', version: '2.0.0', licenses: [{ type: 'Apache-2.0' }] });
    pkg(path.join(nm, 'plain', 'node_modules', 'inner'), { name: 'inner', version: '0.1.0', license: 'GPL-3.0' });
    const sp = path.join(rt, 'python', 'Lib', 'site-packages', 'tqdm-4.0.dist-info');
    fs.mkdirSync(sp, { recursive: true });
    fs.writeFileSync(path.join(sp, 'METADATA'), 'Metadata-Version: 2.1\nName: tqdm\nVersion: 4.0\nClassifier: License :: OSI Approved :: MIT License\nClassifier: License :: OSI Approved :: Mozilla Public License 2.0 (MPL 2.0)\n\ncorpo');
    // o pip vai como wheel dentro do ensurepip (cria o ambiente das vozes): a licença sai do METADATA de dentro do zip
    const zip = entries => {
      const locals = [], central = [];
      let off = 0;
      for (const [name, text] of entries) {
        const n = Buffer.from(name), d = Buffer.from(text), crc = require('node:zlib').crc32(d);
        const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc, 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
        const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
        locals.push(h, n, d); central.push(c, n); off += 30 + n.length + d.length;
      }
      const cd = Buffer.concat(central), e = Buffer.alloc(22);
      e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
      return Buffer.concat([...locals, cd, e]);
    };
    const bundled = path.join(rt, 'python', 'Lib', 'ensurepip', '_bundled');
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, 'pip-24.0-py3-none-any.whl'), zip([['pip/__init__.py', ''], ['pip-24.0.dist-info/METADATA', 'Metadata-Version: 2.1\nName: pip\nVersion: 24.0\nLicense: MIT\nClassifier: License :: OSI Approved :: MIT License\n\nThe PyPA recommended tool']]));
    const inv = fresh(path.join(ROOT, 'scripts/build/license-inventory.js')).buildLicenseInventory(rt);
    assert.deepEqual(inv.totals, { npm: 3, python: 2 });
    assert.deepEqual(inv.review.map(r => r.name).sort(), ['inner', 'tqdm']);
    assert.equal(inv.packages.find(p => p.name === '@s/scoped').license, 'Apache-2.0');
    assert.deepEqual(inv.packages.find(p => p.name === 'pip'), { ecosystem: 'python', name: 'pip', version: '24.0', license: 'MIT License' });
  });

  const failed = results.filter(r => r[0] !== 'ok').length;
  console.log(failed ? `[verify-about] ${failed} de ${results.length} falharam.` : `[verify-about] ${results.length} verificações passaram.`);
  process.exitCode = failed ? 1 : 0;
})();
