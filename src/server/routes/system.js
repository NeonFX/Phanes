'use strict';
// Saúde e sistema: status, capacidades, dependências, armazenamento, recuperação, pacotes, configurações, Whisper e
// add-ons.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { storage, backupRecoveryService, projectPackageService } = require('../../core');
const { STORAGE_ROOT, isDesktopMode } = require('../../core/lib/storage-paths');
const { uid, cleanFileName } = require('../../core/lib/ids');
const { getAppDataDir, getDesktopSettings, saveDesktopSettings } = require('../../core/lib/desktop-settings');
const { dependencyManager } = require('../../core/dependency-manager');
const { whisperModelManager } = require('../../core/speech/whisper-model-manager');
const { resolveMcpLauncherBinary, getInstallDir, getRuntimeDir } = require('../../integrations/tool-locator');
const { getStudioCapabilities } = require('../../mcp/capabilities');
const { listActiveMcpSessions } = require('../../mcp/security');
const { PUBLIC_TOOL_DEFINITIONS: TOOL_DEFINITIONS } = require('../../mcp/surface');
const { RESOURCE_TEMPLATES } = require('../../mcp/resources');
const { PROMPT_DEFINITIONS } = require('../../mcp/prompts');
const { HOST, PKG_VERSION, MAX_UPLOAD_BYTES, INCOMING_PACKAGES_DIR } = require('../config');
const { editorProjectSummary } = require('../project-summary');
const { sendJson, sendError, readJsonBody, NEXT } = require('../respond');
const { getActiveDesktopJobs } = require('../jobs');

