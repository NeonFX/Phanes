'use strict';
/**
 * Tradução de legendas pelo agente conectado (MCP). O Phanes não traduz: entrega as legendas com tempo e
 * identificador (read) e aplica o texto que o agente escreveu (apply) numa transação que Ctrl+Z desfaz.
 * Nenhum texto sai do computador por conta do Phanes e não há modelo de tradução embutido.
 *
 * Saídas de apply: replace (troca o texto das legendas), newTrack (faixa nova, a original fica) ou srt (só o arquivo).
 */
const { timelineEngine } = require('../timeline/timeline-engine');
const subtitleFormats = require('./subtitle-formats');

// Velocidade de leitura confortável de legenda (caracteres por segundo). Acima de FAST o leitor não acompanha.
const COMFORT_CPS = 17;
const FAST_CPS = 20;

const fail = (code, message, statusCode = 400, extra = {}) => { throw Object.assign(new Error(message), { code, statusCode, ...extra }); };
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const cps = (text, duration) => round(String(text).replace(/\s+/g, ' ').trim().length / Math.max(0.2, duration), 1);

/** Código de idioma no formato pt, en, pt-BR, zh-Hans… Só entra no nome da faixa e do arquivo. */
function langTag(raw) {
  const tag = String(raw || '').trim();
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(tag)) fail('INVALID_TARGET_LANG', 'Informe targetLang como código de idioma: en, es, pt-BR, ja…');
  return tag;
}

/** Legendas da faixa escolhida, em ordem. Com mais de uma faixa de legenda, a faixa precisa ser dita. */
function captionScope(projectId, trackId) {
  const timeline = timelineEngine.getTimeline(projectId);
  const all = (timeline.clips || []).filter(c => c.type === 'caption');
  if (!all.length) fail('NO_CAPTIONS', 'Não há legendas na timeline para traduzir. Crie as legendas antes (captions action=generate ou add).');
  const tracks = [...new Set(all.map(c => c.trackId))].map(id => ({
    trackId: id,
    name: timeline.tracks.find(t => t.id === id)?.name || id,
    captions: all.filter(c => c.trackId === id).length
  }));
  if (trackId && !tracks.some(t => t.trackId === trackId)) fail('CAPTION_TRACK_NOT_FOUND', `A faixa "${trackId}" não tem legendas.`, 404, { tracks });
  if (!trackId && tracks.length > 1) fail('CAPTION_TRACK_REQUIRED', 'Há mais de uma faixa de legendas: informe trackId com a faixa a traduzir.', 409, { tracks });
  const scope = trackId || tracks[0].trackId;
  const clips = all.filter(c => c.trackId === scope).sort((a, b) => a.start - b.start);
  return { timeline, tracks, trackId: scope, clips };
}

/** O que o agente lê antes de traduzir: cada legenda com clipId, tempo e quanto texto cabe nela. */
function readForTranslation(projectId, { trackId = null } = {}) {
  const { timeline, tracks, trackId: scope, clips } = captionScope(projectId, trackId);
  return {
    trackId: scope,
    tracks,
    revision: timeline.revision,
    count: clips.length,
    captions: clips.map(c => ({
      clipId: c.id,
      start: round(c.start, 3),
      duration: round(c.duration, 3),
      text: String(c.text || ''),
      // quanto texto dá para ler no tempo desta legenda
      comfortChars: Math.max(8, Math.round(c.duration * COMFORT_CPS))
    })),
    next: 'Leia tudo antes de traduzir (studio action=guide topic=traducao). Depois: captions action=translate com targetLang, mode e translations=[{clipId,text}] para todas as legendas.'
  };
}

