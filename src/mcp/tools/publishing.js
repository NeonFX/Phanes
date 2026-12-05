'use strict';
const { PUBLISHING_TOOL_DEFINITIONS } = require('../schemas/publishing');
const names = new Set(PUBLISHING_TOOL_DEFINITIONS.map(t => t.name));
const READ = ['accounts', 'sources', 'playlists', 'list', 'status', 'performance', 'retention', 'test-history'];
function publishingActionScope(name, action) { return names.has(name) ? (READ.includes(action) ? 'read' : 'edit') : null; }

const required = (value, field, action) => { if (value === undefined || value === null || value === '') throw Object.assign(new Error(`${action} precisa de ${field}`), { code: 'INVALID_ARGUMENTS' }); return value; };
const APPROVAL = 'Nada foi enviado. O usuário confere e aprova na página Publicação do Phanes; só então o programa envia.';
const NEXT = {
  awaiting_approval: 'Avise o usuário que a proposta está na página Publicação esperando a aprovação dele.',
  draft: 'É um rascunho do usuário. Ele envia pela página Publicação.',
  ready: 'Esperando o usuário postar (pela página da rede, ou no app do TikTok para o rascunho enviado) e marcar como publicado.',
  uploading: 'Envio em andamento. Consulte de novo com status.',
  scheduled: 'Agendada na rede: publica sozinha na data, mesmo com o programa fechado.',
  failed: 'Leia error.message. O usuário retoma ou corrige pela página Publicação.'
};
/** O que não é erro do programa e sim um passo que só o usuário dá: volta como resposta, para o agente explicar. */
const USER_STEP = ['ANALYTICS_PERMISSION', 'ACCOUNT_REQUIRED', 'TOKEN_EXPIRED', 'API_DISABLED', 'PERMISSION_DENIED', 'VAULT_UNAVAILABLE'];

/** Reduz uma série a no máximo `max` pontos, mantendo o primeiro e o último. */
function thin(list, max) {
  if (!Array.isArray(list) || list.length <= max) return list || [];
  const step = (list.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => list[Math.round(i * step)]);
}
/** Série diária em semanas (períodos longos), para a resposta caber sem perder a tendência. */
function weekly(daily) {
  const out = [];
  for (let i = 0; i < daily.length; i += 7) {
    const week = daily.slice(i, i + 7);
    out.push({ from: week[0].day, to: week[week.length - 1].day, views: week.reduce((s, d) => s + d.views, 0), watchMinutes: week.reduce((s, d) => s + d.watchMinutes, 0), subscribersNet: week.reduce((s, d) => s + (d.subscribersNet || 0), 0) });
  }
  return out;
}
const UNITS = 'watchMinutes em minutos; averageViewDuration em segundos; averageViewPercentage em % do vídeo; watch = fração do público ainda assistindo naquele ponto (pode passar de 1 em trechos revistos); relative = 0 a 1 contra vídeos de duração parecida (0.5 é o típico).';

/**
 * Publicação pelo MCP. Quem chega por aqui é sempre tratado como agente, qualquer que seja o transporte:
 * conectar conta, aprovar e enviar não têm ação nesta ferramenta e o núcleo recusa esses passos para um agente.
 */
