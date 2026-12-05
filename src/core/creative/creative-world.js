'use strict';
/**
 * Mundos visuais persistentes (creative_world).
 *
 * Um mundo é UMA fonte autoral (HTML/Canvas/SVG/Three.js, contrato do Creative Engine) com um
 * relógio próprio, objetos persistentes e estados compartilhados. Planos (shots) são intervalos do
 * tempo do mundo instanciados como composições comuns do Creative Engine — mesmo sandbox, mesmo
 * render, mesma revisão e o mesmo attach na timeline canônica. Não há compositor paralelo.
 *
 * Por que existe: "A linha" provou que continuidade autoral (um objeto que muda de papel ao longo de
 * várias cenas) supera cartões trocados, mas exigia instanciar o mesmo template à mão em cada plano
 * e re-renderizar tudo a cada ajuste. Aqui:
 *   - editar o mundo propaga para todos os planos (cada um exige novo render e revisão);
 *   - editar só os parâmetros de um plano invalida só aquele plano (cache por dependência);
 *   - objetos e estados ficam declarados (window.__creativeContext.world; kit: world(), stateAt, roleOf)
 *     e podem ser lidos pelo plano editorial e pela revisão.
 *
 * O mundo não decide nada: forma, objetos e quando usá-lo são decisões do agente.
 */
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJsonSync, atomicWriteFileSync } = require('../lib/atomic-fs');
const { creativeEngine: engine, projectDir, validId, readJson, fail, sha, stable } = require('./creative-engine');
const { timelineEngine } = require('../timeline/timeline-engine');

const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const r3 = v => Math.round(v * 1000) / 1000;
function dir(pid, id) { const d = path.join(projectDir(pid).analysis, 'worlds', validId(id)); return d; }
function deepMerge(a, b) {
  if (b === null) return undefined;
  if (Array.isArray(b) || typeof b !== 'object' || typeof a !== 'object' || a === null || Array.isArray(a)) return clone(b);
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) { const m = deepMerge(a[k], v); if (m === undefined) delete out[k]; else out[k] = m; }
  return out;
}
const shotCompositionId = (worldId, shotId) => `w-${worldId}-${shotId}`.slice(0, 120);

/* ---------------------------------------------------------------- âncoras na fala
 * Um keyframe de estado (ou um papel de objeto) pode marcar o tempo por uma citação da fala editada
 * em vez de um número: { at: { quote: 'menopausa', nth: 0, edge: 'start', offset: -0.1 } }
 * (nth começa em 0, como cue() do kit: nth 1 = segunda ocorrência).
 * A âncora é resolvida no tempo do MUNDO (palavra na timeline − world.timelineStart) toda vez que os
 * planos são avaliados; se a narração for cortada ou movida, só os planos cujo estado efetivo muda
 * ficam desatualizados. Âncora não encontrada nunca vira número inventado: é removida e reportada. */
