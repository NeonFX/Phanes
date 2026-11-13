'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage, safeId } = require('../core/storage');
const { timelineEngine } = require('../core/timeline-engine');

function fmtChapterTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

class PublishAdapter {
  getPackageFilePath(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.exports, 'publish-package.json');
  }

  async preparePackage(projectId, input = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`projectId inválido: ${projectId}`);
    const project = storage.getProject(id);
    if (!project) throw new Error(`Projeto não encontrado: ${projectId}`);

    const timeline = timelineEngine.getTimeline(id);
    const paths = storage.projectPaths(id);

    // Build chapters automatically from timeline markers or project scenes
    const chapters = [];
    if (timeline.markers && timeline.markers.length) {
      for (const mk of timeline.markers.filter(m => m.category !== 'beat')) {
        chapters.push({ time: fmtChapterTime(mk.time), seconds: mk.time, title: mk.label });
      }
    }
    if (chapters.length === 0) {
      chapters.push({ time: '00:00', seconds: 0, title: 'Introdução & Gancho' });
      const mainClips = timeline.clips.filter(c => c.trackId === 'v1');
      for (let i = 1; i < mainClips.length; i++) {
        if (mainClips[i].start >= 10) {
          chapters.push({
            time: fmtChapterTime(mainClips[i].start),
            seconds: mainClips[i].start,
            title: mainClips[i].label || `Seção ${i + 1}`
          });
        }
      }
    }

    const exportsList = fs.existsSync(paths.exports)
      ? fs.readdirSync(paths.exports).filter(f => f.endsWith('.mp4'))
      : [];

    const pkg = {
      projectId: id,
      preparedAt: new Date().toISOString(),
      status: 'awaiting_explicit_human_approval',
      requiresHumanApproval: true,
      title: String(input.title || project.title).slice(0, 100),
      alternateTitle: String(input.altTitle || project.altTitle || `${project.title} — Bastidores`).slice(0, 100),
      description: String(
        input.description ||
          `${project.hook || project.title}\n\nCapítulos:\n${chapters.map(c => `${c.time} ${c.title}`).join('\n')}`
      ).slice(0, 5000),
      tags: Array.isArray(input.tags)
        ? input.tags
        : String(project.topic || ' audiovisual, produção, edição ')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
      thumbnail: {
        status: input.thumbStatus || project.thumbStatus || 'conceito',
        concept: input.thumbConcept || project.thumbConcept || project.title,
        url: input.thumbUrl || project.thumbUrl || ''
      },
      chapters,
      availableExports: exportsList,
      scheduledPublishDate: input.publishDate || project.publishDate || null,
      youtubeOAuthConfigured: Boolean(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET)
    };

    await fsp.writeFile(this.getPackageFilePath(id), JSON.stringify(pkg, null, 2), 'utf8');

    // Update project metadata and create explicit human approval gate if publication is requested
    storage.updateProject(id, {
      title: pkg.title,
      altTitle: pkg.alternateTitle,
      thumbConcept: pkg.thumbnail.concept,
      thumbStatus: pkg.thumbnail.status
    });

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

    return {
      projectId: id,
      stage: project.stage,
      publishDate: project.publishDate || null,
      publishUrl: project.publishUrl || null,
      metrics: project.metrics,
      packagePrepared: Boolean(pkg),
      package: pkg,
      approvals
    };
  }
}

const publishAdapter = new PublishAdapter();

module.exports = {
  publishAdapter,
  PublishAdapter
};
