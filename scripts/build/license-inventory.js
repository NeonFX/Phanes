'use strict';
/**
 * Inventário de licenças do que vai no instalador: pacotes npm de backend/node_modules e pacotes Python de
 * python/Lib/site-packages. Lê só os metadados (package.json, *.dist-info/METADATA), sem rede e sem processos.
 *
 *   node scripts/build/license-inventory.js [pasta do runtime]   → resumo no terminal
 *   require(...).buildLicenseInventory(runtimeDir)                → objeto; stage-runtime grava em licenses.json
 *
 * "review" lista o que pede olhar humano antes de vender: copyleft (GPL/LGPL/AGPL/MPL/EPL), licença ausente ou
 * não reconhecida, e termos não comerciais. Não é parecer jurídico: aponta onde ler.
 */
const fs = require('node:fs');
const path = require('node:path');

const PERMISSIVE = /^(MIT|MIT-0|ISC|BSD|BSD-2-Clause|BSD-3-Clause|0BSD|Apache-2\.0|Apache 2\.0|Apache License 2\.0|Apache Software License|Python-2\.0|PSF-2\.0|PSF|Unlicense|CC0-1\.0|BlueOak-1\.0\.0|Zlib|HPND|CC-BY-4\.0|WTFPL|Python Software Foundation License|MIT License|BSD License|3-Clause BSD License|ISC License \(ISCL\))$/i;
const COPYLEFT = /\b(A?GPL|LGPL|MPL|EPL|EUPL|CDDL|SSPL|OSL|GNU)\b/i;
const NONCOMMERCIAL = /\b(NC|non-?commercial|BUSL|Business Source|Elastic|Commons Clause|UNLICENSED|proprietary)\b/i;

function normalizeNpmLicense(pkg) {
  const l = pkg.license ?? pkg.licenses;
  if (!l) return '';
  if (typeof l === 'string') return l.trim();
  if (Array.isArray(l)) return l.map(x => (typeof x === 'string' ? x : x?.type || '')).filter(Boolean).join(' OR ');
  return String(l.type || '').trim();
}

function classify(license) {
  const s = String(license || '').trim();
  if (!s) return { group: 'unknown', reason: 'sem licença declarada' };
  if (NONCOMMERCIAL.test(s)) return { group: 'restricted', reason: 'termos restritivos' };
  // expressão SPDX: "A OR B" vale se uma das opções for permissiva; "A AND B" exige todas
  const parts = s.replace(/[()]/g, '').split(/\s+OR\s+/i);
  const ok = parts.some(p => p.split(/\s+AND\s+/i).every(x => PERMISSIVE.test(x.trim())));
  if (ok) return { group: 'permissive', reason: null };
  if (COPYLEFT.test(s)) return { group: 'copyleft', reason: 'copyleft: conferir como é usado e o que exige' };
  return { group: 'unknown', reason: 'licença não reconhecida' };
}

function npmPackages(nodeModules) {
  const out = [];
  const seen = new Set();
  const visit = dir => {
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = path.join(dir, name);
      if (name.startsWith('@')) { visit(full); continue; }
      const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(full, 'package.json'), 'utf8')); } catch { return null; } })();
      if (pkg?.name && pkg.version) {
        const key = `${pkg.name}@${pkg.version}`;
        if (!seen.has(key)) { seen.add(key); out.push({ ecosystem: 'npm', name: pkg.name, version: pkg.version, license: normalizeNpmLicense(pkg) }); }
      }
      visit(path.join(full, 'node_modules'));
    }
  };
  visit(nodeModules);
  return out;
}

function pythonLicense(meta) {
  const expr = (meta.match(/^License-Expression:\s*(.+)$/m) || [])[1];
  if (expr) return expr.trim();
  const classifiers = [...meta.matchAll(/^Classifier:\s*License :: (?:OSI Approved :: )?(.+)$/gm)].map(m => m[1].trim());
  // vários classifiers: trata como se todos valessem (conservador; quem tem dupla licença costuma declarar a expressão)
  if (classifiers.length) return [...new Set(classifiers)].join(' AND ');
  const lic = (meta.match(/^License:\s*(.+)$/m) || [])[1];
  // alguns pacotes colam o texto inteiro da licença no campo: fica só o começo
  return lic ? lic.trim().split(/\s{2,}|\.\s/)[0].slice(0, 80) : '';
}

