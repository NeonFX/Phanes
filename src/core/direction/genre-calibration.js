'use strict';

/**
 * Calibração de gênero por referência MEDIDA.
 *
 * Só explicação longa e anúncio motion tinham alvos tirados de uma peça real; os outros 15 gêneros usam
 * convenções de ofício. Aqui o agente aponta um vídeo que o usuário considera bom naquele gênero (um
 * podcast, um recap, um tutorial) e o Studio mede o que dá para medir sem opinião:
 *
 *   planos    — cortes detectados na imagem (salto entre quadros), duração dos planos (mediana, quartis,
 *               p90), cortes por minuto na abertura e no corpo, instante do primeiro corte;
 *   música    — pulso da trilha (beat-track) e a fração dos cortes que cai numa batida;
 *   fala      — quanto do tempo tem voz e quantas vozes (speaker-turns); com transcrição: palavras por
 *               minuto e pausas.
 *
 * Os alvos saem MAIS TOLERANTES que a referência (o alvo é o piso aceitável; a referência é o teto
 * observado) e só substituem os campos que foram medidos; o resto continua vindo do gênero. O resultado
 * fica no brief do projeto e pode ser reaproveitado por outros projetos do mesmo workspace.
 * Limite declarado: mede forma (ritmo, estrutura de imagem e som), não qualidade nem retenção real.
 */
const { median } = require('../lib/signal-scan');

const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const q = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))] : 0;

/** Mede um arquivo de referência (trecho [start, end] opcional). `words` = palavras da transcrição, se houver. */
async function measureFile(file, { duration, start = 0, end = 0, words = null, openingSeconds = 30 } = {}) {
  const scoutMod = require('../vision/shot-scout'), beat = require('../audio/beat-track'), spk = require('../speech/speaker-turns');
  const a = Math.max(0, Number(start) || 0), total = Number(duration) || 0, b = Number(end) > a ? Math.min(Number(end), total || Infinity) : total;
  const span = b > a ? b - a : total;
  const out = { range: { start: r2(a), end: r2(a + span) }, seconds: r2(span) };

  // --- planos
  // amostragem mais fina que a do olheiro (até 12 quadros/s): o instante do corte precisa de resolução para ser
  // comparado com a batida
  const sc = await scoutMod.scanFile(file, { duration: total, start: a, span, maxSamples: 3600, maxFps: 12 });
  if (sc) {
    const cuts = sc.cuts.filter(t => t > a + 0.2 && t < a + span - 0.2).map(t => t - a - 0.5 / sc.fps); // o salto aparece na amostra seguinte ao corte
    const edges = [0, ...cuts, span], lens = []; for (let i = 1; i < edges.length; i++) lens.push(edges[i] - edges[i - 1]);
    const sorted = lens.slice().sort((x, y) => x - y), open = Math.min(openingSeconds, span * 0.34);
    const inOpen = cuts.filter(t => t <= open).length, inBody = cuts.length - inOpen;
    out.shots = {
      count: lens.length, cuts: cuts.length, sampleRate: sc.fps, resolution: r2(1 / sc.fps),
      seconds: { median: r2(q(sorted, 0.5)), p25: r2(q(sorted, 0.25)), p75: r2(q(sorted, 0.75)), p90: r2(q(sorted, 0.9)), max: r2(sorted[sorted.length - 1] || span) },
      cutsPerMinute: { all: r2(cuts.length / (span / 60)), opening: r2(inOpen / (open / 60)), body: r2(inBody / Math.max(0.1, (span - open) / 60)) },
      firstCut: cuts.length ? r2(cuts[0]) : null, cutTimes: cuts.map(r2)
    };
    out.content = sc.kind?.content || (await scoutMod.contentOf(file, total || span, 5).catch(() => null))?.content || null;
  }
  // --- música
  try {
    const bt = await beat.analyzeFile(file, { start: a, maxSeconds: Math.min(span || 600, 600) });
    if (bt && bt.confidence >= 0.25) {
      out.music = { pulse: true, bpm: bt.bpm, stable: bt.stable, variable: bt.variable, confidence: bt.confidence, tempo: bt.tempo };
      if (out.shots?.cuts >= 4) {
        const grid = bt.variable ? { bpm: bt.bpm, times: bt.times } : { bpm: bt.bpm, offset: bt.offset };
        const tol = Math.min(0.09, 60 / bt.bpm * 0.2) + out.shots.resolution / 2; // a leitura de cortes tem a resolução da amostragem
        const on = out.shots.cutTimes.filter(t => Math.abs(beat.nearestBeat(grid, t + a).time - (t + a)) <= tol).length;
        // acaso: com tolerância tol e batida de L segundos, um corte aleatório cai "na batida" 2·tol/L das vezes
        out.music.cutsOnBeat = { share: r2(on / out.shots.cuts), chance: r2(Math.min(1, 2 * tol / (60 / bt.bpm))), tolerance: r2(tol) };
      }
    } else out.music = { pulse: false, ...(bt ? { note: 'há ataques periódicos fracos, sem pulso confiável (fala ou trilha de fundo)' } : {}) };
  } catch { out.music = { pulse: false }; }
  // --- fala
  try {
    const feat = await spk.voiceFeatures(file, { start: a, duration: span }), wins = spk.windowsOf(feat), sp = wins.filter(w => w.speech);
    out.speech = { coverage: r2(sp.length / Math.max(1, wins.length)) };
    if (sp.length >= 12) { const cl = spk.cluster(wins, {}); out.speech.speakers = cl.k; out.speech.separation = cl.silhouette; }
  } catch {}
  const ws = (words || []).filter(w => w.start >= a && w.end <= a + span + 0.01);
  if (ws.length >= 40) {
    const spoken = ws[ws.length - 1].end - ws[0].start, pauses = []; for (let i = 1; i < ws.length; i++) { const g = ws[i].start - ws[i - 1].end; if (g >= 0.35) pauses.push(g); }
    pauses.sort((x, y) => x - y);
    out.speech = { ...(out.speech || {}), words: ws.length, wordsPerMinute: Math.round(ws.length / (spoken / 60)), pausesPerMinute: r2(pauses.length / (spoken / 60)), pauseP90: r2(q(pauses, 0.9)), longestPause: r2(pauses[pauses.length - 1] || 0), speechStart: r2(ws[0].start - a) };
  }
  return out;
}

