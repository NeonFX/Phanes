'use strict';

/**
 * Várias timelines (sequências) por projeto.
 *
 * Cada sequência é uma timeline completa: clipes, formato, revisões e versões próprias. A primeira ("main") mora
 * onde a timeline sempre morou (`timeline/`); as outras ficam em `timeline/sequences/<id>/`. O arquivo
 * `timeline/sequences.json` guarda a lista e qual está ativa. `storage.projectPaths` aponta `paths.timeline`,
 * `paths.revisions` e `paths.snapshots` para a sequência ativa, então tudo o que já existia (edição, desfazer,
 * exportação, MCP, versões) passa a valer para ela sem saber de sequências. Trocar de sequência só muda o
 * ponteiro: nenhum arquivo de timeline é movido.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, uid, safeId, atomicWriteJsonSync } = require('../storage');

const MAIN = 'main';
const MAIN_NAME = 'Principal';
const MAX = 40;

const rootOf = projectId => {
  const paths = storage.projectPaths(projectId);
  return paths.timelineRoot;
};
const indexFile = projectId => path.join(rootOf(projectId), 'sequences.json');
const dirOf = (projectId, id) => (id === MAIN ? rootOf(projectId) : path.join(rootOf(projectId), 'sequences', id));
const cleanName = (name, fallback) => String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || fallback;

function readIndex(projectId) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(indexFile(projectId), 'utf8')); } catch { /* projeto de uma timeline só */ }
  const list = [];
  const seen = new Set();
  for (const s of Array.isArray(raw?.list) ? raw.list : []) {
    const id = s?.id === MAIN ? MAIN : safeId(s?.id);
    if (!id || seen.has(id)) continue;
    if (id !== MAIN && !fs.existsSync(dirOf(projectId, id))) continue; // pasta sumiu: a sequência sai da lista
    seen.add(id);
    const item = { id, name: cleanName(s.name, id === MAIN ? MAIN_NAME : 'Sequência'), createdAt: s.createdAt || null };
    // composto aberto para edição: de qual sequência e de qual composto esta timeline é o conteúdo
    if (id !== MAIN && s.compound?.id && s.compound?.parent) item.compound = { id: String(s.compound.id), parent: String(s.compound.parent) };
    list.push(item);
  }
  if (!seen.has(MAIN)) list.unshift({ id: MAIN, name: MAIN_NAME, createdAt: null });
  const active = list.some(s => s.id === raw?.active) ? raw.active : MAIN;
  return { active, list };
}

function writeIndex(projectId, index) {
  atomicWriteJsonSync(indexFile(projectId), { version: 1, active: index.active, list: index.list }, { backup: true });
  storage.forgetActiveSequence?.();
}

/** Resumo de uma sequência lido do arquivo dela, sem torná-la ativa. */
function summaryOf(projectId, id) {
  try {
    const tl = JSON.parse(fs.readFileSync(path.join(dirOf(projectId, id), 'timeline.json'), 'utf8'));
    return {
      duration: Number(tl.duration) || 0,
      clipCount: Array.isArray(tl.clips) ? tl.clips.length : 0,
      aspectRatio: tl.settings?.aspectRatio || null,
      width: tl.settings?.width || null,
      height: tl.settings?.height || null,
      updatedAt: tl.updatedAt || null,
      revision: tl.revision || null
    };
  } catch {
    return { duration: 0, clipCount: 0, aspectRatio: null, width: null, height: null, updatedAt: null, revision: null };
  }
}

/**
 * A timeline de uma sequência sem torná-la ativa (para exportar os cortes de uma sequência que não está aberta).
 * Lida do arquivo, com a duração recalculada como na leitura normal.
 */
function read(projectId, id) {
  const { timelineEngine } = require('./timeline-engine');
  const index = readIndex(projectId);
  const target = id === MAIN ? MAIN : safeId(id);
  if (!index.list.some(s => s.id === target)) throw Object.assign(new Error(`Sequência não encontrada: ${id}`), { code: 'SEQUENCE_NOT_FOUND', statusCode: 404 });
  if (target === index.active) return timelineEngine.getTimeline(projectId);
  const tl = JSON.parse(fs.readFileSync(path.join(dirOf(projectId, target), 'timeline.json'), 'utf8'));
  if (!Array.isArray(tl.markers)) tl.markers = [];
  timelineEngine.recomputeDuration(tl);
  return tl;
}

