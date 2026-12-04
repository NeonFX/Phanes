// Canal de eventos em tempo real entre backend/MCP e o editor (SSE em /api/projects/:id/events).
//
// Contrato:
//  - O servidor envia `hello` (bootId, seq, revisão atual), eventos `timeline|medias|creative|jobs` com `seq`
//    monotônico e `heartbeat` a cada 15 s com a revisão REAL do disco.
//  - O estado canônico continua no backend: um evento só diz "mudou"; o editor relê pelo REST (reloadTimeline,
//    refreshMedias). Nenhum segundo estado de timeline é criado aqui.
//  - Duplicatas (seq já visto) são descartadas; eventos perdidos durante desconexão são recuperados por
//    reconciliação de revisão no `hello` da reconexão e em cada `heartbeat`.
//  - Edições locais pendentes (fila serial/debounce, arraste) adiam a releitura até a fila esvaziar — sem loop
//    UI↔backend: o eco da própria gravação tem a mesma revisão já aplicada e é ignorado.
//  - Com o canal fora do ar, store.js volta à consulta de 2,5 s (fallback) até a reconexão (backoff exponencial).
import { state, on, emit, sync, apiUrl, resolveApiOrigin, reloadTimeline, refreshMedias, hasPending, whenIdle, followSequence } from './store.js';

const HEARTBEAT_TIMEOUT_MS = 40000;
let es = null;
let projectId = null;
let bootId = null;
let lastSeq = 0;
let lastEventAt = 0;
let attempt = 0;
let retryTimer = null;
let watchdog = null;
let connectedOnce = false;
let reconciling = null;
let mediaTimer = null;
export const syncStats = { events: 0, duplicates: 0, reconnects: 0, reloads: 0, recoveredByHeartbeat: 0, recoveredOnReconnect: 0 };

function setStatus(s) {
  if (sync.status === s) return;
  sync.status = s;
  emit('sync-status', s);
}

const knownRevision = () => Number(state.timeline?.revisionNumber) || 0;

/** Relê a timeline se a revisão remota difere da conhecida. Adia enquanto houver edição local pendente. */
function reconcile(remoteN, reason) {
  if (!state.projectId || !remoteN || remoteN === knownRevision()) return;
  if (reconciling) return;
  reconciling = (async () => {
    try {
      const waited = hasPending() || state.busy;
      if (waited) await waitIdle();
      if (remoteN === knownRevision() || !state.projectId) return;
      // aviso de uma edição nossa que chegou enquanto outra ainda ia: a revisão local já passou dela, nada a reler
      if (waited && remoteN < knownRevision()) return;
      await reloadTimeline();
      syncStats.reloads++;
      if (reason === 'heartbeat') syncStats.recoveredByHeartbeat++;
      if (reason === 'reconnect') syncStats.recoveredOnReconnect++;
    } catch { /* o próximo heartbeat tenta de novo */ } finally { reconciling = null; }
  })();
}

async function waitIdle() {
  for (let i = 0; i < 100 && (hasPending() || state.busy); i++) {
    if (hasPending()) await whenIdle().catch(() => {});
    else await new Promise(r => setTimeout(r, 150));
  }
}

function fresh(d) {
  lastEventAt = Date.now();
  if (d.bootId && bootId && d.bootId !== bootId) { bootId = d.bootId; lastSeq = 0; }
  if (d.seq != null) {
    if (d.seq <= lastSeq) { syncStats.duplicates++; return false; }
    lastSeq = d.seq;
  }
  syncStats.events++;
  return true;
}

const parse = e => { try { return JSON.parse(e.data); } catch { return {}; } };

