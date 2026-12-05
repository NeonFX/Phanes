'use strict';
/**
 * Catálogo de técnicas de autoria (creative_catalog action=techniques).
 * Mecanismos combináveis com exemplo mínimo, limites, custo e proveniência — não cenas prontas.
 * A busca devolve só o resumo; o detalhe (exemplo, parâmetros) vem por techniqueId, para o agente
 * consultar apenas o que é relevante ao trecho.
 */
const fs = require('node:fs');
const path = require('node:path');
const FILE = path.join(__dirname, '../../assets/creative-runtime/techniques.json');
let cache = null;
function load() { if (!cache) cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); return cache; }
const fold = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

function techniques(args = {}) {
  const c = load();
  if (args.techniqueId) {
    const ids = String(args.techniqueId).split(',').map(s => s.trim()).filter(Boolean);
    const found = ids.map(id => c.techniques.find(t => t.id === id)).filter(Boolean);
    if (!found.length) { const e = new Error(`Técnica desconhecida: ${args.techniqueId}`); e.code = 'TECHNIQUE_NOT_FOUND'; throw e; }
    return { version: c.version, techniques: found, kitImport: "import { ... } from 'creative/kit'" };
  }
  const q = fold(args.query).split(/\s+/).filter(Boolean), cat = args.category ? fold(args.category) : null;
  const scored = c.techniques.filter(t => !cat || t.category === cat).map(t => {
    const hay = fold([t.id, t.name, t.what, t.when, t.combines.join(' ')].join(' '));
    return { t, s: q.length ? q.reduce((a, w) => a + (hay.includes(w) ? 1 : 0), 0) : 1 };
  }).filter(x => x.s > 0).sort((a, b) => b.s - a.s);
  const limit = Math.max(1, Math.min(40, Number(args.limit) || 12));
  return {
    version: c.version, note: c.note, categories: c.categories, total: scored.length,
    techniques: scored.slice(0, limit).map(({ t }) => ({ id: t.id, category: t.category, name: t.name, what: t.what, when: t.when, cost: t.cost, combines: t.combines })),
    rejected: args.includeRejected ? c.rejected : undefined,
    next: 'Leia o detalhe (exemplo, parâmetros, limites) com techniqueId="id1,id2". Combine técnicas; a aparência é decisão sua.'
  };
}
module.exports = { techniques };
