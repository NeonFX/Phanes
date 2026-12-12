'use strict';
/**
 * O que o usuário está olhando no Phanes, para o agente que ele usa no próprio chat (Claude, Codex…).
 *
 * A conversa acontece no harness do usuário; o Phanes só diz ONDE. Duas formas:
 *  - Agora: o editor avisa (com folga) o projeto aberto, o playhead, os clipes selecionados e o trecho
 *    marcado (I/O na timeline ou texto selecionado na transcrição). "Corta isso", "deixa esse trecho
 *    mais quente" → o agente lê project action=context e sabe o que é "isso".
 *  - Referência copiada: "Copiar para o agente" gera uma linha curta para colar no chat, legível para a
 *    pessoa e com um endereço que o agente resolve. O endereço guarda uma âncora na mídia de origem
 *    (clipe + tempo da gravação), então continua apontando para a mesma fala depois de cortes antes dela.
 *
 * O "agora" fica num arquivo pequeno na pasta de configuração (o MCP roda em outro processo).
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, getDesktopDirectories } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const compositor = require('../../engine/compositor');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const r1 = v => Math.round((Number(v) || 0) * 10) / 10;
const num = v => (Number.isFinite(+v) ? +v : null);
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
/** 0:13.2 (minutos:segundos com décimo) */
const clock = t => { t = Math.max(0, +t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };
const mediaLabel = name => String(name || '').replace(/^m-[0-9a-f]{6,}_/i, '');
const squeeze = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s; };

const focusFile = () => path.join(getDesktopDirectories().configDir, 'editor-focus.json');

// ------------------------------------------------------------------------------------------------
// Agora (o editor avisa; o agente lê)
// ------------------------------------------------------------------------------------------------

function cleanRange(r) {
  const a = num(r?.start), b = num(r?.end);
  return a != null && b != null && b - a > 0.01 ? { start: r2(Math.max(0, a)), end: r2(b), source: ['marks', 'transcript', 'clips'].includes(r.source) ? r.source : 'marks' } : null;
}

function setLive(patch = {}) {
  const view = ['editor', 'home', 'closed'].includes(patch.view) ? patch.view : 'editor';
  const next = view === 'editor'
    ? {
        view, projectId: String(patch.projectId || '').slice(0, 80) || null,
        playhead: r2(Math.max(0, num(patch.playhead) || 0)), playing: Boolean(patch.playing),
        clipIds: Array.isArray(patch.clipIds) ? patch.clipIds.map(String).slice(0, 50) : [],
        range: cleanRange(patch.range)
      }
    : { view, projectId: null };
  if (next.view === 'editor' && !next.projectId) fail('INVALID_ARGUMENTS', 'projectId é obrigatório no editor.');
  next.at = new Date().toISOString();
  // Saiu de um projeto (outro projeto, tela inicial ou fechou): o que mudou nele até aqui aconteceu na frente do
  // usuário. Sem marcar, a tela inicial listava em "Precisa de você" a edição do agente que ele acabou de assistir.
  const prev = live();
  if (prev?.view === 'editor' && prev.projectId && (next.view !== 'editor' || next.projectId !== prev.projectId)) {
    try { if (storage.getProject(prev.projectId)) storage.updateProject(prev.projectId, { lastOpenedAt: next.at, _preserveUpdatedAt: true }); } catch { /* aviso a mais na tela inicial, nada se perde */ }
  }
  const file = focusFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next));
  fs.renameSync(tmp, file);
  return next;
}

function live() {
  try { return JSON.parse(fs.readFileSync(focusFile(), 'utf8')); } catch { return null; }
}

// ------------------------------------------------------------------------------------------------
// Conteúdo de um trecho
// ------------------------------------------------------------------------------------------------

function timelineWords(projectId, timeline) {
  try { return require('../speech/transcript-editing').words(projectId, timeline); } catch { return []; }
}

const isMedia = c => c.mediaName && c.type !== 'caption' && c.mediaKind !== 'image';
const covers = (c, t) => c.start <= t + 1e-6 && c.start + c.duration > t + 1e-6;

/** Clipe de mídia que serve de âncora no tempo t: o que toca a fala, senão o da faixa de vídeo mais baixa (principal). */
function anchorAt(timeline, words, t, srcAt = t) {
  const w = words.find(x => x.start <= t + 0.02 && x.end >= t - 0.02) || null;
  const order = new Map(timeline.tracks.map(tr => [tr.id, tr]));
  const pick = w ? timeline.clips.find(c => c.id === w.clipId) : null;
  const clip = pick && covers(pick, t) ? pick : timeline.clips.filter(c => isMedia(c) && covers(c, t))
    .sort((a, b) => {
      const ta = order.get(a.trackId), tb = order.get(b.trackId);
      const main = tr => (tr?.role === 'main' ? 0 : tr?.type === 'video' ? 1 : tr?.type === 'overlay' ? 2 : 3);
      return main(ta) - main(tb) || (tb?.index || 0) - (ta?.index || 0);
    })[0];
  if (!clip) return null;
  return { clipId: clip.id, src: r2(compositor.sourceTime(clip, Math.min(clip.duration, srcAt - clip.start))) };
}

