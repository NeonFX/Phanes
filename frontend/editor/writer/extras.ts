// Recursos de escrita em volta do texto: modo foco, máquina de escrever, tipografia inteligente, menu "/",
// barra de formatação na seleção e colar de Docs/Word/Notion como Markdown limpo.
import { EditorSelection, EditorState, StateEffect, StateField, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, showTooltip, type DecorationSet, type Tooltip, type ViewUpdate } from '@codemirror/view';
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { insertCue, insertLink, insertRule, runCommand, setBlock, type WriterCommand } from './commands';

/* ── Modo foco: só o parágrafo do cursor fica nítido ── */
function focusDecos(view: EditorView): DecorationSet {
  const { state } = view, doc = state.doc;
  const here = doc.lineAt(state.selection.main.head).number;
  let a = here, b = here;
  if (doc.line(here).text.trim()) {
    while (a > 1 && doc.line(a - 1).text.trim()) a--;
    while (b < doc.lines && doc.line(b + 1).text.trim()) b++;
  }
  const decos: Range<Decoration>[] = [];
  const dim = Decoration.line({ class: 'wr-dim' });
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const ln = doc.lineAt(pos);
      if (ln.number < a || ln.number > b) decos.push(dim.range(ln.from));
      pos = ln.to + 1;
    }
  }
  return Decoration.set(decos);
}
export const focusMode = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = focusDecos(view); }
  update(u: ViewUpdate) { if (u.docChanged || u.selectionSet || u.viewportChanged) this.decorations = focusDecos(u.view); }
}, { decorations: v => v.decorations });

/* ── Máquina de escrever: a linha do cursor fica no meio da tela ── */
export const typewriter = [
  // clique com o mouse não arrasta a página; digitar, apagar e andar com o teclado sim
  EditorState.transactionExtender.of(tr => (tr.selection || tr.docChanged) && !tr.isUserEvent('select.pointer') && (tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('select') || tr.isUserEvent('undo') || tr.isUserEvent('redo'))
    ? { effects: EditorView.scrollIntoView(tr.newSelection.main.head, { y: 'center' }) } : null),
  EditorView.theme({ '.cm-content': { paddingBottom: '45vh' } })
];

