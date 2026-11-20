import {
  state,
  on,
  h,
  toast,
  api,
  apiUrl,
  fmtTime,
  fmtDur,
  fmtBytes,
  fps,
  copyText,
  mediaUrl,
  thumbUrl,
  commit,
  select,
  setPlayhead,
  reloadTimeline,
  mediaByName,
  snapFrame,
  openDesktopSettings,
  desktopOpenPath,
  desktopOpenFile,
  cleanUiErrorMessage,
} from './store.js';
import { directorPanel } from './director.js';
import { productionRunView } from './production-run.js';

const EDITORIAL_TAGS = [
  { id: 'hook', label: 'Hook', tone: 'hook' },
  { id: 'highlight', label: 'Destaque', tone: 'highlight' },
  { id: 'b-roll', label: 'B-Roll', tone: 'broll' },
  { id: 'dead_air', label: 'Silêncio', tone: 'silence' },
  { id: 'filler', label: 'Enchimento', tone: 'filler' },
  { id: 'review', label: 'Revisar', tone: 'review' },
];

const INTEL_FILTERS = [
  { id: 'all', label: 'Todos' },
  { id: 'speech', label: 'Fala' },
  { id: 'silence', label: 'Silêncio' },
  { id: 'highlight', label: 'Destaque' },
  { id: 'hook', label: 'Hook' },
  { id: 'b-roll', label: 'B-Roll' },
  { id: 'review', label: 'Revisar' },
];

const AGENT_TABS = [
  { id: 'overview', label: 'Resumo' },
  { id: 'run', label: 'Produção' },
  { id: 'plan', label: 'Plano' },
  { id: 'activity', label: 'Atividade' },
  { id: 'qa', label: 'Revisão' },
  { id: 'exports', label: 'Vídeos' },
];

const TYPE_META = {
  speech: { label: 'Fala', cls: 'is-speech' },
  visual: { label: 'Cena', cls: 'is-visual' },
  pause: { label: 'Silêncio', cls: 'is-pause' },
  audio: { label: 'Áudio', cls: 'is-audio' },
  image: { label: 'Foto', cls: 'is-image' },
  custom: { label: 'Trecho', cls: 'is-highlight' },
};

const PHASE_LABELS = {
  idle: 'Aguardando início',
  empty: 'Sem mídia',
  analyzing: 'Analisando mídia',
  needs_analysis: 'Aguardando análise',
  needs_plan: 'Aguardando plano',
  needs_apply: 'Aguardando montagem',
  needs_pass: 'Passagens pendentes',
  needs_review: 'Aguardando revisão',
  needs_export: 'Pronto para exportar',
  exported: 'Exportado',
  discovery: 'Análise de mídia',
  analysis: 'Análise de mídia',
  planning: 'Planejamento criativo',
  editing: 'Montagem na timeline',
  qa: 'Revisão de qualidade',
  rendering: 'Renderização final',
  ready: 'Pronto para entrega',
  done: 'Concluído',
};

const TOOL_CATEGORY_RULES = [
  { re: /^(timeline|clip|track|edit|cut|split)/i, id: 'timeline', label: 'Timeline', cls: 'cat-timeline' },
  { re: /^(media|import|asset|project_media)/i, id: 'media', label: 'Mídia', cls: 'cat-media' },
  { re: /^(intel|intelligence|transcri|analy[sz]|segment|tag)/i, id: 'intel', label: 'Inteligência', cls: 'cat-intel' },
  { re: /^(render|export|job|encode)/i, id: 'render', label: 'Render', cls: 'cat-render' },
  { re: /^(qa|review|audit|inspect)/i, id: 'qa', label: 'QA', cls: 'cat-qa' },
  { re: /^(motion|effect|caption|subtitle|transition|text)/i, id: 'motion', label: 'Motion', cls: 'cat-motion' },
  { re: /^(plan|creative|beat|script)/i, id: 'plan', label: 'Plano', cls: 'cat-plan' },
];

const TOOL_LABEL_MAP = {
  creative_plan_create: 'Criar plano criativo',
  creative_plan_update: 'Atualizar plano criativo',
  intelligence_analyze: 'Analisar mídias do projeto',
  intelligence_annotate: 'Atualizar tags editoriais',
  timeline_apply: 'Aplicar edição na timeline',
  timeline_add_clip: 'Adicionar clipe à timeline',
  qa_review: 'Executar revisão QA',
  render_start: 'Iniciar renderização',
  export_video: 'Exportar vídeo final',
};

const intel = {
  projectId: null,
  selectedMedia: 'all',
  filter: 'all',
  query: '',
  overview: null,
  segments: [],
  segmentsTruncated: false,
  mediaCache: new Map(),
  expandedSegs: new Set(),
  tagMenuSegId: null,
  transcriptOpen: false,
  loading: false,
  busy: false,
  error: null,
  pollTimer: null,
};

const agent = {
  projectId: null,
  subTab: 'overview',
  status: null,
  plans: [],
  activePlan: null,
  jobs: [],
  expandedActivity: new Set(),
  loading: false,
  runningQa: false,
  error: null,
  pollTimer: null,
};

let panelExpanded = false;
let intelHost = null;
let agentHost = null;
let intelRefs = null;
let listenersMounted = false;
let intelLoadSeq = 0;
let agentLoadSeq = 0;

function svgIcon(paths, size = 14) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('width', String(size));
  el.setAttribute('height', String(size));
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('fill', 'none');
  el.setAttribute('stroke', 'currentColor');
  el.setAttribute('stroke-width', '2');
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = paths;
  return el;
}

const SVG = {
  expand: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>',
  collapse: '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  play: '<polygon points="5 3 19 12 5 21 5 3"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  film: '<rect x="2" y="2" width="20" height="20" rx="2"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  chevronDown: '<polyline points="6 9 12 15 18 9"/>',
  chevronRight: '<polyline points="9 18 15 12 9 6"/>',
  tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>',
  spark: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
};

// replaceChildren converte null em texto "null"; filtra nós vazios antes de inserir.
function setKids(el, ...nodes) {
  el.replaceChildren(...nodes.flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
}

function pidPath() {
  return encodeURIComponent(state.projectId || '');
}

function projectMedias() {
  return Array.isArray(state.medias) ? state.medias : [];
}

function cleanError(err) {
  return cleanUiErrorMessage(err, 'Ocorreu um erro inesperado na operação.');
}

function setPanelExpanded(next) {
  panelExpanded = Boolean(next);
  document.querySelector('.library')?.classList.toggle('expanded', panelExpanded);
  document.querySelectorAll('.intel-expand-btn').forEach((btn) => {
    setKids(btn, 
      svgIcon(panelExpanded ? SVG.collapse : SVG.expand, 13),
      h('span', {}, panelExpanded ? 'Recolher painel' : 'Expandir painel'),
    );
    btn.setAttribute('aria-expanded', String(panelExpanded));
    btn.title = panelExpanded ? 'Recolher painel lateral' : 'Expandir painel lateral';
  });
}

function makeExpandButton() {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn sm intel-expand-btn',
      'aria-expanded': String(panelExpanded),
      title: panelExpanded ? 'Recolher painel lateral' : 'Expandir painel lateral',
      onclick: () => setPanelExpanded(!panelExpanded),
    },
    svgIcon(panelExpanded ? SVG.collapse : SVG.expand, 13),
    h('span', {}, panelExpanded ? 'Recolher painel' : 'Expandir painel'),
  );
}

function clearPoll(which) {
  if (which === 'intel' && intel.pollTimer) {
    clearTimeout(intel.pollTimer);
    intel.pollTimer = null;
  }
  if (which === 'agent' && agent.pollTimer) {
    clearTimeout(agent.pollTimer);
    agent.pollTimer = null;
  }
}

function syncProjectCaches() {
  const pid = state.projectId || null;
  if (intel.projectId !== pid) {
    clearPoll('intel');
    intel.projectId = pid;
    intel.selectedMedia = 'all';
    intel.filter = 'all';
    intel.query = '';
    intel.overview = null;
    intel.segments = [];
    intel.segmentsTruncated = false;
    intel.mediaCache.clear();
    intel.expandedSegs.clear();
    intel.tagMenuSegId = null;
    intel.error = null;
    setPanelExpanded(false);
  }
  if (agent.projectId !== pid) {
    clearPoll('agent');
    agent.projectId = pid;
    agent.subTab = 'overview';
    agent.status = null;
    agent.plans = [];
    agent.activePlan = null;
    agent.jobs = [];
    agent.expandedActivity.clear();
    agent.error = null;
  }
}

function fmtTc(sec) {
  const s = Math.max(0, Number(sec) || 0);
  return fmtTime(s, fps());
}

function fmtRelTime(iso) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 10) return 'agora';
  if (diffSec < 60) return `${diffSec}s atrás`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m atrás`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h atrás`;
  return new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

function segHasTag(seg, tagId) {
  const tags = Array.isArray(seg?.tags) ? seg.tags : [];
  return tags.some((t) => String(t).toLowerCase() === tagId.toLowerCase());
}

