// Organização pessoal: Quadro (kanban) e Roteiros. A tela usa as mesmas operações que os agentes recebem pelo MCP
// (kanban_board e script_documents, via POST /api/organizer); o que o agente muda aparece aqui em poucos segundos.
import { h, put, api, toast, cleanUiErrorMessage, copyText, isTauriDesktop, desktopPickPath, desktopOpenExternal, onBeforeClose } from './store.js';
import { icon } from './icons.js';
import { openModal, openMenu, hint, pillBar, searchBox, iconEl, ago } from './ui.js';
import { openConfirmModal } from './home.js';
import { openPublishDialog, loadPublishing, netBadge, stateChip, pubTitle, fmtWhen } from './publishing.js';

const call = (tool, action, args = {}) => api('/organizer', { json: { tool, action, ...args } });
const kanban = (action, args) => call('kanban_board', action, args);
const docs = (action, args) => call('script_documents', action, args);
const fail = err => toast(cleanUiErrorMessage(err), true);
const btn = (label, onclick, { cls = '', ic = null, title = null, disabled = false } = {}) =>
  h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, title, disabled, onclick }, ic ? iconEl(ic, 14) : null, label ? h('span', {}, label) : null);
const iconBtn = (ic, label, onclick, cls = '') => h('button', { type: 'button', class: `ib${cls ? ` ${cls}` : ''}`, title: label, 'aria-label': label, onclick, html: icon(ic, 14) });
const fold = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const isAgent = by => by && by !== 'web-ui';
export const clock = seconds => { const s = Math.max(0, Math.round(seconds || 0)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${String(s % 60).padStart(2, '0')} s` : ''}`; };
/** Cor estável para cada etiqueta, sem configuração. */
const hueOf = label => { let n = 0; for (const ch of fold(label)) n = (n * 31 + ch.charCodeAt(0)) % 360; return n; };
const labelEl = (label, onRemove) => {
  const el = h('span', { class: 'kb-label' }, label, onRemove ? h('button', { type: 'button', 'aria-label': `Remover ${label}`, onclick: onRemove, html: icon('x', 10) }) : null);
  el.style.setProperty('--hue', hueOf(label));
  return el;
};
function dueInfo(due) {
  if (!due) return null;
  const d = new Date(`${due}T00:00:00`), today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((d - today) / 86400000);
  const text = days === 0 ? 'Hoje' : days === 1 ? 'Amanhã' : days === -1 ? 'Ontem' : d.toLocaleDateString([], { day: '2-digit', month: 'short' }).replace('.', '');
  return { text, tone: days < 0 ? 'late' : days <= 1 ? 'soon' : '' };
}

/* datas do calendário: sempre no dia local, como texto AAAA-MM-DD (o mesmo formato do prazo) */
const pad2 = n => String(n).padStart(2, '0');
const keyOf = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const dateOf = key => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };
const shiftDay = (key, days) => { const d = dateOf(key); d.setDate(d.getDate() + days); return keyOf(d); };
const monthOf = d => new Date(d.getFullYear(), d.getMonth(), 1);
const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
/** Primeiro dia da semana do idioma do sistema (0 = domingo). */
const WEEK_START = (() => { try { const l = new Intl.Locale(navigator.language); const first = (l.getWeekInfo?.() || l.weekInfo)?.firstDay; return first ? first % 7 : 0; } catch { return 0; } })();

/** Avisa quando o quadro ou os roteiros mudam fora desta tela (agente pelo MCP, outra janela). Para sozinho ao sair da página. */
function watcher(el, onChange) {
  let timer = null;
  const tick = async () => {
    timer = null;
    if (!el.isConnected) return;
    if (!document.hidden) { try { onChange(await api('/organizer/revision')); } catch { /* servidor reiniciando: tenta de novo */ } }
    if (el.isConnected) timer = setTimeout(tick, 2500);
  };
  return { start() { if (!timer) timer = setTimeout(tick, 2500); } };
}

/* ══════════════ Quadro ══════════════ */

/** Coluna que combina com a etapa do vídeo, pelo nome (as colunas são da pessoa: só sugere quando o nome bate). */
const STAGE_WORDS = {
  idea: ['ideia', 'pauta', 'backlog', 'a fazer'],
  script: ['roteiro', 'texto', 'escrev'],
  recorded: ['grava', 'capta', 'filma'],
  editing: ['edic', 'edit', 'montag', 'pos'],
  exported: ['export', 'pronto', 'revis', 'finaliz'],
  scheduled: ['agend', 'publicac', 'postar']
};
const STAGE_FALLBACK = { exported: 'editing', scheduled: 'exported', script: 'idea' };
export function stageColumn(columns, stageId) {
  if (!stageId || !columns?.length) return null;
  if (stageId === 'published') return columns.find(c => c.done) || null;
  for (let id = stageId; id; id = STAGE_FALLBACK[id]) {
    const words = STAGE_WORDS[id] || [];
    const col = columns.find(c => !c.done && words.some(w => fold(c.name).includes(w)));
    if (col) return col;
  }
  return null;
}
/** Etapa do vídeo como selo (ponto colorido + nome): o mesmo no Quadro e em Projetos. */
export function stageBadge(st, { extra = '', cls = '' } = {}) {
  if (!st) return null;
  return h('span', { class: `kb-stage s-${st.id}${st.exportStale ? ' stale' : ''}${cls ? ` ${cls}` : ''}`, title: st.exportStale ? 'Exportado antes da última edição' : 'Etapa do vídeo, vista no próprio projeto' }, h('i'), `${st.label}${extra}`);
}
/** Põe um vídeo no quadro, na coluna da etapa em que ele está (ou na primeira). Devolve a coluna usada. */
export async function addProjectCard(project) {
  const board = await kanban('get');
  const col = stageColumn(board.columns, project.stage?.id) || board.columns[0];
  await kanban('add-card', { title: (project.title || 'Vídeo sem título').slice(0, 200), column: col.id, projectId: project.id });
  return col;
}
/** Ids dos vídeos que já têm cartão (ativo ou arquivado). */
export async function boardProjectIds() {
  const board = await kanban('get');
  return new Set([...board.columns.flatMap(c => c.cards.map(k => k.projectId)), ...(board.archivedProjectIds || [])].filter(Boolean));
}

