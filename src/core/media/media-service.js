'use strict';
const timebase = require('../../engine/timebase');

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');
const { storage, safeId, cleanFileName, uid, atomicWriteJsonSync, atomicRenameSync, writeFailure, sweepStaleTempFiles } = require('../storage');
const { getToolCapabilities, getToolCapabilitiesAsync, quickToolPath, toolCapabilitiesReady, runExecutable } = require('../../integrations/tool-locator');

const SUPPORTED_EXT_RE = /\.(mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|ogg|aac|flac|png|jpg|jpeg|webp|gif)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|avi|m4v)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|aac|flac)$/i;
const IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|gif)$/i;
// nome de pasta da biblioteca: texto curto, sem barras (pastas não se aninham)
const cleanFolder = v => String(v ?? '').replace(/[\\/\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
const BROWSER_VIDEO_CODECS = ['h264', 'vp8', 'vp9', 'av1'];
// vídeo HDR (HLG do iPhone, PQ): mapeado para SDR BT.709 no proxy, nas miniaturas e na exportação (lib/hdr.js)
const { hdrTransfer, toneMapFilter } = require('../lib/hdr');
/** Intervalo médio (s) entre os tempos de quadros-chave dados; um só quadro-chave em 30 s ⇒ 30. */
function keyframeIntervalOf(times) {
  const t = times.filter(Number.isFinite).sort((a, b) => a - b);
  if (t.length < 2) return t.length === 1 ? 30 : null;
  return Math.round(((t[t.length - 1] - t[0]) / (t.length - 1)) * 1000) / 1000;
}
// Acima deste intervalo entre quadros-chave o preview usa proxy (GOP 15). Gravações de tela e de celular
// costumam usar GOP longo (x264/OBS: 250 quadros ≈ 8 s) e cada seek decodifica desde o quadro-chave anterior:
// medido ~250 ms por seek em 1080p com GOP de 8,3 s contra ~11 ms no proxy (scripts/bench/bench-seek.js).
const PROXY_GOP_SECONDS = 4;
// codificações de proxy simultâneas: duas aproveitam a máquina sem tirar o editor do ar
const PROXY_CONCURRENCY = 2;
/** Vídeos com transparência (VP9 com alfa): sem proxy (o H.264 perderia o alfa) e decodificados com libvpx-vp9. */
const ALPHA_MEDIA_RE = /^(creative|matte)_.*\.webm$|-(sem-fundo|lottie)-[a-f0-9]{8}\.webm$/i;

/**
 * Dimensões da faixa de vídeo como ela aparece. width/height são as de EXIBIÇÃO: o celular em pé grava o quadro
 * deitado (1920×1080) com giro de ±90° nos metadados, e tanto o FFmpeg (decodificação e filtros: crop, scale) quanto
 * o navegador (videoWidth) giram antes de tudo. Quem dimensiona, recorta ou mapeia a mídia trabalha então em pé
 * (1080×1920), igual no preview e na exportação. codedWidth/codedHeight são as gravadas no arquivo e marcam o item
 * do índice como sondado assim. Imagem não troca (o giro do EXIF não é aplicado em lugar nenhum); o SAR (pixel não
 * quadrado) fica registrado, ainda sem esticar.
 */
function geometryOf(vStream, isImage = false) {
  if (!vStream) return { width: null, height: null, codedWidth: null, codedHeight: null, rotation: 0, orient: '', sar: null, colorTransfer: null };
  const cw = vStream.width || null, ch = vStream.height || null;
  const rotation = Number(vStream.side_data_list?.find(s => s.rotation !== undefined)?.rotation ?? vStream.tags?.rotate) || 0;
  const turned = !isImage && Math.abs(rotation) % 180 === 90;
  return {
    width: turned ? ch : cw, height: turned ? cw : ch, codedWidth: cw, codedHeight: ch, rotation,
    orient: isImage ? '' : orientOf(vStream, rotation),
    sar: /^\d+:\d+$/.test(vStream.sample_aspect_ratio || '') && !/^(1:1|0:1)$/.test(vStream.sample_aspect_ratio) ? vStream.sample_aspect_ratio : null,
    // curva de transferência (bt709, arib-std-b67 = HLG, smpte2084 = PQ): HDR é mapeado para SDR (lib/hdr.js)
    colorTransfer: isImage ? null : vStream.color_transfer || null
  };
}

/**
 * O giro (e o espelho) que o próprio FFmpeg aplica ao decodificar (autorotate de fftools/ffmpeg_filter.c), pela matriz
 * de exibição, na direção do transpose_cuda: '' nada, 'clock', 'cclock', 'clock_flip', 'cclock_flip', 'reversal'
 * (meia volta), 'hflip', 'vflip'. null: ângulo fora dos múltiplos de 90° ou giro sem matriz legível. Quadros que ficam
 * na GPU (scale_cuda) não passam pelo autorotate: a exportação e o proxy na GPU giram com isto (frame-exporter, proxy).
 */
function orientOf(vStream, rotation = 0) {
  const sd = vStream?.side_data_list?.find(s => typeof s.displaymatrix === 'string');
  if (!sd) return rotation ? null : '';
  const m = [];
  for (const line of sd.displaymatrix.split(/\r?\n/)) {
    const nums = line.replace(/^\s*[0-9a-f]+:/i, '').trim().split(/\s+/).filter(Boolean).map(Number);
    if (/:/.test(line) && nums.length === 3) m.push(...nums);
  }
  if (m.length !== 9 || m.some(v => !Number.isFinite(v))) return null;
  // av_display_rotation_get + get_rotation (fftools/cmdutils.c)
  const s0 = Math.hypot(m[0], m[3]), s1 = Math.hypot(m[1], m[4]);
  if (!s0 || !s1) return null;
  let theta = -Math.round(-Math.atan2(m[1] / s1, m[0] / s0) * 180 / Math.PI);
  theta -= 360 * Math.floor(theta / 360 + 0.9 / 360);
  if (Math.abs(theta - 90) < 1) return m[3] > 0 ? 'cclock_flip' : 'clock';
  if (Math.abs(theta - 180) < 1) return { hv: 'reversal', h: 'hflip', v: 'vflip', '': '' }[(m[0] < 0 ? 'h' : '') + (m[4] < 0 ? 'v' : '')];
  if (Math.abs(theta - 270) < 1) return m[3] < 0 ? 'clock_flip' : 'cclock';
  if (Math.abs(theta) > 1) return null;
  return m[4] < 0 ? 'vflip' : '';
}

// acima disto (pixels do arquivo; 1080p não passa) a exportação decodifica na GPU quando ela existe
const GPU_DECODE_MIN_PIXELS = 1920 * 1088;
const GPU_CODECS = /^(h264|hevc|av1|vp9)$/;
// o que o NVDEC lê (H.264 só 8 bits 4:2:0); formato desconhecido (item antigo do índice) tenta e recua se falhar
const GPU_PIXFMTS = { h264: /^(yuvj?420p|nv12)$/, other: /^(yuvj?420p|nv12|yuv420p10le|p010le)$/ };
/** A GPU (NVDEC) decodifica esta mídia? Codec, formato dos quadros e tamanho. Quem usa recua para o software se falhar. */
function gpuDecodable(info) {
  if (!info || !info.video || info.isImage || ALPHA_MEDIA_RE.test(info.name || '')) return false;
  const codec = String(info.videoCodec || ''), cw = Number(info.codedWidth) || 0, ch = Number(info.codedHeight) || 0;
  if (!GPU_CODECS.test(codec) || !(cw > 0 && ch > 0) || cw > 8192 || ch > 8192 || (codec === 'h264' && (cw > 4096 || ch > 4096))) return false;
  return !info.pixFmt || GPU_PIXFMTS[codec === 'h264' ? 'h264' : 'other'].test(info.pixFmt);
}

/**
 * Como o proxy decodifica: { mode: 'cuda', orient } (a GPU decodifica, reduz e gira; só o quadro de 720p desce para a
 * CPU), { mode: 'cuda-dl' } (a GPU só decodifica: giro sem orientação sondada) ou null (software). Também na mídia leve
 * que pede proxy (GOP longo, faixa completa): o proxy decodifica o arquivo inteiro, a partida do CUDA (~0,2 s) não pesa.
 * CREATIVE_STUDIO_PROXY_GPU=0 desliga.
 */
function proxyGpuPlan(info) {
  if (process.env.CREATIVE_STUDIO_PROXY_GPU === '0' || process.env.CREATIVE_STUDIO_HWDEC === '0') return null;
  if (!getToolCapabilities().ffmpeg?.hwaccel?.cuda && process.env.CREATIVE_STUDIO_PROXY_GPU !== 'cuda') return null;
  if (!gpuDecodable(info) || !(info.width > 0 && info.height > 0) || info.sar) return null;
  if (hdrTransfer(info)) return { mode: 'cuda-dl', orient: '' };
  return typeof info.orient === 'string' ? { mode: 'cuda', orient: info.orient } : { mode: 'cuda-dl', orient: '' };
}

/**
 * Argumentos do FFmpeg do proxy: altura até 720 na orientação de exibição (em pé nos pixels, sem giro nos metadados),
 * H.264 GOP 15, BT.709 em faixa limitada com tags explícitas (o navegador e o FFmpeg leem as mesmas cores). Com a GPU
 * ('cuda') a medida é a mesma do scale=-2:'min(720,ih)' do software, reduzida pelo Lanczos do scale_cuda (mais perto
 * da redução ideal que o bicúbico do software: 43 contra 42 dB num 4K60 de celular) e girada no quadro pequeno; a
 * conversão de cor e o libx264 são os mesmos. Num 4K60 HEVC de 30 s: 16 s → ~6 s (o NVDEC é o limite). O NVENC não
 * entra: com o NVDEC no limite não ganhava tempo, e o arquivo saía 3× maior na qualidade equivalente.
 */
function proxyArgs(filePath, tmp, info, gpu) {
  const head = ['-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-y'];
  const tail = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-g', '15', '-pix_fmt', 'yuv420p',
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp];
  const tone = toneMapFilter(info);
  const swVf = tone ? `scale=-2:'min(720,ih)',${tone}` : "scale=-2:'min(720,ih)':out_range=tv:out_color_matrix=bt709,format=yuv420p";
  if (!gpu) return [...head, '-i', filePath, '-vf', swVf, ...tail];
  if (gpu.mode !== 'cuda') return [...head, '-hwaccel', 'cuda', '-i', filePath, '-vf', swVf, ...tail];
  const h = Math.min(720, info.height), w = Math.max(2, Math.round((h * info.width) / (info.height * 2)) * 2);
  const turned = /^c?clock/.test(gpu.orient);
  return [...head, '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-extra_hw_frames', '4', '-i', filePath,
    '-vf', `scale_cuda=${turned ? h : w}:${turned ? w : h}:interp_algo=lanczos:format=nv12${gpu.orient ? `,transpose_cuda=dir=${gpu.orient}` : ''},hwdownload,format=nv12,scale=out_range=tv:out_color_matrix=bt709,format=yuv420p`,
    ...tail];
}
/**
 * Item do índice sondado antes de algo que a geometria passou a ter: sem codedWidth (dimensões de exibição) ou, na
 * mídia pesada que a exportação decodifica na GPU, sem orient (o giro que os quadros na GPU recebem à parte).
 */
function staleGeometry(e) {
  if (!e || !e.video || e.isImage) return false;
  if (e.codedWidth === undefined) return true;
  if (e.colorTransfer === undefined && /(10|12)(le|be)$|^p01[026]/.test(e.pixFmt || '')) return true;
  return e.orient === undefined && (Number(e.codedWidth) || 0) * (Number(e.codedHeight) || 0) > GPU_DECODE_MIN_PIXELS;
}

// memória de um FFmpeg da filmstrip: ~17 bytes por pixel do arquivo em cada entrada (-threads 2; medido: 20 entradas
// de 4K HEVC = 2,8 GB) mais ~10 MB fixos; o lote cabe em ~1,5 GB
const FILMSTRIP_MEMORY_BUDGET = 1500 * 1024 * 1024;
// quanto a filmstrip espera pelo proxy na GPU antes de ir ao original (um 4K60 de 60 s leva ~12 s)
const FILMSTRIP_PROXY_WAIT_MS = 45 * 1000;
function filmstripInputBytes(info) {
  const px = (Number(info?.codedWidth || info?.width) || 1920) * (Number(info?.codedHeight || info?.height) || 1080);
  return px * 17 + 10 * 1024 * 1024;
}

/**
 * Gera a tira: um quadro por instante, reduzido e recortado para tileW×tileH, lado a lado num JPG. Com `batch` ≥
 * instantes é um FFmpeg só (como sempre foi). Com menos, cada lote de `batch` entradas grava um pedaço cru yuv420p em
 * faixa completa (a mesma escala de cor que o mjpeg negocia num FFmpeg só) e o último FFmpeg cola os pedaços: o JPG
 * sai com os mesmos bytes, com no máximo `batch` decodificadores abertos de cada vez.
 * Cada entrada entrega só o primeiro quadro no instante pedido (trim + setpts=0). Sem isso o hstack alinhava as entradas
 * pelo tempo e, conforme as vizinhas, tomava o quadro seguinte (1/60 s depois) de algumas: a tira dependia do grupo.
 */
async function renderFilmstrip({ source, times, tileW, tileH, batch, out, scratch, toneInfo = null }) {
  const head = ['-hide_banner', '-loglevel', 'error', '-y'];
  const tone = full => toneMapFilter(toneInfo, { range: full ? 'pc' : 'tv' });
  const tile = (i, full) => `[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${tileW}:${tileH}:force_original_aspect_ratio=increase${full && !tone(full) ? ':out_range=pc' : ''},crop=${tileW}:${tileH}${tone(full) ? `,${tone(full)}` : ''},setsar=1[t${i}]`;
  const stack = (n, tag) => (n > 1 ? `${Array.from({ length: n }, (_, i) => `[${tag}${i}]`).join('')}hstack=inputs=${n}[out]` : `[${tag}0]null[out]`);
  const inputs = list => list.flatMap(t => ['-threads', '2', '-ss', t, '-i', source]);
  if (batch >= times.length) {
    const filters = [...times.map((_, i) => tile(i, false)), stack(times.length, 't')];
    await runExecutable('ffmpeg', [...head, ...inputs(times), '-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '6', out], { timeout: 120000 });
    return;
  }
  const pieces = [];
  try {
    for (let b = 0; b < times.length; b += batch) {
      const part = times.slice(b, b + batch);
      const file = `${scratch}.strip.${b}.yuv`;
      pieces.push({ file, width: part.length * tileW });
      const filters = [...part.map((_, i) => tile(i, true)), stack(part.length, 't')];
      await runExecutable('ffmpeg', [...head, ...inputs(part), '-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', file], { timeout: 120000 });
    }
    const args = pieces.flatMap(p => ['-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-color_range', 'pc', '-colorspace', 'bt709', '-s', `${p.width}x${tileH}`, '-i', p.file]);
    const filters = [...pieces.map((_, i) => `[${i}:v]setsar=1[p${i}]`), stack(pieces.length, 'p')];
    await runExecutable('ffmpeg', [...head, ...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '6', out], { timeout: 120000 });
  } finally {
    for (const p of pieces) fs.rmSync(p.file, { force: true });
  }
}

const FULL_HASH_THRESHOLD_BYTES = 64 * 1024 * 1024; // 64 MB

function computeQuickFingerprintSync(filePath) {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  if (size <= FULL_HASH_THRESHOLD_BYTES) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, size)));
      let offset = 0;
      while (offset < size) {
        const read = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
        if (read <= 0) break;
        hash.update(buf.subarray(0, read));
        offset += read;
      }
      const hex = hash.digest('hex');
      return { sha256: hex, fingerprint: `sha256:${hex}`, bytes: size };
    } finally {
      fs.closeSync(fd);
    }
  }

  const chunk = 4 * 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const sizeBuf = Buffer.allocUnsafe(8);
    sizeBuf.writeBigUInt64LE(BigInt(size));
    hash.update(sizeBuf);
    const buf = Buffer.allocUnsafe(chunk);
    const positions = [0, Math.floor((size - chunk) / 2), Math.max(0, size - chunk)];
    for (const pos of positions) {
      const read = fs.readSync(fd, buf, 0, chunk, pos);
      if (read > 0) hash.update(buf.subarray(0, read));
    }
    return { sha256: null, fingerprint: `sha256p:${hash.digest('hex')}`, bytes: size };
  } finally {
    fs.closeSync(fd);
  }
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

