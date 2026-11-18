// Desempenho: os números do canal e de cada vídeo, lidos da API de métricas da rede com a conta que o usuário conectou
// (hoje, YouTube Analytics). O servidor guarda o último retrato em disco; esta tela só desenha.
//
// Regras dos gráficos: uma série por gráfico e um eixo só; linha fina com área suave; grade discreta; cursor que encontra
// o dia (ou o instante) mais próximo; os mesmos valores numa tabela para quem não usa o ponteiro. A cor da série é uma só
// (validada contra as superfícies do app); verde e vermelho ficam reservados para "melhorou / piorou", sempre com sinal.
import { h, put, api, cleanUiErrorMessage, fmtDur, desktopOpenExternal } from './store.js';
import { icon } from './icons.js';
import { openModal, hint, iconEl, chip, ago } from './ui.js';

const call = (action, args = {}) => api('/publishing', { json: { action, ...args } });
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const btn = (label, onclick, { cls = '', ic = null, title = null, disabled = false } = {}) =>
  h('button', { type: 'button', class: `btn${cls ? ` ${cls}` : ''}`, title, disabled, onclick }, ic ? iconEl(ic, 14) : null, label ? h('span', {}, label) : null);

/* ── números ── */
const nf = new Intl.NumberFormat('pt-BR');
const nfCompact = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
const nfDec = digits => new Intl.NumberFormat('pt-BR', { maximumFractionDigits: digits });
/** 1.284 · 12,9 mil · 4,2 mi */
export const fmtCount = n => { const v = Number(n) || 0; return Math.abs(v) < 10000 ? nf.format(Math.round(v)) : nfCompact.format(v); };
const fmtWatch = minutes => { const m = Number(minutes) || 0; if (m < 90) return `${nf.format(Math.round(m))} min`; const hrs = m / 60; return `${nfDec(hrs < 100 ? 1 : 0).format(hrs)} h`; };
const fmtPct = (v, digits = 0) => `${nfDec(digits).format(Number(v) || 0)}%`;
const fmtSigned = n => { const v = Math.round(Number(n) || 0); return `${v > 0 ? '+' : v < 0 ? '−' : ''}${fmtCount(Math.abs(v))}`; };
const fmtDay = (key, opts = { day: 'numeric', month: 'short' }) => new Date(`${key}T12:00:00`).toLocaleDateString('pt-BR', opts).replace(/\./g, '');
const PERIODS = [[7, '7 dias'], [28, '28 dias'], [90, '90 dias'], [365, '1 ano']];
const periodName = days => (days === 365 ? 'ano anterior' : `${days} dias anteriores`);

/* ── SVG ── */
const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v); else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c); // texto entra como nó de texto
  return el;
}
/** Degraus limpos para o eixo de valores (1, 2, 2,5, 5 × potência de dez). */
function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map(m => m * pow).find(step => step >= raw - 1e-12);
}

/* ── balão de leitura (um só para a tela toda) ── */
let tipEl = null;
function showTip(x, y, value, label, extra) {
  if (!tipEl) { tipEl = h('div', { class: 'pv-tip', role: 'status' }); document.body.append(tipEl); }
  put(tipEl, h('b', {}, value), label ? h('span', {}, label) : null, extra ? h('span', { class: 'faint' }, extra) : null);
  tipEl.hidden = false;
  const w = tipEl.offsetWidth, ht = tipEl.offsetHeight;
  tipEl.style.left = `${Math.max(6, Math.min(x + 14, window.innerWidth - w - 6))}px`;
  tipEl.style.top = `${y - ht - 12 < 6 ? y + 16 : y - ht - 12}px`;
}
const hideTip = () => { if (tipEl) tipEl.hidden = true; };
document.addEventListener('scroll', hideTip, true);

/**
 * Linha de uma série, com área suave. points: [{ value, label (texto do balão), tick (rótulo no eixo x), extra }].
 * bands: trechos marcados [{ from, to (índices), tone: 'drop' | 'peak', label }]. A leitura segue o ponteiro ou as setas.
 */