export function boardPage({ go }) {
  let data = null, query = '', pick = '', addingIn = null, addingColumn = false, renaming = null, loadError = null, revision = -1, suppressClick = false;
  let view = lsGet('cs.board.view', 'board') === 'calendar' ? 'calendar' : 'board', month = monthOf(new Date()), addingDay = null, trayOpen = lsGet('cs.board.tray', window.innerWidth >= 1200 ? '1' : '0') !== '0';
  /** rascunho do cartão que está sendo criado: sobrevive quando a tela se redesenha sozinha */
  let draft = '';
  /** cartão → coluna em que está agora (para saber se já chegou numa etapa final) */
  let where = new Map();
  /** publicações (página Publicação): as que têm data aparecem no Calendário, ligadas ao cartão */
  let pubs = [], pubRevision = -1;
  /** os projetos (vídeos): o cartão ligado mostra o quadro do vídeo, a duração e a etapa; os que não têm cartão podem entrar no quadro */
  let projects = null, projectsAt = 0, projectsLoading = null;
  const pubSign =() => pubs.map(p => `${p.id}|${p.day}|${p.state}|${p.cardId}|${pubTitle(p)}`).join('\n');
  const isDone = card => where.get(card.id)?.done === true;
  const dueOf = card => { const d = dueInfo(card.due); return d && isDone(card) ? { ...d, tone: 'done' } : d; };
  const calHost = h('div', { class: 'cal', hidden: true });
  const viewBtn = (id, ic, label) => h('button', { type: 'button', class: 'seg-btn', dataset: { view: id }, onclick: () => { if (view === id) return; view = id; lsSet('cs.board.view', id); addingIn = null; addingDay = null; draft = ''; render(); } }, iconEl(ic, 13), label);
  const viewSeg = h('div', { class: 'seg kb-view', role: 'group', 'aria-label': 'Como ver o quadro' }, viewBtn('board', 'board', 'Quadro'), viewBtn('calendar', 'calendar', 'Calendário'));
  const host = h('div', { class: 'kb', role: 'list', 'aria-label': 'Colunas do quadro' });
  const filterHost = h('div', { class: 'kb-filter', hidden: true });
  const archivedBtn = btn('Arquivados', () => openArchived(), { cls: 'ghost', ic: 'archive' });
  const videosBtn = h('button', { type: 'button', class: 'btn ghost kb-videos-btn', hidden: true, title: 'Vídeos que ainda não estão no quadro', onclick: e => openVideos(e.currentTarget) });
  const introHost = h('div', { class: 'kb-intro-host' });
  const search = searchBox({ placeholder: 'Buscar cartão', 'aria-label': 'Buscar cartão', oninput: e => { query = fold(e.target.value); render(); } });
  const el = h('div', { class: 'pg pg-board' },
    h('header', { class: 'pg-head' }, h('h1', {}, 'Quadro'),
      hint('Organize seus vídeos por etapa: arraste os cartões entre as colunas (ou use Alt + setas). No Calendário, os mesmos cartões aparecem no dia do prazo; arraste para outro dia para remarcar. Um agente conectado também pode criar, mover e agendar cartões quando você pedir.', 'Quadro'),
      viewSeg,
      h('span', { class: 'sp' }),
      h('div', { class: 'pg-tools' }, search, videosBtn, archivedBtn, btn('Novo cartão', () => newCard(), { cls: 'primary', ic: 'plus' }))),
    filterHost, introHost, host, calHost);

  const columns = () => data?.columns || [];
  const findCard = id => { for (const c of columns()) { const card = c.cards.find(x => x.id === id); if (card) return card; } return null; };
  const setRevision = r => { if (Number.isFinite(r)) revision = Math.max(revision, r); };
  const run = async (fn, { reload = true } = {}) => {
    try { const r = await fn(); setRevision(r?.revision); if (reload) await load(); return r; }
    catch (err) { fail(err); await load(); return null; }
  };

  async function load() {
    try { data = await kanban('get'); revision = data.revision; loadError = null; }
    catch (err) { loadError = cleanUiErrorMessage(err); }
    await loadPubs();
    render();
    watch.start();
    loadProjects();
  }
  /** Lista de projetos: vem depois do quadro (não atrasa a tela) e no máximo a cada 15 s, ou quando pedida. */
  function loadProjects({ force = false } = {}) {
    if (projectsLoading || (!force && projects && Date.now() - projectsAt < 15000)) return projectsLoading;
    projectsLoading = api('/editor/projects').then(r => { projects = r.projects || []; projectsAt = Date.now(); })
      .catch(() => { projects = projects || []; })
      .finally(() => { projectsLoading = null; if (!drag && el.isConnected) render(); });
    return projectsLoading;
  }
  const projectOf = id => (id && projects ? projects.find(p => p.id === id) : null) || null;
  /** vídeos sem nenhum cartão (ativo ou arquivado não conta: arquivado é decisão da pessoa, então também some daqui) */
  const looseProjects = () => {
    if (!projects || !data) return [];
    const linked = new Set(columns().flatMap(c => c.cards.map(k => k.projectId)).filter(Boolean));
    for (const id of data.archivedProjectIds || []) linked.add(id);
    return projects.filter(p => !linked.has(p.id) && !p.example);
  };
  const columnForStage = stageId => stageColumn(columns(), stageId);
  /** etapa do cartão: a do vídeo ligado; um vídeo ainda vazio com texto ligado está no roteiro */
  const stageOfCard = card => {
    const st = card.projectStage || projectOf(card.projectId)?.stage || null;
    if (st?.id === 'idea' && card.scriptId) return { ...st, id: 'script', label: 'Roteiro' };
    return st;
  };
  /** Sugere a próxima coluna só para a frente: nunca puxa um cartão de volta nem tira da etapa final. */
  function suggestedColumn(card) {
    const st = stageOfCard(card), here = where.get(card.id);
    if (!st || !here || here.done) return null;
    const target = columnForStage(st.id);
    if (!target || target.id === here.id) return null;
    const cols = columns();
    return cols.indexOf(target) > cols.indexOf(here) ? target : null;
  }
  const mmss = s => { const t = Math.max(0, Math.round(s || 0)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  const stageChip = (st, project) => stageBadge(st, { extra: st?.id === 'editing' && project?.duration ? ` · ${mmss(project.duration)}` : '' });
  const openProject = id => { location.hash = `#/project/${id}`; };
  async function bringProjects(list) {
    if (!list.length) return;
    let added = 0;
    for (const p of list) {
      const col = columnForStage(p.stage?.id) || columns()[0];
      try { const r = await kanban('add-card', { title: (p.title || 'Vídeo sem título').slice(0, 200), column: col.id, projectId: p.id }); setRevision(r?.revision); added++; }
      catch (err) { fail(err); break; }
    }
    await load();
    if (added) toast(added === 1 ? `“${list[0].title}” entrou no quadro` : `${added} vídeos entraram no quadro`);
  }
  function openVideos(anchor) {
    const list = looseProjects();
    if (!list.length) return;
    const pop = h('div', { class: 'kb-videos', role: 'dialog', 'aria-label': 'Vídeos fora do quadro' });
    const close = () => { pop.remove(); document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', onKey, true); };
    const outside = e => { if (!pop.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) close(); };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); anchor.focus(); } };
    put(pop,
      h('header', {}, h('b', {}, 'Fora do quadro'), h('span', { class: 'sp' }),
        list.length > 1 ? btn(`Todos · ${list.length}`, () => { close(); bringProjects(list); }, { cls: 'sm' }) : null),
      h('div', { class: 'kb-videos-list' }, list.map(p => {
        const col = columnForStage(p.stage?.id) || columns()[0];
        return h('button', { type: 'button', class: 'kb-video', title: `Adicionar em ${col.name}`, onclick: () => { close(); bringProjects([p]); } },
          h('span', { class: 'kb-video-thumb' }, p.thumbnailUrl ? h('img', { src: p.thumbnailUrl, alt: '', loading: 'lazy', draggable: false }) : iconEl('film', 14)),
          h('span', { class: 'kb-video-text' }, h('b', {}, p.title || 'Sem título'), h('span', {}, stageChip(p.stage, p), h('em', {}, `→ ${col.name}`))),
          h('span', { class: 'kb-video-add', html: icon('plus', 14) }));
      })));
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.right = `${Math.max(12, window.innerWidth - r.right)}px`;
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
    requestAnimationFrame(() => pop.querySelector('.kb-video')?.focus());
  }
  async function loadPubs() {
    try { const p = await loadPublishing(); pubs = p.publications || []; pubRevision = p.revision; } catch { /* sem a área de publicação: o quadro segue igual */ }
  }
  const watch = watcher(el, rev => {
    if (drag) return;
    if (rev.board !== revision) {
      const change = rev.boardChange;
      load().then(() => { if (isAgent(change?.by) && change.summary) toast(change.summary); });
    } else if (Number.isFinite(rev.publishing) && rev.publishing !== pubRevision) {
      // só as publicações mudaram (um envio andando muda a cada segundo): redesenha apenas se o que o Calendário mostra mudou
      const before = pubSign();
      loadPubs().then(() => { if (view === 'calendar' && pubSign() !== before && !addingDay && !document.querySelector('.shade')) render(); });
    }
  });

  /* ── arrastar com o ponteiro: funciona igual no navegador e na janela do app ── */
  let drag = null;
  function startDrag(e, card, cardEl) {
    if (e.button !== 0 || e.target.closest('button, input, textarea, select, a')) return;
    const startX = e.clientX, startY = e.clientY, rect = cardEl.getBoundingClientRect();
    let ghost = null, slot = null, raf = 0, last = e;
    const autoScroll = () => {
      const r = host.getBoundingClientRect(), edge = 70;
      if (last.clientX > r.right - edge) host.scrollLeft += 14; else if (last.clientX < r.left + edge) host.scrollLeft -= 14;
      const list = slot?.parentElement;
      if (list) { const lr = list.getBoundingClientRect(); if (last.clientY > lr.bottom - 40) list.scrollTop += 10; else if (last.clientY < lr.top + 40) list.scrollTop -= 10; }
      place(last);
      raf = requestAnimationFrame(autoScroll);
    };
    const place = ev => {
      ghost.style.transform = `translate(${ev.clientX - (startX - rect.left)}px, ${ev.clientY - (startY - rect.top)}px) rotate(1.5deg)`;
      const col = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.kb-col') ||
        [...host.querySelectorAll('.kb-col')].find(c => { const r = c.getBoundingClientRect(); return ev.clientX >= r.left && ev.clientX <= r.right; });
      const list = col?.querySelector('.kb-list');
      if (!list) return;
      const before = [...list.querySelectorAll('.kb-card:not(.dragging)')].find(c => { const r = c.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
      if (before) { if (slot.nextElementSibling !== before || slot.parentElement !== list) list.insertBefore(slot, before); }
      else { const tail = list.querySelector('.kb-compose'); if (tail) list.insertBefore(slot, tail); else if (list.lastElementChild !== slot) list.append(slot); }
    };
    const move = ev => {
      last = ev;
      if (!drag) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        drag = { id: card.id };
        ghost = cardEl.cloneNode(true);
        ghost.classList.add('kb-ghost');
        Object.assign(ghost.style, { width: `${rect.width}px`, height: `${rect.height}px` });
        slot = h('div', { class: 'kb-slot', style: { height: `${rect.height}px` } });
        cardEl.after(slot);
        cardEl.classList.add('dragging');
        document.body.append(ghost);
        document.body.classList.add('kb-dragging');
        raf = requestAnimationFrame(autoScroll);
      }
      ev.preventDefault();
      place(ev);
    };
    const finish = async cancel => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', abort, true);
      window.removeEventListener('keydown', onKey, true);
      if (!drag) return;
      cancelAnimationFrame(raf);
      const list = slot.parentElement, columnId = list?.dataset.col;
      const position = list ? [...list.children].filter(n => n === slot || (n.classList.contains('kb-card') && !n.classList.contains('dragging'))).indexOf(slot) : -1;
      ghost.remove(); slot.remove();
      cardEl.classList.remove('dragging');
      document.body.classList.remove('kb-dragging');
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
      const from = columns().find(c => c.cards.some(x => x.id === card.id));
      const same = from && from.id === columnId && from.cards.findIndex(x => x.id === card.id) === position;
      if (cancel || !columnId || position < 0 || same) { drag = null; return render(); }
      // mostra já na posição nova; o servidor confirma em seguida
      from.cards = from.cards.filter(x => x.id !== card.id);
      const target = columns().find(c => c.id === columnId);
      target.cards.splice(position, 0, card);
      drag = null;
      render();
      await run(() => kanban('move-card', { card: card.id, column: columnId, position }));
    };
    const up = () => finish(false), abort = () => finish(true);
    const onKey = ev => { if (ev.key === 'Escape' && drag) { ev.preventDefault(); ev.stopPropagation(); finish(true); } };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', abort, true);
    window.addEventListener('keydown', onKey, true);
  }

  const moveTo = (card, columnId, position) => run(() => kanban('move-card', { card: card.id, column: columnId, ...(position === undefined ? {} : { position }) }));
  const archive = card => run(async () => { const r = await kanban('archive-card', { card: card.id }); toast('Cartão arquivado'); return r; });
  const removeCard = card => openConfirmModal({ title: `Excluir “${card.title}”?`, message: 'O cartão é apagado de vez. Para só tirar do quadro, arquive.', danger: true, confirmLabel: 'Excluir',
    onConfirm: async () => { const r = await kanban('delete-card', { card: card.id, confirm: true }); setRevision(r.revision); await load(); } });
  function cardMenu(card, x, y) {
    const here = columns().find(c => c.cards.some(k => k.id === card.id));
    const others = columns().filter(c => c.id !== here?.id);
    openMenu(x, y, [
      { label: 'Abrir', icon: 'edit', action: () => openCard(card.id) }, '-',
      ...others.map(c => ({ label: `Mover para ${c.name}`, icon: 'next', action: () => moveTo(card, c.id) })), others.length ? '-' : null,
      card.due ? { label: 'Tirar a data', icon: 'calendar', action: () => setDue(card, null) } : null,
      { label: 'Arquivar', icon: 'archive', action: () => archive(card) },
      { label: 'Excluir…', icon: 'trash', kbd: 'Del', action: () => removeCard(card) }
    ]);
  }
  function cardKey(e, card) {
    if (e.target !== e.currentTarget) return;
    const cols = columns(), ci = cols.findIndex(c => c.cards.some(k => k.id === card.id)), index = cols[ci].cards.findIndex(k => k.id === card.id);
    const refocus = () => requestAnimationFrame(() => host.querySelector(`[data-card="${card.id}"]`)?.focus());
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCard(card.id); }
    else if (e.key === 'Delete') { e.preventDefault(); removeCard(card); }
    else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); cardMenu(card, r.left + 16, r.top + 16); }
    else if (e.altKey && e.key === 'ArrowRight' && cols[ci + 1]) { e.preventDefault(); moveTo(card, cols[ci + 1].id, Math.min(index, cols[ci + 1].cards.length)).then(refocus); }
    else if (e.altKey && e.key === 'ArrowLeft' && cols[ci - 1]) { e.preventDefault(); moveTo(card, cols[ci - 1].id, Math.min(index, cols[ci - 1].cards.length)).then(refocus); }
    else if (e.altKey && e.key === 'ArrowUp' && index > 0) { e.preventDefault(); moveTo(card, cols[ci].id, index - 1).then(refocus); }
    else if (e.altKey && e.key === 'ArrowDown' && index < cols[ci].cards.length - 1) { e.preventDefault(); moveTo(card, cols[ci].id, index + 1).then(refocus); }
  }
  function cardEl(card) {
    const due = dueOf(card);
    const project = projectOf(card.projectId), st = card.projectId ? stageOfCard(card) : null;
    const next = suggestedColumn(card);
    // atalhos no cartão: abrir o vídeo e o texto sem passar pelo diálogo (não arrastam nem abrem o cartão)
    const quick = (ic, label, onclick) => h('button', { type: 'button', class: 'kb-quick-btn', title: label, 'aria-label': label, html: icon(ic, 13),
      onpointerdown: e => e.stopPropagation(), onclick: e => { e.stopPropagation(); onclick(); } });
    const quickBar = card.projectId || card.scriptId ? h('div', { class: 'kb-quick' },
      card.scriptId ? quick('doc', `Abrir o texto${card.scriptTitle ? ` “${card.scriptTitle}”` : ''}`, () => go('scripts', card.scriptId)) : null,
      card.projectId ? quick('film', `Abrir o vídeo${card.projectTitle ? ` “${card.projectTitle}”` : ''}`, () => openProject(card.projectId)) : null) : null;
    const scriptChip = card.scriptTitle
      ? h('span', { class: 'kb-chip', title: `Texto: ${card.scriptTitle}` }, iconEl('doc', 11), card.scriptKind !== 'note' && card.scriptSeconds >= 5 ? `≈ ${mmss(card.scriptSeconds)}` : null)
      : null;
    const node = h('article', { class: `kb-card${project?.thumbnailUrl ? ' has-poster' : ''}`, tabindex: 0, role: 'listitem', dataset: { card: card.id }, 'aria-label': card.title,
      onclick: () => { if (!suppressClick) openCard(card.id); }, onkeydown: e => cardKey(e, card),
      oncontextmenu: e => { e.preventDefault(); cardMenu(card, e.clientX, e.clientY); } },
      project?.thumbnailUrl ? h('div', { class: 'kb-poster' }, h('img', { src: project.thumbnailUrl, alt: '', loading: 'lazy', draggable: false }),
        project.duration ? h('span', { class: 'kb-poster-time' }, mmss(project.duration)) : null) : null,
      quickBar,
      card.labels.length ? h('div', { class: 'kb-labels' }, card.labels.map(l => labelEl(l))) : null,
      h('b', {}, card.title),
      st || due || card.checklistTotal || card.notes || card.scriptId || (card.projectId && !st) ? h('div', { class: 'kb-meta' },
        stageChip(st, project?.thumbnailUrl ? null : project),
        due ? h('span', { class: `kb-chip ${due.tone}`, title: 'Prazo' }, iconEl('calendar', 11), due.text) : null,
        card.checklistTotal ? h('span', { class: `kb-chip${card.checklistDone === card.checklistTotal ? ' done' : ''}`, title: 'Lista de tarefas' }, iconEl('checklist', 11), `${card.checklistDone}/${card.checklistTotal}`) : null,
        card.notes ? h('span', { class: 'kb-chip', title: 'Tem anotações', html: icon('text', 11) }) : null,
        scriptChip,
        card.projectTitle && !st ? h('span', { class: 'kb-chip', title: `Vídeo: ${card.projectTitle}`, html: icon('film', 11) }) : null) : null,
      next ? h('button', { type: 'button', class: 'kb-next', title: `O vídeo já está em “${st.label}”: mover o cartão para ${next.name}`,
        onpointerdown: e => e.stopPropagation(),
        onclick: e => { e.stopPropagation(); moveTo(card, next.id, 0).then(() => toast(`“${card.title}” foi para ${next.name}`)); } }, iconEl('right', 12), h('span', {}, next.name)) : null);
    node.addEventListener('pointerdown', e => startDrag(e, card, node));
    return node;
  }

  function composer(column) {
    const input = h('textarea', { class: 'field kb-input', rows: 2, value: draft, placeholder: 'Título do cartão', 'aria-label': `Novo cartão em ${column.name}`, oninput: e => { draft = e.target.value; } });
    let sending = false;
    const close = () => { addingIn = null; draft = ''; render(); };
    const submit = async () => {
      const title = input.value.replace(/\s+/g, ' ').trim();
      if (!title || sending) return;
      sending = true; draft = '';
      const r = await run(() => kanban('add-card', { title, column: column.id }));
      sending = false;
      if (r) requestAnimationFrame(() => host.querySelector(`.kb-col[data-col="${column.id}"] .kb-input`)?.focus());
    };
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    });
    input.addEventListener('blur', () => setTimeout(() => { if (addingIn === column.id && !sending && !input.value.trim() && document.activeElement !== input) close(); }, 120));
    queueMicrotask(() => input.focus());
    return h('div', { class: 'kb-compose' }, input, h('div', { class: 'row' }, btn('Adicionar', submit, { cls: 'primary sm' }), btn('Cancelar', close, { cls: 'ghost sm' })));
  }

  function columnMenu(column, index, x, y) {
    const cols = columns();
    openMenu(x, y, [
      { label: 'Renomear', icon: 'edit', action: () => { renaming = column.id; render(); } },
      { label: 'Mover para a esquerda', icon: 'back', disabled: index === 0, action: () => run(() => kanban('move-column', { column: column.id, position: index - 1 })) },
      { label: 'Mover para a direita', icon: 'next', disabled: index === cols.length - 1, action: () => run(() => kanban('move-column', { column: column.id, position: index + 1 })) },
      { label: column.done ? 'Deixar de ser etapa final' : 'Marcar como etapa final', icon: 'check', action: () => run(() => kanban('update-column', { column: column.id, done: !column.done })) }, '-',
      { label: 'Excluir coluna…', icon: 'trash', disabled: cols.length < 2, action: () => deleteColumn(column) }
    ]);
  }
  function deleteColumn(column) {
    const others = columns().filter(c => c.id !== column.id);
    if (!column.cards.length && !data.archivedCount) return run(() => kanban('delete-column', { column: column.id }));
    let target = others[0].id;
    openConfirmModal({
      title: `Excluir a coluna “${column.name}”?`,
      message: column.cards.length ? `${column.cards.length} cartão(ões) vão para outra coluna.` : 'Cartões arquivados desta coluna vão para outra.',
      detail: h('label', { class: 'pn-field' }, h('span', {}, 'Mover cartões para'), h('select', { class: 'field', onchange: e => { target = e.target.value; } }, others.map(c => h('option', { value: c.id }, c.name)))),
      danger: true, confirmLabel: 'Excluir coluna',
      onConfirm: async () => { const r = await kanban('delete-column', { column: column.id, moveCardsTo: target }); setRevision(r.revision); await load(); }
    });
  }
  function nameInput(value, placeholder, onCommit, onCancel) {
    let done = false;
    const commit = () => { if (done) return; done = true; const v = input.value.replace(/\s+/g, ' ').trim(); if (v && v !== value) onCommit(v); else onCancel(); };
    const input = h('input', { type: 'text', class: 'field kb-name', value, placeholder, maxLength: 60, 'aria-label': placeholder,
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done = true; onCancel(); } }, onblur: commit });
    queueMicrotask(() => { input.focus(); input.select(); });
    return input;
  }

  function render() {
    const calendar = view === 'calendar', stage = calendar ? calHost : host;
    host.hidden = calendar; calHost.hidden = !calendar;
    for (const b of viewSeg.children) { const on = b.dataset.view === view; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    if (loadError && !data) return put(stage, h('div', { class: 'pg-empty' }, h('span', {}, loadError), btn('Tentar de novo', load, { cls: 'sm' })));
    if (!data) return put(stage, calendar ? h('div', { class: 'cal-main ghost' }) : Array.from({ length: 4 }, () => h('div', { class: 'kb-col ghost' })));
    where = new Map(columns().flatMap(c => c.cards.map(k => [k.id, c])));
    archivedBtn.hidden = !data.archivedCount;
    put(archivedBtn, iconEl('archive', 14), h('span', {}, `Arquivados · ${data.archivedCount}`));
    // vídeos que ainda não têm cartão: um botão discreto; com o quadro vazio, um convite para trazê-los de uma vez
    const loose = looseProjects();
    videosBtn.hidden = !loose.length;
    put(videosBtn, iconEl('film', 14), h('span', {}, 'Vídeos'), h('em', { class: 'kb-badge' }, String(loose.length)));
    const empty = !columns().some(c => c.cards.length);
    introHost.hidden = calendar || !empty || !loose.length;
    put(introHost, introHost.hidden ? null : h('div', { class: 'kb-intro' },
      h('div', { class: 'kb-intro-stack' }, loose.slice(0, 3).map(p => h('span', {}, p.thumbnailUrl ? h('img', { src: p.thumbnailUrl, alt: '', draggable: false }) : iconEl('film', 14)))),
      h('div', { class: 'kb-intro-text' }, h('b', {}, loose.length === 1 ? '1 vídeo fora do quadro' : `${loose.length} vídeos fora do quadro`), h('span', {}, 'Cada um entra na coluna da etapa em que está.')),
      h('span', { class: 'sp' }),
      loose.length > 1 ? btn('Escolher', () => openVideos(videosBtn), { cls: 'ghost sm' }) : null,
      btn(loose.length === 1 ? 'Trazer para o quadro' : 'Trazer todos', () => bringProjects(loose), { cls: 'primary sm', ic: 'plus' })));
    // filtros: só aparecem quando há o que filtrar (etiquetas em uso ou prazos vencidos)
    const all = columns().flatMap(c => c.cards), counts = new Map();
    for (const card of all) for (const l of card.labels) counts.set(l, (counts.get(l) || 0) + 1);
    const late = all.filter(card => dueOf(card)?.tone === 'late').length;
    const pills = [{ id: '', label: 'Todos', count: all.length }, late ? { id: '!late', label: 'Atrasados', count: late } : null,
      ...[...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l, n]) => ({ id: l, label: l, count: n }))].filter(Boolean);
    if (pick && !pills.some(p => p.id === pick)) pick = '';
    filterHost.hidden = pills.length < 3;
    put(filterHost, filterHost.hidden ? null : pillBar(pills, pick, id => { pick = id; render(); }));
    const match = card => (!query || fold(`${card.title} ${card.notes} ${card.labels.join(' ')}`).includes(query)) && (!pick || (pick === '!late' ? dueOf(card)?.tone === 'late' : card.labels.includes(pick)));
    if (calendar) return renderCalendar(match);
    put(host,
      columns().map((column, index) => {
        const cards = column.cards.filter(match);
        return h('section', { class: 'kb-col', role: 'listitem', dataset: { col: column.id }, 'aria-label': column.name },
          h('header', { class: 'kb-col-head' },
            renaming === column.id
              ? nameInput(column.name, 'Nome da coluna', name => { renaming = null; run(() => kanban('rename-column', { column: column.id, name })); }, () => { renaming = null; render(); })
              : h('b', { title: 'Clique duas vezes para renomear', ondblclick: () => { renaming = column.id; render(); } }, column.name),
            column.done && renaming !== column.id ? h('span', { class: 'kb-final', title: 'Etapa final: cartões aqui contam como concluídos', html: icon('check', 12) }) : null,
            h('span', { class: 'kb-count' }, String(query || pick ? cards.length : column.cards.length)),
            h('span', { class: 'sp' }),
            iconBtn('plus', `Novo cartão em ${column.name}`, () => { addingIn = column.id; render(); }),
            h('button', { type: 'button', class: 'ib', title: 'Opções da coluna', 'aria-label': `Opções da coluna ${column.name}`, html: icon('more', 14), onclick: e => { const r = e.currentTarget.getBoundingClientRect(); columnMenu(column, index, r.left, r.bottom + 4); } })),
          h('div', { class: 'kb-list', dataset: { col: column.id } }, cards.map(cardEl), addingIn === column.id ? composer(column) : null),
          addingIn === column.id ? null : h('button', { type: 'button', class: 'kb-add', onclick: () => { addingIn = column.id; render(); } }, iconEl('plus', 13), 'Adicionar'));
      }),
      columns().length < 12 ? (addingColumn
        ? h('div', { class: 'kb-col new' }, nameInput('', 'Nome da coluna', name => { addingColumn = false; run(() => kanban('add-column', { name })); }, () => { addingColumn = false; render(); }))
        : h('button', { type: 'button', class: 'kb-col-add', onclick: () => { addingColumn = true; render(); } }, iconEl('plus', 13), 'Coluna')) : null);
  }

  /* ── calendário: os mesmos cartões, no dia do prazo ── */
  const newCard = () => {
    if (!data?.columns[0]) return;
    if (view === 'calendar') { month = monthOf(new Date()); addingDay = keyOf(new Date()); } else addingIn = data.columns[0].id;
    render();
  };
  /** Muda (ou tira) o prazo: aparece na hora, o servidor confirma em seguida. */
  const setDue = (card, due) => { card.due = due; render(); return run(() => kanban('update-card', { card: card.id, due })); };
  const goMonth = step => { month = step === 0 ? monthOf(new Date()) : new Date(month.getFullYear(), month.getMonth() + step, 1); addingDay = null; render(); };

  function chipKey(e, card) {
    const refocus = () => requestAnimationFrame(() => calHost.querySelector(`[data-card="${card.id}"]`)?.focus());
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (e.altKey && step && card.due) {
      e.preventDefault();
      const next = shiftDay(card.due, step);
      if (monthOf(dateOf(next)).getTime() !== month.getTime()) month = monthOf(dateOf(next));
      setDue(card, next).then(refocus); refocus();
    }
    else if (e.key === 'Delete') { e.preventDefault(); removeCard(card); }
    else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); cardMenu(card, r.left + 16, r.top + 16); }
  }
  function chipEl(card, { stageName = false } = {}) {
    const done = isDone(card), column = where.get(card.id);
    const late = !done && card.due && card.due < keyOf(new Date());
    const node = h('button', { type: 'button', class: `cal-card${done ? ' done' : ''}${late ? ' late' : ''}`, dataset: { card: card.id },
      title: [card.title, column?.name, late ? 'atrasado' : null].filter(Boolean).join(' · '),
      onclick: () => { if (!suppressClick) openCard(card.id); }, onkeydown: e => chipKey(e, card),
      oncontextmenu: e => { e.preventDefault(); cardMenu(card, e.clientX, e.clientY); } },
      done ? iconEl('check', 11) : h('i', { class: 'cal-dot' }), h('span', {}, card.title), stageName && column ? h('em', {}, column.name) : null);
    if (card.labels[0]) { node.classList.add('hued'); node.style.setProperty('--hue', hueOf(card.labels[0])); }
    node.addEventListener('pointerdown', e => startDayDrag(e, card, node));
    return node;
  }
  /** Arrastar para outro dia (ou para "Sem data"). Parar em cima das setas troca o mês sem soltar o cartão. */
  function startDayDrag(e, card, chip) {
    if (e.button !== 0) return;
    const startX = e.clientX, startY = e.clientY, rect = chip.getBoundingClientRect();
    let ghost = null, over = null, navTimer = 0, navEl = null;
    const setOver = next => { if (next === over) return; over?.classList.remove('over'); over = next; over?.classList.add('over'); };
    const move = ev => {
      if (!drag) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        drag = { id: card.id };
        ghost = chip.cloneNode(true);
        ghost.classList.add('cal-ghost');
        ghost.style.width = `${Math.min(Math.max(rect.width, 130), 240)}px`;
        chip.classList.add('dragging');
        document.body.append(ghost);
        document.body.classList.add('kb-dragging');
        calHost.classList.add('dragging');
      }
      ev.preventDefault();
      ghost.style.transform = `translate(${ev.clientX - Math.min(startX - rect.left, 60)}px, ${ev.clientY - (startY - rect.top)}px)`;
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      setOver(under?.closest('.cal-day, .cal-tray') || null);
      const nav = under?.closest('[data-nav]') || null;
      if (nav !== navEl) {
        clearInterval(navTimer); navEl = nav;
        if (nav) navTimer = setInterval(() => { over = null; month = new Date(month.getFullYear(), month.getMonth() + Number(nav.dataset.nav), 1); render(); calHost.classList.add('dragging'); }, 650);
      }
    };
    const finish = cancel => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', abort, true);
      window.removeEventListener('keydown', onKey, true);
      clearInterval(navTimer);
      if (!drag) return;
      ghost.remove();
      chip.classList.remove('dragging');
      document.body.classList.remove('kb-dragging');
      calHost.classList.remove('dragging');
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
      const target = over; setOver(null);
      drag = null;
      if (cancel || !target) return render();
      const due = target.classList.contains('cal-tray') ? null : target.dataset.day;
      if (due === (card.due || null)) return render();
      setDue(card, due);
    };
    const up = () => finish(false), abort = () => finish(true);
    const onKey = ev => { if (ev.key === 'Escape' && drag) { ev.preventDefault(); ev.stopPropagation(); finish(true); } };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', abort, true);
    window.addEventListener('keydown', onKey, true);
  }
  function dayComposer(key) {
    let sending = false;
    const close = () => { addingDay = null; draft = ''; render(); };
    const input = h('input', { type: 'text', class: 'field cal-input', value: draft, placeholder: 'Título do cartão', maxLength: 200, 'aria-label': 'Novo cartão neste dia', oninput: e => { draft = e.target.value; },
      onkeydown: async e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const title = input.value.replace(/\s+/g, ' ').trim();
        if (!title || sending) return;
        sending = true; draft = '';
        await run(() => kanban('add-card', { title, due: key, column: columns()[0].id }));
        sending = false;
      },
      onblur: () => setTimeout(() => { if (input.isConnected && addingDay === key && !sending && document.activeElement !== input) close(); }, 120) });
    queueMicrotask(() => input.focus());
    return input;
  }
  /** Cada dia mostra os cartões que cabem; o resto vira "+N". */
  function fitDays() {
    for (const list of calHost.querySelectorAll('.cal-list')) {
      const chips = [...list.querySelectorAll('.cal-card')], more = list.querySelector('.cal-more');
      for (const c of chips) c.hidden = false;
      more.hidden = true;
      let hiddenCount = 0;
      while (list.scrollHeight > list.clientHeight + 1 && hiddenCount < chips.length) {
        chips[chips.length - 1 - hiddenCount].hidden = true;
        hiddenCount++;
        more.hidden = false;
        const mixed = chips.some(c => c.classList.contains('cal-pub'));
        more.textContent = hiddenCount === chips.length ? `${hiddenCount} ${mixed ? (hiddenCount === 1 ? 'item' : 'itens') : hiddenCount === 1 ? 'cartão' : 'cartões'}` : `+${hiddenCount}`;
      }
    }
  }
  new ResizeObserver(() => { if (view === 'calendar' && data && !drag) fitDays(); }).observe(calHost);

  function renderCalendar(match) {
    const todayKey = keyOf(new Date()), first = month;
    const lead = (first.getDay() - WEEK_START + 7) % 7;
    const weeks = Math.ceil((lead + new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()) / 7);
    const shown = columns().flatMap(c => c.cards).filter(match), byDay = new Map();
    for (const card of shown) if (card.due) { if (!byDay.has(card.due)) byDay.set(card.due, []); byDay.get(card.due).push(card); }
    // publicações com data: aparecem no dia em que vão ao ar; seguem o filtro pelo cartão a que estão ligadas
    const pubsByDay = new Map();
    for (const pub of pubs) {
      if (!pub.day || pub.state === 'canceled') continue;
      const card = pub.cardId ? findCard(pub.cardId) : null;
      if (card ? !match(card) && !(query && !pick && fold(pubTitle(pub)).includes(query)) : Boolean(pick) || (query && !fold(pubTitle(pub)).includes(query))) continue;
      if (!pubsByDay.has(pub.day)) pubsByDay.set(pub.day, []);
      pubsByDay.get(pub.day).push(pub);
    }
    const openPub = pub => openPublishDialog({ id: pub.id, onChange: load });
    const pubChip = pub => {
      const time = pub.when ? new Date(pub.when).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      return h('button', { type: 'button', class: `cal-card cal-pub ${pub.state}`, dataset: { pub: pub.id },
        title: [pubTitle(pub), pub.providerLabel, pub.stateLabel, time, pub.cardTitle ? `cartão “${pub.cardTitle}”` : null].filter(Boolean).join(' · '),
        onclick: () => { if (!suppressClick) openPub(pub); } }, netBadge(pub.provider, true), h('span', {}, pubTitle(pub)), time ? h('em', {}, time) : null);
    };
    const loose = shown.filter(card => !card.due && !isDone(card));
    const isCurrent = first.getTime() === monthOf(new Date()).getTime();
    const navBtn = (step, ic, label) => h('button', { type: 'button', class: 'ib', title: label, 'aria-label': label, dataset: { nav: String(step) }, html: icon(ic, 14), onclick: () => goMonth(step) });
    const dayLabel = d => d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
    const cells = Array.from({ length: weeks * 7 }, (_, i) => {
      const d = new Date(first.getFullYear(), first.getMonth(), 1 - lead + i), key = keyOf(d), cards = byDay.get(key) || [], dayPubs = pubsByDay.get(key) || [];
      const cls = ['cal-day', d.getMonth() !== first.getMonth() ? 'out' : '', d.getDay() === 0 || d.getDay() === 6 ? 'weekend' : '', key === todayKey ? 'today' : '', key < todayKey ? 'past' : ''].filter(Boolean).join(' ');
      return h('div', { class: cls, role: 'gridcell', dataset: { day: key }, 'aria-label': `${dayLabel(d)}${cards.length ? ` · ${cards.length} ${cards.length === 1 ? 'cartão' : 'cartões'}` : ''}${dayPubs.length ? ` · ${dayPubs.length} ${dayPubs.length === 1 ? 'publicação' : 'publicações'}` : ''}`,
        ondblclick: e => { if (e.target.closest('.cal-card, .cal-more, .cal-plus, input')) return; addingDay = key; render(); } },
        h('div', { class: 'cal-day-head' },
          h('span', { class: 'cal-num' }, String(d.getDate())),
          d.getDate() === 1 && d.getMonth() !== first.getMonth() ? h('span', { class: 'cal-mon' }, d.toLocaleDateString([], { month: 'short' }).replace('.', '')) : null,
          h('span', { class: 'sp' }),
          h('button', { type: 'button', class: 'cal-plus', title: 'Novo cartão neste dia', 'aria-label': `Novo cartão em ${dayLabel(d)}`, html: icon('plus', 12), onclick: () => { addingDay = key; render(); } })),
        h('div', { class: 'cal-list' }, dayPubs.map(pubChip), cards.map(card => chipEl(card)), addingDay === key ? dayComposer(key) : null,
          h('button', { type: 'button', class: 'cal-more', hidden: true, 'aria-label': 'Ver todos os cartões deste dia', onclick: e => {
            const r = e.currentTarget.getBoundingClientRect();
            openMenu(r.left, r.bottom + 4, [...dayPubs.map(pub => ({ label: pubTitle(pub), icon: 'send', kbd: pub.stateLabel, action: () => openPub(pub) })), dayPubs.length && cards.length ? '-' : null,
              ...cards.map(card => ({ label: card.title, icon: isDone(card) ? 'check' : '', action: () => openCard(card.id) }))]);
          } })));
    });
    const names = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 7 + WEEK_START + i).toLocaleDateString([], { weekday: 'short' }).replace('.', ''));
    const trayToggle = () => { trayOpen = !trayOpen; lsSet('cs.board.tray', trayOpen ? '1' : '0'); render(); };
    const showTray = trayOpen && loose.length > 0;
    put(calHost,
      h('div', { class: 'cal-bar' },
        navBtn(-1, 'back', 'Mês anterior'), navBtn(1, 'right', 'Próximo mês'),
        h('b', { class: 'cal-title', 'aria-live': 'polite' }, capital(first.toLocaleDateString([], { month: 'long', year: 'numeric' }))),
        isCurrent ? null : btn('Hoje', () => goMonth(0), { cls: 'ghost sm' }),
        h('span', { class: 'sp' }),
        loose.length ? h('button', { type: 'button', class: `btn ghost sm cal-tray-btn${showTray ? ' on' : ''}`, 'aria-pressed': String(showTray), title: showTray ? 'Esconder os cartões sem data' : 'Mostrar os cartões sem data', onclick: trayToggle },
          iconEl('layers', 13), h('span', {}, `Sem data · ${loose.length}`)) : null),
      h('div', { class: 'cal-body' },
        h('div', { class: 'cal-main', role: 'grid', 'aria-label': capital(first.toLocaleDateString([], { month: 'long', year: 'numeric' })) },
          h('div', { class: 'cal-week', role: 'row' }, names.map(n => h('span', { role: 'columnheader' }, n))),
          h('div', { class: 'cal-grid', dataset: { weeks: String(weeks) } }, cells)),
        h('aside', { class: `cal-tray${showTray ? '' : ' drop-only'}`, 'aria-label': 'Cartões sem data' },
          h('header', {}, h('b', {}, 'Sem data'), showTray ? h('span', { class: 'kb-count' }, String(loose.length)) : null),
          showTray ? h('div', { class: 'cal-tray-list' }, loose.map(card => chipEl(card, { stageName: true }))) : null)));
    requestAnimationFrame(fitDays);
  }

  /* ── cartão aberto: cada campo grava ao mudar ── */
  function openCard(cardId) {
    let card = findCard(cardId);
    if (!card) return;
    let scriptList = [], projectList = [], notesTimer = null, pendingNotes = null;
    const state = h('span', { class: 'kc-state muted' });
    const flash = text => { state.textContent = text; };
    const save = async patch => {
      flash('Salvando…');
      try { const r = await kanban('update-card', { card: card.id, ...patch }); card = r.card; setRevision(r.revision); flash('Salvo'); const local = findCard(card.id); if (local) Object.assign(local, card); render(); return true; }
      catch (err) { flash(''); fail(err); return false; }
    };
    const flushNotes = () => { clearTimeout(notesTimer); if (pendingNotes !== null) { const v = pendingNotes; pendingNotes = null; return save({ notes: v }); } };
    const body = h('div', { class: 'kc' });
    const footer = h('div', { class: 'row', style: { width: '100%' } });
    // fechar o aplicativo com o cartão aberto também grava a anotação que ainda esperava (store.js onBeforeClose)
    const offClose = onBeforeClose(() => flushNotes());
    const dlg = openModal({ title: 'Cartão', width: 'min(600px, 94vw)', body, footer, onClose: () => { offClose(); flushNotes(); } });
    dlg.modal.classList.add('kc-modal');

    const title = h('textarea', { class: 'field kc-title', rows: 1, value: card.title, 'aria-label': 'Título', maxLength: 200,
      oninput: e => { e.target.style.height = 'auto'; e.target.style.height = `${e.target.scrollHeight}px`; },
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
      onchange: async e => { const v = e.target.value.replace(/\s+/g, ' ').trim(); if (!v) { e.target.value = card.title; return; } if (v !== card.title) await save({ title: v }); } });
    const notes = h('textarea', { class: 'field kc-notes', rows: 4, value: card.notes, placeholder: 'Anotações, referências, ideias…', 'aria-label': 'Anotações',
      oninput: e => { pendingNotes = e.target.value; flash('…'); clearTimeout(notesTimer); notesTimer = setTimeout(flushNotes, 700); }, onblur: flushNotes });
    const labelsHost = h('div', { class: 'kc-labels' }), checkHost = h('div', { class: 'kc-checks' }), linksHost = h('div', { class: 'kc-links' }), pubsHost = h('div', { class: 'kc-pubs' });

    const drawLabels = () => {
      const input = h('input', { type: 'text', class: 'field kc-chip-in', placeholder: card.labels.length ? 'Outra…' : 'Adicionar etiqueta', maxLength: 40, 'aria-label': 'Nova etiqueta',
        onkeydown: async e => {
          if ((e.key === 'Enter' || e.key === ',') && e.target.value.trim()) { e.preventDefault(); const v = e.target.value.trim(); if (await save({ labels: [...card.labels, v] })) { drawLabels(); labelsHost.querySelector('input')?.focus(); } }
          else if (e.key === 'Backspace' && !e.target.value && card.labels.length) { if (await save({ labels: card.labels.slice(0, -1) })) { drawLabels(); labelsHost.querySelector('input')?.focus(); } }
        } });
      put(labelsHost, card.labels.map(l => labelEl(l, async () => { if (await save({ labels: card.labels.filter(x => x !== l) })) drawLabels(); })), input);
    };
    const drawChecks = () => {
      const items = card.checklist;
      const commit = async next => { if (await save({ checklist: next })) drawChecks(); };
      const add = h('input', { type: 'text', class: 'field', placeholder: 'Nova tarefa', maxLength: 300, 'aria-label': 'Nova tarefa',
        onkeydown: async e => { if (e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); await commit([...items, { text: e.target.value.trim(), done: false }]); checkHost.querySelector('.kc-check-add input')?.focus(); } } });
      put(checkHost,
        items.length ? h('div', { class: 'kc-progress' }, h('i', { style: { width: `${(items.filter(i => i.done).length / items.length) * 100}%` } })) : null,
        items.map(item => h('div', { class: `kc-check${item.done ? ' done' : ''}` },
          h('input', { type: 'checkbox', checked: item.done, 'aria-label': item.text, onchange: e => commit(items.map(i => i.id === item.id ? { ...i, done: e.target.checked } : i)) }),
          h('input', { type: 'text', class: 'field kc-check-text', value: item.text, maxLength: 300, 'aria-label': 'Tarefa',
            onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
            onchange: e => { const v = e.target.value.trim(); if (!v) commit(items.filter(i => i.id !== item.id)); else if (v !== item.text) commit(items.map(i => i.id === item.id ? { ...i, text: v } : i)); } }),
          iconBtn('x', 'Remover tarefa', () => commit(items.filter(i => i.id !== item.id))))),
        h('div', { class: 'kc-check-add' }, add));
    };
    const drawLinks = () => {
      const pick = (label, ic, list, current, missing, field, openIt) => h('label', { class: 'pn-field' }, h('span', {}, label),
        h('div', { class: 'row' },
          h('select', { class: 'field', onchange: async e => { if (await save({ [field]: e.target.value || null })) drawLinks(); } },
            h('option', { value: '', selected: !current }, 'Nenhum'),
            current && !list.some(i => i.id === current) ? h('option', { value: current, selected: true }, missing || 'Carregando…') : null,
            list.map(i => h('option', { value: i.id, selected: i.id === current }, i.title || 'Sem título'))),
          current ? h('button', { type: 'button', class: 'btn icon', title: `Abrir ${label.toLowerCase()}`, 'aria-label': `Abrir ${label.toLowerCase()}`, html: icon(ic, 14), onclick: () => { dlg.close(); openIt(current); } }) : null));
      put(linksHost,
        pick('Roteiro', 'doc', scriptList, card.scriptId, card.scriptTitle, 'scriptId', id => go('scripts', id)),
        pick('Vídeo', 'film', projectList, card.projectId, card.projectTitle, 'projectId', id => { location.hash = `#/project/${id}`; }));
      drawPubs();
    };
    /* publicações deste cartão; uma nova parte do vídeo ligado, e o prazo do cartão entra como data sugerida */
    const drawPubs = () => {
      const mine = pubs.filter(p => p.cardId === card.id);
      put(pubsHost,
        mine.map(p => h('button', { type: 'button', class: 'kc-pub', onclick: () => { dlg.close(); openPublishDialog({ id: p.id, onChange: load }); } },
          netBadge(p.provider, true), h('span', { class: 'grow' }, pubTitle(p)), p.when ? h('em', {}, fmtWhen(p.when)) : null, stateChip(p))),
        btn(mine.length ? 'Outra publicação' : 'Publicar', () => { dlg.close(); openPublishDialog({ projectId: card.projectId, cardId: card.id, date: card.due || null, onChange: load }); },
          { cls: 'sm', ic: 'send', disabled: !card.projectId, title: card.projectId ? null : 'Ligue um vídeo a este cartão para publicar' }));
    };
    const here = () => columns().find(c => c.cards.some(k => k.id === card.id));
    const columnPick = h('select', { class: 'field', 'aria-label': 'Coluna', onchange: async e => { flash('Salvando…'); await moveTo(card, e.target.value); flash('Salvo'); } },
      columns().map(c => h('option', { value: c.id, selected: c.id === here()?.id }, c.name)));
    const due = h('input', { type: 'date', class: 'field', value: card.due || '', 'aria-label': 'Prazo', onchange: e => save({ due: e.target.value || null }) });

    put(body, title,
      h('div', { class: 'pn-grid2' }, h('label', { class: 'pn-field' }, h('span', {}, 'Coluna'), columnPick), h('label', { class: 'pn-field' }, h('span', {}, 'Prazo'), due)),
      h('div', { class: 'pn-field' }, h('span', {}, 'Etiquetas'), labelsHost),
      h('label', { class: 'pn-field' }, h('span', {}, 'Anotações'), notes),
      h('div', { class: 'pn-field' }, h('span', {}, 'Tarefas'), checkHost),
      linksHost,
      h('div', { class: 'pn-field' }, h('span', {}, 'Publicação'), pubsHost));
    put(footer, btn('Arquivar', async () => { await flushNotes(); dlg.close(); archive(card); }, { cls: 'ghost', ic: 'archive' }),
      btn('Excluir', async () => { dlg.close(); removeCard(card); }, { cls: 'ghost', ic: 'trash' }), h('span', { class: 'sp' }), state, btn('Fechar', () => dlg.close(), { cls: 'primary' }));
    drawLabels(); drawChecks(); drawLinks();
    requestAnimationFrame(() => { title.style.height = `${title.scrollHeight}px`; });
    Promise.all([docs('list').then(r => r.scripts).catch(() => []), api('/editor/projects').then(r => r.projects || []).catch(() => [])])
      .then(([s, p]) => { scriptList = s; projectList = p; if (dlg.modal.isConnected) drawLinks(); });
  }

  async function openArchived() {
    const body = h('div', { class: 'row-list' });
    const dlg = openModal({ title: 'Arquivados', width: 'min(520px, 94vw)', body });
    const draw = async () => {
      let list = [];
      try { list = (await kanban('get', { includeArchived: true })).archived || []; } catch (err) { fail(err); }
      if (!list.length) { dlg.close(); return load(); }
      put(body, list.map(card => h('div', { class: 'row-item' },
        h('div', { class: 'grow' }, h('b', {}, card.title), h('span', {}, `${columns().find(c => c.id === card.columnId)?.name || ''} · arquivado ${ago(card.archivedAt)}`)),
        btn('Restaurar', async () => { await run(() => kanban('archive-card', { card: card.id, archived: false })); draw(); }, { cls: 'sm' }),
        iconBtn('trash', 'Excluir de vez', () => openConfirmModal({ title: `Excluir “${card.title}”?`, message: 'O cartão é apagado de vez.', danger: true, confirmLabel: 'Excluir',
          onConfirm: async () => { await kanban('delete-card', { card: card.id, confirm: true }); await draw(); } })))));
    };
    draw();
  }

  render();
  return { el, load };
}

