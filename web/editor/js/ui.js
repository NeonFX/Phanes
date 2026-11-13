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

export function openModal({ title, body, footer, onClose, width }) {
  const close = () => { shade.remove(); onClose?.(); };
  const modal = h('div', { class: 'modal', style: width ? { width } : null },
    h('header', {}, h('b', {}, title), h('button', { class: 'ib', onclick: close, html: icon('x') })),
    h('div', { class: 'body' }, body),
    footer ? h('footer', {}, footer) : null);
  const shade = h('div', { class: 'shade', onpointerdown: e => { if (e.target === shade) close(); } }, modal);
  document.body.append(shade);
  return { close, modal, shade };
}
