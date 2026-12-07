'use strict';
/**
 * Balanceamento centrado na voz (para todo projeto, não só um vídeo).
 *
 * 1. Mede a voz efetiva da timeline (loudness integrada de cada clipe de voz × ganhos de clipe e faixa).
 * 2. Leva a voz ao alvo do preset (ex.: Shorts −16 LUFS antes do master), nivelando segmentos entre si.
 * 3. Reposiciona trilha e efeitos em relação à NOVA voz, pelo papel de cada efeito (impacto, transição,
 *    interface...) e pela loudness momentânea medida do arquivo — efeitos sobre palavras ficam mais baixos.
 * 4. Liga ducking e normalização do master (alvo e pico real do preset).
 *
 * Respeita: clipes com audio.levelLocked (nível escolhido pelo usuário), faixas bloqueadas e, para
 * agentes, faixas protegidas (os clipes ficam fora e aparecem no relatório).
 */
const path = require('node:path');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const levels = require('./audio-levels');
const soundLibrary = require('./sound-library');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = v => Math.round(v * 10) / 10;
const r3 = v => Math.round(v * 1000) / 1000;
const db = g => 20 * Math.log10(Math.max(1e-6, g));
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function fileOf(pid, clip) { try { return mediaService.resolveMediaFile(pid, clip.mediaName); } catch { return null; } }

/** Classifica um clipe de áudio: voice | music | ambience | sfx | null (sem áudio). */
function classify(pid, tl, clip) {
  if (!clip.mediaName || clip.type === 'caption' || clip.type === 'text' || clip.disabled) return null;
  if (/\.(png|jpe?g|webp|gif|svg)$/i.test(clip.mediaName) || /^creative_/.test(clip.mediaName)) return null;
  const info = mediaService.lookupMediaSync(pid, clip.mediaName);
  if (info && !info.audio) return null;
  const track = tl.tracks.find(t => t.id === clip.trackId);
  const duck = tl.settings.audioDucking || {};
  if (clip.syntheticVoice || duck.voiceTrackId === clip.trackId || ['voice', 'dialogue', 'narration'].includes(track?.role)) return 'voice';
  if (duck.musicTrackId === clip.trackId || track?.role === 'music' || clip.trackId === 'a2') return 'music';
  const lib = /^lib-(.+?)(?:-\d+s)?\.(wav|m4a)$/.exec(clip.mediaName);
  const snd = lib ? soundLibrary.getSound(lib[1]) || soundLibrary.getSound(lib[1].replace(/-\d+s$/, '')) : null;
  if (snd?.category === 'music') return 'music';
  if (snd?.category === 'ambience' || clip.trackId === 'amb1' || track?.role === 'ambience') return 'ambience';
  if (track?.type !== 'audio') return info?.audio ? 'voice' : null; // vídeo com som próprio (apresentador)
  if (clip.trackId === 'a1') return 'voice';
  return 'sfx';
}

function sfxRole(pid, clip, analysis) {
  if (clip.sfx?.role) return clip.sfx.role;
  const lib = /^lib-(.+?)\.(wav|m4a)$/.exec(clip.mediaName || '');
  const snd = lib ? soundLibrary.getSound(lib[1]) : null;
  return levels.roleOf({ category: snd?.category || clip.sfx?.category, name: `${clip.mediaName} ${clip.label || ''}`, analysis });
}

function gains(tl, clip) {
  const track = tl.tracks.find(t => t.id === clip.trackId);
  return { clip: Number(clip.audio?.volume ?? 1), track: Number(track?.volume ?? 1) };
}

