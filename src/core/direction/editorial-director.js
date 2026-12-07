'use strict';

/**
 * Diretor Editorial — planejamento por SIGNIFICADO, implementação ORIGINAL do Phanes.
 *
 * Diferente do storyboard por frase (direction-storyboard), aqui a unidade é o ARGUMENTO:
 *   1. analyze(): lê a fala editada inteira, marca o papel retórico de cada frase (gancho, tese,
 *      processo/etapas, comparação, evidência/demonstração, dados, exemplo, conclusão, CTA),
 *      agrupa frases em blocos de argumento, estima assunto, objetivo e importância.
 *   2. plan(): decide, por bloco, se precisa de imagem — e qual estrutura visual explica aquele
 *      significado (fluxo, comparação, dados, evidência real, afirmação, lista, timeline) — ou se a
 *      fala se sustenta no plano base. Cada decisão registra o porquê e as alternativas rejeitadas.
 *      Há orçamento de cobertura (não é obrigatório mudar o visual), proibição de dados inventados
 *      e de interface fictícia como evidência.
 *   3. build()/approve()/apply(): cada cena vira uma composição do Creative Engine existente
 *      (narrative-scenes), renderizada no sandbox, revisada (quadros início/meio/fim) e inserida
 *      numa faixa acima das legendas; o som pontual segue os momentos da cena.
 *
 * As heurísticas são o ponto de partida autônomo do Core (PT/EN). O agente conectado pelo MCP
 * pode — e deve — reescrever rótulos, trocar tipos ou ignorar cenas com edit(); o plano registra
 * quem decidiu cada coisa (`by: 'director' | 'agent' | 'reviewer'`).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { reviewEvidence } = require('../review/review-evidence');
const { artDirection } = require('./art-direction');
const { retention } = require('./retention');
const { narrativeScenes } = require('../creative/narrative-scenes');

const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const clean = s => fold(s).replace(/[^a-z0-9% ]+/g, ' ').replace(/\s+/g, ' ').trim();
const fail = (code, message, extra = {}) => { throw Object.assign(new Error(message), { code, ...extra }); };
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;

/* ------------------------------------------------------------------ léxico (PT/EN) */
const STOP = new Set('a o as os um uma uns umas de da do das dos em no na nos nas por para pra com sem e ou que se nao sim mais menos muito muita isso isto esse essa este esta aquele aquela ele ela eles elas voce voces eu nos me te lhe seu sua seus suas meu minha nosso nossa ja so tambem como quando onde porque pois mas porem entao ate sobre entre depois antes ainda cada todo toda todos todas tudo ser e foi era sao esta estao tem ter ha vai vou pode podem fica ficam faz fazer the of and to in is it that for on with as are this be at by an or from'.split(' '));
const NUM = { dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13, catorze: 14, quatorze: 14, quinze: 15, dezesseis: 16, dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90, cem: 100, cento: 100, mil: 1000, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, hundred: 100, thousand: 1000 };
const RX = {
  stepStart: /^(primeiro|primeira|segundo|segunda|terceiro|terceira|quarto|depois|em seguida|na sequencia|entao|por fim|finalmente|por ultimo|first|second|third|then|next|finally|after that)\b/,
  processIntro: /\b(etapas|passos|fases|partes|camadas|steps|stages)\b/,
  before: /\b(antes|costumava|no passado|antigamente|sempre que|before|used to)\b/,
  after: /\b(agora|hoje|passa a|passou a|em vez|ao inves|now|instead|nowadays)\b/,
  contrastStart: /^(mas|porem|so que|a diferenca|o que muda|but|however|the difference)\b/,
  // "veja/olha" só como chamada no começo da frase ("quem olha os quadros" não é demonstração)
  demoLead: /^(veja|olha|olhe|repara|observe|look|see|watch)\b/,
  demo: /\b(na tela|aqui no|aqui na|neste painel|nesta tela|on screen|right here)\b/,
  conclusionStart: /^(ou seja|resumindo|em resumo|no fim das contas|no final|por isso|e assim|e por isso|in short|so|that is why)\b/,
  example: /\b(por exemplo|imagine|tipo quando|for example|for instance|like when)\b/,
  thesis: /\b(o dificil|o problema|o segredo|a questao|e isso que|o ponto|a parte facil|the problem|the hard part|the point)\b/,
  cta: /\b(inscreva|inscrever|link na|comente|siga|baixe|acesse|teste gratis|subscribe|follow|download|sign up)\b/
};
// verbo → rótulo nominal (o conceito que a etapa representa)
const NOMINAL = [
  ['transcrev', 'Transcrição'], ['transcrib', 'Transcription'], ['cort', 'Cortes'], ['cut', 'Cuts'], ['planej', 'Planejamento'], ['plane', 'Planejamento'], ['plan', 'Planning'],
  ['revis', 'Revisão'], ['review', 'Review'], ['export', 'Exportação'], ['grav', 'Gravação'], ['record', 'Recording'], ['analis', 'Análise'], ['analy', 'Analysis'],
  ['edit', 'Edição'], ['test', 'Testes'], ['public', 'Publicação'], ['escolh', 'Escolha'], ['organiz', 'Organização'], ['mont', 'Montagem'], ['legend', 'Legendas'],
  ['aprov', 'Aprovação'], ['med', 'Medição'], ['compar', 'Comparação'], ['identific', 'Identificação'], ['separ', 'Separação'], ['sincroniz', 'Sincronia'],
  ['ajust', 'Ajuste'], ['limp', 'Limpeza'], ['remov', 'Remoção'], ['apag', 'Remoção'], ['transform', 'Transformação'], ['decid', 'Decisão'], ['render', 'Render'],
  ['coloc', 'Inserção'], ['insir', 'Inserção'], ['insere', 'Inserção'], ['envi', 'Envio'], ['entreg', 'Entrega'], ['escrev', 'Roteiro'], ['pesquis', 'Pesquisa']
];
const BOUNDARY = /^(que|porque|quando|para|pra|com|antes|depois|se|enquanto|ate|de acordo|because|when|before|after|with|to)$/;
const ARTICLE = /^(a|o|as|os|um|uma|essa|esse|essas|esses|sua|seu|the|a|an|this|that)$/;

/* ------------------------------------------------------------------ util */
function dirOf(pid) { const d = path.join(storage.projectPaths(pid).analysis, 'direction'); fs.mkdirSync(d, { recursive: true }); return d; }
const files = pid => ({ analysis: path.join(dirOf(pid), 'editorial-analysis.json'), plan: path.join(dirOf(pid), 'editorial-plan.json'), frames: path.join(dirOf(pid), 'scenes') });
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
function timeline(pid) { const tl = timelineEngine.getTimeline(pid); tl.projectId = pid; return tl; }
const stem = w => fold(w).replace(/[^a-z0-9]/g, '').slice(0, 6);
const content = text => clean(text).split(' ').filter(w => w.length > 2 && !STOP.has(w));

function numbersIn(text) {
  const t = clean(text), out = [];
  const toks = t.split(' ');
  toks.forEach((w, i) => {
    let v = /^\d+([.,]\d+)?%?$/.test(w) ? parseFloat(w.replace(',', '.')) : NUM[w];
    if (v === undefined) return;
    const pct = /%$/.test(w) || (toks[i + 1] === 'por' && toks[i + 2] === 'cento') || toks[i + 1] === 'percent';
    out.push({ value: v, word: w, index: i, percent: pct });
  });
  // "X de Y" → fração
  for (let i = 0; i + 1 < out.length; i++) if (out[i + 1].index === out[i].index + 2 && toks[out[i].index + 1] === 'de' && !out[i].percent && out[i + 1].value >= out[i].value && toks[out[i + 1].index + 1] !== 'mil') { out[i].of = out[i + 1].value; out[i + 1].consumed = true; }
  return out.filter(n => !n.consumed);
}

