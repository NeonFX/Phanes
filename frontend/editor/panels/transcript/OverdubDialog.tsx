// Overdub: troca um trecho da fala por voz local (perfil clonado e autorizado em Vozes IA).
// Planeja pelo trecho da timeline (start/end), gera prévia para ouvir e só então aplica — um Ctrl+Z desfaz.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, apiUrl, reloadTimeline, state, toast, type ApiError, fmtDecimal } from 'legacy:store';
import { Button, Input, NumberField, Select, Slider, Spinner, Toggle, Tooltip } from '../../ds/components';
import { Modal } from '../../ds/overlays';
import { Icon } from '../../ds/Icon';
import './overdub.css';

interface Voice {
  id: string; name: string; provider: string | null; cloneMode: string; ready: boolean;
}
interface Target {
  start: number; end: number; duration: number; isVideo: boolean; originalText: string; wordIds: string[];
  loudness: { effectiveLufs: number | null }; voiceChain: Record<string, unknown> | null;
}
interface Plan {
  revision: string; target: Target; context: { before: string; after: string }; voices: Voice[]; notice: string | null;
}
interface Preview {
  previewId: string; target: Target; trimMethod: string; baseDuration: number; duration: number; measuredLufs: number | null; audioUrl: string;
}

const TRIM_METHOD: Record<string, string> = {
  'whisper-context-alignment': 'Recortado do contexto',
  'direct-synthesis-fallback': 'Síntese direta',
  'direct-synthesis': 'Síntese direta',
  'direct-test-audio': 'Áudio de teste'
};

const speechEdit = <T,>(action: string, args: Record<string, unknown>) =>
  api<T>('/creative/speech_edit', { json: { projectId: state.projectId, action, ...args } });

export type OverdubRange = { start: number; end: number; text: string };

