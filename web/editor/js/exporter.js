// Exportação Desktop profissional: configuração completa, progresso por quadros/ETA e ações nativas de saída.
import {
  state, h, toast, api, apiUrl, flushDebounced, fmtDur, fmtBytes, cleanUiErrorMessage,
  desktopIcon, desktopOpenPath, desktopOpenFile, desktopPickPath, desktopCopyFile,
  refreshDesktopSettings, refreshDesktopStorage
} from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';
import { openPublishDialog } from './publishing.js';

const DIMS = {
  '16:9': { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] },
  '9:16': { '720p': [720, 1280], '1080p': [1080, 1920], '4k': [2160, 3840] },
  '1:1': { '720p': [720, 720], '1080p': [1080, 1080], '4k': [2160, 2160] }
};

const PRESETS = [
  { id: 'youtube-1080p', label: 'YouTube', sub: 'Horizontal · 1080p · 30 fps', shape: [26, 15], aspectRatio: '16:9', resolution: '1080p', fps: 30, quality: 'high' },
  { id: 'shorts-1080p', label: 'Shorts · Reels · TikTok', sub: 'Vertical · 1080p · 30 fps', shape: [14, 24], aspectRatio: '9:16', resolution: '1080p', fps: 30, quality: 'high' },
  { id: '4k-max', label: 'Qualidade máxima', sub: '4K · 60 fps', shape: [26, 15], tag: '4K', aspectRatio: '16:9', resolution: '4k', fps: 60, quality: 'max' },
  { id: 'draft-720p', label: 'Arquivo leve', sub: '720p · Rascunho', shape: [20, 12], aspectRatio: null, resolution: '720p', fps: 30, quality: 'draft' },
  { id: 'custom', label: 'Personalizado' }
];

const CHECK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
const CHEVRON_SVG = '<svg class="exp-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>';

const VIDEO_MBPS_EST = {
  '720p': { draft: 2.5, standard: 5, high: 8, max: 14 },
  '1080p': { draft: 4.5, standard: 8, high: 14, max: 24 },
  '4k': { draft: 14, standard: 24, high: 40, max: 65 }
};

function sanitizeFileStem(raw) {
  const stem = String(raw || 'video')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return stem || 'video';
}

