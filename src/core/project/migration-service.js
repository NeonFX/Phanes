'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { runIoSync, runIoAsync } = require('../lib/io-steps');

const FULL_HASH_THRESHOLD_BYTES = 64 * 1024 * 1024;

/** Impressão digital: SHA-256 inteiro até 64 MB, acima disso início, meio e fim. Passos de E/S: ../lib/io-steps.js. */
function* quickFingerprintSteps(filePath) {
  const stat = yield ['stat', filePath];
  const size = stat.size;
  if (size <= FULL_HASH_THRESHOLD_BYTES) {
    const hash = crypto.createHash('sha256');
    const fd = yield ['open', filePath, 'r'];
    try {
      const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, size)));
      let offset = 0;
      while (offset < size) {
        const read = yield ['read', fd, buf, 0, Math.min(buf.length, size - offset), offset];
        if (read <= 0) break;
        hash.update(buf.subarray(0, read));
        offset += read;
      }
      const hex = hash.digest('hex');
      return { sha256: hex, fingerprint: `sha256:${hex}`, bytes: size };
    } finally {
      yield ['close', fd];
    }
  }

  const chunk = 4 * 1024 * 1024;
  const fd = yield ['open', filePath, 'r'];
  try {
    const hash = crypto.createHash('sha256');
    const sizeBuf = Buffer.allocUnsafe(8);
    sizeBuf.writeBigUInt64LE(BigInt(size));
    hash.update(sizeBuf);
    const buf = Buffer.allocUnsafe(chunk);
    const positions = [0, Math.floor((size - chunk) / 2), Math.max(0, size - chunk)];
    for (const pos of positions) {
      const read = yield ['read', fd, buf, 0, chunk, pos];
      if (read > 0) hash.update(buf.subarray(0, read));
    }
    return { sha256: null, fingerprint: `sha256p:${hash.digest('hex')}`, bytes: size };
  } finally {
    yield ['close', fd];
  }
}
const computeQuickFingerprintSync = filePath => runIoSync(quickFingerprintSteps(filePath));

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, valid: false, data: null, error: null };
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    return { exists: true, valid: true, data, error: null };
  } catch (err) {
    return { exists: true, valid: false, data: null, error: err.message };
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (['EPERM', 'EBUSY', 'EACCES', 'EXDEV'].includes(err.code)) {
      fs.copyFileSync(tmp, filePath);
      try { fs.unlinkSync(tmp); } catch {}
    } else {
      throw err;
    }
  }
}

function getDirByteSize(dirPath, depth = 0) {
  if (!dirPath || depth > 10 || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    try {
      if (entry.isFile()) {
        total += fs.statSync(full).size;
      } else if (entry.isDirectory()) {
        total += getDirByteSize(full, depth + 1);
      }
    } catch {}
  }
  return total;
}

function copyDirNonDestructive(srcDir, dstDir, skippedFiles = []) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirNonDestructive(srcPath, dstPath, skippedFiles);
    } else if (entry.isFile()) {
      if (fs.existsSync(dstPath)) {
        skippedFiles.push(dstPath);
      } else {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }
}

function getFreeDiskBytes(targetPath) {
  let probe = path.resolve(targetPath);
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(probe);
      return Number(stat.bavail) * Number(stat.bsize);
    }
  } catch {}
  return null;
}

function hasLegacyData(sourceWorkspace) {
  if (!sourceWorkspace || !fs.existsSync(sourceWorkspace)) return false;
  const dbState = path.join(sourceWorkspace, 'db', 'studio-state.json');
  const rootState = path.join(sourceWorkspace, 'state.json');
  const projectsDir = path.join(sourceWorkspace, 'projects');
  if (fs.existsSync(dbState) || fs.existsSync(rootState)) return true;
  if (fs.existsSync(projectsDir)) {
    try {
      const dirs = fs.readdirSync(projectsDir, { withFileTypes: true });
      if (dirs.some(d => d.isDirectory())) return true;
    } catch {}
  }
  return false;
}

