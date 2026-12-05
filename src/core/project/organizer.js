'use strict';

/**
 * Organização pessoal: um quadro kanban e roteiros de texto.
 *
 * Fica na pasta de dados do programa (organizer/board.json, organizer/scripts/<id>.json, organizer/folders.json e
 * organizer/history/<id>/<revisão>.json com as versões anteriores de cada roteiro), fora do estado
 * global, para que um roteiro longo não pese em cada gravação de projeto. Não há dados de exemplo: o quadro
 * nasce só com as colunas e nenhum cartão.
 *
 * A interface e o MCP usam exatamente estas operações. Toda escrita relê o disco antes (o MCP stdio roda em
 * outro processo e grava nos mesmos arquivos) e grava de forma atômica. Cada mudança aumenta `revision`;
 * a interface compara essa revisão para mostrar na hora o que o agente alterou.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { STORAGE_ROOT } = require('../lib/storage-paths');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');

const ROOT_DIR = path.join(STORAGE_ROOT, 'organizer');
const BOARD_FILE = path.join(ROOT_DIR, 'board.json');
const SCRIPTS_DIR = path.join(ROOT_DIR, 'scripts');
const TRASH_DIR = path.join(ROOT_DIR, 'trash');

const DEFAULT_COLUMNS = ['Ideias', 'Roteiro', 'Gravação', 'Edição', 'Publicado'];
const LIMITS = { columns: 12, cards: 2000, title: 200, notes: 20000, labels: 12, label: 40, checklist: 60, checkText: 300, scriptBody: 500000, tags: 20 };
/** Fala narrada em português: cerca de 150 palavras por minuto. */
const WORDS_PER_SECOND = 2.5;

const iso = () => new Date().toISOString();
const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, statusCode: status, ...extra }); };
const fold = value => String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const ensureDirs = () => { for (const dir of [ROOT_DIR, SCRIPTS_DIR]) fs.mkdirSync(dir, { recursive: true }); };

function text(value, field, max, { required = false, fallback = '' } = {}) {
  if (value === undefined || value === null) { if (required) fail('INVALID_ARGUMENTS', `${field} é obrigatório`); return fallback; }
  if (typeof value !== 'string') fail('INVALID_ARGUMENTS', `${field} deve ser texto`);
  const clean = field === 'notes' || field === 'body' || field === 'brief' ? value.replace(/\r\n/g, '\n') : value.replace(/\s+/g, ' ').trim();
  if (required && !clean.trim()) fail('INVALID_ARGUMENTS', `${field} não pode ficar vazio`);
  if (clean.length > max) fail('INVALID_ARGUMENTS', `${field} passa de ${max} caracteres`);
  return clean;
}
function stringList(value, field, maxItems, maxLength) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('INVALID_ARGUMENTS', `${field} deve ser uma lista de textos`);
  const out = [];
  for (const item of value) {
    const clean = text(item, field, maxLength);
    if (clean && !out.some(x => fold(x) === fold(clean))) out.push(clean);
  }
  if (out.length > maxItems) fail('INVALID_ARGUMENTS', `${field} aceita até ${maxItems} itens`);
  return out;
}
function dueDate(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) fail('INVALID_ARGUMENTS', 'due deve ser uma data AAAA-MM-DD');
  return value;
}
function checklist(value, previous = []) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail('INVALID_ARGUMENTS', 'checklist deve ser uma lista de { text, done }');
  if (value.length > LIMITS.checklist) fail('INVALID_ARGUMENTS', `checklist aceita até ${LIMITS.checklist} itens`);
  return value.map(item => {
    const raw = typeof item === 'string' ? { text: item } : item || {};
    const label = text(raw.text, 'checklist.text', LIMITS.checkText, { required: true });
    const known = previous.find(p => p.id === raw.id) || previous.find(p => fold(p.text) === fold(label));
    return { id: known?.id || uid('chk'), text: label, done: Boolean(raw.done) };
  });
}
function linkedProject(value) {
  if (value === undefined || value === null || value === '') return null;
  const { storage } = require('../storage');
  if (typeof value !== 'string' || !storage.getProject(value)) fail('PROJECT_NOT_FOUND', `Projeto não encontrado: ${value}. Use project_list para ver os ids.`, 404);
  return value;
}
function linkedScript(value) {
  if (value === undefined || value === null || value === '') return null;
  return readScript(value).id;
}

/* ══════════════ Quadro ══════════════ */

