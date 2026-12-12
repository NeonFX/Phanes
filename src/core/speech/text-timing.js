'use strict';
/**
 * Tempo de leitura do texto na tela (todas as composições e mundos criativos).
 *
 * O worker do sandbox registra, quadro a quadro, cada texto desenhado (canvas e DOM) com tamanho e
 * opacidade; aqui os intervalos de visibilidade viram uma checagem: um texto precisa ficar legível o
 * suficiente para ser lido (~200 palavras/min, mais um tempo para o olho encontrar o texto).
 *
 * Texto que repete a fala no mesmo instante (legenda cinética) precisa de menos tempo: o ouvido já
 * entregou a informação. Valores conservadores para vídeo vertical em celular.
 */
const r2 = v => Math.round(v * 100) / 100;
const COMBINING = new RegExp('[\\u0300-\\u036f]', 'g');
const norm = v => String(v || '').normalize('NFKD').replace(COMBINING, '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const NUM = { 0: ['zero'], 1: ['um', 'uma', 'one'], 2: ['dois', 'duas', 'two'], 3: ['tres', 'three'], 4: ['quatro', 'four'], 5: ['cinco', 'five'], 6: ['seis', 'six'], 7: ['sete', 'seven'], 8: ['oito', 'eight'], 9: ['nove', 'nine'], 10: ['dez', 'ten'], 100: ['cem', 'hundred'], 1000: ['mil', 'thousand'] };
const wordCount = t => norm(t).split(' ').filter(Boolean).length;

/** Tempo mínimo (s) para ler um texto de n palavras; spoken = repete a fala daquele instante. */
function readTime(text, { spoken = false } = {}) {
  const n = typeof text === 'number' ? text : wordCount(text);
  return spoken ? Math.min(2.5, Math.max(0.45, 0.25 + n / 5)) : Math.min(4.5, Math.max(0.8, 0.45 + n / 3.3));
}

/** Junta intervalos do mesmo texto separados por menos de gap (piscadas de animação, cortes entre composições). */
function mergeSpans(spans, gap = 0.12) {
  const by = new Map();
  for (const s of spans || []) { const k = s.text; if (!by.has(k)) by.set(k, []); by.get(k).push({ ...s }); }
  const out = [];
  for (const list of by.values()) {
    list.sort((a, b) => a.start - b.start);
    let cur = null;
    for (const s of list) { if (cur && s.start - cur.end <= gap) { cur.end = Math.max(cur.end, s.end); cur.px = Math.max(cur.px || 0, s.px || 0); } else { if (cur) out.push(cur); cur = s; } }
    if (cur) out.push(cur);
  }
  out.sort((a, b) => a.start - b.start);
  // texto que cresce/encolhe (máquina de escrever, apagar): "um" → "um o" → "um obby" é UM texto,
  // visível desde a primeira letra; fica com o texto mais longo da cadeia
  const done = new Set();
  for (let i = 0; i < out.length; i++) {
    const s = out[i]; if (done.has(s)) continue;
    let tail = s;
    for (let j = i + 1; j < out.length; j++) {
      const t = out[j]; if (done.has(t)) continue;
      if (t.start - tail.end > gap + 0.05) { if (t.start > tail.end + 1) break; continue; }
      if (t.start < tail.end - 0.12) continue;
      const a = tail.text, b = t.text;
      if (b.length !== a.length && (b.startsWith(a) || a.startsWith(b))) {
        done.add(t);
        if (b.length > s.text.length) s.text = b;
        s.end = Math.max(s.end, t.end); s.px = Math.max(s.px || 0, t.px || 0); s.typed = true;
        tail = t;
      }
    }
  }
  // número que corre (contador, porcentagem subindo): "11%" → "16%" → … → "91%" é UM texto, visível desde o
  // primeiro valor; fica com o valor final. Sem isso cada valor de 1 quadro saía como "texto rápido demais".
  // Mesmo texto fora os dígitos, um logo depois do outro (nunca ao mesmo tempo: dois contadores lado a lado
  // seguem cada um a sua cadeia).
  const shape = t => /\d/.test(t) ? t.replace(/\d+(?:[.,]\d+)*/g, '#') : null;
  for (let i = 0; i < out.length; i++) {
    const s = out[i]; if (done.has(s)) continue;
    const k = shape(s.text); if (!k) continue;
    let tail = s;
    for (let j = i + 1; j < out.length; j++) {
      const t = out[j]; if (done.has(t)) continue;
      if (t.start > tail.end + gap + 0.05) break;
      if (t.start < tail.end - 0.02 || shape(t.text) !== k) continue;
      done.add(t); s.text = t.text; s.end = Math.max(s.end, t.end); s.px = Math.max(s.px || 0, t.px || 0); s.counter = true;
      tail = t;
    }
  }
  // fragmentos de 1–2 quadros que são estágios de digitação de outro texto próximo ("lo" → "local") não são leitura
  const kept = out.filter(s => !done.has(s));
  return kept.filter(s => !(s.end - s.start < 0.08 && kept.some(o => o !== s && o.text.length > s.text.length && o.text.includes(s.text) && o.start <= s.end + 0.6 && o.end >= s.start - 0.6)));
}

/**
 * Analisa intervalos de texto em tempo de TIMELINE (composições adjacentes já costuradas).
 * Opções: words — palavras faladas [{ text|word, start, end }]; end — fim do vídeo (texto cortado pelo
 * fim é marcado); window — [de, até] para devolver só o que cruza um trecho.
 * Texto que repete a fala é julgado sozinho (legenda cinética acompanha a voz); texto não falado precisa
 * do próprio tempo de leitura + 0,15 s por outro texto não falado de tamanho parecido que surge junto (≤ 0,3 s), porque o
 * olho precisa achar o principal primeiro.
 */
function analyze(spans, { words = [], end = null, window = null } = {}) {
  const merged = mergeSpans(spans).filter(s => wordCount(s.text) > 0);
  const W = (words || []).map(w => ({ t: norm(w.text ?? w.word), start: +w.start, end: +w.end })).filter(w => w.t);
  const spokenNear = s => {
    const toks = norm(s.text).split(' ').filter(x => x.length > 1 || /\d/.test(x)); if (!toks.length) return false;
    const a = s.start - 0.6, b = s.end + 0.3;
    const near = new Set(W.filter(w => w.end >= a && w.start <= b).map(w => w.t));
    const said = t => near.has(t) || (NUM[t] || []).some(x => near.has(x)); // "1 SEMANA" ↔ "uma semana"
    return toks.filter(said).length >= Math.ceil(toks.length * 0.6);
  };
  for (const s of merged) s.spoken = spokenNear(s);
  const groups = [];
  for (const s of merged) { const g = groups.find(x => s.start >= x.start && s.start - x.start <= 0.3); if (g) g.items.push(s); else groups.push({ start: s.start, items: [s] }); }
  const items = [];
  for (const g of groups) {
    for (const s of g.items) {
      if (window && (s.end < window[0] || s.start > window[1])) continue;
      // só disputa o olho o texto de tamanho parecido: rótulo miúdo de desenho (horas num tabuleiro, eixo) que surge junto não conta
      const rivals = s.spoken ? 0 : g.items.filter(x => x !== s && !x.spoken && (!(s.px > 0 && x.px > 0) || x.px >= s.px * 0.6)).length;
      const need = s.spoken ? readTime(s.text, { spoken: true }) : Math.min(5, readTime(s.text) + Math.min(1, 0.15 * rivals));
      const visible = s.end - s.start;
      const cut = end !== null && s.end >= end - 0.05;
      items.push({ text: s.text, start: r2(s.start), end: r2(s.end), visible: r2(visible), required: r2(need), spoken: s.spoken, together: rivals + 1, counter: s.counter || undefined, cutByVideoEnd: cut || undefined, ok: visible + 0.1 >= need }); // 0,1 s de folga: a passada rápida (10 por segundo) e o render (30) medem o mesmo texto com até isso de diferença
    }
  }
  const tooFast = items.filter(i => !i.ok);
  return {
    checked: items.length, tooFast: tooFast.length, items: tooFast.slice(0, 40),
    rule: 'Texto não falado: ≥ 0,45 s + palavras/3,3 s (mín. 0,8 s) + 0,15 s por outro texto de tamanho parecido (≥ 60% do corpo) que surge junto. Texto que repete a fala: ≥ 0,25 s + palavras/5 s (mín. 0,45 s). Medido no render real, com as composições vizinhas costuradas.',
    issues: tooFast.slice(0, 40).map(i => ({
      severity: i.visible < i.required * 0.6 ? 'warning' : 'info', code: 'TEXT_TOO_FAST', category: 'legibility', timeRange: [i.start, i.end],
      message: `"${i.text.slice(0, 50)}" fica ${i.visible}s legível; precisa de ~${i.required}s${i.spoken ? ' (repete a fala)' : ''}${i.cutByVideoEnd ? ' — cortado pelo fim do vídeo' : ''}. Segure o texto (kit: hold/readTime) ou reduza as palavras.`
    }))
  };
}

module.exports = { analyze, readTime, mergeSpans, wordCount };
