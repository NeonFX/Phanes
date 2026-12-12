'use strict';

/**
 * Retenção e estrutura — os mecanismos que fazem o espectador ficar, medidos na timeline editada.
 *
 * O QA técnico responde "o arquivo está correto?"; o sound design responde "a peça soa?". Este módulo
 * responde "a peça PRENDE?": gancho, mapa de capítulos, promessas abertas e pagas, CTA, ritmo
 * concentrado no começo, trechos parados do apresentador, cadência de cenas e ritmo de fala.
 *
 * Os alvos vêm de medições próprias de duas peças de referência (docs/sistemas/CREATIVE_STUDIO_RETENTION.md):
 * um vídeo longo de YouTube com apresentador e inserts, e um anúncio motion de 32 s. Nada aqui prevê
 * retenção real: mede se os mecanismos presentes nas referências existem na edição, com a correção de
 * cada item. Funções puras (analyze, blueprint, scriptCheck, detectChapters) recebem dados simples e
 * rodam sem projeto; audit/reframe leem e alteram a timeline de um projeto.
 */

const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const clean = s => fold(s).replace(/[^a-z0-9%$#? ]+/g, ' ').replace(/\s+/g, ' ').trim();
// message é para quem edita (aparece no app); agentHint leva o caminho de ferramenta para o agente
const fail = (code, message, agentHint) => { throw Object.assign(new Error(message), { code }, agentHint ? { agentHint } : {}); };
const quantile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;

/* ------------------------------------------------------------------ referências medidas */
const REFERENCE = {
  longform: {
    what: 'Explicação longa de YouTube (15:27) com apresentador em plano fixo e inserts motion',
    speech: { wordsPerMinute: 208, pausesOver600ms: 0 },
    hook: { coldOpenInsertSeconds: 2.8, hardVisualChangesFirst15s: 6, visualModesFirst15s: 6, promiseSpokenAt: 8, contentMapAt: 9.5 },
    visualChangesPerMinute: { first60s: 27, min1to3: 19.5, body: 10, last150s: 6 },
    gapBetweenChanges: { median: 3.3, p90: 11.3, max: 24.8 },
    share: { presenter: 0.57, inserts: 0.43 },
    inserts: { count: 52, perMinute: 3.4, medianSeconds: 5.2, p90Seconds: 16.2, maxSeconds: 41.3 },
    presenterRuns: { medianSeconds: 8, p90Seconds: 20.3, maxSeconds: 40.2, framingHoldMedian: 5.3 },
    structure: { chapters: 8, chapterSeconds: 100, sameMapOpensEveryChapter: true, promisePlantedAt: 265, promisePaidAt: 915, ctaInLastSeconds: 12, tailAfterLastWord: 1 }
  },
  ad: {
    what: 'Anúncio motion de 32 s com locução (peça feita por agente)',
    speech: { words: 75, wordsPerMinute: 140 },
    hook: { firstElementAt: 0.25, hookSentenceEndsAt: 1.25, proofOnScreenAt: 0.5 },
    scenes: { count: 13, medianSeconds: 1.7, meanSeconds: 2.5, maxSeconds: 6.25, subBeatMaxInLongScene: 1.25 },
    caption: 'linha cinética no topo, palavra a palavra no tempo da fala, uma palavra de ênfase por frase',
    structure: ['gancho-pergunta com a prova na tela', 'resultado em número que cresce', 'objeção derrubada', 'reação/quebra de padrão', 'solução revelada', 'como funciona em passos com indicador de progresso', 'facilidade', 'resultado pronto', 'virada (a própria peça é a prova)', 'CTA com gesto na tela'],
    ending: { ctaSeconds: 1.6, lastFrameMatchesFirst: true }
  }
};

/**
 * Alvos por formato. São mais tolerantes que a referência (o alvo é o piso aceitável, a referência é o teto
 * observado). O agente pode passar `targets` medidos de outra referência para substituir qualquer campo.
 */
const FORMATS = {
  longform: {
    label: 'Vídeo longo com apresentador e inserts',
    hook: { speechStartMax: 0.6, firstVisualMax: 3, window: 15, minEvents: 4, promiseWithin: 20, onScreenWithin: 6 },
    pace: { openingSeconds: 60, openingPerMin: 14, bodyPerMin: 5, frontLoad: 1.3, maxStaticBase: 30, maxBaseRun: 60, maxInsert: 45, insertShare: [0.15, 0.7], insertStill: 5, minFramingHold: 3.5 },
    speech: { wpm: [150, 235], maxPause: 0.8, pausesPerMin: 1 },
    cta: { lastShare: 0.15, maxTail: 4 }, reframeShare: 0.25
  },
  short: {
    label: 'Short vertical ou vídeo curto com apresentador (até ~90 s)',
    hook: { speechStartMax: 0.4, firstVisualMax: 2, window: 6, minEvents: 3, promiseWithin: 5, onScreenWithin: 3 },
    pace: { openingSeconds: 10, openingPerMin: 24, bodyPerMin: 14, frontLoad: 1, maxStaticBase: 6, maxBaseRun: 20, maxInsert: 20, insertShare: [0, 0.9], insertStill: 3, minFramingHold: 1.8 },
    speech: { wpm: [150, 230], maxPause: 0.5, pausesPerMin: 1 },
    cta: { lastShare: 0.25, maxTail: 2 }, reframeShare: 0.3
  },
  ad: {
    label: 'Anúncio ou peça motion com locução',
    hook: { speechStartMax: 0.8, firstVisualMax: 1, window: 5, minEvents: 4, promiseWithin: 4, onScreenWithin: 1.5 },
    pace: { openingSeconds: 6, openingPerMin: 40, bodyPerMin: 30, frontLoad: 1, maxStaticBase: 4, maxBaseRun: 8, maxInsert: 9999, insertShare: [0.5, 1], insertStill: 2.5, minFramingHold: 1.5 },
    scenes: { medianMax: 3.5, max: 7, beatsPerSecond: 0.5 },
    speech: { wpm: [115, 180], maxPause: 1.2, pausesPerMin: 4 },
    cta: { lastShare: 0.25, maxTail: 2.5, minSeconds: 1.2 }, reframeShare: 0
  }
};
const genres = require('./edit-genres');
const FORMAT_ALIASES = { motion: 'ad', explainer: 'longform', dynamic: 'longform', natural: 'longform', cinematic: 'longform', youtube: 'longform', shorts: 'short', reels: 'short', tiktok: 'short' };
const formatKey = f => FORMATS[f] ? f : FORMAT_ALIASES[f] || null;
/** Perfil efetivo de um gênero × nível, com os alvos do formato-base já mesclados. */
const profileOf = (genre, level, calibration = null) => { const p = genres.resolve({ genre, level }); return p ? genres.resolve({ genre, level, calibration }, FORMATS[p.base]) : null; };

/* ------------------------------------------------------------------ fala: frases, capítulos, promessas, CTA */
const STOP = new Set('a o as os um uma uns umas de da do das dos em no na nos nas por para pra com sem e ou que se nao sim mais menos muito muita isso isto esse essa este esta aquele aquela ele ela eles elas voce voces eu nos me te lhe seu sua seus suas meu minha nosso nossa ja so tambem como quando onde porque pois mas porem entao ate sobre entre depois antes ainda cada todo toda todos todas tudo ser foi era sao estao tem ter ha vai vou pode podem fica ficam faz fazer fazendo aqui agora algo quem qual quais the of and to in is it that for on with as are this be at by an or from you your i we they have has was will can just'.split(' '));
const LEAD = new Set('a o as os e the and agora now entao so ja bom ok ai dai minha meu nossa nosso my our vamos para pra na no'.split(' '));
const ORD_PT = [['primeir', 1], ['segund', 2], ['terceir', 3], ['quart', 4], ['quint', 5], ['sext', 6], ['setim', 7], ['oitav', 8], ['non', 9], ['decim', 10]];
const ORD_EN = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
const CARD = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const ordinalOf = tok => { if (ORD_EN[tok]) return ORD_EN[tok]; for (const [st, n] of ORD_PT) if (new RegExp(`^${st}[ao]s?$`).test(tok)) return n; const m = /^(\d{1,2})(o|a|º|ª|st|nd|rd|th)$/.exec(tok); return m ? +m[1] : null; };
const cardinalOf = tok => { const m = /^#?(\d{1,2})$/.exec(tok || ''); if (m) return +m[1]; return CARD[tok] ?? null; };
const nounKey = tok => fold(tok).replace(/[^a-z]/g, '').slice(0, 5);
const isNoun = tok => Boolean(tok) && tok.length >= 3 && !STOP.has(tok) && !LEAD.has(tok) && ordinalOf(tok) === null && cardinalOf(tok) === null && !['numero', 'number'].includes(tok);
const DEMONSTRATIVE = new Set('essa esta esse este essas estas esses estes dessa desta desse deste nessa nesta nesse neste aquela aquele this that these those'.split(' '));
const contentStems = text => [...new Set(clean(text).split(' ').filter(w => w.length >= 5 && !STOP.has(w)).map(w => w.slice(0, 6)))];

/** Palavras ({text|word,start,end}) → frases com tempo. Corta em pontuação final, pausa ≥ 0,9 s ou 45 palavras. */
function sentencesOf(words) {
  const out = []; let cur = [];
  const flush = () => { if (cur.length) out.push(cur); cur = []; };
  const ws = (words || []).map(w => ({ text: String(w.text ?? w.word ?? '').trim(), start: +w.start, end: +w.end })).filter(w => w.text && Number.isFinite(w.start) && Number.isFinite(w.end)).sort((a, b) => a.start - b.start);
  ws.forEach((w, i) => {
    if (cur.length && (w.start - ws[i - 1].end >= 0.9 || cur.length >= 45)) flush();
    cur.push(w);
    if (/[.!?]["')\]]?$/.test(w.text)) flush();
  });
  flush();
  return out.map((s, i) => ({ i, text: s.map(w => w.text).join(' ').replace(/\s+([,.;:!?])/g, '$1'), start: r3(s[0].start), end: r3(s[s.length - 1].end), words: s.length }));
}

/** Marcador de capítulo no começo da frase: "a segunda estratégia", "dica número 3", "passo 2", "#4", "third tip". */
function chapterMarker(sentence) {
  const toks = clean(sentence.text).split(' ').slice(0, 7);
  let i = 0; while (i < 3 && LEAD.has(toks[i])) i++;
  const a = toks[i], b = toks[i + 1], c = toks[i + 2];
  if (!a) return null;
  const ord = ordinalOf(a);
  if (ord !== null) return { n: ord, noun: isNoun(b) ? nounKey(b) : null, nounWord: isNoun(b) ? b : null, skip: i + (isNoun(b) ? 2 : 1) };
  if (['numero', 'number'].includes(a) && cardinalOf(b) !== null) return { n: cardinalOf(b), noun: null, nounWord: null, skip: i + 2 };
  if (/^#\d{1,2}$/.test(a)) return { n: cardinalOf(a), noun: null, nounWord: null, skip: i + 1 };
  if (isNoun(a) && ['numero', 'number', 'n'].includes(b) && cardinalOf(c) !== null) return { n: cardinalOf(c), noun: nounKey(a), nounWord: a, skip: i + 3 };
  if (isNoun(a) && /^#?\d{1,2}$/.test(b || '')) return { n: cardinalOf(b), noun: nounKey(a), nounWord: a, skip: i + 2 };
  return null;
}
/** Título provisório do capítulo: o que vem depois do marcador ("… é usar palavras específicas" → "Usar palavras específicas"). */
function chapterTitle(sentence, skip) {
  const raw = sentence.text.split(/\s+/);
  let rest = raw.slice(skip);
  while (rest.length && /^(é|e|eh|is|são|sao|:|-|–|que|ela|ele|voce|você|you|to)$/i.test(fold(rest[0]).replace(/[^a-zé:–-]/g, '') || rest[0])) rest = rest.slice(1);
  const cut = rest.findIndex((w, k) => k >= 2 && (/[,.;:!?]$/.test(w) || (k >= 3 && /^(pra|para|que|porque|quando|because|so|to|that)$/.test(fold(w)))));
  const words = (cut >= 0 ? rest.slice(0, /[,.;:!?]$/.test(rest[cut]) ? cut + 1 : cut) : rest).slice(0, 6);
  const t = words.join(' ').replace(/[,.;:!?]+$/, '');
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

/**
 * Capítulos anunciados na fala (vídeos de lista: "8 estratégias", "3 erros", "5 passos").
 * Uma série precisa de ≥ 3 marcadores crescentes, espaçados e cobrindo boa parte do vídeo — isso separa
 * capítulos de enumerações locais ("o primeiro cenário… o segundo…" dentro de um capítulo).
 */
function detectChapters(sentences, duration) {
  const total = duration || (sentences.length ? sentences[sentences.length - 1].end : 0);
  const cands = sentences.map(s => { const m = chapterMarker(s); return m ? { ...m, start: s.start, sentence: s } : null; }).filter(Boolean);
  const minGap = Math.max(5, total * 0.04);
  let best = null;
  for (const key of [...new Set(cands.map(c => c.noun).filter(Boolean)), null]) {
    const chain = [];
    for (const c of cands) {
      if (key ? c.noun !== key : false) continue;
      const last = chain[chain.length - 1];
      if (!last) { if (c.n <= 2) chain.push(c); continue; }
      if (c.n > last.n && c.n <= last.n + 3 && c.start - last.start >= minGap) chain.push(c);
    }
    // marcadores sem substantivo ("a terceira é…") preenchem números que faltam na série do substantivo
    if (key) for (const c of cands.filter(x => !x.noun)) {
      const prev = [...chain].reverse().find(x => x.start < c.start), next = chain.find(x => x.start > c.start);
      if (prev && c.n > prev.n && (!next || c.n < next.n) && c.start - prev.start >= minGap && (!next || next.start - c.start >= minGap) && !chain.some(x => x.n === c.n)) { chain.push(c); chain.sort((x, y) => x.start - y.start); }
    }
    if (chain.length < 3) continue;
    const span = chain[chain.length - 1].start - chain[0].start;
    if (span < total * 0.35) continue;
    if (!best || chain.length > best.chain.length || (chain.length === best.chain.length && span > best.span)) best = { key, chain, span };
  }
  if (!best) return { found: false, chapters: [], announced: null, missing: [], candidates: cands.length };
  const { key, chain } = best;
  // forma de superfície do substantivo (com acento), como foi dita
  const withNoun = chain.find(c => c.nounWord);
  const nounWord = withNoun ? (withNoun.sentence.text.split(/\s+/).map(w => w.replace(/[^\p{L}]/gu, '')).find(w => nounKey(w) === key) || withNoun.nounWord).toLowerCase() : null;
  // contagem anunciada: "8 estratégias" no começo
  let announced = null;
  if (key) for (const s of sentences.filter(x => x.start < Math.max(60, total * 0.15))) {
    const toks = clean(s.text).split(' ');
    for (let i = 0; i < toks.length; i++) { const n = cardinalOf(toks[i]); if (n >= 2 && n <= 20 && [toks[i + 1], toks[i + 2]].some(t => t && nounKey(t) === key)) { announced = { count: n, at: s.start, text: s.text.slice(0, 160) }; break; } }
    if (announced) break;
  }
  // números que faltam: frase entre os vizinhos que começa citando o substantivo (transcrição errou o ordinal)
  const expected = Math.max(announced?.count || 0, chain[chain.length - 1].n);
  const have = new Map(chain.map(c => [c.n, c]));
  const missing = [];
  for (let n = 1; n <= expected; n++) {
    if (have.has(n)) continue;
    const prev = [...have.values()].filter(c => c.n < n).sort((x, y) => y.n - x.n)[0], next = [...have.values()].filter(c => c.n > n).sort((x, y) => x.n - y.n)[0];
    const lo = (prev ? prev.start + minGap : 0), hi = next ? next.start - minGap : total;
    const guess = key ? sentences.find(s => { if (s.start <= lo || s.start >= hi) return false; const t = clean(s.text).split(' ').slice(0, 5), k = t.findIndex(x => nounKey(x) === key); return k >= 0 && !t.slice(0, k).some(x => DEMONSTRATIVE.has(x)); }) : null;
    if (guess) { const idx = clean(guess.text).split(' ').findIndex(t => nounKey(t) === key); have.set(n, { n, noun: key, start: guess.start, sentence: guess, skip: idx + 1, inferred: true }); }
    else missing.push(n);
  }
  const list = [...have.values()].sort((x, y) => x.n - y.n);
  const chapters = list.map((c, i) => ({ n: c.n, start: c.start, end: r3(list[i + 1]?.start ?? total), title: chapterTitle(c.sentence, c.skip), text: c.sentence.text.slice(0, 200), ...(c.inferred ? { inferred: true } : {}) }));
  return { found: true, noun: nounWord, chapters, announced, missing, candidates: cands.length };
}

const RX_TELL = /\b(explico|mostro|falo|conto|ensino|revelo|vou (te )?(explicar|mostrar|falar|contar|revelar|ensinar|dizer)|i ll (show|explain|tell|reveal|share|cover)|i will (show|explain|tell|reveal|share|cover)|i m going to (show|explain|tell|reveal|share)|gonna (show|tell|explain))\b/;
const RX_DEFER = /\b(depois|mais (pra|para) frente|no final|no fim|daqui a pouco|ja ja|mais tarde|logo mais|later|at the end|in a (minute|moment|bit|second)|coming up|by the end)\b/;
const RX_STAY = /\b(fica ate o (final|fim)|fique ate o (final|fim)|assista ate o (final|fim)|ate o final do video|stick around|stay (till|until|to) the end|keep watching|watch (till|until) the end)\b/;
const RX_CTA = /\b(inscreva|inscrever|se inscreve|link na|link da|link esta|link ta|na descricao|comente|comenta|deixa (um |seu )?comentario|siga|me segue|segue (la|o perfil|a pagina)|baixe|baixa o|acesse (o|a|agora|nosso|nossa|meu|minha)|cliqu?[ea] (aqui|no link|no botao|agora|em saiba)|compre|garanta (o seu|a sua|sua|seu|ja)|me (manda|mande|chama|chame)|manda (uma )?mensagem|chama no|no direct|na dm|ative o sininho|teste gratis|agende|cadastre|subscribe|follow|link in (my |the )?bio|link (is )?in|link s in|in the description|download (it|the|our|now)|sign up|click (the|here|below|on the link)|comment below|dm me|message me|book a|get started|try it|join)\b/;
const RX_GREETING = /^(ola|oi|oie|e ai|eai|fala|salve|bom dia|boa tarde|boa noite|sejam bem|seja bem|bem vindo|bem vinda|hello|hi|hey|what s up|welcome|good morning)\b/;
const RX_SELF_INTRO = /\b(meu nome e|eu sou o|eu sou a|my name is|i m [a-z]+ and)\b/;

function detectOpenLoops(sentences) {
  const loops = [];
  sentences.forEach((s, i) => {
    const t = clean(s.text);
    const stay = RX_STAY.test(t), promise = RX_TELL.test(t) && RX_DEFER.test(t);
    if (!stay && !promise) return;
    const context = `${sentences[i - 1]?.text || ''} ${s.text}`;
    const stems = contentStems(context);
    let best = null;
    for (const later of sentences) {
      if (later.start < s.end + 15) continue;
      const ls = new Set(contentStems(later.text));
      const overlap = stems.filter(k => ls.has(k)).length;
      if (overlap >= 2 && (!best || overlap >= best.overlap)) best = { overlap, at: later.start, text: later.text.slice(0, 160) };
    }
    loops.push({ at: s.start, kind: stay ? 'stay' : 'promise', text: s.text.slice(0, 180), paid: best ? { at: best.at, afterSeconds: r2(best.at - s.start), text: best.text } : null });
  });
  return loops;
}
const detectCtas = sentences => sentences.filter(s => RX_CTA.test(clean(s.text))).map(s => ({ at: s.start, end: s.end, text: s.text.slice(0, 160) }));

/* ------------------------------------------------------------------ imagem: enquadramento e eventos de atenção */
function kfValue(list, t, fallback) {
  if (!Array.isArray(list) || !list.length) return fallback;
  const ks = list.map(k => ({ t: +(k.t ?? k.time), v: +(k.v ?? k.value), e: k.e || k.easing || 'linear' })).filter(k => Number.isFinite(k.t) && Number.isFinite(k.v)).sort((a, b) => a.t - b.t);
  if (!ks.length) return fallback;
  if (t <= ks[0].t) return ks[0].v;
  for (let i = 1; i < ks.length; i++) if (t < ks[i].t) { const a = ks[i - 1], b = ks[i]; return a.e === 'hold' ? a.v : a.v + (b.v - a.v) * ((t - a.t) / Math.max(1e-6, b.t - a.t)); }
  return ks[ks.length - 1].v;
}
const framingAt = (c, t) => ({ scale: kfValue(c.keyframes?.scale, t, c.transform?.scale ?? 1), x: kfValue(c.keyframes?.x, t, c.transform?.x ?? 0), y: kfValue(c.keyframes?.y, t, c.transform?.y ?? 0) });
const framingDiffers = (a, b, W, H) => Math.abs(a.scale - b.scale) / Math.max(0.01, a.scale) >= 0.04 || Math.abs(a.x - b.x) >= 0.02 * W || Math.abs(a.y - b.y) >= 0.02 * H;
function mainTrackId(timeline) { return (timeline.tracks || []).find(t => t.type === 'video' && t.role === 'main')?.id || 'v1'; }
function baseClipsOf(timeline) {
  const main = mainTrackId(timeline);
  return (timeline.clips || []).filter(c => c.trackId === main && !c.disabled && c.type !== 'graphic' && c.type !== 'motion' && c.type !== 'composition' && !c.compositionId && c.duration > 0).sort((a, b) => a.start - b.start);
}
function unionWindows(list) {
  const out = [];
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) { const last = out[out.length - 1]; if (last && a <= last[1] + 0.05) last[1] = Math.max(last[1], b); else out.push([a, b]); }
  return out;
}
/** Janelas de insert: composições, gráficos, efeitos e B-roll por cima da faixa principal. */
function insertWindowsOf(timeline) {
  const tracks = new Map((timeline.tracks || []).map(t => [t.id, t])), main = mainTrackId(timeline);
  const w = (timeline.clips || []).filter(c => {
    if (c.disabled || !(c.duration > 0)) return false;
    const tr = tracks.get(c.trackId);
    if (tr && (tr.type === 'audio' || tr.type === 'caption' || tr.hidden)) return false;
    if (c.type === 'audio' || c.type === 'caption') return false;
    if (c.compositionId || c.type === 'composition' || (c.type === 'graphic' || c.type === 'motion') || c.fx) return true;
    return tr?.type === 'video' && c.trackId !== main && Boolean(c.mediaName); // B-roll
  }).map(c => [c.start, c.start + c.duration]);
  return unionWindows(w);
}

/**
 * Eventos de atenção: o que renova o quadro para o espectador. Corte seco sem mudança de enquadramento
 * (jump cut) é registrado à parte — ele tira a pausa, mas não renova a imagem.
 */
function attentionModel(timeline, events = [], windows = null, opts = {}) {
  const W = timeline.settings?.width || 1920, H = timeline.settings?.height || 1080, total = Math.max(0.01, +timeline.duration || 0);
  const win = windows ? unionWindows(windows.map(w => [w[0], w[1]])) : insertWindowsOf(timeline);
  const list = [];
  const add = (t, type, extra = {}) => { if (Number.isFinite(t) && t >= 0 && t <= total + 0.01) list.push({ t: r3(t), type, ...extra }); };
  const base = baseClipsOf(timeline);
  let cuts = 0, reframes = 0; const jumpCuts = [];
  base.forEach((c, i) => {
    const prev = base[i - 1];
    if (prev && Math.abs(prev.start + prev.duration - c.start) < 0.12) {
      cuts++;
      const jump = opts.footageCuts && Math.abs((prev.inPoint || 0) + prev.duration * (prev.speed || 1) - (c.inPoint || 0)) > 1.5; // material bruto: outro trecho da mesma mídia é outro plano
      const changed = prev.mediaName !== c.mediaName || jump || framingDiffers(framingAt(prev, prev.duration), framingAt(c, 0), W, H);
      if (changed) { reframes++; add(c.start, prev.mediaName !== c.mediaName || jump ? 'media-change' : 'reframe', { clipId: c.id }); }
      else jumpCuts.push({ t: r3(c.start), clipId: c.id });
    }
    // mudanças de enquadramento dentro do clipe (punch-in com hold, início/fim de movimento contínuo)
    const ks = (c.keyframes?.scale || []).map(k => ({ t: +(k.t ?? k.time), v: +(k.v ?? k.value), e: k.e || 'linear' })).filter(k => Number.isFinite(k.t)).sort((a, b) => a.t - b.t);
    for (let k = 1; k < ks.length; k++) {
      const stepped = Math.abs(ks[k].v - ks[k - 1].v) / Math.max(0.01, ks[k - 1].v) >= 0.03;
      if (!stepped || ks[k].t <= 0.05 || ks[k].t >= c.duration - 0.05) { if (stepped && ks[k - 1].e !== 'hold' && ks[k - 1].t > 0.05) add(c.start + ks[k - 1].t, 'camera-move', { clipId: c.id }); continue; }
      add(c.start + (ks[k - 1].e === 'hold' ? ks[k].t : ks[k - 1].t), ks[k - 1].e === 'hold' ? 'reframe' : 'camera-move', { clipId: c.id });
      if (ks[k - 1].e !== 'hold') add(c.start + ks[k].t, 'camera-move', { clipId: c.id });
    }
    const xs = (c.keyframes?.x || []).map(k => ({ t: +(k.t ?? k.time), v: +(k.v ?? k.value), e: k.e || 'linear' })).filter(k => Number.isFinite(k.t)).sort((a, b) => a.t - b.t);
    const frameW = Number(timeline.settings?.width) || 1920;
    for (let k = 1; k < xs.length; k++) {
      if (xs[k - 1].e !== 'hold' || Math.abs(xs[k].v - xs[k - 1].v) < frameW * 0.04 || xs[k].t <= 0.05 || xs[k].t >= c.duration - 0.05) continue;
      if (!list.some(e => e.clipId === c.id && e.type === 'reframe' && Math.abs(e.t - (c.start + xs[k].t)) < 0.05)) add(c.start + xs[k].t, 'reframe', { clipId: c.id });
    }
  });
  for (const [a, b] of win) { add(a, 'insert-in'); if (b < total - 0.05) add(b, 'insert-out'); }
  for (const e of events || []) add(e.t, 'beat', { kind: e.kind, strength: e.strength ?? 0.4, source: e.source, origin: e.origin });
  const tracks = new Map((timeline.tracks || []).map(t => [t.id, t]));
  for (const c of timeline.clips || []) {
    if (c.disabled || tracks.get(c.trackId)?.type === 'caption' || c.type === 'caption') continue;
    if (c.type === 'text' || c.type === 'title') add(c.start, 'text', { clipId: c.id });
  }
  list.sort((a, b) => a.t - b.t);
  // um evento por instante (±0,25 s); beats fortes têm prioridade para descrever o momento
  const merged = [];
  for (const e of list) { const last = merged[merged.length - 1]; if (last && e.t - last.t < 0.25) { last.count = (last.count || 1) + 1; if ((e.strength || 0) > (last.strength || 0)) last.strength = e.strength; } else merged.push({ ...e }); }
  return { events: merged, raw: list, windows: win, base, cuts, reframes, jumpCuts, total, W, H };
}

/* ------------------------------------------------------------------ análise */
function inferFormat(timeline, windows, words) {
  const total = Math.max(1, +timeline.duration || 0);
  const ins = (windows || insertWindowsOf(timeline)).reduce((s, [a, b]) => s + Math.max(0, Math.min(b, total) - Math.max(0, a)), 0) / total;
  const vertical = (timeline.settings?.height || 0) > (timeline.settings?.width || 1);
  const hasBase = baseClipsOf(timeline).length > 0;
  if (ins >= 0.6 || !hasBase) return 'ad';
  if (vertical || total <= 90) return 'short';
  return 'longform';
}
const mergeTargets = (base, over) => { const out = JSON.parse(JSON.stringify(base)); for (const [k, v] of Object.entries(over || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' ? { ...out[k], ...v } : v; return out; };

/**
 * Análise pura: { timeline, words, events, windows, format, targets } → relatório.
 * events: beats visuais (sound-design collectEvents); windows: janelas de insert [[a,b]…] (opcional).
 */
function analyze({ timeline, words = [], events = [], windows = null, format, targets, genre, level, profile, speakers = null } = {}) {
  if (!timeline || !(timeline.duration > 0)) fail('EMPTY_TIMELINE', 'A timeline está vazia: monte a edição antes de auditar a retenção.');
  const prof = profile || (genre ? profileOf(genre, level) || fail('UNKNOWN_GENRE', 'Tipo de vídeo desconhecido.', `genre: use ${genres.GENRE_IDS.join(', ')}`) : null);
  const X = prof?.extra || {};
  const model = attentionModel(timeline, events, windows, { footageCuts: Boolean(X.footageCuts) });
  const total = model.total;
  const fmt = prof ? prof.base : formatKey(format) || inferFormat(timeline, model.windows, words);
  const T = mergeTargets(prof ? prof.targets : FORMATS[fmt], targets);
  if (prof?.speech === 'none') words = [];
  const sents = sentencesOf(words);
  const ws = sents.length ? (words || []).map(w => ({ text: String(w.text ?? w.word ?? ''), start: +w.start, end: +w.end })).filter(w => Number.isFinite(w.start)).sort((a, b) => a.start - b.start) : [];
  const checks = [];
  const check = (id, group, status, message, extra = {}) => checks.push({ id, group, status, message, ...extra });
  const inWindow = t => model.windows.some(([a, b]) => t >= a - 0.05 && t <= b + 0.05);
  const insDur = model.windows.reduce((s, [a, b]) => s + Math.max(0, Math.min(b, total) - Math.max(0, a)), 0);
  const ev = model.events;
  const perMin = (a, b) => { const n = ev.filter(e => e.t >= a && e.t < b).length; return b > a ? r2(n / ((b - a) / 60)) : 0; };

  /* ---- gancho */
  const H = T.hook;
  if (ws.length) {
    const first = ws[0].start;
    check('HOOK_SPEECH_START', 'hook', first <= H.speechStartMax ? 'pass' : 'warn', first <= H.speechStartMax ? `A fala começa em ${r2(first)} s.` : `A fala só começa em ${r2(first)} s: o começo fica mudo de conteúdo (alvo ≤ ${H.speechStartMax} s).`, { measured: r2(first), target: `≤ ${H.speechStartMax}`, timeRange: [0, r2(first)], ...(first > H.speechStartMax ? { fix: { tool: 'timeline_trim_edge', hint: 'Apare o início até ~0,1 s antes da primeira palavra, ou cubra o silêncio com um insert de abertura.' } } : {}) });
    const t0 = clean(sents[0].text);
    const weak = RX_GREETING.test(t0) || RX_SELF_INTRO.test(clean(sents.slice(0, 2).map(s => s.text).join(' ')));
    check('HOOK_OPENER', 'hook', weak ? 'warn' : 'pass', weak ? `A abertura é saudação/apresentação ("${sents[0].text.slice(0, 70)}"). As referências abrem direto na prova, na dor ou na promessa.` : 'A abertura entra direto no assunto (sem saudação).', { timeRange: [sents[0].start, sents[0].end], ...(weak ? { fix: { tool: 'speech_find_edit_candidates', hint: 'Corte a saudação ou mova a frase mais forte (número, promessa, contraste) para o primeiro segundo.' } } : {}) });
    const head = sents.filter(s => s.start < H.promiseWithin);
    const headText = clean(head.map(s => s.text).join(' '));
    const hasNumber = /\b\d/.test(headText) || headText.split(' ').some(t => CARD[t] > 1 || ['mil', 'milhao', 'milhoes', 'bilhao', 'thousand', 'million', 'dobro', 'triplo'].includes(t));
    const hasYou = /\b(voce|voces|seu|sua|seus|suas|te|you|your)\b/.test(headText);
    const hasQuestion = head.some(s => /\?/.test(s.text));
    const signals = [hasNumber && 'número', hasYou && 'fala com o espectador', hasQuestion && 'pergunta'].filter(Boolean);
    check('HOOK_PROMISE', 'hook', signals.length >= 2 || hasNumber ? 'pass' : signals.length ? 'info' : 'warn', signals.length ? `Nos primeiros ${H.promiseWithin} s a fala traz: ${signals.join(', ')}.` : `Nos primeiros ${H.promiseWithin} s não há número, pergunta nem fala direta ao espectador: falta uma promessa concreta.`, { measured: signals, timeRange: [0, H.promiseWithin] });
  } else check('HOOK_SPEECH_START', 'hook', 'na', 'Sem fala transcrita na timeline: os itens de fala não foram avaliados.');
  const opensOnInsert = model.windows.some(([a]) => a <= 0.3);
  const firstVisual = ev.find(e => e.t > 0.15)?.t ?? null;
  const firstOk = opensOnInsert || (firstVisual !== null && firstVisual <= H.firstVisualMax);
  check('HOOK_FIRST_VISUAL', 'hook', firstOk ? 'pass' : 'warn', opensOnInsert ? 'O vídeo abre com um insert (abertura fria), como as referências.' : firstVisual === null ? 'Não há nenhum evento visual além do plano inicial.' : `Primeira mudança visual em ${r2(firstVisual)} s (alvo ≤ ${H.firstVisualMax} s).`, { measured: opensOnInsert ? 0 : firstVisual, target: `≤ ${H.firstVisualMax}`, timeRange: [0, r2(Math.min(total, H.firstVisualMax))], ...(firstOk ? {} : { fix: { tool: fmt === 'ad' ? 'creative_composition' : 'editorial_director', hint: 'Abra com a prova na tela (número, resultado, exemplo) nos primeiros segundos; a referência longa abre com 2,8 s de insert antes do rosto.' } }) });
  const hookN = ev.filter(e => e.t <= Math.min(total, H.window)).length;
  check('HOOK_DENSITY', 'hook', hookN >= H.minEvents ? 'pass' : 'warn', `${hookN} evento(s) visual(is) nos primeiros ${H.window} s (alvo ≥ ${H.minEvents}).`, { measured: hookN, target: `≥ ${H.minEvents}`, timeRange: [0, r2(Math.min(total, H.window))], ...(hookN >= H.minEvents ? {} : { fix: { tool: fmt === 'ad' ? 'creative_composition' : 'retention', action: fmt === 'ad' ? 'events' : 'reframe', hint: 'O começo decide a retenção: varie o enquadramento, mostre o mapa do conteúdo e a evidência cedo.' } }) });
  const onScreen = model.raw.find(e => ['beat', 'text', 'insert-in'].includes(e.type) && e.t <= H.onScreenWithin);
  check('HOOK_ON_SCREEN', 'hook', onScreen || opensOnInsert ? 'pass' : 'info', onScreen || opensOnInsert ? 'A promessa tem reforço visual no começo (texto, gráfico ou insert).' : `Nenhum texto, gráfico ou insert nos primeiros ${H.onScreenWithin} s: a promessa só é ouvida, não vista.`, { timeRange: [0, H.onScreenWithin] });

  /* ---- estrutura */
  const chapters = detectChapters(sents, total);
  if (chapters.found) {
    const marked = chapters.chapters.map(c => ({ ...c, marker: model.raw.find(e => ['beat', 'text', 'insert-in'].includes(e.type) && e.t >= c.start - 1.5 && e.t <= c.start + 4) || null }));
    const n = marked.filter(c => c.marker).length;
    const ok = n / marked.length >= 0.7;
    check('CHAPTER_MARKERS', 'structure', ok ? 'pass' : 'warn', `${n}/${marked.length} capítulos ("${chapters.noun || 'item'}") têm marcador visual na entrada.${ok ? '' : ' A referência reabre o MESMO mapa a cada capítulo: o espectador sabe onde está e quanto falta.'}`, { measured: n, target: `≥ ${Math.ceil(marked.length * 0.7)}`, unmarked: marked.filter(c => !c.marker).map(c => ({ n: c.n, at: c.start, title: c.title })), ...(ok ? {} : { fix: { tool: 'editorial_director', action: 'plan', hint: 'O plano cria a cena "roadmap" (mapa de capítulos) na abertura e um marcador curto em cada capítulo; revise os rótulos com action=edit.' } }) });
    if (chapters.announced) {
      const map = model.raw.find(e => ['beat', 'insert-in', 'text'].includes(e.type) && Math.abs(e.t - chapters.announced.at) <= 6);
      check('CHAPTER_MAP', 'structure', map ? 'pass' : 'info', map ? 'A contagem anunciada tem apoio visual (mapa do conteúdo).' : `A fala anuncia ${chapters.announced.count} itens em ${r2(chapters.announced.at)} s sem mostrar o mapa do conteúdo.`, { timeRange: [r2(chapters.announced.at), r2(chapters.announced.at + 6)] });
      if (chapters.announced.count !== chapters.chapters.length) check('CHAPTER_COUNT', 'structure', 'info', `A fala anuncia ${chapters.announced.count} e ${chapters.chapters.length} marcadores foram encontrados${chapters.missing.length ? ` (faltam: ${chapters.missing.join(', ')})` : ''}. Confira a transcrição nesses pontos.`);
    }
    if (chapters.chapters.some(c => c.inferred)) check('CHAPTER_INFERRED', 'structure', 'info', `Capítulo(s) ${chapters.chapters.filter(c => c.inferred).map(c => c.n).join(', ')} inferido(s) pela posição: o ordinal não foi reconhecido na transcrição. Corrija a transcrição nesses pontos.`, { agentHint: 'media_correct_transcript corrige o ordinal na transcrição.' });
  }
  const loops = detectOpenLoops(sents);
  for (const l of loops.filter(x => x.kind === 'promise' && !x.paid)) check('OPEN_LOOP_UNPAID', 'structure', 'warn', `Promessa aberta em ${r2(l.at)} s ("${l.text.slice(0, 80)}") sem pagamento identificado depois. Promessa não cumprida custa confiança.`, { timeRange: [r2(l.at), r2(l.at + 4)] });
  if (fmt === 'longform' && total >= 240 && sents.length) {
    const paid = loops.filter(l => l.paid && l.paid.afterSeconds >= 30);
    check('OPEN_LOOP', 'structure', paid.length ? 'pass' : 'info', paid.length ? `Promessa plantada em ${r2(paid[0].at)} s e paga ${Math.round(paid[0].paid.afterSeconds)} s depois: motivo para ficar.` : 'Nenhuma promessa aberta (algo anunciado cedo e entregue no fim). A referência planta uma no primeiro terço e paga na última frase.');
  }
  const ctas = detectCtas(sents);
  const lastWordEnd = ws.length ? ws[ws.length - 1].end : null;
  if (sents.length) {
    const C = T.cta, lastCta = ctas[ctas.length - 1];
    if (!lastCta) check('CTA', 'structure', fmt === 'ad' ? 'warn' : 'info', 'Nenhuma chamada para ação reconhecida na fala. A peça termina sem dizer ao espectador o que fazer.', fmt === 'ad' ? { fix: { tool: 'voice_narration', hint: 'Feche com uma ação única e concreta e mostre-a na tela (gesto/clique sobre o destino).' } } : {});
    else {
      const late = lastCta.at >= total * (1 - C.lastShare);
      check('CTA', 'structure', late ? 'pass' : 'info', late ? `CTA no fim (${r2(lastCta.at)} s de ${r2(total)} s).` : `O último CTA está em ${r2(lastCta.at)} s (${Math.round(lastCta.at / total * 100)}% do vídeo); depois dele ainda há ${r2(total - lastCta.end)} s.`, { timeRange: [r2(lastCta.at), r2(lastCta.end)] });
      const early = ctas.filter(c => c.at < total * 0.3 && c !== lastCta);
      if (fmt === 'longform' && early.length) check('CTA_EARLY', 'structure', 'info', `CTA no primeiro terço (${early.map(c => r2(c.at)).join(', ')} s): pedir antes de entregar valor costuma custar retenção; mantenha curto.`);
      if (fmt === 'ad' && C.minSeconds && total - lastCta.at < C.minSeconds) check('CTA_SHORT', 'structure', 'warn', `O CTA final tem só ${r2(total - lastCta.at)} s de tela (alvo ≥ ${C.minSeconds} s para ler e agir).`, { timeRange: [r2(lastCta.at), r2(total)] });
    }
    if (lastWordEnd !== null) {
      const tail = total - lastWordEnd;
      check('DEAD_TAIL', 'structure', tail <= C.maxTail ? 'pass' : 'warn', tail <= C.maxTail ? `O vídeo termina ${r2(tail)} s depois da última palavra.` : `${r2(tail)} s sem fala no fim (alvo ≤ ${C.maxTail} s): encerramento longo derruba a retenção final.`, { measured: r2(tail), target: `≤ ${C.maxTail}`, timeRange: [r2(lastWordEnd), r2(total)], ...(tail <= C.maxTail ? {} : { fix: { tool: 'timeline_trim_edge', hint: 'Termine logo após o CTA; sem vinheta longa nem tela parada.' } }) });
    }
  }

  /* ---- ritmo */
  const P = T.pace;
  const openEnd = Math.min(total, Math.max(P.openingSeconds, total * 0.12));
  const opening = perMin(0, openEnd), body = total > openEnd + 20 ? perMin(openEnd, total) : null;
  if (total >= 20) {
    const dense = opening >= P.openingPerMin;
    check('PACE_OPENING', 'pacing', dense ? 'pass' : 'warn', `Abertura (0–${r2(openEnd)} s): ${opening} eventos visuais/min (alvo ≥ ${P.openingPerMin}).`, { measured: opening, target: `≥ ${P.openingPerMin}`, timeRange: [0, r2(openEnd)], ...(dense ? {} : { fix: { tool: fmt === 'ad' ? 'creative_composition' : 'editorial_director', hint: 'Concentre inserts, evidências e reenquadramentos no começo: é onde a maior parte do público decide ficar.' } }) });
    if (body !== null) {
      check('PACE_BODY', 'pacing', body >= P.bodyPerMin ? 'pass' : 'warn', `Corpo: ${body} eventos visuais/min (alvo ≥ ${P.bodyPerMin}).`, { measured: body, target: `≥ ${P.bodyPerMin}`, timeRange: [r2(openEnd), r2(total)] });
      if (P.frontLoad > 1) check('PACE_FRONT_LOAD', 'pacing', opening >= body * P.frontLoad ? 'pass' : 'info', opening >= body * P.frontLoad ? `Ritmo concentrado no começo (${opening}/min contra ${body}/min no corpo).` : `A abertura (${opening}/min) não é mais densa que o corpo (${body}/min). Na referência o primeiro minuto tem ~2,7× o ritmo do corpo.`, { measured: body ? r2(opening / Math.max(0.01, body)) : null, target: `≥ ${P.frontLoad}` });
    }
  }
  // trechos da base sem nenhum evento (fora de inserts)
  const stops = [0, ...ev.map(e => e.t), total].sort((a, b) => a - b);
  const still = [];
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i];
    if (b - a <= P.maxStaticBase) continue;
    const mid = (a + b) / 2;
    if (inWindow(mid) && inWindow(a + 0.3) && inWindow(b - 0.3)) continue; // dentro de insert: tratado em INSERT_STILL
    still.push({ start: r2(a), end: r2(b), seconds: r2(b - a) });
  }
  if (model.base.length) check('STATIC_BASE', 'pacing', still.length ? 'warn' : 'pass', still.length ? `${still.length} trecho(s) do plano base com mais de ${P.maxStaticBase} s sem nenhuma mudança (maior: ${Math.max(...still.map(s => s.seconds))} s). Na referência o maior é 24,8 s.` : `Nenhum trecho do plano base passa de ${P.maxStaticBase} s sem mudança.`, { measured: still.length ? Math.max(...still.map(s => s.seconds)) : null, target: `≤ ${P.maxStaticBase}`, ranges: still.slice(0, 12), ...(still.length ? { fix: { tool: 'retention', action: 'reframe', hint: 'Reenquadre (punch-in em corte ou em começo de frase), adicione palavra-chave na tela ou um insert curto.' } } : {}) });
  // blocos seguidos de apresentador e inserts longos
  const baseRuns = [];
  { let cursor = 0; for (const [a, b] of model.windows) { if (a - cursor > 0.2) baseRuns.push([cursor, a]); cursor = Math.max(cursor, b); } if (total - cursor > 0.2) baseRuns.push([cursor, total]); }
  if (model.base.length && fmt !== 'ad') {
    const long = baseRuns.filter(([a, b]) => b - a > P.maxBaseRun).map(([a, b]) => ({ start: r2(a), end: r2(b), seconds: r2(b - a) }));
    check('BASE_RUN', 'pacing', long.length ? 'info' : 'pass', long.length ? `${long.length} bloco(s) de apresentador com mais de ${P.maxBaseRun} s sem insert (maior: ${Math.max(...long.map(s => s.seconds))} s; referência: máx. 40 s, mediana 8 s).` : `Nenhum bloco de apresentador passa de ${P.maxBaseRun} s sem insert.`, { ranges: long.slice(0, 10) });
    const share = insDur / total;
    const [lo, hi] = P.insertShare;
    check('INSERT_SHARE', 'pacing', share >= lo && share <= hi ? 'pass' : 'info', `Inserts ocupam ${Math.round(share * 100)}% do vídeo (faixa ${Math.round(lo * 100)}–${Math.round(hi * 100)}%; referência 43%).${share < lo ? ' Quase só apresentador: faltam cenas que mostrem a explicação.' : share > hi ? ' O apresentador quase não volta: ele é o eixo de confiança entre os inserts.' : ''}`, { measured: r2(share), target: `${lo}–${hi}` });
    const longIns = model.windows.filter(([a, b]) => b - a > P.maxInsert).map(([a, b]) => ({ start: r2(a), end: r2(b), seconds: r2(b - a) }));
    if (longIns.length) check('INSERT_LONG', 'pacing', 'info', `${longIns.length} insert(s) com mais de ${P.maxInsert} s seguidos (referência: máx. 41 s, mediana 5 s). Volte ao apresentador entre as ideias.`, { ranges: longIns });
  }
  // inserts parados (só avaliável quando os beats internos são conhecidos)
  const stillIns = [];
  for (const [a, b] of model.windows) {
    const inner = model.raw.filter(e => e.type === 'beat' && e.t >= a - 0.05 && e.t <= b + 0.05);
    const known = inner.some(e => e.origin || ['scene', 'fx', 'graphic', 'text'].includes(e.source));
    if (!known || b - a < P.insertStill * 1.5) continue;
    const pts = [a, ...inner.map(e => e.t), b].sort((x, y) => x - y);
    for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > P.insertStill) stillIns.push({ start: r2(pts[i - 1]), end: r2(pts[i]), seconds: r2(pts[i] - pts[i - 1]) });
  }
  if (model.windows.length) check('INSERT_STILL', 'pacing', stillIns.length ? (fmt === 'ad' ? 'warn' : 'info') : 'pass', stillIns.length ? `${stillIns.length} trecho(s) de insert com mais de ${P.insertStill} s sem nenhum beat (maior: ${Math.max(...stillIns.map(s => s.seconds))} s). Insert é construído em estados; quadro parado vira slide.` : 'Os inserts com beats conhecidos não ficam parados.', { ranges: stillIns.slice(0, 10), ...(stillIns.length ? { fix: { tool: 'creative_composition', action: 'events', hint: 'Divida a ideia em estados (entra → constrói → contrasta → conclui) e declare os beats.' } } : {}) });
  // jump cuts sem reenquadramento
  if (model.cuts >= 8 && T.reframeShare > 0) {
    const share = model.reframes / model.cuts;
    check('REFRAME_VARIETY', 'pacing', share >= T.reframeShare ? 'pass' : 'warn', `${model.reframes}/${model.cuts} cortes do apresentador mudam o enquadramento (${Math.round(share * 100)}%; alvo ≥ ${Math.round(T.reframeShare * 100)}%). ${share >= T.reframeShare ? '' : 'Na referência o enquadramento alterna a cada ~5 s: o corte seco vira ritmo, não defeito.'}`.trim(), { measured: r2(share), target: `≥ ${T.reframeShare}`, ...(share >= T.reframeShare ? {} : { fix: { tool: 'retention', action: 'reframe', hint: 'Alterna plano aberto e punch-in (1,10–1,18×) nos cortes, respeitando um tempo mínimo por enquadramento.' } }) });
  }
  // cadência de cenas (peças motion)
  let scenes = null;
  if (fmt === 'ad') {
    const S = T.scenes;
    const bounds = new Set([0, total]);
    const tracks = new Map((timeline.tracks || []).map(t => [t.id, t]));
    for (const c of timeline.clips || []) { if (c.disabled || !(c.compositionId || c.type === 'composition' || (c.type === 'graphic' || c.type === 'motion'))) continue; if (tracks.get(c.trackId)?.type === 'audio') continue; bounds.add(r2(c.start)); bounds.add(r2(Math.min(total, c.start + c.duration))); }
    for (const e of model.raw) if (e.type === 'beat' && e.kind === 'swap') bounds.add(r2(e.t));
    const pts = [...bounds].filter(t => t >= 0 && t <= total).sort((a, b) => a - b);
    const durs = []; for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > 0.3) durs.push(r2(pts[i] - pts[i - 1]));
    const sorted = [...durs].sort((a, b) => a - b);
    scenes = { count: durs.length, median: quantile(sorted, 0.5), max: sorted[sorted.length - 1] ?? null };
    const beats = model.raw.filter(e => e.type === 'beat');
    const known = beats.some(e => e.origin || e.source !== 'composition');
    const compCount = (timeline.clips || []).filter(c => !c.disabled && (c.compositionId || c.type === 'composition')).length, hasSwap = model.raw.some(e => e.type === 'beat' && e.kind === 'swap');
    if ((durs.length <= 1 || (compCount <= 1 && !hasSwap)) && total > S.max) check('SCENE_CADENCE', 'pacing', 'info', `A peça é uma cena única de ${r2(total)} s para a auditoria. Divida a animação em cenas para medir a cadência; a referência tem 13 cenas em 32 s.`, { fix: { tool: 'creative_composition', action: 'events' }, agentHint: 'Declare as trocas de cena com creative_composition action=events (kind=swap).' });
    else {
      const bad = scenes.median > S.medianMax || scenes.max > S.max;
      check('SCENE_CADENCE', 'pacing', bad ? 'warn' : 'pass', `${scenes.count} cenas, mediana ${scenes.median} s, maior ${scenes.max} s (alvo: mediana ≤ ${S.medianMax} s, maior ≤ ${S.max} s; referência: mediana 1,7 s, maior 6,25 s com sub-beats a cada ~1 s).`, { measured: scenes, target: `mediana ≤ ${S.medianMax}, máx ≤ ${S.max}` });
    }
    if (known) { const rate = r2(beats.length / total); check('BEAT_DENSITY', 'pacing', rate >= S.beatsPerSecond ? 'pass' : 'warn', `${rate} beats visuais/s (alvo ≥ ${S.beatsPerSecond}; referência ≈ 0,7–1/s).`, { measured: rate, target: `≥ ${S.beatsPerSecond}` }); }
    if (ws.length && known) {
      const strong = beats.filter(e => (e.strength ?? 0.4) >= 0.45);
      if (strong.length >= 4) { const hit = strong.filter(e => ws.some(w => Math.abs(w.start - e.t) <= 0.25)).length; const share = r2(hit / strong.length); check('WORD_SYNC', 'pacing', share >= 0.5 ? 'pass' : 'info', `${Math.round(share * 100)}% dos beats fortes caem no começo de uma palavra (±0,25 s). A referência anima cada cena NA palavra que a nomeia (kit: cue/speechTimes).`, { measured: share, target: '≥ 0.5' }); }
    }
  }

  /* ---- fala */
  let speech = null;
  if (ws.length >= 8) {
    const S = T.speech;
    const spoken = ws.reduce((s, w) => s + Math.max(0, w.end - w.start), 0);
    const span = Math.max(1, ws[ws.length - 1].end - ws[0].start);
    const wpm = Math.round(ws.length / (span / 60));
    const pauses = []; for (let i = 1; i < ws.length; i++) { const g = ws[i].start - ws[i - 1].end; if (g > S.maxPause) pauses.push({ at: r2(ws[i - 1].end), seconds: r2(g), covered: inWindow(ws[i - 1].end + g / 2) }); }
    const bare = pauses.filter(p => !p.covered);
    speech = { words: ws.length, wordsPerMinute: wpm, speechCoverage: r2(spoken / total), pausesOverLimit: pauses.length, uncoveredPauses: bare.length };
    check('SPEECH_PACE', 'speech', wpm >= S.wpm[0] && wpm <= S.wpm[1] ? 'pass' : 'info', `${wpm} palavras/min (faixa ${S.wpm[0]}–${S.wpm[1]}; referência ${fmt === 'ad' ? 140 : 208}).${wpm < S.wpm[0] ? ' Fala lenta para o formato: tire pausas e hesitações.' : wpm > S.wpm[1] ? ' Fala muito rápida: o texto na tela precisa de tempo de leitura.' : ''}`, { measured: wpm, target: `${S.wpm[0]}–${S.wpm[1]}`, ...(wpm < S.wpm[0] && fmt !== 'ad' ? { fix: { tool: 'editorial_director', action: 'rough-cut' } } : {}) });
    const rate = bare.length / (total / 60);
    check('DEAD_AIR', 'speech', rate <= S.pausesPerMin ? 'pass' : 'warn', bare.length ? `${bare.length} pausa(s) de fala acima de ${S.maxPause} s sem insert por cima (${r2(rate)}/min; alvo ≤ ${S.pausesPerMin}/min). A referência longa não tem nenhuma pausa acima de 0,6 s.` : `Sem pausas de fala acima de ${S.maxPause} s descobertas.`, { measured: bare.length, target: `≤ ${S.pausesPerMin}/min`, ranges: bare.slice(0, 10).map(p => ({ start: p.at, end: r2(p.at + p.seconds), seconds: p.seconds })), ...(rate > S.pausesPerMin ? { fix: { tool: 'editorial_director', action: 'rough-cut', hint: 'Corte natural: remove pausas longas e retomadas.' } } : {}) });
  }

  /* ---- checagens próprias do gênero */
  const tracksById = new Map((timeline.tracks || []).map(t => [t.id, t]));
  let shots = null, beatSync = null;
  if (X.shotLength || X.beatSync !== undefined) {
    // planos: clipes da base; continuação da mesma mídia sem salto conta como um plano só
    const list = [];
    model.base.forEach((c, i) => { const p = model.base[i - 1]; const cont = p && Math.abs(p.start + p.duration - c.start) < 0.12 && p.mediaName === c.mediaName && Math.abs((p.inPoint || 0) + p.duration * (p.speed || 1) - (c.inPoint || 0)) < 0.15; if (cont) list[list.length - 1].end = c.start + c.duration; else list.push({ start: c.start, end: c.start + c.duration }); });
    const durs = list.map(s => r2(s.end - s.start)).filter(d => d > 0.08), sorted = [...durs].sort((a, b) => a - b);
    shots = { count: durs.length, median: quantile(sorted, 0.5), shortest: sorted[0] ?? null, longest: sorted[sorted.length - 1] ?? null, cuts: list.slice(1).map(s => r3(s.start)) };
    if (X.shotLength && durs.length >= 4) {
      const [lo, hi] = X.shotLength, ok = shots.median >= lo && shots.median <= hi;
      check('SHOT_LENGTH', 'pacing', ok ? 'pass' : 'warn', `${shots.count} planos, mediana ${shots.median} s (faixa do gênero: ${lo}–${hi} s; menor ${shots.shortest} s, maior ${shots.longest} s).${ok ? '' : shots.median > hi ? ' Planos longos demais para o gênero: corte no movimento e reduza cada plano ao seu melhor trecho.' : ' Planos curtos demais para o gênero: a imagem não chega a ser lida. Deixe os planos respirarem.'}`, { measured: shots.median, target: `${lo}–${hi}` });
      const mean = durs.reduce((a, b) => a + b, 0) / durs.length, sd = Math.sqrt(durs.reduce((a, b) => a + (b - mean) ** 2, 0) / durs.length);
      if (durs.length >= 8) check('SHOT_VARIETY', 'pacing', sd / mean >= 0.18 ? 'pass' : 'info', sd / mean >= 0.18 ? 'A duração dos planos varia (ritmo com dinâmica).' : `Quase todos os planos têm a mesma duração (~${r2(mean)} s): metrônomo. Alongue os planos fortes e encurte na subida da música.`, { measured: r2(sd / mean), target: '≥ 0.18' });
    }
    if (X.beatSync !== undefined && shots.cuts.length >= 3) {
      const grid = timeline.settings?.beatGrid, marks = (timeline.markers || []).filter(m => m.category === 'beat' || /^beat\b/i.test(String(m.label || ''))).map(m => +m.time).filter(Number.isFinite);
      const beatLen = grid?.bpm > 0 ? 60 / grid.bpm : null;
      const { nearestBeat } = require('../audio/beat-track');
      // grade regular (bpm + fase) ou, em trilha de andamento variável, a lista de batidas medidas
      const dist = t => beatLen ? Math.abs(nearestBeat(grid, t).time - t) : marks.length ? Math.min(...marks.map(m => Math.abs(m - t))) : null;
      if (!beatLen && marks.length < 4) check('BEAT_SYNC', 'pacing', X.beatSync >= 0.5 ? 'warn' : 'info', 'Sem grade de batidas na timeline: não dá para conferir se os cortes caem na música. Neste gênero o corte fora da batida é o defeito mais visível.', { fix: { tool: 'montage', action: 'grid', hint: 'montage action=grid detecta o BPM da trilha e grava a grade; action=build monta os planos nela.' } });
      else {
        const tol = Math.min(0.09, (beatLen || 0.5) * 0.2), on = shots.cuts.filter(t => dist(t) <= tol).length, share = r2(on / shots.cuts.length);
        beatSync = { cuts: shots.cuts.length, onBeat: on, share, bpm: grid?.bpm || null, tolerance: r3(tol), ...(grid?.times ? { variableTempo: true } : {}) };
        const ok = share >= X.beatSync;
        check('BEAT_SYNC', 'pacing', ok ? 'pass' : X.beatSync >= 0.5 ? 'warn' : 'info', `${on}/${shots.cuts.length} cortes caem numa batida (±${Math.round(tol * 1000)} ms${grid?.bpm ? `, ${grid.bpm} BPM` : ''}); alvo ≥ ${Math.round(X.beatSync * 100)}%.${ok ? '' : ' Leve os cortes para a batida ou remonte os planos na grade da música.'}`, { measured: share, target: `≥ ${X.beatSync}`, ...(ok ? {} : { fix: { tool: 'montage', action: 'snap' }, agentHint: 'montage action=snap move os cortes para a grade; action=build remonta os planos nela.' }) });
      }
    }
  }
  if (X.focusZoom && model.base.length) {
    const ids = new Set(model.raw.filter(e => ['reframe', 'camera-move'].includes(e.type) && e.clipId).map(e => e.clipId));
    for (const c of model.base) if (c.cameraMove || Math.abs((c.transform?.scale ?? 1) - 1) > 0.03 || c.keyframes?.scale?.length) ids.add(c.id);
    const baseSec = model.base.reduce((s, c) => s + c.duration, 0), rate = r2(ids.size / Math.max(0.25, baseSec / 60)), ok = rate >= X.focusZoom;
    check('FOCUS_ZOOM', 'pacing', ok ? 'pass' : 'warn', `${ids.size} aproximação(ões) na tela em ${r2(baseSec / 60)} min (${rate}/min; alvo ≥ ${X.focusZoom}/min).${ok ? '' : ' Tela inteira o tempo todo não se lê no celular: aproxime na região citada a cada ação e volte ao contexto.'}`, { measured: rate, target: `≥ ${X.focusZoom}`, ...(ok ? {} : { fix: { tool: 'timeline_apply_operations', hint: 'applyCameraMove preset=focus (ou keyframes de scale/x/y) na região da ação; media_semantics / creative_review regions ajudam a achar a região.' } }) });
  }
  if (X.speakerId) {
    const until = Math.max(30, total * 0.25);
    const id = (timeline.clips || []).find(c => !c.disabled && c.start <= until && !['audio', 'caption'].includes(tracksById.get(c.trackId)?.type) && /lower|nome|name|identif|speaker|cargo/i.test(JSON.stringify([c.type, c.component, c.preset, c.role, c.label, c.style?.preset, c.params?.role, c.params?.name])));
    check('SPEAKER_ID', 'structure', id ? 'pass' : 'info', id ? 'Quem fala é identificado no começo (nome/cargo na tela).' : `Nenhuma identificação de quem fala nos primeiros ${Math.round(until)} s. Neste gênero o espectador precisa saber quem é a pessoa para dar peso ao que ela diz.`, { timeRange: [0, r2(Math.min(total, until))], ...(id ? {} : { fix: { tool: 'graphics_add', hint: 'component lower-third com nome e cargo na primeira fala de cada pessoa.' } }) });
  }
  // quem fala × enquadramento: só com dois ou mais falantes detectados (speakers action=detect)
  let speakerFraming = null;
  if (speakers && prof && prof.level !== 'clean' && (prof.family === 'conversation' || X.speakerId)) {
    const ids = [...new Set((speakers.turns || []).map(t => t.speaker))];
    if (!speakers.detected) check('SPEAKER_FRAMING', 'pacing', 'info', 'Falantes ainda não detectados nesta gravação: não dá para conferir se o enquadramento acompanha quem fala.', { fix: { tool: 'speakers', action: 'detect', hint: 'speakers action=detect separa as vozes, acha o rosto de cada uma e devolve os turnos; action=frame enquadra por pessoa.' } });
    else if (ids.length >= 2) {
      const holdT = Math.max(2.5, P.minFramingHold || 2.5), vertical = (timeline.settings?.height || 0) > (timeline.settings?.width || 1);
      const long = speakers.turns.filter((t, i, a) => t.end - t.start >= holdT && (i === 0 || a[i - 1].speaker !== t.speaker || t.start - a[i - 1].end > 1.5));
      const changes = model.raw.filter(e => ['reframe', 'media-change', 'camera-move', 'cut'].includes(e.type)).map(e => e.t);
      const framed = long.filter(t => t.start < 0.8 || changes.some(c => Math.abs(c - t.start) <= 0.8));
      const share = long.length ? r2(framed.length / long.length) : null;
      speakerFraming = { speakers: ids.length, longTurns: long.length, framed: framed.length, share, minTurn: r2(holdT), withFace: speakers.withFace };
      if (long.length >= 2) {
        const ok = share >= 0.5, hard = vertical && speakers.withFace >= 2;
        check('SPEAKER_FRAMING', 'pacing', ok ? 'pass' : hard ? 'warn' : 'info', `${framed.length}/${long.length} falas longas (≥ ${r2(holdT)} s) começam com troca de enquadramento (${ids.length} falantes).${ok ? '' : hard ? ' No vertical, quem fala fica fora do centro (ou fora do quadro) quando o recorte não acompanha a pessoa.' : ' A câmera parada no plano aberto durante uma fala longa deixa a conversa sem direção: vá para quem fala e volte ao aberto nas trocas rápidas.'}`, { measured: share, target: '≥ 0.5', ...(ok ? {} : { fix: { tool: 'speakers', action: 'frame', hint: 'speakers action=frame (dryRun=true mostra o plano): individual nas falas longas, aberto nas trocas rápidas.' }, timeRange: [long.find(t => !framed.includes(t)).start, long.find(t => !framed.includes(t)).end] }) });
      }
    }
  }
  /* ---- escopo do gênero e do nível: o que não se aplica sai da conta; o que é pista deixa de reprovar */
  if (prof) {
    const craft = prof.basis !== 'measured';
    for (const c of checks) {
      if (craft) { const m = c.message.replace(/;\s*refer[êe]ncia[^)]*\)/gi, ')').replace(/\s*\((?:[^()]*\b)?refer[êe]ncias?\b[^()]*\)/gi, '').replace(/(?:^|(?<=[.!?:])\s+)[^.!?]*\brefer[êe]ncias?\b[^.!?]*[.!?]/gi, '').trim(); if (m.length >= 12) c.message = m; }
      if (prof.skip[c.id]) { c.was = c.status; c.status = 'na'; c.message = `(${prof.skip[c.id]}) ${c.message}`; delete c.fix; }
      else if (prof.soften[c.id] && c.status === 'warn') { c.was = 'warn'; c.status = 'info'; c.softened = prof.soften[c.id]; }
    }
  }
  const order = { warn: 0, info: 1, pass: 2, na: 3 };
  const warns = checks.filter(c => c.status === 'warn');
  return {
    ok: true, format: fmt, formatLabel: prof ? prof.label : FORMATS[fmt].label, duration: r2(total),
    // targetBasis é texto para quem edita; o caminho de ferramenta (e os campos calibrados) vai em agentHint
    ...(prof ? { genre: prof.genre, level: prof.level, levelLabel: prof.levelLabel, staysFor: prof.staysFor,
      targetBasis: prof.basis === 'measured' ? 'medido em referência' : prof.basis === 'calibrated' ? `calibrado pela referência do projeto (${prof.calibration?.source?.name || 'referência'}); o resto é convenção de ofício` : 'convenção de ofício; dá para calibrar com um vídeo de referência seu',
      ...(prof.basis === 'measured' ? {} : { agentHint: prof.basis === 'calibrated' ? `Campos calibrados: ${(prof.calibration?.fields || []).join(', ')}.` : 'edit_brief action=calibrate mede uma referência do usuário e ajusta estes alvos.' }) } : {}),
    verdict: warns.length ? 'needs-work' : 'ready',
    summary: { pass: checks.filter(c => c.status === 'pass').length, warn: warns.length, info: checks.filter(c => c.status === 'info').length },
    measured: {
      visualEvents: ev.length, eventsPerMinute: r2(ev.length / (total / 60)), openingPerMinute: opening, bodyPerMinute: body,
      insertShare: r2(insDur / total), inserts: model.windows.length, baseCuts: model.cuts, reframedCuts: model.reframes, plainJumpCuts: model.jumpCuts.length,
      longestStaticBase: still.length ? Math.max(...still.map(s => s.seconds)) : null, scenes, speech, ...(shots ? { shots: { count: shots.count, median: shots.median, shortest: shots.shortest, longest: shots.longest } } : {}), ...(beatSync ? { beatSync } : {})
    },
    structure: {
      chapters: chapters.found ? { noun: chapters.noun, count: chapters.chapters.length, announced: chapters.announced, missing: chapters.missing, list: chapters.chapters.map(c => ({ n: c.n, start: c.start, title: c.title, inferred: c.inferred })) } : null,
      openLoops: loops, ctas
    },
    checks: checks.sort((a, b) => order[a.status] - order[b.status]),
    topFixes: warns.filter(c => c.fix).slice(0, 5).map(c => ({ check: c.id, ...c.fix })),
    targets: T, reference: prof && prof.basis !== 'measured' ? null : REFERENCE[fmt === 'short' ? 'longform' : fmt],
    notJudged: 'Não prevê retenção real nem julga a qualidade da ideia: confirma se os mecanismos de retenção medidos nas referências existem nesta edição. Veja os quadros e escute antes de aprovar.'
  };
}

/* ------------------------------------------------------------------ roteiro: estrutura e checagem */
const BLUEPRINTS = {
  ad: [
    ['hook', 0, 0.05, 'Gancho', 'Pergunta ou afirmação direta ao espectador, no máximo ~8 palavras. Sem saudação.', 'A prova já na tela em 0,5 s (o resultado, o produto, os exemplos). O primeiro quadro nunca é vazio.', 'pop/whoosh curto na entrada de cada elemento'],
    ['stakes', 0.05, 0.21, 'Resultado em jogo', 'O que quem já resolveu isso ganha, com um número concreto e real.', 'Os objetos do gancho permanecem e viram o diagrama do resultado; número que cresce e assenta na cor de ênfase.', 'ticks do contador, impacto no número final'],
    ['objection', 0.21, 0.32, 'Objeção derrubada', 'O "sem precisar de…" que remove a barreira que o espectador imagina.', 'Os símbolos da barreira aparecem e são dispensados por um gesto (cursor, risco, queda).', 'cliques e um whoosh de saída'],
    ['interrupt', 0.32, 0.37, 'Quebra de padrão', 'Uma frase curta de reação ("isso mesmo").', 'Troca total de enquadramento: personagem, close ou cor invertida por ~1,5 s.', 'sting curto'],
    ['solution', 0.37, 0.46, 'Solução revelada', 'O nome da solução, dito uma vez.', 'A marca entra, assenta com overshoot e se combina com o que o espectador já conhece.', 'riser → impacto; trilha some ~0,3 s antes'],
    ['how', 0.46, 0.72, 'Como funciona', 'Três a cinco passos em verbos, um por oração.', 'UMA cena que se constrói passo a passo, com indicador de progresso; cada passo entra na palavra que o nomeia.', 'um som por passo, crescendo'],
    ['ease', 0.72, 0.78, 'Facilidade', 'O que o espectador faz enquanto isso (quase nada).', 'Contraste calmo: cena simples, um movimento só.', 'respiro: trilha em primeiro plano'],
    ['payoff', 0.78, 0.85, 'Resultado pronto', 'O que sai no fim, pronto para usar.', 'O resultado sai de dentro do processo (objeto surge, assenta, ganha selo).', 'impacto + chime'],
    ['twist', 0.85, 0.95, 'Virada', 'A prova final: a própria peça, um número real, um antes/depois.', 'Retoma uma cena anterior dentro de uma moldura (callback) — recompensa quem assistiu até aqui.', 'riser curto'],
    ['cta', 0.95, 1, 'CTA', 'Uma ação única e concreta.', 'O destino na tela e o gesto de agir (cursor clica). O último quadro volta ao fundo do primeiro para o loop.', 'clique + nota final']
  ],
  short: [
    ['hook', 0, 0.08, 'Gancho', 'A frase mais forte primeiro: resultado, erro comum ou pergunta. Sem saudação.', 'Texto grande com a promessa em até 1 s; rosto em close.', 'impacto na primeira palavra-chave'],
    ['context', 0.08, 0.2, 'Por que importa', 'Uma frase de contexto ou credencial.', 'Evidência real (print, número, exemplo) por cima do apresentador.', 'whoosh na entrada'],
    ['points', 0.2, 0.8, 'Entrega', 'Dois a quatro pontos, cada um em uma frase curta, numerados na fala.', 'Um marcador numerado por ponto + uma imagem que o mostra; reenquadre a cada frase.', 'pop por marcador'],
    ['payoff', 0.8, 0.92, 'Fecho', 'A conclusão que amarra os pontos.', 'Palavra-chave final na tela.', 'impacto'],
    ['cta', 0.92, 1, 'CTA ou loop', 'Ação curta, ou a última frase emenda na primeira.', 'Destino na tela; último quadro compatível com o primeiro.', 'clique']
  ],
  longform: [
    ['cold-open', 0, 0, 'Abertura fria', '(sem fala própria: a primeira frase já corre por baixo)', 'Dois a três segundos de prova em tela cheia antes do rosto: número que cresce, resultado, exemplos reais.', 'riser curto → impacto'],
    ['hook', 0, 0, 'Gancho', 'Credencial em uma oração → o que isso teria poupado ao espectador → promessa com número ("N estratégias") → o que contraria o senso comum → por que agora.', 'Punch-ins a cada frase; palavras-chave grandes sobre o apresentador escurecido; uma evidência real (print com destaque).', 'impactos nas palavras-chave'],
    ['roadmap', 0, 0, 'Mapa do conteúdo', '(coincide com a frase da promessa)', 'Os N itens num mapa único. O MESMO objeto volta na entrada de cada capítulo com o item atual aceso.', 'pops em cascata'],
    ['chapters', 0, 0, 'Capítulos', 'Cada capítulo: afirmação → erro comum → "o problema é…" → mecanismo → exemplo concreto → para quem serve → passos ("faz o seguinte") → ressalva.', 'Marcador do capítulo (2–4 s) → apresentador → 2 a 4 inserts de 4–15 s que constroem a explicação em estados → apresentador. Evidência real sempre que a fala citar algo que existe.', 'whoosh no marcador; inserts densos; apresentador limpo'],
    ['open-loop', 0, 0, 'Promessa aberta', 'No primeiro terço, anuncie algo valioso que só será entregue no fim.', 'Um selo/ícone discreto do que está por vir.', '—'],
    ['close', 0, 0, 'Fecho e CTA', 'Pague a promessa aberta e dê UMA ação. Termine em até 1–2 s depois da última palavra.', 'Apresentador contínuo; o destino (arroba, link) na tela.', 'sem vinheta']
  ]
};

/**
 * Estrutura de roteiro por formato: beats com janela de tempo, orçamento de palavras e o que precisa estar
 * na tela. É a ossatura (medida nas referências); as palavras, o tema e o visual são do agente.
 */
function blueprint({ format = 'ad', genre, level, duration, chapters, wpm } = {}) {
  if (genre) {
    const prof = profileOf(genre, level) || fail('UNKNOWN_GENRE', 'Tipo de vídeo desconhecido.', `genre: use ${genres.GENRE_IDS.join(', ')}`);
    const info = genres.describe(prof.genre, prof.level);
    const extra = { genre: prof.genre, genreLabel: prof.label, level: prof.level, levelLabel: prof.levelLabel, staysFor: prof.staysFor, moves: info.moves, avoid: info.avoid, approaches: info.approaches, path: info.path, sound: info.sound };
    const own = genres.BEATS[prof.genre];
    if (!own) return { ...blueprint({ format: prof.base, duration, chapters, wpm }), ...extra };
    const DEF = { tutorial: 480, 'course-lesson': 900, podcast: 2400, 'podcast-clip': 45, testimonial: 75, vlog: 600, documentary: 720, montage: 60, trailer: 45, 'product-demo': 60, gameplay: 600, commentary: 600, corporate: 90, 'lyric-video': 180, 'motion-piece': 15 };
    const total = clamp(Number(duration) || DEF[prof.genre] || 120, 8, 7200);
    const silent = prof.speech === 'none', range = prof.targets.speech?.wpm || [140, 190];
    const rate = silent ? 0 : clamp(Number(wpm) || Math.round((range[0] + range[1]) / 2), 40, 240);
    const shot = prof.extra.shotLength ? r2((prof.extra.shotLength[0] + prof.extra.shotLength[1]) / 2) : null;
    const beats = own.map(([id, a, b, label, say, show, sound]) => { const sec = Math.max(0.8, (b - a) * total); const spoken = !silent && !/^\(|^—/.test(say); return { id, label, start: r2(a * total), end: r2(a * total + sec), seconds: r2(sec), words: spoken ? Math.max(1, Math.round(sec * rate / 60)) : 0, ...(shot ? { shots: Math.max(1, Math.round(sec / shot)) } : {}), say, show, sound }; });
    return { ok: true, format: prof.base, ...extra, duration: total, wordsPerMinute: rate || null, totalWords: beats.reduce((n, b) => n + b.words, 0), beats, rules: [prof.staysFor, ...info.moves.map(m => `Fazer: ${m}.`), ...info.avoid.map(m => `Evitar: ${m}.`)], reference: null, next: silent ? 'Escolha os planos (media_get_storyboard) e monte na grade de batidas: montage action=build. Depois: retention action=audit.' : 'Escreva/roteirize dentro dos orçamentos (retention action=script-check genre=…) ou monte a gravação nessa ordem. Depois: retention action=audit.' };
  }
  const fmt = formatKey(format) || fail('UNKNOWN_FORMAT', `format: use ${Object.keys(FORMATS).join(', ')}`);
  const defaults = { ad: 30, short: 45, longform: 600 };
  const total = clamp(Number(duration) || defaults[fmt], fmt === 'longform' ? 120 : 8, fmt === 'longform' ? 3600 : 180);
  const rate = clamp(Number(wpm) || { ad: 140, short: 175, longform: 190 }[fmt], 90, 240);
  const budget = s => Math.max(1, Math.round(s * rate / 60));
  let beats;
  if (fmt === 'longform') {
    const n = clamp(Math.round(Number(chapters) || Math.max(3, Math.round(total / 105))), 2, 12);
    const hookEnd = Math.min(22, total * 0.06), closeLen = Math.min(25, total * 0.04);
    const each = (total - hookEnd - closeLen) / n;
    const B = Object.fromEntries(BLUEPRINTS.longform.map(b => [b[0], b]));
    const mk = (key, start, end, extra = {}) => ({ id: key, label: B[key][3], start: r2(start), end: r2(end), seconds: r2(end - start), words: budget(end - start), say: B[key][4], show: B[key][5], sound: B[key][6], ...extra });
    beats = [
      { ...mk('cold-open', 0, Math.min(3, hookEnd * 0.2)), words: 0 },
      mk('hook', 0, hookEnd),
      { ...mk('roadmap', Math.max(0, hookEnd * 0.4), Math.min(hookEnd, hookEnd * 0.4 + 5)), words: 0 },
      ...Array.from({ length: n }, (_, i) => mk('chapters', hookEnd + i * each, hookEnd + (i + 1) * each, { id: `chapter-${i + 1}`, label: `Capítulo ${i + 1}`, marker: { at: r2(hookEnd + i * each), seconds: 3 }, inserts: `${Math.max(2, Math.round(each / 30))}–${Math.max(3, Math.round(each / 20))} inserts; nenhum trecho de apresentador > ${FORMATS.longform.pace.maxStaticBase} s sem reenquadrar` })),
      { ...mk('open-loop', hookEnd + each * 0.4, hookEnd + each * 0.4 + 6), note: `plante até ${r2(total / 3)} s; pague no fecho` },
      mk('close', total - closeLen, total)
    ];
  } else {
    beats = BLUEPRINTS[fmt].map(([id, a, b, label, say, show, sound]) => { const start = a * total, end = b * total, sec = Math.max(id === 'cta' ? (FORMATS[fmt].cta.minSeconds || 1.2) : 0.8, end - start); return { id, label, start: r2(id === 'cta' ? total - sec : start), end: r2(id === 'cta' ? total : start + sec), seconds: r2(sec), words: budget(sec), say, show, sound }; });
  }
  const rules = fmt === 'ad' ? [
    'Uma cena por oração; troque ou transforme a cena a cada 1,5–3,5 s. Cena mais longa só com sub-beats a cada ~1 s.',
    'A legenda é UMA linha cinética, sempre no mesmo lugar, palavra a palavra no tempo da locução (voice_narration align → kit speechTimes/cue), com uma palavra de ênfase por frase.',
    'O elemento visual entra NA palavra que o nomeia. Objetos persistem e se transformam; transição é movimento motivado, não corte seco.',
    'Uma cor de ênfase, um fundo, um sistema de cantos/sombras do começo ao fim.',
    'Trilha contínua e um som por beat: declare os beats (creative_composition action=events) e rode sound_design apply mode=ad.'
  ] : fmt === 'short' ? [
    'A frase mais forte vem primeiro; nada de saudação ou "nesse vídeo".',
    'Mude o enquadramento ou a imagem a cada frase (≤ 6 s sem mudança).',
    'Texto na tela é palavra-chave grande, não a transcrição inteira, salvo pedido do usuário.',
    'Termine na ação ou emende na primeira frase; sem cauda muda.'
  ] : [
    'Os primeiros 60 s têm ~2,7× o ritmo visual do corpo: concentre provas, mapa e reenquadramentos ali.',
    'Apresentador é o eixo (≈ 55–60% do tempo); inserts mostram o que a fala não consegue (≈ 40–45%).',
    'O mapa do conteúdo é um objeto só: volta em cada capítulo com o item atual aceso.',
    'Corte todas as pausas (> 0,6 s) e alterne o enquadramento nos cortes (a cada ~5 s).',
    'Uma promessa plantada cedo e paga no fim; um CTA, na última frase; sem encerramento.'
  ];
  return { ok: true, format: fmt, duration: total, wordsPerMinute: rate, totalWords: budget(total), beats, rules, reference: REFERENCE[fmt === 'short' ? 'ad' : fmt], next: fmt === 'longform' ? 'Roteirize ou analise a gravação (editorial_director analyze/plan cria o mapa de capítulos). Depois: retention action=audit.' : 'Escreva o texto dentro dos orçamentos e confira com retention action=script-check antes de gerar a locução (voice_narration).' };
}

/** Checagem do roteiro antes de gravar/gerar a locução (texto) ou da fala já na timeline (words com tempo). */
function scriptCheck({ text, words, format = 'ad', genre, level, duration, wpm } = {}) {
  const prof = genre ? profileOf(genre, level) || fail('UNKNOWN_GENRE', 'Tipo de vídeo desconhecido.', `genre: use ${genres.GENRE_IDS.join(', ')}`) : null;
  const fmt = prof ? prof.base : formatKey(format) || fail('UNKNOWN_FORMAT', `format: use ${Object.keys(FORMATS).join(', ')}`);
  const timed = Array.isArray(words) && words.length > 0;
  let sents;
  if (timed) sents = sentencesOf(words);
  else {
    const raw = String(text || '').trim();
    if (!raw) fail('SCRIPT_REQUIRED', 'Informe text (roteiro) ou use fromTimeline para checar a fala já editada.');
    sents = raw.split(/(?<=[.!?…])\s+|\n+/).map(s => s.trim()).filter(Boolean).map((s, i) => ({ i, text: s, words: s.split(/\s+/).filter(Boolean).length }));
  }
  const totalWords = sents.reduce((n, s) => n + s.words, 0);
  const rate = clamp(Number(wpm) || { ad: 140, short: 175, longform: 190 }[fmt], 90, 240);
  let cursor = 0;
  if (!timed) for (const s of sents) { s.start = r2(cursor); cursor += s.words * 60 / rate + 0.12; s.end = r2(cursor - 0.12); }
  const estimated = timed ? r2(sents[sents.length - 1].end) : r2(cursor);
  const target = Number(duration) || null;
  const issues = [];
  const issue = (severity, code, message, extra = {}) => issues.push({ severity, code, message, ...extra });
  if (target && Math.abs(estimated - target) / target > 0.12) issue('warning', 'LENGTH', `${totalWords} palavras ≈ ${estimated} s a ${rate} palavras/min; o alvo é ${target} s (${Math.round(target * rate / 60)} palavras).`);
  const first = sents[0], t0 = clean(first.text);
  if (RX_GREETING.test(t0) || RX_SELF_INTRO.test(t0)) issue('warning', 'WEAK_OPENER', `Abre com saudação/apresentação ("${first.text.slice(0, 60)}"). Comece pela prova, pela dor ou pela promessa.`);
  if (/^(nesse|neste|hoje|in this|today)\b.*\b(video|vou|i ll|we ll|vamos)\b/.test(t0)) issue('warning', 'WEAK_OPENER', 'Abre anunciando o vídeo ("nesse vídeo eu vou…") antes de dar um motivo para assistir. Ponha a promessa depois de uma credencial, dor ou resultado.');
  const hookMax = { ad: 9, short: 12, longform: 22 }[fmt];
  if (first.words > hookMax) issue(fmt === 'longform' ? 'info' : 'warning', 'HOOK_LONG', `A primeira frase tem ${first.words} palavras (alvo ≤ ${hookMax}): o gancho precisa terminar em ~${r2(hookMax * 60 / rate)} s.`);
  const headN = fmt === 'longform' ? 4 : 2;
  const head = clean(sents.slice(0, headN).map(s => s.text).join(' '));
  const hasNumber = /\b\d/.test(head) || head.split(' ').some(t => CARD[t] > 1 || ['mil', 'milhao', 'milhoes', 'thousand', 'million'].includes(t));
  const hasYou = /\b(voce|voces|seu|sua|seus|suas|you|your)\b/.test(head), hasQ = sents.slice(0, headN).some(s => /\?/.test(s.text));
  if (!hasNumber && !hasYou && !hasQ) issue('warning', 'NO_PROMISE', `As ${headN} primeiras frases não têm número, pergunta nem fala direta ao espectador.`);
  else if (!hasNumber) issue('info', 'NO_NUMBER', 'Sem número concreto na abertura. Um resultado medido e verdadeiro prende mais que um adjetivo (nunca invente o número).');
  const long = sents.filter(s => s.words > (fmt === 'ad' ? 16 : 28));
  if (long.length) issue('info', 'LONG_SENTENCES', `${long.length} frase(s) longas demais para virar uma cena cada (${long.slice(0, 3).map(s => `"${s.text.slice(0, 40)}…" ${s.words} palavras`).join('; ')}). Quebre em orações.`);
  const ctas = sents.filter(s => RX_CTA.test(clean(s.text)));
  if (!ctas.length) issue(fmt === 'longform' ? 'info' : 'warning', 'NO_CTA', 'Nenhuma chamada para ação reconhecida. Feche com uma ação única.');
  else if (ctas[ctas.length - 1].i < sents.length - 2 && fmt !== 'longform') issue('info', 'CTA_NOT_LAST', 'Há texto depois do CTA: termine nele.');
  if (fmt === 'ad') { const sceneLen = estimated / Math.max(1, sents.length); if (sceneLen > 4) issue('info', 'FEW_BEATS', `${sents.length} frases em ${estimated} s ≈ ${r2(sceneLen)} s por frase. A referência troca de cena a cada ~2,5 s: planeje sub-beats dentro das frases longas.`); }
  const chapters = fmt === 'longform' ? detectChapters(sents.map(s => ({ ...s, start: s.start, end: s.end })), estimated) : null;
  if (fmt === 'longform' && estimated >= 240) {
    if (!chapters.found) issue('info', 'NO_CHAPTERS', 'A fala não numera capítulos ("a primeira…", "a segunda…"). Vídeos de lista retêm melhor porque o espectador sabe onde está e quanto falta.');
    const loops = detectOpenLoops(sents.map(s => ({ ...s })));
    if (!loops.some(l => l.paid)) issue('info', 'NO_OPEN_LOOP', 'Nenhuma promessa aberta e paga depois. Anuncie cedo algo que só entrega no fim.');
  }
  // plano de cenas: uma por frase, com a palavra de ênfase sugerida e o beat da estrutura em que cai
  if (prof) { const map = { WEAK_OPENER: 'HOOK_OPENER', NO_PROMISE: 'HOOK_PROMISE', NO_NUMBER: 'HOOK_PROMISE', HOOK_LONG: 'HOOK_PROMISE', NO_CTA: 'CTA', CTA_NOT_LAST: 'CTA', NO_OPEN_LOOP: 'OPEN_LOOP', NO_CHAPTERS: 'CHAPTER_MARKERS', FEW_BEATS: 'SCENE_CADENCE' }; for (let i = issues.length - 1; i >= 0; i--) { const id = map[issues[i].code]; if (id && prof.skip[id]) issues.splice(i, 1); else if (id && prof.soften[id]) issues[i].severity = 'info'; } }
  const bp = prof && genres.BEATS[prof.genre] ? blueprint({ genre: prof.genre, level: prof.level, duration: target || estimated, wpm: rate }) : fmt === 'longform' ? null : blueprint({ format: fmt, duration: target || estimated, wpm: rate });
  const cues = sents.map(s => {
    const toks = s.text.replace(/[.,;:!?…"“”]/g, '').split(/\s+/).filter(Boolean);
    const num = toks.find(t => /\d/.test(t));
    const accent = num || toks.filter(t => !STOP.has(fold(t)) && t.length > 3).sort((a, b) => b.length - a.length)[0] || toks[toks.length - 1];
    const beat = bp ? [...bp.beats].reverse().find(b => s.start >= b.start - 0.4) : null;
    return { i: s.i, start: s.start, end: s.end, seconds: r2(s.end - s.start), words: s.words, text: s.text.slice(0, 200), accent, beat: beat?.id || null };
  });
  return { ok: true, format: fmt, ...(prof ? { genre: prof.genre, level: prof.level } : {}), timed, words: totalWords, sentences: sents.length, wordsPerMinute: timed ? Math.round(totalWords / (Math.max(1, estimated - sents[0].start) / 60)) : rate, estimatedSeconds: estimated, targetSeconds: target, verdict: issues.some(i => i.severity === 'warning') ? 'revise' : 'ready', issues, cues, chapters: chapters?.found ? chapters.chapters.map(c => ({ n: c.n, start: c.start, title: c.title })) : undefined, note: timed ? 'Tempos reais da fala na timeline: use cues[].start para disparar cada cena.' : `Tempos estimados a ${rate} palavras/min; depois da locução use fromTimeline=true (ou voice_narration align) para os tempos reais.` };
}

/* ------------------------------------------------------------------ projeto */
function gather(pid) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const timeline = timelineEngine.getTimeline(pid); timeline.projectId = pid;
  let words = []; try { words = require('../review/review-evidence').reviewEvidence.editedWords(timeline); } catch {}
  let events = [];
  try { const sd = require('../audio/sound-design-service'); events = sd.collectEvents(timeline, { compositionEvents: sd.soundDesignService.resolver(pid), supplement: true }); } catch {}
  return { timeline, words, events };
}
function formatForProject(pid, timeline, override) {
  if (formatKey(override)) return formatKey(override);
  try { const mode = require('../audio/sound-design-service').soundDesignService.loadState(pid)?.mode; if (mode === 'ad' || mode === 'motion') return 'ad'; if (mode === 'short') return 'short'; } catch {}
  return null;
}
function projectProfile(pid, { format, genre, level } = {}) {
  const b = pid ? genres.editBrief.get(pid) : { explicit: false };
  // a calibração do brief vale para o gênero em que foi medida (resolve confere)
  if (genre) return profileOf(genre, level, b.calibration) || fail('UNKNOWN_GENRE', 'Tipo de vídeo desconhecido.', `genre: use ${genres.GENRE_IDS.join(', ')}`);
  if (formatKey(format)) return null; // formato explícito vence o brief
  return b.explicit ? profileOf(b.genre, level || b.level, b.calibration) : null;
}
function audit(pid, { format, targets, genre, level } = {}) {
  const g = gather(pid);
  const prof = projectProfile(pid, { format, genre, level });
  // falantes detectados (speakers action=detect), no tempo da timeline
  let speakers = null;
  try {
    const st = require('../speech/speaker-turns').speakerTurns, r = st.timelineTurns(pid, g.timeline);
    speakers = { detected: r.data.length > 0, turns: r.turns, withFace: r.speakers.filter(x => x.face).length };
  } catch {}
  const report = analyze({ ...g, format: formatForProject(pid, g.timeline, format), targets, profile: prof, speakers });
  return { ...report, revision: g.timeline.revision, ...(prof ? {} : { brief: { declared: false, hint: 'Sem gênero declarado: a régua usada é a do formato inferido. Escolha o tipo de vídeo e a profundidade para revisar pelo gênero certo.', agentHint: 'edit_brief action=suggest propõe o gênero; action=set grava.' } }) };
}

/**
 * Reenquadramento do apresentador: alterna plano aberto e punch-in nos cortes secos (respeitando um tempo
 * mínimo por enquadramento) e quebra clipes longos e parados com um punch-in num começo de frase.
 * Não toca em clipes com movimento/efeito próprio, escala manual, nem cobertos por insert. dryRun devolve o plano.
 */
function reframe(pid, { format, minHold, maxStatic, levels, point, dryRun = false, expectedRevision, client = 'retention' } = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const g = gather(pid), tl = g.timeline;
  const prof = projectProfile(pid, { format });
  const fmt = prof ? prof.base : formatForProject(pid, tl, format) || inferFormat(tl, null, g.words);
  const P = (prof ? prof.targets : FORMATS[fmt]).pace;
  const hold = clamp(Number(minHold) || P.minFramingHold, 0.8, 30), staticMax = clamp(Number(maxStatic) || Math.min(P.maxStaticBase, 14), 4, 120);
  const lv = (Array.isArray(levels) && levels.length ? levels : [0.05, 0.3]).map(v => clamp(+v, 0, 1));
  const pt = { x: clamp(Number(point?.x ?? 0.5), 0, 1), y: clamp(Number(point?.y ?? 0.42), 0, 1) };
  const model = attentionModel(tl, g.events);
  const covered = (a, b) => model.windows.reduce((s, [x, y]) => s + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0) / Math.max(0.01, b - a);
  const eligible = c => c.mediaKind !== 'image' && c.mediaKind !== 'audio' && !c.fx && !c.cameraMove && !c.locked && !(c.keyframes && ['scale', 'x', 'y'].some(k => c.keyframes[k]?.length)) && Math.abs((c.transform?.scale ?? 1) - 1) < 0.005 && c.duration >= 0.8;
  const ws = g.words;
  const sentenceStart = (a, b, near) => {
    let best = null;
    for (let i = 1; i < ws.length; i++) { const t = ws[i].start; if (t <= a || t >= b) continue; const gap = t - ws[i - 1].end; const boundary = /[.!?]$/.test(String(ws[i - 1].text || '')) || gap >= 0.3; if (!boundary) continue; if (!best || Math.abs(t - near) < Math.abs(best - near)) best = t; }
    return best;
  };
  const ops = [], plan = [];
  let since = 0, punched = false, k = 0;
  const push = (c, at, duration, why) => { const intensity = lv[k++ % lv.length]; ops.push({ type: 'applyCameraMove', clipId: c.id, preset: 'punch-in', intensity, at: r3(at), ...(duration ? { duration: r3(duration) } : {}), point: pt }); plan.push({ clipId: c.id, at: r2(c.start + at), seconds: r2(duration || c.duration - at), scale: r2(1.1 + 0.25 * intensity), why }); };
  model.base.forEach((c, i) => {
    const prev = model.base[i - 1];
    const contiguous = prev && Math.abs(prev.start + prev.duration - c.start) < 0.12;
    if (!contiguous) { since = 0; punched = false; }
    const hidden = covered(c.start, c.start + c.duration) > 0.85;
    if (!eligible(c) || hidden) { since = hidden ? since + c.duration : 0; punched = Boolean(c.cameraMove) || Math.abs((c.transform?.scale ?? 1) - 1) >= 0.005; return; }
    let at = 0;
    if (contiguous && since >= hold && prev.mediaName === c.mediaName) {
      if (!punched) { push(c, 0, null, 'corte seco: alterna para punch-in'); punched = true; } else punched = false; // volta ao plano aberto (já é uma mudança)
      since = 0;
    }
    // clipe longo e contínuo: quebra o quadro em começos de frase
    let cursor = at, guard = 0;
    while (c.duration - cursor > staticMax && guard++ < 12) {
      if (covered(c.start + cursor, c.start + Math.min(c.duration, cursor + staticMax)) > 0.6) { cursor += staticMax; continue; }
      const target = cursor + staticMax * 0.75;
      const s = sentenceStart(c.start + cursor + hold, c.start + Math.min(c.duration - hold, cursor + staticMax), c.start + target);
      const local = s !== null ? s - c.start : null;
      if (local === null) { cursor += staticMax; continue; }
      if (punched) { punched = false; cursor = local; since = 0; continue; } // o punch anterior termina aqui: volta ao aberto
      const len = Math.min(c.duration - local, Math.max(hold, staticMax * 0.6));
      // um clipe aceita um movimento: o primeiro punch interno cobre o trecho; os seguintes ficam para o próximo corte
      if (ops.some(o => o.clipId === c.id)) break;
      push(c, local, len < c.duration - local - 0.3 ? len : null, 'trecho longo sem mudança: punch-in no começo da frase');
      cursor = local + len; since = 0;
    }
    since += c.duration - 0;
  });
  if (!ops.length) return { ok: true, applied: 0, plan: [], note: 'Nada a reenquadrar: os cortes já variam o enquadramento ou os clipes têm movimento próprio.' };
  if (dryRun) return { ok: true, dryRun: true, wouldApply: ops.length, plan, format: fmt, minHold: hold, maxStatic: staticMax };
  const res = timelineEngine.applyOperations(pid, ops, { client, tool: 'retention', summary: `Reenquadramento do apresentador (${ops.length} punch-ins)`, expectedRevision });
  return { ok: true, applied: ops.length, plan, format: fmt, revision: res?.revision || timelineEngine.getTimeline(pid).revision, next: 'Confira dois ou três cortes com render_frame (rosto inteiro no quadro) e rode retention action=audit de novo.' };
}

/** Resumo curto para o QA do projeto (não bloqueia; aponta para a auditoria completa). */
function readiness(pid) {
  const r = audit(pid);
  return { verdict: r.verdict, format: r.format, genre: r.genre, level: r.level, warnings: r.checks.filter(c => c.status === 'warn').map(c => ({ code: c.id, message: c.message, timeRange: c.timeRange || [0, r.duration], fix: c.fix })) };
}

module.exports = {
  retention: { analyze, audit, reframe, readiness, blueprint, scriptCheck, profileOf, projectProfile, detectChapters, detectOpenLoops, detectCtas, sentencesOf, attentionModel, insertWindowsOf, inferFormat },
  RETENTION_FORMATS: FORMATS, RETENTION_REFERENCE: REFERENCE
};