function ensureMp4Name(name, fallbackStem = 'video', res = '1080p') {
  const cleaned = String(name || '').trim().replace(/[<>:"/\\|?*]+/g, '-');
  if (!cleaned) return `${fallbackStem}-${res}.mp4`;
  return cleaned.toLowerCase().endsWith('.mp4') ? cleaned : `${cleaned}.mp4`;
}

function splitFullPath(fullPath) {
  const p = String(fullPath || '').trim();
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (idx <= 0) return { dir: '', fileName: p };
  return { dir: p.slice(0, idx), fileName: p.slice(idx + 1) };
}

function joinDirFile(dir, fileName) {
  const d = String(dir || '').trim().replace(/[\\/]+$/, '');
  const f = String(fileName || '').trim();
  if (!d) return f;
  const sep = d.includes('\\') && !d.includes('/') ? '\\' : '/';
  return `${d}${sep}${f}`;
}

function formatClockSeconds(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hPart = Math.floor(total / 3600);
  const mPart = Math.floor((total % 3600) / 60);
  const sPart = total % 60;
  if (hPart > 0) return `${hPart}h ${String(mPart).padStart(2, '0')}m ${String(sPart).padStart(2, '0')}s`;
  if (mPart > 0) return `${mPart}m ${String(sPart).padStart(2, '0')}s`;
  return `${sPart}s`;
}

function encoderAvailable(status, encoderName) {
  if (!status) return false;
  if (status.preferredVideoEncoder === encoderName) return true;
  const enc = status.ffmpegEncoders;
  if (Array.isArray(enc)) return enc.includes(encoderName);
  if (enc && typeof enc === 'object') return Boolean(enc[encoderName]);
  return false;
}

function detectMatchingPreset(opts, projectAspect) {
  for (const p of PRESETS) {
    if (p.id === 'custom') continue;
    const expectedAspect = p.aspectRatio || projectAspect;
    if (
      opts.aspectRatio === expectedAspect &&
      opts.resolution === p.resolution &&
      Number(opts.fps) === p.fps &&
      opts.quality === p.quality
    ) {
      return p.id;
    }
  }
  return 'custom';
}

function computeEstimate(tl, opts) {
  const totalDur = Math.max(0.05, Number(tl.duration) || 0);
  let dur = totalDur;
  if (opts.rangeMode === 'custom') {
    const start = Math.max(0, Math.min(totalDur, Number(opts.rangeStart) || 0));
    const end = Math.max(start + 0.05, Math.min(totalDur, Number(opts.rangeEnd) || totalDur));
    dur = Math.max(0.05, end - start);
  }
  const fps = Math.max(1, Number(opts.fps) || 30);
  const totalFrames = Math.max(1, Math.round(dur * fps));
  const customMbps = Number(opts.videoBitrateMbps);
  const videoMbps = (opts.videoBitrateMbps !== '' && Number.isFinite(customMbps) && customMbps > 0)
    ? customMbps
    : (VIDEO_MBPS_EST[opts.resolution]?.[opts.quality] || 10);
  const audioKbps = opts.includeAudio ? (parseInt(opts.audioBitrate, 10) || 192) : 0;
  const totalMbps = videoMbps + (audioKbps / 1000);
  const estimatedMb = Math.max(0.1, (totalMbps * dur) / 8);
  return { duration: dur, totalFrames, estimatedMb, videoMbps };
}

async function revealExport(jobItem) {
  if (!jobItem) return;
  try {
    await desktopOpenPath({
      projectId: jobItem.projectId || state.projectId,
      jobId: jobItem.id,
      targetPath: jobItem.outputPath || undefined,
      reveal: true
    });
  } catch (err) {
    toast(cleanUiErrorMessage(err, 'Não foi possível mostrar o arquivo na pasta.'), true);
  }
}

async function openExportedVideo(jobItem) {
  if (!jobItem) return;
  try {
    await desktopOpenFile({
      jobId: jobItem.id,
      targetPath: jobItem.outputPath || undefined
    });
  } catch (err) {
    toast(cleanUiErrorMessage(err, 'Não foi possível abrir o vídeo no player padrão.'), true);
  }
}

export function openExport() {
  const tl = state.timeline;
  if (!tl?.clips?.length) return toast('A timeline está vazia — adicione clipes antes de exportar.');

  const projectStem = sanitizeFileStem(state.project?.title || state.project?.name || 'video');
  const projectAspect = tl.settings?.aspectRatio || '16:9';
  const defaultExportsDir = state.desktop.settings?.exportsDir || state.desktop.storage?.paths?.exportsDir || '';
  const initialRes = '1080p';
  const totalDur = Number(tl.duration) || 0;

  const opts = {
    presetId: 'custom',
    aspectRatio: DIMS[projectAspect] ? projectAspect : '16:9',
    resolution: initialRes,
    fps: Number(tl.settings?.fps) || 30,
    quality: 'high',
    videoBitrateMbps: '',
    encoder: 'auto',
    outputDir: defaultExportsDir,
    fileName: `${projectStem}-${initialRes}.mp4`,
    overwrite: false,
    includeAudio: true,
    audioNormalize: Boolean(tl.settings?.audioNormalize),
    clippingProtection: tl.settings?.clippingProtection !== false,
    audioBitrate: '192k',
    audioSampleRate: 48000,
    rangeMode: 'full',
    rangeStart: 0,
    rangeEnd: Number(totalDur.toFixed(2))
  };
  opts.presetId = detectMatchingPreset(opts, projectAspect);

  let fileNameEditedManually = false;
  let lastAutoFileName = opts.fileName;
  let systemStatus = null;
  let recentJobs = [];
  let targetCheck = null;
  let targetTimer = null;
  let pollTimer = null;
  let job = null;
  let pendingCopyOverwrite = null;
  let canceling = false;
  let closed = false;
  let advOpen = false;
  let recentOpen = false;

  const body = h('div', { class: 'stack' });
  const footer = h('div', { class: 'exp-footer' });
  const modal = openModal({
    title: 'Exportar vídeo',
    body,
    footer,
    onClose: () => {
      closed = true;
      clearTimeout(targetTimer);
      clearTimeout(pollTimer);
    }
  });
  modal.modal.classList.add('exp-modal');

  let pathPreviewEl = null;
  let overwriteBoxEl = null;
  let estimateEl = null;
  let recentWrapEl = null;

  function updateEstimateDom() {
    if (!estimateEl) return;
    const [w, hh] = DIMS[opts.aspectRatio]?.[opts.resolution] || [1920, 1080];
    const est = computeEstimate(tl, opts);
    const sizeText = est.estimatedMb >= 1000
      ? `${(est.estimatedMb / 1024).toFixed(1)} GB`
      : `${est.estimatedMb >= 100 ? Math.round(est.estimatedMb) : est.estimatedMb.toFixed(1)} MB`;
    estimateEl.title = `Saída ${w}×${hh} · ~${est.totalFrames.toLocaleString('pt-BR')} quadros · vídeo a ~${est.videoMbps} Mbps`;
    estimateEl.replaceChildren(
      h('span', {}, `${w}×${hh} · ${opts.fps} fps · ${fmtDur(est.duration)}`),
      h('strong', {}, `≈ ${sizeText}`)
    );
  }

  function updateTargetDom() {
    const cleanName = ensureMp4Name(opts.fileName, projectStem, opts.resolution);
    const fullPreview = targetCheck?.fullPath || joinDirFile(opts.outputDir, cleanName) || cleanName;
    if (pathPreviewEl) {
      const problem = targetCheck?.error
        || (targetCheck?.writable === false ? 'A pasta escolhida não tem permissão de escrita' : null);
      const cls = problem ? 'err' : (targetCheck?.writable ? 'ok' : '');
      pathPreviewEl.className = `exp-target ${cls}`.trim();
      pathPreviewEl.replaceChildren(
        h('i', { class: 'exp-dot' }),
        h('span', { class: 'exp-target-path', title: fullPreview }, problem || fullPreview)
      );
    }
    if (overwriteBoxEl) {
      if (targetCheck?.exists) {
        overwriteBoxEl.hidden = false;
        overwriteBoxEl.replaceChildren(
          h('span', { html: desktopIcon('warn', 14) }),
          h('span', { class: 'grow' }, 'Já existe um arquivo com esse nome nesta pasta.'),
          h('label', { class: 'exp-switch' },
            h('span', {}, 'Sobrescrever'),
            h('input', {
              type: 'checkbox',
              checked: opts.overwrite,
              onchange: e => { opts.overwrite = Boolean(e.target.checked); }
            })
          )
        );
      } else {
        overwriteBoxEl.hidden = true;
        overwriteBoxEl.replaceChildren();
      }
    }
  }

  async function runTargetCheckNow() {
    if (closed || job) return;
    const cleanName = ensureMp4Name(opts.fileName, projectStem, opts.resolution);
    try {
      const res = await api('/desktop/check-export-target', {
        json: {
          projectId: state.projectId,
          outputDir: opts.outputDir || undefined,
          fileName: cleanName
        }
      });
      if (closed || job) return;
      targetCheck = res;
      if (res.outputDir && !opts.outputDir) opts.outputDir = res.outputDir;
      updateTargetDom();
    } catch (err) {
      if (closed || job) return;
      targetCheck = { exists: false, writable: false, error: cleanUiErrorMessage(err, 'Não foi possível verificar o destino.') };
      updateTargetDom();
    }
  }

  function scheduleTargetCheck() {
    clearTimeout(targetTimer);
    targetTimer = setTimeout(runTargetCheckNow, 220);
  }

  function maybeAutoUpdateFileName(prevRes) {
    if (!fileNameEditedManually || opts.fileName === lastAutoFileName || opts.fileName === `${projectStem}-${prevRes}.mp4`) {
      opts.fileName = `${projectStem}-${opts.resolution}.mp4`;
      lastAutoFileName = opts.fileName;
      fileNameEditedManually = false;
    }
  }

  function renderRecentSection(targetParent) {
    if (!targetParent || closed) return;
    if (!recentJobs.length) {
      targetParent.hidden = true;
      targetParent.replaceChildren();
      return;
    }
    targetParent.hidden = false;
    targetParent.replaceChildren(
      h('details', { class: 'exp-fold', open: recentOpen, ontoggle: e => { recentOpen = e.target.open; } },
        h('summary', {},
          h('span', { html: CHEVRON_SVG }),
          h('span', { class: 'exp-fold-title' }, 'Exportações recentes'),
          h('span', { class: 'exp-fold-sum' }, String(recentJobs.length))
        ),
        h('div', { class: 'exp-recent-list' }, recentJobs.map(j => {
          const displayName = j.outputName || splitFullPath(j.outputPath).fileName || 'video.mp4';
          const infoParts = [
            j.resolution,
            j.fps ? `${j.fps} fps` : null,
            j.outputBytes ? fmtBytes(j.outputBytes) : null,
            j.completedAt ? new Date(j.completedAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : null
          ].filter(Boolean).join(' · ');
          return h('div', { class: 'exp-item' },
            h('span', { class: 'exp-item-ic', html: icon('film', 15) }),
            h('div', { class: 'grow' },
              h('div', { class: 'exp-item-name', title: j.outputPath || displayName }, displayName),
              h('div', { class: 'exp-item-info' }, infoParts)
            ),
            h('button', { type: 'button', class: 'ib', title: 'Abrir vídeo', onclick: () => openExportedVideo(j), html: icon('play', 14) }),
            h('button', { type: 'button', class: 'ib', title: 'Publicar', onclick: () => openPublishDialog({ jobId: j.id, projectId: state.projectId }), html: icon('send', 14) }),
            h('button', { type: 'button', class: 'ib', title: 'Mostrar na pasta', onclick: () => revealExport(j), html: desktopIcon('folder', 14) })
          );
        }))
      )
    );
  }

  async function loadContextData() {
    const tasks = [
      api('/status').then(s => {
        if (closed) return;
        systemStatus = s;
        if (!job) renderConfig();
      }).catch(() => {}),
      api(`/jobs?project=${encodeURIComponent(state.projectId)}`).then(list => {
        if (closed) return;
        recentJobs = (Array.isArray(list) ? list : [])
          .filter(j => j.status === 'completed' && (j.outputPath || j.outputName))
          .slice(0, 6);
        if (recentWrapEl && !job) renderRecentSection(recentWrapEl);
      }).catch(() => {})
    ];
    if (!opts.outputDir) {
      tasks.push(
        Promise.allSettled([refreshDesktopSettings(), refreshDesktopStorage()]).then(() => {
          if (closed) return;
          const dir = state.desktop.settings?.exportsDir || state.desktop.storage?.paths?.exportsDir || '';
          if (dir && !opts.outputDir) {
            opts.outputDir = dir;
            if (!job) renderConfig();
          }
        })
      );
    }
    await Promise.allSettled(tasks);
  }

  function applyPreset(preset) {
    const prevRes = opts.resolution;
    if (preset.id !== 'custom') {
      opts.aspectRatio = preset.aspectRatio || projectAspect || '16:9';
      opts.resolution = preset.resolution;
      opts.fps = preset.fps;
      opts.quality = preset.quality;
      maybeAutoUpdateFileName(prevRes);
    }
    opts.presetId = preset.id;
    renderConfig();
  }

  function onVideoSettingChange(key, value) {
    const prevRes = opts.resolution;
    opts[key] = value;
    if (key === 'resolution') maybeAutoUpdateFileName(prevRes);
    opts.presetId = detectMatchingPreset(opts, projectAspect);
    renderConfig();
  }

  async function pickFolderDestination() {
    try {
      const chosen = await desktopPickPath({
        mode: 'folder',
        title: 'Escolher pasta de destino para exportação',
        initialDir: opts.outputDir || undefined
      });
      if (!chosen) return;
      const check = await api('/desktop/validate-dir', { json: { path: chosen, createIfMissing: true } });
      if (check?.writable === false) {
        toast('A pasta escolhida não tem permissão de escrita.', true);
        return;
      }
      opts.outputDir = check?.path || chosen;
      renderConfig();
    } catch (err) {
      toast(cleanUiErrorMessage(err, 'Não foi possível validar a pasta escolhida.'), true);
    }
  }

  async function pickSaveAsDestination() {
    try {
      const defaultName = ensureMp4Name(opts.fileName, projectStem, opts.resolution);
      const chosen = await desktopPickPath({
        mode: 'save',
        title: 'Salvar vídeo exportado como',
        initialDir: opts.outputDir || undefined,
        defaultName,
        filters: [['Vídeo MP4', ['mp4']]]
      });
      if (!chosen) return;
      const parts = splitFullPath(chosen);
      if (parts.dir) {
        const check = await api('/desktop/validate-dir', { json: { path: parts.dir, createIfMissing: true } });
        if (check?.writable === false) {
          toast('A pasta de destino não tem permissão de escrita.', true);
          return;
        }
        opts.outputDir = check?.path || parts.dir;
      }
      if (parts.fileName) {
        opts.fileName = ensureMp4Name(parts.fileName, projectStem, opts.resolution);
        fileNameEditedManually = true;
      }
      renderConfig();
    } catch (err) {
      toast(cleanUiErrorMessage(err, 'Não foi possível selecionar o arquivo de destino.'), true);
    }
  }

  function renderConfig() {
    if (closed) return;
    const hasNvenc = encoderAvailable(systemStatus, 'h264_nvenc');
    const nvencText = systemStatus
      ? (hasNvenc ? 'GPU NVIDIA NVENC (disponível)' : 'GPU NVIDIA NVENC (indisponível neste sistema)')
      : 'GPU NVIDIA NVENC (verificando…)';

    const selectEl = (value, options, onChange, disabled = false) => h('select', {
      class: 'field',
      disabled,
      onchange: e => onChange(e.target.value)
    }, options.map(([val, lbl]) => h('option', { value: val, selected: String(value) === String(val) }, lbl)));

    const fileInput = h('input', {
      type: 'text',
      class: 'field',
      value: opts.fileName,
      placeholder: `${projectStem}-${opts.resolution}.mp4`,
      oninput: e => {
        opts.fileName = e.target.value;
        fileNameEditedManually = true;
        scheduleTargetCheck();
      }
    });

    const dirInput = h('input', {
      type: 'text',
      class: 'field',
      value: opts.outputDir,
      placeholder: 'Pasta de exportações padrão do Phanes',
      oninput: e => {
        opts.outputDir = e.target.value;
        scheduleTargetCheck();
      }
    });

    pathPreviewEl = h('div', { class: 'exp-target' });
    overwriteBoxEl = h('div', { class: 'exp-overwrite-warn', hidden: true });
    estimateEl = h('div', { class: 'exp-estimate' });
    recentWrapEl = h('div', { class: 'exp-recent', hidden: true });

    const dims1080 = DIMS[opts.aspectRatio]?.['1080p'] || [1920, 1080];
    const dims720 = DIMS[opts.aspectRatio]?.['720p'] || [1280, 720];
    const dims4k = DIMS[opts.aspectRatio]?.['4k'] || [3840, 2160];

    const rangeDisabled = opts.rangeMode !== 'custom';
    const startInput = h('input', {
      type: 'number',
      class: 'field',
      min: 0,
      max: Math.max(0, totalDur).toFixed(2),
      step: 0.1,
      disabled: rangeDisabled,
      value: opts.rangeStart,
      oninput: e => {
        opts.rangeStart = Math.max(0, Math.min(totalDur, Number(e.target.value) || 0));
        updateEstimateDom();
      }
    });
    const endInput = h('input', {
      type: 'number',
      class: 'field',
      min: 0.05,
      max: Math.max(0.05, totalDur).toFixed(2),
      step: 0.1,
      disabled: rangeDisabled,
      value: opts.rangeEnd,
      oninput: e => {
        opts.rangeEnd = Math.max(0.05, Math.min(totalDur, Number(e.target.value) || totalDur));
        updateEstimateDom();
      }
    });

    const seg = (value, options, onChange) => h('div', { class: 'exp-seg', role: 'radiogroup' },
      options.map(([val, lbl, hint]) => {
        const active = String(value) === String(val);
        return h('button', {
          type: 'button',
          role: 'radio',
          'aria-checked': String(active),
          class: `exp-seg-btn${active ? ' on' : ''}`,
          title: hint,
          onclick: () => { if (!active) onChange(val); }
        }, lbl);
      }));

    const field = (label, control, extraCls = '') => h('div', { class: `exp-field ${extraCls}`.trim() },
      h('label', {}, label), control);

    const switchRow = (label, key, { disabled = false, rerender = false } = {}) => h('label', { class: `exp-switch${disabled ? ' is-disabled' : ''}` },
      h('span', {}, label),
      h('input', {
        type: 'checkbox',
        disabled,
        checked: opts[key],
        onchange: e => { opts[key] = Boolean(e.target.checked); if (rerender) renderConfig(); }
      }));

    const isCustom = opts.presetId === 'custom';
    const presetsBar = h('div', { class: 'exp-block' },
      h('div', { class: 'exp-label-row' },
        h('span', { class: 'exp-label' }, 'Predefinição'),
        isCustom ? h('span', { class: 'exp-custom-tag' }, 'Personalizado') : null
      ),
      h('div', { class: 'exp-presets' }, PRESETS.filter(p => p.id !== 'custom').map(p =>
        h('button', {
          type: 'button',
          class: `exp-preset${opts.presetId === p.id ? ' on' : ''}`,
          'aria-pressed': String(opts.presetId === p.id),
          onclick: () => applyPreset(p)
        },
          h('span', { class: 'exp-preset-shape' },
            h('i', { style: { width: `${p.shape[0]}px`, height: `${p.shape[1]}px` } }, p.tag || null)),
          h('span', { class: 'exp-preset-text' }, h('b', {}, p.label), h('small', {}, p.sub))
        )
      ))
    );

    const destBlock = h('div', { class: 'exp-block' },
      field('Nome do arquivo', fileInput),
      field('Salvar em', h('div', { class: 'exp-path-row' },
        dirInput,
        h('button', { type: 'button', class: 'btn', onclick: pickFolderDestination, html: `${desktopIcon('folder', 14)} Procurar…` }),
        h('button', { type: 'button', class: 'btn ghost', title: 'Escolher pasta e nome do arquivo de uma vez', onclick: pickSaveAsDestination }, 'Salvar como…')
      )),
      pathPreviewEl,
      overwriteBoxEl
    );

    const formatBlock = h('div', { class: 'exp-block exp-format' },
      field('Proporção', seg(opts.aspectRatio, [
        ['16:9', '16:9', 'Horizontal'],
        ['9:16', '9:16', 'Vertical'],
        ['1:1', '1:1', 'Quadrado']
      ], v => onVideoSettingChange('aspectRatio', v))),
      field('Resolução', seg(opts.resolution, [
        ['720p', '720p', `${dims720[0]}×${dims720[1]}`],
        ['1080p', '1080p', `Full HD · ${dims1080[0]}×${dims1080[1]}`],
        ['4k', '4K', `UHD · ${dims4k[0]}×${dims4k[1]}`]
      ], v => onVideoSettingChange('resolution', v))),
      field('Quadros por segundo', h('select', { class: 'field', onchange: e => onVideoSettingChange('fps', window.CSTimebase.value(e.target.value)) }, window.CSTimebase.PRESETS.map(r => h('option', { value: r, selected: Math.abs(window.CSTimebase.value(r) - opts.fps) < 0.0001 }, window.CSTimebase.value(r).toFixed(r.endsWith('/1001') ? 3 : 0))))),
      field('Qualidade', seg(opts.quality, [
        ['draft', 'Rascunho', 'Arquivo menor'],
        ['standard', 'Padrão'],
        ['high', 'Alta', 'Recomendada'],
        ['max', 'Máxima']
      ], v => onVideoSettingChange('quality', v)))
    );

    const encoderSummary = opts.encoder === 'auto' ? 'Encoder automático' : (opts.encoder === 'h264_nvenc' ? 'GPU NVENC' : 'CPU x264');
    const audioSummary = opts.includeAudio ? `Áudio ${parseInt(opts.audioBitrate, 10) || 192} kbps` : 'Sem áudio';
    const rangeSummary = opts.rangeMode === 'custom' ? 'Intervalo personalizado' : 'Projeto inteiro';

    const advanced = h('details', { class: 'exp-fold', open: advOpen, ontoggle: e => { advOpen = e.target.open; } },
      h('summary', {},
        h('span', { html: CHEVRON_SVG }),
        h('span', { class: 'exp-fold-title' }, 'Configurações avançadas'),
        h('span', { class: 'exp-fold-sum' }, `${encoderSummary} · ${audioSummary} · ${rangeSummary}`)
      ),
      h('div', { class: 'exp-adv' },
        h('div', { class: 'exp-adv-group' },
          h('div', { class: 'exp-label' }, 'Vídeo'),
          field('Codificador', selectEl(opts.encoder, [
            ['auto', `Automático (${hasNvenc ? 'GPU NVENC' : 'CPU / GPU'})`],
            ['h264_nvenc', nvencText],
            ['libx264', 'CPU x264 (libx264 compatível)']
          ], v => { opts.encoder = v; renderConfig(); })),
          field('Bitrate de vídeo (Mbps)', h('input', {
            type: 'number',
            class: 'field',
            min: 1,
            max: 200,
            step: 0.5,
            value: opts.videoBitrateMbps,
            placeholder: `Automático · ~${VIDEO_MBPS_EST[opts.resolution]?.[opts.quality] || 10} Mbps`,
            oninput: e => {
              opts.videoBitrateMbps = e.target.value;
              updateEstimateDom();
            }
          }))
        ),
        h('div', { class: 'exp-adv-group' },
          h('div', { class: 'exp-label' }, 'Áudio'),
          switchRow('Incluir áudio', 'includeAudio', { rerender: true }),
          switchRow(`Normalizar sonoridade (${state.timeline?.settings?.loudnessTarget ?? -16} LUFS)`, 'audioNormalize', { disabled: !opts.includeAudio }),
          switchRow('Proteção contra clipping', 'clippingProtection', { disabled: !opts.includeAudio }),
          h('div', { class: 'exp-two' },
            field('Bitrate', selectEl(opts.audioBitrate, [
              ['128k', '128 kbps'],
              ['192k', '192 kbps (recomendado)'],
              ['256k', '256 kbps'],
              ['320k', '320 kbps']
            ], v => { opts.audioBitrate = v; renderConfig(); }, !opts.includeAudio)),
            field('Amostragem', selectEl(opts.audioSampleRate, [
              [48000, '48 kHz'],
              [44100, '44,1 kHz']
            ], v => { opts.audioSampleRate = Number(v); }, !opts.includeAudio))
          )
        ),
        h('div', { class: 'exp-adv-group exp-adv-wide' },
          h('div', { class: 'exp-label' }, 'Intervalo'),
          seg(opts.rangeMode, [
            ['full', `Projeto inteiro · ${fmtDur(totalDur)}`],
            ['custom', 'Intervalo personalizado']
          ], v => { opts.rangeMode = v; renderConfig(); }),
          opts.rangeMode === 'custom'
            ? h('div', { class: 'exp-two' },
                field('Início (s)', h('div', { class: 'exp-path-row' },
                  startInput,
                  h('button', {
                    type: 'button',
                    class: 'btn',
                    title: 'Usar a posição atual da agulha na timeline',
                    onclick: () => {
                      opts.rangeStart = Number((Math.min(Math.max(0, state.playhead || 0), Math.max(0, opts.rangeEnd - 0.1))).toFixed(2));
                      renderConfig();
                    }
                  }, 'Usar agulha')
                )),
                field('Fim (s)', h('div', { class: 'exp-path-row' },
                  endInput,
                  h('button', {
                    type: 'button',
                    class: 'btn',
                    title: 'Usar a posição atual da agulha na timeline',
                    onclick: () => {
                      const ph = Number(state.playhead || 0);
                      opts.rangeEnd = Number((Math.max(opts.rangeStart + 0.1, Math.min(totalDur, ph || totalDur))).toFixed(2));
                      renderConfig();
                    }
                  }, 'Usar agulha')
                ))
              )
            : null
        )
      )
    );

    const scroller = body.parentElement;
    const keepScroll = scroller ? scroller.scrollTop : 0;
    body.replaceChildren(presetsBar, destBlock, formatBlock, advanced, recentWrapEl);
    if (scroller) scroller.scrollTop = keepScroll;

    footer.replaceChildren(
      estimateEl,
      h('span', { class: 'exp-footer-sp' }),
      h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Cancelar'),
      h('button', {
        type: 'button',
        class: 'btn primary exp-cta',
        onclick: () => startExport(),
        html: `${icon('export', 15)} Exportar vídeo`
      })
    );

    updateEstimateDom();
    updateTargetDom();
    renderRecentSection(recentWrapEl);
    scheduleTargetCheck();
  }

  async function startExport(forceOverwrite = false) {
    flushDebounced();
    const cleanName = ensureMp4Name(opts.fileName, projectStem, opts.resolution);
    opts.fileName = cleanName;
    if (opts.rangeMode === 'custom' && opts.rangeEnd <= opts.rangeStart) {
      toast('O tempo final do intervalo deve ser maior que o inicial.', true);
      return;
    }
    if (targetCheck?.exists && !opts.overwrite && !forceOverwrite) {
      toast('O arquivo já existe na pasta selecionada. Marque "Sobrescrever arquivo existente" ou altere o nome.', true);
      return;
    }

    const customMbps = Number(opts.videoBitrateMbps);
    const payload = {
      projectId: state.projectId,
      mode: 'export',
      presetId: opts.presetId,
      outputDir: opts.outputDir || undefined,
      outputFileName: cleanName,
      overwrite: Boolean(opts.overwrite || forceOverwrite),
      aspectRatio: opts.aspectRatio,
      resolution: opts.resolution,
      fps: Number(opts.fps),
      quality: opts.quality,
      videoBitrate: (opts.videoBitrateMbps !== '' && Number.isFinite(customMbps) && customMbps > 0) ? `${customMbps}M` : undefined,
      encoder: opts.encoder,
      includeAudio: Boolean(opts.includeAudio),
      audioNormalize: Boolean(opts.audioNormalize),
      clippingProtection: Boolean(opts.clippingProtection),
      audioBitrate: opts.audioBitrate,
      audioSampleRate: Number(opts.audioSampleRate),
      range: opts.rangeMode === 'custom'
        ? { start: Number(opts.rangeStart) || 0, end: Number(opts.rangeEnd) || totalDur }
        : undefined
    };

    try {
      await new Promise(r => setTimeout(r, 120));
      const res = await api('/jobs', { json: payload });
      job = res.job;
      pendingCopyOverwrite = null;
      canceling = false;
      renderProgress();
      pollJob();
    } catch (err) {
      if (err.status === 409 || err.data?.code === 'OUTPUT_FILE_EXISTS') {
        targetCheck = { ...(targetCheck || {}), exists: true, writable: true };
        opts.overwrite = false;
        renderConfig();
        toast('Já existe um arquivo neste destino. Marque sobrescrever ou escolha outro nome.', true);
        return;
      }
      toast(cleanUiErrorMessage(err, 'Falha ao iniciar exportação.'), true);
    }
  }

  function buildProgressStats(j) {
    const est = computeEstimate(tl, opts);
    const rf = j.renderedFrames != null ? Number(j.renderedFrames) : null;
    const tf = j.totalFrames != null ? Number(j.totalFrames) : est.totalFrames;
    const framesText = rf != null ? `${rf.toLocaleString('pt-BR')} / ${tf.toLocaleString('pt-BR')}` : `0 / ${tf.toLocaleString('pt-BR')}`;
    const rFps = j.renderFps != null && Number(j.renderFps) > 0 ? `${Number(j.renderFps).toFixed(1)} fps` : '—';
    const elapsed = j.elapsedSeconds != null ? formatClockSeconds(j.elapsedSeconds) : '0s';
    const eta = j.etaSeconds != null && Number(j.etaSeconds) >= 0 ? formatClockSeconds(j.etaSeconds) : 'Calculando…';
    return { framesText, rFps, elapsed, eta, pct: Math.max(0, Math.min(100, Math.round(Number(j.progress) || 0))) };
  }

  function renderProgress() {
    if (closed || !job) return;
    if (!['queued', 'running'].includes(job.status)) {
      renderFinished();
      return;
    }
    const st = buildProgressStats(job);
    const encLabel = job.encoder || (opts.encoder === 'auto' ? 'automático' : opts.encoder);
    const queued = job.status === 'queued';

    body.replaceChildren(
      h('div', { class: 'exp-progress' },
        h('div', { class: 'exp-progress-head' },
          h('div', { class: 'exp-progress-titles' },
            h('strong', {}, canceling ? 'Cancelando exportação…' : (queued ? 'Na fila de exportação…' : 'Exportando vídeo')),
            h('span', {}, job.step || 'Processando quadros e áudio…')
          ),
          h('div', { class: 'exp-progress-pct' }, String(st.pct), h('small', {}, '%'))
        ),
        h('div', { class: `progress exp-progress-bar${queued ? ' is-wait' : ''}` }, h('i', { style: { width: `${st.pct}%` } })),
        h('div', { class: 'exp-stats-row' },
          h('div', { class: 'exp-stat' }, h('span', {}, 'Tempo restante'), h('strong', {}, st.eta)),
          h('div', { class: 'exp-stat' }, h('span', {}, 'Decorrido'), h('strong', {}, st.elapsed)),
          h('div', { class: 'exp-stat' }, h('span', {}, 'Quadros'), h('strong', {}, st.framesText)),
          h('div', { class: 'exp-stat' }, h('span', {}, 'Velocidade'), h('strong', {}, st.rFps))
        ),
        h('div', { class: 'exp-progress-foot' }, `${ensureMp4Name(opts.fileName, projectStem, opts.resolution)} · encoder ${encLabel}`)
      )
    );

    footer.replaceChildren(
      h('span', { class: 'exp-footer-note' }, 'Continua se você fechar. Acompanhe em Atividade.'),
      h('span', { class: 'exp-footer-sp' }),
      h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Continuar editando'),
      h('button', {
        type: 'button',
        class: 'btn danger',
        disabled: canceling,
        onclick: async () => {
          canceling = true;
          renderProgress();
          try {
            await api(`/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' });
          } catch (err) {
            canceling = false;
            toast(cleanUiErrorMessage(err, 'Não foi possível cancelar a exportação.'), true);
            renderProgress();
          }
        }
      }, canceling ? 'Cancelando…' : 'Cancelar exportação')
    );
  }

  async function saveCopyAs(overwrite = false, explicitDestPath = null) {
    if (!job) return;
    try {
      const currentName = job.outputName || splitFullPath(job.outputPath).fileName || `${projectStem}-${opts.resolution}.mp4`;
      const initialDir = splitFullPath(job.outputPath).dir || opts.outputDir || undefined;
      let destPath = explicitDestPath;
      if (!destPath) {
        destPath = await desktopPickPath({
          mode: 'save',
          title: 'Salvar cópia do vídeo exportado',
          initialDir,
          defaultName: currentName,
          filters: [['Vídeo MP4', ['mp4']]]
        });
      }
      if (!destPath) return;
      try {
        const copied = await desktopCopyFile({
          jobId: job.id,
          sourcePath: job.outputPath || undefined,
          destPath,
          overwrite
        });
        pendingCopyOverwrite = null;
        toast(`Cópia salva em: ${copied.path || destPath}`);
        renderFinished();
      } catch (err) {
        if (err.status === 409 || err.data?.code === 'FILE_EXISTS') {
          pendingCopyOverwrite = err.data?.path || destPath;
          renderFinished();
          return;
        }
        throw err;
      }
    } catch (err) {
      toast(cleanUiErrorMessage(err, 'Não foi possível salvar a cópia do vídeo.'), true);
    }
  }

  function renderFinished() {
    if (closed || !job) return;
    const isDone = job.status === 'completed';
    const isCancelled = job.status === 'cancelled';

    if (!isDone) {
      const msg = isCancelled
        ? 'Nenhum arquivo incompleto foi mantido. Você pode ajustar as opções e exportar novamente.'
        : cleanUiErrorMessage(job.error, 'A exportação falhou durante a renderização.');
      body.replaceChildren(
        h('div', { class: `exp-result ${isCancelled ? 'is-warn' : 'is-err'}` },
          h('span', { class: 'exp-result-ic', html: desktopIcon('warn', 20) }),
          h('strong', {}, isCancelled ? 'Exportação cancelada' : 'Não foi possível exportar'),
          h('p', {}, msg)
        )
      );
      footer.replaceChildren(
        h('span', { class: 'exp-footer-sp' }),
        h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Fechar'),
        h('button', { type: 'button', class: 'btn primary', onclick: () => { job = null; renderConfig(); } }, 'Voltar às configurações')
      );
      return;
    }

    const meta = job.outputMeta || {};
    const [fallbackW, fallbackH] = DIMS[opts.aspectRatio]?.[opts.resolution] || [1920, 1080];
    const displayName = job.outputName || splitFullPath(job.outputPath).fileName || opts.fileName;
    const fullPath = job.outputPath || joinDirFile(opts.outputDir, displayName);
    const w = meta.width || fallbackW;
    const hh = meta.height || fallbackH;
    const fpsVal = meta.fps || job.fps || opts.fps;
    const durVal = meta.duration != null ? fmtDur(meta.duration) : fmtDur(computeEstimate(tl, opts).duration);
    const bytesVal = meta.sizeBytes || job.outputBytes || 0;
    const codecText = `${(meta.videoCodec || 'H.264').toUpperCase()} / ${opts.includeAudio || meta.audioCodec ? (meta.audioCodec || 'AAC').toUpperCase() : 'Sem áudio'}`;
    const encoderUsed = job.encoder || opts.encoder || 'libx264';
    const renderTime = job.renderSeconds != null
      ? `${Number(job.renderSeconds).toFixed(1)}s`
      : (job.elapsedSeconds != null ? formatClockSeconds(job.elapsedSeconds) : '—');

    const recentSection = h('div', { class: 'exp-recent', hidden: true });
    const startNew = () => { job = null; pendingCopyOverwrite = null; renderConfig(); };

    body.replaceChildren(
      h('div', { class: 'exp-done' },
        h('div', { class: `exp-video-wrap${hh > w ? ' is-tall' : ''}` },
          h('video', {
            src: apiUrl(`/outputs/file?job=${encodeURIComponent(job.id)}`),
            controls: true
          })
        ),
        h('div', { class: 'exp-done-info' },
          h('div', { class: 'exp-done-head' },
            h('span', { class: 'exp-done-check', html: CHECK_SVG }),
            h('div', {},
              h('strong', { title: 'Exportação concluída' }, 'Seu vídeo veio à luz'),
              h('span', { title: displayName }, displayName)
            )
          ),
          h('div', { class: 'exp-done-facts' },
            [`${w}×${hh}`, `${fpsVal} fps`, durVal, bytesVal ? fmtBytes(bytesVal) : null].filter(Boolean).map(t => h('span', {}, t))
          ),
          h('code', { class: 'exp-done-path', title: fullPath }, fullPath),
          h('div', { class: 'exp-actions' },
            h('button', {
              type: 'button',
              class: 'btn primary',
              onclick: () => openExportedVideo(job),
              html: `${icon('play', 14)} Abrir vídeo`
            }),
            h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => revealExport(job),
              html: `${desktopIcon('folder', 14)} Mostrar na pasta`
            }),
            h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => openPublishDialog({ jobId: job.id, projectId: state.projectId }),
              html: `${icon('send', 14)} Publicar`
            }),
            h('button', {
              type: 'button',
              class: 'btn ghost',
              onclick: () => saveCopyAs(false),
              html: `${desktopIcon('copy', 14)} Salvar cópia como…`
            })
          ),
          pendingCopyOverwrite
            ? h('div', { class: 'exp-overwrite-warn' },
                h('span', { html: desktopIcon('warn', 14) }),
                h('span', { class: 'grow' }, `O arquivo "${pendingCopyOverwrite}" já existe. Deseja sobrescrever?`),
                h('button', { type: 'button', class: 'btn sm danger', onclick: () => saveCopyAs(true, pendingCopyOverwrite) }, 'Sobrescrever'),
                h('button', { type: 'button', class: 'btn sm', onclick: () => { pendingCopyOverwrite = null; renderFinished(); } }, 'Cancelar')
              )
            : null,
          h('details', { class: 'exp-fold exp-fold-flat' },
            h('summary', {}, h('span', { html: CHEVRON_SVG }), h('span', { class: 'exp-fold-title' }, 'Detalhes técnicos')),
            h('div', { class: 'exp-meta-table' },
              h('span', {}, 'Codecs'), h('span', {}, codecText),
              h('span', {}, 'Codificador usado'), h('span', {}, encoderUsed),
              h('span', {}, 'Tempo de render'), h('span', {}, renderTime),
              h('span', {}, 'Resolução'), h('span', {}, `${w}×${hh}`),
              h('span', {}, 'Taxa de quadros'), h('span', {}, `${fpsVal} fps`),
              h('span', {}, 'Tamanho'), h('span', {}, bytesVal ? fmtBytes(bytesVal) : '—')
            )
          )
        )
      ),
      recentSection
    );

    footer.replaceChildren(
      h('span', { class: 'exp-footer-sp' }),
      h('button', { type: 'button', class: 'btn', onclick: startNew }, 'Nova exportação'),
      h('button', { type: 'button', class: 'btn primary', onclick: modal.close }, 'Concluir')
    );

    renderRecentSection(recentSection);
  }

  async function pollJob() {
    if (closed || !job) return;
    try {
      const res = await api(`/jobs/${encodeURIComponent(job.id)}`);
      if (closed || !job) return;
      job = res.job;
      if (['queued', 'running'].includes(job.status)) {
        renderProgress();
        pollTimer = setTimeout(pollJob, 450);
      } else {
        api(`/jobs?project=${encodeURIComponent(state.projectId)}`).then(list => {
          recentJobs = (Array.isArray(list) ? list : [])
            .filter(j => j.status === 'completed' && (j.outputPath || j.outputName))
            .slice(0, 6);
          renderFinished();
        }).catch(() => renderFinished());
      }
    } catch (err) {
      toast(cleanUiErrorMessage(err, 'Erro ao consultar progresso da exportação.'), true);
      pollTimer = setTimeout(pollJob, 1000);
    }
  }

  renderConfig();
  loadContextData();
}