/** Tempo na timeline (agora) de um ponto da gravação: pelo clipe-âncora, senão por qualquer clipe da mesma mídia. */
function locate(timeline, clipId, src, mediaName) {
  const inside = c => { const a = c.inPoint || 0, b = a + compositor.sourceSpan(c); return src >= a - 0.02 && src <= b + 0.02; };
  const at = c => r2(c.start + compositor.localTimeForSource(c, Math.min(Math.max(src, c.inPoint || 0), (c.inPoint || 0) + compositor.sourceSpan(c))));
  const own = timeline.clips.find(c => c.id === clipId);
  if (own && inside(own)) return { time: at(own), clip: own };
  const media = mediaName || own?.mediaName;
  if (!media) return null;
  const other = timeline.clips.find(c => c.mediaName === media && c.type !== 'caption' && inside(c));
  return other ? { time: at(other), clip: other } : null;
}

function describeClip(c, track, range) {
  const kind = c.type === 'text' ? 'texto' : c.type === 'audio' || c.mediaKind === 'audio' ? (track?.role === 'music' ? 'música' : track?.role === 'sfx' ? 'efeito sonoro' : 'áudio')
    : c.type === 'motion' ? 'animação' : c.type === 'graphic' ? 'gráfico' : c.type === 'adjustment' ? 'ajuste' : c.mediaKind === 'image' ? 'imagem' : 'vídeo';
  const end = c.start + c.duration;
  return {
    id: c.id, kind, track: track?.name || c.trackId,
    name: c.type === 'text' ? squeeze(c.text, 60) : mediaLabel(c.mediaName) || squeeze(c.name || c.label || c.componentId || '', 60) || null,
    start: r2(c.start), end: r2(end),
    ...(range && (c.start < range.start - 0.02 || end > range.end + 0.02) ? { partial: true } : {})
  };
}

/**
 * Descreve um ponto ou trecho da timeline (em tempo atual): fala, clipes, marcadores e proteções.
 * spec: { start, end } | { time }, com clipIds opcionais (seleção de clipes).
 */
function describe(projectId, spec, timeline = timelineEngine.getTimeline(projectId), words = timelineWords(projectId, timeline)) {
  const tracks = new Map(timeline.tracks.map(t => [t.id, t]));
  const moment = spec.time != null;
  const range = moment ? null : { start: spec.start, end: spec.end };
  const lo = moment ? spec.time : range.start, hi = moment ? spec.time : range.end;
  const out = moment ? { time: r2(spec.time), at: clock(spec.time) } : { start: r2(range.start), end: r2(range.end), at: `${clock(range.start)}–${clock(range.end)}`, seconds: r1(range.end - range.start) };

  // fala: no trecho, as palavras dentro; num ponto, a frase em volta (até ~6 palavras de cada lado)
  let said = [];
  if (moment) {
    const k = words.findIndex(w => w.end >= lo - 0.05);
    if (k >= 0 && words[k].start <= lo + 1.5) said = words.slice(Math.max(0, k - 6), k + 7);
  } else said = words.filter(w => { const m = (w.start + w.end) / 2; return m >= lo - 0.01 && m <= hi + 0.01; });
  if (said.length) out.speech = { text: squeeze(said.map(w => w.text).join(' '), 600), words: [said[0].i, said[said.length - 1].i] };

  const chosen = new Set(spec.clipIds || []);
  const hit = timeline.clips.filter(c => (chosen.size ? chosen.has(c.id) : moment ? covers(c, lo) : c.start < hi && c.start + c.duration > lo));
  const captions = hit.filter(c => c.type === 'caption');
  out.clips = hit.filter(c => c.type !== 'caption')
    .sort((a, b) => (tracks.get(a.trackId)?.index || 0) - (tracks.get(b.trackId)?.index || 0) || a.start - b.start)
    .slice(0, 20).map(c => describeClip(c, tracks.get(c.trackId), range));
  if (captions.length) out.captions = captions.length;
  if (chosen.size) out.selectedClips = [...chosen].filter(id => timeline.clips.some(c => c.id === id));

  const span = moment ? [lo - 0.5, hi + 0.5] : [lo, hi];
  const markers = (timeline.markers || []).filter(m => m.time >= span[0] && m.time <= span[1]).map(m => ({ time: r2(m.time), label: m.label || '' }));
  if (markers.length) out.markers = markers;
  const prot = (timeline.protectedRanges || []).filter(p => p.start < Math.max(hi, lo + 0.01) && p.end > lo).map(p => ({ start: r2(p.start), end: r2(p.end), note: p.note || 'trecho aprovado' }));
  if (prot.length) out.protected = prot;
  out.look = { tool: 'render_frame', time: r2(moment ? lo : (lo + hi) / 2) };
  return out;
}