function resolveSegmentThumbUrl(seg) {
  const pid = pidPath();
  if (!pid || !seg?.media) return null;
  const m = mediaByName(seg.media);
  if (m?.kind === 'audio' || seg.kind === 'audio') return null;
  if (m?.kind === 'image' || seg.kind === 'image') return mediaUrl(seg.media, true);
  if (Number.isFinite(Number(seg?.start))) {
    const mid = Number(seg.start) + Math.min(Number(seg.duration) || 0, 1.5) * 0.35;
    return apiUrl(`/projects/${pid}/intelligence/frame?media=${encodeURIComponent(seg.media)}&t=${mid.toFixed(2)}&w=320`);
  }
  return m ? thumbUrl(seg.media) : null;
}

function resolveFrameThumbUrl(mediaName, frame) {
  const pid = pidPath();
  if (!pid || !mediaName) return null;
  const t = Number(frame?.time ?? frame?.t ?? frame?.start ?? 0);
  if (Number.isFinite(t)) {
    return apiUrl(`/projects/${pid}/intelligence/frame?media=${encodeURIComponent(mediaName)}&t=${t.toFixed(2)}&w=240`);
  }
  return thumbUrl(mediaName);
}

function seekToMediaTime(mediaName, mediaTime) {
  const t = Math.max(0, Number(mediaTime) || 0);
  const clips = state.timeline?.clips || [];
  let timelinePos = null;
  for (const clip of clips) {
    if ((clip.mediaName || clip.media) !== mediaName) continue;
    const inPt = Number(clip.inPoint ?? 0);
    const speed = Math.max(0.1, Number(clip.speed) || 1);
    const dur = Number(clip.duration ?? 0);
    const outPt = Number(clip.outPoint ?? inPt + dur * speed);
    if (t >= inPt - 0.15 && t <= outPt + 0.15) {
      timelinePos = Number(clip.start || 0) + Math.max(0, t - inPt) / speed;
      break;
    }
  }
  const target = timelinePos !== null ? timelinePos : t;
  setPlayhead(snapFrame(target));
}

async function addSegmentToTimeline(seg) {
  if (!seg?.media || !state.timeline) return;
  const mediaItem = mediaByName(seg.media);
  const dur = Math.max(0.2, Number(seg.duration ?? (Number(seg.end) - Number(seg.start))) || 1);
  const srcIn = Math.max(0, Number(seg.start) || 0);
  const isAudio = mediaItem?.kind === 'audio' || seg.kind === 'audio';
  const isImage = mediaItem?.kind === 'image' || seg.kind === 'image';
  const tracks = state.timeline.tracks || [];
  const ops = [];

  let track = isAudio
    ? tracks.find((t) => t.type === 'audio' && !t.locked)
    : (isImage
        ? (tracks.find((t) => t.type === 'overlay' && !t.locked) || tracks.find((t) => t.type === 'video' && !t.locked))
        : (tracks.find((t) => t.role === 'main' && !t.locked) || tracks.find((t) => t.type === 'video' && !t.locked)));

  if (!track) {
    const type = isAudio ? 'audio' : isImage ? 'overlay' : 'video';
    const trackId = `${type[0]}${Date.now().toString(36)}`;
    ops.push({ type: 'addTrack', trackId, trackType: type, name: isAudio ? 'Áudio' : isImage ? 'Sobreposição' : 'Vídeo' });
    track = { id: trackId };
  }

  const startAt = snapFrame(Math.max(0, Number(state.playhead) || 0));
  ops.push({
    type: 'addClip',
    trackId: track.id,
    mediaName: seg.media,
    label: seg.text ? seg.text.slice(0, 48) : (mediaItem?.displayName || seg.media),
    start: startAt,
    duration: dur,
    inPoint: isImage ? 0 : srcIn,
  });

  try {
    const before = new Set((state.timeline.clips || []).map((c) => c.id));
    const tl = await commit(ops, `Adicionar trecho (${seg.media})`);
    const added = tl?.clips?.find((c) => !before.has(c.id));
    if (added) select(added.id);
    toast(`Trecho adicionado em ${fmtTc(startAt)}`);
  } catch (err) {
    toast(cleanError(err), 'err');
  }
}

/* ============================================================================
 * 1. INTELIGÊNCIA DE MÍDIA
 * ========================================================================== */

function segmentMatchesFilter(seg, filterId) {
  if (!seg) return false;
  switch (filterId) {
    case 'all':
      return true;
    case 'speech':
      return seg.kind === 'speech';
    case 'silence':
      return seg.kind === 'pause' || segHasTag(seg, 'dead_air') || segHasTag(seg, 'silence');
    case 'highlight':
      return segHasTag(seg, 'highlight') || segHasTag(seg, 'destaque') || Number(seg.rating) >= 4;
    case 'hook':
      return segHasTag(seg, 'hook');
    case 'b-roll':
      return segHasTag(seg, 'b-roll') || segHasTag(seg, 'broll');
    case 'review':
      return segHasTag(seg, 'review') || segHasTag(seg, 'revisar') || (Array.isArray(seg.issues) && seg.issues.length > 0);
    default:
      return true;
  }
}

