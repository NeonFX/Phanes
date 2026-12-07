'use strict';

/**
 * Intelligent Sound Design: liga EVENTOS VISUAIS da timeline a efeitos sonoros, alinhando o
 * ponto de impacto do som (não o início do arquivo) ao instante visual.
 *
 * Fontes de som (nenhuma é redistribuída pelo Phanes):
 *   builtin  — biblioteca sintetizada localmente (sound-library.js), original, sem restrição;
 *   project  — áudios curtos que o usuário importou no projeto;
 *   local    — bibliotecas autorizadas na máquina do usuário (pasta + catalog.json opcional),
 *              registradas explicitamente com declaração de direitos. Os arquivos são lidos no
 *              lugar e só copiados para o PROJETO quando usados; a proveniência (licença,
 *              redistribuição) acompanha a mídia em analysis/sound-provenance.json.
 *
 * Editorial: orçamento por minuto conforme o modo de direção/estilo, prioridade por evento,
 * espaçamento mínimo, no máximo 2 efeitos simultâneos, rotação de arquivos, respeito à fala
 * (efeitos fracos sobre palavras são descartados; os demais ficam mais baixos), sons
 * manuais preservados e relatório explícito quando não há som adequado.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { storage, atomicWriteJsonSync, getDesktopConfigDir } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const soundLibrary = require('./sound-library');
const { getToolCapabilities } = require('../../integrations/tool-locator');
const { spawnOffThread } = require('../lib/off-thread-spawn');
const levels = require('./audio-levels');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const AUDIO_RE = /\.(wav|mp3|m4a|aac|ogg|flac|aif|aiff)$/i;

/** Vocabulário comum de categorias; palavras-chave de pastas/arquivos/catálogos externos. */
const CATEGORY_WORDS = [
  ['ambience', /^amb|ambien|room ?tone|atmos|walla|crowd|exterior|interior wind|\bloop/],
  ['music', /music|jingle|song/],
  ['riser', /riser|uplifter|\brise|build ?up|tension|swell|reverse/],
  ['impact', /sub ?drop|bass ?drop|downer|braam|boom|impact|\bimp[ct]|\bhit\b|thud|slam|punch|stomp|trailer/],
  ['glitch', /glitch|gltch|stutter|bitcrush|malfunction|\bzap/],
  ['whoosh', /whoosh|whsh|swish|swsh|swoosh|woosh|swipe|pass ?by|fly ?by|transition|swing/],
  ['click', /type ?writer|typing|keyboard|key ?press/],
  ['ui', /\bui\b|interface|infographic|notif|confirm|select|toggle|beep|menu|\bhud\b|button/],
  ['whoosh', /whoosh|swish|swoosh|woosh|swipe|pass|fly|transition|move/],
  ['impact', /impact|hit|boom|thud|slam|punch|drop|stomp/],
  ['riser', /riser|rise|build|tension|swell/],
  ['pop', /pop|bubble|blip|plop/],
  ['tap', /tap|tick|knock|wood|tok/],
  ['click', /click|button|switch|key|mouse/],
  ['ui', /ui|interface|notif|confirm|select|toggle|beep/],
  ['chime', /chime|ding|bell|success|sparkle|shimmer|twinkle/],
  ['paper', /paper|page|card|cloth|rustle|flip/],
  ['glitch', /glitch|digital|data|zap|laser/],
  ['ambience', /ambien|room|tone|atmos/]
];
function categoryOf(text) {
  const s = String(text || '').toLowerCase().replace(/[_-]+/g, ' ');
  for (const [cat, re] of CATEGORY_WORDS) if (re.test(s)) return cat;
  return null;
}

/** Tipo de evento visual → categorias aceitáveis (em ordem de preferência) e peso editorial. */
const EVENT_MAP = {
  'title-reveal': { cats: ['impact', 'whoosh', 'pop'], weight: 1, voice: 'Títulos e revelações' },
  freeze: { cats: ['impact', 'riser', 'whoosh'], weight: 1 },
  'card-in': { cats: ['pop', 'tap', 'paper', 'whoosh'], weight: 0.6 },
  land: { cats: ['impact', 'tap'], weight: 0.6 },
  slide: { cats: ['whoosh', 'paper'], weight: 0.5 },
  'ui-confirm': { cats: ['click', 'ui', 'chime'], weight: 0.7 },
  pass: { cats: ['whoosh'], weight: 0.35 },
  transition: { cats: ['whoosh'], weight: 0.5 },
  'counter-end': { cats: ['chime', 'impact', 'pop'], weight: 0.7 },
  reveal: { cats: ['whoosh', 'pop', 'impact'], weight: 0.6 },
  exit: { cats: ['whoosh'], weight: 0.22 },
  'punch-in': { cats: [], weight: 0 },
  // beats de composições (declarados ou medidos no render) e camadas da gramática
  hit: { cats: ['impact', 'tap', 'pop'], weight: 1 },
  swap: { cats: ['whoosh', 'impact', 'glitch'], weight: 0.7 },
  type: { cats: ['click', 'tick', 'tap', 'ui'], weight: 0.35 },
  build: { cats: ['riser'], weight: 0.75 }
};
/** Beats que merecem riser antes e drop-out da trilha (os "momentos" da peça). */
const HERO_KINDS = new Set(['title-reveal', 'reveal', 'land', 'hit', 'counter-end', 'swap', 'freeze']);
/** Eventos de inserts (composições, gráficos, títulos, efeitos): orçamento próprio, mais denso que o do apresentador. */
const INSERT_SOURCES = new Set(['composition', 'scene', 'graphic', 'text', 'fx', 'explicit']);

/**
 * Perfis por formato, medidos nas referências (docs/sistemas/CREATIVE_STUDIO_TIER_S.md): anúncios/motion chegam a
 * um evento a cada 1–1,5 s com trilha quase contínua; explicações longas mantêm o apresentador limpo e
 * concentram os sons nos inserts. perMinute = base (apresentador/plano); insertPerMinute = dentro de inserts.
 * music = cama sintetizada padrão quando o projeto não tem trilha (biblioteca local "music" tem prioridade);
 * musicUnder = dB abaixo da voz; risers/dropouts = gramática de "momento" (riser termina no beat; a trilha
 * some ~0,3 s antes dele). minSpacing/speechMinPriority controlam o quanto os sons podem se aproximar e
 * cair sobre a fala.
 */
const MODE_BUDGET = {
  natural: { perMinute: 3, insertPerMinute: 10, minPriority: 0.45, speechMinPriority: 0.4, minSpacing: 0.35, music: null, musicUnder: 18, risers: false, dropouts: false, supplement: false, styles: ['minimal', 'natural'] },
  dynamic: { perMinute: 7, insertPerMinute: 22, minPriority: 0.3, speechMinPriority: 0.4, minSpacing: 0.3, music: 'bed-drive', musicUnder: 16, risers: true, dropouts: false, supplement: false, styles: ['kinetic', 'dynamic', 'cartoon'] },
  explainer: { perMinute: 4, insertPerMinute: 24, minPriority: 0.28, speechMinPriority: 0.3, minSpacing: 0.25, music: 'bed-calm', musicUnder: 18, risers: true, dropouts: true, supplement: true, styles: ['minimal', 'kinetic', 'paper', 'sketch'] },
  motion: { perMinute: 12, insertPerMinute: 32, minPriority: 0.2, speechMinPriority: 0.25, minSpacing: 0.22, music: 'bed-drive', musicUnder: 15, risers: true, dropouts: true, supplement: true, styles: ['kinetic', 'cinematic', 'diorama', 'paper', 'sketch', 'cartoon', 'minimal'] },
  short: { perMinute: 14, insertPerMinute: 36, minPriority: 0.18, speechMinPriority: 0.2, minSpacing: 0.2, music: 'bed-drive', musicUnder: 14, risers: true, dropouts: true, supplement: true, styles: ['kinetic', 'cartoon', 'dynamic'] },
  ad: { perMinute: 30, insertPerMinute: 45, minPriority: 0.12, speechMinPriority: 0.15, minSpacing: 0.18, music: 'bed-drive', musicUnder: 14, risers: true, dropouts: true, supplement: true, styles: ['kinetic', 'cinematic', 'cartoon', 'minimal'] },
  cinematic: { perMinute: 5, insertPerMinute: 14, minPriority: 0.4, speechMinPriority: 0.4, minSpacing: 0.4, music: 'bed-cinematic', musicUnder: 12, risers: true, dropouts: true, supplement: false, styles: ['cinematic'] }
};
const SOUND_MODES = Object.keys(MODE_BUDGET);

