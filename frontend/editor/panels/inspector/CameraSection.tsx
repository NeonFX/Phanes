import { useEffect, useState } from 'react';
import { Badge, Button, Input, Section, Select } from '../../ds/components';
import { api, clipKind, commit, setPlayhead, state, toast, whenIdle, type Clip } from 'legacy:store';
import { startPick, regionToClip } from 'legacy:player';
import { Actions, AnimRow, NumRow, Row } from './controls';

type Moves = Record<string, { label: string; duration?: number }>;
type Track = { id: string; label?: string; mediaName: string; coverage: number };
type Saved = { id: string; name: string; duration: number };
const rig = (window as Window & { CSDirectorCamera?: { MOVES: Moves; DEPTH: Moves; EASINGS: string[] } }).CSDirectorCamera;
const CURVE_LABELS: Record<string, string> = {
  linear: 'Linear', 'ease-in': 'Acelerar', 'ease-out': 'Desacelerar', 'ease-in-out': 'Suave nas pontas',
  'expo-out': 'Desaceleração exponencial', 'expo-in-out': 'Exponencial', hold: 'Manter'
};

export function CameraSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [move, setMove] = useState(clip.subject ? 'parallax' : 'push-in');
  const [ease, setEase] = useState('');
  const [targetX, setTargetX] = useState(50);
  const [targetY, setTargetY] = useState(50);
  const [start, setStart] = useState(0);
  const [duration, setDuration] = useState<number | undefined>();
  const [intensity, setIntensity] = useState(100);
  const [bg, setBg] = useState('');
  const [track, setTrack] = useState('');
  const [paths, setPaths] = useState<Track[]>([]);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [name, setName] = useState('');
  const [tracking, setTracking] = useState(false);
  const projectId = state.projectId;
  useEffect(() => {
    if (!projectId) return;
    let canceled = false;
    void api<{ presets: Saved[] }>('/creative/visual_pipeline', { json: { projectId, action: 'camera-presets' } }).then(r => {
      if (!canceled) setSaved(r.presets);
    }).catch(() => {});
    return () => { canceled = true; };
  }, [projectId]);
  useEffect(() => {
    if (move !== 'follow' || !projectId) return;
    let canceled = false;
    void api<{ paths: Track[] }>(`/projects/${projectId}/tracking/paths`).then(r => {
      if (!canceled) setPaths(r.paths.filter(p => p.mediaName === clip.mediaName));
    }).catch(() => { if (!canceled) setPaths([]); });
    return () => { canceled = true; };
  }, [clip.mediaName, move, projectId]);
  if (!rig) return null;
  const animated = Object.keys(clip.keyframes || {}).some(k => k.startsWith('camera.'));
  const selectedMoves = clip.subject ? rig.DEPTH : rig.MOVES;
  const presets = Object.entries(selectedMoves).map(([value, spec]) => ({ value, label: spec.label }));
  const selectedSaved = saved.find(p => p.id === move);
  presets.push(...saved.map(p => ({ value: p.id, label: p.name })));
  if (!clip.subject && clipKind(clip) === 'video' && !clip.freeze) presets.push({ value: 'follow', label: 'Seguir rastreamento' });
  const excluded = state.timeline?.clips.find(c => c.id === clip.subject?.sourceClipId)?.mediaName;
  const backgrounds = (state.timeline?.clips || []).filter(c => c.id !== clip.id && c.type !== 'audio' && c.mediaName && c.mediaName !== excluded && !c.subject && !c.disabled && c.start < clip.start + clip.duration && c.start + c.duration > clip.start);
  const target = { x: targetX / 100, y: targetY / 100 };
  const apply = () => {
    const timing = { start, duration, intensity, easing: ease || undefined };
    const camera = selectedSaved ? { ...timing, savedPresetId: selectedSaved.id }
      : clip.subject ? { ...timing, depthPreset: move, backgroundClipId: bg }
      : move === 'follow' ? { trackId: track, intensity, target }
      : { ...timing, preset: move, target };
    void commit({ type: 'setCamera', clipId: clip.id, camera }, 'Aplicar movimento de câmera');
  };
  const save = async () => {
    try {
      await whenIdle();
      const r = await api<{ preset: Saved }>('/creative/visual_pipeline', { json: {
        projectId, action: 'camera-preset-save', clipId: clip.id, name, expectedRevision: state.timeline?.revision
      } });
      setSaved(list => [r.preset, ...list]);
      setName('');
      toast('Movimento salvo no projeto');
    } catch (error) { toast((error as Error).message, true); }
  };
  const pick = () => {
    const time = Math.max(clip.start, Math.min(clip.start + clip.duration - 0.002, state.playhead));
    if (time !== state.playhead) setPlayhead(time);
    startPick('region', 'Marque uma região com contraste no vídeo', async region => {
      const box = regionToClip(region, clip);
      if (!box || box.w < 0.01 || box.h < 0.01) { toast('Selecione uma região dentro do vídeo', true); return; }
      setTracking(true);
      try {
        const r = await api<{ id: string; label: string; summary: { coverage: number } }>(`/projects/${projectId}/tracking/paths`, {
          json: { clipId: clip.id, time, rect: [box.x, box.y, box.w, box.h] }
        });
        setPaths(list => [...list.filter(p => p.id !== r.id), { id: r.id, label: r.label, mediaName: clip.mediaName!, coverage: r.summary.coverage }]);
        setTrack(r.id);
      } catch (error) { toast((error as Error).message, true); }
      finally { setTracking(false); }
    });
  };
  return <Section id="insp-camera" title={clip.subject ? 'Câmera 2,5D' : 'Câmera'} defaultOpen={false}
    badge={animated ? <Badge tone="accent">Animada</Badge> : undefined}>
    <Row label="Movimento"><Select aria-label="Movimento de câmera" options={presets} value={move} disabled={locked}
      onChange={e => { setMove(e.target.value); setDuration(undefined); }} /></Row>
    {clip.subject && !selectedSaved && <Row label="Fundo"><Select aria-label="Clipe de fundo independente" disabled={locked} value={bg} onChange={e => setBg(e.target.value)}
      options={[{ value: '', label: 'Selecionar clipe' }, ...backgrounds.map(c => ({ value: c.id, label: c.label || c.mediaName || c.id }))]} /></Row>}
    {move === 'follow' ? <>
      <Row label="Trajetória"><Select aria-label="Trajetória rastreada" disabled={locked} value={track} onChange={e => setTrack(e.target.value)}
        options={[{ value: '', label: 'Selecionar rastreamento' }, ...paths.map(p => ({ value: p.id, label: `${p.label || p.id} · ${Math.round(p.coverage * 100)}%` }))]} /></Row>
      <Actions><Button size="sm" disabled={locked || tracking} onClick={pick}>{tracking ? 'Rastreando…' : 'Rastrear região no vídeo'}</Button></Actions>
    </> : <>
      <NumRow label="Início" value={start} spec={{ min: 0, max: clip.duration, step: 0.04, unit: 's', hardMin: 0, hardMax: clip.duration }} disabled={locked}
        onLive={setStart} onSend={setStart} />
      <NumRow label="Duração" value={duration ?? Math.min(selectedSaved?.duration ?? selectedMoves[move]?.duration ?? clip.duration, Math.max(0.04, clip.duration - start))}
        spec={{ min: 0.04, max: Math.max(0.04, clip.duration), step: 0.04, unit: 's', hardMin: 0.04, hardMax: Math.max(0.04, clip.duration) }} disabled={locked}
        onLive={setDuration} onSend={setDuration} />
      <Row label="Aceleração"><Select aria-label="Aceleração da câmera" disabled={locked} value={ease} onChange={e => setEase(e.target.value)}
        options={[{ value: '', label: 'Do movimento' }, ...rig.EASINGS.map(value => ({ value, label: CURVE_LABELS[value] || value }))]} /></Row>
    </>}
    <NumRow label="Intensidade" value={intensity} spec={{ min: 0, max: 100, unit: '%', reset: 100, hardMin: 0, hardMax: 100 }} disabled={locked} onLive={setIntensity} onSend={setIntensity} />
    {!clip.subject && !selectedSaved && <>
      <NumRow label="Alvo X" value={targetX} spec={{ min: 0, max: 100, unit: '%', reset: 50, hardMin: 0, hardMax: 100 }} disabled={locked} onLive={setTargetX} onSend={setTargetX} />
      <NumRow label="Alvo Y" value={targetY} spec={{ min: 0, max: 100, unit: '%', reset: 50, hardMin: 0, hardMax: 100 }} disabled={locked} onLive={setTargetY} onSend={setTargetY} />
    </>}
    <Actions>
      <Button size="sm" variant="primary" disabled={locked || (!selectedSaved && (clip.subject ? !bg : move === 'follow' && !track))} onClick={apply}>Aplicar movimento</Button>
      {animated && <Button size="sm" variant="ghost" disabled={locked}
        onClick={() => void commit({ type: 'setCamera', clipId: clip.id, camera: { reset: true } }, 'Remover movimento de câmera')}>Remover movimento</Button>}
    </Actions>
    <AnimRow clip={clip} prop="camera.panX" label="Pan X" disabled={locked} spec={{ min: -600, max: 600, hardMin: -20000, hardMax: 20000, unit: 'px' }} />
    <AnimRow clip={clip} prop="camera.panY" label="Pan Y" disabled={locked} spec={{ min: -400, max: 400, hardMin: -20000, hardMax: 20000, unit: 'px' }} />
    <AnimRow clip={clip} prop="camera.zoom" label="Zoom" disabled={locked} spec={{ min: 0.7, max: 2, step: 0.01, hardMin: 0.2, hardMax: 8 }} />
    <AnimRow clip={clip} prop="camera.roll" label="Rotação" disabled={locked} spec={{ min: -15, max: 15, step: 0.1, hardMin: -360, hardMax: 360, unit: '°' }} />
    <AnimRow clip={clip} prop="camera.blur" label="Desfoque" disabled={locked} spec={{ min: 0, max: 48, step: 0.5, hardMin: 0, hardMax: 48, unit: 'px' }} />
    {animated && <Row label="Preset">
      <Input aria-label="Nome do movimento salvo" placeholder="Nome do movimento" value={name} maxLength={90} style={{ minWidth: 0 }} onChange={e => setName(e.target.value)} />
      <Button size="sm" disabled={!name.trim()} onClick={() => void save()}>Salvar</Button>
    </Row>}
  </Section>;
}
