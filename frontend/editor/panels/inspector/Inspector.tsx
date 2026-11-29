// Inspetor (painel de propriedades) em React — ilha dona exclusiva do hospedeiro `.inspector`.
// Lê o clipe selecionado do store compartilhado (sem cópia da timeline) e edita pelos comandos canônicos.
// Re-renderização: seleção/timeline/mídia; `livechange` (arrastes no canvas e gestos locais); playhead SÓ com
// a reprodução parada e SÓ se o clipe tem keyframes (valores interpolados) — nunca a cada quadro de playback.
import { PinSection } from './PinSection';
import { FaceSection } from './FaceSection';
import { CompoundSection } from './CompoundSection';
import { useEffect, useRef, useState } from 'react';
import { Badge, EmptyState, IconButton, Spinner } from '../../ds/components';
import { state, subscribe, primaryClip, clipKind, select, type Clip } from 'legacy:store';
import { refreshLegacySlots } from 'legacy:inspector';
import { useEditorState } from '../../bridge/store';
import { useTick } from './edit';
import { LegacySlot } from './LegacySlot';
import { CompositionSection } from './CompositionSection';
import { ColorPanel } from './ColorPanel';
import { CameraSection } from './CameraSection';
import { OpticalFxSection } from './OpticalFxSection';
import { ProjectPanel } from './ProjectPanel';
import { TreatmentSection } from './TreatmentSection';
import { MotionSceneSection } from './MotionSceneSection';
import { MotionSection, LookSection, StabilizeSection } from './ProSections';
import {
  KIND_LABEL, TransformSection, CropSection, AudioSection, FadeSection, TransitionSection,
  AnimationSection, MaskSection, CutoutSection, ChromaSection, KeyframesSection, TextSections, AdjustmentSection, OriginSection, isLocked
} from './sections';

const KIND_TONE: Record<string, string> = { video: 'var(--cs-clip-video, #5b8def)', image: 'var(--cs-clip-image, #4fb3a9)', text: 'var(--cs-clip-text, #c792ea)', caption: 'var(--cs-clip-caption, #e3b341)', audio: 'var(--cs-clip-audio, #6cc070)', music: 'var(--cs-clip-music, #3fb6c6)', graphic: 'var(--cs-clip-graphic, #ef8f5b)', motion: 'var(--cs-clip-graphic, #ef8f5b)', adjustment: '#a78bfa' };

export function Inspector() {
  const view = useEditorState(['selection', 'timeline', 'project', 'medias'], s => ({
    clip: s.timeline ? primaryClip() : null,
    count: s.selection.size,
    revision: s.timeline?.revision || '',
    projectId: s.projectId
  }));
  const clip = view.clip;
  useTick(['livechange']);
  const animated = Boolean(clip && Object.values(clip.keyframes || {}).some(l => Array.isArray(l) && l.length));
  useTick(animated ? ['playhead', 'playstate'] : [], () => !state.playing);
  useEffect(() => subscribe('playhead', () => { if (!state.playing) refreshLegacySlots(); }), []);

  // aviso discreto quando a revisão veio de fora (agente MCP, outra janela)
  const [external, setExternal] = useState<{ by: string; summary: string } | null>(null);
  useEffect(() => subscribe('timeline-external', d => {
    const e = d as { updatedBy?: string; summary?: string };
    if (!e?.updatedBy || e.updatedBy === 'web-ui') return;
    setExternal({ by: e.updatedBy, summary: e.summary || '' });
  }), []);
  useEffect(() => { if (!external) return; const t = setTimeout(() => setExternal(null), 4000); return () => clearTimeout(t); }, [external]);

  // foco no texto (duplo clique em texto no canvas/timeline)
  useEffect(() => subscribe('focus-text', d => {
    const id = (d as { clipId?: string } | null)?.clipId;
    if (id && !state.selection.has(id)) select(id);
    setTimeout(() => { const ta = document.getElementById('insp-text') as HTMLTextAreaElement | null; if (ta) { ta.focus(); ta.select(); } }, 30);
  }), []);

  // rolagem: preservada enquanto o mesmo clipe está selecionado; volta ao topo ao trocar
  const body = useRef<HTMLDivElement>(null);
  const lastId = useRef<string | null>(null);
  useEffect(() => {
    const id = clip?.id || null;
    if (id !== lastId.current && body.current) body.current.scrollTop = 0;
    lastId.current = id;
  }, [clip?.id]);

  // abrindo um projeto (rota #/project/…): carregando, não "nenhum projeto"
  if (!view.projectId || !state.timeline) return <div className="cs-inspector">{location.hash.startsWith('#/project/')
    ? <div className="cs-loading" style={{ padding: 16 }}><Spinner /> Abrindo projeto…</div>
    : <EmptyState icon="sliders" title="Nenhum projeto aberto" />}</div>;
  const kind = clip ? clipKind(clip) : null;
  const locked = clip ? isLocked(clip) : false;
  return (
    <div className="cs-inspector" data-cs-keyscope="inspector">
      <header className="cs-inspector__head">
        {clip ? <>
          <span className="cs-inspector__swatch" style={{ background: KIND_TONE[kind!] || 'var(--cs-gray-8)' }} aria-hidden="true" />
          <b title={String(clip.label || clip.mediaName || '')}>{view.count > 1 ? `${view.count} clipes selecionados` : String(clip.label || clip.mediaName || 'Clipe')}</b>
          <Badge tone={clip.compositionId || clip.compound ? 'accent' : 'neutral'}>{clip.compositionId ? 'Composição' : clip.compound ? 'Composto' : (KIND_LABEL[kind!] || kind)}</Badge>
          {locked && <Badge tone="warn" title="A faixa deste clipe está bloqueada">bloqueado</Badge>}
          <IconButton icon="x" size="sm" label="Limpar seleção (mostrar projeto)" onClick={() => select(null)} />
        </> : <>
          <b>{state.project?.title || 'Projeto'}</b>
          <Badge>Projeto</Badge>
        </>}
      </header>
      {external && <div className="cs-inspector__external" role="status">Atualizado por {external.by === 'mcp-client' ? 'agente MCP' : external.by}{external.summary ? ` · ${external.summary}` : ''}</div>}
      <div className="cs-inspector__body" ref={body}>
        {clip ? <ClipPanel clip={clip} kind={kind!} locked={locked} revision={view.revision} /> : <ProjectPanel revision={view.revision} />}
      </div>
    </div>
  );
}

