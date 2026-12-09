// Seções do Inspetor para clipes da timeline. Cada controle preserva o contrato do inspetor legado
// (mesmas operações, limites e unidades) — só a apresentação e a interação mudam.
import { useEffect, useState } from 'react';
import { TimbreMatchRow } from './TimbreMatch';
import { Section, Button, AsyncButton, IconButton, Badge } from '../../ds/components';
import {
  state, C, commit, subscribe, toast, api, reloadTimeline, localTime, setPlayhead, select, trackById, clipKind, mediaByName, type Clip
} from 'legacy:store';
import { startPick } from 'legacy:player';
import { pasteKeyframeAtPlayhead } from 'legacy:timeline';
import { AnimRow, PlainRow, NumRow, Row, SelectRow, Seg, ToggleRow, ColorRow, Actions, Note } from './controls';
import { liveRender, send, setClip, setClips, targetsOf, inSection, isMixedVal, isMixedNum, batchKey, batchSummary, num } from './edit';
import { FontPicker } from './FontPicker';
import { EasingButton } from './ProSections';
import { VOICE_FX, derivedSpec, cleanState } from 'legacy:clean-audio';
import { stemsJob, separateClip } from 'legacy:stems';
import { addonState, addonProgress, onAddons } from 'legacy:addons';
import { cutoutJob, toggleCutout } from 'legacy:cutout';

export const KIND_LABEL: Record<string, string> = { video: 'Vídeo', image: 'Imagem', text: 'Texto', caption: 'Legenda', audio: 'Áudio', music: 'Música', graphic: 'Gráfico', motion: 'Cena motion', adjustment: 'Camada de Ajuste' };
const TRANSITIONS: Array<[string, string]> = [['none', 'Corte seco'], ...(((window as any).CSCompositor?.TRANSITIONS || []) as Array<{ id: string; label: string }>).map(t => [t.id, t.label] as [string, string])];
const csList = (key: string) => ((((window as any).CSCompositor || {})[key] || []) as Array<{ id: string; label: string }>).map(a => [a.id, a.label] as [string, string]);
const ANIMS: Array<[string, string]> = [['none', 'Nenhuma'], ...csList('ANIMATIONS')];
const LOOPS: Array<[string, string]> = [['none', 'Nenhuma'], ...csList('LOOP_ANIMATIONS')];
// só em títulos: o texto entra (ou sai) por partes — o compositor desenha cada palavra ou letra com o próprio tempo
const TEXT_ANIMS: Array<[string, string]> = [['words', 'Palavra a palavra'], ['letters', 'Letra a letra'], ['typewriter', 'Máquina de escrever']];
const isUnitAnim = (t?: string) => TEXT_ANIMS.some(([id]) => id === t);
/** Duração inicial que deixa cada parte com tempo de ser lida. */
function unitAnimDuration(type: string, text?: string) {
  const t = String(text || '').trim();
  const words = t.split(/\s+/).filter(Boolean).length, chars = t.replace(/\s+/g, '').length;
  const v = type === 'words' ? words * 0.18 : type === 'letters' ? chars * 0.035 : chars * 0.055;
  return Math.round(Math.max(0.5, Math.min(type === 'typewriter' ? 6 : 3, v)) * 20) / 20;
}
const BLEND_LABEL: Record<string, string> = { normal: 'Normal', multiply: 'Multiplicar', screen: 'Tela', overlay: 'Sobrepor', darken: 'Escurecer', lighten: 'Clarear', 'color-dodge': 'Subexposição', 'color-burn': 'Superexposição', 'hard-light': 'Luz direta', 'soft-light': 'Luz suave', difference: 'Diferença', exclusion: 'Exclusão', hue: 'Matiz', saturation: 'Saturação', color: 'Cor', luminosity: 'Luminosidade', lighter: 'Adicionar' };
const FX_LABEL: Record<string, string> = { blur: 'Desfoque', grayscale: 'P&B', sepia: 'Sépia', invert: 'Inverter', hue: 'Matiz', vignette: 'Vinheta' };
const LAYOUTS: Array<[string, string]> = [['', 'Aplicar enquadramento…'], ['full', 'Tela cheia'], ['pip-bottom-right', 'PiP inferior direito'], ['pip-bottom-left', 'PiP inferior esquerdo'], ['pip-top-right', 'PiP superior direito'], ['pip-top-left', 'PiP superior esquerdo'], ['split-left', 'Metade esquerda'], ['split-right', 'Metade direita'], ['split-top', 'Metade superior'], ['split-bottom', 'Metade inferior']];
const POLYGONS: Record<string, number[][]> = {
  'Triângulo': [[0, -0.5], [0.5, 0.5], [-0.5, 0.5]],
  'Losango': [[0, -0.5], [0.5, 0], [0, 0.5], [-0.5, 0]],
  'Hexágono': [[-0.25, -0.5], [0.25, -0.5], [0.5, 0], [0.25, 0.5], [-0.25, 0.5], [-0.5, 0]],
  'Estrela': Array.from({ length: 10 }, (_, i) => { const r = i % 2 ? 0.2 : 0.5; const a = (i * Math.PI) / 5 - Math.PI / 2; return [+(Math.cos(a) * r).toFixed(3), +(Math.sin(a) * r).toFixed(3)]; }),
  'Seta': [[-0.5, -0.2], [0.1, -0.2], [0.1, -0.5], [0.5, 0], [0.1, 0.5], [0.1, 0.2], [-0.5, 0.2]]
};
export const PROP_LABELS: Record<string, string> = {
  x: 'Posição X', y: 'Posição Y', scale: 'Escala', rotation: 'Rotação', opacity: 'Opacidade', volume: 'Volume',
  'mask.x': 'Máscara X', 'mask.y': 'Máscara Y', 'mask.w': 'Máscara Larg.', 'mask.h': 'Máscara Alt.', 'mask.feather': 'Suavização',
  'adjustment.intensity': 'Intensidade (Ajuste)',
  'camera.panX': 'Câmera · Pan X', 'camera.panY': 'Câmera · Pan Y', 'camera.zoom': 'Câmera · Zoom',
  'camera.roll': 'Câmera · Rotação', 'camera.blur': 'Câmera · Desfoque',
  depth: 'Profundidade 2.5D', tiltX: 'Inclinação X', tiltY: 'Inclinação Y'
};
const PROP_STEP: Record<string, number> = { scale: 0.01, opacity: 0.01, volume: 0.01, rotation: 0.5, 'mask.x': 0.01, 'mask.y': 0.01, 'mask.w': 0.01, 'mask.h': 0.01, 'mask.feather': 1, 'adjustment.intensity': 1, 'camera.zoom': 0.01, 'camera.roll': 0.1, 'camera.blur': 0.5 };

function formatPropLabel(prop: string) {
  if (PROP_LABELS[prop]) return PROP_LABELS[prop];
  if (prop.startsWith('color.')) return `Cor · ${prop.slice(6)}`;
  if (prop.startsWith('fx.')) return `FX · ${prop.slice(3)}`;
  if (prop.startsWith('camera.')) return `Câmera · ${prop.slice(7)}`;
  if (prop.startsWith('depth.')) return `2.5D · ${prop.slice(6)}`;
  return prop;
}

