// Exportação Desktop profissional: configuração completa, progresso por quadros/ETA e ações nativas de saída.
import {
  state, h, toast, api, apiUrl, flushDebounced, whenIdle, fmtDur, fmtBytes, fmtDecimal, cleanUiErrorMessage,
  desktopIcon, desktopOpenPath, desktopOpenFile, desktopPickPath, desktopCopyFile,
  refreshDesktopSettings, refreshDesktopStorage,
  fmtNum
} from './store.js';
import { icon } from './icons.js';
import { openModal } from './ui.js';
import { openPublishDialog } from './publishing.js';

const DIMS = {
  '16:9': { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] },
  '9:16': { '720p': [720, 1280], '1080p': [1080, 1920], '4k': [2160, 3840] },
  '1:1': { '720p': [720, 720], '1080p': [1080, 1080], '4k': [2160, 2160] },
  '4:5': { '720p': [720, 900], '1080p': [1080, 1350], '4k': [2160, 2700] }
};

// A predefinição escolhe o destino e a qualidade, nunca o que o projeto já decidiu: quadros por segundo
// são sempre os do projeto (fps: null) e só YouTube e Shorts dizem a proporção, porque o nome delas promete isso.
const PRESETS = [
  { id: 'youtube-1080p', label: 'YouTube', sub: 'Horizontal · 1080p', shape: [26, 15], aspectRatio: '16:9', resolution: '1080p', fps: null, quality: 'high' },
  { id: 'shorts-1080p', label: 'Shorts · Reels · TikTok', sub: 'Vertical · 1080p', shape: [14, 24], aspectRatio: '9:16', resolution: '1080p', fps: null, quality: 'high' },
  { id: '4k-max', label: 'Qualidade máxima', sub: '4K · Máxima', shape: [26, 15], tag: '4K', aspectRatio: null, resolution: '4k', fps: null, quality: 'max' },
  { id: 'draft-720p', label: 'Arquivo leve', sub: '720p · Rascunho', shape: [20, 12], aspectRatio: null, resolution: '720p', fps: null, quality: 'draft' },
  { id: 'custom', label: 'Personalizado' }
];

const CHECK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
const CHEVRON_SVG = '<svg class="exp-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18"/></svg>';

// O encoder trabalha com qualidade constante (NVENC CQ / x264 CRF): o bitrate depende do conteúdo.
// Valores calibrados num vídeo típico (entrevista 1080p30 em "Alta" saiu a 4,6 Mbps); muito movimento gera mais.
// A exportação é por qualidade constante (CQ/CRF), não por taxa fixa: o tamanho depende do conteúdo.
// Ponto medido: 1080p30 "Alta" em filmagem real deu ~10 Mbps; os outros níveis seguem a regra de ~metade a cada +6 de CQ.
// Por isso a estimativa aparece como faixa (EST_SPREAD) e, havendo exportação anterior igual neste projeto, usa a taxa real dela.
const VIDEO_MBPS_EST = {
  '720p': { draft: 1.5, standard: 2.8, high: 5, max: 8 },
  '1080p': { draft: 3, standard: 5.5, high: 10, max: 16 },
  '4k': { draft: 10, standard: 18, high: 32, max: 50 }
};
const EST_SPREAD = [0.55, 1.6];
// A tabela vale para filmagem. Gravação de tela, slides e fala parada saem muito abaixo dela: um vídeo de tela de 39 s
// tinha a estimativa "28–80 MB" e saiu com 1,4 MB. Com qualidade constante, a taxa acompanha a complexidade da imagem,
// e a taxa da origem é a pista dela. Multiplicador por nível de qualidade sobre a taxa de vídeo da origem:
const SOURCE_FACTOR = { draft: 0.6, standard: 1, high: 1.6, max: 2.4 };
/**
 * Taxa de vídeo (Mbps) das origens dos clipes de vídeo da timeline, ponderada pela duração de cada clipe e levada à área
 * de saída (a taxa cresce menos que a área: expoente 0,75); null sem clipe de vídeo com taxa conhecida. A taxa do
 * contêiner inclui o áudio, que não se sabe à parte: tira até 0,16 Mbps (AAC comum), no máximo metade do total.
 */
export function sourceVideoMbps(tl, medias, outW, outH) {
  const byName = new Map((medias || []).map(m => [m.name, m]));
  let sum = 0, dur = 0;
  for (const c of tl?.clips || []) {
    const m = c.type === 'media' ? byName.get(c.mediaName) : null;
    const d = Math.max(0, Number(c.duration) || 0);
    if (!m || !m.video || m.isImage || !(Number(m.bitRate) > 0) || !(d > 0)) continue;
    const total = Number(m.bitRate) / 1e6;
    const video = total - (m.audio ? Math.min(0.16, total / 2) : 0);
    const area = (Number(m.width) || 0) * (Number(m.height) || 0);
    const scale = area > 0 ? Math.pow(Math.min(4, Math.max(0.25, (outW * outH) / area)), 0.75) : 1;
    sum += video * scale * d;
    dur += d;
  }
  return dur > 0 ? sum / dur : null;
}
/** Taxa total (Mbps) da exportação mais recente deste projeto com as mesmas opções de formato, ou null. */
export function measuredMbps(jobs, opts) {
  const sized = j => {
    const m = j.outputMeta || {};
    const bytes = Number(m.sizeBytes || j.outputBytes), dur = Number(m.duration);
    if (!(bytes > 0) || !(dur >= 2)) return null;
    if (j.format !== opts.format || j.quality !== opts.quality || j.resolution !== opts.resolution || j.aspectRatio !== opts.aspectRatio) return null;
    if (Number(j.fps) !== Number(opts.fps) || j.videoBitrate || (j.includeAudio !== false) !== Boolean(opts.includeAudio)) return null;
    return { bytes, dur };
  };
  for (const j of jobs || []) {
    const s = sized(j);
    if (!s) continue;
    // exportação por cortes: a taxa de um corte só (uma tela parada, um trecho agitado) não vale para os outros; mede o lote
    if (j.cut?.batch) {
      let bytes = 0, dur = 0;
      for (const o of jobs) { const x = o.cut?.batch === j.cut.batch ? sized(o) : null; if (x) { bytes += x.bytes; dur += x.dur; } }
      return (bytes * 8) / dur / 1e6;
    }
    return (s.bytes * 8) / s.dur / 1e6;
  }
  return null;
}

