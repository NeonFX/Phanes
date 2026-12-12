// Casa do programa: navegação lateral e as telas fora do editor — Projetos, Agente e Configurações (sistema, motores, armazenamento e conta) —
// além dos primeiros passos. As mesmas telas abrem em modal quando chamadas de dentro do editor (openDesktopSettings).
import { focusSent } from './agent-focus.js';
import {
  state, h, put, toast, api, apiUrl, fmtDur, fmtBytes, copyText, cleanUiErrorMessage,
  isTauriDesktop, desktopIcon, desktopOpenPath, desktopPickPath, desktopRestartBackend,
  refreshDesktopSettings, saveDesktopSettings, refreshDesktopDependencies,
  refreshDesktopStorage, refreshWhisperModels, refreshMcpInfo, registerDesktopUi,
  fmtNum, MEDIA_FILE_RE, MEDIA_ACCEPT
} from './store.js';
import { icon } from './icons.js';
import { accountPage } from './desktop-account.js';
import { aboutView } from './about.js';
import { currentTheme, cycleTheme, themeOf } from './theme.js';
import { boardPage, scriptsPage, stageBadge, addProjectCard, boardProjectIds } from './organizer.js';
import { publishingPage, openPublishDialog, loadPublishing, publishingAttention, agentChange } from './publishing.js';
import { openVerticalCutsDialog } from './vertical-cuts.js';
import { brandPage, openSaveTemplateDialog, openNewEpisode, templateMenu } from './brand.js';
import { openModal, openMenu, hint, pillBar, searchBox, iconEl, ago } from './ui.js';
import { loadAddons, addonList, onAddons, askInstall, askRemove, cancelInstall, addonProgress } from './addons.js';
import {
  openProjectHistoryModal, openRelinkModal, openExportPackageModal, openImportPackageModal,
  openConfirmModal, openTextInputModal, formatDateShort, resolveApiMediaUrl
} from './home.js';

const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const fail = err => toast(cleanUiErrorMessage(err), true);
const dIcon = (name, size = 14) => { const t = document.createElement('template'); t.innerHTML = desktopIcon(name, size); return t.content.firstChild; };
const btn = (label, onclick, { cls = '', ic = null, dic = null, title = null, disabled = false } = {}) =>
  h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, title, disabled, onclick }, ic ? iconEl(ic, 14) : null, dic ? dIcon(dic, 14) : null, label ? h('span', {}, label) : null);
const chipEl = (label, tone = '') => h('span', { class: `pn-chip plain${tone ? ` ${tone}` : ''}` }, label);
const section = (title, right, ...children) => h('section', { class: 'pg-sec' },
  title || right ? h('div', { class: 'pg-sec-head' }, title ? h('h2', {}, title) : null, h('span', { class: 'sp' }), right || null) : null, ...children);
const skeleton = (n = 3) => h('div', { class: 'pg-skel' }, Array.from({ length: n }, () => h('i')));
const emptyLine = (text, action) => h('div', { class: 'pg-empty' }, h('span', {}, text), action || null);

/* ══════════════ Projetos ══════════════ */

const SORTS = [['updatedAt', 'Última edição'], ['created', 'Criação'], ['title', 'Nome'], ['sizeBytes', 'Tamanho'], ['duration', 'Duração']];
const VIDEO_RE = /\.(mp4|mov|mkv|webm|avi|m4v)$/i, IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
export const PLACE_KEY = 'cs.place-on-open';
export const OPEN_AT_KEY = 'cs.open-at'; // "Precisa de você": abre o projeto já no painel certo (Revisar, Direção) // mídias soltas na tela inicial: o editor as coloca na timeline ao abrir

/** Proporção do projeto a partir do primeiro vídeo/imagem solto (lida no próprio navegador, antes de criar o projeto). */
async function formatFromFile(file) {
  const pick = (w, hgt) => { const r = w / hgt; return !(r > 0) ? '16:9' : r < 0.7 ? '9:16' : r < 0.9 ? '4:5' : r < 1.25 ? '1:1' : '16:9'; };
  try {
    if (IMAGE_RE.test(file.name)) { const bmp = await createImageBitmap(file); const f = pick(bmp.width, bmp.height); bmp.close?.(); return f; }
    if (!VIDEO_RE.test(file.name)) return '16:9';
    const url = URL.createObjectURL(file);
    try {
      return await new Promise(resolve => {
        const v = document.createElement('video');
        const done = f => { v.removeAttribute('src'); v.load(); resolve(f); };
        const timer = setTimeout(() => done('16:9'), 4000);
        v.preload = 'metadata'; v.muted = true;
        v.onloadedmetadata = () => { clearTimeout(timer); done(pick(v.videoWidth, v.videoHeight)); };
        v.onerror = () => { clearTimeout(timer); done('16:9'); };
        v.src = url;
      });
    } finally { URL.revokeObjectURL(url); }
  } catch { return '16:9'; }
}

/** formato deitado (de onde saem cortes verticais) */
const isWide = p => { const [a, b] = String(p.format || '16:9').split(':').map(Number); return a > b; };
function aspectShape(format, size = 30) {
  const [a, b] = String(format || '16:9').split(':').map(Number);
  const k = size / Math.max(a || 16, b || 9);
  return h('span', { class: 'fmt-shape', style: { width: `${Math.round((a || 16) * k)}px`, height: `${Math.round((b || 9) * k)}px` } });
}

