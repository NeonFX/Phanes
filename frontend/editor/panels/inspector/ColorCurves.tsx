// Curvas (mestre, R, G, B) e HSL por cor do painel de Cor.
// A curva desenhada aqui usa a mesma conta do quadro (CSColorPipeline.sampleCurve); arrastar mexe no clipe local e
// pede um quadro ao player, e soltar envia UMA operação setColor (uma entrada de desfazer).
import { useRef, useState } from 'react';
import { IconButton } from '../../ds/components';
import { commit, type Clip } from 'legacy:store';
import { NumRow, Row, Seg } from './controls';
import { begin, end, liveRender, send } from './edit';

type Pt = [number, number];
type Channel = 'master' | 'r' | 'g' | 'b';
const CHANNELS: Array<[Channel, string]> = [['master', 'Tudo'], ['r', 'R'], ['g', 'G'], ['b', 'B']];
const CH_COLOR: Record<Channel, string> = { master: 'var(--cs-text, #e8e8ea)', r: '#ff6b6b', g: '#51cf66', b: '#5c9dff' };
const STRAIGHT: Pt[] = [[0, 0], [1, 1]];
const BANDS: Array<[string, string, string]> = [
  ['red', 'Vermelho', '#ef4444'], ['orange', 'Laranja', '#f59e0b'], ['yellow', 'Amarelo', '#facc15'], ['green', 'Verde', '#22c55e'],
  ['aqua', 'Ciano', '#22d3ee'], ['blue', 'Azul', '#3b82f6'], ['purple', 'Roxo', '#8b5cf6'], ['magenta', 'Magenta', '#ec4899']
];
const S = 200;
const pipeline = (): any => (window as any).CSColorPipeline || null;
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const r3 = (v: number) => Math.round(v * 1000) / 1000;

function CurveEditor({ clip, disabled }: { clip: Clip; disabled: boolean }) {
  const [ch, setCh] = useState<Channel>('master');
  const [, bump] = useState(0);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ i: number; pts: Pt[]; moved: boolean } | null>(null);
  const curves = ((clip.color as any)?.curves || {}) as Partial<Record<Channel, Pt[]>>;
  const pts: Pt[] = drag.current?.pts || (curves[ch]?.length ? curves[ch]!.map(p => [p[0], p[1]] as Pt) : STRAIGHT);
  const cp = pipeline();

  const at = (ev: { clientX: number; clientY: number }): Pt => {
    const r = svg.current!.getBoundingClientRect();
    return [clamp((ev.clientX - r.left) / r.width), clamp(1 - (ev.clientY - r.top) / r.height)];
  };
  const live = (next: Pt[]) => {
    clip.color = { ...(clip.color || {}), curves: { ...curves, [ch]: next } } as any;
    liveRender(clip);
    bump(n => n + 1);
  };
  const save = (next: Pt[] | null, summary: string) =>
    send(`${clip.id}:color.curves.${ch}`, { type: 'setColor', clipId: clip.id, color: { curves: { [ch]: next } } }, summary, true);

  const down = (ev: React.PointerEvent, index: number | null) => {
    if (disabled) return;
    ev.preventDefault(); ev.stopPropagation();
    let list = pts.map(p => [p[0], p[1]] as Pt), i = index;
    if (i === null) {
      // clique no vazio: ponto novo ali, já em arraste
      if (list.length >= 16) return;
      const p = at(ev);
      i = list.findIndex(q => q[0] > p[0]);
      if (i < 0) i = list.length;
      list.splice(i, 0, [r3(p[0]), r3(p[1])]);
    }
    drag.current = { i, pts: list, moved: index === null };
    begin();
    svg.current!.setPointerCapture(ev.pointerId);
    if (index === null) live(list);
  };
  const move = (ev: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = at(ev), list = d.pts, last = list.length - 1;
    // as pontas só sobem e descem; os pontos do meio ficam entre os vizinhos
    const x = d.i === 0 ? 0 : d.i === last ? 1 : clamp(p[0], list[d.i - 1][0] + 0.01, list[d.i + 1][0] - 0.01);
    list[d.i] = [r3(x), r3(p[1])];
    d.moved = true;
    live(list);
  };
  const up = (ev: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    try { svg.current!.releasePointerCapture(ev.pointerId); } catch { /* já solto */ }
    end();
    if (d.moved) save(d.pts, 'Curva de cor');
    bump(n => n + 1);
  };
  const remove = (i: number) => {
    if (disabled || i === 0 || i === pts.length - 1) return;
    const next = pts.filter((_, k) => k !== i);
    live(next);
    save(next, 'Remover ponto da curva');
  };

  const path = Array.from({ length: 65 }, (_, k) => {
    const x = k / 64, y = cp?.sampleCurve ? cp.sampleCurve(pts, x) : x;
    return `${k ? 'L' : 'M'}${(x * S).toFixed(1)} ${((1 - y) * S).toFixed(1)}`;
  }).join(' ');
  const edited = (c: Channel) => Boolean(curves[c]?.length);

  return (
    <>
      <Row label="Canal">
        <Seg label="Canal da curva" value={ch} options={CHANNELS.map(([v, l]) => [v, edited(v) ? `${l} •` : l] as [string, string])} onPick={v => setCh(v as Channel)} />
        <IconButton icon="reset" size="sm" label="Voltar esta curva à reta" disabled={disabled || !edited(ch)}
          onClick={() => { live(STRAIGHT); save(null, 'Redefinir curva'); }} />
      </Row>
      <svg ref={svg} className={`cs-curve${disabled ? ' is-off' : ''}`} viewBox={`0 0 ${S} ${S}`} role="img"
        aria-label="Curva de cor: clique para criar um ponto, arraste para mover, clique duplo no ponto para remover"
        onPointerDown={ev => down(ev, null)} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        {[0.25, 0.5, 0.75].map(v => <g key={v}>
          <line x1={v * S} y1={0} x2={v * S} y2={S} className="cs-curve__grid" />
          <line x1={0} y1={v * S} x2={S} y2={v * S} className="cs-curve__grid" />
        </g>)}
        <line x1={0} y1={S} x2={S} y2={0} className="cs-curve__ref" />
        <path d={path} fill="none" stroke={CH_COLOR[ch]} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        {pts.map((p, i) => (
          <circle key={i} cx={p[0] * S} cy={(1 - p[1]) * S} r={5} className="cs-curve__pt" style={{ stroke: CH_COLOR[ch] }}
            onPointerDown={ev => down(ev, i)} onDoubleClick={() => remove(i)} />
        ))}
      </svg>
    </>
  );
}

