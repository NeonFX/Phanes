// Direção criativa pelo usuário: escolher um trecho da timeline, dizer em linguagem natural o que quer
// ("deixa essa parte mais interessante", "aqui prefiro só o apresentador"), proteger o que já está bom,
// ver as versões que o agente propôs, comparar e voltar. Mesmas operações do MCP (creative_direction);
// a interface não tem modelo próprio: os pedidos ficam registrados para o agente conectado.
import { state, h, api, toast, reloadTimeline, selectedClips, snapFrame, fmtTime, on, commit, whenIdle } from './store.js';
import { openModal } from './ui.js';

const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const QUICK = ['Essa parte ficou genérica.', 'Quero algo completamente diferente.', 'Menos animação.', 'Mais demonstração real.', 'Melhore o ritmo.', 'Essa composição está ótima, preserve.', 'Deixa essa parte mais interessante.', 'Essa animação ficou genérica.', 'Quero algo mais cinematográfico.', 'Não gostei dessa transição.', 'Mostre melhor o que estou explicando.', 'Aqui prefiro só o apresentador falando.', 'Refaça apenas os próximos quinze segundos.'];
const STATUS = { open: 'Aguardando agente', 'in-progress': 'Agente trabalhando', proposed: 'Versão proposta', 'needs-user': 'Agente pediu sua decisão', accepted: 'Aceito', rejected: 'Rejeitado', cancelled: 'Cancelado' };
const CAPTION_LABELS = { free: 'Direção livre da IA', none: 'Sem legendas', selective: 'Destaques seletivos', full: 'Legendas completas' };
const INTENSITY_LABELS = { '': 'A IA decide', minimal: 'Mínima', restrained: 'Contida', balanced: 'Equilibrada', expressive: 'Expressiva', bold: 'Intensa' };
const NL = String.fromCharCode(10);
let prefs = null, prefsDraft = null;
let mount, projectId = null, data = { requests: [], takes: [], protections: [], plan: null }, range = null, instruction = '', busy = false, revising = null, revision = '';

function defaultRange() {
  const sel = selectedClips();
  if (sel.length) return { start: Math.min(...sel.map(c => c.start)), end: Math.max(...sel.map(c => c.start + c.duration)) };
  const t = snapFrame(state.playhead || 0), d = state.timeline?.duration || 0;
  return { start: t, end: Math.min(d || t + 15, t + 15) };
}
async function load() {
  const pid = state.projectId;
  const [req, takes, prot, plan, pr] = await Promise.all([call('creative_direction', { action: 'requests' }), call('creative_direction', { action: 'takes' }), call('creative_direction', { action: 'protections' }), call('creative_direction', { action: 'plan' }), call('editorial_preferences', { action: 'get' }).catch(() => null)]);
  if (pid !== state.projectId) return;
  if (pr?.preferences) { prefs = pr.preferences; if (!prefsDraft) prefsDraft = { ...prefs, restrictionsText: (prefs.restrictions || []).join(NL) }; }
  data = { requests: req.requests.slice().reverse(), takes: takes.takes, protections: prot.protectedRanges, plan };
  render();
}
async function work(fn) { if (busy) return; busy = true; render(); try { await fn(); } catch (e) { toast(e.message, true); } finally { busy = false; await load().catch(() => {}); } }
const num = (v, k) => h('input', { type: 'number', step: '0.1', min: 0, value: range[k].toFixed(2), class: 'dir-num', oninput: e => { range[k] = Math.max(0, Number(e.target.value) || 0); } });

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
  openModal({ title: `Versão: ${t.label}`, width: 'min(1100px, 94vw)', body: h('div', { class: 'dir-modal' },
    h('div', { class: 'note' }, `${fmtTime(t.start)}–${fmtTime(t.end)} · ${t.clips} clipe(s) · ${t.from === 'agent' ? 'proposta do agente' : 'salva por você'} · ${new Date(t.at).toLocaleString()}`),
    t.note ? h('p', {}, t.note) : null,
    ...(o?._images || []).map(i => h('img', { src: `data:${i.mimeType};base64,${i.data}`, style: { width: '100%', marginTop: '6px' } })),
    o?.flags?.length ? h('ul', { class: 'dir-flags' }, o.flags.slice(0, 12).map(f => h('li', { class: f.severity }, `${f.code} · ${f.t?.toFixed?.(2) ?? ''} s — ${f.detail}`))) : h('div', { class: 'note' }, o ? 'Nenhum sinal técnico.' : 'Sem observação gravada.')) });
}
async function compare(a, b) {
  const r = await call('creative_direction', { action: 'take-compare', a: a.id, b: b.id, samples: 6 });
  const img = r._images?.[0];
  openModal({ title: `Comparar: ${a.label} × ${b.label}`, width: 'min(1100px, 94vw)', body: h('div', { class: 'dir-modal' },
    h('div', { class: 'note' }, 'Esquerda = A, direita = B, nos mesmos instantes. As medições não dizem qual é melhor; decida pelo que o trecho precisa comunicar.'),
    img ? h('img', { src: `data:${img.mimeType};base64,${img.data}`, style: { width: '100%' } }) : null,
    h('div', { class: 'note' }, `Movimento médio A ${r.measurements.motionMean.a} · B ${r.measurements.motionMean.b} · cortes A ${r.measurements.cuts.a} · B ${r.measurements.cuts.b}. Clipes alterados: ${r.clipDiff.changed.join(', ') || '—'}; novos: ${r.clipDiff.added.join(', ') || '—'}; removidos: ${r.clipDiff.removed.join(', ') || '—'}.`)) });
}

