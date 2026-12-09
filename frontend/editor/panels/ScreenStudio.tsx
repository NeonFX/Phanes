import { useEffect, useRef, useState } from 'react';
import { api, isTauriDesktop, primaryClip, clipKind, refreshMedias, reloadTimeline, select, setPlayhead, state, tauriInvoke, toast, fmtDecimal } from 'legacy:store';
import { openTeleprompter } from 'legacy:organizer';
import { Button, Input, Select } from '../ds/components';
import { confirmDialog } from '../ds/overlays';
import { screenPresets, swatchBackground, applyScreenPolish } from './inspector/ScreenPolishSection';

type Source = { id: string; title: string; kind: string; dpi: number; bounds: { x: number; y: number; width: number; height: number } };
type Device = { id: string; name: string; kind: 'audio' | 'video' };
export type CaptureState = {
  state: 'idle' | 'preview' | 'recording' | 'paused' | 'ready' | 'error';
  id?: string; projectId?: string; elapsed?: number; peakDb?: number; preview?: number[]; warning?: string; error?: string;
};
type Capture = { id: string; sourceKind: string; segments: { number: number; duration: number; screenClipId: string; eventCount?: number; webcam?: unknown }[] };
type Pending = { id: string; segments: number; warning?: string };
type Script = { id: string; title: string; body: string };
const native = (action: string, args: Record<string, unknown> = {}) => tauriInvoke<CaptureState>('screen_session', { action, ...args });
const apiScreen = <T,>(projectId: string, args: Record<string, unknown>) => api<T>('/screen-studio', { json: { projectId, ...args } });
const durationLabel = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