function projectsPage({ openEditor }) {
  let projects = [], templates = [], userTemplates = [], recovery = null, loaded = false, loadError = null, attention = null, needsAll = false;
  let query = '', filter = 'all', sort = lsGet('cs-home-sort', 'updatedAt');
  let busy = null, recoveryHidden = false, loadSeq = 0;
  /** vídeos que já têm cartão no Quadro (null enquanto não carregou) */
  let onBoard = null;

  // Última lista conhecida: ao abrir o programa, os cartões aparecem na hora e a lista do servidor os substitui assim
  // que chega (na abertura com o disco frio, isso é a diferença entre ver os projetos já ou esperar a listagem).
  const LIST_CACHE_KEY = 'ph.projects.last';
  const writeListCache = () => { try { localStorage.setItem(LIST_CACHE_KEY, JSON.stringify({ at: Date.now(), projects, templates, userTemplates })); } catch {} };
  try {
    const cached = JSON.parse(localStorage.getItem(LIST_CACHE_KEY) || 'null');
    if (Array.isArray(cached?.projects)) {
      projects = cached.projects;
      templates = Array.isArray(cached.templates) ? cached.templates : [];
      userTemplates = Array.isArray(cached.userTemplates) ? cached.userTemplates : [];
      loaded = true;
    }
  } catch {}

  const notices = h('div', { class: 'pg-notices' });
  const needsHost = h('section', { class: 'needs', hidden: true, 'aria-label': 'Precisa de você' });
  const startHost = h('div', { class: 'start-row' });
  const resumeHost = h('div', { class: 'resume-host' });
  const startBand = h('div', { class: 'start-band' }, resumeHost, startHost);
  const pillsHost = h('div', { class: 'pg-filter' }), listHead = h('div', { class: 'pg-list-head', hidden: true }, pillsHost);
  const gridHost = h('div', {});
  const busyEl = h('div', { class: 'pg-busy', hidden: true, role: 'status' });
  const sortBtn = h('button', { type: 'button', class: 'btn ghost', 'aria-haspopup': 'menu', title: 'Ordenar', onclick: e => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, SORTS.map(([id, label]) => ({ label, icon: sort === id ? 'check' : '', action: () => { sort = id; lsSet('cs-home-sort', id); renderList(); } })));
  } });
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, accept: `${MEDIA_ACCEPT},.zip`, onchange: e => { const files = [...e.target.files]; e.target.value = ''; startFromFiles(files); } });

  const shortsIn = h('input', { type: 'file', hidden: true, accept: 'video/*,.mkv', onchange: e => { const files = [...e.target.files]; e.target.value = ''; startFromFiles(files, { shorts: true }); } });
  const setBusy = text => { busy = text; busyEl.hidden = !text; put(busyEl, text ? h('i', { class: 'spin' }) : null, text || ''); };
  const uniqueTitle = base => {
    const names = new Set(projects.map(p => p.title));
    if (!names.has(base)) return base;
    let n = 2; while (names.has(`${base} ${n}`)) n++;
    return `${base} ${n}`;
  };
  const create = async json => (await api('/editor/projects', { json })).project;
  // Gravar: cria um projeto "Gravação dd/mm" e abre o editor já com o gravador aberto (RecordButton atende o pedido)
  const recordNew = async () => {
    if (busy) return;
    setBusy('Preparando a gravação…');
    try {
      const day = new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
      const p = await create({ title: uniqueTitle(`Gravação ${day}`), format: '16:9', resolution: '1080p', fps: 30 });
      try { sessionStorage.setItem('cs-open-recorder', p.id); } catch {}
      openEditor(p.id);
    } catch (err) { fail(err); }
    setBusy(null);
  };
  const quickCreate = async t => {
    if (busy) return;
    setBusy('Criando projeto…');
    try {
      const p = await create({ title: uniqueTitle(t.id?.startsWith('blank') ? 'Sem título' : t.name), templateId: t.id, format: t.format, resolution: t.resolution || '1080p', fps: t.fps || 30 });
      openEditor(p.id);
    } catch (err) { fail(err); }
    setBusy(null);
  };

  async function importZip(file) {
    setBusy(`Recebendo ${file.name}…`);
    try {
      const res = await fetch(apiUrl(`/packages/upload?name=${encodeURIComponent(file.name)}`), { method: 'POST', body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Não foi possível receber o pacote.');
      setBusy(null);
      openImportPackageModal({ onImported: load, openEditor, initialPath: data.packagePath });
    } catch (err) { setBusy(null); fail(err); }
  }

  importer = { alive: () => fileIn.isConnected, files: files => startFromFiles(files) };
  async function startFromFiles(files, { shorts = false } = {}) {
    if (busy || !files.length) return;
    const zips = files.filter(f => /\.zip$/i.test(f.name));
    const media = files.filter(f => MEDIA_FILE_RE.test(f.name));
    if (zips.length && !media.length) return importZip(zips[0]);
    if (!media.length) return toast('Solte vídeos, áudios, imagens ou um pacote .zip.', true);
    setBusy('Criando projeto…');
    try {
      const lead = media.find(f => VIDEO_RE.test(f.name)) || media.find(f => IMAGE_RE.test(f.name));
      const format = lead ? await formatFromFile(lead) : '16:9';
      const tpl = templates.find(t => t.id?.startsWith('blank') && t.format === format) || templates[0];
      const project = await create({ title: uniqueTitle(media[0].name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Sem título'), templateId: tpl?.id, format, resolution: '1080p', fps: tpl?.fps || 30 });
      const names = [];
      for (let i = 0; i < media.length; i++) {
        setBusy(media.length > 1 ? `Importando ${i + 1} de ${media.length}…` : `Importando ${media[i].name}…`);
        try {
          const res = await fetch(apiUrl(`/upload?project=${encodeURIComponent(project.id)}&name=${encodeURIComponent(media[i].name)}`), { method: 'POST', body: media[i] });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Falha ao importar');
          names.push(data.name);
        } catch (err) { toast(`${media[i].name}: ${cleanUiErrorMessage(err)}`, true); }
      }
      try { sessionStorage.setItem(PLACE_KEY, JSON.stringify({ projectId: project.id, names })); } catch {}
      // shorts: o editor abre direto nos Shorts, que transcrevem e acham os trechos sozinhos
      if (shorts) try { sessionStorage.setItem(OPEN_AT_KEY, JSON.stringify({ projectId: project.id, shorts: true })); } catch {}
      setBusy(null);
      openEditor(project.id);
    } catch (err) { setBusy(null); fail(err); }
  }

  function openNewProject() {
    const blank = templates.find(t => t.id?.startsWith('blank')) || templates[0] || { id: 'blank-16x9', format: '16:9', fps: 30 };
    let title = uniqueTitle('Sem título'), templateId = blank.id, format = blank.format || '16:9', resolution = '1080p', fps = Number(blank.fps) || 30, sending = false, error = null;
    // tipo de vídeo (opcional): grava o brief do projeto, que ajusta a régua do check-up e das ferramentas
    let genre = '', genres = [];
    api('/creative/edit_brief', { json: { action: 'genres' } }).then(r => { genres = r.genres || []; if (!sending) render(); }).catch(() => {});
    const content = h('div', { class: 'stack' }), footer = h('div', { class: 'row', style: { width: '100%', justifyContent: 'flex-end' } });
    const dlg = openModal({ title: 'Novo projeto', width: 'min(480px, 94vw)', body: content, footer });
    const submit = async () => {
      if (sending) return;
      sending = true; error = null; render();
      try {
        const p = await create({ title: title.trim() || 'Sem título', templateId, format, resolution, fps });
        const g = genres.find(x => x.id === genre);
        if (g) await api('/creative/edit_brief', { json: { projectId: p.id, action: 'set', genre: g.id, level: g.defaultLevel } }).catch(() => {});
        dlg.close(); openEditor(p.id);
      }
      catch (err) { sending = false; error = cleanUiErrorMessage(err); render(); }
    };
    const seg = (items, current, onPick, cls = '') => h('div', { class: `seg${cls ? ` ${cls}` : ''}`, role: 'group' }, items.map(([value, label, extra]) =>
      h('button', { type: 'button', class: `seg-btn${current === value ? ' on' : ''}`, disabled: sending, 'aria-pressed': String(current === value), onclick: () => onPick(value) }, extra || null, label)));
    const extras = templates.filter(t => !t.id?.startsWith('blank'));
    const render = () => {
      const nameIn = h('input', { type: 'text', class: 'field', value: title, disabled: sending, 'aria-label': 'Nome do projeto', oninput: e => { title = e.target.value; }, onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } } });
      put(content, 
        h('label', { class: 'pn-field' }, h('span', {}, 'Nome'), nameIn),
        genres.length ? h('label', { class: 'pn-field' }, h('span', {}, 'Tipo de vídeo'),
          h('select', { class: 'field', disabled: sending, title: genres.find(x => x.id === genre)?.label || 'Ajusta o check-up e as edições automáticas', onchange: e => {
            genre = e.target.value;
            // tipos verticais por natureza já começam em 9:16
            if (['short', 'podcast-clip'].includes(genre) && format !== '9:16') { format = '9:16'; templateId = (templates.find(x => x.id?.startsWith('blank') && x.format === '9:16') || blank).id; }
            render();
          } }, h('option', { value: '', selected: !genre }, 'Decidir depois'), genres.map(g => h('option', { value: g.id, selected: genre === g.id }, g.name)))) : null,
        h('div', { class: 'pn-field' }, h('span', {}, 'Formato'), seg([['16:9', 'Horizontal', aspectShape('16:9', 16)], ['9:16', 'Vertical', aspectShape('9:16', 16)], ['1:1', 'Quadrado', aspectShape('1:1', 16)], ['4:5', 'Retrato', aspectShape('4:5', 16)]], format, v => {
          format = v; const t = templates.find(x => x.id === templateId);
          if (!t || t.format !== v) templateId = (templates.find(x => x.id?.startsWith('blank') && x.format === v) || blank).id;
          render();
        }, 'tall')),
        h('div', { class: 'pn-grid2' },
          h('div', { class: 'pn-field' }, h('span', {}, 'Resolução'), seg([['720p', '720p'], ['1080p', '1080p'], ['4k', '4K']], resolution, v => { resolution = v; render(); })),
          h('div', { class: 'pn-field' }, h('span', {}, 'Quadros por segundo'), seg(window.CSTimebase.PRESETS.map(r => { const v = window.CSTimebase.value(r); return [v, fmtNum(v, 2)]; }), fps, v => { fps = v; render(); }, 'cols4'))),
        extras.length ? h('label', { class: 'pn-field' }, h('span', {}, 'Começar com'),
          h('select', { class: 'field', disabled: sending, onchange: e => { templateId = e.target.value; const t = templates.find(x => x.id === templateId); if (t) { format = t.format || format; fps = Number(t.fps) || fps; } render(); } },
            h('option', { value: (templates.find(x => x.id?.startsWith('blank') && x.format === format) || blank).id, selected: templateId.startsWith('blank') }, 'Timeline vazia'),
            extras.map(t => h('option', { value: t.id, selected: templateId === t.id }, t.name)))) : null,
        error ? h('div', { class: 'pn-banner danger inline' }, error) : null);
      put(footer, btn('Cancelar', dlg.close, { disabled: sending }), btn(sending ? 'Criando…' : 'Criar', submit, { cls: 'primary', disabled: sending }));
      if (!sending) queueMicrotask(() => { if (document.activeElement === document.body || document.activeElement === dlg.modal) { nameIn.focus(); nameIn.select(); } });
    };
    render();
  }

  const openAt = (projectId, tab, extra = {}) => {
    try { sessionStorage.setItem(OPEN_AT_KEY, JSON.stringify({ projectId, tab, ...extra })); } catch {}
    openEditor(projectId);
  };
  const act = async (fn, okMsg) => { try { await fn(); if (okMsg) toast(okMsg); load(); } catch (err) { fail(err); } };
  const togglePin = p => act(() => api(`/projects/${encodeURIComponent(p.id)}/pin`, { method: 'POST', json: { pinned: !p.pinned } }));
  // pastas da página de projetos: uma por projeto, sem aninhar; mudar de pasta não conta como edição
  const setFolder = (p, folder) => act(() => api(`/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', json: { folder: folder || '', _preserveUpdatedAt: true } }));
  const folderNames = () => [...new Set(projects.map(x => x.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const newFolder = p => openTextInputModal({ title: 'Nova pasta', label: 'Nome da pasta', placeholder: 'Ex.: Clientes', confirmLabel: 'Mover', onSubmit: async name => {
    if (name?.trim()) { await setFolder(p, name.trim()); filter = `folder:${name.trim().slice(0, 48)}`; }
  } });
  const renameFolder = from => openTextInputModal({ title: 'Renomear pasta', label: 'Nome', value: from, confirmLabel: 'Renomear', onSubmit: async to => {
    to = String(to || '').trim();
    if (!to || to === from) return;
    await Promise.all(projects.filter(x => x.folder === from).map(x => api(`/projects/${encodeURIComponent(x.id)}`, { method: 'PATCH', json: { folder: to, _preserveUpdatedAt: true } })));
    if (filter === `folder:${from}`) filter = `folder:${to.slice(0, 48)}`;
    load();
  } });
  const undoFolder = name => act(() => Promise.all(projects.filter(x => x.folder === name).map(x => api(`/projects/${encodeURIComponent(x.id)}`, { method: 'PATCH', json: { folder: '', _preserveUpdatedAt: true } }))));
  const rename = p => openTextInputModal({ title: 'Renomear projeto', label: 'Nome', value: p.title, confirmLabel: 'Renomear', onSubmit: async next => {
    if (next !== p.title) { await api(`/projects/${encodeURIComponent(p.id)}`, { method: 'PATCH', json: { title: next } }); load(); }
  } });
  const duplicate = p => openTextInputModal({ title: 'Duplicar projeto', label: 'Nome da cópia', value: `${p.title} (cópia)`, confirmLabel: 'Duplicar', onSubmit: async title => {
    await api(`/projects/${encodeURIComponent(p.id)}/duplicate`, { method: 'POST', json: { title } }); toast('Projeto duplicado'); load();
  } });
  const remove = p => openConfirmModal({
    title: `Excluir “${p.title}”?`, message: 'A timeline e as mídias guardadas neste projeto serão removidas.', danger: true, confirmLabel: 'Excluir',
    checkboxLabel: 'Guardar uma cópia para restaurar depois', checkboxDefault: true,
    onConfirm: async ({ checked }) => { await api(`/projects/${encodeURIComponent(p.id)}`, { method: 'DELETE', json: { createBackup: checked, deleteFiles: true } }); toast(checked ? 'Projeto excluído · cópia guardada em Excluídos' : 'Projeto excluído'); load(); }
  });
  const menuFor = p => [
    { label: 'Abrir', icon: 'play', action: () => openEditor(p.id) },
    { label: p.pinned ? 'Desafixar' : 'Fixar no topo', icon: 'star', action: () => togglePin(p) },
    ...folderNames().filter(f => f !== p.folder).slice(0, 6).map(f => ({ label: `Mover para “${f}”`, icon: 'folder', action: () => setFolder(p, f) })),
    { label: 'Nova pasta…', icon: 'folder', action: () => newFolder(p) },
    p.folder ? { label: 'Tirar da pasta', icon: 'folder', action: () => setFolder(p, '') } : null,
    '-',
    { label: 'Renomear…', icon: 'edit', kbd: 'F2', action: () => rename(p) },
    { label: 'Duplicar…', icon: 'copy', action: () => duplicate(p) },
    { label: 'Outros formatos…', icon: 'layers', action: () => import('./formats.js').then(m => m.openFormatsDialog({ projectId: p.formatOf?.projectId || p.id, onChange: load })) },
    { label: 'Salvar como modelo…', icon: 'layers', action: () => openSaveTemplateDialog({ projectId: p.id, title: p.title, onSaved: load }) },
    { label: 'Histórico…', icon: 'reset', action: () => openProjectHistoryModal(p.id, p.title, { onRestored: load }) },
    { label: 'Exportar pacote…', icon: 'download', action: () => openExportPackageModal(p) },
    { label: 'Publicar…', icon: 'send', action: () => openPublishDialog({ projectId: p.id }) },
    onBoard?.has(p.id)
      ? { label: 'Ver no Quadro', icon: 'board', action: () => { location.hash = '#/board'; } }
      : { label: 'Pôr no Quadro', icon: 'board', disabled: !onBoard, action: () => putOnBoard(p) },
    isWide(p) && p.duration >= 30 ? { label: 'Shorts…', icon: 'vertical', action: () => openVerticalCutsDialog({ projectId: p.id }) } : null,
    p.mediaCount ? { label: 'Reconectar mídias…', icon: 'refresh', action: () => openRelinkModal(p.id, p.title, { onRelinked: load }) } : null,
    { label: 'Abrir pasta', icon: 'expand', action: () => desktopOpenPath({ projectId: p.id, reveal: false }).catch(fail) },
    '-',
    { label: 'Excluir…', icon: 'trash', kbd: 'Del', action: () => remove(p) }
  ];

  function card(p) {
    const thumb = resolveApiMediaUrl(p.thumbnailUrl);
    const poster = h('div', { class: 'pcard-poster' }, h('span', { class: 'pcard-blank' }, aspectShape(p.format, 34)));
    if (thumb) {
      const img = h('img', { src: thumb, alt: '', loading: 'lazy', draggable: false, class: p.format && p.format !== '16:9' ? 'fit' : '' });
      img.addEventListener('error', () => img.remove());
      poster.append(img);
    }
    if (p.duration > 0) poster.append(h('span', { class: 'pcard-dur mono' }, fmtDur(p.duration)));
    const openMenuAt = (x, y) => openMenu(x, y, menuFor(p));
    const more = h('button', { type: 'button', class: 'pcard-btn more', title: 'Mais ações', 'aria-label': `Mais ações de ${p.title}`, html: icon('more', 15), onclick: e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); openMenuAt(r.left, r.bottom + 4); } });
    const pin = h('button', { type: 'button', class: `pcard-btn pin${p.pinned ? ' on' : ''}`, title: p.pinned ? 'Desafixar' : 'Fixar no topo', 'aria-label': p.pinned ? `Desafixar ${p.title}` : `Fixar ${p.title}`, 'aria-pressed': String(Boolean(p.pinned)), html: icon('star', 14), onclick: e => { e.stopPropagation(); togglePin(p); } });
    poster.append(pin, more);
    const issues = [];
    if (p.missingMediaCount > 0) issues.push(h('button', { type: 'button', class: 'pcard-issue', onclick: e => { e.stopPropagation(); openRelinkModal(p.id, p.title, { onRelinked: load }); } }, iconEl('alert', 12), `${p.missingMediaCount} mídia${p.missingMediaCount > 1 ? 's' : ''} ausente${p.missingMediaCount > 1 ? 's' : ''}`, h('b', {}, 'Reconectar')));
    if (p.corrupted) issues.push(h('button', { type: 'button', class: 'pcard-issue err', onclick: e => { e.stopPropagation(); openProjectHistoryModal(p.id, p.title, { onRestored: load }); } }, iconEl('alert', 12), 'Timeline com falha', h('b', {}, 'Recuperar')));
    const meta = [p.format || '16:9', String(p.resolution || '1080p').replace(/^4k$/i, '4K'), formatDateShort(p.updatedAt).replace(' · ', ' ')].join(' · ');
    const chips = statusChips(p);
    return h('article', {
      class: `pcard${p.pinned ? ' pinned' : ''}${issues.length ? ' issue' : ''}`, tabindex: 0, role: 'link', 'aria-label': `Abrir ${p.title}`, dataset: { project: p.id },
      draggable: 'true', ondragstart: e => { e.dataTransfer.setData('application/x-phanes-project', p.id); e.dataTransfer.effectAllowed = 'move'; },
      title: `${p.clipCount || 0} clipe${p.clipCount === 1 ? '' : 's'} · ${p.mediaCount || 0} mídia${p.mediaCount === 1 ? '' : 's'} · ${fmtBytes(p.sizeBytes || 0)}`,
      onclick: () => openEditor(p.id),
      oncontextmenu: e => { e.preventDefault(); openMenuAt(e.clientX, e.clientY); },
      onkeydown: e => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter') { e.preventDefault(); openEditor(p.id); }
        else if (e.key === 'F2') { e.preventDefault(); rename(p); }
        else if (e.key === 'Delete') { e.preventDefault(); remove(p); }
        else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); openMenuAt(r.left + 24, r.top + 24); }
      }
    }, poster, h('div', { class: 'pcard-meta' }, h('b', {}, p.title), h('span', {}, meta), chips, issues));
  }

  async function putOnBoard(p) {
    try {
      const col = await addProjectCard(p);
      onBoard?.add(p.id);
      toast(`“${p.title}” entrou no Quadro, em ${col.name}`);
    } catch (err) { fail(err); }
  }

  /** "Continuar": o vídeo em que você mexeu por último, com a etapa e o passo seguinte, em destaque no topo. */
  function renderResume() {
    const last = [...projects].filter(p => !p.example && (p.clipCount > 0 || p.mediaCount > 0))
      .sort((a, b) => String(b.lastOpenedAt || b.updatedAt || '').localeCompare(String(a.lastOpenedAt || a.updatedAt || '')))[0];
    startBand.classList.toggle('has-resume', Boolean(last));
    if (!last) return put(resumeHost);
    const thumb = resolveApiMediaUrl(last.thumbnailUrl);
    const st = last.stage;
    // passo seguinte óbvio: exportado ainda não publicado → publicar
    const nextStep = st?.id === 'exported' ? ['Publicar', 'send', () => openPublishDialog({ projectId: last.id })] : null;
    put(resumeHost, h('article', { class: 'resume', tabindex: 0, role: 'link', 'aria-label': `Continuar ${last.title}`,
      onclick: () => openEditor(last.id), onkeydown: e => { if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); openEditor(last.id); } },
      oncontextmenu: e => { e.preventDefault(); openMenu(e.clientX, e.clientY, menuFor(last)); } },
      h('div', { class: `resume-poster${last.format && last.format !== '16:9' ? ' fit' : ''}` },
        thumb ? h('img', { src: thumb, alt: '', draggable: false }) : h('span', { class: 'pcard-blank' }, aspectShape(last.format, 40)),
        last.duration > 0 ? h('span', { class: 'pcard-dur mono' }, fmtDur(last.duration)) : null),
      h('div', { class: 'resume-text' },
        h('span', { class: 'resume-eyebrow' }, 'Continuar'),
        h('b', {}, last.title),
        h('div', { class: 'resume-meta' }, stageBadge(st), h('span', {}, ago(last.lastOpenedAt || last.updatedAt))),
        h('div', { class: 'resume-actions' },
          btn('Abrir', e => { e.stopPropagation(); openEditor(last.id); }, { cls: 'primary sm', ic: 'play' }),
          nextStep ? btn(nextStep[0], e => { e.stopPropagation(); nextStep[2](); }, { cls: 'sm', ic: nextStep[1] }) : null,
          onBoard && !onBoard.has(last.id) ? btn('Pôr no Quadro', async e => { e.stopPropagation(); await putOnBoard(last); renderResume(); }, { cls: 'ghost sm', ic: 'board' }) : null))));
  }

  /** Estado do projeto em chips: a etapa do vídeo, o que o agente mudou desde que você abriu, o que já saiu. */
  function statusChips(p) {
    const st = attention?.projects?.[p.id] || {};
    const out = [];
    const exported = st.exported && (!p.stage || (p.stage.id === 'exported' && p.stage.exportedAt === st.exported.at));
    if (p.stage && p.stage.id !== 'idea' && !(exported && !st.agent)) out.push(stageBadge(p.stage, { cls: 'pcard-stage' }));
    if (p.formatOf?.format) out.push(h('span', { class: 'pchip', title: 'Versão reenquadrada de outro projeto' }, `Versão ${p.formatOf.format}`));
    else if (p.formatVersions?.length) out.push(h('span', { class: 'pchip', title: p.formatVersions.map(v => v.format).join(' · ') }, `+${p.formatVersions.length} ${p.formatVersions.length === 1 ? 'formato' : 'formatos'}`));
    if (p.templateWaiting) out.push(h('button', { type: 'button', class: 'pchip warn', title: 'Solte a gravação no editor: ela entra no espaço do modelo', onclick: e => { e.stopPropagation(); openEditor(p.id); } }, 'Falta a gravação'));
    if (st.agent) out.push(h('button', { type: 'button', class: 'pchip accent', title: st.agent.summary || 'Ver o que mudou', onclick: e => { e.stopPropagation(); openAt(p.id, 'review'); } }, `${st.agent.name} editou`));
    if (exported && !st.agent) out.push(h('span', { class: 'pchip ok', title: st.exported.file || '' }, `Exportado ${ago(st.exported.at)}`));
    return out.length ? h('div', { class: 'pcard-chips' }, out.slice(0, 3)) : null;
  }

  const NEED_ICON = { agent: 'sparkle', export: 'download', 'export-failed': 'alert', 'publish-approve': 'send', 'publish-failed': 'alert' };
  function needAction(it) {
    if (it.action === 'review') return ['Revisar', () => openAt(it.projectId, 'review')];
    if (it.action === 'publish') return ['Abrir', () => { location.hash = it.publicationId ? `#/publish/${it.publicationId}` : '#/publish'; }];
    if (it.action === 'reveal' && it.outputPath) return ['Mostrar', () => desktopOpenPath({ targetPath: it.outputPath, reveal: true }).catch(() => openEditor(it.projectId))];
    return ['Abrir', () => openEditor(it.projectId)];
  }
  /** "Precisa de você": o que mudou ou espera decisão em todos os projetos, com o botão de agir. */
  function renderNeeds() {
    const items = attention?.items || [];
    needsHost.hidden = !items.length;
    if (!items.length) return put(needsHost);
    const shown = needsAll ? items : items.slice(0, 4);
    put(needsHost,
      h('div', { class: 'needs-head' }, h('h2', {}, 'Precisa de você'), h('span', { class: 'needs-count' }, String(items.length)),
        items.length > 4 ? h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { needsAll = !needsAll; renderNeeds(); } }, needsAll ? 'Menos' : 'Ver todos') : null),
      h('div', { class: 'needs-list' }, shown.map(it => {
        const [label, run] = needAction(it);
        return h('div', { class: `need need-${it.kind}` },
          h('span', { class: 'need-ic' }, iconEl(NEED_ICON[it.kind] || 'dot', 14)),
          h('div', { class: 'need-text' }, h('b', {}, it.title), h('span', {}, [it.projectTitle, it.detail].filter(Boolean).join(' · '))),
          h('span', { class: 'need-at' }, it.at ? ago(it.at) : ''),
          btn(label, run, { cls: 'sm' }));
      })));
  }

  const deletedCard = bk => h('article', { class: 'pcard deleted' },
    h('div', { class: 'pcard-poster' }, h('span', { class: 'pcard-blank' }, iconEl('trash', 22))),
    h('div', { class: 'pcard-meta' }, h('b', {}, bk.title || bk.projectId), h('span', {}, `Excluído ${formatDateShort(bk.deletedAt).replace(' · ', ' ')} · ${fmtBytes(bk.bytes || 0)}`),
      btn('Restaurar', () => act(() => api(`/system/recovery/deleted/${encodeURIComponent(bk.backupFile)}/restore`, { method: 'POST', json: {} }), `“${bk.title || 'Projeto'}” restaurado`), { cls: 'sm' })));

  function renderNotices() {
    const items = [];
    const examples = projects.filter(p => p.example);
    if (examples.length) {
      items.push(h('div', { class: 'pn-banner inline' }, h('span', { class: 'grow' }, `${examples.length} projeto${examples.length > 1 ? 's' : ''} de exemplo de uma versão anterior`),
        btn('Remover', () => openConfirmModal({
          title: 'Remover projetos de exemplo?', message: examples.map(p => p.title).join(' · '), detail: 'São exemplos vazios criados por versões anteriores. Nenhum projeto seu é afetado.', confirmLabel: 'Remover', danger: true,
          onConfirm: async () => { for (const p of examples) await api(`/projects/${encodeURIComponent(p.id)}`, { method: 'DELETE', json: { createBackup: false, deleteFiles: true } }); toast('Exemplos removidos'); load(); }
        }), { cls: 'sm' })));
    }
    if (recovery && !recoveryHidden) {
      for (const cp of recovery.corruptedTimelineProjects || []) {
        // o motor já restaurou a última versão íntegra ao ler o projeto; aqui é só o aviso, até alguém ver
        const seen = () => api(`/projects/${encodeURIComponent(cp.projectId)}/notices/ack`, { json: { ids: [cp.noticeId] } }).catch(() => {});
        items.push(h('div', { class: 'pn-banner warn inline' }, h('span', { class: 'grow' }, `O arquivo de “${cp.title || cp.projectId}” estava danificado. O Phanes restaurou a última versão íntegra.`),
          btn('Ver versões', () => openProjectHistoryModal(cp.projectId, cp.title, { onRestored: load }), { cls: 'sm' }),
          btn('Ok', async () => { await seen(); load(); }, { cls: 'sm' })));
      }
      if (recovery.hasAlert) {
        items.push(h('div', { class: 'pn-banner inline', title: recovery.stateRecovery?.message || recovery.sessionReport?.message || null }, h('span', { class: 'grow' }, 'A última sessão fechou sem aviso. Seus projetos foram verificados.'),
          btn('Ok', async () => { try { await api('/system/recovery/dismiss', { method: 'POST', json: {} }); } catch {} recoveryHidden = true; renderNotices(); }, { cls: 'sm' })));
      }
    }
    put(notices, ...items);
    notices.hidden = !items.length;
  }

  function renderStart() {
    // o que mais se faz vem primeiro: soltar a gravação e gravar; depois os formatos em branco, os modelos e os shorts
    put(startHost,
      h('button', { type: 'button', class: 'start-card drop', title: 'Vídeos, áudios, imagens ou um pacote .zip', onclick: () => fileIn.click() },
        h('span', { class: 'start-stage' }, dIcon('upload', 20)), h('b', {}, 'Solte arquivos'), h('span', {}, 'ou clique para escolher')),
      h('button', { type: 'button', class: 'start-card rec', title: 'Grave a tela, a câmera ou a narração num projeto novo', onclick: recordNew },
        h('span', { class: 'start-stage' }, h('span', { class: 'start-rec-dot', 'aria-hidden': 'true' })), h('b', {}, 'Gravar'), h('span', {}, 'tela, câmera ou voz')),
      ...templates.map(t => h('button', { type: 'button', class: 'start-card', title: t.description || null, onclick: () => quickCreate(t) },
        h('span', { class: 'start-stage' }, aspectShape(t.format, 30), t.id?.startsWith('blank') ? null : h('span', { class: 'start-tag' }, 'Modelo')),
        h('b', {}, t.name.replace(/^Em branco · /, '')), h('span', {}, t.format))),
      ...userTemplates.map(t => h('button', { type: 'button', class: 'start-card mine', title: [t.name, t.description].filter(Boolean).join(' · '),
        onclick: () => openNewEpisode(t, { openEditor }),
        oncontextmenu: e => { e.preventDefault(); openMenu(e.clientX, e.clientY, templateMenu(t, load)); } },
        h('span', { class: 'start-stage' }, aspectShape(t.format, 30), h('span', { class: 'start-tag' }, 'Seu modelo')),
        h('b', {}, t.name), h('span', {}, [t.has?.intro && 'vinheta', t.has?.outro && 'encerramento', t.has?.music && 'trilha'].filter(Boolean).join(' · ') || t.format))),
      h('button', { type: 'button', class: 'start-card', title: 'Escolha um vídeo longo: o Phanes acha os trechos que fecham sozinhos e monta cortes 9:16 com legenda no mesmo projeto, cada um exportado como arquivo', onclick: () => shortsIn.click() },
        h('span', { class: 'start-stage' }, iconEl('vertical', 22), h('span', { class: 'start-tag' }, '9:16')), h('b', {}, 'Shorts de um vídeo'), h('span', {}, 'cortes 9:16 com legenda')));
  }

  function renderList() {
    put(sortBtn, dIcon('sort', 14), h('span', {}, SORTS.find(s => s[0] === sort)?.[1] || 'Ordenar'));
    const deleted = recovery?.deletedProjectBackups || [];
    const withIssue = projects.filter(p => p.hasIssues || p.missingMediaCount > 0 || p.corrupted);
    const pinned = projects.filter(p => p.pinned);
    const tabs = [{ id: 'all', label: 'Todos', count: projects.length }];
    if (pinned.length) tabs.push({ id: 'pinned', label: 'Fixados', count: pinned.length });
    // pastas: filtro, alvo de soltar projetos e menu (renomear, desfazer)
    const isProjectDrag = e => [...(e.dataTransfer?.types || [])].includes('application/x-phanes-project');
    const dropInto = folder => e => { const p = projects.find(x => x.id === e.dataTransfer.getData('application/x-phanes-project')); if (p && (p.folder || '') !== folder) setFolder(p, folder); };
    tabs[0].accepts = isProjectDrag; tabs[0].onDrop = dropInto(''); tabs[0].title = 'Todos · solte um projeto aqui para tirar da pasta';
    for (const f of folderNames()) tabs.push({ id: `folder:${f}`, label: f, icon: 'folder', count: projects.filter(x => x.folder === f).length, title: `${f} · solte projetos aqui · botão direito para renomear`,
      accepts: isProjectDrag, onDrop: dropInto(f), menu: () => [{ label: 'Renomear…', icon: 'edit', action: () => renameFolder(f) }, { label: 'Desfazer pasta', icon: 'folder', action: () => undoFolder(f) }] });
    if (withIssue.length) tabs.push({ id: 'issues', label: 'Com pendências', count: withIssue.length });
    if (deleted.length) tabs.push({ id: 'deleted', label: 'Excluídos', count: deleted.length });
    if (!tabs.some(t => t.id === filter)) filter = 'all';
    put(pillsHost, tabs.length > 1 ? pillBar(tabs, filter, id => { filter = id; renderList(); }) : null);
    listHead.hidden = tabs.length < 2;

    if (loadError) return put(gridHost, emptyLine(loadError, btn('Tentar de novo', load, { cls: 'sm' })));
    if (!loaded) return put(gridHost, h('div', { class: 'pcard-grid', 'aria-hidden': 'true' }, Array.from({ length: 4 }, () => h('div', { class: 'pcard pcard-skeleton' }, h('div', { class: 'pcard-poster' }), h('div', { class: 'pcard-meta' }, h('b', {}, ' '), h('span', {}, ' '))))));
    if (filter === 'deleted') return put(gridHost, h('div', { class: 'pcard-grid' }, deleted.map(deletedCard)));

    let list = projects.filter(p => (filter !== 'pinned' || p.pinned) && (filter !== 'issues' || withIssue.includes(p)) &&
      (!filter.startsWith('folder:') || p.folder === filter.slice(7)) &&
      (!query || `${p.title || ''} ${p.format || ''} ${p.folder || ''} ${(p.tags || []).join(' ')}`.toLowerCase().includes(query)));
    const cmp = {
      title: (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'pt-BR'),
      sizeBytes: (a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0),
      duration: (a, b) => (b.duration || 0) - (a.duration || 0),
      created: (a, b) => String(b.created || '').localeCompare(String(a.created || '')),
      updatedAt: (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    }[sort] || (() => 0);
    list = [...list].sort((a, b) => (filter === 'all' && !query ? Number(b.pinned) - Number(a.pinned) : 0) || cmp(a, b));

    if (!projects.length) {
      return put(gridHost, h('div', { class: 'pg-hero' },
        h('span', { class: 'pg-hero-mark' }, iconEl('phanes', 28)),
        h('b', {}, 'Traga seu primeiro vídeo à luz'),
        h('span', {}, 'Escolha um formato acima ou solte seus arquivos em qualquer lugar da janela.'),
        h('div', { class: 'row' }, btn('Novo projeto', openNewProject, { cls: 'primary', ic: 'plus' }), btn('Importar pacote', () => openImportPackageModal({ onImported: load, openEditor }), { dic: 'package' }))));
    }
    if (!list.length) return put(gridHost, emptyLine('Nenhum projeto encontrado.'));
    put(gridHost, h('div', { class: 'pcard-grid' }, list.map(card)));
  }

  async function load() {
    const seq = ++loadSeq;
    try {
      const [data, rec, att] = await Promise.all([api('/editor/projects'), api('/system/recovery').catch(() => null), focusSent().then(() => api('/hub/attention')).catch(() => null)]);
      if (seq !== loadSeq) return;
      projects = data.projects || []; templates = Array.isArray(data.templates) ? data.templates : []; userTemplates = Array.isArray(data.userTemplates) ? data.userTemplates : []; recovery = rec; attention = att; loaded = true; loadError = null;
      writeListCache();
    } catch (err) {
      if (seq !== loadSeq) return;
      loadError = `Não foi possível carregar os projetos: ${cleanUiErrorMessage(err)}`;
    }
    renderNotices(); renderNeeds(); renderResume(); renderStart(); renderList();
    boardProjectIds().then(ids => { if (seq === loadSeq) { onBoard = ids; renderResume(); } }).catch(() => {});
  }

  const search = searchBox({ placeholder: 'Buscar', 'aria-label': 'Buscar projeto', oninput: e => { query = e.target.value.trim().toLowerCase(); renderList(); } });
  const dropVeil = h('div', { class: 'pg-drop', hidden: true }, h('div', {}, dIcon('upload', 28), h('b', {}, 'Solte para começar'), h('span', {}, 'Vídeos, áudios e imagens viram um projeto novo · um .zip é importado')));
  const el = h('div', { class: 'pg pg-projects' },
    h('header', { class: 'pg-head' }, h('h1', {}, 'Projetos'), h('span', { class: 'sp' }),
      h('div', { class: 'pg-tools' }, search, sortBtn,
        btn('Importar', () => openImportPackageModal({ onImported: load, openEditor }), { cls: 'ghost', dic: 'package', title: 'Importar um pacote de projeto (.zip)' }),
        btn('Novo projeto', openNewProject, { cls: 'primary', ic: 'plus' }))),
    notices, needsHost, startBand,
    listHead,
    gridHost, busyEl, dropVeil, fileIn, shortsIn);

  // Soltar arquivos em qualquer ponto da tela: mídia cria um projeto, .zip abre a importação.
  let depth = 0;
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  el.addEventListener('dragenter', e => { if (!hasFiles(e)) return; depth++; dropVeil.hidden = false; });
  el.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  el.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) dropVeil.hidden = true; });
  el.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; dropVeil.hidden = true; startFromFiles([...e.dataTransfer.files]); });

  if (loaded) renderResume(); // lista da última abertura
  renderStart(); renderList();
  return { el, load };
}

