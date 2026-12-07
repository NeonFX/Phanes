// Boot do Editor de Vídeo: roteamento (projetos ↔ editor), barra superior e painéis redimensionáveis.
import { state, on, emit, h, toast, api, select, openProject, loadProject, reloadTimeline, undo, redo, canUndo, canRedo, flushDebounced, hasPending, whenIdle, desktopIcon, uploadFiles } from './store.js';
import { icon } from './icons.js';
import { mountPlayer, pause } from './player.js';
import { mountMulticam } from './multicam.js';
import { mountTimeline } from './timeline.js';
import { mountLibrary } from './library.js';
import { mountInspector } from './inspector.js';
import { openExport } from './exporter.js';
import { openVerticalCutsDialog } from './vertical-cuts.js';
import { initShortcuts, openShortcuts } from './shortcuts.js';
import { openProjectHistoryModal, openExportPackageModal } from './home.js';
import { showHome, HOME_PAGES, PLACE_KEY, OPEN_AT_KEY } from './shell.js';
import { initAgentFocus, notifyView } from './agent-focus.js';
import { loadBrandFonts } from './brand.js';
import { requestRender } from './player.js';
import './spectrum.js';
import * as A from './actions.js';
import { ensureFonts } from './director.js';
import { hasIsland, islandHost } from './islands.js';
import { closeAllModals } from './ui.js';
import { startRealtime, connectProject } from './realtime.js';

// Camada React (frontend/ → web/editor/app). Carregada antes da montagem; se faltar ou falhar,
// os painéis legados equivalentes são usados — o editor nunca depende do bundle para funcionar.
try { await import('/editor/app/editor-app.js'); }
catch (err) { console.warn('[editor] camada React indisponível; usando interface legada', err); }

const app = document.getElementById('app');
let editorEl = null;
let els = {};

const SIZES_KEY = 'cs-editor-panels';
function loadSizes() { try { return JSON.parse(localStorage.getItem(SIZES_KEY) || '{}') || {}; } catch { return {}; } }
function saveSizes(s) { try { localStorage.setItem(SIZES_KEY, JSON.stringify(s)); } catch {} }

const LAYOUT_KEY = 'cs-editor-layout'; // preferências de layout (fora do projeto): painéis recolhidos
function loadLayout() { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') || {}; } catch { return {}; } }
function saveLayout(patch) { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...loadLayout(), ...patch })); } catch {} }

/**
 * Divisor redimensionável: arrastar, setas do teclado (Shift = passo maior), duplo clique restaura o padrão.
 * `compute(e)` converte o ponteiro em tamanho; `bounds()` dá {min,max,def,dir} para teclado/clamp.
 */
function splitter(cls, varName, compute, bounds, label) {
  const vertical = cls === 'split-v';
  const el = h('div', { class: cls, role: 'separator', tabindex: 0, 'aria-label': label, 'aria-orientation': vertical ? 'vertical' : 'horizontal', title: `${label} — arraste, use as setas ou clique duplo para restaurar` });
  const current = () => parseFloat(editorEl.style.getPropertyValue(varName)) || bounds().def;
  const setSize = (v, persist) => {
    const b = bounds();
    const clamped = Math.round(Math.max(b.min, Math.min(b.max, v)));
    const changed = editorEl.style.getPropertyValue(varName) !== `${clamped}px`;
    editorEl.style.setProperty(varName, `${clamped}px`);
    el.setAttribute('aria-valuenow', String(clamped)); el.setAttribute('aria-valuemin', String(b.min)); el.setAttribute('aria-valuemax', String(b.max));
    if (changed) window.dispatchEvent(new Event('resize'));
    if (persist) { const s = loadSizes(); s[varName] = `${clamped}px`; saveSizes(s); }
  };
  el.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    try { el.setPointerCapture(ev.pointerId); } catch {}
    el.classList.add('drag');
    const move = e => setSize(compute(e), false);
    const up = () => {
      el.classList.remove('drag');
      el.removeEventListener('pointermove', move);
      setSize(current(), true);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up, { once: true });
  });
  el.addEventListener('keydown', ev => {
    const step = ev.shiftKey ? 48 : 12;
    const dir = bounds().dir; // +1: seta direita/baixo aumenta; -1: diminui
    const keys = vertical ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 };
    if (keys[ev.key]) { ev.preventDefault(); ev.stopPropagation(); setSize(current() + keys[ev.key] * dir * step, true); }
    else if (ev.key === 'Home' || ev.key === 'Enter') { ev.preventDefault(); setSize(bounds().def, true); }
  });
  el.addEventListener('dblclick', () => setSize(bounds().def, true));
  el._clamp = () => { if (editorEl.style.getPropertyValue(varName)) setSize(current(), false); };
  return el;
}

