// Linhas de propriedade do Inspetor: rótulo + slider + campo numérico (scrub) + keyframe + reset,
// com menu de contexto. Ver edit.ts para as fases (begin → live → finish) que evitam centenas de undos.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NumberField, Slider, KeyframeToggle, IconButton, Select, Toggle, ColorField } from '../../ds/components';
import { ContextMenu, type MenuItem } from '../../ds/overlays';
import type { Clip } from 'legacy:store';
import { toggleKeyframe } from 'legacy:store';
import {
  begin, end, kfState, animValue, animLive, animSend, animLiveMany, animSendMany, jumpKf,
  plainValue, plainLive, plainSend, plainLiveMany, plainSendMany, isMixedNum, type KfState
} from './edit';

export interface NumSpec {
  min: number; max: number; step?: number; scale?: number; digits?: number; unit?: string;
  hardMin?: number; hardMax?: number; reset?: number;
}

/** Linha numérica genérica. `onLive(v)` aplica sem persistir; `onSend(v, final)` persiste (coalescido). */
export function NumRow({ label, value, spec, onLive, onSend, kf, disabled, hint, extraMenu, mixed }: {
  label: string; value: number; spec: NumSpec; disabled?: boolean; hint?: string; mixed?: boolean;
  onLive: (v: number) => void; onSend: (v: number, final: boolean) => void;
  kf?: { state: KfState; toggle: () => void; prev: () => void; next: () => void };
  extraMenu?: MenuItem[];
}) {
  const scale = spec.scale || 1;
  const step = (spec.step || 1) * scale;
  const digits = spec.digits ?? (step < 1 ? 2 : 0);
  // valor temporário exibido durante o gesto (propriedades sem aplicação local, ex.: velocidade)
  const [temp, setTemp] = useState<number | null>(null);
  useEffect(() => { setTemp(null); }, [value, mixed]);
  useEffect(() => { if (temp === null) return; const t = setTimeout(() => setTemp(null), 2500); return () => clearTimeout(t); }, [temp]);
  const shown = temp ?? value * scale;
  const isMixed = Boolean(mixed && temp === null);
  const gesture = useRef(false);
  useEffect(() => () => { if (gesture.current) { gesture.current = false; end(); } }, []);
  const start = () => { if (!gesture.current) { gesture.current = true; begin(); } };
  const live = (v: number) => { setTemp(v); onLive(v / scale); };
  const commit = (v: number) => {
    setTemp(v);
    onLive(v / scale);
    onSend(v / scale, true);
    if (gesture.current) { gesture.current = false; end(); }
  };
  // gesto que terminou sem mudar o valor (clique sem arrastar): nada é enviado; um campo misto continua misto
  const cancel = () => { if (gesture.current) { gesture.current = false; end(); } };
  const reset =spec.reset !== undefined ? () => commit(spec.reset! * scale) : undefined;
  const menu: Array<MenuItem | '-' | null> = [
    reset ? { label: 'Restaurar padrão', icon: 'reset', onSelect: reset } : null,
    kf ? '-' : null,
    kf ? { label: kf.state === 'on-key' ? 'Remover keyframe' : 'Adicionar keyframe', onSelect: kf.toggle } : null,
    kf && kf.state !== 'none' ? { label: 'Keyframe anterior', onSelect: kf.prev } : null,
    kf && kf.state !== 'none' ? { label: 'Próximo keyframe', onSelect: kf.next } : null,
    ...(extraMenu || [])
  ];
  return (
    <ContextMenu items={menu}>
      <div className={`cs-numrow${kf ? '' : ' no-kf'}${kf?.state === 'animated' ? ' is-interpolated' : ''}${isMixed ? ' is-mixed' : ''}`} title={isMixed ? `${label}: valores diferentes entre os clipes selecionados — altere para unificar` : hint}>
        <span className="cs-numrow__label" onDoubleClick={reset} title={reset ? `${label} — clique duplo restaura` : label}>{label}</span>
        <Slider label={label} value={shown} min={spec.min * scale} max={spec.max * scale} step={step} disabled={disabled}
          onStart={start} onChange={live} onCommit={commit} onCancel={cancel} />
        <NumberField label={label} value={shown} step={step} precision={digits} unit={spec.unit} disabled={disabled} mixed={isMixed}
          min={spec.hardMin !== undefined ? spec.hardMin * scale : -Infinity} max={spec.hardMax !== undefined ? spec.hardMax * scale : Infinity}
          onStart={start} onChange={live} onCommit={commit} onCancel={cancel} onReset={reset} />
        {kf && (
          <span className="cs-kfnav">
            {kf.state !== 'none' && <button type="button" className="cs-kfnav__btn" aria-label={`Keyframe anterior de ${label}`} onClick={kf.prev}>‹</button>}
            <KeyframeToggle state={kf.state} onToggle={kf.toggle} label={`Keyframe de ${label}`} disabled={disabled} />
            {kf.state !== 'none' && <button type="button" className="cs-kfnav__btn" aria-label={`Próximo keyframe de ${label}`} onClick={kf.next}>›</button>}
          </span>
        )}
      </div>
    </ContextMenu>
  );
}

