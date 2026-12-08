#!/usr/bin/env node
'use strict';
/**
 * Medição das legendas automáticas em PT-BR pelo caminho real do produto (importar → transcrever →
 * captionService.generateCaptions), num storage temporário. Não é teste de contrato: é régua.
 *
 * Mede, por gravação e por formato do projeto (9:16 e 16:9):
 *  - leitura: caracteres por legenda, linhas depois da quebra real do compositor, linha órfã, velocidade
 *    de leitura (caracteres/s), legendas-relâmpago, legendas que terminam em artigo/preposição, legendas
 *    que misturam duas frases, piscadas entre legendas vizinhas e quanto a legenda fica depois da fala;
 *  - tempo por palavra contra a energia do áudio: destaque aceso em silêncio antes/depois da palavra;
 *  - tempo por palavra contra gabarito (<base>.words.json, ver fixtures/make-ptbr-speech.ps1);
 *  - texto contra referência (<base>.txt): taxa de erro de palavra, pontuação e termos (<base>.terms.txt).
 *
 * Corpus: todos os áudios/vídeos de --corpus (padrão: a fixture captions-ptbr/) mais os caminhos listados
 * em corpus.json [{ path, name?, music? }] (music: a régua de energia não vale com trilha por baixo).
 * Uso: node scripts/bench/bench-captions-ptbr.js [--corpus dir] [--out relatorio.json] [--model small]
 *      [--language auto] [--label antes] [--only nome] [--vocab "Nome, Termo"] (nomes e termos, como em
 *      Configurações › Transcrição)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : def; };
const CORPUS = arg('corpus') ? path.resolve(arg('corpus')) : require('../verify/lib/qa').fixture('captions-ptbr');
const MODEL = arg('model', 'small');
const LANGUAGE = arg('language', 'auto');
const LABEL = arg('label', 'medição');
const ONLY = arg('only', '');
const OUT_JSON = arg('out', '');
const VOCAB = arg('vocab', '');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-capbench-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(TMP, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
// o storage é de teste, mas os modelos de transcrição já instalados neste computador continuam valendo
if (!process.env.CREATIVE_STUDIO_WHISPER_MODELS_DIR) {
  const installed = path.join(process.env.LOCALAPPDATA || '', 'CreativeStudio', 'models', 'whisper');
  if (fs.existsSync(installed)) process.env.CREATIVE_STUDIO_WHISPER_MODELS_DIR = installed;
}
const { storage, timelineEngine: te, mediaService: media, captionService } = require(path.join(ROOT, 'src/core'));
const compositor = require(path.join(ROOT, 'src/engine/compositor'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));
const ffmpeg = getToolCapabilities().ffmpeg.path;

const FORMATS = [['9:16', 1080, 1920], ['16:9', 1920, 1080]];
const PRESETS = ['caption', 'cap-pop'];
const MEDIA_EXT = /\.(wav|mp3|m4a|mp4|mov|mkv|webm)$/i;
// palavras que não podem ficar penduradas no fim de uma legenda ou de uma linha
const DANGLING = new Set('o a os as um uma uns umas de do da dos das em no na nos nas num numa por pelo pela pelos pelas para pra pro com sem e ou que se mas ao aos à às até sobre entre meu minha seu sua nosso nossa não nem como quando porque'.split(' '));
const fold = s => String(s || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}%$]+/gu, ' ').trim();
const tokens = s => fold(s).split(' ').filter(Boolean);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : 0);
const r3 = v => Math.round(v * 1000) / 1000;
const quant = (list, q) => { if (!list.length) return 0; const s = [...list].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]; };

/* ---------- energia do áudio: onde há voz ---------- */
function speechMap(file) {
  const raw = execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 1 << 30, windowsHide: true });
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
  const hop = 160; // 10 ms
  const db = [];
  for (let i = 0; i + hop <= pcm.length; i += hop) { let s = 0; for (let j = 0; j < hop; j++) s += pcm[i + j] * pcm[i + j]; db.push(10 * Math.log10(s / hop + 1)); }
  const floor = quant(db, 0.08), peak = quant(db, 0.95);
  const thr = floor + Math.max(8, (peak - floor) * 0.3);
  const v = db.map(x => x > thr);
  // fecha buracos de até 100 ms (oclusivas) e apaga estalos de até 30 ms
  const runs = (flag, max, to) => { let a = -1; for (let i = 0; i <= v.length; i++) { const on = i < v.length && v[i] === flag; if (on && a < 0) a = i; if (!on && a >= 0) { if (i - a <= max && a > 0 && i < v.length) for (let k = a; k < i; k++) v[k] = to; a = -1; } } };
  runs(false, 10, true); runs(true, 3, false);
  return { v, step: 0.01, duration: pcm.length / 16000, dynamicDb: Math.round(peak - floor) };
}
/** Silêncio no começo e no fim de um intervalo [a, b] (s); all = intervalo inteiro em silêncio. */
function silenceAround(map, a, b) {
  const i0 = Math.max(0, Math.floor(a / map.step)), i1 = Math.min(map.v.length, Math.ceil(b / map.step));
  let first = -1, last = -1;
  for (let i = i0; i < i1; i++) if (map.v[i]) { if (first < 0) first = i; last = i; }
  if (first < 0) return { lead: b - a, trail: b - a, all: true };
  return { lead: Math.max(0, first * map.step - a), trail: Math.max(0, b - (last + 1) * map.step), all: false };
}

