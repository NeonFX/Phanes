// Revisar: o check-up do vídeo (abertura, ritmo, fala, estrutura) em linguagem de quem edita: o problema, o porquê e
// uma ação. A régua muda com o tipo de vídeo (automático pelo formato, ou o que a pessoa escolher). As edições
// automáticas são as mesmas ferramentas do MCP, chamadas como o usuário; cada uma é uma transação (Ctrl+Z desfaz).
// O texto técnico de cada item (números, alvos) fica em "Detalhes": é o mesmo que agentes e o QA leem.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { state, api, toast, commit, setPlayhead, reloadTimeline, flushDebounced, whenIdle } from 'legacy:store';
import { useEditorState } from '../bridge/store';
import { AsyncButton, Badge, EmptyState, IconButton, Spinner, StatusDot } from '../ds/components';
import { confirmDialog } from '../ds/overlays';
import { Icon } from '../ds/Icon';
import { AgentReview } from './AgentReview';
import { plainCheck, isSlowSpeech, FAMILY_LABEL } from './review-copy';
import './review.css';

type Status = 'pass' | 'warn' | 'info' | 'na';
interface Check { id: string; group: string; status: Status; message: string; measured?: unknown; target?: string; timeRange?: [number, number]; ranges?: Array<{ start: number; end: number }> }
interface Audit { verdict: string; format?: string; summary: { pass: number; warn: number; info: number }; checks: Check[]; formatLabel?: string; duration: number }
interface Genre { id: string; name: string; label: string; defaultLevel: string; when: string; family?: string }
interface Brief { declared: boolean; brief?: { genre: string; level: string } }
interface PlanSummary { id: string; title: string; revision: number; beatCount: number; itemCount: number; valid: boolean | null; appliedPlanRevision: number | null }

const call = <T,>(tool: string, args: Record<string, unknown> = {}) => api<T>(`/creative/${tool}`, { json: { projectId: state.projectId, ...args } });
const GROUPS: Array<[string, string]> = [['hook', 'Abertura'], ['pacing', 'Ritmo'], ['speech', 'Fala'], ['structure', 'Estrutura']];
const FORMAT_NAME: Record<string, string> = { longform: 'Vídeo longo com apresentador', short: 'Vídeo curto com apresentador', ad: 'Anúncio ou peça animada' };
const secs = (s: number) => `${Math.round(Math.abs(s) * 10) / 10} s`;
const fail = (e: unknown) => toast((e as Error).message, true);

/** Antes de qualquer ferramenta: as edições pendentes do editor já estão na timeline do servidor. */
async function settled() { flushDebounced(); await whenIdle(); return state.timeline?.revision; }

