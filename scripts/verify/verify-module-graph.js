#!/usr/bin/env node
'use strict';
/**
 * Grafo de módulos do backend (src/ e server.js), lido pela árvore sintática (TypeScript lê JS), sem carregar nada.
 *
 * Um require é "de topo" quando roda ao carregar o arquivo (fora de função, ou dentro de uma função chamada na hora);
 * é "preguiçoso" quando está dentro de função e só roda quando ela é chamada. src/core usa muito o preguiçoso para
 * fugir de import circular, então o grafo completo tem ciclos grandes que não quebram nada hoje, mas escondem
 * dependências. As regras:
 *   1. Nenhum ciclo entre requires de topo (esse quebra: um dos lados recebe um módulo pela metade).
 *   2. src/core não importa src/mcp nem server.js. Quem no core precisa chamar ferramenta usa src/core/tool-dispatch.js.
 *      Exceção: o diagnóstico "Servidor MCP" de dependency-manager conta as ferramentas da superfície. Ele também roda
 *      em dependency-check-worker.js, uma thread sem o MCP carregado, onde o registro de tool-dispatch estaria vazio.
 *   3. src/core/lib não depende do resto do projeto: só node:*, outros arquivos de lib e tool-locator. O tool-locator,
 *      por sua vez, só usa módulos do Node e "folhas" de lib (arquivo de lib que só usa módulos do Node, como
 *      off-thread-spawn): assim ele continua sem trazer o projeto nem voltar para quem o importa.
 *   4. Só server.js e src/server importam src/server: o servidor HTTP fica na ponta, nada do core ou do MCP depende dele.
 *   5. src/engine também roda no navegador (por <script>, sem require): de topo, só importa outro arquivo de src/engine.
 *      Precisa de algo do Node ou do core? require preguiçoso dentro de try, como graphics -> audio-spectrum.
 *   6. A raiz de src/core é só o centro (CORE_ROOT); arquivo novo vai na pasta da área (src/core/README.md).
 *   7. Catraca: o maior ciclo do grafo completo (topo + preguiçoso) não cresce. Quando diminuir, baixe MAX_LAZY_CYCLE.
 *
 * node scripts/verify/verify-module-graph.js [--measure]   (--measure imprime as contagens e o tamanho de cada ciclo)
 */
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '../..');
const MEASURE = process.argv.includes('--measure');

// Medido em 2026-12-04: era 156 de 221; caiu para 77 ao tirar os utilitários de storage.js para src/core/lib, mover
// receitas para src/mcp e chamar ferramentas do core por tool-dispatch.
const MAX_LAZY_CYCLE = 77;
const CORE_TO_MCP_ALLOWED = new Map([
  ['src/core/dependency-manager.js', new Set(['src/mcp/surface.js', 'src/mcp/tools/index.js'])]
]);
const CORE_ROOT = new Set(['index', 'storage', 'tool-dispatch', 'dependency-manager', 'dependency-check-worker', 'gpu-lease', 'addons', 'fonts', 'phanes-account']
  .map(n => `src/core/${n}.js`));
const LIB_DIR = 'src/core/lib/';
const LIB_MAY_USE = new Set(['src/integrations/tool-locator.js']);
const BUILTINS = new Set(builtinModules.flatMap(m => [m, `node:${m}`]));

function listFiles() {
  const out = ['server.js'];
  (function walk(rel) {
    for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (child !== 'src/assets' && entry.name !== 'node_modules' && entry.name !== '__pycache__') walk(child);
      } else if (/\.c?js$/.test(entry.name)) {
        out.push(child);
      }
    }
  })('src');
  return out.sort();
}

const files = listFiles();
const fileSet = new Set(files);

function resolveSpec(from, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  for (const candidate of [base, `${base}.js`, `${base}.cjs`, `${base}/index.js`]) {
    if (fileSet.has(candidate)) return candidate;
  }
  // JSON e arquivos de src/assets: existem, mas não são módulos do grafo.
  for (const candidate of [base, `${base}.json`, `${base}.js`, `${base}/index.js`]) {
    if (fs.existsSync(path.join(ROOT, candidate))) return null;
  }
  return { missing: base };
}

