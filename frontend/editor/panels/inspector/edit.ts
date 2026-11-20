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
  localTime, setPlayhead, type Clip, type Op, type StoreEvent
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

/* ---------- Propriedades animáveis (transform, volume, mask.*) ---------- */
export type KfState = 'none' | 'animated' | 'on-key';
export const kfState = (clip: Clip, prop: string): KfState =>
  !hasKeyframes(clip, prop) ? 'none' : keyframeAt(clip, prop) >= 0 ? 'on-key' : 'animated';

export const animValue = (clip: Clip, prop: string) => valueNow(clip, prop);
export function animLive(clip: Clip, prop: string, v: number) { setLocal(clip, prop, v); liveRender(clip); }
export function animSend(clip: Clip, prop: string, label: string, final: boolean) {
  send(`${clip.id}:${prop}`, animatableOps(clip, [prop]), label, final);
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
