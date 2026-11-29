// Outros formatos: o mesmo vídeo em 9:16, 1:1 e 4:5 de uma vez. Cada versão é um projeto irmão (mídias em hard
// link) com cada clipe reenquadrado pelo reenquadramento contínuo. Mesma ferramenta do MCP (project formats).
import { h, put, api, apiUrl, state, toast, cleanUiErrorMessage } from './store.js';
import { openModal, hint, iconEl } from './ui.js';

const HELP = 'Cada formato vira um projeto próprio, na mesma pasta, sem copiar as mídias. A câmera de cada clipe segue o rosto ou o assunto; textos e legendas se reposicionam. Refazer troca a versão antiga pela atual.';
const RATIO = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] };
const SUB = { '16:9': 'YouTube', '9:16': 'Shorts · Reels · TikTok', '1:1': 'Feed', '4:5': 'Feed do Instagram' };
const openProject = pid => { location.hash = `#/project/${pid}`; };

function shape(format, size) {
  const [a, b] = RATIO[format] || [16, 9];
  const k = size / Math.max(a, b);
  return h('span', { class: 'fmt-shape', style: { width: `${Math.round(a * k)}px`, height: `${Math.round(b * k)}px` } });
}

/**
 * @param {{ projectId?: string, onChange?: () => void }} [opts]
 */
