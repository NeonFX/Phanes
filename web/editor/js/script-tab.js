// Roteiro dentro do editor: o texto ligado a este projeto, as seções (clique leva ao marcador) e o que já foi
// gravado de cada fala (todas as tomadas). "Montar corte" põe na timeline as tomadas escolhidas, na ordem do roteiro.
import { state, h, put, api, toast, setPlayhead, commit, cleanUiErrorMessage, fmtDur, emit } from './store.js';
import { icon } from './icons.js';
import { hint, chip, iconEl, openMenu, moreButton, ago } from './ui.js';
import { openTeleprompter, clock } from './organizer.js';
import { hasIsland, islandHost } from './islands.js';

const docs = (action, args = {}) => api('/organizer', { json: { tool: 'script_documents', action, ...args } });
const pl = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const HELP = 'O roteiro ligado a este vídeo. Depois de gravar e transcrever, cada fala mostra as tomadas encontradas na gravação; “Montar corte” leva para a timeline a última tomada boa de cada fala, na ordem do texto.';

let mount = null, scriptPane = null, transcriptPane = null, btnScript = null, btnTranscript = null, mountedHost = null;
let mode = 'roteiro';
let projectId = null, script, all = [], takes = null, loading = false, busy = false, error = null, token = 0;

async function load() {
  const pid = state.projectId, mine = ++token;
  loading = true; error = null; draw();
  try {
    const list = (await docs('list')).scripts;
    if (mine !== token) return;
    all = list;
    const linked = list.find(s => s.projectId === pid);
    script = linked ? await docs('get', { script: linked.id }) : null;
    if (mine !== token) return;
    takes = null;
    if (script) loadTakes(mine);
  } catch (err) { if (mine === token) error = cleanUiErrorMessage(err); }
  if (mine === token) { loading = false; draw(); }
}
async function loadTakes(mine) {
  try { const r = await docs('takes', { script: script.id, projectId: state.projectId }); if (mine === token) { takes = r; draw(); } }
  catch { if (mine === token) { takes = { ok: false }; draw(); } }
}

const openInScripts = id => { location.hash = `#/scripts/${id}`; };
async function link(id) { try { await docs('update', { script: id, projectId: state.projectId }); load(); } catch (err) { toast(cleanUiErrorMessage(err), true); } }
async function unlink() { try { await docs('update', { script: script.id, projectId: null }); load(); } catch (err) { toast(cleanUiErrorMessage(err), true); } }
async function createLinked() {
  try { const r = await docs('create', { title: state.project?.title || 'Novo roteiro', body: '', projectId: state.projectId }); openInScripts(r.script.id); }
  catch (err) { toast(cleanUiErrorMessage(err), true); }
}

/** Seção → marcador de capítulo com o mesmo nome (criado por "Criar vídeo" ou pelo corte). */
function jumpTo(section) {
  const m = (state.timeline?.markers || []).find(x => x.label === section);
  if (m) setPlayhead(m.time); else toast('Esta seção ainda não tem marcador na timeline');
}

async function build() {
  if (busy) return;
  busy = true; draw();
  try {
    const r = await docs('rough-cut', { script: script.id, projectId: state.projectId, dryRun: true });
    if (!r.ok) throw new Error(r.reason || 'Não foi possível montar o corte.');
    await commit(r.operations, `Corte pelo roteiro “${script.title}”`);
    const clips = r.operations.filter(o => o.type === 'addMedia').length;
    toast(`Corte montado: ${pl(clips, 'trecho')} · ${clock(r.duration)}${r.missing.length ? ` · ${pl(r.missing.length, 'fala')} sem gravação` : ''}`);
    setPlayhead(r.start);
  } catch (err) { toast(cleanUiErrorMessage(err), true); }
  busy = false; draw();
}

/** Coloca uma tomada específica no playhead (para trocar a escolhida por outra). */
function insertTake(t, line) {
  commit([{ type: 'addMedia', mediaName: t.mediaName, trackId: 'v1', start: state.playhead, inPoint: t.cutIn, duration: Math.max(0.05, t.cutOut - t.cutIn) }], `Tomada ${t.take} de “${line.text.slice(0, 40)}”`)
    .catch(err => toast(cleanUiErrorMessage(err), true));
}
function takeMenu(e, line) {
  if (!line.takes.length) return;
  const r = e.currentTarget.getBoundingClientRect();
  openMenu(r.left + 12, r.bottom + 2, line.takes.map(t => ({
    label: `Tomada ${t.take} · ${Math.round(t.score * 100)}% · ${fmtDur(t.start)}${t.take === line.chosen ? ' · escolhida' : ''}`,
    icon: t.take === line.chosen ? 'check' : 'plus', action: () => insertTake(t, line)
  })));
}

