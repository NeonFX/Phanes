'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { storage, uid } = require('../core');

const DEFAULT_SCOPES = ['read', 'edit', 'render', 'capture', 'publish'];

const TOOL_REQUIRED_SCOPE = {
  ...require('./schemas/creative').CREATIVE_TOOL_SCOPES,
  ...require('./schemas/visual').VISUAL_TOOL_SCOPES,
  ...require('./schemas/depth').DEPTH_TOOL_SCOPES,
  ...require('./schemas/motion').MOTION_TOOL_SCOPES,
  ...require('./schemas/voice').VOICE_TOOL_SCOPES,
  ...require('./schemas/organizer').ORGANIZER_TOOL_SCOPES,
  ...require('./schemas/publishing').PUBLISHING_TOOL_SCOPES,
  ...require('./schemas/finishing').FINISHING_TOOL_SCOPES,
  ...require('./schemas/workflow').WORKFLOW_TOOL_SCOPES,
  ...require('./schemas/direction').DIRECTION_TOOL_SCOPES,
  ...require('./schemas/autonomy').AUTONOMY_TOOL_SCOPES,
  ...require('./schemas/editor').EDITOR_TOOL_SCOPES,
  studio_get_capabilities: 'read',
  studio_get_status: 'read',
  studio_addons: 'edit',
  workspace_list: 'read',
  workspace_create: 'edit',
  project_list: 'read',
  project_create: 'edit',
  project_get: 'read',
  project_update: 'edit',
  project_get_editor_context: 'read',
  project_set_editor_context: 'edit',
  brand_kits: 'read',
  clip_presets: 'read',
  project_templates: 'read',
  project_sequences: 'read',
  project_duplicate: 'edit',
  project_formats: 'edit',
  project_delete: 'edit',
  project_inspect_integrity: 'read',
  project_create_snapshot: 'edit',
  project_list_snapshots: 'read',
  project_restore_snapshot: 'edit',
  project_export_package: 'edit',
  project_import_package: 'edit',

  media_import: 'edit',
  media_list: 'read',
  media_get_info: 'read',
  media_analyze: 'edit',
  media_transcribe: 'edit',
  media_detect_silences: 'edit',
  media_detect_scenes: 'edit',
  media_get_storyboard: 'edit',
  media_search_segments: 'read',
  media_extract_segment: 'edit',
  media_relink: 'edit',

  storage_get_usage: 'read',
  storage_cleanup: 'edit',

  timeline_get: 'read',
  timeline_get_selection: 'read',
  timeline_apply_operations: 'edit',
  timeline_split_clip: 'edit',
  timeline_trim_clip: 'edit',
  timeline_move_clip: 'edit',
  timeline_add_track: 'edit',
  timeline_add_media: 'edit',
  timeline_set_transform: 'edit',
  timeline_set_transition: 'edit',
  timeline_add_captions: 'edit',
  timeline_add_marker: 'edit',
  timeline_get_history: 'read',
  timeline_restore_revision: 'edit',
  timeline_compare_revisions: 'read',

  motion_list_templates: 'read',
  motion_create_composition: 'edit',
  motion_update_composition: 'edit',
  motion_render_composition: 'render',
  motion_attach_to_timeline: 'edit',

  audio_analyze: 'edit',
  audio_detect_beats: 'edit',
  audio_add_track: 'edit',
  audio_set_volume: 'edit',
  audio_apply_fades: 'edit',
  audio_configure_ducking: 'edit',
  audio_mix_project: 'edit',

  render_preview: 'render',
  render_export: 'render',
  render_get_status: 'read',
  render_cancel: 'render',
  qa_analyze_project: 'read',
  qa_analyze_export: 'read',
  qa_get_report: 'read',

  publish_prepare_package: 'publish',
  publish_get_status: 'read',
  ...require('./schemas/production').PRODUCTION_TOOL_SCOPES
};

const activeConnections = new Map();

// Sessão HTTP sem pedido há mais que isto e sem canal de eventos aberto sai da lista de conectados (o cliente
// fechou sem avisar); a sessão em si continua valendo até IDLE_CLOSE_MS, para quem só ficou parado.
const HTTP_RECENT_MS = 10 * 60 * 1000;
// Cada processo stdio grava a própria presença num arquivo pequeno: o aplicativo aberto é outro processo e, sem
// isso, o agente ligado pelo "Conectar" nunca aparecia como conectado.
const PRESENCE_BEAT_MS = 20 * 1000;
const PRESENCE_STALE_MS = 70 * 1000;

