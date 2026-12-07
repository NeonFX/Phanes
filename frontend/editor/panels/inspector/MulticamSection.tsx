// Multicam: as câmeras do grupo (clicar troca o trecho inteiro), de onde vem o som e o acerto fino da sincronia.
// O corte ao vivo é no visor de câmeras embaixo do monitor (web/editor/js/multicam.js).
import { useState, type CSSProperties } from 'react';
import { Section, Badge } from '../../ds/components';
import { state, type Clip, fmtDecimal } from 'legacy:store';
import { breakMulticam, switchAngle, setMulticam, autoMulticam } from 'legacy:actions';

type Angle = { id: string; name: string; mediaName: string; video: boolean; offset: number; synced: string; mediaDuration: number };
type Group = { id: string; name: string; audio: string; angles: Angle[] };

const COLORS = ['#eeb879', '#7fb8e6', '#9bd08a', '#e58fa8', '#b79be8', '#e6c46a', '#6fd0c4', '#e89a6a', '#a9b4c2'];
const PACE: [string, number][] = [['Calmo', 3], ['Normal', 1.5], ['Rápido', 0.8]];
const SYNC: Record<string, string> = { audio: 'pelo som', position: 'pela posição', start: 'pelo começo', manual: 'acertada à mão' };

export function MulticamSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [busy, setBusy] = useState(false);
  const [pace, setPace] = useState(1.5);
  const [wide, setWide] = useState('');
  const tag = (clip as any).multicam as { id: string; angle: string; audio?: boolean } | undefined;
  const mc = tag ? (state.timeline as unknown as { multicams?: Record<string, Group> })?.multicams?.[tag.id] : undefined;
  if (!tag || !mc) return null;
  const cams = mc.angles.filter(a => a.video);
  const cur = mc.angles.find(a => a.id === tag.angle);
  const fps = Number((state.timeline as any)?.settings?.fps) || 30;
  const nudge = (frames: number) => { if (cur) void setMulticam(mc.id, { angles: [{ id: cur.id, offset: cur.offset + frames / fps }] }); };
  const adjustable = cur && cur.id !== mc.angles[0].id && !locked;
  return (
    <Section id="insp-multicam" title="Multicam" defaultOpen badge={<Badge tone="accent">{cams.length} câmeras</Badge>}>
      {!tag.audio && (
        <div className="mc-angles" role="radiogroup" aria-label="Câmera deste trecho">
          {cams.map((a, i) => (
            <button key={a.id} type="button" role="radio" aria-checked={a.id === tag.angle} disabled={locked}
              className={`mc-angle${a.id === tag.angle ? ' on' : ''}`} style={{ '--mc': COLORS[mc.angles.indexOf(a) % COLORS.length] } as CSSProperties}
              title={a.id === tag.angle ? `${a.mediaName} (câmera deste trecho)` : `Trocar o trecho inteiro para ${a.name} (${a.mediaName})`}
              onClick={() => { if (a.id !== tag.angle) void switchAngle(clip, a.id); }}>
              <i>{i + 1}</i><span>{a.name}</span><small>{SYNC[a.synced] || a.synced}</small>
            </button>
          ))}
        </div>
      )}
      <div className="mc-line">
        <label htmlFor="mc-audio">Som</label>
        <select id="mc-audio" value={mc.audio} disabled={locked} onChange={ev => { void setMulticam(mc.id, { audio: ev.target.value }); }}>
          {mc.angles.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          <option value="follow">Segue a imagem</option>
        </select>
      </div>
      {adjustable && cur && (
        <div className="mc-line" title="Adianta ou atrasa esta câmera em relação à primeira, um quadro por vez">
          <label>Sincronia</label>
          <span className="mc-off">{cur.offset >= 0 ? '+' : '−'}{fmtDecimal(Math.abs(cur.offset), 3)} s</span>
          <button type="button" aria-label="Atrasar a câmera um quadro" onClick={() => nudge(-1)}>−1 q</button>
          <button type="button" aria-label="Adiantar a câmera um quadro" onClick={() => nudge(1)}>+1 q</button>
        </div>
      )}
      {cams.length >= 2 && (
        <>
          <div className="mc-line" title="Plano mínimo: quanto tempo uma câmera fica antes de trocar">
            <label htmlFor="mc-pace">Ritmo</label>
            <select id="mc-pace" value={pace} disabled={locked || busy} onChange={ev => setPace(Number(ev.target.value))}>
              {PACE.map(([label, v]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </div>
          {cams.length >= 3 && (
            <div className="mc-line" title="Câmera que mostra todos: entra nas trocas rápidas de fala">
              <label htmlFor="mc-wide">Plano aberto</label>
              <select id="mc-wide" value={wide} disabled={locked || busy} onChange={ev => setWide(ev.target.value)}>
                <option value="">Nenhum</option>
                {cams.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </div>
          )}
          <div className="vfx-chips">
            <button type="button" className="vfx-chip" disabled={locked || busy} aria-busy={busy}
              title="Troca de câmera sozinho, acompanhando quem está falando. Desfaz com Ctrl+Z."
              onClick={() => { setBusy(true); void autoMulticam(mc.id, { minShot: pace, wide: wide || undefined }).finally(() => setBusy(false)); }}>
              {busy ? 'Ouvindo as câmeras…' : 'Cortar por quem fala'}
            </button>
          </div>
        </>
      )}
      <div className="vfx-chips">
        <button type="button" className="vfx-chip" disabled={locked}
          title="Os trechos ficam como estão, como clipes comuns; só deixam de trocar de câmera."
          onClick={() => { void breakMulticam(clip); }}>
          Desfazer multicam
        </button>
      </div>
    </Section>
  );
}