/** Propriedade animável do clipe (suporta edição em lote quando `clips` tem 2+ clipes). */
export function AnimRow({ clip, clips, prop, label, spec, disabled }: { clip: Clip; clips?: Clip[]; prop: string; label: string; spec: NumSpec; disabled?: boolean }) {
  const multi = Boolean(clips && clips.length > 1);
  const mixed = multi ? isMixedNum(clips!, c => animValue(c, prop)) : false;
  return (
    <NumRow label={label} spec={spec} disabled={disabled} value={animValue(clip, prop)} mixed={mixed}
      onLive={v => (multi ? animLiveMany(clips!, prop, v, clip) : animLive(clip, prop, v))}
      onSend={(_v, final) => (multi ? animSendMany(clips!, prop, label, final, clip) : animSend(clip, prop, label, final))}
      kf={multi ? undefined : { state: kfState(clip, prop), toggle: () => { void toggleKeyframe(clip, prop); }, prev: () => jumpKf(clip, prop, -1), next: () => jumpKf(clip, prop, 1) }} />
  );
}

/**
 * Propriedade simples em clip[sec][key] (suporta edição em lote quando `clips` tem 2+ clipes).
 * `cap` é o limite de cada clipe no lote (ex.: o fade não passa da duração de cada um).
 */
export function PlainRow({ clip, clips, sec, k, label, spec, disabled, cap }: { clip: Clip; clips?: Clip[]; sec: string; k: string; label: string; spec: NumSpec; disabled?: boolean; cap?: (c: Clip) => number }) {
  const multi = Boolean(clips && clips.length > 1);
  const mixed = multi ? isMixedNum(clips!, c => plainValue(c, sec, k)) : false;
  return (
    <NumRow label={label} spec={spec} disabled={disabled} value={plainValue(clip, sec, k)} mixed={mixed}
      onLive={v => (multi ? plainLiveMany(clips!, sec, k, v, cap) : plainLive(clip, sec, k, v))}
      onSend={(v, final) => (multi ? plainSendMany(clips!, sec, k, v, label, final, cap) : plainSend(clip, sec, k, v, label, final))} />
  );
}

/** Linha rótulo + controle (selects, segmentados, cor). */
export function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="cs-row" title={hint}>
      <span className="cs-row__label">{label}</span>
      <span className="cs-row__control">{children}</span>
    </div>
  );
}

export function SelectRow({ label, value, options, onChange, hint, mixed, disabled }: { label: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void; hint?: string; mixed?: boolean; disabled?: boolean }) {
  const shownOpts = mixed ? [{ value: '__mixed__', label: '— Misto —' }, ...options.map(([v, l]) => ({ value: v, label: l }))] : options.map(([v, l]) => ({ value: v, label: l }));
  return (
    <Row label={label} hint={hint}>
      <Select aria-label={label} value={mixed ? '__mixed__' : value} disabled={disabled}
        onChange={e => { if (e.target.value !== '__mixed__') onChange(e.target.value); }}
        options={shownOpts} />
    </Row>
  );
}

const MIXED_HINT = 'valores diferentes entre os clipes selecionados';
const MIXED_STYLE = { color: 'var(--cs-info)', fontStyle: 'italic' } as const;

/** Grupo de botões exclusivos (ou múltiplos quando `multi`). `mixed`: opções que diferem entre os clipes do lote. */
export function Seg({ value, options, onPick, label, multi, mixed }: { value: string | string[]; options: Array<[string, string, string?]>; onPick: (v: string) => void; label: string; multi?: boolean; mixed?: string[] }) {
  const mix = (v: string) => Boolean(mixed?.includes(v));
  const on = (v: string) => !mix(v) && (Array.isArray(value) ? value.includes(v) : value === v);
  return (
    <span className="cs-seg" role={multi ? 'group' : 'radiogroup'} aria-label={label}>
      {options.map(([v, l, title]) => (
        <button key={v} type="button" role={multi ? undefined : 'radio'} aria-checked={multi ? undefined : on(v)} aria-pressed={multi ? (mix(v) ? 'mixed' : on(v)) : undefined}
          className={on(v) ? 'is-on' : ''} style={mix(v) ? MIXED_STYLE : undefined} title={mix(v) ? `${title || l}: ${MIXED_HINT}` : title || l} onClick={() => onPick(v)}>{l}</button>
      ))}
    </span>
  );
}

export function ToggleRow({ mixed, ...props }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean; mixed?: boolean }) {
  return <div className="cs-row cs-row--toggle"><Toggle {...props} {...(mixed ? { label: `${props.label} · misto`, hint: `${props.label}: ${MIXED_HINT}` } : null)} /></div>;
}

export function ColorRow({ label, value, onLive, onCommit, mixed }: { label: string; value: string; onLive: (v: string) => void; onCommit: (v: string) => void; mixed?: boolean }) {
  return <Row label={label} hint={mixed ? `${label}: ${MIXED_HINT}` : undefined}><ColorField label={label} value={value} mixed={mixed} onChange={onLive} onCommit={onCommit} /></Row>;
}

export function Actions({ children }: { children: ReactNode }) { return <div className="cs-actions">{children}</div>; }
export function Note({ children, tone }: { children: ReactNode; tone?: 'warn' | 'error' | 'ok' }) {
  return <div className={`cs-note${tone ? ` cs-note--${tone}` : ''}`}>{children}</div>;
}
export { IconButton };