export function OverdubDialog({ range, onClose }: { range: OverdubRange | null; onClose: () => void }) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [version, setVersion] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [voiceId, setVoiceId] = useState('');
  const [seed, setSeed] = useState('');
  const [exaggeration, setExaggeration] = useState(0.5);
  const [useContext, setUseContext] = useState(true);
  const [contextWords, setContextWords] = useState(2);
  const [speed, setSpeed] = useState(1);
  const [crossfadeMs, setCrossfadeMs] = useState(40);
  const [gainDb, setGainDb] = useState(0);
  const [trimIn, setTrimIn] = useState(0);
  const [trimOut, setTrimOut] = useState(0);
  const [fitDuration, setFitDuration] = useState(false);
  const [matchLoudness, setMatchLoudness] = useState(true);
  const [matchVoiceChain, setMatchVoiceChain] = useState(true);
  const [updateCaptions, setUpdateCaptions] = useState(true);

  // cada abertura começa do zero, planejando o trecho escolhido
  useEffect(() => {
    if (!range) return;
    let alive = true;
    setPlan(null); setPreview(null); setError(null); setSeed(''); setSpeed(1); setCrossfadeMs(40); setGainDb(0);
    setTrimIn(0); setTrimOut(0); setUseContext(true); setContextWords(2); setMatchLoudness(true); setMatchVoiceChain(true); setUpdateCaptions(true);
    setLoading(true);
    speechEdit<Plan>('overdub-plan', { start: range.start, end: range.end, contextWords: 2 })
      .then(p => {
        if (!alive) return;
        setPlan(p);
        setText(p.target.originalText || range.text);
        setFitDuration(p.target.isVideo);
        setVoiceId((p.voices.find(v => v.ready) || p.voices[0])?.id || '');
      })
      .catch(err => { if (alive) setError((err as Error).message || 'Não foi possível planejar a troca.'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [range]);

  const voice = useMemo(() => plan?.voices.find(v => v.id === voiceId) || null, [plan, voiceId]);
  const stale = () => setPreview(null);

  const generate = useCallback(async (retune = false) => {
    if (!plan || !text.trim()) return;
    setPreviewBusy(true); setError(null);
    try {
      const s = seed.trim() === '' ? null : Number(seed);
      const res = await speechEdit<Preview>('overdub-preview', {
        ...(retune && preview ? { previewId: preview.previewId } : {}),
        wordIds: plan.target.wordIds, replacementText: text.trim(), contextWords: useContext ? contextWords : 0,
        voiceId: voiceId || undefined, seed: Number.isInteger(s) ? s : null,
        ...(voice?.provider === 'chatterbox' ? { sampling: { exaggeration } } : {}),
        speed, trimIn, trimOut, gainDb, crossfadeMs, fitDuration, matchLoudness, matchVoiceChain
      });
      setPreview(res); setVersion(v => v + 1);
    } catch (err) { setError((err as Error).message || 'Falha ao gerar a prévia.'); }
    finally { setPreviewBusy(false); }
  }, [plan, text, seed, preview, useContext, contextWords, voiceId, voice, exaggeration, speed, trimIn, trimOut, gainDb, crossfadeMs, fitDuration, matchLoudness, matchVoiceChain]);

  const apply = useCallback(async () => {
    if (!preview || !plan) return;
    setApplyBusy(true); setError(null);
    try {
      const res = await speechEdit<{ isVideo?: boolean; warnings?: string[] }>('overdub-apply', {
        previewId: preview.previewId, speed, trimIn, trimOut, gainDb, crossfadeMs, fitDuration, matchLoudness, matchVoiceChain, updateCaptions,
        expectedRevision: state.timeline?.revision || plan.revision
      });
      await reloadTimeline(true);
      onClose();
      toast(`Fala trocada${res.isVideo ? ' (só o áudio, sem sincronia labial)' : ''} · Ctrl+Z desfaz`);
      for (const w of res.warnings || []) toast(w);
    } catch (err) {
      const e = err as ApiError;
      if (e.status === 409 || e.data?.code === 'REVISION_CONFLICT') await reloadTimeline(true);
      setError(e.message || 'Falha ao aplicar na timeline.');
    } finally { setApplyBusy(false); }
  }, [preview, plan, speed, trimIn, trimOut, gainDb, crossfadeMs, fitDuration, matchLoudness, matchVoiceChain, updateCaptions, onClose]);

  const audioSrc = preview ? `${apiUrl(preview.audioUrl.startsWith('/api/') ? preview.audioUrl.slice(4) : preview.audioUrl)}&v=${version}` : '';

  return (
    <Modal
      open={Boolean(range)}
      onOpenChange={open => { if (!open) onClose(); }}
      title="Trocar a fala"
      description="Gera o trecho com uma voz sua, local. Ouça antes de aplicar."
      width={560}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Tooltip content={preview ? 'Um Ctrl+Z desfaz' : 'Gere a prévia primeiro'}>
            <span>
              <Button variant="primary" icon="check" loading={applyBusy} disabled={!preview || previewBusy} onClick={() => { void apply(); }}>Aplicar</Button>
            </span>
          </Tooltip>
        </>
      )}
    >
      <div className="cs-od" onKeyDown={e => e.stopPropagation()}>
        {loading ? (
          <div className="cs-empty"><Spinner size={18} /><b>Lendo o trecho…</b></div>
        ) : (
          <>
            {plan?.target.isVideo && (
              <div className="cs-od__warn" role="alert">
                <Icon name="alert" size={16} />
                <span>{plan.notice || 'Troca só o áudio; a imagem fica como está, sem sincronia labial.'}</span>
              </div>
            )}
            {plan && (
              <div className="cs-od__context">
                {plan.context.before && <span>… {plan.context.before}</span>}
                <strong>{plan.target.originalText || '(trecho)'}</strong>
                {plan.context.after && <span>{plan.context.after} …</span>}
                <div className="cs-od__stats" style={{ marginTop: 6 }}>
                  <span>{fmtDecimal(plan.target.duration, 2)} s</span>
                  <span>·</span>
                  <span>{plan.target.loudness.effectiveLufs ?? '—'} LUFS</span>
                  {plan.target.voiceChain && (<><span>·</span><span>Herda o Studio Sound</span></>)}
                </div>
              </div>
            )}

            <label className="cs-od__field">
              <span className="cs-od__label-row"><span>Novo texto</span><span>{text.length}/600</span></span>
              <textarea className="cs-textarea" rows={2} maxLength={600} value={text} placeholder="O que deve ser dito neste trecho"
                onChange={e => { setText(e.target.value); stale(); }} />
            </label>

            <div className="cs-od__grid2">
              <div className="cs-od__field">
                <span className="cs-od__label-row">Voz</span>
                {plan?.voices.length ? (
                  <Select aria-label="Voz" value={voiceId} onChange={e => { setVoiceId(e.target.value); stale(); }}
                    options={plan.voices.map(v => ({ value: v.id, label: `${v.name}${v.ready ? '' : ' · modelo não instalado'}` }))} />
                ) : (
                  <div className="cs-note cs-note--warn">Nenhuma voz sua autorizada. Crie uma em Áudio › Vozes IA.</div>
                )}
                {voice && !voice.ready && <div className="cs-note cs-note--warn">Instale o modelo desta voz em Vozes IA.</div>}
              </div>
              <div className="cs-od__field">
                <span className="cs-od__label-row">Variação (opcional)</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <Input type="number" min={0} max={2147483647} placeholder="Aleatória" aria-label="Semente da variação"
                    value={seed} onChange={e => { setSeed(e.target.value); stale(); }} />
                  {voice?.provider === 'chatterbox' && (
                    <NumberField label="Expressividade" min={0.25} max={2} step={0.05} precision={2} value={exaggeration}
                      onChange={v => { setExaggeration(v); stale(); }} />
                  )}
                </div>
              </div>
            </div>

            <div className="cs-od__grid2" style={{ alignItems: 'center' }}>
              <Toggle label="Usar as palavras vizinhas" checked={useContext} onChange={v => { setUseContext(v); stale(); }} />
              {useContext && (
                <Select aria-label="Palavras vizinhas" value={String(contextWords)} onChange={e => { setContextWords(Number(e.target.value)); stale(); }}
                  options={[1, 2, 4, 6].map(n => ({ value: String(n), label: `±${n} palavra${n > 1 ? 's' : ''}` }))} />
              )}
            </div>

            {error && <div className="cs-callout cs-callout--danger" role="alert"><Icon name="alert" size={14} /><span>{error}</span></div>}

            <div className="cs-od__audio-row">
              <Button variant={preview ? 'default' : 'primary'} icon="mic" loading={previewBusy}
                disabled={!text.trim() || !plan || !voice?.ready} onClick={() => { void generate(false); }}>Gerar prévia</Button>
              {preview && <Button size="sm" icon="refresh" loading={previewBusy} onClick={() => { void generate(true); }}>Refazer com os ajustes</Button>}
            </div>

            {preview && (
              <div className="cs-od__preview-box">
                <audio controls className="native-audio cs-tx-audio" src={audioSrc} />
                <div className="cs-od__stats">
                  <span>Prévia {fmtDecimal(preview.duration, 2)} s</span><span>·</span>
                  <span>Trecho {fmtDecimal(preview.target.duration, 2)} s</span><span>·</span>
                  <span>{preview.measuredLufs ?? '—'} LUFS</span><span>·</span>
                  <span>{TRIM_METHOD[preview.trimMethod] || preview.trimMethod}</span>
                </div>
                <div className="cs-od__tune">
                  <div className="cs-od__tune-row"><span>Velocidade</span>
                    <Slider label="Velocidade" min={0.75} max={1.35} step={0.01} value={speed} onChange={setSpeed} />
                    <NumberField label="Velocidade" min={0.75} max={1.35} step={0.01} precision={2} unit="x" value={speed} onChange={setSpeed} /></div>
                  <div className="cs-od__tune-row"><span>Emenda</span>
                    <Slider label="Emenda ms" min={0} max={500} step={5} value={crossfadeMs} onChange={setCrossfadeMs} />
                    <NumberField label="Emenda ms" min={0} max={500} step={5} precision={0} unit="ms" value={crossfadeMs} onChange={setCrossfadeMs} /></div>
                  <div className="cs-od__tune-row"><span>Volume</span>
                    <Slider label="Volume dB" min={-18} max={18} step={0.5} value={gainDb} onChange={setGainDb} />
                    <NumberField label="Volume dB" min={-18} max={18} step={0.5} precision={1} unit="dB" value={gainDb} onChange={setGainDb} /></div>
                  <div className="cs-od__grid2">
                    <div className="cs-od__field"><span className="cs-od__label-row">Cortar no início</span>
                      <NumberField label="Cortar no início" min={0} max={Math.max(0, preview.baseDuration - 0.1)} step={0.01} precision={2} unit="s" value={trimIn} onChange={setTrimIn} /></div>
                    <div className="cs-od__field"><span className="cs-od__label-row">Cortar no fim</span>
                      <NumberField label="Cortar no fim" min={0} max={Math.max(0, preview.baseDuration - trimIn - 0.08)} step={0.01} precision={2} unit="s" value={trimOut} onChange={setTrimOut} /></div>
                  </div>
                  <div className="cs-od__toggles">
                    <Toggle label="Caber no tempo do trecho original" checked={fitDuration} onChange={setFitDuration} />
                    <Toggle label="Igualar o volume ao original" checked={matchLoudness} onChange={setMatchLoudness} />
                    <Toggle label="Aplicar o mesmo Studio Sound" checked={matchVoiceChain} onChange={setMatchVoiceChain} />
                    <Toggle label="Atualizar as legendas" checked={updateCaptions} onChange={setUpdateCaptions} />
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
