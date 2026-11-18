'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, safeId } = require('../core/storage');
const { timelineEngine } = require('../core/timeline-engine');

/** 0:00 em diante; passa a H:MM:SS quando o vídeo tem uma hora ou mais (formato que o YouTube lê como capítulo). */
function fmtChapterTime(seconds, withHours = false) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rem = s % 60;
  const mmss = `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return withHours || h ? `${h}:${mmss}` : mmss;
}

/**
 * Capítulos tirados da timeline: marcadores (menos os de batida) ou, sem marcadores, os clipes nomeados da trilha principal.
 * `valid` diz se a lista serve como capítulos do YouTube: 3 ou mais, o primeiro em 00:00 e pelo menos 10 s entre eles.
 */
function chaptersOf(timeline) {
  const raw = [];
  for (const mk of (timeline.markers || []).filter(m => m.category !== 'beat' && String(m.label || '').trim())) raw.push({ seconds: Math.max(0, Number(mk.time) || 0), title: String(mk.label).trim() });
  if (!raw.length) {
    for (const clip of (timeline.clips || []).filter(c => c.trackId === 'v1' && String(c.label || '').trim())) raw.push({ seconds: Math.max(0, Number(clip.start) || 0), title: String(clip.label).trim() });
  }
  raw.sort((a, b) => a.seconds - b.seconds);
  // o YouTube ignora marcas a menos de 10 s da anterior: fica a primeira de cada trecho
  const spaced = [];
  for (const item of raw) if (!spaced.length || item.seconds - spaced[spaced.length - 1].seconds >= 10) spaced.push(item);
  const startsAtZero = spaced.length > 0 && Math.floor(spaced[0].seconds) === 0;
  const valid = spaced.length >= 3 && startsAtZero;
  const hours = spaced.some(c => c.seconds >= 3600);
  return { valid, chapters: spaced.map(c => ({ time: fmtChapterTime(c.seconds, hours), seconds: c.seconds, title: c.title })) };
}

/**
 * Monta o pacote de publicação de um projeto, sem gravar nada: título, descrição (com capítulos quando eles valem
 * no YouTube), tags e as exportações disponíveis. Tudo vem do projeto e da timeline; o que veio em `input` passa por cima.
 */
function buildPackage(projectId, input = {}) {
  const id = safeId(projectId);
  if (!id) throw new Error(`projectId inválido: ${projectId}`);
  const project = storage.getProject(id);
  if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);
  const timeline = timelineEngine.getTimeline(id);
  const paths = storage.projectPaths(id);
  const { chapters, valid } = chaptersOf(timeline);

  const intro = String(project.hook || '').trim();
  const chapterText = valid ? chapters.map(c => `${c.time} ${c.title}`).join('\n') : '';
  const description = typeof input.description === 'string' && input.description.trim()
    ? input.description
    : [intro, chapterText].filter(Boolean).join('\n\n');
  const tags = Array.isArray(input.tags)
    ? input.tags.map(t => String(t).trim()).filter(Boolean)
    : String(project.topic || '').split(',').map(s => s.trim()).filter(Boolean);
  const exportsList = fs.existsSync(paths.exports) ? fs.readdirSync(paths.exports).filter(f => /\.(mp4|mov|webm|mkv)$/i.test(f)) : [];

  return {
    projectId: id,
    title: String(input.title || project.title || '').slice(0, 100),
    alternateTitle: String(input.altTitle || project.altTitle || '').slice(0, 100),
    description: String(description).slice(0, 5000),
    tags,
    thumbnail: {
      status: input.thumbStatus || project.thumbStatus || '',
      concept: input.thumbConcept || project.thumbConcept || '',
      url: input.thumbUrl || project.thumbUrl || ''
    },
    chapters,
    chaptersValid: valid,
    availableExports: exportsList,
    scheduledPublishDate: input.publishDate || project.publishDate || null
  };
}

class PublishAdapter {
  getPackageFilePath(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.exports, 'publish-package.json');
  }

  /**
   * Grava o pacote do projeto (exports/publish-package.json) e abre um pedido de aprovação humana.
   * Não envia nada: o envio é da área Publicação (src/core/publishing.js), depois que o usuário aprova na interface.
   */
  async preparePackage(projectId, input = {}) {
    const built = buildPackage(projectId, input);
    const id = built.projectId;
    let accounts = [];
    try { accounts = require('../core/publishing').listAccounts().accounts.filter(a => a.status === 'connected').map(a => ({ id: a.id, provider: a.provider, title: a.title })); } catch {}
    const pkg = {
      ...built,
      preparedAt: new Date().toISOString(),
      status: 'awaiting_explicit_human_approval',
      requiresHumanApproval: true,
      connectedAccounts: accounts,
      next: 'Para propor o envio: publishing action=prepare com a exportação (jobId). O usuário aprova na página Publicação.'
    };

    await fsp.writeFile(this.getPackageFilePath(id), JSON.stringify(pkg, null, 2), 'utf8');

    const patch = { title: pkg.title };
    if (pkg.alternateTitle) patch.altTitle = pkg.alternateTitle;
    if (pkg.thumbnail.concept) patch.thumbConcept = pkg.thumbnail.concept;
    if (pkg.thumbnail.status) patch.thumbStatus = pkg.thumbnail.status;
    storage.updateProject(id, patch);

    const approval = storage.createApprovalRequest({
      projectId: id,
      actionType: 'publish_package',
      title: `Aprovar publicação externa: "${pkg.title}"`,
      details: {
        title: pkg.title,
        availableExports: pkg.availableExports,
        scheduledPublishDate: pkg.scheduledPublishDate
      },
      requestedBy: input.client || 'mcp-client'
    });

    pkg.approvalRequestId = approval.id;
    await fsp.writeFile(this.getPackageFilePath(id), JSON.stringify(pkg, null, 2), 'utf8');

    storage.recordAudit({
      client: input.client || 'mcp-client',
      tool: 'publish_prepare_package',
      projectId: id,
      summary: `Pacote de publicação preparado (aguardando aprovação humana explícita: ${approval.id})`
    });

    return pkg;
  }

  getStatus(projectId) {
    const id = safeId(projectId);
    const project = storage.getProject(id);
    if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);

    const pkgFile = this.getPackageFilePath(id);
    const pkg = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, 'utf8')) : null;
    const state = storage.getState();
    const approvals = (state.pendingApprovals || []).filter(a => a.projectId === id);
    let publications = [];
    try { publications = require('../core/publishing').listPublications({ projectId: id, limit: 20 }).publications.map(p => ({ id: p.id, provider: p.provider, state: p.state, title: p.metadata.title, when: p.when, url: p.remote?.url || null })); } catch {}

    return {
      projectId: id,
      stage: project.stage,
      publishDate: project.publishDate || null,
      publishUrl: project.publishUrl || null,
      metrics: project.metrics,
      packagePrepared: Boolean(pkg),
      package: pkg,
      approvals,
      publications
    };
  }
}

const publishAdapter = new PublishAdapter();

module.exports = {
  publishAdapter,
  PublishAdapter,
  buildPackage,
  chaptersOf,
  fmtChapterTime
};
