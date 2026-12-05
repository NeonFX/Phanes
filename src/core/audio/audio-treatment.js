'use strict';
/**
 * Tratamento do áudio gravado: o que a interface (painel "Tratamento de áudio" do inspetor) e o agente
 * (ferramenta MCP audio_treatment) usam. Junta as duas camadas:
 *   - limpeza (audio-cleanup.js): ruído, zumbido, estalos, saturação, fundo entre frases — arquivo derivado;
 *   - voz (voice-processing.js): passa-altas, lama, compressor, de-esser, presença, ar — ao vivo nos dois lados.
 * Uma gravação costuma virar dezenas de clipes depois dos cortes; por padrão o ajuste vale para todos os
 * clipes da mesma mídia, numa transação só (um desfazer).
 */
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const cleanup = require('./audio-cleanup');
const voice = require('../voice/voice-processing');

const r1 = v => Math.round(v * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };

/** Pontos de partida da voz. O limiar do compressor vem do nível medido da fala (não é fixo). */
const VOICE_PRESETS = {
  natural: { label: 'Natural', hpf: 80, mudGain: -1.5, ratio: 2, deess: 0.3, presenceGain: 1, airGain: 1 },
  podcast: { label: 'Podcast', hpf: 90, mudGain: -2.5, ratio: 3, deess: 0.5, presenceGain: 2.5, airGain: 1.5 },
  narration: { label: 'Locução', hpf: 85, mudGain: -2, ratio: 2.5, deess: 0.4, presenceGain: 1.5, airGain: 2 },
  phone: { label: 'Celular', hpf: 110, mudGain: -3, ratio: 2.5, deess: 0.45, presenceGain: 1, airGain: 0 }
};
const CLEANUP_LEVELS = { light: 0.35, medium: 0.6, strong: 0.85 };

function clipsOf(timeline, { mediaName, clipIds }) {
  const audible = c => c.mediaName && c.type !== 'text' && c.type !== 'caption' && c.type !== 'graphic' && c.mediaKind !== 'image' && !/\.(png|jpe?g|webp|gif)$/i.test(c.mediaName);
  if (Array.isArray(clipIds) && clipIds.length) {
    const set = new Set(clipIds);
    const found = timeline.clips.filter(c => set.has(c.id));
    if (!found.length) fail('CLIP_NOT_FOUND', 'Nenhum dos clipes informados existe na timeline.', 404);
    return found.filter(audible);
  }
  if (!mediaName) fail('INVALID_ARGUMENTS', 'Informe mediaName (todos os clipes da gravação) ou clipIds.');
  return timeline.clips.filter(c => c.mediaName === mediaName && audible(c));
}
function resolveMedia(projectId, { mediaName, clipId }) {
  if (mediaName) return mediaName;
  if (clipId) {
    const c = timelineEngine.getTimeline(projectId).clips.find(x => x.id === clipId);
    if (!c?.mediaName) fail('CLIP_NOT_FOUND', `Clipe ${clipId} não tem mídia.`, 404);
    return c.mediaName;
  }
  fail('INVALID_ARGUMENTS', 'Informe mediaName ou clipId.');
}
function hasAudio(projectId, mediaName) {
  const info = mediaService.lookupMediaSync(projectId, mediaName);
  if (info && info.audio === false) fail('NO_AUDIO', `"${mediaName}" não tem faixa de áudio.`);
}

/** Mede ruído de fundo, fala, zumbido e saturação da gravação; devolve a limpeza recomendada. */
async function analyze(projectId, args = {}) {
  const mediaName = resolveMedia(projectId, args);
  hasAudio(projectId, mediaName);
  const a = await cleanup.analyze(mediaService.resolveMediaFile(projectId, mediaName));
  const cur = current(projectId, mediaName);
  // com o arquivo limpo pronto, mede o resultado também (o antes/depois que a pessoa vê no painel)
  let after = null;
  if (cur.clean.status === 'ready') {
    const st = cleanup.status(projectId, mediaName, cur.cleanup);
    if (st.file) { const b = await cleanup.analyze(st.file); if (b.available) after = { key: st.key, noiseFloorDb: b.noiseFloorDb, speechDb: b.speechDb, snrDb: b.snrDb, level: b.level }; }
  }
  return { mediaName, ...a, after, current: cur };
}

