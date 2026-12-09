// Acabamento de Tela (estilo Screen Studio): aplica em 1 clique papel de parede de estúdio,
// margem elegante, cantos arredondados, sombra macia e borda sutil em qualquer captura ou clipe de vídeo.
import { Section, Badge, Button } from '../../ds/components';
import { C, commit, clipKind, type Clip, type Op } from 'legacy:store';
import { NumRow, ColorRow, Row } from './controls';
import { targetsOf, batchSummary } from './edit';

export type ScreenPreset = {
  label: string;
  fill: {
    mode?: 'blur' | 'gradient' | 'solid';
    preset?: string;
    colorA?: string;
    colorB?: string;
    colorC?: string;
    angle?: number;
    glow?: number;
    glowColor?: string;
    blur?: number;
    dim?: number;
  };
  scale: number;
  radius: number;
  shadow: number;
  borderWidth: number;
  borderColor: string;
};

export function screenPresets(): Array<[string, ScreenPreset]> {
  const map = (C as any)?.SCREEN_STUDIO_PRESETS as Record<string, ScreenPreset> | undefined;
  return map ? Object.entries(map) : [];
}

export function swatchBackground(preset: ScreenPreset): string {
  const f = preset.fill;
  if (f.mode === 'solid') return f.colorA || '#12141a';
  if (f.mode === 'gradient') {
    const stops = [f.colorA || '#0d0e14', f.colorB || '#1d1928', f.colorC].filter(Boolean).join(', ');
    const base = `linear-gradient(${f.angle ?? 135}deg, ${stops})`;
    return f.glowColor ? `radial-gradient(circle at 78% 24%, ${f.glowColor}66, transparent 62%), ${base}` : base;
  }
  return 'radial-gradient(circle at 30% 30%, rgba(255,255,255,0.28), rgba(28,32,44,0.92))';
}

export function applyScreenPolish(targets: Clip[], presetKey: string) {
  const map = (C as any)?.SCREEN_STUDIO_PRESETS as Record<string, ScreenPreset> | undefined;
  const preset = map?.[presetKey];
  if (!preset || !targets.length) return;
  const ops: Op[] = targets.map(c => ({
    type: 'setClip',
    clipId: c.id,
    transform: { fit: 'contain', scale: preset.scale },
    fill: { ...preset.fill },
    video: {
      radius: preset.radius,
      shadow: preset.shadow,
      borderWidth: preset.borderWidth,
      borderColor: preset.borderColor
    }
  }));
  void commit(ops, batchSummary(`Acabamento de tela: ${preset.label}`, targets));
}

export function clearScreenPolish(targets: Clip[]) {
  if (!targets.length) return;
  const ops: Op[] = targets.map(c => ({
    type: 'setClip',
    clipId: c.id,
    transform: { scale: 1 },
    fill: null,
    video: { radius: 0, shadow: 0, borderWidth: 0 }
  }));
  void commit(ops, batchSummary('Remover acabamento de tela', targets));
}

