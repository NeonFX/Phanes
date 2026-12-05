'use strict';
/**
 * Receitas: uma sequência de chamadas de ferramenta que deu certo num projeto, guardada para repetir em outro.
 *
 * Diário: cada chamada que muda um projeto (pelo MCP ou pela interface, que usa as mesmas ferramentas) fica registrada
 * com os argumentos, os clipes que ela criou e os ids que devolveu. Na hora da chamada, as referências a clipes viram
 * seletores quando dá ("todos os clipes de vídeo", "o primeiro texto", "o clipe criado no passo 2"), e é isso que torna
 * a receita portátil: em outro projeto, o seletor aponta para os clipes de lá.
 *
 * Uma receita é estrutura (ordem, parâmetros, ferramentas), não um visual pronto: os valores criativos ficam nos
 * argumentos e em {{param:nome}} quando a pessoa (ou o agente) quiser trocar a cada uso. Executar repete os passos pelas
 * próprias ferramentas, com as mesmas permissões e validações, e para no primeiro erro (startAt retoma dali).
 *
 * Marcadores aceitos nos argumentos:
 *   {{param:nome}}                      valor informado em params ao executar (ou o default da receita)
 *   {{clips:all|video|audio|image|text|caption|composition}}   ids dos clipes desse tipo, em ordem de tempo
 *   {{clips:track:v1}}                   ids dos clipes da faixa
 *   {{clip:first:video}} {{clip:last:text}}   um clipe
 *   {{step:2.created}} {{step:2.created:0}}   clipes criados pelo passo 2 (lista ou um, em ordem de tempo)
 *   {{step:2:composition.id}}            um campo da resposta do passo 2
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, DB_DIR, uid, atomicWriteJsonSync } = require('../core/storage');

const VERSION = 1;
const DIR = path.join(DB_DIR, 'recipes');
const LIB = path.join(DIR, 'library.json');
const LIMITS = { recipes: 500, steps: 60, journal: 150, entryBytes: 256 * 1024, name: 120, text: 3000, tags: 12 };
const TYPES = ['video', 'audio', 'image', 'text', 'caption', 'composition'];
// ferramentas que não entram em receita: a própria, contas e publicação, projeto/workspace/armazenamento, desfazer
const DENY = /^(recipes|publishing|project_|workspace_|storage_|studio_|timeline_undo|timeline_redo|timeline_restore_revision|render_cancel|kanban_board|script_documents)/;
const UNDO = new Set(['timeline_undo', 'timeline_redo']);
const DROP_ARGS = new Set(['projectId', 'expectedRevision', 'includeTimeline', 'expectedVersion']);
const PLACEHOLDER = /\{\{\s*(projectId|param:[a-zA-Z][\w-]{0,40}|clips:(?:all|video|audio|image|text|caption|composition|track:[\w-]{1,40})|clip:(?:first|last):(?:video|audio|image|text|caption|composition)|step:\d{1,2}\.created(?::\d{1,3})?|step:\d{1,2}:[\w.[\]-]{1,120})\s*\}\}/g;

class RecipeError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; this.statusCode = status; } }
const fail = (code, message, status) => { throw new RecipeError(code, message, status); };
const iso = () => new Date().toISOString();
const clone = v => JSON.parse(JSON.stringify(v));
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const engine = () => require('../core/timeline/timeline-engine').timelineEngine;
const toolDefs = () => require('./schemas').TOOL_DEFINITIONS;

/* ══════════════ Diário de chamadas ══════════════ */

const journalFile = pid => { if (!/^[\w-]{1,100}$/.test(String(pid))) fail('INVALID_ID', 'projectId inválido'); return path.join(DIR, 'journal', `${pid}.json`); };
function readJournal(pid) { const j = readJson(journalFile(pid), null); return j && Array.isArray(j.entries) ? j : { version: VERSION, seq: 0, entries: [] }; }
function writeJournal(pid, j) { fs.mkdirSync(path.dirname(journalFile(pid)), { recursive: true }); atomicWriteJsonSync(journalFile(pid), j); }

