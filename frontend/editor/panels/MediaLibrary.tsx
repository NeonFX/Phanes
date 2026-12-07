// Biblioteca de mídia (abas Mídia e Áudio) em React.
// Lê `state.medias` (canônico no backend, carregado pelo store) e usa as mesmas operações do legado:
// addMedia (operações de timeline com revisão), /media/delete, relink e revelar no Explorador.
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import {
  state, api, toast, thumbUrl, fmtDur, refreshMedias, reloadTimeline, desktopOpenPath, desktopPickPath,
  selectedClips, clipKind, desktopOpenExternal, MEDIA_ACCEPT, type MediaItem, type ApiError
} from 'legacy:store';
import { addMedia, detachAudio, placeMedia, holdMedia, openSource, sourceRange, setSourceRange } from 'legacy:actions';
import { Skim } from './SourceMonitor';
import { setDragItem } from 'legacy:timeline';
import { useEditorState } from '../bridge/store';
import { Badge, Button, EmptyState, IconButton, Input, ProgressBar, SegmentedTabs, Thumbnail, Tooltip } from '../ds/components';
import { ContextMenu, Modal, confirmDialog, type MenuItem } from '../ds/overlays';
import { Icon } from '../ds/Icon';
import { VoiceRecorder } from './VoiceRecorder';
import { SoundCard } from './SoundCard';
import { StockBrowser } from './StockBrowser';
import { VisualSearch } from './VisualSearch';

export interface MediaLibraryProps {
  variant: 'visual' | 'audio';
  importMessage: string | null;
  onImport: (accept: string) => void;
  onRelinkAll: () => void;
}

type Sort = 'recent' | 'name' | 'duration';
const isMissing = (m: MediaItem) => Boolean(m.missingMedia || m.missing || m.status === 'missing');
// mídia derivada, gerida pelo efeito que a criou (máscaras, fundos, cópias invertidas de "tocar ao contrário",
// som gravado dos clipes compostos)
const DERIVED = /^(matte|bgplate|evidence)_|-invertido-[a-f0-9]{8}\.(mp4|m4a)$|^composto_[\w-]+\.wav$/i;
const label = (m: MediaItem) => m.displayName || m.name;
const pref = <T,>(key: string, fallback: T): T => { try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const setPref = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* opcional */ } };

/* ---------- Pastas e favoritos (no índice de mídia do projeto) ---------- */
let dragging: MediaItem | null = null; // mídia arrastada da biblioteca (soltar numa pasta move para ela)
async function organize(names: string[], patch: { folder?: string | null; starred?: boolean }) {
  try { await api('/media/organize', { json: { projectId: state.projectId, names, ...patch } }); await refreshMedias(); }
  catch (err) { toast((err as Error).message || 'Não foi possível organizar', true); }
}
async function renameFolder(from: string, to: string) {
  try { await api('/media/folder', { json: { projectId: state.projectId, from, to } }); await refreshMedias(); }
  catch (err) { toast((err as Error).message || 'Não foi possível renomear', true); }
}
function stockCredit(m: MediaItem) {
  const s = m.stock!;
  return s.provider === 'pexels' ? `${s.title || label(m)} — ${s.creator || 'autor'} (Pexels)` : `“${s.title || label(m)}” — ${s.creator || 'autor desconhecido'}, ${s.licenseLabel || s.license}${s.licenseUrl ? ` (${s.licenseUrl})` : ''}`;
}
async function copyCredit(m: MediaItem) {
  try { await navigator.clipboard.writeText(stockCredit(m)); toast('Crédito copiado'); } catch { toast(stockCredit(m)); }
}
type FolderAsk = { mode: 'new'; names: string[] } | { mode: 'rename'; from: string };
let askFolder: (a: FolderAsk) => void = () => {};