/* ══════════════ Agente (MCP) ══════════════ */

const CLIENTS = [
  ['claudeDesktop', 'Claude Desktop', 'Configurações › Desenvolvedor › Editar configuração: cole dentro de claude_desktop_config.json e reinicie o Claude.'],
  ['cursor', 'Cursor', 'Cole em ~/.cursor/mcp.json e recarregue os servidores MCP nas configurações do Cursor.'],
  ['codex', 'Codex', 'Cole em ~/.codex/config.toml e reinicie o Codex.'],
  ['claudeCode', 'Claude Code', 'Cole o comando no terminal, ou use a configuração automática em ~/.claude.json.'],
  ['antigravity', 'Antigravity', 'Cole em ~/.gemini/antigravity/mcp_config.json e recarregue os servidores MCP.'],
  ['genericStdio', 'Outro (stdio)', 'Para qualquer cliente MCP que inicia o servidor por comando.'],
  ['genericHttp', 'HTTP', 'Para clientes que conectam por URL (Streamable HTTP), com o Phanes aberto.']
];
// O que pedir: frases para colar no agente. Cada uma corresponde a ferramentas que existem no MCP do Phanes.
const ASKS = [
  ['Isso que marquei', 'Melhore o trecho que eu marquei no Phanes e me diga o que mudou.'],
  ['Primeiro corte', 'No projeto aberto no Phanes, faça o primeiro corte (retomadas e pausas) e me diga o que tirou.'],
  ['Revisar como editor', 'Revise o vídeo aberto no Phanes como um editor: rode o check-up, corrija o que for objetivo e me liste o resto.'],
  ['Cortes do vídeo', 'Do vídeo longo aberto no Phanes, leia a transcrição inteira e monte cortes verticais com legenda que fechem sozinhos, prontos para exportar.'],
  ['Som profissional', 'No vídeo aberto no Phanes, trate a voz, coloque trilha e efeitos nos momentos certos e deixe a voz sempre na frente.'],
  ['Traduzir legendas', 'Traduza as legendas do vídeo aberto no Phanes para [idioma]. Leia o vídeo inteiro antes e traduza pelo sentido e pelo tom de quem fala, não ao pé da letra.'],
  ['Preparar publicação', 'Prepare a publicação do vídeo exportado no Phanes (título, descrição e capítulos) para eu aprovar.']
];
const OP_AREA = [[/^(timeline|clip|track)/, 'Timeline'], [/^(captions|subtitle)/, 'Legendas'], [/^(audio|sound|voice|music)/, 'Som'], [/^(render|export|vertical)/, 'Exportação'], [/^(publish)/, 'Publicação'],
  [/^(creative|motion|graphics|color|visual)/, 'Visual'], [/^(speech|transcript|text_edit)/, 'Fala'], [/^(retention|montage|editorial|speakers|edit_brief|plan)/, 'Edição'], [/^(media|project)/, 'Projeto']];
