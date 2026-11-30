// Monitor de origem: a mídia clicada na biblioteca abre por cima do monitor do projeto para ver, ouvir e
// marcar o trecho (entrada/saída) antes de inserir. Fecha sozinho ao inserir ou ao voltar para a timeline.
// O trecho marcado vale para todo jeito de pôr a mídia na timeline (clique duplo, arrastar, `,` e `.`).
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { state, subscribe, mediaUrl, fmtDur, type MediaItem } from 'legacy:store';
import { addMedia, placeMedia, sourceMedia, sourceRange, setSourceRange, closeSource } from 'legacy:actions';
import { pause as pauseTimeline } from 'legacy:player';
import { useEditorState } from '../bridge/store';
import { Button, IconButton } from '../ds/components';
import { Icon } from '../ds/Icon';

const FRAME = 1 / 30;
const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
};

/** Posição de uma mídia ao passar o mouse (skimming) e marcas de trecho, compartilhadas com os cartões. */
export function useSourceRange(name: string) {
  return useEditorState(['source-range'], () => sourceRange(name), (a, b) => a?.in === b?.in && a?.out === b?.out);
}

export function SourceMonitor() {
  const media = useEditorState(['source', 'medias', 'project'], () => sourceMedia(), (a, b) => a?.name === b?.name);
  // hospedeiro próprio dentro do palco: os gestos daqui não chegam ao monitor do projeto (pan, seleção, caixa)
  const [host, setHost] = useState<Element | null>(null);
  useEffect(() => {
    const stage = media ? document.querySelector('.stage') : null;
    if (!stage) { setHost(null); return; }
    const el = document.createElement('div');
    el.className = 'cs-source-host';
    el.dataset.reactOwned = 'source-monitor';
    const stop = (e: Event) => e.stopPropagation();
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'wheel', 'contextmenu']) el.addEventListener(type, stop);
    stage.append(el);
    setHost(el);
    return () => { el.remove(); setHost(null); };
  }, [Boolean(media)]);
  // voltar para a timeline (tocar, mover o playhead, trocar de projeto) fecha a origem
  useEffect(() => {
    if (!media) return;
    const offs = [
      subscribe('playstate', () => { if (state.playing) closeSource(); }),
      subscribe('playhead', d => { if (!(d as { playing?: boolean } | null)?.playing) closeSource(); }),
      subscribe('project', () => closeSource())
    ];
    return () => offs.forEach(off => off());
  }, [media?.name]);
  if (!media || !host) return null;
  return createPortal(<Viewer key={media.name} media={media} />, host);
}

