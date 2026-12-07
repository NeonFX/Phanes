'use strict';
/**
 * Ênfase na fala e gancho de abertura — EVIDÊNCIA para o agente decidir onde aproximar a câmera (punch-in), o que vai
 * em tela e qual trecho abre o vídeo. Nada aqui decide nem escreve: mede, ordena e explica.
 *
 * Prosódia por palavra, medida no áudio da gravação (8 kHz mono, uma passada do FFmpeg por mídia, em cache por mídia e
 * transcrição):
 *  - volume: energia da palavra (percentil 90 dos quadros de 20 ms) contra a mediana das palavras vizinhas (±8 s da
 *    mesma gravação) — o nível da sala e do microfone muda; a ênfase é o salto local;
 *  - altura: F0 de pico da palavra (autocorrelação normalizada nos dois quadros mais fortes, 70–400 Hz) contra a
 *    mediana vizinha, em semitons;
 *  - alongamento: duração por sílaba contra a mediana da gravação;
 *  - pausas antes e depois (no tempo da timeline: o que o espectador ouve, com os cortes).
 * Sinais de texto: número/valor, superlativo e exclusividade, contraste, negação forte, curiosidade, fala direta.
 *
 * Gancho: o estado da abertura (as checagens de gancho da auditoria), frases do corpo que funcionam sozinhas como
 * abertura fria (ênfase + afirmação concreta, sem referência ao que veio antes) e o histórico das aberturas já
 * publicadas (retenção no fim da introdução, do que está em disco), com o tipo de abertura de cada uma.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');

const VERSION = 1;
const SR = 8000;
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp01 = v => Math.max(0, Math.min(1, v));
const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const tok = s => fold(s).replace(/[^a-z0-9%$]/g, '');
const median = a => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); const h = b.length >> 1; return b.length % 2 ? b[h] : (b[h - 1] + b[h]) / 2; };
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };

/* ── léxico (pt e en) ───────────────────────────────────────────────────────────────────── */

const set = s => new Set(s.split(' '));
const LEX = {
  superlative: set('maior maiores melhor melhores pior piores unico unica unicos unicas primeiro primeira mais menos maximo minimo total totalmente absolutamente literalmente simplesmente exatamente best worst only first biggest most least ever never always'),
  negation: set('nunca jamais nada nenhum nenhuma ninguem zero nem never nothing nobody none no'),
  contrast: set('mas porem entretanto contudo mesmo so que todavia but however although yet instead actually'),
  curiosity: set('segredo segredos erro erros verdade truque truques descobri descobrimos ninguem porque motivo problema perigo cuidado atencao secret mistake truth trick why problem warning'),
  outcome: set('resultado resultados dobrou triplicou cresceu caiu ganhei perdi faturei economizei aumentou diminuiu funcionou mudou result doubled tripled grew lost earned saved worked changed'),
  direct: set('voce voces seu sua seus suas te you your'),
  money: set('real reais dolar dolares mil milhao milhoes bilhao bilhoes porcento dollars thousand million billion percent')
};
const STOP = set('a o as os um uma uns umas de da do das dos em no na nos nas por para pra com e ou que se isso isto esse essa este esta ele ela eles elas eu me lhe ja tambem como quando onde ate sobre entre ser foi era sao estao tem ter ha vai vou pode fica faz aqui agora the of and to in is it that for on with as are this be at by an or from i we they have has was will can just');
const DANGLING = /^(isso|isto|esse|essa|esses|essas|este|esta|ai|dai|entao|tambem|ele|ela|eles|elas|la|ali|aquilo|that|this|these|those|it|so|also|then|he|she|they)\b/;
const BACKREF = /\b(como eu disse|como falei|como eu falei|que eu falei|que eu disse|como vimos|as i said|like i said|as we saw|mentioned)\b/;
const CTA = /\b(inscrev|se inscreve|deixa o like|deixe o like|curt[ae]|link na descricao|link na bio|ativa o sino|comenta|subscribe|like this video|link in the description|hit the bell)\b/;
const GREETING = /^(ola|oi|oie|e ai|eai|fala|salve|bom dia|boa tarde|boa noite|sejam bem|seja bem|bem vindo|bem vinda|hello|hi|hey|welcome|good morning)\b/;