function lineChart({ points, format, tickFormat = format, name, height = 190, bands = [], floor = null }) {
  const host = h('div', { class: 'pv-chart', style: { height: `${height}px` } });
  let active = -1, geometry = null;
  function draw() {
    const width = host.clientWidth;
    if (!width || !points.length) return;
    const padL = 46, padR = 16, padT = 14, padB = 24, plotW = Math.max(10, width - padL - padR), plotH = height - padT - padB;
    const values = points.map(p => p.value);
    const hi = Math.max(floor ?? 0, ...values, 0), lo = Math.min(0, ...values);
    const step = niceStep((hi - lo) / 4 || 1);
    const top = Math.max(step, Math.ceil(hi / step - 1e-9) * step), bottom = Math.floor(lo / step + 1e-9) * step;
    const x = i => padL + (points.length === 1 ? plotW / 2 : i / (points.length - 1) * plotW);
    const y = v => padT + (top - v) / (top - bottom) * plotH;
    geometry = { x, y, padL, plotW, padT, plotH };
    const ticks = [];
    for (let v = bottom; v <= top + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
    // rótulos do eixo x: primeiro, último e até três no meio, sem encostar
    const want = Math.max(2, Math.min(5, Math.floor(plotW / 110) + 1)), marks = new Set([0, points.length - 1]);
    for (let k = 1; k < want - 1; k++) marks.add(Math.round(k * (points.length - 1) / (want - 1)));
    const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
    const area = `${path}L${x(points.length - 1).toFixed(1)},${y(0).toFixed(1)}L${x(0).toFixed(1)},${y(0).toFixed(1)}Z`;
    const last = points.length - 1;
    const cross = s('line', { class: 'pv-cross', y1: padT, y2: padT + plotH, visibility: 'hidden' });
    const dot = s('circle', { class: 'pv-dot', r: 4.5, visibility: 'hidden' });
    const svg = s('svg', { class: 'pv-svg', width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', tabindex: 0,
      'aria-label': `${name}. Use as setas para ler cada ponto; os mesmos valores estão na tabela.` },
      ticks.map(v => s('line', { class: v === 0 ? 'pv-axis' : 'pv-grid', x1: padL, x2: padL + plotW, y1: y(v), y2: y(v) })),
      ticks.map(v => s('text', { class: 'pv-tick', x: padL - 8, y: y(v) + 3.5, 'text-anchor': 'end' }, tickFormat(v))),
      [...marks].sort((a, b) => a - b).map(i => s('text', { class: 'pv-tick', x: x(i), y: height - 6, 'text-anchor': i === 0 ? 'start' : i === last ? 'end' : 'middle' }, points[i].tick ?? points[i].label)),
      bands.map(b => s('g', { class: `pv-band ${b.tone}` },
        s('rect', { x: x(b.from), y: padT, width: Math.max(3, x(b.to) - x(b.from)), height: plotH }),
        b.label ? s('text', { x: Math.min(padL + plotW - 18, Math.max(padL + 18, (x(b.from) + x(b.to)) / 2)), y: padT + 11, 'text-anchor': 'middle' }, b.label) : null)),
      s('path', { class: 'pv-area', d: area }),
      s('path', { class: 'pv-line', d: path }),
      s('circle', { class: 'pv-end', cx: x(last), cy: y(points[last].value), r: 4 }),
      cross, dot);
    const show = i => {
      active = Math.max(0, Math.min(last, i));
      const p = points[active], cx = x(active), cy = y(p.value);
      cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', cx); dot.setAttribute('cy', cy); dot.setAttribute('visibility', 'visible');
      const box = svg.getBoundingClientRect();
      showTip(box.left + cx, box.top + cy, format(p.value), p.label, p.extra);
    };
    const hide = () => { active = -1; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); };
    svg.addEventListener('pointermove', e => { const box = svg.getBoundingClientRect(); show(Math.round((e.clientX - box.left - padL) / plotW * last)); });
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('focus', () => { if (svg.matches(':focus-visible')) show(last); });
    svg.addEventListener('keydown', e => {
      const jump = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
      if (jump === undefined) return;
      e.preventDefault();
      show(jump === -Infinity ? 0 : jump === Infinity ? last : (active < 0 ? last : active) + jump);
    });
    put(host, svg);
  }
  // redesenha só quando a largura muda, fora do ciclo do observador (evita o aviso de laço do ResizeObserver)
  let drawnWidth = -1;
  const redraw = () => { if (!host.isConnected) return; const w = host.clientWidth; if (w === drawnWidth) return; drawnWidth = w; draw(); };
  const observer = new ResizeObserver(() => { if (host.isConnected) requestAnimationFrame(redraw); else { observer.disconnect(); hideTip(); } });
  observer.observe(host);
  requestAnimationFrame(redraw);
  return host;
}

