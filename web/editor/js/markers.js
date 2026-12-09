// Marcadores: editor de um marcador (nome, cor, nota, capítulo) e a lista com os capítulos do YouTube.
import { state, subscribe, h, fps, fmtTime, setPlayhead, commit, copyText, snapFrame, api, toast, reloadTimeline, cleanUiErrorMessage } from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';

export const MARKER_COLORS = [
  ['#eeb879', 'Dourado'],
  ['#e5484d', 'Vermelho'],
  ['#f5a524', 'Laranja'],
  ['#46a758', 'Verde'],
  ['#3e8ed0', 'Azul'],
  ['#8e4ec6', 'Roxo']
];
const DEFAULT_LABEL_RE = /^Marcador \d+$/i;
export const isChapter = m => m?.category === 'chapter';

/** Tempo no formato que o YouTube lê nos capítulos (0:00, 1:05:09). */
export function chapterStamp(seconds, hours = false) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hours ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

/**
 * Capítulos tirados dos marcadores — o mesmo critério de src/integrations/publish-adapter.js › chaptersOf:
 * marcadores de capítulo mandam; sem nenhum, valem os nomeados. O YouTube pede 3 ou mais, o primeiro em 0:00 e 10 s entre eles.
 */
export function chaptersFromMarkers(markers = []) {
  const named = markers.filter(m => m.category !== 'beat' && String(m.label || '').trim());
  const flagged = named.filter(isChapter);
  const source = (flagged.length ? flagged : named.filter(m => !DEFAULT_LABEL_RE.test(String(m.label).trim())))
    .map(m => ({ seconds: Math.max(0, Number(m.time) || 0), title: String(m.label).trim() }))
    .sort((a, b) => a.seconds - b.seconds);
  const spaced = [];
  let tooClose = 0;
  for (const c of source) {
    if (!spaced.length || c.seconds - spaced[spaced.length - 1].seconds >= 10) spaced.push(c);
    else tooClose++;
  }
  const startsAtZero = spaced.length > 0 && Math.floor(spaced[0].seconds) === 0;
  const hours = spaced.some(c => c.seconds >= 3600);
  const problem = !spaced.length ? null
    : !startsAtZero ? 'O primeiro capítulo precisa estar em 0:00'
      : spaced.length < 3 ? `Faltam ${3 - spaced.length} para o YouTube mostrar (mínimo 3)`
        : null;
  return {
    chapters: spaced.map(c => ({ ...c, stamp: chapterStamp(c.seconds, hours) })),
    valid: spaced.length >= 3 && startsAtZero,
    problem,
    tooClose,
    text: spaced.map(c => `${chapterStamp(c.seconds, hours)} ${c.title}`).join('\n')
  };
}

/* ---------------------------------------------------------------- popover único (editor ou lista) */

let pop = null;
let unsub = null;
function closePop() {
  pop?.el.remove();
  pop = null;
  unsub?.();
  unsub = null;
}
document.addEventListener('pointerdown', e => {
  if (pop && !pop.el.contains(e.target) && !pop.anchor?.contains?.(e.target)) closePop();
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && pop) { e.stopPropagation(); closePop(); } }, true);

function place(el, at) {
  document.body.append(el);
  const r = el.getBoundingClientRect();
  const x = Math.max(6, Math.min(at.x, window.innerWidth - r.width - 6));
  // abre para baixo; sem espaço, para cima do ponto
  const below = at.y + 8;
  const y = below + r.height > window.innerHeight - 6 ? Math.max(6, at.y - r.height - 8) : below;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}

const markerById = id => (state.timeline?.markers || []).find(m => m.id === id);

