'use strict';
/**
 * Intenção editorial (Front A): o plano registra O QUE um trecho precisa fazer pelo espectador —
 * revelar aos poucos, comparar, criar tensão, mostrar evidência, relacionar no espaço, retomar algo —
 * e não QUAL componente usar. O tratamento (ficar no rosto, punch-in, captura real, mundo autoral,
 * silêncio...) continua decisão livre do agente, registrada à parte com justificativa.
 *
 * Não existe tabela intenção → template. Cada intenção conhecida só traz OBRIGAÇÕES verificáveis
 * (ex.: "mostrar evidência" exige material real importado; "retomar" exige um beat anterior;
 * "criar tensão" exige um beat de resolução). Intenções fora do vocabulário são aceitas como estão.
 *
 * Também mede a linguagem visual da timeline (unidades visuais, assinaturas, repetição) para
 * separar monotonia de repetição declarada (motivo, série, callback). São medições e sinais
 * heurísticos com limiares declarados, nunca nota estética.
 */
const { timelineEngine } = require('../timeline/timeline-engine');
const { fail } = require('../creative/creative-engine');

const r3 = v => Math.round(v * 1000) / 1000;
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%$]+/g, ' ').trim();
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const cv = a => { if (a.length < 2) return null; const m = a.reduce((x, y) => x + y, 0) / a.length; if (m <= 0) return null; return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length) / m; };

/** Vocabulário ABERTO. Cada entrada descreve a intenção e o que ela obriga — nunca um visual. */
const INTENTS = {
  'reveal-progressively': { means: 'a informação entra na velocidade em que é dita', needs: { cues: 'citações da fala que marcam cada entrada' } },
  'compare': { means: 'pôr dois ou mais estados lado a lado para o espectador ver a diferença', needs: { sides: '≥2 lados (rótulo + citação ou fonte)' } },
  'build-tension': { means: 'segurar uma resposta para que o espectador queira ouvi-la', needs: { payoff: 'id do beat que resolve' } },
  'release': { means: 'resolver uma tensão criada antes', needs: {} },
  'show-evidence': { means: 'provar com material real (captura, documento, gravação)', needs: { evidence: '{ mediaName, start?, end?, what }' } },
  'spatial-relation': { means: 'mostrar como as partes se posicionam/conectam umas às outras', needs: { elements: '≥2 elementos relacionados' } },
  'explain-process': { means: 'uma sequência em que cada passo depende do anterior', needs: { steps: '≥2 passos (citações)' } },
  'enumerate': { means: 'itens paralelos, sem dependência', needs: { items: '≥2 itens' } },
  'quantify': { means: 'dar proporção a um número', needs: { value: 'o número como foi dito ou documentado' } },
  'emphasize': { means: 'dar peso a uma palavra/ideia no instante em que é dita', needs: { what: 'citação' } },
  'callback': { means: 'retomar algo mostrado antes, reconhecível', needs: { refersTo: 'id de um beat anterior' } },
  'motif': { means: 'repetição intencional de uma forma visual ao longo do vídeo', needs: { motif: 'nome do motivo' } },
  'metaphor': { means: 'explicar por uma imagem de outro domínio', needs: { vehicle: 'o que representa o quê' } },
  'establish': { means: 'situar: quem, onde, sobre o quê', needs: {} },
  'hold-on-speaker': { means: 'a fala se sustenta; a imagem não deve competir', needs: {} },
  'breathe': { means: 'respiro: deixar a ideia assentar', needs: {} },
  'transition': { means: 'mudar de assunto/seção de forma perceptível', needs: {} }
};
const REPEAT_INTENTS = new Set(['callback', 'motif']);

function words(pid) { const tl = timelineEngine.getTimeline(pid); tl.projectId = pid; return require('../review/review-evidence').reviewEvidence.editedWords(tl).sort((a, b) => a.start - b.start); }
function locate(ws, quote, after = -Infinity, before = Infinity) {
  const needle = fold(quote).split(' ').filter(Boolean); if (!needle.length) return null;
  for (let i = 0; i + needle.length <= ws.length; i++) {
    if (ws[i].start < after - 1e-3 || ws[i].start > before) continue;
    if (needle.every((n, k) => fold(ws[i + k].text) === n)) return ws[i].start;
  }
  return null;
}
const quoteOf = v => typeof v === 'string' ? v : v && typeof v === 'object' ? (v.quote || v.cue || v.label || v.text || '') : '';

