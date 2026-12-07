#!/usr/bin/env node
'use strict';
/**
 * Blocos do catálogo criativo sem internet. O render recusa todo pedido para fora do próprio servidor (o worker
 * aborta e anota em deniedRequests), então um bloco marcado como usável que puxa script da CDN nunca renderiza,
 * com ou sem rede:
 *   - todo bloco "compatible-after-adaptation", depois da adaptação (prepareDocument), só carrega script do
 *     servidor local: sem <script src> nem import/fetch para http(s). Fonte da web pode ficar (cai na fonte local
 *     ou do sistema; o desenho sai);
 *   - three.min.js (three.js clássico, global THREE) vira o runtime/three-global.js, módulo; os scripts escritos
 *     depois dele viram módulo, os de antes não mudam (6 blocos: galáxia, túnel, código 3D…);
 *   - a composição raiz recebe o tamanho de data-width/data-height, como no runtime do HyperFrames: raiz só com
 *     filhos absolutos e overflow:hidden saía vazia (vfx-liquid-background).
 * Só leitura do catálogo e parse5; o render de verdade dos blocos fica na prova manual registrada no relatório.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { prepareDocument } = require('../../src/core/creative/creative-source');

const ROOT = path.join(__dirname, '..', '..');
const CATALOG = path.join(ROOT, 'src/assets/creative-catalog');
const HOST = 'http://127.0.0.1:1/t';
const SPEC = { parameters: {}, assets: [], width: 1920, height: 1080, duration: 4, fps: 30 };
const prep = html => prepareDocument(html, SPEC, { nonce: 'n', host: HOST });

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  await check('blocos usáveis do catálogo só carregam script local', async () => {
    const items = JSON.parse(fs.readFileSync(path.join(CATALOG, 'catalog.json'), 'utf8')).items
      .filter(i => i.sourceFile && i.status === 'compatible-after-adaptation');
    assert.ok(items.length > 500, `catálogo com ${items.length} blocos usáveis`);
    const bad = [];
    for (const item of items) {
      const html = await prep(fs.readFileSync(path.join(CATALOG, item.sourceFile), 'utf8'));
      const external = [
        ...[...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map(m => m[1]),
        ...[...html.matchAll(/\b(?:import\s*\(?|from)\s*["'](https?:\/\/[^"']+)["']/g)].map(m => m[1]),
        ...[...html.matchAll(/\bfetch\(\s*["'](https?:\/\/[^"']+)["']/g)].map(m => m[1])
      ].filter(u => /^(https?:)?\/\//i.test(u) && !u.startsWith(`${HOST}/`));
      if (external.length) bad.push(`${item.id}: ${external[0]}`);
    }
    assert.deepEqual(bad, [], 'marque como pending-dependencies ou traga a biblioteca para o runtime local');
  });

  await check('three.min.js vira o three local; só os scripts depois dele passam a módulo', async () => {
    const html = await prep(`<html><head>
      <script>window.antes = 1</script>
      <script src="https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js"></script>
      </head><body><div id="a"></div>
      <script>var depois = THREE.REVISION</script>
      <script type="application/json" id="dados">{"x":1}</script>
      <script type="text/javascript">window.tambem = 1</script>
      </body></html>`);
    assert.match(html, new RegExp(`<script src="${HOST}/runtime/three-global\\.js" type="module" nonce="n">`));
    assert.match(html, /<script nonce="n">window\.antes = 1/, 'o de antes continua clássico');
    assert.match(html, /<script type="module" nonce="n">var depois/);
    assert.match(html, /<script type="application\/json" id="dados" nonce="n">/, 'dados não viram script');
    assert.match(html, /<script type="module" nonce="n">window\.tambem/);
    assert.doesNotMatch(html, /cdn\.jsdelivr/);
    const shim = fs.readFileSync(path.join(ROOT, 'src/assets/creative-runtime/three-global.js'), 'utf8');
    assert.match(shim, /from 'three'/, 'importa o three do import map, não da rede');
    assert.match(shim, /window\.THREE\s*=/);
    const worker = fs.readFileSync(path.join(ROOT, 'src/core/creative/creative-render-worker.js'), 'utf8');
    assert.match(worker, /'runtime\/three-global\.js'/, 'o worker serve o arquivo');
  });

  await check('three.js em módulo (import map) e gsap não mudam de tipo', async () => {
    const html = await prep(`<html><head><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script></head>
      <body><script type="module">import * as THREE from 'three';</script><script>gsap.to({}, {})</script></body></html>`);
    assert.match(html, new RegExp(`<script src="${HOST}/runtime/gsap\\.js" nonce="n">`));
    assert.match(html, /<script nonce="n">gsap\.to/, 'sem three clássico, nada vira módulo');
  });

  await check('composição raiz com o tamanho de data-width/data-height', async () => {
    const root = async body => {
      const html = await prep(`<html><head></head><body>${body}</body></html>`);
      return [...html.matchAll(/<div ([^>]*data-composition-id[^>]*)>/g)].map(m => m[1]);
    };
    const [solta] = await root('<div id="r" data-composition-id="x" data-width="1920" data-height="1080"><canvas style="position:absolute"></canvas></div>');
    assert.match(solta, /style="position:relative;overflow:hidden;width:1920px;height:1080px;--comp-width:1920px;--comp-height:1080px"/);
    const [comPosicao] = await root('<div data-composition-id="x" data-width="1080" data-height="1920" style="position: absolute; left: 0;"></div>');
    assert.match(comPosicao, /style="position: absolute; left: 0;overflow:hidden;width:1080px;height:1920px;/, 'posição do autor fica');
    const [externa, interna] = await root('<div data-composition-id="a" data-width="1920" data-height="1080"><div data-composition-id="b" data-root="true" data-width="640" data-height="360"></div></div>');
    assert.doesNotMatch(externa, /style=/, 'a marcada data-root="true" é a raiz');
    assert.match(interna, /width:640px;height:360px/);
    const [semTamanho] = await root('<div data-composition-id="x"></div>');
    assert.doesNotMatch(semTamanho, /style=/, 'sem data-width/height não mexe');
  });

  console.log(`verify-catalog-offline: ${passed} verificações OK`);
})().catch(err => { console.error(err); process.exitCode = 1; });
