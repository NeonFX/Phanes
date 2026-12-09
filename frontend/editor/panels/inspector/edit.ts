// Ponte de edição do Inspetor React com a timeline canônica.
// Toda alteração usa os mesmos caminhos do inspetor legado e do MCP: `commit`/`commitSoon` (fila serial com
// expectedRevision → backend → undo/redo do backend). Nada aqui guarda uma cópia da timeline.
//
// Fases de uma edição contínua (slider, scrub, arraste de cor):
//   begin()  → state.busy = true: pausa a sincronização externa durante o gesto (mesmo contrato do arraste
//              na timeline), para um evento do MCP não substituir o clipe no meio do gesto;
//   live(v)  → aplica o valor no objeto local do clipe e pede um quadro ao player (nenhuma rede, nenhum undo);
//   finish() → envia UMA operação (uma entrada de undo) e libera a sincronização.
import { useEffect, useReducer } from 'react';
import {
  state, subscribe, emit, commit, commitSoon, setLocal, animatableOps, valueNow, hasKeyframes, keyframeAt,
  localTime, setPlayhead, trackById, clipKind, type Clip, type Op, type StoreEvent
} from 'legacy:store';
import { requestRender } from 'legacy:player';

export function liveRender(clip: Clip) { requestRender(); emit('livechange', { clipId: clip.id }); }

let gestures = 0;
export function begin() { gestures++; state.busy = true; }
export function end() { gestures = Math.max(0, gestures - 1); if (!gestures) { state.busy = false; requestRender(); } }

/** Envia operações com coalescência por chave. `final` = fim de gesto (envio quase imediato). */
export function send(key: string, ops: Op | Op[], summary: string, final = true) {
  commitSoon(key, ops, summary, final ? 40 : 350);
}
export function finish(key: string, ops: Op | Op[], summary: string) {
  send(key, ops, summary, true);
  end();
}
export const setClip = (clip: Clip, patch: Record<string, unknown>, summary: string) => commit({ type: 'setClip', clipId: clip.id, ...patch }, summary);

/* ---------- Edição em lote (múltiplos clipes selecionados) ---------- */
/**
 * Tipos de clipe em que o Inspetor mostra cada seção (espelha o ClipPanel de Inspector.tsx). O lote só grava
 * uma propriedade em clipes cujo próprio inspetor mostra a seção; senão ela ficaria sem como ver ou remover.
 */
export const SECTION_KINDS = {
  transform: ['video', 'image', 'text', 'caption', 'graphic', 'motion'],
  media: ['video', 'image'],
  color: ['video', 'image', 'graphic', 'adjustment'],
  fade: ['video', 'image', 'motion', 'adjustment'],
  transition: ['video', 'image', 'text'],
  animation: ['video', 'image', 'text', 'caption'],
  text: ['text', 'caption']
};
export const inSection = (sec: keyof typeof SECTION_KINDS) => (c: Clip) => SECTION_KINDS[sec].includes(clipKind(c));

export function targetsOf(clip: Clip, clips?: Clip[], pred?: (c: Clip) => boolean): Clip[] {
  // clipe principal em faixa bloqueada: os controles ficam desativados, então nada vai para os outros
  if (trackById(clip.trackId)?.locked) return [clip];
  const base = clips && clips.length > 1
    ? clips.filter(c => !trackById(c.trackId)?.locked && (!pred || pred(c)))
    : (!trackById(clip.trackId)?.locked && (!pred || pred(clip)) ? [clip] : []);
  return base.length ? base : [clip];
}
export function isMixedNum(clips: Clip[], get: (c: Clip) => number, tol = 1e-4): boolean {
  if (clips.length < 2) return false;
  const v0 = get(clips[0]);
  return clips.some(c => Math.abs(get(c) - v0) > tol);
}
export function isMixedVal<T>(clips: Clip[], get: (c: Clip) => T): boolean {
  if (clips.length < 2) return false;
  const v0 = get(clips[0]);
  return clips.some(c => get(c) !== v0);
}
export function batchSummary(summary: string, clips: Clip[]): string {
  return clips.length > 1 ? `${summary} (${clips.length} clipes)` : summary;
}
export function batchKey(clips: Clip[], suffix: string): string {
  return clips.length > 1 ? `batch:${clips.map(c => c.id).join(',')}:${suffix}` : `${clips[0]?.id || ''}:${suffix}`;
}
export function setClips(clips: Clip[], patch: Record<string, unknown>, summary: string) {
  const ops = clips.map(c => ({ type: 'setClip', clipId: c.id, ...patch }));
  return commit(ops, batchSummary(summary, clips));
}

/* ---------- Propriedades animáveis (transform, volume, mask.*) ---------- */
export type KfState = 'none' | 'animated' | 'on-key';
export const kfState = (clip: Clip, prop: string): KfState =>
  !hasKeyframes(clip, prop) ? 'none' : keyframeAt(clip, prop) >= 0 ? 'on-key' : 'animated';

