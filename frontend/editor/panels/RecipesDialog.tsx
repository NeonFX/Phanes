// Receitas: sequências de passos que deram certo, guardadas para repetir em outro projeto.
// A mesma ferramenta MCP `recipes` (POST /api/finishing): o que o agente salva aparece aqui e vice-versa.
import { useEffect, useMemo, useRef, useState } from 'react';
import { state, api, toast, reloadTimeline } from 'legacy:store';
import { Modal, confirmDialog } from '../ds/overlays';
import { Button, IconButton, Badge, Input, SegmentedTabs, EmptyState, Spinner } from '../ds/components';

type Param = { name: string; description?: string; default?: unknown; required?: boolean };
type Recipe = { id: string; name: string; description: string; folder: string | null; tags: string[]; stepCount: number; tools: string[]; params: Param[]; portable: boolean; uses: number; lastRunAt: string | null; updatedAt: string };
type StepOut = { step: number; tool: string; status: 'done' | 'failed' | 'skipped' | 'ready' | 'unresolved'; error?: string; reason?: string; note?: string; created?: number };
type RunOut = { completed: boolean; dryRun: boolean; done: number; steps: StepOut[]; stoppedAt?: number; note: string };
type Entry = { seq: number; at: string; tool: string; action?: string; summary?: string; undone?: boolean; created: number; portable: boolean };

const call = <T,>(args: Record<string, unknown>) => api<T>('/finishing', { json: { tool: 'recipes', ...args } });
const TOOL_LABEL: Record<string, string> = {
  timeline_add_text: 'Texto', timeline_set_keyframe: 'Keyframe', timeline_apply_keyframes: 'Keyframes', timeline_set_motion: 'Movimento', timeline_set_transform: 'Transformação',
  timeline_set_clip_properties: 'Propriedades', timeline_apply_operations: 'Operações', timeline_add_transition: 'Transição', timeline_set_transition: 'Transição', graphics_add: 'Gráfico',
  color_grade: 'Cor', stabilize: 'Estabilização', audio_treatment: 'Áudio', audio_balance: 'Mixagem', sound_library_place: 'Som', sound_design: 'Som', captions_generate: 'Legendas',
  timeline_style_captions: 'Estilo de legenda', motion_create_composition: 'Composição', motion_attach_to_timeline: 'Composição', creative_composition: 'Composição', timeline_delete_clips: 'Remover'
};
const label = (t: string) => TOOL_LABEL[t] || t.replace(/^timeline_|^media_/, '').replace(/_/g, ' ');
const when = (iso: string) => { try { return new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };

export function RecipesButton() {
  const [open, setOpen] = useState(false);
  return <>
    <IconButton icon="checklist" label="Receitas" tooltip="Receitas: repetir passos em outro projeto" onClick={() => setOpen(true)} />
    {open && <RecipesDialog open={open} onOpenChange={setOpen} />}
  </>;
}

export function RecipesDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [tab, setTab] = useState<'library' | 'save'>('library');
  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Receitas" width={640}>
      <div className="cs-recipes">
        <SegmentedTabs label="Receitas" value={tab} onChange={setTab} items={[{ value: 'library', label: 'Biblioteca' }, { value: 'save', label: 'Salvar deste projeto' }]} />
        {tab === 'library' ? <Library /> : <SaveFromJournal onSaved={() => setTab('library')} />}
      </div>
    </Modal>
  );
}

