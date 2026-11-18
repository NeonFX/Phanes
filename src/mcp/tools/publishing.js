'use strict';
const { PUBLISHING_TOOL_DEFINITIONS } = require('../schemas/publishing');
const names = new Set(PUBLISHING_TOOL_DEFINITIONS.map(t => t.name));
const READ = ['accounts', 'sources', 'list', 'status'];
function publishingActionScope(name, action) { return names.has(name) ? (READ.includes(action) ? 'read' : 'edit') : null; }

const required = (value, field, action) => { if (value === undefined || value === null || value === '') throw Object.assign(new Error(`${action} precisa de ${field}`), { code: 'INVALID_ARGUMENTS' }); return value; };
const APPROVAL = 'Nada foi enviado. O usuário confere e aprova na página Publicação do Creative Studio; só então o programa envia.';
const NEXT = {
  awaiting_approval: 'Avise o usuário que a proposta está na página Publicação esperando a aprovação dele.',
  draft: 'É um rascunho do usuário. Ele envia pela página Publicação.',
  ready: 'Modo assistido: o usuário posta pela página da rede e marca como publicado.',
  uploading: 'Envio em andamento. Consulte de novo com status.',
  scheduled: 'Agendada na rede: publica sozinha na data, mesmo com o programa fechado.',
  failed: 'Leia error.message. O usuário retoma ou corrige pela página Publicação.'
};

/**
 * Publicação pelo MCP. Quem chega por aqui é sempre tratado como agente, qualquer que seja o transporte:
 * conectar conta, aprovar e enviar não têm ação nesta ferramenta e o núcleo recusa esses passos para um agente.
 */
async function executePublishingTool(name, args = {}, ctx = {}) {
  if (!names.has(name)) return undefined;
  const a = args.action, edit = publishingActionScope(name, a) === 'edit';
  if (edit) require('../security').authorizeToolCall('timeline_apply_operations', ctx.scopes);
  const publishing = require('../../core/publishing');
  const actor = { kind: 'agent', name: ctx.clientName || 'mcp-client' };
  const hint = publication => ({ publication, ...(NEXT[publication.state] ? { next: NEXT[publication.state] } : {}) });

  if (a === 'accounts') return { ...publishing.listAccounts(), approval: 'Conectar conta, aprovar e enviar são do usuário, na página Publicação. Esta ferramenta não devolve credenciais.' };
  if (a === 'sources') return publishing.listSources({ projectId: args.projectId, limit: args.limit });
  if (a === 'list') return publishing.listPublications({ state: args.state, projectId: args.projectId, cardId: args.cardId || undefined, provider: args.provider, from: args.from, to: args.to, limit: args.limit });
  if (a === 'status') {
    const id = required(args.publication, 'publication', a);
    return hint(args.refresh === true ? (await publishing.refresh({ id, force: true }, actor)).publication : publishing.getPublication(id));
  }

  let result;
  if (a === 'prepare') result = await publishing.prepare(args, actor);
  else if (a === 'update') result = await publishing.update(required(args.publication, 'publication', a), args, actor);
  else if (a === 'schedule') {
    if (args.publishAt === undefined) throw Object.assign(new Error('schedule precisa de publishAt (data e hora com fuso, ou null para tirar o agendamento)'), { code: 'INVALID_ARGUMENTS' });
    result = await publishing.update(required(args.publication, 'publication', a), { publishAt: args.publishAt, ...(args.privacy ? { privacy: args.privacy } : {}) }, actor);
  } else if (a === 'cancel') {
    try { result = await publishing.cancel(required(args.publication, 'publication', a), { confirm: args.confirm === true }, actor); }
    catch (err) { if (err.code === 'CONFIRMATION_REQUIRED') return { code: err.code, message: err.message }; throw err; }
  }
  if (!result) throw Object.assign(new Error(`Ação desconhecida em ${name}: ${a}`), { code: 'INVALID_ARGUMENTS' });

  if (result.summary) {
    try { require('../../core').storage.recordAudit({ client: actor.name, transport: ctx.transport || 'mcp', tool: name, projectId: result.publication?.projectId || null, summary: result.summary }); } catch {}
  }
  const { summary, ...rest } = result;
  return { ok: true, note: summary || undefined, ...rest, ...(result.publication ? hint(result.publication) : {}), ...(a === 'cancel' ? {} : { approval: APPROVAL }) };
}

/** Publicações com data no período da agenda do quadro (kanban_board action=agenda). */
function agendaPublications(agenda) {
  try { return require('../../core/publishing').agenda({ from: agenda.from, to: agenda.to }); } catch { return []; }
}

module.exports = { executePublishingTool, publishingActionScope, agendaPublications };