function segmentMatchesQuery(seg, q) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return true;
  const hay = [
    seg.text,
    seg.description,
    seg.media,
    seg.role,
    seg.narrative,
    seg.suggestedAction,
    fmtTc(seg.start),
    ...(Array.isArray(seg.tags) ? seg.tags : []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(needle);
}

function computeIntelCounts(segs) {
  const filterCounts = {};
  for (const f of INTEL_FILTERS) {
    filterCounts[f.id] = segs.filter((s) => segmentMatchesFilter(s, f.id)).length;
  }
  return {
    total: segs.length,
    speech: filterCounts.speech || 0,
    silence: filterCounts.silence || 0,
    highlight: filterCounts.highlight || 0,
    filterCounts,
  };
}

function resolveIntelStatusInfo() {
  const ov = intel.overview;
  const mediaList = projectMedias();
  if (intel.loading && !ov) return { cls: 'is-idle', label: 'Carregando…' };
  if (!mediaList.length) return { cls: 'is-idle', label: 'Sem mídia' };
  if (ov?.running) return { cls: 'is-running', label: 'Analisando…' };
  if (intel.selectedMedia !== 'all') {
    const item = ov?.media?.find((m) => m.name === intel.selectedMedia);
    if (item?.status === 'error' || item?.error) return { cls: 'is-error', label: 'Erro' };
    if (item?.status === 'ready') return { cls: 'is-ready', label: 'Pronta' };
    if (item?.status === 'running') return { cls: 'is-running', label: 'Analisando…' };
    return { cls: 'is-idle', label: 'Não analisada' };
  }
  if (ov?.error && !ov?.analyzedMedia) return { cls: 'is-error', label: 'Erro' };
  if (ov?.status === 'error') return { cls: 'is-error', label: 'Erro' };
  if (ov?.status === 'ready' || (ov?.analyzedMedia > 0 && ov?.analyzedMedia >= (ov?.totalMedia || mediaList.length))) {
    return { cls: 'is-ready', label: 'Pronta' };
  }
  if (ov?.analyzedMedia > 0) return { cls: 'is-partial', label: 'Parcial' };
  return { cls: 'is-idle', label: 'Não analisada' };
}

function highlightTextFragment(text, query) {
  const raw = String(text || '');
  const q = String(query || '').trim();
  const frag = document.createDocumentFragment();
  if (!q) {
    frag.appendChild(document.createTextNode(raw));
    return frag;
  }
  const lower = raw.toLowerCase();
  const qLower = q.toLowerCase();
  let pos = 0;
  let idx = lower.indexOf(qLower, pos);
  while (idx !== -1) {
    if (idx > pos) frag.appendChild(document.createTextNode(raw.slice(pos, idx)));
    frag.appendChild(h('mark', { class: 'intel-hl' }, raw.slice(idx, idx + q.length)));
    pos = idx + q.length;
    idx = lower.indexOf(qLower, pos);
  }
  if (pos < raw.length) frag.appendChild(document.createTextNode(raw.slice(pos)));
  return frag;
}

function fullTextForSegment(seg) {
  if (seg.text) {
    const detail = intel.mediaCache.get(seg.media);
    const utt = detail?.utterances?.find((u) => Math.abs(Number(u.start) - Number(seg.start)) < 0.25 && String(u.text || '').length >= String(seg.text).length);
    return utt?.text || seg.text;
  }
  if (seg.description) return seg.description;
  if (seg.kind === 'pause') {
    const durStr = fmtDur(seg.duration || 0);
    const hint = seg.suggestedAction ? ` · Sugestão: ${seg.suggestedAction}` : '';
    return `Silêncio de ${durStr}${hint}`;
  }
  return seg.role || 'Segmento detectado';
}

function getStoryboardFrames() {
  if (intel.selectedMedia === 'all') return [];
  const mediaItem = mediaByName(intel.selectedMedia);
  if (mediaItem && mediaItem.kind !== 'video') return [];
  const detail = intel.mediaCache.get(intel.selectedMedia);
  const rawFrames = Array.isArray(detail?.frames) && detail.frames.length
    ? detail.frames
    : (Array.isArray(detail?.scenes) ? detail.scenes.map((sc) => ({ time: sc.start })) : []);
  if (rawFrames.length) {
    const maxFrames = 14;
    const step = Math.max(1, Math.ceil(rawFrames.length / maxFrames));
    const sampled = [];
    for (let i = 0; i < rawFrames.length; i += step) {
      const f = rawFrames[i];
      const t = Number(f?.time ?? f?.t ?? f?.start ?? 0);
      sampled.push({ time: t, thumbUrl: resolveFrameThumbUrl(intel.selectedMedia, f) });
    }
    return sampled;
  }
  return intel.segments
    .filter((s) => s.media === intel.selectedMedia && s.kind !== 'pause')
    .slice(0, 12)
    .map((s) => ({ time: Number(s.start) || 0, thumbUrl: resolveSegmentThumbUrl(s) }));
}

function collectTranscriptEntries() {
  const list = [];
  if (intel.selectedMedia !== 'all') {
    const detail = intel.mediaCache.get(intel.selectedMedia);
    const utts = Array.isArray(detail?.utterances) ? detail.utterances : [];
    if (utts.length) {
      for (const u of utts) {
        const text = String(u.text || '').trim();
        if (text) list.push({ media: intel.selectedMedia, start: Number(u.start) || 0, end: Number(u.end) || 0, text });
      }
      return list;
    }
  }
  for (const s of intel.segments) {
    if (s.kind !== 'speech' || !s.text) continue;
    const detail = intel.mediaCache.get(s.media);
    const matched = detail?.utterances?.find((u) => Math.abs(Number(u.start) - Number(s.start)) < 0.25);
    const text = String(matched?.text || s.text || '').trim();
    if (text) list.push({ media: s.media, start: Number(s.start) || 0, end: Number(s.end) || 0, text });
  }
  return list;
}

async function loadIntel(silent = false) {
  syncProjectCaches();
  const pid = state.projectId;
  if (!pid) return;
  const seq = ++intelLoadSeq;
  if (!silent) {
    intel.loading = true;
    intel.error = null;
    renderIntelView();
  }
  try {
    const base = `/projects/${pidPath()}/intelligence`;
    const ov = await api(base);
    if (seq !== intelLoadSeq) return;
    intel.overview = ov;

    const mediaFilter = intel.selectedMedia !== 'all' ? `&media=${encodeURIComponent(intel.selectedMedia)}` : '';
    const allSegs = [];
    let offset = 0;
    let truncated = false;
    for (let page = 0; page < 3; page++) {
      const res = await api(`${base}/segments?pauses=1&limit=200&offset=${offset}${mediaFilter}`);
      if (seq !== intelLoadSeq) return;
      const batch = Array.isArray(res?.segments) ? res.segments : [];
      allSegs.push(...batch);
      if (res?.nextOffset == null || batch.length === 0) {
        truncated = false;
        break;
      }
      offset = res.nextOffset;
      truncated = true;
    }
    intel.segments = allSegs;
    intel.segmentsTruncated = truncated;

    if (intel.selectedMedia !== 'all') {
      const mediaDetail = await api(`${base}/media?media=${encodeURIComponent(intel.selectedMedia)}`).catch(() => null);
      if (seq !== intelLoadSeq) return;
      if (mediaDetail) intel.mediaCache.set(intel.selectedMedia, mediaDetail);
    }

    intel.loading = false;
    intel.error = null;
    if (ov?.running) {
      clearPoll('intel');
      intel.pollTimer = setTimeout(() => loadIntel(true), 2000);
    } else {
      clearPoll('intel');
    }
  } catch (err) {
    if (seq !== intelLoadSeq) return;
    intel.loading = false;
    intel.error = cleanError(err);
    clearPoll('intel');
  }
  renderIntelView();
}

async function startIntelAnalysis() {
  if (!state.projectId || intel.busy) return;
  const targetAll = intel.selectedMedia === 'all';
  const statusInfo = resolveIntelStatusInfo();
  const force = statusInfo.cls === 'is-ready' || statusInfo.cls === 'is-partial';
  intel.busy = true;
  intel.error = null;
  renderIntelView();
  try {
    await api(`/projects/${pidPath()}/intelligence/analyze`, {
      method: 'POST',
      json: {
        ...(targetAll ? {} : { mediaNames: [intel.selectedMedia] }),
        force,
        transcribe: true,
        client: 'web-ui',
      },
    });
    toast(targetAll ? 'Análise de mídia iniciada' : `Analisando ${intel.selectedMedia}`);
    await loadIntel(true);
  } catch (err) {
    intel.error = cleanError(err);
    toast(intel.error, true);
  } finally {
    intel.busy = false;
    renderIntelView();
  }
}

async function cancelIntelAnalysis() {
  if (!state.projectId) return;
  try {
    await api(`/projects/${pidPath()}/intelligence/analyze`, { method: 'DELETE' });
    toast('Análise cancelada');
    await loadIntel(true);
  } catch (err) {
    toast(cleanError(err), true);
  }
}

async function toggleSegmentTag(seg, tagId) {
  if (!state.projectId || !seg?.id) {
    toast('Este trecho não possui ID persistido para receber tags.', true);
    return;
  }
  const prevTags = Array.isArray(seg.tags) ? [...seg.tags] : [];
  const exists = prevTags.some((t) => String(t).toLowerCase() === tagId.toLowerCase());
  const nextTags = exists
    ? prevTags.filter((t) => String(t).toLowerCase() !== tagId.toLowerCase())
    : [...prevTags, tagId];
  seg.tags = nextTags;
  renderIntelDynamic();
  try {
    await api(`/projects/${pidPath()}/intelligence/tags`, {
      method: 'POST',
      json: { segments: [{ id: seg.id, tags: nextTags }] },
    });
  } catch (err) {
    seg.tags = prevTags;
    renderIntelDynamic();
    toast(cleanError(err), true);
  }
}

function buildIntelThumb(seg) {
  const thumb = resolveSegmentThumbUrl(seg);
  const wrap = h('div', {
    class: 'intel-seg-thumb',
    title: 'Ir para este trecho',
    onclick: () => seekToMediaTime(seg.media, seg.start),
  });
  if (thumb) {
    const img = h('img', {
      src: thumb,
      alt: seg.media || 'Preview do trecho',
      loading: 'lazy',
      onerror: () => {
        img.remove();
        wrap.prepend(h('div', { class: 'intel-thumb-empty' }, svgIcon(SVG.film, 16)));
      },
    });
    wrap.appendChild(img);
  } else {
    wrap.appendChild(h('div', { class: 'intel-thumb-empty' }, svgIcon(SVG.film, 16)));
  }
  wrap.appendChild(h('span', { class: 'intel-seg-dur' }, fmtDur(seg.duration ?? Math.max(0, (seg.end || 0) - (seg.start || 0)))));
  return wrap;
}

function buildSegmentCard(seg) {
  const typeInfo = TYPE_META[seg.kind] || { label: seg.kind || 'Trecho', cls: 'is-visual' };
  const isExpanded = intel.expandedSegs.has(seg.id);
  const fullText = fullTextForSegment(seg);
  const canExpand = fullText.length > 105;
  const menuOpen = intel.tagMenuSegId === seg.id;
  const segTags = Array.isArray(seg.tags) ? seg.tags : [];

  const textNode = h('div', {
    class: `intel-seg-text${canExpand ? ' is-clamped' : ''}${isExpanded ? ' is-expanded' : ''}`,
    title: canExpand ? (isExpanded ? 'Recolher texto' : 'Clique para ver texto completo') : undefined,
    onclick: canExpand
      ? () => {
          if (intel.expandedSegs.has(seg.id)) intel.expandedSegs.delete(seg.id);
          else intel.expandedSegs.add(seg.id);
          renderIntelDynamic();
        }
      : undefined,
  });
  textNode.appendChild(highlightTextFragment(fullText, intel.query));

  const tagsRow = h('div', { class: 'intel-tags-row' });
  for (const tagRaw of segTags) {
    const meta = EDITORIAL_TAGS.find((t) => t.id === String(tagRaw).toLowerCase());
    const tone = meta ? meta.tone : 'custom';
    const label = meta ? meta.label : tagRaw;
    tagsRow.appendChild(
      h(
        'span',
        { class: `intel-tag-pill tone-${tone}` },
        h('span', {}, label),
        seg.id
          ? h(
              'button',
              {
                type: 'button',
                class: 'intel-tag-remove',
                title: `Remover tag ${label}`,
                onclick: (e) => {
                  e.stopPropagation();
                  toggleSegmentTag(seg, String(tagRaw));
                },
              },
              '×',
            )
          : null,
      ),
    );
  }
  if (seg.id) {
    tagsRow.appendChild(
      h(
        'button',
        {
          type: 'button',
          class: `intel-tag-add-btn${menuOpen ? ' on' : ''}`,
          onclick: (e) => {
            e.stopPropagation();
            intel.tagMenuSegId = menuOpen ? null : seg.id;
            renderIntelDynamic();
          },
        },
        svgIcon(SVG.tag, 11),
        h('span', {}, '+ Tag'),
      ),
    );
  }

  let tagMenu = null;
  if (menuOpen && seg.id) {
    tagMenu = h(
      'div',
      { class: 'intel-tag-menu' },
      ...EDITORIAL_TAGS.map((opt) => {
        const active = segHasTag(seg, opt.id);
        return h(
          'button',
          {
            type: 'button',
            class: `intel-tag-opt tone-${opt.tone}${active ? ' on' : ''}`,
            onclick: (e) => {
              e.stopPropagation();
              toggleSegmentTag(seg, opt.id);
            },
          },
          h('span', {}, `${active ? '✓ ' : '+ '}${opt.label}`),
        );
      }),
    );
  }

  return h(
    'article',
    { class: `intel-seg-card${isExpanded ? ' is-expanded' : ''}` },
    h(
      'div',
      { class: 'intel-seg-main' },
      buildIntelThumb(seg),
      h(
        'div',
        { class: 'intel-seg-content' },
        h(
          'div',
          { class: 'intel-seg-head' },
          h('span', { class: `intel-type-badge ${typeInfo.cls}` }, typeInfo.label),
          h(
            'button',
            {
              type: 'button',
              class: 'intel-seg-time',
              title: 'Ir para o ponto inicial',
              onclick: () => seekToMediaTime(seg.media, seg.start),
            },
            `${fmtTc(seg.start)} → ${fmtTc(seg.end)}`,
          ),
          h('span', { class: 'intel-seg-file', title: seg.media || '' }, seg.media || '—'),
        ),
        textNode,
      ),
    ),
    tagsRow,
    tagMenu,
    h(
      'div',
      { class: 'intel-seg-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm intel-act-btn',
          onclick: () => seekToMediaTime(seg.media, seg.start),
        },
        svgIcon(SVG.play, 11),
        h('span', {}, 'Ir para trecho'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm primary intel-act-btn is-primary',
          onclick: () => addSegmentToTimeline(seg),
        },
        svgIcon(SVG.plus, 11),
        h('span', {}, 'Timeline'),
      ),
    ),
  );
}