const STATUS = { recorded: 'Gravada', partial: 'Incompleta', missing: 'Falta gravar' };
function linesView() {
  const out = [];
  let section;
  for (const line of takes.lines) {
    if (line.section !== section) {
      section = line.section;
      if (section) out.push(h('button', { type: 'button', class: 'rt-sec', title: 'Ir para a seção na timeline', onclick: () => jumpTo(line.section) }, h('span', {}, section), iconEl('right', 11)));
    }
    out.push(h('button', { type: 'button', class: `rt-line ${line.status}`, title: line.takes.length ? `${STATUS[line.status]} · escolher a tomada` : STATUS[line.status], 'aria-haspopup': line.takes.length ? 'menu' : null, onclick: e => takeMenu(e, line) },
      h('i', { class: 'rt-dot', 'aria-label': STATUS[line.status] }), h('span', { class: 'rt-text' }, line.text),
      line.takes.length > 1 ? h('span', { class: 'rt-count', title: `${line.takes.length} tomadas` }, `${line.takes.length}×`) : null));
  }
  return out;
}
function sectionsView() {
  return (script.sections || []).map(s => h('button', { type: 'button', class: 'rt-sec', title: 'Ir para a seção na timeline', onclick: () => jumpTo(s.title) },
    h('span', {}, s.title), h('span', { class: 'rt-time' }, clock(s.estimatedSeconds))));
}

function syncMode() {
  if (!mount) return;
  const isScript = mode === 'roteiro';
  if (btnScript) {
    btnScript.classList.toggle('on', isScript);
    btnScript.setAttribute('aria-selected', isScript ? 'true' : 'false');
  }
  if (btnTranscript) {
    btnTranscript.classList.toggle('on', !isScript);
    btnTranscript.setAttribute('aria-selected', !isScript ? 'true' : 'false');
  }
  if (scriptPane) scriptPane.hidden = !isScript;
  if (transcriptPane) {
    transcriptPane.hidden = isScript;
    if (!isScript) ensureTranscriptPane();
  }
}

function setMode(next) {
  mode = next === 'transcricao' ? 'transcricao' : 'roteiro';
  syncMode();
  if (mode === 'roteiro') draw();
}

function ensureTranscriptPane() {
  if (!transcriptPane) return;
  if (hasIsland('transcript-editor')) {
    const host = islandHost('transcript-editor', {});
    if (host && (mountedHost !== host || host.parentNode !== transcriptPane)) {
      mountedHost = host;
      put(transcriptPane, host);
    }
    return;
  }
  mountedHost = null;
  put(transcriptPane,
    h('div', { class: 'pn-card' },
      h('div', { class: 'pn-name' }, 'Edição por transcrição'),
      h('div', { class: 'pn-meta' }, 'O painel interativo de edição por texto não carregou neste navegador. Use a aba Inteligência para analisar mídias, revisar falas e corrigir trechos.'),
      h('div', { class: 'pn-actions' },
        h('button', {
          type: 'button',
          class: 'btn sm primary',
          onclick: () => { state.libraryTab = 'intel'; emit('library-tab'); }
        }, 'Abrir Inteligência')
      )
    )
  );
}

