// Do agente (no Revisar): o que o agente conectado pelo MCP fez, por sessão, com "Desfazer" a sessão
// inteira (restauração canônica; Ctrl+Z volta).
// Não aparece quando não há nada: sem agente, o painel continua sendo só o check-up.
import { useCallback, useEffect, useRef, useState } from 'react';
import { state, api, toast, reloadTimeline, fmtTime, flushDebounced, whenIdle } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { AsyncButton, Badge, Button, IconButton } from '../ds/components';
import { confirmDialog } from '../ds/overlays';
import { Icon } from '../ds/Icon';

interface AgentSession {
  id: string; name: string; startedAt: string; endedAt: string; changes: number; summaries: string[];
  before: { revision: string; duration: number; clips: number } | null; after: { duration: number; clips: number };
  later: { user: number; agent: number }; latest: boolean; undoable: boolean; undone: { at: string } | null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
function ago(iso: string) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'agora';
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  return new Date(iso).toLocaleDateString();
}
function SessionCard({ s, onUndone }: { s: AgentSession; onUndone: () => void }) {
  const [open, setOpen] = useState(false);
  const dur = s.before && Math.abs(s.before.duration - s.after.duration) >= 0.5 ? `${fmtTime(s.before.duration)} → ${fmtTime(s.after.duration)}` : '';
  const undo = async () => {
    const extra = [s.later.user && `${plural(s.later.user, 'edição sua feita depois também volta', 'edições suas feitas depois também voltam')}.`, s.later.agent && `${plural(s.later.agent, 'mudança posterior do agente também volta', 'mudanças posteriores do agente também voltam')}.`].filter(Boolean).join(' ');
    const ok = await confirmDialog({ title: `Desfazer o que ${s.name} fez?`, message: `A timeline volta a como estava antes dessa sessão. ${extra} Ctrl+Z traz de volta.`.replace(/\s+/g, ' ').trim(), confirmLabel: 'Desfazer', tone: s.later.user ? 'danger' : 'primary' });
    if (!ok) return;
    try {
      flushDebounced(); await whenIdle();
      await api(`/projects/${encodeURIComponent(state.projectId!)}/agent-sessions/undo`, { json: { sessionId: s.id, expectedRevision: state.timeline?.revision } });
      await reloadTimeline(true);
      toast(`Desfeito o que ${s.name} fez · Ctrl+Z traz de volta`);
      onUndone();
    } catch (e) { toast((e as Error).message, true); }
  };
  return (
    <div className={`cs-agent__session${s.undone ? ' is-undone' : ''}`}>
      <div className="cs-agent__shead">
        <Icon name="sparkle" size={14} />
        <span className="cs-agent__sname"><b>{s.name}</b><span>{ago(s.endedAt)} · {plural(s.changes, 'mudança', 'mudanças')}{dur ? ` · ${dur}` : ''}</span></span>
        {s.undone ? <Badge>desfeita</Badge> : s.undoable ? <AsyncButton size="sm" variant="subtle" onRun={undo}>Desfazer</AsyncButton> : null}
        <IconButton icon="chevron" size="sm" label={open ? 'Esconder mudanças' : 'Ver mudanças'} aria-expanded={open} className={open ? 'is-open' : ''} onClick={() => setOpen(v => !v)} />
      </div>
      {open && <ul className="cs-agent__list">{s.summaries.map((t, i) => <li key={i}>{t}</li>)}</ul>}
    </div>
  );
}

export function AgentReview() {
  const view = useEditorState(['timeline', 'project', 'library-tab'], () => ({ pid: state.projectId, rev: state.timeline?.revision || '', open: state.libraryTab === 'review' }));
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  // as 3 últimas sessões bastam no check-up; "Mostrar mais" traz o histórico (é o único lugar dele no projeto)
  const [limit, setLimit] = useState(3);
  const seq = useRef(0);
  const load = useCallback(async () => {
    if (!state.projectId) return;
    const n = ++seq.current;
    try {
      const r = await api<{ sessions: AgentSession[] }>(`/projects/${encodeURIComponent(state.projectId)}/agent-sessions?limit=${limit}`);
      if (n === seq.current) setSessions(r.sessions || []);
    } catch { if (n === seq.current) setSessions([]); }
  }, [limit]);
  useEffect(() => { setSessions([]); setLimit(3); }, [view.pid]);
  useEffect(() => { if (!view.open) return; const t = setTimeout(() => void load(), limit > 3 ? 0 : 400); return () => clearTimeout(t); }, [view.open, view.pid, view.rev, load, limit]);

  if (!sessions.length) return null;
  return (
    <section className="cs-review__group cs-agent">
      <h4>Do agente</h4>
      {sessions.map(s => <SessionCard key={s.id} s={s} onUndone={() => void load()} />)}
      {limit === 3 && sessions.length >= 3 ? <Button size="sm" variant="ghost" className="cs-agent__more" onClick={() => setLimit(20)}>Mostrar mais</Button> : null}
    </section>
  );
}