/** Mídia em pé num projeto deitado (ou o contrário), ainda no ajuste padrão: sobram barras pretas. */
export function barsOf(clip: Clip, W: number, H: number): 'tall' | 'wide' | null {
  const src = clip.mediaName ? mediaByName(clip.mediaName) : null;
  const mw = Number(src?.width) || 0, mh = Number(src?.height) || 0;
  const tall = mh > mw * 1.2 && W > H * 1.2, wide = mw > mh * 1.2 && H > W * 1.2;
  if (!mw || !(tall || wide)) return null;
  if (clip.fill || String(clip.transform?.fit || 'contain') !== 'contain' || Math.abs(Number(clip.transform?.scale ?? 1) - 1) >= 0.01 || clip.keyframes?.scale?.length) return null;
  return tall ? 'tall' : 'wide';
}

/* ---------- Transformação / posição / escala / rotação / opacidade ---------- */
export function TransformSection({ clip, clips, kind, locked }: { clip: Clip; clips?: Clip[]; kind: string; locked: boolean }) {
  const targets = targetsOf(clip, clips, inSection('transform'));
  const multi = targets.length > 1;
  const mediaTargets = targets.filter(inSection('media'));
  const W = state.timeline!.settings.width, H = state.timeline!.settings.height;
  const isMedia = kind === 'video' || kind === 'image';
  const animated = !multi && ['x', 'y', 'scale', 'rotation', 'opacity'].some(p => clip.keyframes?.[p]?.length);
  const barsKind = !multi && isMedia ? barsOf(clip, W, H) : null;
  const bars = Boolean(barsKind), tall = barsKind === 'tall';
  const fitMixed = mediaTargets.length > 1 && isMixedVal(mediaTargets, c => String(c.transform?.fit || 'contain'));
  return (
    <Section id="insp-transform" title="Transformação" badge={multi ? <Badge tone="info" title={`Aplicando a ${targets.length} clipes selecionados`}>{targets.length} clipes</Badge> : animated ? <Badge tone="accent" title="Possui keyframes">animado</Badge> : undefined}
      actions={<IconButton icon="reset" size="sm" label={multi ? `Redefinir transformação (${targets.length} clipes)` : 'Redefinir transformação'} disabled={locked}
        onClick={() => commit(targets.flatMap(c => [{ type: 'clearKeyframes', clipId: c.id, properties: ['x', 'y', 'scale', 'rotation'] }, { type: 'setClip', clipId: c.id, transform: { x: 0, y: 0, scale: 1, rotation: 0 } }]), batchSummary('Redefinir transformação', targets))} />}>
      {bars && <Note tone="warn">{tall ? 'Vídeo em pé: sobram barras dos lados.' : 'Vídeo deitado: sobram barras em cima e embaixo.'} <button type="button" className="cs-link" disabled={locked} title="Amplia até cobrir o quadro; o que passar das bordas é cortado" onClick={() => void setClip(clip, { transform: { fit: 'cover' } }, 'Preencher o quadro')}>Preencher o quadro</button> · <button type="button" className="cs-link" disabled={locked} title="Mostra o vídeo inteiro e põe o próprio vídeo desfocado no lugar das barras" onClick={() => void setClip(clip, { fill: true }, 'Fundo desfocado')}>Fundo desfocado</button></Note>}
      {isMedia && <SelectRow label="Enquadrar" value="" options={LAYOUTS} disabled={locked} onChange={v => { if (v) void commit(mediaTargets.map(c => ({ type: 'applyLayout', clipId: c.id, layout: v })), batchSummary('Enquadramento', mediaTargets)); }} />}
      <div className="cs-group-label">Posição</div>
      <AnimRow clip={clip} clips={targets} prop="x" label="X" disabled={locked} spec={{ min: -W, max: W, step: 1, unit: 'px', reset: 0 }} />
      <AnimRow clip={clip} clips={targets} prop="y" label="Y" disabled={locked} spec={{ min: -H, max: H, step: 1, unit: 'px', reset: 0 }} />
      <div className="cs-group-label">Escala e rotação</div>
      <AnimRow clip={clip} clips={targets} prop="scale" label="Escala" disabled={locked} spec={{ min: 0.05, max: 4, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0.01, hardMax: 20 }} />
      <AnimRow clip={clip} clips={targets} prop="rotation" label="Rotação" disabled={locked} spec={{ min: -180, max: 180, step: 0.5, digits: 1, unit: '°', reset: 0 }} />
      <div className="cs-group-label">Opacidade</div>
      <AnimRow clip={clip} clips={targets} prop="opacity" label="Opacidade" disabled={locked} spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 1 }} />
      {isMedia && <>
        <div className="cs-group-label">Aparência</div>
        <Row label="Ajuste"><Seg label="Ajuste do quadro" value={fitMixed ? '' : String(clip.transform?.fit || 'contain')} options={[['contain', 'Conter'], ['cover', 'Preencher'], ['fill', 'Esticar']]} onPick={v => void setClips(mediaTargets, { transform: { fit: v } }, 'Ajuste de quadro')} /></Row>
        <ToggleRow label="Fundo desfocado" hint="Onde a imagem não cobre o formato, o próprio vídeo desfocado no lugar das barras" checked={Boolean(clip.fill)} disabled={locked}
          mixed={mediaTargets.length > 1 && isMixedVal(mediaTargets, c => Boolean(c.fill))}
          onChange={v => void setClips(mediaTargets, { fill: v ? true : null }, v ? 'Fundo desfocado' : 'Sem fundo desfocado')} />
        <PlainRow clip={clip} clips={mediaTargets} sec="video" k="radius" label="Cantos" disabled={locked} spec={{ min: 0, max: 200, step: 1, unit: 'px', reset: 0, hardMin: 0 }} />
        <PlainRow clip={clip} clips={mediaTargets} sec="video" k="borderWidth" label="Borda" disabled={locked} spec={{ min: 0, max: 40, step: 1, unit: 'px', reset: 0, hardMin: 0 }} />
        <PlainRow clip={clip} clips={mediaTargets} sec="video" k="shadow" label="Sombra" disabled={locked} spec={{ min: 0, max: 100, step: 1, unit: 'px', reset: 0, hardMin: 0 }} />
      </>}
    </Section>
  );
}

/* ---------- Enquadramento: recorte ---------- */
export function CropSection({ clip, clips, locked }: { clip: Clip; clips?: Clip[]; locked: boolean }) {
  const targets = targetsOf(clip, clips, inSection('media'));
  const used = ['cropTop', 'cropBottom', 'cropLeft', 'cropRight'].some(k => Number(clip.transform?.[k]));
  const c = (label: string, k: string) => <PlainRow clip={clip} clips={targets} sec="transform" k={k} label={label} disabled={locked} spec={{ min: 0, max: 0.9, step: 0.005, scale: 100, digits: 1, unit: '%', reset: 0, hardMin: 0, hardMax: 0.95 }} />;
  return (
    <Section id="insp-crop" title="Recorte" defaultOpen={used} badge={targets.length > 1 ? <Badge tone="info">{targets.length} clipes</Badge> : undefined}>
      {c('Topo', 'cropTop')}{c('Base', 'cropBottom')}{c('Esquerda', 'cropLeft')}{c('Direita', 'cropRight')}
    </Section>
  );
}

