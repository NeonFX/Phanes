'use strict';
/**
 * Comentários com tempo → marcadores. A pessoa cola o que recebeu ("0:32 troca a música", uma conversa do
 * WhatsApp, anotações próprias) e cada linha com tempo vira um marcador naquele instante da timeline, numa
 * transação que Ctrl+Z desfaz. Tudo local: nada é enviado nem gerado para terceiros.
 */
const { safeId } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');

// etiqueta opcional no começo do comentário: "[Áudio] …" ou "[Áudio · Ana] …"
const CATEGORY = {
  ajuste: { label: 'Ajuste', color: '#e5484d' },
  corte: { label: 'Corte', color: '#f5a524' },
  audio: { label: 'Áudio', color: '#3e8ed0' },
  texto: { label: 'Texto', color: '#8e4ec6' },
  aprovado: { label: 'Aprovado', color: '#46a758' },
  geral: { label: 'Comentário', color: '#eeb879' }
};
const plain = s => String(s || '').trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

// 0:15 · 01:05 · 1:02:03 · 0:15,5 (sem dígito nem "dígito:" colado antes ou depois, para não pegar pedaço de número)
const STAMP = /(?<!\d|\d:)(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?(?!\d|:\d)/;
// cabeçalho de mensagem exportada do WhatsApp: "[12/09/2026, 14:32:10] Ana: …" ou "12/09/2026 14:32 - Ana: …"
const CHAT_HEAD = /^\[?\d{1,2}\/\d{1,2}\/\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?\]?\s*(?:-\s*)?([^:]{1,40}):\s*/i;

function stampSeconds(m) {
  const h = m[1] ? Number(m[1]) : 0, min = Number(m[2]), sec = Number(m[3]);
  if (sec > 59 || (m[1] && min > 59)) return null;
  return Math.round((h * 3600 + min * 60 + sec + (m[4] ? Number(`0.${m[4]}`) : 0)) * 1000) / 1000;
}

/** Lê o texto colado. Linha sem tempo continua o comentário anterior; antes do primeiro tempo, é ignorada. */
function parseComments(text) {
  const out = [];
  let skipped = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    let author = '';
    const head = CHAT_HEAD.exec(line);
    if (head) { author = head[1].trim(); line = line.slice(head[0].length).trim(); }
    const m = STAMP.exec(line);
    const time = m ? stampSeconds(m) : null;
    if (time === null) {
      if (out.length && !head) out[out.length - 1].text = `${out[out.length - 1].text} ${line}`.slice(0, 800);
      else skipped++;
      continue;
    }
    // o comentário é a linha sem o tempo e sem a pontuação ou o "aos/em/no" que o cercava
    const before = line.slice(0, m.index).replace(/(?:^|\s)(?:aos|ao|às|as|em|no|na|at|@)\s*[[(]?$/i, ' ').replace(/[[(]\s*$/, '');
    let body = `${before} ${line.slice(m.index + m[0].length)}`.replace(/^[\s\])}\-–—:;,.>]+/, '').replace(/\s+/g, ' ').trim();
    let category = 'geral';
    const tag = /^\[([^\]·]+)(?:\s*·\s*([^\]]+))?\]\s*(.*)$/.exec(body);
    if (tag && CATEGORY[plain(tag[1])]) {
      category = plain(tag[1]);
      if (tag[2]) author = tag[2].trim();
      body = tag[3].trim();
    }
    if (!body) { skipped++; continue; }
    out.push({ time, author: author.slice(0, 40), category, text: body.slice(0, 800) });
  }
  return { comments: out, skipped };
}

/** Cria um marcador por comentário. Tempo depois do fim do vídeo fica de fora (provável vídeo errado) e é contado. */
function importComments(projectId, text, { expectedRevision, client = 'web-ui', transport = 'rest-api' } = {}) {
  const pid = safeId(projectId);
  const timeline = timelineEngine.getTimeline(pid);
  const { comments, skipped } = parseComments(text);
  const fail = (code, message) => { throw Object.assign(new Error(message), { statusCode: 400, code }); };
  if (!comments.length) fail('NO_TIMED_COMMENTS', 'Nenhuma linha com tempo. Escreva o tempo e o comentário, por exemplo: 0:15 baixar a música.');
  const end = Number(timeline.duration) || 0;
  const inside = comments.filter(c => c.time <= end + 0.5);
  const outOfRange = comments.length - inside.length;
  if (!inside.length) fail('COMMENTS_OUT_OF_RANGE', `Os tempos passam do fim do vídeo (${Math.floor(end / 60)}:${String(Math.floor(end % 60)).padStart(2, '0')}). Confira se os comentários são deste vídeo.`);

  const ops = inside.map(c => {
    const meta = CATEGORY[c.category];
    const short = c.text.length > 60 ? `${c.text.slice(0, 57)}…` : c.text;
    // a nota só existe quando diz mais que o rótulo: tipo, autor ou o texto que não coube
    const note = [c.category !== 'geral' ? meta.label : '', c.author, c.text].filter(Boolean).join(' · ');
    return {
      type: 'addMarker',
      time: Math.round(Math.min(end, c.time) * 1000) / 1000,
      label: (c.author ? `${c.author}: ${short}` : short).slice(0, 96),
      ...(note !== short ? { note } : {}),
      color: meta.color,
      category: 'editorial'
    };
  });
  const res = timelineEngine.applyOperations(pid, ops, {
    expectedRevision, client, transport, tool: 'markers_import_comments',
    summary: `${ops.length} comentário${ops.length === 1 ? '' : 's'} com tempo → marcador${ops.length === 1 ? '' : 'es'}`
  });
  return { ok: true, imported: ops.length, outOfRange, skipped, revision: res.revision };
}

module.exports = { parseComments, importComments };
