// Componentes utilitários: menu de contexto e modal.
import { h } from './store.js';
import { icon } from './icons.js';

let openMenuEl = null;
export function closeMenu() { openMenuEl?.remove(); openMenuEl = null; }

/** items: [{ label, icon, kbd, action, disabled } | '-'] */
export function openMenu(x, y, items) {
  closeMenu();
  const el = h('div', { class: 'menu' });
  for (const it of items.filter(Boolean)) {
    if (it === '-') { el.append(h('hr')); continue; }
    el.append(h('button', { disabled: it.disabled, onclick: () => { closeMenu(); it.action?.(); } },
      h('span', { html: icon(it.icon || '', 14), style: { width: '14px', display: 'inline-flex' } }), it.label, it.kbd ? h('kbd', {}, it.kbd) : null));
  }
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.min(x, window.innerWidth - r.width - 6)}px`;
  el.style.top = `${Math.min(y, window.innerHeight - r.height - 6)}px`;
  openMenuEl = el;
}
document.addEventListener('pointerdown', e => { if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let modalSeq = 0;

/**
 * Modal legado com foco controlado: role=dialog/aria-modal, foco inicial dentro do diálogo, Tab/Shift+Tab presos,
 * Esc fecha (o modal do topo, pois o foco está nele) e o foco volta ao elemento que abriu o modal.
 */
export function openModal({ title, body, footer, onClose, width }) {
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `cs-modal-title-${++modalSeq}`;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    shade.remove();
    onClose?.();
    if (opener?.isConnected && !document.querySelector('.shade')) { try { opener.focus({ preventScroll: true }); } catch {} }
  };
  const modal = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: -1, style: width ? { width } : null },
    h('header', {}, h('b', { id: titleId }, title), h('button', { class: 'ib', onclick: close, 'aria-label': 'Fechar', title: 'Fechar (Esc)', html: icon('x') })),
    h('div', { class: 'body' }, body),
    footer ? h('footer', {}, footer) : null);
  const shade = h('div', { class: 'shade', onpointerdown: e => { if (e.target === shade) close(); } }, modal);
  const focusables = () => [...modal.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null || el === document.activeElement);
  shade.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    const list = focusables();
    if (!list.length) { e.preventDefault(); modal.focus(); return; }
    const first = list[0], last = list[list.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === modal)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  // foco que escapa (clique fora com o ponteiro numa área não modal) volta para o diálogo
  shade.addEventListener('focusout', e => { if (!closed && e.relatedTarget && !shade.contains(e.relatedTarget) && !e.relatedTarget.closest?.('[role=dialog], [data-cs-modal], .menu, [data-radix-popper-content-wrapper]') && shade === [...document.querySelectorAll('.shade')].pop()) modal.focus(); });
  document.body.append(shade);
  // primeiro campo/controle do corpo; senão o próprio diálogo (o botão Fechar não é um bom foco inicial)
  queueMicrotask(() => {
    if (closed || shade.contains(document.activeElement)) return;
    const target = [...modal.querySelectorAll(`.body ${FOCUSABLE.split(', ').join(', .body ')}`)].find(el => el.offsetParent !== null) || modal;
    try { target.focus({ preventScroll: true }); } catch {}
  });
  return { close, modal, shade };
}
