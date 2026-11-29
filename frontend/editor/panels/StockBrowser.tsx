// Banco de mídia no painel Mídia/Áudio: busca vídeos e fotos (Pexels, com a chave gratuita da pessoa) e fotos e
// sons livres (Openverse: CC0, domínio público, CC BY). Só a busca sai da máquina; importar baixa o arquivo para o
// projeto com autor, licença e origem registrados (o crédito fica no menu da mídia e na descrição da publicação).
import { useEffect, useRef, useState } from 'react';
import { state, api, toast, fmtDur, refreshMedias, desktopOpenExternal, type MediaItem, type ApiError } from 'legacy:store';
import { addMedia } from 'legacy:actions';
import { Badge, Button, EmptyState, IconButton, Input, ProgressBar, SegmentedTabs, Spinner, Thumbnail } from '../ds/components';
import { Icon } from '../ds/Icon';

type Kind = 'video' | 'image' | 'audio';
interface StockItem {
  id: string; provider: 'pexels' | 'openverse'; kind: Kind; title: string; thumb?: string | null; preview?: string | null;
  width?: number | null; height?: number | null; duration?: number | null; creator?: string; creatorUrl?: string;
  license: string; licenseLabel: string; licenseUrl?: string; sourceUrl?: string; attribution?: string; credit?: boolean; origin?: string;
}
interface SearchResult { provider: string; kind: Kind; query: string; page: number; total: number; items: StockItem[]; hasMore: boolean }
interface DownloadState { state: 'downloading' | 'importing' | 'done' | 'failed'; received: number; total: number; error?: string }

const KIND_LABEL: Record<Kind, string> = { video: 'Vídeos', image: 'Fotos', audio: 'Sons' };
const pref = <T,>(key: string, fallback: T): T => { try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const setPref = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* opcional */ } };
const aspect = () => { const s = state.timeline?.settings; return s?.width && s?.height ? s.width / s.height : 16 / 9; };

function KeyCard({ onSaved }: { onSaved: () => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!key.trim()) return;
    setBusy(true);
    try { await api('/stock/key', { json: { provider: 'pexels', key: key.trim() } }); toast('Chave do Pexels salva'); onSaved(); }
    catch (err) { toast((err as Error).message, true); }
    finally { setBusy(false); }
  };
  return (
    <div className="cs-stock-key">
      <span className="cs-stock-key__mark"><Icon name="film" size={18} /></span>
      <b>Vídeos do Pexels</b>
      <span className="cs-stock-key__sub">Chave gratuita, uma vez só</span>
      <div className="cs-stock-key__row">
        <Input placeholder="Cole a chave" value={key} onChange={e => setKey(e.target.value)} aria-label="Chave do Pexels" type="password" autoComplete="off"
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void save(); } }} />
        <Button size="sm" variant="primary" loading={busy} disabled={!key.trim()} onClick={() => void save()}>Salvar</Button>
      </div>
      <button type="button" className="cs-stock-link" onClick={() => void desktopOpenExternal('https://www.pexels.com/api/new/')}>Criar chave <Icon name="external" size={11} /></button>
    </div>
  );
}

function credit(it: StockItem) {
  return it.provider === 'pexels' ? `${it.title} — ${it.creator || 'autor'} (Pexels)` : `“${it.title}” — ${it.creator || 'autor desconhecido'}, ${it.licenseLabel}`;
}

function StockCard({ it, dl, onImport }: { it: StockItem; dl?: DownloadState; onImport: (it: StockItem, add: boolean) => void }) {
  const [hover, setHover] = useState(false);
  const busy = dl && (dl.state === 'downloading' || dl.state === 'importing');
  const pct = dl?.total ? (dl.received / dl.total) * 100 : undefined;
  return (
    <div className={`cs-asset cs-stock-card${busy ? ' is-busy' : ''}`} role="listitem" tabIndex={0}
      title={`${it.title}\n${it.creator ? `${it.creator} · ` : ''}${it.licenseLabel}\nClique duplo: adicionar no playhead`}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onDoubleClick={() => !busy && onImport(it, true)}
      onKeyDown={e => { if (e.key === 'Enter' && !busy) { e.preventDefault(); e.stopPropagation(); onImport(it, true); } }}>
      <Thumbnail src={it.thumb || null} alt="" fallbackIcon={it.kind === 'image' ? 'image' : 'film'}>
        {hover && it.kind === 'video' && it.preview && <video className="cs-stock-card__preview" src={it.preview} autoPlay muted loop playsInline />}
        <span className="cs-asset__corner">{it.kind === 'video' && it.duration ? fmtDur(it.duration) : ''}</span>
        {busy && <span className="cs-asset__progress"><ProgressBar value={pct} indeterminate={pct === undefined || dl?.state === 'importing'} label="Baixando" /></span>}
      </Thumbnail>
      <div className="cs-asset__meta">
        <span className="cs-asset__name">{it.creator || it.title}</span>
        <span className="cs-asset__badges"><Badge tone={it.credit ? 'info' : 'neutral'} title={it.credit ? 'Pede crédito ao autor' : 'Crédito opcional'}>{it.licenseLabel}</Badge></span>
      </div>
      {!busy && <div className="cs-asset__actions" onDoubleClick={e => e.stopPropagation()}>
        {it.sourceUrl && <IconButton size="sm" icon="external" label="Ver na origem" onClick={() => void desktopOpenExternal(it.sourceUrl!)} />}
        <IconButton size="sm" icon="download" label="Baixar para o projeto" onClick={() => onImport(it, false)} />
        <IconButton size="sm" icon="plus" label="Adicionar no playhead" className="is-primary" onClick={() => onImport(it, true)} />
      </div>}
    </div>
  );
}

