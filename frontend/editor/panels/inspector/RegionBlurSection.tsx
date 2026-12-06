// Faixa desfocada (clip.regionBlur): cobre a legenda que já vem gravada no vídeo (os cortes põem sozinhos quando
// o formato vertical cortaria a legenda nas laterais). Aqui a pessoa liga, desliga, ajusta a força e o lugar da faixa.
// O desenho é do compositor: igual no preview e na exportação.
import { Section, IconButton, Toggle } from '../../ds/components';
import type { Clip } from 'legacy:store';
import { NumRow } from './controls';
import { liveRender, send, setClip } from './edit';

type Region = { x: number; y: number; w: number; h: number };
type RegionBlur = { enabled: boolean; amount: number; label?: string; mediaName?: string | null; regions: Region[] };

const pct = (v: number) => Math.round(v * 1000) / 10;

export function RegionBlurSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const rb = (clip as any).regionBlur as RegionBlur | undefined;
  if (!rb?.regions?.length) return null;
  const r = rb.regions[0];
  const off = locked || rb.enabled === false;
  // arrastar mostra na hora (só no preview); soltar grava uma revisão
  const live = (patch: Partial<RegionBlur>) => { (clip as any).regionBlur = { ...rb, ...patch }; liveRender(clip); };
  const region = (k: 'y' | 'h', v: number): Region => {
    const n = { ...r, [k]: Math.max(0, Math.min(1, v / 100)) };
    if (n.y + n.h > 1) { if (k === 'y') n.h = Math.max(0.005, 1 - n.y); else n.y = Math.max(0, 1 - n.h); }
    return n;
  };
  const sendRegion = (k: 'y' | 'h', v: number, final: boolean) => send(`${clip.id}:regionBlur.${k}`,
    { type: 'setClip', clipId: clip.id, props: { regionBlur: { ...rb, regions: [region(k, v), ...rb.regions.slice(1)] } } }, 'Faixa desfocada', final);
  return (
    <Section id="insp-region-blur" title={rb.label || 'Faixa desfocada'} defaultOpen
      actions={<>
        <Toggle checked={rb.enabled !== false} label="" hint="Cobrir ou mostrar a legenda da gravação" disabled={locked}
          onChange={v => setClip(clip, { regionBlur: { enabled: v } }, v ? 'Legenda da gravação coberta' : 'Legenda da gravação à mostra')} />
        <IconButton icon="trash" size="sm" label="Tirar a faixa desfocada" disabled={locked} onClick={() => setClip(clip, { regionBlur: null }, 'Tirar a faixa desfocada')} />
      </>}>
      <NumRow label="Intensidade" value={rb.amount} disabled={off}
        spec={{ min: 0, max: 100, step: 1, unit: '%', reset: 70, hardMin: 0, hardMax: 100 }}
        onLive={v => live({ amount: v })}
        onSend={(v, final) => send(`${clip.id}:regionBlur.amount`, { type: 'setClip', clipId: clip.id, props: { regionBlur: { amount: v } } }, 'Intensidade da faixa', final)} />
      <NumRow label="Topo" value={pct(r.y)} disabled={off}
        spec={{ min: 0, max: 100, step: 0.5, digits: 1, unit: '%', hardMin: 0, hardMax: 100 }}
        onLive={v => live({ regions: [region('y', v), ...rb.regions.slice(1)] })}
        onSend={(v, final) => sendRegion('y', v, final)} />
      <NumRow label="Altura" value={pct(r.h)} disabled={off}
        spec={{ min: 1, max: 60, step: 0.5, digits: 1, unit: '%', hardMin: 0.5, hardMax: 100 }}
        onLive={v => live({ regions: [region('h', v), ...rb.regions.slice(1)] })}
        onSend={(v, final) => sendRegion('h', v, final)} />
    </Section>
  );
}