function Library() {
  const [list, setList] = useState<Recipe[] | null>(null);
  const [q, setQ] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const load = async () => { try { const r = await call<{ recipes: Recipe[] }>({ action: 'list', limit: 300 }); setList(r.recipes); } catch (err: any) { toast(err?.message || 'Não consegui ler as receitas', true); setList([]); } };
  useEffect(() => { void load(); }, []);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (list || []).filter(r => !s || `${r.name} ${r.description} ${r.tags.join(' ')} ${r.folder || ''}`.toLowerCase().includes(s));
  }, [list, q]);
  const onImport = async (f?: File) => {
    if (!f) return;
    try { const text = await f.text(); const r = await call<{ recipe: Recipe }>({ action: 'import', document: text }); toast(`Receita importada: ${r.recipe.name}`); await load(); }
    catch (err: any) { toast(err?.message || 'Arquivo de receita inválido', true); }
    finally { if (file.current) file.current.value = ''; }
  };
  return (
    <div className="cs-recipes__lib">
      <div className="cs-recipes__bar">
        <Input icon="search" placeholder="Buscar" value={q} onChange={e => setQ(e.target.value)} aria-label="Buscar receitas" />
        <input ref={file} type="file" accept=".json,application/json" hidden onChange={e => void onImport(e.target.files?.[0])} />
        <Button size="sm" variant="ghost" icon="upload" onClick={() => file.current?.click()}>Importar</Button>
      </div>
      {list === null ? <div className="cs-recipes__empty"><Spinner /></div>
        : !shown.length ? <EmptyState icon="checklist" title={list.length ? 'Nada com esse nome' : 'Nenhuma receita'}>{list.length ? null : 'Salve os passos de um projeto ou peça ao agente.'}</EmptyState>
          : <ul className="cs-recipes__list">{shown.map(r => <RecipeRow key={r.id} r={r} open={openId === r.id} onToggle={() => setOpenId(openId === r.id ? null : r.id)} onChanged={load} />)}</ul>}
    </div>
  );
}

function RecipeRow({ r, open, onToggle, onChanged }: { r: Recipe; open: boolean; onToggle: () => void; onChanged: () => void }) {
  const [params, setParams] = useState<Record<string, string>>(() => Object.fromEntries(r.params.map(p => [p.name, p.default !== undefined ? String(p.default) : ''])));
  const [busy, setBusy] = useState<'' | 'dry' | 'run'>('');
  const [out, setOut] = useState<RunOut | null>(null);
  const pid = state.projectId;
  const values = () => Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '').map(([k, v]) => [k, /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v]));
  const missing = r.params.filter(p => p.required && !params[p.name]?.trim()).length;
  const exec = async (dryRun: boolean, startAt?: number) => {
    if (!pid) return;
    setBusy(dryRun ? 'dry' : 'run');
    try {
      const res = await call<RunOut>({ action: 'run', recipeId: r.id, projectId: pid, dryRun, params: values(), ...(startAt ? { startAt } : {}) });
      setOut(res);
      if (!dryRun) { await reloadTimeline(); toast(res.note); onChanged(); }
    } catch (err: any) { toast(err?.message || 'Não consegui executar', true); }
    finally { setBusy(''); }
  };
  const duplicate = () => void call({ action: 'duplicate', recipeId: r.id }).then(onChanged);
  const exportIt = () => { if (pid) void call<{ file: string }>({ action: 'export', recipeId: r.id, projectId: pid }).then(x => toast(`Exportada em exports/recipes: ${String(x.file).split(/[\\/]/).pop()}`)); };
  const remove = () => void confirmDialog({ title: 'Apagar receita?', message: `"${r.name}" sai da biblioteca.`, confirmLabel: 'Apagar', tone: 'danger' }).then(ok => { if (ok) void call({ action: 'delete', recipeId: r.id }).then(onChanged); });
  return (
    <li className={`cs-recipe${open ? ' is-open' : ''}`}>
      <button type="button" className="cs-recipe__head" aria-expanded={open} onClick={onToggle}>
        <span className="cs-recipe__name">{r.name}</span>
        <span className="cs-recipe__meta">{r.stepCount} passo{r.stepCount === 1 ? '' : 's'}{r.uses ? ` · ${r.uses}×` : ''}</span>
        {!r.portable && <Badge tone="warn" title="Algum passo aponta para clipes do projeto de origem e fica de fora em outros projetos">parcial</Badge>}
        {r.folder && <Badge>{r.folder}</Badge>}
      </button>
      {open && (
        <div className="cs-recipe__body">
          {r.description && <p className="cs-recipe__desc">{r.description}</p>}
          <div className="cs-recipe__tools">{r.tools.map(t => <span key={t} className="cs-recipe__tool">{label(t)}</span>)}</div>
          {r.params.length > 0 && <div className="cs-recipe__params">
            {r.params.map(p => <label key={p.name} className="cs-recipe__param"><span>{p.description || p.name}</span>
              <Input value={params[p.name] ?? ''} placeholder={p.required ? 'obrigatório' : ''} onChange={e => setParams({ ...params, [p.name]: e.target.value })} aria-label={p.description || p.name} /></label>)}
          </div>}
          {out && <ol className="cs-recipe__steps">{out.steps.map(s => (
            <li key={s.step} className={`is-${s.status}`}><span className="cs-recipe__dot" /><b>{label(s.tool)}</b><span>{s.error || s.reason || s.note || (s.status === 'ready' ? 'pronto' : '')}</span></li>
          ))}</ol>}
          <div className="cs-recipe__actions">
            <IconButton icon="copy" size="sm" label="Duplicar" onClick={duplicate} />
            {pid && <IconButton icon="export" size="sm" label="Exportar arquivo para o projeto" onClick={exportIt} />}
            <IconButton icon="trash" size="sm" label="Apagar" onClick={remove} />
            {out?.stoppedAt && !out.dryRun && <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => void exec(false, out.stoppedAt)}>Retomar do passo {out.stoppedAt}</Button>}
            <span className="cs-recipe__sp" />
            <Button size="sm" variant="ghost" disabled={!pid || Boolean(busy)} onClick={() => void exec(true)}>{busy === 'dry' ? <><Spinner /> Simulando</> : 'Simular'}</Button>
            <Button size="sm" variant="primary" disabled={!pid || Boolean(busy) || missing > 0} onClick={() => void exec(false)}>{busy === 'run' ? <><Spinner /> Aplicando</> : 'Aplicar neste projeto'}</Button>
          </div>
        </div>
      )}
    </li>
  );
}

