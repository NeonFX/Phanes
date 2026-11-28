// Central de tarefas: um único lugar para ver renderizações, composições, legendas, análise, narração IA,
// proxies e downloads em andamento, com etapa, progresso real, tempo decorrido, ETA medida e cancelamento
// (só quando o serviço dono suporta). Lê `/api/desktop/active-jobs` (mesmos serviços do MCP).
// Atualização: o canal de eventos (SSE `jobs`) avisa quando a lista muda; com tarefas ativas, consulta a cada
// 1,5 s para o progresso; ocioso e com o canal saudável, nenhuma consulta. Sem canal: 8 s (fallback).
import { useEffect, useRef, useState } from 'react';
import { api, toast, sync } from 'legacy:store';
import { useResource } from '../bridge/resource';
import { AsyncButton, EmptyState, IconButton, ProgressBar, StatusDot } from '../ds/components';
import { Popover } from '../ds/overlays';

interface ActiveJob {
  id: string; projectId: string | null; kind: string; status: string; progress: number | null; step: string;
  title?: string | null; cancellable?: boolean; startedAt?: string | null; etaMs?: number | null;
}
interface ActiveJobsResponse { jobs: ActiveJob[]; activeCount: number }
interface FinishedJob extends ActiveJob { finishedAt: number; outcome: 'completed' | 'failed' | 'cancelled' | 'unknown'; durationMs: number | null }

const KIND_LABEL: Record<string, string> = {
  render: 'Renderização', export: 'Exportação', captions: 'Legendas automáticas', analysis: 'Análise de mídia',
  'whisper-download': 'Download do Whisper', tts: 'Narração IA', 'tts-install': 'Instalação de voz IA', proxy: 'Proxy de edição',
  composition: 'Render de composição'
};
const RENDER_KINDS = new Set(['render', 'export']);
const LONG_MS = 10000; // tarefas longas ganham aviso de conclusão; rápidas ficam discretas

const fmt = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** ETA pela taxa observada de progresso (amostras reais), nunca por fórmula fixa. */
function useEta() {
  const samples = useRef(new Map<string, { t0: number; p0: number; t: number; p: number }>());
  return (j: ActiveJob): number | null => {
    if (j.etaMs != null) return j.etaMs;
    const p = j.progress;
    if (p == null || p <= 0 || p >= 100) return null;
    const now = Date.now();
    const s = samples.current.get(j.id);
    if (!s || p < s.p) { samples.current.set(j.id, { t0: now, p0: p, t: now, p }); return null; }
    if (p !== s.p) { s.t = now; s.p = p; }
    const dp = s.p - s.p0, dt = s.t - s.t0;
    if (dp < 2 || dt < 4000) return null;
    return Math.round(((100 - s.p) / dp) * dt);
  };
}