const presenceDir = () => path.join(require('../core/storage').getDesktopDirectories().configDir, 'mcp-sessions');
const presenceFile = () => path.join(presenceDir(), `${process.pid}.json`);
let presenceTimer = null;
let presenceWrittenAt = 0;

function publicSession(entry) {
  let label = null;
  try { label = require('../core/agent/agent-sessions').agentSessions.displayName({ app: entry.clientApp, client: entry.clientName }); } catch {}
  return {
    sessionId: entry.sessionId, clientName: entry.clientName, clientApp: entry.clientApp || null, label,
    transport: entry.transport, scopes: entry.scopes, connectedAt: entry.connectedAt, lastActiveAt: entry.lastActiveAt,
    requestCount: entry.requestCount
  };
}

function writePresence(entry) {
  try {
    fs.mkdirSync(presenceDir(), { recursive: true });
    const file = presenceFile();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...publicSession(entry), pid: process.pid, at: Date.now() }));
    fs.renameSync(tmp, file);
    presenceWrittenAt = Date.now();
  } catch { /* presença é só indicador: sem pasta gravável, o agente trabalha do mesmo jeito */ }
}

function startPresence(entry) {
  writePresence(entry);
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = setInterval(() => writePresence(entry), PRESENCE_BEAT_MS);
  presenceTimer.unref?.();
}

function stopPresence() {
  if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
  try { fs.rmSync(presenceFile(), { force: true }); } catch {}
}

/** Sessões stdio de outros processos (arquivo com batida recente). Arquivo parado é de um processo que morreu: sai. */
function readExternalSessions() {
  let names = [];
  try { names = fs.readdirSync(presenceDir()).filter(n => /^\d+\.json$/.test(n)); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (name === `${process.pid}.json`) continue;
    const file = path.join(presenceDir(), name);
    try {
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Date.now() - (Number(entry.at) || 0) > PRESENCE_STALE_MS) { fs.rmSync(file, { force: true }); continue; }
      const { pid: _pid, at: _at, ...session } = entry;
      out.push(session);
    } catch { /* arquivo sendo trocado neste instante: aparece na próxima leitura */ }
  }
  return out;
}

function registerMcpSession(info = {}) {
  const sessionId = info.sessionId || uid('mcp-sess');
  const entry = {
    sessionId,
    clientName: info.clientName || 'mcp-client',
    // nome que o próprio cliente declara no initialize (claude-ai, claude-code…); o do cabeçalho é só o user-agent
    clientApp: info.clientApp || null,
    // nome dado de propósito (cabeçalho x-mcp-client, MCP_CLIENT_NAME): o do initialize não o substitui
    nameFixed: Boolean(info.nameFixed),
    transport: info.transport || 'stdio',
    scopes: Array.isArray(info.scopes) ? info.scopes : DEFAULT_SCOPES,
    connectedAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    requestCount: 0,
    streams: 0
  };
  if (entry.clientApp && !entry.nameFixed) entry.clientName = entry.clientApp;
  activeConnections.set(sessionId, entry);
  if (entry.transport === 'stdio') startPresence(entry);
  return entry;
}

function touchMcpSession(sessionId, clientName = null) {
  const entry = activeConnections.get(sessionId);
  if (entry) {
    entry.lastActiveAt = new Date().toISOString();
    entry.requestCount++;
    if (clientName) { entry.clientName = clientName; entry.nameFixed = true; }
    if (entry.transport === 'stdio' && Date.now() - presenceWrittenAt > 5000) writePresence(entry);
  }
}

/** O cliente se apresentou (initialize): guarda o nome dele e, sem nome dado de propósito, passa a usá-lo. */
function noteClientInfo(sessionId, clientInfo) {
  const entry = activeConnections.get(sessionId);
  const name = String(clientInfo?.name || '').trim().slice(0, 80);
  if (!entry || !name) return;
  entry.clientApp = name;
  if (!entry.nameFixed) entry.clientName = name;
  if (entry.transport === 'stdio') writePresence(entry);
}