const unwrapParens = node => { while (node && ts.isParenthesizedExpression(node)) node = node.parent; return node; };
const innerExpr = node => { while (node && ts.isParenthesizedExpression(node)) node = node.expression; return node; };

// Função chamada na hora ((function () { … })() ou (() => …)()): o corpo roda ao carregar o arquivo.
function isImmediatelyInvoked(fn) {
  if (!ts.isFunctionExpression(fn) && !ts.isArrowFunction(fn)) return false;
  const call = unwrapParens(fn.parent);
  return Boolean(call && ts.isCallExpression(call) && innerExpr(call.expression) === fn);
}

function scan(file) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found = [];
  (function visit(node, lazy) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require'
      && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      found.push({ spec: node.arguments[0].text, lazy, line });
    }
    let childLazy = lazy;
    if (ts.isFunctionLike(node) && !isImmediatelyInvoked(node)) childLazy = true;
    // Campo de instância roda no construtor; campo estático roda ao definir a classe.
    if (ts.isPropertyDeclaration(node) && !(node.modifiers || []).some(m => m.kind === ts.SyntaxKind.StaticKeyword)) childLazy = true;
    ts.forEachChild(node, child => visit(child, childLazy));
  })(sf, false);
  return found;
}

const eager = new Map(files.map(f => [f, new Set()]));
const all = new Map(files.map(f => [f, new Set()]));
const edgesAt = []; // { from, to, spec, line, lazy }
const problems = [];

for (const file of files) {
  for (const req of scan(file)) {
    const to = resolveSpec(file, req.spec);
    if (to === null) {
      edgesAt.push({ from: file, external: req.spec, line: req.line, lazy: req.lazy });
      continue;
    }
    if (typeof to === 'object') {
      problems.push(`${file}:${req.line} importa '${req.spec}', que não existe`);
      continue;
    }
    if (to === file) continue;
    all.get(file).add(to);
    if (!req.lazy) eager.get(file).add(to);
    edgesAt.push({ from: file, to, line: req.line, lazy: req.lazy });
  }
}

function stronglyConnected(graph) {
  let index = 0;
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [], comps = [];
  function connect(v) {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of graph.get(v) || []) {
      if (!idx.has(w)) { connect(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
    }
    if (low.get(v) === idx.get(v)) {
      const comp = [];
      let w;
      do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) comps.push(comp.sort());
    }
  }
  for (const v of graph.keys()) if (!idx.has(v)) connect(v);
  return comps.sort((a, b) => b.length - a.length);
}

// Um caminho concreto dentro do ciclo, para a mensagem dizer o que mexer.
function cyclePath(graph, comp) {
  const inComp = new Set(comp);
  const start = comp[0];
  const prev = new Map([[start, null]]);
  const queue = [start];
  while (queue.length) {
    const v = queue.shift();
    for (const w of graph.get(v)) {
      if (!inComp.has(w)) continue;
      if (w === start) {
        const pathOut = [start];
        for (let x = v; x !== start; x = prev.get(x)) pathOut.splice(1, 0, x);
        return [...pathOut, start].join(' -> ');
      }
      if (!prev.has(w)) { prev.set(w, v); queue.push(w); }
    }
  }
  return comp.join(', ');
}

let passed = 0;
const check = (name, fn) => {
  const errors = fn();
  if (errors.length) {
    console.error(`  FALHOU  ${name}`);
    for (const e of errors.slice(0, 20)) console.error(`          ${e}`);
    if (errors.length > 20) console.error(`          … e mais ${errors.length - 20}`);
    problems.push(name);
  } else {
    passed++;
    console.log(`  ok  ${name}`);
  }
};

const eagerCycles = stronglyConnected(eager);
const lazyCycles = stronglyConnected(all);
const largest = lazyCycles[0] ? lazyCycles[0].length : 0;