class MediaService {
  resolveMediaFile(projectId, mediaName) {
    const paths = storage.projectPaths(projectId);
    const clean = path.basename(String(mediaName || ''));
    if (!clean || clean !== mediaName || clean.includes('..')) {
      throw new Error(`Nome de arquivo inválido: ${mediaName}`);
    }
    const rawCandidate = path.join(paths.raw, clean);
    if (fs.existsSync(rawCandidate)) return rawCandidate;
    const legacyCandidate = path.join(paths.legacyMedia, clean);
    if (fs.existsSync(legacyCandidate)) return legacyCandidate;
    throw new Error(`Arquivo de mídia "${clean}" não encontrado no projeto "${projectId}"`);
  }

  getIndexFilePath(projectId) {
    const paths = storage.projectPaths(projectId);
    return path.join(paths.analysis, 'media-index.json');
  }

  loadIndex(projectId) {
    const file = this.getIndexFilePath(projectId);
    if (!fs.existsSync(file)) return {};
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return {};
    }
  }

  saveIndex(projectId, indexObj) {
    const file = this.getIndexFilePath(projectId);
    atomicWriteJsonSync(file, indexObj);
  }

  /**
   * Impressão digital do conteúdo de uma mídia do projeto.
   * Barata por padrão (reaproveita o índice quando tamanho e data não mudaram); strong=true relê o arquivo
   * sempre — para operações que exigem integridade (attach/refresh/resync), já que copiar um arquivo por cima
   * pode preservar tamanho e data. Detectar conteúdo novo dispara a invalidação seletiva dessa mídia.
   */
  fingerprintOf(projectId, mediaName, { strong = false } = {}) {
    const file = this.resolveMediaFile(projectId, mediaName);
    const st = fs.statSync(file);
    const index = this.loadIndex(projectId);
    const e = index[mediaName];
    if (!strong && e?.fingerprint && e.bytes === st.size && e.mtimeMs === st.mtimeMs) return e.fingerprint;
    const fp = computeQuickFingerprintSync(file);
    if (e?.fingerprint && e.fingerprint !== fp.fingerprint) {
      this.noteContentChange(projectId, mediaName, e.fingerprint, fp.fingerprint);
      Object.assign(e, { bytes: -1, fingerprint: fp.fingerprint, sha256: fp.sha256 }); // força nova sondagem (duração, codec) na próxima listagem
      this.saveIndex(projectId, index);
    }
    return fp.fingerprint;
  }

  /**
   * Conteúdo novo sob o mesmo nome: invalida só o que deriva dessa mídia (proxy, miniaturas, forma de onda,
   * silêncios/cenas) e marca análise/transcrição como desatualizadas. Transcrições corrigidas à mão não são
   * apagadas — ficam marcadas até nova análise. Projeto, outras mídias e composições independentes ficam intactos.
   */
  noteContentChange(projectId, mediaName, from, to) {
    const paths = storage.projectPaths(projectId), base = path.basename(mediaName);
    const derived = [this.proxyPath(projectId, mediaName), path.join(paths.proxies, `${mediaName}.waveform.json`), path.join(paths.analysis, `${mediaName}.silences.json`), path.join(paths.analysis, `${mediaName}.scenes.json`)];
    // Word timestamps are acoustic evidence from the previous bytes. Keep manual
    // transcript corrections, but never let automatic Whisper caches survive a
    // regenerated narration or another in-place media replacement.
    try { for (const name of fs.readdirSync(paths.analysis)) if (name.startsWith(`${base}.whisper.`) && name.endsWith('.json')) derived.push(path.join(paths.analysis, name)); } catch {}
    try { const td = path.join(paths.proxies, 'thumbs'); for (const f of fs.readdirSync(td)) if (f === `${base}.jpg` || f.startsWith(`${base}.strip.`)) derived.push(path.join(td, f)); } catch {}
    const removed = [];
    for (const f of derived) { try { if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); removed.push(path.basename(f)); } } catch {} }
    const flagged = [];
    try { // análise de mídia: força a conferência do hash na próxima consulta (o MI decide se está desatualizada)
      const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
      const rec = mi.loadRecord(projectId, mediaName);
      if (rec?.fingerprint) { rec.fingerprint.mtimeMs = -1; rec.fingerprint.hash = `changed-${to}`; mi.saveRecord(projectId, rec); flagged.push('analysis'); }
    } catch {}
    if (fs.existsSync(path.join(paths.analysis, `${mediaName}.transcript.json`))) flagged.push('transcript');
    const logFile = path.join(paths.analysis, 'media-changes.json');
    let log = []; try { log = JSON.parse(fs.readFileSync(logFile, 'utf8')); } catch {}
    log.unshift({ mediaName, from, to, at: new Date().toISOString(), removed, flagged });
    atomicWriteJsonSync(logFile, log.slice(0, 200));
    return { removed, flagged };
  }

  /** Últimas trocas de conteúdo detectadas (para a interface e o MCP). */
  mediaChanges(projectId) {
    try { return JSON.parse(fs.readFileSync(path.join(storage.projectPaths(projectId).analysis, 'media-changes.json'), 'utf8')); } catch { return []; }
  }

  /** name: o nome final do arquivo, quando filePath é um .tmp de envio (a extensão diz se é imagem, vídeo ou áudio) */
  async probeFile(filePath, { name } = {}) {
    const ref = name || filePath;
    // o ffprobe sai do caminho (só olhando arquivos), sem esperar a descoberta inteira, que na partida ainda roda na
    // worker (~8 s numa instalação nova, mais com a máquina ocupada); sem achá-lo assim, espera a descoberta
    const hasProbe = Boolean(quickToolPath('ffprobe'))
      || (await getToolCapabilitiesAsync().catch(() => getToolCapabilities())).ffprobe.available;
    if (!hasProbe) {
      // sem ffprobe: palpite pela extensão (unprobed), ninguém deve recusar o arquivo por isso
      return { duration: 0, video: VIDEO_EXT_RE.test(ref), audio: AUDIO_EXT_RE.test(ref), width: null, height: null, fps: 30, unprobed: true };
    }
    try {
      const { stdout } = await runExecutable(
        'ffprobe',
        ['-v', 'error', '-read_intervals', '%+30', '-show_entries', 'format=duration,bit_rate:stream=index,codec_type,codec_name,pix_fmt,color_range,color_transfer,width,height,sample_aspect_ratio,r_frame_rate,avg_frame_rate,time_base,sample_rate,channels:stream_tags=rotate:stream_side_data=rotation,displaymatrix:packet=stream_index,pts_time,flags', '-of', 'json', filePath],
        { timeout: 25000 }
      );
      const parsed = JSON.parse(stdout);
      const streams = parsed.streams || [];
      const vStream = streams.find(s => s.codec_type === 'video');
      const aStream = streams.find(s => s.codec_type === 'audio');

      let fpsRate = timebase.rate(30);
      try { fpsRate = timebase.rate(vStream?.avg_frame_rate !== '0/0' && vStream?.avg_frame_rate || vStream?.r_frame_rate || 30); } catch {}
      const fps = timebase.value(fpsRate);
      // quadros-chave nos primeiros 30 s, na mesma chamada (abrir o ffprobe custa ~1 s no Windows)
      const keyframeInterval = vStream && !IMAGE_EXT_RE.test(ref) ? keyframeIntervalOf((parsed.packets || []).filter(pk => pk.stream_index === vStream.index && String(pk.flags || '').includes('K')).map(pk => +pk.pts_time)) : null;

      return {
        ...geometryOf(vStream, IMAGE_EXT_RE.test(ref)),
        keyframeInterval,
        duration: Math.round((+parsed.format?.duration || 0) * 1000) / 1000,
        bitRate: +parsed.format?.bit_rate || null,
        video: Boolean(vStream),
        audio: Boolean(aStream),
        videoCodec: vStream?.codec_name || null,
        // formato dos quadros (yuv420p, yuv420p10le, yuv422p...): a decodificação na GPU só pega o que o NVDEC lê
        pixFmt: vStream && !IMAGE_EXT_RE.test(ref) ? vStream.pix_fmt || null : null,
        // faixa completa (yuvj*/pc): navegadores leem como faixa limitada e escurecem o preview
        fullRange: vStream ? (vStream.color_range === 'pc' || /^yuvj/.test(vStream.pix_fmt || '')) : false,
        audioCodec: aStream?.codec_name || null,
        fps, fpsRate, sourceTimebase: vStream?.time_base || null, nominalFrameRate: vStream?.r_frame_rate || null,
        sampleRate: aStream?.sample_rate ? +aStream.sample_rate : null,
        channels: aStream?.channels ? +aStream.channels : null
      };
    } catch {
      // o ffprobe existe e não leu o arquivo (corrompido, cópia interrompida, extensão trocada)
      return { duration: 0, video: VIDEO_EXT_RE.test(ref), audio: AUDIO_EXT_RE.test(ref), width: null, height: null, fps: 30, unreadable: true };
    }
  }

  async importLocalMedia(projectId, sourcePath, options = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`Projeto inválido: ${projectId}`);
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new Error(`Arquivo de origem não encontrado: ${sourcePath}`);
    }
    const paths = storage.projectPaths(id);
    // Lottie (.json/.lottie): a animação é desenhada e entra como vídeo com transparência (lottie-import.js)
    const lottie = require('./lottie-import');
    let lottieInfo = null;
    if (lottie.LOTTIE_RE.test(sourcePath)) {
      const name = cleanFileName(lottie.lottieName(sourcePath, options.targetName || path.basename(sourcePath)));
      const out = path.join(paths.raw, name);
      lottieInfo = fs.existsSync(out) && fs.statSync(out).size > 0 ? { cached: true } : await lottie.renderLottie(sourcePath, out, { onProgress: options.onProgress });
      options = { ...options, targetName: name };
      sourcePath = out;
    }
    // nome da pessoa guardado curto (80; a biblioteca mostra o original), como no envio
    let targetName = options.targetName ? cleanFileName(options.targetName) : cleanFileName(path.basename(sourcePath), 'arquivo', 80);
    // Arquivo da pessoa (sem targetName): outro arquivo com o mesmo nome já no projeto (C0001.MP4 de duas câmeras
    // Sony) era sobrescrito, e os clipes da primeira câmera passavam a mostrar a segunda → ganha nome próprio e a
    // biblioteca mostra a pasta de origem. O mesmo arquivo importado de novo continua com o nome que já tinha.
    // formato que o editor não lê direto (HEIC do iPhone, .opus do WhatsApp, .mts de filmadora, .wmv…): convertido uma
    // vez, como no envio (import-formats.js). Formato que nem a conversão aceita era copiado e sumia da biblioteca
    // (ela só lista os formatos lidos) → recusado com o motivo.
    const formats = require('./import-formats');
    const plan = lottieInfo ? null : formats.importPlan(options.targetName || path.basename(sourcePath));
    if (!options.targetName && !lottieInfo && !plan && !SUPPORTED_EXT_RE.test(path.basename(sourcePath))) {
      const err = new Error(`Formato não suportado: "${path.basename(sourcePath)}". O editor lê vídeo (MP4, MOV, MKV, MTS, WMV…), áudio (MP3, WAV, M4A, OPUS…) e imagem (JPG, PNG, HEIC, WebP…).`);
      err.code = 'UNSUPPORTED_MEDIA';
      err.status = 415;
      throw err;
    }
    let collided = false, same = null;
    if (!options.targetName && !lottieInfo) {
      const resolved = path.resolve(sourcePath).toLowerCase();
      const own = path.resolve(path.join(paths.raw, targetName)).toLowerCase();
      same = Object.values(this.loadIndex(id)).find(e => e?.originalPath && e.name && path.resolve(e.originalPath).toLowerCase() === resolved && fs.existsSync(path.join(paths.raw, e.name))) || null;
      if (same) targetName = same.name;
      else if (!plan && resolved !== own && fs.existsSync(path.join(paths.raw, targetName))) { targetName = `${uid('m')}_${targetName}`; collided = true; }
    }
    // o mesmo arquivo importado de novo, já convertido antes: fica o que está no projeto
    const reuse = Boolean(plan && same);
    let convertedTmp = null;
    if (plan && !reuse) {
      const made = await formats.convertForImport(sourcePath, targetName, { dir: paths.raw, targetName, signal: options.signal });
      targetName = made.name;
      if (!options.targetName && fs.existsSync(path.join(paths.raw, targetName))) { targetName = `${uid('m')}_${targetName}`; collided = true; }
      convertedTmp = made.tmp; // null em 'rename': o original é copiado com a extensão nova
    }
    const destPath = path.join(paths.raw, targetName);
    if (convertedTmp) {
      try { atomicRenameSync(convertedTmp, destPath); } catch (err) {
        try { fs.unlinkSync(convertedTmp); } catch {}
        throw writeFailure(err, destPath, { subject: 'a mídia não foi importada', retry: 'importe de novo' });
      }
    } else if (!reuse && path.resolve(sourcePath) !== path.resolve(destPath)) {
      // copia com outro nome e só então troca: uma queda no meio da cópia não deixa meia mídia na biblioteca.
      // Cópia assíncrona: a síncrona parava o servidor (e a interface) enquanto copiava um vídeo de vários GB.
      const partPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fsp.copyFile(sourcePath, partPath);
        atomicRenameSync(partPath, destPath);
      } catch (err) {
        try { fs.unlinkSync(partPath); } catch {}
        throw writeFailure(err, destPath, { subject: 'a mídia não foi importada', retry: 'importe de novo' });
      }
    }
    const list = await this.listMedia(id);
    const index = this.loadIndex(id);
    // arquivo da pessoa importado pelo caminho (agente, MCP): a biblioteca mostra o nome dele, com acento e espaço
    const folder = path.basename(path.dirname(path.resolve(sourcePath)));
    const uploadName = same ? same.uploadName || null
      : !options.targetName && !lottieInfo && path.basename(sourcePath) !== targetName
        ? `${path.basename(sourcePath)}${collided && folder ? ` (${folder})` : ''}`.slice(0, 160)
        : null;
    if (index[targetName]) {
      index[targetName].originalPath = path.resolve(sourcePath);
      if (uploadName) Object.assign(index[targetName], { uploadName, displayName: uploadName });
      this.saveIndex(id, index);
    }
    const found = list.find(m => m.name === targetName);
    if (found && uploadName) found.displayName = uploadName;
    // mesmo critério do upload pela interface: mídia que precisa de proxy já começa a gerá-lo em segundo
    // plano (importações por agente/MCP antes nunca geravam e o usuário editava sobre o original)
    let proxy = found?.proxy || null;
    if (options.proxy !== false && found?.video && this.needsProxy(this.lookupMediaSync(id, targetName))) {
      try { proxy = this.ensureProxy(id, targetName)?.status || proxy; } catch {}
    }
    return {
      ok: true,
      ...(lottieInfo ? { lottie: lottieInfo } : {}),
      media: {
        ...(found || { name: targetName }),
        ...(proxy ? { proxy } : {}),
        originalPath: path.resolve(sourcePath),
        id: targetName,
        mediaName: targetName,
        filePath: destPath
      }
    };
  }

  /**
   * Organização da biblioteca: pasta e favorito por mídia, guardados no índice (sobrevivem à nova sondagem).
   * patch: { folder?: string|null, starred?: boolean }. Pastas existem enquanto alguma mídia está nelas.
   */
  organizeMedia(projectId, names, patch = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`Projeto inválido: ${projectId}`);
    const index = this.loadIndex(id);
    const list = (Array.isArray(names) ? names : [names]).map(String);
    const folder = patch.folder === undefined ? undefined : cleanFolder(patch.folder);
    let changed = 0;
    for (const n of list) {
      const e = index[n];
      if (!e) continue;
      if (folder !== undefined) { if (folder) e.folder = folder; else delete e.folder; }
      if (patch.starred !== undefined) { if (patch.starred) e.starred = true; else delete e.starred; }
      changed++;
    }
    if (changed) this.saveIndex(id, index);
    return { ok: true, changed, folders: this.mediaFolders(id) };
  }

  /** Renomeia uma pasta (to vazio desfaz a pasta: as mídias voltam para a raiz). */
  renameMediaFolder(projectId, from, to) {
    const id = safeId(projectId);
    if (!id) throw new Error(`Projeto inválido: ${projectId}`);
    const src = cleanFolder(from), dst = cleanFolder(to);
    if (!src) throw new Error('Pasta inválida');
    const index = this.loadIndex(id);
    let changed = 0;
    for (const e of Object.values(index)) {
      if (e?.folder !== src) continue;
      if (dst) e.folder = dst; else delete e.folder;
      changed++;
    }
    if (changed) this.saveIndex(id, index);
    return { ok: true, changed, folders: this.mediaFolders(id) };
  }

  mediaFolders(projectId) {
    const counts = {};
    for (const e of Object.values(this.loadIndex(projectId))) if (e?.folder) counts[e.folder] = (counts[e.folder] || 0) + 1;
    return Object.entries(counts).sort((a, b) => a[0].localeCompare(b[0], 'pt-BR', { numeric: true })).map(([name, count]) => ({ name, count }));
  }

  /** known: { [nome]: resultado de probeFile } já lido por quem acabou de gravar o arquivo (o envio lê o .tmp): um FFprobe a menos */
  async listMedia(projectId, { known = null } = {}) {
    const id = safeId(projectId);
    if (!id) throw new Error(`Projeto inválido: ${projectId}`);
    const paths = storage.projectPaths(id);
    const index = this.loadIndex(id);
    let dirtyIndex = false;

    const dirsToScan = [paths.raw];
    if (fs.existsSync(paths.legacyMedia)) dirsToScan.push(paths.legacyMedia);
    // envio ou cópia que uma queda interrompeu (arquivo .tmp ao lado das mídias): some na primeira leitura do projeto
    sweepStaleTempFiles(paths.raw);

    const seen = new Set();
    const items = [];
    // a análise grava a fala em <mídia>.whisper.<modelo>.<idioma>.json; o antigo <mídia>.transcript.json quase não
    // existe mais, e só olhar para ele fazia toda mídia transcrita aparecer como "sem transcrição"
    let analysisNames = null;
    const hasWhisper = name => {
      if (!analysisNames) { try { analysisNames = fs.readdirSync(paths.analysis); } catch { analysisNames = []; } }
      return analysisNames.some(f => f.startsWith(`${name}.whisper.`) && f.endsWith('.json'));
    };

    for (const dir of dirsToScan) {
      let names = [];
      try {
        names = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (seen.has(name) || !SUPPORTED_EXT_RE.test(name)) continue;
        const fullPath = path.join(dir, name);
        let stat;
        try {
          stat = await fsp.stat(fullPath);
          if (!stat.isFile()) continue;
        } catch {
          continue;
        }
        seen.add(name);

        let cached = index[name];
        if (!cached || cached.bytes !== stat.size || cached.mtimeMs !== stat.mtimeMs || (cached.video && !cached.fpsRate)) {
          const given = !cached && known?.[name];
          const probed = given && !given.unreadable && !given.unprobed ? given : await this.probeFile(fullPath);
          const isImage = IMAGE_EXT_RE.test(name);
          let fp = { sha256: null, fingerprint: null };
          try {
            fp = computeQuickFingerprintSync(fullPath);
          } catch {}
          // mesmo nome, conteúdo diferente (arquivo substituído no lugar): invalidação seletiva
          if (cached?.fingerprint && fp.fingerprint && cached.fingerprint !== fp.fingerprint) {
            try { this.noteContentChange(id, name, cached.fingerprint, fp.fingerprint); } catch {}
            cached = { ...cached, contentChangedAt: new Date().toISOString(), contentVersion: (cached.contentVersion || 1) + 1 };
          }
          cached = {
            ...(cached || {}),
            name,
            // o nome com que a pessoa enviou ("Gravação da reunião.mp4"; o guardado é ASCII) vale primeiro
            displayName: given?.uploadName || cached?.uploadName || ((cached?.origin === 'recorded-voiceover' || cached?.stock || cached?.stemOf || cached?.cutoutOf) && cached.displayName
              ? cached.displayName
              // só o prefixo do envio: um segundo corte de "hex_" fazia "20241207_153012.mp4" (Samsung) virar "153012.mp4"
              : name.replace(/^(m|seg|vo)-[a-f0-9]{12}_/i, '')),
            bytes: stat.size,
            mtimeMs: stat.mtimeMs,
            sha256: fp.sha256,
            fingerprint: fp.fingerprint,
            missing: false,
            ...probed,
            isImage,
            video: isImage ? false : probed.video,
            audio: isImage ? false : probed.audio,
            duration: isImage ? 0 : probed.duration,
            kind: isImage ? 'image' : probed.video ? 'video' : 'audio'
          };
          index[name] = cached;
          dirtyIndex = true;
        } else if (!cached.fingerprint) {
          try {
            const fp = computeQuickFingerprintSync(fullPath);
            cached.sha256 = fp.sha256;
            cached.fingerprint = fp.fingerprint;
            dirtyIndex = true;
          } catch {}
        }
        // nome gravado pela regra antiga ("153012.mp4" para "20241207_153012.mp4"): refeito só quando é exatamente o
        // que ela gerava, então nomes próprios (narração gravada, banco, stems) não mudam
        const plainName = name.replace(/^(m|seg|vo)-[a-f0-9]{12}_/i, '');
        if (!cached.uploadName && cached.displayName !== plainName && cached.displayName === plainName.replace(/^[a-f0-9-]{6,18}_/i, '')) { cached.displayName = plainName; dirtyIndex = true; }
        // sondado antes das dimensões de exibição (celular em pé ficava deitado): só a geometria, uma vez
        if (staleGeometry(cached)) {
          const g = await this.probeGeometry(fullPath);
          if (g) { const unknownCurve = cached.colorTransfer === undefined; Object.assign(cached, g); dirtyIndex = true; if (unknownCurve) this._dropUntonedDerived(id, name, cached); }
        }

        const waveformFile = path.join(paths.proxies, `${name}.waveform.json`);
        const silencesFile = path.join(paths.analysis, `${name}.silences.json`);
        const scenesFile = path.join(paths.analysis, `${name}.scenes.json`);
        const transcriptFile = path.join(paths.analysis, `${name}.transcript.json`);

        items.push({
          ...cached,
          kind: cached.kind || (cached.isImage ? 'image' : cached.video ? 'video' : 'audio'),
          proxy: this.proxyState(id, cached),
          hasWaveform: fs.existsSync(waveformFile),
          hasSilencesAnalysis: fs.existsSync(silencesFile),
          hasScenesAnalysis: fs.existsSync(scenesFile),
          hasTranscript: fs.existsSync(transcriptFile) || hasWhisper(name)
        });
      }
    }

    if (dirtyIndex) this.saveIndex(id, index);
    // nome diferente, conteúdo idêntico (só impressões completas sha256: são exatas)
    const byFp = new Map();
    // duplicateOf é o nome guardado (referência para o agente); duplicateOfLabel é o nome que a pessoa reconhece
    for (const it of items) if (it.sha256) { const first = byFp.get(it.sha256); if (first) { it.duplicateOf = first.name; it.duplicateOfLabel = first.displayName || first.name; } else byFp.set(it.sha256, it); }
    return items;
  }

  async getMediaInfo(projectId, mediaName) {
    const list = await this.listMedia(projectId);
    const found = list.find(m => m.name === mediaName || m.displayName === mediaName);
    if (!found) throw new Error(`Mídia não encontrada: ${mediaName}`);
    const paths = storage.projectPaths(projectId);

    const readJsonIfExists = p => {
      try {
        return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
      } catch {
        return null;
      }
    };

    return {
      ...found,
      silences: readJsonIfExists(path.join(paths.analysis, `${found.name}.silences.json`)),
      scenes: readJsonIfExists(path.join(paths.analysis, `${found.name}.scenes.json`)),
      transcript: readJsonIfExists(path.join(paths.analysis, `${found.name}.transcript.json`)),
      waveformSummary: readJsonIfExists(path.join(paths.proxies, `${found.name}.waveform.json`))?.summary || null
    };
  }

  async generateWaveform(projectId, mediaName, samplesPerSecond = 20) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    const paths = storage.projectPaths(projectId);
    const outFile = path.join(paths.proxies, `${path.basename(mediaName)}.waveform.json`);

    // pedida logo depois da importação (o envio e o editor abrindo): sem esperar a descoberta inteira das ferramentas
    const ffmpegPath = quickToolPath('ffmpeg') || (await getToolCapabilitiesAsync().catch(() => getToolCapabilities())).ffmpeg.path;
    if (!ffmpegPath) throw new Error('FFmpeg não disponível para gerar waveform');

    const sampleRate = 800;
    const windowSize = Math.max(1, Math.floor(sampleRate / samplesPerSecond));

    const peaks = await new Promise((resolve, reject) => {
      const proc = spawn(
        ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );

      const values = [];
      let remainder = Buffer.alloc(0);
      let currentMax = 0;
      let sampleCount = 0;

      proc.stdout.on('data', chunk => {
        const buf = remainder.length ? Buffer.concat([remainder, chunk]) : chunk;
        const totalSamples = Math.floor(buf.length / 2);
        for (let i = 0; i < totalSamples; i++) {
          const val = Math.abs(buf.readInt16LE(i * 2)) / 32768;
          if (val > currentMax) currentMax = val;
          sampleCount++;
          if (sampleCount >= windowSize) {
            values.push(Math.round(currentMax * 1000) / 1000);
            currentMax = 0;
            sampleCount = 0;
          }
        }
        remainder = buf.slice(totalSamples * 2);
      });

      proc.on('error', reject);
      proc.on('close', () => {
        if (sampleCount > 0) values.push(Math.round(currentMax * 1000) / 1000);
        resolve(values);
      });
    });

    const maxPeak = peaks.length ? Math.max(...peaks) : 0;
    const avgPeak = peaks.length ? Math.round((peaks.reduce((a, b) => a + b, 0) / peaks.length) * 1000) / 1000 : 0;

    const payload = {
      mediaName: path.basename(mediaName),
      samplesPerSecond,
      totalSamples: peaks.length,
      summary: { maxPeak, avgPeak },
      peaks
    };

    await fsp.writeFile(outFile, JSON.stringify(payload), 'utf8');
    return payload;
  }

  async detectSilences(projectId, mediaName, options = {}) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    const paths = storage.projectPaths(projectId);
    const info = await this.probeFile(filePath);
    const noiseDb = Number.isFinite(+options.noiseDb) ? +options.noiseDb : -32;
    const minDuration = Math.max(0.15, Number(options.minDuration) || 0.35);

    const silences = [];
    let currentStart = null;

    if (info.audio) {
      await runExecutable(
        'ffmpeg',
        ['-hide_banner', '-nostats', '-i', filePath, '-af', `silencedetect=noise=${noiseDb}dB:d=${minDuration}`, '-f', 'null', '-'],
        {
          timeout: 120000,
          onStderrLine: line => {
            const startMatch = /silence_start:\s*([0-9.]+)/.exec(line);
            if (startMatch) currentStart = Math.max(0, +startMatch[1]);
            const endMatch = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/.exec(line);
            if (endMatch) {
              const end = +endMatch[1];
              const dur = +endMatch[2];
              const start = currentStart !== null ? currentStart : Math.max(0, end - dur);
              silences.push({
                start: Math.round(start * 1000) / 1000,
                end: Math.round(end * 1000) / 1000,
                duration: Math.round(dur * 1000) / 1000
              });
              currentStart = null;
            }
          }
        }
      );
    }

    // Build complement active/speech segments for immediate timeline cutting
    const activeSegments = [];
    let cursor = 0;
    const totalDuration = info.duration || 0;
    const padding = 0.06;

    for (const s of silences) {
      const segEnd = Math.max(cursor, s.start + padding);
      if (segEnd - cursor >= 0.25) {
        activeSegments.push({
          start: Math.round(cursor * 1000) / 1000,
          end: Math.round(segEnd * 1000) / 1000,
          duration: Math.round((segEnd - cursor) * 1000) / 1000
        });
      }
      cursor = Math.max(cursor, s.end - padding);
    }
    if (totalDuration - cursor >= 0.25) {
      activeSegments.push({
        start: Math.round(cursor * 1000) / 1000,
        end: Math.round(totalDuration * 1000) / 1000,
        duration: Math.round((totalDuration - cursor) * 1000) / 1000
      });
    }

    const result = {
      mediaName: path.basename(mediaName),
      duration: totalDuration,
      noiseDb,
      minDuration,
      silenceCount: silences.length,
      totalSilenceDuration: Math.round(silences.reduce((acc, s) => acc + s.duration, 0) * 1000) / 1000,
      silences,
      activeSegments
    };

    await fsp.writeFile(path.join(paths.analysis, `${path.basename(mediaName)}.silences.json`), JSON.stringify(result, null, 2), 'utf8');
    return result;
  }

  async detectScenes(projectId, mediaName, options = {}) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    const paths = storage.projectPaths(projectId);
    const info = await this.probeFile(filePath);
    const threshold = Math.max(0.08, Math.min(0.85, Number(options.threshold) || 0.26));

    const cutPoints = [0];
    if (info.video && info.duration > 0) {
      await runExecutable(
        'ffmpeg',
        ['-hide_banner', '-nostats', '-i', filePath, '-vf', `select='gt(scene,${threshold})',showinfo`, '-f', 'null', '-'],
        {
          timeout: 180000,
          onStderrLine: line => {
            const m = /pts_time:([0-9.]+)/.exec(line);
            if (m) {
              const t = Math.round((+m[1]) * 1000) / 1000;
              if (t - cutPoints[cutPoints.length - 1] >= 0.4) {
                cutPoints.push(t);
              }
            }
          }
        }
      );
    }

    if (info.duration > 0 && (info.duration - cutPoints[cutPoints.length - 1]) > 0.2) {
      cutPoints.push(info.duration);
    }

    const scenes = [];
    for (let i = 0; i < cutPoints.length - 1; i++) {
      const start = cutPoints[i];
      const end = cutPoints[i + 1];
      scenes.push({
        index: i + 1,
        start: Math.round(start * 1000) / 1000,
        end: Math.round(end * 1000) / 1000,
        duration: Math.round((end - start) * 1000) / 1000
      });
    }

    const result = {
      mediaName: path.basename(mediaName),
      threshold,
      sceneCount: scenes.length,
      scenes
    };

    await fsp.writeFile(path.join(paths.analysis, `${path.basename(mediaName)}.scenes.json`), JSON.stringify(result, null, 2), 'utf8');
    return result;
  }

  async generateStoryboard(projectId, mediaName, options = {}) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    const paths = storage.projectPaths(projectId);
    const info = await this.probeFile(filePath);
    if (!info.video || info.duration <= 0) {
      return { mediaName: path.basename(mediaName), frames: [] };
    }

    const storyboardDir = path.join(paths.proxies, 'storyboard');
    await fsp.mkdir(storyboardDir, { recursive: true });

    const count = Math.max(2, Math.min(16, Number(options.count) || 6));
    const frames = [];
    const baseClean = cleanFileName(path.basename(mediaName, path.extname(mediaName))).slice(0, 45);

    for (let i = 0; i < count; i++) {
      const timestamp = Math.min(
        Math.max(0, info.duration - 0.08),
        Math.round(((info.duration * (i + 0.5)) / count) * 1000) / 1000
      );
      const frameName = `${baseClean}-frame-${i + 1}.jpg`;
      const framePath = path.join(storyboardDir, frameName);

      if (!fs.existsSync(framePath) || options.force) {
        await runExecutable(
          'ffmpeg',
          ['-hide_banner', '-loglevel', 'error', '-y', '-ss', timestamp.toFixed(3), '-i', filePath, '-frames:v', '1', '-vf', toneMapFilter(info) ? `scale=640:-2,${toneMapFilter(info)}` : 'scale=640:-2', '-q:v', '4', framePath],
          { timeout: 20000 }
        );
      }

      frames.push({
        index: i + 1,
        timestamp,
        fileName: frameName,
        relativePath: `proxies/storyboard/${frameName}`,
        url: `/api/projects/${encodeURIComponent(projectId)}/storyboard/${encodeURIComponent(frameName)}`
      });
    }

    const manifestFile = path.join(paths.analysis, `${path.basename(mediaName)}.storyboard.json`);
    const result = { mediaName: path.basename(mediaName), duration: info.duration, frames };
    await fsp.writeFile(manifestFile, JSON.stringify(result, null, 2), 'utf8');
    return result;
  }

  async transcribeMedia(projectId, mediaName = null, options = {}) {
    const paths = storage.projectPaths(projectId);
    // Python e faster-whisper só a descoberta completa diz; na partida ela roda na worker: espera sem travar
    const caps = await getToolCapabilitiesAsync().catch(() => getToolCapabilities());
    const medias = await this.listMedia(projectId);
    const targets = mediaName
      ? medias.filter(m => m.name === mediaName || m.displayName === mediaName)
      : medias.filter(m => m.audio || m.video);

    if (!targets.length) throw new Error('Nenhuma mídia com áudio/vídeo encontrada para transcrição');

    const results = [];

    // Use faster-whisper via transcribe.py if installed in Python
    if (caps.python.available && caps.python.fasterWhisper) {
      const scriptPath = path.resolve(__dirname, '..', '..', '..', 'transcribe.py');
      const mediaFolder = fs.existsSync(paths.raw) && fs.readdirSync(paths.raw).length ? paths.raw : paths.legacyMedia;
      await runExecutable(caps.python.path, [scriptPath, mediaFolder, paths.analysis], {
        timeout: 45 * 60 * 1000,
        signal: options.signal,
        log: options.log
      });
    }

    // Parse any SRT files or generate speech-interval aligned transcript segments
    for (const m of targets) {
      const stem = path.basename(m.name, path.extname(m.name));
      const candidateSrt = [
        path.join(paths.raw, `${stem}.srt`),
        path.join(paths.analysis, `${stem}.srt`),
        path.join(paths.base, `${stem}.srt`),
        path.join(paths.analysis, 'transcript.srt'),
        path.join(paths.base, 'transcript.srt')
      ].find(p => fs.existsSync(p));

      let segments = [];
      let source = 'speech-vad-segments';

      if (candidateSrt) {
        source = 'faster-whisper-srt';
        const rawSrt = await fsp.readFile(candidateSrt, 'utf8');
        segments = this.parseSrt(rawSrt);
      } else if (Array.isArray(options.segments) && options.segments.length) {
        source = 'provided-segments';
        segments = options.segments;
      } else {
        // Fallback: use real acoustic speech activity detection via detectSilences
        const sil = await this.detectSilences(projectId, m.name, { noiseDb: -30, minDuration: 0.35 });
        segments = sil.activeSegments.map((seg, idx) => ({
          index: idx + 1,
          start: seg.start,
          end: seg.end,
          duration: seg.duration,
          text: options.defaultPrefix
            ? `${options.defaultPrefix} — Segmento ${idx + 1}`
            : `[Segmento de fala ${idx + 1} (${seg.start.toFixed(1)}s–${seg.end.toFixed(1)}s)]`
        }));
      }

      const transcriptObj = {
        mediaName: m.name,
        source,
        fasterWhisperInstalled: Boolean(caps.python.fasterWhisper),
        updatedAt: new Date().toISOString(),
        segmentCount: segments.length,
        segments
      };

      await fsp.writeFile(
        path.join(paths.analysis, `${m.name}.transcript.json`),
        JSON.stringify(transcriptObj, null, 2),
        'utf8'
      );
      results.push(transcriptObj);
    }

    await fsp.writeFile(path.join(paths.analysis, 'transcript-all.json'), JSON.stringify(results, null, 2), 'utf8');
    return {
      projectId,
      fasterWhisperAvailable: Boolean(caps.python.fasterWhisper),
      filesTranscribed: results.length,
      transcripts: results
    };
  }

  parseSrt(srtText) {
    const blocks = String(srtText || '').trim().split(/\r?\n\r?\n/);
    const segments = [];
    const parseTime = str => {
      const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(str);
      if (!m) return 0;
      return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
    };
    for (const block of blocks) {
      const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      if (lines.length < 2) continue;
      const timeLineIdx = lines.findIndex(l => l.includes('-->'));
      if (timeLineIdx === -1) continue;
      const [startStr, endStr] = lines[timeLineIdx].split('-->');
      const start = Math.round(parseTime(startStr) * 1000) / 1000;
      const end = Math.round(parseTime(endStr) * 1000) / 1000;
      const text = lines.slice(timeLineIdx + 1).join(' ');
      if (text && end > start) {
        segments.push({
          index: segments.length + 1,
          start,
          end,
          duration: Math.round((end - start) * 1000) / 1000,
          text
        });
      }
    }
    return segments;
  }

  async analyzeMedia(projectId, mediaName = null, options = {}) {
    const medias = await this.listMedia(projectId);
    const targets = mediaName
      ? medias.filter(m => m.name === mediaName || m.displayName === mediaName)
      : medias.filter(m => m.video || m.audio);

    if (!targets.length) throw new Error('Nenhuma mídia encontrada para análise');

    const reports = [];
    for (const item of targets) {
      const waveform = item.audio ? await this.generateWaveform(projectId, item.name) : null;
      const silences = item.audio ? await this.detectSilences(projectId, item.name, options) : null;
      const scenes = item.video ? await this.detectScenes(projectId, item.name, options) : null;
      const storyboard = item.video ? await this.generateStoryboard(projectId, item.name, { count: options.storyboardFrames || 6 }) : null;

      reports.push({
        mediaName: item.name,
        displayName: item.displayName,
        duration: item.duration,
        width: item.width,
        height: item.height,
        fps: item.fps, fpsRate: item.fpsRate, sourceTimebase: item.sourceTimebase,
        video: item.video,
        audio: item.audio,
        waveformSummary: waveform?.summary || null,
        silences: silences
          ? {
              silenceCount: silences.silenceCount,
              totalSilenceDuration: silences.totalSilenceDuration,
              silences: silences.silences,
              activeSegments: silences.activeSegments
            }
          : null,
        scenes: scenes ? { sceneCount: scenes.sceneCount, scenes: scenes.scenes } : null,
        storyboardFrames: storyboard?.frames || []
      });
    }

    const paths = storage.projectPaths(projectId);
    const manifestPath = path.join(paths.analysis, 'analysis-manifest.json');
    await fsp.writeFile(manifestPath, JSON.stringify({ projectId, analyzedAt: new Date().toISOString(), items: reports }, null, 2), 'utf8');

    return {
      projectId,
      analyzedCount: reports.length,
      items: reports
    };
  }

  async searchSegments(projectId, query = '', options = {}) {
    const q = String(query || '').trim().toLowerCase();
    const paths = storage.projectPaths(projectId);
    const medias = await this.listMedia(projectId);
    const matches = [];

    for (const m of medias) {
      const info = await this.getMediaInfo(projectId, m.name);
      if (info.transcript?.segments) {
        for (const seg of info.transcript.segments) {
          if (!q || String(seg.text || '').toLowerCase().includes(q)) {
            matches.push({
              kind: 'transcript',
              mediaName: m.name,
              start: seg.start,
              end: seg.end,
              duration: seg.duration,
              text: seg.text
            });
          }
        }
      }
      if (info.scenes?.scenes) {
        for (const sc of info.scenes.scenes) {
          if (!q || 'cena scene shot tomada'.includes(q)) {
            matches.push({
              kind: 'scene',
              mediaName: m.name,
              start: sc.start,
              end: sc.end,
              duration: sc.duration,
              label: `Cena #${sc.index}`
            });
          }
        }
      }
      if (info.silences?.activeSegments && (!q || 'fala ativo voz speech'.includes(q))) {
        for (const act of info.silences.activeSegments) {
          matches.push({
            kind: 'active_speech',
            mediaName: m.name,
            start: act.start,
            end: act.end,
            duration: act.duration,
            label: 'Trecho ativo sem silêncio'
          });
        }
      }
    }

    const limit = Math.max(1, Math.min(200, Number(options.limit) || 50));
    return {
      projectId,
      query,
      totalMatches: matches.length,
      matches: matches.slice(0, limit)
    };
  }

  /** Consulta síncrona do índice de mídia (usada pelo engine para validar e limitar clipes). */
  lookupMediaSync(projectId, mediaName) {
    const index = this.loadIndex(projectId);
    return index[mediaName] || null;
  }

  /** Só a geometria da faixa de vídeo (geometryOf): uma chamada leve do ffprobe, sem ler pacotes. */
  async probeGeometry(filePath) {
    if (!quickToolPath('ffprobe') && !(await getToolCapabilitiesAsync().catch(() => getToolCapabilities())).ffprobe.available) return null;
    try {
      const { stdout } = await runExecutable('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,sample_aspect_ratio,color_transfer:stream_tags=rotate:stream_side_data=rotation,displaymatrix', '-of', 'json', filePath], { timeout: 15000 });
      const st = JSON.parse(stdout).streams?.[0];
      return st ? geometryOf(st, IMAGE_EXT_RE.test(filePath)) : null;
    } catch { return null; }
  }

  /**
   * Itens do índice sondados antes das dimensões de exibição (sem codedWidth): sonda a geometria uma vez por item e
   * grava. Roda ao listar a mídia (abertura do projeto) e antes de exportar ou renderizar um quadro; os quadros em si
   * nunca sondam. mediaNames limita aos nomes pedidos. Devolve os nomes atualizados.
   */
  async ensureGeometry(projectId, mediaNames = null) {
    const index = this.loadIndex(projectId);
    const names = (mediaNames ? [...new Set(mediaNames)] : Object.keys(index)).filter(n => {
      const e = index[n];
      return staleGeometry(e);
    });
    if (!names.length) return [];
    const found = [];
    for (const name of names) {
      let file; try { file = this.resolveMediaFile(projectId, name); } catch { continue; }
      const g = await this.probeGeometry(file);
      if (g) found.push([name, g]);
    }
    if (!found.length) return [];
    const fresh = this.loadIndex(projectId); // relê: o índice pode ter sido gravado durante as sondagens
    for (const [name, g] of found) if (fresh[name]) Object.assign(fresh[name], g);
    this.saveIndex(projectId, fresh);
    return found.map(f => f[0]);
  }

  /**
   * Mídias cujas dimensões de exibição trocam as do arquivo (giro de 90°), em cache pela data do índice. O
   * getTimeline corrige com isto os clipes inseridos antes (mediaWidth/mediaHeight com as dimensões do arquivo).
   */
  turnedMedia(projectId) {
    let st; try { st = fs.statSync(this.getIndexFilePath(projectId)); } catch { return new Map(); }
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = this._turned?.get(projectId);
    if (hit?.key === key) return hit.map;
    const map = new Map();
    for (const [name, e] of Object.entries(this.loadIndex(projectId))) {
      if (e && e.codedWidth > 0 && e.codedHeight > 0 && e.codedWidth !== e.codedHeight && e.width === e.codedHeight && e.height === e.codedWidth) {
        map.set(name, { width: e.width, height: e.height, codedWidth: e.codedWidth, codedHeight: e.codedHeight });
      }
    }
    if (!this._turned) this._turned = new Map();
    this._turned.set(projectId, { key, map });
    return map;
  }

  thumbsDir(projectId) {
    const dir = path.join(storage.projectPaths(projectId).proxies, 'thumbs');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * Item sondado antes da curva de transferência que se revela HDR: o proxy, a miniatura e a tira foram feitos sem o
   * mapeamento para SDR (apagados). Saem para serem refeitos na próxima vez que alguém pedir.
   */
  _dropUntonedDerived(projectId, mediaName, info) {
    if (!hdrTransfer(info)) return;
    const base = path.join(this.thumbsDir(projectId), path.basename(mediaName));
    for (const f of [this.proxyPath(projectId, mediaName), `${base}.jpg`, `${base}.strip.jpg`, `${base}.strip.json`]) fs.rmSync(f, { force: true });
  }

  /** Miniatura JPG (cacheada) de um vídeo ou imagem. */
  async ensureThumbnail(projectId, mediaName) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    const out = path.join(this.thumbsDir(projectId), `${path.basename(mediaName)}.jpg`);
    if (fs.existsSync(out)) return out;
    const info = this.lookupMediaSync(projectId, mediaName) || (await this.probeFile(filePath));
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    if (!IMAGE_EXT_RE.test(mediaName) && info.duration > 1) args.push('-ss', Math.min(2, info.duration * 0.15).toFixed(2));
    const tone = toneMapFilter(info);
    args.push('-i', filePath, '-frames:v', '1', '-vf', tone ? `scale=360:-2,${tone}` : 'scale=360:-2', '-q:v', '5', out);
    await runExecutable('ffmpeg', args, { timeout: 30000 });
    return out;
  }

  /** Tira de quadros (filmstrip) para a timeline: N quadros lado a lado em um único JPG. */
  async ensureFilmstrip(projectId, mediaName) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    const base = path.join(this.thumbsDir(projectId), path.basename(mediaName));
    const metaFile = `${base}.strip.json`;
    const imgFile = `${base}.strip.jpg`;
    if (fs.existsSync(metaFile) && fs.existsSync(imgFile)) {
      try { return { ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), file: imgFile }; } catch {}
    }
    if (this._stripJobs?.has(base)) return this._stripJobs.get(base);
    if (!this._stripJobs) this._stripJobs = new Map();
    const job = (async () => {
      const info = this.lookupMediaSync(projectId, mediaName) || (await this.probeFile(filePath));
      if (!info.video || !(info.duration > 0)) throw new Error('Mídia sem vídeo para gerar filmstrip');
      // contagem, tamanho e instantes vêm sempre do original: o contrato da tira não depende de onde os quadros saem
      const count = Math.max(4, Math.min(40, Math.round(info.duration / 1.5)));
      const tileH = 54;
      const tileW = Math.max(30, Math.min(120, Math.round((tileH * (info.width || 16)) / (info.height || 9) / 2) * 2));
      const interval = info.duration / count;
      const times = Array.from({ length: count }, (_, i) => Math.min(Math.max(0, info.duration - 0.1), (i + 0.5) * interval).toFixed(3));
      const { source, perInput } = await this._filmstripSource(projectId, mediaName, filePath, info);
      const toneInfo = source === filePath && hdrTransfer(info) ? info : null;
      // Cada entrada é um decodificador inteiro (com -threads 2, ~140 MB num 4K HEVC): as 40 entradas de um clipe 4K
      // de 60 s+ levavam o FFmpeg a ~5,5 GB. Do proxy (720p) cabem todas; do original 4K vão em lotes dentro de um
      // orçamento de memória, cada lote vira um pedaço cru e o último FFmpeg só cola os pedaços (mesmos bytes no JPG).
      const envBatch = Math.floor(Number(process.env.CREATIVE_STUDIO_STRIP_BATCH));
      const batch = envBatch > 0 ? envBatch : Math.max(1, Math.floor(FILMSTRIP_MEMORY_BUDGET / perInput));
      await renderFilmstrip({ source, times, tileW, tileH, batch, out: imgFile, scratch: base, toneInfo });
      const meta = { mediaName: path.basename(mediaName), count, interval, tileW, tileH, duration: info.duration };
      await fsp.writeFile(metaFile, JSON.stringify(meta), 'utf8');
      return { ...meta, file: imgFile };
    })().finally(() => this._stripJobs.delete(base));
    this._stripJobs.set(base, job);
    return job;
  }

  /**
   * De onde a filmstrip tira os quadros. O proxy 720p (já em pé, sem rotação) decodifica em ~1 s e ~200 MB contra
   * ~5 s e ~2,8 GB do 4K HEVC de origem. Se o proxy está pronto, sai dele; se está na fila com a GPU (≈5x tempo
   * real), espera por ele até FILMSTRIP_PROXY_WAIT_MS, ou até ele sair da GPU (ela falhou e o proxy recomeçou no
   * software); senão usa o original (em lotes, ver ensureFilmstrip).
   */
  async _filmstripSource(projectId, mediaName, filePath, info) {
    const fromOriginal = { source: filePath, perInput: filmstripInputBytes(info) };
    if (process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY === '0') return fromOriginal;
    let proxy;
    try { proxy = this.proxyPath(projectId, mediaName); } catch { return fromOriginal; }
    const fromProxy = () => ({ source: proxy, perInput: filmstripInputBytes({ codedWidth: 1280, codedHeight: 720 }) });
    if (fs.existsSync(proxy)) return fromProxy();
    // o upload pede a filmstrip um instante antes de pôr o proxy na fila
    await new Promise(resolve => setImmediate(resolve));
    // proxyGpuPlan lê a descoberta das ferramentas: na partida, espera a da worker em vez de refazê-la na thread do servidor
    if (!toolCapabilitiesReady()) await getToolCapabilitiesAsync().catch(() => null);
    const job = this._proxyJobs?.get(`${projectId}/${mediaName}`);
    const onGpu = job && job.status === 'running' && job.settled && (job.queued ? proxyGpuPlan(info) && Date.now() >= (this._proxyGpuOffUntil || 0) : job.gpu);
    if (!onGpu) return fromOriginal;
    let settled = false;
    job.settled.then(() => { settled = true; });
    const until = Date.now() + FILMSTRIP_PROXY_WAIT_MS;
    while (!settled && Date.now() < until && (job.queued || job.gpu)) await new Promise(resolve => setTimeout(resolve, 200));
    return fs.existsSync(proxy) ? fromProxy() : fromOriginal;
  }

  /** Waveform cacheada (gera na primeira consulta). */
  async getWaveform(projectId, mediaName) {
    const paths = storage.projectPaths(projectId);
    const file = path.join(paths.proxies, `${path.basename(mediaName)}.waveform.json`);
    if (fs.existsSync(file)) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    }
    if (!this._waveJobs) this._waveJobs = new Map();
    const key = `${projectId}/${mediaName}`;
    if (!this._waveJobs.has(key)) {
      this._waveJobs.set(key, this.generateWaveform(projectId, mediaName, 40).finally(() => this._waveJobs.delete(key)));
    }
    return this._waveJobs.get(key);
  }

  /* ----- Proxies para arquivos pesados ou em codecs que o navegador não reproduz ----- */

  proxyPath(projectId, mediaName) {
    return path.join(storage.projectPaths(projectId).proxies, `${path.basename(mediaName)}.proxy.mp4`);
  }

  needsProxy(info) {
    if (!info || !info.video || info.isImage) return false;
    if (ALPHA_MEDIA_RE.test(info.name || '')) return false;
    // pelas dimensões do arquivo (as de exibição trocam no celular em pé, que não precisava de proxy por isso)
    if ((info.codedHeight ?? info.height ?? 0) > 1080 || (info.codedWidth ?? info.width ?? 0) > 1920) return true;
    if ((info.bitRate || 0) > 16_000_000) return true;
    // GOP longo: seek/scrub lento no preview (ver probeKeyframeInterval)
    if ((info.keyframeInterval || 0) > PROXY_GOP_SECONDS) return true;
    // vídeo em faixa completa (celular, captura de tela): o navegador decodifica como faixa limitada
    // (preto esmagado, SSIM 0,58 contra a fonte); o proxy é gravado em faixa limitada BT.709
    if (info.fullRange) return true;
    // HDR: o navegador não converte para SDR (e varia com a tela); o proxy sai mapeado
    if (hdrTransfer(info)) return true;
    if (info.videoCodec && !BROWSER_VIDEO_CODECS.includes(info.videoCodec)) return true;
    return /\.(avi|mkv)$/i.test(info.name || '');
  }

  proxyState(projectId, info) {
    if (!info || !info.video || info.isImage) return 'none';
    if (ALPHA_MEDIA_RE.test(info.name || '')) return 'none';
    const key = `${projectId}/${info.name}`;
    const job = this._proxyJobs?.get(key);
    if (job) return job.status === 'running' ? `running:${job.progress}` : job.status;
    if (fs.existsSync(this.proxyPath(projectId, info.name))) return 'ready';
    return this.needsProxy(info) ? 'needed' : 'none';
  }

  /**
   * Põe na fila (sem bloquear) a geração do proxy 720p e retorna o estado atual. No máximo PROXY_CONCURRENCY
   * codificações ao mesmo tempo: antes cada mídia importada abria o seu FFmpeg na hora e várias câmeras longas
   * disputavam a máquina com o editor. `priority` passa a mídia para a frente da fila (o ângulo em edição de um
   * multicam, a mídia que o usuário pediu) e, com as vagas ocupadas, abre uma a mais. Um job na fila aparece como 'running' com 0% e `queued: true`.
   */
  ensureProxy(projectId, mediaName, { force = false, priority = false } = {}) {
    if (/^(creative|matte)_.*\.webm$/i.test(mediaName)) return { status: 'none', reason: 'Alpha-preserving composition; use the original WebM' };
    const info = this.lookupMediaSync(projectId, mediaName);
    if (!info) throw new Error(`Mídia não indexada: ${mediaName}`);
    const out = this.proxyPath(projectId, mediaName);
    if (fs.existsSync(out)) return { status: 'ready' };
    if (!force && !this.needsProxy(info)) return { status: 'none' };
    if (!this._proxyJobs) this._proxyJobs = new Map();
    if (!this._proxyQueue) this._proxyQueue = [];
    const key = `${projectId}/${mediaName}`;
    const current = this._proxyJobs.get(key);
    if (current?.status === 'running') {
      const i = priority && current.queued ? this._proxyQueue.findIndex(item => item.key === key) : -1;
      if (i >= 0) {
        const [item] = this._proxyQueue.splice(i, 1);
        item.priority = true;
        this._proxyQueue.unshift(item);
        this._pumpProxies();
      }
      return current;
    }
    const job = { status: 'running', progress: 0, queued: true };
    // quem precisa do proxy pronto (a filmstrip) espera por `settled`; fora do JSON que vai para a interface
    let settle;
    Object.defineProperty(job, 'settled', { value: new Promise(resolve => { settle = resolve; }) });
    this._proxyJobs.set(key, job);
    this._proxyQueue[priority ? 'unshift' : 'push']({ key, projectId, mediaName, out, duration: info.duration, job, priority, settle });
    this._pumpProxies();
    return job;
  }

  /**
   * Proxy de uma câmera de multicam: o visor mostra todas ao mesmo tempo, então todo ângulo ganha o arquivo leve,
   * menos o que já é pequeno e tem quadro-chave a cada segundo.
   */
  ensureAngleProxy(projectId, mediaName, { priority = false } = {}) {
    const info = this.lookupMediaSync(projectId, mediaName);
    if (!info) throw new Error(`Mídia não indexada: ${mediaName}`);
    const light = (info.codedHeight ?? info.height ?? 0) <= 720 && info.keyframeInterval > 0 && info.keyframeInterval <= 1;
    return this.ensureProxy(projectId, mediaName, { force: !light, priority });
  }

  _pumpProxies() {
    // a escolha da GPU (proxyGpuPlan) lê a descoberta das ferramentas, que na partida ainda roda na worker: o proxy do
    // primeiro vídeo espera por ela sem travar, em vez de refazê-la na thread do servidor (8 s ou mais)
    // (se a worker falhar, segue como antes: a descoberta síncrona; não fica tentando de novo)
    if (this._proxyQueue.length && !toolCapabilitiesReady() && !this._proxyCapsFailed) {
      if (!this._proxyCapsWait) {
        this._proxyCapsWait = getToolCapabilitiesAsync()
          .catch(() => { this._proxyCapsFailed = true; })
          .then(() => { this._proxyCapsWait = null; this._pumpProxies(); });
      }
      return;
    }
    // o pedido prioritário tem uma vaga a mais: não espera as outras câmeras que já estavam codificando
    while (this._proxyQueue.length && (this._proxyRunning || 0) < PROXY_CONCURRENCY + (this._proxyQueue[0].priority ? 1 : 0)) {
      const { key, projectId, mediaName, out, duration, job, settle = () => {} } = this._proxyQueue.shift();
      const tmp = `${out}.part.mp4`;
      const fail = err => {
        job.status = 'failed';
        job.error = String(err?.message || err).slice(0, 300);
        fs.rmSync(tmp, { force: true });
      };
      let filePath;
      try { filePath = this.resolveMediaFile(projectId, mediaName); } catch (err) { job.queued = false; fail(err); settle(); continue; }
      job.queued = false;
      this._proxyRunning = (this._proxyRunning || 0) + 1;
      const encode = gpu => runExecutable('ffmpeg', proxyArgs(filePath, tmp, this.lookupMediaSync(projectId, mediaName), gpu), {
        timeout: 60 * 60 * 1000,
        background: true,
        onStdoutLine: line => {
          const m = /^out_time_us=(\d+)/.exec(line.trim());
          if (m && duration > 0) job.progress = Math.min(99, Math.round(((+m[1] / 1e6) / duration) * 100));
        }
      });
      const gpu = Date.now() >= (this._proxyGpuOffUntil || 0) ? proxyGpuPlan(this.lookupMediaSync(projectId, mediaName)) : null;
      job.gpu = gpu ? gpu.mode : null;
      (gpu
        // a GPU falhou (driver, dispositivo, formato que o NVDEC não lê): o mesmo proxy no software, e a GPU fica de lado 10 min
        ? encode(gpu).catch(err => {
          job.gpuError = String(err?.message || err).replace(/\s+/g, ' ').slice(0, 300);
          job.gpu = null; job.progress = 0;
          this._proxyGpuOffUntil = Date.now() + 10 * 60 * 1000;
          fs.rmSync(tmp, { force: true });
          return encode(null);
        })
        : encode(null)
      ).then(() => {
        fs.renameSync(tmp, out);
        this._proxyJobs.delete(key);
      }).catch(fail).finally(() => {
        this._proxyRunning -= 1;
        settle();
        this._pumpProxies();
      });
    }
  }

  /** Arquivo a ser reproduzido no preview: proxy quando pronto, senão o original. */
  resolvePreviewFile(projectId, mediaName) {
    if (/^(creative|matte)_.*\.webm$/i.test(mediaName)) return this.resolveMediaFile(projectId, mediaName);
    const proxy = this.proxyPath(projectId, mediaName);
    return fs.existsSync(proxy) ? proxy : this.resolveMediaFile(projectId, mediaName);
  }

  async deleteMedia(projectId, mediaName) {
    const filePath = this.resolveMediaFile(projectId, mediaName);
    await fsp.rm(filePath, { force: true });
    const base = path.join(this.thumbsDir(projectId), path.basename(mediaName));
    const paths = storage.projectPaths(projectId);
    for (const f of [`${base}.jpg`, `${base}.strip.jpg`, `${base}.strip.json`, this.proxyPath(projectId, mediaName), path.join(paths.proxies, `${path.basename(mediaName)}.waveform.json`)]) {
      await fsp.rm(f, { force: true });
    }
    const index = this.loadIndex(projectId);
    delete index[mediaName];
    this.saveIndex(projectId, index);
    return { ok: true };
  }

  async extractSegment(projectId, params = {}) {
    const filePath = this.resolveMediaFile(projectId, params.mediaName);
    const paths = storage.projectPaths(projectId);
    const start = Math.max(0, Number(params.start) || 0);
    const duration = Math.max(0.2, Number(params.duration) || 3);
    const ext = path.extname(filePath) || '.mp4';
    const outName = `${uid('seg')}_${cleanFileName(params.label || path.basename(filePath, ext))}${ext}`;
    const outPath = path.join(paths.raw, outName);

    await runExecutable(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', '-ss', start.toFixed(3), '-i', filePath, '-t', duration.toFixed(3), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', outPath],
      { timeout: 120000 }
    );

    const probed = await this.probeFile(outPath);
    return {
      ok: true,
      projectId,
      sourceMedia: params.mediaName,
      extractedMediaName: outName,
      start,
      duration: probed.duration || duration,
      ...probed
    };
  }

  /**
   * Importa uma gravação de voz (WAV ou WebM/Ogg binário) para `raw/` em WAV 48 kHz sem perdas,
   * sonda metadados, gera waveform, marca origin='recorded-voiceover' e opcionalmente insere
   * na timeline (ex.: faixa a1 no playhead) em 1 transação atômica reversível por undo.
   */
  async importRecordedVoiceover(projectId, payload, options = {}) {
    const id = safeId(projectId);
    if (!id || !storage.getProject(id)) {
      throw Object.assign(new Error(`Projeto não encontrado: ${projectId}`), { statusCode: 404, code: 'PROJECT_NOT_FOUND' });
    }
    const paths = storage.projectPaths(id);
    const hasBuffer = Buffer.isBuffer(payload) || payload instanceof Uint8Array;
    const inputFilePath = !hasBuffer && payload && typeof payload === 'object' ? payload.filePath : null;
    if (!hasBuffer && !inputFilePath) {
      throw Object.assign(new Error('Payload de áudio vazio ou inválido'), { statusCode: 400, code: 'INVALID_AUDIO_PAYLOAD' });
    }

    const tempDir = path.join(paths.temp, 'voiceover-in');
    await fsp.mkdir(tempDir, { recursive: true });
    let tempInput = inputFilePath;
    let ownsTempInput = false;
    try {
      if (hasBuffer) {
        if (payload.length < 16) {
          throw Object.assign(new Error('Áudio gravado vazio ou muito curto'), { statusCode: 400, code: 'INVALID_AUDIO_PAYLOAD' });
        }
        const ext = String(options.mimeType || '').includes('webm') ? '.webm' : String(options.mimeType || '').includes('ogg') ? '.ogg' : '.wav';
        tempInput = path.join(tempDir, `${uid('in')}${ext}`);
        await fsp.writeFile(tempInput, payload);
        ownsTempInput = true;
      } else {
        const st = await fsp.stat(tempInput).catch(() => null);
        if (!st || st.size < 16) {
          throw Object.assign(new Error('Áudio gravado vazio ou muito curto'), { statusCode: 400, code: 'INVALID_AUDIO_PAYLOAD' });
        }
      }

      const rawLabel = String(options.name || '').trim();
      const baseSlug = cleanFileName(rawLabel || `locucao-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`)
        .replace(/\.(wav|webm|ogg|mp3|m4a|aac|flac)$/i, '') || 'locucao';
      const storedName = `${uid('vo')}_${baseSlug}.wav`;
      const destPath = path.join(paths.raw, storedName);
      const partPath = `${destPath}.${process.pid}.${Date.now()}.part.wav`;

      try {
        await runExecutable(
          'ffmpeg',
          ['-hide_banner', '-loglevel', 'error', '-y', '-i', tempInput, '-vn', '-map', '0:a:0', '-ar', '48000', '-c:a', 'pcm_s16le', partPath],
          { timeout: 120000 }
        );
        await fsp.rename(partPath, destPath);
      } catch (err) {
        await fsp.rm(partPath, { force: true }).catch(() => {});
        throw Object.assign(new Error(`Áudio gravado inválido ou incompatível: ${String(err.message || err).slice(0, 180)}`), { statusCode: 400, code: 'INVALID_AUDIO_PAYLOAD' });
      }

      const probed = await this.probeFile(destPath);
      if (!probed.audio || !(probed.duration > 0.02)) {
        await fsp.rm(destPath, { force: true }).catch(() => {});
        throw Object.assign(new Error('Gravação sem áudio válido'), { statusCode: 400, code: 'INVALID_AUDIO_PAYLOAD' });
      }

      await this.listMedia(id);
      const index = this.loadIndex(id);
      const displayName = rawLabel ? rawLabel.slice(0, 100) : baseSlug;
      if (index[storedName]) {
        index[storedName].origin = 'recorded-voiceover';
        index[storedName].recordedAt = new Date().toISOString();
        index[storedName].displayName = displayName;
        if (options.deviceLabel) index[storedName].deviceLabel = String(options.deviceLabel).slice(0, 140);
        this.saveIndex(id, index);
      }

      let waveform = null;
      try { waveform = await this.generateWaveform(id, storedName); } catch {}
      try { require('../project/change-feed').publish(id, 'medias', { mediaName: storedName, origin: 'recorded-voiceover' }); } catch {}

      let voiceTreatment = null;
      if (options.treatVoice) {
        try {
          const vp = require('../voice/voice-processing');
          voiceTreatment = await vp.analyzeAsync([destPath]);
        } catch {}
      }

      let clip = null;
      let timeline = null;
      let revision = null;
      if (options.autoPlace) {
        const { timelineEngine } = require('../timeline/timeline-engine');
        const tlNow = timelineEngine.getTimeline(id);
        let trackId = options.trackId || 'a1';
        if (!tlNow.tracks.some(t => t.id === trackId)) {
          const fallback = tlNow.tracks.find(t => t.type === 'audio' && (t.role === 'voice' || t.id === 'a1')) || tlNow.tracks.find(t => t.type === 'audio');
          if (fallback) trackId = fallback.id;
        }
        const start = Number.isFinite(+options.start) ? Math.max(0, +options.start) : null;
        // nunca sobrepor uma fala existente: se a faixa pedida está ocupada nesse trecho (ou bloqueada),
        // usa outra faixa de voz livre; sem nenhuma, cria uma faixa "Locução" na mesma transação
        const pre = [];
        if (start !== null) {
          const end = start + probed.duration;
          const free = t => t && t.type === 'audio' && !t.locked && !tlNow.clips.some(c => c.trackId === t.id && c.start < end - 0.005 && c.start + c.duration > start + 0.005);
          const wanted = tlNow.tracks.find(t => t.id === trackId);
          if (!free(wanted)) {
            const alt = tlNow.tracks.find(t => t.id !== 'a2' && t.id !== 'a3' && !['music', 'sfx', 'ambience'].includes(t.role) && free(t));
            if (alt) trackId = alt.id;
            else {
              trackId = `avo_${crypto.randomBytes(2).toString('hex')}`;
              pre.push({ type: 'addTrack', trackId, name: 'Locução', trackType: 'audio', role: 'voice' });
            }
          }
        }
        const clipId = uid('clip');
        const op = {
          type: 'addClip',
          clipId,
          trackId,
          mediaName: storedName,
          label: displayName,
          start,
          inPoint: 0,
          duration: probed.duration,
          origin: 'recorded-voiceover',
          ...(voiceTreatment?.chain ? { audio: { voice: { ...voiceTreatment.chain, enabled: true } } } : {})
        };
        const res = timelineEngine.applyOperations(id, [...pre, op], {
          expectedRevision: options.expectedRevision,
          client: options.client || 'web-ui',
          transport: options.transport || 'rest-api',
          tool: 'record_voiceover',
          summary: `Locução gravada "${displayName}" inserida em ${trackId}`
        });
        timeline = res.timeline;
        revision = res.revision;
        clip = timeline.clips.find(c => c.id === clipId) || null;
      }

      storage.recordAudit({
        client: options.client || 'web-ui',
        transport: options.transport || 'rest-api',
        tool: 'record_voiceover',
        projectId: id,
        status: 'ok',
        summary: `Locução gravada importada: ${displayName} (${storedName}, ${probed.duration}s)${clip ? ` -> ${clip.trackId}@${clip.start}s` : ''}`
      });

      const listed = (await this.listMedia(id)).find(m => m.name === storedName) || index[storedName] || { name: storedName };
      return {
        ok: true,
        projectId: id,
        mediaName: storedName,
        media: listed,
        waveformSummary: waveform?.summary || null,
        clip,
        timeline,
        revision,
        voiceTreatment: voiceTreatment ? { chain: voiceTreatment.chain, before: voiceTreatment.before, after: voiceTreatment.after } : null
      };
    } finally {
      if (ownsTempInput && tempInput) await fsp.rm(tempInput, { force: true }).catch(() => {});
    }
  }
}

const mediaService = new MediaService();

module.exports = {
  mediaService,
  MediaService,
  computeQuickFingerprintSync,
  computeFileSha256,
  ALPHA_MEDIA_RE,
  GPU_DECODE_MIN_PIXELS,
  gpuDecodable,
  proxyArgs,
  proxyGpuPlan,
  orientOf,
  renderFilmstrip,
  filmstripInputBytes
};