/* ---------- Áudio ---------- */
/** Efeitos de voz em chips; o arquivo com o efeito é gerado no servidor e o preview troca quando fica pronto. */
function VoiceFxRow({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => subscribe('clean-audio', () => setTick(t => t + 1)), []);
  const cur = String(clip.audio?.fx || '');
  const st = cur && clip.mediaName ? cleanState(clip.mediaName, derivedSpec(clip.audio)) : null;
  const stText = !st || st.status === 'ready' ? '' : st.status === 'failed' ? 'falhou' : `preparando${st.progress ? ` ${Math.round(st.progress * 100)}%` : '…'}`;
  return (
    <div className="vfx">
      <div className="vfx-head"><span>Efeito de voz</span>{st && <span className="vfx-state" data-status={st.status} title={st.status === 'failed' ? st.error || '' : ''}>{stText}</span>}</div>
      <div className="vfx-chips">
        {([['', 'Nenhum'], ...VOICE_FX] as Array<[string, string]>).map(([id, label]) => (
          <button key={id || 'none'} type="button" className={'vfx-chip' + (cur === id ? ' on' : '')} aria-pressed={cur === id} disabled={locked}
            onClick={() => { if (cur !== id) void commit({ type: 'setAudio', clipId: clip.id, fx: id || null }, id ? `Voz: ${label}` : 'Sem efeito de voz'); }}>{label}</button>
        ))}
      </div>
    </div>
  );
}

/** Separar voz e música (recurso opcional): a escolha atual fica marcada; "Original" desfaz. */
const STEM_CHOICES: Array<['voice' | 'music' | 'both' | 'original', string]> = [['voice', 'Só a voz'], ['music', 'Só a música'], ['both', 'As duas'], ['original', 'Original']];
function StemsRow({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => { const a = subscribe('stems', () => setTick(t => t + 1)); const b = onAddons(() => setTick(t => t + 1)); return () => { a(); b(); }; }, []);
  const stemOf = (clip as any).stemOf as { mediaName: string; part: string } | undefined;
  const source = stemOf?.mediaName || clip.mediaName || '';
  const job = stemsJob(source);
  const addon = addonState('stems');
  const prog = addonProgress(addon);
  const cur = stemOf ? stemOf.part : 'original';
  const status = job ? `separando ${Math.round((job.progress || 0) * 100)}%` : prog ? `instalando ${prog.pct.toFixed(0)}%` : '';
  return (
    <div className="vfx">
      <div className="vfx-head"><span>Separar voz e música</span>{status && <span className="vfx-state" data-status="rendering">{status}</span>}</div>
      <div className="vfx-chips">
        {STEM_CHOICES.filter(([id]) => id !== 'original' || stemOf).map(([id, label]) => (
          <button key={id} type="button" className={'vfx-chip' + (cur === id && id !== 'both' ? ' on' : '')} aria-pressed={cur === id} disabled={locked || Boolean(job) || Boolean(prog)}
            onClick={() => { if (cur !== id) void separateClip(clip, id); }}>{label}</button>
        ))}
      </div>
    </div>
  );
}

/** Ajustar a música ao vídeo: o final da música cai no fim do vídeo (corta ou repete compassos). */
function MusicFitRow({ clip, locked }: { clip: Clip; locked: boolean }) {
  const fitted = Boolean((clip as any).musicFit);
  const run = async () => {
    try {
      const r = await api(`/projects/${state.projectId}/music/fit`, { json: { clipId: clip.id } }) as { mode: string; join?: { repeats?: number; from: number; to: number } | null; skipped?: number };
      await reloadTimeline(true);
      const span = r.join ? Math.abs(r.join.to - r.join.from) : 0;
      toast(r.mode === 'cut' ? `A música termina com o vídeo · ${Math.round(span)} s saíram do meio` : r.mode === 'loop' ? `A música termina com o vídeo · ${Math.round(span)} s repetidos${(r.join?.repeats || 1) > 1 ? ` ${r.join!.repeats}×` : ''}` : 'A música já termina com o vídeo');
    } catch (err) { toast((err as Error).message || 'Não deu para ajustar a música', true); }
  };
  return (
    <Row label="Duração">
      <AsyncButton size="sm" icon="fit" disabled={locked} onRun={run} title="Corta ou repete compassos onde o som combina, para o final da música cair no fim do vídeo">
        {fitted ? 'Reajustar ao vídeo' : 'Ajustar ao vídeo'}
      </AsyncButton>
    </Row>
  );
}

/** Clipe com som próprio: áudio, música ou vídeo cuja mídia tem trilha de áudio (os alvos da seção de áudio). */
export const hasSound = (c: Clip) => {
  const k = clipKind(c);
  if (k === 'audio' || k === 'music') return true;
  if (k !== 'video') return false;
  const m = c.mediaName ? state.medias.find(x => x.name === c.mediaName) : null;
  return m?.audio !== false;
};
/** Clipe de áudio ligado que leva o som de um vídeo (J/L-cut, multicam): o vídeo fica mudo de propósito. */
const linkedAudioOf = (c: Clip) => {
  const id = (c as any).linkedAudioId as string | undefined;
  return id ? (state.timeline?.clips || []).find(x => x.id === id) || null : null;
};

