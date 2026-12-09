// Seletor moderno de fontes com busca instantânea, seção "Fontes do Phanes e Marca" e prévia tipográfica real.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../ds/Icon';
import { Popover } from '../../ds/overlays';
import { state } from 'legacy:store';
import { loadBrandFonts } from 'legacy:brand';

const BUNDLED_FAMILIES = ['Inter', 'EB Garamond', 'JetBrains Mono'];
const norm = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export function FontPicker({
  value,
  onChange,
  disabled,
  mixed
}: {
  value: string;
  onChange: (family: string) => void;
  disabled?: boolean;
  mixed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [brandFamilies, setBrandFamilies] = useState<string[]>([]);
  const [activeIdx, setActiveIdx] = useState(-1);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    void loadBrandFonts().then(list => {
      if (!alive || !Array.isArray(list)) return;
      setBrandFamilies([...new Set(list.map(f => f.family).filter(Boolean))]);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIdx(-1);
      return;
    }
    const raf = requestAnimationFrame(() => {
      searchRef.current?.focus();
      const sel = listRef.current?.querySelector('.cs-fontpick__item.is-selected') as HTMLElement | null;
      sel?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const { featured, system, flat } = useMemo(() => {
    const kit = (state.timeline?.brand as any)?.fonts;
    const kitNames = [kit?.heading, kit?.body, kit?.title, kit?.caption].filter((x): x is string => typeof x === 'string' && Boolean(x));
    const featuredSet = new Set<string>([...kitNames, ...brandFamilies, ...BUNDLED_FAMILIES]);
    const all = [...new Set([value, ...featuredSet, ...(state.fonts || [])].filter(Boolean))];
    const q = norm(query.trim());
    const matches = (f: string) => !q || norm(f).includes(q);
    const feat = [...featuredSet].filter(matches);
    const sys = all.filter(f => !featuredSet.has(f) && matches(f)).sort((a, b) => a.localeCompare(b, 'pt-BR'));
    return { featured: feat, system: sys, flat: [...feat, ...sys] };
  }, [value, brandFamilies, query]);

  const pick = (family: string) => {
    onChange(family);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx(i => (flat.length ? (i + 1) % flat.length : -1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx(i => (flat.length ? (i <= 0 ? flat.length - 1 : i - 1) : -1));
    } else if (e.key === 'Enter' && flat.length) {
      e.preventDefault();
      pick(flat[activeIdx >= 0 && activeIdx < flat.length ? activeIdx : 0]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };

  const label = mixed ? '— Misto —' : (value || 'Escolher fonte');
  const trigger = (
    <button
      type="button"
      className={`cs-fontpick__trigger${mixed ? ' is-mixed' : ''}`}
      disabled={disabled}
      aria-label="Fonte"
      aria-haspopup="listbox"
      aria-expanded={open}
      title={mixed ? 'Fontes diferentes entre os clipes selecionados' : label}
    >
      <span className="cs-fontpick__val" style={!mixed && value ? { fontFamily: `"${value}", var(--cs-font)` } : undefined}>{label}</span>
      <Icon name="chevron" size={12} className="cs-fontpick__chev" />
    </button>
  );

  const renderGroup = (title: string, items: string[], startIndex: number) => {
    if (!items.length) return null;
    return (
      <div className="cs-fontpick__group" role="group" aria-label={title}>
        <div className="cs-fontpick__head">{title}</div>
        {items.map((f, idx) => {
          const globalIdx = startIndex + idx;
          const selected = !mixed && value === f;
          const active = globalIdx === activeIdx;
          return (
            <button
              key={f}
              type="button"
              role="option"
              aria-selected={selected}
              className={`cs-fontpick__item${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
              onClick={() => pick(f)}
              onMouseEnter={() => setActiveIdx(globalIdx)}
            >
              <span className="cs-fontpick__name" style={{ fontFamily: `"${f}", sans-serif` }}>{f}</span>
              <span className="cs-fontpick__sample" style={{ fontFamily: `"${f}", sans-serif` }} aria-hidden="true">Aa</span>
              {selected && <Icon name="check" size={12} className="cs-fontpick__check" />}
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <Popover open={open} onOpenChange={o => { if (!disabled) setOpen(o); }} width={264} align="end" trigger={trigger}>
      <div className="cs-fontpick" onKeyDown={onKeyDown}>
        <div className="cs-fontpick__search">
          <Icon name="search" size={13} className="cs-fontpick__sicon" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder="Buscar fonte…"
            aria-label="Buscar fonte"
            onChange={e => { setQuery(e.target.value); setActiveIdx(0); }}
          />
        </div>
        <div className="cs-fontpick__list" ref={listRef} role="listbox" aria-label="Fontes disponíveis">
          {renderGroup('Fontes do Phanes e Marca', featured, 0)}
          {renderGroup('Fontes do sistema', system, featured.length)}
          {!flat.length && <div className="cs-fontpick__empty">Nenhuma fonte encontrada</div>}
        </div>
      </div>
    </Popover>
  );
}
