'use strict';

/**
 * Overdub Local (Estágio A4) — substituição localizada de fala usando exclusivamente
 * motores TTS locais (Qwen3-TTS / Chatterbox pt-BR), Faster-Whisper local e FFmpeg.
 *
 * Regras invariantes:
 * - Zero APIs externas, zero serviços pagos, zero downloads automáticos.
 * - Transcrição/overdub nunca cria legendas visíveis se o projeto não tiver legendas.
 * - Em clipes de vídeo, substitui apenas o áudio mantendo a continuidade do vídeo original
 *   (com aviso explícito de que não há sincronização labial automática).
 * - Todas as edições passam por uma única transação atômica em timelineEngine.applyOperations
 *   com verificação de expectedRevision e reversão integral em 1 Ctrl+Z (undo).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, uid, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const { textEditingService } = require('../speech/text-editing-service');
const { audibleSpeechClips, resolveQuoteInDoc, tokenOf } = textEditingService;
const { voiceService, config: buildVoiceConfig } = require('./voice-service');
const models = require('./tts-model-manager');
const { ttsProvider } = require('./tts-provider');
const levels = require('../audio/audio-levels');
const fidelity = require('./voice-fidelity');
const compositor = require('../../engine/compositor');
const timebase = require('../../engine/timebase');
const { captionCorrectionOps } = require('../speech/transcript-correction-service');
const { runExecutable } = require('../../integrations/tool-locator');
const { USER_TRANSPORTS, isAgent: isAgentCtx } = require('../agent/agent-context');
const rangeProtection = require('../timeline/range-protection');

const FIT_MIN_RATIO = 0.8;
const FIT_MAX_RATIO = 1.25;
const NO_LIPSYNC_NOTICE = 'Substitui apenas o áudio mantendo a imagem original — sem sincronização labial automática.';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = v => Math.round((Number(v) || 0) * 10) / 10;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const fail = (code, message, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };
const validId = id => (/^[a-zA-Z0-9_-]{1,100}$/.test(String(id || '')) ? id : fail('OVERDUB_INVALID_ID', 'ID de prévia inválido'));

function snapToFrame(t, fps) {
  const f = Number(fps) > 0 ? Number(fps) : 30;
  return Math.round(Math.max(0, t) * f) / f;
}

function previewDir(projectId) {
  const dir = path.join(storage.projectPaths(projectId).analysis, 'overdub-previews');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function previewMetaPath(projectId, previewId) {
  return path.join(previewDir(projectId), `${validId(previewId)}.json`);
}

function readPreviewMeta(projectId, previewId) {
  const file = previewMetaPath(projectId, previewId);
  if (!fs.existsSync(file)) fail('OVERDUB_PREVIEW_NOT_FOUND', `Prévia de overdub não encontrada: ${previewId}`, 404);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    fail('OVERDUB_PREVIEW_INVALID', `Metadados da prévia corrompidos: ${previewId}`, 500);
  }
}

/** Resolve o trecho alvo na timeline editada a partir de wordIds, quote, start/end ou clipId. */
function resolveTargetSpan(projectId, tl, doc, opts = {}) {
  const fps = timebase.value(tl.settings.fpsRate || tl.settings.fps || 30);
  const frameEps = Math.max(0.015, 0.75 / fps);
  const tracks = new Map((tl.tracks || []).map(t => [t.id, t]));
  const allWords = doc.blocks.flatMap(b => b.words);
  const byId = new Map(allWords.map(w => [w.id, w]));
  const speechClips = audibleSpeechClips(tl, projectId);

  let t0 = null;
  let t1 = null;
  let ownerClipId = opts.ownerClipId || null;
  let speechClip = null;
  let selectedWords = [];

  if (Array.isArray(opts.wordIds) && opts.wordIds.length) {
    selectedWords = opts.wordIds.map(id => byId.get(id)).filter(Boolean).sort((a, b) => a.start - b.start);
    if (!selectedWords.length) fail('WORDS_NOT_FOUND', 'Palavras informadas não foram encontradas na timeline editada.', 404);
    const owners = new Set(selectedWords.map(w => w.ownerClipId));
    if (owners.size > 1) {
      fail('MULTI_CLIP_OVERDUB', 'Selecione palavras dentro de um único clipe contínuo para o overdub local.');
    }
    ownerClipId = selectedWords[0].ownerClipId;
    t0 = selectedWords[0].start;
    t1 = selectedWords[selectedWords.length - 1].end;
    speechClip = speechClips.find(c => (c.linkedTo || c.id) === ownerClipId) || null;
  } else if (opts.quote) {
    const matched = resolveQuoteInDoc(doc, opts.quote, Number(opts.after) || 0);
    if (!matched?.length) fail('QUOTE_NOT_FOUND', `Trecho "${opts.quote}" não encontrado na fala editada.`, 404);
    const owners = new Set(matched.map(w => w.ownerClipId));
    if (owners.size > 1) {
      fail('MULTI_CLIP_OVERDUB', 'O trecho citado atravessa mais de um clipe; faça o overdub por clipe.');
    }
    selectedWords = matched;
    ownerClipId = matched[0].ownerClipId;
    t0 = matched[0].start;
    t1 = matched[matched.length - 1].end;
    speechClip = speechClips.find(c => (c.linkedTo || c.id) === ownerClipId) || null;
  } else {
    const r = Array.isArray(opts.ranges) && opts.ranges[0] ? opts.ranges[0] : opts;
    const reqStart = Number(r.start);
    const reqEnd = Number(r.end);
    const hintClipId = r.ownerClipId || r.clipId || opts.clipId;
    if (Number.isFinite(reqStart) && Number.isFinite(reqEnd) && reqEnd > reqStart + 0.02) {
      speechClip = hintClipId
        ? speechClips.find(c => c.id === hintClipId || c.linkedTo === hintClipId)
        : speechClips.find(c => c.start < reqEnd - 0.01 && c.start + c.duration > reqStart + 0.01);
      if (!speechClip && hintClipId) {
        const raw = tl.clips.find(c => c.id === hintClipId);
        if (raw && raw.linkedAudioId) speechClip = speechClips.find(c => c.id === raw.linkedAudioId);
      }
      if (!speechClip) fail('TARGET_CLIP_NOT_FOUND', 'Nenhum clipe de fala encontrado no intervalo informado.', 404);
      ownerClipId = speechClip.linkedTo || speechClip.id;
      t0 = reqStart;
      t1 = reqEnd;
    } else if (hintClipId) {
      speechClip = speechClips.find(c => c.id === hintClipId || c.linkedTo === hintClipId) || null;
      if (!speechClip) {
        const raw = tl.clips.find(c => c.id === hintClipId);
        if (raw?.linkedAudioId) speechClip = speechClips.find(c => c.id === raw.linkedAudioId) || null;
      }
      if (!speechClip) fail('TARGET_CLIP_NOT_FOUND', `Clipe de fala não encontrado: ${hintClipId}`, 404);
      ownerClipId = speechClip.linkedTo || speechClip.id;
      const owner = tl.clips.find(c => c.id === ownerClipId) || speechClip;
      t0 = owner.start;
      t1 = owner.start + owner.duration;
    }
  }

  if (!speechClip || !ownerClipId || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0 + 0.02) {
    fail('NO_TARGET_SPAN', 'Informe wordIds, quote, start/end ou clipId válidos para o overdub.');
  }

  const ownerClip = tl.clips.find(c => c.id === ownerClipId) || speechClip;
  const tr = tracks.get(ownerClip.trackId);
  if (tr?.locked) fail('TRACK_LOCKED', `A faixa "${tr.name}" está bloqueada para edição.`, 409);
  if (speechClip.id !== ownerClip.id) {
    const str = tracks.get(speechClip.trackId);
    if (str?.locked) fail('TRACK_LOCKED', `A faixa "${str.name}" está bloqueada para edição.`, 409);
  }

  const clipStart = ownerClip.start;
  const clipEnd = ownerClip.start + ownerClip.duration;
  t0 = snapToFrame(clamp(t0, clipStart, clipEnd), fps);
  t1 = snapToFrame(clamp(t1, clipStart, clipEnd), fps);
  if (t0 <= clipStart + frameEps) t0 = clipStart;
  if (t1 >= clipEnd - frameEps) t1 = clipEnd;
  if (t1 - t0 < Math.max(0.04, 1 / fps)) {
    fail('INVALID_TARGET_SPAN', 'O trecho selecionado é curto demais para overdub.');
  }

  const isAgent = opts.transport ? !USER_TRANSPORTS.has(opts.transport) : isAgentCtx();
  if (isAgent) {
    const prot = rangeProtection.active(tl);
    if (prot.some(p => t0 < p.end && p.start < t1)) {
      fail('PROTECTED_RANGE', `O trecho ${t0.toFixed(2)}–${t1.toFixed(2)}s está protegido pelo usuário.`, 409);
    }
  }

  if (!selectedWords.length) {
    selectedWords = allWords.filter(w => w.ownerClipId === ownerClipId && w.end > t0 + 0.01 && w.start < t1 - 0.01);
  }

  return {
    fps,
    frameEps,
    t0: r3(t0),
    t1: r3(t1),
    duration: r3(t1 - t0),
    ownerClip,
    speechClip,
    selectedWords,
    atHead: t0 <= clipStart + frameEps,
    atTail: t1 >= clipEnd - frameEps
  };
}

