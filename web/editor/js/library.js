// Biblioteca: mídia, áudio, textos, legendas, transições e efeitos.
import { state, C, on, emit, h, toast, api, apiUrl, fmtDur, snapFrame, thumbUrl, mediaUrl, uploadFiles, refreshMedias, reloadTimeline, commit, commitSoon, primaryClip, selectedClips, select, setPlayhead, clipKind, sortedTracks, desktopIcon, desktopOpenPath, desktopPickPath, openDesktopSettings } from './store.js';
import { openRelinkModal } from './home.js';
import { icon } from './icons.js';
import { openModal, openMenu } from './ui.js';
import * as A from './actions.js';
import { setDragItem } from './timeline.js';
import { requestRender } from './player.js';
import { intelligenceTab, agentTab, mountIntelligence, refreshIntelligenceTab } from './intelligence.js';
import { graphicsTab, soundsTab, onDirectorRender } from './director.js';
import { creativeTab } from './creative.js';
import { directionTab } from './direction.js';
import { voicesTab } from './voices.js';
import { hasIsland, islandHost } from './islands.js';

const TABS = [
  ['media', 'media', 'Mídia'], ['audio', 'audio', 'Áudio'], ['voices', 'audio', 'Vozes IA'], ['text', 'text', 'Texto'],
  ['captions', 'captions', 'Legendas'], ['graphics', 'motion', 'Gráficos'], ['sounds', 'vol', 'Sons'], ['transitions', 'transition', 'Transições'], ['effects', 'effects', 'Efeitos'],
  ['direction', 'agent', 'Direção'], ['creative', 'motion', 'Creative'], ['motion', 'motion', 'Motion'], ['intel', 'insight', 'Inteligência'], ['agent', 'agent', 'Agente']
];
const MOTION_TEMPLATES = [
  { id: 'cinematic-title', name: 'Título Cinematográfico 3D', category: '3D / Títulos', defaultDuration: 4.0 },
  { id: 'system-architecture-3d', name: 'Arquitetura 3D (Nodes)', category: '3D / Explicativo', defaultDuration: 6.0 },
  { id: 'animated-bar-chart', name: 'Gráfico de Barras Animado', category: '2D / Dados', defaultDuration: 5.0 },
  { id: 'before-after-comparison', name: 'Comparativo Antes vs Depois', category: '2D / Comparação', defaultDuration: 4.5 },
  { id: 'lower-third-minimal', name: 'Lower-Third Editorial', category: '2D / Overlay', defaultDuration: 3.5 },
  { id: 'chapter-card', name: 'Cartão de Capítulo', category: '2D / Estrutura', defaultDuration: 3.0 }
];
const MOTION_PALETTES = [
  ['warm-dark', 'Warm Dark'],
  ['cyber-blue', 'Cyber Blue'],
  ['emerald-tech', 'Emerald Tech'],
  ['crimson-boss', 'Crimson']
];
const TRANSITIONS = [
  ['none', 'Corte seco'], ['dissolve', 'Dissolver'], ['fade', 'Fade (preto)'], ['slideleft', 'Deslizar ←'], ['slideright', 'Deslizar →'],
  ['slideup', 'Deslizar ↑'], ['slidedown', 'Deslizar ↓'], ['wipeleft', 'Cortina ←'], ['wiperight', 'Cortina →'], ['wipeup', 'Cortina ↑'], ['zoom', 'Zoom'], ['flash', 'Flash']
];
const EFFECTS = [['blur', 'Desfoque', 30], ['grayscale', 'Preto e branco', 100], ['sepia', 'Sépia', 80], ['invert', 'Inverter', 100], ['hue', 'Matiz', 40], ['vignette', 'Vinheta', 60]];
const ANIMS = [['fade', 'Fade'], ['scale', 'Escala'], ['slide-left', 'Deslizar ←'], ['slide-right', 'Deslizar →'], ['slide-up', 'Deslizar ↑'], ['slide-down', 'Deslizar ↓']];

