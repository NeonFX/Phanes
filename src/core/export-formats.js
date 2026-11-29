'use strict';
// Formatos de saída da exportação. O MP4 H.264 é o caminho direto do exportador; os outros saem de uma etapa final:
// - hevc / prores / gif: o exportador grava um MP4 mestre (qualidade máxima) e o FFmpeg converte;
// - mp3 / wav: só a mixagem da timeline, sem compor quadros;
// - png: um único quadro da timeline;
// - alpha / pngalpha: fundo transparente (ProRes 4444 direto dos quadros RGBA, PNG com alfa).

const FORMATS = {
  mp4: { ext: 'mp4', kind: 'video', mime: 'video/mp4', label: 'MP4 · H.264' },
  hevc: { ext: 'mp4', kind: 'video', mime: 'video/mp4', label: 'MP4 · HEVC', transcode: true },
  prores: { ext: 'mov', kind: 'video', mime: 'video/quicktime', label: 'MOV · ProRes 422 HQ', transcode: true },
  // fundo transparente: codificado direto dos quadros RGBA (o mestre H.264 perderia o alfa)
  alpha: { ext: 'mov', kind: 'video', mime: 'video/quicktime', label: 'MOV · ProRes 4444 · transparente', alpha: true },
  gif: { ext: 'gif', kind: 'gif', mime: 'image/gif', label: 'GIF animado', transcode: true },
  mp3: { ext: 'mp3', kind: 'audio', mime: 'audio/mpeg', label: 'MP3' },
  wav: { ext: 'wav', kind: 'audio', mime: 'audio/wav', label: 'WAV' },
  png: { ext: 'png', kind: 'still', mime: 'image/png', label: 'PNG · quadro' },
  pngalpha: { ext: 'png', kind: 'still', mime: 'image/png', label: 'PNG · quadro transparente', alpha: true }
};

const ALL_EXTS = [...new Set(Object.values(FORMATS).map(f => f.ext))];
// arquivo temporário de exportação (".nome.job-x.part.mov", ".nome.job-x.master.part.mp4")
const PART_RE = new RegExp(`\\.part(?:\\.(?:${ALL_EXTS.join('|')}))?$`, 'i');
// saída padrão de um job, quando a pessoa não escolheu o nome ("<projeto>-export-<job>.<ext>")
const DEFAULT_OUTPUT_RE = new RegExp(`-(?:export|preview)-(job-[^.]+)\\.(?:${ALL_EXTS.join('|')})$`, 'i');

function normalizeFormat(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (key === 'h264' || key === 'h.264') return 'mp4';
  if (key === 'h265' || key === 'hevc' || key === 'h.265') return 'hevc';
  if (key === 'mov') return 'prores';
  if (key === 'transparent' || key === 'prores4444' || key === 'mov-alpha') return 'alpha';
  if (key === 'png-alpha') return 'pngalpha';
  return FORMATS[key] ? key : 'mp4';
}

const formatInfo = key => ({ id: normalizeFormat(key), ...FORMATS[normalizeFormat(key)] });

/** Nome de arquivo seguro no Windows com a extensão do formato (troca uma extensão de saída conhecida que já esteja lá). */
function exportFileName(rawName, fallbackName, format) {
  const { ext } = formatInfo(format);
  const strip = s => String(s || '').replace(new RegExp(`\\.(?:${ALL_EXTS.join('|')})$`, 'i'), '');
  const baseFallback = strip(fallbackName || 'video-exportado') || 'video-exportado';
  let base = require('path').basename(String(rawName || '').trim());
  base = strip(base)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[\r\n]/g, '')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 140);
  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) base = baseFallback;
  return `${base}.${ext}`;
}

/** Argumentos do FFmpeg para converter o MP4 mestre no formato final. */
function transcodeArgs(format, input, output, opts = {}) {
  const id = normalizeFormat(format);
  const base = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input];
  if (id === 'hevc') {
    const crf = { draft: '30', standard: '26', high: '22', max: '18' }[opts.quality] || '22';
    const video = opts.encoder === 'hevc_nvenc'
      ? ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(Number(crf) - 1), '-b:v', '0']
      : ['-c:v', 'libx265', '-preset', 'medium', '-crf', crf, '-x265-params', 'log-level=error'];
    // hvc1: a etiqueta que o QuickTime, o iPhone e os navegadores esperam
    return [...base, '-map', '0:v', '-map', '0:a?', ...video, '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'copy', '-movflags', '+faststart', '-f', 'mp4', output];
  }
  if (id === 'prores') {
    return [...base, '-map', '0:v', '-map', '0:a?', '-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'pcm_s24le', '-f', 'mov', output];
  }
  if (id === 'gif') {
    // paleta própria do vídeo (gera e aplica no mesmo grafo) e dithering leve: cores fiéis sem pontilhado pesado
    const fps = Math.max(5, Math.min(30, Number(opts.gifFps) || 15));
    const width = Math.max(160, Math.min(1080, Number(opts.gifWidth) || 640));
    const graph = `[0:v]fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle`;
    return [...base, '-filter_complex', graph, '-an', '-loop', String(opts.loop === false ? -1 : 0), '-f', 'gif', output];
  }
  throw new Error(`Formato sem conversão: ${id}`);
}

/** Codec de áudio da exportação só de áudio. */
function audioCodecArgs(format, opts = {}) {
  const sampleRate = Number(opts.audioSampleRate) === 44100 ? 44100 : 48000;
  if (normalizeFormat(format) === 'wav') return ['-c:a', 'pcm_s24le', '-ar', String(sampleRate)];
  const br = /^(128|160|192|256|320)k$/i.test(String(opts.audioBitrate || '')) ? String(opts.audioBitrate).toLowerCase() : '192k';
  return ['-c:a', 'libmp3lame', '-b:a', br, '-ar', String(sampleRate)];
}

/** Roda a conversão final com progresso (fração de `duration` já escrita) e cancelamento. */
function runTranscode(ffmpegPath, args, duration, onFraction, signal) {
  const { spawn } = require('child_process');
  const { killProcessTree } = require('../integrations/tool-locator');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Exportação cancelada'), { name: 'AbortError' }));
    // -progress no stdout: linhas "out_time_us=…" mesmo com -loglevel error
    const out = args.at(-1);
    const proc = spawn(ffmpegPath, [...args.slice(0, -1), '-progress', 'pipe:1', '-nostats', out], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '', buf = '';
    const abort = () => killProcessTree(proc);
    signal?.addEventListener('abort', abort);
    proc.stdout.on('data', d => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const line of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && duration > 0) onFraction?.(Math.max(0, Math.min(1, Number(m[1]) / 1e6 / duration)));
      }
    });
    proc.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-3000); });
    proc.on('error', e => { signal?.removeEventListener('abort', abort); reject(e); });
    proc.on('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(Object.assign(new Error('Exportação cancelada'), { name: 'AbortError' }));
      code === 0 ? resolve() : reject(new Error(`A conversão final falhou (FFmpeg ${code}): ${err.slice(-700)}`));
    });
  });
}

module.exports = { runTranscode, FORMATS, PART_RE, DEFAULT_OUTPUT_RE, normalizeFormat, formatInfo, exportFileName, transcodeArgs, audioCodecArgs };