/** Canal de eventos (GET) aberto ou fechado: enquanto houver um, o cliente HTTP está de fato ligado. */
function trackMcpStream(sessionId, delta) {
  const entry = activeConnections.get(sessionId);
  if (entry) entry.streams = Math.max(0, (entry.streams || 0) + delta);
}

function removeMcpSession(sessionId) {
  const entry = activeConnections.get(sessionId);
  activeConnections.delete(sessionId);
  if (entry?.transport === 'stdio') stopPresence();
}

/** Sessões deste processo, do jeito que estão guardadas (para a limpeza das paradas). */
function localMcpSessions() {
  return [...activeConnections.values()];
}

/**
 * Agentes conectados agora, para a interface e para studio_get_status: os deste processo que estão de fato ligados
 * (stdio; HTTP com canal de eventos aberto ou pedido recente) e os stdio de outros processos.
 */
function listActiveMcpSessions() {
  const now = Date.now();
  const local = [...activeConnections.values()].filter(s =>
    s.transport === 'stdio' || s.streams > 0 || now - (Date.parse(s.lastActiveAt) || 0) < HTTP_RECENT_MS);
  return [...local.map(publicSession), ...readExternalSessions()];
}

function sanitizeForLog(value) {
  let text = String(value ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
    .trim();
  const tok = process.env.CREATIVE_STUDIO_MCP_TOKEN;
  if (tok && tok.length > 0) {
    text = text.split(tok).join('[REDACTED]');
  }
  return text.slice(0, 400);
}

function isAllowedOrigin(origin) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw Object.assign(new Error('Origin HTTP malformado'), { statusCode: 403 });
  }
  if (!['http:', 'https:', 'tauri:'].includes(parsed.protocol)) {
    throw Object.assign(new Error(`Protocolo de Origin não autorizado: ${sanitizeForLog(parsed.protocol)}`), { statusCode: 403 });
  }
  if (parsed.protocol === 'tauri:') {
    if (parsed.hostname !== 'localhost') {
      throw Object.assign(new Error(`Origin Tauri não autorizado: ${sanitizeForLog(origin)}`), { statusCode: 403 });
    }
    return true;
  }
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', 'tauri.localhost']);
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw Object.assign(new Error(`Origin não autorizado para o servidor MCP local: ${sanitizeForLog(origin)}`), { statusCode: 403 });
  }
  return true;
}

function validateHttpOriginAndHost(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (host && !/^(127\.0\.0\.1|localhost|\[::1\]|tauri\.localhost)(:\d+)?$/.test(host)) {
    throw Object.assign(
      new Error(`Acesso bloqueado por proteção DNS rebinding (Host inválido: ${sanitizeForLog(host)})`),
      { statusCode: 403 }
    );
  }

  const origin = req.headers.origin;
  if (origin) {
    isAllowedOrigin(origin);
  }

  // Optional token verification if CREATIVE_STUDIO_MCP_TOKEN is configured
  const requiredToken = process.env.CREATIVE_STUDIO_MCP_TOKEN;
  if (requiredToken) {
    const authHeader = String(req.headers.authorization || '');
    const customHeader = String(req.headers['x-mcp-token'] || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer !== requiredToken && customHeader !== requiredToken) {
      const err = new Error('Token de autenticação MCP inválido ou ausente');
      err.statusCode = 401;
      throw err;
    }
  }
}

function authorizeToolCall(toolName, sessionScopes = DEFAULT_SCOPES) {
  const needed = TOOL_REQUIRED_SCOPE[toolName] || 'read';
  if (!sessionScopes.includes(needed)) {
    throw new Error(`Permissão negada para a ferramenta "${toolName}". Escopo exigido: "${needed}".`);
  }
  return true;
}

module.exports = {
  DEFAULT_SCOPES,
  TOOL_REQUIRED_SCOPE,
  registerMcpSession,
  touchMcpSession,
  removeMcpSession,
  noteClientInfo,
  trackMcpStream,
  localMcpSessions,
  listActiveMcpSessions,
  validateHttpOriginAndHost,
  isAllowedOrigin,
  sanitizeForLog,
  authorizeToolCall
};
