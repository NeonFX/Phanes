// O que você aponta no Phanes, para o agente que você usa no seu chat (Claude, Codex…).
// A conversa fica no chat; o Phanes só diz ONDE:
//  - o editor avisa, com folga, o projeto aberto, o playhead parado, os clipes selecionados e o trecho
//    marcado (I/O na timeline ou texto selecionado na transcrição). "Corta isso" no chat já sabe o que é;
//  - "Copiar para o agente" (Ctrl+Shift+C) copia uma linha curta para colar no chat, com um endereço que o
//    agente resolve no estado atual da timeline (segue a fala mesmo depois de cortes antes dela).
import { state, on, emit, api, apiUrl, toast, snapFrame, selectedClips, whenIdle, h } from './store.js';
import { openModal } from './ui.js';

let range = null; // { start, end, source: 'marks' | 'transcript' }
let rangeFor = null;
export const currentRange = () => (range && rangeFor === state.projectId ? range : null);

/** Marca (ou limpa) o trecho. Limpar com `source` só limpa se o trecho veio dali (a transcrição não apaga suas marcas I/O). */
export function setRange(r, source = 'marks') {
  if (!r) {
    if (!range || (source && arguments.length > 1 && range.source !== source)) return;
    range = null;
  } else {
    const start = Math.max(0, Math.min(r.start, r.end)), end = Math.max(r.start, r.end);
    if (end - start < 0.02) return;
    if (range && range.start === start && range.end === end && range.source === source) return;
    range = { start, end, source };
    rangeFor = state.projectId;
  }
  emit('range', range);
  schedulePush();
}

const duration = () => state.timeline?.duration || 0;
export function markIn() {
  const t = snapFrame(state.playhead);
  const end = range && range.source === 'marks' && range.end > t + 0.05 ? range.end : Math.max(t + 1, duration());
  setRange({ start: t, end: Math.min(end, Math.max(t + 0.04, duration())) });
}
export function markOut() {
  const t = snapFrame(state.playhead);
  const start = range && range.source === 'marks' && range.start < t - 0.05 ? range.start : 0;
  setRange({ start, end: t });
}
export const clearMarks = () => setRange(null);

// ---------------------------------------------------------------- avisar o servidor (com folga)

let timer = null, last = '';
function payload() {
  if (!state.projectId || !state.timeline) return { view: 'home' };
  const r = currentRange();
  return { view: 'editor', projectId: state.projectId, playhead: Math.round(state.playhead * 100) / 100, clipIds: [...state.selection].slice(0, 50), range: r };
}
async function push() {
  timer = null;
  if (state.playing) return; // durante a reprodução o playhead muda o tempo todo: avisa quando parar
  const body = payload(), key = JSON.stringify(body);
  if (key === last) return;
  last = key;
  try { await api('/editor/focus', { json: body }); } catch { last = ''; }
}
function schedulePush(ms = 700) { clearTimeout(timer); timer = setTimeout(push, ms); }
/** A rota mudou (abriu um projeto ou voltou à tela inicial). */
let homeSent = Promise.resolve();
/** Resolve quando o aviso de "voltei à tela inicial" chegou ao servidor (ou depois de 1 s, o que vier antes). */
export const focusSent = () => Promise.race([homeSent, new Promise(r => setTimeout(r, 1000))]);
export function notifyView() {
  if (rangeFor !== state.projectId) { range = null; emit('range', null); }
  // Voltar à tela inicial avisa na hora: é esse aviso que marca o projeto como visto, e a lista "Precisa de você"
  // é pedida logo em seguida. Com a folga de sempre ela chegava antes e listava o que a pessoa acabou de assistir.
  if (!state.projectId) { clearTimeout(timer); homeSent = push(); } else schedulePush(150);
}

export function initAgentFocus() {
  for (const ev of ['playhead', 'selection', 'timeline', 'playstate']) on(ev, () => schedulePush());
  window.addEventListener('pagehide', () => {
    try { navigator.sendBeacon?.(apiUrl('/editor/focus'), new Blob([JSON.stringify({ view: 'closed' })], { type: 'text/plain' })); } catch {}
  });
}

// ---------------------------------------------------------------- copiar para o agente

async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = h('textarea', { style: { position: 'fixed', opacity: 0 } }, text);
    document.body.append(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch { return false; }
}

/** O que copiar quando nada foi dito: trecho marcado > clipes selecionados > o ponto do playhead. */
function defaultSpec() {
  const r = currentRange();
  if (r) return { start: r.start, end: r.end };
  const sel = selectedClips();
  if (sel.length) return { clipIds: sel.map(c => c.id) };
  return { time: snapFrame(state.playhead) };
}

export async function copyForAgent(spec = defaultSpec()) {
  if (!state.projectId) return;
  try {
    await whenIdle(); // a referência descreve a timeline salva: espera as edições pendentes
    const r = await api(`/projects/${encodeURIComponent(state.projectId)}/focus/reference`, { json: spec });
    if (await writeClipboard(r.text)) toast('Copiado. Cole no chat do seu agente.');
    else {
      const field = h('textarea', { readonly: true, rows: 3, class: 'ref-copy' }, r.text);
      openModal({ title: 'Copie e cole no chat', body: field });
      setTimeout(() => field.select(), 50);
    }
  } catch (err) { toast(`Não deu para copiar: ${err.message}`, true); }
}
