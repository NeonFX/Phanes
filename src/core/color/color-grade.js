'use strict';
/**
 * Cor: LUTs .cube e "igualar cor".
 *
 * Biblioteca do usuário (pasta luts/ do workspace) + cópia em cada projeto que usa a LUT (pasta luts/ do projeto, que
 * vai junto na duplicação e no pacote do projeto). O clipe guarda color.lut { name, intensity }. A mesma tabela entra
 * no preview (textura 3D no WebGL, web/editor/js/lut-gl.js) e na exportação (lut3d interp=trilinear no decodificador do
 * FFmpeg, com a intensidade assada num .cube derivado), então o que se vê é o que sai.
 *
 * Igualar cor (match): mede os quadros do plano e da referência (percentis de luminância, média e desvio da cor no
 * Lab, lança de luz nos neutros) e grava uma LUT que leva um ao outro. A medida é evidência para o agente decidir; o
 * resultado traz a distância de look antes e depois.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { storage, STORAGE_ROOT, atomicWriteFileSync } = require('../storage');
const LUT = require('../../engine/color-lut');
const compositor = require('../../engine/compositor');

const NAME_RE = /^[\w .()+-]{1,80}\.cube$/i;
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const r3 = v => Math.round(v * 1000) / 1000;

let startersChecked = false;
const libraryDir = () => {
  const d = path.join(STORAGE_ROOT, 'luts');
  fs.mkdirSync(d, { recursive: true });
  if (!startersChecked) { startersChecked = true; require('./starter-looks').ensureStarterLooks(d); }
  return d;
};
const projectDir = pid => path.join(storage.projectPaths(pid).base, 'luts');
const ensureDir = d => { fs.mkdirSync(d, { recursive: true }); return d; };

function cleanName(raw) {
  let n = path.basename(String(raw || '').trim()).replace(/[^\w .()+-]/g, '_').replace(/^\.+/, '').slice(0, 75);
  if (!/\.cube$/i.test(n)) n = `${n.replace(/\.[^.]*$/, '') || 'lut'}.cube`;
  if (!NAME_RE.test(n)) fail('INVALID_ARGUMENTS', `Nome de LUT inválido: "${raw}"`);
  return n;
}
function checkName(name) {
  if (!NAME_RE.test(String(name || '')) || String(name).startsWith('.')) fail('INVALID_ARGUMENTS', `Nome de LUT inválido: "${name}"`);
  return String(name);
}
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

/* ---------- leitura com cache ---------- */

const parsed = new Map(); // arquivo → { mtime, size, lut }
function readFile(file) {
  const st = fs.statSync(file);
  const hit = parsed.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.lut;
  const lut = LUT.parseCube(fs.readFileSync(file, 'utf8'));
  if (parsed.size > 64) parsed.clear();
  parsed.set(file, { mtime: st.mtimeMs, size: st.size, lut });
  return lut;
}

/** Arquivo da LUT para o projeto: a cópia do projeto; senão a da biblioteca (copiada para o projeto). */
function resolve(pid, name, { copy = true } = {}) {
  checkName(name);
  const own = path.join(projectDir(pid), name);
  if (fs.existsSync(own)) return own;
  const lib = path.join(libraryDir(), name);
  if (!fs.existsSync(lib)) fail('LUT_NOT_FOUND', `LUT "${name}" não está no projeto nem na biblioteca (color_grade action=luts).`, 404);
  if (!copy) return lib;
  ensureDir(projectDir(pid));
  fs.copyFileSync(lib, own);
  return own;
}

function read(pid, name) { return readFile(resolve(pid, name)); }

/**
 * .cube que o FFmpeg lê (lut3d), com a intensidade assada. Fica em luts/.baked do projeto com nome de hash
 * (conteúdo + intensidade) e é lido com o diretório como cwd: nenhum caminho do usuário entra no filtro.
 */