export function ScreenPolishSection({ clip, clips, locked }: { clip: Clip; clips?: Clip[]; locked: boolean }) {
  const targets = targetsOf(clip, clips, c => ['video', 'image'].includes(clipKind(c)));
  const list = screenPresets();
  if (!list.length) return null;

  const fill = (clip.fill && typeof clip.fill === 'object' ? clip.fill : null) as ScreenPreset['fill'] | null;
  const activePreset = fill?.preset || (fill?.mode === 'gradient' || fill?.mode === 'solid' ? 'custom' : '');
  const isActive = Boolean(activePreset);
  const isScreenClip = /^screen[_-]/i.test(String(clip.mediaName || '')) || /^screen-/i.test(String(clip.trackId || ''));
  const scale = Number(clip.transform?.scale ?? 1);
  const paddingPct = Math.max(0, Math.min(28, Math.round((1 - scale) * 50)));
  const multi = targets.length > 1;

  const setFillPatch = (patch: Partial<ScreenPreset['fill']>, label: string) => {
    const base = fill || { mode: 'gradient' as const, colorA: '#0d0e14', colorB: '#1d1928', angle: 135, glow: 0.3 };
    const ops: Op[] = targets.map(c => ({ type: 'setClip', clipId: c.id, fill: { ...base, ...patch } }));
    void commit(ops, batchSummary(label, targets));
  };

  return (
    <Section
      id="insp-screen-polish"
      title="Acabamento de Tela"
      defaultOpen={isActive || isScreenClip}
      badge={multi
        ? <Badge tone="info">{targets.length} clipes</Badge>
        : isActive ? <Badge tone="accent">{list.find(([k]) => k === activePreset)?.[1]?.label || 'Estúdio'}</Badge> : undefined}
      actions={isActive ? (
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => clearScreenPolish(targets)} title="Volta o vídeo para tela cheia sem fundo nem moldura">
          Remover
        </Button>
      ) : undefined}
    >
      <div className="cs-screen-presets" role="group" aria-label="Estilos de acabamento de tela">
        {list.map(([key, preset]) => {
          const on = activePreset === key;
          return (
            <button
              key={key}
              type="button"
              className={`cs-screen-swatch${on ? ' is-on' : ''}`}
              aria-pressed={on}
              disabled={locked}
              title={`Aplicar estilo ${preset.label} (fundo, margem, cantos arredondados e sombra)`}
              onClick={() => applyScreenPolish(targets, key)}
            >
              <span className="cs-screen-swatch__bg" style={{ background: swatchBackground(preset) }}>
                <span className="cs-screen-swatch__frame" />
              </span>
              <span className="cs-screen-swatch__lbl">{preset.label}</span>
            </button>
          );
        })}
      </div>

      {isActive && (
        <>
          <NumRow
            label="Margem"
            value={paddingPct}
            disabled={locked}
            hint="Respiro entre a captura e a borda do quadro"
            spec={{ min: 0, max: 25, step: 1, unit: '%', reset: 6, hardMin: 0, hardMax: 30 }}
            onLive={() => {}}
            onSend={(v, final) => {
              if (!final) return;
              const nextScale = Math.max(0.45, Math.min(1, Number((1 - (v / 50)).toFixed(3))));
              void commit(targets.map(c => ({ type: 'setClip', clipId: c.id, transform: { scale: nextScale } })), batchSummary('Margem do acabamento de tela', targets));
            }}
          />
          {fill?.mode === 'gradient' && (
            <>
              <Row label="Cores">
                <div className="cs-screen-colors">
                  <input type="color" className="cs-color__well" value={fill.colorA || '#0d0e14'} disabled={locked} aria-label="Cor inicial do fundo"
                    onChange={e => setFillPatch({ colorA: e.target.value, preset: 'custom' }, 'Cor do fundo')} />
                  <input type="color" className="cs-color__well" value={fill.colorB || '#1d1928'} disabled={locked} aria-label="Cor final do fundo"
                    onChange={e => setFillPatch({ colorB: e.target.value, preset: 'custom' }, 'Cor do fundo')} />
                  {fill.colorC && (
                    <input type="color" className="cs-color__well" value={fill.colorC} disabled={locked} aria-label="Terceira cor do fundo"
                      onChange={e => setFillPatch({ colorC: e.target.value, preset: 'custom' }, 'Cor do fundo')} />
                  )}
                </div>
              </Row>
              <NumRow
                label="Ângulo"
                value={Number(fill.angle ?? 135)}
                disabled={locked}
                spec={{ min: 0, max: 360, step: 5, unit: '°', reset: 135, hardMin: 0, hardMax: 360 }}
                onLive={() => {}}
                onSend={(v, final) => { if (final) setFillPatch({ angle: Math.round(v), preset: 'custom' }, 'Ângulo do degradê'); }}
              />
              <NumRow
                label="Brilho"
                value={Number(fill.glow ?? 0.3)}
                disabled={locked}
                hint="Luz radial suave atrás da janela"
                spec={{ min: 0, max: 1, step: 0.05, scale: 100, digits: 0, unit: '%', reset: 0.3, hardMin: 0, hardMax: 1 }}
                onLive={() => {}}
                onSend={(v, final) => { if (final) setFillPatch({ glow: v, preset: 'custom' }, 'Brilho do fundo'); }}
              />
            </>
          )}
          {!locked && (
            <ColorRow
              label="Borda"
              value={String(clip.video?.borderColor || '#ffffff')}
              onLive={() => {}}
              onCommit={hex => {
                void commit(targets.map(c => ({ type: 'setClip', clipId: c.id, video: { borderColor: hex } })), batchSummary('Cor da borda', targets));
              }}
            />
          )}
        </>
      )}
    </Section>
  );
}