function inspectProjectMediaIntegrity(projectBaseDir) {
  const rawDir = path.join(projectBaseDir, 'raw');
  const legacyMediaDir = path.join(projectBaseDir, 'media');
  const timelineFile = path.join(projectBaseDir, 'timeline', 'timeline.json');
  const mediaIndexFile = path.join(projectBaseDir, 'analysis', 'media-index.json');

  const missingMediaFiles = [];
  const jsonWarnings = [];

  const fileExistsInProject = (mediaName, externalPath = null) => {
    if (mediaName) {
      const base = path.basename(String(mediaName));
      if (fs.existsSync(path.join(rawDir, base)) || fs.existsSync(path.join(legacyMediaDir, base))) {
        return true;
      }
    }
    if (externalPath && fs.existsSync(externalPath)) return true;
    return false;
  };

  let timelineModified = false;
  if (fs.existsSync(timelineFile)) {
    const tlRes = safeReadJson(timelineFile);
    if (!tlRes.valid || !tlRes.data) {
      jsonWarnings.push({ file: timelineFile, error: tlRes.error || 'JSON inválido' });
    } else if (Array.isArray(tlRes.data.clips)) {
      for (const clip of tlRes.data.clips) {
        if (!clip || !clip.mediaName) continue;
        const extPath = clip.externalPath || clip.sourcePath || clip.filePath || clip.originalPath || null;
        if (!fileExistsInProject(clip.mediaName, extPath)) {
          if (!clip.missingMedia) {
            clip.missingMedia = true;
            if (extPath && !clip.originalPath) clip.originalPath = extPath;
            timelineModified = true;
          }
          if (!missingMediaFiles.some(m => m.mediaName === clip.mediaName)) {
            missingMediaFiles.push({
              mediaName: clip.mediaName,
              clipId: clip.id,
              originalPath: clip.originalPath || extPath || path.join(rawDir, path.basename(clip.mediaName))
            });
          }
        } else if (clip.missingMedia) {
          delete clip.missingMedia;
          timelineModified = true;
        }
      }
      if (timelineModified) {
        try {
          writeJsonAtomic(timelineFile, tlRes.data);
        } catch {}
      }
    }
  }

  if (fs.existsSync(mediaIndexFile)) {
    const idxRes = safeReadJson(mediaIndexFile);
    if (!idxRes.valid) {
      jsonWarnings.push({ file: mediaIndexFile, error: idxRes.error || 'JSON inválido' });
    } else if (idxRes.data && typeof idxRes.data === 'object') {
      for (const [name, meta] of Object.entries(idxRes.data)) {
        const extPath = meta?.externalPath || meta?.originalPath || meta?.filePath || null;
        if (!fileExistsInProject(name, extPath)) {
          if (!missingMediaFiles.some(m => m.mediaName === name)) {
            missingMediaFiles.push({
              mediaName: name,
              clipId: null,
              originalPath: extPath || path.join(rawDir, path.basename(name))
            });
          }
        }
      }
    }
  }

  return { missingMediaFiles, jsonWarnings };
}

class MigrationService {
  getReceiptPath(targetWorkspace) {
    return path.join(targetWorkspace, 'migration-receipt.json');
  }

  hasReceipt(targetWorkspace) {
    return fs.existsSync(this.getReceiptPath(targetWorkspace));
  }

  readReceipt(targetWorkspace) {
    const res = safeReadJson(this.getReceiptPath(targetWorkspace));
    return res.valid ? res.data : null;
  }

