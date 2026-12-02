// Busca por conteúdo da imagem, dentro da busca da biblioteca: o que a pessoa digitou também é procurado
// no que APARECE nas mídias (modelo local, recurso opcional "search"). Cada resultado é um trecho: clique abre
// a mídia com o trecho marcado; clique duplo põe o trecho na timeline.
import { useEffect, useRef, useState } from 'react';
import { state, api, apiUrl, toast, fmtDur, mediaByName } from 'legacy:store';
import { addMedia, holdMedia, openSource, setSourceRange } from 'legacy:actions';
import { addonState, addonProgress, ensureAddon, loadAddons, onAddons } from 'legacy:addons';
import { Button, ProgressBar, Thumbnail } from '../ds/components';

type Hit = { mediaName: string; displayName: string; kind: string; time: number; start: number; end: number; score: number; strength: 'forte' | 'boa' | 'fraca' };
type Index = { state: string; progress: number | null; pending: number; indexed: number; medias: number; error?: { message: string } | null };
type Result = { query: string; hits: Hit[]; index: Index };

const thumb = (h: Hit) => apiUrl(`/projects/${state.projectId}/visual-search/thumb?name=${encodeURIComponent(h.mediaName)}&t=${h.time}`);

export function VisualSearch({ query }: { query: string }) {
  const q = query.trim();
  const [, tick] = useState(0);
  const [res, setRes] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  useEffect(() => { void loadAddons().catch(() => {}); return onAddons(() => tick(n => n + 1)); }, []);
  const addon = addonState('search');
  const ready = Boolean(addon?.installed);

  useEffect(() => {
    if (!ready || q.length < 3) { setRes(null); setBusy(false); return; }
    const id = ++seq.current;
    let timer: ReturnType<typeof setTimeout>;
    const run = async () => {
      setBusy(true);
      try {
        const r = await api<Result>(`/projects/${state.projectId}/visual-search`, { json: { query: q, limit: 12, perMedia: 3 } });
        if (id !== seq.current) return;
        setRes(r);
        // ainda indexando: os resultados vão chegando
        if (r.index.state === 'running') timer = setTimeout(run, 1500);
      } catch (err) {
        if (id === seq.current) { setRes(null); if ((err as { code?: string }).code !== 'ADDON_MISSING') toast((err as Error).message, true); }
      } finally { if (id === seq.current) setBusy(false); }
    };
    timer = setTimeout(run, 450);
    return () => { clearTimeout(timer); seq.current++; };
  }, [q, ready, state.projectId]);

  if (q.length < 3 || !addon) return null;
  if (!ready) {
    const prog = addonProgress(addon);
    return (
      <div className="cs-vsearch">
        {prog
          ? <ProgressBar value={prog.pct} label={prog.label} />
          : <Button size="sm" variant="ghost" icon="search" title="Procura “o que aparece” nos vídeos e imagens, neste computador" onClick={() => void ensureAddon('search')}>Buscar na imagem</Button>}
      </div>
    );
  }
  const idx = res?.index;
  const indexing = idx?.state === 'running';
  if (!res && !busy) return null;

  const open = (h: Hit, add: boolean) => {
    const m = mediaByName(h.mediaName);
    if (!m) return;
    if (m.kind === 'image') { if (add) void addMedia(m); else holdMedia(m); return; }
    setSourceRange(m.name, { in: h.start, out: Math.max(h.end, h.start + 1) });
    if (add) void addMedia(m); else openSource(m);
  };

  return (
    <div className="cs-vsearch" aria-live="polite">
      <div className="cs-vsearch__head">
        <span>Na imagem</span>
        {indexing && <span className="cs-vsearch__prog" title={`Lendo as mídias: ${idx!.indexed} de ${idx!.medias}`}><ProgressBar value={(idx!.progress ?? 0) * 100} label="Lendo as mídias" /></span>}
      </div>
      {res && res.hits.length > 0
        ? <div className="cs-asset-grid" role="list" aria-label="Trechos encontrados na imagem">
            {res.hits.map(h => (
              <div key={`${h.mediaName}|${h.start}`} className={`cs-asset cs-vsearch__hit is-${h.strength}`} role="listitem" tabIndex={0}
                title={`${h.displayName}\n${h.kind === 'image' ? 'Imagem' : `${fmtDur(h.start)} – ${fmtDur(h.end)}`}\nClique abre com o trecho marcado · clique duplo adiciona`}
                onClick={() => open(h, false)} onDoubleClick={() => open(h, true)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); open(h, true); } }}>
                <Thumbnail src={thumb(h)} alt="" fallbackIcon={h.kind === 'image' ? 'image' : 'film'}>
                  <span className="cs-asset__corner">{h.kind === 'image' ? 'IMG' : fmtDur(h.time)}</span>
                </Thumbnail>
                <div className="cs-asset__meta"><span className="cs-asset__name">{h.displayName}</span></div>
              </div>
            ))}
          </div>
        : <div className="cs-vsearch__empty">{busy || indexing ? 'Procurando…' : idx?.error ? idx.error.message : 'Nada parecido na imagem'}</div>}
    </div>
  );
}
