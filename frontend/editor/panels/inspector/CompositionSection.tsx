// Composição do Creative Engine no Inspetor: parâmetros dinâmicos a partir do parameterSchema que o agente
// (ou o usuário) declarou — sem lista fixa de campos — mais versões, sincronia, rascunho, render, revisão,
// atualização do clipe e acesso ao código. Tudo via `compositionApi` (os mesmos fluxos do painel Creative e
// do MCP creative_composition). A composição continua programável: o clipe não vira "um vídeo qualquer".
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Section, Button, AsyncButton, Badge, ProgressBar, Spinner, Input, Select, NumberField, Slider, Toggle, ColorField } from '../../ds/components';
import { subscribe, type Clip } from 'legacy:store';
import { compositionApi, type Composition, type ParamSchema, type SyncState } from 'legacy:creative';
import { Note, Actions, Row } from './controls';

const HEX = /^#[0-9a-f]{6}$/i;
const SYNC_LABEL: Record<string, string> = { anchor: 'posição', words: 'fala', markers: 'marcadores', audio: 'áudio', media: 'mídia substituída' };
const fmtMs = (ms: number) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

type Loaded = { composition: Composition; syncState?: SyncState | null; assetsChanged?: string[] };

export function CompositionSection({ clip }: { clip: Clip }) {
  const id = String(clip.compositionId);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const setDirty = (v: boolean) => { dirtyRef.current = v; setDirtyState(v); };
  const [, setJobTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const r = await compositionApi.get(id);
      setData(r); setError(null);
      compositionApi.track(r.composition, r.lastJob);
      // parâmetros em edição não são sobrescritos por uma atualização externa
      if (!dirtyRef.current) setValues(JSON.parse(JSON.stringify(r.composition.parameters || {})));
    } catch (e) { setError((e as Error).message); }
  }, [id]);

  useEffect(() => { setDirty(false); setData(null); void load(); }, [load]);
  // revisão, resync ou atualização feitos pelo agente (SSE 'creative') ou no painel Creative chegam aqui
  useEffect(() => subscribe('creative-changed', d => { const cid = (d as { compositionId?: string } | null)?.compositionId; if (!cid || cid === id) void load(); }), [id, load]);
  useEffect(() => subscribe('creative-jobs', () => setJobTick(t => t + 1)), []);

  if (error) return <Section id="insp-composition" title="Composição criativa"><Note tone="error">Composição indisponível: {error}</Note></Section>;
  if (!data) return <Section id="insp-composition" title="Composição criativa"><div className="cs-loading"><Spinner size={13} /> Carregando composição…</div></Section>;

  const c = data.composition;
  const approved = Boolean(c.review?.approved && c.review.sourceHash === c.sourceHash);
  const outdated = approved && c.renderedMediaName && clip.mediaName !== c.renderedMediaName;
  const sync = data.syncState;
  const job = compositionApi.job(c.id);
  const props = schemaProps(c, values);
  const author = c.createdBy ? `criada por ${c.createdBy === 'desktop-user' ? 'você' : c.createdBy}${c.updatedBy && c.updatedBy !== c.createdBy ? `, editada por ${c.updatedBy === 'desktop-user' ? 'você' : c.updatedBy}` : ''}` : '';

  return (
    <Section id="insp-composition" title="Composição criativa"
      badge={<Badge tone={approved ? 'ok' : 'warn'} title={approved ? 'Render revisado para a versão atual' : 'A versão atual ainda não foi revisada'}>{approved ? 'revisada' : 'a revisar'}</Badge>}>
      <div className="cs-comp-head">
        <b title={c.name}>{c.name}</b>
        <span>{c.mode} · {c.duration}s · versão {c.sourceHash.slice(0, 8)}{author ? ` · ${author}` : ''}</span>
      </div>
      {sync && (
        <div className={`cs-sync cs-sync--${sync.stale ? 'warn' : 'ok'}`}>
          <span className="cs-sync__dot" />{sync.stale ? 'Sincronia desatualizada' : 'Sincronizada com a timeline'}
        </div>
      )}
      {sync?.stale && (sync.needsAnalysis?.length
        ? <Note tone="error">A mídia {sync.needsAnalysis.join(', ')} foi substituída: refaça a transcrição/análise (aba Inteligência) antes de ressincronizar.</Note>
        : <Note tone="warn">A timeline mudou sob esta composição ({(sync.changed || []).map(k => SYNC_LABEL[k] || k).join(', ')}). Ressincronize, renderize e revise antes de atualizar o clipe.</Note>)}
      {data.assetsChanged?.length ? <Note tone="error">Asset substituído desde a aprovação ({data.assetsChanged.join(', ')}): renderize e revise de novo.</Note> : null}
      {outdated && <Note>Este clipe usa um render anterior. "Atualizar clipe" troca a fonte preservando corte, posição e keyframes.</Note>}
      {job && <JobCard compId={c.id} job={job} comp={c} />}

      {props.length ? (
        <div className="cs-params" aria-label="Parâmetros da composição">
          {props.map(([key, sp]) => (
            <ParamControl key={key} name={key} schema={sp} value={values[key] ?? sp.default}
              onChange={v => { setValues(prev => ({ ...prev, [key]: v })); setDirty(true); }} />
          ))}
        </div>
      ) : <Note>Esta composição não expõe parâmetros; edite o código no Creative Engine.</Note>}

      <Actions>
        {props.length > 0 && <AsyncButton size="sm" variant="primary" disabled={!dirty} title="Salva uma nova versão (renderize e revise depois)"
          onRun={async () => { await compositionApi.saveParameters(c, values); setDirty(false); }}>Salvar parâmetros</AsyncButton>}
        {dirty && <Button size="sm" variant="ghost" onClick={() => { setValues(JSON.parse(JSON.stringify(c.parameters || {}))); setDirty(false); }}>Descartar</Button>}
        {compositionApi.canResync(sync) && <AsyncButton size="sm" variant="primary" onRun={() => compositionApi.resync(c)}>Ressincronizar</AsyncButton>}
      </Actions>
      <Actions>
        <AsyncButton size="sm" disabled={job?.active} onRun={() => compositionApi.draft(c)}>Rascunho</AsyncButton>
        <AsyncButton size="sm" disabled={job?.active} onRun={() => compositionApi.render(c)}>Renderizar e revisar</AsyncButton>
        <AsyncButton size="sm" onRun={() => compositionApi.versions(c)}>Versões</AsyncButton>
        {outdated && <AsyncButton size="sm" variant="primary" onRun={() => compositionApi.refreshClips(c)}>Atualizar clipe</AsyncButton>}
        <AsyncButton size="sm" variant="ghost" icon="external" onRun={() => compositionApi.openInEngine(c)}>Código</AsyncButton>
      </Actions>
    </Section>
  );
}

