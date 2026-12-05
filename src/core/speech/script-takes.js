'use strict';
/**
 * Corte pelo roteiro: casa a gravação (transcrição com tempo por palavra) com o texto do roteiro.
 * Para cada fala do roteiro acha TODAS as tomadas gravadas, escolhe uma (a última boa, como quem regrava até acertar),
 * diz o que ainda não foi gravado e o que foi dito fora do roteiro, e devolve os trechos na ordem do roteiro.
 *
 * O casamento é busca aproximada (Sellers): a fala é o padrão, a transcrição é o texto; tolera palavra trocada,
 * engolida ou a mais ("tipo", "né"). Nada aqui depende de modelo: a entrada são palavras com início/fim.
 */
const { fold, token } = require('./speech-editing');
const markup = require('../../engine/script-markup');

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
/** Palavras que a fala ganha de graça sem deixar de ser a mesma frase. */
const FILLERS = new Set(['e', 'eh', 'ee', 'ah', 'ahn', 'hum', 'hm', 'uh', 'um', 'tipo', 'ne', 'assim', 'entao', 'bom', 'bem', 'ai', 'like', 'so', 'well', 'uhm']);
const HEADING = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/;
const DEFAULTS = { minScore: 0.6, completeScore: 0.82, prefer: 'last', maxOffScript: 40 };

const NUMBERS = {
  pt: { ones: ['zero', 'um', 'dois', 'tres', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'],
    tens: ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'],
    hundreds: ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'], percent: ['por', 'cento'] },
  en: { ones: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'],
    tens: ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'], percent: ['percent'] }
};
/** 0–9999 por extenso, em tokens ("65" → sessenta e cinco). O reconhecimento escreve algarismos; o roteiro, palavras (ou o contrário). */
function numberTokens(n, lang = 'pt') {
  const L = NUMBERS[lang] || NUMBERS.pt;
  if (n < 20) return [L.ones[n]];
  if (lang === 'en') {
    if (n < 100) return [L.tens[Math.floor(n / 10)], ...(n % 10 ? [L.ones[n % 10]] : [])];
    if (n < 1000) return [L.ones[Math.floor(n / 100)], 'hundred', ...(n % 100 ? numberTokens(n % 100, lang) : [])];
    return [...numberTokens(Math.floor(n / 1000), lang), 'thousand', ...(n % 1000 ? numberTokens(n % 1000, lang) : [])];
  }
  if (n < 100) return [L.tens[Math.floor(n / 10)], ...(n % 10 ? ['e', L.ones[n % 10]] : [])];
  if (n === 100) return ['cem'];
  if (n < 1000) return [L.hundreds[Math.floor(n / 100)], ...(n % 100 ? ['e', ...numberTokens(n % 100, lang)] : [])];
  const k = Math.floor(n / 1000), rest = n % 1000;
  return [...(k === 1 ? [] : numberTokens(k, lang)), 'mil', ...(rest ? [...(rest < 100 || rest % 100 === 0 ? ['e'] : []), ...numberTokens(rest, lang)] : [])];
}
/** Um token cru → um ou mais tokens comparáveis (número vira palavras). */
function expand(tk, lang) {
  const m = /^(\d{1,4})(%?)$/.exec(tk);
  if (!m) return [tk];
  return [...numberTokens(Number(m[1]), lang), ...(m[2] ? (NUMBERS[lang] || NUMBERS.pt).percent : [])];
}
/** Texto → tokens comparáveis (minúsculas, sem acento nem pontuação, números por extenso). */
const tokens = (text, lang = 'pt') => String(text || '').split(/\s+/).map(token).filter(Boolean).flatMap(t => expand(t, lang));
const PT_WORDS = new Set(['de', 'que', 'para', 'voce', 'nao', 'com', 'uma', 'um', 'e', 'o', 'a', 'os', 'as', 'em', 'do', 'da', 'se', 'eu', 'por', 'mais']);
const EN_WORDS = new Set(['the', 'and', 'you', 'to', 'of', 'is', 'in', 'it', 'that', 'for', 'this', 'with', 'are', 'on', 'i', 'we', 'your', 'be']);
/** Idioma do roteiro (pt ou en), só para escrever números por extenso do jeito certo. */
function languageOf(body) {
  let pt = 0, en = 0;
  for (const t of String(body || '').split(/\s+/).map(token)) { if (PT_WORDS.has(t)) pt++; if (EN_WORDS.has(t)) en++; }
  return en > pt ? 'en' : 'pt';
}

/**
 * Falas do roteiro, na ordem: uma por frase, sem os títulos de seção (# …) e sem as marcações [não faladas].
 * Frases curtas demais para serem achadas sozinhas (menos de 3 palavras) juntam-se à vizinha do mesmo parágrafo.
 */
function scriptLines(body, lang = languageOf(body)) {
  const lines = [];
  let section = null;
  for (const raw of String(body || '').split(/\r?\n/)) {
    const head = HEADING.exec(raw);
    if (head) { section = head[1].trim(); continue; }
    const spoken = String(markup.spokenLine(raw) ?? '').replace(/\s+/g, ' ').trim(); // sem marcações, links nem formatação
    if (!spoken) continue;
    const parts = spoken.split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);
    const merged = [];
    for (const part of parts) {
      const last = merged[merged.length - 1];
      if (last && (tokens(last, lang).length < 3 || tokens(part, lang).length < 3)) merged[merged.length - 1] = `${last} ${part}`;
      else merged.push(part);
    }
    for (const text of merged) {
      const tk = tokens(text, lang);
      if (tk.length) lines.push({ index: lines.length, section, text, tokens: tk });
    }
  }
  return lines;
}

/** Distância de edição com teto (para de contar ao passar de max). */
function editDistance(a, b, max) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev = new Array(lb + 1), cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let low = i;
    for (let j = 1; j <= lb; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur[j] = v; if (v < low) low = v;
    }
    if (low > max) return max + 1;
    [prev, cur] = [cur, prev];
  }
  return prev[lb];
}
/**
 * Custo de aceitar a palavra reconhecida no lugar da do roteiro: 0 igual · ~0,3–0,45 parecida (plural, conjugação,
 * letra trocada pelo reconhecimento) · 1 outra palavra. Palavras curtas ("que"/"quem") nunca contam como parecidas.
 */