/** Índice dos clipes de uma timeline: tipo, faixa e grupos em ordem de tempo. */
function indexOf(tl) {
  const clips = [...(tl?.clips || [])].sort((a, b) => (a.start - b.start) || String(a.trackId).localeCompare(String(b.trackId)) || String(a.id).localeCompare(String(b.id)));
  const byId = new Map(), groups = new Map([['all', clips.map(c => c.id)]]);
  for (const c of clips) {
    byId.set(c.id, c);
    const t = TYPES.includes(c.type) ? c.type : null;
    if (t) { if (!groups.has(t)) groups.set(t, []); groups.get(t).push(c.id); }
    const tk = `track:${c.trackId}`; if (!groups.has(tk)) groups.set(tk, []); groups.get(tk).push(c.id);
  }
  return { byId, groups, revision: tl?.revision ?? null };
}
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

/** Percorre os argumentos: cada string (ou lista de strings) que é id de clipe ganha um seletor ou fica sem resolver. */
function clipRefs(args, idx) {
  const out = [];
  const walk = (v, p) => {
    if (Array.isArray(v)) {
      if (v.length && v.every(x => typeof x === 'string' && idx.byId.has(x))) {
        let sel = null;
        for (const g of ['all', ...TYPES, ...[...idx.groups.keys()].filter(k => k.startsWith('track:'))]) if (idx.groups.has(g) && sameSet(v, idx.groups.get(g))) { sel = `{{clips:${g}}}`; break; }
        out.push({ path: p, ids: [...v], selector: sel });
        return;
      }
      v.forEach((x, i) => walk(x, p ? `${p}.${i}` : String(i)));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, p ? `${p}.${k}` : k);
    } else if (typeof v === 'string' && idx.byId.has(v)) {
      const t = idx.byId.get(v).type, g = idx.groups.get(t) || [];
      out.push({ path: p, ids: [v], single: true, selector: g[0] === v ? `{{clip:first:${t}}}` : g[g.length - 1] === v ? `{{clip:last:${t}}}` : null });
    }
  };
  walk(args, '');
  return out;
}
/** Ids que a resposta devolveu (composição criada, narração, plano…), para o passo seguinte apontar para eles. */
function resultIds(result) {
  const out = [];
  const walk = (v, p, depth) => {
    if (!v || typeof v !== 'object' || depth > 3 || out.length >= 40) return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'timeline' || k.startsWith('_')) continue;
      const here = p ? `${p}.${k}` : k;
      if (typeof x === 'string' && (k === 'id' || /Id$/.test(k)) && !/^(projectId|workspaceId|revision|requestId)$/.test(k) && x.length >= 4 && x.length <= 100) out.push({ path: here, value: x });
      else if (x && typeof x === 'object' && !Array.isArray(x)) walk(x, here, depth + 1);
    }
  };
  walk(result, '', 0);
  return out;
}