function emptyBoard() {
  return { schemaVersion: 1, revision: 0, updatedAt: iso(), lastChange: null, columns: DEFAULT_COLUMNS.map((name, i) => ({ id: uid('col'), name, done: i === DEFAULT_COLUMNS.length - 1 })), cards: [] };
}
function sanitizeBoard(raw) {
  const board = raw && typeof raw === 'object' ? raw : {};
  board.schemaVersion = 1;
  board.revision = Number(board.revision) || 0;
  board.columns = (Array.isArray(board.columns) ? board.columns : []).filter(c => c && typeof c.id === 'string' && typeof c.name === 'string');
  if (!board.columns.length) board.columns = emptyBoard().columns;
  // "etapa final": cartões nela contam como concluídos (não ficam atrasados). Quadros antigos ganham a marca na última coluna, uma vez só.
  const marked = board.columns.some(c => typeof c.done === 'boolean');
  board.columns.forEach((c, i) => { c.done = marked ? c.done === true : i === board.columns.length - 1; });
  const columnIds = new Set(board.columns.map(c => c.id));
  board.cards = (Array.isArray(board.cards) ? board.cards : []).filter(c => c && typeof c.id === 'string' && typeof c.title === 'string');
  for (const card of board.cards) {
    if (!columnIds.has(card.columnId)) card.columnId = board.columns[0].id;
    card.position = Number.isFinite(card.position) ? card.position : 0;
    card.notes = typeof card.notes === 'string' ? card.notes : '';
    card.labels = Array.isArray(card.labels) ? card.labels.filter(l => typeof l === 'string') : [];
    card.checklist = Array.isArray(card.checklist) ? card.checklist.filter(i => i && typeof i.text === 'string') : [];
    card.due = card.due || null; card.projectId = card.projectId || null; card.scriptId = card.scriptId || null; card.archivedAt = card.archivedAt || null;
  }
  return board;
}
function readBoard() {
  ensureDirs();
  let raw;
  try { raw = fs.readFileSync(BOARD_FILE, 'utf8'); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const board = emptyBoard(); // grava já na primeira leitura: os ids das colunas precisam ser estáveis
    atomicWriteJsonSync(BOARD_FILE, board);
    return board;
  }
  try { return sanitizeBoard(JSON.parse(raw)); }
  catch {
    // arquivo ilegível: guarda uma cópia ao lado e recomeça, em vez de sobrescrever em silêncio
    try { fs.copyFileSync(BOARD_FILE, path.join(ROOT_DIR, `board.corrompido-${Date.now()}.json`)); } catch {}
    const board = emptyBoard();
    atomicWriteJsonSync(BOARD_FILE, board);
    return board;
  }
}
const activeCards = (board, columnId) => board.cards.filter(c => c.columnId === columnId && !c.archivedAt).sort((a, b) => a.position - b.position || String(a.createdAt).localeCompare(String(b.createdAt)));
function reindex(board) {
  for (const column of board.columns) activeCards(board, column.id).forEach((card, index) => { card.position = index; });
}
function writeBoard(board, change) {
  reindex(board);
  board.revision = (Number(board.revision) || 0) + 1;
  board.updatedAt = iso();
  board.lastChange = { ...change, at: board.updatedAt };
  atomicWriteJsonSync(BOARD_FILE, board, { backup: true });
  return board;
}
/** Relê o quadro, aplica a mudança e grava. `fn` devolve { summary, ...resultado }. */
function mutateBoard(by, fn) {
  const board = readBoard();
  const result = fn(board) || {};
  writeBoard(board, { by: by || 'local', summary: result.summary || '' });
  return { ...result, revision: board.revision };
}

function resolveColumn(board, ref) {
  if (typeof ref !== 'string' || !ref.trim()) fail('INVALID_ARGUMENTS', 'Informe a coluna (id ou nome)');
  const found = board.columns.find(c => c.id === ref) || board.columns.find(c => fold(c.name) === fold(ref));
  if (!found) fail('COLUMN_NOT_FOUND', `Coluna não encontrada: "${ref}". Colunas: ${board.columns.map(c => c.name).join(', ')}`, 404);
  return found;
}
function resolveCard(board, ref) {
  if (typeof ref !== 'string' || !ref.trim()) fail('INVALID_ARGUMENTS', 'Informe o cartão (cardId ou título exato)');
  const byId = board.cards.find(c => c.id === ref);
  if (byId) return byId;
  const same = board.cards.filter(c => fold(c.title) === fold(ref));
  const live = same.filter(c => !c.archivedAt);
  const pick = live.length ? live : same;
  if (pick.length === 1) return pick[0];
  if (pick.length > 1) fail('CARD_AMBIGUOUS', `Há ${pick.length} cartões com o título "${ref}". Use o cardId: ${pick.map(c => c.id).join(', ')}`, 409);
  const near = board.cards.filter(c => !c.archivedAt && fold(c.title).includes(fold(ref))).slice(0, 5);
  fail('CARD_NOT_FOUND', `Cartão não encontrado: "${ref}".${near.length ? ` Parecidos: ${near.map(c => `"${c.title}" (${c.id})`).join(', ')}` : ''}`, 404);
}
function placeCard(board, card, column, position) {
  const list = activeCards(board, column.id).filter(c => c.id !== card.id);
  const index = position === undefined || position === null ? list.length : Math.max(0, Math.min(list.length, Math.floor(Number(position)) || 0));
  list.splice(index, 0, card);
  card.columnId = column.id;
  card.archivedAt = null;
  list.forEach((c, i) => { c.position = i; });
}

function cardView(card, lookup) {
  const done = card.checklist.filter(i => i.done).length;
  return {
    id: card.id, title: card.title, notes: card.notes, labels: card.labels, due: card.due,
    checklist: card.checklist, checklistDone: done, checklistTotal: card.checklist.length,
    projectId: card.projectId, projectTitle: card.projectId ? lookup.project(card.projectId) : null,
    ...(card.projectId && lookup.stage ? { projectStage: lookup.stage(card.projectId) } : {}),
    scriptId: card.scriptId, scriptTitle: card.scriptId ? lookup.script(card.scriptId) : null,
    ...(card.scriptId && lookup.scriptInfo ? lookup.scriptInfo(card.scriptId) : {}),
    columnId: card.columnId, position: card.position,
    createdAt: card.createdAt, updatedAt: card.updatedAt, archivedAt: card.archivedAt
  };
}
function makeLookup() {
  let projects = null, scripts = null, stageCtx = null;
  const stages = new Map();
  const scriptMap = () => { if (!scripts) { scripts = new Map(); for (const s of listScripts()) scripts.set(s.id, s); } return scripts; };
  return {
    /** etapa do vídeo ligado (gravado, editando, exportado, publicado…), deduzida do projeto: ver production-stage.js */
    stage: id => {
      if (!stages.has(id)) {
        const ps = require('./production-stage');
        if (!stageCtx) stageCtx = ps.context();
        const st = ps.stageForProject(id, stageCtx);
        stages.set(id, st ? { id: st.id, label: st.label, rank: st.rank, ...(st.exportStale ? { exportStale: true } : {}) } : null);
      }
      return stages.get(id);
    },
    scriptInfo: id => {
      const s = scriptMap().get(id);
      return s ? { scriptKind: s.kind, scriptSeconds: s.estimatedSeconds || 0, scriptWords: s.words || 0 } : {};
    },
    project: id => {
      if (!projects) { projects = new Map(); try { for (const p of require('../storage').storage.listProjects()) projects.set(p.id, p.title || p.id); } catch {} }
      return projects.get(id) || null;
    },
    script: id => {
      return scriptMap().get(id)?.title || null;
    }
  };
}
/** Quadro pronto para leitura: colunas na ordem, cada uma com seus cartões ativos em ordem. */
function getBoard({ includeArchived = false, query } = {}) {
  const board = readBoard(), lookup = makeLookup(), q = fold(query);
  const match = card => !q || fold(`${card.title} ${card.notes} ${card.labels.join(' ')}`).includes(q);
  const archived = board.cards.filter(c => c.archivedAt);
  return {
    revision: board.revision, updatedAt: board.updatedAt, lastChange: board.lastChange || null,
    columns: board.columns.map(column => ({ id: column.id, name: column.name, done: column.done === true, cards: activeCards(board, column.id).filter(match).map(c => cardView(c, lookup)) })),
    cardCount: board.cards.length - archived.length, archivedCount: archived.length,
    // vídeos com cartão arquivado: a tela não os oferece de novo como "fora do quadro"
    archivedProjectIds: [...new Set(archived.map(c => c.projectId).filter(Boolean))],
    ...(includeArchived ? { archived: archived.filter(match).sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt))).map(c => cardView(c, lookup)) } : {})
  };
}

