'use strict';

/**
 * Evidência de revisão (Passagem E) — medições objetivas e locais da timeline editada.
 *
 * Nada aqui julga qualidade: o módulo reúne o que um editor olharia (texto como ficou depois dos cortes,
 * cada ponto de corte com as palavras dos dois lados, repetições, silêncios, ritmo dos planos, densidade de
 * gráficos e efeitos, nível da música contra a voz) e aponta desvios mensuráveis em relação ao perfil de
 * estilo. A decisão editorial continua com o agente.
 */

const compositor = require('../../engine/compositor');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const { speechEditingService: speech, fold } = require('../speech/speech-editing');
const styleProfiles = require('../direction/style-profiles');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const dbOf = g => (g > 0 ? 20 * Math.log10(g) : -99);
const STOP = new Set('a o as os um uma de da do das dos em na no nas nos por para pra com que e ou se eu voce isso este esta esse essa e the of to and in is it'.split(' '));

function activeProfile(projectId, planId) {
  const { creativePlanService } = require('../direction/creative-plan-service');
  const { productionService } = require('../production/production-service');
  const st = productionService.loadState(projectId);
  const id = planId || st.activePlanId;
  let plan = null;
  try { plan = id ? creativePlanService.load(projectId, id) : null; } catch {}
  let profile = null;
  try { if (plan?.direction?.styleProfile) profile = styleProfiles.resolveProfile(plan.direction.styleProfile, plan.direction.styleOverrides, styleProfiles.workspaceOf(projectId)); } catch {}
  return { plan, profile };
}