function bakedFile(pid, ref) {
  const name = checkName(ref?.name), k = Math.max(0, Math.min(1, Number(ref?.intensity ?? 1)));
  const src = resolve(pid, name);
  const st = fs.statSync(src);
  const key = sha(`${name}|${st.size}|${st.mtimeMs}|${k.toFixed(3)}`).slice(0, 20);
  const dir = ensureDir(path.join(projectDir(pid), '.baked'));
  const file = `${key}.cube`;
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) atomicWriteFileSync(full, LUT.serializeCube(LUT.bake(readFile(src), k), `${name} @ ${k}`));
  return { dir, file, full };
}

/* ---------- biblioteca e projeto ---------- */

function describe(file, scope) {
  try {
    const lut = readFile(file);
    return { name: path.basename(file), title: lut.title || null, size: lut.size, scope, bytes: fs.statSync(file).size };
  } catch (err) {
    return { name: path.basename(file), scope, error: String(err.message).slice(0, 160) };
  }
}
const cubes = dir => { try { return fs.readdirSync(dir).filter(f => NAME_RE.test(f) && !f.startsWith('.')).sort((a, b) => a.localeCompare(b)); } catch { return []; } };

function list(pid = null) {
  const out = new Map();
  for (const f of cubes(libraryDir())) out.set(f, { ...describe(path.join(libraryDir(), f), 'library'), inLibrary: true, inProject: false });
  if (pid) {
    for (const f of cubes(projectDir(pid))) {
      const d = describe(path.join(projectDir(pid), f), 'project');
      out.set(f, { ...(out.get(f) || {}), ...d, inLibrary: out.has(f), inProject: true, scope: out.has(f) ? 'both' : 'project' });
    }
    const { timelineEngine } = require('../timeline/timeline-engine');
    const tl = timelineEngine.getTimeline(pid);
    for (const c of tl.clips || []) {
      const n = c.color?.lut?.name;
      if (n && out.has(n)) (out.get(n).usedBy ||= []).push({ clipId: c.id, intensity: c.color.lut.intensity });
    }
  }
  return [...out.values()];
}

/** Importa um .cube (arquivo local ou texto) para a biblioteca e, com projectId, para o projeto. */
function importLut({ projectId = null, file = null, text = null, name = null, library = true } = {}) {
  let body;
  if (text !== null && text !== undefined) body = String(text);
  else if (file) {
    const abs = path.resolve(String(file));
    if (!/\.cube$/i.test(abs)) fail('INVALID_ARGUMENTS', 'Só arquivos .cube.');
    if (!fs.existsSync(abs)) fail('NOT_FOUND', `Arquivo não encontrado: ${abs}`, 404);
    if (fs.statSync(abs).size > 12 * 1024 * 1024) fail('INVALID_ARGUMENTS', 'Arquivo .cube grande demais (máx. 12 MB).');
    body = fs.readFileSync(abs, 'utf8');
    if (!name) name = path.basename(abs);
  } else fail('INVALID_ARGUMENTS', 'Informe file (caminho do .cube) ou text (conteúdo).');
  let lut;
  try { lut = LUT.parseCube(body); } catch (err) { fail('INVALID_LUT', `.cube inválido: ${err.message}`); }
  let finalName = cleanName(name || lut.title || 'lut');
  const targets = [library ? libraryDir() : null, projectId ? ensureDir(projectDir(projectId)) : null].filter(Boolean);
  if (!targets.length) fail('INVALID_ARGUMENTS', 'Sem destino: informe projectId ou library=true.');
  // mesmo nome com conteúdo diferente: ganha sufixo em vez de sobrescrever a LUT de alguém
  const hash = sha(body);
  for (let i = 2; i < 100; i++) {
    const clash = targets.some(d => { const f = path.join(d, finalName); return fs.existsSync(f) && sha(fs.readFileSync(f, 'utf8')) !== hash; });
    if (!clash) break;
    finalName = finalName.replace(/( \(\d+\))?\.cube$/i, ` (${i}).cube`);
  }
  for (const d of targets) { const f = path.join(d, finalName); if (!fs.existsSync(f)) atomicWriteFileSync(f, body); }
  return { name: finalName, title: lut.title || null, size: lut.size, library: Boolean(library), project: Boolean(projectId) };
}