/** Loudness integrada efetiva da voz (energia ponderada pela duração dos clipes). */
function voiceReference(pid, tl = timelineEngine.getTimeline(pid)) {
  let e = 0, w = 0, raw = 0, n = 0;
  const per = [];
  for (const c of tl.clips) {
    if (classify(pid, tl, c) !== 'voice' || c.audio?.muted) continue;
    const f = fileOf(pid, c); if (!f) continue;
    const a = levels.measureFile(f); if (!Number.isFinite(a?.integratedLufs)) continue;
    const g = gains(tl, c), eff = a.integratedLufs + db(g.clip * g.track), d = Math.max(0.05, Number(c.duration) || 0);
    e += Math.pow(10, eff / 10) * d; w += d; raw += Math.pow(10, a.integratedLufs / 10) * d; n++;
    per.push({ clipId: c.id, sourceLufs: a.integratedLufs, effectiveLufs: r1(eff) });
  }
  if (!w) return null;
  return { lufs: r1(10 * Math.log10(e / w)), sourceLufs: r1(10 * Math.log10(raw / w)), clips: n, per };
}

function speechWords(tl) { try { return require('../review/review-evidence').reviewEvidence.editedWords(tl) || []; } catch { return []; } }

/**
 * Mede antes, fora da thread principal, tudo o que balance() e mix-check leem de forma síncrona. A primeira
 * medição de cada arquivo custa um FFmpeg inteiro (até 4 min de áudio decodificados); feita no laço síncrono,
 * travava o servidor e a interface enquanto durava.
 */
async function warm(pid, tl = timelineEngine.getTimeline(pid), { only = null } = {}) {
  const jobs = new Map();
  const add = (f, o = {}) => jobs.set(`${f}|${o.start || 0}|${o.duration || ''}`, [f, o]);
  for (const c of tl.clips) {
    const kind = classify(pid, tl, c); if (!kind || (only && kind !== only)) continue;
    const f = fileOf(pid, c); if (!f) continue;
    const inP = Number(c.inPoint) || 0;
    // efeito (e trilha, na checagem de mixagem) começando no meio do arquivo: mede só o trecho usado
    if ((kind === 'sfx' || kind === 'music') && inP > 0.01) add(f, { start: inP, duration: Math.max(0.05, Number(c.duration) || 1) });
    if (kind !== 'sfx' || inP <= 0.01) add(f);
  }
  const list = [...jobs.values()];
  for (let i = 0; i < list.length; i += 3) await Promise.all(list.slice(i, i + 3).map(([f, o]) => levels.measureFileAsync(f, o).catch(() => null)));
  if (list.length) levels.flush();
}

/** Análise do tratamento de voz num processo filho (dezenas de passadas do FFmpeg), uma por mídia. */
async function analyzeVoices(pid, opts) {
  const tl = timelineEngine.getTimeline(pid);
  const out = new Map();
  const overrides = opts.denoise !== undefined ? { denoise: opts.denoise } : {};
  const todo = new Map();
  for (const c of tl.clips) {
    if (todo.has(c.mediaName) || classify(pid, tl, c) !== 'voice' || c.audio?.muted || c.audio?.levelLocked) continue;
    if (c.audio?.voice?.enabled && opts.treatVoice !== 'replace') continue;
    const file = fileOf(pid, c); if (file) todo.set(c.mediaName, file);
  }
  // duas mídias por vez: cada análise já divide as passadas em até 3 processos do FFmpeg
  const list = [...todo];
  for (let i = 0; i < list.length; i += 2) {
    const got = await Promise.all(list.slice(i, i + 2).map(([, file]) =>
      // pelo caminho do script, sem importar o módulo: a análise de voz só roda no filho
      require('../lib/node-task').runNodeTask(path.join(__dirname, 'audio-worker.js'), { task: 'voice-analyze', files: [file], overrides }, { label: 'Análise de áudio', codePrefix: 'AUDIO' })
        .catch(e => ({ error: String(e.message || e).slice(0, 160) }))));
    list.slice(i, i + 2).forEach(([name], k) => out.set(name, got[k]));
  }
  return out;
}

/**
 * Planeja (dryRun) ou aplica o balanceamento. Medições e análises primeiro (assíncronas); o cálculo e a edição
 * depois, sobre a timeline relida (balanceNow, síncrono, para quem já aqueceu as medições).
 * opts: preset (shorts|youtube|podcast|cinematic), voiceLufs (sobrepõe), levelEachVoiceClip (padrão true),
 *       music (true), effects (true), master (true), treatVoice (true|'replace'), denoise, expectedRevision, client, transport.
 */
