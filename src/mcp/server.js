'use strict';

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema
} = require('@modelcontextprotocol/sdk/types.js');

const { executeMcpTool } = require('./tools');
const { RESOURCE_TEMPLATES, listConcreteResources, readResourceByUri } = require('./resources');
const { PROMPT_DEFINITIONS, getPromptByName } = require('./prompts');
const { touchMcpSession, noteClientInfo, DEFAULT_SCOPES } = require('./security');
const { SERVER_INSTRUCTIONS } = require('./guide');
const { PUBLIC_TOOL_DEFINITIONS, resolvePublicCall, toPublicText, runGuide } = require('./surface');

/** Executa uma chamada pública: traduz para a ferramenta interna (escopos, receitas e guarda continuam nela). */
async function executePublicTool(toolName, toolArgs, context) {
  const resolved = resolvePublicCall(toolName, toolArgs);
  if (resolved.special === 'guide') return runGuide(resolved.args);
  return executeMcpTool(resolved.tool, resolved.args, context);
}

/** Textos de prompt e recurso também citam só a forma pública das ferramentas. */
function publicMessages(prompt) {
  if (!prompt || !Array.isArray(prompt.messages)) return prompt;
  return {
    ...prompt,
    messages: prompt.messages.map(m => (m?.content?.type === 'text' ? { ...m, content: { ...m.content, text: toPublicText(m.content.text) } } : m))
  };
}

function createMcpServerInstance(sessionMeta = {}) {
  const server = new Server(
    {
      name: 'phanes',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {}
      },
      // padrão de produção entregue na inicialização a todo cliente (caminho, som obrigatório, verificação)
      instructions: SERVER_INSTRUCTIONS
    }
  );

  // o cliente se apresentou: a sessão passa a levar o nome dele (no stdio não há cabeçalho de onde tirar)
  server.oninitialized = () => {
    if (sessionMeta.sessionId) noteClientInfo(sessionMeta.sessionId, server.getClientVersion?.());
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);
    return { tools: PUBLIC_TOOL_DEFINITIONS };
  });

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const toolName = request.params?.name;
    const toolArgs = request.params?.arguments || {};
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);

    try {
      const result = await executePublicTool(toolName, toolArgs, {
        sessionId: sessionMeta.sessionId || null,
        clientName: sessionMeta.clientName || 'mcp-client',
        // nome que o próprio cliente declarou na inicialização (ex.: claude-ai, claude-code)
        clientApp: server.getClientVersion?.()?.name || null,
        transport: sessionMeta.transport || 'stdio',
        scopes: sessionMeta.scopes || DEFAULT_SCOPES
      });

      // Imagens (quadros, storyboards) seguem como conteúdo de imagem do protocolo, fora do JSON de texto.
      const { _images, _audio, ...payload } = result && typeof result === 'object' && !Array.isArray(result) ? result : { value: result };
      const content = [{ type: 'text', text: toPublicText(JSON.stringify(result && typeof result === 'object' && !Array.isArray(result) ? payload : result)) }];
      for (const img of Array.isArray(_images) ? _images.slice(0, 6) : []) {
        if (img?.data) content.push({ type: 'image', data: img.data, mimeType: img.mimeType || 'image/jpeg' });
      }
      // áudio (trechos curtos) para clientes que escutam; quem não suporta ignora este conteúdo
      for (const au of Array.isArray(_audio) ? _audio.slice(0, 1) : []) {
        if (au?.data) content.push({ type: 'audio', data: au.data, mimeType: au.mimeType || 'audio/mpeg' });
      }
      return { content };
    } catch (err) {
      const errorPayload = {
        error: true,
        code: err.code || 'MCP_TOOL_ERROR',
        tool: toolName,
        message: toPublicText(err.message || String(err)),
        expectedRevision: err.expectedRevision || undefined,
        currentRevision: err.currentRevision || undefined,
        errors: Array.isArray(err.errors) ? err.errors.slice(0, 30) : undefined,
        // message é texto para quem edita; agentHint (quando houver) diz ao agente qual ferramenta/ação resolve
        agentHint: err.agentHint ? toPublicText(String(err.agentHint)) : undefined
      };
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify(errorPayload)
          }
        ]
      };
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);
    return { resources: listConcreteResources() };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);
    return { resourceTemplates: RESOURCE_TEMPLATES };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);
    const uri = request.params?.uri;
    const res = await readResourceByUri(uri);
    if (!res || !Array.isArray(res.contents)) return res;
    return { ...res, contents: res.contents.map(c => (typeof c?.text === 'string' ? { ...c, text: toPublicText(c.text) } : c)) };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);
    return { prompts: PROMPT_DEFINITIONS };
  });

  server.setRequestHandler(GetPromptRequestSchema, async request => {
    if (sessionMeta.sessionId) touchMcpSession(sessionMeta.sessionId);
    return publicMessages(await getPromptByName(request.params?.name, request.params?.arguments || {}));
  });

  return server;
}

module.exports = {
  createMcpServerInstance,
  executePublicTool
};
