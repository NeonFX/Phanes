// Separar voz e música num clipe (recurso opcional "stems"): instala se preciso, separa a mídia em segundo
// plano com progresso e aplica a escolha (só a voz, só a música, as duas ou o som original).
import { state, api, toast, emit, refreshMedias, reloadTimeline, cleanUiErrorMessage } from './store.js';
import { ensureAddon } from './addons.js';

const running = new Map(); // mediaName → { progress, keep, clipId }
export const stemsJob = mediaName => running.get(mediaName) || null;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function separateMedia(mediaName, onProgress) {
  const pid = state.projectId;
  let st = await api(`/projects/${pid}/stems`, { json: { mediaName } });
  while (st.state === 'running') {
    onProgress(st.progress || 0);
    await sleep(600);
    st = await api(`/projects/${pid}/stems?mediaName=${encodeURIComponent(mediaName)}`);
  }
  if (st.state === 'failed') throw new Error(st.error?.message || 'A separação falhou.');
  return st;
}

/** keep: voice | music | both | original. */
export async function separateClip(clip, keep) {
  if (!clip?.mediaName) return;
  if (keep === 'original') return applyKeep(clip, keep);
  const source = clip.stemOf?.mediaName || clip.mediaName;
  if (running.has(source)) return toast('Já estou separando este som…');
  await ensureAddon('stems', async () => {
    running.set(source, { progress: 0, keep, clipId: clip.id });
    emit('stems');
    try {
      await separateMedia(source, p => { running.set(source, { progress: p, keep, clipId: clip.id }); emit('stems'); });
      await applyKeep(clip, keep);
    } catch (err) {
      toast(cleanUiErrorMessage(err), true);
    } finally {
      running.delete(source);
      emit('stems');
    }
  });
}

async function applyKeep(clip, keep) {
  await api(`/projects/${state.projectId}/stems/apply`, { json: { clipId: clip.id, keep } });
  await refreshMedias();
  await reloadTimeline(true);
  toast(keep === 'voice' ? 'Agora toca só a voz' : keep === 'music' ? 'Agora toca só a música' : keep === 'both' ? 'Voz e música em faixas separadas' : 'Som original de volta');
}
