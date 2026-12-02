// Seção profissional de Efeitos Ópticos & Mesclagem no Inspetor React.
// Reutiliza o catálogo único em window.CSOpticalFx (clássicos, ópticos e de estilo)
// mantendo ordem explícita da pilha, presets, keyframes de intensidade e paridade com export.
import { useState } from 'react';
import { Section, IconButton, Badge } from '../../ds/components';
import { C, commit, valueNow, type Clip } from 'legacy:store';
import { AnimRow, ColorRow, NumRow, Row, SelectRow, ToggleRow } from './controls';
import { liveRender, send } from './edit';

const BLEND_LABEL: Record<string, string> = {
  normal: 'Normal', multiply: 'Multiplicar', screen: 'Tela', overlay: 'Sobrepor',
  darken: 'Escurecer', lighten: 'Clarear', 'color-dodge': 'Subexposição',
  'color-burn': 'Superexposição', 'hard-light': 'Luz direta', 'soft-light': 'Luz suave',
  difference: 'Diferença', exclusion: 'Exclusão', hue: 'Matiz', saturation: 'Saturação',
  color: 'Cor', luminosity: 'Luminosidade', lighter: 'Adicionar'
};

interface ParamDef {
  label: string;
  type?: 'boolean' | 'color' | 'select' | 'number';
  min?: number;
  max?: number;
  step?: number;
  def?: any;
  options?: Array<[string, string]>;
}

interface EffectDef {
  label: string;
  category: 'classic' | 'optical' | 'stylize';
  defaults: Record<string, any>;
  params: Record<string, ParamDef>;
}

interface FxItem {
  id: string;
  type: string;
  amount: number;
  enabled?: boolean;
  params?: Record<string, any>;
  preset?: string;
}

