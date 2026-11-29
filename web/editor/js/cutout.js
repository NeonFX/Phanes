// Remover o fundo de um clipe (recurso opcional "cutout"): instala se preciso, recorta em segundo plano com
// progresso e troca a mídia do clipe pela versão com transparência. De novo: volta o fundo original.
import { state, api, toast, emit, refreshMedias, reloadTimeline, cleanUiErrorMessage } from './store.js';
import { ensureAddon } from './addons.js';

const running = new Map(); // clipId → { progress, estimate }
export const cutoutJob = clipId => running.get(clipId) || null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function poll(pid, clipId, onProgress) {
  let st = await api(`/projects/${pid}/cutout`, { json: { clipId } });
  while (st.state === 'running') {
    onProgress(st);
    await sleep(700);
    st = await api(`/projects/${pid}/cutout?clipId=${encodeURIComponent(clipId)}`);
  }
  if (st.state === 'failed') throw new Error(st.error?.message || 'O recorte falhou.');
  return st;
}

/** Remove o fundo (ou devolve o original, se o clipe já estiver sem fundo). */
export async function toggleCutout(clip) {
  if (!clip?.mediaName) return;
  if (running.has(clip.id)) return toast('Já estou removendo o fundo deste clipe…');
  const restoring = Boolean(clip.cutoutOf);
  const go = async () => {
    const pid = state.projectId;
    running.set(clip.id, { progress: 0, estimate: 0 });
    emit('cutout');
    try {
      const st = await poll(pid, clip.id, s => { running.set(clip.id, { progress: s.progress || 0, estimate: s.estimateSeconds || 0 }); emit('cutout'); });
      if (pid !== state.projectId) return;
      await refreshMedias();
      await reloadTimeline(true);
      toast(restoring ? 'Fundo original de volta' : st.result?.cached ? 'Fundo removido' : 'Fundo removido · o que está embaixo aparece');
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    } finally {
      running.delete(clip.id);
      emit('cutout');
    }
  };
  if (restoring) return go();
  await ensureAddon('cutout', go);
}
