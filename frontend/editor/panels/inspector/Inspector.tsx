// Inspetor (painel de propriedades) em React — ilha dona exclusiva do hospedeiro `.inspector`.
// Lê o clipe selecionado do store compartilhado (sem cópia da timeline) e edita pelos comandos canônicos.
// Re-renderização: seleção/timeline/mídia; `livechange` (arrastes no canvas e gestos locais); playhead SÓ com
// a reprodução parada e SÓ se o clipe tem keyframes (valores interpolados) — nunca a cada quadro de playback.
import { PinSection } from './PinSection';
import { FaceSection } from './FaceSection';
import { RegionBlurSection } from './RegionBlurSection';
import { ObjectMaskSection } from './ObjectMaskSection';
import { CompoundSection } from './CompoundSection';
import { MulticamSection } from './MulticamSection';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { TabbedSections, type Entry, type TabId } from './InspectorTabs';
import { Badge, EmptyState, IconButton, Spinner } from '../../ds/components';
import { state, subscribe, primaryClip, selectedClips, clipKind, select, type Clip } from 'legacy:store';
import { refreshLegacySlots } from 'legacy:inspector';
import { useEditorState } from '../../bridge/store';
import { useTick, inSection } from './edit';
import { LegacySlot } from './LegacySlot';
import { CompositionSection } from './CompositionSection';
import { ColorPanel } from './ColorPanel';
import { CameraSection } from './CameraSection';
import { ReframeSection } from './ReframeSection';
import { ScreenPolishSection, screenPresets } from './ScreenPolishSection';
import { OpticalFxSection } from './OpticalFxSection';
import { ProjectPanel } from './ProjectPanel';
import { TreatmentSection } from './TreatmentSection';
import { MotionSceneSection } from './MotionSceneSection';
import { MotionSection, LookSection, StabilizeSection } from './ProSections';
import {
  KIND_LABEL, TransformSection, CropSection, AudioSection, FadeSection, TransitionSection,
  AnimationSection, MaskSection, CutoutSection, ChromaSection, KeyframesSection, TextSections, AdjustmentSection, OriginSection, isLocked, hasSound
} from './sections';

const KIND_TONE: Record<string, string> = { video: 'var(--cs-clip-video, #5b8def)', image: 'var(--cs-clip-image, #4fb3a9)', text: 'var(--cs-clip-text, #c792ea)', caption: 'var(--cs-clip-caption, #e3b341)', audio: 'var(--cs-clip-audio, #6cc070)', music: 'var(--cs-clip-music, #3fb6c6)', graphic: 'var(--cs-clip-graphic, #ef8f5b)', motion: 'var(--cs-clip-graphic, #ef8f5b)', adjustment: '#a78bfa' };

export function Inspector() {
  const view = useEditorState(['selection', 'timeline', 'project', 'medias'], s => ({
    clip: s.timeline ? primaryClip() : null,
    selKey: [...s.selection].join(','),
    count: s.selection.size,
    revision: s.timeline?.revision || '',
    projectId: s.projectId
  }));
  const clip = view.clip;
  const clips = clip && state.timeline ? selectedClips() : [];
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
    const e = d as { clipId?: string; handled?: boolean } | null;
    const id = e?.clipId;
    if (id && !state.selection.has(id)) select(id);
    // o monitor assume a edição quando o texto está no quadro (campo preso ao texto)
    setTimeout(() => { if (e?.handled) return; const ta = document.getElementById('insp-text') as HTMLTextAreaElement | null; if (ta) { ta.focus(); ta.select(); } }, 30);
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
      {clip && clips.length > 1 && <div className="cs-inspector__batch" role="status"><span>{batchNote(clip, clips, locked)}</span></div>}
      <div className="cs-inspector__body" ref={body}>
        {clip ? <ClipPanel clip={clip} clips={clips} kind={kind!} locked={locked} revision={view.revision} /> : <ProjectPanel revision={view.revision} />}
      </div>
    </div>
  );
}

/**
 * Uma linha sobre o lote: só as seções que de fato gravam em todos os clipes (as que mostram o selo "N clipes");
 * as outras editam só o clipe principal. Vale a mesma regra das seções: o principal precisa ser do tipo e é
 * preciso haver 2+ clipes desbloqueados desse tipo.
 */
