// Cena motion no Inspetor: camadas (árvore com visibilidade), propriedades do nó selecionado com keyframes,
// parâmetros da cena e editor de curvas. Edita pelos mesmos caminhos do preview (legacy:motion-studio →
// operação editMotion da timeline), então undo/redo, revisão e o MCP enxergam a mesma coisa.
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { Section, IconButton, Select, Input } from '../../ds/components';
import { Icon } from '../../ds/Icon';
import { state, setPlayhead, fps, type Clip, fmtDecimal, fmtNum } from 'legacy:store';
import * as MS from 'legacy:motion-studio';
import type { MotionNode } from 'legacy:motion-studio';
import { useTick } from './edit';
import { NumRow, Row, ColorRow, Seg, Note, type NumSpec } from './controls';
import './motion-studio.css';

const TYPE_ICON: Record<string, string> = {
  group: 'layers', null: 'target', rect: 'shapes', ellipse: 'shapes', polygon: 'shapes', star: 'star', line: 'edit', path: 'edit',
  text: 'text', image: 'image', video: 'film', particles: 'sparkle', rays: 'sparkle'
};
const TYPE_LABEL: Record<string, string> = {
  group: 'Grupo', null: 'Âncora', rect: 'Retângulo', ellipse: 'Elipse', polygon: 'Polígono', star: 'Estrela', line: 'Linha', path: 'Caminho',
  text: 'Texto', image: 'Imagem', video: 'Vídeo', particles: 'Partículas', rays: 'Raios'
};
const EASES: Array<[string, string, string]> = [
  ['linear', 'Lin', 'Linear'], ['cubic-in-out', 'Suave', 'Suave nas pontas'], ['cubic-out', 'Saída', 'Desacelera'], ['expo-out', 'Expo', 'Desaceleração exponencial'],
  ['back-out(1.6)', 'Passa', 'Passa do ponto e volta'], ['spring(0.3)', 'Mola', 'Mola'], ['hold', 'Fixo', 'Mantém até o próximo']
];
const isBinding = (v: unknown): v is { $p: string } => Boolean(v && typeof v === 'object' && typeof (v as { $p?: unknown }).$p === 'string');
const tplName = (v: unknown) => (typeof v === 'string' ? /^\{\{\s*([\w]+)\s*\}\}$/.exec(v)?.[1] : undefined);

export function MotionSceneSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  useTick(['motion-node', 'livechange']);
  useTick(['playhead'], () => !state.playing);
  if (!MS.available() || !MS.isMotion(clip)) return null;
  const sel = MS.activeNode(clip);
  const node = sel ? MS.nodeById(clip, sel) : null;
  return <>
    <LayersSection clip={clip} locked={locked} sel={sel} />
    {node && <NodeSection key={`${clip.id}:${node.id}`} clip={clip} node={node} locked={locked} />}
    <ParamsSection clip={clip} locked={locked} />
    {node && <CurvesSection key={`c:${clip.id}:${node.id}`} clip={clip} node={node} locked={locked} />}
  </>;
}

/* ------------------------------------------------------------------ camadas */

