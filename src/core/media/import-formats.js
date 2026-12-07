'use strict';

/**
 * Formatos que quem compra tem e que o editor não lê direto, convertidos uma vez na importação para um formato
 * que o Phanes inteiro trata (navegador, FFmpeg, Python e os filtros por extensão). Antes eram recusados no envio
 * ("Formato de mídia não suportado") e, pelo agente, copiados para o projeto sem aparecer na biblioteca:
 * - foto do iPhone (HEIC/HEIF, padrão desde o iOS 11), AVIF, TIFF e BMP → JPEG ou PNG;
 * - áudio do WhatsApp (.opus), gravador de celular (.amr), Windows (.wma), Mac (.aiff, .caf), Dolby (.ac3) → WAV
 *   (origem sem perda) ou M4A;
 * - filmadora AVCHD (.mts/.m2ts), DVD (.vob/.mpg), celular antigo (.3gp), Windows (.wmv), .flv, .mxf, DV → o mesmo
 *   conteúdo em MP4 (H.264 com AAC ou MP3, progressivo, que o navegador toca) ou MKV (o resto, que ganha proxy),
 *   sem recodificar quando dá.
 * A biblioteca continua mostrando o nome enviado ("IMG_4021.HEIC"); o guardado troca só a extensão.
 */
const fsp = require('node:fs/promises');
const path = require('node:path');

// só a extensão troca: o conteúdo já está num formato que o Phanes lê (o FFmpeg sonda pelo conteúdo)
const RENAME = {
  jfif: 'jpg', jpe: 'jpg', pjpeg: 'jpg', pjp: 'jpg',
  opus: 'ogg', oga: 'ogg', mpga: 'mp3', m4b: 'm4a', m4r: 'm4a',
  qt: 'mov', f4v: 'mp4', divx: 'avi', xvid: 'avi'
};
const IMAGE_EXTS = ['heic', 'heif', 'hif', 'avif', 'tif', 'tiff', 'bmp', 'dib'];
const AUDIO_EXTS = ['wma', 'amr', 'awb', 'aif', 'aiff', 'aifc', 'caf', 'ac3', 'eac3', 'ec3', 'dts', 'mka', '3ga', 'mp2', 'weba', 'spx', 'wv', 'ape', 'tta', 'au', 'snd'];
const VIDEO_EXTS = ['mts', 'm2ts', 'm2t', 'ts', 'mpg', 'mpeg', 'mpe', 'm2v', 'vob', 'mod', 'tod', '3gp', '3g2', 'wmv', 'asf', 'flv', 'mxf', 'ogv', 'dv', 'dif', 'rm', 'rmvb', 'vro'];

const KIND = new Map([
  ...Object.keys(RENAME).map(e => [e, 'rename']),
  ...IMAGE_EXTS.map(e => [e, 'image']),
  ...AUDIO_EXTS.map(e => [e, 'audio']),
  ...VIDEO_EXTS.map(e => [e, 'video'])
]);
/** Toda extensão que a importação aceita além das que o Phanes lê direto. */
const CONVERTIBLE_EXTS = [...KIND.keys()];

const extOf = name => (String(name || '').match(/\.([a-z0-9]{1,8})$/i)?.[1] || '').toLowerCase();

/**
 * O que a importação faz com este nome: null (formato que o Phanes já lê) ou { kind, ext } — kind 'rename' (troca
 * só a extensão, ext já decidida) ou 'image' | 'audio' | 'video' (converte; a extensão final sai da conversão).
 */
function importPlan(name) {
  const ext = extOf(name);
  const kind = KIND.get(ext);
  if (!kind) return null;
  return { kind, from: ext, ext: kind === 'rename' ? RENAME[ext] : null };
}

/** O nome com a extensão trocada ("IMG_4021.HEIC" → "IMG_4021.jpg"). */
const withExt = (name, ext) => `${String(name).replace(/\.[a-z0-9]{1,8}$/i, '')}.${ext}`;

const LOSSLESS_AUDIO = /^(pcm_|alac$|flac$|wmalossless$|wavpack$|ape$|tta$|mlp$|truehd$)/;

async function probeStreams(file) {
  const { runExecutable } = require('../../integrations/tool-locator');
  try {
    const { stdout } = await runExecutable('ffprobe', ['-v', 'error', '-show_entries',
      'format=duration:stream=index,codec_type,codec_name,sample_fmt,bits_per_raw_sample,bits_per_sample,channels,field_order:stream_disposition=attached_pic',
      '-of', 'json', file], { timeout: 60000 });
    const parsed = JSON.parse(stdout);
    const streams = parsed.streams || [];
    return {
      duration: +parsed.format?.duration || 0,
      video: streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic) || null,
      audio: streams.find(s => s.codec_type === 'audio') || null
    };
  } catch { return null; }
}

const pcmFor = a => {
  const bits = Math.max(+a?.bits_per_raw_sample || 0, +a?.bits_per_sample || 0);
  if (/^(flt|dbl)/.test(a?.sample_fmt || '')) return 'pcm_f32le';
  return bits > 16 || /^s32/.test(a?.sample_fmt || '') ? 'pcm_s24le' : 'pcm_s16le';
};

/** Quadro entrelaçado (filmadora 1080i, DVD, DV): field_order tt/bb/tb/bt. */
const interlacedStream = v => /^(tt|bb|tb|bt)$/.test(v?.field_order || '');

/**
 * Tentativas de conversão, da mais fiel à mais garantida: [extensão, argumentos de saída, formato].
 * Vídeo: cópia dos fluxos (segundos, sem perda) → áudio para PCM (o MKV não leva AMR, PCM de Blu-ray/DVD) →
 * vídeo para H.264 de alta qualidade (codec que nem o MKV leva).
 */
