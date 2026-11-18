import { state, h, api, apiUrl, toast, refreshMedias, reloadTimeline, snapFrame, mediaUrl, on, emit } from './store.js';
import { openModal, openMenu, chip, hint, searchBox, glyph, moreButton, iconEl } from './ui.js';

let projectId = null, panel = 'catalog', query = '', provider = '', category = '', availability = '', offset = 0;
let catalog = null, compositions = [], selected = null, busy = false, mount;
const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const button = (text, action, primary = false) => h('button', { class: `btn sm${primary ? ' primary' : ''}`, onclick: async () => { try { await action(); } catch (e) { toast(e.message, true); } } }, text);
const note = text => h('div', { class: 'note' }, text);
const AVAIL_CLASS = { ready: 'ok', compatible: 'warn', experimental: 'warn', 'missing-dependency': 'off', 'blocked-license': 'off', unavailable: 'off' };
const SYNC_LABEL = { anchor: 'posição', words: 'fala', markers: 'marcadores', audio: 'áudio', media: 'mídia substituída' };
async function work(fn) { if (busy) return; busy = true; render(); try { return await fn(); } catch (e) { toast(e.message, true); } finally { busy = false; render(); } }
async function load() {
  const pid = state.projectId;
  // Biblioteca = catálogo unificado (mesma operação do MCP: creative_catalog action=resources)
  const [cat, comps] = await Promise.all([
    call('creative_catalog', { action: 'resources', kind: 'creative-component', query, source: provider || undefined, category: category || undefined, availability: availability || undefined, offset, limit: 24 }),
    call('creative_composition', { action: 'list' })]);
  if (pid !== state.projectId) return;
  catalog = cat; compositions = comps.compositions;
  for (const c of compositions) if (c.lastJob && ['running', 'queued'].includes(c.lastJob.status) && !jobs.has(c.id)) track(c, c.lastJob); // render iniciado pelo agente
  render(); notifyJobs();
}
function previewImages(result) {
  const frames = result._images || [];
  return h('div', { class: 'creative-samples' }, frames.map((i, n) => h('figure', {}, h('img', { src: `data:${i.mimeType};base64,${i.data}`, alt: `Quadro ${n + 1}` }), h('figcaption', {}, `${(result.diagnostics?.frames?.[n]?.time || 0).toFixed(2)}s`))));
}
const timingLabel = r => r.cached ? ' · Render reaproveitado do cache.' : r.renderSeconds ? ` · Render em ${r.renderSeconds.toFixed(1)} s${r.chunked ? ` (${r.chunks.length} blocos, ${r.chunks.filter(c => c.cached).length} do cache, ${r.timing.parallel} em paralelo)` : ''}${r.timing?.msPerFrame ? `, ${r.timing.msPerFrame} ms/quadro` : ''}.` : '';

