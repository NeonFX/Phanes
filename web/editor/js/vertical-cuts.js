// Shorts: trechos do vídeo longo que fecham sozinhos viram projetos 9:16, com a câmera acompanhando quem fala,
// volume ajustado, legendas e, se a pessoa quiser, uma data no Calendário. Exporta daqui mesmo.
// É o único fluxo de Shorts do editor e usa a mesma ferramenta do MCP (vertical_cuts, ações shorts-*).
import { h, put, api, apiUrl, toast, cleanUiErrorMessage, desktopOpenFile, desktopOpenPath } from './store.js';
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
const HELP = 'Trechos que começam e terminam em frases completas. Cada um vira um projeto 9:16 com a câmera acompanhando quem fala, volume ajustado e legendas. Nada é publicado: confira, exporte daqui mesmo ou abra o projeto para ajustar.';
const ACTIVE = new Set(['queued', 'running']);

const clock = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return dayKey(d); };
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const shortDay = ymd => { const [, m, d] = ymd.split('-').map(Number); return `${d} ${MONTHS[m - 1]}`; };
const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return dayKey(d); };
const openProject = pid => { location.hash = `#/project/${pid}`; };
const openCalendar = () => { lsSet('cs.board.view', 'calendar'); location.hash = '#/board'; };
const noSpeech = err => ['SHORTS_TRANSCRIPT', 'NO_TRANSCRIPT'].includes(err?.code) || /transcri/i.test(err?.message || '');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {{ projectId: string, autoTranscribe?: boolean }} opts
 */