function batchNote(clip: Clip, clips: Clip[], locked: boolean): string {
  if (locked) return 'Clipe principal em faixa bloqueada: nada é editado.';
  const open = clips.filter(c => !isLocked(c));
  const many = (pred: (c: Clip) => boolean) => pred(clip) && open.filter(pred).length > 1;
  const media = many(inSection('media'));
  const parts = [
    many(inSection('text')) && 'estilo de texto',
    many(inSection('transform')) && 'transformação',
    media && screenPresets().length > 0 && 'acabamento de tela',
    media && 'recorte',
    many(hasSound) && 'áudio',
    many(inSection('color')) && 'cor',
    many(inSection('fade')) && 'fades',
    many(inSection('transition')) && 'transição',
    many(inSection('animation')) && 'animação'
  ].filter(Boolean) as string[];
  if (!parts.length) return 'Os ajustes editam só o clipe principal.';
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} e ${parts[parts.length - 1]}` : parts[0];
  return `Em lote: ${list}. O resto edita só o clipe principal.`;
}

function ClipPanel({ clip, clips, kind, locked, revision }: { clip: Clip; clips: Clip[]; kind: string; locked: boolean; revision: string }) {
  const v = `${clip.id}:${revision}`;
  const common = { clip, clips, locked };
  // cada seção declara a aba onde mora e as palavras pelas quais a busca a encontra
  const e = (tab: TabId, words: string, node: ReactNode): Entry | null => (node ? { tab, words, node } : null);
  const depthLayer = clip.fx?.group ? e('fx', 'profundidade camada efeito 2.5D', <LegacySlot name="depth-layer" clip={clip} version={v} />) : null;
  const tracking = e('anim', 'tracking fixar seguir objeto rastrear pin', <PinSection key={`pin-${clip.id}`} clip={clip} locked={locked} />);
  const transform = e('main', 'transformação posição escala rotação opacidade tamanho enquadramento', <TransformSection {...common} kind={kind} />);
  const camera = e('main', 'câmera pan zoom movimento ken burns', <CameraSection key={clip.id} {...common} />);
  const motion = e('anim', 'movimento curva suavização easing motion blur', <MotionSection {...common} />);
  const fade = e('anim', 'fade de vídeo entrada saída esmaecer', <FadeSection {...common} />);
  const transition = e('anim', 'transição de entrada dissolver deslizar cortina zoom flash', <TransitionSection {...common} />);
  const animation = e('anim', 'animação entrada saída palavra letra máquina de escrever', <AnimationSection {...common} />);
  const keyframes = e('anim', 'keyframes quadros-chave animar', <KeyframesSection {...common} />);
  const color = e('color', 'cor exposição contraste saturação temperatura lift gamma gain LUT igualar scopes curvas RGB HSL matiz luminância', <ColorPanel {...common} />);
  const optical = e('fx', 'efeitos desfoque blur brilho glow granulação vinheta aberração mesclagem', <OpticalFxSection {...common} />);
  const mask = e('fx', 'máscara forma recorte suavização polígono', <MaskSection {...common} />);
  const origin = e('main', 'origem arquivo mídia trocar substituir', <OriginSection clip={clip} kind={kind} />);
  const speed = e('speed', 'velocidade rampa câmera lenta acelerar inverter congelar reverso', <LegacySlot name="speed" clip={clip} version={v} />);

  if (kind === 'adjustment') return <TabbedSections kind={kind} entries={[
    e('main', 'camada de ajuste intensidade', <AdjustmentSection {...common} />), fade, color, optical, mask, keyframes, origin
  ]} />;
  if (kind === 'graphic') return <TabbedSections kind={kind} entries={[
    depthLayer, e('main', 'gráfico dados texto cores', <LegacySlot name="graphic" clip={clip} version={v} />),
    transform, camera, color, optical, motion, keyframes, tracking, origin
  ]} />;
  if (kind === 'motion') return <TabbedSections kind={kind} entries={[
    depthLayer, e('main', 'cena motion camadas elementos', <MotionSceneSection key={clip.id} {...common} />),
    transform, optical, motion, fade, keyframes, origin
  ]} />;
  if (kind === 'audio' || kind === 'music') return <TabbedSections kind={kind} entries={[
    depthLayer, e('main', 'áudio volume fade pan mudo loop', <AudioSection {...common} kind={kind} />),
    kind === 'audio' && clip.mediaName ? e('main', 'tratamento voz ruído eco reverberação dereverb de-reverb sala studio sound limpar efeito de voz', <TreatmentSection {...common} />) : null,
    speed, keyframes, origin
  ]} />;
  if (kind === 'text' || kind === 'caption') return <TabbedSections kind={kind} entries={[
    depthLayer, e('main', 'texto legenda fonte tamanho cor alinhar espaçamento fundo contorno sombra predefinição estilo', <TextSections {...common} kind={kind} />),
    transform, kind === 'text' ? motion : null, animation, kind === 'text' ? transition : null, optical, kind === 'text' ? mask : null, keyframes, tracking, origin
  ]} />;
  const media = clip.mediaName ? state.medias.find(m => m.name === clip.mediaName) : null;
  // composto: a mídia é a mixagem de som; o que depende do arquivo de vídeo (estabilizar, velocidade, recorte,
  // rostos, profundidade) fica para os clipes de dentro
  const cmp = Boolean(clip.compound);
  const src = kind === 'video' && !cmp;
  const sound = kind === 'video' && media?.audio !== false;
  const file = (src || kind === 'image') && Boolean(clip.mediaName) && !clip.compositionId;
  return <TabbedSections kind={kind} entries={[
    depthLayer,
    cmp ? e('main', 'composto clipes dentro desfazer', <CompoundSection key={`cmp-${clip.id}`} {...common} />) : null,
    (clip as any).multicam ? e('main', 'multicam câmera ângulo som sincronia trocar', <MulticamSection key={`mc-${clip.id}`} {...common} />) : null,
    clip.compositionId ? e('main', 'composição cena', <CompositionSection clip={clip} />) : null,
    transform, camera, motion,
    e('main', 'acabamento de tela screen studio moldura fundo gradiente papel de parede cantos sombra apresentação', <ScreenPolishSection {...common} />),
    e('main', 'recorte cortar bordas crop', <CropSection {...common} />),
    src && clip.mediaName ? e('main', 'reenquadramento automático auto reframe vertical 9:16 seguir sujeito enquadrar', <ReframeSection key={`rf-${clip.id}`} clip={clip} locked={locked} />) : null,
    src && clip.mediaName ? e('main', 'estabilizar tremor', <StabilizeSection {...common} />) : null,
    src ? speed : null,
    src ? e('fx', 'profundidade 2.5D paralaxe apresentador', <LegacySlot name="depth-source" clip={clip} version={v} />) : null,
    sound ? e('audio', 'áudio volume fade pan mudo igualar som timbre microfone', <AudioSection {...common} kind={kind} />) : null,
    file && src && !(clip as any).multicam ? e('color', 'limpeza de imagem ruído granulado grão tremulação flicker piscando faixas de cor banding', <LegacySlot name="image-clean" clip={clip} version={v} />) : null,
    color,
    sound && clip.mediaName && !clip.audio?.muted && !(clip as any).linkedAudioId ? e('audio', 'tratamento voz ruído eco reverberação dereverb de-reverb sala studio sound limpar efeito de voz separar música', <TreatmentSection {...common} />) : null,
    clip.mediaName ? e('color', 'look filtro LUT estilo de cor', <LookSection {...common} />) : null,
    fade, transition, animation, optical,
    file ? e('fx', 'recorte de fundo remover fundo', <CutoutSection {...common} />) : null,
    file ? e('fx', 'rostos desfocar rosto privacidade', <FaceSection key={`faces-${clip.id}`} {...common} />) : null,
    file && (clip as any).regionBlur ? e('fx', 'legenda da gravação legenda do vídeo legenda gravada faixa desfocada cobrir', <RegionBlurSection key={`region-${clip.id}`} {...common} />) : null,
    file ? e('fx', 'objeto máscara de objeto seguir isolar separar fundo desfocar fundo', <ObjectMaskSection key={`object-${clip.id}`} {...common} />) : null,
    mask,
    e('fx', 'chroma key fundo verde', <ChromaSection {...common} />),
    keyframes, tracking, origin
  ]} />;
}