export function AudioSection({ clip, clips, kind, locked }: { clip: Clip; clips?: Clip[]; kind: string; locked: boolean }) {
  const targets = targetsOf(clip, clips, hasSound);
  const multi = targets.length > 1;
  const muted = multi ? targets.every(c => Boolean(c.audio?.muted)) : Boolean(clip.audio?.muted);
  const linked = !multi && kind === 'video' ? linkedAudioOf(clip) : null;
  const detachedClip = linked || (!multi && kind === 'video' && muted
    ? (state.timeline?.clips || []).find(c => c.id !== clip.id && c.mediaName && c.mediaName === clip.mediaName && trackById(c.trackId)?.type === 'audio' && !c.audio?.muted && Math.abs(c.start - clip.start) < 0.25) || null
    : null);
  // som num clipe de áudio ligado: reativar o som do vídeo tocaria o mesmo áudio duas vezes
  const unmutable = targets.filter(c => !linkedAudioOf(c));
  const toggleTargets = muted ? unmutable : targets;
  // o J/L-cut separa o áudio e silencia o vídeo: os controles do corte continuam valendo nesse estado
  const jl = !multi && kind === 'video' && (!muted || Boolean(linked));
  const audioOff = locked || muted;
  const maxFade = Math.min(10, ...targets.map(c => c.duration));
  // no lote cada clipe recebe no máximo a própria duração (o campo aceita até a do clipe mais longo)
  const fadeCap = (c: Clip) => c.duration;
  const hardFade = Math.max(...targets.map(fadeCap));
  return (
    <Section id="insp-audio" title={kind === 'video' ? 'Áudio do clipe' : 'Áudio'}
      badge={multi ? <Badge tone="info">{targets.length} clipes</Badge> : undefined}
      actions={<IconButton icon={muted ? 'mute' : 'vol'} size="sm" active={muted} label={muted && linked ? 'Som em outra faixa' : muted ? 'Ativar som' : 'Silenciar clipe'} disabled={locked || !toggleTargets.length}
        onClick={() => void setClips(toggleTargets, { audio: { muted: !muted } }, muted ? 'Ativar som' : 'Silenciar clipe')} />}>
      {muted && (
        <Note tone="warn">
          {detachedClip
            ? 'O som deste vídeo está em outra faixa.'
            : multi
              ? 'Os clipes selecionados estão silenciados. Reative o som para ajustar volume e fades.'
              : 'Este clipe está silenciado. Reative o som para ajustar volume e efeitos.'}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
            {detachedClip && <Button size="sm" variant="primary" onClick={() => select(detachedClip.id)}>Ir para o áudio</Button>}
            {unmutable.length > 0 && <Button size="sm" disabled={locked} onClick={() => void setClips(unmutable, { audio: { muted: false } }, 'Ativar som')}>Ativar som</Button>}
          </div>
        </Note>
      )}
      <AnimRow clip={clip} clips={targets} prop="volume" label="Volume" disabled={audioOff} spec={{ min: 0, max: 2, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 4 }} />
      <PlainRow clip={clip} clips={targets} sec="audio" k="pan" label="Balanço" disabled={audioOff} spec={{ min: -1, max: 1, step: 0.05, digits: 2, reset: 0, hardMin: -1, hardMax: 1 }} />
      <PlainRow clip={clip} clips={targets} sec="audio" k="fadeIn" label="Fade in" disabled={audioOff} cap={fadeCap} spec={{ min: 0, max: maxFade, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax: hardFade }} />
      <PlainRow clip={clip} clips={targets} sec="audio" k="fadeOut" label="Fade out" disabled={audioOff} cap={fadeCap} spec={{ min: 0, max: maxFade, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax: hardFade }} />
      {jl && <SelectRow label="Corte J/L" value="" disabled={locked} options={[['', 'Escolher…'], ['J', 'J-cut · entrada antecipada'], ['L', 'L-cut · saída prolongada'], ['NONE', 'Realinhar']]}
        onChange={v => { if (v) void commit({ type: 'jlCut', clipId: clip.id, mode: v, offset: 0.4 }, `${v}-cut 0,4s`); }} />}
      {jl && clip.jlCut && (
        <NumRow label="Sobreposição" value={clip.jlCut.offset} disabled={locked} spec={{ min: 0.04, max: 3, step: 0.01, digits: 2, unit: 's', hardMin: 0.04, hardMax: 3 }}
          onLive={() => {}} onSend={(v, final) => send(`${clip.id}:jl`, { type: 'jlCut', clipId: clip.id, mode: clip.jlCut!.mode, offset: v }, 'Sobreposição de áudio', final)} />
      )}
      <ToggleRow label="Preservar pitch" checked={clip.audio?.preservePitch !== false} disabled={audioOff}
        mixed={multi && isMixedVal(targets, c => c.audio?.preservePitch !== false)}
        onChange={v => void commit(targets.map(c => ({ type: 'setAudio', clipId: c.id, preservePitch: v })), batchSummary('Preservar pitch', targets))} />
      {!multi && kind === 'audio' && <ToggleRow label="Repetir até o fim da produção" checked={Boolean(clip.audio?.fitToVideo)} disabled={audioOff}
        onChange={v => void commit({ type: 'setAudio', clipId: clip.id, fitToVideo: v, loop: v }, 'Trilha até o fim')} />}
      {!multi && (kind === 'audio' || kind === 'music') && clip.mediaName && !clip.freeze && <MusicFitRow clip={clip} locked={audioOff} />}
      {!multi && clip.freeze && <ToggleRow label="Manter áudio durante quadro congelado" checked={Boolean(clip.audio?.playDuringFreeze)} disabled={locked}
        onChange={v => void commit({ type: 'setAudio', clipId: clip.id, playDuringFreeze: v }, 'Áudio no quadro congelado')} />}
      {!multi && (kind === 'audio' || kind === 'video' || kind === 'music') && !muted && clip.mediaName && !clip.freeze && <VoiceFxRow clip={clip} locked={audioOff} />}
      {!multi && (kind === 'audio' || kind === 'video' || kind === 'music') && !muted && clip.mediaName && !clip.freeze && <StemsRow clip={clip} locked={audioOff} />}
      {!multi && (kind === 'audio' || kind === 'video') && !muted && <TimbreMatchRow clip={clip} locked={audioOff} />}
    </Section>
  );
}

/* ---------- Aparência: cor ---------- */
export function ColorSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const used = Object.values(clip.color || {}).some(v => v);
  const c = (label: string, k: string) => <PlainRow clip={clip} sec="color" k={k} label={label} disabled={locked} spec={{ min: -100, max: 100, step: 1, reset: 0, hardMin: -100, hardMax: 100 }} />;
  return (
    <Section id="insp-color" title="Cor" defaultOpen={used}
      actions={<IconButton icon="reset" size="sm" label="Redefinir cor" disabled={locked || !used}
        onClick={() => void setClip(clip, { color: { exposure: 0, brightness: 0, contrast: 0, saturation: 0, temperature: 0 } }, 'Redefinir cor')} />}>
      {c('Exposição', 'exposure')}{c('Brilho', 'brightness')}{c('Contraste', 'contrast')}{c('Saturação', 'saturation')}{c('Temperatura', 'temperature')}
    </Section>
  );
}

/* ---------- Timing: fades, transição e animação ---------- */
export function FadeSection({ clip, clips, locked }: { clip: Clip; clips?: Clip[]; locked: boolean }) {
  const targets = targetsOf(clip, clips, inSection('fade'));
  const max = Math.min(5, ...targets.map(c => c.duration));
  // no lote cada clipe recebe no máximo a própria duração (o campo aceita até a do clipe mais longo)
  const cap = (c: Clip) => c.duration;
  const hardMax = Math.max(...targets.map(cap));
  return (
    <Section id="insp-fades" title="Fade de vídeo" defaultOpen={Boolean(clip.video?.fadeIn || clip.video?.fadeOut)}
      badge={targets.length > 1 ? <Badge tone="info">{targets.length} clipes</Badge> : undefined}>
      <PlainRow clip={clip} clips={targets} sec="video" k="fadeIn" label="Fade in" disabled={locked} cap={cap} spec={{ min: 0, max, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax }} />
      <PlainRow clip={clip} clips={targets} sec="video" k="fadeOut" label="Fade out" disabled={locked} cap={cap} spec={{ min: 0, max, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax }} />
    </Section>
  );
}

export function TransitionSection({ clip, clips, locked }: { clip: Clip; clips?: Clip[]; locked: boolean }) {
  const targets = targetsOf(clip, clips, inSection('transition'));
  const tr = clip.transitionIn || { type: 'none', duration: 0.5 };
  const mixedType = isMixedVal(targets, c => c.transitionIn?.type || 'none');
  const apply = (type: string, duration: number) => type === 'none'
    ? commit(targets.map(c => ({ type: 'removeTransition', clipId: c.id })), batchSummary('Corte seco', targets))
    : commit(targets.map(c => ({ type: 'addTransition', clipId: c.id, transitionType: type, duration: Math.min(duration, c.duration) })), batchSummary('Transição', targets));
  const active = Boolean(tr.type && tr.type !== 'none') && !mixedType;
  return (
    <Section id="insp-transition" title="Transição de entrada" defaultOpen={active || mixedType}
      badge={targets.length > 1 ? <Badge tone="info">{targets.length} clipes</Badge> : undefined}>
      <SelectRow label="Tipo" value={tr.type || 'none'} mixed={mixedType} disabled={locked} options={TRANSITIONS} onChange={v => void apply(v, tr.duration || 0.5)} />
      {active && <NumRow label="Duração" value={clip.transitionIn?.duration || 0.5} disabled={locked}
        mixed={isMixedNum(targets, c => c.transitionIn?.duration || 0.5)}
        spec={{ min: 0.1, max: 2, step: 0.05, digits: 2, unit: 's', hardMin: 0.04, hardMax: Math.max(0.1, clip.duration) }}
        onLive={() => {}} onSend={(v, final) => send(batchKey(targets, 'trans'), targets.map(c => ({ type: 'addTransition', clipId: c.id, transitionType: tr.type, duration: Math.min(v, c.duration) })), batchSummary('Duração da transição', targets), final)} />}
    </Section>
  );
}

