import { lazy, Suspense, useEffect, useState } from 'react';
import { api, apiUrl, isTauriDesktop, refreshMedias, reloadTimeline, state, tauriInvoke, toast } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { Button, IconButton, Input, Select, SegmentedTabs, Spinner } from '../ds/components';
import { Modal } from '../ds/overlays';
import type { CaptureState } from './ScreenStudio';

const ContinuousReframe = lazy(() => import('./ContinuousReframe').then(m => ({ default: m.ContinuousReframe })));
const MultiShorts = lazy(() => import('./MultiShorts').then(m => ({ default: m.MultiShorts })));
const ScreenStudio = lazy(() => import('./ScreenStudio').then(m => ({ default: m.ScreenStudio })));

type Backend = 'software' | 'auto' | 'hardware';
type ShaderSpec = { id: string; name: string; sourceHash: string; duration: number; parameters: Record<string, unknown>; proceduralShader?: {
  fragment: string; inputs: { key: string; mediaName: string; kind: string; offset: number }[];
  uniforms: Record<string, { type: string; keys: unknown[] }>;
} };
type Render = {
  evidenceId: string; sourceHash: string; timing?: { msPerFrame?: number }; renderedMediaName?: string;
  diagnostics: { backend?: { mode: string; renderer?: string; fallback?: string } };
  _images?: { mimeType: string; data: string }[];
};
const example = `vec4 effect(vec2 uv) {
  vec2 p = uv - 0.5;
  float wave = sin(22.0 * length(p) - u_time * 4.0);
  vec3 ink = mix(vec3(0.11, 0.09, 0.25), vec3(0.79, 0.43, 0.24), wave * 0.5 + 0.5);
  return vec4(ink, 1.0);
}`;

function advancedCall<T>(tool: string, projectId: string, args: Record<string, unknown>) {
  return api<T>(`/creative/${tool}`, { json: { projectId, ...args } });
}

export function AdvancedCreationButton() {
  const [open, setOpen] = useState(false);
  const projectId = useEditorState(['project'], s => s.projectId);
  const [status, setStatus] = useState<CaptureState>({ state: 'idle' });
  useEffect(() => {
    if (!isTauriDesktop()) return;
    let live = true, running = false;
    const poll = async () => {
      if (running) return;
      running = true;
      try {
        const data = await tauriInvoke<CaptureState>('screen_session', { action: 'status' });
        if (live) setStatus(prev => prev.state === data.state && prev.id === data.id && prev.elapsed === data.elapsed ? prev : data);
      } catch { /* Backend de desktop ainda inicializando. */ }
      finally { running = false; }
    };
    const timer = window.setInterval(() => void poll(), 1000);
    void poll();
    return () => { live = false; clearInterval(timer); };
  }, []);
  const recording = status.state === 'recording' || status.state === 'paused' || status.state === 'preview';
  return <>
    {recording ? <Button size="sm" variant="danger" onClick={() => setOpen(true)}>
      {status.state === 'recording' ? '● Gravando' : status.state === 'paused' ? 'Captura pausada' : 'Prévia ativa'}
    </Button> : <IconButton icon="sparkles" label="Criação avançada" onClick={() => setOpen(true)} />}
    {open && projectId && <AdvancedCreation key={projectId} projectId={projectId} close={() => setOpen(false)}
      recording={recording} status={status} onStatus={setStatus} />}
  </>;
}

function AdvancedCreation({ projectId, close, status, onStatus, recording }: {
  projectId: string; close: () => void; status: CaptureState; onStatus: (status: CaptureState) => void; recording: boolean;
}) {
  const [tab, setTab] = useState<'shader' | 'reframe' | 'shorts' | 'screen'>(recording ? 'screen' : 'shader');
  return <Modal open onOpenChange={o => { if (!o) close(); }} title="Criação avançada" width={800}>
    <div className="cs-advanced">
      <SegmentedTabs label="Criação avançada" value={tab} onChange={setTab} items={[
        { value: 'shader', label: 'GLSL' }, { value: 'reframe', label: 'Auto-Reframe' }, { value: 'shorts', label: 'Multi-Shorts' }, { value: 'screen', label: 'Screen Studio' }
      ]} />
      <Suspense fallback={<Spinner />}>
        {tab === 'shader' && <ShaderPanel projectId={projectId} />}
        {tab === 'reframe' && <ContinuousReframe projectId={projectId} close={close} />}
        {tab === 'shorts' && <MultiShorts projectId={projectId} close={close} />}
        {tab === 'screen' && <ScreenStudio projectId={projectId} status={status} onStatus={onStatus} close={close} />}
      </Suspense>
    </div>
  </Modal>;
}