/** Editor de um marcador, ancorado no ponto (x, y) da tela. As mudanças entram na hora (cada uma desfaz com Ctrl+Z). */
export function openMarkerEditor(markerId, at) {
  const m0 = markerById(markerId);
  if (!m0) return;
  closePop();
  const el = h('div', { class: 'mk-pop', role: 'dialog', 'aria-label': 'Marcador' });
  pop = { el, kind: 'editor', markerId };
  const update = (patch, summary) => commit({ type: 'updateMarker', markerId, ...patch }, summary);

  const render = () => {
    const m = markerById(markerId);
    if (!m) { closePop(); return; }
    const name = h('input', {
      type: 'text', class: 'field mk-name', value: m.label || '', maxLength: 100, placeholder: 'Nome do marcador', 'aria-label': 'Nome',
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
      onchange: e => { const v = e.target.value.trim(); if (v && v !== m.label) update({ label: v }, 'Renomear marcador'); }
    });
    const note = h('textarea', {
      class: 'field mk-note', rows: 2, maxLength: 1000, placeholder: 'Nota', 'aria-label': 'Nota', value: m.note || '',
      onchange: e => { if ((e.target.value || '') !== (m.note || '')) update({ note: e.target.value }, 'Nota do marcador'); }
    });
    const swatches = h('div', { class: 'mk-swatches', role: 'radiogroup', 'aria-label': 'Cor' }, MARKER_COLORS.map(([hex, label]) => {
      const onSw = String(m.color || '#eeb879').toLowerCase() === hex;
      return h('button', {
        type: 'button', class: `mk-sw${onSw ? ' on' : ''}`, role: 'radio', 'aria-checked': String(onSw), title: label,
        style: { background: hex }, onclick: () => { if (!onSw) update({ color: hex }, 'Cor do marcador'); }
      });
    }));
    const chapter = h('label', { class: 'mk-switch', title: 'Entra na descrição do YouTube como capítulo' },
      h('span', { html: icon('bracket', 13) }),
      h('span', { class: 'grow' }, 'Capítulo'),
      h('input', { type: 'checkbox', checked: isChapter(m), onchange: e => update({ category: e.target.checked ? 'chapter' : 'editorial' }, e.target.checked ? 'Marcar como capítulo' : 'Desmarcar capítulo') }));
    el.replaceChildren(
      h('div', { class: 'mk-head' },
        h('span', { class: 'mk-time' }, fmtTime(m.time, fps())),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'ib', title: 'Ir para o marcador', onclick: () => setPlayhead(m.time), html: icon('target', 14) }),
        h('button', { type: 'button', class: 'ib', title: 'Remover marcador', onclick: () => { closePop(); commit({ type: 'removeMarker', markerId }, 'Remover marcador'); }, html: icon('trash', 14) })),
      name, swatches, chapter, note);
    return name;
  };
  const first = render();
  place(el, at);
  // nome automático ("Marcador 3"): já vem selecionado para digitar por cima
  setTimeout(() => { first.focus(); if (DEFAULT_LABEL_RE.test(first.value)) first.select(); }, 0);
  // outra mudança na timeline (desfazer, agente): redesenha sem perder o foco de quem digita
  unsub = subscribe('timeline', () => { if (pop?.kind === 'editor' && !el.contains(document.activeElement)) render(); else if (!markerById(markerId)) closePop(); });
}

/** Cola comentários com tempo ("0:32 troca a música") e cada um vira um marcador naquele instante. */
export function openImportCommentsModal() {
  const body = h('div', { class: 'stack', style: { gap: '10px' } });
  const foot = h('div', { class: 'row', style: { width: '100%', gap: '8px' } });
  const dlg = openModal({ title: 'Comentários com tempo', width: 'min(540px, 94vw)', body, footer: foot });
  const ta = h('textarea', {
    class: 'field', rows: 8, 'aria-label': 'Comentários com tempo',
    placeholder: '0:12 cortar essa pausa\n1:05 baixar a música\n2:30 [Texto] trocar o título'
  });
  const fileIn = h('input', { type: 'file', accept: '.txt,text/plain', hidden: true, onchange: async e => { const f = e.target.files?.[0]; if (f) ta.value = await f.text(); } });
  const importBtn = h('button', { type: 'button', class: 'btn primary', onclick: async () => {
    const text = ta.value.trim();
    if (!text) return toast('Cole os comentários com o tempo na frente.', true);
    importBtn.disabled = true;
    try {
      const res = await api(`/projects/${encodeURIComponent(state.projectId)}/markers/import-comments`, { json: { text, expectedRevision: state.timeline?.revision } });
      await reloadTimeline(true);
      const left = [res.outOfRange ? `${res.outOfRange} depois do fim do vídeo` : '', res.skipped ? `${res.skipped} sem tempo` : ''].filter(Boolean).join(', ');
      toast(`${res.imported} marcador${res.imported === 1 ? '' : 'es'} criado${res.imported === 1 ? '' : 's'}${left ? ` · ficaram de fora: ${left}` : ''}`);
      dlg.close();
    } catch (err) {
      toast(cleanUiErrorMessage(err, 'Não foi possível criar os marcadores.'), true);
      importBtn.disabled = false;
    }
  } }, 'Criar marcadores');
  body.replaceChildren(ta, fileIn);
  foot.replaceChildren(
    h('button', { type: 'button', class: 'btn ghost', title: 'Arquivo de texto ou conversa exportada', onclick: () => fileIn.click() }, 'Abrir arquivo…'),
    h('span', { style: { flex: 1 } }),
    h('button', { type: 'button', class: 'btn', onclick: dlg.close }, 'Cancelar'),
    importBtn
  );
  setTimeout(() => ta.focus(), 0);
}