function schemaProps(c: Composition, values: Record<string, unknown>): Array<[string, ParamSchema]> {
  const props = c.parameterSchema?.properties;
  if (props && Object.keys(props).length) return Object.entries(props);
  return Object.keys(values).map(k => [k, {} as ParamSchema]);
}

/** Controle a partir do schema: número (com faixa → slider), inteiro, texto, cor, enum, booleano, paleta, JSON. */
function ParamControl({ name, schema: sp, value, onChange }: { name: string; schema: ParamSchema; value: unknown; onChange: (v: unknown) => void }) {
  const type = sp.type || (Array.isArray(value) ? 'array' : value === null ? 'string' : typeof value);
  const label = sp.title || (sp.description ? sp.description.slice(0, 40) : name);
  const hint = sp.description && sp.description !== label ? sp.description : undefined;
  if (type === 'boolean') return <div className="cs-row cs-row--toggle" title={hint}><Toggle label={label} checked={Boolean(value)} onChange={onChange} /></div>;
  if (type === 'number' || type === 'integer') {
    const n = Number(value ?? 0);
    const int = type === 'integer';
    const ranged = Number.isFinite(sp.minimum) && Number.isFinite(sp.maximum);
    const step = Number(sp.multipleOf) || (int ? 1 : ranged ? Math.max(0.001, ((sp.maximum! - sp.minimum!) / 200)) : 0.1);
    const fix = (v: number) => (int ? Math.round(v) : v);
    return (
      <div className={`cs-numrow no-kf${ranged ? '' : ' no-slider'}`} title={hint}>
        <span className="cs-numrow__label" title={label}>{label}</span>
        {ranged && <Slider label={label} value={n} min={sp.minimum} max={sp.maximum} step={step} onChange={v => onChange(fix(v))} />}
        <NumberField label={label} value={n} step={step} precision={int ? 0 : 3} min={sp.minimum ?? -Infinity} max={sp.maximum ?? Infinity}
          onChange={v => onChange(fix(v))} onReset={sp.default !== undefined ? () => onChange(sp.default) : undefined} />
      </div>
    );
  }
  if (type === 'string' && Array.isArray(sp.enum)) {
    return <Row label={label} hint={hint}><Select aria-label={label} value={String(value ?? '')} onChange={e => onChange(e.target.value)} options={sp.enum.map(o => ({ value: String(o), label: String(o) }))} /></Row>;
  }
  if (type === 'string' && (sp.format === 'color' || HEX.test(String(value || '')) || /colou?r|cor\b/i.test(name))) {
    return <Row label={label} hint={hint}><ColorField label={label} value={String(value || '#ffffff')} onChange={onChange} /></Row>;
  }
  if (type === 'string') {
    const long = (sp.maxLength || 0) > 80 || String(value || '').length > 60;
    return (
      <label className="cs-param-text" title={hint}>
        <span>{label}</span>
        {long ? <textarea className="cs-textarea" rows={2} maxLength={sp.maxLength} value={String(value ?? '')} onChange={e => onChange(e.target.value)} />
          : <Input aria-label={label} maxLength={sp.maxLength} value={String(value ?? '')} onChange={e => onChange(e.target.value)} />}
      </label>
    );
  }
  if (type === 'object' && value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(x => HEX.test(String(x)))) {
    return (
      <div className="cs-param-palette" title={hint}>
        <span>{label}</span>
        <div>{Object.entries(value as Record<string, string>).map(([k, col]) => (
          <label key={k} className="cs-swatch" title={k}><input type="color" value={col} aria-label={`${label}: ${k}`} onChange={e => onChange({ ...(value as object), [k]: e.target.value })} /><span>{k}</span></label>
        ))}</div>
      </div>
    );
  }
  return <JsonParam label={label} hint={hint} value={value} onChange={onChange} />;
}

