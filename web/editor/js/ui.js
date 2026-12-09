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
const openModals = new Set(); // fecha-funções dos modais abertos (closeAllModals)

/** Fecha todos os modais legados abertos (a rota mudou: o diálogo da página anterior não pode ficar por cima da nova). */
export function closeAllModals() { for (const close of [...openModals]) close(); }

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
    openModals.delete(close);
    document.removeEventListener('keydown', lostFocusEsc, true);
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
  // diálogo que se redesenha (ex.: Publicar) pode derrubar o foco no body: Esc ainda fecha o diálogo de cima
  function lostFocusEsc(e) {
    if (e.key !== 'Escape' || e.defaultPrevented || closed) return;
    const a = document.activeElement;
    if (a && a !== document.body && a !== document.documentElement) return;
    if (shade !== [...document.querySelectorAll('.shade')].pop() || document.querySelector('.menu, .pn-pop, [data-radix-popper-content-wrapper]')) return;
    e.preventDefault(); close();
  }
  document.addEventListener('keydown', lostFocusEsc, true); // antes de quem fecha menus: um Esc fecha só o menu
  document.body.append(shade);
  openModals.add(close);
  // primeiro campo/controle do corpo; senão o próprio diálogo (o botão Fechar não é um bom foco inicial)
  queueMicrotask(() => {
    if (closed || shade.contains(document.activeElement)) return;
    const target = [...modal.querySelectorAll(`.body ${FOCUSABLE.split(', ').join(', .body ')}`)].find(el => el.offsetParent !== null) || modal;
    try { target.focus({ preventScroll: true }); } catch {}
  });
  return { close, modal, shade };
}

