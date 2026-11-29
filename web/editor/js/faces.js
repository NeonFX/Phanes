// Desfocar rostos (recurso opcional "faces"): instala se preciso, acha e acompanha os rostos em segundo plano
// com progresso e já os desfoca. Cada rosto pode ficar visível; refazer mantém quem já estava visível.
import { state, api, apiUrl, toast, emit, reloadTimeline, cleanUiErrorMessage } from './store.js';
import { ensureAddon } from './addons.js';

const running = new Map(); // clipId → { progress, estimate }
export const facesJob = clipId => running.get(clipId) || null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** URL da miniatura de um rosto (recorte quadrado da cabeça). */
export const faceThumbUrl = name => name && state.projectId ? apiUrl(`/projects/${state.projectId}/faces/thumb?name=${encodeURIComponent(name)}`) : '';

async function poll(pid, clipId, onProgress) {
  let st = await api(`/projects/${pid}/faces`, { json: { clipId } });
  while (st.state === 'running') {
    onProgress(st);
    await sleep(600);
    st = await api(`/projects/${pid}/faces?clipId=${encodeURIComponent(clipId)}`);
  }
  if (st.state === 'failed') throw new Error(st.error?.message || 'Não consegui analisar os rostos.');
  return st;
}

/** Acha os rostos do clipe (ou refaz a análise) e desfoca todos. */
export async function detectFaces(clip) {
  if (!clip?.mediaName) return;
  if (running.has(clip.id)) return toast('Já estou procurando rostos neste clipe…');
  const go = async () => {
    const pid = state.projectId;
    running.set(clip.id, { progress: 0, estimate: 0 });
    emit('faces');
    try {
      const st = await poll(pid, clip.id, s => { running.set(clip.id, { progress: s.progress || 0, estimate: s.estimateSeconds || 0 }); emit('faces'); });
      if (pid !== state.projectId) return;
      await reloadTimeline(true);
      const n = st.result?.faces || 0;
      toast(n ? `${n} rosto${n > 1 ? 's' : ''} desfocado${n > 1 ? 's' : ''}` : 'Nenhum rosto encontrado neste clipe');
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    } finally {
      running.delete(clip.id);
      emit('faces');
    }
  };
  await ensureAddon('faces', go);
}
