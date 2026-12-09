// Componentes base do design system do Phanes.
// Densos (controles de 24–28 px), acessíveis (foco visível, rótulos, teclado) e sem estado próprio de domínio.
import {
  createContext, forwardRef, useCallback, useContext, useEffect, useId, useRef, useState,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes
} from 'react';
import * as Tip from '@radix-ui/react-tooltip';
import { Icon } from './Icon';

const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

/* ---------- Botões ---------- */
type Variant = 'default' | 'primary' | 'ghost' | 'danger' | 'subtle';
type Size = 'sm' | 'md';
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant; size?: Size; icon?: string; loading?: boolean; kbd?: string;
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'default', size = 'md', icon, loading, kbd, className, children, disabled, type = 'button', ...rest }, ref) {
  return (
    <button ref={ref} type={type} className={cx('cs-btn', `cs-btn--${variant}`, `cs-btn--${size}`, loading && 'is-loading', className)}
      disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Spinner size={12} /> : icon ? <Icon name={icon} size={size === 'sm' ? 13 : 14} /> : null}
      {children != null && <span className="cs-btn__label">{children}</span>}
      {kbd && <Kbd>{kbd}</Kbd>}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: string; label: string; size?: Size; active?: boolean; tooltip?: ReactNode; badge?: ReactNode;
}
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, size = 'md', active, tooltip, badge, className, type = 'button', ...rest }, ref) {
  const btn = (
    <button ref={ref} type={type} aria-label={label} aria-pressed={active ?? undefined}
      className={cx('cs-iconbtn', `cs-iconbtn--${size}`, active && 'is-active', className)} {...rest}>
      <Icon name={icon} size={size === 'sm' ? 14 : 16} />
      {badge != null && <span className="cs-iconbtn__badge">{badge}</span>}
    </button>
  );
  return <Tooltip content={tooltip ?? label}>{btn}</Tooltip>;
});

/** Botão que executa uma ação assíncrona e mostra o estado (evita "botões que não respondem"). */
export function AsyncButton({ onRun, children, ...rest }: Omit<ButtonProps, 'onClick'> & { onRun: () => Promise<unknown> | unknown }) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  return <Button {...rest} loading={busy} onClick={async () => {
    setBusy(true);
    try { await onRun(); } finally { if (mounted.current) setBusy(false); }
  }}>{children}</Button>;
}

