// Som da gravação, no topo da aba Áudio: o que quem edita procura quando "o som está ruim".
// Studio Sound nas falas (ou no clipe selecionado), música abaixando sob a fala, volumes equilibrados e
// volume padrão na exportação — as mesmas operações do inspetor e do painel do projeto, num lugar só.
import { useMemo } from 'react';
import { state, commit, api, toast, reloadTimeline, selectedClips, clipKind, type Clip } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { AsyncButton, Toggle } from '../ds/components';

/** Clipes que carregam fala: a faixa principal e as faixas de voz (vídeo com áudio separado fala pelo clipe de áudio). */
function speechClips(): Clip[] {
  const tl = state.timeline;
  if (!tl) return [];
  const tracks = new Map(tl.tracks.map(t => [t.id, t]));
  return tl.clips.filter(c => {
    const tr = tracks.get(c.trackId);
    if (!c.mediaName || c.type === 'caption' || c.mediaKind === 'image' || c.linkedAudioId || !tr) return false;
    return tr.role === 'main' || (tr.type === 'audio' && tr.role === 'voice');
  });
}

export function SoundCard() {
  const view = useEditorState(['timeline', 'selection'], () => {
    const sel = selectedClips().filter(c => ['video', 'audio'].includes(clipKind(c)) && !c.linkedAudioId);
    const targets = sel.length ? sel : speechClips();
    const st: Record<string, any> = state.timeline?.settings || {};
    return {
      ids: targets.map(c => c.id).join(','),
      fromSelection: sel.length > 0,
      voiceOn: targets.length > 0 && targets.every(c => Boolean((c.audio as { voice?: { enabled?: boolean } })?.voice?.enabled)),
      ducking: Boolean((st.audioDucking as { enabled?: boolean } | undefined)?.enabled),
      normalize: Boolean(st.audioNormalize),
      target: Number(st.loudnessTarget ?? -16),
      vertical: st.aspectRatio === '9:16'
    };
  });
  const targets = useMemo(() => (state.timeline?.clips || []).filter(c => view.ids.split(',').includes(c.id)), [view.ids]);
  const n = targets.length;

  const setVoice = (on: boolean) => {
    if (!n) return;
    void commit(targets.map(c => ({ type: 'setClip', clipId: c.id, audio: { voice: on ? { ...((c.audio as { voice?: object })?.voice || {}), enabled: true } : { enabled: false } } })),
      on ? 'Ativar Studio Sound' : 'Desativar Studio Sound');
  };
  const calibrate = async () => {
    // uma análise por gravação: os pedaços de um mesmo arquivo recebem a mesma cadeia num passo só de desfazer
    const byMedia = new Map<string, string[]>();
    for (const c of targets) {
      const key = String(c.mediaName || c.id);
      byMedia.set(key, [...(byMedia.get(key) || []), c.id]);
    }
    for (const clipIds of byMedia.values()) {
      await api(`/projects/${encodeURIComponent(state.projectId || '')}/audio/calibrate-voice`, { method: 'POST', json: { clipIds, expectedRevision: state.timeline?.revision } });
      await reloadTimeline(true);
    }
    toast(n > 1 ? `Studio Sound ajustado em ${n} clipes` : 'Studio Sound ajustado');
  };
  const balance = async () => {
    const r = await api<{ voiceAfter?: number }>('/creative/audio_balance', {
      json: { projectId: state.projectId, preset: view.vertical ? 'shorts' : 'youtube', treatVoice: true, expectedRevision: state.timeline?.revision }
    });
    await reloadTimeline(true);
    toast(r.voiceAfter != null ? `Volumes equilibrados · voz em ${r.voiceAfter} LUFS · Ctrl+Z desfaz` : 'Volumes equilibrados · Ctrl+Z desfaz');
  };

  return (
    <section className="cs-sound-card" aria-label="Som da gravação">
      <div className="cs-sound-card__head">
        <b>Som da gravação</b>
        <span>{!n ? 'sem fala na timeline' : view.fromSelection ? `${n} clipe${n > 1 ? 's' : ''} selecionado${n > 1 ? 's' : ''}` : `${n} clipe${n > 1 ? 's' : ''} de fala`}</span>
      </div>
      <Toggle label="Studio Sound" hint="Tira ruído e deixa a voz clara e presente" checked={view.voiceOn} disabled={!n} onChange={setVoice} />
      <Toggle label="Abaixar a música quando houver fala" checked={view.ducking} onChange={v => void commit({ type: 'configureDucking', enabled: v }, 'Ducking')} />
      <Toggle label={`Volume padrão na exportação (${view.target} LUFS)`} checked={view.normalize} onChange={v => void commit({ type: 'setSettings', audioNormalize: v }, 'Normalizar loudness')} />
      <div className="cs-sound-card__actions">
        <AsyncButton size="sm" variant="subtle" icon="sparkle" disabled={!n} onRun={calibrate}>Ajustar à gravação</AsyncButton>
        <AsyncButton size="sm" variant="subtle" icon="audio" disabled={!n} onRun={balance}>Equilibrar volumes</AsyncButton>
      </div>
    </section>
  );
}