function renderIntelHeaderAndStatus() {
  if (!intelRefs) return;
  const mediaList = projectMedias();
  const ov = intel.overview;
  const counts = computeIntelCounts(intel.segments);
  const statusInfo = resolveIntelStatusInfo();
  const running = Boolean(ov?.running);

  const sel = intelRefs.mediaSelect;
  if (sel) {
    const opts = [h('option', { value: 'all' }, `Todas as mídias (${mediaList.length})`)];
    for (const m of mediaList) {
      const mOv = ov?.media?.find((x) => x.name === m.name);
      const tag = mOv?.status === 'ready' ? ' · pronta' : (mOv?.status === 'running' ? ' · analisando' : (mOv?.status === 'error' ? ' · erro' : ''));
      opts.push(h('option', { value: m.name }, `${m.displayName || m.name}${tag}`));
    }
    setKids(sel, ...opts);
    const hasCur = intel.selectedMedia === 'all' || mediaList.some((m) => m.name === intel.selectedMedia);
    if (!hasCur) intel.selectedMedia = 'all';
    sel.value = intel.selectedMedia;
  }

  const analyzeBtn = intelRefs.analyzeBtn;
  if (analyzeBtn) {
    const isReanalyze = statusInfo.cls === 'is-ready' || statusInfo.cls === 'is-partial';
    analyzeBtn.disabled = intel.busy || running || mediaList.length === 0;
    analyzeBtn.textContent = running || intel.busy ? 'Analisando…' : (isReanalyze ? 'Reanalisar' : 'Analisar mídia');
  }
  if (intelRefs.cancelBtn) intelRefs.cancelBtn.hidden = !running;

  const prog = ov?.progress || {};
  const pct = Math.max(0, Math.min(100, Math.round(
    Number.isFinite(Number(prog.percent))
      ? Number(prog.percent)
      : (prog.total > 0 ? (Number(prog.done || 0) / Number(prog.total)) * 100 : 12),
  )));
  const selectedMediaErr = intel.selectedMedia !== 'all'
    ? ov?.media?.find((m) => m.name === intel.selectedMedia)?.error
    : null;
  const errMsg = intel.error || selectedMediaErr || (statusInfo.cls === 'is-error' ? ov?.error : null);

  setKids(intelRefs.statusBar, 
    h(
      'div',
      { class: 'intel-status-row' },
      h('span', { class: `intel-status-pill ${statusInfo.cls}` }, statusInfo.label),
      h(
        'div',
        { class: 'intel-counters' },
        // só o que existe: contadores zerados não ocupam a linha
        ...[[counts.total, 'segmentos'], [counts.speech, 'falas'], [counts.silence, 'silêncios'], [counts.highlight, 'destaques']]
          .filter(([n]) => n > 0).map(([n, label]) => h('span', { class: 'intel-counter' }, h('b', {}, String(n)), label)),
      ),
    ),
    running
      ? h(
          'div',
          { class: 'intel-progress-wrap' },
          h(
            'div',
            { class: 'intel-progress-meta' },
            h('span', {}, `${prog.currentMedia ? `${prog.currentMedia} · ` : ''}${prog.stage || 'Processando mídia…'}`),
            h('span', { class: 'mono' }, `${pct}%`),
          ),
          h('div', { class: 'intel-progress-bar' }, h('div', { class: 'intel-progress-fill', style: `width:${pct}%` })),
        )
      : null,
    errMsg ? h('div', { class: 'intel-error-banner' }, cleanError(errMsg)) : null,
  );
}

