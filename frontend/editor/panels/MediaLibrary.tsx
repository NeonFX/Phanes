// Biblioteca de mídia (abas Mídia e Áudio) em React.
// Lê `state.medias` (canônico no backend, carregado pelo store) e usa as mesmas operações do legado:
// addMedia (operações de timeline com revisão), /media/delete, relink e revelar no Explorador.
import { useMemo, useState, type DragEvent } from 'react';
import {
  state, api, toast, thumbUrl, fmtDur, refreshMedias, reloadTimeline, desktopOpenPath, desktopPickPath,
  selectedClips, clipKind, type MediaItem, type ApiError
} from 'legacy:store';
import { addMedia, detachAudio, placeMedia, holdMedia } from 'legacy:actions';
import { setDragItem } from 'legacy:timeline';
import { useEditorState } from '../bridge/store';
import { Badge, Button, EmptyState, IconButton, Input, ProgressBar, SegmentedTabs, Thumbnail, Tooltip } from '../ds/components';
import { ContextMenu, confirmDialog, type MenuItem } from '../ds/overlays';
import { Icon } from '../ds/Icon';
import { VoiceRecorder } from './VoiceRecorder';
import { SoundCard } from './SoundCard';

export interface MediaLibraryProps {
  variant: 'visual' | 'audio';
  importMessage: string | null;
  onImport: (accept: string) => void;
  onRelinkAll: () => void;
}

type Sort = 'recent' | 'name' | 'duration';
const isMissing = (m: MediaItem) => Boolean(m.missingMedia || m.missing || m.status === 'missing');
const DERIVED = /^(matte|bgplate|evidence)_/i;
const label = (m: MediaItem) => m.displayName || m.name;
const pref = <T,>(key: string, fallback: T): T => { try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const setPref = (key: string, v: unknown) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* opcional */ } };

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

function menuFor(m: MediaItem): MenuItem[] {
  const missing = isMissing(m);
  return [
    { label: 'Adicionar no playhead', icon: 'plus', disabled: missing, onSelect: () => addMedia(m) },
    { label: 'Inserir no playhead', icon: 'insert', kbd: ',', disabled: missing, onSelect: () => placeMedia(m, 'insert') },
    { label: 'Sobrescrever no playhead', icon: 'overwrite', kbd: '.', disabled: missing, onSelect: () => placeMedia(m, 'overwrite') },
    { label: 'Revelar no Explorador', icon: 'folder', disabled: missing && !m.resolvedPath && !m.path, onSelect: () => revealMedia(m) },
    ...(missing ? [{ label: 'Relinkar mídia…', icon: 'link', onSelect: () => relinkMedia(m) }] : []),
    { label: 'Remover do projeto', icon: 'trash', danger: true, onSelect: () => removeMedia(m) }
  ];
}