function draw() {
  if (!scriptPane) return;
  const head = h('div', { class: 'pn-head' }, h('b', {}, 'Roteiro'), hint(HELP, 'Roteiro do vídeo'), h('span', { class: 'sp' }),
    script ? moreButton([
      { label: 'Abrir em Roteiros', icon: 'doc', action: () => openInScripts(script.id) },
      { label: 'Atualizar', icon: 'refresh', action: load }, '-',
      { label: 'Desligar deste vídeo', icon: 'x', action: unlink }
    ], { label: 'Mais ações do roteiro' }) : null);
  if (error) return put(scriptPane, head, h('div', { class: 'pn-banner warn' }, error));
  if (script === undefined || (loading && !script)) return put(scriptPane, head, h('div', { class: 'pn-meta faint' }, 'Carregando…'));
  if (!script) {
    const recent = all.filter(s => !s.projectId).slice(0, 8);
    return put(scriptPane, head,
      h('div', { class: 'rt-none' }, h('span', {}, 'Nenhum roteiro ligado a este vídeo.'),
        h('button', { type: 'button', class: 'btn sm primary', onclick: createLinked, html: `${icon('plus', 13)}<span>Novo roteiro</span>` })),
      recent.length ? h('div', { class: 'rt-pick' }, h('span', { class: 'pn-meta faint' }, 'Ligar um que já existe'),
        recent.map(s => h('button', { type: 'button', class: 'rt-item', onclick: () => link(s.id) }, h('b', {}, s.title), h('span', {}, `${s.estimatedSeconds ? clock(s.estimatedSeconds) : 'Vazio'} · ${ago(s.updatedAt)}`)))) : null);
  }
  const sum = takes?.ok ? takes.summary : null;
  const recording = sum
    ? h('div', { class: 'rt-rec' },
        h('div', { class: 'rt-rec-top' }, h('b', {}, `${sum.recorded} de ${pl(sum.lines, 'fala')}`), h('span', {}, sum.recorded === sum.lines ? 'tudo gravado' : 'gravadas')),
        h('div', { class: 'rt-bar' }, h('i', { style: { width: `${Math.round((sum.lines ? sum.recorded / sum.lines : 0) * 100)}%` } })),
        h('div', { class: 'rt-chips' },
          sum.missing ? chip(`${sum.missing} faltando`, 'warn', { plain: true }) : null,
          sum.partial ? chip(pl(sum.partial, 'incompleta'), 'warn', { plain: true }) : null,
          sum.retaken ? chip(pl(sum.retaken, 'regravada'), '', { plain: true, title: 'Falas com mais de uma tomada' }) : null,
          sum.offScript ? chip(`${sum.offScript} fora do roteiro`, '', { plain: true, title: (takes.offScript || []).slice(0, 4).map(o => `“${o.text.slice(0, 60)}”`).join('\n') }) : null))
    : takes && takes.code === 'NO_TRANSCRIPT'
      ? h('div', { class: 'rt-none' }, h('span', {}, 'Nenhuma gravação transcrita.'), hint('Importe a gravação e analise com transcrição (aba Inteligência, ou peça ao agente). As tomadas de cada fala aparecem aqui.', 'Casar gravação e roteiro'))
      : takes ? null : h('div', { class: 'pn-meta faint' }, 'Procurando as falas na gravação…');
  put(scriptPane, head,
    h('button', { type: 'button', class: 'rt-title', title: 'Abrir em Roteiros', onclick: () => openInScripts(script.id) }, h('b', {}, script.title), iconEl('right', 12)),
    h('div', { class: 'pn-meta' }, `${script.estimatedSeconds ? `${clock(script.estimatedSeconds)} de fala` : 'Sem texto'}${script.targetSeconds ? ` · meta ${clock(script.targetSeconds)}` : ''}`),
    h('div', { class: 'row rt-actions' },
      h('button', { type: 'button', class: 'btn sm', disabled: !script.body?.trim(), onclick: () => openTeleprompter(script), html: `${icon('screen', 13)}<span>Teleprompter</span>` }),
      sum && sum.recorded + sum.partial ? h('button', { type: 'button', class: 'btn sm primary', disabled: busy, title: 'Põe na timeline a tomada escolhida de cada fala, na ordem do roteiro', onclick: build, html: `${icon('split', 13)}<span>${busy ? 'Montando…' : 'Montar corte'}</span>` }) : null),
    recording,
    h('div', { class: 'rt-lines' }, sum ? linesView() : sectionsView()));
}

export function scriptTab() {
  if (!mount) {
    btnScript = h('button', { type: 'button', class: 'on', role: 'tab', 'aria-selected': 'true', onclick: () => setMode('roteiro') }, 'Roteiro');
    btnTranscript = h('button', { type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => setMode('transcricao') }, 'Transcrição');
    const switcher = h('div', { class: 'pn-row' },
      h('div', { class: 'seg', role: 'tablist', 'aria-label': 'Modo de texto' }, btnScript, btnTranscript)
    );
    scriptPane = h('div', { class: 'pn' });
    transcriptPane = h('div', { class: 'pn', hidden: true });
    mount = h('div', { class: 'pn rt' }, switcher, scriptPane, transcriptPane);
  }
  syncMode();
  if (projectId !== state.projectId) { projectId = state.projectId; script = undefined; takes = null; all = []; load(); }
  else if (mode === 'roteiro') draw();
  return [mount];
}