// Edições automáticas (uma transação cada). Devolvem o texto do aviso.
async function firstCut() {
  const r = await call<{ applied: boolean; removedSeconds: number; retakes: number; pauses: number; note?: string }>('speech_edit', { action: 'first-cut', expectedRevision: await settled() });
  if (!r.applied) return r.note || 'A fala já está limpa.';
  return `Primeiro corte · ${[r.retakes && `${r.retakes} retomada(s)`, r.pauses && `${r.pauses} pausa(s)`].filter(Boolean).join(', ')} · −${secs(r.removedSeconds)} · Ctrl+Z desfaz`;
}
async function reframe() {
  const r = await call<{ applied: number; note?: string }>('retention', { action: 'reframe', expectedRevision: await settled() });
  return r.applied ? `${r.applied} corte(s) com aproximação · Ctrl+Z desfaz` : (r.note || 'Os cortes já variam o enquadramento.');
}
async function trimOpening(c: Check) {
  const to = Math.max(0, Number(c.measured) - 0.1);
  if (to < 0.15) return 'A fala já começa no início.';
  // o começo sai de todas as faixas juntas (inclusive um vão antes do primeiro clipe): tudo anda junto
  await settled();
  const tl = await commit({ type: 'removeTimeRanges', ranges: [{ start: 0, end: to }] }, 'Cortar o começo até a fala');
  if (!tl) return ''; // o store já avisou o erro
  return `Começo cortado até a fala (−${secs(to)}) · Ctrl+Z desfaz`;
}
async function beatSnap() {
  let rev = await settled();
  if (!(state.timeline?.settings as { beatGrid?: { bpm?: number } })?.beatGrid?.bpm) {
    try { rev = (await call<{ revision?: string }>('montage', { action: 'grid', expectedRevision: rev })).revision || rev; }
    catch (e) {
      const code = (e as { data?: { code?: string } }).data?.code;
      if (code === 'MUSIC_REQUIRED') return 'Coloque uma música na timeline para alinhar os cortes à batida.';
      if (code === 'BEATS_NOT_FOUND') return 'A música não tem uma batida clara para seguir.';
      throw e;
    }
  }
  const r = await call<{ moved: number; keptSpeech?: number; note?: string }>('montage', { action: 'snap', expectedRevision: rev });
  if (!r.moved) return r.keptSpeech ? 'Nenhum corte mudou: mover qualquer um cortaria a fala.' : 'Os cortes já estão na batida.';
  return `${r.moved} corte(s) na batida${r.keptSpeech ? ` · ${r.keptSpeech} ficaram para não cortar a fala` : ''} · Ctrl+Z desfaz`;
}
async function followSpeaker(): Promise<string> {
  type Detect = { speakers: Array<{ id: string; face?: unknown }>; evidence?: { faces?: { available?: boolean } } };
  let d = await call<Detect>('speakers', { action: 'detect' });
  if (d.speakers.length < 2) return 'Só uma voz nesta gravação: não há quem alternar.';
  if (!d.speakers.some(s => s.face) && d.evidence?.faces?.available === false) {
    const ok = await confirmDialog({ title: 'Reconhecer rostos', message: 'Para enquadrar cada pessoa, o Phanes precisa do detector de rostos (MediaPipe, ~16 MB, baixado uma vez e verificado).', confirmLabel: 'Baixar e continuar' });
    if (!ok) return '';
    await call('presenter_depth', { action: 'install-models', confirm: true });
    d = await call<Detect>('speakers', { action: 'detect', force: true });
  }
  if (!d.speakers.some(s => s.face)) return 'Não encontrei o rosto de cada voz na imagem.';
  const r = await call<{ applied: number; note?: string }>('speakers', { action: 'frame', expectedRevision: await settled() });
  return r.applied ? `${r.applied} trecho(s) enquadrados em quem fala · Ctrl+Z desfaz` : (r.note || 'Nada a enquadrar.');
}

async function trimEnd(c: Check) {
  const total = state.timeline?.duration || 0;
  const from = Math.min(total, Number(c.timeRange?.[0]) + 0.4);
  if (!(total - from > 0.15)) return 'O vídeo já termina na fala.';
  await settled();
  const tl = await commit({ type: 'removeTimeRanges', ranges: [{ start: from, end: total }] }, 'Cortar o final depois da fala');
  if (!tl) return '';
  return `Final cortado depois da fala (−${secs(total - from)}) · Ctrl+Z desfaz`;
}

// Correção direta de cada ponto do check-up (só quando ela resolve o caso daquele item)
type Fix = { label: string; run: (c: Check) => Promise<string>; when?: (c: Check, a: Audit) => boolean };
const notAd = (_: Check, a: Audit) => a.format !== 'ad';
const FIX: Record<string, Fix> = {
  HOOK_SPEECH_START: { label: 'Cortar até a fala', run: trimOpening },
  HOOK_DENSITY: { label: 'Variar enquadramento', run: reframe, when: notAd },
  PACE_OPENING: { label: 'Variar enquadramento', run: reframe, when: notAd },
  PACE_BODY: { label: 'Variar enquadramento', run: reframe, when: notAd },
  STATIC_BASE: { label: 'Variar enquadramento', run: reframe },
  REFRAME_VARIETY: { label: 'Variar enquadramento', run: reframe },
  SPEECH_PACE: { label: 'Primeiro corte', run: firstCut, when: c => isSlowSpeech(c) },
  DEAD_AIR: { label: 'Primeiro corte', run: firstCut },
  DEAD_TAIL: { label: 'Cortar o final', run: trimEnd },
  SPEAKER_FRAMING: { label: 'Seguir quem fala', run: () => followSpeaker() },
  BEAT_SYNC: { label: 'Alinhar à batida', run: beatSnap }
};
const fixFor = (c: Check, a: Audit | null) => { const f = FIX[c.id]; return f && a && (!f.when || f.when(c, a)) ? f : null; };