function dragProps(m: MediaItem) {
  if (isMissing(m)) return {};
  return {
    draggable: true,
    onDragStart: (ev: DragEvent) => { setDragItem({ kind: 'media', media: m }); ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', 'media'); },
    onDragEnd: () => setDragItem(null)
  };
}

function MediaBadges({ m }: { m: MediaItem }) {
  if (isMissing(m)) return <Badge tone="danger">Ausente</Badge>;
  return <>
    {m.proxy?.status === 'running' && <Badge tone="accent" title="Gerando proxy de edição">proxy {Math.round(m.proxy.progress || 0)}%</Badge>}
    {m.contentChangedAt && <Badge tone="warn" title={`Arquivo substituído (${m.contentChangedAt.slice(0, 16).replace('T', ' ')}): miniaturas, proxy e forma de onda refeitos; análise e transcrição marcadas para nova análise.`}>conteúdo novo</Badge>}
    {m.duplicateOf && <Badge title={`Mesmo conteúdo de ${m.duplicateOf}`}>duplicada</Badge>}
  </>;
}

function MediaCard({ m }: { m: MediaItem }) {
  const missing = isMissing(m);
  const primary = () => (missing ? relinkMedia(m) : addMedia(m));
  return (
    <ContextMenu items={menuFor(m)}>
      <div className={`cs-asset${missing ? ' is-missing' : ''}`} role="listitem" tabIndex={0} {...dragProps(m)}
        aria-label={`${label(m)}${missing ? ', arquivo ausente' : `, ${m.kind === 'image' ? 'imagem' : fmtDur(m.duration)}`}`}
        title={missing ? `${label(m)}\nArquivo ausente — use Relinkar` : `${label(m)}\nClique duplo ou Enter adiciona · , insere e . sobrescreve no playhead · arraste para a timeline`}
        onDoubleClick={primary} onFocus={() => { if (!missing) holdMedia(m); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); primary(); } }}>
        <Thumbnail src={missing ? null : thumbUrl(m.name)} alt="" fallbackIcon={missing ? 'warn' : m.kind === 'image' ? 'image' : 'film'}>
          <span className="cs-asset__corner">{m.kind === 'image' ? 'IMG' : missing ? '' : fmtDur(m.duration)}</span>
          {m.proxy?.status === 'running' && <span className="cs-asset__progress"><ProgressBar value={m.proxy.progress} label="Proxy" /></span>}
        </Thumbnail>
        <div className="cs-asset__meta">
          <span className="cs-asset__name">{label(m)}</span>
          <span className="cs-asset__badges"><MediaBadges m={m} /></span>
        </div>
        <div className="cs-asset__actions" onDoubleClick={e => e.stopPropagation()}>
          {missing
            ? <Button size="sm" variant="danger" icon="link" onClick={() => relinkMedia(m)}>Relinkar</Button>
            : <>
              <IconButton size="sm" icon="folder" label="Revelar no Explorador" onClick={() => revealMedia(m)} />
              <IconButton size="sm" icon="trash" label="Remover do projeto" onClick={() => removeMedia(m)} />
              <IconButton size="sm" icon="plus" label="Adicionar no playhead" className="is-primary" onClick={() => addMedia(m)} />
            </>}
        </div>
      </div>
    </ContextMenu>
  );
}

function MediaRow({ m }: { m: MediaItem }) {
  const missing = isMissing(m);
  const primary = () => (missing ? relinkMedia(m) : addMedia(m));
  return (
    <ContextMenu items={menuFor(m)}>
      <div className={`cs-asset-row${missing ? ' is-missing' : ''}`} role="listitem" tabIndex={0} {...dragProps(m)}
        title={missing ? 'Arquivo ausente — clique em Relinkar' : 'Arraste para uma faixa · clique duplo ou Enter adiciona · , insere e . sobrescreve no playhead'}
        onDoubleClick={primary} onFocus={() => { if (!missing) holdMedia(m); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); primary(); } }}>
        {m.kind === 'audio'
          ? <span className="cs-asset-row__icon"><Icon name="audio" size={15} /></span>
          : <span className="cs-asset-row__thumb"><Thumbnail src={missing ? null : thumbUrl(m.name)} alt="" fallbackIcon={m.kind === 'image' ? 'image' : 'film'} /></span>}
        <span className="cs-asset-row__name"><span className="cs-asset-row__text">{label(m)}</span><span className="cs-asset__badges"><MediaBadges m={m} /></span></span>
        <span className="cs-asset-row__dur">{missing ? '' : m.kind === 'image' ? 'IMG' : fmtDur(m.duration)}</span>
        <span className="cs-asset-row__actions">
          {missing
            ? <Button size="sm" variant="danger" onClick={() => relinkMedia(m)}>Relinkar</Button>
            : <>
              <IconButton size="sm" icon="plus" label="Adicionar no playhead" onClick={() => addMedia(m)} />
              <IconButton size="sm" icon="folder" label="Revelar no Explorador" onClick={() => revealMedia(m)} />
            </>}
          <IconButton size="sm" icon="trash" label="Remover do projeto" onClick={() => removeMedia(m)} />
        </span>
      </div>
    </ContextMenu>
  );
}

