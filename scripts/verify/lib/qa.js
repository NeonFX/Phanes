'use strict';
// Onde os verificadores leem entradas e gravam saídas. A pasta .qa/ fica fora do git e tem quatro partes:
//   fixtures/       entradas de teste, descritas em scripts/fixtures/qa-fixtures.json (npm run qa:fixtures traz ou gera)
//   addons-cache/   modelos dos recursos opcionais (baixados à parte; os verificadores pulam a parte real sem eles)
//   cache/          estado caro de refazer que um benchmark recria sozinho quando falta (pode apagar)
//   runs/           evidência que alguém pediu para guardar (--keep, --out ou verificador em etapas)
// Sem --keep/--out, a saída vai para uma pasta temporária apagada no fim (temp-dir.js): rodar não enche o disco.
// Nenhum verificador lê a saída de outro: quando precisa de um estado de partida, roda o outro dentro da própria
// pasta (prepareWith) ou recebe a pasta pronta por --from.
// PHANES_QA_DIR troca a pasta .qa inteira; PHANES_QA_FIXTURES só a das entradas (ex.: uma cópia num disco externo).
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./temp-dir');

const ROOT = path.resolve(__dirname, '../../..');
const QA_DIR = path.resolve(process.env.PHANES_QA_DIR || path.join(ROOT, '.qa'));
const FIXTURES_DIR = path.resolve(process.env.PHANES_QA_FIXTURES || path.join(QA_DIR, 'fixtures'));
const RUNS_DIR = path.join(QA_DIR, 'runs');
const CACHE_DIR = path.join(QA_DIR, 'cache');
const ADDON_CACHE = path.resolve(process.env.CREATIVE_STUDIO_ADDON_SOURCE || path.join(QA_DIR, 'addons-cache'));
const MANIFEST = path.join(ROOT, 'scripts', 'fixtures', 'qa-fixtures.json');

let manifest = null;
function loadManifest() {
  if (!manifest) manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  return manifest;
}

function missing(rel, entries) {
  const e = entries[0];
  const how = !e ? 'não está no manifesto scripts/fixtures/qa-fixtures.json'
    : e.how === 'local' ? `é material local (${e.origin}); peça a cópia a quem tem e aponte PHANES_QA_FIXTURES para ela, ou rode npm run qa:fixtures se a .qa antiga ainda tem o arquivo`
      : e.how === 'download' ? 'rode: npm run qa:fixtures -- --download'
        : 'rode: npm run qa:fixtures';
  return Object.assign(new Error(`Falta a entrada de teste ${rel} em ${FIXTURES_DIR}: ${how}.`), { code: 'QA_FIXTURE_MISSING', fixture: rel });
}

/** Caminho de uma entrada (arquivo ou pasta do manifesto). Sem ela, erro que diz o comando a rodar. */
function fixture(rel) {
  const clean = String(rel).replace(/\\/g, '/').replace(/\/+$/, '');
  const entries = loadManifest().files.filter(f => f.path === clean || f.path.startsWith(`${clean}/`));
  const full = path.join(FIXTURES_DIR, clean);
  const absent = entries.filter(f => !fs.existsSync(path.join(FIXTURES_DIR, f.path)));
  if (!entries.length || absent.length || !fs.existsSync(full)) throw missing(clean, absent.length ? absent : entries);
  return full;
}

/** Igual a fixture(), mas devolve null em vez de lançar (para partes que o verificador pula sem a entrada). */
function fixtureOptional(rel) {
  try { return fixture(rel); } catch (err) { if (err.code === 'QA_FIXTURE_MISSING') return null; throw err; }
}

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : null;
}

/**
 * Pasta de saída de um verificador. --out <pasta> manda; verificador em etapas (persistent: relê a pasta na rodada
 * seguinte) usa .qa/runs/<nome>; --keep guarda em .qa/runs/<nome>/<data>; o resto vai para uma pasta temporária.
 */
function outDir(name, { persistent = false, out = argValue('out') } = {}) {
  let dir;
  if (out) dir = path.resolve(out);
  else if (persistent) dir = path.join(RUNS_DIR, name);
  else if (process.argv.includes('--keep')) dir = path.join(RUNS_DIR, name, new Date().toISOString().replace(/[:.]/g, '-'));
  else return makeTempDir(`${name}-`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Modelo de um recurso opcional no cache local, ou null (o verificador avisa e pula a parte real). */
function addonModel(...parts) {
  const p = path.join(ADDON_CACHE, ...parts);
  return fs.existsSync(p) ? p : null;
}

/**
 * Monta o estado de partida rodando outro verificador (scripts/verify/<script>) com os argumentos dados, em vez de
 * ler a saída de uma rodada antiga dele. Lança se ele falhar.
 */
function prepareWith(script, args) {
  const { spawnSync } = require('node:child_process');
  console.log(`[qa] preparando o estado de partida com ${script} ${args.join(' ')}`);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify', script), ...args], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  if (r.status !== 0) throw new Error(`${script} falhou (saída ${r.status ?? r.signal}); este verificador parte do estado que ele deixa`);
}

module.exports = { ROOT, QA_DIR, FIXTURES_DIR, RUNS_DIR, CACHE_DIR, ADDON_CACHE, MANIFEST, loadManifest, fixture, fixtureOptional, outDir, addonModel, argValue, prepareWith };