// ------------------------------------------------------------------------------------------------
// Referências: phanes:<projeto>@<t0>[-<t1>][~<clipe>:<s0>[-<s1>]][+<clipe>,<clipe>]
// ------------------------------------------------------------------------------------------------

const REF = /phanes:(proj-[a-z0-9]+)@(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?(?:~([A-Za-z0-9_-]+):(\d+(?:\.\d+)?)(?:-(\d+(?:\.\d+)?))?)?(?:\+([A-Za-z0-9_,-]+))?/g;

function parseRefs(text) {
  const out = [];
  for (const m of String(text || '').matchAll(REF)) {
    out.push({
      handle: m[0], projectId: m[1],
      t0: +m[2], t1: m[3] != null ? +m[3] : null,
      anchor: m[4] ? { clipId: m[4], s0: +m[5], s1: m[6] != null ? +m[6] : null } : null,
      clipIds: m[7] ? m[7].split(',').filter(Boolean).slice(0, 50) : []
    });
  }
  return out;
}

/** Monta a referência para colar no chat. spec em tempo atual: {start,end} | {time}, clipIds opcionais. */
function makeRef(projectId, spec = {}) {
  const project = storage.getProject(projectId);
  if (!project) fail('NOT_FOUND', 'Projeto não encontrado.', 404);
  const timeline = timelineEngine.getTimeline(projectId);
  const words = timelineWords(projectId, timeline);
  const clipIds = (spec.clipIds || []).filter(id => timeline.clips.some(c => c.id === id));
  let s = null;
  if (num(spec.start) != null && num(spec.end) != null && +spec.end - +spec.start > 0.01) s = { start: +spec.start, end: +spec.end };
  else if (clipIds.length) {
    const cs = timeline.clips.filter(c => clipIds.includes(c.id));
    s = { start: Math.min(...cs.map(c => c.start)), end: Math.max(...cs.map(c => c.start + c.duration)) };
  } else s = { time: Math.max(0, num(spec.time) ?? 0) };
  if (clipIds.length) s.clipIds = clipIds;

  const moment = s.time != null;
  const a0 = anchorAt(timeline, words, moment ? s.time : s.start);
  // fim ancorado só quando cai no mesmo clipe (senão, a duração original resolve)
  let s1 = null;
  if (a0 && !moment) {
    const end = anchorAt(timeline, words, Math.max(s.start, s.end - 0.01), s.end);
    if (end && end.clipId === a0.clipId) s1 = end.src;
  }
  const handle = `phanes:${projectId}@${r2(moment ? s.time : s.start)}${moment ? '' : `-${r2(s.end)}`}`
    + (a0 ? `~${a0.clipId}:${a0.src}${s1 != null ? `-${s1}` : ''}` : '')
    + (clipIds.length ? `+${clipIds.join(',')}` : '');

  const focus = describe(projectId, s, timeline, words);
  let what = '';
  const picked = clipIds.length ? focus.clips.filter(c => clipIds.includes(c.id)) : [];
  if (picked.length) {
    const c = picked[0];
    what = c.kind === 'texto' ? `texto “${squeeze(c.name, 50)}”` : `${c.kind} ${c.name || ''}`.trim();
    if (picked.length > 1) what += ` +${picked.length - 1}`;
  } else if (focus.speech) what = `“${squeeze(focus.speech.text, 70)}”`;
  else if (focus.clips.length) {
    const c = focus.clips.find(x => x.kind === 'texto') || focus.clips[0];
    what = c.kind === 'texto' ? `texto “${squeeze(c.name, 50)}”` : `${c.kind} ${c.name || ''}`.trim();
    if (focus.clips.length > 1) what += ` +${focus.clips.length - 1}`;
  }
  const text = `[Phanes · ${squeeze(project.title || 'Sem título', 40)} · ${focus.at}${what ? ` · ${what}` : ''} · ${handle}]`;
  return { text, handle, focus: { ref: handle, ...focus } };
}

/** Resolve uma referência no estado ATUAL da timeline (segue a fala/clipe se a timeline mudou). */
function resolveRef(ref) {
  const project = storage.getProject(ref.projectId);
  if (!project) return { ref: ref.handle, status: 'missing', note: 'Projeto não encontrado.' };
  const timeline = timelineEngine.getTimeline(ref.projectId);
  const words = timelineWords(ref.projectId, timeline);
  const moment = ref.t1 == null;
  let s = moment ? { time: ref.t0 } : { start: ref.t0, end: ref.t1 };
  let status = 'ok', from = null;
  if (ref.anchor) {
    const own = timeline.clips.find(c => c.id === ref.anchor.clipId);
    const a = locate(timeline, ref.anchor.clipId, ref.anchor.s0, own?.mediaName);
    if (!a) status = own ? 'cut' : 'changed';
    else {
      const t0 = a.time;
      let t1 = moment ? null : t0 + (ref.t1 - ref.t0);
      if (!moment && ref.anchor.s1 != null) { const b = locate(timeline, a.clip.id, ref.anchor.s1, a.clip.mediaName); if (b && b.time > t0) t1 = b.time; }
      if (Math.abs(t0 - ref.t0) > 0.05 || (t1 != null && Math.abs(t1 - ref.t1) > 0.05)) { status = 'moved'; from = moment ? clock(ref.t0) : `${clock(ref.t0)}–${clock(ref.t1)}`; }
      s = moment ? { time: t0 } : { start: t0, end: Math.min(t1, timeline.duration || t1) };
    }
  }
  if (ref.clipIds.length) {
    const alive = ref.clipIds.filter(id => timeline.clips.some(c => c.id === id));
    if (alive.length) {
      s.clipIds = alive;
      if (!ref.anchor) { const cs = timeline.clips.filter(c => alive.includes(c.id)); s = { start: Math.min(...cs.map(c => c.start)), end: Math.max(...cs.map(c => c.start + c.duration)), clipIds: alive }; }
    } else if (status === 'ok') status = 'changed';
  }
  const note = {
    moved: `A timeline mudou: o trecho estava em ${from} e agora está aqui.`,
    cut: 'A fala/imagem desse trecho foi cortada da timeline; os tempos abaixo são os originais.',
    changed: 'O clipe dessa referência saiu da timeline; os tempos abaixo são os originais.'
  }[status];
  return { ref: ref.handle, status, ...(note ? { note } : {}), revision: timeline.revision, ...describe(ref.projectId, s, timeline, words) };
}

// ------------------------------------------------------------------------------------------------
// O que o agente lê (project action=context)
// ------------------------------------------------------------------------------------------------

/** "Agora" do usuário, descrito. Só quando o editor está no projeto pedido (ou nenhum foi pedido). */
function now(projectId = null) {
  const l = live();
  if (!l) return { view: 'unknown', note: 'O Phanes ainda não informou o que está na tela (editor fechado ou versão antiga).' };
  const ago = Math.max(0, Math.round((Date.now() - (Date.parse(l.at) || 0)) / 1000));
  if (l.view !== 'editor') return { view: l.view, secondsAgo: ago, note: l.view === 'home' ? 'O usuário está na tela inicial do Phanes, sem projeto aberto.' : 'O Phanes está fechado.' };
  if (projectId && l.projectId !== projectId) return { view: 'editor', projectId: l.projectId, secondsAgo: ago, note: 'O editor está em outro projeto.' };
  if (!storage.getProject(l.projectId)) return { view: 'editor', projectId: l.projectId, secondsAgo: ago, note: 'Projeto do editor não encontrado.' };
  const timeline = timelineEngine.getTimeline(l.projectId);
  const clipIds = (l.clipIds || []).filter(id => timeline.clips.some(c => c.id === id));
  let pointing = 'playhead', spec;
  if (l.range) { pointing = l.range.source === 'transcript' ? 'texto selecionado na transcrição' : 'trecho marcado (I/O)'; spec = { start: l.range.start, end: Math.min(l.range.end, timeline.duration || l.range.end) }; }
  else if (clipIds.length) {
    pointing = clipIds.length === 1 ? 'clipe selecionado' : `${clipIds.length} clipes selecionados`;
    const cs = timeline.clips.filter(c => clipIds.includes(c.id));
    spec = { start: Math.min(...cs.map(c => c.start)), end: Math.max(...cs.map(c => c.start + c.duration)), clipIds };
  } else spec = { time: timeline.duration ? Math.min(l.playhead || 0, timeline.duration) : l.playhead || 0 };
  return {
    view: 'editor', projectId: l.projectId, secondsAgo: ago, playing: l.playing || undefined,
    pointing, playhead: r2(l.playhead), revision: timeline.revision,
    ...describe(l.projectId, spec, timeline)
  };
}

module.exports = { editorFocus: { setLive, live, now, describe, makeRef, parseRefs, resolveRef, clock } };
