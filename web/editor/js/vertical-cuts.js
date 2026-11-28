// Cortes verticais: trechos do vídeo longo que fecham sozinhos viram projetos 9:16 reenquadrados pelo rosto,
// com legendas e um cartão com data no Quadro (aparece no Calendário). Mesma ferramenta do MCP (vertical_cuts).
import { h, put, api, apiUrl, toast, cleanUiErrorMessage } from './store.js';
import { icon } from './icons.js';
import { openModal, hint, iconEl, chip } from './ui.js';

const call = (action, args = {}) => api('/finishing', { json: { tool: 'vertical_cuts', action, ...args } });
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

const LENGTHS = [
  ['short', 'Curtos', { minSeconds: 15, maxSeconds: 32, targetSeconds: 24 }],
  ['mid', 'Médios', { minSeconds: 20, maxSeconds: 60, targetSeconds: 38 }],
  ['long', 'Longos', { minSeconds: 45, maxSeconds: 90, targetSeconds: 65 }]
];
const CADENCE = [[1, 'Todo dia'], [2, 'Dia sim, dia não'], [3, 'A cada 3 dias'], [7, 'Toda semana'], [0, 'Sem data']];
const HELP = 'Trechos que começam depois de uma pausa e terminam no fim de uma frase. Cada um vira um projeto 9:16 com a câmera seguindo o rosto, legendas e um cartão com data no Calendário. Nada é publicado: revise e exporte cada corte.';

const clock = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return dayKey(d); };
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const shortDay = ymd => { const [, m, d] = ymd.split('-').map(Number); return `${d} ${MONTHS[m - 1]}`; };
const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return dayKey(d); };
const openProject = pid => { location.hash = `#/project/${pid}`; };
const openCalendar = () => { lsSet('cs.board.view', 'calendar'); location.hash = '#/board'; };

/**
 * @param {{ projectId: string }} opts
 */
