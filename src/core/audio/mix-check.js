'use strict';
/**
 * Verificação de mixagem "voz primeiro", usada pela QA da timeline e da exportação.
 *
 * Duas camadas:
 *   1. Modelo da timeline: para cada clipe, loudness medida da origem (BS.1770) × ganhos de clipe e faixa,
 *      comparada com a voz efetiva — aponta qual clipe está alto, quanto e qual seria o alvo do papel.
 *   2. Arquivo renderizado: loudness momentânea (400 ms) ao longo do arquivo; picos muito acima do nível
 *      da fala são marcados com os efeitos que caem ali (o que o espectador realmente ouve).
 */
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const levels = require('./audio-levels');
const balance = require('./audio-balance');

const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
const db = g => 20 * Math.log10(Math.max(1e-6, g));

function fileOf(pid, clip) { try { return mediaService.resolveMediaFile(pid, clip.mediaName); } catch { return null; } }

/** Medição do trecho usado do arquivo (efeitos de bibliotecas com várias variações num arquivo). */
function measureClip(pid, c) {
  const f = fileOf(pid, c); if (!f) return null;
  const inP = Number(c.inPoint) || 0;
  return inP > 0.01 ? levels.measureFile(f, { start: inP, duration: Math.max(0.05, Number(c.duration) || 1) }) : levels.measureFile(f);
}

function words(tl) { try { return require('../review/review-evidence').reviewEvidence.editedWords(tl) || []; } catch { return []; } }

/** Estimativa pela timeline (sem renderizar). */
function timelineMix(pid, tl = timelineEngine.getTimeline(pid)) {
  const voice = balance.voiceReference(pid, tl);
  if (!voice) return { voice: null, issues: [], effects: [] };
  const issues = [], effects = [];
  const W = words(tl);
  const speaking = t => W.some(w => t >= w.start - 0.03 && t <= w.end + 0.03);
  const normalize = tl.settings?.audioNormalize;
  const master = Number(tl.settings?.loudnessTarget ?? require('./audio-levels').DEFAULT_MASTER_LUFS);
  // voz: nível absoluto (antes do master) e consistência entre trechos
  const lift = normalize ? 0 : null;
  if (voice.lufs < -24) issues.push({ severity: 'warning', code: 'VOICE_LOW', category: 'audio', timeRange: [0, tl.duration], message: `Voz efetiva em ${voice.lufs} LUFS (origem ${voice.sourceLufs}): baixa em relação a trilha/efeitos e ao alvo de ${master} LUFS${lift === null ? '' : ' — o master sobe tudo junto, inclusive os efeitos'}. Rode audio_balance.` });
  const eff = voice.per.map(p => p.effectiveLufs).sort((a, b) => a - b);
  if (eff.length >= 3 && eff[eff.length - 1] - eff[0] > 6) issues.push({ severity: 'info', code: 'VOICE_INCONSISTENT', category: 'audio', timeRange: [0, tl.duration], message: `Trechos de voz variam ${r1(eff[eff.length - 1] - eff[0])} dB entre si. audio_balance nivela cada trecho.` });
  const duckDb = tl.settings?.audioDucking?.enabled ? Math.abs(Number(tl.settings.audioDucking.reductionDb ?? -12)) : 0;
  for (const c of tl.clips) {
    const kind = balance.classify(pid, tl, c);
    if (kind !== 'sfx' && kind !== 'music' || c.audio?.muted) continue;
    const a = measureClip(pid, c); if (!a) continue;
    const tv = Number(tl.tracks.find(t => t.id === c.trackId)?.volume ?? 1);
    const gainDb = db(Number(c.audio?.volume ?? 1) * tv);
    if (kind === 'music') {
      if (!Number.isFinite(a.integratedLufs)) continue;
      const rel = a.integratedLufs + gainDb - Math.min(duckDb, 6) - voice.lufs;
      if (rel > -8) issues.push({ severity: 'warning', code: 'MUSIC_TOO_LOUD', category: 'audio', clipId: c.id, timeRange: [r2(c.start), r2(c.start + c.duration)], message: `Trilha só ${r1(-rel)} dB abaixo da voz (recomendado 11–20 dB conforme o formato).` });
      continue;
    }
    const role = balance.sfxRole(pid, c, a);
    const hitAt = c.start + a.hitMs / 1000; // a: medição do trecho usado (relativa ao início do clipe)
    const sp = speaking(hitAt);
    const rel = a.momentaryMaxLufs + gainDb - voice.lufs;
    const target = (levels.ROLE_OFFSETS[role] ?? levels.ROLE_OFFSETS.other) - (sp ? levels.SPEECH_DUCK_DB : 0) + (Number(c.sfx?.levelDb) || 0);
    effects.push({ clipId: c.id, role, hitAt: r2(hitAt), inSpeech: sp, relativeToVoiceDb: r1(rel), targetDb: r1(target) });
    const range = [r2(c.start), r2(c.start + c.duration)];
    if (rel > 0) issues.push({ severity: 'warning', code: 'EFFECT_LOUDER_THAN_VOICE', category: 'audio', clipId: c.id, timeRange: range, message: `Efeito (${role}) ${r1(rel)} dB ACIMA da voz${sp ? ', em cima de uma fala' : ''}; alvo ${r1(target)} dB. Rode audio_balance ou use "level" no item.` });
    else if (rel > target + 4) issues.push({ severity: 'info', code: 'EFFECT_ABOVE_ROLE_TARGET', category: 'audio', clipId: c.id, timeRange: range, message: `Efeito (${role}) ${r1(rel)} dB em relação à voz; alvo do papel ${r1(target)} dB.` });
  }
  // densidade e repetição: muitos efeitos cansam e mascaram a fala
  const sfx = effects.slice().sort((a, b) => a.hitAt - b.hitAt);
  const perMin = tl.duration > 5 ? sfx.length / (tl.duration / 60) : 0;
  // limite pelo formato (anúncio/motion aceitam ~1 efeito por beat; talking head, poucos)
  let lim = 45, fmt = null; try { const d = require('./sound-design-service').soundDesignService.densityLimit(pid, tl); lim = Math.max(d.maxPerMinute, 12); fmt = d.mode; } catch {}
  if (perMin > lim) issues.push({ severity: 'info', code: 'SFX_DENSITY_HIGH', category: 'audio', timeRange: [0, tl.duration], message: `${Math.round(perMin)} efeitos por minuto: acima de ~${Math.round(lim)}/min${fmt ? ` (formato ${fmt})` : ''} os efeitos deixam de marcar momentos e cansam.` });
  return { voice: { effectiveLufs: voice.lufs, sourceLufs: voice.sourceLufs, clips: voice.clips }, effects, issues };
}

