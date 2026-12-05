'use strict';

/**
 * Edição orientada pela fala (sem modelo de IA interno).
 *
 * - Frases (grupos de respiração) e pontos de corte seguros: cortar entre frases, em silêncio
 *   real, nunca dentro de uma palavra ou de uma frase.
 * - Candidatos a corte: hesitações ("é…", "ahn", "hum"), gaguejos e palavras repetidas, falsos
 *   inícios, retomadas (a mesma fala gravada de novo — mantém-se a última tomada limpa) e
 *   marcadores explícitos de reinício ("quer dizer", "ou melhor", "vou repetir", "pera").
 * - Resolução de trechos por citação: o agente aponta o trecho pelas palavras ditas
 *   ("fromText"/"toText") e recebe tempos exatos ajustados às bordas das palavras.
 *
 * Tudo é proposta com confiança e contexto; quem decide é o agente. A detecção de retomadas e
 * gaguejos é uma adaptação para português do find-cut-candidates do Herk Edit Kit (MIT).
 */
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const token = s => fold(s).replace(/^[^a-z0-9$%]+|[^a-z0-9$%]+$/g, '');

// Hesitações puras: quase nunca carregam sentido.
const PURE_FILLERS = new Set(['ahn', 'ah', 'aham', 'ham', 'hum', 'humm', 'hmm', 'hm', 'mm', 'uh', 'uhm', 'eh', 'ehh', 'er', 'erm', 'ee', 'eee', 'aa', 'aaa', 'han']);
// "é" é verbo em português: só é hesitação quando alongado ou isolado por pausas.
// palavras que também são vocabulário em PT (verbo "é", artigo "um"): só contam como hesitação se alongadas ou isoladas
const AMBIGUOUS_FILLERS = new Set(['e', 'ee', 'um']);
// Marcadores de discurso: cortar só quando isolados por silêncio dos dois lados, e sempre para revisão.
const DISCOURSE = new Set(['tipo', 'ne', 'assim', 'entao', 'sabe', 'entendeu', 'beleza', 'enfim', 'basicamente', 'like', 'so', 'basically', 'actually']);
// Expressões que anunciam um reinício: o que vem antes delas na mesma frase costuma ser descartável.
const RESTART_MARKERS = [
  'quer dizer', 'ou melhor', 'ou seja nao', 'na verdade nao', 'pera ai', 'pera', 'peraí', 'espera', 'deixa eu repetir', 'vou repetir', 'deixa eu falar de novo',
  'de novo', 'comecando de novo', 'vou comecar de novo', 'desculpa', 'corta', 'errei', 'nao pera', 'scratch that', 'let me start over', 'let me rephrase', 'sorry'
].map(fold);

const STOP = new Set(('a o as os um uma uns umas de da do das dos em na no nas nos por para pra pro com sem que e ou mas se nao sim eu voce voces ele ela eles elas nos a gente isso isto esse essa este esta aquele aquela ' +
  'meu minha seu sua aqui ai la entao tipo ne assim mais menos muito pouco ja so tambem como quando onde porque qual quais ser estar ter fazer vai vou foi era tem ta to ' +
  'the a an and or but if in on at of to for with is are was it this that you i we they so like um uh').split(/\s+/));