function cardFields(input, previous) {
  const out = {};
  if (input.title !== undefined) out.title = text(input.title, 'title', LIMITS.title, { required: true });
  if (input.notes !== undefined) out.notes = text(input.notes, 'notes', LIMITS.notes);
  if (input.labels !== undefined) out.labels = stringList(input.labels, 'labels', LIMITS.labels, LIMITS.label);
  if (input.due !== undefined) out.due = dueDate(input.due);
  if (input.checklist !== undefined) out.checklist = checklist(input.checklist, previous?.checklist || []);
  if (input.projectId !== undefined) out.projectId = linkedProject(input.projectId);
  if (input.scriptId !== undefined) out.scriptId = linkedScript(input.scriptId);
  return out;
}
function addCard(input = {}, by) {
  return mutateBoard(by, board => {
    if (board.cards.length >= LIMITS.cards) fail('BOARD_FULL', `O quadro chegou a ${LIMITS.cards} cartões. Exclua cartões arquivados.`);
    const column = input.column ? resolveColumn(board, input.column) : board.columns[0];
    const now = iso();
    const card = { id: uid('card'), columnId: column.id, position: 0, title: '', notes: '', labels: [], due: null, checklist: [], projectId: null, scriptId: null, createdAt: now, updatedAt: now, archivedAt: null,
      ...cardFields({ ...input, title: input.title ?? null }) };
    // vídeo que nasceu de um roteiro: o cartão já vem com o texto ligado
    if (card.projectId && !card.scriptId && input.scriptId === undefined) {
      try { card.scriptId = allScripts().find(s => s.projectId === card.projectId)?.id || null; } catch {}
    }
    board.cards.push(card);
    placeCard(board, card, column, input.position);
    return { summary: `Cartão “${card.title}” criado em ${column.name}`, card: cardView(card, makeLookup()) };
  });
}
function updateCard(ref, patch = {}, by) {
  return mutateBoard(by, board => {
    const card = resolveCard(board, ref);
    const fields = cardFields(patch, card);
    if (!Object.keys(fields).length) fail('INVALID_ARGUMENTS', 'Nada para alterar: informe title, notes, labels, due, checklist, projectId ou scriptId');
    Object.assign(card, fields, { updatedAt: iso() });
    return { summary: `Cartão “${card.title}” atualizado`, card: cardView(card, makeLookup()) };
  });
}
function moveCard(ref, { column, position } = {}, by) {
  return mutateBoard(by, board => {
    const card = resolveCard(board, ref);
    if (column === undefined && position === undefined) fail('INVALID_ARGUMENTS', 'Informe column (id ou nome) e/ou position (0 = topo)');
    const from = board.columns.find(c => c.id === card.columnId);
    const target = column !== undefined ? resolveColumn(board, column) : from;
    placeCard(board, card, target, position);
    card.updatedAt = iso();
    return { summary: target.id === from?.id ? `Cartão “${card.title}” reordenado em ${target.name}` : `Cartão “${card.title}” movido de ${from?.name || '?'} para ${target.name}`, card: cardView(card, makeLookup()) };
  });
}
function archiveCard(ref, archived = true, by) {
  return mutateBoard(by, board => {
    const card = resolveCard(board, ref);
    if (archived) card.archivedAt = card.archivedAt || iso();
    else placeCard(board, card, board.columns.find(c => c.id === card.columnId) || board.columns[0]);
    card.updatedAt = iso();
    return { summary: `Cartão “${card.title}” ${archived ? 'arquivado' : 'restaurado'}`, card: cardView(card, makeLookup()) };
  });
}
function deleteCard(ref, by) {
  return mutateBoard(by, board => {
    const card = resolveCard(board, ref);
    board.cards = board.cards.filter(c => c.id !== card.id);
    return { summary: `Cartão “${card.title}” excluído`, deleted: true, cardId: card.id };
  });
}
function addColumn({ name, position, done } = {}, by) {
  return mutateBoard(by, board => {
    if (board.columns.length >= LIMITS.columns) fail('BOARD_FULL', `O quadro aceita até ${LIMITS.columns} colunas`);
    const label = text(name, 'name', 60, { required: true });
    if (board.columns.some(c => fold(c.name) === fold(label))) fail('COLUMN_EXISTS', `Já existe uma coluna "${label}"`, 409);
    const column = { id: uid('col'), name: label, done: done === true };
    const index = position === undefined || position === null ? board.columns.length : Math.max(0, Math.min(board.columns.length, Math.floor(Number(position)) || 0));
    board.columns.splice(index, 0, column);
    return { summary: `Coluna “${label}” criada`, column };
  });
}
function renameColumn(ref, name, by) { return updateColumn(ref, { name }, by); }
/** Muda o nome e/ou a marca de "etapa final" (done): cartões numa coluna final contam como concluídos. */
function updateColumn(ref, { name, done } = {}, by) {
  return mutateBoard(by, board => {
    const column = resolveColumn(board, ref);
    if (name === undefined && done === undefined) fail('INVALID_ARGUMENTS', 'Nada para alterar: informe name e/ou done');
    const notes = [];
    if (name !== undefined) {
      const label = text(name, 'name', 60, { required: true });
      if (board.columns.some(c => c.id !== column.id && fold(c.name) === fold(label))) fail('COLUMN_EXISTS', `Já existe uma coluna "${label}"`, 409);
      if (label !== column.name) { notes.push(`Coluna “${column.name}” agora é “${label}”`); column.name = label; }
    }
    if (done !== undefined) {
      if (typeof done !== 'boolean') fail('INVALID_ARGUMENTS', 'done deve ser true ou false');
      if (done !== column.done) { column.done = done; notes.push(done ? `“${column.name}” agora é etapa final` : `“${column.name}” deixou de ser etapa final`); }
    }
    return { summary: notes.join('; ') || `Coluna “${column.name}” sem mudanças`, column };
  });
}

