'use strict';
/**
 * Modelos do usuário ("Salvar como modelo"): a estrutura de uma série — vinheta, encerramento, trilha,
 * logo, lower-thirds, estilo de legenda e marca — para começar o próximo episódio pronto.
 *
 * Salvar: a gravação do episódio (o "conteúdo": clipes das mídias escolhidas na faixa principal e na de
 * voz, mais as legendas) sai do modelo e vira um espaço ("slot"). O resto é classificado pelo slot:
 *   antes (vinheta) · depois (encerramento, anda com o fim) · cobrindo (trilha, moldura: estica) · dentro
 *   (lower-third aos 2 s do conteúdo: fica relativo ao início). As mídias usadas são copiadas para o modelo.
 * Criar: projeto com o mesmo formato, faixas, marca e mídias; vinheta e encerramento já montados e um
 *   marcador "Seu vídeo entra aqui".
 * Preencher (fillTemplateSlot): a gravação solta no projeto entra no slot; o encerramento anda, a trilha
 *   estica e os elementos de dentro entram no lugar — numa transação só (um desfazer).
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, STORAGE_ROOT, uid, safeId, cleanFileName, atomicWriteJsonSync, copyDirRecursiveSync } = require('../storage');

const ROOT = path.join(STORAGE_ROOT, 'templates');
const dir = id => path.join(ROOT, safeId(id));
const EPS = 0.05;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
const mediaLabel = name => String(name || '').replace(/^m-[0-9a-f]{6,}_/i, '');
const end = c => c.start + c.duration;

function engine() { return require('../timeline/timeline-engine').timelineEngine; }

/** Mídias da faixa principal e da voz, com a sugestão do que é a gravação do episódio. */
function inspect(projectId) {
  const tl = engine().getTimeline(projectId);
  const roles = new Map(tl.tracks.map(t => [t.id, t.role]));
  const main = tl.clips.filter(c => c.mediaName && !c.brandLogo && c.type !== 'caption' && ['main', 'voice'].includes(roles.get(c.trackId)));
  const byMedia = new Map();
  for (const c of main) {
    const m = byMedia.get(c.mediaName) || { mediaName: c.mediaName, label: mediaLabel(c.mediaName), seconds: 0, first: Infinity, last: 0, clips: 0 };
    m.seconds += c.duration; m.first = Math.min(m.first, c.start); m.last = Math.max(m.last, end(c)); m.clips++;
    byMedia.set(c.mediaName, m);
  }
  const total = [...byMedia.values()].reduce((s, m) => s + m.seconds, 0);
  let transcribed = new Set();
  try {
    const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
    for (const name of byMedia.keys()) { try { if (mi.loadRecord(projectId, name)?.transcript?.available) transcribed.add(name); } catch {} }
  } catch {}
  // gravação = tem fala transcrita, ou ocupa boa parte da faixa principal (vinheta/encerramento são curtos)
  const medias = [...byMedia.values()].map(m => ({ ...m, seconds: r3(m.seconds), first: r3(m.first), last: r3(m.last), content: transcribed.has(m.mediaName) || m.seconds >= Math.max(8, total * 0.35) }));
  if (medias.length && !medias.some(m => m.content)) medias.sort((a, b) => b.seconds - a.seconds)[0].content = true;
  return { projectId, duration: tl.duration, medias: medias.sort((a, b) => a.first - b.first), captions: tl.clips.filter(c => c.type === 'caption').length };
}

function list() {
  let ids = [];
  try { ids = fs.readdirSync(ROOT, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch {}
  const out = [];
  for (const id of ids) {
    const t = readJson(path.join(dir(id), 'template.json'), null);
    if (!t) continue;
    out.push(card(t));
  }
  return { templates: out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))) };
}

function card(t) {
  const parts = t.parts || {};
  return {
    id: t.id, name: t.name, description: t.description || '', format: t.format, createdAt: t.createdAt, updatedAt: t.updatedAt || t.createdAt,
    brand: t.brand?.name || null, hasSlot: Boolean(t.slot),
    has: { intro: (parts.before || []).length > 0, outro: (parts.after || []).length > 0, music: (parts.span || []).some(c => c.type === 'audio'), overlays: (parts.inside || []).length + (parts.span || []).filter(c => c.type !== 'audio').length, captionStyle: Boolean(t.brand?.styles?.caption) },
    media: (t.media || []).length
  };
}