function requestCard(r) {
  const takes = data.takes.filter(t => t.requestId === r.id);
  const decided = ['accepted', 'rejected', 'cancelled'].includes(r.status);
  return h('div', { class: `dir-req ${r.status}` },
    h('div', { class: 'dir-req-head' }, h('b', {}, `${fmtTime(r.start)}–${fmtTime(r.end)}`), h('span', { class: 'chip' }, STATUS[r.status] || r.status), r.from === 'agent' ? h('span', { class: 'chip' }, 'do agente') : null),
    h('div', { class: 'dir-req-text' }, `“${r.instruction}”`),
    ...(r.revisions || []).map(x => h('div', { class: 'dir-req-text' }, `↳ Revisão: “${x.instruction}”`)),
    ...(r.responses || []).slice(-3).map(x => h('div', { class: 'note' }, `${x.from === 'agent' ? 'Agente' : 'Você'}: ${x.message || ''}${x.takeId ? ' (nova versão)' : ''}`)),
    r.baselineTakeId && !decided ? h('div', { class: 'note' }, 'O estado de antes do pedido está guardado: Rejeitar volta a ele.') : null,
    takes.length ? h('div', { class: 'dir-takes' }, takes.map(t => h('div', { class: 'dir-take' },
      h('span', {}, t.label), r.chosenTakeId === t.id ? h('span', { class: 'chip' }, 'escolhida') : null,
      h('button', { class: 'btn sm', onclick: () => showTake(t).catch(e => toast(e.message, true)) }, 'Ver'),
      takes.length > 1 ? h('button', { class: 'btn sm', onclick: () => compare(takes[takes.length - 1], t).catch(e => toast(e.message, true)) }, 'Comparar') : null,
      h('button', { class: 'btn sm', onclick: () => work(async () => { await call('creative_direction', { action: 'take-restore', takeId: t.id }); await call('creative_direction', { action: 'request-update', requestId: r.id, chosenTakeId: t.id, message: `Voltei para "${t.label}"` }); await reloadTimeline(true); toast('Versão restaurada.'); }) }, 'Usar esta')))) : null,
    !decided && revising === r.id ? h('div', { class: 'dir-revise' },
      h('textarea', { class: 'dir-text', rows: 2, placeholder: 'O que mudar nesta proposta? Ex.: “mantém a ideia, mas entra mais cedo”', value: revision, oninput: e => { revision = e.target.value; } }),
      h('div', { class: 'dir-actions' },
        h('button', { class: 'btn sm primary', onclick: () => work(async () => { if (!revision.trim()) throw new Error('Escreva o que mudar'); await call('creative_direction', { action: 'request-update', requestId: r.id, status: 'revise', message: revision.trim() }); revising = null; revision = ''; toast('Revisão enviada ao agente.'); }) }, 'Enviar revisão'),
        h('button', { class: 'btn sm', onclick: () => { revising = null; revision = ''; render(); } }, 'Voltar'))) : null,
    !decided && revising !== r.id ? h('div', { class: 'dir-actions' },
      h('button', { class: 'btn sm primary', title: 'Mantém a versão que está na timeline (ou a escolhida)', onclick: () => work(async () => { await call('creative_direction', { action: 'request-update', requestId: r.id, status: 'accepted', ...(r.chosenTakeId ? { chosenTakeId: r.chosenTakeId } : {}) }); await reloadTimeline(true); }) }, 'Aceitar'),
      h('button', { class: 'btn sm', title: 'Pede outra tentativa ao agente com a sua observação', onclick: () => { revising = r.id; revision = ''; render(); } }, 'Revisar'),
      h('button', { class: 'btn sm', title: r.baselineTakeId ? 'Descarta a proposta e volta o trecho ao estado de antes do pedido' : 'Descarta a proposta', onclick: () => work(async () => { const x = await call('creative_direction', { action: 'request-update', requestId: r.id, status: 'rejected' }); await reloadTimeline(true); toast(x.restored && !x.restored.unchanged ? 'Trecho voltou ao estado de antes do pedido.' : 'Pedido rejeitado.'); }) }, 'Rejeitar'),
      h('button', { class: 'btn sm', onclick: () => work(() => call('creative_direction', { action: 'request-update', requestId: r.id, status: 'cancelled' })) }, 'Cancelar')) : null);
}