/* ------------------------------------------------------------------ renders observáveis (jobs) */
// Um render é um job do motor: o editor acompanha o mesmo estado que o agente lê com action=status.
const jobs = new Map(); // compositionId → { comp, quality, job, active }
const jobViews = new Set(); // elementos que mostram o job de uma composição (painel Creative, inspetor)
let pollTimer = null;
const PHASE = { queued: 'Na fila', launch: 'Abrindo sandbox do Chromium', load: 'Carregando composição', determinism: 'Verificando determinismo', render: 'Renderizando', frames: 'Renderizando quadros', encode: 'Finalizando codificação', concat: 'Montando blocos', finalize: 'Gravando resultado' };
const fmt = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function track(comp, job, quality = job.quality || 'final') { jobs.set(comp.id, { comp, quality, job, active: ['running', 'queued'].includes(job.status) }); if (!pollTimer) pollTimer = setInterval(poll, 800); }
async function poll() {
  const active = [...jobs.values()].filter(j => j.active);
  if (!active.length) { clearInterval(pollTimer); pollTimer = null; return; }
  await Promise.all(active.map(async j => {
    try {
      const { job } = await call('creative_composition', { action: 'status', jobId: j.job.id });
      j.job = job;
      if (!['running', 'queued'].includes(job.status)) {
        j.active = false;
        if (job.status === 'completed') { toast(`${j.quality === 'draft' ? 'Rascunho' : 'Render'} de "${j.comp.name}" concluído.`); load().catch(() => {}); }
        else toast(`Render de "${j.comp.name}": ${job.status === 'cancelled' ? 'cancelado' : job.status === 'interrupted' ? 'interrompido' : 'falhou'}. Blocos prontos ficam no cache.`, job.status !== 'cancelled');
      }
    } catch (e) { j.active = false; j.job = { ...j.job, status: 'failed', error: e.message }; }
  }));
  notifyJobs();
}
function notifyJobs() { emit('creative-jobs', {}); for (const v of jobViews) { if (!v.el.isConnected) { jobViews.delete(v); continue; } v.el.replaceChildren(...jobCard(v.compId)); } }
function jobView(compId) { const el = h('div', { class: 'cr-job-view' }); jobViews.add({ el, compId }); el.replaceChildren(...jobCard(compId)); return el; }
async function startRender(comp, quality = 'final') {
  if (jobs.get(comp.id)?.active) return toast('Este render já está em andamento.');
  const r = await call('creative_composition', { action: 'render', compositionId: comp.id, quality, wait: false, ...(quality === 'final' ? { width: Math.min(1920, comp.width) } : {}) });
  if (r.job) { track(comp, r.job, quality); notifyJobs(); return; }
  jobs.set(comp.id, { comp, quality, job: { status: 'completed', cached: true, quality }, active: false, result: r });
  notifyJobs(); showResult(comp, quality, r);
}
async function showResult(comp, quality, cachedResult = null) {
  await work(async () => {
    const r = cachedResult || await call('creative_composition', { action: 'render', compositionId: comp.id, quality, ...(quality === 'final' ? { width: Math.min(1920, comp.width) } : {}) });
    if (quality === 'draft') {
      const sheet = await call('creative_composition', { action: 'sheet', compositionId: comp.id, evidenceId: r.evidenceId, sheetFps: Math.min(4, 24 / Math.max(1, comp.duration)), cols: 4 });
      const img = sheet._images?.[0];
      return openModal({ title: `Rascunho · ${comp.name}`, width: 960, body: h('div', {}, img ? h('img', { src: `data:${img.mimeType};base64,${img.data}`, alt: 'Folha de contato do rascunho', style: { width: '100%' } }) : null,
        note(`Folha de contato: ${sheet.frames} quadros a ${sheet.fps} fps, da esquerda para a direita.${timingLabel(r)} Rascunhos servem para revisar movimento; aprove somente o render final.`)) });
    }
    await load(); const cur = compositions.find(c => c.id === comp.id) || comp;
    const notes = h('textarea', { class: 'field', placeholder: 'O que você observou? Legibilidade, movimento, enquadramento…', rows: 3 });
    const media = cur.renderedMediaName ? h('video', { src: mediaUrl(cur.renderedMediaName, false), controls: true, style: { width: '100%', maxHeight: '340px', background: '#18181e' } }) : null;
    const dlg = openModal({ title: `Revisar · ${comp.name}`, width: 860, body: h('div', {}, media, previewImages(r), note(`Confira os frames e o movimento antes de aprovar a inserção.${timingLabel(r)}`), notes,
      button('Aprovar composição', async () => {
        if (!notes.value.trim()) return toast('Descreva o que foi revisado.', true);
        await call('creative_composition', { action: 'review', compositionId: comp.id, sourceHash: r.sourceHash, evidenceId: r.evidenceId, approved: true, reviewer: 'desktop-user', notes: notes.value });
        dlg.close(); toast('Revisão salva. A composição pode ser inserida ou atualizar os clipes.'); await load(); emit('creative-changed', { compositionId: comp.id });
      }, true)) });
  });
}
function jobCard(compId) {
  const j = jobs.get(compId);
  if (!j) return [];
  const job = j.job, L = job.live, comp = j.comp;
  const title = `${j.quality === 'draft' ? 'Rascunho' : 'Render final'}${L ? ` · ${L.width}×${L.height} · ${+(L.fps || 0).toFixed(2)} fps` : job.width ? ` · ${job.width}×${job.height}` : ''}`;
  if (j.active) {
    const phase = PHASE[L?.phase] || PHASE[job.status] || 'Processando';
    const c = L?.chunks;
    const lines = [
      c && L.chunked ? `Blocos: ${c.done + c.cached}/${c.total} prontos (${c.cached} do cache) · ${c.running} em execução · ${c.pending} pendentes · ${L.parallel} em paralelo` : null,
      L?.frames?.total ? `Quadros ${L.frames.done}/${L.frames.total}` : null,
      L ? `Decorrido ${fmt(L.elapsedMs)}${L.etaMs != null ? ` · restante ~${fmt(L.etaMs)} (pela taxa observada)` : ' · estimativa após os primeiros quadros'}` : null
    ].filter(Boolean);
    const pct = L?.percent;
    return [h('div', { class: 'cr-job' },
      h('div', { class: 'cr-job-head' }, h('b', {}, title), h('span', {}, pct != null && (L.phase === 'render' || L.phase === 'frames') ? `${pct}%` : '')),
      h('div', { class: 'muted' }, phase),
      h('div', { class: `progress${pct == null ? ' is-wait' : ''}` }, h('i', { style: { width: `${pct ?? 100}%` } })),
      ...lines.map(t => h('div', { class: 'muted cr-job-line' }, t)),
      h('div', { class: 'row' }, button('Cancelar', async () => { await call('creative_composition', { action: 'cancel', jobId: job.id }); toast('Cancelando: os processos deste render serão encerrados.'); })))];
  }
  if (job.status === 'completed') return [h('div', { class: 'cr-job done' }, h('div', { class: 'cr-job-head' }, h('b', {}, title), h('span', {}, job.cached ? 'do cache' : 'concluído')),
    h('div', { class: 'row' }, button(j.quality === 'draft' ? 'Ver folha de contato' : 'Revisar resultado', () => showResult(comp, j.quality, j.result), true), button('Fechar', () => { jobs.delete(compId); notifyJobs(); })))];
  // cancelar também encerra o bloco em andamento; só chamar de falha quando não foi o usuário que interrompeu
  const failed = job.failedChunk ? ` Bloco ${job.failedChunk.index + 1} (${job.failedChunk.start.toFixed(1)}–${job.failedChunk.end.toFixed(1)} s) ${job.status === 'cancelled' ? 'interrompido' : 'falhou'}.` : '';
  return [h('div', { class: 'cr-job err' }, h('div', { class: 'cr-job-head' }, h('b', {}, title), h('span', {}, { cancelled: 'cancelado', interrupted: 'interrompido', failed: 'falhou' }[job.status] || job.status)),
    h('div', { class: 'muted cr-job-line' }, `${failed}${job.cachedChunks ? ` ${job.cachedChunks} bloco(s) prontos no cache serão reaproveitados.` : ''}`),
    job.error ? h('details', {}, h('summary', {}, 'Ver erro'), h('pre', { class: 'cr-job-err' }, job.error)) : null,
    h('div', { class: 'row' }, button(job.status === 'failed' ? 'Tentar novamente' : 'Retomar', () => startRender(comp, j.quality), true), button('Fechar', () => { jobs.delete(compId); notifyJobs(); })))];
}