class SpeechEditingService {
  /** Palavras da mídia (sem as descartadas como alucinação), com índice e token normalizado. */
  words(projectId, mediaName) {
    const rec = mi.loadRecord(projectId, mediaName);
    const key = `${projectId}/${mediaName}/${rec?.updatedAt || ''}/${rec?.transcript?.file || ''}`;
    if (!this.cache) this.cache = new Map();
    if (this.cache.has(key)) return this.cache.get(key);
    const list = mi.wordsInRange(projectId, mediaName, 0, 1e9)
      .filter(w => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
      .map((w, index) => ({ index, text: String(w.word || '').trim(), token: token(w.word), start: r3(w.start), end: r3(w.end) }));
    if (this.cache.size > 40) this.cache.clear();
    this.cache.set(key, list);
    return list;
  }

  /** Frases = grupos de respiração. Os limites (meio do silêncio entre frases) são os pontos de corte seguros. */
  phrases(projectId, mediaName, words = this.words(projectId, mediaName)) {
    const out = [];
    let cur = [];
    const flush = () => {
      if (!cur.length) return;
      out.push({ start: cur[0].start, end: cur[cur.length - 1].end, wordStart: cur[0].index, wordEnd: cur[cur.length - 1].index, text: cur.map(w => w.text).join(' ').replace(/\s+([,.!?;:])/g, '$1') });
      cur = [];
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const prev = cur[cur.length - 1];
      if (prev) {
        const gap = w.start - prev.end;
        const len = prev.end - cur[0].start;
        if (gap >= 0.28 || (/[.!?…]$/.test(prev.text) && gap >= 0.12) || (/[,;:]$/.test(prev.text) && gap >= 0.2) || len > 14) flush();
      }
      cur.push(w);
    }
    flush();
    out.forEach((p, i) => {
      p.id = i + 1;
      p.gapBefore = i ? r3(p.start - out[i - 1].end) : r3(p.start);
      p.gapAfter = i < out.length - 1 ? r3(out[i + 1].start - p.end) : null;
      // ponto de corte: meio do silêncio (com no máximo 0,12 s de respiro de cada lado)
      p.cutIn = i ? r3(Math.max(out[i - 1].end + 0.02, p.start - Math.min(0.12, p.gapBefore / 2))) : r3(Math.max(0, p.start - Math.min(0.12, p.start)));
      p.cutOut = i < out.length - 1 ? r3(Math.min(out[i + 1].start - 0.02, p.end + Math.min(0.12, p.gapAfter / 2))) : r3(p.end + 0.12);
    });
    return out;
  }

  /** Ajusta um instante para o ponto seguro mais próximo (fronteira de frase ou, na falta, de palavra). */
  snap(projectId, mediaName, t, edge = 'in', { maxShift = 0.6 } = {}) {
    const words = this.words(projectId, mediaName);
    const phrases = this.phrases(projectId, mediaName, words);
    const pts = phrases.map(p => (edge === 'in' ? p.cutIn : p.cutOut));
    let best = null;
    for (const p of pts) if (Math.abs(p - t) <= maxShift && (!best || Math.abs(p - t) < Math.abs(best - t))) best = p;
    if (best !== null) return { time: best, kind: 'phrase' };
    const inside = words.find(w => t > w.start + 0.02 && t < w.end - 0.02);
    if (!inside) return { time: r3(t), kind: 'free' };
    return { time: edge === 'in' ? r3(Math.max(0, inside.start - 0.04)) : r3(inside.end + 0.04), kind: 'word' };
  }

  /**
   * Localiza um trecho pela citação das palavras ditas. Ignora acentos, pontuação e maiúsculas.
   * Devolve tempos exatos nas bordas das palavras, ou null.
   */
  findQuote(projectId, mediaName, fromText, toText, { after = 0, before = 1e9 } = {}) {
    const words = this.words(projectId, mediaName);
    const seq = q => String(q || '').split(/\s+/).map(token).filter(Boolean);
    const locate = (tokens, startIdx) => {
      if (!tokens.length) return -1;
      for (let i = startIdx; i <= words.length - tokens.length; i++) {
        if (words[i].start < after - 0.05 || words[i].start > before) continue;
        let ok = true;
        for (let j = 0; j < tokens.length; j++) if (words[i + j].token !== tokens[j]) { ok = false; break; }
        if (ok) return i;
      }
      return -1;
    };
    const a = seq(fromText);
    const b = seq(toText);
    const i0 = a.length ? locate(a, 0) : 0;
    if (a.length && i0 < 0) return null;
    let i1;
    if (b.length) {
      const j = locate(b, Math.max(0, i0));
      if (j < 0) return null;
      i1 = j + b.length - 1;
    } else i1 = a.length ? i0 + a.length - 1 : words.length - 1;
    if (i1 < i0) return null;
    const prev = words[i0 - 1], next = words[i1 + 1];
    const start = prev ? Math.max(prev.end + 0.02, words[i0].start - Math.min(0.12, (words[i0].start - prev.end) / 2)) : Math.max(0, words[i0].start - 0.1);
    const end = next ? Math.min(next.start - 0.02, words[i1].end + Math.min(0.12, (next.start - words[i1].end) / 2)) : words[i1].end + 0.12;
    return { start: r3(start), end: r3(end), firstWord: words[i0], lastWord: words[i1], text: words.slice(i0, i1 + 1).map(w => w.text).join(' ') };
  }

  /** Instante (s da mídia) em que uma palavra/expressão é dita dentro de um intervalo. */
  wordTime(projectId, mediaName, text, start = 0, end = 1e9) {
    const q = this.findQuote(projectId, mediaName, text, null, { after: start, before: end });
    if (q) return { time: q.firstWord.start, end: q.lastWord.end, text: q.text };
    const rec = mi.loadRecord(projectId, mediaName), tx = rec && mi.loadTranscript(projectId, rec);
    const aliases = (tx?.corrections || []).filter(c => fold(c.from).replace(/[^a-z0-9 ]/g, '') === fold(text).replace(/[^a-z0-9 ]/g, '') && c.start >= start && c.end <= end);
    return aliases.length === 1 ? { time: aliases[0].start, end: aliases[0].end, text: aliases[0].to, correctedAnchor: true } : null;
  }

  /* ------------------------------------------------------------------ candidatos a corte */

  candidates(projectId, mediaName, { start = 0, end = 1e9, minConfidence = 'low' } = {}) {
    const all = this.words(projectId, mediaName);
    const words = all.filter(w => w.start >= start - 0.01 && w.end <= end + 0.01);
    const out = [];
    let n = 0;
    const id = () => `${mediaName.replace(/[^\w]/g, '').slice(0, 12)}-c${String(++n).padStart(3, '0')}`;
    const ctx = (i0, i1) => words.slice(Math.max(0, i0 - 6), Math.min(words.length, i1 + 7)).map(w => w.text).join(' ');
    const gapBefore = i => (i > 0 ? words[i].start - words[i - 1].end : words[i].start);
    const gapAfter = i => (i < words.length - 1 ? words[i + 1].start - words[i].end : 1);
    // corte com respiro: meio do silêncio antes da primeira e depois da última palavra removida
    const cutAround = (i0, i1) => {
      const a = i0 > 0 ? words[i0 - 1].end + Math.min(0.06, gapBefore(i0) / 2) : words[i0].start - 0.02;
      const b = i1 < words.length - 1 ? words[i1 + 1].start - Math.min(0.04, gapAfter(i1) / 2) : words[i1].end + 0.05;
      return { start: r3(Math.max(0, a)), end: r3(Math.max(a + 0.04, b)) };
    };
    const push = c => out.push({ id: id(), mediaName, ...c, savesSeconds: r3(c.cut.end - c.cut.start) });

    // 1) hesitações
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const dur = w.end - w.start;
      const gb = gapBefore(i), ga = gapAfter(i);
      const isolated = gb >= 0.12 && ga >= 0.12;
      let type = null, confidence = 'low', recommend = 'review';
      if (PURE_FILLERS.has(w.token) || /^(a+h+|e+h+|h+u+m+|uu+m+|um{2,})$/.test(w.token)) { type = 'filler'; confidence = isolated ? 'high' : 'medium'; recommend = isolated ? 'cut' : 'review'; }
      else if (AMBIGUOUS_FILLERS.has(w.token) && (dur >= 0.6 || (w.token === 'um' ? ga >= 0.5 || /[,…]$/.test(w.text) : gb >= 0.25 && ga >= 0.25))) { type = 'filler'; confidence = dur >= 0.6 && isolated ? 'high' : 'medium'; recommend = isolated && dur >= 0.6 ? 'cut' : 'review'; }
      else if (/^\d$/.test(w.token) && gb >= 0.4 && ga >= 0.4 && dur < 0.8) { type = 'filler'; confidence = 'low'; recommend = 'review'; }
      else if (DISCOURSE.has(w.token) && isolated && gb >= 0.18 && ga >= 0.18) { type = 'discourse_marker'; confidence = 'low'; recommend = 'review'; }
      if (!type) continue;
      push({
        type, confidence, recommend, phraseSafe: isolated, cut: cutAround(i, i),
        removes: w.text, context: ctx(i, i),
        note: isolated ? 'isolada por silêncio dos dois lados: corte limpo' : 'encostada na palavra vizinha: cortar pode engolir sílabas; prefira manter'
      });
    }

    // 2) gaguejos e repetições imediatas ("o o", "pro- programa", "eu eu")
    for (let i = 1; i < words.length; i++) {
      const a = words[i - 1], b = words[i];
      if (!a.token || !b.token) continue;
      const close = b.start - a.end < 0.5;
      const partial = a.token.length >= 2 && a.token !== b.token && b.token.startsWith(a.token) && (a.end - a.start) < 0.4 && (/-$/.test(a.text) || (a.token.length <= 4 && !STOP.has(a.token)));
      if (!close || !(a.token === b.token || partial)) continue;
      if (a.token === b.token && ['muito', 'bem', 'ja', 'nao', 'sim', 'very', 'no'].includes(a.token)) continue; // repetição enfática
      push({
        type: partial ? 'false_start_word' : 'stutter', confidence: 'high', recommend: 'cut', phraseSafe: b.start - a.end >= 0.05,
        cut: { start: r3(Math.max(0, a.start - 0.01)), end: r3(Math.max(a.start + 0.05, b.start - 0.015)) },
        removes: a.text, keeps: b.text, context: ctx(i - 1, i), note: partial ? `palavra iniciada e refeita ("${a.text}" → "${b.text}")` : `"${a.token}" repetido`
      });
    }

    // 3) marcadores explícitos de reinício
    const phr = this.phrases(projectId, mediaName, words);
    for (let i = 0; i < words.length; i++) {
      for (const m of RESTART_MARKERS) {
        const toks = m.split(' ');
        if (toks.every((t, j) => words[i + j]?.token === t)) {
          const ph = phr.find(p => p.wordStart <= i && p.wordEnd >= i) || null;
          // a correção costuma refazer só o final da frase: "reduz em 40%, quer dizer, em até 40%" → corta "em 40%, quer dizer"
          const prevPh = ph && ph.wordStart < i ? ph : phr.filter(p => p.wordEnd < i).pop();
          const lo = prevPh ? prevPh.wordStart : Math.max(0, i - 12);
          const after = words.slice(i + toks.length, i + toks.length + 3).map(w => w.token).filter(t => t && !/^\d+$/.test(t) || false);
          let anchorIdx = -1;
          for (const t of after.slice(0, 2)) {
            for (let k = i - 1; k >= lo; k--) if (words[k].token === t) { anchorIdx = k; break; }
            if (anchorIdx >= 0) break;
          }
          const fromIdx = anchorIdx >= 0 ? anchorIdx : prevPh ? prevPh.wordStart : Math.max(0, i - 1);
          const toIdx = i + toks.length - 1;
          push({
            type: 'restart_marker', confidence: toks.length > 1 ? 'medium' : 'low', recommend: 'review', phraseSafe: true,
            cut: cutAround(fromIdx, toIdx), removes: words.slice(fromIdx, toIdx + 1).map(w => w.text).join(' '),
            keeps: words.slice(toIdx + 1, toIdx + 9).map(w => w.text).join(' '), context: ctx(fromIdx, toIdx + 4),
            note: anchorIdx >= 0
              ? `"${m}" refaz o trecho a partir de "${words[anchorIdx].text}": corta só a versão anterior e mantém o início da frase`
              : `"${m}" costuma anunciar que a frase será refeita; confira se o que vem depois substitui o que vem antes`
          });
          break;
        }
      }
    }

    // 4) retomadas e falsos inícios entre frases (Jaccard de palavras de conteúdo)
    const sig = p => fold(p.text).replace(/[^a-z0-9\s$%]/g, ' ').split(/\s+/).filter(t => t.length > 2 && !STOP.has(t)).slice(0, 18);
    const sigs = phr.map(sig);
    const jac = (a, b) => { const A = new Set(a), B = new Set(b); let o = 0; for (const x of A) if (B.has(x)) o++; return o / Math.max(1, new Set([...A, ...B]).size); };
    const used = new Set();
    for (let i = 0; i < phr.length; i++) {
      if (sigs[i].length < 2 || used.has(i)) continue;
      for (let j = i + 1; j < Math.min(phr.length, i + 7); j++) {
        if (phr[j].start - phr[i].end > 60) break;
        if (sigs[j].length < 2) continue;
        const score = jac(sigs[i], sigs[j]);
        const openA = fold(phr[i].text).split(/\s+/).slice(0, 3).join(' ');
        const openB = fold(phr[j].text).split(/\s+/).slice(0, 3).join(' ');
        const sameOpening = openA.length > 4 && openA === openB;
        if (score >= 0.4 || (score >= 0.25 && sameOpening)) {
          // Lexical overlap is not a retake decision. In Portuguese a single
          // "não" can reverse the meaning while most content words stay equal.
          const polarity = text => /\b(nao|nunca|jamais|sem|not|never|without)\b/.test(fold(text));
          const semanticContrast = polarity(phr[i].text) !== polarity(phr[j].text) || /\b(por outro lado|em contraste|ao contrario|on the other hand)\b/.test(fold(phr[j].text));
          const shortFirst = phr[i].end - phr[i].start < 5;
          // remove a tomada anterior (e o que houver entre ela e a nova tomada)
          const lastRemoved = j - 1;
          push({
            type: sameOpening && shortFirst && phr[j].start - phr[i].end < 12 ? 'false_start' : 'retake',
            confidence: score >= 0.55 ? 'high' : score >= 0.4 ? 'medium' : 'low',
            recommend: 'review', requiresExplicitDecision: true, semanticContrast, phraseSafe: true, score: r3(score),
            cut: { start: phr[i].cutIn, end: phr[lastRemoved].cutOut >= phr[j].cutIn ? phr[j].cutIn : phr[j].cutIn },
            removes: phr.slice(i, j).map(p => p.text).join(' … '), keeps: phr[j].text,
            gapBetween: r3(phr[j].start - phr[i].end),
            note: `frase ${phr[i].id} ≈ frase ${phr[j].id} (semelhança lexical ${score.toFixed(2)}${sameOpening ? ', mesma abertura' : ''}); ${semanticContrast ? 'negação/contraste: preserve a explicação até revisão contextual' : 'o agente precisa distinguir retomada de repetição intencional'}`
          });
          used.add(i);
          break;
        }
      }
    }

    // 5) som sem palavra entre duas falas: o Whisper descarta hesitações ("ahn", "hum") e
    // respirações, então elas não aparecem nos itens 1–2. Com silêncio dos dois lados o corte
    // é limpo (regra do Herk: só cortar um enchimento isolado por silêncio). Pode ser uma
    // palavra não reconhecida: sempre revisão, nunca "recommended".
    const silences = mi.loadRecord(projectId, mediaName)?.audio?.silences || [];
    if (silences.length) {
      for (let i = 1; i < words.length; i++) {
        const a = words[i - 1].end, b = words[i].start;
        if (b - a < 0.6) continue;
        const sil = silences.filter(s => s.end > a && s.start < b).map(s => ({ start: Math.max(a, s.start), end: Math.min(b, s.end) })).sort((x, y) => x.start - y.start);
        if (sil.length < 2) continue;
        const before = sil[0], after = sil[sil.length - 1];
        // trecho sonoro = entre o fim do primeiro silêncio e o início do último
        const s0 = before.end, s1 = after.start;
        if (s1 - s0 < 0.15 || s1 - s0 > 1.5 || before.end - before.start < 0.2 || after.end - after.start < 0.2) continue;
        if (before.start - a > 0.15 || b - after.end > 0.15) continue; // som encostado nas palavras: não é isolado
        push({
          type: 'untranscribed_sound', confidence: 'medium', recommend: 'review', phraseSafe: true,
          cut: { start: r3(a + Math.min(0.12, (s0 - a) / 2)), end: r3(b - Math.min(0.12, (b - s1) / 2)) },
          sound: { start: r3(s0), end: r3(s1) },
          removes: `[som sem transcrição ${r3(s1 - s0)}s]`, context: ctx(i - 1, i),
          note: 'som isolado por silêncio sem palavra reconhecida: provável hesitação ou respiração. Ouça com media_get_clip antes de cortar; o corte remove também a pausa ao redor.'
        });
      }
    }

    // Um falso início curto pode atravessar grupos de respiração: "Depois, | usa essa. | Depois, | usa essa transcrição...".
    // Exige a mesma abertura palavra por palavra e uma continuação real na segunda ocorrência.
    const phraseStarts = new Set(phr.map(p => p.wordStart));
    for (let i = 0; i < words.length; i++) {
      if (!phraseStarts.has(words[i].index) || (i > 0 && gapBefore(i) < 0.12)) continue;
      for (let length = 3; length <= 8 && i + length * 2 + 1 < words.length; length++) {
        const next = i + length, repeatedEnd = next + length - 1;
        if (!phraseStarts.has(words[next].index) || gapBefore(next) < 0.12 || gapBefore(next) > 2) continue;
        if (words[next - 1].end - words[i].start > 3 || /[.!?…]$/.test(words[repeatedEnd].text) || gapAfter(repeatedEnd) > 0.4) continue;
        const first = words.slice(i, next);
        if (!first.every((w, offset) => w.token && w.token === words[next + offset].token && (offset === 0 || gapBefore(i + offset) <= 0.75))) continue;
        const cut = cutAround(i, next - 1);
        if (out.some(c => ['false_start', 'retake'].includes(c.type) && c.cut.start < cut.end && c.cut.end > cut.start)) break;
        push({
          type: 'false_start', confidence: 'medium', recommend: 'review', requiresExplicitDecision: true, phraseSafe: true, cut,
          removes: first.map(w => w.text).join(' '),
          keeps: words.slice(next, repeatedEnd + 6).map(w => w.text).join(' '),
          context: ctx(i, repeatedEnd),
          note: 'A mesma abertura é dita novamente e a segunda ocorrência continua a frase. Confira a intenção e o áudio antes de cortar.'
        });
        break;
      }
    }

    const rank = { high: 3, medium: 2, low: 1 };
    const min = rank[minConfidence] || 1;
    const list = out.filter(c => (rank[c.confidence] || 1) >= min).sort((a, b) => a.cut.start - b.cut.start);
    const counts = list.reduce((m, c) => ((m[c.type] = (m[c.type] || 0) + 1), m), {});
    return {
      mediaName, wordCount: words.length, phraseCount: phr.length, counts,
      recommendedCutSeconds: r3(list.filter(c => c.recommend === 'cut').reduce((s, c) => s + c.savesSeconds, 0)),
      candidates: list,
      note: 'Propostas mecânicas. Revise no contexto antes de aplicar: use removeRanges (ou removeDisfluencies no item do plano). "phraseSafe=false" indica palavras encostadas: o corte pode soar picotado.'
    };
  }

  /** Recomendados (ou por id) de um intervalo, prontos para removeRanges. */
  rangesToRemove(projectId, mediaName, start, end, mode = 'recommended') {
    if (!mode) return [];
    // IDs são numerados sobre a mídia inteira (os mesmos que speech_find_edit_candidates devolve);
    // depois filtra o que cai dentro do trecho.
    const res = this.candidates(projectId, mediaName);
    let list = res.candidates.filter(c => c.cut.end > start + 0.01 && c.cut.start < end - 0.01);
    if (Array.isArray(mode)) list = list.filter(c => mode.includes(c.id));
    else if (mode === 'recommended' || mode === true) list = list.filter(c => c.recommend === 'cut' && c.phraseSafe !== false);
    else if (mode === 'high') list = list.filter(c => c.confidence === 'high' && c.recommend === 'cut');
    else if (mode !== 'all') list = [];
    return list.map(c => ({ start: c.cut.start, end: c.cut.end, reason: `${c.type}: ${String(c.removes).slice(0, 60)}`, candidateId: c.id }));
  }
}

const speechEditingService = new SpeechEditingService();
module.exports = { speechEditingService, SpeechEditingService, fold, token };
