'use strict';
/**
 * Cortes de um vídeo longo (live, podcast, aula) no mesmo projeto: highlight_clips.
 *
 * O agente decide o que vira corte; o Phanes garante que a decisão foi tomada lendo o vídeo e que cada corte
 * fecha sozinho.
 *
 *   prepare  transcreve a gravação se ainda não houver fala (análise local de mídia).
 *   read     a transcrição inteira em páginas (frases com tempo, pausas, troca de falante, fala alta). Cada página
 *            lida fica registrada; summary/moments guardam o resumo que o agente fez de uma página (o mapa do vídeo).
 *   map      o mapa: resumos e momentos anotados de todas as páginas, para escolher com a visão do todo.
 *   check    confere cortes propostos sem montar: limites ajustados às palavras, abertura, fim, pausas, duração.
 *   build    exige todas as páginas lidas e resumidas e nenhum erro de coesão; monta uma sequência no formato pedido
 *            com os cortes um seguido do outro (pausas internas encurtadas, legendas, título opcional, volume
 *            normalizado) e reenquadra pelo rosto quando o formato muda. Cada corte é uma faixa nomeada na timeline.
 *            board/schedule põem um cartão por corte no Quadro, com datas no Calendário.
 *            A detecção de legendas na gravação só sinaliza a faixa. Para desfocar, escolha cover.
 *   suggest  trechos candidatos por uma busca de frases completas (não entende o assunto): a lista do botão Shorts e do
 *            card "Shorts de um vídeo". Pela interface a pessoa escolhe e monta sem a leitura; o agente lê antes.
 *   list     sequências com cortes e o estado da última exportação de cada corte.
 *   update   muda os dados de um corte (título, texto de publicação…) e cobre/descobre a legenda da gravação.
 *   export   um arquivo por corte, na fila de renderização (um de cada vez), com um .txt de publicação ao lado.
 *   export-status / export-cancel
 *
 * Nada é publicado.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, uid, atomicWriteJsonSync } = require('../storage');

const VERSION = 1;
const PAGE_WORDS = 1300, PAGE_SECONDS = 600;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, statusCode: status, ...extra }); };
const clock = (s, long = false) => {
  s = Math.max(0, s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const ss = sec.toFixed(1).padStart(4, '0');
  return long || h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
};
/** segundos (número) ou "mm:ss.s" / "h:mm:ss" como aparece na leitura */
function secs(v) {
  if (typeof v === 'number') return v;
  const t = String(v ?? '').trim().replace(',', '.');
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  const m = t.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  return m ? (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) : NaN;
}
const strip = w => String(w || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
const TERMINAL = /[.!?…]["”')\]]?$/;

// começo que se apoia no que veio antes (conectivo ou referência sem antecedente)
const DANGLING = new Set(['e', 'mas', 'entao', 'porque', 'ai', 'dai', 'isso', 'isto', 'aquilo', 'esse', 'essa', 'esses', 'essas', 'ele', 'ela', 'eles', 'elas', 'tambem', 'ou', 'que', 'pois', 'logo', 'la', 'dele', 'dela', 'nisso', 'disso',
  'and', 'but', 'so', 'because', 'also', 'it', 'that', 'this', 'he', 'she', 'they', 'then']);
// hesitação: "eh", "hum"… sempre; "e", "é", "tipo", "então"… só soltos (vírgula, reticências ou pausa depois).
// Sem acento, o verbo "é" vira "e": contado sempre, "O difícil é transformar" parecia gancho lento.
const HARD_FILLERS = new Set(['eh', 'ehh', 'ah', 'ahn', 'hum', 'hmm', 'hm', 'uh', 'um']);
const SOFT_FILLERS = new Set(['e', 'tipo', 'ne', 'entao', 'assim', 'cara', 'mano', 'ok', 'beleza']);
function isFiller(words, i) {
  const w = words[i], k = strip(w.text);
  if (HARD_FILLERS.has(k)) return true;
  if (!SOFT_FILLERS.has(k)) return false;
  const next = words[i + 1];
  return /(?:,|\.\.\.|…)$/.test(String(w.text).trim()) || Boolean(next && next.start - w.end >= 0.35);
}
// "É assim que…" abre com o verbo, não com o conectivo "e"
const opensDangling = text => DANGLING.has(strip(text)) && String(text).trim().toLowerCase().replace(/[^\p{L}]/gu, '') !== 'é';
const OPEN_END = /(?:\?["”']?$|\b(?:no próximo|na próxima|a seguir|vou explicar|já já|depois eu (?:falo|conto|mostro)|mais tarde|next time|after the break|stay tuned)\b)/iu;
const FORMATS = { '9:16': { reframe: true, words: 3, chars: 18 }, '1:1': { reframe: true, words: 4, chars: 24 }, '16:9': { reframe: false, words: 6, chars: 38 } };
const PLATFORM = { tiktok: [12, 90], shorts: [12, 60], reels: [12, 90], youtube: [30, 600] };
const LENGTHS = { short: { minSeconds: 15, maxSeconds: 32, targetSeconds: 24 }, mid: { minSeconds: 20, maxSeconds: 60, targetSeconds: 42 }, long: { minSeconds: 45, maxSeconds: 90, targetSeconds: 65 } };
const TIGHTEN = { off: null, light: { pause: 1.0, keep: 0.35 }, tight: { pause: 0.55, keep: 0.2 } };
const CLOSING_BREATH = 0.36;
const { ENDING_BREATH, normalizeGraphics } = require('./shorts-editorial');

/* ───────────────────────── estado no projeto ───────────────────────── */

const dirOf = pid => path.join(storage.projectPaths(pid).analysis, 'highlight-clips');
const stateFile = pid => path.join(dirOf(pid), 'state.json');
function loadState(pid) {
  try { const j = JSON.parse(fs.readFileSync(stateFile(pid), 'utf8')); return { version: VERSION, sources: {}, builds: [], exports: {}, ...j }; }
  catch { return { version: VERSION, sources: {}, builds: [], exports: {} }; }
}
function saveState(pid, st) { fs.mkdirSync(dirOf(pid), { recursive: true }); atomicWriteJsonSync(stateFile(pid), st); }

/* ───────────────────────── fonte e transcrição ───────────────────────── */

/** vídeos do projeto que podem ser a gravação longa (sem os derivados que o Phanes gera) */
async function videosOf(pid) {
  if (!storage.getProject(pid)) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado.', 404);
  const { mediaService } = require('../media/media-service');
  return (await mediaService.listMedia(pid)).filter(m => m.video && !m.isImage && m.duration > 0 && !/^(lib-|matte_|creative_|composto_)/.test(m.name));
}

async function sourceOf(pid, mediaName) {
  const all = await videosOf(pid);
  let media;
  if (mediaName) {
    media = all.find(m => m.name === mediaName || m.displayName === mediaName);
    if (!media) fail('MEDIA_NOT_FOUND', `Vídeo "${mediaName}" não está no projeto.`, 404);
  } else {
    if (!all.length) fail('MEDIA_NOT_FOUND', 'Importe o vídeo longo no projeto primeiro.', 404);
    const intel = require('../vision/media-intelligence-service').mediaIntelligenceService;
    const withSpeech = all.filter(m => intel.loadRecord(pid, m.name)?.transcript?.file);
    media = (withSpeech.length ? withSpeech : all).sort((a, b) => b.duration - a.duration)[0];
  }
  return { mediaName: media.name, displayName: media.displayName || media.name, duration: media.duration, width: media.width, height: media.height, audio: media.audio !== false };
}

function transcriptOf(pid, src, { byPerson = false } = {}) {
  const intel = require('../vision/media-intelligence-service').mediaIntelligenceService;
  const record = intel.loadRecord(pid, src.mediaName);
  const words = intel.wordsInRange(pid, src.mediaName, 0, src.duration + 1, { boundaries: true })
    .map(w => ({ start: +w.start, end: +w.end, text: String(w.word || '').trim(), ...(w.startsSentence ? { startsSentence: true } : {}) }))
    .filter(w => w.text && Number.isFinite(w.start) && Number.isFinite(w.end))
    .sort((a, b) => a.start - b.start);
  if (words.length < 20) {
    const msg = byPerson
      ? `"${src.displayName}" ainda não tem fala transcrita. Clique em "Transcrever agora" para preparar os cortes.`
      : `"${src.displayName}" ainda não tem fala transcrita. Rode highlight_clips action=prepare e acompanhe até terminar.`;
    fail('NO_TRANSCRIPT', msg, 409, { mediaName: src.mediaName });
  }
  const { mediaService } = require('../media/media-service');
  const key = crypto.createHash('sha1').update(`${mediaService.fingerprintOf(pid, src.mediaName)}|${record?.transcript?.file}|${words.length}|${words[words.length - 1].end}`).digest('hex').slice(0, 16);
  return { words, record, key };
}

function sentencesOf(words) {
  const out = []; let cur = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i], prev = words[i - 1];
    const gap = prev ? w.start - prev.end : 99;
    if (!cur || gap >= 0.9 || w.startsSentence) { if (cur) out.push(cur); cur = { from: i, to: i, start: w.start, end: w.end, gapBefore: gap }; }
    else { cur.to = i; cur.end = w.end; }
    if (TERMINAL.test(w.text) || (cur.to - cur.from >= 45)) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  for (let k = 0; k < out.length; k++) {
    const s = out[k];
    s.text = words.slice(s.from, s.to + 1).map(w => w.text).join(' ');
    s.gapBefore = k > 0 ? s.start - out[k - 1].end : s.start;
    s.closed = TERMINAL.test(words[s.to].text) || Boolean(words[s.to + 1]?.startsSentence);
  }
  return out;
}

/** fala alta: média do envelope (10 Hz) na frase bem acima da mediana da fala */
function loudnessMarks(record, sentences) {
  const env = record?.audio?.envelope;
  if (!env?.rmsDb?.length || !(env.rate > 0)) return new Set();
  const levels = sentences.map(s => {
    const a = Math.floor(s.start * env.rate), b = Math.max(a + 1, Math.ceil(s.end * env.rate));
    const v = env.rmsDb.slice(a, b).filter(x => x > -60);
    return v.length ? v.reduce((x, y) => x + y, 0) / v.length : -90;
  });
  const sorted = levels.filter(v => v > -60).sort((a, b) => a - b);
  if (sorted.length < 10) return new Set();
  const median = sorted[Math.floor(sorted.length / 2)];
  return new Set(levels.map((v, i) => (v >= median + 6 ? i : -1)).filter(i => i >= 0));
}

function pagesOf(sentences) {
  const pages = []; let cur = null;
  sentences.forEach((s, i) => {
    if (!cur) cur = { first: i, last: i, start: s.start, end: s.end, words: 0 };
    cur.last = i; cur.end = s.end; cur.words += s.to - s.from + 1;
    if (cur.words >= PAGE_WORDS || cur.end - cur.start >= PAGE_SECONDS) { pages.push(cur); cur = null; }
  });
  if (cur) {
    const last = pages[pages.length - 1];
    if (last && cur.words < 250) { last.last = cur.last; last.end = cur.end; last.words += cur.words; } else pages.push(cur);
  }
  return pages.map((p, i) => ({ ...p, page: i + 1 }));
}

function context(pid, src, opts = {}) {
  const t = transcriptOf(pid, src, opts);
  const sentences = sentencesOf(t.words);
  const pages = pagesOf(sentences);
  let turns = [];
  try { turns = require('../speech/speaker-turns').speakerTurns.get(pid, src.mediaName)?.turns || []; } catch { /* sem turnos */ }
  return { ...t, sentences, pages, turns, loud: loudnessMarks(t.record, sentences) };
}

function speakerAt(turns, t) {
  const turn = turns.find(x => x.start <= t && t < x.end);
  return turn ? String(turn.name || turn.speaker || '') : '';
}

/* ───────────────────────── leitura e mapa ───────────────────────── */

function sourceState(st, src, ctx) {
  const prev = st.sources[src.mediaName];
  if (prev && prev.key === ctx.key) return prev;
  const fresh = { key: ctx.key, pages: ctx.pages.length, duration: r3(src.duration), read: {}, notes: {}, createdAt: new Date().toISOString() };
  st.sources[src.mediaName] = fresh;
  return fresh;
}

function normMoments(list, page) {
  return (Array.isArray(list) ? list : []).slice(0, 12).map(m => ({
    start: r3(secs(m.start)), end: r3(secs(m.end)), idea: String(m.idea || m.why || m.note || '').replace(/\s+/g, ' ').trim().slice(0, 300)
  })).filter(m => Number.isFinite(m.start) && Number.isFinite(m.end) && m.end > m.start && m.idea && m.start >= page.start - 30 && m.end <= page.end + 30);
}

function noteOn(rec, ctx, pageNo, summary, moments, who) {
  const page = ctx.pages[pageNo - 1];
  if (!page) fail('PAGE_INVALID', `Página ${pageNo} não existe (há ${ctx.pages.length}).`);
  if (!rec.read[pageNo]) fail('PAGE_NOT_READ', `Leia a página ${pageNo} antes de resumi-la.`, 409);
  const text = String(summary || '').replace(/\s+/g, ' ').trim();
  if (text.length < 40) fail('SUMMARY_SHORT', `O resumo da página ${pageNo} precisa dizer o que acontece nela (assuntos, viradas, momentos fortes): pelo menos uma frase completa.`);
  const kept = normMoments(moments, page);
  rec.notes[pageNo] = { summary: text.slice(0, 1500), moments: kept, by: who.client || null, at: new Date().toISOString() };
  // momento recusado não some calado: o agente fica sabendo e manda de novo
  const sent = Array.isArray(moments) ? Math.min(12, moments.length) : 0;
  return sent > kept.length ? { page: pageNo, kept: kept.length, dropped: sent - kept.length, note: `Cada momento precisa de start < end (segundos ou "mm:ss.s") dentro da página (${clock(page.start)}–${clock(page.end)}) e de idea.` } : null;
}

function readingProgress(rec) {
  const read = Object.keys(rec.read).length, noted = Object.keys(rec.notes).length;
  const missingRead = [], missingNote = [];
  for (let p = 1; p <= rec.pages; p++) { if (!rec.read[p]) missingRead.push(p); else if (!rec.notes[p]) missingNote.push(p); }
  return { pages: rec.pages, read, summarized: noted, complete: !missingRead.length && !missingNote.length, missingRead: missingRead.slice(0, 40), missingSummary: missingNote.slice(0, 40) };
}

async function read(pid, args = {}, who = {}) {
  const src = await sourceOf(pid, args.mediaName);
  const ctx = context(pid, src);
  const st = loadState(pid);
  const rec = sourceState(st, src, ctx);
  const lastRead = Object.entries(rec.read).sort((a, b) => b[1].localeCompare(a[1]))[0]?.[0];
  const momentsIssue = args.summary !== undefined ? noteOn(rec, ctx, Number(args.summaryPage || lastRead), args.summary, args.moments, who) : null;
  const issue = momentsIssue ? { moments: momentsIssue } : {};
  const pageNo = args.page === undefined ? (args.summary !== undefined ? null : 1) : Math.round(+args.page);
  if (pageNo === null) { saveState(pid, st); return { mediaName: src.mediaName, saved: true, ...issue, progress: readingProgress(rec), next: nextHint(rec) }; }
  const page = ctx.pages[pageNo - 1];
  if (!page) fail('PAGE_INVALID', `Página ${pageNo} não existe (há ${ctx.pages.length}).`);
  const long = src.duration >= 3600;
  const lines = [];
  let speaker = '';
  for (let i = page.first; i <= page.last; i++) {
    const s = ctx.sentences[i];
    if (s.gapBefore >= 2 && i > page.first) lines.push(`        … pausa de ${s.gapBefore.toFixed(1).replace('.', ',')} s`);
    const who2 = ctx.turns.length ? speakerAt(ctx.turns, (s.start + s.end) / 2) : '';
    if (who2 && who2 !== speaker) { lines.push(`— ${who2} —`); speaker = who2; }
    lines.push(`[${clock(s.start, long)}] ${s.text}${ctx.loud.has(i) ? '  ▲' : ''}`);
  }
  rec.read[pageNo] = new Date().toISOString();
  saveState(pid, st);
  const progress = readingProgress(rec);
  return {
    mediaName: src.mediaName, page: pageNo, pages: ctx.pages.length,
    range: [r3(page.start), r3(page.end)], span: `${clock(page.start, long)}–${clock(page.end, long)}`, words: page.words,
    legend: pageNo === 1 ? '[tempo] frase (segundos da gravação, para usar em segments). ▲ = fala bem mais alta que o normal (empolgação, grito, risada). — Nome — = troca de falante.' : undefined,
    text: lines.join('\n'),
    ...issue,
    progress,
    next: pageNo < ctx.pages.length
      ? `Resuma esta página (summary, moments com start/end/idea dos trechos que podem virar corte) junto da leitura da página ${pageNo + 1}: highlight_clips action=read page=${pageNo + 1} summary=… moments=[…].`
      : 'Última página. Mande o resumo dela (action=read summary=… sem page) e depois veja o mapa (action=map).'
  };
}

function nextHint(rec) {
  const p = readingProgress(rec);
  if (p.missingRead.length) return `Leia a página ${p.missingRead[0]}.`;
  if (p.missingSummary.length) return `Resuma a página ${p.missingSummary[0]} (action=read summary=… summaryPage=${p.missingSummary[0]}).`;
  return 'Leitura completa. Veja o mapa (action=map), escolha os cortes e confira com action=check.';
}

async function map(pid, args = {}) {
  const src = await sourceOf(pid, args.mediaName);
  const ctx = context(pid, src);
  const st = loadState(pid);
  const rec = sourceState(st, src, ctx);
  const long = src.duration >= 3600;
  const burned = await burnedOf(pid, src, normalizeOpts(args).format);
  return {
    mediaName: src.mediaName, duration: r3(src.duration), words: ctx.words.length,
    ...(burned.detected ? { burnedCaptions: { detected: true, chopped: burned.chopped, note: burnedNote(burned) } } : {}),
    progress: readingProgress(rec),
    pages: ctx.pages.map(p => ({ page: p.page, span: `${clock(p.start, long)}–${clock(p.end, long)}`, read: Boolean(rec.read[p.page]),
      summary: rec.notes[p.page]?.summary || null, moments: rec.notes[p.page]?.moments || [] })),
    next: nextHint(rec)
  };
}

/* ───────────────────────── conferência de um corte ───────────────────────── */

function wordIndexAt(words, t, side) {
  // side 'start': primeira palavra cujo meio ≥ t; 'end': última palavra cujo meio ≤ t
  let lo = 0, hi = words.length - 1, ans = side === 'start' ? words.length : -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1, mid = (words[m].start + words[m].end) / 2;
    if (side === 'start') { if (mid >= t) { ans = m; hi = m - 1; } else lo = m + 1; }
    else if (mid <= t) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans;
}

const SNAP_MARGIN = 0.15;
const wordMidpoint = word => (word.start + word.end) / 2;

/** Ajusta [start, end] às palavras: não corta palavra, deixa um respiro antes e depois. */
function snap(words, seg, duration) {
  const a = wordIndexAt(words, +seg.start - SNAP_MARGIN, 'start');
  const b = wordIndexAt(words, +seg.end + SNAP_MARGIN, 'end');
  if (a >= words.length || b < 0 || b < a) return null;
  const prevEnd = a > 0 ? words[a - 1].end : 0;
  const nextStart = b < words.length - 1 ? words[b + 1].start : duration;
  const start = Math.max(0, Math.min(words[a].start, Math.max(words[a].start - 0.12, prevEnd)));
  const end = Math.min(duration, words[b].end + Math.min(0.28, Math.max(0, nextStart - words[b].end)));
  return { from: a, to: b, start: r3(start), end: r3(end) };
}

/** Mantém a primeira e a última palavra escolhidas pelo seletor ao passar pela margem de snap. */
function suggestedSegment(words, candidate) {
  const { start, end, speech } = candidate;
  const first = wordIndexAt(words, speech.start, 'start');
  const last = wordIndexAt(words, speech.end, 'end');
  const between = (a, b) => (wordMidpoint(a) + wordMidpoint(b)) / 2;
  return {
    start: first > 0 && first < words.length ? r3(Math.max(start, between(words[first - 1], words[first]) + SNAP_MARGIN)) : start,
    end: last >= 0 && last < words.length - 1 ? r3(Math.min(end, between(words[last], words[last + 1]) - SNAP_MARGIN)) : end
  };
}

/** Guarda a última palavra inteira e aproveita a pausa real até a próxima fala. */
function closingBreath(words, segment, src, blackStart, breath = CLOSING_BREATH) {
  const spokenEnd = Math.min(src.duration, words[segment.to].end);
  const next = words[segment.to + 1];
  // Deixa margem para a seleção do próximo quadro na decodificação.
  const visualEnd = blackStart > spokenEnd ? Math.max(spokenEnd, blackStart - 0.05) : src.duration;
  const end = r3(Math.min(visualEnd, spokenEnd + 0.48, next ? Math.max(spokenEnd, next.start - 0.035) : src.duration));
  const air = Math.max(0, end - spokenEnd);
  const hold = Math.max(0, breath - air);
  return {
    end, hold: hold >= 0.035 ? r3(hold) : 0,
    fadeOut: r3(Math.min(0.16, Math.max(0, air - 0.025)))
  };
}

async function closingBlackStart(pid, src) {
  const { mediaService } = require('../media/media-service');
  const { runExecutable } = require('../../integrations/tool-locator');
  const start = r3(Math.max(0, src.duration - 1.2));
  try {
    const file = mediaService.resolveMediaFile(pid, src.mediaName);
    const { stderr } = await runExecutable('ffmpeg', ['-hide_banner', '-nostats', '-loglevel', 'info', '-ss', String(start), '-i', file,
      '-map', '0:v:0', '-an', '-vf', 'scale=144:-2,blackdetect=d=0:pix_th=0.14:pic_th=0.98,metadata=mode=print', '-f', 'null', '-'], { timeout: 10000 });
    // O fim em preto só vale quando o filtro detectou a entrada e não voltou a mostrar imagem.
    const edge = [...stderr.matchAll(/lavfi\.black_(start|end)=([\d.]+)/g)].at(-1);
    return edge?.[1] === 'start' && +edge[2] > 0 ? r3(start + +edge[2]) : undefined;
  } catch { return undefined; }
}

/** Divide um trecho nas pausas longas: só o que tem fala fica, com um respiro de cada lado. */
function tightenPieces(words, s, mode) {
  const cfg = TIGHTEN[mode];
  if (!cfg) return [{ start: s.start, end: s.end }];
  const pieces = []; let cur = { start: s.start, end: null };
  for (let i = s.from; i < s.to; i++) {
    const gap = words[i + 1].start - words[i].end;
    if (gap > cfg.pause) {
      cur.end = r3(words[i].end + cfg.keep / 2 + 0.05);
      pieces.push(cur);
      cur = { start: r3(words[i + 1].start - cfg.keep / 2) };
    }
  }
  cur.end = s.end; pieces.push(cur);
  return pieces.filter((p, i) => p.end - p.start > (s.closing && i === pieces.length - 1 ? 1 / 240 : 0.2));
}

function issue(level, code, message) { return { level, code, message }; }

function checkClip(ctx, src, clip, i, opts) {
  const words = ctx.words, out = { index: i + 1, title: String(clip.title || '').trim().slice(0, 120), issues: [] };
  const add = (...x) => out.issues.push(issue(...x));
  if (!out.title) add('error', 'no-title', 'Dê um título ao corte (vira o nome do arquivo).');
  const segs = (Array.isArray(clip.segments) && clip.segments.length ? clip.segments : (clip.start !== undefined ? [{ start: clip.start, end: clip.end }] : [])).map(x => ({ start: secs(x?.start), end: secs(x?.end) }));
  if (!segs.length) { add('error', 'no-segments', 'Informe segments: [{ start, end }] em segundos da gravação.'); return out; }
  if (segs.length > 12) add('error', 'too-many-segments', 'Até 12 trechos por corte.');
  const snapped = [];
  for (const [k, seg] of segs.slice(0, 12).entries()) {
    if (!(Number.isFinite(+seg.start) && Number.isFinite(+seg.end) && +seg.end > +seg.start)) { add('error', 'bad-segment', `Trecho ${k + 1}: start/end inválidos.`); continue; }
    if (+seg.start < -0.5 || +seg.end > src.duration + 0.5) { add('error', 'outside', `Trecho ${k + 1} passa da gravação (${clock(src.duration)}).`); continue; }
    const s = snap(words, seg, src.duration);
    if (!s) { add('error', 'no-speech', `Trecho ${k + 1} (${clock(+seg.start)}–${clock(+seg.end)}) não tem fala.`); continue; }
    if (k === segs.length - 1) {
      const breath = opts.editorial ? (normalizeGraphics(clip.graphics)?.ending ? ENDING_BREATH : 0) : CLOSING_BREATH;
      s.closing = closingBreath(words, s, src, opts.blackStart, breath);
      s.end = s.closing.end;
    }
    if (s.end - s.start < 0.8) { add('error', 'too-short', `Trecho ${k + 1} tem menos de 1 s de fala.`); continue; }
    // começo e fim de frase
    const midStart = s.from > 0 && words[s.from].start - words[s.from - 1].end < 0.35 && !words[s.from].startsSentence && !TERMINAL.test(words[s.from - 1].text);
    const midEnd = s.to < words.length - 1 && words[s.to + 1].start - words[s.to].end < 0.35 && !words[s.to + 1].startsSentence && !TERMINAL.test(words[s.to].text);
    if (midStart) add(k === 0 ? 'error' : 'warning', 'starts-mid-sentence', `Trecho ${k + 1} começa no meio de uma frase ("…${words.slice(Math.max(0, s.from - 4), s.from).map(w => w.text).join(' ')} | ${words.slice(s.from, s.from + 5).map(w => w.text).join(' ')}…"). Comece na frase.`);
    if (midEnd) add(k === segs.length - 1 ? 'error' : 'warning', 'ends-mid-sentence', `Trecho ${k + 1} termina no meio de uma frase ("…${words.slice(Math.max(0, s.to - 4), s.to + 1).map(w => w.text).join(' ')} | ${words.slice(s.to + 1, s.to + 5).map(w => w.text).join(' ')}…"). Termine no ponto.`);
    let longest = 0;
    for (let j = s.from; j < s.to; j++) longest = Math.max(longest, words[j + 1].start - words[j].end);
    s.longestPause = r3(longest);
    s.text = words.slice(s.from, s.to + 1).map(w => w.text).join(' ');
    snapped.push({ ...s, given: [r3(+seg.start), r3(+seg.end)] });
  }
  if (!snapped.length) return out;
  const first = snapped[0], last = snapped[snapped.length - 1];
  const opening = words.slice(first.from, Math.min(first.to + 1, first.from + 25)).map(w => w.text).join(' ');
  const closing = words.slice(Math.max(last.from, last.to - 24), last.to + 1).map(w => w.text).join(' ');
  out.opening = opening; out.closing = closing;
  if (opensDangling(words[first.from].text)) add('warning', 'dangling-start', `Abre com "${words[first.from].text}": quem não viu o que veio antes fica sem a referência. Comece uma frase antes, corte a palavra ou justifique em accept.`);
  if (OPEN_END.test(closing.trim())) add('warning', 'open-end', 'Termina numa pergunta ou promessa ("a seguir", "vou explicar"): o corte acaba antes do desfecho. Estenda até a resposta ou justifique em accept.');
  // gancho: os primeiros segundos
  const head = words.slice(first.from, first.to + 1).filter(w => w.start < words[first.from].start + 3);
  let fillers = 0;
  for (let i = first.from; i < first.from + head.length; i++) if (isFiller(words, i)) fillers++;
  if (fillers >= 2 || (head.length && head.length < 4 && first.to - first.from > 6)) add('warning', 'slow-hook', 'Os primeiros 3 s têm hesitação ou pouca fala: o gancho demora. Comece na frase que prende, mesmo que de outro ponto (segments aceita um gancho antes do contexto).');
  // pausas e ritmo
  const tighten = opts.tighten;
  if (!TIGHTEN[tighten]) for (const s of snapped) if (s.longestPause > 1.2) add('warning', 'long-pause', `Pausa de ${s.longestPause.toFixed(1)} s dentro do trecho ${clock(s.start)}: com tighten=off ela fica.`);
  const pieces = snapped.flatMap(s => tightenPieces(words, s, tighten).map(p => ({ ...p, from: s.from, to: s.to })));
  const total = pieces.reduce((n, p) => n + p.end - p.start, 0) + (last.closing?.hold || 0);
  out.duration = r3(total);
  out.segments = snapped.map(s => ({ start: s.start, end: s.end, given: s.given, text: s.text.length > 600 ? `${s.text.slice(0, 597)}…` : s.text }));
  out.pieces = pieces.length;
  const [lo, hi] = PLATFORM[opts.platform] || PLATFORM.tiktok;
  if (total < 5) add('error', 'too-short', `O corte tem ${total.toFixed(1)} s: curto demais para fechar uma ideia.`);
  else if (total < lo) add('warning', 'short', `${total.toFixed(0)} s: abaixo do comum para ${opts.platform} (${lo}–${hi} s).`);
  if (total > Math.max(hi * 3, 180)) add('error', 'too-long', `${total.toFixed(0)} s: isto é um episódio, não um corte.`);
  else if (total > hi) add('warning', 'long', `${total.toFixed(0)} s: acima do ideal para ${opts.platform} (${lo}–${hi} s). Tire o que não serve ao desfecho.`);
  const band = opts.length;
  if (band && (out.duration < band.minSeconds || out.duration > band.maxSeconds)) {
    add('error', 'outside-selected-duration', `Com os ajustes de ritmo, o corte ficou com ${out.duration.toFixed(1)} s. Para a duração escolhida (${band.minSeconds}–${band.maxSeconds} s), ajuste o trecho ou selecione outra faixa.`);
  }
  const wordCount = snapped.reduce((n, s) => n + s.to - s.from + 1, 0);
  if (total > 0 && wordCount / total < 1.1) add('warning', 'low-speech', `Pouca fala (${(wordCount / total).toFixed(1)} palavras/s): se o momento é visual, confira os quadros antes.`);
  if (snapped.some((s, k) => k > 0 && s.start < snapped[k - 1].start)) add('info', 'reordered', 'Trechos fora da ordem da gravação (gancho antes do contexto): confira se a história ainda se entende.');
  out.source = snapped.map(s => [s.start, s.end]);
  out._closing = last.closing;
  out._snapped = snapped; out._pieces = pieces;
  return out;
}

function overlapIssues(results, existing) {
  const ranges = results.map(r => ({ r, list: r.source || [] }));
  for (let i = 0; i < ranges.length; i++) {
    const mine = ranges[i];
    const clash = [];
    ranges.forEach((o, j) => { if (j !== i && overlapSeconds(mine.list, o.list) > 2) clash.push(`corte ${o.r.index}`); });
    for (const e of existing) if (overlapSeconds(mine.list, e.list) > 2) clash.push(`"${e.title}" (já montado)`);
    if (clash.length) mine.r.issues.push(issue('warning', 'overlap', `Repete trechos de ${clash.join(', ')}. Cortes que repetem fala cansam quem segue o canal; escolha outro trecho ou justifique em accept.`));
  }
}
function overlapSeconds(a, b) {
  let n = 0;
  for (const [s1, e1] of a) for (const [s2, e2] of b) n += Math.max(0, Math.min(e1, e2) - Math.max(s1, s2));
  return n;
}

const ACK = new Set(['dangling-start', 'open-end', 'overlap', 'starts-mid-sentence', 'ends-mid-sentence', 'slow-hook']);
function verdict(r, clip) {
  const accept = clip.accept && typeof clip.accept === 'object' ? clip.accept : {};
  for (const i of r.issues) {
    if (i.level !== 'warning' || !ACK.has(i.code)) continue;
    const why = String(accept[i.code] || '').trim();
    if (why.length >= 12) { i.accepted = why.slice(0, 300); continue; }
    i.blocking = true;
  }
  r.ok = !r.issues.some(i => i.level === 'error' || i.blocking);
  return r;
}

function normalizeOpts(args = {}) {
  const format = FORMATS[args.format] ? args.format : '9:16';
  const platform = PLATFORM[args.platform] ? args.platform : (format === '16:9' ? 'youtube' : 'tiktok');
  const tighten = args.tighten === false ? 'off' : TIGHTEN[args.tighten] !== undefined ? args.tighten : (format === '16:9' ? 'light' : 'tight');
  return { format, platform, tighten, length: LENGTHS[args.length] };
}

function existingCuts(pid) {
  const out = [];
  try {
    const seqs = require('../timeline/sequences');
    const comp = require('../../engine/compositor');
    for (const s of seqs.list(pid).sequences) {
      let tl; try { tl = seqs.read(pid, s.id); } catch { continue; }
    for (const c of comp.cutRanges(tl)) if (c.source?.ranges?.length) out.push({ cutId: c.id, title: c.title, list: c.source.ranges, mediaName: c.source.mediaName, sequence: s.id });
    }
  } catch { /* projeto sem sequências */ }
  return out;
}

// a pessoa escolheu na lista de sugestões: os avisos ficam na revisão do corte, sem pedir justificativa
const BY_PERSON = 'escolhido por você na lista de sugestões';

async function check(pid, args = {}, { requireReading = true, byPerson = false, profile } = {}) {
  const src = await sourceOf(pid, args.mediaName);
  const ctx = context(pid, src);
  const st = loadState(pid);
  const rec = sourceState(st, src, ctx);
  const progress = readingProgress(rec);
  saveState(pid, st);
  if (requireReading && !byPerson && !progress.complete) {
    fail('READ_TRANSCRIPT_FIRST', `Leia e resuma a transcrição inteira antes de escolher os cortes (${progress.read}/${progress.pages} páginas lidas, ${progress.summarized} resumidas). ${nextHint(rec)}`, 409, { progress });
  }
  const clips = Array.isArray(args.clips) ? args.clips : [];
  if (!clips.length) fail('INVALID_ARGUMENTS', 'Informe clips: [{ title, hook, reason, segments: [{ start, end }] }].');
  if (clips.length > 30) fail('INVALID_ARGUMENTS', 'Até 30 cortes por vez.');
  const opts = normalizeOpts(args);
  if (profile === undefined && args.profileId) profile = require('../project/brand-kits').brandKits.get(args.profileId);
  opts.editorial = opts.format === '9:16' && profile?.shorts?.finish === 'editorial';
  let results = clips.map((c, i) => checkClip(ctx, src, c, i, opts));
  if (results.some(r => r._closing?.end >= src.duration - 0.6)) {
    const blackStart = await closingBlackStart(pid, src);
    if (blackStart !== undefined) results = clips.map((c, i) => checkClip(ctx, src, c, i, { ...opts, blackStart }));
  }
  overlapIssues(results, existingCuts(pid).filter(e => !e.mediaName || e.mediaName === src.mediaName));
  results.forEach((r, i) => {
    const clip = byPerson ? { ...clips[i], accept: { ...Object.fromEntries([...ACK].map(k => [k, BY_PERSON])), ...(clips[i].accept || {}) } } : clips[i];
    verdict(r, clip);
    if (!byPerson && !String(clips[i].reason || '').trim()) { r.issues.push(issue('error', 'no-reason', 'Diga em reason por que este trecho funciona sozinho (o que prende, qual o desfecho).')); r.ok = false; }
  });
  return { src, ctx, opts, results };
}

/* ───────────────────────── legenda já na imagem ───────────────────────── */

/**
 * Legenda que já vem gravada na imagem (burned-captions.js, medida uma vez por vídeo). chopped: o recorte do formato
 * corta a da gravação nas laterais. Falha de leitura vale como "não tem" (o corte sai como antes).
 */
async function burnedOf(pid, src, format) {
  try {
    const bc = require('../vision/burned-captions').burnedCaptions;
    const r = await bc.detect(pid, src.mediaName);
    return r?.detected ? { detected: true, band: r.band, chopped: bc.chopped(r, src, format) } : { detected: false };
  } catch { return { detected: false }; }
}

/** Faixa medida → clip.regionBlur (a mesma em todos os pedaços da gravação). */
const coverOf = (mediaName, band) => ({ mediaName, amount: 70, label: 'Legenda da gravação', regions: [{ x: band.x0, y: band.y0, w: r3(band.x1 - band.x0), h: r3(band.y1 - band.y0) }] });

const burnedNote = b => (b.chopped
  ? 'Há possível texto na imagem que o recorte pode aparar nas laterais. Use burnedCaptions "cover" para desfocar essa faixa se desejar.'
  : 'Há possível texto na imagem. Use burnedCaptions "cover" para desfocar essa faixa se desejar.');

/* ───────────────────────── sugestões ───────────────────────── */

// título a partir da primeira frase: sem a pontuação solta do fim, cortado numa palavra
// título sugerido a partir da primeira frase: longa demais, fecha na última vírgula (ou ponto e vírgula, dois
// pontos, travessão) que deixa uma ideia inteira; sem pausa assim, corta na palavra e não termina em artigo,
// preposição ou conjunção ("…atual dos…" vira "…atual…")
const TITLE_MAX = 64;
const TITLE_TAIL = /\s+(?:a|o|as|os|um|uma|uns|umas|de|da|do|das|dos|em|na|no|nas|nos|para|pra|por|pelo|pela|com|sem|e|ou|que|se|ao|à|aos|às|mas|como|seu|sua|seus|suas|meu|minha|este|esta|esse|essa|isso|muito|mais)$/iu;
const tidyTitle = s => {
  let t = String(s || '').replace(/\s+/g, ' ').trim().replace(/[\s,;:.…–—-]+$/u, '');
  if (t.length > TITLE_MAX) {
    const head = t.slice(0, TITLE_MAX + 1);
    const pause = Math.max(...[...head.matchAll(/[,;:]\s|\s[–—]\s/gu)].map(m => m.index).filter(i => i >= 24));
    if (Number.isFinite(pause)) t = head.slice(0, pause).trim();
    else {
      t = head.replace(/\s+\S*$/, '');
      for (let k = 0; k < 3 && TITLE_TAIL.test(t); k++) t = t.replace(TITLE_TAIL, '');
      t = `${t}…`;
    }
  }
  return t || 'Corte';
};
/**
 * Trechos candidatos sem ler a transcrição: começo e fim em frase, ideia desenvolvida, pausas curtas (a mesma busca
 * dos Shorts antigos). Cada um já passou pelo check (os que têm erro saem); alreadyCut marca o que já virou corte.
 * É o ponto de partida da pessoa (botão Shorts); a busca não entende o assunto, então o agente lê antes de montar.
 */
async function suggest(pid, args = {}, { byPerson = false } = {}) {
  const src = await sourceOf(pid, args.mediaName);
  const ctx = context(pid, src, { byPerson });
  const opts = normalizeOpts(args);
  const len = LENGTHS[args.length] || LENGTHS.mid;
  const range = {
    minSeconds: Number.isFinite(+args.minSeconds) ? +args.minSeconds : len.minSeconds,
    maxSeconds: Number.isFinite(+args.maxSeconds) ? +args.maxSeconds : len.maxSeconds,
    targetSeconds: Number.isFinite(+args.targetSeconds) ? +args.targetSeconds : len.targetSeconds
  };
  const burnedP = burnedOf(pid, src, opts.format); // lê ~24 quadros enquanto a busca roda
  const requested = clamp(Math.round(+args.count || 6), 1, 12);
  const found = await require('./multi-shorts').suggest(pid, { ...range, mediaName: src.mediaName, count: requested + 4, direction: args.direction });
  const blackStart = found.some(c => c.end >= src.duration - 0.6) ? await closingBlackStart(pid, src) : undefined;
  const existing = existingCuts(pid).filter(e => !e.mediaName || e.mediaName === src.mediaName);
  const candidates = [];
  found.forEach((c, i) => {
    const clip = { title: tidyTitle(c.title), hook: c.hook, payoff: c.payoff, reason: (c.reasons || []).join(' '), segments: [suggestedSegment(ctx.words, c)] };
    const r = checkClip(ctx, src, clip, i, { ...opts, length: range, blackStart });
    if (!r.source || r.issues.some(x => x.level === 'error')) return;
    const span = r.source.reduce((n, [a, b]) => n + b - a, 0);
    const done = existing.find(e => overlapSeconds(r.source, e.list) > span * 0.5);
    candidates.push({ id: `s${r3(c.start)}-${r3(c.end)}`, rank: c.rank, title: clip.title, hook: c.hook, payoff: c.payoff, text: c.text,
      start: r.source[0][0], end: r.source[r.source.length - 1][1], duration: r.duration, segments: clip.segments,
      reason: clip.reason, needsEditorialReview: c.needsEditorialReview,
      review: [...new Set([...r.issues.filter(x => x.level === 'warning').map(x => x.message),
        ...(c.review || []).filter(s => !s.startsWith('Consulte a avaliação técnica') && !s.startsWith('Revise o ritmo'))])],
      ...(c.channelPromotion ? { channelPromotion: true } : {}),
      ...(done ? { alreadyCut: { cutId: done.cutId, title: done.title, sequence: done.sequence } } : {}) });
  });
  // sequência de cortes no mesmo formato para acrescentar (as sugestões entram no fim dela)
  const seqs = require('../timeline/sequences');
  const comp = require('../../engine/compositor');
  let sequence = null;
  for (const s of seqs.list(pid).sequences) {
    let tl; try { tl = seqs.read(pid, s.id); } catch { continue; }
    const n = comp.cutRanges(tl).length;
    if (n && tl.settings.aspectRatio === opts.format && (!sequence || s.active)) sequence = { id: s.id, name: s.name, cuts: n };
  }
  const dues = (loadState(pid).builds || []).flatMap(b => (b.cards || []).map(c => c.due)).filter(Boolean).sort();
  const sources = (await videosOf(pid)).filter(m => m.duration >= 30).sort((a, b) => b.duration - a.duration).slice(0, 12).map(m => ({ mediaName: m.name, displayName: m.displayName || m.name, duration: r3(m.duration) }));
  const burned = await burnedP;
  const best = candidates.sort((a, b) => a.rank - b.rank).slice(0, requested);
  return { mediaName: src.mediaName, displayName: src.displayName, duration: r3(src.duration), format: opts.format, platform: opts.platform, candidates: best.sort((a, b) => a.start - b.start), sequence, lastDue: dues.pop() || null, sources,
    burnedCaptions: burned.detected ? { detected: true, chopped: burned.chopped, mode: 'keep', note: burnedNote(burned) } : { detected: false },
    note: 'Sugestões ranqueadas por contexto da abertura, continuidade e sinais de desfecho. Os avisos destacam os pontos que precisam de revisão.' };
}

function publicCheck(res) {
  return {
    mediaName: res.src.mediaName, format: res.opts.format, platform: res.opts.platform, tighten: res.opts.tighten,
    ok: res.results.every(r => r.ok),
    clips: res.results.map(({ _snapped, _pieces, _closing, ...r }) => r),
    note: 'Erros impedem a montagem. Avisos marcados blocking precisam ser corrigidos ou justificados em accept: { código: "por quê" } no próprio corte.'
  };
}

/* ───────────────────────── montagem ───────────────────────── */

const jobs = new Map(); // pid → job em andamento ou o último

function captionChunks(words, pieces, prefix, fmt) {
  const out = [];
  for (const p of pieces) {
    let inside = [];
    for (let i = p.from; i <= p.to; i++) {
      const w = words[i], mid = (w.start + w.end) / 2;
      if (mid < p.start || mid > p.end) continue;
      const previous = inside.at(-1);
      if (previous && /\d$/.test(previous.text) && /^%[.!?…,;:]*$/.test(w.text) && w.start - previous.end <= .45) {
        inside[inside.length - 1] = { ...previous, text: previous.text + w.text, end: Math.max(previous.end, w.end) };
      } else inside.push(w);
    }
    if (fmt.vocabulary?.length) inside = require('../speech/caption-service').captionService.channelSpelling(inside, fmt.vocabulary);
    const chunks = [];
    let cur = [];
    const flush = () => {
      if (cur.length) chunks.push(cur);
      cur = [];
    };
    const boundary = /[.!?…,;:]["”']?$/;
    for (const w of inside) {
      const prev = cur[cur.length - 1];
      if (prev && (w.startsSentence || w.start - prev.end > 0.45 || cur.length >= fmt.words || cur.map(x => x.text).join(' ').length + 1 + w.text.length > fmt.chars)) flush();
      cur.push(w);
      if (boundary.test(w.text)) flush();
    }
    flush();
    for (let i = 1; i < chunks.length; i++) {
      const before = chunks[i - 1], lone = chunks[i][0], last = before.at(-1);
      if (chunks[i].length === 1 && !lone.startsSentence && boundary.test(lone.text) && before.length >= 3 && !boundary.test(last.text) &&
          lone.start - last.end <= 0.32 && last.text.length + 1 + lone.text.length <= fmt.chars) {
        chunks[i].unshift(before.pop());
      }
    }
    for (const group of chunks) out.push({ words: group, offset: p.at - p.start, start: p.at, end: p.at + p.end - p.start });
  }
  const list = out.map(ch => {
    const start = r3(Math.max(ch.start, ch.words[0].start + ch.offset));
    const spokenEnd = ch.words[ch.words.length - 1].end + ch.offset + 0.06;
    return { id: `${prefix}c${crypto.randomBytes(4).toString('hex')}`, text: ch.words.map(w => w.text).join(' '), start,
      end: r3(Math.min(ch.end, Math.max(start + 0.25, spokenEnd))),
      words: ch.words.map(w => ({ w: w.text, t: r3(Math.max(0, w.start + ch.offset - start)), d: r3(Math.max(0.05, w.end - w.start)) })) };
  });
  return list.flatMap(({ end, ...cue }, i) => {
    const duration = r3(Math.min(end, list[i + 1]?.start ?? end) - cue.start);
    return duration >= 1 / 240 ? [{ ...cue, duration }] : [];
  });
}

function captionLook(tl, workspaceId, vertical) {
  let cs = null;
  try {
    if (!tl.brand) { const sp = require('../direction/style-profiles'); cs = sp.captionStyle(sp.resolveProfile(vertical ? 'shorts-vertical' : 'youtube-dynamic', null, workspaceId), { width: tl.settings.width, height: tl.settings.height }); }
  } catch { cs = null; }
  return { preset: tl.brand?.captionPreset || (vertical ? 'cap-pop' : 'caption'), ...(cs ? { style: cs.style, transform: cs.transform } : {}) };
}

function captionBelowPicture(settings, source) {
  const { width, height } = settings;
  const sw = source.width || 1920, sh = source.height || 1080;
  const bottom = (height + sh * Math.min(width / sw, height / sh)) / 2;
  const y = Math.min(height * 0.76, bottom + Math.max(height * 0.07, (height - bottom) * 0.3));
  return y >= bottom + height * 0.05 ? Math.round(y - height / 2) : null;
}

/** ajustes de áudio que a pessoa já fez na gravação (limpeza, voz) vão junto para os cortes */
function audioOfSource(pid, mediaName) {
  try {
    const tl = require('../timeline/sequences').read(pid, 'main');
    const c = (tl.clips || []).find(x => x.mediaName === mediaName && (x.audio?.cleanup || x.audio?.voice));
    if (!c) return null;
    return { ...(c.audio.cleanup ? { cleanup: c.audio.cleanup } : {}), ...(c.audio.voice ? { voice: c.audio.voice } : {}) };
  } catch { return null; }
}

function layoutOps(pid, res, clips, tl, startAt, project) {
  const { words } = res.ctx;
  const cutLook = require('./cut-look');
  const lookName = res.opts.look || 'plain';
  const lookCap = cutLook.captionOf(tl, lookName);
  const fmt = { ...FORMATS[res.opts.format], ...(cutLook.LOOKS[lookName]?.chunk || {}), vocabulary: res.opts.profile?.shorts.vocabulary };
  const vertical = tl.settings.height > tl.settings.width;
  const vTrack = tl.tracks.find(t => t.type === 'video' && t.role === 'main')?.id || tl.tracks.find(t => t.type === 'video')?.id || 'v1';
  // marca do projeto manda na legenda; senão o estilo do corte; o "simples" usa o perfil do formato
  const look = tl.brand?.captionPreset || !lookCap ? captionLook(tl, project.workspaceId, vertical) : lookCap;
  const full = res.opts.fullFrame;
  const { editorial } = res.opts;
  const below = full ? captionBelowPicture(tl.settings, res.src) : null;
  const captionTransform = below === null ? look.transform : { ...look.transform, y: below };
  const carry = audioOfSource(pid, res.src.mediaName);
  const ops = [], cuts = [], videoIds = [], closingHolds = [];
  const frame = require('../../engine/timebase').frameTime(1, tl.settings.fpsRate || tl.settings.fps || 30);
  let t = startAt;
  res.results.forEach((r, k) => {
    const clip = clips[k];
    const prefix = `hc${crypto.randomBytes(3).toString('hex')}`;
    const ids = [];
    const cutStart = t;
    const pieces = r._pieces.map(p => ({ ...p, at: 0 }));
    pieces.forEach((p, j) => {
      const id = `${prefix}v${j + 1}`;
      p.at = t;
      const dur = r3(p.end - p.start);
      ops.push({ type: 'addMedia', clipId: id, mediaName: res.src.mediaName, trackId: vTrack, start: r3(t), duration: dur, inPoint: p.start, speed: 1,
        transform: { fit: full ? 'contain' : 'cover', x: 0, y: 0, scale: 1 },
        audio: { volume: 1, fadeIn: j === 0 ? 0.04 : 0, fadeOut: j === pieces.length - 1 ? r._closing?.fadeOut || 0 : 0 } });
      if (carry) ops.push({ type: 'setClip', clipId: id, props: { audio: carry } });
      if (res.opts.cover) ops.push({ type: 'setClip', clipId: id, props: { regionBlur: coverOf(res.src.mediaName, res.opts.cover) } });
      ids.push(id); videoIds.push({ id, cutIndex: k });
      t = r3(t + dur);
    });
    if (r._closing?.hold && pieces.length) {
      const p = pieces.at(-1), id = `${prefix}hold`;
      // Quando a próxima fala já começa, o último quadro dá o respiro sem importar a próxima frase.
      ops.push({ type: 'addMedia', clipId: id, trackId: vTrack, mediaName: res.src.mediaName, label: 'Respiro final',
        start: t, duration: r._closing.hold, inPoint: r3(Math.max(p.start, p.end - frame)),
        freeze: true, transform: { fit: 'cover' }, audio: { muted: true } });
      closingHolds.push({ id, previous: ids.at(-1) });
      ids.push(id);
      t = r3(t + r._closing.hold);
    }
    if (clip.captions !== false && res.opts.captions !== false) {
      const list = captionChunks(words, pieces, prefix, fmt);
      if (list.length) {
        ops.push({ type: 'addCaptions', trackId: 'cap1', exactDuration: true, stylePreset: look.preset, ...(look.style ? { style: look.style } : {}), ...(captionTransform ? { transform: captionTransform } : {}), captions: list });
        ids.push(...list.map(c => c.id));
      }
    }
    const headline = String(clip.headline || '').trim().slice(0, 90);
    if (headline && !editorial) {
      const hid = `${prefix}h`;
      ops.push(cutLook.titleOp(tl, lookName, { clipId: hid, text: headline, start: cutStart, duration: t - cutStart }) ||
        { type: 'addText', clipId: hid, text: headline, start: r3(cutStart), duration: r3(t - cutStart), preset: vertical ? 'callout' : 'tag',
          style: vertical ? { fontSize: Math.round(tl.settings.width * 0.06), maxWidth: 0.86 } : undefined });
      ids.push(hid);
    }
    const cutId = `${prefix}`;
    ops.push({ type: 'addCut', cutId, clipIds: ids, title: r.title, hook: clip.hook, reason: clip.reason, payoff: clip.payoff, headline: headline || undefined, look: lookName,
      ...(editorial ? { finish: 'editorial', graphics: clip.graphics } : {}),
      publish: clip.publish, createdBy: 'highlight_clips', source: { mediaName: res.src.mediaName, ranges: r.source, profileId: res.opts.profile?.id },
      review: r.issues.filter(i => i.level !== 'info').map(i => ({ code: i.code, level: i.level, message: i.accepted ? `${i.message} — aceito: ${i.accepted}` : i.message })) });
    cuts.push({ cutId, index: k + 1, title: r.title, start: r3(cutStart), end: r3(t) });
  });
  return { ops, cuts, videoIds, closingHolds, end: t };
}

function matchClosingFrames(pid, holds, who) {
  if (!holds.length) return;
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { prop } = require('../../engine/compositor');
  const tl = timelineEngine.getTimeline(pid);
  const clips = new Map(tl.clips.map(c => [c.id, c]));
  const ops = [];
  for (const { id, previous } of holds) {
    const hold = clips.get(id), clip = clips.get(previous);
    if (!hold || !clip || Math.abs(hold.start - clip.start - clip.duration) > 0.002) continue;
    const at = hold.inPoint - clip.inPoint;
    const transform = { ...clip.transform, x: prop(clip, 'x', at), y: prop(clip, 'y', at), scale: prop(clip, 'scale', at) };
    ops.push({ type: 'setClip', clipId: id, props: { transform, fill: clip.fill, regionBlur: clip.regionBlur, cameraAnchor: clip.cameraAnchor } });
    const zoom = prop(clip, 'camera.zoom', at);
    if (Number.isFinite(zoom) && zoom !== 1) ops.push({ type: 'applyKeyframes', clipId: id, keyframes: { 'camera.zoom': [{ t: 0, v: zoom }] } });
  }
  if (ops.length) timelineEngine.applyOperations(pid, ops, { ...who, expectedRevision: tl.revision, tool: 'highlight_clips', summary: 'Cortes: respiro depois da última frase' });
}

async function reframeAll(pid, videoIds, src, who, job) {
  const reframe = require('../vision/continuous-reframe');
  const vc = require('./vertical-cuts');
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { mediaService } = require('../media/media-service');
  const tl0 = timelineEngine.getTimeline(pid);
  const byId = new Map(tl0.clips.map(c => [c.id, c]));
  const clips = videoIds.map(v => byId.get(v.id)).filter(Boolean);
  if (!clips.length) return { applied: 0 };
  // rosto: uma leitura só para todos os trechos (um navegador), depois cada clipe usa as amostras
  let faces = null, faceNote = null;
  try {
    const file = mediaService.resolveMediaFile(pid, src.mediaName);
    const ranges = vc.mergeRanges(clips.map(c => ({ start: Math.max(0, c.inPoint - 0.2), end: c.inPoint + c.duration + 0.2 })));
    const total = ranges.reduce((n, r) => n + r.end - r.start, 0);
    job.step = 'Procurando rostos nos trechos';
    faces = await vc.faceSamples(pid, file, { width: src.width || 1920, height: src.height || 1080 }, ranges, total > 900 ? 2 : total > 400 ? 3 : 4);
  } catch (e) { faceNote = String(e.message || e).slice(0, 200); }
  const plans = [];
  for (const [i, c] of clips.entries()) {
    job.step = `Enquadrando ${i + 1} de ${clips.length}`;
    job.progress = 0.4 + 0.45 * (i / clips.length);
    try {
      plans.push({ clip: c, plan: await reframe.analyze(pid, { clipId: c.id, content: 'auto', layout: 'auto' }, { faceCache: faces || undefined }) });
    } catch (e) {
      plans.push({ clip: c, error: String(e.message || e).slice(0, 160) });
      if (e.code === 'REVISION_CONFLICT') break;
    }
  }
  // Um enquadramento por corte. Cada pedaço (pausas encurtadas) decide sozinho, e o pedaço em que o detector não achou
  // o rosto caía no quadro inteiro com tarja (ou em outro ponto da imagem): o corte pulava entre rosto e tela cheia.
  // Vale o que domina em duração: corte de rosto refaz o pedaço sem rosto no rosto mediano do corte; corte de quadro
  // inteiro refaz o pedaço recortado no quadro inteiro.
  let unified = 0;
  const groups = new Map();
  for (const p of plans) if (p.plan) { const k = p.clip.cut || p.clip.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const dur = ps => ps.reduce((n, p) => n + p.clip.duration, 0);
    const onFace = p => p.plan.layout !== 'contain' && p.plan.observations?.faceSamples > 0;
    const total = dur(list), faced = list.filter(onFace), contained = list.filter(p => p.plan.layout === 'contain');
    let redo = [], args = null;
    if (dur(faced) >= total / 2) {
      const box = faceBoxIn(faces, faced.map(p => p.clip));
      if (box) { redo = list.filter(p => !onFace(p)); args = { target: box }; }
    } else if (dur(contained) >= total / 2) { redo = list.filter(p => p.plan.layout !== 'contain'); args = { layout: 'contain' }; }
    for (const p of redo) {
      job.step = 'Igualando o enquadramento dentro de cada corte';
      try {
        p.plan = await reframe.analyze(pid, { clipId: p.clip.id, content: 'auto', ...args }, { faceCache: faces || undefined });
        unified++;
      } catch { /* fica o plano de antes */ }
    }
  }
  const ops = [], report = [];
  // corte em quadro inteiro: a legenda desce para a faixa de baixo, sem cobrir a imagem,
  // e fica acima da interface do aplicativo (78% da altura)
  const capY = captionBelowPicture(tl0.settings, src);
  if (capY !== null) for (const [key, list] of groups) {
    if (!list.every(p => p.plan?.layout === 'contain')) continue;
    for (const c of tl0.clips) if (c.cut === key && c.type === 'caption') { ops.push({ type: 'setClip', clipId: c.id, props: { transform: { y: capY } } }); }
  }
  for (const p of plans) {
    if (p.plan) {
      ops.push(...p.plan.operations.filter(o => o.type === 'applyKeyframes'));
      report.push({ clipId: p.clip.id, layout: p.plan.layout });
    }
    else report.push({ clipId: p.clip.id, error: p.error });
  }
  if (!ops.length) return { applied: 0, report, faceNote };
  // a pessoa pode ter editado enquanto isso: só entram os clipes que continuam como foram montados
  const now = timelineEngine.getTimeline(pid);
  const cur = new Map(now.clips.map(c => [c.id, c]));
  const same = id => { const a = byId.get(id), b = cur.get(id); return a && b && a.start === b.start && a.duration === b.duration && a.inPoint === b.inPoint && !Object.keys(b.keyframes || {}).length; };
  const valid = ops.filter(o => same(o.clipId));
  const framed = valid.filter(o => o.type === 'applyKeyframes').length;
  if (valid.length) timelineEngine.applyOperations(pid, valid, { ...who, expectedRevision: now.revision, tool: 'highlight_clips', summary: `Cortes: câmera acompanhando quem fala (${framed} trechos)` });
  return { applied: framed, skipped: ops.filter(o => o.type === 'applyKeyframes').length - framed, unified, fills: 0, captionsMoved: valid.filter(o => o.props?.transform).length, layouts: report.reduce((m, x) => { const k = x.layout || 'erro'; m[k] = (m[k] || 0) + 1; return m; }, {}), faceNote };
}

/** Rosto mediano (o maior de cada amostra) nos trechos da gravação usados por estes clipes: [x, y, w, h] normalizado. */
function faceBoxIn(faces, clips) {
  if (!faces?.times?.length) return null;
  const ranges = clips.map(c => [c.inPoint, c.inPoint + c.duration * (Number(c.speed) || 1)]);
  const boxes = [];
  faces.times.forEach((t, i) => {
    if (!ranges.some(([a, b]) => t >= a - 0.05 && t <= b + 0.05)) return;
    const f = [...(faces.faces[i] || [])].sort((x, y) => y.w * y.h - x.w * x.h)[0];
    if (f) boxes.push(f);
  });
  if (boxes.length < 3) return null;
  const med = k => { const v = boxes.map(b => b[k]).sort((x, y) => x - y); return v[Math.floor(v.length / 2)]; };
  const w = Math.min(1, med('w')), h = Math.min(1, med('h'));
  const x = Math.max(0, Math.min(1 - w, med('x'))), y = Math.max(0, Math.min(1 - h, med('y')));
  return [x, y, w, h].map(v => Math.round(v * 1e4) / 1e4);
}

async function runBuild(pid, res, args, who, job) {
  const seqs = require('../timeline/sequences');
  const { timelineEngine, resolveDimensions } = require('../timeline/timeline-engine');
  const project = storage.getProject(pid);
  const clips = args.clips;
  job.step = 'Criando a sequência';
  let seqId = args.appendTo ? String(args.appendTo) : null;
  if (seqId) {
    if (!seqs.list(pid).sequences.some(s => s.id === seqId)) fail('SEQUENCE_NOT_FOUND', 'Sequência de cortes não encontrada.', 404);
    seqs.activate(pid, seqId);
  } else {
    const made = seqs.create(pid, { from: 'empty', name: String(args.sequenceName || 'Cortes').slice(0, 60), aspectRatio: res.opts.format, resolution: args.resolution || '1080p', client: who.client, summary: 'Sequência de cortes criada' });
    seqId = made.id;
  }
  let tl = timelineEngine.getTimeline(pid);
  if (tl.settings.aspectRatio !== res.opts.format && !args.appendTo) {
    const [w, h] = resolveDimensions(res.opts.format, tl.settings.resolution);
    timelineEngine.applyOperations(pid, [{ type: 'setSettings', aspectRatio: res.opts.format, width: w, height: h }], { ...who, tool: 'highlight_clips', summary: 'Formato dos cortes' });
    tl = timelineEngine.getTimeline(pid);
  }
  job.step = 'Montando os cortes'; job.progress = 0.1;
  const startAt = args.appendTo ? tl.duration : 0;
  const fullFrame = args.framing === 'full';
  const lay = layoutOps(pid, { ...res, opts: { ...res.opts, captions: args.captions, look: args.look, profile: args.profile, fullFrame, cover: args.burned?.mode === 'cover' ? args.burned.band : null } }, clips, tl, startAt, project);
  const settings = [{ type: 'setSettings', audioNormalize: true, clippingProtection: true }];
  const music = tl.tracks.find(t => t.role === 'music' && !t.locked);
  if (args.profileAssets?.music && music && !tl.settings.audioDucking?.enabled && !tl.clips.some(c => c.trackId === music.id)) {
    settings.push({ type: 'configureDucking', enabled: true, musicTrackId: music.id, mode: 'broadband', thresholdDb: -27,
      reductionDb: -9, minGainDb: -9, attackMs: 55, releaseMs: 360 });
  }
  const applied = timelineEngine.applyOperations(pid, [...settings, ...lay.ops], { ...who, expectedRevision: tl.revision, tool: 'highlight_clips', summary: `${lay.cuts.length} corte(s) de "${res.src.displayName}"` });
  job.sequence = seqId; job.cuts = lay.cuts; job.progress = 0.35;
  // reenquadramento quando o formato pede (vídeo deitado em 9:16 ou 1:1)
  let reframe = null;
  const srcRatio = (res.src.width || 16) / (res.src.height || 9), dstRatio = applied.timeline.settings.width / applied.timeline.settings.height;
  if (!fullFrame && FORMATS[res.opts.format].reframe && args.reframe !== false && Math.abs(srcRatio - dstRatio) / dstRatio > 0.15) {
    try { reframe = await reframeAll(pid, lay.videoIds, res.src, who, job); }
    catch (e) { reframe = { applied: 0, error: String(e.message || e).slice(0, 200) }; }
  }
  // estilo: movimento da câmera nas frases e ênfases, palavras de peso na legenda, efeitos e trilha (depois do
  // enquadramento, que só mexe em clipes sem keyframes)
  let look = null;
  try { job.progress = 0.88; look = await require('./cut-look').applyLook(pid, { look: args.look, cuts: lay.cuts, videoIds: fullFrame ? [] : lay.videoIds, who, job }); }
  catch (e) { look = { look: args.look, applied: false, error: String(e.message || e).slice(0, 200) }; }
  matchClosingFrames(pid, lay.closingHolds, who);
  if (args.profile) require('./shorts-finish').applyProfile(pid, args.profile, args.profileAssets, lay.cuts, who);
  const cards = args.board === true ? boardCards(pid, res, lay.cuts, args.schedule, who) : null;
  const st = loadState(pid);
  st.builds = [{ id: job.id, sequence: seqId, mediaName: res.src.mediaName, format: res.opts.format, platform: res.opts.platform, cuts: lay.cuts.map(c => c.cutId), ...(cards ? { cards } : {}), at: new Date().toISOString(), by: who.client || null }, ...(st.builds || [])].slice(0, 20);
  saveState(pid, st);
  try { require('../project/change-feed').publish(pid, 'creative', { kind: 'cuts-built', sequence: seqId, count: lay.cuts.length }); } catch { /* opcional */ }
  return { sequence: seqId, cuts: lay.cuts, reframe, look, ...(args.profile ? { profile: { id: args.profile.id, name: args.profile.name } } : {}), ...(cards ? { cards } : {}) };
}

const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** board: um cartão no Quadro por corte, ligado a este projeto; schedule distribui as datas (Calendário). */
function boardCards(pid, res, cuts, schedule, who) {
  const org = require('../project/organizer');
  const sch = schedule && typeof schedule === 'object' && /^\d{4}-\d{2}-\d{2}$/.test(schedule.start || '') ? schedule : null;
  const every = clamp(Math.round(+sch?.everyDays || 1), 1, 30);
  return cuts.map((c, k) => {
    const due = sch ? addDays(sch.start, k * every) : null;
    const r = res.results[k], hook = String(res.clips?.[k]?.hook || '').trim();
    const where = r?.source?.length ? ` · ${clock(r.source[0][0])}–${clock(r.source[r.source.length - 1][1])}` : '';
    try {
      const card = org.addCard({ title: c.title, notes: `Corte de “${res.src.displayName}”${where}${hook ? `\n${hook.slice(0, 200)}` : ''}`, labels: ['Corte'], due, projectId: pid }, who.client || 'highlight_clips').card;
      return { cutId: c.cutId, cardId: card.id, due };
    } catch (e) { return { cutId: c.cutId, due, error: String(e.message || e).slice(0, 160) }; }
  });
}

async function build(pid, args = {}, who = {}) {
  const running = jobs.get(pid);
  if (running && running.status === 'running') fail('BUILD_BUSY', 'Já há uma montagem de cortes em andamento neste projeto. Acompanhe com action=status.', 409, { job: publicJob(running) });
  // pela interface quem escolhe é a pessoa (lista de sugestões): sem exigir a leitura, avisos aceitos e anotados
  const cutLook = require('./cut-look');
  if (args.look !== undefined && !cutLook.LOOK_IDS.includes(args.look)) fail('INVALID_ARGUMENTS', `look: ${cutLook.LOOK_IDS.join(', ')}.`);
  const kits = require('../project/brand-kits').brandKits;
  const profile = args.profileId ? kits.get(args.profileId) : null;
  if (profile && !profile.shorts) fail('SHORTS_PROFILE_NOT_CONFIGURED', 'Configure os Shorts desse perfil de canal.');
  const res = await check(pid, args, { byPerson: who.transport === 'web', profile });
  res.clips = args.clips;
  args = { ...args, profile, look: cutLook.lookOf(args.look || profile?.shorts.look, res.opts.format) };
  if (!res.results.every(r => r.ok)) fail('CUTS_NOT_COHESIVE', 'Há cortes com erro de coesão. Corrija (ou justifique os avisos em accept) e mande de novo.', 422, { check: publicCheck(res) });
  const burned = await burnedOf(pid, res.src, res.opts.format);
  if (burned.detected) {
    burned.mode = args.burnedCaptions === 'cover' ? 'cover' : 'keep';
    if (args.burnedCaptions === 'keep' && args.captions === undefined) args = { ...args, captions: false };
    if (burned.mode === 'keep' && args.captions === true) burned.note = 'Se já houver legenda na imagem, as duas podem ficar visíveis.';
    args = { ...args, burned };
  } else if (args.burnedCaptions === 'cover') burned.note = 'Não achei legenda na imagem desta gravação: nada foi coberto.';
  // legenda da fala inteira é decisão editorial (editorial_preferences): sem preferência, o agente decide e diz por quê
  if (args.captions !== false) {
    const block = require('../direction/editorial-preferences').editorialPreferences.captionBlock(pid, 'full', { reason: args.captionReason, userAction: who.transport === 'web' });
    if (block?.code === 'CAPTIONS_NEED_DECISION') fail(block.code, `${block.message} Em cortes verticais a legenda costuma decidir a retenção: captions=true com captionReason, ou captions=false.`, 409);
    if (block && args.captions === true) fail(block.code, block.message, 409);
    if (block) args = { ...args, captions: false, captionsSkipped: block.message };
  }
  if (jobs.get(pid)?.status === 'running') fail('BUILD_BUSY', 'Já há uma montagem de cortes em andamento neste projeto.', 409);
  const job = { id: uid('cutsjob'), pid, status: 'running', step: 'Preparando', progress: 0, startedAt: new Date().toISOString(), count: args.clips.length };
  jobs.set(pid, job);
  job.promise = Promise.resolve().then(async () => {
    if (profile) args.profileAssets = await kits.shortsMedia(pid, profile);
    return runBuild(pid, res, args, who, job);
  }).then(out => {
    Object.assign(job, { status: 'done', step: 'Pronto', progress: 1, result: out, finishedAt: new Date().toISOString() });
  }, err => {
    Object.assign(job, { status: 'failed', step: 'Falhou', error: String(err.message || err).slice(0, 400), code: err.code || null, finishedAt: new Date().toISOString() });
  });
  const wait = clamp(Number(args.wait ?? 50), 0, 110) * 1000;
  await Promise.race([job.promise, new Promise(r => setTimeout(r, wait).unref?.())]);
  return { ...publicJob(job), look: args.look, check: publicCheck(res).clips.map(c => ({ index: c.index, title: c.title, duration: c.duration, issues: c.issues })), ...(args.captionsSkipped ? { captions: `sem legendas: ${args.captionsSkipped}` } : {}),
    ...(burned.detected || burned.note ? { burnedCaptions: { detected: burned.detected, ...(burned.detected ? { chopped: burned.chopped, mode: burned.mode, captions: args.captions !== false } : {}), ...(burned.note ? { note: burned.note } : {}) } } : {}) };
}

function publicJob(job) {
  if (!job) return { status: 'idle' };
  const { promise, pid, ...rest } = job;
  const out = { ...rest, progress: Math.round((job.progress || 0) * 100) };
  if (job.status === 'done') out.next = 'Olhe os quadros de cada corte (render action=frame no começo de cada um), ajuste o que for preciso na sequência e exporte com highlight_clips action=export.';
  if (job.status === 'running') out.next = 'Ainda montando: acompanhe com highlight_clips action=status.';
  return out;
}

function status(pid) { return publicJob(jobs.get(pid)); }

/* ───────────────────────── lista, dados, exportação ───────────────────────── */

function sequenceWithCuts(pid, wanted) {
  const seqs = require('../timeline/sequences');
  const comp = require('../../engine/compositor');
  const list = seqs.list(pid);
  const order = wanted ? [wanted] : [list.active, ...(loadState(pid).builds || []).map(b => b.sequence), ...list.sequences.map(s => s.id)];
  for (const id of order) {
    if (!list.sequences.some(s => s.id === id)) continue;
    const tl = seqs.read(pid, id);
    const cuts = comp.cutRanges(tl);
    if (cuts.length || wanted) return { id, name: list.sequences.find(s => s.id === id)?.name, tl, cuts, active: id === list.active };
  }
  return null;
}

function selectedCut(pid, args) {
  const sequence = sequenceWithCuts(pid, args.sequence);
  const cut = sequence?.cuts.find(c => c.id === args.cutId);
  if (!cut) fail('CUT_NOT_FOUND', 'Corte não encontrado nessa sequência.', 404);
  return { sequence, cut };
}

async function reviewCut(pid, args) {
  const { sequence, cut } = selectedCut(pid, args);
  const edits = require('./shorts-review-edits');
  const endClip = edits.endingClip(sequence.tl, cut);
  let ending = null;
  if (endClip) {
    try {
      const duration = endClip.mediaDuration || (await sourceOf(pid, endClip.mediaName)).duration;
      ending = edits.endBounds(endClip, cut, duration);
    } catch { /* cut stays reviewable if the original is offline */ }
  }
  const captions = sequence.tl.clips.filter(c => c.cut === cut.id && c.type === 'caption')
    .sort((a, b) => a.start - b.start)
    .map(c => ({ id: c.id, start: r3(c.start - cut.start), duration: c.duration, text: c.text }));
  const music = edits.musicClips(sequence.tl, cut);
  return { sequence: sequence.id, active: sequence.active, revision: sequence.tl.revision, cut, captions, ending,
    reusedFootage: edits.reusedFootage(sequence.tl, cut),
    music: music.length ? { volume: music[0].audio?.volume ?? 1, muted: music.every(c => c.audio?.muted) } : null };
}

function editableReview(pid, args) {
  const selected = selectedCut(pid, args);
  const { sequence } = selected;
  if (!sequence.active) fail('SEQUENCE_NOT_ACTIVE', 'Abra a sequência deste corte para editar as legendas.', 409);
  if (String(args.expectedRevision) !== String(sequence.tl.revision)) fail('REVISION_CONFLICT', 'A sequência mudou. Feche e abra a revisão antes de editar novamente.', 409);
  return selected;
}

function applyReview(pid, args, who, ops, summary) {
  if (ops.length) require('../timeline/timeline-engine').timelineEngine.applyOperations(pid, ops, {
    ...who, expectedRevision: args.expectedRevision, tool: 'highlight_clips', summary
  });
  return reviewCut(pid, args);
}

function saveReviewCaptions(pid, args, who) {
  const { sequence, cut } = editableReview(pid, args);
  const captions = new Map(sequence.tl.clips.filter(c => c.cut === cut.id && c.type === 'caption').map(c => [c.id, c]));
  const ops = [];
  for (const edit of args.captionEdits || []) {
    const cap = captions.get(edit.id), text = String(edit.text || '').trim();
    if (!cap || !text || text.length > 160) fail('INVALID_ARGUMENTS', 'Informe o texto de uma legenda deste corte (até 160 caracteres).');
    if (text !== cap.text) ops.push({ type: 'setClip', clipId: cap.id, props: { text, words: require('./shorts-caption-review').editedWords(cap, text) } });
  }
  return applyReview(pid, args, who, ops, 'Revisar legendas de um Short');
}

async function saveEnding(pid, args, who) {
  const { sequence, cut } = editableReview(pid, args);
  const edits = require('./shorts-review-edits');
  const last = edits.endingClip(sequence.tl, cut);
  if (!last) fail('SHORT_END_UNAVAILABLE', 'Edite o final diretamente na timeline para este corte.', 422);
  const src = await sourceOf(pid, last.mediaName);
  const { words } = context(pid, src);
  const template = sequence.tl.clips.filter(c => c.type === 'caption' && c.cut === cut.id).sort((a, b) => b.start - a.start)[0];
  let vocabulary;
  if (cut.source.profileId) {
    try { vocabulary = require('../project/brand-kits').brandKits.get(cut.source.profileId).shorts?.vocabulary; }
    catch { /* the timeline keeps its captions after the kit is deleted */ }
  }
  const ops = edits.endingOps(sequence.tl, cut, last, { end: args.sourceEnd, duration: src.duration, words,
    extraCaptions: (start, end) => {
      if (!template) return [];
      const format = FORMATS[sequence.tl.settings.aspectRatio] || FORMATS['9:16'];
      const tuned = require('./cut-look').LOOKS[cut.look]?.chunk;
      const list = captionChunks(words, [{ from: wordIndexAt(words, start, 'start'), to: wordIndexAt(words, end, 'end'),
        start, end, at: last.start + start - last.inPoint }], cut.id, { ...format, ...tuned, vocabulary });
      return list.length ? [{ type: 'addCaptions', trackId: template.trackId, exactDuration: true, style: template.style,
        transform: template.transform, captions: list }, { type: 'tagCut', cutId: cut.id, clipIds: list.map(c => c.id) }] : [];
    } });
  // The media lookup is asynchronous. Recheck both the opened sequence and its revision before committing.
  editableReview(pid, args);
  return applyReview(pid, args, who, ops, 'Ajustar o fim de um Short');
}

function saveReviewAudio(pid, args, who) {
  const { sequence, cut } = editableReview(pid, args);
  if (!Number.isFinite(args.musicVolume) || args.musicVolume < 0 || args.musicVolume > 1) fail('INVALID_ARGUMENTS', 'O volume precisa estar entre 0 e 100%.');
  const clips = require('./shorts-review-edits').musicClips(sequence.tl, cut);
  const ops = clips.map(c => ({ type: 'setClip', clipId: c.id, props: { audio: { volume: args.musicVolume, muted: args.musicMuted === true } } }));
  return applyReview(pid, args, who, ops, 'Ajustar a trilha de um Short');
}

function previewCut(pid, args, who) {
  const { sequence, cut } = selectedCut(pid, args);
  if (args.expectedRevision !== undefined && String(args.expectedRevision) !== String(sequence.tl.revision)) {
    fail('REVISION_CONFLICT', 'A sequência mudou. Abra novamente a revisão para gerar a prévia.', 409);
  }
  const { renderService } = require('../export/render-service');
  const timeline = structuredClone(sequence.tl);
  if (args.audioPreview === 'source') {
    const { audioBus } = require('../../engine/compositor');
    for (const c of timeline.clips) {
      const track = timeline.tracks.find(t => t.id === c.trackId);
      if (c.sfx || (c.type === 'audio' && audioBus(track, timeline.settings.audioDucking) !== 'voice')) c.audio = { ...c.audio, muted: true };
    }
  }
  const start = args.previewTail ? Math.max(cut.start, cut.end - 5) : cut.start;
  const { job, completionPromise } = renderService.enqueueRenderJob(pid, {
    mode: 'preview', sequence: sequence.id, sequenceTimeline: timeline,
    range: { start, end: cut.end }, resolution: '720p', quality: 'draft', encoder: 'libx264',
    client: who.client, transport: who.transport
  });
  completionPromise.catch(() => {});
  return { jobId: job.id, revision: sequence.tl.revision };
}

function exportInfo(pid, cutId) {
  const st = loadState(pid);
  const { renderService } = require('../export/render-service');
  for (const b of Object.values(st.exports || {}).sort((a, b) => (b.at || '').localeCompare(a.at || ''))) {
    const item = (b.items || []).find(i => i.cutId === cutId);
    if (!item) continue;
    const job = item.jobId ? renderService.getJob(item.jobId) : null;
    return { batch: b.id, status: job?.status || item.status || 'unknown', progress: job ? Math.round(job.progress || 0) : null, outputPath: job?.outputPath || null };
  }
  return null;
}

function list(pid, args = {}) {
  const seqs = require('../timeline/sequences');
  const comp = require('../../engine/compositor');
  const out = [];
  const all = seqs.list(pid);
  for (const s of all.sequences) {
    if (args.sequence && s.id !== args.sequence) continue;
    let tl; try { tl = seqs.read(pid, s.id); } catch { continue; }
    const cuts = comp.cutRanges(tl);
    if (!cuts.length) continue;
    out.push({ sequence: s.id, name: s.name, active: s.active, format: tl.settings.aspectRatio, revision: tl.revision,
      cuts: cuts.map(c => ({ cutId: c.id, index: c.index, title: c.title, start: c.start, end: c.end, duration: c.duration, hook: c.hook, headline: c.headline, publish: c.publish,
        review: c.review, source: c.source, export: exportInfo(pid, c.id) })) });
  }
  return { sequences: out, ...(out.length ? {} : { note: 'Nenhuma sequência com cortes. O caminho: action=read (todas as páginas) → map → check → build.' }) };
}

/** A nossa legenda para um corte já montado (os trechos da gravação dele, na velocidade 1), como a montagem faz. */
async function cutCaptionsOps(pid, tl, mediaName, clips, cutId) {
  let words;
  try { ({ words } = transcriptOf(pid, await sourceOf(pid, mediaName))); } catch { return null; }
  const { width: W, height: H } = tl.settings;
  const cutLook = require('./cut-look');
  const lookName = (tl.cuts || []).find(c => c.id === cutId)?.look || 'plain';
  const fmt = { ...FORMATS[H > W ? '9:16' : H === W ? '1:1' : '16:9'], ...(cutLook.LOOKS[lookName]?.chunk || {}) };
  const pieces = clips.filter(c => !c.freeze && (Number(c.speed) || 1) === 1).sort((a, b) => a.start - b.start).map(c => {
    const start = Number(c.inPoint) || 0, end = start + c.duration;
    const from = Math.max(0, words.findIndex(w => w.end >= start));
    let to = words.length - 1;
    while (to > from && words[to].start > end) to--;
    return { start, end, at: c.start, from, to };
  });
  if (!pieces.length) return null;
  const list = captionChunks(words, pieces, `hc${crypto.randomBytes(3).toString('hex')}`, fmt);
  if (!list.length) return null;
  const lookCap = cutLook.captionOf(tl, lookName);
  const look = tl.brand?.captionPreset || !lookCap ? captionLook(tl, storage.getProject(pid)?.workspaceId, H > W) : lookCap;
  return [{ type: 'addCaptions', trackId: 'cap1', exactDuration: true, stylePreset: look.preset, ...(look.style ? { style: look.style } : {}), ...(look.transform ? { transform: look.transform } : {}), captions: list },
    { type: 'tagCut', cutId, clipIds: list.map(c => c.id) }];
}

async function update(pid, args = {}, who = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const seqs = require('../timeline/sequences');
  if (!args.cutId) fail('INVALID_ARGUMENTS', 'Informe cutId (action=list).');
  const active = seqs.list(pid).active;
  if (args.sequence && args.sequence !== active) fail('SEQUENCE_NOT_ACTIVE', 'Abra a sequência dos cortes antes (project action=sequence-open).', 409);
  const tl = timelineEngine.getTimeline(pid);
  const cut = (tl.cuts || []).find(c => c.id === args.cutId);
  if (!cut) fail('CUT_NOT_FOUND', 'Corte não encontrado na sequência aberta.', 404);
  const ops = [{ type: 'setCut', cutId: args.cutId }];
  let note = null;
  for (const k of ['title', 'hook', 'reason', 'payoff', 'notes', 'publish', 'color']) if (args[k] !== undefined) ops[0][k] = args[k];
  // legenda da gravação: cover desfoca a faixa medida nos trechos do vídeo deste corte; keep tira o desfoque
  if (['cover', 'keep'].includes(args.burnedCaptions)) {
    const mediaName = cut.source?.mediaName;
    const pieces = tl.clips.filter(c => c.cut === args.cutId && c.mediaName && c.mediaName === mediaName && !['audio', 'caption', 'text'].includes(c.type));
    if (!pieces.length) fail('NO_SOURCE_CLIPS', 'Este corte não tem trechos da gravação para cobrir.', 404);
    let band = null;
    if (args.burnedCaptions === 'cover') {
      const r = await require('../vision/burned-captions').burnedCaptions.detect(pid, mediaName);
      if (!r?.detected) fail('NO_BURNED_CAPTIONS', 'Não achei legenda na imagem desta gravação: nada a cobrir. Para outra faixa, use timeline setClip regionBlur.', 404);
      band = r.band;
    }
    for (const c of pieces) ops.push({ type: 'setClip', clipId: c.id, props: { regionBlur: band ? coverOf(mediaName, band) : null } });
    // vale o mesmo que na montagem: cover = faixa + a nossa (entra se faltar); keep = a da gravação, sem a nossa
    const ours = tl.clips.filter(c => c.cut === args.cutId && c.type === 'caption');
    if (!band && ours.length) ops.push({ type: 'deleteClips', clipIds: ours.map(c => c.id) });
    if (band && !ours.length) {
      const block = require('../direction/editorial-preferences').editorialPreferences.captionBlock(pid, 'full', { reason: 'a legenda da gravação foi coberta: a nossa entra no lugar', userAction: who.transport === 'web' });
      const add = block ? null : await cutCaptionsOps(pid, tl, mediaName, pieces, args.cutId);
      if (add) ops.push(...add);
      else note = block ? `A legenda da gravação ficou coberta e a nossa não entrou: ${block.message}` : 'A legenda da gravação ficou coberta, mas não há fala transcrita neste corte para pôr a nossa.';
    }
  }
  const r = timelineEngine.applyOperations(pid, ops, { ...who, expectedRevision: args.expectedRevision, tool: 'highlight_clips', summary: args.burnedCaptions === 'cover' ? 'Corte: legenda da gravação coberta' : args.burnedCaptions === 'keep' ? 'Corte: legenda da gravação à mostra' : 'Dados do corte' });
  return { revision: r.revision, cut: require('../../engine/compositor').cutRanges(r.timeline).find(c => c.id === args.cutId), ...(note ? { note } : {}) };
}

const fileSafe = s => String(s || '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 90) || 'Corte';

function publishText(cut) {
  const p = cut.publish || {};
  const tags = (p.hashtags || []).map(t => `#${t}`).join(' ');
  const title = p.title || cut.title;
  // sem descrição escrita, o gancho entra só se disser mais que o título (sugestões usam a mesma primeira frase)
  const bare = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const hook = String(cut.hook || '').trim().replace(/[\s,;:–—-]+$/u, '');
  const desc = p.description || (bare(hook) && !bare(title).startsWith(bare(hook)) ? hook : '');
  return [title, '', desc, '', tags].join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function writeSidecar(job, cut) {
  try {
    if (job?.status !== 'completed' || !job.outputPath || !fs.existsSync(job.outputPath)) return;
    const txt = job.outputPath.replace(/\.[a-z0-9]{3,4}$/i, '.txt');
    if (!fs.existsSync(txt)) fs.writeFileSync(txt, publishText(cut), 'utf8');
  } catch { /* o vídeo vale sem o texto */ }
}

function exportCuts(pid, args = {}, who = {}) {
  const { renderService } = require('../export/render-service');
  const { getDesktopSettings } = require('../lib/desktop-settings');
  const found = sequenceWithCuts(pid, args.sequence);
  if (!found || !found.cuts.length) fail('NO_CUTS', 'Esta sequência não tem cortes para exportar.', 404);
  const wanted = Array.isArray(args.cutIds) && args.cutIds.length ? new Set(args.cutIds) : null;
  const cuts = found.cuts.filter(c => !wanted || wanted.has(c.id));
  if (!cuts.length) fail('NO_CUTS', 'Nenhum dos cortes pedidos existe nesta sequência.', 404);
  const project = storage.getProject(pid);
  let dir = typeof args.outputDir === 'string' && args.outputDir.trim() ? args.outputDir.trim() : null;
  if (dir && !path.isAbsolute(dir)) fail('INVALID_OUTPUT_DIR', 'outputDir precisa ser um caminho absoluto.');
  const folder = fileSafe(`${project?.title || 'Projeto'} - ${found.name || 'Cortes'}`);
  if (!dir) dir = path.join(getDesktopSettings().exportsDir || storage.projectPaths(pid).exports, folder);
  else if (args.subfolder) dir = path.join(dir, folder);
  fs.mkdirSync(dir, { recursive: true });
  const batch = uid('cutexp');
  const pad = String(found.cuts.length).length < 2 ? 2 : String(found.cuts.length).length;
  const fileFormat = ['mp4', 'hevc', 'prores', 'gif'].includes(args.fileFormat) ? args.fileFormat : 'mp4';
  const ext = require('../export/export-formats').formatInfo(fileFormat).ext;
  const extra = {};
  for (const k of ['aspectRatio', 'fps', 'includeAudio', 'audioNormalize', 'clippingProtection', 'audioBitrate', 'audioSampleRate', 'videoBitrate']) if (args.render?.[k] !== undefined) extra[k] = args.render[k];
  const items = [];
  for (const c of cuts) {
    let name = `${String(c.index).padStart(pad, '0')} - ${fileSafe(c.title)}`;
    if (!args.overwrite) for (let n = 2; fs.existsSync(path.join(dir, `${name}.${ext}`)) && n < 99; n++) name = `${String(c.index).padStart(pad, '0')} - ${fileSafe(c.title)} (${n})`;
    try {
      const { job, completionPromise } = renderService.enqueueRenderJob(pid, {
        ...extra, mode: 'export', sequence: found.id, sequenceTimeline: found.active ? undefined : structuredClone(found.tl), range: { start: c.start, end: c.end }, outputDir: dir, outputFileName: `${name}.${ext}`, overwrite: Boolean(args.overwrite),
        resolution: args.resolution, format: fileFormat, quality: args.quality, encoder: args.encoder,
        cut: { id: c.id, title: c.title, index: c.index, batch }, client: who.client, transport: who.transport
      });
      completionPromise.then(j => writeSidecar(j, c), () => {});
      items.push({ cutId: c.id, index: c.index, title: c.title, jobId: job.id, file: path.join(dir, `${name}.${ext}`) });
    } catch (e) {
      items.push({ cutId: c.id, index: c.index, title: c.title, status: 'failed', error: String(e.message || e).slice(0, 200) });
    }
  }
  const st = loadState(pid);
  st.exports = { ...(st.exports || {}), [batch]: { id: batch, sequence: found.id, dir, items, at: new Date().toISOString(), by: who.client || null } };
  // guarda só os 20 lotes mais recentes
  const keep = Object.values(st.exports).sort((a, b) => (b.at || '').localeCompare(a.at || '')).slice(0, 20);
  st.exports = Object.fromEntries(keep.map(b => [b.id, b]));
  saveState(pid, st);
  return exportStatus(pid, { batch });
}

function exportStatus(pid, args = {}) {
  const { renderService } = require('../export/render-service');
  const st = loadState(pid);
  const b = args.batch ? st.exports?.[args.batch] : Object.values(st.exports || {}).sort((x, y) => (y.at || '').localeCompare(x.at || ''))[0];
  if (!b) return { status: 'idle', note: 'Nenhuma exportação de cortes neste projeto.' };
  let cutsMeta = null;
  const items = b.items.map(i => {
    const job = i.jobId ? renderService.getJob(i.jobId) : null;
    if (job?.status === 'completed') {
      if (!cutsMeta) { try { cutsMeta = new Map(require('../../engine/compositor').cutRanges(require('../timeline/sequences').read(pid, b.sequence)).map(c => [c.id, c])); } catch { cutsMeta = new Map(); } }
      const cut = cutsMeta.get(i.cutId); if (cut) writeSidecar(job, cut);
    }
    return { cutId: i.cutId, index: i.index, title: i.title, jobId: i.jobId || null, status: job?.status || i.status || 'unknown', progress: job ? Math.round(job.progress || 0) : 0,
      step: job?.step, outputPath: job?.status === 'completed' ? job.outputPath : null, error: job?.error || i.error || null };
  });
  const done = items.filter(i => i.status === 'completed').length;
  const active = items.filter(i => ['queued', 'running'].includes(i.status)).length;
  const failed = items.filter(i => ['failed', 'cancelled', 'interrupted'].includes(i.status)).length;
  return { batch: b.id, sequence: b.sequence, dir: b.dir, status: active ? 'running' : failed && !done ? 'failed' : 'done', done, total: items.length, failed, items };
}

function exportCancel(pid, args = {}) {
  const { renderService } = require('../export/render-service');
  const s = exportStatus(pid, args);
  for (const i of s.items || []) if (i.jobId && ['queued', 'running'].includes(i.status)) { try { renderService.cancelJob(i.jobId); } catch { /* já terminou */ } }
  return exportStatus(pid, { batch: s.batch });
}

/* ───────────────────────── preparo ───────────────────────── */

async function prepare(pid, args = {}, who = {}) {
  const src = await sourceOf(pid, args.mediaName);
  const intel = require('../vision/media-intelligence-service').mediaIntelligenceService;
  // a análise grava o arquivo da transcrição antes de indexar as palavras: enquanto ela roda, a resposta é "em andamento"
  const running = intel.activeJob(pid);
  if (running) return { mediaName: src.mediaName, transcript: 'em andamento', analysis: intel.publicJob(running), next: 'Acompanhe com highlight_clips action=prepare (ou media action=analysis-status).' };
  const record = intel.loadRecord(pid, src.mediaName);
  if (record?.transcript?.file && !args.force) {
    let ctx = null;
    try { ctx = context(pid, src); } catch (e) { if (e.code !== 'NO_TRANSCRIPT') throw e; }
    if (ctx) {
      const burned = await burnedOf(pid, src, normalizeOpts(args).format);
      return { mediaName: src.mediaName, duration: r3(src.duration), transcript: 'pronta', words: ctx.words.length, pages: ctx.pages.length,
        ...(burned.detected ? { burnedCaptions: { detected: true, chopped: burned.chopped, note: burnedNote(burned) } } : {}),
        next: 'Leia a página 1: highlight_clips action=read page=1.' };
    }
    // transcrição sem palavras no índice (análise interrompida no fim): roda de novo, que completa o índice
  }
  const { getDesktopSettings } = require('../lib/desktop-settings');
  const previous = args.force ? record?.transcript : null;
  const r = await intel.startAnalysis(pid, { mediaNames: [src.mediaName], transcribe: true, localFilesOnly: true,
    language: args.language || previous?.requestedLanguage || 'auto',
    whisperModel: args.whisperModel || previous?.model || getDesktopSettings().whisperDefaultModel, client: who.client, force: Boolean(args.force) });
  return { mediaName: src.mediaName, duration: r3(src.duration), transcript: 'começou', analysis: r.job, next: 'Uma live longa leva alguns minutos. Chame action=prepare de novo para ver se terminou.' };
}

/* ───────────────────────── entrada ───────────────────────── */

async function run(pid, args = {}, who = {}) {
  switch (args.action) {
    case 'prepare': return prepare(pid, args, who);
    case 'suggest': return suggest(pid, args, { byPerson: who.transport === 'web' });
    case 'read': return read(pid, args, who);
    case 'map': return map(pid, args);
    case 'check': return publicCheck(await check(pid, args, { byPerson: who.transport === 'web' }));
    case 'build': return build(pid, args, who);
    case 'status': return status(pid);
    case 'list': return list(pid, args);
    case 'review': return reviewCut(pid, args);
    case 'review-captions': return saveReviewCaptions(pid, args, who);
    case 'review-ending': return saveEnding(pid, args, who);
    case 'review-audio': return saveReviewAudio(pid, args, who);
    case 'preview': return previewCut(pid, args, who);
    case 'update': return update(pid, args, who);
    case 'export': return exportCuts(pid, args, who);
    case 'export-status': return exportStatus(pid, args);
    case 'export-cancel': return exportCancel(pid, args);
    default: fail('INVALID_ARGUMENTS', `Ação desconhecida: ${args.action}`);
  }
}

module.exports = { run, prepare, read, map, check, suggest, build, status, list, update, exportCuts, exportStatus, exportCancel, publishText, sentencesOf, pagesOf, snap, tightenPieces, captionChunks, isFiller, opensDangling, VERSION };