/* ------------------------------------------------------------------ análise */
function sentencesFrom(words) {
  const out = []; let cur = [];
  const flush = () => { if (cur.length) out.push(cur); cur = []; };
  words.forEach((w, i) => {
    const gap = i ? w.start - words[i - 1].end : 0;
    if (cur.length && gap >= 0.9) flush();
    cur.push(w);
    if (/[.!?]["')\]]?$/.test(w.text) || (/[;:]$/.test(w.text) && cur.length > 10)) flush();
  });
  flush();
  return out.map((ws, i) => ({ i, text: ws.map(w => w.text).join(' ').replace(/\s+([,.;:!?])/g, '$1'), start: r3(ws[0].start), end: r3(ws[ws.length - 1].end), words: ws.map(w => ({ text: w.text, start: r3(w.start), end: r3(w.end) })) }));
}

/** "se o texto cabe, se a cena acompanha a fala e se o estilo se mantém" → 3 itens paralelos. */
function enumeration(text) {
  const body = String(text).replace(/[.!?]+$/, '');
  const parts = body.split(/,\s*|\s+e\s+(?=\S+\s)/).map(x => x.trim()).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const head = clean(parts[i + 1] || '').split(' ')[0];
    if (!head || head.length > 4) continue;
    const run = [];
    for (let j = i + 1; j < parts.length && clean(parts[j]).split(' ')[0] === head; j++) run.push(parts[j]);
    // a primeira oração costuma trazer o verbo antes ("Ele mede se o texto cabe")
    const first = parts[i].split(/\s+/), k = first.findIndex(w => clean(w) === head);
    if (k >= 0) run.unshift(first.slice(k).join(' '));
    if (run.length >= 3) return run.map(r => r.split(/\s+/).slice(1).join(' '));
  }
  return null;
}

function roleOf(s, idx, n, ctx) {
  const t = clean(s.text), lead = t.split(' ').slice(0, 4).join(' ');
  const pos = idx / Math.max(1, n - 1);
  const nums = numbersIn(s.text);
  if (RX.cta.test(t)) return ['cta', 'chamada para ação explícita'];
  if (RX.processIntro.test(t) && nums.length) return ['process-intro', `anuncia uma sequência ("${t.match(RX.processIntro)[0]}")`];
  if (RX.stepStart.test(lead) && (ctx.inProcess || /^(primeiro|primeira|first)\b/.test(lead))) return ['step', `marcador de etapa ("${lead.match(RX.stepStart)[0]}")`];
  if (RX.demoLead.test(lead) || RX.demo.test(t)) return ['demo', `aponta para algo visível ("${(t.match(RX.demo) || lead.match(RX.demoLead))[0]}")`];
  if (nums.some(x => !RX.processIntro.test(t))) return ['data', `número dito: ${nums.map(x => x.of ? `${x.value} de ${x.of}` : x.value).join(', ')}`];
  if (RX.contrastStart.test(lead)) return ['contrast', `abre contraste ("${lead.match(RX.contrastStart)[0]}")`];
  if (RX.before.test(t) && !RX.after.test(t)) return ['before', `descreve o estado anterior ("${t.match(RX.before)[0]}")`];
  if (RX.after.test(t)) return ['after', `descreve o estado novo ("${t.match(RX.after)[0]}")`];
  if (RX.conclusionStart.test(lead) && pos > 0.6) return ['conclusion', `marcador de conclusão ("${lead.match(RX.conclusionStart)[0]}")`];
  if (RX.example.test(t)) return ['example', 'introduz exemplo'];
  if (RX.thesis.test(t) && pos < 0.35) return ['thesis', `formula o problema/tese ("${t.match(RX.thesis)[0]}")`];
  if (enumeration(s.text)) return ['enumeration', `enumera ${enumeration(s.text).length} itens paralelos`];
  if (idx === 0) return ['hook', 'primeira frase do vídeo'];
  if (idx === n - 1) return ['conclusion', 'última frase do vídeo'];
  return ['talk', 'explicação contínua'];
}

function analyze(pid, { brief = {} } = {}) {
  const tl = timeline(pid);
  const words = reviewEvidence.editedWords(tl).filter(w => w.text && Number.isFinite(w.start));
  if (words.length < 8) fail('NO_TRANSCRIPT', 'Transcreva e corte a fala antes da análise editorial (menos de 8 palavras na timeline).');
  const sents = sentencesFrom(words);
  const ctx = { inProcess: false };
  sents.forEach((s, i) => {
    const [role, why] = roleOf(s, i, sents.length, ctx);
    s.role = role; s.why = why; s.numbers = numbersIn(s.text);
    if (role === 'process-intro' || role === 'step') ctx.inProcess = true;
    else if (!['talk', 'example'].includes(role)) ctx.inProcess = false;
  });
  // coesão: termos compartilhados com o resto do texto (frases centrais carregam o assunto)
  const df = new Map();
  sents.forEach(s => new Set(content(s.text).map(stem)).forEach(k => df.set(k, (df.get(k) || 0) + 1)));
  sents.forEach(s => { const ks = [...new Set(content(s.text).map(stem))]; s.cohesion = r3(ks.reduce((a, k) => a + (df.get(k) - 1), 0) / Math.max(1, ks.length)); });
  // assunto: termos mais recorrentes (forma de superfície mais comum)
  const surface = new Map();
  for (const w of words) { const c = clean(w.text); if (c.length > 3 && !STOP.has(c)) { const k = stem(c); const m = surface.get(k) || new Map(); m.set(c, (m.get(c) || 0) + 1); surface.set(k, m); } }
  const terms = [...df.entries()].filter(([k]) => surface.has(k)).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => ({ term: [...surface.get(k).entries()].sort((a, b) => b[1] - a[1])[0][0], sentences: n }));
  // blocos de argumento
  const blocks = []; let cur = null;
  const open = (type, s) => { cur = { id: `b${blocks.length + 1}`, type, sentences: [s.i], start: s.start, end: s.end }; blocks.push(cur); };
  for (const s of sents) {
    const r = s.role;
    const cont = cur && (
      (cur.type === 'process' && r === 'step') ||
      (cur.type === 'comparison' && ['after', 'before', 'contrast'].includes(r) && cur.sentences.length < 4) ||
      (cur.type === 'evidence' && r === 'talk' && cur.sentences.length < 2 && s.start - cur.end < 1.2 && content(s.text).some(w => content(sents[cur.sentences[0]].text).map(stem).includes(stem(w)) || /\b(texto|tela|timeline|trecho|palavra|botao|clip)/.test(clean(s.text)))) ||
      (cur.type === 'conclusion' && ['talk', 'conclusion', 'after'].includes(r)) ||
      (cur.type === 'list' && r === 'contrast' && cur.sentences.length < 3 && s.start - cur.end < 1.5)
    );
    if (cont) { cur.sentences.push(s.i); cur.end = s.end; continue; }
    const type = { 'process-intro': 'process', step: 'process', contrast: 'comparison', before: 'comparison', after: 'talk', demo: 'evidence', data: 'data', conclusion: 'conclusion', thesis: 'thesis', hook: 'hook', cta: 'cta', example: 'example', enumeration: 'list' }[r] || 'talk';
    // abertura: gancho e tese seguidos formam UM bloco
    if (['thesis', 'hook'].includes(type) && ['thesis', 'hook'].includes(cur?.type) && cur.sentences.length < 4) { cur.sentences.push(s.i); cur.end = s.end; cur.type = 'hook'; continue; }
    // enumeração: a frase que a apresenta ("Também existe um revisor.") e o contraste logo depois entram no bloco
    if (type === 'list' && cur?.type === 'talk' && cur.sentences.length === 1 && s.start - cur.end < 1.5) { cur.sentences.push(s.i); cur.end = s.end; cur.type = 'list'; continue; }
    open(type, s);
  }
  for (const b of blocks) {
    const ss = b.sentences.map(i => sents[i]);
    if (b.type === 'process' && ss.filter(s => s.role === 'step').length < 3) b.type = 'talk';
    if (b.type === 'list' && !ss.some(s => s.role === 'enumeration')) b.type = 'talk';
    if (b.type === 'thesis') b.type = 'hook';
    if (b.type === 'comparison' && !(ss.some(s => s.role === 'before' || RX.before.test(clean(s.text))) && ss.some(s => s.role === 'after' || RX.after.test(clean(s.text))))) b.type = 'talk';
    b.text = ss.map(s => s.text).join(' ');
    b.importance = r3(clamp({ hook: 0.9, thesis: 0.8, process: 0.85, comparison: 0.82, evidence: 0.85, data: 0.8, conclusion: 0.75, list: 0.62, cta: 0.6, example: 0.45, talk: 0.25 }[b.type] + 0.04 * Math.min(3, ss.reduce((a, s) => a + s.cohesion, 0) / ss.length), 0, 1));
  }
  const total = r3(words[words.length - 1].end);
  const types = blocks.map(b => b.type);
  const objective = brief.objective || (types.includes('cta') ? 'convencer e converter' : types.includes('process') ? 'explicar como algo funciona' : types.includes('comparison') ? 'mostrar uma mudança/contraste' : 'informar');
  const structure = blocks.map(b => `${b.type}@${b.start}`);
  // capítulos anunciados ("a segunda estratégia…"): viram o mapa do conteúdo e os marcadores do plano
  const ch = retention.detectChapters(sents, r3(words[words.length - 1].end));
  const chapters = ch.found ? { noun: ch.noun, announced: ch.announced, missing: ch.missing, items: ch.chapters.map(c => ({ n: c.n, start: c.start, end: c.end, title: c.title, ...(c.inferred ? { inferred: true } : {}) })) } : null;
  const analysis = {
    version: 1, createdAt: new Date().toISOString(), total, wordCount: words.length,
    subject: brief.subject || terms.slice(0, 3).map(t => t.term).join(', '), terms, objective,
    audience: brief.audience || null, brief, structure, chapters,
    sentences: sents.map(s => ({ i: s.i, text: s.text, start: s.start, end: s.end, role: s.role, why: s.why, numbers: s.numbers, cohesion: s.cohesion, words: s.words })),
    blocks: blocks.map(b => ({ id: b.id, type: b.type, sentences: b.sentences, start: b.start, end: b.end, importance: b.importance, text: b.text })),
    transcriptHash: crypto.createHash('sha1').update(words.map(w => `${w.text}@${w.start}`).join('|')).digest('hex').slice(0, 16)
  };
  atomicWriteJsonSync(files(pid).analysis, analysis);
  return analysis;
}