function wordCost(a, b, cache) {
  if (a === b) return 0;
  const key = a < b ? `${a}|${b}` : `${b}|${a}`;
  let c = cache?.get(key);
  if (c !== undefined) return c;
  const long = Math.max(a.length, b.length);
  if (Math.min(a.length, b.length) < 4) c = 1;
  else { const max = Math.floor(long * 0.34), d = editDistance(a, b, max); c = d <= max ? 0.25 + 0.5 * d / long : 1; }
  cache?.set(key, c);
  return c;
}
const similar = (a, b) => wordCost(a, b) < 1;
/**
 * Custo de casar duas palavras coladas (a+b) com uma só (whole) — o que o reconhecimento faz ao juntar ou partir palavras.
 * As edições têm de ser menos que o tamanho do pedaço menor: senão "agente ao" casaria com "agente" apagando o "ao".
 */
function joinCost(a, b, whole, cache) {
  const key = `${a}+${b}|${whole}`;
  let c = cache?.get(key);
  if (c !== undefined) return c;
  const joined = a + b, long = Math.max(joined.length, whole.length);
  const max = Math.min(Math.floor(long * 0.34), Math.min(a.length, b.length) - 1);
  if (max < 0) c = 1;
  else { const d = joined === whole ? 0 : editDistance(joined, whole, max); c = d <= max ? (d ? 0.25 + 0.5 * d / long : 0) : 1; }
  cache?.set(key, c);
  return c;
}

/**
 * Todas as ocorrências aproximadas de `pattern` (tokens) em `words` com nota >= minScore.
 * Além de trocar/pular/sobrar palavra, aceita o que o reconhecimento de fala faz: colar duas palavras numa
 * ("você grava" → "vocêgrava") e partir uma em duas ("edita" → "é dita").
 * Devolve [{ from, to, score }] (índices de palavra, inclusivos), sem sobreposição, em ordem de tempo.
 */