/* ── agenda: o que tem prazo num período ── */
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (key, n) => { const [y, m, d] = key.split('-').map(Number); return dayKey(new Date(y, m - 1, d + n)); };
const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
/**
 * Cartões com prazo entre from e to (AAAA-MM-DD, inclusive; padrão hoje + 6 dias), dia a dia, mais os atrasados
 * (prazo antes de hoje fora de uma etapa final) e quantos estão sem data. `today` só existe para testes.
 */
function getAgenda({ from, to, today } = {}) {
  const board = readBoard(), lookup = makeLookup();
  const now = dueDate(today) || dayKey(new Date());
  const start = dueDate(from) || now, end = dueDate(to) || addDays(start, 6);
  if (end < start) fail('INVALID_ARGUMENTS', 'to deve ser igual ou depois de from');
  if ((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000 > 366) fail('INVALID_ARGUMENTS', 'O período aceita até 366 dias');
  const columns = new Map(board.columns.map((c, i) => [c.id, { ...c, index: i }]));
  const active = board.cards.filter(c => !c.archivedAt);
  const view = card => {
    const column = columns.get(card.columnId), done = card.checklist.filter(i => i.done).length;
    return { id: card.id, title: card.title, due: card.due, column: column?.name || null, columnId: card.columnId, done: column?.done === true, labels: card.labels,
      ...(card.checklist.length ? { checklistDone: done, checklistTotal: card.checklist.length } : {}),
      ...(card.projectId ? { projectId: card.projectId, projectTitle: lookup.project(card.projectId) } : {}),
      ...(card.scriptId ? { scriptId: card.scriptId, scriptTitle: lookup.script(card.scriptId) } : {}) };
  };
  const order = (a, b) => a.due.localeCompare(b.due) || columns.get(a.columnId).index - columns.get(b.columnId).index || a.position - b.position;
  const inRange = active.filter(c => c.due && c.due >= start && c.due <= end).sort(order);
  const days = [];
  for (const card of inRange) {
    let day = days[days.length - 1];
    if (!day || day.date !== card.due) { const [y, m, d] = card.due.split('-').map(Number); day = { date: card.due, weekday: WEEKDAYS[new Date(y, m - 1, d).getDay()], ...(card.due === now ? { today: true } : {}), cards: [] }; days.push(day); }
    day.cards.push(view(card));
  }
  const overdue = active.filter(c => c.due && c.due < now && columns.get(c.columnId)?.done !== true).sort(order).map(view);
  return { revision: board.revision, today: now, from: start, to: end, days, scheduled: inRange.length, pending: inRange.filter(c => columns.get(c.columnId)?.done !== true).length,
    overdue, unscheduled: active.filter(c => !c.due && columns.get(c.columnId)?.done !== true).length };
}
function moveColumn(ref, position, by) {
  return mutateBoard(by, board => {
    const column = resolveColumn(board, ref);
    if (!Number.isFinite(Number(position))) fail('INVALID_ARGUMENTS', 'Informe position (0 = primeira coluna)');
    board.columns = board.columns.filter(c => c.id !== column.id);
    board.columns.splice(Math.max(0, Math.min(board.columns.length, Math.floor(Number(position)))), 0, column);
    return { summary: `Coluna “${column.name}” reposicionada`, column };
  });
}
function deleteColumn(ref, { moveCardsTo } = {}, by) {
  return mutateBoard(by, board => {
    const column = resolveColumn(board, ref);
    if (board.columns.length <= 1) fail('LAST_COLUMN', 'O quadro precisa de pelo menos uma coluna');
    const cards = board.cards.filter(c => c.columnId === column.id);
    if (cards.length) {
      if (!moveCardsTo) fail('COLUMN_NOT_EMPTY', `A coluna "${column.name}" tem ${cards.length} cartão(ões). Informe moveCardsTo com a coluna que vai recebê-los.`, 409);
      const target = resolveColumn(board, moveCardsTo);
      if (target.id === column.id) fail('INVALID_ARGUMENTS', 'moveCardsTo deve ser outra coluna');
      const base = activeCards(board, target.id).length;
      cards.sort((a, b) => a.position - b.position).forEach((card, i) => { card.columnId = target.id; card.position = base + i; });
    }
    board.columns = board.columns.filter(c => c.id !== column.id);
    return { summary: `Coluna “${column.name}” excluída${cards.length ? ` (${cards.length} cartão(ões) movido(s))` : ''}`, deleted: true, columnId: column.id };
  });
}

/* ══════════════ Roteiros ══════════════ */

const FOLDERS_FILE = path.join(ROOT_DIR, 'folders.json');
const HISTORY_DIR = path.join(ROOT_DIR, 'history');
Object.assign(LIMITS, { folders: 80, folderName: 80, brief: 8000, versions: 40, targetSeconds: 6 * 3600 });
/** O salvamento automático grava a cada segundo: do mesmo autor, só se guarda outra versão depois deste intervalo. */
const VERSION_GAP_MS = 10 * 60 * 1000;

const validScriptId = id => typeof id === 'string' && /^[\w-]{3,64}$/.test(id);
const scriptFile = id => path.join(SCRIPTS_DIR, `${id}.json`);
const markup = require('../../engine/script-markup');
const HEADING = markup.HEADING;
/** Tipos de texto: roteiro (fala, tempo, teleprompter, vídeo) ou nota (texto livre: ideias, briefings, legendas). */
const KINDS = ['script', 'note'];
const kindValue = value => {
  if (value === undefined || value === null || value === '') return 'script';
  if (!KINDS.includes(value)) fail('INVALID_ARGUMENTS', `kind deve ser ${KINDS.join(' ou ')}`);
  return value;
};
const countWords = value => (String(value || '').trim().match(/\S+/g) || []).length;

/**
 * O que é dito em voz alta: sem os títulos de seção ("# Gancho"), sem as marcações entre colchetes ("[corte]",
 * "[B-roll: mesa]") e sem a formatação (negrito, listas, links…). Mesma regra do navegador: ver script-markup.js.
 */
const spokenText = markup.spokenText;
function stats(body) {
  const spokenWords = countWords(spokenText(body));
  return { words: countWords(body), spokenWords, characters: String(body || '').length, estimatedSeconds: Math.round(spokenWords / WORDS_PER_SECOND) };
}
/** Seções do roteiro: cada linha "# Título" (até "###") abre uma, com o tempo de fala dela. Sem títulos, não há seções. */
function outline(body) {
  const src = String(body || ''), sections = [];
  let offset = 0, current = null;
  const close = end => {
    if (!current) return;
    const st = stats(src.slice(current.from, end));
    sections.push({ title: current.title, level: current.level, offset: current.offset, words: st.spokenWords, estimatedSeconds: st.estimatedSeconds });
  };
  for (const line of src.split('\n')) {
    const m = HEADING.exec(line);
    if (m) { close(offset); current = { title: m[2].slice(0, 120), level: m[1].length, offset, from: offset + line.length + 1 }; }
    else if (!current && line.trim()) current = { title: '', level: 0, offset: 0, from: 0 }; // texto antes do primeiro título
    offset += line.length + 1;
  }
  close(src.length);
  return sections.some(s => s.level > 0) ? sections : [];
}

/* ── Pastas: agrupam roteiros de uma série, canal ou cliente e guardam o briefing que vale para todos ── */
function readFolders() {
  ensureDirs();
  let raw = null;
  if (fs.existsSync(FOLDERS_FILE)) {
    try { raw = JSON.parse(fs.readFileSync(FOLDERS_FILE, 'utf8')); }
    catch { try { fs.copyFileSync(FOLDERS_FILE, path.join(ROOT_DIR, `folders.corrompido-${Date.now()}.json`)); } catch {} }
  }
  const folders = (Array.isArray(raw?.folders) ? raw.folders : []).filter(f => f && typeof f.id === 'string' && typeof f.name === 'string')
    .map((f, i) => ({ id: f.id, name: f.name, brief: typeof f.brief === 'string' ? f.brief : '', targetSeconds: Number.isFinite(f.targetSeconds) && f.targetSeconds > 0 ? Math.round(f.targetSeconds) : null,
      position: Number.isFinite(f.position) ? f.position : i, createdAt: f.createdAt || null, updatedAt: f.updatedAt || null }))
    .sort((a, b) => a.position - b.position);
  folders.forEach((f, i) => { f.position = i; });
  return { schemaVersion: 1, revision: Number(raw?.revision) || 0, folders };
}
function writeFolders(data) {
  data.folders.forEach((f, i) => { f.position = i; });
  data.revision += 1;
  data.updatedAt = iso();
  atomicWriteJsonSync(FOLDERS_FILE, data);
  return data;
}
/** Pasta por id ou pelo nome (sem diferenciar acentos/maiúsculas). */
function resolveFolder(data, ref) {
  if (typeof ref !== 'string' || !ref.trim()) fail('INVALID_ARGUMENTS', 'Informe a pasta (folderId ou nome)');
  const found = data.folders.find(f => f.id === ref) || data.folders.find(f => fold(f.name) === fold(ref));
  if (!found) fail('FOLDER_NOT_FOUND', `Pasta não encontrada: "${ref}". Pastas: ${data.folders.map(f => `"${f.name}"`).join(', ') || 'nenhuma'}`, 404);
  return found;
}
function targetValue(value) {
  if (value === null || value === '' || value === 0) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > LIMITS.targetSeconds) fail('INVALID_ARGUMENTS', `targetSeconds deve ir de 1 a ${LIMITS.targetSeconds} (ou null para tirar a meta)`);
  return Math.round(n);
}
function folderView(f, scripts) {
  const mine = scripts.filter(s => s.folderId === f.id);
  return { id: f.id, name: f.name, brief: f.brief, targetSeconds: f.targetSeconds, position: f.position, scriptCount: mine.length,
    estimatedSeconds: mine.reduce((sum, s) => sum + stats(s.body).estimatedSeconds, 0), createdAt: f.createdAt, updatedAt: f.updatedAt };
}
function listFolders() {
  const data = readFolders(), scripts = allScripts(), ids = new Set(data.folders.map(f => f.id));
  return { revision: data.revision, folders: data.folders.map(f => folderView(f, scripts)), unfiledCount: scripts.filter(s => !s.folderId || !ids.has(s.folderId)).length };
}
function createFolder(input = {}) {
  const data = readFolders();
  if (data.folders.length >= LIMITS.folders) fail('FOLDER_LIMIT', `O limite é de ${LIMITS.folders} pastas`, 409);
  const name = text(input.name, 'name', LIMITS.folderName, { required: true });
  if (data.folders.some(f => fold(f.name) === fold(name))) fail('FOLDER_EXISTS', `Já existe a pasta "${name}"`, 409);
  const folder = { id: uid('fld'), name, brief: text(input.brief, 'brief', LIMITS.brief), targetSeconds: input.targetSeconds === undefined ? null : targetValue(input.targetSeconds),
    position: data.folders.length, createdAt: iso(), updatedAt: iso() };
  data.folders.push(folder);
  writeFolders(data);
  return { summary: `Pasta “${name}” criada`, folder: folderView(folder, []) };
}
function updateFolder(ref, patch = {}) {
  const data = readFolders(), folder = resolveFolder(data, ref);
  let changed = false;
  if (patch.name !== undefined) {
    const name = text(patch.name, 'name', LIMITS.folderName, { required: true });
    if (data.folders.some(f => f.id !== folder.id && fold(f.name) === fold(name))) fail('FOLDER_EXISTS', `Já existe a pasta "${name}"`, 409);
    folder.name = name; changed = true;
  }
  if (patch.brief !== undefined) { folder.brief = text(patch.brief, 'brief', LIMITS.brief); changed = true; }
  if (patch.targetSeconds !== undefined) { folder.targetSeconds = targetValue(patch.targetSeconds); changed = true; }
  if (patch.position !== undefined) {
    const to = Math.max(0, Math.min(data.folders.length - 1, Math.floor(Number(patch.position)) || 0));
    data.folders = data.folders.filter(f => f.id !== folder.id);
    data.folders.splice(to, 0, folder);
    changed = true;
  }
  if (!changed) fail('INVALID_ARGUMENTS', 'Nada para alterar: informe name, brief, targetSeconds ou position');
  folder.updatedAt = iso();
  writeFolders(data);
  return { summary: `Pasta “${folder.name}” atualizada`, folder: folderView(folder, allScripts()) };
}
/** Os roteiros da pasta ficam "sem pasta"; com deleteScripts vão para a lixeira (restore traz de volta, sem pasta). */
function deleteFolder(ref, { deleteScripts = false } = {}, by) {
  const data = readFolders(), folder = resolveFolder(data, ref), mine = allScripts().filter(s => s.folderId === folder.id);
  for (const s of mine) {
    if (deleteScripts) deleteScript(s.id);
    else { s.folderId = null; saveScript(s, by, { touch: false }); }
  }
  data.folders = data.folders.filter(f => f.id !== folder.id);
  writeFolders(data);
  const tail = !mine.length ? '' : deleteScripts ? ` com ${mine.length} roteiro(s), que foram para a lixeira` : `; ${mine.length} roteiro(s) ficaram sem pasta`;
  return { summary: `Pasta “${folder.name}” excluída${tail}`, deleted: true, folderId: folder.id, scriptsAffected: mine.length };
}

