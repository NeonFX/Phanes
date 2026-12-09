import { useEffect, useRef, useState } from 'react';
import { Badge, Button, IconButton, Section, Toggle } from '../../ds/components';
import { api, commit, state, toast, type Clip } from 'legacy:store';
import { setColorCompare } from 'legacy:player';
import { Actions, AnimRow, NumRow, Row, Seg, SelectRow, ToggleRow } from './controls';
import { batchKey, batchSummary, inSection, isMixedNum, isMixedVal, liveRender, send, targetsOf } from './edit';
import { ScopesWidget } from './ScopesWidget';
import { ColorMatchRow } from './ColorMatch';
import { ColorCurves } from './ColorCurves';

interface LutMeta {
  id: string;
  name: string;
  type: '3d' | '1d';
  size: number;
  builtin?: boolean;
  colorSpace?: string;
  inputRange?: string;
}

interface BuiltInLookMeta {
  id: string;
  name: string;
  category: string;
  description: string;
  color: Record<string, any>;
}

function getPipeline(): any {
  return (window as any).CSColorPipeline || null;
}

const WHEEL_LABELS: Record<string, string> = {
  lift: 'Lift (Sombras)',
  gammaWheel: 'Gamma (Meios)',
  gain: 'Gain (Realces)'
};

export function ColorPanel({ clip, clips, locked }: { clip: Clip; clips?: Clip[]; locked: boolean }) {
  const targets = targetsOf(clip, clips, inSection('color'));
  const multi = targets.length > 1;
  const cp = getPipeline();
  const col = cp ? cp.normalizeColor(clip.color || {}) : (clip.color || {});
  const isIdentity = cp ? cp.isColorIdentity(col) : !Object.values(col).some(Boolean);
  const enabled = col.enabled !== false;

  const [luts, setLuts] = useState<{ builtIn: LutMeta[]; project: LutMeta[] }>({ builtIn: [], project: [] });
  const [compareMode, setCompareMode] = useState<'off' | 'bypass' | 'split'>('off');
  const [splitX, setSplitX] = useState(0.5);
  const [showWheels, setShowWheels] = useState(false);
  const [wheelTab, setWheelTab] = useState<'lift' | 'gammaWheel' | 'gain'>('lift');
  const fileRef = useRef<HTMLInputElement>(null);

  const loadLuts = async () => {
    if (!state.projectId) return;
    try {
      const res = await api<{ builtIn: LutMeta[]; project: LutMeta[] }>(`/projects/${state.projectId}/luts`);
      setLuts({ builtIn: res.builtIn || [], project: res.project || [] });
    } catch {}
  };

  useEffect(() => { void loadLuts(); }, [state.projectId, clip.color?.lut?.id]);

  useEffect(() => {
    setCompareMode('off');
    setColorCompare({ clipId: clip.id, mode: 'off', splitX: 0.5 });
    return () => { setColorCompare({ clipId: null, mode: 'off', splitX: 0.5 }); };
  }, [clip.id]);

  const looks: BuiltInLookMeta[] = cp ? cp.listBuiltInLooks() : [];
  const lookOptions: Array<[string, string]> = [
    ['', 'Nenhum (Personalizado)'],
    ...looks.map(l => [l.id, `${l.name} · ${l.category}`] as [string, string])
  ];

  const lutOptions: Array<[string, string]> = [
    ['', 'Nenhum LUT'],
    ...luts.project.map(l => [l.id, `Projeto: ${l.name} (${l.size}${l.type === '3d' ? '³' : ''})`] as [string, string]),
    ...luts.builtIn.map(l => [l.id, `Nativo: ${l.name}`] as [string, string])
  ];

  const setColorOp = (patch: Record<string, unknown>, summary: string) =>
    commit(targets.map(c => ({ type: 'setColor', clipId: c.id, ...patch })), batchSummary(summary, targets));

  const handleImportCube = async (file: File) => {
    if (!state.projectId) return;
    try {
      if (file.size > (cp?.MAX_CUBE_BYTES ?? 8 * 1024 * 1024)) throw new Error('O arquivo .cube excede 8 MB.');
      const content = await file.text();
      const res = await api<{ lut: LutMeta }>(`/projects/${state.projectId}/luts/import`, {
        json: { name: file.name.replace(/\.cube$/i, ''), fileName: file.name, content }
      });
      await loadLuts();
      const saved = await setColorOp({
        lut: {
          id: res.lut.id,
          name: res.lut.name,
          intensity: 100,
          enabled: true,
          colorSpace: res.lut.colorSpace || 'srgb',
          inputRange: res.lut.inputRange || 'full'
        }
      }, `LUT ${res.lut.name} aplicado`);
      if (saved) toast(`LUT "${res.lut.name}" importado e aplicado`);
    } catch (err: any) {
      toast(err?.message || 'Erro ao importar arquivo .cube', true);
    }
  };

  const updateCompare = (mode: 'off' | 'bypass' | 'split', nextSplit = splitX) => {
    setCompareMode(mode);
    setSplitX(nextSplit);
    setColorCompare({ clipId: clip.id, mode, splitX: nextSplit });
  };

  const slider100 = (label: string, k: string) => (
    <AnimRow key={k} clip={clip} clips={targets} prop={`color.${k}`} label={label} disabled={locked || !enabled}
      spec={{ min: -100, max: 100, step: 1, reset: 0, hardMin: -100, hardMax: 100 }} />
  );

  const wheelData = (col[wheelTab] || { r: 0, g: 0, b: 0, y: 0 }) as Record<string, number>;
  const wheelSlider = (label: string, ch: 'y' | 'r' | 'g' | 'b') => (
    <NumRow key={`${wheelTab}.${ch}`} label={label} value={Number(wheelData[ch] || 0)}
      mixed={multi && isMixedNum(targets, c => Number(((c.color?.[wheelTab] as Record<string, number> | undefined)?.[ch]) || 0))}
      disabled={locked || !enabled}
      spec={{ min: -1, max: 1, step: 0.01, digits: 2, reset: 0, hardMin: -1, hardMax: 1 }}
      onLive={v => {
        for (const c of targets) {
          const cur = (c.color?.[wheelTab] as Record<string, number>) || { r: 0, g: 0, b: 0, y: 0 };
          c.color = { ...(c.color || {}), [wheelTab]: { ...cur, [ch]: v } };
        }
        liveRender(clip);
      }}
      onSend={(v, final) => send(batchKey(targets, `color.${wheelTab}.${ch}`), targets.map(c => ({
        type: 'setColor', clipId: c.id, color: { [wheelTab]: { [ch]: v } }
      })), batchSummary(`${WHEEL_LABELS[wheelTab]} ${label}`, targets), final)} />
  );

  const libraryLut = Boolean(col.lut?.name && !col.lut.id);
  const activeLut = col.lut?.id ? col.lut : null;
  const activeLook = col.lookId ? looks.find(l => l.id === col.lookId) : null;
  const lookMixed = multi && isMixedVal(targets, c => String(c.color?.lookId || ''));

  return (
    <Section id="insp-color" title="Cor & LUT 3D" defaultOpen={true}
      badge={multi ? <Badge tone="info">{targets.length} clipes</Badge> : !isIdentity ? <Badge tone={enabled ? 'accent' : 'neutral'}>{enabled ? (activeLook?.name || (activeLut ? 'LUT' : 'ativo')) : 'desativado'}</Badge> : undefined}
      actions={<>
        <Toggle checked={enabled} label="" hint="Ativar/desativar correção de cor" disabled={locked}
          onChange={v => void setColorOp({ enabled: v }, v ? 'Ativar cor' : 'Desativar cor')} />
        <IconButton icon="reset" size="sm" label="Redefinir toda a cor" disabled={locked || (!multi && isIdentity && enabled)}
          onClick={() => void setColorOp({ reset: true }, 'Redefinir cor')} />
      </>}>

      <Row label="Comparar" hint="Alternar entre imagem original, split 50% ou corrigida no preview">
        <Seg label="Comparação antes e depois" value={compareMode}
          options={libraryLut || (cp?.isLegacyColor(clip.color) && !isIdentity) ? [['off', 'Depois'], ['bypass', 'Antes']] : [['off', 'Depois'], ['split', 'Dividido'], ['bypass', 'Antes']]}
          onPick={v => updateCompare(v as 'off' | 'bypass' | 'split')} />
      </Row>
      {compareMode === 'split' && (
        <NumRow label="Divisor" value={splitX * 100}
          spec={{ min: 5, max: 95, step: 1, unit: '%', reset: 50, hardMin: 5, hardMax: 95 }}
          onLive={v => updateCompare('split', v / 100)}
          onSend={v => updateCompare('split', v / 100)} />
      )}

      <ColorMatchRow clip={clip} locked={locked} />

      <SelectRow label="Look" value={col.lookId || ''} mixed={lookMixed} disabled={locked} options={lookOptions}
        hint="Ponto de partida editável — personalize qualquer controle depois"
        onChange={v => {
          if (locked) return;
          if (!v) void setColorOp({ color: { lookId: null } }, 'Limpar marca de look');
          else void setColorOp({ look: v }, `Aplicar look ${v}`);
        }} />

      <div className="cs-group-label">LUT 3D (.cube)</div>
      <Row label="LUT">
        <select className="cs-mini-select" style={{ flex: 1, minWidth: 0 }} aria-label="Selecionar LUT 3D"
          value={activeLut?.id || ''} disabled={locked || !enabled}
          onChange={e => {
            const id = e.target.value;
            if (!id) void setColorOp({ lut: null }, 'Remover LUT');
            else {
              const found = [...luts.project, ...luts.builtIn].find(x => x.id === id);
              void setColorOp({
                lut: {
                  id,
                  name: found?.name,
                  intensity: activeLut?.intensity ?? 100,
                  enabled: true,
                  colorSpace: (found?.colorSpace as any) || 'srgb',
                  inputRange: (found?.inputRange as any) || 'full'
                }
              }, `Aplicar LUT ${found?.name || id}`);
            }
          }}>
          {lutOptions.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <input ref={fileRef} type="file" accept=".cube" hidden
          onChange={e => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void handleImportCube(f);
          }} />
        <Button size="sm" disabled={locked || !enabled} onClick={() => fileRef.current?.click()} title="Importar arquivo .cube">
          Importar
        </Button>
      </Row>

      {activeLut?.id && <>
        <ToggleRow label="LUT ativa" checked={activeLut.enabled !== false} disabled={locked || !enabled}
          onChange={v => void setColorOp({ lut: { ...activeLut, enabled: v } }, v ? 'Ativar LUT' : 'Desativar LUT')} />
        <AnimRow label="Intensidade da LUT" clip={clip} clips={targets} prop="color.lutIntensity" disabled={locked || !enabled || activeLut.enabled === false}
          spec={{ min: 0, max: 100, step: 1, unit: '%', reset: 100, hardMin: 0, hardMax: 100 }} />
        <SelectRow label="Espaço" value={activeLut.colorSpace || 'srgb'}
          options={[['srgb', 'sRGB'], ['rec709', 'Rec.709']]}
          onChange={v => { if (!locked) void setColorOp({ lut: { ...activeLut, colorSpace: v } }, 'Espaço da LUT'); }} />
        <SelectRow label="Faixa" value={activeLut.inputRange || 'full'}
          options={[['full', 'Full (0–255)'], ['video', 'Vídeo (16–235)']]}
          onChange={v => { if (!locked) void setColorOp({ lut: { ...activeLut, inputRange: v } }, 'Faixa da LUT'); }} />
        <Actions>
          <Button size="sm" variant="ghost" disabled={locked}
            onClick={() => void setColorOp({ lut: null }, 'Remover LUT do clipe')}>Remover LUT</Button>
        </Actions>
      </>}

      <div className="cs-group-label">Luz & Balanço</div>
      {slider100('Exposição', 'exposure')}
      {slider100('Contraste', 'contrast')}
      {slider100('Temperatura', 'temperature')}
      {slider100('Matiz', 'tint')}
      {slider100('Saturação', 'saturation')}
      {slider100('Vibração', 'vibrance')}

      <div className="cs-group-label">Faixas Tonais</div>
      {slider100('Realces', 'highlights')}
      {slider100('Sombras', 'shadows')}
      {slider100('Brancos', 'whites')}
      {slider100('Pretos', 'blacks')}
      <AnimRow label="Gamma" clip={clip} clips={targets} prop="color.gamma" disabled={locked || !enabled}
        spec={{ min: 0.2, max: 3.0, step: 0.02, digits: 2, reset: 1, hardMin: 0.2, hardMax: 3.0 }} />
      {slider100('Brilho', 'brightness')}

      <div className="cs-subpanel">
        <div className="cs-subpanel__head">
          <button type="button" className="cs-subpanel__toggle" onClick={() => setShowWheels(s => !s)}>
            {showWheels ? '▾' : '▸'} Lift / Gamma / Gain
          </button>
          {showWheels && (
            <IconButton icon="reset" size="sm" label={`Redefinir ${WHEEL_LABELS[wheelTab]}`} disabled={locked || !enabled}
              onClick={() => void setColorOp({ color: { [wheelTab]: { r: 0, g: 0, b: 0, y: 0 } } }, `Redefinir ${wheelTab}`)} />
          )}
        </div>
        {showWheels && (
          <div className="cs-subpanel__body">
            <Row label="Roda">
              <Seg label="Lift Gamma Gain" value={wheelTab}
                options={[['lift', 'Lift'], ['gammaWheel', 'Gamma'], ['gain', 'Gain']]}
                onPick={v => setWheelTab(v as 'lift' | 'gammaWheel' | 'gain')} />
            </Row>
            {wheelSlider('Master', 'y')}
            {wheelSlider('Vermelho', 'r')}
            {wheelSlider('Verde', 'g')}
            {wheelSlider('Azul', 'b')}
          </div>
        )}
      </div>

      <ColorCurves clip={clip} locked={locked} enabled={enabled} solo={multi} />

      <ScopesWidget />
    </Section>
  );
}