function lexicalOf(text) {
  const t = tok(text), tags = [];
  if (/\d/.test(t) || LEX.money.has(t)) tags.push('número');
  if (LEX.superlative.has(t)) tags.push('superlativo');
  if (LEX.negation.has(t)) tags.push('negação');
  if (LEX.contrast.has(t)) tags.push('contraste');
  if (LEX.curiosity.has(t)) tags.push('curiosidade');
  if (LEX.outcome.has(t)) tags.push('resultado');
  if (/[!?]$/.test(String(text).trim())) tags.push(/\?$/.test(String(text).trim()) ? 'pergunta' : 'exclamação');
  return tags;
}
const syllables = text => Math.max(1, (fold(text).replace(/[^a-z]/g, '').match(/[aeiouy]+/g) || []).length);

/* ── prosódia por palavra (áudio da gravação) ──────────────────────────────────────────── */

function caps() { return require('../../integrations/tool-locator').getToolCapabilities(); }
function cacheDir(pid) { const d = path.join(require('../storage').storage.projectPaths(pid).proxies, 'speech-features'); fs.mkdirSync(d, { recursive: true }); return d; }

/** Pitch (Hz) num quadro de 40 ms: pico da autocorrelação normalizada entre 70 e 400 Hz; null se não vozeado. */
function pitchAt(x, i0) {
  const N = 320, minLag = Math.floor(SR / 400), maxLag = Math.ceil(SR / 70);
  if (i0 < 0 || i0 + N + maxLag > x.length) return null;
  let e0 = 0;
  for (let i = 0; i < N; i++) e0 += x[i0 + i] * x[i0 + i];
  if (e0 < 1e-6) return null;
  let best = 0, bestLag = 0;
  const c = new Float64Array(maxLag + 2);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0, e1 = 0;
    for (let i = 0; i < N; i++) { const b = x[i0 + i + lag]; s += x[i0 + i] * b; e1 += b * b; }
    const r = s / Math.sqrt(e0 * e1 + 1e-12);
    c[lag] = r;
    if (r > best) { best = r; bestLag = lag; }
  }
  if (best < 0.55 || !bestLag) return null;
  // oitava: um múltiplo do período quase tão forte quanto o melhor → o período menor (evita meia frequência)
  for (const div of [3, 2]) { const l = Math.round(bestLag / div); if (l >= minLag && c[l] > best * 0.92) { bestLag = l; break; } }
  const a = c[bestLag - 1] || 0, b = c[bestLag], d = c[bestLag + 1] || 0, den = a - 2 * b + d;
  const off = Math.abs(den) > 1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - d) / den)) : 0;
  return SR / (bestLag + off);
}

function wordFeatures(x, start, end) {
  const i0 = Math.max(0, Math.floor(start * SR)), i1 = Math.min(x.length, Math.ceil(end * SR));
  if (i1 - i0 < 80) return null;
  const hop = 160, win = 240, frames = [];
  for (let i = i0; i + win <= i1 || (i === i0 && i < i1); i += hop) {
    let s = 0; const n = Math.min(win, i1 - i);
    for (let k = 0; k < n; k++) s += x[i + k] * x[i + k];
    frames.push({ i, rms: Math.sqrt(s / Math.max(1, n)) });
  }
  const sorted = frames.map(f => f.rms).sort((a, b) => a - b);
  const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
  const db = 20 * Math.log10(p90 + 1e-7);
  const strong = [...frames].sort((a, b) => b.rms - a.rms).slice(0, 2);
  let f0 = null;
  for (const f of strong) { const p = pitchAt(x, f.i - 40); if (p && (!f0 || p > f0)) f0 = p; }
  return { db: r1(db), f0: f0 ? Math.round(f0) : null };
}

