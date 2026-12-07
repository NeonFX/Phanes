#!/usr/bin/env node
'use strict';
/**
 * Faxina da pasta .qa: primeiro só lista, apaga só com --apply.
 *
 *   npm run qa:clean                       lista o que sai e o que fica, com o espaço de cada pasta
 *   npm run qa:clean -- --apply            apaga o que a lista marcou (não dá para desfazer)
 *   npm run qa:clean -- --days 30          rodadas guardadas em .qa/runs ficam por 30 dias (padrão 14)
 *   npm run qa:clean -- --recent-hours 6   pasta mexida há menos de 6 h fica inteira (padrão 48)
 *   npm run qa:clean -- --cache            também esvazia .qa/cache (os benchmarks recriam quando precisam)
 *
 * Fica sempre: fixtures/ (entradas), addons-cache/ (modelos), cache/, open-engine/sources (cache das bibliotecas
 * visuais), subpastas mexidas há menos de --recent-hours, todo arquivo que um arquivo versionado cita pelo caminho
 * (.qa/<caminho> em docs, código ou scripts), notas e relatórios pequenos e imagens pequenas. Dentro de pasta citada
 * inteira (ex.: .qa/cinematic/production) ficam também os vídeos de até 150 MB: são os resultados que o documento mostra.
 * Sai: estado de app (workspace, storage, appdata...), cópias de entradas (src, inputs, footage, media, raw: as que
 * importam estão em fixtures/), sequências de quadros, mídia de rodadas que ninguém cita e rodadas de .qa/runs mais
 * velhas que --days.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ROOT, QA_DIR, FIXTURES_DIR, RUNS_DIR, CACHE_DIR, ADDON_CACHE, argValue } = require('../verify/lib/qa');

const APPLY = process.argv.includes('--apply');
const DAYS = Number(argValue('days') ?? 14);
const RECENT_H = Number(argValue('recent-hours') ?? 48);
const CLEAN_CACHE = process.argv.includes('--cache');
const NOW = Date.now();

// Pastas que nunca são a evidência: estado do app que os verificadores criam (projetos, bancos, perfis, instalações de
// teste), cópias de entradas (as que importam estão em fixtures/; footage de banco de imagens se baixa de novo) e
// sequências de quadros intermediárias. Dentro delas só fica o que um documento cita pelo caminho exato.
const APP_STATE = /^(workspace|storage|appdata|optional|addons|tts-home|chatterbox-home|clean-install|legacy|empty|empty-legacy|no-legacy|empty-optional|proxies)$|-(workspace|appdata|storage)$|^(clean|desktop)-/;
const COPIES = /^(src|inputs|footage|media|raw|frames|thumbs|tmp)$|-frames$/;
// 'state': só fica o citado; 'copy': fica o citado e as notas pequenas (procedência, roteiros)
const kindOf = (name, inherited) => inherited === 'state' || APP_STATE.test(name) ? 'state' : COPIES.test(name) ? 'copy' : inherited;
const TEXT = /\.(md|txt|json|jsonl|csv|html|cjs|mjs|js|ps1|py|log|srt|vtt|ass|svg)$/i;
const IMAGE = /\.(jpe?g|png|webp|gif)$/i;
const MEDIA = /\.(mp4|mov|webm|mkv|wav|mp3|m4a|aac|flac|ogg)$/i;
// vídeo final dentro de pasta citada fica até este tamanho; acima disso (gravações juntadas, masters) sai
const CITED_MEDIA_MAX = 150 * 2 ** 20;
const SMALL_TEXT = 512 * 1024, SMALL_IMAGE = 1024 * 1024;
const VENDOR = ['open-engine/sources'];

const gb = n => n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1).replace('.', ',')} GB` : `${Math.round(n / 2 ** 20)} MB`;
const rel = p => path.relative(QA_DIR, p).replace(/\\/g, '/');

/** Caminhos .qa citados em arquivos versionados (o próprio script e os de verificação não contam: eles só escrevem). */
function citedPaths() {
  const out = new Set();
  let files = [];
  try { files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 2 ** 20 }).split('\0').filter(Boolean); }
  catch { console.warn('git ls-files falhou: sem a lista de citações, só o resto das regras protege'); }
  for (const f of files) {
    if (f.startsWith('web/editor/app/') || f === 'scripts/tools/qa-clean.js') continue;
    let text; try { text = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
    if (text.includes('\0')) continue;
    for (const m of text.matchAll(/\.qa[/\\]([A-Za-z0-9._\-/\\]+)/g)) {
      const p = m[1].replace(/\\/g, '/').replace(/[./]+$/, '');
      if (p && !p.includes('<')) out.add(p);
    }
  }
  return out;
}

function walk(dir, visit, depth = 0) {
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { if (visit(full, true, depth) !== false) walk(full, visit, depth + 1); }
    else visit(full, false, depth);
  }
}

function inodes(dir) {
  const set = new Set();
  walk(dir, (p, isDir) => { if (!isDir) try { set.add(String(fs.statSync(p, { bigint: true }).ino)); } catch {} });
  return set;
}

