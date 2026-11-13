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
    rightTab: 'mcp',  // 'mcp' | 'history' | 'qa' | 'jobs'
    mcpInfo: null,
    desktopSettings: null,
    dependencies: null,
    dependencySummary: null,
    storageInfo: null,
    whisperModels: null
  };

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtBytes = n => {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '—';
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(0) + ' KB';
    if (v < 1024 * 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
    return (v / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  };
  const fmtTime = sec => {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const rem = (s % 60).toFixed(1).padStart(4, '0');
    return `${String(m).padStart(2, '0')}:${rem}`;
  };

  let resolvedOrigin = null;
  const isTauriDesktop = () => Boolean(window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke || window.__TAURI_INTERNALS__?.invoke);
  async function tauriInvoke(cmd, args = {}) {
    const inv = window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke || window.__TAURI_INTERNALS__?.invoke;
    if (!inv) return null;
    return inv(cmd, args);
  }
  async function resolveApiOrigin() {
    const proto = window.location?.protocol || '';
    if (proto === 'http:' || proto === 'https:') return '';
    if (resolvedOrigin) return resolvedOrigin;
    try {
      const info = await tauriInvoke('get_desktop_info');
      const base = info?.backendUrl || info?.url;
      if (base) { resolvedOrigin = String(base).replace(/\/+$/, ''); return resolvedOrigin; }
    } catch {}
    return '';
  }
  const apiUrl = path => `${resolvedOrigin || ''}/api${path.startsWith('/') ? path : '/' + path}`;

  function cleanUiErrorMessage(raw, fallback = 'Não foi possível concluir a operação. Tente novamente.') {
    if (raw == null) return fallback;
    let text = typeof raw === 'string'
      ? raw
      : (typeof raw?.message === 'string' ? raw.message : (typeof raw?.error === 'string' ? raw.error : String(raw)));
    text = text.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!text) return fallback;
    if (/#<\s*CLIXML|<Objs\b|System\.Management\.Automation|PropertyAssignmentException/i.test(text)) {
      text = text.replace(/#<\s*CLIXML[\s\S]*$/i, '').replace(/<Objs[\s\S]*?<\/Objs>/gi, ' ').trim();
    }
    text = text
      .replace(/_x000D__x000A_|_x000A_|_x000D_/g, '\n')
      .replace(/<\/?(?:Objs|Obj|TN|T|MS|S|B|I32|I64|U32|Props|ToString|LST|Nil|Ref)[^>]*>/gi, ' ');
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).filter(line => {
      if (/^(at\s+.+\(.+\)|at\s+[A-Za-z0-9_.$]+.*:\d+)/i.test(line)) return false;
      if (/^(CategoryInfo|FullyQualifiedErrorId|ScriptStackTrace)\s*:/i.test(line)) return false;
      if (/^(No linha:\d+|At line:\d+|Em .+?:\d+\s+caractere:\d+|\+\s*~+|\+\s+CategoryInfo|\+\s+FullyQualifiedErrorId)/i.test(line)) return false;
      if (/^(System\.Management\.Automation\.|Microsoft\.PowerShell\.)/i.test(line)) return false;
      if (/PropertyAssignmentException|ReadOnlyProperty|#<\s*CLIXML|<Objs\b/i.test(line)) return false;
      return true;
    });
    text = lines.join(' ').replace(/\s+/g, ' ').replace(/^Error:\s*/i, '').trim();
    if (!text || /#<\s*CLIXML|<Objs\b|PropertyAssignmentException|System\.Management\.Automation/i.test(text)) {
      return fallback;
    }
    return text.length > 260 ? `${text.slice(0, 257).trimEnd()}…` : text;
  }

  async function api(path, options = {}) {
    await resolveApiOrigin();
    const res = await fetch(apiUrl(path), { cache: 'no-store', ...options });
    let data;
    try {
      data = await res.json();
    } catch {
      data = { error: 'Resposta inválida do servidor local' };
    }
    if (!res.ok) throw new Error(cleanUiErrorMessage(data?.error || data?.message, `Erro HTTP ${res.status}`));
    return data;
  }

  function showStudioToast(msg, isError = false) {
    const clean = isError ? cleanUiErrorMessage(msg, 'Erro inesperado na operação.') : cleanUiErrorMessage(msg, String(msg || ''));
    notify(clean, isError);
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = clean;
    el.style.borderColor = isError ? '#a65045' : '#8d633a';
    clearTimeout(window.__csStudioToastTimer);
    window.__csStudioToastTimer = setTimeout(() => document.getElementById('toast')?.remove(), 3600);
  }

  async function copyText(text, successMsg = 'Copiado para a área de transferência') {
    const v = String(text ?? '');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(v);
        showStudioToast(successMsg);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = v;
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) { showStudioToast(successMsg); return true; }
    } catch {}
    showStudioToast('Não foi possível copiar automaticamente', true);
    return false;
  }

  async function desktopOpenPath(opts = {}) {
    const payload = { reveal: opts.reveal !== false, ...opts };
    if (payload.kind === 'export' || payload.kind === 'media') delete payload.kind;
    if (isTauriDesktop()) {
      try {
        if (payload.kind === 'logs') return await tauriInvoke('open_logs_folder');
        if (payload.targetPath) return await tauriInvoke('reveal_in_explorer', { path: payload.targetPath, targetPath: payload.targetPath, reveal: payload.reveal });
      } catch {}
    }
    return api('/desktop/open-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  }

  async function desktopPickPath(opts = {}) {
    const mode = opts.mode || 'folder';
    const title = opts.title || 'Selecionar caminho';
    const initialDir = opts.initialDir || undefined;
    const defaultName = opts.defaultName || undefined;
    const filters = Array.isArray(opts.filters) ? opts.filters : undefined;

    if (isTauriDesktop()) {
      try {
        let res = null;
        if (mode === 'save') {
          res = await tauriInvoke('save_file_dialog', { title, initialDir, defaultName, filters });
        } else if (mode === 'file') {
          res = await tauriInvoke('pick_file_dialog', { title, initialDir, filters });
        } else {
          res = await tauriInvoke('pick_folder_dialog', { title, initialDir });
        }
        if (res && typeof res === 'object') {
          if (res.cancelled || res.canceled || !res.path) return null;
          return res.path;
        }
      } catch {}
    }

    const res = await api('/desktop/pick-path', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, title, initialDir, defaultName, filters })
    });
    if (res?.cancelled || res?.canceled || !res?.path) return null;
    return res.path;
  }

  async function desktopOpenFile(opts = {}) {
    const targetPath = opts.targetPath || opts.path || undefined;
    if (isTauriDesktop() && targetPath) {
      try {
        await tauriInvoke('open_file_default', { path: targetPath, targetPath });
        return { ok: true, via: 'tauri' };
      } catch {}
    }
    return api('/desktop/open-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: opts.jobId || undefined, targetPath })
    });
  }

  async function desktopCopyFile(opts = {}) {
    return api('/desktop/copy-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: opts.jobId || undefined,
        sourcePath: opts.sourcePath || undefined,
        destPath: opts.destPath,
        overwrite: Boolean(opts.overwrite)
      })
    });
  }

  async function desktopOpenExternal(url) {
    if (!url) return;
    if (isTauriDesktop()) {
      try { await tauriInvoke('open_external_url', { url }); return; } catch {}
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function isLocalHttpUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, window.location.href);
      return /^https?:$/i.test(u.protocol) && ['127.0.0.1', 'localhost', '::1', 'tauri.localhost'].includes(u.hostname.toLowerCase());
    } catch { return false; }
  }

  document.addEventListener('click', ev => {
    if (!isTauriDesktop()) return;
    const anchor = ev.target?.closest?.('a[href]');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) && !isLocalHttpUrl(href)) {
      ev.preventDefault();
      desktopOpenExternal(anchor.href);
    }
  });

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
      <button class="btn sm" data-nle-action="open-video-editor" title="Abrir este projeto no Editor de Vídeo" ${!state.projectId ? 'disabled' : ''}>Abrir no Editor</button>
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

    const [bundle, hist, jobs, monitor, status, mcpInfo] = await Promise.all([
      api(`/projects/${encodeURIComponent(projectId)}`),
      api(`/projects/${encodeURIComponent(projectId)}/timeline/history`),
      api(`/jobs?project=${encodeURIComponent(projectId)}`),
      api('/mcp/monitor'),
      api('/status'),
      api('/mcp/integration-info').catch(() => state.mcpInfo)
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
    if (mcpInfo) state.mcpInfo = mcpInfo;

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
    const httpEndpoint = mcp.httpEndpoint || state.mcpInfo?.httpUrl || `${window.location.origin}/mcp`;
    const stdioCmd = state.mcpInfo?.stdioLauncher || mcp.stdioCommand || 'node src/mcp/stdio.js';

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
        <div class="inline" style="gap:6px">
          <span style="font-size:11px;color:#eeb879" id="studio-banner-msg">
            Revisão ativa: <strong>${esc(state.timeline?.revision || 'revision-1')}</strong> · Endpoint MCP: <code>${esc(httpEndpoint)}</code>
          </span>
          <button class="btn sm" data-nle-action="open-system-modal" data-tab="system">Sistema & Dependências</button>
          <button class="btn sm" data-nle-action="open-system-modal" data-tab="whisper">Whisper</button>
          <button class="btn sm" data-nle-action="open-system-modal" data-tab="mcp">Config MCP</button>
          <button class="btn sm ghost" data-nle-action="open-logs-folder">Logs</button>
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
        const expectedSrc = apiUrl(`/media/file?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(mainClip.mediaName)}`);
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
            ? state.medias.map(m => {
              const isMissing = Boolean(m.missingMedia || m.missing || m.status === 'missing');
              return `
              <div class="studio-item" style="padding:10px;${isMissing ? 'border-color:#7c3832;background:#231818' : ''}">
                <div class="inline" style="justify-content:space-between;margin:0">
                  <strong style="font-size:11px">${esc(m.displayName || m.name)}</strong>
                  ${isMissing ? '<span class="tag red">Mídia ausente</span>' : `<span class="tag">${m.video ? 'Vídeo' : m.audio ? 'Áudio' : 'Img'}</span>`}
                </div>
                <small>${m.duration ? fmtTime(m.duration) + ' · ' : ''}${m.width ? m.width + '×' + m.height + ' · ' : ''}${fmtBytes(m.bytes)}</small>
                <div class="inline" style="margin-top:6px;gap:5px">
                  ${isMissing
                    ? `<button class="btn sm primary" data-nle-action="relink-media" data-name="${esc(m.name)}">Relinkar mídia</button>`
                    : `
                      ${m.video ? `<button class="btn sm primary" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="v1" data-dur="${m.duration || 5}">+ V1</button>` : ''}
                      ${m.video ? `<button class="btn sm" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="v2" data-dur="${m.duration || 5}">+ B-Roll (V2)</button>` : ''}
                      ${m.audio && !m.video ? `<button class="btn sm primary" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="a2" data-dur="${m.duration || 30}">+ Música (A2)</button>` : ''}
                      ${m.audio && !m.video ? `<button class="btn sm" data-nle-action="insert-media" data-name="${esc(m.name)}" data-track="a3" data-dur="${m.duration || 4}">+ SFX (A3)</button>` : ''}
                      <button class="btn sm ghost" data-nle-action="reveal-media" data-name="${esc(m.name)}" title="Revelar no Explorador">📁</button>
                    `}
                  <button class="btn sm ghost" data-nle-action="delete-media" data-name="${esc(m.name)}">✕</button>
                </div>
              </div>`;
            }).join('')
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
                <button class="btn sm ghost" data-nle-action="preview-html" data-url="${esc(apiUrl(`/projects/${encodeURIComponent(state.projectId)}/compositions/${encodeURIComponent(c.id)}/html`))}" data-title="${esc(c.name || 'Composição HTML')}">Ver HTML</button>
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
      const mcpHttpUrl = monitor.transports?.streamableHttp?.url || state.status?.mcp?.httpEndpoint || state.mcpInfo?.httpUrl || `${window.location.origin}/mcp`;
      const stdioLauncher = state.mcpInfo?.stdioLauncher || (monitor.transports?.stdio ? `${monitor.transports.stdio.command} ${(monitor.transports.stdio.args || []).join(' ')}` : 'node src/mcp/stdio.js');
      const genericCfg = state.mcpInfo?.clients?.genericStdio || {
        mcpServers: {
          'creative-studio': {
            command: state.mcpInfo?.stdioLauncher || 'node',
            args: state.mcpInfo?.stdioLauncher ? [] : [monitor.transports?.stdio?.args?.[0] || 'src/mcp/stdio.js']
          }
        }
      };
      const mcpConfigSnippet = typeof genericCfg === 'string' ? genericCfg : JSON.stringify(genericCfg, null, 2);

      bodyHtml = `
        <div style="background:#1c1b18;border:1px solid #4b3e30;border-radius:10px;padding:12px;margin-bottom:12px">
          <div class="inline" style="justify-content:space-between;margin-bottom:6px">
            <strong style="font-size:12px;color:#eeb879">Servidor MCP Universal Ativo</strong>
            <span class="tag green">${monitor.tools?.length || state.status?.mcp?.toolCount || state.mcpInfo?.toolCount || 104} Tools</span>
          </div>
          <div style="font-size:11px;color:#b2aca1;line-height:1.6">
            <div><strong>Streamable HTTP:</strong> <code>${esc(mcpHttpUrl)}</code></div>
            <div><strong>stdio:</strong> <code>${esc(stdioLauncher)}</code></div>
          </div>
          <div class="inline" style="margin-top:8px">
            <button class="btn sm" data-nle-action="copy-mcp-config" data-config="${esc(mcpConfigSnippet)}">Copiar Config JSON (stdio)</button>
            <button class="btn sm ghost" data-nle-action="copy-mcp-config" data-config="${esc(mcpHttpUrl)}">Copiar URL HTTP</button>
            <button class="btn sm primary" data-nle-action="open-system-modal" data-tab="mcp">Integrações & Teste</button>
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
                    <button class="btn sm primary" data-nle-action="open-export" data-job="${esc(j.id)}">Abrir vídeo</button>
                    <button class="btn sm" data-nle-action="reveal-export" data-job="${esc(j.id)}">Mostrar na pasta</button>
                    ${j.compositionDir ? `<button class="btn sm" data-nle-action="preview-html" data-url="${esc(apiUrl(`/composition?job=${encodeURIComponent(j.id)}`))}" data-title="Prévia HyperFrames">HTML HyperFrames</button>` : ''}
                  </div>
                  <video controls preload="metadata" class="studio-preview" src="${apiUrl(`/outputs/file?job=${encodeURIComponent(j.id)}`)}"></video>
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
        xhr.open('POST', apiUrl(`/upload?project=${encodeURIComponent(state.projectId)}&name=${encodeURIComponent(f.name)}`));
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
        await copyText(actBtn.dataset.config || '', 'Configuração MCP copiada para a área de transferência!');
        return;
      }

      if (action === 'open-system-modal') {
        openSystemModal(actBtn.dataset.tab || 'system');
        return;
      }

      if (action === 'open-logs-folder') {
        try { await desktopOpenPath({ kind: 'logs', reveal: false }); } catch (e) { showStudioToast(e.message, true); }
        return;
      }

      if (action === 'reveal-media') {
        const name = actBtn.dataset.name;
        const m = state.medias.find(x => x.name === name);
        try {
          await desktopOpenPath({ projectId: state.projectId, mediaName: name, targetPath: m?.resolvedPath || m?.path, reveal: true });
        } catch (e) { showStudioToast(e.message, true); }
        return;
      }

      if (action === 'relink-media') {
        const name = actBtn.dataset.name;
        const m = state.medias.find(x => x.name === name);
        try {
          const picked = await desktopPickPath({ mode: 'file', title: `Localizar mídia "${m?.displayName || name}"` });
          if (!picked) return;
          await api(`/projects/${encodeURIComponent(state.projectId)}/media/relink`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ assetId: m?.id || name, mediaName: name, newPath: picked })
          });
          showStudioToast(`Mídia "${m?.displayName || name}" relinkada!`);
          await loadProjectBundle(state.projectId);
        } catch (e) { showStudioToast(e.message, true); }
        return;
      }

      if (action === 'open-video-editor') {
        const dest = state.projectId ? `/editor#/project/${encodeURIComponent(state.projectId)}` : '/editor';
        window.location.assign(dest);
        return;
      }

      if (action === 'preview-html') {
        openInternalHtmlModal(actBtn.dataset.url, actBtn.dataset.title || 'Prévia HTML');
        return;
      }

      if (action === 'open-export') {
        const jobId = actBtn.dataset.job;
        const j = state.jobs.find(x => x.id === jobId);
        try {
          await desktopOpenFile({ jobId, targetPath: j?.outputPath });
        } catch (e) { showStudioToast(e.message, true); }
        return;
      }

      if (action === 'reveal-export') {
        const jobId = actBtn.dataset.job;
        const j = state.jobs.find(x => x.id === jobId);
        try {
          await desktopOpenPath({ projectId: j?.projectId || state.projectId, jobId, targetPath: j?.outputPath, reveal: true });
        } catch (e) { showStudioToast(e.message, true); }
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

  /* ---------- Desktop Settings Modal (Sistema, Whisper, MCP) & Onboarding ---------- */

  const DEP_STATUS_PT = {
    available_compatible: ['Pronto', 'ok'],
    ready: ['Pronto', 'ok'],
    ok: ['Pronto', 'ok'],
    available_incompatible: ['Incompatível', 'warn'],
    incompatible: ['Incompatível', 'warn'],
    not_installed: ['Ausente', 'warn'],
    requires_download: ['Ausente', 'warn'],
    missing: ['Ausente', 'warn'],
    downloading: ['Baixando', 'info'],
    installed_pending_verification: ['Pendente', 'warn'],
    optional_disabled: ['Opcional', 'opt'],
    failed: ['Falhou', 'err'],
    error: ['Falhou', 'err']
  };
  const TIER_PT = {
    bundled: 'Empacotado',
    managed: 'Gerenciado',
    external_configured: 'Configurado',
    configured: 'Configurado',
    system_discovered: 'Sistema',
    system: 'Sistema',
    fallback: 'Fallback'
  };

  let overlayCleanup = null;
  function closeOverlay() {
    if (overlayCleanup) { overlayCleanup(); overlayCleanup = null; }
    document.getElementById('cs-desktop-overlay')?.remove();
  }

  function createOverlayRoot(title, extraClass = '') {
    closeOverlay();
    const shade = document.createElement('div');
    shade.id = 'cs-desktop-overlay';
    shade.className = 'cs-overlay-shade';
    shade.innerHTML = `
      <div class="cs-overlay-modal ${extraClass}" role="dialog" aria-modal="true">
        <div class="cs-overlay-head">
          <h2>${esc(title)}</h2>
          <button class="btn sm ghost" data-cs-close="1">✕</button>
        </div>
        <div class="cs-overlay-body" id="cs-overlay-body"></div>
        <div class="cs-overlay-foot" id="cs-overlay-foot"></div>
      </div>`;
    const onKey = ev => {
      if (ev.key === 'Escape') { ev.stopPropagation(); closeOverlay(); }
    };
    shade.addEventListener('pointerdown', ev => { if (ev.target === shade) closeOverlay(); });
    shade.querySelector('[data-cs-close]')?.addEventListener('click', closeOverlay);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(shade);
    let whisperTimer = null;
    overlayCleanup = () => {
      clearTimeout(whisperTimer);
      document.removeEventListener('keydown', onKey, true);
    };
    return {
      shade,
      body: shade.querySelector('#cs-overlay-body'),
      foot: shade.querySelector('#cs-overlay-foot'),
      setWhisperTimer: id => { clearTimeout(whisperTimer); whisperTimer = id; }
    };
  }

  function openInternalHtmlModal(url, title = 'Prévia HTML') {
    if (!url) return;
    const { body, foot } = createOverlayRoot(title, 'cs-overlay-wide');
    body.innerHTML = `<iframe src="${esc(url)}" style="width:100%;height:70vh;border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:#0d0e11"></iframe>`;
    foot.innerHTML = `<button class="btn sm" data-cs-close-preview="1">Fechar</button>`;
    foot.querySelector('[data-cs-close-preview]')?.addEventListener('click', closeOverlay);
  }

  function renderStorageSection(stg) {
    const u = stg?.usage || {};
    const ws = Math.max(0, Number(u.workspaceBytes) || 0);
    const md = Math.max(0, Number(u.modelsBytes) || 0);
    const ca = Math.max(0, Number(u.cacheBytes) || 0);
    const lg = Math.max(0, Number(u.logsBytes) || 0);
    const sum = Math.max(1, ws + md + ca + lg);
    const pct = v => `${((v / sum) * 100).toFixed(1)}%`;
    return `
      <div class="cs-box">
        <div class="inline" style="justify-content:space-between;font-size:11px;color:#b2aca1">
          <strong>Uso em disco: ${fmtBytes(u.totalBytes ?? (ws + md + ca + lg))}</strong>
          <span>${u.diskFreeBytes != null ? `Livre no volume: ${fmtBytes(u.diskFreeBytes)}` : ''}</span>
        </div>
        <div class="cs-storage-bar">
          ${ws ? `<div class="cs-storage-seg" style="width:${pct(ws)};background:#3f7fd6" title="Workspace"></div>` : ''}
          ${md ? `<div class="cs-storage-seg" style="width:${pct(md)};background:#eeb879" title="Modelos Whisper"></div>` : ''}
          ${ca ? `<div class="cs-storage-seg" style="width:${pct(ca)};background:#8a63d2" title="Cache"></div>` : ''}
          ${lg ? `<div class="cs-storage-seg" style="width:${pct(lg)};background:#3fa57a" title="Logs"></div>` : ''}
        </div>
        <div class="inline" style="font-size:11px;color:#aaa69d;gap:14px">
          <span>● Workspace: ${fmtBytes(ws)}</span>
          <span>● Modelos: ${fmtBytes(md)}</span>
          <span>● Cache: ${fmtBytes(ca)}</span>
          <span>● Logs: ${fmtBytes(lg)}</span>
        </div>
      </div>`;
  }

  function normSettings(raw) {
    return raw?.settings && typeof raw.settings === 'object' ? raw.settings : (raw || {});
  }

  function formatDevCmd(d) {
    if (!d) return '';
    if (typeof d === 'string') return d;
    if (typeof d === 'object') return [d.command, ...(Array.isArray(d.args) ? d.args : [])].filter(Boolean).join(' ');
    return String(d);
  }

  function formatSnippet(raw) {
    if (!raw) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw.toml === 'string' && raw.toml.trim()) return raw.toml;
    return JSON.stringify(raw, null, 2);
  }

  function formatDiagLines(diagRes) {
    const diag = diagRes?.diagnostics || diagRes || {};
    const lines = [];
    if (Array.isArray(diag.recommendations)) {
      for (const r of diag.recommendations) lines.push(`[${r.severity || 'info'}] ${r.message || r.componentId || ''}`);
    }
    if (!lines.length && Array.isArray(diag.issues)) {
      for (const x of diag.issues) lines.push(typeof x === 'string' ? x : (x.message || x.id || ''));
    }
    if (!lines.length) {
      lines.push(diag.summary || diagRes?.message || (diagRes?.ok !== false ? 'Todos os componentes principais passaram no diagnóstico.' : diagRes?.error || 'Diagnóstico concluído com avisos.'));
    }
    if (diag.diskFreeBytes != null) lines.push(`Livre em disco: ${fmtBytes(diag.diskFreeBytes)} · Whisper: ${diag.whisperDefaultModel || 'small'}`);
    return lines;
  }

  function formatMcpSummary(r) {
    if (!r) return '';
    if (r.message) return r.message;
    const parts = [];
    if (r.toolCount != null) parts.push(`${r.toolCount} tools`);
    if (r.httpReachable !== undefined) parts.push(`HTTP: ${r.httpReachable ? 'OK' : (r.httpError || 'Offline')}`);
    if (r.stdioLauncherAvailable !== undefined) parts.push(`stdio: ${r.stdioLauncherAvailable ? 'Binário OK' : (r.stdioScriptAvailable ? 'Script Node' : 'Ausente')}`);
    if (r.latencyMs != null) parts.push(`${r.latencyMs}ms`);
    return parts.join(' · ') || r.error || 'Pronto';
  }

  async function openSystemModal(initialTab = 'system') {
    let tab = ['system', 'whisper', 'mcp'].includes(initialTab) ? initialTab : 'system';
    const ov = createOverlayRoot('Configurações do Sistema — Creative Studio');
    let diagResult = null;
    let mcpTest = null;
    let previewKey = 'claudeDesktop';
    let draft = {};
    let loadedSettings = false;

    const schedulePoll = () => {
      if (!document.getElementById('cs-desktop-overlay')) return;
      const models = state.whisperModels?.models || [];
      if (!models.some(m => m.status === 'downloading')) return;
      ov.setWhisperTimer(setTimeout(async () => {
        try {
          state.whisperModels = await api('/whisper/models');
          if (tab === 'whisper') renderModal();
        } catch {}
        schedulePoll();
      }, 850));
    };

    const loadTab = async t => {
      try {
        if (t === 'system') {
          const [deps, stg, setRaw] = await Promise.all([
            api('/system/dependencies'),
            api('/system/storage').catch(() => null),
            api('/system/settings').catch(() => null)
          ]);
          state.dependencies = deps.manifest || [];
          state.dependencySummary = deps.summary || null;
          if (stg) state.storageInfo = stg;
          const s = normSettings(setRaw);
          state.desktopSettings = s;
          if (!loadedSettings) {
            loadedSettings = true;
            const p = stg?.paths || {};
            draft = {
              projectsDir: s.projectsDir ?? p.projectsDir ?? '',
              assetsDir: s.assetsDir ?? p.assetsDir ?? '',
              cacheDir: s.cacheDir ?? p.cacheDir ?? '',
              exportsDir: s.exportsDir ?? p.exportsDir ?? '',
              obsPath: s.obsPath ?? '',
              blenderPath: s.blenderPath ?? ''
            };
          }
        } else if (t === 'whisper') {
          state.whisperModels = await api('/whisper/models');
          schedulePoll();
        } else if (t === 'mcp') {
          state.mcpInfo = await api('/mcp/integration-info');
        }
      } catch (e) { showStudioToast(e.message, true); }
      if (document.getElementById('cs-desktop-overlay')) renderModal();
    };

    const renderModal = () => {
      const tabsHtml = `
        <div class="cs-tabs">
          <button class="cs-tab ${tab === 'system' ? 'on' : ''}" data-cs-tab="system">Sistema e Dependências</button>
          <button class="cs-tab ${tab === 'whisper' ? 'on' : ''}" data-cs-tab="whisper">Modelos Whisper</button>
          <button class="cs-tab ${tab === 'mcp' ? 'on' : ''}" data-cs-tab="mcp">Integrações MCP</button>
        </div>`;

      let inner = '';
      if (tab === 'system') {
        const manifest = state.dependencies || [];
        const sum = state.dependencySummary || {
          total: manifest.length,
          ready: manifest.filter(d => d.status === 'available_compatible').length,
          warnings: manifest.filter(d => ['available_incompatible', 'not_installed', 'requires_download'].includes(d.status)).length,
          failed: manifest.filter(d => d.status === 'failed').length
        };
        const paths = state.storageInfo?.paths || {};
        inner = `
          <div class="cs-summary">
            <div class="inline" style="gap:6px">
              <span class="cs-badge info">${isTauriDesktop() ? 'Aplicativo Desktop (Tauri)' : 'Navegador Local'}</span>
              <span class="cs-badge ok">Prontos: ${sum.ready ?? 0}/${sum.total ?? manifest.length}</span>
              ${sum.warnings ? `<span class="cs-badge warn">Avisos: ${sum.warnings}</span>` : ''}
              ${sum.failed ? `<span class="cs-badge err">Falhas: ${sum.failed}</span>` : ''}
            </div>
            <div class="inline" style="gap:6px">
              <button class="btn sm" data-cs-act="verify-all">Verificar novamente</button>
              <button class="btn sm" data-cs-act="diagnose">Executar diagnóstico</button>
              <button class="btn sm" data-cs-act="open-logs">Abrir pasta de logs</button>
              <button class="btn sm" data-cs-act="clear-cache">Limpar cache</button>
              <button class="btn sm" data-cs-act="open-onboarding">Assistente inicial</button>
              ${isTauriDesktop() ? '<button class="btn sm" style="color:#dda89c" data-cs-act="restart-backend">Reiniciar backend</button>' : ''}
            </div>
          </div>
          ${diagResult ? `<div class="cs-box" style="border-color:#d18b50">
            <strong style="font-size:12px">${diagResult.ok === false ? 'Diagnóstico com avisos' : 'Diagnóstico completo'}</strong>
            <div style="font-size:11px;color:#c5bfb4">${formatDiagLines(diagResult).map(l => esc(l)).join('<br>')}</div>
          </div>` : ''}
          ${manifest.map(item => {
            const raw = String(item.status || '').toLowerCase();
            const [stLabel, stTone] = DEP_STATUS_PT[raw] || [item.status || 'Desconhecido', 'opt'];
            const finalTone = (raw === 'not_installed' || raw === 'requires_download') && item.optional ? 'opt' : stTone;
            const tierLabel = item.sourceTier ? (TIER_PT[item.sourceTier] || item.sourceTier) : '';
            return `
              <div class="cs-dep-row">
                <div class="cs-dep-head">
                  <div class="inline" style="gap:6px">
                    <strong style="font-size:12px">${esc(item.name || item.id)}</strong>
                    <span class="cs-badge ${finalTone}">${esc(stLabel)}</span>
                    ${tierLabel ? `<span class="cs-badge tier">${esc(tierLabel)}</span>` : ''}
                    ${item.optional ? '<span class="cs-badge opt">Opcional</span>' : ''}
                  </div>
                  <div class="inline" style="gap:5px">
                    <button class="btn sm" data-cs-act="verify-one" data-id="${esc(item.id)}">Verificar</button>
                    ${item.status !== 'available_compatible' ? `<button class="btn sm" data-cs-act="repair-one" data-id="${esc(item.id)}">Reparar</button>` : ''}
                  </div>
                </div>
                <div style="font-size:11px;color:#aaa69d">
                  Versão: ${esc(item.detectedVersion || '—')}${item.requiredVersion ? ` (req: ${esc(item.requiredVersion)})` : ''}
                  ${item.architecture ? ` · Arq: ${esc(item.architecture)}` : ''}
                  ${item.functionalCheckPassed === true ? ' · <span style="color:#a8cba6">Teste funcional OK</span>' : item.functionalCheckPassed === false ? ' · <span style="color:#eeb879">Fallback / pendente</span>' : ''}
                </div>
                ${item.details ? `<div style="font-size:11px;color:#b8b2a6">${esc(item.details)}</div>` : ''}
                ${(item.resolvedPath || item.expectedPath) ? `<div class="cs-path-mono">${esc(item.resolvedPath || item.expectedPath)}</div>` : ''}
              </div>`;
          }).join('') || '<div class="skeleton">Carregando dependências…</div>'}
          ${state.storageInfo ? renderStorageSection(state.storageInfo) : ''}
          <div class="cs-box">
            <strong style="font-size:12px">Diretórios e Ferramentas Externas</strong>
            <div class="cs-form-grid">
              ${[
                ['projectsDir', 'Projetos', 'folder'],
                ['assetsDir', 'Biblioteca / Assets', 'folder'],
                ['cacheDir', 'Cache', 'folder'],
                ['exportsDir', 'Exportações', 'folder'],
                ['obsPath', 'OBS Studio (exe)', 'file'],
                ['blenderPath', 'Blender (exe)', 'file']
              ].map(([k, lbl, mode]) => `
                <label>${esc(lbl)}</label>
                <div class="cs-path-row">
                  <input class="field" data-cs-field="${k}" value="${esc(draft[k] || paths[k] || '')}">
                  <button class="btn sm" data-cs-act="pick-path" data-field="${k}" data-mode="${mode}" data-title="${esc(lbl)}">Procurar…</button>
                </div>`).join('')}
            </div>
            <div class="inline" style="justify-content:flex-end;margin-top:6px">
              <button class="btn primary sm" data-cs-act="save-settings">Salvar configurações</button>
            </div>
          </div>`;
      } else if (tab === 'whisper') {
        const w = state.whisperModels;
        const models = w?.models || [];
        const defId = w?.defaultModel || state.desktopSettings?.whisperDefaultModel || 'small';
        inner = `
          <div class="cs-summary">
            <span style="font-size:11.5px;color:#b8b2a6">Faster-Whisper local (CUDA ou fallback automático CPU int8). Modelos do cache HuggingFace são reutilizados automaticamente.</span>
            <button class="btn sm" data-cs-act="refresh-whisper">Atualizar</button>
          </div>
          ${models.map(m => {
            const st = String(m.status || '').toLowerCase();
            const isReady = ['ready', 'available', 'installed'].includes(st);
            const isDl = st === 'downloading';
            const isDef = Boolean(m.isDefault || m.id === defId);
            const hf = String(m.sourceType || '').toLowerCase().includes('hf') || String(m.path || '').toLowerCase().includes('huggingface');
            const pct = Math.max(0, Math.min(100, Number(m.downloadProgress?.percent) || 0));
            return `
              <div class="cs-dep-row" style="${isDef ? 'border-color:#d18b50' : ''}">
                <div class="cs-dep-head">
                  <div class="inline" style="gap:6px">
                    <strong style="font-size:12px">${esc(m.name || m.id)}</strong>
                    <span class="cs-badge tier">${esc(m.sizeLabel || fmtBytes(m.sizeBytes))}</span>
                    <span class="cs-badge ${isReady ? 'ok' : isDl ? 'info' : 'opt'}">${isReady ? 'Pronto' : isDl ? 'Baixando' : 'Não baixado'}</span>
                    ${isDef ? '<span class="cs-badge info">Padrão</span>' : ''}
                    ${m.id === 'small' ? '<span class="cs-badge ok">Recomendado</span>' : ''}
                    ${hf ? '<span class="cs-badge ok">Reutilizado do cache HF</span>' : ''}
                  </div>
                  <div class="inline" style="gap:5px">
                    ${isDl ? `<button class="btn sm" style="color:#dda89c" data-cs-act="whisper-cancel" data-id="${esc(m.id)}">Cancelar</button>` : ''}
                    ${!isDl && !isReady ? `<button class="btn sm primary" data-cs-act="whisper-dl" data-id="${esc(m.id)}">Baixar</button>` : ''}
                    ${isReady && !isDef ? `<button class="btn sm" data-cs-act="whisper-default" data-id="${esc(m.id)}">Definir padrão</button>` : ''}
                    ${isReady ? `<button class="btn sm" style="color:#dda89c" data-cs-act="whisper-del" data-id="${esc(m.id)}">Excluir</button>` : ''}
                  </div>
                </div>
                <div style="font-size:11px;color:#aaa69d">${esc(m.description || '')}</div>
                ${isDl ? `<div class="cs-prog"><i style="width:${pct}%"></i></div><div class="cs-path-mono">${pct.toFixed(1)}% · ${fmtBytes(m.downloadProgress?.bytesDownloaded)} / ${fmtBytes(m.downloadProgress?.totalBytes)}</div>` : ''}
                ${m.path ? `<div class="cs-path-mono">${esc(m.path)}</div>` : ''}
              </div>`;
          }).join('') || '<div class="skeleton">Carregando modelos Whisper…</div>'}`;
      } else {
        const info = state.mcpInfo || {};
        const httpUrl = info.httpUrl || `${window.location.origin}/mcp`;
        const clients = info.clients || {};
        const rawPreview = clients[previewKey] || clients.genericStdio || clients.claudeDesktop || '';
        const previewStr = formatSnippet(rawPreview);
        const stdioText = info.stdioLauncher || formatDevCmd(info.devCommand) || 'creative-studio-mcp.exe';
        const ops = info.recentOperations || [];
        inner = `
          <div class="cs-summary">
            <div style="font-size:11.5px;color:#c7c0b2;line-height:1.6">
              <div><span class="cs-badge ok">${info.toolCount || 104} ferramentas MCP</span></div>
              <div style="margin-top:4px"><strong>Streamable HTTP:</strong> <code>${esc(httpUrl)}</code></div>
              <div><strong>Launcher stdio:</strong> <code>${esc(stdioText)}</code></div>
            </div>
            <div class="inline" style="gap:6px">
              <button class="btn sm" data-cs-act="copy-str" data-val="${esc(httpUrl)}">Copiar URL HTTP</button>
              <button class="btn sm primary" data-cs-act="mcp-test">Testar conexão MCP</button>
            </div>
          </div>
          <div class="inline" style="gap:6px">
            <button class="btn sm ${previewKey === 'claudeDesktop' ? 'primary' : ''}" data-cs-act="copy-client" data-key="claudeDesktop">Copiar config Claude Desktop</button>
            <button class="btn sm ${previewKey === 'codex' ? 'primary' : ''}" data-cs-act="copy-client" data-key="codex">Copiar config Codex</button>
            <button class="btn sm ${previewKey === 'genericStdio' ? 'primary' : ''}" data-cs-act="copy-client" data-key="genericStdio">Copiar config MCP genérica</button>
          </div>
          ${mcpTest ? `<div class="cs-box" style="border-color:${mcpTest.ok ? '#3b5e42' : '#783a34'}">
            <strong style="color:${mcpTest.ok ? '#a8cba6' : '#f3a39b'}">${mcpTest.ok ? 'Conexão MCP OK' : 'Falha na conexão MCP'}</strong>
            <div style="font-size:11px;color:#c5bfb4">${esc(formatMcpSummary(mcpTest))}</div>
          </div>` : ''}
          ${previewStr ? `<pre class="cs-code">${esc(previewStr)}</pre>` : ''}
          <div class="cs-box">
            <strong style="font-size:12px">Operações MCP recentes (${ops.length})</strong>
            <div style="max-height:160px;overflow:auto;display:flex;flex-direction:column;gap:5px">
              ${ops.slice(0, 15).map(o => `<div style="font-size:11px;border-bottom:1px solid #2b2924;padding-bottom:4px">
                <code style="color:#eeb879">${esc(o.tool || o.name || 'mcp')}</code> · ${esc(o.summary || o.client || '')}
              </div>`).join('') || '<span style="font-size:11px;color:#8f8a80">Nenhuma operação MCP registrada ainda.</span>'}
            </div>
          </div>`;
      }

      ov.body.innerHTML = tabsHtml + inner;
      ov.foot.innerHTML = `
        <span style="font-size:11px;color:#8f8a80">Creative Studio Desktop · Runtime Local</span>
        <button class="btn sm" data-cs-close-btn="1">Fechar</button>`;

      ov.body.querySelectorAll('[data-cs-tab]').forEach(b => b.addEventListener('click', () => {
        tab = b.dataset.csTab;
        renderModal();
        loadTab(tab);
      }));
      ov.body.querySelectorAll('[data-cs-field]').forEach(inp => inp.addEventListener('input', () => {
        draft[inp.dataset.csField] = inp.value;
      }));
      ov.foot.querySelector('[data-cs-close-btn]')?.addEventListener('click', closeOverlay);
      ov.body.querySelectorAll('[data-cs-act]').forEach(btn => btn.addEventListener('click', async () => {
        const act = btn.dataset.csAct;
        try {
          if (act === 'verify-all') {
            const r = await api('/system/dependencies/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            state.dependencies = r.manifest || [];
            state.dependencySummary = r.summary || null;
            showStudioToast('Dependências verificadas');
            renderModal();
          } else if (act === 'diagnose') {
            diagResult = await api('/system/dependencies/diagnose', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            if (diagResult.manifest) state.dependencies = diagResult.manifest;
            if (diagResult.summary) state.dependencySummary = diagResult.summary;
            renderModal();
          } else if (act === 'open-logs') {
            await desktopOpenPath({ kind: 'logs', reveal: false });
          } else if (act === 'clear-cache') {
            if (!confirm('Limpar cache temporário? Projetos e mídias originais serão mantidos.')) return;
            const cr = await api('/system/cache/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            state.storageInfo = await api('/system/storage').catch(() => state.storageInfo);
            const freed = cr?.bytesFreed ?? cr?.freedBytes;
            showStudioToast(`Cache limpo${freed ? ` (${fmtBytes(freed)} liberados)` : ''}`);
            renderModal();
          } else if (act === 'open-onboarding') {
            closeOverlay();
            openOnboardingModal(true);
          } else if (act === 'restart-backend') {
            if (!confirm('Reiniciar o servidor local do Creative Studio?')) return;
            const res = await tauriInvoke('restart_backend');
            if (res?.url && window.location.origin !== res.url) window.location.href = res.url;
            showStudioToast('Backend reiniciado');
          } else if (act === 'verify-one') {
            const r = await api('/system/dependencies/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ componentId: btn.dataset.id }) });
            if (r.manifest) state.dependencies = r.manifest;
            renderModal();
          } else if (act === 'repair-one') {
            const r = await api('/system/dependencies/repair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ componentId: btn.dataset.id }) });
            if (r.manifest) state.dependencies = r.manifest;
            showStudioToast(r.message || 'Reparo concluído');
            renderModal();
          } else if (act === 'pick-path') {
            const pickMode = btn.dataset.mode || 'folder';
            const filters = pickMode === 'file' ? [['Executáveis', ['exe', 'bat', 'cmd']]] : undefined;
            const picked = await desktopPickPath({ mode: pickMode, title: btn.dataset.title, initialDir: draft[btn.dataset.field], filters });
            if (picked) {
              if (pickMode === 'folder') {
                const check = await api('/desktop/validate-dir', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ path: picked, createIfMissing: true })
                });
                if (check?.writable === false) {
                  showStudioToast('A pasta selecionada não possui permissão de escrita.', true);
                } else {
                  draft[btn.dataset.field] = check?.path || picked;
                  showStudioToast(`Pasta validada: ${draft[btn.dataset.field]}`);
                  renderModal();
                }
              } else {
                draft[btn.dataset.field] = picked;
                renderModal();
              }
            }
          } else if (act === 'save-settings') {
            const saved = await api('/system/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) });
            state.desktopSettings = normSettings(saved);
            showStudioToast('Configurações salvas');
            renderModal();
          } else if (act === 'refresh-whisper') {
            loadTab('whisper');
          } else if (act === 'whisper-dl') {
            await api(`/whisper/models/${encodeURIComponent(btn.dataset.id)}/download`, { method: 'POST', body: '{}' });
            state.whisperModels = await api('/whisper/models');
            renderModal();
            schedulePoll();
          } else if (act === 'whisper-cancel') {
            await api(`/whisper/models/${encodeURIComponent(btn.dataset.id)}/cancel`, { method: 'POST', body: '{}' });
            state.whisperModels = await api('/whisper/models');
            renderModal();
          } else if (act === 'whisper-default') {
            await api('/whisper/models/default', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelId: btn.dataset.id }) });
            state.whisperModels = await api('/whisper/models');
            showStudioToast(`Modelo padrão: ${btn.dataset.id}`);
            renderModal();
          } else if (act === 'whisper-del') {
            if (!confirm(`Excluir arquivos locais do modelo "${btn.dataset.id}"?`)) return;
            await api(`/whisper/models/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
            state.whisperModels = await api('/whisper/models');
            renderModal();
          } else if (act === 'copy-str') {
            await copyText(btn.dataset.val, 'URL copiada');
          } else if (act === 'copy-client') {
            previewKey = btn.dataset.key;
            const sn = (state.mcpInfo?.clients || {})[previewKey];
            if (sn) await copyText(formatSnippet(sn), `Configuração ${previewKey} copiada`);
            renderModal();
          } else if (act === 'mcp-test') {
            mcpTest = await api('/mcp/test-connection', { method: 'POST', body: '{}' });
            renderModal();
          }
        } catch (err) { showStudioToast(err.message, true); }
      }));
    };

    renderModal();
    loadTab(tab);
  }

  async function openOnboardingModal(force = false) {
    let step = 1;
    const ov = createOverlayRoot('Assistente Inicial — Creative Studio Desktop', 'ob');
    let draft = {};
    let mcpTest = null;

    const schedulePoll = () => {
      if (!document.getElementById('cs-desktop-overlay')) return;
      const models = state.whisperModels?.models || [];
      if (!models.some(m => m.status === 'downloading')) return;
      ov.setWhisperTimer(setTimeout(async () => {
        try {
          state.whisperModels = await api('/whisper/models');
          if (step === 3) renderOb();
        } catch {}
        schedulePoll();
      }, 850));
    };

    const loadStep = async s => {
      try {
        if (s === 1 || s === 4) {
          const [setRaw, stg] = await Promise.all([
            api('/system/settings').catch(() => null),
            api('/system/storage').catch(() => null)
          ]);
          const cfg = normSettings(setRaw);
          if (stg) state.storageInfo = stg;
          const p = stg?.paths || {};
          draft = {
            projectsDir: draft.projectsDir || cfg.projectsDir || p.projectsDir || '',
            assetsDir: draft.assetsDir || cfg.assetsDir || p.assetsDir || '',
            cacheDir: draft.cacheDir || cfg.cacheDir || p.cacheDir || '',
            exportsDir: draft.exportsDir || cfg.exportsDir || p.exportsDir || '',
            whisperDefaultModel: draft.whisperDefaultModel || cfg.whisperDefaultModel || 'small'
          };
        }
        if (s === 2) {
          const r = await api('/system/dependencies');
          state.dependencies = r.manifest || [];
        }
        if (s === 3) {
          state.whisperModels = await api('/whisper/models');
          schedulePoll();
        }
        if (s === 5) {
          state.mcpInfo = await api('/mcp/integration-info');
        }
      } catch {}
      if (document.getElementById('cs-desktop-overlay')) renderOb();
    };

    const finish = async (silent = false) => {
      try {
        await api('/system/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...draft, onboardingCompleted: true })
        });
        try { sessionStorage.setItem('cs.onboarding.dismissed', '1'); } catch {}
        closeOverlay();
        if (!silent) showStudioToast('Creative Studio Desktop configurado!');
      } catch (e) { showStudioToast(e.message, true); }
    };

    const renderOb = () => {
      const stepsBar = `<div class="cs-ob-steps">${[
        [1, '1. Boas-vindas'], [2, '2. Componentes'], [3, '3. Whisper'], [4, '4. Diretórios'], [5, '5. MCP & Concluir']
      ].map(([n, l]) => `<button class="cs-ob-step ${step === n ? 'on' : n < step ? 'done' : ''}" data-ob-step="${n}">${l}</button>`).join('')}</div>`;

      let content = '';
      if (step === 1) {
        content = `
          <div class="cs-box" style="border-color:#6a4b2d;background:linear-gradient(135deg,#252019,#191918)">
            <strong style="font-size:15px">Bem-vindo ao Creative Studio Desktop</strong>
            <p style="margin:0;color:#b8b2a6;font-size:12px;line-height:1.6">
              Editor multicamadas offline, renderização FFmpeg (NVENC/CPU), legendas automáticas com Faster-Whisper e servidor MCP universal prontos localmente.
            </p>
          </div>`;
      } else if (step === 2) {
        const list = (state.dependencies || []).filter(d => ['node_runtime', 'ffmpeg', 'ffprobe', 'canvas_compositor', 'python_runtime', 'faster_whisper', 'mcp_server', 'webview2'].includes(d.id));
        const shown = list.length ? list : (state.dependencies || []);
        content = `
          <div class="cs-summary">
            <span style="font-size:11.5px;color:#b8b2a6">Verificação automática dos componentes essenciais.</span>
            <button class="btn sm" data-ob-act="verify">Verificar novamente</button>
          </div>
          ${shown.map(item => {
            const [lbl, tone] = DEP_STATUS_PT[String(item.status || '').toLowerCase()] || [item.status || '—', 'opt'];
            return `<div class="cs-dep-row"><div class="cs-dep-head"><strong>${esc(item.name || item.id)}</strong><span class="cs-badge ${tone}">${esc(lbl)}</span></div><div style="font-size:11px;color:#aaa69d">${esc(item.details || '')}</div></div>`;
          }).join('') || '<div class="skeleton">Verificando componentes…</div>'}`;
      } else if (step === 3) {
        const models = state.whisperModels?.models || [];
        const def = draft.whisperDefaultModel || state.whisperModels?.defaultModel || 'small';
        content = models.map(m => {
          const st = String(m.status || '').toLowerCase();
          const ready = ['ready', 'available', 'installed'].includes(st);
          const dl = st === 'downloading';
          const hf = String(m.sourceType || '').toLowerCase().includes('hf') || String(m.path || '').toLowerCase().includes('huggingface');
          const pct = Math.max(0, Math.min(100, Number(m.downloadProgress?.percent) || 0));
          return `
            <div class="cs-dep-row" style="${m.id === def ? 'border-color:#d18b50' : ''}">
              <div class="cs-dep-head">
                <div class="inline" style="gap:6px">
                  <strong>${esc(m.name || m.id)}</strong>
                  <span class="cs-badge tier">${esc(m.sizeLabel || fmtBytes(m.sizeBytes))}</span>
                  <span class="cs-badge ${ready ? 'ok' : dl ? 'info' : 'opt'}">${ready ? 'Pronto' : dl ? 'Baixando' : 'Não baixado'}</span>
                  ${hf ? '<span class="cs-badge ok">Reutilizado do cache HF</span>' : ''}
                </div>
                <div class="inline" style="gap:5px">
                  ${!dl && !ready ? `<button class="btn sm primary" data-ob-act="dl" data-id="${esc(m.id)}">Baixar</button>` : ''}
                  ${ready && m.id !== def ? `<button class="btn sm" data-ob-act="def" data-id="${esc(m.id)}">Selecionar</button>` : ''}
                </div>
              </div>
              ${dl ? `<div class="cs-prog"><i style="width:${pct}%"></i></div>` : ''}
            </div>`;
        }).join('') || '<div class="skeleton">Carregando modelos Whisper…</div>';
      } else if (step === 4) {
        const p = state.storageInfo?.paths || {};
        content = `
          ${state.storageInfo ? renderStorageSection(state.storageInfo) : ''}
          <div class="cs-box"><div class="cs-form-grid">
            ${[['projectsDir', 'Projetos'], ['assetsDir', 'Biblioteca'], ['cacheDir', 'Cache'], ['exportsDir', 'Exportações']].map(([k, lbl]) => `
              <label>${lbl}</label>
              <div class="cs-path-row">
                <input class="field" data-ob-field="${k}" value="${esc(draft[k] || p[k] || '')}">
                <button class="btn sm" data-ob-act="pick" data-field="${k}" data-title="${lbl}">Procurar…</button>
              </div>`).join('')}
          </div></div>`;
      } else {
        const info = state.mcpInfo || {};
        const httpUrl = info.httpUrl || `${window.location.origin}/mcp`;
        const clients = info.clients || {};
        content = `
          <div class="cs-summary">
            <div style="font-size:11.5px;color:#c7c0b2;line-height:1.6">
              <div><span class="cs-badge ok">${info.toolCount || 104} ferramentas MCP</span></div>
              <div>HTTP: <code>${esc(httpUrl)}</code></div>
              <div>stdio: <code>${esc(info.stdioLauncher || formatDevCmd(info.devCommand) || 'creative-studio-mcp.exe')}</code></div>
            </div>
            <button class="btn sm" data-ob-act="mcp-test">Testar conexão</button>
          </div>
          <div class="inline" style="gap:6px">
            <button class="btn sm" data-ob-act="copy" data-key="claudeDesktop">Copiar Claude Desktop</button>
            <button class="btn sm" data-ob-act="copy" data-key="codex">Copiar Codex</button>
            <button class="btn sm" data-ob-act="copy" data-key="genericStdio">Copiar MCP genérica</button>
          </div>
          ${mcpTest ? `<div class="cs-box"><strong style="color:${mcpTest.ok ? '#a8cba6' : '#f3a39b'}">${mcpTest.ok ? 'Conexão MCP OK' : 'Falha MCP'}</strong><div style="font-size:11px">${esc(formatMcpSummary(mcpTest))}</div></div>` : ''}`;
      }

      ov.body.innerHTML = stepsBar + content;
      ov.foot.innerHTML = `
        <div class="inline" style="gap:6px">
          <button class="btn sm ghost" data-ob-act="skip-now">Pular por agora</button>
          <button class="btn sm ghost" data-ob-act="skip-forever">Não mostrar novamente</button>
        </div>
        <div class="inline" style="gap:6px">
          ${step > 1 ? '<button class="btn sm" data-ob-act="prev">Voltar</button>' : ''}
          ${step < 5 ? '<button class="btn sm primary" data-ob-act="next">Avançar</button>' : '<button class="btn sm primary" data-ob-act="finish">Concluir configuração</button>'}
        </div>`;

      ov.body.querySelectorAll('[data-ob-step]').forEach(b => b.addEventListener('click', () => {
        step = Number(b.dataset.obStep);
        renderOb();
        loadStep(step);
      }));
      ov.body.querySelectorAll('[data-ob-field]').forEach(inp => inp.addEventListener('input', () => {
        draft[inp.dataset.obField] = inp.value;
      }));
      ov.shade.querySelectorAll('[data-ob-act]').forEach(btn => btn.addEventListener('click', async () => {
        const a = btn.dataset.obAct;
        if (a === 'prev') { step = Math.max(1, step - 1); renderOb(); loadStep(step); }
        else if (a === 'next') { step = Math.min(5, step + 1); renderOb(); loadStep(step); }
        else if (a === 'skip-now') { try { sessionStorage.setItem('cs.onboarding.dismissed', '1'); } catch {} closeOverlay(); }
        else if (a === 'skip-forever') { await finish(true); }
        else if (a === 'finish') { await finish(false); }
        else if (a === 'verify') {
          const r = await api('/system/dependencies/verify', { method: 'POST', body: '{}' });
          state.dependencies = r.manifest || [];
          renderOb();
        } else if (a === 'dl') {
          await api(`/whisper/models/${encodeURIComponent(btn.dataset.id)}/download`, { method: 'POST', body: '{}' });
          state.whisperModels = await api('/whisper/models');
          renderOb();
          schedulePoll();
        } else if (a === 'def') {
          draft.whisperDefaultModel = btn.dataset.id;
          await api('/whisper/models/default', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelId: btn.dataset.id }) });
          state.whisperModels = await api('/whisper/models');
          renderOb();
        } else if (a === 'pick') {
          const picked = await desktopPickPath({ mode: 'folder', title: btn.dataset.title, initialDir: draft[btn.dataset.field] });
          if (picked) {
            const check = await api('/desktop/validate-dir', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: picked, createIfMissing: true })
            });
            if (check?.writable === false) {
              showStudioToast('A pasta selecionada não possui permissão de escrita.', true);
            } else {
              draft[btn.dataset.field] = check?.path || picked;
              showStudioToast(`Pasta validada: ${draft[btn.dataset.field]}`);
              renderOb();
            }
          }
        } else if (a === 'mcp-test') {
          mcpTest = await api('/mcp/test-connection', { method: 'POST', body: '{}' });
          renderOb();
        } else if (a === 'copy') {
          const sn = (state.mcpInfo?.clients || {})[btn.dataset.key];
          if (sn) await copyText(formatSnippet(sn), 'Configuração copiada');
        }
      }));
      if (force) void force;
    };

    renderOb();
    loadStep(1);
  }

  let rootOnboardingChecked = false;
  async function checkRootOnboardingOnce() {
    if (rootOnboardingChecked) return;
    rootOnboardingChecked = true;
    try {
      const s = normSettings(await api('/system/settings'));
      state.desktopSettings = s;
      if (!s.onboardingCompleted && sessionStorage.getItem('cs.onboarding.dismissed') !== '1') {
        openOnboardingModal(false);
      }
    } catch {}
  }

  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(checkRootOnboardingOnce, 250);
  });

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

  window.DCStudio = { mount, loadProjectBundle, openSystemModal, openOnboardingModal, desktopOpenFile, desktopCopyFile };
})();