/* ------------------------------------------------------------------ rótulos */
/** Etapa → { label nominal, sub (objeto curto), at (tempo da palavra-chave) }. */
function stepLabel(s) {
  const ws = s.words;
  const toks = ws.map(w => clean(w.text));
  let k = 0;
  while (k < toks.length && (RX.stepStart.test(toks.slice(k, k + 2).join(' ')) || STOP.has(toks[k]) || toks[k] === 'ele' || toks[k] === 'ela')) k++;
  let vi = -1, label = null;
  for (let i = k; i < toks.length && vi < 0; i++) { const hit = NOMINAL.find(([st]) => toks[i].startsWith(st) && toks[i].length > st.length); if (hit) { vi = i; label = hit[1]; } }
  if (vi < 0) { const best = toks.map((t, i) => ({ t, i })).filter(x => x.i >= k && x.t.length > 3 && !STOP.has(x.t)).sort((a, b) => b.t.length - a.t.length)[0]; if (!best) return { label: cap(toks.slice(k, k + 2).join(' ')), sub: '', at: s.start, by: 'director' }; vi = best.i; label = cap(ws[vi].text.replace(/[^\p{L}\p{N}-]/gu, '')); }
  const sub = [];
  for (let i = vi + 1; i < toks.length && sub.length < 4; i++) {
    if (!toks[i]) continue;
    if (BOUNDARY.test(toks[i]) || (toks[i] === 'de' && toks[i + 1] === 'acordo')) { if (sub.length) break; continue; }
    if (!sub.length && (ARTICLE.test(toks[i]) || STOP.has(toks[i]))) continue;
    sub.push(ws[i].text.replace(/[.,;:!?]+$/, ''));
  }
  while (sub.length && STOP.has(clean(sub[sub.length - 1])) ) sub.pop();
  return { label, sub: sub.join(' '), at: ws[vi].start, by: 'director' };
}
/** Frase → versão curta (sem artigos/auxiliares) para cards; nunca a frase falada inteira. */
function condense(text, max = 6) {
  const toks = String(text).replace(/^[^,]{0,18},\s*/, m => (RX.before.test(clean(m)) || RX.after.test(clean(m)) || RX.contrastStart.test(clean(m)) || RX.conclusionStart.test(clean(m)) ? '' : m)).split(/\s+/);
  let out = toks.filter(w => !ARTICLE.test(clean(w)) && !/^(aparecia|aparece|surgia|surge|esta|estava|vai|ia|era|fica|ficava)$/.test(clean(w)));
  // corta antes de uma oração subordinada (que/quando/porque/para) se já houver núcleo suficiente
  const cut = out.findIndex((w, i) => i >= 3 && BOUNDARY.test(clean(w)));
  if (cut > 0 && (out.length > max || cut <= max)) out = out.slice(0, cut);
  return cap(out.slice(0, max).join(' ').replace(/[.,;:]+$/, ''));
}
function keyClause(text, max = 9) {
  const parts = String(text).split(/(?<=[.;:!?])\s+|,\s+/).map(p => p.trim()).filter(Boolean);
  const scored = parts.map(p => ({ p, n: p.split(/\s+/).length, s: content(p).length + (RX.thesis.test(clean(p)) ? 3 : 0) })).filter(x => x.n <= max);
  if (scored.length) return scored.sort((a, b) => b.s - a.s)[0].p.replace(/[.;:]+$/, '');
  // frase longa: mantém artigos (é texto de leitura) e corta antes da oração subordinada
  const toks = String(text).replace(/[.;:!?]+$/, '').split(/\s+/);
  const cut = toks.findIndex((w, i) => i >= 4 && BOUNDARY.test(clean(w)));
  return (cut > 0 ? toks.slice(0, cut) : toks.slice(0, max)).join(' ');
}
function salientWord(text, terms) {
  const cs = content(text); const set = new Set(terms.map(t => stem(t.term)));
  return cs.find(w => set.has(stem(w))) || cs.sort((a, b) => b.length - a.length)[0] || null;
}
const wordAt = (s, w) => s.words.find(x => clean(x.text) === w)?.start ?? s.start;

/* ------------------------------------------------------------------ decisões */
const MODES = { natural: { coverage: 0.35, minBase: 2.5 }, dynamic: { coverage: 0.5, minBase: 1.6 }, motion: { coverage: 0.6, minBase: 1.2 } };
// tempo máximo que cada tipo de cena merece na tela (depois disso volta ao plano base)
const MAX_DURATION = { roadmap: 7, statement: 6.5, data: 6.5, evidence: 11, list: 14, comparison: 15, flow: 24, timeline: 16, concept: 16 };
// blocos que carregam o argumento: o orçamento corta primeiro os opcionais
const STRUCTURAL = new Set(['process', 'evidence', 'comparison', 'data', 'chapter']);