/** Lê o áudio da mídia em 8 kHz e mede cada palavra da transcrição, em fluxo (memória limitada). */
function measureMedia(file, words) {
  return new Promise((resolve, reject) => {
    const p = spawn(caps().ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'], { windowsHide: true });
    const out = new Array(words.length).fill(null);
    let buf = new Float32Array(SR * 60), len = 0, base = 0, next = 0, rest = null, err = '';
    const flushWords = final => {
      while (next < words.length) {
        const w = words[next];
        const needEnd = Math.ceil((w.end + 0.06) * SR) - base;
        if (!final && needEnd > len) break;
        const local = buf.subarray(0, len);
        const f = wordFeatures(local, w.start - base / SR, w.end - base / SR);
        out[next] = f;
        next++;
      }
      // mantém do começo da próxima palavra em diante (com folga para a janela do pitch)
      const keepFrom = next < words.length ? Math.max(0, Math.floor((words[next].start - 0.1) * SR) - base) : len;
      if (keepFrom > SR * 5) { buf.copyWithin(0, keepFrom, len); len -= keepFrom; base += keepFrom; }
    };
    p.stdout.on('data', d => {
      if (rest) { d = Buffer.concat([rest, d]); rest = null; }
      const n = d.length >> 1;
      if (d.length % 2) rest = d.subarray(d.length - 1);
      if (len + n > buf.length) { const nb = new Float32Array(Math.max(buf.length * 2, len + n)); nb.set(buf.subarray(0, len)); buf = nb; }
      for (let i = 0; i < n; i++) buf[len + i] = d.readInt16LE(i * 2) / 32768;
      len += n;
      flushWords(false);
    });
    p.stderr.on('data', d => { err = (err + d).slice(-400); });
    p.on('error', reject);
    p.on('close', code => { if (code !== 0 && !len) return reject(new Error(`FFmpeg: ${err.trim() || code}`)); flushWords(true); resolve(out); });
  });
}

const memo = new Map();
/** Palavras da transcrição de uma mídia com { db, f0 }, em cache (mídia + transcrição + versão). */
async function mediaFeatures(pid, mediaName) {
  const mi = require('../vision/media-intelligence-service').mediaIntelligenceService;
  const ms = require('../media/media-service').mediaService;
  const file = ms.resolveMediaFile(pid, mediaName);
  const rec = mi.loadRecord(pid, mediaName);
  if (!rec?.transcript?.file) return null;
  const words = (mi.wordsInRange(pid, mediaName, 0, Infinity) || []).map(w => ({ text: String(w.word ?? w.text ?? '').trim(), start: +w.start, end: +w.end })).filter(w => w.text && w.end > w.start).sort((a, b) => a.start - b.start);
  if (!words.length) return null;
  const st = fs.statSync(file);
  const sig = crypto.createHash('sha1').update(JSON.stringify({ v: VERSION, m: mediaName, s: st.size, t: Math.round(st.mtimeMs), n: words.length, a: words[0].start, b: words[words.length - 1].end, h: words.map(w => w.text).join(' ').length })).digest('hex').slice(0, 16);
  const key = `${pid}|${mediaName}|${sig}`;
  if (memo.has(key)) return memo.get(key);
  const cfile = path.join(cacheDir(pid), `${path.basename(mediaName).replace(/[^\w.-]+/g, '_')}.${sig}.json`);
  let feats = null;
  try { feats = JSON.parse(fs.readFileSync(cfile, 'utf8')); } catch { /* mede */ }
  if (!Array.isArray(feats) || feats.length !== words.length) {
    feats = await measureMedia(file, words);
    try { fs.writeFileSync(cfile, JSON.stringify(feats)); } catch { /* cache é conveniência */ }
  }
  const out = words.map((w, i) => ({ ...w, ...(feats[i] || {}) }));
  memo.set(key, out);
  if (memo.size > 24) memo.delete(memo.keys().next().value);
  return out;
}

/* ── ênfase na timeline ────────────────────────────────────────────────────────────────── */

function timelineWords(pid) {
  const tl = require('../timeline/timeline-engine').timelineEngine.getTimeline(pid);
  tl.projectId = pid;
  let words = [];
  try { words = require('../review/review-evidence').reviewEvidence.editedWords(tl) || []; } catch { words = []; }
  return { tl, words };
}

/** Baselines locais da gravação (±8 s): mediana do volume e da altura das palavras vizinhas. */
function baselines(feats) {
  const out = new Array(feats.length);
  const perSyl = feats.map(w => (w.end - w.start) / syllables(w.text)).filter(v => v > 0.02);
  const sylMed = median(perSyl) || 0.18;
  let a = 0, b = 0;
  for (let i = 0; i < feats.length; i++) {
    const t = feats[i].start;
    while (feats[a].start < t - 8) a++;
    while (b < feats.length && feats[b].start <= t + 8) b++;
    const dbs = [], f0s = [];
    for (let j = a; j < b; j++) { if (j === i) continue; if (Number.isFinite(feats[j].db)) dbs.push(feats[j].db); if (feats[j].f0) f0s.push(feats[j].f0); }
    out[i] = { db: median(dbs), f0: median(f0s), syl: sylMed };
  }
  return out;
}

/**
 * Candidatos a ênfase na fala da timeline. score 0–1 combina prosódia (salto de volume e de altura, alongamento,
 * pausas) e texto; a lista vem em ordem de tempo com a evidência de cada um. perSentence: a palavra mais forte de cada
 * frase. framing diz se o clipe já tem aproximação perto da palavra.
 */
async function emphasis(pid, { from = 0, to = Infinity, limit = 40, minScore = 0.35 } = {}) {
  const { tl, words } = timelineWords(pid);
  if (!words.length) fail('NO_SPEECH', 'Sem fala transcrita na timeline: transcreva a gravação (media_transcribe) antes de medir a ênfase.', 409);
  const byMedia = new Map();
  for (const name of [...new Set(words.map(w => w.mediaName))]) {
    try {
      const feats = await mediaFeatures(pid, name);
      if (feats) byMedia.set(name, { feats, base: baselines(feats), starts: feats.map(f => f.start) });
    } catch (err) { byMedia.set(name, { error: String(err.message || err).slice(0, 160) }); }
  }
  const find = (m, srcStart) => {
    const s = m.starts; let lo = 0, hi = s.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (s[mid] < srcStart - 0.02) lo = mid + 1; else hi = mid; }
    return Math.abs(s[lo] - srcStart) <= 0.06 ? lo : -1;
  };
  const clips = new Map((tl.clips || []).map(c => [c.id, c]));
  const comp = require('../../engine/compositor');
  const sents = require('../direction/retention').retention.sentencesOf(words);
  const sentOf = t => sents.find(s => t >= s.start - 0.01 && t <= s.end + 0.01) || null;
  const scored = [];
  let measured = 0;
  words.forEach((w, i) => {
    if (w.start < from || w.start > to) return;
    const m = byMedia.get(w.mediaName);
    const k = m?.feats ? find(m, w.srcStart) : -1;
    const f = k >= 0 ? m.feats[k] : null, b = k >= 0 ? m.base[k] : null;
    if (f && Number.isFinite(f.db)) measured++;
    const loud = f && b?.db !== null && Number.isFinite(f.db) ? f.db - b.db : null;
    const pitch = f?.f0 && b?.f0 ? 12 * Math.log2(f.f0 / b.f0) : null;
    const dur = w.end - w.start, stretch = b ? (dur / syllables(w.text)) / b.syl : null;
    const pauseBefore = i > 0 ? Math.max(0, w.start - words[i - 1].end) : 0;
    const pauseAfter = i < words.length - 1 ? Math.max(0, words[i + 1].start - w.end) : 0;
    const lexical = lexicalOf(w.text);
    const t = tok(w.text);
    // pausa só conta DENTRO da frase: a pausa entre frases é respiração, não ênfase
    const opensSentence = i === 0 || /[.!?]["')\]]?$/.test(words[i - 1].text);
    const closesSentence = /[.!?]["')\]]?$/.test(w.text);
    const cues = [
      clamp01((loud ?? 0) / 6), clamp01((pitch ?? 0) / 4), clamp01(((stretch ?? 1) - 1) / 0.8),
      Math.max(opensSentence ? 0 : clamp01((pauseBefore - 0.08) / 0.45), closesSentence ? 0 : 0.7 * clamp01((pauseAfter - 0.1) / 0.55))
    ];
    // a pista mais forte pesa inteira e as outras reforçam: um salto de +6 dB sozinho já é ênfase clara
    const top = Math.max(...cues), prosody = Math.min(0.75, 0.5 * top + 0.25 * (cues.reduce((s, c) => s + c, 0) - top));
    let score = prosody + Math.min(0.3, lexical.filter(x => x !== 'exclamação').length * 0.15 + (lexical.includes('exclamação') ? 0.08 : 0));
    // palavra de função só conta com prosódia forte ("NÃO é isso" conta; "de" alto não)
    if ((STOP.has(t) || t.length <= 2) && !lexical.length && (loud ?? 0) < 3 && (pitch ?? 0) < 2) score *= 0.35;
    score = r2(clamp01(score));
    const clip = clips.get(w.clipId);
    const lt = clip ? w.start - clip.start : 0;
    const zoomed = clip ? (clip.keyframes?.scale || []).some(kf => Math.abs(kf.t - lt) < 0.7) : false;
    const why = [];
    if (loud !== null && loud >= 2) why.push(`+${r1(loud)} dB sobre as vizinhas`);
    if (pitch !== null && pitch >= 1.5) why.push(`voz ${r1(pitch)} semitons acima`);
    if (stretch !== null && stretch >= 1.3) why.push(`alongada ${r2(stretch)}×`);
    if (pauseBefore >= 0.25) why.push(`pausa de ${r2(pauseBefore)} s antes`);
    if (pauseAfter >= 0.3) why.push(`pausa de ${r2(pauseAfter)} s depois`);
    why.push(...lexical);
    scored.push({ t: r3(w.start), end: r3(w.end), text: w.text, score, clipId: w.clipId,
      evidence: { loudDb: loud === null ? null : r1(loud), pitchSt: pitch === null ? null : r1(pitch), stretch: stretch === null ? null : r2(stretch), pauseBefore: r2(pauseBefore), pauseAfter: r2(pauseAfter), lexical },
      why, ...(zoomed ? { framing: 'já tem aproximação perto' } : {}), sentence: sentOf(w.start)?.i ?? null });
  });
  const top = scored.filter(s => s.score >= minScore).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(200, limit))).sort((a, b) => a.t - b.t);
  const perSentence = sents.filter(s => s.start >= from - 0.01 && s.start <= to).map(s => {
    const inS = scored.filter(x => x.sentence === s.i);
    const best = inS.sort((a, b) => b.score - a.score)[0];
    return best ? { sentence: s.i, start: s.start, end: s.end, text: s.text.slice(0, 140), word: best.text, at: best.t, score: best.score } : null;
  }).filter(Boolean);
  const span = Math.max(1, Math.min(tl.duration, to) - Math.max(0, from));
  const errors = [...byMedia].filter(([, m]) => m.error).map(([n, m]) => ({ mediaName: n, error: m.error }));
  return {
    words: top.map(({ sentence, ...x }) => x), perSentence,
    coverage: { words: scored.length, measured, share: r2(measured / Math.max(1, scored.length)), ...(errors.length ? { errors } : {}) },
    density: { candidatesPerMin: r1(top.length / (span / 60)), strongPerMin: r1(top.filter(x => x.score >= 0.55).length / (span / 60)) },
    reading: 'score ≥ 0,55: ênfase clara (volume/altura/pausa e palavra de peso); 0,35–0,55: possível. Evidência, não decisão: escolha pelo SENTIDO da frase (a palavra que carrega a ideia), alterne aproximação, texto e corte, e não aproxime em toda frase — em fala longa, um punch-in a cada 4–8 s pesa; em short, 2–4 s. Antecipe o movimento ~0,1 s antes da palavra (timeline_set_keyframe scale, com curva) e confira com render_frame.'
  };
}