/** Antes de uma chamada que muda o projeto: guarda o retrato que o diário precisa. null = não entra no diário. */
function before(pid, tool, args) {
  if (typeof pid !== 'string' || (DENY.test(tool) && !UNDO.has(tool))) return null;
  let idx; try { idx = indexOf(engine().getTimeline(pid)); } catch { return null; }
  if (UNDO.has(tool)) return { pid, tool, undo: true, revision: idx.revision };
  const clean = {};
  for (const [k, v] of Object.entries(args || {})) if (!DROP_ARGS.has(k)) clean[k] = v;
  let size; try { size = JSON.stringify(clean).length; } catch { return null; }
  if (size > LIMITS.entryBytes) return null;
  return { pid, tool, args: clone(clean), refs: clipRefs(clean, idx), beforeIds: new Set(idx.byId.keys()), revision: idx.revision };
}
/** Depois da chamada bem-sucedida: entra no diário com os clipes criados e os ids da resposta. */
function record(pre, result) {
  if (!pre) return null;
  const j = readJournal(pre.pid);
  let after; try { after = indexOf(engine().getTimeline(pre.pid)); } catch { after = { byId: new Map(), groups: new Map([['all', []]]), revision: null }; }
  if (pre.undo) {
    // desfazer/refazer tiram ou devolvem o último passo que mudou a timeline: a receita capturada segue o que ficou
    // só marca quando o passo desfeito é mesmo o último do diário (a timeline estava na revisão que ele deixou)
    if (pre.tool === 'timeline_undo') { const e = [...j.entries].reverse().find(x => x.changed && !x.undone); if (e && e.revAfter === pre.revision) e.undone = true; }
    else {
      let pick = null;
      for (let k = j.entries.length - 1; k >= 0; k--) { const e = j.entries[k]; if (!e.changed) continue; if (e.undone) pick = e; else break; }
      if (pick) { pick.undone = false; pick.revAfter = after.revision; }
    }
    writeJournal(pre.pid, j);
    return null;
  }
  const created = after.groups.get('all').filter(id => !pre.beforeIds.has(id));
  const entry = { seq: ++j.seq, at: iso(), tool: pre.tool, ...(pre.args.action ? { action: pre.args.action } : {}), args: pre.args, refs: pre.refs, created,
    changed: pre.revision !== after.revision, revAfter: after.revision, outIds: resultIds(result), summary: typeof result?.note === 'string' ? result.note.slice(0, 160) : undefined };
  j.entries.push(entry);
  if (j.entries.length > LIMITS.journal) j.entries.splice(0, j.entries.length - LIMITS.journal);
  writeJournal(pre.pid, j);
  return entry.seq;
}
function journal(pid, { limit = 40 } = {}) {
  project(pid);
  const j = readJournal(pid);
  return { projectId: pid, entries: j.entries.slice(-Math.max(1, Math.min(LIMITS.journal, limit))).reverse().map(e => ({
    seq: e.seq, at: e.at, tool: e.tool, action: e.action, summary: e.summary, ...(e.undone ? { undone: true } : {}), created: e.created.length,
    portable: e.refs.every(r => r.selector) ? true : false })), note: 'capture com seqs (ou from/to) transforma estes passos numa receita.' };
}

/* ══════════════ Biblioteca ══════════════ */

function readLib() { const l = readJson(LIB, null); return l && Array.isArray(l.recipes) ? l : { version: VERSION, revision: 0, recipes: [] }; }
function mutateLib(fn) {
  fs.mkdirSync(DIR, { recursive: true });
  const lib = readLib(), out = fn(lib);
  lib.revision += 1; lib.updatedAt = iso();
  atomicWriteJsonSync(LIB, lib);
  return out;
}
const project = pid => { if (!pid || !storage.getProject(pid)) fail('PROJECT_NOT_FOUND', `Projeto não encontrado: ${String(pid).slice(0, 60)}`, 404); return pid; };
const findRecipe = (lib, id) => lib.recipes.find(r => r.id === id) || fail('RECIPE_NOT_FOUND', `Receita não encontrada: ${String(id).slice(0, 60)}. Use action=list.`, 404);
const text = (v, field, max) => { if (v === undefined || v === null) return ''; if (typeof v !== 'string') fail('INVALID_ARGUMENTS', `${field} deve ser texto`); const t = v.trim(); if (t.length > max) fail('INVALID_ARGUMENTS', `${field} passa de ${max} caracteres`); return t; };
const uniqueName = (lib, name, except) => { let n = name, i = 2; while (lib.recipes.some(r => r.id !== except && r.name.toLowerCase() === n.toLowerCase())) n = `${name} (${i++})`; return n; };