function mediaCatalog(pid, assets = {}) {
  const tl = timelineEngine.getTimeline(pid);
  const baseNames = new Set(tl.clips.filter(c => c.trackId === 'v1' && c.mediaName).map(c => c.mediaName));
  const screens = (assets.screens || []).map(s => typeof s === 'string' ? { name: s, real: true } : s);
  // regiões da gravação anotadas pelo agente (rótulo, retângulo normalizado, palavras que as citam)
  const regions = (assets.regions || []).filter(r => Array.isArray(r.rect) && r.rect.length === 4).map(r => ({ label: String(r.label || '').slice(0, 60), rect: r.rect.map(Number), keywords: (r.keywords || []).map(k => clean(k)) }));
  return { baseNames: [...baseNames], screens, images: assets.images || [], baseIsScreen: Boolean(assets.baseIsScreen), regions };
}

function decide(block, an, ctx) {
  const ss = block.sentences.map(i => an.sentences[i]);
  const why = [], alternatives = [];
  const base = (reason, alts = []) => ({ decision: 'base', kind: null, why: reason, alternatives: alts });
  switch (block.type) {
    case 'process': {
      const steps = ss.filter(s => s.role === 'step').map(stepLabel).filter((x, i, a) => a.findIndex(y => y.label === x.label) === i);
      const intro = ss.find(s => s.role === 'process-intro');
      const n = intro ? numbersIn(intro.text)[0]?.value : null;
      return { decision: 'scene', kind: 'flow', why: `A fala descreve um processo em ${steps.length} etapas encadeadas; um fluxo que cresce etapa por etapa deixa a ordem e a dependência visíveis.`, alternatives: [{ kind: 'list', rejected: 'lista não mostra que cada etapa depende da anterior' }, { kind: 'statement', rejected: 'um título só resumiria, sem explicar' }],
        content: { kind: 'flow', eyebrow: n ? `Como funciona · ${n} etapas` : 'Como funciona', items: steps.slice(0, 5), conclusion: null }, ...(n && n !== steps.length ? { note: `A fala anuncia ${n} etapas e o diretor encontrou ${steps.length}.` } : {}) };
    }
    case 'comparison': {
      const bef = ss.filter(s => RX.before.test(clean(s.text)) && !RX.after.test(clean(s.text)));
      const aft = ss.filter(s => RX.after.test(clean(s.text)) || s.role === 'after');
      const lead = ss.find(s => s.role === 'contrast');
      const split = s => s.text.split(/;\s*|\.\s+/).map(x => x.trim()).filter(x => x.split(' ').length > 2);
      const afterItems = aft.flatMap(s => split(s).map((p, j) => ({ label: condense(p, 6), at: j ? (s.words.find(w => clean(w.text) === clean(p.split(' ')[0]))?.start ?? s.start) : s.start + 0.1, by: 'director' })));
      return { decision: 'scene', kind: 'comparison', why: 'A fala contrapõe um estado anterior e um novo; lado a lado, com o antigo esmaecendo, a mudança é percebida sem depender só da frase.', alternatives: [{ kind: 'statement', rejected: 'perde um dos lados do contraste' }],
        content: { kind: 'comparison', eyebrow: lead ? condense(lead.text, 5) : 'A mudança', sides: { before: { title: 'Antes', at: bef[0]?.start ?? block.start, items: bef.slice(0, 2).map(s => ({ label: condense(s.text, 6), at: s.start + 0.1, by: 'director' })) }, after: { title: 'Agora', at: aft[0]?.start ?? block.start + 2, items: afterItems.slice(0, 3) } } } };
    }
    case 'data': {
      const s = ss.find(x => x.numbers.length) || ss[0];
      const nums = s.numbers.slice(0, 3);
      if (!nums.length) return base('Sem número explícito na fala; um gráfico exigiria inventar dados.');
      // rótulo = o que o número mede (palavras logo depois dele) · contexto (oração antes dele)
      const toks = s.words.map(w => clean(w.text));
      const ni = Math.max(0, toks.findIndex(t => t === nums[0].word)), after = [], before = [];
      for (let i = ni + (nums[0].of ? 3 : 1); i < toks.length && after.length < 4; i++) { if (STOP.has(toks[i]) && after.length) break; if (toks[i] && !STOP.has(toks[i])) after.push(s.words[i].text.replace(/[.,;:!?]+$/, '')); if (/[,.;]$/.test(s.words[i].text)) break; }
      // contexto: a oração antes do número, sem o verbo final ("passou em") e sem artigo inicial
      for (let i = ni - 1; i >= 0 && before.length < 6; i--) { if (/[,.;]$/.test(s.words[i].text)) break; before.unshift(s.words[i].text); }
      while (before.length && (STOP.has(clean(before[before.length - 1])) || /^(passou|ficou|teve|chegou|foi|deu|bateu|passaram|atingiu|alcancou)$/.test(clean(before[before.length - 1])))) before.pop();
      while (before.length && STOP.has(clean(before[0]))) before.shift();
      const label = cap([after.join(' '), before.length ? `· ${before.join(' ')}` : ''].filter(Boolean).join(' ')).replace(/[.,;:]+$/, '');
      const lead = s.text.split(/,\s*/)[0];
      return { decision: 'scene', kind: 'data', src: { start: s.start, end: s.end }, why: `A fala traz ${nums.length > 1 ? 'números' : 'um número'} concreto${nums.length > 1 ? 's' : ''}; mostrar o valor com escala o torna memorável. Só valores ditos na narração entram na cena.`, alternatives: [{ kind: 'statement', rejected: 'texto puro não dá a proporção' }],
        content: { kind: 'data', eyebrow: lead.split(' ').length <= 5 ? condense(lead, 5) : 'Na medição', items: nums.map(x => ({ value: x.of ? `${x.value}/${x.of}` : x.percent ? `${x.value}%` : String(x.value), count: x.value, fraction: x.of ? x.value / x.of : x.percent ? x.value / 100 : null, label, at: wordAt(s, x.word), by: 'director' })), source: 'Fonte: valor citado na narração' } };
    }
    case 'evidence': {
      const real = ctx.media.screens.filter(m => m.real !== false);
      const fake = ctx.media.screens.filter(m => m.real === false);
      if (!real.length && !ctx.media.baseIsScreen) return base(fake.length ? 'Só há captura de tela sintética; usá-la como demonstração real seria enganoso. A fala fica no plano base.' : 'A fala aponta para algo visível, mas não há gravação de tela real no projeto. Melhor não ilustrar com interface fictícia.', [{ kind: 'evidence', rejected: fake.length ? 'interface fictícia' : 'sem material real' }]);
      const demo = ss.find(s => s.role === 'demo') || ss[0];
      // foco: a primeira região da tela citada na fala, no instante em que é citada
      const focus = [];
      for (const s of ss) for (const w of s.words) { const k = clean(w.text); const r = ctx.media.regions.find(g => g.keywords.some(x => k.startsWith(x))); if (r && !focus.some(f => f.label === r.label)) focus.push({ at: w.start, rect: r.rect, zoom: r3(clamp(0.92 / Math.max(r.rect[2], r.rect[3] * 0.9), 1.25, 2.4)), label: r.label, by: 'director' }); }
      return { decision: 'scene', kind: 'evidence', why: 'A fala pede para olhar algo concreto; a gravação real em destaque, com zoom no ponto citado, funciona como prova.', alternatives: [{ kind: 'flow', rejected: 'diagrama abstrato onde existe material real' }],
        content: { kind: 'evidence', eyebrow: 'Na prática', media: { mediaName: real[0]?.name || null, fromBase: !real.length, credit: 'Gravação real', focus: focus.slice(0, 2) }, demoAt: demo.start } };
    }
    case 'hook':
    case 'thesis': {
      // a tese é a frase que formula o problema ("o difícil é…"), não a que só o anuncia
      const t = ss.find(s => /\b(o dificil|o problema|o segredo|a questao|the problem|the hard part)\b/.test(clean(s.text))) || ss.find(s => s.role === 'thesis') || ss[ss.length - 1];
      const text = keyClause(t.text, 9);
      const emph = salientWord(text, an.terms);
      return { decision: 'scene', kind: 'statement', why: 'Abertura: formular o problema em poucas palavras, com uma ênfase, dá ao espectador o eixo do vídeo antes da explicação.', alternatives: [{ kind: 'base', rejected: 'o início sem tese visual demora a prender' }],
        src: { start: t.start, end: t.end }, content: { kind: 'statement', eyebrow: 'O problema', text, emphasis: emph ? [emph] : [], at: 0.25, emphasisAt: null } };
    }
    case 'conclusion': {
      const s = ss[0];
      const text = keyClause(s.text.replace(/^(ou seja|resumindo|em resumo|no fim das contas|no final|por isso)[:,]?\s*/i, ''), 9);
      if (ctx.flowScene) return { decision: 'scene', kind: 'flow', callback: ctx.flowScene, why: 'Conclusão: retomar o fluxo mostrado antes (callback) com todas as etapas acesas e a conclusão abaixo fecha o raciocínio que o vídeo construiu.', alternatives: [{ kind: 'statement', rejected: 'repetiria o formato da abertura sem amarrar o processo' }],
        content: { kind: 'flow', eyebrow: 'Em resumo', items: ctx.flowScene.content.items.map(x => ({ ...x })), conclusion: { text, at: null }, recap: true } };
      const emph = salientWord(text, an.terms);
      return { decision: 'scene', kind: 'statement', why: 'Conclusão curta e legível para o espectador levar a ideia.', alternatives: [], content: { kind: 'statement', eyebrow: 'Em resumo', text, emphasis: emph ? [emph] : [] } };
    }
    case 'list': {
      const en = ss.find(s => s.role === 'enumeration');
      const parts = enumeration(en.text);
      const items = parts.map(p => { const first = clean(p).split(' ')[0]; const w = en.words.find(x => x.start >= en.start && clean(x.text) === first); return { label: cap(p.replace(/[.,;:]+$/, '')), at: w ? w.start : en.start, by: 'director' }; });
      // evita reusar o mesmo instante para dois itens (palavras repetidas como "o"/"a")
      items.forEach((it, i) => { if (i && it.at <= items[i - 1].at) it.at = items[i - 1].at + 0.6; });
      const intro = ss.find(s => s.role === 'talk' && s.i < en.i);
      const after = ss.find(s => s.i > en.i && s.role === 'contrast');
      return { decision: 'scene', kind: 'list', why: `A fala enumera ${items.length} critérios paralelos; uma lista que se acumula enquanto cada um é dito ajuda a reter os três${after ? ', e a ressalva seguinte vira a conclusão' : ''}.`, alternatives: [{ kind: 'statement', rejected: 'perderia os itens' }],
        content: { kind: 'list', eyebrow: intro ? condense(intro.text, 4) : null, items, conclusion: after ? { text: cap(keyClause(after.text.replace(/^(mas|porem|porém|so que|só que)\s+/i, ''), 10)), at: after.start } : null } };
    }
    case 'example': return base('Exemplo falado: o plano base mantém a atenção na fala; uma ilustração genérica não acrescentaria informação.', [{ kind: 'statement', rejected: 'duplicaria a fala' }]);
    case 'cta': return base('CTA: a fala resolve; um card repetiria a frase.');
    default: return base('A fala se sustenta sozinha; trocar o visual aqui seria efeito sem motivo.');
  }
}