/* ------------------------------------------------------------------ catálogo */

function librariesFile() { return path.join(getDesktopConfigDir(), 'sound-libraries.json'); }
function readLibraries() { try { return JSON.parse(fs.readFileSync(librariesFile(), 'utf8')); } catch { return []; } }
function writeLibraries(list) { fs.mkdirSync(path.dirname(librariesFile()), { recursive: true }); atomicWriteJsonSync(librariesFile(), list); }

const analyzeArgs = file => ['-hide_banner', '-loglevel', 'error', '-t', '12', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'];
/** Mede duração e instante de maior energia de um arquivo (PCM mono 8 kHz, janelas de 10 ms). */
function analyzeFile(file) {
  const ff = getToolCapabilities().ffmpeg?.path;
  if (!ff) return null;
  const r = spawnSync(ff, analyzeArgs(file), { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout?.length) return null;
  return analyzePcm(r.stdout);
}
/** analyzeFile sem travar o processo (FFmpeg assíncrono, criado fora da thread principal). */
function analyzeFileAsync(file) {
  const ff = getToolCapabilities().ffmpeg?.path;
  if (!ff) return Promise.resolve(null);
  return new Promise(resolve => {
    const p = spawnOffThread(ff, analyzeArgs(file), { windowsHide: true });
    const chunks = [];
    p.stdout.on('data', d => chunks.push(d)); p.stderr.resume();
    p.on('error', () => resolve(null));
    p.on('close', code => { const pcm = Buffer.concat(chunks); resolve(code === 0 && pcm.length ? analyzePcm(pcm) : null); });
  });
}
function analyzePcm(pcm) {
  const n = pcm.length >> 1, win = 80;
  let best = 0, at = 0, peak = 0, sum = 0;
  for (let i = 0; i + win <= n; i += win) {
    let e = 0;
    for (let j = i; j < i + win; j++) { const v = pcm.readInt16LE(j * 2) / 32768; e += v * v; const a = Math.abs(v); if (a > peak) peak = a; }
    sum += e;
    if (e > best) { best = e; at = i; }
  }
  const rms = Math.sqrt(sum / Math.max(1, n));
  return { durationMs: Math.round((n / 8000) * 1000), hitMs: Math.round(((at + win / 2) / 8000) * 1000), peakDb: r3(20 * Math.log10(peak || 1e-6)), rmsDb: r3(20 * Math.log10(rms || 1e-6)) };
}

function normEntry(e, lib) {
  const file = path.resolve(lib.dir, String(e.file || ''));
  if (!file.startsWith(path.resolve(lib.dir) + path.sep) || !AUDIO_RE.test(file)) return null;
  const durationMs = Number(e.dur_ms ?? e.durationMs ?? (Number(e.duration) * 1000));
  const hitMs = Number(e.hit_ms ?? e.hitMs ?? (Number(e.hit) * 1000));
  const energy = String(e.energy || e.intensity || '').toLowerCase();
  const intensity = Number.isFinite(+e.intensity) ? clamp(+e.intensity / 4, 0, 1) : energy === 'high' ? 0.8 : energy === 'low' ? 0.3 : 0.55;
  return {
    id: `local:${lib.id}:${crypto.createHash('sha1').update(e.file).digest('hex').slice(0, 10)}`, source: 'local', library: lib.id,
    file, name: path.basename(file), category: categoryOf(`${e.category || ''} ${e.job || ''}`) || categoryOf(e.file) || 'other',
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null, hitMs: Number.isFinite(hitMs) && hitMs >= 0 ? hitMs : null,
    intensity, styles: Array.isArray(e.styles) ? e.styles.map(String) : [], context: String(e.use_when || e.use || e.context || '').slice(0, 200),
    loudDb: Number.isFinite(+e.loud_db) ? +e.loud_db : Number.isFinite(+e.loudDb) ? +e.loudDb : null,
    rights: lib.rights, libraryName: lib.name,
    mediaName: ('sfxlib_' + lib.id + '_' + path.basename(file).replace(/[^\w.-]+/g, '_')).slice(0, 120)
  };
}

function libCacheFile(lib) { return path.join(getDesktopConfigDir(), `sound-library-${lib.id}.json`); }
const LOCAL_INDEX = new Map(); // id do som → item (todas as bibliotecas lidas)
function remember(items) { for (const it of items) LOCAL_INDEX.set(it.id, it); return items; }
const pending = new Set();

/**
 * Lê o índice da biblioteca (cache v3: medição BS.1770 + trechos). Sem cache válido, devolve [] e agenda
 * a indexação em segundo plano (pastas grandes levam minutos; a interface mostra o progresso).
 */
function indexLibrary(lib) {
  try { const c = JSON.parse(fs.readFileSync(libCacheFile(lib), 'utf8')); if (c.version === 3 && c.dirMtime === fs.statSync(lib.dir).mtimeMs) return remember(c.items); } catch {}
  if (!pending.has(lib.id)) { pending.add(lib.id); indexLibraryAsync(lib).catch(() => {}).finally(() => pending.delete(lib.id)); }
  return [];
}

function walkAudio(dir, max = 6000) {
  const out = [];
  const walk = (d, depth) => {
    if (out.length >= max) return;
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const x of es) { if (out.length >= max) return; const f = path.join(d, x.name); if (x.isDirectory() && depth < 6) walk(f, depth + 1); else if (x.isFile() && AUDIO_RE.test(x.name)) out.push(f); }
  };
  walk(dir, 0); return out;
}

/** Item de catálogo a partir da medição (arquivo inteiro ou trecho). */
function entryFrom(lib, file, a, slice, idx) {
  const rel = path.relative(lib.dir, file);
  const base = normEntry({ file: rel }, lib); if (!base) return null;
  const nameText = rel.replace(/[\\/]/g, ' ');
  const category = base.category !== 'other' ? base.category
    : a.durationMs > 1500 && a.hitMs > a.durationMs * 0.6 ? 'riser' : a.durationMs < 350 ? 'click' : a.attackMs <= 30 && a.tailMs > 400 ? 'impact' : 'other';
  const role = levels.roleOf({ category, name: nameText, analysis: a });
  // qualidade técnica para vídeo: sem silêncio inicial longo, nível útil, duração compatível com o papel
  const quality = Math.round(100 * Math.max(0, Math.min(1, 1 - (a.leadSilenceMs > 120 ? 0.3 : 0) - (a.momentaryMaxLufs < -40 ? 0.4 : 0) - (category !== 'ambience' && category !== 'music' && a.durationMs > 8000 ? 0.25 : 0)))) / 100;
  return {
    ...base, id: slice ? `${base.id}#${idx}` : base.id, name: slice ? `${base.name} [${idx + 1}]` : base.name, category, role,
    durationMs: slice ? slice.endMs - slice.startMs : a.durationMs, hitMs: a.hitMs, sliceStartMs: slice ? slice.startMs : 0,
    intensity: Math.max(0, Math.min(1, (a.momentaryMaxLufs + 40) / 34)), loudDb: a.momentaryMaxLufs,
    analysis: { momentaryMaxLufs: a.momentaryMaxLufs, integratedLufs: a.integratedLufs, attackMs: a.attackMs, tailMs: a.tailMs, brightness: a.brightness, leadSilenceMs: a.leadSilenceMs },
    quality, context: `${lib.name}: ${path.dirname(rel).split(/[\\/]/).filter(Boolean).slice(-2).join(' / ')}`.slice(0, 200)
  };
}

/** Indexa (mede) todos os arquivos de uma biblioteca, com concorrência, e grava o cache v3. */
async function indexLibraryAsync(libOrId, onProgress) {
  const lib = typeof libOrId === 'string' ? readLibraries().find(l => l.id === libOrId) : libOrId;
  if (!lib) fail('LIBRARY_NOT_FOUND', 'Biblioteca não registrada');
  const files = walkAudio(lib.dir);
  const items = []; let done = 0;
  const queue = files.slice();
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      const m = await levels.measureWithSlices(f, { maxSeconds: 90 }).catch(() => null);
      if (m) {
        if (m.slices.length) m.slices.forEach((sl, i) => { const e = entryFrom(lib, f, sl.analysis, sl, i); if (e) items.push(e); });
        else { const e = entryFrom(lib, f, m.whole, null, 0); if (e) items.push(e); }
      }
      done++; if (onProgress && (done % 5 === 0 || done === files.length)) onProgress(done, files.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, files.length || 1) }, worker));
  levels.flush();
  items.sort((x, y) => x.id.localeCompare(y.id));
  try { atomicWriteJsonSync(libCacheFile(lib), { version: 3, dirMtime: fs.statSync(lib.dir).mtimeMs, files: files.length, items }); } catch {}
  const list = readLibraries(); const L = list.find(l => l.id === lib.id);
  if (L) { L.sounds = items.length; L.files = files.length; L.indexedAt = new Date().toISOString(); writeLibraries(list); }
  remember(items);
  return items;
}