/** Normaliza `intents` de um beat: string → {kind}; mantém campos livres; limita tamanho. */
function normalizeIntents(raw) {
  if (raw === undefined) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 8) fail('INVALID_INTENTS', 'Até 8 intenções por beat');
  return list.map(x => {
    const it = typeof x === 'string' ? { kind: x } : x && typeof x === 'object' ? { ...x } : null;
    if (!it || !String(it.kind || '').trim()) fail('INVALID_INTENTS', 'Cada intenção precisa de kind (vocabulário aberto; conhecidas: ' + Object.keys(INTENTS).join(', ') + ')');
    it.kind = String(it.kind).trim().toLowerCase().replace(/\s+/g, '-').slice(0, 60);
    return it;
  });
}

/**
 * Obrigações das intenções de um beat. Só verifica o que é verificável com o material do projeto:
 * citações na fala editada, beats referenciados, mídia real importada, números ditos.
 */
function checkBeat(beat, plan, ctx) {
  const out = [], add = (code, kind, severity, detail) => out.push({ code, kind, severity, beatId: beat.id, detail });
  const ws = ctx.words, w0 = beat.start - 1.5, w1 = beat.end + 1.5;
  for (const it of beat.intents || []) {
    const def = INTENTS[it.kind];
    if (!def) continue; // vocabulário livre: nada a verificar
    for (const [field, what] of Object.entries(def.needs)) {
      const v = it[field];
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
      if (empty) { add('INTENT_INCOMPLETE', 'structural', 'warning', `"${it.kind}" sem ${field} (${what}).`); continue; }
    }
    const cuesOf = f => (Array.isArray(it[f]) ? it[f] : []).map(quoteOf).filter(Boolean);
    if (it.kind === 'reveal-progressively' || it.kind === 'explain-process' || it.kind === 'enumerate') {
      const field = it.kind === 'reveal-progressively' ? 'cues' : it.kind === 'explain-process' ? 'steps' : 'items';
      const qs = cuesOf(field);
      if (it.kind === 'explain-process' && Array.isArray(it.steps) && it.steps.length < 2) add('INTENT_INCOMPLETE', 'structural', 'warning', 'Processo com menos de 2 passos.');
      let last = -Infinity;
      for (const q of qs) {
        const t = locate(ws, q, w0, w1);
        if (t === null) { if (it.kind === 'reveal-progressively' || (it[field] || []).some(x => typeof x === 'object' && x.quote === q)) add('CUE_NOT_IN_SPEECH', 'technical', 'warning', `"${q}" não aparece na fala editada dentro do beat (${beat.start.toFixed(1)}–${beat.end.toFixed(1)} s ±1,5 s).`); continue; }
        if (t < last - .05) add('CUES_OUT_OF_ORDER', 'technical', 'info', `"${q}" é dito antes da entrada anterior: a ordem de revelação não segue a fala.`);
        last = t;
      }
    }
    if (it.kind === 'compare' && Array.isArray(it.sides) && it.sides.length < 2) add('INTENT_INCOMPLETE', 'structural', 'warning', 'Comparação precisa de pelo menos dois lados.');
    if (it.kind === 'spatial-relation' && Array.isArray(it.elements) && it.elements.length < 2) add('INTENT_INCOMPLETE', 'structural', 'warning', 'Relação espacial precisa de pelo menos dois elementos.');
    if (it.kind === 'callback' && it.refersTo) {
      const ref = plan.beats.find(b => b.id === it.refersTo);
      if (!ref) add('CALLBACK_TARGET_MISSING', 'structural', 'warning', `callback para "${it.refersTo}", que não existe no plano.`);
      else if (ref.start >= beat.start) add('CALLBACK_NOT_EARLIER', 'structural', 'warning', `callback para "${it.refersTo}", que não vem antes deste beat.`);
    }
    if (it.kind === 'build-tension' && it.payoff) {
      const ref = plan.beats.find(b => b.id === it.payoff);
      if (!ref) add('TENSION_WITHOUT_PAYOFF', 'structural', 'warning', `A resolução "${it.payoff}" não existe no plano.`);
      else if (ref.start < beat.start) add('TENSION_WITHOUT_PAYOFF', 'structural', 'warning', `A resolução "${it.payoff}" vem antes da tensão.`);
    }
    if (it.kind === 'show-evidence' && it.evidence) {
      const name = typeof it.evidence === 'string' ? it.evidence : it.evidence.mediaName;
      if (!name) add('EVIDENCE_NOT_REAL', 'structural', 'error', 'Evidência sem mediaName: declare a mídia real ou registre need-asset em vez de simular.');
      else if (!ctx.has(name)) add('EVIDENCE_NOT_REAL', 'technical', 'error', `"${name}" não está importada no projeto.`);
      else if (/^comp-|^w-/.test(name) || ctx.generated.has(name)) add('EVIDENCE_NOT_REAL', 'technical', 'error', `"${name}" é material gerado/composto, não evidência real.`);
    }
    if (it.kind === 'quantify' && it.value !== undefined && it.value !== null && it.value !== '') {
      const digits = String(it.value).replace(/[^\d]/g, '');
      const spoken = digits && ws.some(w => w.start >= w0 && w.start <= w1 && String(w.text).replace(/[^\d]/g, '') && digits.includes(String(w.text).replace(/[^\d]/g, '')));
      const documented = Boolean(it.source && ctx.has(it.source.mediaName || it.source));
      if (!spoken && !documented) add('NUMBER_NOT_SPOKEN', 'technical', 'error', `O valor ${it.value} não é dito no trecho nem tem fonte documentada (source.mediaName). Não exiba número inventado.`);
    }
  }
  return out;
}