async function executePublishingTool(name, args = {}, ctx = {}) {
  if (!names.has(name)) return undefined;
  const a = args.action, edit = publishingActionScope(name, a) === 'edit';
  if (edit) require('../security').authorizeToolCall('timeline_apply_operations', ctx.scopes);
  const publishing = require('../../core/publishing/publishing');
  const actor = { kind: 'agent', name: ctx.clientName || 'mcp-client' };
  const hint = publication => {
    const next = publication.unconfirmed ? 'O horário agendado passou. Consulte status com refresh=true antes de confirmar que o vídeo foi publicado.' : NEXT[publication.state];
    return { publication, ...(next ? { next } : {}) };
  };

  if (a === 'accounts') return { ...publishing.listAccounts(), approval: 'Conectar conta, aprovar e enviar são do usuário, na página Publicação. Esta ferramenta não devolve credenciais.' };
  if (a === 'sources') return publishing.listSources({ projectId: args.projectId, limit: args.limit });
  if (a === 'test-history') return publishing.testHistory({ limit: args.limit });
  if (a === 'list') return publishing.listPublications({ state: args.state, projectId: args.projectId, cardId: args.cardId || undefined, provider: args.provider, from: args.from, to: args.to, limit: args.limit });
  if (a === 'status') {
    const id = required(args.publication, 'publication', a);
    return hint(args.refresh === true ? (await publishing.refresh({ id, force: true }, actor)).publication : publishing.getPublication(id));
  }
  if (a === 'playlists' || a === 'performance' || a === 'retention') {
    try {
      if (a === 'playlists') return await publishing.listPlaylists(args.accountId || undefined, { refresh: args.refresh === true });
      if (a === 'retention') {
        if (!args.publication && !args.projectId) throw Object.assign(new Error('retention precisa de projectId ou publication'), { code: 'INVALID_ARGUMENTS' });
        const r = await publishing.retentionFor({ projectId: args.projectId, publicationId: args.publication, refresh: args.refresh === true });
        return r.available ? { ...r, points: thin(r.points, 26), units: UNITS } : r;
      }
      let videoId = args.videoId || null, accountId = args.accountId || undefined;
      if (args.publication) {
        const pub = publishing.getPublication(args.publication);
        if (!pub.remote?.id) return { available: false, reason: 'NOT_PUBLISHED', message: 'Esta publicação ainda não tem vídeo enviado pela conta conectada.' };
        videoId = pub.remote.id; accountId = pub.account?.id || accountId;
      }
      if (videoId) {
        const v = await publishing.videoPerformance({ accountId, videoId, refresh: args.refresh === true });
        return { ...v, retention: v.retention ? { points: thin(v.retention.points, 26), insights: v.retention.insights } : null, units: UNITS };
      }
      const c = await publishing.channelPerformance({ accountId, days: args.days || 28, refresh: args.refresh === true });
      const { daily, ...rest } = c;
      return { ...rest, ...(daily.length > 31 ? { weekly: weekly(daily) } : { daily }), units: UNITS, note: 'A API da rede não informa impressões nem taxa de cliques da miniatura.' };
    } catch (err) {
      if (USER_STEP.includes(err.code)) return { available: false, reason: err.code, message: err.message };
      throw err;
    }
  }

  let result;
  if (a === 'prepare') result = await publishing.prepare(args, actor);
  else if (a === 'update') result = await publishing.update(required(args.publication, 'publication', a), args, actor);
  else if (a === 'schedule') {
    if (args.publishAt === undefined) throw Object.assign(new Error('schedule precisa de publishAt (data e hora com fuso, ou null para tirar o agendamento)'), { code: 'INVALID_ARGUMENTS' });
    result = await publishing.update(required(args.publication, 'publication', a), { publishAt: args.publishAt, ...(args.privacy ? { privacy: args.privacy } : {}) }, actor);
  } else if (a === 'check') {
    const { publication } = await publishing.checkQuality(required(args.publication, 'publication', a), actor, { wait: true });
    return { quality: publication.quality || null, publication, note: 'A checagem fica guardada na proposta para o usuário ver; ela não impede o envio.' };
  } else if (a === 'variants') {
    if (args.variants === undefined) throw Object.assign(new Error('variants precisa de variants (lista de { title, thumbnailPath, note }, ou null para apagar)'), { code: 'INVALID_ARGUMENTS' });
    result = publishing.setVariants(required(args.publication, 'publication', a), { variants: args.variants, primary: args.primary }, actor);
  } else if (a === 'test-start') {
    const r = publishing.startTest(required(args.publication, 'publication', a), actor);
    return { ok: true, note: r.summary, publication: r.publication, studio: r.steps, next: 'Passe os passos ao usuário: o teste começa no YouTube Studio. Quando ele disser o resultado, registre com test-result.' };
  } else if (a === 'test-result') {
    const r = publishing.recordTestResult(required(args.publication, 'publication', a), { winner: required(args.winner, 'winner', a), shares: args.shares }, actor);
    return { ok: true, note: r.summary, publication: r.publication, learning: r.learning, next: r.learning?.proposed ? 'A lição virou uma preferência proposta: o usuário aceita ou recusa no aprendizado editorial.' : undefined };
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
  try { return require('../../core/publishing/publishing').agenda({ from: agenda.from, to: agenda.to }); } catch { return []; }
}

module.exports = { executePublishingTool, publishingActionScope, agendaPublications };
