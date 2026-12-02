'use strict';
/**
 * Formatos de legenda: SRT, WebVTT e ASS/SSA.
 *
 * Ler: detecta o formato pelo conteúdo (ou pelo nome do arquivo) e devolve trechos { start, end, text } em
 * segundos. Marcação de estilo dentro do texto (<i>, <c.cor>, {\an8}, \N) é retirada: o estilo das legendas
 * no Phanes vem do preset, não do arquivo.
 * Escrever: recebe os mesmos trechos. O ASS leva um estilo "Default" montado a partir do estilo da legenda
 * do projeto (fonte, tamanho, cores, contorno), para abrir parecido num player ou noutro editor.
 */

const FORMATS = ['srt', 'vtt', 'ass'];
const MIME = { srt: 'application/x-subrip', vtt: 'text/vtt', ass: 'text/x-ssa' };
const r3 = v => Math.round(v * 1000) / 1000;
const pad = (n, w = 2) => String(n).padStart(w, '0');

/** "1:02:03,450", "02:03.450", "0:00:01.50" → segundos (null quando não é um tempo). */
function parseClock(str) {
  const m = /(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?/.exec(String(str || ''));
  if (!m) return null;
  const frac = m[4] ? Number(`0.${m[4]}`) : 0;
  return r3((+m[1] || 0) * 3600 + (+m[2]) * 60 + (+m[3]) + frac);
}

function parts(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  return { h: Math.floor(ms / 3600000), m: Math.floor((ms % 3600000) / 60000), s: Math.floor((ms % 60000) / 1000), ms: ms % 1000 };
}
const srtTime = sec => { const p = parts(sec); return `${pad(p.h)}:${pad(p.m)}:${pad(p.s)},${pad(p.ms, 3)}`; };
const vttTime = sec => { const p = parts(sec); return `${pad(p.h)}:${pad(p.m)}:${pad(p.s)}.${pad(p.ms, 3)}`; };
const assTime = sec => { const cs = Math.max(0, Math.round(sec * 100)); return `${Math.floor(cs / 360000)}:${pad(Math.floor((cs % 360000) / 6000))}:${pad(Math.floor((cs % 6000) / 100))}.${pad(cs % 100)}`; };

const stripTags = text => String(text || '')
  .replace(/\{[^}]*\}/g, '')
  .replace(/<\/?[a-zA-Z][^>]*>/g, '')
  .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/[ \t]+/g, ' ').trim();

function detect(text, fileName = '') {
  const ext = /\.([a-z0-9]+)$/i.exec(String(fileName || ''));
  const body = String(text || '').replace(/^\uFEFF/, '');
  if (/^\s*WEBVTT/.test(body)) return 'vtt';
  if (/^\s*\[Script Info\]/im.test(body) || /^Dialogue:\s*/m.test(body)) return 'ass';
  if (ext) { const e = ext[1].toLowerCase(); if (e === 'vtt') return 'vtt'; if (e === 'ass' || e === 'ssa') return 'ass'; if (e === 'srt') return 'srt'; }
  return 'srt';
}

function push(out, start, end, text) {
  const clean = stripTags(text);
  if (clean && start !== null && end !== null && end > start) out.push({ index: out.length + 1, start, end, duration: r3(end - start), text: clean });
}

/** SRT e VTT têm o mesmo corpo: blocos separados por linha vazia, com uma linha "início --> fim". */
function parseCues(text, { vtt = false } = {}) {
  const out = [];
  for (const block of String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (vtt && /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const at = lines.findIndex(l => l.includes('-->'));
    if (at === -1) continue;
    const [a, b] = lines[at].split('-->');
    push(out, parseClock(a), parseClock(b), lines.slice(at + 1).join(' '));
  }
  return out;
}

/** ASS/SSA: só as linhas "Dialogue:", na ordem de campos que o "Format:" da seção [Events] declarar. */
function parseAss(text) {
  const out = [];
  let fields = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
  let inEvents = false;
  for (const raw of String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) { inEvents = /^\[events\]$/i.test(line); continue; }
    if (inEvents && /^Format:/i.test(line)) { fields = line.slice(7).split(',').map(f => f.trim().toLowerCase()); continue; }
    const m = /^Dialogue:\s*(.*)$/i.exec(line);
    if (!m) continue;
    // o texto é o último campo e pode ter vírgulas
    const cols = m[1].split(',');
    const n = fields.length;
    const row = cols.slice(0, n - 1).concat(cols.slice(n - 1).join(','));
    const get = name => row[fields.indexOf(name)];
    const body = String(get('text') || '').replace(/\\[Nn]/g, ' ').replace(/\\h/g, ' ');
    // desenho vetorial ({\p1}…) não é texto de legenda
    if (/\{[^}]*\\p[1-9]/.test(body)) continue;
    push(out, parseClock(get('start')), parseClock(get('end')), body);
  }
  return out.sort((a, b) => a.start - b.start).map((s, i) => ({ ...s, index: i + 1 }));
}

function parse(text, format) {
  const fmt = FORMATS.includes(format) ? format : detect(text);
  if (fmt === 'ass') return parseAss(text);
  return parseCues(text, { vtt: fmt === 'vtt' });
}

/** #rrggbb → &HAABBGGRR do ASS (alfa invertido: 00 = opaco). */
function assColor(hex, alpha = 1) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
  const [r, g, b] = m ? [m[1], m[2], m[3]] : ['ff', 'ff', 'ff'];
  const a = pad(Math.round((1 - Math.max(0, Math.min(1, alpha))) * 255).toString(16), 2);
  return `&H${a}${b}${g}${r}`.toUpperCase();
}

/**
 * items: [{ start, end, text }]. opts (só ASS): width, height, style { fontFamily, fontSize, primaryColor,
 * outlineColor, outlineWidth, bold, position: bottom|middle|top }.
 */
function serialize(items, format = 'srt', opts = {}) {
  const list = (items || []).filter(c => c && c.text && c.end > c.start).sort((a, b) => a.start - b.start);
  if (format === 'vtt') {
    return 'WEBVTT\n\n' + list.map((c, i) => `${i + 1}\n${vttTime(c.start)} --> ${vttTime(c.end)}\n${String(c.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n`).join('\n');
  }
  if (format === 'ass') {
    const W = Math.round(opts.width) || 1920, H = Math.round(opts.height) || 1080;
    const st = opts.style || {};
    const font = String(st.fontFamily || 'Arial').split(',')[0].replace(/["']/g, '').trim() || 'Arial';
    const size = Math.round(Number(st.fontSize) || Math.min(W, H) * 0.05);
    const outline = Math.max(0, Math.min(8, Number(st.outlineWidth ?? 2)));
    const align = st.position === 'top' ? 8 : st.position === 'middle' ? 5 : 2;
    const marginV = Math.round(H * 0.07);
    const head = [
      '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      `Style: Default,${font},${size},${assColor(st.primaryColor || '#ffffff')},${assColor(st.accentColor || st.primaryColor || '#ffffff')},${assColor(st.outlineColor || '#000000')},${assColor('#000000', 0.5)},${st.bold === false ? 0 : -1},0,0,0,100,100,0,0,1,${outline},0,${align},${Math.round(W * 0.05)},${Math.round(W * 0.05)},${marginV},1`,
      '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
    ];
    const rows = list.map(c => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${String(c.text).replace(/\r?\n/g, '\\N').replace(/[{}]/g, '')}`);
    return head.concat(rows).join('\n') + '\n';
  }
  return list.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
}

module.exports = { FORMATS, MIME, detect, parse, serialize, parseClock, stripTags };
