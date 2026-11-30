// Abas de sequência: várias timelines no mesmo projeto. Cada uma tem clipes, formato e histórico próprios;
// a mídia, as legendas geradas e a marca são do projeto. Trocar de aba troca a timeline inteira do editor.
import { state, h, on, openSequence, createSequence, renameSequence, removeSequence } from './store.js';
import { openMenu, openModal } from './ui.js';
import { icon } from './icons.js';

const list = () => state.sequences?.sequences || [];
const dur = s => (s.duration > 0 ? `${Math.floor(s.duration / 60)}:${String(Math.floor(s.duration % 60)).padStart(2, '0')}` : 'vazia');

function startRename(tab, seq) {
  const input = h('input', { class: 'tl-seq-name', value: seq.name, maxlength: 60, 'aria-label': 'Nome da sequência' });
  let done = false;
  const finish = save => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name && name !== seq.name) renameSequence(seq.id, name); else render();
  };
  input.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('pointerdown', e => e.stopPropagation());
  tab.replaceChildren(input);
  input.focus(); input.select();
}

function confirmRemove(seq) {
  let modal = null;
  const close = () => modal?.close();
  const go = h('button', { class: 'btn danger', onclick: () => { close(); removeSequence(seq.id); } }, 'Excluir');
  modal = openModal({
    title: `Excluir "${seq.name}"?`,
    body: h('p', { class: 'pn-meta' }, seq.clipCount ? `${seq.clipCount} clipe(s) e o histórico desta sequência saem do projeto. A mídia fica.` : 'A sequência está vazia.'),
    footer: [h('button', { class: 'btn', onclick: () => close() }, 'Cancelar'), go],
    width: '380px'
  });
}

function tabMenu(ev, seq, tab) {
  ev.preventDefault();
  openMenu(ev.clientX, ev.clientY, [
    { label: 'Renomear', icon: 'edit', action: () => startRename(tab, seq) },
    { label: 'Duplicar', icon: 'copy', action: () => createSequence({ from: seq.id }) },
    '-',
    { label: 'Excluir', icon: 'trash', disabled: seq.id === 'main', action: () => confirmRemove(seq) }
  ]);
}

function addMenu(btn) {
  const r = btn.getBoundingClientRect();
  const blank = aspectRatio => () => createSequence({ from: 'empty', aspectRatio });
  openMenu(r.left, r.bottom + 4, [
    { label: 'Cópia desta sequência', icon: 'copy', action: () => createSequence({ from: 'active' }) },
    '-',
    { label: 'Vazia, mesmo formato', icon: 'plus', action: blank(undefined) },
    { label: 'Vazia 16:9', icon: 'plus', action: blank('16:9') },
    { label: 'Vazia 9:16', icon: 'plus', action: blank('9:16') },
    { label: 'Vazia 1:1', icon: 'plus', action: blank('1:1') }
  ]);
}

let host = null;
function render() {
  if (!host) return;
  const seqs = list();
  const active = state.sequences?.active || 'main';
  const tabs = seqs.map(seq => {
    const tab = h('button', {
      type: 'button', role: 'tab', class: `tl-seq${seq.id === active ? ' on' : ''}`, 'aria-selected': seq.id === active ? 'true' : 'false',
      title: `${seq.name} · ${dur(seq)}${seq.aspectRatio ? ` · ${seq.aspectRatio}` : ''} (duplo clique renomeia)`,
      onclick: () => { if (seq.id !== active) openSequence(seq.id); },
      ondblclick: () => startRename(tab, seq),
      oncontextmenu: ev => tabMenu(ev, seq, tab)
    }, h('span', { class: 'nm' }, seq.name), seqs.length > 1 && seq.aspectRatio && seq.aspectRatio !== seqs[0].aspectRatio ? h('span', { class: 'fmt' }, seq.aspectRatio) : null);
    return tab;
  });
  const add = h('button', { type: 'button', class: 'tl-seq-add', title: 'Nova sequência (outra timeline neste projeto)', 'aria-label': 'Nova sequência', html: icon('plus', 13), onclick: () => addMenu(add) });
  host.replaceChildren(...tabs, add);
}

/** Faixa de abas para pôr acima da timeline. */
export function sequenceStrip() {
  host = h('div', { class: 'tl-seqs', role: 'tablist', 'aria-label': 'Sequências do projeto' });
  on('sequences', render);
  on('project', render);
  render();
  return host;
}
