// Direção criativa pelo usuário: escolher um trecho da timeline, dizer em linguagem natural o que quer
// ("deixa essa parte mais interessante", "aqui prefiro só o apresentador"), proteger o que já está bom,
// ver as versões que o agente propôs, comparar e voltar. Mesmas operações do MCP (creative_direction);
// a interface não tem modelo próprio: os pedidos ficam registrados para o agente conectado.
// Ordem da tela: primeiro o pedido (o que se faz aqui o tempo todo), depois os pedidos em andamento;
// preferências, trechos protegidos e o plano do agente ficam em seções recolhíveis.
// Preferências moram só aqui: as deste projeto (editorial_preferences) e as que valem para todos os vídeos do
// workspace (creative_preferences: o que o usuário ensinou ou aceitou de uma sugestão do agente).
import { state, h, api, toast, reloadTimeline, selectedClips, snapFrame, fmtTime, on, commit, whenIdle } from './store.js';
import { openModal, openMenu, chip, field, hint, iconEl } from './ui.js';

const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const QUICK = ['Deixa essa parte mais interessante.', 'Mostre melhor o que estou explicando.', 'Melhore o ritmo.', 'Menos animação.', 'Aqui prefiro só o apresentador falando.', 'Essa parte ficou genérica.', 'Quero algo completamente diferente.', 'Mais demonstração real.', 'Essa composição está ótima, preserve.', 'Essa animação ficou genérica.', 'Quero algo mais cinematográfico.', 'Não gostei dessa transição.', 'Refaça apenas os próximos quinze segundos.'];
const STATUS = { open: ['Aguardando o agente', 'info'], 'in-progress': ['Agente trabalhando', 'info', true], proposed: ['Versão proposta', 'accent'], 'needs-user': ['Precisa da sua decisão', 'warn'], accepted: ['Aceito', 'ok'], rejected: ['Rejeitado', ''], cancelled: ['Cancelado', ''] };
const BEAT = { approved: ['aprovado', 'ok'], 'needs-revision': ['revisar', 'warn'] };
const CAPTION_LABELS = { free: 'A IA decide', none: 'Sem legendas', selective: 'Só destaques', full: 'Legendas completas' };
const CAPTION_HINT = { none: 'Nenhuma legenda. A transcrição continua servindo para entender, buscar e cortar.', selective: 'Só frases ou palavras escolhidas aparecem na tela.', full: 'A fala inteira é legendada.', free: 'A IA escolhe o tratamento de texto; legenda completa só com justificativa.' };
const INTENSITY_LABELS = { '': 'A IA decide', minimal: 'Mínima', restrained: 'Contida', balanced: 'Equilibrada', expressive: 'Expressiva', bold: 'Intensa' };
const NL = String.fromCharCode(10);
const SCOPE_LABEL = { project: 'só neste projeto', user: 'em todos os vídeos', style: 'num estilo', technical: 'correção técnica', 'general-proposal': 'sugestão geral' };
let prefs = null, prefsDraft = null, learned = null, lesson = '';
let mount, projectId = null, data = { requests: [], takes: [], protections: [], plan: null, auditions: [] }, range = null, instruction = '', busy = false, revising = null, revision = '';
const openSections = new Set();

function defaultRange() {
  const sel = selectedClips();
  if (sel.length) return { start: Math.min(...sel.map(c => c.start)), end: Math.max(...sel.map(c => c.start + c.duration)) };
  const t = snapFrame(state.playhead || 0), d = state.timeline?.duration || 0;
  return { start: t, end: Math.min(d || t + 15, t + 15) };
}
async function load() {
  const pid = state.projectId;
  const [req, takes, prot, plan, pr, visual] = await Promise.all([call('creative_direction', { action: 'requests' }), call('creative_direction', { action: 'takes' }), call('creative_direction', { action: 'protections' }), call('creative_direction', { action: 'plan' }), call('editorial_preferences', { action: 'get' }).catch(() => null), call('visual_pipeline', { action: 'direction-list' }).catch(() => null)]);
  if (pid !== state.projectId) return;
  if (pr?.preferences) { prefs = pr.preferences; if (!prefsDraft) prefsDraft = { ...prefs, restrictionsText: (prefs.restrictions || []).join(NL) }; }
  learned = pr?.learned || null;
  data = { requests: req.requests.slice().reverse(), takes: takes.takes, protections: prot.protectedRanges, plan, auditions: visual?.auditions || [] };
  render();
}

