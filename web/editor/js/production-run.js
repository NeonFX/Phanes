// Produção autônoma (Bloco D) dentro da aba Agente: o mesmo estado que o agente conectado usa via MCP
// (creative_production). A interface não tem modelo próprio: aqui o usuário define o pedido, a autonomia e o
// orçamento, acompanha fases/plano/decisões, aprova ou rejeita decisões, escolhe a referência (blueprint),
// assiste às amostras e registra a avaliação humana. Nada aqui edita a timeline por conta própria.
// Referência é um lugar só no app: esta seção (medir um vídeo, ver as fichas que o agente escreveu, aplicar à produção).
import { state, h, api, apiUrl, toast, on, fmtTime, setPlayhead, selectedClips, fmtNum } from './store.js';
import { openModal, chip, field, hint, moreButton, ago } from './ui.js';
import { openConfirmModal } from './home.js';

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
// avaliação humana (E6): mesmos critérios na avaliação simples e na comparação às cegas
const CRITERIA = [['brief-fidelity', 'Fidelidade ao pedido'], ['narrative', 'Narrativa'], ['visual-quality', 'Qualidade visual'], ['motion', 'Movimento'], ['audio', 'Áudio'], ['originality', 'Originalidade'], ['overall', 'Satisfação geral']];
const OLD_CRITERIA = { clarity: 'Clareza', 'visual-fit': 'Visual × fala', animation: 'Animações', cuts: 'Cortes', framing: 'Enquadramento', continuity: 'Continuidade', sound: 'Som', rhythm: 'Ritmo' };
const critLabel = k => (CRITERIA.find(c => c[0] === k) || [0, OLD_CRITERIA[k] || k])[1];
const PUBLISH = { yes: 'sim', 'with-changes': 'com ajustes', no: 'não' };
const REQ = { open: ['aguardando agente', 'info', { busy: true }], 'in-progress': ['agente ajustando', 'info', { busy: true }], proposed: ['pronto para revisar', 'accent'], 'needs-user': ['agente precisa de você', 'warn'], accepted: ['aceito', 'ok'], rejected: ['desfeito', ''], cancelled: ['cancelado', ''] };
const INTENT = { preserve: 'manter', 'pace-faster': 'mais ágil', 'pace-slower': 'mais calmo', audio: 'som', visual: 'imagem', remove: 'remover', emphasis: 'ênfase' };
const LOCATOR = { selection: 'pela seleção', quote: 'pela fala citada', 'time-range': 'pelos tempos', time: 'pelo tempo', sequence: 'pela sequência', 'position-start': 'começo', 'position-end': 'final', 'position-middle': 'meio', playhead: 'pelo cursor', whole: 'vídeo inteiro' };
const FID = { pass: ['ok', 'ok'], warn: ['atenção', 'warn'], fail: ['fora do pedido', 'danger'], unknown: ['não medido', ''] };
// jornada: Conceber (entender e planejar) → Produzir (montar, revisar, entregar) → Refinar (ajustes em palavras)
const CONCEIVE = ['brief', 'preferences', 'inventory', 'analysis', 'understanding', 'structure', 'art-direction', 'rhythm'];
const PRODUCE = ['selection', 'resources', 'first-cut', 'visual-treatment', 'compositions', 'sound', 'review', 'reconstruction', 'export', 'verify', 'delivery'];
const MODES = [['follow-language', 'Seguir a linguagem'], ['adapt', 'Adaptar ao conteúdo'], ['free', 'Inspiração livre']];
const AUTH_LABEL = { own: 'vídeo seu', licensed: 'licenciado', permission: 'com permissão', 'public-domain': 'domínio público', 'study-only': 'só estudo' };
const FEATURES = [['rhythm', 'Ritmo'], ['camera', 'Câmera'], ['composition', 'Composição'], ['color', 'Cor'], ['typography', 'Tipografia'], ['animation', 'Animação'], ['transitions', 'Transições'], ['audio', 'Áudio'], ['narrative', 'Narrativa'], ['broll', 'B-roll']];
const BUDGET = [['mcpCalls', 'Chamadas', 'mcpCalls'], ['modelReviewCycles', 'Revisões', 'modelReviewCycles'], ['renderSeconds', 'Render (s)', 'renderSeconds'], ['exports', 'Exports', 'exports'], ['wallMinutes', 'Tempo (min)', 'wallMinutes']];

