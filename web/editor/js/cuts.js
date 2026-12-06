// Cortes: vários vídeos curtos na mesma sequência, um seguido do outro, cada um exportado como arquivo próprio.
// O trecho de cada corte vem dos clipes marcados (CSCompositor.cutRanges): aparar, dividir ou mover dentro dele
// leva o limite junto. Aqui ficam a faixa colorida na régua, o editor de um corte, a lista e os menus.
import { state, C, h, api, toast, fmtTime, fmtDur, fps, setPlayhead, commit, copyText, subscribe, select, selectedClips, desktopOpenFile, cleanUiErrorMessage } from './store.js';
import { icon } from './icons.js';
import { openMenu } from './ui.js';
import { setRange } from './agent-focus.js';
import { openExport } from './exporter.js';

// mesma paleta de src/core/timeline/timeline-cuts.js
export const CUT_COLORS = ['#e9b872', '#7cc6fe', '#9be29b', '#f59fb0', '#c7a6ff', '#ffd166', '#6ee7d8', '#ff9f68'];
const EPS = 0.001;

export const cutList = () => (state.timeline ? C.cutRanges(state.timeline) : []);
const cutById = id => cutList().find(c => c.id === id) || null;
const warnings = c => (c.review || []).filter(i => i.level !== 'info');

/** Texto pronto para colar na postagem (o mesmo do .txt ao lado do arquivo exportado). */
export function publishText(c) {
  const p = c.publish || {};
  const tags = (p.hashtags || []).map(t => `#${t}`).join(' ');
  return [p.title || c.title, '', p.description || c.hook || '', '', tags].join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Leva a agulha ao começo do corte e marca o trecho dele (o véu mostra o corte inteiro nas faixas). */
export function goToCut(id) {
  const c = cutById(id);
  if (!c) return;
  setRange({ start: c.start, end: c.end });
  setPlayhead(c.start);
}

/* ---------------------------------------------------------------- régua */

/** Faixa de cada corte no alto da régua e uma linha fina onde um corte começa. Devolve quantos cortes há. */
export function drawCutBands(rulerEl, host, px) {
  rulerEl.querySelectorAll('.cut-band').forEach(e => e.remove());
  host.querySelectorAll('.cut-edge').forEach(e => e.remove());
  const cuts = cutList();
  for (const c of cuts) {
    const left = px(c.start), width = Math.max(3, px(c.end) - left);
    const color = c.color || CUT_COLORS[(c.index - 1) % CUT_COLORS.length];
    const warn = warnings(c).length;
    rulerEl.append(h('div', {
      class: `cut-band${warn ? ' warn' : ''}`, dataset: { cut: c.id }, style: { left: `${left}px`, width: `${width}px`, '--cut': color },
      title: `${c.index} · ${c.title} · ${fmtDur(c.duration)}${warn ? ` · ${warn} aviso(s) da revisão` : ''}\nClique marca o corte · duplo clique edita · botão direito: exportar, mover`
    }, width > 22 ? h('span', { class: 'cut-band-label' }, h('b', {}, String(c.index)), width > 64 ? h('span', {}, c.title) : null) : null));
    if (c.index > 1) host.append(h('div', { class: 'cut-edge', style: { left: `${left}px`, '--cut': color } }));
  }
  return cuts.length;
}

/* ---------------------------------------------------------------- popover único (editor ou lista) */

let pop = null;
let unsub = null;
let pollTimer = null;
function closePop() {
  pop?.el.remove();
  pop = null;
  unsub?.();
  unsub = null;
  clearTimeout(pollTimer);
}
document.addEventListener('pointerdown', e => {
  if (pop && !pop.el.contains(e.target) && !pop.anchor?.contains?.(e.target) && !e.target.closest?.('.menu')) closePop();
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && pop) { e.stopPropagation(); closePop(); } }, true);