/* ------------------------------------------------------------------ parâmetros editáveis */
const HEX = /^#[0-9a-f]{6}$/i;
/** Formulário a partir do parameterSchema (ou dos valores atuais): texto, número, cor, opção, sim/não; listas em JSON. */
function paramForm(schema, values, onChange) {
  const props = schema?.properties && Object.keys(schema.properties).length ? schema.properties : Object.fromEntries(Object.keys(values).map(k => [k, {}]));
  return Object.entries(props).map(([key, sp]) => {
    const v = values[key] ?? sp.default;
    const type = sp.type || (Array.isArray(v) ? 'array' : v === null ? 'string' : typeof v);
    const set = val => { values[key] = val; onChange(values); };
    let input;
    if (type === 'boolean') input = h('input', { type: 'checkbox', checked: Boolean(v), onchange: e => set(e.target.checked) });
    else if (type === 'number' || type === 'integer') input = h('input', { class: 'field', type: 'number', value: v ?? '', min: sp.minimum, max: sp.maximum, step: type === 'integer' ? 1 : 'any', onchange: e => set(type === 'integer' ? Math.round(+e.target.value) : +e.target.value) });
    else if (type === 'string' && sp.enum) input = h('select', { class: 'field', onchange: e => set(e.target.value) }, sp.enum.map(o => h('option', { value: o, selected: o === v }, o)));
    else if (type === 'string' && (HEX.test(v || '') || /colou?r|cor\b/i.test(key))) input = h('input', { type: 'color', value: HEX.test(v || '') ? v : '#ffffff', onchange: e => set(e.target.value) });
    else if (type === 'string') input = (sp.maxLength || 0) > 80 || String(v || '').length > 60 ? h('textarea', { class: 'field', rows: 2, maxLength: sp.maxLength, oninput: e => set(e.target.value) }, v ?? '') : h('input', { class: 'field', value: v ?? '', maxLength: sp.maxLength, oninput: e => set(e.target.value) });
    else if (type === 'object' && v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => HEX.test(x))) input = h('div', { class: 'row' }, Object.entries(v).map(([k2, c]) => h('label', { class: 'cr-swatch', title: k2 }, h('input', { type: 'color', value: c, onchange: e => set({ ...values[key], [k2]: e.target.value }) }), k2)));
    else input = h('textarea', { class: 'field creative-json', rows: 3, onchange: e => { try { set(JSON.parse(e.target.value)); e.target.classList.remove('bad'); } catch { e.target.classList.add('bad'); toast(`JSON inválido em "${key}"`, true); } } }, JSON.stringify(v ?? null, null, Array.isArray(v) && v.length > 4 ? 1 : 0));
    return h('label', { class: 'creative-label' }, sp.title || sp.description?.slice(0, 40) || key, input);
  });
}