function renderIntelDynamic() {
  if (!intelRefs) return;
  const counts = computeIntelCounts(intel.segments);

  // sem análise não há o que filtrar nem buscar: a barra só aparece quando existem trechos
  const hasSegments = intel.segments.length > 0;
  intelRefs.chips.hidden = !hasSegments;
  if (intelRefs.filterBar) intelRefs.filterBar.hidden = !hasSegments && !intel.query;
  setKids(intelRefs.chips,
    ...INTEL_FILTERS.filter((f) => f.id === 'all' || f.id === intel.filter || (counts.filterCounts[f.id] ?? 0) > 0).map((f) => {
      const cnt = counts.filterCounts[f.id] ?? 0;
      return h(
        'button',
        {
          type: 'button',
          class: `intel-chip${intel.filter === f.id ? ' on' : ''}${cnt ? '' : ' is-zero'}`,
          onclick: () => {
            intel.filter = f.id;
            renderIntelDynamic();
          },
        },
        h('span', {}, f.label),
        h('span', { class: 'intel-chip-count' }, String(cnt)),
      );
    }),
  );

  if (intelRefs.searchClear) intelRefs.searchClear.hidden = !intel.query;

  const sbFrames = getStoryboardFrames();
  if (sbFrames.length) {
    intelRefs.storyboard.hidden = false;
    setKids(intelRefs.storyboard, 
      h('div', { class: 'intel-sb-head' }, h('span', {}, `Storyboard · ${intel.selectedMedia}`), h('span', { class: 'muted' }, `${sbFrames.length} quadros`)),
      h(
        'div',
        { class: 'intel-sb-strip' },
        ...sbFrames.map((f) => {
          const thumbEl = h('div', { class: 'intel-sb-thumb' });
          if (f.thumbUrl) {
            const img = h('img', {
              src: f.thumbUrl,
              alt: fmtTc(f.time),
              loading: 'lazy',
              onerror: () => {
                img.remove();
                thumbEl.appendChild(h('div', { class: 'intel-thumb-empty' }, svgIcon(SVG.film, 13)));
              },
            });
            thumbEl.appendChild(img);
          } else {
            thumbEl.appendChild(h('div', { class: 'intel-thumb-empty' }, svgIcon(SVG.film, 13)));
          }
          return h(
            'button',
            {
              type: 'button',
              class: 'intel-sb-frame',
              title: `Ir para ${fmtTc(f.time)}`,
              onclick: () => seekToMediaTime(intel.selectedMedia, f.time),
            },
            thumbEl,
            h('span', { class: 'intel-sb-time' }, fmtTc(f.time)),
          );
        }),
      ),
    );
  } else {
    intelRefs.storyboard.hidden = true;
    intelRefs.storyboard.replaceChildren();
  }

  const filtered = intel.segments.filter(
    (s) => segmentMatchesFilter(s, intel.filter) && segmentMatchesQuery(s, intel.query),
  );
  if (!filtered.length) {
    const emptyMsg = intel.loading
      ? 'Carregando análise de mídia…'
      : (intel.segments.length
          ? 'Nenhum trecho encontrado.'
          : (projectMedias().length
              ? 'Analise a mídia para ver falas, cenas e silêncios.'
              : 'Adicione mídia ao projeto para analisar.'));
    setKids(intelRefs.results, h('div', { class: 'intel-empty' }, emptyMsg));
  } else {
    setKids(intelRefs.results, 
      h('div', { class: 'intel-seg-list' }, ...filtered.map(buildSegmentCard)),
    );
  }

  const allEntries = collectTranscriptEntries();
  const txEntries = intel.query
    ? allEntries.filter((e) => e.text.toLowerCase().includes(intel.query.trim().toLowerCase()) || e.media.toLowerCase().includes(intel.query.trim().toLowerCase()))
    : allEntries;
  const playhead = Number(state.playhead) || 0;

  intelRefs.transcriptSec.hidden = allEntries.length === 0;
  setKids(intelRefs.transcriptSec,
    h(
      'div',
      { class: 'intel-transcript-head' },
      h(
        'button',
        {
          type: 'button',
          class: 'intel-transcript-toggle',
          onclick: () => {
            intel.transcriptOpen = !intel.transcriptOpen;
            renderIntelDynamic();
          },
        },
        svgIcon(intel.transcriptOpen ? SVG.chevronDown : SVG.chevronRight, 13),
        h('span', {}, `Transcrição (${txEntries.length})`),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm intel-copy-btn',
          disabled: allEntries.length === 0,
          onclick: () => {
            const payload = allEntries
              .map((e) => `[${fmtTc(e.start)}]${intel.selectedMedia === 'all' ? ` (${e.media})` : ''} ${e.text}`)
              .join('\n');
            copyText(payload, 'Transcrição copiada');
          },
        },
        svgIcon(SVG.copy, 12),
        h('span', {}, 'Copiar'),
      ),
    ),
    intel.transcriptOpen
      ? h(
          'div',
          { class: 'intel-transcript-body' },
          ...(txEntries.length
            ? txEntries.map((e) => {
                const isCur = playhead >= e.start && playhead <= e.end;
                const lineText = h('span', { class: 'intel-tx-text' });
                lineText.appendChild(highlightTextFragment(e.text, intel.query));
                return h(
                  'div',
                  { class: `intel-tx-line${isCur ? ' is-current' : ''}`, dataset: { start: String(e.start), end: String(e.end) } },
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'intel-tx-time',
                      onclick: () => seekToMediaTime(e.media, e.start),
                    },
                    fmtTc(e.start),
                  ),
                  intel.selectedMedia === 'all' ? h('span', { class: 'intel-tx-media' }, e.media) : null,
                  lineText,
                  h('button', {class:'btn sm', title:'Corrigir palavras preservando os tempos', onclick: async () => {
                    const find = prompt('Palavra ou expressão a corrigir:', e.text); if (!find) return;
                    const replace = prompt('Texto correto:', find); if (!replace || replace === find) return;
                    try {
                      const result = await api(`/projects/${state.projectId}/intelligence/correct-transcript`, {json:{mediaName:e.media,corrections:[{find,replace,near:e.start}],expectedRevision:state.timeline.revision}});
                      if (!result.ok) throw new Error((result.errors || []).map(e=>e.message).join('; ') || 'Correção não aplicada');
                      await reloadTimeline(true); await loadIntel(true); toast(`Transcrição corrigida; ${result.captions?.updated || 0} legenda(s) atualizada(s)`);
                    } catch (err) { toast(err.message, true); }
                  }}, 'Corrigir'),
                );
              })
            : [h('div', { class: 'intel-empty' }, allEntries.length ? 'Nenhuma fala corresponde à busca.' : 'Nenhuma transcrição disponível ainda.')]),
        )
      : null,
  );
}

function buildIntelScaffold() {
  const mediaSelect = h('select', {
    class: 'field intel-media-select',
    onchange: (e) => {
      intel.selectedMedia = e.target.value;
      intel.tagMenuSegId = null;
      loadIntel(false);
    },
  });
  const analyzeBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn sm primary intel-analyze-btn',
      onclick: startIntelAnalysis,
    },
    'Analisar mídia',
  );
  const cancelBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn sm intel-cancel-btn',
      hidden: true,
      onclick: cancelIntelAnalysis,
    },
    'Cancelar',
  );
  const statusBar = h('div', { class: 'intel-status-bar' });
  const searchClear = h(
    'button',
    {
      type: 'button',
      class: 'intel-search-clear',
      hidden: !intel.query,
      title: 'Limpar busca',
      onclick: () => {
        intel.query = '';
        if (intelRefs?.searchInput) {
          intelRefs.searchInput.value = '';
          intelRefs.searchInput.focus();
        }
        renderIntelDynamic();
      },
    },
    svgIcon(SVG.close, 12),
  );
  const searchInput = h('input', {
    type: 'text',
    class: 'field intel-search-input',
    placeholder: 'Buscar',
    'aria-label': 'Buscar falas, cenas, tags ou arquivos',
    value: intel.query,
    oninput: (e) => {
      intel.query = e.target.value;
      renderIntelDynamic();
    },
  });
  const chips = h('div', { class: 'intel-chips' });
  const storyboard = h('div', { class: 'intel-storyboard', hidden: true });
  const results = h('div', { class: 'intel-results' });
  const transcriptSec = h('div', { class: 'intel-transcript-sec' });

  const root = h(
    'div',
    { class: 'intel-panel' },
    h(
      'div',
      { class: 'intel-header' },
      h(
        'div',
        { class: 'intel-header-top' },
        h('span', { class: 'intel-title' }, 'Inteligência'),
        makeExpandButton(),
      ),
      h('div', { class: 'intel-controls-row' }, mediaSelect, analyzeBtn, cancelBtn),
    ),
    statusBar,
    h(
      'div',
      { class: 'intel-filter-bar' },
      h(
        'div',
        { class: 'intel-search-wrap' },
        h('span', { class: 'intel-search-icon' }, svgIcon(SVG.search, 13)),
        searchInput,
        searchClear,
      ),
      chips,
    ),
    storyboard,
    results,
    transcriptSec,
  );

  intelRefs = {
    root,
    mediaSelect,
    analyzeBtn,
    cancelBtn,
    statusBar,
    searchInput,
    searchClear,
    chips,
    filterBar: root.querySelector('.intel-filter-bar'),
    storyboard,
    results,
    transcriptSec,
  };
  return root;
}

function renderIntelView() {
  if (!intelHost) return;
  if (!intelRefs || !intelHost.contains(intelRefs.root)) {
    setKids(intelHost, buildIntelScaffold());
  }
  setPanelExpanded(panelExpanded);
  renderIntelHeaderAndStatus();
  renderIntelDynamic();
}

export function intelligenceTab() {
  syncProjectCaches();
  const host = h('div', { class: 'intel-host' });
  intelHost = host;
  intelRefs = null;
  if (!intel.overview && !intel.loading && state.projectId) {
    setTimeout(() => {
      if (!intel.overview && !intel.loading && state.projectId) loadIntel(false);
    }, 0);
  }
  renderIntelView();
  return host;
}

/* ============================================================================
 * 2. PRODUÇÃO POR AGENTE (PRODUCTION MONITOR)
 * ========================================================================== */

function categorizeTool(toolName) {
  const name = String(toolName || '');
  for (const rule of TOOL_CATEGORY_RULES) {
    if (rule.re.test(name)) return rule;
  }
  return { id: 'sys', label: 'Sistema', cls: 'cat-sys' };
}

function humanizeTool(toolName) {
  const raw = String(toolName || '').trim();
  if (!raw) return 'Operação';
  if (TOOL_LABEL_MAP[raw]) return TOOL_LABEL_MAP[raw];
  const cleaned = raw.replace(/^(timeline|media|intelligence|intel|render|qa|motion|creative_plan)_/i, '').replace(/[_-]+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : raw;
}

function cleanSummaryText(summary) {
  if (!summary) return '';
  const text = String(summary).trim();
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const obj = JSON.parse(text);
      const pairs = Object.entries(obj)
        .filter(([, v]) => v != null && typeof v !== 'object')
        .slice(0, 4)
        .map(([k, v]) => `${k}: ${v}`);
      if (pairs.length) return pairs.join(' · ');
    } catch {}
  }
  return text.length > 180 ? `${text.slice(0, 177)}…` : text;
}

function isProductionCompletelyEmpty() {
  const st = agent.status;
  if (!st) return false;
  const hasPlans = agent.plans.length > 0 || Boolean(st.plans?.count || st.plans?.active);
  const hasQa = Boolean(st.review?.lastReport || (st.review?.cyclesUsed || 0) > 0);
  const hasActivity = Array.isArray(st.recentActivity) && st.recentActivity.length > 0;
  const hasExports = agent.jobs.length > 0 || (Array.isArray(st.renders) && st.renders.length > 0);
  return !hasPlans && !hasQa && !hasActivity && !hasExports;
}