/** O que os clipes dessa mídia usam hoje (limpeza, voz) e o estado do arquivo limpo. */
function current(projectId, mediaName) {
  const tl = timelineEngine.getTimeline(projectId);
  const clips = clipsOf(tl, { mediaName });
  const first = clips.find(c => c.audio?.cleanup || c.audio?.voice) || clips[0];
  const spec = first?.audio?.cleanup || null;
  const mixed = clips.some(c => JSON.stringify(cleanup.normalize(c.audio?.cleanup)) !== JSON.stringify(cleanup.normalize(spec)) || JSON.stringify(voice.normalize(c.audio?.voice)) !== JSON.stringify(voice.normalize(first?.audio?.voice)));
  const st = cleanup.active(cleanup.normalize(spec)) ? cleanup.status(projectId, mediaName, spec) : { status: 'off' };
  return { clips: clips.length, mixed, cleanup: cleanup.normalize(spec), voice: voice.normalize(first?.audio?.voice || null), clean: { status: st.status, key: st.key || null, progress: st.progress ?? null, error: st.error || null } };
}

/**
 * Deriva a cadeia de voz pela medida (passa-altas pela fundamental, lama, compressor pela faixa de
 * loudness, de-esser pela sibilância, presença, ar, compensação). Mede o áudio já limpo quando a limpeza
 * estiver ligada. Roda num processo separado: leva de 10 a 60 s.
 */
async function analyzeVoice(projectId, args = {}) {
  const mediaName = resolveMedia(projectId, args);
  hasAudio(projectId, mediaName);
  const cur = current(projectId, mediaName);
  let file = mediaService.resolveMediaFile(projectId, mediaName);
  if (cur.cleanup && cleanup.active(cur.cleanup)) {
    const st = await cleanup.ensure(projectId, mediaName, cur.cleanup, { wait: true });
    if (st.status === 'ready') file = st.file;
  }
  const r = await require('./audio-worker').runTask({ task: 'voice-analyze', files: [file], overrides: args.overrides || {} });
  return { mediaName, measuredOn: file.endsWith('.flac') ? 'clean' : 'original', chain: r.chain, before: r.before, after: r.after, fundamental: r.fundamental };
}

/** Cadeia de voz a partir de um ponto de partida, com o limiar no nível medido da fala. */
function presetVoice(name, speechDb) {
  const p = VOICE_PRESETS[name];
  if (!p) fail('INVALID_ARGUMENTS', `Predefinição de voz desconhecida: ${name}. Use ${Object.keys(VOICE_PRESETS).join(', ')}.`);
  const { label, ...chain } = p;
  return voice.normalize({ ...chain, preset: name, thresholdDb: Number.isFinite(+speechDb) ? r1(clamp(+speechDb + 1, -40, -8)) : -24, reasons: { preset: `predefinição ${label}; limiar do compressor 1 dB acima da fala medida (${Number.isFinite(+speechDb) ? `${speechDb} dB` : 'sem medida'})` } });
}

/**
 * Aplica limpeza e/ou voz a todos os clipes da mídia (ou aos clipIds), numa transação.
 * cleanup: objeto | 'recommended' | 'light' | 'medium' | 'strong' | null (desliga). voice: objeto | 'recommended' |
 * nome de predefinição | null (desliga). Começa a gerar o arquivo limpo em segundo plano.
 */