let tabsEl, bodyEl;
let importMsg = null;
let capJob = null;
let whisper = null;
let transDur = 0.5;
const motionDraft = {
  template: 'cinematic-title',
  text: 'Creative Studio',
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
  const items = state.medias.filter(m => m.kind !== 'audio' && !/^(matte|bgplate|evidence)_/i.test(m.name));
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
  const items = state.medias.filter(m => m.kind === 'audio');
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
    fontSize: '13px', lineHeight: 1.15, padding: s.bgOpacity > 0 ? '3px 7px' : 0, borderRadius: '3px',
    background: s.bgOpacity > 0 ? s.bgColor || '#000' : 'transparent', borderLeft: s.accentBar ? `3px solid ${s.accentColor || '#eeb879'}` : 'none',
    textShadow: s.strokeWidth ? '0 0 2px #000, 0 0 2px #000' : s.shadowOpacity ? '0 1px 3px #000' : 'none', whiteSpace: 'pre-line'
  } }, (p.text || p.label).split('\n').slice(0, 2).join('\n'));
}

function textTab() {
  const presets = Object.entries(C.TEXT_PRESETS).filter(([k]) => k !== 'caption');
  return [
    head('Texto', h('button', { class: 'btn sm primary', onclick: () => A.addText('minimal') }, 'Adicionar texto')),
    h('div', { class: 'preset-grid' }, presets.map(([key, p]) => draggable(
      h('button', { class: 'preset', title: 'Clique para adicionar no playhead ou arraste para a timeline', onclick: () => A.addText(key) },
        h('div', { class: 'pv' }, presetPreview(p)), h('div', { class: 'nm' }, p.label)), { kind: 'text', preset: key }))),
    h('div', { class: 'note' }, 'Depois de adicionar, edite o conteúdo, a fonte, as cores e a animação no painel de propriedades — ou arraste o texto diretamente no player.')
  ];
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

function captionsTab() {
  const caps = state.timeline.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start);
  if (whisper === null) { whisper = false; api(`/projects/${state.projectId}/captions/status`).then(s => { whisper = s; if (state.libraryTab === 'captions') render(); }).catch(() => { whisper = { available: false }; }); }
  const opts = { language: 'auto', model: 'small', stylePreset: 'caption', onlySelected: false };
  const sel = (key, options) => h('select', { class: 'field', onchange: e => { opts[key] = e.target.value; } }, options.map(([v, l]) => h('option', { value: v }, l)));
  const out = [head('Legendas',
    h('button', { class: 'btn sm', onclick: importSrt }, 'Importar SRT'),
    caps.length ? h('a', { class: 'btn sm', href: apiUrl(`/projects/${encodeURIComponent(state.projectId)}/captions/export`), download: 'legendas.srt' }, 'Exportar') : null)];

  if (capJob) {
    out.push(h('div', { class: 'stack' },
      h('div', { class: 'note job-step' }, `${capJob.step} — ${capJob.progress}%`),
      h('div', { class: 'progress' }, h('i', { style: { width: `${capJob.progress}%` } })),
      h('button', { class: 'btn sm', onclick: () => api(`/projects/${state.projectId}/captions/jobs/${capJob.id}`, { method: 'DELETE' }).catch(() => {}) }, 'Cancelar')));
  } else {
    out.push(h('div', { class: 'stack' },
      h('div', { class: 'row' }, h('div', { class: 'grow' }, sel('language', [['auto', 'Idioma: automático'], ['pt', 'Português'], ['en', 'Inglês'], ['es', 'Espanhol']])),
        h('div', { class: 'grow' }, sel('model', [['small', 'Modelo: small'], ['tiny', 'tiny (ultra rápido)'], ['base', 'base (rápido)'], ['medium', 'medium (preciso)'], ['large-v3-turbo', 'large-v3-turbo']]))),
      h('div', { class: 'row' }, h('div', { class: 'grow' }, sel('stylePreset', [['caption', 'Estilo: padrão'], ['highlight', 'Destacada'], ['minimal', 'Minimalista']])),
        h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', onchange: e => { opts.onlySelected = e.target.checked; } }), 'Só seleção')),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary grow', disabled: !whisper?.available, onclick: () => generateCaptions(opts) }, 'Gerar legendas automáticas'),
        h('button', { class: 'btn sm', title: 'Gerenciar modelos Whisper', onclick: () => openDesktopSettings('whisper'), html: desktopIcon('settings', 13) })),
      whisper && !whisper.available ? h('div', { class: 'note' }, 'Faster-Whisper não está pronto neste computador. Abra Configurações → Modelos Whisper para verificar ou baixar o modelo local, ou importe um arquivo SRT.')
        : h('div', { class: 'note' }, 'A transcrição roda localmente com Faster-Whisper sobre a fala usada na timeline (faixas de música são ignoradas).')));
  }

  if (caps.length) {
    out.push(h('div', { class: 'lib-head', style: { marginTop: '12px' } }, h('b', {}, `${caps.length} legendas`),
      h('button', { class: 'btn sm danger', onclick: () => { if (confirm('Remover todas as legendas?')) commit({ type: 'deleteClips', clipIds: caps.map(c => c.id) }, 'Remover legendas'); } }, 'Limpar')));
    const list = h('div', {});
    for (const c of caps) {
      const active = state.playhead >= c.start && state.playhead < c.start + c.duration;
      const setTimes = (startStr, endStr) => {
        const s = parseTime(startStr), e = parseTime(endStr);
        if (s === null || e === null || e <= s) return toast('Tempo inválido (use m:ss.cc)', true);
        commit([{ type: 'moveClip', clipId: c.id, start: s }, { type: 'setClip', clipId: c.id, duration: Math.round((e - s) * 1000) / 1000 }], 'Ajustar tempo da legenda');
      };
      const inS = h('input', { class: 'field', value: showTime(c.start), onchange: () => setTimes(inS.value, inE.value) });
      const inE = h('input', { class: 'field', value: showTime(c.start + c.duration), onchange: () => setTimes(inS.value, inE.value) });
      list.append(h('div', { class: `cap-row${active ? ' on' : ''}`, dataset: { cap: c.id } },
        h('div', { class: 'tm' }, inS, '→', inE, h('span', { style: { flex: 1 } }),
          h('button', { class: 'ib', style: { width: '20px', height: '20px' }, title: 'Ir para esta legenda', html: icon('target', 12), onclick: () => { setPlayhead(c.start + 0.01); select(c.id); } }),
          h('button', { class: 'ib', style: { width: '20px', height: '20px' }, title: 'Remover', html: icon('trash', 12), onclick: () => commit({ type: 'deleteClips', clipIds: [c.id] }, 'Remover legenda') })),
        h('textarea', { class: 'field', value: c.text || '', onfocus: () => { state.busy = false; },
          oninput: e => { c.text = e.target.value; c.label = e.target.value.slice(0, 40); requestRender(); commitSoon(`cap-${c.id}`, { type: 'setClip', clipId: c.id, text: e.target.value }, 'Editar legenda', 600); } })));
    }
    out.push(list, h('div', { class: 'note' }, 'Selecione uma legenda para mudar o estilo no painel de propriedades e use "Aplicar a todas as legendas".'));
  } else if (!capJob) {
    out.push(h('button', { class: 'btn sm', style: { marginTop: '10px' }, onclick: () => commit({ type: 'addText', asCaption: true, preset: 'caption', text: 'Nova legenda', start: state.playhead, duration: 3 }, 'Adicionar legenda') }, 'Adicionar legenda manual'));
  }
  if (caps.length) out.push(h('button', { class: 'btn sm', onclick: () => commit({ type: 'addText', asCaption: true, preset: 'caption', text: 'Nova legenda', start: state.playhead, duration: 3 }, 'Adicionar legenda') }, 'Adicionar legenda no playhead'));
  return out;
}