async function removeMedia(m: MediaItem) {
  const ok = await confirmDialog({ title: 'Remover mídia do projeto', message: `"${label(m)}" sai da biblioteca deste projeto. O arquivo original no disco não é apagado.`, confirmLabel: 'Remover', tone: 'danger' });
  if (!ok) return;
  try {
    await api('/media/delete', { json: { projectId: state.projectId, name: m.name } });
  } catch (err) {
    const e = err as ApiError;
    if (e.status !== 409) { toast(e.message, true); return; }
    const force = await confirmDialog({ title: 'Mídia em uso na timeline', message: `${e.message}. Remover a mídia e esses clipes? A remoção pode ser desfeita (Ctrl+Z).`, confirmLabel: 'Remover mídia e clipes', tone: 'danger' });
    if (!force) return;
    await api('/media/delete', { json: { projectId: state.projectId, name: m.name, force: true } });
    await reloadTimeline(true);
  }
  await refreshMedias();
}
async function revealMedia(m: MediaItem) {
  try { await desktopOpenPath({ projectId: state.projectId, mediaName: m.name, targetPath: m.resolvedPath || m.path || undefined, reveal: true }); }
  catch (err) { toast((err as Error).message || 'Não foi possível abrir o arquivo no Explorador', true); }
}
async function relinkMedia(m: MediaItem) {
  try {
    const picked = await desktopPickPath({ mode: 'file', title: `Localizar mídia "${label(m)}"` });
    if (!picked) return;
    await api(`/projects/${encodeURIComponent(state.projectId || '')}/media/relink`, { json: { assetId: m.id || m.name, mediaName: m.name, newPath: picked } });
    toast(`Mídia "${label(m)}" relinkada`);
    await Promise.all([refreshMedias(), reloadTimeline(true)]);
  } catch (err) { toast((err as Error).message || 'Falha ao relinkar mídia', true); }
}

function menuFor(m: MediaItem, folders: string[]): MenuItem[] {
  const missing = isMissing(m);
  const moveTo: MenuItem[] = folders.filter(f => f !== m.folder).slice(0, 6).map(f => ({ label: `Mover para “${f}”`, icon: 'folder', onSelect: () => void organize([m.name], { folder: f }) }));
  return [
    { label: 'Adicionar à timeline', icon: 'plus', disabled: missing, onSelect: () => addMedia(m) },
    ...(m.kind !== 'image' ? [{ label: 'Ver e marcar o trecho', icon: 'play', disabled: missing, onSelect: () => openSource(m) }] : []),
    ...(sourceRange(m.name) ? [{ label: 'Usar a mídia inteira', icon: 'reset', onSelect: () => setSourceRange(m.name, null) }] : []),
    { label: 'Inserir no playhead', icon: 'insert', kbd: ',', disabled: missing, onSelect: () => placeMedia(m, 'insert') },
    { label: 'Sobrescrever no playhead', icon: 'overwrite', kbd: '.', disabled: missing, onSelect: () => placeMedia(m, 'overwrite') },
    { label: 'Revelar no Explorador', icon: 'folder', disabled: missing && !m.resolvedPath && !m.path, onSelect: () => revealMedia(m) },
    ...(missing ? [{ label: 'Relinkar mídia…', icon: 'link', onSelect: () => relinkMedia(m) }] : []),
    { label: m.starred ? 'Tirar dos favoritos' : 'Favoritar', icon: 'star', onSelect: () => void organize([m.name], { starred: !m.starred }) },
    ...moveTo,
    { label: 'Nova pasta…', icon: 'folder-plus', onSelect: () => askFolder({ mode: 'new', names: [m.name] }) },
    ...(m.folder ? [{ label: 'Tirar da pasta', icon: 'folder', onSelect: () => void organize([m.name], { folder: null }) }] : []),
    ...(m.stock ? [{ label: 'Copiar crédito', icon: 'copy', onSelect: () => void copyCredit(m) }, ...(m.stock.sourceUrl ? [{ label: 'Ver na origem', icon: 'external', onSelect: () => void desktopOpenExternal(m.stock!.sourceUrl!) }] : [])] : []),
    { label: 'Remover do projeto', icon: 'trash', danger: true, onSelect: () => removeMedia(m) }
  ];
}

