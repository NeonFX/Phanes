'use strict';

const fs = require('node:fs');
const path = require('node:path');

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
  fs.renameSync(tmp, filePath);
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

    const tl = timeline || safeReadJson(path.join(paths.timeline, 'timeline.json')).data;
    if (tl && Array.isArray(tl.clips)) {
      for (const clip of tl.clips) {
        if (!clip || !clip.mediaName) continue;
        const clean = path.basename(String(clip.mediaName));
        if (presentNames.has(clean)) continue;
        const existsRaw = fs.existsSync(path.join(paths.raw, clean));
        const existsLeg = fs.existsSync(path.join(paths.legacyMedia, clean));
        if (!existsRaw && !existsLeg) {
          if (!missingMap.has(clean)) {
            missingMap.set(clean, {
              name: clean,
              displayName: clean.replace(/^(m|seg)-[a-f0-9]{12}_/i, '').replace(/^[a-f0-9-]{6,18}_/i, ''),
              kind: clip.mediaKind || (clip.type === 'audio' ? 'audio' : 'video'),
              missingMedia: true,
              missing: true,
              originalPath: clip.originalPath || clip.externalPath || path.join(paths.raw, clean),
              path: null,
              clipIds: [clip.id]
            });
          } else {
            missingMap.get(clean).clipIds.push(clip.id);
          }
        }
      }
    }

    const idxRes = safeReadJson(path.join(paths.analysis, 'media-index.json'));
    if (idxRes.valid && idxRes.data && typeof idxRes.data === 'object') {
      for (const [name, meta] of Object.entries(idxRes.data)) {
        const clean = path.basename(String(name));
        if (presentNames.has(clean)) continue;
        if (!fs.existsSync(path.join(paths.raw, clean)) && !fs.existsSync(path.join(paths.legacyMedia, clean))) {
          if (!missingMap.has(clean)) {
            missingMap.set(clean, {
              name: clean,
              displayName: meta?.displayName || clean,
              kind: meta?.kind || 'video',
              duration: meta?.duration || 0,
              missingMedia: true,
              missing: true,
              originalPath: meta?.originalPath || meta?.externalPath || path.join(paths.raw, clean),
              path: null,
              clipIds: []
            });
          }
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
   * Relinks missing project media from a specific file path or by scanning a searchDirectory.
   */
  relinkProjectMedia(storage, projectId, { assetId, mediaName, newPath, searchDirectory } = {}) {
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

    const targetRef = mediaName || assetId || null;
    const relinked = [];

    const copyAndUpdateRefs = (oldMediaName, foundFilePath) => {
      const resolvedSrc = path.resolve(foundFilePath);
      if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
        throw new Error(`Arquivo de mídia não encontrado para relink: ${foundFilePath}`);
      }
      const targetName = oldMediaName
        ? path.basename(oldMediaName)
        : path.basename(resolvedSrc);
      const destPath = path.join(paths.raw, targetName);
      if (resolvedSrc.toLowerCase() !== path.resolve(destPath).toLowerCase()) {
        fs.copyFileSync(resolvedSrc, destPath);
      }

      let updatedClips = 0;
      if (timeline && Array.isArray(timeline.clips)) {
        for (const clip of timeline.clips) {
          if (!clip) continue;
          const matchesTarget =
            (oldMediaName && clip.mediaName === oldMediaName) ||
            (assetId && clip.id === assetId);
          if (matchesTarget) {
            clip.mediaName = targetName;
            delete clip.missingMedia;
            delete clip.missing;
            clip.relinkedFrom = resolvedSrc;
            updatedClips++;
          }
        }
      }

      relinked.push({
        mediaName: oldMediaName || targetName,
        newName: targetName,
        newPath: destPath,
        sourcePath: resolvedSrc,
        updatedClips
      });
    };

    if (newPath) {
      let targetMediaName = mediaName || null;
      if (!targetMediaName && assetId && timeline && Array.isArray(timeline.clips)) {
        const matchClip = timeline.clips.find(c => c.id === assetId || c.mediaName === assetId);
        if (matchClip?.mediaName) targetMediaName = matchClip.mediaName;
      }
      if (!targetMediaName && assetId) {
        targetMediaName = assetId;
      }
      copyAndUpdateRefs(targetMediaName, newPath);
    } else if (searchDirectory) {
      const dir = path.resolve(searchDirectory);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error(`Diretório de busca inválido: ${searchDirectory}`);
      }
      const missingList = this.augmentProjectMediasWithMissing(storage, projectId, [], timeline)
        .filter(m => m.missingMedia);
      const targets = targetRef
        ? missingList.filter(m => m.name === targetRef || (m.clipIds || []).includes(targetRef))
        : missingList;

      const foundFiles = [];
      const walk = (cur, depth = 0) => {
        if (depth > 4) return;
        let entries = [];
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(cur, e.name);
          if (e.isFile()) foundFiles.push({ name: e.name, lower: e.name.toLowerCase(), full });
          else if (e.isDirectory()) walk(full, depth + 1);
        }
      };
      walk(dir);

      for (const miss of targets) {
        const exactLower = path.basename(miss.name).toLowerCase();
        const displayLower = path.basename(miss.displayName || miss.name).toLowerCase();
        const hit =
          foundFiles.find(f => f.lower === exactLower) ||
          foundFiles.find(f => f.lower === displayLower);
        if (hit) {
          copyAndUpdateRefs(miss.name, hit.full);
        }
      }
    } else {
      throw new Error('Informe "newPath" ou "searchDirectory" para relinkar a mídia.');
    }

    if (timeline && relinked.length > 0) {
      timeline.updatedAt = new Date().toISOString();
      writeJsonAtomic(tlFile, timeline);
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
      remainingMissing,
      missingMedia: remainingMissing.length > 0
    };
  }
}

const migrationService = new MigrationService();

module.exports = {
  migrationService,
  MigrationService,
  inspectProjectMediaIntegrity
};