export function OpticalFxSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const fxApi = (window as any).CSOpticalFx;
  const defs: Record<string, EffectDef> = fxApi?.EFFECT_DEFS || {};
  const presets: Record<string, { label: string; type: string; amount: number; params: Record<string, any> }> = fxApi?.OPTICAL_PRESETS || {};
  const styleTypes: string[] = fxApi?.STYLE_EFFECT_TYPES || [];
  const opticalTypes: string[] = ((fxApi?.OPTICAL_EFFECT_TYPES || []) as string[]).filter(t => !styleTypes.includes(t));
  const legacyTypes: string[] = fxApi?.LEGACY_EFFECT_TYPES || C.EFFECT_TYPES || [];

  const fx: FxItem[] = (clip.effects || []).map((item, idx) => ({
    ...item,
    id: item.id || `fx-${idx + 1}`,
    params: item.params || (defs[item.type]?.defaults ? { ...defs[item.type].defaults } : undefined)
  }));

  const normalize = (list: FxItem[]) => fxApi?.normalizeEffects ? fxApi.normalizeEffects(list) : list;

  const commitFx = (list: FxItem[], final: boolean, summary = 'Efeitos ópticos') => {
    const clean = normalize(list);
    clip.effects = clean;
    liveRender(clip);
    send(`${clip.id}:fx`, { type: 'setEffects', clipId: clip.id, effects: clean }, summary, final);
  };

  const addEffect = (val: string) => {
    if (!val || locked) return;
    const usedIds = new Set(fx.map(x => x.id));
    let n = fx.length + 1;
    while (usedIds.has(`fx-${n}`)) n++;
    const id = `fx-${n}`;
    if (val.startsWith('preset:')) {
      const pid = val.slice(7);
      const pr = presets[pid];
      if (!pr) return;
      commitFx([...fx, { id, type: pr.type, amount: pr.amount, enabled: true, preset: pid, params: { ...pr.params } }], true, `Adicionar ${pr.label}`);
      setExpanded(prev => ({ ...prev, [id]: true }));
      return;
    }
    const def = defs[val];
    const defaults = def?.defaults || { amount: val === 'blur' ? 25 : 50 };
    const { amount, ...restParams } = defaults;
    commitFx([...fx, {
      id,
      type: val,
      amount: Number.isFinite(amount) ? amount : 50,
      enabled: true,
      ...(Object.keys(restParams).length ? { params: restParams } : {})
    }], true, `Adicionar ${def?.label || val}`);
    if (Object.keys(def?.params || {}).length) {
      setExpanded(prev => ({ ...prev, [id]: true }));
    }
  };

  const moveFx = (idx: number, dir: -1 | 1) => {
    const to = idx + dir;
    if (to < 0 || to >= fx.length) return;
    const next = [...fx];
    const [item] = next.splice(idx, 1);
    next.splice(to, 0, item);
    commitFx(next, true, 'Reordenar efeitos');
  };

  const updateParam = (idx: number, key: string, val: any, final: boolean) => {
    if (locked || fx[idx]?.enabled === false) return;
    const next = fx.map((item, j) => j === idx ? { ...item, preset: undefined, params: { ...(item.params || {}), [key]: val } } : item);
    clip.effects = next;
    liveRender(clip);
    if (final) commitFx(next, true, 'Parâmetro de efeito');
    else send(`${clip.id}:fx`, { type: 'setEffects', clipId: clip.id, effects: normalize(next) }, 'Parâmetro de efeito', false);
  };

  const presetEntries = Object.entries(presets);

  return (
    <Section
      id="insp-effects"
      title="Efeitos ópticos e mesclagem"
      defaultOpen={fx.length > 0 || Boolean(clip.blendMode && clip.blendMode !== 'normal') || clip.type === 'adjustment'}
      badge={fx.length ? <Badge tone="accent">{fx.length}</Badge> : undefined}>

      <SelectRow label="Mesclagem" value={clip.blendMode || 'normal'}
        options={C.BLEND_MODES.map(m => [m, BLEND_LABEL[m] || m])}
        onChange={v => void commit({ type: 'setBlend', clipId: clip.id, blendMode: v }, 'Modo de mesclagem')} />

      <Row label="Adicionar efeito">
        <select className="cs-mini-select" style={{ flex: 1, minWidth: 0 }} value="" disabled={locked || fx.length >= 12}
          aria-label="Adicionar efeito óptico ou clássico"
          onChange={e => { const v = e.target.value; e.target.value = ''; addEffect(v); }}>
          <option value="">Escolher efeito ou preset…</option>
          {opticalTypes.length > 0 && (
            <optgroup label="Ópticos & Cinema">
              {opticalTypes.map(t => <option key={t} value={t}>{defs[t]?.label || t}</option>)}
            </optgroup>
          )}
          {styleTypes.length > 0 && (
            <optgroup label="Estilo & Digital">
              {styleTypes.map(t => <option key={t} value={t}>{defs[t]?.label || t}</option>)}
            </optgroup>
          )}
          {presetEntries.length > 0 && (
            <optgroup label="Presets Curados">
              {presetEntries.map(([id, pr]) => <option key={id} value={`preset:${id}`}>{pr.label}</option>)}
            </optgroup>
          )}
          <optgroup label="Clássicos">
            {legacyTypes.map(t => <option key={t} value={t}>{defs[t]?.label || t}</option>)}
          </optgroup>
        </select>
      </Row>

      {fx.map((item, i) => {
        const def = defs[item.type];
        const paramSpecs = Object.entries(def?.params || {});
        const hasParams = paramSpecs.length > 0;
        const isOpen = expanded[item.id] ?? (hasParams && i === fx.length - 1 && fx.length <= 2);
        const typePresets = presetEntries.filter(([, pr]) => pr.type === item.type);
        const amountProp = `fx.${item.id}.amount`;
        const canKeyAmount = Boolean(item.id && C.isAnimatableProp?.(amountProp));
        const activeParams = { ...(def?.defaults || {}), ...(item.params || {}) };

        return (
          <div key={item.id} className={`cs-fxcard${item.enabled === false ? ' is-off' : ''}`}>
            <div className="cs-fxcard__head">
              <input type="checkbox" aria-label={`Ativar ${def?.label || item.type}`}
                checked={item.enabled !== false} disabled={locked}
                onChange={e => commitFx(fx.map((x, j) => j === i ? { ...x, enabled: e.target.checked } : x), true, 'Ativar/desativar efeito')} />
              <button type="button" className="cs-fxcard__title"
                onClick={() => hasParams && setExpanded(prev => ({ ...prev, [item.id]: !isOpen }))}
                title={hasParams ? 'Expandir parâmetros do efeito' : undefined}>
                <span>{hasParams ? (isOpen ? '▾ ' : '▸ ') : ''}{def?.label || item.type}</span>
                {item.preset && presets[item.preset] && <em>{presets[item.preset].label}</em>}
              </button>
              <span className="cs-fxcard__order">
                <button type="button" className="cs-fxcard__mv" disabled={locked || i === 0} title="Mover acima"
                  aria-label="Mover efeito acima" onClick={() => moveFx(i, -1)}>↑</button>
                <button type="button" className="cs-fxcard__mv" disabled={locked || i === fx.length - 1} title="Mover abaixo"
                  aria-label="Mover efeito abaixo" onClick={() => moveFx(i, 1)}>↓</button>
                <IconButton icon="x" size="sm" label={`Remover ${def?.label || item.type}`} disabled={locked}
                  onClick={() => commitFx(fx.filter((_, j) => j !== i), true, `Remover ${def?.label || item.type}`)} />
              </span>
            </div>

            <div className="cs-fxcard__body">
              {canKeyAmount ? (
                <AnimRow clip={clip} prop={amountProp} label="Intensidade" disabled={locked || item.enabled === false}
                  spec={{ min: 0, max: 100, step: 1, unit: '%', hardMin: 0, hardMax: 100, reset: def?.defaults?.amount ?? 50 }} />
              ) : (
                <NumRow label="Intensidade" value={Number(item.amount ?? valueNow(clip, amountProp) ?? 50)}
                  disabled={locked || item.enabled === false}
                  spec={{ min: 0, max: 100, step: 1, unit: '%', hardMin: 0, hardMax: 100 }}
                  onLive={v => {
                    clip.effects = fx.map((x, j) => j === i ? { ...x, amount: v } : x);
                    liveRender(clip);
                  }}
                  onSend={(v, final) => commitFx(fx.map((x, j) => j === i ? { ...x, amount: v } : x), final)} />
              )}

              {hasParams && isOpen && (
                <div className="cs-fxcard__params">
                  {typePresets.length > 0 && (
                    <SelectRow label="Preset" value={item.preset || ''}
                      options={[['', 'Personalizado'], ...typePresets.map(([pid, pr]) => [pid, pr.label] as [string, string])]}
                      onChange={pid => {
                        if (!pid || locked) return;
                        const pr = presets[pid];
                        if (!pr) return;
                        commitFx(fx.map((x, j) => j === i ? { ...x, amount: pr.amount, preset: pid, params: { ...pr.params } } : x), true, `Preset ${pr.label}`);
                      }} />
                  )}
                  {paramSpecs.map(([k, spec]) => {
                    const cur = activeParams[k] ?? spec.def;
                    if (spec.type === 'boolean') {
                      return (
                        <ToggleRow key={k} label={spec.label} checked={Boolean(cur)} disabled={locked || item.enabled === false}
                          onChange={v => updateParam(i, k, v, true)} />
                      );
                    }
                    if (spec.type === 'color') {
                      return (
                        <ColorRow key={k} label={spec.label} value={String(cur || '#ffffff')}
                          onLive={v => updateParam(i, k, v, false)}
                          onCommit={v => updateParam(i, k, v, true)} />
                      );
                    }
                    if (spec.type === 'select' && Array.isArray(spec.options)) {
                      return (
                        <SelectRow key={k} label={spec.label} value={String(cur)} options={spec.options}
                          onChange={v => { if (!locked) updateParam(i, k, v, true); }} />
                      );
                    }
                    const digits = (spec.step || 1) < 0.1 ? 2 : (spec.step || 1) < 1 ? 1 : 0;
                    const prop = `fx.${item.id}.${k}`;
                    const bounds = {
                      min: spec.min ?? 0, max: spec.max ?? 100, step: spec.step ?? 1, digits,
                      reset: spec.def, hardMin: spec.min, hardMax: spec.max
                    };
                    if (C.isAnimatableProp?.(prop)) {
                      return <AnimRow key={k} clip={clip} prop={prop} label={spec.label} disabled={locked || item.enabled === false} spec={bounds} />;
                    }
                    return (
                      <NumRow key={k} label={spec.label} value={Number(cur ?? 0)} disabled={locked || item.enabled === false}
                        spec={bounds}
                        onLive={v => updateParam(i, k, v, false)}
                        onSend={(v, final) => updateParam(i, k, v, final)} />
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })}

    </Section>
  );
}