function dragProps(m: MediaItem) {
  if (isMissing(m)) return {};
  return {
    draggable: true,
    onDragStart: (ev: DragEvent) => { dragging = m; setDragItem({ kind: 'media', media: m }); ev.dataTransfer.effectAllowed = 'copyMove'; ev.dataTransfer.setData('text/plain', 'media'); },
    onDragEnd: () => { dragging = null; setDragItem(null); }
  };
}

function MediaBadges({ m }: { m: MediaItem }) {
  if (isMissing(m)) return <Badge tone="danger">Ausente</Badge>;
  return <>
    {m.proxy?.status === 'running' && <Badge tone="accent" title="Gerando proxy de edição">proxy {Math.round(m.proxy.progress || 0)}%</Badge>}
    {m.contentChangedAt && <Badge tone="warn" title={`Arquivo substituído (${m.contentChangedAt.slice(0, 16).replace('T', ' ')}): miniaturas, proxy e forma de onda refeitos; análise e transcrição marcadas para nova análise.`}>conteúdo novo</Badge>}
    {m.duplicateOf && <Badge title={`Mesmo conteúdo de ${m.duplicateOfLabel || m.duplicateOf}`}>duplicada</Badge>}
    {m.stock && <Badge tone={m.stock.credit ? 'info' : 'neutral'} title={`${m.stock.creator ? `${m.stock.creator} · ` : ''}${m.stock.licenseLabel || ''}${m.stock.credit ? ' · pede crédito' : ''}`}>{m.stock.licenseLabel || 'banco'}</Badge>}
  </>;
}

function MediaCard({ m, folders }: { m: MediaItem; folders: string[] }) {
  const missing = isMissing(m);
  const primary = () => (missing ? relinkMedia(m) : addMedia(m));
  return (
    <ContextMenu items={menuFor(m, folders)}>
      <div className={`cs-asset${missing ? ' is-missing' : ''}`} role="listitem" tabIndex={0} {...dragProps(m)}
        aria-label={`${label(m)}${missing ? ', arquivo ausente' : `, ${m.kind === 'image' ? 'imagem' : fmtDur(m.duration)}`}`}
        title={missing ? `${label(m)}\nArquivo ausente — use Relinkar` : m.kind === 'image' ? `${label(m)}\nClique duplo ou Enter adiciona · arraste para a timeline` : `${label(m)}\nClique abre para ver · I e O marcam o trecho · clique duplo adiciona`}
        onClick={() => { if (!missing) openSource(m); }} onDoubleClick={primary} onFocus={() => { if (!missing) holdMedia(m); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); primary(); } }}>
        <Thumbnail src={missing ? null : thumbUrl(m.name)} alt="" fallbackIcon={missing ? 'warn' : m.kind === 'image' ? 'image' : 'film'}>
          {!missing && m.kind === 'video' && <Skim m={m} />}
          <span className="cs-asset__corner">{m.kind === 'image' ? 'IMG' : missing ? '' : fmtDur(m.duration)}</span>
          {m.proxy?.status === 'running' && <span className="cs-asset__progress"><ProgressBar value={m.proxy.progress} label="Proxy" /></span>}
          {m.starred && <span className="cs-asset__star" aria-label="Favorita"><Icon name="star-fill" size={11} /></span>}
        </Thumbnail>
        <div className="cs-asset__meta">
          <span className="cs-asset__name">{label(m)}</span>
          <span className="cs-asset__badges"><MediaBadges m={m} /></span>
        </div>
        <div className="cs-asset__actions" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
          {missing
            ? <Button size="sm" variant="danger" icon="link" onClick={() => relinkMedia(m)}>Relinkar</Button>
            : <>
              <IconButton size="sm" icon={m.starred ? 'star-fill' : 'star'} label={m.starred ? 'Tirar dos favoritos' : 'Favoritar'} active={m.starred} onClick={() => void organize([m.name], { starred: !m.starred })} />
              <IconButton size="sm" icon="trash" label="Remover do projeto" onClick={() => removeMedia(m)} />
              <IconButton size="sm" icon="plus" label="Adicionar à timeline" className="is-primary" onClick={() => addMedia(m)} />
            </>}
        </div>
      </div>
    </ContextMenu>
  );
}

