// Acabamento profissional no Inspetor: curva de interpolação (editor com alças), desfoque de movimento e trajetória,
// look por LUT (.cube) e igualar cor, estabilização. Todos usam as mesmas operações e ferramentas do MCP
// (setClip, moveKeyframe, color_grade, stabilize): o que se ajusta aqui é o que o agente lê e a exportação aplica.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Section, Button, IconButton, Badge, ProgressBar, Spinner } from '../../ds/components';
import { Popover } from '../../ds/overlays';
import { state, api, toast, type Clip } from 'legacy:store';
import { stabState, retryStabilize } from 'legacy:stabilize';
import { NumRow, Row, Seg, ToggleRow, SelectRow, Note, Actions } from './controls';
import { liveRender, send, setClip, useTick } from './edit';

/* ══════════════ Curva de interpolação ══════════════ */

type Motion = { parse: (e: unknown) => { key: string } | null; ease: (e: string, p: number) => number; overshoots: (e: string) => boolean };
const M = (): Motion | null => (window as any).CSMotion || null;
const FAMILIES: Array<[string, string]> = [['sine', 'Seno'], ['quad', 'Quadrática'], ['cubic', 'Cúbica'], ['quart', 'Quártica'], ['quint', 'Quíntica'], ['expo', 'Exponencial'], ['circ', 'Circular'], ['back', 'Recuo (passa e volta)'], ['elastic', 'Elástica'], ['bounce', 'Quique']];
const SPECIAL: Array<[string, string]> = [['linear', 'Linear'], ['ease', 'Suave'], ['hold', 'Manter'], ['spring(0.3)', 'Mola'], ['steps(4)', 'Degraus'], ['cubic-bezier(0.2,0,0,1)', 'Alças livres']];
type Parsed = { mode: 'linear' | 'ease' | 'hold' | 'family' | 'bezier' | 'spring' | 'steps'; family?: string; dir?: string; arg?: number; bez?: number[] };

function parseEasing(e: string): Parsed {
  const key = M()?.parse(e)?.key || 'linear';
  if (key === 'linear' || key === 'ease' || key === 'hold') return { mode: key };
  let m = /^cubic-bezier\(([^)]*)\)$/.exec(key); if (m) return { mode: 'bezier', bez: m[1].split(',').map(Number) };
  m = /^spring\(([^)]*)\)$/.exec(key); if (m) return { mode: 'spring', arg: Number(m[1]) };
  m = /^steps\((\d+)\)$/.exec(key); if (m) return { mode: 'steps', arg: Number(m[1]) };
  m = /^([a-z]+)-(in-out|in|out)(?:\(([^)]*)\))?$/.exec(key);
  if (m) return { mode: 'family', family: m[1], dir: m[2], arg: m[3] !== undefined ? Number(m[3]) : m[1] === 'back' ? 1.70158 : undefined };
  return { mode: 'linear' };
}
const r3 = (v: number) => Math.round(v * 1000) / 1000;
function build(p: Parsed): string {
  if (p.mode === 'family') return p.family === 'back' && p.arg !== undefined && Math.abs(p.arg - 1.70158) > 0.001 ? `back-${p.dir}(${r3(p.arg)})` : `${p.family}-${p.dir}`;
  if (p.mode === 'bezier') return `cubic-bezier(${(p.bez || [0.2, 0, 0, 1]).map(r3).join(',')})`;
  if (p.mode === 'spring') return `spring(${r3(p.arg ?? 0.3)})`;
  if (p.mode === 'steps') return `steps(${Math.round(p.arg ?? 4)})`;
  return p.mode;
}
export const easingLabel = (e: string) => {
  const p = parseEasing(e);
  if (p.mode === 'family') return `${FAMILIES.find(f => f[0] === p.family)?.[1].split(' ')[0]} ${p.dir === 'in' ? '↗' : p.dir === 'out' ? '↘' : '↔'}`;
  return ({ linear: 'Linear', ease: 'Suave', hold: 'Manter', bezier: 'Alças', spring: 'Mola', steps: 'Degraus' } as Record<string, string>)[p.mode];
};