/* ------------------------------------------------------------------ editor de composição */
async function versionsOf(comp) {
  await work(async () => {
    const r = await call('creative_composition', { action: 'history', compositionId: comp.id });
    const rows = r.versions.map(v => h('div', { class: 'creative-project-item' }, h('b', {}, v.name || comp.name), h('span', {}, `${String(v.updatedAt || '').slice(0, 16).replace('T', ' ')} · ${v.sourceHash.slice(0, 10)} · ${v.review?.approved ? 'era revisada' : 'não revisada'}`),
      h('div', { class: 'row' }, button('Restaurar', () => work(async () => { await call('creative_composition', { action: 'revert', compositionId: comp.id, toHash: v.sourceHash, expectedHash: r.current.sourceHash }); await load(); toast('Versão restaurada. Renderize e revise antes de atualizar os clipes.'); })))));
    openModal({ title: `Versões · ${comp.name}`, width: 640, body: h('div', {}, note(`Atual: ${r.current.sourceHash.slice(0, 10)}.`), ...(rows.length ? rows : [note('Nenhuma versão anterior: o histórico começa na primeira atualização.')])) });
  });
}
function compositionEditor(comp = null) {
  const item = selected?.sourceFile ? selected : null;
  const name = h('input', { class: 'field', value: comp?.name || item?.name || 'Composição original', placeholder: 'Nome' });
  const duration = h('input', { class: 'field', type: 'number', min: .5, max: 120, step: .5, value: comp?.duration || item?.duration?.min || 4 });
  const values = JSON.parse(JSON.stringify(comp?.parameters || {}));
  const parameters = h('textarea', { class: 'field creative-json', rows: 6, value: JSON.stringify(values, null, 2), 'aria-label': 'Parâmetros JSON' });
  const sync = () => { parameters.value = JSON.stringify(values, null, 2); };
  const slots = item?.slots || [];
  const fields = comp ? paramForm(comp.parameterSchema, values, sync) : slots.filter(s => typeof s === 'string' || ['text', 'richtext'].includes(s.type)).slice(0, 30).map(s => {
    const key = typeof s === 'string' ? s : s.name;
    return h('label', { class: 'creative-label' }, s.label || key, h('input', { class: 'field', placeholder: s.label || key, maxLength: s.maxChars || 400, value: values[key] || '', oninput: e => { values[key] = e.target.value; sync(); } }));
  });
  const source = h('textarea', { class: 'field creative-code', rows: 13, spellcheck: false, 'aria-label': 'Fonte HTML da composição', value: comp?.html || '<!doctype html><html><body><canvas width="1280" height="720"></canvas><script>\nconst c=document.querySelector("canvas"),x=c.getContext("2d",{willReadFrequently:true});\nwindow.__creativeRender=(t,p)=>{\n x.clearRect(0,0,1280,720);\n x.fillStyle="#16161d";x.fillRect(0,0,1280,720);\n x.fillStyle=p.color||"#eeb879";x.fillRect(96,300,Math.min(1088,t*300),4);\n x.fillStyle="#f3f0e9";x.font="700 72px Inter";x.fillText(p.title||"Uma ideia em movimento",96,250);\n};\n</script></body></html>' });
  const layers = h('textarea', { class: 'field creative-code', rows: 8, 'aria-label': 'Camadas JSON', value: JSON.stringify(comp?.layers || [{ id: 'base', compositionId: compositions[0]?.id || '', start: 0, duration: 4, x: 0, y: 0, scale: 1, opacity: 1, keyframes: [] }], null, 2) });
  const mode = comp?.mode || (item ? 'library' : panel === 'modular' ? 'modular' : 'code');
  const advanced = h('details', { class: 'cr-advanced' }, h('summary', {}, mode === 'code' ? 'Avançado: parâmetros em JSON e código-fonte' : 'Avançado: parâmetros em JSON'), parameters, mode === 'code' ? source : null);
  return h('div', { class: 'creative-form' },
    item ? note(`${item.provider || item.origin} · ${item.id}\n${item.reason || item.description || ''}`) : note(mode === 'modular' ? 'Combine composições do projeto com hierarquia, tempo e keyframes.' : comp ? 'Altere os parâmetros expostos; o código fica em Avançado. Cada versão salva exige novo render e revisão.' : 'HTML, CSS, Canvas e Three.js. Renderização: window.__creativeRender(t, params).'),
    h('label', { class: 'creative-label' }, 'Nome', name), h('label', { class: 'creative-label' }, 'Duração em segundos', duration), ...fields,
    mode === 'modular' ? layers : null, comp || mode === 'code' ? advanced : h('label', { class: 'creative-label' }, 'Parâmetros editáveis', parameters),
    button(comp ? 'Salvar nova versão' : 'Criar composição', () => work(async () => {
      const input = { action: comp ? 'update' : 'create', compositionId: comp?.id, expectedHash: comp?.sourceHash, name: name.value, duration: +duration.value, mode, parameters: JSON.parse(parameters.value || '{}'), componentId: comp?.componentId || item?.id };
      if (mode === 'code') input.html = source.value;
      if (mode === 'modular') input.layers = JSON.parse(layers.value);
      await call('creative_composition', input); selected = null; panel = 'project'; await load(); toast('Composição salva. Renderize para revisar.');
    }), true)
  );
}
// "vox-explainer.t1.section.circle" → "Section · circle": o id completo fica na dica do cartão
const prettyName = name => { const t = String(name || '').split('.').slice(-2).join(' · ').replace(/[-_]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : String(name || ''); };
const pretty = v => { const t = String(v || '').replace(/[-_]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : ''; };
const NL = String.fromCharCode(10);
const ORIGIN_LABEL = { herk: 'Herk Edit Kit', hyperframes: 'HyperFrames', 'studio-professional': 'Creative Studio' };
const MODE_LABEL = { code: 'Código', library: 'Da biblioteca', modular: 'Camadas' };
// O catálogo não traz prévia renderizada: a miniatura mostra o TIPO de composição (título, gráfico, lower-third…).
const CAT_GLYPH = [[/section|title|chapter|intro|outro|brand|logo|heading/, 'title'], [/stat|data|chart|counter|number|metric/, 'bars'], [/lower-third/, 'lower'], [/label|callout|annotation|caption|quote|badge/, 'tag'],
  [/overview|diagram|process|flow|timeline|map|step/, 'process'], [/transition|flash|freeze/, 'panes'], [/carousel|showcase|gallery|slide/, 'cards'], [/mock-ui|social|app|chat|phone/, 'ui'], [/code|terminal/, 'code'],
  [/3d|webgl|webgpu|canvas/, 'cube'], [/camera|camcorder/, 'camera'], [/handwritten|sketch|draw/, 'hand'], [/effect|glass|particle|light/, 'spark']];
const catGlyph = c => (CAT_GLYPH.find(([re]) => re.test(String(c || '').toLowerCase())) || [null, 'frame'])[1];
const BOILERPLATE = /^adapted source; visual review required$/i; // descrição padrão do importador: não diz nada sobre o modelo
const AVAIL_CHIP = { ready: ['Pronto', 'ok'], experimental: ['Experimental', 'warn'], 'missing-dependency': ['Falta instalar', 'danger'], 'blocked-license': ['Bloqueado', 'danger'], unavailable: ['Indisponível', 'danger'] };
function catalogPanel() {
  const go = () => { offset = 0; selected = null; return work(load); };
  const submit = e => { if (e.target.value === query) return; query = e.target.value; go(); };
  const search = searchBox({ placeholder: 'Buscar', 'aria-label': 'Buscar no catálogo', value: query, onkeydown: e => { if (e.key === 'Enter') submit(e); }, onsearch: submit });
  const cats = Object.entries(catalog?.facets?.category || {}).filter(([k]) => k.startsWith('creative-component:')).map(([k, n]) => [k.split(':').slice(1).join(':'), n]).sort((a, b) => b[1] - a[1]);
  const av = catalog?.availabilityLegend || {};
  const health = catalog?.health?.['creative-component'];
  if (selected?.sourceFile) return [h('div', { class: 'pn-actions' }, button('← Voltar ao catálogo', () => { selected = null; render(); })), compositionEditor()];
  const items = catalog?.items || [];
  return [search,
    h('div', { class: 'cr-filters' },
      h('select', { 'aria-label': 'Biblioteca', onchange: e => { provider = e.target.value; go(); } }, [['', 'Biblioteca'], ...Object.entries(ORIGIN_LABEL)].map(([v, label]) => h('option', { value: v, selected: provider === v }, label))),
      h('select', { 'aria-label': 'Tipo', onchange: e => { category = e.target.value; go(); } }, [h('option', { value: '' }, 'Tipo'), ...cats.map(([c, n]) => h('option', { value: c, selected: category === c }, `${pretty(c)} (${n})`))]),
      h('select', { 'aria-label': 'Disponibilidade', onchange: e => { availability = e.target.value; go(); } }, [h('option', { value: '' }, 'Estado'), ...Object.entries(av).map(([k, label]) => h('option', { value: k, selected: availability === k }, label.split(' — ')[0]))])),
    health?.errors?.length ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, h('b', {}, 'Parte do catálogo não carregou'), health.errors.join(' · '))) : null,
    !catalog ? h('div', { class: 'pn-empty' }, h('b', {}, 'Carregando catálogo…'), '') : null,
    h('div', { class: 'cr-list' }, items.map(item => {
      const usable = !['blocked-license', 'unavailable', 'missing-dependency'].includes(item.availability);
      const isId = /^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(item.name) && item.name.includes('.');
      const desc = item.description && !BOILERPLATE.test(item.description) ? item.description : null;
      const meta = [ORIGIN_LABEL[item.origin] || item.origin, isId ? pretty(item.name.split('.')[0]) : pretty(item.category), item.duration ? `${item.duration.min}–${item.duration.max} s` : null].filter(Boolean).join(' · ');
      const mark = AVAIL_CHIP[item.availability];
      return h('button', { type: 'button', class: 'cr-item', disabled: !usable, title: [desc, isId ? item.name : null, item.availabilityLabel, item.reason, item.license ? `Licença: ${item.license}` : null].filter(Boolean).join(NL), onclick: () => { selected = item; render(); } },
        h('span', { class: 'cr-thumb', html: glyph(catGlyph(item.category)) }),
        h('span', { class: 'cr-item-main' },
          h('span', { class: 'cr-item-top' }, h('b', {}, isId ? prettyName(item.name) : item.name), mark ? chip(mark[0], mark[1], { plain: true }) : null),
          h('small', {}, meta)));
    })),
    catalog && !items.length ? h('div', { class: 'pn-empty' }, h('b', {}, catalog.total === 0 && !query && !category ? 'Catálogo vazio' : 'Nenhum modelo encontrado')) : null,
    catalog && items.length ? h('div', { class: 'cr-pager' },
      h('button', { class: 'btn sm', disabled: offset === 0, onclick: () => { offset = Math.max(0, offset - 24); selected = null; work(load); } }, 'Anterior'),
      h('span', {}, `${offset + 1}–${offset + items.length} de ${catalog.total}`),
      h('button', { class: 'btn sm', disabled: catalog.nextOffset == null, onclick: () => { if (catalog?.nextOffset != null) { offset = catalog.nextOffset; selected = null; work(load); } } }, 'Próxima')) : null];
}
const assetNote = list => list?.length ? h('div', { class: 'note err' }, `Asset substituído desde a aprovação (${list.join(', ')}): renderize e revise de novo antes de inserir ou atualizar clipes.`) : null;
const mediaLabel = name => state.medias.find(m => m.name === name)?.displayName || name;
// mídia com conteúdo novo: o resync é recusado (ANALYSIS_STALE) até a transcrição/análise ser refeita; a interface diz isso em vez de oferecer o botão
const canResync = s => s?.stale && !s.needsAnalysis?.length;
const syncNote = s => !s?.stale ? null
  : s.needsAnalysis?.length ? h('div', { class: 'note err' }, `O conteúdo de ${s.needsAnalysis.map(mediaLabel).join(', ')} foi substituído. As palavras sincronizadas ainda são do arquivo antigo: refaça a transcrição/análise dessa mídia (aba Inteligência) e depois ressincronize.`)
  : note(`A timeline mudou sob esta composição (${s.changed.map(k => SYNC_LABEL[k] || k).join(', ')}). Ressincronize, renderize e revise antes de atualizar os clipes.`);