async function showAudition(id) {
  const proposal = await call('visual_pipeline', { action: 'direction-get', auditionId: id });
  const image = proposal._images?.[0];
  const comment = h('textarea', { rows: 2, placeholder: 'Observação opcional sobre esta comparação', 'aria-label': 'Observação visual' });
  const result = h('p', { class: 'pn-meta', role: 'status' });
  const review = decision => async () => {
    const observation = comment.value.trim() || (decision === 'accept' ? 'Proposta aprovada na interface.' : 'Proposta descartada na interface.');
    try {
      await whenIdle();
      const saved = await call('visual_pipeline', { action: 'direction-review', auditionId: id, decision, observation });
      actions.remove();
      comment.readOnly = true;
      result.textContent = saved.status === 'accepted' ? 'Proposta aplicada à timeline.' : 'Proposta descartada.';
      if (saved.status === 'accepted') await reloadTimeline(true);
      await load();
    } catch (error) { result.textContent = error.message; }
  };
  const actions = h('div', { class: 'pn-actions' },
    h('button', { class: 'btn primary', onclick: review('accept') }, 'Aplicar proposta'),
    h('button', { class: 'btn', onclick: review('reject') }, 'Descartar'));
  const canReview = proposal.status === 'ready' && proposal.expectedRevision === state.timeline?.revision;
  openModal({ title: 'Comparação visual', width: 'min(880px, 92vw)', body: h('div', { class: 'pn dir-modal' },
    h('p', { class: 'pn-meta' }, proposal.intent), image ? h('img', { src: `data:${image.mimeType};base64,${image.data}`, alt: 'Quadros originais à esquerda e proposta à direita', style: { width: '100%' } }) : null,
    proposal.note ? h('p', { class: 'pn-meta' }, proposal.note) : null,
    canReview ? comment : null, canReview ? actions : null, result) });
  if (!canReview && proposal.status === 'ready') result.textContent = 'A timeline mudou. Peça uma nova comparação antes de aplicar.';
}
async function work(fn) { if (busy) return; busy = true; render(); try { await fn(); } catch (e) { toast(e.message, true); } finally { busy = false; await load().catch(() => {}); } }
const num = (k, label) => h('input', { type: 'number', step: '0.1', min: 0, value: range[k].toFixed(2), class: 'dir-num', 'aria-label': label, title: label, oninput: e => { range[k] = Math.max(0, Number(e.target.value) || 0); } });
const next15 = () => { const t = snapFrame(state.playhead || 0); range = { start: t, end: Math.min(state.timeline.duration, t + 15) }; };
const section = (key, title, count, ...children) => h('details', { class: 'pn-section', open: openSections.has(key), ontoggle: e => { e.currentTarget.open ? openSections.add(key) : openSections.delete(key); } }, h('summary', {}, title, count != null ? h('span', { class: 'pn-count' }, String(count)) : null), ...children);

function send(preserve) {
  return work(async () => {
    const text = preserve ? (instruction.trim() || 'Mantenha esse trecho exatamente como está.') : instruction.trim();
    if (!text) throw new Error('Escreva o que você quer para este trecho');
    if (range.end <= range.start) throw new Error('O fim do trecho precisa ser depois do início');
    await call('creative_direction', { action: 'request-create', start: range.start, end: range.end, instruction: text, preserve });
    instruction = '';
    if (preserve) await reloadTimeline(true);
    toast(preserve ? 'Trecho protegido: o agente não pode alterá-lo.' : 'Pedido registrado para o agente.');
  });
}
async function showTake(t) {
  const o = t.observationId ? await call('creative_review', { action: 'observation', observationId: t.observationId, imageLimit: 2 }).catch(() => null) : null;
  openModal({ title: `Versão: ${t.label}`, width: 'min(1100px, 94vw)', body: h('div', { class: 'pn dir-modal' },
    h('div', { class: 'pn-meta' }, `${fmtTime(t.start)}–${fmtTime(t.end)} · ${t.clips} clipe(s) · ${t.from === 'agent' ? 'proposta do agente' : 'salva por você'} · ${new Date(t.at).toLocaleString()}`),
    t.note ? h('blockquote', { class: 'pn-quote' }, t.note) : null,
    ...(o?._images || []).map(i => h('img', { src: `data:${i.mimeType};base64,${i.data}`, style: { width: '100%', borderRadius: '6px' } })),
    o?.flags?.length ? h('ul', { class: 'dir-flags' }, o.flags.slice(0, 12).map(f => h('li', { class: f.severity }, `${f.code} · ${f.t?.toFixed?.(2) ?? ''} s — ${f.detail}`))) : h('div', { class: 'pn-meta faint' }, o ? 'Nenhum sinal técnico.' : 'Sem observação gravada.')) });
}
async function compare(a, b) {
  const r = await call('creative_direction', { action: 'take-compare', a: a.id, b: b.id, samples: 6 });
  const img = r._images?.[0];
  openModal({ title: `Comparar: ${a.label} × ${b.label}`, width: 'min(1100px, 94vw)', body: h('div', { class: 'pn dir-modal' },
    h('div', { class: 'pn-meta' }, 'Esquerda = A, direita = B, nos mesmos instantes. As medições não dizem qual é melhor; decida pelo que o trecho precisa comunicar.'),
    img ? h('img', { src: `data:${img.mimeType};base64,${img.data}`, style: { width: '100%', borderRadius: '6px' } }) : null,
    h('div', { class: 'pn-meta faint' }, `Movimento médio A ${r.measurements.motionMean.a} · B ${r.measurements.motionMean.b} · cortes A ${r.measurements.cuts.a} · B ${r.measurements.cuts.b}. Clipes alterados: ${r.clipDiff.changed.join(', ') || '—'}; novos: ${r.clipDiff.added.join(', ') || '—'}; removidos: ${r.clipDiff.removed.join(', ') || '—'}.`)) });
}