/** Lista de marcadores (ancorada num botão): ir para, editar, colar comentários com tempo e copiar os capítulos do YouTube. */
export function openMarkerList(anchor) {
  if (pop?.kind === 'list') { closePop(); return; }
  closePop();
  const el = h('div', { class: 'mk-pop mk-list-pop', role: 'dialog', 'aria-label': 'Marcadores' });
  pop = { el, kind: 'list', anchor };
  const render = () => {
    const markers = [...(state.timeline?.markers || [])].filter(m => m.category !== 'beat').sort((a, b) => a.time - b.time);
    const ch = chaptersFromMarkers(markers);
    const rows = markers.map(m => h('div', { class: 'mk-row' },
      h('button', { type: 'button', class: 'mk-row-main', title: m.note || 'Ir para', onclick: () => setPlayhead(m.time) },
        h('i', { class: 'mk-dot', style: { background: m.color || '#eeb879' } }),
        h('span', { class: 'mk-row-time' }, fmtTime(m.time, fps())),
        h('span', { class: 'mk-row-name' }, m.label || 'Marcador'),
        isChapter(m) ? h('span', { class: 'mk-tag' }, 'Capítulo') : null,
        m.note ? h('span', { class: 'mk-row-note', html: icon('doc', 12) }) : null),
      h('button', {
        type: 'button', class: 'ib', title: 'Editar', html: icon('edit', 13),
        onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMarkerEditor(m.id, { x: r.left - 200, y: r.bottom }); }
      })));
    // replaceChildren escreve "null" na tela se receber null: por isso o filtro no fim
    el.replaceChildren(...[
      h('div', { class: 'mk-head' },
        h('b', {}, 'Marcadores'),
        markers.length ? h('span', { class: 'mk-count' }, String(markers.length)) : null,
        h('span', { class: 'grow' }),
        h('button', {
          type: 'button', class: 'ib', title: 'Colar comentários com tempo (0:32 trocar a música): cada um vira um marcador', 'aria-label': 'Colar comentários com tempo',
          html: icon('download', 14),
          onclick: () => { closePop(); openImportCommentsModal(); }
        }),
        h('button', {
          type: 'button', class: 'ib', title: 'Adicionar na agulha (M)', html: icon('plus', 14),
          onclick: () => commit({ type: 'addMarker', time: snapFrame(state.playhead), label: `Marcador ${(state.timeline?.markers || []).length + 1}` }, 'Marcador')
        })),
      markers.length
        ? h('div', { class: 'mk-rows' }, rows)
        : h('div', { class: 'mk-empty' }, 'Aperte M na timeline para marcar um ponto.'),
      ch.chapters.length
        ? h('div', { class: `mk-chapters${ch.valid ? ' ok' : ''}` },
            h('div', { class: 'mk-ch-line' },
              h('span', { html: icon(ch.valid ? 'check' : 'alert', 13) }),
              h('span', { class: 'grow' }, ch.valid ? `${ch.chapters.length} capítulos prontos para o YouTube` : ch.problem),
              ch.valid ? h('button', { type: 'button', class: 'btn sm', onclick: () => copyText(ch.text, 'Capítulos copiados') }, 'Copiar') : null),
            ch.tooClose ? h('div', { class: 'mk-ch-sub' }, `${ch.tooClose} a menos de 10 s do anterior ${ch.tooClose === 1 ? 'fica' : 'ficam'} de fora`) : null)
        : null
    ].filter(Boolean));
  };
  render();
  const r = anchor.getBoundingClientRect();
  place(el, { x: r.left, y: r.bottom });
  unsub = subscribe('timeline', () => { if (pop?.kind === 'list') render(); });
}

/** Abre o editor ancorado no próprio marcador da régua (ou no meio da tela, se ele não estiver visível). */
export function openMarkerEditorFor(markerId) {
  const el = document.querySelector(`.ruler .marker[data-marker="${CSS.escape(markerId)}"]`);
  const r = el?.getBoundingClientRect();
  const visible = r && r.width && r.left >= 0 && r.right <= window.innerWidth;
  openMarkerEditor(markerId, visible ? { x: r.left - 12, y: r.bottom } : { x: window.innerWidth / 2 - 130, y: window.innerHeight / 2 - 120 });
}

/** O marcador que está sob a agulha (até meio quadro de distância), se houver. */
export function markerAtPlayhead() {
  const tol = 0.5 / fps();
  return (state.timeline?.markers || []).find(m => Math.abs(m.time - state.playhead) <= tol) || null;
}

export const closeMarkerPopover = closePop;
