#!/usr/bin/env node
'use strict';
/**
 * Textos: a marcação (Markdown simples + convenções do roteiro) decide o que é fala num lugar só (script-markup.js),
 * usado pelo núcleo, pelo corte pelo roteiro e pelo navegador. Também: tipos roteiro/nota e HTML seguro para imprimir.
 * Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-markup-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const markup = require(path.join(ROOT, 'src/engine/script-markup'));
const organizer = require(path.join(ROOT, 'src/core/project/organizer'));
const takes = require(path.join(ROOT, 'src/core/speech/script-takes'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

const BODY = [
  '# Gancho',
  'Você **sabia** que *dá* para ==editar== 2x mais rápido? [corte seco]',
  '',
  '## Passos',
  '- [ ] Aperte J, K e L',
  '- Use o [atalho](https://exemplo.com) agora',
  '1. Primeiro_passo com sublinhado_no_meio',
  '> Uma citação ~~riscada~~',
  '---',
  'Texto `code` fim.'
].join('\n');

try {
  check('fala sem títulos, marcações, links nem símbolos de formatação', () => {
    assert.equal(markup.spokenText(BODY), 'Você sabia que dá para editar 2x mais rápido?\n\nAperte J, K e L\nUse o atalho agora\nPrimeiro_passo com sublinhado_no_meio\nUma citação riscada\n\nTexto code fim.');
  });

  check('o núcleo e o corte pelo roteiro usam a mesma regra', () => {
    assert.equal(organizer.spokenText(BODY), markup.spokenText(BODY));
    const lines = takes.scriptLines(BODY, 'pt').map(l => l.text);
    assert.ok(lines.every(t => !/[*=~\[\]`>]/.test(t)), `falas com símbolos: ${lines.join(' | ')}`);
    assert.ok(lines.some(t => t.startsWith('Você sabia que dá para editar')));
    assert.ok(lines.includes('Use o atalho agora'));
  });

  check('texto puro para exportar mantém títulos e marcações, sem símbolos', () => {
    const txt = markup.plainText(BODY);
    assert.match(txt, /^GANCHO\n/);
    assert.match(txt, /\[corte seco\]/);
    assert.match(txt, /• ☐ Aperte J, K e L/);
    assert.match(txt, /Use o atalho \(https:\/\/exemplo\.com\) agora/);
    assert.doesNotMatch(txt, /\*\*|==|~~/);
  });

  check('HTML para imprimir é escapado (texto do usuário nunca vira código)', () => {
    const html = markup.toHtml('# <img src=x onerror=alert(1)>\nOi <script>alert(1)</script> **forte** [cena <b>] [link](javascript:alert(1))');
    assert.doesNotMatch(html, /<script|<img|<b>|javascript:/i);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /<strong>forte<\/strong>/);
    assert.match(html, /<span class="cue">\[cena &lt;b&gt;\]<\/span>/);
  });

  check('tipos de texto: roteiro (padrão) e nota; tipo inválido recusado', () => {
    const a = organizer.createScript({ title: 'Roteiro', body: '# A\nOlá' }, 'teste').script;
    assert.equal(a.kind, 'script');
    const n = organizer.createScript({ title: 'Ideias', body: '- [ ] gravar', kind: 'note' }, 'teste').script;
    assert.equal(n.kind, 'note');
    const changed = organizer.updateScript(a.id, { kind: 'note' }, 'teste').script;
    assert.equal(changed.kind, 'note');
    assert.equal(changed.revision, a.revision, 'mudar o tipo só organiza: não mexe na revisão do texto');
    assert.equal(organizer.listScripts().find(s => s.id === n.id).kind, 'note');
    assert.throws(() => organizer.createScript({ title: 'x', kind: 'poema' }, 'teste'), /kind deve ser/);
  });

  console.log(`\nverify-script-markup: ${passed} checks ok`);
} catch (err) {
  console.error('FALHOU:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
