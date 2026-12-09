// Tratamento de áudio da gravação (voz de apresentador, narração, entrevista).
// Duas camadas, as mesmas da ferramenta MCP audio_treatment:
//   - Limpeza (ruído, zumbido, estalos, saturação, fundo entre frases) → arquivo derivado, igual no preview e na exportação;
//   - Voz (graves, abafado, compressão, sibilância, presença, brilho) → ao vivo no preview e na exportação.
// Por padrão vale para todos os clipes da mesma gravação (uma transação, um desfazer).
import { useEffect, useState } from 'react';
import { Section, Button, Badge, ProgressBar, Spinner, Toggle } from '../../ds/components';
import { state, commit, api, toast, reloadTimeline, flushDebounced, whenIdle, trackById, type Clip, type Op } from 'legacy:store';
import { requestRender } from 'legacy:player';
import { cleanState, cleanupActive, audioBypassed, setAudioBypass, retryClean } from 'legacy:clean-audio';
import { NumRow, Row, Seg, Note, type NumSpec } from './controls';
import { send, useTick } from './edit';

type Measured = { noiseFloorDb: number; speechDb: number; snrDb: number; humExcessDb?: number };
type Cleanup = { enabled?: boolean; denoise?: number; deReverb?: number; noiseFloorDb?: number; hum?: number; declick?: boolean; declip?: boolean; gate?: number; profile?: { start: number; end: number } | null; measured?: Measured; [k: string]: unknown };
type Voice = { enabled?: boolean; preset?: string; [k: string]: unknown };
type Analysis = {
  available: boolean; reason?: string; noiseFloorDb: number; speechDb: number; snrDb: number; level: string;
  hum: { freq: number; excessDb: number } | null; clipping: { frames: number; ratio: number }; reverb?: { detected: boolean; medianDecayDb: number | null; samples: number }; profile: { start: number; end: number } | null;
  recommended: Cleanup; reasons: Record<string, string>;
  after: { key: string; noiseFloorDb: number; speechDb: number; snrDb: number; level: string } | null;
};
type Preset = { id: string; label: string; [k: string]: unknown };

const LEVEL: Record<string, [string, 'ok' | 'info' | 'warn' | 'danger']> = {
  clean: ['Limpa', 'ok'], light: ['Ruído leve', 'info'], noisy: ['Ruidosa', 'warn'], 'very-noisy': ['Muito ruidosa', 'danger']
};
const VOICE_ROWS: Array<[string, string, NumSpec, string]> = [
  ['hpf', 'Graves', { min: 60, max: 140, step: 1, unit: 'Hz', reset: 80, hardMin: 60, hardMax: 140 }, 'Corta o ronco abaixo desta frequência (passa-altas)'],
  ['mudGain', 'Abafado', { min: -8, max: 0, step: 0.5, digits: 1, unit: 'dB', reset: 0, hardMin: -8, hardMax: 0 }, 'Reduz a região de 300 Hz que deixa a voz embolada'],
  ['ratio', 'Compressão', { min: 1, max: 6, step: 0.1, digits: 1, unit: ':1', reset: 2.5, hardMin: 1, hardMax: 6 }, 'Aproxima trechos fortes e fracos da fala'],
  ['thresholdDb', 'Limiar', { min: -50, max: 0, step: 0.5, digits: 1, unit: 'dB', reset: -24, hardMin: -50, hardMax: 0 }, 'A partir de que nível a compressão atua'],
  ['deess', 'Sibilância', { min: 0, max: 0.95, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0.3, hardMin: 0, hardMax: 0.95 }, 'Suaviza o "s" e o "x" estridentes (só na exportação; o preview não tem esse filtro)'],
  ['presenceGain', 'Presença', { min: -6, max: 6, step: 0.5, digits: 1, unit: 'dB', reset: 0, hardMin: -6, hardMax: 6 }, 'Realce em 3,5 kHz: a voz fica à frente'],
  ['airGain', 'Brilho', { min: 0, max: 4, step: 0.5, digits: 1, unit: 'dB', reset: 0, hardMin: 0, hardMax: 4 }, 'Agudos suaves acima de 10 kHz'],
  ['makeupDb', 'Ganho', { min: -12, max: 12, step: 0.5, digits: 1, unit: 'dB', reset: 0, hardMin: -12, hardMax: 12 }, 'Compensa o nível depois da compressão']
];

