// Adaptador React ↔ store legado.
// O estado canônico continua no store (e a timeline canônica no backend). Os componentes apenas
// *observam* fatias do estado por eventos e as leem com seletores — nunca copiam a timeline.
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { state, subscribe, type EditorState, type StoreEvent } from 'legacy:store';

type Equality<T> = (a: T, b: T) => boolean;

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!Object.is((a as any)[k], (b as any)[k])) return false;
  return true;
}

/**
 * Lê `selector(state)` e re-renderiza somente quando um dos `events` dispara E o valor selecionado muda.
 * Nunca assine 'playhead' para algo que renderiza a cada quadro: use refs/rAF no componente.
 */
export function useEditorState<T>(events: StoreEvent[], selector: (s: EditorState) => T, isEqual: Equality<T> = shallowEqual): T {
  const cache = useRef<{ value: T } | null>(null);
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const key = events.join('|');

  const subscribeFn = useCallback((notify: () => void) => {
    const offs = key.split('|').map(name => subscribe(name as StoreEvent, notify));
    return () => offs.forEach(off => off());
  }, [key]);

  const getSnapshot = () => {
    const next = selectorRef.current(state);
    if (cache.current && isEqual(cache.current.value, next)) return cache.current.value;
    cache.current = { value: next };
    return next;
  };
  return useSyncExternalStore(subscribeFn, getSnapshot, getSnapshot);
}