const AUTO: Array<{ id: string; icon: string; title: string; meta: string; run: () => Promise<string> }> = [
  { id: 'first-cut', icon: 'split', title: 'Primeiro corte', meta: 'Tira retomadas e pausas longas', run: firstCut },
  { id: 'reframe', icon: 'zoomin', title: 'Variar enquadramento', meta: 'Aproxima a câmera nos cortes secos', run: reframe },
  { id: 'speaker', icon: 'user', title: 'Seguir quem fala', meta: 'Enquadra cada pessoa na vez dela', run: followSpeaker },
  { id: 'beat', icon: 'wave', title: 'Cortes na batida', meta: 'Alinha os cortes à música', run: beatSnap }
];

/** Ação automática: a linha inteira é o botão (painel estreito); o ícone do fim mostra o andamento. */
function AutoRow({ icon, title, meta, onRun, disabled, done }: { icon: string; title: string; meta: string; onRun: () => Promise<unknown>; disabled?: boolean; done?: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className="cs-review__auto" disabled={disabled || busy} aria-busy={busy || undefined}
      onClick={async () => { setBusy(true); try { await onRun(); } finally { setBusy(false); } }}>
      <Icon name={icon} size={16} />
      <span className="cs-review__autotext"><b>{title}</b><span>{meta}</span></span>
      {busy ? <Spinner size={13} /> : <Icon name={done ? 'check' : 'chevron'} size={13} className="cs-review__go" />}
    </button>
  );
}

function jumpTo(c: Check) {
  const t = c.timeRange?.[0] ?? c.ranges?.[0]?.start;
  return Number.isFinite(t) ? () => setPlayhead(Number(t)) : null;
}

