'use strict';
// Fidelidade da voz ao texto: o áudio gerado diz o que foi pedido?
//
// Medido no motor real (Chatterbox pt-BR, voz embutida): o modelo às vezes troca palavras ("ritmo" → "hit"), continua
// falando depois do fim do texto ("…com clareza e expressão. Há ex-expressão!") e já gerou 36 s para uma frase de 9 s.
// Nada disso aparece no recibo do worker — só ouvindo. Este módulo "ouve": transcreve o trecho com o Faster-Whisper
// local (tempos por palavra), alinha com o texto pedido, conta as diferenças e indica onde cortar a fala que sobrou.
// O serviço de voz usa o resultado para refazer o trecho com outra amostragem e ficar com a melhor tomada.
//
// Limites: a transcrição também erra (nomes próprios, siglas, palavras raras); por isso o resultado é uma medida com
// o que foi ouvido, não um veredito, e uma diferença pequena não bloqueia a narração. Não mede sotaque nem naturalidade.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const UNITS = ['zero', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'catorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const TENS = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const HUNDREDS = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];
/** 0–999.999 por extenso (pt-BR), para comparar "10" ouvido com "dez" escrito. */
function numberWords(n) {
  n = Math.floor(Number(n));
  if (!Number.isFinite(n) || n < 0 || n > 999999) return null;
  if (n < 20) return UNITS[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ` e ${UNITS[n % 10]}` : '');
  if (n === 100) return 'cem';
  if (n < 1000) return HUNDREDS[Math.floor(n / 100)] + (n % 100 ? ` e ${numberWords(n % 100)}` : '');
  const th = Math.floor(n / 1000), rest = n % 1000;
  return `${th === 1 ? '' : numberWords(th) + ' '}mil${rest ? `${rest < 100 || rest % 100 === 0 ? ' e' : ''} ${numberWords(rest)}` : ''}`.trim();
}
// idiomas do gerador → código do transcritor; só os que separam palavras por espaço podem ser conferidos assim
const LANGUAGES = { Portuguese: 'pt', English: 'en', Spanish: 'es', French: 'fr', German: 'de', Italian: 'it', Russian: 'ru', pt: 'pt', en: 'en', es: 'es', fr: 'fr', de: 'de', it: 'it', ru: 'ru' };
const languageCode = language => LANGUAGES[language || 'Portuguese'] || null;
// formas faladas que o transcritor escreve de outro jeito sem que a fala esteja errada (português)
const SAME = { pra: 'para', pras: 'para as', pro: 'para o', pros: 'para os', ta: 'esta', to: 'estou', tava: 'estava', ce: 'voce', oce: 'voce' };
const fold = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const NUMBER_WORDS = new Set([...UNITS, ...TENS, ...HUNDREDS, 'cem', 'mil'].filter(Boolean).map(fold));
/** Texto → palavras comparáveis (minúsculas, sem acento nem pontuação; em português, números por extenso e formas faladas unificadas). */
function words(text, lang = 'pt') {
  const out = [], pt = lang === 'pt';
  const raw = String(text || '').replace(/(\d)[.](\d{3})(?!\d)/g, '$1$2').replace(/%/g, pt ? ' por cento ' : ' ').replace(/[–—]/g, ' ');
  for (const piece of raw.split(/\s+/)) {
    for (const part of piece.split(/(\d+)/).filter(Boolean)) {
      if (/^\d+$/.test(part)) { const w = pt && numberWords(part); out.push(...(w ? fold(w).split(' ') : [part])); continue; }
      for (const w of fold(part).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean)) out.push(...((pt && SAME[w]) || w).split(' '));
    }
  }
  // o "e" entre numerais ("vinte e três") não conta: o transcritor ora escreve "23", ora por extenso, com ou sem ele
  return pt ? out.filter((w, i) => !(w === 'e' && NUMBER_WORDS.has(out[i - 1]) && NUMBER_WORDS.has(out[i + 1]))) : out;
}
/**
 * Alinha as palavras pedidas com as ouvidas (distância de edição com retrocesso).
 * heard: [{ word, start, end }] na ordem do áudio. Devolve as diferenças e os limites da fala que pertence ao texto.
 */