/**
 * Mapa de capítulos (vídeos de lista): UMA cena de apresentação quando a fala anuncia a contagem e um marcador
 * curto na entrada de cada capítulo — sempre o mesmo objeto, com o item atual aceso. Dá ao espectador a posição
 * e o que falta. Cenas do plano que colidem com um marcador cedem o lugar (encurtam ou começam depois).
 */
function chapterScenes(an, scenes) {
  const ch = an.chapters;
  if (!ch || ch.items.length < 3) return;
  const total = ch.items.length, noun = ch.noun ? cap(ch.noun) : 'Parte';
  const labels = ch.items.map(c => ({ n: c.n, label: c.title || `${noun} ${c.n}`, by: 'director' }));
  const mk = (start, end, content, why, extra = {}) => ({ id: null, blockId: null, blockType: 'chapter', importance: 0.95, text: '', by: 'director', decision: 'scene', kind: 'roadmap', why, alternatives: [{ kind: 'statement', rejected: 'um título solto não mostra a posição no todo' }], content, status: 'planned', cycles: 0, start: r3(start), end: r3(end), ...extra });
  const added = [];
  const first = ch.items[0];
  if (ch.announced && first.start - ch.announced.at >= 3) {
    const start = Math.max(0, ch.announced.at - 0.2), end = Math.min(first.start - 0.4, start + Math.max(4, Math.min(MAX_DURATION.roadmap, 1.6 + total * 0.45)));
    const stagger = Math.min(0.4, Math.max(0.12, (end - start - 2) / total));
    added.push(mk(start, end, { kind: 'roadmap', heading: `${ch.announced.count} ${ch.noun ? plural(ch.noun) : 'partes'}`, items: labels.map((l, i) => ({ ...l, at: start + 0.55 + i * stagger })), current: null }, `A fala anuncia ${ch.announced.count} itens: mostrar o mapa inteiro agora dá ao espectador o tamanho do vídeo e um motivo para esperar os próximos.`, { chapter: 0, text: ch.announced.text }));
  }
  ch.items.forEach((c, i) => {
    const room = (ch.items[i + 1]?.start ?? an.total) - c.start;
    const start = Math.max(0, c.start - 0.3), end = start + clamp(room * 0.25, 2.4, 3.4);
    added.push(mk(start, end, { kind: 'roadmap', eyebrow: `${noun} ${c.n} de ${Math.max(total, ch.announced?.count || 0)}`, items: labels.map(l => ({ ...l, at: start + 0.2 })), current: i + 1, focusAt: 0.6 }, `Entrada do capítulo ${c.n}: o mesmo mapa volta com este item aceso — o espectador vê onde está e quanto falta${c.inferred ? ' (posição inferida: confira a transcrição)' : ''}.`, { chapter: c.n, text: an.sentences.find(x => x.start >= c.start - 0.01)?.text || '' }));
  });
  // cenas existentes cedem o lugar ao marcador
  for (const m of added) for (const s of scenes.filter(x => x.decision === 'scene')) {
    if (s.end <= m.start || s.start >= m.end) continue;
    if (s.start < m.start - 1.5) s.end = r3(m.start);
    else s.start = r3(m.end);
    if (s.end - s.start < 2.2) Object.assign(s, { decision: 'base', status: 'base', droppedKind: s.kind, kind: null, why: 'Cedeu o lugar ao marcador de capítulo (sobraria menos de 2,2 s de cena).' });
  }
  scenes.push(...added);
  scenes.sort((x, y) => (x.start ?? an.blocks.find(b => b.id === x.blockId)?.start ?? 0) - (y.start ?? an.blocks.find(b => b.id === y.blockId)?.start ?? 0));
  scenes.forEach((s, i) => { s.id = `s${i + 1}`; });
}
const plural = w => /s$/.test(w) ? w : /[aeiou]$/.test(fold(w)) ? `${w}s` : /m$/.test(w) ? `${w.slice(0, -1)}ns` : /[rz]$/.test(w) ? `${w}es` : `${w}s`;