/** Um ponto do check-up: o problema, o porquê, a ação e os números em "Detalhes". */
function CheckItem({ c, audit, apply }: { c: Check; audit: Audit | null; apply: (run: () => Promise<string>) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const plain = plainCheck(c), go = jumpTo(c), fix = fixFor(c, audit);
  const technical = plain.title !== c.message;
  return (
    <div className={`cs-review__item is-${c.status}`}>
      <StatusDot tone={c.status === 'warn' ? 'warn' : c.status === 'pass' ? 'ok' : 'neutral'} />
      <div className="cs-review__text">
        <b>{plain.title}</b>
        {plain.quote && <q>{plain.quote}</q>}
        {plain.why && <p>{plain.why}</p>}
        {open && <p className="cs-review__detail">{c.message}</p>}
      </div>
      {c.status !== 'pass' && <div className="cs-review__acts">
        {fix && <AsyncButton size="sm" variant="subtle" onRun={() => apply(() => fix.run(c))}>{fix.label}</AsyncButton>}
        {go && <IconButton icon="target" size="sm" label="Ir para o trecho" onClick={go} />}
        {technical && <button type="button" className="cs-review__more" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Menos' : 'Detalhes'}</button>}
      </div>}
    </div>
  );
}

/** Dobra com contagem (sugestões, itens em ordem). */
function Fold({ icon, label, count, children }: { icon: string; label: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!count) return null;
  return (
    <section className="cs-review__group">
      <button type="button" className="cs-review__oktoggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <Icon name={icon} size={13} /> {label} <span className="cs-review__count">{count}</span> <Icon name="chevron" size={12} className={open ? 'is-open' : ''} />
      </button>
      {open && children}
    </section>
  );
}

export function ReviewPanel() {
  const view = useEditorState(['timeline', 'project', 'library-tab'], () => ({ pid: state.projectId, rev: state.timeline?.revision || '', clips: state.timeline?.clips.length || 0, open: state.libraryTab === 'review' }));
  const [audit, setAudit] = useState<Audit | null>(null);
  const [auditErr, setAuditErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [genres, setGenres] = useState<Genre[]>([]);
  const [brief, setBrief] = useState<Brief | null>(null);
  const [guess, setGuess] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanSummary[]>([]);
  const [picking, setPicking] = useState(false);
  const seq = useRef(0);

  const runAudit = useCallback(async () => {
    if (!state.projectId) return;
    const n = ++seq.current;
    setLoading(true);
    try { const a = await call<Audit>('retention', { action: 'audit' }); if (n === seq.current) { setAudit(a); setAuditErr(''); } }
    catch (e) { if (n === seq.current) setAuditErr((e as Error).message); }
    finally { if (n === seq.current) setLoading(false); }
  }, []);
  const loadBrief = useCallback(async () => {
    if (!state.projectId) return;
    try {
      const b = await call<Brief>('edit_brief', { action: 'get' });
      setBrief(b);
      if (!b.declared) { const s = await call<{ candidates: Array<{ genre: string }> }>('edit_brief', { action: 'suggest' }); setGuess(s.candidates?.[0]?.genre || null); }
    } catch { setBrief(null); }
  }, []);
  const loadPlans = useCallback(async () => {
    if (!state.projectId) return;
    try { setPlans((await api<{ plans: PlanSummary[] }>(`/projects/${encodeURIComponent(state.projectId)}/plans`)).plans || []); } catch { setPlans([]); }
  }, []);

  useEffect(() => { void call<{ genres: Genre[] }>('edit_brief', { action: 'genres' }).then(r => setGenres(r.genres || [])).catch(() => {}); }, []);
  useEffect(() => { setAudit(null); setGuess(null); setPicking(false); }, [view.pid]);
  // o hospedeiro continua montado com a aba fechada: só trabalha com o painel aberto
  useEffect(() => { if (view.open) { void loadBrief(); void loadPlans(); } }, [view.pid, view.open, loadBrief, loadPlans]);
  // check-up ao vivo: refaz pouco depois de cada mudança na timeline (a auditoria leva menos de 1 s)
  useEffect(() => { if (!view.open || !view.pid || !view.clips) return; const t = setTimeout(() => void runAudit(), audit ? 1200 : 0); return () => clearTimeout(t); }, [view.open, view.pid, view.rev, view.clips, runAudit]); // eslint-disable-line react-hooks/exhaustive-deps

  const nameOf = useMemo(() => new Map(genres.map(g => [g.id, g.name])), [genres]);
  const families = useMemo(() => {
    const by = new Map<string, Genre[]>();
    for (const g of genres) { const f = g.family || 'other'; by.set(f, [...(by.get(f) || []), g]); }
    return [...by.entries()];
  }, [genres]);
  const setGenre = async (id: string) => {
    setPicking(false);
    const g = genres.find(x => x.id === id);
    try {
      if (id) await call('edit_brief', { action: 'set', genre: id, level: g?.defaultLevel });
      else await call('edit_brief', { action: 'clear' });
      await loadBrief(); await runAudit();
      toast(id ? `Tipo de vídeo: ${g?.name || id}` : 'Tipo de vídeo: automático');
    } catch (e) { fail(e); }
  };
  const apply = async (run: () => Promise<string>) => {
    try { const msg = await run(); await reloadTimeline(true); if (msg) toast(msg); }
    catch (e) { fail(e); }
  };
  // aplicado = marcado no plano E com os clipes dele na timeline (depois de um Ctrl+Z, dá para aplicar de novo)
  const onTimeline = (p: PlanSummary) => (state.timeline?.clips || []).some(c => c.id.startsWith(`${p.id}.`));
  const applyPlan = async (p: PlanSummary) => {
    // o plano monta a faixa principal: por cima de uma edição existente ele se sobreporia, então troca a edição (Ctrl+Z volta)
    const replace = (state.timeline?.clips || []).some(c => c.trackId === 'v1' && !c.id.startsWith(`${p.id}.`));
    const ok = await confirmDialog({
      title: `Aplicar “${p.title}”?`,
      message: replace ? 'A montagem do plano substitui a edição atual da timeline. Ctrl+Z volta para ela.' : 'Os trechos, títulos e sons do plano entram na timeline. Ctrl+Z desfaz.',
      confirmLabel: replace ? 'Substituir' : 'Aplicar'
    });
    if (!ok) return;
    try {
      const r = await call<{ applied: boolean; alreadyApplied?: boolean; note?: string; operationsApplied?: number }>('creative_plan_apply', { planId: p.id, clearTimeline: replace || undefined, force: p.appliedPlanRevision === p.revision || undefined, expectedRevision: await settled() });
      await reloadTimeline(true); await loadPlans();
      toast(r.applied ? `Plano aplicado · ${r.operationsApplied ?? ''} operação(ões) · Ctrl+Z desfaz` : (r.note || 'Nada a aplicar.'));
    } catch (e) { fail(e); }
  };

  if (!view.pid) return null;
  // timeline vazia: o "Do agente" continua (uma sessão que apagou tudo precisa do Desfazer justamente aqui)
  if (!view.clips) return (
    <div className="cs-review">
      <EmptyState icon="checklist" title="Nada para revisar ainda">Coloque a gravação na timeline.</EmptyState>
      <AgentReview />
    </div>
  );

  const current = brief?.declared ? brief.brief?.genre || '' : '';
  const ruler = current ? nameOf.get(current) || current : (audit?.format && FORMAT_NAME[audit.format]) || audit?.formatLabel?.split(' (')[0] || 'automático';
  const checks = (audit?.checks || []).filter(c => c.status !== 'na');
  const warns = GROUPS.flatMap(([gid]) => checks.filter(c => c.group === gid && c.status === 'warn'));
  const tips = checks.filter(c => c.status === 'info');
  const ok = checks.filter(c => c.status === 'pass');
  const first = warns.find(c => fixFor(c, audit));
  const firstFix = first ? fixFor(first, audit) : null;

  return (
    <div className="cs-review">
      <section className="cs-review__summary" aria-live="polite">
        <div className="cs-review__verdict">
          {loading && !audit ? <Spinner size={14} /> : <Icon name={warns.length ? 'alert' : 'check'} size={16} className={warns.length ? 'is-warn' : 'is-ok'} />}
          <b>{!audit ? 'Analisando…' : warns.length ? `${warns.length} ${warns.length === 1 ? 'coisa' : 'coisas'} para melhorar antes de exportar` : 'Pronto para exportar'}</b>
          <IconButton icon="refresh" size="sm" label="Analisar de novo" onClick={() => void runAudit()} disabled={loading} />
        </div>
        <div className="cs-review__ruler">
          <span>Avaliado como <b>{ruler}</b>{loading && audit ? ' · atualizando' : ''}</span>
          <button type="button" className="cs-review__more" aria-expanded={picking} onClick={() => setPicking(v => !v)}>Trocar</button>
        </div>
        {picking && (
          <span className="cs-select">
            <select aria-label="Tipo de vídeo" value={current} autoFocus onChange={e => void setGenre(e.target.value)}>
              <option value="">Automático (pelo formato do vídeo)</option>
              {guess && !current && <optgroup label="Sugerido"><option value={guess}>{nameOf.get(guess) || guess}</option></optgroup>}
              {families.map(([fam, list]) => (
                <optgroup key={fam} label={FAMILY_LABEL[fam] || 'Outros'}>
                  {list.map(g => <option key={g.id} value={g.id} title={g.when}>{g.name}</option>)}
                </optgroup>
              ))}
            </select>
            <Icon name="chevron" size={12} className="cs-select__chevron" />
          </span>
        )}
        {first && firstFix && (
          <div className="cs-review__first">
            <span>Comece por: {plainCheck(first).title.toLowerCase()}</span>
            <AsyncButton size="sm" variant="primary" onRun={() => apply(() => firstFix.run(first))}>{firstFix.label}</AsyncButton>
          </div>
        )}
      </section>
      <AgentReview />

      {auditErr && <div className="cs-review__err"><Badge tone="danger">erro</Badge> {auditErr}</div>}

      {GROUPS.map(([gid, label]) => {
        const items = warns.filter(c => c.group === gid);
        if (!items.length) return null;
        return (
          <section key={gid} className="cs-review__group">
            <h4>{label}</h4>
            {items.map(c => <CheckItem key={c.id} c={c} audit={audit} apply={apply} />)}
          </section>
        );
      })}
      <Fold icon="sparkles" label="Sugestões" count={tips.length}>
        {tips.map(c => <CheckItem key={c.id} c={c} audit={audit} apply={apply} />)}
      </Fold>
      <Fold icon="check" label="Em ordem" count={ok.length}>
        {ok.map(c => <CheckItem key={c.id} c={c} audit={audit} apply={apply} />)}
      </Fold>

      <section className="cs-review__group">
        <h4>Automático</h4>
        {AUTO.map(a => <AutoRow key={a.id} icon={a.icon} title={a.title} meta={a.meta} onRun={() => apply(a.run)} />)}
      </section>

      {plans.length > 0 && (
        <section className="cs-review__group">
          <h4>Plano do agente</h4>
          {plans.map(p => {
            const done = p.appliedPlanRevision === p.revision && onTimeline(p);
            return <AutoRow key={p.id} icon="board" title={p.title} done={done} disabled={done} onRun={() => applyPlan(p)}
              meta={`${p.beatCount} parte${p.beatCount === 1 ? '' : 's'} · ${p.itemCount} trecho${p.itemCount === 1 ? '' : 's'}${done ? ' · aplicado' : p.valid === false ? ' · com problemas' : ''}`} />;
          })}
        </section>
      )}
    </div>
  );
}
