'use strict';
// motion_scene: cria, edita, olha e inspeciona cenas de motion (clipes type=motion) sobre a timeline canônica.
// Toda escrita passa por timelineEngine.applyOperations (revisão, histórico, undo, auditoria).
const { MOTION_TOOL_DEFINITIONS, MOTION_EDIT_ACTIONS } = require('../schemas/motion');

const names = new Set(MOTION_TOOL_DEFINITIONS.map(t => t.name));
const fail = (code, message, agentHint) => { throw Object.assign(new Error(message), { code }, agentHint ? { agentHint } : {}); };
const image = (buffer, mimeType = 'image/jpeg') => ({ data: buffer.toString('base64'), mimeType });
const r1 = v => Math.round(v * 10) / 10;

function motionActionScope(name, action) {
  if (!names.has(name)) return null;
  return MOTION_EDIT_ACTIONS[name]?.includes(action) ? 'edit' : 'read';
}

let measureCtx = null;
/** Contexto 2D do Node só para medir texto (mesmas fontes do export). */
function measurer() {
  if (measureCtx === null) {
    try {
      const lib = require('@napi-rs/canvas');
      require('../../core/fonts').registerBundledFonts(lib);
      measureCtx = lib.createCanvas(8, 8).getContext('2d');
    } catch { measureCtx = false; }
  }
  return measureCtx ? P => require('../../engine/motion-graph').layoutText(measureCtx, P) : undefined;
}

/** Nó com composition=<id>: usa o vídeo renderizado da composição autoral (Three.js/GLB/shader) como mídia. */
function resolveCompositions(pid, value) {
  const walk = v => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    if (typeof v.composition === 'string') {
      const { creativeEngine } = require('../../core/creative/creative-engine');
      const spec = creativeEngine.get(pid, v.composition);
      if (!spec.renderedMediaName) fail('COMPOSITION_NOT_RENDERED', `A composição ${v.composition} ainda não foi renderizada (creative_composition action=render)`);
      v.mediaName = spec.renderedMediaName;
      if (!v.type) v.type = 'video';
      delete v.composition;
    }
    for (const k of Object.keys(v)) if (v[k] && typeof v[k] === 'object') walk(v[k]);
  };
  walk(value);
  return value;
}

function motionClips(tl, clipId) {
  const clips = tl.clips.filter(c => c.type === 'motion' && (!clipId || c.id === clipId));
  if (clipId && !clips.length) fail('CLIP_NOT_FOUND', `Cena motion não encontrada: ${clipId}`);
  return clips;
}
const spread = (d, n) => Array.from({ length: n }, (_, i) => r1(Math.min(d - 0.05, (d * (i + 0.5)) / n)));

/**
 * Legibilidade e enquadramento de uma cena: texto pequeno, fora da área segura, textos sobrepostos, elementos
 * visíveis fora do quadro. Geometria real (texto medido com as fontes do export, câmera e hierarquia aplicadas).
 */