function transitionsTab() {
  const clip = primaryClip();
  const cur = clip?.transitionIn?.type || 'none';
  const canApply = clip && clip.type !== 'audio';
  return [
    head('Transições'),
    h('div', { class: 'note', style: { marginTop: 0 } }, canApply ? `Entrada de "${clip.label || clip.mediaName || 'clipe'}"` : 'Selecione o clipe que entra (ou clique no marcador entre dois clipes na timeline) e escolha a transição.'),
    h('div', { class: 'ctl nokf' }, h('label', {}, 'Duração'),
      h('input', { type: 'range', min: 0.1, max: 2, step: 0.05, value: clip?.transitionIn?.duration || transDur, oninput: e => { transDur = +e.target.value; e.target.nextSibling.value = transDur; }, onchange: () => { if (canApply && cur !== 'none') A.applyTransition(cur, transDur, clip.id); } }),
      h('input', { type: 'number', class: 'field', min: 0.1, max: 3, step: 0.05, value: clip?.transitionIn?.duration || transDur, onchange: e => { transDur = Math.max(0.1, +e.target.value || 0.5); if (canApply && cur !== 'none') A.applyTransition(cur, transDur, clip.id); } })),
    h('div', { class: 'preset-grid', style: { marginTop: '8px' } }, TRANSITIONS.map(([type, label]) => draggable(
      h('button', { class: 'preset', style: canApply && cur === type ? { borderColor: 'var(--accent)' } : null, onclick: () => A.applyTransition(type, transDur) },
        h('div', { class: 'pv', style: { height: '40px' } }, h('span', { class: 'muted', html: icon('transition', 18) })), h('div', { class: 'nm' }, label)), { kind: 'transition', type }))),
    h('div', { class: 'note' }, 'A transição usa o final do clipe anterior da mesma faixa e aparece igual no preview e na exportação.')
  ];
}