/** Traço da curva (0..1 no tempo) num retângulo; y cresce para cima e acomoda overshoot. */
function curvePath(e: string, w: number, h: number, pad: number, range: [number, number], n = 48) {
  const m = M(); if (!m) return '';
  const [lo, hi] = range, pts: string[] = [];
  for (let i = 0; i <= n; i++) {
    const p = i / n, v = e === 'hold' ? (i === n ? 1 : 0) : m.ease(e, p);
    pts.push(`${(pad + p * (w - 2 * pad)).toFixed(1)},${(h - pad - ((v - lo) / (hi - lo)) * (h - 2 * pad)).toFixed(1)}`);
  }
  return `M${pts.join('L')}`;
}
const rangeOf = (e: string): [number, number] => {
  const m = M(); if (!m || !m.overshoots(e)) return [0, 1];
  let lo = 0, hi = 1; for (let i = 0; i <= 64; i++) { const v = m.ease(e, i / 64); lo = Math.min(lo, v); hi = Math.max(hi, v); }
  return [Math.max(-1, lo - 0.05), Math.min(2, hi + 0.05)];
};

function MiniCurve({ e, w = 26, h = 18 }: { e: string; w?: number; h?: number }) {
  return <svg className="cs-ease-mini" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true"><path d={curvePath(e, w, h, 2.5, rangeOf(e), 24)} /></svg>;
}