function JsonParam({ label, hint, value, onChange }: { label: string; hint?: string; value: unknown; onChange: (v: unknown) => void }) {
  const text = useMemo(() => JSON.stringify(value ?? null, null, Array.isArray(value) && value.length > 4 ? 1 : 0), [value]);
  const [draft, setDraft] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  return (
    <label className="cs-param-text" title={hint}>
      <span>{label} <small>(JSON)</small></span>
      <textarea className={`cs-textarea cs-mono${bad ? ' is-invalid' : ''}`} rows={3} aria-invalid={bad || undefined} value={draft ?? text}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => { if (draft === null) return; try { onChange(JSON.parse(draft)); setBad(false); setDraft(null); } catch { setBad(true); } }} />
      {bad && <small className="cs-field-error">JSON inválido — corrija antes de salvar.</small>}
    </label>
  );
}

function JobCard({ compId, comp, job: j }: { compId: string; comp: Composition; job: NonNullable<ReturnType<typeof compositionApi.job>> }) {
  const job = j.job, L = job.live;
  const title = j.quality === 'draft' ? 'Rascunho' : 'Render final';
  if (j.active) {
    const phase = compositionApi.PHASE[L?.phase || ''] || compositionApi.PHASE[job.status] || 'Processando';
    const pct = L?.percent ?? null;
    return (
      <div className="cs-jobcard">
        <div className="cs-jobcard__head"><b>{title}</b><span>{pct != null ? `${pct}%` : ''}</span></div>
        <ProgressBar value={pct ?? 0} indeterminate={pct == null} label={`${title}: ${phase}`} />
        <div className="cs-jobcard__meta">{phase}{L?.frames?.total ? ` · quadros ${L.frames.done}/${L.frames.total}` : ''}{L?.elapsedMs != null ? ` · ${fmtMs(L.elapsedMs)}` : ''}{L?.etaMs != null ? ` · restante ~${fmtMs(L.etaMs)}` : ''}</div>
        <Actions><AsyncButton size="sm" variant="ghost" icon="stop" onRun={() => compositionApi.cancel(job.id)}>Cancelar</AsyncButton></Actions>
      </div>
    );
  }
  if (job.status === 'completed') {
    return (
      <div className="cs-jobcard is-done">
        <div className="cs-jobcard__head"><b>{title}</b><span>{job.cached ? 'do cache' : 'concluído'}</span></div>
        <Actions>
          {j.quality !== 'draft' && <AsyncButton size="sm" variant="primary" onRun={() => compositionApi.review(comp)}>Revisar resultado</AsyncButton>}
          <Button size="sm" variant="ghost" onClick={() => compositionApi.dismissJob(compId)}>Fechar</Button>
        </Actions>
      </div>
    );
  }
  return (
    <div className="cs-jobcard is-error">
      <div className="cs-jobcard__head"><b>{title}</b><span>{({ cancelled: 'cancelado', interrupted: 'interrompido', failed: 'falhou' } as Record<string, string>)[job.status] || job.status}</span></div>
      {job.error && <details><summary>Ver erro</summary><pre className="cs-mono">{job.error}</pre></details>}
      <Actions>
        <AsyncButton size="sm" variant="primary" onRun={() => (j.quality === 'draft' ? compositionApi.draft(comp) : compositionApi.render(comp))}>{job.status === 'failed' ? 'Tentar novamente' : 'Retomar'}</AsyncButton>
        <Button size="sm" variant="ghost" onClick={() => compositionApi.dismissJob(compId)}>Fechar</Button>
      </Actions>
    </div>
  );
}