export function AnimationSection({ clip, clips, locked }: { clip: Clip; clips?: Clip[]; locked: boolean }) {
  const targets = targetsOf(clip, clips, inSection('animation'));
  const isText = targets.every(c => c.type === 'text');
  const side = (key: 'in' | 'out', label: string) => {
    const a = clip.animation?.[key] || { type: 'none', duration: 0.5 };
    const mixedType = isMixedVal(targets, c => c.animation?.[key]?.type || 'none');
    const sendSide = (patch: Record<string, unknown>) => commit(
      targets.map(c => {
        const prev = c.animation?.[key] || { type: 'none', duration: 0.5 };
        const nextPatch = isUnitAnim(patch.type as string) && targets.length > 1
          ? { ...patch, duration: unitAnimDuration(String(patch.type), c.text) }
          : patch;
        return { type: 'setClip', clipId: c.id, animation: { ...(c.animation || {}), [key]: { ...prev, ...nextPatch } } };
      }),
      batchSummary('Animação', targets)
    );
    return (
      <div key={key}>
        <SelectRow label={label} value={a.type || 'none'} mixed={mixedType} disabled={locked} options={isText ? [...ANIMS, ...TEXT_ANIMS] : ANIMS}
          onChange={v => void sendSide(isUnitAnim(v) ? { type: v, duration: unitAnimDuration(v, clip.text) } : { type: v })} />
        {!mixedType && a.type && a.type !== 'none' && <NumRow label="Duração" value={a.duration || 0.5} disabled={locked}
          mixed={isMixedNum(targets, c => c.animation?.[key]?.duration || 0.5)}
          spec={{ min: 0.1, max: isUnitAnim(a.type) ? 6 : 3, step: 0.05, digits: 2, unit: 's', hardMin: 0.04, hardMax: clip.duration }}
          onLive={v => {
            for (const c of targets) c.animation = { ...(c.animation || {}), [key]: { ...(c.animation?.[key] || a), duration: targets.length > 1 ? Math.min(v, c.duration) : v } };
            liveRender(clip);
          }}
          onSend={(_v, final) => send(batchKey(targets, `anim.${key}`), targets.map(c => ({ type: 'setClip', clipId: c.id, animation: c.animation })), batchSummary('Animação', targets), final)} />}
      </div>
    );
  };
  const loop = clip.animation?.loop || { type: 'none', speed: 1, duration: 0 };
  const mixedLoop = isMixedVal(targets, c => c.animation?.loop?.type || 'none');
  const setLoop = (patch: Record<string, unknown>) => commit(
    targets.map(c => ({ type: 'setClip', clipId: c.id, animation: { ...(c.animation || {}), loop: { ...(c.animation?.loop || { type: 'none', speed: 1, duration: 0 }), ...patch } } })),
    batchSummary('Animação contínua', targets)
  );
  return (
    <Section id="insp-animation" title="Animação" defaultOpen={true}
      badge={targets.length > 1 ? <Badge tone="info">{targets.length} clipes</Badge> : undefined}>
      {side('in', 'Entrada')}{side('out', 'Saída')}
      <SelectRow label="Contínua" value={loop.type || 'none'} mixed={mixedLoop} disabled={locked} options={LOOPS} onChange={v => void setLoop({ type: v })} />
      {!mixedLoop && loop.type && loop.type !== 'none' && <NumRow label="Velocidade" value={loop.speed || 1} disabled={locked}
        mixed={isMixedNum(targets, c => c.animation?.loop?.speed || 1)}
        spec={{ min: 0.1, max: 4, step: 0.05, digits: 2, unit: '×', hardMin: 0.1, hardMax: 8 }}
        onLive={v => {
          for (const c of targets) c.animation = { ...(c.animation || {}), loop: { ...(c.animation?.loop || loop), speed: v } };
          liveRender(clip);
        }}
        onSend={(_v, final) => send(batchKey(targets, 'anim.loop'), targets.map(c => ({ type: 'setClip', clipId: c.id, animation: c.animation })), batchSummary('Animação contínua', targets), final)} />}
    </Section>
  );
}

/* ---------- Efeitos: mesclagem e filtros ---------- */
export function EffectsSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const fx = clip.effects || [];
  const sendFx = (list: typeof fx, final: boolean) => {
    clip.effects = list; liveRender(clip);
    send(`${clip.id}:fx`, { type: 'setEffects', clipId: clip.id, effects: list }, 'Efeitos', final);
  };
  const available = C.EFFECT_TYPES.filter(t => !fx.some(f => f.type === t));
  return (
    <Section id="insp-effects" title="Mesclagem e efeitos" defaultOpen={fx.length > 0 || Boolean(clip.blendMode && clip.blendMode !== 'normal')}
      badge={fx.length ? <Badge>{fx.length}</Badge> : undefined}>
      <SelectRow label="Mesclagem" value={clip.blendMode || 'normal'} options={C.BLEND_MODES.map(m => [m, BLEND_LABEL[m] || m])}
        onChange={v => void commit({ type: 'setBlend', clipId: clip.id, blendMode: v }, 'Modo de mesclagem')} />
      {fx.map((f, i) => (
        <div key={f.type} className="cs-fxrow">
          <input type="checkbox" aria-label={`Ativar ${FX_LABEL[f.type] || f.type}`} checked={f.enabled !== false} disabled={locked}
            onChange={e => sendFx(fx.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)), true)} />
          <div className="cs-fxrow__body">
            <NumRow label={FX_LABEL[f.type] || f.type} value={f.amount} disabled={locked} spec={{ min: 0, max: 100, step: 1, hardMin: 0, hardMax: 100 }}
              onLive={v => { clip.effects = fx.map((x, j) => (j === i ? { ...x, amount: v } : x)); liveRender(clip); }}
              onSend={(_v, final) => sendFx(clip.effects || fx, final)} />
          </div>
          <IconButton icon="x" size="sm" label={`Remover ${FX_LABEL[f.type] || f.type}`} disabled={locked} onClick={() => sendFx(fx.filter((_, j) => j !== i), true)} />
        </div>
      ))}
      {available.length > 0 && <SelectRow label="Adicionar" value="" options={[['', 'Efeito…'], ...available.map(t => [t, FX_LABEL[t] || t] as [string, string])]}
        onChange={v => { if (v) sendFx([...fx, { type: v, amount: v === 'blur' ? 25 : 70, enabled: true }], true); }} />}
    </Section>
  );
}

