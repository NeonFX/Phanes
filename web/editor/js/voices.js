// Voice Studio uses exactly the same validated domain operations as MCP.
import { state, h, api, toast, mediaUrl, refreshMedias, reloadTimeline, uploadFiles } from './store.js';
import { openModal } from './ui.js';

let panel, projectId, data, statusEl, historyEl, modelsEl, profilesEl, timer, storageEl, audioInventory;
let favoritesOnly = false, showHidden = false, historySort = 'date', assetOffset = 0;
let submitting = '', trackedJobId = null;
const selectedNarrations = new Set(), selectedAssets = new Set(), heard = new Set();
let form = { modelId: '0.6B-CustomVoice', language: 'Portuguese', speaker: 'Ryan', cloneMode: 'icl', instructions: '', text: '', device: 'cuda', seed: '', voiceId: '', name: 'Minha voz', referenceText: '', mediaName: '', authorized: false, temperature: '', top_p: '', top_k: '' };
const bytes = n => n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${((n || 0) / 1e6).toFixed(2)} MB`;
const note = text => h('div', { class: 'note' }, text);
const call = (tool, action, args = {}) => api('/voice', { json: { tool, action, ...args } });
const button = (label, fn, disabled = false) => h('button', { class: 'btn sm', disabled, onclick: async e => { const el = e.currentTarget; el.disabled = true; try { await fn(); await load(); } catch (err) { toast(err.message, true); } finally { el.disabled = false; } } }, label);
const replace = (el, ...children) => el.replaceChildren(...children.flat(Infinity).filter(Boolean));
const input = (key, label, type = 'text') => h('label', { class: 'voice-field' }, label, h('input', { class: 'field', type, value: form[key], oninput: e => { form[key] = e.target.value; } }));
const textarea = (key, label, placeholder, rows = 3) => h('label', { class: 'voice-field' }, label, h('textarea', { class: 'field', rows, value: form[key], placeholder, oninput: e => { form[key] = e.target.value; } }));
function select(key, label, values, change) {
  return h('label', { class: 'voice-field' }, label, h('select', { class: 'field', onchange: e => { form[key] = e.target.value; change?.(); } }, values.map(v => h('option', { value: v.id ?? v, selected: (v.id ?? v) === form[key] }, v.name ?? v))));
}
function configuration() {
  const mode = data?.models.find(m => m.id === form.modelId)?.mode || (form.modelId.endsWith('Base') ? 'clone' : form.modelId.endsWith('VoiceDesign') ? 'design' : 'custom');
  return { modelId: form.modelId, language: form.language, ...(form.language === 'Portuguese' ? { locale: 'pt-BR' } : {}), ...(mode === 'custom' ? { speaker: form.speaker } : {}), ...(mode === 'clone' ? { cloneMode: form.cloneMode } : { instructions: form.instructions }), device: form.device, ...(form.voiceId ? { voiceId: form.voiceId } : {}), ...(form.seed !== '' ? { seed: Number(form.seed) } : {}), sampling: Object.fromEntries(['temperature', 'top_p', 'top_k'].filter(k => form[k] !== '').map(k => [k, Number(form[k])])) };
}
async function submit(preview) {
  submitting = preview ? 'Submetendo prévia…' : 'Submetendo narração…'; drawStatus();
  try { const r = await call('voice_narration', preview ? 'preview' : 'generate', { projectId, ...configuration(), ...(preview ? {} : { text: form.text }) }); trackedJobId = r.job.id; await load(); }
  finally { submitting = ''; drawStatus(); }
}
async function load() {
  const pid = projectId;
  try {
    const [result, inventory] = await Promise.all([api(`/voice?project=${encodeURIComponent(pid)}&language=${encodeURIComponent(form.language)}&cloneMode=${encodeURIComponent(form.cloneMode)}`), call('voice_narration', 'assets', { projectId: pid, sort: historySort, offset: assetOffset })]);
    if (projectId !== pid) return;
    const oldAssets = (data?.narrations || []).filter(n => n.status === 'completed').map(n => `${n.id}/${n.version}`).join(',');
    const playing = [...(historyEl?.querySelectorAll('audio') || [])].some(a => !a.paused);
    data = result; audioInventory = inventory; drawStatus(); drawModels(); drawProfiles(); drawStorage();
    if (!playing || (data.narrations || []).filter(n => n.status === 'completed').map(n => `${n.id}/${n.version}`).join(',') !== oldAssets) drawHistory();
    if ((data.narrations || []).filter(n => n.status === 'completed').map(n => `${n.id}/${n.version}`).join(',') !== oldAssets) await refreshMedias();
  } catch (err) { statusEl?.replaceChildren(note(err.message)); }
}
function confirmOperation(title, description, run) {
  let modal;
  modal = openModal({ title, body: h('div', {}, note(description)), footer: h('div', { class: 'voice-actions' }, h('button', { class: 'btn', onclick: () => modal.close() }, 'Cancelar'), button('Confirmar', async () => { await run(); modal.close(); })) });
}
function drawStatus() {
  if (!data || !statusEl) return;
  const i = data.installation;
  replace(statusEl, note(data.notice), note(`Runtime: ${data.runtime.installed ? 'instalado' : 'opcional, ainda não instalado'} · ${data.providerState?.workerPid ? 'worker ativo' : 'memória do worker liberada'}`),
    submitting ? note(submitting) : null,
    i ? note(`${i.kind}: ${i.status}${i.status === 'running' && i.kind === 'model-install' && Number.isFinite(i.bytes) && i.totalBytes > 0 ? ` · ${bytes(i.bytes)} / ${bytes(i.totalBytes)} (${Math.floor(i.bytes / i.totalBytes * 100)}%)` : ''} — ${i.status === 'completed' ? 'Concluído; etapa final confirmada' : i.error?.message || i.step || i.file || ''}`) : null);
  const job = data.narrations?.find(n => n.id === trackedJobId) || data.narrations?.find(n => ['running', 'queued'].includes(n.status));
  if (job) {
    const completed = job.segments.filter(s => s.status === 'completed').length;
    statusEl.append(note(`${job.title} · job ${job.id} · ${job.status} · ${completed}/${job.segments.length} segmentos prontos`), note(job.error?.message || job.step || 'Preparando'));
    if (['running', 'queued'].includes(job.status)) statusEl.append(button('Cancelar geração atual', () => call('voice_narration', 'cancel', { projectId, narrationId: job.id })));
  }
  if (i?.status === 'running') statusEl.append(button('Cancelar instalação', () => call('voice_models', 'cancel-install')));
}
function drawModels() {
  if (!data || !modelsEl) return;
  modelsEl.replaceChildren(note('Pesos e Python/PyTorch ficam fora do instalador, em armazenamento local persistente. Cada download exige confirmação.'),
    h('div', { class: 'voice-actions' }, button(data.runtime.installed ? 'Reparar runtime' : 'Instalar runtime opcional', () => confirmOperation('Instalar runtime Qwen3-TTS', 'Ambiente Python isolado, PyTorch/torchaudio 2.9.1 e qwen-tts 0.1.1. Fontes: PyPI e download.pytorch.org. Download estimado de 3–5 GB; dependências e licenças registradas no recibo. Nenhum áudio é enviado.', () => call('voice_models', 'setup-runtime', { confirm: true, device: form.device }))), button('Remover runtime', () => confirmOperation('Remover runtime opcional', 'Remove somente o ambiente Qwen/PyTorch. Os modelos e áudios gerados são preservados.', () => call('voice_models', 'remove-runtime', { confirm: true })), !data.runtime.installed), button('Descarregar', () => call('voice_models', 'unload'))),
    ...data.models.map(m => h('div', { class: 'voice-card' }, h('b', {}, `${m.id} · ${m.installed ? 'Instalado' : 'Opcional'}`), note(`${m.mode} · ${bytes(m.bytes)} · Apache-2.0 · revisão ${m.revision.slice(0, 10)}`), h('a', { href: m.source, target: '_blank', rel: 'noopener' }, 'Fonte oficial'),
      h('div', { class: 'voice-actions' }, button(m.installed ? 'Verificar integridade' : 'Instalar', async () => {
        if (m.installed) { const r = await call('voice_models', 'verify', { modelId: m.id }); toast(r.ok ? 'Integridade confirmada' : 'Falha de integridade', !r.ok); }
        else confirmOperation(`Instalar ${m.id}`, `${bytes(m.downloadBytes)} a baixar (${bytes(m.bytes)} lógicos). Origem oficial: ${m.source}. Licença Apache-2.0. Revisão ${m.revision}. Tokenizer compartilhado por hash.`, () => call('voice_models', 'install', { modelId: m.id, confirm: true }));
      }), button('Excluir modelo', () => confirmOperation(`Excluir ${m.id}`, 'Remove este checkpoint e arquivos sem uso. Preserva vozes, áudios e arquivos compartilhados por outros checkpoints.', () => call('voice_models', 'remove', { modelId: m.id, confirm: true })), !m.installed)))));
}
function drawProfiles() {
  if (!data || !profilesEl) return;
  replace(profilesEl, note('Perfis guardam configurações e referências; suas avaliações pertencem ao checkpoint, revisão e idioma selecionado.'), ...data.presets.map(p => {
    const entry = data.entries.find(e => e.id === p.id && e.kind !== 'official'), personal = entry?.personal, favorite = personal?.favorite ?? p.favorite;
    const c = entry?.config || p;
    const args = Object.fromEntries(['modelId', 'language', 'locale', 'speaker', 'voiceId', 'cloneMode', 'instructions', 'seed', 'sampling'].filter(k => c[k] !== undefined).map(k => [k, c[k]])); args.voiceId = p.id;
    if (p.mode !== 'custom') delete args.speaker;
    return h('div', { class: 'voice-card' }, h('b', {}, (favorite ? '★ ' : '') + p.name), note(p.modelId + ' · ' + (p.mode === 'clone' ? 'Clonagem com referência autorizada' : p.mode === 'design' ? 'Voz descrita · identidade variável' : 'Preset de speaker oficial')), note('Idioma nativo: ' + (entry?.nativeLanguage || 'não estabelecido') + ' · geração: ' + (personal?.locale || p.language) + ' · ' + (personal?.evaluationState || 'Ainda não avaliada')), p.mode === 'clone' ? note('Modo da avaliação: ' + (personal?.cloneMode === 'x-vector' ? 'X-vector' : 'ICL')) : null, note('Naturalidade pessoal: ' + (personal?.review?.scores.naturalness || 'sem nota') + ' · sotaque observado: ' + (personal?.review?.observedAccent || 'não avaliado')), personal?.review ? note('Avaliação pessoal em ' + personal.review.at + ' · revisão ' + personal.revision.slice(0, 10)) : null,
      note('Perfil salvo é uma configuração. A execução só é validada após um WAV com recibo do worker; semelhança vocal depende da sua escuta.'),
      h('div', { class: 'voice-actions' }, button('Usar', async () => { Object.assign(form, { ...p, voiceId: p.id, cloneMode: p.cloneMode || (p.referenceText ? 'icl' : 'x-vector'), seed: p.seed ?? '' }); await load(); drawGenerator(); }), button(favorite ? 'Desfavoritar perfil neste idioma' : 'Favoritar perfil neste idioma', () => call('voice_library', 'favorite', { ...args, favorite: !favorite })), button('Excluir perfil', () => confirmOperation('Excluir perfil de voz', 'Remove a configuração e a cópia privada da referência. Os WAVs gerados continuam disponíveis.', () => call('voice_library', 'delete', { voiceId: p.id })))));
  }));
}
async function changedTimeline() { await refreshMedias(); await reloadTimeline(); }
let generatorEl;
function checkbox(label, checked, onChange) {
  return h('label', { class: 'voice-check' }, h('input', { type: 'checkbox', checked, onchange: e => onChange(e.target.checked) }), label);
}
function sampleAudio(n, name, gain = 1) {
  return h('audio', { controls: true, preload: 'none', src: mediaUrl(name, false), style: { width: '100%' }, volume: gain,
    onplay: e => { document.querySelectorAll('.voice-studio audio, .modal audio').forEach(a => { if (a !== e.target) a.pause(); }); },
    onended: () => heard.add(n.id) });
}
function evaluate(n) {
  const entry = n.personal;
  const labels = { naturalness: 'Naturalidade', pronunciation: 'Pronúncia', brazilianAccent: 'Sotaque brasileiro', expressiveness: 'Expressividade', consistency: 'Consistência', narrationFitness: 'Adequação para narração' };
  const scores = {}, current = entry?.review;
  const fields = Object.entries(labels).map(([key, label]) => { const el = h('select', { class: 'field' }, h('option', { value: '' }, 'Sem nota'), ...[1, 2, 3, 4, 5].map(v => h('option', { value: v, selected: current?.scores[key] === v }, `${v}/5`))); scores[key] = el; return h('label', { class: 'voice-field' }, label, el); });
  const accent = h('input', { class: 'field', value: current?.observedAccent || '', placeholder: 'Sotaque que você ouviu, sem inferir origem' });
  const notes = h('textarea', { class: 'field', rows: 3, value: current?.notes || '', placeholder: 'Observações pessoais sobre esta amostra' });
  let listened = heard.has(n.id), approved = current?.approved || false, modal;
  modal = openModal({ title: 'Avaliação pessoal da voz', body: h('div', {}, note(`${n.config.modelId} · revisão ${n.config.revision.slice(0, 10)} · ${n.identity?.label || n.config.mode} · ${n.config.locale || n.config.language}`), note('Avalie apenas o que ouviu. A nota pertence a esta voz, idioma e configuração; não é certificação oficial.'), sampleAudio(n, n.mediaName), ...fields, accent, notes,
    checkbox('Ouvi esta amostra e estas são minhas avaliações', listened, v => { listened = v; }), checkbox('Aprovo esta voz para narração neste idioma', approved, v => { approved = v; })),
    footer: button('Salvar avaliação', async () => { if (!listened) throw new Error('Confirme que ouviu a amostra.'); await call('voice_library', 'evaluate', { projectId, narrationId: n.id, listened, approved, observedAccent: accent.value, notes: notes.value, scores: Object.fromEntries(Object.entries(scores).filter(([, e]) => e.value).map(([k, e]) => [k, +e.value])) }); modal.close(); drawGenerator(); }) });
}
async function compare() {
  const result = await call('voice_narration', 'compare', { projectId, narrationIds: [...selectedNarrations] });
  openModal({ title: 'Comparar vozes · volume equivalente', body: h('div', {}, note(result.notice), note(`Alvo de reprodução: ${result.targetLufs.toFixed(1)} LUFS${result.sameText ? ' · mesmo texto' : ' · textos diferentes; prefira a prévia padronizada'}`), ...result.samples.map(s => h('div', { class: 'voice-card' }, h('b', {}, `${s.identity?.label || (s.config.modelId + ' · identidade sem recibo')}`), note(`${s.integratedLufs.toFixed(1)} LUFS original · ganho de reprodução ${s.playbackGain.toFixed(3)}`), sampleAudio({ id: s.narrationId }, s.mediaName, s.playbackGain)))) });
}
async function cleanup(args) {
  const selection = { projectId, ...args }, p = await call('voice_narration', 'cleanup-plan', selection);
  let modal;
  modal = openModal({ title: p.mode === 'permanent' ? 'Excluir permanentemente os áudios' : 'Remover do projeto', body: h('div', {}, note(p.consequence), note(`${p.files.length} arquivos elegíveis · lógico ${bytes(p.logicalBytes)} · recuperável ${bytes(p.physicalRecoverableBytes)}`), note(p.physicalBasis), ...p.blocked.map(b => note(`Protegido: ${b.mediaName || b.id.slice(0, 12)} — ${b.reasons.join('; ')}`)), ...p.files.map(f => note(`${f.kind} · ${f.mediaName} · ${bytes(f.bytes)}`))),
    footer: button('Confirmar operação', async () => { const r = await call('voice_narration', 'cleanup', { ...selection, confirm: true, planToken: p.planToken }); selectedAssets.clear(); selectedNarrations.clear(); assetOffset = 0; modal.close(); await changedTimeline(); toast(`Removidos: ${r.removed.length}. remoção lógica: ${bytes(r.logicalUnlinkedBytes)} · estimativa física: ${bytes(r.physicalRecoveredBytes)} · variação livre do volume: ${r.observedVolumeFreeDeltaBytes === null ? 'não medida' : bytes(r.observedVolumeFreeDeltaBytes)}${r.undoAvailable ? ' · restauração disponível' : ''}`); if (r.errors?.length) toast(r.errors.map(e => e.message).join('; '), true); }, !p.files.length && !p.generations.length) });
}
function drawHistory() {
  if (!data || !historyEl) return;
  const list = data.narrations.filter(n => showHidden || !n.hiddenAt).sort((a, b) => historySort === 'size' ? (audioInventory?.generations.find(g => g.id === b.id)?.bytes || 0) - (audioInventory?.generations.find(g => g.id === a.id)?.bytes || 0) : b.createdAt.localeCompare(a.createdAt));
  replace(historyEl, h('div', { class: 'voice-actions' }, checkbox('Mostrar ocultos', showHidden, v => { showHidden = v; drawHistory(); }), h('select', { class: 'field', onchange: async e => { historySort = e.target.value; await load(); } }, h('option', { value: 'date', selected: historySort === 'date' }, 'Mais recentes'), h('option', { value: 'size', selected: historySort === 'size' }, 'Maior tamanho')), button('Comparar selecionadas', compare), button('Excluir selecionadas', () => cleanup({ narrationIds: [...selectedNarrations], mode: 'permanent' }))),
    ...list.map(n => {
      const active = ['running', 'queued'].includes(n.status), meta = audioInventory?.generations.find(g => g.id === n.id);
      return h('div', { class: 'voice-card', 'data-narration': n.id }, checkbox(`${n.title} · ${n.preview ? 'Prévia' : 'Narração final'} · ${n.status}`, selectedNarrations.has(n.id), v => { v ? selectedNarrations.add(n.id) : selectedNarrations.delete(n.id); }),
        note(`${n.identity?.label || `${n.config.modelId} · identidade sem recibo`} · ${n.duration?.toFixed(2) || '—'} s · ${bytes(meta?.bytes)} · ${new Date(n.createdAt).toLocaleString()}`), note(`Job ${n.id} · versão ${n.version}${n.generationId ? ` · geração ${n.generationId}` : ''} · revisão ${n.config.revision.slice(0, 10)}`), n.identity?.verified ? note(`${n.identity.sdkMethod} · parâmetros verificados${n.identity.allCached ? ' · WAV reutilizado de execução anterior comprovada' : ''}; fidelidade perceptiva ainda exige escuta.`) : note('Execução sem recibo ou ainda não concluída. Não comprova clonagem funcional.'), note(meta?.usages.length ? `Em uso: ${meta.usages.join('; ')}` : 'Sem uso externo identificado; a exclusão fará nova verificação.'), note(n.error?.message || n.step || ''),
        n.mediaName ? sampleAudio(n, n.mediaName) : null,
        h('div', { class: 'voice-actions' }, button(n.hiddenAt ? 'Restaurar histórico' : 'Ocultar do histórico', () => call('voice_narration', n.hiddenAt ? 'unhide' : 'hide', { projectId, narrationIds: [n.id] })), button('Avaliar após ouvir', () => evaluate(n), n.status !== 'completed'), button('Favoritar esta voz', () => call('voice_library', 'favorite', { projectId, narrationId: n.id, favorite: true })),
          active ? button('Cancelar', () => call('voice_narration', 'cancel', { projectId, narrationId: n.id })) : button('Retomar / regenerar prévia', () => call('voice_narration', 'resume', { projectId, narrationId: n.id })),
          button('+ No playhead', async () => { await call('voice_narration', 'insert', { projectId, narrationId: n.id, start: state.playhead, expectedRevision: state.timeline.revision }); await changedTimeline(); }, n.status !== 'completed'),
          button('Alinhar e legendar', async () => { await call('voice_narration', 'align', { projectId, narrationId: n.id }); await changedTimeline(); }, n.status !== 'completed'),
          ['failed', 'cancelled', 'interrupted'].includes(n.status) ? button('Marcar job como descartável', () => confirmOperation('Encerrar proteção da retomada', 'Não apaga arquivos. Permite solicitar a exclusão desta geração interrompida após conferir suas referências.', () => call('voice_narration', 'discard', { projectId, narrationId: n.id, confirm: true }))) : null, button('Remover do projeto (reversível)', () => cleanup({ narrationIds: [n.id], mode: 'remove-project' }), active), button('Excluir permanentemente', () => cleanup({ narrationIds: [n.id], mode: 'permanent' }), active)),
        h('details', {}, h('summary', {}, `${n.segments.length} segmentos`), ...n.segments.map((s, i) => h('div', { class: 'voice-segment' }, note(`${i + 1}. ${s.text}`), s.result ? sampleAudio(n, s.result.mediaName) : note(s.status), s.result ? note(`${s.result.duration.toFixed(2)} s · ${bytes(s.result.bytes)}${s.result.cached ? ' · reutilizado do cache' : ''}`) : null,
          s.result ? h('details', {}, h('summary', {}, 'Recibo do worker · parâmetros efetivos'), h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, JSON.stringify({ execution: s.result.execution || { verified: false, reason: 'Geração sem recibo; não comprova origem vocal' }, usage: s.result.usage || null }, null, 2))) : null,
          button('Editar e regenerar trecho', () => { const text = h('textarea', { class: 'field', rows: 4, value: s.text }); let modal; modal = openModal({ title: 'Regenerar segmento', body: h('div', {}, text, note('Este trecho será substituído; sincronizações dependentes precisarão de revisão.')), footer: button('Regenerar', async () => { await call('voice_narration', 'regenerate', { projectId, narrationId: n.id, changes: [{ segmentId: s.id, text: text.value, fresh: true }] }); modal.close(); }) }); }, active)))));
    }));
}
function drawStorage() {
  if (!audioInventory || !storageEl) return;
  const t = audioInventory.totals, age = h('input', { type: 'number', min: 0, value: 30, class: 'field', 'aria-label': 'Idade mínima em dias' });
  replace(storageEl, note(`Modelos: ${bytes(data.storage?.modelUniqueBytes)} únicos · runtime: ${bytes(data.storage?.runtimeManagedBytes)} · áudios finais/segmentos/versões: ${bytes(t.finalAudio)} · prévias: ${bytes(t.previews)} · cache: ${bytes(t.cache)} · cache removível: ${bytes(t.removableCache)} · restauração: ${bytes(t.recovery)}`), note(`Áudio lógico: ${bytes(t.logicalBytes)}. Hardlinks são considerados no plano; a remoção reversível não libera espaço. ${audioInventory.projectRootsChecked.length} locais de projetos verificados.`), ...audioInventory.warnings.map(note),
    h('div', { class: 'voice-actions' }, button('Limpar prévias sem uso', () => cleanup({ previewsOnly: true })), button('Limpar prévias deste modelo/perfil', () => cleanup({ previewsOnly: true, modelId: form.modelId, ...(form.voiceId ? { voiceId: form.voiceId } : {}) })), age, button('Limpar prévias antigas', () => cleanup({ previewsOnly: true, olderThanDays: Number(age.value) })), button('Limpar cache sem referências', () => cleanup({ cacheOnly: true })), button('Excluir arquivos selecionados', () => cleanup({ assetIds: [...selectedAssets] }))),
    note(`Arquivos ${audioInventory.offset + 1}–${Math.min(audioInventory.offset + audioInventory.assets.length, audioInventory.total)} de ${audioInventory.total}. Segmentos e versões pertencentes a narrações são protegidos; remova a geração completa quando estiver sem uso.`),
    ...audioInventory.assets.map(a => h('div', { class: 'voice-segment' }, checkbox(`${a.kind} · ${a.mediaName}`, selectedAssets.has(a.id), v => { v ? selectedAssets.add(a.id) : selectedAssets.delete(a.id); }), note(`${a.modelId || 'modelo registrado no histórico'} · ${a.duration?.toFixed(2) || '—'} s · ${bytes(a.bytes)} · ${a.createdAt || 'data não disponível'} · ${a.links} link(s)`), note(a.usages.length ? `Protegido: ${a.usages.join('; ')}` : 'Sem referências externas identificadas'))),
    audioInventory.nextOffset !== null ? button('Próximos arquivos', async () => { assetOffset = audioInventory.nextOffset; await load(); }) : null,
    ...audioInventory.trashed.filter(t => t.projectId === projectId).map(t => h('div', {}, note(`${t.title} · removido do projeto em ${t.removedAt}`), button('Restaurar geração e áudios', async () => { await call('voice_narration', 'restore', { projectId, narrationId: t.narrationId }); await changedTimeline(); }))));
}
function drawGenerator() {
  if (!generatorEl) return;
  const m = data?.models.find(x => x.id === form.modelId) || { mode: 'custom', instructions: false };
  const options = (data?.entries || []).filter(e => e.config.modelId === form.modelId && e.kind === 'official' && (!favoritesOnly || e.personal.favorite));
  const current = options.find(e => e.id === form.speaker);
  const quality = e => `${e.personal.favorite ? '★ ' : ''}${e.id} · nativo: ${e.nativeLanguage} · português compatível · ${e.personal.review?.scores.naturalness ? `naturalidade ${e.personal.review.scores.naturalness}/5 pessoal` : 'sem avaliação pessoal'}`;
  if (!m.instructions) form.instructions = '';
  replace(generatorEl,
    select('modelId', 'Checkpoint', (data?.models || [{ id: form.modelId }]).map(x => ({ id: x.id, name: `${x.family || '0.6B'} ${x.mode || 'custom'}${x.installed ? ' · instalado' : ' · requer download'}` })), () => { form.voiceId = ''; drawGenerator(); }),
    select('language', 'Idioma de geração', (data?.languages || ['Portuguese']).map(id => ({ id, name: id === 'Portuguese' ? 'Português brasileiro · pt-BR (modelo: Portuguese)' : id })), async () => { await load(); drawGenerator(); }),
    note(data?.distinction || 'Escolha e avalie uma amostra antes de gerar uma narração longa.'),
    m.mode === 'custom' ? h('div', {}, checkbox('Somente favoritas (desmarque para ver todas)', favoritesOnly, v => { favoritesOnly = v; drawGenerator(); }), select('speaker', 'Speaker oficial · ordem baseada em avaliações pessoais', options.map(e => ({ id: e.id, name: quality(e) })), () => { form.voiceId = ''; drawGenerator(); }),
      current ? h('div', {}, note(`${current.personal.evaluationState} · sotaque observado: ${current.personal.review?.observedAccent || 'não avaliado'} · revisão ${current.config.revision.slice(0, 10)}`), current.personal.review ? note(`Fonte: avaliação pessoal em ${current.personal.review.at}; idioma ${current.personal.locale}. ${current.personal.review.notes}`) : null, current.personal.review && (current.personal.review.scores.naturalness <= 2 || current.personal.review.scores.narrationFitness <= 2) ? note('Sua avaliação pessoal desta voz foi baixa. Compare outra prévia antes de produzir uma narração longa.') : null, button(current.personal.favorite ? 'Desfavoritar configuração' : 'Favoritar configuração', async () => { await call('voice_library', 'favorite', { ...configuration(), favorite: !current.personal.favorite }); await load(); drawGenerator(); })) : note('Nenhuma favorita neste checkpoint/idioma; todas as vozes continuam disponíveis ao desmarcar o filtro.'), h('a', { href: data?.source, target: '_blank', rel: 'noopener' }, 'Metadados oficiais dos speakers'), note(data?.recommendationPolicy)) : null,
    m.instructions ? textarea('instructions', m.mode === 'design' ? 'Descrição da voz' : 'Estilo e emoção', 'Voz adulta brasileira, natural, tom conversacional, boa dicção…') : null,
    m.mode === 'design' ? h('div', {}, h('label', { class: 'voice-field' }, 'Começar com uma descrição brasileira', h('select', { class: 'field', onchange: e => { const p = data.designStarters.find(p => p.id === e.target.value); if (p) { form.instructions = p.instructions; drawGenerator(); } } }, h('option', { value: '' }, 'Escolha um estilo para editar'), ...data.designStarters.map(p => h('option', { value: p.id }, p.name)))), note('Descrições enviadas ao modelo, editáveis. Não são novos modelos e não garantem sotaque ou identidade.')) : null,
    m.mode === 'clone' ? h('div', {}, select('voiceId', 'Referência autorizada', [{ id: '', name: 'Selecione um perfil' }, ...(data?.presets || []).filter(p => p.mode === 'clone').map(p => ({ id: p.id, name: p.name }))], () => { const p = data.presets.find(p => p.id === form.voiceId); form.cloneMode = p?.cloneMode || (p?.referenceText ? 'icl' : 'x-vector'); drawGenerator(); }), select('cloneMode', 'Modo de clonagem', [{ id: 'icl', name: 'ICL · referência + transcrição exata' }, { id: 'x-vector', name: 'X-vector · apenas embedding vocal' }], async () => { await load(); drawGenerator(); }), note(form.cloneMode === 'icl' ? 'ICL condiciona o modelo pelo áudio e pela transcrição da referência. Revise a correspondência exata; não use texto aproximado.' : 'X-vector utiliza o embedding vocal. Não usa a transcrição nem os códigos de fala como contexto e pode perder fidelidade.'), note('Base usa exclusivamente a referência selecionada. Não existe fallback para Ryan ou outro speaker.')) : null,
    textarea('text', 'Texto da narração', 'Cole o roteiro. As frases serão geradas como segmentos retomáveis.', 7),
    select('device', 'Processamento', [{ id: 'cuda', name: 'GPU CUDA · SDPA' }, { id: 'cpu', name: 'CPU · pode ser muito lento' }]),
    h('details', {}, h('summary', {}, 'Amostragem e seed'), input('seed', 'Seed (opcional)', 'number'), input('temperature', 'Temperature (0,1–2)', 'number'), input('top_p', 'Top P (0,05–1)', 'number'), input('top_k', 'Top K (1–200)', 'number'), note('Parâmetros de amostragem não garantem identidade idêntica nem velocidade exata. Ritmo e sotaque dependem do modelo.')),
    h('details', {}, h('summary', {}, 'Frase de prévia padronizada'), h('label', { class: 'voice-field' }, 'Texto usado para comparar todas as vozes (até 420 caracteres)', h('textarea', { class: 'field', rows: 3, maxLength: 420, value: data?.settings.previewText || '', onchange: async e => { await call('voice_library', 'settings', { previewText: e.target.value }); await load(); } })), note('A prévia usa esta frase, independentemente do roteiro. Alterá-la muda a chave de cache.')),
    h('div', { class: 'voice-actions' }, button('Gerar prévia padronizada', () => submit(true), !!submitting), button('Gerar narração', () => submit(false), !!submitting)),
    note('Os WAVs originais são salvos automaticamente como assets. Ouça no histórico antes de inserir. Use a aba Mídia para edição e os controles de áudio existentes para fades e volume.'),
    h('details', {}, h('summary', {}, 'Salvar perfil de voz'), input('name', 'Nome do perfil'),
      m.mode === 'clone' ? h('div', {}, select('mediaName', 'Áudio de referência importado (2–60 s)', [{ id: '', name: 'Selecione um áudio' }, ...state.medias.filter(x => x.audio).map(x => ({ id: x.name, name: `${x.displayName || x.name} · ${x.duration.toFixed(1)} s · ${x.sampleRate || '?'} Hz` }))]),
        h('label', { class: 'voice-field' }, 'Importar referência local', h('input', { type: 'file', accept: 'audio/*', onchange: async e => { await uploadFiles(e.target.files); drawGenerator(); } })),
        button('Auxiliar transcrição com Whisper', async () => { const r = await call('voice_library', 'transcribe-reference', { projectId, mediaName: form.mediaName }); form.referenceText = (r.segments || []).map(s => s.text).join(' '); drawGenerator(); }), textarea('referenceText', 'Transcrição revisada da referência', 'Confira cada palavra antes de salvar.'),
        h('label', { class: 'voice-field' }, h('input', { type: 'checkbox', checked: form.authorized, onchange: e => { form.authorized = e.target.checked; } }), 'Esta voz é minha ou tenho autorização da pessoa para este uso. A referência será armazenada localmente e excluída dos pacotes por padrão.')) : null,
      button('Salvar perfil reutilizável', async () => { const args = { projectId, ...configuration(), name: form.name, ...(m.mode === 'clone' ? { voiceId: undefined, authorized: form.authorized, mediaName: form.mediaName, referenceText: form.referenceText } : {}) }; const r = await call('voice_library', 'save', args); form.voiceId = r.voice.id; await load(); drawGenerator(); toast('Perfil salvo e selecionado. Gere e ouça uma prévia para validar a execução.'); })));
}
export function voicesTab() {
  if (!panel || projectId !== state.projectId) {
    projectId = state.projectId; data = null; assetOffset = 0; selectedNarrations.clear(); selectedAssets.clear(); clearInterval(timer);
    statusEl = h('div', {}, note('Carregando Voice Studio…')); generatorEl = h('div'); historyEl = h('div'); modelsEl = h('div'); profilesEl = h('div'); storageEl = h('div');
    panel = h('div', { class: 'voice-studio' }, h('div', { class: 'lib-head' }, h('b', {}, 'Vozes IA'), button('Atualizar', load)), statusEl,
      h('details', { open: true }, h('summary', {}, 'Gerar voz'), generatorEl), h('details', { open: true }, h('summary', {}, 'Histórico e segmentos'), historyEl), h('details', {}, h('summary', {}, 'Áudios e armazenamento'), storageEl), h('details', {}, h('summary', {}, 'Biblioteca de perfis'), profilesEl), h('details', {}, h('summary', {}, 'Modelos e runtime opcionais'), modelsEl));
    load().then(drawGenerator);
    timer = setInterval(() => { if (panel.isConnected && (data?.installation?.status === 'running' || data?.narrations?.some(n => ['running', 'queued'].includes(n.status)))) load(); }, 2000);
  }
  if (panel.isConnected === false && data) load();
  return panel;
}
