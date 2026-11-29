// Batidas na timeline: marcar a grade da música, encaixar cortes e clipes na batida e acertar a grade à mão
// (o "1" do compasso, adiantar/atrasar, dobro/metade). A grade mora em timeline.settings.beatGrid.
import { state, api, toast, commit, reloadTimeline, cleanUiErrorMessage, flushDebounced, whenIdle } from './store.js';
import { openMenu } from './ui.js';

const call = (tool, args = {}) => api(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const fail = err => toast(cleanUiErrorMessage(err), true);
const settled = async () => { try { flushDebounced?.(); await whenIdle?.(); } catch {} return state.timeline?.revision; };
const grid = () => state.timeline?.settings?.beatGrid || null;

/** Música de referência: a selecionada, se for áudio; senão a que o servidor escolher (a trilha mais longa). */
function selectedMusic() {
  const ids = new Set(state.selection || []);
  const c = (state.timeline?.clips || []).find(x => ids.has(x.id) && x.mediaName && (x.type === 'audio' || x.mediaKind === 'audio'));
  return c?.mediaName || null;
}

export async function markBeats() {
  const rev = await settled();
  try {
    const music = selectedMusic();
    const r = await call('montage', { action: 'grid', expectedRevision: rev, ...(music ? { music } : {}) });
    await reloadTimeline(true);
    toast(`${Math.round(r.grid?.bpm || 0)} BPM · batidas na régua`);
  } catch (err) {
    const code = err?.data?.code || err?.code;
    if (code === 'MUSIC_REQUIRED') return toast('Coloque uma música na timeline (ou selecione uma) para marcar as batidas.', true);
    if (code === 'BEATS_NOT_FOUND') return toast('Esta música não tem uma batida clara para seguir.', true);
    fail(err);
  }
}

export async function snapToBeat(selectionOnly) {
  const ids = selectionOnly ? [...(state.selection || [])] : null;
  if (selectionOnly && !ids.length) return toast('Selecione os clipes que devem cair na batida.');
  if (!grid()) await markBeats();
  if (!grid()) return;
  const rev = await settled();
  try {
    const r = await call('montage', { action: 'snap', expectedRevision: rev, ...(ids ? { clipIds: ids } : {}) });
    await reloadTimeline(true);
    if (!r.moved) toast(r.keptSpeech ? 'Nada mudou: mover cortaria a fala.' : 'Já está na batida.');
    else toast(`${r.moved} ${r.moved === 1 ? 'ponto' : 'pontos'} na batida${r.keptSpeech ? ` · ${r.keptSpeech} ficaram para não cortar a fala` : ''}`);
  } catch (err) { fail(err); }
}

function setGrid(patch, label) {
  const g = grid();
  if (!g) return;
  const next = { ...g, ...patch };
  if (next.times && patch.shift) next.times = next.times.map(t => Math.round((t + patch.shift) * 1000) / 1000);
  delete next.shift;
  return commit({ type: 'setSettings', beatGrid: next }, label);
}

const nudge = sign => {
  const g = grid();
  const len = 60 / (g?.bpm || 120);
  const d = sign * len / 8;
  return setGrid(g?.times ? { shift: d } : { offset: Math.round((((Number(g.offset) || 0) + d) % len + len) % len * 1000) / 1000 }, sign > 0 ? 'Grade 1/8 depois' : 'Grade 1/8 antes');
};

function tempo(mult) {
  const g = grid();
  if (!g) return;
  const bpm = Math.round(g.bpm * mult * 100) / 100;
  if (bpm < 40 || bpm > 240) return toast('Fora do intervalo de andamento (40–240 BPM).', true);
  let times = g.times;
  if (times) times = mult > 1 ? times.flatMap((t, i) => i < times.length - 1 ? [t, Math.round((t + times[i + 1]) / 2 * 1000) / 1000] : [t]) : times.filter((_, i) => i % 2 === 0);
  return commit({ type: 'setSettings', beatGrid: { ...g, bpm, ...(times ? { times } : {}) } }, mult > 1 ? 'Andamento em dobro' : 'Andamento pela metade');
}

/** Menu do botão Batidas (barra da timeline). */
export function openBeatMenu(anchor) {
  const g = grid();
  const r = anchor.getBoundingClientRect();
  const hasSel = (state.selection || []).length > 0;
  const name = g?.mediaName ? String(g.mediaName).replace(/\.[a-z0-9]+$/i, '').slice(0, 28) : null;
  openMenu(r.left, r.bottom + 4, g ? [
    { label: `${Math.round(g.bpm)} BPM${name ? ' · ' + name : ''}`, icon: 'wave', disabled: true },
    '-',
    { label: 'Encaixar seleção na batida', icon: 'magnet', kbd: 'Shift+B', disabled: !hasSel, action: () => snapToBeat(true) },
    { label: 'Encaixar todos os cortes', icon: 'split', action: () => snapToBeat(false) },
    '-',
    { label: 'Mudar o 1 do compasso', icon: 'marker', action: () => setGrid({ barPhase: ((Number(g.barPhase) || 0) + 1) % 4 }, 'Início do compasso') },
    { label: 'Grade 1/8 antes', icon: 'prev', action: () => nudge(-1) },
    { label: 'Grade 1/8 depois', icon: 'next', action: () => nudge(1) },
    { label: 'Andamento em dobro', icon: 'zoomin', action: () => tempo(2) },
    { label: 'Andamento pela metade', icon: 'zoomout', action: () => tempo(0.5) },
    '-',
    { label: 'Medir de novo', icon: 'refresh', action: markBeats },
    { label: 'Tirar batidas', icon: 'trash', action: () => commit({ type: 'setSettings', beatGrid: null }, 'Sem grade de batidas') }
  ] : [
    { label: 'Marcar batidas da música', icon: 'wave', action: markBeats },
    { label: 'Encaixar seleção na batida', icon: 'magnet', kbd: 'Shift+B', disabled: !hasSel, action: () => snapToBeat(true) }
  ]);
}
