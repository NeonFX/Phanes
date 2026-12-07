'use strict';
/**
 * Colocação de sons da biblioteca unificada (sintetizados, pacotes CC0 vendorizados e bibliotecas
 * locais AUTORIZADAS pelo usuário) com nível relativo à voz.
 *
 * O nível padrão vem do papel do efeito (audio-levels.ROLE_OFFSETS) e da loudness momentânea medida
 * do arquivo; `level` desloca em dB a partir do alvo do papel. `volume` (ganho linear bruto) continua
 * aceito, mas gera aviso quando deixa o efeito acima da voz.
 */
const path = require('node:path');
const { mediaService } = require('../media/media-service');
const soundLibrary = require('./sound-library');
const levels = require('./audio-levels');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;

async function placeSounds(pid, items, timeline, { spokenAt, profile } = {}) {
  const balance = require('./audio-balance');
  const { soundDesignService } = require('./sound-design-service');
  const tracks = new Set(timeline.tracks.map(t => t.id));
  const ops = [], placed = [], warnings = [];
  const media = await mediaService.listMedia(pid);
  // voz efetiva (com os ganhos atuais): efeitos e trilha entram relativos a ela; audio_balance depois move tudo junto.
  // As medições da voz são feitas antes, fora da thread principal (voiceReference só lê o cache).
  await balance.warm(pid, timeline, { only: 'voice' });
  const voiceRef = balance.voiceReference(pid, timeline)?.lufs ?? null;
  if (voiceRef === null) warnings.push('Sem voz mensurável na timeline: efeitos entram em nível conservador. Rode audio_balance depois de inserir a voz.');
  const words = (() => { try { return require('../review/review-evidence').reviewEvidence.editedWords(timeline) || []; } catch { return []; } })();
  const speaking = t => words.some(w => t >= w.start - 0.03 && t <= w.end + 0.03);
  const busy = {};
  for (const c of timeline.clips) if (/^a3/.test(c.trackId)) (busy[c.trackId] = busy[c.trackId] || []).push([c.start, c.start + c.duration]);
  const provenance = soundDesignService.loadProvenance(pid);
  for (const [i, it] of items.entries()) {
    const wanted = String(it.soundId || it.library || it.id || '');
    const local = wanted.startsWith('local:') ? soundDesignService.findLocal(wanted) : null;
    const snd = local ? null : soundLibrary.getSound(wanted);
    if (!snd && !local) throw Object.assign(new Error(`Som inexistente na biblioteca: "${wanted}". Use sound_library_list.`), { code: 'SOUND_NOT_FOUND' });
    let start = fin(it.start) ? +it.start : null;
    if (it.atClip) {
      const c = timeline.clips.find(x => x.id === it.atClip);
      if (!c) throw new Error(`atClip "${it.atClip}" não existe na timeline.`);
      start = it.align === 'end' ? c.start + c.duration : c.start;
    }
    if (it.atWord) {
      const w = spokenAt ? spokenAt(timeline, it.atWord, { after: fin(it.after) ? +it.after : 0, mediaName: it.mediaName }) : null;
      if (!w) throw Object.assign(new Error(`"${it.atWord}" não é dito na timeline editada.`), { code: 'WORD_NOT_FOUND' });
      start = w.time;
    }
    if (start === null) start = 0;
    start += fin(it.offset) ? +it.offset : 0;
    const category = local ? local.category : snd.category;
    const music = category === 'music', amb = category === 'ambience';
    const variable = !local && snd.variableDuration;
    const dur = variable ? clamp(Math.round(fin(it.duration) ? +it.duration : Math.ceil(timeline.duration - start) + 1), 5, 1200) : local ? local.durationMs / 1000 : snd.duration;
    let mediaName, file, sliceIn = 0;
    if (local) {
      mediaName = local.mediaName; file = local.file; sliceIn = (local.sliceStartMs || 0) / 1000;
      if (!media.some(m => m.name === mediaName)) { await mediaService.importLocalMedia(pid, file, { targetName: mediaName }); media.push({ name: mediaName }); }
      provenance[mediaName] = { source: 'local-library', library: local.library, libraryName: local.libraryName, file: path.basename(file), rights: local.rights };
    } else {
      // gerar, converter e medir sem travar o servidor (uma trilha longa leva segundos de CPU e um FFmpeg)
      const [mat] = await soundLibrary.materializeAsync([{ id: snd.id, duration: dur }]);
      if (!mat?.file) throw Object.assign(new Error(mat?.error || `Falha ao preparar o som ${snd.id}`), { code: mat?.code || 'SOUND_MATERIALIZE_FAILED' });
      mediaName = soundLibrary.projectMediaName(snd.id, dur); file = mat.file;
      if (!media.some(m => m.name === mediaName)) { await mediaService.importLocalMedia(pid, mat.file, { targetName: mediaName }); media.push({ name: mediaName }); }
    }
    const analysis = local?.sliceStartMs ? await levels.measureFileAsync(file, { start: local.sliceStartMs / 1000, duration: local.durationMs / 1000 }) : await levels.measureFileAsync(file);
    const hitOffset = (analysis?.hitMs ?? 0) / 1000;
    const hitAt = start;
    if (it.syncPeak && !variable) start -= local ? hitOffset : ((await soundLibrary.peakTimeAsync(snd.id)) ?? hitOffset);
    let inPoint = 0;
    if (start < 0) { inPoint = -start; start = 0; }
    let length = dur - inPoint;
    if ((music || amb) && it.fitToVideo !== false && timeline.duration > 0) length = Math.min(length, timeline.duration - start);
    if (fin(it.maxDuration) && !music && !amb) length = Math.min(length, Math.max(0.05, +it.maxDuration));
    const role = music ? 'music' : amb ? 'ambience' : (it.role && levels.ROLE_OFFSETS[it.role] !== undefined ? it.role : (local?.role || levels.roleOf({ category, name: local ? local.name : snd.id, analysis })));
    const inSpeech = !music && !amb && speaking(it.syncPeak ? hitAt : start + hitOffset);
    let volume = fin(it.volume) ? +it.volume : null, mixNote;
    if (volume !== null && !music && !amb && voiceRef !== null && Number.isFinite(analysis?.momentaryMaxLufs)) {
      const rel = analysis.momentaryMaxLufs + 20 * Math.log10(Math.max(1e-6, volume)) - voiceRef;
      if (rel > -2) warnings.push(`Item ${i} (${wanted}): volume manual ${volume} deixa o pico do efeito ${rel > 0 ? '+' : ''}${rel.toFixed(1)} dB em relação à voz. Prefira "level" (dB relativos ao alvo do papel).`);
    }
    if (volume === null && music) {
      const under = profile?.audio?.music?.levelUnderVoiceDb ?? 13;
      const duck = Math.abs(timeline.settings.audioDucking?.reductionDb ?? profile?.audio?.music?.duckingDb ?? -12);
      const g = levels.musicGain({ analysis, voiceLufs: voiceRef, under, duckDb: duck });
      volume = g ?? 0.3;
      if (g !== null) mixNote = `voz ${voiceRef} LUFS, trilha ${analysis.integratedLufs} LUFS, alvo ${under} dB abaixo (ducking sob a fala)`;
    }
    if (volume === null && amb) volume = Number.isFinite(analysis?.integratedLufs) && voiceRef !== null ? clamp(Math.pow(10, ((voiceRef - 24) - analysis.integratedLufs) / 20), 0.005, 1.5) : (profile?.audio?.ambience?.level ?? 0.12);
    if (volume === null) {
      const g = voiceRef !== null ? levels.effectGain({ analysis, role, voiceLufs: voiceRef, levelDb: it.level, inSpeech }) : null;
      volume = g ? g.volume : 0.2;
      mixNote = g ? `${role}: pico momentâneo ${g.targetMomentaryLufs} LUFS (voz ${voiceRef}${inSpeech ? ', sobre fala −3 dB' : ''}${fin(it.level) ? `, level ${it.level} dB` : ''})` : 'sem voz mensurável: nível conservador';
    }
    let trackId = it.trackId || (music ? 'a2' : amb ? 'amb1' : null);
    if (!trackId) {
      for (let lane = 0; lane < 6 && !trackId; lane++) {
        const id = lane ? `a3${String.fromCharCode(97 + lane)}` : 'a3';
        if (!(busy[id] || []).some(([a, b]) => start < b && a < start + length)) trackId = id;
      }
      trackId = trackId || 'a3f';
      (busy[trackId] = busy[trackId] || []).push([start, start + length]);
    }
    if (!tracks.has(trackId)) { ops.push({ type: 'addTrack', trackId, kind: 'audio', ...(music ? { role: 'music' } : amb ? {} : { role: 'sfx' }), name: trackId === 'amb1' ? 'Ambiente' : trackId === 'a2' ? 'Música' : `SFX ${trackId.slice(2).toUpperCase() || ''}`.trim() }); tracks.add(trackId); }
    const sid = local ? local.id : snd.id;
    const clipId = it.clipId || `snd-${String(sid).replace(/[^\w-]+/g, '-').slice(-40)}-${Math.round(start * 1000)}`;
    ops.push({ type: 'addMedia', clipId, mediaName, trackId, start: r3(start), duration: r3(length), inPoint: r3(inPoint + sliceIn), audio: { volume: r3(volume), fadeIn: fin(it.fadeIn) ? +it.fadeIn : music ? 1 : amb ? 1 : 0, fadeOut: fin(it.fadeOut) ? +it.fadeOut : music ? 2 : amb ? 1 : 0 }, label: `${music ? 'Música' : amb ? 'Ambiente' : 'SFX'} · ${local ? local.name : snd.id}`.slice(0, 100), notes: [it.rationale, mixNote].filter(Boolean).join(' · ').slice(0, 300), pass: 'audio', ...(!music && !amb ? { sfx: { soundId: sid, role, levelDb: fin(it.level) ? +it.level : 0, hitOffset: r3(hitOffset + sliceIn), hitAt: r3(hitAt), source: local ? 'local' : 'builtin' } } : {}) });
    placed.push({ index: i, clipId, soundId: sid, mediaName, trackId, start: r3(start), duration: r3(length), volume: r3(volume), role, inSpeech: inSpeech || undefined, mixNote, license: local ? local.rights?.license : undefined });
  }
  soundDesignService.saveProvenance(pid, provenance);
  levels.flush();
  if (placed.some(p => p.trackId === 'a2') && !timeline.settings.audioDucking?.enabled) ops.push({ type: 'configureDucking', enabled: true, reductionDb: profile?.audio?.music?.duckingDb ?? -12 });
  const sfx = placed.filter(p => p.role !== 'music' && p.role !== 'ambience');
  const perMin = timeline.duration > 0 ? (sfx.length + timeline.clips.filter(c => c.sfx).length) / (timeline.duration / 60) : 0;
  if (perMin > 45) warnings.push(`Densidade de ${perMin.toFixed(0)} efeitos/min: acima de ~45/min os efeitos competem com a fala. Reserve sons para mudanças reais na tela e varie os arquivos.`);
  const reuse = {}; for (const p of sfx) reuse[p.soundId] = (reuse[p.soundId] || 0) + 1;
  for (const [id, n] of Object.entries(reuse)) if (n >= 4) warnings.push(`"${id}" usado ${n}× neste lote: repetição audível; alterne variações da mesma categoria.`);
  return { ops, placed, warnings };
}

module.exports = { placeSounds };
