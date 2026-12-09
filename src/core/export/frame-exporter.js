'use strict';
const timebase = require('../../engine/timebase');
// RGBA do quadro composto → 4:2:0 BT.709 de vídeo; o caminho direto (planDirect) aplica o mesmo filtro e as mesmas marcas
const BT709_VF = 'scale=in_range=full:out_color_matrix=bt709:out_range=tv,format=yuv420p';
const BT709_TAGS = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
const BT709_VIDEO_ARGS = ['-vf', BT709_VF, ...BT709_TAGS];
const BT709_PRORES_ARGS = ['-vf', BT709_VF.replace('yuv420p', 'yuv422p10le'), ...BT709_TAGS];
// fundo transparente (ProRes 4444): mesma conversão de cor, mantendo o canal alfa
const BT709_ALPHA_ARGS = [
  '-vf', 'scale=in_range=full:out_color_matrix=bt709:out_range=tv,format=yuva444p10le',
  '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'
];

/**
 * Exportação por quadros: decodifica as mídias com FFmpeg, compõe cada quadro com o
 * MESMO compositor usado no preview do editor (compositor.js) e codifica em H.264/MP4.
 * O áudio é mixado por um grafo de filtros do FFmpeg a partir do mesmo modelo de timeline.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const compositor = require('../../engine/compositor');
const { lutService } = require('../color/lut-service');
const { mediaService } = require('../media/media-service');
const { getToolCapabilities, killProcessTree } = require('../../integrations/tool-locator');
const { hdrTransfer, toneMapFilter } = require('../lib/hdr');

let canvasLib = null;
function loadCanvas() {
  if (canvasLib) return canvasLib;
  try {
    canvasLib = require('@napi-rs/canvas');
    require('../fonts').registerBundledFonts(canvasLib);
  } catch (err) {
    throw new Error('Dependência "@napi-rs/canvas" ausente. Execute "npm install" na pasta do Phanes.');
  }
  return canvasLib;
}

const IMAGE_RE = /\.(png|jpg|jpeg|webp|gif)$/i;
// composições do motor criativo e mattes: VP9 com alfa (decodificados pelo libvpx para manter a transparência)
// matte, composição e fundo removido: o mesmo padrão de media-service.ALPHA_MEDIA_RE (aqui literal: o require
// circular durante a carga do núcleo ainda não teria a exportação)
const ALPHA_FILE_RE = /^(creative|matte)_.*\.webm$|-(sem-fundo|lottie)-[a-f0-9]{8}\.webm$/i;
// codecs sem canal alfa (ProRes 4444, PNG, QuickTime RLE etc. podem ter): só estes entram na janela recortada em RGB
const OPAQUE_CODECS = /^(h264|hevc|av1|mpeg4|mpeg[12]video|vp8|vp9|mjpeg|vc1|wmv[123]|h263|theora|dvvideo|msmpeg4v\d)$/;
const even = n => Math.max(2, Math.round(n / 2) * 2);

// Threads de cada decodificador (0 = o FFmpeg decide). Os trechos em paralelo ajustam isto no processo de cada trecho.
let DECODE_THREADS = Math.max(0, Math.min(16, Number(process.env.CREATIVE_STUDIO_EXPORT_DECODE_THREADS) || 0));
// Quadros decodificados que cada processo FFmpeg pode adiantar antes da contrapressão.
const READ_AHEAD = Math.max(2, Math.min(16, Number(process.env.CREATIVE_STUDIO_EXPORT_READAHEAD) || 3));

/** Filtro do decodificador: quadros no ritmo da exportação, já no tamanho de tela (usado também pelo caminho direto). */
function decodeFilter({ fps, width, height, crop = null, lut = null, tone = '' }) {
  return (crop
    ? `fps=${fps},crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1,scale=${width}:${height}:flags=bicubic:param0=0.3333:param1=0.3333`
    : `fps=${fps},scale=${width}:${height}:flags=lanczos`) + (tone ? `,${tone}` : '') + (lut ? `,format=rgba,${lut.filter}` : '') + ',setsar=1';
}

/* ---------- Decodificação na GPU ----------
 * Mídia pesada (acima de 1080p: o 4K60 HEVC do celular, 1440p) decodifica no NVDEC. Em 'cuda' o quadro fica na GPU,
 * que o reduz (scale_cuda, Lanczos) e o gira (transpose_cuda: o giro que o autorotate do FFmpeg daria, que não roda em
 * quadro da GPU; media-service › orientOf), e só o quadro já no tamanho de tela desce para a CPU (NV12) e vira RGBA.
 * Num 4K60 de 30 s: ~102 s de CPU no software, ~13 s assim. Em 'cuda-dl' e 'd3d11-dl' a GPU só decodifica e o resto é
 * a cadeia de software de sempre, igual pixel a pixel (janela recortada, giro sem matriz conhecida, GPU sem CUDA).
 * Se o FFmpeg com a GPU falha, o mesmo trecho é refeito no software e a GPU fica de lado neste processo por 10 min.
 * CREATIVE_STUDIO_HWDEC=0 desliga; =cuda | cuda-dl | d3d11-dl força o modo, também em mídia leve (verificadores).
 */
let hwdecOffUntil = 0;
function hwdecDisable() { hwdecOffUntil = Date.now() + 10 * 60 * 1000; }
const hwdecAllowed = () => Date.now() >= hwdecOffUntil && process.env.CREATIVE_STUDIO_HWDEC !== '0';

/**
 * Como decodificar a mídia `info` (item do índice / mediaTable) para o `spec` do clipe: { mode, orient } ou null
 * (software). Só o que a GPU decodifica de fato e onde compensa: a partida do CUDA custa ~0,2 s por decodificador,
 * que um 1080p H.264 não devolve.
 */
function hwDecodeFor(info, spec = {}) {
  if (!info || !hwdecAllowed() || spec.stab) return null;
  const forced = ['cuda', 'cuda-dl', 'd3d11-dl'].includes(process.env.CREATIVE_STUDIO_HWDEC) ? process.env.CREATIVE_STUDIO_HWDEC : null;
  const hw = getToolCapabilities().ffmpeg?.hwaccel || {};
  // codec, formato e tamanho que o NVDEC lê (media-service › gpuDecodable; a mediaTable não traz `video` nem o nome)
  const ms = require('../media/media-service');
  if (!ms.gpuDecodable({ ...info, video: true, name: info.name || path.basename(info.file || '') })) return null;
  if (!forced && (Number(info.codedWidth) || 0) * (Number(info.codedHeight) || 0) <= ms.GPU_DECODE_MIN_PIXELS) return null;
  // a GPU gira o quadro com o orient sondado; sem ele (ângulo torto, item antigo) a GPU só decodifica
  const orientKnown = typeof info.orient === 'string';
  if (forced === 'cuda-dl' || forced === 'd3d11-dl') return { mode: forced, orient: '' };
  if (hw.cuda || forced === 'cuda') return !spec.crop && orientKnown && !hdrTransfer(info) ? { mode: 'cuda', orient: info.orient } : { mode: 'cuda-dl', orient: '' };
  return hw.d3d11va ? { mode: 'd3d11-dl', orient: '' } : null;
}

/**
 * Entrada e filtro do decodificador de um clipe: { pre (opções antes do -i), vf }. Sem `hw` é decodeFilter com o
 * autorotate do FFmpeg. Em 'cuda' a GPU reduz na orientação do arquivo e gira o quadro pequeno; o NV12 que desce vira
 * RGBA pelo mesmo scale (só a conversão: o tamanho já é o de tela). Mesma cadeia no decodificador dos trechos
 * compostos e no caminho direto, então os dois continuam dando os mesmos quadros.
 * Com a GPU o decodificador fica com uma thread (o NVDEC decodifica; as threads de quadro do FFmpeg só guardavam quadros
 * em voo): mesma velocidade e ~180–300 MB a menos por processo num 4K HEVC (560 → 382 MB em 'cuda', 616 → 319 em 'cuda-dl').
 */
function decodeChain({ fps, width, height, crop = null, lut = null, hw = null, tone = '' }) {
  const threads = DECODE_THREADS ? [] : ['-threads', '1'];
  if (hw?.mode === 'cuda' && !tone) {
    const turned = /^c?clock/.test(hw.orient); // transpose: largura e altura trocam
    const gw = turned ? height : width, gh = turned ? width : height;
    return {
      pre: [...threads, '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-extra_hw_frames', '3'],
      vf: `fps=${fps},scale_cuda=${gw}:${gh}:interp_algo=lanczos:format=nv12${hw.orient ? `,transpose_cuda=dir=${hw.orient}` : ''},hwdownload,format=nv12,`
        + `scale=${width}:${height}:flags=lanczos${lut ? `,format=rgba,${lut.filter}` : ''},setsar=1`
    };
  }
  return { pre: hw ? [...threads, '-hwaccel', hw.mode === 'd3d11-dl' ? 'd3d11va' : 'cuda'] : [], vf: decodeFilter({ fps, width, height, crop, lut, tone }) };
}

/** Lê quadros RGBA crus de um processo FFmpeg com contrapressão. */
class RawVideoDecoder {
  constructor({ file, startSource, fps, width, height, crop = null, lut = null, hw = null, tone = '' }) {
    this.file = file;
    this.startSource = Math.max(0, startSource);
    this.fps = fps;
    this.width = width;
    this.height = height;
    this.crop = crop;
    this.lut = lut;
    this.hw = hw;
    this.tone = tone;
    this.hwFailed = null; // texto do erro quando a GPU falhou e o decodificador seguiu no software
    this.frameSize = width * height * 4;
    this.chunks = [];
    this.buffered = 0;
    this.ended = false;
    this.readCount = 0;
    this.waiter = null;
    const { createCanvas } = loadCanvas();
    this.canvas = createCanvas(width, height);
    this.ctx = this.canvas.getContext('2d');
    this.hasFrame = false;
    if (!getToolCapabilities().ffmpeg.path) throw new Error('FFmpeg local não encontrado para decodificar o vídeo');
    this.spawn(this.startSource);
  }

  spawn(from) {
    const { pre, vf } = decodeChain({ fps: this.fps, width: this.width, height: this.height, crop: this.crop, lut: this.lut, hw: this.hw, tone: this.tone });
    const proc = this.proc = spawn(getToolCapabilities().ffmpeg.path, [
      '-hide_banner', '-loglevel', 'error', ...(DECODE_THREADS ? ['-threads', String(DECODE_THREADS)] : []), ...pre, '-ss', from.toFixed(9),
      // FFmpeg's native VP9 decoder discards alpha. Browser and export must both
      // preserve the transparent frames produced by Open Creative Engine.
      ...(ALPHA_FILE_RE.test(path.basename(this.file)) ? ['-c:v', 'libvpx-vp9'] : []),
      '-i', this.file, '-an', '-sn',
      // com crop: recorta a janela visível (posição e medida pares, na grade do croma: ímpar desalinhava a cor do
      // brilho) e a amplia no tamanho de tela numa passada só do 4:2:0 para RGBA, com a cúbica de Mitchell, a mesma
      // do 'high' do Skia. Sai a ~45 dB do caminho antigo em gravação real; a diferença é o croma interpolado em vez
      // de repetido. Converter para RGB planar antes dava ~50 dB, mas 2,5× a CPU do decodificador (fora do SIMD).
      // LUT de cor (color.lut): lut3d trilinear depois do scale, a mesma interpolação da textura 3D do preview; o .cube
      // assado é lido pelo nome com cwd na pasta dele (nenhum caminho do usuário entra no filtro)
      '-vf', vf,
      '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', this.hw ? 'pipe' : 'ignore'], ...(this.lut?.cwd ? { cwd: this.lut.cwd } : {}) });
    let err = '';
    proc.stderr?.on('data', d => { if (err.length < 4000) err += d.toString('utf8'); }); // o começo diz por que a GPU não abriu
    proc.stdout.on('data', chunk => {
      if (proc !== this.proc) return;
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      if (this.buffered > this.frameSize * READ_AHEAD) proc.stdout.pause();
      this.wake();
    });
    // o fim vem do 'close' (com o código de saída): o 'end' do stdout chega antes e não diria se a GPU falhou
    proc.on('error', () => { if (proc === this.proc) { this.ended = true; this.wake(); } });
    proc.on('close', code => {
      if (proc !== this.proc || this.ended) return;
      if (code !== 0 && this.hw) {
        // GPU falhou (driver, dispositivo sumiu, formato que o NVDEC não lê): segue no software do quadro seguinte
        const got = this.readCount + Math.floor(this.buffered / this.frameSize);
        let keep = got - this.readCount, bytes = keep * this.frameSize;
        const kept = [];
        for (const c of this.chunks) { if (bytes <= 0) break; const part = c.length <= bytes ? c : c.subarray(0, bytes); kept.push(part); bytes -= part.length; }
        this.chunks = kept; this.buffered = keep * this.frameSize;
        const lines = err.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        this.hwFailed = (lines.find(l => /cuInit|CUDA_ERROR|hwaccel|device/i.test(l)) || lines.at(-1) || `código ${code}`).slice(0, 300);
        hwdecDisable();
        this.hw = null;
        this.spawn(this.startSource + got / this.fps);
        return;
      }
      this.ended = true; this.wake();
    });
  }

  wake() {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
  }

  async readFrame() {
    while (this.buffered < this.frameSize) {
      if (this.ended) return null;
      await new Promise(resolve => { this.waiter = resolve; });
    }
    // um buffer só, reaproveitado: seekTo usa apenas o último quadro lido (8 MB novos por quadro custavam faltas de página)
    const out = this.frameBuf || (this.frameBuf = Buffer.allocUnsafeSlow(this.frameSize));
    let filled = 0;
    while (filled < this.frameSize) {
      const head = this.chunks[0];
      const need = this.frameSize - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, filled, 0, need);
        this.chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.buffered -= this.frameSize;
    if (this.buffered < this.frameSize * (READ_AHEAD - 1) && this.proc.stdout.isPaused()) this.proc.stdout.resume();
    return out;
  }

  /** Avança até o quadro correspondente ao tempo de origem pedido e o deixa no canvas. */
  async seekTo(sourceTime) {
    const target = Math.max(0, Math.round((sourceTime - this.startSource) * this.fps)) + 1;
    let last = null;
    while (this.readCount < target) {
      const buf = await this.readFrame();
      if (!buf) break; // fim da mídia: mantém o último quadro (congela)
      last = buf;
      this.readCount++;
    }
    if (last) {
      const { ImageData } = loadCanvas();
      this.ctx.putImageData(new ImageData(new Uint8ClampedArray(last.buffer, last.byteOffset, this.frameSize), this.width, this.height), 0, 0);
      this.hasFrame = true;
    }
    return this.hasFrame;
  }

  /** O pedido está atrás do que já foi lido? (exige reinício do decodificador) */
  isBehind(sourceTime) {
    const target = Math.round((sourceTime - this.startSource) * this.fps) + 1;
    return target < this.readCount - 1 || sourceTime < this.startSource - 0.5 / this.fps;
  }

  close() {
    this.ended = true;
    try { this.proc.stdout.destroy(); } catch {}
    // o decodificador é um FFmpeg só, sem processos filhos: encerrá-lo direto basta. O taskkill /T do
    // killProcessTree segurava a thread ~190 ms por fechamento (até com o processo já encerrado), a cada
    // clipe na exportação e a cada miniatura de projeto (medido em 2026-12-07)
    const p = this.proc;
    if (p && p.exitCode === null && p.signalCode === null) { try { p.kill('SIGKILL'); } catch { killProcessTree(p); } }
    this.wake();
  }
}

