'use strict';

/**
 * Intelligent Sound Design: liga EVENTOS VISUAIS da timeline a efeitos sonoros, alinhando o
 * ponto de impacto do som (não o início do arquivo) ao instante visual.
 *
 * Fontes de som (nenhuma é redistribuída pelo Creative Studio):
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
const { storage, atomicWriteJsonSync, getDesktopConfigDir } = require('./storage');
const { timelineEngine } = require('./timeline-engine');
const { mediaService } = require('./media-service');
const soundLibrary = require('./sound-library');
const { getToolCapabilities } = require('../integrations/tool-locator');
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
  'punch-in': { cats: [], weight: 0 }
};

/** Orçamento por modo editorial (efeitos por minuto) e limiar de prioridade. */
const MODE_BUDGET = {
  natural: { perMinute: 3, minPriority: 0.45, styles: ['minimal', 'natural'] },
  dynamic: { perMinute: 7, minPriority: 0.3, styles: ['kinetic', 'dynamic', 'cartoon'] },
  motion: { perMinute: 12, minPriority: 0.2, styles: ['kinetic', 'cinematic', 'diorama', 'paper', 'sketch', 'cartoon', 'minimal'] },
  cinematic: { perMinute: 5, minPriority: 0.4, styles: ['cinematic'] }
};

/* ------------------------------------------------------------------ catálogo */

function librariesFile() { return path.join(getDesktopConfigDir(), 'sound-libraries.json'); }
function readLibraries() { try { return JSON.parse(fs.readFileSync(librariesFile(), 'utf8')); } catch { return []; } }
function writeLibraries(list) { fs.mkdirSync(path.dirname(librariesFile()), { recursive: true }); atomicWriteJsonSync(librariesFile(), list); }