function findTakes(pattern, words, minScore, cache = new Map()) {
  const n = pattern.length, m = words.length;
  if (!n || !m) return [];
  // falas curtíssimas só valem se vierem inteiras
  const limit = n < 3 ? 0 : (1 - minScore) * n;
  const JOIN = 0.1; // colar/partir custa um pouco mais que a palavra certa
  let prev2 = new Float32Array(n + 1), prev = new Float32Array(n + 1), cur = new Float32Array(n + 1);
  let prev2S = new Int32Array(n + 1), prevS = new Int32Array(n + 1), curS = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) { prev[i] = i; prevS[i] = 0; }
  const ends = [];
  for (let j = 1; j <= m; j++) {
    const w = words[j - 1].token, w2 = j >= 2 ? words[j - 2].token : null;
    cur[0] = 0; curS[0] = j;
    const extra = FILLERS.has(w) ? 0.25 : 1;
    for (let i = 1; i <= n; i++) {
      const p = pattern[i - 1];
      let best = prev[i - 1] + wordCost(p, w, cache), start = prevS[i - 1];
      const skip = cur[i - 1] + 1; // palavra do roteiro que não foi dita
      if (skip < best) { best = skip; start = curS[i - 1]; }
      const more = prev[i] + extra; // palavra dita a mais
      if (more < best) { best = more; start = prevS[i]; }
      if (i >= 2 && w.length >= 5) { // duas palavras do roteiro reconhecidas como uma
        const join = joinCost(pattern[i - 2], p, w, cache);
        if (join < 1 && prev[i - 2] + JOIN + join < best) { best = prev[i - 2] + JOIN + join; start = prevS[i - 2]; }
      }
      if (w2 !== null && p.length >= 4) { // uma palavra do roteiro reconhecida como duas
        const join = joinCost(w2, w, p, cache);
        if (join < 1 && prev2[i - 1] + JOIN + join < best) { best = prev2[i - 1] + JOIN + join; start = prev2S[i - 1]; }
      }
      cur[i] = best; curS[i] = start;
    }
    if (cur[n] <= limit + 1e-6 && curS[n] < j) ends.push({ from: curS[n], to: j - 1, dist: cur[n] });
    const t = prev2, tS = prev2S;
    prev2 = prev; prev2S = prevS; prev = cur; prevS = curS; cur = t; curS = tS;
  }
  // vários fins vizinhos descrevem a mesma tomada: fica o de menor distância (empate → o mais curto)
  const takes = [];
  for (const e of ends) {
    const last = takes[takes.length - 1];
    if (last && e.from <= last.to) {
      if (e.dist < last.dist - 1e-6 || (Math.abs(e.dist - last.dist) <= 1e-6 && e.to - e.from < last.to - last.from)) Object.assign(last, e);
    } else takes.push({ ...e });
  }
  return takes.map(t => ({ from: t.from, to: t.to, score: r3(Math.max(0, 1 - t.dist / n)) }));
}

/** Ponto de corte seguro em volta de [from, to]: meio do silêncio até a palavra vizinha, com no máximo 0,15 s de respiro. */
function cutPoints(words, from, to) {
  while (from > 0 && words[from - 1].start === words[from].start) from--;
  while (to < words.length - 1 && words[to + 1].start === words[to].start) to++;
  const first = words[from], last = words[to];
  const before = from > 0 ? words[from - 1].end : 0;
  const after = to < words.length - 1 ? words[to + 1].start : last.end + 0.3;
  const gapIn = Math.max(0, first.start - before), gapOut = Math.max(0, after - last.end);
  const cutIn = Math.max(from > 0 ? before + Math.min(0.02, gapIn / 2) : 0, first.start - Math.min(0.15, gapIn / 2));
  const cutOut = Math.min(after - Math.min(0.02, gapOut / 2), last.end + Math.min(0.15, gapOut / 2));
  return { cutIn: r3(Math.max(0, cutIn)), cutOut: r3(Math.max(cutIn + 0.05, cutOut)) };
}

