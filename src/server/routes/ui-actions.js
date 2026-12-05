'use strict';
// Ações da interface que não têm casa própria: conta Phanes, Screen Studio e as operações criativas pela tela
// (mesma autorização e validação das ferramentas MCP).
const { safeId } = require('../../core/lib/ids');
const { executeMcpTool } = require('../../mcp/tools');
const { sendJson, sendError, readJsonBody, NEXT } = require('../respond');

async function handle({ req, res, pathname }) {
  if (pathname === '/api/desktop/account' && req.method === 'POST') {
    res.setHeader('Cache-Control', 'no-store');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        req.headers.origin !== 'http://' + req.headers.host ||
        req.headers['x-phanes-account'] !== '1' ||
        String(req.headers['content-type']).split(';')[0] !== 'application/json') {
      return sendError(res, 403, 'Abra a conta na interface local do Phanes.');
    }
    const body = await readJsonBody(req, 2048);
    const result = await require('../../core/phanes-account').accountAction(body?.action, body?.deviceName);
    return sendJson(res, 200, result);
  }

  // The capture process lives in Tauri. This route only consumes its
  // completed, project-bound manifest from the app data directory.
  if (pathname === '/api/screen-studio' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const pid = safeId(body.projectId);
    if (!pid) return sendError(res, 400, 'Projeto inválido');
    const screen = require('../../core/media/screen-studio');
    if (body.action === 'pending') return sendJson(res, 200, { pending: screen.pending(pid) });
    if (body.action === 'import') {
      const result = await require('../../core/agent/agent-context').run({ clientName: 'desktop-user', transport: 'web' }, () => screen.importRecording(pid, body));
      return sendJson(res, 200, result);
    }
    return sendError(res, 404, 'Ação do Screen Studio inválida');
  }

  // Manual controls and MCP share the same authorization, validation and
  // canonical operations. No arbitrary backend command/tool dispatch.
  if (pathname.startsWith('/api/creative/') && req.method === 'POST') {
    const name = pathname.slice('/api/creative/'.length);
    const allowed = new Set([
      ...require('../../mcp/schemas/creative').CREATIVE_TOOL_DEFINITIONS,
      ...require('../../mcp/schemas/visual').VISUAL_TOOL_DEFINITIONS,
      ...require('../../mcp/schemas/depth').DEPTH_TOOL_DEFINITIONS,
      ...require('../../mcp/schemas/workflow').WORKFLOW_TOOL_DEFINITIONS,
      ...require('../../mcp/schemas/direction').DIRECTION_TOOL_DEFINITIONS,
      ...require('../../mcp/schemas/autonomy').AUTONOMY_TOOL_DEFINITIONS
    ].map(t => t.name));
    allowed.add('speech_edit');
    allowed.add('audio_balance');
    allowed.add('creative_plan_apply'); // aplicar pela tela o plano que o agente montou
    if (!allowed.has(name)) return sendError(res, 404, 'Operação criativa desconhecida');
    const body = await readJsonBody(req);
    const result = await executeMcpTool(name, body, { clientName: 'desktop-user', transport: 'web', scopes: ['read', 'edit', 'render'] });
    return sendJson(res, 200, result);
  }

  return NEXT;
}

module.exports = { handle };