/** Mede duração e instante de maior energia de um arquivo (PCM mono 8 kHz, janelas de 10 ms). */
function analyzeFile(file) {
  const ff = getToolCapabilities().ffmpeg?.path;
  if (!ff) return null;
  const r = spawnSync(ff, ['-hide_banner', '-loglevel', 'error', '-t', '12', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout?.length) return null;
  const pcm = r.stdout, n = pcm.length >> 1, win = 80;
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

function builtinCatalog() {
  return soundLibrary.SOUND_CATALOG.filter(s => !s.variableDuration && s.category !== 'music').map(s => ({
    id: `builtin:${s.id}`, source: 'builtin', soundId: s.id, name: s.id, category: s.category === 'ui' ? 'ui' : s.category,
    durationMs: Math.round(s.duration * 1000), hitMs: Math.round((soundLibrary.peakTime(s.id) || 0) * 1000), intensity: clamp(s.intensity / 4, 0, 1),
    styles: [], context: s.use, loudDb: null, rights: { license: 'Original (sintetizado localmente)', redistribution: true }
  }));
}

function projectCatalog(pid, media) {
  return media.filter(m => m.audio && !m.video && !m.isImage && Number(m.duration) > 0 && Number(m.duration) <= 6 && !/^lib-|^sfxlib_/.test(m.name)).map(m => {
    const file = mediaService.resolveMediaFile(pid, m.name);
    const a = analyzeFile(file) || {};
    return { id: `project:${m.name}`, source: 'project', mediaName: m.name, name: m.name, category: categoryOf(m.name) || 'other', durationMs: Math.round(m.duration * 1000), hitMs: a.hitMs ?? 0, intensity: 0.5, styles: [], context: 'Importado pelo usuário', loudDb: a.rmsDb ?? null, rights: { license: 'Fornecido pelo usuário', redistribution: null } };
  });
}

/* ------------------------------------------------------------------ eventos */

function wordsOf(timeline) {
  try { return require('./review-evidence').reviewEvidence.editedWords(timeline); } catch { return []; }
}

/** Eventos visuais da timeline: efeitos de profundidade (fx.events) + entradas de títulos, gráficos, composições e transições. */
function collectEvents(timeline) {
  const out = [];
  const seen = new Set();
  const push = e => { const k = `${e.kind}@${Math.round(e.t * 20)}@${e.clipId}`; if (!seen.has(k)) { seen.add(k); out.push(e); } };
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
    // cenas narrativas declaram os próprios momentos (entrada, estados-chave, conclusão): o som segue a história da cena
    if (Array.isArray(c.scene?.events) && c.scene.events.length) { for (const e of c.scene.events) if (e.t <= c.duration) push({ t: r3(c.start + e.t), kind: e.kind, strength: e.strength ?? 0.4, clipId: c.id, label: e.label || c.label, source: 'scene' }); }
    else if (c.type === 'composition' || c.compositionId) push({ t: r3(c.start + 0.05), kind: 'reveal', strength: 0.55, clipId: c.id, label: c.label, source: 'composition' });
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
    if (!confirmRights) fail('RIGHTS_CONFIRMATION_REQUIRED', 'Confirme (confirmRights=true) que você tem licença para usar estes sons nas suas produções. Os arquivos não serão redistribuídos pelo Creative Studio.');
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

  async catalog(pid, { sources } = {}) {
    const want = new Set(sources || ['builtin', 'project', 'local']);
    const items = [];
    if (want.has('builtin')) items.push(...builtinCatalog());
    if (want.has('local')) for (const l of readLibraries()) if (fs.existsSync(l.dir)) items.push(...indexLibrary(l));
    if (want.has('project') && pid) items.push(...projectCatalog(pid, await mediaService.listMedia(pid)));
    return items.filter(i => i.category !== 'ambience');
  }

  events(pid) {
    const timeline = timelineEngine.getTimeline(pid);
    return collectEvents(timeline);
  }

  mode(pid, override) {
    if (override && MODE_BUDGET[override]) return override;
    try { const sb = require('./direction-storyboard').directionStoryboard.load(pid); if (sb?.mode && MODE_BUDGET[sb.mode]) return sb.mode; } catch {}
    return 'dynamic';
  }

  /**
   * Planeja (dryRun) ou aplica o sound design automático.
   * opts: mode, style, sources, replace (padrão true: troca só os efeitos automáticos anteriores),
   *       maxPerMinute, minSpacing, volumeDb (ajuste global), events (lista explícita opcional).
   */
  async design(pid, opts = {}, ctx = {}) {
    const timeline = timelineEngine.getTimeline(pid);
    const mode = this.mode(pid, opts.mode);
    const budget = MODE_BUDGET[mode];
    const style = String(opts.style || '').toLowerCase() || null;
    const perMinute = clamp(Number(opts.maxPerMinute) || budget.perMinute, 0.5, 40);
    const minSpacing = clamp(Number(opts.minSpacing) || 0.35, 0.1, 3);
    const catalog = await this.catalog(pid, { sources: opts.sources });
    const events = Array.isArray(opts.events) && opts.events.length ? opts.events.map(e => ({ ...e, t: Number(e.t), strength: Number(e.strength ?? 0.5), source: 'explicit' })) : collectEvents(timeline);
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
    const voiceLufs = require('./audio-balance').voiceReference(pid, timeline)?.lufs ?? -18;
    const usage = new Map();
    for (const c of kept) usage.set(c.mediaName, (usage.get(c.mediaName) || 0) + 1);
    const placed = [], skipped = [];
    const scored = events.map(e => ({ e, prio: clamp((EVENT_MAP[e.kind]?.weight ?? 0.3) * (0.5 + clamp(e.strength, 0, 1)), 0, 2) })).sort((a, b) => b.prio - a.prio || a.e.t - b.e.t);
    const total = Math.max(1, timeline.duration);
    // vídeos curtos são avaliados como se tivessem 30 s (senão um vídeo de 10 s só comportaria 1 som)
    const maxCount = Math.max(1, Math.floor((perMinute * Math.max(total, 30)) / 60 + 0.5));
    const hits = kept.map(c => hitOf(c));
    let lastFile = null;
    for (const { e, prio } of scored) {
      const map = EVENT_MAP[e.kind];
      const why = reason => skipped.push({ t: e.t, kind: e.kind, clipId: e.clipId, reason });
      if (!map || !map.cats.length) { why('EVENT_NOT_SCORED'); continue; }
      if (prio < budget.minPriority) { why('BELOW_MODE_PRIORITY'); continue; }
      if (kept.some(c => Math.abs(hitOf(c) - e.t) < 0.15 && !c.sfx?.auto)) { why('MANUAL_SOUND_PRESENT'); continue; }
      if (placed.length + kept.length >= maxCount) { why('BUDGET_PER_MINUTE'); continue; }
      const sameGroup = placed.filter(p => p.group && p.group === e.group);
      const spacing = sameGroup.length ? 0.16 : minSpacing;
      if (hits.some(h => Math.abs(h - e.t) < spacing)) { why('TOO_CLOSE_TO_OTHER_SOUND'); continue; }
      const windowCount = placed.filter(p => Math.abs(p.hitAt - e.t) <= 30).length + kept.filter(c => Math.abs(hitOf(c) - e.t) <= 30).length;
      if (windowCount >= Math.ceil(perMinute / 2) + 1) { why('LOCAL_DENSITY'); continue; }
      const inSpeech = speaking(e.t);
      if (inSpeech && prio < 0.4) { why('SPEECH_PRIORITY'); continue; }
      // candidatos: categoria aceita, estilo compatível, intensidade próxima, impacto não depois do fim do evento
      const cand = [];
      for (const [ci, cat] of map.cats.entries()) {
        for (const s of catalog) {
          if (s.category !== cat) continue;
          if (style && s.styles.length && !s.styles.includes(style)) continue;
          if (!Number.isFinite(s.hitMs) || !Number.isFinite(s.durationMs)) continue;
          if (e.t - s.hitMs / 1000 < -0.05 && s.hitMs > 400) continue;
          const intensityFit = 1 - Math.abs(s.intensity - clamp(e.strength, 0.2, 1));
          const variety = 1 / (1 + (usage.get(s.mediaName || s.id) || 0) * 0.8) - (s.id === lastFile ? 1 : 0);
          const sourceBonus = s.source === 'local' ? 0.15 : s.source === 'project' ? 0.2 : 0;
          cand.push({ s, score: (map.cats.length - ci) * 0.6 + intensityFit + variety + sourceBonus });
        }
      }
      if (!cand.length) { skipped.push({ t: e.t, kind: e.kind, clipId: e.clipId, reason: 'NO_SUITABLE_SOUND', wanted: map.cats }); continue; }
      cand.sort((a, b) => b.score - a.score || a.s.id.localeCompare(b.s.id));
      const s = cand[0].s;
      const hitOffset = s.hitMs / 1000;
      let start = e.t - hitOffset, inPoint = 0; const sliceIn = (s.sliceStartMs || 0) / 1000;
      if (start < 0) { inPoint = -start; start = 0; }
      const len = Math.max(0.05, s.durationMs / 1000 - inPoint);
      if (placed.filter(p => p.start < start + len && start < p.start + p.duration).length + kept.filter(c => c.start < start + len && start < c.start + c.duration).length >= 2) { why('OVERLAP_LIMIT'); continue; }
      // nível: alvo do papel do efeito relativo à voz (loudness momentânea medida, BS.1770);
      // eventos fracos ficam até 4 dB abaixo e efeitos sobre palavras 3 dB abaixo
      const analysis = s.analysis || (s.source === 'builtin' ? levels.measureFile(soundLibrary.materializeSound(s.soundId, {}).file) : s.source === 'project' ? levels.measureFile(mediaService.resolveMediaFile(pid, s.mediaName)) : null);
      const role = s.role || levels.roleOf({ category: s.category, name: s.name, analysis });
      const levelDb = -(1 - clamp(e.strength, 0, 1)) * 4 + (Number(opts.volumeDb) || 0);
      const gain = levels.effectGain({ analysis, role, voiceLufs, levelDb, inSpeech });
      const volume = gain ? gain.volume : 0.2;
      placed.push({ t: e.t, hitAt: e.t, kind: e.kind, group: e.group, eventClipId: e.clipId, soundId: s.id, source: s.source, category: s.category, role, levelDb: Math.round(levelDb * 10) / 10, start: r3(start), inPoint: r3(inPoint), duration: r3(len), hitOffset: r3(hitOffset), volume, inSpeech, rights: s.rights, _s: s });
      hits.push(e.t);
      usage.set(s.mediaName || s.id, (usage.get(s.mediaName || s.id) || 0) + 1);
      lastFile = s.id;
    }
    placed.sort((a, b) => a.start - b.start);
    const summary = { mode, style, events: events.length, placed: placed.length, skipped: skipped.length, perMinute: r3((placed.length + kept.length) / (total / 60)), budgetPerMinute: perMinute, replacedAuto: replace ? autoOld.length : 0, keptManual: manual.length };
    const unavailable = skipped.filter(x => x.reason === 'NO_SUITABLE_SOUND');
    const pub = p => { const { _s, ...rest } = p; return rest; };
    if (opts.dryRun) return { ok: true, dryRun: true, summary, placements: placed.map(pub), skipped, unavailable: unavailable.length ? unavailable : undefined };

    // materializa e aplica numa transação
    const media = await mediaService.listMedia(pid);
    const ops = [];
    if (replace && autoOld.length) ops.push({ type: 'deleteClips', clipIds: autoOld.map(c => c.id) });
    const busy = {};
    for (const c of kept) (busy[c.trackId] ||= []).push([c.start, c.start + c.duration]);
    const trackIds = new Set(timeline.tracks.map(t => t.id));
    const provenance = this.loadProvenance(pid);
    for (const [i, p] of placed.entries()) {
      const s = p._s;
      let mediaName;
      if (s.source === 'builtin') {
        const mat = soundLibrary.materializeSound(s.soundId, {});
        mediaName = soundLibrary.projectMediaName(s.soundId);
        if (!media.some(m => m.name === mediaName)) { await mediaService.importLocalMedia(pid, mat.file, { targetName: mediaName }); media.push({ name: mediaName }); }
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
      ops.push({ type: 'addMedia', clipId, mediaName, trackId, start: p.start, duration: p.duration, inPoint: r3(p.inPoint + ((s.sliceStartMs || 0) / 1000)), audio: { volume: p.volume }, label: `SFX · ${p.kind} · ${s.name}`.slice(0, 100), pass: 'audio', sfx: { auto: true, group: p.group || null, event: p.kind, eventClipId: p.eventClipId, hitAt: p.hitAt, hitOffset: p.hitOffset, soundId: s.id, source: s.source, role: p.role, levelDb: p.levelDb } });
      p.clipId = clipId; p.mediaName = mediaName; p.trackId = trackId;
    }
    this.saveProvenance(pid, provenance);
    if (!ops.length) return { ok: true, summary, placements: [], skipped, unavailable: unavailable.length ? unavailable : undefined };
    const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: opts.expectedRevision, client: ctx.clientName || 'web-ui', transport: ctx.transport, tool: 'sound_design', summary: `Sound design: ${placed.length} efeito(s) (${mode})` });
    return { ok: true, summary, placements: placed.map(pub), skipped, unavailable: unavailable.length ? unavailable : undefined, revision: res.revision };
  }

  provenanceFile(pid) { return path.join(storage.projectPaths(pid).analysis, 'sound-provenance.json'); }
  loadProvenance(pid) { try { return JSON.parse(fs.readFileSync(this.provenanceFile(pid), 'utf8')); } catch { return {}; } }
  saveProvenance(pid, data) { atomicWriteJsonSync(this.provenanceFile(pid), data); }

  /** Evidência de sincronia: distância entre o impacto de cada SFX automático e o evento que o motivou. */
  syncReport(pid) {
    const timeline = timelineEngine.getTimeline(pid);
    const events = collectEvents(timeline);
    const out = [];
    for (const c of timeline.clips.filter(x => x.sfx?.hitAt !== undefined && !x.disabled)) {
      const hit = c.start - (c.inPoint || 0) + (c.sfx.hitOffset || 0);
      const ev = events.filter(e => e.clipId === c.sfx.eventClipId && e.kind === c.sfx.event).sort((a, b) => Math.abs(a.t - hit) - Math.abs(b.t - hit))[0];
      out.push({ clipId: c.id, hit: r3(hit), event: ev ? { t: ev.t, kind: ev.kind } : null, offset: ev ? r3(hit - ev.t) : null });
    }
    return out;
  }
}

const soundDesignService = new SoundDesignService();
module.exports = { soundDesignService, collectEvents, EVENT_MAP, MODE_BUDGET, categoryOf, analyzeFile };