/* ---------- Tooltip ---------- */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return <Tip.Provider delayDuration={450} skipDelayDuration={200}>{children}</Tip.Provider>;
}
export function Tooltip({ content, children, side = 'bottom' }: { content: ReactNode; children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right' }) {
  if (!content) return <>{children}</>;
  return (
    <Tip.Root>
      <Tip.Trigger asChild>{children}</Tip.Trigger>
      <Tip.Portal>
        <Tip.Content className="cs-tooltip" side={side} sideOffset={6} collisionPadding={8}>{content}</Tip.Content>
      </Tip.Portal>
    </Tip.Root>
  );
}

/* ---------- Campos ---------- */
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { icon?: string }>(function Input({ icon, className, ...rest }, ref) {
  return (
    <span className={cx('cs-input', icon && 'has-icon', className)}>
      {icon && <Icon name={icon} size={13} className="cs-input__icon" />}
      <input ref={ref} {...rest} />
    </span>
  );
});

export function Select({ options, className, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & { options: Array<{ value: string; label: string }> }) {
  return (
    <span className={cx('cs-select', className)}>
      <select {...rest}>{options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
      <Icon name="chevron" size={12} className="cs-select__chevron" />
    </span>
  );
}

/**
 * Slider com fases distintas: `onStart` (início do arraste), `onChange` (valor temporário, sem persistir)
 * e `onCommit` (soltar o ponteiro ou a tecla — confirma uma única vez). Gesto que termina sem mudar o valor
 * (clique no botão do slider sem arrastar) não confirma nada: chama `onCancel`.
 */
export function Slider({ value, min = 0, max = 100, step = 1, onChange, onCommit, onStart, onCancel, label, disabled }: {
  value: number; min?: number; max?: number; step?: number; label: string; disabled?: boolean;
  onChange: (v: number) => void; onCommit?: (v: number) => void; onStart?: () => void; onCancel?: () => void;
}) {
  const pct = ((Math.min(max, Math.max(min, value)) - min) / (max - min || 1)) * 100;
  const moved = useRef(false); // o valor mudou desde a última confirmação?
  const finish = (el: HTMLInputElement) => {
    const changed = moved.current; moved.current = false;
    if (changed) onCommit?.(Number(el.value)); else onCancel?.();
  };
  return (
    <input type="range" className="cs-slider" aria-label={label} value={Number.isFinite(value) ? value : 0} min={min} max={max} step={step} disabled={disabled}
      style={{ ['--cs-fill' as string]: `${pct}%` }}
      onPointerDown={() => onStart?.()}
      onKeyDown={e => { if (/^(Arrow|Home|End|Page)/.test(e.key)) onStart?.(); }}
      onChange={e => { moved.current = true; onChange(Number(e.target.value)); }}
      onPointerUp={e => finish(e.target as HTMLInputElement)}
      onKeyUp={e => { if (/^(Arrow|Home|End|Page)/.test(e.key)) finish(e.target as HTMLInputElement); }} />
  );
}

/**
 * Campo numérico com arraste horizontal (scrub), setas e digitação — padrão de editores profissionais.
 *  - `onChange` recebe valores temporários (scrub/setas); `onCommit` confirma (soltar, Enter, blur).
 *  - Enquanto o usuário digita, valores vindos de fora (MCP/outra janela) NÃO sobrescrevem o texto: o campo
 *    marca o conflito e mostra o valor externo no tooltip; Esc descarta a digitação.
 *  - Valores fora da faixa são limitados e sinalizados; texto inválido é rejeitado sem alterar nada.
 *  - Só confirma o que o usuário mudou: clique na alça sem arrastar chama `onCancel`; digitar o mesmo valor não
 *    envia nada. Em campo `mixed` (valores diferentes na seleção), todo valor digitado ou arrastado confirma.
 */
export function NumberField({ value, onChange, onCommit, onStart, onCancel, onReset, min = -Infinity, max = Infinity, step = 1, precision = 2, unit, label, disabled, mixed }: {
  value: number; onChange: (v: number) => void; onCommit?: (v: number) => void; onStart?: () => void; onCancel?: () => void; onReset?: () => void;
  min?: number; max?: number; step?: number; precision?: number; unit?: string; label: string; disabled?: boolean; mixed?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [flag, setFlag] = useState<'' | 'clamped' | 'invalid'>('');
  const origin = useRef<number | null>(null);
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  // vírgula decimal, como o resto da interface; finish e as setas já aceitam vírgula ao ler
  const fmt = (v: number) => (Number.isFinite(v) ? (Number(v.toFixed(precision)) || 0).toLocaleString('pt-BR', { maximumFractionDigits: precision, useGrouping: false }) : '');
  const commit = onCommit || onChange;
  const conflict = draft !== null && origin.current !== null && Math.abs(origin.current - value) > 10 ** -precision / 2;
  useEffect(() => { if (!flag) return; const t = setTimeout(() => setFlag(''), 1400); return () => clearTimeout(t); }, [flag]);
  const finish = (raw: string) => {
    const n = Number(raw.replace(',', '.').trim());
    origin.current = null; setDraft(null);
    if (raw.trim() === '' || !Number.isFinite(n)) { setFlag('invalid'); return; }
    const c = clamp(n);
    if (c !== n) setFlag('clamped');
    if (mixed || c !== value) commit(c);
  };
  const startScrub = (ev: React.PointerEvent) => {
    if (ev.button !== 0 || disabled) return;
    const el = ev.currentTarget as HTMLElement;
    const x0 = ev.clientX, v0 = value;
    let last = v0, moved = false;
    try { el.setPointerCapture(ev.pointerId); } catch { /* ponteiro sintético ou já liberado */ }
    onStart?.();
    const move = (e: PointerEvent) => {
      const fine = e.altKey ? 0.1 : e.shiftKey ? 10 : 1;
      const steps = Math.round((e.clientX - x0) / 2);
      if (!steps && !moved) return; // tremor do clique: ainda não é um arraste
      last = clamp(Number((v0 + steps * step * fine).toFixed(Math.max(precision, 3))));
      moved = true; onChange(last);
    };
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); el.classList.remove('is-scrubbing');
      if (moved) commit(last); else onCancel?.();
    };
    el.classList.add('is-scrubbing');
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const tip = conflict ? `Alterado externamente para ${fmt(value)}${unit ? ` ${unit}` : ''} — Esc descarta sua digitação`
    : flag === 'clamped' ? `Limitado a ${fmt(min)}–${fmt(max)}` : flag === 'invalid' ? 'Valor inválido' : undefined;
  return (
    <span className={cx('cs-number', flag && `is-${flag}`, conflict && 'is-conflict', disabled && 'is-disabled')} title={tip}>
      <span className="cs-number__scrub" role="slider" tabIndex={-1} aria-label={`Arrastar ${label}`} aria-valuenow={Number.isFinite(value) ? value : undefined}
        aria-valuemin={Number.isFinite(min) ? min : undefined} aria-valuemax={Number.isFinite(max) ? max : undefined}
        onPointerDown={startScrub} onDoubleClick={() => onReset?.()}>
        <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M4 3L1 6l3 3M8 3l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
      </span>
      <input aria-label={label} inputMode="decimal" disabled={disabled} aria-invalid={flag === 'invalid' || undefined}
        value={draft ?? (mixed ? '' : fmt(value))} placeholder={mixed ? '—' : undefined}
        onFocus={e => e.currentTarget.select()}
        onChange={e => { if (draft === null) origin.current = value; setDraft(e.target.value); }}
        onBlur={() => { if (draft !== null) finish(draft); }}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); if (draft !== null) finish(draft); (e.target as HTMLInputElement).blur(); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); origin.current = null; setDraft(null); (e.target as HTMLInputElement).blur(); }
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault(); e.stopPropagation();
            const base = draft !== null ? Number(draft.replace(',', '.')) : value;
            const next = clamp((Number.isFinite(base) ? base : value) + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.altKey ? 0.1 : e.shiftKey ? 10 : 1));
            origin.current = null; setDraft(null);
            if (mixed || next !== value) { onChange(next); commit(next); }
          }
        }} />
      {unit && <span className="cs-number__unit">{unit}</span>}
    </span>
  );
}

