// Shorts: trechos do vídeo longo que fecham sozinhos viram cortes no mesmo projeto, um seguido do outro na
// sequência de cortes (9:16, câmera acompanhando quem fala, pausas encurtadas, legendas), e cada corte sai como
// um arquivo. É a mesma ferramenta do agente (highlight_clips): suggest acha os trechos, build monta, export
// exporta. Aqui quem escolhe é a pessoa; o agente lê a transcrição inteira antes de montar.
import { h, put, api, apiUrl, toast, cleanUiErrorMessage, desktopOpenFile, desktopOpenPath, state, openSequence } from './store.js';
import { openModal, hint, iconEl, chip } from './ui.js';
import { openSourceReview, openCutReview, openChannelProfile } from './shorts-review.js';

const call = (action, args = {}) => api('/finishing', { json: { tool: 'highlight_clips', action, ...args } });
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LENGTHS = [['short', 'Curtos'], ['mid', 'Médios'], ['long', 'Longos']];
const CADENCE = [[1, 'Todo dia'], [2, 'Dia sim, dia não'], [3, 'A cada 3 dias'], [7, 'Toda semana'], [0, 'Sem data']];
const HELP = 'Ajuste o trecho da gravação, escolha a identidade do canal e revise a prévia com legendas antes de exportar cada Short.';
// estilo dos cortes: o próprio rótulo é desenhado na legenda de cada um; movimento e som ficam no title
const LOOKS = [
  ['viral', 'Viral', 'Legenda em negrito, destaque por palavra e aproximações nas ênfases da fala'],
  ['boxed', 'Destaque', 'A palavra falada ganha uma caixa colorida, com aproximações nas ênfases da fala'],
  ['clean', 'Limpo', 'Legenda sóbria e avanço lento da câmera']
];
const ACTIVE = new Set(['queued', 'running']);

const clock = s => { s = Math.max(0, Math.round(s)); const hh = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0'); return hh ? `${hh}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`; };
const dayKey = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return dayKey(d); };
const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const shortDay = ymd => { const [, m, d] = ymd.split('-').map(Number); return `${d} ${MONTHS[m - 1]}`; };
const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return dayKey(d); };
const openCalendar = () => { lsSet('cs.board.view', 'calendar'); location.hash = '#/board'; };
const noSpeech = err => ['NO_TRANSCRIPT', 'SHORTS_TRANSCRIPT'].includes(err?.code) || /transcri/i.test(err?.message || '');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {{ projectId: string, autoTranscribe?: boolean }} opts
 */