function attempts(kind, src, info) {
  if (kind === 'image') {
    // HEIC é foto (JPEG fica do tamanho do original); AVIF, TIFF e BMP podem ter transparência ou 16 bits → PNG
    return /^(heic|heif|hif)$/.test(src) ? [['jpg', ['-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '2', '-update', '1'], 'image2']]
      : [['png', ['-frames:v', '1', '-c:v', 'png', '-update', '1'], 'image2']];
  }
  if (kind === 'audio') {
    const a = info?.audio;
    if (!a) return [];
    const ch = +a.channels || 2;
    const lossless = LOSSLESS_AUDIO.test(a.codec_name || '');
    return lossless
      ? [['wav', ['-map', '0:a:0', '-vn', '-c:a', pcmFor(a)], 'wav']]
      : [['m4a', ['-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', ch > 2 ? '384k' : '256k', '-movflags', '+faststart'], 'ipod']];
  }
  // vídeo
  const v = info?.video, a = info?.audio;
  if (!v) return [];
  const maps = ['-map', '0:v:0', '-map', '0:a?', '-dn', '-sn', '-map_metadata', '0'];
  const pcm = ['-c:a', pcmFor(a)];
  const list = [];
  // H.264 progressivo com AAC/MP3 (ou sem som): MP4, que o navegador toca sem proxy
  if (v.codec_name === 'h264' && !interlacedStream(v) && (!a || /^(aac|mp3)$/.test(a.codec_name || ''))) {
    list.push(['mp4', [...maps, '-c', 'copy', '-movflags', '+faststart'], 'mp4']);
  }
  list.push(['mkv', [...maps, '-c', 'copy'], 'matroska']);
  if (a) list.push(['mkv', [...maps, '-c:v', 'copy', ...pcm], 'matroska']);
  list.push(['mkv', [...maps, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', ...(a ? pcm : [])], 'matroska']);
  return list;
}

/**
 * Converte `src` (nome de origem `name`, que diz o formato) para `dir`, com o nome `targetName` e a extensão nova.
 * Devolve { name, file, tmp, kind, from }: o resultado fica em `tmp` (um .tmp que a limpeza de órfãos apaga se tudo
 * cair no meio) e quem chama dá o nome final `file` depois de conferir; em 'rename' `tmp` é null (o conteúdo é o
 * próprio `src`). null para formato que o Phanes já lê. Falha: Error com code 'MEDIA_CONVERT_FAILED' e uma
 * mensagem para a pessoa.
 */
async function convertForImport(src, name, { dir, targetName, signal } = {}) {
  const plan = importPlan(name);
  if (!plan) return null;
  const { runExecutable } = require('../../integrations/tool-locator');
  const base = targetName || path.basename(name);
  const fail = (detail) => {
    const err = new Error(`Não deu para converter "${path.basename(name)}" para um formato que o editor lê.${detail ? ` ${detail}` : ''}`);
    err.code = 'MEDIA_CONVERT_FAILED';
    err.status = 422;
    return err;
  };
  if (plan.kind === 'rename') {
    const finalName = withExt(base, plan.ext);
    return { name: finalName, file: path.join(dir, finalName), tmp: null, kind: 'rename', from: plan.from };
  }
  const info = plan.kind === 'image' ? null : await probeStreams(src);
  if (plan.kind !== 'image' && !info) throw fail('O arquivo pode estar corrompido ou incompleto.');
  if (plan.kind === 'audio' && !info.audio) throw fail('Não há áudio nele.');
  if (plan.kind === 'video' && !info.video) {
    // .3gp/.wmv/.asf/.mka só com som (gravação de voz do celular): vira áudio
    if (info.audio) return convertForImport(src, withExt(name, 'mka'), { dir, targetName: withExt(base, 'mka'), signal });
    throw fail('Não há vídeo nem áudio nele.');
  }
  let lastErr = '';
  for (const [ext, out, format] of attempts(plan.kind, plan.from, info)) {
    const finalName = withExt(base, ext);
    const file = path.join(dir, finalName);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const pre = plan.kind === 'video' ? ['-fflags', '+genpts'] : [];
    try {
      // a duração gravada sai do próprio FFmpeg (-progress), sem outra sondagem: cada processo do FFmpeg custa ~1 s
      // no Windows com o executável de 228 MB
      let wrote = 0;
      await runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', ...pre, '-i', src, ...out, '-f', format, tmp], {
        timeout: plan.kind === 'video' ? 4 * 60 * 60 * 1000 : 10 * 60 * 1000, signal,
        onStdoutLine: line => { const m = /^out_time_us=(\d+)/.exec(line); if (m) wrote = Math.max(wrote, +m[1] / 1e6); }
      });
      // confere o resultado: remux com tempos quebrados pode sair "pronto" e curto
      const ok = plan.kind === 'image' ? (await fsp.stat(tmp)).size > 0
        : plan.kind === 'audio' ? wrote > 0
          : !info.duration || wrote >= info.duration * 0.9;
      if (!ok) throw new Error(`conversão sem o conteúdo esperado (${wrote.toFixed(2)} s de ${info?.duration || 0})`);
      return { name: finalName, file, tmp, kind: plan.kind, from: plan.from };
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      lastErr = String(err?.stderr || err?.message || err).trim().split(/\r?\n/).pop();
    }
  }
  throw fail(lastErr && /moov|invalid data|header|EBML|end of file/i.test(lastErr) ? 'O arquivo pode estar corrompido ou incompleto.' : '');
}

module.exports = { CONVERTIBLE_EXTS, importPlan, convertForImport, withExt, extOf };