const opArea = tool => (OP_AREA.find(([re]) => re.test(String(tool || ''))) || [null, 'Ação'])[1];
const humanOp = s => String(s || '').replace(/\s*\((?:[a-z]+-)+[a-z0-9]{6,}\)/gi, '').replace(/\s+/g, ' ').trim();
const snippetOf = raw => raw == null ? '' : typeof raw === 'string' ? raw : typeof raw.toml === 'string' && raw.toml.trim() ? raw.toml : JSON.stringify(raw, null, 2);

function agentView({ compact = false } = {}) {
  let client = lsGet('cs-agent-client', 'claudeDesktop'), test = null, testing = false, installingId = null, manualOpen = false, loaded = false, titles = new Map();
  const body = h('div', { class: 'pg-body' });

  const configureClient = target => {
    openConfirmModal({
      title: `Conectar no ${target.label}?`,
      message: `O Phanes vai adicionar o servidor "phanes" ao arquivo de configuração do ${target.label}, preservando todos os seus outros servidores MCP.`,
      detail: `Arquivo: ${target.configPath} · ${target.fileExists ? 'Um backup (.bak) será criado automaticamente antes de gravar.' : 'Um arquivo novo será criado (se já existir, um backup .bak é salvo automaticamente).'}`,
      confirmLabel: target.configured && !target.upToDate ? 'Atualizar configuração' : 'Configurar automaticamente',
      onConfirm: async () => {
        installingId = target.id; render();
        try {
          const res = await api('/mcp/install-client', { method: 'POST', json: { clientId: target.id } });
          if (res?.info) state.desktop.mcp = res.info;
          else await refreshMcpInfo().catch(() => {});
          toast(res.alreadyUpToDate
            ? `${target.label} já está configurado com o caminho atual.`
            : `${target.label} configurado. ${res.restartHint || ''}${res.backupPath ? ` Cópia do arquivo anterior: ${res.backupPath}` : ''}`);
        } catch (err) {
          fail(err);
        } finally {
          installingId = null; render();
        }
      }
    });
  };

  const disconnectClient = target => {
    openConfirmModal({
      title: `Desconectar do ${target.label}?`,
      message: `O servidor "phanes" sai da configuração do ${target.label}. Os outros servidores MCP ficam como estão.`,
      detail: `Arquivo: ${target.configPath} · A versão atual fica guardada em .bak.`,
      confirmLabel: 'Desconectar',
      onConfirm: async () => {
        installingId = target.id; render();
        try {
          const res = await api('/mcp/uninstall-client', { method: 'POST', json: { clientId: target.id } });
          if (res?.info) state.desktop.mcp = res.info;
          else await refreshMcpInfo().catch(() => {});
          toast(res.removed ? `Phanes desconectado do ${target.label}. ${res.restartHint || ''}` : `O ${target.label} já não tinha o Phanes configurado.`);
        } catch (err) {
          fail(err);
        } finally {
          installingId = null; render();
        }
      }
    });
  };

  const render = () => {
    if (!loaded) return put(body, skeleton(3));
    const info = state.desktop.mcp || {};
    const clients = info.clients || {};
    const targets = Array.isArray(info.installTargets) ? info.installTargets : [];
    const sessions = info.activeSessions || [];
    const ops = (info.recentOperations || []).filter(op => op.agent === true || (op.agent == null && (op.transport === 'stdio' || op.transport === 'streamable-http'))).slice(0, 12);
    const url = info.httpUrl || `${location.origin}/mcp`;
    const available = CLIENTS.filter(([key]) => clients[key]);
    if (!available.some(([key]) => key === client)) client = available[0]?.[0] || 'claudeDesktop';
    const [, clientLabel, clientTip] = CLIENTS.find(([key]) => key === client) || CLIENTS[0];
    const code = snippetOf(clients[client]);

    const autoConnectBlock = targets.length ? h('div', { class: 'mcp-clients-grid' }, targets.map(t => {
      const status = t.parseError ? ['JSON inválido', 'danger']
        : t.upToDate ? ['Configurado', 'ok']
        : t.configured ? ['Atualizar', 'warn']
        : t.detected ? ['Detectado', 'accent']
        : ['Não encontrado', ''];
      const actLabel = installingId === t.id ? 'Configurando…'
        : t.upToDate ? 'Reconfigurar'
        : t.configured ? 'Atualizar'
        : `Conectar no ${t.label}`;
      return h('div', { class: `mcp-client-card${t.upToDate ? ' is-ready' : t.detected ? ' is-detected' : ''}` },
        h('div', { class: 'mcp-client-head' },
          h('b', {}, t.label),
          chipEl(status[0], status[1])),
        h('span', { class: 'mcp-client-path mono', title: t.configPath }, t.configPath.replace(/^.*([\\/][^\\/]+[\\/][^\\/]+)$/, '…$1')),
        h('div', { class: 'mcp-client-foot' },
          // arquivo com erro de sintaxe: gravar por cima apagaria o que a pessoa tem lá; ela corrige ou usa a configuração manual
          btn(actLabel, () => configureClient(t), { cls: t.upToDate ? 'sm ghost' : (t.detected || t.configured ? 'sm primary' : 'sm'), disabled: Boolean(installingId) || Boolean(t.parseError),
            title: t.parseError ? 'O arquivo de configuração tem um erro de sintaxe. Corrija o arquivo ou use a configuração manual abaixo.' : undefined }),
          t.configured && !t.parseError ? btn('Desconectar', () => disconnectClient(t), { cls: 'sm ghost', disabled: Boolean(installingId), title: `Tira o Phanes da configuração do ${t.label}` }) : null));
    })) : null;

    const manualBlock = h('details', { class: 'pg-more cr-manual-mcp', open: manualOpen || !targets.length, ontoggle: e => { manualOpen = e.target.open; } },
      h('summary', {}, 'Configuração manual (JSON / TOML / CLI / HTTP)'),
      h('div', { class: 'cr-manual-mcp-body' },
        pillBar(available.map(([id, label]) => ({ id, label })), client, id => { client = id; lsSet('cs-agent-client', id); render(); }),
        h('p', { class: 'muted', style: { margin: '2px 0 6px', fontSize: '11.5px' } }, clientTip),
        h('div', { class: 'code-card' }, h('pre', {}, code),
          btn('Copiar', () => copyText(code, `${clientLabel}: copiado`), { cls: 'sm', dic: 'copy' })),
        compact ? null : h('div', { class: 'kv-row' }, h('span', {}, 'Endereço HTTP'), h('code', { class: 'mono' }, url), h('button', { type: 'button', class: 'ib', title: 'Copiar endereço', 'aria-label': 'Copiar endereço', onclick: () => copyText(url, 'Endereço copiado') }, dIcon('copy', 13)))));

    put(body,
      h('div', { class: 'stat-card' },
        h('span', { class: `stat-dot${sessions.length ? ' ok' : ''}` }),
        h('div', { class: 'grow' },
          h('b', {}, sessions.length ? `${sessions.length} agente${sessions.length > 1 ? 's' : ''} conectado${sessions.length > 1 ? 's' : ''}` : 'Pronto para conectar'),
          h('span', {}, [info.toolCount ? `${info.toolCount} ferramentas` : null, ...sessions.slice(0, 3).map(s => s.label || s.clientName || s.client || s.name).filter(Boolean)].filter(Boolean).join(' · '))),
        test ? chipEl(test.ok ? `Tudo certo${test.latencyMs != null ? ` · ${test.latencyMs} ms` : ''}` : (test.error || test.httpError || 'Falhou'), test.ok ? 'ok' : 'danger') : null,
        btn(testing ? 'Testando…' : 'Testar', async () => {
          testing = true; render();
          try { test = await api('/mcp/test-connection', { json: {} }); } catch (err) { test = { ok: false, error: cleanUiErrorMessage(err) }; }
          testing = false; render();
        }, { disabled: testing })),
      section('Conectar em 1 clique', hint('Escolha o aplicativo de IA que você usa neste computador. O Phanes grava a configuração com backup automático, mantendo seus outros servidores MCP intactos.', 'Conectar agente'),
        autoConnectBlock,
        manualBlock),
      compact ? null : section('Atividade', ops.length ? btn(null, load, { cls: 'ghost icon sm', dic: 'refresh', title: 'Atualizar' }) : null,
        ops.length ? activity(ops) : emptyLine('Nada ainda. O que o agente fizer aparece aqui.')));
    if (!compact) body.insertBefore(asks(), body.children[2] || null);
  };
  /** Frases prontas para colar no agente conectado. */
  const asks = () => section('O que pedir', null,
    h('div', { class: 'ask-grid' }, ASKS.map(([title, text]) => h('button', { type: 'button', class: 'ask-card', title: 'Copiar e colar no seu agente', onclick: () => copyText(text, 'Copiado: cole no seu agente') },
      h('b', {}, title), h('span', {}, text), h('i', { class: 'ask-copy' }, dIcon('copy', 12))))),
    h('p', { class: 'ask-hint' }, h('kbd', {}, 'I'), h('kbd', {}, 'O'), ' marcam um trecho · selecionar texto na transcrição também · ', h('kbd', {}, 'Ctrl+Shift+C'), ' copia uma referência para colar no chat'));
  /** Atividade por projeto, em linguagem de gente: área, o que mudou, quando. */
  function activity(ops) {
    const groups = [];
    for (const op of ops) {
      const g = groups[groups.length - 1];
      if (g && g.projectId === (op.projectId || null)) g.ops.push(op); else groups.push({ projectId: op.projectId || null, ops: [op] });
    }
    return h('div', { class: 'act-list' }, groups.map(g => h('div', { class: 'act-group' },
      h('div', { class: 'act-head' }, h('b', {}, g.projectId ? titles.get(g.projectId) || 'Projeto' : 'Geral'), h('span', {}, `${g.ops.length} ${g.ops.length === 1 ? 'ação' : 'ações'} · ${ago(g.ops[0].timestamp)}`),
        g.projectId && titles.has(g.projectId) ? btn('Abrir', () => { location.hash = `#/project/${g.projectId}`; }, { cls: 'ghost sm' }) : null),
      g.ops.slice(0, 4).map(op => h('div', { class: 'act-row', title: op.tool || '' }, h('span', { class: 'act-area' }, opArea(op.tool)), h('span', { class: 'act-text' }, humanOp(op.summary || op.message) || 'Consulta'))),
      g.ops.length > 4 ? h('div', { class: 'act-more' }, `+ ${g.ops.length - 4}`) : null)));
  }
  async function load() {
    try { await refreshMcpInfo(); } catch (err) { fail(err); }
    try { const r = await api('/projects'); titles = new Map((r.projects || r || []).map(p => [p.id, p.title || 'Sem título'])); } catch {}
    loaded = true; render();
  }
  render();
  return { el: body, load };
}

/* ══════════════ Modelos ══════════════ */