const author = c => c.createdBy ? ` · criada por ${c.createdBy === 'desktop-user' ? 'você' : c.createdBy}${c.updatedBy && c.updatedBy !== c.createdBy ? `, editada por ${c.updatedBy === 'desktop-user' ? 'você' : c.updatedBy}` : ''}` : '';
async function resync(c) { await call('creative_composition', { action: 'resync', compositionId: c.id, expectedHash: c.sourceHash }); await load(); emit('creative-changed', { compositionId: c.id }); toast('Sincronia reaplicada à timeline atual como nova versão (Versões permite voltar). Renderize e revise.'); }
async function refreshClips(c) { await call('creative_composition', { action: 'refresh', compositionId: c.id, expectedRevision: state.timeline.revision }); await Promise.all([refreshMedias(), reloadTimeline(true)]); emit('creative-changed', { compositionId: c.id }); toast('Clipes atualizados. Cortes e keyframes preservados.'); }
async function openEditor(c) { const r = await call('creative_composition', { action: 'get', compositionId: c.id }); selected = { ...r.composition, html: r.html }; panel = 'project'; render(); }
function projectPanel() {
  if (selected?.html !== undefined) return [h('div', { class: 'pn-actions' }, button('← Voltar', () => { selected = null; render(); })), compositionEditor(selected)];
  const attach = c => work(async () => { await call('creative_composition', { action: 'attach', compositionId: c.id, start: snapFrame(state.playhead), expectedRevision: state.timeline.revision }); await Promise.all([refreshMedias(), reloadTimeline(true)]); toast('Composição inserida.'); });
  return [...compositions.map(c => h('div', { class: 'creative-project-item' },
    h('div', { class: 'pn-row' }, h('b', { class: 'pn-name grow' }, c.name),
      c.syncState ? chip(c.syncState.stale ? 'Fora de sincronia' : 'Sincronizada', c.syncState.stale ? 'warn' : '', { plain: true }) : null,
      chip(c.review?.approved ? 'Revisada' : 'A revisar', c.review?.approved ? 'ok' : 'warn', { plain: true })),
    h('span', {}, `${MODE_LABEL[c.mode] || c.mode} · ${c.duration} s${author(c)}`),
    syncNote(c.syncState), assetNote(c.assetsChanged), jobView(c.id),
    !jobs.has(c.id) && c.lastJob && ['failed', 'interrupted', 'cancelled'].includes(c.lastJob.status) ? note(`Último render ${({ failed: 'falhou', interrupted: 'foi interrompido', cancelled: 'foi cancelado' })[c.lastJob.status]}${c.lastJob.cachedChunks ? ` (${c.lastJob.cachedChunks} blocos no cache)` : ''}. "Renderizar e revisar" retoma do cache.`) : null,
    h('div', { class: 'pn-actions' },
      canResync(c.syncState) ? button('Ressincronizar', () => work(() => resync(c)), true) : null,
      button('Inserir na timeline', () => attach(c), !canResync(c.syncState)),
      button('Renderizar e revisar', () => startRender(c, 'final')),
      h('span', { class: 'spacer' }),
      moreButton([
        { label: 'Editar', icon: 'edit', action: () => work(() => openEditor(c)) },
        { label: 'Rascunho rápido', icon: 'play', action: () => startRender(c, 'draft').catch(e => toast(e.message, true)) },
        { label: 'Versões', icon: 'reset', action: () => versionsOf(c) },
        { label: 'Atualizar clipes na timeline', icon: 'refresh', action: () => work(() => refreshClips(c)) }
      ])))),
    compositions.length ? null : h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhuma composição ainda'),
      h('div', { class: 'pn-actions', style: { justifyContent: 'center', marginTop: '8px' } }, h('button', { class: 'btn sm', onclick: () => { panel = 'catalog'; selected = null; render(); } }, 'Abrir a Biblioteca')))];
}