  /**
   * 7-step non-destructive migration from legacy workspace to desktop AppData workspace.
   */
  ensureMigrated({ sourceWorkspace, targetWorkspace, appDataDir, force = false } = {}) {
    if (!sourceWorkspace || !targetWorkspace) {
      return { migrated: false, skippedReason: 'missing_paths' };
    }
    const srcRoot = path.resolve(sourceWorkspace);
    const dstRoot = path.resolve(targetWorkspace);
    if (srcRoot.toLowerCase() === dstRoot.toLowerCase()) {
      return { migrated: false, skippedReason: 'same_workspace' };
    }

    const receiptPath = this.getReceiptPath(dstRoot);
    if (!force && fs.existsSync(receiptPath)) {
      return { migrated: false, skippedReason: 'already_migrated', receiptPath };
    }

    const isDesktopMode =
      process.env.CREATIVE_STUDIO_DESKTOP === '1' ||
      (appDataDir && dstRoot.toLowerCase().startsWith(path.resolve(appDataDir).toLowerCase()));

    if (!force && !isDesktopMode) {
      return { migrated: false, skippedReason: 'not_desktop_mode' };
    }

    if (!hasLegacyData(srcRoot)) {
      return { migrated: false, skippedReason: 'no_legacy_data' };
    }

    // Step 1: Inspect source state.json / db/studio-state.json, projects/, assets/, exports/
    const srcDbStateFile = path.join(srcRoot, 'db', 'studio-state.json');
    const srcLegacyStateFile = path.join(srcRoot, 'state.json');
    const srcJobsFile = path.join(srcRoot, 'jobs.json');
    const srcProjectsDir = path.join(srcRoot, 'projects');
    const srcAssetsDir = path.join(srcRoot, 'assets');
    const srcExportsDir = path.join(srcRoot, 'exports');

    const chosenStateFile = fs.existsSync(srcDbStateFile)
      ? srcDbStateFile
      : fs.existsSync(srcLegacyStateFile)
        ? srcLegacyStateFile
        : null;

    const projectDirs = fs.existsSync(srcProjectsDir)
      ? fs.readdirSync(srcProjectsDir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)
      : [];

    // Step 2: Validate JSON integrity
    const jsonWarnings = [];
    let legacyState = null;
    if (chosenStateFile) {
      const parsed = safeReadJson(chosenStateFile);
      if (!parsed.valid || !parsed.data || typeof parsed.data !== 'object') {
        throw new Error(`Falha de integridade JSON no estado legado (${chosenStateFile}): ${parsed.error || 'estrutura inválida'}`);
      }
      legacyState = parsed.data;
    }

    if (fs.existsSync(srcJobsFile)) {
      const jobsRes = safeReadJson(srcJobsFile);
      if (!jobsRes.valid) {
        jsonWarnings.push({ file: srcJobsFile, error: jobsRes.error });
      }
    }

    // Step 3: Save safety backup in <legacyWorkspace>/backups/pre-desktop-migration-<timestamp>.json
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const legacyBackupDir = path.join(srcRoot, 'backups');
    const backupFile = path.join(legacyBackupDir, `pre-desktop-migration-${stamp}.json`);
    writeJsonAtomic(backupFile, {
      backedUpAt: new Date().toISOString(),
      sourceWorkspace: srcRoot,
      targetWorkspace: dstRoot,
      stateFile: chosenStateFile,
      projectDirs,
      state: legacyState
    });

    // Step 4: Check free disk space on target volume
    const neededBytes =
      getDirByteSize(srcProjectsDir) +
      getDirByteSize(srcAssetsDir) +
      getDirByteSize(srcExportsDir) +
      getDirByteSize(path.join(srcRoot, 'db'));
    const freeBytes = getFreeDiskBytes(dstRoot);
    const minBufferBytes = 10 * 1024 * 1024;
    if (freeBytes !== null && freeBytes < neededBytes + minBufferBytes) {
      throw new Error(
        `Espaço em disco insuficiente no destino (${dstRoot}): necessário ${Math.ceil((neededBytes + minBufferBytes) / (1024 * 1024))} MB, disponível ${Math.floor(freeBytes / (1024 * 1024))} MB.`
      );
    }

    // Step 5: Copy project/media files cleanly without overwriting conflicting IDs
    fs.mkdirSync(path.join(dstRoot, 'db'), { recursive: true });
    fs.mkdirSync(path.join(dstRoot, 'backups'), { recursive: true });
    fs.mkdirSync(path.join(dstRoot, 'projects'), { recursive: true });

    const copiedProjects = [];
    const skippedProjects = [];
    const skippedFiles = [];

    for (const projId of projectDirs) {
      const srcProj = path.join(srcProjectsDir, projId);
      const dstProj = path.join(dstRoot, 'projects', projId);
      if (fs.existsSync(dstProj)) {
        skippedProjects.push(projId);
        continue;
      }
      copyDirNonDestructive(srcProj, dstProj, skippedFiles);
      copiedProjects.push(projId);
    }

    if (fs.existsSync(srcAssetsDir)) {
      copyDirNonDestructive(srcAssetsDir, path.join(dstRoot, 'assets'), skippedFiles);
    }
    if (fs.existsSync(srcExportsDir)) {
      copyDirNonDestructive(srcExportsDir, path.join(dstRoot, 'exports'), skippedFiles);
    }

    const dstStateFile = path.join(dstRoot, 'db', 'studio-state.json');
    let finalState = null;
    if (legacyState) {
      if (!fs.existsSync(dstStateFile)) {
        finalState = JSON.parse(JSON.stringify(legacyState));
      } else {
        const existingRes = safeReadJson(dstStateFile);
        if (existingRes.valid && existingRes.data && typeof existingRes.data === 'object') {
          finalState = existingRes.data;
          if (!Array.isArray(finalState.workspaces)) finalState.workspaces = [];
          if (!Array.isArray(finalState.projects)) finalState.projects = [];
          if (!Array.isArray(finalState.jobs)) finalState.jobs = [];
          if (!finalState.library || typeof finalState.library !== 'object') {
            finalState.library = { clips: [], assets: [], prompts: [], styles: [] };
          }
          for (const ws of Array.isArray(legacyState.workspaces) ? legacyState.workspaces : []) {
            if (ws?.id && !finalState.workspaces.some(w => w.id === ws.id)) {
              finalState.workspaces.push(ws);
            }
          }
          for (const p of Array.isArray(legacyState.projects) ? legacyState.projects : []) {
            if (p?.id && !finalState.projects.some(x => x.id === p.id)) {
              finalState.projects.push(p);
            }
          }
          for (const job of Array.isArray(legacyState.jobs) ? legacyState.jobs : []) {
            if (job?.id && !finalState.jobs.some(j => j.id === job.id)) {
              finalState.jobs.push(job);
            }
          }
          for (const key of ['clips', 'assets', 'prompts', 'styles']) {
            if (!Array.isArray(finalState.library[key])) finalState.library[key] = [];
            for (const item of Array.isArray(legacyState.library?.[key]) ? legacyState.library[key] : []) {
              if (item?.id && !finalState.library[key].some(x => x.id === item.id)) {
                finalState.library[key].push(item);
              }
            }
          }
        } else {
          finalState = JSON.parse(JSON.stringify(legacyState));
        }
      }
    }

    // Step 6: Validate migrated projects and flag missing external media paths gracefully
    const missingMediaWarnings = [];
    const targetProjectsRoot = path.join(dstRoot, 'projects');
    const inspectIds = [...new Set([...copiedProjects, ...((finalState?.projects || []).map(p => p.id))])];
    for (const pid of inspectIds) {
      const pDir = path.join(targetProjectsRoot, pid);
      if (!fs.existsSync(pDir)) continue;
      const check = inspectProjectMediaIntegrity(pDir);
      if (check.jsonWarnings.length) {
        jsonWarnings.push(...check.jsonWarnings);
      }
      if (check.missingMediaFiles.length) {
        missingMediaWarnings.push({
          projectId: pid,
          missingFiles: check.missingMediaFiles
        });
        if (finalState && Array.isArray(finalState.projects)) {
          const projEntry = finalState.projects.find(p => p.id === pid);
          if (projEntry) {
            projEntry.missingMedia = true;
            projEntry.missingMediaFiles = check.missingMediaFiles;
          }
        }
      }
    }

    if (finalState) {
      if (!Array.isArray(finalState.migrations)) finalState.migrations = [];
      finalState.migrations.push({
        version: 'desktop-migration-1',
        appliedAt: new Date().toISOString(),
        sourceWorkspace: srcRoot,
        copiedProjects: copiedProjects.length,
        skippedProjects: skippedProjects.length
      });
      writeJsonAtomic(dstStateFile, finalState);
    }

    // Step 7: Write <targetWorkspace>/migration-receipt.json
    const receipt = {
      schemaVersion: 1,
      status: 'completed',
      migratedAt: new Date().toISOString(),
      sourceWorkspace: srcRoot,
      targetWorkspace: dstRoot,
      backupFile,
      diskCheck: {
        neededBytes,
        freeBytes
      },
      copiedProjects,
      skippedProjects,
      skippedFilesCount: skippedFiles.length,
      missingMediaWarnings,
      jsonWarnings
    };
    writeJsonAtomic(receiptPath, receipt);

    return { migrated: true, receiptPath, receipt };
  }