let host = null, pid = null, data = null, blueprints = [], loading = false, error = null, busy = false;
const draft = { instruction: '', autonomy: 'first-cut', duration: '', approval: '' };
const refineDraft = { text: '', question: '' };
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
    let st = null, refs = [];
    if (list?.runs?.length) [st, refs] = await Promise.all([prod('status').catch(() => null), prod('refinements').then(r => r.requests || []).catch(() => [])]);
    if (p !== state.projectId) return;
    data = { runs: list?.runs || [], activeRunId: list?.activeRunId || null, st, refs };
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
    h('div', { class: 'pn-row wrap' }, chip(AUTONOMY.find(a => a[0] === run.autonomy)?.[1] || run.autonomy, 'accent', { plain: true }), run.model ? chip(run.model, '', { plain: true }) : null, run.goal.durationTarget ? chip(`alvo ${secs(run.goal.durationTarget)}`, '', { plain: true }) : null),
    budgetMeters(run),
    run.status === 'budget-exhausted' ? h('div', { class: 'pn-banner warn' }, h('span', { class: 'grow' }, `Orçamento esgotado: ${run.budgetExhausted?.key || ''}`), h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', onclick: () => configureModal(run) }, 'Ajustar orçamento'))) : null,
    live ? h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', disabled: busy, onclick: () => configureModal(run) }, 'Autonomia e orçamento')) : null));

  host.append(journey(st, data.refs || [], live));
  host.append(refineSection(data.refs || []));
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
    return h('div', { class: 'prod-meter', title: `${label}: ${fmtNum(used, 1)} de ${fmtNum(lim, 1)}` },
      h('span', { class: 'pn-meta faint' }, label),
      h('div', { class: `pn-progress${pct >= 90 ? ' warn' : ''}` }, h('i', { style: { width: `${pct}%` } })),
      h('span', { class: 'pn-meta' }, `${Math.round(used)}/${lim}`));
  }));
}

