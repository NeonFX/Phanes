// Produção autônoma (Bloco D) dentro da aba Agente: o mesmo estado que o agente conectado usa via MCP
// (creative_production). A interface não tem modelo próprio: aqui o usuário define o pedido, a autonomia e o
// orçamento, acompanha fases/plano/decisões, aprova ou rejeita decisões, escolhe a referência (blueprint),
// assiste às amostras e registra a avaliação humana. Nada aqui edita a timeline por conta própria.
import { state, h, api, apiUrl, toast, on, fmtTime } from './store.js';
import { openModal, chip, field, hint, moreButton } from './ui.js';

const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const prod = (action, args = {}) => call('creative_production', { action, ...args });

const AUTONOMY = [
  ['propose', 'Propor'],
  ['first-cut', 'Primeiro corte'],
  ['direct-review', 'Dirigir e revisar'],
  ['produce-export', 'Produzir e exportar'],
];
const STATUS = { active: ['Em produção', 'info', true], paused: ['Pausada', 'warn'], 'budget-exhausted': ['Orçamento esgotado', 'danger'], delivered: ['Entregue', 'ok'], cancelled: ['Encerrada', ''] };
const EXEC = { planned: ['planejada', ''], 'in-progress': ['executando', 'info'], applied: ['aplicada', 'ok'], failed: ['falhou', 'danger'], drifted: ['alterada', 'warn'], superseded: ['substituída', ''], dropped: ['descartada', ''] };
const VERDICT = { keep: ['manter', 'ok'], adjust: ['ajustar', 'warn'], rebuild: ['reconstruir', 'danger'] };
const REVIEW = { 'approved-by-user': ['aprovada por você', 'ok'], 'rejected-by-user': ['rejeitada por você', 'danger'] };
const PHASE_LABEL = { brief: 'Pedido', preferences: 'Preferências', inventory: 'Inventário', analysis: 'Análise', understanding: 'Entendimento', structure: 'Estrutura', selection: 'Seleção', rhythm: 'Ritmo', 'art-direction': 'Direção de arte', resources: 'Recursos', 'first-cut': 'Primeiro corte', 'visual-treatment': 'Tratamento visual', compositions: 'Composições', sound: 'Som', review: 'Revisão', reconstruction: 'Reconstrução', export: 'Exportação', verify: 'Verificação', delivery: 'Entrega' };
const SAMPLE_KIND = { raw: 'Bruto', 'first-cut': 'Primeira edição', revised: 'Revisada', reference: 'Referência', final: 'Final' };
const CRITERIA = [['clarity', 'Clareza'], ['visual-fit', 'Visual × fala'], ['animation', 'Animações'], ['cuts', 'Cortes'], ['framing', 'Enquadramento'], ['continuity', 'Continuidade'], ['sound', 'Som'], ['rhythm', 'Ritmo'], ['originality', 'Originalidade']];
const MODES = [['follow-language', 'Seguir a linguagem'], ['adapt', 'Adaptar ao conteúdo'], ['free', 'Inspiração livre']];
const FEATURES = [['rhythm', 'Ritmo'], ['camera', 'Câmera'], ['composition', 'Composição'], ['color', 'Cor'], ['typography', 'Tipografia'], ['animation', 'Animação'], ['transitions', 'Transições'], ['audio', 'Áudio'], ['narrative', 'Narrativa'], ['broll', 'B-roll']];
const BUDGET = [['mcpCalls', 'Chamadas', 'mcpCalls'], ['modelReviewCycles', 'Revisões', 'modelReviewCycles'], ['renderSeconds', 'Render (s)', 'renderSeconds'], ['exports', 'Exports', 'exports'], ['wallMinutes', 'Tempo (min)', 'wallMinutes']];

let host = null, pid = null, data = null, blueprints = [], loading = false, error = null, busy = false;
const draft = { instruction: '', autonomy: 'first-cut', duration: '', approval: '' };
const refDraft = { blueprintId: '', mode: 'adapt', features: new Set(['rhythm', 'camera', 'color', 'audio']) };
const openSections = new Set(['decisions']);