export const animValue = (clip: Clip, prop: string) => valueNow(clip, prop);
export function animLive(clip: Clip, prop: string, v: number) { setLocal(clip, prop, v); liveRender(clip); }
export function animSend(clip: Clip, prop: string, label: string, final: boolean) {
  send(`${clip.id}:${prop}`, animatableOps(clip, [prop]), label, final);
}
/**
 * Em lote, um clipe animado que não é o principal e não está sob o playhead fica de fora: setLocal limita o
 * tempo local ao clipe e gravaria um keyframe na borda (t=0 ou t=duração), longe da posição real do playhead.
 * Clipe sem keyframes na propriedade recebe o valor base normalmente.
 */
const offPlayhead = (c: Clip) => state.playhead < c.start - 1e-6 || state.playhead > c.start + c.duration + 1e-6;
const batchSkips = (c: Clip, prop: string, clips: Clip[], primary?: Clip) =>
  clips.length > 1 && c.id !== primary?.id && (hasKeyframes(c, prop) || prop.startsWith('camera.')) && offPlayhead(c);
// clipes alterados ao vivo no gesto: entram no envio mesmo que o playhead (em reprodução) já tenha saído deles
const liveTouched = new Set<string>();
export function animLiveMany(clips: Clip[], prop: string, v: number, primary?: Clip) {
  for (const c of clips) {
    if (batchSkips(c, prop, clips, primary)) continue;
    setLocal(c, prop, v);
    liveTouched.add(`${c.id}|${prop}`);
  }
  if (clips.length) liveRender(clips[clips.length - 1]);
}
export function animSendMany(clips: Clip[], prop: string, label: string, final: boolean, primary?: Clip) {
  const sent = clips.filter(c => { const touched = liveTouched.delete(`${c.id}|${prop}`); return touched || !batchSkips(c, prop, clips, primary); });
  if (!sent.length) return;
  send(batchKey(clips, prop), sent.flatMap(c => animatableOps(c, [prop])), batchSummary(label, sent), final);
}

/** Pula para o keyframe anterior/seguinte da propriedade (seleção preservada). */
export function jumpKf(clip: Clip, prop: string, dir: -1 | 1) {
  const list = [...(clip.keyframes?.[prop] || [])].sort((a, b) => a.t - b.t);
  if (!list.length) return;
  const lt = localTime(clip), eps = 0.02;
  const target = dir < 0 ? ([...list].reverse().find(k => k.t < lt - eps) || list[list.length - 1]) : (list.find(k => k.t > lt + eps) || list[0]);
  state.activeKf = { clipId: clip.id, prop, t: target.t };
  setPlayhead(clip.start + target.t);
}

/* ---------- Propriedade simples em clip[sec][key] ---------- */
export function plainValue(clip: Clip, sec: string, key: string): number { return Number((clip as any)[sec]?.[key]) || 0; }
export function plainLive(clip: Clip, sec: string, key: string, v: number) {
  (clip as any)[sec] = { ...((clip as any)[sec] || {}), [key]: v };
  liveRender(clip);
}
export function plainSend(clip: Clip, sec: string, key: string, v: number, label: string, final: boolean) {
  send(`${clip.id}:${sec}.${key}`, { type: 'setClip', clipId: clip.id, [sec]: { [key]: v } }, label, final);
}
/** `cap` limita o valor por clipe (ex.: o fade não passa da duração de cada um). */
export function plainLiveMany(clips: Clip[], sec: string, key: string, v: number, cap?: (c: Clip) => number) {
  for (const c of clips) (c as any)[sec] = { ...((c as any)[sec] || {}), [key]: cap ? Math.min(v, cap(c)) : v };
  if (clips.length) liveRender(clips[clips.length - 1]);
}
export function plainSendMany(clips: Clip[], sec: string, key: string, v: number, label: string, final: boolean, cap?: (c: Clip) => number) {
  const ops = clips.map(c => ({ type: 'setClip', clipId: c.id, [sec]: { [key]: cap ? Math.min(v, cap(c)) : v } }));
  send(batchKey(clips, `${sec}.${key}`), ops, batchSummary(label, clips), final);
}

/**
 * Re-renderiza o componente quando eventos do store disparam. Mutações locais do clipe (setLocal) não trocam
 * a referência do objeto, então um contador é o sinal correto. `while` filtra (ex.: playhead só pausado).
 */
export function useTick(events: StoreEvent[], when: () => boolean = () => true) {
  const [n, bump] = useReducer((x: number) => x + 1, 0);
  const key = events.join('|');
  useEffect(() => {
    const offs = key ? key.split('|').map(e => subscribe(e as StoreEvent, () => { if (when()) bump(); })) : [];
    return () => offs.forEach(off => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return n;
}

export const num = (v: number, d = 2) => { const p = 10 ** d; return Math.round(v * p) / p; };
