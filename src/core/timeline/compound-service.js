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
 * Para editar por dentro: openCompound abre o conteúdo como uma sequência do projeto (sequences.js), com o editor
 * inteiro valendo lá dentro; closeCompound grava o conteúdo de volta numa edição só (desfazível) e refaz a mixagem.
 * Desfazer o composto continua devolvendo os clipes às faixas.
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

async function renderMixdown(pid, tl, plan, content, id, fileId = id) {
  const { storage } = require('../storage');
  const { mediaService } = require('../index');
  const frameExporter = require('../export/frame-exporter');
  const name = `composto_${fileId}.wav`;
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
  const { timelineEngine } = require('../index');
  const ext = require('./timeline-ops-ext');
  const { uid } = require('../lib/ids');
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
  const { timelineEngine } = require('../index');
  const tl = timelineEngine.getTimeline(pid);
  const clip = (tl.clips || []).find(c => c.id === opts.clipId);
  if (!clip) throw fail(`Clipe não encontrado: ${opts.clipId}`, 'CLIP_NOT_FOUND', 404);
  if (!clip.compound) throw fail('Este clipe não é composto', 'NOT_COMPOUND');
  const res = timelineEngine.applyOperations(pid, [{ type: 'breakCompound', clipId: clip.id }], { client, summary: 'Desfazer composto', expectedRevision: opts.expectedRevision });
  return { summary: res.summaries?.[0], timeline: res.timeline || timelineEngine.getTimeline(pid) };
}

/** Sequência (aberta ou não) que é o conteúdo deste composto, vindo desta sequência-mãe. */
function editingSequence(pid, parent, compoundId) {
  const sequences = require('./sequences');
  return sequences.list(pid).sequences.find(s => s.compound && s.compound.id === compoundId && s.compound.parent === parent) || null;
}

/**
 * Abre o composto para editar por dentro: o conteúdo vira a timeline aberta (uma sequência marcada como composto).
 * Se ele já estava aberto, só volta para lá. Nada muda na timeline-mãe até closeCompound.
 */
function openCompound(pid, opts = {}) {
  const { timelineEngine } = require('../index');
  const sequences = require('./sequences');
  const parent = sequences.activeId(pid);
  const tl = timelineEngine.getTimeline(pid);
  const clip = opts.clipId ? (tl.clips || []).find(c => c.id === opts.clipId) : null;
  if (opts.clipId && !clip) throw fail(`Clipe não encontrado: ${opts.clipId}`, 'CLIP_NOT_FOUND', 404);
  const id = clip ? clip.compound : opts.compoundId;
  const data = id ? tl.compounds?.[id] : null;
  if (!data) throw fail('Este clipe não é composto', 'NOT_COMPOUND');
  const open = editingSequence(pid, parent, id);
  if (open) return { sequenceId: open.id, compoundId: id, reopened: true, ...sequences.activate(pid, open.id) };
  const inner = {
    ...tl, clips: JSON.parse(JSON.stringify(data.clips)), tracks: JSON.parse(JSON.stringify(data.tracks)),
    markers: [], duration: data.duration, compounds: tl.compounds || {}
  };
  delete inner.captionStash; delete inner.chapters; delete inner.template;
  const made = sequences.create(pid, { name: data.name, timeline: inner, compound: { id, parent }, summary: `Composto "${data.name}" aberto para edição`, client: opts.client });
  return { sequenceId: made.id, compoundId: id, reopened: false, active: made.active, sequences: made.sequences };
}

/**
 * Sai do composto aberto e volta para a timeline-mãe. Sem `discard`, o conteúdo editado substitui o do composto
 * (uma edição só na mãe, com mixagem de som nova). Se a mãe já não tem esse composto, o conteúdo fica como uma
 * sequência comum, para nada se perder.
 */
async function closeCompound(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine } = require('../index');
  const { uid } = require('../lib/ids');
  const sequences = require('./sequences');
  const listed = sequences.list(pid);
  const seq = listed.sequences.find(s => s.id === (opts.sequenceId || listed.active));
  if (!seq?.compound) throw fail('A sequência aberta não é um composto em edição', 'NOT_EDITING_COMPOUND');
  if (listed.active !== seq.id) sequences.activate(pid, seq.id);
  const inner = timelineEngine.getTimeline(pid);
  const changed = Number(inner.revisionNumber) > 1;
  const { id, parent } = seq.compound;
  if (!opts.discard && changed) {
    const visual = new Set((inner.tracks || []).filter(t => t.type !== 'audio').map(t => t.id));
    if (!(inner.clips || []).some(c => visual.has(c.trackId) && c.type !== 'caption')) throw fail('O composto ficou sem imagem. Ponha um clipe de volta, descarte as mudanças ou desfaça o composto na timeline.', 'COMPOUND_EMPTY');
  }
  if (!listed.sequences.some(s => s.id === parent)) { sequences.detachCompound(pid, seq.id); throw fail('A sequência de onde este composto veio não existe mais; o conteúdo ficou como uma sequência comum.', 'COMPOUND_ORPHAN', 409); }

  sequences.activate(pid, parent);
  const tl = timelineEngine.getTimeline(pid);
  let summary = opts.discard ? 'Mudanças do composto descartadas' : 'Composto sem mudanças';
  let saved = false;
  if (!opts.discard && changed) {
    if (!tl.compounds?.[id]) { sequences.detachCompound(pid, seq.id); throw fail('O composto não existe mais na timeline; o conteúdo editado ficou como uma sequência comum.', 'COMPOUND_GONE', 409); }
    const used = new Set((inner.clips || []).map(c => c.trackId));
    const tracks = (inner.tracks || []).filter(t => used.has(t.id)).sort((a, b) => a.index - b.index).map((t, i) => ({ ...t, index: i, locked: false }));
    const clips = inner.clips.filter(c => c.type !== 'caption');
    const duration = Math.max(0.05, ...clips.map(c => c.start + c.duration));
    try {
      if (!tl.projectId) tl.projectId = pid;
      const merged = { ...tl, compounds: { ...(inner.compounds || {}), ...(tl.compounds || {}) } };
      const mixdown = await renderMixdown(pid, merged, { duration }, { tracks, clips }, id, `${id}_${uid('m').replace(/[^a-z0-9]/gi, '').slice(-6)}`);
      const res = timelineEngine.applyOperations(pid, [{ type: 'updateCompound', compoundId: id, tracks, clips, duration, mixdown, compounds: inner.compounds || {} }], { client, summary: `Editar o composto "${tl.compounds[id].name}"` });
      summary = res.summaries?.[0] || summary;
      saved = true;
    } catch (err) {
      sequences.activate(pid, seq.id); // nada foi gravado: o usuário continua dentro do composto
      throw err;
    }
  }
  const after = sequences.remove(pid, seq.id);
  return { saved, summary, compoundId: id, ...after, timeline: timelineEngine.getTimeline(pid) };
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

module.exports = { createCompound, breakCompound, describeCompounds, openCompound, closeCompound };