// ── Peças de painel (base comum; estilos em editor.css › "Painéis · base comum") ──
const mmss = t => { t = Math.max(0, Number(t) || 0); return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`; };
let currentPlayer = null;
/** Player de áudio compacto do app (substitui <audio controls>). Só um toca por vez; carrega o arquivo no primeiro play. */
export function miniPlayer(src, { duration = 0, gain = 1, onended, label = 'Ouvir' } = {}) {
  const audio = new Audio(); audio.preload = 'none'; audio.volume = Math.max(0, Math.min(1, gain));
  const fill = h('i'), time = h('span', { class: 'mp-time' }, mmss(duration));
  const toggle = h('button', { type: 'button', 'aria-label': label, title: label, html: icon('play', 12) });
  const total = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration) || 0;
  const paint = () => { const d = total(); fill.style.width = d ? `${Math.min(100, audio.currentTime / d * 100)}%` : '0'; time.textContent = audio.currentTime > 0 || !audio.paused ? `${mmss(audio.currentTime)} / ${mmss(d)}` : mmss(d); };
  const state = playing => { el.classList.toggle('playing', playing); toggle.innerHTML = icon(playing ? 'pause' : 'play', 12); toggle.setAttribute('aria-label', playing ? 'Pausar' : label); };
  const bar = h('div', { class: 'mp-bar', role: 'slider', tabindex: 0, 'aria-label': 'Posição', 'aria-valuemin': 0, 'aria-valuemax': 100 }, fill);
  const el = h('div', { class: 'mini-player' }, toggle, bar, time);
  const seek = e => { const r = bar.getBoundingClientRect(), d = total(); if (!d) return; if (!audio.src) audio.src = src; audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * d; paint(); };
  bar.addEventListener('pointerdown', e => { bar.setPointerCapture(e.pointerId); seek(e); const move = ev => seek(ev), up = () => { bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', up); }; bar.addEventListener('pointermove', move); bar.addEventListener('pointerup', up); });
  bar.addEventListener('keydown', e => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); if (!audio.src) audio.src = src; audio.currentTime = Math.max(0, Math.min(total(), audio.currentTime + (e.key === 'ArrowRight' ? 2 : -2))); paint(); });
  toggle.addEventListener('click', () => {
    if (!audio.paused) { audio.pause(); return; }
    if (currentPlayer && currentPlayer !== audio) currentPlayer.pause();
    if (!audio.src) audio.src = src;
    currentPlayer = audio; audio.play().catch(() => state(false));
  });
  audio.addEventListener('play', () => state(true)); audio.addEventListener('pause', () => state(false));
  audio.addEventListener('timeupdate', paint); audio.addEventListener('loadedmetadata', paint);
  audio.addEventListener('ended', () => { audio.currentTime = 0; state(false); paint(); onended?.(); });
  // o áudio para quando o painel sai da tela (troca de aba, novo desenho)
  const watch = setInterval(() => { if (!el.isConnected) { audio.pause(); clearInterval(watch); } }, 1500);
  return el;
}
export const isPlayingIn = root => !!root?.querySelector?.('.mini-player.playing');
/** Etiqueta de estado. tone: ok | warn | danger | info | accent | '' ; busy pisca o ponto. */
export const chip = (label, tone = '', { busy = false, plain = false, title } = {}) => h('span', { class: `pn-chip ${tone}${busy ? ' busy' : ''}${plain ? ' plain' : ''}`, title }, label);
/** Ajuda recolhida ("Saiba mais"): o texto explicativo não ocupa o painel até ser pedido. */
export const help = (text, summary = 'Saiba mais') => h('details', { class: 'pn-help' }, h('summary', {}, summary), h('div', {}, text));
/**
 * Ajuda sob demanda: um "?" discreto (normalmente no cabeçalho do painel) que abre um balão com o texto.
 * O painel fica só com os controles; a explicação aparece quando alguém pede. content: texto, nó ou função.
 */
let popEl = null;
function closePop() { popEl?.remove(); popEl = null; }
export function hint(content, label = 'Como funciona') {
  const aria = label === 'Como funciona' || /^ajuda\b/i.test(label) ? label : `Ajuda: ${label}`;
  return h('button', { type: 'button', class: 'pn-hint', 'aria-label': aria, title: aria, 'aria-haspopup': 'dialog', html: icon('help', 14), onclick: e => {
    if (popEl) return closePop();
    const btn = e.currentTarget;
    const el = h('div', { class: 'pn-pop', role: 'dialog', 'aria-label': label }, h('b', {}, label), h('div', {}, typeof content === 'function' ? content() : content));
    document.body.append(el);
    const r = btn.getBoundingClientRect(), w = el.offsetWidth, ht = el.offsetHeight;
    el.style.left = `${Math.max(6, Math.min(r.right - w, window.innerWidth - w - 6))}px`;
    el.style.top = `${r.bottom + 6 + ht > window.innerHeight ? Math.max(6, r.top - ht - 6) : r.bottom + 6}px`;
    popEl = el;
  } });
}
document.addEventListener('pointerdown', e => { if (popEl && !popEl.contains(e.target) && !e.target.closest?.('.pn-hint')) closePop(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closePop(); });
document.addEventListener('scroll', () => closePop(), true);
/**
 * Filtros numa linha só: ficam à vista os que couberem na largura do painel (e sempre o escolhido);
 * o resto abre no menu "Mais", com a quantidade de cada um. items: [{ id, label, count }].
 */
export function pillBar(items, current, onPick) {
  const pills = items.map(it => {
    const b = h('button', { type: 'button', class: `pn-pill${current === it.id ? ' on' : ''}`, 'aria-pressed': String(current === it.id), title: it.title || (it.count != null ? `${it.label} · ${it.count}` : null), onclick: () => onPick(it.id),
      oncontextmenu: it.menu ? e => { e.preventDefault(); openMenu(e.clientX, e.clientY, it.menu()); } : null }, it.icon ? iconEl(it.icon, 11) : null, it.label);
    // pílula que recebe algo arrastado (ex.: projeto solto numa pasta)
    if (it.onDrop) {
      b.addEventListener('dragover', e => { if (it.accepts?.(e)) { e.preventDefault(); b.classList.add('drop'); } });
      b.addEventListener('dragleave', () => b.classList.remove('drop'));
      b.addEventListener('drop', e => { b.classList.remove('drop'); if (it.accepts?.(e)) { e.preventDefault(); it.onDrop(e); } });
    }
    return b;
  });
  const more = h('button', { type: 'button', class: 'pn-pill', 'aria-haspopup': 'menu', title: 'Outras categorias', hidden: true, onclick: e => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, items.filter((it, i) => pills[i].hidden).map(it => ({ label: it.label, kbd: it.count != null ? String(it.count) : null, action: () => onPick(it.id) })));
  } }, 'Mais', iconEl('chevron', 11));
  const bar = h('div', { class: 'pn-pills' }, pills, more);
  const fit = () => {
    if (!bar.isConnected || !bar.offsetParent || !pills.length) return;
    for (const p of pills) p.hidden = false;
    more.hidden = true;
    if (pills[pills.length - 1].offsetTop === pills[0].offsetTop) return; // tudo cabe
    more.hidden = false;
    for (let i = pills.length - 1; i > 0 && more.offsetTop > pills[0].offsetTop; i--) if (!pills[i].classList.contains('on')) pills[i].hidden = true;
  };
  requestAnimationFrame(fit);
  return bar;
}
/** Botão "⋯" que abre o menu do app com as ações secundárias. */
export function moreButton(items, { label = 'Mais ações', small = true } = {}) {
  return h('button', { type: 'button', class: `btn icon${small ? ' sm' : ''}`, 'aria-label': label, title: label, html: icon('more', 14), onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, typeof items === 'function' ? items() : items); } });
}
/** Campo rotulado. */
export const field = (label, control, hint) => h('label', { class: 'pn-field' }, h('span', {}, label), control, hint ? h('span', { class: 'pn-meta faint' }, hint) : null);
/** "há 3 min", "ontem 14:20"… */
export function ago(iso) {
  const d = new Date(iso), s = (Date.now() - d.getTime()) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'agora'; if (s < 3600) return `há ${Math.floor(s / 60)} min`; if (s < 86400) return `há ${Math.floor(s / 3600)} h`;
  return d.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// ── Miniaturas, busca e desenhos esquemáticos (estilos em editor.css › "Painéis · segunda passada") ──
/** Ícone como elemento (para ficar filho direto de um contêiner). */
export function iconEl(name, size = 14) { const t = document.createElement('template'); t.innerHTML = icon(name, size); return t.content.firstChild; }
/** Campo de busca com lupa. attrs vão para o <input type=search>. */
export const searchBox = attrs => h('div', { class: 'pn-search' }, iconEl('search', 13), h('input', { type: 'search', ...attrs }));
/** Miniatura clicável: palco 16:9 com a prévia + nome. on = aplicada/selecionada. badge: 'plus' | 'none'. */
export function tile({ stage, name, meta, on = false, title, onclick, disabled = false, badge = 'plus', cls = '' }) {
  return h('button', { type: 'button', class: `tile${on ? ' on' : ''}${cls ? ` ${cls}` : ''}`, title, disabled, 'aria-pressed': on ? 'true' : null, onclick },
    h('span', { class: 'tile-stage' }, stage, badge === 'none' ? null : h('span', { class: 'tile-add', html: icon(on ? 'check' : 'plus', 12) })),
    h('span', { class: 'tile-name' }, name), meta ? h('span', { class: 'tile-meta' }, meta) : null);
}
// Desenhos 160×90 para modelos que não têm prévia renderizada: mostram o TIPO de composição, não o resultado.
const GLYPHS = {
  title: '<path class="l" d="M12 76h136M34 84h92"/><rect class="a" x="58" y="20" width="44" height="4" rx="2"/><rect class="t" x="28" y="32" width="104" height="15" rx="3"/><rect class="m" x="48" y="54" width="64" height="5" rx="2.5"/>',
  nodes: '<path class="s" d="M48 32h64M48 32l32 28M112 32L80 60"/><rect class="t" x="32" y="20" width="32" height="22" rx="4"/><rect class="t" x="96" y="20" width="32" height="22" rx="4"/><rect class="a" x="62" y="52" width="36" height="22" rx="4"/>',
  bars: '<path class="l" d="M28 74h104"/><rect class="m" x="36" y="54" width="17" height="20" rx="2"/><rect class="m" x="60" y="44" width="17" height="30" rx="2"/><rect class="t" x="84" y="33" width="17" height="41" rx="2"/><rect class="a" x="108" y="18" width="17" height="56" rx="2"/>',
  compare: '<rect class="d" x="20" y="22" width="56" height="48" rx="5"/><rect class="m" x="30" y="54" width="26" height="5" rx="2.5"/><rect class="a" x="84" y="22" width="56" height="48" rx="5"/><rect x="94" y="54" width="26" height="5" rx="2.5" fill="rgba(0,0,0,.35)"/><rect class="t" x="110" y="13" width="36" height="15" rx="7.5"/>',
  lower: '<rect class="l" x="14" y="12" width="132" height="66" rx="6"/><rect class="a" x="26" y="49" width="4" height="19" rx="2"/><rect class="t" x="36" y="50" width="62" height="8" rx="2"/><rect class="m" x="36" y="63" width="42" height="5" rx="2.5"/>',
  chapter: '<text class="a" x="24" y="60">01</text><path class="l" d="M84 30v30"/><rect class="t" x="94" y="34" width="46" height="8" rx="2"/><rect class="m" x="94" y="48" width="30" height="5" rx="2.5"/>',
  tag: '<circle class="a" cx="46" cy="60" r="5"/><path class="s" d="M50 56l18-18h12"/><rect class="t" x="82" y="27" width="54" height="22" rx="5"/>',
  process: '<path class="s" d="M44 45h24M92 45h24"/><circle class="t" cx="32" cy="45" r="12"/><circle class="t" cx="80" cy="45" r="12"/><circle class="a" cx="128" cy="45" r="12"/>',
  panes: '<rect class="d" x="20" y="20" width="72" height="50" rx="5"/><rect class="a" x="68" y="20" width="72" height="50" rx="5" opacity=".88"/>',
  cards: '<rect class="d" x="16" y="28" width="34" height="38" rx="4"/><rect class="d" x="110" y="28" width="34" height="38" rx="4"/><rect class="t" x="56" y="18" width="48" height="54" rx="5"/><rect class="a" x="64" y="56" width="32" height="6" rx="3"/>',
  ui: '<rect class="l" x="56" y="8" width="48" height="74" rx="8"/><rect class="m" x="64" y="20" width="32" height="5" rx="2.5"/><rect class="a" x="64" y="32" width="32" height="20" rx="3"/><rect class="m" x="64" y="59" width="22" height="5" rx="2.5"/><rect class="m" x="64" y="69" width="14" height="5" rx="2.5"/>',
  code: '<path class="s" d="M58 28L38 45l20 17M102 28l20 17-20 17M90 22L70 68"/>',
  cube: '<path class="s" d="M80 14l36 18v34L80 80 44 66V32z"/><path class="s" d="M44 32l36 16 36-16M80 48v32"/>',
  camera: '<rect class="l" x="30" y="26" width="68" height="40" rx="6"/><path class="s" d="M98 40l26-11v34L98 52"/><circle class="a" cx="64" cy="46" r="10"/>',
  hand: '<path class="s" d="M22 52c8-22 16-22 20-6s9 12 15-2 12-16 17-2 10 10 16 0 10-12 14-6 7 8 15 5"/><path class="l" d="M30 70h100"/>',
  spark: '<path class="a" d="M74 16l8 22 22 8-22 8-8 22-8-22-22-8 22-8z"/><path class="t" d="M116 54l3.5 9.5L129 67l-9.5 3.5L116 80l-3.5-9.5L103 67l9.5-3.5z"/>',
  frame: '<rect class="l" x="26" y="18" width="108" height="54" rx="6"/><path class="a" d="M72 33v24l20-12z"/>'
};
export const glyph = name => `<svg class="glyph" viewBox="0 0 160 90" aria-hidden="true">${GLYPHS[name] || GLYPHS.frame}</svg>`;
