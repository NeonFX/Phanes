// Seções do Inspetor para clipes da timeline. Cada controle preserva o contrato do inspetor legado
// (mesmas operações, limites e unidades) — só a apresentação e a interação mudam.
import { useEffect, useState } from 'react';
import { TimbreMatchRow } from './TimbreMatch';
import { Section, Button, AsyncButton, IconButton, Badge } from '../../ds/components';
import {
  state, C, commit, emit, subscribe, toast, api, reloadTimeline, localTime, setPlayhead, trackById, clipKind, type Clip
} from 'legacy:store';
import { startPick, requestRender } from 'legacy:player';
import { pasteKeyframeAtPlayhead } from 'legacy:timeline';
import { AnimRow, PlainRow, NumRow, Row, SelectRow, Seg, ToggleRow, ColorRow, Actions, Note } from './controls';
import { liveRender, send, setClip, num } from './edit';
import '../studio-sound.css';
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

/* ---------- Transformação / posição / escala / rotação / opacidade ---------- */
export function TransformSection({ clip, kind, locked }: { clip: Clip; kind: string; locked: boolean }) {
  const W = state.timeline!.settings.width, H = state.timeline!.settings.height;
  const isMedia = kind === 'video' || kind === 'image';
  const animated = ['x', 'y', 'scale', 'rotation', 'opacity'].some(p => clip.keyframes?.[p]?.length);
  return (
    <Section id="insp-transform" title="Transformação" badge={animated ? <Badge tone="accent" title="Possui keyframes">animado</Badge> : undefined}
      actions={<IconButton icon="reset" size="sm" label="Redefinir transformação" disabled={locked}
        onClick={() => commit([{ type: 'clearKeyframes', clipId: clip.id, properties: ['x', 'y', 'scale', 'rotation'] }, { type: 'setClip', clipId: clip.id, transform: { x: 0, y: 0, scale: 1, rotation: 0 } }], 'Redefinir transformação')} />}>
      {isMedia && <SelectRow label="Enquadrar" value="" options={LAYOUTS} onChange={v => { if (v) void commit({ type: 'applyLayout', clipId: clip.id, layout: v }, 'Enquadramento'); }} />}
      <div className="cs-group-label">Posição</div>
      <AnimRow clip={clip} prop="x" label="X" disabled={locked} spec={{ min: -W, max: W, step: 1, unit: 'px', reset: 0 }} />
      <AnimRow clip={clip} prop="y" label="Y" disabled={locked} spec={{ min: -H, max: H, step: 1, unit: 'px', reset: 0 }} />
      <div className="cs-group-label">Escala e rotação</div>
      <AnimRow clip={clip} prop="scale" label="Escala" disabled={locked} spec={{ min: 0.05, max: 4, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0.01, hardMax: 20 }} />
      <AnimRow clip={clip} prop="rotation" label="Rotação" disabled={locked} spec={{ min: -180, max: 180, step: 0.5, digits: 1, unit: '°', reset: 0 }} />
      <div className="cs-group-label">Opacidade</div>
      <AnimRow clip={clip} prop="opacity" label="Opacidade" disabled={locked} spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 1 }} />
      {isMedia && <>
        <div className="cs-group-label">Aparência</div>
        <Row label="Ajuste"><Seg label="Ajuste do quadro" value={String(clip.transform?.fit || 'contain')} options={[['contain', 'Conter'], ['cover', 'Preencher'], ['fill', 'Esticar']]} onPick={v => void setClip(clip, { transform: { fit: v } }, 'Ajuste de quadro')} /></Row>
        <PlainRow clip={clip} sec="video" k="radius" label="Cantos" disabled={locked} spec={{ min: 0, max: 200, step: 1, unit: 'px', reset: 0, hardMin: 0 }} />
        <PlainRow clip={clip} sec="video" k="borderWidth" label="Borda" disabled={locked} spec={{ min: 0, max: 40, step: 1, unit: 'px', reset: 0, hardMin: 0 }} />
        <PlainRow clip={clip} sec="video" k="shadow" label="Sombra" disabled={locked} spec={{ min: 0, max: 100, step: 1, unit: 'px', reset: 0, hardMin: 0 }} />
      </>}
    </Section>
  );
}