/* ── Tipografia inteligente: aspas curvas, travessão e reticências; envolver a seleção ao digitar um símbolo ── */
const WRAPPERS: Record<string, [string, string]> = { '[': ['[', ']'], '(': ['(', ')'], '*': ['*', '*'], '_': ['_', '_'], '=': ['==', '=='], '~': ['~~', '~~'], '"': ['“', '”'], '`': ['`', '`'] };
export function smartInput(smart: () => boolean) {
  return EditorView.inputHandler.of((view, from, to, text) => {
    const { state } = view;
    if (state.selection.ranges.length > 1 || view.composing) return false;
    const sel = state.selection.main;
    // seleção + símbolo: envolve em vez de apagar
    if (!sel.empty && WRAPPERS[text]) {
      const [a, b] = text === '"' && !smart() ? ['"', '"'] : WRAPPERS[text];
      view.dispatch({ changes: [{ from: sel.from, insert: a }, { from: sel.to, insert: b }], selection: EditorSelection.range(sel.from + a.length, sel.to + a.length), userEvent: 'input.format' });
      return true;
    }
    if (!smart() || from !== to) return false;
    const line = state.doc.lineAt(from);
    const before = state.sliceDoc(line.from, from);
    const prev = before.slice(-1);
    if (text === '"') {
      const open = !prev || /[\s([{—–-]/.test(prev);
      view.dispatch({ changes: { from, insert: open ? '“' : '”' }, selection: { anchor: from + 1 }, userEvent: 'input.type' });
      return true;
    }
    if (text === "'") {
      const open = !prev || /[\s([{—–-]/.test(prev);
      view.dispatch({ changes: { from, insert: open ? '‘' : '’' }, selection: { anchor: from + 1 }, userEvent: 'input.type' });
      return true;
    }
    // "--" vira travessão no meio do texto (no começo da linha "---" continua sendo divisor)
    if (text === '-' && prev === '-' && before.slice(0, -1).trim() && before.slice(-2) !== '--') {
      view.dispatch({ changes: { from: from - 1, to: from, insert: '—' }, selection: { anchor: from }, userEvent: 'input.type' });
      return true;
    }
    if (text === '.' && before.endsWith('..') && before.slice(0, -2).trim()) {
      view.dispatch({ changes: { from: from - 2, to: from, insert: '…' }, selection: { anchor: from - 1 }, userEvent: 'input.type' });
      return true;
    }
    return false;
  });
}

/* ── Menu "/": blocos e marcações de cena sem tirar a mão do teclado ── */
interface Slash { label: string; detail?: string; keywords?: string; section: string; run: (view: EditorView) => void }
/** Grupos do menu na ordem certa (o CodeMirror ordena por nome sem o rank). */
const SECTIONS: Record<string, { name: string; rank: number }> = { Texto: { name: 'Texto', rank: 0 }, 'Gravação': { name: 'Gravação', rank: 1 } };
const today = () => new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' });
const insertText = (text: string, cursorBack = 0) => (view: EditorView) => {
  const { from } = view.state.selection.main;
  view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length - cursorBack }, userEvent: 'input' });
};
const block = (k: Parameters<typeof setBlock>[1]) => (view: EditorView) => setBlock(view, k);
export function slashItems(_kind: () => 'script' | 'note'): Slash[] {
  const items: Slash[] = [
    { label: 'Seção', detail: 'Ctrl+Alt+1', keywords: 'titulo título h1 secao', section: 'Texto', run: block('h1') },
    { label: 'Subseção', detail: 'Ctrl+Alt+2', keywords: 'subtitulo h2', section: 'Texto', run: block('h2') },
    { label: 'Tópico', detail: 'Ctrl+Alt+3', keywords: 'h3 titulo menor', section: 'Texto', run: block('h3') },
    { label: 'Lista', detail: 'Ctrl+Shift+8', keywords: 'marcadores bullet', section: 'Texto', run: block('bullet') },
    { label: 'Lista numerada', detail: 'Ctrl+Shift+7', keywords: 'numeros passos', section: 'Texto', run: block('numbered') },
    { label: 'Tarefas', detail: 'Ctrl+Shift+9', keywords: 'checklist caixa todo afazer', section: 'Texto', run: block('task') },
    { label: 'Citação', detail: 'Ctrl+Shift+.', keywords: 'quote destaque', section: 'Texto', run: block('quote') },
    { label: 'Divisor', keywords: 'linha separador hr', section: 'Texto', run: v => insertRule(v) },
    { label: 'Link', detail: 'Ctrl+K', keywords: 'url endereco', section: 'Texto', run: v => insertLink(v) },
    { label: 'Data de hoje', keywords: 'dia hoje', section: 'Texto', run: v => insertText(today())(v) }
  ];
  const cues: Slash[] = [
    { label: 'Marcação de cena', detail: 'Ctrl+Shift+M', keywords: 'cena colchete nao falado', section: 'Gravação', run: v => insertCue(v) },
    { label: 'B-roll', keywords: 'imagem de apoio cobertura', section: 'Gravação', run: v => insertCue(v, 'B-roll: ') },
    { label: 'Corte', keywords: 'cortar jump cut', section: 'Gravação', run: v => insertCue(v, 'corte') },
    { label: 'Pausa', keywords: 'respira silencio', section: 'Gravação', run: v => insertCue(v, 'pausa') },
    { label: 'Na tela', keywords: 'texto tela lettering', section: 'Gravação', run: v => insertCue(v, 'na tela: ') },
    { label: 'Música', keywords: 'trilha som', section: 'Gravação', run: v => insertCue(v, 'música: ') },
    { label: 'Efeito sonoro', keywords: 'sfx som', section: 'Gravação', run: v => insertCue(v, 'som: ') }
  ];
  return [...items, ...cues];
}
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export function slashSource(kind: () => 'script' | 'note') {
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/(?:^|\s)\/[\p{L}\d -]{0,24}$/u);
    if (!m) return null;
    const slash = m.from + m.text.indexOf('/');
    const query = fold(ctx.state.sliceDoc(slash + 1, ctx.pos)).trim();
    if (/\s\s/.test(query)) return null;
    const options: Completion[] = slashItems(kind)
      .filter(it => !query || fold(`${it.label} ${it.keywords || ''}`).split(/\s+/).some(w => w.startsWith(query.split(' ')[0])) || fold(it.label).includes(query))
      .map((it, i) => ({
        label: it.label, detail: it.detail, section: SECTIONS[it.section], boost: -i,
        apply: (view: EditorView, _c: Completion, _from: number, to: number) => {
          view.dispatch({ changes: { from: slash, to }, selection: { anchor: slash } });
          it.run(view);
        }
      }));
    if (!options.length) return null;
    return { from: slash + 1, options, filter: false };
  };
}

/* ── Barra de formatação sobre a seleção ── */
const setDragging = StateEffect.define<boolean>();
const dragging = StateField.define<boolean>({ create: () => false, update: (v, tr) => { for (const e of tr.effects) if (e.is(setDragging)) v = e.value; return v; } });
type BubbleBtn = { cmd: WriterCommand; label: string; html: string };
const BUBBLE: (BubbleBtn | '|')[] = [
  { cmd: 'bold', label: 'Negrito (Ctrl+B)', html: '<b>B</b>' },
  { cmd: 'italic', label: 'Itálico (Ctrl+I)', html: '<i>I</i>' },
  { cmd: 'strike', label: 'Riscado (Ctrl+Shift+X)', html: '<s>S</s>' },
  { cmd: 'highlight', label: 'Destaque (Ctrl+Shift+H)', html: '<span class="hl">A</span>' },
  '|',
  { cmd: 'h1', label: 'Seção (Ctrl+Alt+1)', html: 'H1' },
  { cmd: 'h2', label: 'Subseção (Ctrl+Alt+2)', html: 'H2' },
  { cmd: 'bullet', label: 'Lista (Ctrl+Shift+8)', html: '•' },
  { cmd: 'quote', label: 'Citação (Ctrl+Shift+.)', html: '❝' },
  '|',
  { cmd: 'link', label: 'Link (Ctrl+K)', html: '🔗︎' },
  { cmd: 'cue', label: 'Marcação de cena — não é falada (Ctrl+Shift+M)', html: '[ ]' }
];
function bubble(state: EditorState): Tooltip | null {
  const sel = state.selection.main;
  if (sel.empty || state.field(dragging) || state.selection.ranges.length > 1) return null;
  return {
    pos: sel.from, end: sel.to, above: true, strictSide: false, arrow: false,
    create: view => {
      const dom = document.createElement('div');
      dom.className = 'wr-bubble';
      dom.setAttribute('role', 'toolbar');
      dom.setAttribute('aria-label', 'Formatação');
      for (const b of BUBBLE) {
        if (b === '|') { const s = document.createElement('i'); s.className = 'wr-bubble-sep'; dom.append(s); continue; }
        const btn = document.createElement('button');
        btn.type = 'button'; btn.title = b.label; btn.setAttribute('aria-label', b.label); btn.innerHTML = b.html;
        btn.addEventListener('mousedown', e => { e.preventDefault(); runCommand(view, b.cmd); view.focus(); });
        dom.append(btn);
      }
      return { dom };
    }
  };
}
const bubbleField = StateField.define<Tooltip | null>({
  create: bubble,
  update: (v, tr) => (tr.docChanged || tr.selection || tr.effects.some(e => e.is(setDragging)) ? bubble(tr.state) : v),
  provide: f => showTooltip.from(f)
});
export const selectionBubble = [
  dragging, bubbleField,
  EditorView.domEventHandlers({
    mousedown(e, view) {
      if (e.button !== 0) return false;
      view.dispatch({ effects: setDragging.of(true) });
      const up = () => { window.removeEventListener('mouseup', up, true); requestAnimationFrame(() => view.dispatch({ effects: setDragging.of(false) })); };
      window.addEventListener('mouseup', up, true);
      return false;
    }
  })
];

/* ── Colar de Docs, Word, Notion ou páginas: vira Markdown limpo (sem fontes, cores nem tabelas quebradas) ── */
export function htmlToMarkdown(html: string): string | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const body = doc.body;
  if (!body || !body.textContent?.trim()) return null;
  const out: string[] = [];
  const inline = (node: Node): string => {
    if (node.nodeType === 3) return (node.textContent || '').replace(/\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    const el = node as HTMLElement, tag = el.tagName.toLowerCase();
    if (tag === 'br') return '\n';
    let inner = [...el.childNodes].map(inline).join('');
    if (!inner.trim()) return inner;
    const style = el.getAttribute('style') || '';
    const bold = tag === 'strong' || tag === 'b' && !/font-weight:\s*normal/.test(style) || /font-weight:\s*(bold|[6-9]00)/.test(style);
    const italic = tag === 'em' || tag === 'i' || /font-style:\s*italic/.test(style);
    const strike = tag === 's' || tag === 'del' || tag === 'strike' || /line-through/.test(style);
    const wrap = (m: string) => { const t = inner.trim(); const lead = inner.slice(0, inner.indexOf(t)), trail = inner.slice(inner.indexOf(t) + t.length); return `${lead}${m}${t}${m}${trail}`; };
    if (tag === 'a' && el.getAttribute('href') && /^https?:/.test(el.getAttribute('href')!)) return `[${inner.trim()}](${el.getAttribute('href')})`;
    if (tag === 'code') return `\`${inner}\``;
    if (tag === 'mark') inner = wrap('==');
    if (bold) inner = wrap('**');
    if (italic) inner = wrap('*');
    if (strike) inner = wrap('~~');
    return inner;
  };
  const blockOf = (el: Element, depth = 0): void => {
    const tag = el.tagName.toLowerCase();
    const text = () => inline(el).replace(/[ \t]+\n/g, '\n').trim();
    if (/^h[1-6]$/.test(tag)) { out.push(`${'#'.repeat(Math.min(3, Number(tag[1])))} ${text().replace(/\n/g, ' ')}`, ''); return; }
    if (tag === 'ul' || tag === 'ol') {
      let i = 0;
      for (const li of [...el.children]) {
        if (li.tagName.toLowerCase() !== 'li') continue;
        const nested = [...li.children].filter(c => /^(ul|ol)$/i.test(c.tagName));
        nested.forEach(n => n.remove());
        const check = li.querySelector('input[type=checkbox]') as HTMLInputElement | null;
        const marker = check ? `- [${check.checked ? 'x' : ' '}] ` : tag === 'ol' ? `${++i}. ` : '- ';
        out.push(`${'  '.repeat(depth)}${marker}${inline(li).trim()}`);
        nested.forEach(n => blockOf(n, depth + 1));
      }
      if (!depth) out.push('');
      return;
    }
    if (tag === 'blockquote') { out.push(...text().split('\n').map(l => `> ${l}`), ''); return; }
    if (tag === 'hr') { out.push('---', ''); return; }
    if (tag === 'pre') { out.push('```', el.textContent || '', '```', ''); return; }
    if (tag === 'table') {
      for (const row of el.querySelectorAll('tr')) out.push([...row.children].map(c => inline(c).trim()).join(' · '));
      out.push(''); return;
    }
    const kids = [...el.children];
    if (kids.some(k => /^(p|div|h[1-6]|ul|ol|blockquote|pre|table|hr|section|article)$/i.test(k.tagName))) {
      // contêiner: texto solto entre blocos vira parágrafo
      let buf = '';
      for (const n of [...el.childNodes]) {
        if (n.nodeType === 1 && /^(p|div|h[1-6]|ul|ol|blockquote|pre|table|hr|section|article)$/i.test((n as Element).tagName)) {
          if (buf.trim()) { out.push(buf.trim(), ''); buf = ''; }
          blockOf(n as Element, depth);
        } else buf += inline(n);
      }
      if (buf.trim()) out.push(buf.trim(), '');
      return;
    }
    const t = text();
    if (t) out.push(t, '');
  };
  blockOf(body);
  const md = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return md || null;
}
export const smartPaste = EditorView.domEventHandlers({
  paste(e, view) {
    const data = e.clipboardData;
    if (!data) return false;
    const plain = data.getData('text/plain');
    const sel = view.state.selection.main;
    // endereço colado sobre texto selecionado vira link
    if (!sel.empty && /^https?:\/\/\S+$/.test(plain.trim())) { e.preventDefault(); insertLink(view, plain.trim()); return true; }
    const html = data.getData('text/html');
    if (!html || /<meta[^>]+vscode|data-pm-slice|class="cm-/.test(html)) return false;
    const md = htmlToMarkdown(html);
    if (!md) return false;
    e.preventDefault();
    view.dispatch(view.state.replaceSelection(md), { scrollIntoView: true, userEvent: 'input.paste' });
    return true;
  }
});