/** Contexto das verificações (fala editada, mídia importada, mídia gerada). Síncrono. */
function intentContext(pid) {
  const ms = require('../media/media-service').mediaService, known = new Map();
  const has = name => { if (!known.has(name)) { let ok = false; try { ms.resolveMediaFile(pid, name); ok = true; } catch {} known.set(name, ok); } return known.get(name); };
  const generated = new Set();
  try { const h = require('../creative/creative-assets').creativeAssets.load(pid); for (const a of h.assets || h.items || []) if (a.mediaName && /generat|synthetic|\bai\b|tts/i.test(String(a.origin || a.kind || ''))) generated.add(a.mediaName); } catch {}
  return { words: words(pid), has, generated };
}

/** Problemas de tratamento que são escolha de template disfarçada (mesma intenção → mesmo visual sempre). */
function mappingLocks(beats) {
  const byIntent = new Map();
  for (const b of beats) for (const it of b.intents || []) {
    if (REPEAT_INTENTS.has(it.kind) || ['hold-on-speaker', 'breathe'].includes(it.kind)) continue;
    const k = fold(b.treatment?.kind || ''); if (!k) continue;
    const m = byIntent.get(it.kind) || new Map(); m.set(k, (m.get(k) || 0) + 1); byIntent.set(it.kind, m);
  }
  const out = [];
  for (const [intent, m] of byIntent) { const n = [...m.values()].reduce((a, b) => a + b, 0); if (n >= 3 && m.size === 1) out.push({ code: 'INTENT_TREATMENT_LOCK', kind: 'heuristic', severity: 'info', detail: `Toda intenção "${intent}" (${n}×) virou o mesmo tratamento "${[...m.keys()][0]}". Se não é um motivo declarado, é um mapeamento fixo: reconsidere caso a caso.` }); }
  return out;
}

/**
 * Sugestões de intenção a partir da estrutura argumentativa da fala (editorial_director analyze).
 * Devolve intenções com âncoras de citação e SEM tratamento: escolher como mostrar é do agente.
 */