/* ── gancho ──────────────────────────────────────────────────────────────────────────── */

function openerOf(sentences) {
  if (!sentences.length) return { type: 'sem fala' };
  const first = fold(sentences[0].text).replace(/[^a-z0-9 ?]/g, ' ').replace(/\s+/g, ' ').trim();
  const head = sentences.filter(s => s.start < 6).map(s => s.text).join(' ');
  const type = GREETING.test(first) ? 'saudação' : /\?/.test(sentences[0].text) ? 'pergunta' : /\d/.test(head) || head.split(/\s+/).some(w => LEX.money.has(tok(w))) ? 'número' : 'afirmação';
  return { type, firstWordAt: r2(sentences[0].start), text: sentences[0].text.slice(0, 100) };
}

/**
 * Evidência para o gancho: como a abertura está, que frases do corpo abririam o vídeo sozinhas e como as aberturas
 * já publicadas seguraram o público.
 */
async function hook(pid, { limit = 6, minStart = 8 } = {}) {
  const { retention } = require('../direction/retention');
  const audit = retention.audit(pid, {});
  const current = audit.checks.filter(c => c.group === 'hook').map(c => ({ id: c.id, status: c.status, message: c.message, ...(c.measured !== undefined ? { measured: c.measured } : {}), ...(c.fix ? { fix: c.fix } : {}) }));
  const { tl, words } = timelineWords(pid);
  const sents = retention.sentencesOf(words);
  let emph = null;
  try { emph = await emphasis(pid, { limit: 400, minScore: 0 }); } catch { emph = null; }
  const strongest = s => Math.max(0, ...(emph?.words || []).filter(w => w.t >= s.start - 0.01 && w.t <= s.end + 0.01).map(w => w.score));
  const cands = [];
  for (const s of sents) {
    const dur = s.end - s.start;
    if (s.start < minStart || dur < 1.2 || dur > 8 || s.words < 3 || s.words > 24) continue;
    const t = fold(s.text).replace(/[^a-z0-9%$ ?]/g, ' ').replace(/\s+/g, ' ').trim();
    const toks = t.split(' ');
    const has = k => toks.some(x => LEX[k].has(x));
    const reasons = [];
    let score = 0.35 * strongest(s);
    if (strongest(s) >= 0.55) reasons.push('dita com ênfase');
    if (/\d/.test(t) || has('money')) { score += 0.2; reasons.push('número ou valor concreto'); }
    if (has('superlative')) { score += 0.12; reasons.push('superlativo/exclusividade'); }
    if (has('negation') || has('contrast')) { score += 0.1; reasons.push('contraste ou negação'); }
    if (has('curiosity')) { score += 0.15; reasons.push('abre curiosidade'); }
    if (has('outcome')) { score += 0.12; reasons.push('resultado'); }
    if (/\?/.test(s.text)) { score += 0.1; reasons.push('pergunta'); }
    if (has('direct')) { score += 0.05; reasons.push('fala com o espectador'); }
    const penalties = [];
    if (DANGLING.test(t)) { score -= 0.3; penalties.push('começa apontando para o que veio antes'); }
    if (BACKREF.test(t)) { score -= 0.3; penalties.push('remete a algo já dito'); }
    if (CTA.test(t)) { score -= 0.5; penalties.push('é chamada para ação'); }
    if (GREETING.test(t)) { score -= 0.5; penalties.push('é saudação'); }
    if (score <= 0.15) continue;
    const ws = words.filter(w => w.start >= s.start - 0.01 && w.end <= s.end + 0.01);
    const source = [];
    for (const w of ws) {
      const last = source[source.length - 1];
      if (last && last.clipId === w.clipId) { last.srcOut = r3(w.srcStart + (w.end - w.start)); last.end = w.end; }
      else source.push({ clipId: w.clipId, mediaName: w.mediaName, srcIn: r3(w.srcStart), srcOut: r3(w.srcStart + (w.end - w.start)), start: w.start, end: w.end });
    }
    cands.push({ start: s.start, end: s.end, duration: r2(dur), text: s.text, score: r2(Math.min(1, score)), reasons, ...(penalties.length ? { penalties } : {}), source: source.map(({ start, end, ...x }) => x) });
  }
  cands.sort((a, b) => b.score - a.score);
  // história: aberturas publicadas (retrato em disco) e o tipo de abertura de cada uma
  let history = [];
  try {
    history = require('../publishing/publishing').openingHistory({ limit: 20 }).map(h => {
      let opener = null;
      if (h.projectId) {
        try {
          const o = timelineWords(h.projectId);
          if (Math.abs((Number(o.tl.duration) || 0) - h.durationSeconds) <= 1.5) opener = openerOf(retention.sentencesOf(o.words));
        } catch { /* projeto apagado ou sem transcrição */ }
      }
      return { title: h.title, publishedAt: h.publishedAt, durationSeconds: h.durationSeconds, views: h.views, introAt: h.intro.at, introWatch: h.intro.watch, endWatch: h.end.watch, firstDrop: h.firstDrop, ...(opener ? { opener } : {}), projectId: h.projectId };
    });
  } catch { history = []; }
  const byType = {};
  for (const h of history) if (h.opener?.type) (byType[h.opener.type] ||= []).push(h.introWatch);
  const typeSummary = Object.entries(byType).filter(([, v]) => v.length >= 2).map(([type, v]) => ({ type, videos: v.length, introWatch: r3(v.reduce((s, x) => s + x, 0) / v.length) })).sort((a, b) => b.introWatch - a.introWatch);
  return {
    current, opener: openerOf(sents), candidates: cands.slice(0, Math.max(1, Math.min(20, limit))),
    history: { videos: history.slice(0, 12), byOpener: typeSummary, ...(history.length ? {} : { note: 'Sem vídeos publicados com retenção em disco: abra o desempenho de um vídeo (publishing action=performance) para trazer a curva.' }) },
    reading: 'O gancho é seu: escreva ou escolha a abertura pelo assunto e pelo público. candidates são frases do corpo que funcionam sozinhas (ênfase + afirmação concreta, sem apontar para trás) — para abrir frio, copie o trecho (source: mídia e srcIn/srcOut) para o começo e volte ao fio depois, ou use como base de uma nova locução. history mostra quanto cada abertura publicada segurou no fim da introdução (introWatch: fração do público).'
  };
}

module.exports = { emphasis, hook, mediaFeatures, measureMedia, wordFeatures, pitchAt, lexicalOf, syllables, openerOf, VERSION };