function sanitizeFileStem(raw) {
  const stem = String(raw || 'video')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return stem || 'video';
}

// Formatos de saída (espelha src/core/export/export-formats.js). kind decide o que o diálogo mostra.
const FORMATS = {
  mp4: { ext: 'mp4', kind: 'video', label: 'H.264', hint: 'Abre em qualquer lugar' },
  hevc: { ext: 'mp4', kind: 'video', label: 'HEVC', hint: 'Direto em passada única · metade do tamanho, mesma qualidade' },
  prores: { ext: 'mov', kind: 'video', label: 'ProRes', hint: 'ProRes 422 HQ para continuar editando em outro programa' },
  alpha: { ext: 'mov', kind: 'video', label: 'Sem fundo', hint: 'ProRes 4444 com fundo transparente, para sobrepor em outro vídeo', alpha: true },
  mp3: { ext: 'mp3', kind: 'audio', label: 'MP3', hint: 'Podcast e redes' },
  wav: { ext: 'wav', kind: 'audio', label: 'WAV', hint: 'Sem compressão, 24 bits' },
  gif: { ext: 'gif', kind: 'gif', label: 'GIF', hint: 'Até 720 px · 15 fps, sem som' },
  png: { ext: 'png', kind: 'still', label: 'PNG', hint: 'O quadro sob a agulha' },
  pngalpha: { ext: 'png', kind: 'still', label: 'PNG sem fundo', hint: 'Fundo transparente, para sobrepor', alpha: true }
};
// ProRes (422 ou 4444 com alfa) leva o áudio em PCM: bitrate não se aplica
const isPcmVideo = f => f === 'prores' || f === 'alpha';
const KINDS = [
  ['video', 'Vídeo', 'mp4'],
  ['audio', 'Áudio', 'mp3'],
  ['gif', 'GIF', 'gif'],
  ['still', 'Quadro', 'png']
];
const KIND_NOUN = { video: 'vídeo', audio: 'áudio', gif: 'GIF', still: 'quadro' };
const fmtOf = id => FORMATS[id] || FORMATS.mp4;
const OUTPUT_EXT_RE = /\.(mp4|mov|mp3|wav|gif|png)$/i;