export function openVerticalCutsDialog({ projectId, autoTranscribe = false } = {}) {
  if (!projectId) return;
  let transcribing = null;
  let len = LENGTHS.some(l => l[0] === lsGet('cs.vcuts.len', 'mid')) ? lsGet('cs.vcuts.len', 'mid') : 'mid';
  let data = null, error = null, loading = false, closed = false, creating = false, done = false;
  let cuts = [], startTouched = false;
  const sel = new Set(), titles = new Map(), results = new Map();
  const plan = { start: tomorrow(), every: Number(lsGet('cs.vcuts.every', '1')), captions: false, board: lsGet('cs.vcuts.board', '1') !== '0' };
  if (!CADENCE.some(c => c[0] === plan.every)) plan.every = 1;

  const body = h('div', { class: 'vc' });
  const footer = h('div', { class: 'vc-foot' });
  const dlg = openModal({ title: 'Cortes verticais', width: 'min(720px, 95vw)', body, footer, onClose: () => { closed = true; } });
  dlg.modal.classList.add('pb-modal', 'vc-modal');
  dlg.modal.querySelector('header > b')?.after(hint(HELP, 'Cortes verticais'));

  const segBtn = ([id, label]) => h('button', { type: 'button', class: `seg-btn${len === id ? ' on' : ''}`, 'aria-pressed': String(len === id), disabled: creating,
    onclick: () => { if (len === id || creating) return; len = id; lsSet('cs.vcuts.len', id); load(); } }, label);
  const chosen = () => (data?.segments || []).filter(s => sel.has(s.index) && !s.alreadyCut);
  const dueOf = k => (plan.every ? addDays(plan.start, k * plan.every) : null);

  function row(s, total) {
    const r = results.get(s.index), made = s.alreadyCut || r?.projectId;
    const on = sel.has(s.index) && !s.alreadyCut;
    const k = chosen().findIndex(x => x.index === s.index);
    const due = r?.due || (on && k >= 0 ? dueOf(k) : null);
    const poster = h('img', { class: 'vc-poster', alt: '', loading: 'lazy', draggable: false, src: apiUrl(`/vertical-cuts/poster?project=${encodeURIComponent(projectId)}&t=${(s.start + Math.min(2.5, s.duration * 0.15)).toFixed(2)}`) });
    poster.addEventListener('error', () => poster.classList.add('is-off'));
    const pick = h('input', { type: 'checkbox', class: 'vc-pick', checked: on, disabled: creating || done || Boolean(s.alreadyCut), 'aria-label': `Incluir o trecho ${clock(s.start)}–${clock(s.end)}`,
      onchange: e => { e.target.checked ? sel.add(s.index) : sel.delete(s.index); paint(); } });
    const name = h('input', { class: 'vc-title', value: titles.get(s.index) ?? s.hook, maxlength: 120, spellcheck: false, disabled: creating || Boolean(made), 'aria-label': 'Título do corte',
      oninput: e => titles.set(s.index, e.target.value) });
    const pos = h('span', { class: 'vc-pos', 'aria-hidden': 'true' }, h('i', { style: { left: `${(s.start / total) * 100}%`, width: `${Math.max(1.2, (s.duration / total) * 100)}%` } }));
    let side = null;
    if (r?.state === 'run') side = h('span', { class: 'vc-state' }, h('span', { class: 'spin sm' }));
    else if (r?.state === 'err') side = h('span', { class: 'vc-state err', title: r.error }, iconEl('alert', 14));
    else if (made) side = h('button', { type: 'button', class: 'btn sm', title: r?.reframe ? reframeLine(r.reframe) : 'Abrir o corte', onclick: () => { dlg.close(); openProject(made); } }, r ? iconEl('check', 13) : null, 'Abrir');
    return h('div', { class: `vc-row${on ? ' on' : ''}${made ? ' made' : ''}`, dataset: { index: s.index } },
      h('label', { class: 'vc-media' }, pick, poster, h('span', { class: 'vc-dur mono' }, `${Math.round(s.duration)}s`)),
      h('div', { class: 'vc-main' },
        name,
        h('div', { class: 'vc-meta' }, h('span', { class: 'mono' }, `${clock(s.start)}–${clock(s.end)}`), pos,
          s.alreadyCut ? chip('Feito', 'ok') : due ? h('span', { class: 'vc-due' }, iconEl('calendar', 12), shortDay(due)) : null),
        h('p', { class: 'vc-text', title: s.text }, s.text)),
      side);
  }
  const reframeLine = rf => {
    const moves = rf.moves ? ` · ${rf.moves} ${rf.moves === 1 ? 'movimento' : 'movimentos'}` : ' · câmera parada';
    if (rf.method === 'rosto' || rf.method === 'misto') return `Enquadrado no rosto${moves}`;
    if (rf.method === 'pele') return `Enquadrado pelo tom de pele${moves}`;
    return 'Enquadramento central';
  };

  function paint() {
    if (closed) return;
    const segs = data?.segments || [];
    const top = h('div', { class: 'vc-top' },
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Duração' }, LENGTHS.map(segBtn)),
      h('span', { class: 'sp' }),
      segs.length ? h('span', { class: 'vc-count' }, `${chosen().length} de ${segs.filter(s => !s.alreadyCut).length}`) : null);
    let list;
    if (loading && !data) list = h('div', { class: 'vc-list' }, [0, 1, 2].map(() => h('div', { class: 'vc-row is-skel' }, h('i'), h('div', {}, h('b'), h('b'), h('b')))));
    else if (transcribing) list = h('div', { class: 'pn-empty' }, h('span', { class: 'spin' }), h('b', {}, 'Transcrevendo a fala…'), transcribing);
    else if (error) list = h('div', { class: 'pn-empty' }, h('b', {}, error.title), error.message, error.transcribe ? h('button', { type: 'button', class: 'btn primary sm', onclick: () => transcribe() }, 'Transcrever agora') : null);
    else if (!segs.length) list = h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhum trecho fecha sozinho'), 'Tente outra duração.');
    else list = h('div', { class: `vc-list${loading ? ' is-busy' : ''}` }, segs.map(s => row(s, data.sourceDuration || 1)));
    const plans = segs.length && !error ? h('div', { class: 'vc-plan' },
      h('div', { class: 'vc-when' }, iconEl('calendar', 14),
        h('input', { type: 'date', class: 'field', value: plan.start, min: dayKey(new Date()), disabled: creating || done || !plan.every || !plan.board, 'aria-label': 'Primeiro dia', onchange: e => { if (e.target.value) { plan.start = e.target.value; startTouched = true; } paint(); } }),
        h('select', { class: 'field', 'aria-label': 'Frequência', disabled: creating || done || !plan.board, onchange: e => { plan.every = Number(e.target.value); lsSet('cs.vcuts.every', String(plan.every)); paint(); } },
          CADENCE.map(([v, l]) => h('option', { value: v, selected: plan.every === v }, l)))),
      h('span', { class: 'sp' }),
      toggle('captions', 'Legendas'), toggle('board', 'Cartão no Quadro')) : null;
    const old = cuts.filter(c => c.exists && !(data?.segments || []).some(s => s.alreadyCut === c.projectId) && ![...results.values()].some(r => r.projectId === c.projectId));
    const madeList = old.length ? h('details', { class: 'vc-made' }, h('summary', {}, 'Já feitos ', h('span', { class: 'pn-count' }, String(old.length))),
      h('div', { class: 'vc-made-list' }, old.map(c => h('button', { type: 'button', class: 'vc-made-row', onclick: () => { dlg.close(); openProject(c.projectId); } },
        iconEl('vertical', 14), h('span', { class: 'grow' }, c.title), c.due ? h('span', { class: 'vc-due' }, shortDay(c.due)) : null, iconEl('right', 13))))) : null;
    put(body, top, list, plans, madeList);
    paintFooter();
  }
  const toggle = (key, label) => h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: plan[key], disabled: creating || done,
    onchange: e => { plan[key] = e.target.checked; lsSet(`cs.vcuts.${key}`, e.target.checked ? '1' : '0'); paint(); } }), h('span', {}, label));

  function paintFooter() {
    if (closed) return;
    const list = chosen(), n = list.length;
    const okN = [...results.values()].filter(r => r.state === 'ok').length, errN = [...results.values()].filter(r => r.state === 'err').length;
    let info = null;
    if (creating) {
      const at = [...results.values()].filter(r => r.state !== 'wait').length;
      info = h('div', { class: 'vc-progress' }, h('span', {}, `Criando ${Math.min(at, n)} de ${n}`), h('div', { class: 'pn-progress' }, h('i', { style: { width: `${(okN + errN) / Math.max(1, n) * 100}%` } })));
    } else if (done) info = h('span', { class: 'vc-sum' }, errN ? `${okN} criados · ${errN} com erro` : `${okN} ${okN === 1 ? 'corte criado' : 'cortes criados'}`);
    else if (n) {
      const first = dueOf(0), last = dueOf(n - 1);
      info = h('span', { class: 'vc-sum' }, plan.board && first ? (n > 1 ? `${shortDay(first)} → ${shortDay(last)}` : shortDay(first)) : `${Math.round(list.reduce((a, s) => a + s.duration, 0))} s no total`);
    }
    put(footer, info, h('span', { class: 'sp' }),
      done ? (plan.board && okN ? h('button', { type: 'button', class: 'btn', onclick: () => { dlg.close(); openCalendar(); } }, iconEl('calendar', 14), 'Ver no Calendário') : null)
        : h('button', { type: 'button', class: 'btn ghost', onclick: () => dlg.close() }, 'Cancelar'),
      done ? h('button', { type: 'button', class: 'btn primary', onclick: () => dlg.close() }, 'Concluir')
        : h('button', { type: 'button', class: 'btn primary', disabled: !n || creating || loading, onclick: create },
          creating ? h('span', { class: 'spin sm' }) : iconEl('vertical', 14), n > 1 ? `Criar ${n} cortes` : 'Criar corte'));
  }

  async function load() {
    loading = true; error = null; paint();
    try {
      const args = LENGTHS.find(l => l[0] === len)[2];
      const [p, l] = await Promise.all([call('propose', { projectId, count: 6, ...args }), call('list', { projectId }).catch(() => ({ cuts: [] }))]);
      if (closed) return;
      data = p; cuts = l.cuts || [];
      // a série continua depois do último corte já agendado (não empilha no mesmo dia)
      const last = cuts.filter(c => c.due && c.exists !== false).map(c => c.due).sort().pop();
      if (!startTouched) plan.start = last && addDays(last, 1) > tomorrow() ? addDays(last, 1) : tomorrow();
      sel.clear(); titles.clear(); results.clear();
      // pré-seleciona os três de maior pontuação (a pessoa ajusta)
      [...p.segments].filter(s => !s.alreadyCut).sort((a, b) => b.score - a.score).slice(0, 3).forEach(s => sel.add(s.index));
    } catch (err) {
      data = null;
      error = err?.code === 'NO_TRANSCRIPT' || /transcri/i.test(err?.message || '')
        ? { title: 'Sem fala transcrita', message: 'Os trechos saem da fala.', transcribe: true }
        : { title: 'Não deu para ler a timeline', message: cleanUiErrorMessage(err) };
      if (error.transcribe && autoTranscribe && !transcribing) { loading = false; return transcribe(); }
    }
    loading = false; paint();
  }

  /** Transcreve as gravações do projeto e volta a procurar os trechos quando a fala estiver pronta. */
  async function transcribe() {
    if (transcribing || closed) return;
    transcribing = 'Isso leva cerca de um terço da duração do vídeo.'; error = null; paint();
    try { await api(`/projects/${encodeURIComponent(projectId)}/intelligence/analyze`, { method: 'POST', json: { transcribe: true, client: 'web-ui' } }); }
    catch (err) { transcribing = null; error = { title: 'Não deu para transcrever', message: cleanUiErrorMessage(err) }; paint(); return; }
    const started = Date.now();
    let misses = 0;
    while (!closed && Date.now() - started < 30 * 60 * 1000) {
      await new Promise(r => setTimeout(r, 4000));
      if (closed) return;
      try {
        // visão geral da análise: status "running" enquanto o job transcreve; o job diz se falhou
        const ov = await api(`/projects/${encodeURIComponent(projectId)}/intelligence`).catch(() => null);
        const job = ov?.job;
        const pct = Number(job?.progress);
        if (Number.isFinite(pct) && pct > 0) transcribing = `${Math.round(pct <= 1 ? pct * 100 : pct)}% · isso leva cerca de um terço da duração do vídeo.`;
        if (job?.status === 'failed') throw new Error(job.error || 'A transcrição falhou');
        paint();
        if (ov && ov.status !== 'running') {
          const args = LENGTHS.find(l => l[0] === len)[2];
          await call('propose', { projectId, count: 1, ...args });
          transcribing = null; await load(); return;
        }
      } catch (err) {
        // análise parada e ainda sem fala: depois de duas tentativas, a gravação não tem fala para cortar
        if (err?.code === 'NO_TRANSCRIPT' || /transcri/i.test(err?.message || '')) { if (++misses < 2) continue; transcribing = null; error = { title: 'Não encontrei fala', message: 'Os cortes verticais saem da fala; esta gravação não tem fala transcrita.' }; paint(); return; }
        transcribing = null; error = { title: 'Não deu para transcrever', message: cleanUiErrorMessage(err) }; paint(); return;
      }
    }
  }

  async function create() {
    const list = chosen();
    if (!list.length || creating) return;
    creating = true;
    for (const s of list) results.set(s.index, { state: 'wait' });
    paint();
    let k = 0;
    for (const s of list) {
      if (closed) break;
      results.set(s.index, { state: 'run' }); paint();
      const due = plan.board ? dueOf(k) : null; k++;
      const name = (titles.get(s.index) ?? s.hook).trim() || s.hook;
      try {
        const r = await call('create', { projectId, segments: [{ start: s.start, end: s.end, title: name, hook: s.hook, ...(due ? { due } : {}) }], schedule: due ? { start: due, everyDays: 1 } : false, captions: plan.captions, board: plan.board });
        const c = r.cuts?.[0] || {};
        results.set(s.index, { state: 'ok', projectId: c.projectId, due: c.due, reframe: c.reframe });
      } catch (err) { results.set(s.index, { state: 'err', error: cleanUiErrorMessage(err) }); }
      paint();
    }
    creating = false; done = true;
    const okN = [...results.values()].filter(r => r.state === 'ok').length;
    if (closed && okN) toast(`${okN} ${okN === 1 ? 'corte vertical criado' : 'cortes verticais criados'}${plan.board ? ' · no Calendário' : ''}`);
    paint();
  }

  load();
  return dlg;
}