/** Recolhe/expande um painel lateral (preferência persistida; o painel continua montado). */
export function togglePanel(which, force) {
  if (!editorEl) return;
  const cls = which === 'library' ? 'lib-collapsed' : 'insp-collapsed';
  const on = force ?? !editorEl.classList.contains(cls);
  editorEl.classList.toggle(cls, on);
  saveLayout({ [which]: on });
  window.dispatchEvent(new Event('resize'));
  emitLayout();
}
function emitLayout() {
  window.dispatchEvent(new CustomEvent('cs-layout', { detail: { library: editorEl.classList.contains('lib-collapsed'), inspector: editorEl.classList.contains('insp-collapsed') } }));
}
window.csLayout = { toggle: togglePanel, state: () => ({ library: editorEl?.classList.contains('lib-collapsed') || false, inspector: editorEl?.classList.contains('insp-collapsed') || false }) };

async function renameProject(title) {
  try {
    await api(`/projects/${state.projectId}`, { method: 'PATCH', json: { title } });
    state.project.title = title;
    document.title = `${title} — Phanes`;
  } catch (err) { toast(err.message, true); throw err; }
}
async function backToProjects() {
  try { flushDebounced(); } catch {}
  await whenIdle().catch(() => {});
  location.hash = '';
}
function openHistory() {
  return openProjectHistoryModal(state.projectId, state.project?.title || state.projectId, {
    onRestored: async () => {
      await loadProject(state.projectId, { resetView: false });
      if (els.title && state.project?.title) els.title.value = state.project.title;
      if (state.project?.title) document.title = `${state.project.title} — Phanes`;
    }
  });
}
/** Pacote de publicação copiável; a miniatura abre a exportação já em PNG e os capítulos, a lista de marcadores. */
async function openPublish() {
  const { openPublishCopy } = await import('./publish-copy.js');
  return openPublishCopy({
    onThumbnail: () => openExport({ format: 'png' }),
    onMarkers: () => import('./markers.js').then(mk => mk.openMarkerList(document.querySelector('.ib[title="Marcadores e capítulos"]')))
  });
}
function openPackage() {
  return openExportPackageModal({ ...(state.project || {}), id: state.projectId, title: els.title?.value?.trim() || state.project?.title || state.projectId });
}

/** Barra superior React (dona exclusiva do seu hospedeiro). */
function reactTopbar() {
  const host = islandHost('topbar', {
    onBack: backToProjects, onRename: renameProject,
    onShortcuts: openShortcuts, onHistory: openHistory, onPackage: openPackage, onExport: openExport, onPublish: openPublish,
    onVerticalCuts: () => openVerticalCutsDialog({ projectId: state.projectId }),
    onFormats: () => import('./formats.js').then(m => m.openFormatsDialog({ projectId: state.projectId }))
  });
  host.style.display = 'block';
  host.style.flex = 'none';
  return host;
}