function ShaderPanel({ projectId }: { projectId: string }) {
  const call = <T,>(args: Record<string, unknown>) => advancedCall<T>('creative_composition', projectId, args);
  const [library, setLibrary] = useState<ShaderSpec[]>([]);
  const [comp, setComp] = useState<ShaderSpec>();
  const [name, setName] = useState('Efeito procedural');
  const [fragment, setFragment] = useState(example);
  const [uniforms, setUniforms] = useState('{}');
  const [duration, setDuration] = useState('2');
  const [textures, setTextures] = useState<Record<string, { mediaName: string; kind: string; offset: number }>>({});
  const [gpu, setGpu] = useState(false);
  const [backend, setBackend] = useState<Backend>('auto');
  const [notes, setNotes] = useState('');
  const [result, setResult] = useState<Render>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(true);
  const medias = useEditorState(['medias'], s => s.medias);
  const settings = useEditorState(['timeline'], s => s.timeline?.settings);

  useEffect(() => {
    void advancedCall<{ gpu?: { hardwareOptIn: boolean } }>('creative_catalog', projectId, { action: 'capabilities' })
      .then(r => setGpu(Boolean(r.gpu?.hardwareOptIn)), () => {});
    void advancedCall<{ compositions: ShaderSpec[] }>('creative_composition', projectId, { action: 'list' })
      .then(r => setLibrary(r.compositions.filter(item => item.proceduralShader)), e => setError(e.message));
  }, [projectId]);

  const action = async (run: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await run(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  function load(id: string) {
    const current = library.find(item => item.id === id), shader = current?.proceduralShader;
    setDirty(!current);
    setComp(current); setName(current?.name || 'Efeito procedural'); setDuration(String(current?.duration || 2));
    setFragment(shader?.fragment || example); setResult(undefined); setNotes(''); setError('');
    setUniforms(JSON.stringify(Object.fromEntries(Object.entries(shader?.uniforms || {}).map(([key, item]) => [key, { ...item, value: current?.parameters[key] }])), null, 2));
    setTextures(Object.fromEntries((shader?.inputs || []).map(({ key, ...value }) => [key, value])));
  }
  async function render(final: boolean) {
    setResult(undefined);
    const s = settings;
    if (!s) throw new Error('Abra a timeline do projeto.');
    const scale = Math.min(1, Math.sqrt(1920 * 1080 / (s.width * s.height)));
    const updated = dirty || !comp ? (await call<{ composition: ShaderSpec }>({
      action: comp ? 'update' : 'create', compositionId: comp?.id, expectedHash: comp?.sourceHash,
      name, duration: Number(duration), width: Math.floor(s.width * scale / 2) * 2, height: Math.floor(s.height * scale / 2) * 2,
      shader: { fragment, inputs: textures, uniforms: JSON.parse(uniforms) }
    })).composition : comp;
    setComp(updated);
    setDirty(false);
    setLibrary(prev => [...prev.filter(item => item.id !== updated.id), updated]);
    setResult(await call<Render>({ action: 'render', compositionId: updated.id, stillsOnly: !final, backend }));
  }
  async function attach() {
    if (!result || !comp || !result.renderedMediaName || !state.timeline) return;
    const revision = state.timeline.revision, start = state.playhead;
    await call({ action: 'review', compositionId: comp.id, approved: true, notes, sourceHash: result.sourceHash, evidenceId: result.evidenceId });
    await call({ action: 'attach', compositionId: comp.id, expectedRevision: revision, start });
    await Promise.all([refreshMedias(), reloadTimeline(true)]);
    setResult(undefined);
    toast('Efeito inserido na timeline.');
  }
  const invalidate = () => { setResult(undefined); setDirty(true); };
  const textureOptions = [{ value: '', label: 'Sem textura' }, ...medias.filter(m => /\.(mp4|webm|png|jpe?g|webp)$/i.test(m.name))
    .map(m => ({ value: m.name, label: m.displayName || m.name }))];
  return <div className="cs-advanced">
    <Select aria-label="Composição de shader" value={comp?.id || ''} disabled={busy} onChange={e => load(e.target.value)}
      options={[{ value: '', label: 'Novo efeito GLSL' }, ...library.map(item => ({ value: item.id, label: item.name }))]} />
    <div className="cs-advanced__fields">
      <label>Nome<Input value={name} disabled={busy} onChange={e => { setName(e.target.value); invalidate(); }} /></label>
      <label>Duração em segundos<Input type="number" min={0.5} max={120} step={0.5} disabled={busy} value={duration} onChange={e => { setDuration(e.target.value); invalidate(); }} /></label>
      <label>Render<Select value={backend} disabled={busy} onChange={e => { setBackend(e.target.value as Backend); setResult(undefined); }}
        options={[{ value: 'auto', label: gpu ? 'Automático' : 'Automático (software)' }, { value: 'software', label: 'Software' },
          ...(gpu ? [{ value: 'hardware', label: 'GPU' }] : [])]} /></label>
    </div>
    <label>Fragmento GLSL<textarea className="cs-advanced__code" rows={9} maxLength={8192} spellCheck={false} disabled={busy} value={fragment}
      onChange={e => { setFragment(e.target.value); invalidate(); }} /></label>
    <details><summary>Texturas e parâmetros animáveis</summary>
      <div className="cs-advanced__fields">{(['input', 'second', 'mask'] as const).map(slot => <label key={slot}>{slot}
        <Select options={textureOptions} value={textures[slot]?.mediaName || ''} disabled={busy} onChange={e => {
          const mediaName = e.target.value;
          setTextures(current => {
            const next = { ...current };
            if (mediaName) next[slot] = { mediaName, kind: /\.(mp4|webm)$/i.test(mediaName) ? 'video' : 'image', offset: 0 };
            else delete next[slot];
            return next;
          });
          invalidate();
        }} /></label>)}</div>
      <label>Uniformes JSON<textarea className="cs-advanced__code" rows={4} spellCheck={false} value={uniforms} disabled={busy}
        onChange={e => { setUniforms(e.target.value); invalidate(); }} /></label>
      <small>Declare tipo, valor e keyframes em segundos. Nomes como gain ficam disponíveis em GLSL como u_gain.</small>
    </details>
    {error && <p role="alert">{error}</p>}
    <div className="cs-advanced__actions">
      <Button disabled={busy} onClick={() => void action(() => render(false))}>Compilar e pré-visualizar</Button>
      <Button disabled={busy} variant="primary" onClick={() => void action(() => render(true))}>Renderizar para revisão</Button>
      {busy && <span role="status">Processando…</span>}
    </div>
    {result && <div className="cs-advanced__result">
      <small>{result.diagnostics.backend?.mode} · {result.diagnostics.backend?.renderer || 'Renderizador sem identificação'} · {result.timing?.msPerFrame ?? '—'} ms/quadro</small>
      {result.diagnostics.backend?.fallback && <small>{result.diagnostics.backend.fallback}</small>}
      <div className="cs-advanced__samples">{result._images?.map((image, i) => <img key={i} alt={`Amostra ${i + 1}`} src={`data:${image.mimeType};base64,${image.data}`} />)}</div>
      {result.renderedMediaName && <>
        <video className="cs-advanced__comparison" controls playsInline
          src={apiUrl(`/media/file?project=${encodeURIComponent(projectId)}&name=${encodeURIComponent(result.renderedMediaName)}`)} />
        <label>Observações da revisão<Input value={notes} disabled={busy} onChange={e => setNotes(e.target.value)} /></label>
        <Button disabled={busy || !notes.trim()} onClick={() => void action(attach)}>Aprovar e inserir no playhead</Button>
      </>}
    </div>}
  </div>;
}