/** A tabela por trás do gráfico: os mesmos valores, para ler sem ponteiro. */
const tableView = (head, rows) => h('div', { class: 'pv-table-wrap' }, h('table', { class: 'pv-table' },
  h('thead', {}, h('tr', {}, head.map(text => h('th', {}, text)))), h('tbody', {}, rows.map(cells => h('tr', {}, cells.map((text, i) => h(i ? 'td' : 'th', i ? {} : { scope: 'row' }, text)))))));

/** Cartão de gráfico: título, alternância gráfico/tabela e o conteúdo. */
function chartCard({ title, note = null, chart, table }) {
  let asTable = false;
  const body = h('div', { class: 'pv-card-body' });
  const toggle = h('button', { type: 'button', class: 'btn ghost sm', 'aria-pressed': 'false', onclick: () => { asTable = !asTable; paint(); } });
  const paint = () => { hideTip(); put(body, asTable ? table() : chart()); toggle.textContent = asTable ? 'Gráfico' : 'Tabela'; toggle.setAttribute('aria-pressed', String(asTable)); };
  paint();
  return h('figure', { class: 'pv-card' }, h('figcaption', {}, h('b', {}, title), note ? h('span', {}, note) : null, h('span', { class: 'sp' }), table ? toggle : null), body);
}

/** Minigráfico do cartão de número: a tendência do período, discreta. */
function sparkline(values) {
  if (!values || values.length < 3) return null;
  const w = 76, ht = 24, hi = Math.max(...values), lo = Math.min(...values), span = hi - lo || 1;
  const pt = (v, i) => `${(2 + i / (values.length - 1) * (w - 6)).toFixed(1)},${(ht - 3 - (v - lo) / span * (ht - 6)).toFixed(1)}`;
  const end = pt(values[values.length - 1], values.length - 1).split(',');
  return s('svg', { class: 'pv-spark', width: w, height: ht, viewBox: `0 0 ${w} ${ht}`, 'aria-hidden': 'true' }, s('polyline', { points: values.map(pt).join(' ') }), s('circle', { cx: end[0], cy: end[1], r: 2.5 }));
}

/**
 * Cartão de número: rótulo, valor, variação contra o período anterior (com sinal; a cor só reforça) e tendência.
 * `pick` torna o cartão a escolha do que o gráfico mostra.
 */
function statTile({ label, value, sub = null, current = null, previous = null, versus = '', goodUp = true, trend = null, on = false, pick = null }) {
  let delta = null;
  if (previous > 0 && Number.isFinite(current)) {
    const ratio = (current - previous) / previous, flat = Math.abs(ratio) < 0.005, up = ratio > 0;
    const text = flat ? 'igual' : `${up ? '▲' : '▼'} ${fmtPct(Math.abs(ratio) * 100, Math.abs(ratio) < 0.1 ? 1 : 0)}`;
    delta = h('span', { class: `pv-delta${flat ? '' : up === goodUp ? ' good' : ' bad'}`, title: flat ? `Igual aos ${versus}` : `${fmtPct(Math.abs(ratio) * 100, 1)} ${up ? 'acima' : 'abaixo'} dos ${versus}` }, text);
  }
  const inner = [h('span', { class: 'pv-tile-label' }, label), h('b', {}, value), h('span', { class: 'pv-tile-foot' }, delta, sub ? h('span', {}, sub) : null, h('span', { class: 'sp' }), trend ? sparkline(trend) : null)];
  return pick ? h('button', { type: 'button', class: `pv-tile pick${on ? ' on' : ''}`, 'aria-pressed': String(on), onclick: pick }, inner) : h('div', { class: 'pv-tile' }, inner);
}