export function productionRunView() {
  if (!host) host = h('div', { class: 'pn prod-run' });
  if (pid !== state.projectId) { pid = state.projectId; data = null; blueprints = []; error = null; }
  if (!data && !loading && pid) load();
  render();
  return host;
}

async function load() {
  const p = state.projectId; if (!p) return;
  loading = true;
  try {
    const [list, bps] = await Promise.all([prod('list'), call('creative_reference', { action: 'blueprints' }).catch(() => ({ blueprints: [] }))]);
    let st = null;
    if (list?.runs?.length) st = await prod('status').catch(() => null);
    if (p !== state.projectId) return;
    data = { runs: list?.runs || [], activeRunId: list?.activeRunId || null, st };
    blueprints = bps?.blueprints || [];
    error = null;
  } catch (e) { error = e.message; }
  finally { loading = false; render(); }
}

const act = (fn, ok) => async () => {
  if (busy) return; busy = true; render();
  try { await fn(); if (ok) toast(ok); await load(); }
  catch (e) { toast(e.message, 'error'); }
  finally { busy = false; render(); }
};

function section(id, title, count, body) {
  const d = h('details', { class: 'pn-section', open: openSections.has(id), ontoggle: () => { d.open ? openSections.add(id) : openSections.delete(id); } },
    h('summary', {}, title, count != null ? h('span', { class: 'pn-count' }, String(count)) : null), body);
  return d;
}

