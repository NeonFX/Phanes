'use strict';
// Personal metadata lives alongside the existing voice profiles, never in a second voice DB.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const models = require('./tts-model-manager');
const { atomicWriteJsonSync, storage } = require('../storage');
const SOURCE = 'https://github.com/QwenLM/Qwen3-TTS#custom-voice';
const SPEAKERS = [
  ['Vivian', 'Chinês', 'zh', 'Voz feminina jovem e brilhante'],
  ['Serena', 'Chinês', 'zh', 'Voz feminina jovem e suave'],
  ['Uncle_Fu', 'Chinês', 'zh', 'Voz masculina madura e grave'],
  ['Dylan', 'Chinês · dialeto de Pequim', 'zh', 'Voz masculina jovem de Pequim'],
  ['Eric', 'Chinês · dialeto de Sichuan', 'zh', 'Voz masculina de Chengdu'],
  ['Ryan', 'Inglês', 'en', 'Voz masculina dinâmica'],
  ['Aiden', 'Inglês americano', 'en', 'Voz masculina americana de registro médio'],
  ['Ono_Anna', 'Japonês', 'ja', 'Voz feminina japonesa leve'],
  ['Sohee', 'Coreano', 'ko', 'Voz feminina coreana expressiva']
].map(([id, nativeLanguage, nativeLocale, description]) => ({ id, nativeLanguage, nativeLocale, description, supportsPortuguese: true, source: SOURCE, checkedAt: '2026-11-15', evidence: 'Documentação oficial; qualidade recomendada no idioma nativo. Compatibilidade não certifica sotaque PT-BR.' }));
const CHATTERBOX_SOURCE = 'https://huggingface.co/ResembleAI/Chatterbox-Multilingual-pt-br';
const CHATTERBOX_SPEAKERS = [{ id: 'Padrao', nativeLanguage: 'Voz embutida (referência em inglês) · modelo ajustado para pt-BR', nativeLocale: 'en', description: 'Voz padrão do Chatterbox falando português do Brasil', supportsPortuguese: true, source: CHATTERBOX_SOURCE, checkedAt: '2026-11-17', evidence: 'Pacote oficial pt-BR da Resemble AI. A voz embutida pode carregar sotaque da referência original; para timbre brasileiro use o checkpoint de voz de referência com um perfil autorizado em pt-BR. Avalie ouvindo.' }];
const speakersFor = m => m.provider === 'chatterbox' ? CHATTERBOX_SPEAKERS : SPEAKERS;
const DESIGN_STARTERS = [
  ['youtube', 'Narrador de YouTube', 'Voz adulta brasileira, português do Brasil, narração clara para YouTube, ritmo envolvente, pausas naturais e entusiasmo moderado.'],
  ['documentary', 'Documentário', 'Voz adulta brasileira em português do Brasil, timbre sóbrio, narração documental com dicção clara, ritmo ponderado e pausas expressivas.'],
  ['tutorial', 'Tutorial', 'Voz adulta brasileira em português do Brasil, tom didático e acessível, articulação clara de termos técnicos, ritmo confortável e pausas para compreensão.'],
  ['conversational', 'Conversacional', 'Voz adulta brasileira em português do Brasil, conversa espontânea e acolhedora, entonação cotidiana e pausas naturais.'],
  ['energetic', 'Energético', 'Voz adulta brasileira em português do Brasil, energia e expressão, ritmo ágil com dicção clara, sem gritar.'],
  ['calm', 'Calmo', 'Voz adulta brasileira em português do Brasil, tom sereno e acolhedor, ritmo tranquilo, articulação clara e pausas suaves.']
].map(([id, name, instructions]) => ({ id, name, instructions, guarantee: false }));
const DEFAULT_PREVIEW = 'Hoje vamos conhecer uma ideia nova: como transformar criatividade em resultados com clareza e expressão?';
const DIMENSIONS = ['naturalness', 'pronunciation', 'brazilianAccent', 'expressiveness', 'consistency', 'narrationFitness'];
const fail = message => { throw Object.assign(new Error(message), { code: 'VOICE_EVALUATION_INVALID' }); };
const file = () => path.join(models.rootDir(), 'voices', 'library', 'catalog.json');
function read() {
  if (!fs.existsSync(file())) return { version: 1, entries: {}, settings: { previewText: DEFAULT_PREVIEW }, roots: [] };
  const value = models.read(file());
  if (!value || !Array.isArray(value.roots) || !value.entries || !value.settings) throw Object.assign(new Error('Biblioteca de vozes ilegível; preserve os arquivos e restaure catalog.json.bak antes de limpar áudios.'), { code: 'VOICE_LIBRARY_UNAVAILABLE' });
  return value;
}
function write(value) { atomicWriteJsonSync(file(), value, { backup: true }); }
function mutate(fn) { const release = require('../gpu-lease').acquire('voice-library', 'voice-library-lease.json'); try { const value = read(), result = fn(value); write(value); return result; } finally { release(); } }
function locale(config) {
  const codes = { Portuguese: 'pt-BR', English: 'en', Chinese: 'zh', Spanish: 'es', Japanese: 'ja', Korean: 'ko', German: 'de', French: 'fr', Russian: 'ru', Italian: 'it', Auto: 'und' };
  const selected = config.locale || codes[config.language] || 'und';
  try { const canonical = Intl.getCanonicalLocales(selected)[0]; if (canonical.split('-')[0] !== codes[config.language]?.split('-')[0]) fail('Locale incompatível com o idioma de geração'); return canonical; } catch { return fail('Locale inválido para o idioma selecionado'); }
}
function identity(c) {
  const m = models.model(c.modelId);
  const detail = { modelId: m.id, revision: c.revision || m.revision, mode: m.mode, language: c.language, locale: locale(c), speaker: m.mode === 'custom' ? c.speaker : null, voiceId: c.voiceId || null, instructions: c.instructions || '', referenceHash: c.referenceHash || null,
    ...(m.mode === 'clone' ? { cloneMode: c.cloneMode || null, referenceTextHash: c.referenceTextHash || null } : {}),
    ...(m.mode === 'design' ? { seed: c.seed ?? null, sampling: Object.fromEntries(Object.entries(c.sampling || {}).sort(([a], [b]) => a.localeCompare(b))) } : {}) };
  return { key: crypto.createHash('sha256').update(JSON.stringify(detail)).digest('hex'), ...detail };
}
function registerRoot() {
  const base = storage.getProjectsDir();
  if (!read().roots.includes(base)) mutate(value => { if (!value.roots.includes(base)) value.roots.push(base); });
  return read().roots;
}
function personal(c) { const id = identity(c); return { ...id, ...(read().entries[id.key] || {}), evaluationState: read().entries[id.key]?.review ? 'Avaliação pessoal' : 'Ainda não avaliada' }; }
function update(c, input, sample) {
  const id = identity(c);
  mutate(value => {
  const entry = value.entries[id.key] || { identity: id };
  if (input.favorite !== undefined) entry.favorite = input.favorite === true;
  if (input.scores || input.notes !== undefined || input.observedAccent !== undefined || input.approved !== undefined) {
    if (input.listened !== true || !sample) fail('Ouça uma amostra e confirme a escuta antes de salvar a avaliação');
    const scores = input.scores || {};
    for (const [k, score] of Object.entries(scores)) if (!DIMENSIONS.includes(k) || !Number.isInteger(score) || score < 1 || score > 5) fail('Notas pessoais devem estar entre 1 e 5');
    entry.review = { scores, notes: String(input.notes || '').slice(0, 4000), observedAccent: String(input.observedAccent || '').slice(0, 300), approved: input.approved === true, source: 'personal', listened: true, sample, at: new Date().toISOString() };
  }
  entry.updatedAt = new Date().toISOString(); value.entries[id.key] = entry;
  }); return personal(c);
}
function settings(input = {}) {
  if (input.previewText !== undefined) { const text = String(input.previewText).trim(); if (!text || text.length > 420) fail('Prévia padronizada deve ter entre 1 e 420 caracteres'); mutate(value => { value.settings.previewText = text; }); }
  return read().settings;
}
function catalog(profiles, filter = {}) {
  const value = read(), entries = [];
  for (const m of models.MODELS.filter(m => m.mode === 'custom' && (!filter.modelId || m.id === filter.modelId))) {
    if (!models.languagesOf(m.id).includes(filter.language || 'Portuguese')) continue; // motor de um idioma só não aparece em outro
    for (const speaker of speakersFor(m)) {
      const c = { modelId: m.id, revision: m.revision, language: filter.language || 'Portuguese', locale: filter.locale, speaker: speaker.id };
      entries.push({ ...speaker, kind: 'official', config: c, installed: models.installed(m.id), personal: personal(c) });
    }
  }
  for (const p of profiles.filter(p => !filter.modelId || p.modelId === filter.modelId)) {
    const c = { ...p, voiceId: p.id, language: filter.language || p.language || 'Portuguese', locale: filter.locale || (filter.language && filter.language !== p.language ? undefined : p.locale) };
    if (p.mode === 'clone') {
      const prompt = models.MODELS.find(m => m.id === p.modelId)?.provider === 'chatterbox';
      c.cloneMode = prompt ? 'prompt' : [filter.cloneMode, p.cloneMode].find(x => x && x !== 'prompt') || (String(p.referenceText || '').trim() ? 'icl' : 'x-vector');
      if (!['icl', 'x-vector', 'prompt'].includes(c.cloneMode)) fail('Modo de clonagem inválido');
      c.referenceTextHash = c.cloneMode === 'icl' ? require('./voice-reference').textHash(String(p.referenceText || '').trim()) : null;
    }
    const official = p.mode === 'custom' && [...SPEAKERS, ...CHATTERBOX_SPEAKERS].find(s => s.id === p.speaker);
    const preference = personal(c); if (preference.favorite === undefined && p.favorite && c.language === p.language && locale(c) === locale(p) && (!c.cloneMode || c.cloneMode === (p.cloneMode || (p.referenceText ? 'icl' : 'x-vector')))) preference.favorite = true;
    entries.push({ id: p.id, name: p.name, kind: p.mode === 'clone' ? 'authorized-clone' : p.mode === 'design' ? 'described' : 'preset', nativeLanguage: official?.nativeLanguage || 'Não estabelecido', source: official?.source || 'Perfil local; sotaque e naturalidade dependem de avaliação pessoal', supportsPortuguese: true, config: c, installed: models.installed(p.modelId), personal: preference });
  }
  // Evidence groups, no invented aggregate score or automatic quality certification.
  const group = e => e.personal.review?.approved || (e.personal.review?.scores.naturalness >= 4 && e.personal.review?.scores.narrationFitness >= 4) ? (e.kind === 'official' ? 0 : 1) : 2;
  entries.sort((a, b) => group(a) - group(b) || Number(!!b.personal.favorite) - Number(!!a.personal.favorite));
  return { entries: filter.favoritesOnly ? entries.filter(e => e.personal.favorite) : entries, speakers: SPEAKERS, chatterboxSpeakers: CHATTERBOX_SPEAKERS, settings: value.settings, designStarters: DESIGN_STARTERS, evaluations: Object.values(value.entries), recommendationPolicy: 'Primeiro avaliações pessoais aprovadas ou naturalidade e narração ≥ 4/5; depois perfis aprovados. Demais vozes compatíveis continuam visíveis. Sem ranking automático de qualidade.', source: SOURCE };
}
module.exports = { SPEAKERS, DESIGN_STARTERS, DIMENSIONS, locale, identity, personal, update, settings, catalog, registerRoot, read };