/* ------------------------------------------------------------------ inspetor: clipe de composição */
/**
 * Seção "Composição criativa" do painel de propriedades para clipes vindos do Creative Engine.
 * Expõe o que o motor realmente torna editável: parâmetros e fonte (não objetos internos do vídeo renderizado).
 */
export function compositionSection(clip, section) {
  const box = h('div', { class: 'cr-insp' }, note('Carregando composição…'));
  const el = section('composition', 'Composição criativa', box);
  const refill = () => fillInspector(box, clip).catch(e => box.replaceChildren(h('div', { class: 'note err' }, `Composição indisponível: ${e.message}`)));
  inspectorViews.add({ box, compositionId: clip.compositionId, refill });
  refill();
  return el;
}
// seções abertas no inspetor: revisão, resync ou atualização feitas no painel Creative (ou no próprio inspetor) se refletem sem reabrir
const inspectorViews = new Set();
on('creative-changed', ({ compositionId } = {}) => {
  for (const v of inspectorViews) {
    if (!v.box.isConnected) { inspectorViews.delete(v); continue; }
    if (!compositionId || v.compositionId === compositionId) v.refill();
  }
});
async function fillInspector(box, clip) {
  const r = await call('creative_composition', { action: 'get', compositionId: clip.compositionId });
  const c = r.composition;
  if (r.lastJob && ['running', 'queued'].includes(r.lastJob.status) && !jobs.has(c.id)) track(c, r.lastJob);
  const values = JSON.parse(JSON.stringify(c.parameters || {}));
  let dirty = false;
  const save = button('Salvar parâmetros (nova versão)', async () => {
    await call('creative_composition', { action: 'update', compositionId: c.id, expectedHash: c.sourceHash, parametersPatch: values });
    toast('Nova versão salva. Renderize e revise para atualizar o clipe.'); emit('creative-changed', { compositionId: c.id });
  }, true);
  save.disabled = true;
  const fields = paramForm(c.parameterSchema, values, () => { dirty = true; save.disabled = false; });
  const approved = c.review?.approved && c.review.sourceHash === c.sourceHash;
  const outdated = approved && c.renderedMediaName && clip.mediaName !== c.renderedMediaName;
  box.replaceChildren(...[
    h('div', { class: 'muted cr-job-line' }, `${c.name} · ${c.mode} · ${c.duration}s · ${approved ? 'revisada' : 'a revisar'}${author(c)}`),
    r.syncState ? h('div', { class: `cr-av ${r.syncState.stale ? 'warn' : 'ok'}` }, r.syncState.stale ? 'Sincronia desatualizada' : 'Sincronizada com a fala') : null,
    syncNote(r.syncState), assetNote(r.assetsChanged),
    outdated ? note('Este clipe usa um render anterior da composição. "Atualizar clipe" troca a fonte preservando corte, posição e keyframes.') : null,
    jobView(c.id),
    ...(fields.length ? fields : [note('Esta composição não expõe parâmetros; edite o código-fonte no Creative Engine.')]),
    h('div', { class: 'row wrap' },
      fields.length ? save : null,
      canResync(r.syncState) ? button('Ressincronizar', () => resync(c), true) : null,
      button('Rascunho', () => startRender(c, 'draft')),
      button('Renderizar e revisar', () => startRender(c, 'final')),
      button('Versões', () => versionsOf(c)),
      outdated ? button('Atualizar clipe', () => refreshClips(c), true) : null,
      button('Código / Creative Engine', async () => { state.libraryTab = 'creative'; emit('library-tab', 'creative'); await openEditor(c); }))
  ].filter(node => node != null && node !== false)); // replaceChildren transformaria null em texto
  if (dirty) save.disabled = false;
}

