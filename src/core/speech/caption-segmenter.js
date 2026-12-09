'use strict';
/**
 * Divisão da fala em legendas e tempo de cada legenda na tela.
 *
 * A transcrição entrega palavras com início e fim. Aqui elas viram legendas que se leem bem:
 *  - a quebra cai em fim de frase, pausa ou vírgula sempre que dá; nunca deixa artigo ou preposição
 *    pendurado no fim, nem separa número da unidade ou as partes de um nome próprio;
 *  - uma pausa longa sempre fecha a legenda (a tela não mostra o que ainda não foi dito);
 *  - cada legenda fica na tela o tempo de ler (≥ caracteres/17 s, mínimo 0,8 s) quando há silêncio depois,
 *    encosta na próxima quando o intervalo é curto (sem piscar) e entra um instante antes da voz.
 *
 * Nada aqui depende de idioma além das listas de palavras de ligação (português e inglês).
 */

const r3 = v => Math.round(v * 1000) / 1000;
const SENT_END = /[.!?…]["')\]»”]*$/;
const SOFT_END = /[,;:]["')\]»”]*$/;
const bare = w => String(w || '').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
// não podem fechar uma legenda: pedem a palavra seguinte
const DANGLERS = new Set(('o a os as um uma uns umas de do da dos das dum duma em no na nos nas num numa por pelo pela pelos pelas para pra pro com sem e ou que se mas ao aos à às até sobre entre ' +
  'durante desde contra após sob meu minha meus minhas seu sua seus suas nosso nossa não nem como quando porque pois é são foi era está tá tem vai vou muito mais menos tão cada esse essa este esta aquele aquela ' +
  'the a an of to in on at and or but for with my your his her is are was not').split(' '));
// começam uma oração: bom lugar para a legenda seguinte começar
const CLAUSE_STARTERS = new Set('que mas porque pois e ou para pra quando se como então porém só nem onde enquanto aí and but because so when if that which'.split(' '));
const isNumber = w => /^[^\p{L}]*\d[\d.,:]*[^\p{L}]*$/u.test(String(w || ''));
const isCapital = w => /^["'(«“]?\p{Lu}/u.test(String(w || ''));
const textLen = w => String(w).length;

/**
 * Arruma as palavras do reconhecedor para exibição: sinais soltos ("%", "…") e pedaços com hífen ("-se")
 * colam na palavra anterior; símbolo de moeda cola no número seguinte ("R$ 0" é uma unidade).
 * Entrada e saída: [{ word, start, end, probability? }] em ordem.
 */
function tidyWords(words) {
  const out = [];
  for (const raw of words || []) {
    const word = String(raw?.word ?? raw?.w ?? raw?.text ?? '').trim();
    if (!word || !Number.isFinite(+raw.start) || !Number.isFinite(+raw.end)) continue;
    const w = { ...raw, word, start: +raw.start, end: Math.max(+raw.end, +raw.start) };
    const prev = out[out.length - 1];
    if (prev && (!/[\p{L}\p{N}]/u.test(word) || /^-\p{L}/u.test(word)) && !/^[([{"'«“¿¡]+$/.test(word)) {
      prev.word += word; prev.end = Math.max(prev.end, w.end);
      continue;
    }
    if (prev && /^(R\$|US\$|\$|€|£)$/i.test(prev.word) && isNumber(word)) {
      prev.word += ` ${word}`; prev.end = Math.max(prev.end, w.end);
      continue;
    }
    out.push(w);
  }
  return out;
}

/** Custo de fechar a legenda entre words[i-1] e words[i] (0 = lugar perfeito). */
function boundaryCost(words, i) {
  const a = words[i - 1].word, b = words[i].word;
  const gap = words[i].start - words[i - 1].end;
  if (SENT_END.test(a)) return 0;
  const soft = SOFT_END.test(a);
  let c;
  if (gap >= 0.45) c = 0.1;
  else if (soft) c = 0.35;
  else if (gap >= 0.25) c = 0.6;
  else if (CLAUSE_STARTERS.has(bare(b))) c = 0.9;
  else c = 1.6;
  if (!soft) {
    if (DANGLERS.has(bare(a))) c += 3;
    else if (i > 1 && CLAUSE_STARTERS.has(bare(words[i - 2].word)) && !SOFT_END.test(words[i - 2].word)) c += 1.2; // "… e dá | pra criar"
    if (isNumber(a) && /^\p{Ll}/u.test(b)) c += 1.5;                       // "20 | minutos"
    if (isCapital(a) && isCapital(b) && i > 1 && !SENT_END.test(words[i - 2].word)) c += 2.5; // "São | Paulo"
  }
  return c;
}

/**
 * Divide palavras em legendas. opts: maxChars (limite por legenda, padrão 42), pauseBreak (pausa em s que
 * sempre fecha a legenda, padrão 0,6), maxDuration (s, padrão 6).
 * Devolve [{ start, end, text, words: [{ word, start, end }] }].
 */
function segmentWords(input, opts = {}) {
  const words = tidyWords(input);
  const n = words.length;
  if (!n) return [];
  const maxChars = Math.max(8, Math.round(Number(opts.maxChars) || 42));
  const target = maxChars * 0.8;
  const pauseBreak = Number(opts.pauseBreak) || 0.6;
  const maxDuration = Number(opts.maxDuration) || 6;
  const pre = [0];
  for (const w of words) pre.push(pre[pre.length - 1] + textLen(w.word) + 1);
  const chars = (j, i) => pre[i] - pre[j] - 1;
  const bcost = [0];
  for (let i = 1; i < n; i++) bcost.push(boundaryCost(words, i));
  bcost.push(0);
  const freeStart = j => j === 0 || SENT_END.test(words[j - 1].word) || words[j].start - words[j - 1].end >= 0.45;
  const best = new Float64Array(n + 1).fill(Infinity), from = new Int32Array(n + 1).fill(-1);
  best[0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = i - 1; j >= 0; j--) {
      const ch = chars(j, i);
      if (i - j > 1) {
        if (ch > maxChars) break;
        if (words[j + 1].start - words[j].end >= pauseBreak) break; // pausa longa dentro: inválida daqui para trás
        if (words[i - 1].end - words[j].start > maxDuration) break;
      }
      if (best[j] === Infinity) continue;
      let c = 0.25;
      const whole = freeStart(j) && (i === n || bcost[i] <= 0.1);
      if (ch < target * 0.4) c += whole ? 0.15 : ((target * 0.4 - ch) / target) * 3 + 0.4;
      for (let k = j; k < i - 1; k++) {
        if (SENT_END.test(words[k].word)) c += (k - j + 1 <= 2 || i - k - 1 <= 2) ? 0.6 : 1.5; // duas frases na mesma legenda
        else { const g = words[k + 1].start - words[k].end; if (g >= 0.3) c += 0.5; }
      }
      c += i < n ? bcost[i] : 0;
      if (best[j] + c < best[i]) { best[i] = best[j] + c; from[i] = j; }
    }
    // palavra única maior que o limite, ou nenhuma divisão válida: fecha a palavra sozinha
    if (best[i] === Infinity) { best[i] = best[i - 1] + 5; from[i] = i - 1; }
  }
  const cuts = [];
  for (let i = n; i > 0; i = from[i]) cuts.push([from[i], i]);
  cuts.reverse();
  return cuts.map(([j, i]) => {
    const list = words.slice(j, i);
    return { start: list[0].start, end: list[list.length - 1].end, text: list.map(w => w.word).join(' '), words: list.map(w => ({ word: w.word, start: w.start, end: w.end })) };
  });
}

/** Tempo mínimo (s) para ler uma legenda: 17 caracteres por segundo, entre 0,8 s e 5 s. */
function readingTime(text) {
  return Math.min(5, Math.max(0.8, String(text || '').replace(/\s/g, '').length / 17));
}

/**
 * Acerta entrada e saída das legendas já no tempo da timeline.
 * items: [{ text, start, end (fim da última palavra), words?: [{ w, t, d }] (t relativo a start) }], em ordem.
 * minStart e maxEnd opcionais limitam a legenda ao intervalo disponível na edição.
 * opts: lead (s antes da voz, padrão 0,04), linger (s depois da fala, padrão 0,2), chainGap (intervalo
 * menor que isto é fechado, padrão 0,3). Devolve [{ text, start, duration, words }].
 */
function timeCaptions(items, opts = {}) {
  const lead = opts.lead ?? 0.04, linger = opts.linger ?? 0.2, chainGap = opts.chainGap ?? 0.3;
  const list = [...items].sort((a, b) => a.start - b.start).map(c => ({ ...c, spoken: c.end }));
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const floor = i ? Math.min(c.start, list[i - 1].spoken) : 0;
    const s = Math.max(c.minStart ?? 0, floor, c.start - lead);
    c.shift = c.start - s; c.start = s;
  }
  return list.map((c, i) => {
    const next = list[i + 1];
    let end = Math.max(c.spoken + linger, c.start + readingTime(c.text));
    if (next) { if (end > next.start || next.start - end < chainGap) end = next.start; }
    end = Math.min(c.maxEnd ?? Infinity, Math.max(end, c.start + 1 / 240));
    const start = r3(c.start);
    const duration = Math.min(r3(end - start), (c.maxEnd ?? Infinity) - start);
    if (duration < 1 / 240) return null;
    const words = Array.isArray(c.words) && c.words.length ? c.words.map(w => ({ ...w, t: r3(w.t + c.shift) })) : c.words;
    const { spoken, shift, end: _end, minStart, maxEnd, ...rest } = c;
    return { ...rest, start, duration, words };
  }).filter(Boolean);
}

module.exports = { tidyWords, segmentWords, timeCaptions, readingTime, DANGLERS };
