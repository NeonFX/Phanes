#!/usr/bin/env node
'use strict';
/**
 * Prepara as entradas dos verificadores em .qa/fixtures (lista em scripts/fixtures/qa-fixtures.json).
 *
 *   npm run qa:fixtures                     traz o que der: cópia de outra entrada igual, arquivo da .qa antiga, receita
 *   npm run qa:fixtures -- --download       também baixa da origem o que o manifesto marca como download
 *   npm run qa:fixtures -- --check          só confere (sai com 1 se faltar algo); --verify confere o hash de todas
 *   npm run qa:fixtures -- footage/ speech/narracao-bruta.wav   só essas entradas (caminho ou prefixo)
 *
 * Arquivo vindo da .qa antiga ou de outra entrada com o mesmo conteúdo entra por hard link (mesmo disco: não ocupa
 * espaço de novo e sobrevive à faxina da pasta antiga). Material local que não existe mais aqui não tem como ser
 * recriado: o script diz de onde veio e quem tem a cópia aponta PHANES_QA_FIXTURES para ela.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { ROOT, QA_DIR, FIXTURES_DIR, loadManifest } = require('../verify/lib/qa');
const { makeTempDir } = require('../verify/lib/temp-dir');

const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('--')));
const only = args.filter(a => !a.startsWith('--')).map(a => a.replace(/\\/g, '/'));
const CHECK = flags.has('--check'), VERIFY = flags.has('--verify') || CHECK, DOWNLOAD = flags.has('--download');

const sha256 = file => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
});
const mb = n => `${(n / 2 ** 20).toFixed(1)} MB`;

function linkOrCopy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.part`;
  try { fs.linkSync(src, tmp); } catch { fs.copyFileSync(src, tmp); }
  fs.renameSync(tmp, dst);
}

function ffmpegPath() {
  const r = require('../../src/integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) throw new Error('FFmpeg não encontrado');
  return p;
}

// Receitas das entradas sintéticas. Não reproduzem o arquivo original byte a byte (o hash muda), só o mesmo papel.
const RECIPES = {
  // narração de tutorial com retomada, "Ahn" e repetição, como a de capability-audit (voz Maria do Windows)
  'narracao-bruta': async dst => {
    if (process.platform !== 'win32') throw new Error('a receita usa a voz PT-BR do Windows');
    const dir = makeTempDir('fixture-');
    try {
      const lines = ['Hoje eu vou te mostrar como criar um atalho de teclado no editor.', '[pausa 1200]', 'Primeiro, abra o menu de configurações.', '[pausa 1500]',
        'Depois procure a aba atalhos, e clique em', '[pausa 700]', 'não, espera.', '[pausa 1800]', 'Depois procure a aba atalhos e clique em adicionar.', '[pausa 1200]',
        'Ahn.', '[pausa 2500]', 'Agora digite o o comando que você quer.', '[pausa 1400]', 'Escolha a combinação de teclas e salve.', '[pausa 3000]',
        'Pronto. O atalho já funciona em todos os projetos.', '[pausa 1500]'];
      const text = path.join(dir, 'roteiro.txt'), wav16 = path.join(dir, 'fala.wav');
      fs.writeFileSync(text, lines.join('\n'), 'utf8');
      const ps = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'fixtures', 'make-ptbr-speech.ps1'), '-Text', text, '-Out', wav16, '-Rate', '1'],
        { encoding: 'utf8', windowsHide: true, timeout: 120000 });
      if (ps.status !== 0 || !fs.existsSync(wav16)) throw new Error(`voz do Windows falhou: ${(ps.stderr || ps.stdout || '').trim().slice(-300)}`);
      // mesmo formato do original (48 kHz, estéreo, 16 bits)
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const ff = spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav16, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', dst], { encoding: 'utf8', windowsHide: true });
      if (ff.status !== 0) throw new Error(`FFmpeg falhou: ${String(ff.stderr).slice(-300)}`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
};

async function download(url, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = `${dst}.${process.pid}.download`;
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'phanes-qa-fixtures' } });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} em ${url}`);
  const { Readable } = require('node:stream');
  const { pipeline } = require('node:stream/promises');
  try { await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp)); fs.renameSync(tmp, dst); }
  catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

async function main() {
  const { files } = loadManifest();
  const wanted = files.filter(f => !only.length || only.some(o => f.path === o || f.path.startsWith(o.endsWith('/') ? o : `${o}/`)));
  if (!wanted.length) { console.log('Nenhuma entrada do manifesto bate com', only.join(' ')); process.exitCode = 1; return; }
  console.log(`Entradas em ${FIXTURES_DIR}${CHECK ? ' (só conferindo)' : ''}`);
  const rows = [], bySha = new Map();
  for (const f of files) { const p = path.join(FIXTURES_DIR, f.path); if (fs.existsSync(p)) bySha.set(f.sha256, p); }
  for (const f of wanted) {
    const dst = path.join(FIXTURES_DIR, f.path);
    let state = 'falta', note = '';
    try {
      if (fs.existsSync(dst)) {
        state = 'ok';
        if (fs.statSync(dst).size !== f.bytes && f.how !== 'synth') { state = 'diferente'; note = `tamanho ${mb(fs.statSync(dst).size)}, esperado ${mb(f.bytes)}`; }
        else if (VERIFY && f.how !== 'synth' && await sha256(dst) !== f.sha256) { state = 'diferente'; note = 'hash não bate com o manifesto'; }
      } else if (!CHECK) {
        const same = bySha.get(f.sha256);
        const legacy = (f.legacy || []).map(l => path.join(QA_DIR, l)).find(p => fs.existsSync(p) && fs.statSync(p).size === f.bytes);
        if (same) { linkOrCopy(same, dst); state = 'instalado'; note = `igual a ${path.relative(FIXTURES_DIR, same)}`; }
        else if (legacy && await sha256(legacy) === f.sha256) { linkOrCopy(legacy, dst); state = 'instalado'; note = `da .qa antiga (${path.relative(QA_DIR, legacy)})`; }
        else if (f.how === 'synth' && RECIPES[f.recipe]) { await RECIPES[f.recipe](dst); state = 'gerado'; note = `receita ${f.recipe} (não é o arquivo original: medidas de referência podem variar)`; }
        else if (f.how === 'download' && DOWNLOAD && f.url) {
          await download(f.url, dst);
          const h = await sha256(dst);
          state = 'baixado'; note = h === f.sha256 ? f.url : `${f.url} (hash diferente do registrado: a origem pode ter mudado o arquivo)`;
        } else note = f.how === 'download' ? 'baixe com --download' : f.how === 'local' ? `material local: ${f.origin}` : 'sem receita';
        if (fs.existsSync(dst)) bySha.set(f.sha256, dst);
      } else note = f.how === 'download' ? 'baixe com --download' : f.how === 'local' ? 'material local' : 'rode sem --check para gerar';
    } catch (err) { state = 'erro'; note = err.message; }
    rows.push({ f, state, note });
  }
  for (const { f, state, note } of rows) console.log(`  ${state.padEnd(10)} ${f.path.padEnd(52)} ${mb(f.bytes).padStart(9)}  ${note}`);
  const count = s => rows.filter(r => r.state === s).length;
  const bad = rows.filter(r => !['ok', 'instalado', 'gerado', 'baixado'].includes(r.state));
  console.log(`\n${count('ok')} já estavam, ${count('instalado')} instaladas, ${count('gerado')} geradas, ${count('baixado')} baixadas, ${bad.length} faltando ou diferentes.`);
  if (bad.some(r => r.f.how === 'download') && !DOWNLOAD) console.log('Para baixar as que vêm da origem (Mixkit): npm run qa:fixtures -- --download');
  if (bad.some(r => r.f.how === 'local')) console.log('Material local só existe em quem gravou: aponte PHANES_QA_FIXTURES para uma cópia da pasta fixtures.');
  process.exitCode = CHECK && bad.length ? 1 : 0;
}

main().catch(err => { console.error(err.stack || err.message); process.exitCode = 1; });