function get(id) {
  const t = readJson(path.join(dir(id), 'template.json'), null);
  if (!t) fail('NOT_FOUND', 'Modelo não encontrado.', 404);
  return t;
}

/** Estilo de legenda do projeto quando ele não tem kit: o da primeira legenda vira a "marca" do modelo. */
function captionBrand(tl) {
  const cap = tl.clips.find(c => c.type === 'caption');
  if (!cap) return null;
  const s = cap.style || {};
  const pick = {};
  for (const k of ['fontFamily', 'color', 'uppercase', 'bgColor']) if (s[k] !== undefined) pick[k] = s[k];
  if (s.kinetic?.activeColor) pick.kinetic = { activeColor: s.kinetic.activeColor };
  const H = tl.settings.height || 1080;
  return { kitId: null, name: 'Estilo do modelo', captionPreset: s.preset === 'highlight' ? 'highlight' : 'caption', captionY: Math.round((cap.transform?.y || 0) / H * 1000) / 1000, styles: { caption: pick, highlight: pick }, colors: {}, fonts: {} };
}

/**
 * Salva o projeto como modelo. contentMedia: mídias que são a gravação do episódio (padrão: a sugestão de
 * inspect). id: substitui um modelo existente.
 */
function save(projectId, { name, description = '', contentMedia = null, id = null } = {}) {
  const project = storage.getProject(projectId);
  if (!project) fail('NOT_FOUND', 'Projeto não encontrado.', 404);
  const tl = engine().getTimeline(projectId);
  const chosen = new Set(Array.isArray(contentMedia) ? contentMedia : inspect(projectId).medias.filter(m => m.content).map(m => m.mediaName));
  const roles = new Map(tl.tracks.map(t => [t.id, t.role]));
  const isContent = c => c.type === 'caption' || (c.mediaName && chosen.has(c.mediaName) && ['main', 'voice'].includes(roles.get(c.trackId)));
  const content = tl.clips.filter(c => isContent(c) && c.type !== 'caption');
  const linked = new Set(content.map(c => c.id));
  const keep = tl.clips.filter(c => !isContent(c) && !c.brandLogo && !(c.linkedTo && linked.has(c.linkedTo)));
  const slot = content.length ? { start: r3(Math.min(...content.map(c => c.start))), end: r3(Math.max(...content.map(end))) } : null;
  const copy = c => JSON.parse(JSON.stringify(c));
  const parts = { before: [], after: [], span: [], inside: [] };
  for (const c of keep) {
    if (!slot) { parts.before.push(copy(c)); continue; }
    if (end(c) <= slot.start + EPS) parts.before.push(copy(c));
    else if (c.start >= slot.end - EPS) parts.after.push({ ...copy(c), offset: r3(c.start - slot.end) });
    else if (c.start <= slot.start + 0.5 && end(c) >= slot.end - 0.5) parts.span.push({ ...copy(c), startOffset: r3(c.start - slot.start), endOffset: r3(end(c) - slot.end) });
    else parts.inside.push({ ...copy(c), offset: r3(c.start - slot.start) });
  }
  const media = [...new Set([...keep.map(c => c.mediaName), ...keep.map(c => c.objectMask?.matte), tl.brand?.logo?.mediaName].filter(Boolean))];
  const comps = [...new Set(keep.map(c => c.compositionId).filter(Boolean))];
  const tid = id ? safeId(id) : uid('tpl');
  const old = id ? readJson(path.join(dir(tid), 'template.json'), null) : null;
  if (id && !old) fail('NOT_FOUND', 'Modelo não encontrado.', 404);
  const target = dir(tid);
  fs.rmSync(path.join(target, 'media'), { recursive: true, force: true });
  fs.mkdirSync(path.join(target, 'media'), { recursive: true });
  const { mediaService } = require('../media/media-service');
  const copied = [];
  for (const m of media) {
    let src = null;
    try { src = mediaService.resolveMediaFile(projectId, m); } catch {}
    if (!src || !fs.existsSync(src)) src = path.join(storage.projectPaths(projectId).raw, m);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(target, 'media', m)); copied.push(m); }
  }
  const paths = storage.projectPaths(projectId);
  fs.rmSync(path.join(target, 'compositions'), { recursive: true, force: true });
  for (const cid of comps) {
    const from = path.join(paths.compositions, safeId(cid));
    if (fs.existsSync(from)) copyDirRecursiveSync(from, path.join(target, 'compositions', safeId(cid)));
  }
  if (paths.luts && fs.existsSync(paths.luts)) { fs.rmSync(path.join(target, 'luts'), { recursive: true, force: true }); copyDirRecursiveSync(paths.luts, path.join(target, 'luts')); }
  const now = new Date().toISOString();
  const tpl = {
    id: tid, name: String(name || project.title || 'Meu modelo').trim().slice(0, 80) || 'Meu modelo', description: String(description || '').slice(0, 300),
    createdAt: old?.createdAt || now, updatedAt: now, fromProject: projectId,
    format: project.format, resolution: project.resolution, fps: project.fps, fpsRate: project.fpsRate, type: project.type,
    settings: JSON.parse(JSON.stringify(tl.settings)),
    tracks: JSON.parse(JSON.stringify(tl.tracks.filter(t => t.id !== 'brand'))),
    brand: tl.brand ? JSON.parse(JSON.stringify(tl.brand)) : captionBrand(tl),
    brandKitId: project.brandKitId || tl.brand?.kitId || null,
    slot: slot ? { start: slot.start, sourceLength: r3(slot.end - slot.start) } : null,
    parts, media: copied
  };
  atomicWriteJsonSync(path.join(target, 'template.json'), tpl);
  return card(tpl);
}

