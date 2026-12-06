'use strict';
/**
 * Estilo dos cortes (highlight_clips look): a legenda, o título, o movimento da câmera e o som de cada corte.
 *
 *  viral  — 1 a 3 palavras grandes (Inter 900, contorno e sombra dura), a palavra dita em amarelo e as de peso em
 *           verde; o zoom alterna a cada corte seco e a cada frase, e aproxima rápido na palavra de mais ênfase;
 *           trilha animada baixa e poucos efeitos (título e aproximações).
 *  boxed  — o mesmo movimento e som; a palavra dita ganha uma caixa colorida.
 *  clean  — frase inteira em caixa normal, karaokê suave; aproximação lenta em cada trecho; trilha calma, sem efeitos.
 *  plain  — como era antes: legenda do perfil, sem movimento nem trilha (o agente dirige o resto).
 *
 * Onde aproximar vem da fala medida (speech-emphasis: salto de volume e de altura, alongamento, pausas, palavras de
 * peso), não de um relógio. O zoom é da câmera do clipe (camera.zoom, em torno do centro da tela), separado do
 * enquadramento que acompanha o rosto (x/y/scale): os dois somam.
 */
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// efeitos dos visuais com movimento: um "pop" quando o título entra e um swoosh curto em cada aproximação, da
// biblioteca embutida (som conhecido e medido; impactos físicos e as bibliotecas locais ficam para o sound_design)
const SWOOSH = { title: ['ui-pop'], punch: ['swipe-short', 'whoosh-soft', 'swipe-short-2', 'whoosh-fast'] };
const LOOKS = {
  viral: { label: 'Viral', caption: 'cap-viral', chunk: { words: 3, chars: 16 }, motion: 'punchy', music: 'bed-drive', sfx: SWOOSH, title: 'pill' },
  boxed: { label: 'Destaque', caption: 'cap-boxed', chunk: { words: 3, chars: 18 }, motion: 'punchy', music: 'bed-drive', sfx: SWOOSH, title: 'pill-accent' },
  clean: { label: 'Limpo', caption: 'cap-clean', chunk: { words: 6, chars: 30 }, motion: 'gentle', music: 'bed-calm', sfx: false, title: 'soft' },
  plain: { label: 'Simples', caption: null, chunk: null, motion: null, music: null, sfx: false, title: null }
};
const LOOK_IDS = Object.keys(LOOKS);

/** O estilo pedido ou o padrão do formato: vertical e quadrado saem virais; 16:9 sai limpo. */
function lookOf(name, format) {
  if (LOOKS[name]) return name;
  return format === '16:9' ? 'clean' : 'viral';
}

/** Legenda do estilo (null: o caminho antigo, do perfil). Os tamanhos dos estilos são para 1080 de largura. */
function captionOf(tl, look) {
  const L = LOOKS[look];
  if (!L?.caption) return null;
  const P = require('../../engine/compositor').TEXT_PRESETS[L.caption];
  const { width: W, height: H } = tl.settings;
  const k = Math.min(W, H) / 1080;
  const style = Math.abs(k - 1) > 0.01 ? {
    fontSize: Math.round(P.style.fontSize * k),
    ...(P.style.strokeWidth ? { strokeWidth: Math.max(1, Math.round(P.style.strokeWidth * k)) } : {}),
    ...(P.style.shadowY ? { shadowY: Math.round(P.style.shadowY * k) } : {}),
    ...(P.style.shadowBlur ? { shadowBlur: Math.round(P.style.shadowBlur * k) } : {})
  } : null;
  return { preset: L.caption, ...(style ? { style } : {}), transform: { x: 0, y: Math.round(P.pos.y * H) } };
}