/**
 * Casa o roteiro com as gravações.
 * medias: [{ mediaName, words: [{ text|word, start, end }] }] (palavras em ordem de tempo).
 * prefer: 'last' = a última tomada boa (padrão) · 'best' = a de maior nota.
 */
function alignScript(body, medias = [], options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const lang = opt.language === 'en' || opt.language === 'pt' ? opt.language : languageOf(body);
  const lines = scriptLines(body, lang);
  const costs = new Map();
  const sources = medias.map(m => ({
    mediaName: m.mediaName,
    // um número reconhecido ("60") vira as palavras faladas ("sessenta"), todas no tempo da palavra original
    words: (m.words || []).flatMap(w => {
      const text = String(w.text ?? w.word ?? '').trim(), start = Number(w.start), end = Number(w.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
      return expand(token(text), lang).filter(Boolean).map((tk, k) => ({ text: k ? '' : text, token: tk, start, end }));
    })
  }));
  const covered = sources.map(s => new Uint8Array(s.words.length));

  const out = lines.map(line => {
    const takes = [];
    sources.forEach((src, si) => {
      for (const t of findTakes(line.tokens, src.words, opt.minScore, costs)) {
        const { cutIn, cutOut } = cutPoints(src.words, t.from, t.to);
        takes.push({
          mediaName: src.mediaName, start: r3(src.words[t.from].start), end: r3(src.words[t.to].end), cutIn, cutOut,
          score: t.score, complete: t.score >= opt.completeScore,
          text: src.words.slice(t.from, t.to + 1).map(w => w.text).filter(Boolean).join(' '),
          _s: si, _from: t.from, _to: t.to
        });
        for (let k = t.from; k <= t.to; k++) covered[si][k] = 1;
      }
    });
    takes.forEach((t, i) => { t.take = i + 1; });
    let chosen = null;
    if (takes.length) {
      const top = Math.max(...takes.map(t => t.score));
      // 'last': a última entre as que estão perto da melhor (quem regrava costuma acertar na última)
      const pool = opt.prefer === 'best' ? takes.filter(t => t.score === top) : takes.filter(t => t.score >= Math.max(top - 0.1, Math.min(top, opt.completeScore)));
      chosen = opt.prefer === 'best' ? pool[0] : pool[pool.length - 1];
    }
    return {
      index: line.index, section: line.section, text: line.text, words: line.tokens.length,
      status: !chosen ? 'missing' : chosen.complete ? 'recorded' : 'partial',
      chosen: chosen ? chosen.take : null, takes
    };
  });

  // trechos na ordem do roteiro; falas vizinhas que já estão coladas na gravação viram um trecho só (sem corte à toa)
  const segments = [];
  for (const line of out) {
    const t = line.chosen ? line.takes[line.chosen - 1] : null;
    if (!t) continue;
    const last = segments[segments.length - 1];
    // só junta falas seguidas do roteiro, da mesma seção (cada seção começa num corte, onde vai o marcador)
    const follows = last && last.section === line.section && line.index === last.lines[last.lines.length - 1] + 1;
    if (follows && last._s === t._s && t._from > last._to && t._from - last._to - 1 <= 1 && t.start - last._end < 0.9) {
      last._to = t._to; last._end = t.end; last.cutOut = t.cutOut; last.lines.push(line.index);
    } else {
      segments.push({ mediaName: t.mediaName, cutIn: t.cutIn, cutOut: t.cutOut, section: line.section, lines: [line.index], _s: t._s, _from: t._from, _to: t._to, _end: t.end });
    }
  }
  let clock = 0;
  const plan = segments.map(s => {
    const duration = r3(s.cutOut - s.cutIn);
    const seg = { mediaName: s.mediaName, inPoint: s.cutIn, duration, at: r3(clock), section: s.section, lines: s.lines };
    clock += duration;
    return seg;
  });

  // fora do roteiro: o que foi dito e não casa com fala nenhuma (improviso aproveitável ou sobra)
  const offScript = [];
  sources.forEach((src, si) => {
    let run = [];
    const flush = () => {
      const said = run.filter(w => !FILLERS.has(w.token));
      if (said.length >= 4) offScript.push({ mediaName: src.mediaName, start: r3(run[0].start), end: r3(run[run.length - 1].end), text: run.map(w => w.text).filter(Boolean).join(' ') });
      run = [];
    };
    src.words.forEach((w, k) => {
      if (covered[si][k]) return flush();
      if (run.length && w.start - run[run.length - 1].end > 1.2) flush();
      run.push(w);
    });
    flush();
  });

  const spoken = out.reduce((a, l) => a + l.words, 0);
  const got = out.filter(l => l.status === 'recorded');
  const strip = t => { const { _s, _from, _to, ...rest } = t; return rest; };
  return {
    language: lang,
    summary: {
      lines: out.length,
      recorded: got.length,
      partial: out.filter(l => l.status === 'partial').length,
      missing: out.filter(l => l.status === 'missing').length,
      retaken: out.filter(l => l.takes.length > 1).length,
      takes: out.reduce((a, l) => a + l.takes.length, 0),
      coverage: spoken ? r3(got.reduce((a, l) => a + l.words, 0) / spoken) : 0,
      cutSeconds: r3(clock),
      recordedSeconds: r3(sources.reduce((a, s) => a + (s.words.length ? s.words[s.words.length - 1].end - s.words[0].start : 0), 0)),
      offScript: offScript.length
    },
    lines: out.map(l => ({ ...l, takes: l.takes.map(strip) })),
    segments: plan,
    offScript: offScript.slice(0, opt.maxOffScript)
  };
}

/**
 * Operações de timeline para montar o corte: um clipe por trecho, na ordem, e um marcador de capítulo por seção.
 * trackId pode ser uma função (mediaName → faixa), para mandar gravação só de áudio à faixa de voz.
 */
function roughCutOperations(alignment, { trackId = 'v1', start = 0, markers = true } = {}) {
  const ops = [];
  let t = r3(start), section;
  for (const seg of alignment.segments) {
    if (markers && seg.section && seg.section !== section) ops.push({ type: 'addMarker', time: t, label: seg.section, category: 'chapter' });
    section = seg.section;
    ops.push({ type: 'addMedia', mediaName: seg.mediaName, trackId: typeof trackId === 'function' ? trackId(seg.mediaName) : trackId, start: t, inPoint: seg.inPoint, duration: seg.duration });
    t = r3(t + seg.duration);
  }
  return { operations: ops, duration: r3(t - start) };
}

/**
 * Casa um roteiro com as gravações transcritas de um projeto.
 * Devolve { ok: false, reason } quando ainda não há fala transcrita (o agente sabe o que rodar antes).
 */
async function projectAlignment(projectId, body, { mediaName, ...options } = {}) {
  const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
  const { speechEditingService: speech } = require('./speech-editing');
  const overview = await mi.overview(projectId);
  const names = mediaName
    ? [(await mi.resolveMedia(projectId, mediaName)).name]
    : (overview.medias || []).map(m => m.mediaName).filter(n => mi.loadRecord(projectId, n)?.transcript?.file);
  if (!names.length) return { ok: false, code: 'NO_TRANSCRIPT', reason: 'Nenhuma gravação deste projeto tem a fala transcrita. Importe a gravação e rode media_analyze_project (transcribe=true).' };
  const medias = names.map(n => ({ mediaName: n, words: speech.words(projectId, n) })).filter(m => m.words.length);
  if (!medias.length) return { ok: false, code: 'NO_TRANSCRIPT', reason: 'As gravações deste projeto não têm fala reconhecida.' };
  const clean = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null));
  return { ok: true, medias: medias.map(m => m.mediaName), alignment: alignScript(body, medias, clean) };
}

module.exports = { DEFAULTS, scriptLines, findTakes, alignScript, roughCutOperations, projectAlignment, similar, wordCost, numberTokens, languageOf, tokens, fold };