/** Botão da interpolação (mostra a curva) com o editor em popover. */
export function EasingButton({ value, onPick, disabled }: { value: string; onPick: (e: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const e = M()?.parse(value)?.key || 'linear';
  return (
    <Popover open={open} onOpenChange={setOpen} width={300} align="end"
      trigger={<button type="button" className="cs-ease-btn" disabled={disabled} aria-label={`Interpolação: ${easingLabel(e)}`} title={easingLabel(e)}><MiniCurve e={e} /></button>}>
      <EasingEditor value={e} onPick={v => onPick(v)} />
    </Popover>
  );
}

function EasingEditor({ value, onPick }: { value: string; onPick: (e: string) => void }) {
  const [cur, setCur] = useState(value);
  useEffect(() => setCur(value), [value]);
  const p = parseEasing(cur);
  const pick = (e: string, commitNow = true) => { setCur(e); if (commitNow) onPick(e); };
  const dir = p.mode === 'family' ? p.dir! : 'out';
  const W = 268, H = 150, PAD = 14;
  const range: [number, number] = p.mode === 'bezier' ? [Math.min(0, ...(p.bez || []).filter((_, i) => i % 2)) - 0.05, Math.max(1, ...(p.bez || []).filter((_, i) => i % 2)) + 0.05] : rangeOf(cur);
  const toXY = (x: number, y: number) => [PAD + x * (W - 2 * PAD), H - PAD - ((y - range[0]) / (range[1] - range[0])) * (H - 2 * PAD)];
  const svg = useRef<SVGSVGElement>(null);
  const drag = (idx: 0 | 1) => (ev: React.PointerEvent) => {
    ev.preventDefault();
    const el = svg.current!, rect = el.getBoundingClientRect(), [lo, hi] = range;
    const move = (e: PointerEvent) => {
      const x = Math.min(1, Math.max(0, ((e.clientX - rect.left) / rect.width * W - PAD) / (W - 2 * PAD)));
      const y = Math.min(2, Math.max(-1, lo + ((H - PAD - (e.clientY - rect.top) / rect.height * H) / (H - 2 * PAD)) * (hi - lo)));
      const b = [...(parseEasing(cur).bez || [0.2, 0, 0, 1])]; b[idx * 2] = x; b[idx * 2 + 1] = y;
      setCur(build({ mode: 'bezier', bez: b }));
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); setCur(c => { onPick(c); return c; }); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  const [g0, g1] = [toXY(0, 0), toXY(1, 1)];
  return (
    <div className="cs-ease">
      <svg ref={svg} className="cs-ease__graph" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Curva ${easingLabel(cur)}`}>
        <rect x={PAD} y={toXY(0, 1)[1]} width={W - 2 * PAD} height={toXY(0, 0)[1] - toXY(0, 1)[1]} className="cs-ease__box" />
        <line x1={g0[0]} y1={g0[1]} x2={g1[0]} y2={g1[1]} className="cs-ease__diag" />
        <path d={curvePath(cur, W, H, PAD, range, 96)} className="cs-ease__curve" />
        {p.mode === 'bezier' && p.bez && ([0, 1] as const).map(i => {
          const [ax, ay] = toXY(i, i), [hx, hy] = toXY(p.bez![i * 2], p.bez![i * 2 + 1]);
          return <g key={i}><line x1={ax} y1={ay} x2={hx} y2={hy} className="cs-ease__arm" /><circle cx={hx} cy={hy} r={6} className="cs-ease__handle" onPointerDown={drag(i)} role="slider" aria-label={`Alça ${i + 1}`} aria-valuenow={p.bez![i * 2 + 1]} tabIndex={0} /></g>;
        })}
      </svg>
      <div className="cs-ease__row">
        {SPECIAL.map(([e, label]) => {
          const on = p.mode === parseEasing(e).mode;
          return <button key={e} type="button" className={`cs-ease__chip${on ? ' is-on' : ''}`} title={label} aria-pressed={on} onClick={() => pick(on ? cur : e)}><MiniCurve e={e} /></button>;
        })}
      </div>
      <Seg label="Direção da curva" value={dir} options={[['in', 'Entrada'], ['out', 'Saída'], ['in-out', 'Ambas']]}
        onPick={d => pick(build({ mode: 'family', family: p.mode === 'family' ? p.family : 'cubic', dir: d, arg: p.mode === 'family' ? p.arg : undefined }))} />
      <div className="cs-ease__grid">
        {FAMILIES.map(([f, label]) => {
          const e = build({ mode: 'family', family: f, dir }), on = p.mode === 'family' && p.family === f;
          return <button key={f} type="button" className={`cs-ease__chip${on ? ' is-on' : ''}`} title={label} aria-pressed={on} onClick={() => pick(build({ mode: 'family', family: f, dir, arg: on ? p.arg : undefined }))}><MiniCurve e={e} /></button>;
        })}
      </div>
      {p.mode === 'family' && p.family === 'back' && <NumRow label="Recuo" value={p.arg ?? 1.70158} spec={{ min: 0, max: 4, step: 0.05, digits: 2, reset: 1.70158, hardMin: 0, hardMax: 4 }}
        onLive={v => pick(build({ ...p, arg: v }), false)} onSend={(v, final) => { if (final) pick(build({ ...p, arg: v })); }} />}
      {p.mode === 'spring' && <NumRow label="Quique" value={p.arg ?? 0.3} spec={{ min: 0, max: 0.8, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0.3, hardMin: 0, hardMax: 0.8 }}
        onLive={v => pick(build({ mode: 'spring', arg: v }), false)} onSend={(v, final) => { if (final) pick(build({ mode: 'spring', arg: v })); }} />}
      {p.mode === 'steps' && <NumRow label="Degraus" value={p.arg ?? 4} spec={{ min: 1, max: 24, step: 1, digits: 0, reset: 4, hardMin: 1, hardMax: 60 }}
        onLive={v => pick(build({ mode: 'steps', arg: v }), false)} onSend={(v, final) => { if (final) pick(build({ mode: 'steps', arg: v })); }} />}
      <code className="cs-ease__key" title="Como o agente e o projeto gravam esta curva">{cur}</code>
    </div>
  );
}

/* ══════════════ Desfoque de movimento e trajetória ══════════════ */

export function MotionSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const c = clip as Clip & { motionBlur?: { shutter: number; samples: number } | null; motionPath?: { mode: string; tension: number; orient?: boolean; orientOffset?: number } | null };
  const mb = c.motionBlur || null, mp = c.motionPath || null;
  const kx = clip.keyframes?.x || [], ky = clip.keyframes?.y || [];
  const pathReady = kx.length >= 2 && kx.length === ky.length && kx.every((k, i) => Math.abs(k.t - ky[i].t) < 0.0005);
  const live = (patch: Record<string, unknown>) => { Object.assign(c, patch); liveRender(clip); };
  return (
    <Section id="insp-motion" title="Movimento" defaultOpen={Boolean(mb || mp)} badge={mb || mp ? <Badge tone="accent">{[mb && 'blur', mp && 'arco'].filter(Boolean).join(' · ')}</Badge> : undefined}>
      <ToggleRow label="Desfoque de movimento" checked={Boolean(mb)} disabled={locked} onChange={v => void setClip(clip, { motionBlur: v ? { shutter: 180, samples: 12 } : null }, v ? 'Desfoque de movimento' : 'Sem desfoque de movimento')} />
      {mb && <>
        <NumRow label="Obturador" value={mb.shutter} disabled={locked} spec={{ min: 15, max: 720, step: 15, digits: 0, unit: '°', reset: 180, hardMin: 15, hardMax: 720 }}
          onLive={v => live({ motionBlur: { ...mb, shutter: v } })} onSend={(v, final) => send(`${clip.id}:mb`, { type: 'setClip', clipId: clip.id, motionBlur: { ...mb, shutter: v } }, 'Obturador', final)} />
        <NumRow label="Amostras" value={mb.samples} disabled={locked} spec={{ min: 2, max: 32, step: 1, digits: 0, reset: 12, hardMin: 2, hardMax: 32 }}
          onLive={v => live({ motionBlur: { ...mb, samples: v } })} onSend={(v, final) => send(`${clip.id}:mb`, { type: 'setClip', clipId: clip.id, motionBlur: { ...mb, samples: v } }, 'Amostras do desfoque', final)} />
      </>}
      <ToggleRow label="Trajetória curva" checked={Boolean(mp)} disabled={locked} onChange={v => void setClip(clip, { motionPath: v ? { mode: 'smooth', tension: 0 } : null }, v ? 'Trajetória curva' : 'Trajetória reta')} />
      {mp && <>
        {!pathReady && <Note tone="warn">Precisa de keyframes de X e Y nos mesmos instantes.</Note>}
        <NumRow label="Tensão" value={mp.tension || 0} disabled={locked} spec={{ min: -1, max: 1, step: 0.05, digits: 2, reset: 0, hardMin: -1, hardMax: 1 }}
          onLive={v => live({ motionPath: { ...mp, tension: v } })} onSend={(v, final) => send(`${clip.id}:mp`, { type: 'setClip', clipId: clip.id, motionPath: { ...mp, tension: v } }, 'Tensão da trajetória', final)} />
        <ToggleRow label="Girar com o caminho" checked={Boolean(mp.orient)} disabled={locked} onChange={v => void setClip(clip, { motionPath: { ...mp, orient: v } }, 'Orientação na trajetória')} />
        {mp.orient && <NumRow label="Ângulo extra" value={mp.orientOffset || 0} disabled={locked} spec={{ min: -180, max: 180, step: 1, digits: 0, unit: '°', reset: 0 }}
          onLive={v => live({ motionPath: { ...mp, orientOffset: v } })} onSend={(v, final) => send(`${clip.id}:mp`, { type: 'setClip', clipId: clip.id, motionPath: { ...mp, orientOffset: v } }, 'Ângulo na trajetória', final)} />}
      </>}
    </Section>
  );
}

/* ══════════════ Look: LUT e igualar cor ══════════════ */

type LutItem = { name: string; title?: string | null; size?: number; inLibrary?: boolean; inProject?: boolean; usedBy?: Array<{ clipId: string }> };
const grade = <T,>(args: Record<string, unknown>) => api<T>('/finishing', { json: { tool: 'color_grade', projectId: state.projectId, ...args } });
let lutCache: { projectId: string; luts: LutItem[]; at: number } | null = null;

export function LookSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const lut = clip.color?.lut?.id ? undefined : clip.color?.lut as { name: string; intensity: number } | undefined;
  const [luts, setLuts] = useState<LutItem[]>(() => (lutCache?.projectId === state.projectId ? lutCache.luts : []));
  const [busy, setBusy] = useState<'' | 'import' | 'match'>('');
  const [ref, setRef] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const load = async (force = false) => {
    if (!force && lutCache?.projectId === state.projectId && Date.now() - lutCache.at < 15000) { setLuts(lutCache.luts); return; }
    try { const r = await grade<{ luts: LutItem[] }>({ action: 'luts' }); lutCache = { projectId: state.projectId!, luts: r.luts || [], at: Date.now() }; setLuts(lutCache.luts); } catch {}
  };
  useEffect(() => { void load(); }, [clip.id]);
  const others = useMemo(() => (state.timeline?.clips || []).filter(c => c.id !== clip.id && (c.type === 'video' || c.type === 'image') && c.mediaName), [clip.id, state.timeline?.revision]);
  const apply = async (name: string) => {
    if (!name) { await grade({ action: 'remove', clipIds: [clip.id] }); toast('LUT removida'); return; }
    await grade({ action: 'apply', clipIds: [clip.id], name, intensity: lut?.intensity ?? 1 }); toast(`LUT ${name}`);
  };
  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setBusy('import');
    try { const text = await f.text(); const r = await grade<{ name: string }>({ action: 'import', text, name: f.name }); await load(true); await apply(r.name); }
    catch (err: any) { toast(err?.message || 'Não consegui ler esse .cube', true); }
    finally { setBusy(''); if (file.current) file.current.value = ''; }
  };
  const match = async () => {
    if (!ref) return;
    setBusy('match');
    try {
      const r = await grade<{ results: Array<{ before: number; after: number }> }>({ action: 'match', clipIds: [clip.id], reference: { clipId: ref } });
      const d = r.results?.[0];
      toast(d && Number.isFinite(d.before) && Number.isFinite(d.after) ? `Cor igualada · ${d.before.toFixed(1)} → ${d.after.toFixed(1)}` : 'Cor igualada');
      await load(true);
    } catch (err: any) { toast(err?.message || 'Não consegui igualar', true); }
    finally { setBusy(''); }
  };
  const options: Array<[string, string]> = [['', 'Sem LUT'], ...luts.map(l => [l.name, l.name.replace(/\.cube$/i, '')] as [string, string])];
  if (lut && !luts.some(l => l.name === lut.name)) options.push([lut.name, lut.name.replace(/\.cube$/i, '')]);
  return (
    <Section id="insp-look" title="Igualar cor e LUT da biblioteca" defaultOpen={Boolean(lut)} badge={lut ? <Badge tone="accent">LUT</Badge> : undefined}
      actions={<IconButton icon="plus" size="sm" label="Importar LUT .cube" disabled={locked || busy !== ''} onClick={() => file.current?.click()} />}>
      <input ref={file} type="file" accept=".cube" hidden onChange={e => void onFile(e.target.files?.[0])} />
      <SelectRow label="LUT" value={lut?.name || ''} options={options} onChange={v => void apply(v)} />
      {lut && <NumRow label="Intensidade" value={lut.intensity ?? 1} disabled={locked} spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 1 }}
        onLive={v => { (clip.color as any).lut = { ...lut, intensity: v }; liveRender(clip); }}
        onSend={(v, final) => send(`${clip.id}:lut`, { type: 'setClip', clipId: clip.id, color: { ...(clip.color || {}), lut: { name: lut.name, intensity: v } } }, 'Intensidade da LUT', final)} />}
      {busy === 'import' && <ProgressBar indeterminate label="Importando LUT" />}
      {others.length > 0 && <>
        <div className="cs-group-label">Igualar a</div>
        <Row label="Referência">
          <select className="cs-select" aria-label="Clipe de referência" value={ref} onChange={e => setRef(e.target.value)}>
            <option value="">Escolher plano…</option>
            {others.map(o => <option key={o.id} value={o.id}>{(o as any).label || state.medias.find(m => m.name === o.mediaName)?.displayName || o.mediaName} · {o.start.toFixed(1)}s</option>)}
          </select>
        </Row>
        <Actions><Button size="sm" icon={busy === 'match' ? undefined : 'sparkle'} disabled={locked || !ref || busy !== ''} onClick={() => void match()}>{busy === 'match' ? <><Spinner /> Igualando</> : 'Igualar cor'}</Button></Actions>
      </>}
    </Section>
  );
}

/* ══════════════ Estabilização ══════════════ */

type Shake = { available?: boolean; reason?: string; shakePct: number; peakPct?: number; panPctPerSec?: number; note?: string; recommendation?: { stabilize: boolean; mode?: string; strength?: number; zoom?: string; reasons?: string[] } | null };
const stab = <T,>(args: Record<string, unknown>) => api<T>('/finishing', { json: { tool: 'stabilize', projectId: state.projectId, ...args } });
const shakes = new Map<string, Shake>();

export function StabilizeSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  useTick(['stabilize', 'timeline']);
  const s = (clip.video as any)?.stabilize as { mode: string; strength: number; zoom: string } | undefined;
  const st = stabState(clip);
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState<Shake | null>(() => shakes.get(`${state.projectId}|${clip.id}`) || null);
  useEffect(() => { setShake(shakes.get(`${state.projectId}|${clip.id}`) || null); }, [clip.id]);
  const applyWith = async (patch: Partial<{ mode: string; strength: number; zoom: string }>, label = 'Estabilização') => {
    const next = { mode: 'smooth', strength: 0.6, zoom: 'static', ...(s || {}), ...patch };
    try { await stab({ action: 'apply', clipIds: [clip.id], ...next }); toast(label); }
    catch (err: any) { toast(err?.message || 'Não consegui estabilizar', true); }
  };
  const analyze = async () => {
    setBusy(true);
    try {
      const r = await stab<{ clips: Shake[] }>({ action: 'analyze', clipIds: [clip.id] });
      const m = r.clips?.[0] || null; if (m) { shakes.set(`${state.projectId}|${clip.id}`, m); setShake(m); }
    } catch (err: any) { toast(err?.message || 'Não consegui medir', true); }
    finally { setBusy(false); }
  };
  const tone = !shake || shake.available === false ? 'neutral' : shake.shakePct >= 0.45 ? 'warn' : shake.shakePct >= 0.12 ? 'info' : 'ok';
  const badge = s ? (st.status === 'ready' ? <Badge tone="ok">pronto</Badge> : st.status === 'failed' ? <Badge tone="danger">falhou</Badge> : <Badge tone="info">gerando</Badge>) : undefined;
  return (
    <Section id="insp-stabilize" title="Estabilização" defaultOpen={Boolean(s)} badge={badge}>
      <ToggleRow label="Estabilizar" checked={Boolean(s)} disabled={locked}
        onChange={v => v ? void applyWith(shake?.recommendation?.stabilize ? { mode: shake.recommendation.mode, strength: shake.recommendation.strength, zoom: shake.recommendation.zoom } : {}, 'Estabilizando') : void stab({ action: 'remove', clipIds: [clip.id] }).then(() => toast('Estabilização desligada'))} />
      {s && <>
        <Row label="Modo"><Seg label="Modo de estabilização" value={s.mode} options={[['smooth', 'Suave'], ['tripod', 'Tripé']]} onPick={v => void applyWith({ mode: v })} /></Row>
        <NumRow label="Força" value={s.strength} disabled={locked} spec={{ min: 0, max: 1, step: 0.05, scale: 100, digits: 0, unit: '%', reset: 0.6, hardMin: 0, hardMax: 1 }}
          onLive={() => {}} onSend={(v, final) => { if (final) void applyWith({ strength: v }); }} />
        <Row label="Borda"><Seg label="Zoom da estabilização" value={s.zoom} options={[['static', 'Zoom fixo'], ['adaptive', 'Adaptável'], ['none', 'Sem zoom']]} onPick={v => void applyWith({ zoom: v })} /></Row>
        {(st.status === 'queued' || st.status === 'rendering' || st.status === 'unknown') && <ProgressBar value={typeof st.progress === 'number' ? st.progress * 100 : undefined} indeterminate={typeof st.progress !== 'number'} label="Gerando vídeo estabilizado" />}
        {st.status === 'failed' && <Note tone="warn">{String(st.error || 'A geração falhou.')} <button type="button" className="cs-link" onClick={() => retryStabilize(clip)}>Tentar de novo</button></Note>}
      </>}
      <Actions>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void analyze()}>{busy ? <><Spinner /> Medindo</> : 'Medir tremida'}</Button>
        {shake && shake.available !== false && <Badge tone={tone as any} title="Tremida: desvio do caminho da câmera, em % da largura">{shake.shakePct.toFixed(2)}%</Badge>}
      </Actions>
      {shake?.available === false && <Note tone="warn">{shake.reason}</Note>}
      {shake?.recommendation?.reasons?.length ? <Note>{shake.recommendation.reasons[0]}</Note> : null}
    </Section>
  );
}