function SaveFromJournal({ onSaved }: { onSaved: () => void }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const pid = state.projectId;
  useEffect(() => {
    if (!pid) { setEntries([]); return; }
    call<{ entries: Entry[] }>({ action: 'journal', projectId: pid, limit: 80 }).then(r => {
      const list = (r.entries || []).slice().reverse(); setEntries(list);
      setPicked(new Set(list.filter(e => !e.undone).slice(-12).map(e => e.seq)));
    }).catch(() => setEntries([]));
    setName(`Receita de ${state.project?.title || 'projeto'}`);
  }, [pid]);
  const save = async () => {
    if (!pid || !picked.size) return;
    setBusy(true);
    try {
      const r = await call<{ recipe: Recipe; portability: { portable: boolean } }>({ action: 'capture', projectId: pid, seqs: [...picked].sort((a, b) => a - b), name: name.trim() || undefined });
      toast(r.portability.portable ? `Receita salva: ${r.recipe.name}` : `Receita salva: ${r.recipe.name} (parte dos passos só vale neste projeto)`);
      onSaved();
    } catch (err: any) { toast(err?.message || 'Não consegui salvar', true); }
    finally { setBusy(false); }
  };
  if (entries === null) return <div className="cs-recipes__empty"><Spinner /></div>;
  if (!entries.length) return <EmptyState icon="history" title="Nada registrado ainda">As edições feitas pelo agente e pelas ferramentas deste projeto aparecem aqui.</EmptyState>;
  const toggle = (seq: number) => { const n = new Set(picked); if (n.has(seq)) n.delete(seq); else n.add(seq); setPicked(n); };
  return (
    <div className="cs-recipes__save">
      <ul className="cs-recipes__journal">
        {entries.map(e => (
          <li key={e.seq} className={e.undone ? 'is-undone' : ''}>
            <label>
              <input type="checkbox" checked={picked.has(e.seq)} disabled={e.undone} onChange={() => toggle(e.seq)} />
              <b>{label(e.tool)}{e.action ? ` · ${e.action}` : ''}</b>
              <span>{e.undone ? 'desfeito' : e.summary || (e.created ? `${e.created} clipe(s) criado(s)` : '')}</span>
              {!e.portable && !e.undone && <Badge tone="warn" title="Aponta para um clipe específico deste projeto">local</Badge>}
              <time>{when(e.at)}</time>
            </label>
          </li>
        ))}
      </ul>
      <div className="cs-recipes__bar">
        <Input value={name} onChange={e => setName(e.target.value)} aria-label="Nome da receita" placeholder="Nome da receita" />
        <Button size="sm" variant="primary" disabled={busy || !picked.size} onClick={() => void save()}>{busy ? <><Spinner /> Salvando</> : `Salvar ${picked.size} passo${picked.size === 1 ? '' : 's'}`}</Button>
      </div>
    </div>
  );
}