function resolveEncoderBadge(job) {
  const enc = String(job?.encoder || job?.outputMeta?.encoder || job?.videoCodec || '').toLowerCase();
  if (enc.includes('nvenc') || enc.includes('amf') || enc.includes('qsv')) {
    return { label: enc.includes('nvenc') ? 'NVENC' : enc.toUpperCase(), cls: 'is-nvenc' };
  }
  return { label: 'CPU', cls: 'is-cpu' };
}

async function loadAgent(silent = false) {
  syncProjectCaches();
  const pid = state.projectId;
  if (!pid) return;
  const seq = ++agentLoadSeq;
  if (!silent) {
    agent.loading = true;
    agent.error = null;
    renderAgentView();
  }
  try {
    const [st, plansRes, jobsRes] = await Promise.all([
      api(`/projects/${pidPath()}/production?activity=40`),
      api(`/projects/${pidPath()}/plans`).catch(() => null),
      api(`/jobs?project=${pidPath()}`).catch(() => []),
    ]);
    if (seq !== agentLoadSeq) return;
    agent.status = st;
    const plansList = Array.isArray(plansRes?.plans)
      ? plansRes.plans
      : (Array.isArray(plansRes) ? plansRes : []);
    agent.plans = plansList;

    const candidatePlan = plansList[0] || st?.plans?.active || null;
    if (candidatePlan?.id && !Array.isArray(candidatePlan.beats)) {
      agent.activePlan = await api(`/projects/${pidPath()}/plans/${encodeURIComponent(candidatePlan.id)}`).catch(() => candidatePlan);
      if (seq !== agentLoadSeq) return;
    } else {
      agent.activePlan = candidatePlan;
    }

    agent.jobs = Array.isArray(jobsRes) ? jobsRes : [];
    agent.loading = false;
    agent.error = null;

    const hasRunning = agent.jobs.some((j) => j.status === 'running' || j.status === 'queued');
    if (hasRunning) {
      clearPoll('agent');
      agent.pollTimer = setTimeout(() => loadAgent(true), 2000);
    } else {
      clearPoll('agent');
    }
  } catch (err) {
    if (seq !== agentLoadSeq) return;
    agent.loading = false;
    agent.error = cleanError(err);
    clearPoll('agent');
  }
  renderAgentView();
}

async function runManualQa() {
  if (!state.projectId || agent.runningQa) return;
  agent.runningQa = true;
  agent.error = null;
  renderAgentView();
  try {
    await api(`/projects/${pidPath()}/qa`, { method: 'POST', json: {} });
    toast('Revisão QA executada');
    agent.subTab = 'qa';
    await loadAgent(true);
  } catch (err) {
    agent.error = cleanError(err);
    toast(agent.error, true);
  } finally {
    agent.runningQa = false;
    renderAgentView();
  }
}

// Quantidade real de ferramentas MCP (GET /api/status), lida uma vez; enquanto não chega, o rótulo não inventa número.
let mcpToolCount = null, mcpToolCountAsked = false;
function mcpToolsLabel(text, cls = '') {
  const el = h('span', { class: cls, dataset: { mcpTools: '1' } }, text(mcpToolCount));
  el._text = text;
  if (!mcpToolCountAsked) {
    mcpToolCountAsked = true;
    api('/status').then(s => { mcpToolCount = s?.mcp?.toolCount || null; for (const x of document.querySelectorAll('[data-mcp-tools]')) if (x._text) x.textContent = x._text(mcpToolCount); }).catch(() => { mcpToolCountAsked = false; });
  }
  return el;
}
function buildAgentEmptyCard() {
  const pid = state.projectId || '—';
  return h(
    'div',
    { class: 'agent-empty-card' },
    h('span', { class: 'agent-empty-badge' }, svgIcon(SVG.spark, 12), mcpToolsLabel(n => n ? `${n} ferramentas MCP ativas` : 'MCP ativo')),
    h('h3', { class: 'agent-empty-title' }, 'Pronto para um agente'),
    h(
      'p',
      { class: 'agent-empty-desc' },
      'Conecte um agente (Claude, Codex…) com o ID deste projeto, ou revise a timeline agora.',
    ),
    h(
      'div',
      { class: 'agent-id-row' },
      h('span', { class: 'muted' }, 'ID do projeto'),
      h('code', { class: 'agent-id-code', title: pid }, pid),
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm',
          onclick: () => copyText(pid, 'ID do projeto copiado'),
        },
        svgIcon(SVG.copy, 12),
        h('span', {}, 'Copiar'),
      ),
    ),
    h(
      'div',
      { class: 'agent-empty-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm',
          title: 'Pedido, autonomia e orçamento para o agente produzir o vídeo',
          onclick: () => {
            agent.subTab = 'run';
            renderAgentView();
          },
        },
        h('span', {}, 'Produção'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm',
          onclick: () => openDesktopSettings('mcp'),
        },
        svgIcon(SVG.settings, 13),
        h('span', {}, 'Configurar'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm primary',
          disabled: agent.runningQa,
          onclick: runManualQa,
        },
        svgIcon(SVG.play, 12),
        h('span', {}, agent.runningQa ? 'Revisando…' : 'Revisar agora'),
      ),
    ),
  );
}

// O servidor descreve o próximo passo na língua do agente (nomes de ferramentas MCP). No painel, a mesma fase em palavras de quem edita.
const PHASE_NEXT = {
  empty: 'Importe mídia para começar.',
  needs_analysis: 'Analise as mídias na aba Inteligência.',
  analyzing: 'Análise em andamento.',
  needs_plan: 'Peça um plano ao agente ou edite na timeline.',
  needs_apply: 'Plano pronto: o agente pode montar a timeline.',
  needs_pass: 'Faltam passagens de acabamento.',
  needs_review: 'Revise antes de exportar.',
  needs_export: 'Revisado: pode exportar.',
  exported: 'Exportado. Alterações pedem nova revisão.'
};
function nextStepText(st) {
  if (PHASE_NEXT[st.phase]) return PHASE_NEXT[st.phase];
  const raw = String(st.nextSuggestedStep || '');
  return raw && !/[a-z]+_[a-z_]+/.test(raw) ? raw : 'Timeline pronta para editar.';
}
function buildOverviewTab() {
  const st = agent.status || {};
  const rev = st.timeline?.revision ?? state.timeline?.revision ?? state.project?.revision ?? 1;
  const trackCount = st.timeline?.trackCount ?? state.timeline?.tracks?.length ?? 0;
  const clipCount = st.timeline?.clipCount ?? state.timeline?.clips?.length ?? 0;
  const tlDur = st.timeline?.duration ?? state.timeline?.duration ?? 0;
  const review = st.review || {};
  const cyclesUsed = review.cyclesUsed ?? 0;
  const maxCycles = review.maxCycles ?? 3;
  const qaReport = review.lastReport;
  const qaVerdict = qaReport
    ? (qaReport.approved ? 'Aprovado' : `${qaReport.issues?.length || 0} pontos a ver`)
    : 'Nenhuma ainda';

  const activeJob = agent.jobs.find((j) => j.status === 'running' || j.status === 'queued');
  const lastDoneJob = agent.jobs.find((j) => j.status === 'completed' || j.status === 'done');
  const activePct = activeJob ? Math.max(0, Math.min(100, Math.round(Number(activeJob.progress || 0)))) : 0;

  let renderCardBody;
  if (activeJob) {
    const enc = resolveEncoderBadge(activeJob);
    const frameTxt = activeJob.totalFrames ? `${activeJob.renderedFrames || 0}/${activeJob.totalFrames} quadros` : 'Preparando…';
    const etaTxt = Number.isFinite(Number(activeJob.etaSeconds)) ? ` · faltam ${fmtDur(activeJob.etaSeconds)}` : '';
    renderCardBody = [
      h(
        'div',
        { class: 'agent-render-live' },
        h('div', { class: 'agent-metric-val' }, `${activePct}% `, h('span', { class: `agent-enc-badge ${enc.cls}` }, enc.label)),
        h('div', { class: 'agent-progress-bar' }, h('div', { class: 'agent-progress-fill', style: `width:${activePct}%` })),
        h('div', { class: 'agent-metric-sub' }, `${frameTxt}${etaTxt}`),
      ),
    ];
  } else if (lastDoneJob) {
    const size = lastDoneJob.outputBytes || lastDoneJob.outputMeta?.sizeBytes;
    const outName = lastDoneJob.outputName || lastDoneJob.outputFileName || lastDoneJob.targetFileName || 'Vídeo final';
    renderCardBody = [
      h('div', { class: 'agent-metric-val' }, 'Concluída'),
      h('div', { class: 'agent-metric-sub', title: outName }, size ? fmtBytes(size) : outName),
    ];
  } else {
    renderCardBody = [
      h('div', { class: 'agent-metric-val' }, 'Nenhuma'),
    ];
  }

  return h(
    'div',
    { class: 'agent-overview' },
    h(
      'div',
      { class: 'agent-metrics-grid' },
      h(
        'div',
        { class: 'agent-metric-card wide' },
        h('span', { class: 'agent-metric-label' }, 'Etapa'),
        h('div', { class: 'agent-metric-val' }, PHASE_LABELS[st.phase] || st.phase || 'Em edição'),
        h('div', { class: 'agent-metric-sub' }, nextStepText(st)),
      ),
      h(
        'div',
        { class: 'agent-metric-card' },
        h('span', { class: 'agent-metric-label' }, 'Timeline'),
        h('div', { class: 'agent-metric-val mono', title: `Revisão ${rev}` }, `v${String(rev).replace(/^revision-/, '')}`),
        h('div', { class: 'agent-metric-sub' }, `${clipCount} clipes · ${fmtDur(tlDur)}`),
      ),
      h(
        'div',
        { class: 'agent-metric-card' },
        h('span', { class: 'agent-metric-label' }, 'Revisões'),
        h('div', { class: 'agent-metric-val mono' }, `${cyclesUsed} de ${maxCycles}`),
        h('div', { class: 'agent-metric-sub' }, qaVerdict),
      ),
      h(
        'div',
        { class: 'agent-metric-card' },
        h('span', { class: 'agent-metric-label' }, 'Exportação'),
        ...renderCardBody,
      ),
    ),
    h(
      'div',
      { class: 'agent-section-card' },
      h('span', { class: 'agent-metric-label' }, 'Conectar um agente'),
      h(
        'div',
        { class: 'agent-id-row' },
        h('code', { class: 'agent-id-code', title: 'ID deste projeto: é o que o agente usa para abrir o projeto' }, state.projectId || '—'),
        h('button', { type: 'button', class: 'btn sm', onclick: () => copyText(state.projectId || '', 'ID copiado') }, svgIcon(SVG.copy, 12), h('span', {}, 'Copiar ID')),
        h('button', { type: 'button', class: 'btn sm', title: 'Configurar o cliente MCP (Claude, Codex ou outro agente)', onclick: () => openDesktopSettings('mcp') }, 'Configurar'),
      ),
    ),
    h('div', { class: 'agent-section-card' }, directorPanel(st)),
  );
}