const WHISPER_TIP = {
  tiny: 'O mais rápido, para rascunhos.', base: 'Rápido, para áudio limpo.', small: 'Bom equilíbrio entre velocidade e precisão.',
  medium: 'Mais preciso em termos técnicos e sotaques.', 'large-v3-turbo': 'A maior precisão, vários idiomas.'
};
// o nome que uma pessoa entende; o técnico fica como detalhe
const WHISPER_PLAIN = { tiny: 'Rascunho', base: 'Rápido', small: 'Equilibrado', medium: 'Preciso', 'large-v3-turbo': 'Máxima precisão' };
const whisperState = m => {
  const st = String(m.status || '').toLowerCase();
  return ['ready', 'available', 'installed'].includes(st) ? 'ready' : st === 'downloading' ? 'downloading' : ['failed', 'error'].includes(st) ? 'failed' : 'absent';
};

const VOICE_MODE = { custom: 'vozes prontas', clone: 'voz a partir de um áudio', design: 'voz descrita por texto' };
const voiceModelName = m => m.label || ['Qwen3-TTS', m.family, VOICE_MODE[m.mode] ? '· ' + VOICE_MODE[m.mode] : ''].filter(Boolean).join(' ');
const VOICE_ABOUT = { 'qwen3-tts': 'Vários idiomas: vozes prontas, voz descrita por texto e clonagem.', chatterbox: 'Feito para português do Brasil.' };
const VOICE_STEP = { 'model-install': 'Baixando o modelo', 'runtime-setup': 'Instalando o motor', 'runtime-install': 'Instalando o motor' };
const moreBtn = (label, items) => h('button', { type: 'button', class: 'ib', title: 'Mais ações', 'aria-label': 'Mais ações de ' + label, html: icon('more', 14), onclick: e => {
  const r = e.currentTarget.getBoundingClientRect();
  openMenu(r.left, r.bottom + 4, items.filter(Boolean));
} });

/** Modelos locais: transcrição (Faster-Whisper) e, fora do modo enxuto, os motores e modelos de voz. */
function modelsView({ compact = false } = {}) {
  let loaded = false, timer = null, voice = null;
  const body = h('div', { class: 'pg-body' });
  const call = async (path, opts, okMsg) => { try { await api(path, opts); if (okMsg) toast(okMsg); await refreshWhisperModels(); } catch (err) { fail(err); } render(); poll(); };
  const loadVoice = async () => { if (compact) return; try { voice = await api('/voice'); } catch { /* vozes são opcionais: sem resposta, a seção some */ } };
  const voiceCall = async (action, args, okMsg) => { await api('/voice', { json: { tool: 'voice_models', action, ...args } }); if (okMsg) toast(okMsg); await loadVoice(); render(); poll(); };
  const installing = () => voice?.installation?.status === 'running';
  const poll = () => {
    clearTimeout(timer);
    const whisperBusy = (state.desktop.whisper?.models || []).some(m => m.status === 'downloading') || state.desktop.whisper?.gpu?.installState?.status === 'installing';
    if (!body.isConnected || !(whisperBusy || installing())) return;
    timer = setTimeout(async () => {
      try { await Promise.all([whisperBusy ? refreshWhisperModels() : null, installing() ? loadVoice() : null]); } catch {}
      if (body.isConnected) render();
      poll();
    }, 1000);
  };

  const installEngine = p => {
    const plan = p.runtimePlan || {};
    openConfirmModal({
      title: (p.runtime?.installed ? 'Reparar ' : 'Instalar ') + p.label + '?',
      message: 'Download de cerca de ' + (plan.estimatedGB || '3–5') + ' GB. Roda só neste computador e pode ser removido depois.',
      detail: [plan.dependencies, plan.license ? 'Licenças: ' + plan.license : null].filter(Boolean).join(' · ') || null,
      confirmLabel: p.runtime?.installed ? 'Reparar' : 'Baixar e instalar',
      onConfirm: () => voiceCall('setup-runtime', { provider: p.id, confirm: true, device: 'cuda' })
    });
  };
  const installModel = m => openConfirmModal({
    title: 'Baixar ' + voiceModelName(m) + '?',
    message: 'Download de ' + fmtBytes(m.downloadBytes || m.bytes || 0) + '. Fica só neste computador e pode ser excluído depois.',
    detail: m.license ? 'Licença ' + (m.license === 'mit' ? 'MIT' : 'Apache-2.0') : null,
    confirmLabel: 'Baixar',
    onConfirm: () => voiceCall('install', { modelId: m.id, confirm: true })
  });

  const voiceSection = () => {
    const engines = voice?.providers || [];
    if (!engines.length) return null;
    const i = voice.installation, busy = installing();
    const fraction = busy && i.kind === 'model-install' && i.totalBytes > 0 ? Math.min(1, (Number(i.bytes) || 0) / i.totalBytes) : null;
    return section('Vozes IA', hint('Narração gerada no seu computador. Os motores são opcionais; depois de instalar um, baixe só os modelos que for usar.', 'Vozes IA'),
      busy ? h('div', { class: 'stat-card' }, h('span', { class: 'stat-dot busy' }),
        h('div', { class: 'grow' }, h('b', {}, VOICE_STEP[i.kind] || 'Instalando'),
          h('div', { class: 'progress' + (fraction == null ? ' is-wait' : '') }, h('i', { style: { width: (fraction == null ? 100 : Math.max(2, fraction * 100)) + '%' } })),
          h('span', {}, [fraction != null ? fmtBytes(i.bytes) + ' de ' + fmtBytes(i.totalBytes) : null, i.step || i.file].filter(Boolean).join(' · ') || 'Preparando…')),
        btn('Cancelar', () => voiceCall('cancel-install', {}).catch(fail), { cls: 'sm' })) : null,
      !busy && (i?.status === 'failed' || i?.error) ? h('div', { class: 'pn-banner warn inline' }, 'A instalação não terminou: ' + (i.error?.message || i.step || 'tente de novo.')) : null,
      engines.map(p => {
        const on = Boolean(p.runtime?.installed);
        const models = (voice.models || []).filter(m => (m.provider || 'qwen3-tts') === p.id);
        const ready = models.filter(m => m.installed);
        return h('div', { class: 'row-list', dataset: { engine: p.id } },
          h('div', { class: 'row-item' + (on ? ' on' : ''), title: VOICE_ABOUT[p.id] || null },
            h('span', { class: 'stat-dot' + (on ? ' ok' : '') }),
            h('div', { class: 'grow' }, h('b', {}, p.label, on ? null : chipEl('Opcional')),
              h('span', {}, on ? (ready.length ? ready.length + ' de ' + models.length + ' modelos · ' + fmtBytes(ready.reduce((sum, m) => sum + (Number(m.bytes) || 0), 0)) : 'Motor instalado · nenhum modelo baixado')
                : (VOICE_ABOUT[p.id] || 'Motor de voz') + ' ~' + (p.runtimePlan?.estimatedGB || '3–5') + ' GB')),
            on ? null : btn('Instalar', () => installEngine(p), { cls: 'sm', ic: 'download', disabled: busy }),
            on ? moreBtn(p.label, [
              { label: 'Reparar motor', icon: 'refresh', disabled: busy, action: () => installEngine(p) },
              p.root ? { label: 'Abrir pasta', icon: 'expand', action: () => desktopOpenPath({ targetPath: p.root, reveal: false }).catch(fail) } : null, '-',
              { label: 'Remover motor…', icon: 'trash', disabled: busy, action: () => openConfirmModal({ title: 'Remover ' + p.label + '?', message: 'Apaga só o ambiente deste motor. Modelos baixados e narrações já geradas ficam.', danger: true, confirmLabel: 'Remover', onConfirm: () => voiceCall('remove-runtime', { provider: p.id, confirm: true }) }) }
            ]) : null),
          on ? models.map(m => h('div', { class: 'row-item sub', dataset: { model: m.id } },
            h('div', { class: 'grow' }, h('b', {}, voiceModelName(m)), h('span', {}, fmtBytes(m.installed ? m.bytes : (m.downloadBytes || m.bytes) || 0))),
            m.installed ? chipEl('Instalado', 'ok') : btn('Baixar', () => installModel(m), { cls: 'sm', ic: 'download', disabled: busy }),
            m.installed ? moreBtn(voiceModelName(m), [
              { label: 'Verificar arquivos', icon: 'check', action: async () => { try { const r = await api('/voice', { json: { tool: 'voice_models', action: 'verify', modelId: m.id } }); toast(r.ok ? 'Arquivos íntegros.' : 'Arquivo corrompido: baixe o modelo de novo.', !r.ok); } catch (err) { fail(err); } } }, '-',
              { label: 'Excluir do computador…', icon: 'trash', disabled: busy, action: () => openConfirmModal({ title: 'Excluir ' + voiceModelName(m) + '?', message: 'O modelo sai do computador. Suas vozes e narrações ficam.', danger: true, confirmLabel: 'Excluir', onConfirm: () => voiceCall('remove', { modelId: m.id, confirm: true }) }) }
            ]) : null)) : null);
      }));
  };

  // recursos opcionais: um clique instala, outro remove (o progresso vem de addons.js)
  const ADDON_ICON = { stems: 'audio', cutout: 'lens', translate: 'captions' };
  const addonsSection = () => {
    const list = addonList();
    if (!list.length) return null;
    return section('Recursos opcionais', hint('Modelos grandes que só alguns usam. Ficam no seu computador e saem com um clique; o que você já fez com eles continua nos projetos.', 'Recursos opcionais'),
      h('div', { class: 'row-list', dataset: { addons: '' } }, list.map(a => {
        const prog = addonProgress(a), on = a.installed;
        return h('div', { class: 'row-item' + (on ? ' on' : ''), dataset: { addon: a.id }, title: a.license },
          h('span', { class: 'stat-dot' + (on ? ' ok' : prog ? ' busy' : a.state === 'failed' ? ' err' : '') }),
          iconEl(ADDON_ICON[a.id] || 'sparkle', 15),
          h('div', { class: 'grow' }, h('b', {}, a.label, on ? null : chipEl('Opcional')),
            prog ? h('div', { class: 'progress' }, h('i', { style: { width: Math.max(2, prog.pct) + '%' } })) : null,
            h('span', {}, prog ? prog.label + ' · ' + fmtBytes(a.progress.bytes) + ' de ' + fmtBytes(a.bytes)
              : a.state === 'failed' ? 'Não terminou: ' + (a.error?.message || 'tente de novo')
              : [a.about, fmtBytes(on ? a.diskBytes : a.bytes)].join(' · '))),
          prog ? btn('Cancelar', () => cancelInstall(a.id), { cls: 'sm' }) : null,
          !on && !prog ? btn(a.state === 'failed' ? 'Tentar de novo' : 'Instalar', () => askInstall(a.id), { cls: 'sm', ic: 'download' }) : null,
          on ? moreBtn(a.label, [{ label: 'Remover…', icon: 'trash', action: () => askRemove(a.id) }]) : null);
      })));
  };

  // Nomes e termos: o campo existe uma vez só (a tela se redesenha durante downloads e não pode apagar o que está sendo digitado)
  const vocabInput = h('input', { type: 'text', class: 'field', placeholder: 'Ex.: Phanes, CapCut, DaVinci', 'aria-label': 'Nomes e termos', spellcheck: false,
    onchange: async e => { try { const saved = await saveDesktopSettings({ whisperVocabulary: e.target.value }); e.target.value = saved.whisperVocabulary || ''; toast('Nomes e termos salvos'); } catch (err) { fail(err); } } });
  const vocabRow = () => {
    if (document.activeElement !== vocabInput) vocabInput.value = state.desktop.settings?.whisperVocabulary || '';
    return h('div', { class: 'vocab-row' },
      h('div', { class: 'path-row' }, h('span', {}, 'Nomes e termos'), vocabInput),
      h('p', {}, 'Nomes de pessoas, marcas e produtos que você fala, separados por vírgula. A transcrição passa a escrevê-los assim. O que você corrige na transcrição entra aqui sozinho.'));
  };

  const cudaCard = gpu => {
    if (!gpu) return null;
    const inst = gpu.installState || {};
    const busy = inst.status === 'installing';
    const ready = Boolean(gpu.canUseCuda);
    const pref = gpu.devicePreference || 'auto';
    const dotCls = ready ? ' ok' : busy ? ' busy' : inst.status === 'failed' ? ' err' : gpu.gpuDetected ? ' warn' : '';
    const badge = ready ? chipEl('GPU pronta', 'ok')
      : busy ? chipEl('Instalando…', 'accent')
      : gpu.gpuDetected ? chipEl('GPU detectada', 'warn')
      : chipEl('CPU', '');
    const setMode = mode => call('/whisper/gpu/mode', { method: 'POST', json: { device: mode } }, `Transcrição: modo ${mode === 'auto' ? 'Automático' : mode === 'cuda' ? 'GPU (CUDA)' : 'CPU'}`);
    const askInstallCuda = () => openConfirmModal({
      title: 'Instalar aceleração NVIDIA CUDA?',
      message: `Download de aproximadamente ${fmtBytes(gpu.estimatedBytes || 780 * 1024 * 1024)} (cuBLAS + cuDNN 12) para acelerar o Faster-Whisper em até 10× na sua GPU NVIDIA.`,
      detail: 'Fica isolado na pasta do Phanes (não altera drivers do Windows) e pode ser removido com 1 clique depois.',
      confirmLabel: 'Baixar e instalar',
      onConfirm: () => call('/whisper/gpu/install', { method: 'POST', json: { confirm: true } }, 'Instalando pacote CUDA…')
    });
    const askRemoveCuda = () => openConfirmModal({
      title: 'Remover pacote CUDA opcional?',
      message: `Libera ${fmtBytes(gpu.managedBytes || 0)}. A transcrição volta a rodar no processador (CPU).`,
      danger: true,
      confirmLabel: 'Remover',
      onConfirm: () => call('/whisper/gpu', { method: 'DELETE' }, 'Pacote CUDA removido')
    });
    const modeBtn = (id, label, disabled = false) => h('button', {
      type: 'button',
      class: `btn sm${pref === id ? ' primary' : ' ghost'}`,
      disabled: busy || disabled,
      'aria-pressed': String(pref === id),
      onclick: () => setMode(id)
    }, label);

    return h('div', { class: 'row-list', dataset: { whisperGpu: '' } },
      h('div', { class: `row-item${ready ? ' on' : ''}` },
        h('span', { class: `stat-dot${dotCls}` }),
        h('div', { class: 'grow' },
          h('b', {}, 'Aceleração por GPU (NVIDIA CUDA)', badge),
          busy ? h('div', { class: 'progress' }, h('i', { style: { width: `${Math.max(4, Number(inst.percent) || 10)}%` } })) : null,
          h('span', {}, busy
            ? (inst.step || 'Instalando bibliotecas CUDA…')
            : inst.status === 'failed' && inst.error
              ? `Falha na instalação: ${inst.error}`
              : gpu.detail)),
        busy ? btn('Cancelar', () => call('/whisper/gpu/cancel', { method: 'POST', json: {} }, 'Instalação CUDA cancelada'), { cls: 'sm' })
          : (gpu.gpuDetected && !gpu.cudaRuntimeReady && gpu.supportedPlatform)
            ? btn(inst.status === 'failed' ? 'Tentar de novo' : 'Instalar CUDA', askInstallCuda, { cls: 'sm primary', ic: 'download' })
            : null,
        gpu.managedInstalled && !busy
          ? moreBtn('CUDA', [{ label: 'Remover pacote CUDA…', icon: 'trash', action: askRemoveCuda }])
          : null),
      gpu.gpuDetected ? h('div', { class: 'row-item sub' },
        h('div', { class: 'grow' }, h('span', {}, 'Dispositivo usado na transcrição (com recuo automático para CPU se a GPU estiver ocupada)')),
        h('div', { class: 'row', style: { gap: '4px' } },
          modeBtn('auto', 'Automático'),
          modeBtn('cuda', 'GPU', !gpu.cudaRuntimeReady),
          modeBtn('cpu', 'CPU'))) : null);
  };

  const render = () => {
    if (!loaded) return put(body, skeleton(4));
    const data = state.desktop.whisper || {};
    const models = data.models || [];
    const def = data.defaultModel || state.desktop.settings?.whisperDefaultModel || 'small';
    put(body,
      section('Transcrição', hint('Transcreve a fala no seu computador, sem internet. O modelo marcado como padrão é usado nas novas transcrições.', 'Transcrição'),
        models.length ? h('div', { class: 'row-list' }, models.map(m => {
          const st = whisperState(m), isDef = Boolean(m.isDefault || m.id === def);
          const pct = Math.max(0, Math.min(100, Number(m.downloadProgress?.percent) || 0));
          const tech = String(m.name || m.id).replace(/\s*\(recomendado\)/i, '');
          const name = WHISPER_PLAIN[m.id] || tech;
          return h('div', { class: 'row-item' + (isDef ? ' on' : ''), title: m.description || WHISPER_TIP[m.id] || null },
            h('span', { class: 'stat-dot' + (st === 'ready' ? ' ok' : st === 'failed' ? ' err' : st === 'downloading' ? ' busy' : '') }),
            h('div', { class: 'grow' }, h('b', {}, name, m.id === 'small' && !(isDef && st === 'ready') ? chipEl('Recomendado') : null, isDef && st === 'ready' ? chipEl('Padrão', 'accent') : null),
              st === 'downloading' ? h('div', { class: 'progress' }, h('i', { style: { width: pct + '%' } })) : null,
              h('span', {}, st === 'downloading' ? 'Baixando · ' + pct.toFixed(0) + '%' : st === 'failed' ? 'O download falhou' : [WHISPER_PLAIN[m.id] ? tech : null, m.sizeLabel || fmtBytes(m.sizeBytes)].filter(Boolean).join(' · '))),
            st === 'downloading' ? btn('Cancelar', () => call('/whisper/models/' + encodeURIComponent(m.id) + '/cancel', { json: {} }), { cls: 'sm' }) : null,
            st === 'absent' || st === 'failed' ? btn('Baixar', () => call('/whisper/models/' + encodeURIComponent(m.id) + '/download', { json: {} }), { cls: 'sm', ic: 'download' }) : null,
            st === 'ready' && !isDef ? btn('Usar', () => call('/whisper/models/default', { json: { modelId: m.id } }, name + ' é o padrão'), { cls: 'sm' }) : null,
            st === 'ready' ? moreBtn(name, [
              m.path ? { label: 'Abrir pasta', icon: 'expand', action: () => desktopOpenPath({ targetPath: m.path, reveal: false }).catch(fail) } : null,
              { label: 'Excluir do computador…', icon: 'trash', action: () => openConfirmModal({ title: 'Excluir ' + name + '?', message: 'Os arquivos do modelo saem do computador. Você pode baixar de novo depois.', danger: true, confirmLabel: 'Excluir', onConfirm: async () => { await api('/whisper/models/' + encodeURIComponent(m.id), { method: 'DELETE' }); await refreshWhisperModels(); render(); } }) }
            ]) : null);
        })) : emptyLine('Nenhum modelo disponível.', btn('Atualizar', load, { cls: 'sm' })),
        cudaCard(data.gpu),
        vocabRow()),
      compact ? null : addonsSection(),
      voiceSection());
  };
  const off = onAddons(() => { if (!body.isConnected && loaded) return off(); if (loaded) render(); });
  async function load() {
    try { await Promise.all([refreshWhisperModels(), refreshDesktopSettings().catch(() => null), loadVoice(), compact ? null : loadAddons().catch(() => null)]); } catch (err) { fail(err); }
    loaded = true; render(); poll();
  }
  render();
  return { el: body, load };
}

