'use strict';
/**
 * Clipes compostos: vários clipes (de várias faixas) viram um clipe só na timeline, que se move, corta, ganha
 * cor, efeitos, máscara e transição como qualquer vídeo. O conteúdo fica em timeline.compounds[id] (tempo relativo
 * ao início do trecho) e o compositor desenha essa timeline interna como uma camada (compositor.renderCompound).
 *
 * O som do conjunto é gravado uma vez na criação, numa mixagem WAV (composto_<id>.wav) que vira a mídia do clipe:
 * assim exportação, preview, mixer, forma de onda e medição de volume tratam o composto como um vídeo comum, sem
 * caminho de áudio especial. A mixagem sai sem normalização nem limitador (eles valem só no master do vídeo).
 *
 * Para editar por dentro: desfazer o composto devolve os clipes às faixas (recortados na janela que o composto
 * mostrava), e juntar de novo grava outra mixagem.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fail(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status, statusCode: status });
}

/** Timeline interna para a mixagem: as faixas e clipes do composto, com as configurações do projeto. */
function contentTimeline(tl, plan, content) {
  return { ...tl, projectId: tl.projectId, tracks: content.tracks, clips: content.clips, markers: [], duration: plan.duration, compounds: tl.compounds || {} };
}

async function renderMixdown(pid, tl, plan, content, id) {
  const { storage } = require('./storage');
  const { mediaService } = require('./index');
  const frameExporter = require('./frame-exporter');
  const name = `composto_${id}.wav`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-compound-'));
  try {
    const out = path.join(tmp, name);
    await frameExporter.exportAudioToFile(pid, contentTimeline(tl, plan, content), out, { format: 'wav', audioNormalize: false, clippingProtection: false });
    await mediaService.importLocalMedia(pid, out, { targetName: name, proxy: false });
    const dest = path.join(storage.projectPaths(pid).raw, name);
    if (!fs.existsSync(dest)) throw fail('Não foi possível gravar o som do composto', 'COMPOUND_AUDIO', 500);
    return name;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/** Junta os clipes num composto (uma edição só, desfazível). */
async function createCompound(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine } = require('./index');
  const ext = require('./timeline-ops-ext');
  const { uid } = require('./storage');
  const tl = timelineEngine.getTimeline(pid);
  if (!tl.projectId) tl.projectId = pid;
  let plan;
  try { plan = ext.planCompound(tl, opts.clipIds); } catch (err) { throw fail(err.message, 'COMPOUND_INVALID'); }
  const content = ext.compoundContent(tl, plan);
  const id = uid('cmp');
  const mixdown = await renderMixdown(pid, tl, plan, content, id);
  const newClipId = uid('clip');
  const res = timelineEngine.applyOperations(pid, [{ type: 'createCompound', clipIds: plan.clips.map(c => c.id), compoundId: id, newClipId, name: opts.name, mixdown }],
    { client, summary: 'Criar clipe composto', expectedRevision: opts.expectedRevision });
  return { clipId: newClipId, compoundId: id, clips: plan.clips.length, start: plan.start, duration: plan.duration, mixdown, summary: res.summaries?.[0], timeline: res.timeline || timelineEngine.getTimeline(pid) };
}

/** Desfaz o composto: os clipes de dentro voltam às faixas, no lugar em que aparecem. */
function breakCompound(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine } = require('./index');
  const tl = timelineEngine.getTimeline(pid);
  const clip = (tl.clips || []).find(c => c.id === opts.clipId);
  if (!clip) throw fail(`Clipe não encontrado: ${opts.clipId}`, 'CLIP_NOT_FOUND', 404);
  if (!clip.compound) throw fail('Este clipe não é composto', 'NOT_COMPOUND');
  const res = timelineEngine.applyOperations(pid, [{ type: 'breakCompound', clipId: clip.id }], { client, summary: 'Desfazer composto', expectedRevision: opts.expectedRevision });
  return { summary: res.summaries?.[0], timeline: res.timeline || timelineEngine.getTimeline(pid) };
}

/** Resumo para agentes: o que há dentro de cada composto. */
function describeCompounds(tl) {
  return Object.values(tl.compounds || {}).map(d => ({
    id: d.id, name: d.name, duration: d.duration,
    usedBy: (tl.clips || []).filter(c => c.compound === d.id).map(c => c.id),
    tracks: (d.tracks || []).map(t => ({ id: t.id, type: t.type, name: t.name })),
    clips: (d.clips || []).map(c => ({ id: c.id, type: c.type, trackId: c.trackId, start: c.start, duration: c.duration, label: c.label || c.mediaName || c.text || null }))
  }));
}

module.exports = { createCompound, breakCompound, describeCompounds };