/* ---------- Máscara ---------- */
export function MaskSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const m = clip.mask;
  const setMask = (patch: unknown, summary = 'Máscara') => commit({ type: 'setMask', clipId: clip.id, mask: patch }, summary);
  const types: Array<[string, string]> = [['none', 'Sem máscara'], ['rect', 'Retângulo'], ['rounded', 'Arredondado'], ['ellipse', 'Elipse'], ...Object.keys(POLYGONS).map(k => [`poly:${k}`, k] as [string, string])];
  const cur = !m ? 'none' : m.type === 'polygon' ? `poly:${Object.keys(POLYGONS).find(k => JSON.stringify(POLYGONS[k]) === JSON.stringify(m.points)) || ''}` : m.type;
  const opts = m && m.type === 'polygon' && !types.some(t => t[0] === cur) ? [...types, [cur, 'Personalizada'] as [string, string]] : types;
  return (
    <Section id="insp-mask" title="Máscara" defaultOpen={Boolean(m)}>
      <SelectRow label="Forma" value={cur} options={opts} onChange={v => {
        if (v === 'none') return void commit({ type: 'setMask', clipId: clip.id, mask: null }, 'Remover máscara');
        if (v.startsWith('poly:')) return void setMask({ ...(m || { x: 0, y: 0, w: 0.7, h: 0.7 }), type: 'polygon', points: POLYGONS[v.slice(5)] });
        void setMask({ ...(m || { x: 0, y: 0, w: 0.6, h: 0.6 }), type: v });
      }} />
      {m && <>
        <AnimRow clip={clip} prop="mask.x" label="Centro X" disabled={locked} spec={{ min: -0.6, max: 0.6, step: 0.005, scale: 100, digits: 1, unit: '%', reset: 0 }} />
        <AnimRow clip={clip} prop="mask.y" label="Centro Y" disabled={locked} spec={{ min: -0.6, max: 0.6, step: 0.005, scale: 100, digits: 1, unit: '%', reset: 0 }} />
        <AnimRow clip={clip} prop="mask.w" label="Largura" disabled={locked} spec={{ min: 0.02, max: 1.5, step: 0.005, scale: 100, digits: 1, unit: '%', hardMin: 0.01 }} />
        <AnimRow clip={clip} prop="mask.h" label="Altura" disabled={locked} spec={{ min: 0.02, max: 1.5, step: 0.005, scale: 100, digits: 1, unit: '%', hardMin: 0.01 }} />
        <AnimRow clip={clip} prop="mask.feather" label="Suavização" disabled={locked} spec={{ min: 0, max: 200, step: 1, unit: 'px', hardMin: 0 }} />
        <NumRow label="Rotação" value={m.rotation || 0} disabled={locked} spec={{ min: -180, max: 180, step: 1, unit: '°', reset: 0 }}
          onLive={v => { if (clip.mask) { clip.mask.rotation = v; liveRender(clip); } }}
          onSend={(_v, final) => send(`${clip.id}:mask.rot`, { type: 'setMask', clipId: clip.id, mask: { ...clip.mask } }, 'Máscara', final)} />
        <ToggleRow label="Inverter" checked={Boolean(m.invert)} disabled={locked} onChange={v => void setMask({ ...clip.mask, invert: v })} />
        <ToggleRow label="Máscara ativa" checked={m.enabled !== false} disabled={locked} onChange={v => void setMask({ ...clip.mask, enabled: v })} />
      </>}
    </Section>
  );
}

/* ---------- Chroma key ---------- */
/** Remover o fundo de qualquer objeto (recurso opcional). O que está embaixo do clipe aparece onde era fundo. */
export function CutoutSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => { const a = subscribe('cutout', () => setTick(t => t + 1)); const b = onAddons(() => setTick(t => t + 1)); return () => { a(); b(); }; }, []);
  const done = Boolean((clip as any).cutoutOf);
  const job = cutoutJob(clip.id);
  const prog = addonProgress(addonState('cutout'));
  const left = job && job.estimate > 0 ? Math.max(0, Math.round(job.estimate * (1 - (job.progress || 0)))) : 0;
  const status = job ? `${done ? 'voltando' : 'recortando'} ${Math.round((job.progress || 0) * 100)}%${left > 20 ? ` · ~${left >= 90 ? `${Math.round(left / 60)} min` : `${left} s`}` : ''}` : prog ? `instalando ${prog.pct.toFixed(0)}%` : '';
  return (
    <Section id="insp-cutout" title="Fundo" defaultOpen={done || Boolean(job)}>
      <div className="vfx">
        <div className="vfx-head"><span>{done ? 'Sem fundo' : 'Remover o fundo'}</span>{status && <span className="vfx-state" data-status="rendering">{status}</span>}</div>
        <div className="vfx-chips">
          <button type="button" className={'vfx-chip' + (done ? ' on' : '')} aria-pressed={done} disabled={locked || Boolean(job) || Boolean(prog) || done}
            title="Recorta pessoa, produto ou objeto em destaque; o que está embaixo aparece no lugar do fundo" onClick={() => void toggleCutout(clip)}>Remover fundo</button>
          {done && <button type="button" className="vfx-chip" disabled={locked || Boolean(job)} onClick={() => void toggleCutout(clip)}>Fundo original</button>}
        </div>
      </div>
    </Section>
  );
}

export function ChromaSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const ck = clip.chromaKey;
  const sendCk = (patch: Record<string, unknown>, final: boolean) => {
    clip.chromaKey = { enabled: true, color: '#00ff00', tolerance: 40, softness: 20, spill: 50, ...(clip.chromaKey || {}), ...patch } as Clip['chromaKey'];
    liveRender(clip);
    send(`${clip.id}:chroma`, { type: 'setChromaKey', clipId: clip.id, chromaKey: clip.chromaKey }, 'Chroma key', final);
  };
  const c = (label: string, k: 'tolerance' | 'softness' | 'spill') => (
    <NumRow label={label} value={Number(ck?.[k] ?? 0)} disabled={locked} spec={{ min: 0, max: 100, step: 1, hardMin: 0, hardMax: 100 }}
      onLive={v => { if (clip.chromaKey) { (clip.chromaKey as any)[k] = v; liveRender(clip); } }}
      onSend={(v, final) => sendCk({ [k]: v }, final)} />
  );
  return (
    <Section id="insp-chroma" title="Chroma key" defaultOpen={Boolean(ck)}
      actions={ck ? <Button size="sm" variant="ghost" disabled={locked} onClick={() => void commit({ type: 'setChromaKey', clipId: clip.id, chromaKey: null }, 'Remover chroma key')}>Limpar</Button> : undefined}>
      <ToggleRow label="Remover cor de fundo" checked={Boolean(ck?.enabled)} disabled={locked} onChange={v => sendCk({ enabled: v }, true)} />
      {ck && <>
        <ColorRow label="Cor-chave" value={ck.color} onLive={v => { if (clip.chromaKey) { clip.chromaKey.color = v; liveRender(clip); } }} onCommit={v => sendCk({ color: v }, true)} />
        <Actions>
          <Button size="sm" icon="picker" disabled={locked} onClick={() => {
            if (clip.chromaKey) clip.chromaKey.enabled = false; // mostra a cor original para a coleta
            startPick('color', 'Clique na cor que deve ficar transparente', (hex: string) => sendCk({ color: hex, enabled: true }, true));
          }}>Conta-gotas</Button>
        </Actions>
        {c('Tolerância', 'tolerance')}{c('Suavidade', 'softness')}{c('Anti-spill', 'spill')}
      </>}
    </Section>
  );
}