function plan(pid, { mode = 'dynamic', brief, assets = {}, art: artOpts = {}, reanalyze = true } = {}) {
  const an = reanalyze ? analyze(pid, { brief }) : readJson(files(pid).analysis) || analyze(pid, { brief });
  const M = MODES[mode] || MODES.dynamic;
  const art = artOpts.system || artOpts.overrides ? artDirection.set(pid, { system: artOpts.system, text: an.sentences.map(s => s.text).join(' '), overrides: artOpts.overrides }) : artDirection.ensure(pid, an.sentences.map(s => s.text).join(' '));
  const ctx = { media: mediaCatalog(pid, assets), flowScene: null };
  const tl = timelineEngine.getTimeline(pid);
  const v1 = tl.clips.filter(c => c.trackId === 'v1' && !c.disabled).sort((a, b) => a.start - b.start);
  const scenes = [];
  for (const [bi, b] of an.blocks.entries()) {
    const d = decide(b, an, ctx);
    const next = an.blocks[bi + 1];
    const sc = { id: `s${scenes.length + 1}`, blockId: b.id, blockType: b.type, importance: b.importance, text: b.text, by: 'director', ...d, status: d.decision === 'scene' ? 'planned' : 'base', cycles: 0 };
    if (d.decision === 'scene') {
      const lead = b.type === 'conclusion' ? 0.25 : 0.35;
      let start = Math.max(0, b.start - lead), end = Math.min(an.total + 0.6, b.end + 0.9, next ? next.start + 0.15 : Infinity);
      // a cena dura o trecho que ela explica: afirmação/dado ficam só enquanto a frase deles é dita
      if (d.src) { start = b.type === 'hook' ? 0 : Math.max(0, d.src.start - 0.35); end = Math.min(end, Math.max(d.src.end + 0.9, start + 3)); }
      end = Math.min(end, start + (MAX_DURATION[sc.kind] || 15));
      if (sc.kind === 'evidence' && d.content.media.fromBase) {
        // evidência sobre a própria gravação base: só dentro de UM clipe contínuo (sem atravessar cortes)
        const pieces = v1.map(c => ({ c, a: Math.max(start, c.start), z: Math.min(end, c.start + c.duration) })).filter(p => p.z - p.a > 0.5).sort((x, y) => (y.z - y.a) - (x.z - x.a));
        const p = pieces[0];
        if (!p) { Object.assign(sc, { decision: 'base', kind: null, status: 'base', why: 'Sem trecho contínuo da gravação base para a evidência.' }); scenes.push(sc); continue; }
        start = p.a; end = p.z;
        Object.assign(d.content.media, { mediaName: p.c.mediaName, start: r3(p.c.inPoint + (p.a - p.c.start) * (p.c.speed || 1)) });
      }
      sc.start = r3(start); sc.end = r3(end);
      if (sc.kind === 'flow' && !d.content.recap) ctx.flowScene = sc;
      if (d.content.recap) {
        // callback: etapas já conhecidas acendem em cascata logo no início; a conclusão entra com a fala
        d.content.items.forEach((it, i) => { it.at = start + 0.3 + i * 0.18; });
        d.content.conclusion.at = Math.max(start + 0.3 + d.content.items.length * 0.18 + 0.3, b.start);
      }
    }
    scenes.push(sc);
  }
  chapterScenes(an, scenes);
  // orçamento de cobertura e respiro mínimo de plano base entre cenas
  const total = an.total;
  const chosen = () => scenes.filter(s => s.decision === 'scene');
  // sobreposição → divide no meio; vão menor que 0,6 s → une (evita "piscar" o plano base)
  const ordered = () => chosen().sort((x, y) => x.start - y.start);
  for (const [i, b] of ordered().entries()) {
    const a = ordered()[i - 1]; if (!a) continue;
    const gap = b.start - a.end;
    if (gap < 0) { const mid = r3((a.end + b.start) / 2); a.end = mid; b.start = mid; }
    else if (gap < 0.6) { b.start = a.end; b.joinedWith = a.id; }
    else if (gap < M.minBase) (a.importance >= b.importance ? b : a).note = `Respiro de plano base curto (${r3(gap)} s) entre ${a.id} e ${b.id}`;
  }
  // orçamento: base de gravação de tela (UI pequena, menos expressiva que um apresentador) tolera mais cenas
  const budget = r3(M.coverage + (ctx.media.baseIsScreen ? 0.15 : 0));
  let coverage = chosen().reduce((n, s) => n + (s.end - s.start), 0) / total;
  const dropped = [];
  while (coverage > budget) {
    const cand = chosen().filter(s => !STRUCTURAL.has(s.blockType)).sort((a, b) => a.importance - b.importance)[0];
    if (!cand) break;
    Object.assign(cand, { decision: 'base', status: 'base', droppedKind: cand.kind, kind: null, why: `Orçamento de cobertura do modo ${mode} (${Math.round(budget * 100)}%): entre as cenas opcionais esta tinha a menor importância (${cand.importance}); a fala segue no plano base.` });
    dropped.push(cand.id);
    coverage = chosen().reduce((n, s) => n + (s.end - s.start), 0) / total;
  }
  // tempos relativos ao início de cada cena (também nas descartadas: o agente pode reativá-las)
  for (const s of scenes.filter(x => x.content)) {
    s.duration = r3(s.end - s.start);
    const rel = t => r3(clamp(t - s.start, 0.2, s.duration - 0.9));
    const c = s.content;
    if (c.items) c.items.forEach(it => { it.at = rel(it.at); });
    if (c.sides) for (const k of ['before', 'after']) { c.sides[k].at = rel(c.sides[k].at); c.sides[k].items.forEach(it => { it.at = rel(it.at); }); }
    if (c.conclusion?.text) c.conclusion.at = rel(c.conclusion.at ?? s.end - 1.6);
    if (c.kind === 'statement') { c.at = 0.25; const w = an.sentences.flatMap(x => x.words).find(x => x.start >= s.start && clean(x.text) === c.emphasis?.[0]); c.emphasisAt = w ? rel(w.start) : 0.9; }
    if (c.kind === 'evidence') { c.media.focus.forEach((f, i, a) => { f.at = rel(f.at); if (a[i + 1]) f.until = rel(a[i + 1].at); }); delete c.demoAt; }
    c.duration = s.duration;
  }
  const out = { version: 1, mode, createdAt: new Date().toISOString(), analysis: { subject: an.subject, objective: an.objective, structure: an.structure, transcriptHash: an.transcriptHash }, art: { system: art.system, hash: art.hash, reason: art.reason }, chapters: an.chapters ? { noun: an.chapters.noun, count: an.chapters.items.length, announced: an.chapters.announced?.count ?? null, note: 'Rótulos provisórios (tirados da fala): reescreva em 2–4 palavras com action=edit em qualquer cena roadmap; os rótulos se propagam para todas.' } : null, coverage: r3(coverage), coverageBudget: budget, dropped, scenes, log: [{ at: new Date().toISOString(), by: 'director', action: 'plan', mode }] };
  atomicWriteJsonSync(files(pid).plan, out);
  return out;
}

/* ------------------------------------------------------------------ edição pelo agente */
function get(pid) { const p = readJson(files(pid).plan); if (!p) fail('NO_EDITORIAL_PLAN', 'Gere o plano editorial primeiro'); return p; }
function save(pid, p) { atomicWriteJsonSync(files(pid).plan, p); return p; }