/** Fornece os quadros de origem (vídeo/imagem) que o compositor pede. */
class FrameSource {
  constructor(projectId, timeline, { width, height, fps, prefetch, media = null, region = false, stabilized = null, hwdec = false }) {
    this.projectId = projectId;
    this.timeline = timeline;
    this.out = { width, height, fps, prefetch, region: region && process.env.CREATIVE_STUDIO_EXPORT_REGION !== '0' };
    // decodificação na GPU (hwDecodeFor): só a exportação pede; o quadro avulso (renderStill) fica no software
    this.hwdec = hwdec;
    this.hwStats = { gpu: 0, failed: 0, error: null };
    this.media = media; // { nome: { file, width, height, rotation, sar } } — já resolvido pelo processo principal
    // clipe → { file, offset } do vídeo estabilizado. A exportação já garantiu os derivados (prepareTimeline); fora dela
    // (render_frame, verificadores), null = usa o derivado só se já estiver pronto
    this.stabilized = stabilized;
    this.specs = new Map(); // clipe → como decodificar (decodeSpec)
    this.decoders = new Map();
    this.images = new Map();
    this.current = new Map();
    this.files = new Map();
    this.started = 0;
    this.prefetched = 0;
    this.upcoming = new Set();
    this.visualTracks = new Set((timeline.tracks || []).filter(tr => tr.type !== 'audio' && !tr.hidden).map(tr => tr.id));
  }

  /**
   * Abre antes o decodificador dos clipes que entram em breve. Sem isso, cada corte espera o FFmpeg
   * abrir o arquivo, buscar o ponto e decodificar o primeiro quadro (centenas de ms por corte),
   * enquanto o quadro anterior já estava pronto. O decodificador adiantado preenche só o buffer
   * limitado (3 quadros) e fica parado pela contrapressão até o clipe entrar.
   */
  prefetch(t, lookahead = 1.0) {
    for (const clip of this.timeline.clips || []) {
      const ahead = clip.start - t;
      if (ahead <= 0 || ahead > lookahead) continue;
      if (!clip.mediaName || clip.compound || clip.type === 'text' || clip.type === 'caption' || clip.type === 'audio' || clip.disabled) continue;
      if (!this.visualTracks.has(clip.trackId) || IMAGE_RE.test(clip.mediaName) || this.decoders.has(clip.id)) continue;
      const file = this.resolve(clip.mediaName);
      if (!file) continue;
      const at = this.decodeAt(clip, file, compositor.sourceTime(clip, 0));
      this.decoders.set(clip.id, this.openDecoder(this.decodeSpec(clip), at.file, at.t));
      this.upcoming.add(clip.id);
      this.prefetched++;
    }
  }

  resolve(mediaName) {
    if (!this.files.has(mediaName)) {
      let file = null;
      if (this.media) file = this.media[mediaName]?.file || null;
      else try { file = mediaService.resolveMediaFile(this.projectId, mediaName); } catch {}
      this.files.set(mediaName, file);
    }
    return this.files.get(mediaName);
  }

  /** Tamanho do quadro decodificado. width/height da mídia são as de exibição (o FFmpeg gira o celular em pé antes do scale). */
  decodeSize(clip) {
    const info = (this.media ? this.media[clip.mediaName] : mediaService.lookupMediaSync(this.projectId, clip.mediaName)) || {};
    const sw = info.width || clip.mediaWidth || this.out.width;
    const sh = info.height || clip.mediaHeight || this.out.height;
    let maxScale = Number(clip.transform?.scale) || 1;
    for (const k of clip.keyframes?.scale || []) maxScale = Math.max(maxScale, k.v);
    maxScale *= Math.max(1, ...(clip.keyframes?.['camera.zoom'] || []).map(k => k.v));
    let k = Math.min(2.5, Math.max(1, maxScale));
    const contain = Math.min(this.out.width / sw, this.out.height / sh);
    const cover = Math.max(this.out.width / sw, this.out.height / sh);
    const base = clip.transform?.fit === 'cover' ? cover : contain;
    const f = Math.min(1, base * k);
    return { width: even(sw * f), height: even(sh * f) };
  }

  /**
   * Como decodificar o clipe. Na exportação (region), quando a mídia aparece ampliada, reduzida ou só em parte
   * (corte 9:16 de um vídeo 16:9, picture-in-picture), o FFmpeg recorta a janela da mídia que chega a aparecer e
   * já a entrega no tamanho de tela, e o compositor a copia 1:1. Antes o quadro inteiro era decodificado e o Skia o
   * reamostrava a cada quadro (cerca de 26 ms por quadro num corte 9:16 de 1080p). Fica no caminho antigo o que lê
   * a mídia inteira ou não mapeia 1:1 (sujeito recortado, chroma key, inclinação, giro, "fill", escala que varia),
   * a mídia que pode ter alfa (a janela sai em RGB) e a de pixel não quadrado (o recorte cairia errado). A girada só
   * nos metadados (celular em pé) entra: o FFmpeg gira antes do crop, então a janela é medida em pé, nas dimensões
   * de exibição. CREATIVE_STUDIO_EXPORT_REGION=0 volta ao quadro inteiro.
   */
  decodeSpec(clip) {
    let spec = this.specs.get(clip.id);
    if (!spec) {
      const base = this.decodeSize(clip);
      spec = base;
      if (this.out.region) { try { spec = this.regionSpec(clip, base) || base; } catch { spec = base; } }
      const lut = clip.color?.enabled !== false && clip.color?.lut?.name && !clip.color.lut.id && !this.out.bypassAllVisual ? require('../color/color-grade').decodeFilter(this.projectId, clip) : null;
      if (lut) spec = { ...spec, lut };
      const stab = this.stabFor(clip);
      if (stab) spec = { ...spec, stab };
      const tone = toneMapFilter(this.infoOf(clip.mediaName));
      if (tone) spec = { ...spec, tone };
      const hw = this.hwdec ? hwDecodeFor(this.infoOf(clip.mediaName), spec) : null;
      if (hw) spec = { ...spec, hw };
      this.specs.set(clip.id, spec);
    }
    return spec;
  }

  infoOf(mediaName) {
    try { return (this.media ? this.media[mediaName] : mediaService.lookupMediaSync(this.projectId, mediaName)) || null; } catch { return null; }
  }

  /** Abre o decodificador de um clipe (com a GPU que o spec pedir) e conta o uso e as falhas da GPU. */
  openDecoder(spec, file, startSource) {
    const dec = new RawVideoDecoder({ ...spec, file, startSource, fps: this.out.fps, hw: hwdecAllowed() ? spec.hw || null : null });
    if (dec.hw) this.hwStats.gpu++;
    this.started++;
    return dec;
  }

  closeDecoder(dec) {
    if (dec.hwFailed) { this.hwStats.failed++; this.hwStats.error = dec.hwFailed; }
    dec.close();
  }

  /** Vídeo estabilizado do clipe: o derivado (mesmas dimensões de exibição) começa em `offset` s da mídia. */
  stabFor(clip) {
    if (!clip.video?.stabilize) return null;
    if (this.stabilized) return this.stabilized[clip.id] || null;
    try { return require('../media/stabilize').readySync(this.projectId, clip); } catch { return null; }
  }

  /** Arquivo e instante a decodificar para o instante `st` da mídia original. */
  decodeAt(clip, file, st) {
    const s = this.decodeSpec(clip).stab;
    return s ? { file: s.file, t: Math.max(0, st - s.offset) } : { file, t: st };
  }

  regionSpec(clip, base) {
    const tl = this.timeline;
    const tr = clip.transform || {};
    if (clip.subject || clip.chromaKey?.enabled || tr.fit === 'fill' || clip.compositionId || clip.sceneMedia) return null;
    // a janela sai em RGB sem alfa: mídia que pode ter transparência fica no caminho antigo (que preserva o alfa)
    if (ALPHA_FILE_RE.test(path.basename(this.resolve(clip.mediaName) || ''))) return null;
    // o recorte de sujeito desenha a mídia-fonte inteira com o mesmo mapeamento da máscara
    for (const c of tl.clips || []) {
      if (!c.subject) continue;
      const src = (tl.clips || []).find(o => o.id === c.subject.sourceClipId);
      if (src && (src.id === clip.id || src.mediaName === clip.mediaName)) return null;
    }
    const info = (this.media ? this.media[clip.mediaName] : mediaService.lookupMediaSync(this.projectId, clip.mediaName)) || {};
    const mw = Number(info.width), mh = Number(info.height);
    // dimensões de exibição (já em pé); o recorte do FFmpeg cai depois do giro. Item antigo que não chegou a ganhar
    // as de exibição (sem codedWidth: a sondagem de ensureGeometry falhou) e pixel não quadrado ficam no caminho antigo
    if (!(mw > 0 && mh > 0) || info.sar || !(info.codedWidth > 0)) return null;
    if (info.videoCodec && !OPAQUE_CODECS.test(info.videoCodec)) return null;
    const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
    const lim = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const W = tl.settings.width, H = tl.settings.height, OW = this.out.width, OH = this.out.height;
    const vp = compositor.viewport(tl, { width: OW, height: OH });
    const { bw, bh } = compositor.mediaBox(clip, { width: mw, height: mh }, W, H);
    const cl = lim(num(tr.cropLeft), 0, 0.95), cr = lim(num(tr.cropRight), 0, 0.95 - cl);
    const ct = lim(num(tr.cropTop), 0, 0.95), cb = lim(num(tr.cropBottom), 0, 0.95 - ct);
    let fxBlur = 0;
    for (const f of clip.effects || []) if (f.enabled !== false && f.type === 'blur') fxBlur += num(f.amount, 50) / 100 * 30;
    // cada quadro em que o clipe aparece, inclusive a cauda das transições sobrepostas (desenhada além do fim dele)
    const fps = this.out.fps || 30;
    let end = clip.start + clip.duration;
    for (const c of tl.clips || []) {
      if (c !== clip && c.trackId === clip.trackId && Math.abs(c.start - end) < 0.05 && num(c.transitionIn?.duration) > 0) end = Math.max(end, c.start + num(c.transitionIn.duration));
    }
    const i0 = Math.floor(clip.start * fps), i1 = Math.ceil(end * fps);
    if (i1 - i0 > 216000) return null; // mais de 2 h num clipe só: não vale a varredura
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity, n = 0;
    const scales = new Map();
    // com desfoque de movimento, as amostras do obturador aberto também precisam caber na janela
    const mb = clip.motionBlur ? require('../../engine/motion').normalizeBlur(clip.motionBlur) : null;
    const half = mb ? mb.shutter / 720 / fps : 0;
    const offsets = half ? [0, -half, half] : [0];
    for (let i = i0; i <= i1; i++) {
      for (const layer of offsets.flatMap(o => compositor.collectLayers(tl, i / fps + o))) {
        if (layer.clip.id !== clip.id) continue;
        const st = compositor.evalState(tl, layer);
        if (st.alpha <= 0.001) continue;
        if (Math.abs(st.rotation) >= 0.01 || Math.abs(compositor.prop(clip, 'tiltX', layer.localT)) > 0.05 || Math.abs(compositor.prop(clip, 'tiltY', layer.localT)) > 0.05) return null;
        const D = vp.S * Math.max(0.001, st.scale * st.sm); // pixels de tela por unidade da caixa
        const L = vp.ox + vp.S * (W / 2 + st.x + st.dx) - D * bw / 2;
        const T = vp.oy + vp.S * (H / 2 + st.y + st.dy) - D * bh / 2;
        const k = Math.round(D * bw / mw * 1e4) / 1e4; // pixels de tela por pixel da mídia
        scales.set(k, (scales.get(k) || 0) + 1);
        n++;
        // parte da caixa (já com o recorte do clipe) que cai na tela, com folga para o desfoque e o arredondamento
        const m = 3 * (st.blur + fxBlur) * vp.S + 3;
        const x0 = Math.max(L + cl * D * bw, -m), x1 = Math.min(L + (1 - cr) * D * bw, OW + m);
        const y0 = Math.max(T + ct * D * bh, -m), y1 = Math.min(T + (1 - cb) * D * bh, OH + m);
        if (x1 <= x0 || y1 <= y0) continue;
        u0 = Math.min(u0, (x0 - L) / (D * bw)); u1 = Math.max(u1, (x1 - L) / (D * bw));
        v0 = Math.min(v0, (y0 - T) / (D * bh)); v1 = Math.max(v1, (y1 - T) / (D * bh));
      }
    }
    if (!n || !(u1 > u0) || !(v1 > v0)) return null;
    let k = 0, most = 0;
    for (const [s, c] of scales) if (c > most) { most = c; k = s; }
    if (most < n / 2) return null; // escala que muda o tempo todo: quase nenhum quadro sairia 1:1
    u0 = Math.max(0, u0); v0 = Math.max(0, v0); u1 = Math.min(1, u1); v1 = Math.min(1, v1);
    // o caminho antigo já copia 1:1 e quase a mídia inteira aparece: nada a ganhar
    if (Math.abs(k * mw / base.width - 1) < 0.002 && (u1 - u0) * (v1 - v0) > 0.9) return null;
    // janela em pixels inteiros da mídia, em posição e medida pares (na grade do croma 4:2:0; ímpar desalinharia a
    // cor do brilho), cuja medida × k dá (quase) um inteiro: a cópia 1:1 não acumula erro na borda
    const span = (a, b, size) => {
      const step = size % 2 ? 1 : 2;
      let p = Math.max(0, Math.floor(a * size));
      p -= p % step;
      let need = Math.min(size, Math.ceil(b * size)) - p;
      need += need % step;
      let len = Math.min(need, size), err = Infinity;
      for (let c = len; c <= Math.min(size, need + 16); c += step) {
        const e = Math.abs(c * k - Math.round(c * k));
        if (e < err - 1e-9) { err = e; len = c; }
      }
      p = Math.min(p, size - len);
      p -= p % step;
      return { p, len, px: Math.max(2, Math.round(len * k)) };
    };
    const sx = span(u0, u1, mw), sy = span(v0, v1, mh);
    // reamostrar custa por pixel de saída (~12 ms/MP no Skia) e copiar a janela maior, ~1,5 ms/MP: ainda compensa
    // com a janela até 3× a tela (transições que deslizam ou afastam a mídia alargam a união das janelas)
    if (sx.px * sy.px > 3 * OW * OH) return null;
    return {
      width: sx.px, height: sy.px,
      crop: { x: sx.p, y: sy.p, w: sx.len, h: sy.len },
      region: { x: sx.p / mw, y: sy.p / mh, w: sx.len / mw, h: sy.len / mh },
      natural: { width: mw, height: mh }
    };
  }

