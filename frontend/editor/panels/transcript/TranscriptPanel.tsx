// Transcrição: editar o vídeo pelo texto. O texto é o que a timeline toca (ferramenta transcript_edit).
// Clique numa palavra vai até ela; arrastar ou Shift+clique seleciona; Delete corta o trecho em todas as
// faixas (vídeo, voz, trilha, legendas) numa operação só — Ctrl+Z desfaz. O destaque acompanha o playhead
// por classes no DOM (sem re-render a cada quadro).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Button, IconButton, Badge, EmptyState, ProgressBar, Spinner, Input } from '../../ds/components';
import { Modal } from '../../ds/overlays';
import { state, api, toast, subscribe, setPlayhead, reloadTimeline, flushDebounced, whenIdle, commit, mediaByName } from 'legacy:store';
import { play, pause } from 'legacy:player';
import { OverdubDialog, type OverdubRange } from './OverdubDialog';
import { setRange, copyForAgent } from 'legacy:agent-focus';

type Word = { i: number; text: string; start: number; end: number; clipId: string; mediaName: string; src: number; src1: number; p: number | null };
type Mark = { id: string; type: string; confidence: string; recommended: boolean; removes: string; note?: string; start: number; end: number; words: number[]; wordLevel: boolean };
type Media = { mediaName: string; kind: string | null; transcribed: boolean; hasAudio?: boolean | null; reason: string | null };
type Data = {
  revision: string; duration: number; words: Word[];
  paragraphs: Array<{ wordStart: number; wordEnd: number; start: number; end: number }>;
  joins: Array<{ at: number; skipped: number }>; marks: Mark[]; fillers: { count: number; seconds: number };
  medias: Media[]; transcribing: null | { status: string; progress: number | null; items: Array<{ mediaName: string; status: string; progress: number }> };
};