export function ScreenStudio({ projectId, status, onStatus }: {
  projectId: string; status: CaptureState; onStatus: (status: CaptureState) => void; close: () => void;
}) {
  const [sources, setSources] = useState<Source[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [availability, setAvailability] = useState<boolean>();
  const [sourceId, setSourceId] = useState('');
  const [mic, setMic] = useState('');
  const [system, setSystem] = useState('');
  const [webcam, setWebcam] = useState('');
  const [pip, setPip] = useState(true);
  const [fps, setFps] = useState('30');
  const [height, setHeight] = useState('1080');
  const [cursor, setCursor] = useState(true);
  const [telemetry, setTelemetry] = useState(false);
  const [area, setArea] = useState(false);
  const [crop, setCrop] = useState({ x: 0, y: 0, width: 720, height: 480 });
  const [transcribe, setTranscribe] = useState(false);
  const [scripts, setScripts] = useState<Script[]>([]);
  const [scriptId, setScriptId] = useState('');
  const [countdown, setCountdown] = useState(false);
  const [count, setCount] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  const [image, setImage] = useState('');
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [segment, setSegment] = useState('');
  const [zoomMode, setZoomMode] = useState('click');
  const [zoomCurve, setZoomCurve] = useState('smooth');
  const [zoom, setZoom] = useState(1.32);
  const [polishPreset, setPolishPreset] = useState('midnight');
  const [highlight, setHighlight] = useState(true);
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const active = status.state === 'recording' || status.state === 'paused' || status.state === 'preview';
  const desktop = isTauriDesktop();
  const locked = busy || active || count > 0;

  function listMedia() {
    return Promise.all([
      apiScreen<{ pending: Pending[] }>(projectId, { action: 'pending' }).then(r => setPending(r.pending)),
      api<{ recordings: Capture[] }>('/creative/visual_pipeline', { json: { projectId, action: 'screen-list' } }).then(r => setCaptures(r.recordings))
    ]);
  }
  async function reloadSources() {
    if (!desktop) return;
    const data = await tauriInvoke<{ available: boolean; sources: Source[]; devices: Device[] }>('screen_sources');
    setAvailability(data.available); setSources(data.sources); setDevices(data.devices);
    setSourceId(old => data.sources.some(source => source.id === old) ? old : data.sources[0]?.id || '');
  }
  useEffect(() => {
    if (desktop) void reloadSources().catch(e => setError(String(e?.message || e)));
    void listMedia().catch(e => setError(e.message));
    void api<{ scripts: Script[] }>('/organizer', { json: { tool: 'script_documents', projectId, action: 'list' } }).then(r => { setScripts(r.scripts); setScriptId(old => old || r.scripts[0]?.id || ''); }, () => {});
    return () => clearInterval(timer.current);
  }, [projectId]);
  useEffect(() => {
    if (!active || status.state === 'paused' || status.projectId !== projectId) return;
    let live = true;
    let url = '';
    let polling = false;
    const refresh = async () => {
      if (polling) return;
      polling = true;
      try {
        const data = await native('status', { preview: true });
        if (!live || !data.preview?.length) return;
        const next = URL.createObjectURL(new Blob([Uint8Array.from(data.preview)], { type: 'image/jpeg' }));
        setImage(next);
        if (url) URL.revokeObjectURL(url);
        url = next;
      } catch { /* A transição é atualizada pelo controle principal. */ }
      finally { polling = false; }
    };
    const interval = window.setInterval(() => void refresh(), 450);
    void refresh();
    return () => { live = false; clearInterval(interval); if (url) URL.revokeObjectURL(url); setImage(''); };
  }, [active, status.state, status.projectId, projectId]);
  useEffect(() => {
    if (status.state === 'ready' && status.projectId === projectId) void listMedia().catch(e => setError(e.message));
  }, [status.state, status.id, projectId]);

  const run = async (action: () => Promise<void>) => {
    setError(''); setBusy(true);
    try { await action(); } catch (e) { setError(String((e as Error)?.message || e)); } finally { setBusy(false); }
  };
  async function start(previewOnly = false) {
    if (!sourceId || !state.timeline || state.projectId !== projectId) return;
    onStatus(await native('start', { options: {
      projectId, sourceId, fps: Number(fps), height: Number(height),
      microphone: mic || null, systemAudio: previewOnly ? null : system || null, webcam: previewOnly ? null : webcam || null,
      captureCursor: cursor, telemetry: telemetry && !previewOnly, area: area ? crop : null, previewOnly,
      scriptId: scriptId || null, transcribe, webcamPip: pip, insertAt: state.playhead
    } }));
  }
  function begin() {
    if (!countdown) { void run(() => start()); return; }
    setCount(3);
    let seconds = 3;
    timer.current = window.setInterval(() => {
      setCount(--seconds);
      if (seconds === 0) { clearInterval(timer.current); void run(() => start()); }
    }, 1000);
  }
  async function importCapture(id: string) {
    if (!state.timeline || state.projectId !== projectId) return;
    const data = await apiScreen<Capture>(projectId, { action: 'import', captureId: id, polishPreset: polishPreset || undefined, expectedRevision: state.timeline.revision });
    await Promise.all([refreshMedias(), reloadTimeline(true), listMedia()]);
    const first = data.segments[0];
    if (first) { setSegment(`${data.id}:${first.number}`); select(first.screenClipId); }
    setResult('Gravação importada em camadas editáveis.');
  }
  async function stop() {
    const next = await native('stop');
    onStatus(next);
    if (next.state === 'ready' && next.id && next.projectId === projectId) await importCapture(next.id);
  }
  async function camera() {
    const [captureId, raw] = segment.split(':');
    const selected = captures.find(c => c.id === captureId)?.segments.find(s => s.number === Number(raw));
    if (!selected || !state.timeline) return;
    const out = await api<{ events: number; highlights: number }>('/creative/visual_pipeline', { json: {
      projectId, action: 'screen-zoom', captureId, segment: selected.number, expectedRevision: state.timeline.revision,
      screenMode: zoomMode, zoomCurve, zoom, highlight, replace
    } });
    await reloadTimeline(true); select(selected.screenClipId);
    const clip = state.timeline?.clips.find(c => c.id === selected.screenClipId);
    if (clip) setPlayhead(clip.start);
    toast(`${out.events} eventos usados no Camera Rig.`);
    setResult(`${out.events} eventos aplicados. ${out.highlights} destaques editáveis.`);
  }
  const audio = [{ value: '', label: 'Desligado' }, ...devices.filter(d => d.kind === 'audio').map(d => ({ value: d.id, label: d.name }))];
  const cameras = [{ value: '', label: 'Desligada' }, ...devices.filter(d => d.kind === 'video').map(d => ({ value: d.id, label: d.name }))];
  const source = sources.find(s => s.id === sourceId);
  const canRecord = desktop && availability === true && !!sourceId;
  const presets = screenPresets();
  const selClip = state.timeline ? primaryClip() : null;
  const canPolishSelected = Boolean(selClip && ['video', 'image'].includes(clipKind(selClip)));
  return <div className="cs-advanced">
    {!desktop && <p>Abra o projeto no aplicativo Windows para gravar a tela nativamente — ou aplique o acabamento Screen Studio em qualquer clipe da timeline abaixo.</p>}
    {desktop && availability === false && <p>O FFmpeg configurado precisa do filtro Windows Graphics Capture (gfxcapture).</p>}
    {desktop && <div className="cs-advanced__fields">
      <label>Fonte Windows<Select value={sourceId} disabled={locked} options={[{ value: '', label: 'Selecionar fonte' }, ...sources.map(s => ({
        value: s.id, label: s.kind === 'window' ? `Janela · ${s.title}` : s.title
      }))]} onChange={e => setSourceId(e.target.value)} /></label>
      <label>Qualidade<Select options={['720', '1080'].map(value => ({ value, label: `${value}p` }))} value={height} disabled={locked} onChange={e => setHeight(e.target.value)} /></label>
      <label>FPS<Select value={fps} options={['15', '24', '30', '60'].map(value => ({ value, label: value }))} disabled={locked} onChange={e => setFps(e.target.value)} /></label>
    </div>}
    {desktop && <details open={active || undefined}><summary>Dispositivos, área e roteiro</summary>
      <div className="cs-advanced__fields">
        <label>Microfone<Select value={mic} options={audio} disabled={locked} onChange={e => setMic(e.target.value)} /></label>
        <label>Áudio de loopback<Select value={system} options={audio} disabled={locked} onChange={e => setSystem(e.target.value)} /></label>
        <label>Webcam<Select value={webcam} options={cameras} disabled={locked} onChange={e => setWebcam(e.target.value)} /></label>
        <label>Roteiro<Select value={scriptId} disabled={locked} options={[{ value: '', label: 'Sem roteiro' }, ...scripts.map(s => ({ value: s.id, label: s.title }))]} onChange={e => setScriptId(e.target.value)} /></label>
      </div>
      <div className="cs-advanced__actions">
        {scriptId && <Button size="sm" disabled={busy} onClick={() => void run(async () => {
          const script = await api<Script>('/organizer', { json: { tool: 'script_documents', action: 'get', script: scriptId } });
          openTeleprompter(script);
        })}>Abrir teleprompter</Button>}
        <Button size="sm" disabled={locked} onClick={() => void run(reloadSources)}>Atualizar fontes</Button>
      </div>
      <div className="cs-advanced__actions">
        <label><input type="checkbox" disabled={locked} checked={area} onChange={e => setArea(e.target.checked)} /> Recortar área</label>
        <label><input type="checkbox" disabled={locked} checked={cursor} onChange={e => setCursor(e.target.checked)} /> Gravar cursor</label>
        <label><input type="checkbox" disabled={locked} checked={telemetry} onChange={e => setTelemetry(e.target.checked)} /> Salvar movimentos e cliques</label>
        {webcam && <label><input type="checkbox" disabled={locked} checked={pip} onChange={e => setPip(e.target.checked)} /> Webcam em PiP ao importar</label>}
        <label><input type="checkbox" disabled={locked} checked={countdown} onChange={e => setCountdown(e.target.checked)} /> Contagem regressiva</label>
        <label><input type="checkbox" disabled={locked} checked={transcribe} onChange={e => setTranscribe(e.target.checked)} /> Transcrever após importar</label>
      </div>
      {area && <div className="cs-advanced__fields">{(['x', 'y', 'width', 'height'] as const).map(key => <label key={key}>{{ x: 'X', y: 'Y', width: 'Largura', height: 'Altura' }[key]} (px)
        <Input type="number" min={key === 'x' || key === 'y' ? 0 : 64} disabled={locked} value={crop[key]} onChange={e => setCrop(old => ({ ...old, [key]: Number(e.target.value) }))} />
      </label>)}</div>}
      {source && <small>{source.bounds.width}×{source.bounds.height} px · escala {Math.round(source.dpi / 96 * 100)}%</small>}
    </details>}
    {image && <img className="cs-advanced__comparison" src={image} alt="Prévia local da captura" />}
    {active && <p role="status">{status.state === 'recording' ? '● Gravando' : status.state === 'paused' ? 'Gravação pausada' : 'Prévia ativa'} · {durationLabel(status.elapsed || 0)}</p>}
    {active && status.peakDb !== null && status.peakDb !== undefined && <label>Nível de áudio ({fmtDecimal(status.peakDb, 1)} dBFS)<meter min={-80} max={0} low={-36} high={-3} optimum={-12} value={status.peakDb} /></label>}
    {count > 0 && <p role="status">Gravação em {count}…</p>}
    {desktop && <div className="cs-advanced__actions">
      {!active && <>
        <Button disabled={!canRecord || busy || count > 0} onClick={() => void run(() => start(true))}>{mic ? 'Prévia e teste de microfone' : 'Prévia da fonte'}</Button>
        <Button variant="primary" disabled={!canRecord || busy || count > 0} onClick={begin}>Gravar</Button>
        {count > 0 && <Button onClick={() => { clearInterval(timer.current); setCount(0); }}>Cancelar contagem</Button>}
      </>}
      {active && <>
        {status.state === 'recording' && <Button disabled={busy} onClick={() => void run(async () => onStatus(await native('pause')))}>Pausar</Button>}
        {status.state === 'paused' && <Button disabled={busy} onClick={() => void run(async () => onStatus(await native('resume')))}>Continuar</Button>}
        <Button variant="primary" disabled={busy} onClick={() => void run(stop)}>{status.state === 'preview' ? 'Fechar prévia' : 'Parar e importar'}</Button>
        {status.state !== 'preview' && <Button disabled={busy} onClick={() => void run(async () => {
          if (await confirmDialog({ title: 'Descartar gravação?', message: 'Os segmentos desta sessão serão apagados.', confirmLabel: 'Descartar', tone: 'danger' })) onStatus(await native('cancel'));
        })}>Descartar</Button>}
      </>}
    </div>}
    {(error || status.error) && <p role="alert">{error || status.error}</p>}
    {result && <p role="status">{result}</p>}
    {pending.map(item => <div className="cs-advanced__actions" key={item.id}>
      <small>{item.segments} trecho(s) aguardando importação</small><Button size="sm" disabled={busy} onClick={() => void run(() => importCapture(item.id))}>Importar gravação</Button>
    </div>)}
    {captures.length > 0 && <details open={Boolean(segment) || undefined}><summary>Editar com o cursor</summary>
      <div className="cs-advanced__fields">
        <label>Trecho<Select value={segment} onChange={e => setSegment(e.target.value)} options={[
          { value: '', label: 'Selecionar trecho' }, ...captures.flatMap(c => c.segments.map(s => ({ value: `${c.id}:${s.number}`,
            label: `${c.sourceKind === 'window' ? 'Janela' : 'Tela'} · ${c.id.slice(-6)} · trecho ${s.number} · ${s.eventCount || 0} eventos` })))
        ]} /></label>
        <label>Movimento<Select value={zoomMode} onChange={e => setZoomMode(e.target.value)} options={[{ value: 'click', label: 'Zoom nos cliques' }, { value: 'follow', label: 'Seguir cursor' }]} /></label>
        <label>Curva<Select value={zoomCurve} onChange={e => setZoomCurve(e.target.value)} options={[{ value: 'smooth', label: 'Suave (cinema)' }, { value: 'snappy', label: 'Rápida (tutorial)' }, { value: 'spring', label: 'Elástica (Screen Studio)' }]} /></label>
        <label>Zoom {fmtDecimal(zoom, 2)}×<input type="range" min={1.05} max={2.5} step={.05} value={zoom} onChange={e => setZoom(Number(e.target.value))} /></label>
      </div>
      <div className="cs-advanced__actions">
        <label><input type="checkbox" checked={highlight} disabled={zoomMode === 'follow'} onChange={e => setHighlight(e.target.checked)} /> Destacar cliques</label>
        <label><input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} /> Substituir câmera existente</label>
        <Button disabled={busy || !segment} onClick={() => void run(camera)}>Aplicar Camera Rig</Button>
      </div>
    </details>}
    {presets.length > 0 && <details open={!desktop || undefined}><summary>Acabamento visual (Screen Studio)</summary>
      <div className="cs-screen-presets" role="group" aria-label="Estilo visual do Screen Studio">
        {presets.map(([key, preset]) => (
          <button
            key={key}
            type="button"
            className={`cs-screen-swatch${polishPreset === key ? ' is-on' : ''}`}
            aria-pressed={polishPreset === key}
            onClick={() => setPolishPreset(key)}
          >
            <span className="cs-screen-swatch__bg" style={{ background: swatchBackground(preset) }}>
              <span className="cs-screen-swatch__frame" />
            </span>
            <span className="cs-screen-swatch__lbl">{preset.label}</span>
          </button>
        ))}
      </div>
      <div className="cs-advanced__actions">
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !canPolishSelected || !polishPreset}
          title={canPolishSelected ? 'Aplica fundo estúdio, cantos arredondados e sombra no clipe selecionado' : 'Selecione um clipe de vídeo ou imagem na timeline'}
          onClick={() => { if (selClip && polishPreset) { applyScreenPolish([selClip], polishPreset); setResult('Acabamento visual aplicado ao clipe selecionado.'); } }}
        >
          Aplicar no clipe selecionado
        </Button>
      </div>
    </details>}
  </div>;
}