async function handle({ req, res, url, pathname, resolveReqPort }) {
  // Status, Capacidades, Sistema Desktop e Monitor MCP
  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { status: 'ready', mcp: { enabled: true }, storage: STORAGE_ROOT, pid: process.pid, version: PKG_VERSION });
  }
  // Configurações › Sobre: versão, build, componentes e avisos de licença
  if (pathname === '/api/system/about' && req.method === 'GET') {
    return sendJson(res, 200, require('../about').aboutInfo());
  }
  if (pathname === '/api/system/about/notice' && req.method === 'GET') {
    const notice = require('../about').noticeText(String(url.searchParams.get('id') || ''));
    return notice ? sendJson(res, 200, notice) : sendError(res, 404, 'Aviso de licença não encontrado nesta instalação.');
  }
  if (pathname === '/api/status' && req.method === 'GET') {
    await require('../../integrations/tool-locator').getToolCapabilitiesAsync();
    const portNow = resolveReqPort(req);
    const caps = getStudioCapabilities();
    const state = storage.getState();
    const settings = getDesktopSettings();
    const launcher = resolveMcpLauncherBinary();
    const depSummary = await dependencyManager.verifyAll({ quick: true });
    return sendJson(res, 200, {
      node: caps.node || process.version,
      ffmpeg: caps.mediaEngine.ffmpeg.available,
      ffmpegVersion: caps.mediaEngine.ffmpeg.version,
      ffmpegPath: caps.mediaEngine.ffmpeg.path,
      ffmpegFilters: caps.mediaEngine.ffmpeg.filters,
      ffmpegEncoders: caps.mediaEngine.ffmpeg.encoders,
      preferredVideoEncoder: caps.mediaEngine.ffmpeg.preferredVideoEncoder,
      ffprobe: caps.mediaEngine.ffprobe.available,
      hyperframes: caps.motionCapabilities.hyperframesAvailable,
      fasterWhisper: caps.analysisCapabilities.fasterWhisperLocal,
      blender: caps.motionCapabilities.blenderAvailable,
      mcp: {
        enabled: true,
        httpEndpoint: `http://${HOST}:${portNow}/mcp`,
        stdioCommand: 'node src/mcp/stdio.js',
        stdioLauncher: launcher.path || null,
        toolCount: TOOL_DEFINITIONS.length,
        resourceTemplateCount: RESOURCE_TEMPLATES.length,
        promptCount: PROMPT_DEFINITIONS.length,
        activeSessions: listActiveMcpSessions()
      },
      desktop: {
        isDesktop: isDesktopMode(),
        version: PKG_VERSION,
        pid: process.pid,
        port: portNow,
        appDataDir: getAppDataDir(),
        installDir: getInstallDir(),
        runtimeDir: getRuntimeDir(),
        exportsDir: settings.exportsDir,
        onboardingCompleted: Boolean(settings.onboardingCompleted),
        whisperDefaultModel: settings.whisperDefaultModel || 'small'
      },
      dependencySummary: depSummary.summary,
      activeWorkspaceId: state.activeWorkspaceId,
      activeProjectId: state.activeProjectId,
      storage: STORAGE_ROOT
    });
  }

  if (pathname === '/api/capabilities' && req.method === 'GET') {
    await require('../../integrations/tool-locator').getToolCapabilitiesAsync(url.searchParams.get('refresh') === '1');
    return sendJson(res, 200, getStudioCapabilities());
  }

  // Sistema, Dependências, Armazenamento, Whisper e Desktop Shell
  if (pathname === '/api/system/dependencies' && req.method === 'GET') {
    const quick = url.searchParams.get('full') !== '1';
    return sendJson(res, 200, await dependencyManager.verifyAll({ quick }));
  }

  if (pathname === '/api/system/dependencies/verify' && req.method === 'POST') {
    const body = await readJsonBody(req);
    if (body.componentId) {
      return sendJson(res, 200, await dependencyManager.verifyComponent(body.componentId));
    }
    return sendJson(res, 200, await dependencyManager.verifyAll({ quick: Boolean(body.quick) }));
  }

  if (pathname === '/api/system/dependencies/diagnose' && req.method === 'POST') {
    return sendJson(res, 200, await dependencyManager.runFullDiagnostics());
  }

  if (pathname === '/api/system/dependencies/repair' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await dependencyManager.repairComponent(body.componentId || body.id));
  }

  if (pathname === '/api/system/storage' && req.method === 'GET') {
    return sendJson(res, 200, await dependencyManager.getStorageUsage());
  }

  if (pathname === '/api/system/storage/cleanup-preview' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const activeProjectIds = getActiveDesktopJobs().map(j => j.projectId).filter(Boolean);
    return sendJson(res, 200, await dependencyManager.previewStorageCleanup({
      categories: body.categories,
      projectIds: body.projectIds,
      confirmExports: Boolean(body.confirmExports),
      confirmBackups: Boolean(body.confirmBackups),
      activeProjectIds
    }));
  }

  if (pathname === '/api/system/storage/cleanup' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const activeProjectIds = getActiveDesktopJobs().map(j => j.projectId).filter(Boolean);
    return sendJson(res, 200, await dependencyManager.executeStorageCleanup({
      categories: body.categories,
      projectIds: body.projectIds,
      confirmExports: Boolean(body.confirmExports),
      confirmBackups: Boolean(body.confirmBackups),
      activeProjectIds
    }));
  }

  if (pathname === '/api/system/cache/clear' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const activeProjectIds = getActiveDesktopJobs().map(j => j.projectId).filter(Boolean);
    return sendJson(res, 200, await dependencyManager.clearCache({
      ...(body || {}),
      activeProjectIds
    }));
  }

  if (pathname === '/api/system/recovery' && req.method === 'GET') {
    return sendJson(res, 200, backupRecoveryService.getSystemRecoveryReport());
  }

  if (pathname === '/api/system/recovery/dismiss' && req.method === 'POST') {
    return sendJson(res, 200, backupRecoveryService.dismissSystemRecoveryReport());
  }

  if (pathname === '/api/system/recovery/deleted' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, backups: storage.listDeletedProjectBackups() });
  }

  const deletedRestoreMatch = /^\/api\/system\/recovery\/deleted\/([\w.-]+)\/restore$/.exec(pathname);
  if (deletedRestoreMatch && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 201, backupRecoveryService.restoreDeletedProjectBackup(deletedRestoreMatch[1], { title: body.title }));
  }

  if (pathname === '/api/packages/inspect' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pkgPath = body.packagePath || body.path;
    if (!pkgPath) return sendError(res, 400, 'Informe "packagePath" para inspecionar o pacote .zip.', { code: 'INVALID_PACKAGE' });
    return sendJson(res, 200, await projectPackageService.inspectProjectPackage(pkgPath));
  }

  if (pathname === '/api/packages/import' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pkgPath = body.packagePath || body.path;
    if (!pkgPath) return sendError(res, 400, 'Informe "packagePath" para importar o pacote .zip.', { code: 'INVALID_PACKAGE' });
    const result = await projectPackageService.importProjectPackageAsync(pkgPath, {
      conflictPolicy: body.conflictPolicy || 'new_project',
      confirmReplace: Boolean(body.confirmReplace),
      customTitle: body.customTitle || body.title,
      pinned: body.pinned,
      searchMediaDirectory: body.searchMediaDirectory,
      client: body.client || 'web-ui'
    });
    const importedSummary = result.project ? editorProjectSummary(result.project) : null;
    // pacote que chegou por arrastar-e-soltar fica numa pasta temporária: some depois de importado
    if (path.dirname(path.resolve(pkgPath)) === INCOMING_PACKAGES_DIR) fsp.rm(pkgPath, { force: true }).catch(() => {});
    return sendJson(res, 201, { ...result, summary: importedSummary });
  }

  // Pacote .zip solto na janela: o WebView não entrega o caminho do arquivo, então os bytes sobem para uma pasta temporária.
  if (pathname === '/api/packages/upload' && req.method === 'POST') {
    const original = cleanFileName(url.searchParams.get('name') || 'pacote.zip');
    if (!/\.zip$/i.test(original)) return sendError(res, 415, 'Solte um pacote .zip exportado pelo Phanes.', { code: 'INVALID_PACKAGE' });
    if ((+req.headers['content-length'] || 0) > MAX_UPLOAD_BYTES) return sendError(res, 413, 'Pacote excede o limite de 8 GB');
    await fsp.mkdir(INCOMING_PACKAGES_DIR, { recursive: true });
    for (const name of await fsp.readdir(INCOMING_PACKAGES_DIR).catch(() => [])) { // sobras de importações canceladas
      const full = path.join(INCOMING_PACKAGES_DIR, name);
      const st = await fsp.stat(full).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 24 * 3600 * 1000) await fsp.rm(full, { force: true }).catch(() => {});
    }
    const dest = path.join(INCOMING_PACKAGES_DIR, `${uid('pkg')}_${original}`);
    const limit = new Transform({
      transform(chunk, enc, cb) {
        this.total = (this.total || 0) + chunk.length;
        cb(this.total > MAX_UPLOAD_BYTES ? new Error('Pacote excede 8 GB') : null, chunk);
      }
    });
    try { await pipeline(req, limit, fs.createWriteStream(dest, { flags: 'wx' })); }
    catch (err) { await fsp.rm(dest, { force: true }); throw err; }
    return sendJson(res, 200, { ok: true, packagePath: dest, name: original });
  }

  if (pathname === '/api/system/settings' && req.method === 'GET') {
    const settings = getDesktopSettings();
    return sendJson(res, 200, { ok: true, ...settings, settings });
  }

  if (pathname === '/api/system/settings' && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'POST')) {
    const body = await readJsonBody(req);
    const patch = body.settings && typeof body.settings === 'object' ? body.settings : body;
    const saved = saveDesktopSettings(patch);
    return sendJson(res, 200, { ok: true, ...saved, settings: saved });
  }

  if (pathname === '/api/whisper/models' && req.method === 'GET') {
    const models = whisperModelManager.listModels();
    const gpu = require('../../core/speech/whisper-cuda').inspectWhisperGpu();
    return sendJson(res, 200, { ...models, gpu });
  }

  if (pathname === '/api/whisper/gpu' && req.method === 'GET') {
    return sendJson(res, 200, require('../../core/speech/whisper-cuda').inspectWhisperGpu());
  }
  if (pathname === '/api/whisper/gpu/mode' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, require('../../core/speech/whisper-cuda').setWhisperDevicePreference(body.device || body.mode));
  }
  if (pathname === '/api/whisper/gpu/install' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const resCuda = require('../../core/speech/whisper-cuda').installWhisperCuda({ confirm: body.confirm !== false });
    return sendJson(res, resCuda.started ? 202 : 200, resCuda);
  }
  if (pathname === '/api/whisper/gpu/cancel' && req.method === 'POST') {
    return sendJson(res, 200, require('../../core/speech/whisper-cuda').cancelWhisperCuda());
  }
  if (pathname === '/api/whisper/gpu' && req.method === 'DELETE') {
    return sendJson(res, 200, await require('../../core/speech/whisper-cuda').removeWhisperCuda({ confirm: true }));
  }

  // recursos opcionais (modelos grandes instalados e removidos pela pessoa)
  if (pathname === '/api/addons' && req.method === 'GET') {
    return sendJson(res, 200, require('../../core/addons').addonStatus());
  }
  const addonMatch = /^\/api\/addons\/([a-z]+)(?:\/(install|cancel))?$/.exec(pathname);
  if (addonMatch) {
    const addons = require('../../core/addons');
    const [, id, action] = addonMatch;
    if (action === 'install' && req.method === 'POST') { await readJsonBody(req); return sendJson(res, 202, addons.installAddon(id, { confirm: true })); }
    if (action === 'cancel' && req.method === 'POST') return sendJson(res, 200, { ok: true, addon: addons.cancelAddon(id) });
    if (!action && req.method === 'DELETE') return sendJson(res, 200, addons.removeAddon(id, { confirm: true }));
    if (!action && req.method === 'GET') return sendJson(res, 200, addons.addonStatus(id));
  }

  if (pathname === '/api/whisper/models/default' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const modelId = body.modelId || body.id || body.model;
    return sendJson(res, 200, whisperModelManager.setDefaultModel(modelId));
  }

  const whisperActionMatch = /^\/api\/whisper\/models\/([\w.-]+)\/(download|cancel)$/.exec(pathname);
  if (whisperActionMatch && req.method === 'POST') {
    const [, modelId, action] = whisperActionMatch;
    if (action === 'download') {
      const body = await readJsonBody(req);
      const result = whisperModelManager.startDownload(modelId, { force: Boolean(body.force) });
      return sendJson(res, result.started ? 202 : 200, { ok: true, ...result });
    }
    return sendJson(res, 200, { ok: true, model: whisperModelManager.cancelDownload(modelId) });
  }

  const whisperItemMatch = /^\/api\/whisper\/models\/([\w.-]+)$/.exec(pathname);
  if (whisperItemMatch && req.method === 'DELETE') {
    const includeHfCache = url.searchParams.get('includeHfCache') === '1';
    return sendJson(res, 200, await whisperModelManager.deleteModel(whisperItemMatch[1], { includeHfCache }));
  }

  return NEXT;
}

module.exports = { handle };