/** Conceber → Produzir → Refinar a partir do estado real (fases, plano, decisões, entregas, pedidos). Sem porcentagem estimada. */
function journey(st, refs, live) {
  const run = st.run, ph = run.phases || {};
  const isDone = id => ['done', 'skipped'].includes(ph[id]?.state);
  const cDone = CONCEIVE.filter(isDone).length, pDone = PRODUCE.filter(isDone).length;
  const delivered = (st.deliveries || []).length > 0 || run.status === 'delivered';
  const applied = (st.decisions || []).filter(d => d.execution === 'applied').length, total = (st.decisions || []).filter(d => !['superseded', 'dropped'].includes(d.execution)).length;
  const cut = applied > 0 || isDone('first-cut') || delivered || (state.timeline?.clips?.length || 0) > 0;
  // concebido = plano escrito com estrutura; uma montagem já feita também conta (o agente pode ter pulado o registro de fases)
  const conceived = (Boolean(st.plan?.video) && isDone('structure')) || (Boolean(st.plan?.video) && cut);
  const working = refs.filter(r => ['open', 'in-progress', 'needs-user'].includes(r.status)).length, toReview = refs.filter(r => r.status === 'proposed').length;
  const stages = [
    ['Conceber', conceived ? 'done' : 'active', `${cDone}/${CONCEIVE.length} etapas${st.plan?.sequences?.length ? ` · ${st.plan.sequences.length} sequência(s)` : ''}`],
    ['Produzir', delivered ? 'done' : conceived || cut ? 'active' : 'pending', `${applied}/${total} decisões${delivered ? ' · entregue' : ` · ${pDone}/${PRODUCE.length} etapas`}`],
    ['Refinar', !cut ? 'pending' : working || toReview ? 'active' : 'ready', toReview ? `${toReview} para revisar` : working ? `${working} em andamento` : cut ? 'peça ajustes em palavras' : 'depois do primeiro corte'],
  ];
  const last = (st.recentLog || []).slice(-1)[0];
  const recent = live && run.status === 'active' && last && Date.now() - Date.parse(last.at) < 5 * 60e3;
  return h('div', { class: 'prod-journey' },
    h('ol', { class: 'prod-steps' }, stages.map(([label, s, meta], i) => h('li', { class: `prod-step is-${s}` },
      h('span', { class: 'prod-step-dot', 'aria-hidden': 'true' }, s === 'done' ? '✓' : String(i + 1)),
      h('span', { class: 'prod-step-text' }, h('span', { class: 'prod-step-label' }, label), h('span', { class: 'pn-meta faint' }, meta))))),
    last ? h('div', { class: 'pn-row prod-now' }, recent ? chip('agora', 'info', { busy: true }) : null, h('span', { class: 'grow pn-meta prod-now-text', title: last.change || '' }, last.change || ''), last.at ? h('span', { class: 'pn-meta faint', title: last.at }, ago(last.at)) : null) : null,
    h('details', { class: 'prod-phase-details' }, h('summary', { class: 'pn-meta faint' }, `Etapas ${cDone + pDone}/${CONCEIVE.length + PRODUCE.length}`),
      // st.next é texto para o agente (nomes de ferramentas e ações); a pessoa vê só as etapas
      phaseStrip(ph)));
}

