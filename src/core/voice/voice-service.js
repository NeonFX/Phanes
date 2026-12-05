'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, uid, atomicWriteJsonSync } = require('../storage');
const { mediaService, computeFileSha256 } = require('../media/media-service');
const { timelineEngine } = require('../timeline/timeline-engine');
const { ttsProvider } = require('./tts-provider');
const models = require('./tts-model-manager');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const hash = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
// tomadas por trecho quando a conferência do texto falado está disponível (a 1ª usa a seed pedida; as outras, seed derivada)
const MAX_TAKES = 3;
const validId = id => /^[a-zA-Z0-9_-]{1,100}$/.test(String(id || '')) ? id : fail('TTS_INVALID_ID', 'ID inválido');
function projectDir(pid) {
  if (!storage.getProject(validId(pid))) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado');
  const dir = path.join(storage.projectPaths(pid).analysis, 'narrations'); fs.mkdirSync(dir, { recursive: true }); return dir;
}
const narrationFile = (pid, id) => path.join(projectDir(pid), `${validId(id)}.json`);
const voicesDir = () => path.join(models.rootDir(), 'voices');
const voiceFile = id => path.join(voicesDir(), `${validId(id)}.json`);
const fingerprintFor = (configuration, text, nonce = null) => { const p = models.providerOf(configuration.modelId); return hash({ provider: p.fingerprint, runtime: models.read(path.join(models.rootDir(p.id), 'runtime-receipt.json'))?.torch, config: configuration, text, nonce }); };
function assetIdentity(n, seg) {
  const c = n.config, e = (seg || n.segments[0])?.result?.execution;
  const verified = (seg ? [seg] : n.segments).every(s => require('./voice-identity').matches(s.result?.execution, c));
  return { provider: models.model(c.modelId).provider, synthetic: true, modelId: c.modelId, revision: c.revision, mode: c.mode, narrationId: n.id, jobId: n.id, generationId: n.generationId || null, version: n.version, ...(seg ? { segmentId: seg.id } : { assembled: true }), inferenceVerified: verified,
    ...(c.mode === 'custom' ? { speaker: c.speaker } : { voiceId: c.voiceId || null, voiceName: verified ? e?.voiceName || null : null }), ...(c.mode === 'clone' ? { referenceHash: c.referenceHash, referenceTextHash: c.referenceTextHash || null, cloneMode: verified ? e.cloneMode : null } : {}) };
}
// minChars > 0 (Chatterbox): frases curtas não viram trecho próprio — medido no motor real, um trecho de poucas palavras
// ("Não é.") faz o modelo inventar sons depois da fala. Frases vizinhas do mesmo parágrafo são reunidas até passar de minChars,
// sem exceder limit; a sobra curta do fim do parágrafo se junta ao trecho anterior quando cabe.
function segmentText(text, limit = 420, minChars = 0) {
  const value = String(text || '').trim();
  if (!value || value.length > 100000) fail('TTS_TEXT_LIMIT', 'Use entre 1 e 100.000 caracteres');
  const chunks = [];
  for (const paragraph of value.split(/\n\s*\n/)) {
    const from = chunks.length;
    for (const { segment } of new Intl.Segmenter('pt-BR', { granularity: 'sentence' }).segment(paragraph)) {
      let words = [], chars = 0;
      for (const word of segment.trim().split(/\s+/)) {
        if (words.length && chars + word.length > limit) { chunks.push(words.join(' ')); words = []; chars = 0; }
        words.push(word); chars += word.length + 1;
      }
      if (words.length) chunks.push(words.join(' '));
    }
    if (minChars > 0) {
      const packed = [];
      for (const piece of chunks.splice(from)) {
        const last = packed[packed.length - 1];
        if (last !== undefined && last.length < minChars && last.length + 1 + piece.length <= limit) packed[packed.length - 1] = `${last} ${piece}`;
        else packed.push(piece);
      }
      const tail = packed[packed.length - 1], before = packed[packed.length - 2];
      if (before !== undefined && tail.length < minChars && before.length + 1 + tail.length <= limit) packed.splice(-2, 2, `${before} ${tail}`);
      chunks.push(...packed);
    }
  }
  if (chunks.length > 800) fail('TTS_SEGMENT_LIMIT', 'Máximo de 800 segmentos por job');
  return chunks;
}
function config(input, { profile = null } = {}) {
  const m = models.model(input.modelId || '0.6B-CustomVoice'), prov = models.providerOf(m.id), chatterbox = prov.id === 'chatterbox';
  if (input.mode && input.mode !== m.mode) fail('TTS_MODE_CONFLICT', 'O tipo da configuração não corresponde ao checkpoint');
  if (m.mode !== 'clone' && (input.referenceHash || input.referenceTextHash || input.referenceText)) fail('TTS_MODE_CONFLICT', 'Referência de clonagem só é válida em Base');
  const result = { contractVersion: 2, modelId: m.id, revision: m.revision, mode: m.mode, language: input.language || 'Portuguese', instructions: String(input.instructions || '').trim().slice(0, 2000), seed: input.seed ?? null, device: input.device || 'cuda', sampling: {} };
  if (m.mode === 'custom') result.speaker = input.speaker || prov.defaultSpeaker;
  else if (input.speaker) fail('TTS_MODE_CONFLICT', 'Speaker oficial só é válido em CustomVoice. Base usa referência e VoiceDesign usa descrição.');
  if (m.mode !== 'clone' && input.cloneMode) fail('TTS_MODE_CONFLICT', chatterbox ? 'Modo de clonagem só é válido no checkpoint de voz de referência (chatterbox-pt-br-clone)' : 'ICL/x-vector só é válido em checkpoints Base');
  result.locale = require('./voice-catalog').locale({ ...result, locale: input.locale });
  if (!prov.languages.includes(result.language)) fail('TTS_LANGUAGE', chatterbox ? 'Chatterbox pt-BR gera apenas português do Brasil (language=Portuguese)' : 'Idioma não suportado');
  if (!['cpu', 'cuda'].includes(result.device)) fail('TTS_DEVICE', 'Selecione cuda ou cpu');
  if (result.seed !== null && (!Number.isSafeInteger(result.seed) || result.seed < 0 || result.seed > 2147483647)) fail('TTS_SEED', 'Seed deve ser um inteiro entre 0 e 2147483647');
  if (m.mode === 'custom' && !prov.speakers.includes(result.speaker)) fail('TTS_SPEAKER', chatterbox ? 'A voz embutida do Chatterbox pt-BR é "Padrao"' : 'Speaker oficial desconhecido');
  if (result.instructions && !m.instructions) fail('TTS_UNSUPPORTED_CONTROL', 'Este checkpoint não aceita instruções de estilo');
  if (m.mode === 'design' && !result.instructions) fail('TTS_DESCRIPTION_REQUIRED', 'Descreva a voz para o VoiceDesign');
  // Chatterbox: exaggeration = expressividade (0,5 neutro), cfg_weight = aderência à referência/ritmo (0 reduz sotaque herdado)
  const ranges = chatterbox ? { temperature: [.05, 2], top_p: [.05, 1], min_p: [0, 1], repetition_penalty: [1, 2], exaggeration: [.25, 2], cfg_weight: [0, 1] } : { temperature: [.1, 2], top_p: [.05, 1], top_k: [1, 200], repetition_penalty: [1, 2], max_new_tokens: [128, 4096] };
  for (const [k, v] of Object.entries(input.sampling || {})) {
    if (!ranges[k] || !Number.isFinite(v) || v < ranges[k][0] || v > ranges[k][1] || (['top_k', 'max_new_tokens'].includes(k) && !Number.isInteger(v))) fail('TTS_SAMPLING', `Parâmetro de amostragem inválido para ${prov.label}: ${k} (aceitos: ${Object.entries(ranges).map(([n, r]) => `${n} ${r[0]}–${r[1]}`).join(', ')})`);
    result.sampling[k] = v;
  }
  result.sampling = Object.fromEntries(Object.entries(result.sampling).sort(([a], [b]) => a.localeCompare(b)));
  if (input.voiceId && m.mode !== 'clone') {
    const p = models.read(voiceFile(input.voiceId));
    if (!p || p.mode !== m.mode) fail('TTS_VOICE_UNKNOWN', 'Perfil de voz não encontrado ou incompatível com o modo');
    result.voiceId = p.id; result.voiceName = p.name;
  }
  if (m.mode === 'clone') {
    if (!input.voiceId) fail('TTS_CONSENT_REQUIRED', 'Selecione um perfil de referência autorizado');
    const p = profile || models.read(voiceFile(input.voiceId));
    if (!p?.consent?.authorized || p.mode !== 'clone' || !fs.existsSync(path.join(voicesDir(), `${p.id}.wav`))) fail('TTS_CONSENT_REQUIRED', 'Selecione um perfil local de clonagem com autorização explícita');
    if (input.referenceHash && input.referenceHash !== p.referenceHash) fail('TTS_REFERENCE_CHANGED', 'O perfil de referência mudou. Crie uma nova narração para preservar os segmentos existentes.');
    if (!/^[a-f0-9]{64}$/.test(p.referenceHash || '')) fail('TTS_REFERENCE_INVALID', 'Perfil sem hash de referência válido');
    result.voiceId = p.id; result.voiceName = p.name; result.referenceHash = p.referenceHash;
    // Chatterbox condiciona só pelo áudio da referência (sem transcrição): modo único 'prompt', qualquer que seja o perfil
    result.cloneMode = chatterbox ? 'prompt' : [input.cloneMode, p.cloneMode].find(x => x && x !== 'prompt') || (String(p.referenceText || '').trim() ? 'icl' : 'x-vector');
    if (!['icl', 'x-vector', 'prompt'].includes(result.cloneMode)) fail('TTS_CLONE_MODE', 'Selecione ICL ou x-vector');
    if (result.cloneMode === 'icl' && !String(p.referenceText || '').trim()) fail('TTS_REFERENCE_TEXT', 'ICL exige transcrição exata da referência. Selecione x-vector se ela não estiver disponível.');
    result.referenceTextHash = result.cloneMode === 'icl' ? hash(String(p.referenceText).trim()) : null;
    if (input.referenceText && result.cloneMode === 'icl' && hash(String(input.referenceText).trim()) !== result.referenceTextHash) fail('TTS_REFERENCE_TEXT_CHANGED', 'A transcrição enviada não corresponde à referência do perfil');
    if (input.referenceTextHash && result.cloneMode === 'icl' && input.referenceTextHash !== result.referenceTextHash) fail('TTS_REFERENCE_TEXT_CHANGED', 'A transcrição mudou; crie uma nova geração para não misturar condições de clonagem');
  }
  return result;
}
class VoiceService {
  constructor() { this.active = null; }
  voices(filter = {}) { fs.mkdirSync(voicesDir(), { recursive: true }); const presets = fs.readdirSync(voicesDir()).filter(n => n.endsWith('.json')).map(n => models.read(path.join(voicesDir(), n))).filter(Boolean).map(p => { if (p.mode !== 'custom') delete p.speaker; return p; }); return { presets, ...require('./voice-catalog').catalog(presets, filter), distinction: 'Idioma nativo, compatibilidade e avaliação pessoal são informações diferentes. VoiceDesign descreve uma voz; não garante sotaque nem identidade idêntica.' }; }
  async evaluate(input) {
    const c = require('./voice-catalog');
    if (input.action === 'favorite') return c.update(input.narrationId ? this.get(input.projectId, input.narrationId).config : config(input), { favorite: input.favorite });
    const n = this.get(input.projectId, input.narrationId), result = n.segments.find(s => s.result)?.result;
    if (n.status !== 'completed' || !result) fail('VOICE_SAMPLE_REQUIRED', 'Gere e ouça uma amostra concluída antes de avaliar');
    if (await computeFileSha256(mediaService.resolveMediaFile(input.projectId, result.mediaName)) !== result.sha256) fail('VOICE_SAMPLE_CHANGED', 'A amostra mudou; gere e ouça uma nova prévia');
    return c.update(n.config, input, { projectId: input.projectId, narrationId: n.id, sha256: result.sha256, text: n.segments.map(s => s.text).join(' ') });
  }
  async comparison(pid, ids) {
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 6) fail('VOICE_COMPARE_SELECTION', 'Selecione de duas a seis amostras');
    const { audioService } = require('../audio/audio-service');
    const samples = [];
    for (const id of ids) {
      const n = this.get(pid, id); if (n.status !== 'completed' || !n.mediaName) fail('VOICE_SAMPLE_REQUIRED', 'Amostra não concluída');
      const analysisFile = path.join(storage.projectPaths(pid).analysis, `${n.mediaName}.audio-analysis.json`);
      const sha256 = await computeFileSha256(mediaService.resolveMediaFile(pid, n.mediaName));
      let measured = models.read(analysisFile);
      if (measured?.sourceSha256 !== sha256) { measured = await audioService.analyzeAudio(pid, n.mediaName); measured.sourceSha256 = sha256; atomicWriteJsonSync(analysisFile, measured); }
      if (!Number.isFinite(measured.integratedLufs) || measured.integratedLufs < -65) fail('VOICE_LOUDNESS_UNAVAILABLE', 'Não foi possível medir loudness utilizável para a comparação');
      samples.push({ narrationId: id, mediaName: n.mediaName, identity: n.identity, config: n.config, sha256, text: n.segments.map(s => s.text).join(' '), integratedLufs: measured.integratedLufs });
    }
    const targetLufs = Math.min(...samples.map(s => s.integratedLufs));
    return { samples: samples.map(s => ({ ...s, playbackGain: 10 ** ((targetLufs - s.integratedLufs) / 20) })), targetLufs, playbackOnly: true, sameText: new Set(samples.map(s => s.text)).size === 1, notice: 'Atenuação aplicada somente na reprodução. WAVs originais preservados; ouça usando o mesmo dispositivo e volume do sistema.' };
  }
  async saveVoice(input) {
    const id = input.voiceId ? validId(input.voiceId) : uid('voice');
    const previous = models.read(voiceFile(id));
    if (input.favorite !== undefined && previous && !input.modelId) { previous.favorite = input.favorite === true; atomicWriteJsonSync(voiceFile(id), previous); require('./voice-catalog').update({ ...config({ ...previous, ...(previous.mode !== 'custom' ? { speaker: undefined } : {}), voiceId: id }), revision: previous.revision || models.model(previous.modelId).revision }, { favorite: previous.favorite }); return { voice: previous }; }
    const m = models.model(input.modelId || '0.6B-CustomVoice');
    if (m.mode !== 'custom' && input.speaker) fail('TTS_MODE_CONFLICT', 'Speaker oficial só é válido em CustomVoice');
    if (previous?.mode === 'clone') fail('TTS_REFERENCE_IMMUTABLE', 'A referência deste perfil é preservada. Crie outro perfil para usar outra gravação ou transcrição.');
    const chatterbox = m.provider === 'chatterbox';
    const p = { id, name: String(input.name || 'Minha voz').slice(0, 100), modelId: m.id, revision: m.revision, mode: m.mode, language: input.language || 'Portuguese', locale: input.locale, ...(m.mode === 'custom' ? { speaker: input.speaker || models.providerOf(m.id).defaultSpeaker } : {}), instructions: input.instructions || '', seed: input.seed ?? null, sampling: input.sampling || {}, favorite: input.favorite === true, createdAt: previous?.createdAt || new Date().toISOString() };
    if (m.mode === 'clone') {
      if (input.authorized !== true) fail('TTS_CONSENT_REQUIRED', 'Confirme que a voz é sua ou que possui autorização da pessoa');
      const source = mediaService.resolveMediaFile(input.projectId, input.mediaName);
      const info = await mediaService.probeFile(source);
      if (!info.audio || info.duration < 2 || info.duration > 60) fail('TTS_REFERENCE_DURATION', 'Referência deve ter áudio entre 2 e 60 segundos');
      p.cloneMode = chatterbox ? 'prompt' : input.cloneMode || (String(input.referenceText || '').trim() ? 'icl' : 'x-vector');
      if (p.cloneMode === 'icl' && !String(input.referenceText || '').trim()) fail('TTS_REFERENCE_TEXT', 'ICL exige a transcrição exata; x-vector pode funcionar sem transcrição');
      fs.mkdirSync(voicesDir(), { recursive: true });
      const target = path.join(voicesDir(), `${id}.wav`);
      if (fs.existsSync(target)) fail('TTS_REFERENCE_IMMUTABLE', 'Uma referência existente nunca é sobrescrita; crie outro perfil');
      await require('../../integrations/tool-locator').runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', target], { timeout: 60000 });
      p.referenceHash = await computeFileSha256(target); p.referenceText = chatterbox ? '' : String(input.referenceText || '').trim().slice(0, 4000); p.referenceInfo = info;
      p.consent = { authorized: true, assertedAt: new Date().toISOString(), statement: 'Voz própria ou uso autorizado pelo titular' };
      const idx = mediaService.loadIndex(input.projectId); if (idx[input.mediaName]) { idx[input.mediaName].privateVoiceReference = true; mediaService.saveIndex(input.projectId, idx); }
      p.voiceId = id;
      p.referenceValidation = require('./voice-reference').inspect(target, p.referenceHash, p.referenceText, p.cloneMode);
      p.source = { projectId: input.projectId, mediaName: input.mediaName, sha256: await computeFileSha256(source) };
    }
    config({ ...p, voiceId: m.mode === 'clone' ? id : undefined }, { profile: p });
    atomicWriteJsonSync(voiceFile(id), p); return { voice: p };
  }
  async deleteVoice(id) { validId(id); if (this.active?.narration.config.voiceId === id) fail('TTS_BUSY', 'Cancele a geração antes de excluir este perfil'); await fsp.rm(voiceFile(id), { force: true }); await fsp.rm(path.join(voicesDir(), `${id}.wav`), { force: true }); return { ok: true }; }
  list(pid) { return { narrations: fs.readdirSync(projectDir(pid)).filter(n => n.endsWith('.json')).map(n => this.get(pid, path.basename(n, '.json'))).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }; }
  get(pid, id) {
    const n = models.read(narrationFile(pid, id)); if (!n) fail('TTS_NARRATION_MISSING', 'Narração não encontrada');
    if (n.id !== id || !Array.isArray(n.segments) || !n.segments.length || n.segments.length > 800 || (n.mediaName && n.mediaName !== `tts-${id}-narration.wav`)) fail('TTS_RECORD_INVALID', 'Metadados de narração inválidos');
    for (const s of n.segments) {
      validId(s.id);
      if (typeof s.text !== 'string' || !s.text.trim() || s.text.length > 100000 || (s.result?.mediaName && s.result.mediaName !== `tts-${id}-${s.id}.wav`)) fail('TTS_RECORD_INVALID', 'Metadados de segmento inválidos');
    }
    if (n.projectId !== pid) { n.projectId = pid; n.ownerPid = null; if (['running', 'queued'].includes(n.status)) n.status = 'interrupted'; }
    if (['running', 'queued'].includes(n.status) && n.ownerPid !== process.pid) { try { process.kill(n.ownerPid, 0); } catch { n.status = 'interrupted'; n.step = 'Interrompido; retome os segmentos pendentes'; this.persist(n); } }
    n.personal = require('./voice-catalog').personal(n.config);
    n.identity = require('./voice-identity').identity(n);
    n.fidelity = require('./voice-fidelity').summary(n.segments); // o áudio diz o texto pedido? (resumo dos trechos conferidos)
    if (n.config.mode === 'clone') { n.config.referenceTextHash ||= n.config.referenceText ? hash(n.config.referenceText) : null; delete n.config.referenceText; }
    return n;
  }
  persist(n) {
    delete n.identity; delete n.personal; delete n.fidelity; // derived views are computed for the current job/version
    n.updatedAt = new Date().toISOString(); atomicWriteJsonSync(narrationFile(n.projectId, n.id), n);
    const state = storage.getState(); const j = { id: n.id, projectId: n.projectId, kind: 'tts', status: n.status, progress: n.progress, step: n.step, pid: n.ownerPid, updatedAt: n.updatedAt, createdAt: n.createdAt, error: n.error };
    const i = state.jobs.findIndex(x => x.id === j.id); if (i >= 0) Object.assign(state.jobs[i], j); else state.jobs.unshift(j); storage.saveStateSync();
  }
  start(pid, input = {}) {
    const preset = input.voiceId && models.read(voiceFile(input.voiceId));
    if (!preset && !input.speaker && !input.preview && models.model(input.modelId || '0.6B-CustomVoice').mode === 'custom') {
      const choices = this.voices({ modelId: input.modelId || '0.6B-CustomVoice', language: input.language || 'Portuguese', locale: input.locale }).entries.filter(e => e.kind === 'official');
      const positive = choices.find(e => e.personal.review?.approved || (e.personal.review?.scores.naturalness >= 4 && e.personal.review?.scores.narrationFitness >= 4));
      const defaultReview = choices.find(e => e.id === 'Ryan')?.personal.review;
      if (positive) input = { ...input, speaker: positive.id };
      else if (defaultReview && (defaultReview.scores.naturalness <= 2 || defaultReview.scores.narrationFitness <= 2)) fail('TTS_VOICE_CHOICE_REQUIRED', 'A voz padrão recebeu avaliação pessoal baixa. Consulte o catálogo e escolha explicitamente uma voz antes da narração.');
    }
    const merged = { ...preset, ...input };
    if (models.model(merged.modelId || '0.6B-CustomVoice').mode !== 'custom' && !Object.hasOwn(input, 'speaker')) delete merged.speaker;
    const c = config(merged);
    require('./voice-catalog').registerRoot();
    const text = input.preview ? (input.text || require('./voice-catalog').settings().previewText) : input.text;
    const limit = models.providerOf(c.modelId).segmentChars;
    if (input.preview && String(text).length > limit) fail('TTS_PREVIEW_LIMIT', `A prévia deste modelo aceita até ${limit} caracteres`);
    const texts = segmentText(text, limit, models.providerOf(c.modelId).segmentMinChars || 0);
    const n = { id: uid('tts'), projectId: pid, title: String(input.title || (input.preview ? 'Prévia' : 'Narração IA')).slice(0, 100), preview: input.preview === true, synthetic: true, config: c, createdAt: new Date().toISOString(), version: 1, segments: texts.map(text => ({ id: uid('seg'), text, status: 'pending' })), placements: [], status: 'queued', progress: 0 };
    projectDir(pid); this.launch(n); return { narration: n, job: { id: n.id, status: n.status } };
  }
  resume(pid, id, changes = []) {
    const n = this.get(pid, id);
    if (['running', 'queued'].includes(n.status)) fail('TTS_BUSY', 'Este job já está em execução');
    if (!Array.isArray(changes) || changes.length > n.segments.length) fail('TTS_SEGMENTS', 'Lista de segmentos inválida');
    for (const change of changes) {
      const seg = n.segments.find(s => s.id === change.segmentId); if (!seg) fail('TTS_SEGMENT_UNKNOWN', 'Segmento não encontrado');
      if (change.text !== undefined) { const prov = models.providerOf(n.config.modelId), limit = prov.segmentChars, t = segmentText(change.text, limit, prov.segmentMinChars || 0); if (t.length !== 1) fail('TTS_SEGMENT_TEXT', `Regeneração localizada aceita uma frase de até ${limit} caracteres`); seg.previousText = seg.text; seg.text = t[0]; }
      seg.previous = seg.result ? { ...seg.result } : null; seg.status = 'pending'; if (change.fresh) seg.nonce = crypto.randomUUID();
    }
    if (n.config.contractVersion !== 2 && n.config.mode !== 'custom') delete n.config.speaker;
    n.version++; this.launch(n); return { narration: n, job: { id: n.id, status: n.status } };
  }
  launch(n) {
    validId(n.id); n.config = config(n.config); // imported project metadata never becomes a worker command
    if (this.active || ttsProvider.busy) fail('TTS_BUSY', 'Uma narração por vez; consulte ou cancele o job atual');
    if (!models.installed(n.config.modelId)) fail('TTS_MODEL_MISSING', 'Instale o checkpoint selecionado antes de gerar');
    const prov = models.providerOf(n.config.modelId);
    if (!models.runtimeInstalled(prov.id)) fail('TTS_RUNTIME_MISSING', `Instale ou repare o runtime opcional ${prov.label} antes de gerar (voice_models action=setup-runtime${prov.id === 'chatterbox' ? ' provider=chatterbox' : ''})`);
    const release = require('../gpu-lease').acquire('tts');
    n.generationId = `${n.id}-v${n.version}-${crypto.randomBytes(4).toString('hex')}`;
    fs.rmSync(path.join(projectDir(n.projectId), `${n.id}.cancel`), { force: true });
    const controller = new AbortController(); this.active = { narration: n, controller }; ttsProvider.busy = true;
    n.status = 'running'; n.ownerPid = process.pid; n.error = null; n.step = `Preparando ${prov.label}`; this.persist(n);
    this.active.promise = this.run(n, controller.signal).catch(e => { n.status = controller.signal.aborted ? 'cancelled' : 'failed'; n.error = { code: e.code || 'TTS_FAILED', message: e.message, memory: e.memory || null }; n.step = n.status === 'cancelled' ? 'Cancelado; segmentos prontos preservados' : e.message; this.persist(n); }).finally(async () => { try { await ttsProvider.unload(); } finally { release(); ttsProvider.busy = false; this.active = null; } });
  }
  invalidateDependents(pid, mediaName, from, to) {
    const { creativeEngine: engine } = require('../creative/creative-engine');
    const affected = [];
    for (const entry of engine.list(pid)) {
      const spec = engine.get(pid, entry.id);
      if (!Object.hasOwn(spec.context?.mediaFingerprints || {}, mediaName) && !(spec.assets || []).some(a => a.mediaName === mediaName)) continue;
      const invalidatedBy = { reason: 'narration-content-changed', mediaName, from, to, at: new Date().toISOString() };
      spec.review = { ...(spec.review || {}), approved: false, invalidatedBy };
      spec.renderEvidenceId = null;
      atomicWriteJsonSync(path.join(storage.projectPaths(pid).compositions, spec.id, 'spec.json'), spec);
      engine.syncIndex(pid, spec);
      affected.push(spec.id);
    }
    return affected;
  }
  async run(n, signal) {
    const start = Date.now();
    const beat = setInterval(() => {
      if (fs.existsSync(path.join(projectDir(n.projectId), `${n.id}.cancel`))) { this.active?.controller.abort(); ttsProvider.stop(); }
      this.persist(n);
    }, 1000); beat.unref();
    try {
      for (let i = 0; i < n.segments.length; i++) {
        signal.throwIfAborted(); const seg = n.segments[i];
        let referenceProfile;
        if (n.config.mode === 'clone') {
          referenceProfile = models.read(voiceFile(n.config.voiceId));
          n.referenceValidation = require('./voice-reference').inspect(path.join(voicesDir(), `${n.config.voiceId}.wav`), n.config.referenceHash, referenceProfile?.referenceText, n.config.cloneMode);
          if (n.referenceValidation.transcriptHash !== n.config.referenceTextHash) fail('TTS_REFERENCE_TEXT_CHANGED', 'A transcrição da referência mudou desde o início do job');
        }
        const fingerprint = fingerprintFor(n.config, seg.text, seg.nonce || null);
        const cache = path.join(models.rootDir(), 'cache', fingerprint), file = `${cache}.wav`;
        fs.mkdirSync(path.dirname(cache), { recursive: true });
        let result = models.read(`${cache}.json`), cached = false;
        // Conferência do texto falado (voice-fidelity): transcreve o trecho, compara com o pedido, refaz com outra
        // amostragem quando difere e corta a fala que sobra no fim. Sem transcritor local instalado a geração segue
        // como antes e o trecho fica marcado como não conferido.
        const fidelity = this.fidelity || require('./voice-fidelity'), verifying = fidelity.status(n.config.language);
        if (result && result.execution?.textHash === hash(seg.text) && require('./voice-identity').matches(result.execution, n.config) && fs.existsSync(file) && await computeFileSha256(file) === result.sha256 && (!verifying.available || result.fidelity?.checked === true)) cached = true;
        else {
          if (n.config.mode === 'clone') {
            const ref = path.join(voicesDir(), `${validId(n.config.voiceId)}.wav`);
            if (!fs.existsSync(ref) || await computeFileSha256(ref) !== n.config.referenceHash) fail('TTS_REFERENCE_CHANGED', 'Referência removida ou alterada; crie um perfil autorizado novamente');
          }
          seg.status = 'running'; n.step = `Gerando segmento ${i + 1}/${n.segments.length}`; this.persist(n);
          atomicWriteJsonSync(`${cache}.pending.json`, { managedAudioVersion: 1, fingerprint, modelId: n.config.modelId, voiceId: n.config.voiceId || null, narrationId: n.id, createdAt: new Date().toISOString() });
          const tmp = `${cache}.tmp.wav`, alt = `${cache}.alt.wav`, maxAttempts = verifying.available ? MAX_TAKES : 1, where = `${i + 1}/${n.segments.length}`;
          let best = null, made = 0; const seen = new Set();
          try {
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
              const out = best ? alt : tmp, label = attempt ? `Refazendo segmento ${where} (tomada ${attempt + 1} de ${maxAttempts})` : `Gerando segmento ${where}`;
              n.step = label; this.persist(n);
              // `attempt` muda só a amostragem (seed + attempt·7919 no worker); o recibo continua com a seed pedida
              const take = await ttsProvider.generate(n.config.modelId, { ...n.config, jobId: n.id, generationId: n.generationId, segmentId: seg.id, text: seg.text, attempt, outputPath: out, ...(n.config.mode === 'clone' ? { referencePath: path.join(voicesDir(), `${n.config.voiceId}.wav`), ...(n.config.cloneMode === 'icl' ? { referenceText: referenceProfile.referenceText.trim() } : {}) } : {}) }, event => { n.step = ({ loading: models.model(n.config.modelId).provider === 'chatterbox' ? 'Carregando Chatterbox pt-BR' : 'Carregando checkpoint (SDPA)', loaded: 'Checkpoint carregado', 'reference-loaded': 'Referência verificada; criando prompt de clonagem', 'clone-prompt': 'Prompt de clonagem validado', generating: label })[event.event] || (event.event === 'bootstrap' ? `Inicializando ${event.phase}` : n.step); n.hardware = event.memory || n.hardware; n.phase = event.event; this.persist(n); });
              if (!require('./voice-identity').matches(take.execution, n.config) || take.execution.textHash !== hash(seg.text) || take.execution.jobId !== n.id || take.execution.generationId !== n.generationId || take.execution.segmentId !== seg.id) fail('TTS_EXECUTION_MISMATCH', 'O recibo do worker não corresponde ao job e aos parâmetros solicitados');
              signal.throwIfAborted(); made++;
              let check = { checked: false, reason: verifying.reason };
              if (verifying.available) { n.step = `Conferindo o texto falado ${where}`; n.phase = 'verifying'; this.persist(n); check = await fidelity.verify(out, seg.text, { duration: take.duration, language: n.config.language, signal }); }
              signal.throwIfAborted();
              const score = fidelity.score(check);
              if (!best || score < best.score) { if (best) await fsp.rename(alt, tmp); best = { take, check, score, attempt }; }
              // Para na primeira tomada fiel. Se duas tomadas "erram" exatamente igual, o mais provável é o transcritor
              // não conhecer a palavra (nome próprio, sigla) — refazer de novo só gastaria tempo.
              const mark = JSON.stringify([check.substitutions, check.missing, check.extra]);
              if (!check.checked || best.score === 0 || seen.has(mark)) break;
              seen.add(mark);
            }
          } finally { fs.rmSync(alt, { force: true }); }
          result = best.take;
          let trimmedSeconds = 0;
          if (best.check.checked && best.check.cutAt != null) {
            const before = result.duration; await fidelity.trim(tmp, best.check.cutAt, { signal });
            result.untrimmedDuration = before; result.samples = Math.round(best.check.cutAt * result.sampleRate); result.duration = result.samples / result.sampleRate; trimmedSeconds = +(before - result.duration).toFixed(3);
          }
          result.fidelity = { ...best.check, verdict: fidelity.verdict(best.check), attempts: made, usedAttempt: best.attempt, trimmedSeconds };
          signal.throwIfAborted(); await fsp.rename(tmp, file);
          result.sha256 = await computeFileSha256(file); result.fingerprint = fingerprint; result.bytes = fs.statSync(file).size;
          result.managedAudioVersion = 1; result.modelId = n.config.modelId; result.voiceId = n.config.voiceId || null;
          atomicWriteJsonSync(`${cache}.json`, result);
          fs.rmSync(`${cache}.pending.json`, { force: true });
        }
        signal.throwIfAborted();
        const mediaName = `tts-${n.id}-${seg.id}.wav`, target = path.join(storage.projectPaths(n.projectId).raw, mediaName);
        const oldHash = fs.existsSync(target) ? await computeFileSha256(target) : null;
        if (oldHash !== result.sha256) {
          if (oldHash) {
            this.validateReplacement(n, seg, result);
            const originalName = `tts-original-${n.id}-${seg.id}-${oldHash.slice(0, 12)}.wav`;
            fs.copyFileSync(target, path.join(storage.projectPaths(n.projectId).raw, originalName));
            seg.versions = [...(seg.versions || []), { ...seg.result, mediaName: originalName, text: seg.previousText || seg.text }];
          }
          fs.copyFileSync(file, target);
          if (oldHash) {
            mediaService.noteContentChange(n.projectId, mediaName, `sha256:${oldHash}`, `sha256:${result.sha256}`);
            this.invalidateDependents(n.projectId, mediaName, oldHash, result.sha256);
          }
        }
        const previousDuration = seg.result?.duration;
        seg.result = { ...result, mediaName, cached, usage: { jobId: n.id, generationId: n.generationId, segmentId: seg.id } }; seg.status = 'completed';
        await mediaService.listMedia(n.projectId);
        const index = mediaService.loadIndex(n.projectId); index[mediaName].syntheticVoice = assetIdentity(n, seg); mediaService.saveIndex(n.projectId, index);
        if (oldHash && oldHash !== result.sha256) timelineEngine.applyOperations(n.projectId, [{ type: 'refreshNarration', narrationId: n.id, segmentId: seg.id, mediaName, oldDuration: previousDuration, newDuration: result.duration }], { tool: 'voice_narration', summary: 'Áudio regenerado; legendas dependentes removidas até novo alinhamento' });
        n.progress = Math.round((i + 1) / n.segments.length * 100); this.persist(n);
      }
      let at = 0; for (const seg of n.segments) { seg.start = at; at += seg.result.duration; }
      const previousMaster = n.mediaName && mediaService.lookupMediaSync(n.projectId, n.mediaName);
      n.duration = at;
      const raw = storage.projectPaths(n.projectId).raw;
      const concat = path.join(raw, `tts-${n.id}.concat.txt`), master = `tts-${n.id}-narration.wav`;
      fs.writeFileSync(concat, n.segments.map(s => `file '${s.result.mediaName}'`).join('\n'));
      try { await require('../../integrations/tool-locator').runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '1', '-i', concat, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_f32le', path.join(raw, `${master}.tmp.wav`)], { timeout: 300000, signal }); }
      finally { await fsp.rm(concat, { force: true }); }
      const masterHash = await computeFileSha256(path.join(raw, `${master}.tmp.wav`));
      if (previousMaster && previousMaster.sha256 !== masterHash) {
        this.validateReplacement(n, { result: { mediaName: master, duration: previousMaster.duration } }, { duration: at });
        const originalName = `tts-original-${n.id}-master-${previousMaster.sha256.slice(0, 12)}.wav`;
        fs.copyFileSync(path.join(raw, master), path.join(raw, originalName));
        n.versions = [...(n.versions || []), { mediaName: originalName, sha256: previousMaster.sha256, duration: previousMaster.duration }];
      }
      await fsp.rename(path.join(raw, `${master}.tmp.wav`), path.join(raw, master));
      n.mediaName = master; await mediaService.listMedia(n.projectId);
      if (previousMaster && previousMaster.sha256 !== masterHash) this.invalidateDependents(n.projectId, master, previousMaster.sha256, masterHash);
      if (previousMaster && previousMaster.sha256 !== masterHash) timelineEngine.applyOperations(n.projectId, [{ type: 'refreshNarration', narrationId: n.id, mediaName: master, oldDuration: previousMaster.duration, newDuration: at }], { tool: 'voice_narration', summary: 'Narração montada atualizada; sincronizações dependentes exigem revisão' });
      const idx = mediaService.loadIndex(n.projectId); idx[master].syntheticVoice = assetIdentity(n); mediaService.saveIndex(n.projectId, idx);
      n.totalSeconds = (Date.now() - start) / 1000; n.status = 'completed'; n.step = `${n.segments.length} segmentos prontos`; this.persist(n);
    } finally { clearInterval(beat); }
  }
  validateReplacement(n, seg, result) {
    const tl = timelineEngine.getTimeline(n.projectId);
    for (const c of tl.clips.filter(c => c.mediaName === seg.result?.mediaName || c.syntheticVoice?.narrationId === n.id)) {
      const track = tl.tracks.find(t => t.id === c.trackId);
      if (c.locked || track?.locked) fail('TTS_CLIP_LOCKED', 'Desbloqueie a faixa de narração antes de substituir o áudio');
      if (c.mediaName === seg.result?.mediaName && ((c.inPoint || 0) > .001 || c.speedRamp || Math.abs((c.speed || 1) - 1) > .001 || Math.abs(c.duration - seg.result.duration) > .05)) fail('TTS_MANUAL_CUT', 'Este segmento possui cortes ou velocidade editados. Preserve a edição e insira a nova versão explicitamente.');
      if (!(result.duration > 0)) fail('TTS_INVALID_AUDIO', 'Duração inválida');
    }
  }
  async wait() { await this.active?.promise; }
  cancel(pid, id) {
    const n = this.get(pid, id);
    if (this.active?.narration.id === id && this.active.narration.projectId === pid) { this.active.controller.abort(); ttsProvider.stop(); }
    else if (['running', 'queued'].includes(n.status)) fs.writeFileSync(path.join(projectDir(pid), `${validId(id)}.cancel`), 'cancel');
    return { cancelling: ['running', 'queued'].includes(n.status), narrationId: id };
  }
  insert(pid, id, options = {}) {
    const n = this.get(pid, id); if (n.status !== 'completed') fail('TTS_NOT_READY', 'Conclua a geração antes de inserir');
    const tl = timelineEngine.getTimeline(pid), start = Number(options.start ?? 0);
    if (!Number.isFinite(start) || start < 0) fail('TTS_START', 'Playhead inválido');
    const ops = []; let at = start;
    // nível: cada trecho gerado é medido (BS.1770) e entra no alvo de voz (padrão −16 LUFS, Shorts);
    // TTS costuma sair perto de −30 LUFS e ficaria abaixo de trilha e efeitos. options.level=false desliga.
    const target = Number.isFinite(+options.voiceLufs) ? +options.voiceLufs : -16;
    const levels = require('../audio/audio-levels'); const leveled = [];
    for (const seg of n.segments) {
      let volume;
      if (options.level !== false) {
        try { const a = levels.measureFile(mediaService.resolveMediaFile(pid, seg.result.mediaName)); if (Number.isFinite(a?.integratedLufs)) { volume = Math.round(Math.min(2.8, Math.max(0.1, Math.pow(10, (target - a.integratedLufs) / 20))) * 1000) / 1000; leveled.push({ mediaName: seg.result.mediaName, measuredLufs: Math.round(a.integratedLufs * 10) / 10, volume }); } } catch {}
      }
      ops.push({ type: 'addClip', clipType: 'audio', clipId: uid('voiceclip'), mediaName: seg.result.mediaName, trackId: options.trackId || 'a1', start: at, duration: seg.result.duration, label: seg.text.slice(0, 90), notes: require('./voice-identity').identity(n).label, syntheticVoice: assetIdentity(n, seg), ...(volume !== undefined ? { volume } : {}) }); at += seg.result.duration;
    }
    levels.flush();
    const r = timelineEngine.applyOperations(pid, ops, { expectedRevision: options.expectedRevision || tl.revision, tool: 'voice_narration', summary: 'Narração IA inserida na timeline canônica' });
    n.placements.push({ start, clipIds: ops.map(o => o.clipId) }); this.persist(n);
    return { revision: r.revision, clipIds: ops.map(o => o.clipId), duration: at - start, leveled: leveled.length ? { targetLufs: target, clips: leveled, note: 'Ganho de clipe limitado a +9 dB; depois de colocar trilha/efeitos rode audio_balance (completa o nível com a faixa e reposiciona o resto).' } : undefined };
  }
  async align(pid, id, options = {}) {
    const n = this.get(pid, id); if (n.status !== 'completed') fail('TTS_NOT_READY', 'Conclua a geração antes de alinhar');
    const { captionService } = require('../speech/caption-service');
    this.requireWhisper(options.whisperModel);
    const current = timelineEngine.getTimeline(pid);
    require('../timeline/timeline-links').bindCaptions(current);
    const narrationClipIds = new Set(current.clips.filter(c => c.syntheticVoice?.narrationId === id).map(c => c.id));
    const oldCaptions = current.clips.filter(c => c.type === 'caption' && narrationClipIds.has(c.sourceAnchor?.clipId));
    for (const seg of n.segments) await captionService.transcribeFile(pid, seg.result.mediaName, { language: options.language || 'pt', model: options.whisperModel });
    if (oldCaptions.length && (options.captions === true || require('../direction/editorial-preferences').editorialPreferences.get(pid).captions === 'full')) timelineEngine.applyOperations(pid, [{ type: 'deleteClips', clipIds: oldCaptions.map(c => c.id) }], { tool: 'voice_narration', summary: 'Atualizar somente as legendas desta narração' });
    // Populate the owning intelligence index used by Creative Engine word anchors.
    const { mediaIntelligenceService } = require('../vision/media-intelligence-service');
    const analysis = await mediaIntelligenceService.startAnalysis(pid, { mediaNames: n.segments.map(s => s.result.mediaName), transcribe: true, language: options.language || 'pt', whisperModel: options.whisperModel });
    const clipIds = timelineEngine.getTimeline(pid).clips.filter(c => c.syntheticVoice?.narrationId === id).map(c => c.id);
    // transcrição sempre (âncoras de palavra); legenda visível só quando pedida ou preferida pelo usuário
    const wantCaptions = options.captions === true || require('../direction/editorial-preferences').editorialPreferences.get(pid).captions === 'full';
    const captions = clipIds.length && wantCaptions ? await captionService.generateCaptions(pid, { clipIds, language: options.language || 'pt', model: options.whisperModel, replaceExisting: false }) : null;
    return { analysisJob: analysis.job, captions: captions ? { generated: captions.generated, revision: captions.revision } : null, note: 'Timestamps medidos pelo Faster-Whisper; revise a transcrição. Consulte a análise antes de sincronizar composições.' };
  }
  requireWhisper(model) {
    const selected = model || require('../lib/desktop-settings').getDesktopSettings().whisperDefaultModel || 'small';
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(selected)) fail('TTS_WHISPER_MODEL', 'Use um ID de modelo Whisper do gerenciador, sem caminhos');
    if (!require('../speech/whisper-model-manager').whisperModelManager.resolveModelPath(selected)?.path) fail('TTS_WHISPER_MODEL_MISSING', 'Instale um modelo Whisper no gerenciador existente antes de alinhar; nenhum download é iniciado pela geração de voz.');
  }
  async referenceTranscript(pid, name) { this.requireWhisper(); return require('../speech/caption-service').captionService.transcribeFile(pid, name, { language: 'pt' }); }
  shutdown() { models.cancelInstall({ ownedOnly: true }); if (this.active) this.active.controller.abort(); ttsProvider.stop(); }
}
const voiceService = new VoiceService();
module.exports = { voiceService, VoiceService, segmentText, config, fingerprintFor };
