// Seções do Inspetor para clipes da timeline. Cada controle preserva o contrato do inspetor legado
// (mesmas operações, limites e unidades) — só a apresentação e a interação mudam.
import { useEffect, useState } from 'react';
import { Section, Button, IconButton, Badge } from '../../ds/components';
import {
  state, C, commit, toast, api, reloadTimeline, localTime, setPlayhead, trackById, clipKind, type Clip
} from 'legacy:store';
import { startPick } from 'legacy:player';
import { pasteKeyframeAtPlayhead } from 'legacy:timeline';
import { AnimRow, PlainRow, NumRow, Row, SelectRow, Seg, ToggleRow, ColorRow, Actions, Note } from './controls';
import { liveRender, send, setClip, num } from './edit';

export const KIND_LABEL: Record<string, string> = { video: 'Vídeo', image: 'Imagem', text: 'Texto', caption: 'Legenda', audio: 'Áudio', music: 'Música', graphic: 'Gráfico' };
const TRANSITIONS: Array<[string, string]> = [['none', 'Corte seco'], ['dissolve', 'Dissolver'], ['fade', 'Fade (preto)'], ['slideleft', 'Deslizar ←'], ['slideright', 'Deslizar →'], ['slideup', 'Deslizar ↑'], ['slidedown', 'Deslizar ↓'], ['wipeleft', 'Cortina ←'], ['wiperight', 'Cortina →'], ['wipeup', 'Cortina ↑'], ['wipedown', 'Cortina ↓'], ['zoom', 'Zoom'], ['flash', 'Flash']];
const ANIMS: Array<[string, string]> = [['none', 'Nenhuma'], ['fade', 'Fade'], ['scale', 'Escala'], ['slide-left', 'Deslizar ←'], ['slide-right', 'Deslizar →'], ['slide-up', 'Deslizar ↑'], ['slide-down', 'Deslizar ↓']];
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
  'mask.x': 'Máscara X', 'mask.y': 'Máscara Y', 'mask.w': 'Máscara Larg.', 'mask.h': 'Máscara Alt.', 'mask.feather': 'Suavização'
};
const PROP_STEP: Record<string, number> = { scale: 0.01, opacity: 0.01, volume: 0.01, rotation: 0.5, 'mask.x': 0.01, 'mask.y': 0.01, 'mask.w': 0.01, 'mask.h': 0.01, 'mask.feather': 1 };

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
      {clip.freeze && <ToggleRow label="Manter áudio durante quadro congelado" checked={Boolean(clip.audio?.playDuringFreeze)}
        onChange={v => void commit({ type: 'setAudio', clipId: clip.id, playDuringFreeze: v }, 'Áudio no quadro congelado')} />}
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
  const side = (key: 'in' | 'out', label: string) => {
    const a = clip.animation?.[key] || { type: 'none', duration: 0.5 };
    const sendSide = (patch: Record<string, unknown>) => setClip(clip, { animation: { ...(clip.animation || {}), [key]: { ...a, ...patch } } }, 'Animação');
    return (
      <div key={key}>
        <SelectRow label={label} value={a.type || 'none'} options={ANIMS} onChange={v => void sendSide({ type: v })} />
        {a.type && a.type !== 'none' && <NumRow label="Duração" value={a.duration || 0.5} disabled={locked}
          spec={{ min: 0.1, max: 3, step: 0.05, digits: 2, unit: 's', hardMin: 0.04, hardMax: clip.duration }}
          onLive={v => { clip.animation = { ...(clip.animation || {}), [key]: { ...a, duration: v } }; liveRender(clip); }}
          onSend={(_v, final) => send(`${clip.id}:anim.${key}`, { type: 'setClip', clipId: clip.id, animation: clip.animation }, 'Animação', final)} />}
      </div>
    );
  };
  const has = (['in', 'out'] as const).some(k => clip.animation?.[k]?.type && clip.animation[k].type !== 'none');
  return <Section id="insp-animation" title="Animação de entrada e saída" defaultOpen={has}>{side('in', 'Entrada')}{side('out', 'Saída')}</Section>;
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
        <Button size="sm" disabled={!state.kfClipboard || locked} title={state.kfClipboard ? `Colar ${PROP_LABELS[state.kfClipboard.prop] || state.kfClipboard.prop} no playhead` : 'Nenhum keyframe copiado'}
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
                <button type="button" className="cs-kftable__prop" title="Ir para este keyframe" onClick={() => { state.activeKf = { clipId: clip.id, prop, t: k.t }; setPlayhead(clip.start + k.t); }}>{PROP_LABELS[prop] || prop}</button>
                <KfNumber label="Tempo no clipe" value={num(k.t, 2)} step={0.01} min={0} max={clip.duration} disabled={locked}
                  onCommit={v => void commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, newT: v }, 'Mover keyframe')} />
                <KfNumber label="Valor" value={num(k.v, 2)} step={PROP_STEP[prop] || 1} disabled={locked}
                  onCommit={v => void commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, value: v }, 'Editar keyframe')} />
                <select aria-label="Interpolação" value={k.e || 'linear'} disabled={locked} onChange={e => void commit({ type: 'moveKeyframe', clipId: clip.id, property: prop, index: idx, easing: e.target.value }, 'Interpolação do keyframe')}>
                  <option value="linear">Linear</option><option value="ease">Suave</option><option value="hold">Manter</option>
                </select>
                <span className="cs-kftable__actions">
                  <IconButton icon="copy" size="sm" label="Copiar keyframe" onClick={() => { state.activeKf = { clipId: clip.id, prop, t: k.t }; state.kfClipboard = { prop, v: k.v, e: k.e || 'linear' }; state.lastCopyKind = 'kf'; toast(`Keyframe ${PROP_LABELS[prop] || prop} copiado`); }} />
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

export const isLocked = (clip: Clip) => Boolean(trackById(clip.trackId)?.locked);
export { clipKind, api, reloadTimeline };