/** Trecho padrão do pedido: clipes selecionados ou o cursor. As palavras (frase citada, tempos, começo/final) têm prioridade no servidor só quando não há seleção. */
function refineTarget() {
  const sel = selectedClips();
  if (sel.length) { const a = Math.min(...sel.map(c => c.start)), b = Math.max(...sel.map(c => c.start + c.duration)); return { args: { selection: { start: a, end: b } }, label: `seleção ${fmtTime(a)}–${fmtTime(b)}` }; }
  return { args: { playhead: state.playhead || 0 }, label: `cursor ${fmtTime(state.playhead || 0)}` };
}
const secs = v => { const s = Math.round(Number(v) || 0); return s < 90 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`; };
const obsUrl = id => apiUrl(`/production/sample?project=${encodeURIComponent(state.projectId)}&obs=${encodeURIComponent(id)}`);
const clip2 = (src, cap) => h('figure', {}, h('video', { src, controls: true, preload: 'metadata', playsinline: true }), h('figcaption', { class: 'pn-meta faint' }, cap));

let targetChip = null;
function refineSection(refs) {
  const target = refineTarget();
  const ta = h('textarea', { rows: 2, placeholder: 'Ex.: essa parte está lenta · não mexa no final · a música no começo está alta', value: refineDraft.text, oninput: e => { refineDraft.text = e.target.value; } });
  const send = act(async () => {
    const text = refineDraft.text.trim(); if (!text) throw new Error('Diga o que ajustar.');
    const r = await prod('refine', { instruction: text, ...refineTarget().args });
    if (r.needsUser) { refineDraft.question = r.question; return; }
    refineDraft.text = ''; refineDraft.question = '';
    if (r.located) setPlayhead(r.located.start);
    toast(r.request?.preserve ? `Trecho protegido ${fmtTime(r.located.start)}–${fmtTime(r.located.end)}` : `Pedido em ${fmtTime(r.located.start)}–${fmtTime(r.located.end)}: o agente conectado continua`);
  });
  const decide = (r, status, message, ok) => act(() => prod('refine', { requestId: r.id, status, message }), ok || { accepted: 'Ajuste aceito', rejected: 'Desfeito: voltou ao antes', cancelled: 'Pedido cancelado', revise: 'Pedido de outra versão enviado' }[status]);
  const revise = (r, answer = false) => () => {
    const inp = h('textarea', { rows: 2, placeholder: answer ? 'Sua resposta ao agente' : 'O que mudar nesta versão?' });
    const m = openModal({ title: answer ? 'Responder ao agente' : 'Outra versão', width: 'min(460px, 92vw)', body: h('div', { class: 'pn' }, h('p', { class: 'pn-quote' }, r.instruction), inp),
      footer: [h('button', { class: 'btn primary', onclick: async () => { const v = inp.value.trim(); if (!v) return; m.close(); await decide(r, 'revise', v, answer ? 'Resposta enviada ao agente' : undefined)(); } }, 'Enviar')] });
  };
  const item = r => h('div', { class: 'pn-card prod-req' },
    h('p', { class: 'pn-quote' }, r.instruction),
    h('div', { class: 'pn-row wrap' },
      r.preserve && r.status === 'accepted' ? chip('protegido', 'ok', { title: 'Ninguém, nem o agente, muda este trecho até você liberar' }) : chip(...(REQ[r.status] || [r.status, ''])),
      h('button', { type: 'button', class: 'btn sm', title: 'Ir para o trecho', onclick: () => setPlayhead(r.start) }, `${fmtTime(r.start)}–${fmtTime(r.end)}`),
      (r.intent || '').split(',').filter(i => INTENT[i]).map(i => chip(INTENT[i], '', { plain: true })),
      r.scope === 'local' && !r.preserve ? chip('só este trecho', '', { plain: true, title: 'Enquanto o pedido estiver aberto, o agente não mexe fora deste trecho (o que vem depois pode só deslocar)' }) : null,
      r.locator?.method ? h('span', { class: 'pn-meta faint' }, LOCATOR[r.locator.method] || '') : null),
    r.responses?.length ? h('p', { class: 'pn-meta' }, r.responses[r.responses.length - 1].message) : null,
    r.before || r.after ? h('div', { class: 'prod-ab' }, r.before ? clip2(obsUrl(r.before.observationId), 'Antes') : null, r.after ? clip2(obsUrl(r.after.observationId), 'Depois') : null) : null,
    r.status === 'needs-user' ? h('div', { class: 'pn-actions' },
      h('button', { class: 'btn sm', disabled: busy, onclick: decide(r, 'cancelled') }, 'Cancelar'),
      h('button', { class: 'btn sm primary', disabled: busy, onclick: revise(r, true) }, 'Responder')) : null,
    r.status === 'proposed' ? h('div', { class: 'pn-actions' },
      h('button', { class: 'btn sm', disabled: busy, title: 'Volta exatamente ao antes', onclick: decide(r, 'rejected') }, 'Desfazer'),
      h('button', { class: 'btn sm', disabled: busy, onclick: revise(r) }, 'Outra versão'),
      h('button', { class: 'btn sm primary', disabled: busy, onclick: decide(r, 'accepted') }, 'Aceitar')) : null,
    ['open', 'in-progress'].includes(r.status) ? h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', disabled: busy, onclick: decide(r, 'cancelled') }, 'Cancelar')) : null);
  const active = refs.filter(r => !['accepted', 'rejected', 'cancelled'].includes(r.status) || (r.preserve && r.status === 'accepted')), past = refs.filter(r => !active.includes(r));
  return h('div', { class: 'pn-card prod-refine' },
    h('div', { class: 'pn-row' }, h('b', { class: 'grow' }, 'Refinar'), targetChip = chip(target.label, '', { plain: true, title: 'Sem seleção, o trecho sai das suas palavras (frase citada, tempos, começo/final) ou do cursor' }),
      hint(h('div', {}, h('p', {}, 'Diga o que quer mudar. O trecho vem da seleção, de uma frase citada, dos tempos ou do cursor.'), h('p', {}, '“Não mexa” protege o trecho. Num ajuste local o agente só mexe ali; você compara antes/depois e aceita, desfaz ou pede outra versão.')))),
    ta,
    refineDraft.question ? h('div', { class: 'pn-banner info' }, h('span', { class: 'grow' }, refineDraft.question)) : null,
    h('div', { class: 'pn-actions' }, h('button', { class: 'btn primary', disabled: busy, onclick: send }, 'Pedir ajuste')),
    active.map(item),
    past.length ? h('details', {}, h('summary', { class: 'pn-meta faint' }, `Anteriores (${past.length})`), past.slice(0, 10).map(item)) : null);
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
  const bpSel = h('select', { onchange: e => { refDraft.blueprintId = e.target.value; } }, h('option', { value: '' }, blueprints.length ? 'Escolha uma ficha' : 'Nenhuma ficha'), blueprints.map(b => h('option', { value: b.id, selected: refDraft.blueprintId === b.id }, b.name)));
  const modeSel = h('select', { onchange: e => { refDraft.mode = e.target.value; } }, MODES.map(([id, label]) => h('option', { value: id, selected: refDraft.mode === id }, label)));
  const feats = h('div', { class: 'pn-row wrap' }, FEATURES.map(([id, label]) => h('label', { class: 'pn-check' }, h('input', { type: 'checkbox', checked: refDraft.features.has(id), onchange: e => { e.target.checked ? refDraft.features.add(id) : refDraft.features.delete(id); } }), label)));
  const measureSel = h('select', {}, h('option', { value: '' }, 'Vídeo de referência importado'), videos.map(m => h('option', { value: m.name }, m.displayName || m.name)));
  const body = h('div', { class: 'pn-section' },
    attached ? h('div', { class: 'pn-banner info' }, h('span', { class: 'grow' }, `${attached.name || attached.blueprintId} · ${(MODES.find(m => m[0] === attached.mode) || [0, attached.mode])[1]} · ${(attached.features || []).length} características`),
      h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm', disabled: busy, onclick: act(() => call('creative_reference', { action: 'detach', reason: 'removida pelo usuário' }), 'Influência da referência removida') }, 'Remover influência'))) : null,
    blueprints.map(b => h('div', { class: 'pn-row' }, h('span', { class: 'grow pn-name' }, b.name), chip(AUTH_LABEL[b.provenance?.authorization?.kind] || b.provenance?.authorization?.kind || '?', '', { plain: true, title: 'Como a referência foi autorizada' }), h('button', { class: 'btn sm', onclick: () => showBlueprint(b.id) }, 'Ver'))),
    blueprints.length ? h('div', { class: 'pn-card' }, field('Ficha da referência', bpSel), field('Modo', modeSel), feats,
      h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm primary', disabled: busy, onclick: act(async () => {
        if (!refDraft.blueprintId) throw new Error('Escolha uma ficha de referência.');
        await call('creative_reference', { action: 'adapt', blueprintId: refDraft.blueprintId, mode: refDraft.mode, features: [...refDraft.features] });
      }, 'Referência aplicada ao plano') }, 'Aplicar à produção'))) : null,
    h('div', { class: 'pn-row' }, h('div', { class: 'grow' }, measureSel), h('button', { class: 'btn sm', disabled: busy || !videos.length, title: 'Mede ritmo, movimento, cor e som do vídeo; o agente escreve a ficha da referência', onclick: () => measureReference(measureSel.value) }, 'Analisar')),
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
    const shown = (state.medias || []).find(m => m.name === mediaName)?.displayName || mediaName;
    openModal({ title: `Linguagem medida · ${shown}`, width: 'min(880px, 94vw)', body: h('div', { class: 'pn' },
      img ? h('img', { src: `data:${img.mimeType};base64,${img.data}`, alt: 'Um quadro por plano da referência', style: { width: '100%' } }) : null,
      h('div', { class: 'pn-row wrap' }, kv.map(([k, v]) => chip(`${k}: ${v}`, '', { plain: true }))),
      h('p', { class: 'pn-meta faint' }, `Peça ao agente para escrever a ficha da referência a partir desta medição (${M.id}): observações, interpretações e técnicas.`)) });
  } catch (e) { toast(e.message, 'error'); }
  finally { busy = false; render(); }
}

async function showBlueprint(id) {
  let b; try { b = await call('creative_reference', { action: 'blueprint-get', blueprintId: id }); b = b.blueprint || b; } catch (e) { toast(e.message, 'error'); return; }
  const dims = Object.entries(b.dimensions || {});
  const m = openModal({ title: b.name, width: 'min(720px, 94vw)', body: h('div', { class: 'pn' },
    h('p', { class: 'pn-meta faint' }, `${b.provenance?.mediaName} · ${AUTH_LABEL[b.provenance?.authorization?.kind] || b.provenance?.authorization?.kind}${b.provenance?.authorization?.note ? ' — ' + b.provenance.authorization.note : ''} · v${b.version}`),
    (b.principles || []).length ? h('div', { class: 'pn-section' }, h('span', { class: 'pn-title' }, 'Princípios'), b.principles.map(p => h('p', { class: 'pn-meta' }, p.text, p.purpose ? h('span', { class: 'pn-meta faint' }, ` — ${p.purpose}`) : null))) : null,
    dims.map(([name, d]) => h('details', { class: 'pn-section' }, h('summary', {}, name, h('span', { class: 'pn-count' }, `${(d.observations || []).length} obs · ${(d.interpretations || []).length} interp.`)),
      (d.observations || []).map(o => h('p', { class: 'pn-meta' }, chip('observado', 'ok', { plain: true }), ' ', o.text)),
      (d.interpretations || []).map(i => h('p', { class: 'pn-meta' }, chip(`interpretação ${Math.round((i.confidence || 0) * 100)}%`, 'warn', { plain: true }), ' ', i.claim)),
      (d.techniques || []).map(t => h('p', { class: 'pn-meta' }, chip('técnica', 'accent', { plain: true }), ' ', t.principle, h('span', { class: 'pn-meta faint' }, ` — ${t.purpose}`))))),
    h('p', { class: 'pn-meta faint' }, 'Não copiar: ', (b.rights?.doNotCopy || []).join(', '))),
  footer: [h('button', { class: 'btn danger', onclick: () => openConfirmModal({
    title: 'Excluir esta ficha?',
    message: 'A ficha de referência será removida. O vídeo de referência não é afetado.',
    danger: true,
    confirmLabel: 'Excluir',
    onConfirm: async () => { await call('creative_reference', { action: 'blueprint-delete', blueprintId: id }); m.close(); load(); }
  }) }, 'Excluir')] });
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
    st.fidelity?.checks?.length ? h('div', { class: 'prod-fidelity' },
      h('div', { class: 'pn-row' }, h('span', { class: 'pn-title grow' }, 'Fiel ao pedido?'), chip(...({ pass: ['sim', 'ok'], attention: ['atenção', 'warn'], fail: ['não', 'danger'] }[st.fidelity.verdict] || [st.fidelity.verdict, '']))),
      st.fidelity.checks.map(k => h('div', { class: 'pn-row', title: k.detail || '' }, chip(...(FID[k.status] || [k.status, ''])), h('span', { class: 'pn-meta prod-fid-label' }, k.label), k.hard ? chip('restrição', '', { plain: true, title: 'Restrição firme do pedido' }) : null, h('span', { class: 'grow pn-meta faint prod-fid-detail' }, k.detail || '')))) : null,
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
      h('div', { class: 'pn-row' }, h('b', { class: 'grow pn-name' }, g === 'default' ? 'Amostras' : g),
        list.some(s => s.kind === 'first-cut') && list.some(s => ['revised', 'final'].includes(s.kind)) ? h('button', { class: 'btn sm', title: 'Primeira edição × revisada em ordem sorteada, sem rótulo', onclick: () => blindModal(g) }, 'Comparar às cegas') : null,
        h('button', { class: 'btn sm', onclick: () => humanReviewModal(g, list) }, 'Avaliar')),
      h('div', { class: 'prod-samples' }, list.map(s => h('figure', {}, h('video', { src: apiUrl(`/production/sample?project=${encodeURIComponent(state.projectId)}&run=${encodeURIComponent(st.run.id)}&sample=${encodeURIComponent(s.id)}`), controls: true, preload: 'metadata', playsinline: true }), h('figcaption', { class: 'pn-meta faint' }, `${SAMPLE_KIND[s.kind] || s.kind}${s.duration ? ' · ' + fmtTime(s.duration) : ''}`)))))),
    h('div', { class: 'pn-row' }, chip(hr.length ? `${hr.length} avaliação(ões) humana(s)` : 'não validado por humano', hr.length ? 'ok' : 'warn'), h('span', { class: 'grow' })),
    hr.slice(-3).map(r => r.blind
      ? h('p', { class: 'pn-meta' }, `${r.reviewer} (às cegas): preferiu ${r.blind.preferredKind === 'equal' ? 'nenhuma' : SAMPLE_KIND[r.blind.preferredKind] || '—'} · geral ${SAMPLE_KIND[r.blind.A.kind] || r.blind.A.kind} ${r.blind.A.ratings.overall ?? '—'} × ${SAMPLE_KIND[r.blind.B.kind] || r.blind.B.kind} ${r.blind.B.ratings.overall ?? '—'}`, r.wouldPublish ? ` · publicaria: ${PUBLISH[r.wouldPublish]}` : '')
      : h('p', { class: 'pn-meta' }, `${r.reviewer}: `, Object.entries(r.ratings || {}).map(([k, v]) => `${critLabel(k)} ${v}`).join(' · '), r.approved === true ? ' · aprovado' : r.approved === false ? ' · não aprovado' : '')),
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

/** Benchmark humano às cegas (E6): o servidor sorteia a ordem; a pessoa vê só A e B, nunca qual é a revisada. */
async function blindModal(group) {
  let pair; try { pair = (await prod('blind-pair', { group })).pair; } catch (e) { toast(e.message, 'error'); return; }
  const src = id => apiUrl(`/production/sample?project=${encodeURIComponent(state.projectId)}&run=${encodeURIComponent(data.st.run.id)}&sample=${encodeURIComponent(id)}`);
  const ratings = { A: {}, B: {} };
  const stars = (side, k, label) => h('div', { class: 'prod-stars', role: 'group', 'aria-label': `${label} ${side}` }, [1, 2, 3, 4, 5].map(n => h('button', { type: 'button', class: 'btn sm prod-star', 'aria-label': `${label} ${side}: ${n}`,
    onclick: e => { ratings[side][k] = n; e.currentTarget.parentElement.querySelectorAll('.prod-star').forEach((b, i) => b.classList.toggle('on', i < n)); } }, String(n))));
  const grid = h('div', { class: 'prod-blind-grid' }, h('span', {}), h('b', { class: 'pn-meta' }, 'A'), h('b', { class: 'pn-meta' }, 'B'),
    CRITERIA.flatMap(([k, label]) => [h('span', { class: 'pn-meta' }, label), stars('A', k, label), stars('B', k, label)]));
  const sel = (opts, ph) => h('select', { 'aria-label': ph }, [['', ph], ...opts].map(([v, l]) => h('option', { value: v }, l)));
  const preferred = sel([['A', 'A'], ['B', 'B'], ['equal', 'Iguais']], 'Qual você prefere?');
  const publish = sel([['yes', 'Sim'], ['with-changes', 'Com ajustes'], ['no', 'Não']], 'Publicaria a melhor?');
  const manual = sel([['none', 'Nenhum'], ['minor', 'Pequeno'], ['major', 'Grande']], 'Trabalho manual que faltaria');
  const txt = ph => h('input', { type: 'text', placeholder: ph, 'aria-label': ph });
  const problem = txt('Principal problema'), quality = txt('Principal qualidade'), segment = txt('Trecho a corrigir (ex.: 0:12–0:18)'), work = txt('O que você faria à mão'), who = txt('Seu nome');
  const sec = t => t.includes(':') ? t.split(':').reduce((a, x) => a * 60 + Number(x.replace(',', '.')), 0) : Number(t.replace(',', '.'));
  const m = openModal({ title: 'Comparação às cegas', width: 'min(780px, 96vw)', body: h('div', { class: 'pn' },
    h('div', { class: 'prod-ab' }, clip2(src(pair.A), 'A'), clip2(src(pair.B), 'B')),
    grid, h('div', { class: 'pn-grid2' }, preferred, publish, manual, segment), problem, quality, work, who),
  footer: [h('button', { class: 'btn primary', onclick: async () => {
    try {
      if (!Object.keys(ratings.A).length || !Object.keys(ratings.B).length) { toast('Dê notas de 1 a 5 para A e para B.', 'error'); return; }
      const seg = segment.value.match(/(\d+(?::\d+)?(?:[.,]\d+)?)\s*[–-]\s*(\d+(?::\d+)?(?:[.,]\d+)?)/);
      await prod('human-review', { pairId: pair.id, group, versions: ratings, preferred: preferred.value || undefined, wouldPublish: publish.value || undefined, manualInterventionNeeded: manual.value || undefined,
        mainProblem: problem.value, mainQuality: quality.value, segmentToFix: seg ? { start: sec(seg[1]), end: sec(seg[2]), note: segment.value } : (segment.value || undefined), manualWork: work.value, reviewer: who.value || 'pessoa' });
      m.close(); toast('Avaliação às cegas registrada'); load();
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
      r.fidelity ? h('p', { class: 'pn-meta' }, `Fidelidade ao pedido: ${({ pass: 'atende', attention: 'atenção', fail: 'fora do pedido' })[r.fidelity.verdict] || r.fidelity.verdict}`, ` · ${r.fidelity.checks.filter(c => c.status === 'pass').length}/${r.fidelity.checks.length} critérios ok`) : null,
      r.benchmark?.blindReviews ? h('p', { class: 'pn-meta' }, `Às cegas (${r.benchmark.blindReviews}): preferência `, Object.entries(r.benchmark.preferred).map(([k, n]) => `${k === 'equal' ? 'iguais' : SAMPLE_KIND[k] || k} ${n}`).join(' · '),
        ' · satisfação geral ', Object.entries(r.benchmark.meanRatings).map(([k, a]) => `${SAMPLE_KIND[k] || k} ${a.overall ?? '—'}`).join(' × ')) : h('p', { class: 'pn-meta faint' }, r.benchmark?.note || ''),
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

let feedTimer = null, targetTimer = null;
// o trecho padrão do pedido acompanha cursor e seleção sem redesenhar o painel (os vídeos de antes/depois não recarregam)
const syncTarget = () => { clearTimeout(targetTimer); targetTimer = setTimeout(() => { if (targetChip?.isConnected) targetChip.textContent = refineTarget().label; }, 150); };
on('playhead', syncTarget); on('selection', syncTarget);
on('creative-changed', event => { if (!['production', 'direction-request'].includes(event?.kind) || !host?.isConnected) return; clearTimeout(feedTimer); feedTimer = setTimeout(load, 400); });
on('project', () => { data = null; blueprints = []; if (host?.isConnected) productionRunView(); });