/** patch: { skip, kind, content (merge raso), start, end, why } — invalida o build da cena. */
function edit(pid, { sceneId, patch = {}, by = 'agent', reason } = {}) {
  const p = get(pid), s = p.scenes.find(x => x.id === sceneId);
  if (!s) fail('SCENE_NOT_FOUND', `Cena ${sceneId} não existe`);
  if (patch.skip === true) Object.assign(s, { decision: 'base', status: 'base', skippedBy: by, why: reason || s.why });
  if (patch.skip === false && s.content) { Object.assign(s, { decision: 'scene', status: 'planned', kind: s.kind || s.droppedKind || s.content.kind, why: reason ? `Reativada (${by}): ${reason}` : s.why }); delete s.skippedBy; }
  if (patch.kind) { if (!narrativeScenes.KINDS.includes(patch.kind)) fail('UNKNOWN_SCENE_KIND', patch.kind); s.kind = patch.kind; if (s.content) s.content.kind = patch.kind; }
  if (patch.content) s.content = { ...(s.content || {}), ...patch.content, kind: s.kind || patch.content.kind };
  // o mapa de capítulos é UM objeto: rótulos editados numa cena valem para todas (cada uma mantém seus tempos)
  if (s.kind === 'roadmap' && Array.isArray(patch.content?.items)) for (const o of p.scenes.filter(x => x !== s && x.content?.kind === 'roadmap')) {
    o.content.items = o.content.items.map((it, i) => ({ ...it, label: s.content.items[i]?.label ?? it.label, by }));
    if (o.status !== 'base') o.status = 'planned';
  }
  for (const k of ['start', 'end']) if (Number.isFinite(patch[k])) s[k] = r3(patch[k]);
  if (s.start != null && s.end != null) { s.duration = r3(s.end - s.start); if (s.content) s.content.duration = s.duration; }
  if (s.status !== 'base') s.status = 'planned';
  s.by = by; s.editedAt = new Date().toISOString();
  p.log.push({ at: s.editedAt, by, action: 'edit', sceneId, reason: reason || null, keys: Object.keys(patch) });
  return save(pid, p);
}

/* ------------------------------------------------------------------ construir, revisar e aplicar */
// FFmpeg do localizador (o instalado não está no PATH de quem compra) e fora da thread principal (~1 s por processo no Windows)
async function ffmpegRun(args) {
  const r = await require('../lib/off-thread-spawn').runTool(require('../../integrations/tool-locator').getToolCapabilities().ffmpeg?.path || 'ffmpeg', args);
  if (r.status !== 0) throw Object.assign(new Error(`FFmpeg falhou: ${String(r.stderr).trim().slice(-300)}`), { code: 'FFMPEG_FAILED' });
}
async function sceneFrames(pid, s, videoPath, report) {
  fs.mkdirSync(files(pid).frames, { recursive: true });
  const first = report.firstRevealAt ?? 0.4, exit = report.exitAt;
  const times = [...new Set([0, .2, .6, Math.min(1.2, exit - .1), Math.min(exit - 0.1, first + 0.7), (first + exit) / 2, Math.max(0.2, exit - 0.15)].map(r3))];
  const out = [];
  for (let i = 0; i < times.length; i += 4) {
    out.push(...await Promise.all(times.slice(i, i + 4).map(async (t, j) => {
      const f = path.join(files(pid).frames, `${s.id}-${i + j}.jpg`);
      await ffmpegRun(['-v', 'error', '-y', '-ss', String(t), '-i', videoPath, '-frames:v', '1', '-vf', 'format=yuv420p', '-q:v', '3', f]);
      return { t, file: f };
    })));
  }
  return out;
}