function ClipPanel({ clip, kind, locked, revision }: { clip: Clip; kind: string; locked: boolean; revision: string }) {
  const v = `${clip.id}:${revision}`;
  const depthLayer = clip.fx?.group ? <LegacySlot name="depth-layer" clip={clip} version={v} /> : null;
  const tracking = <PinSection key={`pin-${clip.id}`} clip={clip} locked={locked} />;
  const common = { clip, locked };
  if (kind === 'adjustment') return <>
    <AdjustmentSection {...common} />
    <FadeSection {...common} />
    <ColorPanel {...common} />
    <OpticalFxSection {...common} />
    <MaskSection {...common} />
    <KeyframesSection {...common} />
    <OriginSection clip={clip} kind={kind} />
  </>;
  if (kind === 'graphic') return <>
    {depthLayer}
    <LegacySlot name="graphic" clip={clip} version={v} />
    <TransformSection {...common} kind={kind} />
    <CameraSection key={clip.id} {...common} />
    <ColorPanel {...common} />
    <OpticalFxSection {...common} />
    <MotionSection {...common} />
    <KeyframesSection {...common} />
    {tracking}
    <OriginSection clip={clip} kind={kind} />
  </>;
  if (kind === 'motion') return <>
    {depthLayer}
    <MotionSceneSection key={clip.id} {...common} />
    <TransformSection {...common} kind={kind} />
    <OpticalFxSection {...common} />
    <MotionSection {...common} />
    <FadeSection {...common} />
    <KeyframesSection {...common} />
    <OriginSection clip={clip} kind={kind} />
  </>;
  if (kind === 'audio' || kind === 'music') return <>
    {depthLayer}
    <AudioSection {...common} kind={kind} />
    {kind === 'audio' && clip.mediaName && <TreatmentSection {...common} />}
    <LegacySlot name="speed" clip={clip} version={v} />
    <KeyframesSection {...common} />
    <OriginSection clip={clip} kind={kind} />
  </>;
  if (kind === 'text' || kind === 'caption') return <>
    {depthLayer}
    <TextSections {...common} kind={kind} />
    <TransformSection {...common} kind={kind} />
    {kind === 'text' && <MotionSection {...common} />}
    <AnimationSection {...common} />
    {kind === 'text' && <TransitionSection {...common} />}
    <OpticalFxSection {...common} />
    {kind === 'text' && <MaskSection {...common} />}
    <KeyframesSection {...common} />
    {tracking}
    <OriginSection clip={clip} kind={kind} />
  </>;
  const media = clip.mediaName ? state.medias.find(m => m.name === clip.mediaName) : null;
  // composto: a mídia é a mixagem de som; o que depende do arquivo de vídeo (estabilizar, velocidade, recorte,
  // rostos, profundidade) fica para os clipes de dentro
  const cmp = Boolean(clip.compound);
  const src = kind === 'video' && !cmp;
  return <>
    {depthLayer}
    {cmp && <CompoundSection key={`cmp-${clip.id}`} {...common} />}
    {clip.compositionId && <CompositionSection clip={clip} />}
    <TransformSection {...common} kind={kind} />
    <CameraSection key={clip.id} {...common} />
    <MotionSection {...common} />
    <CropSection {...common} />
    {src && clip.mediaName && <StabilizeSection {...common} />}
    {src && <LegacySlot name="speed" clip={clip} version={v} />}
    {src && <LegacySlot name="depth-source" clip={clip} version={v} />}
    {kind === 'video' && media?.audio !== false && <AudioSection {...common} kind={kind} />}
    <ColorPanel {...common} />
    {kind === 'video' && media?.audio !== false && clip.mediaName && <TreatmentSection {...common} />}
    {clip.mediaName && <LookSection {...common} />}
    <FadeSection {...common} />
    <TransitionSection {...common} />
    <AnimationSection {...common} />
    <OpticalFxSection {...common} />
    {(src || kind === 'image') && clip.mediaName && !clip.compositionId && <CutoutSection {...common} />}
    {(src || kind === 'image') && clip.mediaName && !clip.compositionId && <FaceSection key={`faces-${clip.id}`} {...common} />}
    <MaskSection {...common} />
    <ChromaSection {...common} />
    <KeyframesSection {...common} />
    {tracking}
    <OriginSection clip={clip} kind={kind} />
  </>;
}