function placeholdersOf(v) { const s = JSON.stringify(v); return [...s.matchAll(PLACEHOLDER)].map(m => m[1]); }
/** Valida e normaliza passos e parâmetros (vindos do agente, do diário ou de um arquivo importado). */
function cleanSteps(steps, params) {
  if (!Array.isArray(steps) || !steps.length) fail('INVALID_ARGUMENTS', 'steps: lista de { tool, args, note }.');
  if (steps.length > LIMITS.steps) fail('INVALID_ARGUMENTS', `Uma receita tem até ${LIMITS.steps} passos.`);
  const defs = new Map(toolDefs().map(t => [t.name, t]));
  const out = steps.map((s, i) => {
    if (!s || typeof s !== 'object') fail('INVALID_ARGUMENTS', `steps[${i}] deve ser objeto.`);
    const tool = String(s.tool || '');
    if (!defs.has(tool)) fail('INVALID_ARGUMENTS', `steps[${i}]: ferramenta desconhecida "${tool.slice(0, 60)}".`);
    if (DENY.test(tool)) fail('INVALID_ARGUMENTS', `steps[${i}]: ${tool} não entra em receita (conta, projeto, publicação ou desfazer).`);
    const args = s.args && typeof s.args === 'object' && !Array.isArray(s.args) ? clone(s.args) : {};
    for (const k of DROP_ARGS) delete args[k];
    if (JSON.stringify(args).length > LIMITS.entryBytes) fail('INVALID_ARGUMENTS', `steps[${i}]: argumentos grandes demais.`);
    const raw = JSON.stringify(args).match(/\{\{[^}]*\}\}/g) || [], ok = placeholdersOf(args);
    if (raw.length !== ok.length) fail('INVALID_ARGUMENTS', `steps[${i}]: marcador inválido ${raw.find(r => !new RegExp(PLACEHOLDER.source).test(r))}. Veja a lista na descrição da ferramenta.`);
    for (const p of ok) { const m = /^step:(\d+)/.exec(p); if (m && +m[1] >= i + 1) fail('INVALID_ARGUMENTS', `steps[${i}]: {{${p}}} aponta para um passo que ainda não rodou (passos contam de 1).`); }
    return { tool, args, note: text(s.note, `steps[${i}].note`, 300), ...(s.portable === false ? { portable: false, unresolved: Array.isArray(s.unresolved) ? s.unresolved.slice(0, 20).map(String) : [] } : {}) };
  });
  const ps = (Array.isArray(params) ? params : []).slice(0, 20).map((p, i) => {
    const name = String(p?.name || '');
    if (!/^[a-zA-Z][\w-]{0,40}$/.test(name)) fail('INVALID_ARGUMENTS', `params[${i}].name inválido.`);
    return { name, description: text(p.description, `params[${i}].description`, 300), ...(p.default !== undefined ? { default: clone(p.default) } : {}), required: p.required === true || p.default === undefined };
  });
  const used = new Set(out.flatMap(s => placeholdersOf(s.args)).filter(p => p.startsWith('param:')).map(p => p.slice(6)));
  for (const u of used) if (!ps.some(p => p.name === u)) ps.push({ name: u, description: '', required: true });
  return { steps: out, params: ps };
}
const tagsOf = v => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(t => String(t).trim().toLowerCase()).filter(Boolean).slice(0, LIMITS.tags);
function view(r, { full = false } = {}) {
  const base = { id: r.id, name: r.name, description: r.description, folder: r.folder || null, tags: r.tags, stepCount: r.steps.length, tools: [...new Set(r.steps.map(s => s.tool))],
    params: r.params, portable: r.steps.every(s => s.portable !== false), uses: r.uses || 0, lastRunAt: r.lastRunAt || null, origin: r.origin || null, createdAt: r.createdAt, updatedAt: r.updatedAt };
  return full ? { ...base, notes: r.notes || '', steps: r.steps } : base;
}

function list({ folder, tag, query, limit = 100 } = {}) {
  const q = String(query || '').toLowerCase(), lib = readLib();
  const rows = lib.recipes.filter(r => (!folder || r.folder === folder) && (!tag || r.tags.includes(String(tag).toLowerCase())) &&
    (!q || `${r.name} ${r.description} ${r.tags.join(' ')} ${r.notes || ''}`.toLowerCase().includes(q)));
  return { recipes: rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, Math.max(1, Math.min(500, limit))).map(r => view(r)),
    folders: [...new Set(lib.recipes.map(r => r.folder).filter(Boolean))].sort(), total: lib.recipes.length };
}
const get = id => ({ recipe: view(findRecipe(readLib(), id), { full: true }) });

