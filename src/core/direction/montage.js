'use strict';

/**
 * Montagem na batida — o tipo de edição em que a MÚSICA manda (recap, viagem, evento, esporte,
 * trailer, trechos musicais de vlog). Não havia caminho para isso: o Studio media batidas
 * (audio_detect_beats) mas nenhuma operação montava ou conferia cortes contra elas.
 *
 *   grid  → descobre o andamento da trilha (BPM conhecido da biblioteca, informado, ou detectado) e
 *           grava a grade em timeline.settings.beatGrid { bpm, offset } (tempo da timeline);
 *   build → distribui planos na grade: cada plano dura um número inteiro de tempos, segundo um
 *           padrão (crescendo, steady, impact, ou lista própria), com os trechos de cada fonte
 *           espalhados pelo material; a faixa principal recebe os clipes e a trilha entra em a2;
 *   snap  → move para a batida mais próxima os cortes de uma montagem feita à mão (roll edit: a
 *           duração total não muda).
 *
 * É mecanismo, não estilo: quais planos, em que ordem e com que padrão é decisão de quem edita.
 * retention action=audit (gêneros montage, trailer, vlog) confere o resultado em BEAT_SYNC e SHOT_LENGTH.
 */

const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const beatTrack = require('../audio/beat-track');

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

const PATTERNS = {
  crescendo: { label: 'Começa em 4 tempos, passa a 2, acelera para 1 e fecha num plano longo', phases: [[0.36, 4], [0.34, 2], [0.2, 1], [0.1, 8]] },
  steady: { label: 'Dois tempos por plano do começo ao fim (calmo e regular)', phases: [[1, 2]] },
  impact: { label: 'Um tempo por plano (peças de 15–30 s)', phases: [[0.9, 1], [0.1, 4]] },
  breathe: { label: 'Planos longos de 8 tempos com um bloco de 2 no meio (contemplativo)', phases: [[0.4, 8], [0.25, 2], [0.35, 8]] }
};

function mainTrackId(tl) { return (tl.tracks || []).find(t => t.type === 'video' && t.role === 'main')?.id || 'v1'; }
function musicClipOf(pid, tl) {
  const balance = require('../audio/audio-balance'), tracks = new Map(tl.tracks.map(t => [t.id, t]));
  return tl.clips.filter(c => !c.disabled && tracks.get(c.trackId)?.type === 'audio' && (() => { try { return balance.classify(pid, tl, c) === 'music'; } catch { return c.trackId === 'a2'; } })()).sort((a, b) => b.duration - a.duration)[0] || null;
}
/** BPM conhecido de uma cama da biblioteca a partir do nome de mídia do projeto (lib-<id>-<N>s.ext). */
function libraryBpm(mediaName) {
  const m = /^lib-(.+?)(?:-\d+s)?\.[a-z0-9]+$/i.exec(String(mediaName || '')); if (!m) return null;
  try { return require('../audio/sound-library').getSound(m[1])?.bpm || null; } catch { return null; }
}
/** Ajusta uma grade regular (período + fase) às batidas detectadas; devolve também a aderência. */
function fitGrid(times) {
  if (!times || times.length < 6) return null;
  const gaps = []; for (let i = 1; i < times.length; i++) { const d = times[i] - times[i - 1]; if (d >= 0.27 && d <= 1.5) gaps.push(d); }
  if (gaps.length < 4) return null;
  gaps.sort((a, b) => a - b);
  let period = gaps[gaps.length >> 1];
  // refino: o período que maximiza a concentração de fase (busca fina em torno da mediana)
  const score = p => { let sx = 0, sy = 0; for (const t of times) { const a = 2 * Math.PI * (t % p) / p; sx += Math.cos(a); sy += Math.sin(a); } return { r: Math.hypot(sx, sy) / times.length, phase: ((Math.atan2(sy, sx) / (2 * Math.PI)) * p + p) % p }; };
  let best = { p: period, ...score(period) };
  for (let k = -40; k <= 40; k++) { const p = period * (1 + k * 0.0015); const s = score(p); if (s.r > best.r) best = { p, ...s }; }
  period = best.p;
  while (60 / period > 180) period *= 2; while (60 / period < 60) period /= 2;
  const s = score(period);
  return { bpm: Math.round(600 / period) / 10, offset: r3(s.phase), confidence: r3(s.r), beats: times.length };
}

