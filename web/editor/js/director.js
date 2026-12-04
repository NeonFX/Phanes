// Diretor de IA na interface: galeria de componentes gráficos, biblioteca sonora, editor de parâmetros
// de componentes, perfil de estilo, passagens da produção e evidência de revisão. Tudo chama as mesmas
// operações e tools usadas pelos agentes MCP — a interface não tem chat nem modelo próprio.
import { state, h, toast, api, commit, snapFrame, select, desktopOpenExternal } from './store.js';
import { help, hint, searchBox, pillBar, tile } from './ui.js';
import { icon } from './icons.js';
import { requestRender } from './player.js';
import { setDragItem } from './timeline.js';

const G = () => window.CSGraphics;
const CAT_LABEL = { titles: 'Títulos', annotation: 'Anotação', data: 'Dados', explainer: 'Explicação', audio: 'Áudio' };
const SND_LABEL = { music: 'Trilhas', whoosh: 'Whoosh', tap: 'Toques', click: 'Cliques', pop: 'Pop', impact: 'Impactos', riser: 'Risers', chime: 'Chimes', paper: 'Papel', ui: 'Interface', ambience: 'Ambiente' };

const ui = { gfxQuery: '', gfxCat: 'all', sndCat: 'all', sndQuery: '', sndVolume: 0.8, sndLevel: 0, srcOpen: null, sources: null, srcAccept: {}, srcPoll: null, sndShow: 120, sndEl: null, sounds: null, styles: null, evidence: null, evidenceRev: null, busy: false };
let fontsReady = false;

/** Garante as fontes do pacote (Inter, EB Garamond, JetBrains Mono) antes de desenhar componentes. */
export function ensureFonts() {
  if (fontsReady || !document.fonts?.load) return Promise.resolve();
  return Promise.all(['400 16px Inter', '700 16px Inter', '400 16px "EB Garamond"', '700 16px "EB Garamond"', '400 16px "JetBrains Mono"'].map(f => document.fonts.load(f).catch(() => {})))
    .then(() => { fontsReady = true; requestRender(); });
}

function drawPreview(canvas, compId, theme, t = null) {
  const lib = G();
  if (!lib) return;
  const comp = lib.COMPONENTS[compId];
  const W = 640, H = 360;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#2a2d33'); g.addColorStop(1, '#14161a');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  const clip = { type: 'graphic', component: compId, params: lib.normalizeParams(compId, {}), theme, duration: comp.defaultDuration };
  ctx.save();
  try { lib.draw(ctx, clip, t ?? comp.defaultDuration * 0.62, W, H); } catch (e) { console.warn('[gfx preview]', compId, e); }
  ctx.restore();
}

/* ------------------------------------------------------------------ galeria de componentes */

export function graphicsTab() {
  const lib = G();
  if (!lib) return h('div', { class: 'pn-empty' }, h('b', {}, 'Gráficos indisponíveis'), 'A biblioteca de componentes não carregou nesta instalação.');
  ensureFonts().then(() => { for (const c of document.querySelectorAll('.gfx-card canvas[data-comp]')) drawPreview(c, c.dataset.comp); });
  // os stickers têm painel próprio (uma miniatura por forma)
  const all = Object.values(lib.COMPONENTS).filter(c => c.category !== 'sticker');
  const cats = ['all', ...new Set(all.map(c => c.category))];
  const list = all.filter(c => ui.gfxCat === 'all' || c.category === ui.gfxCat);
  const fold = v => String(v || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const insert = (comp, at = {}) => {
    const start = at.start ?? snapFrame(state.playhead);
    const clipId = `gfx-${comp.id}-${Date.now().toString(36)}`;
    commit({ type: 'addGraphic', clipId, component: comp.id, start, duration: comp.defaultDuration, ...(at.trackId ? { trackId: at.trackId } : {}) }, `Componente "${comp.label}" inserido`);
    setTimeout(() => select(clipId), 250);
  };
  return h('div', { class: 'pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Gráficos'), hint('Clique para inserir no playhead ou arraste para a timeline. Passe o mouse para ver o movimento e a descrição de cada modelo.')),
    searchBox({ placeholder: 'Buscar', 'aria-label': 'Buscar componente', value: ui.gfxQuery, oninput: e => {
      ui.gfxQuery = e.target.value;
      const t = fold(e.target.value);
      for (const card of document.querySelectorAll('.gfx-card[data-search]')) card.hidden = Boolean(t) && !card.dataset.search.includes(t);
    } }),
    pillBar(cats.map(c => ({ id: c, label: c === 'all' ? 'Todos' : CAT_LABEL[c] || c, count: c === 'all' ? all.length : all.filter(x => x.category === c).length })), ui.gfxCat, c => { ui.gfxCat = c; document.dispatchEvent(new CustomEvent('cs-director-render')); }),
    h('div', { class: 'gfx-grid' }, list.map(comp => {
      const cv = h('canvas', { dataset: { comp: comp.id } });
      drawPreview(cv, comp.id);
      let raf = null;
      const play = () => {
        cancelAnimationFrame(raf);
        const t0 = performance.now();
        const step = now => { drawPreview(cv, comp.id, null, ((now - t0) / 1000) % comp.defaultDuration); raf = requestAnimationFrame(step); };
        raf = requestAnimationFrame(step);
      };
      const stop = () => { cancelAnimationFrame(raf); raf = null; drawPreview(cv, comp.id); };
      const hay = fold(`${comp.id} ${comp.label} ${comp.description} ${CAT_LABEL[comp.category] || comp.category}`);
      const q = fold(ui.gfxQuery);
      // clicar insere no playhead; arrastar para uma faixa visual também insere (mesma operação)
      return h('div', { class: 'gfx-card', role: 'button', tabindex: 0, title: comp.description, draggable: 'true', hidden: Boolean(q) && !hay.includes(q), dataset: { search: hay },
        onclick: () => insert(comp),
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); insert(comp); } },
        onpointerenter: play, onpointerleave: stop,
        ondragstart: ev => { setDragItem({ kind: 'graphic', duration: comp.defaultDuration, accepts: tr => tr.type !== 'audio' && tr.type !== 'caption', place: at => insert(comp, at) }); ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', 'graphic'); },
        ondragend: () => setDragItem(null) },
        h('div', { class: 'gfx-stage' }, cv, h('span', { class: 'tile-add', html: icon('plus', 12) })),
        h('div', { class: 'nm' }, comp.label));
    })));
}
/* ------------------------------------------------------------------ stickers */

