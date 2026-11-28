// Marca: kits de marca (logo, cores, fontes, estilo de legenda e de títulos) e os modelos salvos do usuário
// ("Salvar como modelo"). A página mora na casa; os diálogos de salvar modelo e de novo episódio abrem de qualquer
// lugar (cartão do projeto, inspetor do editor). Fontes enviadas viram @font-face para a prévia do editor.
import { h, put, toast, api, apiUrl, fmtDur, cleanUiErrorMessage } from './store.js';
import { openModal, openMenu, hint, iconEl } from './ui.js';
import { openConfirmModal, openTextInputModal, resolveApiMediaUrl } from './home.js';
import { PLACE_KEY } from './shell.js';

const fail = err => toast(cleanUiErrorMessage(err), true);
const btn = (label, onclick, { cls = '', ic = null, title = null, disabled = false } = {}) =>
  h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, title, disabled, onclick }, ic ? iconEl(ic, 14) : null, label ? h('span', {}, label) : null);
const seg = (items, current, onPick, cls = '') => h('div', { class: `seg${cls ? ` ${cls}` : ''}`, role: 'group' }, items.map(([value, label, title]) =>
  h('button', { type: 'button', class: `seg-btn${current === value ? ' on' : ''}`, title: title || null, 'aria-pressed': String(current === value), onclick: () => onPick(value) }, label)));
const field = (label, ...control) => h('div', { class: 'pn-field' }, h('span', {}, label), ...control);
const toggle = (label, checked, onChange) => h('label', { class: 'bk-toggle' }, h('input', { type: 'checkbox', checked, onchange: e => onChange(e.target.checked) }), h('span', {}, label));

const BUNDLED = ['Inter', 'EB Garamond', 'JetBrains Mono'];
const COLORS = [['primary', 'Principal'], ['secondary', 'Secundária'], ['text', 'Texto'], ['background', 'Fundo']];
const CORNERS = [['top-left', '↖', 'Em cima, à esquerda'], ['top-right', '↗', 'Em cima, à direita'], ['bottom-left', '↙', 'Embaixo, à esquerda'], ['bottom-right', '↘', 'Embaixo, à direita']];
// posição da legenda (fração da altura a partir do centro), como na exportação: embaixo fica a do preset
const CAP_Y = { bottom: 0.36, middle: 0.16, top: -0.3 };
const SAMPLE = ['isso', 'muda', 'tudo', 'no', 'seu', 'vídeo'];

/* ══════════════ Fontes enviadas ══════════════ */

let fontStyle = null, fontCache = null, familiesCache = null;
const FONT_FMT = { ttf: 'truetype', otf: 'opentype', woff: 'woff', woff2: 'woff2' };

/** Fontes enviadas pelo usuário: viram @font-face (a prévia e o canvas do editor usam a mesma família da exportação). */
export async function loadBrandFonts(force = false) {
  if (fontCache && !force) return fontCache;
  let fonts = [];
  try { fonts = (await api('/brand/fonts')).fonts || []; } catch { return fontCache || []; }
  if (!fontStyle) { fontStyle = document.createElement('style'); fontStyle.id = 'cs-brand-fonts'; document.head.append(fontStyle); }
  fontStyle.textContent = fonts.map(f => {
    const ext = String(f.file).split('.').pop().toLowerCase();
    return `@font-face { font-family: ${JSON.stringify(f.family)}; src: url(${JSON.stringify(apiUrl(`/brand/fonts/${encodeURIComponent(f.file)}`))}) format('${FONT_FMT[ext] || 'truetype'}'); font-display: swap; }`;
  }).join('\n');
  await Promise.all(fonts.map(f => document.fonts?.load(`32px ${JSON.stringify(f.family)}`).catch(() => {})));
  fontCache = fonts;
  return fonts;
}

async function systemFamilies() {
  if (!familiesCache) { try { familiesCache = (await api('/editor/fonts')).families || []; } catch { familiesCache = []; } }
  return familiesCache;
}