/** Interruptor acessível (checkbox com papel de switch). */
export function Toggle({ checked, onChange, label, disabled, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; hint?: string }) {
  return (
    <label className={cx('cs-toggle', disabled && 'is-disabled')} title={hint}>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span className="cs-toggle__track" aria-hidden="true"><span /></span>
      <span className="cs-toggle__label">{label}</span>
    </label>
  );
}

const HEX6 = /^#[0-9a-f]{6}$/i;
/**
 * Cor: amostra (seletor nativo) + hexadecimal editável. `onChange` contínuo, `onCommit` ao confirmar.
 * Só confirma o que o usuário mudou: sair da amostra sem escolher cor (Tab) não envia nada. `mixed` = valores
 * diferentes na seleção (o hexadecimal fica vazio até o usuário escolher uma cor).
 */
export function ColorField({ value, onChange, onCommit, label, mixed }: { value: string; onChange: (v: string) => void; onCommit?: (v: string) => void; label: string; mixed?: boolean }) {
  const safe = HEX6.test(value || '') ? value : '#ffffff';
  const [draft, setDraft] = useState<string | null>(null);
  const picked = useRef(false); // a amostra mudou desde a última confirmação?
  const done = onCommit || onChange;
  return (
    <span className="cs-color">
      <input type="color" aria-label={label} value={safe} onChange={e => { picked.current = true; onChange(e.target.value); }}
        onBlur={e => { if (!picked.current) return; picked.current = false; done(e.target.value); }} />
      <input className="cs-color__hex" aria-label={`${label} (hexadecimal)`} value={draft ?? (mixed ? '' : safe.toUpperCase())} placeholder={mixed ? '—' : undefined} maxLength={7} spellCheck={false}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => { if (draft !== null) { const v = (draft.startsWith('#') ? draft : `#${draft}`).toLowerCase(); if (HEX6.test(v) && (mixed || v !== String(value || '').toLowerCase())) done(v); setDraft(null); } }}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setDraft(null); (e.target as HTMLInputElement).blur(); } }} />
    </span>
  );
}