function MediaRow({ m, folders }: { m: MediaItem; folders: string[] }) {
  const missing = isMissing(m);
  const primary = () => (missing ? relinkMedia(m) : addMedia(m));
  return (
    <ContextMenu items={menuFor(m, folders)}>
      <div className={`cs-asset-row${missing ? ' is-missing' : ''}`} role="listitem" tabIndex={0} {...dragProps(m)}
        title={missing ? 'Arquivo ausente — clique em Relinkar' : m.kind === 'image' ? 'Arraste para uma faixa · clique duplo ou Enter adiciona' : 'Clique abre para ouvir e marcar o trecho · clique duplo adiciona · arraste para uma faixa'}
        onClick={() => { if (!missing) openSource(m); }} onDoubleClick={primary} onFocus={() => { if (!missing) holdMedia(m); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); primary(); } }}>
        {m.kind === 'audio'
          ? <span className="cs-asset-row__icon"><Icon name="audio" size={15} /></span>
          : <span className="cs-asset-row__thumb"><Thumbnail src={missing ? null : thumbUrl(m.name)} alt="" fallbackIcon={m.kind === 'image' ? 'image' : 'film'} /></span>}
        <span className="cs-asset-row__name">{m.starred && <span className="cs-asset-row__star" aria-label="Favorita"><Icon name="star-fill" size={11} /></span>}<span className="cs-asset-row__text">{label(m)}</span><span className="cs-asset__badges"><MediaBadges m={m} /></span></span>
        <span className="cs-asset-row__dur">{missing ? '' : m.kind === 'image' ? 'IMG' : fmtDur(m.duration)}</span>
        <span className="cs-asset-row__actions" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
          {missing
            ? <Button size="sm" variant="danger" onClick={() => relinkMedia(m)}>Relinkar</Button>
            : <>
              <IconButton size="sm" icon="plus" label="Adicionar à timeline" onClick={() => addMedia(m)} />
              <IconButton size="sm" icon={m.starred ? 'star-fill' : 'star'} label={m.starred ? 'Tirar dos favoritos' : 'Favoritar'} active={m.starred} onClick={() => void organize([m.name], { starred: !m.starred })} />
            </>}
          <IconButton size="sm" icon="trash" label="Remover do projeto" onClick={() => removeMedia(m)} />
        </span>
      </div>
    </ContextMenu>
  );
}

/** Nome de pasta: nova (com as mídias escolhidas) ou renomear uma existente. */
function FolderDialog({ ask, folders, onClose, onEmpty, onRenamed }: { ask: FolderAsk | null; folders: string[]; onClose: () => void; onEmpty: (name: string) => void; onRenamed: (from: string, to: string) => void }) {
  const [name, setName] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => { setName(ask?.mode === 'rename' ? ask.from : ''); if (ask) setTimeout(() => inputRef.current?.select(), 30); }, [ask]);
  const clean = name.replace(/[\\/]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
  const taken = Boolean(clean) && folders.includes(clean) && !(ask?.mode === 'rename' && ask.from === clean);
  const submit = async () => {
    if (!ask || !clean) return;
    // pasta nova sem mídia ainda: aparece na barra até receber a primeira (pastas vazias não são guardadas)
    if (ask.mode === 'new') { if (ask.names.length) await organize(ask.names, { folder: clean }); else onEmpty(clean); }
    else if (clean !== ask.from) { await renameFolder(ask.from, clean); onRenamed(ask.from, clean); }
    onClose();
  };
  return (
    <Modal open={Boolean(ask)} onOpenChange={o => { if (!o) onClose(); }} title={ask?.mode === 'rename' ? 'Renomear pasta' : 'Nova pasta'} width={360}
      footer={<><Button size="sm" variant="ghost" onClick={onClose}>Cancelar</Button><Button size="sm" variant="primary" disabled={!clean} onClick={() => void submit()}>{ask?.mode === 'rename' ? 'Renomear' : taken ? 'Mover' : 'Criar'}</Button></>}>
      <Input ref={inputRef} icon="folder" placeholder="Nome da pasta" value={name} onChange={e => setName(e.target.value)} aria-label="Nome da pasta" maxLength={48}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } }} />
      {taken && ask?.mode === 'rename' && <p className="cs-folder-note">Já existe: as mídias se juntam a ela.</p>}
    </Modal>
  );
}