function Viewer({ media }: { media: MediaItem }) {
  const video = useRef<HTMLVideoElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const range = useSourceRange(media.name);
  const total = Math.max(0.1, Number(media.duration) || 0.1);
  const [t, setT] = useState(() => sourceRange(media.name)?.in || 0);
  const [playing, setPlaying] = useState(false);
  const isAudio = media.kind === 'audio';

  useEffect(() => { if (state.playing) pauseTimeline(); }, []);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const start = sourceRange(media.name)?.in || 0;
    const ready = () => { if (start > 0) v.currentTime = start; };
    v.addEventListener('loadedmetadata', ready, { once: true });
    let raf = 0;
    const tick = () => { setT(v.currentTime); raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); v.pause(); v.removeAttribute('src'); v.load(); };
  }, [media.name]);

  const seek = (time: number) => { const v = video.current; if (!v) return; v.currentTime = Math.max(0, Math.min(total, time)); setT(v.currentTime); };
  const toggle = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused) {
      // com trecho marcado, tocar depois do fim recomeça na entrada
      const r = sourceRange(media.name);
      if (r && (v.currentTime >= r.out - 0.03 || v.currentTime < r.in - 0.03)) v.currentTime = r.in;
      void v.play().catch(() => {});
    } else v.pause();
  };
  // tocando com trecho marcado: para na saída
  useEffect(() => {
    const v = video.current;
    if (v && playing && range && t >= range.out) { v.pause(); v.currentTime = range.out; }
  }, [t, playing, range?.out]);

  const mark = (side: 'in' | 'out') => {
    const now = video.current?.currentTime ?? t;
    const r = sourceRange(media.name) || { in: 0, out: total };
    if (side === 'in') setSourceRange(media.name, { in: now, out: r.out > now + 0.04 ? r.out : total });
    else setSourceRange(media.name, { in: r.in < now - 0.04 ? r.in : 0, out: now });
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (typing(ev.target) || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const k = ev.key.toLowerCase();
      let used = true;
      if (ev.key === ' ') toggle();
      else if (k === 'i') mark('in');
      else if (k === 'o') mark('out');
      else if (k === 'x') setSourceRange(media.name, null);
      else if (ev.key === 'ArrowLeft') seek((video.current?.currentTime ?? 0) - (ev.shiftKey ? 1 : FRAME));
      else if (ev.key === 'ArrowRight') seek((video.current?.currentTime ?? 0) + (ev.shiftKey ? 1 : FRAME));
      else if (ev.key === 'Enter') void addMedia(media);
      else if (ev.key === 'Escape') closeSource();
      else used = false;
      if (used) { ev.preventDefault(); ev.stopPropagation(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [media.name]);

  const timeAt = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * total;
  };
  // arrastar na barra: o corpo move o cursor; as alças movem a entrada ou a saída
  const drag = (ev: RPointerEvent, what: 'seek' | 'in' | 'out') => {
    if (ev.button !== 0) return;
    ev.preventDefault(); ev.stopPropagation();
    const el = ev.currentTarget as HTMLElement;
    try { el.setPointerCapture(ev.pointerId); } catch { /* ponteiro sintético */ }
    const apply = (x: number) => {
      const time = timeAt(x);
      if (what === 'seek') return seek(time);
      const r = sourceRange(media.name) || { in: 0, out: total };
      setSourceRange(media.name, what === 'in' ? { in: Math.min(time, r.out - 0.04), out: r.out } : { in: r.in, out: Math.max(time, r.in + 0.04) });
      seek(time);
    };
    apply(ev.clientX);
    const move = (e: PointerEvent) => apply(e.clientX);
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };

  const pct = (v: number) => `${(v / total) * 100}%`;
  const r = range || { in: 0, out: total };
  return (
    <div className="cs-source">
      <header className="cs-source__head">
        <span className="cs-source__tag">Origem</span>
        <b title={media.displayName || media.name}>{media.displayName || media.name}</b>
        <IconButton icon="x" size="sm" label="Fechar e voltar ao projeto (Esc)" onClick={() => closeSource()} />
      </header>
      <div className={`cs-source__view${isAudio ? ' is-audio' : ''}`} onClick={toggle}>
        <video ref={video} src={mediaUrl(media.name)} preload="auto" playsInline
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
        {isAudio && <span className="cs-source__audio"><Icon name="audio" size={40} /></span>}
      </div>
      <div className="cs-source__bar" ref={bar} onPointerDown={e => drag(e, 'seek')} role="slider" aria-label="Posição na mídia" aria-valuemin={0} aria-valuemax={total} aria-valuenow={t} tabIndex={-1}>
        <span className="cs-source__range" style={{ left: pct(r.in), width: pct(r.out - r.in) }} data-marked={range ? '' : undefined} />
        <span className="cs-source__handle is-in" style={{ left: pct(r.in) }} title="Entrada (I)" onPointerDown={e => drag(e, 'in')} />
        <span className="cs-source__handle is-out" style={{ left: pct(r.out) }} title="Saída (O)" onPointerDown={e => drag(e, 'out')} />
        <span className="cs-source__head-line" style={{ left: pct(Math.min(total, t)) }} />
      </div>
      <footer className="cs-source__foot">
        <IconButton icon={playing ? 'pause' : 'play'} label={playing ? 'Pausar (Espaço)' : 'Tocar (Espaço)'} onClick={toggle} />
        <span className="cs-source__time">{fmtDur(t)} / {fmtDur(total)}</span>
        <IconButton size="sm" icon="bracket" label="Marcar a entrada aqui (I)" onClick={() => mark('in')} />
        <IconButton size="sm" icon="bracket" className="is-flip" label="Marcar a saída aqui (O)" onClick={() => mark('out')} />
        {range && <span className="cs-source__len" title="Duração do trecho marcado · X limpa">{fmtDur(range.out - range.in)}</span>}
        <span className="cs-source__sp" />
        <Button size="sm" icon="overwrite" title="Sobrescrever no playhead (.)" onClick={() => void placeMedia(media, 'overwrite')}>Sobrescrever</Button>
        <Button size="sm" variant="primary" icon="insert" title="Inserir no playhead e empurrar o resto (,)" onClick={() => void placeMedia(media, 'insert')}>Inserir</Button>
      </footer>
    </div>
  );
}

/**
 * Skimming no cartão: passar o mouse sobre a miniatura percorre o vídeo; I e O marcam o trecho ali mesmo.
 * O <video> só existe enquanto o mouse está em cima (um por vez na biblioteca).
 */
export function Skim({ m }: { m: MediaItem }) {
  const [on, setOn] = useState(false);
  const [pos, setPos] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const wait = useRef<number>(0);
  const want = useRef(0);
  const busy = useRef(false);
  const range = useSourceRange(m.name);
  const total = Math.max(0.1, Number(m.duration) || 0.1);

  const seek = () => {
    const v = video.current;
    if (!v || busy.current || v.readyState < 1) return;
    if (Math.abs(v.currentTime - want.current) < 0.02) return;
    busy.current = true;
    v.currentTime = want.current;
  };
  useEffect(() => {
    if (!on) return;
    const onKey = (ev: KeyboardEvent) => {
      if (typing(ev.target) || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const k = ev.key.toLowerCase();
      if (k !== 'i' && k !== 'o' && k !== 'x') return;
      ev.preventDefault(); ev.stopPropagation();
      const r = sourceRange(m.name) || { in: 0, out: total };
      const now = want.current;
      if (k === 'x') setSourceRange(m.name, null);
      else if (k === 'i') setSourceRange(m.name, { in: now, out: r.out > now + 0.04 ? r.out : total });
      else setSourceRange(m.name, { in: r.in < now - 0.04 ? r.in : 0, out: now });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [on, m.name, total]);
  useEffect(() => () => window.clearTimeout(wait.current), []);

  return (
    <span className="cs-skim"
      onMouseEnter={() => { wait.current = window.setTimeout(() => setOn(true), 140); }}
      onMouseLeave={() => { window.clearTimeout(wait.current); setOn(false); }}
      onMouseMove={e => {
        const r = e.currentTarget.getBoundingClientRect();
        const f = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
        want.current = f * total; setPos(f); seek();
      }}>
      {on && <video ref={video} src={mediaUrl(m.name)} muted playsInline preload="auto" draggable={false}
        onLoadedMetadata={seek} onSeeked={() => { busy.current = false; seek(); }} />}
      {on && <i className="cs-skim__line" style={{ left: `${pos * 100}%` }} />}
      {on && <span className="cs-skim__time">{fmtDur(pos * total)}</span>}
      {range && <i className="cs-skim__range" style={{ left: `${(range.in / total) * 100}%`, width: `${((range.out - range.in) / total) * 100}%` }} title={`Trecho marcado: ${fmtDur(range.in)} a ${fmtDur(range.out)}`} />}
    </span>
  );
}
