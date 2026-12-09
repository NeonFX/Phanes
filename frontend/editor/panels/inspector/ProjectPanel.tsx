// Inspetor sem seleção: propriedades do projeto, marca, mixagem e histórico. O check-up e as correções automáticas
// moram no Revisar (barra lateral); aqui fica só o atalho para ele.
import { useEffect, useState } from 'react';
import { Section, Button, AsyncButton, Badge, Select } from '../../ds/components';
import { confirmDialog } from '../../ds/overlays';
import { state, commit, api, toast, reloadTimeline, sortedTracks, fmtDur, subscribe, emit, clipKind, whenIdle, fmtNum } from 'legacy:store';
import { requestRender } from 'legacy:player';
import { NumRow, Row, Seg, SelectRow, ToggleRow, Note } from './controls';
import { send } from './edit';
import { BrandSection } from './BrandSection';
import { barsOf } from './sections';
import '../studio-sound.css';

declare global { interface Window { CSTimebase: { PRESETS: string[]; value(v: string): number; ffmpeg(v: unknown): string } } }

type Rev = { revision: string; summary?: string; updatedBy?: string; savedAt?: string };

export function ProjectPanel({ revision }: { revision: string }) {
  const tl = state.timeline!;
  const st = tl.settings;
  const duck = st.audioDucking || {};
  const duckMode = ['broadband', 'dynamic-eq', 'hybrid'].includes(String(duck.mode)) ? String(duck.mode) : 'broadband';
  const [mixPreset, setMixPreset] = useState<'shorts' | 'youtube' | 'podcast' | 'cinematic'>(
    st.aspectRatio === '9:16' ? 'shorts' : 'youtube'
  );
  const audioTracks = sortedTracks().filter(t => t.type === 'audio' || t.type === 'video');
  const TB = window.CSTimebase;
  // Trocar a proporção deixa barras em volta de quem foi gravado no outro sentido: oferece cobrir o quadro aqui mesmo,
  // sem obrigar a selecionar clipe por clipe.
  const barred = tl.clips.filter(c => ['video', 'image'].includes(clipKind(c)) && barsOf(c, st.width, st.height));
  const barredVideos = barred.filter(c => clipKind(c) === 'video' && !c.freeze);
  const [following, setFollowing] = useState('');
  // Reenquadramento automático (o mesmo de Ferramentas avançadas, com os padrões): o recorte acompanha o assunto.
  const followSubject = async () => {
    let done = 0;
    try {
      for (const c of barredVideos) {
        setFollowing(barredVideos.length > 1 ? `Analisando ${done + 1} de ${barredVideos.length}…` : 'Analisando o vídeo…');
        await whenIdle();
        const plan = await api<{ id: string; revision: string }>('/creative/visual_pipeline', { json: { projectId: state.projectId, action: 'reframe-analyze', clipId: c.id, format: st.aspectRatio, layout: 'crop', content: 'auto' } });
        await api('/creative/visual_pipeline', { json: { projectId: state.projectId, action: 'reframe-apply', reframeId: plan.id, expectedRevision: plan.revision } });
        await reloadTimeline(true);
        done++;
      }
      toast(done === 1 ? 'O recorte agora acompanha o assunto. Ctrl+Z desfaz.' : `O recorte agora acompanha o assunto em ${done} clipes. Ctrl+Z desfaz.`);
    } catch (err) {
      if (done) await reloadTimeline(true).catch(() => {});
      toast((err as Error).message || 'Não foi possível reenquadrar', true);
    } finally { setFollowing(''); }
  };

  const balanceMix = async () => {
    if (!state.projectId) return;
    try {
      const res = await api<{ voiceAfter?: number; changes?: number }>('/creative/audio_balance', {
        json: {
          projectId: state.projectId,
          preset: mixPreset,
          duckingMode: duckMode,
          ...(duck.carveDb !== undefined ? { carveDb: Number(duck.carveDb) } : {}),
          ...(duck.carveFreqHz !== undefined ? { carveFreqHz: Number(duck.carveFreqHz) } : {}),
          treatVoice: true,
          expectedRevision: tl.revision
        }
      });
      await reloadTimeline(true);
      toast(`Mix balanceado (${mixPreset}${res.voiceAfter != null ? ` · voz ${res.voiceAfter} LUFS` : ''})`);
    } catch (err) {
      toast((err as Error).message || 'Não foi possível balancear o mix', true);
    }
  };

  return (
    <>
      <Section id="insp-project" title="Projeto">
        <Row label="Proporção"><Seg label="Proporção" value={st.aspectRatio} options={[['16:9', '16:9'], ['9:16', '9:16'], ['1:1', '1:1'], ['4:5', '4:5']]} onPick={v => void commit({ type: 'setSettings', aspectRatio: v }, `Formato ${v}`)} /></Row>
        {barred.length > 0 && <Note tone="warn">{barred.length === 1 ? 'Um clipe fica com barras neste formato.' : `${barred.length} clipes ficam com barras neste formato.`} {following || <>
          <button type="button" className="cs-link" title="Amplia cada um até cobrir o quadro; o que passar das bordas é cortado. Depois dá para reposicionar arrastando no monitor."
            onClick={() => void commit(barred.map(c => ({ type: 'setClip', clipId: c.id, transform: { fit: 'cover' } })), 'Preencher o quadro')}>Preencher o quadro</button>
          {barredVideos.length > 0 && <> ou <button type="button" className="cs-link" title="Analisa o vídeo e move o recorte para manter a pessoa ou o assunto no quadro. Leva alguns segundos por clipe."
            onClick={() => void followSubject()}>seguir o assunto</button></>}
        </>}</Note>}
        <SelectRow label="Resolução" value={st.resolution || '1080p'} options={[['720p', '720p'], ['1080p', '1080p'], ['4k', '4K']]} onChange={v => void commit({ type: 'setSettings', resolution: v }, `Resolução ${v}`)} />
        {TB && <SelectRow label="Quadros/s" value={TB.ffmpeg(st.fpsRate || st.fps)} options={TB.PRESETS.map(v => [v, fmtNum(TB.value(v), 3)])} onChange={v => void commit({ type: 'setSettings', fps: v }, `${v} fps`)} />}
        <div className="cs-meta-line">{st.width}×{st.height} · {fmtDur(tl.duration)} · {tl.clips.length} {tl.clips.length === 1 ? 'clipe' : 'clipes'}</div>
        <Button size="sm" variant="ghost" icon="checklist" title="Check-up antes de exportar e correções automáticas" onClick={() => emit('open-tab', 'review')}>Revisar o vídeo</Button>
      </Section>
      <BrandSection revision={revision} />
      <Section id="insp-mix" title="Mixagem das faixas">
        {audioTracks.map(t => (
          <NumRow key={t.id} label={t.name} value={t.volume ?? 1} spec={{ min: 0, max: 2, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 1, hardMin: 0, hardMax: 4 }}
            onLive={v => { t.volume = v; requestRender(); }}
            onSend={(v, final) => send(`trk:${t.id}`, { type: 'updateTrack', trackId: t.id, volume: v }, 'Volume da faixa', final)} />
        ))}
        <div className="cs-group-label">Ducking e loudness</div>
        <ToggleRow label="Abaixar a música quando houver narração" checked={Boolean(duck.enabled)} onChange={v => void commit({ type: 'configureDucking', enabled: v }, 'Ducking')} />
        {duck.enabled && (
          <>
            <Row label="Modo" hint="Volume reduz toda a música; EQ Dinâmico recorta só a faixa da voz preservando graves e agudos; Híbrido combina os dois.">
              <Seg label="Modo de ducking" value={duckMode}
                options={[['broadband', 'Volume'], ['dynamic-eq', 'EQ Dinâmico'], ['hybrid', 'Híbrido']]}
                onPick={v => void commit({ type: 'configureDucking', enabled: true, mode: v }, `Ducking: ${v}`)} />
            </Row>
            {/* Os padrões servem para fala comum; os números ficam recolhidos até alguém pedir. */}
            <details className="cs-fine-tune">
            <summary>Ajuste fino</summary>
            <NumRow label="Limiar" value={Number(duck.thresholdDb ?? -24)} spec={{ min: -60, max: -1, step: 1, unit: 'dB', reset: -24, hardMin: -60, hardMax: -1 }}
              onLive={() => {}} onSend={(v, final) => send('duck:thresholdDb', { type: 'configureDucking', thresholdDb: v }, 'Limiar', final)} />
            {(duckMode === 'dynamic-eq' || duckMode === 'hybrid') && (
              <>
                <NumRow label="Recorte vocal" value={Number(duck.carveDb ?? -9)} spec={{ min: -24, max: 0, step: 0.5, digits: 1, unit: 'dB', reset: -9, hardMin: -24, hardMax: 0 }}
                  onLive={() => {}} onSend={(v, final) => send('duck:carveDb', { type: 'configureDucking', carveDb: v }, 'Recorte vocal', final)} />
                <NumRow label="Freq. vocal" value={Number(duck.carveFreqHz ?? 1200)} spec={{ min: 300, max: 4000, step: 50, digits: 0, unit: 'Hz', reset: 1200, hardMin: 300, hardMax: 4000 }}
                  onLive={() => {}} onSend={(v, final) => send('duck:carveFreqHz', { type: 'configureDucking', carveFreqHz: v }, 'Frequência vocal', final)} />
                <NumRow label="Q vocal" value={Number(duck.carveQ ?? 1.4)} spec={{ min: 0.4, max: 6, step: 0.1, digits: 1, reset: 1.4, hardMin: 0.4, hardMax: 6 }}
                  onLive={() => {}} onSend={(v, final) => send('duck:carveQ', { type: 'configureDucking', carveQ: v }, 'Largura Q', final)} />
              </>
            )}
            {(duckMode === 'broadband' || duckMode === 'hybrid') && (
              <>
                <NumRow label="Redução" value={Number(duck.reductionDb ?? (duckMode === 'hybrid' ? -5 : -15))}
                  spec={{ min: -40, max: 0, step: 1, unit: 'dB', reset: duckMode === 'hybrid' ? -5 : -15, hardMin: -40, hardMax: 0 }}
                  onLive={() => {}} onSend={(v, final) => send('duck:reductionDb', { type: 'configureDucking', reductionDb: v }, 'Redução', final)} />
                <NumRow label="Ganho mín." value={Number(duck.minGainDb ?? duck.reductionDb ?? (duckMode === 'hybrid' ? -5 : -15))}
                  spec={{ min: -60, max: 0, step: 1, unit: 'dB', reset: duckMode === 'hybrid' ? -5 : -15, hardMin: -60, hardMax: 0 }}
                  onLive={() => {}} onSend={(v, final) => send('duck:minGainDb', { type: 'configureDucking', minGainDb: v }, 'Ganho mín.', final)} />
              </>
            )}
            <NumRow label="Attack" value={Number(duck.attackMs ?? 80)} spec={{ min: 1, max: 2000, step: 1, unit: 'ms', reset: 80, hardMin: 1, hardMax: 2000 }}
              onLive={() => {}} onSend={(v, final) => send('duck:attackMs', { type: 'configureDucking', attackMs: v }, 'Attack', final)} />
            <NumRow label="Release" value={Number(duck.releaseMs ?? 500)} spec={{ min: 20, max: 9000, step: 10, unit: 'ms', reset: 500, hardMin: 20, hardMax: 9000 }}
              onLive={() => {}} onSend={(v, final) => send('duck:releaseMs', { type: 'configureDucking', releaseMs: v }, 'Release', final)} />
            </details>
          </>
        )}
        <ToggleRow label={`Normalizar loudness na exportação (${st.loudnessTarget ?? -14} LUFS)`} checked={Boolean(st.audioNormalize)} onChange={v => void commit({ type: 'setSettings', audioNormalize: v }, 'Normalizar loudness')} />
        <ToggleRow label="Proteção contra clipping (limiter)" checked={st.clippingProtection !== false} onChange={v => void commit({ type: 'setSettings', clippingProtection: v }, 'Proteção contra clipping')} />
        <div className="cs-mix-quick">
          <Select aria-label="Perfil de mixagem" value={mixPreset}
            onChange={e => setMixPreset(e.target.value as 'shorts' | 'youtube' | 'podcast' | 'cinematic')}
            options={[
              { value: 'shorts', label: 'Shorts · voz −16' },
              { value: 'youtube', label: 'YouTube · voz −17' },
              { value: 'podcast', label: 'Podcast · voz −18' },
              { value: 'cinematic', label: 'Cinema · voz −20' }
            ]} />
          <AsyncButton size="sm" variant="primary" icon="sparkles" disabled={!tl.clips.length} onRun={balanceMix}>
            Balancear mix
          </AsyncButton>
        </div>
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