// ruído tratado dentro da cadeia de voz: só aparece quando o clipe já tem (calibração automática ou MCP); o caminho normal é a Limpeza
const VOICE_DENOISE: [string, string, NumSpec, string] = ['denoise', 'Ruído na voz', { min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0, hardMin: 0, hardMax: 1 }, 'Redução de ruído gravada junto do ajuste de voz. Para tirar ruído, prefira a Limpeza acima'];

const analyses = new Map<string, Analysis>(); // projeto|mídia → última medida (sobrevive à troca de clipe)
let presetsCache: { projectId: string; voice: Preset[] } | null = null;
const tool = <T,>(args: Record<string, unknown>) => api<T>('/finishing', { json: { tool: 'audio_treatment', projectId: state.projectId, ...args } });
const db = (v: number | null | undefined) => (Number.isFinite(v) ? `${Math.round(Number(v))}` : '—');
const audible = (c: Clip) => Boolean(c.mediaName) && !['text', 'caption', 'graphic'].includes(String(c.type)) && !/\.(png|jpe?g|webp|gif)$/i.test(String(c.mediaName));

export function TreatmentSection({ clip, locked }: { clip: Clip; locked: boolean }) {
  useTick(['clean-audio', 'audio-bypass']);
  const media = String(clip.mediaName || '');
  const akey = `${state.projectId}|${media}`;
  const [scope, setScope] = useState<'media' | 'clip'>('media');
  const [analysis, setAnalysis] = useState<Analysis | null>(() => analyses.get(akey) || null);
  const [busy, setBusy] = useState<'' | 'analyze' | 'voice' | 'cleanup'>('');
  const [fine, setFine] = useState(false);
  const [presets, setPresets] = useState<Preset[]>(() => (presetsCache?.projectId === state.projectId ? presetsCache.voice : []));
  useEffect(() => { setAnalysis(analyses.get(akey) || null); }, [akey]);
  useEffect(() => () => { if (audioBypassed()) setAudioBypass(false); }, []);
  useEffect(() => {
    if (presets.length || !state.projectId) return;
    let alive = true;
    tool<{ presets: { voice: Preset[] } }>({ action: 'status' }).then(r => {
      presetsCache = { projectId: state.projectId!, voice: r.presets?.voice || [] };
      if (alive) setPresets(presetsCache.voice);
    }).catch(() => {});
    return () => { alive = false; };
  }, [presets.length]);

  const all = state.timeline!.clips.filter(c => c.mediaName === media && audible(c));
  const targets = (scope === 'media' ? all : [clip]).filter(c => !trackById(c.trackId)?.locked);
  const cleanup = (clip.audio?.cleanup || null) as Cleanup | null;
  const voice = (clip.audio?.voice || null) as Voice | null;
  const cleanOn = Boolean(cleanup && cleanup.enabled !== false && cleanupActive(cleanup));
  const voiceOn = Boolean(voice && voice.enabled !== false);
  const sig = (c: Clip) => JSON.stringify([c.audio?.cleanup || null, c.audio?.voice || null]);
  const mixed = all.length > 1 && all.some(c => sig(c) !== sig(clip));
  const cs = cleanState(media, cleanup) as { status: string; progress?: number | null; error?: string; key?: string };
  const pending = cleanOn && !['ready', 'failed', 'off'].includes(cs.status);
  const bypass = audioBypassed();

  const ops = (audio: Record<string, unknown>): Op[] => targets.map(c => ({ type: 'setClip', clipId: c.id, audio }));
  const scopeLabel = scope === 'media' && targets.length > 1 ? ` em ${targets.length} clipes` : '';

  async function runAnalysis(): Promise<Analysis | null> {
    setBusy('analyze');
    try {
      const a = await tool<Analysis>({ action: 'analyze', mediaName: media });
      analyses.set(akey, a); setAnalysis(a);
      if (!a.available) toast(a.reason || 'Não deu para medir esta gravação.', true);
      return a;
    } catch (err) { toast((err as Error).message, true); return null; }
    finally { setBusy(''); }
  }
  // quando o arquivo limpo fica pronto, mede o resultado (antes → depois)
  useEffect(() => {
    if (cs.status === 'ready' && analysis?.available && analysis.after?.key !== cs.key && !busy) void runAnalysis();
  }, [cs.status, cs.key]);

  function setCleanup(patch: Partial<Cleanup>, label: string) {
    const base = cleanup && cleanup.enabled !== false ? cleanup : (analysis?.recommended?.enabled ? analysis.recommended : {});
    void commit(ops({ cleanup: { ...base, enabled: true, ...patch } }), `${label}${scopeLabel}`);
  }
  async function toggleCleanup(on: boolean) {
    if (!on) { void commit(ops({ cleanup: { enabled: false } }), `Limpeza desligada${scopeLabel}`); return; }
    const a = analysis?.available ? analysis : await runAnalysis();
    const rec = a?.available ? a.recommended : null;
    // gravação já limpa: liga uma limpeza leve (a pessoa pediu), com o piso medido
    const spec = rec?.enabled ? rec : { ...(rec || {}), enabled: true, denoise: 0.35, gate: 0 };
    void commit(ops({ cleanup: spec }), `Limpeza${scopeLabel}`);
  }
  async function applySuggestion() {
    if (!analysis?.recommended) return;
    void commit(ops({ cleanup: analysis.recommended.enabled ? analysis.recommended : { enabled: false } }), `Limpeza sugerida${scopeLabel}`);
  }
  async function viaTool(voiceArg: unknown, label: string) {
    setBusy('voice');
    try {
      flushDebounced(); await whenIdle();
      await tool({ action: 'apply', ...(scope === 'media' ? { mediaName: media } : { clipIds: [clip.id] }), voice: voiceArg, expectedRevision: state.timeline?.revision });
      await reloadTimeline();
      toast(label);
    } catch (err) { toast((err as Error).message, true); }
    finally { setBusy(''); }
  }
  function toggleVoice(on: boolean) {
    if (!on) { void commit(ops({ voice: { enabled: false } }), `Voz sem tratamento${scopeLabel}`); return; }
    void viaTool(presets[0]?.id || 'natural', 'Tratamento de voz ligado');
  }
  // ajuste fino: aplica ao vivo no preview (mesma cadeia da exportação) e grava no fim do gesto
  const voiceVal = (k: string) => Number(voice?.[k]) || 0;
  function voiceLive(k: string, v: number) {
    for (const c of targets) { const cur = (c.audio?.voice || {}) as Voice; const { preset: _p, ...rest } = cur; c.audio = { ...c.audio, voice: { ...rest, enabled: true, [k]: v } }; }
    requestRender();
  }
  function voiceSend(k: string, v: number, label: string, final: boolean) {
    const { preset: _p, ...rest } = (voice || {}) as Voice;
    send(`${media}:${scope}:voice.${k}`, ops({ voice: { ...rest, enabled: true, [k]: v } }), `${label}${scopeLabel}`, final);
  }

  const m: Measured | null = analysis?.available ? analysis : (cleanup?.measured || null);
  const level = analysis?.available ? analysis.level : null;
  const after = analysis?.after && analysis.after.key === cs.key && cleanOn ? analysis.after : null;
  const recDiffers = Boolean(analysis?.available && analysis.recommended && JSON.stringify(pick(analysis.recommended)) !== JSON.stringify(pick(cleanup)));

  const badge = pending ? <Badge tone="accent" title="Gerando o áudio limpo">{cs.progress ? `${Math.round(cs.progress * 100)}%` : <Spinner size={10} />}</Badge>
    : cs.status === 'failed' && cleanOn ? <Badge tone="danger">falhou</Badge>
    : bypass ? <Badge tone="warn" title="Preview sem limpeza nem voz">original</Badge>
    : mixed ? <Badge title="Os clipes desta gravação têm ajustes diferentes">misto</Badge>
    : (cleanOn || voiceOn) ? <Badge tone="ok">ativo</Badge> : undefined;

  return (
    <Section id="insp-treatment" title="Tratamento" badge={badge}
      actions={<button type="button" className={`cs-ab${bypass ? ' is-on' : ''}`} aria-pressed={bypass} disabled={!cleanOn && !voiceOn}
        title={bypass ? 'Ouvindo o original — clique para voltar ao tratado' : 'Comparar com o original (A/B)'} onClick={() => setAudioBypass(!bypass)}>A/B</button>}>

      {/* diagnóstico */}
      {m ? (
        <div className="cs-diag">
          <div className="cs-diag__stats">
            <Stat label="Ruído" value={after ? `${db(m.noiseFloorDb)}→${db(after.noiseFloorDb)}` : db(m.noiseFloorDb)} unit="dB" hint={analysis?.reasons?.denoise} />
            <Stat label="Fala" value={db(m.speechDb)} unit="dB" />
            <Stat label="Margem" value={after ? `${db(m.snrDb)}→${db(after.snrDb)}` : db(m.snrDb)} unit="dB" hint="Distância entre a fala e o fundo: acima de 40 dB soa limpo" />
          </div>
          <Meter floor={m.noiseFloorDb} speech={m.speechDb} after={after?.noiseFloorDb} />
          <div className="cs-diag__tags">
            {level && <Badge tone={LEVEL[level]?.[1] || 'neutral'}>{LEVEL[level]?.[0] || level}</Badge>}
            {analysis?.hum && <Badge tone="warn" title={analysis.reasons?.hum}>zumbido {analysis.hum.freq} Hz</Badge>}
            {analysis?.reverb?.detected && <Badge tone="warn" title={analysis.reasons?.deReverb}>eco de sala</Badge>}
            {analysis?.clipping && analysis.clipping.ratio > 0.002 && <Badge tone="danger" title={analysis.reasons?.declip}>saturação</Badge>}
            <span className="cs-diag__spacer" />
            {recDiffers && <Button size="sm" variant="primary" disabled={locked} onClick={() => void applySuggestion()}>Aplicar sugestão</Button>}
            <Button size="sm" variant="ghost" icon="refresh" loading={busy === 'analyze'} onClick={() => void runAnalysis()} aria-label="Medir de novo" title="Medir de novo" />
          </div>
        </div>
      ) : (
        <Button size="sm" icon="insight" loading={busy === 'analyze'} onClick={() => void runAnalysis()}>Analisar gravação</Button>
      )}

      {all.length > 1 && (
        <Row label="Aplicar em"><Seg label="Alcance" value={scope} options={[['media', `Gravação (${all.length})`, 'Todos os clipes desta gravação'], ['clip', 'Este clipe']]} onPick={v => setScope(v as 'media' | 'clip')} /></Row>
      )}

      {/* limpeza */}
      <div className="cs-treat__head">
        <Toggle label="Limpeza" checked={cleanOn} disabled={locked || busy === 'analyze'} onChange={v => void toggleCleanup(v)} hint="Tira ruído, eco de sala (de-reverb), zumbido, estalos e saturação" />
      </div>
      {cleanOn && <>
        <NumRow label="Ruído" value={Number(cleanup?.denoise) || 0} disabled={locked} hint={analysis?.reasons?.denoise || 'Quanto do ruído de fundo constante sai'}
          spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0.5, hardMin: 0, hardMax: 1 }}
          onLive={() => {}} onSend={(v, final) => { if (final) setCleanup({ denoise: v }, 'Redução de ruído'); }} />
        <NumRow label="Eco / sala" value={Number(cleanup?.deReverb) || 0} disabled={locked} hint={analysis?.reasons?.deReverb || 'Remove eco e reverberação de ambientes sem tratamento acústico (WPE local)'}
          spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0, hardMin: 0, hardMax: 1 }}
          onLive={() => {}} onSend={(v, final) => { if (final) setCleanup({ deReverb: v }, 'Remover eco (de-reverb)'); }} />
        <NumRow label="Entre frases" value={Number(cleanup?.gate) || 0} disabled={locked} hint={analysis?.reasons?.gate || 'Abaixa o fundo nas pausas da fala'}
          spec={{ min: 0, max: 1, step: 0.01, scale: 100, digits: 0, unit: '%', reset: 0, hardMin: 0, hardMax: 1 }}
          onLive={() => {}} onSend={(v, final) => { if (final) setCleanup({ gate: v }, 'Fundo entre frases'); }} />
        <Row label="Zumbido" hint={analysis?.reasons?.hum || 'Filtro da rede elétrica e harmônicos'}>
          <Seg label="Zumbido" value={String(cleanup?.hum || 0)} options={[['0', 'Não'], ['50', '50 Hz'], ['60', '60 Hz']]} onPick={v => setCleanup({ hum: Number(v) }, 'Zumbido')} />
        </Row>
        <Row label="Reparar">
          <Seg label="Reparar" multi value={[cleanup?.declick ? 'declick' : '', cleanup?.declip ? 'declip' : ''].filter(Boolean)}
            options={[['declick', 'Estalos', 'Remove cliques e estalos de boca'], ['declip', 'Saturação', 'Reconstrói picos estourados']]}
            onPick={v => setCleanup({ [v]: !cleanup?.[v] } as Partial<Cleanup>, v === 'declick' ? 'Estalos' : 'Saturação')} />
        </Row>
        {pending && <ProgressBar value={(cs.progress || 0) * 100} indeterminate={!cs.progress} label="Gerando o áudio limpo" />}
        {cs.status === 'failed' && <Note tone="error">{cs.error || 'Não deu para gerar o áudio limpo.'} <button type="button" className="cs-link" onClick={() => retryClean(media, cleanup)}>Tentar de novo</button></Note>}
      </>}

      {/* voz */}
      <div className="cs-treat__head">
        <Toggle label="Voz" checked={voiceOn} disabled={locked || busy === 'voice'} onChange={toggleVoice} hint="Timbre e dinâmica da fala" />
      </div>
      {(voiceOn || busy === 'voice') && <>
        <div className="cs-treat__presets">
          <Seg label="Estilo de voz" value={String(voice?.preset || '')}
            options={[['auto', 'Auto', 'Deriva o ajuste pela medida da gravação (até 1 min)'], ...presets.map(p => [p.id, p.label] as [string, string])]}
            onPick={v => { if (busy) return; void viaTool(v === 'auto' ? 'recommended' : v, v === 'auto' ? 'Voz ajustada pela medida' : `Voz: ${presets.find(p => p.id === v)?.label || v}`); }} />
          {busy === 'voice' && <Spinner size={12} />}
        </div>
        <button type="button" className="cs-disclosure" aria-expanded={fine} onClick={() => setFine(!fine)}>Ajuste fino</button>
        {fine && voiceOn && [...(voiceVal('denoise') > 0 ? [VOICE_DENOISE] : []), ...VOICE_ROWS].map(([k, label, spec, hint]) => (
          <NumRow key={k} label={label} value={voiceVal(k)} spec={spec} hint={String((voice?.reasons as Record<string, string> | undefined)?.[k === 'mudGain' ? 'mud' : k === 'ratio' || k === 'thresholdDb' ? 'compressor' : k === 'presenceGain' ? 'presence' : k === 'makeupDb' ? 'makeup' : k] || hint)}
            disabled={locked} onLive={v => voiceLive(k, v)} onSend={(v, final) => voiceSend(k, v, label, final)} />
        ))}
      </>}
    </Section>
  );
}

