// Inspetor sem seleção: propriedades do projeto, direção criativa (legado em slot), mixagem e histórico.
import { useEffect, useState } from 'react';
import { Section, Button, Badge } from '../../ds/components';
import { confirmDialog } from '../../ds/overlays';
import { state, commit, api, toast, reloadTimeline, sortedTracks, fmtTime, fps, subscribe } from 'legacy:store';
import { requestRender } from 'legacy:player';
import { NumRow, Row, Seg, SelectRow, ToggleRow, Note } from './controls';
import { send } from './edit';
import { LegacySlot } from './LegacySlot';

declare global { interface Window { CSTimebase: { PRESETS: string[]; value(v: string): number; ffmpeg(v: unknown): string } } }

type Rev = { revision: string; summary?: string; updatedBy?: string; savedAt?: string };

export function ProjectPanel({ revision }: { revision: string }) {
  const tl = state.timeline!;
  const st = tl.settings;
  const duck = st.audioDucking || {};
  const audioTracks = sortedTracks().filter(t => t.type === 'audio' || t.type === 'video');
  const TB = window.CSTimebase;
  return (
    <>
      <Section id="insp-project" title="Projeto">
        <Row label="Proporção"><Seg label="Proporção" value={st.aspectRatio} options={[['16:9', '16:9'], ['9:16', '9:16'], ['1:1', '1:1']]} onPick={v => void commit({ type: 'setSettings', aspectRatio: v }, `Formato ${v}`)} /></Row>
        <SelectRow label="Resolução" value={st.resolution || '1080p'} options={[['720p', '720p'], ['1080p', '1080p'], ['4k', '4K']]} onChange={v => void commit({ type: 'setSettings', resolution: v }, `Resolução ${v}`)} />
        {TB && <SelectRow label="Quadros/s" value={TB.ffmpeg(st.fpsRate || st.fps)} options={TB.PRESETS.map(v => [v, TB.value(v).toFixed(v.endsWith('/1001') ? 3 : 0)])} onChange={v => void commit({ type: 'setSettings', fps: v }, `${v} fps`)} />}
        <div className="cs-meta-line">{st.width}×{st.height} · duração {fmtTime(tl.duration, fps())} · {tl.clips.length} clipes · {tl.revision.replace('revision-', 'rev. ')}</div>
      </Section>
      <LegacySlot name="direction" clip={null} version={revision} />
      <Section id="insp-mix" title="Mixagem das faixas">
        {audioTracks.map(t => (
          <NumRow key={t.id} label={t.name} value={t.volume ?? 1} spec={{ min: 0, max: 2, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 4 }}
            onLive={v => { t.volume = v; requestRender(); }}
            onSend={(v, final) => send(`trk:${t.id}`, { type: 'updateTrack', trackId: t.id, volume: v }, 'Volume da faixa', final)} />
        ))}
        <div className="cs-group-label">Ducking e loudness</div>
        <ToggleRow label="Abaixar a música quando houver narração" checked={Boolean(duck.enabled)} onChange={v => void commit({ type: 'configureDucking', enabled: v }, 'Ducking')} />
        {duck.enabled && ([['thresholdDb', 'Limiar', -60, -1, 'dB', -24], ['reductionDb', 'Redução', -40, 0, 'dB', -15], ['minGainDb', 'Ganho mín.', -60, 0, 'dB', -15], ['attackMs', 'Attack', 1, 2000, 'ms', 80], ['releaseMs', 'Release', 20, 9000, 'ms', 500]] as const).map(([key, label, min, max, unit, def]) => (
          <NumRow key={key} label={label} value={Number(duck[key] ?? def)} spec={{ min, max, step: 1, unit, reset: def, hardMin: min, hardMax: max }}
            onLive={() => {}} onSend={(v, final) => send(`duck:${key}`, { type: 'configureDucking', [key]: v }, label, final)} />
        ))}
        <ToggleRow label={`Normalizar loudness na exportação (${st.loudnessTarget ?? -16} LUFS)`} checked={Boolean(st.audioNormalize)} onChange={v => void commit({ type: 'setSettings', audioNormalize: v }, 'Normalizar loudness')} />
        <ToggleRow label="Proteção contra clipping (limiter)" checked={st.clippingProtection !== false} onChange={v => void commit({ type: 'setSettings', clippingProtection: v }, 'Proteção contra clipping')} />
      </Section>
      <HistorySection revision={revision} />
    </>
  );
}

function HistorySection({ revision }: { revision: string }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Rev[] | null>(null);
  useEffect(() => {
    if (!open || !state.projectId) return;
    let alive = true;
    api<{ revisions?: Rev[] }>(`/projects/${state.projectId}/timeline/history`).then(r => { if (alive) setItems(r.revisions || []); }).catch(() => {});
    return () => { alive = false; };
  }, [open, revision]);
  useEffect(() => subscribe('project', () => setItems(null)), []);
  return (
    <section className={`cs-section${open ? ' is-open' : ''}`}>
      <header><button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)}><span className="cs-icon cs-section__chevron" dangerouslySetInnerHTML={{ __html: '<svg class="ic" viewBox="0 0 24 24" width="12" height="12"><path d="M9 6l6 6-6 6"/></svg>' }} /><span>Histórico de revisões</span></button></header>
      {open && <div className="cs-section__body">
        {!items ? <Note>Carregando…</Note> : !items.length ? <Note>Nenhuma revisão registrada.</Note> : (
          <ol className="cs-history">
            {items.slice(0, 40).map(r => {
              const cur = r.revision === revision;
              return (
                <li key={r.revision} className={cur ? 'is-current' : ''}>
                  <div><b title={r.summary}>{r.summary || r.revision}</b><span>{r.revision.replace('revision-', '#')} · {r.updatedBy}{r.savedAt ? ` · ${new Date(r.savedAt).toLocaleTimeString()}` : ''}</span></div>
                  {cur ? <Badge>Atual</Badge> : <Button size="sm" variant="ghost" onClick={async () => {
                    if (!(await confirmDialog({ title: 'Restaurar revisão', message: `Restaurar a timeline para "${r.summary || r.revision}"? A versão atual continua no histórico.`, confirmLabel: 'Restaurar' }))) return;
                    try {
                      await api(`/projects/${state.projectId}/timeline/restore`, { json: { targetRevision: r.revision, expectedRevision: state.timeline!.revision } });
                      await reloadTimeline(true); toast('Revisão restaurada');
                    } catch (err) { toast((err as Error).message, true); }
                  }}>Restaurar</Button>}
                </li>
              );
            })}
          </ol>
        )}
      </div>}
    </section>
  );
}