function requestCard(r) {
  const takes = data.takes.filter(t => t.requestId === r.id);
  const decided = ['accepted', 'rejected', 'cancelled'].includes(r.status);
  const [label, tone, working] = STATUS[r.status] || [r.status, ''];
  return h('div', { class: `pn-card dir-req ${r.status}${decided ? ' is-muted' : ''}` },
    h('div', { class: 'pn-row' }, h('div', { class: 'pn-name grow' }, `${fmtTime(r.start)} – ${fmtTime(r.end)}`), r.from === 'agent' ? chip('do agente', '', { plain: true }) : null, chip(label, tone, { busy: working })),
    h('blockquote', { class: 'pn-quote' }, r.instruction, ...(r.revisions || []).map(x => h('div', { class: 'pn-meta faint' }, `↳ Revisão: ${x.instruction}`))),
    ...(r.responses || []).slice(-3).map(x => h('div', { class: 'pn-meta' }, h('b', {}, x.from === 'agent' ? 'Agente: ' : 'Você: '), `${x.message || ''}${x.takeId ? ' (nova versão)' : ''}`)),
    takes.length ? h('div', { class: 'dir-takes' }, takes.map(t => h('div', { class: 'pn-row' },
      h('span', { class: 'pn-meta grow' }, t.label), r.chosenTakeId === t.id ? chip('escolhida', 'ok', { plain: true }) : null,
      h('button', { class: 'btn sm', onclick: () => showTake(t).catch(e => toast(e.message, true)) }, 'Ver'),
      takes.length > 1 ? h('button', { class: 'btn sm', onclick: () => compare(takes[takes.length - 1], t).catch(e => toast(e.message, true)) }, 'Comparar') : null,
      h('button', { class: 'btn sm', onclick: () => work(async () => { await call('creative_direction', { action: 'take-restore', takeId: t.id }); await call('creative_direction', { action: 'request-update', requestId: r.id, chosenTakeId: t.id, message: `Voltei para "${t.label}"` }); await reloadTimeline(true); toast('Versão restaurada.'); }) }, 'Usar esta')))) : null,
    !decided && revising === r.id ? h('div', { class: 'pn-section' },
      h('textarea', { rows: 2, placeholder: 'O que mudar nesta proposta? Ex.: “mantém a ideia, mas entra mais cedo”', value: revision, oninput: e => { revision = e.target.value; } }),
      h('div', { class: 'pn-actions' },
        h('button', { class: 'btn sm primary', onclick: () => work(async () => { if (!revision.trim()) throw new Error('Escreva o que mudar'); await call('creative_direction', { action: 'request-update', requestId: r.id, status: 'revise', message: revision.trim() }); revising = null; revision = ''; toast('Revisão enviada ao agente.'); }) }, 'Enviar revisão'),
        h('button', { class: 'btn sm', onclick: () => { revising = null; revision = ''; render(); } }, 'Voltar'))) : null,
    !decided && revising !== r.id ? h('div', { class: 'pn-actions' },
      h('button', { class: 'btn sm primary', title: 'Mantém a versão que está na timeline (ou a escolhida)', onclick: () => work(async () => { await call('creative_direction', { action: 'request-update', requestId: r.id, status: 'accepted', ...(r.chosenTakeId ? { chosenTakeId: r.chosenTakeId } : {}) }); await reloadTimeline(true); }) }, 'Aceitar'),
      h('button', { class: 'btn sm', title: 'Pede outra tentativa ao agente com a sua observação', onclick: () => { revising = r.id; revision = ''; render(); } }, 'Pedir ajuste'),
      h('button', { class: 'btn sm', title: r.baselineTakeId ? 'Descarta a proposta e volta o trecho ao estado de antes do pedido' : 'Descarta a proposta', onclick: () => work(async () => { const x = await call('creative_direction', { action: 'request-update', requestId: r.id, status: 'rejected' }); await reloadTimeline(true); toast(x.restored && !x.restored.unchanged ? 'Trecho voltou ao estado de antes do pedido.' : 'Pedido rejeitado.'); }) }, 'Rejeitar'),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn sm ghost', onclick: () => work(() => call('creative_direction', { action: 'request-update', requestId: r.id, status: 'cancelled' })) }, 'Cancelar')) : null);
}

// Preferências da edição: o que o usuário quer (o agente lê antes de planejar). Transcrição não é legenda.
function prefsSection() {
  if (!prefsDraft) return h('div', { class: 'pn-meta faint' }, 'Carregando preferências…');
  const d = prefsDraft, sel = (k, labels) => h('select', { onchange: e => { d[k] = e.target.value; render(); } }, Object.entries(labels).map(([v, l]) => h('option', { value: v, selected: (d[k] || (k === 'captions' ? 'free' : '')) === v }, l)));
  const txt = (k, ph) => h('input', { type: 'text', placeholder: ph, value: d[k] || '', oninput: e => { d[k] = e.target.value; } });
  const save = () => work(async () => {
    const restrictions = String(d.restrictionsText || '').split(/[;\n]/).map(x => x.trim()).filter(Boolean);
    const r = await call('editorial_preferences', { action: 'set', expectedRevision: prefs?.revision, preferences: { captions: d.captions || 'free', intensity: d.intensity || null, pace: d.pace || null, style: d.style || null, goal: d.goal || null, textPolicy: d.textPolicy || null, restrictions } });
    prefs = r.preferences; prefsDraft = { ...prefs, restrictionsText: (prefs.restrictions || []).join(NL) };
    toast(r.changed.length ? 'Preferências salvas: o agente segue estas escolhas.' : 'Nada mudou.');
  });
  return h('div', { class: 'pn-section dir-prefs' },
    h('div', { class: 'pn-grid2' }, field('Legendas', sel('captions', CAPTION_LABELS)), field('Intensidade', sel('intensity', INTENSITY_LABELS))),
    h('div', { class: 'pn-meta faint' }, CAPTION_HINT[d.captions || 'free']),
    field('Objetivo do vídeo', txt('goal', 'Ex.: explicar o recurso para iniciantes')),
    field('Estilo', txt('style', 'Ex.: documental e elegante')),
    field('Ritmo', txt('pace', 'Ex.: alta retenção sem efeitos exagerados')),
    field('Texto na tela', txt('textPolicy', 'Ex.: só em informações importantes')),
    field('O que evitar', h('textarea', { rows: 2, placeholder: 'Uma restrição por linha. Ex.: sem fundos escuros', value: d.restrictionsText || '', oninput: e => { d.restrictionsText = e.target.value; } })),
    h('div', { class: 'pn-actions' }, h('button', { class: 'btn sm primary', disabled: busy, onclick: save }, 'Salvar preferências'), prefs?.updatedAt ? h('span', { class: 'pn-meta faint' }, `salvas em ${new Date(prefs.updatedAt).toLocaleDateString()}`) : null),
    learnedBlock());
}

// Para todos os vídeos: lições do workspace (creative_preferences). O que a pessoa escreve aqui já vale (proposta +
// ativação); o que o agente sugeriu espera um Aceitar. Uma sugestão geral vira lição de todos os vídeos ao ser aceita.
function learnedBlock() {
  if (!learned) return null;
  const L = (action, args) => call('creative_preferences', { action, ...args });
  const keep = (feedback, category, rev) => L('propose', { feedback, category, scope: 'user', expectedRevision: rev }).then(p => L('activate', { preferenceId: p.entries[p.entries.length - 1].id, expectedRevision: p.revision }));
  const add = () => work(async () => {
    const text = lesson.trim(); if (!text) { toast('Escreva o que o agente deve seguir.', true); return; }
    await keep(text, undefined, learned.revision); lesson = '';
    toast('Guardado: o agente segue isso em todos os seus vídeos.');
  });
  const accept = e => work(async () => {
    if (e.scope !== 'general-proposal') await L('activate', { preferenceId: e.id, expectedRevision: learned.revision });
    else { const a = await keep(e.feedback, e.category, learned.revision); await L('reject', { preferenceId: e.id, expectedRevision: a.revision }); }
    toast('Aceito: o agente passa a seguir isso.');
  });
  const item = (e, ...actions) => h('div', { class: 'pn-row' }, h('span', { class: 'pn-meta grow' }, e.feedback, h('span', { class: 'faint' }, ` · ${SCOPE_LABEL[e.scope] || e.scope}`)), ...actions);
  return h('div', { class: 'pn-section dir-learned' },
    h('div', { class: 'pn-title' }, 'Para todos os seus vídeos', learned.active.length ? h('span', { class: 'pn-count' }, String(learned.active.length)) : null),
    h('div', { class: 'pn-meta faint' }, 'O que você ensinar aqui vale em todos os projetos deste espaço de trabalho.'),
    learned.pending.length ? [h('div', { class: 'pn-meta' }, h('b', {}, 'Sugestões do agente')), learned.pending.map(e => item(e,
      h('button', { class: 'btn sm', disabled: busy, onclick: () => accept(e) }, 'Aceitar'),
      h('button', { class: 'btn sm ghost', disabled: busy, onclick: () => work(() => L('reject', { preferenceId: e.id, expectedRevision: learned.revision })) }, 'Recusar')))] : null,
    learned.active.map(e => item(e, h('button', { class: 'btn sm ghost', disabled: busy, title: 'O agente deixa de seguir isto', onclick: () => work(() => L('retire', { preferenceId: e.id, expectedRevision: learned.revision })) }, 'Remover'))),
    h('div', { class: 'pn-row' }, h('input', { type: 'text', class: 'grow', placeholder: 'Ex.: prefiro títulos discretos e a trilha mais baixa', 'aria-label': 'Preferência para todos os vídeos', value: lesson, oninput: e => { lesson = e.target.value; }, onkeydown: e => { if (e.key === 'Enter') { e.target.blur(); add(); } } }),
      h('button', { class: 'btn sm', disabled: busy, onclick: add }, 'Guardar')));
}

function render() {
  if (!mount) return;
  if (mount.contains(document.activeElement) && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  range ||= defaultRange();
  const brief = data.plan?.brief, beats = data.plan?.beats || [], pending = data.requests.filter(r => !['accepted', 'rejected', 'cancelled'].includes(r.status)).length;
  // sugestões prontas: um botão que abre a lista, em vez de uma fileira de frases no painel
  const suggest = e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, QUICK.map(q => ({ label: q, action: () => { instruction = q; if (/quinze/.test(q)) next15(); render(); } }))); };
  mount.replaceChildren(...[
    h('div', { class: 'pn-head' }, h('b', {}, 'Direção'), hint('Diga com suas palavras o que mudar num trecho. O agente guarda a versão atual antes de mexer; você compara as propostas e volta quando quiser. “Proteger” impede o agente de alterar o trecho.')),
    h('div', { class: 'pn-card' },
      h('div', { class: 'pn-field' }, h('span', {}, 'Trecho'), h('div', { class: 'dir-range' }, num('start', 'Início do trecho, em segundos'), h('span', { class: 'pn-meta' }, 'até'), num('end', 'Fim do trecho, em segundos'), h('span', { class: 'pn-meta' }, 's'), h('span', { class: 'spacer' }),
        h('button', { class: 'btn sm', title: 'Usar os clipes selecionados (ou 15 s a partir do cursor)', onclick: () => { range = defaultRange(); render(); } }, 'Seleção'),
        h('button', { class: 'btn sm', title: 'Do cursor até +15 s', onclick: () => { next15(); render(); } }, '+15 s'))),
      h('div', { class: 'pn-field' }, h('span', { class: 'pn-label-row' }, 'O que mudar', h('button', { type: 'button', class: 'pn-link', 'aria-haspopup': 'menu', onclick: suggest }, 'Sugestões', iconEl('chevron', 11))),
        h('textarea', { rows: 3, placeholder: 'Ex.: mostre melhor o que estou explicando', 'aria-label': 'O que mudar neste trecho', value: instruction, oninput: e => { instruction = e.target.value; } })),
      h('button', { class: 'btn primary block', disabled: busy, onclick: () => send(false) }, busy ? 'Enviando…' : 'Pedir ao agente'),
      h('div', { class: 'pn-actions' },
        h('button', { class: 'btn sm', disabled: busy, title: 'Protege o trecho: o agente não pode alterá-lo sem sua liberação', onclick: () => send(true) }, 'Proteger trecho'),
        h('button', { class: 'btn sm', disabled: busy, title: 'Guarda o estado atual do trecho para comparar ou voltar depois', onclick: () => work(async () => { await call('creative_direction', { action: 'take-save', start: range.start, end: range.end, label: `Minha versão ${new Date().toLocaleTimeString()}` }); toast('Versão salva.'); }) }, 'Salvar versão'))),
    data.requests.length ? h('div', { class: 'pn-section' }, h('div', { class: 'pn-title' }, 'Pedidos', pending ? h('span', { class: 'pn-count' }, `${pending} em aberto`) : null),
      data.requests.slice(0, 30).map(requestCard)) : null,
    data.auditions.length ? section('visual', 'Comparações visuais', data.auditions.length, data.auditions.map(a => h('div', { class: 'pn-row' },
      h('span', { class: 'grow pn-meta' }, a.intent), chip({ ready: 'A revisar', accepted: 'Aplicada', rejected: 'Descartada' }[a.status] || a.status, '', { plain: true }),
      h('button', { class: 'btn sm', onclick: () => showAudition(a.id).catch(e => toast(e.message, true)) }, 'Comparar')))) : null,
    section('prefs', 'Preferências', null, prefsSection()),
    section('protected', 'Trechos protegidos', data.protections.length || null,
      data.protections.length ? data.protections.map(p => h('div', { class: 'pn-row' },
        h('span', { class: 'pn-meta grow' }, h('b', {}, `${fmtTime(p.start)} – ${fmtTime(p.end)} `), p.note || ''), p.granted ? chip('liberado', 'warn', { plain: true, title: 'Liberado temporariamente para o agente' }) : null,
        h('button', { class: 'btn sm', onclick: () => work(async () => { commit({ type: 'unprotectRange', rangeId: p.id }, 'Trecho desprotegido'); await whenIdle(); }) }, 'Desproteger'))) : h('div', { class: 'pn-meta faint' }, 'Nenhum trecho protegido.')),
    section('plan', 'Plano do agente', beats.length || null,
      brief ? h('div', { class: 'pn-card' }, h('div', { class: 'pn-meta' }, h('b', {}, 'Sobre: '), brief.about || '—'), h('div', { class: 'pn-meta' }, h('b', {}, 'Mensagem: '), brief.message || '—'), brief.visualLanguage ? h('div', { class: 'pn-meta' }, h('b', {}, 'Linguagem: '), typeof brief.visualLanguage === 'string' ? brief.visualLanguage : Object.values(brief.visualLanguage).join(' · ')) : null) : h('div', { class: 'pn-meta faint' }, 'O agente ainda não escreveu o plano.'),
      beats.length ? h('div', { class: 'dir-beats' }, beats.slice(0, 80).map(b => h('div', { class: `dir-beat ${b.status}`, title: b.rationale || 'Clique para usar este trecho no pedido', onclick: () => { range = { start: b.start, end: b.end }; render(); } },
        h('span', { class: 'dir-beat-time' }, `${fmtTime(b.start)}`), h('span', {}, b.intent || (b.intents || []).map(i => i.kind).join(' · ') || '—'), chip(b.treatment?.kind || '—', '', { plain: true, title: 'Tratamento escolhido' }), BEAT[b.status] ? chip(BEAT[b.status][0], BEAT[b.status][1], { plain: true }) : chip(b.status, '', { plain: true })))) : null)
  ].filter(Boolean));
}

export function directionTab() {
  mount = h('div', { class: 'pn direction-panel' });
  if (projectId !== state.projectId) { projectId = state.projectId; range = null; prefs = null; prefsDraft = null; learned = null; lesson = ''; data = { requests: [], takes: [], protections: [], plan: null, auditions: [] }; }
  load().catch(e => toast(e.message, true));
  render();
  return [mount];
}
on('selection', () => { if (state.libraryTab === 'direction' && selectedClips().length) { range = defaultRange(); render(); } });
on('creative-changed', event => { if (state.libraryTab === 'direction' && event?.kind === 'visual-audition') load().catch(() => {}); });
