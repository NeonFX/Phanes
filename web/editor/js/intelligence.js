// Abas "Inteligência de Mídia" e "Produção por Agente" da biblioteca.
// Mostram os mesmos dados que os agentes MCP externos consultam; nenhuma IA roda aqui.
import { state, on, emit, h, toast, api, fmtDur, mediaUrl, commit, select, setPlayhead, mediaByName, snapFrame } from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';

const intel = { projectId: null, overview: null, segments: null, detail: null, media: '', filter: 'all', query: '', loading: false, error: null };
const agent = { projectId: null, status: null, plan: null, qa: null, history: null, error: null };
let timer = null;

const redraw = () => emit('library-tab');
const tc = t => { const m = Math.floor(t / 60); return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`; };
const frameUrl = (media, t, w = 200) => `/api/projects/${encodeURIComponent(state.projectId)}/intelligence/frame?media=${encodeURIComponent(media)}&t=${t}&w=${w}`;
const ago = iso => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? 'agora' : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
};

/* ------------------------------------------------------------------ navegação */

/** Leva o player ao instante da timeline que usa este trecho da mídia; se não estiver na timeline, abre a origem. */
function goToSource(mediaName, time, endTime = null) {
  const clips = (state.timeline?.clips || []).filter(c => c.mediaName === mediaName && !c.speedRamp);
  for (const c of clips) {
    const speed = c.speed || 1;
    const srcOut = c.inPoint + c.duration * speed;
    if (time >= c.inPoint - 0.02 && time < srcOut) {
      select(c.id);
      setPlayhead(snapFrame(c.start + (time - c.inPoint) / speed));
      return;
    }
  }
  previewSource(mediaName, time, endTime);
}

function previewSource(mediaName, time, endTime) {
  const m = mediaByName(mediaName);
  if (!m) return toast('Mídia não encontrada no projeto', true);
  let body;
  if (m.kind === 'image') body = h('img', { src: mediaUrl(mediaName, false), style: { maxWidth: '100%', borderRadius: '6px' } });
  else {
    body = h(m.kind === 'audio' ? 'audio' : 'video', { src: mediaUrl(mediaName), controls: true, autoplay: true, style: { width: '100%', maxHeight: '60vh', borderRadius: '6px', background: '#000' } });
    body.addEventListener('loadedmetadata', () => { body.currentTime = time; }, { once: true });
    if (endTime) body.addEventListener('timeupdate', () => { if (body.currentTime >= endTime) body.pause(); });
  }
  const modal = openModal({
    title: `${m.displayName || m.name} · ${tc(time)}${endTime ? ` – ${tc(endTime)}` : ''}`,
    width: '720px',
    body: [body, h('div', { class: 'note' }, 'Este trecho ainda não está na timeline: a prévia mostra a gravação original.')],
    onClose: () => body.pause?.()
  });
  return modal;
}

function addSegment(seg) {
  const m = mediaByName(seg.media);
  if (!m) return;
  const audioOnly = m.kind === 'audio';
  commit({ type: 'addMedia', mediaName: seg.media, trackId: audioOnly ? 'a1' : 'v1', start: snapFrame(state.playhead), inPoint: seg.start, duration: m.kind === 'image' ? 3 : Math.max(0.1, seg.duration) }, 'Segmento adicionado');
}

/* ------------------------------------------------------------------ dados */

async function loadIntel(force = false) {
  if (!state.projectId || intel.loading) return;
  if (intel.projectId !== state.projectId) Object.assign(intel, { projectId: state.projectId, overview: null, segments: null, detail: null, media: '', filter: 'all', query: '' });
  else if ((intel.overview || intel.error) && !force) return;
  intel.loading = true;
  try {
    const pid = encodeURIComponent(state.projectId);
    intel.overview = await api(`/projects/${pid}/intelligence`);
    const q = new URLSearchParams({ limit: '120' });
    if (intel.media) q.set('media', intel.media);
    if (intel.query) q.set('query', intel.query);
    if (intel.filter === 'speech') q.set('kind', 'speech');
    else if (intel.filter === 'visual') q.set('kind', 'visual,image');
    else if (intel.filter === 'tagged') q.set('tagged', '1');
    intel.segments = await api(`/projects/${pid}/intelligence/segments?${q}`);
    const rec = intel.media && intel.overview.medias.find(m => m.mediaName === intel.media);
    intel.detail = rec && rec.analysis !== 'missing' ? await api(`/projects/${pid}/intelligence/media?media=${encodeURIComponent(intel.media)}`).catch(() => null) : null;
    intel.error = null;
  } catch (err) { intel.error = err.message; }
  intel.loading = false;
  redraw();
}

async function loadAgent() {
  if (!state.projectId) return;
  if (agent.projectId !== state.projectId) Object.assign(agent, { projectId: state.projectId, status: null, plan: null, qa: null, history: null });
  try {
    const pid = encodeURIComponent(state.projectId);
    const status = await api(`/projects/${pid}/production?activity=30`);
    const active = status.plans.find(p => p.active);
    const planChanged = active && (!agent.plan || agent.plan.id !== active.id || agent.plan.revision !== active.revision || agent.plan.status !== active.status);
    if (planChanged) agent.plan = await api(`/projects/${pid}/plans/${encodeURIComponent(active.id)}`).catch(() => null);
    if (!active) agent.plan = null;
    const report = status.review.lastReport;
    if (report && agent.qa?.analyzedAt !== report.analyzedAt) agent.qa = await api(`/projects/${pid}/qa`).catch(() => null);
    if (!report) agent.qa = null;
    if (agent.status?.timeline.revision !== status.timeline.revision || !agent.history) agent.history = (await api(`/projects/${pid}/timeline/history`).catch(() => ({ revisions: [] }))).revisions || [];
    agent.status = status;
    agent.error = null;
  } catch (err) { agent.error = err.message; }
  redraw();
}

async function analyze() {
  try {
    await api(`/projects/${encodeURIComponent(state.projectId)}/intelligence/analyze`, { json: {} });
    await loadIntel(true);
  } catch (err) { toast(err.message, true); }
}

function tick() {
  if (!state.projectId) return;
  if (state.libraryTab === 'agent') loadAgent();
  else if (state.libraryTab === 'intel' && (intel.overview?.status === 'running' || (intel.error && !intel.overview))) loadIntel(true);
}

/* ------------------------------------------------------------------ Inteligência de Mídia */

const head = (title, ...actions) => h('div', { class: 'lib-head' }, h('b', {}, title), actions);
const chip = (label, on, onclick) => h('button', { class: 'chip' + (on ? ' on' : ''), onclick }, label);

function segmentRow(s) {
  const m = mediaByName(s.media);
  const kindLabel = { speech: 'Fala', visual: 'Imagem', audio: 'Áudio', image: 'Foto', custom: 'Trecho', pause: 'Pausa' }[s.kind] || s.kind;
  const thumbT = s.kind === 'image' ? 0 : s.start + s.duration / 2;
  return h('div', { class: 'seg-row', title: 'Clique para ir a este momento', onclick: () => goToSource(s.media, s.start, s.end) },
    m && m.kind !== 'audio' ? h('img', { class: 'seg-th', loading: 'lazy', src: frameUrl(s.media, thumbT.toFixed(2), 160) }) : h('div', { class: 'seg-th ph', html: icon('audio', 16) }),
    h('div', { class: 'seg-main' },
      h('div', { class: 'seg-meta' }, h('span', { class: `seg-kind k-${s.kind}` }, kindLabel), s.kind === 'image' ? null : h('span', {}, `${tc(s.start)} – ${tc(s.end)}`), intel.media ? null : h('span', { class: 'faint seg-file' }, m?.displayName || s.media)),
      s.text ? h('div', { class: 'seg-text' }, s.text) : s.description ? h('div', { class: 'seg-text' }, s.description) : h('div', { class: 'seg-text faint' }, (s.hints || []).map(x => ({ 'b-roll-candidate': 'candidato a B-roll', 'has-ambient-audio': 'som ambiente', 'music-like': 'música', 'still-image': 'imagem estática', 'a-roll': 'fala em vídeo', 'voice-over': 'narração' }[x] || x)).join(' · ') || '—'),
      (s.tags?.length || s.role || s.issues?.length) ? h('div', { class: 'seg-tags' },
        s.role ? h('span', { class: 'tagc role' }, s.role) : null,
        (s.tags || []).map(t => h('span', { class: 'tagc' }, t)),
        (s.issues || []).map(t => h('span', { class: 'tagc warn' }, { black_frames: 'quadros pretos', static_image: 'imagem estática', audio_clipping: 'áudio saturado', low_transcript_confidence: 'fala incerta', speech_mostly_silent: 'quase sem som' }[t] || t))) : null),
    s.kind === 'pause' ? null : h('button', { class: 'ib', title: 'Adicionar este trecho no playhead', html: icon('plus', 14), onclick: ev => { ev.stopPropagation(); addSegment(s); } }));
}

export function intelligenceTab() {
  loadIntel();
  const ov = intel.overview;
  if (intel.error && !ov) return [head('Inteligência de Mídia'), h('div', { class: 'note' }, intel.error)];
  if (!ov) return [head('Inteligência de Mídia'), h('div', { class: 'note' }, 'Carregando…')];

  const running = ov.status === 'running';
  const out = [head('Inteligência de Mídia',
    running ? h('button', { class: 'btn sm', onclick: () => api(`/projects/${encodeURIComponent(state.projectId)}/intelligence/analyze`, { method: 'DELETE' }).then(() => loadIntel(true)).catch(e => toast(e.message, true)) }, 'Cancelar')
      : h('button', { class: 'btn sm' + (ov.status === 'ready' ? '' : ' primary'), disabled: !ov.mediaCount, title: 'Analisa apenas o que mudou', onclick: analyze }, ov.status === 'ready' ? 'Reanalisar' : 'Analisar'))];

  if (running && ov.job) {
    out.push(h('div', { class: 'stack' }, h('div', { class: 'note', style: { margin: 0 } }, `${ov.job.step} — ${ov.job.progress}%`), h('div', { class: 'progress' }, h('i', { style: { width: `${ov.job.progress}%` } }))));
  } else {
    const label = { ready: 'Análise em dia', partial: 'Análise parcial', not_analyzed: 'Ainda não analisado', no_media: 'Projeto sem mídia' }[ov.status] || ov.status;
    out.push(h('div', { class: 'status-line' }, h('span', { class: `dot ${ov.status === 'ready' ? 'ok' : 'pend'}` }), `${label} · ${ov.analyzedCount}/${ov.mediaCount} mídias · ${ov.totalSegments} segmentos${ov.taggedSegments ? ` · ${ov.taggedSegments} com tags` : ''}`));
    if (ov.job?.status === 'interrupted') out.push(h('div', { class: 'note' }, 'A última análise foi interrompida. Clique em Analisar para retomar do ponto em que parou.'));
    if (!ov.whisperAvailable && ov.mediaCount) out.push(h('div', { class: 'note' }, 'Transcrição indisponível: Faster-Whisper não está instalado (opcional).'));
  }
  if (!ov.mediaCount) return [...out, h('div', { class: 'note' }, 'Importe gravações na aba Mídia para analisá-las.')];

  out.push(h('div', { class: 'row', style: { margin: '8px 0 6px' } },
    h('select', { class: 'field grow', onchange: e => { intel.media = e.target.value; loadIntel(true); } },
      h('option', { value: '' }, 'Todas as mídias'),
      ov.medias.map(m => h('option', { value: m.mediaName, selected: m.mediaName === intel.media }, `${m.displayName}${m.analysis === 'fresh' ? '' : ' (não analisada)'}`))),
    h('input', { class: 'field grow', placeholder: 'Buscar fala ou tag', value: intel.query, onkeydown: e => { if (e.key === 'Enter') { intel.query = e.target.value.trim(); e.target.blur(); loadIntel(true); } } })));
  out.push(h('div', { class: 'chips' }, [['all', 'Tudo'], ['speech', 'Fala'], ['visual', 'Imagem'], ['tagged', 'Relevantes'], ['silence', 'Silêncios'], ['transcript', 'Transcrição']].map(([id, label]) =>
    chip(label, intel.filter === id, () => { intel.filter = id; loadIntel(true); }))));

  const d = intel.detail;
  if (intel.media && d?.frames?.length && !['silence', 'transcript'].includes(intel.filter)) {
    out.push(h('div', { class: 'storyboard' }, d.frames.slice(0, 24).map(f => h('button', { title: `Ir para ${tc(f.time)}`, onclick: () => goToSource(d.mediaName, f.time) },
      h('img', { loading: 'lazy', src: frameUrl(d.mediaName, f.time, 160) }), h('span', {}, tc(f.time))))));
  }

  if (intel.filter === 'silence') {
    if (!intel.media || !d) out.push(h('div', { class: 'note' }, 'Escolha uma mídia analisada para ver silêncios e pausas.'));
    else {
      const pauses = d.pauses.length ? d.pauses : d.silences.map(s => ({ ...s, type: 'acoustic', suggestedAction: 'keep' }));
      const labels = { mid_sentence: 'no meio da frase', clause: 'entre orações', sentence_boundary: 'entre frases', leading: 'antes da fala', trailing: 'depois da fala', acoustic: 'silêncio' };
      out.push(h('div', { class: 'note', style: { marginTop: 0 } }, `${pauses.length} pausa(s)${d.loudness?.integratedLufs != null ? ` · ${d.loudness.integratedLufs} LUFS` : ''}. "Cortável" indica pausa longa sem função narrativa.`));
      out.push(...pauses.map(p => h('div', { class: 'seg-row slim', onclick: () => goToSource(d.mediaName, p.start, p.end) },
        h('div', { class: 'seg-main' }, h('div', { class: 'seg-meta' }, h('span', {}, `${tc(p.start)} – ${tc(p.end)}`), h('span', { class: 'faint' }, `${p.duration.toFixed(2)}s · ${labels[p.type] || p.type}`))),
        h('span', { class: 'tagc' + (p.suggestedAction === 'trim' ? ' warn' : '') }, p.suggestedAction === 'trim' ? `cortável (−${(p.savesSeconds || 0).toFixed(1)}s)` : p.narrative ? 'narrativa' : 'manter'))));
      if (!pauses.length) out.push(h('div', { class: 'note' }, 'Nenhum silêncio relevante nesta mídia.'));
    }
  } else if (intel.filter === 'transcript') {
    if (!intel.media || !d) out.push(h('div', { class: 'note' }, 'Escolha uma mídia analisada para ler a transcrição.'));
    else if (!d.utterances.length) out.push(h('div', { class: 'note' }, d.transcript?.available === false ? d.transcript.reason : 'Nenhuma fala reconhecida nesta mídia.'));
    else {
      out.push(h('div', { class: 'note', style: { marginTop: 0 } }, `Idioma: ${d.transcript?.language || '—'} · modelo ${d.transcript?.model || '—'}. Clique em uma frase para ir até ela.`));
      out.push(h('div', { class: 'transcript' }, d.utterances.map(u => h('p', { class: u.confidence !== null && u.confidence < 0.55 ? 'unsure' : '', title: u.confidence !== null ? `Confiança ${Math.round(u.confidence * 100)}%` : '', onclick: () => goToSource(d.mediaName, u.start, u.end) }, h('span', {}, tc(u.start)), u.text))));
    }
  } else {
    const list = intel.segments?.segments || [];
    out.push(...list.map(segmentRow));
    if (!list.length) out.push(h('div', { class: 'note' }, ov.status === 'not_analyzed' ? 'Clique em Analisar para gerar os segmentos.' : 'Nenhum segmento com este filtro.'));
    else if (intel.segments.total > list.length) out.push(h('div', { class: 'note' }, `Mostrando ${list.length} de ${intel.segments.total} segmentos. Refine com a busca ou escolha uma mídia.`));
  }
  return out;
}

/* ------------------------------------------------------------------ Produção por Agente */

const PHASES = { empty: 'Sem mídia', analyzing: 'Analisando material', needs_analysis: 'Aguardando análise', needs_plan: 'Aguardando plano', needs_apply: 'Plano pronto para aplicar', rendering: 'Renderizando', needs_review: 'Em revisão', needs_export: 'Pronto para exportar', exported: 'Vídeo exportado' };
const section = (title, ...children) => [h('div', { class: 'lib-head sec' }, h('b', {}, title)), ...children];

export function agentTab() {
  if (agent.projectId !== state.projectId || (!agent.status && !agent.error)) loadAgent();
  const st = agent.status;
  if (agent.error && !st) return [head('Produção por Agente'), h('div', { class: 'note' }, agent.error)];
  if (!st || agent.projectId !== state.projectId) return [head('Produção por Agente'), h('div', { class: 'note' }, 'Carregando…')];

  const out = [head('Produção por Agente'),
    h('div', { class: 'status-line' }, h('span', { class: `dot ${st.phase === 'exported' ? 'ok' : 'pend'}` }), PHASES[st.phase] || st.phase),
    h('div', { class: 'note', style: { marginTop: '4px' } }, st.recentActivity.length ? `Próximo passo sugerido ao agente: ${st.nextSuggestedStep}` : 'Nenhum agente trabalhou neste projeto ainda. Conecte um cliente MCP (stdio ou /mcp) — a edição manual continua funcionando normalmente.')];

  // plano atual
  const plan = agent.plan;
  const sum = st.plans.find(p => p.active);
  out.push(...section('Plano atual'));
  if (!sum) out.push(h('div', { class: 'note', style: { marginTop: 0 } }, 'Nenhum plano criativo armazenado.'));
  else {
    const stLabel = { draft: 'rascunho', validated: 'validado', applied: 'aplicado' }[sum.status] || sum.status;
    out.push(h('div', { class: 'card' },
      h('div', { class: 'card-h' }, h('b', {}, sum.title), h('span', { class: 'tagc' + (sum.status === 'applied' ? ' ok' : '') }, `${stLabel} · rev. ${sum.revision}`)),
      sum.objective ? h('div', { class: 'faint' }, sum.objective) : null,
      plan?.structure?.length ? h('ol', { class: 'beats' }, plan.structure.map(b => {
        const pos = plan.lastValidation?.estimate?.beats?.find(x => x.id === b.id);
        return h('li', { title: b.purpose || '', onclick: pos && sum.status === 'applied' ? () => setPlayhead(pos.start) : null, class: pos && sum.status === 'applied' ? 'go' : '' },
          h('span', {}, b.title || b.role), h('span', { class: 'faint' }, `${b.items.length} trecho(s)${pos ? ` · ${tc(pos.start)}` : ''}`));
      })) : null,
      h('div', { class: 'faint' }, [sum.estimatedDuration ? `Estimado ${fmtDur(sum.estimatedDuration)}` : null, sum.targetDuration ? `meta ${fmtDur(sum.targetDuration)}` : null, `por ${sum.updatedBy} · ${ago(sum.updatedAt)}`].filter(Boolean).join(' · ')),
      sum.valid === false ? h('div', { class: 'tagc warn' }, `${plan?.lastValidation?.errorCount || ''} erro(s) de validação`) : null));
    if (st.plans.length > 1) out.push(h('div', { class: 'note' }, `Outros planos armazenados: ${st.plans.filter(p => !p.active).map(p => p.title).join(', ')}`));
  }

  // render
  out.push(...section('Render'));
  const jobs = st.renders.slice(0, 3);
  if (!jobs.length) out.push(h('div', { class: 'note', style: { marginTop: 0 } }, 'Nenhum render solicitado.'));
  for (const j of jobs) {
    const active = j.status === 'running' || j.status === 'queued';
    out.push(h('div', { class: 'card slim' },
      h('div', { class: 'card-h' }, h('span', {}, `${j.kind === 'preview' ? 'Preview' : 'Exportação'}${j.range ? ` ${tc(j.range.start)}–${tc(j.range.end)}` : ''} · ${j.resolution}`),
        h('span', { class: 'tagc' + (j.status === 'completed' ? ' ok' : j.status === 'failed' || j.status === 'interrupted' ? ' warn' : '') }, { completed: 'concluído', running: `${j.progress}%`, queued: 'na fila', failed: 'falhou', cancelled: 'cancelado', interrupted: 'interrompido' }[j.status] || j.status)),
      active ? h('div', { class: 'progress' }, h('i', { style: { width: `${j.progress}%` } })) : null,
      j.status === 'completed' ? h('a', { class: 'faint', href: `/api/outputs/file?job=${encodeURIComponent(j.id)}`, target: '_blank' }, 'Abrir arquivo') : j.error ? h('div', { class: 'faint' }, j.error) : null));
  }

  // arquivo final
  if (st.finalVideo) {
    out.push(...section('Arquivo exportado'), h('div', { class: 'card slim' },
      h('div', { class: 'card-h' }, h('span', { class: 'seg-file' }, st.finalVideo.fileName), h('span', { class: 'tagc' + (st.finalVideo.matchesCurrentTimeline ? ' ok' : ' warn') }, st.finalVideo.matchesCurrentTimeline ? 'atual' : 'desatualizado')),
      h('div', { class: 'faint' }, `${(st.finalVideo.bytes / 1048576).toFixed(1)} MB · ${ago(st.finalVideo.modifiedAt)}${st.finalVideo.matchesCurrentTimeline ? '' : ' · a timeline mudou depois desta exportação'}`),
      st.finalVideo.downloadUrl ? h('a', { class: 'btn sm', href: st.finalVideo.downloadUrl, target: '_blank', html: `${icon('download', 14)} Baixar` }) : null));
  }

  // revisão
  const rv = st.review;
  out.push(...section('Revisão'));
  out.push(h('div', { class: 'note', style: { marginTop: 0 } }, `${rv.cyclesUsed} de ${rv.maxCycles} ciclo(s) de revisão usados nesta rodada.${rv.lastReport ? ` Última análise (${ago(rv.lastReport.analyzedAt)}): ${rv.lastReport.errors} erro(s), ${rv.lastReport.warnings} aviso(s).` : ''}`));
  const issues = (agent.qa?.issues || []).filter(i => i.severity !== 'info').slice(0, 12);
  if (agent.qa && agent.qa.revision && agent.qa.revision !== st.timeline.revision && issues.length) out.push(h('div', { class: 'note' }, 'A timeline mudou depois desta análise; alguns problemas podem já estar corrigidos.'));
  out.push(...issues.map(i => h('div', { class: 'seg-row slim', title: 'Ir para o problema', onclick: () => { if (i.clipId && state.timeline.clips.some(c => c.id === i.clipId)) select(i.clipId); setPlayhead(i.timeRange?.[0] || 0); } },
    h('span', { class: `dot ${i.severity === 'error' ? 'err' : 'pend'}` }),
    h('div', { class: 'seg-main' }, h('div', { class: 'seg-text' }, i.message), h('div', { class: 'faint' }, `${tc(i.timeRange?.[0] || 0)} · ${i.category || ''}`)))));
  if (agent.qa && !issues.length && rv.lastReport) out.push(h('div', { class: 'note' }, 'Nenhum erro ou aviso na última análise.'));

  // alterações da timeline
  out.push(...section('Alterações na timeline'));
  out.push(h('div', { class: 'note', style: { marginTop: 0 } }, `${st.timeline.revision.replace('revision-', 'Revisão ')} · ${st.timeline.clipCount} clipes · ${fmtDur(st.timeline.duration)}`));
  out.push(...(agent.history || []).slice(0, 6).map(r => h('div', { class: 'log-row' }, h('span', { class: 'faint' }, `#${r.revisionNumber ?? String(r.revision).replace('revision-', '')}`), h('span', { class: 'log-main' }, r.summary || '—'), h('span', { class: 'faint' }, r.updatedBy || ''))));

  // operações MCP
  out.push(...section('Operações MCP recebidas'));
  const acts = st.recentActivity.filter(a => !a.readOnly).slice(0, 14);
  const reads = st.recentActivity.length - st.recentActivity.filter(a => !a.readOnly).length;
  if (!st.recentActivity.length) out.push(h('div', { class: 'note', style: { marginTop: 0 } }, 'Nenhuma operação registrada.'));
  out.push(...acts.map(a => h('div', { class: 'log-row', title: a.error || a.summary || '' }, h('span', { class: `dot ${a.ok ? 'ok' : 'err'}` }), h('span', { class: 'log-main' }, h('code', {}, a.tool), a.error ? ` — ${a.error}` : a.summary ? ` — ${a.summary}` : ''), h('span', { class: 'faint' }, ago(a.ts)))));
  if (reads) out.push(h('div', { class: 'note' }, `Mais ${reads} consulta(s) de leitura recentes${st.recentActivity[0] ? ` · último cliente: ${st.recentActivity[0].client}` : ''}.`));
  return out;
}

export function mountIntelligence() {
  on('project', () => { intel.projectId = null; agent.projectId = null; });
  on('medias', () => { if (state.libraryTab === 'intel' && intel.overview && intel.overview.mediaCount !== state.medias.length) loadIntel(true); });
  on('timeline', () => { if (state.libraryTab === 'agent') loadAgent(); });
  if (!timer) timer = setInterval(tick, 3000);
}

/** Chamado ao abrir uma das abas: busca dados novos. */
export function refreshIntelligenceTab(tab) {
  if (tab === 'intel') loadIntel(true);
  else if (tab === 'agent') loadAgent();
}
