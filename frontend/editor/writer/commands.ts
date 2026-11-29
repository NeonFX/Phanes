// Comandos de formatação do editor de textos. Tudo continua sendo Markdown simples no arquivo
// (o agente, o teleprompter e o corte pelo roteiro leem o mesmo texto); a tela só mostra formatado.
import { EditorSelection, type ChangeSpec, type EditorState, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export type WriterCommand =
  | 'bold' | 'italic' | 'strike' | 'highlight' | 'code'
  | 'h1' | 'h2' | 'h3' | 'paragraph'
  | 'bullet' | 'numbered' | 'task' | 'quote' | 'rule'
  | 'link' | 'cue' | 'toggleTask';

const WRAP: Record<string, string> = { bold: '**', italic: '*', strike: '~~', highlight: '==', code: '`' };

/** Liga/desliga uma marca em volta da seleção (ou da palavra sob o cursor). */
export function toggleWrap(view: EditorView, mark: string): boolean {
  const { state } = view;
  const tr = state.changeByRange(range => {
    let { from, to } = range;
    const n = mark.length;
    if (from === to) {
      // cursor logo antes da marca que fecha (acabou de digitar em negrito): sai da formatação
      const line = state.doc.lineAt(from);
      const opened = state.sliceDoc(line.from, from).split(mark).length - 1;
      if (state.sliceDoc(from, from + n) === mark && opened % 2 === 1) return { range: EditorSelection.cursor(from + n) };
      const word = state.wordAt(from);
      if (word) ({ from, to } = word);
    }
    const before = state.sliceDoc(Math.max(0, from - n), from), after = state.sliceDoc(to, to + n);
    // já marcado por fora: tira
    if (before === mark && after === mark && !(mark === '*' && state.sliceDoc(from - 2, from) === '**' && state.sliceDoc(to, to + 2) === '**' && state.sliceDoc(from - 3, from) !== '***')) {
      return { changes: [{ from: from - n, to: from }, { from: to, to: to + n }], range: EditorSelection.range(from - n, to - n) };
    }
    const inner = state.sliceDoc(from, to);
    // a seleção inclui as marcas: tira
    if (inner.length >= 2 * n && inner.startsWith(mark) && inner.endsWith(mark)) {
      return { changes: { from, to, insert: inner.slice(n, inner.length - n) }, range: EditorSelection.range(from, to - 2 * n) };
    }
    if (from === to) return { changes: { from, insert: mark + mark }, range: EditorSelection.cursor(from + n) };
    // não leva espaços das pontas para dentro da marca (Markdown não reconheceria)
    const lead = inner.length - inner.trimStart().length, trail = inner.length - inner.trimEnd().length;
    const a = from + lead, b = to - trail;
    return { changes: [{ from: a, insert: mark }, { from: b, insert: mark }], range: EditorSelection.range(a + n, b + n) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.format' }));
  return true;
}

const BLOCK = /^(\s{0,3})(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d{1,3}[.)]\s+)?/;

function linesOf(state: EditorState, range: SelectionRange) {
  const out = [];
  const first = state.doc.lineAt(range.from).number, last = state.doc.lineAt(range.to).number;
  for (let n = first; n <= last; n++) out.push(state.doc.line(n));
  return out;
}

/** Troca o marcador de bloco das linhas selecionadas (título, lista, tarefa, citação) — de novo no mesmo tira. */
export function setBlock(view: EditorView, kind: 'h1' | 'h2' | 'h3' | 'paragraph' | 'bullet' | 'numbered' | 'task' | 'quote'): boolean {
  const { state } = view;
  const prefixFor = (i: number) => ({ h1: '# ', h2: '## ', h3: '### ', paragraph: '', bullet: '- ', numbered: `${i + 1}. `, task: '- [ ] ', quote: '> ' })[kind];
  const is = (marker: string) => {
    if (kind === 'h1') return /^#\s/.test(marker);
    if (kind === 'h2') return /^##\s/.test(marker);
    if (kind === 'h3') return /^###\s/.test(marker);
    if (kind === 'task') return /\[[ xX]\]/.test(marker);
    if (kind === 'bullet') return /^[-*+]\s+$/.test(marker);
    if (kind === 'numbered') return /^\d/.test(marker);
    if (kind === 'quote') return /^>/.test(marker);
    return false;
  };
  const changes: ChangeSpec[] = [];
  const seen = new Set<number>();
  for (const range of state.selection.ranges) {
    const lines = linesOf(state, range).filter(l => !seen.has(l.number) && (l.text.trim() || range.from === range.to));
    lines.forEach(l => seen.add(l.number));
    const allAlready = lines.length > 0 && lines.every(l => is((BLOCK.exec(l.text)?.[2]) || ''));
    lines.forEach((line, i) => {
      const m = BLOCK.exec(line.text)!;
      const indent = m[1] || '', marker = m[2] || '';
      const next = allAlready ? '' : prefixFor(i);
      changes.push({ from: line.from + indent.length, to: line.from + indent.length + marker.length, insert: next });
    });
  }
  view.dispatch({ changes, scrollIntoView: true, userEvent: 'input.format' });
  return true;
}

/** Marca/desmarca a caixa da tarefa na linha do cursor. */
export function toggleTask(view: EditorView, pos?: number): boolean {
  const { state } = view;
  const line = state.doc.lineAt(pos ?? state.selection.main.head);
  const m = /^(\s*(?:>\s?)?[-*+]\s+\[)([ xX])\]/.exec(line.text);
  if (!m) return false;
  const at = line.from + m[1].length;
  view.dispatch({ changes: { from: at, to: at + 1, insert: m[2] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' });
  return true;
}

/** Divisor: linha "---" com linhas vazias em volta. */
export function insertRule(view: EditorView): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const insert = `${line.text.trim() ? '\n\n' : ''}---\n\n`;
  const at = line.text.trim() ? line.to : line.from;
  view.dispatch({ changes: { from: at, to: line.text.trim() ? at : line.to, insert }, selection: { anchor: at + insert.length }, scrollIntoView: true, userEvent: 'input' });
  return true;
}

/** Link: com texto selecionado vira [texto](), com o cursor no endereço; se a seleção já é um endereço, vira [](url). */
export function insertLink(view: EditorView, url?: string): boolean {
  const { state } = view;
  const tr = state.changeByRange(range => {
    const text = state.sliceDoc(range.from, range.to);
    if (url) return { changes: { from: range.from, to: range.to, insert: `[${text || url}](${url})` }, range: EditorSelection.cursor(range.from + (text || url).length + url.length + 4) };
    if (/^https?:\/\/\S+$/.test(text)) return { changes: { from: range.from, to: range.to, insert: `[](${text})` }, range: EditorSelection.cursor(range.from + 1) };
    return { changes: { from: range.from, to: range.to, insert: `[${text}]()` }, range: EditorSelection.cursor(range.from + text.length + 3) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.format' }));
  return true;
}

/** Marcação de cena: envolve a seleção em [ ] ou abre [ ] vazio com o cursor dentro. */
export function insertCue(view: EditorView, preset = ''): boolean {
  const { state } = view;
  const tr = state.changeByRange(range => {
    const text = state.sliceDoc(range.from, range.to);
    if (text) return { changes: [{ from: range.from, insert: '[' }, { from: range.to, insert: ']' }], range: EditorSelection.range(range.from + 1, range.to + 1) };
    const pad = range.from > 0 && !/\s/.test(state.sliceDoc(range.from - 1, range.from)) ? ' ' : '';
    return { changes: { from: range.from, insert: `${pad}[${preset}]` }, range: EditorSelection.cursor(range.from + pad.length + 1 + preset.length) };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input' }));
  return true;
}

export function runCommand(view: EditorView, cmd: WriterCommand): boolean {
  if (cmd in WRAP) return toggleWrap(view, WRAP[cmd]);
  switch (cmd) {
    case 'h1': case 'h2': case 'h3': case 'paragraph': case 'bullet': case 'numbered': case 'task': case 'quote': return setBlock(view, cmd);
    case 'rule': return insertRule(view);
    case 'link': return insertLink(view);
    case 'cue': return insertCue(view);
    case 'toggleTask': return toggleTask(view);
  }
  return false;
}