function pythonPackages(sitePackages) {
  let names;
  try { names = fs.readdirSync(sitePackages); } catch { return []; }
  return names.filter(n => n.endsWith('.dist-info')).map(n => {
    const meta = (() => { try { return fs.readFileSync(path.join(sitePackages, n, 'METADATA'), 'utf8').split(/\r?\n\r?\n/)[0]; } catch { return ''; } })();
    return { ecosystem: 'python', name: (meta.match(/^Name:\s*(.+)$/m) || [])[1]?.trim() || n.replace(/-[^-]+\.dist-info$/, ''), version: (meta.match(/^Version:\s*(.+)$/m) || [])[1]?.trim() || '', license: pythonLicense(meta) };
  });
}

/** METADATA de dentro de um .whl (zip): diretório central → entrada *.dist-info/METADATA → inflate. */
function wheelMetadata(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return '';
  let p = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  for (let k = 0; k < count && buf.readUInt32LE(p) === 0x02014b50; k++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (/^[^/]+\.dist-info\/METADATA$/.test(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(start, start + size);
      return (method === 8 ? require('node:zlib').inflateRawSync(data) : data).toString('utf8');
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return '';
}

/** Wheels que vão dentro da biblioteca padrão (ensurepip/_bundled: o pip que cria o ambiente das vozes). */
function bundledWheels(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter(n => n.endsWith('.whl')).map(n => {
    const meta = (() => { try { return wheelMetadata(path.join(dir, n)).split(/\r?\n\r?\n/)[0]; } catch { return ''; } })();
    const [, fname = n, fver = ''] = n.match(/^([^-]+)-([^-]+)-/) || [];
    return { ecosystem: 'python', name: (meta.match(/^Name:\s*(.+)$/m) || [])[1]?.trim() || fname, version: (meta.match(/^Version:\s*(.+)$/m) || [])[1]?.trim() || fver, license: pythonLicense(meta) };
  });
}

function buildLicenseInventory(runtimeDir) {
  const packages = [
    ...npmPackages(path.join(runtimeDir, 'backend', 'node_modules')),
    ...pythonPackages(path.join(runtimeDir, 'python', 'Lib', 'site-packages')),
    ...bundledWheels(path.join(runtimeDir, 'python', 'Lib', 'ensurepip', '_bundled'))
  ].map(p => ({ ...p, ...classify(p.license) })).sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name));
  const byLicense = {};
  for (const p of packages) byLicense[p.license || '(nenhuma)'] = (byLicense[p.license || '(nenhuma)'] || 0) + 1;
  return {
    generatedAt: new Date().toISOString(),
    totals: { npm: packages.filter(p => p.ecosystem === 'npm').length, python: packages.filter(p => p.ecosystem === 'python').length },
    byLicense,
    review: packages.filter(p => p.group !== 'permissive').map(({ ecosystem, name, version, license, reason }) => ({ ecosystem, name, version, license, reason })),
    packages: packages.map(({ ecosystem, name, version, license }) => ({ ecosystem, name, version, license }))
  };
}

module.exports = { buildLicenseInventory, classify };

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'build-runtime', 'runtime'));
  const inv = buildLicenseInventory(dir);
  console.log(`npm: ${inv.totals.npm} · python: ${inv.totals.python}`);
  for (const [l, n] of Object.entries(inv.byLicense).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${l}`);
  console.log(`\npara revisar: ${inv.review.length}`);
  for (const r of inv.review) console.log(`  [${r.ecosystem}] ${r.name}@${r.version} — ${r.license || '(nenhuma)'} — ${r.reason}`);
}