/* ── Roteiros ── */
function loadScriptFile(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!s || typeof s.id !== 'string') return null;
    return { id: s.id, title: typeof s.title === 'string' ? s.title : 'Sem título', body: typeof s.body === 'string' ? s.body : '', tags: Array.isArray(s.tags) ? s.tags.filter(t => typeof t === 'string') : [],
      projectId: s.projectId || null, folderId: typeof s.folderId === 'string' ? s.folderId : null, pinned: s.pinned === true, kind: KINDS.includes(s.kind) ? s.kind : 'script',
      targetSeconds: Number.isFinite(s.targetSeconds) && s.targetSeconds > 0 ? Math.round(s.targetSeconds) : null,
      revision: Number(s.revision) || 1, createdAt: s.createdAt || null, updatedAt: s.updatedAt || null, updatedBy: s.updatedBy || null };
  } catch { return null; }
}
function allScripts() {
  ensureDirs();
  return fs.readdirSync(SCRIPTS_DIR).filter(n => n.endsWith('.json')).map(n => loadScriptFile(path.join(SCRIPTS_DIR, n))).filter(Boolean);
}
function makeProjectLookup() {
  let projects = null;
  return id => {
    if (!projects) { projects = new Map(); try { for (const p of require('../storage').storage.listProjects()) projects.set(p.id, p.title || p.id); } catch {} }
    return projects.get(id) || null;
  };
}
const makeScriptLookup = () => ({ project: makeProjectLookup(), folders: new Map(readFolders().folders.map(f => [f.id, f])) });
/** Pasta e meta de duração que valem para o roteiro (a meta da pasta vale quando o roteiro não tem a sua). */
function placement(s, lookup) {
  const folder = s.folderId ? lookup.folders.get(s.folderId) || null : null;
  const targetSeconds = s.targetSeconds || folder?.targetSeconds || null;
  return { folder, fields: { folderId: folder ? folder.id : null, folderName: folder ? folder.name : null, pinned: s.pinned, targetSeconds, targetSource: s.targetSeconds ? 'script' : targetSeconds ? 'folder' : null } };
}
function scriptSummary(s, lookup) {
  return { id: s.id, title: s.title, kind: s.kind, tags: s.tags, projectId: s.projectId, projectTitle: s.projectId ? lookup.project(s.projectId) : null, ...placement(s, lookup).fields, ...stats(s.body),
    excerpt: spokenText(s.body).replace(/\s+/g, ' ').trim().slice(0, 180), revision: s.revision, createdAt: s.createdAt, updatedAt: s.updatedAt, updatedBy: s.updatedBy };
}
/** `folder` = id ou nome da pasta; `unfiled` = só os que estão fora de pastas. Fixados primeiro, depois os mais recentes. */
function listScripts({ query, projectId, folder, unfiled = false } = {}) {
  const q = fold(query), lookup = makeScriptLookup();
  const folderId = folder ? resolveFolder({ folders: [...lookup.folders.values()] }, folder).id : null;
  return allScripts()
    .filter(s => (!projectId || s.projectId === projectId) && (!q || fold(`${s.title} ${s.tags.join(' ')} ${s.body}`).includes(q)))
    .map(s => scriptSummary(s, lookup))
    .filter(s => (!folderId || s.folderId === folderId) && (!unfiled || !s.folderId))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
/** Roteiro por id ou, se único, pelo título exato. */
function readScript(ref) {
  if (typeof ref !== 'string' || !ref.trim()) fail('INVALID_ARGUMENTS', 'Informe o roteiro (scriptId ou título exato)');
  if (validScriptId(ref)) { const direct = loadScriptFile(scriptFile(ref)); if (direct) return direct; }
  const all = allScripts(), same = all.filter(s => fold(s.title) === fold(ref));
  if (same.length === 1) return same[0];
  if (same.length > 1) fail('SCRIPT_AMBIGUOUS', `Há ${same.length} roteiros com o título "${ref}". Use o scriptId: ${same.map(s => s.id).join(', ')}`, 409);
  const near = all.filter(s => fold(s.title).includes(fold(ref))).slice(0, 5);
  fail('SCRIPT_NOT_FOUND', `Roteiro não encontrado: "${ref}".${near.length ? ` Parecidos: ${near.map(s => `"${s.title}" (${s.id})`).join(', ')}` : ''}`, 404);
}
function scriptView(s, { offset = 0, limit } = {}) {
  const start = Math.max(0, Math.floor(Number(offset)) || 0);
  const take = limit === undefined || limit === null ? s.body.length : Math.max(1, Math.floor(Number(limit)) || s.body.length);
  const body = s.body.slice(start, start + take), lookup = makeScriptLookup(), place = placement(s, lookup);
  return { id: s.id, title: s.title, kind: s.kind, body, ...(body.length < s.body.length ? { bodyOffset: start, bodyTruncated: true } : {}), tags: s.tags, projectId: s.projectId, projectTitle: s.projectId ? lookup.project(s.projectId) : null,
    ...place.fields, ...(place.folder?.brief ? { folderBrief: place.folder.brief } : {}), ...stats(s.body), sections: outline(s.body),
    revision: s.revision, createdAt: s.createdAt, updatedAt: s.updatedAt, updatedBy: s.updatedBy };
}
const getScript = (ref, range) => scriptView(readScript(ref), range);
/** `touch: false` grava mudanças de organização (pasta, fixar) sem mexer em quem/quando editou o texto. */
function saveScript(script, by, { touch = true } = {}) {
  ensureDirs();
  if (touch) { script.updatedAt = iso(); script.updatedBy = by || 'local'; }
  atomicWriteJsonSync(scriptFile(script.id), script);
  return script;
}
const folderIdOf = ref => (ref === null || ref === '' ? null : resolveFolder(readFolders(), ref).id);
function createScript(input = {}, by) {
  const folderRef = input.folder !== undefined ? input.folder : input.folderId;
  const script = { id: uid('scr'), title: text(input.title, 'title', LIMITS.title, { fallback: '' }) || 'Sem título', body: text(input.body, 'body', LIMITS.scriptBody),
    tags: stringList(input.tags, 'tags', LIMITS.tags, LIMITS.label), projectId: linkedProject(input.projectId), folderId: folderRef === undefined ? null : folderIdOf(folderRef), pinned: input.pinned === true, kind: kindValue(input.kind),
    targetSeconds: input.targetSeconds === undefined ? null : targetValue(input.targetSeconds), revision: 1, createdAt: iso() };
  saveScript(script, by);
  return { summary: `${script.kind === 'note' ? 'Nota' : 'Roteiro'} “${script.title}” criad${script.kind === 'note' ? 'a' : 'o'}`, script: scriptView(script) };
}

/* ── Histórico: o texto anterior fica guardado antes de ser trocado, para o usuário poder voltar ── */
const historyDir = id => path.join(HISTORY_DIR, id);
function versionRevisions(id) {
  try { return fs.readdirSync(historyDir(id)).filter(n => /^\d+\.json$/.test(n)).map(n => Number(n.slice(0, -5))).sort((a, b) => a - b); } catch { return []; }
}
function readVersion(id, revision) {
  try { return JSON.parse(fs.readFileSync(path.join(historyDir(id), `${revision}.json`), 'utf8')); } catch { return null; }
}
/**
 * Guarda o estado atual do roteiro antes de uma mudança de texto. Sempre que quem vai gravar é outro autor
 * (o agente por cima do usuário, ou o contrário); do mesmo autor, no máximo uma versão a cada VERSION_GAP_MS.
 */
function keepVersion(script, by, { always = false } = {}) {
  if (!script.body.trim()) return false;
  const revs = versionRevisions(script.id);
  if (revs.includes(script.revision)) return false;
  if (!always && (script.updatedBy || 'local') === (by || 'local')) {
    const last = revs.length ? readVersion(script.id, revs[revs.length - 1]) : null;
    const since = Date.parse(last?.savedAt || script.createdAt || 0) || 0;
    if (Date.now() - since < VERSION_GAP_MS) return false;
  }
  fs.mkdirSync(historyDir(script.id), { recursive: true });
  atomicWriteJsonSync(path.join(historyDir(script.id), `${script.revision}.json`), { revision: script.revision, title: script.title, body: script.body, tags: script.tags, updatedAt: script.updatedAt, updatedBy: script.updatedBy, savedAt: iso() });
  for (const old of versionRevisions(script.id).slice(0, -LIMITS.versions)) { try { fs.rmSync(path.join(historyDir(script.id), `${old}.json`)); } catch {} }
  return true;
}
const versionSummary = v => ({ revision: v.revision, title: v.title, ...stats(v.body), excerpt: spokenText(v.body).replace(/\s+/g, ' ').trim().slice(0, 180), updatedAt: v.updatedAt, updatedBy: v.updatedBy, savedAt: v.savedAt });
function listVersions(ref) {
  const script = readScript(ref);
  const versions = versionRevisions(script.id).map(r => readVersion(script.id, r)).filter(Boolean).map(versionSummary).reverse();
  return { scriptId: script.id, title: script.title, currentRevision: script.revision, total: versions.length, versions };
}
function getVersion(ref, revision) {
  const script = readScript(ref), v = readVersion(script.id, Math.floor(Number(revision)));
  if (!v) fail('VERSION_NOT_FOUND', `O roteiro “${script.title}” não tem a versão ${revision} guardada`, 404);
  return { scriptId: script.id, ...versionSummary(v), body: v.body, tags: v.tags || [] };
}
/** Volta o texto, o título e as etiquetas de uma versão guardada; o texto atual entra no histórico antes. */
function restoreVersion(ref, revision, by) {
  const script = readScript(ref), v = readVersion(script.id, Math.floor(Number(revision)));
  if (!v) fail('VERSION_NOT_FOUND', `O roteiro “${script.title}” não tem a versão ${revision} guardada`, 404);
  keepVersion(script, by, { always: true });
  script.title = v.title || script.title; script.body = v.body || ''; script.tags = Array.isArray(v.tags) ? v.tags : script.tags;
  script.revision += 1;
  saveScript(script, by);
  return { summary: `Roteiro “${script.title}” voltou para a versão ${v.revision}`, script: scriptView(script) };
}

/**
 * Altera título, texto, etiquetas, meta de duração ou o projeto ligado; `append` acrescenta ao fim do texto.
 * `folder` (id, nome ou null) e `pinned` só organizam: não mudam a revisão nem quem editou por último.
 * `baseRevision` protege contra sobrescrever uma edição mais nova (a interface sempre envia; o agente pode enviar).
 * `keepPrevious` guarda o texto atual no histórico antes de gravar, mesmo sendo do mesmo autor.
 */
function updateScript(ref, patch = {}, by) {
  const script = readScript(ref);
  if (patch.baseRevision !== undefined && patch.baseRevision !== null && Number(patch.baseRevision) !== script.revision) {
    fail('SCRIPT_CONFLICT', `O roteiro mudou desde a revisão ${patch.baseRevision} (está na ${script.revision}, por ${script.updatedBy || '?'}). Leia de novo antes de gravar.`, 409, { currentRevision: script.revision });
  }
  const before = { title: script.title, body: script.body };
  let changed = false, organized = false;
  const next = {};
  if (patch.title !== undefined) { next.title = text(patch.title, 'title', LIMITS.title, { required: true }); changed = true; }
  if (patch.body !== undefined) { next.body = text(patch.body, 'body', LIMITS.scriptBody); changed = true; }
  if (patch.append !== undefined) {
    const extra = text(patch.append, 'body', LIMITS.scriptBody, { required: true }), base = next.body ?? script.body;
    next.body = base ? `${base.replace(/\s+$/, '')}\n\n${extra}` : extra;
    if (next.body.length > LIMITS.scriptBody) fail('INVALID_ARGUMENTS', `O roteiro passa de ${LIMITS.scriptBody} caracteres`);
    changed = true;
  }
  if (patch.tags !== undefined) { next.tags = stringList(patch.tags, 'tags', LIMITS.tags, LIMITS.label); changed = true; }
  if (patch.projectId !== undefined) { next.projectId = linkedProject(patch.projectId); changed = true; }
  if (patch.targetSeconds !== undefined) { next.targetSeconds = targetValue(patch.targetSeconds); changed = true; }
  const folderRef = patch.folder !== undefined ? patch.folder : patch.folderId;
  if (folderRef !== undefined) { next.folderId = folderIdOf(folderRef); organized = true; }
  if (patch.pinned !== undefined) { next.pinned = patch.pinned === true; organized = true; }
  if (patch.kind !== undefined) { next.kind = kindValue(patch.kind); organized = true; }
  if (!changed && !organized) fail('INVALID_ARGUMENTS', 'Nada para alterar: informe title, body, append, tags, projectId, targetSeconds, folder, pinned ou kind');
  if ((next.body !== undefined && next.body !== before.body) || (next.title !== undefined && next.title !== before.title)) keepVersion(script, by, { always: patch.keepPrevious === true });
  Object.assign(script, next);
  if (changed) script.revision += 1;
  saveScript(script, by, { touch: changed });
  const moved = organized && !changed && next.folderId !== undefined;
  const where = moved ? (next.folderId ? `movido para a pasta “${readFolders().folders.find(f => f.id === next.folderId)?.name}”` : 'tirado da pasta') : null;
  return { summary: `Roteiro “${script.title}” ${where || (organized && !changed ? (script.pinned ? 'fixado' : 'desafixado') : 'atualizado')}`, script: scriptView(script) };
}
/** Vai para a lixeira do organizador (organizer/trash), de onde `restoreScript` traz de volta. */
function deleteScript(ref) {
  const script = readScript(ref);
  fs.mkdirSync(TRASH_DIR, { recursive: true });
  fs.renameSync(scriptFile(script.id), path.join(TRASH_DIR, `${script.id}.json`));
  return { summary: `Roteiro “${script.title}” excluído`, deleted: true, scriptId: script.id, restorable: true };
}
function restoreScript(id) {
  if (!validScriptId(id)) fail('INVALID_ARGUMENTS', 'Informe o scriptId do roteiro excluído');
  const from = path.join(TRASH_DIR, `${id}.json`);
  if (!fs.existsSync(from)) fail('SCRIPT_NOT_FOUND', `Não há roteiro ${id} na lixeira`, 404);
  ensureDirs();
  fs.renameSync(from, scriptFile(id));
  const script = loadScriptFile(scriptFile(id));
  return { summary: `Roteiro “${script?.title || id}” restaurado`, script: script ? scriptView(script) : null };
}

/** Assinatura barata do que existe em disco, para a interface saber quando reler. */
function revisions() {
  ensureDirs();
  const hash = crypto.createHash('sha1');
  for (const name of fs.readdirSync(SCRIPTS_DIR).filter(n => n.endsWith('.json')).sort()) {
    try { const st = fs.statSync(path.join(SCRIPTS_DIR, name)); hash.update(`${name}:${st.mtimeMs}:${st.size};`); } catch {}
  }
  try { const st = fs.statSync(FOLDERS_FILE); hash.update(`folders:${st.mtimeMs}:${st.size};`); } catch {}
  const board = readBoard();
  return { board: board.revision, boardChange: board.lastChange || null, scripts: hash.digest('hex').slice(0, 16) };
}

module.exports = {
  LIMITS, DEFAULT_COLUMNS, WORDS_PER_SECOND, ROOT_DIR, KINDS,
  getBoard, getAgenda, addCard, updateCard, moveCard, archiveCard, deleteCard, addColumn, renameColumn, updateColumn, moveColumn, deleteColumn,
  spokenText, outline, listFolders, createFolder, updateFolder, deleteFolder,
  listScripts, getScript, createScript, updateScript, deleteScript, restoreScript, listVersions, getVersion, restoreVersion, revisions
};
