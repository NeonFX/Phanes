// Igualar cor: o clipe (ou os clipes selecionados) passa a ter a aparência de outro, com os controles
// editáveis ajustados (exposição, balanço, contraste, saturação, tons) e o look/LUT da referência.
// "Todos iguais a este" usa o clipe atual como referência para o vídeo inteiro. Desfaz com Ctrl+Z.
import { useState } from 'react';
import { IconButton } from '../../ds/components';
import { state, api, toast, reloadTimeline, clipKind, type Clip } from 'legacy:store';
import { Row } from './controls';

type MatchResult = { matched: number; failed: number; skippedLocked: number; applied: boolean; results: Array<{ clipId: string; after?: number; error?: { message: string } }> };

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const visual = (c: Clip) => Boolean(c.mediaName) && !c.compound && ['video', 'image'].includes(clipKind(c));

export function ColorMatchRow({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const others = (state.timeline?.clips || []).filter(c => c.id !== clip.id && visual(c)).sort((a, b) => a.start - b.start);
  if (!visual(clip) || !others.length) return null;
  const media = (name?: string) => state.medias.find(m => m.name === name);
  // rótulo próprio do clipe; o automático (= nome do arquivo guardado) dá lugar ao nome de exibição da mídia
  const label = (c: Clip) => {
    const own = c.label && c.label !== c.mediaName ? c.label : null;
    return `${own || media(c.mediaName)?.displayName || c.mediaName} · ${fmt(c.start)}`;
  };

  const run = async (body: Record<string, unknown>, doing: string, done: (r: MatchResult) => string) => {
    setBusy(doing);
    try {
      const r = await api<MatchResult>(`/projects/${state.projectId}/color-match`, { json: body });
      await reloadTimeline(true);
      const far = r.results.some(x => (x.after ?? 0) > 6);
      const failed = r.results.find(x => x.error);
      toast(failed && !r.matched ? failed.error!.message : done(r) + (far ? ' · imagens bem diferentes: confira' : ''), Boolean(failed && !r.matched));
    } catch (err) { toast((err as Error).message || 'Não deu para igualar a cor', true); }
    finally { setBusy(null); }
  };
  // com vários clipes selecionados, todos (menos a referência) recebem a cor
  const targets = (refId: string) => {
    const sel = [...state.selection].filter(id => id !== refId && others.concat(clip).some(c => c.id === id && visual(c)));
    return sel.includes(clip.id) && sel.length > 1 ? sel : [clip.id];
  };

  return (
    <Row label="Igualar a" hint="A cor deste clipe passa a combinar com a do clipe escolhido (ajusta os controles, que continuam editáveis)">
      <select className="cs-mini-select" style={{ flex: 1, minWidth: 0 }} aria-label="Igualar a cor a outro clipe"
        value="" disabled={locked || Boolean(busy)}
        onChange={e => {
          const ref = e.target.value;
          if (!ref) return;
          const ids = targets(ref);
          const name = label(others.find(c => c.id === ref)!);
          void run({ referenceClipId: ref, clipIds: ids }, 'Igualando…', r => r.matched > 1 ? `${r.matched} clipes iguais a ${name}` : `Cor igual a ${name}`);
        }}>
        <option value="">{busy || 'Escolher clipe…'}</option>
        {others.map(c => <option key={c.id} value={c.id}>{label(c)}</option>)}
      </select>
      <IconButton icon="layers" size="sm" label="Todos iguais a este: usa este clipe como referência para os outros" disabled={locked || Boolean(busy)}
        onClick={() => void run({ referenceClipId: clip.id, all: true }, 'Igualando todos…', r => `${r.matched} clipe${r.matched === 1 ? '' : 's'} igualado${r.matched === 1 ? '' : 's'} a este${r.skippedLocked ? ` · ${r.skippedLocked} em faixa travada` : ''}`)} />
    </Row>
  );
}