async function uploadFont(file) {
  const res = await fetch(apiUrl(`/brand/fonts?name=${encodeURIComponent(file.name)}`), { method: 'POST', body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Não foi possível enviar a fonte.');
  familiesCache = null;
  await loadBrandFonts(true);
  return data;
}

/* ══════════════ Prévia do kit ══════════════ */

/** Quadro de exemplo com a marca: lower-third, legenda com a palavra falada e o logo no canto, na escala da exportação. */
function kitPreview(kit, ratio = '16:9') {
  const [W, H] = ratio === '9:16' ? [1080, 1920] : [1920, 1080];
  const c = kit.colors, cap = kit.captions, lp = kit.logoPlacement;
  const capFont = cap.fontFamily || kit.fonts.body, titleFont = kit.titles.fontFamily || kit.fonts.heading;
  const stage = h('div', { class: `bk-stage${ratio === '9:16' ? ' tall' : ''}`, role: 'img', 'aria-label': `Prévia da marca ${kit.name}` });
  stage.style.setProperty('--bk-bg', c.background);
  stage.style.setProperty('--bk-primary', c.primary);
  stage.style.setProperty('--bk-secondary', c.secondary);
  stage.style.setProperty('--bk-u', `calc(100cqw / ${W})`);
  const words = SAMPLE.map((w, i) => h('span', { style: i === 2 ? { color: cap.activeColor } : null }, cap.uppercase ? w.toUpperCase() : w));
  const capEl = h('div', { class: `bk-cap ${cap.preset === 'highlight' ? 'hl' : ''}`, style: { top: `${(0.5 + CAP_Y[cap.position || 'bottom']) * 100}%`, fontFamily: `${JSON.stringify(capFont)}, Inter, sans-serif`, color: cap.color } },
    h('span', { class: 'bk-cap-in', style: cap.preset === 'highlight' ? { background: hexA(c.background, 0.82) } : null }, ...words.flatMap((w, i) => (i ? [' ', w] : [w]))));
  const lt = h('div', { class: 'bk-lt', style: { top: cap.position === 'bottom' ? '60%' : '83%', fontFamily: `${JSON.stringify(titleFont)}, Inter, sans-serif`, background: hexA(c.background, 0.86), borderLeftColor: c.primary } },
    h('b', { style: { color: kit.titles.color } }, 'Ana Souza'), h('span', {}, 'Fundadora'));
  stage.append(h('i', { class: 'bk-scene', 'aria-hidden': 'true' }), lt, capEl);
  if (kit.logoUrl && kit.logoOnVideos !== false) {
    const m = lp.margin * Math.min(W, H);
    const pos = { width: `${lp.size * 100}%`, opacity: String(lp.opacity) };
    pos[lp.corner.startsWith('top') ? 'top' : 'bottom'] = `${(m / H) * 100}%`;
    pos[lp.corner.endsWith('left') ? 'left' : 'right'] = `${(m / W) * 100}%`;
    stage.append(h('img', { class: 'bk-logo', src: resolveApiMediaUrl(kit.logoUrl), alt: '', draggable: false, style: pos }));
  }
  return stage;
}

function hexA(hex, a) {
  const n = parseInt(String(hex || '#000000').slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Miniatura do kit na lista: logo (ou monograma) e as quatro cores. */
function kitBadge(kit) {
  const mark = kit.logoUrl
    ? h('span', { class: 'bk-mark' }, h('img', { src: resolveApiMediaUrl(kit.logoUrl), alt: '', draggable: false }))
    : h('span', { class: 'bk-mark mono', style: { background: kit.colors.primary, color: kit.colors.background, fontFamily: `${JSON.stringify(kit.fonts.heading)}, Inter, sans-serif` } }, (kit.name || 'M').trim().charAt(0).toUpperCase());
  return mark;
}
const dots = kit => h('span', { class: 'bk-dots', 'aria-hidden': 'true' }, COLORS.map(([k]) => h('i', { style: { background: kit.colors[k] } })));

/* ══════════════ Página Marca ══════════════ */

export function brandPage({ openEditor }) {
  let kits = [], templates = [], selId = null, loaded = false, loadError = null, ratio = '16:9';
  let uploaded = [], families = [];
  let pending = {}, saveTimer = null, saving = false, saveState = '';

  const listHost = h('div', { class: 'bk-list', role: 'listbox', 'aria-label': 'Kits de marca' });
  const editHost = h('div', { class: 'bk-edit' });
  const kitsHost = h('div', { class: 'bk' }, listHost, editHost);
  const tplHost = h('div', { class: 'bk-tpls' });
  const logoIn = h('input', { type: 'file', hidden: true, accept: 'image/png,image/jpeg,image/webp,image/svg+xml', onchange: e => { const f = e.target.files[0]; e.target.value = ''; if (f) setLogo(f); } });
  const fontIn = h('input', { type: 'file', hidden: true, accept: '.ttf,.otf,.woff,.woff2', onchange: async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    try { const r = await uploadFont(f); uploaded = fontCache || []; families = await systemFamilies(); toast(`Fonte “${r.family}” pronta`); renderEdit(); }
    catch (err) { fail(err); }
  } });

  const sel = () => kits.find(k => k.id === selId) || null;

  async function createKit() {
    try {
      const n = kits.length + 1;
      const kit = await api('/brand/kits', { json: { name: n > 1 ? `Marca ${n}` : 'Minha marca' } });
      kits.push(kit); selId = kit.id;
      if (kit.isDefault) for (const k of kits) k.isDefault = k.id === kit.id;
      render();
      requestAnimationFrame(() => editHost.querySelector('.bk-name')?.select());
    } catch (err) { fail(err); }
  }

  /** Muda o kit na tela já; grava em lote (meio segundo depois da última mudança). */
  function change(patch, { rerender = false } = {}) {
    const kit = sel(); if (!kit) return;
    // como no servidor: palavra falada acompanha a principal, legenda e títulos acompanham o texto (se não foram trocadas)
    const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
    const follow = [['primary', 'captions', 'activeColor', 'Palavra falada'], ['text', 'captions', 'color', 'Texto'], ['text', 'titles', 'color', null]];
    for (const [base, group, key, label] of follow) {
      const next = patch.colors?.[base];
      if (!next || !same(kit[group]?.[key], kit.colors[base])) continue;
      kit[group] = { ...kit[group], [key]: next };
      if (label) { const inp = editHost.querySelector(`.bk-cap-colors input[aria-label="${label}"]`); if (inp) inp.value = next; }
    }
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) { kit[k] = { ...kit[k], ...v }; pending[k] = { ...pending[k], ...v }; }
      else { kit[k] = v; pending[k] = v; }
    }
    if (rerender) renderEdit(); else paintPreview();
    renderList();
    setSave('Salvando…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 450);
  }
  async function flush() {
    const kit = sel();
    if (!kit || saving || !Object.keys(pending).length) return;
    const body = pending; pending = {}; saving = true;
    try {
      const saved = await api(`/brand/kits/${encodeURIComponent(kit.id)}`, { method: 'PATCH', json: body });
      const i = kits.findIndex(k => k.id === saved.id);
      // o que mudou durante o envio continua valendo na tela
      if (i >= 0) kits[i] = { ...saved, ...Object.fromEntries(Object.entries(pending).map(([k, v]) => [k, typeof v === 'object' && v ? { ...saved[k], ...v } : v])) };
      if ('isDefault' in body) for (const k of kits) k.isDefault = saved.isDefault ? k.id === saved.id : (k.id === saved.id ? false : k.isDefault);
      setSave('Salvo');
      renderList();
    } catch (err) { setSave(''); fail(err); }
    saving = false;
    if (Object.keys(pending).length) flush();
  }
  const statusEl = h('span', { class: 'bk-save', role: 'status' });
  const setSave = t => { saveState = t; statusEl.textContent = t; };

  async function setLogo(file) {
    const kit = sel(); if (!kit) return;
    setSave('Enviando logo…');
    try {
      const res = await fetch(apiUrl(`/brand/kits/${encodeURIComponent(kit.id)}/logo`), { method: 'POST', body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Não foi possível enviar o logo.');
      Object.assign(kit, { logo: data.logo, logoUrl: data.logoUrl });
      setSave('Salvo'); render();
    } catch (err) { setSave(''); fail(err); }
  }
  async function clearLogo() {
    const kit = sel(); if (!kit) return;
    try { const data = await api(`/brand/kits/${encodeURIComponent(kit.id)}/logo`, { method: 'DELETE' }); Object.assign(kit, { logo: null, logoUrl: data.logoUrl || null }); render(); }
    catch (err) { fail(err); }
  }
  function removeKit() {
    const kit = sel(); if (!kit) return;
    openConfirmModal({
      title: `Excluir o kit “${kit.name}”?`, message: 'Projetos que já usam a marca continuam como estão.', danger: true, confirmLabel: 'Excluir',
      onConfirm: async () => {
        const r = await api(`/brand/kits/${encodeURIComponent(kit.id)}`, { method: 'DELETE' });
        kits = kits.filter(k => k.id !== kit.id);
        for (const k of kits) k.isDefault = k.id === r.defaultId;
        selId = kits[0]?.id || null; render();
      }
    });
  }

  const fontSelect = (value, onPick, label) => {
    const up = uploaded.map(f => f.family);
    const sys = families.filter(f => !up.includes(f) && !BUNDLED.includes(f));
    const known = new Set([...up, ...BUNDLED, ...sys]);
    const opt = f => h('option', { value: f, selected: f === value }, f);
    return h('select', { class: 'field', 'aria-label': label, style: { fontFamily: `${JSON.stringify(value)}, Inter, sans-serif` }, onchange: e => onPick(e.target.value) },
      !known.has(value) ? opt(value) : null,
      up.length ? h('optgroup', { label: 'Enviadas' }, up.map(opt)) : null,
      h('optgroup', { label: 'Do Phanes' }, BUNDLED.map(opt)),
      sys.length ? h('optgroup', { label: 'Do sistema' }, sys.map(opt)) : null);
  };
  const colorIn = (value, onPick, label) => h('label', { class: 'bk-color', title: label },
    h('input', { type: 'color', value, 'aria-label': label, oninput: e => onPick(e.target.value) }), h('span', {}, label));

  const stageHost = h('div', { class: 'bk-stage-host' });
  const paintPreview = () => { const kit = sel(); if (kit) put(stageHost, kitPreview(kit, ratio)); };

  function renderList() {
    put(listHost, ...kits.map(k => h('button', { type: 'button', class: `bk-item${k.id === selId ? ' on' : ''}`, role: 'option', 'aria-selected': String(k.id === selId), onclick: () => { if (selId !== k.id) { flush(); selId = k.id; setSave(''); render(); } } },
      kitBadge(k), h('span', { class: 'bk-item-txt' }, h('b', {}, k.name), dots(k)), k.isDefault ? h('span', { class: 'pn-chip plain accent', title: 'Projetos novos já nascem com este kit' }, 'Padrão') : null)),
    h('button', { type: 'button', class: 'bk-item add', onclick: createKit }, h('span', { class: 'bk-mark ghost' }, iconEl('plus', 14)), h('span', { class: 'bk-item-txt' }, h('b', {}, 'Novo kit'))));
  }

  function renderEdit() {
    const kit = sel();
    if (!kit) return put(editHost);
    const cap = kit.captions, lp = kit.logoPlacement;
    const logoBox = h('div', { class: `bk-logo-box${kit.logoUrl ? '' : ' empty'}`, tabindex: 0, role: 'button', 'aria-label': kit.logoUrl ? 'Trocar o logo' : 'Enviar o logo', onclick: () => logoIn.click(),
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); logoIn.click(); } },
      ondragover: e => { e.preventDefault(); e.currentTarget.classList.add('over'); }, ondragleave: e => e.currentTarget.classList.remove('over'),
      ondrop: e => { e.preventDefault(); e.stopPropagation(); e.currentTarget.classList.remove('over'); const f = [...e.dataTransfer.files].find(x => /^image\//.test(x.type)); if (f) setLogo(f); } },
      kit.logoUrl ? h('img', { src: resolveApiMediaUrl(kit.logoUrl), alt: 'Logo', draggable: false }) : h('span', {}, iconEl('image', 18), 'Logo'));
    put(editHost,
      h('div', { class: 'bk-top' },
        h('input', { class: 'field bk-name', type: 'text', value: kit.name, 'aria-label': 'Nome do kit', maxlength: 60, oninput: e => change({ name: e.target.value }) }),
        statusEl, h('span', { class: 'sp' }),
        seg([['16:9', '16:9'], ['9:16', '9:16']], ratio, v => { ratio = v; renderEdit(); }, 'bk-ratio')),
      stageHost,
      h('div', { class: 'bk-form' },
        h('div', { class: 'bk-row' },
          field('Logo', h('div', { class: 'bk-logo-line' }, logoBox, kit.logoUrl ? btn('', clearLogo, { cls: 'ghost sm', ic: 'trash', title: 'Remover o logo' }) : null)),
          field('Cores', h('div', { class: 'bk-colors' }, COLORS.map(([k, label]) => colorIn(kit.colors[k], v => change({ colors: { [k]: v } }), label))))),
        h('div', { class: 'bk-row' },
          field('Títulos', fontSelect(kit.fonts.heading, v => change({ fonts: { heading: v } }, { rerender: true }), 'Fonte dos títulos')),
          field('Texto e legenda', fontSelect(kit.fonts.body, v => change({ fonts: { body: v } }, { rerender: true }), 'Fonte do texto')),
          h('div', { class: 'pn-field bk-font-up' }, h('span', {}, ' '), btn('Enviar fonte', () => fontIn.click(), { cls: 'ghost sm', ic: 'plus', title: 'TTF, OTF, WOFF ou WOFF2: entra na exportação e na prévia' }))),
        h('h3', { class: 'bk-h' }, 'Legenda'),
        h('div', { class: 'bk-row' },
          field('Estilo', seg([['caption', 'Contorno'], ['highlight', 'Caixa']], cap.preset, v => change({ captions: { preset: v } }, { rerender: true }))),
          field('Posição', seg([['bottom', 'Embaixo'], ['middle', 'Meio'], ['top', 'Topo']], cap.position, v => change({ captions: { position: v } }, { rerender: true }))),
          field('Cores', h('div', { class: 'bk-colors bk-cap-colors' }, colorIn(cap.color, v => change({ captions: { color: v } }), 'Texto'), colorIn(cap.activeColor, v => change({ captions: { activeColor: v } }), 'Palavra falada')))),
        toggle('Caixa alta', cap.uppercase, v => change({ captions: { uppercase: v } })),
        h('h3', { class: 'bk-h' }, 'Logo nos vídeos'),
        toggle('Pôr o logo no canto de todo vídeo com este kit', kit.logoOnVideos !== false, v => change({ logoOnVideos: v }, { rerender: true })),
        kit.logoOnVideos !== false ? h('div', { class: 'bk-row' },
          field('Canto', seg(CORNERS, lp.corner, v => change({ logoPlacement: { corner: v } }, { rerender: true }), 'bk-corners')),
          field(`Tamanho · ${Math.round(lp.size * 100)}%`, h('input', { type: 'range', class: 'bk-range', min: 4, max: 40, step: 1, value: Math.round(lp.size * 100), 'aria-label': 'Tamanho do logo', oninput: e => { change({ logoPlacement: { size: Number(e.target.value) / 100 } }); e.target.previousSibling.textContent = `Tamanho · ${e.target.value}%`; } })),
          field(`Opacidade · ${Math.round(lp.opacity * 100)}%`, h('input', { type: 'range', class: 'bk-range', min: 10, max: 100, step: 5, value: Math.round(lp.opacity * 100), 'aria-label': 'Opacidade do logo', oninput: e => { change({ logoPlacement: { opacity: Number(e.target.value) / 100 } }); e.target.previousSibling.textContent = `Opacidade · ${e.target.value}%`; } }))) : null,
        h('div', { class: 'bk-foot' },
          toggle('Padrão em projetos novos', Boolean(kit.isDefault), v => change({ isDefault: v })),
          h('span', { class: 'sp' }),
          btn('Excluir kit', removeKit, { cls: 'ghost sm danger', ic: 'trash' }))));
    paintPreview();
  }

  function renderKits() {
    if (loadError) return put(kitsHost, h('div', { class: 'pg-empty' }, h('span', {}, loadError), btn('Tentar de novo', load, { cls: 'sm' })));
    if (!loaded) return put(kitsHost, h('div', { class: 'pg-skel' }, h('i'), h('i')));
    if (!kits.length) {
      return put(kitsHost, h('div', { class: 'pg-hero bk-hero' },
        h('span', { class: 'pg-hero-mark' }, iconEl('sparkle', 26)),
        h('b', {}, 'Sua marca em todo vídeo'),
        h('span', {}, 'Logo, cores, fontes e legenda: projetos novos já nascem assim, e o agente também usa.'),
        btn('Criar kit', createKit, { cls: 'primary', ic: 'plus' })));
    }
    put(kitsHost, listHost, editHost);
    renderList(); renderEdit();
  }

  const tplParts = t => [t.has?.intro && 'vinheta', t.has?.outro && 'encerramento', t.has?.music && 'trilha', t.has?.overlays ? `${t.has.overlays} elemento${t.has.overlays > 1 ? 's' : ''}` : null, t.has?.captionStyle && 'legenda', t.brand && t.brand !== 'Estilo do modelo' ? t.brand : null].filter(Boolean);
  function renderTemplates() {
    if (!loaded) return put(tplHost);
    if (!templates.length) return put(tplHost, h('div', { class: 'pg-empty' }, h('span', {}, 'Nenhum modelo ainda · no editor, Projeto › Salvar como modelo')));
    put(tplHost, ...templates.map(t => h('div', { class: 'bk-tpl' },
      h('span', { class: 'bk-tpl-ic' }, iconEl('film', 16)),
      h('div', { class: 'bk-tpl-txt' }, h('b', {}, t.name), h('span', {}, [t.format, ...tplParts(t)].join(' · '))),
      btn('Novo episódio', () => openNewEpisode(t, { openEditor }), { cls: 'sm' }),
      h('button', { type: 'button', class: 'ib', title: 'Mais ações', 'aria-label': `Mais ações de ${t.name}`, onclick: e => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, templateMenu(t, load)); } }, iconEl('more', 15)))));
  }

  function render() { renderKits(); renderTemplates(); }

  async function load() {
    try {
      const [k, t, f] = await Promise.all([api('/brand/kits'), api('/templates'), loadBrandFonts(true)]);
      kits = k.kits || []; templates = t.templates || []; uploaded = f || [];
      // a lista de fontes do sistema pode demorar na primeira vez (o servidor varre as fontes): entra depois
      if (!families.length) systemFamilies().then(fam => { families = fam || []; if (families.length && !editHost.contains(document.activeElement)) renderEdit(); });
      if (!kits.some(x => x.id === selId)) selId = (kits.find(x => x.isDefault) || kits[0])?.id || null;
      loaded = true; loadError = null;
    } catch (err) { loadError = `Não foi possível carregar a marca: ${cleanUiErrorMessage(err)}`; }
    render();
  }

  const el = h('div', { class: 'pg pg-brand' },
    h('header', { class: 'pg-head' }, h('h1', {}, 'Marca'),
      hint('Um kit guarda logo, cores, fontes e o estilo da legenda. O kit padrão entra em todo projeto novo; num projeto aberto, troque em Projeto › Marca. Modelos salvos repetem a estrutura de uma série: vinheta, encerramento, trilha e lower-thirds, com espaço para a gravação nova.', 'Marca'),
      h('span', { class: 'sp' })),
    h('section', { class: 'pg-sec' }, h('div', { class: 'pg-sec-head' }, h('h2', {}, 'Kits')), kitsHost),
    h('section', { class: 'pg-sec' }, h('div', { class: 'pg-sec-head' }, h('h2', {}, 'Modelos salvos')), tplHost),
    logoIn, fontIn);
  render();
  return { el, load };
}

/* ══════════════ Modelos: menu, salvar, novo episódio ══════════════ */

export function templateMenu(t, onChanged) {
  return [
    { label: 'Renomear…', icon: 'edit', action: () => openTextInputModal({ title: 'Renomear modelo', label: 'Nome', value: t.name, confirmLabel: 'Renomear', onSubmit: async name => {
      if (name !== t.name) { await api(`/templates/${encodeURIComponent(t.id)}`, { method: 'PATCH', json: { name } }); onChanged?.(); }
    } }) },
    '-',
    { label: 'Excluir…', icon: 'trash', action: () => openConfirmModal({
      title: `Excluir o modelo “${t.name}”?`, message: 'Projetos criados com ele continuam como estão.', danger: true, confirmLabel: 'Excluir',
      onConfirm: async () => { await api(`/templates/${encodeURIComponent(t.id)}`, { method: 'DELETE' }); toast('Modelo excluído'); onChanged?.(); }
    }) }
  ];
}

const partsLine = t => [t.has?.intro && 'vinheta', t.has?.outro && 'encerramento', t.has?.music && 'trilha', t.has?.overlays ? `${t.has.overlays} elemento${t.has.overlays > 1 ? 's' : ''}` : null, t.has?.captionStyle && 'estilo da legenda', t.brand && t.brand !== 'Estilo do modelo' ? `marca ${t.brand}` : null].filter(Boolean).join(' · ');

/**
 * Salvar como modelo: a pessoa marca o que é a gravação deste episódio (sai do modelo e vira o espaço); o resto
 * (vinheta, encerramento, trilha, textos, logo, estilo da legenda) fica para os próximos.
 */
export function openSaveTemplateDialog({ projectId, title = '', onSaved } = {}) {
  let info = null, existing = [], name = title || 'Meu modelo', chosen = new Set(), replaceId = '', sending = false, error = null;
  const content = h('div', { class: 'stack' }), footer = h('div', { class: 'row', style: { width: '100%', justifyContent: 'flex-end' } });
  const dlg = openModal({ title: 'Salvar como modelo', width: 'min(520px, 94vw)', body: content, footer });
  const submit = async () => {
    if (sending || !info) return;
    sending = true; error = null; render();
    try {
      const card = await api(`/projects/${encodeURIComponent(projectId)}/template`, { json: { name: name.trim() || 'Meu modelo', contentMedia: [...chosen], replaceId: replaceId || null } });
      dlg.close();
      const parts = partsLine(card);
      toast(`Modelo “${card.name}” salvo${parts ? ` · ${parts}` : ''}`);
      onSaved?.(card);
    } catch (err) { sending = false; error = cleanUiErrorMessage(err); render(); }
  };
  const render = () => {
    if (!info) { put(content, error ? h('div', { class: 'pn-banner danger inline' }, error) : h('div', { class: 'pg-skel' }, h('i'), h('i'))); put(footer, btn('Cancelar', dlg.close)); return; }
    const nameIn = h('input', { type: 'text', class: 'field', value: name, disabled: sending, maxlength: 80, 'aria-label': 'Nome do modelo', oninput: e => { name = e.target.value; }, onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } } });
    put(content,
      field('Nome', nameIn),
      existing.length ? field('Salvar em', h('select', { class: 'field', disabled: sending, onchange: e => { replaceId = e.target.value; const t = existing.find(x => x.id === replaceId); if (t) name = t.name; render(); } },
        h('option', { value: '', selected: !replaceId }, 'Modelo novo'), existing.map(t => h('option', { value: t.id, selected: replaceId === t.id }, `Substituir “${t.name}”`)))) : null,
      info.medias.length ? h('div', { class: 'pn-field' }, h('span', {}, 'A gravação deste episódio'),
        h('div', { class: 'tpl-medias' }, info.medias.map(m => h('label', { class: `tpl-media${chosen.has(m.mediaName) ? ' on' : ''}` },
          h('input', { type: 'checkbox', checked: chosen.has(m.mediaName), disabled: sending, onchange: e => { if (e.target.checked) chosen.add(m.mediaName); else chosen.delete(m.mediaName); render(); } }),
          h('span', { class: 'tpl-media-name', title: m.label }, m.label),
          h('span', { class: 'tpl-media-at mono' }, `${fmtDur(m.first)}–${fmtDur(m.last)}`)))),
        h('span', { class: 'pn-meta faint' }, chosen.size ? 'Sai do modelo e vira o espaço do próximo vídeo.' : 'Nada marcado: o projeto inteiro vira o modelo.'))
        : h('span', { class: 'pn-meta faint' }, 'Sem gravação na faixa principal: o projeto inteiro vira o modelo.'),
      error ? h('div', { class: 'pn-banner danger inline' }, error) : null);
    put(footer, btn('Cancelar', dlg.close, { disabled: sending }), btn(sending ? 'Salvando…' : 'Salvar modelo', submit, { cls: 'primary', disabled: sending }));
    if (!sending) queueMicrotask(() => { if (document.activeElement === document.body || document.activeElement === dlg.modal) { nameIn.focus(); nameIn.select(); } });
  };
  render();
  Promise.all([api(`/projects/${encodeURIComponent(projectId)}/template`), api('/templates').catch(() => ({ templates: [] }))]).then(([i, t]) => {
    info = i; existing = t.templates || [];
    chosen = new Set(info.medias.filter(m => m.content).map(m => m.mediaName));
    render();
  }).catch(err => { error = cleanUiErrorMessage(err); render(); });
  return dlg;
}