// Preferências da edição: o que o usuário quer (o agente lê antes de planejar). Transcrição não é legenda.
function prefsSection() {
  if (!prefsDraft) return h('div', { class: 'note' }, 'Carregando preferências…');
  const d = prefsDraft, sel = (k, labels) => h('select', { class: 'dir-sel', onchange: e => { d[k] = e.target.value; } }, Object.entries(labels).map(([v, l]) => h('option', { value: v, selected: (d[k] || '') === v }, l)));
  const txt = (k, ph) => h('input', { type: 'text', class: 'dir-in', placeholder: ph, value: d[k] || '', oninput: e => { d[k] = e.target.value; } });
  const save = () => work(async () => {
    const restrictions = String(d.restrictionsText || '').split(/[;\n]/).map(x => x.trim()).filter(Boolean);
    const r = await call('editorial_preferences', { action: 'set', expectedRevision: prefs?.revision, preferences: { captions: d.captions || 'free', intensity: d.intensity || null, pace: d.pace || null, style: d.style || null, goal: d.goal || null, textPolicy: d.textPolicy || null, restrictions } });
    prefs = r.preferences; prefsDraft = { ...prefs, restrictionsText: (prefs.restrictions || []).join(NL) };
    toast(r.changed.length ? 'Preferências salvas: o agente segue estas escolhas.' : 'Nada mudou.');
  });
  return h('div', { class: 'dir-prefs' },
    h('div', { class: 'dir-pref-row' }, h('label', {}, 'Legendas'), sel('captions', CAPTION_LABELS)),
    h('div', { class: 'note' }, d.captions === 'none' ? 'Nenhuma legenda. A transcrição continua servindo para entender, buscar e cortar.' : d.captions === 'selective' ? 'Só frases ou palavras escolhidas aparecem na tela.' : d.captions === 'full' ? 'A fala inteira é legendada.' : 'A IA decide o tratamento de texto; legenda completa só com justificativa.'),
    h('div', { class: 'dir-pref-row' }, h('label', {}, 'Intensidade'), sel('intensity', INTENSITY_LABELS)),
    h('div', { class: 'dir-pref-row' }, h('label', {}, 'Objetivo'), txt('goal', 'Ex.: explicar o recurso para iniciantes')),
    h('div', { class: 'dir-pref-row' }, h('label', {}, 'Estilo'), txt('style', 'Ex.: documental e elegante; ou “crie um estilo original”')),
    h('div', { class: 'dir-pref-row' }, h('label', {}, 'Ritmo'), txt('pace', 'Ex.: alta retenção sem efeitos exagerados')),
    h('div', { class: 'dir-pref-row' }, h('label', {}, 'Texto na tela'), txt('textPolicy', 'Ex.: textos só em informações importantes')),
    h('textarea', { class: 'dir-text', rows: 2, placeholder: 'Restrições (uma por linha). Ex.: sem fundos escuros; não cobrir o rosto', value: d.restrictionsText || '', oninput: e => { d.restrictionsText = e.target.value; } }),
    h('div', { class: 'dir-actions' }, h('button', { class: 'btn sm primary', disabled: busy, onclick: save }, 'Salvar preferências'), prefs?.updatedAt ? h('span', { class: 'note' }, `Revisão ${prefs.revision} · ${new Date(prefs.updatedAt).toLocaleString()}`) : null));
}

