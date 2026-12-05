'use strict';
/**
 * Versões em outros formatos (9:16, 1:1, 4:5…) de um projeto, de uma vez.
 *
 * Cada formato vira um projeto irmão (mídias em hard link, nada dobra no disco), na mesma pasta, com o
 * formato trocado (setSettings já reposiciona textos e legendas na proporção nova) e cada clipe de vídeo
 * reenquadrado pelo reenquadramento contínuo (rosto, falante, assunto em destaque; trechos de até 170 s).
 * Imagens passam a cobrir o quadro. Clipes que o reenquadramento recusa (recorte, rotação, câmera manual)
 * ficam como estavam e entram em `skipped` com o motivo.
 *
 * A origem guarda project.formatVersions e cada cópia project.formatOf; "refazer" apaga a versão antiga
 * daquele formato e cria de novo a partir da origem atual.
 */
const { storage } = require('../storage');

const LABEL = { '16:9': 'Horizontal', '9:16': 'Vertical', '1:1': 'Quadrado', '4:5': 'Retrato' };
const FORMATS = Object.keys(LABEL);
const WINDOW = 170;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const jobs = new Map(); // pid → job

function versionsOf(pid) {
  const p = storage.getProject(pid);
  if (!p) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado.', 404);
  const list = (p.formatVersions || []).map(v => ({ ...v, project: storage.getProject(v.projectId) })).filter(v => v.project && !v.project.archived);
  return list.map(v => ({ projectId: v.projectId, format: v.format, label: LABEL[v.format] || v.format, title: v.project.title, updatedAt: v.project.updatedAt }));
}

/** Reenquadra os clipes de vídeo da versão; devolve o que não deu. */
async function reframeAll(vid, onProgress) {
  const { timelineEngine } = require('../index');
  const reframe = require('../vision/continuous-reframe');
  const tl = timelineEngine.getTimeline(vid);
  const tracks = new Map(tl.tracks.map(t => [t.id, t]));
  const visual = tl.clips.filter(c => c.mediaName && tracks.get(c.trackId)?.type !== 'audio' && !c.subject && !c.disabled);
  const skipped = [], done = [];
  const images = visual.filter(c => c.mediaKind === 'image' && c.transform?.fit !== 'cover');
  if (images.length) timelineEngine.applyOperations(vid, images.map(c => ({ type: 'setTransform', clipId: c.id, transform: { fit: 'cover' } })), { client: 'formats', summary: 'Imagens cobrindo o quadro' });
  const videos = visual.filter(c => c.mediaKind === 'video' && !c.freeze);
  for (let i = 0; i < videos.length; i++) {
    const c = videos[i];
    try {
      for (let a = 0; a < c.duration - 0.05; a += WINDOW) {
        const b = Math.min(c.duration, a + WINDOW);
        const args = { clipId: c.id, replace: true, ...(c.duration > WINDOW ? { start: c.start + a, end: c.start + b } : {}) };
        const plan = await reframe.analyze(vid, args);
        reframe.apply(vid, { reframeId: plan.id, expectedRevision: plan.revision }, { client: 'formats' });
      }
      done.push(c.id);
    } catch (e) {
      skipped.push({ clipId: c.id, label: c.label || c.mediaName, reason: e.message.slice(0, 160) });
    }
    onProgress?.((i + 1) / Math.max(1, videos.length));
  }
  return { reframed: done.length, images: images.length, skipped };
}

async function createOne(pid, format, onProgress) {
  const { timelineEngine } = require('../index');
  const src = storage.getProject(pid);
  const old = (src.formatVersions || []).find(v => v.format === format);
  const copy = storage.duplicateProject(pid, { title: `${src.title} · ${format}`, linkMedia: true });
  const vid = copy.id;
  storage.updateProject(vid, { format, formatOf: { projectId: pid, format }, formatVersions: [], ...(src.folder ? { folder: src.folder } : {}), _preserveUpdatedAt: false });
  timelineEngine.applyOperations(vid, [{ type: 'setSettings', aspectRatio: format }], { client: 'formats', summary: `Formato ${format}` });
  const result = await reframeAll(vid, onProgress);
  // a versão antiga daquele formato sai (vai para o backup, como qualquer exclusão de projeto)
  if (old?.projectId && old.projectId !== vid && storage.getProject(old.projectId)) {
    try { storage.deleteProject(old.projectId, { createBackup: true }); } catch {}
  }
  const cur = storage.getProject(pid);
  const list = (cur.formatVersions || []).filter(v => v.format !== format && storage.getProject(v.projectId));
  list.push({ projectId: vid, format });
  storage.updateProject(pid, { formatVersions: list, _preserveUpdatedAt: true });
  return { projectId: vid, format, label: LABEL[format], ...result };
}

/** Cria (ou refaz) as versões pedidas em segundo plano. */
function start(pid, formats) {
  const src = storage.getProject(pid);
  if (!src) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado.', 404);
  if (src.formatOf) fail('IS_VERSION', 'Esta já é uma versão de outro projeto. Crie os formatos a partir do original.');
  const { timelineEngine } = require('../index');
  const current = timelineEngine.getTimeline(pid).settings.aspectRatio;
  const want = [...new Set((formats || []).map(String))].filter(f => FORMATS.includes(f) && f !== current);
  if (!want.length) fail('NO_FORMATS', 'Escolha ao menos um formato diferente do atual.');
  if (jobs.get(pid)?.state === 'running') fail('BUSY', 'As versões deste projeto ainda estão sendo criadas.', 409);
  const job = { state: 'running', formats: want, index: 0, progress: 0, results: [], error: null, startedAt: Date.now() };
  jobs.set(pid, job);
  job.promise = (async () => {
    for (let i = 0; i < want.length; i++) {
      job.index = i;
      job.item = 0;
      job.results.push(await createOne(pid, want[i], p => { job.item = p; job.progress = (i + p) / want.length; }));
      job.progress = (i + 1) / want.length;
    }
    job.state = 'done';
  })().catch(e => { job.state = 'failed'; job.error = { code: e.code || 'FORMATS_FAILED', message: e.message }; });
  return status(pid);
}

function status(pid) {
  const j = jobs.get(pid);
  const { timelineEngine } = require('../index');
  const src = storage.getProject(pid);
  const tl = timelineEngine.getTimeline(pid);
  const base = { projectId: pid, title: src?.title || '', current: tl.settings.aspectRatio, posterAt: Math.min(Math.max(0, (tl.duration || 0) * 0.3), 20),
    versions: versionsOf(pid), available: FORMATS.map(f => ({ id: f, label: LABEL[f] })) };
  if (!j) return { state: 'idle', ...base };
  const round = v => Math.round(v * 1000) / 1000;
  return { state: j.state, progress: round(j.progress), itemProgress: round(j.item || 0), queue: j.formats, working: j.state === 'running' ? j.formats[j.index] : null, results: j.results, error: j.error, ...base };
}

async function wait(pid) { await jobs.get(pid)?.promise; return status(pid); }

module.exports = { formatVersions: { start, status, wait, versionsOf, reframeAll }, FORMAT_LABELS: LABEL };