export function openVerticalCutsDialog({ projectId, autoTranscribe = false } = {}) {
  if (!projectId) return;
  let len = LENGTHS.some(l => l[0] === lsGet('cs.vcuts.len', 'mid')) ? lsGet('cs.vcuts.len', 'mid') : 'mid';
  // sem escolha guardada vale o padrão do formato (viral no vertical, limpo no 16:9)
  let look = LOOKS.some(l => l[0] === lsGet('cs.vcuts.look', '')) ? lsGet('cs.vcuts.look', '') : null;
  const lookNow = () => look || (data?.format === '16:9' ? 'clean' : 'viral');
  let media = null; // o vídeo longo escolhido (padrão: o mais longo com fala)
  let data = null, error = null, loading = false, closed = false, transcribing = null;
  // pick → build (montando) → built; exportar acontece em built
  let phase = 'pick', job = null, built = null, polling = false, startTouched = false;
  let blurSourceText = false;
  let preservePace = false;
  let fullFrame = false;
  let focus = '';
  const sel = new Set(), titles = new Map(), madeBy = new Map(); // candidato → { cutId, due }
  const reviewed = new Map();
  let kits = [], profileId = lsGet('cs.vcuts.profile', '');
  const batches = new Map(); // lote de exportação → estado
  const plan = { start: tomorrow(), every: Number(lsGet('cs.vcuts.every', '1')), captions: lsGet('cs.vcuts.captions', '1') !== '0', board: lsGet('cs.vcuts.board', '1') !== '0' };
  if (!CADENCE.some(c => c[0] === plan.every)) plan.every = 1;

  const body = h('div', { class: 'vc' });
  const footer = h('div', { class: 'vc-foot' });
  const dlg = openModal({ title: 'Shorts', width: 'min(720px, 95vw)', body, footer, onClose: () => { closed = true; } });
  dlg.modal.classList.add('pb-modal', 'vc-modal');
  dlg.modal.querySelector('header > b')?.after(hint(HELP, 'Shorts'));

  const candidates = () => data?.candidates || [];
  const free = () => candidates().filter(c => !c.alreadyCut);
  const chosen = () => free().filter(c => sel.has(c.id));
  const asClip = (c, segments = reviewed.get(c.id)?.segments || c.segments) => ({
    title: (titles.get(c.id) ?? c.title).trim() || c.title, ...(c.hook ? { hook: c.hook } : {}),
    ...(c.payoff ? { payoff: c.payoff } : {}), ...(c.reason ? { reason: c.reason } : {}), segments
  });
  const dueOf = k => (plan.board && plan.every ? addDays(plan.start, k * plan.every) : null);
  const locked = () => phase !== 'pick' || Boolean(transcribing);
  const expOf = cutId => { let out = null; for (const b of batches.values()) { const it = (b.items || []).find(i => i.cutId === cutId); if (it) out = it; } return out; };
  const exportItems = () => [...madeBy.values()].map(m => expOf(m.cutId)).filter(Boolean);
  const exporting = () => exportItems().some(i => ACTIVE.has(i.status));
  // no editor, já na sequência dos cortes: não precisa de "Abrir"
  const inCuts = () => built && state.projectId === projectId && state.sequences?.active === built.sequence;

  const lookPick = () => h('div', { class: 'seg vc-looks', role: 'group', 'aria-label': 'Estilo' }, LOOKS.map(([id, label, tip]) => {
    const on = lookNow() === id;
    return h('button', { type: 'button', class: `seg-btn vc-look is-${id}${on ? ' on' : ''}`, 'aria-pressed': String(on), 'aria-label': label, title: tip, disabled: locked(),
      onclick: () => { if (locked()) return; look = id; lsSet('cs.vcuts.look', id); paint(); } }, h('b', {}, label));
  }));
  const segBtn = ([id, label]) => h('button', { type: 'button', class: `seg-btn${len === id ? ' on' : ''}`, 'aria-pressed': String(len === id), disabled: locked(),
    onclick: () => { if (len === id || locked()) return; len = id; lsSet('cs.vcuts.len', id); load(); } }, label);

  function selectProfile(id) {
    profileId = id;
    lsSet('cs.vcuts.profile', id);
    look = kits.find(k => k.id === id)?.shorts?.look || lsGet('cs.vcuts.look', '') || null;
    paint();
  }

  function profilePicker() {
    const profiles = kits.filter(k => k.shorts);
    return h('div', { class: 'vc-profile-pick' },
      h('select', { class: 'field', 'aria-label': 'Perfil de canal', onchange: e => selectProfile(e.target.value) },
        h('option', { value: '', selected: !profiles.some(k => k.id === profileId) }, 'Sem perfil de canal'),
        profiles.map(k => h('option', { value: k.id, selected: k.id === profileId }, k.name))),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => openChannelProfile({ kits, selected: profileId,
        onSaved: kit => {
          kits = [...kits.filter(k => k.id !== kit.id), kit];
          selectProfile(kit.id);
        } }) }, profileId ? 'Editar perfil' : 'Criar perfil'));
  }

  function side(c) {
    const made = madeBy.get(c.id);
    if (phase === 'build' && sel.has(c.id)) return h('span', { class: 'vc-state' }, h('span', { class: 'spin sm' }));
    if (!made) return null;
    const x = expOf(made.cutId);
    if (x && ACTIVE.has(x.status)) return h('span', { class: 'vc-side' }, h('span', { class: 'vc-state mono', title: x.step || 'Exportando' }, x.status === 'queued' ? 'na fila' : `${Math.round(x.progress || 0)}%`));
    if (x?.status === 'completed' && x.outputPath) return h('span', { class: 'vc-side' },
      h('button', { type: 'button', class: 'btn sm primary', title: x.outputPath, onclick: () => desktopOpenFile({ jobId: x.jobId, targetPath: x.outputPath }).catch(e => toast(cleanUiErrorMessage(e), true)) }, iconEl('play', 12), 'Ver'));
    if (x && ['failed', 'cancelled', 'interrupted'].includes(x.status)) return h('span', { class: 'vc-state err', title: x.error || 'A exportação parou' }, iconEl('alert', 14));
    return h('span', { class: 'vc-state', title: 'Corte criado' }, iconEl('check', 14));
  }

  function row(c, total) {
    const made = madeBy.get(c.id);
    const existing = made ? { cutId: made.cutId, sequence: built.sequence } : c.alreadyCut;
    const ranges = reviewed.get(c.id);
    const label = ranges?.checked || c;
    const on = phase === 'pick' ? sel.has(c.id) && !c.alreadyCut : Boolean(made) || sel.has(c.id);
    const k = chosen().findIndex(x => x.id === c.id);
    const due = made ? made.due : phase === 'pick' && on && k >= 0 ? dueOf(k) : null;
    const poster = h('img', { class: 'vc-poster', alt: '', loading: 'lazy', draggable: false,
      src: apiUrl(`/vertical-cuts/poster?project=${encodeURIComponent(projectId)}&media=${encodeURIComponent(data.mediaName)}&t=${(label.start + Math.min(2.5, label.duration * 0.15)).toFixed(2)}`) });
    poster.addEventListener('error', () => poster.classList.add('is-off'));
    const pick = h('input', { type: 'checkbox', class: 'vc-pick', checked: on, disabled: locked() || Boolean(c.alreadyCut), 'aria-label': `Incluir o trecho ${clock(c.start)}–${clock(c.end)}`,
      onchange: e => { e.target.checked ? sel.add(c.id) : sel.delete(c.id); paint(); } });
    const name = h('input', { class: 'vc-title', value: titles.get(c.id) ?? c.title, maxlength: 120, spellcheck: false, disabled: locked() || Boolean(c.alreadyCut), 'aria-label': 'Título do corte',
      oninput: e => titles.set(c.id, e.target.value) });
    const pos = h('span', { class: 'vc-pos', 'aria-hidden': 'true' }, h('i', { style: { left: `${(label.start / total) * 100}%`, width: `${Math.max(1.2, ((label.end - label.start) / total) * 100)}%` } }));
    const warnings = ranges?.checked.warnings || c.review;
    const warn = warnings?.length && !c.alreadyCut && !made ? h('span', { class: 'vc-warn', role: 'img', 'aria-label': warnings.join(' '), title: warnings.join('\n') }, iconEl('alert', 12)) : null;
    return h('div', { class: `vc-row${on ? ' on' : ''}${c.alreadyCut || made ? ' made' : ''}`, dataset: { id: c.id } },
      h('label', { class: 'vc-media' }, pick, poster, h('span', { class: 'vc-dur mono' }, `${Math.round(made?.duration || label.duration)}s`)),
      h('div', { class: 'vc-main' },
        name,
        h('div', { class: 'vc-meta' }, h('span', { class: 'mono' }, `${clock(label.start)}–${clock(label.end)}`), pos, warn,
          c.alreadyCut ? chip('Feito', 'ok', { title: `Já é o corte “${c.alreadyCut.title}”` }) : due ? h('span', { class: 'vc-due' }, iconEl('calendar', 12), shortDay(due)) : null),
        h('p', { class: 'vc-text', title: made?.captionText || label.text }, made?.captionText || ranges?.checked.text || c.hook || label.text),
        !existing && !ranges && c.payoff ? h('p', { class: 'vc-text', title: c.payoff }, h('strong', {}, 'Desfecho · '), c.payoff) : null,
        existing?.cutId ? h('button', { type: 'button', class: 'btn ghost sm vc-review-link', onclick: () => openCutReview({
          projectId, ...existing, title: titles.get(c.id) || c.title, call,
          onSaved: (caps, cut) => { if (made) { made.captionText = caps.map(cap => cap.text).join(' ').slice(0, 600); made.duration = cut.duration; paint(); } }
        }) }, 'Revisar Short') : locked() ? null : h('button', { type: 'button', class: 'btn ghost sm vc-review-link',
          onclick: () => openSourceReview({ projectId, mediaName: data.mediaName, duration: data.duration,
            segments: ranges?.segments || c.segments,
            check: segments => call('check', { projectId, mediaName: data.mediaName, format: data.format, length: len,
              ...(kits.some(k => k.id === profileId && k.shorts) ? { profileId } : {}),
              ...(preservePace ? { tighten: 'off' } : {}), clips: [asClip(c, segments)] }),
            onSave: (segments, result) => {
              reviewed.set(c.id, { segments, checked: { start: result.segments[0].start, end: result.segments.at(-1).end,
                text: result.segments.map(s => s.text).join(' '), duration: result.duration,
                warnings: result.issues.filter(i => i.level === 'warning').map(i => i.message) } });
              paint();
            }
          }) }, 'Ajustar trecho')),
      side(c));
  }

  function paint() {
    if (closed) return;
    const list = phase === 'pick' ? candidates() : candidates().filter(c => madeBy.has(c.id) || (phase === 'build' && sel.has(c.id)));
    const sources = data?.sources || [];
    const top = h('div', { class: 'vc-top' },
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Duração' }, LENGTHS.map(segBtn)),
      data && !error ? lookPick() : null,
      sources.length > 1 && phase === 'pick' ? h('select', { class: 'field vc-source', 'aria-label': 'Vídeo', disabled: loading || locked(),
        onchange: e => { media = e.target.value; load(); } }, sources.map(s => h('option', { value: s.mediaName, selected: s.mediaName === data.mediaName }, `${s.displayName} · ${clock(s.duration)}`))) : null,
      h('span', { class: 'sp' }),
      free().length && phase === 'pick' ? h('span', { class: 'vc-count' }, `${chosen().length} de ${free().length}`) : null);
    let rows;
    if (loading && !data) rows = h('div', { class: 'vc-list' }, [0, 1, 2].map(() => h('div', { class: 'vc-row is-skel' }, h('i'), h('div', {}, h('b'), h('b'), h('b')))));
    else if (transcribing) rows = h('div', { class: 'pn-empty' }, h('span', { class: 'spin' }), h('b', {}, 'Transcrevendo a fala…'), transcribing);
    else if (error) rows = h('div', { class: 'pn-empty' }, h('b', {}, error.title), error.message, error.transcribe ? h('button', { type: 'button', class: 'btn primary sm', onclick: () => transcribe() }, 'Transcrever agora') : null);
    else if (!list.length) rows = h('div', { class: 'pn-empty' }, h('b', {}, 'Nenhum trecho fecha sozinho'), 'Tente outra duração.');
    else rows = h('div', { class: `vc-list${loading ? ' is-busy' : ''}` },
      [...list].sort((a, b) => (a.rank || 99) - (b.rank || 99)).map(c => row(c, data.duration || 1)));
    const options = list.length && !error && !locked() ? h('div', { class: 'vc-plan' },
      h('div', { class: 'vc-when' }, iconEl('calendar', 14),
        h('input', { type: 'date', class: 'field', value: plan.start, min: dayKey(new Date()), disabled: !plan.every || !plan.board, 'aria-label': 'Primeiro dia', onchange: e => { if (e.target.value) { plan.start = e.target.value; startTouched = true; } paint(); } }),
        h('select', { class: 'field', 'aria-label': 'Frequência', disabled: !plan.board, onchange: e => { plan.every = Number(e.target.value); lsSet('cs.vcuts.every', String(plan.every)); paint(); } },
          CADENCE.map(([v, l]) => h('option', { value: v, selected: plan.every === v }, l)))),
      h('span', { class: 'sp' }),
      h('label', { class: 'pb-check', title: 'Mantém pausas, reações e áudio do jogo entre as falas' },
        h('input', { type: 'checkbox', checked: preservePace, onchange: e => { preservePace = e.target.checked; } }), 'Preservar ritmo original'),
      h('label', { class: 'pb-check', title: 'Mantém as pessoas dos dois lados ou a interface do jogo visível' },
        h('input', { type: 'checkbox', checked: fullFrame, onchange: e => { fullFrame = e.target.checked; } }), 'Manter quadro inteiro'),
      toggle('captions', 'Legendas'),
      data.burnedCaptions?.detected ? h('label', { class: 'pb-check', title: 'Desfoca a região em que o Phanes detectou possível texto na gravação' },
        h('input', { type: 'checkbox', checked: blurSourceText, onchange: e => { blurSourceText = e.target.checked; } }), 'Desfocar faixa do vídeo') : null,
      toggle('board', 'Data no Calendário')) : null;
    const searchFocus = data && !error && !locked() ? h('div', { class: 'vc-review-field-row' },
      h('input', { type: 'search', class: 'field', maxlength: 72, value: focus, 'aria-label': 'Assunto dos cortes',
        placeholder: 'Assunto dos cortes', disabled: loading, oninput: e => { focus = e.target.value; },
        onkeydown: e => { if (e.key === 'Enter' && !loading) { e.preventDefault(); load(); } } }),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: load, disabled: loading }, 'Buscar por assunto')) : null;
    put(body, top, searchFocus, data && !error && !locked() ? profilePicker() : null, rows, options);
    paintFooter();
  }
  const toggle = (key, label) => h('label', { class: 'pb-check' }, h('input', { type: 'checkbox', checked: plan[key], disabled: locked(),
    onchange: e => { plan[key] = e.target.checked; lsSet(`cs.vcuts.${key}`, e.target.checked ? '1' : '0'); paint(); } }), h('span', {}, label));

  function paintFooter() {
    if (closed) return;
    const btn = (label, cls, onclick, ic, title) => h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, onclick, title }, ic ? iconEl(ic, 14) : null, label);
    const bar = (text, pct) => h('div', { class: 'vc-progress' }, h('span', {}, text), h('div', { class: 'pn-progress' }, h('i', { style: { width: `${Math.max(2, Math.min(100, pct))}%` } })));
    if (phase === 'build') return put(footer, bar(`${job?.step || 'Montando os cortes'}…`, Number(job?.progress) || 0));
    if (phase === 'built') {
      const n = madeBy.size, items = exportItems();
      const calendar = [...madeBy.values()].some(m => m.due) ? btn('Ver no Calendário', '', () => { dlg.close(); openCalendar(); }, 'calendar') : null;
      const openCuts = inCuts() ? null : btn('Abrir os cortes', '', openBuilt, 'film');
      if (exporting()) {
        const done = items.filter(i => i.status === 'completed').length;
        const pct = items.reduce((a, i) => a + (i.status === 'completed' ? 100 : Number(i.progress) || 0), 0) / Math.max(1, items.length);
        return put(footer, bar(`Exportando ${done + 1 > items.length ? items.length : done + 1} de ${items.length} · continua se você fechar`, pct),
          h('span', { class: 'sp' }), btn('Parar', 'ghost', stopExport), btn('Fechar', 'primary', () => dlg.close()));
      }
      if (items.length) {
        const ready = items.filter(i => i.status === 'completed' && i.outputPath);
        return put(footer, h('span', { class: 'vc-sum' }, ready.length === n ? plural(ready.length, 'vídeo pronto', 'vídeos prontos') : `${ready.length} de ${n} exportados`),
          h('span', { class: 'sp' }), calendar,
          ready.length ? btn('Mostrar na pasta', '', () => desktopOpenPath({ projectId, jobId: ready[0].jobId, targetPath: ready[0].outputPath, reveal: true }).catch(e => toast(cleanUiErrorMessage(e), true)), 'folder') : null,
          ready.length < n ? btn('Tentar de novo', '', () => startExport()) : null,
          btn('Concluir', 'primary', () => dlg.close()));
      }
      return put(footer, h('span', { class: 'vc-sum' }, plural(n, 'corte criado', 'cortes criados')),
        h('span', { class: 'sp' }), calendar, openCuts,
        btn(n > 1 ? `Exportar ${n} cortes` : 'Exportar corte', 'primary', () => startExport(), 'export', 'Um arquivo por corte, um de cada vez'));
    }
    const list = chosen(), n = list.length;
    let info = null;
    if (n) {
      const first = dueOf(0), last = dueOf(n - 1);
      info = h('span', { class: 'vc-sum' }, first ? (n > 1 ? `${shortDay(first)} → ${shortDay(last)}` : shortDay(first)) : `${Math.round(list.reduce((a, c) => a + (reviewed.get(c.id)?.checked.duration || c.duration), 0))} s no total`);
    }
    const dest = data?.sequence ? `Entram no fim de “${data.sequence.name}”, depois dos ${plural(data.sequence.cuts, 'corte', 'cortes')} que já estão lá` : 'Entram numa sequência nova de cortes, neste projeto';
    put(footer, info, h('span', { class: 'sp' }),
      data && !error && !loading && !locked() ? btn('Refazer transcrição', 'ghost', () => transcribe(true)) : null,
      btn('Cancelar', 'ghost', () => dlg.close()),
      h('button', { type: 'button', class: 'btn primary', disabled: !n || loading || locked(), title: dest, onclick: create }, iconEl('vertical', 14), n > 1 ? `Criar ${n} cortes` : 'Criar corte'));
  }

  async function load() {
    loading = true; error = null; paint();
    try {
      const p = await call('suggest', { projectId, length: len, count: 6, ...(focus.trim() ? { direction: focus.trim() } : {}), ...(media ? { mediaName: media } : {}) });
      if (closed) return;
      if (p.mediaName !== data?.mediaName || !p.burnedCaptions?.detected) blurSourceText = false;
      data = p; media = p.mediaName;
      // a série continua depois do último corte já agendado (não empilha no mesmo dia)
      if (!startTouched) plan.start = p.lastDue && addDays(p.lastDue, 1) > tomorrow() ? addDays(p.lastDue, 1) : tomorrow();
      sel.clear(); titles.clear(); reviewed.clear();
      // Pedidos de like ou inscrição continuam disponíveis para quem escolher o trecho.
      p.candidates.filter(c => !c.alreadyCut && !c.channelPromotion && !c.needsEditorialReview).sort((a, b) => (a.rank || 99) - (b.rank || 99)).slice(0, 3).forEach(c => sel.add(c.id));
    } catch (err) {
      data = null;
      const capCount = state.projectId === projectId ? (state.timeline?.clips || []).filter(c => c.type === 'caption').length : 0;
      error = noSpeech(err)
        ? {
            title: capCount ? 'Falta a transcrição por palavra' : 'Sem fala transcrita',
            message: capCount
              ? `${capCount === 1 ? 'A legenda da timeline não guarda' : `As ${capCount} legendas da timeline não guardam`} o tempo de cada palavra. Transcreva uma vez para achar os cortes.`
              : 'Os cortes saem da fala do vídeo.',
            transcribe: true
          }
        : err?.code === 'MEDIA_NOT_FOUND' ? { title: 'Nenhum vídeo no projeto', message: 'Importe o vídeo longo primeiro.' }
        : { title: 'Não deu para ler o vídeo', message: cleanUiErrorMessage(err) };
      if (error.transcribe && autoTranscribe && !transcribing) { loading = false; return transcribe(); }
    }
    loading = false; paint();
  }

  /** Transcreve o vídeo longo e volta a procurar os trechos quando a fala estiver pronta. */
  async function transcribe(refresh = false) {
    if (transcribing || closed) return;
    transcribing = 'Isso leva cerca de um terço da duração do vídeo.'; error = null; paint();
    const stop = e => { transcribing = null; error = e; paint(); };
    let starts = 0;
    const started = Date.now();
    while (!closed && Date.now() - started < 30 * 60 * 1000) {
      let r;
      try { r = await call('prepare', { projectId, ...(media ? { mediaName: media } : {}), ...(refresh ? { force: true } : {}) }); }
      catch (err) { return stop({ title: 'Não deu para transcrever', message: cleanUiErrorMessage(err) }); }
      if (closed) return;
      if (r.transcript === 'pronta') { transcribing = null; return load(); }
      // começou de novo depois de uma análise que terminou: a gravação não tem fala para cortar
      if (r.transcript === 'começou') {
        refresh = false;
        if (++starts > 1) return stop({ title: 'Não encontrei fala', message: 'Os cortes saem da fala; esta gravação não tem fala transcrita.' });
      }
      if (r.analysis?.status === 'failed') return stop({ title: 'Não deu para transcrever', message: r.analysis.error || 'A transcrição falhou.' });
      const pct = Number(r.analysis?.progress);
      if (Number.isFinite(pct) && pct > 0) transcribing = `${Math.round(pct <= 1 ? pct * 100 : pct)}% · isso leva cerca de um terço da duração do vídeo.`;
      paint();
      await sleep(4000);
    }
    if (!closed) stop({ title: 'A transcrição ainda está em andamento', message: 'Volte ao painel de Shorts para acompanhar.' });
  }

  async function create() {
    const list = chosen();
    if (!list.length || locked() || !data) return;
    phase = 'build'; job = { step: 'Preparando', progress: 0 };
    paint();
    const clips = list.map(c => asClip(c));
    try {
      const profile = kits.find(k => k.id === profileId && k.shorts);
      job = await call('build', { projectId, mediaName: data.mediaName, format: data.format, length: len, clips, captions: plan.captions,
        ...(blurSourceText && data.burnedCaptions?.detected ? { burnedCaptions: 'cover' } : {}),
        ...(profile ? { profileId: profile.id } : {}), ...(preservePace ? { tighten: 'off' } : {}),
        ...(fullFrame ? { framing: 'full' } : {}), look: lookNow(), board: plan.board,
        ...(plan.board && plan.every ? { schedule: { start: plan.start, everyDays: plan.every } } : {}), ...(data.sequence ? { appendTo: data.sequence.id } : {}), wait: 2 });
      // fechar o diálogo não para a montagem: continua acompanhando e avisa no fim
      while (job.status === 'running') { await sleep(1000); job = await call('status', { projectId }); paint(); }
      if (job.status !== 'done') throw Object.assign(new Error(job.error || 'Não deu para montar os cortes.'), { code: job.code });
      built = job.result;
      list.forEach((c, k) => { const cut = built.cuts?.[k]; if (cut) madeBy.set(c.id, { cutId: cut.cutId, duration: cut.end - cut.start, due: built.cards?.[k]?.due || null }); });
      phase = 'built';
      if (closed) toast(`${plural(madeBy.size, 'corte criado', 'cortes criados')} · ${built.cards ? 'no Calendário' : 'na sequência de cortes'}`);
    } catch (err) {
      phase = 'pick';
      // a mensagem do servidor para este caso fala com o agente (cita a ação da ferramenta)
      toast(err?.code === 'BUILD_BUSY' ? 'Já há uma montagem de cortes em andamento neste projeto. Espere terminar.' : cleanUiErrorMessage(err, 'Não deu para montar os cortes.'), true);
    }
    paint();
  }

  /** Abre a sequência dos cortes no editor (ou o projeto, se o diálogo veio da tela inicial). */
  function openBuilt() {
    dlg.close();
    if (state.projectId === projectId) { if (state.sequences?.active !== built.sequence) openSequence(built.sequence); }
    else location.hash = `#/project/${projectId}`;
  }

  async function startExport() {
    const ids = [...madeBy.values()].map(m => m.cutId).filter(id => { const x = expOf(id); return !x || !(ACTIVE.has(x.status) || x.status === 'completed'); });
    if (!ids.length || !built) return;
    try { const b = await call('export', { projectId, sequence: built.sequence, cutIds: ids, resolution: '1080p' }); batches.set(b.batch, b); }
    catch (err) { toast(cleanUiErrorMessage(err, 'Não foi possível exportar.'), true); return; }
    paint(); poll();
  }
  async function stopExport() {
    for (const [id, b] of batches) if ((b.items || []).some(i => ACTIVE.has(i.status))) { try { batches.set(id, await call('export-cancel', { projectId, batch: id })); } catch (err) { toast(cleanUiErrorMessage(err), true); } }
    paint();
  }
  /** Acompanha a exportação enquanto o diálogo está aberto (fechar não para os vídeos). */
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      while (!closed && exporting()) {
        await sleep(1200);
        if (closed) break;
        for (const [id, b] of batches) if ((b.items || []).some(i => ACTIVE.has(i.status))) { try { batches.set(id, await call('export-status', { projectId, batch: id })); } catch {} }
        paint();
      }
    } finally { polling = false; }
  }

  load();
  api('/brand/kits').then(r => { kits = r.kits || []; if (kits.some(k => k.id === profileId && k.shorts)) selectProfile(profileId); else paint(); }).catch(() => {});
  return dlg;
}
