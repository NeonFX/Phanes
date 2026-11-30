// Abas do Inspetor: em vez de uma rolagem com todas as seções do clipe, cada aba mostra um assunto
// (o clipe em si, áudio, velocidade, animação, cor, efeitos). A busca atravessa as abas: digitar
// "opacidade" ou "fade" mostra só as seções que tratam disso, já abertas.
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { ForceOpen, IconButton, Tooltip } from '../../ds/components';
import { Icon } from '../../ds/Icon';
import { subscribe } from 'legacy:store';

export type TabId = 'main' | 'audio' | 'speed' | 'anim' | 'color' | 'fx';
/** Uma seção do inspetor: a aba onde mora e as palavras pelas quais a busca a encontra. */
export interface Entry { tab: TabId; words: string; node: ReactNode }

const ORDER: TabId[] = ['main', 'audio', 'speed', 'anim', 'color', 'fx'];
const TAB: Record<Exclude<TabId, 'main'>, { label: string; icon: string }> = {
  audio: { label: 'Áudio', icon: 'vol' },
  speed: { label: 'Velocidade', icon: 'clock' },
  anim: { label: 'Animação', icon: 'keyframe' },
  color: { label: 'Cor', icon: 'palette' },
  fx: { label: 'Efeitos', icon: 'effects' }
};
const MAIN: Record<string, { label: string; icon: string }> = {
  video: { label: 'Vídeo', icon: 'film' }, image: { label: 'Imagem', icon: 'image' }, text: { label: 'Texto', icon: 'text' },
  caption: { label: 'Legenda', icon: 'captions' }, audio: { label: 'Áudio', icon: 'vol' }, music: { label: 'Música', icon: 'audio' },
  graphic: { label: 'Gráfico', icon: 'shapes' }, motion: { label: 'Cena', icon: 'motion' }, adjustment: { label: 'Ajuste', icon: 'layers' }
};

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
// a aba aberta vale por tipo de clipe enquanto o editor está aberto: trocar entre dois vídeos mantém "Cor"
const remembered = new Map<string, TabId>();

export function TabbedSections({ kind, entries }: { kind: string; entries: Array<Entry | null | false | undefined> }) {
  const list = entries.filter((e): e is Entry => Boolean(e && e.node));
  const tabs = ORDER.filter(t => list.some(e => e.tab === t));
  const [, bump] = useState(0);
  const [query, setQuery] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const wanted = remembered.get(kind);
  const active = wanted && tabs.includes(wanted) ? wanted : tabs[0];
  const pick = (t: TabId) => { remembered.set(kind, t); bump(n => n + 1); };

  // editar o texto pelo monitor ou pela timeline leva à aba onde o campo de texto está
  useEffect(() => subscribe('focus-text', () => { remembered.set(kind, 'main'); setQuery(null); bump(n => n + 1); }), [kind]);
  useEffect(() => { if (query !== null) input.current?.focus(); }, [query !== null]);

  // trocar de aba (ou buscar) começa do topo do painel
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { const sc = panel.current?.closest('.cs-inspector__body'); if (sc) sc.scrollTop = 0; }, [active, query !== null]);

  const q = norm(query || '');
  const found = q ? list.filter(e => norm(e.words).includes(q)) : null;
  const meta = (t: TabId) => (t === 'main' ? MAIN[kind] || MAIN.video : TAB[t]);
  const shown = found || list.filter(e => e.tab === active);

  return <>
    {(tabs.length > 1 || query !== null) && (
      <div className="cs-insp-tabs">
        {query === null ? <>
          <div className="cs-insp-tabs__list" role="tablist" aria-label="Assuntos do clipe">
            {tabs.map(t => {
              const m = meta(t), on = t === active;
              const btn = (
                <button key={t} type="button" role="tab" aria-selected={on} aria-label={m.label} className={on ? 'is-active' : undefined} onClick={() => pick(t)}>
                  <Icon name={m.icon} size={14} />{on && <span>{m.label}</span>}
                </button>
              );
              return on ? btn : <Tooltip key={t} content={m.label}>{btn}</Tooltip>;
            })}
          </div>
          <IconButton icon="search" size="sm" label="Buscar um ajuste" onClick={() => setQuery('')} />
        </> : <>
          <span className="cs-insp-tabs__search">
            <Icon name="search" size={13} />
            <input ref={input} value={query} placeholder="Buscar ajuste" aria-label="Buscar um ajuste do clipe" spellCheck={false}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setQuery(null); } }} />
          </span>
          <IconButton icon="x" size="sm" label="Fechar a busca" onClick={() => setQuery(null)} />
        </>}
      </div>
    )}
    <ForceOpen.Provider value={Boolean(found)}>
      {/* a chave por aba remonta as seções ao trocar: cada aba começa do topo, sem estado da anterior */}
      <div key={found ? 'search' : active} ref={panel} className="cs-insp-tabs__panel" role="tabpanel">
        {shown.map((e, i) => <Fragment key={`${e.tab}-${i}`}>{e.node}</Fragment>)}
        {found && !found.length && <p className="cs-insp-tabs__none">Nenhum ajuste com esse nome neste clipe.</p>}
      </div>
    </ForceOpen.Provider>
  </>;
}