function render() {
  if (!mount) return;
  if (mount.contains(document.activeElement) && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  range ||= defaultRange();
  const brief = data.plan?.brief, beats = data.plan?.beats || [];
  mount.replaceChildren(...[
    h('h4', {}, 'Preferências da edição'),
    prefsSection(),
    h('h4', {}, 'Pedir mudanças num trecho'),
    h('div', { class: 'note' }, 'Dirija o agente sem especificação técnica. O pedido fica registrado com o contexto do trecho; o agente salva a versão atual antes de mudar, e você pode comparar e voltar.'),
    h('div', { class: 'dir-range' },
      h('span', {}, 'Trecho'), num(null, 'start'), h('span', {}, 'até'), num(null, 'end'), h('span', {}, 's'),
      h('button', { class: 'btn sm', title: 'Usar os clipes selecionados ou 15 s a partir do cursor', onclick: () => { range = defaultRange(); render(); } }, 'Da seleção'),
      h('button', { class: 'btn sm', title: 'Do cursor até +15 s', onclick: () => { const t = snapFrame(state.playhead || 0); range = { start: t, end: Math.min(state.timeline.duration, t + 15) }; render(); } }, 'Próximos 15 s')),
    h('textarea', { class: 'dir-text', rows: 3, placeholder: 'Ex.: “Mostre melhor o que estou explicando.”', value: instruction, oninput: e => { instruction = e.target.value; } }),
    h('div', { class: 'dir-quick' }, QUICK.map(q => h('button', { class: 'chip-btn', onclick: () => { instruction = q; if (/quinze/.test(q)) { const t = snapFrame(state.playhead || 0); range = { start: t, end: Math.min(state.timeline.duration, t + 15) }; } render(); } }, q))),
    h('div', { class: 'dir-actions' },
      h('button', { class: 'btn primary', disabled: busy, onclick: () => send(false) }, busy ? 'Enviando…' : 'Pedir ao agente'),
      h('button', { class: 'btn', disabled: busy, title: 'Protege o trecho: o agente não pode alterá-lo sem sua liberação', onclick: () => send(true) }, 'Manter exatamente como está'),
      h('button', { class: 'btn', disabled: busy, title: 'Guarda o estado atual do trecho para comparar ou voltar depois', onclick: () => work(async () => { await call('creative_direction', { action: 'take-save', start: range.start, end: range.end, label: `Minha versão ${new Date().toLocaleTimeString()}` }); toast('Versão salva.'); }) }, 'Salvar versão')),
    h('h4', {}, 'Trechos protegidos'),
    data.protections.length ? h('div', {}, data.protections.map(p => h('div', { class: 'dir-prot' },
      h('b', {}, `${fmtTime(p.start)}–${fmtTime(p.end)}`), h('span', {}, p.note || ''), p.granted ? h('span', { class: 'chip' }, 'liberado temporariamente') : null,
      h('button', { class: 'btn sm', onclick: () => work(async () => { commit({ type: 'unprotectRange', rangeId: p.id }, 'Trecho desprotegido'); await whenIdle(); }) }, 'Desproteger')))) : h('div', { class: 'note' }, 'Nenhum. Use “Manter exatamente como está” para proteger um trecho aprovado.'),
    h('h4', {}, 'Pedidos'),
    data.requests.length ? h('div', {}, data.requests.slice(0, 30).map(requestCard)) : h('div', { class: 'note' }, 'Nenhum pedido ainda.'),
    h('h4', {}, 'Plano do agente'),
    brief ? h('div', { class: 'dir-brief' }, h('div', {}, h('b', {}, 'Sobre: '), brief.about || '—'), h('div', {}, h('b', {}, 'Mensagem: '), brief.message || '—'), brief.visualLanguage ? h('div', {}, h('b', {}, 'Linguagem: '), typeof brief.visualLanguage === 'string' ? brief.visualLanguage : Object.values(brief.visualLanguage).join(' · ')) : null) : h('div', { class: 'note' }, 'O agente ainda não escreveu o plano.'),
    beats.length ? h('div', { class: 'dir-beats' }, beats.slice(0, 80).map(b => h('div', { class: `dir-beat ${b.status}`, title: b.rationale || '', onclick: () => { range = { start: b.start, end: b.end }; render(); } },
      h('span', { class: 'dir-beat-time' }, `${fmtTime(b.start)}`), h('span', {}, b.intent || (b.intents || []).map(i => i.kind).join(' · ') || '—'), ...(b.intents || []).slice(0, 3).map(i => h('span', { class: 'chip', title: 'Intenção' }, i.kind)), h('span', { class: 'chip', title: 'Tratamento escolhido' }, b.treatment?.kind || '—'), h('span', { class: 'chip' }, b.status)))) : null
  ].filter(Boolean));
}

export function directionTab() {
  mount = h('div', { class: 'direction-panel' });
  if (projectId !== state.projectId) { projectId = state.projectId; range = null; prefs = null; prefsDraft = null; data = { requests: [], takes: [], protections: [], plan: null }; }
  load().catch(e => toast(e.message, true));
  render();
  return [mount];
}
on('selection', () => { if (state.libraryTab === 'direction' && selectedClips().length) { range = defaultRange(); render(); } });
