// Formatação ao vivo: o texto continua Markdown, mas fora da linha em edição os símbolos somem e o texto aparece
// formatado (títulos grandes, negrito, listas com marcador, caixas de tarefa clicáveis, marcações de cena em destaque).
// Na linha do cursor tudo volta a aparecer, para editar sem surpresa.
import { Facet, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { toggleTask } from './commands';

export interface PreviewConfig {
  /** Tempo de fala (s) de um trecho; null = nota (sem tempo por seção). */
  speech: ((text: string) => number) | null;
}
export const previewConfig = Facet.define<PreviewConfig, PreviewConfig>({ combine: v => v[v.length - 1] || { speech: null } });

const hide = Decoration.replace({});
const line = (cls: string) => Decoration.line({ class: cls });
const mark = (cls: string) => Decoration.mark({ class: cls });

class Bullet extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement('span'); s.className = 'wr-bullet'; s.textContent = '•'; return s; }
}
class Checkbox extends WidgetType {
  constructor(readonly done: boolean) { super(); }
  eq(o: Checkbox) { return o.done === this.done; }
  toDOM(view: EditorView) {
    const b = document.createElement('span');
    b.className = `wr-check${this.done ? ' done' : ''}`;
    b.setAttribute('role', 'checkbox');
    b.setAttribute('aria-checked', String(this.done));
    b.title = this.done ? 'Desmarcar' : 'Marcar como feito';
    b.addEventListener('mousedown', e => { e.preventDefault(); toggleTask(view, view.posAtDOM(b)); });
    return b;
  }
  ignoreEvent() { return true; }
}
class Rule extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement('span'); s.className = 'wr-rule'; return s; }
}
class SectionTime extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(o: SectionTime) { return o.label === this.label; }
  toDOM() { const s = document.createElement('span'); s.className = 'wr-sectime'; s.textContent = this.label; s.title = 'Tempo de fala desta seção'; return s; }
}

