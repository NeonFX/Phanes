// Cache central de estado de servidor para os painéis React.
// - Uma entrada por chave, com deduplicação de requisições simultâneas.
// - Invalidação explícita (`invalidate`) ou por eventos do store (`invalidateOn`).
// - Polling adaptativo opcional, pausado com a janela oculta.
// Não guarda dados canônicos da timeline: apenas respostas de leitura (jobs, listas auxiliares).
import { useEffect, useSyncExternalStore } from 'react';
import { api, subscribe, type StoreEvent } from 'legacy:store';

export interface ResourceState<T> { data: T | undefined; error: Error | null; loading: boolean; updatedAt: number }

interface Entry<T> extends ResourceState<T> { inflight: Promise<T> | null; listeners: Set<() => void> }
const entries = new Map<string, Entry<any>>();
const EMPTY: ResourceState<never> = { data: undefined, error: null, loading: false, updatedAt: 0 };

function entry<T>(key: string): Entry<T> {
  let e = entries.get(key);
  if (!e) { e = { ...EMPTY, inflight: null, listeners: new Set() }; entries.set(key, e); }
  return e;
}
function publish(key: string, patch: Partial<ResourceState<unknown>>) {
  const e = entry(key);
  Object.assign(e, patch);
  // novo objeto de snapshot para o React detectar a mudança
  entries.set(key, { ...e });
  for (const l of e.listeners) l();
}

export function fetchResource<T>(key: string, path: string): Promise<T> {
  const e = entry<T>(key);
  if (e.inflight) return e.inflight;
  publish(key, { loading: true });
  const p = api<T>(path)
    .then(data => { publish(key, { data, error: null, loading: false, updatedAt: Date.now(), inflight: null } as any); return data; })
    .catch(err => { publish(key, { error: err as Error, loading: false, inflight: null } as any); throw err; });
  entries.get(key)!.inflight = p;
  return p;
}

export function invalidate(key: string, path: string) {
  return fetchResource(key, path).catch(() => undefined);
}

export interface UseResourceOptions {
  /** Eventos do store que tornam a resposta obsoleta. */
  invalidateOn?: StoreEvent[];
  /** Intervalo de polling (ms) em função dos dados atuais; 0/undefined desativa. */
  pollMs?: number | ((data: any) => number);
  enabled?: boolean;
}

export function useResource<T>(key: string, path: string, opts: UseResourceOptions = {}): ResourceState<T> & { refresh: () => Promise<T | undefined> } {
  const enabled = opts.enabled !== false;
  const snapshot = useSyncExternalStore(
    notify => { const e = entry(key); e.listeners.add(notify); return () => { entries.get(key)?.listeners.delete(notify); }; },
    () => (entries.get(key) as ResourceState<T>) || EMPTY
  );

  useEffect(() => {
    if (!enabled) return;
    fetchResource<T>(key, path).catch(() => {});
    const offs = (opts.invalidateOn || []).map(ev => subscribe(ev, () => { fetchResource<T>(key, path).catch(() => {}); }));
    return () => offs.forEach(off => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, path, enabled, (opts.invalidateOn || []).join('|')]);

  useEffect(() => {
    if (!enabled || !opts.pollMs) return;
    let timer: number | undefined;
    let stopped = false;
    const schedule = () => {
      const current = entries.get(key)?.data;
      const ms = typeof opts.pollMs === 'function' ? opts.pollMs(current) : opts.pollMs;
      if (stopped) return;
      // 0 = sem consulta agora (ex.: canal de eventos saudável); reavalia a política em 2 s sem rede
      if (!ms) { timer = window.setTimeout(schedule, 2000); return; }
      timer = window.setTimeout(async () => {
        if (!document.hidden) await fetchResource<T>(key, path).catch(() => {});
        schedule();
      }, ms);
    };
    schedule();
    return () => { stopped = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, path, enabled]);

  return { ...snapshot, refresh: () => fetchResource<T>(key, path).catch(() => undefined) };
}
