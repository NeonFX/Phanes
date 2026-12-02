// Abas de sequência: várias timelines no mesmo projeto. Cada uma tem clipes, formato e histórico próprios;
// a mídia, as legendas geradas e a marca são do projeto. Trocar de aba troca a timeline inteira do editor.
import { state, h, on, openSequence, createSequence, renameSequence, removeSequence, leaveCompound } from './store.js';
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
  // composto aberto para edição: só concluir ou descartar (vale para a aba aberta)
  if (seq.compound) {
    const here = seq.id === (state.sequences?.active || 'main');
    return openMenu(ev.clientX, ev.clientY, [
      { label: 'Concluir e voltar', icon: 'check', disabled: !here, action: () => leaveCompound() },
      { label: 'Descartar mudanças', icon: 'trash', disabled: !here, action: () => leaveCompound({ discard: true }) }
    ]);
  }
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
      type: 'button', role: 'tab', class: `tl-seq${seq.id === active ? ' on' : ''}${seq.compound ? ' cmp' : ''}`, 'aria-selected': seq.id === active ? 'true' : 'false',
      title: seq.compound ? `Composto "${seq.name}" aberto para edição` : `${seq.name} · ${dur(seq)}${seq.aspectRatio ? ` · ${seq.aspectRatio}` : ''} (duplo clique renomeia)`,
      onclick: () => { if (seq.id !== active) openSequence(seq.id); },
      ondblclick: () => { if (!seq.compound) startRename(tab, seq); },
      oncontextmenu: ev => tabMenu(ev, seq, tab)
    }, seq.compound ? h('span', { class: 'ic', html: icon('layers', 12) }) : null, h('span', { class: 'nm' }, seq.name), !seq.compound && seqs.length > 1 && seq.aspectRatio && seq.aspectRatio !== seqs[0].aspectRatio ? h('span', { class: 'fmt' }, seq.aspectRatio) : null);
    return tab;
  });
  const add = h('button', { type: 'button', class: 'tl-seq-add', title: 'Nova sequência (outra timeline neste projeto)', 'aria-label': 'Nova sequência', html: icon('plus', 13), onclick: () => addMenu(add) });
  // dentro de um composto: concluir grava o conteúdo de volta no clipe e volta para a timeline de onde ele veio
  const inside = seqs.find(s => s.id === active && s.compound);
  const done = inside ? [
    h('span', { class: 'sp' }),
    h('button', { type: 'button', class: 'tl-seq-done ghost', title: 'Volta sem gravar o que mudou aqui dentro', onclick: () => leaveCompound({ discard: true }) }, 'Descartar'),
    h('button', { type: 'button', class: 'tl-seq-done', title: 'Grava o conteúdo no composto e volta para a timeline', onclick: () => leaveCompound() }, 'Concluir')
  ] : [];
  host.classList.toggle('inside', Boolean(inside));
  // os botões ficam fora da lista de abas (dentro dela, leitores de tela não os anunciam)
  host.replaceChildren(h('div', { class: 'tl-seq-tabs', role: 'tablist', 'aria-label': 'Sequências do projeto' }, ...tabs), add, ...done);
}

/** Faixa de abas para pôr acima da timeline. */
export function sequenceStrip() {
  host = h('div', { class: 'tl-seqs' });
  on('sequences', render);
  on('project', render);
  render();
  return host;
}