/* ---------- Keyframes (tabela) ---------- */
export function KeyframesSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const entries: Array<{ prop: string; idx: number; k: { t: number; v: number; e?: string } }> = [];
  for (const [prop, list] of Object.entries(clip.keyframes || {})) if (Array.isArray(list)) list.forEach((k, idx) => entries.push({ prop, idx, k }));
  entries.sort((a, b) => a.k.t - b.k.t || a.prop.localeCompare(b.prop));
  const lt = localTime(clip);
  return (
    <Section id="insp-keyframes" title="Keyframes" defaultOpen={false} badge={entries.length ? <Badge tone="accent">{entries.length}</Badge> : undefined}
      actions={entries.length ? <Button size="sm" variant="ghost" disabled={locked} onClick={() => void commit({ type: 'clearKeyframes', clipId: clip.id }, 'Limpar keyframes')}>Limpar</Button> : undefined}>
      <Actions>
        <Button size="sm" disabled={!state.kfClipboard || locked} title={state.kfClipboard ? `Colar ${formatPropLabel(state.kfClipboard.prop)} no playhead` : 'Nenhum keyframe copiado'}
          onClick={() => pasteKeyframeAtPlayhead()}>Colar no playhead</Button>
      </Actions>
      {!entries.length ? <Note>Sem keyframes. Use o losango ◇ ao lado de uma propriedade para animar a partir do playhead.</Note> : (
        <div className="cs-kftable" role="table" aria-label="Keyframes do clipe">
          <div className="cs-kftable__head" role="row"><span role="columnheader">Propriedade</span><span role="columnheader">Tempo</span><span role="columnheader">Valor</span><span role="columnheader">Interp.</span><span /></div>
          {entries.map(({ prop, idx, k }) => {
            const at = Math.abs(lt - k.t) < 0.025;
            const sel = state.activeKf?.clipId === clip.id && state.activeKf?.prop === prop && Math.abs(state.activeKf.t - k.t) < 0.025;
            return (
              <div key={`${prop}:${idx}:${k.t}`} role="row" className={`cs-kftable__row${at ? ' is-at' : ''}${sel ? ' is-sel' : ''}`}>
                <button type="button" className="cs-kftable__prop" title="Ir para este keyframe" onClick={() => { state.activeKf = { clipId: clip.id, prop, t: k.t }; setPlayhead(clip.start + k.t); }}>{formatPropLabel(prop)}</button>
                <KfNumber label="Tempo no clipe" value={num(k.t, 2)} step={0.01} min={0} max={clip.duration} disabled={locked}
                  onCommit={v => void commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, newT: v }, 'Mover keyframe')} />
                <KfNumber label="Valor" value={num(k.v, 2)} step={PROP_STEP[prop] || 1} disabled={locked}
                  onCommit={v => void commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, value: v }, 'Editar keyframe')} />
                <EasingButton value={k.e || 'linear'} disabled={locked} onPick={e => void commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, easing: e }, 'Interpolação do keyframe')} />
                <span className="cs-kftable__actions">
                  <IconButton icon="copy" size="sm" label="Copiar keyframe" onClick={() => { state.activeKf = { clipId: clip.id, prop, t: k.t }; state.kfClipboard = { prop, v: k.v, e: k.e || 'linear' }; state.lastCopyKind = 'kf'; toast(`Keyframe ${formatPropLabel(prop)} copiado`); }} />
                  <IconButton icon="x" size="sm" label="Remover keyframe" disabled={locked} onClick={() => void commit({ type: 'removeKeyframe', clipId: clip.id, property: prop, index: idx }, 'Remover keyframe')} />
                </span>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}
function KfNumber({ label, value, onCommit, min = -Infinity, max = Infinity, step, disabled }: { label: string; value: number; onCommit: (v: number) => void; min?: number; max?: number; step: number; disabled?: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => { setDraft(null); }, [value]);
  const done = () => { if (draft === null) return; const n = Number(draft.replace(',', '.')); setDraft(null); if (Number.isFinite(n)) onCommit(Math.min(max, Math.max(min, n))); };
  return <input className="cs-kftable__num" aria-label={label} inputMode="decimal" disabled={disabled} value={draft ?? String(value)} step={step}
    onChange={e => setDraft(e.target.value)} onBlur={done} onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setDraft(null); (e.target as HTMLInputElement).blur(); } }} />;
}