function compare(text, heard, lang = 'pt') {
  const ref = words(text, lang), all = [];
  for (const h of heard || []) for (const w of words(h.word, lang)) all.push({ w, start: Number(h.start), end: Number(h.end) });
  // as palavras ouvidas chegam uma a uma: o "e" entre numerais sai aqui, como sai do texto pedido em words()
  const hyp = lang === 'pt' ? all.filter((x, i) => !(x.w === 'e' && NUMBER_WORDS.has(all[i - 1]?.w) && NUMBER_WORDS.has(all[i + 1]?.w))) : all;
  const n = ref.length, m = hyp.length;
  const d = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) d[i][0] = i;
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1].w ? 0 : 1));
  // Retrocesso a partir do fim, preferindo "palavra a mais": entre alinhamentos de mesmo custo fica o que casa cada
  // palavra o mais cedo possível — assim "…expressão. Há ex-expressão" vira sobra no fim (cortável), não erro no meio.
  const ops = [];
  for (let i = n, j = m; i > 0 || j > 0;) {
    if (j > 0 && d[i][j] === d[i][j - 1] + 1) { ops.push({ op: 'extra', hyp: hyp[j - 1] }); j--; }
    else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1].w ? 0 : 1)) { ops.push({ op: ref[i - 1] === hyp[j - 1].w ? 'ok' : 'sub', ref: ref[i - 1], hyp: hyp[j - 1] }); i--; j--; }
    else { ops.push({ op: 'missing', ref: ref[i - 1] }); i--; }
  }
  ops.reverse();
  let last = ops.length - 1;
  while (last >= 0 && ops[last].op === 'extra') last--;
  const core = ops.slice(0, last + 1), tail = ops.slice(last + 1), wrong = core.filter(o => o.op !== 'ok');
  const lastOp = core[core.length - 1];
  return {
    words: n, heardWords: m, errors: wrong.length,
    substitutions: wrong.filter(o => o.op === 'sub').map(o => ({ expected: o.ref, heard: o.hyp.w })).slice(0, 12),
    missing: wrong.filter(o => o.op === 'missing').map(o => o.ref).slice(0, 12),
    extra: wrong.filter(o => o.op === 'extra').map(o => o.hyp.w).slice(0, 12),
    tailWords: tail.map(o => o.hyp.w).slice(0, 20), tailStart: tail.length ? tail[0].hyp.start : null,
    // só há um ponto de corte confiável quando a última palavra do texto foi de fato ouvida (certa ou trocada)
    speechEnd: lastOp?.hyp ? lastOp.hyp.end : null,
  };
}
/** Janela onde procurar o corte: entre a última palavra do texto e a fala que sobrou, ou logo após o fim quando a cauda passa de `maxTrail` s. */
function cutWindow(result, duration, { maxTrail = 0.9 } = {}) {
  if (result.speechEnd === null || !Number.isFinite(duration)) return null;
  const end = result.speechEnd;
  if (result.tailStart !== null) return { from: Math.max(0.1, end - 0.03), to: Math.max(end + 0.04, result.tailStart + 0.04), pad: 0 };
  return duration - end > maxTrail ? { from: end + 0.08, to: Math.min(duration, end + 0.6), pad: 0.12 } : null;
}
/** Instante mais silencioso de uma janela do áudio (envelope de 10 ms), para o corte não cair no meio de uma sílaba. */
async function quietPoint(file, from, to, { signal } = {}) {
  if (!(to - from > 0.03)) return null;
  const { runExecutable } = require('../../integrations/tool-locator');
  const raw = `${file}.env.${process.pid}.raw`, rate = 8000, hop = rate / 100;
  try {
    await runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', from.toFixed(3), '-t', (to - from).toFixed(3), '-i', file, '-ac', '1', '-ar', String(rate), '-f', 'f32le', raw], { timeout: 60000, signal });
    const buf = await fsp.readFile(raw), x = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.length - buf.length % 4)));
    const frames = [];
    for (let i = 0; i + hop <= x.length; i += hop) { let e = 0; for (let k = i; k < i + hop; k++) e += x[k] * x[k]; frames.push(Math.sqrt(e / hop)); }
    if (!frames.length) return null;
    let best = 0, min = Infinity;
    for (let i = 0; i < frames.length; i++) { const v = ((frames[i - 1] ?? frames[i]) + frames[i] + (frames[i + 1] ?? frames[i])) / 3; if (v < min) { min = v; best = i; } }
    return +(from + (best + 0.5) / 100).toFixed(3);
  } catch (e) { if (signal?.aborted) throw e; return null; }
  finally { await fsp.rm(raw, { force: true }).catch(() => {}); }
}
function status(language) {
  if (process.env.CREATIVE_STUDIO_TTS_VERIFY_TEXT === '0') return { available: false, reason: 'Conferência desligada (CREATIVE_STUDIO_TTS_VERIFY_TEXT=0)' };
  if (!languageCode(language)) return { available: false, reason: `Conferência por palavras não cobre o idioma ${language}` };
  try {
    const { captionService } = require('../speech/caption-service');
    const s = captionService.whisperStatus();
    if (!s.available) return { available: false, reason: 'Transcrição local (Faster-Whisper) não está disponível' };
    const selected = require('../lib/desktop-settings').getDesktopSettings().whisperDefaultModel || 'small';
    const resolved = require('../speech/whisper-model-manager').whisperModelManager.resolveModelPath(selected);
    if (!resolved?.path) return { available: false, reason: 'Nenhum modelo de transcrição instalado (a conferência não baixa nada sozinha)' };
    return { available: true, python: s.python, model: resolved.id || selected, modelDir: resolved.path };
  } catch (e) { return { available: false, reason: e.message }; }
}
/** Transcreve um arquivo de áudio qualquer (não precisa estar na mídia do projeto). */
async function transcribe(file, { language = 'Portuguese', signal } = {}) {
  const s = status(language);
  if (!s.available) throw Object.assign(new Error(s.reason), { code: 'TTS_VERIFY_UNAVAILABLE' });
  const { runExecutable, getToolCapabilities, resolveWhisperModelsDir } = require('../../integrations/tool-locator');
  const out = `${file}.heard.${process.pid}.json`;
  try {
    await runExecutable(s.python, [path.resolve(__dirname, '..', '..', '..', 'transcribe_json.py'), file, out, languageCode(language), s.model, '--model-dir', s.modelDir, '--local-files-only'], {
      timeout: 10 * 60 * 1000, signal,
      env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', CREATIVE_STUDIO_FFMPEG: getToolCapabilities().ffmpeg.path || 'ffmpeg', CREATIVE_STUDIO_WHISPER_MODELS_DIR: resolveWhisperModelsDir() },
    });
    return JSON.parse(await fsp.readFile(out, 'utf8'));
  } finally { await fsp.rm(out, { force: true }).catch(() => {}); }
}
/**
 * Confere um trecho gerado. Nunca lança por falha da conferência: devolve { checked: false, reason }.
 * Resultado: { checked, model, words, errors, heard, substitutions, missing, extra, tailWords, cutAt }.
 */