/* ---------- Enquadramento: recorte ---------- */
export function CropSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const used = ['cropTop', 'cropBottom', 'cropLeft', 'cropRight'].some(k => Number(clip.transform?.[k]));
  const c = (label: string, k: string) => <PlainRow clip={clip} sec="transform" k={k} label={label} disabled={locked} spec={{ min: 0, max: 0.9, step: 0.005, scale: 100, digits: 1, unit: '%', reset: 0, hardMin: 0, hardMax: 0.95 }} />;
  return (
    <Section id="insp-crop" title="Recorte" defaultOpen={used}>
      {c('Topo', 'cropTop')}{c('Base', 'cropBottom')}{c('Esquerda', 'cropLeft')}{c('Direita', 'cropRight')}
    </Section>
  );
}

/* ---------- Áudio ---------- */
interface VoiceCfg {
  enabled?: boolean;
  hpf?: number;
  denoise?: number;
  noiseFloorDb?: number;
  mudFreq?: number;
  mudGain?: number;
  deess?: number;
  deessFreq?: number;
  ratio?: number;
  thresholdDb?: number;
  attackMs?: number;
  releaseMs?: number;
  presenceFreq?: number;
  presenceGain?: number;
  airGain?: number;
  makeupDb?: number;
  previewShelfDb?: number;
  bypassPreview?: boolean;
  reasons?: Record<string, string>;
  analyzedAt?: string;
}

const REASON_LABELS: Record<string, string> = {
  denoise: 'Ruído & SNR',
  hpf: 'Sub-graves (HPF)',
  mud: 'Lama / Corpo',
  deess: 'Sibilância',
  compressor: 'Dinâmica',
  presence: 'Presença',
  air: 'Ar (agudos)',
  makeup: 'Compensação'
};