function assetsPanel() {
  const q = h('input', { class: 'field', placeholder: 'Assunto ou tags do recurso' }), results = h('div');
  const search = async () => { const r = await call('creative_assets', { action: 'search', query: q.value }); results.replaceChildren(...r.items.map(m => h('div', { class: 'creative-project-item' }, h('b', {}, m.displayName || m.name), h('span', {}, `${m.kind} · ${m.width || '—'}×${m.height || '—'} · ${m.duration?.toFixed(1) || '—'}s`), note(m.provenance.license || 'Licença ainda não registrada'), button('Registrar origem e licença', () => provenance(m))))); };
  return [h('div', { class: 'row' }, q, button('Pesquisar mídia local', search)), note('Recursos externos precisam de origem e licença registradas por arquivo.'), results, button('Ver provedores', async () => { const r = await call('creative_assets', { action: 'providers' }); openModal({ title: 'Fontes de assets', body: h('div', {}, r.providers.map(p => note(`${p.id}: ${p.available ? 'disponível' : p.reason || `configure ${p.keyEnv}`} `))) }); })];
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
  return [note('Cada observação começa como proposta; ative para o agente seguir.'), feedback, button('Guardar proposta', async () => { await call('creative_preferences', { action: 'propose', feedback: feedback.value }); feedback.value = ''; await refresh(); }), button('Ver preferências e histórico', refresh), entries];
}
const MAIN_PANELS = [['catalog', 'Biblioteca'], ['project', 'Projeto'], ['code', 'Código']];
const MORE_PANELS = [['modular', 'Camadas'], ['assets', 'Recursos'], ['reference', 'Referências'], ['preferences', 'Preferências']];
function render() {
  if (!mount) return;
  const go = key => { panel = key; selected = null; render(); };
  const more = MORE_PANELS.find(([k]) => k === panel);
  const nav = h('div', { class: 'pn-tabs creative-nav', role: 'tablist' },
    MAIN_PANELS.map(([key, label]) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(panel === key), class: `pn-tab${panel === key ? ' on' : ''}`, onclick: () => go(key) }, label, key === 'project' && compositions.length ? h('i', {}, String(compositions.length)) : null)),
    h('button', { type: 'button', class: `pn-tab${more ? ' on' : ''}`, 'aria-haspopup': 'menu', title: 'Camadas, recursos, referências e preferências',
      onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, MORE_PANELS.map(([key, label]) => ({ label, icon: panel === key ? 'check' : '', action: () => go(key) }))); } }, more ? more[1] : 'Mais', iconEl('chevron', 11)));
  const stale = compositions.filter(c => c.syncState?.stale).length;
  const running = [...jobs.values()].filter(j => j.active).length;
  const content = panel === 'catalog' ? catalogPanel() : panel === 'project' ? projectPanel() : panel === 'assets' ? assetsPanel() : panel === 'reference' ? referencePanel() : panel === 'preferences' ? preferencePanel() : [compositionEditor()];
  mount.replaceChildren(...[h('div', { class: 'pn-head' }, h('b', {}, 'Creative'), busy ? chip('Aguarde…', '', { busy: true }) : running ? chip(`${running} render${running > 1 ? 's' : ''}`, 'accent', { busy: true }) : catalog && panel === 'catalog' ? h('span', { class: 'pn-count' }, `${catalog.total} modelos`) : null,
      panel === 'project' ? hint('Composições criadas aqui ou pelo agente. Renderize e revise antes de inserir: fontes, parâmetros, revisões e sincronia são os mesmos que o agente lê pelo MCP.')
        : panel === 'catalog' ? hint(() => `Modelos de composição: escolha um, preencha os campos e crie. ${catalog?.facets?.availability?.ready || 0} têm o selo “Pronto”; os demais funcionam, mas peça um render e revise antes de inserir na timeline. Passe o mouse num modelo para ver a descrição.`) : null), nav,
    stale && panel !== 'project' ? h('button', { type: 'button', class: 'pn-banner warn cr-stale-banner', onclick: () => go('project') }, h('span', { class: 'grow' }, h('b', {}, `${stale} ${stale > 1 ? 'composições fora' : 'composição fora'} de sincronia`), 'Abrir Projeto para ressincronizar')) : null,
    ...content].filter(node => node != null && node !== false));
}

