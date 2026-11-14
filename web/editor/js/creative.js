import { state, h, api, apiUrl, toast, refreshMedias, reloadTimeline, snapFrame, mediaUrl } from './store.js';
import { openModal } from './ui.js';

let projectId = null, panel = 'catalog', query = '', provider = '', offset = 0;
let catalog = null, compositions = [], selected = null, busy = false, mount;
const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const button = (text, action, primary = false) => h('button', { class: `btn sm${primary ? ' primary' : ''}`, onclick: async () => { try { await action(); } catch (e) { toast(e.message, true); } } }, text);
const note = text => h('div', { class: 'note' }, text);
async function work(fn) { if (busy) return; busy = true; render(); try { return await fn(); } catch (e) { toast(e.message, true); } finally { busy = false; render(); } }
async function load() {
  const pid = state.projectId;
  const [cat, comps] = await Promise.all([call('creative_catalog', { action: 'search', query, provider: provider || undefined, offset, limit: 24 }), call('creative_composition', { action: 'list' })]);
  if (pid !== state.projectId) return;
  catalog = cat; compositions = comps.compositions; render();
}
function previewImages(result) {
  const frames = result._images || [];
  return h('div', { class: 'creative-samples' }, frames.map((i, n) => h('figure', {}, h('img', { src: `data:${i.mimeType};base64,${i.data}`, alt: `Quadro ${n + 1}` }), h('figcaption', {}, `${(result.diagnostics?.frames?.[n]?.time || 0).toFixed(2)}s`))));
}
async function renderComposition(comp) {
  await work(async () => {
    const result = await call('creative_composition', { action: 'render', compositionId: comp.id, width: Math.min(1280, comp.width) });
    await load(); selected = compositions.find(c => c.id === comp.id) || comp;
    const notes = h('textarea', { class: 'field', placeholder: 'O que você observou? Legibilidade, movimento, enquadramento…', rows: 3 });
    const media = selected.renderedMediaName ? h('video', { src: mediaUrl(selected.renderedMediaName, false), controls: true, style: { width: '100%', maxHeight: '340px', background: '#18181e' } }) : null;
    openModal({ title: `Revisar · ${comp.name}`, width: 860, body: h('div', {}, media, previewImages(result), note('Confira os frames e o movimento antes de aprovar a inserção.'), notes,
      button('Aprovar composição', async () => {
        if (!notes.value.trim()) return toast('Descreva o que foi revisado.', true);
        await call('creative_composition', { action: 'review', compositionId: comp.id, sourceHash: result.sourceHash, evidenceId: result.evidenceId, approved: true, reviewer: 'desktop-user', notes: notes.value });
        toast('Revisão salva. A composição pode ser inserida.'); await load();
      }, true)) });
  });
}
function compositionEditor(comp = null) {
  const item = selected?.sourceFile ? selected : null;
  const name = h('input', { class: 'field', value: comp?.name || item?.name || 'Composição original', placeholder: 'Nome' });
  const duration = h('input', { class: 'field', type: 'number', min: .5, max: 60, step: .5, value: comp?.duration || item?.duration?.min || 4 });
  const parameters = h('textarea', { class: 'field creative-json', rows: 6, value: JSON.stringify(comp?.parameters || {}, null, 2), 'aria-label': 'Parâmetros JSON' });
  const values = { ...(comp?.parameters || {}) };
  const slots = item?.slots || [];
  const fields = slots.filter(s => typeof s === 'string' || ['text', 'richtext'].includes(s.type)).slice(0, 30).map(s => {
    const key = typeof s === 'string' ? s : s.name;
    return h('label', { class: 'creative-label' }, key, h('input', { class: 'field', placeholder: key, maxLength: s.maxChars || 400, value: values[key] || '', oninput: e => { values[key] = e.target.value; parameters.value = JSON.stringify(values, null, 2); } }));
  });
  const source = h('textarea', { class: 'field creative-code', rows: 13, spellcheck: false, 'aria-label': 'Fonte HTML da composição', value: comp?.html || '<!doctype html><html><body><canvas width="1280" height="720"></canvas><script>\nconst c=document.querySelector("canvas"),x=c.getContext("2d",{willReadFrequently:true});\nwindow.__creativeRender=(t,p)=>{\n x.clearRect(0,0,1280,720);\n x.fillStyle="#16161d";x.fillRect(0,0,1280,720);\n x.fillStyle=p.color||"#eeb879";x.fillRect(96,300,Math.min(1088,t*300),4);\n x.fillStyle="#f3f0e9";x.font="700 72px Inter";x.fillText(p.title||"Uma ideia em movimento",96,250);\n};\n</script></body></html>' });
  const layers = h('textarea', { class: 'field creative-code', rows: 8, 'aria-label': 'Camadas JSON', value: JSON.stringify(comp?.layers || [{ id: 'base', compositionId: compositions[0]?.id || '', start: 0, duration: 4, x: 0, y: 0, scale: 1, opacity: 1, keyframes: [] }], null, 2) });
  const mode = comp?.mode || (item ? 'library' : panel === 'modular' ? 'modular' : 'code');
  return h('div', { class: 'creative-form' },
    item ? note(`${item.provider} · ${item.id}\n${item.reason}`) : note(mode === 'modular' ? 'Combine composições do projeto com hierarquia, tempo e keyframes.' : 'HTML, CSS, Canvas e Three.js. Renderização: window.__creativeRender(t, params).'),
    h('label', { class: 'creative-label' }, 'Nome', name), h('label', { class: 'creative-label' }, 'Duração em segundos', duration), ...fields,
    h('label', { class: 'creative-label' }, 'Parâmetros editáveis', parameters),
    mode === 'code' ? source : mode === 'modular' ? layers : null,
    button(comp ? 'Salvar nova versão' : 'Criar composição', () => work(async () => {
      const input = { action: comp ? 'update' : 'create', compositionId: comp?.id, expectedHash: comp?.sourceHash, name: name.value, duration: +duration.value, mode, parameters: JSON.parse(parameters.value || '{}'), componentId: comp?.componentId || item?.id };
      if (mode === 'code') input.html = source.value;
      if (mode === 'modular') input.layers = JSON.parse(layers.value);
      await call('creative_composition', input); selected = null; panel = 'project'; await load(); toast('Composição salva. Renderize para revisar.');
    }), true)
  );
}
function catalogPanel() {
  const search = h('input', { class: 'field', placeholder: 'Buscar título, gráfico, legenda, 3D…', value: query, onkeydown: e => { if (e.key === 'Enter') { query = e.target.value; offset = 0; selected = null; work(load); } } });
  return [h('div', { class: 'row' }, search, button('Buscar', () => { query = search.value; offset = 0; selected = null; return work(load); })),
    h('select', { class: 'field', value: provider, onchange: e => { provider = e.target.value; offset = 0; selected = null; work(load); } }, [['', 'Todas as bibliotecas'], ['herk', 'Herk Edit Kit'], ['hyperframes', 'HyperFrames']].map(([v, label]) => h('option', { value: v, selected: provider === v }, label))),
    note(`${catalog?.total ?? '…'} componentes · drafts com revisão obrigatória`),
    selected?.sourceFile ? h('div', {}, button('← Voltar ao catálogo', () => { selected = null; render(); }), compositionEditor()) : h('div', { class: 'creative-catalog' }, (catalog?.items || []).map(item => h('button', { class: 'creative-card', disabled: item.status === 'blocked-license', onclick: () => { selected = item; render(); } }, h('b', {}, item.name), h('span', {}, `${item.provider} · ${item.purpose} · ${item.duration.min}–${item.duration.max}s`), h('small', {}, item.status === 'pending-dependencies' ? 'Dependências pendentes' : 'Adaptado · revisar'), h('small', {}, item.tags.slice(0, 4).join(' · '))))),
    h('div', { class: 'row' }, button('Anterior', () => { offset = Math.max(0, offset - 24); selected = null; return work(load); }), button('Próxima', () => { if (catalog?.nextOffset !== null) { offset = catalog.nextOffset; selected = null; return work(load); } }))];
}
function projectPanel() {
  if (selected?.html !== undefined) return [button('← Voltar', () => { selected = null; render(); }), compositionEditor(selected)];
  return [note('Fontes, parâmetros e revisões ficam vinculados à timeline.'), ...compositions.map(c => h('div', { class: 'creative-project-item' }, h('b', {}, c.name), h('span', {}, `${c.mode} · ${c.duration}s · ${c.review?.approved ? 'Revisada' : 'A revisar'}`), h('div', { class: 'row' },
    button('Editar', () => work(async () => { const r = await call('creative_composition', { action: 'get', compositionId: c.id }); selected = { ...r.composition, html: r.html }; render(); })),
    button('Renderizar e revisar', () => renderComposition(c)),
    button('Atualizar clipes', () => work(async () => { await call('creative_composition', { action: 'refresh', compositionId: c.id, expectedRevision: state.timeline.revision }); await Promise.all([refreshMedias(), reloadTimeline(true)]); toast('Fontes atualizadas. Cortes e keyframes preservados.'); })),
    button('+ Timeline', () => work(async () => { await call('creative_composition', { action: 'attach', compositionId: c.id, start: snapFrame(state.playhead), expectedRevision: state.timeline.revision }); await Promise.all([refreshMedias(), reloadTimeline(true)]); toast('Composição inserida.'); }), true)
  ))), compositions.length ? null : note('Crie uma composição a partir da biblioteca ou de código original.')];
}
function assetsPanel() {
  const q = h('input', { class: 'field', placeholder: 'Assunto ou tags do recurso' }), results = h('div');
  const search = async () => { const r = await call('creative_assets', { action: 'search', query: q.value }); results.replaceChildren(...r.items.map(m => h('div', { class: 'creative-project-item' }, h('b', {}, m.displayName || m.name), h('span', {}, `${m.kind} · ${m.width || '—'}×${m.height || '—'} · ${m.duration?.toFixed(1) || '—'}s`), note(m.provenance.license || 'Licença ainda não registrada'), button('Registrar origem e licença', () => provenance(m))))); };
  return [h('div', { class: 'row' }, q, button('Pesquisar mídia local', search)), note('Use Mídia para importar arquivos. Assets externos exigem origem e licença por arquivo. Provedores opcionais também estão disponíveis ao agente pelo MCP.'), results, button('Ver provedores', async () => { const r = await call('creative_assets', { action: 'providers' }); openModal({ title: 'Fontes de assets', body: h('div', {}, r.providers.map(p => note(`${p.id}: ${p.available ? 'disponível' : p.reason || `configure ${p.keyEnv}`} `))) }); })];
}
function provenance(m) {
  const license = h('input', { class: 'field', placeholder: 'Licença e titular dos direitos' }), url = h('input', { class: 'field', placeholder: 'URL de origem (opcional para arquivo próprio)' }), desc = h('textarea', { class: 'field', placeholder: 'Descrição e relação com o assunto' });
  openModal({ title: `Origem · ${m.name}`, body: h('div', { class: 'creative-form' }, license, url, desc, button('Confirmar direitos e registrar', async () => { await call('creative_assets', { action: 'register', mediaName: m.name, origin: 'local', license: license.value, sourceUrl: url.value, description: desc.value, rightsConfirmed: true }); toast('Origem registrada.'); }, true)) });
}
function referencePanel() {
  const select = h('select', { class: 'field' }, state.medias.filter(m => m.video).map(m => h('option', { value: m.name }, m.displayName || m.name)));
  const result = h('div'), observations = h('textarea', { class: 'field creative-json', rows: 8, value: JSON.stringify([{ start: 0, end: 2, kind: 'visual', observation: '', technique: '' }], null, 2) }), direction = h('textarea', { class: 'field', rows: 4, placeholder: 'Direção original para este projeto' });
  return [note('Importe a referência como mídia. Observe técnicas e crie uma direção própria.'), select, button('Inspecionar frames', () => work(async () => { const r = await call('creative_reference', { action: 'inspect', mediaName: select.value }); result.replaceChildren(previewImages(r), note(`${r.evidence.duration.toFixed(1)}s · ${r.evidence.width}×${r.evidence.height}`)); })), result,
    h('label', { class: 'creative-label' }, 'Observações com timestamps', observations), direction, button('Salvar direção criativa', async () => { await call('creative_reference', { action: 'save', mediaName: select.value, observations: JSON.parse(observations.value), direction: { brief: direction.value }, reviewer: 'desktop-user' }); toast('Direção salva.'); }, true)];
}
function preferencePanel() {
  const feedback = h('textarea', { class: 'field', rows: 3, placeholder: 'Ex.: prefiro títulos discretos e a trilha mais baixa.' }), entries = h('div');
  const refresh = async () => { const r = await call('creative_preferences', { action: 'get' }); entries.replaceChildren(...r.entries.map(e => h('div', { class: 'creative-project-item' }, h('b', {}, e.feedback), h('span', {}, e.state), h('div', { class: 'row' }, button('Ativar', async () => { await call('creative_preferences', { action: 'activate', preferenceId: e.id, expectedRevision: r.revision }); await refresh(); }), button('Retirar', async () => { await call('creative_preferences', { action: 'retire', preferenceId: e.id, expectedRevision: r.revision }); await refresh(); })))), ...r.history.slice(-5).reverse().map(e => h('div', { class: 'row' }, note(`${e.action} · ${e.at.slice(0, 16)}`), button('Desfazer', async () => { await call('creative_preferences', { action: 'undo', historyId: e.id, expectedRevision: r.revision }); await refresh(); })))); };
  return [note('Preferências por workspace. Cada observação começa como proposta; ativação e retirada ficam no histórico.'), feedback, button('Guardar proposta', async () => { await call('creative_preferences', { action: 'propose', feedback: feedback.value }); feedback.value = ''; await refresh(); }), button('Ver preferências e histórico', refresh), entries];
}
function render() {
  if (!mount) return;
  const labels = [['catalog', 'Biblioteca'], ['code', 'Código'], ['modular', 'Camadas'], ['project', 'Projeto'], ['assets', 'Recursos'], ['reference', 'Referências'], ['preferences', 'Preferências']];
  const nav = h('div', { class: 'creative-nav' }, labels.map(([key, label]) => h('button', { class: `btn sm${panel === key ? ' on' : ''}`, onclick: () => { panel = key; selected = null; render(); } }, label)));
  const content = panel === 'catalog' ? catalogPanel() : panel === 'project' ? projectPanel() : panel === 'assets' ? assetsPanel() : panel === 'reference' ? referencePanel() : panel === 'preferences' ? preferencePanel() : [compositionEditor()];
  mount.replaceChildren(h('div', { class: 'lib-head' }, h('b', {}, 'Creative Engine'), busy ? h('span', { class: 'muted' }, 'Processando…') : null), nav, ...content.filter(node => node != null));
}
export function creativeTab() {
  mount = h('div', { class: 'creative-panel' });
  if (projectId !== state.projectId) { projectId = state.projectId; catalog = null; compositions = []; selected = null; load().catch(e => toast(e.message, true)); }
  render(); return [mount];
}
