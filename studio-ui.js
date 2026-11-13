(() => {
  'use strict';

  let poller = null;
  let playTimer = null;
  let isPlaying = false;

  const state = {
    projectId: '',
    projectData: null,
    projects: [],
    workspaces: [],
    timeline: null,
    medias: [],
    compositions: [],
    editorContext: null,
    history: [],
    diffResult: null,
    qaReport: null,
    mcpMonitor: null,
    jobs: [],
    status: null,
    playhead: 0,
    zoomPxPerSec: 28,
    selectedClipId: null,
    selectedTrackId: 'v1',
    rangeStart: null,
    rangeEnd: null,
    leftTab: 'media', // 'media' | 'motion' | 'transcript' | 'capture'
    rightTab: 'mcp'   // 'mcp' | 'history' | 'qa' | 'jobs'
  };

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtBytes = n => (!Number.isFinite(n) ? '—' : n < 1024 * 1024 ? (n / 1024).toFixed(0) + ' KB' : (n / (1024 * 1024)).toFixed(1) + ' MB');
  const fmtTime = sec => {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const rem = (s % 60).toFixed(1).padStart(4, '0');
    return `${String(m).padStart(2, '0')}:${rem}`;
  };

  async function api(path, options = {}) {
    const res = await fetch('/api' + path, { cache: 'no-store', ...options });
    let data;
    try {
      data = await res.json();
    } catch {
      data = { error: 'Resposta inválida do servidor local' };
    }
    if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
    return data;
  }

  function notify(msg, isError = false) {
    const el = $('studio-banner-msg');
    if (el) {
      el.textContent = msg;
      el.style.color = isError ? '#dda18e' : '#eeb879';
    }
  }

  async function migrateBrowserLegacyOnce() {
    try {
      if (localStorage.getItem('dc.mcp.migrated.v2') === '1') return;
      const raw = localStorage.getItem('deepcore.creator.studio.v1');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.videos) && parsed.videos.length) {
        await api('/state/import-legacy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...parsed, preserveExisting: true })
        });
        localStorage.setItem('dc.mcp.migrated.v2', '1');
      }
    } catch {}
  }

  function renderProjectActions() {
    const projectSelect = $('studio-project');
    if (!projectSelect || !projectSelect.parentElement) return;
    let bar = $('studio-project-actions');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'studio-project-actions';
      bar.className = 'inline';
      bar.style.gap = '6px';
      projectSelect.parentElement.appendChild(bar);
    }
    const isArchived = Boolean(state.projectData?.archived);
    bar.innerHTML = `
      <button class="btn sm primary" data-nle-action="project-new" title="Criar novo projeto">+ Novo</button>
      <button class="btn sm" data-nle-action="project-rename" title="Renomear projeto ativo" ${!state.projectId ? 'disabled' : ''}>Renomear</button>
      <button class="btn sm" data-nle-action="project-duplicate" title="Duplicar projeto ativo" ${!state.projectId ? 'disabled' : ''}>Duplicar</button>
      <button class="btn sm ghost" data-nle-action="project-archive" title="${isArchived ? 'Desarquivar projeto' : 'Arquivar projeto'}" ${!state.projectId ? 'disabled' : ''}>${isArchived ? 'Desarquivar' : 'Arquivar'}</button>
      <button class="btn sm ghost" style="color:#dda89c" data-nle-action="project-delete" title="Excluir projeto permanentemente" ${!state.projectId ? 'disabled' : ''}>Excluir</button>
    `;
  }

  async function refreshProjectsList(preferredId) {
    const projectSelect = $('studio-project');
    try {
      const [serverProjects, wsData] = await Promise.all([
        api('/projects'),
        api('/workspaces').catch(() => ({ workspaces: [] }))
      ]);
      state.projects = Array.isArray(serverProjects.projects) ? serverProjects.projects : [];
      state.workspaces = Array.isArray(wsData.workspaces) ? wsData.workspaces : [];
      if (projectSelect && state.projects.length) {
        const target = preferredId || state.projectId || localStorage.getItem('dc.studio.project') || state.projects[0].id;
        projectSelect.innerHTML = state.projects
          .map(p => `<option value="${esc(p.id)}" ${p.id === target ? 'selected' : ''}>${esc(p.title)}${p.archived ? ' [Arquivado]' : ''} · ${esc(p.format || '16:9')}</option>`)
          .join('');
      }
    } catch {}
    renderProjectActions();
    return state.projects;
  }

  async function loadProjectBundle(projectId) {
    if (!projectId) return;
    state.projectId = projectId;
    localStorage.setItem('dc.studio.project', projectId);

    const [bundle, hist, jobs, monitor, status] = await Promise.all([
      api(`/projects/${encodeURIComponent(projectId)}`),
      api(`/projects/${encodeURIComponent(projectId)}/timeline/history`),
      api(`/jobs?project=${encodeURIComponent(projectId)}`),
      api('/mcp/monitor'),
      api('/status')
    ]);

    state.projectData = bundle.project;
    state.timeline = bundle.timeline;
    state.medias = bundle.medias || [];
    state.compositions = bundle.compositions || [];
    state.editorContext = bundle.editorContext || {};
    state.history = hist.revisions || [];
    state.jobs = jobs || [];
    state.mcpMonitor = monitor;
    state.status = status;

    if (state.editorContext?.selectedRange) {
      state.rangeStart = state.editorContext.selectedRange.start;
      state.rangeEnd = state.editorContext.selectedRange.end;
    }

    if (state.selectedClipId && !state.timeline.clips.some(c => c.id === state.selectedClipId)) {
      state.selectedClipId = state.timeline.clips[0]?.id || null;
    } else if (!state.selectedClipId && state.timeline.clips.length) {
      state.selectedClipId = state.timeline.clips[0].id;
    }

    renderProjectActions();
    renderWorkstation();
  }

  async function refreshLiveStatus() {
    if (!state.projectId || !$('nle-workstation-root')) return;
    try {
      const [bundle, jobs, monitor, hist, status] = await Promise.all([
        api(`/projects/${encodeURIComponent(state.projectId)}`),
        api(`/jobs?project=${encodeURIComponent(state.projectId)}`),
        api('/mcp/monitor'),
        api(`/projects/${encodeURIComponent(state.projectId)}/timeline/history`),
        api('/status').catch(() => state.status)
      ]);

      const revChanged = state.timeline?.revision !== bundle.timeline?.revision;
      const mediaChanged = state.medias.length !== (bundle.medias || []).length;
      const titleChanged = state.projectData?.title !== bundle.project?.title || state.projectData?.archived !== bundle.project?.archived;
      state.projectData = bundle.project;
      state.timeline = bundle.timeline;
      state.medias = bundle.medias || [];
      state.compositions = bundle.compositions || [];
      state.jobs = jobs || [];
      state.mcpMonitor = monitor;
      state.history = hist.revisions || [];
      if (status) state.status = status;

      if (titleChanged) {
        await refreshProjectsList(state.projectId);
      }

      if (revChanged || mediaChanged) {
        renderWorkstation();
      } else {
        renderRightPanel();
        renderStatusHeader();
      }
    } catch {}
  }

  async function applyTimelineOps(operations, summary = '') {
    if (!state.projectId) return;
    try {
      const res = await api(`/projects/${encodeURIComponent(state.projectId)}/timeline/operations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: state.timeline?.revision,
          summary,
          operations
        })
      });
      state.timeline = res.timeline;
      const hist = await api(`/projects/${encodeURIComponent(state.projectId)}/timeline/history`);
      state.history = hist.revisions || [];
      notify(`Timeline atualizada (${res.revision}): ${res.summaries?.[0] || summary}`);
      renderWorkstation();
    } catch (err) {
      notify(err.message, true);
      await loadProjectBundle(state.projectId);
    }
  }

  async function syncEditorSelectionContext() {
    if (!state.projectId) return;
    const selectedRange =
      state.rangeStart !== null && state.rangeEnd !== null && state.rangeEnd > state.rangeStart
        ? { start: +state.rangeStart.toFixed(2), end: +state.rangeEnd.toFixed(2) }
        : null;
    try {
      const ctx = await api(`/projects/${encodeURIComponent(state.projectId)}/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playheadTime: +state.playhead.toFixed(2),
          selectedRange,
          selectedClipIds: state.selectedClipId ? [state.selectedClipId] : [],
          selectedTrackId: state.selectedTrackId
        })
      });
      state.editorContext = ctx;
      renderRightPanel();
    } catch {}
  }

  function renderStatusHeader() {
    renderProjectActions();
    const el = $('studio-status');
    if (!el || !state.status) return;
    const s = state.status || {};
    const mcp = s.mcp || {};
    const sessions = Array.isArray(mcp.activeSessions) ? mcp.activeSessions : [];
    const ffmpegVer = s.ffmpegVersion ? String(s.ffmpegVersion).split(' ')[0] : '';
    const hasNvenc = Boolean(s.ffmpegEncoders?.h264_nvenc || s.preferredVideoEncoder === 'h264_nvenc');
    const encoderLabel = s.preferredVideoEncoder || (hasNvenc ? 'h264_nvenc' : 'libx264');
    const filtersOk = Boolean(s.ffmpegFilters?.drawtext && s.ffmpegFilters?.subtitles);
    const whisperOk = typeof s.fasterWhisper === 'object' ? Boolean(s.fasterWhisper?.available) : Boolean(s.fasterWhisper);
    const mcpEnabled = mcp.enabled !== false;
    const httpEndpoint = mcp.httpEndpoint || 'http://127.0.0.1:4177/mcp';
    const stdioCmd = mcp.stdioCommand || 'node src/mcp/stdio.js';

    const badges = [
      [`FFmpeg${ffmpegVer ? ` ${ffmpegVer}` : ''}`, Boolean(s.ffmpeg)],
      [`NVENC / Encoder (${encoderLabel})`, Boolean(s.ffmpeg)],
      ['Filtros (drawtext/subtitles)', filtersOk],
      [`Faster-Whisper (${whisperOk ? 'Local' : 'Ausente'})`, whisperOk],
      ['HyperFrames', Boolean(s.hyperframes)],
      ['MCP HTTP (/mcp)', mcpEnabled],
      [`MCP stdio (${stdioCmd})`, mcpEnabled],
      [`Clientes MCP (${sessions.length})`, true]
    ];

    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
        <div>
          <strong>Creative Studio Core & MCP Server</strong> ·
          ${badges.map(([label, ok]) => `<span style="margin-left:8px;color:${ok ? '#a8cba6' : '#dca292'}">${ok ? '●' : '○'} ${esc(label)}</span>`).join('')}
        </div>
        <div style="font-size:11px;color:#eeb879" id="studio-banner-msg">
          Revisão ativa: <strong>${esc(state.timeline?.revision || 'revision-1')}</strong> · Endpoint MCP: <code>${esc(httpEndpoint)}</code>
        </div>
      </div>`;
  }

  function getSelectedClip() {
    if (!state.timeline || !state.selectedClipId) return null;
    return state.timeline.clips.find(c => c.id === state.selectedClipId) || null;
  }

  function getActiveClipsAtTime(t) {
    if (!state.timeline) return {};
    const active = {};
    for (const clip of state.timeline.clips) {
      if (t >= clip.start && t <= clip.start + clip.duration) {
        active[clip.trackId] = clip;
      }
    }
    return active;
  }

  function updatePlayerPreviewAtPlayhead() {
    const active = getActiveClipsAtTime(state.playhead);
    const mainClip = active.v1 || active.v2 || null;
    const brollClip = active.v1 && active.v2 ? active.v2 : null;
    const ovClip = active.ov1 || null;
    const capClip = active.cap1 || null;

    const videoEl = $('nle-preview-video');
    const emptyEl = $('nle-preview-empty');
    const overlayEl = $('nle-preview-overlay');
    const captionEl = $('nle-preview-caption');
    const brollBadgeEl = $('nle-preview-broll-badge');
    const timecodeEl = $('nle-timecode-display');

    if (timecodeEl) {
      timecodeEl.textContent = `${fmtTime(state.playhead)} / ${fmtTime(state.timeline?.duration || 0)}`;
    }

    if (videoEl && emptyEl) {
      if (mainClip && mainClip.mediaName) {
        const expectedSrc = `/api/media/file?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(mainClip.mediaName)}`;
        if (videoEl.getAttribute('data-media') !== mainClip.mediaName) {
          videoEl.setAttribute('data-media', mainClip.mediaName);
          videoEl.src = expectedSrc;
        }
        const targetMediaTime = (mainClip.inPoint || 0) + (state.playhead - mainClip.start) * (mainClip.speed || 1);
        if (Math.abs((videoEl.currentTime || 0) - targetMediaTime) > 0.35) {
          try {
            videoEl.currentTime = Math.max(0, targetMediaTime);
          } catch {}
        }
        const scale = mainClip.transform?.scale || 1;
        const x = mainClip.transform?.x || 0;
        const y = mainClip.transform?.y || 0;
        const rot = mainClip.transform?.rotation || 0;
        videoEl.style.transform = `translate(${x}px, ${y}px) scale(${scale}) rotate(${rot}deg)`;
        videoEl.style.display = 'block';
        emptyEl.style.display = 'none';
      } else {
        videoEl.pause();
        videoEl.style.display = 'none';
        emptyEl.style.display = 'grid';
      }
    }

    if (brollBadgeEl) {
      brollBadgeEl.style.display = brollClip ? 'block' : 'none';
      if (brollClip) brollBadgeEl.textContent = `B-ROLL ATIVO (V2): ${brollClip.label || brollClip.mediaName}`;
    }

    if (overlayEl) {
      overlayEl.style.display = ovClip ? 'flex' : 'none';
      if (ovClip) {
        overlayEl.innerHTML = `<div style="background:rgba(16,16,15,0.86);border:1px solid #eeb879;padding:12px 22px;border-radius:12px;text-align:center;box-shadow:0 12px 30px #000a">
          <div style="font-size:10px;letter-spacing:.2em;color:#eeb879;font-weight:800">MOTION 2D/3D · ${esc(ovClip.compositionId || 'OVERLAY')}</div>
          <strong style="font-size:20px;color:#f3f0e9;display:block;margin-top:4px">${esc(ovClip.text || ovClip.label)}</strong>
        </div>`;
      }
    }

    if (captionEl) {
      captionEl.style.display = capClip ? 'block' : 'none';
      if (capClip) {
        captionEl.textContent = capClip.text || capClip.label || '';
      }
    }

    const playheadCursor = $('nle-playhead-line');
    if (playheadCursor) {
      playheadCursor.style.left = `${190 + state.playhead * state.zoomPxPerSec}px`;
    }
  }

  function togglePlayback() {
    if (isPlaying) {
      isPlaying = false;
      clearInterval(playTimer);
      $('nle-preview-video')?.pause();
      const btn = $('nle-btn-play');
      if (btn) btn.textContent = '▶ Play';
      syncEditorSelectionContext();
      return;
    }

    const dur = Math.max(1, state.timeline?.duration || 10);
    if (state.playhead >= dur) state.playhead = 0;
    isPlaying = true;
    const btn = $('nle-btn-play');
    if (btn) btn.textContent = '⏸ Pause';

    playTimer = setInterval(() => {
      state.playhead = +(state.playhead + 0.1).toFixed(2);
      const maxDur = Math.max(1, state.timeline?.duration || 10);
      if (state.playhead >= maxDur) {
        state.playhead = maxDur;
        togglePlayback();
      }
      updatePlayerPreviewAtPlayhead();
    }, 100);
  }

  function renderLeftPanel() {
    const container = $('nle-left-panel');
    if (!container) return;

    const tabs = [
      ['media', `Mídias (${state.medias.length})`],
      ['motion', `Motion 2D/3D (${state.compositions.length})`],
      ['transcript', 'Análise & Cortes'],
      ['capture', 'OBS & Roblox']
    ];

    let bodyHtml = '';
    if (state.leftTab === 'media') {
      bodyHtml = `
        <label class="studio-upload" style="padding:14px;margin-bottom:12px">
          <input type="file" id="studio-media-picker" accept="video/*,audio/*,image/png,image/jpeg,.mkv,.mov" multiple>
          <strong style="font-size:12px">+ Importar Vídeo, Áudio ou Imagem</strong>
          <small style="font-size:10px">Salvo em workspace/projects/${esc(state.projectId)}/raw/</small>
        </label>
        <div id="studio-upload-progress" class="studio-msg"></div>
        <div class="inline" style="margin-bottom:10px">
          <button class="btn sm" data-nle-action="analyze-all">Analisar Cenas & Silêncios</button>
          <button class="btn sm" data-nle-action="auto-cut-silences">Cortar Silêncios → V1</button>
        </div>
        <div class="studio-list" style="max-height:360px;overflow-y:auto">
          ${state.medias.length
            ? state.medias.map(m => `
              <div class="studio-item" style="padding:10px">
                <div class="inline" style="justify-content:space-between;margin:0">
                  <strong style="font-size:11px">${esc(m.displayName || m.name)}</strong>
                  <span class="tag">${m.video ? 'Vídeo' : m.audio ? 'Áudio' : 'Img'}</span>
                </div>
                <small>${m.duration ? fmtTime(m.duration) + ' · ' : ''}${m.width ? m.width + '×' + m.height + ' · ' : ''}${fmtBytes(m.bytes)}</small>
                <div class="inline" style="margin-top:6px;gap:5px">
                  ${m.video ? `<button class="btn sm primary" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="v1" data-dur="${m.duration || 5}">+ V1</button>` : ''}
                  ${m.video ? `<button class="btn sm" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="v2" data-dur="${m.duration || 5}">+ B-Roll (V2)</button>` : ''}
                  ${m.audio && !m.video ? `<button class="btn sm primary" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="a2" data-dur="${m.duration || 30}">+ Música (A2)</button>` : ''}
                  ${m.audio && !m.video ? `<button class="btn sm" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="a3" data-dur="${m.duration || 4}">+ SFX (A3)</button>` : ''}
                  <button class="btn sm ghost" data-nle-action="delete-media" data-name="${esc(m.name)}">✕</button>
                </div>
              </div>`).join('')
            : '<div class="empty" style="padding:16px">Importe arquivos para começar a editar na timeline ou pelo MCP.</div>'}
        </div>`;
    } else if (state.leftTab === 'motion') {
      bodyHtml = `
        <div style="background:#1c1b18;padding:12px;border:1px solid #38352e;border-radius:10px;margin-bottom:12px">
          <label class="formlabel">Template 2D/3D Programático</label>
          <select class="fieldselect" id="nle-motion-template" style="margin-bottom:8px">
            <option value="cinematic-title">Título Cinematográfico 3D + Partículas</option>
            <option value="system-architecture-3d">Arquitetura de Sistema 3D (Nós)</option>
            <option value="animated-bar-chart">Gráfico Animado de Resultados</option>
            <option value="before-after-comparison">Comparativo Visual Antes vs Depois</option>
            <option value="lower-third-minimal">Lower-Third Editorial Clean</option>
            <option value="chapter-card">Cartão de Capítulo</option>
          </select>
          <input class="field" id="nle-motion-text" placeholder="Título ou texto principal..." value="ARQUITETURA DO SISTEMA" style="margin-bottom:8px">
          <input class="field" id="nle-motion-sub" placeholder="Subtítulo ou contexto..." value="Camadas sincronizadas em tempo real" style="margin-bottom:8px">
          <div class="fieldgrid" style="margin-bottom:8px">
            <div>
              <label class="formlabel">Paleta</label>
              <select class="fieldselect" id="nle-motion-palette">
                <option value="warm-dark">Warm Dark (Gold)</option>
                <option value="cyber-blue">Cyber Blue</option>
                <option value="emerald-tech">Emerald Tech</option>
                <option value="crimson-boss">Crimson Boss</option>
              </select>
            </div>
            <div>
              <label class="formlabel">Duração (s)</label>
              <input class="field" id="nle-motion-dur" type="number" min="1" max="30" step="0.5" value="4">
            </div>
          </div>
          <button class="btn primary sm" style="width:100%" data-nle-action="create-motion">Criar & Inserir no Playhead (OV1)</button>
        </div>
        <div class="studio-list" style="max-height:240px;overflow-y:auto">
          ${state.compositions.map(c => `
            <div class="studio-item" style="padding:10px">
              <strong style="font-size:11px">${esc(c.name)}</strong>
              <small>${esc(c.template)} · ${c.duration}s · ${esc(c.style?.palette || 'warm-dark')}</small>
              <div class="inline" style="margin-top:6px">
                <button class="btn sm" data-nle-action="attach-comp" data-id="${esc(c.id)}">+ Inserir em OV1</button>
                <a class="btn sm ghost" href="/api/projects/${encodeURIComponent(state.projectId)}/compositions/${encodeURIComponent(c.id)}/html" target="_blank">Ver HTML</a>
              </div>
            </div>`).join('') || '<div class="empty" style="padding:12px">Nenhuma composição criada ainda.</div>'}
        </div>`;
    } else if (state.leftTab === 'transcript') {
      bodyHtml = `
        <div class="inline" style="margin-bottom:10px">
          <button class="btn sm primary" data-nle-action="run-transcribe">Gerar Transcrição & Segmentos</button>
          <button class="btn sm" data-nle-action="auto-captions">Gerar Legendas na Timeline (CAP1)</button>
        </div>
        <div class="metric-note" style="margin-bottom:10px">
          Transcreve falas localmente (Faster-Whisper quando instalado ou detecção acústica de fala ativa) e adiciona legendas sincronizadas na faixa CAP1.
        </div>
        <div style="background:#1c1b18;padding:10px;border:1px solid #38352e;border-radius:10px">
          <label class="formlabel">Adicionar Legenda Manual no Playhead (${fmtTime(state.playhead)})</label>
          <input class="field" id="nle-manual-caption" placeholder="Digite o texto da legenda..." style="margin-bottom:8px">
          <button class="btn sm" style="width:100%" data-nle-action="add-single-caption">+ Inserir Legenda em CAP1</button>
        </div>`;
    } else {
      bodyHtml = `
        <div style="background:#1c1b18;padding:12px;border:1px solid #38352e;border-radius:10px;margin-bottom:12px">
          <div class="inline" style="justify-content:space-between;margin-bottom:8px">
            <strong style="font-size:12px">OBS Studio (obs-websocket)</strong>
            <span class="tag">Captura Local</span>
          </div>
          <div class="inline">
            <button class="btn sm" data-nle-action="obs-status">Status</button>
            <button class="btn sm primary" data-nle-action="obs-start">● Gravar</button>
            <button class="btn sm" data-nle-action="obs-stop">■ Parar & Importar</button>
          </div>
          <div id="studio-obs-result" class="studio-msg"></div>
        </div>
        <div style="background:#1c1b18;padding:12px;border:1px solid #38352e;border-radius:10px">
          <div class="inline" style="justify-content:space-between;margin-bottom:8px">
            <strong style="font-size:12px">Módulo Opcional: Roblox DeepCore</strong>
            <span class="tag gold">Luau</span>
          </div>
          <p class="help" style="margin-bottom:8px">Gera o pacote <code>CinematicDirector.luau</code> + manifesto de tomadas com restauração automática de câmera/HUD.</p>
          <button class="btn sm" style="width:100%" data-nle-action="roblox-package">Gerar CinematicDirector.luau</button>
          <div id="studio-roblox-result" class="studio-msg"></div>
        </div>`;
    }

    container.innerHTML = `
      <div class="chipbar" style="margin-bottom:12px">
        ${tabs.map(([id, label]) => `<button class="chip ${state.leftTab === id ? 'active' : ''}" data-nle-left-tab="${id}" style="padding:6px 10px;font-size:11px">${label}</button>`).join('')}
      </div>
      ${bodyHtml}`;
  }

  function renderCenterPanel() {
    const container = $('nle-center-panel');
    if (!container) return;

    const tl = state.timeline || { settings: { aspectRatio: '16:9', resolution: '1080p', fps: 30 }, duration: 0, clips: [] };
    const clip = getSelectedClip();
    const hasRange = state.rangeStart !== null && state.rangeEnd !== null && state.rangeEnd > state.rangeStart;

    container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;flex-wrap:wrap;gap:8px">
        <div class="inline" style="gap:6px">
          <select class="fieldselect" id="nle-aspect-select" style="width:auto;min-height:30px;padding:4px 8px;font-size:11px">
            <option value="16:9" ${tl.settings?.aspectRatio === '16:9' ? 'selected' : ''}>16:9 (YouTube / Cinema)</option>
            <option value="9:16" ${tl.settings?.aspectRatio === '9:16' ? 'selected' : ''}>9:16 (Shorts / Reels)</option>
            <option value="1:1" ${tl.settings?.aspectRatio === '1:1' ? 'selected' : ''}>1:1 (Feed / Quadrado)</option>
          </select>
          <select class="fieldselect" id="nle-fps-select" style="width:auto;min-height:30px;padding:4px 8px;font-size:11px">
            <option value="24" ${tl.settings?.fps === 24 ? 'selected' : ''}>24 FPS</option>
            <option value="30" ${tl.settings?.fps === 30 ? 'selected' : ''}>30 FPS</option>
            <option value="60" ${tl.settings?.fps === 60 ? 'selected' : ''}>60 FPS</option>
          </select>
        </div>
        <div class="inline" style="gap:6px">
          <button class="btn sm" id="nle-btn-play" data-nle-action="play-toggle">${isPlaying ? '⏸ Pause' : '▶ Play'}</button>
          <button class="btn sm ghost" data-nle-action="step-back" title="-1 segundo">-1s</button>
          <button class="btn sm ghost" data-nle-action="step-fwd" title="+1 segundo">+1s</button>
          <span class="tag gold" id="nle-timecode-display" style="font-family:Consolas,monospace;font-size:11px">${fmtTime(state.playhead)} / ${fmtTime(tl.duration)}</span>
          <button class="btn sm" data-nle-action="mark-in" title="Definir início da seleção para o MCP">[ In</button>
          <button class="btn sm" data-nle-action="mark-out" title="Definir fim da seleção para o MCP">Out ]</button>
          ${hasRange ? `<button class="btn sm ghost" data-nle-action="clear-range" title="Limpar seleção">${fmtTime(state.rangeStart)}–${fmtTime(state.rangeEnd)} ✕</button>` : ''}
        </div>
      </div>

      <div style="position:relative;width:100%;aspect-ratio:16/9;background:#080807;border:1px solid #3d3930;border-radius:12px;overflow:hidden;display:grid;place-items:center">
        <video id="nle-preview-video" preload="metadata" style="width:100%;height:100%;object-fit:contain;display:none"></video>
        <div id="nle-preview-empty" style="color:#858076;font-size:12px;text-align:center;padding:20px">
          Posicione o playhead sobre um clipe na timeline ou adicione mídias à faixa V1.
        </div>
        <div id="nle-preview-broll-badge" style="display:none;position:absolute;top:12px;right:12px;background:rgba(39,58,43,0.92);border:1px solid #a8cba6;color:#b1d5b1;padding:5px 10px;border-radius:7px;font-size:10px;font-weight:700;z-index:4"></div>
        <div id="nle-preview-overlay" style="display:none;position:absolute;inset:0;align-items:center;justify-content:center;pointer-events:none;z-index:5"></div>
        <div id="nle-preview-caption" style="display:none;position:absolute;bottom:8%;left:10%;right:10%;text-align:center;background:rgba(10,10,9,0.82);border:1px solid rgba(238,184,121,0.45);color:#f3f0e9;padding:8px 16px;border-radius:9px;font-size:15px;font-weight:700;pointer-events:none;z-index:6"></div>
      </div>

      <div style="margin-top:12px;background:#1c1b18;border:1px solid #38352e;border-radius:11px;padding:12px">
        <div class="inline" style="justify-content:space-between;margin-bottom:8px">
          <strong style="font-size:12px">Inspetor de Clipe ${clip ? `· ${esc(clip.label)} (${esc(clip.id)})` : '(Nenhum clipe selecionado)'}</strong>
          ${clip ? `
            <div class="inline" style="gap:6px">
              <button class="btn sm" data-nle-action="split-clip">✂ Cortar no Playhead</button>
              <button class="btn sm ghost" data-nle-action="delete-clip" data-ripple="1">Excluir (Ripple)</button>
              <button class="btn sm ghost" data-nle-action="delete-clip" data-ripple="0">Excluir</button>
            </div>` : ''}
        </div>
        ${clip ? `
          <div style="display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px">
            <div>
              <label class="formlabel">Início TL (s)</label>
              <input class="field" type="number" step="0.1" id="insp-start" value="${clip.start}">
            </div>
            <div>
              <label class="formlabel">Duração (s)</label>
              <input class="field" type="number" step="0.1" min="0.2" id="insp-dur" value="${clip.duration}">
            </div>
            <div>
              <label class="formlabel">InPoint Origem</label>
              <input class="field" type="number" step="0.1" min="0" id="insp-in" value="${clip.inPoint || 0}">
            </div>
            <div>
              <label class="formlabel">Zoom / Escala</label>
              <input class="field" type="number" step="0.05" min="0.2" max="4" id="insp-scale" value="${clip.transform?.scale ?? 1}">
            </div>
            <div>
              <label class="formlabel">Volume</label>
              <input class="field" type="number" step="0.05" min="0" max="2.5" id="insp-vol" value="${clip.audio?.volume ?? 1}">
            </div>
            <div>
              <label class="formlabel">Transição</label>
              <select class="fieldselect" id="insp-trans">
                ${['none', 'fade', 'dissolve', 'wipeleft', 'wiperight', 'slideup', 'zoom'].map(t => `<option value="${t}" ${(clip.transitionIn?.type || 'none') === t ? 'selected' : ''}>${t}</option>`).join('')}
              </select>
            </div>
          </div>
          ${clip.type === 'caption' ? `
            <div style="margin-top:8px">
              <label class="formlabel">Texto da Legenda</label>
              <input class="field" id="insp-text" value="${esc(clip.text || '')}">
            </div>` : ''}
          <div class="inline" style="margin-top:8px;justify-content:flex-end">
            <button class="btn sm primary" data-nle-action="save-inspector">Aplicar Propriedades ao Clipe</button>
          </div>
        ` : '<div class="help">Clique em qualquer bloco na timeline abaixo para inspecionar e ajustar corte, escala, transição ou volume.</div>'}
      </div>`;

    updatePlayerPreviewAtPlayhead();
  }

  function renderRightPanel() {
    const container = $('nle-right-panel');
    if (!container) return;

    const monitor = state.mcpMonitor || {};
    const sessions = monitor.activeSessions || [];
    const approvals = (monitor.pendingApprovals || []).filter(a => a.status === 'pending');
    const auditLog = monitor.auditLog || [];
    const hasRange = state.rangeStart !== null && state.rangeEnd !== null && state.rangeEnd > state.rangeStart;

    const tabs = [
      ['mcp', `Conexões MCP (${sessions.length})`],
      ['history', `Revisões (${state.history.length})`],
      ['qa', `Revisão QA${approvals.length ? ` (${approvals.length})` : ''}`],
      ['jobs', `Render & Export (${state.jobs.length})`]
    ];

    let bodyHtml = '';

    if (state.rightTab === 'mcp') {
      const mcpConfigSnippet = JSON.stringify({
        mcpServers: {
          'creative-studio': {
            command: 'node',
            args: [monitor.transports?.stdio?.args?.[0] || 'src/mcp/stdio.js']
          }
        }
      }, null, 2);

      bodyHtml = `
        <div style="background:#1c1b18;border:1px solid #4b3e30;border-radius:10px;padding:12px;margin-bottom:12px">
          <div class="inline" style="justify-content:space-between;margin-bottom:6px">
            <strong style="font-size:12px;color:#eeb879">Servidor MCP Universal Ativo</strong>
            <span class="tag green">${monitor.tools?.length || 42} Tools</span>
          </div>
          <div style="font-size:11px;color:#b2aca1;line-height:1.6">
            <div><strong>Streamable HTTP:</strong> <code>http://127.0.0.1:4177/mcp</code></div>
            <div><strong>stdio:</strong> <code>node src/mcp/stdio.js</code></div>
          </div>
          <div class="inline" style="margin-top:8px">
            <button class="btn sm" data-nle-action="copy-mcp-config" data-config="${esc(mcpConfigSnippet)}">Copiar Config JSON (stdio)</button>
            <button class="btn sm ghost" data-nle-action="copy-mcp-config" data-config="http://127.0.0.1:4177/mcp">Copiar URL HTTP</button>
          </div>
        </div>

        <div style="background:#1c1b18;border:1px solid #38352e;border-radius:10px;padding:12px;margin-bottom:12px">
          <div class="inline" style="justify-content:space-between;margin-bottom:6px">
            <strong style="font-size:12px">Contexto Sincronizado para Agentes MCP</strong>
            <span class="tag gold">${esc(state.timeline?.revision || 'revision-1')}</span>
          </div>
          <div style="font-size:11px;color:#aaa49a;line-height:1.6">
            <div><strong>Projeto Ativo:</strong> ${esc(state.projectData?.title || state.projectId)} (<code>${esc(state.projectId)}</code>)</div>
            <div><strong>Intervalo Selecionado:</strong> ${hasRange ? `<span style="color:#eeb879">${fmtTime(state.rangeStart)} até ${fmtTime(state.rangeEnd)} (${(state.rangeEnd - state.rangeStart).toFixed(1)}s)</span>` : 'Timeline completa'}</div>
            <div><strong>Clipe em Foco:</strong> ${state.selectedClipId ? `<code>${esc(state.selectedClipId)}</code>` : 'Nenhum'}</div>
          </div>
          <p class="help" style="margin-top:6px">Quando um agente externo chama <code>project_get_editor_context</code>, recebe exatamente esta seleção.</p>
        </div>

        <div style="margin-bottom:8px;font-size:11px;font-weight:700;color:#b2aca1">Operações Recentes (MCP & Core Audit Log)</div>
        <div class="studio-list" style="max-height:220px;overflow-y:auto;margin-top:0">
          ${auditLog.slice(0, 12).map(entry => `
            <div class="studio-item" style="padding:8px 10px">
              <div class="inline" style="justify-content:space-between;margin:0">
                <strong style="font-size:11px;color:#eeb879">${esc(entry.tool)}</strong>
                <span style="font-size:10px;color:#8c857a">${esc(entry.client)}</span>
              </div>
              <small style="margin-top:3px">${esc(entry.summary)}</small>
              ${entry.revisionAfter ? `<small style="color:#a8cba6">${esc(entry.revisionBefore || '')} → ${esc(entry.revisionAfter)}</small>` : ''}
            </div>`).join('') || '<div class="empty" style="padding:12px">Nenhuma operação MCP registrada ainda.</div>'}
        </div>`;
    } else if (state.rightTab === 'history') {
      bodyHtml = `
        <div class="inline" style="margin-bottom:10px;justify-content:space-between">
          <strong style="font-size:12px">Snapshots da Timeline</strong>
          ${state.history.length >= 2 ? `<button class="btn sm" data-nle-action="compare-latest">Comparar Antes / Depois</button>` : ''}
        </div>
        ${state.diffResult ? `
          <div style="background:#231f1a;border:1px solid #6a4b2d;border-radius:10px;padding:10px;margin-bottom:10px;font-size:11px">
            <strong>Diff: ${esc(state.diffResult.fromRevision)} → ${esc(state.diffResult.toRevision)}</strong>
            <div style="margin-top:4px;color:#c7c0b2">
              +${state.diffResult.addedCount} adicionados · -${state.diffResult.removedCount} removidos · ~${state.diffResult.modifiedCount} modificados · Δ duração: ${state.diffResult.durationDelta}s
            </div>
          </div>` : ''}
        <div class="studio-list" style="max-height:360px;overflow-y:auto;margin-top:0">
          ${state.history.map(rev => `
            <div class="studio-item" style="padding:10px">
              <div class="inline" style="justify-content:space-between;margin:0">
                <strong style="font-size:11px">${esc(rev.revision)}</strong>
                <span class="tag ${rev.revision === state.timeline?.revision ? 'green' : ''}">${rev.clipCount} clipes · ${fmtTime(rev.duration)}</span>
              </div>
              <small>${esc(rev.summary || 'Snapshot salvo')} (${esc(rev.updatedBy)})</small>
              <div class="inline" style="margin-top:6px">
                ${rev.revision !== state.timeline?.revision ? `<button class="btn sm" data-nle-action="restore-rev" data-rev="${esc(rev.revision)}">Restaurar esta versão</button>` : '<span style="font-size:10px;color:#a8cba6">● Versão ativa</span>'}
                <button class="btn sm ghost" data-nle-action="diff-rev" data-rev="${esc(rev.revision)}">Comparar com atual</button>
              </div>
            </div>`).join('')}
        </div>`;
    } else if (state.rightTab === 'qa') {
      const qa = state.qaReport;
      bodyHtml = `
        <div class="inline" style="margin-bottom:10px">
          <button class="btn sm primary" data-nle-action="run-qa-timeline">Verificar Timeline (QA)</button>
          <button class="btn sm" data-nle-action="run-qa-export">Inspecionar MP4 Exportado</button>
        </div>
        ${approvals.length ? `
          <div style="background:#2c2219;border:1px solid #eeb879;border-radius:10px;padding:10px;margin-bottom:10px">
            <strong style="font-size:11px;color:#eeb879">Aprovações Humanas Pendentes (${approvals.length})</strong>
            ${approvals.map(a => `
              <div style="margin-top:8px;padding-top:8px;border-top:1px solid #443729;font-size:11px">
                <div>${esc(a.title)}</div>
                <div class="inline" style="margin-top:6px">
                  <button class="btn sm primary" data-nle-action="resolve-approval" data-id="${esc(a.id)}" data-decision="approved">Aprovar</button>
                  <button class="btn sm ghost" data-nle-action="resolve-approval" data-id="${esc(a.id)}" data-decision="rejected">Rejeitar</button>
                </div>
              </div>`).join('')}
          </div>` : ''}
        ${qa ? `
          <div style="background:#1c1b18;border:1px solid #38352e;border-radius:10px;padding:12px">
            <div class="inline" style="justify-content:space-between">
              <strong style="font-size:12px">Status Técnico: ${qa.passed ? 'APROVADO' : 'ATENÇÃO'}</strong>
              <span class="tag ${qa.passed ? 'green' : 'red'}">${qa.metrics?.errorCount ?? 0} erro(s) · ${qa.metrics?.warningCount ?? 0} aviso(s)</span>
            </div>
            <p class="help" style="margin-top:6px">${esc(qa.disclaimer || '')}</p>
            <div class="studio-list" style="max-height:250px;overflow-y:auto;margin-top:8px">
              ${(qa.issues || []).length
                ? qa.issues.map(iss => `
                  <div class="studio-item" style="padding:8px">
                    <span class="tag ${iss.severity === 'error' ? 'red' : 'gold'}">${esc(iss.code)}</span>
                    <small style="color:#f3f0e9;margin-top:4px">${esc(iss.message)}</small>
                  </div>`).join('')
                : '<div style="font-size:11px;color:#a8cba6;padding:8px">Nenhum buraco, sobreposição indevida ou erro técnico detectado.</div>'}
            </div>
          </div>` : '<div class="empty" style="padding:14px">Execute a verificação técnica para checar gaps, frames pretos, áudio e legibilidade.</div>'}`;
    } else {
      bodyHtml = `
        <div style="background:#1c1b18;border:1px solid #38352e;border-radius:10px;padding:12px;margin-bottom:12px">
          <div class="fieldgrid" style="margin-bottom:8px">
            <div>
              <label class="formlabel">Modo / Qualidade</label>
              <select class="fieldselect" id="nle-render-res">
                <option value="720p">Preview Rápido (720p)</option>
                <option value="1080p" selected>Exportação Final (1080p)</option>
              </select>
            </div>
            <div>
              <label class="formlabel">Proporção</label>
              <select class="fieldselect" id="nle-render-aspect">
                <option value="16:9">16:9 Horizontal</option>
                <option value="9:16">9:16 Vertical</option>
                <option value="1:1">1:1 Quadrado</option>
              </select>
            </div>
          </div>
          <button class="btn primary sm" style="width:100%" data-nle-action="start-render">Renderizar Timeline Agora</button>
        </div>
        <div class="studio-list" style="max-height:320px;overflow-y:auto;margin-top:0">
          ${state.jobs.map(j => {
            const active = ['running', 'queued'].includes(j.status);
            const done = ['completed', 'done'].includes(j.status);
            const bad = ['failed', 'error', 'cancelled', 'interrupted'].includes(j.status);
            return `
              <div class="studio-item" style="padding:10px">
                <div class="inline" style="justify-content:space-between;margin:0">
                  <strong style="font-size:11px">${j.kind === 'preview' ? 'Preview 720p' : 'Exportação Final'} · ${esc(j.aspectRatio || '16:9')}</strong>
                  <span class="tag ${done ? 'green' : bad ? 'red' : 'gold'}">${active ? `<span class="studio-spinner"></span> ${j.progress || 0}%` : esc(j.status)}</span>
                </div>
                <small>${esc(j.step || '')}</small>
                ${active ? `<button class="btn sm ghost" style="margin-top:6px" data-nle-action="cancel-job" data-job="${esc(j.id)}">Cancelar Render</button>` : ''}
                ${done ? `
                  <div class="inline" style="margin-top:6px">
                    <a class="btn sm primary" href="/api/outputs/file?job=${encodeURIComponent(j.id)}" target="_blank" download>Baixar MP4</a>
                    ${j.compositionDir ? `<a class="btn sm" href="/api/composition?job=${encodeURIComponent(j.id)}" target="_blank">HTML HyperFrames</a>` : ''}
                  </div>
                  <video controls preload="metadata" class="studio-preview" src="/api/outputs/file?job=${encodeURIComponent(j.id)}"></video>
                ` : ''}
              </div>`;
          }).join('') || '<div class="empty" style="padding:14px">Nenhuma renderização iniciada neste projeto.</div>'}
        </div>`;
    }

    container.innerHTML = `
      <div class="chipbar" style="margin-bottom:12px">
        ${tabs.map(([id, label]) => `<button class="chip ${state.rightTab === id ? 'active' : ''}" data-nle-right-tab="${id}" style="padding:6px 10px;font-size:11px">${label}</button>`).join('')}
      </div>
      ${bodyHtml}`;
  }

  function renderTimelinePanel() {
    const container = $('nle-timeline-panel');
    if (!container || !state.timeline) return;

    const tl = state.timeline;
    const totalDur = Math.max(15, (tl.duration || 10) + 5);
    const trackWidthPx = Math.max(680, Math.round(totalDur * state.zoomPxPerSec));

    const rulerMarks = [];
    const stepSec = state.zoomPxPerSec >= 35 ? 2 : 5;
    for (let s = 0; s <= totalDur; s += stepSec) {
      rulerMarks.push(`<div style="position:absolute;left:${s * state.zoomPxPerSec}px;top:0;bottom:0;border-left:1px solid #3c3930;padding-left:4px;font-size:9px;color:#8e887d;pointer-events:none">${fmtTime(s)}</div>`);
    }

    const markersHtml = (tl.markers || []).map(mk => `
      <div title="${esc(mk.label)} (${mk.time}s)" style="position:absolute;left:${mk.time * state.zoomPxPerSec}px;top:0;bottom:0;border-left:2px dashed ${esc(mk.color || '#a8cba6')};z-index:8;pointer-events:none">
        <span style="background:${esc(mk.color || '#a8cba6')};color:#111;font-size:8px;padding:1px 4px;border-radius:3px;font-weight:800">${esc(mk.label)}</span>
      </div>`).join('');

    const hasRange = state.rangeStart !== null && state.rangeEnd !== null && state.rangeEnd > state.rangeStart;
    const rangeOverlayHtml = hasRange
      ? `<div style="position:absolute;left:${190 + state.rangeStart * state.zoomPxPerSec}px;width:${(state.rangeEnd - state.rangeStart) * state.zoomPxPerSec}px;top:0;bottom:0;background:rgba(238,184,121,0.14);border-left:2px solid #eeb879;border-right:2px solid #eeb879;pointer-events:none;z-index:7"></div>`
      : '';

    const trackColors = {
      ov1: { bg: '#3e2d4a', border: '#8c66a6' },
      cap1: { bg: '#473620', border: '#eeb879' },
      v2: { bg: '#22382c', border: '#6ba882' },
      v1: { bg: '#243242', border: '#699bd1' },
      a1: { bg: '#2d3b36', border: '#7eb5a3' },
      a2: { bg: '#3a2d27', border: '#c48363' },
      a3: { bg: '#353328', border: '#b5ab6b' }
    };

    const tracksHtml = tl.tracks.map(track => {
      const clips = tl.clips.filter(c => c.trackId === track.id);
      const styleColor = trackColors[track.id] || { bg: '#2b2924', border: '#756f63' };

      const clipsHtml = clips.map(clip => {
        const left = Math.round(clip.start * state.zoomPxPerSec);
        const width = Math.max(22, Math.round(clip.duration * state.zoomPxPerSec));
        const isSelected = clip.id === state.selectedClipId;
        return `
          <div data-nle-clip="${esc(clip.id)}"
               title="${esc(clip.label)} (${clip.start}s – ${(clip.start + clip.duration).toFixed(2)}s)"
               style="position:absolute;left:${left}px;width:${width}px;top:4px;bottom:4px;background:${styleColor.bg};border:${isSelected ? '2px solid #fff' : `1px solid ${styleColor.border}`};border-radius:6px;padding:3px 6px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px;color:#f3f0e9;cursor:pointer;box-shadow:${isSelected ? '0 0 12px rgba(238,184,121,0.5)' : 'none'}">
            <strong>${esc(clip.label)}</strong>
            ${clip.transitionIn?.type && clip.transitionIn.type !== 'none' ? `<span style="color:#eeb879;font-size:9px"> [${esc(clip.transitionIn.type)}]</span>` : ''}
          </div>`;
      }).join('');

      return `
        <div style="display:flex;height:40px;border-bottom:1px solid #2b2924">
          <div style="width:190px;flex:none;padding:6px 10px;background:#181715;border-right:1px solid #32302a;display:flex;align-items:center;justify-content:space-between;font-size:11px">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(track.name)}">${esc(track.name)}</span>
            <button class="btn ghost sm" style="padding:2px 6px;min-height:22px;font-size:10px" data-nle-action="toggle-mute" data-track="${esc(track.id)}">${track.muted ? '🔇' : '🔊'}</button>
          </div>
          <div class="nle-track-lane" data-track-lane="${esc(track.id)}" style="position:relative;width:${trackWidthPx}px;background:#141412">
            ${clipsHtml}
          </div>
        </div>`;
    }).join('');

    container.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 14px;background:#1b1a18;border-bottom:1px solid #32302a;flex-wrap:wrap;gap:8px">
        <div class="inline" style="gap:8px">
          <strong style="font-size:12px">Timeline Multicamadas</strong>
          <span class="tag">${tl.clips.length} clipes · ${fmtTime(tl.duration)}</span>
          <button class="btn sm ghost" data-nle-action="undo-revision" ${state.history.length < 2 ? 'disabled' : ''}>↶ Desfazer Revisão</button>
          <button class="btn sm ghost" data-nle-action="pack-v1">Compactar V1 (Sem Gaps)</button>
          <button class="btn sm ghost" data-nle-action="add-marker-now">+ Marcador no Playhead</button>
        </div>
        <div class="inline" style="gap:6px">
          <span style="font-size:11px;color:#999388">Zoom:</span>
          <button class="btn sm ghost" data-nle-action="zoom-out">−</button>
          <button class="btn sm ghost" data-nle-action="zoom-in">+</button>
        </div>
      </div>
      <div style="position:relative;overflow-x:auto;background:#121210">
        <div style="display:flex;height:24px;border-bottom:1px solid #32302a;background:#191816">
          <div style="width:190px;flex:none;border-right:1px solid #32302a;padding:4px 10px;font-size:10px;color:#8e887d">Clique na régua p/ mover agulha</div>
          <div id="nle-ruler-lane" style="position:relative;width:${trackWidthPx}px;cursor:ew-resize">
            ${rulerMarks.join('')}
            ${markersHtml}
          </div>
        </div>
        ${tracksHtml}
        ${rangeOverlayHtml}
        <div id="nle-playhead-line" style="position:absolute;top:0;bottom:0;left:${190 + state.playhead * state.zoomPxPerSec}px;width:2px;background:#eeb879;pointer-events:none;z-index:10">
          <div style="width:10px;height:10px;background:#eeb879;border-radius:50%;margin-left:-4px"></div>
        </div>
      </div>`;
  }

  function renderWorkstation() {
    renderStatusHeader();
    renderLeftPanel();
    renderCenterPanel();
    renderRightPanel();
    renderTimelinePanel();
  }

  async function uploadFiles(fileList) {
    if (!fileList?.length || !state.projectId) return;
    notify(`Importando ${fileList.length} arquivo(s)...`);
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/upload?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(f.name)}`);
        xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('Falha no upload de ' + f.name)));
        xhr.onerror = () => reject(new Error('Erro de rede no upload local'));
        xhr.send(f);
      });
    }
    notify('Mídias importadas com sucesso.');
    await loadProjectBundle(state.projectId);
  }

  function bindEventsOnce() {
    if (window.__dcNleBound) return;
    window.__dcNleBound = true;

    document.addEventListener('change', async e => {
      const t = e.target;
      if (t.id === 'studio-project') {
        await loadProjectBundle(t.value);
      } else if (t.id === 'studio-media-picker') {
        await uploadFiles(t.files);
      } else if (t.id === 'nle-aspect-select' || t.id === 'nle-fps-select') {
        const aspectRatio = $('nle-aspect-select')?.value || '16:9';
        const fps = +($('nle-fps-select')?.value || 30);
        await applyTimelineOps([{ type: 'setSettings', aspectRatio, fps }], `Formato alterado para ${aspectRatio} @ ${fps}fps`);
      }
    });

    document.addEventListener('click', async e => {
      const leftTabBtn = e.target.closest('[data-nle-left-tab]');
      if (leftTabBtn) {
        state.leftTab = leftTabBtn.dataset.nleLeftTab;
        renderLeftPanel();
        return;
      }

      const rightTabBtn = e.target.closest('[data-nle-right-tab]');
      if (rightTabBtn) {
        state.rightTab = rightTabBtn.dataset.nleRightTab;
        renderRightPanel();
        return;
      }

      const clipBlock = e.target.closest('[data-nle-clip]');
      if (clipBlock) {
        state.selectedClipId = clipBlock.dataset.nleClip;
        const c = getSelectedClip();
        if (c) {
          state.playhead = c.start;
          state.selectedTrackId = c.trackId;
        }
        renderCenterPanel();
        renderTimelinePanel();
        await syncEditorSelectionContext();
        return;
      }

      const ruler = e.target.closest('#nle-ruler-lane');
      if (ruler) {
        const rect = ruler.getBoundingClientRect();
        const x = Math.max(0, e.clientX - rect.left);
        state.playhead = +(x / state.zoomPxPerSec).toFixed(2);
        updatePlayerPreviewAtPlayhead();
        await syncEditorSelectionContext();
        return;
      }

      const actBtn = e.target.closest('[data-nle-action]');
      if (!actBtn) return;
      const action = actBtn.dataset.nleAction;

      if (action === 'play-toggle') return togglePlayback();
      if (action === 'step-back') {
        state.playhead = Math.max(0, +(state.playhead - 1).toFixed(2));
        updatePlayerPreviewAtPlayhead();
        return syncEditorSelectionContext();
      }
      if (action === 'step-fwd') {
        state.playhead = +(state.playhead + 1).toFixed(2);
        updatePlayerPreviewAtPlayhead();
        return syncEditorSelectionContext();
      }
      if (action === 'mark-in') {
        state.rangeStart = state.playhead;
        if (state.rangeEnd === null || state.rangeEnd <= state.rangeStart) {
          state.rangeEnd = +(state.rangeStart + 5).toFixed(2);
        }
        renderCenterPanel();
        renderTimelinePanel();
        return syncEditorSelectionContext();
      }
      if (action === 'mark-out') {
        state.rangeEnd = Math.max((state.rangeStart ?? 0) + 0.5, state.playhead);
        if (state.rangeStart === null) state.rangeStart = Math.max(0, +(state.rangeEnd - 5).toFixed(2));
        renderCenterPanel();
        renderTimelinePanel();
        return syncEditorSelectionContext();
      }
      if (action === 'clear-range') {
        state.rangeStart = null;
        state.rangeEnd = null;
        renderCenterPanel();
        renderTimelinePanel();
        return syncEditorSelectionContext();
      }
      if (action === 'zoom-in') {
        state.zoomPxPerSec = Math.min(80, state.zoomPxPerSec + 8);
        return renderTimelinePanel();
      }
      if (action === 'zoom-out') {
        state.zoomPxPerSec = Math.max(10, state.zoomPxPerSec - 8);
        return renderTimelinePanel();
      }

      if (action === 'insert-media') {
        const mediaName = actBtn.dataset.name;
        const trackId = actBtn.dataset.track || 'v1';
        const dur = Math.max(0.5, +actBtn.dataset.dur || 5);
        const start = trackId === 'v1' ? undefined : state.playhead;
        await applyTimelineOps(
          [{ type: 'addMedia', mediaName, trackId, start, inPoint: 0, duration: dur }],
          `Mídia inserida em ${trackId.toUpperCase()}`
        );
        return;
      }

      if (action === 'delete-media') {
        const name = actBtn.dataset.name;
        if (!confirm(`Remover arquivo "${name}" do projeto?`)) return;
        await api('/media/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: state.projectId, name })
        });
        return loadProjectBundle(state.projectId);
      }

      if (action === 'analyze-all') {
        notify('Executando análise de cenas, silêncios, waveforms e storyboard...');
        await api(`/projects/${encodeURIComponent(state.projectId)}/analyze`, { method: 'POST', body: '{}' });
        notify('Análise concluída e disponibilizada para o MCP.');
        return loadProjectBundle(state.projectId);
      }

      if (action === 'auto-cut-silences') {
        notify('Analisando silêncios e montando cortes ativos em V1...');
        const analysis = await api(`/projects/${encodeURIComponent(state.projectId)}/analyze`, { method: 'POST', body: '{}' });
        const ops = [{ type: 'clearTrack', trackId: 'v1' }];
        let cursor = 0;
        for (const item of analysis.items || []) {
          if (!item.video) continue;
          const segs = item.silences?.activeSegments?.length
            ? item.silences.activeSegments
            : [{ start: 0, duration: item.duration || 5 }];
          for (const seg of segs) {
            ops.push({
              type: 'addMedia',
              trackId: 'v1',
              mediaName: item.mediaName,
              start: cursor,
              inPoint: seg.start,
              duration: seg.duration,
              label: `${item.displayName} (${seg.start.toFixed(1)}s)`
            });
            cursor += seg.duration;
          }
        }
        if (ops.length > 1) {
          await applyTimelineOps(ops, 'Cortes automáticos sem silêncio aplicados em V1');
        }
        return;
      }

      if (action === 'create-motion') {
        const template = $('nle-motion-template')?.value || 'cinematic-title';
        const text = $('nle-motion-text')?.value || 'TÍTULO';
        const subtitle = $('nle-motion-sub')?.value || '';
        const palette = $('nle-motion-palette')?.value || 'warm-dark';
        const duration = +($('nle-motion-dur')?.value || 4);
        notify('Gerando e renderizando composição 2D/3D...');
        await api(`/projects/${encodeURIComponent(state.projectId)}/compositions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            template,
            text,
            subtitle,
            duration,
            style: { palette, depth: 0.7 },
            attachToTimeline: true,
            trackId: 'ov1',
            start: state.playhead
          })
        });
        notify('Composição 2D/3D criada e anexada em OV1.');
        return loadProjectBundle(state.projectId);
      }

      if (action === 'attach-comp') {
        const compId = actBtn.dataset.id;
        await api(`/projects/${encodeURIComponent(state.projectId)}/compositions/${encodeURIComponent(compId)}/attach`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackId: 'ov1', start: state.playhead })
        });
        return loadProjectBundle(state.projectId);
      }

      if (action === 'run-transcribe') {
        notify('Executando transcrição e segmentação de fala...');
        await api(`/projects/${encodeURIComponent(state.projectId)}/transcribe`, { method: 'POST', body: '{}' });
        notify('Transcrição salva nos recursos do projeto.');
        return loadProjectBundle(state.projectId);
      }

      if (action === 'auto-captions') {
        const tr = await api(`/projects/${encodeURIComponent(state.projectId)}/transcribe`, { method: 'POST', body: '{}' });
        const allSegs = (tr.transcripts || []).flatMap(t => t.segments || []);
        if (allSegs.length) {
          await applyTimelineOps(
            [{ type: 'addCaptions', trackId: 'cap1', replaceExisting: true, captions: allSegs }],
            `${allSegs.length} legendas sincronizadas adicionadas em CAP1`
          );
        }
        return;
      }

      if (action === 'add-single-caption') {
        const text = $('nle-manual-caption')?.value?.trim();
        if (!text) return;
        await applyTimelineOps(
          [{ type: 'addCaptions', trackId: 'cap1', captions: [{ start: state.playhead, duration: 3, text }] }],
          `Legenda adicionada em ${fmtTime(state.playhead)}`
        );
        return;
      }

      if (action === 'split-clip') {
        const clip = getSelectedClip();
        if (!clip) return;
        await applyTimelineOps([{ type: 'split', clipId: clip.id, at: state.playhead }], `Split em ${clip.id} (${state.playhead}s)`);
        return;
      }

      if (action === 'delete-clip') {
        const clip = getSelectedClip();
        if (!clip) return;
        const ripple = actBtn.dataset.ripple === '1';
        await applyTimelineOps(
          [{ type: ripple ? 'rippleDelete' : 'delete', clipId: clip.id, ripple }],
          `Clipe ${clip.id} removido`
        );
        return;
      }

      if (action === 'save-inspector') {
        const clip = getSelectedClip();
        if (!clip) return;
        const start = +($('insp-start')?.value ?? clip.start);
        const duration = +($('insp-dur')?.value ?? clip.duration);
        const inPoint = +($('insp-in')?.value ?? clip.inPoint);
        const scale = +($('insp-scale')?.value ?? 1);
        const volume = +($('insp-vol')?.value ?? 1);
        const transitionType = $('insp-trans')?.value || 'none';
        const ops = [
          { type: 'trim', clipId: clip.id, start, duration, inPoint },
          { type: 'setTransform', clipId: clip.id, scale },
          { type: 'setAudio', clipId: clip.id, volume },
          { type: 'setTransition', clipId: clip.id, transitionType, duration: 0.45 }
        ];
        await applyTimelineOps(ops, `Propriedades atualizadas em ${clip.id}`);
        return;
      }

      if (action === 'toggle-mute') {
        const trackId = actBtn.dataset.track;
        const tr = state.timeline?.tracks.find(t => t.id === trackId);
        if (!tr) return;
        await applyTimelineOps([{ type: 'updateTrack', trackId, muted: !tr.muted }], `Mute alternado na faixa ${trackId}`);
        return;
      }

      if (action === 'pack-v1') {
        await applyTimelineOps([{ type: 'packTrack', trackId: 'v1' }], 'Faixa V1 compactada sem gaps');
        return;
      }

      if (action === 'add-marker-now') {
        const label = prompt('Nome do marcador:', 'Ponto de destaque') || 'Marcador';
        await applyTimelineOps([{ type: 'addMarker', time: state.playhead, label }], `Marcador "${label}" adicionado`);
        return;
      }

      if (action === 'undo-revision') {
        if (state.history.length < 2) return;
        const prevRev = state.history[1].revision;
        await api(`/projects/${encodeURIComponent(state.projectId)}/timeline/restore`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetRevision: prevRev })
        });
        return loadProjectBundle(state.projectId);
      }

      if (action === 'restore-rev') {
        const rev = actBtn.dataset.rev;
        await api(`/projects/${encodeURIComponent(state.projectId)}/timeline/restore`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetRevision: rev })
        });
        return loadProjectBundle(state.projectId);
      }

      if (action === 'diff-rev' || action === 'compare-latest') {
        const fromRev = actBtn.dataset.rev || (state.history[1]?.revision || 'revision-1');
        state.diffResult = await api(
          `/projects/${encodeURIComponent(state.projectId)}/timeline/compare?from=${encodeURIComponent(fromRev)}&to=current`
        );
        return renderRightPanel();
      }

      if (action === 'run-qa-timeline' || action === 'run-qa-export') {
        notify('Executando verificação técnica de QA...');
        state.qaReport = await api(`/projects/${encodeURIComponent(state.projectId)}/qa`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ analyzeExport: action === 'run-qa-export' })
        });
        notify(`QA concluído: ${state.qaReport.metrics?.errorCount ?? 0} erro(s), ${state.qaReport.metrics?.warningCount ?? 0} aviso(s)`);
        return renderRightPanel();
      }

      if (action === 'resolve-approval') {
        const id = actBtn.dataset.id;
        const decision = actBtn.dataset.decision;
        await api(`/approvals/${encodeURIComponent(id)}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision })
        });
        return refreshLiveStatus();
      }

      if (action === 'start-render') {
        const resolution = $('nle-render-res')?.value || '1080p';
        const aspectRatio = $('nle-render-aspect')?.value || '16:9';
        const mode = resolution === '720p' ? 'preview' : 'export';
        notify(`Iniciando renderização (${mode} ${resolution} ${aspectRatio})...`);
        await api('/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: state.projectId, mode, resolution, aspectRatio, engine: 'ffmpeg' })
        });
        return refreshLiveStatus();
      }

      if (action === 'cancel-job') {
        const jobId = actBtn.dataset.job;
        await api(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: '{}' });
        return refreshLiveStatus();
      }

      if (action === 'copy-mcp-config') {
        const text = actBtn.dataset.config || '';
        try {
          await navigator.clipboard.writeText(text);
          notify('Configuração MCP copiada para a área de transferência!');
        } catch {}
        return;
      }

      if (action === 'obs-status' || action === 'obs-start' || action === 'obs-stop') {
        const obsAct = action.replace('obs-', '');
        const out = $('studio-obs-result');
        try {
          const r = await api('/obs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: obsAct, projectId: state.projectId })
          });
          if (out) out.textContent = JSON.stringify(r);
          if (obsAct === 'stop') await loadProjectBundle(state.projectId);
        } catch (err) {
          if (out) out.textContent = err.message;
        }
        return;
      }

      if (action === 'roblox-package') {
        const out = $('studio-roblox-result');
        const r = await api(`/projects/${encodeURIComponent(state.projectId)}/roblox`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sequence: 'deepcore_cinematic' })
        });
        if (out) out.textContent = `Gerado: ${r.scriptPath} (${r.shotCount} tomadas)`;
        return;
      }

      if (action === 'project-new') {
        const title = prompt('Título do novo projeto:', 'Novo Projeto Audiovisual');
        if (!title || !title.trim()) return;
        try {
          const format = state.timeline?.settings?.aspectRatio || '16:9';
          const fps = state.timeline?.settings?.fps || 30;
          const created = await api('/projects', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: title.trim(),
              format,
              fps,
              workspaceId: state.projectData?.workspaceId || state.status?.activeWorkspaceId || undefined
            })
          });
          const newId = created.project?.id;
          await refreshProjectsList(newId);
          if (newId) await loadProjectBundle(newId);
          notify(`Projeto "${created.project?.title || title.trim()}" criado.`);
        } catch (err) {
          notify(err.message, true);
        }
        return;
      }

      if (action === 'project-rename') {
        if (!state.projectId) return;
        const currentTitle = state.projectData?.title || state.projectId;
        const nextTitle = prompt('Novo título para o projeto:', currentTitle);
        if (!nextTitle || !nextTitle.trim() || nextTitle.trim() === currentTitle) return;
        try {
          const res = await api(`/projects/${encodeURIComponent(state.projectId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: nextTitle.trim() })
          });
          state.projectData = res.project || { ...state.projectData, title: nextTitle.trim() };
          await refreshProjectsList(state.projectId);
          renderWorkstation();
          notify(`Projeto renomeado para "${state.projectData.title}".`);
        } catch (err) {
          notify(err.message, true);
        }
        return;
      }

      if (action === 'project-duplicate') {
        if (!state.projectId) return;
        try {
          notify('Duplicando projeto e timeline...');
          const res = await api(`/projects/${encodeURIComponent(state.projectId)}/duplicate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
          });
          const copyId = res.project?.id;
          await refreshProjectsList(copyId);
          if (copyId) await loadProjectBundle(copyId);
          notify(`Projeto duplicado: "${res.project?.title || copyId}".`);
        } catch (err) {
          notify(err.message, true);
        }
        return;
      }

      if (action === 'project-archive') {
        if (!state.projectId) return;
        const nextArchived = !state.projectData?.archived;
        const title = state.projectData?.title || state.projectId;
        if (!confirm(`${nextArchived ? 'Arquivar' : 'Desarquivar'} o projeto "${title}"?`)) return;
        try {
          const res = await api(`/projects/${encodeURIComponent(state.projectId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ archived: nextArchived })
          });
          state.projectData = res.project || { ...state.projectData, archived: nextArchived };
          await refreshProjectsList(state.projectId);
          renderWorkstation();
          notify(nextArchived ? `Projeto "${title}" arquivado.` : `Projeto "${title}" restaurado.`);
        } catch (err) {
          notify(err.message, true);
        }
        return;
      }

      if (action === 'project-delete') {
        if (!state.projectId) return;
        const title = state.projectData?.title || state.projectId;
        if (!confirm(`Excluir permanentemente o projeto "${title}" (${state.projectId})? Esta ação não pode ser desfeita.`)) return;
        try {
          const deletedId = state.projectId;
          await api(`/projects/${encodeURIComponent(deletedId)}`, { method: 'DELETE' });
          state.projectId = '';
          const remaining = await refreshProjectsList('');
          const nextId = remaining[0]?.id || '';
          if (nextId) {
            await loadProjectBundle(nextId);
          } else {
            state.projectData = null;
            state.timeline = null;
            renderWorkstation();
          }
          notify(`Projeto "${title}" excluído.`);
        } catch (err) {
          notify(err.message, true);
        }
        return;
      }
    });
  }

  async function mount() {
    const projectSelect = $('studio-project');
    if (!projectSelect) {
      clearInterval(poller);
      poller = null;
      return;
    }

    bindEventsOnce();
    await migrateBrowserLegacyOnce();

    // Populate project selector and quick actions from server state so projects created via MCP also appear
    await refreshProjectsList(localStorage.getItem('dc.studio.project'));

    const targetPid = projectSelect.value || 'proj-deepcore-boss';
    await loadProjectBundle(targetPid);

    clearInterval(poller);
    poller = setInterval(() => {
      if ($('studio-project') && !document.hidden) refreshLiveStatus();
    }, 2500);
  }

  window.DCStudio = { mount, loadProjectBundle };
})();