/**
 * Converte a medição em alvos do gênero. Só campos medidos; folga declarada em cada um.
 * { targets (hook/pace/speech), extra (shotLength, beatSync), derived[] (o que veio de onde) }
 */
function targetsFrom(m, { genre } = {}) {
  const targets = {}, extra = {}, derived = [];
  const S = m.shots, fromStart = !(m.range?.start > 0.5); // trecho do meio do arquivo não diz nada sobre a abertura
  if (S && S.cuts >= 6) {
    // a auditoria conta TODO evento visual (corte, insert, texto, reenquadre); os cortes da referência são só
    // parte deles ⇒ 60% da taxa de cortes é um piso tolerante
    const pace = {};
    if (S.cutsPerMinute.opening > 0) pace.openingPerMin = r2(Math.max(1, S.cutsPerMinute.opening * 0.6));
    if (S.cutsPerMinute.body > 0) pace.bodyPerMin = r2(Math.max(0.5, S.cutsPerMinute.body * 0.6));
    pace.maxStaticBase = r2(clamp(S.seconds.p90 * 1.5, 3, 240));
    targets.pace = pace;
    derived.push(`ritmo: ${S.cutsPerMinute.opening}/${S.cutsPerMinute.body} cortes por minuto (abertura/corpo) na referência → piso de ${pace.openingPerMin ?? '—'}/${pace.bodyPerMin ?? '—'} eventos por minuto (60%)`);
    derived.push(`plano parado: p90 dos planos ${S.seconds.p90} s → no máximo ${pace.maxStaticBase} s sem mudança (1,5×)`);
    if (S.firstCut !== null && fromStart) { targets.hook = { firstVisualMax: r2(clamp(S.firstCut + 1, 1, 30)) }; derived.push(`abertura: primeiro corte em ${S.firstCut} s → primeira mudança de imagem até ${targets.hook.firstVisualMax} s`); }
    extra.shotLength = [r2(Math.max(0.2, S.seconds.p25 * 0.8)), r2(Math.max(S.seconds.p25 * 0.8 + 0.3, S.seconds.p75 * 1.25))];
    derived.push(`duração de plano: quartis ${S.seconds.p25}–${S.seconds.p75} s → mediana aceita em ${extra.shotLength[0]}–${extra.shotLength[1]} s`);
  }
  const cb = m.music?.cutsOnBeat;
  if (cb && cb.share >= Math.max(0.5, cb.chance + 0.25)) { extra.beatSync = r2(clamp(cb.share * 0.8, 0.3, 0.9)); derived.push(`batida: ${Math.round(cb.share * 100)}% dos cortes na batida (acaso: ${Math.round(cb.chance * 100)}%) → alvo ≥ ${Math.round(extra.beatSync * 100)}%`); }
  else if (cb) derived.push(`batida: ${Math.round(cb.share * 100)}% dos cortes na batida, perto do acaso (${Math.round(cb.chance * 100)}%): a referência não corta na música; alvo de batida não foi alterado`);
  const sp = m.speech;
  if (sp?.wordsPerMinute) {
    targets.speech = { wpm: [Math.round(sp.wordsPerMinute * 0.8), Math.round(sp.wordsPerMinute * 1.2)], maxPause: r2(clamp((sp.pauseP90 || 0.6) * 1.3, 0.4, 12)), pausesPerMin: r2(Math.max(1, sp.pausesPerMinute * 1.5)) };
    derived.push(`fala: ${sp.wordsPerMinute} palavras/min, ${sp.pausesPerMinute} pausas/min (p90 ${sp.pauseP90} s) → ${targets.speech.wpm.join('–')} palavras/min, pausa até ${targets.speech.maxPause} s`);
    if (sp.speechStart !== undefined && fromStart) { targets.hook = { ...(targets.hook || {}), speechStartMax: r2(clamp(sp.speechStart + 0.5, 0.3, 12)) }; }
  }
  const notes = [];
  if (!fromStart) notes.push('O trecho medido não começa no início do arquivo: os alvos de abertura (primeira imagem, início da fala) não foram calibrados.');
  if (!S || S.cuts < 6) notes.push('Poucos cortes na referência (menos de 6): ritmo e duração de plano não foram calibrados.');
  if (!sp?.wordsPerMinute && (sp?.coverage || 0) > 0.3) notes.push('A referência tem fala, mas não foi transcrita: ritmo de fala e pausas não foram calibrados (media_analyze na referência e repita).');
  return { genre: genre || null, targets, extra, derived, notes: notes.length ? notes : undefined };
}

module.exports = { measureFile, targetsFrom };