function handlers(source) {
  source.addEventListener('hello', e => {
    const d = parse(e);
    const restarted = bootId && d.bootId !== bootId;
    bootId = d.bootId;
    // o hello traz o seq atual: eventos anteriores a ele não chegarão por este stream
    lastSeq = restarted ? (d.seq || 0) : Math.max(lastSeq, d.seq || 0);
    lastEventAt = Date.now();
    attempt = 0;
    setStatus('live');
    if (connectedOnce) {
      syncStats.reconnects++;
      reconcile(d.revisionNumber, 'reconnect');
      refreshMedias().catch(() => {});
      emit('creative-changed', {});
      emit('jobs-changed', {});
    }
    connectedOnce = true;
  });
  source.addEventListener('heartbeat', e => {
    const d = parse(e);
    lastEventAt = Date.now();
    if (d.bootId && bootId && d.bootId !== bootId) { reconnect(0); return; }
    reconcile(d.revisionNumber, 'heartbeat');
  });
  source.addEventListener('timeline', e => {
    const d = parse(e);
    if (!fresh(d)) return;
    if (d.revisionNumber && d.revisionNumber !== knownRevision()) emit('timeline-external', d);
    reconcile(d.revisionNumber, 'event');
  });
  // outra janela ou um agente abriu, criou, renomeou ou excluiu uma sequência
  source.addEventListener('sequence', e => { const d = parse(e); if (fresh(d)) followSequence(d.active).catch(() => {}); });
  source.addEventListener('medias', e => {
    if (!fresh(parse(e))) return;
    clearTimeout(mediaTimer);
    mediaTimer = setTimeout(() => refreshMedias().catch(() => {}), 120);
  });
  source.addEventListener('creative', e => { const d = parse(e); if (fresh(d)) emit('creative-changed', { ...(d.compositionId ? { compositionId: d.compositionId } : {}), ...(d.kind ? { kind: d.kind } : {}), ...(d.runId ? { runId: d.runId } : {}) }); });
  source.addEventListener('jobs', e => { const d = parse(e); if (fresh(d)) emit('jobs-changed', d); });
  source.onerror = () => {
    // EventSource tenta sozinho, mas sem backoff e sem reconciliar; assumimos o controle
    reconnect();
  };
}

function close() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (es) { es.onerror = null; es.close(); es = null; }
}

function reconnect(delay) {
  close();
  if (!projectId) { setStatus('offline'); return; }
  setStatus('degraded');
  const wait = delay ?? Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) * (0.75 + Math.random() * 0.5);
  attempt++;
  retryTimer = setTimeout(open, wait);
}

async function open() {
  close();
  if (!projectId) return;
  setStatus(connectedOnce ? 'degraded' : 'connecting');
  await resolveApiOrigin().catch(() => {});
  if (!projectId) return;
  try {
    es = new EventSource(apiUrl(`/projects/${encodeURIComponent(projectId)}/events`));
    handlers(es);
  } catch { reconnect(); }
}

/** Conecta (ou troca) o canal para o projeto aberto. */
export function connectProject(id) {
  if (id === projectId && es) return;
  projectId = id || null;
  bootId = null; lastSeq = 0; attempt = 0; connectedOnce = false;
  if (!projectId) { close(); setStatus('offline'); return; }
  open();
}

/** Teste/diagnóstico: derruba o stream como uma queda de rede por `ms` (depois reconecta e reconcilia). */
export function simulateDrop(ms = 500) { reconnect(ms); }

export function startRealtime() {
  on('project', () => connectProject(state.projectId));
  if (state.projectId) connectProject(state.projectId);
  clearInterval(watchdog);
  watchdog = setInterval(() => {
    if (sync.status === 'live' && Date.now() - lastEventAt > HEARTBEAT_TIMEOUT_MS) reconnect(0);
  }, 5000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && projectId && sync.status !== 'live') reconnect(0);
  });
  window.addEventListener('online', () => { if (projectId && sync.status !== 'live') reconnect(0); });
  // aplicativo desktop: o shell reiniciou o motor local que tinha caído (src-tauri lib.rs); reconecta já, sem esperar o
  // recuo exponencial (o hello da reconexão reconcilia a revisão)
  window.addEventListener('phanes:backend-restarted', () => { if (projectId) reconnect(0); });
}