function removeLut({ projectId = null, name, library = false }) {
  checkName(name);
  const removed = [];
  if (projectId) {
    const { timelineEngine } = require('../timeline/timeline-engine');
    const used = (timelineEngine.getTimeline(projectId).clips || []).filter(c => c.color?.lut?.name === name).map(c => c.id);
    if (used.length) fail('LUT_IN_USE', `LUT em uso nos clipes ${used.join(', ')}; tire dos clipes antes (action=remove).`, 409);
    const f = path.join(projectDir(projectId), name);
    if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); removed.push('project'); }
  }
  if (library) { const f = path.join(libraryDir(), name); if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); removed.push('library'); } }
  return { name, removed };
}

/* ---------- medida ---------- */

function ffmpegPath() { return require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path; }
function run(args, maxBuffer = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { windowsHide: true });
    const chunks = []; let size = 0, err = '';
    p.stdout.on('data', d => { size += d.length; if (size <= maxBuffer) chunks.push(d); });
    p.stderr.on('data', d => { err = (err + d).slice(-600); });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`FFmpeg: ${err.trim().split('\n').pop() || code}`))));
  });
}
const W = 192, H = 108;
const FRAME = W * H * 3;
async function grab(file, sourceTime) {
  const buf = await run(['-hide_banner', '-loglevel', 'error', ...(IMAGE_RE.test(file) ? [] : ['-ss', Math.max(0, sourceTime).toFixed(3)]), '-i', file, '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
  if (buf.length < FRAME) throw new Error('Quadro não decodificado');
  return buf.subarray(0, FRAME);
}

/**
 * Vários instantes de uma mídia num processo só (cada FFmpeg custa ~1 s para abrir): uma entrada com busca rápida por
 * instante, um quadro de cada, concatenados. Se o lote falhar (busca além do fim, codec teimoso), um por um.
 * Cache curto por arquivo+mtime+instantes: igualar cor mede a mesma mídia várias vezes seguidas.
 */
const frameCache = new Map();
async function grabMany(file, times) {
  if (IMAGE_RE.test(file)) times = [0];
  let mtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch { /* resolve falha adiante */ }
  const key = `${file}|${mtime}|${times.map(t => t.toFixed(3)).join(',')}`;
  if (frameCache.has(key)) { const v = frameCache.get(key); frameCache.delete(key); frameCache.set(key, v); return v; }
  let frames = [];
  if (times.length > 1) {
    try {
      const inputs = times.flatMap(t => ['-ss', Math.max(0, t).toFixed(3), '-i', file]);
      const graph = times.map((_, i) => `[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${W}:${H}:flags=area,setsar=1,format=rgb24[v${i}]`).join(';')
        + `;${times.map((_, i) => `[v${i}]`).join('')}concat=n=${times.length}:v=1:a=0[out]`;
      const buf = await run(['-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', graph, '-map', '[out]', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1']); // passthrough: quadros de 1 só têm o mesmo instante e o vsync descartaria
      for (let o = 0; o + FRAME <= buf.length && frames.length < times.length; o += FRAME) frames.push(buf.subarray(o, o + FRAME));
    } catch { frames = []; }
  }
  if (frames.length < times.length) {
    frames = [];
    for (const t of times) { try { frames.push(await grab(file, t)); } catch { /* quadro ilegível: os outros bastam */ } }
  }
  frameCache.set(key, frames);
  while (frameCache.size > 12) frameCache.delete(frameCache.keys().next().value);
  return frames;
}

function applyLutRGB(rgb, lut) {
  const out = Buffer.from(rgb), tmp = [0, 0, 0];
  for (let i = 0; i < out.length; i += 3) {
    LUT.sample(lut, out[i] / 255, out[i + 1] / 255, out[i + 2] / 255, tmp);
    out[i] = Math.round(Math.max(0, Math.min(1, tmp[0])) * 255); out[i + 1] = Math.round(Math.max(0, Math.min(1, tmp[1])) * 255); out[i + 2] = Math.round(Math.max(0, Math.min(1, tmp[2])) * 255);
  }
  return out;
}

/** Instantes (locais) medidos de um clipe: um, ou 5 espalhados no miolo. */
function sampleTimes(clip, at) {
  if (at !== null && at !== undefined && at !== '' && Number.isFinite(+at)) return [Math.max(0, Math.min(clip.duration - 1e-3, +at - clip.start))];
  const d = clip.duration;
  return d < 0.5 ? [d / 2] : [0.15, 0.32, 0.5, 0.68, 0.85].map(f => f * d);
}

/**
 * Estatística de cor de um clipe da timeline (ou de uma mídia num instante). withLut aplica a LUT atual do clipe
 * (o look que o espectador vê); sem ela, a mídia crua (o que uma LUT nova recebe).
 */
async function measure(pid, { clipId = null, mediaName = null, at = null, time = null, withLut = true, lut = null } = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { mediaService } = require('../media/media-service');
  let file, times;
  let current = null;
  if (clipId) {
    const tl = timelineEngine.getTimeline(pid);
    const clip = (tl.clips || []).find(c => c.id === clipId);
    if (!clip) fail('NOT_FOUND', `Clipe não encontrado: ${clipId}`, 404);
    if (!clip.mediaName || clip.type === 'text' || clip.type === 'caption' || clip.type === 'graphic') fail('INVALID_ARGUMENTS', `O clipe ${clipId} não tem imagem de mídia para medir.`);
    file = mediaService.resolveMediaFile(pid, clip.mediaName);
    times = sampleTimes(clip, at).map(lt => compositor.sourceTime(clip, lt));
    if (withLut && clip.color?.lut?.name) current = LUT.bake(read(pid, clip.color.lut.name), clip.color.lut.intensity ?? 1);
  } else if (mediaName) {
    file = mediaService.resolveMediaFile(pid, mediaName);
    times = [Math.max(0, Number(time) || 0)];
  } else fail('INVALID_ARGUMENTS', 'Informe clipId (e at opcional) ou mediaName (e time).');
  const use = lut || current;
  const frames = await grabMany(file, times);
  if (!frames.length) fail('DECODE_FAILED', 'Nenhum quadro pôde ser lido para medir a cor.', 422);
  return LUT.mergeStats(frames.map(rgb => LUT.stats(use ? applyLutRGB(rgb, use) : rgb, 3)));
}

/** Leitura curta da estatística para o agente decidir (sem números crus demais). */
function reading(s) {
  const out = [];
  const shadows = s.L[1], highlights = s.L[7], mid = s.L[4];
  if (highlights < 75) out.push('altas baixas: quadro sem branco (subexposto ou chapado)');
  if (shadows > 18) out.push('pretos levantados: sem preto de verdade (lavado ou log)');
  if (highlights - shadows < 55) out.push('pouco contraste entre sombras e altas');
  if (mid < 35) out.push('meio-tom escuro'); else if (mid > 70) out.push('meio-tom claro');
  if (s.neutralCast && Math.hypot(s.neutralCast.a, s.neutralCast.b) > 4) out.push(`neutros com lança ${s.neutralCast.b > 0 ? 'quente/amarela' : 'fria/azul'}${Math.abs(s.neutralCast.a) > 3 ? (s.neutralCast.a > 0 ? ' e magenta' : ' e verde') : ''}`);
  if (s.chroma < 8) out.push('quase sem saturação'); else if (s.chroma > 40) out.push('saturação alta');
  return out;
}

/**
 * Igualar cor: LUT que leva os clipes alvo ao look da referência. Mede cada alvo cru (a LUT nova substitui a antiga) e
 * a referência como aparece (com a LUT dela). Grava "match-<ref>.cube" no projeto e, com apply, aplica nos alvos.
 */
async function match(pid, { clipIds, reference = {}, strength = 1, name = null, apply = true, expectedRevision = null } = {}) {
  const ids = (Array.isArray(clipIds) ? clipIds : [clipIds]).filter(Boolean).map(String);
  if (!ids.length) fail('INVALID_ARGUMENTS', 'Informe clipIds (os planos que vão ganhar a cor da referência).');
  const k = Math.max(0, Math.min(1, Number(strength ?? 1)));
  const ref = await measure(pid, { clipId: reference.clipId || null, mediaName: reference.mediaName || null, at: reference.at, time: reference.time, withLut: true });
  // planos da mesma mídia dividem a medida: um só LUT por fonte deixa a gravação inteira coerente
  const { timelineEngine } = require('../timeline/timeline-engine');
  const tl = timelineEngine.getTimeline(pid);
  const groups = new Map();
  for (const id of ids) {
    const c = (tl.clips || []).find(x => x.id === id);
    if (!c) fail('NOT_FOUND', `Clipe não encontrado: ${id}`, 404);
    if (!c.mediaName) fail('INVALID_ARGUMENTS', `O clipe ${id} não tem mídia.`);
    if (!groups.has(c.mediaName)) groups.set(c.mediaName, []);
    groups.get(c.mediaName).push(c);
  }
  const refTag = String(reference.clipId || reference.mediaName || 'ref').replace(/[^\w-]/g, '').slice(0, 24) || 'ref';
  const results = [], ops = [];
  let n = 0;
  for (const [mediaName, clips] of groups) {
    const src = LUT.mergeStats(await Promise.all(clips.map(c => measure(pid, { clipId: c.id, withLut: false }))));
    const lut = LUT.matchLut(src, ref, { strength: 1 });
    const base = name ? cleanName(groups.size > 1 ? `${String(name).replace(/\.cube$/i, '')}-${++n}` : name) : cleanName(`match-${refTag}-${mediaName.replace(/\.[^.]+$/, '').slice(0, 30)}`);
    ensureDir(projectDir(pid));
    atomicWriteFileSync(path.join(projectDir(pid), base), LUT.serializeCube(lut, `Igualar cor → ${refTag}`));
    const after = await measure(pid, { clipId: clips[0].id, withLut: false, lut: LUT.bake(lut, k) });
    results.push({ mediaName, clipIds: clips.map(c => c.id), lut: base, intensity: r3(k), before: LUT.lookDistance(src, ref), after: LUT.lookDistance(after, ref), source: src, adjustedSliders: clips.filter(c => ['brightness', 'contrast', 'saturation', 'temperature', 'exposure'].some(f => Number(c.color?.[f]) !== 0 && c.color?.[f] !== undefined)).map(c => c.id) });
    for (const c of clips) ops.push({ type: 'setClip', clipId: c.id, props: { color: { lut: { name: base, intensity: r3(k) } } } });
  }
  let revision = null;
  if (apply) {
    const res = timelineEngine.applyOperations(pid, ops, { client: 'color_grade', expectedRevision: expectedRevision || undefined, summary: `Igualar cor (${ids.length} clipe(s)) à referência` });
    revision = res?.revision || res?.timeline?.revision || null;
  }
  return { reference: ref, referenceReading: reading(ref), results, applied: Boolean(apply), revision, note: 'A LUT entra na mídia antes dos ajustes de brilho, contraste e saturação do clipe; adjustedSliders lista os clipes com ajustes que continuam valendo por cima.' };
}

/** FFmpeg: trecho do -vf (depois do scale) e cwd para ler a LUT assada. */
function decodeFilter(pid, clip) {
  const ref = clip?.color?.lut;
  if (!ref?.name) return null;
  try { const b = bakedFile(pid, ref); return { filter: `lut3d=file=${b.file}:interp=trilinear`, cwd: b.dir, full: b.full }; } catch { return null; }
}

module.exports = { _grab: grab, _grabMany: grabMany, list, importLut, removeLut, read, resolve, bakedFile, decodeFilter, measure, match, reading, libraryDir, projectDir, NAME_RE };