/**
 * Plano de uma pasta: devolve { bytes, freed, keepBytes, roots[] (o que apagar inteiro), files[] (arquivos soltos a apagar) }.
 * keep(relPath, isDir, stat) diz se o item fica; um diretório com algo a manter dentro não sai inteiro.
 */
function plan(dir, keep, keptInodes) {
  const result = { bytes: 0, freed: 0, roots: [], files: [] };
  const seen = new Set();
  const visit = (full, inheritedState) => {
    let entries; try { entries = fs.readdirSync(full, { withFileTypes: true }); } catch { return { keepAny: true, bytes: 0, freed: 0, del: [], delFiles: [] }; }
    let keepAny = false, bytes = 0, freed = 0; const del = [], delFiles = [];
    for (const e of entries) {
      const p = path.join(full, e.name), r = rel(p);
      if (e.isSymbolicLink()) { keepAny = true; continue; }
      if (e.isDirectory()) {
        const state = kindOf(e.name, inheritedState);
        if (keep(r, true, null, state)) { keepAny = true; bytes += sizeOf(p); continue; }
        const sub = visit(p, state);
        bytes += sub.bytes; freed += sub.freed;
        if (sub.keepAny) { keepAny = true; del.push(...sub.del); delFiles.push(...sub.delFiles); }
        else del.push(p);
      } else {
        let st; try { st = fs.statSync(p, { bigint: true }); } catch { continue; }
        const size = Number(st.size); bytes += size;
        if (keep(r, false, { size }, inheritedState)) { keepAny = true; continue; }
        const ino = String(st.ino);
        if (!keptInodes.has(ino) && !seen.has(ino)) { seen.add(ino); freed += size; }
        delFiles.push(p);
      }
    }
    return { keepAny, bytes, freed, del, delFiles };
  };
  const r = visit(dir, kindOf(path.basename(dir), false));
  result.bytes = r.bytes; result.freed = r.freed; result.roots = r.keepAny ? r.del : [dir]; result.files = r.keepAny ? r.delFiles : [];
  // arquivos soltos dentro de pastas que saem inteiras já estão cobertos
  result.files = result.files.filter(f => !result.roots.some(d => f.startsWith(d + path.sep)));
  return result;
}

function sizeOf(p) {
  let n = 0;
  try { const s = fs.statSync(p); if (!s.isDirectory()) return s.size; } catch { return 0; }
  walk(p, (f, isDir) => { if (!isDir) try { n += fs.statSync(f).size; } catch {} });
  return n;
}

function newest(p) {
  let t = 0;
  try { t = fs.statSync(p).mtimeMs; } catch {}
  walk(p, f => { try { const m = fs.statSync(f).mtimeMs; if (m > t) t = m; } catch {} });
  return t;
}