/* ---------- Texto e tipografia ---------- */
export function TextSections({ clip, clips, kind, locked }: { clip: Clip; clips?: Clip[]; kind: string; locked: boolean }) {
  const targets = targetsOf(clip, clips, c => c.type === 'text' || c.type === 'caption');
  const multi = targets.length > 1;
  const s = clip.style || {};
  const styleLive = (k: string, v: unknown) => {
    for (const c of targets) c.style = { ...(c.style || {}), [k]: v };
    liveRender(clip);
  };
  const styleSet = (k: string, v: unknown, final = true) => {
    styleLive(k, v);
    send(batchKey(targets, `style.${k}`), targets.map(c => ({ type: 'setClip', clipId: c.id, style: { [k]: v } })), batchSummary('Estilo do texto', targets), final);
  };
  const styleNumOf = (c: Clip, k: string, def: number) => {
    const raw = c.style?.[k];
    return raw !== undefined && raw !== null && Number.isFinite(Number(raw)) ? Number(raw) : def;
  };
  const sNum = (label: string, k: string, spec: Parameters<typeof NumRow>[0]['spec'], def = 0) => {
    const val = styleNumOf(clip, k, def);
    const mixed = multi && isMixedNum(targets, c => styleNumOf(c, k, def));
    return (
      <NumRow label={label} value={val} spec={spec} disabled={locked} mixed={mixed}
        onLive={v => styleLive(k, v)} onSend={(v, final) => styleSet(k, v, final)} />
    );
  };
  const defLineHeight = kind === 'caption' ? 1.18 : 1.22;
  const defMaxWidth = kind === 'caption' ? 0.86 : 0.9;
  const defFontSize = kind === 'caption' ? 50 : 64;
  const fontMixed = multi && isMixedVal(targets, c => String(c.style?.fontFamily || ''));
  const presetMixed = multi && isMixedVal(targets, c => String(c.style?.preset || ''));
  const alignMixed = multi && isMixedVal(targets, c => String(c.style?.align || 'center'));
  const toggles = ['bold', 'italic', 'uppercase'].filter(k => s[k]);
  const togglesMixed = multi ? ['bold', 'italic', 'uppercase'].filter(k => isMixedVal(targets, c => Boolean(c.style?.[k]))) : undefined;
  const sColor = (label: string, k: string, def: string) => (
    <ColorRow label={label} value={s[k] || def} mixed={multi && isMixedVal(targets, c => String(c.style?.[k] || def).toLowerCase())}
      onLive={v => styleLive(k, v)} onCommit={v => styleSet(k, v)} />
  );
  const batchBadge = multi ? <Badge tone="info">{targets.length} clipes</Badge> : undefined;
  return (
    <>
      <Section id="insp-text" title={kind === 'caption' ? 'Legenda' : 'Texto e tipografia'}
        badge={batchBadge}>
        {multi
          ? <Note>Editando estilo de {targets.length} {kind === 'caption' ? 'legendas' : 'textos'} de uma vez. Para alterar as palavras, selecione um clipe por vez.</Note>
          : <TextDraft clip={clip} disabled={locked} />}
        <SelectRow label="Predefinição" value={s.preset || ''} mixed={presetMixed} disabled={locked} options={[['', '—'], ...Object.entries(C.TEXT_PRESETS).map(([k, p]) => [k, p.label] as [string, string])]}
          onChange={v => { if (v) void setClips(targets, { style: { ...C.TEXT_PRESETS[v].style, preset: v }, animation: C.TEXT_PRESETS[v].animation || undefined }, 'Predefinição de texto'); }} />
        <Row label="Fonte">
          <FontPicker value={String(s.fontFamily || '')} mixed={fontMixed} disabled={locked} onChange={v => styleSet('fontFamily', v)} />
        </Row>
        {sNum('Tamanho', 'fontSize', { min: 12, max: 300, step: 1, unit: 'px', hardMin: 8, hardMax: 400, reset: defFontSize }, defFontSize)}
        <Row label="Estilo"><Seg multi label="Estilo do texto" value={toggles} mixed={togglesMixed} options={[['bold', 'B', 'Negrito'], ['italic', 'I', 'Itálico'], ['uppercase', 'AA', 'Maiúsculas']]} onPick={k => styleSet(k, !s[k])} /></Row>
        {sColor('Cor', 'color', '#ffffff')}
        <Row label="Alinhar"><Seg label="Alinhamento" value={alignMixed ? '' : (s.align || 'center')} options={[['left', 'Esq.'], ['center', 'Centro'], ['right', 'Dir.']]} onPick={v => styleSet('align', v)} /></Row>
        {sNum('Espaçamento', 'letterSpacing', { min: -5, max: 40, step: 0.5, digits: 1, unit: 'px', reset: 0 }, 0)}
        {sNum('Entrelinha', 'lineHeight', { min: 0.8, max: 2.5, step: 0.05, digits: 2, hardMin: 0.5, hardMax: 4, reset: defLineHeight }, defLineHeight)}
        {sNum('Largura máx.', 'maxWidth', { min: 0.1, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', hardMin: 0.05, hardMax: 1, reset: defMaxWidth }, defMaxWidth)}
        {kind === 'caption' && <Actions><Button size="sm" variant="primary" disabled={locked} onClick={() => void commit({ type: 'styleAllCaptions', style: clip.style, transform: { x: clip.transform.x, y: clip.transform.y, scale: clip.transform.scale }, animation: clip.animation }, 'Estilo aplicado a todas as legendas')}>Aplicar a todas as legendas</Button></Actions>}
      </Section>
      <Section id="insp-textbg" title="Fundo e contorno" defaultOpen={Boolean(s.bgOpacity || s.strokeWidth)} badge={batchBadge}>
        {sColor('Fundo', 'bgColor', '#000000')}
        {sNum('Opac. fundo', 'bgOpacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', hardMin: 0, hardMax: 1 })}
        {sNum('Margem', 'bgPadding', { min: 0, max: 80, step: 1, unit: 'px', hardMin: 0 })}
        {sNum('Raio', 'bgRadius', { min: 0, max: 80, step: 1, unit: 'px', hardMin: 0 })}
        {sColor('Contorno', 'strokeColor', '#000000')}
        {sNum('Espessura', 'strokeWidth', { min: 0, max: 20, step: 0.5, digits: 1, unit: 'px', hardMin: 0 })}
        <ToggleRow label="Barra lateral" checked={Boolean(s.accentBar)} disabled={locked} mixed={multi && isMixedVal(targets, c => Boolean(c.style?.accentBar))} onChange={v => styleSet('accentBar', v)} />
        {s.accentBar && sColor('Cor da barra', 'accentColor', '#eeb879')}
      </Section>
      <Section id="insp-textshadow" title="Sombra do texto" defaultOpen={Boolean(s.shadowOpacity)} badge={batchBadge}>
        {sColor('Cor', 'shadowColor', '#000000')}
        {sNum('Opacidade', 'shadowOpacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', hardMin: 0, hardMax: 1 })}
        {sNum('Desfoque', 'shadowBlur', { min: 0, max: 60, step: 1, unit: 'px', hardMin: 0 })}
        {sNum('Desloc. X', 'shadowX', { min: -40, max: 40, step: 1, unit: 'px' })}
        {sNum('Desloc. Y', 'shadowY', { min: -40, max: 40, step: 1, unit: 'px' })}
      </Section>
    </>
  );
}

/**
 * Texto do clipe com rascunho local. Mudança externa (MCP) enquanto o usuário digita não sobrescreve o
 * rascunho: o campo mostra o aviso e deixa o usuário escolher. Conflito resolvido por revisão — o envio usa
 * a fila com expectedRevision; se a timeline mudou antes, o store recarrega e avisa (409).
 */
function TextDraft({ clip, disabled }: { clip: Clip; disabled?: boolean }) {
  const external = String(clip.text ?? '');
  const [draft, setDraft] = useState<string | null>(null);
  const [base, setBase] = useState(external);
  useEffect(() => { if (draft === null) setBase(external); }, [external, draft]);
  const conflict = draft !== null && external !== base && external !== draft;
  return (
    <div className="cs-textdraft">
      <textarea id="insp-text" className="cs-textarea" aria-label="Texto do clipe" placeholder="Digite o texto" rows={3} disabled={disabled}
        value={draft ?? external}
        onFocus={() => setBase(external)}
        onChange={e => { const v = e.target.value; setDraft(v); clip.text = v; liveRender(clip); send(`${clip.id}:text`, { type: 'setClip', clipId: clip.id, text: v }, 'Editar texto', false); }}
        onBlur={() => setDraft(null)}
        onKeyDown={e => { if (e.key === 'Escape') (e.target as HTMLTextAreaElement).blur(); }} />
      {conflict && (
        <Note tone="warn">
          O agente alterou este texto enquanto você digitava. <button type="button" className="cs-link" onMouseDown={e => e.preventDefault()} onClick={() => { setDraft(null); setBase(external); }}>Usar versão externa</button>
        </Note>
      )}
    </div>
  );
}

/* ---------- Metadados e origem ---------- */
export function OriginSection({ clip, kind }: { clip: Clip; kind: string }) {
  const track = trackById(clip.trackId);
  const media = clip.mediaName ? state.medias.find(m => m.name === clip.mediaName) : null;
  const synthetic = Boolean((clip as any).synthetic || (media as any)?.synthetic || /^(tts|creative|matte)_/i.test(String(clip.mediaName || '')));
  const rows: Array<[string, string]> = [
    ['Tipo', KIND_LABEL[kind] || kind],
    ['Faixa', track?.name || clip.trackId],
    ['Início', `${num(clip.start, 3)} s`],
    ['Duração', `${num(clip.duration, 3)} s`],
    ...(clip.mediaName ? [['Fonte', media?.displayName || clip.mediaName] as [string, string]] : []),
    ...(media?.width ? [['Resolução', `${media.width}×${media.height}`] as [string, string]] : []),
    ...(clip.compositionId ? [['Composição', String(clip.compositionId)] as [string, string]] : []),
    ...(clip.component ? [['Componente', String(clip.component)] as [string, string]] : []),
    ...((clip as any).createdBy ? [['Criado por', String((clip as any).createdBy)] as [string, string]] : [])
  ];
  return (
    <Section id="insp-origin" title="Metadados e origem" defaultOpen={false} badge={synthetic ? <Badge tone="info" title="Mídia gerada por IA ou sintética">IA</Badge> : undefined}>
      <dl className="cs-meta">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd title={v}>{v}</dd></div>)}</dl>
      {synthetic && <Note>Mídia sintética (narração IA, composição ou matte gerado). A origem e a revisão ficam registradas no projeto.</Note>}
    </Section>
  );
}

/* ---------- Camada de Ajuste (intensidade & estado) ---------- */
export function AdjustmentSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  return (
    <Section id="insp-adjustment" title="Camada de ajuste"
      badge={clip.disabled ? <Badge tone="warn">desativada</Badge> : undefined}>
      <ToggleRow label="Camada ativa" checked={!clip.disabled} disabled={locked}
        onChange={v => void commit({ type: 'setAdjustment', clipId: clip.id, disabled: !v }, v ? 'Ativar camada de ajuste' : 'Desativar camada de ajuste')} />
      <AnimRow clip={clip} prop="adjustment.intensity" label="Intensidade" disabled={locked || Boolean(clip.disabled)}
        spec={{ min: 0, max: 100, step: 1, unit: '%', hardMin: 0, hardMax: 100, reset: 100 }} />
      <Note>Afeta todas as faixas visuais posicionadas abaixo desta camada durante seu intervalo na timeline.</Note>
    </Section>
  );
}

export const isLocked = (clip: Clip) => Boolean(trackById(clip.trackId)?.locked);
export { clipKind, api, reloadTimeline };