function StudioSoundSub({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [, setAbTick] = useState(0);
  const [showAllReasons, setShowAllReasons] = useState(false);
  useEffect(() => subscribe('voice-ab', () => setAbTick(t => t + 1)), []);

  const voice = (clip.audio?.voice as VoiceCfg | undefined) || null;
  const voiceOn = Boolean(voice && voice.enabled !== false);
  const abBypass = Boolean(voice?.bypassPreview || state.voiceBypassClips?.has?.(clip.id));
  const denoiseVal = Number(voice?.denoise) || 0;
  const reasons = voice?.reasons && typeof voice.reasons === 'object' ? voice.reasons : null;

  const patchLive = (patch: Partial<VoiceCfg>) => {
    const next: VoiceCfg = { ...(clip.audio?.voice || {}), enabled: true, ...patch };
    clip.audio = { ...(clip.audio || {}), voice: next };
    liveRender(clip);
  };
  const patchSend = (key: string, patch: Partial<VoiceCfg>, label: string, final = true) => {
    const next: VoiceCfg = { ...(clip.audio?.voice || {}), enabled: true, ...patch };
    send(`${clip.id}:voice.${key}`, { type: 'setClip', clipId: clip.id, audio: { voice: next } }, label, final);
  };

  const toggleAb = () => {
    const set = (state.voiceBypassClips ??= new Set<string>());
    if (set.has(clip.id)) set.delete(clip.id);
    else set.add(clip.id);
    emit('voice-ab', { clipId: clip.id, bypass: set.has(clip.id) });
    requestRender();
  };

  const calibrate = async () => {
    if (!state.projectId) return;
    try {
      const res = await api<{ ok: boolean; voice?: VoiceCfg }>(`/projects/${encodeURIComponent(state.projectId)}/audio/calibrate-voice`, {
        method: 'POST',
        json: { clipId: clip.id, expectedRevision: state.timeline?.revision }
      });
      await reloadTimeline(true);
      const denoiseNote = res?.voice?.reasons?.denoise;
      toast(denoiseNote ? `Studio Sound calibrado (${denoiseNote})` : 'Studio Sound calibrado');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Falha ao calibrar Studio Sound', true);
    }
  };

  const orderedReasonKeys = reasons
    ? ['denoise', ...Object.keys(reasons).filter(k => k !== 'denoise')]
    : [];
  const visibleReasonKeys = showAllReasons ? orderedReasonKeys : orderedReasonKeys.slice(0, 1);

  return (
    <div className="cs-studio-sound">
      <div className="cs-studio-sound__head">
        <span className="cs-studio-sound__title">Studio Sound</span>
        <Badge tone={voiceOn ? (abBypass ? 'warn' : 'ok') : 'neutral'}>
          {!voiceOn ? 'Inativo' : abBypass ? 'Original (A/B)' : 'Ativo'}
        </Badge>
      </div>
      <ToggleRow label="Ativar Studio Sound" checked={voiceOn} disabled={locked}
        hint="Limpeza conservadora de ruído (FFmpeg afftdn cacheado no preview e export), equalização e compressão de voz"
        onChange={v => {
          if (v) void setClip(clip, { audio: { voice: { ...(voice || {}), enabled: true } } }, 'Ativar Studio Sound');
          else void setClip(clip, { audio: { voice: { enabled: false } } }, 'Desativar Studio Sound');
        }} />
      <div className="cs-studio-sound__toolbar">
        {clip.mediaName && (
          <AsyncButton size="sm" variant="subtle" icon="sparkles" disabled={locked} onRun={calibrate}>
            Calibrar automaticamente
          </AsyncButton>
        )}
        {voiceOn && (
          <Button size="sm" variant={abBypass ? 'primary' : 'default'} aria-pressed={abBypass}
            title="Alterna instantaneamente no preview entre o áudio original e o Studio Sound" onClick={toggleAb}>
            {abBypass ? 'A/B: Original' : 'A/B: Processado'}
          </Button>
        )}
      </div>
      {voiceOn && (
        <>
          <NumRow label="Redução ruído" value={denoiseVal} disabled={locked}
            hint="Calibração automática é conservadora (até 50%); acima de 50% é ajuste manual"
            spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0, hardMin: 0, hardMax: 1 }}
            onLive={v => patchLive({ denoise: v })}
            onSend={(v, f) => patchSend('denoise', { denoise: v }, 'Redução de ruído Studio Sound', f)} />
          {denoiseVal > 0.01 && (
            <NumRow label="Piso ruído" value={Number.isFinite(Number(voice?.noiseFloorDb)) ? Number(voice?.noiseFloorDb) : -50} disabled={locked}
              spec={{ min: -80, max: -20, step: 0.5, digits: 1, unit: 'dB', reset: -50, hardMin: -80, hardMax: -20 }}
              onLive={v => patchLive({ noiseFloorDb: v })}
              onSend={(v, f) => patchSend('noiseFloorDb', { noiseFloorDb: v }, 'Piso de ruído Studio Sound', f)} />
          )}
          <NumRow label="Filtro graves" value={Number(voice?.hpf ?? 80)} disabled={locked}
            spec={{ min: 60, max: 140, step: 1, digits: 0, unit: 'Hz', reset: 80, hardMin: 60, hardMax: 140 }}
            onLive={v => patchLive({ hpf: Math.round(v) })}
            onSend={(v, f) => patchSend('hpf', { hpf: Math.round(v) }, 'HPF Studio Sound', f)} />
          <NumRow label="Presença" value={Number(voice?.presenceGain ?? 0)} disabled={locked}
            spec={{ min: -6, max: 6, step: 0.2, digits: 1, unit: 'dB', reset: 0, hardMin: -6, hardMax: 6 }}
            onLive={v => patchLive({ presenceGain: v })}
            onSend={(v, f) => patchSend('presenceGain', { presenceGain: v }, 'Presença Studio Sound', f)} />
          <NumRow label="Ar / Brilho" value={Number(voice?.airGain ?? 0)} disabled={locked}
            spec={{ min: 0, max: 4, step: 0.2, digits: 1, unit: 'dB', reset: 0, hardMin: 0, hardMax: 4 }}
            onLive={v => patchLive({ airGain: v })}
            onSend={(v, f) => patchSend('airGain', { airGain: v }, 'Ar Studio Sound', f)} />
          <NumRow label="Limpar médios" value={Number(voice?.mudGain ?? 0)} disabled={locked}
            spec={{ min: -8, max: 0, step: 0.2, digits: 1, unit: 'dB', reset: 0, hardMin: -8, hardMax: 0 }}
            onLive={v => patchLive({ mudGain: v })}
            onSend={(v, f) => patchSend('mudGain', { mudGain: v }, 'Médios Studio Sound', f)} />
          <NumRow label="Compressão" value={Number(voice?.ratio ?? 2.5)} disabled={locked}
            spec={{ min: 1, max: 6, step: 0.1, digits: 1, unit: ':1', reset: 2.5, hardMin: 1, hardMax: 6 }}
            onLive={v => patchLive({ ratio: v })}
            onSend={(v, f) => patchSend('ratio', { ratio: v }, 'Compressão Studio Sound', f)} />
          <NumRow label="Threshold comp." value={Number(voice?.thresholdDb ?? -24)} disabled={locked}
            spec={{ min: -50, max: 0, step: 0.5, digits: 1, unit: 'dB', reset: -24, hardMin: -50, hardMax: 0 }}
            onLive={v => patchLive({ thresholdDb: v })}
            onSend={(v, f) => patchSend('thresholdDb', { thresholdDb: v }, 'Threshold Studio Sound', f)} />
          <NumRow label="De-esser" value={Number(voice?.deess ?? 0.3)} disabled={locked}
            spec={{ min: 0, max: 0.95, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0.3, hardMin: 0, hardMax: 0.95 }}
            onLive={v => patchLive({ deess: v })}
            onSend={(v, f) => patchSend('deess', { deess: v }, 'De-esser Studio Sound', f)} />
          <NumRow label="Ganho saída" value={Number(voice?.makeupDb ?? 0)} disabled={locked}
            spec={{ min: -12, max: 12, step: 0.2, digits: 1, unit: 'dB', reset: 0, hardMin: -12, hardMax: 12 }}
            onLive={v => patchLive({ makeupDb: v })}
            onSend={(v, f) => patchSend('makeupDb', { makeupDb: v }, 'Makeup Studio Sound', f)} />
          {visibleReasonKeys.length > 0 && (
            <div className="cs-studio-reasons">
              {visibleReasonKeys.map(k => (
                <div key={k} className="cs-studio-reasons__item">
                  <b>{REASON_LABELS[k] || k}</b>
                  <span>{reasons![k]}</span>
                </div>
              ))}
              {orderedReasonKeys.length > 1 && (
                <Button size="sm" variant="ghost" onClick={() => setShowAllReasons(x => !x)}>
                  {showAllReasons ? 'Ocultar detalhes da calibração' : `Ver mais ${orderedReasonKeys.length - 1} medições`}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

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

export function AudioSection({ clip, kind, locked }: { clip: Clip; kind: string; locked: boolean }) {
  const muted = Boolean(clip.audio?.muted);
  const maxFade = Math.min(10, clip.duration);
  return (
    <Section id="insp-audio" title={kind === 'video' ? 'Áudio do clipe' : 'Áudio'}
      actions={<IconButton icon={muted ? 'mute' : 'vol'} size="sm" active={muted} label={muted ? 'Ativar som' : 'Silenciar clipe'} disabled={locked}
        onClick={() => void setClip(clip, { audio: { muted: !muted } }, muted ? 'Ativar som' : 'Silenciar clipe')} />}>
      <AnimRow clip={clip} prop="volume" label="Volume" disabled={locked} spec={{ min: 0, max: 2, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 4 }} />
      <PlainRow clip={clip} sec="audio" k="pan" label="Balanço" disabled={locked} spec={{ min: -1, max: 1, step: 0.05, digits: 2, reset: 0, hardMin: -1, hardMax: 1 }} />
      <PlainRow clip={clip} sec="audio" k="fadeIn" label="Fade in" disabled={locked} spec={{ min: 0, max: maxFade, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax: clip.duration }} />
      <PlainRow clip={clip} sec="audio" k="fadeOut" label="Fade out" disabled={locked} spec={{ min: 0, max: maxFade, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax: clip.duration }} />
      {kind === 'video' && <SelectRow label="Corte J/L" value="" options={[['', 'Escolher…'], ['J', 'J-cut · entrada antecipada'], ['L', 'L-cut · saída prolongada'], ['NONE', 'Realinhar']]}
        onChange={v => { if (v) void commit({ type: 'jlCut', clipId: clip.id, mode: v, offset: 0.4 }, `${v}-cut 0,4s`); }} />}
      {kind === 'video' && clip.jlCut && (
        <NumRow label="Sobreposição" value={clip.jlCut.offset} spec={{ min: 0.04, max: 3, step: 0.01, digits: 2, unit: 's', hardMin: 0.04, hardMax: 3 }}
          onLive={() => {}} onSend={(v, final) => send(`${clip.id}:jl`, { type: 'jlCut', clipId: clip.id, mode: clip.jlCut!.mode, offset: v }, 'Sobreposição de áudio', final)} />
      )}
      <ToggleRow label="Preservar pitch" checked={clip.audio?.preservePitch !== false} disabled={locked}
        onChange={v => void commit({ type: 'setAudio', clipId: clip.id, preservePitch: v }, 'Preservar pitch')} />
      {kind === 'audio' && <ToggleRow label="Repetir até o fim da produção" checked={Boolean(clip.audio?.fitToVideo)} disabled={locked}
        onChange={v => void commit({ type: 'setAudio', clipId: clip.id, fitToVideo: v, loop: v }, 'Trilha até o fim')} />}
      {(kind === 'audio' || kind === 'music') && clip.mediaName && !clip.freeze && <MusicFitRow clip={clip} locked={locked} />}
      {clip.freeze && <ToggleRow label="Manter áudio durante quadro congelado" checked={Boolean(clip.audio?.playDuringFreeze)}
        onChange={v => void commit({ type: 'setAudio', clipId: clip.id, playDuringFreeze: v }, 'Áudio no quadro congelado')} />}
      {(kind === 'audio' || kind === 'video' || kind === 'music') && clip.mediaName && !clip.freeze && <VoiceFxRow clip={clip} locked={locked} />}
      {(kind === 'audio' || kind === 'video' || kind === 'music') && clip.mediaName && !clip.freeze && <StemsRow clip={clip} locked={locked} />}
      {(kind === 'audio' || kind === 'video') && <TimbreMatchRow clip={clip} locked={locked} />}
      {(kind === 'audio' || kind === 'video') && <StudioSoundSub clip={clip} locked={locked} />}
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
export function FadeSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const max = Math.min(5, clip.duration);
  return (
    <Section id="insp-fades" title="Fade de vídeo" defaultOpen={Boolean(clip.video?.fadeIn || clip.video?.fadeOut)}>
      <PlainRow clip={clip} sec="video" k="fadeIn" label="Fade in" disabled={locked} spec={{ min: 0, max, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax: clip.duration }} />
      <PlainRow clip={clip} sec="video" k="fadeOut" label="Fade out" disabled={locked} spec={{ min: 0, max, step: 0.05, digits: 2, unit: 's', reset: 0, hardMin: 0, hardMax: clip.duration }} />
    </Section>
  );
}

export function TransitionSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const tr = clip.transitionIn || { type: 'none', duration: 0.5 };
  const apply = (type: string, duration: number) => type === 'none'
    ? commit({ type: 'removeTransition', clipId: clip.id }, 'Corte seco')
    : commit({ type: 'addTransition', clipId: clip.id, transitionType: type, duration }, 'Transição');
  const active = Boolean(tr.type && tr.type !== 'none');
  return (
    <Section id="insp-transition" title="Transição de entrada" defaultOpen={active}>
      <SelectRow label="Tipo" value={tr.type || 'none'} options={TRANSITIONS} onChange={v => void apply(v, tr.duration || 0.5)} />
      {active && <NumRow label="Duração" value={clip.transitionIn?.duration || 0.5} disabled={locked}
        spec={{ min: 0.1, max: 2, step: 0.05, digits: 2, unit: 's', hardMin: 0.04, hardMax: Math.max(0.1, clip.duration) }}
        onLive={() => {}} onSend={(v, final) => send(`${clip.id}:trans`, { type: 'addTransition', clipId: clip.id, transitionType: tr.type, duration: v }, 'Duração da transição', final)} />}
    </Section>
  );
}

export function AnimationSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const isText = clip.type === 'text';
  const side = (key: 'in' | 'out', label: string) => {
    const a = clip.animation?.[key] || { type: 'none', duration: 0.5 };
    const sendSide = (patch: Record<string, unknown>) => setClip(clip, { animation: { ...(clip.animation || {}), [key]: { ...a, ...patch } } }, 'Animação');
    return (
      <div key={key}>
        <SelectRow label={label} value={a.type || 'none'} options={isText ? [...ANIMS, ...TEXT_ANIMS] : ANIMS}
          onChange={v => void sendSide(isUnitAnim(v) ? { type: v, duration: unitAnimDuration(v, clip.text) } : { type: v })} />
        {a.type && a.type !== 'none' && <NumRow label="Duração" value={a.duration || 0.5} disabled={locked}
          spec={{ min: 0.1, max: isUnitAnim(a.type) ? 6 : 3, step: 0.05, digits: 2, unit: 's', hardMin: 0.04, hardMax: clip.duration }}
          onLive={v => { clip.animation = { ...(clip.animation || {}), [key]: { ...a, duration: v } }; liveRender(clip); }}
          onSend={(_v, final) => send(`${clip.id}:anim.${key}`, { type: 'setClip', clipId: clip.id, animation: clip.animation }, 'Animação', final)} />}
      </div>
    );
  };
  const has = (['in', 'out', 'loop'] as const).some(k => clip.animation?.[k]?.type && clip.animation[k].type !== 'none');
  const loop = clip.animation?.loop || { type: 'none', speed: 1, duration: 0 };
  const setLoop = (patch: Record<string, unknown>) => setClip(clip, { animation: { ...(clip.animation || {}), loop: { ...loop, ...patch } } }, 'Animação contínua');
  return (
    <Section id="insp-animation" title="Animação" defaultOpen={has}>
      {side('in', 'Entrada')}{side('out', 'Saída')}
      <SelectRow label="Contínua" value={loop.type || 'none'} options={LOOPS} onChange={v => void setLoop({ type: v })} />
      {loop.type && loop.type !== 'none' && <NumRow label="Velocidade" value={loop.speed || 1} disabled={locked}
        spec={{ min: 0.1, max: 4, step: 0.05, digits: 2, unit: '×', hardMin: 0.1, hardMax: 8 }}
        onLive={v => { clip.animation = { ...(clip.animation || {}), loop: { ...loop, speed: v } }; liveRender(clip); }}
        onSend={(_v, final) => send(`${clip.id}:anim.loop`, { type: 'setClip', clipId: clip.id, animation: clip.animation }, 'Animação contínua', final)} />}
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
export function TextSections({ clip, kind, locked }: { clip: Clip; kind: string; locked: boolean }) {
  const s = clip.style || {};
  const styleSet = (k: string, v: unknown, final = true) => {
    clip.style = { ...clip.style, [k]: v }; liveRender(clip);
    send(`${clip.id}:style.${k}`, { type: 'setClip', clipId: clip.id, style: { [k]: v } }, 'Estilo do texto', final);
  };
  const sNum = (label: string, k: string, spec: Parameters<typeof NumRow>[0]['spec']) => (
    <NumRow label={label} value={Number(s[k]) || 0} spec={spec} disabled={locked}
      onLive={v => { clip.style = { ...clip.style, [k]: v }; liveRender(clip); }} onSend={(v, final) => styleSet(k, v, final)} />
  );
  const fonts = [...new Set([s.fontFamily, ...state.fonts].filter(Boolean))] as string[];
  const toggles = ['bold', 'italic', 'uppercase'].filter(k => s[k]);
  return (
    <>
      <Section id="insp-text" title={kind === 'caption' ? 'Legenda' : 'Texto e tipografia'}>
        <TextDraft clip={clip} disabled={locked} />
        <SelectRow label="Predefinição" value={s.preset || ''} options={[['', '—'], ...Object.entries(C.TEXT_PRESETS).map(([k, p]) => [k, p.label] as [string, string])]}
          onChange={v => { if (v) void setClip(clip, { style: { ...C.TEXT_PRESETS[v].style, preset: v }, animation: C.TEXT_PRESETS[v].animation || undefined }, 'Predefinição de texto'); }} />
        <SelectRow label="Fonte" value={s.fontFamily || ''} options={fonts.map(f => [f, f])} onChange={v => styleSet('fontFamily', v)} />
        {sNum('Tamanho', 'fontSize', { min: 12, max: 300, step: 1, unit: 'px', hardMin: 8, hardMax: 400 })}
        <Row label="Estilo"><Seg multi label="Estilo do texto" value={toggles} options={[['bold', 'B', 'Negrito'], ['italic', 'I', 'Itálico'], ['uppercase', 'AA', 'Maiúsculas']]} onPick={k => styleSet(k, !s[k])} /></Row>
        <ColorRow label="Cor" value={s.color || '#ffffff'} onLive={v => { clip.style = { ...clip.style, color: v }; liveRender(clip); }} onCommit={v => styleSet('color', v)} />
        <Row label="Alinhar"><Seg label="Alinhamento" value={s.align || 'center'} options={[['left', 'Esq.'], ['center', 'Centro'], ['right', 'Dir.']]} onPick={v => styleSet('align', v)} /></Row>
        {sNum('Espaçamento', 'letterSpacing', { min: -5, max: 40, step: 0.5, digits: 1, unit: 'px' })}
        {sNum('Entrelinha', 'lineHeight', { min: 0.8, max: 2.5, step: 0.05, digits: 2, hardMin: 0.5, hardMax: 4 })}
        {sNum('Largura máx.', 'maxWidth', { min: 0.1, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', hardMin: 0.05, hardMax: 1 })}
        {kind === 'caption' && <Actions><Button size="sm" variant="primary" disabled={locked} onClick={() => void commit({ type: 'styleAllCaptions', style: clip.style, transform: { x: clip.transform.x, y: clip.transform.y, scale: clip.transform.scale }, animation: clip.animation }, 'Estilo aplicado a todas as legendas')}>Aplicar a todas as legendas</Button></Actions>}
      </Section>
      <Section id="insp-textbg" title="Fundo e contorno" defaultOpen={Boolean(s.bgOpacity || s.strokeWidth)}>
        <ColorRow label="Fundo" value={s.bgColor || '#000000'} onLive={v => { clip.style = { ...clip.style, bgColor: v }; liveRender(clip); }} onCommit={v => styleSet('bgColor', v)} />
        {sNum('Opac. fundo', 'bgOpacity', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', hardMin: 0, hardMax: 1 })}
        {sNum('Margem', 'bgPadding', { min: 0, max: 80, step: 1, unit: 'px', hardMin: 0 })}
        {sNum('Raio', 'bgRadius', { min: 0, max: 80, step: 1, unit: 'px', hardMin: 0 })}
        <ColorRow label="Contorno" value={s.strokeColor || '#000000'} onLive={v => { clip.style = { ...clip.style, strokeColor: v }; liveRender(clip); }} onCommit={v => styleSet('strokeColor', v)} />
        {sNum('Espessura', 'strokeWidth', { min: 0, max: 20, step: 0.5, digits: 1, unit: 'px', hardMin: 0 })}
        <ToggleRow label="Barra lateral" checked={Boolean(s.accentBar)} disabled={locked} onChange={v => styleSet('accentBar', v)} />
        {s.accentBar && <ColorRow label="Cor da barra" value={s.accentColor || '#eeb879'} onLive={v => { clip.style = { ...clip.style, accentColor: v }; liveRender(clip); }} onCommit={v => styleSet('accentColor', v)} />}
      </Section>
      <Section id="insp-textshadow" title="Sombra do texto" defaultOpen={Boolean(s.shadowOpacity)}>
        <ColorRow label="Cor" value={s.shadowColor || '#000000'} onLive={v => { clip.style = { ...clip.style, shadowColor: v }; liveRender(clip); }} onCommit={v => styleSet('shadowColor', v)} />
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