/* ---------- Abas segmentadas ---------- */
export function SegmentedTabs<T extends string>({ value, onChange, items, label }: {
  value: T; onChange: (v: T) => void; label: string; items: Array<{ value: T; label?: string; icon?: string; title?: string }>;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKey = (e: React.KeyboardEvent, i: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const n = (i + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
    onChange(items[n].value); refs.current[n]?.focus();
  };
  return (
    <div className="cs-segmented" role="tablist" aria-label={label}>
      {items.map((it, i) => (
        <button key={it.value} ref={el => { refs.current[i] = el; }} role="tab" type="button" aria-selected={value === it.value}
          tabIndex={value === it.value ? 0 : -1} title={it.title || it.label} className={cx(value === it.value && 'is-active')}
          onClick={() => onChange(it.value)} onKeyDown={e => onKey(e, i)}>
          {it.icon && <Icon name={it.icon} size={13} />}{it.label && <span>{it.label}</span>}
        </button>
      ))}
    </div>
  );
}

/* ---------- Indicadores ---------- */
export function Spinner({ size = 14 }: { size?: number }) {
  return <span className="cs-spinner" style={{ width: size, height: size }} role="status" aria-label="Carregando" />;
}
export function ProgressBar({ value, indeterminate, tone = 'accent', label }: { value?: number; indeterminate?: boolean; tone?: 'accent' | 'ok' | 'danger'; label?: string }) {
  const pct = Math.max(0, Math.min(100, value ?? 0));
  return (
    <div className={cx('cs-progress', `cs-progress--${tone}`, indeterminate && 'is-indeterminate')} role="progressbar"
      aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={indeterminate ? undefined : Math.round(pct)}>
      <span style={indeterminate ? undefined : { width: `${pct}%` }} />
    </div>
  );
}
export type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'info';
export function StatusDot({ tone = 'neutral', pulse }: { tone?: Tone; pulse?: boolean }) {
  return <i className={cx('cs-dot', `cs-dot--${tone}`, pulse && 'is-pulsing')} aria-hidden="true" />;
}
export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return <span className={cx('cs-badge', `cs-badge--${tone}`)} title={title}>{children}</span>;
}
export function Kbd({ children }: { children: ReactNode }) { return <kbd className="cs-kbd">{children}</kbd>; }

export function EmptyState({ icon, title, children, action }: { icon?: string; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="cs-empty">
      {icon && <span className="cs-empty__icon"><Icon name={icon} size={22} /></span>}
      <b>{title}</b>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

/* ---------- Mídia ---------- */
export function Thumbnail({ src, alt, ratio = '16 / 10', fallbackIcon = 'film', children }: { src?: string | null; alt: string; ratio?: string; fallbackIcon?: string; children?: ReactNode }) {
  const [state, setState] = useState<'loading' | 'ok' | 'error'>(src ? 'loading' : 'error');
  useEffect(() => { setState(src ? 'loading' : 'error'); }, [src]);
  return (
    <div className={cx('cs-thumb', `is-${state}`)} style={{ aspectRatio: ratio }}>
      {src && state !== 'error' && <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} onLoad={() => setState('ok')} onError={() => setState('error')} />}
      {state === 'error' && <Icon name={fallbackIcon} size={20} className="cs-thumb__fallback" />}
      {children}
    </div>
  );
}

/* ---------- Propriedades ---------- */
/** Verdadeiro dentro de um resultado de busca: as seções aparecem abertas. */
export const ForceOpen = createContext(false);
export function Section({ title, defaultOpen = true, actions, children, id, badge }: { title: string; defaultOpen?: boolean; actions?: ReactNode; children: ReactNode; id?: string; badge?: ReactNode }) {
  const storeKey = id ? `cs-section:${id}` : null;
  const [open, setOpen] = useState(() => {
    if (!storeKey) return defaultOpen;
    try { const v = localStorage.getItem(storeKey); return v === null ? defaultOpen : v === '1'; } catch { return defaultOpen; }
  });
  // busca do inspetor: a seção encontrada aparece aberta, sem mexer na preferência guardada
  const shown = useContext(ForceOpen) || open;
  const bodyId = useId();
  const toggle = useCallback(() => setOpen(o => { const n = !o; if (storeKey) { try { localStorage.setItem(storeKey, n ? '1' : '0'); } catch { /* opcional */ } } return n; }), [storeKey]);
  return (
    <section className={cx('cs-section', shown && 'is-open')}>
      <header>
        <button type="button" aria-expanded={shown} aria-controls={bodyId} onClick={toggle}>
          <Icon name="chevron" size={12} className="cs-section__chevron" /><span>{title}</span>{badge != null && <span className="cs-section__badge">{badge}</span>}
        </button>
        {actions && <span className="cs-section__actions">{actions}</span>}
      </header>
      {shown && <div id={bodyId} className="cs-section__body">{children}</div>}
    </section>
  );
}
export function PropertyRow({ label, children, hint, as = 'label' }: { label: string; children: ReactNode; hint?: string; as?: 'label' | 'div' }) {
  const Tag = as;
  return (
    <Tag className="cs-prop" title={hint}>
      <span className="cs-prop__label">{label}</span>
      <span className="cs-prop__control">{children}</span>
    </Tag>
  );
}
/** Losango de keyframe: vazio (sem animação), contorno (animado, fora de keyframe), cheio (no keyframe). */
export function KeyframeToggle({ state, onToggle, label, disabled }: { state: 'none' | 'animated' | 'on-key'; onToggle: () => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" className={cx('cs-kf', `cs-kf--${state}`)} aria-label={label} aria-pressed={state === 'on-key'} onClick={onToggle} disabled={disabled}
      title={state === 'on-key' ? 'Remover keyframe no playhead' : state === 'animated' ? 'Valor interpolado — adicionar keyframe no playhead' : 'Animar: adicionar keyframe no playhead'}>
      <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M6 1l5 5-5 5-5-5z" /></svg>
    </button>
  );
}