/* ---------- alinhamento de sequências de palavras (maior subsequência comum) ---------- */
function alignTokens(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const pairs = []; let i = 0, j = 0;
  while (i < n && j < m) { if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++; }
  return pairs;
}
function wordErrorRate(ref, hyp) {
  const n = ref.length, m = hyp.length;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) { const cur = [i]; for (let j = 1; j <= m; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)); prev = cur; }
  return n ? prev[m] / n : 0;
}

/* ---------- quebra real de linhas ---------- */
let ctx = null;
function measureCtx() {
  if (ctx) return ctx;
  const lib = require('@napi-rs/canvas');
  require(path.join(ROOT, 'src/core/fonts')).registerBundledFonts(lib);
  ctx = lib.createCanvas(8, 8).getContext('2d');
  return ctx;
}
function linesOf(clip, timeline) {
  const L = compositor.layoutClipText(measureCtx(), clip, timeline);
  return L.lines.map(l => ({ text: l.text ?? l.words.map(w => w.text).join(' '), width: l.width }));
}

/* ---------- métricas de uma lista de legendas ---------- */
function captionMetrics(caps, timeline, speech) {
  const m = { captions: caps.length };
  const chars = caps.map(c => c.text.length), durs = caps.map(c => c.duration), cps = caps.map(c => c.text.replace(/\s/g, '').length / Math.max(0.05, c.duration));
  m.charsMedian = quant(chars, 0.5); m.charsMax = Math.max(0, ...chars);
  m.durMedian = r3(quant(durs, 0.5));
  m.cpsMedian = Math.round(quant(cps, 0.5) * 10) / 10; m.cpsP95 = Math.round(quant(cps, 0.95) * 10) / 10;
  m.tooFastPct = pct(cps.filter(v => v > 17).length, caps.length);       // acima de 17 car/s (sem espaços) ninguém lê
  m.flashPct = pct(durs.filter(d => d < 0.7).length, caps.length);       // menos de 0,7 s na tela
  m.longPct = pct(durs.filter(d => d > 6).length, caps.length);
  let three = 0, orphan = 0, unbalanced = 0, lineDangling = 0, multi = 0;
  for (const c of caps) {
    const lines = linesOf(c, timeline);
    if (lines.length > 2) three++;
    if (lines.length >= 2) {
      multi++;
      const last = lines[lines.length - 1], widest = Math.max(...lines.map(l => l.width));
      const lastWords = last.text.split(/\s+/).filter(Boolean).length;
      if (lastWords === 1 && last.width < widest * 0.5) orphan++;
      if (Math.min(...lines.map(l => l.width)) < widest * 0.45) unbalanced++;
      if (lines.slice(0, -1).some(l => DANGLING.has(fold(l.text.split(/\s+/).pop())))) lineDangling++;
    }
  }
  m.threeLinesPct = pct(three, caps.length); m.multiLinePct = pct(multi, caps.length);
  m.orphanLinePct = pct(orphan, Math.max(1, multi)); m.unbalancedPct = pct(unbalanced, Math.max(1, multi)); m.lineEndsDanglingPct = pct(lineDangling, Math.max(1, multi));
  const endWord = c => fold(c.text.split(/\s+/).pop());
  const notLast = caps.slice(0, -1);
  m.endsDanglingPct = pct(notLast.filter(c => !/[.!?…,;:]$/.test(c.text.trim()) && DANGLING.has(endWord(c))).length, Math.max(1, notLast.length));
  m.mixesSentencesPct = pct(caps.filter(c => /[.!?…]["')\]]?\s+\S+(\s+\S+)+/.test(c.text.trim()) && c.text.trim().split(/\s+/).length > 4).length, caps.length);
  m.naturalBreakPct = pct(notLast.filter((c, i) => /[.!?…,;:]$/.test(c.text.trim()) || caps[i + 1].start - (c.start + c.duration) >= 0.3).length, Math.max(1, notLast.length));
  let blink = 0, linger = [];
  for (let i = 0; i < caps.length; i++) {
    const c = caps[i], end = c.start + c.duration;
    if (i + 1 < caps.length) { const g = caps[i + 1].start - end; if (g > 0.005 && g < 0.2) blink++; }
    const lw = c.words?.length ? c.words[c.words.length - 1] : null;
    if (lw) linger.push(end - (c.start + lw.t + lw.d));
  }
  m.blinkPct = pct(blink, Math.max(1, caps.length - 1));
  m.lingerMedian = r3(quant(linger, 0.5));
  // palavra a palavra contra a energia do áudio
  const words = caps.flatMap(c => (c.words || []).map(w => ({ w: w.w, a: c.start + w.t, b: c.start + w.t + w.d })));
  m.words = words.length;
  if (speech && words.length) {
    let lead = 0, trail = 0, all = 0, lit = 0, total = 0;
    for (const w of words) { const s = silenceAround(speech, w.a, w.b); if (s.all) all++; else { if (s.lead > 0.15) lead++; if (s.trail > 0.25) trail++; lit += Math.max(0, s.lead - 0.06) + Math.max(0, s.trail - 0.06); } total += w.b - w.a; if (s.all) lit += w.b - w.a; }
    m.wordInSilencePct = pct(all, words.length); m.wordEarlyPct = pct(lead, words.length); m.wordLatePct = pct(trail, words.length);
    m.litInSilencePct = pct(lit, total);
    // legenda inteira: quanto tempo fica na tela antes da primeira voz
    const early = caps.map(c => silenceAround(speech, c.start, c.start + c.duration)).filter(s => !s.all).map(s => s.lead);
    m.captionEarlyMedian = r3(quant(early, 0.5)); m.captionEarlyP90 = r3(quant(early, 0.9));
  }
  m.wordLongPct = pct(words.filter(w => w.b - w.a > 1.2).length, Math.max(1, words.length));
  return { m, words };
}

function onsetMetrics(words, truth) {
  const pairs = alignTokens(words.map(w => fold(w.w)), truth.map(w => fold(w.word)));
  const err = pairs.map(([i, j]) => words[i].a - truth[j].start);
  const abs = err.map(Math.abs);
  return { matched: pairs.length, of: truth.length, onsetMedianMs: Math.round(quant(abs, 0.5) * 1000), onsetP90Ms: Math.round(quant(abs, 0.9) * 1000),
    within80Pct: pct(abs.filter(v => v <= 0.08).length, abs.length), over200Pct: pct(abs.filter(v => v > 0.2).length, abs.length),
    biasMs: Math.round((err.reduce((a, b) => a + b, 0) / Math.max(1, err.length)) * 1000) };
}

function textMetrics(caps, base) {
  const out = {};
  const hyp = caps.map(c => c.text).join(' ');
  const refFile = `${base}.txt`, termsFile = `${base}.terms.txt`;
  if (fs.existsSync(refFile)) {
    const ref = fs.readFileSync(refFile, 'utf8');
    out.werPct = Math.round(wordErrorRate(tokens(ref), tokens(hyp)) * 1000) / 10;
    out.sentencesRef = (ref.match(/[.!?…]+(\s|$)/g) || []).length; out.sentencesHyp = (hyp.match(/[.!?…]+(\s|$)/g) || []).length;
    out.commasRef = (ref.match(/,/g) || []).length; out.commasHyp = (hyp.match(/,/g) || []).length;
  }
  if (fs.existsSync(termsFile)) {
    const terms = fs.readFileSync(termsFile, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const missed = terms.filter(t => !hyp.includes(t));
    out.terms = terms.length; out.termsRightPct = pct(terms.length - missed.length, terms.length); out.termsMissed = missed;
  }
  return out;
}

function listCorpus() {
  const items = [];
  for (const f of fs.readdirSync(CORPUS)) if (MEDIA_EXT.test(f)) items.push({ path: path.join(CORPUS, f), name: f });
  const manifest = path.join(CORPUS, 'corpus.json');
  if (fs.existsSync(manifest)) for (const it of JSON.parse(fs.readFileSync(manifest, 'utf8'))) {
    const p = path.resolve(CORPUS, it.path);
    if (fs.existsSync(p)) items.push({ path: p, name: it.name || path.basename(p), music: Boolean(it.music), sidecar: it.name ? path.join(CORPUS, it.name.replace(/\.[^.]+$/, '')) : null });
    else console.log(`  (fora do corpus: ${it.path} não existe)`);
  }
  return items.filter(it => !ONLY || it.name.includes(ONLY));
}

(async () => {
  if (VOCAB) storage.saveDesktopSettings({ whisperVocabulary: VOCAB });
  const pyHash = crypto.createHash('sha1').update(fs.readFileSync(path.join(ROOT, 'transcribe_json.py'))).update(VOCAB).digest('hex').slice(0, 8);
  const cacheDir = path.join(CORPUS, '..', 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const corpus = listCorpus();
  if (!corpus.length) { console.error(`Corpus vazio em ${CORPUS}`); process.exit(2); }
  const status = captionService.whisperStatus();
  if (!status.available) { console.error('Faster-Whisper indisponível neste ambiente'); process.exit(2); }
  console.log(`Legendas PT-BR — ${LABEL} · modelo ${MODEL} · idioma ${LANGUAGE} · ${corpus.length} gravações · transcritor ${pyHash}${VOCAB ? ` · vocabulário: ${VOCAB}` : ''}`);
  const report = { label: LABEL, model: MODEL, language: LANGUAGE, transcriber: pyHash, at: new Date().toISOString(), files: [] };
  try {
    for (const item of corpus) {
      const base = item.sidecar || item.path.replace(/\.[^.]+$/, '');
      const speech = speechMap(item.path);
      const entry = { name: item.name, duration: r3(speech.duration), music: Boolean(item.music), dynamicDb: speech.dynamicDb, formats: {} };
      const truth = fs.existsSync(`${base}.words.json`) ? JSON.parse(fs.readFileSync(`${base}.words.json`, 'utf8').replace(/^﻿/, '')) : null;
      for (const [format, W, H] of FORMATS) {
        const pid = storage.createProject({ title: `bench ${item.name} ${format}`, format, resolution: '1080p', fps: 30 }).id;
        const imported = await media.importLocalMedia(pid, item.path, { targetName: item.name.replace(/[^\w.-]+/g, '_') });
        const mediaName = imported?.name || imported?.media?.name || item.name.replace(/[^\w.-]+/g, '_');
        te.applyOperations(pid, [{ type: 'setSettings', width: W, height: H }, { type: 'addMedia', clipId: 'fala', mediaName, trackId: 'a1', start: 0, duration: speech.duration }], { client: 'bench' });
        // transcrição em cache por (gravação, modelo, idioma, versão do transcritor): a régua roda em segundos
        const analysis = storage.projectPaths(pid).analysis;
        fs.mkdirSync(analysis, { recursive: true });
        const cacheFile = path.join(cacheDir, `${item.name}.${MODEL}.${LANGUAGE}.${pyHash}.json`);
        const projFile = path.join(analysis, `${path.basename(mediaName)}.whisper.${MODEL}.${LANGUAGE}.json`);
        if (fs.existsSync(cacheFile)) fs.copyFileSync(cacheFile, projFile);
        const t0 = Date.now();
        for (const preset of PRESETS) {
          await captionService.generateCaptions(pid, { language: LANGUAGE, model: MODEL, stylePreset: preset, client: 'bench' });
          if (!fs.existsSync(cacheFile) && fs.existsSync(projFile)) { fs.copyFileSync(projFile, cacheFile); entry.transcribeSeconds = Math.round((Date.now() - t0) / 100) / 10; }
          const tl = te.getTimeline(pid);
          const caps = tl.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start);
          const { m, words } = captionMetrics(caps, tl, item.music ? null : speech);
          if (truth) m.onset = onsetMetrics(words, truth);
          if (preset === 'caption' && format === '9:16') { entry.text = textMetrics(caps, base); entry.sample = caps.slice(0, 400).map(c => ({ t: r3(c.start), d: r3(c.duration), lines: linesOf(c, tl).map(l => l.text) })); }
          entry.formats[`${format} ${preset}`] = m;
        }
      }
      report.files.push(entry);
      const k = entry.formats['9:16 caption'];
      console.log(`\n■ ${item.name} (${entry.duration}s${entry.music ? ', com trilha' : ''})`);
      for (const [key, v] of Object.entries(entry.formats)) {
        console.log(`  ${key.padEnd(15)} ${String(v.captions).padStart(3)} leg · ${v.charsMedian}/${v.charsMax} car · ${v.cpsMedian} car/s (p95 ${v.cpsP95}, rápidas ${v.tooFastPct}%) · relâmpago ${v.flashPct}% · 3+ linhas ${v.threeLinesPct}% · órfã ${v.orphanLinePct}% · desequil. ${v.unbalancedPct}% · linha pendurada ${v.lineEndsDanglingPct}%`);
      }
      console.log(`  quebra: termina pendurada ${k.endsDanglingPct}% · mistura frases ${k.mixesSentencesPct}% · fronteira natural ${k.naturalBreakPct}% · pisca ${k.blinkPct}% · fica ${k.lingerMedian}s após a fala`);
      if (k.wordEarlyPct !== undefined) console.log(`  palavra×energia: acesa em silêncio ${k.litInSilencePct}% do tempo · adiantada ${k.wordEarlyPct}% · esticada ${k.wordLatePct}% · toda em silêncio ${k.wordInSilencePct}% · >1,2s ${k.wordLongPct}% · legenda entra ${k.captionEarlyMedian}s antes da voz (p90 ${k.captionEarlyP90}s)`);
      if (k.onset) console.log(`  palavra×gabarito: ${k.onset.matched}/${k.onset.of} casadas · erro mediano ${k.onset.onsetMedianMs} ms · p90 ${k.onset.onsetP90Ms} ms · até 80 ms ${k.onset.within80Pct}% · acima de 200 ms ${k.onset.over200Pct}% · viés ${k.onset.biasMs} ms`);
      if (entry.text.werPct !== undefined) console.log(`  texto: erro de palavra ${entry.text.werPct}% · frases ${entry.text.sentencesHyp}/${entry.text.sentencesRef} · vírgulas ${entry.text.commasHyp}/${entry.text.commasRef}${entry.text.terms ? ` · termos certos ${entry.text.termsRightPct}% (faltou: ${entry.text.termsMissed.join(' | ') || 'nada'})` : ''}`);
    }
    // resumo ponderado pelo número de legendas (9:16, estilo padrão)
    const agg = {}; let n = 0;
    for (const f of report.files) { const k = f.formats['9:16 caption']; n += k.captions; for (const [key, v] of Object.entries(k)) if (typeof v === 'number' && key !== 'captions' && key !== 'words') agg[key] = (agg[key] || 0) + v * k.captions; }
    for (const key of Object.keys(agg)) agg[key] = Math.round((agg[key] / n) * 10) / 10;
    report.summary = { captions: n, ...agg };
    console.log(`\n== resumo 9:16 padrão (${n} legendas) ==\n${JSON.stringify(report.summary)}`);
    if (OUT_JSON) { fs.mkdirSync(path.dirname(path.resolve(OUT_JSON)), { recursive: true }); fs.writeFileSync(path.resolve(OUT_JSON), JSON.stringify(report, null, 2)); console.log(`relatório: ${path.resolve(OUT_JSON)}`); }
  } finally {
    // proxies e miniaturas ainda podem estar sendo gravados: a pasta temporária sai quando der
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* o sistema limpa depois */ }
  }
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