export function ActivityCenter() {
  const { data, error, refresh } = useResource<ActiveJobsResponse>('active-jobs', '/desktop/active-jobs', {
    invalidateOn: ['jobs-changed', 'creative-jobs'],
    pollMs: (d: ActiveJobsResponse | undefined) => (d?.activeCount ? 1500 : sync.status === 'live' ? 0 : 8000)
  });
  const jobs = data?.jobs || [];
  const [finished, setFinished] = useState<FinishedJob[]>([]);
  const prev = useRef<Map<string, ActiveJob>>(new Map());
  const firstSeen = useRef(new Map<string, number>());
  const eta = useEta();
  const [, tick] = useState(0);
  // relógio do tempo decorrido só enquanto houver tarefas (1 s; sem custo ocioso)
  useEffect(() => { if (!jobs.length) return; const t = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(t); }, [jobs.length]);

  // Detecta tarefas que saíram da lista ativa e resolve o desfecho real quando o serviço o expõe.
  useEffect(() => {
    if (!data) return;
    for (const j of jobs) if (!firstSeen.current.has(j.id)) firstSeen.current.set(j.id, j.startedAt ? Date.parse(j.startedAt) : Date.now());
    const now = new Map(jobs.map(j => [j.id, j]));
    const gone = [...prev.current.values()].filter(j => !now.has(j.id));
    prev.current = now;
    if (!gone.length) return;
    (async () => {
      const resolved: FinishedJob[] = [];
      for (const j of gone) {
        let outcome: FinishedJob['outcome'] = 'unknown';
        if (RENDER_KINDS.has(j.kind)) {
          try { const r = await api<{ job: { status: string } }>(`/jobs/${encodeURIComponent(j.id)}`); outcome = (['completed', 'failed', 'cancelled'].includes(r.job.status) ? r.job.status : 'unknown') as FinishedJob['outcome']; } catch { /* job expirado */ }
        }
        const started = firstSeen.current.get(j.id);
        firstSeen.current.delete(j.id);
        const durationMs = started ? Date.now() - started : null;
        resolved.push({ ...j, finishedAt: Date.now(), outcome, durationMs });
        const name = j.title || KIND_LABEL[j.kind] || 'Tarefa';
        if (outcome === 'failed') toast(`${name} falhou. Veja os detalhes no painel correspondente.`, true);
        else if (outcome === 'completed' && (RENDER_KINDS.has(j.kind) || (durationMs && durationMs > LONG_MS))) toast(durationMs ? `${name} concluída em ${fmt(durationMs)}` : `${name} concluída`);
      }
      setFinished(f => [...resolved, ...f].slice(0, 6));
    })();
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const cancel = async (j: ActiveJob) => {
    try { await api(`/desktop/active-jobs/${encodeURIComponent(j.id)}/cancel`, { method: 'POST' }); toast(`Cancelando: ${j.title || KIND_LABEL[j.kind] || j.kind}`); }
    catch (err) { toast((err as Error).message, true); }
    await refresh();
  };

  const count = jobs.length;
  const known = jobs.filter(j => j.progress != null);
  const avg = known.length ? known.reduce((a, j) => a + (j.progress || 0), 0) / known.length : 0;
  return (
    <Popover width={380} trigger={
      <IconButton icon="activity" label={count ? `${count} tarefa(s) em andamento` : 'Tarefas em segundo plano'}
        className={count ? 'cs-activity-trigger is-busy' : 'cs-activity-trigger'} style={count ? { ['--cs-ring' as string]: `${avg}%` } : undefined}
        badge={count ? count : undefined} />
    }>
      <div className="cs-activity">
        <header className="cs-activity__head">
          <b>Tarefas</b>
          <span className="cs-activity__meta">{error ? 'Servidor indisponível' : count ? `${count} em andamento` : 'Nenhuma em andamento'}</span>
          <IconButton icon="refresh" label="Atualizar" size="sm" onClick={() => refresh()} />
        </header>
        {!count && !finished.length && <EmptyState icon="activity" title="Tudo em dia">Renderizações, composições, legendas, análises, narrações IA, proxies e downloads aparecem aqui enquanto rodam.</EmptyState>}
        {jobs.map(j => {
          const started = firstSeen.current.get(j.id);
          const remaining = eta(j);
          const hasPct = j.progress != null && j.progress > 0;
          return (
            <div key={j.id} className="cs-job" aria-busy="true">
              <div className="cs-job__row">
                <StatusDot tone="accent" pulse />
                <b>{j.title || KIND_LABEL[j.kind] || j.kind}</b>
                <span className="cs-job__pct">{hasPct ? `${Math.round(j.progress!)}%` : ''}</span>
                {j.cancellable && <AsyncButton size="sm" variant="ghost" onRun={() => cancel(j)}>Cancelar</AsyncButton>}
              </div>
              <ProgressBar value={j.progress ?? 0} indeterminate={!hasPct} label={KIND_LABEL[j.kind] || j.kind} />
              <span className="cs-job__step">
                {j.step || (j.status === 'queued' ? 'Na fila' : 'Processando')}
                {started ? ` · ${fmt(Date.now() - started)}` : ''}
                {remaining != null ? ` · restante ~${fmt(remaining)}` : ''}
              </span>
            </div>
          );
        })}
        {finished.length > 0 && <div className="cs-activity__sub">Recentes</div>}
        {finished.map(j => (
          <div key={`${j.id}-${j.finishedAt}`} className="cs-job is-done">
            <div className="cs-job__row">
              <StatusDot tone={j.outcome === 'failed' ? 'danger' : j.outcome === 'cancelled' ? 'warn' : 'ok'} />
              <b>{j.title || KIND_LABEL[j.kind] || j.kind}</b>
              <span className="cs-job__step">{{ completed: 'Concluída', failed: 'Falhou', cancelled: 'Cancelada', unknown: 'Encerrada' }[j.outcome]}{j.durationMs ? ` em ${fmt(j.durationMs)}` : ''} · {new Date(j.finishedAt).toLocaleTimeString()}</span>
            </div>
          </div>
        ))}
      </div>
    </Popover>
  );
}