/** Barras em ordem, uma cor só: o nome, a barra e o número em cada linha. rows: [{ label, sub, value, display, tip, pick }]. */
function rankedBars(rows) {
  const max = Math.max(1, ...rows.map(r => r.value));
  return h('div', { class: 'pv-rank' }, rows.map(r => {
    const tip = e => { const box = e.currentTarget.getBoundingClientRect(); showTip(e.clientX || box.left + 40, e.clientY || box.top, r.tip?.[0] ?? r.display, r.tip?.[1] ?? r.label, r.tip?.[2]); };
    // a barra ocupa até 82% da linha para o número caber logo depois da ponta
    const content = [h('span', { class: 'pv-rank-name' }, h('b', {}, r.label), r.sub ? h('span', {}, r.sub) : null),
      h('span', { class: 'pv-bar' }, h('i', { style: { width: `${Math.max(r.value > 0 ? 1 : 0, r.value / max * 82)}%` } }), h('span', { class: 'pv-rank-value' }, r.display))];
    const events = { onpointermove: tip, onpointerleave: hideTip, onfocus: tip, onblur: hideTip };
    return r.pick ? h('button', { type: 'button', class: 'pv-rank-row pick', onclick: () => { hideTip(); r.pick(); }, ...events }, content) : h('div', { class: 'pv-rank-row', tabindex: 0, ...events }, content);
  }));
}
const sourceRows = sources => sources.slice(0, 7).map(src => ({ label: src.label, value: src.views, display: fmtPct(src.share * 100, src.share < 0.1 ? 1 : 0), tip: [`${fmtCount(src.views)} visualizações`, src.label, `${fmtWatch(src.watchMinutes)} assistidos`] }));

const hero = (ic, title, text, ...actions) => h('div', { class: 'pg-hero' }, h('span', { class: 'pg-hero-mark' }, iconEl(ic, 26)), h('b', {}, title), text ? h('span', {}, text) : null, actions.filter(Boolean).length ? h('div', { class: 'row' }, actions) : null);
const NOTE = 'Os números vêm do YouTube Analytics com a sua conta e ficam guardados só neste computador. A rede leva até dois dias para fechar cada dia, por isso o período termina anteontem. Impressões e taxa de cliques da miniatura não são oferecidas pela API: essas duas continuam no YouTube Studio.';

/* ══════════════ Um vídeo: números, retenção, fontes ══════════════ */

/** Trechos da curva onde o público saiu ou voltou, como faixas do gráfico. */
function retentionBands(points, insights, duration) {
  const indexAt = seconds => { let best = 0; points.forEach((pt, i) => { if (Math.abs(pt.ratio * duration - seconds) < Math.abs(points[best].ratio * duration - seconds)) best = i; }); return best; };
  const pts = change => `${Math.round(Math.abs(change) * 100)} pts`;
  // trechos vizinhos do mesmo tipo viram um só; só o maior de cada tipo ganha número (os outros ficam só sombreados)
  const merged = [];
  for (const [list, tone] of [[insights?.drops, 'drop'], [insights?.peaks, 'peak']]) {
    const bands = (list || []).map(b => ({ from: indexAt(b.at), to: indexAt(b.until), tone, change: Math.abs(b.change) })).sort((a, b) => a.from - b.from);
    const out = [];
    for (const b of bands) { const last = out[out.length - 1]; if (last && b.from <= last.to + 1) { last.to = Math.max(last.to, b.to); last.change += b.change; } else out.push({ ...b }); }
    const top = out.reduce((best, b) => (!best || b.change > best.change ? b : best), null);
    if (top) top.label = `${tone === 'drop' ? '−' : '+'}${pts(top.change)}`;
    merged.push(...out);
  }
  const [drop, peak] = ['drop', 'peak'].map(tone => merged.find(b => b.tone === tone && b.label));
  if (drop && peak && Math.abs((drop.from + drop.to) - (peak.from + peak.to)) / 2 < points.length * 0.14) delete peak.label; // perto demais: um rótulo só
  return merged;
}
const relativeText = value => (value === null || value === undefined ? null : value >= 0.6 ? 'acima de vídeos parecidos' : value <= 0.4 ? 'abaixo de vídeos parecidos' : 'na média de vídeos parecidos');