/** Barra superior legada (fallback quando a camada React não carregou). */
function legacyTopbar() {
  els.title = h('input', { class: 'title', spellcheck: false, title: 'Renomear projeto', onchange: async e => {
    const title = e.target.value.trim() || 'Sem título';
    try { await api(`/projects/${state.projectId}`, { method: 'PATCH', json: { title } }); state.project.title = title; document.title = `${title} — Phanes`; } catch (err) { toast(err.message, true); }
  }, onkeydown: e => { if (e.key === 'Enter') e.target.blur(); } });
  els.save = h('span', { class: 'save-state' }, h('i'), h('span', {}, 'Salvo'));
  els.undo = h('button', { class: 'ib', title: 'Desfazer (Ctrl+Z)', onclick: undo, html: icon('undo') });
  els.redo = h('button', { class: 'ib', title: 'Refazer (Ctrl+Shift+Z)', onclick: redo, html: icon('redo') });
  els.fmt = h('span', { class: 'pill' });
  on('save', () => {
    els.save.className = `save-state ${state.saveState === 'saved' ? '' : state.saveState}`;
    els.save.lastChild.textContent = { saved: 'Salvo', saving: 'Salvando…', error: 'Erro ao salvar' }[state.saveState];
  });
  on('timeline', () => {
    els.undo.disabled = !canUndo();
    els.redo.disabled = !canRedo();
    const s = state.timeline.settings;
    els.fmt.textContent = `${s.aspectRatio} · ${s.fps} fps`;
  });
  return h('div', { class: 'topbar' },
    h('button', {
      type: 'button',
      class: 'btn sm nav-back-btn',
      title: 'Voltar para a lista de projetos',
      onclick: async () => {
        try { flushDebounced(); } catch {}
        await whenIdle().catch(() => {});
        location.hash = '';
      },
      html: `${icon('back', 14)}<span>Projetos</span>`
    }),
    els.title, els.fmt, els.save, h('span', { class: 'sp' }),
    els.undo, els.redo,
    h('button', { class: 'ib', title: 'Atalhos de teclado', onclick: openShortcuts, html: icon('keyboard') }),
    h('button', {
      type: 'button',
      class: 'btn sm topbar-tool-btn',
      title: 'Histórico de revisões e snapshots do projeto',
      onclick: () => openProjectHistoryModal(state.projectId, els.title?.value?.trim() || state.project?.title || state.projectId, {
        onRestored: async () => {
          await loadProject(state.projectId, { resetView: false });
          if (els.title && state.project?.title) els.title.value = state.project.title;
          if (state.project?.title) document.title = `${state.project.title} — Phanes`;
        }
      }),
      html: `${desktopIcon('history', 13)}<span>Histórico</span>`
    }),
    h('button', {
      type: 'button',
      class: 'btn sm topbar-tool-btn',
      title: 'Exportar pacote portátil (.zip)',
      onclick: () => openExportPackageModal({
        ...(state.project || {}),
        id: state.projectId,
        title: els.title?.value?.trim() || state.project?.title || state.projectId
      }),
      html: `${desktopIcon('package', 13)}<span>Pacote (.zip)</span>`
    }),
    h('button', { class: 'btn primary', onclick: openExport, html: `${icon('export', 14)} Exportar` }));
}