async function verify(file, text, { duration, language = 'Portuguese', signal, transcriber } = {}) {
  const s = transcriber ? { available: true, model: 'injetado' } : status(language);
  if (!s.available) return { checked: false, reason: s.reason };
  try {
    const tr = await (transcriber || transcribe)(file, { language, signal });
    const segs = tr.segments || [];
    const heardWords = segs.flatMap(g => Array.isArray(g.words) && g.words.length ? g.words : [{ word: g.text, start: g.start, end: g.end }]);
    const r = compare(text, heardWords, languageCode(language) || 'pt'), w = cutWindow(r, duration);
    let cutAt = null;
    if (w) { const q = await quietPoint(file, w.from, w.to, { signal }); cutAt = +Math.min(duration, (q ?? (w.from + w.to) / 2) + w.pad).toFixed(3); if (cutAt >= duration - 0.05) cutAt = null; }
    return { checked: true, model: s.model, heard: segs.map(g => String(g.text || '').trim()).join(' ').replace(/\s+/g, ' ').trim().slice(0, 1200), ...r, cutAt };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { checked: false, reason: `Conferência falhou: ${String(e.message || e).slice(0, 200)}` };
  }
}
/** Corta o WAV em `cutAt` segundos com um fade curto (WAV float preservado). Devolve a nova duração. */
async function trim(file, cutAt, { signal } = {}) {
  const { runExecutable } = require('../../integrations/tool-locator');
  const tmp = `${file}.cut.wav`, fade = 0.03, at = Math.max(0.1, cutAt);
  try {
    await runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-af', `atrim=0:${at.toFixed(3)},afade=t=out:st=${Math.max(0, at - fade).toFixed(3)}:d=${fade}`, '-c:a', 'pcm_f32le', '-f', 'wav', tmp], { timeout: 60000, signal });
    await fsp.rename(tmp, file);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
  return at;
}
/** Quantas diferenças ainda contam como "confere" (a transcrição também erra): 0 até 12 palavras, depois ~1 a cada 20. */
const tolerance = wordCount => wordCount > 12 ? 1 + Math.floor(wordCount / 20) : 0;
/** Sobra no fim que não pôde ser cortada conta como diferença; a que foi cortada, não. */
const score = f => !f?.checked ? 0 : f.errors + (f.cutAt == null ? f.tailWords.length : 0);
const verdict = f => !f?.checked ? 'unchecked' : score(f) === 0 ? 'exact' : score(f) <= tolerance(f.words) ? 'close' : 'different';
/** Resumo de uma narração a partir dos trechos. */
function summary(segments) {
  const done = segments.map(s => s.result?.fidelity).filter(Boolean), checked = done.filter(f => f.checked);
  if (!checked.length) return { checked: false, reason: done.find(f => f.reason)?.reason || 'Narração gerada antes da conferência automática' };
  const verdicts = checked.map(verdict), worst = verdicts.includes('different') ? 'different' : verdicts.includes('close') ? 'close' : 'exact';
  return { checked: true, verdict: worst, segments: segments.length, checkedSegments: checked.length, differentSegments: verdicts.filter(v => v === 'different').length, words: checked.reduce((a, f) => a + f.words, 0), errors: checked.reduce((a, f) => a + score(f), 0), retried: checked.filter(f => f.attempts > 1).length, trimmedSeconds: +checked.reduce((a, f) => a + (f.trimmedSeconds || 0), 0).toFixed(2) };
}

module.exports = { words, numberWords, languageCode, compare, cutWindow, quietPoint, status, transcribe, verify, trim, tolerance, score, verdict, summary };
