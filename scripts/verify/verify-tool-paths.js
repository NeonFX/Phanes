#!/usr/bin/env node
'use strict';
/**
 * Ferramentas externas sempre pelo caminho que o localizador resolve (src/integrations/tool-locator.js).
 *
 * O instalador traz o próprio FFmpeg (runtime/ffmpeg) e não mexe no PATH. Um spawn('ffmpeg', …) pelo nome funciona
 * na máquina de quem desenvolve (FFmpeg no PATH) e falha no computador de quem compra: em 07/12/2026 o diretor
 * editorial não construía cenas, a revisão editorial perdia as checagens de quadro em silêncio e a paleta tirada do
 * material voltava vazia. Aqui: nenhum spawn/exec com ffmpeg, ffprobe, python, blender ou magick escrito pelo nome
 * no código do produto (src/ e server.js). runExecutable('ffmpeg', …) do localizador continua valendo: ele resolve.
 *   node scripts/verify/verify-tool-paths.js
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '../..');
const CALLS = 'spawn|spawnSync|execFile|execFileSync|exec|execSync|fork|spawnOffThread|spawnTool|runTool';
const TOOLS = 'ffmpeg|ffprobe|python3?|py|pythonw|blender|magick';
const BARE = new RegExp(`\\b(?:${CALLS})\\(\\s*['"\`](?:${TOOLS})(?:\\.exe)?['"\`]`, 'g');

// o padrão pega o que deve pegar (senão o verificador passaria sem olhar nada)
for (const bad of ["execFileSync('ffmpeg', ['-i', f])", 'spawn("ffprobe.exe", args)', 'cp.spawnSync(`python`, [])', "runTool('blender', a)"]) assert.ok(new RegExp(BARE.source).test(bad), `deveria barrar: ${bad}`);
for (const good of ["runExecutable('ffmpeg', args)", "spawn(ffmpegPath(), args)", "getToolCapabilities().ffmpeg?.path || 'ffmpeg'", "spawnTool(ff, ['-i', 'ffmpeg'])"]) assert.ok(!new RegExp(BARE.source).test(good), `não deveria barrar: ${good}`);

function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    // vendor: código de terceiros fixado (hash no manifesto). O herk-cut-silences tem ffprobe/ffmpeg pelo nome só nos
    // ramos de --video e --apply, que o Phanes não usa (professional-speech passa a duração e pede só o EDL)
    if (e.isDirectory()) { if (!['node_modules', 'assets', 'vendor'].includes(e.name)) yield* files(p); }
    else if (/\.(c|m)?js$/.test(e.name)) yield p;
  }
}

const found = [];
let scanned = 0;
for (const f of [path.join(ROOT, 'server.js'), ...files(path.join(ROOT, 'src'))]) {
  scanned++;
  const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => { if (new RegExp(BARE.source).test(line)) found.push(`${path.relative(ROOT, f).replace(/\\/g, '/')}:${i + 1}: ${line.trim().slice(0, 140)}`); });
}
if (found.length) {
  console.error(`Ferramenta chamada pelo nome (falha no computador de quem instala, onde o FFmpeg do Phanes não está no PATH):\n  ${found.join('\n  ')}\nUse o caminho do localizador: require('…/integrations/tool-locator').getToolCapabilities().ffmpeg.path (ou runExecutable).`);
  process.exitCode = 1;
} else {
  console.log(`verify-tool-paths: ${scanned} arquivos, nenhuma ferramenta chamada pelo nome`);
}