function place(el, at) {
  document.body.append(el);
  // tamanho do layout (offset*): a animação de entrada encolhe o getBoundingClientRect
  const r = { width: el.offsetWidth, height: el.offsetHeight };
  const x = Math.max(6, Math.min(at.x, window.innerWidth - r.width - 6));
  const below = at.y + 8;
  const y = below + r.height > window.innerHeight - 6 ? Math.max(6, at.y - r.height - 8) : below;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
}

/** Depois de crescer (seção aberta), sobe o que passou da borda de baixo da janela. */
function keepInView(el) {
  const top = parseFloat(el.style.top) || 0, hgt = el.offsetHeight;
  if (top + hgt > window.innerHeight - 6) el.style.top = `${Math.max(6, window.innerHeight - 6 - hgt)}px`;
}

const tagsText = p => (p?.hashtags || []).map(t => `#${t}`).join(' ');

/** Editor de um corte: nome, cor, texto para postar, nota; e o porquê do corte quando veio do agente. */
export function openCutEditor(cutId, at) {
  if (!cutById(cutId)) return;
  closePop();
  const el = h('div', { class: 'mk-pop ct-pop', role: 'dialog', 'aria-label': 'Corte' });
  pop = { el, kind: 'editor', cutId };
  const update = (patch, summary) => commit({ type: 'setCut', cutId, ...patch }, summary);
  let pubOpen = false, whyOpen = false;

  const render = () => {
    const c = cutById(cutId);
    if (!c) { closePop(); return null; }
    const color = c.color || CUT_COLORS[0];
    const name = h('input', {
      type: 'text', class: 'field mk-name', value: c.title || '', maxLength: 120, placeholder: 'Nome do corte', 'aria-label': 'Nome do corte',
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
      onchange: e => { const v = e.target.value.trim(); if (v && v !== c.title) update({ title: v }, 'Renomear corte'); }
    });
    const swatches = h('div', { class: 'mk-swatches', role: 'radiogroup', 'aria-label': 'Cor' }, CUT_COLORS.map(hex => {
      const on = color.toLowerCase() === hex;
      return h('button', { type: 'button', class: `mk-sw${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(on), style: { background: hex }, onclick: () => { if (!on) update({ color: hex }, 'Cor do corte'); } });
    }));
    const p = c.publish || {};
    const pubPatch = patch => update({ publish: { title: p.title || '', description: p.description || '', hashtags: p.hashtags || [], ...patch } }, 'Texto para postar');
    const publish = h('details', { class: 'ct-fold', open: pubOpen, ontoggle: e => { pubOpen = e.target.open; keepInView(el); } },
      h('summary', {}, h('span', { class: 'grow' }, 'Texto para postar'), p.title || p.description || p.hashtags?.length ? h('i', { class: 'ct-filled', style: { background: color } }) : null),
      h('div', { class: 'ct-fold-body' },
        h('input', { type: 'text', class: 'field', value: p.title || '', maxLength: 150, placeholder: 'Título', 'aria-label': 'Título da postagem', onchange: e => pubPatch({ title: e.target.value }) }),
        h('textarea', { class: 'field mk-note', rows: 3, maxLength: 2200, placeholder: 'Descrição', 'aria-label': 'Descrição da postagem', value: p.description || '', onchange: e => pubPatch({ description: e.target.value }) }),
        h('input', { type: 'text', class: 'field', value: tagsText(p), placeholder: '#hashtags', 'aria-label': 'Hashtags', onchange: e => pubPatch({ hashtags: e.target.value.split(/[\s,]+/).filter(Boolean) }) }),
        h('button', { type: 'button', class: 'btn sm ct-copy', onclick: () => copyText(publishText(c), 'Texto do corte copiado'), html: `${icon('copy', 13)} Copiar` })));
    // o porquê (gancho, motivo, desfecho, avisos da revisão, de onde veio) só aparece quando existe
    const src = c.source?.ranges || [];
    const warn = warnings(c);
    const why = [
      c.hook ? ['Gancho', c.hook] : null,
      c.reason ? ['Motivo', c.reason] : null,
      c.payoff ? ['Desfecho', c.payoff] : null,
      src.length ? ['Da gravação', src.map(([a, b]) => `${fmtTime(a, fps())}–${fmtTime(b, fps())}`).join(' · ')] : null
    ].filter(Boolean);
    const whyFold = why.length || warn.length ? h('details', { class: 'ct-fold', open: whyOpen, ontoggle: e => { whyOpen = e.target.open; keepInView(el); } },
      h('summary', {}, h('span', { class: 'grow' }, 'Por que este corte'), warn.length ? h('span', { class: 'ct-warn', title: `${warn.length} aviso(s)`, html: icon('alert', 12) }) : null),
      h('div', { class: 'ct-fold-body ct-why' },
        why.map(([k, v]) => h('div', { class: 'ct-why-row' }, h('span', {}, k), h('p', {}, v))),
        warn.map(i => h('div', { class: 'ct-why-row warn' }, h('span', { html: icon('alert', 12) }), h('p', {}, i.message || i.code))))) : null;
    const note = h('textarea', {
      class: 'field mk-note', rows: 2, maxLength: 1200, placeholder: 'Nota', 'aria-label': 'Nota', value: c.notes || '',
      onchange: e => { if ((e.target.value || '') !== (c.notes || '')) update({ notes: e.target.value || null }, 'Nota do corte'); }
    });
    el.replaceChildren(
      h('div', { class: 'mk-head' },
        h('i', { class: 'mk-dot', style: { background: color } }),
        h('b', {}, `Corte ${c.index}`),
        h('span', { class: 'mk-time' }, fmtDur(c.duration)),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'ib', title: 'Ir para o corte', onclick: () => goToCut(cutId), html: icon('target', 14) }),
        h('button', { type: 'button', class: 'ib', title: 'Exportar este corte', onclick: () => { closePop(); openExport({ cuts: [cutId] }); }, html: icon('export', 14) }),
        h('button', { type: 'button', class: 'ib', title: 'Mais', onclick: e => { const r = e.currentTarget.getBoundingClientRect(); cutMenu({ clientX: r.left, clientY: r.bottom + 4 }, cutId); }, html: icon('more', 14) })),
      name, swatches, publish, whyFold, note);
    return name;
  };
  const first = render();
  place(el, at);
  setTimeout(() => { first?.focus(); if (/^Corte \d+$/.test(first?.value || '')) first.select(); }, 0);
  unsub = subscribe('timeline', () => { if (pop?.kind === 'editor' && !el.contains(document.activeElement)) render(); else if (!cutById(cutId)) closePop(); });
}

/** Abre o editor ancorado na faixa do corte na régua (ou no meio da tela, se ela não estiver visível). */
export function openCutEditorFor(cutId) {
  const band = document.querySelector(`.ruler .cut-band[data-cut="${CSS.escape(cutId)}"]`);
  const r = band?.getBoundingClientRect();
  const left = r ? Math.max(r.left, 0) : 0;
  const visible = r && r.width && r.right > 0 && left < window.innerWidth;
  openCutEditor(cutId, visible ? { x: left, y: r.bottom } : { x: window.innerWidth / 2 - 140, y: window.innerHeight / 2 - 160 });
}

/* ---------------------------------------------------------------- lista */

const call = (action, args = {}) => api('/finishing', { json: { tool: 'highlight_clips', action, projectId: state.projectId, ...args } });
const activeSeq = () => state.sequences?.active || null;

/** Lista dos cortes desta sequência: ir para, editar, exportar cada um ou todos, ver o que já saiu. */
export function openCutList(anchor) {
  if (pop?.kind === 'list') { closePop(); return; }
  closePop();
  const el = h('div', { class: 'mk-pop mk-list-pop ct-list-pop', role: 'dialog', 'aria-label': 'Cortes' });
  pop = { el, kind: 'list', anchor };
  let exported = new Map(); // cutId → { status, progress, outputPath }

  const statusEl = (c) => {
    const x = exported.get(c.id);
    if (!x) return null;
    if (x.status === 'completed' && x.outputPath) return h('button', { type: 'button', class: 'ct-done', title: `Exportado: ${x.outputPath}\nClique para abrir`, onclick: e => { e.stopPropagation(); desktopOpenFile({ targetPath: x.outputPath }).catch(err => toast(cleanUiErrorMessage(err), true)); }, html: icon('check', 12) });
    if (x.status === 'running') return h('span', { class: 'ct-prog', title: 'Exportando' }, `${x.progress || 0}%`);
    if (x.status === 'queued') return h('span', { class: 'ct-prog', title: 'Na fila' }, 'fila');
    if (x.status === 'failed') return h('span', { class: 'ct-warn', title: 'A exportação deste corte falhou', html: icon('alert', 12) });
    return null;
  };

  const render = () => {
    const cuts = cutList();
    if (!cuts.length) { closePop(); return; }
    const total = cuts.reduce((s, c) => s + c.duration, 0);
    el.replaceChildren(
      h('div', { class: 'mk-head' },
        h('b', {}, 'Cortes'),
        h('span', { class: 'mk-count' }, `${cuts.length} · ${fmtDur(total)}`),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'btn sm primary', title: 'Um arquivo por corte, um de cada vez', onclick: () => { closePop(); openExport({ cuts: true }); }, html: `${icon('export', 13)} Exportar todos` })),
      h('div', { class: 'mk-rows' }, cuts.map(c => {
        const warn = warnings(c).length;
        return h('div', { class: 'mk-row' },
          h('button', { type: 'button', class: 'mk-row-main', title: c.hook || 'Ir para o corte', onclick: () => goToCut(c.id), oncontextmenu: e => { e.preventDefault(); cutMenu(e, c.id); } },
            h('i', { class: 'mk-dot', style: { background: c.color || CUT_COLORS[0] } }),
            h('span', { class: 'mk-row-time' }, String(c.index).padStart(2, '0')),
            h('span', { class: 'mk-row-name' }, c.title),
            warn ? h('span', { class: 'ct-warn', title: warnings(c).map(i => i.message || i.code).join('\n'), html: icon('alert', 12) }) : null,
            h('span', { class: 'ct-dur' }, fmtDur(c.duration)),
            statusEl(c)),
          h('button', { type: 'button', class: 'ib', title: 'Exportar este corte', html: icon('export', 13), onclick: () => { closePop(); openExport({ cuts: [c.id] }); } }),
          h('button', { type: 'button', class: 'ib', title: 'Editar', html: icon('edit', 13), onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openCutEditor(c.id, { x: r.left - 220, y: r.bottom }); } }));
      })));
  };
  // o que já foi exportado (e o que está saindo agora) vem do serviço de cortes
  const refresh = async () => {
    try {
      const seq = activeSeq();
      const r = await call('list', seq ? { sequence: seq } : {});
      if (pop?.el !== el) return;
      exported = new Map((r.sequences?.[0]?.cuts || []).filter(c => c.export).map(c => [c.cutId, c.export]));
      render();
      if ([...exported.values()].some(x => ['queued', 'running'].includes(x.status))) pollTimer = setTimeout(refresh, 1500);
    } catch { /* a lista funciona sem o estado da exportação */ }
  };
  render();
  const r = anchor.getBoundingClientRect();
  place(el, { x: r.right - 340, y: r.bottom });
  refresh();
  unsub = subscribe('timeline', () => { if (pop?.kind === 'list') render(); });
}

/* ---------------------------------------------------------------- menus */

/** Menu de um corte (faixa da régua, linha da lista). */
export function cutMenu(ev, cutId) {
  const c = cutById(cutId);
  if (!c) return;
  const n = cutList().length;
  const ids = state.timeline.clips.filter(x => x.cut === cutId).map(x => x.id);
  const move = to => commit({ type: 'moveCut', cutId, toIndex: to }, 'Mudar a ordem dos cortes');
  openMenu(ev.clientX, ev.clientY, [
    { label: 'Editar corte', icon: 'edit', kbd: 'duplo clique', action: () => openCutEditorFor(cutId) },
    { label: 'Exportar este corte…', icon: 'export', action: () => openExport({ cuts: [cutId] }) },
    n > 1 ? { label: `Exportar os ${n} cortes…`, action: () => openExport({ cuts: true }) } : null,
    { label: 'Copiar texto para postar', icon: 'copy', action: () => copyText(publishText(c), 'Texto do corte copiado') }, '-',
    { label: 'Selecionar os clipes do corte', action: () => select(ids) },
    c.index > 1 ? { label: 'Mover para antes', icon: 'prev', action: () => move(c.index - 1) } : null,
    c.index < n ? { label: 'Mover para depois', icon: 'next', action: () => move(c.index + 1) } : null, '-',
    { label: 'Desfazer o corte (os clipes ficam)', action: () => commit({ type: 'removeCut', cutId }, 'Desfazer corte') },
    { label: 'Apagar o corte e o trecho', icon: 'trash', action: () => commit({ type: 'removeCut', cutId, deleteClips: true }, 'Apagar corte') }
  ]);
}

const isMediaClip = c => c.mediaName && (c.type === 'media' || c.type === 'audio');

/**
 * Cria um corte com o trecho [a, b] e marca tudo que fica dentro, numa só transação (Ctrl+Z desfaz tudo).
 * `split`: divide antes nas bordas os clipes que atravessam (trecho I/O); com clipes selecionados, nada é dividido.
 */
export function createCut(a, b, { split = false } = {}) {
  const tl = state.timeline;
  if (!tl || !(b - a > 0.2)) return toast('Marque um trecho maior para criar um corte', true);
  const locked = new Set(tl.tracks.filter(t => t.locked).map(t => t.id));
  const ops = [];
  if (split) for (const c of tl.clips) {
    if (locked.has(c.trackId)) continue;
    for (const t of [a, b]) if (t > c.start + 0.04 && t < c.start + c.duration - 0.04) ops.push({ type: 'splitClip', clipId: c.id, at: t });
  }
  const inside = tl.clips.filter(c => c.start >= a - EPS && c.start + c.duration <= b + EPS);
  if (!ops.length && !inside.some(isMediaClip)) return toast('Nenhum vídeo ou áudio inteiro dentro do trecho', true);
  const used = new Set(cutList().map(c => c.title));
  let k = cutList().length + 1;
  while (used.has(`Corte ${k}`)) k++;
  ops.push({ type: 'addCut', range: { start: a, end: b }, title: `Corte ${k}` });
  return commit(ops, 'Criar corte').then(r => {
    const made = r && C.cutRanges(r).find(c => c.title === `Corte ${k}`);
    if (made) setTimeout(() => openCutEditorFor(made.id), 60);
  });
}

/** Itens "Criar corte" para os menus da timeline: com os clipes selecionados ou com o trecho marcado (I/O). */
export function createCutItems(range) {
  const sel = selectedClips();
  if (sel.length) {
    const a = Math.min(...sel.map(c => c.start)), b = Math.max(...sel.map(c => c.start + c.duration));
    return [{ label: 'Criar corte com a seleção', icon: 'vertical', action: () => createCut(a, b) }];
  }
  if (range) return [{ label: 'Criar corte com o trecho marcado', icon: 'vertical', action: () => createCut(range.start, range.end, { split: true }) }];
  return [];
}

export const closeCutPopover = closePop;