  /**
   * Inspects project timeline and media-index to append missingMedia entries so UI can offer Relink.
   */
  augmentProjectMediasWithMissing(storage, projectId, medias = [], timeline = null) {
    const paths = storage.projectPaths(projectId);
    const presentNames = new Set((medias || []).map(m => m.name));
    const missingMap = new Map();

    const idxRes = safeReadJson(path.join(paths.analysis, 'media-index.json'));
    const idxData = idxRes.valid && idxRes.data && typeof idxRes.data === 'object' ? idxRes.data : {};

    const tl = timeline || safeReadJson(path.join(paths.timeline, 'timeline.json')).data;
    if (tl && Array.isArray(tl.clips)) {
      for (const clip of tl.clips) {
        if (!clip || !clip.mediaName) continue;
        const clean = path.basename(String(clip.mediaName));
        if (presentNames.has(clean)) continue;
        const existsRaw = fs.existsSync(path.join(paths.raw, clean));
        const existsLeg = fs.existsSync(path.join(paths.legacyMedia, clean));
        if (!existsRaw && !existsLeg) {
          const idxMeta = idxData[clean] || idxData[clip.mediaName] || null;
          if (!missingMap.has(clean)) {
            missingMap.set(clean, {
              name: clean,
              displayName: idxMeta?.displayName || clip.label || clean.replace(/^(m|seg|vo)-[a-f0-9]{12}_/i, ''),
              kind: idxMeta?.kind || clip.mediaKind || (clip.type === 'audio' ? 'audio' : 'video'),
              duration: idxMeta?.duration || clip.mediaDuration || clip.duration || 0,
              bytes: idxMeta?.bytes || clip.mediaBytes || 0,
              width: idxMeta?.width || null,
              height: idxMeta?.height || null,
              fps: idxMeta?.fps || null,
              sha256: idxMeta?.sha256 || clip.mediaSha256 || null,
              fingerprint: idxMeta?.fingerprint || clip.mediaFingerprint || null,
              missingMedia: true,
              missing: true,
              originalPath: idxMeta?.originalPath || clip.originalPath || clip.externalPath || path.join(paths.raw, clean),
              path: null,
              clipIds: [clip.id]
            });
          } else {
            missingMap.get(clean).clipIds.push(clip.id);
          }
        }
      }
    }

    for (const [name, meta] of Object.entries(idxData)) {
      const clean = path.basename(String(name));
      if (presentNames.has(clean)) continue;
      if (!fs.existsSync(path.join(paths.raw, clean)) && !fs.existsSync(path.join(paths.legacyMedia, clean))) {
        if (!missingMap.has(clean)) {
          missingMap.set(clean, {
            name: clean,
            displayName: meta?.displayName || clean,
            kind: meta?.kind || 'video',
            duration: meta?.duration || 0,
            bytes: meta?.bytes || 0,
            width: meta?.width || null,
            height: meta?.height || null,
            fps: meta?.fps || null,
            sha256: meta?.sha256 || null,
            fingerprint: meta?.fingerprint || null,
            missingMedia: true,
            missing: true,
            originalPath: meta?.originalPath || meta?.externalPath || path.join(paths.raw, clean),
            path: null,
            clipIds: []
          });
        }
      }
    }

    const enriched = (medias || []).map(m => {
      const rawFile = path.join(paths.raw, m.name);
      const legFile = path.join(paths.legacyMedia, m.name);
      const resolvedFile = fs.existsSync(rawFile) ? rawFile : (fs.existsSync(legFile) ? legFile : null);
      return {
        ...m,
        missingMedia: !resolvedFile,
        missing: !resolvedFile,
        path: resolvedFile
      };
    });

    for (const miss of missingMap.values()) {
      enriched.push(miss);
    }

    return enriched;
  }