const MARK: Record<string, string> = { filler: 'Hesitação', stutter: 'Gaguejo', false_start_word: 'Palavra refeita', discourse_marker: 'Muleta', retake: 'Retomada', false_start: 'Falso início', restart_marker: 'Correção', untranscribed_sound: 'Som' };
const call = <T,>(args: Record<string, unknown>) => api<T>('/finishing', { json: { tool: 'transcript_edit', projectId: state.projectId, ...args } });
const speechEdit = <T,>(action: string, args: Record<string, unknown> = {}) => api<T>('/creative/speech_edit', { json: { projectId: state.projectId, action, ...args } });
const secs = (v: number) => `${(Math.round(v * 10) / 10).toLocaleString('pt-BR')} s`;
const clock = (t: number) => { const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}:${String(s).padStart(2, '0')}`; };
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}\s]/gu, '').trim();

export function TranscriptPanel() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sel, setSel] = useState<[number, number] | null>(null);
  const [busy, setBusy] = useState<'' | 'cut' | 'fillers' | 'pauses' | 'highlight' | 'fix' | 'transcribe'>('');
  const [fixing, setFixing] = useState<{ text: string; draft: string } | null>(null);
  const [overdub, setOverdub] = useState<OverdubRange | null>(null);
  const [query, setQuery] = useState('');
  const [hit, setHit] = useState(0);
  const anchor = useRef<number | null>(null);
  const dragging = useRef(false);
  // o texto selecionado é o trecho que o agente vê agora ("corta isso", "melhora essa parte")
  useEffect(() => {
    const w = data?.words;
    if (sel && w && w[sel[0]] && w[sel[1]]) setRange({ start: w[sel[0]].start, end: w[sel[1]].end }, 'transcript');
    else setRange(null, 'transcript');
  }, [sel, data]);
  useEffect(() => () => setRange(null, 'transcript'), []);
  const rev = useRef<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    if (!state.projectId) return;
    try {
      const d = await call<Data>({ action: 'get' });
      rev.current = d.revision;
      setData(d); setError(null);
      setSel(s => (s && s[1] < d.words.length ? s : null));
    } catch (e) { setError((e as Error).message); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => {
    void load();
    let t: number | undefined;
    const soon = () => { window.clearTimeout(t); t = window.setTimeout(() => void load(), 250); };
    const offs = [
      subscribe('timeline', () => { if (state.timeline?.revision !== rev.current) soon(); }),
      subscribe('project', () => { setData(null); setSel(null); setLoading(true); rev.current = null; soon(); }),
      subscribe('medias', soon)
    ];
    return () => { offs.forEach(o => o()); window.clearTimeout(t); };
  }, [load]);

  // transcrição em andamento: acompanha até terminar
  useEffect(() => {
    if (!data?.transcribing) return;
    const t = window.setTimeout(() => void load(), 2000);
    return () => window.clearTimeout(t);
  }, [data, load]);

  // destaque da palavra que toca agora + acompanhar durante a reprodução
  useEffect(() => {
    if (!data?.words.length) return;
    const words = data.words;
    let cur = -1;
    const update = () => {
      const t = state.playhead;
      let lo = 0, hi = words.length - 1, at = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (words[m].start <= t + 0.001) { at = m; lo = m + 1; } else hi = m - 1; }
      const now = at >= 0 && t < words[at].end + 0.12 ? at : -1;
      if (now === cur) return;
      text.current?.querySelector(`[data-i="${cur}"]`)?.classList.remove('is-now');
      cur = now;
      const el = now >= 0 ? text.current?.querySelector(`[data-i="${now}"]`) as HTMLElement | null : null;
      if (!el) return;
      el.classList.add('is-now');
      if (state.playing && body.current) {
        const b = body.current.getBoundingClientRect(), r = el.getBoundingClientRect();
        if (r.top < b.top + 24 || r.bottom > b.bottom - 56) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    };
    update();
    const offs = [subscribe('playhead', update), subscribe('playstate', update)];
    return () => offs.forEach(o => o());
  }, [data]);

  useEffect(() => { const up = () => { dragging.current = false; }; window.addEventListener('pointerup', up); return () => window.removeEventListener('pointerup', up); }, []);
  const [, bump] = useState(0);
  useEffect(() => subscribe('playstate', () => bump(n => n + 1)), []);

  const words = data?.words || [];
  const marksByWord = useMemo(() => {
    const m = new Map<number, Mark>();
    for (const k of data?.marks || []) for (const i of k.words) if (!m.has(i) || k.wordLevel) m.set(i, k);
    return m;
  }, [data]);
  const joinBefore = useMemo(() => {
    const m = new Map<number, number>();
    for (const j of data?.joins || []) { const w = words.find(x => x.start >= j.at - 0.06); if (w && !m.has(w.i)) m.set(w.i, j.skipped); }
    return m;
  }, [data]);
  const hits = useMemo(() => {
    const q = fold(query);
    if (q.length < 2) return [] as Array<[number, number]>;
    const toks = q.split(/\s+/), out: Array<[number, number]> = [];
    const f = words.map(w => fold(w.text));
    for (let i = 0; i + toks.length <= f.length; i++) {
      if (toks.every((t, j) => (j === toks.length - 1 ? f[i + j].startsWith(t) : f[i + j] === t))) out.push([i, i + toks.length - 1]);
    }
    return out;
  }, [query, data]);
  const hitSet = useMemo(() => { const s = new Set<number>(); for (const [a, b] of hits) for (let i = a; i <= b; i++) s.add(i); return s; }, [hits]);
  const groups = useMemo(() => {
    const g = new Map<string, Mark[]>();
    for (const m of data?.marks || []) (g.get(m.type) || g.set(m.type, []).get(m.type)!).push(m);
    return [...g.entries()];
  }, [data]);

  const reveal = (i: number) => { const el = text.current?.querySelector(`[data-i="${i}"]`); el?.scrollIntoView({ block: 'center', behavior: 'smooth' }); };
  const pick = (a: number, b: number, seek = true) => {
    const lo = Math.max(0, Math.min(a, b)), hi = Math.min(words.length - 1, Math.max(a, b));
    setSel([lo, hi]);
    if (seek && words[lo]) setPlayhead(words[lo].start);
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest('[data-i]') as HTMLElement | null;
    if (!el || e.button !== 0) return;
    const i = Number(el.dataset.i);
    text.current?.focus({ preventScroll: true });
    if (e.shiftKey && anchor.current != null) { pick(anchor.current, i, false); return; }
    anchor.current = i; dragging.current = true;
    pick(i, i);
  };
  const onOver = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current || anchor.current == null) return;
    const el = (e.target as HTMLElement).closest('[data-i]') as HTMLElement | null;
    if (el) pick(anchor.current, Number(el.dataset.i), false);
  };

  async function cut(range = sel) {
    if (!range || !data || busy) return;
    const idx: number[] = [];
    for (let i = range[0]; i <= range[1]; i++) idx.push(i);
    setBusy('cut');
    try {
      flushDebounced(); await whenIdle();
      const r = await call<{ seconds: number }>({ action: 'delete', words: idx, expectedRevision: data.revision });
      setSel(null); anchor.current = null;
      await reloadTimeline();
      toast(`Cortado · −${secs(r.seconds)} · Ctrl+Z desfaz`);
    } catch (e) {
      const err = e as Error & { status?: number };
      if (err.status === 409) { await load(); toast('O texto mudou. Confira a seleção e corte de novo.', true); }
      else toast(err.message, true);
    } finally { setBusy(''); }
  }
  async function cutFillers() {
    if (!data || busy) return;
    setBusy('fillers');
    try {
      flushDebounced(); await whenIdle();
      const r = await call<{ removed: number; seconds: number }>({ action: 'fillers', expectedRevision: data.revision });
      await reloadTimeline();
      toast(r.removed ? `${r.removed} hesitação(ões) removida(s) · −${secs(r.seconds)}` : 'Nada para remover.');
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(''); }
  }
  async function shortenPauses() {
    if (!data || busy) return;
    setBusy('pauses');
    try {
      flushDebounced(); await whenIdle();
      const r = await speechEdit<{ applied: boolean; removedSeconds: number; cutCount: number; note?: string }>('remove-pauses', { expectedRevision: data.revision });
      await reloadTimeline();
      toast(r.applied ? `${r.cutCount} pausa(s) encurtada(s) · −${secs(r.removedSeconds)} · Ctrl+Z desfaz` : (r.note || 'Nenhuma pausa longa.'));
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(''); }
  }
  const selWords = () => (sel && data ? data.words.slice(sel[0], sel[1] + 1) : []);
  async function highlight() {
    const ws = selWords();
    if (!ws.length || !data || busy) return;
    setBusy('highlight');
    try {
      const text = ws.map(w => w.text).join(' ');
      await speechEdit('highlight-keyword', { start: ws[0].start, end: ws[ws.length - 1].end, text, expectedRevision: data.revision });
      await reloadTimeline();
      toast(`Destaque: “${text.slice(0, 32)}” · Ctrl+Z desfaz`);
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(''); }
  }
  async function fix() {
    const ws = selWords();
    const replace = fixing?.draft.trim();
    if (!ws.length || !replace || !state.projectId) return;
    if (new Set(ws.map(w => w.mediaName)).size !== 1) { toast('Corrija palavras de uma gravação por vez.', true); return; }
    setBusy('fix');
    try {
      const r = await api<{ ok: boolean; errors?: Array<{ message: string }>; captions?: { updated?: number } }>(`/projects/${encodeURIComponent(state.projectId)}/intelligence/correct-transcript`, {
        json: { mediaName: ws[0].mediaName, corrections: [{ start: Math.max(0, Math.min(...ws.map(w => w.src)) - 0.01), end: Math.max(...ws.map(w => w.src1)) + 0.01, replace }], expectedRevision: state.timeline?.revision }
      });
      if (!r.ok) throw new Error((r.errors || []).map(e => e.message).join('; ') || 'Correção não aplicada');
      setFixing(null);
      await reloadTimeline();
      await load();
      toast(`Texto corrigido${r.captions?.updated ? ` · ${r.captions.updated} legenda(s) atualizada(s)` : ''}`);
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(''); }
  }
  async function transcribe(medias: Media[]) {
    setBusy('transcribe');
    try {
      await api(`/projects/${encodeURIComponent(state.projectId!)}/intelligence/analyze`, { method: 'POST', json: { mediaNames: medias.map(m => m.mediaName), transcribe: true, client: 'web-ui' } });
      await load();
    } catch (e) { toast((e as Error).message, true); }
    finally { setBusy(''); }
  }
  function nextMark(type: string) {
    const list = (data?.marks || []).filter(m => m.type === type && m.words.length);
    if (!list.length) return;
    const after = sel ? sel[1] : -1;
    const m = list.find(x => x.words[0] > after) || list[0];
    pick(m.words[0], m.words[m.words.length - 1]);
    reveal(m.words[0]);
  }
  function jumpHit(dir: 1 | -1) {
    if (!hits.length) return;
    const n = (hit + dir + hits.length) % hits.length;
    setHit(n);
    pick(hits[n][0], hits[n][1]);
    reveal(hits[n][0]);
  }

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); e.stopPropagation(); void cut(); return; }
    if (e.key === 'Escape' && sel) { e.stopPropagation(); setSel(null); anchor.current = null; return; }
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && words.length) {
      e.preventDefault(); e.stopPropagation();
      const d = e.key === 'ArrowRight' ? 1 : -1;
      const base = sel ? (d > 0 ? sel[1] : sel[0]) : -1;
      const n = Math.max(0, Math.min(words.length - 1, base + d));
      if (e.shiftKey && anchor.current != null) pick(anchor.current, n, false); else { anchor.current = n; pick(n, n); }
      reveal(n);
    }
  };

  if (!state.projectId) return null;
  if (loading && !data) return <div className="cs-tx"><div className="cs-loading" style={{ padding: 12 }}><Spinner /> Lendo a fala da timeline…</div></div>;
  if (error && !data) return <div className="cs-tx"><EmptyState icon="alert" title="Não deu para ler a transcrição" action={<Button size="sm" onClick={() => void load()}>Tentar de novo</Button>}>{error}</EmptyState></div>;
  if (!data) return null;

  // sem trilha de áudio (B-roll mudo, banco de imagens) não há fala para transcrever
  const missing = data.medias.filter(m => !m.transcribed && m.kind !== 'image' && m.hasAudio !== false && mediaByName(m.mediaName)?.audio !== false);
  const job = data.transcribing;
  const selRange = () => (sel && words[sel[0]] && words[sel[1]] ? { start: words[sel[0]].start, end: words[sel[1]].end } : null);
  const selInfo = sel && words[sel[0]] && words[sel[1]] ? { n: sel[1] - sel[0] + 1, dur: words[sel[1]].end - words[sel[0]].start } : null;
  const pct = job?.items?.length ? job.items.reduce((s, i) => s + (Number(i.progress) || 0), 0) / job.items.length : (job?.progress ?? 0);

  if (!words.length) {
    // transcrita, mas fora do texto: o texto lê a faixa principal e as de áudio (vídeo em V2 é B-roll mudo)
    const tracks = new Map((state.timeline?.tracks || []).map(t => [t.id, t]));
    const main = (state.timeline?.tracks || []).find(t => t.role === 'main');
    const offBase = !missing.length ? (state.timeline?.clips || []).filter(c => {
      const tr = tracks.get(c.trackId);
      return c.mediaName && data.medias.some(m => m.mediaName === c.mediaName) && tr?.type === 'video' && tr.role !== 'main' && !c.linkedTo && !c.linkedAudioId;
    }) : [];
    const toMain = () => main && void commit(offBase.map(c => ({ type: 'moveClip', clipId: c.id, trackId: main.id, start: c.start })), 'Usar gravação como fala principal');
    return (
      <div className="cs-tx">
        <div className="cs-tx__head"><b>Transcrição</b></div>
        {job ? (
          <div className="cs-tx__state"><Spinner /> <span>Transcrevendo…</span><ProgressBar value={pct} label="Transcrevendo" /></div>
        ) : !data.medias.length ? (
          <EmptyState icon="captions" title="Sem fala na timeline">Coloque uma gravação na timeline.</EmptyState>
        ) : offBase.length && main ? (
          <EmptyState icon="captions" title="A fala está numa faixa de B-roll"
            action={<Button variant="primary" size="sm" onClick={toMain}>Levar para a faixa principal</Button>}>
            O texto lê a faixa principal e as faixas de áudio.
          </EmptyState>
        ) : !missing.length ? (
          <EmptyState icon="captions" title="A fala está sem som">Ative o som do clipe ou da faixa para editar pelo texto.</EmptyState>
        ) : (
          (() => {
            const captionCount = (state.timeline?.clips || []).filter(c => c.type === 'caption').length;
            return (
              <EmptyState icon="captions" title={captionCount ? 'Transcrição por palavra ausente' : 'Edite pelo texto'}
                action={<Button variant="primary" size="sm" loading={busy === 'transcribe'} onClick={() => void transcribe(missing)}>Transcrever {missing.length > 1 ? `${missing.length} gravações` : 'a gravação'}</Button>}>
                {captionCount
                  ? `${captionCount === 1 ? 'A legenda da timeline não guarda' : `As ${captionCount} legendas da timeline não guardam`} o tempo de cada palavra. Transcreva uma vez para cortar pelo texto.`
                  : 'Transcreva a fala e corte o vídeo apagando palavras.'}
              </EmptyState>
            );
          })()
        )}
      </div>
    );
  }

  return (
    <div className="cs-tx">
      <div className="cs-tx__head">
        <b>Transcrição</b>
        <span className="cs-tx__meta">{words.length} palavras</span>
      </div>
      <div className="cs-tx__tools">
        <Button size="sm" variant="subtle" loading={busy === 'pauses'} onClick={() => void shortenPauses()} title="Encurta os silêncios longos, deixando um respiro natural">
          Encurtar pausas
        </Button>
        {data.fillers.count > 0 && (
          <Button size="sm" variant="subtle" loading={busy === 'fillers'} onClick={() => void cutFillers()} title={`Corta as hesitações isoladas por silêncio (−${secs(data.fillers.seconds)})`}>
            Tirar hesitações · {data.fillers.count}
          </Button>
        )}
      </div>
      <div className="cs-tx__tools">
        <label className="cs-tx__search">
          <input type="search" placeholder="Buscar no texto" value={query} aria-label="Buscar no texto"
            onChange={e => { setQuery(e.target.value); setHit(0); }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); jumpHit(e.shiftKey ? -1 : 1); } if (e.key === 'Escape') setQuery(''); }} />
          {query.length >= 2 && <span className="cs-tx__hits">{hits.length ? `${hit + 1}/${hits.length}` : '0'}</span>}
        </label>
        {groups.map(([type, list]) => (
          <button key={type} type="button" className={`cs-tx__chip cs-tx__chip--${list[0].wordLevel ? 'word' : 'phrase'}`} title={`Próxima: ${MARK[type] || type}`} onClick={() => nextMark(type)}>
            {MARK[type] || type}<b>{list.length}</b>
          </button>
        ))}
      </div>
      {missing.length > 0 && !job && (
        <div className="cs-tx__banner">
          <span>{missing.length === 1 ? `${missing[0].mediaName} sem transcrição` : `${missing.length} gravações sem transcrição`}</span>
          <Button size="sm" variant="ghost" loading={busy === 'transcribe'} onClick={() => void transcribe(missing)}>Transcrever</Button>
        </div>
      )}
      {job && <div className="cs-tx__banner"><Spinner size={12} /><span>Transcrevendo…</span><ProgressBar value={pct} label="Transcrevendo" /></div>}

      <div className="cs-tx__body" ref={body}>
        <div className="cs-tx__text" ref={text} tabIndex={0} role="textbox" aria-readonly="true" aria-multiline="true" aria-label="Texto da timeline: selecione e aperte Delete para cortar"
          onPointerDown={onDown} onPointerOver={onOver} onKeyDown={onKey}>
          {data.paragraphs.map(p => (
            <div key={p.wordStart} className="cs-tx__para">
              <button type="button" className="cs-tx__time" tabIndex={-1} onClick={() => setPlayhead(p.start)} title="Ir para este trecho">{clock(p.start)}</button>
              <p>
                {words.slice(p.wordStart, p.wordEnd + 1).map(w => {
                  const mk = marksByWord.get(w.i);
                  const on = !!sel && w.i >= sel[0] && w.i <= sel[1];
                  const bridge = on && w.i < sel![1] && w.i < p.wordEnd;
                  const cls = ['cs-tx__w', on && 'is-sel', on && w.i === sel![0] && 'is-sel-a', on && w.i === sel![1] && 'is-sel-b', mk && (mk.wordLevel ? 'is-filler' : 'is-retake'), hitSet.has(w.i) && 'is-hit', w.p != null && w.p < 0.45 && 'is-unsure'].filter(Boolean).join(' ');
                  const j = joinBefore.get(w.i);
                  return (
                    <span key={w.i}>
                      {j != null && <i className="cs-tx__join" title={`Corte · ${secs(j)} da gravação`} aria-hidden="true" />}
                      <span data-i={w.i} className={cls} title={mk ? `${MARK[mk.type] || mk.type}${mk.recommended ? ' · sugerido cortar' : ''}` : w.p != null && w.p < 0.45 ? `Palavra incerta (${Math.round(w.p * 100)}%)` : undefined}>{w.text}</span>
                      {bridge ? <span className="cs-tx__gap is-sel"> </span> : ' '}
                    </span>
                  );
                })}
              </p>
            </div>
          ))}
        </div>
      </div>

      {selInfo && (
        <div className="cs-tx__bar" role="toolbar" aria-label="Seleção">
          <span className="cs-tx__barinfo" title={`${selInfo.n} ${selInfo.n === 1 ? 'palavra' : 'palavras'} · ${secs(selInfo.dur)}`}><b>{secs(selInfo.dur)}</b><span> · {selInfo.n} {selInfo.n === 1 ? 'palavra' : 'palavras'}</span></span>
          <IconButton icon={state.playing ? 'pause' : 'play'} size="sm" label="Ouvir a partir da seleção" onClick={() => { if (state.playing) pause(); else { setPlayhead(Math.max(0, words[sel![0]].start - 0.6)); play(); } }} />
          <IconButton icon="edit" size="sm" label="Corrigir o texto (a grafia, sem mexer no áudio)" onClick={() => { const t = selWords().map(w => w.text).join(' '); setFixing({ text: t, draft: t }); }} />
          <IconButton icon="sparkle" size="sm" label="Destacar na tela enquanto é dito" onClick={() => void highlight()} />
          <IconButton icon="mic" size="sm" label="Trocar a fala com uma voz sua" onClick={() => { const ws = selWords(); if (ws.length) setOverdub({ start: ws[0].start, end: ws[ws.length - 1].end, text: ws.map(w => w.text).join(' ') }); }} />
          <IconButton icon="agent" size="sm" label="Copiar para o agente (Ctrl+Shift+C): cole no chat e peça o que quiser sobre esse trecho" onClick={() => { const r = selRange(); if (r) void copyForAgent(r); }} />
          <IconButton icon="x" size="sm" label="Limpar seleção (Esc)" onClick={() => { setSel(null); anchor.current = null; }} />
          <Button size="sm" variant="danger" icon="split" kbd="Del" loading={busy === 'cut'} onClick={() => void cut()}>Cortar</Button>
        </div>
      )}
      {error && <div className="cs-tx__err"><Badge tone="danger">erro</Badge> {error}</div>}

      <Modal open={Boolean(fixing)} onOpenChange={o => { if (!o) setFixing(null); }} title="Corrigir o texto" description="Muda só a grafia; o áudio e os tempos ficam. As legendas acompanham." width={420}
        footer={<><Button variant="ghost" onClick={() => setFixing(null)}>Cancelar</Button><Button variant="primary" loading={busy === 'fix'} disabled={!fixing?.draft.trim()} onClick={() => void fix()}>Corrigir</Button></>}>
        <div className="cs-tx-fix" onKeyDown={e => e.stopPropagation()}>
          <Input autoFocus aria-label="Texto corrigido" value={fixing?.draft || ''} onChange={e => setFixing(f => f && { ...f, draft: e.target.value })}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void fix(); } }} />
        </div>
      </Modal>
      <OverdubDialog range={overdub} onClose={() => setOverdub(null)} />
    </div>
  );
}
