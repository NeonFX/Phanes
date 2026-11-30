// Biblioteca: mídia, áudio, textos, legendas, transições e efeitos.
import { state, C, on, emit, h, toast, api, apiUrl, fmtDur, snapFrame, thumbUrl, mediaUrl, uploadFiles, refreshMedias, reloadTimeline, commit, commitSoon, primaryClip, selectedClips, select, setPlayhead, clipKind, sortedTracks, desktopIcon, desktopOpenPath, desktopPickPath, openDesktopSettings } from './store.js';
import { openRelinkModal } from './home.js';
import { icon } from './icons.js';
import { openModal, openMenu, field, hint, chip, tile, glyph, moreButton } from './ui.js';
import * as A from './actions.js';
import { setDragItem } from './timeline.js';
import { requestRender, setPreviewTime } from './player.js';
import { intelligenceTab, agentTab, mountIntelligence, refreshIntelligenceTab } from './intelligence.js';
import { graphicsTab, stickersTab, soundsTab, onDirectorRender } from './director.js';
import { creativeTab } from './creative.js';
import { directionTab } from './direction.js';
import { voicesTab } from './voices.js';
import { scriptTab } from './script-tab.js';
import { hasIsland, islandHost } from './islands.js';
import { scenesGallery } from './motion-studio.js';

// Painéis (state.libraryTab guarda sempre o painel; quem pula para um painel continua usando o id dele).
const TAB_LABEL = {
  media: 'Mídia', transcript: 'Transcrição', script: 'Roteiro', captions: 'Legendas', audio: 'Áudio', sounds: 'Sons', voices: 'Vozes IA',
  text: 'Texto', graphics: 'Gráficos', stickers: 'Stickers', motion: 'Motion', transitions: 'Transições', effects: 'Efeitos',
  review: 'Check-up', agent: 'Agente', direction: 'Direção', creative: 'Creative', intel: 'Inteligência'
};
// A barra lateral mostra só as áreas de edição; os painéis de cada área viram abas no topo.
const GROUPS = [
  ['media', 'media', 'Mídia', ['media']],
  ['speech', 'transcript', 'Fala', ['transcript', 'script']],
  ['captions', 'captions', 'Legendas', ['captions']],
  ['sound', 'audio', 'Áudio', ['audio', 'sounds', 'voices']],
  ['titles', 'text', 'Títulos', ['text', 'graphics', 'stickers', 'motion']],
  ['fx', 'effects', 'Efeitos', ['transitions', 'effects']],
  ['review', 'checklist', 'Revisar', ['review']],
  ['ai', 'agent', 'IA', ['agent', 'direction', 'creative', 'intel']]
];
const groupOf = tab => GROUPS.find(g => g[3].includes(tab)) || GROUPS[0];
const lastTab = {};
const MOTION_TEMPLATES = [
  { id: 'cinematic-title', glyph: 'title', name: 'Título cinematográfico 3D', category: '3D · Títulos', defaultDuration: 4.0 },
  { id: 'system-architecture-3d', glyph: 'nodes', name: 'Arquitetura 3D em nós', category: '3D · Explicativo', defaultDuration: 6.0 },
  { id: 'animated-bar-chart', glyph: 'bars', name: 'Gráfico de barras animado', category: '2D · Dados', defaultDuration: 5.0 },
  { id: 'before-after-comparison', glyph: 'compare', name: 'Antes e depois', category: '2D · Comparação', defaultDuration: 4.5 },
  { id: 'lower-third-minimal', glyph: 'lower', name: 'Lower-third editorial', category: '2D · Sobreposição', defaultDuration: 3.5 },
  { id: 'chapter-card', glyph: 'chapter', name: 'Cartão de capítulo', category: '2D · Estrutura', defaultDuration: 3.0 }
];
const MOTION_PALETTES = [
  ['warm-dark', 'Dourado', '#241b13', '#eeb879'],
  ['cyber-blue', 'Azul', '#132238', '#68b5ff'],
  ['emerald-tech', 'Verde', '#14291e', '#8fd694'],
  ['crimson-boss', 'Vermelho', '#2e1212', '#f08c7a']
];
// a lista vem do compositor (uma só para biblioteca, inspetor, timeline e MCP)
const TRANSITIONS = window.CSCompositor.TRANSITIONS;
const EFFECTS = [['blur', 'Desfoque', 30], ['grayscale', 'Preto e branco', 100], ['sepia', 'Sépia', 80], ['invert', 'Inverter', 100], ['hue', 'Matiz', 40], ['vignette', 'Vinheta', 60]];
const ANIMS = [['fade', 'Fade'], ['scale', 'Escala'], ['slide-left', 'Deslizar ←'], ['slide-right', 'Deslizar →'], ['slide-up', 'Deslizar ↑'], ['slide-down', 'Deslizar ↓']];

let tabsEl, subEl, bodyEl, openTab;
let importMsg = null;
let capJob = null;
let whisper = null;
let transDur = 0.5;
const motionDraft = {
  template: 'cinematic-title',
  text: 'Phanes',
  subtitle: 'Motor editorial 2D/3D em camada',
  eyebrow: 'DESTAQUE',
  beforeLabel: 'ANTES',
  afterLabel: 'DEPOIS',
  metricDelta: '+42%',
  chapterNumber: '01',
  palette: 'warm-dark',
  duration: 4.0,
  busy: false
};
let motionLoadedRev = null;

async function refreshCompositions() {
  if (!state.projectId) return;
  try {
    const res = await api(`/projects/${state.projectId}/compositions`);
    state.compositions = res.compositions || [];
    motionLoadedRev = state.projectId;
    if (state.libraryTab === 'motion') render();
  } catch { /* silêncio */ }
}