/** Captura as palavras vizinhas (±contextWords) ao redor de [t0, t1] para prosódia natural. */
function captureContextWords(doc, ownerClipId, t0, t1, selectedWords, contextWords = 2) {
  const n = clamp(Math.round(Number(contextWords ?? 2)), 0, 6);
  const clipWords = doc.blocks
    .filter(b => b.ownerClipId === ownerClipId)
    .flatMap(b => b.words)
    .sort((a, b) => a.start - b.start);
  const selectedIds = new Set(selectedWords.map(w => w.id));
  const beforePool = clipWords.filter(w => !selectedIds.has(w.id) && w.end <= t0 + 0.02);
  const afterPool = clipWords.filter(w => !selectedIds.has(w.id) && w.start >= t1 - 0.02);
  const beforeWords = n > 0 ? beforePool.slice(-n) : [];
  const afterWords = n > 0 ? afterPool.slice(0, n) : [];
  return {
    contextWords: n,
    beforeWords,
    afterWords,
    before: beforeWords.map(w => w.text).join(' ').trim(),
    after: afterWords.map(w => w.text).join(' ').trim(),
    originalText: selectedWords.map(w => w.text).join(' ').trim()
  };
}

/** Mede loudness do trecho alvo na mídia de origem e converte para LUFS efetivo na timeline. */
function measureTargetLoudness(projectId, tl, speechClip, t0, t1) {
  let file = null;
  try { file = mediaService.resolveMediaFile(projectId, speechClip.mediaName); } catch { return { sourceLufs: null, effectiveLufs: null, momentaryMaxLufs: null, samplePeakDb: null }; }
  const localA = Math.max(0, t0 - speechClip.start);
  const localB = Math.min(speechClip.duration, t1 - speechClip.start);
  const srcA = compositor.sourceTime(speechClip, localA);
  const srcB = compositor.sourceTime(speechClip, localB);
  const span = Math.max(0.5, srcB - srcA);
  let measured = levels.measureFile(file, { start: Math.max(0, srcA), duration: span });
  if (!Number.isFinite(measured?.integratedLufs)) {
    measured = levels.measureFile(file);
  }
  levels.flush();
  const clipVol = Number(speechClip.audio?.volume ?? 1);
  const trackVol = Number(tl.tracks.find(t => t.id === speechClip.trackId)?.volume ?? 1);
  const gainDb = 20 * Math.log10(Math.max(1e-4, clipVol * trackVol));
  const sourceLufs = Number.isFinite(measured?.integratedLufs) ? r1(measured.integratedLufs) : null;
  const effectiveLufs = sourceLufs !== null ? r1(sourceLufs + gainDb) : null;
  return {
    sourceLufs,
    effectiveLufs,
    momentaryMaxLufs: Number.isFinite(measured?.momentaryMaxLufs) ? r1(measured.momentaryMaxLufs) : null,
    samplePeakDb: Number.isFinite(measured?.samplePeakDb) ? r1(measured.samplePeakDb) : null
  };
}

/** Lista perfis de clonagem local autorizados e modelos de clonagem instalados. */
function listAuthorizedCloneProfiles() {
  const voicesDir = path.join(models.rootDir(), 'voices');
  const { presets } = voiceService.voices();
  const profiles = presets
    .filter(p => p.mode === 'clone' && p.consent?.authorized === true)
    .map(p => {
      const m = (() => { try { return models.model(p.modelId); } catch { return null; } })();
      const refWav = path.join(voicesDir, `${p.id}.wav`);
      const modelInstalled = m ? models.installed(m.id) : false;
      const runtimeInstalled = m ? models.runtimeInstalled(m.provider) : false;
      return {
        id: p.id,
        name: p.name,
        modelId: p.modelId,
        provider: m?.provider || null,
        language: p.language || 'Portuguese',
        locale: p.locale || 'pt-BR',
        cloneMode: p.cloneMode || (m?.provider === 'chatterbox' ? 'prompt' : 'x-vector'),
        favorite: Boolean(p.favorite),
        hasReferenceAudio: fs.existsSync(refWav),
        modelInstalled,
        runtimeInstalled,
        ready: Boolean(fs.existsSync(refWav) && modelInstalled && runtimeInstalled)
      };
    });

  const installedModels = models.MODELS
    .filter(m => m.mode === 'clone')
    .map(m => ({
      id: m.id,
      label: m.label || m.id,
      provider: m.provider,
      installed: models.installed(m.id),
      runtimeInstalled: models.runtimeInstalled(m.provider)
    }));

  return { profiles, installedModels };
}