function list(projectId) {
  const index = readIndex(projectId);
  return { active: index.active, sequences: index.list.map(s => ({ ...s, active: s.id === index.active, ...summaryOf(projectId, s.id) })) };
}

const activeId = projectId => readIndex(projectId).active;

/** Depois de mudar o ponteiro: caches por projeto esquecem a sequência anterior e o editor é avisado. */
function switched(projectId, index, reason) {
  const { timelineEngine } = require('./timeline-engine');
  timelineEngine._cache?.delete(safeId(projectId));
  try {
    const feed = require('../project/change-feed');
    feed.resetRevision(projectId);
    feed.publish(projectId, 'sequence', { active: index.active, reason });
  } catch { /* feed é opcional */ }
}

function activate(projectId, id) {
  const index = readIndex(projectId);
  const target = id === MAIN ? MAIN : safeId(id);
  if (!index.list.some(s => s.id === target)) throw new Error(`Sequência não encontrada: ${id}`);
  if (index.active !== target) {
    index.active = target;
    writeIndex(projectId, index);
    switched(projectId, index, 'activate');
  }
  return list(projectId);
}

function uniqueName(index, wanted) {
  const names = new Set(index.list.map(s => s.name.toLowerCase()));
  if (!names.has(wanted.toLowerCase())) return wanted;
  for (let n = 2; n < 500; n++) if (!names.has(`${wanted} ${n}`.toLowerCase())) return `${wanted} ${n}`;
  return wanted;
}

/**
 * Cria uma sequência. `from`: 'empty' (vazia, no formato pedido ou no da ativa) ou o id de uma sequência para
 * copiar (ou 'active'). A cópia começa na revisão 1, sem o histórico da origem. Fica ativa, a não ser com
 * `activate: false`.
 */
function create(projectId, opts = {}) {
  const { timelineEngine, resolveDimensions } = require('./timeline-engine');
  const index = readIndex(projectId);
  if (index.list.length >= MAX) throw new Error(`Um projeto guarda até ${MAX} sequências`);
  const from = opts.from === undefined || opts.from === null || opts.from === '' ? 'empty' : String(opts.from);
  const given = opts.timeline && Array.isArray(opts.timeline.clips) && Array.isArray(opts.timeline.tracks) ? opts.timeline : null;
  const sourceId = given || from === 'empty' ? null : from === 'active' ? index.active : from === MAIN ? MAIN : safeId(from);
  if (sourceId && !index.list.some(s => s.id === sourceId)) throw new Error(`Sequência de origem não encontrada: ${opts.from}`);

  // a origem (ou a ativa, para herdar o formato) é lida antes de mexer no ponteiro
  const previous = index.active;
  let seed;
  if (given) seed = given;
  else if (sourceId) {
    if (previous !== sourceId) { index.active = sourceId; writeIndex(projectId, index); timelineEngine._cache?.delete(safeId(projectId)); }
    seed = timelineEngine.getTimeline(projectId);
  } else {
    seed = timelineEngine.getTimeline(projectId);
    seed = { ...seed, clips: [], markers: [], duration: 0, tracks: (seed.tracks || []).map(t => ({ ...t, locked: false, muted: false, hidden: false })) };
    delete seed.captionStash;
    delete seed.chapters;
    delete seed.cuts;
  }
  const sourceName = index.list.find(s => s.id === (sourceId || previous))?.name || MAIN_NAME;

  const id = `seq-${uid().replace(/[^a-z0-9]/gi, '').slice(-10).toLowerCase()}`;
  const name = uniqueName(index, cleanName(opts.name, sourceId ? `${sourceName} (cópia)` : `Sequência ${index.list.length + 1}`));
  fs.mkdirSync(path.join(dirOf(projectId, id), 'revisions'), { recursive: true });
  const now = new Date().toISOString();
  index.list.push({ id, name, createdAt: now, ...(opts.compound ? { compound: opts.compound } : {}) });
  index.active = id;
  writeIndex(projectId, index);
  timelineEngine._cache?.delete(safeId(projectId));

  try {
    const tl = JSON.parse(JSON.stringify(seed));
    tl.projectId = safeId(projectId);
    tl.revision = 'revision-1';
    tl.revisionNumber = 1;
    tl.history = { undo: [], redo: [] };
    tl.updatedAt = now;
    tl.updatedBy = opts.client || 'local';
    tl.lastSummary = opts.summary || (sourceId ? `Sequência copiada de "${sourceName}"` : 'Sequência criada');
    if (opts.aspectRatio || opts.resolution) {
      const aspectRatio = opts.aspectRatio || tl.settings.aspectRatio;
      const resolution = opts.resolution || tl.settings.resolution;
      const [width, height] = resolveDimensions(aspectRatio, resolution);
      tl.settings = { ...tl.settings, aspectRatio, resolution, width, height };
    }
    timelineEngine.saveTimelineToDisk(projectId, tl, { saveRevisionSnapshot: true });
  } catch (err) {
    // não deixa uma sequência pela metade na lista
    index.list = index.list.filter(s => s.id !== id);
    index.active = previous;
    writeIndex(projectId, index);
    timelineEngine._cache?.delete(safeId(projectId));
    try { fs.rmSync(dirOf(projectId, id), { recursive: true, force: true }); } catch { /* fica órfã, fora da lista */ }
    throw err;
  }

  if (opts.activate === false) { index.active = previous; writeIndex(projectId, index); }
  switched(projectId, index, 'create');
  return { id, name, ...list(projectId) };
}

