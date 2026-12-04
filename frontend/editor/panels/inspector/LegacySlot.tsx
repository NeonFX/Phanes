// Slot legado: o React cria um <div> folha e NUNCA renderiza filhos nele; o conteúdo é construído pelo
// módulo legado (inspector.js → director/depth/tracking/rampa). Assim React e JS imperativo não disputam
// o mesmo DOM. O slot é reconstruído quando `version` muda (revisão da timeline ou troca de clipe).
import { useEffect, useReducer, useRef } from 'react';
import { legacySlot, type SlotName } from 'legacy:inspector';
import type { Clip } from 'legacy:store';

export function LegacySlot({ name, clip, version }: { name: SlotName; clip: Clip | null; version: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [local, rerender] = useReducer((x: number) => x + 1, 0);
  // gesto em andamento num controle legado do slot (slider): adia a reconstrução até soltar
  const pressed = useRef(false);
  const deferred = useRef(false);
  // clipe que o slot mostra: trocar de clipe reconstrói sempre, mesmo com um campo do anterior em foco
  const shownClip = useRef<string | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const down = () => { pressed.current = true; };
    const up = () => { if (!pressed.current) return; pressed.current = false; if (deferred.current) { deferred.current = false; rerender(); } };
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    return () => { el.removeEventListener('pointerdown', down); window.removeEventListener('pointerup', up); };
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sameClip = shownClip.current === (clip?.id ?? null);
    if (pressed.current && sameClip) { deferred.current = true; return; }
    // não reconstruir enquanto o usuário digita dentro do slot (preserva foco e texto). Só vale para o mesmo
    // clipe: com outro selecionado, o campo em foco (ex.: o Y depois de um Tab no X) mostraria o clipe anterior.
    const ae = document.activeElement as HTMLElement | null;
    const typing = ae && el.contains(ae) && (ae.tagName === 'TEXTAREA' || (ae.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes((ae as HTMLInputElement).type)));
    if (typing && sameClip) return;
    if (typing) ae!.blur();
    shownClip.current = clip?.id ?? null;
    let built: Node | Node[] | null = null;
    try { built = legacySlot(name, clip, rerender); }
    catch (err) { console.warn(`[inspector] seção legada ${name} falhou`, err); }
    const nodes = (Array.isArray(built) ? built : built ? [built] : []).filter(n => n != null);
    el.replaceChildren(...nodes);
  }, [name, clip, version, local]);
  return <div ref={ref} className={`cs-legacy-slot cs-legacy-slot--${name}`} data-legacy-owned={name} />;
}
