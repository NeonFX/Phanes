'use strict';
// MCP e desktop: integração e autoteste do MCP, jobs ativos, eventos do projeto, abrir/copiar/escolher arquivos e
// encerrar o app.
const fs = require('node:fs');
const path = require('node:path');
const { storage } = require('../../core');
const { STORAGE_ROOT } = require('../../core/lib/storage-paths');
const { safeId } = require('../../core/lib/ids');
const { getDesktopSettings, validateDirectory, checkDirectoryWritable } = require('../../core/lib/desktop-settings');
const { httpTransports } = require('../../mcp/http');
const { listActiveMcpSessions } = require('../../mcp/security');
const { PUBLIC_TOOL_DEFINITIONS: TOOL_DEFINITIONS } = require('../../mcp/surface');
const { RESOURCE_TEMPLATES, listConcreteResources } = require('../../mcp/resources');
const { PROMPT_DEFINITIONS } = require('../../mcp/prompts');
const { HOST, ROOT, PKG_VERSION } = require('../config');
const { sendJson, sendError, readJsonBody, NEXT } = require('../respond');
const { getActiveDesktopJobs, serveProjectEvents, cancelActiveDesktopJob } = require('../jobs');
const {
  resolveSafeOpenTarget,
  resolveDesktopMediaFile,
  openFileInDefaultApp,
  copyDesktopFile,
  openPathInExplorer,
  pickPathNativeDialog
} = require('../desktop-shell');
const { buildMcpIntegrationInfo, performMcpSelfTest, installMcpClient, uninstallMcpClient } = require('../mcp-info');

