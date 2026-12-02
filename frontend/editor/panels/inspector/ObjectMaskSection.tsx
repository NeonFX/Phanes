// Máscara de objeto: a pessoa clica num objeto no monitor e a máscara o segue pelo clipe (recurso opcional
// "objects", modelo local). Aqui ficam o que a máscara faz (só o objeto, sem ele, efeitos de um lado só), a
// suavização da borda e os avisos de quando ela precisa ser refeita. O desenho é do compositor: igual no preview
// e na exportação.
import { useEffect, useState } from 'react';
import { Section, IconButton, Toggle, Badge } from '../../ds/components';
import { commit, subscribe, type Clip } from 'legacy:store';
import { addonState, addonProgress, onAddons } from 'legacy:addons';
import { objectJob, pickObject, retrackObject, pickingObject } from 'legacy:object-mask';
import { NumRow, SelectRow, Note } from './controls';
import { liveRender, send } from './edit';

type Mode = 'isolate' | 'remove' | 'object' | 'background';
type ObjectMask = { enabled: boolean; mode: Mode; feather: number; mediaName?: string | null; matte: string; still?: boolean; srcStart: number; srcEnd: number; lost?: Array<[number, number]> };

const MODES: Array<[Mode, string]> = [
  ['isolate', 'Só o objeto'],
  ['remove', 'Tudo menos o objeto'],
  ['object', 'Efeitos e cor só no objeto'],
  ['background', 'Efeitos e cor só no fundo']
];

/** Por que a máscara não vale (ou não vale no clipe inteiro) hoje. */
function stale(clip: Clip, om: ObjectMask): 'media' | 'range' | 'stabilize' | null {
  if (om.mediaName && clip.mediaName && om.mediaName !== clip.mediaName) return 'media';
  if ((clip as any).video?.stabilize) return 'stabilize';
  const C = (window as any).CSCompositor;
  if (om.still || !C) return null;
  const a = C.sourceTime(clip, 0), b = C.sourceTime(clip, Math.max(0, clip.duration - 1e-3));
  return Math.min(a, b) < om.srcStart - 0.05 || Math.max(a, b) > om.srcEnd + 0.05 ? 'range' : null;
}

export function ObjectMaskSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => { const a = subscribe('object-mask', () => setTick(t => t + 1)); const b = onAddons(() => setTick(t => t + 1)); return () => { a(); b(); }; }, []);
  const om = (clip as any).objectMask as ObjectMask | undefined;
  const job = objectJob(clip.id);
  const picking = pickingObject() === clip.id;
  const prog = addonProgress(addonState('objects'));
  const left = job && job.estimate > 0 ? Math.max(0, Math.round(job.estimate * (1 - (job.progress || 0)))) : 0;
  const status = job ? `seguindo ${Math.round((job.progress || 0) * 100)}%${left > 15 ? ` · ~${left >= 90 ? `${Math.round(left / 60)} min` : `${left} s`}` : ''}`
    : picking ? 'clique no monitor' : prog ? `instalando ${prog.pct.toFixed(0)}%` : '';
  const busy = locked || Boolean(job) || Boolean(prog);
  const op = (patch: Record<string, unknown>, summary: string) => void commit({ type: 'setObjectMask', clipId: clip.id, ...patch }, summary);

  if (!om) {
    return (
      <Section id="insp-object" title="Objeto" defaultOpen={Boolean(job) || picking}>
        <div className="vfx">
          <div className="vfx-head"><span>Máscara de objeto</span>{status && <span className="vfx-state" data-status="rendering">{status}</span>}</div>
          <div className="vfx-chips">
            <button type="button" className="vfx-chip" disabled={busy || picking} onClick={() => void pickObject(clip)}
              title="Clique num objeto no monitor: a máscara o segue pelo clipe. Depois você escolhe o que fazer com ele.">Escolher no monitor</button>
          </div>
        </div>
      </Section>
    );
  }

  const why = stale(clip, om);
  const lost = (om.lost || []).reduce((s, g) => s + Math.max(0, g[1] - g[0]), 0);
  const on = om.enabled !== false && !why;
  return (
    <Section id="insp-object" title="Objeto" defaultOpen
      badge={<Badge tone={on ? 'accent' : 'neutral'}>{on ? 'máscara' : 'desligada'}</Badge>}
      actions={<>
        <Toggle checked={om.enabled !== false} label="" hint="Ligar ou desligar a máscara" disabled={locked}
          onChange={v => op({ enabled: v }, v ? 'Ligar máscara de objeto' : 'Desligar máscara de objeto')} />
        <IconButton icon="target" size="sm" label="Escolher outro objeto no monitor" disabled={busy || picking} onClick={() => void pickObject(clip)} />
        <IconButton icon="trash" size="sm" label="Tirar a máscara de objeto" disabled={locked} onClick={() => op({ remove: true }, 'Tirar máscara de objeto')} />
      </>}>
      {status && <div className="vfx-head"><span /><span className="vfx-state" data-status="rendering">{status}</span></div>}
      <SelectRow label="Mostrar" value={om.mode} options={MODES}
        hint="Com 'efeitos e cor', os filtros e a cor deste clipe valem só de um lado da máscara."
        onChange={v => op({ mode: v }, `Máscara de objeto: ${MODES.find(m => m[0] === v)?.[1].toLowerCase()}`)} />
      <NumRow label="Borda suave" value={om.feather} disabled={locked || om.enabled === false}
        spec={{ min: 0, max: 40, step: 1, unit: 'px', reset: 0, hardMin: 0, hardMax: 100 }}
        onLive={v => { (clip as any).objectMask = { ...om, feather: v }; liveRender(clip); }}
        onSend={(v, final) => send(`${clip.id}:objectMask.feather`, { type: 'setObjectMask', clipId: clip.id, feather: v }, 'Borda da máscara de objeto', final)} />
      {why === 'range' && <Note tone="warn">Parte do clipe ficou fora do trecho seguido.{' '}
        <button type="button" className="cs-link" disabled={busy} onClick={() => void retrackObject(clip)}>Seguir de novo</button></Note>}
      {why === 'media' && <Note tone="warn">A mídia do clipe mudou: escolha o objeto de novo.</Note>}
      {why === 'stabilize' && <Note tone="warn">Com a estabilização ligada a máscara fica fora do lugar: desligue uma das duas.</Note>}
      {!why && lost > 0.3 && <Note>O objeto sumiu por {lost.toFixed(1).replace('.', ',')} s; ali a máscara fica vazia.</Note>}
    </Section>
  );
}
