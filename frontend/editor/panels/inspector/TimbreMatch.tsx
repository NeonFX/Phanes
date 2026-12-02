// Igualar timbre: o som deste clipe (e dos outros da mesma gravação) passa a ter a "cor" do som de outro clipe,
// com um equalizador medido no núcleo (audio-match.js). Não mexe no volume. Desfaz com Ctrl+Z.
import { useState } from 'react';
import { IconButton } from '../../ds/components';
import { state, api, toast, reloadTimeline, flushDebounced, whenIdle, type Clip } from 'legacy:store';
import { Row } from './controls';

type Result = { applied: boolean; note?: string; clips?: number; results?: Array<{ clipId: string; before?: number; after?: number; error?: { message: string } }> };

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const sounding = (c: Clip) => Boolean(c.mediaName) && !c.compound && !c.freeze && !(c as any).multicam
  && !['text', 'caption', 'graphic', 'image'].includes(String(c.type)) && !/\.(png|jpe?g|webp|gif)$/i.test(String(c.mediaName))
  && state.medias.find(m => m.name === c.mediaName)?.audio !== false;

export function TimbreMatchRow({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const match = clip.audio?.match as { ref?: string } | undefined;
  // referência: um clipe por gravação diferente da deste (o primeiro de cada uma)
  const seen = new Set<string>([String(clip.mediaName)]);
  const others = (state.timeline?.clips || []).filter(sounding).sort((a, b) => a.start - b.start)
    .filter(c => (seen.has(String(c.mediaName)) ? false : (seen.add(String(c.mediaName)), true)));
  if (!sounding(clip) || (!others.length && !match)) return null;
  const media = (name?: string) => state.medias.find(m => m.name === name);
  const label = (c: Clip) => {
    const own = c.label && c.label !== c.mediaName ? c.label : null;
    return `${own || media(c.mediaName)?.displayName || c.mediaName} · ${fmt(c.start)}`;
  };

  const run = async (body: Record<string, unknown>, doing: string, done: (r: Result) => string) => {
    setBusy(doing);
    try {
      flushDebounced(); await whenIdle();
      const r = await api<Result>(`/projects/${state.projectId}/timbre-match`, { json: { ...body, expectedRevision: state.timeline?.revision } });
      if (r.applied) await reloadTimeline(true);
      const failed = r.results?.find(x => x.error);
      toast(failed ? failed.error!.message : r.applied ? done(r) : r.note || 'Nada a mudar', Boolean(failed));
    } catch (err) { toast((err as Error).message || 'Não deu para igualar o timbre', true); }
    finally { setBusy(null); }
  };

  return (
    <Row label="Timbre" hint="O timbre deste clipe passa a combinar com o do clipe escolhido (outro microfone ou sala). Vale para todos os clipes da mesma gravação; o volume não muda">
      <select className="cs-mini-select" style={{ flex: 1, minWidth: 0 }} aria-label="Igualar o timbre ao de outro clipe"
        value="" disabled={locked || Boolean(busy) || !others.length}
        onChange={e => {
          const ref = e.target.value;
          if (!ref) return;
          const name = label(others.find(c => c.id === ref)!);
          void run({ referenceClipId: ref, clipIds: [clip.id] }, 'Igualando…', r => `Som igual a ${name}${(r.clips ?? 1) > 1 ? ` · ${r.clips} clipes` : ''}`);
        }}>
        <option value="">{busy || (match ? `Igual a ${media(match.ref)?.displayName || match.ref || 'outro clipe'}` : 'Igualar a…')}</option>
        {others.map(c => <option key={c.id} value={c.id}>{label(c)}</option>)}
      </select>
      {match && <IconButton icon="reset" size="sm" label="Voltar ao som original" disabled={locked || Boolean(busy)}
        onClick={() => void run({ clipIds: [clip.id], off: true }, 'Voltando…', () => 'Som original')} />}
    </Row>
  );
}