function inspectClip(clip, tl, times) {
  const G = require('../../engine/motion-graph');
  const W = Number(tl.settings?.width) || 1920, H = Number(tl.settings?.height) || 1080;
  const k = Math.min(W, H) / 1080;
  const safe = { x0: W * 0.05, y0: H * 0.05, x1: W * 0.95, y1: H * 0.95 };
  const measure = measurer();
  const issues = new Map();
  const note = (key, o) => { const cur = issues.get(key); if (cur) cur.at.push(o.at); else issues.set(key, { ...o, at: [o.at] }); };
  const frames = [];
  // texto ainda escondido pelos animators (modo in antes do início, ou out já terminado): não conta como visível
  const nodes = new Map((clip.graph?.nodes || []).map(n => [n.id, n]));
  const localT = (id, t) => { let lt = t; for (let n = nodes.get(id); n; n = n.parent ? nodes.get(n.parent) : null) lt -= Number(n.timeOffset) || 0; return lt; };
  const animatorHidden = (id, t) => {
    const list = nodes.get(id)?.animators;
    if (!Array.isArray(list) || !list.length) return false;
    const lt = localT(id, t);
    return list.some(a => {
      const fromZero = a.from && Number(a.from.opacity) === 0, toZero = a.to && Number(a.to.opacity) === 0;
      if (a.mode === 'in' && fromZero) return lt < (Number(a.at) || 0);
      if (a.mode === 'out' && toZero) return lt > (Number(a.at) || 0) + (Number(a.duration) || 0.5) + (Number(a.stagger) || 0) * 40;
      return false;
    });
  };
  for (const t of times) {
    const { boxes, camera } = G.worldBoxes(clip.graph, t, W, H, { measure });
    const vis = boxes.filter(b => b.alpha > 0.5);
    const texts = vis.filter(b => b.type === 'text' && b.text && b.text.trim() && !animatorHidden(b.id, t));
    for (const b of texts) {
      if (b.screenSize !== undefined && b.screenSize < 20 * k) note(`small:${b.id}`, { severity: 'warning', code: 'TEXT_SMALL', node: b.id, message: `Texto "${b.text.slice(0, 30)}" com ${r1(b.screenSize)}px na tela (mín. ~${Math.round(20 * k)}px em 1080p)`, at: t });
      const bb = b.bbox;
      if (bb.x < safe.x0 || bb.y < safe.y0 || bb.x + bb.w > safe.x1 || bb.y + bb.h > safe.y1) note(`safe:${b.id}`, { severity: 'info', code: 'TEXT_OUTSIDE_SAFE', node: b.id, message: `Texto "${b.text.slice(0, 30)}" sai da área segura de 5%`, at: t });
    }
    for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i].bbox, b = texts[j].bbox;
      const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      const small = Math.max(1, Math.min(a.w * a.h, b.w * b.h));
      if ((ix * iy) / small > 0.2) note(`over:${texts[i].id}:${texts[j].id}`, { severity: 'warning', code: 'TEXT_OVERLAP', node: texts[i].id, other: texts[j].id, message: `Textos ${texts[i].id} e ${texts[j].id} se sobrepõem (${Math.round(((ix * iy) / small) * 100)}%)`, at: t });
    }
    // só o nó mais alto fora do quadro: filhos de um grupo inteiro fora não repetem o aviso
    const isOff = bb => bb.x > W || bb.y > H || bb.x + bb.w < 0 || bb.y + bb.h < 0;
    const offIds = new Set(vis.filter(b => isOff(b.bbox)).map(b => b.id));
    for (const b of vis) {
      if (b.type === 'group' || b.type === 'null' || b.type === 'particles' || b.type === 'rays') continue;
      const bb = b.bbox;
      let ancestorOff = false;
      for (let p = b.parent; p && !ancestorOff; p = nodes.get(p)?.parent) ancestorOff = offIds.has(p);
      if (isOff(bb) && !ancestorOff) note(`off:${b.id}`, { severity: 'info', code: 'OFF_FRAME', node: b.id, message: `${b.id} está visível (alpha ${b.alpha}) mas fora do quadro`, at: t });
    }
    frames.push({ t, camera, visible: vis.slice(0, 40).map(b => ({ id: b.id, type: b.type, bbox: [r1(b.bbox.x), r1(b.bbox.y), r1(b.bbox.w), r1(b.bbox.h)], alpha: b.alpha, ...(b.screenSize !== undefined ? { size: r1(b.screenSize) } : {}) })) });
  }
  const list = [...issues.values()];
  return { clipId: clip.id, label: clip.label, issues: list, ok: !list.some(i => i.severity !== 'info'), frames };
}