/**
 * Picos no arquivo renderizado: blocos de 400 ms muito acima do nível típico da fala.
 * Referência = mediana da loudness momentânea nos trechos com fala (o que o ouvinte calibra).
 */
function exportSpikes(pid, file, { offset = 0, tl = timelineEngine.getTimeline(pid), buf = null } = {}) {
  buf ||= levels.decode(file, { maxSeconds: 900 }); if (!buf) return null;
  const SR = 48000, blk = Math.round(SR * 0.1);
  const kl = levels.kWeight(buf.L), kr = levels.kWeight(buf.R);
  const nb = Math.ceil(buf.n / blk), bms = new Float64Array(nb);
  for (let b = 0; b < nb; b++) { let s = 0; const a = b * blk, e = Math.min(buf.n, a + blk); for (let i = a; i < e; i++) s += kl[i] * kl[i] + kr[i] * kr[i]; bms[b] = s / blk; }
  const mom = new Float64Array(nb);
  for (let b = 0; b < nb; b++) { let s = 0; for (let k = 0; k < 4; k++) s += b - k >= 0 ? bms[b - k] : 0; mom[b] = s > 0 ? -0.691 + 10 * Math.log10(s / 4) : -120; }
  const W = words(tl);
  const speechBlocks = []; for (let b = 3; b < nb; b++) { const t = offset + (b + 1) * 0.1 - 0.2; if (W.some(w => t >= w.start && t <= w.end)) speechBlocks.push(mom[b]); }
  if (speechBlocks.length < 5) return null;
  speechBlocks.sort((a, b) => a - b);
  const speechRef = speechBlocks[Math.floor(speechBlocks.length * 0.5)];
  const spikes = []; let cur = null;
  for (let b = 3; b < nb; b++) {
    const over = mom[b] - speechRef;
    if (over > 5) { const t = offset + (b + 1) * 0.1; if (!cur) cur = { start: t - 0.4, end: t, maxOver: over }; else { cur.end = t; cur.maxOver = Math.max(cur.maxOver, over); } }
    else if (cur) { spikes.push(cur); cur = null; }
  }
  if (cur) spikes.push(cur);
  const issues = spikes.slice(0, 20).map(s => {
    const hits = tl.clips.filter(c => (c.sfx || balance.classify(pid, tl, c) === 'sfx') && c.start < s.end && c.start + c.duration > s.start).map(c => c.id);
    return { severity: s.maxOver > 8 ? 'warning' : 'info', code: 'EXPORT_MIX_SPIKE', category: 'audio', clipId: hits[0], timeRange: [r2(s.start), r2(s.end)], message: `No arquivo, ${r2(s.start)}–${r2(s.end)}s fica ${r1(s.maxOver)} dB acima do nível típico da fala${hits.length ? ` (efeitos: ${hits.join(', ')})` : ''}. Efeitos devem marcar o momento sem passar da voz.` };
  });
  return { speechMomentaryMedianLufs: r1(speechRef), spikes: spikes.map(s => ({ start: r2(s.start), end: r2(s.end), overSpeechDb: r1(s.maxOver) })), issues };
}

module.exports = { timelineMix, exportSpikes, measureClip };