function ensureMp4Name(name, fallbackStem = 'video', res = '1080p', format = 'mp4') {
  const ext = fmtOf(format).ext;
  const cleaned = String(name || '').trim().replace(/[<>:"/\\|?*]+/g, '-');
  if (!cleaned) return `${fallbackStem}-${res}.${ext}`;
  return `${cleaned.replace(OUTPUT_EXT_RE, '')}.${ext}`;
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

const SHAPE_NAME = { '16:9': 'horizontal', '9:16': 'vertical', '1:1': 'quadrado', '4:5': 'retrato' };

function detectMatchingPreset(opts, projectAspect, projectFps) {
  for (const p of PRESETS) {
    if (p.id === 'custom') continue;
    const expectedAspect = p.aspectRatio || projectAspect;
    if (
      opts.aspectRatio === expectedAspect &&
      opts.resolution === p.resolution &&
      Math.abs(Number(opts.fps) - (p.fps ?? projectFps)) < 0.0001 &&
      opts.quality === p.quality
    ) {
      return p.id;
    }
  }
  return 'custom';
}

function computeEstimate(tl, opts, jobs = null, medias = state.medias) {
  const totalDur = Math.max(0.05, Number(tl.duration) || 0);
  let dur = totalDur;
  if (opts.batch === 'cuts') dur = Math.max(0.05, Number(opts.cutsDuration) || 0);
  else if (opts.rangeMode === 'custom') {
    const start = Math.max(0, Math.min(totalDur, Number(opts.rangeStart) || 0));
    const end = Math.max(start + 0.05, Math.min(totalDur, Number(opts.rangeEnd) || totalDur));
    dur = Math.max(0.05, end - start);
  }
  const fps = Math.max(1, Number(opts.fps) || 30);
  const totalFrames = Math.max(1, Math.round(dur * fps));
  const customMbps = Number(opts.videoBitrateMbps);
  const kind = fmtOf(opts.format).kind;
  if (kind === 'audio') {
    const mbps = opts.format === 'wav' ? (Number(opts.audioSampleRate) || 48000) * 24 * 2 / 1e6 : (parseInt(opts.audioBitrate, 10) || 192) / 1000;
    return { duration: dur, totalFrames: 0, estimatedMb: Math.max(0.05, (mbps * dur) / 8), videoMbps: 0 };
  }
  if (kind === 'still') return { duration: 0, totalFrames: 1, estimatedMb: { '720p': 1, '1080p': 2.5, '4k': 9 }[opts.resolution] || 2.5, videoMbps: 0 };
  if (kind === 'gif') return { duration: dur, totalFrames: Math.round(dur * 15), estimatedMb: Math.max(0.2, dur * 0.9), videoMbps: 0 };
  let videoMbps = (opts.videoBitrateMbps !== '' && Number.isFinite(customMbps) && customMbps > 0)
    ? customMbps
    : Math.round((VIDEO_MBPS_EST[opts.resolution]?.[opts.quality] || 5) * Math.pow(fps / 30, 0.6) * 10) / 10;
  // HEVC ≈ metade do H.264 na mesma qualidade; ProRes 422 HQ ≈ 220 Mbps em 1080p30, escala com pixels e fps
  if (opts.format === 'hevc') videoMbps = Math.round(videoMbps * 0.55 * 10) / 10;
  if (opts.format === 'prores' || opts.format === 'alpha') videoMbps = Math.round((opts.format === 'alpha' ? 330 : 220) * ({ '720p': 0.45, '1080p': 1, '4k': 4 }[opts.resolution] || 1) * (fps / 30));
  const auto = !(opts.videoBitrateMbps !== '' && Number.isFinite(customMbps) && customMbps > 0);
  // qualidade constante com origem leve (tela, slides): a taxa da origem manda, a tabela fica de teto (ver SOURCE_FACTOR)
  if (auto && (opts.format === 'mp4' || opts.format === 'hevc')) {
    const [w, hh] = DIMS[opts.aspectRatio]?.[opts.resolution] || [1920, 1080];
    const src = sourceVideoMbps(tl, medias, w, hh);
    if (src != null) videoMbps = Math.min(videoMbps, Math.max(0.05, Math.round(src * (SOURCE_FACTOR[opts.quality] || 1) * (opts.format === 'hevc' ? 0.55 : 1) * 100) / 100));
  }
  const audioKbps = opts.includeAudio ? (isPcmVideo(opts.format) ? 2304 : (parseInt(opts.audioBitrate, 10) || 192)) : 0;
  const totalMbps = videoMbps + (audioKbps / 1000);
  const estimatedMb = Math.max(0.1, (totalMbps * dur) / 8);
  // qualidade constante: taxa real de uma exportação igual, ou uma faixa
  if (auto && (opts.format === 'mp4' || opts.format === 'hevc')) {
    const real = measuredMbps(jobs, opts);
    if (real) return { duration: dur, totalFrames, estimatedMb: Math.max(0.1, (real * dur) / 8), videoMbps: Math.round(real * 10) / 10, measured: true };
    return { duration: dur, totalFrames, estimatedMb, videoMbps, range: [estimatedMb * EST_SPREAD[0], estimatedMb * EST_SPREAD[1]] };
  }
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

// nome de pasta seguro no Windows (o mesmo critério de fileSafe em src/core/production/highlight-clips.js)
const folderSafe = s => String(s || '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 90) || 'Corte';
const BATCH_FORMATS = new Set(['mp4', 'hevc', 'prores', 'gif']);

/**
 * `format` abre já no formato pedido (ex.: 'png' para a miniatura vinda do pacote de publicação).
 * `cuts`: a sequência tem cortes (CSCompositor.cutRanges) e cada um sai como arquivo próprio, um de cada vez;
 * true = todos, lista de ids = só estes. Sem `cuts`, uma sequência com cortes abre também em "Cada corte".
 */
export function openExport({ format, cuts } = {}) {
  const tl = state.timeline;
  if (!tl?.clips?.length) return toast('A timeline está vazia — adicione clipes antes de exportar.');
  const cutAll = window.CSCompositor.cutRanges(tl);
  const cutPick = new Set(Array.isArray(cuts) ? cuts.filter(id => cutAll.some(c => c.id === id)) : cutAll.map(c => c.id));
  const seqName = state.sequences?.sequences?.find(s => s.id === state.sequences?.active)?.name || 'Cortes';

  const projectStem = sanitizeFileStem(state.project?.title || state.project?.name || 'video');
  const projectAspect = DIMS[tl.settings?.aspectRatio] ? tl.settings.aspectRatio : '16:9';
  const projectFps = Number(tl.settings?.fps) || 30;
  const defaultExportsDir = state.desktop.settings?.exportsDir || state.desktop.storage?.paths?.exportsDir || '';
  const initialRes = '1080p';
  const totalDur = Number(tl.duration) || 0;

  const opts = {
    presetId: 'custom',
    aspectRatio: projectAspect,
    resolution: initialRes,
    fps: projectFps,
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
    rangeEnd: Number(totalDur.toFixed(2)),
    format: FORMATS[format] ? format : 'mp4',
    batch: cutAll.length && cutPick.size && !(format && !BATCH_FORMATS.has(format)) ? 'cuts' : 'one'
  };
  const pickedCuts = () => cutAll.filter(c => cutPick.has(c.id));
  const syncCutsDuration = () => { opts.cutsDuration = pickedCuts().reduce((s, c) => s + c.duration, 0); };
  syncCutsDuration();
  opts.presetId = detectMatchingPreset(opts, projectAspect, projectFps);
  // última escolha de formato de vídeo e de áudio (voltar de "Áudio" para "Vídeo" lembra HEVC, por exemplo)
  const lastFormatOfKind = { video: 'mp4', audio: 'mp3', gif: 'gif', still: 'png' };
  const kindOf = () => fmtOf(opts.format).kind;
  // sufixo automático do nome: resolução no vídeo, "audio" no áudio, o tempo no quadro
  const autoTag = () => {
    const k = kindOf();
    if (k === 'audio') return 'audio';
    if (k === 'still') return `quadro-${fmtDur(state.playhead || 0).replace(/:/g, '-')}`;
    return opts.resolution;
  };
  const autoName = () => `${projectStem}-${autoTag()}.${fmtOf(opts.format).ext}`;
  const outName = () => ensureMp4Name(opts.fileName, projectStem, autoTag(), opts.format);

  let fileNameEditedManually = false;
  let lastAutoFileName = opts.fileName;
  let systemStatus = null;
  let recentJobs = [];
  let targetCheck = null;
  let targetTimer = null;
  let pollTimer = null;
  let job = null;
  let batchRun = null; // exportação de cortes em andamento (highlight_clips export-status)
  const busy = () => Boolean(job || batchRun);
  let pendingCopyOverwrite = null;
  let canceling = false;
  let closed = false;
  let advOpen = false;
  let recentOpen = false;

  const body = h('div', { class: 'stack' });
  const footer = h('div', { class: 'exp-footer' });
  const modal = openModal({
    title: 'Exportar',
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
    const est = computeEstimate(tl, opts, recentJobs);
    const mb = v => (v >= 1000 ? `${fmtDecimal(v / 1024, 1)} GB` : `${v >= 100 ? Math.round(v / 10) * 10 : v >= 10 ? Math.round(v) : fmtDecimal(v, 1)} MB`);
    const sizeText = est.range ? `${mb(est.range[0]).replace(/ (MB|GB)$/, (u, x) => (mb(est.range[1]).endsWith(x) ? '' : u))}–${mb(est.range[1])}` : mb(est.estimatedMb);
    const kind = kindOf();
    const gifW = Math.min(w, hh >= w ? 540 : 720), gifH = Math.round(gifW * hh / w / 2) * 2;
    estimateEl.title = kind !== 'video' ? '' : `Saída ${w}×${hh} · ~${est.totalFrames.toLocaleString('pt-BR')} quadros
` + (est.measured ? `Pela última exportação igual deste projeto (~${String(est.videoMbps).replace('.', ',')} Mbps)` : est.range ? 'A qualidade é fixa e o tamanho varia com o conteúdo: cenas paradas ficam menores, muito movimento e granulação ficam maiores' : `Vídeo a ~${String(est.videoMbps).replace('.', ',')} Mbps`);
    const facts = {
      video: `${w}×${hh} · ${opts.fps} fps · ${fmtDur(est.duration)}`,
      audio: `${fmtOf(opts.format).label} · ${fmtDur(est.duration)}`,
      gif: `${gifW}×${gifH} · 15 fps · ${fmtDur(est.duration)}`,
      still: `${w}×${hh} · PNG`
    }[kind];
    estimateEl.replaceChildren(
      h('span', {}, facts),
      h('strong', {}, `≈ ${sizeText}`)
    );
  }

  function updateTargetDom() {
    const cleanName = outName();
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
    const cleanName = outName();
    try {
      const res = await api('/desktop/check-export-target', {
        json: {
          projectId: state.projectId,
          outputDir: opts.outputDir || undefined,
          fileName: cleanName,
          format: opts.format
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

  function maybeAutoUpdateFileName() {
    if (!fileNameEditedManually || opts.fileName === lastAutoFileName) {
      opts.fileName = autoName();
      lastAutoFileName = opts.fileName;
      fileNameEditedManually = false;
    } else {
      // nome escolhido pela pessoa: mantém, só troca a extensão para a do formato
      opts.fileName = outName();
    }
  }

  function setFormat(format) {
    opts.format = FORMATS[format] ? format : 'mp4';
    lastFormatOfKind[kindOf()] = opts.format;
    maybeAutoUpdateFileName();
    renderConfig();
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
          const jk = fmtOf(j.format).kind;
          const infoParts = [
            jk === 'audio' ? fmtOf(j.format).label : j.resolution,
            j.fps && (jk === 'video' || jk === 'gif') ? `${j.fps} fps` : null,
            j.outputBytes ? fmtBytes(j.outputBytes) : null,
            j.completedAt ? new Date(j.completedAt).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : null
          ].filter(Boolean).join(' · ');
          return h('div', { class: 'exp-item' },
            h('span', { class: 'exp-item-ic', html: icon({ audio: 'audio', still: 'image', gif: 'image' }[jk] || 'film', 15) }),
            h('div', { class: 'grow' },
              h('div', { class: 'exp-item-name', title: j.outputPath || displayName }, displayName),
              h('div', { class: 'exp-item-info' }, infoParts)
            ),
            h('button', { type: 'button', class: 'ib', title: 'Abrir', onclick: () => openExportedVideo(j), html: icon('play', 14) }),
            jk === 'video' ? h('button', { type: 'button', class: 'ib', title: 'Publicar', onclick: () => openPublishDialog({ jobId: j.id, projectId: state.projectId }), html: icon('send', 14) }) : null,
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
        if (!busy()) renderConfig();
      }).catch(() => {}),
      api(`/jobs?project=${encodeURIComponent(state.projectId)}`).then(list => {
        if (closed) return;
        recentJobs = (Array.isArray(list) ? list : [])
          .filter(j => j.status === 'completed' && (j.outputPath || j.outputName))
          .slice(0, 6);
        if (recentWrapEl && !busy()) renderRecentSection(recentWrapEl);
        updateEstimateDom();
      }).catch(() => {})
    ];
    if (!opts.outputDir) {
      tasks.push(
        Promise.allSettled([refreshDesktopSettings(), refreshDesktopStorage()]).then(() => {
          if (closed) return;
          const dir = state.desktop.settings?.exportsDir || state.desktop.storage?.paths?.exportsDir || '';
          if (dir && !opts.outputDir) {
            opts.outputDir = dir;
            if (!busy()) renderConfig();
          }
        })
      );
    }
    await Promise.allSettled(tasks);
  }

  function applyPreset(preset) {
    const prevRes = opts.resolution;
    if (preset.id !== 'custom') {
      opts.aspectRatio = preset.aspectRatio || projectAspect;
      opts.resolution = preset.resolution;
      opts.fps = preset.fps ?? projectFps;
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
    opts.presetId = detectMatchingPreset(opts, projectAspect, projectFps);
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
      const defaultName = outName();
      const chosen = await desktopPickPath({
        mode: 'save',
        title: `Salvar ${KIND_NOUN[kindOf()]} exportado como`,
        initialDir: opts.outputDir || undefined,
        defaultName,
        filters: [[fmtOf(opts.format).label, [fmtOf(opts.format).ext]]]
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
        opts.fileName = ensureMp4Name(parts.fileName, projectStem, autoTag(), opts.format);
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

    const batch = opts.batch === 'cuts';
    // em "Cada corte" o nome de cada arquivo vem do corte: o destino é só a pasta
    pathPreviewEl = batch ? null : h('div', { class: 'exp-target' });
    overwriteBoxEl = batch ? null : h('div', { class: 'exp-overwrite-warn', hidden: true });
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

    const picked = pickedCuts();
    const batchDir = joinDirFile(opts.outputDir || 'Exportações', folderSafe(`${state.project?.title || 'Projeto'} - ${seqName}`));
    const padN = n => String(n).padStart(Math.max(2, String(cutAll.length).length), '0');
    const batchFirst = picked[0] ? `${padN(picked[0].index)} - ${folderSafe(picked[0].title)}.${fmtOf(opts.format).ext}` : '';
    const destBlock = batch ? h('div', { class: 'exp-block' },
      field('Salvar em', h('div', { class: 'exp-path-row' },
        dirInput,
        h('button', { type: 'button', class: 'btn', onclick: pickFolderDestination, html: `${desktopIcon('folder', 14)} Procurar…` }))),
      h('div', { class: 'exp-target ok' },
        h('i', { class: 'exp-dot' }),
        h('span', { class: 'exp-target-path', title: `${batchDir}\nUm arquivo por corte, com um .txt do texto para postar ao lado` },
          picked.length ? `${joinDirFile(batchDir, batchFirst)}${picked.length > 1 ? `  +${picked.length - 1}` : ''}` : batchDir))
    ) : h('div', { class: 'exp-block' },
      field('Nome do arquivo', fileInput),
      field('Salvar em', h('div', { class: 'exp-path-row' },
        dirInput,
        h('button', { type: 'button', class: 'btn', onclick: pickFolderDestination, html: `${desktopIcon('folder', 14)} Procurar…` }),
        h('button', { type: 'button', class: 'btn ghost', title: 'Escolher pasta e nome do arquivo de uma vez', onclick: pickSaveAsDestination }, 'Salvar como…')
      )),
      pathPreviewEl,
      overwriteBoxEl
    );

    const kind = kindOf();
    const kindBar = h('div', { class: 'exp-block exp-kind' },
      seg(kind, KINDS.filter(([k]) => !batch || k === 'video' || k === 'gif').map(([k, label]) => [k, label, FORMATS[lastFormatOfKind[k]]?.hint]),
        k => setFormat(batch && !BATCH_FORMATS.has(lastFormatOfKind[k]) ? (k === 'gif' ? 'gif' : 'mp4') : lastFormatOfKind[k])));
    // sequência com cortes: um arquivo só ou um por corte (escolhendo quais)
    const batchBlock = cutAll.length && (kind === 'video' || kind === 'gif') ? h('div', { class: 'exp-block exp-batch' },
      seg(opts.batch, [
        ['one', 'Um arquivo', 'A sequência inteira num vídeo só'],
        ['cuts', `Cada corte · ${cutAll.length}`, 'Um arquivo por corte, exportados um de cada vez']
      ], v => {
        opts.batch = v;
        if (v === 'cuts' && !BATCH_FORMATS.has(opts.format)) setFormat('mp4'); else renderConfig();
      }),
      batch ? h('div', { class: 'exp-cuts', role: 'group', 'aria-label': 'Cortes para exportar' }, cutAll.map(c => h('label', { class: 'exp-cut' },
        h('input', { type: 'checkbox', checked: cutPick.has(c.id), onchange: e => { if (e.target.checked) cutPick.add(c.id); else cutPick.delete(c.id); syncCutsDuration(); renderConfig(); } }),
        h('i', { class: 'exp-cut-dot', style: { background: c.color || '#e9b872' } }),
        h('span', { class: 'exp-cut-n' }, padN(c.index)),
        h('span', { class: 'exp-cut-name', title: c.title }, c.title),
        h('span', { class: 'exp-cut-dur' }, fmtDur(c.duration))))) : null) : null;

    const aspectField = field('Proporção', seg(opts.aspectRatio, [
      ['16:9', '16:9', 'Horizontal'],
      ['9:16', '9:16', 'Vertical'],
      ['1:1', '1:1', 'Quadrado'],
      ['4:5', '4:5', 'Retrato · feed do Instagram']
    ], v => onVideoSettingChange('aspectRatio', v)));
    // Sair num formato diferente do projeto muda o enquadramento de tudo: avisa e deixa voltar com um clique.
    const shapeNote = opts.aspectRatio === projectAspect ? null : h('div', { class: 'exp-shape-note', role: 'status' },
      h('span', {}, `O projeto é ${SHAPE_NAME[projectAspect]} (${projectAspect}) e vai sair ${SHAPE_NAME[opts.aspectRatio]} (${opts.aspectRatio}): o enquadramento muda.`),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => onVideoSettingChange('aspectRatio', projectAspect) }, `Manter ${projectAspect}`));
    const resolutionField = field('Resolução', seg(opts.resolution, [
      ['720p', '720p', `${dims720[0]}×${dims720[1]}`],
      ['1080p', '1080p', `Full HD · ${dims1080[0]}×${dims1080[1]}`],
      ['4k', '4K', `UHD · ${dims4k[0]}×${dims4k[1]}`]
    ], v => onVideoSettingChange('resolution', v)));
    const loudnessLabel = `Normalizar sonoridade (${state.timeline?.settings?.loudnessTarget ?? -14} LUFS)`;
    const sampleRateField = disabled => field('Amostragem', selectEl(opts.audioSampleRate, [
      [48000, '48 kHz'],
      [44100, '44,1 kHz']
    ], v => { opts.audioSampleRate = Number(v); updateEstimateDom(); }, disabled));
    const audioBitrateField = disabled => field('Bitrate', selectEl(opts.audioBitrate, [
      ['128k', '128 kbps'],
      ['192k', '192 kbps (recomendado)'],
      ['256k', '256 kbps'],
      ['320k', '320 kbps']
    ], v => { opts.audioBitrate = v; renderConfig(); }, disabled));

    const formatBlock = kind === 'audio'
      ? h('div', { class: 'exp-block exp-format' },
          field('Formato', seg(opts.format, [
            ['mp3', 'MP3', FORMATS.mp3.hint],
            ['wav', 'WAV', FORMATS.wav.hint]
          ], setFormat)),
          h('div', { class: 'exp-two' },
            opts.format === 'mp3' ? audioBitrateField(false) : null,
            sampleRateField(false)),
          switchRow(loudnessLabel, 'audioNormalize'),
          switchRow('Proteção contra clipping', 'clippingProtection'))
      : kind === 'still'
        ? h('div', { class: 'exp-block exp-format' },
            aspectField,
            shapeNote,
            resolutionField,
            field('Quadro', h('div', { class: 'exp-path-row' },
              h('span', { class: 'exp-still-at' }, `No playhead · ${fmtDur(state.playhead || 0)}`))),
            field('Fundo', seg(opts.format, [
              ['png', 'Do projeto', FORMATS.png.hint],
              ['pngalpha', 'Sem fundo', FORMATS.pngalpha.hint]
            ], setFormat)))
        : kind === 'gif'
          ? h('div', { class: 'exp-block exp-format' }, aspectField, shapeNote)
          : h('div', { class: 'exp-block exp-format' },
              aspectField,
              shapeNote,
              resolutionField,
              field('Quadros por segundo', h('select', { class: 'field', onchange: e => onVideoSettingChange('fps', window.CSTimebase.value(e.target.value)) }, window.CSTimebase.PRESETS.map(r => h('option', { value: r, selected: Math.abs(window.CSTimebase.value(r) - opts.fps) < 0.0001 }, fmtNum(window.CSTimebase.value(r), 3))))),
              field('Qualidade', seg(opts.quality, [
                ['draft', 'Rascunho', 'Arquivo menor'],
                ['standard', 'Padrão'],
                ['high', 'Alta', 'Recomendada'],
                ['max', 'Máxima']
              ], v => onVideoSettingChange('quality', v))),
              field('Codec', seg(opts.format, [
                ['mp4', 'H.264', FORMATS.mp4.hint],
                ['hevc', 'HEVC', FORMATS.hevc.hint],
                ['prores', 'ProRes', FORMATS.prores.hint],
                batch ? null : ['alpha', 'Alfa', FORMATS.alpha.hint]
              ].filter(Boolean), setFormat))
            );

    const encoderSummary = opts.encoder === 'auto' ? 'Encoder automático' : (opts.encoder === 'h264_nvenc' ? 'GPU NVENC' : (opts.format === 'hevc' ? 'CPU x265' : 'CPU x264'));
    const audioSummary = opts.includeAudio ? `Áudio ${isPcmVideo(opts.format) ? 'PCM' : `${parseInt(opts.audioBitrate, 10) || 192} kbps`}` : 'Sem áudio';
    const rangeSummary = batch ? `${picked.length} ${picked.length === 1 ? 'arquivo' : 'arquivos'}` : opts.rangeMode === 'custom' ? 'Intervalo personalizado' : 'Projeto inteiro';
    const advSummary = kind === 'video' ? `${encoderSummary} · ${audioSummary} · ${rangeSummary}` : rangeSummary;

    const advanced = h('details', { class: 'exp-fold', open: advOpen, ontoggle: e => { advOpen = e.target.open; } },
      h('summary', {},
        h('span', { html: CHEVRON_SVG }),
        h('span', { class: 'exp-fold-title' }, kind === 'video' ? 'Configurações avançadas' : 'Trecho'),
        h('span', { class: 'exp-fold-sum' }, advSummary)
      ),
      h('div', { class: 'exp-adv' },
        kind !== 'video' ? null : h('div', { class: 'exp-adv-group' },
          h('div', { class: 'exp-label' }, 'Vídeo'),
          field('Codificador', selectEl(opts.encoder, [
            ['auto', `Automático (${hasNvenc ? 'GPU NVENC' : 'CPU / GPU'})`],
            ['h264_nvenc', nvencText],
            ['libx264', opts.format === 'hevc' ? 'CPU x265 (libx265 compatível)' : 'CPU x264 (libx264 compatível)']
          ], v => { opts.encoder = v; renderConfig(); })),
          field('Bitrate de vídeo (Mbps)', h('input', {
            type: 'number',
            class: 'field',
            min: 1,
            max: 200,
            step: 0.5,
            value: opts.videoBitrateMbps,
            placeholder: `Automático · ~${String(VIDEO_MBPS_EST[opts.resolution]?.[opts.quality] || 5).replace(".", ",")} Mbps`,
            oninput: e => {
              opts.videoBitrateMbps = e.target.value;
              updateEstimateDom();
            }
          }))
        ),
        kind !== 'video' ? null : h('div', { class: 'exp-adv-group' },
          h('div', { class: 'exp-label' }, 'Áudio'),
          switchRow('Incluir áudio', 'includeAudio', { rerender: true }),
          switchRow(loudnessLabel, 'audioNormalize', { disabled: !opts.includeAudio }),
          switchRow('Proteção contra clipping', 'clippingProtection', { disabled: !opts.includeAudio }),
          h('div', { class: 'exp-two' },
            // ProRes leva o áudio sem compressão: bitrate não se aplica
            audioBitrateField(!opts.includeAudio || isPcmVideo(opts.format)),
            sampleRateField(!opts.includeAudio)
          )
        ),
        batch ? null : h('div', { class: 'exp-adv-group exp-adv-wide' },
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
    body.replaceChildren(...[kindBar, batchBlock, kind === 'video' ? presetsBar : null, destBlock, formatBlock, kind === 'still' || (batch && kind !== 'video') ? null : advanced, recentWrapEl].filter(Boolean));
    if (scroller) scroller.scrollTop = keepScroll;

    footer.replaceChildren(
      estimateEl,
      h('span', { class: 'exp-footer-sp' }),
      h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Cancelar'),
      h('button', {
        type: 'button',
        class: 'btn primary exp-cta',
        disabled: batch && !picked.length,
        onclick: () => startExport(),
        html: `${icon('export', 15)} Exportar ${batch ? `${picked.length} ${picked.length === 1 ? 'corte' : 'cortes'}` : KIND_NOUN[kind]}`
      })
    );

    updateEstimateDom();
    updateTargetDom();
    renderRecentSection(recentWrapEl);
    if (!batch) scheduleTargetCheck();
  }

  /* ---------------------------------------------------------------- cada corte em um arquivo */

  async function startCutsExport() {
    const picked = pickedCuts();
    if (!picked.length) return toast('Escolha pelo menos um corte.', true);
    const customMbps = Number(opts.videoBitrateMbps);
    try {
      await whenIdle(); // o servidor mede os cortes na timeline salva: as edições pendentes entram antes
      batchRun = await api('/finishing', { json: {
        tool: 'highlight_clips', action: 'export', projectId: state.projectId,
        sequence: state.sequences?.active || undefined,
        cutIds: picked.length === cutAll.length ? undefined : picked.map(c => c.id),
        outputDir: opts.outputDir || undefined, subfolder: Boolean(opts.outputDir),
        resolution: opts.resolution, quality: opts.quality, encoder: opts.encoder, fileFormat: opts.format,
        render: {
          aspectRatio: opts.aspectRatio, fps: Number(opts.fps), includeAudio: Boolean(opts.includeAudio),
          audioNormalize: Boolean(opts.audioNormalize), clippingProtection: Boolean(opts.clippingProtection),
          audioBitrate: opts.audioBitrate, audioSampleRate: Number(opts.audioSampleRate),
          videoBitrate: (opts.videoBitrateMbps !== '' && Number.isFinite(customMbps) && customMbps > 0) ? `${customMbps}M` : undefined
        }
      } });
      canceling = false;
      renderBatch();
      pollTimer = setTimeout(pollBatch, 600);
    } catch (err) {
      batchRun = null;
      toast(cleanUiErrorMessage(err, 'Não foi possível começar a exportação dos cortes.'), true);
    }
  }

  const CUT_STATUS = { queued: 'Na fila', completed: 'Pronto', failed: 'Falhou', cancelled: 'Cancelado' };

  function renderBatch() {
    if (closed || !batchRun) return;
    const items = batchRun.items || [];
    const running = batchRun.status === 'running';
    const pct = items.length ? Math.round(items.reduce((s, i) => s + (i.status === 'completed' ? 100 : Number(i.progress) || 0), 0) / items.length) : 0;
    const asJob = i => ({ id: i.jobId, outputPath: i.outputPath, projectId: state.projectId });
    const title = running
      ? (canceling ? 'Cancelando…' : `Exportando cortes · ${batchRun.done} de ${batchRun.total}`)
      : batchRun.done === batchRun.total ? `${batchRun.total} ${batchRun.total === 1 ? 'corte exportado' : 'cortes exportados'}` : `${batchRun.done} de ${batchRun.total} cortes exportados`;
    body.replaceChildren(
      h('div', { class: 'exp-progress exp-batch-run' },
        h('div', { class: 'exp-progress-head' },
          h('div', { class: 'exp-progress-titles' },
            h('strong', {}, title),
            h('span', { class: 'exp-batch-dir', title: batchRun.dir }, batchRun.dir)),
          h('div', { class: 'exp-progress-pct' }, String(pct), h('small', {}, '%'))),
        h('div', { class: `progress exp-progress-bar${running && !pct ? ' is-wait' : ''}` }, h('i', { style: { width: `${pct}%` } })),
        h('div', { class: 'exp-cut-jobs' }, items.map(i => h('div', { class: `exp-cut-job is-${i.status}` },
          h('span', { class: 'exp-cut-n' }, String(i.index).padStart(2, '0')),
          h('span', { class: 'exp-cut-name', title: i.error || i.outputPath || i.title }, i.title),
          i.status === 'running'
            ? h('span', { class: 'exp-cut-bar', title: i.step || '' }, h('i', { style: { width: `${Number(i.progress) || 0}%` } }))
            : h('span', { class: 'exp-cut-st', html: i.status === 'completed' ? icon('check', 12) : '' }, CUT_STATUS[i.status] || ''),
          i.status === 'completed' ? h('button', { type: 'button', class: 'ib', title: 'Abrir', onclick: () => openExportedVideo(asJob(i)), html: icon('play', 13) }) : null,
          i.status === 'completed' ? h('button', { type: 'button', class: 'ib', title: 'Mostrar na pasta', onclick: () => revealExport(asJob(i)), html: desktopIcon('folder', 13) }) : null)))));
    const openDir = () => desktopOpenPath({ targetPath: batchRun.dir, reveal: false }).catch(err => toast(cleanUiErrorMessage(err, 'Não foi possível abrir a pasta.'), true));
    footer.replaceChildren(...(running ? [
      h('span', { class: 'exp-footer-note' }, 'Continua se você fechar. Acompanhe em Atividade.'),
      h('span', { class: 'exp-footer-sp' }),
      h('button', { type: 'button', class: 'btn', onclick: modal.close }, 'Continuar editando'),
      h('button', {
        type: 'button', class: 'btn danger', disabled: canceling,
        onclick: async () => {
          canceling = true;
          renderBatch();
          try { batchRun = await api('/finishing', { json: { tool: 'highlight_clips', action: 'export-cancel', projectId: state.projectId, batch: batchRun.batch } }); renderBatch(); }
          catch (err) { canceling = false; toast(cleanUiErrorMessage(err, 'Não foi possível cancelar.'), true); renderBatch(); }
        }
      }, canceling ? 'Cancelando…' : 'Cancelar exportação')
    ] : [
      h('button', { type: 'button', class: 'btn', onclick: openDir, html: `${desktopIcon('folder', 14)} Abrir pasta` }),
      h('span', { class: 'exp-footer-sp' }),
      h('button', { type: 'button', class: 'btn', onclick: () => { batchRun = null; canceling = false; renderConfig(); } }, 'Nova exportação'),
      h('button', { type: 'button', class: 'btn primary', onclick: modal.close }, 'Concluir')
    ]));
  }

  async function pollBatch() {
    if (closed || !batchRun) return;
    try {
      const res = await api('/finishing', { json: { tool: 'highlight_clips', action: 'export-status', projectId: state.projectId, batch: batchRun.batch } });
      if (closed || !batchRun) return;
      batchRun = res;
      renderBatch();
      if (res.status === 'running') pollTimer = setTimeout(pollBatch, 700);
    } catch {
      pollTimer = setTimeout(pollBatch, 1500);
    }
  }

  async function startExport(forceOverwrite = false) {
    if (opts.batch === 'cuts') return startCutsExport();
    flushDebounced();
    const cleanName = outName();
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
      format: opts.format,
      time: kindOf() === 'still' ? Number(state.playhead || 0) : undefined,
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
    const rFps = j.renderFps != null && Number(j.renderFps) > 0 ? `${fmtDecimal(j.renderFps, 1)} fps` : '—';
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
            h('strong', {}, canceling ? 'Cancelando exportação…' : (queued ? 'Na fila de exportação…' : `Exportando ${KIND_NOUN[fmtOf(job.format).kind]}`)),
            h('span', {}, job.step || 'Processando quadros e áudio…')
          ),
          h('div', { class: 'exp-progress-pct' }, String(st.pct), h('small', {}, '%'))
        ),
        h('div', { class: `progress exp-progress-bar${queued ? ' is-wait' : ''}` }, h('i', { style: { width: `${st.pct}%` } })),
        // quadros e velocidade só fazem sentido enquanto o vídeo é composto
        fmtOf(job.format).kind === 'video' || fmtOf(job.format).kind === 'gif'
          ? h('div', { class: 'exp-stats-row' },
              h('div', { class: 'exp-stat' }, h('span', {}, 'Tempo restante'), h('strong', {}, st.eta)),
              h('div', { class: 'exp-stat' }, h('span', {}, 'Decorrido'), h('strong', {}, st.elapsed)),
              h('div', { class: 'exp-stat' }, h('span', {}, 'Quadros'), h('strong', {}, st.framesText)),
              h('div', { class: 'exp-stat' }, h('span', {}, 'Velocidade'), h('strong', {}, st.rFps)))
          : null,
        h('div', { class: 'exp-progress-foot' }, `${outName()} · encoder ${encLabel}`)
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
      const jf = fmtOf(job.format);
      const currentName = job.outputName || splitFullPath(job.outputPath).fileName || `${projectStem}-${opts.resolution}.${jf.ext}`;
      const initialDir = splitFullPath(job.outputPath).dir || opts.outputDir || undefined;
      let destPath = explicitDestPath;
      if (!destPath) {
        destPath = await desktopPickPath({
          mode: 'save',
          title: `Salvar cópia do ${KIND_NOUN[jf.kind]} exportado`,
          initialDir,
          defaultName: currentName,
          filters: [[jf.label, [jf.ext]]]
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
    const jf = fmtOf(job.format);
    const codecName = c => ({ h264: 'H.264', hevc: 'HEVC', prores: 'ProRes 422 HQ', aac: 'AAC', mp3: 'MP3', pcm_s24le: 'PCM 24 bits', gif: 'GIF', png: 'PNG' }[String(c || '').toLowerCase()] || String(c || '').toUpperCase());
    const codecText = jf.kind === 'audio' ? codecName(meta.audioCodec || job.format)
      : job.format === 'alpha' ? `ProRes 4444 · alfa / ${meta.audioCodec ? codecName(meta.audioCodec) : 'Sem áudio'}`
      : jf.kind !== 'video' ? codecName(meta.videoCodec || job.format)
        : `${codecName(meta.videoCodec || 'h264')} / ${meta.audioCodec ? codecName(meta.audioCodec) : 'Sem áudio'}`;
    const encoderUsed = job.encoder || opts.encoder || 'libx264';
    const renderTime = job.renderSeconds != null
      ? `${fmtDecimal(job.renderSeconds, 1)} s`
      : (job.elapsedSeconds != null ? formatClockSeconds(job.elapsedSeconds) : '—');

    const recentSection = h('div', { class: 'exp-recent', hidden: true });
    const startNew = () => { job = null; pendingCopyOverwrite = null; renderConfig(); };
    const fileSrc = apiUrl(`/outputs/file?job=${encodeURIComponent(job.id)}`);
    // prévia do que saiu: player de vídeo, de áudio ou a imagem (GIF anima sozinho)
    const preview = jf.kind === 'audio'
      ? h('div', { class: 'exp-video-wrap is-audio' }, h('span', { class: 'exp-audio-ic', html: icon('audio', 28) }), h('audio', { src: fileSrc, controls: true }))
      : jf.kind === 'video'
        ? h('div', { class: `exp-video-wrap${hh > w ? ' is-tall' : ''}` }, h('video', { src: fileSrc, controls: true }))
        : h('div', { class: `exp-video-wrap${hh > w ? ' is-tall' : ''}` }, h('img', { src: fileSrc, alt: displayName }));
    const facts = jf.kind === 'audio' ? [jf.label, durVal, bytesVal ? fmtBytes(bytesVal) : null]
      : jf.kind === 'still' ? [`${w}×${hh}`, jf.alpha ? 'PNG · alfa' : 'PNG', bytesVal ? fmtBytes(bytesVal) : null]
        : [`${w}×${hh}`, `${fpsVal} fps`, durVal, bytesVal ? fmtBytes(bytesVal) : null];
    const doneTitle = { video: 'Seu vídeo veio à luz', audio: 'Áudio pronto', gif: 'GIF pronto', still: 'Quadro salvo' }[jf.kind];

    body.replaceChildren(
      h('div', { class: 'exp-done' },
        preview,
        h('div', { class: 'exp-done-info' },
          h('div', { class: 'exp-done-head' },
            h('span', { class: 'exp-done-check', html: CHECK_SVG }),
            h('div', {},
              h('strong', { title: 'Exportação concluída' }, doneTitle),
              h('span', { title: displayName }, displayName)
            )
          ),
          h('div', { class: 'exp-done-facts' },
            facts.filter(Boolean).map(t => h('span', {}, t))
          ),
          h('code', { class: 'exp-done-path', title: fullPath }, fullPath),
          h('div', { class: 'exp-actions' },
            h('button', {
              type: 'button',
              class: 'btn primary',
              onclick: () => openExportedVideo(job),
              html: `${icon('play', 14)} Abrir`
            }),
            h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => revealExport(job),
              html: `${desktopIcon('folder', 14)} Mostrar na pasta`
            }),
            jf.kind === 'video' ? h('button', {
              type: 'button',
              class: 'btn',
              onclick: () => openPublishDialog({ jobId: job.id, projectId: state.projectId }),
              html: `${icon('send', 14)} Publicar`
            }) : null,
            jf.kind === 'video' ? h('button', {
              type: 'button',
              class: 'btn',
              title: 'Título, descrição com capítulos, tags e legendas para Instagram e TikTok, prontos para colar',
              onclick: () => import('./publish-copy.js').then(m => m.openPublishCopy()),
              html: `${desktopIcon('copy', 14)} Textos`
            }) : null,
            jf.kind === 'video' ? h('button', {
              type: 'button',
              class: 'btn',
              title: 'O mesmo vídeo em 9:16, 1:1 e 4:5, cada um reenquadrado',
              onclick: () => import('./formats.js').then(m => m.openFormatsDialog({ projectId: state.projectId })),
              html: `${icon('layers', 14)} Outros formatos`
            }) : null,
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
              ...(jf.kind === 'audio' ? [] : [h('span', {}, 'Resolução'), h('span', {}, `${w}×${hh}`)]),
              ...(jf.kind === 'video' || jf.kind === 'gif' ? [h('span', {}, 'Taxa de quadros'), h('span', {}, `${fpsVal} fps`)] : []),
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