function buildEditor() {
  const topbar = hasIsland('topbar') ? reactTopbar() : legacyTopbar();
  const library = h('div', { class: 'library' });
  const center = h('div', { class: 'center' });
  const inspector = h('div', { class: 'inspector' });
  const lower = h('div', { class: 'lower' });
  const libSplit = splitter('split-v', '--lib-w', e => e.clientX, () => ({ min: 220, max: Math.min(560, Math.round(window.innerWidth * 0.4)), def: 300, dir: 1 }), 'Largura da biblioteca');
  const inspSplit = splitter('split-v', '--insp-w', e => window.innerWidth - e.clientX, () => ({ min: 260, max: Math.min(560, Math.round(window.innerWidth * 0.4)), def: 312, dir: -1 }), 'Largura do inspetor');
  const tlSplit = splitter('split-h', '--tl-h', e => window.innerHeight - e.clientY, () => ({ min: 150, max: Math.max(160, window.innerHeight - 260), def: Math.round(Math.max(210, Math.min(380, window.innerHeight * 0.38))), dir: -1 }), 'Altura da timeline');
  const upper = h('div', { class: 'upper' }, library, libSplit, center, inspSplit, inspector);
  const workspace = h('div', { class: 'workspace' }, upper, tlSplit, lower);
  editorEl = h('div', { class: 'editor-root', style: { display: 'flex', flexDirection: 'column', height: '100%' } }, topbar, workspace);
  for (const [k, v] of Object.entries(loadSizes())) if (v) editorEl.style.setProperty(k, v);
  if (!loadSizes()['--tl-h']) editorEl.style.setProperty('--tl-h', `${Math.round(Math.max(210, Math.min(380, window.innerHeight * 0.38)))}px`);
  const layout = loadLayout();
  editorEl.classList.toggle('lib-collapsed', Boolean(layout.library));
  editorEl.classList.toggle('insp-collapsed', Boolean(layout.inspector));
  // tamanhos salvos em um monitor maior não podem esconder a preview num menor
  let clampTimer = null;
  window.addEventListener('resize', () => { clearTimeout(clampTimer); clampTimer = setTimeout(() => { for (const s of [libSplit, inspSplit, tlSplit]) s._clamp(); }, 150); });
  requestAnimationFrame(() => { for (const s of [libSplit, inspSplit, tlSplit]) s._clamp(); emitLayout(); });

  mountLibrary(library);
  mountPlayer(center);
  mountMulticam(center);
  ensureFonts(); // fontes do pacote (Inter, EB Garamond, JetBrains Mono) usadas por legendas e componentes
  loadBrandFonts().then(fonts => { if (fonts.length) requestRender(); }); // fontes enviadas no kit de marca
  // Inspetor: ilha React quando disponível (dona exclusiva do hospedeiro); senão o inspetor legado.
  if (hasIsland('inspector')) { const host = islandHost('inspector', {}); host.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0'; inspector.append(host); }
  else mountInspector(inspector);
  mountTimeline(lower);
  initShortcuts();
  initAgentFocus();

  // avisos de abertura (servidor: projectNotices): ficam na tela até serem dispensados e são confirmados ao motor
  on('notices', list => {
    const shown = (list || []).filter(n => n?.id && n.message);
    for (const n of shown) {
      toast(n.message, false, { key: n.id, sticky: true, action: n.kind === 'export-interrupted' ? { label: 'Exportar de novo', run: () => openExport() } : undefined });
    }
    if (shown.length) api(`/projects/${encodeURIComponent(state.projectId)}/notices/ack`, { json: { ids: shown.map(n => n.id) } }).catch(() => {});
  });
  on('toggle-full', () => { workspace.classList.toggle('fullpreview'); window.dispatchEvent(new Event('resize')); });
}

/** Mídias soltas na tela inicial viram um projeto novo; ao abrir, entram na timeline em sequência. */
async function placeDropped(projectId, seq) {
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem(PLACE_KEY) || 'null'); sessionStorage.removeItem(PLACE_KEY); } catch {}
  if (!pending || pending.projectId !== projectId || !Array.isArray(pending.names)) return;
  // projeto de um modelo: a gravação entra no espaço (o encerramento anda, a trilha estica)
  const tpl = state.timeline?.template;
  if (tpl && !tpl.filled && pending.names.length) {
    try {
      await api(`/projects/${encodeURIComponent(projectId)}/template/fill`, { json: { mediaNames: pending.names, expectedRevision: state.timeline.revision } });
      if (seq === routeSeq) { await reloadTimeline(true); toast('Gravação no espaço do modelo'); }
    } catch (err) { toast(err.message, true); }
    return;
  }
  const cursor = { visual: 0, audio: 0 }; // imagem e vídeo em sequência numa faixa; áudio em sequência na dele
  for (const name of pending.names) {
    if (seq !== routeSeq) return;
    const media = state.medias.find(m => m.name === name);
    if (!media) continue;
    const lane = media.kind === 'audio' ? 'audio' : 'visual';
    try { const clip = await A.addMedia(media, { start: cursor[lane] }); if (clip) cursor[lane] = clip.start + clip.duration; } catch (err) { toast(err.message, true); }
  }
  // próximo passo de quem acabou de trazer uma gravação: a fala (que já está sendo transcrita), não as
  // propriedades técnicas do clipe recém-colocado; o inspetor fica no projeto
  if (seq !== routeSeq) return;
  const spoken = pending.names.some(n => { const m = state.medias.find(x => x.name === n); return m && m.audio && m.kind !== 'image'; });
  if (spoken) { select([]); emit('open-tab', 'transcript'); }
}

/** A tela inicial pediu para abrir o projeto num painel (Revisar) ou direto nos Shorts. */
function openAtFromHub(projectId, seq) {
  let at = null;
  try { at = JSON.parse(sessionStorage.getItem(OPEN_AT_KEY) || 'null'); sessionStorage.removeItem(OPEN_AT_KEY); } catch {}
  if (!at || at.projectId !== projectId || seq !== routeSeq) return;
  setTimeout(() => {
    if (seq !== routeSeq || state.projectId !== projectId) return;
    if (at.shorts) openVerticalCutsDialog({ projectId, autoTranscribe: true });
    if (at.tab) emit('open-tab', at.tab);
  }, 0);
}

