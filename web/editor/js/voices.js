// Vozes IA: usa exatamente as mesmas operações validadas do MCP (voice_models, voice_library, voice_narration).
// A tela mostra primeiro o que a pessoa quer fazer (escrever o roteiro, ouvir, inserir); motores, perfis e
// armazenamento ficam recolhidos, e os dados técnicos (recibos, revisões, ids) só aparecem quando pedidos.
import { state, h, api, toast, mediaUrl, refreshMedias, reloadTimeline, uploadFiles } from './store.js';
import { openModal, miniPlayer, isPlayingIn, chip, help, hint, moreButton, field, ago } from './ui.js';
import { icon } from './icons.js';

let panel, projectId, data, statusEl, historyEl, modelsEl, profilesEl, timer, storageEl, audioInventory, generatorEl, modelsSection;
let favoritesOnly = false, showHidden = false, historySort = 'date', assetOffset = 0;
let submitting = '', trackedJobId = null, historySignature = '';
const selectedNarrations = new Set(), selectedAssets = new Set(), heard = new Set(), openDetails = new Set();
let form = { modelId: '0.6B-CustomVoice', language: 'Portuguese', speaker: 'Ryan', cloneMode: 'icl', instructions: '', text: '', device: 'cuda', seed: '', voiceId: '', name: 'Minha voz', referenceText: '', mediaName: '', authorized: false, temperature: '', top_p: '', top_k: '', exaggeration: '', cfg_weight: '' };
// Dois motores (Qwen3-TTS e Chatterbox pt-BR): cada modelo diz a qual pertence; o motor define idiomas, vozes, modo de clonagem e amostragem.
const modelOf = id => data?.models.find(m => m.id === id);
const engineOf = id => data?.providers?.find(p => p.id === modelOf(id)?.provider) || { id: 'qwen3-tts', label: 'Qwen3-TTS', languages: data?.languages || ['Portuguese'], speakers: [], runtime: data?.runtime || {} };
const SAMPLING = { 'qwen3-tts': ['temperature', 'top_p', 'top_k'], chatterbox: ['temperature', 'top_p', 'exaggeration', 'cfg_weight'] };
const MODE = { custom: 'vozes prontas', clone: 'voz a partir de um áudio', design: 'voz descrita por texto' };
const modelName = m => m.label || `Qwen3-TTS ${m.family || '0.6B'} · ${MODE[m.mode] || m.mode}`;
const speakerName = id => id === 'Padrao' ? 'Voz padrão' : id;
// Ajusta o formulário ao motor do modelo escolhido: nada de voz do Qwen no Chatterbox nem de modo "prompt" no Qwen.
function fitForm() {
  const m = modelOf(form.modelId); if (!m) return;
  const engine = engineOf(form.modelId), profile = data?.presets?.find(p => p.id === form.voiceId);
  if (!engine.languages.includes(form.language)) form.language = engine.languages[0];
  if (m.mode === 'custom' && engine.speakers.length && !engine.speakers.includes(form.speaker)) form.speaker = engine.speakers[0];
  if (m.mode === 'clone') form.cloneMode = engine.id === 'chatterbox' ? 'prompt' : ['icl', 'x-vector'].includes(form.cloneMode) ? form.cloneMode : (profile?.referenceText ? 'icl' : 'x-vector');
  for (const k of ['temperature', 'top_p', 'top_k', 'exaggeration', 'cfg_weight']) if (!SAMPLING[engine.id].includes(k)) form[k] = '';
}
const bytes = n => n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${((n || 0) / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
const clock = s => { s = Math.max(0, Math.round(Number(s) || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const meta = (text, faint) => h('div', { class: `pn-meta${faint ? ' faint' : ''}` }, text);
const call = (tool, action, args = {}) => api('/voice', { json: { tool, action, ...args } });
const run = async (el, fn) => { if (el) el.disabled = true; try { await fn(); await load(); } catch (err) { toast(err.message, true); } finally { if (el) el.disabled = false; } };
const button = (label, fn, { disabled = false, primary = false, danger = false, block = false, title } = {}) => h('button', { type: 'button', class: `btn sm${primary ? ' primary' : ''}${danger ? ' danger' : ''}${block ? ' block' : ''}`, disabled, title, onclick: e => run(e.currentTarget, fn) }, label);
const act = (label, fn, extra = {}) => ({ label, action: () => run(null, fn), ...extra }); // item de menu
const replace = (el, ...children) => el.replaceChildren(...children.flat(Infinity).filter(Boolean));
const text = (key, placeholder, type = 'text') => h('input', { type, value: form[key], placeholder, oninput: e => { form[key] = e.target.value; } });
const area = (key, placeholder, rows = 3, oninput) => h('textarea', { rows, value: form[key], placeholder, oninput: e => { form[key] = e.target.value; oninput?.(); } });
const pick = (key, values, change) => h('select', { onchange: e => { form[key] = e.target.value; change?.(); } }, values.map(v => v.group ? h('optgroup', { label: v.group }, v.items.map(o => h('option', { value: o.id, selected: o.id === form[key] }, o.name))) : h('option', { value: v.id ?? v, selected: (v.id ?? v) === form[key] }, v.name ?? v)));
const check = (label, checked, onChange) => h('label', { class: 'pn-check' }, h('input', { type: 'checkbox', checked, onchange: e => onChange(e.target.checked) }), h('span', {}, label));
// <details> que lembra se estava aberto entre um redesenho e outro
const fold = (key, summary, ...children) => h('details', { open: openDetails.has(key), ontoggle: e => { e.currentTarget.open ? openDetails.add(key) : openDetails.delete(key); } }, h('summary', {}, summary), ...children);

function configuration() {
  fitForm();
  const mode = modelOf(form.modelId)?.mode || (form.modelId.endsWith('Base') ? 'clone' : form.modelId.endsWith('VoiceDesign') ? 'design' : 'custom');
  return { modelId: form.modelId, language: form.language, ...(form.language === 'Portuguese' ? { locale: 'pt-BR' } : {}), ...(mode === 'custom' ? { speaker: form.speaker } : {}), ...(mode === 'clone' ? { cloneMode: form.cloneMode } : { instructions: form.instructions }), device: form.device, ...(form.voiceId ? { voiceId: form.voiceId } : {}), ...(form.seed !== '' ? { seed: Number(form.seed) } : {}), sampling: Object.fromEntries(SAMPLING[engineOf(form.modelId).id].filter(k => form[k] !== '').map(k => [k, Number(form[k])])) };
}
async function submit(preview) {
  submitting = preview ? 'Enviando a prévia…' : 'Enviando a narração…'; drawStatus();
  try { const r = await call('voice_narration', preview ? 'preview' : 'generate', { projectId, ...configuration(), ...(preview ? {} : { text: form.text }) }); trackedJobId = r.job.id; await load(); }
  finally { submitting = ''; drawStatus(); }
}
const signature = () => JSON.stringify([showHidden, historySort, [...selectedNarrations], (data?.narrations || []).map(n => [n.id, n.status, n.version, n.progress, n.step, n.hiddenAt, n.fidelity?.verdict, n.personal?.favorite, n.error?.message, n.segments.map(s => s.status).join('')]), (audioInventory?.generations || []).map(g => [g.id, g.bytes, g.usages.length])]);
async function load() {
  const pid = projectId;
  try {
    const [result, inventory] = await Promise.all([api(`/voice?project=${encodeURIComponent(pid)}&language=${encodeURIComponent(form.language)}&cloneMode=${encodeURIComponent(form.cloneMode)}`), call('voice_narration', 'assets', { projectId: pid, sort: historySort, offset: assetOffset })]);
    if (projectId !== pid) return;
    const done = () => (data?.narrations || []).filter(n => n.status === 'completed').map(n => `${n.id}/${n.version}`).join(',');
    const before = done(), firstLoad = !data, modelWas = modelOf(form.modelId)?.installed;
    data = result; audioInventory = inventory;
    // primeira carga: se o modelo do formulário não está pronto e outro está, começa pelo que já funciona
    if (firstLoad) { const usable = m => m.installed && data.providers?.find(p => p.id === (m.provider || 'qwen3-tts'))?.runtime.installed; if (!usable(modelOf(form.modelId) || {})) { const first = data.models.find(m => usable(m) && m.mode === 'custom') || data.models.find(usable); if (first) { form.modelId = first.id; form.voiceId = ''; fitForm(); } } }
    drawStatus(); drawModels(); drawProfiles(); drawStorage();
    // a lista só é redesenhada quando algo mudou, e nunca por cima de um áudio que está tocando
    const next = signature();
    if (next !== historySignature && (!isPlayingIn(historyEl) || done() !== before)) { historySignature = next; drawHistory(); }
    if (firstLoad || modelOf(form.modelId)?.installed !== modelWas) drawGenerator();
    if (done() !== before) await refreshMedias();
  } catch (err) { statusEl?.replaceChildren(h('div', { class: 'pn-banner danger' }, h('div', { class: 'grow' }, h('b', {}, 'Não foi possível carregar as vozes'), err.message))); }
}
function confirmOperation(title, description, runIt, { confirm = 'Confirmar', danger = false } = {}) {
  let modal;
  modal = openModal({ title, body: h('div', { class: 'pn' }, ...[].concat(description).map(d => typeof d === 'string' ? meta(d) : d)), footer: [h('button', { type: 'button', class: 'btn', onclick: () => modal.close() }, 'Cancelar'), button(confirm, async () => { await runIt(); modal.close(); }, { primary: !danger, danger })] });
}

// ── estado: só aparece quando há algo acontecendo ou faltando ──
const INSTALL_KIND = { 'model-install': 'Baixando o modelo', 'runtime-setup': 'Instalando o motor de voz', 'runtime-install': 'Instalando o motor de voz' };
function progressBar(fraction) { return h('div', { class: `pn-progress${fraction == null ? ' indeterminate' : ''}` }, h('i', { style: fraction == null ? null : { width: `${Math.max(2, Math.min(100, fraction * 100))}%` } })); }
function drawStatus() {
  if (!data || !statusEl) return;
  const out = [], i = data.installation, engines = data.providers || [];
  if (submitting) out.push(h('div', { class: 'pn-banner info' }, h('div', { class: 'grow' }, submitting)));
  if (i?.status === 'running') {
    const fraction = i.kind === 'model-install' && Number.isFinite(i.bytes) && i.totalBytes > 0 ? i.bytes / i.totalBytes : null;
    out.push(h('div', { class: 'pn-banner info' }, h('div', { class: 'grow' }, h('b', {}, INSTALL_KIND[i.kind] || 'Instalando'), progressBar(fraction),
      h('span', {}, [fraction != null ? `${bytes(i.bytes)} / ${bytes(i.totalBytes)} (${Math.floor(fraction * 100)}%)` : null, i.step || i.file].filter(Boolean).join(' · ') || 'Preparando…'),
      h('div', { class: 'pn-actions' }, button('Cancelar instalação', () => call('voice_models', 'cancel-install'))))));
  } else if (i?.status === 'failed' || i?.error) {
    out.push(h('div', { class: 'pn-banner danger' }, h('div', { class: 'grow' }, h('b', {}, 'A instalação não terminou'), i.error?.message || i.step || 'Tente de novo em “Motores e modelos”.')));
  }
  const job = data.narrations?.find(n => n.id === trackedJobId && ['running', 'queued'].includes(n.status)) || data.narrations?.find(n => ['running', 'queued'].includes(n.status));
  if (job) {
    const completed = job.segments.filter(s => s.status === 'completed').length;
    out.push(h('div', { class: 'pn-banner info', 'data-voice-job': job.id }, h('div', { class: 'grow' }, h('b', {}, `Gerando “${job.title}”`), progressBar(job.segments.length > 1 || completed ? Math.max(.03, completed / job.segments.length) : null),
      h('span', {}, `${job.step || 'Preparando'} · ${completed}/${job.segments.length} trechos prontos`),
      h('div', { class: 'pn-actions' }, button('Cancelar', () => call('voice_narration', 'cancel', { projectId, narrationId: job.id }))))));
  }
  if (engines.length && !engines.some(p => p.runtime.installed) && i?.status !== 'running') {
    out.push(h('div', { class: 'pn-banner' }, h('div', { class: 'grow' }, h('b', {}, 'Nenhum motor de voz instalado'), 'As vozes rodam no seu computador; o download é opcional.',
      h('div', { class: 'pn-actions' }, h('button', { type: 'button', class: 'btn sm primary', onclick: () => { modelsSection.open = true; modelsSection.scrollIntoView({ block: 'start', behavior: 'smooth' }); } }, 'Ver motores')))));
  }
  replace(statusEl, out);
  statusEl.hidden = !out.length;
}

// ── nova narração ──
function installModel(m) {
  const license = m.license === 'mit' ? 'MIT' : 'Apache-2.0';
  confirmOperation(`Instalar ${modelName(m)}`, [`Download de ${bytes(m.downloadBytes)} (ocupa ${bytes(m.bytes)} no disco). Fica só no seu computador e pode ser excluído depois.`,
    h('div', { class: 'pn-meta faint' }, `Licença ${license} · `, ...(m.sources || [m.source]).flatMap((src, i) => [i ? ' · ' : '', h('a', { href: src, target: '_blank', rel: 'noopener' }, i ? 'arquivos-base' : 'fonte oficial')])),
    help(`Revisão ${m.revision}. Arquivos iguais entre modelos são baixados uma vez e conferidos por hash.`, 'Detalhes')], () => call('voice_models', 'install', { modelId: m.id, confirm: true }), { confirm: 'Baixar e instalar' });
}
function installEngine(p) {
  const plan = p.runtimePlan || {};
  confirmOperation(`${p.runtime.installed ? 'Reparar' : 'Instalar'} ${p.label}`, [`Download estimado de ${plan.estimatedGB || '3–5'} GB. É um ambiente próprio deste motor, separado do resto do app; nenhum áudio sai do seu computador.`,
    help(h('div', {}, meta(plan.dependencies || 'Python 3.12, PyTorch e o pacote do motor.'), meta(`Licenças: ${plan.license || 'registradas no recibo'}`), plan.limits ? meta(plan.limits) : null, meta(h('span', {}, 'Fontes: ', ...(plan.sources || []).flatMap((s, i) => [i ? ' · ' : '', h('a', { href: s, target: '_blank', rel: 'noopener' }, new URL(s).hostname)])))), 'O que será instalado')],
    () => call('voice_models', 'setup-runtime', { provider: p.id, confirm: true, device: form.device }), { confirm: p.runtime.installed ? 'Reparar' : 'Baixar e instalar' });
}
function voiceField(m, engine, chatterbox) {
  if (m.mode === 'custom') {
    const options = (data?.entries || []).filter(e => e.config.modelId === form.modelId && e.kind === 'official' && (!favoritesOnly || e.personal.favorite));
    const current = options.find(e => e.id === form.speaker);
    const label = e => `${e.personal.favorite ? '★ ' : ''}${speakerName(e.id)}${chatterbox ? '' : ` · nativo: ${e.nativeLanguage}`}${e.personal.review?.scores.naturalness ? ` · sua nota ${e.personal.review.scores.naturalness}/5` : ''}`;
    const low = current?.personal.review && (current.personal.review.scores.naturalness <= 2 || current.personal.review.scores.narrationFitness <= 2);
    return [field('Voz', options.length ? pick('speaker', options.map(e => ({ id: e.id, name: label(e) })), () => { form.voiceId = ''; drawGenerator(); }) : h('div', { class: 'pn-meta' }, 'Nenhuma favorita neste modelo.')),
      h('div', { class: 'pn-row wrap' }, check('Só favoritas', favoritesOnly, v => { favoritesOnly = v; drawGenerator(); }), h('span', { class: 'grow' }),
        current ? button(current.personal.favorite ? '★ Favorita' : '☆ Favoritar', async () => { await call('voice_library', 'favorite', { ...configuration(), favorite: !current.personal.favorite }); await load(); drawGenerator(); }, { title: current.personal.favorite ? 'Tirar das favoritas' : 'Marcar como favorita neste idioma' }) : null),
      low ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, 'Você deu nota baixa a esta voz.')) : null,
      chatterbox ? defaultVoiceBanner() : null];
  }
  if (m.mode === 'clone') {
    const profiles = (data?.presets || []).filter(p => p.mode === 'clone');
    return [field('Voz', h('div', { class: 'pn-row' }, h('div', { class: 'grow' }, pick('voiceId', [{ id: '', name: profiles.length ? 'Escolha uma voz' : 'Nenhuma voz criada ainda' }, ...profiles.map(p => ({ id: p.id, name: p.name }))], () => { const p = data.presets.find(p => p.id === form.voiceId); form.cloneMode = p?.cloneMode || (p?.referenceText ? 'icl' : 'x-vector'); drawGenerator(); })),
      h('button', { type: 'button', class: 'btn sm', onclick: () => newVoiceModal(m, chatterbox) }, 'Nova voz')), chatterbox ? 'Usa só o áudio de referência (até 10 s). Um áudio limpo, em português do Brasil, dá o melhor resultado.' : 'A narração usa apenas a voz escolhida; não há troca automática por outra.')];
  }
  return [field(m.mode === 'design' ? 'Descreva a voz' : 'Estilo e emoção', area('instructions', 'Voz adulta brasileira, natural, tom conversacional, boa dicção…', 3)),
    m.mode === 'design' && data?.designStarters?.length ? field('Começar de um exemplo', h('select', { onchange: e => { const p = data.designStarters.find(p => p.id === e.target.value); if (p) { form.instructions = p.instructions; drawGenerator(); } } }, h('option', { value: '' }, 'Escolha um estilo para editar'), ...data.designStarters.map(p => h('option', { value: p.id }, p.name))), 'A descrição orienta o modelo; não garante sotaque nem a mesma voz a cada geração.') : null];
}
// Voz padrão em português: medido no motor real, a voz embutida (condicionada por uma amostra em inglês) precisou de duas
// tomadas na maioria das frases; a mesma voz usada como referência em português acertou o texto na primeira. O botão
// gera uma amostra curta com a embutida, só aceita se a conferência der texto exato e salva como voz de referência.
// Frases de amostra: as que a voz embutida disse sem erro na medição; se uma não sair exata, tenta a seguinte.
const DEFAULT_VOICE = 'Voz padrão em português', DEFAULT_SAMPLES = ['Se este conteúdo ajudou você, deixe um comentário contando qual foi a sua maior dificuldade e compartilhe com um amigo.', 'O segredo de um bom vídeo está no ritmo. Cortes no tempo certo, uma trilha que acompanha a fala e legendas fáceis de ler.', 'Era uma vez uma pequena cidade no interior, onde todos se conheciam e as novidades chegavam devagar, trazidas pelo vento.'];
const defaultVoice = () => (data?.presets || []).find(p => p.mode === 'clone' && p.name === DEFAULT_VOICE);
function useVoice(p) { const clone = data.models.find(m => m.provider === 'chatterbox' && m.mode === 'clone'); Object.assign(form, { modelId: clone.id, voiceId: p.id, cloneMode: 'prompt' }); fitForm(); drawGenerator(); }
async function createDefaultVoice() {
  const clone = data.models.find(m => m.provider === 'chatterbox' && m.mode === 'clone');
  if (!clone?.installed) { installModel(clone); throw new Error('Instale primeiro o modelo de voz a partir de um áudio; depois crie a voz padrão.'); }
  const builtin = form.modelId, samples = [];
  try {
    let good = null;
    for (let i = 0; i < DEFAULT_SAMPLES.length && !good; i++) {
      submitting = `Criando a voz padrão em português — amostra ${i + 1} de até ${DEFAULT_SAMPLES.length} (cerca de 1 minuto cada)…`; drawStatus(); drawGenerator();
      const r = await call('voice_narration', 'generate', { projectId, modelId: builtin, language: 'Portuguese', locale: 'pt-BR', speaker: 'Padrao', device: form.device, text: DEFAULT_SAMPLES[i], title: 'Amostra da voz padrão' });
      samples.push(r.narration.id); trackedJobId = r.job.id; await load();
      let n; do { await new Promise(done => setTimeout(done, 1500)); n = (await call('voice_narration', 'status', { projectId, narrationId: r.narration.id })).narration; } while (['running', 'queued'].includes(n.status));
      if (n.status !== 'completed') throw new Error(n.error?.message || 'A amostra não foi gerada.');
      if (!n.fidelity?.checked) throw new Error('Sem o transcritor instalado não dá para conferir a amostra. Instale um modelo de transcrição (aba Legendas) ou crie uma voz a partir de um áudio seu.');
      if (n.fidelity.verdict === 'exact') good = n;
    }
    if (!good) throw new Error('Nenhuma amostra saiu igual ao texto desta vez. Tente de novo.');
    const saved = await call('voice_library', 'save', { projectId, modelId: clone.id, language: 'Portuguese', locale: 'pt-BR', cloneMode: 'prompt', mediaName: good.mediaName, name: DEFAULT_VOICE, authorized: true });
    await load(); useVoice(saved.voice); toast('Voz padrão em português criada e selecionada.');
  } finally {
    // as amostras são só material de preparo: saem da lista (continuam recuperáveis em “Ocultas”)
    if (samples.length) await call('voice_narration', 'hide', { projectId, narrationIds: samples }).catch(() => {});
    submitting = ''; await load().catch(() => {}); drawStatus(); drawGenerator();
  }
}
function defaultVoiceBanner() {
  const existing = defaultVoice();
  // uma linha: o aviso e a saída. A explicação longa fica na dica do botão e no "?" do cabeçalho.
  const why = 'A “Voz padrão em português” é a mesma voz sintética do modelo, preparada com uma amostra em português conferida palavra por palavra. Fica só neste computador; nenhuma pessoa real é imitada.';
  return h('div', { class: 'pn-banner warn inline' }, h('span', { class: 'grow' }, existing ? 'A voz padrão em português acerta mais o texto.' : 'Esta voz pode trocar palavras.'),
    existing ? h('button', { type: 'button', class: 'btn sm', title: why, onclick: () => useVoice(existing) }, 'Usar') : button('Criar voz padrão', createDefaultVoice, { disabled: !!submitting, title: why }));
}
function drawGenerator() {
  if (!generatorEl || !data) return;
  fitForm();
  const m = modelOf(form.modelId) || { mode: 'custom', instructions: false, installed: false };
  const engine = engineOf(form.modelId), chatterbox = engine.id === 'chatterbox';
  if (!m.instructions) form.instructions = '';
  const groups = (data.providers || [{ id: 'qwen3-tts', label: 'Qwen3-TTS' }]).map(p => ({ group: p.label, items: data.models.filter(x => (x.provider || 'qwen3-tts') === p.id).map(x => ({ id: x.id, name: `${modelName(x)}${x.installed ? '' : ' · não instalado'}` })) })).filter(g => g.items.length);
  const ready = m.installed && engine.runtime?.installed, counter = h('span', { class: 'pn-meta faint' });
  const count = () => { const n = form.text.trim().length; counter.textContent = n ? `${n} caracteres · cerca de ${clock(n / 15)}` : ''; counter.hidden = !n; };
  const numbers = (chatterbox ? [['exaggeration', 'Expressividade', '0,25–2 · neutro 0,5'], ['cfg_weight', 'Aderência à voz', '0–1'], ['temperature', 'Variação', '0,05–2'], ['top_p', 'Top P', '0,05–1']] : [['temperature', 'Variação', '0,1–2'], ['top_p', 'Top P', '0,05–1'], ['top_k', 'Top K', '1–200']]);
  count();
  replace(generatorEl,
    field('Roteiro', area('text', 'Escreva ou cole o roteiro', 6, count)), counter,
    field('Modelo', pick('modelId', groups, async () => { form.voiceId = ''; fitForm(); await load(); drawGenerator(); })),
    !ready ? h('div', { class: 'pn-banner' }, h('div', { class: 'grow' }, h('b', {}, !engine.runtime?.installed ? `O motor ${engine.label} não está instalado` : 'Este modelo ainda não foi baixado'),
      !engine.runtime?.installed ? 'Instale o motor (uma vez) e depois o modelo.' : `Download de ${bytes(m.downloadBytes)}.`,
      h('div', { class: 'pn-actions' }, !engine.runtime?.installed ? h('button', { type: 'button', class: 'btn sm primary', onclick: () => installEngine(engine) }, 'Instalar motor') : h('button', { type: 'button', class: 'btn sm primary', onclick: () => installModel(m) }, 'Instalar modelo')))) : null,
    ...voiceField(m, engine, chatterbox),
    m.mode === 'custom' && m.instructions ? field('Estilo e emoção (opcional)', area('instructions', 'Tom conversacional, animado, pausado…', 2)) : null,
    engine.languages.length > 1 ? field('Idioma', pick('language', (data.languages || engine.languages).map(id => ({ id, name: id === 'Portuguese' ? 'Português do Brasil' : id })), async () => { await load(); drawGenerator(); })) : null,
    h('div', { class: 'pn-actions' }, button('Ouvir prévia', () => submit(true), { disabled: !!submitting || !ready, title: 'Gera uma frase curta padrão para você conhecer a voz' }), h('span', { class: 'spacer' }), button('Gerar narração', async () => { if (!form.text.trim()) throw new Error('Escreva o roteiro antes de gerar.'); await submit(false); }, { disabled: !!submitting || !ready, primary: true })),
    fold('advanced', 'Ajustes avançados',
      h('div', { class: 'pn-section' },
        h('div', { class: 'pn-grid2' }, field('Processamento', pick('device', [{ id: 'cuda', name: 'Placa de vídeo (GPU)' }, { id: 'cpu', name: 'Processador (lento)' }])), field('Seed', text('seed', 'aleatória', 'number'), 'Repete o mesmo resultado')),
        h('div', { class: 'pn-grid2' }, ...numbers.map(([k, label, hint]) => field(label, text(k, 'padrão', 'number'), hint))),
        m.mode === 'clone' && !chatterbox ? field('Modo de clonagem', pick('cloneMode', [{ id: 'icl', name: 'Áudio + transcrição exata (mais fiel)' }, { id: 'x-vector', name: 'Só o timbre da voz' }], async () => { await load(); drawGenerator(); })) : null,
        field('Frase da prévia', h('textarea', { rows: 2, maxLength: 420, value: data.settings?.previewText || '', onchange: async e => { await call('voice_library', 'settings', { previewText: e.target.value }); await load(); } }), 'A mesma frase para todas as vozes, para comparar.'),
        m.mode !== 'clone' ? h('div', { class: 'pn-row' }, h('div', { class: 'grow' }, text('name', 'Nome do perfil')), button('Salvar como perfil', async () => { const r = await call('voice_library', 'save', { projectId, ...configuration(), name: form.name }); form.voiceId = r.voice.id; await load(); drawGenerator(); toast('Perfil salvo em “Minhas vozes”.'); })) : null)));
}
// Nova voz a partir de um áudio (perfil de clonagem): o consentimento é obrigatório e a referência fica só neste computador.
function newVoiceModal(m, chatterbox) {
  const audios = state.medias.filter(x => x.audio);
  let modal;
  const body = h('div', { class: 'pn' });
  const draw = () => replace(body,
    meta('Grave ou escolha de 2 a 60 s de fala limpa, sem música. Em português do Brasil o resultado fica mais natural.'),
    field('Nome da voz', text('name', 'Minha voz')),
    field('Áudio de referência', pick('mediaName', [{ id: '', name: audios.length ? 'Escolha um áudio do projeto' : 'Nenhum áudio no projeto' }, ...state.medias.filter(x => x.audio).map(x => ({ id: x.name, name: `${x.displayName || x.name} · ${clock(x.duration)}` }))])),
    field('Ou envie um arquivo', h('input', { type: 'file', accept: 'audio/*', onchange: async e => { await uploadFiles(e.target.files); draw(); } })),
    chatterbox ? null : field('O que é dito no áudio', area('referenceText', 'Confira cada palavra: o modelo usa esta transcrição.', 3), null),
    chatterbox ? null : h('div', { class: 'pn-actions' }, button('Transcrever automaticamente', async () => { const r = await call('voice_library', 'transcribe-reference', { projectId, mediaName: form.mediaName }); form.referenceText = (r.segments || []).map(s => s.text).join(' '); draw(); }, { disabled: !form.mediaName })),
    check('Esta voz é minha ou tenho autorização da pessoa para este uso. O áudio fica guardado só neste computador e não entra nos pacotes exportados.', form.authorized, v => { form.authorized = v; }));
  draw();
  modal = openModal({ title: 'Nova voz a partir de um áudio', body, footer: [h('button', { type: 'button', class: 'btn', onclick: () => modal.close() }, 'Cancelar'), button('Salvar voz', async () => {
    const r = await call('voice_library', 'save', { projectId, ...configuration(), name: form.name, voiceId: undefined, authorized: form.authorized, mediaName: form.mediaName, ...(chatterbox ? {} : { referenceText: form.referenceText }) });
    form.voiceId = r.voice.id; modal.close(); await load(); drawGenerator(); toast('Voz salva. Ouça uma prévia para conferir.');
  }, { primary: true })] });
}

// ── narrações ──
const STATUS = { completed: ['Pronta', 'ok'], running: ['Gerando', 'info', true], queued: ['Na fila', 'info', true], failed: ['Falhou', 'danger'], cancelled: ['Cancelada', ''], interrupted: ['Interrompida', 'warn'] };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** O que o app ouviu ao conferir o áudio contra o roteiro (voice-fidelity no backend). */
function fidelityLine(n) {
  const f = n.fidelity; if (n.status !== 'completed' || !f) return null;
  if (!f.checked) return h('div', { class: 'pn-row' }, chip('Texto não conferido', '', { plain: true, title: f.reason }), h('span', { class: 'pn-meta faint grow' }, 'Ouça antes de usar.'));
  const extras = [f.retried ? `${plural(f.retried, 'trecho refeito', 'trechos refeitos')} automaticamente` : null, f.trimmedSeconds >= 0.3 ? 'sobra no fim cortada' : null].filter(Boolean).join(' · ');
  if (f.verdict === 'exact') return h('div', { class: 'pn-row' }, chip('Texto conferido', 'ok', { title: 'A fala gerada bate com o roteiro' }), extras ? h('span', { class: 'pn-meta faint grow' }, extras) : null);
  if (f.verdict === 'close') return h('div', { class: 'pn-row' }, chip('Quase igual', 'warn'), h('span', { class: 'pn-meta grow' }, `${plural(f.errors, 'palavra diferente', 'palavras diferentes')} em ${f.words}. Veja em “Trechos”.`));
  return h('div', { class: 'pn-row' }, chip('Fala diferente do texto', 'danger'), h('span', { class: 'pn-meta grow' }, `${plural(f.errors, 'palavra diferente', 'palavras diferentes')} em ${f.words}. Refaça ${f.differentSegments > 1 ? 'os trechos marcados' : 'o trecho marcado'}.`));
}
function segmentFidelity(f) {
  if (!f?.checked || f.verdict === 'exact') return null;
  const parts = [...(f.substitutions || []).map(s => `“${s.expected}” virou “${s.heard}”`), (f.missing || []).length ? `faltou: ${f.missing.join(', ')}` : null, (f.extra || []).length ? `a mais: ${f.extra.join(', ')}` : null, f.cutAt == null && (f.tailWords || []).length ? `sobrou no fim: ${f.tailWords.join(' ')}` : null].filter(Boolean);
  return h('blockquote', { class: 'pn-quote warn' }, h('div', {}, `Ouvido: “${f.heard}”`), parts.length ? h('div', { class: 'pn-meta faint' }, parts.join(' · ')) : null);
}
function regenerateSegment(n, s) {
  const input = h('textarea', { rows: 4, value: s.text }); let modal;
  modal = openModal({ title: 'Refazer trecho', body: h('div', { class: 'pn' }, field('Texto do trecho', input, 'Mude o texto ou deixe igual para gerar outra tomada.'), meta('O áudio deste trecho é substituído. Legendas e sincronias que dependem dele precisam ser refeitas.', true)),
    footer: [h('button', { type: 'button', class: 'btn', onclick: () => modal.close() }, 'Cancelar'), button('Refazer', async () => { await call('voice_narration', 'regenerate', { projectId, narrationId: n.id, changes: [{ segmentId: s.id, text: input.value, fresh: true }] }); modal.close(); }, { primary: true })] });
}
function technicalDetails(n) {
  openModal({ title: 'Detalhes técnicos', width: '640px', body: h('div', { class: 'pn' },
    meta(`Narração ${n.id} · versão ${n.version}${n.generationId ? ` · geração ${n.generationId}` : ''} · revisão do modelo ${n.config.revision.slice(0, 10)}`),
    meta(n.identity?.verified ? `${n.identity.sdkMethod} · parâmetros conferidos no recibo do gerador${n.identity.allCached ? ' · áudio reaproveitado de uma geração anterior comprovada' : ''}.` : 'Geração sem recibo ou ainda não concluída: não comprova qual voz foi usada.'),
    ...n.segments.map((s, i) => h('details', {}, h('summary', {}, `Trecho ${i + 1} · recibo do gerador`), h('pre', {}, JSON.stringify({ execution: s.result?.execution || { verified: false, reason: 'Sem recibo' }, usage: s.result?.usage || null, fidelity: s.result?.fidelity || null }, null, 2))))) });
}
function evaluate(n) {
  const labels = { naturalness: 'Naturalidade', pronunciation: 'Pronúncia', brazilianAccent: 'Sotaque brasileiro', expressiveness: 'Expressividade', consistency: 'Consistência', narrationFitness: 'Serve para narração' };
  const scores = {}, current = n.personal?.review;
  const fields = Object.entries(labels).map(([key, label]) => { const el = h('select', {}, h('option', { value: '' }, 'Sem nota'), ...[1, 2, 3, 4, 5].map(v => h('option', { value: v, selected: current?.scores[key] === v }, `${v} de 5`))); scores[key] = el; return field(label, el); });
  const accent = h('input', { value: current?.observedAccent || '', placeholder: 'Ex.: paulista, neutro, carregado…' });
  const notes = h('textarea', { rows: 3, value: current?.notes || '', placeholder: 'O que você achou desta voz' });
  let listened = heard.has(n.id), approved = current?.approved || false, modal;
  modal = openModal({ title: 'Avaliar esta voz', body: h('div', { class: 'pn' }, meta(`${n.identity?.label || n.config.modelId}`), miniPlayer(mediaUrl(n.mediaName, false), { duration: n.duration, onended: () => heard.add(n.id) }),
    h('div', { class: 'pn-grid2' }, ...fields), field('Sotaque que você ouviu', accent), field('Anotações', notes),
    check('Ouvi a amostra; as notas são minhas', listened, v => { listened = v; }), check('Aprovo esta voz para narração neste idioma', approved, v => { approved = v; }),
    meta('A nota vale para esta voz, idioma e configuração. É sua avaliação pessoal, não uma certificação.', true)),
    footer: [h('button', { type: 'button', class: 'btn', onclick: () => modal.close() }, 'Cancelar'), button('Salvar avaliação', async () => { if (!listened) throw new Error('Marque que ouviu a amostra.'); await call('voice_library', 'evaluate', { projectId, narrationId: n.id, listened, approved, observedAccent: accent.value, notes: notes.value, scores: Object.fromEntries(Object.entries(scores).filter(([, e]) => e.value).map(([k, e]) => [k, +e.value])) }); modal.close(); drawGenerator(); }, { primary: true })] });
}
async function compare() {
  const result = await call('voice_narration', 'compare', { projectId, narrationIds: [...selectedNarrations] });
  openModal({ title: 'Comparar vozes', body: h('div', { class: 'pn' }, meta(`Todas tocam no mesmo volume (${result.targetLufs.toFixed(1)} LUFS)${result.sameText ? '' : '. Os textos são diferentes: para comparar de verdade, use a prévia.'}`), help(result.notice),
    ...result.samples.map(s => h('div', { class: 'pn-card' }, h('div', { class: 'pn-name' }, s.identity?.label || s.config.modelId), miniPlayer(mediaUrl(s.mediaName, false), { gain: s.playbackGain })))) });
}
async function cleanup(args) {
  const selection = { projectId, ...args }, p = await call('voice_narration', 'cleanup-plan', selection);
  let modal;
  modal = openModal({ title: p.mode === 'permanent' ? 'Excluir áudios' : 'Remover do projeto', body: h('div', { class: 'pn' }, meta(p.consequence),
    h('div', { class: 'pn-row wrap' }, chip(plural(p.files.length, 'arquivo', 'arquivos'), '', { plain: true }), chip(`${bytes(p.physicalRecoverableBytes)} recuperável`, 'ok', { plain: true }), p.blocked.length ? chip(plural(p.blocked.length, 'protegido', 'protegidos'), 'warn', { plain: true }) : null),
    p.blocked.length ? h('details', {}, h('summary', {}, 'Por que alguns ficam'), ...p.blocked.map(b => meta(`${b.mediaName || b.id.slice(0, 12)} — ${b.reasons.join('; ')}`))) : null,
    p.files.length ? h('details', {}, h('summary', {}, 'Arquivos'), ...p.files.map(f => meta(`${f.mediaName} · ${bytes(f.bytes)}`, true))) : null, help(p.physicalBasis, 'Como o espaço é calculado')),
    footer: [h('button', { type: 'button', class: 'btn', onclick: () => modal.close() }, 'Cancelar'), button('Confirmar operação', async () => { const r = await call('voice_narration', 'cleanup', { ...selection, confirm: true, planToken: p.planToken }); selectedAssets.clear(); selectedNarrations.clear(); assetOffset = 0; modal.close(); await changedTimeline(); toast(`${plural(r.removed.length, 'item removido', 'itens removidos')} · ${bytes(r.physicalRecoveredBytes)} liberados${r.undoAvailable ? ' · dá para restaurar' : ''}`); if (r.errors?.length) toast(r.errors.map(e => e.message).join('; '), true); }, { disabled: !p.files.length && !p.generations.length, danger: p.mode === 'permanent', primary: p.mode !== 'permanent' })] });
}
async function changedTimeline() { await refreshMedias(); await reloadTimeline(); }
function narrationCard(n) {
  const active = ['running', 'queued'].includes(n.status), done = n.status === 'completed', info = audioInventory?.generations.find(g => g.id === n.id);
  const [label, tone, busy] = STATUS[n.status] || [n.status, ''];
  const voice = n.identity?.voiceName || (n.config.mode === 'custom' ? speakerName(n.config.speaker) : n.config.mode === 'design' ? 'Voz descrita' : 'Voz de referência');
  const menu = () => [
    done ? act('Avaliar esta voz', () => evaluate(n), { icon: 'star' }) : null,
    done ? act('Favoritar esta voz', () => call('voice_library', 'favorite', { projectId, narrationId: n.id, favorite: true }), { icon: 'star' }) : null,
    !active ? act(done ? 'Gerar de novo' : 'Retomar geração', () => call('voice_narration', 'resume', { projectId, narrationId: n.id }), { icon: 'refresh' }) : null,
    act(n.hiddenAt ? 'Mostrar na lista' : 'Ocultar da lista', () => call('voice_narration', n.hiddenAt ? 'unhide' : 'hide', { projectId, narrationIds: [n.id] }), { icon: n.hiddenAt ? 'eye' : 'eyeoff' }),
    { label: 'Detalhes técnicos', icon: 'insight', action: () => technicalDetails(n) }, '-',
    ['failed', 'cancelled', 'interrupted'].includes(n.status) ? { label: 'Liberar para exclusão', icon: 'unlock', action: () => confirmOperation('Liberar para exclusão', 'Não apaga nada agora. Permite excluir esta geração interrompida depois de conferir onde ela é usada.', () => call('voice_narration', 'discard', { projectId, narrationId: n.id, confirm: true })) } : null,
    act('Remover do projeto (dá para restaurar)', () => cleanup({ narrationIds: [n.id], mode: 'remove-project' }), { icon: 'x', disabled: active }),
    act('Excluir para sempre', () => cleanup({ narrationIds: [n.id], mode: 'permanent' }), { icon: 'trash', disabled: active })];
  return h('div', { class: `pn-card voice-card${n.hiddenAt ? ' is-muted' : ''}${selectedNarrations.has(n.id) ? ' is-active' : ''}`, 'data-narration': n.id },
    h('div', { class: 'pn-row' }, h('input', { type: 'checkbox', checked: selectedNarrations.has(n.id), title: 'Selecionar para comparar ou excluir', 'aria-label': `Selecionar ${n.title}`, onchange: e => { e.target.checked ? selectedNarrations.add(n.id) : selectedNarrations.delete(n.id); historySignature = ''; drawHistory(); } }),
      h('div', { class: 'pn-name grow', title: n.title }, n.title), n.preview ? chip('Prévia', '', { plain: true }) : null, chip(label, tone, { busy }), moreButton(menu)),
    h('div', { class: 'pn-meta' }, [voice, done ? clock(n.duration) : null, ago(n.createdAt), info?.usages.length ? 'em uso na timeline' : null].filter(Boolean).join(' · ')),
    n.error?.message ? h('blockquote', { class: 'pn-quote warn' }, n.error.message) : active ? meta(n.step || 'Preparando…', true) : null,
    fidelityLine(n),
    n.mediaName && done ? miniPlayer(mediaUrl(n.mediaName, false), { duration: n.duration, onended: () => heard.add(n.id) }) : null,
    h('div', { class: 'pn-actions' },
      active ? button('Cancelar', () => call('voice_narration', 'cancel', { projectId, narrationId: n.id })) : null,
      done ? button('Inserir na timeline', async () => { await call('voice_narration', 'insert', { projectId, narrationId: n.id, start: state.playhead, expectedRevision: state.timeline.revision }); await changedTimeline(); toast('Narração inserida na posição do cursor.'); }, { primary: true, title: 'Coloca o áudio na posição do cursor' }) : null,
      done ? button('Legendar', async () => { await call('voice_narration', 'align', { projectId, narrationId: n.id }); await changedTimeline(); }, { title: 'Transcreve a narração e cria as legendas sincronizadas' }) : null,
      !done && !active ? button('Retomar', () => call('voice_narration', 'resume', { projectId, narrationId: n.id })) : null),
    fold(`seg:${n.id}`, h('span', {}, `Trechos`, h('span', { class: 'pn-count' }, ` ${n.segments.filter(s => s.status === 'completed').length}/${n.segments.length}`)), ...n.segments.map((s, i) => {
      const f = s.result?.fidelity, bad = f?.checked && f.verdict !== 'exact';
      return h('div', { class: 'voice-segment' }, h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta grow' }, `${i + 1}. ${s.text}`), bad ? chip(f.verdict === 'close' ? 'Quase' : 'Diferente', f.verdict === 'close' ? 'warn' : 'danger', { plain: true }) : null),
        segmentFidelity(f),
        h('div', { class: 'pn-row' }, h('div', { class: 'grow' }, s.result ? miniPlayer(mediaUrl(s.result.mediaName, false), { duration: s.result.duration }) : meta(STATUS[s.status]?.[0] || 'Aguardando', true)), button('Refazer', () => regenerateSegment(n, s), { disabled: active, title: 'Editar o texto ou gerar outra tomada deste trecho' })));
    })));
}
function drawHistory() {
  if (!data || !historyEl) return;
  const size = id => audioInventory?.generations.find(g => g.id === id)?.bytes || 0;
  const all = data.narrations, hidden = all.filter(n => n.hiddenAt).length;
  const list = all.filter(n => showHidden || !n.hiddenAt).sort((a, b) => historySort === 'size' ? size(b.id) - size(a.id) : b.createdAt.localeCompare(a.createdAt));
  const sel = selectedNarrations.size;
  replace(historyEl,
    all.length > 1 || hidden ? h('div', { class: 'pn-row wrap' },
      sel ? [button(`Comparar (${sel})`, compare, { disabled: sel < 2, title: 'Ouvir as selecionadas no mesmo volume' }), button(`Excluir (${sel})`, () => cleanup({ narrationIds: [...selectedNarrations], mode: 'permanent' }), { danger: true })] : null,
      h('span', { class: 'grow' }),
      hidden ? check(`Ocultas (${hidden})`, showHidden, v => { showHidden = v; historySignature = ''; drawHistory(); }) : null,
      h('select', { style: { width: 'auto' }, 'aria-label': 'Ordenar', onchange: async e => { historySort = e.target.value; await load(); } }, h('option', { value: 'date', selected: historySort === 'date' }, 'Mais recentes'), h('option', { value: 'size', selected: historySort === 'size' }, 'Maiores'))) : null,
    list.length ? list.map(narrationCard) : h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhuma narração ainda')));
}

// ── minhas vozes (perfis) ──
function drawProfiles() {
  if (!data || !profilesEl) return;
  replace(profilesEl, data.presets.length ? data.presets.map(p => {
    const entry = data.entries.find(e => e.id === p.id && e.kind !== 'official'), personal = entry?.personal, favorite = personal?.favorite ?? p.favorite;
    const c = entry?.config || p;
    const args = Object.fromEntries(['modelId', 'language', 'locale', 'speaker', 'voiceId', 'cloneMode', 'instructions', 'seed', 'sampling'].filter(k => c[k] !== undefined).map(k => [k, c[k]])); args.voiceId = p.id;
    if (p.mode !== 'custom') delete args.speaker;
    const kind = p.mode === 'clone' ? 'A partir de um áudio' : p.mode === 'design' ? 'Voz descrita' : `Voz pronta · ${speakerName(p.speaker)}`;
    const score = personal?.review?.scores.naturalness;
    return h('div', { class: 'pn-card' }, h('div', { class: 'pn-row' }, h('div', { class: 'pn-name grow' }, `${favorite ? '★ ' : ''}${p.name}`), personal?.review?.approved ? chip('Aprovada', 'ok') : score ? chip(`Nota ${score}/5`, '', { plain: true }) : chip('Sem avaliação', '', { plain: true })),
      meta(`${kind} · ${modelOf(p.modelId) ? modelName(modelOf(p.modelId)) : p.modelId}`),
      personal?.review?.observedAccent ? meta(`Sotaque que você ouviu: ${personal.review.observedAccent}`, true) : null,
      h('div', { class: 'pn-actions' }, button('Usar', async () => { Object.assign(form, { ...p, text: form.text, voiceId: p.id, cloneMode: p.cloneMode || (p.referenceText ? 'icl' : 'x-vector'), seed: p.seed ?? '' }); fitForm(); await load(); drawGenerator(); generatorEl.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, { primary: true }), h('span', { class: 'spacer' }),
        moreButton([act(favorite ? 'Tirar das favoritas' : 'Favoritar', () => call('voice_library', 'favorite', { ...args, favorite: !favorite }), { icon: 'star' }), '-',
          { label: 'Excluir voz', icon: 'trash', action: () => confirmOperation('Excluir voz', 'Apaga a configuração e a cópia do áudio de referência. As narrações já geradas continuam no projeto.', () => call('voice_library', 'delete', { voiceId: p.id }), { confirm: 'Excluir', danger: true }) }])));
  }) : h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhuma voz salva'), 'Crie uma a partir de um áudio seu, ou salve um perfil em Ajustes avançados.'));
}

// ── motores e modelos ──
function drawModels() {
  if (!data || !modelsEl) return;
  const engines = data.providers || [{ id: 'qwen3-tts', label: 'Qwen3-TTS', runtime: data.runtime }];
  const about = { 'qwen3-tts': 'Vozes prontas em vários idiomas, voz descrita por texto e clonagem.', chatterbox: 'Feito para português do Brasil. Melhor com uma voz criada a partir de um áudio.' };
  const modelRow = m => h('div', { class: 'pn-row', 'data-voice-model': m.id }, h('div', { class: 'grow' }, h('div', { class: 'pn-meta', style: { color: 'var(--cs-text)' } }, modelName(m)), h('div', { class: 'pn-meta faint' }, bytes(m.installed ? m.bytes : m.downloadBytes))),
    m.installed ? chip('Instalado', 'ok') : h('button', { type: 'button', class: 'btn sm', onclick: () => installModel(m) }, 'Instalar'),
    m.installed ? moreButton([act('Verificar arquivos', async () => { const r = await call('voice_models', 'verify', { modelId: m.id }); toast(r.ok ? 'Arquivos íntegros.' : 'Arquivo corrompido: reinstale o modelo.', !r.ok); }, { icon: 'check' }), '-',
      { label: 'Excluir modelo', icon: 'trash', action: () => confirmOperation(`Excluir ${modelName(m)}`, 'Apaga este modelo do disco. Suas vozes, narrações e arquivos usados por outros modelos ficam.', () => call('voice_models', 'remove', { modelId: m.id, confirm: true }), { confirm: 'Excluir', danger: true }) }]) : null);
  replace(modelsEl,
    ...engines.map(p => h('div', { class: 'pn-card', 'data-voice-engine': p.id },
      h('div', { class: 'pn-row' }, h('div', { class: 'pn-name grow' }, p.label), p.runtime.installed ? chip('Motor instalado', 'ok') : chip('Não instalado', '', { plain: true })),
      meta(about[p.id] || ''), p.notice ? help(p.notice, 'O que foi medido neste motor') : null,
      h('div', { class: 'pn-actions' }, p.runtime.installed ? null : h('button', { type: 'button', class: 'btn sm primary', onclick: () => installEngine(p) }, `Instalar motor (${p.runtimePlan?.estimatedGB || '3–5'} GB)`), h('span', { class: 'spacer' }),
        p.runtime.installed ? moreButton([{ label: 'Reparar motor', icon: 'refresh', action: () => installEngine(p) }, '-', { label: 'Remover motor', icon: 'trash', action: () => confirmOperation(`Remover ${p.label}`, 'Apaga só o ambiente deste motor. Modelos baixados e narrações geradas ficam.', () => call('voice_models', 'remove-runtime', { provider: p.id, confirm: true }), { confirm: 'Remover', danger: true }) }]) : null),
      h('hr'), ...data.models.filter(m => (m.provider || 'qwen3-tts') === p.id).map(modelRow))),
    data.providerState?.workerPid ? h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta grow' }, 'Um modelo está carregado na memória.'), button('Liberar memória', () => call('voice_models', 'unload'))) : null,
    data.notice ? help(data.notice, 'Sobre as vozes geradas') : null);
}

// ── armazenamento ──
function drawStorage() {
  if (!audioInventory || !storageEl) return;
  const t = audioInventory.totals, age = h('input', { type: 'number', min: 0, value: 30, style: { width: '64px' }, 'aria-label': 'Idade mínima em dias' });
  const line = (label, value) => h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta grow' }, label), h('span', { class: 'pn-meta', style: { color: 'var(--cs-text)' } }, value));
  replace(storageEl,
    h('div', { class: 'pn-card' }, line('Modelos', bytes(data.storage?.modelUniqueBytes)), line('Motores', bytes(data.storage?.runtimeManagedBytes)), line('Narrações e trechos', bytes(t.finalAudio)), line('Prévias', bytes(t.previews)), line('Cache (dá para limpar)', `${bytes(t.removableCache)} de ${bytes(t.cache)}`), t.recovery ? line('Guardado para restaurar', bytes(t.recovery)) : null),
    ...audioInventory.warnings.map(w => h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, w))),
    h('div', { class: 'pn-actions' }, button('Limpar prévias sem uso', () => cleanup({ previewsOnly: true })), button('Limpar cache', () => cleanup({ cacheOnly: true })),
      moreButton(() => [act('Limpar prévias deste modelo', () => cleanup({ previewsOnly: true, modelId: form.modelId, ...(form.voiceId ? { voiceId: form.voiceId } : {}) })), act(`Limpar prévias com mais de ${Number(age.value) || 0} dias`, () => cleanup({ previewsOnly: true, olderThanDays: Number(age.value) })), '-', act(`Excluir arquivos selecionados (${selectedAssets.size})`, () => cleanup({ assetIds: [...selectedAssets] }), { icon: 'trash', disabled: !selectedAssets.size })])),
    h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta faint grow' }, 'Considerar “antigas” as prévias com mais de'), age, h('span', { class: 'pn-meta faint' }, 'dias')),
    fold('assets', h('span', {}, 'Arquivos', h('span', { class: 'pn-count' }, ` ${audioInventory.total}`)),
      meta('Trechos e versões de uma narração ficam protegidos: para apagá-los, exclua a narração inteira.', true),
      ...audioInventory.assets.map(a => h('div', { class: 'voice-segment' }, check(h('span', {}, a.mediaName, h('span', { class: 'pn-meta faint' }, ` · ${clock(a.duration)} · ${bytes(a.bytes)}${a.usages.length ? ' · em uso' : ''}`)), selectedAssets.has(a.id), v => { v ? selectedAssets.add(a.id) : selectedAssets.delete(a.id); }))),
      audioInventory.nextOffset !== null ? button('Mais arquivos', async () => { assetOffset = audioInventory.nextOffset; await load(); }) : null),
    ...audioInventory.trashed.filter(t => t.projectId === projectId).map(t => h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta grow' }, `${t.title} · removida ${ago(t.removedAt)}`), button('Restaurar', async () => { await call('voice_narration', 'restore', { projectId, narrationId: t.narrationId }); await changedTimeline(); }))),
    help(`${audioInventory.projectRootsChecked.length} locais de projeto conferidos. Arquivos iguais compartilhados entre modelos contam uma vez; remover do projeto (com restauração) não libera espaço até a exclusão definitiva.`, 'Como o espaço é contado'));
}

export function voicesTab() {
  if (!panel || projectId !== state.projectId) {
    projectId = state.projectId; data = null; assetOffset = 0; historySignature = ''; selectedNarrations.clear(); selectedAssets.clear(); openDetails.clear(); clearInterval(timer);
    statusEl = h('div', { class: 'pn', hidden: true }); generatorEl = h('div', { class: 'pn-card' }, meta('Carregando…', true)); historyEl = h('div', { class: 'pn-section' }); modelsEl = h('div', { class: 'pn-section' }); profilesEl = h('div', { class: 'pn-section' }); storageEl = h('div', { class: 'pn-section' });
    const section = (title, body, open) => h('details', { class: 'pn-section', open }, h('summary', {}, title), body);
    modelsSection = section('Motores e modelos', modelsEl);
    panel = h('div', { class: 'pn voice-studio' },
      h('div', { class: 'pn-head' }, h('b', {}, 'Vozes IA'),
        hint('Escreva o roteiro, escolha a voz e gere. O app confere cada trecho contra o texto e refaz quando a fala sai diferente; frases longas são divididas em trechos, que você pode refazer um a um. Tudo roda neste computador.'),
        h('button', { type: 'button', class: 'btn sm icon', title: 'Atualizar', 'aria-label': 'Atualizar', html: icon('refresh', 14), onclick: e => run(e.currentTarget, async () => {}) })),
      statusEl,
      h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Nova narração'), generatorEl),
      h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Narrações'), historyEl),
      section('Minhas vozes', profilesEl), modelsSection, section('Armazenamento', storageEl));
    load();
    timer = setInterval(() => { if (panel.isConnected && (data?.installation?.status === 'running' || data?.narrations?.some(n => ['running', 'queued'].includes(n.status)))) load(); }, 2000);
  }
  if (panel.isConnected === false && data) load();
  return panel;
}