async function uploadInto(projectId, file) {
  const res = await fetch(apiUrl(`/upload?project=${encodeURIComponent(projectId)}&name=${encodeURIComponent(file.name)}`), { method: 'POST', body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Falha ao importar');
  return data.name;
}

/** Novo episódio de um modelo: cria o projeto e, se a pessoa escolher a gravação, ela entra no espaço ao abrir. */
export function openNewEpisode(t, { openEditor } = {}) {
  let title = `${t.name} · novo`, busy = '', error = null;
  const content = h('div', { class: 'stack' }), footer = h('div', { class: 'row', style: { width: '100%', justifyContent: 'flex-end' } });
  const fileIn = h('input', { type: 'file', multiple: true, hidden: true, accept: 'video/*,audio/*,image/*,.mkv', onchange: e => { const files = [...e.target.files]; e.target.value = ''; if (files.length) start(files); } });
  const dlg = openModal({ title: t.name, width: 'min(460px, 94vw)', body: content, footer });
  async function start(files = []) {
    if (busy) return;
    busy = 'Criando o projeto…'; error = null; render();
    try {
      const { project } = await api('/editor/projects', { json: { userTemplateId: t.id, title: title.trim() || `${t.name} · novo` } });
      const names = [];
      for (let i = 0; i < files.length; i++) {
        busy = files.length > 1 ? `Importando ${i + 1} de ${files.length}…` : `Importando ${files[i].name}…`; render();
        try { names.push(await uploadInto(project.id, files[i])); } catch (err) { toast(`${files[i].name}: ${cleanUiErrorMessage(err)}`, true); }
      }
      if (names.length) try { sessionStorage.setItem(PLACE_KEY, JSON.stringify({ projectId: project.id, names })); } catch {}
      dlg.close();
      openEditor?.(project.id);
    } catch (err) { busy = ''; error = cleanUiErrorMessage(err); render(); }
  }
  const render = () => {
    const parts = partsLine(t);
    put(content,
      field('Nome do projeto', h('input', { type: 'text', class: 'field', value: title, disabled: Boolean(busy), 'aria-label': 'Nome do projeto', oninput: e => { title = e.target.value; } })),
      t.hasSlot ? h('div', { class: `tpl-drop${busy ? ' busy' : ''}`, tabindex: busy ? -1 : 0, role: 'button', 'aria-label': 'Escolher a gravação',
        onclick: () => { if (!busy) fileIn.click(); }, onkeydown: e => { if (!busy && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); fileIn.click(); } },
        ondragover: e => { e.preventDefault(); e.currentTarget.classList.add('over'); }, ondragleave: e => e.currentTarget.classList.remove('over'),
        ondrop: e => { e.preventDefault(); e.stopPropagation(); e.currentTarget.classList.remove('over'); const files = [...e.dataTransfer.files]; if (files.length) start(files); } },
        busy ? h('i', { class: 'spin' }) : iconEl('upload', 20), h('b', {}, busy || 'Solte a gravação aqui'), busy ? null : h('span', {}, 'ou clique para escolher · ela entra no espaço do modelo')) : null,
      parts ? h('span', { class: 'pn-meta faint' }, `Vem pronto: ${parts}`) : null,
      error ? h('div', { class: 'pn-banner danger inline' }, error) : null, fileIn);
    put(footer, btn('Cancelar', dlg.close, { disabled: Boolean(busy) }), btn(t.hasSlot ? 'Criar sem gravação' : 'Criar', () => start([]), { cls: t.hasSlot ? '' : 'primary', disabled: Boolean(busy) }));
  };
  render();
  return dlg;
}
