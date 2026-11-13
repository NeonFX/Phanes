// Tela inicial: projetos editáveis e modelos.
import { h, toast, api, fmtDur } from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';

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

  const openDiag = () => {
    const body = h('div', { class: 'diag-body' }, h('div', { class: 'note' }, 'Consultando capacidades do sistema…'));
    openModal({
      title: 'Diagnóstico do Sistema',
      width: 580,
      body
    });
    api('/status').then(s => {
      const enc = s.ffmpegEncoders || {};
      const flt = s.ffmpegFilters || {};
      const row = (name, ok, detail) => h('div', { class: 'diag-row' },
        h('span', { class: 'diag-name' }, name),
        h('span', { class: `diag-badge ${ok ? 'ok' : 'off'}` }, ok ? 'Disponível' : 'Indisponível'),
        h('span', { class: 'diag-detail' }, detail || '—')
      );
      const sessions = Array.isArray(s.mcp?.activeSessions) ? s.mcp.activeSessions.length : (Number(s.mcp?.activeSessions) || 0);
      const nvOk = Boolean(enc.h264_nvenc_functional ?? enc.h264_nvenc);
      body.replaceChildren(
        h('div', { class: 'diag-grid' },
          row('FFmpeg / FFprobe', Boolean(s.ffmpeg && s.ffprobe), `${s.ffmpegVersion || 'não encontrado'} · filtros: drawtext=${flt.drawtext ? 'sim' : 'não'}, subtitles=${flt.subtitles ? 'sim' : 'não'}, ebur128=${flt.ebur128 ? 'sim' : 'não'}`),
          row('NVENC (GPU)', nvOk, `Encoder preferido: ${s.preferredVideoEncoder || 'libx264'} · nvenc_func=${enc.h264_nvenc_functional ? 'sim' : 'não'}`),
          row('Faster-Whisper', Boolean(s.fasterWhisper), s.fasterWhisper ? 'Transcrição local ativa' : 'Não detectado no ambiente'),
          row('HyperFrames', Boolean(s.hyperframes), s.hyperframes ? 'Renderização HTML 2D/3D ativa' : 'Fallback FFmpeg ativo'),
          row('Blender', Boolean(s.blender), s.blender ? 'Render 3D disponível' : 'Opcional / não instalado'),
          row('Servidor MCP', Boolean(s.mcp?.enabled), `HTTP: ${s.mcp?.httpEndpoint || '/mcp'} · ${s.mcp?.toolCount || 0} ferramentas · ${sessions} sessão(ões) ativa(s)`)
        ),
        h('div', { class: 'note', style: { marginTop: '10px', marginBottom: 0 } }, `Node ${s.node || ''} · Stdio: ${s.mcp?.stdioCommand || 'node src/mcp/stdio.js'} · Armazenamento: ${s.storage || '—'}`)
      );
    }).catch(err => {
      body.replaceChildren(h('div', { class: 'note' }, `Falha ao consultar /api/status: ${err.message}`));
    });
  };

  const shape = fmt => { const [a, b] = fmt.split(':').map(Number); const k = 30 / Math.max(a, b); return h('span', { class: 'shape', style: { width: `${a * k}px`, height: `${b * k}px` } }); };
  const allProjects = [...data.projects].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  let filterQuery = '';

  const countHeading = h('h2', {});
  const gridHost = h('div', {});
  const searchIn = h('input', {
    type: 'search',
    class: 'field home-search',
    placeholder: 'Buscar projeto por nome ou formato…',
    oninput: e => { filterQuery = e.target.value.trim().toLowerCase(); renderProjects(); }
  });

  const renderProjects = () => {
    const projects = filterQuery
      ? allProjects.filter(p => `${p.title} ${p.format} ${p.id}`.toLowerCase().includes(filterQuery))
      : allProjects;
    countHeading.textContent = filterQuery ? `Projetos (${projects.length} de ${allProjects.length})` : `Projetos (${allProjects.length})`;
    gridHost.replaceChildren(projects.length ? h('div', { class: 'proj-grid' }, projects.map(p => h('div', { class: 'proj', onclick: () => openEditor(p.id) },
      h('div', { class: 'poster', style: p.clipCount ? { backgroundImage: `url(/api/projects/${p.id}/frame?t=${Math.min(1, p.duration / 2).toFixed(2)}&w=480&r=${encodeURIComponent(p.revision || '')})` } : null }, p.clipCount ? null : h('span', { html: icon('film', 28) })),
      h('div', { class: 'meta' }, h('b', {}, p.title), h('span', {}, `${p.format} · ${fmtDur(p.duration)} · ${p.clipCount} clipes${p.updatedAt ? ' · ' + new Date(p.updatedAt).toLocaleDateString() : ''}`)),
      h('div', { class: 'acts' },
        h('button', {
          class: 'ib',
          title: 'Renomear',
          html: icon('edit', 14),
          onclick: async ev => {
            ev.stopPropagation();
            const next = prompt('Novo nome do projeto', p.title);
            if (next === null) return;
            const title = next.trim();
            if (!title || title === p.title) return;
            try {
              await api(`/projects/${p.id}`, { method: 'PATCH', json: { title } });
              toast('Projeto renomeado');
              refresh();
            } catch (err) { toast(err.message, true); }
          }
        }),
        h('button', { class: 'ib', title: 'Duplicar', html: icon('copy', 14), onclick: async ev => { ev.stopPropagation(); try { await api(`/projects/${p.id}/duplicate`, { method: 'POST' }); refresh(); } catch (err) { toast(err.message, true); } } }),
        h('button', { class: 'ib', title: 'Excluir', html: icon('trash', 14), onclick: async ev => { ev.stopPropagation(); if (!confirm(`Excluir o projeto "${p.title}" e todas as suas mídias? Esta ação não pode ser desfeita.`)) return; try { await api(`/projects/${p.id}`, { method: 'DELETE' }); refresh(); } catch (err) { toast(err.message, true); } } })))))
      : h('div', { class: 'dropzone' }, filterQuery ? 'Nenhum projeto corresponde ao filtro.' : 'Nenhum projeto ainda. Crie o primeiro a partir de um modelo acima.'));
  };

  renderProjects();
  root.replaceChildren(h('div', { class: 'home' },
    h('div', { class: 'home-top' },
      h('a', { class: 'btn ghost', href: '/', title: 'Voltar ao Creative Studio', html: `${icon('back', 14)} Creative Studio` }),
      h('h1', {}, 'Editor de Vídeo'), h('span', { class: 'sp' }),
      h('button', { class: 'btn', onclick: openDiag, html: `${icon('insight', 14)} Diagnóstico` }),
      h('button', { class: 'btn primary', onclick: () => create(data.templates[0]), html: `${icon('plus', 14)} Novo projeto` })),
    h('h2', {}, 'Começar de um modelo'),
    h('div', { class: 'tpl-row' }, data.templates.map(t => h('button', { class: 'tpl', onclick: () => create(t) }, shape(t.format), h('div', {}, h('b', {}, t.name), h('span', {}, t.description || t.format))))),
    h('div', { class: 'home-proj-head' }, countHeading, searchIn),
    gridHost));
}