const isAnchor = v => v && typeof v === 'object' && !Array.isArray(v) && typeof v.quote === 'string';
const foldW = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%$]+/g, ' ').trim();
function speechWords(pid) {
  const tl = timelineEngine.getTimeline(pid); tl.projectId = pid;
  return require('../review/review-evidence').reviewEvidence.editedWords(tl).sort((a, b) => a.start - b.start);
}
function findQuote(ws, a) {
  const needle = foldW(a.quote).split(' ').filter(Boolean); if (!needle.length) return null;
  const nth = Math.max(0, Math.round(Number(a.nth) || 0)); let seen = -1;
  for (let i = 0; i + needle.length <= ws.length; i++) {
    if (Number.isFinite(a.after) && ws[i].start < a.after - 1e-3) continue;
    if (needle.every((n, k) => foldW(ws[i + k].text) === n) && ++seen === nth) return a.edge === 'end' ? ws[i + needle.length - 1].end : ws[i].start;
  }
  return null;
}
const isKeyframes = v => Array.isArray(v) && v.length > 0 && v.every(k => k && typeof k === 'object' && 'at' in k);
/** Cópia de state/objects com âncoras resolvidas (tempo do mundo) + relatório de cada âncora. */
function resolveAnchors(pid, world) {
  const anchors = []; let ws = null;
  const origin = Number(world.timelineStart) || 0;
  const resolve = (a, where) => {
    ws ||= speechWords(pid);
    const t = findQuote(ws, { ...a, after: Number.isFinite(Number(a.after)) && a.after !== null ? Number(a.after) + origin : undefined });
    const at = t === null ? null : r3(t - origin + (Number(a.offset) || 0));
    anchors.push({ where, quote: String(a.quote).slice(0, 120), nth: Math.max(0, Math.round(Number(a.nth) || 0)), edge: a.edge || 'start', resolved: at });
    return at;
  };
  const walk = (v, where) => {
    if (Array.isArray(v)) {
      const arr = v.map((x, i) => walk(x, `${where}[${i}]`));
      if (!isKeyframes(arr)) return arr;
      return arr.filter(k => k.at !== null).sort((a, b) => a.at - b.at); // sem âncora resolvida: fora
    }
    if (!v || typeof v !== 'object') return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = (k === 'at' && isAnchor(x)) ? resolve(x, `${where}.at`) : walk(x, `${where}.${k}`);
    return out;
  };
  return { state: walk(world.state || {}, 'state'), objects: walk(world.objects || [], 'objects'), anchors };
}
/** Keyframes que podem influenciar um plano [from, to). kit.stateAt nunca lê um keyframe i ≥ 1 com
 *  at ≥ to quando wt < to (retorna antes de chegar nele), então só esses são removidos. O primeiro
 *  keyframe fica sempre (é o valor devolvido antes dele). Keyframes anteriores continuam todos: a
 *  interpolação encadeia o estado anterior e não é exata em p=1, por isso cortar o prefixo NÃO seria
 *  seguro. */
function stateForShot(state, to) {
  const cut = v => {
    if (isKeyframes(v) && v.every(k => Number.isFinite(k.at))) return v.filter((k, i) => i === 0 || k.at < to);
    if (Array.isArray(v)) return v.map(cut);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)]));
    return v;
  };
  return cut(state);
}