function LayersSection({ clip, locked, sel }: { clip: Clip; locked: boolean; sel: string | null }) {
  const nodes = (clip.graph as { nodes: MotionNode[] }).nodes;
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const kids = new Map<string, MotionNode[]>();
  for (const n of nodes) { const k = n.parent || ''; if (!kids.has(k)) kids.set(k, []); kids.get(k)!.push(n); }
  const rows: Array<{ n: MotionNode; depth: number }> = [];
  // de cima para baixo = da frente para trás (o último pintado aparece primeiro), como nos editores de camadas
  const walk = (p: string, depth: number) => { for (const n of [...(kids.get(p) || [])].reverse()) { rows.push({ n, depth }); if (kids.has(n.id) && !closed.has(n.id)) walk(n.id, depth + 1); } };
  walk('', 0);
  const selNode = sel ? MS.nodeById(clip, sel) : null;
  const parentFor = () => (selNode ? (selNode.type === 'group' ? selNode.id : selNode.parent || null) : null);
  const W = Number(state.timeline?.settings.width) || 1920, H = Number(state.timeline?.settings.height) || 1080;
  const add = async (raw: Record<string, unknown>, summary: string) => {
    const id = `${String(raw.type)}${Date.now().toString(36).slice(-5)}`;
    await MS.edit(clip, [{ op: 'add', parent: parentFor(), nodes: [{ id, x: W / 2, y: H / 2, ...raw }] }], summary);
    MS.selectNode(clip.id, id);
  };
  const siblings = selNode ? nodes.filter(n => (n.parent || null) === (selNode.parent || null)) : [];
  const idx = selNode ? siblings.indexOf(selNode) : -1;
  const comps = MS.catalog();
  return (
    <Section title="Camadas" id="motion-layers" badge={nodes.length}>
      <div className="ms-layers" role="tree" aria-label="Camadas da cena">
        {rows.map(({ n, depth }) => (
          <div key={n.id} role="treeitem" aria-selected={sel === n.id} aria-expanded={kids.has(n.id) ? !closed.has(n.id) : undefined}
            className={`ms-row${sel === n.id ? ' is-sel' : ''}${n.visible === false ? ' is-hidden' : ''}`}
            style={{ paddingLeft: 4 + depth * 14 }} onClick={() => MS.selectNode(clip.id, n.id)}>
            {kids.has(n.id)
              ? <button type="button" className={`ms-row__fold${closed.has(n.id) ? '' : ' is-open'}`} aria-label={closed.has(n.id) ? 'Expandir' : 'Recolher'}
                onClick={e => { e.stopPropagation(); setClosed(s => { const x = new Set(s); if (x.has(n.id)) x.delete(n.id); else x.add(n.id); return x; }); }}><Icon name="chevron" size={10} /></button>
              : <span className="ms-row__fold" />}
            <Icon name={TYPE_ICON[n.type] || 'shapes'} size={13} className="ms-row__icon" />
            <span className="ms-row__name" title={n.id}>{n.name || (n.type === 'text' ? String(MS.nodeValue(clip, n.id, 'text') ?? 'Texto').slice(0, 28) : TYPE_LABEL[n.type] || n.type)}</span>
            {(n.keyframes && Object.keys(n.keyframes).length > 0) || (Array.isArray(n.anim) && n.anim.length > 0) || (Array.isArray(n.animators) && n.animators.length > 0)
              ? <span className="ms-row__anim" title="Animado" aria-label="Animado">◆</span> : null}
            <button type="button" className="ms-row__eye" aria-label={n.visible === false ? 'Mostrar camada' : 'Ocultar camada'} disabled={locked}
              onClick={e => { e.stopPropagation(); void MS.edit(clip, [{ op: 'update', id: n.id, props: { visible: n.visible === false } }], n.visible === false ? 'Mostrar camada' : 'Ocultar camada'); }}>
              <Icon name={n.visible === false ? 'eyeoff' : 'eye'} size={12} />
            </button>
          </div>
        ))}
        {!rows.length && <Note>Cena vazia. Adicione texto ou forma acima, ou um componente abaixo.</Note>}
      </div>
      <div className="ms-layers__bar">
        <IconButton icon="text" size="sm" label="Adicionar texto" disabled={locked} onClick={() => void add({ type: 'text', text: 'Texto', size: 96, weight: 800, fill: '#F4F1EA' }, 'Adicionar texto')} />
        <IconButton icon="shapes" size="sm" label="Adicionar forma" disabled={locked} onClick={() => void add({ type: 'rect', w: 480, h: 270, radius: 24, fill: '#E8C27A' }, 'Adicionar forma')} />
        <IconButton icon="layers" size="sm" label="Agrupar a camada selecionada" disabled={locked || !sel} onClick={() => sel && void MS.edit(clip, [{ op: 'group', ids: [sel] }], 'Agrupar camada')} />
        <span className="ms-layers__sep" />
        <IconButton icon="copy" size="sm" label="Duplicar" disabled={locked || !sel} onClick={async () => { if (!sel) return; await MS.edit(clip, [{ op: 'duplicate', id: sel, offset: { x: 24, y: 24 } }], 'Duplicar camada'); }} />
        <IconButton icon="chevron" size="sm" className="ms-up" label="Trazer para a frente" disabled={locked || !sel || idx >= siblings.length - 1} onClick={() => sel && void MS.edit(clip, [{ op: 'reorder', id: sel, to: 'forward' }], 'Trazer para a frente')} />
        <IconButton icon="chevron" size="sm" className="ms-down" label="Enviar para trás" disabled={locked || !sel || idx <= 0} onClick={() => sel && void MS.edit(clip, [{ op: 'reorder', id: sel, to: 'backward' }], 'Enviar para trás')} />
        <IconButton icon="trash" size="sm" label="Excluir camada" disabled={locked || !sel} onClick={async () => { if (!sel) return; await MS.edit(clip, [{ op: 'remove', id: sel }], 'Excluir camada'); MS.selectNode(null, null); }} />
        <span className="ms-layers__spacer" />
        <Select aria-label="Inserir componente na cena" value="" disabled={locked}
          onChange={e => { const id = e.target.value; if (id) void MS.edit(clip, [{ op: 'instantiate', component: id, params: {} }], 'Inserir componente'); }}
          options={[{ value: '', label: 'Componente…' }, ...comps.map(c => ({ value: c.id, label: c.label }))]} />
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------------ propriedades do nó */

function useNodeRow(clip: Clip, node: MotionNode) {
  const t = MS.localT(clip);
  const fpsV = fps() || 30;
  return (prop: string, label: string, spec: NumSpec, locked: boolean) => {
    const raw = node[prop];
    const bound = isBinding(raw) ? raw.$p : null;
    const v = Number(MS.nodeValue(clip, node.id, prop) ?? spec.reset ?? 0);
    const keyed = MS.hasNodeKeys(clip, node.id, prop);
    const onKey = keyed && MS.nodeKeyAt(clip, node.id, prop) >= 0;
    const jump = (dir: -1 | 1) => {
      const list = [...(node.keyframes?.[prop] || [])].sort((a, b) => a.t - b.t);
      if (!list.length) return;
      const eps = 0.5 / fpsV;
      const k = dir < 0 ? ([...list].reverse().find(x => x.t < t - eps) || list[list.length - 1]) : (list.find(x => x.t > t + eps) || list[0]);
      setPlayhead(clip.start + k.t);
    };
    return (
      <NumRow key={prop} label={label} spec={spec} value={Number.isFinite(v) ? v : 0} disabled={locked}
        hint={bound ? `Ligado ao parâmetro "${bound}"` : undefined}
        onLive={x => (bound ? MS.setParams(clip, { [bound]: x }, label, false) : MS.setNodeLive(clip, node.id, prop, x))}
        onSend={(x, final) => (bound ? MS.setParams(clip, { [bound]: x }, label, final) : MS.sendNode(clip, node.id, [prop], label, final))}
        kf={bound ? undefined : { state: onKey ? 'on-key' : keyed ? 'animated' : 'none', toggle: () => { void MS.toggleNodeKey(clip, node.id, prop); }, prev: () => jump(-1), next: () => jump(1) }} />
    );
  };
}

function NodeSection({ clip, node, locked }: { clip: Clip; node: MotionNode; locked: boolean }) {
  const row = useNodeRow(clip, node);
  const W = Number(state.timeline?.settings.width) || 1920, H = Number(state.timeline?.settings.height) || 1080;
  const shape = ['rect', 'ellipse', 'polygon', 'star', 'line', 'path'].includes(node.type);
  const media = node.type === 'image' || node.type === 'video';
  const has3d = Boolean(node.rotationX || node.rotationY || node.z || node.keyframes?.rotationX || node.keyframes?.rotationY || node.keyframes?.z);
  const [show3d, setShow3d] = useState(has3d);
  const colorRow = (prop: string, label: string) => {
    const raw = node[prop];
    const bound = isBinding(raw) ? raw.$p : null;
    const v = MS.nodeValue(clip, node.id, prop);
    if (typeof v !== 'string') return null;
    const live = (x: string) => (bound ? MS.setParams(clip, { [bound]: x }, label, false) : MS.setNodeLive(clip, node.id, prop, x));
    const done = (x: string) => (bound ? MS.setParams(clip, { [bound]: x }, label, true) : (MS.setNodeLive(clip, node.id, prop, x), MS.sendNode(clip, node.id, [prop], label, true)));
    return <ColorRow key={prop} label={label} value={v} onLive={live} onCommit={done} />;
  };
  return (
    <Section title={node.name || TYPE_LABEL[node.type] || node.type} id="motion-node" badge={TYPE_LABEL[node.type]}>
      {node.type === 'text' && <TextField clip={clip} node={node} locked={locked} />}
      {row('x', 'X', { min: -W * 0.25, max: W * 1.25, step: 1 }, locked)}
      {row('y', 'Y', { min: -H * 0.25, max: H * 1.25, step: 1 }, locked)}
      {row('scale', 'Escala', { min: 0, max: 4, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0 }, locked)}
      {row('rotation', 'Giro', { min: -180, max: 180, step: 0.5, unit: '°', reset: 0 }, locked)}
      {row('opacity', 'Opacidade', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 1 }, locked)}
      {node.type === 'text' && <>
        {row('size', 'Tamanho', { min: 8, max: 400, step: 1, unit: 'px', hardMin: 1 }, locked)}
        {row('tracking', 'Espaço', { min: -20, max: 60, step: 0.5, unit: 'px', reset: 0 }, locked)}
        <Row label="Fonte">
          <span className="ms-pair">
            <Select aria-label="Fonte" value={String(node.font || 'Inter')} disabled={locked}
              onChange={e => void MS.edit(clip, [{ op: 'update', id: node.id, props: { font: e.target.value } }], 'Fonte')}
              options={['Inter', 'EB Garamond', 'JetBrains Mono'].map(f => ({ value: f, label: f }))} />
            <Select aria-label="Peso" value={String(node.weight || 700)} disabled={locked}
              onChange={e => void MS.edit(clip, [{ op: 'update', id: node.id, props: { weight: Number(e.target.value) } }], 'Peso da fonte')}
              options={[400, 700, 800, 900].map(w => ({ value: String(w), label: String(w) }))} />
          </span>
        </Row>
        {colorRow('fill', 'Cor')}
      </>}
      {(shape || media) && node.type !== 'line' && node.type !== 'path' && <>
        {row('w', 'Largura', { min: 0, max: W, step: 1, unit: 'px', hardMin: 0 }, locked)}
        {row('h', 'Altura', { min: 0, max: H, step: 1, unit: 'px', hardMin: 0 }, locked)}
      </>}
      {node.type === 'rect' && row('radius', 'Cantos', { min: 0, max: 400, step: 1, unit: 'px', reset: 0, hardMin: 0 }, locked)}
      {shape && <>
        {colorRow('fill', 'Preenchimento')}
        {colorRow('stroke', 'Contorno')}
        {(node.stroke || node.type === 'line' || node.type === 'path') && row('strokeWidth', 'Traço', { min: 0, max: 60, step: 0.5, unit: 'px', hardMin: 0 }, locked)}
        {(node.type === 'line' || node.type === 'path' || node.stroke) && row('trimEnd', 'Desenho', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 1 }, locked)}
      </>}
      {row('blur', 'Desfoque', { min: 0, max: 60, step: 0.5, unit: 'px', reset: 0, hardMin: 0 }, locked)}
      <Row label="Mesclagem">
        <Select aria-label="Mesclagem" value={String(node.blend || 'normal')} disabled={locked}
          onChange={e => void MS.edit(clip, [{ op: 'update', id: node.id, props: { blend: e.target.value } }], 'Mesclagem')}
          options={['normal', 'screen', 'multiply', 'overlay', 'soft-light', 'lighter', 'difference', 'color-dodge'].map(b => ({ value: b, label: b }))} />
      </Row>
      <button type="button" className="ms-more" aria-expanded={show3d} onClick={() => setShow3d(v => !v)}>
        <Icon name="chevron" size={10} className={show3d ? 'is-open' : ''} /> Espaço 3D
      </button>
      {show3d && <>
        {row('z', 'Profund.', { min: -2000, max: 2000, step: 1, unit: 'px', reset: 0 }, locked)}
        {row('rotationX', 'Giro X', { min: -90, max: 90, step: 0.5, unit: '°', reset: 0 }, locked)}
        {row('rotationY', 'Giro Y', { min: -90, max: 90, step: 0.5, unit: '°', reset: 0 }, locked)}
      </>}
    </Section>
  );
}