function save(input = {}, who = {}) {
  const name = text(input.name, 'name', LIMITS.name) || fail('INVALID_ARGUMENTS', 'A receita precisa de nome.');
  const { steps, params } = cleanSteps(input.steps, input.params);
  return mutateLib(lib => {
    if (lib.recipes.length >= LIMITS.recipes) fail('LIMIT_REACHED', 'A biblioteca de receitas está cheia. Apague as que não usa.', 409);
    const r = { id: uid('recipe'), name: uniqueName(lib, name), description: text(input.description, 'description', 500), notes: text(input.notes, 'notes', LIMITS.text),
      folder: text(input.folder, 'folder', 60) || null, tags: tagsOf(input.tags), steps, params, origin: input.origin || { kind: 'authored', by: who.client || null },
      uses: 0, createdAt: iso(), updatedAt: iso(), createdBy: who.client || null };
    lib.recipes.push(r);
    return { note: `Receita salva: "${r.name}" (${steps.length} passo(s))`, recipe: view(r, { full: true }) };
  });
}
function update(id, patch = {}) {
  return mutateLib(lib => {
    const r = findRecipe(lib, id);
    if (patch.name !== undefined) r.name = uniqueName(lib, text(patch.name, 'name', LIMITS.name) || r.name, r.id);
    if (patch.description !== undefined) r.description = text(patch.description, 'description', 500);
    if (patch.notes !== undefined) r.notes = text(patch.notes, 'notes', LIMITS.text);
    if (patch.folder !== undefined) r.folder = text(patch.folder, 'folder', 60) || null;
    if (patch.tags !== undefined) r.tags = tagsOf(patch.tags);
    if (patch.steps !== undefined || patch.params !== undefined) { const c = cleanSteps(patch.steps ?? r.steps, patch.params ?? r.params); r.steps = c.steps; r.params = c.params; }
    r.updatedAt = iso();
    return { note: `Receita alterada: "${r.name}"`, recipe: view(r, { full: true }) };
  });
}
function remove(id) { return mutateLib(lib => { const r = findRecipe(lib, id); lib.recipes = lib.recipes.filter(x => x.id !== id); return { note: `Receita apagada: "${r.name}"`, deleted: r.id }; }); }
function duplicate(id, { name } = {}) {
  return mutateLib(lib => {
    const src = findRecipe(lib, id);
    const r = { ...clone(src), id: uid('recipe'), name: uniqueName(lib, text(name, 'name', LIMITS.name) || `${src.name} (cópia)`), uses: 0, lastRunAt: null, origin: { kind: 'duplicate', from: src.id }, createdAt: iso(), updatedAt: iso() };
    lib.recipes.push(r);
    return { note: `Receita duplicada: "${r.name}"`, recipe: view(r, { full: true }) };
  });
}