const montage = {
  PATTERNS,
  patterns() { return Object.entries(PATTERNS).map(([id, p]) => ({ id, label: p.label, phases: p.phases.map(([share, beats]) => ({ share, beatsPerShot: beats })) })); },

  /** Grade de batidas da trilha da timeline (ou de `music`, se ainda não estiver nela). */
  async grid(pid, { music, bpm, offset, dryRun = false, expectedRevision, client = 'montage', full = false } = {}) {
    const tl = timelineEngine.getTimeline(pid);
    const clip = music ? tl.clips.find(c => c.mediaName === music) || null : musicClipOf(pid, tl);
    const mediaName = music || clip?.mediaName;
    if (!mediaName && !(Number(bpm) > 0)) fail('MUSIC_REQUIRED', 'Não há trilha na timeline: informe music (mídia do projeto) ou bpm, ou use montage action=build com music.');
    const shift = clip ? clip.start - (clip.inPoint || 0) : 0; // tempo da mídia → tempo da timeline
    let g = null, source = null, measured = null;
    if (Number(bpm) > 0) { g = { bpm: clamp(Number(bpm), 40, 240), offset: Number(offset) || 0 }; source = 'informado'; }
    else if (libraryBpm(mediaName)) { g = { bpm: libraryBpm(mediaName), offset: 0, confidence: 1 }; source = 'biblioteca (BPM conhecido)'; }
    else {
      // medido no áudio: fluxo espectral + autocorrelação + batidas por programação dinâmica (beat-track)
      const a = await beatTrack.analyzeFile(mediaService.resolveMediaFile(pid, mediaName));
      if (!a) fail('BEATS_NOT_FOUND', `Não há pulso identificável em "${mediaName}" (fala, ambiente ou pads sem ataque). Informe bpm e offset, ou use uma trilha com pulso marcado.`);
      g = { bpm: a.bpm, offset: a.offset, confidence: a.confidence, ...(a.variable ? { times: a.times } : {}) };
      measured = { clarity: a.clarity, gridFit: a.gridFit, stable: a.stable, tempo: a.tempo, beats: a.beats, alternatives: a.alternatives, method: a.method };
      source = a.variable ? 'detectado (andamento variável: lista de batidas)' : 'detectado';
    }
    const beatLen = 60 / g.bpm;
    const grid = { bpm: g.bpm, offset: r3((((g.offset + shift) % beatLen) + beatLen) % beatLen), mediaName: mediaName || null, source, confidence: g.confidence ?? null, ...(g.times ? { times: g.times.map(t => r3(t + shift)) } : {}) };
    const note = measured && !measured.stable && !g.times ? 'Aderência baixa: as batidas medidas não seguem uma grade regular e o andamento também não varia de forma coerente. Confira ouvindo (render_preview) ou informe bpm/offset.'
      : g.times ? `Andamento variável (${measured.tempo.min}–${measured.tempo.max} BPM): a grade é a lista de batidas medidas, não uma fórmula. build, snap e a auditoria usam a lista.`
      : measured && (g.confidence ?? 1) < 0.45 ? 'Confiança baixa no andamento: confira ouvindo ou informe bpm/offset.' : undefined;
    // a lista de batidas não volta na resposta (pode ter centenas de instantes): fica em timeline.settings.beatGrid
    const publicGrid = { ...grid, ...(grid.times ? { times: undefined, beats: grid.times.length } : {}) };
    if (dryRun) return { ok: true, dryRun: true, grid: full ? grid : publicGrid, measured, note };
    const res = timelineEngine.applyOperations(pid, [{ type: 'setSettings', beatGrid: grid }], { client, tool: 'montage', summary: `Grade de batidas ${grid.bpm} BPM`, expectedRevision });
    return { ok: true, grid: publicGrid, measured, revision: res?.revision, note, next: 'montage action=build monta os planos na grade; action=snap ajusta cortes existentes; retention action=audit confere BEAT_SYNC.' };
  },

  /**
   * Monta planos na grade. sources: [{ mediaName, in?, out? }] (repita a mesma mídia com in/out diferentes
   * para escolher trechos); sem sources usa todos os vídeos/imagens do projeto, na ordem da biblioteca.
   */
  async build(pid, { music, sources, pattern = 'crescendo', duration, start = 0, bpm, offset, mute = true, push = true, replace = false, select = 'best', dryRun = false, expectedRevision, client = 'montage', transport } = {}) {
    let tl = timelineEngine.getTimeline(pid);
    const main = mainTrackId(tl);
    const occupied = tl.clips.some(c => c.trackId === main);
    if (occupied && !replace) fail('TRACK_NOT_EMPTY', `A faixa principal (${main}) já tem clipes. Use replace=true para remontar (a revisão anterior continua no histórico) ou action=snap para só ajustar os cortes.`);
    const media = await mediaService.listMedia(pid);
    const byName = new Map(media.map(m => [m.name, m]));
    // --- trilha: som da biblioteca (id), mídia do projeto, ou a que já está na timeline
    const ops = []; let musicInfo = null, grid = null;
    const soundLibrary = require('../audio/sound-library');
    const existing = musicClipOf(pid, tl);
    if (music && soundLibrary.getSound(music)) {
      const snd = soundLibrary.getSound(music);
      if (snd.category !== 'music') fail('NOT_MUSIC', `"${music}" não é uma trilha (categoria ${snd.category}).`);
      const len = clamp(Math.ceil(Number(duration) || 60), 8, 600);
      const placed = await require('../audio/sound-placement').placeSounds(pid, [{ soundId: music, start, duration: len + 2, volume: 0.9, fitToVideo: false }], tl, {});
      ops.push(...placed.ops); musicInfo = { soundId: music, bpm: snd.bpm, placed: true };
      grid = { bpm: Number(bpm) || snd.bpm, offset: Number(offset) || 0 };
    } else if (music) {
      const m = byName.get(music) || fail('MEDIA_NOT_FOUND', `Trilha "${music}" não está no projeto (media_import) nem na biblioteca (sound_library_list).`);
      const g = await this.grid(pid, { music, bpm, offset, dryRun: true, full: true });
      const onTl = tl.clips.find(c => c.mediaName === music);
      // fora da timeline a trilha vai entrar em `start`: a grade medida (tempo da mídia) anda junto
      const sh = onTl ? 0 : Number(start) || 0, bl0 = 60 / g.grid.bpm;
      grid = { bpm: g.grid.bpm, offset: r3((((g.grid.offset + sh) % bl0) + bl0) % bl0), confidence: g.grid.confidence, ...(g.grid.times ? { times: g.grid.times.map(t => r3(t + sh)) } : {}), note: g.note, measured: g.measured };
      if (!onTl) ops.push({ type: 'addClip', clipId: `mont-music-${Date.now().toString(36)}`, trackId: 'a2', mediaName: music, start, duration: Math.min(m.duration || 600, Number(duration) || m.duration || 600), volume: 0.9, fadeOut: 1.2 });
      musicInfo = { mediaName: music, bpm: grid.bpm, placed: !onTl };
    } else if (existing) {
      const g = tl.settings?.beatGrid?.bpm ? { grid: tl.settings.beatGrid } : await this.grid(pid, { bpm, offset, dryRun: true, full: true });
      grid = { bpm: g.grid.bpm, offset: g.grid.offset, ...(g.grid.times ? { times: g.grid.times } : {}) }; musicInfo = { mediaName: existing.mediaName, bpm: grid.bpm, placed: false };
    } else if (Number(bpm) > 0) { grid = { bpm: clamp(Number(bpm), 40, 240), offset: Number(offset) || 0 }; musicInfo = { bpm: grid.bpm, placed: false, note: 'Sem trilha: grade só pelo BPM informado. Adicione a música antes de exportar.' }; }
    else fail('MUSIC_REQUIRED', 'Informe music (id da biblioteca sonora, ex.: bed-drive, ou mídia do projeto) ou bpm. Montagem na batida precisa de uma trilha.');
    const beatLen = 60 / grid.bpm;
    // grade no tempo da timeline: som da biblioteca começa em `start`; mídia já tem offset calculado em grid()
    const gridOffset = musicInfo.soundId ? r3(((start + (Number(offset) || 0)) % beatLen + beatLen) % beatLen) : grid.offset;

    // --- fontes
    let list = Array.isArray(sources) && sources.length ? sources.map(s => typeof s === 'string' ? { mediaName: s } : { ...s }) : media.filter(m => (m.kind === 'video' || m.video || m.isImage || m.kind === 'image') && !/^lib-|^comp-|\.webm$/i.test(m.name) && m.name !== musicInfo.mediaName).map(m => ({ mediaName: m.name }));
    if (!list.length) fail('SOURCES_REQUIRED', 'Nenhuma fonte de imagem: importe vídeos/fotos (media_import) ou informe sources: [{ mediaName, in, out }].');
    for (const s of list) {
      const m = byName.get(s.mediaName) || fail('MEDIA_NOT_FOUND', `Fonte "${s.mediaName}" não está no projeto.`);
      s.image = Boolean(m.isImage || m.kind === 'image');
      s.max = s.image ? Infinity : Number(m.duration) || 0;
      s.in = clamp(Number(s.in) || 0, 0, Math.max(0, s.max - 0.2)); s.out = s.image ? Infinity : clamp(Number(s.out) || s.max, s.in + 0.2, s.max);
      if (!s.image && !(s.max > 0.2)) fail('SOURCE_TOO_SHORT', `"${s.mediaName}" não tem duração utilizável.`);
    }
    // --- duração e padrão
    const musicLen = musicInfo.soundId ? clamp(Math.ceil(Number(duration) || 60), 8, 600) : musicInfo.mediaName ? (byName.get(musicInfo.mediaName)?.duration || 0) : 0;
    const total = clamp(Number(duration) || musicLen || 60, 4, 1200);
    const custom = Array.isArray(pattern) ? pattern.map(Number).filter(n => n > 0 && n <= 64) : null;
    const P = custom?.length ? null : PATTERNS[pattern] || fail('UNKNOWN_PATTERN', `pattern: ${Object.keys(PATTERNS).join(', ')} ou uma lista de tempos por plano (ex.: [4,4,2,2,1,1,1,1])`);
    // batidas no tempo da timeline: grade regular (bpm + fase) ou a lista medida (andamento variável)
    const G = { bpm: grid.bpm, offset: gridOffset, ...(grid.times ? { times: grid.times } : {}) };
    const end = start + total, shots = [];
    const bl = beatTrack.gridBeats(G, start - 1e-3, end + beatLen * 70);
    if (bl.length < 3) fail('BEATS_NOT_FOUND', 'A grade não tem batidas neste intervalo.');
    let k = bl.findIndex(b => b >= start - 0.02); if (k < 0) k = bl.length - 1;
    let t = start, i = 0;
    const beatsFor = () => { if (custom) return custom[i % custom.length]; const pos = (t - start) / total; let acc = 0; for (const [share, n] of P.phases) { acc += share; if (pos < acc - 1e-6) return n; } return P.phases[P.phases.length - 1][1]; };
    const lenAt = j => bl[Math.min(bl.length - 1, j + 1)] - bl[Math.min(bl.length - 2, j)];
    while (t < end - lenAt(k) * 0.5 && i < 600 && k < bl.length - 1) {
      const n = beatsFor();
      // o primeiro plano absorve o trecho antes da primeira batida (anacruse)
      const pickup = i === 0 && bl[k] - start > 0.02;
      let stopIdx = Math.min(bl.length - 1, pickup ? k + n - 1 : k + n);
      if (bl[stopIdx] > end - lenAt(stopIdx) * 0.5) { // último plano: fecha na batida mais próxima do fim
        let j = k + (pickup ? 0 : 1); while (j < bl.length - 1 && Math.abs(bl[j + 1] - end) <= Math.abs(bl[j] - end)) j++;
        stopIdx = j;
      }
      const stop = bl[stopIdx];
      shots.push({ i, start: r3(t), duration: r3(stop - t), beats: Math.max(1, pickup ? stopIdx - k + 1 : stopIdx - k) });
      t = stop; k = stopIdx; i++;
    }
    // --- atribuição de fontes: rodízio; os trechos de cada fonte são espalhados pelo material
    const uses = new Map(); shots.forEach((s, k) => { const src = list[k % list.length]; s.src = src; uses.set(src, (uses.get(src) || 0) + 1); });
    // --- escolha dos trechos: o olheiro mede cada fonte e cada plano fica com o melhor trecho da sua faixa
    // do material (cronologia e variedade preservadas); select='spread' só espalha, sem olhar
    const chosen = new Map(), scouts = new Map(), selection = { mode: select === 'spread' ? 'spread' : 'best', sources: [] };
    if (selection.mode === 'best') {
      const scoutMod = require('../vision/shot-scout');
      for (const src of list) {
        const mine = shots.filter(x => x.src === src); if (src.image || !mine.length) continue;
        try {
          const sc = await scoutMod.scout(pid, src.mediaName); if (!sc) continue;
          scouts.set(src, sc);
          const picks = scoutMod.pick(sc, mine.map(x => Math.min(x.duration, Math.max(0.2, src.out - src.in))), { in: src.in, out: src.out });
          mine.forEach((x, n) => chosen.set(x, picks[n]));
          const sum = scoutMod.summarize(sc, { top: 1 });
          selection.sources.push({ mediaName: src.mediaName, score: sum.score, usable: sum.usable, internalCuts: sum.internalCuts, content: sum.content });
        } catch (e) { selection.sources.push({ mediaName: src.mediaName, error: String(e.message || e).slice(0, 140) }); }
      }
      // --- vizinhos quase iguais: dois planos seguidos com a mesma imagem (mesma pessoa, mesmo enquadramento) lêem
      // como salto, não como corte. O segundo procura outro trecho da fonte dele; se não houver, fica o aviso.
      const sim = (x, y) => { const a = chosen.get(x), b = chosen.get(y), sa = scouts.get(x.src), sb = scouts.get(y.src); return a && b && sa && sb && a.center !== undefined && b.center !== undefined ? scoutMod.lookalike(sa, a, sb, b) : 0; };
      let fixed = 0; const left = [];
      for (let k = 1; k < shots.length; k++) {
        const x = shots[k]; if (sim(shots[k - 1], x) < scoutMod.LOOKALIKE) continue;
        const sc = scouts.get(x.src), cur = chosen.get(x);
        const avoid = [shots[k - 1], shots[k + 1]].filter(y => y && chosen.get(y)?.center !== undefined && scouts.get(y.src)).map(y => scoutMod.sigOf(scouts.get(y.src), chosen.get(y).center));
        const taken = shots.filter(y => y !== x && y.src === x.src && chosen.get(y)).map(y => chosen.get(y));
        const alt = scoutMod.repick(sc, cur.duration, { in: x.src.in, out: x.src.out }, taken, avoid);
        if (alt && alt.near < scoutMod.LOOKALIKE && alt.score >= Math.max(0.3, cur.score - 0.25) && !taken.some(t => alt.start < t.start + t.duration && t.start < alt.start + alt.duration)) { chosen.set(x, { ...alt, moved: true }); fixed++; }
        else left.push(r3(x.start));
      }
      if (fixed) selection.lookalikeFixed = fixed;
      if (left.length) selection.lookalike = left;
    }
    const seen = new Map();
    const stamp = Date.now().toString(36);
    if (occupied && replace) ops.unshift({ type: 'clearTrack', trackId: main });
    for (const s of shots) {
      const src = s.src, n = uses.get(src), k = seen.get(src) || 0; seen.set(src, k + 1);
      const room = src.image ? 0 : Math.max(0, (src.out - src.in) - s.duration);
      const pk = chosen.get(s);
      const inPoint = src.image ? 0 : pk ? r3(clamp(pk.start, src.in, Math.max(src.in, src.max - 0.2))) : r3(src.in + room * (n > 1 ? k / (n - 1) : 0.35));
      const clipId = `mont-${stamp}-${s.i}`;
      const dur = src.image ? s.duration : Math.min(s.duration, Math.max(0.2, src.max - inPoint));
      ops.push({ type: 'addClip', clipId, trackId: main, mediaName: src.mediaName, start: s.start, duration: r3(dur), inPoint, ...(mute && !src.image ? { muted: true } : {}), notes: `montagem: ${s.beats} tempo(s)` });
      if (push && s.beats >= 2) ops.push({ type: 'applyCameraMove', clipId, preset: src.image ? 'ken-burns' : 'push-in', intensity: src.image ? 0.5 : 0.25 });
      Object.assign(s, { clipId, mediaName: src.mediaName, inPoint, short: dur < s.duration - 0.02 || undefined, ...(pk ? { score: pk.score, ...(pk.why ? { why: pk.why } : {}) } : {}) }); delete s.src;
    }
    ops.push({ type: 'setSettings', beatGrid: { bpm: grid.bpm, offset: gridOffset, mediaName: musicInfo.mediaName || null, source: musicInfo.soundId ? 'biblioteca (BPM conhecido)' : grid.times ? 'detectado (andamento variável: lista de batidas)' : 'montage', confidence: grid.confidence ?? null, ...(grid.times ? { times: grid.times } : {}) } });
    const plan = { bpm: grid.bpm, beatSeconds: r3(beatLen), offset: gridOffset, duration: r3(t - start), shots: shots.length, pattern: custom ? custom : pattern, music: musicInfo, list: shots };
    const weak = shots.filter(x => x.score !== undefined && x.score < 0.3), warnings = [];
    if (shots.some(x => x.short)) warnings.push('Há planos mais curtos que o intervalo porque a fonte acabou: passe in/out com mais material ou mais fontes.');
    if (weak.length) warnings.push(`${weak.length} plano(s) ficaram com trecho fraco (${[...new Set(weak.flatMap(x => x.why || ['nota baixa']))].slice(0, 4).join(', ')}): a fonte não tem trecho melhor nessa faixa. Troque a fonte ou passe in/out (montage action=scout mostra os melhores trechos).`);
    for (const x of selection.sources) if (x.usable !== undefined && x.usable < 0.25) warnings.push(`"${x.mediaName}" tem pouco material aproveitável (${Math.round(x.usable * 100)}% das janelas): confira antes de usar.`);
    if (selection.lookalike?.length) warnings.push('Cortes entre planos quase iguais em ' + selection.lookalike.slice(0, 6).join(', ') + ' s (mesma imagem dos dois lados): o corte parece salto. Passe fontes mais variadas, troque a ordem em sources ou cubra com um insert.');
    if (grid.note) warnings.push(grid.note);
    Object.assign(plan, { selection: { ...selection, scored: shots.filter(x => x.score !== undefined).length, meanScore: (() => { const v = shots.filter(x => x.score !== undefined).map(x => x.score); return v.length ? r3(v.reduce((a, b) => a + b, 0) / v.length) : null; })(), note: selection.mode === 'best' ? 'Nota técnica (nitidez, movimento, exposição, sem corte interno): tira o que é ruim, não sabe qual momento importa para a história.' : 'Trechos espalhados sem medir o material.' }, warnings: warnings.length ? warnings : undefined });
    if (dryRun) return { ok: true, dryRun: true, ...plan };
    const res = timelineEngine.applyOperations(pid, ops, { client, transport, tool: 'montage', summary: `Montagem na batida: ${shots.length} planos a ${grid.bpm} BPM`, expectedRevision });
    return { ok: true, ...plan, list: shots.slice(0, 80), revision: res?.revision || timelineEngine.getTimeline(pid).revision, next: 'Olhe a sequência (render_frame times=…) e troque os planos fracos (timeline_set_clip_properties inPoint / mediaName). Speed ramp e freeze no auge: timeline_set_speed_ramp, timeline_freeze_frame. Depois: retention action=audit genre=montage → sound_design → render_export.' };
  },

  /** Mede as fontes: nota técnica, quanto é aproveitável, melhores e piores trechos, tela × câmera. */
  async scout(pid, { sources, window } = {}) {
    const scoutMod = require('../vision/shot-scout');
    const media = await mediaService.listMedia(pid);
    const names = (Array.isArray(sources) && sources.length ? sources.map(x => typeof x === 'string' ? x : x.mediaName) : media.filter(m => (m.kind === 'video' || m.video) && !m.isImage && !/^lib-|^comp-/i.test(m.name) && !String(m.name).toLowerCase().endsWith('.webm')).map(m => m.name)).slice(0, 24);
    if (!names.length) fail('SOURCES_REQUIRED', 'Nenhum vídeo no projeto para medir.');
    const out = [];
    for (const name of [...new Set(names)]) {
      try { const sc = await scoutMod.scout(pid, name); out.push(sc ? scoutMod.summarize(sc, { window: clamp(Number(window) || 2.5, 0.5, 12) }) : { mediaName: name, note: 'imagem ou mídia sem vídeo: não há o que medir' }); }
      catch (e) { out.push({ mediaName: name, error: String(e.message || e).slice(0, 160) }); }
    }
    out.sort((a, b) => (b.score || 0) - (a.score || 0));
    return { ok: true, sources: out, measures: 'nitidez relativa à própria fonte, movimento entre quadros, exposição, cor e cortes internos (até 4 amostras/s)', note: 'Nota técnica: aponta o que é utilizável e o que evitar. Qual momento importa para a história é decisão sua — olhe best[] com render_frame/media_get_storyboard e passe sources: [{ mediaName, in, out }] quando quiser um trecho específico.', next: 'montage action=build (select=best, padrão, usa estas medidas; select=spread ignora).' };
  },

  /** Ajusta cortes existentes da faixa principal para a batida mais próxima (roll edit). */
  snap(pid, { maxShift, clipIds, dryRun = false, expectedRevision, client = 'montage', transport } = {}) {
    const tl = timelineEngine.getTimeline(pid), g = tl.settings?.beatGrid;
    if (!(g?.bpm > 0)) fail('GRID_REQUIRED', 'Sem grade de batidas: rode montage action=grid antes.');
    const main = mainTrackId(tl);
    // com clipIds: só os cortes que abrem esses clipes na faixa principal e, nas outras faixas, o clipe inteiro
    // desliza até a batida mais próxima (texto, B-roll, efeito sonoro), sem encostar no vizinho
    const only = Array.isArray(clipIds) && clipIds.length ? new Set(clipIds.map(String)) : null;
    const slides = [];
    if (only) {
      for (const c of tl.clips.filter(x => only.has(x.id) && x.trackId !== main && !x.locked && !x.disabled)) {
        const nb = beatTrack.nearestBeat(g, c.start), d = nb.time - c.start;
        const limit = clamp(Number(maxShift) || nb.beatLen * 0.5, 0.02, nb.beatLen * 0.5);
        if (Math.abs(d) < 0.012 || Math.abs(d) > limit || nb.time < 0) continue;
        const ns = nb.time, ne = nb.time + c.duration;
        const hit = tl.clips.some(o => o.id !== c.id && o.trackId === c.trackId && !only.has(o.id) && o.start < ne - 1e-3 && o.start + o.duration > ns + 1e-3);
        if (hit) continue;
        slides.push({ type: 'move', clipId: c.id, start: r3(ns), _from: c.start });
      }
    }
    const clips = tl.clips.filter(c => c.trackId === main && !c.disabled).sort((a, b) => a.start - b.start);
    const ops = [], moved = [];
    // fala: mover o corte não pode cortar uma palavra nem trazer de volta uma que a edição tirou
    const wordsOf = new Map();
    const speechIn = (clip, s0, s1) => {
      if (!clip.mediaName || clip.mediaKind === 'image' || clip.audio?.muted) return false;
      if (!wordsOf.has(clip.mediaName)) { let w = []; try { w = require('../speech/speech-editing').speechEditingService.words(pid, clip.mediaName) || []; } catch {} wordsOf.set(clip.mediaName, w); }
      const lo = Math.min(s0, s1), hi = Math.max(s0, s1);
      return wordsOf.get(clip.mediaName).some(w => w.end > lo + 0.02 && w.start < hi - 0.02);
    };
    let keptSpeech = 0;
    for (let i = 1; i < clips.length; i++) {
      const a = clips[i - 1], b = clips[i];
      if (only && !only.has(b.id)) continue;
      if (Math.abs(a.start + a.duration - b.start) > 0.05 || a.locked || b.locked || a.speedRamp || b.speedRamp) continue;
      const nb = beatTrack.nearestBeat(g, b.start), beat = nb.time, d = beat - b.start;
      const limit = clamp(Number(maxShift) || nb.beatLen * 0.5, 0.02, nb.beatLen * 0.5);
      if (Math.abs(d) < 0.012 || Math.abs(d) > limit) continue;
      const sp = Number(b.speed) || 1, spA = Number(a.speed) || 1;
      const aEnd = (a.inPoint || 0) + a.duration * spA, bIn = b.inPoint || 0;
      if (speechIn(a, aEnd, aEnd + d * spA) || speechIn(b, bIn, bIn + d * sp)) { keptSpeech++; continue; }
      // limites: b precisa ter material antes do inPoint (corte recua) e a precisa ter material depois (corte avança)
      if (d < 0 && b.mediaKind !== 'image' && (b.inPoint || 0) + d * sp < -0.002) continue;
      if (d > 0 && a.mediaKind !== 'image' && a.mediaDuration && (a.inPoint || 0) + (a.duration + d) * spA > a.mediaDuration + 0.01) continue;
      if (b.duration - d < 0.15 || a.duration + d < 0.15) continue;
      ops.push({ type: 'trim', clipId: a.id, duration: r3(a.duration + d) });
      ops.push({ type: 'trim', clipId: b.id, start: r3(beat), inPoint: b.mediaKind === 'image' ? b.inPoint || 0 : Math.max(0, r3((b.inPoint || 0) + d * sp)), duration: r3(b.duration - d) });
      moved.push({ at: r3(b.start), to: r3(beat), shift: r3(d), clipId: b.id });
      // os clipes seguintes leem os valores já ajustados
      a.duration += d; b.start = beat; b.inPoint = Math.max(0, (b.inPoint || 0) + d * sp); b.duration -= d;
    }
    for (const s of slides) { moved.push({ at: r3(s._from), to: s.start, shift: r3(s.start - s._from), clipId: s.clipId, slide: true }); ops.push({ type: 'move', clipId: s.clipId, start: s.start }); }
    const speechNote = keptSpeech ? `${keptSpeech} corte(s) ficaram onde estão porque mover cortaria ou devolveria fala.` : undefined;
    if (!moved.length) return { ok: true, moved: 0, keptSpeech, note: speechNote || 'Nenhum corte a ajustar: já estão na grade ou longe demais dela (maxShift).' };
    if (dryRun) return { ok: true, dryRun: true, wouldMove: moved.length, keptSpeech, cuts: moved, note: speechNote };
    const res = timelineEngine.applyOperations(pid, ops, { client, transport, tool: 'montage', summary: `${moved.length} cortes ajustados à batida`, expectedRevision });
    return { ok: true, moved: moved.length, keptSpeech, note: speechNote, cuts: moved.slice(0, 60), revision: res?.revision, next: 'retention action=audit para conferir BEAT_SYNC.' };
  }
};

module.exports = { montage, fitGrid, MONTAGE_PATTERNS: PATTERNS };