/** Executa fn(item, i) para cada item, no máximo n de cada vez; devolve os resultados na ordem. */
async function mapLimited(items, n, fn) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

/** only: ids aceitos (filtra antes de medir o pico: o pico de cada gravação do pacote custa um FFmpeg na primeira vez). */
const builtinSounds = only => soundLibrary.SOUND_CATALOG.filter(s => !s.variableDuration && s.category !== 'music' && (!only || only.has(s.id)));
/**
 * Itens embutidos com o pico já conhecido (peakTimesAsync mede antes). lazy: o pico ainda não medido fica undefined
 * (quem escolhe pede só o dos candidatos, com peakTimeAsync); sem lazy, o pico que não pôde ser medido vale 0.
 */
function builtinCatalog(only = null, { lazy = false } = {}) {
  return builtinSounds(only).map(s => {
    const peak = soundLibrary.knownPeakTime(s.id);
    return {
      id: `builtin:${s.id}`, source: 'builtin', soundId: s.id, name: s.id, category: s.category === 'ui' ? 'ui' : s.category,
      durationMs: Math.round(s.duration * 1000), hitMs: lazy && peak === undefined ? undefined : Math.round((peak || 0) * 1000), intensity: clamp(s.intensity / 4, 0, 1),
      styles: [], context: s.use, loudDb: null, rights: { license: 'Original (sintetizado localmente)', redistribution: true }
    };
  });
}

function projectCatalog(pid, media) {
  const list = media.filter(m => m.audio && !m.video && !m.isImage && Number(m.duration) > 0 && Number(m.duration) <= 6 && !/^lib-|^sfxlib_/.test(m.name));
  return mapLimited(list, 4, async m => {
    const file = mediaService.resolveMediaFile(pid, m.name);
    const a = (await analyzeFileAsync(file)) || {};
    return { id: `project:${m.name}`, source: 'project', mediaName: m.name, name: m.name, category: categoryOf(m.name) || 'other', durationMs: Math.round(m.duration * 1000), hitMs: a.hitMs ?? 0, intensity: 0.5, styles: [], context: 'Importado pelo usuário', loudDb: a.rmsDb ?? null, rights: { license: 'Fornecido pelo usuário', redistribution: null } };
  });
}

/** Mede (FFmpeg assíncrono) as vozes que audio-balance.voiceReference lê de forma síncrona. */
async function warmVoices(pid, timeline, balance) {
  const files = new Set();
  for (const c of timeline.clips) {
    if (balance.classify(pid, timeline, c) !== 'voice' || c.audio?.muted) continue;
    try { files.add(mediaService.resolveMediaFile(pid, c.mediaName)); } catch {}
  }
  await mapLimited([...files], 3, f => levels.measureFileAsync(f));
}

/* ------------------------------------------------------------------ eventos */

function wordsOf(timeline) {
  try { return require('../review/review-evidence').reviewEvidence.editedWords(timeline); } catch { return []; }
}

/** Janelas da timeline ocupadas por inserts (composições, gráficos, efeitos), unidas. */
function insertWindows(timeline) {
  const w = timeline.clips.filter(c => !c.disabled && (c.compositionId || c.type === 'composition' || (c.type === 'graphic' || c.type === 'motion') || c.fx)).map(c => [c.start, c.start + c.duration]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [a, b] of w) { const last = out[out.length - 1]; if (last && a <= last[1] + 0.05) last[1] = Math.max(last[1], b); else out.push([a, b]); }
  return out;
}

/**
 * Beats de um clipe de composição no tempo da timeline. Usa os declarados (spec.soundEvents) e, sem eles,
 * os medidos no render aprovado; com supplement, os medidos completam os declarados (sem duplicar).
 * Trechos anexados respeitam inPoint e velocidade.
 */
function compositionBeats(c, resolver, { supplement = false, declaredLocal = null } = {}) {
  if (!resolver || !c.compositionId) return [];
  const r = resolver(c.compositionId) || {};
  const inP = Number(c.inPoint) || 0, sp = Number(c.speed) || 1;
  const declared = declaredLocal || (r.declared || []).map(e => ({ ...e, origin: 'declared' }));
  const measured = (r.measured || []).map(e => ({ ...e, origin: 'measured' }));
  let list = declared.length ? declared : measured;
  if (declared.length && supplement) list = list.concat(measured.filter(m => !declared.some(d => Math.abs(d.t - m.t) < 0.3)).map(m => ({ ...m, strength: r3(m.strength * 0.7) })));
  const out = [];
  for (const e of list) {
    if (e.t < inP - 0.02 || e.t > inP + c.duration * sp + 0.02) continue;
    out.push({ t: r3(c.start + (e.t - inP) / sp), kind: e.kind, strength: e.strength ?? 0.5, clipId: c.id, label: e.label || c.label, source: 'composition', origin: e.origin });
  }
  return out;
}

/**
 * Eventos visuais da timeline: efeitos de profundidade (fx.events) + entradas de títulos, gráficos, composições
 * (com os beats internos: declarados ou medidos no render) e transições.
 * opts.compositionEvents(id) → { declared, measured } em tempo local; opts.supplement completa declarados com medidos.
 */
function collectEvents(timeline, opts = {}) {
  const out = [];
  const seen = new Set();
  const push = e => { const k = `${e.kind}@${Math.round(e.t * 20)}@${e.clipId}`; if (!seen.has(k)) { seen.add(k); out.push(e); } };
  const resolver = typeof opts.compositionEvents === 'function' ? opts.compositionEvents : null;
  for (const c of timeline.clips) {
    if (c.disabled) continue;
    if (c.fx?.role === 'subject' && Array.isArray(c.fx.allEvents)) for (const e of c.fx.allEvents) push({ ...e, group: c.fx.group, effect: c.fx.effect, source: 'fx' });
  }
  const fxClips = new Set(timeline.clips.filter(c => c.fx).map(c => c.id));
  for (const c of timeline.clips) {
    if (c.disabled || fxClips.has(c.id) || c.type === 'audio' || c.type === 'caption' || c.subject) continue;
    if (c.type === 'text' && c.animation?.in?.type && c.animation.in.type !== 'none') push({ t: r3(c.start + 0.05), kind: /slide/.test(c.animation.in.type) ? 'slide' : 'title-reveal', strength: clamp((c.style?.fontSize || 60) / 160, 0.25, 0.9), clipId: c.id, label: String(c.text || '').slice(0, 30), source: 'text' });
    if (c.type === 'graphic') {
      push({ t: r3(c.start + 0.08), kind: c.component === 'title-cinematic' || c.component === 'chapter-card' ? 'title-reveal' : 'reveal', strength: 0.5, clipId: c.id, label: c.component, source: 'graphic' });
      if (c.component === 'counter') push({ t: r3(c.start + Math.min(c.duration * 0.6, 1.8)), kind: 'counter-end', strength: 0.55, clipId: c.id, source: 'graphic' });
    }
    // cena motion: as entradas e contadores declarados no grafo (o mesmo tempo que a imagem usa)
    if (c.type === 'motion' && c.graph) {
      let cues = [];
      try { cues = require('../../engine/motion-graph').soundCues(c.graph, c.duration); } catch {}
      for (const q of cues) push({ t: r3(c.start + q.t), kind: q.kind, strength: q.kind === 'counter-end' ? 0.55 : q.kind === 'title-reveal' ? 0.5 : 0.4, clipId: c.id, label: c.label, source: 'graphic' });
    }
    // cenas narrativas declaram os próprios momentos (entrada, estados-chave, conclusão): o som segue a história da cena
    if (Array.isArray(c.scene?.events) && c.scene.events.length) {
      for (const e of c.scene.events) if (e.t <= c.duration) push({ t: r3(c.start + e.t), kind: e.kind, strength: e.strength ?? 0.4, clipId: c.id, label: e.label || c.label, source: 'scene' });
      // a cena declara poucos momentos; nos formatos densos os beats medidos no render completam a trilha de efeitos
      if (opts.supplement && resolver && c.compositionId) {
        const inP = Number(c.inPoint) || 0, sp = Number(c.speed) || 1;
        const declaredLocal = c.scene.events.map(e => ({ ...e, t: inP + e.t * sp, origin: 'declared' }));
        for (const e of compositionBeats(c, resolver, { supplement: true, declaredLocal })) if (e.origin === 'measured') push(e);
      }
    } else if (c.type === 'composition' || c.compositionId) {
      const beats = compositionBeats(c, resolver, { supplement: opts.supplement });
      if (beats.length) for (const e of beats) push(e);
      else push({ t: r3(c.start + 0.05), kind: 'reveal', strength: 0.55, clipId: c.id, label: c.label, source: 'composition' });
    }
    const ti = c.transitionIn?.type;
    if (ti && ti !== 'none' && c.transitionIn.duration > 0 && ['v1', 'v2'].includes(c.trackId) && c.start > 0.1) push({ t: r3(c.start + (/whip|slide|zoom/.test(ti) ? c.transitionIn.duration / 2 : 0)), kind: 'transition', strength: /whip|zoom|flash/.test(ti) ? 0.55 : 0.3, clipId: c.id, label: ti, source: 'transition' });
  }
  return out.filter(e => Number.isFinite(e.t) && e.t >= 0 && e.t <= timeline.duration + 0.5).sort((a, b) => a.t - b.t);
}

