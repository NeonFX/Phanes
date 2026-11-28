// Inspetor sem seleção: a marca do projeto (kit aplicado, atualizar quando o kit mudou) e o modelo
// (salvar como modelo; num projeto de modelo ainda vazio, pôr a gravação no espaço).
import { useEffect, useState } from 'react';
import { Section, Button, IconButton, AsyncButton, Select } from '../../ds/components';
import { state, api, toast, reloadTimeline, flushDebounced, whenIdle } from 'legacy:store';
import { openSaveTemplateDialog } from 'legacy:brand';
import { Row, Note } from './controls';

type Kit = { id: string; name: string; updatedAt?: string; isDefault?: boolean; logoUrl?: string | null };

export function BrandSection({ revision }: { revision: string }) {
  const tl = state.timeline!;
  const brand = tl.brand || null;
  const tpl = tl.template && !tl.template.filled ? tl.template : null;
  const [kits, setKits] = useState<Kit[] | null>(null);
  const [fillMedia, setFillMedia] = useState('');
  useEffect(() => {
    let alive = true;
    api<{ kits?: Kit[] }>('/brand/kits').then(r => { if (alive) setKits(r.kits || []); }).catch(() => { if (alive) setKits([]); });
    return () => { alive = false; };
  }, [revision]);

  const current = brand?.kitId || '';
  const kit = kits?.find(k => k.id === current) || null;
  const stale = Boolean(kit && brand?.at && kit.updatedAt && kit.updatedAt > brand.at);
  const apply = async (kitId: string) => {
    if (!state.projectId) return;
    try {
      await api(`/projects/${encodeURIComponent(state.projectId)}/brand`, { json: { kitId: kitId || null, expectedRevision: state.timeline!.revision } });
      await reloadTimeline(true);
      const k = kits?.find(x => x.id === kitId);
      toast(k ? `Marca “${k.name}” aplicada` : 'Marca removida');
    } catch (err) { toast((err as Error).message, true); }
  };
  const recordings = state.medias.filter(m => m.kind === 'video' || m.kind === 'audio');
  const fill = async () => {
    const name = fillMedia || recordings[0]?.name;
    if (!state.projectId || !name) return;
    try {
      await api(`/projects/${encodeURIComponent(state.projectId)}/template/fill`, { json: { mediaNames: [name], expectedRevision: state.timeline!.revision } });
      await reloadTimeline(true); toast('Gravação no espaço do modelo');
    } catch (err) { toast((err as Error).message, true); }
  };
  const goKits = async () => { try { flushDebounced(); } catch { /* nada pendente */ } await whenIdle().catch(() => {}); location.hash = '#/brand'; };

  return (
    <Section id="insp-brand" title="Marca e modelo">
      {kits && !kits.length && !brand ? (
        <div className="cs-brand-empty"><Note>Nenhum kit de marca.</Note><Button size="sm" variant="ghost" icon="plus" onClick={goKits}>Criar kit</Button></div>
      ) : (
        <Row label="Marca">
          <div className="cs-brand-row">
            <Select aria-label="Kit de marca" value={current} disabled={!kits}
              onChange={e => void apply(e.target.value)}
              options={[{ value: '', label: 'Sem marca' }, ...(brand && !kit && current ? [{ value: current, label: brand.name || 'Marca' }] : []), ...(kits || []).map(k => ({ value: k.id, label: k.name }))]} />
            <IconButton size="sm" icon="edit" label="Editar kits de marca" tooltip="Editar kits de marca" onClick={goKits} />
          </div>
        </Row>
      )}
      {stale && kit && (
        <div className="cs-brand-stale"><Note>O kit mudou desde que foi aplicado.</Note><AsyncButton size="sm" variant="primary" onRun={() => apply(kit.id)}>Atualizar</AsyncButton></div>
      )}
      {tpl && (
        <div className="cs-brand-slot">
          <Note>Falta a gravação no espaço de “{tpl.name}”.</Note>
          {recordings.length ? (
            <div className="cs-brand-row">
              <Select aria-label="Gravação" value={fillMedia || recordings[0].name} onChange={e => setFillMedia(e.target.value)}
                options={recordings.map(m => ({ value: m.name, label: String(m.name).replace(/^m-[0-9a-f]{6,}_/i, '') }))} />
              <AsyncButton size="sm" variant="primary" onRun={fill}>Pôr no espaço</AsyncButton>
            </div>
          ) : <Note>Importe a gravação na biblioteca.</Note>}
        </div>
      )}
      <Button size="sm" variant="ghost" icon="layers" disabled={!tl.clips.length}
        onClick={() => state.projectId && openSaveTemplateDialog({ projectId: state.projectId, title: state.project?.title || '' })}>
        Salvar como modelo…
      </Button>
    </Section>
  );
}