function drawSticker(canvas, st, t) {
  const S = 132;
  canvas.width = S; canvas.height = S;
  const ctx = canvas.getContext('2d');
  G().draw(ctx, { component: 'sticker', duration: 3, params: { shape: st.id, color: st.color, size: 0.72, loop: t == null ? 'none' : 'pulse' } }, t ?? 1.5, S, S);
}

export function stickersTab() {
  const lib = G();
  if (!lib?.STICKERS) return h('div', { class: 'pn-empty' }, h('b', {}, 'Stickers indisponíveis'));
  ensureFonts().then(() => { for (const c of document.querySelectorAll('canvas[data-sticker]')) drawSticker(c, lib.STICKERS[c.dataset.sticker]); });
  const all = Object.values(lib.STICKERS);
  const insert = (st, at = {}) => {
    const start = at.start ?? snapFrame(state.playhead);
    const clipId = `stk-${st.id}-${Date.now().toString(36)}`;
    commit({ type: 'addGraphic', clipId, component: 'sticker', label: st.label, start, duration: 3, params: { shape: st.id, color: st.color, ...(st.text ? { text: st.text } : {}) }, ...(at.trackId ? { trackId: at.trackId } : {}) }, `Sticker "${st.label}" inserido`);
    setTimeout(() => select(clipId), 250);
  };
  const one = st => {
    const cv = h('canvas', { dataset: { sticker: st.id } });
    drawSticker(cv, st);
    let raf = null;
    const play = () => { cancelAnimationFrame(raf); const t0 = performance.now(); const step = now => { drawSticker(cv, st, ((now - t0) / 1000) % 2.6); raf = requestAnimationFrame(step); }; raf = requestAnimationFrame(step); };
    const stop = () => { cancelAnimationFrame(raf); raf = null; drawSticker(cv, st); };
    const el = tile({ stage: cv, name: st.label, title: 'Clique para pôr no playhead · arraste para a timeline', onclick: () => insert(st) });
    el.querySelector('.tile-stage')?.classList.add('sq');
    el.draggable = true;
    el.addEventListener('pointerenter', play); el.addEventListener('pointerleave', stop);
    el.addEventListener('dragstart', ev => { setDragItem({ kind: 'graphic', duration: 3, accepts: tr => tr.type !== 'audio' && tr.type !== 'caption', place: at => insert(st, at) }); ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', 'graphic'); });
    el.addEventListener('dragend', () => setDragItem(null));
    return el;
  };
  return h('div', { class: 'pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Stickers'), hint('Clique para pôr no playhead ou arraste para a timeline. Cor, texto, tamanho e movimento ficam no painel de propriedades; mova e gire direto no monitor.')),
    h('div', { class: 'tile-grid c4' }, [...new Set(all.map(s => s.group))].flatMap(g => [h('div', { class: 'tile-group' }, g), ...all.filter(s => s.group === g).map(one)])));
}

/* ------------------------------------------------------------------ biblioteca sonora */

export function soundsTab() {
  // Lista vem do catálogo unificado (mesma operação do MCP: creative_catalog action=resources kind=sound).
  // O elemento é persistente: buscar/filtrar só redesenha a lista, sem perder o foco do campo.
  if (!ui.sndEl) ui.sndEl = buildSoundPanel();
  if (!ui.sounds && !ui.sndLoading && !ui.sndError) loadSounds();
  else drawSoundList();
  return ui.sndEl;
}

const SND_GROUPS = [
  ['impact', 'Impactos'], ['whoosh', 'Whoosh'], ['riser', 'Risers'], ['click', 'Cliques'], ['tap', 'Toques'], ['tick', 'Ticks'], ['pop', 'Pops'],
  ['ui', 'Interface'], ['glitch', 'Glitch'], ['chime', 'Chimes'], ['paper', 'Papel'], ['jingle', 'Vinhetas'], ['music', 'Trilhas'], ['ambience', 'Ambiente']
];
const sndLabel = c => (SND_GROUPS.find(g => g[0] === c) || [c, SND_LABEL[c] || c])[1];

async function loadSounds() {
  ui.sndLoading = true; ui.sndError = null; drawSoundList();
  try {
    const r = await api('/creative/creative_catalog', { json: { action: 'resources', kind: 'sound', limit: 1000 } });
    ui.sounds = r.items; ui.sndHealth = r.health?.sound || null;
  } catch (err) { ui.sndError = err.message; }
  ui.sndLoading = false; drawSoundList();
}

function buildSoundPanel() {
  const fmtLevel = () => `${ui.sndLevel > 0 ? '+' : ''}${ui.sndLevel} dB`;
  const volOut = h('span', {}, fmtLevel());
  const search = searchBox({ placeholder: 'Buscar', 'aria-label': 'Buscar som', oninput: e => { ui.sndQuery = e.target.value; ui.sndShow = 120; clearTimeout(ui.sndT); ui.sndT = setTimeout(drawSoundList, 120); } });
  const vol = h('input', { type: 'range', min: -12, max: 6, step: 1, value: ui.sndLevel, 'aria-label': 'Volume ao inserir', title: 'O volume é automático: cada som é medido e fica abaixo da voz conforme o papel (impacto, transição, clique…). Ajuste aqui só se quiser mais ou menos presença.', oninput: e => { ui.sndLevel = +e.target.value; volOut.textContent = fmtLevel(); } });
  ui.sndCount = h('span', { class: 'pn-count' });
  ui.sndCats = h('div', {});
  ui.sndInfo = h('div', {});
  ui.sndList = h('div', { class: 'snd-list' });
  ui.srcEl = h('div', { class: 'snd-sources' });
  loadSources();
  return h('div', { class: 'snd-panel pn' },
    h('div', { class: 'pn-head' }, h('b', {}, 'Sons'), ui.sndCount, hint(() => ui.sndHelp || 'Clique em + para inserir no playhead, ou arraste o som para uma faixa de áudio.')),
    search,
    ui.sndCats,
    h('div', { class: 'snd-vol' }, h('label', { title: vol.title }, 'Volume'), vol, volOut),
    ui.sndList, ui.srcEl, ui.sndInfo);
}
function drawSoundList() {
  if (!ui.sndEl) return;
  const empty = (title, text, action = null) => h('div', { class: 'pn-empty' }, h('b', {}, title), text, action);
  if (ui.sndLoading) { ui.sndList.replaceChildren(empty('Carregando sons…', '')); return; }
  if (ui.sndError) { ui.sndList.replaceChildren(empty('Não foi possível carregar os sons', ui.sndError, h('div', { class: 'pn-actions', style: { justifyContent: 'center', marginTop: '10px' } }, h('button', { class: 'btn sm', onclick: loadSounds }, 'Tentar de novo')))); return; }
  const all = ui.sounds || [];
  const counts = {};
  for (const s of all) counts[s.category] = (counts[s.category] || 0) + 1;
  const cats = SND_GROUPS.map(g => g[0]).filter(c => counts[c]).concat(Object.keys(counts).filter(c => !SND_GROUPS.some(g => g[0] === c)));
  // filtros numa linha só: entram as categorias com mais sons que couberem (e a escolhida); o resto abre em "Mais"
  const byCount = [...cats].sort((a, b) => counts[b] - counts[a]);
  ui.sndCats.replaceChildren(pillBar(['all', ...byCount].map(c => ({ id: c, label: c === 'all' ? 'Todos' : sndLabel(c), count: c === 'all' ? all.length : counts[c] })), ui.sndCat, c => { ui.sndCat = c; ui.sndShow = 120; drawSoundList(); }));
  const norm = v => String(v || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const terms = norm(ui.sndQuery).split(/\s+/).filter(Boolean);
  const list = all.filter(s => (ui.sndCat === 'all' || s.category === ui.sndCat) && terms.every(t => norm(`${s.id} ${s.description} ${s.origin} ${s.category} ${sndLabel(s.category)}`).includes(t)));
  const packs = all.filter(s => s.source === 'pack').length;
  const locals = all.filter(s => s.source === 'local').length;
  if (ui.sndCount) ui.sndCount.textContent = list.length === all.length ? '' : `${list.length} de ${all.length}`;
  ui.sndHelp = `Clique em + para inserir no playhead, ou arraste o som para uma faixa de áudio. O volume é automático: cada som é medido e fica abaixo da voz; trilhas entram na faixa de música e abaixam quando há fala. Aqui há ${locals ? `${locals} sons de bibliotecas importadas, ` : ''}${packs} gravações CC0 (Kenney) e ${all.length - packs - locals} sintetizados neste computador.`;
  ui.sndInfo.replaceChildren(...[
    ui.sndHealth?.errors?.length ? h('div', { class: 'pn-banner warn' }, h('div', { class: 'grow' }, h('b', {}, 'Parte da biblioteca não carregou'), ui.sndHealth.errors.join('; '))) : null
  ].filter(Boolean));
  if (!all.length) { ui.sndList.replaceChildren(empty('Biblioteca vazia', '')); return; }
  if (!list.length) { ui.sndList.replaceChildren(empty('Nenhum som encontrado', '')); return; }
  const shown = list.slice(0, ui.sndShow);
  ui.sndList.replaceChildren(...shown.map(soundRow), ...(list.length > shown.length ? [h('button', { class: 'btn sm block', style: { marginTop: '6px' }, onclick: () => { ui.sndShow += 120; drawSoundList(); } }, `Mostrar mais ${Math.min(120, list.length - shown.length)} de ${list.length - shown.length}`)] : []));
}

const isAudioTrack = tr => Boolean(tr && tr.type === 'audio');
/** Faixa de áudio do clipe selecionado (efeitos vão para ela); trilhas sempre usam a faixa de música. */
function targetTrack() {
  const c = [...state.selection].map(id => state.timeline?.clips?.find(x => x.id === id)).filter(Boolean).pop();
  const tr = c && state.timeline.tracks.find(t => t.id === c.trackId);
  return isAudioTrack(tr) && tr.role !== 'music' ? tr.id : undefined;
}

async function placeSound(snd, at = {}) {
  if (ui.busy) return;
  ui.busy = true; drawSoundList();
  try {
    const bg = snd.placement === 'background';
    const trackId = bg ? undefined : at.trackId || targetTrack();
    const item = { soundId: snd.id, start: at.start ?? (bg ? 0 : snapFrame(state.playhead)), ...(bg || !ui.sndLevel ? {} : { level: ui.sndLevel }), ...(trackId ? { trackId } : {}) };
    const r = await api(`/projects/${state.projectId}/director/sound_library_place`, { method: 'POST', json: { items: [item] } });
    const p = r.placed?.[0];
    toast(p ? `${snd.name || snd.id} em ${p.trackId} · ${p.start.toFixed(2)} s · nível automático (${Math.round(p.volume * 100)}%) · Ctrl+Z desfaz${r.warnings?.length ? ' · ' + r.warnings[0] : ''}` : 'Som inserido');
    const { reloadTimeline, refreshMedias } = await import('./store.js');
    await refreshMedias().catch(() => {});
    await reloadTimeline(true);
    if (p?.clipId) select(p.clipId);
  } catch (err) { toast(err.message, true); }
  ui.busy = false; drawSoundList();
}

let previewAudio = null, previewId = null;
const waveCache = new Map();
async function drawWave(canvas, snd) {
  try {
    let peaks = waveCache.get(snd.id);
    if (!peaks) {
      const buf = await (await fetch(snd.preview.audio)).arrayBuffer();
      const audio = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(buf);
      const d = audio.getChannelData(0), n = 120, step = Math.max(1, Math.floor(d.length / n));
      peaks = Array.from({ length: n }, (_, i) => { let m = 0; for (let k = i * step; k < Math.min(d.length, (i + 1) * step); k++) m = Math.max(m, Math.abs(d[k])); return m; });
      waveCache.set(snd.id, peaks);
    }
    const W = canvas.width = 240, H = canvas.height = 28, ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H); ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#6cf';
    peaks.forEach((p, i) => { const hh = Math.max(1, p * H); ctx.fillRect(i * W / peaks.length, (H - hh) / 2, Math.max(1, W / peaks.length - 0.5), hh); });
  } catch { canvas.remove(); }
}

function togglePreview(snd) {
  if (previewAudio && previewId === snd.id) { previewAudio.pause(); previewAudio = null; previewId = null; drawSoundList(); return; }
  previewAudio?.pause();
  const audio = new Audio(snd.preview.audio);
  previewAudio = audio; previewId = snd.id;
  audio.volume = 0.8;
  audio.onended = () => { if (previewAudio === audio) { previewId = null; previewAudio = null; drawSoundList(); } };
  audio.play().catch(err => { toast(`Prévia indisponível: ${err.message}`, true); previewId = null; drawSoundList(); });
  waveCache.has(snd.id) || drawWave(document.createElement('canvas'), snd).then(drawSoundList);
  drawSoundList();
}

/* ---------------- fontes profissionais (o usuário baixa da página oficial; o app importa) ---------------- */

async function loadSources() {
  try { ui.sources = (await api('/sound-sources')).sources; } catch (err) { ui.sources = []; ui.srcErr = err.message; }
  drawSources();
  const running = (ui.sources || []).some(s => s.job?.state === 'running');
  clearTimeout(ui.srcPoll);
  if (running) ui.srcPoll = setTimeout(loadSources, 1500);
  else if (ui.srcWasRunning) { ui.srcWasRunning = false; ui.sounds = null; loadSounds(); }
  if (running) ui.srcWasRunning = true;
}

function drawSources() {
  if (!ui.srcEl) return;
  const list = ui.sources || [];
  if (!list.length) { ui.srcEl.replaceChildren(); return; }
  const fmt = n => n.toLocaleString('pt-BR');
  ui.srcEl.replaceChildren(...list.filter(s => s.recommended || s.installed || s.downloads?.found?.length).map(s => {
    const open = ui.srcOpen === s.id;
    const job = s.job, found = s.downloads?.found || [];
    let status;
    if (job?.state === 'running') status = job.phase === 'extract' ? `Extraindo ${job.partsDone}/${job.parts} zip(s)…` : `Medindo sons ${fmt(job.indexed)}/${fmt(job.total || 0)}…`;
    else if (job?.state === 'failed') status = `Falhou: ${job.error}`;
    else if (s.installed) status = `Instalada · ${s.installed.sounds != null ? fmt(s.installed.sounds) + ' sons' : 'indexando'}`;
    else if (found.length) status = `${found.length} de ${s.parts} zip(s) encontrados em Downloads`;
    else status = `${s.sizeLabel} · não baixada`;
    const head = h('button', { class: 'snd-src-head', 'aria-expanded': String(open), onclick: () => { ui.srcOpen = open ? '' : s.id; drawSources(); } },
      h('b', {}, s.installed ? s.name : `Mais sons grátis: ${s.name}`), h('span', { class: `snd-src-status${s.installed ? ' ok' : job?.state === 'failed' ? ' err' : ''}` }, status));
    if (!open) return h('div', { class: 'snd-src' }, head);
    const accept = Boolean(ui.srcAccept[s.id]);
    const canImport = found.length && job?.state !== 'running';
    return h('div', { class: 'snd-src open' }, head,
      h('div', { class: 'snd-src-body' },
        h('p', {}, s.goodFor),
        help(h('div', {}, h('p', { class: 'muted' }, (s.highlights || []).join(' · ')), h('ul', { class: 'snd-src-lic' }, ...(s.license?.summary || []).map(x => h('li', {}, x))), h('p', { class: 'muted' }, 'Os sons ficam só neste computador: não entram no Git, no instalador nem em pacotes de projeto. Vídeos finalizados podem ser publicados normalmente.')), 'O que vem no pacote e resumo da licença'),
        h('div', { class: 'snd-src-steps' },
          h('div', {}, h('i', { class: 'n' }, '1'), ' Baixe os ', h('b', {}, `${s.parts} zips`), ' na página oficial (é gratuito; o navegador salva em Downloads).'),
          h('div', {}, h('i', { class: 'n' }, '2'), ' Volte aqui e importe: os arquivos são extraídos para a pasta do Phanes e cada som é medido.')),
        h('div', { class: 'row', style: { gap: '6px', flexWrap: 'wrap', marginTop: '6px' } },
          h('button', { class: 'btn sm primary', onclick: () => desktopOpenExternal(s.pageUrl) }, 'Abrir página oficial ↗'),
          h('button', { class: 'btn sm ghost', onclick: () => desktopOpenExternal(s.license?.url) }, 'Ler a licença ↗'),
          h('button', { class: 'btn sm ghost', onclick: loadSources }, 'Procurar downloads')),
        found.length ? h('div', { class: 'note', style: { marginTop: '6px' } }, `Encontrados: parte(s) ${found.join(', ')}${s.downloads.missing.length ? ` · faltam ${s.downloads.missing.join(', ')}` : ' · completo'}`) : null,
        h('label', { class: 'snd-src-accept' }, h('input', { type: 'checkbox', checked: accept, onchange: e => { ui.srcAccept[s.id] = e.target.checked; drawSources(); } }), ' Baixei da página oficial e aceito a licença (uso nos meus vídeos; não redistribuir os sons nem treinar IA).'),
        h('button', { class: 'btn sm primary', disabled: !canImport || !accept, onclick: () => importSource(s) }, found.length && s.downloads.missing.length ? `Importar ${found.length} de ${s.parts} zip(s)` : 'Importar')));
  }));
}

async function importSource(s) {
  try {
    await api(`/sound-sources/${s.id}/import`, { json: { confirmLicense: true, allowPartial: Boolean(s.downloads?.missing?.length) } });
    toast('Importação iniciada: extraindo e medindo os sons (pode levar alguns minutos).');
  } catch (err) { toast(err.message, true); }
  loadSources();
}

// "whoosh-soft" → "Whoosh soft": os sons do app têm só o identificador; o nome legível sai dele
const soundName = s => { if (s.source === 'local') return s.name; const t = String(s.name || s.id).replace(/[-_]+/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : s.id; };
function soundRow(s) {
  const bg = s.placement === 'background';
  const playing = previewId === s.id;
  const meta = [sndLabel(s.category), s.variableDuration ? 'duração ajustável' : `${(+s.duration).toFixed(2).replace('.', ',')} s`, s.bpm ? `${s.bpm} BPM` : null].filter(Boolean).join(' · ');
  const tip = [s.description, s.mood, s.source === 'pack' ? `${s.origin} · CC0` : s.source === 'local' ? `${s.origin} · ${s.license} · só nesta máquina` : 'Sintetizado neste computador · original', s.sourceUrl].filter(Boolean).join(String.fromCharCode(10));
  const addLabel = bg ? 'Usar como trilha de fundo' : 'Adicionar à timeline';
  const row = h('div', { class: `snd-row${playing ? ' playing' : ''}`, draggable: 'true', dataset: { sound: s.id }, title: tip },
    h('button', { type: 'button', class: 'snd-play', 'aria-label': playing ? 'Parar prévia' : 'Ouvir prévia', title: playing ? 'Parar' : 'Ouvir', html: icon(playing ? 'pause' : 'play', 12), onclick: () => togglePreview(s) }),
    h('div', { class: 'snd-meta' },
      h('b', {}, soundName(s)),
      h('span', {}, meta),
      waveCache.has(s.id) ? (() => { const cv = h('canvas', { class: 'snd-wave' }); drawWave(cv, s); return cv; })() : null),
    h('button', { type: 'button', class: 'btn sm icon snd-add', disabled: ui.busy, title: addLabel, 'aria-label': addLabel, html: icon('plus', 14), onclick: () => placeSound(s) }));
  // arrastar: a timeline aceita faixas de áudio e chama a mesma operação de inserção dos botões
  row.addEventListener('dragstart', ev => { setDragItem({ kind: 'sound', duration: s.variableDuration ? 8 : Math.max(0.2, +s.duration), accepts: isAudioTrack, place: at => placeSound(s, at) }); ev.dataTransfer.effectAllowed = 'copy'; ev.dataTransfer.setData('text/plain', 'sound'); });
  row.addEventListener('dragend', () => setDragItem(null));
  return row;
}

/* ------------------------------------------------------------------ inspetor de componente */

// O esquema dos componentes também é lido pelo agente (graphics_list_components): os rótulos trazem a notação
// ("Dados [{label, value}]", "(0–1)") e as opções são ids. Na tela fica só o nome, em português, e as frações
// viram porcentagem.
const uiLabel = s => String(s || '').replace(/\s*\[[^\]]*\]/g, '').replace(/\s*\((?:0–1|fração do quadro|segundos do clipe, 0–1|0–1, x\/y = canto superior esquerdo)\)/g, '').trim();
const ENUM_PT = {
  serif: 'Serifada', sans: 'Sem serifa', center: 'Centro', left: 'Esquerda', right: 'Direita', top: 'Em cima', bottom: 'Embaixo',
  'lower-left': 'Inferior esquerda', auto: 'Automático', circle: 'Círculo', box: 'Retângulo', spotlight: 'Holofote',
  outline: 'Contorno', marker: 'Marca-texto', vertical: 'Vertical', horizontal: 'Horizontal', panel: 'Painel', full: 'Tela cheia',
  'negative-positive': 'Negativo e positivo', neutral: 'Neutro', row: 'Lado a lado', column: 'Empilhado', manual: 'Manual',
  accent: 'Acento', accent2: 'Acento 2', negative: 'Negativo', positive: 'Positivo', ink: 'Texto', underline: 'Sublinhado',
  bars: 'Barras', mirror: 'Espelhado', wave: 'Onda', bar: 'Barra', chapters: 'Capítulos', line: 'Linha',
  video: 'O vídeo todo', clip: 'Só o clipe', pop: 'Salto', fade: 'Esmaecer', none: 'Sem', pulse: 'Pulsar', wiggle: 'Balançar',
  float: 'Flutuar', spin: 'Girar'
};
const FIELD_PT = { label: 'Rótulo', value: 'Valor', id: 'Nome', from: 'De', to: 'Para', x: 'X %', y: 'Y %', w: 'Largura %', h: 'Altura %' };
const RECT_PT = { x: 'Esquerda', y: 'Topo', w: 'Largura', h: 'Altura' };
const toPct = v => (v === undefined || v === null || v === '' || !Number.isFinite(+v) ? '' : Math.round(+v * 1000) / 10);
const fromPct = v => (v === '' ? undefined : Math.max(0, Math.min(1, (+v || 0) / 100)));
const pctInput = (value, onSet, title) => h('input', { type: 'number', class: 'field', min: 0, max: 100, step: 0.5, value: toPct(value), title, onchange: e => onSet(fromPct(e.target.value)) });

/** Lista de itens ({label, value}, nós, conexões…): uma linha por item, com remover e adicionar. */
function listControl(spec, value, set) {
  const items = Array.isArray(value) ? value : [];
  const fields = Object.entries(spec.item || {});
  // pontos de rastreamento: preenchidos pelo tracking, não à mão
  if ((spec.maxItems || 0) > 50) {
    return h('div', { class: 'gfx-list-summary' }, h('span', { class: 'faint' }, items.length ? `${items.length} pontos registrados` : 'Nenhum ponto ainda'),
      items.length ? h('button', { type: 'button', class: 'btn sm ghost', onclick: () => set([]) }, 'Limpar') : null);
  }
  const put = (i, k, v) => set(items.map((it, j) => {
    if (j !== i) return it;
    const next = { ...it };
    if (v === undefined || v === '') delete next[k]; else next[k] = v;
    return next;
  }));
  const cell = (it, i, [k, type]) => (k === 'x' || k === 'y') && type === 'number'
    ? pctInput(it[k], v => put(i, k, v), FIELD_PT[k])
    : type === 'number'
      ? h('input', { type: 'number', class: 'field', step: 'any', value: it[k] ?? '', title: FIELD_PT[k] || k, onchange: e => put(i, k, e.target.value === '' ? undefined : Number(e.target.value)) })
      : h('input', { type: 'text', class: 'field', value: it[k] ?? '', placeholder: FIELD_PT[k] || k, title: FIELD_PT[k] || k, onchange: e => put(i, k, e.target.value) });
  const blank = () => {
    const last = items[items.length - 1] || {};
    return Object.fromEntries(fields.filter(([k]) => last[k] !== undefined || k === 'label' || k === 'id').map(([k, type]) => [k, k === 'id' ? `n${items.length + 1}` : type === 'number' ? 0 : '']));
  };
  return h('div', { class: 'gfx-list', style: `--gfx-cols:${fields.length}` },
    h('div', { class: 'gfx-list-row gfx-list-head' }, fields.map(([k]) => h('span', {}, FIELD_PT[k] || k)), h('span', {})),
    items.map((it, i) => h('div', { class: 'gfx-list-row' }, fields.map(f => cell(it, i, f)),
      h('button', { type: 'button', class: 'ib', title: 'Remover', 'aria-label': 'Remover', onclick: () => set(items.filter((_, j) => j !== i)) }, '×'))),
    items.length < (spec.maxItems || 12) ? h('button', { type: 'button', class: 'btn sm ghost', onclick: () => set([...items, blank()]) }, 'Adicionar') : null);
}

function paramControl(clip, key, spec, value) {
  const name = uiLabel(spec.label) || key;
  const set = v => commit({ type: 'updateGraphic', clipId: clip.id, params: { [key]: v } }, `Componente: ${name}`);
  const label = h('label', {}, name);
  let input;
  switch (spec.type) {
    case 'boolean':
      input = h('input', { type: 'checkbox', checked: Boolean(value), onchange: e => set(e.target.checked) });
      break;
    case 'enum':
      input = h('select', { class: 'field', onchange: e => set(e.target.value) }, (spec.options || []).map(o => h('option', { value: o, selected: o === value }, ENUM_PT[o] || o)));
      break;
    case 'point': {
      const p = value || spec.default || {};
      input = h('div', { class: 'gfx-xy' },
        h('span', {}, 'X'), pctInput(p.x, x => set({ ...p, x: x ?? 0 }), 'Horizontal, em % da largura'),
        h('span', {}, 'Y'), pctInput(p.y, y => set({ ...p, y: y ?? 0 }), 'Vertical, em % da altura'), h('span', { class: 'faint' }, '%'));
      break;
    }
    case 'rect': {
      const r = value || spec.default || {};
      input = h('div', { class: 'gfx-rect' }, Object.keys(spec.default || r).map(k => h('label', {}, h('span', {}, RECT_PT[k] || k),
        pctInput(r[k], v => set({ ...r, [k]: v ?? 0 }), `${RECT_PT[k] || k}, em % do quadro`))));
      break;
    }
    case 'strings':
      input = h('textarea', { class: 'field', rows: Math.max(2, Math.min(6, (value || []).length + 1)), placeholder: 'Um por linha',
        onchange: e => set(e.target.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, spec.maxItems || 8)) }, (value || []).join('\n'));
      return h('div', { class: 'ctl2 gfx-block' }, label, input);
    case 'list':
      return h('div', { class: 'ctl2 gfx-block' }, label, listControl(spec, value, set));
    case 'number':
      input = h('input', { type: 'number', class: 'field', value, min: spec.min, max: spec.max, step: spec.step || 'any', onchange: e => set(Number(e.target.value)) });
      break;
    case 'color':
      input = h('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(value || '') ? value : '#ffffff', onchange: e => set(e.target.value) });
      break;
    case 'text':
      input = h('textarea', { class: 'field', rows: 2, onchange: e => set(e.target.value) }, value ?? '');
      break;
    case 'string':
      input = h('input', { type: 'text', class: 'field', value: value ?? '', onchange: e => set(e.target.value) });
      break;
    default: // tipo novo sem controle próprio: JSON editável, como antes
      input = h('textarea', { class: 'field', rows: 3, onchange: e => { try { set(JSON.parse(e.target.value)); } catch { toast(`Valor inválido em "${name}"`, true); } } }, JSON.stringify(value, null, 1));
  }
  return h('div', { class: 'ctl2' }, label, h('div', { class: 'row' }, input));
}

export function graphicSections(clip, section) {
  const lib = G();
  const comp = lib?.COMPONENTS[clip.component];
  if (!comp) return [h('div', { class: 'note' }, `Componente desconhecido: ${clip.component}`)];
  const params = clip.params || {};
  const theme = clip.theme || {};
  return [
    section('graphic', comp.label, [
      h('div', { class: 'gfx-params', title: comp.description }, Object.entries(comp.params).map(([k, spec]) => paramControl(clip, k, spec, params[k]))),
      h('div', { class: 'ctl2' }, h('label', {}, 'Trocar por'), h('div', { class: 'row' },
        h('select', { class: 'field', onchange: e => commit({ type: 'updateGraphic', clipId: clip.id, component: e.target.value }, 'Componente trocado') },
          Object.values(lib.COMPONENTS).map(c => h('option', { value: c.id, selected: c.id === clip.component }, c.label)))))
    ]),
    section('graphic-theme', 'Cores e fonte', [
      ...[['accent', 'Acento'], ['accent2', 'Acento 2'], ['ink', 'Texto'], ['panel', 'Painel']].map(([k, l]) => h('div', { class: 'ctl2' }, h('label', {}, l), h('div', { class: 'row' },
        h('input', { type: 'color', value: /^#[0-9a-f]{6}$/i.test(theme[k] || lib.DEFAULT_THEME[k] || '') ? (theme[k] || lib.DEFAULT_THEME[k]) : '#ffffff', onchange: e => commit({ type: 'updateGraphic', clipId: clip.id, theme: { [k]: e.target.value } }, 'Cor do componente') })))),
      h('div', { class: 'ctl2' }, h('label', {}, 'Fonte'), h('div', { class: 'row' },
        h('select', { class: 'field', onchange: e => commit({ type: 'updateGraphic', clipId: clip.id, theme: { fontDisplay: e.target.value } }, 'Fonte do componente') },
          // a fonte de títulos da marca (e a que o clipe já usa) aparecem junto das três da casa
          [...new Set(['Inter', 'EB Garamond', 'JetBrains Mono', state.timeline?.brand?.fonts?.heading, theme.fontDisplay].filter(Boolean))].map(f => h('option', { value: f, selected: (theme.fontDisplay || lib.DEFAULT_THEME.fontDisplay) === f }, f)))))
    ], { open: false })
  ];
}

/* ------------------------------------------------------------------ painel de produção (diretor) */

async function loadStyles() {
  try { ui.styles = (await api(`/projects/${state.projectId}/director/style_list_profiles`, { method: 'POST', json: {} })).profiles || []; }
  catch { ui.styles = []; }
  document.dispatchEvent(new CustomEvent('cs-director-render'));
}

async function loadEvidence() {
  ui.busy = true;
  document.dispatchEvent(new CustomEvent('cs-director-render'));
  try { ui.evidence = await api(`/projects/${state.projectId}/director/review_get_evidence`, { method: 'POST', json: { transcriptLimit: 12 } }); ui.evidenceRev = ui.evidence.revision; }
  catch (err) { toast(err.message, true); }
  ui.busy = false;
  document.dispatchEvent(new CustomEvent('cs-director-render'));
}

/**
 * Bloco do Diretor para a aba de produção: direção do plano ativo (o estilo aparece só para leitura: quem
 * escolhe é o agente, pelo gênero do vídeo), passagens A–E e a evidência objetiva da revisão. Para quem edita,
 * cor fica no Look do inspetor e fonte/cores de texto no kit de marca.
 */
export function directorPanel(production) {
  if (!state.projectId) return null;
  if (!ui.styles) { ui.styles = []; loadStyles(); }
  const plan = (production?.plans || []).find(p => p.active) || null;
  const dir = plan?.direction || null;
  const passes = production?.passes || [];
  const ev = ui.evidence && ui.evidenceRev === state.timeline?.revision ? ui.evidence : null;
  const kv = (k, v) => (v ? [h('dt', {}, k), h('dd', {}, String(v))] : []);
  return h('div', { class: 'dir-panel' },
    h('div', { class: 'lib-head' }, h('b', {}, 'Direção')),
    dir
      ? h('dl', { class: 'dir-kv' }, ...kv('Estilo', (ui.styles || []).find(s => s.id === dir.styleProfile)?.name || dir.styleProfile), ...kv('Objetivo', dir.goal || plan.objective), ...kv('Público', dir.audience), ...kv('Ritmo', dir.pace))
      : h('div', { class: 'note' }, plan ? 'O plano ativo não define direção.' : 'Nenhum plano ainda.'),
    passes.length ? h('div', { class: 'dir-passes' }, passes.map(p => h('div', { class: `dir-pass${p.done ? ' done' : ''}`, title: p.at ? `Aplicada em ${new Date(p.at).toLocaleString('pt-BR')}` : 'Pendente' }, h('b', {}, p.id), p.label))) : null,
    h('div', { class: 'lib-head' }, h('b', {}, 'Medições da timeline'), h('button', { class: 'btn sm', disabled: ui.busy, title: 'Mede cortes, ritmo, silêncios, repetições, densidade de gráficos e efeitos, e a música contra a voz', onclick: loadEvidence }, ui.busy ? 'Medindo…' : ev ? 'Atualizar' : 'Medir')),
    ev ? h('div', {},
      h('dl', { class: 'dir-kv' },
        ...kv('Cortes', ev.editorial?.cutCount),
        ...kv('Planos', ev.editorial ? `${ev.editorial.pacing.shots} · média ${ev.editorial.pacing.avgShot}s · maior ${ev.editorial.pacing.maxShot}s` : null),
        ...kv('Fala', ev.editorial ? `${ev.editorial.wordsPerMinute} palavras/min` : null),
        ...kv('Gráficos', ev.visual ? `${ev.visual.graphics.length} (${ev.visual.graphicsPerMinute}/min)` : null),
        ...kv('Legendas', ev.visual ? `${ev.visual.captions.count}${ev.visual.captions.kinetic ? ` · ${ev.visual.captions.kinetic} palavra a palavra` : ''}` : null),
        ...kv('Voz', ev.audio?.voiceLufs != null ? `${ev.audio.voiceLufs} LUFS` : null),
        ...kv('Música', ev.audio?.music?.[0]?.dbUnderVoiceWhileSpeaking != null ? `${ev.audio.music[0].dbUnderVoiceWhileSpeaking} dB abaixo da voz (meta ${ev.audio.musicTargetDbUnderVoice})` : null),
        ...kv('Efeitos', ev.audio ? `${ev.audio.sfx.length} (${ev.audio.sfxPerMinute}/min)` : null)),
      ev.issues.length
        ? ev.issues.slice(0, 12).map(i => h('div', { class: `dir-issue ${i.severity}`, style: { cursor: i.timeRange ? 'pointer' : 'default' }, onclick: async () => { if (!i.timeRange) return; const { setPlayhead } = await import('./store.js'); setPlayhead(Array.isArray(i.timeRange) ? i.timeRange[0] : i.timeRange.start); } }, i.message))
        : h('div', { class: 'note' }, 'Nenhum desvio mensurável.'))
      : null);
}

export function onDirectorRender(fn) { document.addEventListener('cs-director-render', fn); }