function StockRow({ it, dl, playing, onPlay, onImport }: { it: StockItem; dl?: DownloadState; playing: boolean; onPlay: () => void; onImport: (it: StockItem, add: boolean) => void }) {
  const busy = dl && (dl.state === 'downloading' || dl.state === 'importing');
  const pct = dl?.total ? (dl.received / dl.total) * 100 : undefined;
  return (
    <div className="cs-asset-row cs-stock-row" role="listitem" tabIndex={0} title={`${it.title}\n${it.creator ? `${it.creator} · ` : ''}${it.licenseLabel}`}
      onDoubleClick={() => !busy && onImport(it, true)}>
      <button type="button" className={`cs-stock-play${playing ? ' is-on' : ''}`} aria-label={playing ? 'Parar prévia' : 'Ouvir prévia'} onClick={onPlay}>
        <Icon name={playing ? 'pause' : 'play'} size={13} />
      </button>
      <span className="cs-asset-row__name">
        <span className="cs-asset-row__text">{it.title}</span>
        <Badge tone={it.credit ? 'info' : 'neutral'}>{it.licenseLabel}</Badge>
      </span>
      <span className="cs-asset-row__dur">{busy ? <Spinner size={12} /> : it.duration ? fmtDur(it.duration) : ''}</span>
      {busy && <span className="cs-stock-row__bar"><ProgressBar value={pct} indeterminate={pct === undefined} label="Baixando" /></span>}
      {!busy && <span className="cs-asset-row__actions">
        <IconButton size="sm" icon="download" label="Baixar para o projeto" onClick={() => onImport(it, false)} />
        <IconButton size="sm" icon="plus" label="Adicionar no playhead" onClick={() => onImport(it, true)} />
      </span>}
    </div>
  );
}