  /**
   * Returns a detailed integrity report for a project (missing media + timeline/JSON health).
   */
  getProjectIntegrityReport(storage, projectId) {
    const project = storage.getProject(projectId);
    if (!project) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), {
        code: 'PROJECT_NOT_FOUND',
        statusCode: 404
      });
    }

    const paths = storage.projectPaths(projectId);
    const corruptedFiles = [];

    const tlFile = path.join(paths.timeline, 'timeline.json');
    const tlRes = safeReadJson(tlFile);
    if (tlRes.exists && !tlRes.valid) {
      corruptedFiles.push({ file: 'timeline/timeline.json', error: tlRes.error || 'JSON inválido' });
    }
    const idxFile = path.join(paths.analysis, 'media-index.json');
    const idxRes = safeReadJson(idxFile);
    if (idxRes.exists && !idxRes.valid) {
      corruptedFiles.push({ file: 'analysis/media-index.json', error: idxRes.error || 'JSON inválido' });
    }
    const compIdxFile = path.join(paths.compositions, 'compositions-index.json');
    const compIdxRes = safeReadJson(compIdxFile);
    if (compIdxRes.exists && !compIdxRes.valid) {
      corruptedFiles.push({ file: 'compositions/compositions-index.json', error: compIdxRes.error || 'JSON inválido' });
    }

    try {
      const tlFiles = fs.existsSync(paths.timeline) ? fs.readdirSync(paths.timeline) : [];
      for (const f of tlFiles) {
        if (f.startsWith('timeline.corrupted-')) {
          corruptedFiles.push({ file: `timeline/${f}`, error: 'Backup de timeline corrompida detectado' });
        }
      }
    } catch {}

    const timeline = tlRes.valid && tlRes.data ? tlRes.data : null;
    const rawFiles = [];
    for (const dir of [paths.raw, paths.legacyMedia]) {
      if (!fs.existsSync(dir)) continue;
      try {
        for (const name of fs.readdirSync(dir)) {
          const full = path.join(dir, name);
          try {
            if (fs.statSync(full).isFile() && !rawFiles.some(x => x.name === name)) {
              rawFiles.push({ name });
            }
          } catch {}
        }
      } catch {}
    }

    const augmented = this.augmentProjectMediasWithMissing(storage, projectId, rawFiles, timeline);
    const clipsByMedia = new Map();
    if (timeline && Array.isArray(timeline.clips)) {
      for (const clip of timeline.clips) {
        if (!clip?.mediaName) continue;
        const clean = path.basename(String(clip.mediaName));
        if (!clipsByMedia.has(clean)) clipsByMedia.set(clean, []);
        clipsByMedia.get(clean).push({
          clipId: clip.id,
          trackId: clip.trackId,
          label: clip.label || clean,
          start: clip.start,
          duration: clip.duration,
          inPoint: clip.inPoint,
          outPoint: clip.outPoint
        });
      }
    }

    const missingItems = augmented
      .filter(m => m.missingMedia)
      .map(m => {
        const clips = clipsByMedia.get(m.name) || [];
        return {
          mediaName: m.name,
          displayName: m.displayName || m.name,
          kind: m.kind || 'video',
          expectedBytes: Number(m.bytes) || 0,
          expectedDuration: Number(m.duration) || 0,
          width: m.width || null,
          height: m.height || null,
          fps: m.fps || null,
          sha256: m.sha256 || null,
          fingerprint: m.fingerprint || null,
          lastKnownPath: m.originalPath || null,
          usedInTimeline: clips.length > 0,
          clipCount: clips.length,
          clips
        };
      });

    const missingInTimelineCount = missingItems.filter(i => i.usedInTimeline).length;
    const presentMediaCount = augmented.length - missingItems.length;

    return {
      ok: missingItems.length === 0 && corruptedFiles.length === 0,
      projectId,
      totalMediaCount: augmented.length,
      presentMediaCount,
      missingCount: missingItems.length,
      missingInTimelineCount,
      missingItems,
      corruptedFiles,
      canAutoRelink: missingItems.length > 0
    };
  }

  /**
   * Walks searchDirectory and evaluates candidates for each missing media by hash, name+size, and size.
   * Never marks ambiguous name-only matches as autoSelect.
   */
  scanRelinkCandidates(storage, projectId, options = {}) {
    return runIoSync(this.scanRelinkSteps(storage, projectId, options));
  }

  /** Igual a scanRelinkCandidates, sem parar o servidor enquanto percorre a pasta (um HD externo inteiro, às vezes). */
  scanRelinkCandidatesAsync(storage, projectId, options = {}) {
    return runIoAsync(this.scanRelinkSteps(storage, projectId, options));
  }

  /** Passos de E/S (src/core/lib/io-steps.js): leitura das pastas, stat e impressão digital pedidos com yield. */
  *scanRelinkSteps(storage, projectId, { searchDirectory, maxDepth = 5 } = {}) {
    if (!searchDirectory) {
      throw Object.assign(new Error('Informe "searchDirectory" para procurar mídias.'), { statusCode: 400 });
    }
    const dir = path.resolve(String(searchDirectory));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw Object.assign(new Error(`Diretório de busca inválido: ${searchDirectory}`), { statusCode: 400 });
    }

    const report = this.getProjectIntegrityReport(storage, projectId);
    const scannedFiles = [];
    const byLowerName = new Map();
    const bySize = new Map();
    const skipDirs = new Set(['node_modules', '.git', 'proxies', 'temp', '$recycle.bin', 'system volume information']);

    const walk = function* (cur, depth = 0) {
      if (depth > maxDepth || scannedFiles.length > 10000) return;
      let entries = [];
      try {
        entries = yield ['readdir', cur, { withFileTypes: true }];
      } catch {
        return;
      }
      for (const e of entries) {
        const lower = e.name.toLowerCase();
        if (e.isDirectory()) {
          if (skipDirs.has(lower) || lower.startsWith('.import-staging-')) continue;
          yield* walk(path.join(cur, e.name), depth + 1);
        } else if (e.isFile()) {
          const full = path.join(cur, e.name);
          let st;
          try { st = yield ['stat', full]; } catch { continue; }
          const rec = { name: e.name, lower, full, bytes: st.size, mtimeMs: st.mtimeMs };
          scannedFiles.push(rec);
          if (!byLowerName.has(lower)) byLowerName.set(lower, []);
          byLowerName.get(lower).push(rec);
          if (!bySize.has(st.size)) bySize.set(st.size, []);
          bySize.get(st.size).push(rec);
        }
      }
    };
    yield* walk(dir);

    const fpCache = new Map();
    const getFp = function* (filePath) {
      if (!fpCache.has(filePath)) {
        try {
          fpCache.set(filePath, yield* quickFingerprintSteps(filePath));
        } catch {
          fpCache.set(filePath, { sha256: null, fingerprint: null, bytes: 0 });
        }
      }
      return fpCache.get(filePath);
    };

    const items = [];
    for (const miss of report.missingItems) {
      const exactLower = path.basename(miss.mediaName).toLowerCase();
      const displayLower = path.basename(miss.displayName || miss.mediaName).toLowerCase();
      const origLower = miss.lastKnownPath ? path.basename(miss.lastKnownPath).toLowerCase() : '';

      const nameMatches = new Map();
      for (const nm of [exactLower, displayLower, origLower].filter(Boolean)) {
        for (const rec of byLowerName.get(nm) || []) {
          nameMatches.set(rec.full, rec);
        }
      }

      const poolMap = new Map(nameMatches);
      if (miss.expectedBytes > 0) {
        for (const rec of bySize.get(miss.expectedBytes) || []) {
          poolMap.set(rec.full, rec);
        }
      }

      const sameNameCount = nameMatches.size;
      const sameSizeCount = miss.expectedBytes > 0 ? (bySize.get(miss.expectedBytes) || []).length : 0;
      const hasHashExpectation = Boolean(miss.sha256 || miss.fingerprint);

      const candidates = [];
      for (const rec of poolMap.values()) {
        const sameName = nameMatches.has(rec.full);
        const sizeMatch = miss.expectedBytes > 0 && rec.bytes === miss.expectedBytes;
        const sizeDiffers = miss.expectedBytes > 0 && rec.bytes !== miss.expectedBytes;

        let candFp = { sha256: null, fingerprint: null };
        if (hasHashExpectation || sizeMatch || sameName) {
          candFp = yield* getFp(rec.full);
        }

        const hashMatch = Boolean(
          (miss.sha256 && candFp.sha256 && miss.sha256 === candFp.sha256) ||
          (miss.fingerprint && candFp.fingerprint && miss.fingerprint === candFp.fingerprint)
        );
        const hashConflict = Boolean(
          (miss.sha256 && candFp.sha256 && miss.sha256 !== candFp.sha256) ||
          (miss.fingerprint && candFp.fingerprint && miss.fingerprint !== candFp.fingerprint)
        );

        let matchReason = null;
        let confidence = 'low';
        let score = 0;
        let ambiguous = false;
        let autoSelect = false;
        let warning = null;

        if (hashMatch) {
          matchReason = 'exact_hash';
          confidence = 'high';
          score = sameName ? 100 : 96;
          ambiguous = false;
          autoSelect = true;
        } else if (sameName && sizeMatch && !hashConflict) {
          // If another file with same name and size also exists, treat as safe only if they appear identical or single
          matchReason = 'name_and_size';
          confidence = sameNameCount > 1 ? 'medium' : 'high';
          score = sameNameCount > 1 ? 82 : 90;
          ambiguous = sameNameCount > 1;
          autoSelect = sameNameCount === 1;
          if (ambiguous) warning = `Existem ${sameNameCount} arquivos com este nome na pasta.`;
        } else if (sizeMatch && !hashConflict && !hasHashExpectation) {
          matchReason = 'size_match';
          confidence = sameSizeCount === 1 ? 'medium' : 'low';
          score = sameSizeCount === 1 ? 72 : 45;
          ambiguous = sameSizeCount > 1;
          autoSelect = sameSizeCount === 1;
          if (ambiguous) warning = `Existem ${sameSizeCount} arquivos diferentes com o mesmo tamanho (${rec.bytes} bytes).`;
        } else if (sameName) {
          matchReason = 'name_only_ambiguous';
          confidence = 'low';
          score = 35;
          ambiguous = true;
          autoSelect = false;
          if (hashConflict) {
            warning = 'Mesmo nome, mas a assinatura SHA-256 do conteúdo é diferente do original.';
          } else if (sizeDiffers) {
            warning = `Mesmo nome, mas o tamanho difere do esperado (${rec.bytes} vs ${miss.expectedBytes} bytes).`;
          } else {
            warning = sameNameCount > 1
              ? `Múltiplos arquivos (${sameNameCount}) possuem este nome; confirme manualmente.`
              : 'Correspondência apenas por nome (sem tamanho/hash esperados para validar); confirme manualmente.';
          }
        }

        if (!matchReason) continue;

        candidates.push({
          fileName: rec.name,
          path: rec.full,
          bytes: rec.bytes,
          sha256: candFp.sha256,
          fingerprint: candFp.fingerprint,
          matchReason,
          confidence,
          score,
          ambiguous,
          autoSelect,
          warning
        });
      }

      candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      const best = candidates[0] || null;

      items.push({
        ...miss,
        candidates,
        bestCandidate: best,
        autoMatchedPath: best && best.autoSelect ? best.path : null,
        hasAmbiguousOnly: Boolean(best && !best.autoSelect && candidates.some(c => c.ambiguous))
      });
    }

    return {
      ok: true,
      projectId,
      searchDirectory: dir,
      scannedFilesCount: scannedFiles.length,
      items
    };
  }

  /**
   * Relinks missing project media from explicit mappings, a single newPath, or a searchDirectory.
   * Preserves all timeline clip cuts (inPoint, outPoint), keyframes, audio, and graphics.
   */
  relinkProjectMedia(storage, projectId, options = {}) {
    return runIoSync(this.relinkSteps(storage, projectId, options));
  }

  /** Igual a relinkProjectMedia, sem parar o servidor durante a cópia (um vídeo grande vindo de um HD externo). */
  relinkProjectMediaAsync(storage, projectId, options = {}) {
    return runIoAsync(this.relinkSteps(storage, projectId, options));
  }

  /** Passos de E/S (src/core/lib/io-steps.js): a cópia para o projeto é pedida com yield. */
  *relinkSteps(storage, projectId, {
    assetId,
    mediaName,
    newPath,
    searchDirectory,
    mappings,
    allowAmbiguous = false,
    copyToProject = true
  } = {}) {
    const project = storage.getProject(projectId);
    if (!project) {
      const err = new Error(`Projeto não encontrado: ${projectId}`);
      err.code = 'PROJECT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const paths = storage.projectPaths(projectId);
    const tlFile = path.join(paths.timeline, 'timeline.json');
    const tlRes = safeReadJson(tlFile);
    const timeline = tlRes.valid && tlRes.data ? tlRes.data : null;

    const idxFile = path.join(paths.analysis, 'media-index.json');
    const idxRes = safeReadJson(idxFile);
    const mediaIndex = idxRes.valid && idxRes.data && typeof idxRes.data === 'object' ? idxRes.data : {};
    let indexModified = false;

    const targetRef = mediaName || assetId || null;
    const relinked = [];
    const skippedAmbiguous = [];

    let snapshotTaken = false;
    const ensurePreRelinkSnapshot = () => {
      if (snapshotTaken) return;
      snapshotTaken = true;
      try {
        const { backupRecoveryService } = require('./backup-recovery-service');
        backupRecoveryService.createSnapshot(projectId, {
          label: 'Backup automático antes de reconectar mídias',
          kind: 'pre-relink',
          createdBy: 'media-relink'
        });
      } catch {}
    };

    const copyAndUpdateRefs = function* (oldMediaName, foundFilePath, explicitAssetId = null) {
      const resolvedSrc = path.resolve(foundFilePath);
      if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
        throw new Error(`Arquivo de mídia não encontrado para relink: ${foundFilePath}`);
      }
      ensurePreRelinkSnapshot();

      const targetName = oldMediaName
        ? path.basename(oldMediaName)
        : path.basename(resolvedSrc);
      const destPath = path.join(paths.raw, targetName);
      if (copyToProject !== false && resolvedSrc.toLowerCase() !== path.resolve(destPath).toLowerCase()) {
        // copia ao lado e renomeia: no modo assíncrono a cópia leva segundos, e ninguém pode ler um arquivo pela metade
        const partial = `${destPath}.${process.pid}.${Date.now()}.relink`;
        try {
          yield ['copy', resolvedSrc, partial];
          fs.renameSync(partial, destPath);
        } catch (err) {
          try { fs.rmSync(partial, { force: true }); } catch {}
          throw err;
        }
      }

      const activePath = copyToProject !== false && fs.existsSync(destPath) ? destPath : resolvedSrc;
      const st = fs.statSync(activePath);
      let fp = { sha256: null, fingerprint: null };
      try { fp = yield* quickFingerprintSteps(activePath); } catch {}

      const prevMeta = mediaIndex[targetName] || (oldMediaName ? mediaIndex[oldMediaName] : null) || {};
      mediaIndex[targetName] = {
        ...prevMeta,
        name: targetName,
        displayName: prevMeta.displayName || path.basename(resolvedSrc),
        bytes: st.size,
        mtimeMs: st.mtimeMs,
        sha256: fp.sha256,
        fingerprint: fp.fingerprint,
        missing: false,
        originalPath: resolvedSrc,
        relinkedAt: new Date().toISOString()
      };
      indexModified = true;

      let updatedClips = 0;
      if (timeline && Array.isArray(timeline.clips)) {
        for (const clip of timeline.clips) {
          if (!clip) continue;
          const refClipId = explicitAssetId || assetId;
          const matchesTarget =
            (oldMediaName && clip.mediaName === oldMediaName) ||
            (oldMediaName && path.basename(String(clip.mediaName || '')) === path.basename(oldMediaName)) ||
            (refClipId && clip.id === refClipId);
          if (matchesTarget) {
            clip.mediaName = targetName;
            delete clip.missingMedia;
            delete clip.missing;
            clip.relinkedFrom = resolvedSrc;
            clip.originalPath = resolvedSrc;
            updatedClips++;
          }
        }
      }

      relinked.push({
        mediaName: oldMediaName || targetName,
        newName: targetName,
        newPath: activePath,
        sourcePath: resolvedSrc,
        bytes: st.size,
        sha256: fp.sha256,
        updatedClips
      });
    };

    if (Array.isArray(mappings) && mappings.length > 0) {
      for (const m of mappings) {
        if (!m || !m.newPath) continue;
        yield* copyAndUpdateRefs(m.mediaName || m.assetId || null, m.newPath, m.assetId || null);
      }
    } else if (newPath) {
      let targetMediaName = mediaName || null;
      if (!targetMediaName && assetId && timeline && Array.isArray(timeline.clips)) {
        const matchClip = timeline.clips.find(c => c.id === assetId || c.mediaName === assetId);
        if (matchClip?.mediaName) targetMediaName = matchClip.mediaName;
      }
      if (!targetMediaName && assetId) {
        targetMediaName = assetId;
      }
      yield* copyAndUpdateRefs(targetMediaName, newPath, assetId || null);
    } else if (searchDirectory) {
      const scan = yield* this.scanRelinkSteps(storage, projectId, { searchDirectory });
      const targets = targetRef
        ? scan.items.filter(m => m.mediaName === targetRef || (m.clips || []).some(c => c.clipId === targetRef))
        : scan.items;

      for (const miss of targets) {
        const cand = miss.bestCandidate;
        if (!cand) continue;
        if (!cand.autoSelect && !allowAmbiguous) {
          skippedAmbiguous.push({
            mediaName: miss.mediaName,
            candidatePath: cand.path,
            matchReason: cand.matchReason,
            warning: cand.warning || 'Correspondência ambígua requer confirmação manual.'
          });
          continue;
        }
        yield* copyAndUpdateRefs(miss.mediaName, cand.path);
      }
    } else {
      throw new Error('Informe "mappings", "newPath" ou "searchDirectory" para relinkar a mídia.');
    }

    if (indexModified) {
      writeJsonAtomic(idxFile, mediaIndex);
    }

    if (timeline && relinked.length > 0) {
      timeline.updatedAt = new Date().toISOString();
      timeline.revisionNumber = (Number(timeline.revisionNumber) || 1) + 1;
      timeline.revision = `revision-${timeline.revisionNumber}`;
      timeline.lastSummary = `Reconexão de ${relinked.length} mídia(s)`;
      writeJsonAtomic(tlFile, timeline);
      try {
        writeJsonAtomic(path.join(paths.revisions, `${timeline.revision}.json`), {
          revision: timeline.revision,
          revisionNumber: timeline.revisionNumber,
          projectId,
          savedAt: timeline.updatedAt,
          updatedBy: 'media-relink',
          summary: timeline.lastSummary,
          duration: timeline.duration || 0,
          clipCount: Array.isArray(timeline.clips) ? timeline.clips.length : 0,
          timeline
        });
      } catch {}
    }

    const remainingMissing = this.augmentProjectMediasWithMissing(storage, projectId, [], timeline)
      .filter(m => m.missingMedia);

    try {
      const state = storage.getState();
      const proj = state.projects.find(p => p.id === projectId);
      if (proj) {
        proj.missingMedia = remainingMissing.length > 0;
        proj.missingMediaFiles = remainingMissing.map(m => ({
          mediaName: m.name,
          originalPath: m.originalPath
        }));
        proj.updatedAt = new Date().toISOString();
        storage.saveStateSync();
      }
    } catch {}

    return {
      ok: true,
      projectId,
      relinked,
      skippedAmbiguous,
      remainingMissing,
      missingMedia: remainingMissing.length > 0
    };
  }
}

const migrationService = new MigrationService();

module.exports = {
  migrationService,
  MigrationService,
  inspectProjectMediaIntegrity,
  getDirByteSize,
  computeQuickFingerprintSync
};
