'use strict';

/**
 * Eventos sonoros de uma composição (tempo LOCAL da composição, em segundos).
 *
 * Duas origens:
 *   declarados — o agente marca os beats da cena (creative_composition action=events ou soundEvents
 *                no create). Ficam no spec, FORA do hash: mudar o som não exige novo render.
 *   medidos    — onsets de movimento do render final aprovado, quadro a quadro (96×54, cinza, grade 6×3):
 *                pico curto em área pequena = "card-in" (pop), em área grande = "land" (impacto);
 *                movimento sustentado = "pass" (whoosh) ou "reveal" quando sai de quietude; troca de quase
 *                toda a tela = "swap" (corte interno); movimento grande que para de repente = "land".
 * O cache usa o tamanho+mtime do arquivo renderizado; nada é inventado quando não há render.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { getToolCapabilities } = require('../../integrations/tool-locator');

const W = 96, H = 54, FPS = 30, GX = 6, GY = 3;
const KINDS = ['title-reveal', 'freeze', 'card-in', 'land', 'slide', 'ui-confirm', 'pass', 'transition', 'counter-end', 'reveal', 'exit', 'build', 'hit', 'type', 'swap', 'punch-in'];
/** Sinônimos aceitos ao declarar (vocabulário de motion designer → tipo de evento). */
const ALIASES = { impact: 'hit', boom: 'hit', thud: 'land', settle: 'land', whoosh: 'pass', swish: 'pass', move: 'pass', pop: 'card-in', appear: 'reveal', enter: 'reveal', riser: 'build', rise: 'build', tension: 'build', click: 'ui-confirm', tick: 'type', typing: 'type', cut: 'swap', wipe: 'transition', counter: 'counter-end', title: 'title-reveal', out: 'exit' };
const VERSION = 4;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Normaliza e valida eventos declarados (t local, kind, strength 0–1, label curto). */
function normalizeDeclared(list, duration = Infinity) {
  if (list == null) return [];
  if (!Array.isArray(list)) fail('INVALID_EVENTS', 'events deve ser uma lista de { t, kind, strength?, label? }');
  if (list.length > 200) fail('INVALID_EVENTS', 'No máximo 200 eventos por composição');
  const out = [];
  for (const [i, e] of list.entries()) {
    const t = Number(e?.t ?? e?.time);
    if (!Number.isFinite(t) || t < 0 || t > duration + 0.05) fail('INVALID_EVENTS', `events[${i}].t fora da composição (0–${duration} s)`);
    const raw = String(e.kind || 'reveal').toLowerCase();
    const kind = KINDS.includes(raw) ? raw : ALIASES[raw];
    if (!kind) fail('INVALID_EVENTS', `events[${i}].kind desconhecido: "${raw}". Use: ${KINDS.join(', ')} (ou impact, whoosh, pop, riser, click, cut…)`);
    out.push({ t: r3(t), kind, strength: r3(clamp(Number(e.strength ?? 0.5), 0, 1)), ...(e.label ? { label: String(e.label).slice(0, 60) } : {}) });
  }
  return out.sort((a, b) => a.t - b.t);
}

function ffmpeg() { return getToolCapabilities().ffmpeg?.path || null; }

/** Curva de movimento global e por região (grade 6×3): diferença média entre quadros consecutivos. */
const curveArgs = file => ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', `fps=${FPS},scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'];
const MAX_CURVE = 512 * 1024 * 1024;
function motionCurve(file) {
  const ff = ffmpeg();
  if (!ff || !fs.existsSync(file)) return null;
  const r = spawnSync(ff, curveArgs(file), { windowsHide: true, maxBuffer: MAX_CURVE });
  if (r.status !== 0 || !r.stdout?.length) return null;
  return curveFrom(r.stdout);
}
/** O mesmo, com o FFmpeg fora da thread principal (o render inteiro é decodificado: segundos de servidor parado). */
async function motionCurveAsync(file) {
  const ff = ffmpeg();
  if (!ff || !fs.existsSync(file)) return null;
  const r = await require('../lib/off-thread-spawn').runTool(ff, curveArgs(file));
  if (r.status !== 0 || !r.stdout.length || r.stdout.length > MAX_CURVE) return null;
  return curveFrom(r.stdout);
}
function curveFrom(buf) {
  const r = { stdout: buf };
  const px = W * H, n = Math.floor(r.stdout.length / px), cw = W / GX, chh = H / GY, cells = GX * GY;
  const D = new Float32Array(n), C = new Float32Array(n), Dc = Array.from({ length: cells }, () => new Float32Array(n));
  const acc = new Float64Array(cells);
  for (let f = 1; f < n; f++) {
    let s = 0, changed = 0; acc.fill(0);
    const a = (f - 1) * px, b = f * px;
    for (let y = 0; y < H; y++) {
      const row = Math.floor(y / chh) * GX;
      for (let x = 0; x < W; x++) { const i = y * W + x, d = Math.abs(r.stdout[b + i] - r.stdout[a + i]); s += d; if (d > 16) changed++; acc[row + Math.floor(x / cw)] += d; }
    }
    D[f] = s / px / 255; C[f] = changed / px;
    for (let c = 0; c < cells; c++) Dc[c][f] = acc[c] / (cw * chh) / 255;
  }
  return { D, C, Dc, n };
}

