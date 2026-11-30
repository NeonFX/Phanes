// Clipe composto: o que há dentro (por faixa, na janela que o clipe mostra) e o botão de desfazer.
// Transformação, cor, efeitos, máscara e transição do inspector valem para o conjunto todo.
import { useState } from 'react';
import { Section, Badge } from '../../ds/components';
import { state, type Clip } from 'legacy:store';
import { breakCompound, editCompound } from 'legacy:actions';

type Inner = { id: string; type?: string; trackId: string; start: number; duration: number; label?: string; mediaName?: string; text?: string };
type Compound = { id: string; name: string; duration: number; tracks: Array<{ id: string; type: string; name: string; index: number }>; clips: Inner[] };

const kindOf = (c: Inner) => (c.type === 'audio' ? 'Áudio' : c.type === 'text' ? 'Texto' : c.type === 'graphic' ? 'Gráfico' : c.type === 'motion' ? 'Motion' : 'Vídeo');

export function CompoundSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [busy, setBusy] = useState(false);
  const data = (state.timeline as unknown as { compounds?: Record<string, Compound> })?.compounds?.[String(clip.compound)];
  if (!data) return null;
  const in0 = Number((clip as any).inPoint) || 0, in1 = in0 + clip.duration;
  const shown = data.clips.filter(c => c.start < in1 && c.start + c.duration > in0);
  const copies = (state.timeline?.clips || []).filter(c => c.compound === clip.compound).length;
  const speed = Number(clip.speed) || 1;
  const canBreak = !locked && !busy && !clip.speedRamp && Math.abs(speed - 1) < 1e-6;
  return (
    <Section id="insp-compound" title="Composto" defaultOpen
      badge={<Badge tone="accent">{shown.length} clipe{shown.length === 1 ? '' : 's'}</Badge>}>
      <ul className="cmp-list" aria-label="Clipes dentro do composto">
        {shown.slice(0, 12).map(c => (
          <li key={c.id}><span className="cmp-list__kind">{kindOf(c)}</span><span className="cmp-list__name">{c.label || c.text || c.mediaName || c.id}</span></li>
        ))}
        {shown.length > 12 && <li className="cmp-list__more">+{shown.length - 12}</li>}
      </ul>
      <div className="vfx-chips">
        <button type="button" className="vfx-chip" disabled={busy}
          title="Abre o conteúdo na timeline para editar (duplo clique no clipe). Concluir grava de volta."
          onClick={() => { void editCompound(clip.id); }}>
          Editar por dentro
        </button>
        <button type="button" className="vfx-chip" disabled={!canBreak}
          title={canBreak ? 'Os clipes voltam às faixas, no lugar em que aparecem (Ctrl+Alt+G).' : 'Volte a velocidade para 1× para desfazer'}
          onClick={async () => { setBusy(true); try { await breakCompound(clip); } finally { setBusy(false); } }}>
          {busy ? 'Desfazendo…' : 'Desfazer composto'}
        </button>
      </div>
      {copies > 1 && <p className="cmp-note">Usado em {copies} clipes da timeline</p>}
    </Section>
  );
}