function rename(id, { name, description } = {}) {
  const t = get(id);
  if (name !== undefined) t.name = String(name).trim().slice(0, 80) || t.name;
  if (description !== undefined) t.description = String(description).slice(0, 300);
  t.updatedAt = new Date().toISOString();
  atomicWriteJsonSync(path.join(dir(id), 'template.json'), t);
  return card(t);
}

function remove(id) {
  get(id);
  fs.rmSync(dir(id), { recursive: true, force: true });
  return { ok: true };
}

/** Projeto novo a partir do modelo: vinheta e encerramento montados, espaço marcado para a gravação. */
async function create(id, { title } = {}) {
  const t = get(id);
  const project = storage.createProject({ title: title || `${t.name} · novo`, format: t.format, resolution: t.resolution, fps: t.fpsRate || t.fps, type: t.type, stage: 'edicao' });
  const pid = project.id;
  const paths = storage.projectPaths(pid);
  for (const m of t.media || []) { const from = path.join(dir(id), 'media', m); if (fs.existsSync(from)) fs.copyFileSync(from, path.join(paths.raw, m)); }
  if (fs.existsSync(path.join(dir(id), 'compositions'))) copyDirRecursiveSync(path.join(dir(id), 'compositions'), paths.compositions);
  if (paths.luts && fs.existsSync(path.join(dir(id), 'luts'))) copyDirRecursiveSync(path.join(dir(id), 'luts'), paths.luts);
  try { await require('../media/media-service').mediaService.listMedia(pid); } catch {}
  const te = engine();
  const tl = te.getTimeline(pid);
  tl.settings = { ...tl.settings, ...t.settings };
  tl.tracks = JSON.parse(JSON.stringify(t.tracks));
  const strip = ({ offset, startOffset, endOffset, ...c }) => c;
  const start = t.slot ? t.slot.start : 0;
  tl.clips = [...t.parts.before.map(strip), ...t.parts.after.map(c => ({ ...strip(c), start: r3(start + Math.max(0, c.offset)) }))];
  tl.markers = t.slot ? [{ id: 'tpl-slot', time: start, label: 'Seu vídeo entra aqui', color: '#eeb879' }] : [];
  tl.brand = t.brand || null;
  // sem slot (modelo sem gravação, ex.: cartela): tudo entra como estava
  if (!t.slot) tl.clips.push(...t.parts.span.map(strip), ...t.parts.inside.map(c => ({ ...strip(c), start: c.start })));
  tl.template = t.slot ? { id: t.id, name: t.name, slotStart: start, filled: false, pending: { after: t.parts.after.map(c => c.id), span: t.parts.span, inside: t.parts.inside } } : { id: t.id, name: t.name, filled: true };
  tl.lastSummary = `Criado do modelo "${t.name}"`;
  if (tl.brand?.logo || tl.clips.some(c => c.brandLogo)) require('./brand-kits').brandKits.followLogo(te, tl);
  te.recomputeDuration(tl);
  te.saveTimelineToDisk(pid, tl, { saveRevisionSnapshot: true });
  storage.updateProject(pid, { templateId: t.id, brandKitId: t.brandKitId || null });
  return { project: storage.getProject(pid), template: card(t) };
}