  async prepare(layers, t = null) {
    this.current.clear();
    if (t !== null && this.out.prefetch !== false) this.prefetch(t);
    const needed = new Set();
    for (const layer of layers) {
      const clip = layer.clip;
      // composto: só a mixagem de som (a imagem é desenhada a partir dos clipes de dentro, que vêm como camadas próprias)
      if (!clip.mediaName || clip.compound || clip.type === 'text' || clip.type === 'caption') continue;
      const file = this.resolve(clip.mediaName);
      if (!file) throw new Error(`Mídia não encontrada no clipe ${clip.id}: ${clip.mediaName}`);
      if (IMAGE_RE.test(clip.mediaName)) {
        const ref = clip.color?.enabled !== false && clip.color?.lut?.name && !clip.color.lut.id && !this.out.bypassAllVisual ? clip.color.lut : null;
        const key = ref ? `${clip.mediaName}|${ref.name}|${ref.intensity ?? 1}` : clip.mediaName;
        if (!this.images.has(key)) {
          try {
            const img = await loadCanvas().loadImage(file);
            this.images.set(key, ref ? lutImage(this.projectId, img, ref) : { image: img, width: img.width, height: img.height });
          } catch { this.images.set(key, null); }
        }
        const im = this.images.get(key);
        if (im) this.current.set(clip.id, im);
        continue;
      }
      needed.add(clip.id);
      const spec = this.decodeSpec(clip);
      const at = this.decodeAt(clip, file, compositor.sourceTime(clip, layer.localT));
      const st = at.t;
      let dec = this.decoders.get(clip.id);
      if (dec && dec.isBehind(st)) { this.closeDecoder(dec); dec = null; }
      if (!dec) {
        dec = this.openDecoder(spec, at.file, st);
        this.decoders.set(clip.id, dec);
      }
      this.upcoming.delete(clip.id);
      if (await dec.seekTo(st)) {
        this.current.set(clip.id, spec.region
          ? { image: dec.canvas, width: spec.natural.width, height: spec.natural.height, region: spec.region }
          : { image: dec.canvas, width: dec.width, height: dec.height });
      }
      else if (clip.compositionId) throw new Error(`Não foi possível decodificar a composição no clipe ${clip.id}`);
    }
    for (const [id, dec] of this.decoders) {
      if (needed.has(id)) continue;
      // decodificador adiantado de um clipe que ainda não entrou: mantém (até o clipe começar)
      if (this.upcoming.has(id) && t !== null) {
        const c = (this.timeline.clips || []).find(x => x.id === id);
        if (c && c.start > t) continue;
      }
      this.closeDecoder(dec); this.decoders.delete(id); this.upcoming.delete(id);
    }
  }

  getFrame(clip, _sourceTime, layer) {
    const f = this.current.get(clip.id) || null;
    if (!f || !f.region || !layer) return f;
    // posição e escala paradas em volta deste instante: a cópia 1:1 cai no pixel inteiro. Em movimento fica a
    // posição fracionária (bilinear), senão um movimento lento andaria em degraus de 1 px.
    const lt = layer.localT, dt = 1 / (this.out.fps || 30);
    let snap = true;
    for (const name of ['x', 'y', 'scale']) {
      if (!(clip.keyframes?.[name]?.length > 1)) continue;
      const v = compositor.prop(clip, name, lt);
      if (Math.abs(compositor.prop(clip, name, lt - dt) - v) > 1e-3 || Math.abs(compositor.prop(clip, name, lt + dt) - v) > 1e-3) { snap = false; break; }
    }
    return { ...f, snap };
  }

  close() {
    for (const dec of this.decoders.values()) this.closeDecoder(dec);
    this.decoders.clear();
  }
}

/** Imagem parada com a LUT (uma vez por imagem e LUT): a mesma tabela trilinear da exportação de vídeo. */
function lutImage(projectId, img, ref) {
  const L = require('../../engine/color-lut');
  const { createCanvas } = loadCanvas();
  const cv = createCanvas(img.width, img.height), cx = cv.getContext('2d');
  cx.drawImage(img, 0, 0);
  try {
    const lut = L.bake(require('../color/color-grade').read(projectId, ref.name), ref.intensity ?? 1);
    const data = cx.getImageData(0, 0, img.width, img.height);
    L.applyToRGBA(data.data, lut);
    cx.putImageData(data, 0, 0);
  } catch { /* LUT ausente: a imagem sai sem ela */ }
  return { image: cv, width: img.width, height: img.height };
}

function makeEnv(source, width, height, extra = {}) {
  const { createCanvas } = loadCanvas();
  const scratch = {};
  return {
    width,
    height,
    getFrame: (clip, sourceTime, layer) => source.getFrame(clip, sourceTime, layer),
    getLut: extra.getLut || null,
    getTrack: extra.getTrack || null,
    transparent: extra.transparent === true,
    createCanvas: (w, h) => createCanvas(w, h),
    scratch: (name, w = width, h = height) => {
      const key = w === width && h === height ? name : `${name}:${w}x${h}`;
      return scratch[key] || (scratch[key] = createCanvas(w, h));
    },
    smoothing: 'high'
  };
}

/* ---------- Áudio ---------- */

function atempoChain(speed, preservePitch = true, sampleRate = 48000) {
  if (!preservePitch) return [`asetrate=${sampleRate * speed}`, `aresample=${sampleRate}`];
  const parts = [];
  let s = speed;
  while (s > 2.0001) { parts.push('atempo=2.0'); s /= 2; }
  while (s < 0.4999) { parts.push('atempo=0.5'); s /= 0.5; }
  if (Math.abs(s - 1) > 0.001) parts.push(`atempo=${s.toFixed(4)}`);
  return parts;
}

/**
 * Volume por keyframes como expressão do FFmpeg em função de t (tempo local do clipe): linear e hold exatos; as
 * outras curvas (ease, spring, bezier...) viram trechos lineares a cada ~1/40 s, a mesma curva que o preview toca
 * (compositor.prop). Orçamento de 400 trechos para a expressão não crescer demais.
 */
function volumeExpr(list, scale) {
  const motion = require('../../engine/motion');
  const f = v => (v * scale).toFixed(4);
  const pts = [];
  let budget = 400;
  for (let i = 0; i < list.length - 1; i++) {
    const a = list[i], b = list[i + 1];
    const span = Math.max(0.001, b.t - a.t);
    if (a.e === 'hold') { pts.push({ t: a.t, v: a.v, hold: true }); continue; }
    if (!a.e || a.e === 'linear') { pts.push({ t: a.t, v: a.v }); continue; }
    const n = Math.max(2, Math.min(48, Math.ceil(span * 40), budget));
    budget = Math.max(2, budget - n);
    for (let k = 0; k < n; k++) pts.push({ t: a.t + (span * k) / n, v: a.v + (b.v - a.v) * motion.ease(a.e, k / n) });
  }
  const last = list[list.length - 1];
  pts.push({ t: last.t, v: last.v });
  let expr = f(last.v);
  for (let i = pts.length - 2; i >= 0; i--) {
    const a = pts[i], b = pts[i + 1];
    const span = Math.max(0.0001, b.t - a.t);
    const seg = a.hold ? f(a.v) : `(${f(a.v)}+(${f(b.v - a.v)})*(t-${a.t.toFixed(4)})/${span.toFixed(4)})`;
    expr = `if(lt(t,${b.t.toFixed(4)}),${seg},${expr})`;
  }
  return `if(lt(t,${list[0].t.toFixed(4)}),${f(list[0].v)},${expr})`;
}

const MICROFADE = 0.006;
/**
 * Fade mínimo (6 ms) em cada borda de clipe com som, para o corte não estalar. Borda colada num
 * vizinho que continua a mesma origem sem salto (uma divisão não aparada) fica sem fade: ali o som
 * é contínuo e um fade abriria um buraco audível. `settings.audioMicrofades: false` desliga.
 */
function edgeMicrofades(timeline, clip) {
  if (timeline.settings?.audioMicrofades === false) return { in: 0, out: 0 };
  const plain = c => !c.speedRamp && !c.freeze && !c.reversedFrom;
  const speed = c => Number(c.speed) || 1;
  const seamless = (a, b) => a.mediaName === b.mediaName && plain(a) && plain(b) && speed(a) === speed(b)
    && Math.abs(a.start + a.duration - b.start) < 0.002
    && Math.abs((Number(a.inPoint) || 0) + a.duration * speed(a) - (Number(b.inPoint) || 0)) < 0.002;
  let seamIn = false, seamOut = false;
  for (const o of timeline.clips) {
    if (o.id === clip.id || o.trackId !== clip.trackId || !o.mediaName) continue;
    if (!seamIn && seamless(o, clip)) seamIn = true;
    if (!seamOut && seamless(clip, o)) seamOut = true;
  }
  return { in: seamIn ? 0 : MICROFADE, out: seamOut ? 0 : MICROFADE };
}