/** Aplica a tradução escrita pelo agente (ou devolve o SRT). Exige texto para todas as legendas da faixa. */
function applyTranslation(projectId, options = {}) {
  const targetLang = langTag(options.targetLang);
  const mode = options.mode;
  if (!['replace', 'newTrack', 'srt'].includes(mode)) fail('INVALID_MODE', 'mode deve ser replace (troca o texto), newTrack (faixa nova, a original fica) ou srt (só o arquivo).');
  const { timeline, trackId, clips } = captionScope(projectId, options.trackId || null);
  const list = Array.isArray(options.translations) ? options.translations : [];
  if (!list.length) fail('TRANSLATIONS_REQUIRED', 'Envie translations=[{clipId,text}] com o texto traduzido de cada legenda.');

  const known = new Set(clips.map(c => c.id));
  const byId = new Map();
  const unknown = [], empty = [], repeated = [];
  for (const item of list) {
    const id = String(item?.clipId || '');
    const text = String(item?.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!known.has(id)) { unknown.push(id || '(sem clipId)'); continue; }
    if (byId.has(id)) repeated.push(id);
    if (!text) empty.push(id);
    byId.set(id, text);
  }
  const missing = clips.filter(c => !byId.has(c.id)).map(c => c.id);
  if (unknown.length || empty.length || repeated.length || missing.length) {
    const parts = [
      missing.length ? `${missing.length} legenda(s) sem tradução` : '',
      empty.length ? `${empty.length} com texto vazio` : '',
      unknown.length ? `${unknown.length} clipId fora da faixa` : '',
      repeated.length ? `${repeated.length} clipId repetido` : ''
    ].filter(Boolean).join(', ');
    fail('TRANSLATIONS_INCOMPLETE', `Tradução incompleta: ${parts}. Nada foi alterado; leia de novo (captions action=translate sem translations) e envie todas.`, 400, {
      missing: missing.slice(0, 40), empty: empty.slice(0, 40), unknown: unknown.slice(0, 40), repeated: repeated.slice(0, 40)
    });
  }

  const items = clips.map(c => ({ clipId: c.id, start: c.start, duration: c.duration, text: byId.get(c.id) }));
  // medida, não bloqueio: quem decide encurtar é o agente
  const fastReading = items.filter(it => cps(it.text, it.duration) > FAST_CPS)
    .map(it => ({ clipId: it.clipId, start: round(it.start, 2), charsPerSecond: cps(it.text, it.duration), comfortChars: Math.max(8, Math.round(it.duration * COMFORT_CPS)) }));
  const report = { targetLang, count: items.length, fastReading: fastReading.slice(0, 60), ...(fastReading.length ? { note: `${fastReading.length} legenda(s) passam de ${FAST_CPS} caracteres por segundo: encurte o texto delas e aplique de novo.` } : {}) };

  if (mode === 'srt') {
    const srt = subtitleFormats.serialize(items.map(it => ({ start: it.start, end: it.start + it.duration, text: it.text })), 'srt');
    return { ok: true, mode, ...report, fileName: `legendas-${targetLang}.srt`, srt };
  }

  const meta = { expectedRevision: options.expectedRevision, client: options.client || 'mcp', transport: options.transport || 'mcp', tool: 'captions_translate' };
  if (mode === 'replace') {
    const res = timelineEngine.applyOperations(projectId, items.map(it => ({ type: 'setClip', clipId: it.clipId, text: it.text })),
      { ...meta, summary: `${items.length} legendas traduzidas (${targetLang})` });
    return { ok: true, mode, trackId, ...report, revision: res.revision };
  }

  // newTrack: a faixa original fica como está; a nova herda o estilo e sobe um pouco para as duas caberem na tela
  const first = clips[0];
  const newTrackId = `cap-${targetLang.toLowerCase().replace(/[^a-z0-9]+/g, '')}-${Date.now().toString(36).slice(-4)}`;
  const baseY = Number(first.transform?.y ?? 0.36);
  const y = round(baseY > 0 ? Math.max(-0.4, baseY - 0.12) : Math.min(0.4, baseY + 0.12), 3);
  const added = timelineEngine.applyOperations(projectId, [
    { type: 'addTrack', trackId: newTrackId, kind: 'caption', name: `Legendas (${targetLang})` },
    { type: 'addCaptions', trackId: newTrackId, replaceExisting: false, exactDuration: true, stylePreset: first.style?.preset, style: first.style ? { ...first.style } : undefined,
      captions: items.map(it => ({ text: it.text, start: it.start, duration: it.duration })) }
  ], { ...meta, summary: `Faixa de legendas em ${targetLang} (${items.length})` });
  const created = (added.timeline?.clips || []).filter(c => c.trackId === newTrackId);
  let revision = added.revision;
  if (created.length && options.stack !== false) {
    revision = timelineEngine.applyOperations(projectId, created.map(c => ({ type: 'setClip', clipId: c.id, transform: { y } })),
      { client: meta.client, transport: meta.transport, tool: meta.tool, summary: `Posicionar legendas em ${targetLang}` }).revision;
  }
  return { ok: true, mode, trackId: newTrackId, sourceTrackId: trackId, created: created.length, ...report, revision };
}

module.exports = { readForTranslation, applyTranslation, COMFORT_CPS, FAST_CPS };