/** Palavras da timeline editada (tempo da timeline), a partir dos clipes com fala audível. */
function editedWords(timeline) {
  const out = [];
  const tracks = new Map(timeline.tracks.map(t => [t.id, t]));
  for (const c of timeline.clips) {
    if (!c.mediaName || c.mediaKind === 'image' || c.type === 'graphic') continue;
    const tr = tracks.get(c.trackId);
    if (!tr || tr.muted || tr.hidden && tr.type !== 'audio') continue;
    // vídeo com áudio destacado (J/L) fala pelo clipe de áudio ligado
    if (c.linkedAudioId) continue;
    if (c.audio?.muted || (c.audio?.volume ?? 1) <= 0.01) continue;
    if (tr.type !== 'video' && tr.type !== 'audio') continue;
    if (tr.type === 'video' && tr.id !== 'v1' && !c.linkedTo) continue; // B-roll é mudo por padrão
    const rec = mi.loadRecord(timeline.projectId, c.mediaName);
    if (!rec?.transcript?.file) continue;
    const sp = c.speed || 1;
    const srcIn = c.inPoint || 0;
    const srcOut = srcIn + compositor.sourceSpan(c);
    for (const w of mi.wordsInRange(timeline.projectId, c.mediaName, srcIn, srcOut)) {
      const ts = c.start + compositor.localTimeForSource(c, w.start);
      const te = c.start + compositor.localTimeForSource(c, w.end);
      if (te - ts < 0.02) continue;
      out.push({ text: String(w.word).trim(), token: fold(w.word).replace(/[^a-z0-9%$]/g, ''), start: r3(ts), end: r3(te), clipId: c.id, mediaName: c.mediaName, srcStart: w.start, srcEnd: w.end, p: w.probability });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function gather(projectId, opts = {}) {
  const timeline = timelineEngine.getTimeline(projectId);
  timeline.projectId = projectId;
  const { plan, profile } = activeProfile(projectId, opts.planId);
  const P = profile || styleProfiles.resolveProfile('youtube-dynamic');
  const total = timeline.duration || 0;
  const minutes = Math.max(total / 60, 1 / 6);
  const issues = [];
  const issue = (code, severity, category, message, extra = {}) => issues.push({ code, severity, category, message, ...extra });
  const want = new Set(opts.include?.length ? opts.include : ['editorial', 'visual', 'audio']);
  const out = { projectId, revision: timeline.revision, duration: r3(total), styleProfile: profile ? { id: profile.id, name: profile.name } : null, planId: plan?.id || null };

  // faixa principal: v1; em voice-over (v1 vazio, narração em a1 e imagem por cima) o fio é a narração
  let main = timeline.clips.filter(c => c.trackId === 'v1' && c.type !== 'graphic' && c.type !== 'motion').sort((a, b) => a.start - b.start);
  if (!main.length) main = timeline.clips.filter(c => c.trackId === 'a1' && c.mediaName).sort((a, b) => a.start - b.start);
  const words = editedWords(timeline);

  // relação imagem × fala: cada inserto (B-roll/plano sobre a narração) com o que é DITO naquele
  // intervalo e o que a imagem MOSTRA segundo a leitura semântica — evidência para o julgamento do agente
  if (want.has('visual')) {
    try {
      const sem = require('../vision/scene-semantics').sceneSemantics;
      const { semanticTokens } = require('../vision/scene-semantics');
      const mainIds = new Set(main.map(c => c.id));
      const visualTracks = new Set(timeline.tracks.filter(t => t.type === 'video' && !t.hidden).map(t => t.id));
      const inserts = timeline.clips.filter(c => c.mediaName && !mainIds.has(c.id) && visualTracks.has(c.trackId) && !c.disabled && !c.compositionId && c.type !== 'graphic' && c.type !== 'motion').sort((a, b) => a.start - b.start).slice(0, 60);
      const byMedia = new Map();
      const rows = [];
      for (const c of inserts) {
        if (!byMedia.has(c.mediaName)) byMedia.set(c.mediaName, sem.scenes(projectId, { mediaNames: [c.mediaName] }));
        const a = c.inPoint || 0, b = a + c.duration * (c.speed || 1);
        const says = words.filter(w => w.end > c.start && w.start < c.start + c.duration).map(w => w.text).join(' ');
        const scenes = byMedia.get(c.mediaName).filter(sc => sc.seg.end > a && sc.seg.start < b);
        const readings = scenes.map(sc => ({ sc, e: sem.entryFor(projectId, sc.seg.id) })).filter(x => sem.fresh(x.e, x.sc.record));
        const q = [...new Set(semanticTokens(says))];
        let best = { score: 0, matched: [] };
        for (const x of readings) { const r = sem.score(q, sem.fieldsOf(x.e, x.sc.seg)); if (r.score > best.score) best = r; }
        const row = { clipId: c.id, start: r3(c.start), end: r3(c.start + c.duration), media: c.mediaName, source: [r3(a), r3(b)], says: says.length > 200 ? says.slice(0, 200) + '…' : says || undefined,
          shows: readings.length ? readings.map(x => x.e.observed?.summary).filter(Boolean).join(' | ').slice(0, 300) : undefined, sceneIds: scenes.map(sc => sc.seg.id), read: readings.length > 0,
          lexicalLink: readings.length && q.length ? { score: best.score, terms: best.matched.map(m => m.term) } : undefined };
        rows.push(row);
      }
      if (rows.length) {
        out.insertRelation = rows;
        const unread = rows.filter(r => !r.read).length;
        if (unread) issue('INSERTS_UNREAD', 'info', 'visual', unread + ' inserto(s) sem leitura semântica: não dá para afirmar que a imagem tem relação com a fala (media_semantics pending → record).');
        const loose = rows.filter(r => r.read && r.says && (r.lexicalLink?.score || 0) === 0);
        if (loose.length) issue('INSERTS_WITHOUT_LEXICAL_LINK', 'info', 'visual', loose.length + ' inserto(s) sem termo em comum entre a fala e o que a imagem mostra (' + loose.slice(0, 4).map(r => r.clipId).join(', ') + '). Pode ser metáfora intencional — confira se a imagem explica a frase.', { clipIds: loose.map(r => r.clipId).slice(0, 12) });
      }
    } catch {}
  }

  /* ---------------------------------------------------------------- editorial */
  if (want.has('editorial')) {
    // transcrição editada em blocos (quebra em pausas ≥ 0,6 s ou pontuação final)
    const lines = [];
    let cur = [];
    const flush = () => { if (cur.length) lines.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map(w => w.text).join(' ') }); cur = []; };
    for (const w of words) {
      const prev = cur[cur.length - 1];
      if (prev && (w.start - prev.end > 0.6 || /[.!?…]$/.test(prev.text) || cur.length >= 18)) flush();
      cur.push(w);
    }
    flush();

    // pontos de corte na faixa principal
    const cuts = [];
    for (let i = 1; i < main.length; i++) {
      const A = main[i - 1], B = main[i];
      const t = B.start;
      const gap = r3(B.start - (A.start + A.duration));
      const aOut = (A.inPoint || 0) + A.duration * (A.speed || 1);
      const bIn = B.inPoint || 0;
      const before = words.filter(w => w.end <= t + 0.02 && w.start >= t - 4).slice(-4);
      const after = words.filter(w => w.start >= t - 0.02 && w.start <= t + 4).slice(0, 4);
      const wa = A.mediaName && A.mediaKind !== 'image' ? mi.wordAt(projectId, A.mediaName, aOut) : null;
      const wb = B.mediaName && B.mediaKind !== 'image' ? mi.wordAt(projectId, B.mediaName, bIn) : null;
      const sameSource = A.mediaName === B.mediaName && Math.abs(aOut - bIn) < 0.05;
      const cut = {
        time: r3(t), from: A.id, to: B.id, gap,
        kind: sameSource ? 'continuous' : A.mediaName === B.mediaName ? 'jump' : 'source-change',
        removedSourceSeconds: A.mediaName === B.mediaName ? r3(bIn - aOut) : null,
        before: before.map(w => w.text).join(' '), after: after.map(w => w.text).join(' '),
        inWord: Boolean(wa || wb), transition: B.transitionIn?.type && B.transitionIn.type !== 'none' ? B.transitionIn.type : null,
        jl: B.jlCut?.mode || null
      };
      if (wa) issue('CUT_INSIDE_WORD', 'warning', 'editorial', `O corte em ${r2(t)}s termina "${A.id}" dentro da palavra "${wa.word}".`, { timeRange: { start: r3(t - 0.3), end: r3(t) }, clipId: A.id });
      if (wb) issue('CUT_INSIDE_WORD', 'warning', 'editorial', `O corte em ${r2(t)}s começa "${B.id}" dentro da palavra "${wb.word}".`, { timeRange: { start: r3(t), end: r3(t + 0.3) }, clipId: B.id });
      if (cut.removedSourceSeconds !== null && cut.removedSourceSeconds < -0.08) issue('SOURCE_REPEATED_AT_CUT', 'warning', 'editorial', `O corte em ${r2(t)}s repete ${r2(-cut.removedSourceSeconds)}s da gravação (o trecho seguinte começa antes de onde o anterior terminou).`, { timeRange: { start: r3(t), end: r3(t - cut.removedSourceSeconds) }, clipId: B.id });
      if (gap > 0.04) issue('GAP_ON_MAIN', 'error', 'editorial', `Buraco de ${gap}s na faixa principal em ${r2(t - gap)}s.`, { timeRange: { start: r3(t - gap), end: r3(t) } });
      cuts.push(cut);
    }

    // repetições: n-gramas de palavras de conteúdo que aparecem mais de uma vez
    const content = words.filter(w => w.token.length > 2 && !STOP.has(w.token));
    const grams = new Map();
    for (let i = 0; i + 2 < content.length; i++) {
      const g = content.slice(i, i + 3);
      if (g[2].start - g[0].start > 4) continue;
      const key = g.map(w => w.token).join(' ');
      if (!grams.has(key)) grams.set(key, []);
      grams.get(key).push({ start: g[0].start, end: g[2].end });
    }
    const repetitions = [...grams.entries()].filter(([, v]) => v.length > 1).map(([k, v]) => ({ phrase: k, occurrences: v.map(x => ({ start: r2(x.start), end: r2(x.end) })) })).slice(0, 20);
    for (const rpt of repetitions) issue('REPEATED_PHRASE', 'warning', 'editorial', `"${rpt.phrase}" é dito ${rpt.occurrences.length}x no vídeo editado (${rpt.occurrences.map(o => `${o.start}s`).join(', ')}). Confira se é retomada que sobrou.`, { timeRange: { start: rpt.occurrences[1].start, end: rpt.occurrences[1].end } });

    // silêncios dentro do vídeo editado (sem fala), descontando o que está coberto por B-roll/gráfico
    const covered = (a, b) => timeline.clips.some(c => ((c.type === 'graphic' || c.type === 'motion') || c.trackId === 'v2') && c.start <= a + 0.05 && c.start + c.duration >= b - 0.05);
    const deadAir = [];
    const maxPause = Math.max(0.5, (P.pacing?.maxPauseSeconds || 0.4) * 2.5);
    const edges = [0, ...words.flatMap(w => [w.start, w.end]), total];
    for (let i = 0; i + 1 < edges.length; i += 2) {
      const a = edges[i], b = edges[i + 1];
      if (b - a >= maxPause && a < total - 0.1) deadAir.push({ start: r2(a), end: r2(b), seconds: r2(b - a), covered: covered(a, b), position: a < 0.05 ? 'start' : b > total - 0.05 ? 'end' : 'middle' });
    }
    for (const d of deadAir) {
      if (d.position === 'start' && d.seconds > (P.pacing?.firstSpeechWithin || 0.8) + 0.4 && !d.covered) issue('LATE_FIRST_WORD', 'warning', 'editorial', `A primeira fala só começa em ${d.end}s; o estilo pede fala em até ${P.pacing?.firstSpeechWithin}s.`, { timeRange: { start: d.start, end: d.end } });
      else if (d.position === 'middle' && d.seconds > maxPause * 1.6 && !d.covered) issue('DEAD_AIR', 'warning', 'editorial', `${d.seconds}s sem fala em ${d.start}s, sem B-roll ou gráfico cobrindo.`, { timeRange: { start: d.start, end: d.end } });
    }

    // hesitações e retomadas que ficaram dentro dos trechos usados
    const leftovers = [];
    for (const c of main) {
      if (!c.mediaName || c.mediaKind === 'image' || !mi.loadRecord(projectId, c.mediaName)?.transcript?.file) continue;
      const a = c.inPoint || 0, b = a + c.duration * (c.speed || 1);
      const res = speech.candidates(projectId, c.mediaName, { start: a, end: b });
      for (const cand of res.candidates || []) {
        if (cand.cut.start < a - 0.01 || cand.cut.end > b + 0.01) continue;
        const tl = r2(c.start + (cand.cut.start - a) / (c.speed || 1));
        leftovers.push({ id: cand.id, type: cand.type, recommend: cand.recommend, timelineTime: tl, removes: cand.removes, mediaName: c.mediaName, sourceCut: cand.cut, clipId: c.id });
        if (cand.recommend === 'cut') issue('DISFLUENCY_LEFT', 'warning', 'editorial', `${cand.type} "${String(cand.removes).slice(0, 60)}" ficou em ${tl}s (${c.id}).`, { timeRange: { start: tl, end: r2(tl + (cand.cut.end - cand.cut.start)) }, clipId: c.id, suggestedOperation: { hint: 'Adicione o intervalo de origem em removeRanges do item no plano e reaplique, ou use timeline_apply_operations (splitClip + deleteClips).', sourceRange: cand.cut } });
      }
    }

    // ritmo dos planos (troca de imagem na faixa principal ou B-roll por cima)
    const changes = new Set([0, total]);
    for (const c of timeline.clips) if ((c.trackId === 'v1' || c.trackId === 'v2') && c.type !== 'graphic' && c.type !== 'motion') { changes.add(r2(c.start)); changes.add(r2(c.start + c.duration)); }
    for (const c of timeline.clips) if (c.cameraMove?.preset === 'punch-in') changes.add(r2(c.start + (c.cameraMove.at || 0)));
    const pts = [...changes].filter(t => t >= 0 && t <= total).sort((a, b) => a - b);
    const shots = [];
    for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > 0.05) shots.push(r2(pts[i] - pts[i - 1]));
    const [lo, hi] = P.pacing?.targetShotSeconds || [2, 6];
    const longShots = [];
    for (let i = 1; i < pts.length; i++) if (pts[i] - pts[i - 1] > (P.pacing?.maxShotSeconds || 10)) longShots.push({ start: pts[i - 1], end: pts[i], seconds: r2(pts[i] - pts[i - 1]) });
    for (const s of longShots) issue('SHOT_TOO_LONG', 'info', 'editorial', `Plano de ${s.seconds}s sem mudança visual (${s.start}–${s.end}s); o estilo "${P.name}" sugere até ${P.pacing?.maxShotSeconds}s. Considere B-roll, gráfico ou punch-in.`, { timeRange: { start: s.start, end: s.end } });

    const wpm = words.length && total ? Math.round(words.length / (total / 60)) : 0;
    out.editorial = {
      editedTranscript: lines.map(l => ({ start: r2(l.start), end: r2(l.end), text: l.text })),
      wordCount: words.length, wordsPerMinute: wpm,
      cuts, cutCount: cuts.length,
      repetitions, deadAir, leftoverDisfluencies: leftovers.slice(0, 40),
      pacing: { shots: shots.length, avgShot: r2(shots.reduce((n, s) => n + s, 0) / Math.max(1, shots.length)), medianShot: r2(median(shots)), maxShot: r2(Math.max(0, ...shots)), target: [lo, hi], longShots }
    };
  }

  /* ---------------------------------------------------------------- visual */
  if (want.has('visual')) {
    const gfx = timeline.clips.filter(c => c.type === 'graphic').sort((a, b) => a.start - b.start);
    const caps = timeline.clips.filter(c => c.type === 'caption').sort((a, b) => a.start - b.start);
    const cams = timeline.clips.filter(c => c.cameraMove);
    const trans = timeline.clips.filter(c => c.transitionIn?.type && c.transitionIn.type !== 'none');
    // vídeos com menos de 1 min contam como 1 min: um único evento não vira "1,7/min" (mesma regra do compilador do plano)
    const perMin = n => r2(n / Math.max(1, minutes));
    if (perMin(gfx.length) > (P.graphics?.maxPerMinute || 6) * 1.25) issue('GRAPHICS_DENSITY_HIGH', 'warning', 'visual', `${gfx.length} componente(s) gráfico(s) (${perMin(gfx.length)}/min); o estilo sugere até ${P.graphics?.maxPerMinute}/min.`);
    for (let i = 1; i < gfx.length; i++) {
      const a = gfx[i - 1], b = gfx[i];
      if (b.start < a.start + a.duration - 0.1 && a.trackId !== b.trackId) issue('GRAPHICS_SIMULTANEOUS', 'info', 'visual', `"${a.id}" e "${b.id}" aparecem juntos em ${r2(b.start)}s; confira se disputam atenção.`, { timeRange: { start: r2(b.start), end: r2(Math.min(a.start + a.duration, b.start + b.duration)) } });
    }
    const punches = cams.filter(c => c.cameraMove.preset === 'punch-in').length;
    if (perMin(punches) > (P.camera?.punchIn?.perMinute || 3) * 1.5) issue('CAMERA_DENSITY_HIGH', 'warning', 'visual', `${punches} punch-in(s) (${perMin(punches)}/min); o estilo sugere até ${P.camera?.punchIn?.perMinute}/min.`);
    if (perMin(trans.length) > (P.transitions?.maxPerMinute || 4) * 1.5) issue('TRANSITIONS_DENSITY_HIGH', 'warning', 'visual', `${trans.length} transição(ões) (${perMin(trans.length)}/min); o estilo sugere até ${P.transitions?.maxPerMinute}/min.`);
    const capStats = caps.map(c => ({ id: c.id, start: r2(c.start), duration: r2(c.duration), chars: String(c.text || '').length, cps: r2(String(c.text || '').length / Math.max(0.1, c.duration)), words: c.words?.length || 0 }));
    const fast = capStats.filter(c => c.cps > 22 && c.chars > 8);
    for (const c of fast.slice(0, 8)) issue('CAPTION_FAST', 'warning', 'visual', `Legenda "${c.id}" exige ${c.cps} caracteres/s (difícil de ler).`, { timeRange: { start: c.start, end: r2(c.start + c.duration) }, clipId: c.id });
    // legenda é decisão editorial: só cobra ausência quando o USUÁRIO pediu legendas completas
    const capPref = (() => { try { return require('../direction/editorial-preferences').editorialPreferences.get(timeline.projectId || projectId).captions; } catch { return 'free'; } })();
    if (capPref === 'full' && words.length > 10 && !caps.length) issue('CAPTIONS_MISSING', 'warning', 'visual', 'O usuário pediu legendas completas (editorial_preferences), mas a timeline não tem nenhuma.');
    if (capPref === 'none' && caps.length) issue('CAPTIONS_AGAINST_PREFERENCE', 'warning', 'visual', `${caps.length} legenda(s) na timeline, mas o usuário escolheu "sem legendas".`);
    if (caps.length && words.length) {
      const capped = words.filter(w => caps.some(c => w.start >= c.start - 0.15 && w.start <= c.start + c.duration)).length;
      if (capped / words.length < 0.85) issue('CAPTION_COVERAGE_LOW', 'info', 'visual', `Só ${Math.round((capped / words.length) * 100)}% das palavras faladas têm legenda.`);
    }
    out.visual = {
      graphics: gfx.map(g => ({ id: g.id, component: g.component, start: r2(g.start), end: r2(g.start + g.duration), label: g.label })),
      graphicsPerMinute: r2(gfx.length / minutes),
      cameraMoves: cams.map(c => ({ clipId: c.id, preset: c.cameraMove.preset, at: r2(c.start + (c.cameraMove.at || 0)) })),
      transitions: trans.map(c => ({ clipId: c.id, type: c.transitionIn.type, at: r2(c.start) })),
      captions: { count: caps.length, kinetic: caps.filter(c => c.words?.length).length, maxCps: r2(Math.max(0, ...capStats.map(c => c.cps))), minDuration: r2(Math.min(...capStats.map(c => c.duration), 99)) },
      colorGraded: timeline.clips.filter(c => c.color && Object.values(c.color).some(v => Number(v))).length
    };
  }

  /* ---------------------------------------------------------------- áudio */
  if (want.has('audio')) {
    const tracks = new Map(timeline.tracks.map(t => [t.id, t]));
    const voiceClips = timeline.clips.filter(c => c.mediaName && !c.audio?.muted && (c.trackId === 'v1' || c.trackId === 'a1' || c.linkedTo));
    const lufsOf = n => mi.loadRecord(projectId, n)?.audio?.loudness?.integratedLufs;
    const voice = voiceClips.map(c => ({ v: lufsOf(c.mediaName), g: c.audio?.volume ?? 1 })).filter(x => Number.isFinite(x.v));
    const voiceLufs = voice.length ? r2(median(voice.map(x => x.v + dbOf(x.g)))) : null;
    const library = require('../audio/sound-library');
    const levelOf = c => {
      const m = /^lib-(.+?)(?:-(\d+)s)?\.(wav|m4a)$/.exec(c.mediaName || '');
      if (m) { try { return library.materializeSound(m[1], { duration: m[2] ? +m[2] : undefined }).loudness?.integratedLufs ?? null; } catch { return null; } }
      return lufsOf(c.mediaName) ?? null;
    };
    const duck = timeline.settings.audioDucking || {};
    const music = timeline.clips.filter(c => c.mediaName && tracks.get(c.trackId)?.type === 'audio' && (c.trackId === (duck.musicTrackId || 'a2'))).map(c => {
      const src = levelOf(c);
      const level = Number.isFinite(src) ? src + dbOf(c.audio?.volume ?? 1) : null;
      const underVoice = Number.isFinite(level) && Number.isFinite(voiceLufs) ? r2(voiceLufs - (level + (duck.enabled ? (duck.reductionDb || 0) : 0))) : null;
      return { clipId: c.id, mediaName: c.mediaName, start: r2(c.start), end: r2(c.start + c.duration), volume: c.audio?.volume ?? 1, estimatedLufs: Number.isFinite(level) ? r2(level) : null, dbUnderVoiceWhileSpeaking: underVoice };
    });
    const target = P.audio?.music?.levelUnderVoiceDb ?? 12;
    for (const m of music) {
      if (m.dbUnderVoiceWhileSpeaking === null) continue;
      if (m.dbUnderVoiceWhileSpeaking < target - 4) issue('MUSIC_TOO_LOUD', 'warning', 'audio', `A música "${m.clipId}" fica só ${m.dbUnderVoiceWhileSpeaking} dB abaixo da voz (meta ~${target} dB).`, { clipId: m.clipId, suggestedOperation: { type: 'setVolume', clipId: m.clipId, volume: r3(m.volume * Math.pow(10, (m.dbUnderVoiceWhileSpeaking - target) / 20)) } });
      else if (m.dbUnderVoiceWhileSpeaking > target + 8) issue('MUSIC_TOO_QUIET', 'info', 'audio', `A música "${m.clipId}" está ${m.dbUnderVoiceWhileSpeaking} dB abaixo da voz; pode estar inaudível (meta ~${target} dB).`, { clipId: m.clipId });
    }
    const sfx = timeline.clips.filter(c => c.mediaName && tracks.get(c.trackId)?.type === 'audio' && c.trackId !== (duck.musicTrackId || 'a2') && c.trackId !== 'a1' && !c.linkedTo && !/^amb/.test(c.trackId)).sort((a, b) => a.start - b.start);
    const sfxPerMin = r2(sfx.length / Math.max(1, minutes));
    // o estilo vale para o apresentador; inserts motion pedem densidade de formato (sound_design densityLimit)
    let sfxLim = (P.audio?.sfx?.perMinuteMax || 6) * 1.25, fmt = null;
    try { const d = require('../audio/sound-design-service').soundDesignService.densityLimit(projectId, timeline); if (d.maxPerMinute > sfxLim) { sfxLim = d.maxPerMinute; fmt = d.mode; } } catch {}
    if (sfxPerMin > sfxLim) issue('SFX_DENSITY_HIGH', 'warning', 'audio', `${sfx.length} efeito(s) (${sfxPerMin}/min); ${fmt ? `o formato ${fmt} sugere até ${r2(sfxLim)}/min` : `o estilo sugere até ${P.audio?.sfx?.perMinuteMax}/min`}.`);
    for (let i = 2; i < sfx.length; i++) if (sfx[i].mediaName === sfx[i - 1].mediaName && sfx[i].mediaName === sfx[i - 2].mediaName) { issue('SFX_REPEATED_FILE', 'info', 'audio', `"${sfx[i].mediaName}" toca 3x seguidas; alterne arquivos.`, { clipId: sfx[i].id }); break; }
    const sfxNearCut = sfx.map(s => {
      const peak = (() => { const m = /^lib-(.+?)\.(wav)$/.exec(s.mediaName); return m ? library.peakTime(m[1]) : null; })();
      const at = s.start + (Number.isFinite(peak) ? Math.max(0, peak - (s.inPoint || 0)) : 0);
      const near = [...timeline.clips.filter(c => c.trackId === 'v1' || c.trackId === 'v2' || (c.type === 'graphic' || c.type === 'motion')).map(c => c.start)].reduce((best, t) => Math.abs(t - at) < Math.abs(best - at) ? t : best, Infinity);
      return { clipId: s.id, mediaName: s.mediaName, peakAt: r2(at), nearestVisualEvent: Number.isFinite(near) ? r2(near) : null, offset: Number.isFinite(near) ? r2(at - near) : null, volume: s.audio?.volume ?? 1 };
    });
    for (const s of sfxNearCut) if (s.offset !== null && Math.abs(s.offset) > 0.6) issue('SFX_NOT_ON_ACTION', 'info', 'audio', `O efeito "${s.clipId}" (${s.peakAt}s) não coincide com corte, B-roll ou gráfico (mais próximo a ${s.offset}s). SFX devem acompanhar algo visível.`, { clipId: s.clipId });
    out.audio = {
      voiceLufs, loudnessTarget: P.audio?.loudnessTarget ?? -14, truePeakMax: P.audio?.truePeakMax ?? -1.5,
      ducking: duck.enabled ? { reductionDb: duck.reductionDb, musicTrackId: duck.musicTrackId, voiceTrackId: duck.voiceTrackId } : null,
      music, musicTargetDbUnderVoice: target,
      sfx: sfxNearCut, sfxPerMinute: sfxPerMin,
      ambience: timeline.clips.filter(c => /^amb/.test(c.trackId)).map(c => ({ clipId: c.id, start: r2(c.start), end: r2(c.start + c.duration), volume: c.audio?.volume }))
    };
    if (!music.length && P.audio?.music?.use) issue('MUSIC_MISSING', 'info', 'audio', `O estilo "${P.name}" prevê trilha de fundo e a timeline não tem música (sound_library_list → music).`);
  }

  const order = { error: 0, warning: 1, info: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  out.issues = issues;
  out.summary = { errors: issues.filter(i => i.severity === 'error').length, warnings: issues.filter(i => i.severity === 'warning').length, infos: issues.filter(i => i.severity === 'info').length };
  out.note = 'Medições objetivas da timeline. Elas não dizem se o vídeo é bom: use-as junto com render_frame/render_preview e com o objetivo do vídeo para decidir o que corrigir.';
  out.cutTimes = (out.editorial?.cuts || []).map(c => c.time);
  return out;
}

module.exports = { reviewEvidence: { gather, editedWords } };