const pct = (arr, p) => { const s = Array.from(arr).filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };

/**
 * Beats a partir das curvas (determinístico para o mesmo arquivo). Um beat é um ONSET local: numa região da
 * tela, a mudança sobe a partir de quietude relativa (elemento entra, pousa, troca). Regiões que disparam juntas
 * (±0,1 s) formam um beat; área e intensidade dão a força; a largura do pico e a quietude anterior dão o tipo.
 */
function eventsFromCurve({ D, C, Dc, n }, duration) {
  if (n < 6) return [];
  const ons = [];
  for (const [c, s] of (Dc || [D]).entries()) {
    for (let i = 4; i < n - 1; i++) {
      const v = s[i];
      if (v < 0.02 || v < s[i - 1] || v < s[i + 1]) continue;
      let pre = Infinity; for (let k = Math.max(1, i - 10); k < i; k++) pre = Math.min(pre, s[k]); // quietude nos ~0,33 s anteriores
      if (v - pre < 0.6 * v) continue;
      let a = i, b = i;
      while (a > 1 && s[a - 1] >= v * 0.5) a--;
      while (b < n - 1 && s[b + 1] >= v * 0.5) b++;
      let quiet = 0; for (let k = Math.max(1, a - Math.round(FPS * 0.35)); k < a; k++) quiet = Math.max(quiet, s[k]);
      ons.push({ i, c, v, width: b - a + 1, fresh: quiet < v * 0.2 });
    }
  }
  ons.sort((x, y) => x.i - y.i || y.v - x.v);
  const groups = [];
  for (const o of ons) {
    const g = groups[groups.length - 1];
    if (g && o.i - g.first <= 3) { g.cells.add(o.c); if (o.v > g.top.v) g.top = o; } else groups.push({ first: o.i, top: o, cells: new Set([o.c]) });
  }
  const cellsTotal = (Dc || [D]).length;
  const ev = [];
  for (const g of groups) {
    const { i, v, width, fresh } = g.top;
    if (v < 0.035) continue;
    const area = g.cells.size / cellsTotal;
    const kind = C[i] > 0.45 && width <= 2 ? 'swap' : width <= 3 ? (area >= 0.25 ? 'land' : 'card-in') : fresh ? 'reveal' : 'pass';
    ev.push({ t: r3(i / FPS), kind, strength: r3(clamp(0.2 + 0.6 * Math.min(1, v / 0.2) + 0.2 * Math.min(1, g.cells.size / 4), 0.15, 1)) });
  }
  // movimento grande e sustentado que assenta de repente: batida no quadro em que para
  const p98 = Math.max(pct(D, 0.98), 1e-4);
  for (let i = 2; i < n - 2; i++) {
    if (D[i] < p98 * 0.35 || D[i] < D[i - 1] || D[i] < D[i + 1]) continue;
    let b = i; while (b < n - 1 && D[b + 1] >= D[i] * 0.5) b++;
    let a = i; while (a > 1 && D[a - 1] >= D[i] * 0.5) a--;
    if (b - a + 1 >= 5 && b < n - 2 && D[b + 1] < D[i] * 0.15) ev.push({ t: r3((b + 1) / FPS), kind: 'land', strength: r3(clamp(0.35 + 0.5 * D[i] / p98, 0.3, 0.9)) });
  }
  // une beats a menos de 0,1 s (fica o mais forte) e limita a 1,5 beat/s
  ev.sort((x, y) => x.t - y.t);
  const merged = [];
  for (const e of ev) { const last = merged[merged.length - 1]; if (last && e.t - last.t < 0.1) { if (e.strength > last.strength) merged[merged.length - 1] = e; } else merged.push(e); }
  const cap = Math.max(2, Math.round(duration * 1.5));
  const kept = merged.length > cap ? merged.slice().sort((x, y) => y.strength - x.strength).slice(0, cap).sort((x, y) => x.t - y.t) : merged;
  return kept.filter(e => e.t <= duration + 0.02);
}