/** Título do corte (a frase do gancho no alto). null: o caminho antigo. */
function titleOp(tl, look, { clipId, text, start, duration }) {
  const L = LOOKS[look];
  if (!L?.title) return null;
  const { width: W, height: H } = tl.settings;
  const vertical = H > W;
  const u = Math.min(W, H) / 1080;
  // no vertical, logo abaixo da barra do aplicativo (~9% do alto): mais baixo, cai na testa ou nos olhos do recorte no rosto
  const base = { type: 'addText', clipId, text, start: r3(start), duration: r3(duration), transform: { x: 0, y: Math.round(-H * (vertical ? 0.385 : 0.34)) },
    animation: { in: { type: 'scale', duration: 0.28 }, out: { type: 'fade', duration: 0.2 } } };
  if (L.title === 'soft') {
    return { ...base, preset: 'callout', style: { fontFamily: 'Inter', weight: 800, bold: true, uppercase: false, fontSize: Math.round(50 * u), color: '#ffffff', strokeWidth: 0, shadowColor: '#000000', shadowBlur: Math.round(18 * u), shadowOpacity: 0.85, shadowY: 3, maxWidth: 0.82, align: 'center' },
      animation: { in: { type: 'fade', duration: 0.3 }, out: { type: 'fade', duration: 0.2 } } };
  }
  const accent = L.title === 'pill-accent';
  return { ...base, preset: 'pill', style: { fontFamily: 'Inter', weight: 900, bold: true, uppercase: false, fontSize: Math.round(54 * u), lineHeight: 1.1, color: accent ? '#ffffff' : '#111114',
    bgColor: accent ? '#ff2e63' : '#ffffff', bgOpacity: 1, bgPadding: Math.round(24 * u), bgRadius: Math.round(22 * u), shadowColor: '#000000', shadowBlur: Math.round(24 * u), shadowOpacity: 0.35, shadowY: Math.round(6 * u), maxWidth: 0.84, align: 'center' } };
}

/* ───────────────────────── movimento ───────────────────────── */

/**
 * Zoom da câmera por trecho (keyframes de camera.zoom em tempo do clipe). pieces: os trechos do vídeo de UM corte, em
 * ordem; sentences: { start } das frases; punches: { t } das palavras de ênfase escolhidas. contain: o trecho mostra
 * o quadro inteiro (tela, slide) — aproximação pequena para não cortar o que está na tela.
 */
function zoomPlan(pieces, { motion, sentences = [], punches = [] }) {
  const out = new Map();
  if (!motion) return out;
  let beat = 0; // alterna entre perto e longe a cada corte seco e a cada frase
  for (const p of pieces) {
    const dur = p.end - p.start;
    if (dur < 0.2) continue;
    const A = p.contain ? 0.035 : 0.1, P = p.contain ? 0.025 : 0.07, creep = p.contain ? 0.003 : 0.006; // creep: por segundo
    if (motion === 'gentle') {
      // aproximação lenta e contínua; o trecho seguinte recomeça (o corte seco esconde a volta)
      out.set(p.id, [{ t: 0, v: 1, e: 'linear' }, { t: r3(dur), v: r3(1 + Math.min(p.contain ? 0.02 : 0.05, (p.contain ? 0.004 : 0.012) * dur)), e: 'linear' }]);
      continue;
    }
    const level = () => 1 + (beat % 2 === 0 ? A : 0);
    let base = level(), segStart = p.start;
    const val = t => Math.min(1.26, base + creep * (t - segStart));
    const pts = [{ t: p.start, v: val(p.start), e: 'linear' }];
    const last = () => pts[pts.length - 1].t;
    const evs = [
      ...sentences.filter(s => s.start > p.start + 1.2 && s.start < p.end - 1).map(s => ({ t: s.start, kind: 'soft' })),
      ...punches.filter(x => x.t > p.start + 0.35 && x.t < p.end - 0.3).map(x => ({ t: x.t, kind: 'punch' }))
    ].sort((a, b) => a.t - b.t);
    for (const ev of evs) {
      if (ev.kind === 'soft') {
        if (ev.t - Math.max(segStart, last()) < 1.2) continue;
        pts.push({ t: ev.t, v: val(ev.t), e: 'quint-out' });
        beat++; base = level(); segStart = ev.t + 0.2;
        pts.push({ t: segStart, v: base, e: 'linear' });
      } else {
        const a = ev.t - 0.08;
        if (a <= last() + 0.15) continue;
        const from = val(a);
        pts.push({ t: a, v: from, e: 'expo-out' });
        base = Math.min(1.24, from + P); segStart = a + 0.22;
        pts.push({ t: segStart, v: base, e: 'linear' });
        ev.used = true;
      }
    }
    pts.push({ t: p.end, v: val(p.end), e: 'linear' });
    out.set(p.id, pts.filter(x => x.t >= p.start && x.t <= p.end + 1e-6).map(x => ({ t: r3(x.t - p.start), v: r3(x.v), e: x.e })));
    beat++;
  }
  return out;
}