async function executeMotionTool(name, args, context = {}) {
  if (!names.has(name)) return undefined;
  const { authorizeToolCall } = require('../security');
  const action = args.action, pid = args.projectId;
  if (!MOTION_TOOL_DEFINITIONS[0].inputSchema.properties.action.enum.includes(action)) fail('INVALID_ACTION', `Ação desconhecida em ${name}`);
  const G = require('../../engine/motion-graph');
  const C = require('../../engine/motion-components');
  if (action === 'capabilities') return { ...G.capabilities(), components: C.catalog().map(c => c.id), clip: 'type=motion, graph em px do projeto; tempos locais da cena (s).' };
  if (action === 'components') return { components: C.catalog().map(c => ({ ...c, params: C.build(c.id, {}, { W: 1920, H: 1080 }).schema })) };
  if (!pid) fail('PROJECT_REQUIRED', 'Abra um projeto primeiro.', `${name} action=${action} exige projectId`);
  if (motionActionScope(name, action) === 'edit') authorizeToolCall('timeline_apply_operations', context.scopes);
  const { timelineEngine } = require('../../core/timeline/timeline-engine');
  const who = { client: context.clientName || 'mcp-client', transport: context.transport || 'mcp', tool: 'motion_scene', expectedRevision: args.expectedRevision };
  const compact = res => ({ ok: true, revision: res.revision, summaries: res.summaries, duration: res.duration });

  if (action === 'undo' || action === 'redo') {
    const res = timelineEngine.stepHistory(pid, action === 'undo' ? -1 : 1, who);
    return { ok: true, revision: res.revision ?? res.timeline?.revision, summary: res.lastSummary || res.timeline?.lastSummary };
  }

  if (action === 'create') {
    const op = { type: 'addMotion', component: args.component, params: args.params, variant: args.variant, graph: args.graph && resolveCompositions(pid, args.graph), ops: args.ops && resolveCompositions(pid, args.ops), start: args.start, duration: args.duration, x: args.x, y: args.y, trackId: args.trackId, label: args.label, notes: args.notes, transform: args.transform };
    if (args.clipId) op.clipId = args.clipId;
    const before = new Set(timelineEngine.getTimeline(pid).clips.map(c => c.id));
    const res = timelineEngine.applyOperations(pid, [op], { ...who, summary: `Cena motion${args.component ? ` (${args.component})` : ''}` });
    const clip = res.timeline.clips.find(c => c.type === 'motion' && !before.has(c.id));
    return { ...compact(res), clipId: clip?.id, tree: clip ? G.summarize(clip.graph) : undefined, params: clip?.graph.params, next: 'look para ver os quadros; edit com ops para ajustar.' };
  }

  const tl = timelineEngine.getTimeline(pid);
  if (action === 'get') {
    const [clip] = motionClips(tl, args.clipId || fail('CLIP_REQUIRED', 'Informe clipId'));
    if (args.full) return { clipId: clip.id, label: clip.label, start: clip.start, duration: clip.duration, graph: clip.graph };
    return { clipId: clip.id, label: clip.label, start: clip.start, duration: clip.duration, nodes: clip.graph.nodes.length, tree: G.summarize(clip.graph), params: clip.graph.params, paramSchema: clip.graph.paramSchema, camera: clip.graph.camera, lights: clip.graph.lights };
  }

  if (action === 'edit') {
    const clipId = args.clipId || fail('CLIP_REQUIRED', 'Informe clipId');
    const ops = resolveCompositions(pid, JSON.parse(JSON.stringify(args.ops || [])));
    if (!ops.length && args.label === undefined && args.duration === undefined && args.start === undefined && !args.transform) fail('NOTHING_TO_DO', 'Informe ops (ou label/duration/start/transform)');
    const op = { type: 'editMotion', clipId, ops, label: args.label, notes: args.notes, duration: args.duration, transform: args.transform, start: args.start };
    if (args.dryRun) {
      const [clip] = motionClips(tl, clipId);
      const graph = JSON.parse(JSON.stringify(clip.graph));
      const W = Number(tl.settings?.width) || 1920, H = Number(tl.settings?.height) || 1080;
      const r = G.applyOps(graph, ops, { components: C, W, H, duration: args.duration ?? clip.duration });
      return { ok: true, dryRun: true, messages: r.messages, created: r.created, tree: G.summarize(graph) };
    }
    const res = timelineEngine.applyOperations(pid, [op], { ...who, summary: `Editar cena ${clipId}` });
    const clip = res.timeline.clips.find(c => c.id === clipId);
    return { ...compact(res), tree: clip ? G.summarize(clip.graph) : undefined };
  }

  if (action === 'set-graph') {
    const clipId = args.clipId || fail('CLIP_REQUIRED', 'Informe clipId');
    if (!args.graph) fail('GRAPH_REQUIRED', 'Informe graph');
    const res = timelineEngine.applyOperations(pid, [{ type: 'setMotionGraph', clipId, graph: resolveCompositions(pid, args.graph) }], { ...who, summary: `Grafo da cena ${clipId}` });
    const clip = res.timeline.clips.find(c => c.id === clipId);
    return { ...compact(res), tree: clip ? G.summarize(clip.graph) : undefined };
  }

  // times locais da cena: fora de [0, duração] não valem para ESTA cena (com várias cenas, cada uma usa os seus)
  function timesFor(clip, times, n) {
    const own = (Array.isArray(times) ? times : []).map(Number).filter(t => Number.isFinite(t) && t >= 0 && t <= clip.duration);
    return own.length ? own : spread(clip.duration, n);
  }
  if (action === 'inspect') {
    const clips = motionClips(tl, args.clipId);
    if (!clips.length) return { clips: [], note: 'Nenhuma cena motion no projeto' };
    return { clips: clips.slice(0, 8).map(c => inspectClip(c, tl, timesFor(c, args.times, 6))) };
  }

  if (action === 'look') {
    const clips = motionClips(tl, args.clipId);
    if (!clips.length) fail('NO_MOTION', 'Nenhuma cena motion no projeto');
    const { renderService, mediaIntelligenceService: mi } = require('../../core');
    const width = Math.max(160, Math.min(1280, Number(args.width) || 480)); // teto 1280 (avisado em note)
    const cells = [], report = [];
    for (const clip of clips.slice(0, 3)) {
      const times = timesFor(clip, args.times, clips.length > 1 ? 4 : 6).slice(0, 12);
      for (const t of times) {
        const abs = Math.max(0, clip.start + Math.min(Math.max(0, t), clip.duration - 0.001));
        const s = await renderService.renderStill(pid, abs, { width, format: 'jpeg' });
        cells.push({ buffer: s.buffer, label: `${clip.label || clip.id} ${t.toFixed(2)}s (@${abs.toFixed(2)})` });
      }
      const ins = inspectClip(clip, tl, times);
      report.push({ clipId: clip.id, times, issues: ins.issues });
    }
    const note = 'Quadros do projeto inteiro (o que está abaixo da cena também aparece). times são locais da cena (0..duração); fora disso são ignorados por cena. Rótulo: tempo local (@tempo do projeto). Detalhe: times com 1–2 instantes e width maior (máx. 1280).' + (Number(args.width) > 1280 ? ` width ${args.width} limitado a 1280.` : '');
    // até 2 quadros: imagens na largura pedida (detalhe); mais: folha de contato
    if (cells.length <= 2) return { frames: cells.map(c => c.label), clips: report, note, _images: cells.map(c => image(c.buffer)) };
    const sheet = await mi.sheetFromFiles(cells, (Number(tl.settings?.height) || 1080) / (Number(tl.settings?.width) || 1920));
    return { frames: cells.map(c => c.label), clips: report, note, _images: [image(sheet.buffer, sheet.mime)] };
  }
  return undefined;
}

module.exports = { executeMotionTool, motionActionScope, inspectClip };
