// Exportação: MP4/H.264 com resolução, fps e qualidade; progresso real, cancelamento e download.
import { state, h, toast, api, flushDebounced, fmtDur } from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';

const DIMS = { '16:9': { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] }, '9:16': { '720p': [720, 1280], '1080p': [1080, 1920], '4k': [2160, 3840] }, '1:1': { '720p': [720, 720], '1080p': [1080, 1080], '4k': [2160, 2160] } };
const fmtBytes = b => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);

export function openExport() {
  const tl = state.timeline;
  if (!tl?.clips.length) return toast('A timeline está vazia — adicione clipes antes de exportar');
  const opts = { resolution: '1080p', fps: tl.settings.fps || 30, quality: 'high', aspectRatio: tl.settings.aspectRatio };
  let job = null;
  let timer = null;
  let closed = false;
  const body = h('div', { class: 'stack' });
  const footer = h('div', { class: 'row' });
  const modal = openModal({ title: 'Exportar vídeo', body, footer, onClose: () => { closed = true; clearTimeout(timer); } });

  const sel = (key, options) => h('select', { class: 'field', onchange: e => { opts[key] = isNaN(+e.target.value) ? e.target.value : +e.target.value; form(); } },
    options.map(([v, l]) => h('option', { value: v, selected: String(opts[key]) === String(v) }, l)));

  async function previous() {
    try {
      const jobs = (await api(`/jobs?project=${encodeURIComponent(state.projectId)}`)).filter(j => j.status === 'completed' && j.outputName).slice(0, 5);
      if (!jobs.length || closed || job) return;
      body.append(h('div', { class: 'note', style: { marginBottom: 0 } }, 'Exportações anteriores'),
        h('div', {}, jobs.map(j => h('div', { class: 'exp-item' },
          h('span', { class: 'muted', html: icon('film', 15) }),
          h('div', { class: 'grow' }, h('div', {}, `${j.resolution} · ${j.fps} fps · ${j.aspectRatio}`), h('div', { class: 'muted', style: { fontSize: '11px' } }, `${j.completedAt ? new Date(j.completedAt).toLocaleString() : ''}${j.outputBytes ? ' · ' + fmtBytes(j.outputBytes) : ''}`)),
          h('a', { class: 'btn sm', href: `/api/outputs/file?job=${j.id}&download=1`, html: `${icon('download', 13)} Baixar` })))));
    } catch {}
  }

  function form() {
    const [w, hh] = DIMS[opts.aspectRatio]?.[opts.resolution] || [1920, 1080];
    body.replaceChildren(h('div', { class: 'opt-grid' },
      h('label', {}, 'Formato'), h('div', {}, 'MP4 (H.264 + AAC)'),
      h('label', {}, 'Proporção'), h('div', {}, `${opts.aspectRatio} — definida no projeto`),
      h('label', {}, 'Resolução'), sel('resolution', [['720p', '720p'], ['1080p', '1080p (Full HD)'], ['4k', '4K (UHD)']]),
      h('label', {}, 'Quadros/s'), sel('fps', [[24, '24 fps'], [30, '30 fps'], [60, '60 fps']]),
      h('label', {}, 'Qualidade'), sel('quality', [['draft', 'Rascunho (arquivo menor)'], ['standard', 'Padrão'], ['high', 'Alta'], ['max', 'Máxima']])),
      h('div', { class: 'note' }, `Saída ${w}×${hh}, ${fmtDur(tl.duration)} de duração. A exportação usa o mesmo compositor do preview, então o resultado reflete a timeline.`));
    footer.replaceChildren(h('button', { class: 'btn', onclick: modal.close }, 'Fechar'), h('button', { class: 'btn primary', onclick: start, html: `${icon('export', 14)} Exportar` }));
    previous();
  }

  async function start() {
    flushDebounced();
    try {
      await new Promise(r => setTimeout(r, 150));
      const res = await api('/jobs', { json: { projectId: state.projectId, mode: 'export', ...opts } });
      job = res.job;
      progress();
      poll();
    } catch (err) { toast(err.message, true); }
  }

  function progress() {
    const done = job.status === 'completed';
    const failed = job.status === 'failed' || job.status === 'cancelled';
    body.replaceChildren(...[
      h('div', { style: { fontWeight: 600 } }, done ? 'Exportação concluída' : failed ? (job.status === 'cancelled' ? 'Exportação cancelada' : 'Falha na exportação') : 'Exportando…'),
      h('div', { class: 'progress', style: { height: '8px' } }, h('i', { style: { width: `${job.progress || 0}%`, background: failed ? 'var(--danger)' : null } })),
      h('div', { class: 'note', style: { margin: 0 } }, failed && job.error ? job.error : `${job.step || ''}${done && job.renderSeconds ? ` em ${job.renderSeconds}s (${job.encoder || 'h264'})` : ''}${done && job.outputBytes ? ` · ${fmtBytes(job.outputBytes)}` : ''}`),
      done ? h('video', { src: `/api/outputs/file?job=${job.id}`, controls: true, style: { width: '100%', maxHeight: '300px', background: '#000', borderRadius: '6px' } }) : null].filter(Boolean));
    footer.replaceChildren(...[
      done || failed ? h('button', { class: 'btn', onclick: () => { job = null; form(); } }, 'Nova exportação')
        : h('button', { class: 'btn danger', onclick: () => api(`/jobs/${job.id}/cancel`, { method: 'POST' }).catch(e => toast(e.message, true)) }, 'Cancelar'),
      done ? h('a', { class: 'btn primary', href: `/api/outputs/file?job=${job.id}&download=1`, html: `${icon('download', 14)} Baixar MP4` }) : null].filter(Boolean));
  }

  async function poll() {
    if (closed || !job) return;
    try {
      const res = await api(`/jobs/${job.id}`);
      job = res.job;
      if (['queued', 'running'].includes(job.status)) {
        const bar = body.querySelector('.progress i');
        const note = body.querySelector('.note');
        if (bar) bar.style.width = `${job.progress || 0}%`;
        if (note) note.textContent = job.step || '';
        timer = setTimeout(poll, 500);
      } else progress();
    } catch (err) { toast(err.message, true); }
  }

  form();
}