/** Passos do diário viram receita: referências a clipes trocadas pelos seletores; o que não tem seletor fica marcado. */
function capture(pid, input = {}, who = {}) {
  project(pid);
  const j = readJournal(pid);
  let picked;
  if (Array.isArray(input.seqs) && input.seqs.length) picked = input.seqs.map(s => j.entries.find(e => e.seq === Number(s)) || fail('INVALID_ARGUMENTS', `seq ${s} não está no diário (veja action=journal).`));
  else { const from = Number(input.from) || 0, to = Number(input.to) || Infinity; picked = j.entries.filter(e => e.seq >= from && e.seq <= to); if (input.last) picked = picked.slice(-Math.max(1, Math.min(LIMITS.steps, input.last))); }
  picked = picked.filter(e => !e.undone).sort((a, b) => a.seq - b.seq);
  if (!picked.length) fail('INVALID_ARGUMENTS', 'Nenhum passo do diário nessa seleção (os desfeitos ficam de fora).');
  if (picked.length > LIMITS.steps) fail('INVALID_ARGUMENTS', `Selecione até ${LIMITS.steps} passos.`);
  const steps = picked.map((e, i) => {
    const args = clone(e.args), unresolved = [];
    for (const ref of e.refs) {
      // primeiro: clipe criado por um passo anterior desta receita (o mais preciso); depois o seletor; senão fica o id literal
      let value = null;
      const origin = ref.ids.map(id => { for (let k = i - 1; k >= 0; k--) { const at = picked[k].created.indexOf(id); if (at >= 0) return { k, at }; } return null; });
      if (origin.every(Boolean)) {
        const ks = new Set(origin.map(o => o.k)), k = origin[0].k;
        if (ref.single) value = `{{step:${k + 1}.created:${origin[0].at}}}`;
        else if (ks.size === 1 && sameSet(ref.ids, picked[k].created)) value = `{{step:${k + 1}.created}}`;
        else value = origin.map(o => `{{step:${o.k + 1}.created:${o.at}}}`);
      }
      if (!value) value = ref.selector;
      if (value) setPath(args, ref.path, value); else unresolved.push(ref.path || '(argumento)');
    }
    // ids devolvidos por passos anteriores (composição criada, narração…) viram referência à resposta
    for (let k = 0; k < i; k++) for (const o of picked[k].outIds || []) replaceValue(args, o.value, `{{step:${k + 1}:${o.path}}}`);
    if (/^media_import|^media_relink/.test(e.tool)) unresolved.push('arquivo do computador');
    return { tool: e.tool, args, note: e.summary || '', ...(unresolved.length ? { portable: false, unresolved } : {}) };
  });
  const out = save({ name: input.name || `Receita de ${storage.getProject(pid).title || pid}`, description: input.description, notes: input.notes, folder: input.folder, tags: input.tags, steps, params: input.params,
    origin: { kind: 'journal', projectId: pid, seqs: picked.map(e => e.seq), by: who.client || null } }, who);
  const bad = out.recipe.steps.map((s, i) => s.portable === false ? { step: i + 1, tool: s.tool, unresolved: s.unresolved } : null).filter(Boolean);
  return { ...out, portability: bad.length ? { portable: false, steps: bad, hint: 'Esses passos apontam para clipes específicos deste projeto. Troque por um seletor ({{clips:video}}, {{clip:first:text}}…) com action=update, ou rode com includeNonPortable só neste projeto.' } : { portable: true } };
}
function setPath(obj, p, value) {
  if (!p) return;
  const keys = p.split('.'); let o = obj;
  for (let i = 0; i < keys.length - 1; i++) o = o[keys[i]];
  o[keys[keys.length - 1]] = value;
}
function replaceValue(obj, from, to) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === from) obj[k] = to;
    else if (v && typeof v === 'object') replaceValue(v, from, to);
  }
}

/* ══════════════ Executar ══════════════ */