/** Planeja um overdub local sobre a timeline editada sem modificar nada. */
function plan(projectId, opts = {}) {
  const tl = timelineEngine.getTimeline(projectId);
  const doc = textEditingService.getDocument(projectId, { includePauses: false, includeCandidates: false });
  const span = resolveTargetSpan(projectId, tl, doc, opts);
  const context = captureContextWords(doc, span.ownerClip.id, span.t0, span.t1, span.selectedWords, opts.contextWords ?? 2);
  const loudness = measureTargetLoudness(projectId, tl, span.speechClip, span.t0, span.t1);
  const voiceChain = span.speechClip.audio?.voice || span.ownerClip.audio?.voice || null;
  const mediaInfo = mediaService.lookupMediaSync(projectId, span.ownerClip.mediaName);
  const isVideo = span.ownerClip.type !== 'audio' && (span.ownerClip.mediaKind === 'video' || Boolean(mediaInfo?.video));
  const { profiles, installedModels } = listAuthorizedCloneProfiles();

  return {
    ok: true,
    projectId,
    revision: tl.revision,
    target: {
      clipId: span.speechClip.id,
      ownerClipId: span.ownerClip.id,
      trackId: span.ownerClip.trackId,
      audioTrackId: span.speechClip.trackId,
      mediaName: span.ownerClip.mediaName,
      isVideo,
      start: span.t0,
      end: span.t1,
      duration: span.duration,
      atHead: span.atHead,
      atTail: span.atTail,
      originalText: context.originalText,
      wordIds: span.selectedWords.map(w => w.id),
      loudness,
      voiceChain,
      clipVolume: Number(span.speechClip.audio?.volume ?? 1)
    },
    context,
    voices: profiles,
    installedModels,
    lipSync: false,
    videoPreserved: isVideo,
    notice: isVideo ? NO_LIPSYNC_NOTICE : null
  };
}

/** Alinha tokens [antes, substituicao, depois] aos tempos de palavra transcritos pelo Whisper. */
function alignContextBounds(beforeText, replText, afterText, heardWords, lang = 'pt') {
  const bToks = fidelity.words(beforeText, lang);
  const rToks = fidelity.words(replText, lang);
  const aToks = fidelity.words(afterText, lang);
  if (!rToks.length || !Array.isArray(heardWords) || !heardWords.length) return null;

  const ref = [
    ...bToks.map(w => ({ w, seg: 'before' })),
    ...rToks.map(w => ({ w, seg: 'repl' })),
    ...aToks.map(w => ({ w, seg: 'after' }))
  ];
  const hyp = [];
  for (const hw of heardWords) {
    for (const w of fidelity.words(hw.word, lang)) {
      if (Number.isFinite(Number(hw.start)) && Number.isFinite(Number(hw.end))) {
        hyp.push({ w, start: Number(hw.start), end: Number(hw.end) });
      }
    }
  }
  if (!hyp.length) return null;

  const n = ref.length;
  const m = hyp.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (ref[i - 1].w === hyp[j - 1].w ? 0 : 1)
      );
    }
  }

  const matched = [];
  for (let i = n, j = m; i > 0 || j > 0;) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1].w === hyp[j - 1].w ? 0 : 1)) {
      matched.push({ seg: ref[i - 1].seg, exact: ref[i - 1].w === hyp[j - 1].w, hyp: hyp[j - 1] });
      i--;
      j--;
    } else if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) {
      j--;
    } else {
      i--;
    }
  }
  matched.reverse();

  const replMatched = matched.filter(x => x.seg === 'repl');
  const exactRepl = replMatched.filter(x => x.exact);
  if (!replMatched.length || exactRepl.length < Math.max(1, Math.ceil(rToks.length * 0.5))) return null;

  const beforeMatched = matched.filter(x => x.seg === 'before');
  const afterMatched = matched.filter(x => x.seg === 'after');
  const replStart = replMatched[0].hyp.start;
  const replEnd = replMatched[replMatched.length - 1].hyp.end;
  if (!(replEnd > replStart + 0.04)) return null;

  const beforeEnd = beforeMatched.length ? beforeMatched[beforeMatched.length - 1].hyp.end : null;
  const afterStart = afterMatched.length ? afterMatched[0].hyp.start : null;

  const start = beforeEnd !== null
    ? Math.max(0, Math.min(replStart, (beforeEnd + replStart) / 2))
    : Math.max(0, replStart - 0.03);
  const end = afterStart !== null
    ? Math.max(replEnd, (replEnd + afterStart) / 2)
    : replEnd + 0.04;

  if (!(end > start + 0.05)) return null;
  return { start: r3(start), end: r3(end), matchedTokens: exactRepl.length, totalTokens: rToks.length };
}

/** Resolve perfil de clonagem autorizado e modelo local sem acionar downloads. */
function resolveVoiceAndConfig(opts = {}, voicesList = []) {
  if (opts.modelId && !models.installed(opts.modelId)) {
    fail('TTS_MODEL_MISSING', `Checkpoint "${opts.modelId}" não está instalado localmente. Instale em Vozes IA / Modelos.`, 400);
  }
  const chosenId = opts.voiceId || voicesList.find(v => v.ready)?.id || voicesList[0]?.id || null;
  if (!chosenId) {
    fail('TTS_CONSENT_REQUIRED', 'Nenhum perfil de voz clonada autorizado encontrado. Crie e autorize um perfil em Vozes IA antes do overdub.', 400);
  }
  const voiceFile = path.join(models.rootDir(), 'voices', `${validId(chosenId)}.json`);
  const profile = models.read(voiceFile);
  if (!profile?.consent?.authorized || profile.mode !== 'clone' || !fs.existsSync(path.join(models.rootDir(), 'voices', `${chosenId}.wav`))) {
    fail('TTS_CONSENT_REQUIRED', 'Selecione um perfil local de clonagem com autorização explícita.', 400);
  }
  const modelId = opts.modelId || profile.modelId || 'chatterbox-pt-br-clone';
  if (!models.installed(modelId)) {
    fail('TTS_MODEL_MISSING', `Checkpoint "${modelId}" não instalado localmente.`, 400);
  }
  const prov = models.providerOf(modelId);
  if (!models.runtimeInstalled(prov.id)) {
    fail('TTS_RUNTIME_MISSING', `Runtime local ${prov.label} não está instalado.`, 400);
  }
  const cfg = buildVoiceConfig({
    modelId,
    voiceId: profile.id,
    cloneMode: opts.cloneMode || (prov.id === 'chatterbox' ? 'prompt' : profile.cloneMode),
    language: opts.language || profile.language || 'Portuguese',
    locale: opts.locale || profile.locale,
    seed: opts.seed ?? null,
    device: opts.device || 'cuda',
    sampling: opts.sampling || {}
  }, { profile });
  return { profile, config: cfg };
}