/** Mede (com cache) os eventos de movimento de um arquivo renderizado. */
function cached(file, cacheFile) {
  let st; try { st = fs.statSync(file); } catch { return { missing: true }; }
  const key = `${VERSION}:${st.size}:${Math.round(st.mtimeMs)}`;
  if (cacheFile) { try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (c.key === key) return { key, events: c.events }; } catch {} }
  return { key };
}
function remember(file, cacheFile, key, curve, duration) {
  if (!curve) return null;
  const events = eventsFromCurve(curve, Number(duration) || curve.n / FPS);
  if (cacheFile) { try { atomicWriteJsonSync(cacheFile, { key, file: path.basename(file), measuredAt: new Date().toISOString(), events }); } catch {} }
  return events;
}
function measureFile(file, { duration, cacheFile } = {}) {
  const c = cached(file, cacheFile);
  if (c.missing) return null;
  if (c.events) return c.events;
  return remember(file, cacheFile, c.key, motionCurve(file), duration);
}
const inflight = new Map();
/** measureFile com o FFmpeg fora da thread; grava o mesmo cache. Pedidos iguais em andamento são o mesmo. */
function measureFileAsync(file, { duration, cacheFile } = {}) {
  const c = cached(file, cacheFile);
  if (c.missing) return Promise.resolve(null);
  if (c.events) return Promise.resolve(c.events);
  const id = `${file}|${c.key}|${cacheFile || ''}`;
  if (!inflight.has(id)) inflight.set(id, motionCurveAsync(file).then(curve => remember(file, cacheFile, c.key, curve, duration)).finally(() => inflight.delete(id)));
  return inflight.get(id);
}

/**
 * Eventos de uma composição: { declared, measured, source }. measured só existe com render aprovado.
 * Não lança se a composição sumiu (o clipe pode apontar para um spec removido).
 */
/** Mede o render aprovado da composição fora da thread principal, para compositionEvents (síncrono) achar o cache pronto. */
async function prefetch(pid, compositionId) {
  let spec = null;
  try { spec = require('./creative-engine').creativeEngine.get(pid, compositionId); } catch { return null; }
  if (!spec.renderedMediaName) return null;
  try {
    const file = require('../media/media-service').mediaService.resolveMediaFile(pid, spec.renderedMediaName);
    const { projectDir } = require('./creative-engine');
    return await measureFileAsync(file, { duration: spec.duration, cacheFile: path.join(projectDir(pid).compositions, compositionId, 'motion-events.json') });
  } catch { return null; }
}

function compositionEvents(pid, compositionId, { measure = true } = {}) {
  let spec = null;
  try { spec = require('./creative-engine').creativeEngine.get(pid, compositionId); } catch { return { declared: [], measured: [], source: 'none' }; }
  const declared = Array.isArray(spec.soundEvents) ? spec.soundEvents : [];
  let measured = [];
  if (measure && spec.renderedMediaName) {
    try {
      const file = require('../media/media-service').mediaService.resolveMediaFile(pid, spec.renderedMediaName);
      const { projectDir } = require('./creative-engine');
      measured = measureFile(file, { duration: spec.duration, cacheFile: path.join(projectDir(pid).compositions, compositionId, 'motion-events.json') }) || [];
    } catch { measured = []; }
  }
  return { declared, measured, source: declared.length ? 'declared' : measured.length ? 'measured' : 'none', duration: spec.duration };
}

module.exports = { normalizeDeclared, compositionEvents, prefetch, measureFile, measureFileAsync, eventsFromCurve, motionCurve, motionCurveAsync, KINDS, ALIASES };