const clock = (s: number) => { const t = Math.round(s); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const SECTION = /^\s{0,3}(#{1,3})\s+\S/;
const CUE = /\[[^\]\n]*\](?!\()/g;
const HIGHLIGHT = /==(?=\S)([^\n]*?\S)==/g;

function build(view: EditorView): DecorationSet {
  const { state } = view;
  const decos: Range<Decoration>[] = [];
  const focused = view.hasFocus;
  const active = new Set<number>();
  if (focused) for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number, b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) active.add(n);
  }
  const isActive = (pos: number) => active.has(state.doc.lineAt(pos).number);
  const taken: [number, number][] = []; // trechos de código/links/tarefas: marcações [ ] não valem dentro deles

  // tempos por seção (só roteiro): do título até o próximo título de nível 1–3
  const cfg = state.facet(previewConfig);
  const sectionTimes = new Map<number, string>();
  if (cfg.speech && state.doc.length < 120000) {
    const heads: number[] = [];
    for (let n = 1; n <= state.doc.lines; n++) if (SECTION.test(state.doc.line(n).text)) heads.push(n);
    heads.forEach((n, i) => {
      const from = state.doc.line(n).to, to = i + 1 < heads.length ? state.doc.line(heads[i + 1]).from : state.doc.length;
      const secs = cfg.speech!(state.sliceDoc(from, to));
      if (secs >= 1) sectionTimes.set(n, clock(secs));
    });
  }

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from, to,
      enter: node => {
        const name = node.name;
        const h = /^ATXHeading(\d)$/.exec(name);
        if (h) {
          const level = Math.min(3, Number(h[1]));
          const ln = state.doc.lineAt(node.from);
          decos.push(line(`wr-h wr-h${level}`).range(ln.from));
          const t = sectionTimes.get(ln.number);
          if (t && Number(h[1]) <= 3) decos.push(Decoration.widget({ widget: new SectionTime(t), side: 1 }).range(ln.to));
          return;
        }
        switch (name) {
          case 'HeaderMark': {
            if (!isActive(node.from)) {
              const after = state.sliceDoc(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
              decos.push(hide.range(node.from, after));
            } else decos.push(mark('wr-markup').range(node.from, node.to));
            return;
          }
          case 'StrongEmphasis': decos.push(mark('wr-strong').range(node.from, node.to)); return;
          case 'Emphasis': decos.push(mark('wr-em').range(node.from, node.to)); return;
          case 'Strikethrough': decos.push(mark('wr-strike').range(node.from, node.to)); return;
          case 'InlineCode': taken.push([node.from, node.to]); decos.push(mark('wr-code').range(node.from, node.to)); return;
          case 'EmphasisMark': case 'StrikethroughMark': case 'CodeMark':
            decos.push(isActive(node.from) ? mark('wr-markup').range(node.from, node.to) : hide.range(node.from, node.to)); return;
          case 'Link': {
            const urlNode = node.node.getChild('URL');
            // "[corte]" sozinho o Markdown lê como link sem endereço: aqui é marcação de cena (tratada abaixo)
            if (!urlNode && state.sliceDoc(node.to - 1, node.to) === ']') return false;
            taken.push([node.from, node.to]);
            const url = urlNode ? state.sliceDoc(urlNode.from, urlNode.to) : '';
            decos.push(Decoration.mark({ class: 'wr-link', attributes: url ? { 'data-href': url, title: `${url}\nCtrl+clique para abrir` } : {} }).range(node.from, node.to));
            if (!isActive(node.from)) {
              for (let c = node.node.firstChild; c; c = c.nextSibling) if (c.name === 'LinkMark' || c.name === 'URL' || c.name === 'LinkTitle') decos.push(hide.range(c.from, c.to));
            }
            return false;
          }
          case 'Autolink': case 'URL': taken.push([node.from, node.to]); decos.push(mark('wr-link').range(node.from, node.to)); return;
          case 'Blockquote': {
            for (let p = node.from; p <= node.to;) { const l = state.doc.lineAt(p); decos.push(line('wr-quote').range(l.from)); p = l.to + 1; }
            return;
          }
          case 'QuoteMark':
            decos.push(isActive(node.from) ? mark('wr-markup').range(node.from, node.to) : hide.range(node.from, Math.min(node.to + (state.sliceDoc(node.to, node.to + 1) === ' ' ? 1 : 0), state.doc.lineAt(node.from).to)));
            return;
          case 'ListMark': {
            const text = state.sliceDoc(node.from, node.to);
            const ln = state.doc.lineAt(node.from);
            decos.push(line('wr-li').range(ln.from));
            const task = /^\s*\[[ xX]\]/.test(state.sliceDoc(node.to, node.to + 5));
            if (/^[-*+]$/.test(text) && !task && !isActive(node.from)) decos.push(Decoration.replace({ widget: new Bullet() }).range(node.from, node.to));
            else if (/^[-*+]$/.test(text) && task && !isActive(node.from)) decos.push(hide.range(node.from, node.to + 1));
            else decos.push(mark('wr-listmark').range(node.from, node.to));
            return;
          }
          case 'TaskMarker': {
            taken.push([node.from, node.to]);
            const done = /x/i.test(state.sliceDoc(node.from, node.to));
            const sel = state.selection.main;
            const inside = focused && sel.from <= node.to && sel.to >= node.from;
            if (!inside) decos.push(Decoration.replace({ widget: new Checkbox(done) }).range(node.from, node.to));
            if (done) { const ln = state.doc.lineAt(node.from); decos.push(line('wr-done').range(ln.from)); }
            return;
          }
          case 'HorizontalRule': {
            const ln = state.doc.lineAt(node.from);
            if (!isActive(node.from)) decos.push(Decoration.replace({ widget: new Rule() }).range(node.from, node.to));
            else decos.push(mark('wr-markup').range(node.from, node.to));
            decos.push(line('wr-hr').range(ln.from));
            return;
          }
          case 'FencedCode': case 'CodeBlock': {
            taken.push([node.from, node.to]);
            for (let p = node.from; p <= node.to;) { const l = state.doc.lineAt(p); decos.push(line('wr-codeblock').range(l.from)); p = l.to + 1; }
            return false;
          }
        }
        return;
      }
    });

    // ==destaque== e [marcações de cena]: o Markdown não conhece; acha por linha, fora de código, links e tarefas
    const inTaken = (a: number, b: number) => taken.some(([x, y]) => a < y && b > x);
    for (let pos = from; pos <= to;) {
      const ln = state.doc.lineAt(pos);
      const act = active.has(ln.number);
      for (const m of ln.text.matchAll(HIGHLIGHT)) {
        const a = ln.from + m.index!, b = a + m[0].length;
        if (inTaken(a, b)) continue;
        decos.push(mark('wr-mark').range(a, b));
        if (!act) { decos.push(hide.range(a, a + 2)); decos.push(hide.range(b - 2, b)); }
        else { decos.push(mark('wr-markup').range(a, a + 2)); decos.push(mark('wr-markup').range(b - 2, b)); }
      }
      if (!SECTION.test(ln.text)) for (const m of ln.text.matchAll(CUE)) {
        const a = ln.from + m.index!, b = a + m[0].length;
        if (inTaken(a, b) || b - a < 3) continue;
        decos.push(mark('wr-cue').range(a, b));
        if (!act) { decos.push(hide.range(a, a + 1)); decos.push(hide.range(b - 1, b)); }
        else { decos.push(mark('wr-markup').range(a, a + 1)); decos.push(mark('wr-markup').range(b - 1, b)); }
      }
      pos = ln.to + 1;
    }
  }
  return Decoration.set(decos, true);
}

export const livePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = build(view); }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state) || u.startState.facet(previewConfig) !== u.state.facet(previewConfig)) this.decorations = build(u.view);
  }
}, {
  decorations: v => v.decorations,
  eventHandlers: {
    mousedown(e, view) {
      // Ctrl+clique abre o link
      const a = (e.target as HTMLElement).closest('[data-href]');
      if (a && (e.ctrlKey || e.metaKey)) { e.preventDefault(); view.dom.dispatchEvent(new CustomEvent('wr-open-link', { detail: a.getAttribute('data-href') })); return true; }
      return false;
    }
  }
});