/* ══════════════ Roteiros ══════════════ */

const FORMATS = [['16:9', 'Horizontal'], ['9:16', 'Vertical'], ['1:1', 'Quadrado'], ['4:5', 'Retrato']];
const TARGETS = [15, 30, 60, 90, 180, 300, 600];
/** Modelos que aparecem num texto vazio: estrutura pronta, nada de conteúdo inventado. */
const STARTERS = [
  { label: 'YouTube', icon: 'film', title: 'Vídeo para o YouTube', target: 480, hint: 'Gancho, contexto, três pontos e chamada final',
    body: '# Gancho\n[na tela: a promessa do vídeo] \n\n# Contexto\nPor que isso importa para quem está assistindo.\n\n# Desenvolvimento\n## Ponto 1\n\n## Ponto 2\n\n## Ponto 3\n\n# Chamada final\nO que fazer agora. [na tela: inscreva-se]\n' },
  { label: 'Short ou Reels', icon: 'vertical', title: 'Vídeo curto', target: 45, hint: 'Gancho de 3 segundos, conteúdo e fecho que puxa de volta ao início',
    body: '# Gancho\n[corte] Uma frase que para o dedo.\n\n# Conteúdo\n\n# Fecho\nUma frase que conecta com o começo. [corte]\n' },
  { label: 'Tutorial', icon: 'checklist', title: 'Tutorial', target: 300, hint: 'O que vai aprender, o que precisa, passo a passo e resultado',
    body: '# O que você vai aprender\n\n# Antes de começar\n- [ ] \n\n# Passo a passo\n1. \n2. \n3. \n\n# Resultado\n[B-roll: o resultado final]\n\n# Próximos passos\n' },
  { label: 'Publi', icon: 'star', title: 'Publi', target: 60, hint: 'Gancho, problema, solução, prova e oferta',
    body: '# Gancho\n\n# Problema\n\n# Solução\n[B-roll: o produto em uso]\n\n# Prova\n\n# Oferta e chamada\n[na tela: cupom ou link]\n' },
  { label: 'Ideias', icon: 'sparkle', title: 'Ideias', kind: 'note', hint: 'Lista de ideias de vídeos para marcar quando gravar',
    body: '# Ideias de vídeo\n- [ ] \n\n# Para pesquisar\n- \n' },
  { label: 'Plano de gravação', icon: 'clapper', title: 'Plano de gravação', kind: 'note', hint: 'Equipamento, cenas e imagens de apoio',
    body: '# Equipamento\n- [ ] Câmera e bateria\n- [ ] Microfone\n- [ ] Luz\n\n# Cenas\n1. \n\n# Imagens de apoio\n- [ ] \n' },
  { label: 'Descrição e legenda', icon: 'send', title: 'Textos de publicação', kind: 'note', hint: 'Título, descrição, legenda e hashtags',
    body: '# Título\n\n# Descrição\n\n# Legenda\n\n# Hashtags\n' }
];
const LOOK_KEY = 'cs.writer.look';
const readLook = () => { try { return JSON.parse(localStorage.getItem(LOOK_KEY) || '{}') || {}; } catch { return {}; } };
/** O editor novo vem do bundle React (pedaço próprio). Sem ele, a página usa o campo de texto simples. */
let writerModule = null, writerLoading = null;
function loadWriterModule() {
  if (writerModule) return Promise.resolve(writerModule);
  writerLoading ||= import('/editor/app/editor-app.js').then(m => m.loadWriter?.()).then(m => (writerModule = m?.createWriter ? m : null)).catch(() => null);
  return writerLoading;
}
const HEADING = /^\s*(#{1,3})\s+(.+?)\s*$/;
const countWords = value => (String(value || '').trim().match(/\S+/g) || []).length;
/** Regras da marcação (src/engine/script-markup.js, carregado como /engine/script-markup.js): as mesmas do núcleo. */
const MK = () => window.CSScriptMarkup || null;
/** O que é dito em voz alta (igual ao núcleo): sem títulos "# Seção", marcações "[entre colchetes]", links e formatação. */
const spokenText = body => MK()?.spokenText(body) ?? String(body || '').split('\n').filter(line => !HEADING.test(line)).join('\n').replace(/\[[^\]\n]*\]/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const kindOf = d => (d?.kind === 'note' ? 'note' : 'script');
const speechSeconds = body => countWords(spokenText(body)) / 2.5;
/** Seções abertas por linhas "# Título", cada uma com o tempo de fala. */
function outline(body) {
  const src = String(body || ''), sections = [];
  let offset = 0, current = null;
  const close = end => { if (current) sections.push({ title: current.title, level: current.level, offset: current.offset, seconds: speechSeconds(src.slice(current.from, end)) }); };
  for (const line of src.split('\n')) {
    const m = HEADING.exec(line);
    if (m) { close(offset); current = { title: m[2], level: m[1].length, offset, from: offset + line.length + 1 }; }
    else if (!current && line.trim()) current = { title: '', level: 0, offset: 0, from: 0 };
    offset += line.length + 1;
  }
  close(src.length);
  return sections.some(s => s.level > 0) ? sections : [];
}
const authorName = by => (!by || by === 'web-ui' || by === 'local' ? 'Você' : by);
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
/** Insere texto no campo como se fosse digitado (mantém o desfazer do próprio campo). */
function typeInto(field, textToInsert, selectFrom = null, selectTo = null) {
  field.focus();
  let ok = false;
  try { ok = document.execCommand('insertText', false, textToInsert); } catch {}
  if (!ok) { field.setRangeText(textToInsert, field.selectionStart, field.selectionEnd, 'end'); field.dispatchEvent(new Event('input', { bubbles: true })); }
  if (selectFrom !== null) field.setSelectionRange(selectFrom, selectTo ?? selectFrom);
}
/** Rola o campo até o caractere pedido (mede a altura do texto anterior num espelho com a mesma tipografia). */
function scrollToOffset(field, offset) {
  const cs = getComputedStyle(field), mirror = document.createElement('div');
  Object.assign(mirror.style, { position: 'absolute', visibility: 'hidden', pointerEvents: 'none', left: '-9999px', top: '0', boxSizing: 'border-box', width: `${field.clientWidth}px`, padding: '0',
    font: cs.font, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', tabSize: cs.tabSize });
  mirror.textContent = field.value.slice(0, offset);
  document.body.append(mirror);
  const y = mirror.offsetHeight;
  mirror.remove();
  field.focus({ preventScroll: true });
  field.setSelectionRange(offset, offset);
  field.scrollTop = Math.max(0, y - 10);
}

/** Teleprompter: o roteiro em tela cheia rolando no ritmo da fala. Espaço pausa, setas mudam o ritmo, Esc fecha. */
export function openTeleprompter(script) {
  let wpm = Number(lsGet('cs.prompter.wpm', '150')) || 150, size = Number(lsGet('cs.prompter.size', '46')) || 46, mirrored = false, playing = false, showCues = lsGet('cs.prompter.cues', '0') === '1';
  let raf = 0, last = 0, pos = 0, countdown = 0, countTimer = null, hideTimer = null;
  const opener = document.activeElement;
  const text = h('div', { class: 'tp-text' });
  const scroller = h('div', { class: 'tp-scroll' }, text);
  const clockEl = h('span', { class: 'tp-clock' });
  const count = h('div', { class: 'tp-count', hidden: true });
  const playBtn = h('button', { type: 'button', class: 'tp-btn tp-play', title: 'Tocar ou pausar (Espaço)', 'aria-label': 'Tocar ou pausar' });
  const speedEl = h('b', {}), sizeEl = h('b', {});
  const ctl = (ic, label, fn, cls = '') => h('button', { type: 'button', class: `tp-btn${cls ? ` ${cls}` : ''}`, title: label, 'aria-label': label, html: icon(ic, 16), onclick: fn });
  const cuesBtn = ctl('bracket', 'Mostrar marcações de cena', () => { showCues = !showCues; lsSet('cs.prompter.cues', showCues ? '1' : '0'); draw(); });
  const mirrorBtn = ctl('transition', 'Espelhar (para vidro de teleprompter)', () => { mirrored = !mirrored; paint(); });
  const bar = h('div', { class: 'tp-bar' },
    playBtn, ctl('prev', 'Voltar ao início (R)', () => restart()), clockEl, h('span', { class: 'sp' }),
    h('span', { class: 'tp-step', title: 'Ritmo em palavras por minuto (↑ ↓)' }, ctl('zoomout', 'Mais devagar', () => setSpeed(wpm - 10)), speedEl, ctl('zoomin', 'Mais rápido', () => setSpeed(wpm + 10))),
    h('span', { class: 'tp-step', title: 'Tamanho do texto (+ −)' }, h('button', { type: 'button', class: 'tp-btn', 'aria-label': 'Texto menor', onclick: () => setSize(size - 4) }, 'A−'), sizeEl, h('button', { type: 'button', class: 'tp-btn', 'aria-label': 'Texto maior', onclick: () => setSize(size + 4) }, 'A+')),
    cuesBtn, mirrorBtn,
    ctl('expand', 'Tela cheia (F)', () => { try { if (document.fullscreenElement) document.exitFullscreen(); else el.requestFullscreen?.(); } catch {} }),
    ctl('x', 'Fechar (Esc)', () => close()));
  const el = h('div', { class: 'tp', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Teleprompter: ${script.title}`, tabindex: -1 }, h('div', { class: 'tp-guide' }), scroller, count, bar);

  const maxScroll = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const total = () => speechSeconds(script.body) * 150 / wpm;
  function paint() {
    put(playBtn, iconEl(playing || countdown ? 'pause' : 'play', 18));
    speedEl.textContent = String(wpm); sizeEl.textContent = String(size);
    text.style.fontSize = `${size}px`;
    text.style.transform = mirrored ? 'scaleX(-1)' : '';
    mirrorBtn.classList.toggle('on', mirrored); cuesBtn.classList.toggle('on', showCues);
    const done = maxScroll() ? Math.min(1, scroller.scrollTop / maxScroll()) : 0, t = total();
    clockEl.textContent = `${clock(done * t)} / ${clock(t)}`;
  }
  function draw() {
    const blocks = [];
    for (const raw of script.body.split('\n')) {
      const m = HEADING.exec(raw);
      if (m) { blocks.push(h('h3', {}, m[2])); continue; }
      const mk = MK();
      if (mk && /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) continue;
      const line = mk ? raw.replace(/^\s{0,3}(>\s?)+/, '').replace(/^(\s*)([-*+]|\d{1,3}[.)])\s+(\[[ xX]\]\s+)?/, '') : raw;
      const visible = showCues ? line : line.replace(/\[[^\]\n]*\](?!\()/g, ' ').replace(/\s{2,}/g, ' ');
      if (!visible.trim()) { if (blocks.length && blocks[blocks.length - 1].tagName !== 'BR') blocks.push(h('br')); continue; }
      const p = h('p');
      if (mk) p.innerHTML = mk.inlineHtml(line.trim(), { cues: showCues ? 'show' : 'hide', links: false }).replace(/\s{2,}/g, ' ');
      else if (showCues) for (const part of line.split(/(\[[^\]\n]*\])/)) { if (part) p.append(/^\[.*\]$/.test(part) ? h('i', {}, part) : part); }
      else p.textContent = visible.trim();
      blocks.push(p);
    }
    put(text, blocks.length ? blocks : h('p', { class: 'tp-empty' }, 'Este roteiro ainda não tem texto.'));
    paint();
  }
  function tick(now) {
    if (!playing) return;
    const dt = Math.min(.1, (now - last) / 1000); last = now;
    const t = total(), max = maxScroll();
    if (Math.abs(scroller.scrollTop - pos) > 2) pos = scroller.scrollTop; // a pessoa rolou à mão
    pos += t > 0 ? (max / t) * dt : 0;
    scroller.scrollTop = pos;
    paint();
    if (pos >= max) { playing = false; paint(); return; }
    raf = requestAnimationFrame(tick);
  }
  function play() {
    if (playing || countdown) return;
    if (scroller.scrollTop >= maxScroll() - 1) { scroller.scrollTop = 0; }
    countdown = scroller.scrollTop < 2 ? 3 : 0;
    const start = () => { countdown = 0; count.hidden = true; playing = true; pos = scroller.scrollTop; last = performance.now(); paint(); raf = requestAnimationFrame(tick); };
    if (!countdown) return start();
    count.hidden = false; count.textContent = String(countdown); paint();
    countTimer = setInterval(() => { countdown -= 1; if (countdown <= 0) { clearInterval(countTimer); start(); } else count.textContent = String(countdown); }, 800);
  }
  function pause() { playing = false; countdown = 0; clearInterval(countTimer); cancelAnimationFrame(raf); count.hidden = true; paint(); }
  const toggle = () => (playing || countdown ? pause() : play());
  function restart() { pause(); scroller.scrollTop = 0; pos = 0; paint(); }
  function setSpeed(v) { wpm = Math.max(80, Math.min(240, Math.round(v / 10) * 10)); lsSet('cs.prompter.wpm', String(wpm)); paint(); }
  function setSize(v) { size = Math.max(24, Math.min(96, v)); lsSet('cs.prompter.size', String(size)); paint(); }
  function close() {
    pause(); clearTimeout(hideTimer);
    try { if (document.fullscreenElement) document.exitFullscreen(); } catch {}
    el.remove();
    try { opener?.focus?.({ preventScroll: true }); } catch {}
  }
  const wake = () => { el.classList.remove('idle'); clearTimeout(hideTimer); hideTimer = setTimeout(() => { if (playing) el.classList.add('idle'); }, 2200); };
  playBtn.addEventListener('click', toggle);
  scroller.addEventListener('click', toggle);
  scroller.addEventListener('scroll', () => { if (!playing) paint(); });
  el.addEventListener('pointermove', wake);
  el.addEventListener('keydown', e => {
    wake();
    const k = e.key;
    if (k === 'Escape') close();
    else if (k === ' ') toggle();
    else if (k === 'ArrowUp') setSpeed(wpm + 10);
    else if (k === 'ArrowDown') setSpeed(wpm - 10);
    else if (k === '+' || k === '=') setSize(size + 4);
    else if (k === '-') setSize(size - 4);
    else if (k.toLowerCase() === 'r') restart();
    else if (k.toLowerCase() === 'm') { mirrored = !mirrored; paint(); }
    else if (k.toLowerCase() === 'f') { try { if (document.fullscreenElement) document.exitFullscreen(); else el.requestFullscreen?.(); } catch {} }
    else if (k !== 'Tab') return;
    if (k !== 'Tab') { e.preventDefault(); e.stopPropagation(); }
  });
  document.body.append(el);
  draw();
  el.focus();
  return { el, close };
}

/** Versões anteriores do roteiro: quem escreveu, quando e o texto; restaurar volta para ela. */
async function openHistory(script, { onRestore }) {
  const listEl = h('div', { class: 'vh-list', role: 'listbox', 'aria-label': 'Versões' });
  const preview = h('div', { class: 'vh-preview' });
  const body = h('div', { class: 'vh' }, listEl, preview);
  const footer = h('div', { class: 'row', style: { width: '100%' } });
  const dlg = openModal({ title: 'Histórico do roteiro', width: 'min(860px, 95vw)', body, footer });
  dlg.modal.classList.add('kc-modal', 'vh-modal');
  let versions = [], picked = null;
  const show = async revision => {
    picked = revision;
    for (const item of listEl.children) item.classList.toggle('on', Number(item.dataset.rev) === revision);
    put(preview, h('div', { class: 'vh-skel' }));
    try {
      const v = await docs('version', { script: script.id, revision });
      if (picked !== revision) return;
      put(preview, h('b', {}, v.title), h('pre', {}, v.body));
      put(footer, h('span', { class: 'sp' }), btn('Copiar', () => copyText(v.body, 'Versão copiada'), { cls: 'ghost', ic: 'copy' }),
        btn('Restaurar esta versão', async () => { try { const r = await docs('restore-version', { script: script.id, revision }); dlg.close(); onRestore(r.script); toast('Versão restaurada'); } catch (err) { fail(err); } }, { cls: 'primary', ic: 'history' }));
    } catch (err) { put(preview, h('div', { class: 'pg-empty' }, cleanUiErrorMessage(err))); }
  };
  try { versions = (await docs('versions', { script: script.id })).versions; } catch (err) { fail(err); }
  if (!versions.length) {
    dlg.modal.classList.add('vh-empty');
    put(body, h('div', { class: 'pg-hero' }, h('span', { class: 'pg-hero-mark' }, iconEl('history', 26)), h('b', {}, 'Ainda não há versões anteriores'),
      h('span', {}, 'O texto anterior é guardado quando um agente altera o roteiro e, nas suas edições, a cada dez minutos de trabalho.')));
    return;
  }
  put(listEl, versions.map(v => h('button', { type: 'button', class: 'vh-item', role: 'option', dataset: { rev: v.revision }, onclick: () => show(v.revision) },
    h('b', {}, new Date(v.updatedAt || v.savedAt).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).replace('.', '')),
    h('span', {}, `${authorName(v.updatedBy)} · ${v.spokenWords ? `${clock(v.estimatedSeconds)} de fala` : 'vazio'}`))));
  show(versions[0].revision);
}

export function scriptsPage({ go, openEditor }) {
  let list = null, folders = [], query = '', doc = null, folderOpen = null, dirty = false, saving = false, saveTimer = null, conflict = null, stamp = null, loadError = null;
  let namingFolder = null, suppressClick = false, briefTimer = null, pendingBrief = null;
  // editor novo: uma instância para a página; cada texto aberto guarda o próprio estado (com o desfazer)
  let writer = null, writerDoc = null, editorApi = null, zen = false;
  const writerStates = new Map(), hooks = {};
  let look = readLook();
  async function ensureWriter() {
    if (writer) return writer;
    const mod = await loadWriterModule();
    if (!mod || writer) return writer;
    writer = mod.createWriter({
      text: '', kind: 'script', settings: look,
      speechSeconds: speechSeconds,
      onChange: t => hooks.change?.(t),
      onCursor: info => hooks.cursor?.(info),
      onSave: () => { flush(); },
      onOpenLink: url => desktopOpenExternal(url),
      onEscape: () => { if (zen) { setZen(false); return true; } return false; }
    });
    return writer;
  }
  function setZen(on) {
    zen = !!on;
    wrap.classList.toggle('zen', zen);
    document.body.classList.toggle('writer-zen', zen);
    if (doc) renderMain({ keepFocus: true });
  }
  window.addEventListener('hashchange', () => { if (zen && !location.hash.startsWith('#/scripts')) setZen(false); });
  /** Aparência do texto: fonte, tamanho, largura e modos de escrita (guardado neste computador). */
  function openLook(anchor) {
    document.querySelector('.sc-look')?.remove();
    const seg = (items, value, pick) => h('div', { class: 'seg sc-look-seg' }, items.map(([v, label, cls]) => h('button', { type: 'button', class: `seg-btn${v === value ? ' on' : ''}${cls ? ` ${cls}` : ''}`, 'aria-pressed': String(v === value), onclick: () => pick(v) }, label)));
    const toggle = (key, label, hintText) => h('label', { class: 'sc-look-row exp-switch', title: hintText }, h('span', {}, label),
      h('input', { type: 'checkbox', checked: !!writer.settings()[key], onchange: e => set({ [key]: e.target.checked }) }));
    const set = patch => { look = writer.setSettings(patch); try { localStorage.setItem(LOOK_KEY, JSON.stringify(look)); } catch {} draw(); };
    const panel = h('div', { class: 'menu sc-look', role: 'dialog', 'aria-label': 'Aparência do texto' });
    function draw() {
      const c = writer.settings();
      put(panel,
        seg([['serif', 'Serifada', 'f-serif'], ['sans', 'Sem serifa', 'f-sans'], ['mono', 'Mono', 'f-mono']], c.font, v => set({ font: v })),
        h('div', { class: 'sc-look-row' }, h('span', {}, 'Tamanho'), h('span', { class: 'sc-look-step' },
          h('button', { type: 'button', class: 'ib', 'aria-label': 'Menor', onclick: () => set({ size: Math.max(13, c.size - 1) }) }, 'A−'), h('b', {}, String(c.size)),
          h('button', { type: 'button', class: 'ib', 'aria-label': 'Maior', onclick: () => set({ size: Math.min(28, c.size + 1) }) }, 'A+'))),
        h('div', { class: 'sc-look-row' }, h('span', {}, 'Largura'), seg([['narrow', 'Estreita'], ['normal', 'Normal'], ['wide', 'Larga']], c.width, v => set({ width: v }))),
        h('hr'),
        toggle('focus', 'Modo foco', 'Só o parágrafo em que você está fica nítido'),
        toggle('typewriter', 'Máquina de escrever', 'A linha em que você escreve fica sempre no meio da tela'),
        toggle('smart', 'Aspas e travessão', 'Troca " por “ ”, -- por — e ... por …'));
    }
    draw();
    document.body.append(panel);
    const r = anchor.getBoundingClientRect(), pr = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(8, Math.min(r.right - pr.width, window.innerWidth - pr.width - 8))}px`;
    panel.style.top = `${r.bottom + 6}px`;
    const off = e => { if (!panel.contains(e.target) && e.target !== anchor) { panel.remove(); document.removeEventListener('pointerdown', off, true); document.removeEventListener('keydown', esc, true); } };
    const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); panel.remove(); document.removeEventListener('pointerdown', off, true); document.removeEventListener('keydown', esc, true); writer.focus(); } };
    document.addEventListener('pointerdown', off, true);
    document.addEventListener('keydown', esc, true);
  }
  const fileName = t => (String(t || 'Sem título').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Sem título');
  /** Exporta o texto salvo: .md (como está) ou .txt (sem os símbolos de formatação). */
  async function exportDoc(format) {
    if (!(await flush())) return;
    const ext = format === 'txt' ? 'txt' : 'md';
    const name = `${fileName(doc.title)}.${ext}`;
    try {
      if (isTauriDesktop()) {
        const dest = await desktopPickPath({ mode: 'save', title: 'Exportar texto', defaultName: name, filters: [{ name: ext === 'md' ? 'Markdown' : 'Texto', extensions: [ext] }] });
        if (!dest) return;
        const r = await api('/organizer/export', { json: { script: doc.id, format: ext, path: dest } });
        toast(`Exportado: ${r.path.split(/[\\/]/).pop()}`);
        return;
      }
      const mk = MK();
      const content = ext === 'txt' ? `${doc.title}\n\n${mk ? mk.plainText(doc.body) : doc.body}` : doc.body;
      const a = h('a', { href: URL.createObjectURL(new Blob([content], { type: ext === 'md' ? 'text/markdown' : 'text/plain' })), download: name });
      document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (err) { fail(err); }
  }
  /** Imprimir ou salvar em PDF: o texto formatado numa página limpa (o diálogo do sistema oferece "Salvar como PDF"). */
  async function printDoc() {
    await flush();
    const mk = MK();
    if (!mk) return toast('Não foi possível preparar a impressão', true);
    const esc = mk.escapeHtml;
    const meta = kindOf(doc) === 'note' ? '' : `<p class="meta">${esc(clock(speechSeconds(doc.body)))} de fala</p>`;
    const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(doc.title)}</title><style>
@font-face { font-family: 'EB Garamond'; src: url('/core/fonts/EBGaramond-400.woff2') format('woff2'); font-weight: 400; }
@font-face { font-family: 'EB Garamond'; src: url('/core/fonts/EBGaramond-700.woff2') format('woff2'); font-weight: 700; }
@page { margin: 22mm 20mm; }
body { font: 12.5pt/1.55 'EB Garamond', Georgia, serif; color: #111; }
h1.title { font-size: 24pt; margin: 0 0 2pt; } .meta { color: #777; font: 9pt Inter, 'Segoe UI', sans-serif; margin: 0 0 18pt; }
h1, h2, h3 { break-after: avoid; } h1 { font-size: 17pt; margin: 18pt 0 4pt; } h2 { font-size: 14pt; margin: 14pt 0 3pt; } h3 { font-size: 12.5pt; margin: 10pt 0 2pt; }
p { margin: 0 0 8pt; orphans: 3; widows: 3; } blockquote { margin: 0 0 8pt; padding-left: 12pt; border-left: 2pt solid #bbb; font-style: italic; color: #333; }
.cue { font: 8.5pt Inter, 'Segoe UI', sans-serif; color: #666; background: #eee; border-radius: 3pt; padding: 0 4pt; }
mark { background: #f6e3b4; } code { font: 10pt Consolas, monospace; } hr { border: 0; border-top: 1px solid #ccc; margin: 14pt 0; }
li.task { list-style: none; margin-left: -14pt; } .box { display: inline-block; width: 9pt; height: 9pt; border: 1pt solid #555; border-radius: 2pt; margin-right: 5pt; font: 8pt sans-serif; text-align: center; line-height: 9pt; font-style: normal; }
li.done { color: #777; text-decoration: line-through; } a { color: inherit; }
</style></head><body><h1 class="title">${esc(doc.title)}</h1>${meta}${mk.toHtml(doc.body, { cues: 'show' })}</body></html>`;
    const frame = h('iframe', { class: 'sc-print', title: 'Impressão', 'aria-hidden': 'true' });
    frame.srcdoc = html;
    frame.onload = () => { setTimeout(() => { try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (err) { fail(err); } setTimeout(() => frame.remove(), 60000); }, 250); };
    document.body.append(frame);
  }
  /** Ctrl+P: pula para qualquer texto pelo título. */
  function openSwitcher() {
    if (!list?.length) return;
    document.querySelector('.sc-switch')?.remove();
    let picked = 0, shown = [];
    const input = h('input', { type: 'text', class: 'sc-switch-in', placeholder: 'Ir para…', 'aria-label': 'Ir para um texto' });
    const results = h('div', { class: 'sc-switch-list', role: 'listbox' });
    const box = h('div', { class: 'sc-switch', role: 'dialog', 'aria-label': 'Ir para um texto' }, h('div', { class: 'sc-switch-card' }, input, results));
    const close = () => { box.remove(); };
    const go = s => { close(); if (s) open(s.id); };
    const draw = () => {
      const q = fold(input.value);
      shown = list.filter(s => !q || fold(`${s.title} ${s.folderName || ''} ${s.tags.join(' ')}`).includes(q)).slice(0, 12);
      picked = Math.min(picked, Math.max(0, shown.length - 1));
      put(results, shown.length ? shown.map((s, i) => h('button', { type: 'button', class: `sc-switch-item${i === picked ? ' on' : ''}`, role: 'option', 'aria-selected': String(i === picked), onclick: () => go(s), onmousemove: () => { if (picked !== i) { picked = i; draw(); } } },
        iconEl(kindOf(s) === 'note' ? 'edit' : 'doc', 13), h('span', {}, s.title || 'Sem título'), s.folderName ? h('small', {}, s.folderName) : null)) : h('div', { class: 'sc-none muted' }, 'Nada encontrado.'));
    };
    input.addEventListener('input', () => { picked = 0; draw(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); picked = Math.min(shown.length - 1, picked + 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); picked = Math.max(0, picked - 1); draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); go(shown[picked]); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); editorApi?.focus(); }
    });
    box.addEventListener('pointerdown', e => { if (e.target === box) close(); });
    document.body.append(box);
    draw(); input.focus();
  }
  const collapsed = new Set((() => { try { return JSON.parse(lsGet('cs.scripts.collapsed', '[]')); } catch { return []; } })());
  const tree = h('div', { class: 'sc-items', role: 'tree', 'aria-label': 'Pastas e textos' });
  const editHost = h('section', { class: 'sc-edit' });
  const status = h('span', { class: 'sc-state muted', 'aria-live': 'polite' });
  const search = searchBox({ placeholder: 'Buscar', 'aria-label': 'Buscar texto', oninput: e => { query = fold(e.target.value); renderSide(); } });
  const filePick = h('input', { type: 'file', accept: '.txt,.md,.markdown,text/plain,text/markdown', multiple: true, hidden: true });
  const side = h('aside', { class: 'sc-side' },
    h('header', { class: 'pg-head' }, h('h1', {}, 'Textos'),
      hint(() => h('div', { class: 'sc-help' },
        h('p', {}, 'Roteiros mostram o tempo de fala e vão para o teleprompter e o vídeo; notas são texto livre. Tudo é salvo sozinho, e o briefing da pasta vale para você e para o agente.'),
        h('p', {}, 'Digite ', h('code', {}, '/'), ' para seções, listas e marcações de cena. ', h('code', {}, '[marcação]'), ' não conta como fala. Ctrl+P procura um texto pelo título.')), 'Textos'),
      h('span', { class: 'sp' }),
      h('button', { type: 'button', class: 'btn ghost icon', title: 'Nova pasta', 'aria-label': 'Nova pasta', html: icon('folderplus', 15), onclick: () => { namingFolder = 'new'; renderSide(); } }),
      h('button', { type: 'button', class: 'btn primary icon', title: 'Novo texto', 'aria-label': 'Novo texto', html: icon('plus', 15), onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, [
        { label: 'Roteiro', icon: 'mic', kbd: 'Ctrl+Alt+N', action: () => create({ folder: currentFolderId() }) },
        { label: 'Nota', icon: 'edit', action: () => create({ folder: currentFolderId(), kind: 'note' }) }]); } })),
    search, tree, filePick);
  const dropVeil = h('div', { class: 'pg-drop sc-drop', hidden: true }, h('div', {}, iconEl('upload', 28), h('b', {}, 'Solte para importar'), h('span', {}, 'Arquivos .md e .txt viram roteiros')));
  const wrap = h('div', { class: 'sc' }, side, editHost, dropVeil);
  const el = h('div', { class: 'pg pg-scripts' }, wrap);

  const setStatus = t => { status.textContent = t; };
  const showSide = on => wrap.classList.toggle('show-list', on);
  const folderOf = id => folders.find(f => f.id === id) || null;
  const currentFolderId = () => folderOpen || doc?.folderId || null;
  const setHash = rest => { const target = `#/scripts${rest ? `/${rest}` : ''}`; if (location.hash !== target) history.replaceState(null, '', target); };
  const targetOf = s => s.targetSeconds || null;

  async function refresh() {
    try { const [l, f] = await Promise.all([docs('list'), docs('folders')]); list = l.scripts; folders = f.folders; loadError = null; }
    catch (err) { loadError = cleanUiErrorMessage(err); }
    renderSide();
  }

  /* ── gravação automática ── */
  async function flush({ force = false } = {}) {
    clearTimeout(saveTimer); saveTimer = null;
    if (!doc || !dirty || saving) return !conflict;
    saving = true; setStatus('Salvando…');
    const sent = { title: doc.title.trim() || 'Sem título', body: doc.body, tags: doc.tags };
    try {
      const r = await docs('update', { script: doc.id, ...sent, baseRevision: force && conflict ? conflict.revision : doc.revision, keepPrevious: force && conflict ? true : undefined });
      doc.revision = r.script.revision; doc.updatedAt = r.script.updatedAt;
      dirty = doc.body !== sent.body || (doc.title.trim() || 'Sem título') !== sent.title; // digitou enquanto gravava?
      conflict = null;
      const item = list?.find(s => s.id === doc.id);
      if (item) Object.assign(item, { title: r.script.title, excerpt: spokenText(r.script.body).replace(/\s+/g, ' ').slice(0, 180), words: r.script.words, spokenWords: r.script.spokenWords, estimatedSeconds: r.script.estimatedSeconds, updatedAt: r.script.updatedAt, revision: r.script.revision, tags: r.script.tags });
      setStatus(dirty ? '' : 'Salvo'); renderSide(); renderConflict();
      if (dirty) schedule();
      return true;
    } catch (err) {
      if (err.data?.code === 'SCRIPT_CONFLICT') {
        try { const remote = await docs('get', { script: doc.id }); conflict = { revision: remote.revision, by: remote.updatedBy, remote }; } catch { conflict = { revision: err.data.currentRevision, by: null, remote: null }; }
        setStatus('Não salvo'); renderConflict();
      } else { setStatus('Não salvo'); fail(err); }
      return false;
    } finally { saving = false; }
  }
  const schedule = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => flush(), 900); };
  const touch = () => { dirty = true; setStatus(''); schedule(); };

  /* ── navegação ── */
  async function open(id) {
    if (doc?.id === id && !folderOpen) { showSide(false); return; }
    await flush();
    await ensureWriter();
    try { doc = await docs('get', { script: id }); }
    catch (err) { doc = null; fail(err); }
    folderOpen = null; dirty = false; conflict = null; setStatus('');
    if (doc?.folderId && collapsed.delete(doc.folderId)) lsSet('cs.scripts.collapsed', JSON.stringify([...collapsed]));
    showSide(!doc);
    renderSide(); renderMain();
    setHash(doc ? doc.id : '');
  }
  async function openFolder(id) {
    await flush();
    if (!folderOf(id)) return;
    doc = null; folderOpen = id; dirty = false; conflict = null;
    if (collapsed.delete(id)) lsSet('cs.scripts.collapsed', JSON.stringify([...collapsed]));
    showSide(false);
    renderSide(); renderMain();
    setHash(`folder/${id}`);
  }
  async function create(input = {}) {
    await flush();
    try {
      const r = await docs('create', { title: input.title || 'Sem título', body: input.body || '', tags: input.tags || [], kind: input.kind || 'script', ...(input.folder ? { folder: input.folder } : {}) });
      await refresh(); await open(r.script.id);
      requestAnimationFrame(() => { const t = editHost.querySelector('.sc-title'); t?.focus(); if (!input.title) t?.select(); });
    } catch (err) { fail(err); }
  }
  async function importFiles(files, folderId) {
    const texts = files.filter(f => /\.(txt|md|markdown)$/i.test(f.name) || /^text\//.test(f.type));
    if (!texts.length) return toast('Solte arquivos .txt ou .md', true);
    let made = 0, lastId = null;
    for (const file of texts) {
      if (file.size > 500000) { toast(`“${file.name}” é grande demais para um roteiro`, true); continue; }
      try { const r = await docs('create', { title: file.name.replace(/\.[^.]+$/, ''), body: (await file.text()).replace(/^﻿/, ''), ...(folderId ? { folder: folderId } : {}) }); made += 1; lastId = r.script.id; }
      catch (err) { fail(err); }
    }
    if (!made) return;
    await refresh();
    toast(made === 1 ? 'Roteiro importado' : `${made} roteiros importados`);
    if (made === 1) open(lastId);
  }
  function undoToast(text, undo) {
    const node = h('div', { class: 'sc-undo', role: 'status' }, h('span', {}, text), h('button', { type: 'button', class: 'btn sm', onclick: async () => { node.remove(); try { await undo(); } catch (err) { fail(err); } } }, 'Desfazer'));
    document.querySelector('.sc-undo')?.remove();
    document.body.append(node);
    setTimeout(() => node.remove(), 7000);
  }
  function remove(target) {
    openConfirmModal({ title: `Excluir “${target.title}”?`, message: 'O roteiro sai da lista. Você pode desfazer logo em seguida.', danger: true, confirmLabel: 'Excluir',
      onConfirm: async () => {
        const wasOpen = doc?.id === target.id;
        if (wasOpen) { clearTimeout(saveTimer); dirty = false; }
        await docs('delete', { script: target.id, confirm: true });
        if (wasOpen) { doc = null; setHash(target.folderId && folderOf(target.folderId) ? `folder/${target.folderId}` : ''); if (target.folderId && folderOf(target.folderId)) folderOpen = target.folderId; }
        await refresh(); renderMain(); if (wasOpen && !folderOpen) showSide(true);
        undoToast(`“${target.title}” excluído`, async () => { await docs('restore', { script: target.id }); await refresh(); await open(target.id); });
      } });
  }
  async function organize(script, patch, done) {
    try {
      const r = await docs('update', { script: script.id, ...patch });
      if (doc?.id === script.id) Object.assign(doc, { folderId: r.script.folderId, folderName: r.script.folderName, folderBrief: r.script.folderBrief, pinned: r.script.pinned, kind: r.script.kind, targetSeconds: r.script.targetSeconds, targetSource: r.script.targetSource, revision: r.script.revision });
      await refresh(); renderMain({ keepFocus: true });
      if (done) toast(done);
    } catch (err) { fail(err); }
  }
  const moveScript = (script, folderId) => { if ((script.folderId || null) === (folderId || null)) return; return organize(script, { folder: folderId || null }, folderId ? `Movido para “${folderOf(folderId)?.name}”` : 'Tirado da pasta'); };
  async function makeVideo(format) {
    if (!(await flush())) return;
    try {
      const r = await docs('start-video', { script: doc.id, format });
      openEditor(r.projectId);
    } catch (err) { fail(err); }
  }
  async function addToBoard(script) {
    try { await kanban('add-card', { title: script.title, scriptId: script.id }); toast('Cartão criado no Quadro'); }
    catch (err) { fail(err); }
  }
  const moveItems = script => [
    ...folders.filter(f => f.id !== script.folderId).map(f => ({ label: f.name, icon: 'folder', action: () => moveScript(script, f.id) })),
    script.folderId ? { label: 'Sem pasta', icon: 'x', action: () => moveScript(script, null) } : null,
    folders.length ? '-' : null,
    { label: 'Nova pasta…', icon: 'folderplus', action: () => { namingFolder = { moving: script }; renderSide(); showSide(true); } }
  ];
  function scriptMenu(script, x, y) {
    openMenu(x, y, [
      { label: script.pinned ? 'Desafixar' : 'Fixar no topo', icon: 'pin', action: () => organize(script, { pinned: !script.pinned }) },
      { label: 'Mover para…', icon: 'folder', action: () => openMenu(x, y, moveItems(script)) },
      { label: 'Duplicar', icon: 'copy', action: async () => { const full = doc?.id === script.id ? doc : await docs('get', { script: script.id }).catch(() => null); if (full) create({ title: `${full.title} (cópia)`, body: full.body, tags: full.tags, folder: full.folderId, kind: kindOf(full) }); } },
      { label: 'Adicionar ao Quadro', icon: 'board', action: () => addToBoard(script) }, '-',
      { label: 'Excluir…', icon: 'trash', action: () => remove(script) }
    ]);
  }

  /* ── pastas ── */
  async function saveFolderName(name, target) {
    namingFolder = null;
    if (!name) return renderSide();
    try {
      if (target === 'new' || target?.moving) {
        const r = await docs('create-folder', { name });
        if (target?.moving) { await refresh(); await moveScript(target.moving, r.folder.id); }
        else { await refresh(); await openFolder(r.folder.id); }
      } else { await docs('update-folder', { folder: target, name }); await refresh(); renderMain({ keepFocus: true }); }
    } catch (err) { fail(err); renderSide(); }
  }
  function nameField(value, target) {
    let done = false;
    const commit = () => { if (done) return; done = true; saveFolderName(input.value.replace(/\s+/g, ' ').trim() === value ? '' : input.value.replace(/\s+/g, ' ').trim(), target); };
    const input = h('input', { type: 'text', class: 'field sc-folder-name', value, placeholder: 'Nome da pasta', maxLength: 80, 'aria-label': 'Nome da pasta',
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done = true; namingFolder = null; renderSide(); } }, onblur: commit });
    queueMicrotask(() => { input.focus(); input.select(); });
    return h('div', { class: 'sc-folder naming' }, iconEl('folder', 14), input);
  }
  function removeFolder(folder) {
    const n = folder.scriptCount;
    openConfirmModal({ title: `Excluir a pasta “${folder.name}”?`, message: n ? `${n} roteiro${n === 1 ? ' fica' : 's ficam'} sem pasta.` : 'A pasta está vazia.', danger: true, confirmLabel: 'Excluir pasta',
      checkboxLabel: n ? `Excluir também ${n === 1 ? 'o roteiro' : `os ${n} roteiros`}` : null,
      onConfirm: async ({ checked }) => {
        await docs('delete-folder', { folder: folder.id, confirm: true, deleteScripts: checked === true });
        if (folderOpen === folder.id) { folderOpen = null; setHash(''); showSide(true); }
        if (doc?.folderId === folder.id) { if (checked) { doc = null; setHash(''); showSide(true); } else Object.assign(doc, { folderId: null, folderName: null, folderBrief: null }); }
        await refresh(); renderMain();
      } });
  }
  function folderMenu(folder, x, y) {
    const i = folders.findIndex(f => f.id === folder.id);
    openMenu(x, y, [
      { label: 'Novo roteiro aqui', icon: 'plus', action: () => create({ folder: folder.id }) },
      { label: 'Importar .txt ou .md…', icon: 'upload', action: () => { pickInto = folder.id; filePick.click(); } }, '-',
      { label: 'Renomear', icon: 'edit', action: () => { namingFolder = folder.id; renderSide(); } },
      { label: 'Mover para cima', icon: 'chevron', disabled: i === 0, action: async () => { await docs('update-folder', { folder: folder.id, position: i - 1 }).catch(fail); refresh(); } },
      { label: 'Mover para baixo', icon: 'chevron', disabled: i === folders.length - 1, action: async () => { await docs('update-folder', { folder: folder.id, position: i + 1 }).catch(fail); refresh(); } }, '-',
      { label: 'Excluir pasta…', icon: 'trash', action: () => removeFolder(folder) }
    ]);
  }
  let pickInto = null;
  filePick.onchange = e => { const into = pickInto ?? currentFolderId(); pickInto = null; importFiles([...e.target.files], into); e.target.value = ''; };

  /* ── arrastar um roteiro para uma pasta (ponteiro) ── */
  function startDrag(e, script, itemEl) {
    if (e.button !== 0 || e.target.closest('.sc-item-more')) return;
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null, over = null;
    const move = ev => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        ghost = h('div', { class: 'sc-ghost' }, iconEl('doc', 13), script.title || 'Sem título');
        document.body.append(ghost); document.body.classList.add('kb-dragging'); itemEl.classList.add('dragging');
      }
      ev.preventDefault();
      ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 10}px)`;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-drop]');
      if (hit !== over) { over?.classList.remove('drop'); over = hit && (hit.dataset.drop || null) !== (script.folderId || null) && !(hit.dataset.drop === '' && !script.folderId) ? hit : null; over?.classList.add('drop'); }
    };
    const end = cancel => {
      window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true); window.removeEventListener('pointercancel', abort, true); window.removeEventListener('keydown', key, true);
      if (!ghost) return;
      ghost.remove(); document.body.classList.remove('kb-dragging'); itemEl.classList.remove('dragging'); over?.classList.remove('drop');
      suppressClick = true; setTimeout(() => { suppressClick = false; }, 0);
      if (!cancel && over) moveScript(script, over.dataset.drop || null);
    };
    const up = () => end(false), abort = () => end(true), key = ev => { if (ev.key === 'Escape' && ghost) { ev.preventDefault(); ev.stopPropagation(); end(true); } };
    window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true); window.addEventListener('pointercancel', abort, true); window.addEventListener('keydown', key, true);
  }

  /* ── lateral ── */
  function item(s, { rich = false } = {}) {
    const target = targetOf(s), over = target && s.estimatedSeconds > target * 1.1;
    const node = h('div', { class: `sc-item${doc?.id === s.id ? ' on' : ''}${rich ? ' rich' : ''}`, role: 'treeitem', tabindex: 0, 'aria-selected': doc?.id === s.id ? 'true' : 'false', dataset: { script: s.id },
      onclick: () => { if (!suppressClick) open(s.id); },
      onkeydown: e => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(s.id); } else if (e.key === 'Delete') { e.preventDefault(); remove(s); } },
      oncontextmenu: e => { e.preventDefault(); scriptMenu(s, e.clientX, e.clientY); } },
      h('b', {}, s.pinned ? h('span', { class: 'sc-pin', title: 'Fixado', html: icon('pin', 11) }) : null, h('span', {}, s.title || 'Sem título')),
      rich && s.excerpt ? h('span', { class: 'sc-excerpt' }, s.excerpt) : null,
      h('small', { class: over && kindOf(s) === 'script' ? 'over' : '' }, [kindOf(s) === 'note' ? (s.words ? `Nota · ${s.words.toLocaleString('pt-BR')} palavra${s.words === 1 ? '' : 's'}` : 'Nota vazia') : s.spokenWords ? (target ? `${clock(s.estimatedSeconds)} de ${clock(target)}` : clock(s.estimatedSeconds)) : 'Vazio', ago(s.updatedAt), s.projectTitle ? 'com vídeo' : null, rich && query && s.folderName ? s.folderName : null].filter(Boolean).join(' · ')),
      h('button', { type: 'button', class: 'ib sc-item-more', title: 'Ações', 'aria-label': `Ações de ${s.title}`, html: icon('more', 14), onclick: e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); scriptMenu(s, r.left, r.bottom + 4); } }));
    node.addEventListener('pointerdown', e => startDrag(e, s, node));
    return node;
  }
  const group = (label, children, attrs = {}) => h('div', { class: 'sc-group', role: 'group', 'aria-label': label, ...attrs }, h('div', { class: 'sc-group-head' }, label), children);
  function folderRow(f) {
    if (namingFolder === f.id) return nameField(f.name, f.id);
    const open_ = !collapsed.has(f.id), mine = list.filter(s => s.folderId === f.id);
    const toggle = e => { e.stopPropagation(); if (open_) collapsed.add(f.id); else collapsed.delete(f.id); lsSet('cs.scripts.collapsed', JSON.stringify([...collapsed])); renderSide(); };
    return [
      h('div', { class: `sc-folder${folderOpen === f.id ? ' on' : ''}`, role: 'treeitem', tabindex: 0, 'aria-expanded': String(open_), dataset: { drop: f.id }, title: f.name,
        onclick: () => openFolder(f.id), ondblclick: () => { namingFolder = f.id; renderSide(); },
        onkeydown: e => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter') { e.preventDefault(); openFolder(f.id); } else if (e.key === 'ArrowRight' && !open_) toggle(e); else if (e.key === 'ArrowLeft' && open_) toggle(e); else if (e.key === 'F2') { namingFolder = f.id; renderSide(); } },
        oncontextmenu: e => { e.preventDefault(); folderMenu(f, e.clientX, e.clientY); } },
        h('button', { type: 'button', class: `sc-chev${open_ ? ' open' : ''}`, tabindex: -1, 'aria-label': open_ ? 'Recolher' : 'Expandir', html: icon('right', 12), onclick: toggle }),
        iconEl('folder', 14), h('span', { class: 'sc-folder-label' }, f.name), h('span', { class: 'kb-count' }, String(mine.length)),
        h('span', { class: 'sc-folder-actions' },
          h('button', { type: 'button', class: 'ib', tabindex: -1, title: 'Novo roteiro nesta pasta', 'aria-label': `Novo roteiro em ${f.name}`, html: icon('plus', 13), onclick: e => { e.stopPropagation(); create({ folder: f.id }); } }),
          h('button', { type: 'button', class: 'ib', tabindex: -1, title: 'Ações da pasta', 'aria-label': `Ações da pasta ${f.name}`, html: icon('more', 13), onclick: e => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); folderMenu(f, r.left, r.bottom + 4); } }))),
      open_ ? h('div', { class: 'sc-children', role: 'group', dataset: { drop: f.id } }, mine.length ? mine.map(s => item(s)) : h('div', { class: 'sc-none muted' }, 'Vazia')) : null
    ];
  }
  function renderSide() {
    if (loadError && !list) return put(tree, h('div', { class: 'pg-empty' }, h('span', {}, loadError), btn('Tentar de novo', refresh, { cls: 'sm' })));
    if (!list) return put(tree, Array.from({ length: 4 }, () => h('div', { class: 'sc-item ghost' })));
    search.hidden = list.length < 6 && !query;
    if (query) {
      const shown = list.filter(s => fold(`${s.title} ${s.tags.join(' ')} ${s.excerpt} ${s.folderName || ''}`).includes(query));
      return put(tree, shown.length ? shown.map(s => item(s, { rich: true })) : h('div', { class: 'sc-none muted' }, 'Nada encontrado.'));
    }
    const pinned = list.filter(s => s.pinned), loose = list.filter(s => !s.folderId && !s.pinned);
    const naming = namingFolder === 'new' || namingFolder?.moving ? nameField('', namingFolder) : null;
    if (!list.length && !folders.length && !naming) return put(tree, h('div', { class: 'sc-none muted' }, 'Nenhum texto ainda.'));
    put(tree,
      pinned.length ? group('Fixados', pinned.map(s => item(s))) : null,
      folders.length || naming ? group('Pastas', [folders.map(folderRow), naming]) : null,
      folders.length || pinned.length ? (loose.length || folders.length ? group('Sem pasta', loose.length ? loose.map(s => item(s)) : h('div', { class: 'sc-none muted' }, 'Arraste um roteiro para cá.'), { dataset: { drop: '' } }) : null) : loose.map(s => item(s, { rich: true })));
  }
  // arquivos de texto soltos em QUALQUER ponto da página viram roteiros: sobre uma pasta da lista, entram nela;
  // em outro lugar, vão para a pasta aberta. A lista continua visível para dar para mirar numa pasta.
  {
    const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
    let depth = 0, target = null;
    const aim = next => { if (next === target) return; target?.classList.remove('drop'); target = next; target?.classList.add('drop'); };
    const stop = () => { depth = 0; dropVeil.hidden = true; side.classList.remove('file-over'); aim(null); };
    el.addEventListener('dragenter', e => { if (!hasFiles(e)) return; depth++; dropVeil.style.left = `${side.offsetWidth + 12}px`; dropVeil.hidden = false; side.classList.add('file-over'); });
    el.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; aim(e.target.closest?.('[data-drop]') || null); });
    el.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) stop(); });
    el.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      const folder = e.target.closest?.('[data-drop]')?.dataset.drop;
      stop();
      importFiles([...e.dataTransfer.files], folder !== undefined ? folder || null : currentFolderId());
    });
  }

  /* ── página da pasta ── */
  function renderFolder(f) {
    const mine = list.filter(s => s.folderId === f.id), seconds = mine.reduce((n, s) => n + s.estimatedSeconds, 0);
    const saved = h('span', { class: 'sc-state muted' });
    const name = h('input', { type: 'text', class: 'sc-title', value: f.name, maxLength: 80, 'aria-label': 'Nome da pasta',
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
      onchange: async e => { const v = e.target.value.replace(/\s+/g, ' ').trim(); if (!v || v === f.name) { e.target.value = f.name; return; } try { await docs('update-folder', { folder: f.id, name: v }); await refresh(); } catch (err) { fail(err); e.target.value = f.name; } } });
    const saveBrief = async value => { clearTimeout(briefTimer); briefTimer = null; pendingBrief = null; if (value === f.brief) return; saved.textContent = 'Salvando…'; try { const r = await docs('update-folder', { folder: f.id, brief: value }); f.brief = r.folder.brief; saved.textContent = 'Salvo'; } catch (err) { saved.textContent = ''; fail(err); } };
    const brief = h('textarea', { class: 'field sc-brief', value: f.brief, rows: 5, maxLength: 8000, 'aria-label': 'Briefing da pasta', placeholder: 'Para quem são os vídeos, o tom, o formato, o que evitar…',
      oninput: e => { saved.textContent = ''; clearTimeout(briefTimer); const v = e.target.value; pendingBrief = () => saveBrief(v); briefTimer = setTimeout(pendingBrief, 800); }, onblur: e => saveBrief(e.target.value) });
    const setTarget = async v => { try { await docs('update-folder', { folder: f.id, targetSeconds: v }); await refresh(); renderMain(); } catch (err) { fail(err); } };
    const custom = f.targetSeconds && !TARGETS.includes(f.targetSeconds);
    put(editHost,
      h('div', { class: 'sc-bar' },
        h('button', { type: 'button', class: 'ib sc-back', title: 'Todos os roteiros', 'aria-label': 'Todos os roteiros', html: icon('back', 15), onclick: () => showSide(true) }),
        saved, h('span', { class: 'sp' }),
        btn('Novo roteiro', () => create({ folder: f.id }), { cls: 'primary', ic: 'plus' }),
        h('button', { type: 'button', class: 'ib', title: 'Ações da pasta', 'aria-label': 'Ações da pasta', html: icon('more', 15), onclick: e => { const r = e.currentTarget.getBoundingClientRect(); folderMenu(f, r.right - 200, r.bottom + 4); } })),
      h('div', { class: 'sc-page sc-folder-page' },
        h('div', { class: 'sc-folder-head' }, h('span', { class: 'sc-folder-mark' }, iconEl('folder', 20)), name),
        h('div', { class: 'sc-sub' }, h('span', { class: 'sc-meta muted' }, mine.length ? `${mine.length} roteiro${mine.length === 1 ? '' : 's'} · ${clock(seconds)} de fala` : 'Nenhum roteiro ainda')),
        h('div', { class: 'pn-field' }, h('span', { class: 'sc-label' }, 'Briefing', hint('Vale para todos os roteiros desta pasta. O agente lê o briefing antes de escrever ou editar um roteiro daqui.', 'Briefing')), brief),
        h('div', { class: 'pn-field' }, h('span', { class: 'sc-label' }, 'Duração de cada vídeo', hint('Meta de tempo de fala para os roteiros da pasta. Cada roteiro mostra o quanto falta ou passou, e o agente escreve para caber.', 'Duração')),
          h('div', { class: 'seg sc-targets' }, [null, ...TARGETS.slice(1, 6)].map(v => h('button', { type: 'button', class: `seg-btn${(f.targetSeconds || null) === v ? ' on' : ''}`, 'aria-pressed': String((f.targetSeconds || null) === v), onclick: () => setTarget(v) }, v ? clock(v) : 'Livre')),
            custom ? h('button', { type: 'button', class: 'seg-btn on', 'aria-pressed': 'true' }, clock(f.targetSeconds)) : null)),
        mine.length ? h('div', { class: 'sc-folder-list' }, mine.map(s => item(s, { rich: true }))) : null));
  }

  /* ── editor ── */
  const conflictHost = h('div', { class: 'sc-conflict' });
  function renderConflict() {
    if (!conflict) return put(conflictHost);
    put(conflictHost, h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' },
      h('b', {}, authorName(conflict.by) !== 'Você' ? `${authorName(conflict.by)} alterou este roteiro enquanto você editava` : 'Este roteiro foi alterado em outro lugar'),
      h('div', { class: 'row' },
        btn('Ficar com a minha versão', () => flush({ force: true }), { cls: 'sm' }),
        btn('Usar a outra versão', () => { if (conflict.remote) { doc = conflict.remote; dirty = false; conflict = null; setStatus(''); renderMain(); refresh(); } }, { cls: 'sm', disabled: !conflict.remote })))));
  }
  function renderEditor() {
    const note = kindOf(doc) === 'note';
    const meta = h('span', { class: 'sc-meta muted', 'aria-live': 'off' });
    const goal = h('button', { type: 'button', class: 'sc-goal', hidden: note, onclick: e => {
      const r = e.currentTarget.getBoundingClientRect(), inherited = doc.targetSource === 'folder';
      openMenu(r.left, r.bottom + 4, [
        ...TARGETS.map(v => ({ label: clock(v), icon: doc.targetSeconds === v && !inherited ? 'check' : '', action: () => organize(doc, { targetSeconds: v }) })), '-',
        { label: doc.folderId && folderOf(doc.folderId)?.targetSeconds ? `Usar a da pasta (${clock(folderOf(doc.folderId).targetSeconds)})` : 'Sem meta', icon: !doc.targetSeconds || inherited ? 'check' : '', action: () => organize(doc, { targetSeconds: null }) }
      ]);
    } });
    const kindBtn = h('button', { type: 'button', class: `sc-kind${note ? ' note' : ''}`, title: 'Tipo de texto', onclick: e => {
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(r.left, r.bottom + 4, [
        { label: 'Roteiro — fala, tempo e teleprompter', icon: note ? '' : 'check', action: () => { if (note) organize(doc, { kind: 'script' }, 'Agora é um roteiro'); } },
        { label: 'Nota — texto livre', icon: note ? 'check' : '', action: () => { if (!note) organize(doc, { kind: 'note' }, 'Agora é uma nota'); } }
      ]);
    } }, iconEl(note ? 'edit' : 'mic', 12), h('span', {}, note ? 'Nota' : 'Roteiro'));
    const rail = h('nav', { class: 'sc-outline', 'aria-label': 'Seções' });
    let sections = [];
    const secBtn = h('button', { type: 'button', class: 'ib sc-sec-btn', title: 'Seções', 'aria-label': 'Seções', hidden: true, html: icon('layers', 15), onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, sections.map(x => ({ label: x.title || 'Início', kbd: note ? '' : clock(x.seconds), action: () => { surface.scrollTo(x.offset); drawOutline(); } }))); } });
    const drawMeta = () => {
      const sel = surface.selected();
      if (sel && sel.trim()) {
        const w = countWords(sel);
        meta.textContent = note ? `${w.toLocaleString('pt-BR')} de ${countWords(doc.body).toLocaleString('pt-BR')} palavras selecionadas` : `${w.toLocaleString('pt-BR')} palavra${w === 1 ? '' : 's'} selecionada${w === 1 ? '' : 's'} · ${clock(speechSeconds(sel))} de fala`;
      } else {
        const words = countWords(doc.body), chars = doc.body.length;
        meta.textContent = !words ? 'Sem texto ainda'
          : note ? `${words.toLocaleString('pt-BR')} palavra${words === 1 ? '' : 's'} · ${chars.toLocaleString('pt-BR')} caracteres · ${Math.max(1, Math.round(words / 230))} min de leitura`
            : `${words.toLocaleString('pt-BR')} palavra${words === 1 ? '' : 's'} · ${clock(speechSeconds(doc.body))} de fala`;
      }
      if (note) return;
      const seconds = speechSeconds(doc.body), target = doc.targetSeconds;
      const ratio = target ? seconds / target : 0;
      goal.className = `sc-goal${target ? (ratio > 1.1 ? ' over' : ratio >= .85 ? ' near' : '') : ' unset'}`;
      goal.title = target ? `Meta de duração${doc.targetSource === 'folder' ? ' (da pasta)' : ''}: ${clock(target)}` : 'Definir uma meta de duração';
      put(goal, iconEl('target', 12), target ? h('span', {}, `meta ${clock(target)}`) : null, target ? h('i', {}, h('i', { style: { width: `${Math.min(100, ratio * 100)}%` } })) : null);
    };
    // sumário: clique leva à seção; arrastar reordena as seções no texto
    const drawOutline = () => {
      sections = outline(doc.body);
      rail.hidden = !sections.length; secBtn.hidden = !sections.length;
      const caret = surface.caret();
      let active = -1; sections.forEach((s, i) => { if (s.offset <= caret) active = i; });
      put(rail, sections.map((s, i) => {
        const b = h('button', { type: 'button', class: `sc-sec l${s.level}${i === active ? ' on' : ''}`, title: s.title ? `${s.title}${surface.canMove ? '\nArraste para reordenar' : ''}` : 'Início', dataset: { i: String(i) },
          onclick: () => { if (dragSec?.moved) return; surface.scrollTo(s.offset); drawOutline(); } },
          h('span', {}, s.title || 'Início'), note ? null : h('small', {}, clock(s.seconds)));
        if (surface.canMove && s.level) b.addEventListener('pointerdown', ev => startSectionDrag(ev, i));
        return b;
      }));
    };
    let dragSec = null;
    const sectionEnd = i => { const s = sections[i]; const next = sections.slice(i + 1).find(x => x.level && x.level <= s.level); return next ? next.offset : doc.body.length; };
    function startSectionDrag(ev, i) {
      if (ev.button !== 0) return;
      const y0 = ev.clientY;
      dragSec = { i, moved: false, over: null };
      const items = [...rail.querySelectorAll('.sc-sec')];
      const move = e => {
        if (!dragSec.moved && Math.abs(e.clientY - y0) < 5) return;
        dragSec.moved = true; rail.classList.add('dragging'); items[i].classList.add('dragging');
        let over = null;
        for (const it of items) { const r = it.getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { over = Number(it.dataset.i); break; } }
        dragSec.over = over ?? sections.length;
        items.forEach(it => it.classList.toggle('drop-before', Number(it.dataset.i) === dragSec.over));
        rail.classList.toggle('drop-end', dragSec.over === sections.length);
      };
      const up = () => {
        window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true);
        rail.classList.remove('dragging', 'drop-end'); items.forEach(it => it.classList.remove('dragging', 'drop-before'));
        const d = dragSec; setTimeout(() => { dragSec = null; }, 0);
        if (!d.moved || d.over === null) return;
        const from = sections[d.i].offset, to = sectionEnd(d.i);
        const at = d.over >= sections.length ? doc.body.length : sections[d.over].offset;
        if (at >= from && at <= to) return;
        surface.moveBlock(from, to, at);
        toast('Seção movida · Ctrl+Z desfaz');
      };
      window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true);
    }
    const starters = h('div', { class: 'sc-starters', role: 'group', 'aria-label': 'Começar com um modelo' });
    const drawStarters = () => {
      const show = !doc.body.trim();
      starters.hidden = !show;
      if (!show || starters.childElementCount) return;
      put(starters, h('span', { class: 'sc-starters-label' }, 'Começar com'), STARTERS.map(t => h('button', { type: 'button', class: 'sc-starter', title: t.hint, onclick: () => applyStarter(t) }, iconEl(t.icon, 13), t.label)));
    };
    async function applyStarter(t) {
      if (doc.body.trim()) return;
      const patch = {};
      if ((t.kind || 'script') !== kindOf(doc)) patch.kind = t.kind || 'script';
      if (t.target && !doc.targetSeconds) patch.targetSeconds = t.target;
      if (Object.keys(patch).length) { await flush(); await organize(doc, patch); }
      surface.replaceAll(t.body);
      if (!doc.title.trim() || doc.title === 'Sem título') { doc.title = t.title || doc.title; titleEl.value = doc.title; touch(); }
    }

    const titleEl = h('input', { type: 'text', class: 'sc-title', value: doc.title, placeholder: 'Título', maxLength: 200, 'aria-label': 'Título',
      oninput: e => { doc.title = e.target.value; touch(); }, onkeydown: e => { if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); surface.focus(); } } });
    const surface = writer ? writerSurface() : textareaSurface();
    const hooksFor = { meta: drawMeta, outline: drawOutline, starters: drawStarters };
    function writerSurface() {
      if (writerDoc !== doc.id) {
        if (writerDoc) writerStates.set(writerDoc, writer.saveState());
        writer.load(doc.body, kindOf(doc), writerStates.get(doc.id));
        writerDoc = doc.id;
      } else {
        if (writer.getText() !== doc.body) writer.setText(doc.body);
        writer.setKind(kindOf(doc));
      }
      let sel = '';
      hooks.change = t => { doc.body = t; hooksFor.meta(); hooksFor.outline(); hooksFor.starters(); touch(); };
      hooks.cursor = info => { const was = sel; sel = info.selected; if (was || sel) hooksFor.meta(); hooksFor.outline(); };
      return {
        el: h('div', { class: 'sc-write wr-host' }, writer.dom),
        canMove: true,
        caret: () => writer.selection().head,
        selected: () => sel,
        focus: () => writer.focus(),
        scrollTo: o => writer.scrollToOffset(o),
        run: cmd => writer.run(cmd),
        moveBlock: (a, b, at) => writer.moveBlock(a, b, at),
        replaceAll: t => { writer.view.dispatch({ changes: { from: 0, to: writer.view.state.doc.length, insert: t }, selection: { anchor: 0 }, userEvent: 'input' }); writer.focus(); }
      };
    }
    // Sem o editor novo (falhou ao carregar): o campo de texto de antes, com títulos e marcações coloridos por trás.
    function textareaSurface() {
      const marks = h('div', { class: 'sc-marks', 'aria-hidden': 'true' });
      const text = h('textarea', { class: 'sc-body', value: doc.body, placeholder: 'Comece a escrever…', spellcheck: true, 'aria-label': 'Texto',
        oninput: e => { doc.body = e.target.value; paintMarks(); drawMeta(); drawOutline(); drawStarters(); touch(); },
        onscroll: e => { marks.scrollTop = e.target.scrollTop; },
        onkeyup: () => drawOutline(), onclick: () => drawOutline(), onselect: () => drawMeta(),
        onkeydown: e => {
          if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.ctrlKey) { e.preventDefault(); typeInto(text, '    '); }
          else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flush(); }
        } });
      const el = h('div', { class: 'sc-write' }, marks, text);
      function paintMarks() {
        const plain = doc.body.length > 80000;
        el.classList.toggle('plain', plain);
        if (plain) return;
        const parts = [], lines = doc.body.split('\n');
        lines.forEach((line, i) => {
          if (HEADING.test(line)) parts.push(h('span', { class: 'hd' }, line));
          else for (const part of line.split(/(\[[^\]\n]*\])/)) { if (part) parts.push(/^\[[^\]]*\]$/.test(part) ? h('span', { class: 'cue' }, part) : part); }
          if (i < lines.length - 1) parts.push('\n');
        });
        parts.push('\n​');
        put(marks, parts);
        marks.scrollTop = text.scrollTop;
      }
      paintMarks();
      return {
        el, canMove: false,
        caret: () => text.selectionStart ?? 0,
        selected: () => text.value.slice(text.selectionStart, text.selectionEnd),
        focus: () => text.focus(),
        scrollTo: o => scrollToOffset(text, o),
        run: cmd => {
          if (cmd === 'h1') { const s = text.selectionStart, before = text.value.slice(0, s); typeInto(text, `${!before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'}# `); }
          else if (cmd === 'cue') { const s = text.selectionStart, picked = text.value.slice(s, text.selectionEnd); typeInto(text, `[${picked}]`, picked ? s + picked.length + 2 : s + 1); }
          else text.focus();
        },
        moveBlock: () => {},
        replaceAll: t => { text.focus(); text.select(); typeInto(text, t, 0); }
      };
    }

    const tagsHost = h('div', { class: 'kc-labels sc-tags' });
    const drawTags = () => put(tagsHost, doc.tags.map(t => labelEl(t, () => { doc.tags = doc.tags.filter(x => x !== t); drawTags(); touch(); })),
      h('input', { type: 'text', class: 'field kc-chip-in', placeholder: doc.tags.length ? 'Outra…' : 'Etiqueta', maxLength: 40, 'aria-label': 'Nova etiqueta',
        onkeydown: e => {
          if ((e.key === 'Enter' || e.key === ',') && e.target.value.trim()) { e.preventDefault(); const v = e.target.value.trim(); if (!doc.tags.some(x => fold(x) === fold(v))) doc.tags = [...doc.tags, v]; drawTags(); touch(); tagsHost.querySelector('input')?.focus(); }
          else if (e.key === 'Backspace' && !e.target.value && doc.tags.length) { doc.tags = doc.tags.slice(0, -1); drawTags(); touch(); tagsHost.querySelector('input')?.focus(); }
        } }));
    const crumb = doc.folderId
      ? h('button', { type: 'button', class: 'sc-crumb', title: 'Abrir a pasta', onclick: () => openFolder(doc.folderId) }, iconEl('folder', 13), h('span', {}, doc.folderName), iconEl('right', 11))
      : h('button', { type: 'button', class: 'sc-crumb unset', title: 'Colocar numa pasta', onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, moveItems(doc)); } }, iconEl('folder', 13), h('span', {}, 'Sem pasta'));
    const videoBtn = note ? null : doc.projectId
      ? btn('Abrir vídeo', async () => { if (await flush()) openEditor(doc.projectId); }, { ic: 'film', title: doc.projectTitle || null })
      : h('button', { type: 'button', class: 'btn', title: 'Cria um projeto de vídeo ligado a este roteiro', onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, FORMATS.map(([value, label]) => ({ label: `${label} · ${value}`, icon: 'film', action: () => makeVideo(value) }))); } }, iconEl('film', 14), h('span', {}, 'Criar vídeo'));
    const tool = (ic, label, fn, extra = {}) => h('button', { type: 'button', class: 'ib', title: label, 'aria-label': label, html: icon(ic, 15), onclick: fn, ...extra });
    const textMenu = e => {
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(r.right - 230, r.bottom + 4, [
        { label: 'Buscar e substituir', icon: 'search', kbd: 'Ctrl+F', disabled: !writer, action: () => surface.run('find') },
        { label: 'Copiar texto', icon: 'copy', action: () => copyText(doc.body, 'Texto copiado') },
        note ? null : { label: 'Copiar só a fala', icon: 'mic', action: () => copyText(spokenText(doc.body), 'Fala copiada') },
        { label: 'Exportar…', icon: 'export', action: () => openMenu(r.right - 230, r.bottom + 4, [
          { label: 'Markdown (.md)', icon: 'doc', action: () => exportDoc('md') },
          { label: 'Texto simples (.txt)', icon: 'doc', action: () => exportDoc('txt') },
          { label: 'PDF ou impressão', icon: 'download', action: () => printDoc() }
        ]) },
        { label: 'Histórico…', icon: 'history', action: async () => { await flush(); openHistory(doc, { onRestore: fresh => { doc = fresh; dirty = false; conflict = null; setStatus('Salvo'); renderMain(); refresh(); } }); } }, '-',
        { label: note ? 'Transformar em roteiro' : 'Transformar em nota', icon: note ? 'mic' : 'edit', action: () => organize(doc, { kind: note ? 'script' : 'note' }, note ? 'Agora é um roteiro' : 'Agora é uma nota') },
        { label: doc.pinned ? 'Desafixar' : 'Fixar no topo', icon: 'pin', action: () => organize(doc, { pinned: !doc.pinned }) },
        { label: 'Mover para…', icon: 'folder', action: () => openMenu(r.right - 230, r.bottom + 4, moveItems(doc)) },
        { label: 'Adicionar ao Quadro', icon: 'board', action: () => addToBoard(doc) },
        { label: 'Duplicar', icon: 'copy', action: async () => { await flush(); create({ title: `${doc.title} (cópia)`, body: doc.body, tags: doc.tags, folder: doc.folderId, kind: kindOf(doc) }); } },
        doc.projectId ? { label: 'Desligar do vídeo', icon: 'x', action: async () => { try { await flush(); const r2 = await docs('update', { script: doc.id, projectId: null }); doc.projectId = null; doc.projectTitle = null; doc.revision = r2.script.revision; renderMain(); refresh(); } catch (err) { fail(err); } } } : null, '-',
        { label: 'Excluir…', icon: 'trash', action: () => remove(doc) }
      ]);
    };
    drawMeta(); drawTags(); renderConflict(); drawStarters();
    put(editHost,
      h('div', { class: 'sc-bar' },
        h('button', { type: 'button', class: 'ib sc-back', title: 'Todos os textos', 'aria-label': 'Todos os textos', html: icon('back', 15), onclick: () => showSide(true) }),
        crumb, status, h('span', { class: 'sp' }),
        secBtn,
        tool('heading', 'Seção (Ctrl+Alt+1)', () => surface.run('h1')),
        note ? null : tool('bracket', 'Marcação de cena — não é falada (Ctrl+Shift+M)', () => surface.run('cue')),
        writer ? tool('search', 'Buscar e substituir (Ctrl+F)', () => surface.run('find')) : null,
        writer ? h('button', { type: 'button', class: 'ib sc-aa', title: 'Aparência do texto', 'aria-label': 'Aparência do texto', onclick: e => openLook(e.currentTarget) }, 'Aa') : null,
        tool('expand', zen ? 'Sair do modo escrita (Esc)' : 'Modo escrita: só o texto na tela (Ctrl+Shift+Enter)', () => setZen(!zen), { class: `ib${zen ? ' on' : ''}` }),
        h('i', { class: 'sc-sep' }),
        note ? null : tool('screen', 'Teleprompter', async () => { await flush(); openTeleprompter(doc); }),
        videoBtn,
        h('button', { type: 'button', class: 'ib', title: 'Mais ações', 'aria-label': 'Mais ações do texto', html: icon('more', 15), onclick: textMenu })),
      conflictHost,
      h('div', { class: 'sc-stage' }, h('div', { class: 'sc-page' }, titleEl, h('div', { class: 'sc-sub' }, kindBtn, meta, goal, tagsHost), starters, surface.el), rail));
    writer?.view.requestMeasure();
    drawOutline();
    editorApi = surface;
  }
  function renderMain({ keepFocus = false } = {}) {
    const inWriter = keepFocus && writer && writer.dom.contains(document.activeElement);
    const focused = keepFocus && doc && !inWriter && editHost.contains(document.activeElement) ? { cls: document.activeElement.className, start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd, top: editHost.querySelector('.sc-body')?.scrollTop } : null;
    if (!doc) editorApi = null;
    if (doc) renderEditor();
    else if (folderOpen && folderOf(folderOpen)) renderFolder(folderOf(folderOpen));
    else {
      folderOpen = null;
      put(editHost, h('div', { class: 'pg-hero' },
        h('span', { class: 'pg-hero-mark' }, iconEl('doc', 26)),
        h('b', {}, list?.length ? 'Escolha um texto' : 'Escreva seu primeiro texto'),
        h('span', {}, list?.length ? 'Ou comece um novo (Ctrl+P procura pelo título).' : 'Roteiros com tempo de fala e teleprompter, ou notas livres. Tudo salvo sozinho.'),
        h('div', { class: 'row' }, btn('Novo roteiro', () => create(), { cls: 'primary', ic: 'plus' }), btn('Nova nota', () => create({ kind: 'note' }), { ic: 'edit' }), btn('Importar .txt ou .md', () => filePick.click(), { ic: 'upload' }))));
    }
    if (inWriter && doc) writer.focus();
    if (focused) { const again = [...editHost.querySelectorAll('input, textarea')].find(n => n.className === focused.cls); if (again) { again.focus({ preventScroll: true }); try { again.setSelectionRange(focused.start, focused.end); } catch {} if (focused.top != null && again.classList.contains('sc-body')) again.scrollTop = focused.top; } }
  }

  const watch = watcher(el, async rev => {
    if (stamp === null) { stamp = rev.scripts; return; }
    if (rev.scripts === stamp) return;
    stamp = rev.scripts;
    await refresh();
    if (folderOpen) { if (!folderOf(folderOpen)) { folderOpen = null; renderMain(); showSide(true); } else if (!editHost.contains(document.activeElement) || !/sc-brief|sc-title/.test(document.activeElement.className)) renderMain(); return; }
    if (!doc) return;
    const row = list?.find(s => s.id === doc.id);
    if (!row) { if (!dirty) { doc = null; renderMain(); showSide(true); } return; }
    if (row.folderId !== doc.folderId || row.pinned !== doc.pinned || row.targetSeconds !== doc.targetSeconds) { Object.assign(doc, { folderId: row.folderId, folderName: row.folderName, pinned: row.pinned, targetSeconds: row.targetSeconds, targetSource: row.targetSource }); if (!dirty && !saving) renderMain({ keepFocus: true }); }
    if (row.revision === doc.revision || dirty || saving) return; // com edição pendente, o conflito aparece ao gravar
    try {
      const fresh = await docs('get', { script: doc.id });
      if (dirty || fresh.revision === doc.revision) return;
      doc = fresh; renderMain({ keepFocus: true });
      if (authorName(fresh.updatedBy) !== 'Você') toast(`“${fresh.title}” atualizado por ${fresh.updatedBy}`);
    } catch { /* some na próxima leitura da lista */ }
  });
  // sair da página ou fechar a janela não perde o que foi digitado
  window.addEventListener('hashchange', () => { if (dirty) flush(); });
  window.addEventListener('beforeunload', () => { if (dirty) flush(); });
  // fechar o aplicativo desktop (store.js onBeforeClose): envia o texto e o briefing que ainda esperavam e aguarda a
  // gravação, inclusive uma que já estava a caminho. Um conflito de versão fica para a próxima abertura.
  onBeforeClose(async () => {
    const brief = pendingBrief?.();
    for (let i = 0; i < 25 && (dirty || saving) && !conflict; i++) {
      if (saving) await new Promise(r => setTimeout(r, 50));
      else if (!(await flush())) break;
    }
    await brief;
  });

  async function load(arg) {
    await refresh();
    try { stamp = (await api('/organizer/revision')).scripts; } catch {}
    watch.start();
    const folderArg = arg && arg.startsWith('folder/') ? arg.slice(7) : null;
    if (folderArg) { if (folderOpen !== folderArg || doc) await openFolder(folderArg); if (!folderOpen) { renderMain(); showSide(true); } }
    else if (arg && arg !== doc?.id) await open(arg);
    else if (!doc && !folderOpen) { renderMain(); showSide(true); }
    if (!arg) setHash(doc ? doc.id : folderOpen ? `folder/${folderOpen}` : '');
  }
  el.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod && !e.shiftKey && !e.altKey && k === 'p') { e.preventDefault(); openSwitcher(); }
    else if (mod && e.altKey && k === 'n') { e.preventDefault(); create({ folder: currentFolderId() }); }
    else if (mod && e.shiftKey && e.key === 'Enter' && doc) { e.preventDefault(); setZen(!zen); }
    else if (e.key === 'Escape' && zen && !e.defaultPrevented && !document.querySelector('.menu, .sc-switch, .sc-look')) { setZen(false); }
  });
  ensureWriter();
  showSide(true);
  renderSide(); renderMain();
  return { el, load };
}