/** A curva de retenção de um vídeo: quanto do público ainda assiste em cada instante. */
export function retentionCard(retention, duration, { height = 210 } = {}) {
  const points = retention.points.map(pt => ({ value: pt.watch * 100, label: `em ${fmtDur(pt.ratio * duration)}`, tick: fmtDur(pt.ratio * duration), extra: relativeText(pt.relative), ratio: pt.ratio }));
  const ins = retention.insights;
  const facts = ins ? [`${fmtPct(ins.intro.watch * 100)} passam de ${fmtDur(ins.intro.at)}`, ins.drops.length ? `maior queda em ${fmtDur([...ins.drops].sort((a, b) => b.change - a.change)[0].at)}` : null, `${fmtPct(ins.end.watch * 100)} chegam ao fim`].filter(Boolean) : [];
  return h('div', { class: 'pv-stack' },
    chartCard({ title: 'Retenção', note: 'quanto do público ainda assiste',
      chart: () => lineChart({ points, format: v => fmtPct(v), name: 'Retenção do público ao longo do vídeo', height, floor: 100, bands: retentionBands(retention.points, ins, duration) }),
      table: () => tableView(['Instante', 'Ainda assistindo'], points.filter((_, i) => i % Math.max(1, Math.round(points.length / 25)) === 0 || i === points.length - 1).map(p => [p.tick, fmtPct(p.value, 1)])) }),
    facts.length ? h('div', { class: 'pb-facts' }, facts.map(text => chip(text, '', { plain: true }))) : null);
}

