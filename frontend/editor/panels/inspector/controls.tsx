// Linhas de propriedade do Inspetor: rótulo + slider + campo numérico (scrub) + keyframe + reset,
// com menu de contexto. Ver edit.ts para as fases (begin → live → finish) que evitam centenas de undos.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NumberField, Slider, KeyframeToggle, IconButton, Select, Toggle, ColorField } from '../../ds/components';
import { ContextMenu, type MenuItem } from '../../ds/overlays';
import type { Clip } from 'legacy:store';
import { toggleKeyframe } from 'legacy:store';
import {
  begin, end, kfState, animValue, animLive, animSend, jumpKf, plainValue, plainLive, plainSend, type KfState
} from './edit';

export interface NumSpec {
  min: number; max: number; step?: number; scale?: number; digits?: number; unit?: string;
  hardMin?: number; hardMax?: number; reset?: number;
}

/** Linha numérica genérica. `onLive(v)` aplica sem persistir; `onSend(v, final)` persiste (coalescido). */
export function NumRow({ label, value, spec, onLive, onSend, kf, disabled, hint, extraMenu }: {
  label: string; value: number; spec: NumSpec; disabled?: boolean; hint?: string;
  onLive: (v: number) => void; onSend: (v: number, final: boolean) => void;
  kf?: { state: KfState; toggle: () => void; prev: () => void; next: () => void };
  extraMenu?: MenuItem[];
}) {
  const scale = spec.scale || 1;
  const step = (spec.step || 1) * scale;
  const digits = spec.digits ?? (step < 1 ? 2 : 0);
  // valor temporário exibido durante o gesto (propriedades sem aplicação local, ex.: velocidade)
  const [temp, setTemp] = useState<number | null>(null);
  useEffect(() => { setTemp(null); }, [value]);
  useEffect(() => { if (temp === null) return; const t = setTimeout(() => setTemp(null), 2500); return () => clearTimeout(t); }, [temp]);
  const shown = temp ?? value * scale;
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
  const reset = spec.reset !== undefined ? () => commit(spec.reset! * scale) : undefined;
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
      <div className={`cs-numrow${kf ? '' : ' no-kf'}${kf?.state === 'animated' ? ' is-interpolated' : ''}`} title={hint}>
        <span className="cs-numrow__label" onDoubleClick={reset} title={reset ? `${label} — clique duplo restaura` : label}>{label}</span>
        <Slider label={label} value={shown} min={spec.min * scale} max={spec.max * scale} step={step} disabled={disabled}
          onStart={start} onChange={live} onCommit={commit} />
        <NumberField label={label} value={shown} step={step} precision={digits} unit={spec.unit} disabled={disabled}
          min={spec.hardMin !== undefined ? spec.hardMin * scale : -Infinity} max={spec.hardMax !== undefined ? spec.hardMax * scale : Infinity}
          onStart={start} onChange={live} onCommit={commit} onReset={reset} />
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

/** Propriedade animável do clipe (auto-keyframe quando já animada). */
export function AnimRow({ clip, prop, label, spec, disabled }: { clip: Clip; prop: string; label: string; spec: NumSpec; disabled?: boolean }) {
  return (
    <NumRow label={label} spec={spec} disabled={disabled} value={animValue(clip, prop)}
      onLive={v => animLive(clip, prop, v)}
      onSend={(_v, final) => animSend(clip, prop, label, final)}
      kf={{ state: kfState(clip, prop), toggle: () => { void toggleKeyframe(clip, prop); }, prev: () => jumpKf(clip, prop, -1), next: () => jumpKf(clip, prop, 1) }} />
  );
}

/** Propriedade simples em clip[sec][key]. */
export function PlainRow({ clip, sec, k, label, spec, disabled }: { clip: Clip; sec: string; k: string; label: string; spec: NumSpec; disabled?: boolean }) {
  return (
    <NumRow label={label} spec={spec} disabled={disabled} value={plainValue(clip, sec, k)}
      onLive={v => plainLive(clip, sec, k, v)}
      onSend={(v, final) => plainSend(clip, sec, k, v, label, final)} />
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

export function SelectRow({ label, value, options, onChange, hint }: { label: string; value: string; options: Array<[string, string]>; onChange: (v: string) => void; hint?: string }) {
  return (
    <Row label={label} hint={hint}>
      <Select aria-label={label} value={value} onChange={e => onChange(e.target.value)} options={options.map(([v, l]) => ({ value: v, label: l }))} />
    </Row>
  );
}

/** Grupo de botões exclusivos (ou múltiplos quando `multi`). */
export function Seg({ value, options, onPick, label, multi }: { value: string | string[]; options: Array<[string, string, string?]>; onPick: (v: string) => void; label: string; multi?: boolean }) {
  const on = (v: string) => (Array.isArray(value) ? value.includes(v) : value === v);
  return (
    <span className="cs-seg" role={multi ? 'group' : 'radiogroup'} aria-label={label}>
      {options.map(([v, l, title]) => (
        <button key={v} type="button" role={multi ? undefined : 'radio'} aria-checked={multi ? undefined : on(v)} aria-pressed={multi ? on(v) : undefined}
          className={on(v) ? 'is-on' : ''} title={title || l} onClick={() => onPick(v)}>{l}</button>
      ))}
    </span>
  );
}

export function ToggleRow(props: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return <div className="cs-row cs-row--toggle"><Toggle {...props} /></div>;
}

export function ColorRow({ label, value, onLive, onCommit }: { label: string; value: string; onLive: (v: string) => void; onCommit: (v: string) => void }) {
  return <Row label={label}><ColorField label={label} value={value} onChange={onLive} onCommit={onCommit} /></Row>;
}

export function Actions({ children }: { children: ReactNode }) { return <div className="cs-actions">{children}</div>; }
export function Note({ children, tone }: { children: ReactNode; tone?: 'warn' | 'error' | 'ok' }) {
  return <div className={`cs-note${tone ? ` cs-note--${tone}` : ''}`}>{children}</div>;
}
export { IconButton };