if (MEASURE) {
  const nEager = edgesAt.filter(e => e.to && !e.lazy).length;
  const nLazy = edgesAt.filter(e => e.to && e.lazy).length;
  console.log(`${files.length} arquivos; requires internos: ${nEager} de topo, ${nLazy} preguiçosos`);
  console.log(`ciclos de topo: ${eagerCycles.map(c => c.length).join(', ') || 'nenhum'}`);
  console.log(`ciclos com preguiçosos: ${lazyCycles.map(c => c.length).join(', ') || 'nenhum'} (maior: ${largest}, teto: ${MAX_LAZY_CYCLE})`);
}

if (problems.length) {
  for (const p of problems) console.error(`  FALHOU  ${p}`);
  process.exit(1);
}

check('nenhum ciclo entre requires de topo', () => eagerCycles.map(c => `ciclo de ${c.length}: ${cyclePath(eager, c)}`));

check('src/core não importa src/mcp nem server.js (só o diagnóstico do MCP em dependency-manager)', () => edgesAt
  .filter(e => e.to && e.from.startsWith('src/core/') && (e.to.startsWith('src/mcp/') || e.to === 'server.js'))
  .filter(e => !(CORE_TO_MCP_ALLOWED.get(e.from) || new Set()).has(e.to))
  .map(e => `${e.from}:${e.line} -> ${e.to} (use src/core/tool-dispatch.js)`));

check('src/engine, de topo, só importa src/engine (também roda no navegador)', () => edgesAt
  .filter(e => e.from.startsWith('src/engine/') && !e.lazy && (e.external || !e.to.startsWith('src/engine/')))
  .map(e => `${e.from}:${e.line} -> ${e.to || e.external}`));

check('só server.js e src/server importam src/server (o servidor HTTP fica na ponta)', () => edgesAt
  .filter(e => e.to && (e.to.startsWith('src/server/') || e.to === 'server.js') && !(e.from === 'server.js' || e.from.startsWith('src/server/')))
  .map(e => `${e.from}:${e.line} -> ${e.to}`));

check('a raiz de src/core só tem o centro (arquivo novo vai na pasta da área)', () => files
  .filter(f => /^src\/core\/[^/]+\.c?js$/.test(f) && !CORE_ROOT.has(f))
  .map(f => `${f}: mova para a pasta da área (lista em src/core/README.md)`));

check('src/core/lib só usa node:*, a própria lib e tool-locator', () => edgesAt
  .filter(e => e.from.startsWith(LIB_DIR))
  .filter(e => (e.external ? !BUILTINS.has(e.external) : !(e.to.startsWith(LIB_DIR) || LIB_MAY_USE.has(e.to))))
  .map(e => `${e.from}:${e.line} -> ${e.to || e.external}`));

// folha de lib: todo require dela (de topo ou preguiçoso) é módulo do Node
const libLeaf = f => f.startsWith(LIB_DIR) && edgesAt.every(e => e.from !== f || (e.external && BUILTINS.has(e.external)));
check('tool-locator só usa módulos do Node e folhas de src/core/lib (lib que só usa o Node)', () => edgesAt
  .filter(e => LIB_MAY_USE.has(e.from) && !(e.external ? BUILTINS.has(e.external) : libLeaf(e.to)))
  .map(e => `${e.from}:${e.line} -> ${e.to || e.external}${e.to?.startsWith(LIB_DIR) ? ' (esse arquivo de lib usa mais que o Node)' : ''}`));

check(`o maior ciclo contando requires preguiçosos não cresce (${largest} de ${files.length} arquivos, teto ${MAX_LAZY_CYCLE})`, () => {
  if (largest <= MAX_LAZY_CYCLE) return [];
  const added = lazyCycles[0].filter(f => f.startsWith('src/')).slice(0, 5).join(', ');
  return [`o ciclo passou de ${MAX_LAZY_CYCLE} para ${largest} arquivos. Um require novo entre módulos que já se conhecem fecha o laço; prefira depender de um módulo menor (ex.: src/core/lib) a importar storage.js ou um serviço inteiro. Alguns do ciclo: ${added}`];
});

if (problems.length) process.exit(1);
if (largest < MAX_LAZY_CYCLE) console.log(`  (o ciclo diminuiu: baixe MAX_LAZY_CYCLE para ${largest} em scripts/verify/verify-module-graph.js)`);
console.log(`verify-module-graph: ${passed} verificações ok`);
