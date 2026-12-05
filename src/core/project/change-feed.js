'use strict';

/**
 * Feed de mudanças por projeto (base do canal SSE `/api/projects/:id/events`).
 *
 * Fontes:
 *  - Em processo: `saveTimelineToDisk` publica cada revisão gravada (REST, MCP HTTP, undo/redo, restauração).
 *  - Entre processos: o MCP stdio roda em outro processo Node e grava no mesmo storage. Enquanto houver
 *    assinantes de um projeto, observamos (fs.watch, sem varredura) o timeline.json, a pasta de mídia,
 *    o índice de mídia e o índice de composições desse projeto.
 *
 * Contrato do evento: { seq, bootId, projectId, kind, ...dados }. `seq` é monotônico por processo; `bootId`
 * muda quando o backend reinicia (o cliente então reidrata em vez de confiar na sequência).
 * Eventos de timeline só são emitidos para revisões mais novas que a última publicada (sem duplicatas
 * entre o gancho em processo e o watcher). O feed NUNCA carrega posição de playhead.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const bootId = crypto.randomBytes(6).toString('hex');
const bus = new EventEmitter();
bus.setMaxListeners(0);
let seq = 0;
const lastRevision = new Map(); // projectId → revisionNumber publicada
const watchers = new Map(); // projectId → { refs, handles, timers }

function publish(projectId, kind, data = {}) {
  if (!projectId) return null;
  // `channel` é o nome do evento SSE; `kind` pode ser sobrescrito por um subtipo (ex.: creative/production)
  const evt = { seq: ++seq, bootId, projectId, kind, at: Date.now(), ...data, channel: kind };
  bus.emit('change', evt);
  return evt;
}

/** Chamado pelo timeline-engine após gravar timeline.json. Ignora revisões já publicadas. */
function publishTimeline(projectId, timeline) {
  const n = Number(timeline?.revisionNumber) || 0;
  if (n && (lastRevision.get(projectId) || 0) >= n && !timeline?._forcePublish) return null;
  lastRevision.set(projectId, Math.max(n, lastRevision.get(projectId) || 0));
  return publish(projectId, 'timeline', {
    revision: timeline?.revision || null,
    revisionNumber: n,
    updatedBy: timeline?.updatedBy || null,
    agent: Boolean(timeline?.lastActor?.agent),
    summary: timeline?.lastSummary || ''
  });
}

/** Restaurações/undo podem voltar o número? Não: o engine sempre incrementa. Mas um projeto recriado
 *  (pacote importado com mesmo id) recomeça — `resetRevision` evita suprimir eventos legítimos. */
function resetRevision(projectId) { lastRevision.delete(projectId); }

function readRevisionFromDisk(file) {
  try {
    const tl = JSON.parse(fs.readFileSync(file, 'utf8'));
    return tl && typeof tl === 'object' ? tl : null;
  } catch { return null; }
}

function startWatching(projectId) {
  const { storage } = require('../storage');
  let paths;
  try { paths = storage.projectPaths(projectId); } catch { return null; }
  const entry = { refs: 0, handles: [], timers: new Map() };
  const debounce = (key, ms, fn) => {
    clearTimeout(entry.timers.get(key));
    entry.timers.set(key, setTimeout(() => { entry.timers.delete(key); fn(); }, ms));
  };
  const watch = (dir, filter, onChange) => {
    try {
      const w = fs.watch(dir, { persistent: false }, (_type, name) => {
        if (filter && name && !filter(String(name))) return;
        onChange();
      });
      w.on('error', () => {});
      entry.handles.push(w);
    } catch { /* diretório ausente: o fallback do cliente cobre */ }
  };
  // a timeline observada é a da sequência ativa; quando sequences.json muda (aqui ou em outro processo), troca
  let timelineWatch = null, watchedSequence = null;
  const watchTimeline = () => {
    let now;
    try { now = storage.projectPaths(projectId); } catch { return; }
    if (timelineWatch && watchedSequence === now.sequence) return false;
    if (timelineWatch) { try { timelineWatch.close(); } catch {} entry.handles = entry.handles.filter(h => h !== timelineWatch); }
    const changed = watchedSequence !== null;
    watchedSequence = now.sequence;
    const timelineFile = path.join(now.timeline, 'timeline.json');
    const before = entry.handles.length;
    watch(now.timeline, n => n === 'timeline.json', () => debounce('timeline', 120, () => {
      const tl = readRevisionFromDisk(timelineFile);
      if (tl) publishTimeline(projectId, tl);
    }));
    timelineWatch = entry.handles.length > before ? entry.handles[entry.handles.length - 1] : null;
    return changed;
  };
  watchTimeline();
  watch(paths.timelineRoot, n => n === 'sequences.json', () => debounce('sequence', 320, () => {
    if (watchTimeline()) { resetRevision(projectId); publish(projectId, 'sequence', { active: watchedSequence, reason: 'external' }); }
  }));
  const mediaChanged = () => debounce('medias', 250, () => publish(projectId, 'medias'));
  watch(paths.raw, null, mediaChanged);
  watch(paths.analysis, n => n === 'media-index.json', mediaChanged);
  watch(paths.compositions, n => n === 'compositions-index.json', () => debounce('creative', 200, () => publish(projectId, 'creative')));
  // produção e pedidos de ajuste gravados pelo MCP stdio (outro processo): a aba Agente → Produção se atualiza sozinha
  const sub = name => { const d = path.join(paths.analysis, name); try { fs.mkdirSync(d, { recursive: true }); } catch {} return d; };
  watch(sub('production-runs'), n => /^prod-[\w-]+\.json$/.test(n) && !n.endsWith('.meter.json'), () => debounce('production', 250, () => publish(projectId, 'creative', { kind: 'production' })));
  watch(sub('direction'), n => n === 'requests.json', () => debounce('direction-request', 250, () => publish(projectId, 'creative', { kind: 'direction-request' })));
  return entry;
}

/**
 * Assina as mudanças de um projeto. Liga os watchers no primeiro assinante e desliga no último.
 * Retorna a função de cancelamento.
 */
function subscribe(projectId, fn) {
  const handler = evt => { if (evt.projectId === projectId || evt.projectId === '*') fn(evt); };
  bus.on('change', handler);
  let entry = watchers.get(projectId);
  if (!entry) { entry = startWatching(projectId); if (entry) watchers.set(projectId, entry); }
  if (entry) entry.refs++;
  return () => {
    bus.off('change', handler);
    const e = watchers.get(projectId);
    if (e && --e.refs <= 0) {
      for (const h of e.handles) { try { h.close(); } catch {} }
      for (const t of e.timers.values()) clearTimeout(t);
      watchers.delete(projectId);
    }
  };
}

/** Evento global (ex.: jobs), entregue a todos os assinantes de qualquer projeto. */
function publishGlobal(kind, data = {}) { return publish('*', kind, data); }

const subscriberCount = () => [...watchers.values()].reduce((n, e) => n + e.refs, 0);
const currentSeq = () => seq;

module.exports = { bootId, publish, publishTimeline, publishGlobal, resetRevision, subscribe, subscriberCount, currentSeq };