const draggable = (el, item) => {
  el.draggable = true;
  el.addEventListener('dragstart', ev => { setDragItem(item); ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', item.kind); });
  el.addEventListener('dragend', () => setDragItem(null));
  return el;
};

function pickFiles(accept) {
  const input = document.getElementById('file-input');
  input.accept = accept || 'video/*,audio/*,image/*';
  input.value = '';
  input.onchange = () => doImport(input.files);
  input.click();
}
async function doImport(files) {
  if (!files?.length) return;
  await uploadFiles(files, msg => { importMsg = msg; render(); });
  importMsg = null;
  render();
}

async function removeMedia(m) {
  try {
    await api('/media/delete', { json: { projectId: state.projectId, name: m.name } });
  } catch (err) {
    if (err.status !== 409) return toast(err.message, true);
    if (!confirm(`${err.message}. Remover a mídia e esses clipes?`)) return;
    await api('/media/delete', { json: { projectId: state.projectId, name: m.name, force: true } });
    await reloadTimeline(true);
  }
  refreshMedias();
}

async function revealMedia(m) {
  try {
    await desktopOpenPath({
      projectId: state.projectId,
      mediaName: m.name,
      targetPath: m.resolvedPath || m.path || undefined,
      reveal: true
    });
  } catch (err) {
    toast(err.message || 'Não foi possível abrir o arquivo no Explorador', true);
  }
}

async function relinkMedia(m) {
  try {
    const picked = await desktopPickPath({
      mode: 'file',
      title: `Localizar mídia "${m.displayName || m.name}"`
    });
    if (!picked) return;
    await api(`/projects/${encodeURIComponent(state.projectId)}/media/relink`, {
      json: {
        assetId: m.id || m.name,
        mediaName: m.name,
        newPath: picked
      }
    });
    toast(`Mídia "${m.displayName || m.name}" relinkada`);
    await Promise.all([refreshMedias(), reloadTimeline(true)]);
  } catch (err) {
    toast(err.message || 'Falha ao relinkar mídia', true);
  }
}

const isMissingMedia = m => Boolean(m?.missingMedia || m?.missing || m?.status === 'missing');

function missingMediaBanner(tabMissingCount) {
  const allMissing = state.medias.filter(isMissingMedia);
  if (!allMissing.length) return null;
  const count = tabMissingCount > 0 ? tabMissingCount : allMissing.length;
  const label = tabMissingCount > 0
    ? `${count} mídia${count > 1 ? 's' : ''} ausente${count > 1 ? 's' : ''} nesta aba`
    : `${count} mídia${count > 1 ? 's' : ''} ausente${count > 1 ? 's' : ''} no projeto`;
  return h('div', { class: 'lib-missing-banner' },
    h('div', { class: 'lib-missing-info' },
      h('span', { class: 'lib-missing-ic', html: desktopIcon('warn', 14) }),
      h('span', {}, label)
    ),
    h('button', {
      type: 'button',
      class: 'btn sm',
      onclick: () => openRelinkModal(state.projectId, state.project?.title, {
        onRelinked: async () => {
          await Promise.all([refreshMedias(), reloadTimeline(true)]);
        }
      })
    }, 'Reconectar em Lote…')
  );
}

function openMediaMenu(ev, m) {
  ev.preventDefault();
  ev.stopPropagation();
  const isMissing = isMissingMedia(m);
  openMenu(ev.clientX, ev.clientY, [
    { label: 'Adicionar no playhead', icon: 'plus', disabled: isMissing, action: () => A.addMedia(m) },
    { label: 'Revelar no Explorador', icon: 'expand', disabled: isMissing && !m.resolvedPath && !m.path, action: () => revealMedia(m) },
    isMissing ? { label: 'Relinkar mídia…', icon: 'reset', action: () => relinkMedia(m) } : null,
    '-',
    { label: 'Remover do projeto', icon: 'trash', action: () => removeMedia(m) }
  ]);
}

function head(title, ...actions) { return h('div', { class: 'lib-head' }, h('b', {}, title), actions); }
function importNote() { return importMsg ? h('div', { class: 'note' }, importMsg) : null; }

// Ilhas React das abas Mídia/Áudio: o React é dono do hospedeiro; aqui só passamos props (contrato).
/** Transcrição: editar pelo texto (ilha React; sem o pacote React, aponta para a Inteligência). */
function transcriptTab() {
  const host = islandHost('transcript', {});
  if (host) { host.style.cssText = 'display:flex;flex-direction:column;height:100%;min-height:0'; return host; }
  return h('div', { class: 'note' }, 'A edição pelo texto precisa da interface nova. Abra Inteligência para ver a transcrição.');
}

/** Revisar: check-up do vídeo e edições automáticas (ilha React). */
function reviewTab() {
  const host = islandHost('review', {});
  if (host) { host.style.cssText = 'display:flex;flex-direction:column;height:100%;min-height:0'; return host; }
  return h('div', { class: 'note' }, 'O check-up precisa da interface nova.');
}

function libraryIsland(variant) {
  return islandHost(variant === 'audio' ? 'audio-library' : 'media-library', {
    variant,
    importMessage: importMsg,
    onImport: accept => pickFiles(accept),
    onRelinkAll: () => openRelinkModal(state.projectId, state.project?.title, {
      onRelinked: async () => { await Promise.all([refreshMedias(), reloadTimeline(true)]); }
    })
  });
}

function mediaTab() {
  if (hasIsland('media-library')) return libraryIsland('visual');
  // máscaras de profundidade e fundos gerados são mídia derivada (geridas pelo efeito, não pelo usuário)
  const items = state.medias.filter(m => m.kind !== 'audio' && !/^(matte|bgplate|evidence)_|-invertido-[a-f0-9]{8}\.(mp4|m4a)$/i.test(m.name));
  const tabMissing = items.filter(isMissingMedia).length;
  const grid = h('div', { class: 'media-grid' }, items.map(m => {
    const isMissing = isMissingMedia(m);
    const el = h('div', {
      class: `media${isMissing ? ' missing' : ''}`,
      title: isMissing
        ? `${m.displayName || m.name}\nArquivo ausente — clique em Relinkar mídia`
        : `${m.displayName || m.name}\nClique duplo ou + para adicionar no playhead · Botão direito para opções`,
      ondblclick: () => (isMissing ? relinkMedia(m) : A.addMedia(m)),
      oncontextmenu: ev => openMediaMenu(ev, m)
    },
    h('div', {
      class: 'th',
      style: isMissing ? null : { backgroundImage: `url(${thumbUrl(m.name)})` }
    }, isMissing ? h('span', { class: 'warn-ic', html: desktopIcon('warn', 20) }) : null),
    isMissing
      ? h('span', { class: 'badge missing' }, 'Mídia ausente')
      : (m.kind === 'image' ? h('span', { class: 'badge' }, 'IMG') : h('span', { class: 'dur' }, fmtDur(m.duration))),
    !isMissing && m.proxy?.status === 'running' ? h('span', { class: 'badge' }, `proxy ${Math.round(m.proxy.progress || 0)}%`) : null,
    h('div', { class: 'nm' }, m.displayName || m.name),
    !isMissing && m.contentChangedAt ? h('span', { class: 'badge', title: `Arquivo substituído (${m.contentChangedAt.slice(0, 16).replace('T', ' ')}): miniaturas, proxy e forma de onda refeitos; análise e transcrição marcadas para nova análise.` }, 'conteúdo novo') : null,
    !isMissing && m.duplicateOf ? h('span', { class: 'badge', title: `Mesmo conteúdo de ${m.duplicateOf}` }, 'duplicada') : null,
    isMissing ? h('button', { class: 'btn sm relink-btn', title: 'Localizar arquivo movido', onclick: ev => { ev.stopPropagation(); relinkMedia(m); } }, 'Relinkar mídia') : null,
    h('button', { class: 'del', title: 'Remover do projeto', html: icon('trash'), onclick: ev => { ev.stopPropagation(); removeMedia(m); } }),
    !isMissing ? h('button', { class: 'reveal', title: 'Revelar no Explorador', html: desktopIcon('folder', 12), onclick: ev => { ev.stopPropagation(); revealMedia(m); } }) : null,
    !isMissing ? h('button', { class: 'add', title: 'Adicionar no playhead', html: icon('plus'), onclick: ev => { ev.stopPropagation(); A.addMedia(m); } }) : null);
    return isMissing ? el : draggable(el, { kind: 'media', media: m });
  }));
  return [
    head('Mídia do projeto', h('button', { class: 'btn sm primary', onclick: () => pickFiles('video/*,image/*,audio/*') }, 'Importar')),
    missingMediaBanner(tabMissing),
    importNote(),
    items.length ? grid : h('div', { class: 'dropzone' }, h('div', { html: icon('media', 26) }), h('div', { style: { marginTop: '6px' } }, 'Importe ou solte vídeos e imagens aqui'))
  ];
}

function audioTab() {
  if (hasIsland('audio-library')) return libraryIsland('audio');
  const items = state.medias.filter(m => m.kind === 'audio' && !/-invertido-[a-f0-9]{8}\.m4a$|^composto_[\w-]+\.wav$/i.test(m.name));
  const tabMissing = items.filter(isMissingMedia).length;
  const withAudio = selectedClips().filter(c => clipKind(c) === 'video');
  return [
    head('Áudio', h('button', { class: 'btn sm primary', onclick: () => pickFiles('audio/*') }, 'Importar')),
    missingMediaBanner(tabMissing),
    importNote(),
    items.length ? items.map(m => {
      const isMissing = isMissingMedia(m);
      const row = h('div', {
        class: `audio-row${isMissing ? ' missing' : ''}`,
        title: isMissing ? 'Arquivo de áudio ausente — clique em Relinkar' : 'Arraste para uma faixa de áudio · Botão direito para opções',
        ondblclick: () => (isMissing ? relinkMedia(m) : A.addMedia(m)),
        oncontextmenu: ev => openMediaMenu(ev, m)
      },
      h('span', { class: 'muted', html: icon('audio', 15) }),
      h('div', { class: 'nm' }, m.displayName || m.name,
        // mesmos selos dos cartões de vídeo/imagem: áudio substituído também invalida forma de onda, análise e transcrição
        !isMissing && m.contentChangedAt ? h('span', { class: 'tagc warn', style: { marginLeft: '6px' }, title: `Arquivo substituído (${m.contentChangedAt.slice(0, 16).replace('T', ' ')}): forma de onda refeita; análise e transcrição marcadas para nova análise.` }, 'conteúdo novo') : null,
        !isMissing && m.duplicateOf ? h('span', { class: 'tagc', style: { marginLeft: '6px' }, title: `Mesmo conteúdo de ${m.duplicateOf}` }, 'duplicada') : null),
      isMissing ? h('span', { class: 'tagc warn' }, 'Ausente') : h('span', { class: 'muted' }, fmtDur(m.duration)),
      isMissing
        ? h('button', { class: 'btn sm', title: 'Relinkar mídia', onclick: () => relinkMedia(m) }, 'Relinkar')
        : h('button', { class: 'ib', title: 'Adicionar no playhead', html: icon('plus', 14), onclick: () => A.addMedia(m) }),
      !isMissing ? h('button', { class: 'ib', title: 'Revelar no Explorador', html: desktopIcon('folder', 14), onclick: () => revealMedia(m) }) : null,
      h('button', { class: 'ib', title: 'Remover do projeto', html: icon('trash', 14), onclick: () => removeMedia(m) }));
      return isMissing ? row : draggable(row, { kind: 'media', media: m });
    })
      : h('div', { class: 'dropzone' }, h('div', { html: icon('audio', 26) }), h('div', { style: { marginTop: '6px' } }, 'Importe músicas, narrações e efeitos sonoros')),
    h('div', { class: 'note' }, 'Músicas vão para a faixa Música; narrações e efeitos podem ser soltos em qualquer faixa de áudio. Volume, fades e balanço ficam no painel de propriedades.'),
    h('button', { class: 'btn sm', disabled: !withAudio.length, onclick: A.detachAudio, html: `${icon('detach', 14)} Separar áudio do vídeo selecionado` })
  ];
}

function presetPreview(p) {
  const s = p.style || {};
  return h('span', { style: {
    fontFamily: s.fontFamily || 'Segoe UI', fontWeight: s.bold ? 700 : 400, fontStyle: s.italic ? 'italic' : 'normal', color: s.color || '#fff',
    textTransform: s.uppercase ? 'uppercase' : 'none', letterSpacing: s.letterSpacing ? `${Math.min(3, s.letterSpacing / 4)}px` : '0',
    fontSize: '14px', lineHeight: 1.15, padding: s.bgOpacity > 0 ? '3px 7px' : 0, borderRadius: '3px',
    background: s.bgOpacity > 0 ? s.bgColor || '#000' : 'transparent', borderLeft: s.accentBar ? `3px solid ${s.accentColor || '#eeb879'}` : 'none',
    textShadow: s.strokeWidth ? '0 0 2px #000, 0 0 2px #000' : s.shadowOpacity ? '0 1px 3px #000' : 'none', whiteSpace: 'pre-line'
  } }, (p.text || p.label).split('\n').slice(0, 2).join('\n'));
}

/** Linha "em que clipe isto vai agir": nome do clipe selecionado (ou o que fazer quando não há seleção). */
function targetLine(clip, emptyText, extra = null) {
  return clip
    ? h('div', { class: 'pn-target' }, h('span', { class: 'grow' }, h('b', {}, clip.label || clip.mediaName || 'Clipe selecionado')), extra)
    : h('div', { class: 'pn-target is-empty' }, h('span', { class: 'grow' }, emptyText));
}

function textTab() {
  const presets = Object.entries(C.TEXT_PRESETS).filter(([k, p]) => k !== 'caption' && !p.caption);
  return h('div', { class: 'pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Texto'),
      hint('Clique num estilo para adicionar no playhead, ou arraste para a timeline. Depois, mude o conteúdo, a fonte, as cores e a animação nas propriedades — ou direto no player.'),
      h('button', { class: 'btn sm icon', title: 'Adicionar texto no playhead', 'aria-label': 'Adicionar texto no playhead', html: icon('plus', 14), onclick: () => A.addText('minimal') })),
    h('div', { class: 'tile-grid' }, presets.map(([key, p]) => draggable(
      tile({ stage: h('span', { class: `tx-sample${p.style?.accentBar ? ' low' : ''}` }, presetPreview(p)), name: p.label, onclick: () => A.addText(key) }),
      { kind: 'text', preset: key }))));
}

/* ---------- Legendas ---------- */

const parseTime = v => {
  const parts = String(v).trim().replace(',', '.').split(':').map(Number);
  if (parts.some(n => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
};
const showTime = t => { const m = Math.floor(t / 60); return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`; };

async function pollCaptionJob() {
  if (!capJob) return;
  try {
    const { job } = await api(`/projects/${state.projectId}/captions/jobs/${capJob.id}`);
    capJob = job;
    if (job.status === 'running') { setTimeout(pollCaptionJob, 700); if (state.libraryTab === 'captions') updateJobUi(); return; }
    if (job.status === 'completed') { toast(job.step); await reloadTimeline(true); }
    else if (job.status === 'failed') toast(job.error || 'Falha ao gerar legendas', true);
    capJob = null;
  } catch (err) { toast(err.message, true); capJob = null; }
  if (state.libraryTab === 'captions') render();
}
function updateJobUi() {
  const bar = bodyEl.querySelector('.progress i');
  const step = bodyEl.querySelector('.job-step');
  if (bar && capJob) bar.style.width = `${capJob.progress}%`;
  if (step && capJob) step.textContent = `${capJob.step} — ${capJob.progress}%`;
}

async function generateCaptions(opts) {
  try {
    const sel = selectedClips().filter(c => c.mediaName && c.type !== 'text' && c.type !== 'caption' && clipKind(c) !== 'image');
    const { job } = await api(`/projects/${state.projectId}/captions/generate`, { json: { ...opts, clipIds: opts.onlySelected ? sel.map(c => c.id) : undefined } });
    capJob = job;
    render();
    pollCaptionJob();
  } catch (err) { toast(err.message, true); }
}

function importSrt() {
  const input = document.getElementById('srt-input');
  input.value = '';
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const res = await api(`/projects/${state.projectId}/captions/import`, { json: { srt: await file.text(), replaceExisting: true } });
      toast(`${res.imported} legendas importadas`);
      await reloadTimeline(true);
    } catch (err) { toast(err.message, true); }
  };
  input.click();
}

const CAP_LANGS = [['auto', 'Detectar sozinho'], ['pt', 'Português'], ['en', 'Inglês'], ['es', 'Espanhol']];
const CAP_MODELS = [['small', 'Equilibrado'], ['tiny', 'Mais rápido'], ['base', 'Rápido'], ['medium', 'Mais preciso'], ['large-v3-turbo', 'Máxima precisão']];
const CAP_NAMES = { caption: 'Padrão', highlight: 'Destacada', minimal: 'Minimalista' };
const KINETIC_LABEL = { karaoke: 'acende ao falar', pop: 'salta ao falar', highlight: 'destaca ao falar', reveal: 'entra ao falar', heat: 'brilha ao falar' };

/** Prévia de um estilo de legenda: a segunda palavra mostra a cor da palavra falada nos estilos cinéticos. */
function capPreview(p) {
  const s = p.style || {};
  const kin = s.kinetic?.mode && s.kinetic.mode !== 'none' ? s.kinetic : null;
  const words = ['Sua', 'legenda']; // curta de propósito: cabe no cartão e mostra a palavra falada
  const stroke = s.strokeWidth ? `0 0 ${Math.min(3, s.strokeWidth / 2.5)}px ${s.strokeColor || '#000'}, 0 0 1px ${s.strokeColor || '#000'}` : s.shadowOpacity ? '0 1px 4px rgba(0,0,0,.8)' : 'none';
  return h('span', { class: 'cap-sample', style: {
    fontFamily: `"${s.fontFamily || 'Segoe UI'}", "Segoe UI", sans-serif`, fontWeight: s.bold ? 800 : 400, fontStyle: s.italic ? 'italic' : 'normal',
    textTransform: s.uppercase ? 'uppercase' : 'none', color: s.color || '#fff', textShadow: stroke, textAlign: s.align === 'left' ? 'left' : 'center',
    background: s.bgOpacity > 0 ? s.bgColor || '#000' : 'transparent', padding: s.bgOpacity > 0 ? '3px 7px' : 0, borderRadius: s.bgOpacity > 0 ? `${Math.min(6, (s.bgRadius || 0) / 2)}px` : 0,
    borderLeft: s.accentBar ? `3px solid ${s.accentColor || '#ffcc00'}` : 'none'
  } }, words.map((w, i) => h('span', { style: kin && i === 1 ? { color: kin.activeColor || '#E8B04B' } : kin?.mode === 'karaoke' && i > 1 ? { opacity: kin.inactiveOpacity ?? 0.55 } : {} }, (i ? ' ' : '') + w)));
}

/** Grade de estilos: sem legendas escolhe o estilo do gerador; com legendas, um clique troca o de todas. */
function captionStyles(caps) {
  const counts = {};
  for (const c of caps) { const k = c.style?.preset || 'caption'; counts[k] = (counts[k] || 0) + 1; }
  const current = caps.length ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : capOpts.stylePreset;
  const pick = key => {
    if (!caps.length) { capOpts.stylePreset = key; return render(); }
    if (key !== current || Object.keys(counts).length > 1) commit({ type: 'styleAllCaptions', preset: key }, `Legendas: ${CAP_NAMES[key] || C.TEXT_PRESETS[key].label}`);
  };
  return h('div', { class: 'tile-grid c3 cap-styles', role: 'group', 'aria-label': 'Estilo das legendas' }, C.CAPTION_PRESETS.map(key => {
    const p = C.TEXT_PRESETS[key];
    const mode = p.style?.kinetic?.mode;
    return tile({ stage: capPreview(p), name: CAP_NAMES[key] || p.label, on: current === key, badge: 'none',
      title: [mode ? `Palavra por palavra: ${KINETIC_LABEL[mode] || mode}` : null, caps.length ? 'Clique para aplicar a todas as legendas' : 'Estilo das legendas geradas'].filter(Boolean).join(' · '),
      onclick: () => pick(key) });
  }));
}
// escolhas do gerador: ficam entre um desenho e outro do painel (antes voltavam ao padrão a cada atualização)
const capOpts = { language: 'auto', model: 'small', stylePreset: 'caption', onlySelected: false };
/** com legendas já na timeline, o gerador fica recolhido atrás de "Refazer da fala" */
let capRedo = false;

function captionsTab() {
  const caps = state.timeline.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start);
  if (whisper === null) { whisper = false; api(`/projects/${state.projectId}/captions/status`).then(s => { whisper = s; if (state.libraryTab === 'captions') render(); }).catch(() => { whisper = { available: false }; }); }
  const sel = (key, options) => h('select', { onchange: e => { capOpts[key] = e.target.value; } }, options.map(([v, l]) => h('option', { value: v, selected: capOpts[key] === v }, l)));
  const addManual = () => commit({ type: 'addText', asCaption: true, preset: 'caption', text: 'Nova legenda', start: state.playhead, duration: 3 }, 'Adicionar legenda');
  const exportSrt = () => { const a = h('a', { href: apiUrl(`/projects/${encodeURIComponent(state.projectId)}/captions/export`), download: 'legendas.srt' }); document.body.append(a); a.click(); a.remove(); };
  const clearAll = () => { if (confirm('Remover todas as legendas?')) commit({ type: 'deleteClips', clipIds: caps.map(c => c.id) }, 'Remover legendas'); };
  const menu = () => [
    { label: 'Importar arquivo SRT', icon: 'download', action: importSrt },
    { label: 'Exportar SRT', icon: 'export', disabled: !caps.length, action: exportSrt },
    '-',
    { label: 'Remover todas as legendas', icon: 'trash', disabled: !caps.length, action: clearAll }
  ];
  const out = [h('div', { class: 'pn-head' }, h('b', {}, 'Legendas'),
    hint('A transcrição roda neste computador sobre a fala da timeline; faixas de música são ignoradas, e “Mais preciso” demora mais. Para mudar o estilo de todas, selecione uma legenda e use “Aplicar a todas as legendas” nas propriedades.'),
    h('button', { class: 'btn sm icon', title: 'Adicionar legenda no playhead', 'aria-label': 'Adicionar legenda no playhead', html: icon('plus', 14), onclick: addManual }),
    moreButton(menu))];

  if (capJob) {
    out.push(h('div', { class: 'pn-banner' }, h('div', { class: 'grow' },
      h('b', { class: 'job-step' }, `${capJob.step} — ${capJob.progress}%`),
      h('div', { class: 'pn-progress progress' }, h('i', { style: { width: `${capJob.progress}%` } })),
      h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', onclick: () => api(`/projects/${state.projectId}/captions/jobs/${capJob.id}`, { method: 'DELETE' }).catch(() => {}) }, 'Cancelar')))));
  } else if (caps.length && !capRedo) {
    out.push(h('div', { class: 'pn-row' }, h('button', { class: 'btn sm ghost', title: 'Gera de novo a partir da fala, substituindo as legendas atuais', onclick: () => { capRedo = true; render(); } }, h('span', { html: icon('refresh', 13) }), 'Refazer da fala')));
  } else {
    const ready = Boolean(whisper?.available);
    // fala da timeline já transcrita (a importação transcreve sozinha): não pergunta modelo nem idioma de novo
    const speech = [...new Set(state.timeline.clips.filter(c => c.mediaName && ['video', 'audio'].includes(clipKind(c))).map(c => c.mediaName))].map(n => state.medias.find(m => m.name === n)).filter(m => m && !/^lib-/.test(m.name));
    const transcribed = speech.length > 0 && speech.every(m => m.hasTranscript);
    out.push(h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, caps.length ? 'Refazer da fala' : 'Gerar da fala',
        caps.length ? h('button', { class: 'btn sm icon', title: 'Fechar', 'aria-label': 'Fechar', html: icon('x', 12), onclick: () => { capRedo = false; render(); } }) : null),
      h('div', { class: 'pn-card' },
        transcribed
          ? chip('Fala já transcrita', 'ok', { plain: true, title: 'As legendas usam a transcrição que já existe; nada é transcrito de novo' })
          : h('div', { class: 'pn-grid2' }, field('Idioma', sel('language', CAP_LANGS)), field('Transcrição', sel('model', CAP_MODELS))),
        h('label', { class: 'pn-check' }, h('input', { type: 'checkbox', checked: capOpts.onlySelected, onchange: e => { capOpts.onlySelected = e.target.checked; } }), 'Só os clipes selecionados'),
        whisper && !ready ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, h('b', {}, 'Transcrição ainda não instalada'),
          h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm primary', onclick: () => openDesktopSettings('whisper') }, 'Abrir configurações')))) : null,
        h('div', { class: 'pn-row' },
          h('button', { class: 'btn primary grow', disabled: !ready, onclick: () => { capRedo = false; generateCaptions(transcribed ? { ...capOpts, model: undefined } : capOpts); } }, caps.length ? 'Gerar de novo' : 'Gerar legendas'),
          h('button', { class: 'btn icon', title: 'Modelos de transcrição', 'aria-label': 'Modelos de transcrição', onclick: () => openDesktopSettings('whisper'), html: icon('gear', 14) })))));
  }

  out.push(h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Estilo'), captionStyles(caps)));

  if (caps.length) {
    const list = h('div', { class: 'cap-list' });
    for (const c of caps) {
      const active = state.playhead >= c.start && state.playhead < c.start + c.duration;
      const setTimes = (startStr, endStr) => {
        const s = parseTime(startStr), e = parseTime(endStr);
        if (s === null || e === null || e <= s) return toast('Tempo inválido (use m:ss.cc)', true);
        commit([{ type: 'moveClip', clipId: c.id, start: s }, { type: 'setClip', clipId: c.id, duration: Math.round((e - s) * 1000) / 1000 }], 'Ajustar tempo da legenda');
      };
      const inS = h('input', { 'aria-label': 'Início', value: showTime(c.start), onchange: () => setTimes(inS.value, inE.value) });
      const inE = h('input', { 'aria-label': 'Fim', value: showTime(c.start + c.duration), onchange: () => setTimes(inS.value, inE.value) });
      list.append(h('div', { class: `cap-row${active ? ' on' : ''}`, dataset: { cap: c.id } },
        h('div', { class: 'tm' }, inS, '→', inE, h('span', { style: { flex: 1 } }),
          h('button', { class: 'btn sm icon', title: 'Ir para esta legenda', 'aria-label': 'Ir para esta legenda', html: icon('target', 12), onclick: () => { setPlayhead(c.start + 0.01); select(c.id); } }),
          h('button', { class: 'btn sm icon', title: 'Remover', 'aria-label': 'Remover legenda', html: icon('trash', 12), onclick: () => commit({ type: 'deleteClips', clipIds: [c.id] }, 'Remover legenda') })),
        h('textarea', { rows: 2, 'aria-label': 'Texto da legenda', value: c.text || '', onfocus: () => { state.busy = false; },
          oninput: e => { c.text = e.target.value; c.label = e.target.value.slice(0, 40); requestRender(); commitSoon(`cap-${c.id}`, { type: 'setClip', clipId: c.id, text: e.target.value }, 'Editar legenda', 600); } })));
    }
    out.push(h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Na timeline', h('span', { class: 'pn-count' }, String(caps.length))), list));
  } else if (!capJob) {
    out.push(h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhuma legenda ainda'),
      h('div', { class: 'pn-actions', style: { justifyContent: 'center', marginTop: '8px' } },
        h('button', { class: 'btn sm', onclick: addManual }, 'Escrever legenda'),
        h('button', { class: 'btn sm', onclick: importSrt }, 'Importar SRT'))));
  }
  return h('div', { class: 'pn' }, out);
}

/* ---------- Prévia ao passar o mouse: o efeito aparece no vídeo do usuário, no monitor, sem aplicar ---------- */
let hoverRaf = 0, hoverOn = false;
function endHoverPreview() {
  if (!hoverOn) return;
  hoverOn = false;
  cancelAnimationFrame(hoverRaf);
  setPreviewTime(null);
}
/**
 * Passar o mouse em `el` mostra `clip` com a mudança de `make` no monitor. Sem `span` o quadro fica parado
 * (no playhead, se ele está sobre o clipe); com `span` = [início, duração] o trecho toca em laço.
 */
function hoverPreview(el, clip, make, span = null) {
  if (!clip) return el;
  el.addEventListener('mouseenter', () => {
    const live = state.timeline?.clips.find(c => c.id === clip.id);
    if (!live || state.playing) return;
    endHoverPreview();
    const changed = make(live);
    if (!changed) return;
    const tl = { ...state.timeline, clips: state.timeline.clips.map(c => (c === live ? changed : c)) };
    hoverOn = true;
    if (!span) {
      const inside = state.playhead >= live.start && state.playhead < live.start + live.duration;
      return setPreviewTime(inside ? state.playhead : live.start + Math.min(live.duration / 2, 1), tl, { quiet: true });
    }
    const [from, len] = span(live);
    const t0 = performance.now();
    const tick = () => {
      // toca o trecho e segura meio segundo no fim antes de recomeçar
      const t = ((performance.now() - t0) / 1000) % (len + 0.5);
      setPreviewTime(from + Math.min(t, len), tl, { quiet: true });
      hoverRaf = requestAnimationFrame(tick);
    };
    tick();
  });
  el.addEventListener('mouseleave', endHoverPreview);
  el.addEventListener('click', endHoverPreview, true);
  return el;
}

/** Miniatura de uma transição: A (quente) → B (frio), com a mesma conta do preview e da exportação. Parada mostra o meio. */
function txStage(type) {
  const C = window.CSCompositor, W = 160, H = 90, meta = TRANSITIONS.find(t => t.id === type);
  const cv = h('canvas', { class: 'tx', width: W, height: H });
  const c = cv.getContext('2d');
  const side = (c0, c1, pose) => {
    if (pose.alpha <= 0) return;
    c.save();
    if (pose.wipe) { C.wipePath(c, pose.wipe, W, H); c.clip(); }
    c.globalAlpha = Math.min(1, pose.alpha);
    c.filter = pose.blur ? `blur(${(pose.blur * W / 1280).toFixed(2)}px)` : 'none';
    c.translate(W / 2 + pose.dx, H / 2 + pose.dy); c.rotate(pose.rot * Math.PI / 180); c.scale(pose.sm, pose.sm);
    const g = c.createLinearGradient(-W / 2, -H / 2, W / 2, H / 2); g.addColorStop(0, c0); g.addColorStop(1, c1);
    c.fillStyle = g; c.fillRect(-W / 2, -H / 2, W, H);
    c.restore();
  };
  const still = { alpha: 1, dx: 0, dy: 0, sm: 1, rot: 0, blur: 0, wipe: null };
  const draw = p => {
    c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1; c.filter = 'none'; c.fillStyle = '#000'; c.fillRect(0, 0, W, H);
    // fade: o clipe anterior some no preto e só então o novo aparece; flash: corte seco com clarão
    const pIn = type === 'fade' ? Math.max(0, p * 2 - 1) : p;
    if (meta.overlap) side('#8a5a33', '#d9a161', C.transitionPose(type, p, W, H, true));
    else if (type === 'fade') side('#8a5a33', '#d9a161', { ...still, alpha: 1 - Math.min(1, p * 2) });
    const pose = C.transitionPose(type, pIn, W, H, false);
    side('#1d4470', '#58a0d8', pose);
    if (pose.flash) { c.globalAlpha = pose.flash; c.fillStyle = '#fff'; c.fillRect(0, 0, W, H); c.globalAlpha = 1; }
  };
  let raf = 0;
  cv.play = () => {
    cancelAnimationFrame(raf);
    const t0 = performance.now();
    // 0,3 s parado em A, 1,1 s de transição, 0,6 s parado em B
    const tick = () => { const t = ((performance.now() - t0) / 1000) % 2; draw(Math.min(1, Math.max(0, (t - 0.3) / 1.1))); raf = requestAnimationFrame(tick); };
    tick();
  };
  cv.stop = () => { cancelAnimationFrame(raf); draw(type === 'flash' ? 0.25 : 0.5); };
  cv.stop();
  return cv;
}

function transitionsTab() {
  const clip = primaryClip();
  const cur = clip?.transitionIn?.type || 'none';
  const canApply = clip && clip.type !== 'audio';
  const dur = clip?.transitionIn?.duration || transDur;
  const apply = () => { if (canApply && cur !== 'none') A.applyTransition(cur, transDur, clip.id); };
  const num = h('input', { type: 'number', min: 0.1, max: 3, step: 0.05, value: dur, 'aria-label': 'Duração em segundos', onchange: e => { transDur = Math.max(0.1, +e.target.value || 0.5); apply(); } });
  const curLabel = TRANSITIONS.find(t => t.id === cur)?.label;
  const groups = [...new Set(TRANSITIONS.map(t => t.group))];
  const one = ({ id: type, label }) => {
    const stage = txStage(type);
    const el = tile({ stage, name: label, on: Boolean(canApply) && cur === type, title: 'Passe o mouse para ver no seu vídeo · clique para aplicar na entrada do clipe · arraste até um corte na timeline', onclick: () => A.applyTransition(type, transDur) });
    el.addEventListener('mouseenter', stage.play); el.addEventListener('focus', stage.play);
    el.addEventListener('mouseleave', stage.stop); el.addEventListener('blur', stage.stop);
    return draggable(hoverPreview(el, canApply ? clip : null,
      c => ({ ...c, transitionIn: { ...(c.transitionIn || {}), type, duration: Math.min(transDur, c.duration) } }),
      c => [c.start, Math.min(transDur, c.duration) + 0.3]), { kind: 'transition', type });
  };
  return h('div', { class: 'pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Transições'),
      hint('Clique para aplicar na entrada do clipe selecionado, ou arraste até um corte na timeline. A transição usa o final do clipe anterior da mesma faixa e sai igual no preview e na exportação.'),
      canApply && cur !== 'none' ? h('button', { class: 'btn sm', title: 'Volta ao corte seco', onclick: () => A.applyTransition('none', transDur, clip.id) }, 'Remover') : null),
    targetLine(canApply ? clip : null, 'Selecione o clipe que entra', canApply ? chip(curLabel || 'Corte seco', curLabel ? 'accent' : '', { plain: true, title: 'Transição de entrada deste clipe' }) : null),
    h('div', { class: 'pn-slider' }, h('span', {}, 'Duração'),
      h('input', { type: 'range', min: 0.1, max: 2, step: 0.05, value: dur, 'aria-label': 'Duração da transição', oninput: e => { transDur = +e.target.value; num.value = transDur; }, onchange: apply }), num),
    h('div', { class: 'tile-grid c3' }, groups.flatMap(g => [h('div', { class: 'tile-group' }, g), ...TRANSITIONS.filter(t => t.group === g).map(one)])));
}

function effectsTab() {
  const clips = selectedClips().filter(c => c.type !== 'audio');
  const clip = clips[clips.length - 1];
  // clicar num efeito aplicado remove; a intensidade fica no painel de propriedades
  const toggleFx = (type, amount) => {
    if (!clip) return toast('Selecione um clipe de vídeo, imagem ou texto');
    const has = (clip.effects || []).some(e => e.type === type);
    commit({ type: 'setEffects', clipId: clip.id, effects: has ? clip.effects.filter(e => e.type !== type) : [...(clip.effects || []), { type, amount, enabled: true }] }, has ? 'Remover efeito' : 'Adicionar efeito');
  };
  const setAnim = (side, type) => {
    if (!clip) return toast('Selecione um clipe');
    commit(clips.map(c => ({ type: 'setClip', clipId: c.id, animation: { ...(c.animation || {}), [side]: { type, duration: c.animation?.[side]?.duration || 0.5 } } })), 'Animação');
  };
  const animGrid = side => h('div', { class: 'tile-grid c4' }, [['none', 'Nenhuma'], ...ANIMS].map(([type, label]) =>
    hoverPreview(
      tile({ stage: h('span', { class: 'an', dataset: { a: type, side } }, h('i')), name: label, badge: 'none', on: Boolean(clip) && (clip.animation?.[side]?.type || 'none') === type, onclick: () => setAnim(side, type) }),
      clip,
      c => ({ ...c, animation: { ...(c.animation || {}), [side]: { type, duration: Math.min(c.animation?.[side]?.duration || 0.5, c.duration) } } }),
      c => { const d = Math.min(c.animation?.[side]?.duration || 0.5, c.duration); return side === 'in' ? [c.start, d + 0.3] : [Math.max(c.start, c.start + c.duration - d - 0.3), d + 0.3 - 0.04]; })));
  const applied = (clip?.effects || []).length;
  return h('div', { class: 'pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Efeitos'), hint('Clique para aplicar; clique de novo para remover. Intensidade, máscara, chroma key e modos de mesclagem ficam nas propriedades do clipe.')),
    targetLine(clip, 'Selecione um clipe na timeline', applied ? chip(`${applied} efeito${applied > 1 ? 's' : ''}`, 'accent', { plain: true }) : null),
    h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Filtros'),
      h('div', { class: 'tile-grid c3' }, EFFECTS.map(([type, label, amount]) =>
        hoverPreview(
          tile({ stage: h('span', { class: 'fx', dataset: { f: type } }), name: label, on: Boolean(clip?.effects?.some(e => e.type === type)), title: 'Passe o mouse para ver no seu vídeo · clique para aplicar; clique de novo para remover', onclick: () => toggleFx(type, amount) }),
          clip,
          // já aplicado: a prévia mostra o clipe sem ele (é o que o clique faz)
          c => ({ ...c, effects: (c.effects || []).some(e => e.type === type) ? c.effects.filter(e => e.type !== type) : [...(c.effects || []), { type, amount, enabled: true }] }))))),
    h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Entrada'), animGrid('in')),
    h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Saída'), animGrid('out')));
}

function motionTab() {
  if (state.projectId && motionLoadedRev !== state.projectId) {
    motionLoadedRev = state.projectId;
    refreshCompositions();
  }
  const tpl = MOTION_TEMPLATES.find(t => t.id === motionDraft.template) || MOTION_TEMPLATES[0];
  const attachComp = async (comp, startSec = snapFrame(state.playhead)) => {
    try {
      toast(`Inserindo "${comp.name || comp.id}"…`);
      await api(`/projects/${state.projectId}/compositions/${encodeURIComponent(comp.id)}/attach`, {
        json: {
          trackId: 'ov1',
          start: Math.max(0, startSec),
          duration: comp.duration || 4,
          expectedRevision: state.timeline?.revision
        }
      });
      await Promise.all([refreshMedias(), reloadTimeline(true), refreshCompositions()]);
      toast('Composição inserida na faixa de sobreposição');
    } catch (err) { toast(err.message, true); }
  };
  const createAndAttach = async () => {
    if (motionDraft.busy) return;
    motionDraft.busy = true;
    render();
    try {
      await api(`/projects/${state.projectId}/compositions`, {
        json: {
          template: motionDraft.template,
          name: motionDraft.text || tpl.name,
          text: motionDraft.text || 'Phanes',
          title: motionDraft.text || 'Phanes',
          subtitle: motionDraft.subtitle,
          eyebrow: motionDraft.eyebrow,
          tag: motionDraft.eyebrow,
          beforeLabel: motionDraft.beforeLabel,
          afterLabel: motionDraft.afterLabel,
          metricDelta: motionDraft.metricDelta,
          chapterNumber: motionDraft.chapterNumber,
          duration: Math.max(0.5, Math.min(30, Number(motionDraft.duration) || tpl.defaultDuration)),
          style: { palette: motionDraft.palette }
        }
      });
      await refreshCompositions();
      toast('Composição criada. Abra Creative → Projeto para renderizar, revisar e inserir.');
    } catch (err) {
      toast(err.message, true);
    } finally {
      motionDraft.busy = false;
      render();
    }
  };
  const previewComp = comp => {
    openModal({
      title: comp.name || comp.template,
      width: 760,
      body: comp.renderedMediaName ? h('video', { src: mediaUrl(comp.renderedMediaName, false), controls: true, style: { width: '100%' } }) : h('div', { class: 'note' }, 'Abra Creative → Projeto para renderizar e revisar esta composição.')
    });
  };
  const comps = state.compositions || [];
  const text = (key, placeholder) => h('input', { type: 'text', placeholder, value: motionDraft[key], oninput: e => { motionDraft[key] = e.target.value; } });
  const accent = (MOTION_PALETTES.find(p => p[0] === motionDraft.palette) || MOTION_PALETTES[0])[3];
  const form = h('div', { class: 'pn-card' },
    field('Título', text('text', 'Texto principal')),
    motionDraft.template === 'before-after-comparison'
      ? h('div', { class: 'motion-pair' }, field('Antes', text('beforeLabel', 'Antes')), field('Depois', text('afterLabel', 'Depois')), field('Diferença', text('metricDelta', '+42%')))
      : field('Subtítulo', text('subtitle', 'Descrição curta')),
    (motionDraft.template === 'cinematic-title' || motionDraft.template === 'lower-third-minimal')
      ? field('Etiqueta acima do título', text('eyebrow', 'Ex.: DESTAQUE'))
      : motionDraft.template === 'chapter-card' ? field('Número do capítulo', text('chapterNumber', 'Ex.: 01')) : null,
    h('div', { class: 'motion-opts' },
      h('div', { class: 'pn-field' }, h('span', {}, 'Cores'), h('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Cores' }, MOTION_PALETTES.map(([v, l, bg, ac]) =>
        h('button', { type: 'button', class: `swatch${v === motionDraft.palette ? ' on' : ''}`, role: 'radio', 'aria-checked': String(v === motionDraft.palette), title: l, 'aria-label': l, style: `background:${bg};--sw-accent:${ac}`, onclick: () => { motionDraft.palette = v; render(); } })))),
      field('Duração (s)', h('input', { type: 'number', min: 0.5, max: 30, step: 0.5, value: motionDraft.duration, onchange: e => { motionDraft.duration = Math.max(0.5, Math.min(30, +e.target.value || tpl.defaultDuration)); } }))),
    h('button', { class: 'btn primary block', disabled: motionDraft.busy, onclick: createAndAttach }, motionDraft.busy ? 'Criando composição…' : 'Criar composição'));
  return h('div', { class: 'pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Motion'),
      hint('Cenas editáveis: clique para inserir no playhead (ou arraste para a timeline) e edite cada camada no preview e no Inspetor. Composições renderizadas: escolha o modelo, preencha os textos e crie; renderize e revise em Creative → Projeto.'),
      h('button', { class: 'btn sm icon', title: 'Atualizar lista', 'aria-label': 'Atualizar lista', html: icon('refresh', 14), onclick: refreshCompositions })),
    h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Cenas editáveis'), scenesGallery({ setDragItem })),
    h('div', { class: 'pn-title' }, 'Composições renderizadas'),
    h('div', { class: 'tile-grid', style: `--gl-accent:${accent}` }, MOTION_TEMPLATES.map(t =>
      tile({ stage: h('span', { html: glyph(t.glyph), style: { display: 'contents' } }), name: t.name, meta: `${t.category.split(' · ')[0]} · ${t.defaultDuration} s`, badge: 'none', on: motionDraft.template === t.id, title: t.name,
        onclick: () => { motionDraft.template = t.id; motionDraft.duration = t.defaultDuration; render(); } }))),
    h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, tpl.name), form),
    comps.length ? h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'No projeto', h('span', { class: 'pn-count' }, String(comps.length))),
      comps.map(c => h('div', { class: 'motion-comp' },
            h('div', { class: 'motion-comp-info' }, h('b', {}, c.name || c.template), h('span', {}, `${MOTION_TEMPLATES.find(t => t.id === c.template)?.name || c.template} · ${c.duration} s`)),
            h('div', { class: 'row' },
              h('button', { class: 'btn sm', title: 'Ver o vídeo renderizado', onclick: () => previewComp(c) }, 'Ver'),
              h('button', { class: 'btn sm primary', title: 'Inserir na faixa de sobreposição, no playhead', onclick: () => attachComp(c, snapFrame(state.playhead)) }, 'Inserir'))))) : null);
}

function render() {
  if (!bodyEl || !state.timeline) return;
  endHoverPreview(); // os blocos são refeitos: o mouse não avisa que saiu do antigo
  if (bodyEl.contains(document.activeElement) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return; // não interrompe digitação
  const group = groupOf(state.libraryTab);
  lastTab[group[0]] = state.libraryTab;
  for (const b of tabsEl.children) b.classList.toggle('on', b.dataset.group === group[0]);
  tabsEl.querySelector('.lib-tab.on')?.scrollIntoView({ block: 'nearest' });
  subEl.hidden = group[3].length < 2;
  subEl.replaceChildren(...(group[3].length < 2 ? [] : group[3].map(id => h('button', { type: 'button', class: id === state.libraryTab ? 'on' : '', dataset: { tab: id }, onclick: () => openTab(id) }, TAB_LABEL[id]))));
  const fn = { media: mediaTab, script: scriptTab, transcript: transcriptTab, review: reviewTab, audio: audioTab, voices: voicesTab, text: textTab, captions: captionsTab, transitions: transitionsTab, effects: effectsTab, direction: directionTab, creative: creativeTab, motion: motionTab, graphics: graphicsTab, stickers: stickersTab, sounds: soundsTab, intel: intelligenceTab, agent: agentTab }[state.libraryTab] || mediaTab;
  const top = bodyEl.scrollTop;
  // Abas podem devolver um único nó (Inteligência/Agente) ou uma lista de nós.
  let nodes;
  try { nodes = [fn()].flat(Infinity).filter(Boolean); }
  catch (err) { console.error('[library] falha ao renderizar aba', state.libraryTab, err); nodes = [h('div', { class: 'note' }, 'Não foi possível abrir este painel. Tente novamente.')]; }
  // Ilha React já montada neste corpo: não re-anexar (preserva foco, rolagem e estado do React).
  if (nodes.length === 1 && bodyEl.childNodes.length === 1 && bodyEl.firstChild === nodes[0]) return;
  bodyEl.replaceChildren(...nodes);
  bodyEl.scrollTop = top;
}

export function mountLibrary(root) {
  openTab = id => {
    state.libraryTab = id;
    if (id !== 'intel' && id !== 'agent' && root.classList.contains('expanded')) {
      root.classList.remove('expanded');
      window.dispatchEvent(new Event('resize'));
    }
    document.activeElement?.blur?.();
    refreshIntelligenceTab(id);
    emit('library-tab', id); // desenha o painel (on('library-tab') → render) e avisa as ilhas React
  };
  tabsEl = h('div', { class: 'lib-tabs' }, GROUPS.map(([gid, ic, label, tabs]) =>
    h('button', {
      class: 'lib-tab',
      dataset: { group: gid, tab: tabs[0] },
      title: tabs.length > 1 ? tabs.map(t => TAB_LABEL[t]).join(' · ') : label,
      onclick: () => openTab(lastTab[gid] || tabs[0]),
      html: `${icon(ic, 18)}<span>${label}</span>`
    })));
  subEl = h('div', { class: 'lib-sub', role: 'tablist', hidden: true });
  bodyEl = h('div', { class: 'lib-body' });
  root.append(tabsEl, h('div', { class: 'lib-main' }, subEl, bodyEl));

  bodyEl.addEventListener('dragover', ev => { if ([...ev.dataTransfer.types].includes('Files')) { ev.preventDefault(); bodyEl.classList.add('over'); } });
  bodyEl.addEventListener('dragleave', () => bodyEl.classList.remove('over'));
  bodyEl.addEventListener('drop', ev => { ev.preventDefault(); bodyEl.classList.remove('over'); doImport(ev.dataTransfer.files); });

  mountIntelligence();
  on('open-tab', id => { if (TAB_LABEL[id]) openTab(id); });
  // o agente mexeu na timeline: um ponto no Revisar até você abrir
  const news = show => tabsEl.querySelector('[data-group="review"]')?.classList.toggle('has-news', show);
  on('timeline-external', d => { if (d?.agent && state.libraryTab !== 'review') news(true); });
  on('library-tab', id => { if (id === 'review') news(false); });
  onDirectorRender(() => { if (['graphics', 'sounds'].includes(state.libraryTab)) render(); else if (state.libraryTab === 'agent') refreshIntelligenceTab('agent'); });
  on('medias', render);
  on('timeline', () => { if (!['intel', 'agent', 'motion', 'creative', 'graphics', 'stickers', 'sounds', 'direction', 'transcript', 'review'].includes(state.libraryTab)) render(); });
  on('selection', () => { if (['transitions', 'effects', 'audio'].includes(state.libraryTab)) render(); });
  on('library-tab', render);
  on('project', () => { capJob = null; whisper = null; motionLoadedRev = null; state.libraryTab = 'media'; });
  let lastCap = null;
  on('playhead', () => {
    if (state.libraryTab !== 'captions') return;
    const cur = state.timeline.clips.find(c => c.type === 'caption' && state.playhead >= c.start && state.playhead < c.start + c.duration)?.id || null;
    if (cur === lastCap) return;
    lastCap = cur;
    for (const el of bodyEl.querySelectorAll('.cap-row')) el.classList.toggle('on', el.dataset.cap === cur);
  });
  // proxies em geração: atualiza o progresso
  setInterval(() => { if (state.projectId && state.medias.some(m => m.proxy?.status === 'running')) refreshMedias().catch(() => {}); }, 4000);
}