function buildAudioGraph(projectId, timeline, total, firstInputIndex, opts = {}) {
  const sampleRate = Number(opts.sampleRate) === 44100 ? 44100 : 48000;
  const inputs = [];
  const filters = [];
  const buses = { voice: [], music: [], other: [] };
  const trackMap = new Map(timeline.tracks.map(t => [t.id, t]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  let n = 0, inputCount = 0;
  for (const clip of timeline.clips) {
    if (!clip.mediaName || clip.type === 'text' || clip.type === 'caption' || IMAGE_RE.test(clip.mediaName)) continue;
    const track = trackMap.get(clip.trackId);
    if (!track || track.muted || clip.muted || clip.audio?.muted) continue;
    if (clip.freeze && !clip.audio?.playDuringFreeze) continue;
    const hasRamp = Boolean(clip.speedRamp && Array.isArray(clip.speedRamp.points) && clip.speedRamp.points.length >= 2);
    if (hasRamp && clip.audio?.muteOnSpeedRamp) continue;
    const info = mediaService.lookupMediaSync(projectId, clip.mediaName);
    if (info && !info.audio) continue;
    let file;
    try { file = mediaService.resolveMediaFile(projectId, clip.mediaName); } catch { continue; }
    // áudio limpo (derivado da mesma faixa, mesmo início e duração): troca só a origem do som
    if (opts.cleanFiles?.has(clip.id)) file = opts.cleanFiles.get(clip.id);
    const trackVol = Number(track.volume ?? 1);
    const baseVol = Number(clip.audio?.volume ?? 1);
    const kf = clip.keyframes?.volume;
    if (!kf?.length && baseVol * trackVol <= 0.0005) continue;
    const start = Math.max(0, Number(clip.start) || 0);
    if (start >= total) continue;

    const dur = Math.min(Number(clip.duration) || 0, total - start);
    if (dur <= 0.01) continue;
    const inP = Math.max(0, Number(clip.inPoint) || 0);
    const mediaDur = Number(info?.duration) || Number(clip.mediaDuration) || 0;
    if (mediaDur > 0 && inP >= mediaDur - 0.005) continue;

    const idx = firstInputIndex + inputCount++;
    const clipNum = n;
    let preLabel = null;
    const chain = [];

    if (hasRamp) {
      if (dur < 0.4) {
        const srcStart = Math.max(0, compositor.sourceTime(clip, 0));
        let srcEnd = Math.max(srcStart + 0.02, compositor.sourceTime(clip, dur));
        if (mediaDur > 0) srcEnd = Math.min(mediaDur, srcEnd);
        if (srcEnd <= srcStart + 0.005) continue;
        const avgSpeed = clamp((srcEnd - srcStart) / Math.max(0.02, dur), 0.1, 16);
        inputs.push('-i', file);
        preLabel = `[${idx}:a:0]`;
        chain.push(
          `atrim=start=${srcStart.toFixed(4)}:end=${srcEnd.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          ...atempoChain(avgSpeed, clip.audio?.preservePitch !== false, sampleRate),
          `apad=whole_dur=${dur.toFixed(4)}`,
          `atrim=0:${dur.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
        );
      } else {
        const safeDur = Math.max(0.05, dur);
        const K = Math.max(4, Math.min(512, Math.ceil(safeDur / 0.25)));
        const segLabels = [];
        const segFilters = [];
        for (let sIdx = 0; sIdx < K; sIdx++) {
          const t0 = (sIdx / K) * safeDur;
          const t1 = ((sIdx + 1) / K) * safeDur;
          const segDur = Math.max(0.02, t1 - t0);
          const src0 = Math.max(0, compositor.sourceTime(clip, t0));
          let src1 = Math.max(src0 + 0.01, compositor.sourceTime(clip, t1));
          if (mediaDur > 0) {
            if (src0 >= mediaDur - 0.005) break;
            src1 = Math.min(mediaDur, src1);
            if (src0 >= src1 - 0.005) break;
          }
          const segSpeed = clamp((src1 - src0) / segDur, 0.1, 16);
          const segLabel = `[ars_${clipNum}_${sIdx}]`;
          const segChain = [
            `atrim=start=${src0.toFixed(4)}:end=${src1.toFixed(4)}`,
            'asetpts=PTS-STARTPTS',
            ...atempoChain(segSpeed, clip.audio?.preservePitch !== false, sampleRate),
            `apad=whole_dur=${segDur.toFixed(9)}`, `atrim=duration=${segDur.toFixed(9)}`,
            `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
          ];
          segFilters.push(`[${idx}:a:0]${segChain.join(',')}${segLabel}`);
          segLabels.push(segLabel);
        }
        if (!segLabels.length) continue;
        inputs.push('-i', file);
        filters.push(...segFilters);
        if (segLabels.length === 1) {
          preLabel = segLabels[0];
        } else {
          const concatLabel = `[arc_${clipNum}]`;
          filters.push(`${segLabels.join('')}concat=n=${segLabels.length}:v=0:a=1${concatLabel}`);
          preLabel = concatLabel;
        }
        chain.push(
          `apad=whole_dur=${safeDur.toFixed(4)}`,
          `atrim=0:${safeDur.toFixed(4)}`,
          'asetpts=PTS-STARTPTS',
          `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
        );
      }
    } else {
      const speed = clamp(Number(clip.speed) || 1, 0.1, 16);
      let endSrc = inP + dur * speed;
      if (mediaDur > 0 && !clip.audio?.loop) endSrc = Math.min(mediaDur, endSrc);
      if (endSrc <= inP + 0.005) continue;
      inputs.push('-i', file);
      preLabel = `[${idx}:a:0]`;
      chain.push(
        `aresample=${sampleRate}`,
        ...(clip.audio?.loop && mediaDur > inP ? [`atrim=start=${inP.toFixed(9)}:end=${mediaDur.toFixed(9)}`, 'asetpts=PTS-STARTPTS', `aloop=loop=-1:size=${Math.round((mediaDur - inP) * sampleRate)}`, `atrim=duration=${(dur * speed).toFixed(9)}`] : [`atrim=start=${inP.toFixed(9)}:end=${endSrc.toFixed(9)}`]),
        'asetpts=PTS-STARTPTS',
        ...atempoChain(speed, clip.audio?.preservePitch !== false, sampleRate),
        ...(clip.freeze ? [`apad=whole_dur=${dur.toFixed(4)}`, `atrim=0:${dur.toFixed(4)}`, 'asetpts=PTS-STARTPTS'] : []),
        `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`
      );
    }

    n++;
    // tratamento de voz (clip.audio.voice): antes do ganho do clipe, para o limiar do compressor seguir a origem medida
    if (clip.audio?.voice?.enabled) chain.push(...require('../voice/voice-processing').filters(clip.audio.voice));
    // timbre igualado a outro clipe (clip.audio.match): EQ estático depois do tratamento de voz
    if (clip.audio?.match) chain.push(...require('../audio/audio-match').filters(clip.audio.match));
    if (kf?.length) chain.push(`volume='${volumeExpr(kf, trackVol)}':eval=frame`);
    else chain.push(`volume=${(baseVol * trackVol).toFixed(4)}`);
    // microfade nos cortes: sem ele, um corte no meio da onda vira estalo
    const micro = edgeMicrofades(timeline, clip);
    const fi = Math.min(dur / 2, Math.max(micro.in, Number(clip.audio?.fadeIn) || 0));
    const fo = Math.min(dur / 2, Math.max(micro.out, Number(clip.audio?.fadeOut) || 0));
    if (fi > 0.005) chain.push(`afade=t=in:st=0:d=${fi.toFixed(3)}`);
    if (fo > 0.005) chain.push(`afade=t=out:st=${Math.max(0, dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
    const pan = Math.max(-1, Math.min(1, Number(clip.audio?.pan) || 0));
    if (Math.abs(pan) > 0.01) chain.push(`pan=stereo|c0=${(pan > 0 ? 1 - pan : 1).toFixed(3)}*c0|c1=${(pan < 0 ? 1 + pan : 1).toFixed(3)}*c1`);
    const delay = Math.round(start * sampleRate);
    if (delay > 0) chain.push(`adelay=${delay}S:all=1`);
    const label = `[au${clipNum}]`;
    filters.push(`${preLabel}${chain.join(',')}${label}`);
    const bus = compositor.audioBus(track, timeline.settings.audioDucking);
    buses[bus].push(label);
  }

  const mix = (labels, out) => {
    // Keep both compressor inputs alive past the rendered end. If FFmpeg reaches
    // EOF on a branch at that boundary, the dry and wet bands can stop matching.
    // The master mix still trims to the requested export range.
    const busDuration = total + 1;
    if (labels.length === 1) filters.push(`${labels[0]}apad=whole_dur=${busDuration},atrim=duration=${busDuration}${out}`);
    else filters.push(`${labels.join('')}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${busDuration},atrim=duration=${busDuration}${out}`);
  };
  const finals = [];
  const duck = timeline.settings.audioDucking;
  if (duck?.enabled && buses.voice.length && buses.music.length) {
    const spec = compositor.duckingSpec ? compositor.duckingSpec(duck) : { mode: 'broadband' };
    mix(buses.voice, '[voicebus]');
    mix(buses.music, '[musicbus]');
    const appendCarveFilters = (musicIn, scIn, musicOut) => {
      const threshold = Math.pow(10, spec.thresholdDb / 20).toFixed(4);
      const carveRatio = (spec.carveRatio || 20).toFixed(1);
      const w = (1 - spec.carveFloor).toFixed(6);
      filters.push(`[${scIn}]asplit=2[${scIn}_1][${scIn}_2]`);
      filters.push(`[${musicIn}]asplit=2[mdry][mbp_src]`);
      filters.push(`[mbp_src]bandpass=f=${spec.carveFreqHz}:t=q:w=${spec.carveQ}:csg=0,asplit=2[mbp_dry][mbp_wet]`);
      filters.push('[mbp_dry]volume=-1[mbp_neg]');
      filters.push(`[mbp_wet][${scIn}_1]sidechaincompress=threshold=${threshold}:ratio=${carveRatio}:attack=${spec.attackMs}:release=${spec.releaseMs}:knee=1:detection=rms[mbp_sc1]`);
      filters.push(`[mbp_sc1][${scIn}_2]sidechaincompress=threshold=${threshold}:ratio=${carveRatio}:attack=${spec.attackMs}:release=${spec.releaseMs}:knee=1:detection=rms[mbp_duck]`);
      filters.push(`[mdry][mbp_neg][mbp_duck]amix=inputs=3:weights='1 ${w} ${w}':normalize=0:duration=longest[${musicOut}]`);
      return threshold;
    };
    if (spec.mode === 'dynamic-eq') {
      filters.push('[voicebus]asplit=2[voiceout][voicesc]');
      appendCarveFilters('musicbus', 'voicesc', 'musicduck');
      finals.push('[voiceout]', '[musicduck]', ...buses.other);
    } else if (spec.mode === 'hybrid') {
      filters.push('[voicebus]asplit=3[voiceout][voicesc_eq][voicesc_bb]');
      const threshold = appendCarveFilters('musicbus', 'voicesc_eq', 'musiccarved');
      const bbRatio = spec.broadbandRatio.toFixed(1);
      const bbFloor = spec.broadbandFloor;
      filters.push('[musiccarved]asplit=2[musicdry][musicwet]');
      filters.push(`[musicwet][voicesc_bb]sidechaincompress=threshold=${threshold}:ratio=${bbRatio}:attack=${spec.attackMs}:release=${spec.releaseMs}:knee=1:detection=rms[compressed]`);
      filters.push(`[musicdry][compressed]amix=inputs=2:weights='${bbFloor} ${1 - bbFloor}':normalize=0:duration=longest[musicduck]`);
      finals.push('[voiceout]', '[musicduck]', ...buses.other);
    } else {
      filters.push('[voicebus]asplit=2[voiceout][voicesc]');
      const threshold = Math.pow(10, (Number(duck.thresholdDb) || -24) / 20).toFixed(4);
      const ratio = Math.max(2, Math.min(20, Math.abs(Number(duck.reductionDb) || 15) / 1.5)).toFixed(1);
      const floor = Math.pow(10, Number(duck.minGainDb ?? duck.reductionDb ?? -15) / 20);
      filters.push('[musicbus]asplit=2[musicdry][musicwet]');
      filters.push(`[musicwet][voicesc]sidechaincompress=threshold=${threshold}:ratio=${ratio}:attack=${Number(duck.attackMs) || 80}:release=${Number(duck.releaseMs) || 350}:knee=1:detection=rms[compressed]`);
      filters.push(`[musicdry][compressed]amix=inputs=2:weights='${floor} ${1-floor}':normalize=0:duration=longest[musicduck]`);
      finals.push('[voiceout]', '[musicduck]', ...buses.other);
    }
  } else {
    finals.push(...buses.voice, ...buses.music, ...buses.other);
  }
  return { inputs, filters, finals };
}

function normalizeQuality(raw) {
  const q = String(raw || '').toLowerCase();
  if (q === 'low' || q === 'draft') return 'draft';
  if (q === 'medium' || q === 'standard') return 'standard';
  if (q === 'max') return 'max';
  return 'high';
}

function parseVideoBitrate(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const kbps = Math.max(200, Math.min(200000, Math.round(raw > 500 ? raw : raw * 1000)));
    return { value: `${kbps}k`, maxrate: `${Math.round(kbps * 1.5)}k`, bufsize: `${Math.round(kbps * 2)}k` };
  }
  const s = String(raw).trim();
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || '').toUpperCase();
  const rawKbps = unit === 'M' ? n * 1000 : unit === 'K' ? n : (n <= 500 ? n * 1000 : n);
  const kbps = Math.max(200, Math.min(200000, Math.round(rawKbps)));
  return { value: `${kbps}k`, maxrate: `${Math.round(kbps * 1.5)}k`, bufsize: `${Math.round(kbps * 2)}k` };
}

function resolveVideoEncoder(requestedEncoder, caps, width, height) {
  const req = String(requestedEncoder || 'auto').toLowerCase();
  const nvencReady = Boolean(caps.ffmpeg?.encoders?.h264_nvenc_functional);
  const fitsNvenc = width <= 4096 && height <= 4096;

  if (req === 'h264_nvenc' || req === 'nvenc' || req === 'gpu') {
    if (!nvencReady) {
      // o texto do FFmpeg (sondagem) vai em details; a mensagem diz o que fazer
      throw Object.assign(
        new Error('O codificador da GPU (NVENC) não está disponível nesta máquina. Escolha o codificador "Automático" ou "CPU x264".'),
        { statusCode: 400, code: 'ENCODER_UNAVAILABLE', details: caps.ffmpeg?.encoders?.nvencError || null }
      );
    }
    if (!fitsNvenc) {
      throw Object.assign(
        new Error('O encoder GPU (h264_nvenc) suporta resoluções até 4096×4096. Selecione "CPU (libx264)" ou reduza a resolução.'),
        { statusCode: 400, code: 'ENCODER_UNSUPPORTED_RESOLUTION' }
      );
    }
    return 'h264_nvenc';
  }

  if (req === 'libx264' || req === 'cpu') {
    return 'libx264';
  }

  return caps.ffmpeg?.preferredVideoEncoder === 'h264_nvenc' && nvencReady && fitsNvenc
    ? 'h264_nvenc'
    : 'libx264';
}

function resolveHevcEncoder(requestedEncoder, caps, width, height) {
  const req = String(requestedEncoder || 'auto').toLowerCase();
  const nvencReady = Boolean(caps.ffmpeg?.encoders?.hevc_nvenc && caps.ffmpeg?.encoders?.h264_nvenc_functional !== false);
  const fitsNvenc = width <= 8192 && height <= 8192;

  if (req === 'hevc_nvenc' || req === 'h264_nvenc' || req === 'nvenc' || req === 'gpu') {
    if (!nvencReady) {
      throw Object.assign(
        new Error('O codificador HEVC da GPU (NVENC) não está disponível nesta máquina. Escolha o codificador "Automático" ou "CPU".'),
        { statusCode: 400, code: 'ENCODER_UNAVAILABLE', details: caps.ffmpeg?.encoders?.nvencError || null }
      );
    }
    if (!fitsNvenc) {
      throw Object.assign(
        new Error('O encoder GPU (hevc_nvenc) suporta resoluções até 8192×8192. Selecione "CPU" ou reduza a resolução.'),
        { statusCode: 400, code: 'ENCODER_UNSUPPORTED_RESOLUTION' }
      );
    }
    return 'hevc_nvenc';
  }

  if (req === 'libx265' || req === 'libx264' || req === 'cpu') {
    return 'libx265';
  }

  return caps.ffmpeg?.preferredVideoEncoder === 'h264_nvenc' && nvencReady && fitsNvenc
    ? 'hevc_nvenc'
    : 'libx265';
}

function removeFileWithRetries(filePath) {
  if (!filePath) return;
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
      return;
    } catch {}
  }
}

/** Argumentos do codificador de vídeo pela qualidade e pelo bitrate pedidos. */
function videoEncoderArgs(opts, caps, width, height) {
  if (opts.alpha) return { encoder: 'prores_ks', args: ['-c:v', 'prores_ks', '-profile:v', '4444', '-vendor', 'apl0', '-alpha_bits', '16'], alpha: true, mov: true };
  if (opts.prores) return { encoder: 'prores_ks', args: ['-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0'], mov: true };
  const quality = normalizeQuality(opts.quality);
  const vBitrate = parseVideoBitrate(opts.videoBitrate);
  if (opts.hevc) {
    const encoder = resolveHevcEncoder(opts.encoder, caps, width, height);
    let args;
    if (encoder === 'hevc_nvenc') {
      const nvPreset = { draft: 'p4', standard: 'p5', high: 'p5', max: 'p6' }[quality];
      if (vBitrate) args = ['-c:v', 'hevc_nvenc', '-preset', nvPreset, '-rc', 'vbr', '-b:v', vBitrate.value, '-maxrate', vBitrate.maxrate, '-bufsize', vBitrate.bufsize, '-tag:v', 'hvc1'];
      else args = ['-c:v', 'hevc_nvenc', '-preset', nvPreset, '-rc', 'vbr', '-cq', { draft: '29', standard: '25', high: '21', max: '17' }[quality], '-b:v', '0', '-tag:v', 'hvc1'];
    } else {
      const x265Preset = { draft: 'veryfast', standard: 'fast', high: 'medium', max: 'slow' }[quality];
      if (vBitrate) args = ['-c:v', 'libx265', '-preset', x265Preset, '-b:v', vBitrate.value, '-maxrate', vBitrate.maxrate, '-bufsize', vBitrate.bufsize, '-x265-params', 'log-level=error', '-tag:v', 'hvc1'];
      else args = ['-c:v', 'libx265', '-preset', x265Preset, '-crf', { draft: '30', standard: '26', high: '22', max: '18' }[quality], '-x265-params', 'log-level=error', '-tag:v', 'hvc1'];
    }
    return { encoder, args, hevc: true };
  }
  const encoder = resolveVideoEncoder(opts.encoder, caps, width, height);
  let args;
  if (encoder === 'h264_nvenc') {
    const nvPreset = { draft: 'p4', standard: 'p5', high: 'p5', max: 'p6' }[quality];
    if (vBitrate) args = ['-c:v', 'h264_nvenc', '-preset', nvPreset, '-rc', 'vbr', '-b:v', vBitrate.value, '-maxrate', vBitrate.maxrate, '-bufsize', vBitrate.bufsize];
    else args = ['-c:v', 'h264_nvenc', '-preset', nvPreset, '-rc', 'vbr', '-cq', { draft: '29', standard: '24', high: '19', max: '15' }[quality], '-b:v', '0'];
  } else {
    const x264Preset = { draft: 'veryfast', standard: 'veryfast', high: 'medium', max: 'slow' }[quality];
    if (vBitrate) args = ['-c:v', 'libx264', '-preset', x264Preset, '-b:v', vBitrate.value, '-maxrate', vBitrate.maxrate, '-bufsize', vBitrate.bufsize];
    else args = ['-c:v', 'libx264', '-preset', x264Preset, '-crf', { draft: '27', standard: '22', high: '18', max: '15' }[quality]];
  }
  return { encoder, args };
}

/**
 * Plano do áudio da exportação: entradas e grafo de filtros. base = índice da entrada de silêncio (dá a duração
 * e o formato); as mídias vêm depois dela. A limpeza (ruído, zumbido, estalos) usa o mesmo arquivo do preview.
 */
async function audioPlan(projectId, timeline, t0, t1, opts, base) {
  const audioSampleRate = Number(opts.audioSampleRate) === 44100 ? 44100 : 48000;
  const audioBitrate = /^(96|128|160|192|256|320)k$/i.test(String(opts.audioBitrate || ''))
    ? String(opts.audioBitrate).toLowerCase()
    : (String(opts.quality || '').toLowerCase() === 'low' ? '128k' : '192k');
  const audioNormalize = opts.audioNormalize !== undefined ? Boolean(opts.audioNormalize) : Boolean(timeline.settings?.audioNormalize);
  const clippingProtection = opts.clippingProtection !== undefined ? Boolean(opts.clippingProtection) : (timeline.settings?.clippingProtection !== false);
  const cleanup = await require('../audio/audio-cleanup').prepareTimeline(projectId, timeline, { signal: opts.signal, onProgress: f => opts.onStage?.('audio-cleanup', f) });
  if (cleanup.failed.length) opts.log?.(`Limpeza de áudio indisponível em ${cleanup.failed.length} clipe(s); saem com o áudio original: ${cleanup.failed.map(f => `${f.mediaName} (${f.error})`).join('; ').slice(0, 400)}`);
  const audio = buildAudioGraph(projectId, timeline, timeline.duration, base + 1, { sampleRate: audioSampleRate, cleanFiles: cleanup.files });
  const filterParts = [...audio.filters];
  const all = [`[${base}:a]`, ...audio.finals];
  let masterSuffix = '';
  if (audioNormalize) {
    const lt = Number.isFinite(Number(timeline.settings?.loudnessTarget)) ? Number(timeline.settings.loudnessTarget) : require('../audio/audio-levels').DEFAULT_MASTER_LUFS;
    const tp = Number.isFinite(Number(timeline.settings?.truePeakMax)) ? Number(timeline.settings.truePeakMax) : -1.5;
    masterSuffix = `,loudnorm=I=${lt}:TP=${tp}:LRA=11`;
  }
  // limitador no teto do perfil (0,3 dB de folga para o AAC); mesma especificação que o monitor do preview usa
  const lim = clippingProtection ? compositor.masterLimiter({ ...timeline.settings, audioNormalize, clippingProtection }) : null;
  if (lim) masterSuffix += `,alimiter=limit=${audioNormalize ? lim.ceiling.toFixed(3) : String(lim.ceiling)}:attack=${lim.attackMs}:release=${lim.releaseMs}:level=disabled`;
  filterParts.push(`${all.join('')}amix=inputs=${all.length}:duration=first:dropout_transition=0:normalize=0,atrim=start=${t0.toFixed(3)}:end=${t1.toFixed(3)},asetpts=PTS-STARTPTS${masterSuffix}[aout]`);
  return {
    inputs: ['-f', 'lavfi', '-i', `anullsrc=r=${audioSampleRate}:cl=stereo:d=${Math.max(1, timeline.duration + 1).toFixed(3)}`, ...audio.inputs],
    filter: filterParts.join(';'),
    codec: ['-c:a', 'aac', '-b:a', audioBitrate, '-ar', String(audioSampleRate)],
    label: `${audioBitrate}/${audioSampleRate}Hz`
  };
}

/** Codificador: FFmpeg lendo RGBA cru pelo stdin. */
function openEncoder(ffmpegPath, args) {
  const proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  const enc = { proc, closed: false, done: null };
  let err = '';
  proc.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-4000); });
  enc.done = new Promise((resolve, reject) => {
    proc.on('error', reject);
    proc.on('close', code => { enc.closed = true; code === 0 ? resolve() : reject(new Error(`FFmpeg finalizou com código ${code}: ${err.slice(-900)}`)); });
  });
  enc.done.catch(() => {});
  proc.stdin.on('error', () => {});
  return enc;
}

/**
 * Roda um FFmpeg até o fim (áudio à parte, junção dos trechos). Nasce fora da thread principal: criar o processo
 * prende quem chama ~1 s no Windows, e a junção no fim de cada exportação parava a interface esse tempo.
 */
function runFfmpeg(ffmpegPath, args, procs) {
  return new Promise((resolve, reject) => {
    const p = require('../lib/off-thread-spawn').spawnTool(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    procs?.add(p);
    let err = '';
    p.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-3000); });
    p.on('error', e => { procs?.delete(p); reject(e); });
    p.on('close', code => { procs?.delete(p); code === 0 ? resolve() : reject(new Error(`FFmpeg finalizou com código ${code}: ${err.slice(-900)}`)); });
  });
}

/**
 * Compõe os quadros [from, to) e os entrega ao codificador. Os índices são globais (t = t0 + i/fps), então um
 * trecho renderizado à parte dá exatamente os quadros que a exportação inteira daria. Devolve o tempo por etapa
 * (espera de quadros de origem, composição, leitura de pixels e espera do codificador).
 */
async function pumpFrames({ projectId, timeline, width, height, fps, t0, from, to, enc, signal, prefetch, media, stabilized = null, alpha = false, hwdec = true, onFrame }) {
  const source = new FrameSource(projectId, timeline, { width, height, fps, prefetch, media, region: true, stabilized, hwdec });
  const { createCanvas } = loadCanvas();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const env = makeEnv(source, width, height, { getLut: lutService.preloadForTimeline(projectId, timeline), transparent: alpha });
  const abort = () => { source.close(); killProcessTree(enc.proc); };
  if (signal) signal.addEventListener('abort', abort, { once: true });
  const phases = { decode: 0, compose: 0, readback: 0, encodeWait: 0 };
  let mark = performance.now();
  const lap = key => { const now = performance.now(); phases[key] += now - mark; mark = now; };
  try {
    for (let i = from; i < to; i++) {
      if (signal?.aborted) throw new Error('Exportação cancelada');
      if (enc.closed) break;
      const t = t0 + i / fps;
      mark = performance.now();
      await source.prepare(compositor.collectDecodeLayers(timeline, t), t);
      lap('decode');
      if (signal?.aborted) throw new Error('Exportação cancelada');
      compositor.renderFrame(ctx, timeline, t, env);
      lap('compose');
      const buf = readPixels(canvas, ctx, width, height, alpha);
      lap('readback');
      if (!enc.proc.stdin.write(buf)) await Promise.race([new Promise(res => enc.proc.stdin.once('drain', res)), enc.done.catch(() => {})]);
      lap('encodeWait');
      onFrame?.(i - from + 1);
    }
  } finally {
    source.close();
    if (signal) signal.removeEventListener('abort', abort);
  }
  return { phases, decoders: { started: source.started, prefetched: source.prefetched, gpu: source.hwStats.gpu, gpuFailed: source.hwStats.failed, gpuError: source.hwStats.error } };
}

/**
 * Pixels do quadro composto para o codificador. canvas.data() é uma cópia direta da superfície (pré-multiplicada,
 * igual à não multiplicada porque o quadro de exportação é opaco: renderFrame pinta o fundo antes das camadas),
 * cerca de metade do custo de getImageData. CREATIVE_STUDIO_EXPORT_READBACK=imagedata volta ao caminho antigo.
 */
let fastReadback = null; // confere uma vez que data() sai em RGBA (a ordem depende da superfície)
function canReadFast() {
  if (fastReadback !== null) return fastReadback;
  fastReadback = false;
  if (process.env.CREATIVE_STUDIO_EXPORT_READBACK === 'imagedata') return false;
  try {
    const c = loadCanvas().createCanvas(2, 2), x = c.getContext('2d');
    x.fillStyle = 'rgb(10, 20, 200)'; x.fillRect(0, 0, 2, 2);
    const d = typeof c.data === 'function' ? c.data() : null;
    fastReadback = Boolean(d && d.length === 16 && d[0] === 10 && d[1] === 20 && d[2] === 200 && d[3] === 255);
  } catch {}
  return fastReadback;
}
function readPixels(canvas, ctx, width, height, alpha = false) {
  // com alfa, data() viria pré-multiplicado; getImageData devolve RGBA comum, que é o que o codificador espera
  if (!alpha && canReadFast()) return canvas.data();
  const data = ctx.getImageData(0, 0, width, height).data;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

const roundPhases = phases => Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, Math.round(v)]));

/** Telemetria de progresso (quadros, velocidade, tempo restante) para onProgress. */
function progressReporter(opts, totalFrames, started, encoder) {
  let last = 0;
  return rendered => {
    // a cada 3 quadros (na exportação em trechos o total chega somado, em saltos)
    if (rendered === last || (rendered !== 1 && rendered < totalFrames && rendered - last < 3)) return;
    last = rendered;
    const elapsedSeconds = Math.max(0.01, (Date.now() - started) / 1000);
    const renderFps = rendered / elapsedSeconds;
    const etaSeconds = renderFps > 0.05 ? Math.round((Math.max(0, totalFrames - rendered) / renderFps) * 10) / 10 : null;
    const fraction = rendered / totalFrames;
    opts.onProgress?.(fraction, renderFps, { renderedFrames: rendered, totalFrames, fraction, renderFps: Math.round(renderFps * 10) / 10, elapsedSeconds: Math.round(elapsedSeconds * 10) / 10, etaSeconds, encoder });
  };
}

/* ---------- Caminho direto ----------
 * Onde o quadro é um vídeo só, inteiro na tela e sem nenhum ajuste (o caso de quase toda gravação de fala entre um
 * título e outro), compor no canvas não muda um pixel: o FFmpeg decodifica, converte e codifica sozinho, sem passar
 * os quadros pelo Node. A cadeia é a mesma do caminho normal (mesmo filtro de decodificação para RGBA, mesma
 * conversão para BT.709), então o trecho direto e o composto ao lado dele saem iguais. Na dúvida o trecho é
 * composto: qualquer propriedade do clipe que este código não conhece desliga o caminho direto para ele.
 * CREATIVE_STUDIO_EXPORT_DIRECT=0 (ou opts.direct === false) desliga tudo.
 */
const DIRECT_MIN_FRAMES_SECONDS = 1.5; // um trecho direto mais curto não paga a partida do FFmpeg
const DIRECT_MAX_INPUTS = 12;          // clipes seguidos num mesmo processo (cortes rápidos)
const DIRECT_PIECE_SECONDS = 20;       // tamanho dos pedaços de um trecho direto longo
const DIRECT_CLIP_KEYS = new Set(['id', 'trackId', 'type', 'mediaName', 'mediaKind', 'mediaDuration', 'sourceFpsRate', 'mediaWidth', 'mediaHeight', 'label', 'start', 'duration', 'inPoint', 'outPoint', 'speed', 'transform', 'transitionIn', 'transitionOut', 'audio', 'keyframes', 'notes', 'groupId', 'video']);
const DIRECT_TRACK_KEYS = new Set(['id', 'name', 'type', 'role', 'index', 'muted', 'hidden', 'locked', 'volume']);
/** Valor que não muda nada: vazio, zero, falso, ou objeto/lista só com valores assim. */
function neutral(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return true;
  if (Array.isArray(v)) return v.every(neutral);
  if (typeof v === 'object') return Object.values(v).every(neutral);
  return false;
}
function directClip(clip, track) {
  if (!clip || !track || track.type !== 'video' || clip.type !== 'media' || clip.mediaKind !== 'video' || !clip.mediaName) return false;
  for (const [k, v] of Object.entries(track)) if (!DIRECT_TRACK_KEYS.has(k) && !neutral(v)) return false;
  for (const [k, v] of Object.entries(clip)) if (!DIRECT_CLIP_KEYS.has(k) && !neutral(v)) return false;
  if (clip.speed !== undefined && Number(clip.speed) !== 1) return false;
  for (const [k, v] of Object.entries(clip.transform || {})) {
    if (k === 'scale' || k === 'opacity') { if (Number(v) !== 1) return false; }
    else if (k === 'fit') { if (v && v !== 'contain' && v !== 'cover') return false; }
    else if (!neutral(v)) return false;
  }
  // a transição de entrada só ocupa o começo do clipe (planDirect deixa esse pedaço composto); a de saída mexe no fim
  const out = clip.transitionOut;
  if (out && out.type && out.type !== 'none' && Number(out.duration) > 0) return false;
  // clip.video: fades, borda, cantos e sombra zerados (a cor da borda sozinha não desenha nada)
  for (const [k, v] of Object.entries(clip.video || {})) if (k !== 'borderColor' && !neutral(v)) return false;
  // o envelope de volume é do som (tratado à parte); qualquer outro keyframe mexe na imagem
  for (const [k, list] of Object.entries(clip.keyframes || {})) if (k !== 'volume' && !neutral(list)) return false;
  return true;
}

/**
 * Trechos de quadros [from, to) que podem ir direto, em ordem: { from, to, clipId, file, ss }.
 * `media` é a tabela de mediaTable (dimensões de exibição, rotação, codec).
 */
function planDirect(projectId, timeline, job, media) {
  const { opts, width, height, fps, t0, totalFrames } = job;
  if (opts.alpha || opts.prores || opts.direct === false || process.env.CREATIVE_STUDIO_EXPORT_DIRECT === '0') return [];
  const S = timeline.settings || {};
  // a tela de exportação tem de ser o quadro do projeto inteiro (sem tarja)
  if (!(S.width > 0 && S.height > 0) || Math.abs(width * S.height - height * S.width) > 2) return [];
  // hwdec: o trecho direto decodifica com a mesma cadeia (GPU ou software) que o decodificador dos trechos compostos
  const source = new FrameSource(projectId, timeline, { width, height, fps, media, region: true, stabilized: job.stabilized, hwdec: job.hwdec !== false });
  const frameT = i => t0 + i / fps;
  const only = i => { // o clipe que é a tela inteira no quadro i (ou null)
    const layers = compositor.collectLayers(timeline, frameT(i));
    if (layers.length !== 1) return null;
    const l = layers[0];
    return !l.tail && !l.transition && l.track ? l : null;
  };
  const ok = new Map(); // clipe → { file, hw } | false
  const usable = (clip, track) => {
    if (ok.has(clip.id)) return ok.get(clip.id);
    let res = false;
    try {
      const info = media[clip.mediaName] || {};
      const file = source.resolve(clip.mediaName);
      const mw = Number(info.width), mh = Number(info.height);
      // girada nos metadados (celular em pé) entra: o FFmpeg gira antes do scale, como no decodificador dos trechos
      // compostos (o autorotate, ou o transpose_cuda da GPU), e o arquivo sai sem matriz de giro. Ângulo torto não
      if (directClip(clip, track) && file && mw > 0 && mh > 0 && !info.sar && Math.abs(Number(info.rotation) || 0) % 90 === 0 && info.codedWidth > 0
        && info.videoCodec && OPAQUE_CODECS.test(info.videoCodec) && !ALPHA_FILE_RE.test(path.basename(file))
        && Math.abs(mw * height - mh * width) <= 2) {
        const spec = source.decodeSpec(clip);
        if (spec.width === width && spec.height === height && !spec.region && !spec.crop && !spec.lut && !spec.stab) res = { file, hw: spec.hw || null, tone: spec.tone || '' };
      }
    } catch { res = false; }
    ok.set(clip.id, res);
    return res;
  };
  // onde a lista de clipes na tela pode mudar: início e fim de cada clipe visual
  const cuts = new Set([0, totalFrames]);
  for (const c of timeline.clips || []) {
    if (c.type === 'audio' || c.disabled || !source.visualTracks.has(c.trackId)) continue;
    const ti = c.transitionIn;
    for (const t of [c.start, c.start + c.duration, ...(ti && ti.type && ti.type !== 'none' && Number(ti.duration) > 0 ? [c.start + Number(ti.duration)] : [])]) {
      const i = Math.ceil((t - t0) * fps - 1e-6);
      for (const j of [i - 1, i, i + 1]) if (j > 0 && j < totalFrames) cuts.add(j);
    }
  }
  const marks = [...cuts].sort((a, b) => a - b);
  const out = [];
  for (let k = 0; k + 1 < marks.length; k++) {
    const from = marks[k], to = marks[k + 1];
    const first = only(from), last = only(to - 1), mid = only(Math.floor((from + to - 1) / 2));
    if (!first || !last || !mid || first.clip.id !== last.clip.id || first.clip.id !== mid.clip.id) continue;
    const use = usable(first.clip, first.track);
    if (!use) continue;
    const prev = out[out.length - 1];
    if (prev && prev.to === from && prev.clipId === first.clip.id) { prev.to = to; continue; }
    out.push({ from, to, clipId: first.clip.id, file: use.file, hw: use.hw, tone: use.tone, ss: Math.max(0, compositor.sourceTime(first.clip, first.localT)) });
  }
  return out;
}

/** Junta trechos diretos seguidos em tarefas (um FFmpeg cada) e descarta as curtas demais. */
function directRuns(ranges, fps) {
  const runs = [];
  for (const r of ranges) {
    const last = runs[runs.length - 1];
    if (last && last.to === r.from && last.parts.length < DIRECT_MAX_INPUTS) { last.parts.push(r); last.to = r.to; }
    else runs.push({ from: r.from, to: r.to, parts: [r] });
  }
  // vizinhas no tempo (separadas só pelo limite de entradas) contam juntas para o mínimo
  const keep = [];
  for (let i = 0; i < runs.length; i++) {
    let a = i, b = i;
    while (a > 0 && runs[a - 1].to === runs[a].from) a--;
    while (b + 1 < runs.length && runs[b].to === runs[b + 1].from) b++;
    if (runs[b].to - runs[a].from >= DIRECT_MIN_FRAMES_SECONDS * fps) keep.push(runs[i]);
  }
  // um clipe longo vira pedaços de ~20 s, cada um num FFmpeg: rodam ao mesmo tempo
  const piece = Math.round(DIRECT_PIECE_SECONDS * fps);
  return keep.flatMap(run => {
    const len = run.to - run.from;
    if (run.parts.length > 1 || len < piece * 1.5) return [run];
    const p = run.parts[0], n = Math.ceil(len / piece);
    return Array.from({ length: n }, (_, k) => {
      const from = run.from + Math.round((k * len) / n), to = run.from + Math.round(((k + 1) * len) / n);
      return { from, to, parts: [{ ...p, from, to, ss: p.ss + (from - p.from) / fps }] };
    });
  });
}

/**
 * Argumentos do FFmpeg de uma tarefa direta: cada parte é uma entrada buscada no ponto certo, emendadas e codificadas.
 * Cada entrada decodifica com a cadeia do decodificador dos trechos compostos (decodeChain: GPU ou software); hw=false
 * força o software (o recuo quando a GPU falhou).
 */
function directArgs(run, { width, height, fps, fpsArg, videoArgs, outPath, hw = true }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  const dec = run.parts.map(p => decodeChain({ fps, width, height, hw: hw ? p.hw : null, tone: p.tone || '' }));
  run.parts.forEach((p, i) => args.push(...(DECODE_THREADS ? ['-threads', String(DECODE_THREADS)] : []), ...dec[i].pre, '-ss', p.ss.toFixed(9), '-i', p.file));
  // tpad segura o último quadro se a mídia acabar antes (o decodificador do caminho normal faz o mesmo)
  const chains = run.parts.map((p, i) => `[${i}:v]${dec[i].vf},format=rgba,tpad=stop_mode=clone:stop=-1,trim=end_frame=${p.to - p.from},setpts=PTS-STARTPTS[v${i}]`);
  const joined = run.parts.length > 1 ? `${run.parts.map((_, i) => `[v${i}]`).join('')}concat=n=${run.parts.length}:v=1:a=0,` : '[v0]';
  args.push('-filter_complex', `${chains.join(';')};${joined}${BT709_VF}[v]`, '-map', '[v]', '-an', '-sn', ...BT709_TAGS, ...videoArgs, '-r', fpsArg, '-frames:v', String(run.to - run.from), '-f', 'mp4', outPath);
  return args;
}

/**
 * Quantos trechos em paralelo. A composição de cada quadro (Skia na CPU) e a leitura dos pixels rodam numa linha
 * só; trechos em processos separados usam os outros núcleos (cada um com seus decodificadores e seu codificador).
 * Trechos curtos não compensam a partida dos processos. CREATIVE_STUDIO_EXPORT_WORKERS fixa o número (1 desliga).
 */
function exportWorkers(opts, totalFrames) {
  const fromEnv = Number(process.env.CREATIVE_STUDIO_EXPORT_WORKERS);
  const fixed = Number.isFinite(Number(opts.workers)) && Number(opts.workers) > 0 ? Number(opts.workers) : Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : null;
  // pedido explícito: respeitado, só sem trechos menores que 1 s de quadros
  if (fixed !== null) return Math.max(1, Math.min(6, Math.floor(fixed), Math.floor(totalFrames / 30)));
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  // medido num 6 núcleos/12 threads: 3 trechos = 1,6–1,9× num corte 9:16 (composição pesada), ~1,2× num 16:9 simples;
  // 4 trechos já perde (memória e cópias de 8 MB por quadro disputadas). Sessões de NVENC também são limitadas.
  let n = cores >= 8 ? 3 : cores >= 4 ? 2 : 1;
  // cada trecho paga a partida do Node e de dois FFmpeg (~1 s cada no Windows) e a junção custa ~1 s: só divide
  // quando há trabalho para isso — ~300 quadros de 1080p por trecho (≈ 6 s de composição), pela área do quadro
  const work = totalFrames * ((Number(opts.width) || 1920) * (Number(opts.height) || 1080)) / (1920 * 1080);
  n = Math.min(n, Math.floor(work / 300));
  return Math.max(1, Math.min(6, n));
}

/**
 * Renderiza [range.start, range.end] da timeline em outPath (MP4 H.264 + AAC).
 * opts: { width, height, fps, quality, videoBitrate, encoder, includeAudio, audioNormalize, clippingProtection, audioBitrate, audioSampleRate, range, signal, onStart, onProgress(fraction, fpsSpeed, telemetry), log, workers }
 * Com mais de um núcleo livre, a timeline vira trechos de quadros renderizados em paralelo (processos separados),
 * o áudio sai num processo à parte e tudo é juntado sem recodificar; se o caminho paralelo falhar, refaz em sequência.
 */
async function exportTimelineToFile(projectId, timeline, outPath, opts = {}) {
  if (opts.signal?.aborted) throw new Error('Exportação cancelada');
  loadCanvas();
  const caps = getToolCapabilities();
  if (!caps.ffmpeg.available) throw new Error('FFmpeg não encontrado no sistema local');
  await mediaService.ensureGeometry(projectId, mediaNamesOf(timeline));
  const width = even(opts.width);
  const height = even(opts.height);
  const fpsRate = timebase.rate(opts.fpsRate ?? opts.fps ?? timeline.settings.fpsRate ?? timeline.settings.fps ?? 30);
  const fps = timebase.value(fpsRate);
  const fpsArg = timebase.ffmpeg(fpsRate);
  const t0 = Math.max(0, Number(opts.range?.start) || 0);
  const t1 = Math.min(timeline.duration, Number(opts.range?.end) > t0 ? Number(opts.range.end) : timeline.duration);
  const total = Math.max(1 / fps, t1 - t0);
  const totalFrames = Math.max(1, Math.ceil(total * fps - 1e-7));
  const video = videoEncoderArgs(opts, caps, width, height);
  // vídeo estabilizado: o mesmo derivado que o preview toca (gera agora o que faltar; o que falhar sai sem estabilizar)
  const stab = await require('../media/stabilize').prepareTimeline(projectId, timeline, { signal: opts.signal, onProgress: f => opts.onStage?.('stabilize', f) });
  // visualizador de áudio: a análise de cada mídia com som precisa existir antes dos quadros (os workers leem do disco)
  if (!timeline.projectId) timeline.projectId = projectId;
  await require('../audio/audio-spectrum').ensureForTimeline(projectId, timeline);
  if (stab.failed.length) opts.log?.(`Estabilização indisponível em ${stab.failed.length} clipe(s); saem sem estabilizar: ${stab.failed.map(f => `${f.mediaName} (${f.error})`).join('; ').slice(0, 400)}`);
  const job = { opts, caps, width, height, fpsRate, fps, fpsArg, t0, t1, total, totalFrames, video, includeAudio: opts.includeAudio !== false, stabilized: stab.map, hwdec: opts.hwdec !== false };
  // Os trechos em paralelo usam MP4 H.264. Os mestres ProRes saem em sequência.
  const workers = video.mov ? 1 : exportWorkers({ ...opts, width, height }, totalFrames);
  // trechos que são um vídeo só, sem ajustes: direto no FFmpeg (ver planDirect)
  let direct = [];
  try { direct = directRuns(planDirect(projectId, timeline, job, mediaTable(projectId, timeline)), fps); }
  catch (err) { opts.log?.(`Caminho direto indisponível (${String(err?.message || err).slice(0, 200)}); compondo tudo.`); }
  const run = async j => {
    if (workers > 1 || direct.length) {
      try { return await exportParallel(projectId, timeline, outPath, { ...j, workers, direct }); }
      catch (err) {
        if (opts.signal?.aborted || /cancelad/i.test(String(err?.message))) throw err;
        // o NVENC falhou: em sequência falharia igual (o recuo para o libx264, ou a mensagem, vem logo abaixo)
        if (nvencFailed(j.video, err)) throw err;
        opts.log?.(`Exportação em trechos falhou (${String(err?.message || err).slice(0, 300)}); refazendo em sequência.`);
      }
    }
    return exportSequential(projectId, timeline, outPath, j);
  };
  try { return await run(job); }
  catch (err) {
    if (opts.signal?.aborted || !nvencFailed(video, err)) throw err;
    const raw = String(err?.message || err);
    // No modo Automático a exportação não falha porque a GPU falhou: o NVENC que a sondagem (ou o cache dela, válido
    // por 12 h) dava como funcional pode sumir depois (driver atualizado ou caído, GPU ocupada, sessões do codificador
    // esgotadas). Refaz no libx264 e registra o motivo.
    if (gpuEncoderFailed(video, opts.encoder, err)) {
      const cpuTarget = video.hevc ? 'libx265' : 'libx264';
      opts.log?.(`Codificador da GPU (${video.encoder}) falhou (${raw.replace(/\s+/g, ' ').slice(0, 240)}); refazendo no ${cpuTarget} (CPU).`);
      const cpu = videoEncoderArgs({ ...opts, encoder: cpuTarget }, caps, width, height);
      const res = await run({ ...job, video: cpu });
      return { ...res, encoderFallback: { from: video.encoder, to: cpu.encoder, reason: raw.slice(0, 400) } };
    }
    // NVENC escolhido à mão: a pessoa lê o que fazer; o texto do FFmpeg fica no registro e em err.details
    opts.log?.(`Codificador da GPU (${video.encoder}) falhou: ${raw.replace(/\s+/g, ' ').slice(0, 900)}`);
    throw Object.assign(new Error(GPU_ENCODER_FAILED_MESSAGE), { code: 'GPU_ENCODER_FAILED', details: raw.slice(0, 2000), cause: err });
  }
}

const GPU_ENCODER_FAILED_MESSAGE = 'O codificador da GPU (NVENC) falhou ao exportar este vídeo. Escolha o codificador "Automático" ou "CPU" e exporte de novo. Os detalhes técnicos ficam no registro da exportação.';
// o que só o lado do codificador diz (a decodificação na GPU que falha fala de cuda/hwaccel, não disto)
const NVENC_OPEN_RE = /nvenc|OpenEncodeSession|InitializeEncoder|nvEncodeAPI|incompatible client key|(opening|open) encoder/i;
/** O erro é do NVENC (não abriu, perdeu a GPU, sem sessão ou memória)? */
function nvencFailed(video, err) {
  return (video?.encoder === 'h264_nvenc' || video?.encoder === 'hevc_nvenc') && /nvenc|cuda|cuInit|OpenEncodeSession|InitializeEncoder|incompatible client key|capable device|nvEncodeAPI|nvcuda|(opening|open) encoder|out of memory/i.test(String(err?.message || err));
}
/** Falha do NVENC numa exportação em modo Automático (o recuo para o libx264 vale só nela). */
function gpuEncoderFailed(video, requested, err) {
  const req = String(requested || 'auto').toLowerCase();
  return (req === 'auto' || req === '') && nvencFailed(video, err);
}

async function exportSequential(projectId, timeline, outPath, job) {
  const { opts, caps, width, height, fps, fpsArg, t0, t1, total, totalFrames, video, stabilized } = job;
  const signal = opts.signal;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', fpsArg, '-i', 'pipe:0'];
  const format = video.mov ? 'mov' : 'mp4';
  const colorArgs = video.alpha ? BT709_ALPHA_ARGS : video.mov ? BT709_PRORES_ARGS : BT709_VIDEO_ARGS;
  let audioLabel = 'desativado';
  if (job.includeAudio) {
    const a = await audioPlan(projectId, timeline, t0, t1, opts, 1);
    audioLabel = a.label;
    args.push(...a.inputs, '-filter_complex', a.filter, '-map', '0:v', '-map', '[aout]', ...colorArgs, ...video.args, '-r', fpsArg,
      ...(video.mov ? ['-c:a', 'pcm_s24le'] : a.codec), '-movflags', '+faststart', '-t', total.toFixed(3), '-f', format, outPath);
  } else {
    args.push('-map', '0:v', '-an', ...colorArgs, ...video.args, '-r', fpsArg, '-movflags', '+faststart', '-t', total.toFixed(3), '-f', format, outPath);
  }
  const encoderLabel = video.alpha ? 'prores_ks 4444 com alfa' : video.mov ? 'prores_ks 422 HQ' : video.encoder;
  const isGpuEnc = video.encoder === 'h264_nvenc' || video.encoder === 'hevc_nvenc';
  opts.log?.(`Codificador: ${encoderLabel} (${isGpuEnc ? 'GPU' : 'CPU'}) · ${width}x${height} @ ${fps}fps · ${totalFrames} quadros · áudio=${audioLabel}`);
  opts.onStart?.({ totalFrames, encoder: video.encoder, width, height, fps, duration: total, workers: 1 });
  if (signal?.aborted) throw new Error('Exportação cancelada');
  const enc = openEncoder(caps.ffmpeg.path, args);
  const started = Date.now();
  let res;
  try {
    res = await pumpFrames({ projectId, timeline, width, height, fps, t0, from: 0, to: totalFrames, enc, signal, prefetch: opts.prefetch, stabilized, alpha: Boolean(video.alpha), hwdec: job.hwdec !== false, onFrame: progressReporter(opts, totalFrames, started, video.encoder) });
    const d = res.decoders;
    if (d.gpu || d.gpuFailed) opts.log?.(`Decodificação na GPU: ${d.gpu} decodificador(es)${d.gpuFailed ? ` · falhou em ${d.gpuFailed} e seguiu no software (${d.gpuError})` : ''}`);
    if (signal?.aborted) throw new Error('Exportação cancelada');
    enc.proc.stdin.end();
    await enc.done;
    if (signal?.aborted) throw new Error('Exportação cancelada');
  } catch (err) {
    if (enc.closed && !signal?.aborted) { try { await enc.done; } catch (e) { err = e; } }
    killProcessTree(enc.proc);
    await Promise.race([enc.done.catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
    removeFileWithRetries(outPath);
    throw err;
  }
  return { outPath, width, height, fps, frames: totalFrames, duration: total, encoder: video.encoder, seconds: (Date.now() - started) / 1000, phaseMs: roundPhases(res.phases), decoders: res.decoders, workers: 1 };
}

// inclui a mídia dos nós de imagem/vídeo das cenas motion (clip.graph)
const clipMediaNames = c => [c.mediaName, c.objectMask?.matte, ...(c.type === 'motion' && Array.isArray(c.graph?.nodes) ? c.graph.nodes.map(n => (n.type === 'image' || n.type === 'video') && n.mediaName) : [])].filter(Boolean);
const mediaNamesOf = timeline => [...new Set(compositor.allClips(timeline).flatMap(clipMediaNames))];

/** Caminhos e tamanhos das mídias da timeline, resolvidos aqui: o processo de cada trecho não abre o banco. */
function mediaTable(projectId, timeline) {
  const out = {};
  for (const name of mediaNamesOf(timeline)) {
    if (out[name]) continue;
    let file = null, info = null;
    try { file = mediaService.resolveMediaFile(projectId, name); } catch {}
    try { info = mediaService.lookupMediaSync(projectId, name); } catch {}
    // orient e pixFmt: a decodificação na GPU (hwDecodeFor) gira com a orientação sondada e só pega o que o NVDEC lê
    out[name] = { file, width: info?.width || null, height: info?.height || null, codedWidth: info?.codedWidth || null, codedHeight: info?.codedHeight || null, rotation: info?.rotation || 0, orient: typeof info?.orient === 'string' ? info.orient : null, pixFmt: info?.pixFmt || null, sar: info?.sar || null, videoCodec: info?.videoCodec || null, colorTransfer: info?.colorTransfer || null, fullRange: Boolean(info?.fullRange) };
  }
  return out;
}

function runSegmentWorker(req, seg, kids, onTick) {
  return new Promise((resolve, reject) => {
    const { fork } = require('node:child_process');
    const child = fork(path.join(__dirname, 'frame-export-worker.js'), [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, execArgv: [],
      env: { ...process.env, CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1' }
    });
    kids.add(child);
    child.exited = new Promise(r => child.once('exit', r)); // quem limpa a pasta espera a saída
    let err = '', result = null, failure = null;
    child.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-3000); });
    child.on('message', m => {
      if (m?.type === 'progress') { seg.rendered = m.rendered; onTick(); }
      else if (m?.type === 'done') result = m;
      else if (m?.type === 'error') failure = m.message;
    });
    child.on('error', e => { failure = failure || e.message; });
    child.on('exit', code => {
      kids.delete(child);
      if (code === 0 && result) resolve(result);
      else reject(new Error(failure || `Trecho ${seg.k + 1} da exportação parou (código ${code}). ${err.slice(-500)}`));
    });
    child.send({ type: 'start', req: { ...req, from: seg.from, to: seg.to, outPath: seg.file } });
  });
}

async function exportParallel(projectId, timeline, outPath, job) {
  const { opts, caps, width, height, fpsRate, fps, t0, t1, total, totalFrames, video, workers } = job;
  const signal = opts.signal;
  const dir = fs.mkdtempSync(path.join(require('../storage').storage.projectPaths(projectId).temp, 'export-'));
  const kids = new Set(), procs = new Set();
  // a árvore inteira: o processo do trecho tem decodificadores e codificador FFmpeg filhos
  const killAll = () => { for (const k of kids) killProcessTree(k); for (const p of procs) killProcessTree(p); };
  const settle = () => Promise.race([Promise.allSettled([...kids].map(k => k.exited)), new Promise(r => setTimeout(r, 5000))]);
  if (signal) signal.addEventListener('abort', killAll, { once: true });
  const started = Date.now();
  const timings = { firstFrame: null, segments: null, audio: null, merge: null }; // s desde o início
  try {
    const timelineFile = path.join(dir, 'timeline.json');
    fs.writeFileSync(timelineFile, JSON.stringify(timeline));
    // áudio num processo à parte, ao mesmo tempo que os quadros
    let audioFile = null, audioDone = Promise.resolve(), audioLabel = 'desativado';
    if (job.includeAudio) {
      const a = await audioPlan(projectId, timeline, t0, t1, opts, 0);
      if (signal?.aborted) throw new Error('Exportação cancelada');
      audioLabel = a.label;
      audioFile = path.join(dir, 'audio.m4a');
      audioDone = runFfmpeg(caps.ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', ...a.inputs, '-filter_complex', a.filter, '-map', '[aout]', ...a.codec, '-t', total.toFixed(3), '-f', 'mp4', audioFile], procs)
        .then(() => { timings.audio = (Date.now() - started) / 1000; });
      audioDone.catch(() => {});
    }
    // tarefas em ordem de quadro: as diretas (um FFmpeg cada) e, no que sobra, os trechos compostos (um processo cada)
    let runs = (job.direct || []).slice();
    const gapsOf = list => { const g = []; let at = 0; for (const r of list) { if (r.from > at) g.push([at, r.from]); at = r.to; } if (at < totalFrames) g.push([at, totalFrames]); return g; };
    // cada trecho composto paga ~2 s de partida: se os diretos picotam demais o resto, os mais curtos voltam a ser compostos
    while (runs.length && gapsOf(runs).length > Math.max(6, workers * 3)) { const short = runs.reduce((a, b) => (b.to - b.from < a.to - a.from ? b : a)); runs = runs.filter(r => r !== short); }
    const gaps = gapsOf(runs);
    const composedFrames = gaps.reduce((s, [a, b]) => s + (b - a), 0);
    // Com trechos diretos (numa vaga à parte), o resto composto ganha só os processos que o trabalho dele pede, pela
    // regra de exportWorkers (~300 quadros de 1080p por trecho). Cada trecho composto é um Node, um decodificador e um
    // codificador (~1 GB com fonte 4K): os 300 quadros de legenda do celular 4K em 3 trechos levavam a exportação a
    // 4,2 GB sem ganhar tempo (o trecho direto é o mais longo). Número de trechos pedido (opts/env) fica como está.
    const fixedWorkers = Number(opts.workers) > 0 || Number(process.env.CREATIVE_STUDIO_EXPORT_WORKERS) > 0;
    const composedWorkers = runs.length && !fixedWorkers ? Math.max(1, Math.min(workers, Math.floor((composedFrames * width * height) / (1920 * 1080 * 300)))) : workers;
    const chunk = Math.max(30, Math.ceil(composedFrames / composedWorkers));
    const segs = runs.map(r => ({ from: r.from, to: r.to, run: r }));
    for (const [a, b] of gaps) {
      const n = Math.max(1, Math.round((b - a) / chunk));
      for (let i = 0; i < n; i++) { const from = a + Math.round((i * (b - a)) / n), to = a + Math.round(((i + 1) * (b - a)) / n); if (to > from) segs.push({ from, to }); }
    }
    segs.sort((x, y) => x.from - y.from);
    segs.forEach((s, k) => { s.k = k; s.file = path.join(dir, `seg-${k}.mp4`); s.rendered = 0; });
    const directFrames = runs.reduce((s, r) => s + (r.to - r.from), 0);
    const composed = segs.filter(s => !s.run).length;
    const isGpuEnc = video.encoder === 'h264_nvenc' || video.encoder === 'hevc_nvenc';
    opts.log?.(`Codificador: ${video.encoder} (${isGpuEnc ? 'GPU' : 'CPU'}) · ${width}x${height} @ ${fps}fps · ${totalFrames} quadros em ${segs.length} trechos${runs.length ? ` (${directFrames} quadros direto no FFmpeg em ${runs.length}, ${composed} compostos)` : ' paralelos'} · áudio=${audioLabel}`);
    opts.onStart?.({ totalFrames, encoder: video.encoder, width, height, fps, duration: total, workers: Math.min(workers, segs.length) });
    const report = progressReporter(opts, totalFrames, started, video.encoder);
    const tick = () => {
      if (timings.firstFrame === null) timings.firstFrame = (Date.now() - started) / 1000;
      report(segs.reduce((s, x) => s + x.rendered, 0));
    };
    // hwdec: os trechos decodificam na GPU (hwDecodeFor); depois de uma falha dela, os que ainda vão começar não tentam
    const req = { projectId, timelineFile, width, height, fpsRate, t0, videoArgs: video.args, ffmpegPath: caps.ffmpeg.path, prefetch: opts.prefetch, media: mediaTable(projectId, timeline), stabilized: job.stabilized || {}, hwdec: job.hwdec !== false && hwdecAllowed() };
    const gpu = { direct: 0, failed: 0, error: null };
    const gpuFailed = msg => { gpu.failed++; gpu.error = gpu.error || String(msg || '').replace(/\s+/g, ' ').slice(0, 300); req.hwdec = false; hwdecDisable(); };
    const composeSeg = async seg => {
      const r = await runSegmentWorker(req, seg, kids, tick);
      if (r?.decoders?.gpuFailed) gpuFailed(r.decoders.gpuError);
      return r;
    };
    const runOne = async seg => {
      if (!seg.run) return composeSeg(seg);
      const once = () => runFfmpeg(caps.ffmpeg.path, directArgs(seg.run, { width, height, fps, fpsArg: job.fpsArg, videoArgs: video.args, outPath: seg.file, hw: req.hwdec }), procs);
      try {
        // gancho do verificador (verify-export-direct): um trecho direto que falha tem de sair composto
        if (process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_DIRECT) throw new Error('falha simulada do trecho direto');
        const onGpu = req.hwdec && seg.run.parts.some(p => p.hw);
        try { await once(); if (onGpu) gpu.direct++; }
        catch (err) {
          // a decodificação na GPU falhou (não o codificador): o mesmo trecho direto no software antes de compor
          if (signal?.aborted || !onGpu || (isGpuEnc && NVENC_OPEN_RE.test(String(err?.message || err)))) throw err;
          gpuFailed(err?.message || err);
          opts.log?.(`Decodificação na GPU falhou no trecho direto ${seg.k + 1} (${String(err?.message || err).replace(/\s+/g, ' ').slice(0, 200)}); refazendo esse trecho no software.`);
          await once();
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        // arquivo que o FFmpeg não leu assim, ou sessões do codificador da GPU esgotadas: este trecho é composto
        opts.log?.(`Trecho direto ${seg.k + 1} falhou (${String(err?.message || err).slice(0, 200)}); compondo esse trecho.`);
        seg.fellBack = true;
        return composeSeg(seg);
      }
      seg.rendered = seg.to - seg.from;
      tick();
      return { direct: true };
    };
    // fila com `workers` vagas, mais uma quando há trechos diretos (eles não usam a linha do Node); os compostos primeiro, que demoram mais
    const queue = [...segs].sort((x, y) => Number(Boolean(x.run)) - Number(Boolean(y.run)) || (y.to - y.from) - (x.to - x.from));
    const results = new Array(segs.length);
    let failed = null;
    const slot = async () => {
      for (let seg = queue.shift(); seg && !failed; seg = queue.shift()) {
        if (signal?.aborted) throw new Error('Exportação cancelada');
        try { results[seg.k] = await runOne(seg); } catch (err) { failed = failed || err; throw err; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(segs.length, workers + (runs.length ? 1 : 0)) }, slot));
    timings.segments = (Date.now() - started) / 1000;
    if (signal?.aborted) throw new Error('Exportação cancelada');
    await audioDone;
    // junta os trechos (e o áudio) sem recodificar
    const list = path.join(dir, 'list.txt');
    // a duração de cada trecho vai escrita (quadros ÷ fps): a do arquivo pode vir uma fração de ms diferente, e a
    // diferença somada a cada emenda atrasaria a imagem em relação ao som num vídeo longo
    fs.writeFileSync(list, segs.map(s => `file '${path.basename(s.file)}'\nduration ${((s.to - s.from) / fps).toFixed(6)}`).join('\n') + '\n');
    opts.onStage?.('merge', 0);
    await runFfmpeg(caps.ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list,
      ...(audioFile ? ['-i', audioFile, '-map', '0:v', '-map', '1:a'] : ['-map', '0:v']), '-c', 'copy', ...(video.hevc ? ['-tag:v', 'hvc1'] : []), '-movflags', '+faststart', '-t', total.toFixed(3), '-f', 'mp4', outPath], procs);
    timings.merge = (Date.now() - started) / 1000;
    opts.log?.(`Trechos prontos em ${timings.segments.toFixed(1)} s (primeiro quadro em ${(timings.firstFrame ?? 0).toFixed(1)} s)${timings.audio !== null ? ` · áudio em ${timings.audio.toFixed(1)} s` : ''} · junção em ${timings.merge.toFixed(1)} s`);
    if (signal?.aborted) throw new Error('Exportação cancelada');
    // tempo por etapa somado nos trechos (cada trecho num núcleo)
    const phases = { decode: 0, compose: 0, readback: 0, encodeWait: 0 }, decoders = { started: 0, prefetched: 0, gpu: gpu.direct };
    for (const r of results) {
      for (const key of Object.keys(phases)) phases[key] += Number(r?.phaseMs?.[key]) || 0;
      decoders.started += r?.decoders?.started || 0; decoders.prefetched += r?.decoders?.prefetched || 0; decoders.gpu += r?.decoders?.gpu || 0;
    }
    if (decoders.gpu || gpu.failed) opts.log?.(`Decodificação na GPU: ${decoders.gpu} decodificador(es)${gpu.failed ? ` · falhou em ${gpu.failed} e seguiu no software (${gpu.error})` : ''}`);
    return { outPath, width, height, fps, frames: totalFrames, duration: total, encoder: video.encoder, seconds: (Date.now() - started) / 1000, phaseMs: roundPhases(phases), decoders, workers: Math.min(workers, segs.length) || 1, timings,
      hwdec: { decoders: decoders.gpu, failed: gpu.failed, error: gpu.error },
      direct: { frames: segs.reduce((s, x) => s + (x.run && !x.fellBack ? x.to - x.from : 0), 0), segments: segs.filter(x => x.run && !x.fellBack).length, composedSegments: composed + segs.filter(x => x.fellBack).length } };
  } catch (err) {
    killAll();
    await settle(); // os outros trechos ainda podem estar escrevendo na pasta
    removeFileWithRetries(outPath);
    if (signal?.aborted) throw new Error('Exportação cancelada'); // os trechos mortos pelo cancelamento não são a causa
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', killAll);
    // no Windows um arquivo recém-fechado pode ficar preso por alguns ms (EBUSY/EPERM): novas tentativas
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
}

/** Um trecho da exportação em paralelo (chamado pelo processo frame-export-worker.js): só o vídeo, quadros [from, to). */
async function renderSegment(req, onFrame) {
  // gancho do verificador (verify-parallel-export): um trecho que falha tem de levar à exportação em sequência
  if (process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_SEGMENT && Number(process.env.CREATIVE_STUDIO_EXPORT_TEST_FAIL_SEGMENT) === req.from) throw new Error('falha simulada do trecho');
  loadCanvas();
  const timeline = JSON.parse(fs.readFileSync(req.timelineFile, 'utf8'));
  const fpsRate = timebase.rate(req.fpsRate);
  const fps = timebase.value(fpsRate), fpsArg = timebase.ffmpeg(fpsRate);
  const { width, height } = req;
  const n = req.to - req.from;
  const enc = openEncoder(req.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', fpsArg, '-i', 'pipe:0',
    '-map', '0:v', '-an', ...BT709_VIDEO_ARGS, ...req.videoArgs, '-r', fpsArg, '-frames:v', String(n), '-f', 'mp4', req.outPath]);
  try {
    const res = await pumpFrames({ projectId: req.projectId, timeline, width, height, fps, t0: req.t0, from: req.from, to: req.to, enc, prefetch: req.prefetch, media: req.media, stabilized: req.stabilized || null, hwdec: req.hwdec !== false, onFrame });
    enc.proc.stdin.end();
    await enc.done;
    return { phaseMs: roundPhases(res.phases), decoders: res.decoders };
  } catch (err) {
    killProcessTree(enc.proc);
    throw err;
  }
}

/**
 * Exporta só a mixagem da timeline (MP3/WAV), com a mesma limpeza, ducking, loudness e limitador da exportação de vídeo,
 * sem compor nenhum quadro. opts: { format, audioBitrate, audioSampleRate, audioNormalize, clippingProtection, range, signal, onProgress, log }
 */
async function exportAudioToFile(projectId, timeline, outPath, opts = {}) {
  if (opts.signal?.aborted) throw new Error('Exportação cancelada');
  const caps = getToolCapabilities();
  if (!caps.ffmpeg.available) throw new Error('FFmpeg não encontrado no sistema local');
  const t0 = Math.max(0, Number(opts.range?.start) || 0);
  const t1 = Math.min(timeline.duration, Number(opts.range?.end) > t0 ? Number(opts.range.end) : timeline.duration);
  const total = Math.max(0.05, t1 - t0);
  const started = Date.now();
  opts.onProgress?.(0.05);
  const a = await audioPlan(projectId, timeline, t0, t1, { ...opts, onStage: (stage, f) => opts.onProgress?.(0.05 + 0.45 * (Number(f) || 0)) }, 0);
  const codec = require('./export-formats').audioCodecArgs(opts.format, opts);
  opts.log?.(`Áudio: ${opts.format === 'wav' ? 'WAV 24 bits' : `MP3 ${codec[3]}`} · ${total.toFixed(1)} s`);
  opts.onProgress?.(0.5);
  if (opts.signal?.aborted) throw new Error('Exportação cancelada');
  const procs = new Set();
  const kill = () => { for (const p of procs) killProcessTree(p); };
  opts.signal?.addEventListener('abort', kill);
  try {
    await runFfmpeg(caps.ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', ...a.inputs, '-filter_complex', a.filter, '-map', '[aout]',
      ...codec, '-t', total.toFixed(3), '-f', opts.format === 'wav' ? 'wav' : 'mp3', outPath], procs);
  } catch (err) {
    removeFileWithRetries(outPath);
    if (opts.signal?.aborted) throw new Error('Exportação cancelada');
    throw err;
  } finally {
    opts.signal?.removeEventListener('abort', kill);
  }
  opts.onProgress?.(1);
  return { outPath, duration: total, seconds: (Date.now() - started) / 1000, encoder: codec[1] };
}

/** Renderiza um único quadro da timeline (PNG/JPEG) — útil para QA, capas e agentes MCP. */
async function renderStill(projectId, timeline, time, opts = {}) {
  const { createCanvas } = loadCanvas();
  await mediaService.ensureGeometry(projectId, mediaNamesOf(timeline));
  if (!timeline.projectId) timeline.projectId = projectId;
  await require('../audio/audio-spectrum').ensureForTimeline(projectId, timeline);
  const maxW = Math.max(160, Math.min(3840, Number(opts.width) || 960));
  const k = Math.min(1, maxW / timeline.settings.width);
  const width = even(timeline.settings.width * k);
  const height = even(timeline.settings.height * k);
  const source = new FrameSource(projectId, timeline, { width, height, fps: timeline.settings.fps || 30, bypassAllVisual: opts.bypassAllVisual === true });
  const getLut = lutService.preloadForTimeline(projectId, timeline);
  try {
    const t = Math.max(0, Math.min(Math.max(0, timeline.duration - 0.001), Number(time) || 0));
    const layers = compositor.collectDecodeLayers(timeline, t);
    await source.prepare(layers);
    const canvas = createCanvas(width, height);
    const env = makeEnv(source, width, height, { getLut });
    if (opts.bypassAllVisual) env.bypassAllVisual = true;
    // fundo transparente só faz sentido em PNG (JPEG não tem alfa)
    if (opts.transparent && opts.format === 'png') env.transparent = true;
    compositor.renderFrame(canvas.getContext('2d'), timeline, t, env);
    const format = opts.format === 'png' ? 'image/png' : 'image/jpeg';
    const buffer = format === 'image/png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/jpeg', 86);
    return { buffer, mime: format, width, height, time: t, canvas };
  } finally {
    source.close();
  }
}

module.exports = { exportTimelineToFile, exportAudioToFile, renderStill, buildAudioGraph, volumeExpr, FrameSource, renderSegment, exportWorkers, edgeMicrofades, planDirect, directRuns, directClip, directArgs, hwDecodeFor, decodeChain, GPU_ENCODER_FAILED_MESSAGE };