function main() {
  if (!fs.existsSync(QA_DIR)) { console.log(`Não há ${QA_DIR}.`); return; }
  const cited = citedPaths();
  const isCited = r => cited.has(r);
  const underCitedDir = r => { for (const c of cited) if (r.startsWith(c + '/')) return c; return null; };
  const hasCitedInside = r => { for (const c of cited) if (c.startsWith(r + '/')) return true; return false; };

  const fixedRoots = new Map([[FIXTURES_DIR, 'entradas dos verificadores (qa:fixtures)'], [ADDON_CACHE, 'modelos dos recursos opcionais']]);
  if (!CLEAN_CACHE) fixedRoots.set(CACHE_DIR, 'cache dos benchmarks (--cache esvazia)');
  const keptInodes = new Set();
  for (const d of [FIXTURES_DIR, ADDON_CACHE, CACHE_DIR]) if (fs.existsSync(d)) for (const i of inodes(d)) keptInodes.add(i);

  const stays = [], goes = [];
  let total = 0;

  // diretório só fica inteiro se for cache de fornecedor ou tiver sido mexido há pouco; o resto se decide arquivo a arquivo
  const recent = new Set();
  const keepRule = (r, isDir, st, inState) => {
    if (VENDOR.some(v => r === v || r.startsWith(v + '/'))) return true;
    if (recent.has(r)) return true;
    if (isDir) return false;
    if (isCited(r)) return true;
    // estado de app, entradas copiadas e quadros soltos não são evidência, nem dentro de pasta citada
    if (inState === 'state') return false;
    if (TEXT.test(r) && st.size <= SMALL_TEXT) return true;
    if (inState === 'copy') return false;
    if (IMAGE.test(r) && st.size <= SMALL_IMAGE) return true;
    if (MEDIA.test(r) && st.size <= CITED_MEDIA_MAX && underCitedDir(r)) return true;
    return false;
  };

  for (const e of fs.readdirSync(QA_DIR, { withFileTypes: true })) {
    const full = path.join(QA_DIR, e.name), r = rel(full);
    if (fixedRoots.has(full)) { const b = sizeOf(full); total += b; stays.push([r, b, fixedRoots.get(full)]); continue; }
    if (full === RUNS_DIR) {
      // rodadas: .qa/runs/<nome>/<data> com --keep; .qa/runs/<nome> sem subpastas datadas é de verificador em etapas
      for (const name of fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR) : []) {
        const base = path.join(RUNS_DIR, name);
        const stamped = fs.statSync(base).isDirectory() ? fs.readdirSync(base).filter(n => /^\d{4}-\d{2}-\d{2}T/.test(n)) : [];
        if (!stamped.length) { const b = sizeOf(base); total += b; stays.push([rel(base), b, 'rodada em etapas']); continue; }
        for (const s of stamped) {
          const p = path.join(base, s), b = sizeOf(p); total += b;
          const ageD = (NOW - newest(p)) / 864e5;
          if (ageD < DAYS) stays.push([rel(p), b, `guardada há ${Math.floor(ageD)} dia(s)`]);
          else goes.push({ r: rel(p), bytes: b, freed: b, roots: [p], files: [], why: `rodada de ${Math.floor(ageD)} dias` });
        }
      }
      continue;
    }
    const b = e.isDirectory() ? sizeOf(full) : fs.statSync(full).size; total += b;
    const hoursAgo = p => (NOW - newest(p)) / 36e5;
    const ageH = hoursAgo(full);
    const fresh = [];
    if (e.isDirectory() && ageH < RECENT_H) {
      // decide por subpasta: uma rodada nova dentro de uma pasta antiga não protege o resto dela
      const kids = fs.readdirSync(full);
      for (const k of kids) if (hoursAgo(path.join(full, k)) < RECENT_H) fresh.push(k);
      if (fresh.length === kids.length) { stays.push([r, b, `mexida há ${Math.max(1, Math.round(ageH))} h`]); continue; }
      for (const k of fresh) recent.add(`${r}/${k}`);
    } else if (ageH < RECENT_H) { stays.push([r, b, `mexido há ${Math.max(1, Math.round(ageH))} h`]); continue; }
    if (!e.isDirectory()) {
      const st = { size: b };
      if (keepRule(r, false, st, false)) { stays.push([r, b, isCited(r) ? 'citada' : 'nota ou imagem pequena']); continue; }
      goes.push({ r, bytes: b, freed: b, roots: [], files: [full], why: 'arquivo solto' });
      continue;
    }
    const p = plan(full, keepRule, keptInodes);
    if (!p.roots.length && !p.files.length) { stays.push([r, b, isCited(r) ? 'citada nos documentos' : 'só notas e provas citadas']); continue; }
    const why = (isCited(r) || hasCitedInside(r) ? 'estado de app, entradas copiadas e mídia não citada' : 'rodada antiga sem citação')
      + (fresh.length ? `; ${fresh.join(', ')} mexida(s) há pouco fica(m)` : '');
    goes.push({ r, bytes: b, freed: p.freed, roots: p.roots, files: p.files, why });
  }

  const freed = goes.reduce((s, g) => s + g.freed, 0);
  console.log(`.qa em ${QA_DIR}: ${gb(total)}\n`);
  console.log('Fica:');
  for (const [r, b, why] of stays.sort((a, b) => b[1] - a[1])) if (b >= 2 ** 20 || stays.length < 40) console.log(`  ${r.padEnd(44)} ${gb(b).padStart(8)}  ${why}`);
  const small = stays.filter(s => s[1] < 2 ** 20 && stays.length >= 40);
  if (small.length) console.log(`  (+${small.length} itens com menos de 1 MB)`);
  console.log('\nSai:');
  for (const g of goes.sort((a, b) => b.freed - a.freed)) {
    const left = g.bytes - g.freed;
    console.log(`  ${g.r.padEnd(44)} ${gb(g.freed).padStart(8)}${left >= 2 ** 20 ? `  (fica ${gb(left)})` : ''}  ${g.why}`);
  }
  console.log(`\nLibera ${gb(freed)}; a .qa fica com cerca de ${gb(total - freed)}.`);
  console.log('Arquivos com hard link em fixtures/ contam como 0: o conteúdo continua lá.');
  if (!APPLY) { console.log('\nNada foi apagado. Para apagar o que está em "Sai" (não dá para desfazer): npm run qa:clean -- --apply'); return; }

  let failed = 0, removed = 0;
  for (const g of goes) {
    for (const p of [...g.roots, ...g.files]) {
      try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); removed++; }
      catch (err) { failed++; console.warn(`  não apagou ${rel(p)}: ${err.code || err.message}`); }
    }
    // pastas que ficaram vazias depois de tirar os arquivos
    const top = path.join(QA_DIR, g.r);
    const prune = d => { let n; try { n = fs.readdirSync(d); } catch { return; } for (const x of n) { const p = path.join(d, x); try { if (fs.lstatSync(p).isDirectory()) prune(p); } catch {} } try { if (!fs.readdirSync(d).length) fs.rmdirSync(d); } catch {} };
    if (fs.existsSync(top) && fs.lstatSync(top).isDirectory()) prune(top);
  }
  console.log(`\nApagados ${removed} itens${failed ? `, ${failed} falharam (arquivo em uso?)` : ''}.`);
  process.exitCode = failed ? 1 : 0;
}

main();
