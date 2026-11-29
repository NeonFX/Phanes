// Editor de textos do Phanes (página Textos): CodeMirror 6 com formatação ao vivo sobre Markdown simples.
// Carregado sob demanda pela página legada (organizer.js) via `loadWriter()` do bundle React; se falhar, a página
// volta ao campo de texto simples. O arquivo guardado continua sendo o mesmo texto que o agente e o núcleo leem.
import { Annotation, Compartment, EditorSelection, EditorState, Transaction, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, keymap, placeholder, rectangularSelection, dropCursor } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, redo, undo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { codeFolding, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { runCommand, toggleTask, type WriterCommand } from './commands';
import { livePreview, previewConfig } from './livePreview';
import { focusMode, selectionBubble, slashSource, smartInput, smartPaste, typewriter } from './extras';
import './writer.css';

export type { WriterCommand };
export type WriterKind = 'script' | 'note';
export interface WriterSettings {
  focus: boolean;
  typewriter: boolean;
  smart: boolean;
  font: 'serif' | 'sans' | 'mono';
  size: number;
  width: 'narrow' | 'normal' | 'wide';
}
/** Mudança que veio de fora (outra versão do texto): não volta para quem já tem o texto. */
const external = Annotation.define<boolean>();

export const DEFAULT_SETTINGS: WriterSettings = { focus: false, typewriter: false, smart: true, font: 'serif', size: 18, width: 'normal' };

export interface WriterOptions {
  text: string;
  kind: WriterKind;
  settings?: Partial<WriterSettings>;
  /** Tempo de fala (s) de um trecho — para o tempo de cada seção do roteiro. */
  speechSeconds?: (text: string) => number;
  onChange?: (text: string) => void;
  onCursor?: (info: { head: number; from: number; to: number; selected: string }) => void;
  onSave?: () => void;
  onOpenLink?: (url: string) => void;
  onEscape?: () => boolean;
}

export interface Writer {
  readonly dom: HTMLElement;
  readonly view: EditorView;
  getText(): string;
  /** Troca o texto (ex.: versão vinda de outro lugar) mantendo cursor e desfazer. */
  setText(text: string): void;
  /** Carrega outro documento; `state` é o estado guardado dele (mantém o desfazer daquele texto). */
  load(text: string, kind: WriterKind, state?: EditorState | null): void;
  saveState(): EditorState;
  focus(): void;
  scrollToOffset(offset: number): void;
  selection(): { from: number; to: number; head: number; text: string };
  run(cmd: WriterCommand | 'find' | 'replace' | 'undo' | 'redo'): void;
  insert(text: string): void;
  /** Move o trecho [from, to) para a posição `at` (reordenar seções pelo sumário). */
  moveBlock(from: number, to: number, at: number): void;
  setKind(kind: WriterKind): void;
  setSettings(next: Partial<WriterSettings>): WriterSettings;
  settings(): WriterSettings;
  destroy(): void;
}

const phrases = EditorState.phrases.of({
  'Find': 'Buscar', 'Replace': 'Substituir', 'next': 'próximo', 'previous': 'anterior', 'all': 'todos',
  'match case': 'maiúsc./minúsc.', 'regexp': 'expressão regular', 'by word': 'palavra inteira', 'replace': 'substituir', 'replace all': 'substituir todos',
  'close': 'fechar', 'current match': 'ocorrência atual', 'replaced $ matches': '$ ocorrências substituídas', 'replaced match on line $': 'substituída na linha $',
  'on line': 'na linha', 'Go to line': 'Ir para a linha', 'go': 'ir', 'Folded lines': 'Linhas recolhidas', 'Unfolded lines': 'Linhas expandidas',
  'Fold line': 'Recolher', 'Unfold line': 'Expandir', 'Completions': 'Sugestões', 'Control character': 'Caractere de controle'
});

export function createWriter(opts: WriterOptions): Writer {
  let kind: WriterKind = opts.kind;
  let cfg: WriterSettings = { ...DEFAULT_SETTINGS, ...(opts.settings || {}) };
  const dom = document.createElement('div');
  dom.className = 'wr';
  const modes = new Compartment(), kindC = new Compartment();
  const speech = opts.speechSeconds || null;
  const kindExt = (): Extension => previewConfig.of({ speech: kind === 'script' ? speech : null });
  const modeExt = (): Extension => [cfg.focus ? focusMode : [], cfg.typewriter ? typewriter : []];

  const keys = keymap.of([
    { key: 'Mod-b', run: v => runCommand(v, 'bold') },
    { key: 'Mod-i', run: v => runCommand(v, 'italic') },
    { key: 'Mod-Shift-x', run: v => runCommand(v, 'strike') },
    { key: 'Mod-Shift-h', run: v => runCommand(v, 'highlight') },
    { key: 'Mod-e', run: v => runCommand(v, 'code') },
    { key: 'Mod-k', run: v => runCommand(v, 'link') },
    { key: 'Mod-Shift-m', run: v => runCommand(v, 'cue') },
    { key: 'Mod-Alt-1', run: v => runCommand(v, 'h1') },
    { key: 'Mod-Alt-2', run: v => runCommand(v, 'h2') },
    { key: 'Mod-Alt-3', run: v => runCommand(v, 'h3') },
    { key: 'Mod-Alt-0', run: v => runCommand(v, 'paragraph') },
    { key: 'Mod-Shift-8', run: v => runCommand(v, 'bullet') },
    { key: 'Mod-Shift-7', run: v => runCommand(v, 'numbered') },
    { key: 'Mod-Shift-9', run: v => runCommand(v, 'task') },
    { key: 'Mod-Shift-.', run: v => runCommand(v, 'quote') },
    { key: 'Mod-Enter', run: v => toggleTask(v) },
    { key: 'Mod-h', run: openSearchPanel },
    { key: 'Mod-s', run: () => { opts.onSave?.(); return true; } },
    { key: 'Tab', run: v => (/^\s*([-*+]|\d+[.)])\s/.test(v.state.doc.lineAt(v.state.selection.main.head).text) ? indentMore(v) : (v.dispatch(v.state.replaceSelection('    ')), true)) },
    { key: 'Shift-Tab', run: indentLess },
    { key: 'Escape', run: () => opts.onEscape?.() ?? false }
  ]);

  const extensions = (): Extension[] => [
    keys,
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    highlightActiveLine(),
    indentOnInput(),
    EditorView.lineWrapping,
    markdown({ base: markdownLanguage }),
    codeFolding({ placeholderText: '…' }),
    foldGutter({ markerDOM: open => { const s = document.createElement('span'); s.className = `wr-fold${open ? ' open' : ''}`; s.title = open ? 'Recolher seção' : 'Expandir seção'; return s; } }),
    livePreview,
    kindC.of(kindExt()),
    modes.of(modeExt()),
    smartInput(() => cfg.smart),
    smartPaste,
    selectionBubble,
    search({ top: true }),
    highlightSelectionMatches({ minSelectionLength: 3 }),
    autocompletion({ override: [slashSource(() => kind)], icons: false, defaultKeymap: true, closeOnBlur: true, activateOnTyping: true, aboveCursor: false, optionClass: () => 'wr-slash-opt' }),
    keymap.of([...completionKeymap, ...searchKeymap, ...foldKeymap, ...historyKeymap, ...defaultKeymap]),
    placeholder(kind === 'note' ? 'Escreva livremente… digite / para inserir' : 'Comece a escrever… digite / para seções e marcações de cena'),
    phrases,
    EditorView.contentAttributes.of({ spellcheck: 'true', lang: 'pt-BR', autocorrect: 'on', autocapitalize: 'sentences', 'aria-label': 'Texto' }),
    EditorView.updateListener.of(u => {
      if (u.docChanged && u.transactions.some(t => !t.annotation(external))) opts.onChange?.(u.state.doc.toString());
      if (u.selectionSet || u.docChanged) {
        const s = u.state.selection.main;
        opts.onCursor?.({ head: s.head, from: s.from, to: s.to, selected: s.empty ? '' : u.state.sliceDoc(s.from, s.to) });
      }
    }),
    EditorState.allowMultipleSelections.of(true)
  ];

  const newState = (text: string) => EditorState.create({ doc: text, extensions: extensions() });
  const view = new EditorView({ state: newState(opts.text), parent: dom });
  view.dom.addEventListener('wr-open-link', e => { const url = (e as CustomEvent<string>).detail; if (url && /^(https?:|mailto:)/i.test(url)) opts.onOpenLink?.(url); });

  const applyLook = () => {
    dom.dataset.font = cfg.font;
    dom.dataset.width = cfg.width;
    dom.style.setProperty('--wr-size', `${cfg.size}px`);
    dom.classList.toggle('wr-focus', cfg.focus);
  };
  applyLook();

  const api: Writer = {
    dom, view,
    getText: () => view.state.doc.toString(),
    setText(text) {
      const cur = view.state.doc.toString();
      if (cur === text) return;
      // troca só o miolo diferente: cursor e marcas fora dele ficam onde estavam
      let a = 0; while (a < cur.length && a < text.length && cur[a] === text[a]) a++;
      let b = 0; while (b < cur.length - a && b < text.length - a && cur[cur.length - 1 - b] === text[text.length - 1 - b]) b++;
      view.dispatch({ changes: { from: a, to: cur.length - b, insert: text.slice(a, text.length - b) }, annotations: [external.of(true), Transaction.addToHistory.of(true)] });
    },
    load(text, k, state) {
      kind = k;
      if (state && state.doc.toString() === text) {
        view.setState(state);
        view.dispatch({ effects: [kindC.reconfigure(kindExt()), modes.reconfigure(modeExt())] });
      } else view.setState(newState(text));
    },
    saveState: () => view.state,
    focus: () => view.focus(),
    scrollToOffset(offset) {
      const pos = Math.max(0, Math.min(offset, view.state.doc.length));
      view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 24 }) });
      view.focus();
    },
    selection() { const s = view.state.selection.main; return { from: s.from, to: s.to, head: s.head, text: view.state.sliceDoc(s.from, s.to) }; },
    run(cmd) {
      if (cmd === 'find' || cmd === 'replace') { openSearchPanel(view); return; }
      if (cmd === 'undo') { undo(view); return; }
      if (cmd === 'redo') { redo(view); return; }
      runCommand(view, cmd);
      view.focus();
    },
    insert(text) { view.dispatch(view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input' }); view.focus(); },
    moveBlock(from, to, at) {
      const doc = view.state.doc;
      if (at >= from && at <= to) return;
      // seções começam no início de uma linha; a última pode não terminar em quebra de linha
      let chunk = doc.sliceString(from, to);
      if (!chunk.endsWith('\n')) chunk += '\n';
      view.dispatch({ changes: [{ from, to }, { from: at, insert: chunk }], userEvent: 'move.section' });
      const target = at < from ? at : at - (to - from);
      view.dispatch({ selection: EditorSelection.cursor(Math.max(0, Math.min(target, view.state.doc.length))), effects: EditorView.scrollIntoView(Math.max(0, target), { y: 'start', yMargin: 24 }) });
    },
    setKind(k) { kind = k; view.dispatch({ effects: kindC.reconfigure(kindExt()) }); },
    setSettings(next) {
      cfg = { ...cfg, ...next };
      applyLook();
      view.dispatch({ effects: modes.reconfigure(modeExt()) });
      view.requestMeasure();
      return cfg;
    },
    settings: () => ({ ...cfg }),
    destroy() { view.destroy(); dom.remove(); }
  };
  return api;
}