/** Pastas e favoritos como filtros; soltar uma mídia numa pasta move a mídia para ela. */
function FolderBar({ folders, filter, starred, onFilter, onUndo }: { folders: Array<{ name: string; count: number }>; filter: string; starred: number; onFilter: (f: string) => void; onUndo: (name: string) => void }) {
  const [over, setOver] = useState<string | null>(null);
  const drop = (target: string) => ({
    onDragOver: (e: DragEvent) => { if (dragging) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOver(target); } },
    onDragLeave: () => setOver(o => (o === target ? null : o)),
    onDrop: (e: DragEvent) => {
      e.preventDefault(); setOver(null);
      const m = dragging; dragging = null;
      if (!m) return;
      if (target === 'all') void organize([m.name], { folder: null });
      else if (target === 'starred') void organize([m.name], { starred: true });
      else void organize([m.name], { folder: target.slice(7) });
    }
  });
  const chip = (id: string, content: ReactNode, title: string, extra: Record<string, unknown> = {}) => (
    <button key={id} type="button" className={`cs-folder-chip${filter === id ? ' is-active' : ''}${over === id ? ' is-over' : ''}`} title={title}
      aria-pressed={filter === id} onClick={() => onFilter(filter === id && id !== 'all' ? 'all' : id)} {...drop(id)} {...extra}>{content}</button>
  );
  return (
    <div className="cs-folder-bar" role="toolbar" aria-label="Pastas">
      {chip('all', 'Tudo', 'Todas as mídias · solte aqui para tirar da pasta')}
      {starred > 0 && chip('starred', <><Icon name="star-fill" size={11} /><span>{starred}</span></>, 'Favoritas · solte aqui para favoritar')}
      {folders.map(f => (
        <ContextMenu key={f.name} items={[
          { label: 'Renomear…', icon: 'edit', onSelect: () => askFolder({ mode: 'rename', from: f.name }) },
          { label: 'Desfazer pasta', icon: 'folder', onSelect: () => { onUndo(f.name); if (f.count) void renameFolder(f.name, ''); } }
        ]}>
          {chip(`folder:${f.name}`, <><Icon name="folder" size={11} /><span className="cs-folder-chip__name">{f.name}</span><span className="cs-folder-chip__n">{f.count}</span></>, `${f.name} · solte aqui para mover · botão direito para renomear`)}
        </ContextMenu>
      ))}
    </div>
  );
}