async function build(pid, { sceneIds, width } = {}) {
  const { creativeEngine } = require('../creative/creative-engine');
  const p = get(pid), art = artDirection.get(pid);
  if (!art) fail('NO_ART_DIRECTION', 'Defina a direção de arte do projeto');
  const out = [];
  for (const s of p.scenes.filter(x => x.decision === 'scene' && (!sceneIds || sceneIds.includes(x.id)))) {
    const t0 = Date.now();
    try {
      const content = { ...s.content, duration: s.duration };
      if (s.kind === 'evidence') {
        const m = content.media;
        const info = (await mediaService.listMedia(pid)).find(x => x.name === m.mediaName);
        if (!info) fail('EVIDENCE_MEDIA_MISSING', `Mídia ${m.mediaName} não está no projeto`);
        // só o trecho usado vira asset da composição (o arquivo bruto inteiro deixaria o render lento)
        const clipName = `evidence_${s.id}_${crypto.createHash('sha1').update(`${m.mediaName}@${m.start}@${s.duration}`).digest('hex').slice(0, 8)}.mp4`;
        if (!(await mediaService.listMedia(pid)).some(x => x.name === clipName)) {
          const tmp = path.join(files(pid).frames, clipName); fs.mkdirSync(files(pid).frames, { recursive: true });
          await ffmpegRun(['-v', 'error', '-y', '-ss', String(m.start || 0), '-i', mediaService.resolveMediaFile(pid, m.mediaName), '-t', String(s.duration + 0.5), '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'fast', '-g', '1', '-pix_fmt', 'yuv420p', tmp]);
          await mediaService.importLocalMedia(pid, tmp, { targetName: clipName });
        }
        content.media = { ...m, mediaName: clipName, start: 0, assetId: 'shot', aspect: info.width && info.height ? info.width / info.height : 16 / 10 };
      }
      const { input, report } = narrativeScenes.build(content, art, { name: `${s.id} · ${s.kind}`, rationale: s.why });
      input.compositionId = `ed-${s.id}`;
      let existing = null; try { existing = creativeEngine.get(pid, input.compositionId); } catch {}
      if (existing) input.expectedHash = existing.sourceHash;
      const created = existing && existing.sourceHash && JSON.stringify(existing.parameters) === JSON.stringify(input.parameters) ? { composition: existing } : await creativeEngine.create(pid, input);
      const r = await creativeEngine.render(pid, input.compositionId, width ? { width } : {});
      Object.assign(s, { status: 'rendered', compositionId: input.compositionId, sourceHash: created.composition.sourceHash, evidenceId: r.evidenceId, renderSeconds: r3((Date.now() - t0) / 1000), report, artHash: art.hash, frames: await sceneFrames(pid, s, r.videoPath, report) });
      delete s.error;
    } catch (e) { s.status = 'failed'; s.error = `${e.code || 'ERR'}: ${e.message}`.slice(0, 400); }
    out.push({ id: s.id, kind: s.kind, status: s.status, error: s.error, frames: s.frames?.map(f => f.file), report: s.report && { minTextPx: s.report.minTextPx, maxVisible: s.report.maxVisible, occupancy: s.report.occupancy, overflow: s.report.textOverflow.length } });
  }
  p.log.push({ at: new Date().toISOString(), by: 'director', action: 'build', scenes: out.map(o => `${o.id}:${o.status}`) });
  save(pid, p);
  return { scenes: out };
}

/** Aprovação visual por cena (quem inspecionou e o que viu). Usa a revisão do Creative Engine. */
function approve(pid, { sceneId, approved = true, notes, reviewer = 'agent' } = {}) {
  const { creativeEngine } = require('../creative/creative-engine');
  const p = get(pid), s = p.scenes.find(x => x.id === sceneId);
  if (!s || s.status !== 'rendered' && s.status !== 'approved' && s.status !== 'applied') fail('SCENE_NOT_RENDERED', `Cena ${sceneId} não renderizada`);
  if (!String(notes || '').trim()) fail('REVIEW_REQUIRED', 'Descreva o que foi visto nos quadros');
  creativeEngine.review(pid, s.compositionId, { approved, reviewer, notes, sourceHash: s.sourceHash, evidenceId: s.evidenceId });
  s.status = approved ? 'approved' : 'rejected'; s.visualReview = { approved, reviewer, notes: String(notes).slice(0, 1500), at: new Date().toISOString() };
  p.log.push({ at: s.visualReview.at, by: reviewer, action: approved ? 'approve' : 'reject', sceneId });
  return save(pid, p);
}

/** Momentos sonoros da cena: entrada, até 2 estados-chave e a conclusão (som pontual, não por elemento). */
function sceneSoundEvents(s) {
  const ev = [{ t: 0.06, kind: 'reveal', strength: 0.4, label: `${s.kind} entra` }];
  const c = s.content;
  if (s.kind === 'flow' && !c.recap) c.items.slice(1).filter((_, i, a) => i === a.length - 1).forEach(it => ev.push({ t: it.at, kind: 'card-in', strength: 0.3, label: it.label }));
  if (s.kind === 'comparison') ev.push({ t: c.sides.after.at, kind: 'slide', strength: 0.4, label: 'lado novo' });
  if (s.kind === 'roadmap') {
    if (c.current) ev.push({ t: c.focusAt ?? 0.6, kind: 'land', strength: 0.5, label: `capítulo ${c.current}` });
    else [0, Math.floor((c.items.length - 1) / 2), c.items.length - 1].filter((v, i, a) => a.indexOf(v) === i).forEach(i => ev.push({ t: c.items[i].at, kind: 'card-in', strength: 0.3, label: c.items[i].label }));
  }
  if (s.kind === 'data') ev.push({ t: (c.items[0]?.at ?? 0.5) + 1.1, kind: 'counter-end', strength: 0.5, label: 'valor' });
  if (c.conclusion?.text) ev.push({ t: c.conclusion.at, kind: 'land', strength: 0.45, label: 'conclusão' });
  return ev.filter(e => e.t < s.duration - 0.3).map(e => ({ ...e, t: r3(e.t) }));
}

async function apply(pid, { sceneIds, sound = true, client = 'editorial-director' } = {}) {
  const { creativeEngine } = require('../creative/creative-engine');
  const p = get(pid);
  let tl = timelineEngine.getTimeline(pid);
  const ops = [];
  if (!tl.tracks.some(t => t.id === 'sc1')) ops.push({ type: 'addTrack', id: 'sc1', trackType: 'overlay', role: 'scenes', name: 'Cenas', index: 0 }); // índice 0 = frente (acima das legendas)
  const targets = p.scenes.filter(s => (!sceneIds || sceneIds.includes(s.id)));
  // remove versões anteriores dessas cenas e cenas que viraram base
  for (const c of tl.clips.filter(c => c.scene?.sceneId && targets.some(s => s.id === c.scene.sceneId))) ops.push({ type: 'delete', clipId: c.id });
  if (ops.length) { timelineEngine.applyOperations(pid, ops, { client, summary: 'Preparar faixa de cenas' }); tl = timelineEngine.getTimeline(pid); }
  const applied = [], skipped = [];
  for (const s of targets) {
    if (s.decision !== 'scene') continue;
    if (s.status !== 'approved' && s.status !== 'applied') { skipped.push({ id: s.id, reason: `status ${s.status}: precisa de aprovação visual` }); continue; }
    const spec = creativeEngine.ready(pid, s.compositionId);
    const clipId = `scene-${s.id}`;
    timelineEngine.applyOperations(pid, [{ type: 'addClip', clipId, trackId: 'sc1', clipType: 'composition', compositionId: s.compositionId, mediaName: spec.renderedMediaName, label: `${s.id} · ${s.kind}`, start: s.start, duration: s.duration, inPoint: 0, notes: s.why.slice(0, 280), scene: { sceneId: s.id, kind: s.kind, artHash: s.artHash, events: sceneSoundEvents(s) } }], { client, tool: 'editorial_director', summary: `Cena ${s.id} (${s.kind})` });
    s.status = 'applied'; s.clipId = clipId; applied.push(s.id);
  }
  p.log.push({ at: new Date().toISOString(), by: 'director', action: 'apply', applied, skipped });
  save(pid, p);
  let soundResult = null;
  if (sound && applied.length) {
    const { soundDesignService } = require('../audio/sound-design-service');
    soundResult = await soundDesignService.design(pid, { mode: p.mode, music: 'keep' }, { client });
  }
  return { applied, skipped, sound: soundResult && { placed: soundResult.placements?.length ?? null, skipped: soundResult.skipped?.length ?? null, unavailable: soundResult.unavailable || [] } };
}

/* ------------------------------------------------------------------ corte natural */
/** Corte bruto: remove pausas longas e tomadas descartadas (falsos começos/retomadas recomendados). */
function roughCut(pid, mediaName, { pauseMin = 0.45, before = 0.12, after = 0.2, retakes = true, trackId = 'v1', client = 'editorial-director' } = {}) {
  const { speechEditingService } = require('../speech/speech-editing');
  const words = speechEditingService.words(pid, mediaName);
  if (!words.length) fail('NO_TRANSCRIPT', `Sem transcrição de ${mediaName}`);
  const cands = retakes ? speechEditingService.candidates(pid, mediaName).candidates.filter(c => (c.recommend === 'cut' || (['retake', 'false_start'].includes(c.type) && c.confidence !== 'low'))) : [];
  const removed = cands.map(c => ({ a: c.cut.start, b: c.cut.end, type: c.type, removes: String(c.removes || '').slice(0, 80) }));
  // falso começo: sentença curta que é o começo da sentença seguinte ("Depois, usa essa. Depois, usa essa transcrição…")
  const sents = sentencesFrom(words.filter(w => !removed.some(r => w.start >= r.a - 0.01 && w.end <= r.b + 0.01)));
  for (let i = 0; i + 1 < sents.length; i++) {
    const A = sents[i].words.map(w => clean(w.text)).filter(Boolean), B = sents[i + 1].words.map(w => clean(w.text)).filter(Boolean);
    if (A.length >= 2 && A.length <= 6 && B.length > A.length && sents[i + 1].start - sents[i].end < 3 && A.every((t, k) => t === B[k])) removed.push({ a: sents[i].start - 0.02, b: sents[i].end + 0.02, type: 'false_start', removes: sents[i].text, by: 'director' });
  }
  const kept = words.filter(w => !removed.some(r => w.start >= r.a - 0.01 && w.end <= r.b + 0.01));
  const phrases = []; let cur = null;
  for (const w of kept) {
    const cut = cur && removed.some(r => r.a >= cur.end - 0.01 && r.b <= w.start + 0.01);
    if (cur && (w.start - cur.end >= pauseMin || cut)) { phrases.push(cur); cur = null; }
    cur = cur ? { ...cur, end: w.end } : { start: w.start, end: w.end };
  }
  if (cur) phrases.push(cur);
  const ranges = phrases.map(ph => ({ a: Math.max(0, ph.start - before), b: ph.end + after }));
  for (let i = 1; i < ranges.length; i++) if (ranges[i].a < ranges[i - 1].b) ranges[i].a = ranges[i - 1].b;
  for (const r of ranges) for (const x of removed) { if (r.a < x.b && r.a > x.a) r.a = x.b; if (r.b > x.a && r.b < x.b) r.b = x.a; }
  const tl = timelineEngine.getTimeline(pid);
  const ops = tl.clips.filter(c => c.trackId === trackId && c.mediaName === mediaName).map(c => ({ type: 'delete', clipId: c.id }));
  let at = 0;
  ranges.filter(r => r.b - r.a > 0.15).forEach((r, i) => { ops.push({ type: 'addMedia', clipId: `cut${i + 1}`, mediaName, trackId, start: r3(at), inPoint: r3(r.a), duration: r3(r.b - r.a) }); at += r.b - r.a; });
  timelineEngine.applyOperations(pid, ops, { client, tool: 'editorial_director', summary: 'Corte natural (pausas e retomadas)' });
  const src = words[words.length - 1].end;
  return { pieces: ranges.length, sourceSeconds: r3(src + after), editedSeconds: r3(at), removedSeconds: r3(src + after - at), removedTakes: removed };
}

module.exports = { editorialDirector: { enumeration, analyze, plan, chapterScenes, get, edit, build, approve, apply, roughCut, files, decide, stepLabel, condense, keyClause, numbersIn, sentencesFrom, MODES } };
