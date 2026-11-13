// Biblioteca: mídia, áudio, textos, legendas, transições e efeitos.
import { state, C, on, emit, h, toast, api, fmtDur, thumbUrl, uploadFiles, refreshMedias, reloadTimeline, commit, commitSoon, primaryClip, selectedClips, select, setPlayhead, clipKind, sortedTracks } from './store.js';
import { icon } from './icons.js';
import * as A from './actions.js';
import { setDragItem } from './timeline.js';
import { requestRender } from './player.js';
import { intelligenceTab, agentTab, mountIntelligence, refreshIntelligenceTab } from './intelligence.js';

const TABS = [
  ['media', 'media', 'Mídia'], ['audio', 'audio', 'Áudio'], ['text', 'text', 'Texto'],
  ['captions', 'captions', 'Legendas'], ['transitions', 'transition', 'Transições'], ['effects', 'effects', 'Efeitos'],
  ['intel', 'insight', 'Inteligência'], ['agent', 'agent', 'Agente']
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

function head(title, ...actions) { return h('div', { class: 'lib-head' }, h('b', {}, title), actions); }
function importNote() { return importMsg ? h('div', { class: 'note' }, importMsg) : null; }

function mediaTab() {
  const items = state.medias.filter(m => m.kind !== 'audio');
  const grid = h('div', { class: 'media-grid' }, items.map(m => {
    const el = h('div', { class: 'media', title: `${m.displayName || m.name}\nClique duplo ou + para adicionar no playhead`, ondblclick: () => A.addMedia(m) },
      h('div', { class: 'th', style: { backgroundImage: `url(${thumbUrl(m.name)})` } }),
      m.kind === 'image' ? h('span', { class: 'badge' }, 'IMG') : h('span', { class: 'dur' }, fmtDur(m.duration)),
      m.proxy?.status === 'running' ? h('span', { class: 'badge' }, `proxy ${Math.round(m.proxy.progress || 0)}%`) : null,
      h('div', { class: 'nm' }, m.displayName || m.name),
      h('button', { class: 'del', title: 'Remover do projeto', html: icon('trash'), onclick: ev => { ev.stopPropagation(); removeMedia(m); } }),
      h('button', { class: 'add', title: 'Adicionar no playhead', html: icon('plus'), onclick: ev => { ev.stopPropagation(); A.addMedia(m); } }));
    return draggable(el, { kind: 'media', media: m });
  }));
  return [
    head('Mídia do projeto', h('button', { class: 'btn sm primary', onclick: () => pickFiles('video/*,image/*,audio/*') }, 'Importar')),
    importNote(),
    items.length ? grid : h('div', { class: 'dropzone' }, h('div', { html: icon('media', 26) }), h('div', { style: { marginTop: '6px' } }, 'Importe ou solte vídeos e imagens aqui'))
  ];
}

function audioTab() {
  const items = state.medias.filter(m => m.kind === 'audio');
  const withAudio = selectedClips().filter(c => clipKind(c) === 'video');
  return [
    head('Áudio', h('button', { class: 'btn sm primary', onclick: () => pickFiles('audio/*') }, 'Importar')),
    importNote(),
    items.length ? items.map(m => draggable(h('div', { class: 'audio-row', title: 'Arraste para uma faixa de áudio', ondblclick: () => A.addMedia(m) },
      h('span', { class: 'muted', html: icon('audio', 15) }),
      h('div', { class: 'nm' }, m.displayName || m.name),
      h('span', { class: 'muted' }, fmtDur(m.duration)),
      h('button', { class: 'ib', title: 'Adicionar no playhead', html: icon('plus', 14), onclick: () => A.addMedia(m) }),
      h('button', { class: 'ib', title: 'Remover do projeto', html: icon('trash', 14), onclick: () => removeMedia(m) })), { kind: 'media', media: m }))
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
    caps.length ? h('a', { class: 'btn sm', href: `/api/projects/${state.projectId}/captions/export`, download: 'legendas.srt' }, 'Exportar') : null)];

  if (capJob) {
    out.push(h('div', { class: 'stack' },
      h('div', { class: 'note job-step' }, `${capJob.step} — ${capJob.progress}%`),
      h('div', { class: 'progress' }, h('i', { style: { width: `${capJob.progress}%` } })),
      h('button', { class: 'btn sm', onclick: () => api(`/projects/${state.projectId}/captions/jobs/${capJob.id}`, { method: 'DELETE' }).catch(() => {}) }, 'Cancelar')));
  } else {
    out.push(h('div', { class: 'stack' },
      h('div', { class: 'row' }, h('div', { class: 'grow' }, sel('language', [['auto', 'Idioma: automático'], ['pt', 'Português'], ['en', 'Inglês'], ['es', 'Espanhol']])),
        h('div', { class: 'grow' }, sel('model', [['small', 'Modelo: small'], ['base', 'base (rápido)'], ['medium', 'medium (preciso)']]))),
      h('div', { class: 'row' }, h('div', { class: 'grow' }, sel('stylePreset', [['caption', 'Estilo: padrão'], ['highlight', 'Destacada'], ['minimal', 'Minimalista']])),
        h('label', { class: 'row', style: { fontSize: '11px', color: 'var(--muted)' } }, h('input', { type: 'checkbox', onchange: e => { opts.onlySelected = e.target.checked; } }), 'Só seleção')),
      h('button', { class: 'btn primary', disabled: !whisper?.available, onclick: () => generateCaptions(opts) }, 'Gerar legendas automáticas'),
      whisper && !whisper.available ? h('div', { class: 'note' }, 'Faster-Whisper não foi encontrado neste computador (opcional). Instale com "pip install faster-whisper" no .venv do projeto ou importe um arquivo SRT.')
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

function render() {
  if (!bodyEl || !state.timeline) return;
  if (bodyEl.contains(document.activeElement) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return; // não interrompe digitação
  for (const b of tabsEl.children) b.classList.toggle('on', b.dataset.tab === state.libraryTab);
  const fn = { media: mediaTab, audio: audioTab, text: textTab, captions: captionsTab, transitions: transitionsTab, effects: effectsTab, intel: intelligenceTab, agent: agentTab }[state.libraryTab] || mediaTab;
  const top = bodyEl.scrollTop;
  bodyEl.replaceChildren(...fn().flat().filter(Boolean));
  bodyEl.scrollTop = top;
}

export function mountLibrary(root) {
  tabsEl = h('div', { class: 'lib-tabs' }, TABS.map(([id, ic, label]) =>
    h('button', { class: 'lib-tab', dataset: { tab: id }, onclick: () => { state.libraryTab = id; document.activeElement?.blur?.(); refreshIntelligenceTab(id); render(); }, html: `${icon(ic, 18)}<span>${label}</span>` })));
  bodyEl = h('div', { class: 'lib-body' });
  root.append(tabsEl, bodyEl);

  bodyEl.addEventListener('dragover', ev => { if ([...ev.dataTransfer.types].includes('Files')) { ev.preventDefault(); bodyEl.classList.add('over'); } });
  bodyEl.addEventListener('dragleave', () => bodyEl.classList.remove('over'));
  bodyEl.addEventListener('drop', ev => { ev.preventDefault(); bodyEl.classList.remove('over'); doImport(ev.dataTransfer.files); });

  mountIntelligence();
  on('medias', render);
  on('timeline', () => { if (!['intel', 'agent'].includes(state.libraryTab)) render(); });
  on('selection', () => { if (['transitions', 'effects', 'audio'].includes(state.libraryTab)) render(); });
  on('library-tab', render);
  on('project', () => { capJob = null; whisper = null; state.libraryTab = 'media'; });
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