/* ------------------------------------------------------------------ serviço */

class SoundDesignService {
  libraries() {
    return readLibraries().map(l => ({ ...l, available: fs.existsSync(l.dir) }));
  }

  /** Registra uma biblioteca local AUTORIZADA (arquivos ficam onde estão; nada é copiado agora). */
  registerLibrary({ dir, name, license, licenseUrl, sourceUrl, sourceId, aiTraining, redistribution = false, confirmRights, catalog, deferIndex } = {}) {
    if (!confirmRights) fail('RIGHTS_CONFIRMATION_REQUIRED', 'Confirme (confirmRights=true) que você tem licença para usar estes sons nas suas produções. Os arquivos não serão redistribuídos pelo Phanes.');
    const abs = path.resolve(String(dir || ''));
    if (!dir || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) fail('LIBRARY_DIR_INVALID', `Pasta inexistente: ${dir}`);
    const id = crypto.createHash('sha1').update(abs.toLowerCase()).digest('hex').slice(0, 8);
    const lib = { id, name: String(name || path.basename(abs)).slice(0, 60), dir: abs, catalog: catalog || undefined, sourceId: sourceId || undefined, rights: { license: String(license || 'Licença do usuário (uso nas próprias produções)').slice(0, 600), licenseUrl: licenseUrl || undefined, sourceUrl: sourceUrl || undefined, redistribution: Boolean(redistribution), aiTraining: aiTraining === undefined ? undefined : Boolean(aiTraining), confirmedAt: new Date().toISOString() } };
    const list = readLibraries().filter(l => l.id !== id);
    list.push(lib); writeLibraries(list);
    if (deferIndex) return { ok: true, library: { id, name: lib.name, dir: abs, rights: lib.rights }, indexing: true };
    const items = indexLibrary(lib);
    const cats = {}; for (const i of items) cats[i.category] = (cats[i.category] || 0) + 1;
    return { ok: true, library: { id, name: lib.name, dir: abs, sounds: items.length, categories: cats, rights: lib.rights }, note: 'Os arquivos permanecem na pasta original e não entram no Git, no instalador nem em pacotes redistribuíveis; só são copiados para projetos onde forem usados, com proveniência registrada.' };
  }

  indexLibraryAsync(id, onProgress) { return indexLibraryAsync(id, onProgress); }
  /** Item de biblioteca local pelo id (local:<lib>:<hash>[#trecho]). */
  findLocal(id) {
    if (LOCAL_INDEX.has(id)) return LOCAL_INDEX.get(id);
    for (const l of readLibraries()) if (fs.existsSync(l.dir)) indexLibrary(l);
    return LOCAL_INDEX.get(id) || null;
  }
  /** Sons das bibliotecas locais (somente índices prontos; os demais são indexados em segundo plano). */
  localSounds() { const out = []; for (const l of readLibraries()) if (fs.existsSync(l.dir)) out.push(...indexLibrary(l)); return out; }
  removeLibrary(id) { const list = readLibraries(); writeLibraries(list.filter(l => l.id !== id)); return { ok: true, removed: list.length - readLibraries().length }; }

  /**
   * Sons disponíveis para o sound design. Nada aqui trava o processo: picos e medições usam FFmpeg assíncrono.
   * peakCategories: só os sons embutidos dessas categorias têm o pico medido antes de devolver; os demais ainda não
   * medidos vêm com hitMs undefined (quem escolhe pede com peakTimeAsync). Sem ela, mede todos (~300 FFmpeg na
   * primeira vez, depois fica em cache).
   */
  async catalog(pid, { sources, only, peakCategories = null } = {}) {
    const want = new Set(sources || ['builtin', 'project', 'local']);
    const builtin = want.has('builtin') ? builtinSounds(only) : [];
    const [, project] = await Promise.all([
      soundLibrary.peakTimesAsync(builtin.filter(s => !peakCategories || peakCategories.has(s.category)).map(s => s.id)),
      want.has('project') && pid ? mediaService.listMedia(pid).then(media => projectCatalog(pid, media)) : []
    ]);
    const items = want.has('builtin') ? builtinCatalog(only, { lazy: Boolean(peakCategories) }) : [];
    if (want.has('local')) for (const l of readLibraries()) if (fs.existsSync(l.dir)) items.push(...indexLibrary(l));
    items.push(...project);
    return items.filter(i => i.category !== 'ambience');
  }

  /** Resolve beats de composições (declarados/medidos) com cache por chamada. */
  resolver(pid) {
    const ce = require('../creative/composition-events'), cache = new Map();
    return id => { if (!cache.has(id)) cache.set(id, ce.compositionEvents(pid, id)); return cache.get(id); };
  }

  events(pid, mode) {
    const timeline = timelineEngine.getTimeline(pid);
    const m = this.mode(pid, mode, timeline);
    return collectEvents(timeline, { compositionEvents: this.resolver(pid), supplement: MODE_BUDGET[m].supplement });
  }

  stateFile(pid) { return path.join(storage.projectPaths(pid).analysis, 'sound-design.json'); }
  loadState(pid) { try { return JSON.parse(fs.readFileSync(this.stateFile(pid), 'utf8')); } catch { return null; } }

  /** Formato provável pela timeline: proporção coberta por inserts e duração. */
  inferMode(timeline) {
    const total = Math.max(1, timeline.duration || 0);
    const ins = insertWindows(timeline).reduce((s, [a, b]) => s + Math.min(b, total) - Math.max(0, a), 0) / total;
    if (ins >= 0.6) return total <= 75 ? 'ad' : 'motion';
    if (ins >= 0.12) return 'explainer';
    return 'dynamic';
  }

  mode(pid, override, timeline) {
    if (override && MODE_BUDGET[override]) return override;
    const saved = this.loadState(pid)?.mode;
    if (saved && MODE_BUDGET[saved]) return saved;
    // o brief do projeto (gênero × nível) declara a postura de som antes da inferência pela timeline
    try { const p = require('../direction/edit-genres').editBrief.profile(pid); if (p && MODE_BUDGET[p.sound.mode]) return p.sound.mode; } catch {}
    try { const sb = require('../direction/direction-storyboard').directionStoryboard.load(pid); if (sb?.mode && MODE_BUDGET[sb.mode]) return sb.mode; } catch {}
    try { return this.inferMode(timeline || timelineEngine.getTimeline(pid)); } catch { return 'dynamic'; }
  }