// Indicadores de sincronia acompanham a timeline: trims, splits, ripple, movimentos e correções de transcrição
// disparam 'timeline'; o recálculo é adiado (sem trabalho por movimento do mouse) e o motor tem caminho rápido.
let syncTimer = null, lastRev = null;
on('timeline', () => {
  const rev = state.timeline?.revision;
  if (!state.projectId || rev === lastRev) return;
  lastRev = rev; clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    if (!compositions.some(c => c.context?.sync) && !document.querySelector('.cr-insp')) return;
    try { const comps = await call('creative_composition', { action: 'list' }); compositions = comps.compositions; if (mount?.isConnected) render(); emit('creative-sync', { stale: compositions.filter(c => c.syncState?.stale).map(c => c.id) }); } catch {}
  }, 700);
});
export function creativeTab() {
  mount = h('div', { class: 'creative-panel' });
  if (projectId !== state.projectId) { projectId = state.projectId; catalog = null; compositions = []; selected = null; jobs.clear(); load().catch(e => toast(e.message, true)); }
  else load().catch(() => {}); // reabrir a aba sempre relê o estado (o agente pode ter mudado algo)
  render(); return [mount];
}

/* ------------------------------------------------------------------ API para o inspetor React */
// O inspetor React mostra parâmetros/estado da composição e chama exatamente estes fluxos (os mesmos do
// painel Creative e do MCP creative_composition): nenhum caminho paralelo de render, revisão ou versão.
export const compositionApi = {
  get: compositionId => call('creative_composition', { action: 'get', compositionId }),
  saveParameters: async (c, parametersPatch) => {
    const r = await call('creative_composition', { action: 'update', compositionId: c.id, expectedHash: c.sourceHash, parametersPatch });
    emit('creative-changed', { compositionId: c.id });
    return r;
  },
  draft: c => startRender(c, 'draft'),
  render: c => startRender(c, 'final'),
  review: c => showResult(c, 'final', jobs.get(c.id)?.result || null),
  versions: c => versionsOf(c),
  resync: c => resync(c),
  refreshClips: c => refreshClips(c),
  cancel: jobId => call('creative_composition', { action: 'cancel', jobId }),
  openInEngine: async c => { state.libraryTab = 'creative'; emit('library-tab', 'creative'); await openEditor(c); },
  canResync,
  /** Job de render acompanhado pelo editor (mesmo estado de action=status). */
  job: compositionId => { const j = jobs.get(compositionId); return j ? { quality: j.quality, active: j.active, job: j.job } : null; },
  track: (c, job) => { if (job && ['running', 'queued'].includes(job.status) && !jobs.has(c.id)) { track(c, job); notifyJobs(); } },
  dismissJob: compositionId => { jobs.delete(compositionId); notifyJobs(); },
  PHASE
};
