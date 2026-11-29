// Fixar num objeto: o clipe (texto, figurinha, imagem, gráfico) segue algo que se move no vídeo, também no tamanho.
// O caminho é medido uma vez (motion-track) e vira keyframes; clip.pin guarda o vínculo para soltar ou refazer.
import { useState } from 'react';
import { Section, Button } from '../../ds/components';
import { state, api, toast, reloadTimeline, clipKind, trackById, type Clip } from 'legacy:store';
import { startPick, regionToClip } from 'legacy:player';
import { ToggleRow, Note, Actions } from './controls';

type Pin = { trackId: string; hostClipId?: string | null; label?: string | null; followScale: boolean; coverage?: number; meanConf?: number };
type PinResult = { covers: number; keyframes: number; summary?: { meanConf?: number } };

/** O vídeo da frente sob a agulha (o que a pessoa está vendo). */
function hostUnderPlayhead(clip: Clip): Clip | null {
  const t = state.playhead;
  return state.timeline?.clips
    .filter(c => c.id !== clip.id && clipKind(c) === 'video' && !c.freeze && !(c as any).speedRamp && !(c as any).subject && t >= c.start && t < c.start + c.duration)
    .sort((a, b) => (trackById(a.trackId)?.index || 0) - (trackById(b.trackId)?.index || 0))[0] || null;
}

export function PinSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const pin = (clip as any).pin as Pin | undefined;
  const [busy, setBusy] = useState<string | null>(null);
  const [followScale, setFollowScale] = useState(true);
  const pid = state.projectId;

  const done = async (r: PinResult, verb: string) => {
    await reloadTimeline(true);
    const pct = Math.round((r.covers || 0) * 100);
    toast(pct >= 95 ? `${verb} · segue o tempo todo` : `${verb} · segue ${pct}% do tempo do clipe`);
  };
  const pick = () => {
    const host = hostUnderPlayhead(clip);
    if (!host) return toast('Coloque a agulha sobre o vídeo que mostra o objeto', true);
    startPick('region', 'Arraste um retângulo sobre o objeto', async (region: { x: number; y: number; w: number; h: number }) => {
      const norm = regionToClip(region, host);
      if (!norm || norm.w < 0.01 || norm.h < 0.01) return toast('O retângulo ficou fora do vídeo', true);
      setBusy('Seguindo o objeto…');
      try {
        const r = await api<PinResult>(`/projects/${pid}/tracking/pin`, { json: { clipId: clip.id, hostClipId: host.id, rect: [norm.x, norm.y, norm.w, norm.h], time: state.playhead, followScale: pin ? pin.followScale : followScale } });
        await done(r, 'Preso ao objeto');
      } catch (err) { toast((err as Error).message || 'Não deu para seguir o objeto', true); }
      finally { setBusy(null); }
    });
  };
  const repin = async (fs: boolean) => {
    setBusy(fs ? 'Medindo o tamanho…' : 'Refazendo…');
    try { await done(await api<PinResult>(`/projects/${pid}/tracking/repin`, { json: { clipId: clip.id, followScale: fs } }), fs ? 'Segue o tamanho' : 'Só a posição'); }
    catch (err) { toast((err as Error).message, true); }
    finally { setBusy(null); }
  };
  const unpin = async () => {
    try { await api(`/projects/${pid}/tracking/unpin`, { json: { clipId: clip.id } }); await reloadTimeline(true); toast('Solto do objeto'); }
    catch (err) { toast((err as Error).message, true); }
  };

  const weak = pin && ((pin.coverage ?? 1) < 0.8 || (pin.meanConf ?? 1) < 0.6);
  return (
    <Section id="insp-pin" title="Fixar num objeto" defaultOpen={Boolean(pin) || Boolean(busy)}
      actions={pin ? <Button size="sm" variant="ghost" disabled={locked || Boolean(busy)} onClick={() => void unpin()}>Soltar</Button> : undefined}>
      {pin
        ? <>
          <div className="vfx">
            <div className="vfx-head"><span>Preso ao objeto</span>{busy ? <span className="vfx-state" data-status="rendering">{busy}</span> : pin.coverage != null && <span className="vfx-state">{Math.round(pin.coverage * 100)}%</span>}</div>
          </div>
          <ToggleRow label="Seguir o tamanho" checked={pin.followScale} disabled={locked || Boolean(busy)} onChange={v => void repin(v)} />
          {weak && <Note tone="warn">Em parte do tempo o objeto some ou muda muito: confira o fim do clipe.</Note>}
          <Actions>
            <Button size="sm" icon="target" disabled={locked || Boolean(busy)} onClick={pick} title="Marque o objeto de novo, no instante da agulha">Outro objeto</Button>
            <Button size="sm" variant="ghost" icon="refresh" disabled={locked || Boolean(busy)} onClick={() => void repin(pin.followScale)} title="Depois de mover ou cortar: refaz o caminho com o mesmo objeto">Refazer</Button>
          </Actions>
        </>
        : <>
          <ToggleRow label="Seguir o tamanho" checked={followScale} disabled={locked || Boolean(busy)} onChange={setFollowScale} />
          <Actions>
            <Button size="sm" icon="target" disabled={locked || Boolean(busy)} onClick={pick}
              title="Na agulha, arraste sobre o objeto do vídeo: este clipe passa a andar com ele (e crescer ou diminuir, se Seguir o tamanho)">
              {busy || 'Escolher o objeto'}
            </Button>
          </Actions>
        </>}
    </Section>
  );
}