/** As palavras que ganham aproximação: a mais forte de cada frase (ênfase clara), com folga entre uma e outra. */
function pickPunches(emph, from, to, gap = 2.6) {
  const list = (emph?.perSentence || []).filter(s => s.at >= from && s.at <= to && s.score >= 0.55).map(s => ({ t: s.at, score: s.score, word: s.word }));
  // ênfase muito forte fora da melhor de cada frase também conta
  for (const w of emph?.words || []) if (w.t >= from && w.t <= to && w.score >= 0.75 && !list.some(x => Math.abs(x.t - w.t) < 0.05)) list.push({ t: w.t, score: w.score, word: w.text });
  const out = [];
  for (const x of list.sort((a, b) => b.score - a.score)) if (out.every(o => Math.abs(o.t - x.t) >= gap)) out.push(x);
  return out.sort((a, b) => a.t - b.t);
}

/* ───────────────────────── passada depois da montagem ───────────────────────── */

/**
 * Aplica o movimento, a ênfase nas legendas, os efeitos e a trilha aos cortes recém-montados (depois do
 * enquadramento: o reenquadramento só mexe em clipes sem keyframes). cuts: [{ cutId, start, end }];
 * videoIds: [{ id, cutIndex }] dos trechos de vídeo.
 */
async function applyLook(pid, { look, cuts, videoIds, who = {}, job = {} }) {
  const L = LOOKS[look];
  if (!L || look === 'plain' || !cuts?.length) return { look, applied: false };
  const { timelineEngine } = require('../timeline/timeline-engine');
  let tl = timelineEngine.getTimeline(pid);
  const report = { look, punches: 0, zoomed: 0, emphasized: 0, sfx: 0, music: 0, notes: [] };
  const from = Math.min(...cuts.map(c => c.start)), to = Math.max(...cuts.map(c => c.end));
  let emph = null;
  try {
    job.step = 'Medindo a ênfase da fala';
    emph = await require('../speech/speech-emphasis').emphasis(pid, { from, to, limit: 200, minScore: 0.3 });
  } catch (e) { report.notes.push(`ênfase da fala não medida: ${String(e.message || e).slice(0, 120)}`); }
  job.step = 'Dando movimento aos cortes';
  const byId = new Map(tl.clips.map(c => [c.id, c]));
  const ops = [];
  const plans = [];
  cuts.forEach((cut, k) => {
    const pieces = videoIds.filter(v => v.cutIndex === k).map(v => byId.get(v.id)).filter(Boolean)
      .map(c => ({ id: c.id, start: c.start, end: c.start + c.duration, contain: Boolean(c.fill) })).sort((a, b) => a.start - b.start);
    const sentences = (emph?.perSentence || []).filter(s => s.start >= cut.start - 0.01 && s.start < cut.end);
    const punches = L.motion === 'punchy' ? pickPunches(emph, cut.start + 0.5, cut.end - 0.4) : [];
    const zooms = zoomPlan(pieces, { motion: L.motion, sentences, punches });
    for (const [clipId, kfs] of zooms) {
      ops.push({ type: 'setClip', clipId, props: { cameraAnchor: 'view' } });
      ops.push({ type: 'applyKeyframes', clipId, keyframes: { 'camera.zoom': kfs } });
      report.zoomed++;
    }
    report.punches += punches.length;
    plans.push({ cut, punches });
  });
  // palavras de peso na legenda (cor de ênfase): as de ênfase clara, no máximo uma por legenda
  const strong = (emph?.words || []).filter(w => w.score >= 0.6);
  if (strong.length) {
    for (const c of tl.clips) {
      if (c.type !== 'caption' || !Array.isArray(c.words) || !cuts.some(cut => c.cut === cut.cutId)) continue;
      let best = -1, bestScore = 0;
      c.words.forEach((w, i) => {
        const at = c.start + w.t;
        const hit = strong.find(x => Math.abs(x.t - at) < 0.09);
        if (hit && hit.score > bestScore && String(w.w).replace(/[^\p{L}\p{N}]/gu, '').length >= 3) { best = i; bestScore = hit.score; }
      });
      if (best >= 0) { ops.push({ type: 'setClip', clipId: c.id, props: { words: c.words.map((w, i) => (i === best ? { ...w, e: 1 } : (({ e, ...rest }) => rest)(w))) } }); report.emphasized++; }
    }
  }
  if (ops.length) {
    const r = timelineEngine.applyOperations(pid, ops, { ...who, expectedRevision: tl.revision, tool: 'highlight_clips', summary: `Cortes: movimento e ênfase (${LOOKS[look].label})` });
    tl = r.timeline;
  }
  // som: efeitos nos momentos (título e aproximações) e trilha baixa por corte
  try {
    job.step = 'Pondo som nos cortes';
    const s = await soundFor(pid, tl, { L, look, plans, who });
    report.sfx = s.sfx; report.music = s.music;
    if (s.note) report.notes.push(s.note);
  } catch (e) { report.notes.push(`som não aplicado: ${String(e.message || e).slice(0, 140)}`); }
  report.applied = true;
  return report;
}