function render() {
  if (!host) return;
  host.replaceChildren();
  if (!state.projectId) { host.append(h('p', { class: 'pn-empty' }, 'Abra um projeto.')); return; }
  if (!data) { host.append(h('p', { class: 'pn-meta faint' }, loading ? 'Carregando produção…' : (error || ''))); return; }
  const st = data.st, run = st?.run;
  const live = run && ['active', 'paused', 'budget-exhausted'].includes(run.status);
  host.append(h('div', { class: 'pn-head' }, h('b', {}, 'Produção'),
    run ? chip(...(STATUS[run.status] || [run.status, ''])) : null,
    hint(h('div', {}, h('p', {}, 'Você define o pedido, a autonomia e o orçamento. O agente conectado via MCP planeja, decide, executa, revisa e entrega dentro desses limites.'), h('p', {}, 'Cada decisão guarda objetivo, evidência, técnica e motivo. Edições manuais suas são respeitadas.'))),
    run ? moreButton(() => [
      live && run.status === 'active' ? { label: 'Pausar', action: act(() => prod('pause', { reason: 'usuário' }), 'Produção pausada') } : null,
      live && run.status !== 'active' ? { label: 'Retomar', action: act(() => prod('resume'), 'Produção retomada') } : null,
      { label: 'Relatório', action: showReport },
      { label: 'Métricas', action: showMetrics },
      live ? { label: 'Encerrar', action: act(() => prod('close', { reason: 'encerrada pelo usuário' }), 'Produção encerrada') } : null,
      !live ? { label: 'Nova produção', action: () => { data.st = null; render(); } } : null,
    ].filter(Boolean)) : null));
  if (error) host.append(h('div', { class: 'pn-banner danger' }, h('span', { class: 'grow' }, error)));
  if (!run) { host.append(startForm()); host.append(referenceSection(null)); return; }

  host.append(h('div', { class: 'pn-card' },
    h('p', { class: 'pn-quote' }, run.goal.instruction),
    h('div', { class: 'pn-row wrap' }, chip(AUTONOMY.find(a => a[0] === run.autonomy)?.[1] || run.autonomy, 'accent', { plain: true }), run.model ? chip(run.model, '', { plain: true }) : null, run.goal.durationTarget ? chip(`alvo ${fmtTime(run.goal.durationTarget)}`, '', { plain: true }) : null),
    budgetMeters(run),
    run.status === 'budget-exhausted' ? h('div', { class: 'pn-banner warn' }, h('span', { class: 'grow' }, `Orçamento esgotado: ${run.budgetExhausted?.key || ''}`), h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', onclick: () => configureModal(run) }, 'Ajustar orçamento'))) : null,
    live ? h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', disabled: busy, onclick: () => configureModal(run) }, 'Autonomia e orçamento')) : null));

  host.append(phaseStrip(run.phases));
  if (st.next?.length && live) host.append(h('p', { class: 'pn-meta faint' }, 'Próximo do agente: ', st.next.slice(0, 2).join(' · ')));
  host.append(planSection(st.plan));
  host.append(decisionsSection(st.decisions || []));
  host.append(referenceSection(run));
  host.append(reviewSection(st));
  host.append(resultSection(st));
}

function startForm() {
  const ta = h('textarea', { rows: 3, placeholder: 'Ex.: transforme essas gravações num vídeo de 3 minutos para quem nunca usou a ferramenta', value: draft.instruction, oninput: e => { draft.instruction = e.target.value; } });
  const sel = h('select', { onchange: e => { draft.autonomy = e.target.value; render(); } }, AUTONOMY.map(([id, label]) => h('option', { value: id, selected: draft.autonomy === id }, label)));
  const dur = h('input', { type: 'number', min: 5, step: 5, placeholder: 'livre', value: draft.duration, oninput: e => { draft.duration = e.target.value; } });
  const approval = draft.autonomy === 'produce-export' ? field('Autorização para exportar', h('input', { type: 'text', value: draft.approval || 'Pode produzir e exportar sozinho dentro do orçamento.', oninput: e => { draft.approval = e.target.value; } })) : null;
  return h('div', { class: 'pn-card' },
    field('Pedido', ta),
    h('div', { class: 'pn-grid2' }, field('Autonomia', sel), field('Duração alvo (s)', dur)),
    approval,
    h('div', { class: 'pn-actions' }, h('button', { class: 'btn primary', disabled: busy, onclick: act(async () => {
      if (!draft.instruction.trim()) throw new Error('Escreva o pedido.');
      await prod('start', { goal: { instruction: draft.instruction.trim(), durationTarget: Number(draft.duration) || undefined }, autonomy: draft.autonomy, userApproval: draft.autonomy === 'produce-export' ? (draft.approval || 'Pode produzir e exportar sozinho dentro do orçamento.') : undefined, replaceActive: true });
    }, 'Produção criada: o agente conectado continua daqui') }, 'Iniciar produção')),
    data.runs.length ? h('p', { class: 'pn-meta faint' }, `${data.runs.length} produção(ões) anterior(es) neste projeto`) : null);
}

function budgetMeters(run) {
  return h('div', { class: 'prod-meters' }, BUDGET.map(([k, label, sk]) => {
    const lim = run.budget?.[k], used = run.spent?.[sk] || 0;
    if (!lim) return null;
    const pct = Math.min(100, Math.round((used / lim) * 100));
    return h('div', { class: 'prod-meter', title: `${label}: ${Math.round(used * 10) / 10} de ${lim}` },
      h('span', { class: 'pn-meta faint' }, label),
      h('div', { class: `pn-progress${pct >= 90 ? ' warn' : ''}` }, h('i', { style: { width: `${pct}%` } })),
      h('span', { class: 'pn-meta' }, `${Math.round(used)}/${lim}`));
  }));
}

function phaseStrip(phases) {
  const entries = Object.entries(phases || {});
  const done = entries.filter(([, p]) => p.state === 'done').length;
  return h('div', { class: 'prod-phases', title: `${done}/${entries.length} fases` }, entries.map(([id, p]) => h('span', { class: `prod-phase is-${p.state}`, title: `${PHASE_LABEL[id] || id} · ${p.state}${p.note ? ' · ' + p.note : ''}` }, PHASE_LABEL[id] || id)));
}

function planSection(pv) {
  if (!pv) return null;
  const seqs = pv.sequences || [];
  const body = h('div', { class: 'pn-section' },
    pv.video ? h('p', { class: 'pn-meta' }, pv.video.objective || '', pv.video.narrative ? ` · ${pv.video.narrative}` : '') : h('p', { class: 'pn-meta faint' }, 'Plano do vídeo ainda não escrito.'),
    seqs.map(s => h('div', { class: 'pn-row' },
      h('span', { class: 'pn-meta faint' }, `${fmtTime(s.start || 0)}–${fmtTime(s.end || 0)}`),
      h('span', { class: 'grow pn-name', title: s.function || '' }, s.title || s.function || s.id),
      chip(`${s.scenes.length} cena${s.scenes.length === 1 ? '' : 's'}`, s.detailed ? '' : 'warn', { plain: true }),
      s.decisions.total ? chip(`${s.decisions.applied}/${s.decisions.total}`, s.decisions.applied === s.decisions.total ? 'ok' : 'info', { plain: true, title: 'decisões aplicadas' }) : null)));
  return section('plan', 'Plano', seqs.length || null, body);
}

function decisionsSection(list) {
  const live = list.filter(d => !['superseded', 'dropped'].includes(d.execution));
  const body = h('div', { class: 'pn-section' }, live.length ? live.slice().reverse().map(d => h('button', { type: 'button', class: 'prod-decision', onclick: () => showDecision(d.id) },
    h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta faint' }, d.range ? `${fmtTime(d.range.start)}` : d.level), h('span', { class: 'grow pn-name' }, d.narrativeGoal),
      d.change === 'rebuild' ? chip('reconstruída', 'accent', { plain: true }) : null),
    h('div', { class: 'pn-row wrap' }, h('span', { class: 'pn-meta grow' }, d.approach || ''),
      chip(...(EXEC[d.execution] || [d.execution, ''])),
      d.modelReview ? chip(`modelo: ${(VERDICT[d.modelReview] || [d.modelReview])[0]}`, (VERDICT[d.modelReview] || [])[1] || '', { plain: true }) : null,
      REVIEW[d.review] ? chip(...REVIEW[d.review]) : null))) : h('p', { class: 'pn-meta faint' }, 'Nenhuma decisão registrada ainda.'));
  return section('decisions', 'Decisões', live.length || null, body);
}

async function showDecision(id) {
  let d; try { d = (await prod('decision', { decisionId: id })).decision; } catch (e) { toast(e.message, 'error'); return; }
  const note = h('textarea', { rows: 2, placeholder: 'Comentário para o agente (opcional)' });
  const row = (label, value) => value ? h('div', { class: 'prod-kv' }, h('span', { class: 'pn-meta faint' }, label), h('span', { class: 'pn-meta' }, value)) : null;
  const decide = review => async () => {
    try { await prod('user-decision', { decisionId: d.id, review, note: note.value }); m.close(); toast(review === 'approved-by-user' ? 'Decisão aprovada' : 'Decisão rejeitada: o agente vai refazer'); load(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const m = openModal({ title: d.narrativeGoal, width: 'min(640px, 92vw)', body: h('div', { class: 'pn' },
    h('div', { class: 'pn-row wrap' }, chip(d.level, '', { plain: true }), chip(...(EXEC[d.execution] || [d.execution, ''])), d.change ? chip(d.change, 'accent', { plain: true }) : null, d.range ? chip(`${fmtTime(d.range.start)}–${fmtTime(d.range.end)}`, '', { plain: true }) : null),
    row('Intenção visual', d.visualIntent), row('Técnica', d.technique?.approach), row('Capacidades', (d.technique?.capabilities || []).join(', ')),
    row('Motivo', d.rationale), row('Relação com a fala', d.speechRelation), row('Resultado esperado', d.expectedResult),
    row('Evidência', (d.evidence || []).map(e => `${e.kind}: ${e.what || e.quote || e.ref || ''}`).join(' · ')),
    row('Alternativas', (d.alternatives || []).map(a => typeof a === 'string' ? a : `${a.approach}${a.whyNot ? ' — ' + a.whyNot : ''}`).join(' · ')),
    d.whyRebuild ? row('Por que reconstruiu', d.whyRebuild) : null,
    row('Restrições', (d.constraints || []).join(' · ')),
    row('Aplicado', d.artifacts ? [...(d.artifacts.clipIds || []), ...(d.artifacts.compositionIds || [])].join(', ') : ''),
    d.userNote ? row('Seu comentário', d.userNote) : null,
    note),
  footer: [h('button', { class: 'btn', onclick: decide('rejected-by-user') }, 'Rejeitar'), h('button', { class: 'btn primary', onclick: decide('approved-by-user') }, 'Aprovar')] });
}

function configureModal(run) {
  const sel = h('select', {}, AUTONOMY.map(([id, label]) => h('option', { value: id, selected: run.autonomy === id }, label)));
  const inputs = BUDGET.map(([k, label]) => [k, h('input', { type: 'number', min: 0, value: run.budget?.[k] ?? '' }), label]);
  const m = openModal({ title: 'Autonomia e orçamento', width: 'min(460px, 92vw)', body: h('div', { class: 'pn' }, field('Autonomia', sel), h('div', { class: 'pn-grid2' }, inputs.map(([, el, label]) => field(label, el)))),
    footer: [h('button', { class: 'btn primary', onclick: async () => {
      try { await prod('configure', { autonomy: sel.value, budget: Object.fromEntries(inputs.map(([k, el]) => [k, Number(el.value)]).filter(([, v]) => v > 0)) }); m.close(); toast('Produção atualizada'); load(); }
      catch (e) { toast(e.message, 'error'); }
    } }, 'Salvar')] });
}

function referenceSection(run) {
  const attached = run?.reference;
  const videos = (state.medias || []).filter(m => m.video && m.type !== 'image');
  const bpSel = h('select', { onchange: e => { refDraft.blueprintId = e.target.value; } }, h('option', { value: '' }, blueprints.length ? 'Escolha um blueprint' : 'Nenhum blueprint'), blueprints.map(b => h('option', { value: b.id, selected: refDraft.blueprintId === b.id }, b.name)));
  const modeSel = h('select', { onchange: e => { refDraft.mode = e.target.value; } }, MODES.map(([id, label]) => h('option', { value: id, selected: refDraft.mode === id }, label)));
  const feats = h('div', { class: 'pn-row wrap' }, FEATURES.map(([id, label]) => h('label', { class: 'pn-check' }, h('input', { type: 'checkbox', checked: refDraft.features.has(id), onchange: e => { e.target.checked ? refDraft.features.add(id) : refDraft.features.delete(id); } }), label)));
  const measureSel = h('select', {}, h('option', { value: '' }, 'Vídeo de referência importado'), videos.map(m => h('option', { value: m.name }, m.name)));
  const body = h('div', { class: 'pn-section' },
    attached ? h('div', { class: 'pn-banner info' }, h('span', { class: 'grow' }, `${attached.name || attached.blueprintId} · ${(MODES.find(m => m[0] === attached.mode) || [0, attached.mode])[1]} · ${(attached.features || []).length} características`),
      h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', disabled: busy, onclick: act(() => call('creative_reference', { action: 'detach', reason: 'removida pelo usuário' }), 'Influência da referência removida') }, 'Remover influência'))) : null,
    blueprints.map(b => h('div', { class: 'pn-row' }, h('span', { class: 'grow pn-name' }, b.name), chip(b.provenance?.authorization?.kind || '?', '', { plain: true, title: 'autorização' }), h('button', { class: 'btn sm', onclick: () => showBlueprint(b.id) }, 'Ver'))),
    blueprints.length ? h('div', { class: 'pn-card' }, field('Blueprint', bpSel), field('Modo', modeSel), feats,
      h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm primary', disabled: busy, onclick: act(async () => {
        if (!refDraft.blueprintId) throw new Error('Escolha um blueprint.');
        await call('creative_reference', { action: 'adapt', blueprintId: refDraft.blueprintId, mode: refDraft.mode, features: [...refDraft.features] });
      }, 'Referência aplicada ao plano') }, 'Aplicar à produção'))) : null,
    h('div', { class: 'pn-row' }, h('div', { class: 'grow' }, measureSel), h('button', { class: 'btn sm', disabled: busy || !videos.length, title: 'Mede ritmo, movimento, cor e som do vídeo; o agente escreve o blueprint', onclick: () => measureReference(measureSel.value) }, 'Analisar')),
    h('p', { class: 'pn-meta faint' }, 'Use só vídeos seus ou com uso autorizado.'));
  return section('reference', 'Referência', blueprints.length || null, body);
}

async function measureReference(mediaName) {
  if (!mediaName) { toast('Escolha o vídeo de referência importado.'); return; }
  busy = true; render();
  try {
    const r = await call('creative_reference', { action: 'blueprint-measure', mediaName });
    const img = r._images?.[0], M = r.measure || {};
    const kv = [['Planos', M.montage?.shots], ['Plano mediano (s)', M.montage?.shotSeconds?.median], ['Cortes/min', M.montage?.cutsPerMinute?.body ?? M.montage?.cutsPerMinute?.all], ['Planos com movimento', M.visual?.movement?.movingShotShare], ['LUFS', M.audio?.lufs], ['Silêncio', M.audio?.silenceShare]].filter(([, v]) => v != null);
    openModal({ title: `Linguagem medida · ${mediaName}`, width: 'min(880px, 94vw)', body: h('div', { class: 'pn' },
      img ? h('img', { src: `data:${img.mimeType};base64,${img.data}`, alt: 'Um quadro por plano da referência', style: { width: '100%' } }) : null,
      h('div', { class: 'pn-row wrap' }, kv.map(([k, v]) => chip(`${k}: ${v}`, '', { plain: true }))),
      h('p', { class: 'pn-meta faint' }, `Medição ${M.id}. Peça ao agente para escrever o blueprint a partir dela (observações, interpretações e técnicas).`)) });
  } catch (e) { toast(e.message, 'error'); }
  finally { busy = false; render(); }
}

async function showBlueprint(id) {
  let b; try { b = await call('creative_reference', { action: 'blueprint-get', blueprintId: id }); b = b.blueprint || b; } catch (e) { toast(e.message, 'error'); return; }
  const dims = Object.entries(b.dimensions || {});
  const m = openModal({ title: b.name, width: 'min(720px, 94vw)', body: h('div', { class: 'pn' },
    h('p', { class: 'pn-meta faint' }, `${b.provenance?.mediaName} · ${b.provenance?.authorization?.kind}${b.provenance?.authorization?.note ? ' — ' + b.provenance.authorization.note : ''} · v${b.version}`),
    (b.principles || []).length ? h('div', { class: 'pn-section' }, h('span', { class: 'pn-title' }, 'Princípios'), b.principles.map(p => h('p', { class: 'pn-meta' }, p.text, p.purpose ? h('span', { class: 'pn-meta faint' }, ` — ${p.purpose}`) : null))) : null,
    dims.map(([name, d]) => h('details', { class: 'pn-section' }, h('summary', {}, name, h('span', { class: 'pn-count' }, `${(d.observations || []).length} obs · ${(d.interpretations || []).length} interp.`)),
      (d.observations || []).map(o => h('p', { class: 'pn-meta' }, chip('observado', 'ok', { plain: true }), ' ', o.text)),
      (d.interpretations || []).map(i => h('p', { class: 'pn-meta' }, chip(`interpretação ${Math.round((i.confidence || 0) * 100)}%`, 'warn', { plain: true }), ' ', i.claim)),
      (d.techniques || []).map(t => h('p', { class: 'pn-meta' }, chip('técnica', 'accent', { plain: true }), ' ', t.principle, h('span', { class: 'pn-meta faint' }, ` — ${t.purpose}`))))),
    h('p', { class: 'pn-meta faint' }, 'Não copiar: ', (b.rights?.doNotCopy || []).join(', '))),
  footer: [h('button', { class: 'btn', onclick: async () => { if (!confirm('Excluir este blueprint? A referência original não é afetada.')) return; try { await call('creative_reference', { action: 'blueprint-delete', blueprintId: id }); m.close(); load(); } catch (e) { toast(e.message, 'error'); } } }, 'Excluir')] });
}

function reviewSection(st) {
  const c = st.review?.counts || {};
  const checks = st.compliance || [];
  const body = h('div', { class: 'pn-section' },
    h('div', { class: 'pn-row wrap' },
      chip(`modelo: ${c.model || 0}`, '', { plain: true, title: 'avaliações do modelo com evidência' }),
      chip(`humano: ${c.human || 0}`, c.human ? 'ok' : '', { plain: true }),
      ['keep', 'adjust', 'rebuild'].map(v => c[v] ? chip(`${VERDICT[v][0]} ${c[v]}`, VERDICT[v][1], { plain: true }) : null),
      st.review?.openLoops?.length ? chip(`${st.review.openLoops.length} ciclo(s) aberto(s)`, 'info', { plain: true }) : null),
    checks.length ? checks.map(k => h('div', { class: `pn-banner ${k.severity === 'error' ? 'danger' : k.severity === 'warning' ? 'warn' : 'info'}` }, h('span', { class: 'grow' }, k.detail))) : h('p', { class: 'pn-meta faint' }, 'Preferências respeitadas.'));
  return section('review', 'Revisão', (c.model || 0) + (c.human || 0) || null, body);
}

function resultSection(st) {
  const samples = st.samples || [], groups = {};
  for (const s of samples) (groups[s.group] = groups[s.group] || []).push(s);
  const hr = st.humanReviews || [];
  const body = h('div', { class: 'pn-section' },
    (st.deliveries || []).map(d => h('div', { class: 'pn-row' }, chip('entrega', 'ok', { plain: true }), h('span', { class: 'grow pn-meta' }, d.file ? d.file.split(/[\\/]/).pop() : 'estado editável'), d.duration ? h('span', { class: 'pn-meta faint' }, fmtTime(d.duration)) : null, d.durationMatches === false ? chip('duração ≠ timeline', 'warn') : null)),
    Object.entries(groups).map(([g, list]) => h('div', { class: 'pn-card' },
      h('div', { class: 'pn-row' }, h('b', { class: 'grow pn-name' }, g === 'default' ? 'Amostras' : g), h('button', { class: 'btn sm', onclick: () => humanReviewModal(g, list) }, 'Avaliar')),
      h('div', { class: 'prod-samples' }, list.map(s => h('figure', {}, h('video', { src: apiUrl(`/production/sample?project=${encodeURIComponent(state.projectId)}&run=${encodeURIComponent(st.run.id)}&sample=${encodeURIComponent(s.id)}`), controls: true, preload: 'metadata', playsinline: true }), h('figcaption', { class: 'pn-meta faint' }, `${SAMPLE_KIND[s.kind] || s.kind}${s.duration ? ' · ' + fmtTime(s.duration) : ''}`)))))),
    h('div', { class: 'pn-row' }, chip(hr.length ? `${hr.length} avaliação(ões) humana(s)` : 'não validado por humano', hr.length ? 'ok' : 'warn'), h('span', { class: 'grow' })),
    hr.slice(-3).map(r => h('p', { class: 'pn-meta' }, `${r.reviewer}: `, Object.entries(r.ratings).map(([k, v]) => `${(CRITERIA.find(c => c[0] === k) || [0, k])[1]} ${v}`).join(' · '), r.approved === true ? ' · aprovado' : r.approved === false ? ' · não aprovado' : '')),
    (st.limitations || []).length ? h('details', {}, h('summary', { class: 'pn-meta' }, `Limitações (${st.limitations.length})`), st.limitations.map(l => h('p', { class: 'pn-meta faint' }, l))) : null);
  return section('result', 'Resultado', (st.deliveries || []).length + samples.length || null, body);
}

function humanReviewModal(group, list) {
  const ratings = {};
  const who = h('input', { type: 'text', placeholder: 'Seu nome' });
  const notes = h('textarea', { rows: 3, placeholder: 'O que funcionou, o que você mudaria' });
  const manual = h('select', {}, [['', 'Intervenção manual necessária?'], ['none', 'Nenhuma'], ['minor', 'Pequena'], ['major', 'Grande']].map(([v, l]) => h('option', { value: v }, l)));
  const approved = h('select', {}, [['', 'Aprovaria?'], ['yes', 'Sim'], ['no', 'Não']].map(([v, l]) => h('option', { value: v }, l)));
  const grid = h('div', { class: 'prod-rate' }, CRITERIA.map(([k, label]) => h('div', { class: 'pn-row' }, h('span', { class: 'grow pn-meta' }, label),
    [1, 2, 3, 4, 5].map(n => h('button', { type: 'button', class: 'btn sm prod-star', 'aria-label': `${label} ${n}`, onclick: e => { ratings[k] = n; e.currentTarget.parentElement.querySelectorAll('.prod-star').forEach((b, i) => b.classList.toggle('on', i < n)); } }, String(n))))));
  const m = openModal({ title: `Avaliação humana · ${group === 'default' ? 'amostras' : group}`, width: 'min(560px, 94vw)', body: h('div', { class: 'pn' },
    h('p', { class: 'pn-meta faint' }, `${list.length} amostra(s): ${list.map(s => SAMPLE_KIND[s.kind] || s.kind).join(', ')}. Assista antes de avaliar.`), grid, h('div', { class: 'pn-grid2' }, manual, approved), notes, who),
  footer: [h('button', { class: 'btn primary', onclick: async () => {
    try {
      await prod('human-review', { group, sampleId: list[list.length - 1]?.id, ratings, reviewer: who.value || 'pessoa', notes: notes.value, manualInterventionNeeded: manual.value || undefined, approved: approved.value === 'yes' ? true : approved.value === 'no' ? false : undefined });
      m.close(); toast('Avaliação registrada'); load();
    } catch (e) { toast(e.message, 'error'); }
  } }, 'Registrar')] });
}

async function showReport() {
  try {
    const r = await prod('report');
    openModal({ title: 'Relatório da produção', width: 'min(720px, 94vw)', body: h('div', { class: 'pn' },
      h('div', { class: 'pn-row wrap' }, chip(`QA técnico: ${r.validation.technical}`, '', { plain: true }), chip(r.validation.model, '', { plain: true }), chip(r.validation.human, r.validation.humanReviews ? 'ok' : 'warn')),
      h('p', { class: 'pn-meta' }, `${r.decisions.live} decisões (${r.decisions.applied} aplicadas), ${r.decisions.rebuilt.length} reconstrução(ões).`),
      r.decisions.rebuilt.map(x => h('p', { class: 'pn-meta' }, chip('reconstruída', 'accent', { plain: true }), ` ${x.from} → ${x.to}`, h('span', { class: 'pn-meta faint' }, ` — ${x.why}`))),
      h('p', { class: 'pn-meta faint' }, 'Capacidades: ', Object.entries(r.capabilitiesUsed).map(([k, v]) => `${k} ${v}`).join(', ') || '—'),
      h('p', { class: 'pn-meta faint' }, r.separation)) });
  } catch (e) { toast(e.message, 'error'); }
}

async function showMetrics() {
  try {
    const x = await prod('metrics');
    const row = (k, v) => h('div', { class: 'prod-kv' }, h('span', { class: 'pn-meta faint' }, k), h('span', { class: 'pn-meta' }, String(v)));
    openModal({ title: 'Métricas operacionais', width: 'min(560px, 94vw)', body: h('div', { class: 'pn' },
      row('Tempo total', `${Math.round(x.wallSeconds)} s`), row('Chamadas MCP', `${x.mcp.calls} (${x.mcp.failures} falhas, ${x.mcp.blocked} bloqueadas)`),
      row('Análise / montagem / visual', `${x.seconds.analysis} s / ${x.seconds.assembly} s / ${x.seconds.visualCreation} s`),
      row('Revisão / exportação', `${x.seconds.review} s / ${x.seconds.export} s`), row('Render', `${x.seconds.renderJobs?.seconds ?? 0} s`),
      row('Reconstruções / ajustes', `${x.rebuilds} / ${x.adjustments}`), row('Intervenções manuais', `${x.manualInterventions.timelineEdits} edições, ${x.manualInterventions.uiCalls} ações`),
      row('Recuperações', x.recoveries), row('Custo externo', `US$ ${x.externalCostUsd}`), h('p', { class: 'pn-meta faint' }, x.note)) });
  } catch (e) { toast(e.message, 'error'); }
}

let feedTimer = null;
on('creative-changed', event => { if (event?.kind !== 'production' || !host?.isConnected) return; clearTimeout(feedTimer); feedTimer = setTimeout(load, 400); });
on('project', () => { data = null; blueprints = []; if (host?.isConnected) productionRunView(); });