async function apply(projectId, args = {}, { client = 'mcp-client', transport = 'core' } = {}) {
  const tl = timelineEngine.getTimeline(projectId);
  const mediaName = args.mediaName || (args.clipIds?.length ? tl.clips.find(c => c.id === args.clipIds[0])?.mediaName : null);
  const clips = clipsOf(tl, { mediaName, clipIds: args.clipIds });
  if (!clips.length) fail('NO_CLIPS', 'Nenhum clipe com áudio para tratar.');
  const patch = {};
  let analysis = null;
  const needAnalysis = (typeof args.cleanup === 'string') || (typeof args.voice === 'string' && args.voice !== 'recommended');
  if (needAnalysis) analysis = await cleanup.analyze(mediaService.resolveMediaFile(projectId, clips[0].mediaName));
  if (args.cleanup !== undefined) {
    if (args.cleanup === null || args.cleanup === false) patch.cleanup = { enabled: false };
    else if (typeof args.cleanup === 'string') {
      if (args.cleanup === 'recommended') patch.cleanup = analysis.recommended || { enabled: false };
      else if (CLEANUP_LEVELS[args.cleanup] !== undefined) patch.cleanup = cleanup.normalize({ ...(analysis.recommended || {}), enabled: true, denoise: CLEANUP_LEVELS[args.cleanup], gate: args.cleanup === 'strong' ? 0.5 : args.cleanup === 'medium' ? 0.35 : 0 });
      else fail('INVALID_ARGUMENTS', `cleanup "${args.cleanup}" desconhecido: use recommended, light, medium, strong, null ou os campos.`);
    } else patch.cleanup = cleanup.normalize({ ...(clips[0].audio?.cleanup || {}), ...args.cleanup });
  }
  if (args.voice !== undefined) {
    if (args.voice === null || args.voice === false) patch.voice = { enabled: false };
    else if (args.voice === 'recommended') patch.voice = voice.normalize({ ...(await analyzeVoice(projectId, { mediaName: clips[0].mediaName, overrides: args.overrides })).chain, preset: 'auto' });
    else if (typeof args.voice === 'string') patch.voice = presetVoice(args.voice, analysis?.speechDb);
    else patch.voice = voice.normalize({ ...(clips[0].audio?.voice || {}), ...args.voice });
  }
  if (!Object.keys(patch).length) fail('INVALID_ARGUMENTS', 'Nada para aplicar: informe cleanup e/ou voice.');
  const ops = clips.map(c => ({ type: 'setClip', clipId: c.id, audio: patch }));
  const what = [patch.cleanup ? (patch.cleanup.enabled === false ? 'limpeza desligada' : 'limpeza') : null, patch.voice ? (patch.voice.enabled === false ? 'voz sem tratamento' : 'tratamento de voz') : null].filter(Boolean).join(' e ');
  const res = timelineEngine.applyOperations(projectId, ops, { expectedRevision: args.expectedRevision, client, transport, tool: 'audio_treatment', summary: `Áudio: ${what} em ${clips.length} clipe(s)` });
  const media = [...new Set(clips.map(c => c.mediaName))];
  const clean = [];
  for (const m of media) {
    if (patch.cleanup && cleanup.active(patch.cleanup)) clean.push({ mediaName: m, ...(await cleanup.ensure(projectId, m, patch.cleanup)) });
  }
  return { ok: true, revision: res.revision, clips: clips.length, applied: patch, clean: clean.map(({ file, ...x }) => x), measured: analysis ? { noiseFloorDb: analysis.noiseFloorDb, speechDb: analysis.speechDb, snrDb: analysis.snrDb, level: analysis.level } : undefined };
}

/** Estado do tratamento em todas as mídias com áudio da timeline. */
function overview(projectId) {
  const tl = timelineEngine.getTimeline(projectId);
  const names = [...new Set(tl.clips.filter(c => c.mediaName && !/\.(png|jpe?g|webp|gif)$/i.test(c.mediaName) && c.type !== 'caption' && c.type !== 'text').map(c => c.mediaName))];
  return { medias: names.map(m => ({ mediaName: m, ...current(projectId, m) })), presets: { voice: Object.entries(VOICE_PRESETS).map(([id, v]) => ({ id, ...v })), cleanup: CLEANUP_LEVELS } };
}

module.exports = { analyze, analyzeVoice, apply, overview, current, presetVoice, VOICE_PRESETS, CLEANUP_LEVELS };