export async function openFormatsDialog({ projectId = state.projectId, onChange } = {}) {
  if (!projectId) return;
  const own = state.projectId === projectId ? state.project : null;
  // numa versão, o diálogo trabalha sobre o original
  const sourceId = own?.formatOf?.projectId || projectId;
  const fromVersion = sourceId !== projectId;
  let data = null, error = null, closed = false, timer = 0;
  const pick = new Set();

  const body = h('div', { class: 'fv' });
  const footer = h('div', { class: 'vc-foot' });
  const dlg = openModal({ title: 'Outros formatos', width: 'min(640px, 95vw)', body, footer, onClose: () => { closed = true; clearTimeout(timer); } });
  dlg.modal.classList.add('pb-modal', 'fv-modal');
  dlg.modal.querySelector('header > b')?.after(hint(HELP, 'Outros formatos'));

  const running = () => data?.state === 'running';
  const current = () => data?.current || '16:9';
  const versionOf = f => (data?.versions || []).find(v => v.format === f);

  function card(f) {
    const v = versionOf(f), on = pick.has(f), busy = running();
    const work = busy && data.working === f, queued = busy && data.queue?.includes(f);
    const poster = v ? h('img', { class: 'fv-poster', alt: '', draggable: false, loading: 'lazy',
      src: apiUrl(`/projects/${encodeURIComponent(v.projectId)}/frame?t=${(data.posterAt || 1).toFixed(2)}&w=220&v=${encodeURIComponent(v.updatedAt || '')}`) }) : null;
    poster?.addEventListener('error', () => poster.remove());
    return h('div', { class: `fv-card${on ? ' on' : ''}${v ? ' made' : ''}${work ? ' work' : ''}`, dataset: { format: f } },
      h('button', { type: 'button', class: 'fv-pick', 'aria-pressed': String(on), disabled: busy,
        title: v ? 'Refazer esta versão a partir do vídeo atual' : `Criar a versão ${f}`,
        onclick: () => { on ? pick.delete(f) : pick.add(f); paint(); } },
        h('span', { class: 'fv-frame', style: { aspectRatio: (RATIO[f] || [16, 9]).join(' / ') } }, poster || shape(f, 30),
          work ? h('span', { class: 'fv-busy' }, h('span', { class: 'spin sm' })) : null),
        h('span', { class: 'fv-label' }, h('b', {}, data.labels[f] || f), h('span', { class: 'mono' }, f)),
        h('span', { class: 'fv-sub' }, work ? `${Math.round((data.itemProgress || 0) * 100)}%` : queued && !work ? 'Na fila' : v ? (on ? 'Refazer' : 'Pronta') : SUB[f]),
        h('span', { class: 'fv-check', 'aria-hidden': 'true' }, iconEl('check', 12))),
      v && !busy ? h('button', { type: 'button', class: 'btn sm ghost fv-open', onclick: () => { dlg.close(); openProject(v.projectId); } }, 'Abrir', iconEl('right', 12)) : null);
  }

  function resultLine() {
    const rs = data?.state === 'done' ? data.results || [] : [];
    if (!rs.length) return null;
    const skipped = rs.flatMap(r => (r.skipped || []).map(s => `${r.format}: ${s.label} — ${s.reason}`));
    const n = rs.reduce((a, r) => a + (r.reframed || 0), 0);
    return h('div', { class: `fv-note${skipped.length ? ' warn' : ''}`, title: skipped.join('\n') || null },
      iconEl(skipped.length ? 'alert' : 'check', 13),
      h('span', {}, `${rs.length} ${rs.length === 1 ? 'versão pronta' : 'versões prontas'} · ${n} ${n === 1 ? 'clipe reenquadrado' : 'clipes reenquadrados'}${skipped.length ? ` · ${skipped.length} ficou como estava` : ''}`));
  }

  function paint() {
    if (closed) return;
    if (error) { put(body, h('div', { class: 'pn-empty' }, h('b', {}, 'Não deu para abrir'), error)); paintFooter(); return; }
    if (!data) { put(body, h('div', { class: 'fv-grid' }, [0, 1, 2].map(() => h('div', { class: 'fv-card is-skel' })))); paintFooter(); return; }
    const formats = data.available.map(x => x.id).filter(f => f !== current());
    put(body,
      fromVersion ? h('div', { class: 'fv-note' }, iconEl('help', 13), h('span', {}, `As versões saem do original, ${data.title || 'o projeto de origem'}.`),
        h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { dlg.close(); openProject(sourceId); } }, 'Abrir original')) : null,
      h('div', { class: 'fv-grid' }, formats.map(card)),
      data.state === 'failed' ? h('div', { class: 'fv-note warn' }, iconEl('alert', 13), h('span', {}, data.error?.message || 'Falhou.')) : resultLine());
    paintFooter();
  }

  function paintFooter() {
    if (closed) return;
    const vs = data?.versions || [];
    const n = pick.size;
    const info = running()
      ? h('div', { class: 'vc-progress' }, h('span', {}, `Criando ${data.working}`), h('div', { class: 'pn-progress' }, h('i', { style: { width: `${Math.round((data.progress || 0) * 100)}%` } })))
      : null;
    put(footer, info,
      !running() && vs.length ? h('button', { type: 'button', class: 'btn ghost', title: 'Exporta cada versão com as configurações dela (MP4); acompanhe em Atividades', onclick: exportAll }, iconEl('export', 14), vs.length > 1 ? `Exportar as ${vs.length}` : 'Exportar a versão') : null,
      h('span', { class: 'sp' }),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => dlg.close() }, running() ? 'Fechar' : 'Cancelar'),
      h('button', { type: 'button', class: 'btn primary', disabled: !n || running() || !data, onclick: create },
        running() ? h('span', { class: 'spin sm' }) : iconEl('vertical', 14),
        !n ? 'Criar' : [...pick].every(f => versionOf(f)) ? (n > 1 ? `Refazer ${n}` : 'Refazer') : n > 1 ? `Criar ${n} versões` : 'Criar versão'));
  }

  async function exportAll() {
    const vs = data?.versions || [];
    let ok = 0;
    for (const v of vs) {
      try { await api(`/projects/${encodeURIComponent(v.projectId)}/export`, { json: { format: 'mp4', client: 'web-ui' } }); ok++; } catch (e) { toast(`${v.format}: ${cleanUiErrorMessage(e)}`, true); }
    }
    if (ok) toast(ok > 1 ? `${ok} exportações na fila` : 'Exportação na fila');
  }

  async function create() {
    const formats = [...pick];
    if (!formats.length) return;
    try {
      data = { ...data, ...await api(`/projects/${encodeURIComponent(sourceId)}/formats`, { json: { formats } }) };
      pick.clear(); paint(); poll();
    } catch (e) { toast(cleanUiErrorMessage(e), true); }
  }

  async function load() {
    try {
      const s = await api(`/projects/${encodeURIComponent(sourceId)}/formats`);
      if (closed) return;
      const wasRunning = running();
      data = { ...s, labels: Object.fromEntries(s.available.map(x => [x.id, x.label])) };
      if (wasRunning && !running()) { if (data.state === 'done') toast('Versões prontas'); onChange?.(); }
      error = null;
    } catch (e) { error = cleanUiErrorMessage(e); }
    paint();
    if (running()) poll();
  }
  function poll() { clearTimeout(timer); timer = setTimeout(() => { if (!closed) load(); }, 900); }

  paint();
  load();
}