/** Converte áudio para WAV 48kHz PCM16 compatível com HTML5 audio, WebAudio e FFmpeg. */
async function renderWavSegment(srcPath, outPath, { start = null, end = null, speed = 1, gainDb = 0 } = {}) {
  const filters = [];
  if (Number.isFinite(start) || Number.isFinite(end)) {
    const parts = [];
    if (Number.isFinite(start) && start > 0) parts.push(`start=${start.toFixed(4)}`);
    if (Number.isFinite(end) && end > 0) parts.push(`end=${end.toFixed(4)}`);
    if (parts.length) filters.push(`atrim=${parts.join(':')}`, 'asetpts=PTS-STARTPTS');
  }
  const spd = clamp(Number(speed) || 1, 0.5, 2.0);
  if (Math.abs(spd - 1) > 0.002) {
    filters.push(`atempo=${spd.toFixed(4)}`);
  }
  const gDb = clamp(Number(gainDb) || 0, -24, 24);
  if (Math.abs(gDb) > 0.05) {
    filters.push(`volume=${gDb.toFixed(2)}dB`);
  }
  filters.push('aresample=48000');

  const tmp = `${outPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp.wav`;
  try {
    await runExecutable('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', srcPath,
      '-vn',
      '-af', filters.join(','),
      '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le',
      tmp
    ], { timeout: 60000 });
    await fsp.rename(tmp, outPath);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Gera ou reajusta uma prévia local de overdub para escuta e ajuste fino antes de aplicar.
 */
async function preview(projectId, opts = {}) {
  const pid = projectId;
  const dir = previewDir(pid);

  // Reajuste rápido em cima de uma prévia já gerada (sem re-executar TTS)
  if (opts.previewId && fs.existsSync(previewMetaPath(pid, opts.previewId))) {
    const prev = readPreviewMeta(pid, opts.previewId);
    const normStr = v => (v === undefined || v === null || v === '' ? undefined : String(v).trim());
    const normSeed = opts.seed === undefined || opts.seed === '' ? undefined : (opts.seed === null ? null : Number(opts.seed));
    const sameText = normStr(opts.replacementText) === undefined || normStr(opts.replacementText) === prev.replacementText;
    const sameVoice = normStr(opts.voiceId) === undefined || normStr(opts.voiceId) === (prev.voiceId ?? undefined);
    const sameModel = normStr(opts.modelId) === undefined || normStr(opts.modelId) === (prev.modelId ?? undefined);
    const sameSeed = normSeed === undefined || normSeed === prev.seed;
    const sameContext = opts.contextWords === undefined || Number(opts.contextWords) === prev.context?.contextWords;
    if (!opts.testAudioPath && sameText && sameVoice && sameModel && sameSeed && sameContext && prev.basePath && fs.existsSync(prev.basePath)) {
      const baseDur = Number(prev.baseDuration) || 1;
      const trimIn = r3(clamp(Number(opts.trimIn ?? prev.tuning?.trimIn ?? 0), 0, Math.max(0, baseDur - 0.1)));
      const trimOut = r3(clamp(Number(opts.trimOut ?? prev.tuning?.trimOut ?? 0), 0, Math.max(0, baseDur - trimIn - 0.08)));
      const speed = r3(clamp(Number(opts.speed ?? prev.tuning?.speed ?? 1), 0.75, 1.35));
      const gainDb = r1(clamp(Number(opts.gainDb ?? prev.tuning?.gainDb ?? 0), -18, 18));
      const crossfadeMs = Math.round(clamp(Number(opts.crossfadeMs ?? prev.tuning?.crossfadeMs ?? 40), 0, 500));
      const fitDuration = opts.fitDuration !== undefined ? Boolean(opts.fitDuration) : Boolean(prev.tuning?.fitDuration);
      const matchLoudness = opts.matchLoudness !== undefined ? Boolean(opts.matchLoudness) : prev.tuning?.matchLoudness !== false;
      const matchVoiceChain = opts.matchVoiceChain !== undefined ? Boolean(opts.matchVoiceChain) : prev.tuning?.matchVoiceChain !== false;

      const outWav = path.join(dir, `${prev.previewId}.wav`);
      const autoGainDb = matchLoudness ? (prev.recommendedGainDb || 0) : 0;
      await renderWavSegment(prev.basePath, outWav, {
        start: trimIn > 0 ? trimIn : null,
        end: trimOut > 0 ? Math.max(trimIn + 0.08, baseDur - trimOut) : null,
        speed,
        gainDb: gainDb + autoGainDb
      });
      const tunedMeas = levels.measureFile(outWav);
      levels.flush();
      const tunedDur = tunedMeas?.durationMs ? r3(tunedMeas.durationMs / 1000) : r3((baseDur - trimIn - trimOut) / speed);
      const updated = {
        ...prev,
        updatedAt: new Date().toISOString(),
        duration: tunedDur,
        measuredLufs: Number.isFinite(tunedMeas?.integratedLufs) ? r1(tunedMeas.integratedLufs) : prev.measuredLufs,
        tuning: { speed, trimIn, trimOut, gainDb, crossfadeMs, fitDuration, matchLoudness, matchVoiceChain },
        audioPath: outWav,
        audioUrl: `/api/projects/${pid}/overdub/preview?id=${prev.previewId}`
      };
      atomicWriteJsonSync(previewMetaPath(pid, prev.previewId), updated);
      return { ok: true, reusedBase: true, ...updated };
    }
  }

  const replacementText = String(opts.replacementText || '').trim();
  if (!replacementText) fail('OVERDUB_TEXT_REQUIRED', 'Informe "replacementText" com o texto substituto.');
  if (replacementText.length > 600) fail('OVERDUB_TEXT_LIMIT', 'O texto do overdub deve ter no máximo 600 caracteres.');

  const planned = plan(pid, opts);
  const contextWords = clamp(Math.round(Number(opts.contextWords ?? 2)), 0, 6);
  const doc = textEditingService.getDocument(pid, { includePauses: false, includeCandidates: false });
  const span = resolveTargetSpan(pid, timelineEngine.getTimeline(pid), doc, opts);
  const ctx = captureContextWords(doc, span.ownerClip.id, span.t0, span.t1, span.selectedWords, contextWords);
  const hasContext = contextWords > 0 && Boolean(ctx.before || ctx.after);

  const previewId = uid('ov');
  const rawSynthWav = path.join(dir, `${previewId}.raw.wav`);
  const baseWav = path.join(dir, `${previewId}.base.wav`);
  const tunedWav = path.join(dir, `${previewId}.wav`);

  let usedVoice = null;
  let usedConfig = null;
  let trimMethod = 'direct-synthesis';
  let execution = null;
  let testHookUsed = false;

  if (opts.testAudioPath) {
    const testSrc = path.resolve(String(opts.testAudioPath));
    if (!fs.existsSync(testSrc)) fail('OVERDUB_TEST_AUDIO_MISSING', `Arquivo de áudio de teste não encontrado: ${testSrc}`);
    testHookUsed = true;
    await renderWavSegment(testSrc, rawSynthWav);
    const ver = fidelity.status('Portuguese');
    if (hasContext && ver.available) {
      try {
        const tr = await fidelity.transcribe(rawSynthWav, { language: 'Portuguese' });
        const heard = (tr.segments || []).flatMap(s => Array.isArray(s.words) && s.words.length ? s.words : [{ word: s.text, start: s.start, end: s.end }]);
        const bounds = alignContextBounds(ctx.before, replacementText, ctx.after, heard, 'pt');
        if (bounds) {
          await renderWavSegment(rawSynthWav, baseWav, { start: bounds.start, end: bounds.end });
          trimMethod = 'whisper-context-alignment';
        }
      } catch {}
    }
    if (!fs.existsSync(baseWav)) {
      await fsp.copyFile(rawSynthWav, baseWav);
      trimMethod = 'direct-test-audio';
    }
    await fsp.rm(rawSynthWav, { force: true }).catch(() => {});
  } else {
    const resolved = resolveVoiceAndConfig(opts, planned.voices);
    usedVoice = resolved.profile;
    usedConfig = resolved.config;

    if (ttsProvider.busy) fail('TTS_BUSY', 'Uma síntese de voz já está em execução; aguarde antes de gerar o overdub.', 409);
    const release = require('../gpu-lease').acquire('tts');
    ttsProvider.busy = true;
    try {
      const refPath = path.join(models.rootDir(), 'voices', `${usedConfig.voiceId}.wav`);
      const refTextOpt = usedConfig.cloneMode === 'icl' ? { referenceText: String(usedVoice.referenceText || '').trim() } : {};
      const fullText = hasContext ? [ctx.before, replacementText, ctx.after].filter(Boolean).join(' ') : replacementText;

      const gen = await ttsProvider.generate(usedConfig.modelId, {
        ...usedConfig,
        jobId: previewId,
        generationId: previewId,
        segmentId: 'overdub',
        text: fullText,
        attempt: 0,
        outputPath: rawSynthWav,
        referencePath: refPath,
        ...refTextOpt
      });
      execution = gen.execution || null;

      const langCode = fidelity.languageCode(usedConfig.language) || 'pt';
      const ver = fidelity.status(usedConfig.language);
      let trimmed = false;

      if (hasContext && ver.available) {
        try {
          const tr = await fidelity.transcribe(rawSynthWav, { language: usedConfig.language });
          const heard = (tr.segments || []).flatMap(s => Array.isArray(s.words) && s.words.length ? s.words : [{ word: s.text, start: s.start, end: s.end }]);
          const bounds = alignContextBounds(ctx.before, replacementText, ctx.after, heard, langCode);
          if (bounds) {
            await renderWavSegment(rawSynthWav, baseWav, { start: bounds.start, end: bounds.end });
            trimMethod = 'whisper-context-alignment';
            trimmed = true;
          }
        } catch {}
      }

      if (!trimmed && hasContext) {
        // Fallback seguro: sem alinhamento confiável das palavras de contexto, sintetiza direto o trecho alvo
        const directWav = path.join(dir, `${previewId}.direct.wav`);
        try {
          const gen2 = await ttsProvider.generate(usedConfig.modelId, {
            ...usedConfig,
            jobId: previewId,
            generationId: `${previewId}-direct`,
            segmentId: 'overdub-direct',
            text: replacementText,
            attempt: 0,
            outputPath: directWav,
            referencePath: refPath,
            ...refTextOpt
          });
          execution = gen2.execution || execution;
          await renderWavSegment(directWav, baseWav);
          trimMethod = 'direct-synthesis-fallback';
          trimmed = true;
        } finally {
          await fsp.rm(directWav, { force: true }).catch(() => {});
        }
      }

      if (!trimmed) {
        if (ver.available) {
          try {
            const check = await fidelity.verify(rawSynthWav, replacementText, { duration: gen.duration, language: usedConfig.language });
            if (check.checked && check.cutAt != null) {
              await fidelity.trim(rawSynthWav, check.cutAt);
            }
          } catch {}
        }
        await renderWavSegment(rawSynthWav, baseWav);
        trimMethod = 'direct-synthesis';
      }
    } finally {
      try { await ttsProvider.unload(); } catch {}
      ttsProvider.busy = false;
      release();
      await fsp.rm(rawSynthWav, { force: true }).catch(() => {});
    }
  }

  const baseMeas = levels.measureFile(baseWav);
  const baseDuration = r3((baseMeas?.durationMs || 0) / 1000) || 0.5;
  const baseLufs = Number.isFinite(baseMeas?.integratedLufs) ? r1(baseMeas.integratedLufs) : null;
  const targetLufs = planned.target.loudness.effectiveLufs;
  const recommendedSpeed = r3(clamp(baseDuration / Math.max(0.08, planned.target.duration), 0.75, 1.35));
  const recommendedGainDb = (Number.isFinite(targetLufs) && Number.isFinite(baseLufs))
    ? r1(clamp(targetLufs - baseLufs, -18, 18))
    : 0;

  const trimIn = r3(clamp(Number(opts.trimIn ?? 0), 0, Math.max(0, baseDuration - 0.1)));
  const trimOut = r3(clamp(Number(opts.trimOut ?? 0), 0, Math.max(0, baseDuration - trimIn - 0.08)));
  const speed = r3(clamp(Number(opts.speed ?? 1), 0.75, 1.35));
  const gainDb = r1(clamp(Number(opts.gainDb ?? 0), -18, 18));
  const crossfadeMs = Math.round(clamp(Number(opts.crossfadeMs ?? 40), 0, 500));
  const fitDuration = opts.fitDuration !== undefined ? Boolean(opts.fitDuration) : planned.target.isVideo;
  const matchLoudness = opts.matchLoudness !== false;
  const matchVoiceChain = opts.matchVoiceChain !== false;

  const autoGainDb = matchLoudness ? recommendedGainDb : 0;
  await renderWavSegment(baseWav, tunedWav, {
    start: trimIn > 0 ? trimIn : null,
    end: trimOut > 0 ? Math.max(trimIn + 0.08, baseDuration - trimOut) : null,
    speed,
    gainDb: gainDb + autoGainDb
  });

  const tunedMeas = levels.measureFile(tunedWav);
  levels.flush();
  const tunedDuration = r3((tunedMeas?.durationMs || 0) / 1000) || r3((baseDuration - trimIn - trimOut) / speed);
  const measuredLufs = Number.isFinite(tunedMeas?.integratedLufs) ? r1(tunedMeas.integratedLufs) : baseLufs;

  const meta = {
    ok: true,
    previewId,
    projectId: pid,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    target: planned.target,
    context: ctx,
    replacementText,
    voiceId: usedConfig?.voiceId || (opts.voiceId ? String(opts.voiceId).trim() : null),
    voiceName: usedVoice?.name || (testHookUsed ? 'Teste determinístico' : null),
    modelId: usedConfig?.modelId || (opts.modelId ? String(opts.modelId).trim() : null),
    cloneMode: usedConfig?.cloneMode || opts.cloneMode || null,
    seed: usedConfig?.seed ?? (opts.seed ?? null),
    sampling: usedConfig?.sampling || {},
    trimMethod,
    testHook: testHookUsed || undefined,
    execution,
    baseDuration,
    baseLufs,
    duration: tunedDuration,
    measuredLufs,
    recommendedSpeed,
    recommendedGainDb,
    tuning: { speed, trimIn, trimOut, gainDb, crossfadeMs, fitDuration, matchLoudness, matchVoiceChain },
    basePath: baseWav,
    audioPath: tunedWav,
    audioUrl: `/api/projects/${pid}/overdub/preview?id=${previewId}`,
    lipSync: false,
    videoPreserved: planned.target.isVideo,
    notice: planned.notice
  };

  atomicWriteJsonSync(previewMetaPath(pid, previewId), meta);
  return meta;
}

/** Constrói operações para atualizar legendas JÁ EXISTENTES (nunca cria legendas novas). */
function existingCaptionUpdateOps(tl, target, replacementText) {
  const existingCaps = (tl.clips || []).filter(c => c.type === 'caption');
  if (!existingCaps.length) return [];

  const speechClip = tl.clips.find(c => c.id === target.clipId) || tl.clips.find(c => c.id === target.ownerClipId);
  if (!speechClip) return [];

  const oldWordsList = String(target.originalText || '').trim().split(/\s+/).filter(Boolean);
  const newWordsList = String(replacementText || '').trim().split(/\s+/).filter(Boolean);
  if (!newWordsList.length) return [];

  if (oldWordsList.length && speechClip.mediaName) {
    const srcA = compositor.sourceTime(speechClip, Math.max(0, target.start - speechClip.start));
    const srcB = compositor.sourceTime(speechClip, Math.min(speechClip.duration, target.end - speechClip.start));
    const span = Math.max(0.05, srcB - srcA);
    const oldTimed = oldWordsList.map((word, idx) => ({
      word,
      start: r3(srcA + (span * idx) / oldWordsList.length),
      end: r3(srcA + (span * (idx + 1)) / oldWordsList.length)
    }));
    const newTimed = newWordsList.map((word, idx) => ({
      word,
      start: r3(srcA + (span * idx) / newWordsList.length),
      end: r3(srcA + (span * (idx + 1)) / newWordsList.length)
    }));
    const ops = captionCorrectionOps(tl, speechClip.mediaName, [{
      from: oldWordsList.join(' '),
      to: newWordsList.join(' '),
      oldWords: oldTimed,
      words: newTimed
    }]);
    if (ops.length) return ops;
  }

  // Fallback por interseção temporal direta em legendas sobrepostas a [target.start, target.end]
  const ops = [];
  const oldNorm = oldWordsList.map(tokenOf).filter(Boolean);
  for (const cap of existingCaps) {
    if (cap.start + cap.duration <= target.start + 0.02 || cap.start >= target.end - 0.02) continue;
    if (Array.isArray(cap.words) && cap.words.length && oldNorm.length) {
      const capWords = cap.words.map(w => ({ ...w }));
      const idx = capWords.findIndex((w, i) => {
        const abs = cap.start + w.t;
        return abs >= target.start - 0.25 && abs <= target.end + 0.25 &&
          oldNorm.every((tok, j) => capWords[i + j] && tokenOf(capWords[i + j].w) === tok);
      });
      if (idx >= 0) {
        const slice = capWords.slice(idx, idx + oldNorm.length);
        const wStart = slice[0].t;
        const wEnd = slice[slice.length - 1].t + (slice[slice.length - 1].d || 0.1);
        const repl = newWordsList.map((w, j) => ({
          ...slice[0],
          w,
          t: r3(wStart + ((wEnd - wStart) * j) / newWordsList.length),
          d: r3(Math.max(0.05, (wEnd - wStart) / newWordsList.length))
        }));
        capWords.splice(idx, oldNorm.length, ...repl);
        ops.push({ type: 'setClip', clipId: cap.id, props: { text: capWords.map(w => w.w).join(' '), words: capWords } });
      }
    } else if (target.originalText) {
      const esc = oldWordsList.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
      const re = new RegExp(`(^|[^\\p{L}\\p{N}])${esc}(?=$|[^\\p{L}\\p{N}])`, 'iu');
      if (re.test(cap.text || '')) {
        ops.push({ type: 'setClip', clipId: cap.id, props: { text: String(cap.text).replace(re, (_, pre) => `${pre}${newWordsList.join(' ')}`) } });
      }
    }
  }
  return ops;
}

/**
 * Aplica o overdub local de forma não destrutiva e reversível em 1 única transação atômica.
 * - Faixa só de áudio (a1): divide em t0/t1, substitui o trecho intermediário com crossfade e fit/ripple.
 * - Vídeo + áudio (v1): preserva continuidade do vídeo (divide v1 em t0/t1, silencia apenas o segmento
 *   intermediário do vídeo e coloca o áudio overdub sincronizado em a1 ou faixa livre de diálogo).
 */
async function apply(projectId, opts = {}) {
  const pid = projectId;
  let tl = timelineEngine.getTimeline(pid);
  const expected = timelineEngine.normalizeRevisionId(opts.expectedRevision);
  if (expected && expected !== tl.revision) {
    fail('REVISION_CONFLICT', 'A timeline mudou em outra sessão. Recarregue antes de aplicar o overdub.', 409);
  }

  let meta;
  if (opts.previewId) {
    meta = readPreviewMeta(pid, opts.previewId);
    const hasTuningOverride = ['speed', 'trimIn', 'trimOut', 'gainDb', 'crossfadeMs', 'fitDuration', 'matchLoudness', 'matchVoiceChain']
      .some(k => opts[k] !== undefined && opts[k] !== meta.tuning?.[k]);
    if (hasTuningOverride || !fs.existsSync(meta.audioPath)) {
      meta = await preview(pid, { ...opts, previewId: opts.previewId });
    }
  } else {
    meta = await preview(pid, opts);
  }

  tl = timelineEngine.getTimeline(pid);
  if (expected && expected !== tl.revision) {
    fail('REVISION_CONFLICT', 'A timeline mudou durante a preparação do overdub.', 409);
  }

  const target = meta.target;
  const ownerClip = tl.clips.find(c => c.id === target.ownerClipId);
  if (!ownerClip) fail('TARGET_CLIP_NOT_FOUND', 'O clipe alvo do overdub não está mais na timeline.', 409);

  const tracks = new Map((tl.tracks || []).map(t => [t.id, t]));
  const ownerTrack = tracks.get(ownerClip.trackId);
  if (ownerTrack?.locked) fail('TRACK_LOCKED', `A faixa "${ownerTrack.name}" está bloqueada para edição.`, 409);

  const isAgent = opts.transport ? !USER_TRANSPORTS.has(opts.transport) : isAgentCtx();
  if (isAgent) {
    const prot = rangeProtection.active(tl);
    if (prot.some(p => target.start < p.end && p.start < target.end)) {
      fail('PROTECTED_RANGE', `O trecho ${target.start.toFixed(2)}–${target.end.toFixed(2)}s está protegido pelo usuário.`, 409);
    }
  }

  const fps = timebase.value(tl.settings.fpsRate || tl.settings.fps || 30);
  const frameEps = Math.max(0.015, 0.75 / fps);
  const t0 = target.start;
  const t1 = target.end;
  const spanDur = r3(t1 - t0);
  const atHead = t0 <= ownerClip.start + frameEps;
  const atTail = t1 >= ownerClip.start + ownerClip.duration - frameEps;

  const isVideo = Boolean(target.isVideo);
  const fitDuration = opts.fitDuration !== undefined ? Boolean(opts.fitDuration) : (meta.tuning?.fitDuration ?? isVideo);
  const crossfadeMs = Math.round(clamp(Number(opts.crossfadeMs ?? meta.tuning?.crossfadeMs ?? 40), 0, 500));
  const crossfadeSec = r3(crossfadeMs / 1000);
  const matchLoudness = opts.matchLoudness !== false && meta.tuning?.matchLoudness !== false;
  const matchVoiceChain = opts.matchVoiceChain !== false && meta.tuning?.matchVoiceChain !== false;

  let sourceForImport = meta.audioPath;
  let finalClipDur = meta.duration;
  let fitTempPath = null;
  const warnings = [];

  if (fitDuration && Math.abs(meta.duration - spanDur) > 0.02) {
    // Faixa em que a mudança de andamento ainda soa natural (atempo preserva o tom). Fora dela a fala
    // soa acelerada/arrastada: em vídeo recusamos (não há como abrir espaço sem mexer na imagem);
    // em áudio puro ajustamos até o limite e a diferença vira ripple.
    const want = meta.duration / Math.max(0.08, spanDur);
    const ratio = clamp(want, FIT_MIN_RATIO, FIT_MAX_RATIO);
    if (isVideo && want > FIT_MAX_RATIO + 1e-3) {
      fail('OVERDUB_TOO_LONG', `A fala gerada (${r3(meta.duration)}s) não cabe nos ${spanDur}s do trecho sem acelerar mais de ${FIT_MAX_RATIO}×. Encurte o texto, apare a prévia (trimIn/trimOut) ou selecione um trecho maior.`, 422);
    }
    if (Math.abs(ratio - want) > 1e-3) {
      warnings.push(isVideo
        ? `A fala gerada é mais curta que o trecho; ajustada até ${FIT_MIN_RATIO}× e o restante fica em silêncio.`
        : `Ajuste de duração limitado a ${FIT_MIN_RATIO}–${FIT_MAX_RATIO}× para soar natural; a timeline foi ajustada (ripple) pela diferença.`);
    }
    if (Math.abs(ratio - 1) > 0.002) {
      fitTempPath = path.join(previewDir(pid), `${meta.previewId}.fit.wav`);
      await renderWavSegment(meta.audioPath, fitTempPath, { speed: ratio });
      sourceForImport = fitTempPath;
    }
    finalClipDur = r3(meta.duration / ratio);
  }

  if (opts.dryRun === true) {
    if (fitTempPath) await fsp.rm(fitTempPath, { force: true }).catch(() => {});
    return {
      ok: true,
      applied: false,
      dryRun: true,
      previewId: meta.previewId,
      isVideo,
      lipSync: false,
      notice: meta.notice,
      target,
      duration: r3(finalClipDur),
      crossfadeMs,
      fitDuration,
      warnings: warnings.length ? warnings : undefined,
      revision: tl.revision
    };
  }

  const importedName = `overdub-${meta.previewId}.wav`;
  try {
    await mediaService.importLocalMedia(pid, sourceForImport, { targetName: importedName, proxy: false });
  } finally {
    if (fitTempPath) await fsp.rm(fitTempPath, { force: true }).catch(() => {});
  }

  const destFile = mediaService.resolveMediaFile(pid, importedName);
  const importedMeas = levels.measureFile(destFile);
  levels.flush();
  const importedDur = r3((importedMeas?.durationMs || 0) / 1000) || finalClipDur;
  finalClipDur = importedDur;

  const idx = mediaService.loadIndex(pid);
  if (idx[importedName]) {
    idx[importedName].origin = 'local-overdub';
    idx[importedName].overdub = {
      previewId: meta.previewId,
      replacementText: meta.replacementText,
      originalText: target.originalText,
      voiceId: meta.voiceId,
      modelId: meta.modelId,
      cloneMode: meta.cloneMode,
      seed: meta.seed,
      isVideo,
      lipSync: false,
      notice: meta.notice
    };
    mediaService.saveIndex(pid, idx);
  }

  // Escolhe a faixa de destino do áudio overdub
  let destTrackId = ownerClip.trackId;
  if (isVideo) {
    const slotEnd = t0 + finalClipDur;
    const midLinkedAudioId = ownerClip.linkedAudioId
      ? (atHead ? ownerClip.linkedAudioId : null)
      : null;
    const trackFree = track => !track.locked && !tl.clips.some(c =>
      c.trackId === track.id &&
      c.id !== midLinkedAudioId &&
      c.start < slotEnd - 0.005 &&
      c.start + c.duration > t0 + 0.005
    );
    const a1 = tracks.get('a1');
    const freeAudio = (a1 && trackFree(a1))
      ? a1
      : tl.tracks.find(t =>
        t.type === 'audio' && t.id !== 'a2' && t.id !== 'a3' &&
        !['music', 'sfx', 'ambience'].includes(t.role) && trackFree(t)
      );
    destTrackId = freeAudio ? freeAudio.id : `aov_${crypto.randomBytes(2).toString('hex')}`;
  }

  const destTrackVol = Number(tracks.get(destTrackId)?.volume ?? 1) || 1;
  let clipVolume = Number(target.clipVolume ?? 1);
  if (matchLoudness && Number.isFinite(target.loudness?.effectiveLufs) && Number.isFinite(importedMeas?.integratedLufs)) {
    clipVolume = r3(clamp(Math.pow(10, (target.loudness.effectiveLufs - importedMeas.integratedLufs) / 20) / destTrackVol, 0.1, 3.0));
  }

  const voiceChain = matchVoiceChain && target.voiceChain && target.voiceChain.enabled !== false
    ? target.voiceChain
    : undefined;

  const safeFade = r3(Math.min(crossfadeSec, finalClipDur * 0.45));
  const declickFade = r3(Math.min(0.025, safeFade));
  const tag = crypto.randomBytes(3).toString('hex');
  const ovClipId = `ov_${tag}`;
  const ovGroupId = `grp_ov_${tag}`;

  const overdubMeta = {
    previewId: meta.previewId,
    replacementText: meta.replacementText,
    originalText: target.originalText,
    voiceId: meta.voiceId,
    voiceName: meta.voiceName,
    modelId: meta.modelId,
    cloneMode: meta.cloneMode,
    seed: meta.seed,
    crossfadeMs,
    speed: meta.tuning?.speed ?? 1,
    fitDuration,
    isVideo,
    lipSync: false,
    ...(isVideo ? { notice: NO_LIPSYNC_NOTICE } : {})
  };

  const ops = [];
  let captionsUpdated = 0;
  let capOps = [];
  if (opts.updateCaptions !== false) {
    capOps = existingCaptionUpdateOps(tl, target, meta.replacementText);
    captionsUpdated = capOps.length;
  }
  let midV1Id = null;
  let restoreCaptions = null;

  if (!isVideo) {
    // No áudio puro o miolo é removido: legendas ancoradas nele seriam descartadas pela sincronia de vínculos.
    // Elas saem antes do corte e voltam no fim da transação, com o texto novo e os tempos mapeados no overdub.
    const bound = JSON.parse(JSON.stringify(tl));
    require('../timeline/timeline-links').bindCaptions(bound);
    const patchById = new Map(capOps.map(o => [o.clipId, o.props || {}]));
    const delta = finalClipDur - spanDur;
    const scale = finalClipDur / Math.max(1e-3, spanDur);
    const mapT = t => (t <= t0 ? t : t >= t1 ? t + delta : t0 + (t - t0) * scale);
    const affected = bound.clips.filter(c => c.type === 'caption' && c.sourceAnchor?.clipId === ownerClip.id &&
      c.start < t1 - 0.01 && c.start + c.duration > t0 + 0.01);
    if (affected.length) {
      restoreCaptions = affected.map(c => {
        const orig = tl.clips.find(x => x.id === c.id) || c;
        const cap = JSON.parse(JSON.stringify({ ...orig, ...(patchById.get(c.id) || {}) }));
        delete cap.sourceAnchor;
        const a = r3(mapT(orig.start));
        const b = r3(mapT(orig.start + orig.duration));
        if (Array.isArray(cap.words)) {
          cap.words = cap.words.map(w => {
            const ws = mapT(orig.start + (Number(w.t) || 0));
            const we = mapT(orig.start + (Number(w.t) || 0) + (Number(w.d) || 0));
            return { ...w, t: r3(Math.max(0, ws - a)), d: r3(Math.max(0.02, we - ws)) };
          });
        }
        cap.start = a;
        cap.duration = r3(Math.max(0.1, b - a));
        return cap;
      });
      ops.push({ type: 'deleteClips', clipIds: affected.map(c => c.id) });
      const restoredIds = new Set(affected.map(c => c.id));
      capOps = capOps.filter(o => !restoredIds.has(o.clipId));
    }
  }
  ops.push(...capOps);

  if (!isVideo) {
    // Clipe apenas de áudio (a1): divide em t1 e t0, substitui segmento do meio
    let midId = ownerClip.id;
    let rightId = null;
    if (!atTail) {
      rightId = `ov_${tag}_r`;
      ops.push({ type: 'splitClip', clipId: ownerClip.id, at: t1, newClipId: rightId });
    }
    if (!atHead) {
      midId = `ov_${tag}_m`;
      ops.push({ type: 'splitClip', clipId: ownerClip.id, at: t0, newClipId: midId });
    }
    if (declickFade > 0.002) {
      if (!atHead) ops.push({ type: 'setAudio', clipId: ownerClip.id, fadeOut: declickFade });
      if (rightId) ops.push({ type: 'setAudio', clipId: rightId, fadeIn: declickFade });
    }
    // ripple dos dois lados: fecha o trecho original e abre a duração do overdub (efeito líquido = diferença)
    const rippleMode = true;
    ops.push({ type: 'deleteClips', clipIds: [midId], ripple: rippleMode });
    ops.push({
      type: 'addClip',
      clipId: ovClipId,
      clipType: 'audio',
      mediaName: importedName,
      trackId: destTrackId,
      start: t0,
      duration: finalClipDur,
      ripple: rippleMode,
      label: `Overdub: ${meta.replacementText}`.slice(0, 100),
      notes: meta.replacementText.slice(0, 280),
      audio: {
        volume: clipVolume,
        muted: false,
        fadeIn: safeFade,
        fadeOut: safeFade,
        ...(voiceChain ? { voice: voiceChain } : {})
      }
    });
    ops.push({
      type: 'setClipProps',
      clipId: ovClipId,
      props: {
        overdub: { ...overdubMeta, role: 'overdub-audio', audioClipId: ovClipId }
      }
    });
  } else {
    // Vídeo + áudio (v1): preserva continuidade visual; divide v1 em t1 e t0, silencia só o miolo
    midV1Id = ownerClip.id;
    let rightId = null;
    if (!atTail) {
      rightId = `ov_${tag}_vr`;
      ops.push({ type: 'splitClip', clipId: ownerClip.id, at: t1, newClipId: rightId });
    }
    if (!atHead) {
      midV1Id = `ov_${tag}_vm`;
      ops.push({ type: 'splitClip', clipId: ownerClip.id, at: t0, newClipId: midV1Id });
    }
    if (ownerClip.linkedAudioId) {
      const midLinkedId = atHead ? ownerClip.linkedAudioId : `${midV1Id}.aud`;
      ops.push({ type: 'setAudio', clipId: midLinkedId, muted: true });
    }
    ops.push({ type: 'setAudio', clipId: midV1Id, muted: true });
    ops.push({
      type: 'setClipProps',
      clipId: midV1Id,
      props: {
        groupId: ovGroupId,
        overdub: { ...overdubMeta, role: 'muted-video', videoClipId: midV1Id, audioClipId: ovClipId }
      }
    });
    if (declickFade > 0.002) {
      if (!atHead) ops.push({ type: 'setAudio', clipId: ownerClip.id, fadeOut: declickFade });
      if (rightId) ops.push({ type: 'setAudio', clipId: rightId, fadeIn: declickFade });
      // áudio destacado (J/L): o som real está no clipe ligado, então o declick vai nele também
      const linked = ownerClip.linkedAudioId ? tl.clips.find(c => c.id === ownerClip.linkedAudioId) : null;
      if (linked) {
        const inside = t => t > linked.start + 1e-3 && t < linked.start + linked.duration - 1e-3;
        if (!atHead && inside(t0)) ops.push({ type: 'setAudio', clipId: linked.id, fadeOut: declickFade });
        if (rightId && inside(t1)) ops.push({ type: 'setAudio', clipId: `${rightId}.aud`, fadeIn: declickFade });
      }
    }
    if (!tracks.has(destTrackId)) {
      ops.push({ type: 'addTrack', trackId: destTrackId, name: 'Overdub', trackType: 'audio', role: 'voice' });
    }
    ops.push({
      type: 'addClip',
      clipId: ovClipId,
      clipType: 'audio',
      mediaName: importedName,
      trackId: destTrackId,
      start: t0,
      duration: finalClipDur,
      label: `Overdub: ${meta.replacementText}`.slice(0, 100),
      notes: NO_LIPSYNC_NOTICE,
      audio: {
        volume: clipVolume,
        muted: false,
        fadeIn: safeFade,
        fadeOut: safeFade,
        ...(voiceChain ? { voice: voiceChain } : {})
      }
    });
    ops.push({
      type: 'setClipProps',
      clipId: ovClipId,
      props: {
        groupId: ovGroupId,
        overdub: { ...overdubMeta, role: 'overdub-audio', videoClipId: midV1Id, audioClipId: ovClipId }
      }
    });
  }

  if (restoreCaptions?.length) ops.push({ type: 'restoreClips', clips: restoreCaptions });
  if (!isVideo && Math.abs(finalClipDur - spanDur) > 0.01) {
    // legendas com palavras são ancoradas à fala e já acompanham o ripple; só as soltas precisam mover
    const delta = finalClipDur - spanDur;
    const restored = new Set((restoreCaptions || []).map(c => c.id));
    for (const cap of tl.clips) {
      if (cap.type === 'caption' && !cap.sourceAnchor && !cap.words?.length && !restored.has(cap.id) && cap.start >= t1 - 0.05) {
        ops.push({ type: 'moveClip', clipId: cap.id, start: Math.max(0, r3(cap.start + delta)) });
      }
    }
  }

  const applied = timelineEngine.applyOperations(pid, ops, {
    expectedRevision: expected || tl.revision,
    client: opts.client || 'mcp-client',
    transport: opts.transport || 'mcp',
    tool: 'speech_edit',
    summary: `Overdub local: "${meta.replacementText.slice(0, 48)}"`
  });

  return {
    ok: true,
    applied: true,
    dryRun: false,
    previewId: meta.previewId,
    mediaName: importedName,
    clipId: ovClipId,
    trackId: destTrackId,
    ...(isVideo ? { videoClipId: midV1Id } : {}),
    isVideo,
    lipSync: false,
    notice: meta.notice,
    crossfadeMs: Math.round(safeFade * 1000),
    duration: r3(finalClipDur),
    volume: clipVolume,
    inheritedVoiceChain: Boolean(voiceChain),
    captionsUpdated,
    warnings: warnings.length ? warnings : undefined,
    previousRevision: applied.previousRevision,
    revision: applied.revision,
    timelineDuration: r3(applied.timeline.duration)
  };
}

module.exports = {
  overdubService: {
    plan,
    preview,
    apply,
    NO_LIPSYNC_NOTICE,
    alignContextBounds
  }
};