function buildPlanTab() {
  const plan = agent.activePlan || agent.plans[0] || agent.status?.plans?.active || null;
  if (!plan) {
    return h('div', { class: 'intel-empty' }, 'Nenhum plano ainda.');
  }
  const beats = Array.isArray(plan.beats) ? plan.beats : [];
  const metaPills = [
    plan.format || plan.aspectRatio,
    plan.platform,
    beats.length ? `${beats.length} beats` : (plan.beatCount ? `${plan.beatCount} beats` : null),
    plan.targetDuration ? fmtDur(plan.targetDuration) : null,
  ].filter(Boolean);

  return h(
    'div',
    { class: 'agent-plan-card' },
    h('div', { class: 'agent-plan-title' }, plan.title || plan.name || 'Plano Criativo'),
    plan.objective || plan.goal ? h('p', { class: 'agent-plan-obj' }, plan.objective || plan.goal) : null,
    metaPills.length
      ? h('div', { class: 'agent-plan-meta' }, ...metaPills.map((m) => h('span', { class: 'agent-spec-pill' }, m)))
      : null,
    beats.length
      ? h(
          'div',
          { class: 'agent-beats' },
          ...beats.map((b, i) => {
            const start = Number(b.start ?? b.at ?? 0);
            const dur = Number(b.duration ?? (Number(b.end) > start ? Number(b.end) - start : 0));
            return h(
              'button',
              {
                type: 'button',
                class: 'agent-beat',
                title: `Ir para ${fmtTc(start)}`,
                onclick: () => setPlayhead(snapFrame(start)),
              },
              h('span', { class: 'agent-beat-num' }, String(i + 1)),
              h(
                'div',
                { class: 'agent-beat-body' },
                h(
                  'div',
                  { class: 'agent-beat-top' },
                  h('span', { class: 'agent-beat-title' }, b.title || b.name || b.role || `Beat ${i + 1}`),
                  h('span', { class: 'agent-beat-dur mono' }, `${fmtTc(start)}${dur ? ` · ${fmtDur(dur)}` : ''}`),
                ),
                b.purpose || b.description || b.notes
                  ? h('div', { class: 'agent-beat-desc' }, b.purpose || b.description || b.notes)
                  : null,
              ),
            );
          }),
        )
      : h('div', { class: 'intel-empty' }, 'Este plano não contém beats narrativos cadastrados.'),
  );
}

function buildActivityTab() {
  const list = Array.isArray(agent.status?.recentActivity) ? agent.status.recentActivity : [];
  if (!list.length) {
    return h('div', { class: 'intel-empty' }, 'Nenhuma atividade ainda.');
  }
  return h(
    'div',
    { class: 'agent-activity-list' },
    ...list.map((item, idx) => {
      const key = `${item.ts || idx}_${item.tool || idx}`;
      const cat = categorizeTool(item.tool);
      const isOpen = agent.expandedActivity.has(key);
      const summary = cleanSummaryText(item.summary || item.error || '');
      const detailEntries = [
        ['Ferramenta', item.tool],
        ['Transporte', item.transport],
        ['Duração', Number.isFinite(Number(item.ms)) ? `${item.ms} ms` : null],
        ['Revisão', item.revision != null ? `rev. ${item.revision}` : null],
        ['Erro', item.error ? cleanError(item.error) : null],
      ].filter(([, v]) => v != null && v !== '');

      return h(
        'article',
        { class: 'agent-op-card' },
        h(
          'div',
          { class: 'agent-op-top' },
          h('span', { class: `agent-cat-badge ${cat.cls}` }, cat.label),
          h('span', { class: 'agent-op-tool' }, humanizeTool(item.tool)),
          item.client ? h('span', { class: 'agent-client-badge' }, item.client) : null,
          h('span', { class: 'agent-op-time' }, fmtRelTime(item.ts)),
          h('span', { class: `agent-ok-badge ${item.ok !== false ? 'is-ok' : 'is-err'}` }, item.ok !== false ? 'OK' : 'Erro'),
        ),
        summary ? h('div', { class: 'agent-op-summary' }, summary) : null,
        detailEntries.length
          ? h(
              'button',
              {
                type: 'button',
                class: 'agent-details-toggle',
                onclick: () => {
                  if (agent.expandedActivity.has(key)) agent.expandedActivity.delete(key);
                  else agent.expandedActivity.add(key);
                  renderAgentView();
                },
              },
              svgIcon(isOpen ? SVG.chevronDown : SVG.chevronRight, 11),
              h('span', {}, isOpen ? 'Ocultar detalhes' : 'Detalhes'),
            )
          : null,
        isOpen
          ? h(
              'div',
              { class: 'agent-op-details' },
              ...detailEntries.map(([k, v]) => h('div', { class: 'agent-detail-kv' }, h('span', { class: 'muted' }, k), h('span', { class: 'mono' }, String(v)))),
            )
          : null,
      );
    }),
  );
}

function buildQaTab() {
  const review = agent.status?.review || {};
  const cyclesUsed = review.cyclesUsed ?? 0;
  const maxCycles = Math.max(1, review.maxCycles ?? 3);
  const pct = Math.min(100, Math.round((cyclesUsed / maxCycles) * 100));
  const report = review.lastReport || null;
  const issues = Array.isArray(report?.issues) ? report.issues : [];

  const statusBadge = !report
    ? { cls: 'is-idle', label: 'Não executado' }
    : (report.approved ? { cls: 'is-pass', label: 'Aprovado' } : { cls: 'is-warn', label: `${issues.length} ajustes` });

  return h(
    'div',
    { class: 'agent-qa-sec' },
    h(
      'div',
      { class: 'agent-qa-header' },
      h(
        'div',
        { class: 'agent-qa-gauge' },
        h(
          'div',
          { class: 'agent-qa-gauge-meta' },
          h('span', {}, `Revisões: ${cyclesUsed} de ${maxCycles}`),
          h('span', { class: `agent-qa-badge ${statusBadge.cls}` }, statusBadge.label),
        ),
        h('div', { class: 'agent-qa-gauge-bar' }, h('div', { class: 'agent-qa-gauge-fill', style: `width:${pct}%` })),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm primary',
          disabled: agent.runningQa,
          onclick: runManualQa,
        },
        agent.runningQa ? 'Revisando…' : 'Revisar agora',
      ),
    ),
    report?.summary ? h('div', { class: 'agent-qa-summary' }, report.summary) : null,
    issues.length
      ? h(
          'div',
          { class: 'agent-qa-list' },
          ...issues.map((iss) => {
            const sev = String(iss.severity || iss.level || 'warn').toLowerCase();
            const sevInfo = sev === 'error' || sev === 'critical'
              ? { cls: 'is-error', label: 'Erro' }
              : (sev === 'info' ? { cls: 'is-info', label: 'Info' } : { cls: 'is-warn', label: 'Aviso' });
            const atTime = Number.isFinite(Number(iss.time ?? iss.at ?? iss.start)) ? Number(iss.time ?? iss.at ?? iss.start) : null;
            return h(
              'article',
              { class: 'agent-qa-issue' },
              h(
                'div',
                { class: 'agent-qa-issue-top' },
                h('span', { class: `agent-sev-badge ${sevInfo.cls}` }, sevInfo.label),
                iss.category ? h('span', { class: 'agent-spec-pill' }, iss.category) : null,
                atTime !== null
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'agent-qa-time',
                        onclick: () => setPlayhead(snapFrame(atTime)),
                      },
                      fmtTc(atTime),
                    )
                  : null,
              ),
              h('div', { class: 'agent-qa-msg' }, iss.message || iss.description || iss.title || 'Pendência identificada'),
              iss.suggestion || iss.fix || iss.remediation
                ? h('div', { class: 'agent-qa-fix' }, `Sugestão: ${iss.suggestion || iss.fix || iss.remediation}`)
                : null,
            );
          }),
        )
      : h('div', { class: 'intel-empty' }, report ? 'Nenhum problema encontrado.' : 'Nenhuma revisão ainda.'),
  );
}