  /**
   * Planeja (dryRun) ou aplica o sound design automático.
   * opts: mode, style, sources, replace (padrão true: troca só o que foi automático), maxPerMinute (força os dois
   *       orçamentos), minSpacing, volumeDb, events (lista explícita), music ('auto' | false | 'none' | 'keep' | id de cama),
   *       musicUnderDb, risers, dropouts.
   */
  async design(pid, opts = {}, ctx = {}) {
    const timeline = timelineEngine.getTimeline(pid);
    const mode = this.mode(pid, opts.mode, timeline);
    const P = MODE_BUDGET[mode];
    const style = String(opts.style || '').toLowerCase() || null;
    const explicitRate = Number(opts.maxPerMinute) > 0 ? clamp(Number(opts.maxPerMinute), 0.5, 90) : null;
    const baseRate = explicitRate ?? P.perMinute, insertRate = explicitRate ?? P.insertPerMinute;
    const minSpacing = clamp(Number(opts.minSpacing) || P.minSpacing, 0.1, 3);
    // beats medidos nos renders das composições: FFmpeg fora da thread (o resolver síncrono acha o cache pronto)
    const comps = [...new Set((timeline.clips || []).map(c => c.compositionId).filter(Boolean))];
    for (let i = 0; i < comps.length; i += 2) await Promise.all(comps.slice(i, i + 2).map(id => require('../creative/composition-events').prefetch(pid, id).catch(() => null)));
    const resolver = this.resolver(pid);
    const events = Array.isArray(opts.events) && opts.events.length ? opts.events.map(e => ({ ...e, t: Number(e.t), strength: Number(e.strength ?? 0.5), source: 'explicit', ...(e.insert === false ? { base: true } : {}) })) : collectEvents(timeline, { compositionEvents: resolver, supplement: P.supplement });
    // todos os eventos com os sons já escolhidos: o catálogo embutido se limita a eles
    const only = events.length && events.every(e => Array.isArray(e.sounds) && e.sounds.length) ? new Set(events.flatMap(e => e.sounds)) : null;
    const risersOn = opts.risers ?? P.risers;
    // só os sons das categorias que algum evento pode pedir têm o pico medido agora, vários FFmpeg ao mesmo tempo
    // (FFmpeg um depois do outro paga a criação do processo, ~1 s no Windows, a cada vez); a voz é medida junto
    const peakCategories = new Set([...events.flatMap(e => EVENT_MAP[e.kind]?.cats || []), ...(risersOn ? EVENT_MAP.build.cats : [])]);
    const balance = require('./audio-balance');
    const [catalog] = await Promise.all([this.catalog(pid, { sources: opts.sources, only, peakCategories }), warmVoices(pid, timeline, balance)]);
    const windows = insertWindows(timeline);
    const inInsert = t => windows.some(([a, b]) => t >= a - 0.05 && t <= b + 0.05);
    // evento explícito com insert:false conta no orçamento do apresentador (num vídeo sem inserts o de inserts é zero)
    for (const e of events) e.insert = e.base ? inInsert(e.t) : INSERT_SOURCES.has(e.source) || inInsert(e.t);
    // gramática de "momento": riser terminando no beat forte (sem outros beats fortes no caminho)
    if (risersOn) {
      const gap = mode === 'ad' || mode === 'short' ? 4 : 7;
      let last = -Infinity;
      const hero = e => e.t >= 1 && !['type', 'exit', 'build', 'punch-in'].includes(e.kind) && ((HERO_KINDS.has(e.kind) && e.strength >= 0.75) || e.strength >= 0.9);
      for (const h of events.filter(hero).sort((a, b) => a.t - b.t)) {
        if (h.t - last < gap) continue;
        if (events.some(o => o !== h && o.kind !== 'build' && o.t > h.t - 1.2 && o.t < h.t - 0.15 && o.strength >= 0.5)) continue;
        events.push({ t: h.t, kind: 'build', strength: r3(h.strength * 0.85), clipId: h.clipId, label: `riser → ${h.label || h.kind}`, source: h.source, insert: h.insert, layerOf: h.kind });
        last = h.t;
      }
    }
    const words = wordsOf(timeline);
    const speaking = t => words.some(w => t >= w.start - 0.02 && t <= w.end + 0.02);
    const tracks = new Map(timeline.tracks.map(t => [t.id, t]));
    const sfxClips = timeline.clips.filter(c => tracks.get(c.trackId)?.type === 'audio' && (tracks.get(c.trackId)?.role === 'sfx' || /^a3/.test(c.trackId)));
    const autoOld = sfxClips.filter(c => c.sfx?.auto);
    const manual = sfxClips.filter(c => !c.sfx?.auto);
    const replace = opts.replace !== false;
    const kept = replace ? manual : sfxClips;
    const hitOf = c => c.start - (c.inPoint || 0) + (c.sfx?.hitOffset ?? 0);
    // voz EFETIVA (loudness medida × ganhos atuais): os efeitos ficam relativos ao que se ouve
    const vref = balance.voiceReference(pid, timeline);
    const voiceLufs = vref?.lufs ?? -18;
    const usage = new Map();
    for (const c of kept) usage.set(c.mediaName, (usage.get(c.mediaName) || 0) + 1);
    const placed = [], skipped = [];
    const scored = events.map(e => ({ e, prio: clamp((EVENT_MAP[e.kind]?.weight ?? 0.3) * (0.5 + clamp(e.strength, 0, 1)), 0, 2) })).sort((a, b) => b.prio - a.prio || a.e.t - b.e.t);
    const total = Math.max(1, timeline.duration);
    // dois orçamentos: inserts (densos) e base/apresentador; vídeos curtos sem inserts contam como 30 s
    const insDur = windows.reduce((s, [a, b]) => s + Math.min(b, total) - Math.max(0, a), 0);
    const baseDur = Math.max(0, total - insDur);
    const maxCount = { insert: insDur > 0 ? Math.max(2, Math.round(insertRate * insDur / 60)) : 0, base: Math.max(insDur > 0 ? 0 : 1, Math.round(baseRate * baseDur * (total < 30 ? 30 / total : 1) / 60)) };
    const count = { insert: 0, base: 0 };
    for (const c of kept) count[inInsert(hitOf(c)) ? 'insert' : 'base']++;
    const hits = kept.map(c => ({ t: hitOf(c), build: c.sfx?.event === 'build' }));
    // impacto do som não pode cair depois do fim do evento (sons longos no começo do vídeo)
    const fits = (s, t) => Number.isFinite(s.hitMs) && Number.isFinite(s.durationMs) && !(t - s.hitMs / 1000 < -0.05 && s.hitMs > 400);
    let lastFile = null;
    for (const { e, prio } of scored) {
      const map = EVENT_MAP[e.kind];
      const why = reason => skipped.push({ t: e.t, kind: e.kind, clipId: e.clipId, reason });
      if (!map || !map.cats.length) { why('EVENT_NOT_SCORED'); continue; }
      if (prio < P.minPriority) { why('BELOW_MODE_PRIORITY'); continue; }
      if (kept.some(c => Math.abs(hitOf(c) - e.t) < 0.15 && !c.sfx?.auto)) { why('MANUAL_SOUND_PRESENT'); continue; }
      const pool = e.insert ? 'insert' : 'base';
      if (count[pool] >= maxCount[pool]) { why('BUDGET_PER_MINUTE'); continue; }
      const isBuild = e.kind === 'build';
      const sameGroup = placed.filter(p => p.group && p.group === e.group);
      const spacing = sameGroup.length ? 0.16 : minSpacing;
      // riser e impacto coexistem no mesmo beat (são camadas); só se afastam de outros da mesma camada
      if (hits.some(h => h.build === isBuild && Math.abs(h.t - e.t) < (isBuild ? 2 : spacing))) { why('TOO_CLOSE_TO_OTHER_SOUND'); continue; }
      const rate = e.insert ? insertRate : baseRate;
      const windowCount = placed.filter(p => Math.abs(p.hitAt - e.t) <= 30).length + kept.filter(c => Math.abs(hitOf(c) - e.t) <= 30).length;
      if (windowCount >= Math.ceil(rate / 2) + 1) { why('LOCAL_DENSITY'); continue; }
      const inSpeech = speaking(e.t);
      if (inSpeech && prio < P.speechMinPriority) { why('SPEECH_PRIORITY'); continue; }
      // candidatos: categoria aceita, estilo compatível, intensidade próxima, impacto não depois do fim do evento
      const cand = [];
      for (const [ci, cat] of map.cats.entries()) {
        for (const s of catalog) {
          if (s.category !== cat) continue;
          // evento explícito pode trazer os sons aceitos (ids da biblioteca embutida)
          if (Array.isArray(e.sounds) && e.sounds.length && !e.sounds.includes(s.soundId)) continue;
          if (style && s.styles.length && !s.styles.includes(style)) continue;
          // pico ainda não medido (hitMs undefined) fica para depois da ordenação: só se mede o de quem pode ganhar
          if (s.hitMs !== undefined && !fits(s, e.t)) continue;
          const intensityFit = 1 - Math.abs(s.intensity - clamp(e.strength, 0.2, 1));
          const variety = 1 / (1 + (usage.get(s.mediaName || s.id) || 0) * 0.8) - (s.id === lastFile ? 1 : 0);
          const sourceBonus = s.source === 'local' ? 0.15 : s.source === 'project' ? 0.2 : 0;
          cand.push({ s, score: (map.cats.length - ci) * 0.6 + intensityFit + variety + sourceBonus });
        }
      }
      cand.sort((a, b) => b.score - a.score || a.s.id.localeCompare(b.s.id));
      // o primeiro que cabe na ordem é o mesmo que sairia de filtrar antes de ordenar
      let s = null;
      for (const c of cand) {
        if (c.s.hitMs === undefined) c.s.hitMs = Math.round(((await soundLibrary.peakTimeAsync(c.s.soundId)) || 0) * 1000);
        if (fits(c.s, e.t)) { s = c.s; break; }
      }
      if (!s) { skipped.push({ t: e.t, kind: e.kind, clipId: e.clipId, reason: 'NO_SUITABLE_SOUND', wanted: map.cats }); continue; }
      const hitOffset = s.hitMs / 1000;
      let start = e.t - hitOffset, inPoint = 0;
      if (start < 0) { inPoint = -start; start = 0; }
      const len = Math.max(0.05, s.durationMs / 1000 - inPoint);
      if (placed.filter(p => p.start < start + len && start < p.start + p.duration).length + kept.filter(c => c.start < start + len && start < c.start + c.duration).length >= 2) { why('OVERLAP_LIMIT'); continue; }
      // eventos fracos ficam até 4 dB abaixo; o nível (que não muda as próximas escolhas) é calculado depois do laço
      const levelDb = -(1 - clamp(e.strength, 0, 1)) * 4 + (Number(opts.volumeDb) || 0);
      placed.push({ t: e.t, hitAt: e.t, kind: e.kind, group: e.group, eventClipId: e.clipId, soundId: s.id, source: s.source, category: s.category, role: null, levelDb: Math.round(levelDb * 10) / 10, start: r3(start), inPoint: r3(inPoint), duration: r3(len), hitOffset: r3(hitOffset), volume: null, inSpeech, insert: e.insert, strength: e.strength, origin: e.origin, rights: s.rights, _s: s, _levelDb: levelDb });
      hits.push({ t: e.t, build: isBuild });
      count[pool]++;
      usage.set(s.mediaName || s.id, (usage.get(s.mediaName || s.id) || 0) + 1);
      lastFile = s.id;
    }
    placed.sort((a, b) => a.start - b.start);

    // nível: alvo do papel do efeito relativo à voz (loudness momentânea medida, BS.1770); efeitos sobre palavras
    // 3 dB abaixo. Os sons escolhidos são gerados/convertidos e medidos sem travar (worker + FFmpeg assíncrono).
    const builtinIds = [...new Set(placed.filter(p => p._s.source === 'builtin' && !p._s.analysis).map(p => p._s.soundId))];
    const made = new Map((await soundLibrary.materializeAsync(builtinIds.map(id => ({ id })))).map(m => [m.id, m]));
    const fileFor = s => {
      if (s.source === 'project') return mediaService.resolveMediaFile(pid, s.mediaName);
      const m = made.get(s.soundId);
      if (!m?.file) fail(m?.code || 'SOUND_MATERIALIZE_FAILED', m?.error || `Som ${s.soundId} indisponível`);
      return m.file;
    };
    const toMeasure = [...new Set(placed.filter(p => !p._s.analysis && (p._s.source === 'builtin' || p._s.source === 'project')).map(p => fileFor(p._s)))];
    const measured = new Map(await mapLimited(toMeasure, 4, async f => [f, await levels.measureFileAsync(f)]));
    for (const p of placed) {
      const s = p._s;
      if (s.source === 'builtin') p._file = fileFor(s);
      const analysis = s.analysis || (s.source === 'builtin' || s.source === 'project' ? measured.get(fileFor(s)) : null);
      p.role = s.role || levels.roleOf({ category: s.category, name: s.name, analysis });
      const gain = levels.effectGain({ analysis, role: p.role, voiceLufs, levelDb: p._levelDb, inSpeech: p.inSpeech });
      p.volume = gain ? gain.volume : 0.2;
    }

    // trilha: cama automática quando o projeto não tem música do usuário; drop-outs antes dos beats mais fortes
    const musicClips = timeline.clips.filter(c => !c.disabled && balance.classify(pid, timeline, c) === 'music');
    const autoMusic = musicClips.filter(c => c.sfx?.auto && c.sfx?.music);
    const userMusic = musicClips.filter(c => !(c.sfx?.auto && c.sfx?.music));
    // 'keep': chamadas internas (efeitos, diretor, storyboard) ressincronizam só os SFX e não mexem na trilha
    const keepMusic = opts.music === 'keep';
    const wantMusic = keepMusic || opts.music === false || opts.music === 'none' ? null : typeof opts.music === 'string' && opts.music !== 'auto' ? opts.music : P.music;
    let music = null;
    if (userMusic.length) music = { status: 'user-music-kept', clips: userMusic.map(c => c.id) };
    else if (keepMusic) music = { status: 'kept', clips: autoMusic.map(c => c.id) };
    else if (wantMusic) {
      const snd = soundLibrary.getSound(wantMusic);
      if (!snd || snd.category !== 'music') music = { status: 'unknown-music', id: wantMusic, available: soundLibrary.SOUND_CATALOG.filter(x => x.category === 'music').map(x => x.id) };
      else {
        const dur = Math.max(5, Math.ceil(total + 0.5));
        const under = Number(opts.musicUnderDb) || P.musicUnder;
        music = { status: 'planned', soundId: wantMusic, mood: snd.mood, bpm: snd.bpm, mediaName: soundLibrary.projectMediaName(wantMusic, dur), start: 0, duration: r3(total), underVoiceDb: vref ? under : null, duck: Boolean(vref), fadeIn: mode === 'ad' || mode === 'short' ? 0.15 : 0.8, fadeOut: 1.2, dropouts: [] };
        if (!opts.dryRun) {
          // síntese da cama (dezenas de segundos de áudio) numa worker thread, loudness por FFmpeg assíncrono
          const [mat] = await soundLibrary.materializeAsync([{ id: wantMusic, duration: dur }]);
          if (!mat?.file) fail(mat?.code || 'SOUND_MATERIALIZE_FAILED', mat?.error || `Trilha ${wantMusic} indisponível`);
          const ml = mat.loudness?.integratedLufs;
          music.volume = vref ? levels.musicGain({ analysis: { integratedLufs: ml }, voiceLufs, under, duckDb: 10 }) ?? 0.25 : Number.isFinite(ml) ? r3(clamp(Math.pow(10, (-20 - ml) / 20), 0.05, 2)) : 0.5;
          music.sourceLufs = ml ?? null; music._file = mat.file;
        }
        if (opts.dropouts ?? P.dropouts) {
          const gap = mode === 'ad' || mode === 'short' ? 5 : 9;
          const heroes = placed.filter(p => p.kind !== 'build' && HERO_KINDS.has(p.kind) && p.strength >= 0.8 && p.hitAt >= 2 && p.hitAt <= total - 0.5).sort((a, b) => b.strength - a.strength || a.hitAt - b.hitAt);
          const chosen = [];
          for (const h of heroes) { if (chosen.length >= Math.ceil(total / gap)) break; if (chosen.every(c => Math.abs(c - h.hitAt) >= gap)) chosen.push(h.hitAt); }
          music.dropouts = chosen.sort((a, b) => a - b).map(r3);
        }
      }
    } else music = { status: 'none', reason: opts.music === false || opts.music === 'none' ? 'music disabled' : `mode ${mode} has no default bed` };

    const insertPlaced = placed.filter(p => p.insert).length + kept.filter(c => inInsert(hitOf(c))).length;
    const summary = {
      mode, style, events: events.length, placed: placed.length, skipped: skipped.length, perMinute: r3((placed.length + kept.length) / (total / 60)),
      budgetPerMinute: baseRate, insertBudgetPerMinute: insertRate, insertSeconds: r3(insDur), insertPerMinute: insDur > 0 ? r3(insertPlaced / (insDur / 60)) : null,
      risers: placed.filter(p => p.kind === 'build').length, music: music?.status, dropouts: music?.dropouts?.length || 0,
      replacedAuto: replace ? autoOld.length : 0, keptManual: manual.length,
      eventSources: events.reduce((m, e) => { const k = e.origin ? `${e.source}:${e.origin}` : e.source; m[k] = (m[k] || 0) + 1; return m; }, {})
    };
    const unavailable = skipped.filter(x => x.reason === 'NO_SUITABLE_SOUND');
    // campos internos (_s, _file, _levelDb) não saem na resposta
    const pub = o => o && Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
    const pubMusic = pub;
    if (opts.dryRun) return { ok: true, dryRun: true, summary, placements: placed.map(pub), music: pubMusic(music), skipped, unavailable: unavailable.length ? unavailable : undefined };

    // materializa e aplica numa transação
    const media = await mediaService.listMedia(pid);
    const ops = [];
    if (replace && autoOld.length) ops.push({ type: 'deleteClips', clipIds: autoOld.map(c => c.id) });
    if (replace && autoMusic.length && !keepMusic) ops.push({ type: 'deleteClips', clipIds: autoMusic.map(c => c.id) });
    const busy = {};
    for (const c of kept) (busy[c.trackId] ||= []).push([c.start, c.start + c.duration]);
    const trackIds = new Set(timeline.tracks.map(t => t.id));
    const provenance = this.loadProvenance(pid);
    for (const [i, p] of placed.entries()) {
      const s = p._s;
      let mediaName;
      if (s.source === 'builtin') {
        mediaName = soundLibrary.projectMediaName(s.soundId);
        if (!media.some(m => m.name === mediaName)) { await mediaService.importLocalMedia(pid, p._file, { targetName: mediaName }); media.push({ name: mediaName }); }
      } else if (s.source === 'local') {
        mediaName = `sfxlib_${s.library}_${path.basename(s.file).replace(/[^\w.-]+/g, '_')}`.slice(0, 120);
        if (!media.some(m => m.name === mediaName)) { await mediaService.importLocalMedia(pid, s.file, { targetName: mediaName }); media.push({ name: mediaName }); }
        provenance[mediaName] = { source: 'local-library', library: s.library, file: path.basename(s.file), rights: s.rights };
      } else mediaName = s.mediaName;
      let trackId = null;
      for (let lane = 0; lane < 6 && !trackId; lane++) {
        const id = lane ? `a3${String.fromCharCode(97 + lane)}` : 'a3';
        if (!(busy[id] || []).some(([a, b]) => p.start < b && a < p.start + p.duration)) trackId = id;
      }
      trackId ||= 'a3f';
      (busy[trackId] ||= []).push([p.start, p.start + p.duration]);
      if (!trackIds.has(trackId)) { ops.push({ type: 'addTrack', trackId, kind: 'audio', role: 'sfx', name: `SFX ${trackId.slice(2).toUpperCase()}`.trim() }); trackIds.add(trackId); }
      const clipId = `sfx-${Math.round(p.hitAt * 1000)}-${i}`;
      ops.push({ type: 'addMedia', clipId, mediaName, trackId, start: p.start, duration: p.duration, inPoint: r3(p.inPoint + ((s.sliceStartMs || 0) / 1000)), audio: { volume: p.volume }, label: `SFX · ${p.kind} · ${s.name}`.slice(0, 100), pass: 'audio', sfx: { auto: true, group: p.group || null, event: p.kind, eventClipId: p.eventClipId, hitAt: p.hitAt, hitOffset: r3(p.hitOffset + ((s.sliceStartMs || 0) / 1000)), soundId: s.id, source: s.source, role: p.role, levelDb: p.levelDb } });
      p.clipId = clipId; p.mediaName = mediaName; p.trackId = trackId;
    }
    if (music?.status === 'planned') {
      if (!media.some(m => m.name === music.mediaName)) { await mediaService.importLocalMedia(pid, music._file, { targetName: music.mediaName }); media.push({ name: music.mediaName }); }
      if (!trackIds.has('a2')) { ops.push({ type: 'addTrack', trackId: 'a2', kind: 'audio', role: 'music', name: 'Música' }); trackIds.add('a2'); }
      const v = music.volume;
      ops.push({ type: 'addMedia', clipId: 'music-auto', mediaName: music.mediaName, trackId: 'a2', start: 0, duration: music.duration, inPoint: 0, audio: { volume: v, fadeIn: music.fadeIn, fadeOut: music.fadeOut }, label: `Música · ${music.soundId} (auto)`, pass: 'audio', sfx: { auto: true, music: true, soundId: music.soundId, mode } });
      if (music.dropouts.length) {
        const kf = [];
        for (const T of music.dropouts) kf.push({ t: r3(T - 0.55), v }, { t: r3(T - 0.35), v: r3(v * 0.15) }, { t: r3(T - 0.03), v: r3(v * 0.15) }, { t: r3(T + 0.02), v });
        ops.push({ type: 'applyKeyframes', clipId: 'music-auto', keyframes: { volume: kf.filter(k => k.t >= 0) } });
      }
      if (vref && !timeline.settings?.audioDucking?.enabled) ops.push({ type: 'configureDucking', enabled: true, reductionDb: -10, musicTrackId: 'a2' });
      music.status = 'applied'; music.clipId = 'music-auto';
    }
    this.saveProvenance(pid, provenance);
    try { atomicWriteJsonSync(this.stateFile(pid), { mode, at: new Date().toISOString(), summary }); } catch {}
    if (!ops.length) return { ok: true, summary, placements: [], music: pubMusic(music), skipped, unavailable: unavailable.length ? unavailable : undefined };
    const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: opts.expectedRevision, client: ctx.clientName || 'web-ui', transport: ctx.transport, tool: 'sound_design', summary: `Sound design: ${placed.length} efeito(s)${music?.status === 'applied' ? ' + trilha' : ''} (${mode})` });
    return { ok: true, summary, placements: placed.map(pub), music: pubMusic(music), skipped, unavailable: unavailable.length ? unavailable : undefined, revision: res.revision, next: 'Rode audio_balance (preset do formato), confira sound_design action=audit e escute um trecho (render_preview com range) antes do render_export.' };
  }

  /**
   * Prontidão sonora (antes do export): SFX, trilha, cobertura dos beats dos inserts, densidade frente ao
   * formato e ducking. Cada problema traz a correção. Não altera nada.
   */
  /** Densidade esperada pelo formato (inserts × base), para checagens que não devem empurrar a peça para o silêncio. */
  densityLimit(pid, timeline = timelineEngine.getTimeline(pid)) {
    const mode = this.mode(pid, null, timeline), P = MODE_BUDGET[mode], total = Math.max(1, timeline.duration || 0);
    const ins = Math.min(total, insertWindows(timeline).reduce((s, [a, b]) => s + Math.min(b, total) - Math.max(0, a), 0));
    const expected = (ins * P.insertPerMinute + (total - ins) * P.perMinute) / total;
    return { mode, expectedPerMinute: r3(expected), maxPerMinute: r3(expected * 1.3) };
  }

  audit(pid, opts = {}) {
    const timeline = timelineEngine.getTimeline(pid);
    const mode = this.mode(pid, opts.mode, timeline), P = MODE_BUDGET[mode];
    const total = Math.max(1, timeline.duration || 0);
    const balance = require('./audio-balance');
    const tracks = new Map(timeline.tracks.map(t => [t.id, t]));
    const live = timeline.clips.filter(c => !c.disabled && !c.muted && !c.audio?.muted && !tracks.get(c.trackId)?.muted);
    const sfx = live.filter(c => tracks.get(c.trackId)?.type === 'audio' && (tracks.get(c.trackId)?.role === 'sfx' || /^a3/.test(c.trackId)));
    const music = live.filter(c => balance.classify(pid, timeline, c) === 'music');
    let voice = null; try { voice = balance.voiceReference(pid, timeline); } catch {}
    const windows = insertWindows(timeline);
    const insDur = windows.reduce((s, [a, b]) => s + Math.min(b, total) - Math.max(0, a), 0);
    const inInsert = t => windows.some(([a, b]) => t >= a - 0.05 && t <= b + 0.05);
    const hitOf = c => c.start - (c.inPoint || 0) + (c.sfx?.hitOffset ?? 0);
    const sfxHits = sfx.map(c => (c.sfx?.hitAt ?? hitOf(c)));
    const events = collectEvents(timeline, { compositionEvents: this.resolver(pid), supplement: P.supplement });
    const strong = events.filter(e => e.strength >= 0.45 && (INSERT_SOURCES.has(e.source) || inInsert(e.t)));
    const covered = strong.filter(e => sfxHits.some(h => Math.abs(h - e.t) <= 0.2));
    const insertHits = sfxHits.filter(inInsert).length;
    const insertRate = insDur > 0 ? r3(insertHits / (insDur / 60)) : null;
    const issues = [];
    const issue = (severity, code, message, fix, timeRange = [0, r3(total)]) => issues.push({ severity, code, category: 'audio', timeRange, message, fix });
    const wantsMusic = Boolean(P.music);
    if (!sfx.length && (insDur > 0 || mode !== 'natural')) issue('warning', 'NO_SFX', `Nenhum efeito sonoro na timeline (formato ${mode}; ${windows.length} trecho(s) de insert). Referências profissionais marcam cada beat visual com som.`, { tool: 'sound_design', action: 'apply', mode });
    if (!music.length && wantsMusic) issue('warning', 'NO_MUSIC_BED', `Sem trilha. No formato ${mode} a trilha fica presente quase o tempo todo (~${P.musicUnder} dB abaixo da voz).`, { tool: 'sound_design', action: 'apply', music: 'auto' });
    else if (!music.length && !wantsMusic && !voice) issue('info', 'NO_MUSIC_BED', 'Sem trilha e sem voz: a peça depende só dos efeitos.', { tool: 'sound_design', action: 'apply', music: 'bed-calm' });
    if (insDur > 0 && sfx.length && insertRate < P.insertPerMinute * 0.45) issue('warning', 'SFX_DENSITY_LOW', `Inserts com ${insertRate} efeitos/min; o formato ${mode} pede ~${P.insertPerMinute}/min.`, { tool: 'sound_design', action: 'apply', mode });
    for (const c of live.filter(x => x.compositionId || x.type === 'composition')) {
      const a = c.start, b = c.start + c.duration;
      if (c.duration >= 1.5 && !sfxHits.some(h => h >= a - 0.1 && h <= b + 0.1)) issue('warning', 'INSERT_SILENT', `Composição "${c.label || c.id}" (${r3(a)}–${r3(b)} s) toca sem nenhum efeito sonoro.`, { tool: 'sound_design', action: 'apply' }, [r3(a), r3(b)]);
    }
    if (strong.length >= 3 && sfx.length && covered.length / strong.length < 0.5) issue('info', 'BEATS_UNSCORED', `Só ${covered.length}/${strong.length} beats fortes dos inserts têm som a ±0,2 s. Declare os beats (creative_composition action=events) ou aumente a densidade.`, { tool: 'sound_design', action: 'plan' });
    if (music.length && voice && !timeline.settings?.audioDucking?.enabled) issue('info', 'DUCKING_OFF', 'Trilha e voz juntas sem ducking: a trilha deve ceder à fala.', { tool: 'audio_balance', action: 'apply' });
    // gênero × nível: o que o brief não pede deixa de reprovar (corte limpo, conversa, aula); gênero conduzido pela música exige trilha
    let brief = null;
    try { brief = require('../direction/edit-genres').editBrief.profile(pid); } catch {}
    if (brief) {
      const why = `${brief.label} · nível ${brief.levelLabel}`;
      for (const i of issues) {
        if (i.code === 'NO_MUSIC_BED' && brief.sound.posture.music === 'led') { i.severity = 'warning'; i.message = `Sem trilha. Em ${brief.label.toLowerCase()} a música conduz a edição (cortes na batida, respiros).`; i.fix = { tool: 'montage', action: 'build', hint: 'montage action=build music=<trilha> monta os planos na grade de batidas; ou sound_design apply music=auto para só acrescentar a cama.' }; continue; }
        if (i.severity !== 'warning') continue;
        if (i.code === 'NO_MUSIC_BED' && brief.sound.music !== 'required') { i.severity = 'info'; i.message += ` (Opcional neste brief: ${why}.)`; }
        if (['NO_SFX', 'SFX_DENSITY_LOW', 'INSERT_SILENT'].includes(i.code) && brief.sound.sfx !== 'required') { i.severity = 'info'; i.message += ` (Opcional neste brief: ${why}.)`; }
      }
      if (!music.length && brief.sound.music === 'required' && !issues.some(i => i.code === 'NO_MUSIC_BED' && i.severity === 'warning')) issue('warning', 'NO_MUSIC_BED', brief.sound.posture.music === 'led' ? `Sem trilha. Em ${brief.label.toLowerCase()} a música conduz a edição (cortes na batida, respiros).` : `Sem trilha. O brief (${why}) pede cama musical sob a fala.`, { tool: brief.sound.posture.music === 'led' ? 'montage' : 'sound_design', action: brief.sound.posture.music === 'led' ? 'build' : 'apply', music: 'auto' });
    }
    // contrato da produção (intenção declarada) vence a regra genérica do gênero: "sem efeitos", "som do próprio jogo"
    let posture = null; try { posture = require('../direction/creative-contract').creativeContract.soundPosture(pid); } catch {}
    if (posture) {
      const why = `contrato: ${[posture.music && `música ${posture.music}`, posture.sfx && `efeitos ${posture.sfx}`].filter(Boolean).join(', ')} — ${posture.source}`;
      for (const i of issues) {
        if (posture.sfx === 'none' && ['NO_SFX', 'SFX_DENSITY_LOW', 'INSERT_SILENT', 'BEATS_UNSCORED'].includes(i.code)) { i.severity = 'info'; i.message += ` (Não se aplica: ${why}.)`; i.fix = undefined; }
        if (['none', 'source'].includes(posture.music) && i.code === 'NO_MUSIC_BED') { i.severity = 'info'; i.message += ` (Não se aplica: ${why}.)`; i.fix = undefined; }
      }
      if (posture.sfx === 'none' && sfx.length) issue('warning', 'CONTRACT_SFX_PRESENT', `${sfx.length} efeito(s) sonoro(s) na timeline, mas a intenção declarada é sem efeitos (${why}).`, { tool: 'timeline_apply_operations', hint: 'remova os efeitos ou atualize o contrato com o usuário' });
      if (['none', 'source'].includes(posture.music) && music.length) issue('warning', 'CONTRACT_MUSIC_PRESENT', `Trilha adicionada na timeline, mas a intenção declarada é música "${posture.music}" (${why}).`, { tool: 'timeline_apply_operations' });
    }
    const state = this.loadState(pid);
    return {
      ok: true, mode, ...(posture ? { contract: posture } : {}), ...(brief ? { brief: { genre: brief.genre, level: brief.level, music: brief.sound.music, sfx: brief.sound.sfx, posture: brief.sound.posture } } : {}), inferredMode: this.inferMode(timeline), lastDesign: state ? { mode: state.mode, at: state.at } : null,
      measured: { duration: r3(total), insertSeconds: r3(insDur), sfx: sfx.length, sfxPerMinute: r3(sfx.length / (total / 60)), insertSfxPerMinute: insertRate, music: music.length, voice: Boolean(voice), strongInsertBeats: strong.length, beatsWithSound: covered.length },
      targets: { basePerMinute: P.perMinute, insertPerMinute: P.insertPerMinute, music: P.music, musicUnderVoiceDb: P.musicUnder },
      verdict: issues.some(i => i.severity === 'warning') ? 'needs-sound' : 'ready', issues
    };
  }

  provenanceFile(pid) { return path.join(storage.projectPaths(pid).analysis, 'sound-provenance.json'); }
  loadProvenance(pid) { try { return JSON.parse(fs.readFileSync(this.provenanceFile(pid), 'utf8')); } catch { return {}; } }
  saveProvenance(pid, data) { atomicWriteJsonSync(this.provenanceFile(pid), data); }

  /** Evidência de sincronia: distância entre o impacto de cada SFX automático e o evento que o motivou. */
  syncReport(pid) {
    const timeline = timelineEngine.getTimeline(pid);
    const events = collectEvents(timeline, { compositionEvents: this.resolver(pid), supplement: MODE_BUDGET[this.mode(pid, null, timeline)].supplement });
    const out = [];
    for (const c of timeline.clips.filter(x => x.sfx?.hitAt !== undefined && !x.disabled && !x.sfx?.music)) {
      const hit = c.start - (c.inPoint || 0) + (c.sfx.hitOffset || 0);
      const ev = events.filter(e => e.clipId === c.sfx.eventClipId && (c.sfx.event === 'build' ? HERO_KINDS.has(e.kind) : e.kind === c.sfx.event)).sort((a, b) => Math.abs(a.t - hit) - Math.abs(b.t - hit))[0];
      out.push({ clipId: c.id, hit: r3(hit), event: ev ? { t: ev.t, kind: ev.kind } : null, offset: ev ? r3(hit - ev.t) : null });
    }
    return out;
  }
}

const soundDesignService = new SoundDesignService();
module.exports = { soundDesignService, collectEvents, insertWindows, EVENT_MAP, MODE_BUDGET, SOUND_MODES, HERO_KINDS, categoryOf, analyzeFile };