/** Só os campos que mudam o som (para comparar a sugestão com o que está aplicado). */
function pick(c: Cleanup | null | undefined) {
  if (!c || c.enabled === false) return null;
  return [c.denoise, c.deReverb || 0, c.hum, Boolean(c.declick), Boolean(c.declip), c.gate];
}

function Stat({ label, value, unit, hint }: { label: string; value: string; unit: string; hint?: string }) {
  return <div className="cs-diag__stat" title={hint}><b>{value}<small>{unit}</small></b><span>{label}</span></div>;
}

/** Régua de −90 a 0 dB: fundo (antes e depois da limpeza) e nível da fala. */
function Meter({ floor, speech, after }: { floor: number; speech: number; after?: number | null }) {
  const x = (v: number) => `${Math.max(0, Math.min(100, ((v + 90) / 90) * 100))}%`;
  const lo = Math.min(floor, after ?? floor);
  return (
    <div className="cs-meter" role="img" aria-label={`Fundo ${Math.round(floor)} dB${after != null ? `, depois ${Math.round(after)} dB` : ''}, fala ${Math.round(speech)} dB`}>
      <span className="cs-meter__gap" style={{ left: x(after ?? floor), width: `calc(${x(speech)} - ${x(after ?? floor)})` }} />
      {after != null && <i className="cs-meter__mark cs-meter__mark--after" style={{ left: x(after) }} />}
      <i className="cs-meter__mark cs-meter__mark--floor" style={{ left: x(floor), opacity: after != null ? 0.5 : 1 }} />
      <i className="cs-meter__mark cs-meter__mark--speech" style={{ left: x(speech) }} />
      <span className="cs-meter__floor-zone" style={{ width: x(lo) }} />
    </div>
  );
}
