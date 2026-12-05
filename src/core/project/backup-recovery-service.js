'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  storage,
  BACKUPS_DIR,
  uid,
  safeId,
  atomicWriteFileSync,
  atomicWriteJsonSync
} = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');

const SNAPSHOT_MIRROR_DIR = path.join(BACKUPS_DIR, 'snapshots');
const AUTO_VERSION_GAP_MS = 10 * 60 * 1000;

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

class BackupRecoveryService {
  constructor(deps = {}) {
    this.storage = deps.storage || storage;
    this.timelineEngine = deps.timelineEngine || timelineEngine;
    this._lastAuto = new Map();
  }

  /**
   * Versão automática depois de editar: no máximo uma a cada `gapMs` por projeto e só se a timeline mudou
   * desde a última. A poda já guarda as 30 automáticas mais novas sem tocar nas manuais.
   */
  autoVersion(projectId, { gapMs = AUTO_VERSION_GAP_MS, now = Date.now() } = {}) {
    const id = safeId(projectId);
    if (!id || !this.storage.getProject(id)) return null;
    let last = this._lastAuto.get(id);
    if (!last) {
      const head = this._readAllSnapshotHeaders(id).find(s => s.kind === 'auto');
      last = { at: head ? Date.parse(head.createdAt) || 0 : 0, revision: head?.stats?.revision || null };
      this._lastAuto.set(id, last);
    }
    if (now - last.at < gapMs) return null;
    const timeline = this.timelineEngine.getTimeline(id);
    if (!timeline?.clips?.length || timeline.revision === last.revision) return null;
    const res = this.createSnapshot(id, { kind: 'auto', label: 'Versão automática', createdBy: 'Phanes' });
    this._lastAuto.set(id, { at: now, revision: res.stats.revision });
    return res;
  }

  _mirrorPath(projectId, snapshotId) {
    return path.join(SNAPSHOT_MIRROR_DIR, `${projectId}__${snapshotId}.json`);
  }

  _localPath(projectId, snapshotId) {
    const paths = this.storage.projectPaths(projectId);
    return path.join(paths.snapshots, `${snapshotId}.json`);
  }

  _captureCompositionsBundle(paths) {
    const indexPath = path.join(paths.compositions, 'compositions-index.json');
    const index = readJsonSafe(indexPath, null);
    const list = Array.isArray(index) ? index : (Array.isArray(index?.items) ? index.items : []);
    const items = {};
    for (const item of list) {
      const compId = safeId(item?.id);
      if (!compId) continue;
      const compDir = path.join(paths.compositions, compId);
      if (!fs.existsSync(compDir)) continue;
      const entry = {};
      const specPath = path.join(compDir, 'spec.json');
      const htmlPath = path.join(compDir, 'index.html');
      try {
        if (fs.existsSync(specPath) && fs.statSync(specPath).size <= 512 * 1024) {
          entry.spec = fs.readFileSync(specPath, 'utf8');
        }
      } catch {}
      try {
        if (fs.existsSync(htmlPath) && fs.statSync(htmlPath).size <= 512 * 1024) {
          entry.html = fs.readFileSync(htmlPath, 'utf8');
        }
      } catch {}
      if (entry.spec || entry.html) {
        items[compId] = entry;
      }
    }
    return { index, listCount: list.length, items };
  }