async function handle({ req, res, pathname, options, serverInstance, resolveReqPort }) {
  if (pathname === '/api/mcp/integration-info' && req.method === 'GET') {
    return sendJson(res, 200, buildMcpIntegrationInfo(resolveReqPort(req)));
  }

  if (pathname === '/api/mcp/install-client' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = installMcpClient(body.clientId || body.client, resolveReqPort(req));
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/mcp/uninstall-client' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, uninstallMcpClient(body.clientId || body.client, resolveReqPort(req)));
  }

  if (pathname === '/api/mcp/test-connection' && req.method === 'POST') {
    return sendJson(res, 200, await performMcpSelfTest(resolveReqPort(req)));
  }

  if (pathname === '/api/desktop/active-jobs' && req.method === 'GET') {
    const jobs = getActiveDesktopJobs();
    return sendJson(res, 200, {
      ok: true,
      hasActiveJobs: jobs.length > 0,
      activeCount: jobs.length,
      jobs
    });
  }
  const activeJobCancel = /^\/api\/desktop\/active-jobs\/([\w-]+)\/cancel$/.exec(pathname);
  if (activeJobCancel && req.method === 'POST') {
    const result = cancelActiveDesktopJob(activeJobCancel[1]);
    return sendJson(res, result.ok ? 200 : 409, result.ok ? result : { ...result, error: result.code === 'JOB_NOT_ACTIVE' ? 'O job já terminou' : 'Este tipo de tarefa não pode ser cancelado aqui' });
  }

  const projectEvents = /^\/api\/projects\/([\w-]+)\/events$/.exec(pathname);
  if (projectEvents && req.method === 'GET') return serveProjectEvents(req, res, projectEvents[1]);

  if (pathname === '/api/desktop/open-path' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { resolved, reveal } = resolveSafeOpenTarget(body);
    openPathInExplorer(resolved, reveal);
    return sendJson(res, 200, { ok: true, openedPath: resolved, reveal });
  }

  if (pathname === '/api/desktop/open-file' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const resolved = resolveDesktopMediaFile(body);
    openFileInDefaultApp(resolved);
    return sendJson(res, 200, { ok: true, openedPath: resolved });
  }

  if (pathname === '/api/desktop/copy-file' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = await copyDesktopFile(body);
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/desktop/validate-dir' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const rawDir = String(body.path || body.dirPath || '').trim();
    if (!rawDir || !path.isAbsolute(rawDir) || /^\\\\[^?]/.test(rawDir)) {
      return sendError(res, 400, 'Caminho de pasta inválido: informe um caminho absoluto.', {
        code: 'INVALID_DIRECTORY_PATH'
      });
    }
    const createIfMissing = body.createIfMissing !== undefined ? Boolean(body.createIfMissing) : false;
    const result = validateDirectory(rawDir, { createIfMissing });
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/desktop/check-export-target' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const settings = getDesktopSettings();
    let pid = null;
    if (body.projectId) {
      pid = safeId(body.projectId);
      if (!pid) {
        return sendError(res, 400, 'projectId inválido.', { code: 'INVALID_PROJECT' });
      }
    }
    const rawOutDir = typeof body.outputDir === 'string' ? body.outputDir.trim() : '';
    if (rawOutDir && (!path.isAbsolute(rawOutDir) || /[\0\r\n]/.test(rawOutDir) || /^\\\\[^?]/.test(rawOutDir))) {
      return sendError(res, 400, 'Pasta de saída inválida: informe um caminho absoluto.', {
        code: 'INVALID_OUTPUT_DIR'
      });
    }
    const fallbackDir = settings.exportsDir || (pid ? storage.projectPaths(pid).exports : path.join(STORAGE_ROOT, 'exports'));
    const resolvedDir = path.resolve(rawOutDir || fallbackDir);
    const projectObj = pid ? storage.getProject(pid) : null;
    const fileName = require('../../core/export/export-formats').exportFileName(body.fileName || body.outputFileName, projectObj?.title || pid || 'video-exportado', body.format);
    const fullPath = path.join(resolvedDir, fileName);
    const writeCheck = checkDirectoryWritable(resolvedDir);
    const exists = fs.existsSync(fullPath);
    return sendJson(res, 200, {
      ok: true,
      fullPath,
      outputDir: resolvedDir,
      fileName,
      exists,
      writable: writeCheck.writable,
      ...(writeCheck.error ? { error: writeCheck.error } : {})
    });
  }

  if (pathname === '/api/desktop/pick-path' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const picked = await pickPathNativeDialog(body);
    if (!picked || picked.cancelled || !picked.path) {
      return sendJson(res, 200, { ok: true, cancelled: true, path: null });
    }
    return sendJson(res, 200, { ok: true, cancelled: false, path: picked.path });
  }

  if (pathname === '/api/desktop/shutdown' && req.method === 'POST') {
    sendJson(res, 200, { ok: true, shuttingDown: true });
    setTimeout(() => {
      try { require('../../core/voice/voice-service').voiceService.shutdown(); } catch {}
      try { storage.flushOnShutdown(); } catch {}
      for (const entry of httpTransports.values()) {
        try { entry.transport.close(); } catch {}
      }
      if (typeof options.onShutdown === 'function') {
        options.onShutdown();
        return;
      }
      try {
        serverInstance.close(() => {
          if (!options.disableProcessExit) process.exit(0);
        });
      } catch {}
      if (!options.disableProcessExit) {
        setTimeout(() => process.exit(0), 600).unref();
      }
    }, 40);
    return;
  }

  if (pathname === '/api/mcp/monitor' && req.method === 'GET') {
    const portNow = resolveReqPort(req);
    const state = storage.getState();
    return sendJson(res, 200, {
      serverName: 'phanes',
      version: PKG_VERSION,
      transports: {
        stdio: { command: 'node', args: [path.join(ROOT, 'src', 'mcp', 'stdio.js')] },
        streamableHttp: { url: `http://${HOST}:${portNow}/mcp` }
      },
      activeSessions: listActiveMcpSessions(),
      tools: TOOL_DEFINITIONS.map(t => ({ name: t.name, description: t.description })),
      resources: listConcreteResources(),
      resourceTemplates: RESOURCE_TEMPLATES,
      prompts: PROMPT_DEFINITIONS,
      activeProjectId: state.activeProjectId,
      editorContexts: state.editorContexts,
      auditLog: state.auditLog.slice(0, 60),
      pendingApprovals: state.pendingApprovals
    });
  }

  return NEXT;
}

module.exports = { handle };
