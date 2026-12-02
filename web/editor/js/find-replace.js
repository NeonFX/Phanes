// Localizar e substituir no texto de legendas e títulos (aba Legendas, Ctrl+F).
// A busca roda aqui para contar e navegar; a troca é a operação replaceText, a mesma que o agente usa,
// numa única entrada do histórico.
import { state, h, commit, toast, select, setPlayhead, emit, trackById } from './store.js';
import { icon } from './icons.js';

export const findState = { open: false, q: '', to: '', matchCase: false, word: false, titles: true, at: -1, refocus: false };

function regex() {
  const q = findState.q;
  if (!q.trim()) return null;
  const lit = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(findState.word ? `(?<![\\p{L}\\p{N}_])${lit}(?![\\p{L}\\p{N}_])` : lit, findState.matchCase ? 'gu' : 'giu');
}

/** Clipes de texto com ocorrências, na ordem do tempo: [{ clip, count }]. */
export function findMatches() {
  const re = regex();
  if (!re || !state.timeline) return [];
  return state.timeline.clips
    .filter(c => (c.type === 'caption' || (findState.titles && c.type === 'text')) && !trackById(c.trackId)?.locked)
    .map(c => ({ clip: c, count: (String(c.text || '').match(re) || []).length }))
    .filter(m => m.count)
    .sort((a, b) => a.clip.start - b.clip.start);
}

export function openFind() {
  findState.open = true;
  findState.refocus = true;
  if (state.libraryTab !== 'captions') state.libraryTab = 'captions';
  emit('library-tab', 'captions');
}

function close() {
  findState.open = false;
  findState.at = -1;
  emit('library-tab', 'captions');
}

/** A barra (ou null quando fechada). Atualiza contagem e destaque sem refazer a aba, para não tirar o foco de quem digita. */
export function findBar() {
  if (!findState.open) return null;
  const count = h('span', { class: 'fr-count', 'aria-live': 'polite' });
  let matches = [];
  const refresh = () => {
    matches = findMatches();
    const total = matches.reduce((n, m) => n + m.count, 0);
    if (findState.at >= matches.length) findState.at = matches.length - 1;
    count.textContent = !findState.q.trim() ? '' : total ? (findState.at >= 0 ? `${findState.at + 1}/${matches.length}` : String(total)) : '0';
    count.classList.toggle('none', Boolean(findState.q.trim()) && !total);
    const hit = new Set(matches.map(m => m.clip.id));
    const cur = matches[findState.at]?.clip.id;
    for (const row of document.querySelectorAll('.cap-row')) {
      row.classList.toggle('hit', hit.has(row.dataset.cap));
      row.classList.toggle('cur', row.dataset.cap === cur);
    }
    for (const b of [prev, next, one, all]) b.disabled = !total;
  };
  const go = dir => {
    if (!matches.length) return;
    findState.at = (findState.at + dir + matches.length) % matches.length;
    const c = matches[findState.at].clip;
    setPlayhead(c.start + 0.01);
    select(c.id);
    refresh();
    document.querySelector(`.cap-row[data-cap="${CSS.escape(c.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const run = async clipIds => {
    const n = (clipIds ? matches.filter(m => clipIds.includes(m.clip.id)) : matches).reduce((s, m) => s + m.count, 0);
    if (!n) return;
    try {
      await commit({ type: 'replaceText', find: findState.q, replace: findState.to, matchCase: findState.matchCase, wholeWord: findState.word, scope: findState.titles ? 'all' : 'captions', clipIds }, 'Substituir texto');
      toast(n === 1 ? '1 ocorrência trocada' : `${n} ocorrências trocadas`);
    } catch (err) { toast(err.message, true); }
  };
  const q = h('input', { class: 'fr-in', type: 'search', placeholder: 'Localizar', 'aria-label': 'Localizar', value: findState.q,
    oninput: e => { findState.q = e.target.value; findState.at = -1; refresh(); },
    onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.target.blur(); close(); } } });
  const to = h('input', { class: 'fr-in', type: 'text', placeholder: 'Substituir por', 'aria-label': 'Substituir por', value: findState.to,
    oninput: e => { findState.to = e.target.value; },
    onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); run(null); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.target.blur(); close(); } } });
  const flag = (key, label, title) => h('button', { type: 'button', class: 'fr-flag' + (findState[key] ? ' on' : ''), title, 'aria-label': title, 'aria-pressed': String(findState[key]),
    onclick: e => { findState[key] = !findState[key]; e.currentTarget.classList.toggle('on', findState[key]); e.currentTarget.setAttribute('aria-pressed', String(findState[key])); findState.at = -1; refresh(); } }, label);
  const prev = h('button', { type: 'button', class: 'btn sm icon', title: 'Anterior (Shift+Enter)', 'aria-label': 'Ocorrência anterior', html: icon('chevron', 12), style: { transform: 'rotate(180deg)' }, onclick: () => go(-1) });
  const next = h('button', { type: 'button', class: 'btn sm icon', title: 'Próxima (Enter)', 'aria-label': 'Próxima ocorrência', html: icon('chevron', 12), onclick: () => go(1) });
  const one = h('button', { type: 'button', class: 'btn sm', title: 'Troca só na legenda atual', onclick: () => { const c = matches[Math.max(0, findState.at)]?.clip; if (c) run([c.id]); } }, 'Trocar');
  const all = h('button', { type: 'button', class: 'btn sm primary', onclick: () => run(null) }, 'Trocar tudo');
  const bar = h('div', { class: 'fr-bar', role: 'search' },
    h('div', { class: 'fr-line' }, q, count, prev, next,
      h('button', { type: 'button', class: 'btn sm icon', title: 'Fechar (Esc)', 'aria-label': 'Fechar', html: icon('x', 12), onclick: close })),
    h('div', { class: 'fr-line' }, to),
    h('div', { class: 'fr-line' },
      flag('matchCase', 'Aa', 'Diferenciar maiúsculas'), flag('word', 'ab', 'Palavra inteira'), flag('titles', 'T', 'Incluir títulos e textos'),
      h('span', { class: 'grow' }), one, all));
  queueMicrotask(() => {
    refresh();
    if (findState.refocus) { findState.refocus = false; q.focus({ preventScroll: true }); q.select(); }
  });
  return bar;
}
