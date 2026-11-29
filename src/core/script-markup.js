/*
 * Marcação dos textos (tela Textos): Markdown simples + as convenções do roteiro.
 *   # / ## / ### Título   abre uma seção (não é fala)
 *   [marcação]            indicação de cena (não é fala); [texto](url) é link
 *   **negrito** *itálico* ~~riscado~~ ==destaque== `código`, listas (-, 1.), tarefas (- [ ]), citação (>), divisor (---)
 * Um só lugar decide o que é dito em voz alta: o núcleo (organizer, script-takes) e o navegador (página Textos,
 * teleprompter) usam este arquivo, para o tempo de fala e as tomadas baterem com o que a pessoa vê.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CSScriptMarkup = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const HEADING = /^\s{0,3}(#{1,3})\s+(.+?)\s*#*\s*$/;
  const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
  const LIST = /^(\s*)([-*+]|\d{1,3}[.)])\s+/;
  const TASK = /^\[([ xX])\]\s+/;
  const QUOTE = /^\s{0,3}(>\s?)+/;
  const LINK = /\[([^\]\n]*)\]\(([^)\s]*)\)/g;
  const CUE = /\[[^\]\n]*\]/g;

  /** Tira a formatação de uma linha comum (sem decidir sobre títulos e marcações). */
  function unformat(text) {
    return String(text)
      .replace(/`([^`\n]*)`/g, '$1')
      .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, '$2')
      .replace(/(~~|==)(?=\S)([^\n]*?\S)\1/g, '$2')
      .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, '$1$2')
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/g, '$1$2');
  }
  /** Marcadores de bloco no começo da linha: citação, item de lista, caixa de tarefa. */
  function blockless(line) {
    let s = String(line).replace(QUOTE, '');
    const li = LIST.exec(s);
    if (li) { s = s.slice(li[0].length); s = s.replace(TASK, ''); }
    return s;
  }
  /** O que se fala numa linha; null para título de seção (não é fala, abre uma seção). */
  function spokenLine(raw) {
    if (HEADING.test(raw)) return null;
    if (RULE.test(raw)) return '';
    const s = blockless(raw).replace(LINK, '$1').replace(CUE, ' ');
    return unformat(s).replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  }
  /** O texto falado do documento inteiro: sem títulos, marcações, links e formatação. */
  function spokenText(body) {
    return String(body || '').split('\n').map(spokenLine).filter(l => l !== null).join('\n')
      .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  /** Texto puro para exportar (.txt): mantém títulos e marcações, tira os símbolos de formatação. */
  function plainText(body) {
    return String(body || '').split('\n').map(raw => {
      const hd = HEADING.exec(raw);
      if (hd) return hd[2].toUpperCase();
      if (RULE.test(raw)) return '* * *';
      const li = LIST.exec(String(raw).replace(QUOTE, ''));
      const quote = QUOTE.test(raw) ? '    ' : '';
      let s = blockless(raw);
      if (li) {
        const t = TASK.exec(String(raw).replace(QUOTE, '').slice(li[0].length));
        s = `${li[1]}${/\d/.test(li[2]) ? li[2] : '•'} ${t ? (t[1] === ' ' ? '☐ ' : '☑ ') : ''}${s}`;
      }
      return quote + unformat(s.replace(LINK, (_, t, u) => (u && u !== t ? `${t} (${u})` : t)));
    }).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  /** Formatação de uma linha em HTML (texto escapado). `cues`: 'show' (destaca), 'hide' (some) ou 'keep'. */
  function inlineHtml(text, { cues = 'show', links = true } = {}) {
    const slots = [];
    const keep = html => `\u0000${slots.push(html) - 1}\u0000`;
    let s = String(text)
      .replace(/`([^`\n]*)`/g, (_, c) => keep(`<code>${esc(c)}</code>`))
      .replace(LINK, (_, t, u) => keep(links && /^(https?:|mailto:)/i.test(u) ? `<a href="${esc(u)}">${esc(t)}</a>` : esc(t)))
      .replace(CUE, c => (cues === 'hide' ? ' ' : keep(cues === 'show' ? `<span class="cue">${esc(c)}</span>` : esc(c))));
    s = esc(s)
      .replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, '<strong>$2</strong>')
      .replace(/~~(?=\S)([^\n]*?\S)~~/g, '<s>$1</s>')
      .replace(/==(?=\S)([^\n]*?\S)==/g, '<mark>$1</mark>')
      .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)]);
  }
  /** Documento em HTML limpo (imprimir/PDF, teleprompter). Blocos: títulos, parágrafos, listas, tarefas, citações, divisor. */
  function toHtml(body, opts = {}) {
    const out = [];
    let list = null, para = [];
    const flushPara = () => { if (para.length) { out.push(`<p>${para.map(l => inlineHtml(l, opts)).join('<br>')}</p>`); para = []; } };
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
    for (const raw of String(body || '').split('\n')) {
      const hd = HEADING.exec(raw);
      if (hd) { flushPara(); closeList(); out.push(`<h${hd[1].length}>${inlineHtml(hd[2], opts)}</h${hd[1].length}>`); continue; }
      if (!raw.trim()) { flushPara(); closeList(); continue; }
      if (RULE.test(raw)) { flushPara(); closeList(); out.push('<hr>'); continue; }
      const isQuote = QUOTE.test(raw), inner = String(raw).replace(QUOTE, '');
      const li = LIST.exec(inner);
      if (li) {
        flushPara();
        const kind = /\d/.test(li[2]) ? 'ol' : 'ul';
        if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
        let rest = inner.slice(li[0].length);
        const t = TASK.exec(rest);
        if (t) rest = rest.slice(t[0].length);
        out.push(`<li${t ? ` class="task${t[1] === ' ' ? '' : ' done'}"` : ''}>${t ? `<i class="box">${t[1] === ' ' ? '' : '✓'}</i>` : ''}${inlineHtml(rest, opts)}</li>`);
        continue;
      }
      closeList();
      if (isQuote) { flushPara(); out.push(`<blockquote>${inlineHtml(inner, opts)}</blockquote>`); continue; }
      if (opts.cues === 'hide' && !spokenLine(raw)) continue;
      para.push(raw);
    }
    flushPara(); closeList();
    return out.join('\n');
  }
  const countWords = value => (String(value || '').trim().match(/\S+/g) || []).length;

  return { HEADING, spokenLine, spokenText, plainText, inlineHtml, toHtml, unformat, countWords, escapeHtml: esc };
});
