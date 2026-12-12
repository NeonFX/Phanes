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

  // Prévia ao vivo de uma composição: devolve o endereço isolado que o painel põe num <iframe> (só da tela; o
  // agente vê a composição por look/render).
  if (pathname === '/api/creative-live' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const { creativeEngine } = require('../../core/creative/creative-engine');
    const { creativeLivePreview } = require('../../core/creative/creative-live-preview');
    const pid = safeId(body.projectId), id = safeId(body.compositionId);
    if (!pid || !id) return sendError(res, 400, 'Informe o projeto e a composição.');
    if (body.close) { creativeLivePreview.close(pid, id, typeof body.token === 'string' ? body.token : undefined); return sendJson(res, 200, { ok: true }); }
    try { return sendJson(res, 200, await creativeLivePreview.open(creativeEngine, pid, id, { parameters: body.parameters, html: body.html })); }
    catch (err) { return sendError(res, err.status || 400, err.message, { code: err.code }); }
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
    let result;
    try { result = await executeMcpTool(name, body, { clientName: 'desktop-user', transport: 'web', scopes: ['read', 'edit', 'render'] }); }
    catch (err) {
      // falha do render de composição: a mensagem diz o que corrigir (erro do script, onde o quadro mudou) e passa
      // do limite do tratamento geral, que a trocaria por "Erro interno no servidor"
      if (err?.code === 'COMPOSITION_RENDER_FAILED') return sendError(res, 422, String(err.message || '').slice(0, 900), { code: err.code });
      throw err;
    }
    return sendJson(res, 200, result);
  }

  return NEXT;
}

module.exports = { handle };