export function StockBrowser({ kinds }: { kinds: Kind[] }) {
  const [kind, setKind] = useState<Kind>(() => { const k = pref<Kind>(`cs-stock-kind-${kinds.join('')}`, kinds[0]); return kinds.includes(k) ? k : kinds[0]; });
  const [query, setQuery] = useState(() => pref('cs-stock-q', ''));
  const [res, setRes] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ code?: string; message: string } | null>(null);
  const [pexels, setPexels] = useState<boolean | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [dls, setDls] = useState<Record<string, DownloadState>>({});
  const [playing, setPlaying] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const pending = useRef(new Set<string>());
  const seq = useRef(0);

  const loadProviders = () => api<{ pexels: boolean }>('/stock/providers').then(p => setPexels(p.pexels)).catch(() => setPexels(false));
  useEffect(() => { void loadProviders(); }, []);
  useEffect(() => () => { audioRef.current?.pause(); }, []);

  const needsKey = kind === 'video' && pexels === false;

  const run = async (page = 1, k: Kind = kind, q: string = query) => {
    const text = q.trim();
    if (!text || (k === 'video' && pexels === false)) return;
    const my = ++seq.current;
    setLoading(true); setError(null);
    try {
      const r = await api<SearchResult>(`/stock/search?kind=${k}&q=${encodeURIComponent(text)}&page=${page}&aspect=${aspect().toFixed(4)}`);
      if (my !== seq.current) return;
      setRes(prev => page > 1 && prev && prev.query === r.query && prev.kind === r.kind ? { ...r, items: [...prev.items, ...r.items.filter(i => !prev.items.some(p => p.id === i.id))] } : r);
      setPref('cs-stock-q', text);
    } catch (err) {
      if (my !== seq.current) return;
      const e = err as ApiError & { data?: { code?: string } };
      const code = (e as { code?: string }).code || e.data?.code;
      if (code === 'STOCK_NEEDS_KEY' || code === 'STOCK_KEY') setPexels(false);
      setError({ code, message: e.message });
    } finally { if (my === seq.current) setLoading(false); }
  };
  // trocar o tipo refaz a busca com o mesmo texto
  useEffect(() => { setRes(null); if (query.trim() && !needsKey) void run(1, kind); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [kind, pexels]);

  // progresso dos downloads em andamento
  useEffect(() => {
    if (!Object.values(dls).some(d => d.state === 'downloading' || d.state === 'importing')) return;
    const t = setInterval(() => {
      api<Record<string, DownloadState>>('/stock/downloads').then(all => setDls(prev => {
        const next = { ...prev };
        for (const id of pending.current) if (all[id]) next[id] = all[id];
        return next;
      })).catch(() => {});
    }, 400);
    return () => clearInterval(t);
  }, [dls]);

  const importItem = async (it: StockItem, add: boolean) => {
    if (!state.projectId || pending.current.has(it.id)) return;
    pending.current.add(it.id);
    setDls(d => ({ ...d, [it.id]: { state: 'downloading', received: 0, total: 0 } }));
    try {
      const r = await api<{ media: MediaItem; already?: boolean }>('/stock/import', { json: { projectId: state.projectId, id: it.id } });
      await refreshMedias();
      const m = state.medias.find(x => x.name === r.media.name) || r.media;
      if (add) await addMedia(m);
      else toast(r.already ? 'Já está no projeto' : `“${it.title}” no projeto`);
    } catch (err) {
      toast((err as Error).message || 'Não foi possível baixar', true);
    } finally {
      pending.current.delete(it.id);
      setDls(d => { const n = { ...d }; delete n[it.id]; return n; });
    }
  };

  const togglePlay = (it: StockItem) => {
    const a = audioRef.current || (audioRef.current = new Audio());
    if (playing === it.id) { a.pause(); setPlaying(null); return; }
    a.src = it.preview || '';
    a.onended = () => setPlaying(null);
    void a.play().then(() => setPlaying(it.id)).catch(() => { setPlaying(null); toast('Prévia indisponível', true); });
  };

  const source = res?.provider === 'pexels' || (kind === 'video') ? 'Pexels' : 'Openverse';
  const audio = kind === 'audio';

  return (
    <div className="cs-stock">
      <div className="cs-library__tools">
        <Input icon="search" placeholder={audio ? 'Buscar sons livres' : kind === 'video' ? 'Buscar vídeos' : 'Buscar fotos'} value={query}
          onChange={e => setQuery(e.target.value)} aria-label="Buscar no banco de mídia" disabled={needsKey}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void run(1); } if (e.key === 'Escape') { setQuery(''); e.stopPropagation(); } }} />
        {kinds.length > 1 && <SegmentedTabs label="Tipo" value={kind} onChange={v => { setKind(v); setPref(`cs-stock-kind-${kinds.join('')}`, v); }}
          items={kinds.map(k => ({ value: k, label: KIND_LABEL[k] }))} />}
      </div>
      {needsKey || showKey
        ? <KeyCard onSaved={() => { setShowKey(false); void loadProviders(); }} />
        : error && !res?.items.length
          ? <EmptyState icon="warn" title="Busca indisponível" action={<Button size="sm" onClick={() => void run(1)}>Tentar de novo</Button>}>{error.message}</EmptyState>
          : !res
            ? loading ? <div className="cs-stock-wait"><Spinner size={18} /></div>
              : <EmptyState icon="search" title={audio ? 'Sons livres' : 'Vídeos e fotos livres'}>{audio ? 'Efeitos e ambientes para usar no vídeo.' : 'Licença para usar no vídeo, com o crédito guardado.'}</EmptyState>
            : !res.items.length
              ? <EmptyState icon="search" title="Nada encontrado">{kind !== 'video' && source === 'Openverse' ? 'Tente em inglês.' : 'Tente outras palavras.'}</EmptyState>
              : <>
                  <div className={audio ? 'cs-asset-list' : 'cs-asset-grid'} role="list" aria-label="Resultados do banco de mídia">
                    {res.items.map(it => audio
                      ? <StockRow key={it.id} it={it} dl={dls[it.id]} playing={playing === it.id} onPlay={() => togglePlay(it)} onImport={importItem} />
                      : <StockCard key={it.id} it={it} dl={dls[it.id]} onImport={importItem} />)}
                  </div>
                  {res.hasMore && <Button size="sm" variant="ghost" className="cs-stock-more" loading={loading} onClick={() => void run(res.page + 1)}>Mais resultados</Button>}
                </>}
      <footer className="cs-stock-foot">
        <span>{source}{source === 'Openverse' ? ' · CC0, CC BY' : ''}</span>
        {(kind !== 'audio') && pexels && <button type="button" className="cs-stock-link" onClick={() => setShowKey(s => !s)}>{showKey ? 'Fechar' : 'Chave'}</button>}
      </footer>
    </div>
  );
}

export { credit as stockCredit };