  createSnapshot(projectId, options = {}) {
    const id = safeId(projectId);
    const project = this.storage.getProject(id);
    if (!project) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), {
        statusCode: 404,
        code: 'PROJECT_NOT_FOUND'
      });
    }

    const paths = this.storage.projectPaths(id);
    const timeline = this.timelineEngine.getTimeline(id);
    const mediaIndex = readJsonSafe(path.join(paths.analysis, 'media-index.json'), null);
    const compositions = this._captureCompositionsBundle(paths);
    const mediaCount = mediaIndex && typeof mediaIndex === 'object'
      ? (Array.isArray(mediaIndex.items) ? mediaIndex.items.length : Object.keys(mediaIndex).length)
      : 0;

    const allowedKinds = ['manual', 'autosave', 'auto', 'milestone', 'pre-edit', 'pre-restore', 'pre-import', 'pre-relink'];
    const kind = allowedKinds.includes(options.kind)
      ? options.kind
      : 'manual';
    const createdBy = String(options.createdBy || 'user').slice(0, 60);
    const defaultLabelMap = {
      manual: 'Snapshot manual',
      autosave: 'Salvamento automático',
      auto: 'Salvamento automático',
      milestone: 'Marco do projeto',
      'pre-edit': 'Backup automático antes de editar',
      'pre-restore': 'Backup automático antes de restaurar',
      'pre-import': 'Backup automático antes de importar',
      'pre-relink': 'Backup automático antes de reconectar mídias'
    };
    const label = String(options.label || defaultLabelMap[kind] || 'Snapshot').trim().slice(0, 140);
    const snapshotId = `snap_${Date.now()}_${uid('').slice(0, 6)}`;
    const nowIso = new Date().toISOString();

    const payload = {
      snapshotFormat: 'creative-studio-snapshot',
      schemaVersion: 1,
      snapshotId,
      projectId: id,
      label,
      kind,
      createdAt: nowIso,
      createdBy,
      stats: {
        duration: Number(timeline.duration) || 0,
        clipCount: Array.isArray(timeline.clips) ? timeline.clips.length : 0,
        trackCount: Array.isArray(timeline.tracks) ? timeline.tracks.length : 0,
        revision: timeline.revision || 'revision-1',
        mediaCount,
        compositionCount: compositions.listCount || 0
      },
      project: JSON.parse(JSON.stringify(project)),
      timeline: JSON.parse(JSON.stringify(timeline)),
      mediaIndex,
      compositions: { index: compositions.index, items: compositions.items }
    };

    const localFile = this._localPath(id, snapshotId);
    atomicWriteJsonSync(localFile, payload);

    try {
      fs.mkdirSync(SNAPSHOT_MIRROR_DIR, { recursive: true });
      atomicWriteJsonSync(this._mirrorPath(id, snapshotId), payload);
    } catch {}

    this.pruneSnapshots(id);

    this.storage.recordAudit({
      client: createdBy,
      transport: 'internal',
      tool: 'project_create_snapshot',
      projectId: id,
      status: 'ok',
      summary: `Snapshot "${label}" (${kind}) criado (${snapshotId})`
    });

    const stat = fs.statSync(localFile);
    return {
      ok: true,
      snapshotId,
      projectId: id,
      label,
      kind,
      createdAt: nowIso,
      createdBy,
      stats: payload.stats,
      bytes: stat.size
    };
  }

  _readAllSnapshotHeaders(projectId) {
    const id = safeId(projectId);
    if (!id) return [];
    const paths = this.storage.projectPaths(id);
    const seen = new Map();

    const collectFromDir = (dirPath, filterFn) => {
      if (!fs.existsSync(dirPath)) return;
      for (const file of fs.readdirSync(dirPath)) {
        if (!file.endsWith('.json') || !filterFn(file)) continue;
        const full = path.join(dirPath, file);
        try {
          const stat = fs.statSync(full);
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
          if (parsed?.snapshotFormat !== 'creative-studio-snapshot' || !parsed?.snapshotId) continue;
          if (!seen.has(parsed.snapshotId)) {
            seen.set(parsed.snapshotId, {
              snapshotId: parsed.snapshotId,
              projectId: parsed.projectId || id,
              label: parsed.label || 'Snapshot',
              kind: parsed.kind || 'manual',
              createdAt: parsed.createdAt || new Date(stat.mtimeMs).toISOString(),
              createdBy: parsed.createdBy || 'user',
              stats: parsed.stats || {},
              bytes: stat.size,
              filePath: full
            });
          }
        } catch {}
      }
    };

    collectFromDir(paths.snapshots, name => name.startsWith('snap_'));
    collectFromDir(SNAPSHOT_MIRROR_DIR, name => name.startsWith(`${id}__snap_`));

    return Array.from(seen.values()).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }

  pruneSnapshots(projectId, { maxTotal = 50, maxAuto = 30, maxBytes = 25 * 1024 * 1024 } = {}) {
    const id = safeId(projectId);
    if (!id) return { removedCount: 0, freedBytes: 0 };
    const headers = this._readAllSnapshotHeaders(id);
    let totalBytes = headers.reduce((acc, s) => acc + (s.bytes || 0), 0);
    let autoCount = headers.filter(s => s.kind !== 'manual').length;
    let totalCount = headers.length;
    let removedCount = 0;
    let freedBytes = 0;

    // Remove oldest non-manual snapshots first, then oldest manual if strictly > maxTotal
    const oldestFirst = [...headers].reverse();
    for (const pass of ['non-manual', 'manual-overflow']) {
      for (const snap of oldestFirst) {
        const isManual = snap.kind === 'manual';
        if (pass === 'non-manual' && isManual) continue;
        if (pass === 'manual-overflow' && !isManual) continue;

        const overAuto = !isManual && autoCount > maxAuto;
        const overTotal = totalCount > maxTotal;
        const overBytes = totalBytes > maxBytes && totalCount > 5;
        if (!overAuto && !overTotal && !overBytes) continue;
        if (isManual && !overTotal && !overBytes) continue;

        const res = this.deleteSnapshot(id, snap.snapshotId, { skipAudit: true });
        if (res.deleted) {
          removedCount++;
          freedBytes += snap.bytes || 0;
          totalBytes -= snap.bytes || 0;
          totalCount -= 1;
          if (!isManual) autoCount -= 1;
        }
      }
    }

    return { removedCount, freedBytes };
  }

  listSnapshots(projectId) {
    const id = safeId(projectId);
    const project = this.storage.getProject(id);
    if (!project) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), {
        statusCode: 404,
        code: 'PROJECT_NOT_FOUND'
      });
    }
    const snapshots = this._readAllSnapshotHeaders(id).map(({ filePath, ...rest }) => rest);
    const revisions = this.timelineEngine.getHistory(id);
    return {
      ok: true,
      projectId: id,
      snapshots,
      revisions
    };
  }

  getSnapshot(projectId, snapshotId) {
    const id = safeId(projectId);
    const snapId = safeId(snapshotId);
    if (!id || !snapId) {
      throw Object.assign(new Error('projectId ou snapshotId inválido'), { statusCode: 400 });
    }
    const candidates = [this._localPath(id, snapId), this._mirrorPath(id, snapId)];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const parsed = readJsonSafe(candidate, null);
        if (parsed && parsed.snapshotFormat === 'creative-studio-snapshot') {
          return parsed;
        }
      }
    }
    throw Object.assign(new Error(`Snapshot não encontrado: ${snapshotId}`), {
      statusCode: 404,
      code: 'SNAPSHOT_NOT_FOUND'
    });
  }

  deleteSnapshot(projectId, snapshotId, options = {}) {
    const id = safeId(projectId);
    const snapId = safeId(snapshotId);
    if (!id || !snapId) {
      throw Object.assign(new Error('projectId ou snapshotId inválido'), { statusCode: 400 });
    }
    let deleted = false;
    for (const p of [this._localPath(id, snapId), this._mirrorPath(id, snapId)]) {
      if (fs.existsSync(p)) {
        try {
          fs.rmSync(p, { force: true });
          deleted = true;
        } catch {}
      }
    }
    if (!options.skipAudit && deleted) {
      this.storage.recordAudit({
        client: options.client || 'user',
        transport: 'internal',
        tool: 'project_delete_snapshot',
        projectId: id,
        status: 'ok',
        summary: `Snapshot removido: ${snapId}`
      });
    }
    return { ok: true, deleted, projectId: id, snapshotId: snapId };
  }

  restoreSnapshot(projectId, snapshotId, options = {}) {
    const id = safeId(projectId);
    const project = this.storage.getProject(id);
    if (!project) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), {
        statusCode: 404,
        code: 'PROJECT_NOT_FOUND'
      });
    }

    const createSafetySnapshot = options.createSafetySnapshot !== false;
    const client = String(options.client || 'user').slice(0, 60);

    let safetySnapshot = null;
    if (createSafetySnapshot) {
      safetySnapshot = this.createSnapshot(id, {
        label: `Backup automático antes de restaurar (${snapshotId})`,
        kind: 'pre-restore',
        createdBy: client
      });
    }

    // Also allow restoring directly from a timeline revision ID (e.g. revision-12)
    if (/^(revision-)?\d+$/.test(String(snapshotId || '').trim())) {
      const revResult = this.timelineEngine.restoreRevision(id, String(snapshotId).trim(), {
        client,
        transport: 'backup-recovery'
      });
      return {
        ok: true,
        restoredType: 'revision',
        projectId: id,
        restoredId: revResult.restoredFrom,
        revision: revResult.revision,
        safetySnapshotId: safetySnapshot?.snapshotId || null,
        timeline: revResult.timeline
      };
    }

    const snapshot = this.getSnapshot(id, snapshotId);
    const paths = this.storage.projectPaths(id);
    const currentTimeline = this.timelineEngine.getTimeline(id);

    // Restore project metadata safely while preserving identity
    if (snapshot.project && typeof snapshot.project === 'object') {
      const sp = snapshot.project;
      this.storage.updateProject(id, {
        title: sp.title || project.title,
        type: sp.type || project.type,
        format: sp.format || project.format,
        resolution: sp.resolution || project.resolution,
        fps: sp.fps || project.fps,
        topic: sp.topic ?? project.topic,
        hook: sp.hook ?? project.hook,
        stage: sp.stage || project.stage,
        duration: sp.duration || project.duration,
        targetDurationSeconds: sp.targetDurationSeconds ?? project.targetDurationSeconds,
        scenes: Array.isArray(sp.scenes) ? sp.scenes : project.scenes,
        capture: sp.capture || project.capture,
        editing: sp.editing || project.editing,
        editingNotes: sp.editingNotes ?? project.editingNotes,
        thumbConcept: sp.thumbConcept ?? project.thumbConcept
      });
    }

    // Restore compositions metadata & HTML/specs (preserve other compositions not in snapshot so no files are lost unnecessarily)
    if (snapshot.compositions && snapshot.compositions.index) {
      const compIndexPath = path.join(paths.compositions, 'compositions-index.json');
      atomicWriteJsonSync(compIndexPath, snapshot.compositions.index, { backup: true });
      const items = snapshot.compositions.items || {};
      for (const [compId, files] of Object.entries(items)) {
        const cleanCompId = safeId(compId);
        if (!cleanCompId || !files) continue;
        const compDir = path.join(paths.compositions, cleanCompId);
        fs.mkdirSync(compDir, { recursive: true });
        if (typeof files.spec === 'string') {
          atomicWriteFileSync(path.join(compDir, 'spec.json'), files.spec);
        }
        if (typeof files.html === 'string') {
          atomicWriteFileSync(path.join(compDir, 'index.html'), files.html);
        }
      }
    }

    // Restore media-index preserving any valid extra items currently in raw/
    if (snapshot.mediaIndex && typeof snapshot.mediaIndex === 'object' && !Array.isArray(snapshot.mediaIndex)) {
      const mediaIdxPath = path.join(paths.analysis, 'media-index.json');
      const currentIdx = readJsonSafe(mediaIdxPath, {});
      const merged = { ...(currentIdx && typeof currentIdx === 'object' ? currentIdx : {}) };
      for (const [key, val] of Object.entries(snapshot.mediaIndex)) {
        if (!val || typeof val !== 'object') continue;
        const cur = merged[key];
        const existsOnDisk = fs.existsSync(path.join(paths.raw, path.basename(key))) ||
          fs.existsSync(path.join(paths.legacyMedia, path.basename(key)));
        merged[key] = {
          ...val,
          missing: existsOnDisk ? false : (cur ? Boolean(cur.missing) : Boolean(val.missing))
        };
      }
      atomicWriteJsonSync(mediaIdxPath, merged);
    }

    // Restore canonical timeline as a new revision (keeping full undo path)
    const restoredTimeline = JSON.parse(JSON.stringify(snapshot.timeline || currentTimeline));
    restoredTimeline.projectId = id;
    restoredTimeline.revisionNumber = (Number(currentTimeline.revisionNumber) || 1) + 1;
    restoredTimeline.revision = `revision-${restoredTimeline.revisionNumber}`;
    restoredTimeline.updatedAt = new Date().toISOString();
    restoredTimeline.updatedBy = client;
    restoredTimeline.lastSummary = `Restaurado do snapshot "${snapshot.label || snapshot.snapshotId}"`;
    restoredTimeline.history = {
      undo: [...(currentTimeline.history?.undo || []), Number(currentTimeline.revisionNumber) || 1].slice(-150),
      redo: []
    };

    this.timelineEngine.saveTimelineToDisk(id, restoredTimeline, { saveRevisionSnapshot: true });

    this.storage.recordAudit({
      client,
      transport: 'internal',
      tool: 'project_restore_snapshot',
      projectId: id,
      status: 'ok',
      summary: restoredTimeline.lastSummary,
      revisionBefore: currentTimeline.revision,
      revisionAfter: restoredTimeline.revision
    });

    return {
      ok: true,
      restoredType: 'snapshot',
      projectId: id,
      restoredId: snapshot.snapshotId,
      restoredLabel: snapshot.label,
      previousRevision: currentTimeline.revision,
      revision: restoredTimeline.revision,
      safetySnapshotId: safetySnapshot?.snapshotId || null,
      timeline: restoredTimeline
    };
  }

  getSystemRecoveryReport() {
    const baseStatus = this.storage.getRecoveryStatus();
    const corruptedTimelineProjects = [];
    for (const proj of this.storage.listProjects()) {
      try {
        const paths = this.storage.projectPaths(proj.id);
        const files = fs.existsSync(paths.timeline) ? fs.readdirSync(paths.timeline) : [];
        const corruptedFiles = files.filter(f => f.startsWith('timeline.corrupted-'));
        // só enquanto o aviso da recuperação não foi visto: a cópia do arquivo danificado fica na pasta para sempre,
        // e listar por ela deixava "timeline danificada" na tela inicial de um projeto já restaurado e conferido
        const notice = corruptedFiles.length > 0 ? this.timelineEngine.recoveryNotice(proj.id) : null;
        if (notice) {
          corruptedTimelineProjects.push({
            projectId: proj.id,
            title: proj.title,
            corruptedFiles,
            noticeId: `recovery:${notice.at}`,
            restoredAt: notice.at
          });
        }
      } catch {}
    }
    return {
      ok: true,
      ...baseStatus,
      corruptedTimelineProjects
    };
  }

  dismissSystemRecoveryReport() {
    return { ok: true, ...this.storage.dismissRecoveryStatus() };
  }

  restoreDeletedProjectBackup(backupFileName, options = {}) {
    const cleanName = path.basename(String(backupFileName || '').trim());
    if (!/^deleted-project-[\w.-]+\.json$/i.test(cleanName)) {
      throw Object.assign(new Error('Nome de arquivo de backup inválido.'), { statusCode: 400 });
    }
    const fullPath = path.join(BACKUPS_DIR, cleanName);
    if (!fs.existsSync(fullPath)) {
      throw Object.assign(new Error('Backup de projeto excluído não encontrado.'), { statusCode: 404 });
    }
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const orig = parsed?.project;
    if (!orig || !orig.title) {
      throw Object.assign(new Error('Arquivo de backup corrompido ou incompleto.'), { statusCode: 400 });
    }

    const existsWithSameId = Boolean(this.storage.getProject(orig.id));
    const targetId = existsWithSameId ? uid('proj') : (safeId(orig.id) || uid('proj'));
    const restoredTitle = String(options.title || (existsWithSameId ? `${orig.title} (Restaurado)` : orig.title)).slice(0, 160);

    const created = this.storage.createProject({
      ...orig,
      id: targetId,
      title: restoredTitle,
      pinned: Boolean(orig.pinned)
    });

    const paths = this.storage.projectPaths(created.id);
    if (parsed.timeline && typeof parsed.timeline === 'object') {
      const tl = { ...parsed.timeline, projectId: created.id, updatedAt: new Date().toISOString() };
      this.timelineEngine.saveTimelineToDisk(created.id, tl, { saveRevisionSnapshot: true });
    }
    if (parsed.mediaIndex && typeof parsed.mediaIndex === 'object' && !Array.isArray(parsed.mediaIndex)) {
      atomicWriteJsonSync(path.join(paths.analysis, 'media-index.json'), parsed.mediaIndex);
    }
    if (Array.isArray(parsed.compositionsIndex)) {
      const updatedComps = parsed.compositionsIndex.map(item =>
        item && typeof item === 'object' ? { ...item, projectId: created.id } : item
      );
      atomicWriteJsonSync(path.join(paths.compositions, 'compositions-index.json'), updatedComps);
    } else if (parsed.compositionsIndex && typeof parsed.compositionsIndex === 'object') {
      atomicWriteJsonSync(path.join(paths.compositions, 'compositions-index.json'), {
        ...parsed.compositionsIndex,
        projectId: created.id
      });
    }

    this.storage.recordAudit({
      client: 'recovery',
      transport: 'internal',
      tool: 'project_restore_deleted',
      projectId: created.id,
      status: 'ok',
      summary: `Projeto restaurado a partir do backup ${cleanName}`
    });

    return {
      ok: true,
      project: created,
      restoredFromBackup: cleanName
    };
  }
}

const backupRecoveryService = new BackupRecoveryService();

module.exports = {
  backupRecoveryService,
  BackupRecoveryService,
  AUTO_VERSION_GAP_MS,
  SNAPSHOT_MIRROR_DIR
};
