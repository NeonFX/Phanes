import { useEffect, useState } from 'react';
import { api, apiUrl, toast } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { Button, Input, Select } from '../ds/components';

type Candidate = {
  id: string; title: string; start: number; end: number; duration: number; hook: string; payoff?: string;
  text?: string; reasons: string[]; review: string[]; contextBefore?: string; contextAfter?: string;
  projectId?: string; status?: string; error?: string; exportError?: string;
  decision?: 'reject';
  export?: { id: string; status: string; progress: number; step: string; outputName?: string; verified: boolean };
};
type Plan = { id: string; revision: string; mediaName?: string; candidates: Candidate[] };
type PlanRow = { id: string; createdAt: string; mediaName?: string; count: number };
type Segment = { start: number; end: number; title?: string; reason: string };
const clock = (value: number) => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;

export function MultiShorts({ projectId, close }: { projectId: string; close: () => void }) {
  const [plan, setPlan] = useState<Plan>();
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [mediaName, setMedia] = useState('');
  const [direction, setDirection] = useState('');
  const [min, setMin] = useState(18);
  const [max, setMax] = useState(58);
  const [resolution, setResolution] = useState('1080p');
  const [fps, setFps] = useState(30);
  const [names, setNames] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<{ id: string; url: string }>();
  const [analysisJob, setAnalysisJob] = useState<{ id: string; step: string; status: string }>();
  const [manual, setManual] = useState<Segment[]>([]);
  const [busy, setBusy] = useState(false);
  const [captions, setCaptions] = useState(false);
  const [audioNormalize, setAudioNormalize] = useState(true);
  const [captionReason, setCaptionReason] = useState('');
  const [error, setError] = useState('');
  const media = useEditorState(['medias'], s => s.medias.filter(m => m.kind === 'video'));
  const revision = useEditorState(['timeline'], s => s.timeline?.revision);
  const call = <T,>(args: Record<string, unknown>) => api<T>('/finishing', { json: { projectId, tool: 'vertical_cuts', ...args } });

  useEffect(() => {
    void api<{ plans: PlanRow[] }>('/finishing', { json: { projectId, tool: 'vertical_cuts', action: 'shorts-list' } })
      .then(result => setPlans(result.plans), e => setError(e.message));
  }, [projectId]);
  const activePlanId = plan?.candidates.some(c => ['queued', 'running'].includes(c.export?.status || '')) ? plan.id : undefined;
  useEffect(() => {
    if (!activePlanId) return;
    let live = true;
    const refresh = () => void api<Plan>('/finishing', { json: { projectId, tool: 'vertical_cuts', action: 'shorts-list', planId: activePlanId } })
      .then(r => { if (live) setPlan(r); }, () => {});
    const timer = window.setInterval(refresh, 1100);
    return () => { live = false; clearInterval(timer); };
  }, [activePlanId, projectId]);
  const analyzing = analysisJob && ['queued', 'running'].includes(analysisJob.status) ? analysisJob.id : undefined;
  useEffect(() => {
    if (!analyzing) return;
    let live = true;
    const timer = window.setInterval(() => {
      void api<{ job?: typeof analysisJob; activeJob?: typeof analysisJob }>(`/projects/${projectId}/intelligence`)
        .then(result => {
          const job = result.job || result.activeJob;
          if (!live) return;
          if (job?.id === analyzing) setAnalysisJob(job);
        }, () => {});
    }, 1500);
    return () => { live = false; clearInterval(timer); };
  }, [analyzing, projectId, analysisJob?.status]);

  function setCurrent(current: Plan) {
    setPlan(current); setSelected([]); setPreview(undefined); setNames({});
  }
  const act = async (run: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await run(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  async function analyze(useMedia: boolean) {
    if (useMedia) {
      const r = await call<{ analysis: { job: typeof analysisJob } }>({ action: 'shorts-analyze', mediaName: mediaName || undefined, analyzeMedia: true });
      setAnalysisJob(r.analysis.job);
      return;
    }
    setCurrent(await call<Plan>({ action: 'shorts-analyze', mediaName: mediaName || undefined, direction, minSeconds: min, maxSeconds: max }));
  }
  function editSegment(index: number, patch: Partial<Segment>) {
    setManual(list => list.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  function show(candidate: Candidate) {
    if (!plan) return;
    const t = (candidate.start + candidate.end) / 2;
    const url = plan.mediaName ? apiUrl(`/projects/${projectId}/intelligence/frame?media=${encodeURIComponent(plan.mediaName)}&t=${t}&w=580`)
      : apiUrl(`/vertical-cuts/poster?project=${encodeURIComponent(projectId)}&t=${t}`);
    setPreview({ url, id: candidate.id });
  }
  async function derive(delegate = false) {
    if (!plan) return;
    setPlan(await call<Plan>({ action: 'shorts-create', planId: plan.id, expectedRevision: plan.revision,
      candidateIds: delegate ? undefined : selected, delegate, captions, captionReason, audioNormalize }));
  }
  async function batch(action: 'shorts-export' | 'shorts-cancel', ids: string[]) {
    if (!plan) return;
    setPlan(await call<Plan>({ action, planId: plan.id, candidateIds: ids, resolution, fps, names }));
  }
  async function decide(candidate: Candidate) {
    if (!plan) return;
    setPlan(await call<Plan>({ action: 'shorts-decide', planId: plan.id, expectedRevision: plan.revision,
      candidateIds: [candidate.id], decision: candidate.decision === 'reject' ? 'restore' : 'reject' }));
    setSelected(rows => rows.filter(id => id !== candidate.id));
  }
  return <div className="cs-advanced">
    <div className="cs-advanced__fields">
      <label>Fonte<Select value={mediaName} disabled={busy} onChange={e => setMedia(e.target.value)} options={[
        { value: '', label: 'Timeline atual' }, ...media.map(m => ({ value: m.name, label: m.displayName || m.name }))
      ]} /></label>
      <label>Planos anteriores<Select value={plan?.id || ''} disabled={busy} onChange={e => {
        const id = e.target.value;
        if (id) void act(async () => setCurrent(await call<Plan>({ action: 'shorts-list', planId: id })));
      }} options={[{ value: '', label: 'Selecionar plano' }, ...plans.map(p => ({ value: p.id, label: `${new Date(p.createdAt).toLocaleString('pt-BR')} · ${p.count} trechos` })),
        ...(plan && !plans.some(p => p.id === plan.id) ? [{ value: plan.id, label: 'Plano atual' }] : [])]} /></label>
    </div>
    <div className="cs-advanced__fields">
      <label>Direção editorial<Input value={direction} disabled={busy} maxLength={600} onChange={e => setDirection(e.target.value)} /></label>
      <label>Mínimo (s)<Input type="number" min={8} value={min} disabled={busy} onChange={e => setMin(Number(e.target.value))} /></label>
      <label>Máximo (s)<Input type="number" max={180} value={max} disabled={busy} onChange={e => setMax(Number(e.target.value))} /></label>
    </div>
    <div className="cs-advanced__actions">
      <Button disabled={busy} variant="primary" onClick={() => void act(() => analyze(false))}>Identificar candidatos</Button>
      <Button disabled={busy || Boolean(analyzing)} onClick={() => void act(() => analyze(true))}>Analisar e transcrever fonte</Button>
      {analysisJob && <small>{analysisJob.step}</small>}
    </div>
    <details><summary>Propor trechos manualmente</summary>
      {manual.map((seg, i) => <div className="cs-advanced__fields" key={i}>
        <label>Início (s)<Input type="number" step=".1" value={seg.start} onChange={e => editSegment(i, { start: Number(e.target.value) })} /></label>
        <label>Fim (s)<Input type="number" step=".1" value={seg.end} onChange={e => editSegment(i, { end: Number(e.target.value) })} /></label>
        <label>Justificativa<Input value={seg.reason} onChange={e => editSegment(i, { reason: e.target.value })} /></label>
        <Button size="sm" onClick={() => setManual(list => list.filter((_, j) => i !== j))}>Remover trecho</Button>
      </div>)}
      <div className="cs-advanced__actions">
        <Button size="sm" disabled={busy || manual.length >= 10} onClick={() => setManual(list => [...list, { start: 0, end: 20, reason: '' }])}>Adicionar trecho</Button>
        <Button size="sm" disabled={busy || !manual.length} onClick={() => void act(async () => setCurrent(await call<Plan>({ action: 'shorts-propose', direction, mediaName: mediaName || undefined, segments: manual })))}>Salvar proposta</Button>
      </div>
    </details>
    {error && <p role="alert">{error}</p>}
    {busy && <small role="status">Processando…</small>}
    {plan && !plan.candidates.length && <p>Nenhum trecho se sustentou com os limites escolhidos. Revise o contexto ou proponha trechos.</p>}
    {plan?.candidates.map(c => <article className="cs-advanced__candidate" key={c.id}>
      <label><input type="checkbox" checked={selected.includes(c.id)} disabled={busy || c.decision === 'reject'} onChange={e => setSelected(s => e.target.checked ? [...s, c.id] : s.filter(id => id !== c.id))} />
        <strong>{c.title}</strong> <small>{clock(c.start)}–{clock(c.end)} · {c.duration.toFixed(1)} s</small></label>
      <p>{c.reasons.join(' ')}</p>
      <details><summary>Contexto editorial</summary>
        {c.contextBefore && <p>Antes: {c.contextBefore}</p>}
        {c.text && <p>{c.text}</p>}
        {c.payoff && <p>Desfecho: {c.payoff}</p>}
        {c.contextAfter && <p>Depois: {c.contextAfter}</p>}
        {c.review.length > 0 && <ul>{c.review.map(note => <li key={note}>{note}</li>)}</ul>}
      </details>
      <div className="cs-advanced__actions">
        <Button size="sm" onClick={() => show(c)}>Ver quadro da fonte</Button>
        {!c.projectId && <Button size="sm" disabled={busy || revision !== plan.revision} onClick={() => void act(() => decide(c))}>
          {c.decision === 'reject' ? 'Reconsiderar trecho' : 'Rejeitar trecho'}
        </Button>}
        {c.projectId && <Button size="sm" onClick={() => { close(); window.location.hash = `#/project/${encodeURIComponent(c.projectId!)}`; }}>Abrir projeto</Button>}
        {c.export && ['queued', 'running'].includes(c.export.status) && <Button size="sm" disabled={busy} onClick={() => void act(() => batch('shorts-cancel', [c.id]))}>Cancelar exportação</Button>}
      </div>
      {preview?.id === c.id && <img className="cs-advanced__comparison" src={preview.url} alt="Amostra do trecho original" />}
      {c.status === 'ready' && <label>Nome do MP4<Input value={names[c.id] || ''} placeholder={c.export?.outputName || 'Nome automático'} onChange={e => setNames(n => ({ ...n, [c.id]: e.target.value }))} /></label>}
      {c.export && <small>{c.export.step} · {Math.round(c.export.progress)}%</small>}
      {c.export?.verified && <video className="cs-advanced__comparison" controls playsInline preload="none"
        src={apiUrl(`/outputs/file?job=${encodeURIComponent(c.export.id)}`)} />}
      {(c.error || c.exportError) && <small role="alert">{c.error || c.exportError}</small>}
    </article>)}
    {plan && plan.candidates.length > 0 && <>
      <details><summary>Texto e exportação</summary>
        <div className="cs-advanced__fields">
          <label><input type="checkbox" checked={captions} onChange={e => setCaptions(e.target.checked)} /> Solicitar legendas completas</label>
          <label><input type="checkbox" checked={audioNormalize} onChange={e => setAudioNormalize(e.target.checked)} /> Normalizar volume dos derivados</label>
          {captions && <label>Justificativa editorial<Input value={captionReason} onChange={e => setCaptionReason(e.target.value)} /></label>}
          <label>Resolução<Select value={resolution} options={['720p', '1080p', '4k'].map(value => ({ value, label: value }))} onChange={e => setResolution(e.target.value)} /></label>
          <label>FPS<Input type="number" min={12} max={120} value={fps} onChange={e => setFps(Number(e.target.value))} /></label>
        </div>
      </details>
      <div className="cs-advanced__actions">
        <Button disabled={busy || !selected.length || revision !== plan.revision} onClick={() => void act(() => derive())}>Criar projetos selecionados</Button>
        <Button disabled={busy || revision !== plan.revision} onClick={() => void act(async () => { await derive(true); toast('Seleção delegada processada.'); })}>Delegar seleção</Button>
        <Button variant="primary" disabled={busy || !plan.candidates.some(c => c.status === 'ready' && selected.includes(c.id))}
          onClick={() => void act(() => batch('shorts-export', selected))}>Exportar ou retomar seleção</Button>
      </div>
      {revision !== plan.revision && <small>A revisão da fonte mudou. Gere um novo plano para criar projetos.</small>}
    </>}
  </div>;
}
