// Gravador de voz (Stage A3): captura PCM local no navegador (WAV 48 kHz 16-bit, com fallback seguro para MediaRecorder)
// e importa direto para raw/ + opcionalmente insere na faixa a1 no playhead com calibração Studio Sound.
// Quando o vídeo tem um roteiro ligado (tela Textos), o texto aparece aqui para ler e rola no ritmo da fala.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  state, api, apiUrl, resolveApiOrigin, refreshMedias, reloadTimeline, select, toast, fmtTime, fps
} from 'legacy:store';
import { play as playTimeline, pause as pauseTimeline, setMonitorMute } from 'legacy:player';
import { Badge, Button, IconButton, Input, Select, StatusDot, Toggle } from '../ds/components';
import { Modal } from '../ds/overlays';
import { Icon } from '../ds/Icon';
import './studio-sound.css';

export interface VoiceRecorderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type RecPhase = 'idle' | 'countdown' | 'recording' | 'paused' | 'recorded';

interface AudioDeviceItem {
  deviceId: string;
  label: string;
}

/** Codifica blocos Float32 PCM em WAV 48 kHz mono 16-bit (com reamostragem linear se hardware diferir de 48 kHz). */
function encodeWav48k(chunks: Float32Array[], sourceRate: number): Blob {
  let total = 0;
  for (const c of chunks) total += c.length;
  const mono = new Float32Array(total);
  let pos = 0;
  for (const c of chunks) { mono.set(c, pos); pos += c.length; }

  const targetRate = 48000;
  let pcm = mono;
  if (sourceRate && sourceRate !== targetRate && total > 1) {
    const outLen = Math.max(1, Math.round(total * (targetRate / sourceRate)));
    const resampled = new Float32Array(outLen);
    const ratio = (total - 1) / Math.max(1, outLen - 1);
    for (let i = 0; i < outLen; i++) {
      const idx = i * ratio;
      const i0 = Math.floor(idx);
      const i1 = Math.min(total - 1, i0 + 1);
      const f = idx - i0;
      resampled[i] = mono[i0] * (1 - f) + mono[i1] * f;
    }
    pcm = resampled;
  }

  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const str = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  str(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function fmtRecTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0').replace('.', ',')}`;
}

interface ScriptBlock { kind: 'section' | 'line'; text: string }
/** O que se lê em voz alta: seções viram rótulos, marcações de cena [entre colchetes] e sinais de formatação saem. */
export function readableScript(body: string): ScriptBlock[] {
  const out: ScriptBlock[] = [];
  for (const raw of String(body || '').split(/\r?\n/)) {
    const head = /^\s{0,3}#{1,6}\s+(.*)$/.exec(raw);
    if (head) { if (head[1].trim()) out.push({ kind: 'section', text: head[1].trim() }); continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) continue;
    const text = raw.replace(/^\s{0,3}(>\s?)+/, '').replace(/^(\s*)([-*+]|\d{1,3}[.)])\s+(\[[ xX]\]\s+)?/, '')
      .replace(/\[[^\]\n]*\](?!\()/g, ' ').replace(/(\*\*|__|\*|_|`)/g, '').replace(/\s{2,}/g, ' ').trim();
    if (text) out.push({ kind: 'line', text });
  }
  return out;
}
const lsNum = (key: string, fallback: number) => { try { return Number(localStorage.getItem(key)) || fallback; } catch { return fallback; } };

function dbToMeterPct(db: number): number {
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

export function VoiceRecorder({ open, onOpenChange }: VoiceRecorderProps) {
  const [devices, setDevices] = useState<AudioDeviceItem[]>([]);
  const [deviceId, setDeviceId] = useState<string>('');
  const [phase, setPhase] = useState<RecPhase>('idle');
  const [countdown, setCountdown] = useState<number>(0);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [micError, setMicError] = useState<string | null>(null);
  const [useCountdown, setUseCountdown] = useState<boolean>(true);
  const [playVideoDuringRec, setPlayVideoDuringRec] = useState<boolean>(false);
  const [autoPlace, setAutoPlace] = useState<boolean>(true);
  const [treatVoice, setTreatVoice] = useState<boolean>(true);
  const [name, setName] = useState<string>('Locução');
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedExt, setRecordedExt] = useState<'wav' | 'webm'>('wav');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState<boolean>(false);
  const [script, setScript] = useState<{ id: string; title: string; blocks: ScriptBlock[]; words: number } | null>(null);
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [wpm, setWpm] = useState<number>(() => lsNum('cs.prompter.wpm', 150));
  const scriptBoxRef = useRef<HTMLDivElement>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const fallbackChunksRef = useRef<Blob[]>([]);
  const rafRef = useRef<number>(0);
  const countdownTimerRef = useRef<number>(0);
  const recTimerRef = useRef<number>(0);
  const phaseRef = useRef<RecPhase>('idle');
  const recAccumMsRef = useRef<number>(0);
  const recStartedAtRef = useRef<number>(0);
  const peakHoldRef = useRef<{ value: number; at: number }>({ value: -60, at: 0 });
  const videoPlayStartedRef = useRef<boolean>(false);
  const recStartPlayheadRef = useRef<number | null>(null);
  // medidor atualizado direto no DOM: setState a cada quadro re-renderizava o modal inteiro 60x/s
  const vuFillRef = useRef<HTMLDivElement>(null);
  const vuPeakRef = useRef<HTMLDivElement>(null);
  const vuPeakTextRef = useRef<HTMLSpanElement>(null);

  phaseRef.current = phase;

  const stopPlaybackMonitor = useCallback(() => {
    if (videoPlayStartedRef.current) {
      pauseTimeline();
      setMonitorMute(false);
      videoPlayStartedRef.current = false;
    }
  }, []);

  const stopMeterAndStream = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
    countdownTimerRef.current = 0;
    if (recTimerRef.current) clearInterval(recTimerRef.current);
    recTimerRef.current = 0;
    if (mediaRecRef.current && mediaRecRef.current.state !== 'inactive') {
      try { mediaRecRef.current.stop(); } catch {}
    }
    mediaRecRef.current = null;
    if (processorRef.current) {
      try { processorRef.current.disconnect(); } catch {}
      processorRef.current.onaudioprocess = null;
      processorRef.current = null;
    }
    if (silentGainRef.current) { try { silentGainRef.current.disconnect(); } catch {} silentGainRef.current = null; }
    if (analyserRef.current) { try { analyserRef.current.disconnect(); } catch {} analyserRef.current = null; }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      for (const tr of streamRef.current.getTracks()) tr.stop();
      streamRef.current = null;
    }
  }, []);

  const clearPreview = useCallback(() => {
    setPreviewUrl(prev => { if (prev) URL.revokeObjectURL(prev); return null; });
    setRecordedBlob(null);
  }, []);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs = all.filter(d => d.kind === 'audioinput');
    setDevices(inputs.map((d, i) => ({
      deviceId: d.deviceId,
      label: d.label || `Microfone ${i + 1}`
    })));
    if (inputs.length && !inputs.some(d => d.deviceId === deviceId)) {
      setDeviceId(inputs[0].deviceId);
    }
  }, [deviceId]);

  const startMonitor = useCallback(async (chosenDeviceId?: string) => {
    stopMeterAndStream();
    setMicError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicError('Captura de microfone indisponível neste navegador/contexto.');
      return;
    }
    try {
      const targetId = chosenDeviceId ?? deviceId;
      const audioConstraint: MediaTrackConstraints | boolean = targetId
        ? { deviceId: { exact: targetId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        : { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
      } catch (err) {
        if ((err as DOMException)?.name === 'OverconstrainedError') {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          throw err;
        }
      }
      streamRef.current = stream;
      await refreshDevices();

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx({ sampleRate: 48000 });
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      audioCtxRef.current = ctx;

      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyserRef.current = analyser;
      src.connect(analyser);

      // ScriptProcessor conectado a ganho zero garante coleta contínua de Float32 sem retorno nas caixas
      if (typeof ctx.createScriptProcessor === 'function') {
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const zero = ctx.createGain();
        zero.gain.value = 0;
        proc.onaudioprocess = ev => {
          if (phaseRef.current !== 'recording') return;
          const ch = ev.inputBuffer.getChannelData(0);
          chunksRef.current.push(new Float32Array(ch));
        };
        src.connect(proc);
        proc.connect(zero);
        zero.connect(ctx.destination);
        processorRef.current = proc;
        silentGainRef.current = zero;
      }

      const buf = new Float32Array(analyser.fftSize);
      const pumpMeter = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getFloatTimeDomainData(buf);
        let sum = 0, peak = 0;
        for (let i = 0; i < buf.length; i++) {
          const a = Math.abs(buf[i]);
          sum += buf[i] * buf[i];
          if (a > peak) peak = a;
        }
        const rmsDb = Math.max(-60, 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-6));
        const peakDb = Math.max(-60, 20 * Math.log10(peak + 1e-6));
        const now = performance.now();
        if (peakDb >= peakHoldRef.current.value || now - peakHoldRef.current.at > 1200) {
          peakHoldRef.current = { value: peakDb, at: now };
        } else {
          peakHoldRef.current.value = Math.max(-60, peakHoldRef.current.value - 0.35);
        }
        const hold = peakHoldRef.current.value;
        if (vuFillRef.current) vuFillRef.current.style.width = `${dbToMeterPct(rmsDb)}%`;
        if (vuPeakRef.current) vuPeakRef.current.style.left = `calc(${dbToMeterPct(hold)}% - 1px)`;
        if (vuPeakTextRef.current) {
          const level = hold >= -1 ? 'Alto demais: afaste o microfone' : rmsDb < -45 ? 'Baixo' : '';
          if (vuPeakTextRef.current.textContent !== level) { vuPeakTextRef.current.textContent = level; vuPeakTextRef.current.dataset.tone = hold >= -1 ? 'danger' : ''; }
        }
        rafRef.current = requestAnimationFrame(pumpMeter);
      };
      rafRef.current = requestAnimationFrame(pumpMeter);
    } catch (err) {
      const e = err as DOMException;
      if (e?.name === 'NotAllowedError' || e?.name === 'PermissionDeniedError') {
        setMicError('O microfone está bloqueado. Libere o acesso nas configurações do sistema.');
      } else if (e?.name === 'NotFoundError' || e?.name === 'DevicesNotFoundError') {
        setMicError('Nenhum microfone conectado foi encontrado neste computador.');
      } else {
        setMicError(e?.message || 'Não foi possível acessar o microfone.');
      }
    }
  }, [deviceId, refreshDevices, stopMeterAndStream]);

  useEffect(() => {
    if (!open) {
      stopPlaybackMonitor();
      stopMeterAndStream();
      clearPreview();
      setPhase('idle');
      setElapsedSec(0);
      return;
    }
    const nowTag = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }).replace(':', 'h');
    setName(`Locução ${nowTag}`);
    void startMonitor();
    return () => {
      stopPlaybackMonitor();
      stopMeterAndStream();
    };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // roteiro ligado a este vídeo: vem junto para ser lido durante a gravação
  useEffect(() => {
    if (!open || !state.projectId) return;
    let live = true;
    const call = <T,>(action: string, args: Record<string, unknown>) => api<T>('/organizer', { json: { tool: 'script_documents', action, ...args } });
    void (async () => {
      try {
        const list = (await call<{ scripts: Array<{ id: string; kind?: string }> }>('list', { projectId: state.projectId })).scripts;
        const linked = list.find(s => s.kind !== 'note') || null;
        if (!linked) { if (live) setScript(null); return; }
        const doc = await call<{ id: string; title: string; body: string }>('get', { script: linked.id });
        const blocks = readableScript(doc.body);
        const words = blocks.filter(b => b.kind === 'line').reduce((n, b) => n + b.text.split(/\s+/).length, 0);
        if (live) setScript(words ? { id: doc.id, title: doc.title, blocks, words } : null);
      } catch { if (live) setScript(null); }
    })();
    return () => { live = false; };
  }, [open]);

  // enquanto grava, o texto rola no ritmo escolhido (rolar à mão continua valendo: a rolagem segue de onde ficou)
  useEffect(() => {
    const box = scriptBoxRef.current;
    if (!box || !script || !autoScroll || phase !== 'recording') return;
    let raf = 0, last = performance.now(), pos = box.scrollTop;
    const total = script.words / (wpm / 60);
    const step = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      const max = Math.max(0, box.scrollHeight - box.clientHeight);
      if (Math.abs(box.scrollTop - pos) > 2) pos = box.scrollTop;
      pos = Math.min(max, pos + (total > 0 ? (max / total) * dt : 0));
      box.scrollTop = pos;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [phase, autoScroll, wpm, script]);

  const changeWpm = (delta: number) => setWpm(prev => {
    const next = Math.max(80, Math.min(240, prev + delta));
    try { localStorage.setItem('cs.prompter.wpm', String(next)); } catch {}
    return next;
  });

  useEffect(() => {
    if (!open || !navigator.mediaDevices?.addEventListener) return;
    const onChange = () => { void refreshDevices(); };
    navigator.mediaDevices.addEventListener('devicechange', onChange);
    return () => navigator.mediaDevices.removeEventListener('devicechange', onChange);
  }, [open, refreshDevices]);

  const beginActualRecording = useCallback(() => {
    if (!streamRef.current) return;
    clearPreview();
    chunksRef.current = [];
    fallbackChunksRef.current = [];
    recAccumMsRef.current = 0;
    recStartedAtRef.current = performance.now();
    recStartPlayheadRef.current = Math.max(0, Number(state.playhead) || 0);
    setElapsedSec(0);
    if (scriptBoxRef.current) scriptBoxRef.current.scrollTop = 0;

    // Fallback seguro caso ScriptProcessor não esteja disponível
    if (!processorRef.current && typeof MediaRecorder !== 'undefined') {
      const rec = new MediaRecorder(streamRef.current);
      rec.ondataavailable = ev => { if (ev.data.size > 0) fallbackChunksRef.current.push(ev.data); };
      rec.start(200);
      mediaRecRef.current = rec;
    }

    if (playVideoDuringRec && state.timeline?.duration) {
      setMonitorMute(true);
      playTimeline();
      videoPlayStartedRef.current = true;
    }

    setPhase('recording');
    phaseRef.current = 'recording';
    recTimerRef.current = window.setInterval(() => {
      if (phaseRef.current === 'recording') {
        setElapsedSec((recAccumMsRef.current + (performance.now() - recStartedAtRef.current)) / 1000);
      }
    }, 80);
  }, [clearPreview, playVideoDuringRec]);

  const handleRecordClick = () => {
    if (!streamRef.current) { void startMonitor(); return; }
    if (!useCountdown) {
      beginActualRecording();
      return;
    }
    setPhase('countdown');
    phaseRef.current = 'countdown';
    setCountdown(3);
    let left = 3;
    countdownTimerRef.current = window.setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = 0;
        setCountdown(0);
        beginActualRecording();
      } else {
        setCountdown(left);
      }
    }, 1000);
  };

  const handlePauseToggle = () => {
    if (phase === 'recording') {
      recAccumMsRef.current += performance.now() - recStartedAtRef.current;
      if (mediaRecRef.current?.state === 'recording') mediaRecRef.current.pause();
      if (videoPlayStartedRef.current) pauseTimeline();
      setPhase('paused');
      phaseRef.current = 'paused';
    } else if (phase === 'paused') {
      recStartedAtRef.current = performance.now();
      if (mediaRecRef.current?.state === 'paused') mediaRecRef.current.resume();
      if (videoPlayStartedRef.current) playTimeline();
      setPhase('recording');
      phaseRef.current = 'recording';
    }
  };

  const handleStop = async () => {
    if (phase === 'countdown') {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = 0;
      setCountdown(0);
      setPhase('idle');
      return;
    }
    if (phase !== 'recording' && phase !== 'paused') return;
    if (phase === 'recording') recAccumMsRef.current += performance.now() - recStartedAtRef.current;
    setElapsedSec(recAccumMsRef.current / 1000);
    clearInterval(recTimerRef.current);
    recTimerRef.current = 0;
    stopPlaybackMonitor();
    setPhase('recorded');
    phaseRef.current = 'recorded';

    if (processorRef.current && chunksRef.current.length > 0) {
      const sr = audioCtxRef.current?.sampleRate || 48000;
      const wavBlob = encodeWav48k(chunksRef.current, sr);
      setRecordedBlob(wavBlob);
      setRecordedExt('wav');
      setPreviewUrl(URL.createObjectURL(wavBlob));
      return;
    }

    if (mediaRecRef.current) {
      const rec = mediaRecRef.current;
      await new Promise<void>(resolve => {
        rec.onstop = () => resolve();
        if (rec.state !== 'inactive') rec.stop();
        else resolve();
      });
      const blob = new Blob(fallbackChunksRef.current, { type: rec.mimeType || 'audio/webm' });
      setRecordedBlob(blob);
      setRecordedExt('webm');
      setPreviewUrl(URL.createObjectURL(blob));
    }
  };

  const handleResetTake = () => {
    recStartPlayheadRef.current = null;
    clearPreview();
    setElapsedSec(0);
    setPhase('idle');
    phaseRef.current = 'idle';
  };

  const handleImport = async () => {
    if (!recordedBlob || !state.projectId) return;
    setUploading(true);
    try {
      await resolveApiOrigin();
      const selectedDev = devices.find(d => d.deviceId === deviceId)?.label || '';
      const q = new URLSearchParams({
        name: name.trim() || 'Locução',
        autoPlace: autoPlace ? '1' : '0',
        trackId: 'a1',
        start: String(recStartPlayheadRef.current ?? Math.max(0, Number(state.playhead) || 0)),
        treatVoice: autoPlace && treatVoice ? '1' : '0',
        ...(selectedDev ? { deviceLabel: selectedDev } : {}),
        ...(state.timeline?.revision ? { expectedRevision: state.timeline.revision } : {})
      });
      const res = await fetch(apiUrl(`/projects/${encodeURIComponent(state.projectId)}/media/record-voiceover?${q.toString()}`), {
        method: 'POST',
        headers: { 'Content-Type': recordedExt === 'wav' ? 'audio/wav' : 'audio/webm' },
        body: recordedBlob
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `Falha ao importar gravação (${res.status})`);
      await refreshMedias();
      if (autoPlace) {
        await reloadTimeline(true);
        if (data.clip?.id) select(data.clip.id);
      }
      toast(autoPlace ? `Narração inserida${data.clip?.trackId ? ` na faixa ${data.clip.trackId}` : ''}` : 'Narração salva na biblioteca de áudio');
      onOpenChange(false);
    } catch (err) {
      toast((err as Error).message || 'Não foi possível importar a gravação', true);
    } finally {
      setUploading(false);
    }
  };

  const busyRecording = phase === 'countdown' || phase === 'recording' || phase === 'paused';

  return (
    <Modal
      open={open}
      onOpenChange={next => { if (!uploading) onOpenChange(next); }}
      title="Gravar narração"
      width={script ? 620 : 480}
      footer={
        <>
          <Button variant="ghost" disabled={uploading} onClick={() => onOpenChange(false)}>Cancelar</Button>
          {recordedBlob && (
            <Button variant="primary" icon="check" loading={uploading} onClick={() => void handleImport()}>
              {autoPlace ? 'Usar esta tomada' : 'Guardar na biblioteca'}
            </Button>
          )}
        </>
      }
    >
      <div className="cs-recorder">
        {micError && (
          <div className="cs-callout cs-callout--danger" role="alert">
            <Icon name="warn" size={14} />
            <span>{micError}</span>
            <Button size="sm" onClick={() => void startMonitor()}>Tentar novamente</Button>
          </div>
        )}

        {script && (
          <div className="cs-recorder__script">
            <div className="cs-recorder__script-head">
              <b title={script.title}>{script.title}</b>
              <span className="cs-recorder__script-tools">
                <IconButton icon="zoomout" size="sm" label="Rolar mais devagar" onClick={() => changeWpm(-10)} />
                <span className="cs-recorder__wpm" title="Ritmo da rolagem, em palavras por minuto">{wpm}</span>
                <IconButton icon="zoomin" size="sm" label="Rolar mais rápido" onClick={() => changeWpm(10)} />
                <Toggle label="Rolar" hint="O texto rola sozinho enquanto você grava" checked={autoScroll} onChange={setAutoScroll} />
              </span>
            </div>
            <div ref={scriptBoxRef} className="cs-recorder__script-text" tabIndex={0} aria-label={`Roteiro: ${script.title}`}>
              {script.blocks.map((b, i) => b.kind === 'section' ? <h4 key={i}>{b.text}</h4> : <p key={i}>{b.text}</p>)}
            </div>
          </div>
        )}

        <div className="cs-recorder__field">
          <span className="cs-recorder__label">Microfone</span>
          <div className="cs-recorder__device-row">
            <Select
              aria-label="Selecionar microfone"
              value={deviceId}
              disabled={busyRecording || devices.length === 0}
              options={devices.length ? devices.map(d => ({ value: d.deviceId, label: d.label })) : [{ value: '', label: 'Nenhum microfone detectado' }]}
              onChange={e => { const id = e.target.value; setDeviceId(id); void startMonitor(id); }}
            />
            <IconButton icon="refresh" size="md" label="Atualizar microfones" disabled={busyRecording} onClick={() => void startMonitor()} />
          </div>
        </div>

        <div className="cs-recorder__meter-card">
          <div className="cs-recorder__status-row">
            <span className="cs-recorder__state">
              <StatusDot
                tone={phase === 'recording' ? 'danger' : phase === 'paused' ? 'warn' : phase === 'recorded' ? 'ok' : 'neutral'}
                pulse={phase === 'recording'}
              />
              <span>
                {phase === 'idle' && 'Pronto para gravar'}
                {phase === 'countdown' && `Iniciando em ${countdown}…`}
                {phase === 'recording' && 'Gravando'}
                {phase === 'paused' && 'Pausado'}
                {phase === 'recorded' && 'Tomada pronta para revisão'}
              </span>
            </span>
            <span className="cs-recorder__timer">{fmtRecTime(elapsedSec)}</span>
          </div>

          {phase === 'countdown' ? (
            <div className="cs-recorder__countdown" aria-live="assertive">{countdown}</div>
          ) : (
            <div className="cs-vu" aria-label="Medidor de nível de entrada">
              <div className="cs-vu__track">
                <div ref={vuFillRef} className="cs-vu__fill" style={{ width: '0%' }} />
                <div ref={vuPeakRef} className="cs-vu__peak" style={{ left: 'calc(0% - 1px)' }} />
              </div>
              <div className="cs-vu__meta">
                <span ref={vuPeakTextRef} className="cs-vu__level" />
              </div>
            </div>
          )}

          <div className="cs-recorder__transport">
            {phase === 'idle' && (
              <Button variant="primary" icon="mic" disabled={Boolean(micError)} onClick={handleRecordClick}>
                Gravar
              </Button>
            )}
            {phase === 'countdown' && (
              <Button variant="danger" icon="stop" onClick={() => void handleStop()}>Cancelar contagem</Button>
            )}
            {(phase === 'recording' || phase === 'paused') && (
              <>
                <Button variant="default" icon={phase === 'paused' ? 'mic' : 'pause'} onClick={handlePauseToggle}>
                  {phase === 'paused' ? 'Retomar' : 'Pausar'}
                </Button>
                <Button variant="danger" icon="stop" onClick={() => void handleStop()}>Parar</Button>
              </>
            )}
            {phase === 'recorded' && (
              <Button variant="subtle" icon="reset" onClick={handleResetTake}>Regravar</Button>
            )}
          </div>
        </div>

        {previewUrl && (
          <div className="cs-recorder__preview">
            <div className="cs-recorder__preview-head">
              <b>Ouvir a tomada</b>
              <Badge tone="ok">{fmtRecTime(elapsedSec)}</Badge>
            </div>
            <audio controls src={previewUrl} />
          </div>
        )}

        <div className="cs-recorder__field">
          <label htmlFor="cs-vo-name">Nome</label>
          <Input id="cs-vo-name" value={name} onChange={e => setName(e.target.value)} placeholder="Ex.: Gancho inicial" disabled={uploading} />
        </div>

        <div className="cs-recorder__options">
          <Toggle
            label="Contagem 3, 2, 1"
            checked={useCountdown}
            disabled={busyRecording}
            onChange={setUseCountdown}
          />
          <Toggle
            label="Tocar o vídeo enquanto grava"
            hint="Sem som, para não vazar no microfone"
            checked={playVideoDuringRec}
            disabled={busyRecording}
            onChange={setPlayVideoDuringRec}
          />
          <Toggle
            label={`Colocar na timeline em ${fmtTime(recStartPlayheadRef.current ?? state.playhead, fps())}`}
            checked={autoPlace}
            disabled={uploading}
            onChange={setAutoPlace}
          />
          <Toggle
            label="Tratar a voz"
            hint="Studio Sound: tira ruído e nivela"
            checked={treatVoice}
            disabled={uploading || !autoPlace}
            onChange={setTreatVoice}
          />
        </div>
      </div>
    </Modal>
  );
}