export function MediaLibrary({ variant, importMessage, onImport, onRelinkAll }: MediaLibraryProps) {
  const medias = useEditorState(['medias', 'project'], s => s.medias);
  const canDetach = useEditorState(['selection', 'timeline'], () => selectedClips().some(c => clipKind(c) === 'video'));
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>(() => pref(`cs-lib-sort-${variant}`, 'recent'));
  const [view, setView] = useState<'grid' | 'list'>(() => pref('cs-lib-view', 'grid'));
  const [recorderOpen, setRecorderOpen] = useState(false);
  const isAudio = variant === 'audio';

  const items = useMemo(() => {
    const base = medias.filter(m => (isAudio ? m.kind === 'audio' : m.kind !== 'audio' && !DERIVED.test(m.name)));
    const q = query.trim().toLowerCase();
    const filtered = q ? base.filter(m => label(m).toLowerCase().includes(q)) : base;
    const sorted = [...filtered];
    if (sort === 'name') sorted.sort((a, b) => label(a).localeCompare(label(b), 'pt-BR', { numeric: true }));
    else if (sort === 'duration') sorted.sort((a, b) => (b.duration || 0) - (a.duration || 0));
    return { all: base, shown: sorted };
  }, [medias, isAudio, query, sort]);

  const missingAll = medias.filter(isMissing).length;
  const missingHere = items.all.filter(isMissing).length;
  const accept = isAudio ? 'audio/*' : 'video/*,image/*,audio/*';
  const listView = isAudio || view === 'list';

  return (
    <div className="cs-library" data-variant={variant}>
      <header className="cs-panel-head">
        <h2 title={isAudio ? 'Áudio' : 'Mídia do projeto'}><span className="cs-panel-head__title">{isAudio ? 'Áudio' : 'Mídia do projeto'}</span><span className="cs-panel-head__count">{items.all.length}</span></h2>
        {isAudio && <Button size="sm" variant="subtle" icon="mic" aria-label="Gravar voz" title="Gravar voz pelo microfone" onClick={() => setRecorderOpen(true)}>Gravar voz</Button>}
        <Button size="sm" variant="primary" icon="upload" aria-label="Importar" title="Importar" onClick={() => onImport(accept)} loading={Boolean(importMessage)}>Importar</Button>
      </header>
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
          {!isAudio && <SegmentedTabs label="Visualização" value={view} onChange={v => { setView(v); setPref('cs-lib-view', v); }}
            items={[{ value: 'grid', icon: 'grid', title: 'Grade' }, { value: 'list', icon: 'list', title: 'Lista' }]} />}
        </div>
      )}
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
            action={<Button size="sm" icon="upload" onClick={() => onImport(accept)}>Importar arquivos</Button>}>
            {isAudio ? 'Solte aqui trilhas, narrações e efeitos.' : 'Importe ou solte vídeos e imagens aqui. Arraste da biblioteca para a timeline.'}
          </EmptyState>
        : items.shown.length === 0
          ? <EmptyState icon="search" title="Nada encontrado">Nenhum item corresponde a “{query}”.</EmptyState>
          : <div className={listView ? 'cs-asset-list' : 'cs-asset-grid'} role="list" aria-label={isAudio ? 'Áudios do projeto' : 'Mídias do projeto'}>
              {items.shown.map(m => listView ? <MediaRow key={m.name} m={m} /> : <MediaCard key={m.name} m={m} />)}
            </div>}
      {isAudio && <>
        <Button size="sm" icon="detach" disabled={!canDetach} onClick={() => detachAudio()} title={canDetach ? undefined : 'Selecione um clipe de vídeo na timeline'}>Separar áudio do vídeo selecionado</Button>
        <VoiceRecorder open={recorderOpen} onOpenChange={setRecorderOpen} />
      </>}
    </div>
  );
}