function effectsTab() {
  const clips = selectedClips().filter(c => c.type !== 'audio');
  const clip = clips[clips.length - 1];
  const addFx = (type, amount) => {
    if (!clip) return toast('Selecione um clipe de vídeo, imagem ou texto');
    commit({ type: 'setEffects', clipId: clip.id, effects: [...(clip.effects || []).filter(e => e.type !== type), { type, amount, enabled: true }] }, 'Adicionar efeito');
  };
  const setAnim = (side, type) => {
    if (!clip) return toast('Selecione um clipe');
    commit(clips.map(c => ({ type: 'setClip', clipId: c.id, animation: { ...(c.animation || {}), [side]: { type, duration: c.animation?.[side]?.duration || 0.5 } } })), 'Animação');
  };
  const animGrid = side => h('div', { class: 'preset-grid' }, [['none', 'Nenhuma'], ...ANIMS].map(([type, label]) =>
    h('button', { class: 'preset', style: clip && (clip.animation?.[side]?.type || 'none') === type ? { borderColor: 'var(--accent)' } : null, onclick: () => setAnim(side, type) }, h('div', { class: 'nm' }, label))));
  return [
    head('Efeitos'),
    h('div', { class: 'note', style: { marginTop: 0 } }, clip ? `Aplicando em "${clip.label || clip.mediaName || 'clipe'}"` : 'Selecione um clipe na timeline para aplicar efeitos e animações.'),
    h('div', { class: 'preset-grid' }, EFFECTS.map(([type, label, amount]) =>
      h('button', { class: 'preset', style: clip?.effects?.some(e => e.type === type) ? { borderColor: 'var(--accent)' } : null, onclick: () => addFx(type, amount) },
        h('div', { class: 'pv', style: { height: '40px' } }, h('span', { class: 'muted', html: icon('effects', 18) })), h('div', { class: 'nm' }, label)))),
    h('div', { class: 'lib-head', style: { marginTop: '14px' } }, h('b', {}, 'Animação de entrada')), animGrid('in'),
    h('div', { class: 'lib-head', style: { marginTop: '14px' } }, h('b', {}, 'Animação de saída')), animGrid('out'),
    h('div', { class: 'note' }, 'Intensidade dos efeitos, máscara, chroma key e modos de mesclagem ficam no painel de propriedades.')
  ];
}