/**
 * Operação fillTemplateSlot: a gravação entra no espaço do modelo. mediaNames em ordem; vídeo/imagem na
 * faixa principal, só áudio na de voz. Encerramento anda, trilha estica, elementos de dentro entram.
 */
function fillSlot(eng, timeline, op) {
  const t = timeline.template;
  if (!t || t.filled) fail('NO_TEMPLATE_SLOT', 'Este projeto não tem espaço de modelo para preencher.');
  const names = (Array.isArray(op.mediaNames) ? op.mediaNames : []).map(String).filter(Boolean).slice(0, 50);
  if (!names.length) fail('INVALID_ARGUMENTS', 'mediaNames: diga quais mídias entram no espaço do modelo.');
  const main = timeline.tracks.find(tr => tr.role === 'main') || timeline.tracks.find(tr => tr.type === 'video');
  const voice = timeline.tracks.find(tr => tr.role === 'voice') || timeline.tracks.find(tr => tr.type === 'audio');
  const s0 = t.slotStart || 0;
  let cursor = s0;
  const added = [];
  for (const name of names) {
    const info = eng.lookupMedia(timeline.projectId, name);
    if (!info) fail('MEDIA_NOT_FOUND', `Mídia não encontrada no projeto: ${name}`, 404);
    const audioOnly = !info.video && !info.isImage;
    const track = audioOnly ? voice : main;
    if (!track) fail('NO_TRACK', 'O projeto não tem faixa para a gravação.');
    const duration = info.isImage ? 5 : Math.max(0.2, Number(info.duration) || 5);
    eng.executeSingleOperation(timeline, { type: 'addClip', trackId: track.id, mediaName: name, label: mediaLabel(name), start: r3(cursor), duration });
    added.push(timeline.clips[timeline.clips.length - 1].id);
    cursor += duration;
  }
  const L = r3(cursor - s0);
  const pending = t.pending || {};
  const afterIds = new Set(pending.after || []);
  for (const c of timeline.clips) if (afterIds.has(c.id)) c.start = r3(c.start + L);
  const ext = require('../timeline/timeline-ops-ext');
  const strip = ({ offset, startOffset, endOffset, ...c }) => c;
  const ids = new Set(timeline.clips.map(c => c.id));
  for (const c of pending.span || []) {
    if (ids.has(c.id) || !timeline.tracks.some(tr => tr.id === c.trackId)) continue;
    const clip = strip(JSON.parse(JSON.stringify(c)));
    clip.start = r3(Math.max(0, s0 + c.startOffset));
    clip.duration = r3(Math.max(0.1, s0 + L + c.endOffset - clip.start));
    const wanted = clip.duration;
    if (clip.mediaKind && clip.mediaKind !== 'image' && ext.maxDurationFor) clip.duration = r3(Math.min(clip.duration, ext.maxDurationFor(clip)));
    // trilha mais curta que o episódio: termina em fade em vez de cortar seco
    if (clip.duration < wanted - 0.5 && clip.audio) clip.audio = { ...clip.audio, fadeOut: Math.max(Number(clip.audio.fadeOut) || 0, Math.min(3, clip.duration / 4)) };
    clip.outPoint = r3((clip.inPoint || 0) + clip.duration * (clip.speed || 1));
    timeline.clips.push(clip);
  }
  for (const c of pending.inside || []) {
    if (ids.has(c.id) || !timeline.tracks.some(tr => tr.id === c.trackId) || c.offset >= L) continue;
    const clip = strip(JSON.parse(JSON.stringify(c)));
    clip.start = r3(s0 + c.offset);
    if (end(clip) > s0 + L) clip.duration = r3(Math.max(0.1, s0 + L - clip.start));
    timeline.clips.push(clip);
  }
  timeline.markers = (timeline.markers || []).filter(m => m.id !== 'tpl-slot');
  timeline.template = { id: t.id, name: t.name, filled: true, slotStart: s0 };
  return `Gravação no espaço do modelo "${t.name}" (${names.length} mídia(s), ${L.toFixed(1)} s): encerramento, trilha e elementos ajustados`;
}

/** Preenche o espaço com mídias já importadas no projeto (a interface chama depois de enviar os arquivos). */
function fill(projectId, mediaNames, { client = 'web-ui', transport, expectedRevision } = {}) {
  return engine().applyOperations(projectId, [{ type: 'fillTemplateSlot', mediaNames }], { client, transport, expectedRevision, summary: 'Gravação no espaço do modelo' });
}

module.exports = { projectTemplates: { list, get, inspect, save, rename, remove, create, fill, fillSlot, card } };
