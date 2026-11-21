// Barra superior do editor (React). As ações que abrem fluxos legados (histórico, pacote, exportação,
// atalhos) chegam como props a partir de main.js — contrato explícito, sem acessar DOM legado.
import { useEffect, useState } from 'react';
import { state, sync, subscribe, undo, redo, canUndo, canRedo, openDesktopSettings } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { Button, IconButton, StatusDot, Tooltip } from '../ds/components';
import { Icon } from '../ds/Icon';
import { ActivityCenter } from './ActivityCenter';
import { RecipesButton } from './RecipesDialog';
import { AdvancedCreationButton } from './AdvancedCreation';

export interface TopbarProps {
  onBack: () => void;
  onRename: (title: string) => Promise<void>;
  onShortcuts: () => void;
  onHistory: () => void;
  onPackage: () => void;
  onExport: () => void;
  onVerticalCuts?: () => void;
}

const SAVE_LABEL = { saved: 'Salvo', saving: 'Salvando…', error: 'Erro ao salvar' } as const;
const SAVE_TONE = { saved: 'ok', saving: 'accent', error: 'danger' } as const;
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
  const hist = useEditorState(['timeline'], () => ({ undo: canUndo(), redo: canRedo() }));
  const fmt = useEditorState(['timeline'], s => s.timeline ? `${s.timeline.settings.aspectRatio} · ${s.timeline.settings.fps} fps` : '');
  // cortes verticais saem de um vídeo deitado com duração para isso
  const canCut = useEditorState(['timeline'], s => Boolean(s.timeline && s.timeline.settings.width > s.timeline.settings.height && (s.timeline.duration || 0) >= 30));
  const [draft, setDraft] = useState(title);
  const syncStatus = useSyncStatus();
  const layout = useLayout();
  const si = SYNC_INFO[syncStatus] || SYNC_INFO.offline;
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
      <Tooltip content={save === 'error' ? 'A última alteração não foi salva; a timeline foi recarregada do servidor.' : 'Toda edição é salva automaticamente como operação versionada.'}>
        <span className={`cs-topbar__save is-${save}`} role="status" aria-live="polite">
          <StatusDot tone={SAVE_TONE[save]} pulse={save === 'saving'} />{SAVE_LABEL[save]}
        </span>
      </Tooltip>
      <Tooltip content={si.tip}>
        <span className={`cs-topbar__sync is-${syncStatus}`} role="status" aria-live="polite" aria-label={`Sincronização: ${si.label}`}>
          <StatusDot tone={si.tone} pulse={syncStatus === 'degraded'} />{si.label}
        </span>
      </Tooltip>
      <span className="cs-topbar__spacer" />
      <div className="cs-topbar__group" role="group" aria-label="Painéis">
        <IconButton icon="sidebar-left" label={layout.library ? 'Mostrar biblioteca' : 'Ocultar biblioteca'} active={!layout.library} onClick={() => window.csLayout?.toggle('library')} />
        <IconButton icon="sidebar-right" label={layout.inspector ? 'Mostrar inspetor' : 'Ocultar inspetor'} active={!layout.inspector} onClick={() => window.csLayout?.toggle('inspector')} />
      </div>
      <span className="cs-topbar__divider" />
      <div className="cs-topbar__group" role="group" aria-label="Histórico">
        <IconButton icon="undo" label="Desfazer" tooltip="Desfazer (Ctrl+Z)" disabled={!hist.undo} onClick={() => undo()} />
        <IconButton icon="redo" label="Refazer" tooltip="Refazer (Ctrl+Shift+Z)" disabled={!hist.redo} onClick={() => redo()} />
      </div>
      <span className="cs-topbar__divider" />
      <ActivityCenter />
      <RecipesButton />
      <AdvancedCreationButton />
      <IconButton icon="keyboard" label="Atalhos de teclado" onClick={props.onShortcuts} />
      <IconButton icon="settings" label="Configurações do Sistema, Whisper e MCP" onClick={() => openDesktopSettings('system')} />
      <Button size="sm" icon="history" onClick={props.onHistory} title="Histórico de revisões e snapshots do projeto">Histórico</Button>
      <Button size="sm" icon="package" onClick={props.onPackage} title="Exportar pacote portátil (.zip)">Pacote</Button>
      {canCut && props.onVerticalCuts && <Button size="sm" icon="vertical" onClick={props.onVerticalCuts} title="Cortes verticais 9:16 a partir deste vídeo">Cortes</Button>}
      <Button variant="primary" icon="export" onClick={props.onExport} title="Exportar vídeo (MP4)">Exportar</Button>
    </div>
  );
}