function motionTab() {
  if (state.projectId && motionLoadedRev !== state.projectId) {
    motionLoadedRev = state.projectId;
    refreshCompositions();
  }
  const tpl = MOTION_TEMPLATES.find(t => t.id === motionDraft.template) || MOTION_TEMPLATES[0];
  const attachComp = async (comp, startSec = snapFrame(state.playhead)) => {
    try {
      toast(`Inserindo "${comp.name || comp.id}" na faixa ov1…`);
      await api(`/projects/${state.projectId}/compositions/${encodeURIComponent(comp.id)}/attach`, {
        json: {
          trackId: 'ov1',
          start: Math.max(0, startSec),
          duration: comp.duration || 4,
          expectedRevision: state.timeline?.revision
        }
      });
      await Promise.all([refreshMedias(), reloadTimeline(true), refreshCompositions()]);
      toast('Composição inserida em ov1');
    } catch (err) { toast(err.message, true); }
  };
  const createAndAttach = async () => {
    if (motionDraft.busy) return;
    motionDraft.busy = true;
    render();
    try {
      const created = await api(`/projects/${state.projectId}/compositions`, {
        json: {
          template: motionDraft.template,
          name: motionDraft.text || tpl.name,
          text: motionDraft.text || 'Creative Studio',
          title: motionDraft.text || 'Creative Studio',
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
    const src = apiUrl(`/projects/${encodeURIComponent(state.projectId)}/compositions/${encodeURIComponent(comp.id)}/html`);
    openModal({
      title: comp.name || comp.template,
      width: 760,
      body: comp.renderedMediaName ? h('video', { src: mediaUrl(comp.renderedMediaName, false), controls: true, style: { width: '100%' } }) : h('div', { class: 'note' }, 'Abra Creative → Projeto para renderizar e revisar esta composição.')
    });
  };
  const comps = state.compositions || [];
  const form = h('div', { class: 'motion-form' },
    h('input', { type: 'text', class: 'field', placeholder: 'Título / Texto principal', value: motionDraft.text, oninput: e => { motionDraft.text = e.target.value; } }),
    motionDraft.template === 'before-after-comparison'
      ? h('div', { class: 'motion-pair' },
          h('input', { type: 'text', class: 'field', placeholder: 'Antes', value: motionDraft.beforeLabel, oninput: e => { motionDraft.beforeLabel = e.target.value; } }),
          h('input', { type: 'text', class: 'field', placeholder: 'Depois', value: motionDraft.afterLabel, oninput: e => { motionDraft.afterLabel = e.target.value; } }),
          h('input', { type: 'text', class: 'field', placeholder: 'Delta (+42%)', value: motionDraft.metricDelta, oninput: e => { motionDraft.metricDelta = e.target.value; } })
        )
      : h('input', { type: 'text', class: 'field', placeholder: 'Subtítulo / Descrição', value: motionDraft.subtitle, oninput: e => { motionDraft.subtitle = e.target.value; } }),
    (motionDraft.template === 'cinematic-title' || motionDraft.template === 'lower-third-minimal')
      ? h('input', { type: 'text', class: 'field', placeholder: 'Eyebrow / Tag', value: motionDraft.eyebrow, oninput: e => { motionDraft.eyebrow = e.target.value; } })
      : motionDraft.template === 'chapter-card'
        ? h('input', { type: 'text', class: 'field', placeholder: 'Número do capítulo (ex: 01)', value: motionDraft.chapterNumber, oninput: e => { motionDraft.chapterNumber = e.target.value; } })
        : null,
    h('div', { class: 'motion-opts' },
      h('select', { class: 'field', title: 'Paleta de cores', onchange: e => { motionDraft.palette = e.target.value; } },
        MOTION_PALETTES.map(([v, l]) => h('option', { value: v, selected: v === motionDraft.palette }, l))),
      h('input', { type: 'number', class: 'field', min: 0.5, max: 30, step: 0.5, value: motionDraft.duration, title: 'Duração (s)', onchange: e => { motionDraft.duration = Math.max(0.5, Math.min(30, +e.target.value || tpl.defaultDuration)); } })
    ),
    h('button', { class: 'btn primary', style: { width: '100%' }, disabled: motionDraft.busy, onclick: createAndAttach },
      motionDraft.busy ? 'Criando composição…' : 'Criar composição para revisão')
  );
  return [
    head('Motion 2D/3D', h('button', { class: 'ib', title: 'Atualizar lista', html: icon('reset', 13), onclick: refreshCompositions })),
    h('div', { class: 'preset-grid' }, MOTION_TEMPLATES.map(t =>
      h('button', {
        class: `preset${motionDraft.template === t.id ? ' on' : ''}`,
        onclick: () => { motionDraft.template = t.id; motionDraft.duration = t.defaultDuration; render(); }
      },
      h('div', { class: 'pv', style: { height: '42px' } }, h('span', { class: 'muted', html: icon('motion', 18) })),
      h('div', { class: 'nm', title: t.name }, t.name),
      h('div', { class: 'motion-cat' }, `${t.category} · ${t.defaultDuration}s`)))),
    form,
    h('div', { class: 'lib-head', style: { marginTop: '14px' } }, h('b', {}, `Composições do projeto (${comps.length})`)),
    comps.length
      ? comps.map(c => h('div', { class: 'motion-comp' },
          h('div', { class: 'motion-comp-info' }, h('b', {}, c.name || c.template), h('span', {}, `${c.template} · ${c.duration}s`)),
          h('div', { class: 'row' },
            h('button', { class: 'btn sm ghost', title: 'Pré-visualizar vídeo renderizado', onclick: () => previewComp(c) }, 'Preview'),
            h('button', { class: 'btn sm', title: 'Inserir em ov1 no playhead', onclick: () => attachComp(c, snapFrame(state.playhead)) }, '+ ov1')
          )))
      : h('div', { class: 'note' }, 'Nenhuma composição criada neste projeto ainda.')
  ];
}

function render() {
  if (!bodyEl || !state.timeline) return;
  if (bodyEl.contains(document.activeElement) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return; // não interrompe digitação
  for (const b of tabsEl.children) b.classList.toggle('on', b.dataset.tab === state.libraryTab);
  tabsEl.querySelector('.lib-tab.on')?.scrollIntoView({ block: 'nearest' });
  const fn = { media: mediaTab, audio: audioTab, voices: voicesTab, text: textTab, captions: captionsTab, transitions: transitionsTab, effects: effectsTab, direction: directionTab, creative: creativeTab, motion: motionTab, graphics: graphicsTab, sounds: soundsTab, intel: intelligenceTab, agent: agentTab }[state.libraryTab] || mediaTab;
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
  tabsEl = h('div', { class: 'lib-tabs' }, TABS.map(([id, ic, label]) =>
    h('button', {
      class: 'lib-tab',
      dataset: { tab: id },
      onclick: () => {
        state.libraryTab = id;
        if (id !== 'intel' && id !== 'agent' && root.classList.contains('expanded')) {
          root.classList.remove('expanded');
          window.dispatchEvent(new Event('resize'));
        }
        document.activeElement?.blur?.();
        refreshIntelligenceTab(id);
        render();
      },
      html: `${icon(ic, 18)}<span>${label}</span>`
    })));
  bodyEl = h('div', { class: 'lib-body' });
  root.append(tabsEl, bodyEl);

  bodyEl.addEventListener('dragover', ev => { if ([...ev.dataTransfer.types].includes('Files')) { ev.preventDefault(); bodyEl.classList.add('over'); } });
  bodyEl.addEventListener('dragleave', () => bodyEl.classList.remove('over'));
  bodyEl.addEventListener('drop', ev => { ev.preventDefault(); bodyEl.classList.remove('over'); doImport(ev.dataTransfer.files); });

  mountIntelligence();
  onDirectorRender(() => { if (['graphics', 'sounds'].includes(state.libraryTab)) render(); else if (state.libraryTab === 'agent') refreshIntelligenceTab('agent'); });
  on('medias', render);
  on('timeline', () => { if (!['intel', 'agent', 'motion', 'creative', 'graphics', 'sounds', 'direction'].includes(state.libraryTab)) render(); });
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
