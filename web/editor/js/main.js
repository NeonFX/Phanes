// Boot do Editor de Vídeo: roteamento (projetos ↔ editor), barra superior e painéis redimensionáveis.
import { state, on, h, toast, api, openProject, loadProject, undo, redo, canUndo, canRedo, flushDebounced, hasPending, whenIdle, navigateToStudio, desktopIcon } from './store.js';
import { icon } from './icons.js';
import { mountPlayer, pause } from './player.js';
import { mountTimeline } from './timeline.js';
import { mountLibrary } from './library.js';
import { mountInspector } from './inspector.js';
import { openExport } from './exporter.js';
import { initShortcuts, openShortcuts } from './shortcuts.js';
import { renderHome, openProjectHistoryModal, openExportPackageModal } from './home.js';
import { ensureFonts } from './director.js';

const app = document.getElementById('app');
let editorEl = null;
let els = {};

const SIZES_KEY = 'cs-editor-panels';
function loadSizes() { try { return JSON.parse(localStorage.getItem(SIZES_KEY) || '{}') || {}; } catch { return {}; } }
function saveSizes(s) { try { localStorage.setItem(SIZES_KEY, JSON.stringify(s)); } catch {} }

function splitter(cls, varName, compute) {
  const el = h('div', { class: cls });
  el.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    el.setPointerCapture(ev.pointerId);
    el.classList.add('drag');
    const move = e => { const v = compute(e); editorEl.style.setProperty(varName, `${v}px`); window.dispatchEvent(new Event('resize')); };
    const up = () => {
      el.classList.remove('drag');
      el.removeEventListener('pointermove', move);
      const s = loadSizes(); s[varName] = editorEl.style.getPropertyValue(varName); saveSizes(s);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up, { once: true });
  });
  return el;
}

function buildEditor() {
  els.title = h('input', { class: 'title', spellcheck: false, title: 'Renomear projeto', onchange: async e => {
    const title = e.target.value.trim() || 'Sem título';
    try { await api(`/projects/${state.projectId}`, { method: 'PATCH', json: { title } }); state.project.title = title; document.title = `${title} — Editor de Vídeo`; } catch (err) { toast(err.message, true); }
  }, onkeydown: e => { if (e.key === 'Enter') e.target.blur(); } });
  els.save = h('span', { class: 'save-state' }, h('i'), h('span', {}, 'Salvo'));
  els.undo = h('button', { class: 'ib', title: 'Desfazer (Ctrl+Z)', onclick: undo, html: icon('undo') });
  els.redo = h('button', { class: 'ib', title: 'Refazer (Ctrl+Shift+Z)', onclick: redo, html: icon('redo') });
  els.fmt = h('span', { class: 'pill' });
  const topbar = h('div', { class: 'topbar' },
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
    h('button', {
      type: 'button',
      class: 'btn sm nav-studio-btn',
      title: 'Voltar ao Creative Studio',
      onclick: () => navigateToStudio()
    }, 'Studio'),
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
          if (state.project?.title) document.title = `${state.project.title} — Editor de Vídeo`;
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

  const library = h('div', { class: 'library' });
  const center = h('div', { class: 'center' });
  const inspector = h('div', { class: 'inspector' });
  const lower = h('div', { class: 'lower' });
  const upper = h('div', { class: 'upper' },
    library,
    splitter('split-v', '--lib-w', e => Math.max(220, Math.min(520, e.clientX))),
    center,
    splitter('split-v', '--insp-w', e => Math.max(240, Math.min(520, window.innerWidth - e.clientX))),
    inspector);
  const workspace = h('div', { class: 'workspace' }, upper,
    splitter('split-h', '--tl-h', e => Math.max(150, Math.min(window.innerHeight - 220, window.innerHeight - e.clientY))), lower);
  editorEl = h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } }, topbar, workspace);
  for (const [k, v] of Object.entries(loadSizes())) if (v) editorEl.style.setProperty(k, v);
  if (!loadSizes()['--tl-h']) editorEl.style.setProperty('--tl-h', `${Math.round(Math.max(210, Math.min(380, window.innerHeight * 0.38)))}px`);

  mountLibrary(library);
  mountPlayer(center);
  ensureFonts(); // fontes do pacote (Inter, EB Garamond, JetBrains Mono) usadas por legendas e componentes
  mountInspector(inspector);
  mountTimeline(lower);
  initShortcuts();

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
  on('toggle-full', () => { workspace.classList.toggle('fullpreview'); window.dispatchEvent(new Event('resize')); });
}

let routeSeq = 0;
async function route() {
  const seq = ++routeSeq;
  const id = decodeURIComponent(location.hash.replace(/^#\/?(project\/)?/, ''));
  if (state.projectId) { pause(); flushDebounced(); }
  if (!id) {
    state.projectId = null;
    state.timeline = null;
    document.title = 'Editor de Vídeo — Creative Studio';
    app.replaceChildren();
    // renderHome monta de forma assíncrona; se outra rota começou nesse meio-tempo
    // (Home→Projeto rápido, voltar/avançar), a montagem tardia não pode cobrir o editor.
    const guarded = { replaceChildren: (...n) => { if (seq === routeSeq) app.replaceChildren(...n); } };
    return renderHome(guarded, pid => { location.hash = `#/project/${pid}`; });
  }
  try {
    if (!editorEl) buildEditor();
    app.replaceChildren(editorEl);
    // O editor é reaproveitado entre projetos: enquanto o próximo carrega, o DOM ainda mostra o
    // anterior. Bloqueia interação (inert) e sinaliza carregamento para evitar edições no projeto errado.
    editorEl.inert = true; editorEl.setAttribute('aria-busy', 'true');
    try { await openProject(id); } finally { if (seq === routeSeq) { editorEl.inert = false; editorEl.removeAttribute('aria-busy'); } }
    if (seq !== routeSeq) return; // outra navegação assumiu
    els.title.value = state.project.title;
    document.title = `${state.project.title} — Editor de Vídeo`;
    window.dispatchEvent(new Event('resize'));
  } catch (err) {
    if (seq !== routeSeq) return;
    toast(`Não foi possível abrir o projeto: ${err.message}`, true);
    location.hash = '';
  }
}

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', ev => { if (hasPending()) { flushDebounced(); ev.preventDefault(); ev.returnValue = ''; } });
window.addEventListener('dragover', ev => ev.preventDefault());
window.addEventListener('drop', ev => ev.preventDefault());
route();
