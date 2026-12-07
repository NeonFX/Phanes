'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, safeId } = require('../core/storage');
const { timelineEngine } = require('../core/timeline/timeline-engine');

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
function chaptersOf(timeline, { markersOnly = false } = {}) {
  const raw = [];
  const markers = (timeline.markers || []).filter(m => m.category !== 'beat' && String(m.label || '').trim());
  // marcadores marcados como capítulo mandam; sem nenhum, valem os nomeados (o "Marcador 3" automático não é título)
  const chapterMarkers = markers.filter(m => m.category === 'chapter');
  const source = chapterMarkers.length ? chapterMarkers : markers.filter(m => !/^Marcador \d+$/i.test(String(m.label).trim()));
  for (const mk of source) raw.push({ seconds: Math.max(0, Number(mk.time) || 0), title: String(mk.label).trim() });
  if (!raw.length && !markersOnly) {
    // só rótulos dados por alguém: o automático é o nome do arquivo ("m-382ceb2377b7_cortes.mp4"), que não é título de capítulo
    const named = c => {
      const l = String(c.label || '').trim();
      return l && l !== 'Clipe' && l !== c.mediaName && l !== c.file && !/\.(?:mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|aac|flac|ogg|png|jpe?g|webp|gif)$/i.test(l);
    };
    for (const clip of (timeline.clips || []).filter(c => c.trackId === 'v1' && named(c))) raw.push({ seconds: Math.max(0, Number(clip.start) || 0), title: String(clip.label).trim() });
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
 * Créditos das mídias do banco (Pexels/Openverse) usadas na timeline. full: todas, com a licença e o link (descrição do
 * YouTube); curto: só as que a licença obriga a creditar (CC BY), para legendas de redes.
 */
function creditsBlock(projectId, timeline, { short = false } = {}) {
  let list = [];
  try { list = require('../core/media/stock-media').stockMedia.credits(projectId, timeline); } catch {}
  if (short) list = list.filter(c => c.credit);
  if (!list.length) return '';
  const lines = list.map(c => short ? `${c.title} — ${c.creator || 'autor'} (${c.licenseLabel})` : c.line);
  return `Créditos:\n${lines.join('\n')}`;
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
    : [intro, chapterText, creditsBlock(id, timeline)].filter(Boolean).join('\n\n');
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

/** "#tag" com acentos e sem espaços/pontuação (o Instagram e o TikTok aceitam letras acentuadas). */
function hashtag(tag) {
  const body = String(tag || '').replace(/^#+/, '').replace(/[^\p{L}\p{N}_]+/gu, '');
  return body.length > 1 ? `#${body}` : null;
}
const LIMITS = { title: 100, description: 5000, tags: 500, instagram: 2200, tiktok: 2200 };

/**
 * Textos prontos para colar em cada rede, a partir do que a pessoa escreveu (título, abertura, tags) e dos
 * capítulos dos marcadores. Nada é enviado: é o pacote copiável. YouTube leva capítulos e tags; Instagram e
 * TikTok, legenda com hashtags.
 */
function copyPackage(projectId) {
  const id = safeId(projectId);
  const project = storage.getProject(id);
  if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);
  const timeline = timelineEngine.getTimeline(id);
  const saved = project.publishText || {};
  const title = String(saved.title ?? project.title ?? '').trim().slice(0, LIMITS.title);
  const intro = String(saved.intro ?? project.hook ?? '').trim();
  const tags = (Array.isArray(saved.tags) ? saved.tags : Array.isArray(project.tags) && project.tags.length ? project.tags : String(project.topic || '').split(','))
    .map(t => String(t).trim()).filter(Boolean).slice(0, 30);
  const ch = chaptersOf(timeline, { markersOnly: true });
  const chapterText = ch.valid ? ch.chapters.map(c => `${c.time} ${c.title}`).join('\n') : '';
  const hashtags = [...new Set(tags.map(hashtag).filter(Boolean))];
  // YouTube mostra até 3 hashtags acima do título; tags vão no campo próprio (até 500 caracteres somados)
  const credits = creditsBlock(id, timeline), shortCredits = creditsBlock(id, timeline, { short: true });
  const ytDescription = [intro, chapterText, credits, hashtags.slice(0, 3).join(' ')].filter(Boolean).join('\n\n').slice(0, LIMITS.description);
  let tagsText = '';
  for (const t of tags) { const next = tagsText ? `${tagsText}, ${t}` : t; if (next.length > LIMITS.tags) break; tagsText = next; }
  const social = (lead, n) => [lead, shortCredits, hashtags.slice(0, n).join(' ')].filter(Boolean).join('\n\n');
  return {
    projectId: id,
    input: { title, intro, tags },
    youtube: { title, description: ytDescription, tags: tagsText },
    instagram: { caption: social(intro || title, 5).slice(0, LIMITS.instagram) },
    tiktok: { caption: social(intro ? `${title ? `${title} · ` : ''}${intro}` : title, 5).slice(0, LIMITS.tiktok) },
    credits: (() => { try { return require('../core/media/stock-media').stockMedia.credits(id, timeline).map(c => ({ mediaName: c.mediaName, line: c.line, required: Boolean(c.credit) })); } catch { return []; } })(),
    chapters: ch.chapters,
    chaptersValid: ch.valid,
    chaptersProblem: ch.valid ? null : !ch.chapters.length ? 'Sem capítulos: marque na régua (M) e ligue "Capítulo"' : ch.chapters.length < 3 ? `${ch.chapters.length} de 3 capítulos que o YouTube pede` : 'O primeiro capítulo precisa começar em 0:00',
    aspectRatio: timeline.settings?.aspectRatio || '16:9',
    limits: LIMITS
  };
}

/** Grava o que a pessoa escreveu no pacote (título vira o do projeto) e devolve os textos refeitos. */
function saveCopyInput(projectId, input = {}) {
  const id = safeId(projectId);
  const project = storage.getProject(id);
  if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);
  const next = { ...(project.publishText || {}) };
  if (input.title !== undefined) next.title = String(input.title).slice(0, LIMITS.title);
  if (input.intro !== undefined) next.intro = String(input.intro).slice(0, 3000);
  if (input.tags !== undefined) {
    const list = Array.isArray(input.tags) ? input.tags : String(input.tags).split(',');
    next.tags = list.map(t => String(t).replace(/^#+/, '').trim()).filter(Boolean).slice(0, 30);
  }
  storage.updateProject(id, { publishText: next });
  return copyPackage(id);
}

class PublishAdapter {
  getPackageFilePath(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.exports, 'publish-package.json');
  }

  /**
   * Grava o pacote do projeto (exports/publish-package.json) e abre um pedido de aprovação humana.
   * Não envia nada: o envio é da área Publicação (src/core/publishing/publishing.js), depois que o usuário aprova na interface.
   */
  async preparePackage(projectId, input = {}) {
    const built = buildPackage(projectId, input);
    const id = built.projectId;
    let accounts = [];
    try { accounts = require('../core/publishing/publishing').listAccounts().accounts.filter(a => a.status === 'connected').map(a => ({ id: a.id, provider: a.provider, title: a.title })); } catch {}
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
    try { publications = require('../core/publishing/publishing').listPublications({ projectId: id, limit: 20 }).publications.map(p => ({ id: p.id, provider: p.provider, state: p.state, title: p.metadata.title, when: p.when, url: p.remote?.url || null })); } catch {}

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
  copyPackage,
  saveCopyInput,
  chaptersOf,
  fmtChapterTime
};