function buildExportsTab() {
  const jobs = agent.jobs.length ? agent.jobs : (agent.status?.renders || []);
  if (!jobs.length) {
    return h('div', { class: 'intel-empty' }, 'Nenhuma exportação ainda.');
  }
  return h(
    'div',
    { class: 'agent-exports-list' },
    ...jobs.map((job) => {
      const name = job.outputName || job.outputFileName || job.targetFileName || (job.outputPath ? job.outputPath.split(/[\\/]/).pop() : null) || `export-${job.id || 'video'}.mp4`;
      const width = job.width || job.outputMeta?.width;
      const height = job.height || job.outputMeta?.height;
      const resLabel = width && height ? `${width}x${height}` : (job.preset || job.presetId || 'HD');
      const fpsVal = job.fps || job.outputMeta?.fps || fps();
      const enc = resolveEncoderBadge(job);
      const sizeBytes = job.outputBytes || job.outputMeta?.sizeBytes;
      const isDone = job.status === 'completed' || job.status === 'done';
      const isErr = job.status === 'error' || job.status === 'failed' || job.status === 'cancelled';
      const statusCls = isDone ? 'is-ok' : (isErr ? 'is-err' : 'is-running');
      const statusText = isDone ? 'Concluído' : (job.status === 'cancelled' ? 'Cancelado' : (isErr ? 'Erro' : (job.status === 'queued' ? 'Na fila' : 'Renderizando')));
      const timeIso = job.completedAt || job.finishedAt || job.createdAt;

      return h(
        'article',
        { class: 'agent-export-card' },
        h(
          'div',
          { class: 'agent-export-top' },
          h('span', { class: 'agent-export-name', title: job.outputPath || name }, name),
          h('span', { class: `agent-ok-badge ${statusCls}` }, statusText),
        ),
        h(
          'div',
          { class: 'agent-export-specs' },
          h('span', { class: 'agent-spec-pill' }, resLabel),
          fpsVal ? h('span', { class: 'agent-spec-pill' }, `${fpsVal} fps`) : null,
          h('span', { class: `agent-enc-badge ${enc.cls}` }, enc.label),
          sizeBytes ? h('span', { class: 'agent-spec-pill' }, fmtBytes(sizeBytes)) : null,
          timeIso ? h('span', { class: 'muted' }, fmtRelTime(timeIso)) : null,
        ),
        isErr && job.error ? h('div', { class: 'intel-error-banner' }, cleanError(job.error)) : null,
        isDone && (job.outputPath || job.id)
          ? h(
              'div',
              { class: 'agent-export-actions' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn sm primary',
                  onclick: () => desktopOpenFile({ targetPath: job.outputPath, jobId: job.id }),
                },
                svgIcon(SVG.play, 12),
                h('span', {}, 'Abrir vídeo'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn sm',
                  onclick: () => desktopOpenPath({ targetPath: job.outputPath, jobId: job.id, reveal: true }),
                },
                svgIcon(SVG.folder, 12),
                h('span', {}, 'Mostrar na pasta'),
              ),
            )
          : null,
      );
    }),
  );
}

function renderAgentView() {
  if (!agentHost) return;
  const st = agent.status;
  const phaseLabel = st?.phase ? (PHASE_LABELS[st.phase] || st.phase) : 'Monitor';
  const showEmptyOnly = Boolean(st && isProductionCompletelyEmpty() && !agent.error && agent.subTab !== 'run');

  const header = h(
    'div',
    { class: 'agent-header' },
    h(
      'div',
      { class: 'agent-header-left' },
      h('span', { class: 'agent-title' }, 'Agente'),
      st ? h('span', { class: 'agent-phase-pill' }, phaseLabel) : null,
    ),
    h(
      'div',
      { class: 'agent-header-actions' },
      h(
        'button',
        {
          type: 'button',
          class: 'btn sm agent-refresh-btn',
          title: 'Atualizar status de produção',
          disabled: agent.loading,
          onclick: () => loadAgent(false),
        },
        svgIcon(SVG.refresh, 13),
      ),
      makeExpandButton(),
    ),
  );

  let bodyNode;
  if (agent.loading && !st) {
    bodyNode = h('div', { class: 'intel-empty' }, 'Carregando monitor de produção…');
  } else if (agent.error && !st) {
    bodyNode = h('div', { class: 'intel-error-banner' }, agent.error);
  } else if (showEmptyOnly) {
    bodyNode = buildAgentEmptyCard();
  } else {
    const expCount = agent.jobs.length || st?.renders?.length || 0;
    const qaCount = st?.review?.lastReport?.issues?.length || 0;
    const tabsBar = h(
      'div',
      { class: 'agent-tabs' },
      ...AGENT_TABS.map((t) => {
        const badge = t.id === 'exports' && expCount ? expCount : (t.id === 'qa' && qaCount ? qaCount : null);
        return h(
          'button',
          {
            type: 'button',
            class: `agent-tab${agent.subTab === t.id ? ' on' : ''}`,
            onclick: () => {
              agent.subTab = t.id;
              renderAgentView();
            },
          },
          h('span', {}, t.label),
          badge != null ? h('span', { class: 'agent-tab-badge' }, String(badge)) : null,
        );
      }),
    );

    let tabContent;
    if (agent.subTab === 'run') tabContent = productionRunView();
    else if (agent.subTab === 'plan') tabContent = buildPlanTab();
    else if (agent.subTab === 'activity') tabContent = buildActivityTab();
    else if (agent.subTab === 'qa') tabContent = buildQaTab();
    else if (agent.subTab === 'exports') tabContent = buildExportsTab();
    else tabContent = buildOverviewTab();

    bodyNode = h(
      'div',
      { class: 'agent-content-wrap' },
      tabsBar,
      agent.error ? h('div', { class: 'intel-error-banner' }, agent.error) : null,
      h('div', { class: 'agent-body' }, tabContent),
    );
  }

  setKids(agentHost, h('div', { class: 'agent-panel' }, header, bodyNode));
  setPanelExpanded(panelExpanded);
}

export function agentTab() {
  syncProjectCaches();
  const host = h('div', { class: 'agent-host' });
  agentHost = host;
  if (!agent.status && !agent.loading && state.projectId) {
    setTimeout(() => {
      if (!agent.status && !agent.loading && state.projectId) loadAgent(false);
    }, 0);
  }
  renderAgentView();
  return host;
}

/* ============================================================================
 * 3. LIFECYCLE & MOUNT
 * ========================================================================== */

export function refreshIntelligenceTab(tab) {
  syncProjectCaches();
  if (tab !== 'intel' && tab !== 'agent') {
    setPanelExpanded(false);
    return Promise.resolve();
  }
  if (tab === 'intel') {
    return loadIntel(Boolean(intel.overview));
  }
  if (tab === 'agent') {
    return loadAgent(Boolean(agent.status));
  }
  return Promise.resolve();
}

export function mountIntelligence() {
  if (listenersMounted) return;
  listenersMounted = true;

  on('project', () => {
    syncProjectCaches();
    if (state.libraryTab === 'intel') loadIntel(false);
    else if (state.libraryTab === 'agent') loadAgent(false);
  });

  on('medias', () => {
    if (state.libraryTab === 'intel') renderIntelHeaderAndStatus();
  });

  on('playhead', (t) => {
    if (state.libraryTab !== 'intel' || !intel.transcriptOpen || !intelRefs?.transcriptSec) return;
    const sec = Number(t) || 0;
    intelRefs.transcriptSec.querySelectorAll('.intel-tx-line').forEach((row) => {
      const a = Number(row.dataset.start);
      const b = Number(row.dataset.end);
      row.classList.toggle('is-current', sec >= a && sec <= b);
    });
  });

  document.addEventListener('click', (e) => {
    if (!intel.tagMenuSegId) return;
    if (e.target.closest('.intel-tag-menu') || e.target.closest('.intel-tag-add-btn')) return;
    intel.tagMenuSegId = null;
    if (state.libraryTab === 'intel') renderIntelDynamic();
  });
}