function TextField({ clip, node, locked }: { clip: Clip; node: MotionNode; locked: boolean }) {
  const bound = isBinding(node.text) ? node.text.$p : tplName(node.text) || null;
  const value = String(MS.nodeValue(clip, node.id, 'text') ?? '');
  const [draft, setDraft] = useState(value);
  const editing = useRef(false);
  useEffect(() => { if (!editing.current) setDraft(value); }, [value]);
  const live = (v: string) => { setDraft(v); if (bound) MS.setParams(clip, { [bound]: v }, 'Texto', false); else MS.setNodeLive(clip, node.id, 'text', v); };
  const done = () => { editing.current = false; if (bound) MS.setParams(clip, { [bound]: draft }, 'Texto', true); else MS.sendNode(clip, node.id, ['text'], 'Texto', true); };
  return (
    <textarea id="mn-text" className="cs-textarea ms-text" rows={2} value={draft} disabled={locked} aria-label="Texto da camada"
      title={bound ? `Ligado ao parâmetro "${bound}"` : undefined}
      onFocus={() => { editing.current = true; }} onChange={e => live(e.target.value)} onBlur={done} />
  );
}

/* ------------------------------------------------------------------ parâmetros da cena */

type ParamSpec = { type?: string; label?: string; min?: number; max?: number; step?: number; structural?: boolean };
function ParamsSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const g = clip.graph as { params?: Record<string, unknown>; paramSchema?: Record<string, ParamSpec> };
  const schema = Object.entries(g.paramSchema || {});
  if (!schema.length) return null;
  const params = g.params || {};
  return (
    <Section title="Parâmetros" id="motion-params" badge={schema.length}>
      {schema.map(([k, s]) => {
        const v = params[k];
        const label = s.label || k;
        if (s.type === 'color') return <ColorRow key={k} label={label} value={String(v || '#ffffff')} onLive={x => MS.setParams(clip, { [k]: x }, label, false)} onCommit={x => MS.setParams(clip, { [k]: x }, label, true)} />;
        if (s.type === 'number') return <NumRow key={k} label={label} value={Number(v) || 0} disabled={locked} spec={{ min: s.min ?? 0, max: s.max ?? 1, step: s.step ?? 0.01 }}
          onLive={x => MS.setParams(clip, { [k]: x }, label, false)} onSend={(x, final) => MS.setParams(clip, { [k]: x }, label, final)} />;
        if (s.type === 'list' && Array.isArray(v)) return <ListParam key={k} clip={clip} k={k} label={label} value={v.map(String)} locked={locked} />;
        return <Row key={k} label={label}><Input aria-label={label} value={String(v ?? '')} disabled={locked}
          onChange={e => MS.setParams(clip, { [k]: e.target.value }, label, false)} onBlur={e => MS.setParams(clip, { [k]: e.target.value }, label, true)} /></Row>;
      })}
    </Section>
  );
}
function ListParam({ clip, k, label, value, locked }: { clip: Clip; k: string; label: string; value: string[]; locked: boolean }) {
  // a estrutura (quantidade de itens) é dos nós já criados; aqui muda o texto de cada item
  return <>
    {value.map((item, i) => (
      <Row key={i} label={i === 0 ? label : ''}>
        <Input aria-label={`${label} ${i + 1}`} value={item} disabled={locked}
          onChange={e => { const next = [...value]; next[i] = e.target.value; MS.setParams(clip, { [k]: next }, label, false); }}
          onBlur={e => { const next = [...value]; next[i] = e.target.value; MS.setParams(clip, { [k]: next }, label, true); }} />
      </Row>
    ))}
  </>;
}