async function balance(pid, opts = {}) {
  // expectedRevision vale para o começo: as medições levam segundos (minutos num projeto longo) e uma edição
  // nesse meio-tempo não invalida o plano, que balanceNow calcula sobre a timeline relida e aplica sem pausa
  timelineEngine.assertRevision(pid, opts.expectedRevision);
  await warm(pid);
  const voiceAnalyses = opts.treatVoice ? await analyzeVoices(pid, opts) : null;
  return balanceNow(pid, { ...opts, expectedRevision: timelineEngine.getTimeline(pid).revision }, voiceAnalyses);
}

function balanceNow(pid, opts = {}, voiceAnalyses = null) {
  const tl = timelineEngine.getTimeline(pid);
  const preset = levels.PRESETS[opts.preset] ? opts.preset : 'shorts';
  const P = { ...levels.PRESETS[preset], ...(Number.isFinite(+opts.voiceLufs) ? { voiceLufs: clamp(+opts.voiceLufs, -30, -10) } : {}) };
  const before = voiceReference(pid, tl);
  if (!before) fail('NO_VOICE', 'Nenhum clipe de voz mensurável na timeline (faixa de voz/narração ou vídeo com som).');
  const agent = require('../agent/agent-context').isAgent?.() || false;
  const prot = agent ? require('../timeline/range-protection').active(tl) : [];
  const protectedClip = c => prot.some(r => c.start < r.end && r.start < c.start + c.duration);
  const ops = [], report = { voice: [], music: [], effects: [], skipped: [] };
  const words = speechWords(tl);
  const speaking = t => words.some(w => t >= w.start - 0.03 && t <= w.end + 0.03);

  // 1) voz: cada clipe ao alvo (nivelamento entre segmentos), limitado a ±8 dB da correção mediana
  const voiceClips = tl.clips.filter(c => classify(pid, tl, c) === 'voice' && !c.audio?.muted);
  // 0) tratamento da voz GRAVADA (opcional): mede cada mídia de voz uma vez e aplica a cadeia derivada da
  // medida (a mesma do tratamento de narração sintética). O ganho de compensação mantém a loudness do
  // arquivo, então o nivelamento abaixo continua medindo o arquivo de origem. Preview e export ouvem a mesma cadeia.
  if (opts.treatVoice) {
    const vp = require('../voice/voice-processing');
    const chains = new Map();
    const vpOverrides = opts.denoise !== undefined ? { denoise: opts.denoise } : {};
    report.treatment = [];
    for (const c of voiceClips) {
      if (c.audio?.levelLocked) continue;
      if (protectedClip(c)) { report.skipped.push({ clipId: c.id, reason: 'PROTECTED_RANGE' }); continue; }
      if (c.audio?.voice?.enabled && opts.treatVoice !== 'replace') { report.skipped.push({ clipId: c.id, reason: 'VOICE_ALREADY_TREATED' }); continue; }
      if (!chains.has(c.mediaName)) {
        const file = fileOf(pid, c);
        let r = null;
        const pre = voiceAnalyses?.get(c.mediaName);
        if (pre?.error) report.skipped.push({ clipId: c.id, reason: 'VOICE_ANALYSIS_FAILED', detail: pre.error });
        else if (pre) r = pre;
        else { try { if (file) r = vp.analyze([file], vpOverrides); } catch (e) { report.skipped.push({ clipId: c.id, reason: 'VOICE_ANALYSIS_FAILED', detail: String(e.message).slice(0, 160) }); } }
        chains.set(c.mediaName, r);
        if (r) report.treatment.push({ mediaName: c.mediaName, before: r.before, after: r.after, chain: r.chain });
      }
      const r = chains.get(c.mediaName);
      if (r) ops.push({ type: 'setClipProps', clipId: c.id, props: { audio: { voice: { ...r.chain, enabled: true } } } });
    }
  }
  const needs = [];
  for (const c of voiceClips) {
    const a = levels.measureFile(fileOf(pid, c) || ''); const g = gains(tl, c);
    if (!Number.isFinite(a?.integratedLufs)) continue;
    needs.push({ c, a, g, totalDb: P.voiceLufs - a.integratedLufs });
  }
  const med = needs.map(x => x.totalDb).sort((a, b) => a - b)[needs.length >> 1] ?? 0;
  const perTrackMax = {};
  for (const x of needs) {
    x.totalDb = opts.levelEachVoiceClip === false ? med : clamp(x.totalDb, med - 8, med + 8);
    // no máximo ~3 dB de pico para o limitador do master conter (mais que isso achata a voz de forma audível)
    if (Number.isFinite(x.a.samplePeakDb) && x.a.samplePeakDb + x.totalDb > 3) { x.peakCapped = r1(x.a.samplePeakDb + x.totalDb - 3); x.totalDb = 3 - x.a.samplePeakDb; }
    perTrackMax[x.c.trackId] = Math.max(perTrackMax[x.c.trackId] || 0, Math.pow(10, x.totalDb / 20));
  }
  const trackVol = {};
  for (const [tid, maxLin] of Object.entries(perTrackMax)) {
    const t = tl.tracks.find(y => y.id === tid);
    if (t?.type !== 'audio') { trackVol[tid] = Number(t?.volume ?? 1); continue; } // vídeo: só ganho de clipe
    const want = clamp(maxLin / 2.8, 1, 2.5); // clipe ≤ 2.8, o resto na faixa
    trackVol[tid] = Math.round(want * 1000) / 1000;
    if (Math.abs(want - Number(t.volume ?? 1)) > 0.001 && !t.locked) ops.push({ type: 'updateTrack', trackId: tid, volume: trackVol[tid] });
  }
  for (const x of needs) {
    if (x.c.audio?.levelLocked) { report.skipped.push({ clipId: x.c.id, reason: 'LEVEL_LOCKED_BY_USER' }); continue; }
    if (protectedClip(x.c)) { report.skipped.push({ clipId: x.c.id, reason: 'PROTECTED_RANGE' }); continue; }
    const vol = r3(clamp(Math.pow(10, x.totalDb / 20) / (trackVol[x.c.trackId] ?? 1), 0, 3));
    if (Math.abs(vol - x.g.clip) > 0.002) ops.push({ type: 'setVolume', clipId: x.c.id, volume: vol });
    report.voice.push({ clipId: x.c.id, sourceLufs: x.a.integratedLufs, volume: vol, gainDb: r1(x.totalDb), ...(x.peakCapped ? { peakCappedDb: x.peakCapped } : {}) });
  }
  const V = P.voiceLufs; // voz efetiva depois do balanceamento

  // 2) música e ambiente
  const explicitMode = ['broadband', 'dynamic-eq', 'hybrid'].includes(opts.duckingMode) ? opts.duckingMode : null;
  const activeMode = explicitMode || (['broadband', 'dynamic-eq', 'hybrid'].includes(tl.settings.audioDucking?.mode) ? tl.settings.audioDucking.mode : 'broadband');
  const duckDb = Math.abs(Number(tl.settings.audioDucking?.reductionDb ?? -12));
  const effectiveDuckDb = activeMode === 'dynamic-eq' ? 2 : activeMode === 'hybrid' ? 5 : duckDb;
  for (const c of tl.clips) {
    const kind = classify(pid, tl, c);
    if (kind !== 'music' && kind !== 'ambience' && kind !== 'sfx') continue;
    if (c.audio?.levelLocked) { report.skipped.push({ clipId: c.id, reason: 'LEVEL_LOCKED_BY_USER' }); continue; }
    if (protectedClip(c)) { report.skipped.push({ clipId: c.id, reason: 'PROTECTED_RANGE' }); continue; }
    const a = kind === 'sfx' && (Number(c.inPoint) || 0) > 0.01 ? levels.measureFile(fileOf(pid, c) || '', { start: Number(c.inPoint), duration: Math.max(0.05, Number(c.duration) || 1) }) : levels.measureFile(fileOf(pid, c) || ''); if (!a) continue;
    const tv = Number(tl.tracks.find(t => t.id === c.trackId)?.volume ?? 1);
    let vol = null, info = {};
    if (kind === 'music' && opts.music !== false) {
      const g = levels.musicGain({ analysis: a, voiceLufs: V, under: P.musicUnder, duckDb: effectiveDuckDb });
      if (g !== null) { vol = g / tv; info = { sourceLufs: a.integratedLufs, targetLufs: r1(V - P.musicUnder) }; report.music.push({ clipId: c.id, volume: r3(vol), ...info }); }
    } else if (kind === 'ambience' && opts.music !== false && Number.isFinite(a.integratedLufs)) {
      vol = Math.pow(10, ((V - 24) - a.integratedLufs) / 20) / tv;
    } else if (kind === 'sfx' && opts.effects !== false) {
      const role = sfxRole(pid, c, a), hitAt = c.start + a.hitMs / 1000;
      const sp = speaking(hitAt);
      const g = levels.effectGain({ analysis: a, role, voiceLufs: V, levelDb: c.sfx?.levelDb, inSpeech: sp });
      if (g) { vol = g.volume / tv; report.effects.push({ clipId: c.id, role, hitAt: r3(hitAt), inSpeech: sp, sourceMomentaryLufs: g.sourceMomentaryLufs, targetMomentaryLufs: g.targetMomentaryLufs, volume: r3(vol), previousVolume: Number(c.audio?.volume ?? 1) }); }
    }
    if (vol !== null) { vol = r3(clamp(vol, 0.002, 3)); if (Math.abs(vol - Number(c.audio?.volume ?? 1)) > 0.002) ops.push({ type: 'setVolume', clipId: c.id, volume: vol }); }
  }
  // 3) ducking e master
  if (opts.master !== false) {
    ops.push({ type: 'setSettings', audioNormalize: true, loudnessTarget: P.master, truePeakMax: P.truePeak, clippingProtection: true });
    if (report.music.length) {
      if (explicitMode) {
        const duckOp = {
          type: 'configureDucking',
          enabled: true,
          mode: explicitMode,
          ...(Number.isFinite(+opts.carveDb) ? { carveDb: -clamp(Math.abs(+opts.carveDb), 0, 24) } : {}),
          ...(Number.isFinite(+opts.carveFreqHz) ? { carveFreqHz: Math.round(clamp(+opts.carveFreqHz, 300, 4000)) } : {})
        };
        if (explicitMode === 'broadband') duckOp.reductionDb = -Math.max(8, duckDb || 12);
        else if (explicitMode === 'hybrid') { duckOp.reductionDb = -5; duckOp.minGainDb = -5; duckOp.thresholdDb = Math.min(-24, Math.round(V - 10)); }
        else duckOp.thresholdDb = Math.min(-24, Math.round(V - 10));
        ops.push(duckOp);
      } else {
        ops.push({ type: 'configureDucking', enabled: true, reductionDb: -Math.max(8, duckDb || 12) });
      }
    }
  }
  const out = {
    ok: true, preset, targets: { voiceLufs: V, musicUnderVoiceDb: P.musicUnder, master: P.master, truePeak: P.truePeak, effectOffsetsDb: levels.ROLE_OFFSETS },
    voiceBefore: { effectiveLufs: before.lufs, sourceLufs: before.sourceLufs, clips: before.clips }, changes: ops.length, report,
    method: 'Loudness K-ponderada (BS.1770): voz pela integrada com gate; efeitos pela momentânea máxima (400 ms); trilha pela integrada. Efeitos sobre palavras ficam 3 dB abaixo do alvo do papel.'
  };
  levels.flush();
  if (opts.dryRun || !ops.length) return { ...out, dryRun: Boolean(opts.dryRun) };
  const r = timelineEngine.applyOperations(pid, ops, { expectedRevision: opts.expectedRevision, client: opts.client || 'mcp-client', transport: opts.transport, tool: 'audio_balance', summary: `Balanceamento de áudio (${preset}): voz ${before.lufs}→${V} LUFS` });
  return { ...out, revision: r.revision, voiceAfter: voiceReference(pid)?.lufs };
}

module.exports = { balance, balanceNow, warm, voiceReference, classify, sfxRole };
