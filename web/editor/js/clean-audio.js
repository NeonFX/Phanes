// Áudio limpo no preview: o player toca o MESMO arquivo derivado que a exportação usa (ruído, zumbido,
// estalos e saturação não têm equivalente no WebAudio). Enquanto o arquivo é gerado, o preview segue com o
// áudio original; quando fica pronto, o player troca a origem do som sem mexer na imagem.
import { state, api, apiUrl, on, emit } from './store.js';

const cache = new Map(); // "mídia|limpeza" → { status, key, progress, error, url }
let timer = null, busy = false;
let bypass = false;

export const cleanupActive = spec => Boolean(spec && spec.enabled !== false && (spec.denoise > 0.01 || spec.hum || spec.declick || spec.declip || spec.gate > 0.01));
const specKey = (mediaName, spec) => `${mediaName}|${JSON.stringify(spec)}`;

/** Ouvir o original (comparar antes/depois): desliga limpeza e voz só no preview. */
export const audioBypassed = () => bypass;
export function setAudioBypass(v) { bypass = Boolean(v); emit('audio-bypass', bypass); }

/** Estado do arquivo limpo de uma mídia com esta limpeza (pede a geração se ainda não pediu). */
export function cleanState(mediaName, spec) {
  if (!mediaName || !cleanupActive(spec)) return { status: 'off' };
  const k = specKey(mediaName, spec);
  let e = cache.get(k);
  if (!e) { e = { status: 'unknown' }; cache.set(k, e); schedule(0); }
  return e;
}

/** URL do áudio limpo para o clipe, ou null (sem limpeza, comparando com o original, ou ainda gerando). */
export function cleanSource(clip) {
  if (bypass || !clip?.mediaName || clip.freeze) return null;
  const spec = clip.audio?.cleanup;
  if (!cleanupActive(spec)) return null;
  const e = cleanState(clip.mediaName, spec);
  return e.status === 'ready' ? e.url : null;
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
    const items = pending.map(([k]) => { const i = k.indexOf('|'); return { mediaName: k.slice(0, i), spec: JSON.parse(k.slice(i + 1)) }; });
    const r = await api('/audio/clean', { json: { projectId: state.projectId, items } });
    let changed = false;
    (r.items || []).forEach((it, i) => {
      const e = cache.get(pending[i][0]);
      if (!e) return;
      if (e.status !== it.status || e.progress !== it.progress) changed = true;
      Object.assign(e, { status: it.status, key: it.key, progress: it.progress, error: it.error });
      if (it.status === 'ready' && it.key) e.url = apiUrl(`/audio/clean-file?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(items[i].mediaName)}&key=${it.key}`);
    });
    if (changed) emit('clean-audio');
  } catch { /* tenta de novo no próximo ciclo */ }
  finally { busy = false; }
  if ([...cache.values()].some(e => e.status !== 'ready' && e.status !== 'failed')) schedule(1200);
}

/** Tenta de novo uma geração que falhou (o usuário mudou algo ou clicou em "Tentar de novo"). */
export function retryClean(mediaName, spec) { cache.delete(specKey(mediaName, spec)); return cleanState(mediaName, spec); }

on('project', () => { cache.clear(); bypass = false; });