function resolveArgs(args, ctx) {
  const one = key => {
    if (key === 'projectId') return ctx.pid;
    if (key.startsWith('param:')) { const n = key.slice(6); if (!(n in ctx.params)) fail('PARAM_REQUIRED', `Falta o parâmetro "${n}" (params).`); return ctx.params[n]; }
    if (key.startsWith('clips:') || key.startsWith('clip:')) {
      const idx = indexOf(engine().getTimeline(ctx.pid));
      if (key.startsWith('clips:')) { const g = idx.groups.get(key.slice(6)) || []; if (!g.length) fail('SELECTOR_EMPTY', `{{${key}}}: este projeto não tem clipes assim.`); return [...g]; }
      const [, which, type] = key.split(':'), g = idx.groups.get(type) || [];
      if (!g.length) fail('SELECTOR_EMPTY', `{{${key}}}: este projeto não tem clipe de ${type}.`);
      return which === 'first' ? g[0] : g[g.length - 1];
    }
    const m = /^step:(\d+)(?:\.created(?::(\d+))?|:(.+))$/.exec(key);
    const prev = ctx.results[Number(m[1]) - 1] || fail('STEP_REFERENCE', `{{${key}}}: o passo ${m[1]} não rodou nesta execução.`);
    if (key.includes('.created')) { if (m[2] === undefined) return [...prev.created]; const id = prev.created[Number(m[2])]; if (!id) fail('STEP_REFERENCE', `{{${key}}}: o passo ${m[1]} criou ${prev.created.length} clipe(s).`); return id; }
    let v = prev.result; for (const k of m[3].split('.')) v = v?.[k];
    if (v === undefined) fail('STEP_REFERENCE', `{{${key}}}: a resposta do passo ${m[1]} não tem ${m[3]}.`);
    return v;
  };
  const walk = v => {
    if (typeof v === 'string') {
      const whole = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(v);
      if (whole && new RegExp(`^${PLACEHOLDER.source}$`).test(v)) return one(whole[1]);
      return v.replace(PLACEHOLDER, (_, k) => { const r = one(k); return Array.isArray(r) ? r.join(', ') : String(r); });
    }
    // dentro de uma lista, um marcador que vira lista ({{clips:video}}, {{step:2.created}}) entra achatado
    if (Array.isArray(v)) return v.flatMap(x => { const r = walk(x); return typeof x === 'string' && Array.isArray(r) ? r : [r]; });
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(args);
}

/**
 * Repete a receita no projeto. Cada passo passa pela ferramenta de verdade (mesmas permissões, validação e registro);
 * para no primeiro erro e devolve onde parou. dryRun mostra os argumentos resolvidos sem mudar nada.
 */
async function run(id, pid, { params = {}, dryRun = false, startAt = 1, includeNonPortable = false } = {}, context = {}) {
  project(pid);
  const recipe = findRecipe(readLib(), id);
  const values = {};
  for (const p of recipe.params) { if (params[p.name] !== undefined) values[p.name] = params[p.name]; else if (p.default !== undefined) values[p.name] = p.default; }
  const missing = recipe.params.filter(p => !(p.name in values)).map(p => p.name);
  if (missing.length && !dryRun) fail('PARAM_REQUIRED', `Faltam parâmetros: ${missing.join(', ')}.`);
  const { executeMcpTool } = require('./tools');
  const defs = new Map(toolDefs().map(t => [t.name, t]));
  const ctx = { pid, params: values, results: [] }, out = [];
  const first = Math.max(1, Math.min(recipe.steps.length, Number(startAt) || 1));
  for (let i = 0; i < recipe.steps.length; i++) {
    const s = recipe.steps[i];
    if (i + 1 < first) { ctx.results.push({ created: [], result: null }); out.push({ step: i + 1, tool: s.tool, status: 'skipped', reason: 'antes de startAt' }); continue; }
    if (s.portable === false && !includeNonPortable) { ctx.results.push({ created: [], result: null }); out.push({ step: i + 1, tool: s.tool, status: 'skipped', reason: `aponta para clipes de outro projeto (${(s.unresolved || []).join(', ')})` }); continue; }
    let args;
    try { args = resolveArgs(s.args, ctx); }
    catch (err) {
      if (dryRun) { out.push({ step: i + 1, tool: s.tool, status: 'unresolved', error: err.message }); ctx.results.push({ created: [], result: null }); continue; }
      out.push({ step: i + 1, tool: s.tool, status: 'failed', error: err.message, code: err.code });
      return finish(recipe, pid, out, { stoppedAt: i + 1, dryRun });
    }
    if (defs.get(s.tool)?.inputSchema?.properties?.projectId) args = { projectId: pid, ...args };
    if (dryRun) { out.push({ step: i + 1, tool: s.tool, status: 'ready', args }); ctx.results.push({ created: [], result: null }); continue; }
    const beforeIds = new Set(indexOf(engine().getTimeline(pid)).byId.keys());
    try {
      const result = await executeMcpTool(s.tool, args, { ...context, recipeRun: recipe.id });
      const created = indexOf(engine().getTimeline(pid)).groups.get('all').filter(x => !beforeIds.has(x));
      ctx.results.push({ created, result });
      out.push({ step: i + 1, tool: s.tool, status: 'done', created: created.length, ...(typeof result?.note === 'string' ? { note: result.note.slice(0, 160) } : {}) });
    } catch (err) {
      out.push({ step: i + 1, tool: s.tool, status: 'failed', error: String(err.message || err).slice(0, 400), code: err.code });
      return finish(recipe, pid, out, { stoppedAt: i + 1 });
    }
  }
  return finish(recipe, pid, out, { dryRun });
}
function finish(recipe, pid, steps, { stoppedAt = null, dryRun = false } = {}) {
  const done = steps.filter(s => s.status === 'done').length;
  if (!dryRun && done) mutateLib(lib => { const r = lib.recipes.find(x => x.id === recipe.id); if (r) { r.uses = (r.uses || 0) + 1; r.lastRunAt = iso(); r.lastProjectId = pid; } });
  return { recipeId: recipe.id, name: recipe.name, projectId: pid, dryRun, completed: !stoppedAt && !dryRun, done, steps,
    ...(stoppedAt ? { stoppedAt, next: `Corrija o motivo e rode de novo com startAt=${stoppedAt} (os passos antes dele já estão no projeto; o desfazer da timeline volta cada um).` } : {}),
    note: dryRun ? `Simulação de "${recipe.name}": nada mudou` : stoppedAt ? `Receita "${recipe.name}" parou no passo ${stoppedAt}` : `Receita "${recipe.name}" aplicada: ${done} passo(s)` };
}

/* ══════════════ Arquivo (levar a outro computador) ══════════════ */

const FORMAT = 'phanes-recipe';
function exportRecipe(id, { projectId } = {}) {
  const r = findRecipe(readLib(), id);
  const doc = { format: FORMAT, version: VERSION, exportedAt: iso(), recipe: { name: r.name, description: r.description, notes: r.notes || '', folder: r.folder, tags: r.tags, params: r.params, steps: r.steps } };
  if (!projectId) return { document: doc };
  project(projectId);
  const dir = path.join(storage.projectPaths(projectId).exports, 'recipes');
  fs.mkdirSync(dir, { recursive: true });
  const slug = r.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'receita';
  const file = path.join(dir, `${slug}.recipe.json`);
  atomicWriteJsonSync(file, doc);
  return { document: doc, file, note: `Receita exportada: ${path.basename(file)}` };
}
function importRecipe({ document, file, projectId } = {}, who = {}) {
  let doc = document;
  if (!doc && file) {
    const f = path.resolve(String(file));
    if (who.transport !== 'web') {
      // o agente só lê arquivo de dentro do projeto
      const base = projectId ? storage.projectPaths(project(projectId)).base : null;
      if (!base || path.relative(base, f).startsWith('..') || path.isAbsolute(path.relative(base, f))) fail('SOURCE_NOT_ALLOWED', 'O arquivo da receita precisa estar dentro da pasta do projeto.', 403);
    }
    try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { fail('INVALID_FILE', 'Não consegui ler esse arquivo de receita (JSON).'); }
  }
  if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch { fail('INVALID_FILE', 'document não é JSON.'); } }
  if (!doc || doc.format !== FORMAT || !doc.recipe) fail('INVALID_FILE', 'Não é um arquivo de receita (format "phanes-recipe").');
  const r = doc.recipe;
  return save({ ...r, origin: { kind: 'import', file: file ? path.basename(String(file)) : null } }, who);
}

module.exports = { before, record, journal, list, get, save, update, remove, duplicate, capture, run, exportRecipe, importRecipe, indexOf, clipRefs, resolveArgs, PLACEHOLDER, DENY, RecipeError, VERSION };