/** Trilha arredondada para cima em passos de 30 s: poucas versões em disco, reaproveitadas entre montagens. */
const bedLength = cuts => Math.min(1200, Math.ceil((Math.max(...cuts.map(c => c.end - c.start)) + 1) / 30) * 30);

/**
 * Deixa prontos, sem travar o servidor, os sons e medições que o sound design e a trilha pedem de forma síncrona:
 * gera os sons numa worker thread e mede (FFmpeg assíncrono) os efeitos e a voz da gravação.
 */
async function warmSound(pid, tl, { L, plans }) {
  const soundLibrary = require('../audio/sound-library');
  const levels = require('../audio/audio-levels');
  const { mediaService } = require('../media/media-service');
  const sfxIds = new Set(L.sfx ? [...L.sfx.title, ...L.sfx.punch] : []);
  const want = [...sfxIds].map(id => ({ id }));
  if (L.music && plans.length) want.push({ id: L.music, duration: bedLength(plans.map(p => p.cut)) });
  const made = await soundLibrary.materializeAsync(want);
  const files = made.filter(m => m.file && sfxIds.has(m.id)).map(m => m.file);
  const voices = [...new Set(tl.clips.filter(c => c.type === 'media' && c.mediaName && plans.some(p => p.cut.cutId === c.cut)).map(c => c.mediaName))]
    .map(name => { try { return mediaService.resolveMediaFile(pid, name); } catch { return null; } }).filter(Boolean);
  for (const f of [...files, ...voices]) await levels.measureFileAsync(f);
}