function suggest(pid, input = {}) {
  const ed = require('./editorial-director').editorialDirector;
  const a = ed.analyze(pid, { brief: input.brief || {} });
  const sents = a.sentences, by = i => sents[i];
  const short = (t, n = 6) => String(t).split(/\s+/).slice(0, n).join(' ').replace(/[,.;:!?…]+$/, '');
  const lead = s => short(s.text, 4);
  const tail = s => String(s.text).split(/\s+/).slice(-3).join(' ').replace(/[,.;:!?…"]+$/g, '');
  const out = [];
  const firstOf = type => a.blocks.find(b => b.type === type);
  for (const b of a.blocks) {
    const ss = b.sentences.map(by), first = ss[0], last = ss[ss.length - 1];
    const base = { id: `i-${b.id}`, startQuote: lead(first), endQuote: tail(last), start: b.start, end: b.end, importance: b.importance, speech: b.text.slice(0, 400), treatment: null, status: 'idea' };
    const why = [];
    let intents = [];
    switch (b.type) {
      case 'hook': intents = [{ kind: 'establish' }, { kind: 'emphasize', what: short(first.text, 5) }]; why.push('abertura: situar e dar peso à tese'); break;
      case 'process': { const steps = ss.filter(s => s.role === 'step'); intents = [{ kind: 'explain-process', steps: steps.map(s => ({ quote: lead(s) })) }, { kind: 'reveal-progressively', cues: steps.map(lead) }]; why.push(`${steps.length} etapas marcadas na fala`); break; }
      case 'comparison': { const bef = ss.find(s => s.role === 'before') || first, aft = ss.find(s => s.role === 'after' && s !== bef) || ss.find(s => s.role === 'contrast' && s !== bef && s.start > bef.start) || last; /* o lado novo é o estado depois, não a frase que anuncia o contraste */ intents = [{ kind: 'compare', sides: [{ label: 'antes', quote: lead(bef) }, { label: 'depois', quote: lead(aft) }] }]; why.push('contraste explícito'); break; }
      case 'data': { const n = ss.flatMap(s => s.numbers || [])[0]; intents = [{ kind: 'quantify', value: n ? (n.of ? `${n.value}/${n.of}` : String(n.value)) : undefined }]; why.push('número dito'); break; }
      case 'evidence': intents = [{ kind: 'show-evidence', evidence: input.evidenceMedia ? { mediaName: input.evidenceMedia } : null }]; why.push('a fala aponta para algo visível: exige material real (ou need-asset)'); break;
      case 'list': { const en = ss.find(s => s.role === 'enumeration'); const items = en ? (ed.enumeration(en.text) || []).map(x => short(x, 4)) : []; intents = [{ kind: 'enumerate', items }, { kind: 'reveal-progressively', cues: items }]; why.push(`${items.length} itens paralelos`); break; }
      case 'conclusion': { const ref = firstOf('process') || firstOf('comparison'); intents = ref ? [{ kind: 'callback', refersTo: `i-${ref.id}` }] : [{ kind: 'emphasize', what: short(first.text, 5) }]; why.push(ref ? `fecha retomando ${ref.type}` : 'fechamento'); break; }
      case 'cta': intents = [{ kind: 'hold-on-speaker' }]; why.push('chamada direta: a pessoa fala com o espectador'); break;
      case 'example': intents = [{ kind: 'hold-on-speaker' }]; why.push('exemplo narrado; só ilustrar se houver material'); break;
      default: intents = [{ kind: 'hold-on-speaker' }]; why.push('explicação corrente: a fala se sustenta');
    }
    out.push({ ...base, intents, rationale: why.join('; '), detectedAs: b.type });
  }
  return { analysis: { subject: a.subject, objective: a.objective, structure: a.structure, transcriptHash: a.transcriptHash }, suggestions: out,
    note: 'Sugestões de INTENÇÃO, sem tratamento. A detecção é por regras PT/EN (papéis de frase); revise antes de usar. Para gravar: creative_direction beat com os itens desejados (ou intents-suggest save=true para gravá-los como ideia).' };
}

/* -------------------------------------------------------------- linguagem visual */

/** Unidades visuais: intervalos com o mesmo conjunto de clipes visuais visíveis, amostrado a cada 0,1 s. */
function visualUnits(tl, start, end) {
  const tracks = new Map(tl.tracks.map(t => [t.id, t]));
  // legendas não mudam a linguagem visual; o resto (base, B-roll, composições, gráficos, texto) muda
  const visual = tl.clips.filter(c => { const t = tracks.get(c.trackId); return t && !t.hidden && !['audio', 'caption'].includes(t.type) && c.start < end && c.start + c.duration > start; });
  const step = .1, units = []; let cur = null;
  const sig = ids => ids.sort().join('|');
  for (let t = start; t < end - 1e-6; t += step) {
    const on = visual.filter(c => t >= c.start - 1e-6 && t < c.start + c.duration - 1e-6);
    const k = sig(on.map(c => c.id));
    if (cur && cur.key === k) { cur.end = r3(t + step); continue; }
    if (cur) units.push(cur);
    cur = { key: k, start: r3(t), end: r3(t + step), clips: on };
  }
  if (cur) units.push(cur);
  return units.filter(u => u.end - u.start >= .2);
}
function unitSignature(u, tl, compInfo) {
  const top = [...u.clips].sort((a, b) => trackOrder(tl, a.trackId) - trackOrder(tl, b.trackId))[0];
  const base = u.clips.find(c => c.trackId === 'v1') || null;
  const scale = base ? Number(base.transform?.scale ?? 1) : 1;
  const hasMove = Boolean(base && ['scale', 'x', 'y'].some(k => (base.keyframes?.[k] || []).length > 1));
  if (!top) return { family: 'empty', detail: 'vazio' };
  if (top.compositionId) { const ci = compInfo(top.compositionId); return { family: ci.world ? `world:${ci.world}` : `comp:${ci.component || top.compositionId}`, source: 'composition', compositionId: top.compositionId, world: ci.world || null }; }
  if (top.type === 'graphic') return { family: `graphic:${top.graphic?.type || top.componentId || 'grafico'}`, source: 'graphic' };
  if (top.type === 'text') return { family: 'text-overlay', source: 'text', base: base ? 'presenter' : null };
  if (top.mediaKind === 'image') return { family: 'still', source: 'image', mediaName: top.mediaName };
  const framing = scale > 1.04 ? (scale > 1.25 ? 'punch-in-tight' : 'punch-in') : 'wide';
  return { family: `${top.trackId === 'v1' ? 'base' : 'broll'}:${framing}${hasMove ? '+move' : ''}`, source: top.trackId === 'v1' ? 'base' : 'broll', mediaName: top.mediaName };
}
function trackOrder(tl, id) { const i = tl.tracks.findIndex(t => t.id === id); return i < 0 ? 999 : i; }

/**
 * Relatório de linguagem visual: distribuição de duração das unidades, famílias de tratamento,
 * sequências repetidas, ritmo de inserts e repetições declaradas como intencionais no plano.
 */
const RUN_BREAK_BASE = 6;
function language(pid, input = {}, plan) {
  const tl = timelineEngine.getTimeline(pid);
  const start = Number(input.start ?? 0), end = Math.min(tl.duration, Number(input.end ?? tl.duration));
  const ce = require('../creative/creative-engine').creativeEngine;
  const cache = new Map();
  const compInfo = id => { if (!cache.has(id)) { let s = null; try { s = ce.get(pid, id); } catch {} cache.set(id, { world: s?.world?.id || null, component: s?.library?.componentId || s?.componentId || null }); } return cache.get(id); };
  const units = visualUnits(tl, start, end).map(u => ({ start: u.start, end: u.end, seconds: r3(u.end - u.start), ...unitSignature(u, tl, compInfo) }));
  // contexto de intenção: unidades que caem em beats com callback/motif são repetição declarada
  const beats = (plan?.beats || []).filter(b => b.status !== 'dropped');
  const declared = u => beats.some(b => b.start < u.end && b.end > u.start && ((b.intents || []).some(i => REPEAT_INTENTS.has(i.kind)) || b.repeatIntent || (b.persists || []).length));
  const flags = [], intentional = [];
  // sequências de unidades da mesma família (excluindo o plano base: ficar no apresentador é escolha válida)
  let run = [];
  const flush = () => {
    if (run.length >= 3 && !/^base:wide/.test(run[0].family)) {
      const decl = run.filter(declared).length;
      const entry = { family: run[0].family, count: run.length, start: run[0].start, end: run[run.length - 1].end };
      if (decl >= run.length - 1) intentional.push({ ...entry, why: 'beats com callback/motif/persistência declarados' });
      else flags.push({ code: 'MONOTONOUS_RUN', kind: 'heuristic', severity: 'warning', t: entry.start, detail: `${entry.count} unidades seguidas da mesma família "${entry.family}" (${entry.start.toFixed(1)}–${entry.end.toFixed(1)} s) sem repetição declarada (callback/motif). Intencional? Declare; se não, varie.` });
    }
    run = [];
  };
  // ignora unidades-base CURTAS entre inserts da mesma família (alternância A-base-A-base conta como série);
  // um trecho longo de base (> RUN_BREAK_BASE s) quebra a série: aí são blocos distintos, não um padrão
  const inserts = units.filter(u => u.source !== 'base');
  for (const u of inserts) { const prev = run[run.length - 1]; if (prev && (prev.family !== u.family || u.start - prev.end > RUN_BREAK_BASE)) flush(); run.push(u); }
  flush();
  // mesma composição reaproveitada várias vezes
  const byComp = {}; for (const u of units) if (u.compositionId) (byComp[u.compositionId] ||= []).push(u);
  for (const [id, us] of Object.entries(byComp)) {
    const segs = us.filter((u, i) => i === 0 || u.start - us[i - 1].end > .3);
    if (segs.length >= 3 && !segs.slice(1).every(declared)) flags.push({ code: 'COMPOSITION_REUSED', kind: 'heuristic', severity: 'info', t: segs[0].start, detail: `${id} aparece ${segs.length}× (${segs.map(s => s.start.toFixed(1)).join(', ')} s). Retomada intencional? Declare callback; senão é repetição.` });
  }
  // ritmo de inserts: intervalos quase constantes = "efeito a cada N s"
  const onsets = inserts.filter((u, i) => i === 0 || u.start - inserts[i - 1].end > .3 || u.family !== inserts[i - 1].family).map(u => u.start);
  const gaps = onsets.slice(1).map((t, i) => t - onsets[i]);
  const gapCv = cv(gaps);
  if (gaps.length >= 4 && gapCv !== null && gapCv < .15) flags.push({ code: 'FORMULAIC_RHYTHM', kind: 'heuristic', severity: 'warning', t: onsets[0], detail: `${onsets.length} inserts a cada ~${median(gaps).toFixed(1)} s (variação ${(gapCv * 100).toFixed(0)}%). Ritmo de fórmula, não de conteúdo: o insert deve entrar quando a fala pede.` });
  const durs = units.map(u => u.seconds), durCv = cv(durs);
  if (durs.length >= 6 && durCv !== null && durCv < .18) flags.push({ code: 'UNIFORM_SHOT_LENGTH', kind: 'heuristic', severity: 'info', detail: `${durs.length} unidades com duração quase igual (mediana ${median(durs).toFixed(1)} s, variação ${(durCv * 100).toFixed(0)}%).` });
  // trecho longo sem nenhuma mudança visual (medida pela timeline, não pelo render)
  for (const u of units) if (u.seconds >= 25 && u.source === 'base' && !declared(u)) flags.push({ code: 'LONG_STATIC_UNIT', kind: 'heuristic', severity: 'info', t: u.start, detail: `${u.seconds.toFixed(0)} s no mesmo plano sem corte/punch-in. Respiro intencional ou falta de variação?` });
  flags.push(...mappingLocks(beats));
  const fam = {}; for (const u of units) fam[u.family] = r3((fam[u.family] || 0) + u.seconds);
  const total = Math.max(1e-6, end - start);
  const shares = Object.values(fam).map(s => s / total);
  const entropy = shares.reduce((h, p) => h - (p > 0 ? p * Math.log2(p) : 0), 0);
  return {
    range: { start, end }, units: units.length, unitList: input.verbose ? units : units.slice(0, 200),
    shotLength: { median: r3(median(durs)), p10: r3(pct(durs, .1)), p90: r3(pct(durs, .9)) },
    secondsByFamily: fam, families: Object.keys(fam).length, familyEntropyBits: r3(entropy),
    insertRhythm: { inserts: onsets.length, medianGap: r3(median(gaps)), gapVariation: gapCv === null ? null : r3(gapCv) },
    intentionalRepetition: intentional, flags,
    note: 'Medição sobre a timeline (o que está visível a cada 0,1 s), não sobre o render. Ficar no apresentador não conta como monotonia. Repetição dentro de beats com callback/motif é tratada como intencional. Nenhuma nota estética.'
  };
}

module.exports = { INTENTS, normalizeIntents, checkBeat, intentContext, suggest, language, visualUnits, mappingLocks };