export function openVideoInsights({ accountId, videoId, title = '' } = {}) {
  let closed = false, report = null, busy = false;
  const body = h('div', { class: 'pb pv in-modal' }), footer = h('div', { class: 'row', style: { width: '100%' } });
  const dlg = openModal({ title: title || 'Desempenho do vídeo', width: 'min(780px, 95vw)', body, footer, onClose: () => { closed = true; hideTip(); } });
  dlg.modal.classList.add('pb-modal');
  async function load(refresh = false) {
    busy = true; paint();
    try { report = await call('video-performance', { accountId, videoId, refresh }); }
    catch (err) { if (!report) report = { error: cleanUiErrorMessage(err) }; }
    busy = false;
    if (!closed) paint();
  }
  function paint() {
    put(footer, report?.studioUrl ? btn('Abrir no Studio', () => desktopOpenExternal(report.studioUrl), { cls: 'ghost', ic: 'external' }) : null,
      report?.url ? btn('Abrir o vídeo', () => desktopOpenExternal(report.url), { cls: 'ghost', ic: 'external' }) : null, h('span', { class: 'sp' }),
      report && !report.error ? btn(busy ? 'Atualizando…' : 'Atualizar', () => load(true), { ic: 'refresh', disabled: busy }) : null, btn('Fechar', () => dlg.close(), { cls: 'primary' }));
    if (!report) return put(body, h('div', { class: 'pg-skel' }, h('i'), h('i'), h('i')));
    if (report.error) return put(body, h('div', { class: 'pg-empty' }, h('span', {}, report.error), btn('Tentar de novo', () => { report = null; load(); }, { cls: 'sm' })));
    const t = report.totals, titleEl = dlg.modal.querySelector('header b');
    if (titleEl && report.title) titleEl.textContent = report.title;
    const daily = report.daily || [];
    body.classList.toggle('is-loading', busy);
    put(body,
      h('div', { class: 'pv-meta' }, [report.publishedAt ? `Publicado em ${new Date(report.publishedAt).toLocaleDateString('pt-BR', { day: 'numeric', month: 'short', year: 'numeric' }).replace(/\./g, '')}` : null, report.durationSeconds ? fmtDur(report.durationSeconds) : null].filter(Boolean).join(' · '),
        report.stale ? chip(`dados de ${ago(report.fetchedAt)}`, 'warn', { title: report.staleReason }) : null),
      h('div', { class: 'pv-tiles' },
        statTile({ label: 'Visualizações', value: fmtCount(t.views) }),
        statTile({ label: 'Tempo assistido', value: fmtWatch(t.watchMinutes) }),
        statTile({ label: 'Média assistida', value: fmtPct(t.averageViewPercentage), sub: `${fmtDur(t.averageViewDuration)} por visualização` }),
        statTile({ label: 'Inscritos', value: fmtSigned(t.subscribersNet), sub: t.likes ? `${fmtCount(t.likes)} curtidas` : null })),
      report.retention ? retentionCard(report.retention, report.durationSeconds || 0) : h('div', { class: 'pg-empty' }, h('span', {}, 'A rede ainda não tem a curva de retenção deste vídeo. Ela aparece depois das primeiras visualizações.')),
      daily.length > 2 ? chartCard({ title: 'Visualizações por dia', note: 'últimos 28 dias',
        chart: () => lineChart({ points: daily.map(d => ({ value: d.views, label: fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short' }), tick: fmtDay(d.day) })), format: fmtCount, name: 'Visualizações do vídeo por dia', height: 150 }),
        table: () => tableView(['Dia', 'Visualizações', 'Tempo assistido'], daily.map(d => [fmtDay(d.day), fmtCount(d.views), fmtWatch(d.watchMinutes)])) }) : null,
      report.sources?.length ? h('figure', { class: 'pv-card' }, h('figcaption', {}, h('b', {}, 'De onde veio o público')), rankedBars(sourceRows(report.sources))) : null);
  }
  load();
  return dlg;
}

/* ══════════════ O canal ══════════════ */

const METRICS = {
  views: { label: 'Visualizações', title: 'Visualizações por dia', pick: d => d.views, format: fmtCount, column: 'Visualizações' },
  watch: { label: 'Tempo assistido', title: 'Tempo assistido por dia', pick: d => d.watchMinutes, format: fmtWatch, column: 'Tempo assistido' },
  subs: { label: 'Inscritos', title: 'Inscritos por dia (ganhos menos perdidos)', pick: d => d.subscribersNet, format: fmtSigned, column: 'Saldo de inscritos' }
};

/**
 * A visão "Desempenho" da página Publicação. `setData(overview)` entrega as contas; o resto é buscado aqui.
 * onConnect(network) abre a conexão de conta; onOpenPublication(id) abre a publicação local de um vídeo.
 */
export function insightsView({ onConnect } = {}) {
  let over = null, accountId = lsGet('cs.insights.account', ''), days = Number(lsGet('cs.insights.days', '28')) || 28, metric = lsGet('cs.insights.metric', 'views');
  let report = null, error = null, loading = false, token = 0, fetchedKey = '';
  if (!METRICS[metric]) metric = 'views';
  const filters = h('div', { class: 'pv-filters' }), content = h('div', { class: 'pv-body' });
  const el = h('div', { class: 'pv' }, filters, content);

  const apiNets = () => (over?.networks || []).filter(n => n.mode === 'api');
  const accounts = () => (over?.accounts || []).filter(a => apiNets().some(n => n.id === a.provider));
  const account = () => accounts().find(a => a.id === accountId) || null;
  const networkOf = acc => apiNets().find(n => n.id === acc?.provider) || apiNets()[0] || null;
  const usable = acc => Boolean(acc) && acc.status !== 'expired' && acc.capabilities?.analytics === true;

  async function fetchReport({ refresh = false } = {}) {
    const acc = account();
    if (!usable(acc)) return;
    const key = `${acc.id}:${days}`, mine = ++token;
    if (key !== fetchedKey) { fetchedKey = key; }
    loading = true; error = null; paint();
    try { const r = await call('performance', { accountId: acc.id, days, refresh }); if (mine !== token) return; report = r; }
    catch (err) { if (mine !== token) return; error = { code: err.data?.code || null, message: cleanUiErrorMessage(err) }; if (report && (report.account?.id !== acc.id || report.days !== days)) report = null; }
    loading = false; paint();
  }
  function setData(next) {
    over = next;
    const list = accounts();
    if (!list.some(a => a.id === accountId)) accountId = (list.find(usable) || list[0])?.id || '';
    const acc = account();
    if (!usable(acc)) { report = null; error = null; fetchedKey = ''; token++; loading = false; return paint(); }
    if (`${acc.id}:${days}` !== fetchedKey) { if (report && (report.account?.id !== acc.id)) report = null; fetchReport(); } else paint();
  }

  function paintFilters() {
    const list = accounts(), acc = account(), ok = usable(acc);
    put(filters,
      list.length > 1 ? h('select', { class: 'field pv-account', 'aria-label': 'Conta', onchange: e => { accountId = e.target.value; lsSet('cs.insights.account', accountId); report = null; setData(over); } },
        list.map(a => h('option', { value: a.id, selected: a.id === accountId }, a.title))) : null,
      ok ? h('div', { class: 'seg pv-period', role: 'group', 'aria-label': 'Período' }, PERIODS.map(([value, label]) => h('button', { type: 'button', class: `seg-btn${value === days ? ' on' : ''}`, 'aria-pressed': String(value === days),
        onclick: () => { if (value === days) return; days = value; lsSet('cs.insights.days', String(days)); fetchReport(); } }, label))) : null,
      h('span', { class: 'sp' }),
      ok && report ? h('span', { class: 'pv-range', title: `As variações comparam com os ${periodName(report.days)}.` }, `${fmtDay(report.from)} – ${fmtDay(report.to, { day: 'numeric', month: 'short', year: 'numeric' })}`, h('span', { class: 'faint' }, ' · vs. período anterior')) : null,
      ok && report?.stale ? chip(`dados de ${ago(report.fetchedAt)}`, 'warn', { title: report.staleReason }) : null,
      ok ? h('button', { type: 'button', class: 'btn icon sm ghost', title: 'Atualizar os números', 'aria-label': 'Atualizar os números', disabled: loading, html: icon('refresh', 14), onclick: () => fetchReport({ refresh: true }) }) : null,
      ok ? hint(NOTE, 'De onde vêm os números') : null);
    filters.hidden = !filters.childElementCount || (!ok && list.length < 2);
  }

  function paint() {
    if (!over) return put(content, h('div', { class: 'pg-skel' }, h('i'), h('i')));
    paintFilters();
    hideTip();
    const acc = account(), net = networkOf(acc);
    content.classList.toggle('is-loading', loading && Boolean(report));
    if (!acc) return put(content, hero('insight', 'Veja como seus vídeos estão indo', 'Conecte a conta do canal para acompanhar visualizações, tempo assistido, inscritos e a retenção de cada vídeo.', net ? btn('Conectar', () => onConnect?.(net), { cls: 'primary', ic: 'link' }) : null));
    if (acc.status === 'expired') return put(content, hero('alert', 'A conexão expirou', 'Conecte a conta de novo para voltar a ver os números.', btn('Reconectar', () => onConnect?.(net), { cls: 'primary' })));
    if (!acc.capabilities?.analytics) return put(content, hero('lock', 'Falta a permissão de métricas', 'Esta conta foi conectada sem “Ver o desempenho do canal”. Conecte de novo com a opção marcada.', btn('Conectar de novo', () => onConnect?.(net), { cls: 'primary' })));
    if (error && !report) {
      if (error.code === 'API_DISABLED') return put(content, hero('alert', 'Ative a YouTube Analytics API', 'No seu projeto do Google Cloud, abra APIs e serviços › Biblioteca, procure “YouTube Analytics API” e clique em Ativar. Leva um minuto.',
        net?.setup?.console ? btn('Abrir o Google Cloud', () => desktopOpenExternal(net.setup.console), { ic: 'external' }) : null, btn('Tentar de novo', () => fetchReport({ refresh: true }), { cls: 'primary' })));
      return put(content, h('div', { class: 'pg-empty' }, h('span', {}, error.message), btn('Tentar de novo', () => fetchReport({ refresh: true }), { cls: 'sm' })));
    }
    if (!report) return put(content, h('div', { class: 'pg-skel' }, h('i'), h('i'), h('i')));

    const t = report.totals, p = report.previous, daily = report.daily || [], versus = periodName(report.days), m = METRICS[metric];
    const choose = id => () => { metric = id; lsSet('cs.insights.metric', id); paint(); };
    const series = id => daily.map(METRICS[id].pick);
    const tiles = h('div', { class: 'pv-tiles' },
      statTile({ label: 'Visualizações', value: fmtCount(t.views), current: t.views, previous: p.views, versus, trend: series('views'), on: metric === 'views', pick: choose('views') }),
      statTile({ label: 'Tempo assistido', value: fmtWatch(t.watchMinutes), current: t.watchMinutes, previous: p.watchMinutes, versus, trend: series('watch'), on: metric === 'watch', pick: choose('watch') }),
      statTile({ label: 'Inscritos', value: fmtSigned(t.subscribersNet), current: t.subscribersNet, previous: p.subscribersNet, versus, trend: series('subs'), on: metric === 'subs', pick: choose('subs') }),
      statTile({ label: 'Média assistida', value: fmtPct(t.averageViewPercentage), sub: `${fmtDur(t.averageViewDuration)} por visualização`, current: t.averageViewPercentage, previous: p.averageViewPercentage, versus }));
    if (!t.views && !daily.some(d => d.views) && !(report.videos || []).length) {
      return put(content, tiles, hero('insight', 'Ainda sem números neste período', 'Assim que os vídeos do canal tiverem visualizações, elas aparecem aqui.'));
    }
    // tempo assistido: o eixo em horas quando os dias passam de hora e meia, para os degraus saírem redondos (10 h, 20 h…)
    const inHours = metric === 'watch' && Math.max(0, ...daily.map(d => d.watchMinutes)) >= 90;
    const points = daily.map(d => ({ value: inHours ? m.pick(d) / 60 : m.pick(d), label: fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short' }), tick: fmtDay(d.day) }));
    const valueFormat = inHours ? v => fmtWatch(v * 60) : m.format;
    const tickFormat = metric === 'watch' ? (inHours ? v => `${nf.format(v)} h` : v => `${nf.format(v)} min`) : metric === 'subs' ? fmtCount : m.format;
    const videos = (report.videos || []).map(v => ({ label: v.title, sub: [v.publishedAt ? fmtDay(v.publishedAt.slice(0, 10), { day: 'numeric', month: 'short', year: 'numeric' }) : null, v.averageViewPercentage ? `${fmtPct(v.averageViewPercentage)} assistido` : null].filter(Boolean).join(' · '),
      value: v.views, display: fmtCount(v.views), tip: [`${fmtCount(v.views)} visualizações`, v.title, `${fmtWatch(v.watchMinutes)} assistidos · ${fmtSigned(v.subscribersGained)} inscritos`],
      pick: () => openVideoInsights({ accountId: acc.id, videoId: v.videoId, title: v.title }) }));
    put(content, tiles,
      daily.length > 1 ? chartCard({ title: m.title,
        chart: () => lineChart({ points, format: valueFormat, tickFormat, name: m.title, height: 210 }),
        table: () => tableView(['Dia', m.column], daily.map(d => [fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short' }), m.format(m.pick(d))])) }) : null,
      h('div', { class: 'pv-cols' },
        h('figure', { class: 'pv-card' }, h('figcaption', {}, h('b', {}, 'Vídeos mais vistos'), h('span', {}, 'no período')), videos.length ? rankedBars(videos) : h('div', { class: 'pv-none' }, 'Nenhum vídeo com visualizações neste período.')),
        h('figure', { class: 'pv-card' }, h('figcaption', {}, h('b', {}, 'De onde vem o público'), h('span', {}, 'parte das visualizações')), report.sources?.length ? rankedBars(sourceRows(report.sources)) : h('div', { class: 'pv-none' }, 'Sem dados de origem neste período.'))));
  }

  /** Mostra uma conta específica (o menu da conta leva direto ao desempenho dela). */
  const showAccount = id => { if (!id || id === accountId) return; accountId = id; lsSet('cs.insights.account', id); report = null; error = null; fetchedKey = ''; if (over) setData(over); };
  return { el, setData, showAccount, refresh: () => fetchReport({ refresh: true }) };
}