export function MediaLibrary({ variant, importMessage, onImport, onRelinkAll }: MediaLibraryProps) {
  const medias = useEditorState(['medias', 'project'], s => s.medias);
  const projectId = useEditorState(['project'], s => s.projectId);
  const canDetach = useEditorState(['selection', 'timeline'], () => selectedClips().some(c => clipKind(c) === 'video'));
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>(() => pref(`cs-lib-sort-${variant}`, 'recent'));
  const [view, setView] = useState<'grid' | 'list'>(() => pref('cs-lib-view', 'grid'));
  const [mode, setMode] = useState<'project' | 'stock'>(() => pref(`cs-lib-mode-${variant}`, 'project'));
  const [filter, setFilter] = useState('all');
  const [ask, setAsk] = useState<FolderAsk | null>(null);
  const [pendingFolders, setPendingFolders] = useState<string[]>([]);
  const [recorderOpen, setRecorderOpen] = useState(false);
  const isAudio = variant === 'audio';
  askFolder = setAsk;
  useEffect(() => { setFilter('all'); setPendingFolders([]); }, [projectId]);

  const base = useMemo(() => medias.filter(m => !DERIVED.test(m.name) && (isAudio ? m.kind === 'audio' : m.kind !== 'audio')), [medias, isAudio]);
  const folders = useMemo(() => {
    const c = new Map<string, number>();
    for (const m of base) if (m.folder) c.set(m.folder, (c.get(m.folder) || 0) + 1);
    for (const p of pendingFolders) if (!c.has(p)) c.set(p, 0);
    return [...c].sort((a, b) => a[0].localeCompare(b[0], 'pt-BR', { numeric: true })).map(([name, count]) => ({ name, count }));
  }, [base, pendingFolders]);
  const allFolders = useMemo(() => [...new Set([...medias.map(m => m.folder).filter(Boolean) as string[], ...pendingFolders])].sort((a, b) => a.localeCompare(b, 'pt-BR')), [medias, pendingFolders]);
  const starredCount = base.filter(m => m.starred).length;
  // a pasta filtrada sumiu (renomeada, desfeita, última mídia removida): volta para Tudo
  useEffect(() => {
    if (filter.startsWith('folder:') && !folders.some(f => `folder:${f.name}` === filter)) setFilter('all');
    if (filter === 'starred' && !starredCount) setFilter('all');
  }, [folders, starredCount, filter]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = base;
    if (filter === 'starred') list = list.filter(m => m.starred);
    else if (filter.startsWith('folder:')) list = list.filter(m => m.folder === filter.slice(7));
    if (q) list = list.filter(m => `${label(m)} ${m.folder || ''} ${m.stock?.creator || ''}`.toLowerCase().includes(q));
    const sorted = [...list];
    if (sort === 'name') sorted.sort((a, b) => label(a).localeCompare(label(b), 'pt-BR', { numeric: true }));
    else if (sort === 'duration') sorted.sort((a, b) => (b.duration || 0) - (a.duration || 0));
    return { all: base, shown: sorted };
  }, [base, query, sort, filter]);

  const missingAll = medias.filter(isMissing).length;
  const missingHere = items.all.filter(isMissing).length;
  // os formatos que o servidor converte na importação (.opus do WhatsApp, .wma, .aiff; HEIC, .mts…) entram também
  const accept = isAudio ? `audio/*,${MEDIA_ACCEPT.split(',').filter(a => /^\.(opus|oga|mpga|m4b|m4r|wma|amr|awb|aif|aiff|aifc|caf|ac3|eac3|ec3|dts|mka|3ga|mp2|weba|spx|wv|ape|tta|au|snd)$/.test(a)).join(',')}` : `${MEDIA_ACCEPT},.json,.lottie`;
  const listView = isAudio || view === 'list';
  const stock = mode === 'stock';
  const switchMode = (v: 'project' | 'stock') => { setMode(v); setPref(`cs-lib-mode-${variant}`, v); };

  return (
    <div className="cs-library" data-variant={variant}>
      <header className="cs-panel-head">
        <h2 title={isAudio ? 'Áudio' : 'Mídia do projeto'}><span className="cs-panel-head__title">{isAudio ? 'Áudio' : 'Mídia'}</span>{!stock && <span className="cs-panel-head__count">{items.all.length}</span>}</h2>
        {!stock && isAudio && <IconButton size="sm" icon="mic" label="Gravar voz pelo microfone" onClick={() => setRecorderOpen(true)} />}
        {!stock && <Button size="sm" variant="primary" icon="upload" aria-label="Importar" title="Importar" onClick={() => onImport(accept)} loading={Boolean(importMessage)}>Importar</Button>}
      </header>
      <div className="cs-library__source">
        <SegmentedTabs label="Origem" value={mode} onChange={switchMode}
          items={[{ value: 'project', icon: 'media', label: 'Projeto', title: 'Mídias deste projeto' }, { value: 'stock', icon: 'globe', label: 'Banco', title: isAudio ? 'Sons livres para usar' : 'Vídeos e fotos livres para usar' }]} />
      </div>
      {stock
        ? <StockBrowser kinds={isAudio ? ['audio'] : ['video', 'image']} />
        : <>
          {isAudio && <SoundCard />}
          {items.all.length > 0 && (
            <div className="cs-library__tools">
              <Input icon="search" placeholder={isAudio ? 'Buscar áudio' : 'Buscar mídia'} value={query} onChange={e => setQuery(e.target.value)} aria-label="Buscar na biblioteca"
                onKeyDown={e => { if (e.key === 'Escape') { setQuery(''); e.stopPropagation(); } }} />
              <Tooltip content="Ordenar">
                <select className="cs-mini-select" value={sort} aria-label="Ordenar" onChange={e => { const v = e.target.value as Sort; setSort(v); setPref(`cs-lib-sort-${variant}`, v); }}>
                  <option value="recent">Recentes</option><option value="name">Nome</option><option value="duration">Duração</option>
                </select>
              </Tooltip>
              <IconButton size="sm" icon="folder-plus" label="Nova pasta" onClick={() => setAsk({ mode: 'new', names: [] })} />
              {!isAudio && <SegmentedTabs label="Visualização" value={view} onChange={v => { setView(v); setPref('cs-lib-view', v); }}
                items={[{ value: 'grid', icon: 'grid', title: 'Grade' }, { value: 'list', icon: 'list', title: 'Lista' }]} />}
            </div>
          )}
          {(folders.length > 0 || starredCount > 0) && <FolderBar folders={folders} filter={filter} starred={starredCount} onFilter={setFilter} onUndo={n => setPendingFolders(p => p.filter(x => x !== n))} />}
          {missingAll > 0 && (
            <div className="cs-callout cs-callout--danger" role="alert">
              <Icon name="warn" size={14} />
              <span>{missingHere > 0 ? `${missingHere} mídia${missingHere > 1 ? 's' : ''} ausente${missingHere > 1 ? 's' : ''} nesta aba` : `${missingAll} mídia${missingAll > 1 ? 's' : ''} ausente${missingAll > 1 ? 's' : ''} no projeto`}</span>
              <Button size="sm" onClick={onRelinkAll}>Reconectar em lote…</Button>
            </div>
          )}
          {importMessage && <div className="cs-callout cs-callout--info" role="status"><Icon name="upload" size={14} /><span>{importMessage}</span></div>}
          {items.all.length === 0
            ? <EmptyState icon={isAudio ? 'audio' : 'media'} title={isAudio ? 'Músicas e narrações' : 'Nenhuma mídia no projeto'}
                action={<div className="cs-empty__row"><Button size="sm" icon="upload" onClick={() => onImport(accept)}>Importar arquivos</Button><Button size="sm" variant="ghost" icon="globe" onClick={() => switchMode('stock')}>Banco</Button></div>}>
                {isAudio ? 'Solte aqui trilhas, narrações e efeitos.' : 'Solte vídeos e imagens aqui, ou busque no banco.'}
              </EmptyState>
            : items.shown.length === 0
              ? query && !isAudio ? <div className="cs-vsearch__empty">Nenhum nome com “{query}”</div>
              : <EmptyState icon={query ? 'search' : 'folder'} title={query ? 'Nada encontrado' : 'Vazia'}>{query ? <>Nenhum nome corresponde a “{query}”.</> : 'Arraste mídias para cá.'}</EmptyState>
              : <div className={listView ? 'cs-asset-list' : 'cs-asset-grid'} role="list" aria-label={isAudio ? 'Áudios do projeto' : 'Mídias do projeto'}>
                  {items.shown.map(m => listView ? <MediaRow key={m.name} m={m} folders={allFolders} /> : <MediaCard key={m.name} m={m} folders={allFolders} />)}
                </div>}
          {!isAudio && items.all.length > 0 && <VisualSearch query={query} />}
          {isAudio && <>
            <Button size="sm" icon="detach" disabled={!canDetach} onClick={() => detachAudio()} title={canDetach ? undefined : 'Selecione um clipe de vídeo na timeline'}>Separar áudio do vídeo selecionado</Button>
            <VoiceRecorder open={recorderOpen} onOpenChange={setRecorderOpen} />
          </>}
        </>}
      <FolderDialog ask={ask} folders={allFolders} onClose={() => setAsk(null)} onEmpty={n => { setPendingFolders(p => p.includes(n) ? p : [...p, n]); setFilter(`folder:${n}`); }}
        onRenamed={(from, to) => { setPendingFolders(p => p.map(x => (x === from ? to : x))); if (filter === `folder:${from}`) setFilter(`folder:${to}`); }} />
    </div>
  );
}
