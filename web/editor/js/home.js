// Tela inicial: projetos editáveis e modelos.
import { h, toast, api, fmtDur } from './store.js';
import { icon } from './icons.js';

export async function renderHome(root, openEditor) {
  root.replaceChildren(h('div', { class: 'home' }, h('div', { class: 'note' }, 'Carregando projetos…')));
  let data;
  try { data = await api('/editor/projects'); } catch (err) { root.replaceChildren(h('div', { class: 'home' }, h('div', { class: 'note' }, `Não foi possível carregar os projetos: ${err.message}`))); return; }
  const refresh = () => renderHome(root, openEditor);

  const create = async tpl => {
    const title = prompt('Nome do projeto', tpl.id.startsWith('blank') ? 'Novo vídeo' : tpl.name);
    if (title === null) return;
    try {
      const res = await api('/editor/projects', { json: { title: title.trim() || 'Novo vídeo', templateId: tpl.id } });
      openEditor(res.project.id);
    } catch (err) { toast(err.message, true); }
  };
  const shape = fmt => { const [a, b] = fmt.split(':').map(Number); const k = 30 / Math.max(a, b); return h('span', { class: 'shape', style: { width: `${a * k}px`, height: `${b * k}px` } }); };
  const projects = [...data.projects].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

  root.replaceChildren(h('div', { class: 'home' },
    h('div', { class: 'home-top' },
      h('a', { class: 'btn ghost', href: '/', title: 'Voltar ao Creative Studio', html: `${icon('back', 14)} Creative Studio` }),
      h('h1', {}, 'Editor de Vídeo'), h('span', { class: 'sp' }),
      h('button', { class: 'btn primary', onclick: () => create(data.templates[0]), html: `${icon('plus', 14)} Novo projeto` })),
    h('h2', {}, 'Começar de um modelo'),
    h('div', { class: 'tpl-row' }, data.templates.map(t => h('button', { class: 'tpl', onclick: () => create(t) }, shape(t.format), h('div', {}, h('b', {}, t.name), h('span', {}, t.description || t.format))))),
    h('h2', {}, `Projetos (${projects.length})`),
    projects.length ? h('div', { class: 'proj-grid' }, projects.map(p => h('div', { class: 'proj', onclick: () => openEditor(p.id) },
      h('div', { class: 'poster', style: p.clipCount ? { backgroundImage: `url(/api/projects/${p.id}/frame?t=${Math.min(1, p.duration / 2).toFixed(2)}&w=480&r=${encodeURIComponent(p.revision || '')})` } : null }, p.clipCount ? null : h('span', { html: icon('film', 28) })),
      h('div', { class: 'meta' }, h('b', {}, p.title), h('span', {}, `${p.format} · ${fmtDur(p.duration)} · ${p.clipCount} clipes${p.updatedAt ? ' · ' + new Date(p.updatedAt).toLocaleDateString() : ''}`)),
      h('div', { class: 'acts' },
        h('button', { class: 'ib', title: 'Duplicar', html: icon('copy', 14), onclick: async ev => { ev.stopPropagation(); try { await api(`/projects/${p.id}/duplicate`, { method: 'POST' }); refresh(); } catch (err) { toast(err.message, true); } } }),
        h('button', { class: 'ib', title: 'Excluir', html: icon('trash', 14), onclick: async ev => { ev.stopPropagation(); if (!confirm(`Excluir o projeto "${p.title}" e todas as suas mídias? Esta ação não pode ser desfeita.`)) return; try { await api(`/projects/${p.id}`, { method: 'DELETE' }); refresh(); } catch (err) { toast(err.message, true); } } })))))
      : h('div', { class: 'dropzone' }, 'Nenhum projeto ainda. Crie o primeiro a partir de um modelo acima.')));
}
