import { useEffect, useState } from 'react';
import { api, primaryClip, reloadTimeline, select, setPlayhead, toast, fmtDecimal } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { Button, Input, Select } from '../ds/components';

type Plan = {
  id: string; clipId: string; revision: string; start: number; end: number; layout: 'contain' | 'letterbox' | 'crop';
  observations: { observed: number; samples: number; faceAvailable: boolean; faceSamples: number };
};
type Pair = { _images: { mimeType: string; data: string }[] };
type Track = { id: string; label?: string; mediaName: string };

export function ContinuousReframe({ projectId, close, compact = false }: { projectId: string; close?: () => void; compact?: boolean }) {
  const clip = useEditorState(['selection', 'timeline'], () => primaryClip());
  const revision = useEditorState(['timeline'], s => s.timeline?.revision);
  const projectFormat = useEditorState(['timeline'], s => s.timeline?.settings.aspectRatio || '16:9');
  const [format, setFormat] = useState('9:16');
  const [content, setContent] = useState('auto');
  const [layout, setLayout] = useState('auto');
  const [intensity, setIntensity] = useState(.55);
  const [margin, setMargin] = useState(.12);
  const [zoom, setZoom] = useState(1);
  const [lock, setLock] = useState(false);
  const [replace, setReplace] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [target, setTarget] = useState('');
  const [exclude, setExclude] = useState('');
  const [trackId, setTrackId] = useState('');
  const [paths, setPaths] = useState<Track[]>([]);
  const [plan, setPlan] = useState<Plan>();
  const [image, setImage] = useState('');
  const [time, setTime] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    void api<{ paths: Track[] }>(`/projects/${projectId}/tracking/paths`).then(r => { if (current) setPaths(r.paths); }, () => {});
    return () => { current = false; };
  }, [projectId]);
  useEffect(() => { setPlan(undefined); setImage(''); setTrackId(''); }, [clip?.id]);
  useEffect(() => { setPlan(undefined); setImage(''); }, [format, content, layout, intensity, margin, zoom, lock, replace, start, end, target, exclude, trackId]);

  const call = <T,>(args: Record<string, unknown>) => api<T>('/creative/visual_pipeline', { json: { projectId, ...args } });
  const run = async (request: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await request(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  async function compare(current: Plan, at: number) {
    const result = await call<Pair>({ action: 'reframe-preview', reframeId: current.id, expectedRevision: current.revision, time: at });
    const sample = result._images[0];
    setImage(`data:${sample.mimeType};base64,${sample.data}`);
  }
  async function analyze() {
    if (!clip) return;
    setPlan(undefined); setImage('');
    const current = await call<Plan>({
      action: 'reframe-analyze', clipId: clip.id, format, layout, content, intensity, margin, zoom, lock, replace,
      start: start === '' ? undefined : Number(start), end: end === '' ? undefined : Number(end),
      target: target.trim() ? JSON.parse(target) : undefined, exclude: exclude.trim() ? JSON.parse(exclude) : undefined, trackId: trackId || undefined
    });
    setPlan(current);
    const at = (current.start + current.end) / 2;
    setTime(at);
    await compare(current, at);
  }
  async function apply() {
    if (!plan) return;
    await call({ action: 'reframe-apply', reframeId: plan.id, expectedRevision: plan.revision });
    await reloadTimeline(true);
    select(plan.clipId);
    setPlayhead(time);
    window.csLayout?.toggle('inspector', true);
    toast('Reenquadramento aplicado. Ajuste os keyframes no Inspetor.');
    close?.();
  }
  if (!clip?.mediaName || clip.mediaKind !== 'video' || clip.type === 'audio') return <p className={compact ? 'cs-note' : undefined}>Selecione um clipe de vídeo na timeline para reenquadrar.</p>;
  const stale = plan && plan.revision !== revision;
  return <div className={`cs-advanced${compact ? ' is-compact' : ''}`}>
    {!compact && <strong>{clip.label || clip.mediaName}</strong>}
    <div className="cs-advanced__fields">
      <label>Proporção<Select options={['9:16', '16:9', '1:1', '4:5'].map(value => ({ value, label: value }))} value={format} disabled={busy} onChange={e => setFormat(e.target.value)} /></label>
      <label>Conteúdo<Select options={[
        { value: 'auto', label: 'Automático' }, { value: 'talking', label: 'Apresentador' }, { value: 'interview', label: 'Entrevista' },
        { value: 'screen', label: 'Tutorial de software' }, { value: 'gameplay', label: 'Gameplay' }, { value: 'documentary', label: 'Documentário' }
      ]} value={content} disabled={busy} onChange={e => setContent(e.target.value)} /></label>
      <label>Enquadramento<Select options={[
        { value: 'auto', label: 'Automático' }, { value: 'crop', label: 'Preencher com recorte' }, { value: 'contain', label: 'Preservar quadro inteiro' }
      ]} value={layout} disabled={busy} onChange={e => setLayout(e.target.value)} /></label>
    </div>
    {projectFormat !== format && <small>Aplicar altera a proporção da timeline de {projectFormat} para {format}.</small>}
    <div className="cs-advanced__fields">
      <label>Movimento ({Math.round(intensity * 100)}%)<input type="range" min={0} max={1} step={.05} value={intensity} disabled={busy} onChange={e => setIntensity(Number(e.target.value))} /></label>
      <label>Margem ({Math.round(margin * 100)}%)<input type="range" min={.02} max={.35} step={.01} value={margin} disabled={busy} onChange={e => setMargin(Number(e.target.value))} /></label>
      <label>Zoom ({fmtDecimal(zoom, 2)}×)<input type="range" min={1} max={2} step={.05} value={zoom} disabled={busy} onChange={e => setZoom(Number(e.target.value))} /></label>
    </div>
    <details><summary>Alvo, região excluída e trecho</summary>
      <div className="cs-advanced__fields">
        <label>Trajetória<Select value={trackId} disabled={busy} onChange={e => setTrackId(e.target.value)} options={[
          { value: '', label: 'Automática' }, ...paths.filter(p => p.mediaName === clip.mediaName).map(p => ({ value: p.id, label: p.label || p.id }))
        ]} /></label>
        <label>Alvo na fonte<Input value={target} placeholder="[x, y, largura, altura]" disabled={busy} onChange={e => setTarget(e.target.value)} /></label>
        <label>Regiões excluídas<Input value={exclude} placeholder="[[x, y, largura, altura]]" disabled={busy} onChange={e => setExclude(e.target.value)} /></label>
        <label>Início na timeline (s)<Input type="number" step=".1" value={start} disabled={busy} placeholder={String(clip.start)} onChange={e => setStart(e.target.value)} /></label>
        <label>Fim na timeline (s)<Input type="number" step=".1" value={end} disabled={busy} placeholder={String(clip.start + clip.duration)} onChange={e => setEnd(e.target.value)} /></label>
      </div>
      <div className="cs-advanced__actions">
        <label><input type="checkbox" checked={lock} disabled={busy} onChange={e => setLock(e.target.checked)} /> Travar câmera</label>
        <label><input type="checkbox" checked={replace} disabled={busy} onChange={e => setReplace(e.target.checked)} /> Substituir enquadramento no trecho</label>
      </div>
    </details>
    {error && <p role="alert">{error}</p>}
    {image && <img className="cs-advanced__comparison" src={image} alt="Quadro original e quadro reenquadrado lado a lado" />}
    {plan && <small>Alvo observado em {plan.observations.observed} de {plan.observations.samples} amostras. {({
      contain: 'Quadro inteiro preservado.', letterbox: 'Recorte animado com margem para o rosto.', crop: 'Recorte animado.'
    })[plan.layout]}</small>}
    {stale && <small>A timeline mudou. Analise novamente para aplicar.</small>}
    <div className="cs-advanced__actions">
      <Button disabled={busy} onClick={() => void run(analyze)}>{busy ? 'Processando…' : 'Analisar clipe'}</Button>
      {plan && <>
        <Input aria-label="Instante de comparação em segundos" type="number" value={time} min={plan.start} max={plan.end} step=".1" disabled={busy || stale}
          onChange={e => setTime(Number(e.target.value))} />
        <Button disabled={busy || stale} onClick={() => void run(() => compare(plan, time))}>Comparar quadro</Button>
        <Button variant="primary" disabled={busy || stale} onClick={() => void run(apply)}>Aplicar keyframes</Button>
      </>}
    </div>
  </div>;
}