async function soundFor(pid, tl, { L, look, plans, who }) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const out = { sfx: 0, music: 0 };
  await warmSound(pid, tl, { L, plans });
  if (L.sfx) {
    const events = [];
    for (const { cut, punches } of plans) {
      const head = tl.clips.find(c => c.cut === cut.cutId && c.type === 'text' && c.start <= cut.start + 0.05);
      if (head) events.push({ t: r3(cut.start + 0.06), kind: 'title-reveal', strength: 0.55, clipId: head.id, insert: false, sounds: L.sfx.title, label: 'título do corte' });
      for (const p of punches) events.push({ t: r3(p.t), kind: 'transition', strength: 0.35, insert: false, sounds: L.sfx.punch, label: `aproximação: ${p.word}` });
    }
    if (events.length) {
      const sd = require('../audio/sound-design-service').soundDesignService;
      const r = await sd.design(pid, { events, sources: ['builtin'], music: 'keep', replace: false, risers: false, dropouts: false, mode: 'short', maxPerMinute: 30, minSpacing: 0.5 }, { clientName: who.client || who.clientName, transport: who.transport });
      const placed = r?.placements || [];
      out.sfx = placed.length;
      // os efeitos são do corte: andam e saem junto com ele, e não vazam para o vizinho (cada corte vira um arquivo)
      const tag = new Map(), trims = [];
      const now = new Map(timelineEngine.getTimeline(pid).clips.map(c => [c.id, c]));
      for (const p of placed) {
        const cut = plans.find(x => p.hitAt >= x.cut.start - 0.05 && p.hitAt <= x.cut.end + 0.05)?.cut;
        const c = cut && now.get(p.clipId);
        if (!c) continue;
        if (!tag.has(cut.cutId)) tag.set(cut.cutId, []);
        tag.get(cut.cutId).push(c.id);
        const lead = Math.max(0, cut.start - c.start), end = Math.min(c.start + c.duration, cut.end);
        if (lead > 0.001 || end < c.start + c.duration - 0.001) trims.push({ type: 'trimClip', clipId: c.id, start: r3(c.start + lead), inPoint: r3((Number(c.inPoint) || 0) + lead), duration: r3(Math.max(0.05, end - c.start - lead)) });
      }
      if (tag.size) timelineEngine.applyOperations(pid, [...trims, ...[...tag].map(([cutId, clipIds]) => ({ type: 'tagCut', cutId, clipIds }))], { ...who, tool: 'highlight_clips', summary: 'Cortes: efeitos sonoros' });
    }
  }
  if (L.music) {
    tl = timelineEngine.getTimeline(pid);
    const soundLibrary = require('../audio/sound-library');
    const levels = require('../audio/audio-levels');
    const balance = require('../audio/audio-balance');
    const { mediaService } = require('../media/media-service');
    const tracks = new Map(tl.tracks.map(t => [t.id, t]));
    const isMusic = c => (c.type === 'audio' || tracks.get(c.trackId)?.type === 'audio') && Boolean(c.sfx?.music || tracks.get(c.trackId)?.role === 'music');
    const todo = plans.map(p => p.cut).filter(cut => !tl.clips.some(c => isMusic(c) && c.start < cut.end - 0.1 && c.start + c.duration > cut.start + 0.1));
    if (todo.length) {
      const longest = bedLength(todo);
      const mat = soundLibrary.materializeSound(L.music, { duration: longest });
      const mediaName = soundLibrary.projectMediaName(L.music, longest);
      const media = await mediaService.listMedia(pid);
      if (!media.some(m => m.name === mediaName)) await mediaService.importLocalMedia(pid, mat.file, { targetName: mediaName });
      const vref = balance.voiceReference(pid, tl);
      const volume = levels.musicGain({ analysis: { integratedLufs: mat.loudness?.integratedLufs }, voiceLufs: vref?.lufs ?? -18, under: 17, duckDb: 10 }) ?? 0.2;
      const ops = [];
      if (!tracks.has('a2')) ops.push({ type: 'addTrack', trackId: 'a2', kind: 'audio', role: 'music', name: 'Música' });
      for (const cut of todo) {
        const id = `${cut.cutId}m`;
        ops.push({ type: 'addMedia', clipId: id, mediaName, trackId: 'a2', start: r3(cut.start), duration: r3(cut.end - cut.start), inPoint: 0,
          audio: { volume, fadeIn: 0.25, fadeOut: 0.9 }, label: `Música · ${L.music} (corte)`, pass: 'audio', sfx: { auto: true, music: true, soundId: L.music, mode: 'short', look } });
        ops.push({ type: 'tagCut', cutId: cut.cutId, clipIds: [id] });
      }
      if (vref && !tl.settings?.audioDucking?.enabled) ops.push({ type: 'configureDucking', enabled: true, reductionDb: -10, musicTrackId: 'a2' });
      timelineEngine.applyOperations(pid, ops, { ...who, tool: 'highlight_clips', summary: 'Cortes: trilha' });
      out.music = todo.length;
    }
    if (todo.length < plans.length) out.note = `${plans.length - todo.length} corte(s) já tinham música: a trilha automática não entrou neles.`;
  }
  return out;
}

module.exports = { LOOKS, LOOK_IDS, lookOf, captionOf, titleOp, zoomPlan, pickPunches, applyLook };