function rename(projectId, id, name) {
  const index = readIndex(projectId);
  const target = id === MAIN ? MAIN : safeId(id);
  const item = index.list.find(s => s.id === target);
  if (!item) throw new Error(`Sequência não encontrada: ${id}`);
  const next = cleanName(name, '');
  if (!next) throw new Error('Dê um nome à sequência');
  item.name = next;
  writeIndex(projectId, index);
  try { require('../project/change-feed').publish(projectId, 'sequence', { active: index.active, reason: 'rename' }); } catch { /* opcional */ }
  return list(projectId);
}

/**
 * Tira uma sequência do projeto. A pasta vai para `timeline/sequences/.removed/` (dá para recuperar à mão); a
 * primeira sequência não sai, porque é a timeline que todo projeto tem.
 */
function remove(projectId, id) {
  const index = readIndex(projectId);
  const target = id === MAIN ? MAIN : safeId(id);
  if (target === MAIN) throw new Error('A primeira sequência do projeto não pode ser excluída');
  if (!index.list.some(s => s.id === target)) throw new Error(`Sequência não encontrada: ${id}`);
  const wasActive = index.active === target;
  index.list = index.list.filter(s => s.id !== target);
  if (wasActive) index.active = MAIN;
  writeIndex(projectId, index);
  const bin = path.join(rootOf(projectId), 'sequences', '.removed');
  try {
    fs.mkdirSync(bin, { recursive: true });
    fs.renameSync(dirOf(projectId, target), path.join(bin, `${target}-${Date.now()}`));
  } catch { /* a pasta fica onde está, fora da lista */ }
  switched(projectId, index, 'remove');
  return list(projectId);
}

/** O composto de origem sumiu: a sequência deixa de ser "conteúdo de composto" e fica como uma sequência comum. */
function detachCompound(projectId, id) {
  const index = readIndex(projectId);
  const item = index.list.find(s => s.id === id);
  if (!item?.compound) return list(projectId);
  delete item.compound;
  writeIndex(projectId, index);
  switched(projectId, index, 'detach');
  return list(projectId);
}

function reorder(projectId, ids = []) {
  const index = readIndex(projectId);
  const order = new Map(ids.map((id, i) => [String(id), i]));
  index.list.sort((a, b) => (order.has(a.id) ? order.get(a.id) : 1e6) - (order.has(b.id) ? order.get(b.id) : 1e6));
  writeIndex(projectId, index);
  try { require('../project/change-feed').publish(projectId, 'sequence', { active: index.active, reason: 'reorder' }); } catch { /* opcional */ }
  return list(projectId);
}

module.exports = { MAIN, list, read, activeId, activate, create, rename, remove, reorder, detachCompound };