/** Vídeo sem mídia e sem clipes, com roteiro ligado: o painel abre no Roteiro (ler, teleprompter, gravar). */
async function openScriptIfFresh(projectId, seq) {
  if ((state.timeline?.clips || []).length || (state.medias || []).length) return;
  try {
    const r = await api('/organizer', { json: { tool: 'script_documents', action: 'list', projectId } });
    if (seq === routeSeq && state.projectId === projectId && (r.scripts || []).some(s => s.kind !== 'note')) emit('open-tab', 'script');
  } catch { /* sem a área de textos: fica na mídia */ }
}

let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  const raw = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
  const [head, ...rest] = raw.split('/');
  const page = HOME_PAGES.includes(head) ? head : null; // #/board, #/scripts/<id>, #/publish/<id>, #/agent, #/models, #/storage, #/system
  const pageArg = page ? rest.join('/') || null : null;
  const id = page ? '' : raw.replace(/^project\//, '');
  if (state.projectId) { pause(); flushDebounced(); }
  if (!id) {
    state.projectId = null;
    state.timeline = null;
    connectProject(null);
    notifyView();
    // a casa monta na hora (cada página carrega os próprios dados), então não há montagem tardia cobrindo o editor
    return showHome(app, pid => { location.hash = `#/project/${pid}`; }, page || 'projects', pageArg);
  }
  try {
    if (!editorEl) buildEditor();
    app.replaceChildren(editorEl);
    // O editor é reaproveitado entre projetos: enquanto o próximo carrega, o DOM ainda mostra o
    // anterior. Bloqueia interação (inert) e sinaliza carregamento para evitar edições no projeto errado.
    editorEl.inert = true; editorEl.setAttribute('aria-busy', 'true');
    try { await openProject(id); } finally { if (seq === routeSeq) { editorEl.inert = false; editorEl.removeAttribute('aria-busy'); } }
    if (seq !== routeSeq) return; // outra navegação assumiu
    if (els.title) els.title.value = state.project.title;
    document.title = `${state.project.title} — Phanes`;
    window.dispatchEvent(new Event('resize'));
    await placeDropped(id, seq);
    notifyView();
    openAtFromHub(id, seq);
    openScriptIfFresh(id, seq);
  } catch (err) {
    if (seq !== routeSeq) return;
    toast(`Não foi possível abrir o projeto: ${err.message}`, true);
    location.hash = '';
  }
}

startRealtime();
// voltar/avançar (mouse, Alt+←) troca a rota com um diálogo aberto: ele fecha em vez de cobrir a página nova
window.addEventListener('hashchange', () => { closeAllModals(); route(); });
window.addEventListener('beforeunload', ev => { if (hasPending()) { flushDebounced(); ev.preventDefault(); ev.returnValue = ''; } });
window.addEventListener('dragover', ev => ev.preventDefault());
// Arquivo solto no editor fora da biblioteca e da timeline (no monitor, nos painéis): antes não acontecia nada, sem
// aviso. Importa para a biblioteca; com a timeline ainda sem mídia (projeto novo, modelo), entra também na timeline,
// como soltar nela. Quem trata o próprio drop (biblioteca, timeline, marca) já chamou preventDefault.
window.addEventListener('drop', async ev => {
  const handled = ev.defaultPrevented;
  ev.preventDefault();
  const files = [...(ev.dataTransfer?.files || [])];
  if (handled || !files.length || !state.projectId || !location.hash.startsWith('#/project/')) return;
  const added = await uploadFiles(files, msg => msg && toast(msg));
  if (!added.length) return;
  if ((state.timeline?.clips || []).some(c => c.type === 'media')) {
    toast(added.length === 1 ? 'Está na biblioteca: arraste para a timeline' : `${added.length} arquivos na biblioteca: arraste para a timeline`);
    return;
  }
  let at = 0, trackId = null;
  for (const a of added) {
    const media = state.medias.find(m => m.name === a.name);
    if (!media) continue;
    const clip = await A.addMedia(media, { trackId, start: at });
    if (clip) { at = clip.start + clip.duration; trackId = clip.trackId; } // os próximos seguem o primeiro
  }
});
route();