class CreativeWorld {
  list(pid) {
    const root = path.join(projectDir(pid).analysis, 'worlds');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => readJson(path.join(root, e.name, 'world.json'), null)).filter(Boolean);
  }
  get(pid, id) {
    const w = readJson(path.join(dir(pid, id), 'world.json'), null);
    if (!w) fail('WORLD_NOT_FOUND', `Mundo não encontrado: ${id}`, 404);
    return w;
  }
  source(pid, id) { this.get(pid, id); return fs.readFileSync(path.join(dir(pid, id), 'source.html'), 'utf8'); }
  hashOf(world, html) { return sha(stable({ html, parameters: world.parameters, parameterSchema: world.parameterSchema, assets: world.assets, objects: world.objects, state: world.state, width: world.width, height: world.height, fps: world.fps, sync: world.sync })); }

  /** Cria ou atualiza o mundo. Atualizar exige expectedHash; aceita patch de parâmetros e trocas exatas no código. */
  save(pid, input = {}, client = 'mcp-client') {
    const id = validId(input.worldId || `world-${Date.now().toString(36)}`);
    const d = dir(pid, id), existing = readJson(path.join(d, 'world.json'), null);
    if (existing && input.expectedHash !== existing.worldHash) fail('WORLD_CONFLICT', 'expectedHash deve ser o worldHash atual (recarregue o mundo)', 409);
    let html = existing ? fs.readFileSync(path.join(d, 'source.html'), 'utf8') : '';
    if (input.html !== undefined) html = String(input.html);
    for (const e of input.sourceEdits || []) {
      const n = html.split(e.find).length - 1;
      if (!e.find || n === 0) fail('EDIT_NOT_FOUND', `Trecho não encontrado no código do mundo: ${String(e.find).slice(0, 60)}`);
      if (n > 1 && !e.all) fail('EDIT_AMBIGUOUS', `Trecho aparece ${n} vezes; dê mais contexto ou all=true`);
      html = e.all ? html.split(e.find).join(e.replace) : html.replace(e.find, () => e.replace);
    }
    if (!html.trim() || Buffer.byteLength(html) > 512 * 1024) fail('INVALID_SOURCE', 'O mundo precisa de 1–524288 bytes de HTML/CSS/JS (contrato __creativeRender ou __timelines)');
    const base = existing || { id, createdAt: new Date().toISOString(), createdBy: client, shots: [], parameters: {}, parameterSchema: {}, assets: [], objects: [], state: {} };
    const world = {
      ...base,
      name: String(input.name ?? base.name ?? 'Mundo').slice(0, 160),
      intent: String(input.intent ?? base.intent ?? '').slice(0, 2000),
      visualLanguage: input.visualLanguage !== undefined ? clone(input.visualLanguage) : base.visualLanguage,
      parameters: input.parametersPatch ? deepMerge(base.parameters, input.parametersPatch) : clone(input.parameters ?? base.parameters),
      parameterSchema: clone(input.parameterSchema ?? base.parameterSchema),
      assets: clone(input.assets ?? base.assets),
      objects: clone(input.objects ?? base.objects),
      state: input.statePatch ? deepMerge(base.state, input.statePatch) : clone(input.state ?? base.state),
      width: input.width ?? base.width, height: input.height ?? base.height, fps: input.fps ?? base.fps,
      // world t=0 → instante da timeline; planos herdam (podem sobrescrever para revisitar o mundo depois)
      timelineStart: input.timelineStart !== undefined ? Number(input.timelineStart) : base.timelineStart ?? 0,
      sync: input.sync !== undefined ? clone(input.sync) : base.sync,
      updatedAt: new Date().toISOString(), updatedBy: client
    };
    if (!Array.isArray(world.objects) || world.objects.length > 60) fail('INVALID_OBJECTS', 'objects: até 60 objetos persistentes [{id, description, roles:[{at, meaning}]}]');
    for (const o of world.objects) { validId(o.id); if (o.roles && (!Array.isArray(o.roles) || o.roles.length > 40)) fail('INVALID_OBJECTS', `roles de ${o.id}: até 40 [{at, meaning}]`); }
    if (Buffer.byteLength(stable({ objects: world.objects, state: world.state })) > 96 * 1024) fail('WORLD_STATE_TOO_LARGE', 'objects+state excedem 96 KiB');
    world.worldHash = this.hashOf(world, html);
    fs.mkdirSync(d, { recursive: true });
    if (existing) { const h = path.join(d, 'history'); fs.mkdirSync(h, { recursive: true }); atomicWriteJsonSync(path.join(h, `${existing.worldHash}.json`), { world: existing, html: fs.readFileSync(path.join(d, 'source.html'), 'utf8') }); }
    atomicWriteFileSync(path.join(d, 'source.html'), html);
    atomicWriteJsonSync(path.join(d, 'world.json'), world);
    return { world, changed: !existing || existing.worldHash !== world.worldHash, stale: this.staleShots(pid, world), next: world.shots.length ? 'Propague com action=sync-shots (só planos afetados mudam), depois render (draft para movimento) → observe → review → attach.' : 'Defina planos com action=shot {shotId, from, to}.' };
  }

  /** Entrada efetiva de um plano: o que determina a composição. Mesma entrada → mesma composição (sem re-render). */
  shotInput(pid, world, shot, resolved = resolveAnchors(pid, world)) {
    const html = this.source(pid, world.id);
    const timelineStart = shot.timelineStart ?? (Number(world.timelineStart) || 0) + shot.from;
    const parameters = shot.parameters ? deepMerge(world.parameters, shot.parameters) : clone(world.parameters);
    return {
      compositionId: shotCompositionId(world.id, shot.id), mode: 'code', name: `${world.name} · ${shot.id}`, html,
      parameters, parameterSchema: world.parameterSchema, assets: world.assets,
      duration: r3(shot.to - shot.from), ...(world.fps ? { fps: world.fps } : {}), ...(world.width ? { width: world.width, height: world.height } : {}),
      timeOffset: shot.from,
      ...(world.sync ? { sync: { ...world.sync, timelineStart, mediaName: undefined, mediaStart: undefined } } : {}),
      // estado efetivo do plano: âncoras resolvidas e só os keyframes que podem afetar [from, to).
      // sharedHash cobre o que vale para todos os planos (fonte, assets, esquema, objetos); o estado
      // entra pelo próprio conteúdo, então mudar um keyframe tardio não invalida planos anteriores.
      world: { id: world.id, shotId: shot.id, from: shot.from, to: shot.to, worldHash: this.sharedHash(world, html, resolved), objects: resolved.objects, state: stateForShot(resolved.state, shot.to) },
      rationale: `Plano ${shot.id} do mundo ${world.name}: ${shot.intent || world.intent || ''}`.slice(0, 2000)
    };
  }
  inputKey(input) { const { rationale, name, ...rest } = input; return sha(stable(rest)); }
  sharedHash(world, html, resolved) { return sha(stable({ html, parameterSchema: world.parameterSchema, assets: world.assets, objects: resolved.objects, width: world.width, height: world.height, fps: world.fps, sync: world.sync })).slice(0, 40); }
  /** Âncoras de fala do mundo e onde caem agora (tempo do mundo); as não encontradas ficam listadas. */
  anchors(pid, worldId) { const w = this.get(pid, worldId), r = resolveAnchors(pid, w); return { worldId: w.id, timelineStart: Number(w.timelineStart) || 0, anchors: r.anchors, unresolved: r.anchors.filter(a => a.resolved === null) }; }

  /** Cria/atualiza um plano (intervalo do tempo do mundo). Só a composição deste plano muda. */
  async shot(pid, input, client) {
    const world = this.get(pid, input.worldId);
    const shotId = validId(input.shotId);
    const old = world.shots.find(s => s.id === shotId);
    const from = Number(input.from ?? old?.from), to = Number(input.to ?? old?.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to - from < .5 || to - from > 120) fail('INVALID_SHOT', 'Plano: from/to no tempo do mundo, 0,5–120 s');
    const shot = { id: shotId, from: r3(from), to: r3(to), intent: String(input.intent ?? old?.intent ?? '').slice(0, 1000),
      parameters: input.parametersPatch ? deepMerge(old?.parameters || {}, input.parametersPatch) : clone(input.parameters ?? old?.parameters),
      ...(input.timelineStart !== undefined ? { timelineStart: Number(input.timelineStart) } : old?.timelineStart !== undefined ? { timelineStart: old.timelineStart } : {}) };
    world.shots = [...world.shots.filter(s => s.id !== shotId), shot].sort((a, b) => a.from - b.from);
    atomicWriteJsonSync(path.join(dir(pid, world.id), 'world.json'), world);
    return this.materialize(pid, world, shot, client);
  }
  async materialize(pid, world, shot, client, resolved) {
    const input = this.shotInput(pid, world, shot, resolved), key = this.inputKey(input);
    let existing = null; try { existing = engine.get(pid, input.compositionId); } catch {}
    if (existing?.worldInputKey === key) return { shotId: shot.id, compositionId: input.compositionId, unchanged: true, sourceHash: existing.sourceHash, reviewed: existing.review?.approved === true && existing.review?.sourceHash === existing.sourceHash };
    const r = await engine.create(pid, { ...input, ...(existing ? { expectedHash: existing.sourceHash } : {}), client });
    // marca a entrada que gerou esta versão (para detectar planos desatualizados sem re-render)
    const specFile = path.join(projectDir(pid).compositions, input.compositionId, 'spec.json');
    const spec = readJson(specFile, null); spec.worldInputKey = key; atomicWriteJsonSync(specFile, spec);
    return { shotId: shot.id, compositionId: input.compositionId, unchanged: false, sourceHash: r.composition.sourceHash, reviewRequired: true };
  }
  staleShots(pid, world) {
    const out = []; let resolved; try { resolved = resolveAnchors(pid, world); } catch {}
    for (const s of world.shots) {
      let spec = null; try { spec = engine.get(pid, shotCompositionId(world.id, s.id)); } catch {}
      let key = null; try { key = this.inputKey(this.shotInput(pid, world, s, resolved)); } catch {}
      if (!spec || spec.worldInputKey !== key) out.push(s.id);
    }
    return out;
  }
  /** Propaga a versão atual do mundo aos planos desatualizados (ou aos listados). */
  async syncShots(pid, input, client) {
    const world = this.get(pid, input.worldId), only = input.shotIds ? new Set(input.shotIds) : null, results = [];
    const resolved = resolveAnchors(pid, world);
    for (const s of world.shots) if (!only || only.has(s.id)) results.push(await this.materialize(pid, world, s, client, resolved));
    const unresolved = resolved.anchors.filter(a => a.resolved === null);
    return { worldHash: world.worldHash, shots: results, ...(resolved.anchors.length ? { anchors: { total: resolved.anchors.length, unresolved } } : {}), next: 'Renderize os planos alterados (quality=draft primeiro), observe o movimento e revise antes de attach/refresh.' };
  }
  removeShot(pid, input) {
    const world = this.get(pid, input.worldId);
    const n = world.shots.length; world.shots = world.shots.filter(s => s.id !== input.shotId);
    if (n === world.shots.length) fail('SHOT_NOT_FOUND', 'Plano não encontrado');
    atomicWriteJsonSync(path.join(dir(pid, world.id), 'world.json'), world);
    return { ok: true, note: 'A composição do plano continua no projeto (clipes anexados não são removidos).' };
  }
  /** Estado de cada plano: composição, revisão, render, clipes na timeline e custo medido/estimado. */
  status(pid, worldId) {
    const world = this.get(pid, worldId), tl = timelineEngine.getTimeline(pid), stale = new Set(this.staleShots(pid, world));
    let totalFrames = 0, estMs = 0;
    const shots = world.shots.map(s => {
      const cid = shotCompositionId(world.id, s.id);
      let spec = null; try { spec = engine.get(pid, cid); } catch {}
      const stats = spec ? readJson(path.join(projectDir(pid).compositions, cid, 'render-stats.json'), {}) : {};
      const frames = Math.round((s.to - s.from) * (spec?.fps || 30));
      const msPerFrame = stats.final?.msPerFrame || stats.draft?.msPerFrame || null;
      totalFrames += frames; if (msPerFrame) estMs += msPerFrame * frames;
      const clips = tl.clips.filter(c => c.compositionId === cid).map(c => ({ clipId: c.id, start: c.start, duration: c.duration, trackId: c.trackId, current: c.mediaName === spec?.renderedMediaName }));
      return { ...s, compositionId: cid, exists: Boolean(spec), stale: stale.has(s.id), sourceHash: spec?.sourceHash, rendered: Boolean(spec?.renderedMediaName), reviewed: Boolean(spec?.review?.approved && spec.review.sourceHash === spec.sourceHash), clips, frames, msPerFrame };
    });
    let anchors; try { const r = resolveAnchors(pid, world); if (r.anchors.length) anchors = { total: r.anchors.length, unresolved: r.anchors.filter(a => a.resolved === null), resolved: r.anchors.filter(a => a.resolved !== null).slice(0, 60) }; } catch {}
    return { world: { id: world.id, name: world.name, worldHash: world.worldHash, intent: world.intent, objects: world.objects, visualLanguage: world.visualLanguage }, shots, anchors, cost: { totalFrames, measuredEstimateSeconds: estMs ? Math.round(estMs / 1000) : null, note: 'Estimativa = ms/quadro do último render de cada plano × quadros; planos sem medição ficam de fora. Use quality=draft para iterar.' } };
  }
  history(pid, worldId) {
    const h = path.join(dir(pid, worldId), 'history');
    if (!fs.existsSync(h)) return { versions: [] };
    return { versions: fs.readdirSync(h).filter(f => f.endsWith('.json')).map(f => { const v = readJson(path.join(h, f), {}); return { worldHash: v.world?.worldHash, updatedAt: v.world?.updatedAt, updatedBy: v.world?.updatedBy }; }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) };
  }
  revert(pid, input, client) {
    const world = this.get(pid, input.worldId);
    const v = readJson(path.join(dir(pid, world.id), 'history', `${validId(input.toHash)}.json`), null);
    if (!v) fail('VERSION_NOT_FOUND', 'Versão do mundo não encontrada');
    const { worldHash, shots, ...rest } = v.world;
    return this.save(pid, { ...rest, worldId: world.id, html: v.html, expectedHash: input.expectedHash }, client);
  }
}
module.exports = { creativeWorld: new CreativeWorld(), shotCompositionId };