function HslBands({ clip, disabled }: { clip: Clip; disabled: boolean }) {
  const [band, setBand] = useState('red');
  const hsl = ((clip.color as any)?.hsl || {}) as Record<string, { h: number; s: number; l: number }>;
  const cur = hsl[band] || { h: 0, s: 0, l: 0 };
  const name = BANDS.find(b => b[0] === band)![1];
  const slider = (label: string, k: 'h' | 's' | 'l') => (
    <NumRow key={`${band}.${k}`} label={label} value={Number(cur[k] || 0)} disabled={disabled}
      spec={{ min: -100, max: 100, step: 1, reset: 0, hardMin: -100, hardMax: 100 }}
      onLive={v => {
        const now = ((clip.color as any)?.hsl || {}) as typeof hsl;
        clip.color = { ...(clip.color || {}), hsl: { ...now, [band]: { ...(now[band] || { h: 0, s: 0, l: 0 }), [k]: v } } } as any;
        liveRender(clip);
      }}
      onSend={(v, final) => send(`${clip.id}:color.hsl.${band}.${k}`, { type: 'setColor', clipId: clip.id, color: { hsl: { [band]: { [k]: v } } } }, `${name}: ${label.toLowerCase()}`, final)} />
  );
  return (
    <>
      <div className="cs-hsl-bands" role="radiogroup" aria-label="Cor a ajustar">
        {BANDS.map(([id, label, color]) => {
          const v = hsl[id];
          return <button key={id} type="button" role="radio" aria-checked={band === id} title={label} disabled={disabled}
            className={`cs-hsl-band${band === id ? ' is-on' : ''}${v && (v.h || v.s || v.l) ? ' is-set' : ''}`} style={{ background: color }} onClick={() => setBand(id)} />;
        })}
      </div>
      {slider('Matiz', 'h')}
      {slider('Saturação', 's')}
      {slider('Luminância', 'l')}
    </>
  );
}

/** `solo`: há um lote selecionado, mas curvas e HSL editam só o clipe principal (o título avisa). */
export function ColorCurves({ clip, locked, enabled, solo }: { clip: Clip; locked: boolean; enabled: boolean; solo?: boolean }) {
  const col = (clip.color || {}) as any;
  const hasCurves = Boolean(col.curves && Object.keys(col.curves).length);
  const hasHsl = Boolean(col.hsl && Object.keys(col.hsl).length);
  const [open, setOpen] = useState<{ curves: boolean; hsl: boolean }>({ curves: hasCurves, hsl: hasHsl });
  const disabled = locked || !enabled;
  const panel = (key: 'curves' | 'hsl', title: string, has: boolean, body: React.ReactNode) => (
    <div className="cs-subpanel">
      <div className="cs-subpanel__head">
        <button type="button" className="cs-subpanel__toggle" onClick={() => setOpen(o => ({ ...o, [key]: !o[key] }))}>
          {open[key] ? '▾' : '▸'} {title}{has ? ' •' : ''}{solo ? ' · só o clipe principal' : ''}
        </button>
        {open[key] && has && (
          <IconButton icon="reset" size="sm" label={`Redefinir ${title}`} disabled={disabled}
            onClick={() => void commit({ type: 'setColor', clipId: clip.id, color: { [key]: null } }, `Redefinir ${title}`)} />
        )}
      </div>
      {open[key] && <div className="cs-subpanel__body">{body}</div>}
    </div>
  );
  return (
    <>
      {panel('curves', 'Curvas', hasCurves, <CurveEditor clip={clip} disabled={disabled} />)}
      {panel('hsl', 'HSL por cor', hasHsl, <HslBands clip={clip} disabled={disabled} />)}
    </>
  );
}
