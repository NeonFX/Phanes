// Barra superior do editor (React). As ações que abrem fluxos legados (histórico, pacote, exportação,
// atalhos) chegam como props a partir de main.js — contrato explícito, sem acessar DOM legado.
import { useEffect, useState } from 'react';
import { state, sync, subscribe, openDesktopSettings } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { Button, IconButton, StatusDot, Tooltip } from '../ds/components';
import { Icon } from '../ds/Icon';
import { ActivityCenter } from './ActivityCenter';
import { RecipesDialog } from './RecipesDialog';
import { Popover } from '../ds/overlays';
import { AdvancedToolsDialog } from './AdvancedCreation';
import { RecordButton } from './RecordButton';

export interface TopbarProps {
  onBack: () => void;
  onRename: (title: string) => Promise<void>;
  onShortcuts: () => void;
  onHistory: () => void;
  onPackage: () => void;
  onExport: () => void;
  onPublish?: () => void;
  onVerticalCuts?: () => void;
  onFormats?: () => void;
}

const SAVE_LABEL = { saved: 'Salvo', saving: 'Salvando…', error: 'Erro ao salvar' } as const;
const SAVE_TONE = { saved: 'ok', saving: 'accent', error: 'danger' } as const;
/** "Salvo às 14:32" hoje; "Salvo em 27/11" em outro dia. */
function savedLabel(iso: string | undefined) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return SAVE_LABEL.saved;
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? `Salvo às ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
    : `Salvo em ${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}`;
}
const SYNC_INFO = {
  live: { tone: 'ok', label: 'Ao vivo', tip: 'Conectado ao backend: alterações do agente MCP e de outras janelas aparecem na hora.' },
  connecting: { tone: 'neutral', label: 'Conectando…', tip: 'Abrindo o canal de eventos do projeto.' },
  degraded: { tone: 'warn', label: 'Reconectando', tip: 'Canal de eventos interrompido. O editor consulta o servidor a cada 2,5 s até reconectar e então confere a revisão.' },
  offline: { tone: 'neutral', label: 'Offline', tip: 'Sem projeto aberto.' }
} as const;

type Layout = { library: boolean; inspector: boolean };
declare global { interface Window { csLayout?: { toggle(which: 'library' | 'inspector', force?: boolean): void; state(): Layout } } }
function useLayout(): Layout {
  const [l, setL] = useState<Layout>(() => window.csLayout?.state() || { library: false, inspector: false });
  useEffect(() => { const on = (e: Event) => setL((e as CustomEvent<Layout>).detail); window.addEventListener('cs-layout', on); return () => window.removeEventListener('cs-layout', on); }, []);
  return l;
}
function useSyncStatus() {
  const [st, setSt] = useState(sync.status);
  useEffect(() => subscribe('sync-status', () => setSt(sync.status)), []);
  return st;
}

export function Topbar(props: TopbarProps) {
  const title = useEditorState(['project', 'timeline'], s => s.project?.title || '');
  const projectId = useEditorState(['project'], s => s.projectId);
  const save = useEditorState(['save'], s => s.saveState);
  const savedAt = useEditorState(['timeline', 'save'], s => s.timeline?.updatedAt);
  const fmt = useEditorState(['timeline'], s => s.timeline ? `${s.timeline.settings.aspectRatio} · ${s.timeline.settings.fps} fps` : '');
  // Shorts saem de um vídeo deitado com duração para isso; na sequência de cortes, o botão acrescenta mais cortes
  const canCut = useEditorState(['timeline'], s => Boolean(s.timeline && ((s.timeline.settings.width > s.timeline.settings.height && (s.timeline.duration || 0) >= 30) || (s.timeline.cuts?.length || 0) > 0)));
  const [draft, setDraft] = useState(title);
  const syncStatus = useSyncStatus();
  const layout = useLayout();
  // enquanto o projeto da rota carrega, o canal ainda não abriu: "Conectando…", não "Offline"
  const si = syncStatus === 'offline' && location.hash.startsWith('#/project/') ? SYNC_INFO.connecting : SYNC_INFO[syncStatus] || SYNC_INFO.offline;
  // "Ao vivo" é o normal: o canal só aparece quando pede atenção (conectando, reconectando)
  const showSync = syncStatus !== 'live';
  const [moreOpen, setMoreOpen] = useState(false);
  const [recipesOpen, setRecipesOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // o que se usa de vez em quando fica num menu com nome, não numa fila de ícones sem rótulo
  const more: Array<[string, string, () => void, string?]> = [
    ...(props.onPublish ? [['send', 'Publicar: textos e capítulos', props.onPublish] as [string, string, () => void]] : []),
    ...(props.onFormats ? [['layers', 'Outros formatos', props.onFormats] as [string, string, () => void]] : []),
    ['history', 'Histórico de versões', props.onHistory],
    ['package', 'Pacote portátil (.zip)', props.onPackage],
    ['checklist', 'Receitas', () => setRecipesOpen(true)],
    ['sparkles', 'Ferramentas avançadas', () => setAdvancedOpen(true)],
    ['keyboard', 'Atalhos de teclado', props.onShortcuts],
    ['settings', 'Configurações', () => openDesktopSettings('system')]
  ];
  useEffect(() => setDraft(title), [title, projectId]);

  const commitTitle = async (raw: string) => {
    const next = raw.trim() || 'Sem título';
    if (next === (state.project?.title || '')) { setDraft(next); return; }
    try { await props.onRename(next); setDraft(next); } catch { setDraft(state.project?.title || ''); }
  };

  return (
    <div className="topbar cs-topbar" role="toolbar" aria-label="Barra do projeto">
      <span className="cs-topbar__mark" title="Phanes, “o que traz à luz”"><Icon name="phanes" size={15} /></span>
      <nav className="cs-topbar__nav" aria-label="Navegação">
        <Button size="sm" variant="ghost" icon="back" onClick={props.onBack} title="Voltar para a lista de projetos">Projetos</Button>
      </nav>
      <span className="cs-topbar__divider" />
      <input className="cs-topbar__title" value={draft} spellCheck={false} aria-label="Nome do projeto" title="Renomear projeto"
        onChange={e => setDraft(e.target.value)} onBlur={e => commitTitle(e.currentTarget.value)}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setDraft(title); (e.target as HTMLInputElement).blur(); } }} />
      {fmt && <span className="cs-topbar__fmt">{fmt}</span>}
      <Tooltip content={save === 'error' ? 'A última alteração não foi salva; a timeline foi recarregada do servidor.' : 'Tudo se salva sozinho, e a cada 10 min de edição fica uma versão para voltar. Clique para ver o histórico.'}>
        <button type="button" className={`cs-topbar__save is-${save}`} aria-live="polite" onClick={props.onHistory}>
          <StatusDot tone={SAVE_TONE[save]} pulse={save === 'saving'} />{save === 'saved' ? savedLabel(savedAt) : SAVE_LABEL[save]}
        </button>
      </Tooltip>
      {showSync && <Tooltip content={si.tip}>
        <span className={`cs-topbar__sync is-${syncStatus}`} role="status" aria-live="polite" aria-label={`Sincronização: ${si.label}`}>
          <StatusDot tone={si.tone} pulse={syncStatus === 'degraded'} />{si.label}
        </span>
      </Tooltip>}
      <span className="cs-topbar__spacer" />
      <div className="cs-topbar__group" role="group" aria-label="Painéis">
        <IconButton icon="sidebar-left" label={layout.library ? 'Mostrar biblioteca' : 'Ocultar biblioteca'} active={!layout.library} onClick={() => window.csLayout?.toggle('library')} />
        <IconButton icon="sidebar-right" label={layout.inspector ? 'Mostrar inspetor' : 'Ocultar inspetor'} active={!layout.inspector} onClick={() => window.csLayout?.toggle('inspector')} />
      </div>
      <span className="cs-topbar__divider" />
      <RecordButton />
      <ActivityCenter />
      <Popover open={moreOpen} onOpenChange={setMoreOpen} width={230} trigger={<IconButton icon="more" label="Mais" tooltip="Publicar, outros formatos, histórico, pacote, receitas, ferramentas avançadas, atalhos e configurações" active={moreOpen} />}>
        <div className="cs-menu-list" role="menu">
          {more.map(([ic, label, fn, kbd]) => (
            <button key={label} type="button" role="menuitem" className="cs-menu__item" onClick={() => { setMoreOpen(false); fn(); }}>
              <span className="cs-menu__icon"><Icon name={ic} size={14} /></span><span>{label}</span>{kbd && <kbd className="cs-kbd">{kbd}</kbd>}
            </button>
          ))}
        </div>
      </Popover>
      {recipesOpen && <RecipesDialog open={recipesOpen} onOpenChange={setRecipesOpen} />}
      {advancedOpen && projectId && <AdvancedToolsDialog key={projectId} projectId={projectId} close={() => setAdvancedOpen(false)} />}
      {canCut && props.onVerticalCuts && <Button size="sm" icon="vertical" onClick={props.onVerticalCuts} title="Cortes 9:16 deste vídeo, um seguido do outro neste projeto, cada um exportado como arquivo">Shorts</Button>}
      <Button variant="primary" icon="export" onClick={props.onExport} title="Exportar vídeo (MP4)">Exportar</Button>
    </div>
  );
}