/* ══════════════ Armazenamento ══════════════ */

const catName = c => c?.label || c?.key || '';
const STORAGE_COLOR = {
  projectMedia: '#3f7fd6', projectData: '#6a9db8', assets: '#4fa29e', proxies: '#5fa4ff',
  thumbnails: '#8a63d2', analysisCache: '#a78bfa', tempRenders: '#e29a48', exports: '#3fa57a',
  backups: '#c7a93a', modelsAndDeps: '#cf8273', optionalComponents: '#eeb879', runtime: '#b96b8d',
  logs: '#a89b82', appData: '#8691a0'
};

function storageView() {
  let loaded = false, working = null, preview = null, scope = '';
  const picked = new Set(['tempRenders', 'analysisCache', 'thumbnails']);
  const body = h('div', { class: 'pg-body' });

  const render = () => {
    const storage = state.desktop.storage;
    if (!loaded || !storage) return put(body, skeleton(4));
    const cats = storage.categories || {}, usage = storage.usage || {}, rows = storage.projectsBreakdown || [], paths = storage.paths || {};
    const ordered = Object.values(cats);
    const total = ordered.reduce((sum, c) => sum + (Number(c.bytes) || 0), 0);
    const cleanable = ordered.filter(c => !c.protected && c.cleanable);
    const selected = cleanable.filter(c => picked.has(c.key)).map(c => c.key);
    const sensitive = selected.filter(k => k === 'exports' || k === 'backups');
    const payload = () => ({ categories: selected, projectIds: scope ? [scope] : undefined, confirmExports: selected.includes('exports'), confirmBackups: selected.includes('backups') });
    const selBytes = cleanable.filter(c => picked.has(c.key)).reduce((sum, c) => sum + (Number(c.bytes) || 0), 0);

    const simulate = async () => {
      working = 'preview'; render();
      try { preview = await api('/system/storage/cleanup-preview', { method: 'POST', json: payload() }); } catch (err) { fail(err); }
      working = null; render();
    };
    const clean = () => openConfirmModal({
      title: 'Liberar espaço?',
      message: preview ? `${preview.totalFilesToDelete || 0} arquivo${preview.totalFilesToDelete === 1 ? '' : 's'} · ${fmtBytes(preview.totalBytesToFree || 0)}` : `Até ${fmtBytes(selBytes)} em ${selected.length} categoria${selected.length > 1 ? 's' : ''}.`,
      detail: sensitive.length ? `Inclui ${sensitive.map(k => catName(cats[k])).join(' e ')}: esses arquivos não voltam.` : 'Apenas os arquivos indicados em Calcular serão candidatos à limpeza.',
      danger: Boolean(sensitive.length), confirmLabel: 'Liberar',
      onConfirm: async () => {
        const res = await api('/system/storage/cleanup', { method: 'POST', json: payload() });
        preview = null;
        toast(`${fmtBytes(res.bytesFreed || 0)} liberados`);
        await refreshDesktopStorage().catch(() => {});
        render();
      }
    });

    put(body, 
      h('div', { class: 'stat-card col' },
        h('div', { class: 'row' }, h('b', { class: 'stat-big' }, fmtBytes(total)), h('span', { class: 'sp' }),
          usage.diskFreeBytes != null ? h('span', { class: 'muted' }, `${fmtBytes(usage.diskFreeBytes)} livres na unidade da pasta de trabalho`) : null,
          paths.storageRoot ? h('button', { type: 'button', class: 'ib', title: 'Abrir a pasta de trabalho', 'aria-label': 'Abrir a pasta de trabalho', onclick: () => desktopOpenPath({ kind: 'workspace', targetPath: paths.storageRoot, reveal: false }).catch(fail) }, dIcon('folder', 14)) : null),
        h('div', { class: 'use-bar', role: 'img', 'aria-label': 'Distribuição do espaço usado pelo Phanes' },
          ordered.filter(c => c.bytes > 0).map(c => h('i', {
            'data-bytes': c.bytes, style: { width: `${c.bytes / total * 100}%`, background: STORAGE_COLOR[c.key] || '#666' },
            title: `${catName(c)}: ${fmtBytes(c.bytes)}`
          }))),
        h('div', { class: 'use-legend' }, ordered.filter(c => c.bytes > 0).map(c =>
          h('span', {}, h('i', { style: { background: STORAGE_COLOR[c.key] || '#666' } }), catName(c), h('b', { class: 'mono' }, fmtBytes(c.bytes))))),
        usage.unreadable ? h('p', { class: 'muted' }, 'Total parcial. Algumas pastas ou arquivos não puderam ser lidos.') : null),

      section('Liberar espaço', hint('Caches e arquivos temporários são recriados quando preciso. Projetos sendo exportados agora ficam de fora.', 'Liberar espaço'),
        h('div', { class: 'row-list' }, cleanable.map(c => {
          const on = picked.has(c.key);
          return h('label', { class: `row-item pick${on ? ' on' : ''}`, title: c.description || null },
            h('input', { type: 'checkbox', checked: on, disabled: Boolean(working), onchange: e => { if (e.target.checked) picked.add(c.key); else picked.delete(c.key); preview = null; render(); } }),
            h('i', { class: 'use-dot', style: { background: STORAGE_COLOR[c.key] || '#666' } }),
            h('div', { class: 'grow' }, h('b', {}, catName(c), c.requiresConfirmFlag ? chipEl('Sem volta', 'warn') : null)),
            h('span', { class: 'mono muted' }, fmtBytes(c.bytes || 0)));
        })),
        h('div', { class: 'row wrap' },
          rows.length > 1 ? h('select', { class: 'field auto', 'aria-label': 'Onde limpar', disabled: Boolean(working), onchange: e => { scope = e.target.value; preview = null; render(); } },
            h('option', { value: '', selected: !scope }, 'Todos os projetos'), rows.map(p => h('option', { value: p.id, selected: scope === p.id }, p.title && p.title !== p.id ? p.title : 'Sem título'))) : null,
          h('span', { class: 'sp' }),
          preview ? h('span', { class: 'muted' }, `${preview.totalFilesToDelete || 0} arquivo${preview.totalFilesToDelete === 1 ? '' : 's'} · ${fmtBytes(preview.totalBytesToFree || 0)}`) : null,
          btn(working === 'preview' ? 'Calculando…' : 'Calcular', simulate, { disabled: !selected.length || Boolean(working) }),
          btn('Liberar', clean, { cls: 'primary', disabled: !selected.length || Boolean(working) })),
        preview && (preview.skippedActiveProjects || []).length ? h('div', { class: 'pn-banner warn inline' }, `Em uso agora, ficaram de fora: ${preview.skippedActiveProjects.join(', ')}`) : null),
      rows.length ? section('Por projeto', null,
        h('div', { class: 'row-list' }, rows.map(p => h('button', { type: 'button', class: `row-item click${scope === p.id ? ' on' : ''}`, title: 'Limpar só este projeto', onclick: () => { scope = scope === p.id ? '' : p.id; preview = null; render(); } },
          h('div', { class: 'grow' }, h('b', {}, p.title && p.title !== p.id ? p.title : 'Sem título', p.missingMediaCount > 0 ? chipEl(`${p.missingMediaCount} ausente${p.missingMediaCount > 1 ? 's' : ''}`, 'warn') : null),
            h('span', {}, [['Mídias', p.mediaBytes], ['Prévia', (p.proxiesBytes || 0) + (p.thumbnailsBytes || 0)], ['Cache', (p.analysisBytes || 0) + (p.tempBytes || 0)], ['Exportações', p.exportsBytes], ['Backups', p.backupsBytes], ['Dados', p.dataBytes]].filter(([, b]) => b > 0).map(([l, b]) => `${l} ${fmtBytes(b)}`).join(' · ') || 'Vazio')),
          h('span', { class: 'mono' }, fmtBytes(p.totalBytes || 0)))))) : null);
  };
  async function load() { try { await refreshDesktopStorage(); } catch (err) { fail(err); } loaded = true; render(); }
  render();
  return { el: body, load };
}

/* ══════════════ Sistema ══════════════ */

const DEP_OK = new Set(['available_compatible', 'ready', 'ok']);
const DEP_LABEL = { available_incompatible: 'Incompatível', incompatible: 'Incompatível', not_installed: 'Ausente', requires_download: 'Ausente', missing: 'Ausente', downloading: 'Baixando', installed_pending_verification: 'Pendente', pending: 'Pendente', optional_disabled: 'Desligado', failed: 'Falhou', error: 'Falhou' };
const DEP_NAME = {
  node_runtime: 'Motor do programa', canvas_compositor: 'Compositor de imagem', ffmpeg: 'FFmpeg · vídeo e áudio', ffprobe: 'FFprobe · leitura de mídia',
  python_runtime: 'Python · IA local', faster_whisper: 'Transcrição · Faster-Whisper', whisper_models: 'Modelos de transcrição',
  qwen3_tts: 'Vozes IA · Qwen3-TTS', chatterbox_tts: 'Vozes IA · Chatterbox pt-BR', mcp_server: 'Servidor do agente · MCP',
  storage_engine: 'Armazenamento', webview2: 'Janela do app · WebView2', obs_studio: 'OBS Studio', blender: 'Blender'
};
const depName = d => DEP_NAME[d.id] || String(d.name || d.id).replace(/\s*\(opcional\)/i, '');
/** Componentes obrigatórios com problema (os opcionais ausentes não contam como alerta). */
export const systemAttention = manifest => (manifest || []).filter(d => !DEP_OK.has(d.status) && !d.optional).length;