/* ------------------------------------------------------------------ curvas */

const GW = 300, GH = 116, PAD = 10;
function CurvesSection({ clip, node, locked }: { clip: Clip; node: MotionNode; locked: boolean }) {
  const props = Object.entries(node.keyframes || {}).filter(([, l]) => Array.isArray(l) && l.length && typeof l[0].v === 'number').map(([p]) => p);
  const [prop, setProp] = useState(props[0] || '');
  const [selKey, setSelKey] = useState<number | null>(null);
  const drag = useRef<{ i: number; keys: Array<{ t: number; v: number; e?: string }>; lo: number; hi: number; vmin: number; vmax: number; rect: DOMRect } | null>(null);
  useEffect(() => { if (!props.includes(prop)) { setProp(props[0] || ''); setSelKey(null); } }, [props.join('|')]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!props.length || !prop) return null;
  const keys = (node.keyframes?.[prop] || []) as Array<{ t: number; v: number; e?: string }>;
  const samples = MS.sampleProp(clip, node.id, prop, 120);
  let vmin = Math.min(...samples.map(s => s[1]), ...keys.map(k => k.v)), vmax = Math.max(...samples.map(s => s[1]), ...keys.map(k => k.v));
  if (vmax - vmin < 1e-6) { vmin -= 1; vmax += 1; }
  const span = vmax - vmin; vmin -= span * 0.12; vmax += span * 0.12;
  const X = (t: number) => PAD + (t / clip.duration) * (GW - PAD * 2);
  const Y = (v: number) => GH - PAD - ((v - vmin) / (vmax - vmin)) * (GH - PAD * 2);
  const path = samples.map(([t, v], i) => `${i ? 'L' : 'M'}${X(t).toFixed(1)},${Y(v).toFixed(1)}`).join(' ');
  const fpsV = fps() || 30;
  const down = (i: number, ev: RPointerEvent<SVGCircleElement>) => {
    if (locked) return;
    ev.preventDefault();
    (ev.target as Element).setPointerCapture(ev.pointerId);
    const svg = (ev.target as SVGElement).ownerSVGElement!;
    const sorted = [...keys];
    drag.current = { i, keys: sorted, lo: i > 0 ? sorted[i - 1].t + 1 / fpsV : 0, hi: i < sorted.length - 1 ? sorted[i + 1].t - 1 / fpsV : clip.duration, vmin, vmax, rect: svg.getBoundingClientRect() };
    setSelKey(i);
  };
  const move = (ev: RPointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const sx = GW / d.rect.width, sy = GH / d.rect.height;
    const px = (ev.clientX - d.rect.left) * sx, py = (ev.clientY - d.rect.top) * sy;
    let t = ((px - PAD) / (GW - PAD * 2)) * clip.duration;
    t = Math.round(Math.min(d.hi, Math.max(d.lo, t)) * fpsV) / fpsV;
    const v = d.vmin + ((GH - PAD - py) / (GH - PAD * 2)) * (d.vmax - d.vmin);
    const next = d.keys.map((k, j) => (j === d.i ? { ...k, t: Math.round(t * 1e4) / 1e4, v: Math.round(v * 1000) / 1000 } : k));
    d.keys = next;
    MS.liveKeys(clip, node.id, prop, next);
  };
  const up = () => { const d = drag.current; drag.current = null; if (d) void MS.setKeys(clip, node.id, prop, d.keys, 'Mover keyframe'); };
  const k = selKey !== null ? keys[selKey] : null;
  return (
    <Section title="Curvas" id="motion-curves" badge={props.length}>
      {props.length > 1 && <Seg label="Propriedade" value={prop} options={props.map(p => [p, p])} onPick={p => { setProp(p); setSelKey(null); }} />}
      <svg className="ms-graph" viewBox={`0 0 ${GW} ${GH}`} preserveAspectRatio="none" onPointerMove={move} onPointerUp={up} onPointerCancel={up} role="img" aria-label={`Curva de ${prop}`}>
        <line x1={X(MS.localT(clip))} x2={X(MS.localT(clip))} y1={0} y2={GH} className="ms-graph__head" />
        <path d={path} className="ms-graph__curve" />
        {keys.map((key, i) => (
          <circle key={i} cx={X(key.t)} cy={Y(key.v)} r={selKey === i ? 5 : 4} className={`ms-graph__key${selKey === i ? ' is-sel' : ''}`}
            onPointerDown={ev => down(i, ev)} onDoubleClick={() => setPlayhead(clip.start + key.t)}>
            <title>{`${fmtDecimal(key.t, 2)} s · ${fmtNum(key.v, 2)}`}</title>
          </circle>
        ))}
      </svg>
      {k ? <>
        <Seg label="Curva do trecho" value={k.e || 'linear'} options={EASES}
          onPick={e => void MS.setKeys(clip, node.id, prop, keys.map((x, j) => (j === selKey ? { ...x, e } : x)), 'Curva do keyframe')} />
        <div className="ms-keybar">
          <span>{fmtDecimal(k.t, 2)} s</span>
          <IconButton icon="trash" size="sm" label="Excluir keyframe" disabled={locked}
            onClick={() => { const next = keys.filter((_, j) => j !== selKey); setSelKey(null); void (next.length ? MS.setKeys(clip, node.id, prop, next, 'Excluir keyframe') : MS.edit(clip, [{ op: 'keys', id: node.id, prop, mode: 'clear' }], 'Excluir keyframe')); }} />
        </div>
      </> : <Note>Arraste um ponto (tempo e valor); clique para escolher a curva do trecho.</Note>}
    </Section>
  );
}
