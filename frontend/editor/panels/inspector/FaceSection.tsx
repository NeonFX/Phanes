// Desfocar rostos: acha e acompanha cada rosto do clipe (recurso opcional "faces", local) e desfoca, pixeliza
// ou cobre. Cada rosto tem uma miniatura: um clique deixa aquela pessoa visível (o apresentador, por exemplo).
// O desenho é do compositor: igual no preview e na exportação.
import { useEffect, useState } from 'react';
import { Section, IconButton, Toggle, Badge } from '../../ds/components';
import { commit, subscribe, type Clip } from 'legacy:store';
import { addonState, addonProgress, onAddons } from 'legacy:addons';
import { facesJob, detectFaces, faceThumbUrl } from 'legacy:faces';
import { NumRow, Row, Seg, Note } from './controls';
import { liveRender, send } from './edit';

type Track = { id: string; label: string; on: boolean; from: number; to: number; thumb?: string };
type FaceBlur = { enabled: boolean; style: 'blur' | 'pixelate' | 'solid'; amount: number; grow: number; mediaName?: string | null; range?: [number, number] | null; tracks: Track[] };

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** O trecho da fonte que o clipe mostra hoje ainda está dentro do que foi analisado? */
function stale(clip: Clip, fb: FaceBlur): 'media' | 'range' | null {
  if (fb.mediaName && clip.mediaName && fb.mediaName !== clip.mediaName) return 'media';
  const C = (window as any).CSCompositor;
  if (!fb.range || !C || fb.range[1] - fb.range[0] < 1e-3) return null;
  const a = C.sourceTime(clip, 0), b = C.sourceTime(clip, Math.max(0, clip.duration - 1e-3));
  return Math.min(a, b) < fb.range[0] - 0.05 || Math.max(a, b) > fb.range[1] + 0.05 ? 'range' : null;
}

export function FaceSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => { const a = subscribe('faces', () => setTick(t => t + 1)); const b = onAddons(() => setTick(t => t + 1)); return () => { a(); b(); }; }, []);
  const fb = (clip as any).faceBlur as FaceBlur | undefined;
  const job = facesJob(clip.id);
  const prog = addonProgress(addonState('faces'));
  const left = job && job.estimate > 0 ? Math.max(0, Math.round(job.estimate * (1 - (job.progress || 0)))) : 0;
  const status = job ? `procurando ${Math.round((job.progress || 0) * 100)}%${left > 15 ? ` · ~${left >= 90 ? `${Math.round(left / 60)} min` : `${left} s`}` : ''}` : prog ? `instalando ${prog.pct.toFixed(0)}%` : '';
  const busy = locked || Boolean(job) || Boolean(prog);
  const op = (patch: Record<string, unknown>, summary: string) => void commit({ type: 'setFaceBlur', clipId: clip.id, ...patch }, summary);

  if (!fb) {
    return (
      <Section id="insp-faces" title="Rostos" defaultOpen={Boolean(job)}>
        <div className="vfx">
          <div className="vfx-head"><span>Desfocar rostos</span>{status && <span className="vfx-state" data-status="rendering">{status}</span>}</div>
          <div className="vfx-chips">
            <button type="button" className="vfx-chip" disabled={busy} onClick={() => void detectFaces(clip)}
              title="Acha cada rosto, até os pequenos no fundo, e acompanha o movimento. Depois você escolhe quem fica visível.">Achar e desfocar</button>
          </div>
        </div>
      </Section>
    );
  }

  const on = fb.tracks.filter(t => t.on).length;
  const why = stale(clip, fb);
  const setLive = (k: 'amount' | 'grow', v: number) => { (clip as any).faceBlur = { ...fb, [k]: v }; liveRender(clip); };
  return (
    <Section id="insp-faces" title="Rostos" defaultOpen
      badge={<Badge tone={fb.enabled !== false && on ? 'accent' : 'neutral'}>{on}/{fb.tracks.length}</Badge>}
      actions={<>
        <Toggle checked={fb.enabled !== false} label="" hint="Ligar ou desligar o desfoque" disabled={locked}
          onChange={v => op({ enabled: v }, v ? 'Desfocar rostos' : 'Rostos sem desfoque')} />
        <IconButton icon="refresh" size="sm" label="Procurar de novo (depois de cortar ou estender o clipe)" disabled={busy} onClick={() => void detectFaces(clip)} />
        <IconButton icon="trash" size="sm" label="Tirar o desfoque de rostos" disabled={locked} onClick={() => op({ remove: true }, 'Tirar desfoque de rostos')} />
      </>}>
      {status && <div className="vfx-head"><span /><span className="vfx-state" data-status="rendering">{status}</span></div>}
      <Row label="Estilo">
        <Seg label="Estilo da cobertura" value={fb.style}
          options={[['blur', 'Desfoque'], ['pixelate', 'Pixelado'], ['solid', 'Tarja']]}
          onPick={v => op({ style: v }, 'Estilo dos rostos')} />
      </Row>
      {fb.style !== 'solid' && <NumRow label="Intensidade" value={fb.amount} disabled={locked || fb.enabled === false}
        spec={{ min: 0, max: 100, step: 1, unit: '%', reset: 60, hardMin: 0, hardMax: 100 }}
        onLive={v => setLive('amount', v)}
        onSend={(v, final) => send(`${clip.id}:faceBlur.amount`, { type: 'setFaceBlur', clipId: clip.id, amount: v }, 'Intensidade do desfoque', final)} />}
      <NumRow label="Área" value={fb.grow} disabled={locked || fb.enabled === false}
        spec={{ min: 0, max: 100, step: 1, unit: '%', reset: 20, hardMin: 0, hardMax: 100 }}
        onLive={v => setLive('grow', v)}
        onSend={(v, final) => send(`${clip.id}:faceBlur.grow`, { type: 'setFaceBlur', clipId: clip.id, grow: v }, 'Área do desfoque', final)} />
      <div className="face-grid" role="group" aria-label="Rostos encontrados">
        {fb.tracks.map(t => (
          <button key={t.id} type="button" className={'face-tile' + (t.on ? ' on' : '')} aria-pressed={t.on} disabled={locked}
            title={`${t.label} · ${fmt(t.from)}–${fmt(t.to)} da mídia · ${t.on ? 'clique para manter visível' : 'visível: clique para desfocar'}`}
            onClick={() => op({ track: { id: t.id, on: !t.on } }, t.on ? `${t.label} visível` : `${t.label} desfocado`)}>
            {t.thumb ? <img src={faceThumbUrl(t.thumb)} alt="" loading="lazy" draggable={false} /> : <span className="face-tile__ph">{t.id.slice(1)}</span>}
          </button>
        ))}
      </div>
      {fb.tracks.length > 3 && <div className="vfx-chips">
        <button type="button" className="vfx-chip" disabled={locked || on === fb.tracks.length} onClick={() => op({ all: true }, 'Desfocar todos os rostos')}>Todos</button>
        <button type="button" className="vfx-chip" disabled={locked || on === 0} onClick={() => op({ all: false }, 'Nenhum rosto desfocado')}>Nenhum</button>
      </div>}
      {why && <Note tone="warn">{why === 'media' ? 'A mídia do clipe mudou: procure de novo.' : 'Parte do clipe ficou fora da análise: procure de novo.'}</Note>}
    </Section>
  );
}