function systemView({ onOnboarding } = {}) {
  let loaded = false, working = null, diag = null, draft = null, saved = null;
  const body = h('div', { class: 'pg-body' });
  const PATHS = [['projectsDir', 'Projetos', 'folder'], ['assetsDir', 'Biblioteca', 'folder'], ['cacheDir', 'Cache', 'folder'], ['exportsDir', 'Exportações', 'folder']];
  const TOOLS = [['obsPath', 'OBS Studio', 'file'], ['blenderPath', 'Blender', 'file']];
  const dirty = () => draft && saved && [...PATHS, ...TOOLS].some(([k]) => (draft[k] || '') !== (saved[k] || ''));

  const run = async (key, fn, okMsg) => {
    working = key; render();
    try { const res = await fn(); if (res?.manifest) state.desktop.dependencies = res.manifest; if (res?.summary) state.desktop.dependencySummary = res.summary; if (okMsg) toast(typeof okMsg === 'function' ? okMsg(res) : okMsg); working = null; render(); return res; }
    catch (err) { fail(err); working = null; render(); return null; }
  };
  const pick = async (key, label, mode) => {
    try {
      const chosen = await desktopPickPath({ mode, title: label, initialDir: draft[key] || state.desktop.storage?.paths?.storageRoot || undefined, filters: mode === 'file' ? [['Programas', ['exe', 'bat', 'cmd']]] : undefined });
      if (!chosen) return;
      if (mode === 'folder') {
        const check = await api('/desktop/validate-dir', { json: { path: chosen, createIfMissing: true } });
        if (check?.writable === false) return toast('Sem permissão para gravar nessa pasta.', true);
        draft[key] = check?.path || chosen;
      } else draft[key] = chosen;
      render();
    } catch (err) { toast(cleanUiErrorMessage(err, 'Não foi possível usar esse caminho.'), true); }
  };
  const pathRow = ([key, label, mode], placeholder) => h('div', { class: 'path-row' }, h('span', {}, label),
    h('input', { type: 'text', class: 'field mono', value: draft[key] || '', placeholder: placeholder || '', 'aria-label': label, spellcheck: false, oninput: e => { draft[key] = e.target.value; saveBar.hidden = !dirty(); } }),
    h('button', { type: 'button', class: 'ib', title: 'Escolher…', 'aria-label': `Escolher ${label}`, onclick: () => pick(key, label, mode) }, dIcon('folder', 14)));
  const saveBar = h('div', { class: 'save-bar', hidden: true });

  const render = () => {
    if (!loaded) return put(body, skeleton(5));
    const manifest = state.desktop.dependencies || [];
    const ready = manifest.filter(d => DEP_OK.has(d.status)).length;
    const required = manifest.filter(d => !d.optional);
    const requiredReady = required.filter(d => DEP_OK.has(d.status)).length;
    const optionalMissing = manifest.filter(d => d.optional && !DEP_OK.has(d.status)).length;
    const attention = systemAttention(manifest);
    const statusSub = !attention && optionalMissing > 0
      ? `${requiredReady} essenciais prontos · ${optionalMissing} ${optionalMissing === 1 ? 'opcional' : 'opcionais'} não instalado${optionalMissing === 1 ? '' : 's'}`
      : `${ready} de ${manifest.length} componentes prontos`;
    const paths = state.desktop.storage?.paths || {};
    const diagLines = [];
    if (diag) {
      const d = diag.diagnostics || diag;
      for (const r of d.recommendations || []) diagLines.push(r.message || r.componentId || '');
      if (!diagLines.length) for (const x of d.issues || []) diagLines.push(typeof x === 'string' ? x : x.message || x.id || '');
      if (!diagLines.length) diagLines.push(diag.ok === false ? (diag.error || 'O diagnóstico terminou com avisos.') : 'Nenhum problema encontrado.');
    }
    put(saveBar, h('span', { class: 'grow' }, 'Pastas alteradas'), btn('Descartar', () => { draft = { ...saved }; render(); }, { cls: 'sm' }),
      btn(working === 'save' ? 'Salvando…' : 'Salvar', async () => {
        working = 'save'; render();
        try { await saveDesktopSettings(Object.fromEntries([...PATHS, ...TOOLS].map(([k]) => [k, draft[k] || '']))); saved = { ...draft }; await refreshDesktopStorage().catch(() => {}); toast('Pastas salvas'); } catch (err) { fail(err); }
        working = null; render();
      }, { cls: 'primary sm', disabled: working === 'save' }));
    saveBar.hidden = !dirty();

    put(body, 
      h('div', { class: 'stat-card' },
        h('span', { class: `stat-dot${attention ? ' warn' : ' ok'}` }),
        h('div', { class: 'grow' }, h('b', {}, attention ? `${attention} componente${attention > 1 ? 's' : ''} precisa${attention > 1 ? 'm' : ''} de atenção` : 'Tudo funcionando'),
          h('span', {}, statusSub)),
        btn(working === 'verify' ? 'Verificando…' : 'Verificar', () => run('verify', () => api('/system/dependencies/verify', { json: {} }), 'Verificação concluída'), { disabled: Boolean(working), dic: 'refresh' }),
        btn(working === 'diag' ? 'Analisando…' : 'Diagnóstico', async () => { const res = await run('diag', () => api('/system/dependencies/diagnose', { json: {} }).catch(err => ({ ok: false, error: cleanUiErrorMessage(err) }))); if (res) { diag = res; render(); } }, { disabled: Boolean(working) })),
      diag ? h('div', { class: `pn-banner${diag.ok === false ? ' warn' : ''}` }, h('div', { class: 'grow' }, diagLines.map(line => h('div', {}, line))),
        h('button', { type: 'button', class: 'ib', title: 'Fechar', 'aria-label': 'Fechar diagnóstico', html: icon('x', 13), onclick: () => { diag = null; render(); } })) : null,
      section('Componentes', null, h('div', { class: 'row-list dense' }, manifest.map(d => {
        const ok = DEP_OK.has(d.status), off = !ok && d.optional;
        return h('div', { class: 'row-item', title: d.details || null },
          h('span', { class: `stat-dot${ok ? ' ok' : off ? '' : d.status === 'failed' || d.status === 'error' ? ' err' : ' warn'}` }),
          h('div', { class: 'grow' }, h('b', {}, depName(d), d.optional ? chipEl('Opcional') : null, !ok ? chipEl(DEP_LABEL[d.status] || 'Atenção', off ? '' : 'warn') : null),
            !ok && !off && d.details ? h('span', {}, d.details) : null),
          d.detectedVersion ? h('span', { class: 'mono muted ver' }, String(d.detectedVersion)) : null,
          !ok && !off ? btn(working === `fix:${d.id}` ? 'Reparando…' : 'Reparar', () => run(`fix:${d.id}`, () => api('/system/dependencies/repair', { json: { componentId: d.id } }), res => res?.message || 'Reparo concluído'), { cls: 'sm', disabled: Boolean(working) }) : null,
          h('button', { type: 'button', class: 'ib', title: 'Mais ações', 'aria-label': `Mais ações de ${depName(d)}`, html: icon('more', 14), onclick: e => {
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(r.left, r.bottom + 4, [
              { label: 'Verificar de novo', icon: 'refresh', action: () => run(`check:${d.id}`, () => api('/system/dependencies/verify', { json: { componentId: d.id } })) },
              d.resolvedPath ? { label: 'Mostrar no Explorador', icon: 'expand', action: () => desktopOpenPath({ targetPath: d.resolvedPath, reveal: true }).catch(fail) } : null
            ]);
          } }));
      }))),
      section('Pastas', paths.storageRoot ? btn('Abrir', () => desktopOpenPath({ targetPath: paths.storageRoot, reveal: false }).catch(fail), { cls: 'ghost sm', dic: 'folder' }) : null,
        h('div', { class: 'path-list' }, PATHS.map(row => pathRow(row, paths[row[0]]))),
        h('details', { class: 'pg-more' }, h('summary', {}, 'Programas externos'), h('div', { class: 'path-list' }, TOOLS.map(row => pathRow(row, 'Detectado automaticamente')))),
        saveBar),
      section('Manutenção', null, h('div', { class: 'row wrap' },
        btn('Pasta de registros', () => desktopOpenPath({ kind: 'logs', reveal: false }).catch(fail), { dic: 'folder' }),
        onOnboarding ? btn('Primeiros passos', onOnboarding, { ic: 'help' }) : null,
        isTauriDesktop() ? btn('Reiniciar o motor local', () => openConfirmModal({ title: 'Reiniciar o motor local?', message: 'Exportações em andamento são interrompidas.', confirmLabel: 'Reiniciar', onConfirm: async () => { await desktopRestartBackend(); } }), { dic: 'refresh' }) : null)));
  };
  async function load() {
    try {
      const [, storage, settings] = await Promise.all([refreshDesktopDependencies(), refreshDesktopStorage().catch(() => null), refreshDesktopSettings().catch(() => null)]);
      if (!draft || !dirty()) {
        const p = storage?.paths || {};
        saved = { projectsDir: settings?.projectsDir ?? p.projectsDir ?? '', assetsDir: settings?.assetsDir ?? p.assetsDir ?? '', cacheDir: settings?.cacheDir ?? p.cacheDir ?? '', exportsDir: settings?.exportsDir ?? p.exportsDir ?? '', obsPath: settings?.obsPath ?? '', blenderPath: settings?.blenderPath ?? '' };
        draft = { ...saved };
      }
    } catch (err) { fail(err); if (!draft) { saved = {}; draft = {}; } }
    loaded = true; render();
  }
  render();
  return { el: body, load };
}

/* ══════════════ Primeiros passos ══════════════ */

let overlay = null;
const closeOverlay = () => { const o = overlay; overlay = null; o?.close(); };

/** A tela de projetos registra aqui como importar: as boas-vindas usam o mesmo caminho do "Solte arquivos". */
let importer = null;

/**
 * Boas-vindas (antes um assistente de 4 passos, com a configuração MCP crua no último). Uma tela só: a ação
 * principal é trazer a gravação (vira projeto e abre no editor, com a fala sendo transcrita sozinha); abaixo, o
 * que falta neste computador, com o download da transcrição ali mesmo; a IA é uma linha que leva ao Agente.
 */
export function openOnboardingWizard() {
  closeOverlay();
  let closed = false, finishing = false, timer = null;
  const done = () => { if (!finishing) { finishing = true; saveDesktopSettings({ onboardingCompleted: true }).catch(() => {}); } };
  const close = () => { done(); modal.close(); };
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, accept: `${MEDIA_ACCEPT},.zip`, onchange: e => { const files = [...e.target.files]; e.target.value = ''; useFiles(files); } });
  const useFiles = files => {
    if (!files.length) return;
    close();
    if (importer?.alive()) return importer.files(files);
    location.hash = '#/';
    toast('Solte a gravação na tela de projetos para começar.');
  };
  const drop = h('button', { type: 'button', class: 'ob-drop', onclick: () => fileIn.click(),
    ondragover: e => { e.preventDefault(); e.stopPropagation(); drop.classList.add('over'); },
    ondragleave: () => drop.classList.remove('over'),
    ondrop: e => { e.preventDefault(); e.stopPropagation(); drop.classList.remove('over'); useFiles([...(e.dataTransfer?.files || [])]); } },
    h('span', { class: 'ob-drop-mark' }, iconEl('upload', 22)),
    h('b', {}, 'Traga sua gravação'),
    h('span', {}, 'Solte um vídeo aqui ou clique para escolher. A fala é transcrita sozinha.'));
  const blank = btn('Começar em branco', async () => {
    try {
      const p = (await api('/editor/projects', { json: { title: 'Sem título', templateId: 'blank-16x9', format: '16:9', resolution: '1080p', fps: 30 } })).project;
      close();
      location.hash = `#/project/${p.id}`;
    } catch (err) { fail(err); }
  }, { cls: 'ghost' });

  const ready = h('div', { class: 'row-list dense ob-ready' });
  const drawReady = () => {
    const deps = (state.desktop.dependencies || []).filter(d => !d.optional);
    const bad = deps.filter(d => !DEP_OK.has(d.status));
    const models = state.desktop.whisper?.models || [];
    const def = models.find(m => m.isDefault) || models.find(m => m.recommended) || null;
    const installed = models.find(m => m.installed);
    const dl = models.find(m => m.status === 'downloading');
    const pct = dl?.downloadProgress?.totalBytes ? Math.round(100 * (dl.downloadProgress.bytesDownloaded || 0) / dl.downloadProgress.totalBytes) : null;
    put(ready,
      h('div', { class: 'row-item' }, h('span', { class: `stat-dot${!deps.length ? ' busy' : bad.length ? ' warn' : ' ok'}` }),
        h('div', { class: 'grow' }, h('b', {}, 'Este computador'),
          h('span', {}, !deps.length ? 'Verificando…' : bad.length ? `${bad.length} item${bad.length > 1 ? 's' : ''} para resolver; o resto já funciona` : 'Pronto para editar e exportar')),
        bad.length ? btn('Ver', () => { close(); openDesktopSettings('system'); }, { cls: 'sm' }) : null),
      h('div', { class: 'row-item' }, h('span', { class: `stat-dot${installed ? ' ok' : dl ? ' busy' : ' warn'}` }),
        h('div', { class: 'grow' }, h('b', {}, 'Transcrição'),
          h('span', {}, installed ? `${installed.name.replace(/ \(.*\)$/, '')} instalado · legendas e corte pelo texto prontos`
            : dl ? `Baixando ${dl.name.replace(/ \(.*\)$/, '')}${pct != null ? ` · ${pct}%` : '…'}`
            : `Para legendas e corte pelo texto${def?.sizeLabel ? ` · ${def.sizeLabel}` : ''}`),
          dl ? h('div', { class: `progress${pct == null ? ' is-wait' : ''}` }, h('i', { style: { width: `${pct || 100}%` } })) : null),
        !installed && !dl && def ? btn('Baixar', async () => {
          try { await api(`/whisper/models/${encodeURIComponent(def.id)}/download`, { method: 'POST', json: {} }); await refreshWhisperModels(); } catch (err) { fail(err); }
          drawReady(); poll();
        }, { cls: 'sm primary', ic: 'download' }) : null));
  };
  const poll = () => {
    clearTimeout(timer);
    if (closed || !(state.desktop.whisper?.models || []).some(m => m.status === 'downloading')) return;
    timer = setTimeout(async () => { try { await refreshWhisperModels(); } catch {} if (!closed) { drawReady(); poll(); } }, 1000);
  };

  const banner = h('div', { class: 'ob-banner' }, h('span', { class: 'ob-banner-mark', html: icon('phanes', 24) }),
    h('div', {}, h('span', { lang: 'grc' }, 'ΦΑΝΗΣ · Protogonos'), h('b', {}, 'Bem-vindo ao Phanes'), h('i', {}, 'O que traz à luz.')));
  const ai = h('div', { class: 'ob-ai' }, iconEl('agent', 14),
    h('span', { class: 'grow' }, 'Usa Claude, Codex ou outro cliente MCP? Ele edita aqui com as mesmas ferramentas.'),
    btn('Conectar depois', () => { close(); location.hash = '#/agent'; }, { cls: 'sm ghost' }));
  const footer = h('div', { class: 'row', style: { width: '100%' } }, h('span', { class: 'sp' }), btn('Fechar', close, { cls: 'ghost' }));
  const modal = openModal({ title: 'Primeiros passos', width: 'min(560px, 94vw)', body: h('div', { class: 'stack ob-welcome' }, banner, drop, h('div', { class: 'row', style: { justifyContent: 'center' } }, blank), ready, ai, fileIn), footer,
    onClose: () => { closed = true; clearTimeout(timer); if (overlay === modal) overlay = null; done(); } });
  modal.modal.classList.add('ob-modal');
  overlay = modal;
  drawReady();
  Promise.allSettled([refreshDesktopDependencies(), refreshWhisperModels()]).then(() => { if (!closed) { drawReady(); poll(); } });
}

