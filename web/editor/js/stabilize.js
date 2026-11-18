// Vídeo estabilizado no preview: o player mostra o MESMO arquivo derivado que a exportação decodifica (o vid.stab
// não existe no navegador). O derivado cobre o trecho que o clipe usa e começa em `offset` s da mídia original.
// Enquanto ele é gerado, o preview segue com o original; quando fica pronto, o player troca a origem da imagem.
import { state, api, apiUrl, on, emit } from './store.js';

const cache = new Map(); // assinatura do clipe → { status, key, offset, end, progress, error, url }
let timer = null, busy = false;

const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
export const stabilizeActive = clip => Boolean(clip?.mediaName && clip.video?.stabilize && clip.video.stabilize.enabled !== false
  && clip.type !== 'audio' && clip.type !== 'text' && clip.type !== 'caption' && !clip.compositionId && !IMAGE_RE.test(clip.mediaName));
// o que muda o derivado: a mídia, os parâmetros e o trecho usado (o servidor arredonda o trecho em passos de 2 s)
const sig = clip => `${clip.id}|${JSON.stringify([clip.mediaName, clip.video.stabilize, clip.inPoint, clip.duration, clip.speed, clip.speedRamp || null, clip.reverse || false])}`;

/** Estado do derivado do clipe (pede a geração se ainda não pediu). */
export function stabState(clip) {
  if (!stabilizeActive(clip)) return { status: 'off' };
  const k = sig(clip);
  let e = cache.get(k);
  if (!e) { e = { status: 'unknown', clipId: clip.id }; cache.set(k, e); schedule(0); }
  return e;
}

/** { url, offset, end } do vídeo estabilizado pronto, ou null (desligado ou ainda gerando). */
export function stabSource(clip) {
  if (!stabilizeActive(clip) || clip.freeze) return null;
  const e = stabState(clip);
  return e.status === 'ready' && e.url ? { url: e.url, offset: e.offset || 0, end: e.end || Infinity } : null;
}

function schedule(ms) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; poll(); }, ms);
}

async function poll() {
  if (busy || !state.projectId) return;
  const pending = [...cache.entries()].filter(([, e]) => e.status !== 'ready' && e.status !== 'failed');
  if (!pending.length) return;
  busy = true;
  try {
    const ids = [...new Set(pending.map(([, e]) => e.clipId))];
    const r = await api('/video/stabilize', { json: { projectId: state.projectId, clipIds: ids } });
    const byId = new Map((r.items || []).map(it => [String(it.clipId), it]));
    let changed = false;
    for (const [, e] of pending) {
      const it = byId.get(e.clipId);
      if (!it) continue;
      if (e.status !== it.status || e.progress !== it.progress) changed = true;
      Object.assign(e, { status: it.status, key: it.key, offset: it.offset, end: it.end, progress: it.progress, error: it.error });
      if (it.status === 'ready' && it.key) e.url = apiUrl(`/video/stabilized-file?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(it.mediaName)}&key=${it.key}`);
    }
    if (changed) emit('stabilize');
  } catch { /* tenta de novo no próximo ciclo */ }
  finally { busy = false; }
  if ([...cache.values()].some(e => e.status !== 'ready' && e.status !== 'failed')) schedule(1500);
}

/** Tenta de novo uma geração que falhou. */
export function retryStabilize(clip) { cache.delete(sig(clip)); return stabState(clip); }

on('project', () => cache.clear());