export function openVerticalCutsDialog({ projectId, autoTranscribe = false } = {}) {
  if (!projectId) return;
  let transcribing = null;
  let len = LENGTHS.some(l => l[0] === lsGet('cs.vcuts.len', 'mid')) ? lsGet('cs.vcuts.len', 'mid') : 'mid';
  let data = null, error = null, loading = false, closed = false, creating = false, done = false, polling = false;
  let cuts = [], startTouched = false;
  const sel = new Set(), titles = new Map(), results = new Map();
  const plan = { start: tomorrow(), every: Number(lsGet('cs.vcuts.every', '1')), captions: lsGet('cs.vcuts.captions', '1') !== '0', board: lsGet('cs.vcuts.board', '1') !== '0' };
  if (!CADENCE.some(c => c[0] === plan.every)) plan.every = 1;

  const body = h('div', { class: 'vc' });
  const footer = h('div', { class: 'vc-foot' });
  const dlg = openModal({ title: 'Shorts', width: 'min(720px, 95vw)', body, footer, onClose: () => { closed = true; } });
  dlg.modal.classList.add('pb-modal', 'vc-modal');
  dlg.modal.querySelector('header > b')?.after(hint(HELP, 'Shorts'));

  const candidates = () => data?.candidates || [];
  const madeOf = c => c.projectId || c.alreadyCut || results.get(c.id)?.projectId || null;
  const segBtn = ([id, label]) => h('button', { type: 'button', class: `seg-btn${len === id ? ' on' : ''}`, 'aria-pressed': String(len === id), disabled: creating || done,
    onclick: () => { if (len === id || creating || done) return; len = id; lsSet('cs.vcuts.len', id); load(); } }, label);
  const chosen = () => candidates().filter(c => sel.has(c.id) && !madeOf(c));
  const dueOf = k => (plan.board && plan.every ? addDays(plan.start, k * plan.every) : null);
  const created = () => candidates().filter(c => c.status === 'ready' && c.projectId);
  const exports = () => created().filter(c => c.export);

  function side(c) {
    const r = results.get(c.id), made = madeOf(c), x = c.export;
    const open = made ? h('button', { type: 'button', class: 'btn sm', title: r?.reframe ? reframeLine(r.reframe) : 'Abrir o projeto do Short', onclick: () => { dlg.close(); openProject(made); } }, r?.state === 'ok' && !x ? iconEl('check', 13) : null, 'Abrir') : null;
    if (r?.state === 'run') return h('span', { class: 'vc-state' }, h('span', { class: 'spin sm' }));
    if (r?.state === 'err') return h('span', { class: 'vc-state err', title: r.error }, iconEl('alert', 14));
    if (x && ACTIVE.has(x.status)) return h('span', { class: 'vc-side' }, h('span', { class: 'vc-state mono', title: x.step || 'Exportando' }, `${Math.round(x.progress || 0)}%`));
    if (x?.status === 'completed' && x.verified) return h('span', { class: 'vc-side' }, open,
      h('button', { type: 'button', class: 'btn sm primary', title: x.outputName || 'Abrir o vídeo', onclick: () => desktopOpenFile({ jobId: x.id, targetPath: x.outputPath || undefined }).catch(e => toast(cleanUiErrorMessage(e), true)) }, iconEl('play', 12), 'Ver'));
    if (x && ['failed', 'cancelled'].includes(x.status)) return h('span', { class: 'vc-side' }, open, h('span', { class: 'vc-state err', title: x.error || 'A exportação parou' }, iconEl('alert', 14)));
    return open;
  }

  function row(c, total) {
    const r = results.get(c.id), made = madeOf(c);
    const on = sel.has(c.id) && !made;
    const k = chosen().findIndex(x => x.id === c.id);
    const due = r?.due || c.due || (on && k >= 0 ? dueOf(k) : null);
    const poster = h('img', { class: 'vc-poster', alt: '', loading: 'lazy', draggable: false, src: apiUrl(`/vertical-cuts/poster?project=${encodeURIComponent(projectId)}&t=${(c.start + Math.min(2.5, c.duration * 0.15)).toFixed(2)}`) });
    poster.addEventListener('error', () => poster.classList.add('is-off'));
    const pick = h('input', { type: 'checkbox', class: 'vc-pick', checked: on, disabled: creating || done || Boolean(made), 'aria-label': `Incluir o trecho ${clock(c.start)}–${clock(c.end)}`,
      onchange: e => { e.target.checked ? sel.add(c.id) : sel.delete(c.id); paint(); } });
    const name = h('input', { class: 'vc-title', value: titles.get(c.id) ?? c.title, maxlength: 120, spellcheck: false, disabled: creating || Boolean(made), 'aria-label': 'Título do Short',
      oninput: e => titles.set(c.id, e.target.value) });
    const pos = h('span', { class: 'vc-pos', 'aria-hidden': 'true' }, h('i', { style: { left: `${(c.start / total) * 100}%`, width: `${Math.max(1.2, (c.duration / total) * 100)}%` } }));
    return h('div', { class: `vc-row${on ? ' on' : ''}${made ? ' made' : ''}`, dataset: { id: c.id } },
      h('label', { class: 'vc-media' }, pick, poster, h('span', { class: 'vc-dur mono' }, `${Math.round(c.duration)}s`)),
      h('div', { class: 'vc-main' },
        name,
        h('div', { class: 'vc-meta' }, h('span', { class: 'mono' }, `${clock(c.start)}–${clock(c.end)}`), pos,
          c.alreadyCut ? chip('Feito', 'ok') : due ? h('span', { class: 'vc-due' }, iconEl('calendar', 12), shortDay(due)) : null),
        h('p', { class: 'vc-text', title: c.text }, c.text || c.hook)),
      side(c));
  }
  const reframeLine = rf => {
    const n = (rf.clips || []).filter(x => !x.error).length;
    return n ? 'Câmera acompanhando quem fala' : 'Quadro inteiro preservado para você ajustar';
  };

  function paint() {
    if (closed) return;
    const list = candidates();
    const free = list.filter(c => !madeOf(c));
    const top = h('div', { class: 'vc-top' },
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Duração' }, LENGTHS.map(segBtn)),
      h('span', { class: 'sp' }),
      free.length && !done ? h('span', { class: 'vc-count' }, `${chosen().length} de ${free.length}`) : null);
    let rows;
    if (loading && !data) rows = h('div', { class: 'vc-list' }, [0, 1, 2].map(() => h('div', { class: 'vc-row is-skel' }, h('i'), h('div', {}, h('b'), h('b'), h('b')))));
    else if (transcribing) rows = h('div', { class: 'pn-empty' }, h('span', { class: 'spin' }), h('b', {}, 'Transcrevendo a fala…'), transcribing);
    else if (error) rows = h('div', { class: 'pn-empty' }, h('b', {}, error.title), error.message, error.transcribe ? h('button', { type: 'button', class: 'btn primary sm', onclick: () => transcribe() }, 'Transcrever agora') : null);
    else if (!list.length) rows = h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhum trecho fecha sozinho'), 'Tente outra duração.');
    else rows = h('div', { class: `vc-list${loading ? ' is-busy' : ''}` }, list.map(c => row(c, data.sourceDuration || 1)));
    const options = list.length && !error && !done ? h('div', { class: 'vc-plan' },
      h('div', { class: 'vc-when' }, iconEl('calendar', 14),
        h('input', { type: 'date', class: 'field', value: plan.start, min: dayKey(new Date()), disabled: creating || !plan.every || !plan.board, 'aria-label': 'Primeiro dia', onchange: e => { if (e.target.value) { plan.start = e.target.value; startTouched = true; } paint(); } }),
        h('select', { class: 'field', 'aria-label': 'Frequência', disabled: creating || !plan.board, onchange: e => { plan.every = Number(e.target.value); lsSet('cs.vcuts.every', String(plan.every)); paint(); } },
          CADENCE.map(([v, l]) => h('option', { value: v, selected: plan.every === v }, l)))),
      h('span', { class: 'sp' }),
      toggle('captions', 'Legendas'), toggle('board', 'Data no Calendário')) : null;
    const shown = new Set(list.map(madeOf).filter(Boolean));
    const old = cuts.filter(c => c.exists && !shown.has(c.projectId));
    const madeList = old.length ? h('details', { class: 'vc-made' }, h('summary', {}, 'Já feitos ', h('span', { class: 'pn-count' }, String(old.length))),
      h('div', { class: 'vc-made-list' }, old.map(c => h('button', { type: 'button', class: 'vc-made-row', onclick: () => { dlg.close(); openProject(c.projectId); } },
        iconEl('vertical', 14), h('span', { class: 'grow' }, c.title), c.due ? h('span', { class: 'vc-due' }, shortDay(c.due)) : null, iconEl('right', 13))))) : null;
    put(body, top, rows, options, madeList);
    paintFooter();
  }
  const toggle = (key, label) => h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: plan[key], disabled: creating || done,
    onchange: e => { plan[key] = e.target.checked; lsSet(`cs.vcuts.${key}`, e.target.checked ? '1' : '0'); paint(); } }), h('span', {}, label));

  function paintFooter() {
    if (closed) return;
    const list = chosen(), n = list.length;
    const vals = [...results.values()];
    const okN = vals.filter(r => r.state === 'ok').length, errN = vals.filter(r => r.state === 'err').length;
    const btn = (label, cls, onclick, ic) => h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, onclick }, ic ? iconEl(ic, 14) : null, label);
    const close = label => btn(label, 'ghost', () => dlg.close());
    if (creating) {
      const at = vals.filter(r => r.state !== 'wait').length;
      return put(footer, h('div', { class: 'vc-progress' }, h('span', {}, `Criando ${Math.min(at, n || at)} de ${vals.length}`), h('div', { class: 'pn-progress' }, h('i', { style: { width: `${(okN + errN) / Math.max(1, vals.length) * 100}%` } }))));
    }
    if (done) {
      const xs = exports(), running = xs.filter(c => ACTIVE.has(c.export.status)), ready = xs.filter(c => c.export.status === 'completed' && c.export.verified);
      const calendar = plan.board && created().some(c => c.due) ? btn('Ver no Calendário', '', () => { dlg.close(); openCalendar(); }, 'calendar') : null;
      if (running.length) {
        const pct = xs.reduce((a, c) => a + (c.export.status === 'completed' ? 100 : Number(c.export.progress) || 0), 0) / Math.max(1, xs.length);
        return put(footer, h('div', { class: 'vc-progress' }, h('span', {}, `Exportando ${plural(xs.length, 'vídeo', 'vídeos')} · continua se você fechar`), h('div', { class: 'pn-progress' }, h('i', { style: { width: `${pct}%` } }))),
          h('span', { class: 'sp' }), btn('Parar', 'ghost', stopExport), btn('Fechar', 'primary', () => dlg.close()));
      }
      if (xs.length) {
        const first = ready[0]?.export;
        return put(footer, h('span', { class: 'vc-sum' }, ready.length === xs.length ? `${plural(ready.length, 'vídeo pronto', 'vídeos prontos')}` : `${ready.length} de ${xs.length} exportados`),
          h('span', { class: 'sp' }), calendar,
          first ? btn('Mostrar na pasta', '', () => desktopOpenPath({ projectId: ready[0].projectId, jobId: first.id, targetPath: first.outputPath || undefined, reveal: true }).catch(e => toast(cleanUiErrorMessage(e), true)), 'folder') : null,
          ready.length < xs.length ? btn('Tentar de novo', '', () => startExport()) : null,
          btn('Concluir', 'primary', () => dlg.close()));
      }
      const ready2 = created().length;
      return put(footer, h('span', { class: 'vc-sum' }, errN ? `${okN} criados · ${errN} com erro` : plural(okN, 'Short criado', 'Shorts criados')),
        h('span', { class: 'sp' }), calendar, close('Concluir'),
        ready2 ? btn(ready2 > 1 ? `Exportar ${ready2} vídeos` : 'Exportar vídeo', 'primary', () => startExport(), 'export') : null);
    }
    let info = null;
    if (n) {
      const first = dueOf(0), last = dueOf(n - 1);
      info = h('span', { class: 'vc-sum' }, first ? (n > 1 ? `${shortDay(first)} → ${shortDay(last)}` : shortDay(first)) : `${Math.round(list.reduce((a, c) => a + c.duration, 0))} s no total`);
    }
    put(footer, info, h('span', { class: 'sp' }), close('Cancelar'),
      h('button', { type: 'button', class: 'btn primary', disabled: !n || loading, onclick: create }, iconEl('vertical', 14), n > 1 ? `Criar ${n} Shorts` : 'Criar Short'));
  }

  const analyzeArgs = () => ({ projectId, count: 6, ...LENGTHS.find(l => l[0] === len)[2] });

  async function load() {
    loading = true; error = null; paint();
    try {
      const [p, l] = await Promise.all([call('shorts-analyze', analyzeArgs()), call('list', { projectId }).catch(() => ({ cuts: [] }))]);
      if (closed) return;
      data = p; cuts = l.cuts || [];
      // a série continua depois do último Short já agendado (não empilha no mesmo dia)
      const last = cuts.filter(c => c.due && c.exists !== false).map(c => c.due).sort().pop();
      if (!startTouched) plan.start = last && addDays(last, 1) > tomorrow() ? addDays(last, 1) : tomorrow();
      sel.clear(); titles.clear(); results.clear();
      // pré-seleciona os três mais fortes (a pessoa ajusta)
      [...p.candidates].filter(c => !madeOf(c)).sort((a, b) => (a.rank || 99) - (b.rank || 99)).slice(0, 3).forEach(c => sel.add(c.id));
    } catch (err) {
      data = null;
      error = noSpeech(err)
        ? { title: 'Sem fala transcrita', message: 'Os Shorts saem da fala do vídeo.', transcribe: true }
        : { title: 'Não deu para ler o vídeo', message: cleanUiErrorMessage(err) };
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
          const p = await call('shorts-analyze', analyzeArgs());
          const l = await call('list', { projectId }).catch(() => ({ cuts: [] }));
          transcribing = null; data = p; cuts = l.cuts || [];
          sel.clear(); [...p.candidates].filter(c => !madeOf(c)).sort((a, b) => (a.rank || 99) - (b.rank || 99)).slice(0, 3).forEach(c => sel.add(c.id));
          paint(); return;
        }
      } catch (err) {
        // análise parada e ainda sem fala: depois de duas tentativas, a gravação não tem fala para cortar
        if (noSpeech(err)) { if (++misses < 2) continue; transcribing = null; error = { title: 'Não encontrei fala', message: 'Os Shorts saem da fala; esta gravação não tem fala transcrita.' }; paint(); return; }
        transcribing = null; error = { title: 'Não deu para transcrever', message: cleanUiErrorMessage(err) }; paint(); return;
      }
    }
  }

  async function create() {
    const list = chosen();
    if (!list.length || creating || !data) return;
    creating = true;
    for (const c of list) results.set(c.id, { state: 'wait' });
    paint();
    let k = 0;
    for (const c of list) {
      if (closed) break;
      results.set(c.id, { state: 'run' }); paint();
      const due = dueOf(k); k++;
      const name = (titles.get(c.id) ?? c.title).trim() || c.title;
      try {
        const p = await call('shorts-create', { projectId, planId: data.id, expectedRevision: data.revision, candidateIds: [c.id], titles: { [c.id]: name },
          captions: plan.captions, board: plan.board, schedule: due ? { start: due, everyDays: 1 } : false });
        data = p;
        const now = p.candidates.find(x => x.id === c.id) || {};
        results.set(c.id, now.status === 'ready'
          ? { state: 'ok', projectId: now.projectId, due: now.due, reframe: now.reframe }
          : { state: 'err', error: now.error || 'Não foi possível criar este Short.' });
      } catch (err) {
        const stale = err?.code === 'SHORTS_STALE';
        results.set(c.id, { state: 'err', error: stale ? 'O vídeo mudou desde a busca. Feche e abra os Shorts de novo.' : cleanUiErrorMessage(err) });
      }
      paint();
    }
    creating = false; done = true;
    const okN = [...results.values()].filter(r => r.state === 'ok').length;
    if (closed && okN) toast(`${plural(okN, 'Short criado', 'Shorts criados')}${plan.board ? ' · no Calendário' : ''}`);
    paint();
  }

  async function startExport() {
    const ids = created().filter(c => !c.export || !(ACTIVE.has(c.export.status) || (c.export.status === 'completed' && c.export.verified))).map(c => c.id);
    if (!ids.length || !data) return;
    try { data = await call('shorts-export', { projectId, planId: data.id, candidateIds: ids, resolution: '1080p' }); }
    catch (err) { toast(cleanUiErrorMessage(err, 'Não foi possível exportar.'), true); return; }
    paint(); poll();
  }
  async function stopExport() {
    const ids = exports().filter(c => ACTIVE.has(c.export.status)).map(c => c.id);
    if (!ids.length || !data) return;
    try { data = await call('shorts-cancel', { projectId, planId: data.id, candidateIds: ids }); } catch (err) { toast(cleanUiErrorMessage(err), true); }
    paint();
  }
  /** Acompanha a exportação enquanto o diálogo está aberto (fechar não para os vídeos). */
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      while (!closed && data && exports().some(c => ACTIVE.has(c.export.status))) {
        await new Promise(r => setTimeout(r, 1200));
        if (closed) break;
        try { data = await call('shorts-list', { projectId, planId: data.id }); paint(); } catch {}
      }
    } finally { polling = false; }
  }

  load();
  return dlg;
}