/* ══════════════ Configurações em modal (chamadas de dentro do editor) ══════════════ */

const SETTINGS_TABS = [['system', 'Sistema', systemView], ['storage', 'Armazenamento', storageView], ['whisper', 'Motores', modelsView], ['mcp', 'Agente', agentView]];

export function openDesktopSettings(initialTab = 'system') {
  closeOverlay();
  let tab = SETTINGS_TABS.some(t => t[0] === initialTab) ? initialTab : 'system';
  const views = {};
  const tabs = h('div', { class: 'pn-tabs', role: 'tablist' }), content = h('div', { class: 'set-body' });
  const modal = openModal({ title: 'Configurações', width: 'min(820px, 95vw)', body: h('div', { class: 'stack' }, tabs, content), onClose: () => { if (overlay === modal) overlay = null; } });
  modal.modal.classList.add('set-modal');
  overlay = modal;
  const show = id => {
    tab = id;
    put(tabs, ...SETTINGS_TABS.map(([key, label]) => h('button', { type: 'button', class: `pn-tab${key === id ? ' on' : ''}`, role: 'tab', 'aria-selected': String(key === id), onclick: () => show(key) }, label)));
    if (!views[id]) { views[id] = SETTINGS_TABS.find(t => t[0] === id)[2]({ onOnboarding: () => openOnboardingWizard() }); views[id].el.classList.add('in-modal'); }
    put(content, views[id].el);
    views[id].load?.();
  };
  show(tab);
  return modal;
}

registerDesktopUi({ openSettings: openDesktopSettings, openOnboarding: openOnboardingWizard });

/* ══════════════ Moldura: navegação lateral + página ══════════════ */

const PAGES = [
  { id: 'projects', label: 'Projetos', svg: () => icon('film', 17) },
  { id: 'board', label: 'Quadro', svg: () => icon('board', 17) },
  { id: 'scripts', label: 'Textos', svg: () => icon('doc', 17) },
  { id: 'publish', label: 'Publicação', svg: () => icon('send', 17) },
  { id: 'brand', label: 'Marca', svg: () => icon('palette', 17) },
  { id: 'agent', label: 'Agente', svg: () => icon('agent', 17), hint: 'Um agente de IA (Claude, Codex ou outro cliente MCP) edita seus projetos pelas mesmas ferramentas do editor. Conecte uma vez; ele passa a enxergar projetos, mídias e timeline.' },
  { id: 'settings', label: 'Configurações', svg: () => icon('gear', 17), hint: 'Ajustes deste computador: componentes do programa, motores de IA locais (transcrição e vozes), espaço em disco e conta. Nada disso sai do seu computador.' }
];
// Sistema, motores, armazenamento e conta eram itens do menu; viraram abas de Configurações. Os endereços antigos
// (#/system, #/models, #/storage, #/account) continuam valendo e abrem a aba certa; #/about abre Sobre.
const SETTINGS_PAGE_TABS = [
  { id: 'system', label: 'Sistema', view: () => systemView({ onOnboarding: () => openOnboardingWizard() }) },
  { id: 'models', label: 'Motores de IA', view: () => modelsView() },
  { id: 'storage', label: 'Armazenamento', view: () => storageView() },
  { id: 'account', label: 'Conta', view: () => accountPage() },
  { id: 'about', label: 'Sobre', view: () => aboutView() }
];
export const HOME_PAGES = [...PAGES.map(p => p.id), ...SETTINGS_PAGE_TABS.map(t => t.id)];

function settingsPage({ go }) {
  const views = {};
  let tab = SETTINGS_PAGE_TABS[0].id;
  const tabs = h('div', { class: 'pn-tabs set-tabs', role: 'tablist', 'aria-label': 'Configurações' });
  const content = h('div', { class: 'set-body', role: 'tabpanel' });
  const show = id => {
    tab = SETTINGS_PAGE_TABS.some(t => t.id === id) ? id : tab;
    put(tabs, ...SETTINGS_PAGE_TABS.map(t => h('button', { type: 'button', class: `pn-tab${t.id === tab ? ' on' : ''}`, role: 'tab',
      'aria-selected': String(t.id === tab), onclick: () => go('settings', t.id) }, t.label)));
    if (!views[tab]) views[tab] = SETTINGS_PAGE_TABS.find(t => t.id === tab).view();
    put(content, views[tab].el);
    views[tab].load?.();
  };
  return { el: h('div', { class: 'stack set-page' }, tabs, content), load: arg => show(arg || tab) };
}
const pageOf = id => PAGES.find(p => p.id === id);

function framed(page, view) {
  const el = h('div', { class: 'pg' }, h('header', { class: 'pg-head' }, h('h1', {}, page.label), page.hint ? hint(page.hint, page.label) : null), view.el);
  return { el, load: view.load };
}

let shell = null;
let firstRunChecked = false;

async function firstRun() {
  if (firstRunChecked) return;
  firstRunChecked = true;
  const params = new URLSearchParams(location.search || '');
  if (params.get('onboarding') === '1') return openOnboardingWizard();
  try {
    const settings = await refreshDesktopSettings();
    if (settings && !settings.onboardingCompleted && !overlay && !document.querySelector('.shade')) openOnboardingWizard();
  } catch { /* backend sem rota de configurações */ }
}

function buildShell(openEditor) {
  const pages = {}, links = {};
  const main = h('main', { class: 'shell-main' });
  // a troca de página passa pelo endereço (voltar/avançar funcionam); se o endereço já é o da página, só atualiza
  const go = (id, arg) => { const target = id === 'projects' ? '' : `#/${id}${arg ? `/${arg}` : ''}`; if (location.hash === target) show(id, arg); else location.hash = target; };
  const nav = h('nav', { class: 'shell-nav', 'aria-label': 'Seções' }, PAGES.map(p => (links[p.id] = h('button', { type: 'button', class: 'shell-link', title: p.label, onclick: () => go(p.id) },
    h('span', { class: 'shell-ic', html: p.svg() }), h('span', { class: 'shell-lbl' }, p.label), h('i', { class: 'shell-dot', hidden: true })))));
  // Rodapé da navegação: estado do programa em linhas curtas, tema e versão (o estado vem de signals()).
  const stat = (label) => { const v = h('b', {}, '—'); return { el: h('div', { class: 'shell-stat' }, h('span', {}, label), v), v }; };
  const stAgent = stat('Agente'), stSystem = stat('Sistema');
  const themeBtn = h('button', { type: 'button', class: 'shell-theme' });
  const paintTheme = () => { const t = themeOf(currentTheme()); put(themeBtn, h('span', { class: 'shell-theme-ic', html: icon('phanes', 12) }), h('span', {}, t.label)); themeBtn.title = `Tema: ${t.label}. ${t.hint}. Clique para trocar.`; };
  themeBtn.onclick = () => { cycleTheme(); paintTheme(); };
  paintTheme();
  const version = h('span', { class: 'shell-ver', title: 'Edição Protogonos, “o primogênito”: outro nome de Phanes nos hinos órficos' }, 'v—');
  api('/health').then(r => { if (r?.version) version.textContent = `v${r.version}`; }).catch(() => {});
  let railCollapsed = lsGet('ph.shell.collapsed', '0') === '1';
  const collapseBtn = h('button', { type: 'button', class: 'shell-collapse', html: icon('sidebar', 14), onclick: () => {
    railCollapsed = !railCollapsed;
    lsSet('ph.shell.collapsed', railCollapsed ? '1' : '0');
    applyRail();
  } });
  const el = h('div', { class: 'shell' },
    h('div', { class: 'shell-backdrop', 'aria-hidden': 'true' }),
    h('aside', { class: 'shell-rail' },
      h('div', { class: 'shell-brand', title: 'Phanes, “o que traz à luz”: na cosmogonia órfica, o primogênito nascido do ovo cósmico.' },
        h('span', { class: 'shell-mark', html: icon('phanes', 17) }),
        h('span', { class: 'shell-word' }, h('b', {}, 'Phanes'), h('span', { lang: 'grc' }, 'ΦΑΝΗΣ')),
        collapseBtn),
      nav,
      h('span', { class: 'sp' }),
      h('div', { class: 'shell-status' }, stAgent.el, stSystem.el),
      h('button', { type: 'button', class: 'shell-link', title: 'Primeiros passos', onclick: () => openOnboardingWizard() }, h('span', { class: 'shell-ic', html: icon('help', 17) }), h('span', { class: 'shell-lbl' }, 'Primeiros passos')),
      h('div', { class: 'shell-foot' }, themeBtn, h('span', { class: 'sp' }), version)),
    main);
  const applyRail = () => {
    el.classList.toggle('is-collapsed', railCollapsed);
    const lbl = railCollapsed ? 'Expandir barra lateral' : 'Recolher barra lateral';
    collapseBtn.title = lbl;
    collapseBtn.setAttribute('aria-label', lbl);
    collapseBtn.setAttribute('aria-expanded', String(!railCollapsed));
  };
  applyRail();

  let current = null;
  // Publicação: o ponto acende quando há proposta de um agente esperando aprovação ou conta para reconectar
  const publishDot = n => { links.publish.lastChild.hidden = !n; links.publish.lastChild.className = 'shell-dot warn'; };
  const builders = {
    projects: () => projectsPage({ openEditor }),
    board: () => boardPage({ go }),
    scripts: () => scriptsPage({ go, openEditor }),
    publish: () => publishingPage({ go, onAttention: publishDot }),
    brand: () => brandPage({ openEditor }),
    agent: () => framed(pageOf('agent'), agentView()),
    settings: () => framed(pageOf('settings'), settingsPage({ go }))
  };
  function show(id, arg) {
    if (SETTINGS_PAGE_TABS.some(t => t.id === id)) { arg = id; id = 'settings'; }
    if (!builders[id]) id = 'projects';
    const changed = current !== id;
    current = id;
    el.dataset.page = id; // a moldura ajusta a prancha ao fundo por página (no Quadro ela recua)
    for (const p of PAGES) { links[p.id].classList.toggle('on', p.id === id); links[p.id].setAttribute('aria-current', p.id === id ? 'page' : 'false'); }
    if (!pages[id]) pages[id] = builders[id]();
    if (changed) { put(main, pages[id].el); main.scrollTop = 0; }
    pages[id].load?.(arg);
    document.title = id === 'projects' ? 'Phanes' : `${PAGES.find(p => p.id === id).label} — Phanes`;
  }
  // Sinais na navegação: um agente conectado agora; um componente obrigatório com problema.
  const signals = async () => {
    try {
      const deps = await refreshDesktopDependencies(); const n = systemAttention(deps?.manifest || state.desktop.dependencies);
      links.settings.lastChild.hidden = !n; links.settings.lastChild.className = 'shell-dot warn';
      stSystem.v.textContent = n ? `${n} pendência${n > 1 ? 's' : ''}` : 'em ordem'; stSystem.v.className = n ? 'warn' : 'ok';
    } catch { stSystem.v.textContent = '—'; stSystem.v.className = ''; }
    await agentSignal();
  };
  // o agente conecta e desconecta a qualquer momento: só esta linha é consultada de novo, a cada 15 s
  const agentSignal = async () => {
    try {
      const info = await refreshMcpInfo(); const n = (info?.activeSessions || state.desktop.mcp?.activeSessions || []).length;
      links.agent.lastChild.hidden = !n; links.agent.lastChild.className = 'shell-dot ok';
      stAgent.v.textContent = n ? (n > 1 ? `${n} conectados` : 'conectado') : 'aguardando'; stAgent.v.className = n ? 'ok' : '';
    } catch { stAgent.v.textContent = '—'; stAgent.v.className = ''; }
  };
  // Um agente pode propor uma publicação com o usuário em qualquer página (ou um vídeo agendado entra no ar): o ponto
  // acende e um aviso curto aparece. Na própria página Publicação o ponto e o aviso são dela (onAttention); o
  // acompanhamento segue para que, ao sair dela, nada já visto apareça de novo. (Com o app em segundo plano, o aviso do
  // Windows sai de publishing.js, em qualquer tela.)
  let pubSeen = null, pubTimer = null;
  const pubWatch = async () => {
    pubTimer = null;
    if (!el.isConnected) return;
    if (!document.hidden) {
      try {
        const rev = await api('/organizer/revision');
        if (!pubSeen || rev.publishing !== pubSeen.revision) {
          const data = await loadPublishing();
          if (current !== 'publish') publishDot(publishingAttention(data));
          const note = pubSeen ? agentChange(data, pubSeen.at) : null;
          if (note && current !== 'publish') toast(note);
          pubSeen = { revision: data.revision, at: data.lastChange?.at };
        }
      } catch { /* servidor reiniciando: tenta de novo */ }
    }
    if (el.isConnected) pubTimer = setTimeout(pubWatch, 4000);
  };
  signals();
  const agentTimer = setInterval(() => { if (el.isConnected && !document.hidden) agentSignal(); }, 15000);
  pubTimer = setTimeout(pubWatch, 1500);
  const onFocus = () => { if (el.isConnected && current === 'projects' && !document.querySelector('.shade')) pages.projects?.load?.(); };
  window.addEventListener('focus', onFocus);
  return { el, show, dispose: () => { window.removeEventListener('focus', onFocus); clearTimeout(pubTimer); clearInterval(agentTimer); } };
}

/** Mostra a casa do programa na página pedida (a moldura é montada uma vez e reaproveitada entre as páginas). */
export function showHome(app, openEditor, page = 'projects', arg = null) {
  if (!shell || !shell.el.isConnected) {
    shell?.dispose();
    shell = buildShell(openEditor);
    put(app, shell.el);
    firstRun();
  }
  shell.show(page, arg);
}
