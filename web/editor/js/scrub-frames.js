// Quadros para o arrasto do playhead para trás numa mídia de GOP longo (original sem proxy).
//
// Para trás, cada busca do <video> decodifica desde o quadro-chave anterior (130–340 ms num GOP de 8 s em 1080p) e o
// monitor mostrava ~4 imagens/s. Aqui a faixa de vídeo do MP4 é lida direto (tabela de amostras do moov, pedidos por
// faixa de bytes à mesma URL do elemento) e um VideoDecoder (WebCodecs) decodifica o GOP do alvo de uma vez,
// guardando os quadros em tamanho reduzido (ImageBitmap). Enquanto o arrasto continua, os quadros saem dessa reserva;
// ao soltar, o <video> busca o quadro exato do original (player.js). H.264 e HEVC em MP4/MOV não fragmentado, com ou
// sem giro (vídeo de celular em pé), de taxa de quadros constante ou variável; qualquer outra coisa (ou um erro do
// decodificador) marca a reserva como indisponível e o player volta a buscar.

const fourcc = (dv, p) => String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3));
function* boxes(dv, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p), hdr = 8;
    const type = fourcc(dv, p + 4);
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, start: p + hdr, end: p + size };
    p += size;
  }
}
const child = (dv, box, type) => { for (const b of boxes(dv, box.start, box.end)) if (b.type === type) return b; return null; };
const descend = (dv, box, ...types) => { let b = box; for (const t of types) b = b && child(dv, b, t); return b; };

/** Bytes [start, end] (inclusivo) e o tamanho total do arquivo. */
export async function readRange(url, start, end, signal) {
  const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store', signal });
  // sem faixas (200) o corpo seria o arquivo inteiro: numa gravação de GBs a reserva não vale isso; volta a buscar
  if (r.status !== 206) { try { await r.body?.cancel(); } catch {} throw new Error(`HTTP ${r.status} sem faixa de bytes`); }
  const total = Number(/\/(\d+)\s*$/.exec(r.headers.get('content-range') || '')?.[1]) || 0;
  return { buf: new Uint8Array(await r.arrayBuffer()), total };
}

/**
 * Nome do codec HEVC para o WebCodecs a partir do hvcC (ISO 14496-15 E.3): perfil, compatibilidade com os bits
 * invertidos, nível e as restrições sem os bytes zerados do fim. Ex.: hvc1.1.6.L93.B0 (Main, nível 3.1).
 */
export function hevcCodec(type, d) {
  const space = ['', 'A', 'B', 'C'][d[1] >> 6], tier = (d[1] >> 5) & 1 ? 'H' : 'L';
  let compat = 0;
  for (let i = 0; i < 32; i++) if ((d[2 + (i >> 3)] >> (7 - (i & 7))) & 1) compat += 2 ** i;
  const cons = [...d.subarray(6, 12)];
  while (cons.length && !cons[cons.length - 1]) cons.pop();
  return `${type}.${space}${d[1] & 31}.${compat.toString(16).toUpperCase()}.${tier}${d[12]}${cons.map(b => `.${b.toString(16).toUpperCase()}`).join('')}`;
}

/**
 * Tabela de amostras da faixa de vídeo H.264 ou HEVC de um MP4/MOV (moov no começo ou no fim). Tempos de apresentação em s como o
 * Chromium os mostra: (dts + ctts − media_time da primeira edição não vazia) / timescale, mais a duração das edições
 * vazias que vêm antes dela (o atraso do começo da faixa, na escala do filme; comum em arquivo regravado sem recodificar).
 */
export async function openMp4(url, signal) {
  const head = await readRange(url, 0, 15, signal);
  const total = head.total;
  if (!total) throw new Error('tamanho desconhecido');
  let off = 0, moov = null;
  while (off + 8 <= total) {
    const { buf } = off === 0 ? head : await readRange(url, off, Math.min(total - 1, off + 15), signal);
    if (buf.byteLength < 8) break;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let size = dv.getUint32(0);
    const type = fourcc(dv, 4);
    if (size === 1) size = Number(dv.getBigUint64(8)); else if (size === 0) size = total - off;
    if (size < 8) break;
    if (type === 'moov') { if (size > 64 * 1048576) throw new Error('moov grande demais'); moov = (await readRange(url, off, off + size - 1, signal)).buf; break; }
    if (type === 'moof') throw new Error('MP4 fragmentado');
    off += size;
  }
  if (!moov) throw new Error('sem moov');
  const dv = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  // mvex: as amostras ficam em fragmentos (moof) que esta leitura não percorre
  if (child(dv, { start: 8, end: moov.byteLength }, 'mvex')) throw new Error('MP4 fragmentado');
  const mvhd = child(dv, { start: 8, end: moov.byteLength }, 'mvhd');
  const movieScale = mvhd ? dv.getUint32(mvhd.start + (dv.getUint8(mvhd.start) === 1 ? 20 : 12)) : 0;
  for (const trak of boxes(dv, 8, moov.byteLength)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(dv, trak, 'mdia');
    const hdlr = mdia && child(dv, mdia, 'hdlr');
    if (!hdlr || fourcc(dv, hdlr.start + 8) !== 'vide') continue;
    const mdhd = child(dv, mdia, 'mdhd');
    const timescale = dv.getUint8(mdhd.start) === 1 ? dv.getUint32(mdhd.start + 20) : dv.getUint32(mdhd.start + 12);
    // media_time da 1ª edição não vazia e as edições vazias antes dela, as duas na escala da faixa (a vazia vem na
    // escala do filme e é arredondada para a da faixa, como o FFmpeg do Chromium faz)
    let shift = 0, delay = 0;
    const elst = descend(dv, trak, 'edts', 'elst');
    if (elst) {
      const v = dv.getUint8(elst.start), n = dv.getUint32(elst.start + 4);
      for (let i = 0, p = elst.start + 8; i < n; i++, p += v === 1 ? 20 : 12) {
        const mt = v === 1 ? Number(dv.getBigInt64(p + 8)) : dv.getInt32(p + 4);
        if (mt >= 0) { shift = mt; break; }
        if (movieScale) delay += Math.round((v === 1 ? Number(dv.getBigUint64(p)) : dv.getUint32(p)) * timescale / movieScale);
      }
    }
    const stbl = descend(dv, mdia, 'minf', 'stbl');
    const stsd = stbl && child(dv, stbl, 'stsd');
    const entry = stsd && [...boxes(dv, stsd.start + 8, stsd.end)][0];
    const hevc = entry && (entry.type === 'hvc1' || entry.type === 'hev1');
    if (!entry || (entry.type !== 'avc1' && !hevc)) throw new Error(`codec ${entry?.type || '?'}`);
    const codedWidth = dv.getUint16(entry.start + 24), codedHeight = dv.getUint16(entry.start + 26);
    const conf = child(dv, { start: entry.start + 78, end: entry.end }, hevc ? 'hvcC' : 'avcC');
    if (!conf || conf.end - conf.start < (hevc ? 23 : 7)) throw new Error(hevc ? 'sem hvcC' : 'sem avcC');
    const description = moov.slice(conf.start, conf.end);
    const hex = b => b.toString(16).padStart(2, '0');
    const codec = hevc ? hevcCodec(entry.type, description) : `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`;
    const stsz = child(dv, stbl, 'stsz');
    const co = child(dv, stbl, 'stco') || child(dv, stbl, 'co64');
    const stsc = child(dv, stbl, 'stsc'), stts = child(dv, stbl, 'stts');
    if (!stsz || !co || !stsc || !stts) throw new Error('tabela de amostras incompleta');
    const fixed = dv.getUint32(stsz.start + 4), count = dv.getUint32(stsz.start + 8);
    if (!count) throw new Error('faixa sem amostras');
    const sizes = new Uint32Array(count);
    for (let i = 0; i < count; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);
    const wide = fourcc(dv, co.start - 4) === 'co64', nChunks = dv.getUint32(co.start + 4);
    const chunkOff = i => (wide ? Number(dv.getBigUint64(co.start + 8 + i * 8)) : dv.getUint32(co.start + 8 + i * 4));
    const offsets = new Float64Array(count);
    let s = 0;
    for (let e = 0, nStsc = dv.getUint32(stsc.start + 4); e < nStsc && s < count; e++) {
      const p = stsc.start + 8 + e * 12;
      const firstChunk = dv.getUint32(p) - 1, per = dv.getUint32(p + 4);
      const lastChunk = e + 1 < nStsc ? dv.getUint32(p + 12) - 1 : nChunks;
      for (let c = firstChunk; c < lastChunk && s < count; c++) {
        let o = chunkOff(c);
        for (let k = 0; k < per && s < count; k++) { offsets[s] = o; o += sizes[s]; s++; }
      }
    }
    if (s < count) throw new Error('blocos incompletos');
    const pts = new Float64Array(count);
    let dts = 0; s = 0;
    for (let e = 0, n = dv.getUint32(stts.start + 4); e < n; e++) {
      const c = dv.getUint32(stts.start + 8 + e * 8), d = dv.getUint32(stts.start + 12 + e * 8);
      for (let k = 0; k < c && s < count; k++, s++) { pts[s] = dts; dts += d; }
    }
    const ctts = child(dv, stbl, 'ctts');
    if (ctts) {
      s = 0;
      for (let e = 0, n = dv.getUint32(ctts.start + 4); e < n; e++) {
        const c = dv.getUint32(ctts.start + 8 + e * 8), o = dv.getInt32(ctts.start + 12 + e * 8);
        for (let k = 0; k < c && s < count; k++, s++) pts[s] += o;
      }
    }
    for (let i = 0; i < count; i++) pts[i] = (pts[i] - shift + delay) / timescale;
    const stss = child(dv, stbl, 'stss');
    let keys;
    if (stss) { const n = dv.getUint32(stss.start + 4); keys = new Uint32Array(n); for (let i = 0; i < n; i++) keys[i] = dv.getUint32(stss.start + 8 + i * 4) - 1; }
    else keys = Uint32Array.from({ length: count }, (_, i) => i);
    return { codec, description, codedWidth, codedHeight, timescale, count, sizes, offsets, pts, keys };
  }
  throw new Error('sem faixa de vídeo');
}

/* ---------------------------------------------------------------- decodificação (Worker) */
// Memória da reserva (bitmaps RGBA no tamanho reduzido): ~180 quadros de 535×301
const BUDGET_BYTES = 96 * 1048576;
const MAX_GOP_BYTES = 48 * 1048576; // GOP maior que isso (4K de bitrate alto): não vale ler de uma vez
// Maior quadro decodificado: no processador 1440p (um GOP de 4K levaria segundos); na placa de vídeo, 4K
const MAX_PIXELS_SOFTWARE = 2560 * 1440;
const MAX_PIXELS_HARDWARE = 4096 * 2304;
const IDLE_MS = 4000;               // sem uso por isso: solta os quadros e o decodificador
// O VideoDecoder entrega cada quadro numa tarefa da thread que o criou: na página do editor, ocupada com o monitor e a
// timeline, um GOP de 250 quadros levava 1,2–4,4 s (5–18 ms/quadro) contra ~0,3 s num Worker dedicado.

/** Lado do Worker: lê o MP4, decodifica o pedaço pedido e devolve os quadros reduzidos (ImageBitmap transferido). */
function workerMain() {
  let mp4 = null, decoder = null, config = null, canvas = null, ctx2d = null, width = 0, height = 0, url = '', turn = 0;
  let order = null, presOf = null, gopOf = null, job = null, gen = 0, bytes = null, batch = [], batchTimer = 0;
  const abort = new AbortController();
  const post = (msg, transfer) => self.postMessage(msg, transfer || []);
  const flushBatch = () => {
    clearTimeout(batchTimer); batchTimer = 0;
    if (!batch.length) return;
    const items = batch; batch = [];
    post({ type: 'frames', gen: items[0].gen, items: items.map(x => [x.p, x.bitmap]) }, items.map(x => x.bitmap));
  };
  const output = frame => {
    const p = frame.timestamp;
    try {
      if (!job || p < job.from || p > job.to || (p % job.stride !== 0 && p !== job.target)) return;
      if (turn) {
        // o decodificador entrega o quadro como foi gravado; o giro do arquivo (celular em pé) entra aqui
        const w = turn % 180 ? height : width, hh = turn % 180 ? width : height;
        ctx2d.setTransform(1, 0, 0, 1, width / 2, height / 2);
        ctx2d.rotate(turn * Math.PI / 180);
        ctx2d.drawImage(frame, -w / 2, -hh / 2, w, hh);
      } else ctx2d.drawImage(frame, 0, 0, width, height);
      if (batch.length && batch[0].gen !== job.gen) flushBatch();
      batch.push({ p, bitmap: canvas.transferToImageBitmap(), gen: job.gen });
      if (batch.length >= 8) flushBatch(); else if (!batchTimer) batchTimer = setTimeout(flushBatch, 12);
    } finally { frame.close(); }
  };
  const fail = e => { post({ type: 'failed', error: String(e?.message || e || 'erro') }); try { decoder?.close(); } catch {} decoder = null; };
  async function open(msg) {
    url = msg.url; width = msg.width; height = msg.height;
    turn = ((Math.round((Number(msg.turn) || 0) / 90) * 90) % 360 + 360) % 360; // graus no sentido horário
    mp4 = await openMp4(url, abort.signal);
    if (mp4.codedWidth * mp4.codedHeight > MAX_PIXELS_HARDWARE) throw new Error('resolução alta demais');
    const n = mp4.count;
    // ordem de apresentação: tempos em µs arredondados (a regra de frameShows) e a 1ª apresentação de cada GOP
    order = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => mp4.pts[a] - mp4.pts[b]); // p -> amostra
    const ptsUs = new Float64Array(n);
    presOf = new Uint32Array(n);
    for (let p = 0; p < n; p++) { ptsUs[p] = Math.round(mp4.pts[order[p]] * 1e6); presOf[order[p]] = p; }
    gopOf = new Uint32Array(n);
    for (let g = 0; g < mp4.keys.length; g++) for (let s = mp4.keys[g], e = g + 1 < mp4.keys.length ? mp4.keys[g + 1] : n; s < e; s++) gopOf[s] = g;
    const gopFirst = new Int32Array(mp4.keys.length).fill(-1);
    for (let p = 0; p < n; p++) { const g = gopOf[order[p]]; if (gopFirst[g] < 0) gopFirst[g] = p; }
    const firstOf = new Int32Array(n); // p -> 1ª apresentação do GOP de p
    for (let p = 0; p < n; p++) firstOf[p] = gopFirst[gopOf[order[p]]];
    config = { codec: mp4.codec, description: mp4.description, codedWidth: mp4.codedWidth, codedHeight: mp4.codedHeight, optimizeForLatency: true };
    // na GPU quando houver: um GOP de 250 quadros 1080p em ~0,4 s com a máquina livre ou ocupada; no software, 0,27 s
    // livre mas 0,7–1,2 s com a CPU a 90 % (medido no Chrome, .qa/perf-round3-scrub/wc-lab.cjs)
    try { if ((await VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: 'prefer-hardware' })).supported) config.hardwareAcceleration = 'prefer-hardware'; } catch {}
    if (!(await VideoDecoder.isConfigSupported(config)).supported) throw new Error(`codec ${config.codec} sem suporte`);
    if (!config.hardwareAcceleration && mp4.codedWidth * mp4.codedHeight > MAX_PIXELS_SOFTWARE) throw new Error('resolução alta demais sem placa de vídeo');
    decoder = new VideoDecoder({ output, error: fail });
    decoder.configure(config);
    canvas = new OffscreenCanvas(width, height);
    ctx2d = canvas.getContext('2d');
    post({ type: 'ready', ptsUs, firstOf, hw: config.hardwareAcceleration || 'no-preference', codec: mp4.codec }, [ptsUs.buffer, firstOf.buffer]);
  }
  async function run(j) {
    // amostras a decodificar: do quadro-chave do GOP de `to` até a última (em ordem de decodificação) que aparece até `to`
    const g = gopOf[order[j.to]];
    const k0 = mp4.keys[g], k1 = g + 1 < mp4.keys.length ? mp4.keys[g + 1] : mp4.count;
    let last = k0;
    for (let i = k0; i < k1; i++) if (presOf[i] <= j.to) last = i;
    let lo = Infinity, hi = 0, hiAll = 0;
    for (let i = k0; i < k1; i++) { const e = mp4.offsets[i] + mp4.sizes[i]; if (i <= last) { lo = Math.min(lo, mp4.offsets[i]); hi = Math.max(hi, e); } hiAll = Math.max(hiAll, e); }
    if (hi - lo > MAX_GOP_BYTES) throw new Error('GOP grande demais');
    // lê o GOP inteiro de uma vez: o próximo pedaço do mesmo GOP sai da memória
    if (!(bytes && bytes.g === g && bytes.lo <= lo && bytes.lo + bytes.buf.byteLength >= hi)) {
      const end = hiAll - lo <= MAX_GOP_BYTES ? hiAll : hi;
      bytes = { g, lo, buf: (await readRange(url, lo, end - 1, abort.signal)).buf };
    }
    if (j.gen !== gen) return;
    job = j;
    const t0 = performance.now();
    for (let i = k0; i <= last; i++) {
      const at = mp4.offsets[i] - bytes.lo;
      decoder.decode(new EncodedVideoChunk({ type: i === k0 ? 'key' : 'delta', timestamp: presOf[i], data: bytes.buf.subarray(at, at + mp4.sizes[i]) }));
    }
    try { await decoder.flush(); } catch (e) { if (j.gen !== gen) return; throw e; } // cancel: reset do decodificador
    flushBatch();
    if (job === j) job = null;
    post({ type: 'done', gen: j.gen, decoded: last - k0 + 1, ms: performance.now() - t0 });
  }
  self.onmessage = ev => {
    const msg = ev.data;
    if (msg.type === 'open') open(msg).catch(fail);
    else if (msg.type === 'job') { gen = msg.job.gen; if (decoder) run(msg.job).catch(fail); }
    else if (msg.type === 'cancel') {
      gen = msg.gen; job = null; batch.forEach(x => x.bitmap.close()); batch = [];
      try { if (decoder && decoder.state === 'configured') { decoder.reset(); decoder.configure(config); } } catch (e) { fail(e); }
    }
  };
}
if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) workerMain();

/* ---------------------------------------------------------------- reserva (página) */

/**
 * Reserva de quadros de uma mídia. want(t, framesPerSec) diz onde o alvo está e a que velocidade anda (quadros de
 * mídia por segundo, negativa para trás); frameFor(t) devolve o quadro guardado mais perto do quadro que uma busca a
 * `t` mostraria. onFrame é chamado quando chega um quadro mais perto do alvo que o mostrado.
 */
export class ScrubFrames {
  constructor(url, { width, height, turn = 0, onFrame } = {}) {
    this.url = url;
    this.width = width; this.height = height; // tamanho dos bitmaps (proporção da imagem exibida, já girada)
    this.onFrame = onFrame || (() => {});
    this.failed = null; this.ready = false;
    this.frames = new Map(); // índice de apresentação -> ImageBitmap
    this.share(1);
    this.target = -1; this.speed = 0; this.served = -1;
    this.job = null; this.gen = 0;
    this.lastUsed = performance.now();
    this.stats = { jobs: 0, decoded: 0, kept: 0, shown: 0, decodeMs: 0, hw: '', codec: '' }; // shown: desenhos com quadro da reserva
    try {
      this.worker = new Worker(import.meta.url, { type: 'module', name: 'scrub-frames' });
      this.worker.onmessage = ev => this.message(ev.data);
      this.worker.onerror = ev => this.fail(ev.message || 'worker');
      this.worker.postMessage({ type: 'open', url, width, height, turn });
    } catch (e) { this.fail(e); }
  }

  fail(e) {
    if (this.failed) return;
    this.dispose();
    this.failed = String(e?.message || e || 'erro');
  }

  message(msg) {
    if (this.failed) { if (msg.items) for (const [, bm] of msg.items) bm.close(); return; }
    if (msg.type === 'ready') {
      this.ptsUs = msg.ptsUs; this.firstOf = msg.firstOf; this.stats.hw = msg.hw; this.stats.codec = msg.codec;
      this.ready = true;
      this.schedule();
    } else if (msg.type === 'frames') {
      const live = this.job && msg.gen === this.job.gen;
      let closer = false;
      for (const [p, bm] of msg.items) {
        if (!live || this.frames.has(p)) { bm.close(); continue; }
        this.frames.set(p, bm);
        this.stats.kept++;
        if (this.served < 0 || Math.abs(p - this.target) < Math.abs(this.served - this.target)) closer = true;
      }
      if (this.frames.size > this.budget) this.evict();
      if (closer) this.onFrame();
    } else if (msg.type === 'done') {
      if (!this.job || msg.gen !== this.job.gen) return;
      this.stats.jobs++; this.stats.decoded += msg.decoded; this.stats.decodeMs += msg.ms;
      this.job = null;
      this.evict();
      this.schedule();
    } else if (msg.type === 'failed') this.fail(msg.error);
  }

  /** Parte da memória (BUDGET_BYTES) quando `n` origens têm reserva ao mesmo tempo. */
  share(n) {
    this.budget = Math.max(24, Math.floor(BUDGET_BYTES / Math.max(1, n) / Math.max(1, this.width * this.height * 4)));
    if (this.frames.size > this.budget) this.evict();
  }

  /** Índice de apresentação do quadro que uma busca a `t` mostra (o último com pts ≤ floor(t·1e6) µs). */
  indexAt(t) { return this.indexOfUs(Math.floor(t * 1e6)); }
  /** Índice do quadro apresentado com tempo `pts` em s (o mediaTime do rVFC: o µs do quadro, arredondado). */
  indexOfPts(pts) { return this.indexOfUs(Math.round(pts * 1e6)); }
  indexOfUs(T) {
    const a = this.ptsUs;
    let lo = 0, hi = a.length - 1, ans = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (a[mid] <= T) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  }

  want(t, framesPerSec) {
    this.lastUsed = performance.now();
    if (!this.ready) return;
    this.target = this.indexAt(t);
    this.speed = framesPerSec;
    this.schedule();
  }

  /** Passo da grade de quadros guardados: cerca de um quadro novo por desenho (60 Hz) na velocidade do arrasto. */
  stride() {
    const perTick = Math.abs(this.speed) / 60;
    return perTick < 1.5 ? 1 : perTick < 3 ? 2 : perTick < 6 ? 4 : 8;
  }

  /** { image, width, height, index } do quadro guardado mais perto do alvo (até alguns passos da grade), ou null. */
  frameFor(t) {
    this.lastUsed = performance.now();
    if (!this.ready || !this.frames.size) return null;
    const p = this.indexAt(t), maxGap = Math.max(12, 3 * this.stride());
    let best = -1;
    if (this.frames.has(p)) best = p;
    else for (let d = 1; d <= maxGap; d++) { if (this.frames.has(p - d)) { best = p - d; break; } if (this.frames.has(p + d)) { best = p + d; break; } }
    if (best < 0) return null;
    this.served = best;
    const image = this.frames.get(best);
    return { image, width: image.width, height: image.height, index: best };
  }

  schedule() {
    if (!this.ready || this.failed || this.job || this.target < 0) return;
    const s = this.stride();
    // olha ~1,2 s de arrasto à frente (para trás), no mínimo 45 quadros, no máximo metade da reserva
    const ahead = Math.min(Math.floor(this.budget / 2) * s, Math.max(45, Math.ceil(Math.abs(this.speed) * 1.2)));
    const top = this.target;
    let b = -1;
    if (!this.frames.has(top)) b = top;
    else for (let p = Math.floor(top / s) * s; p >= Math.max(0, top - ahead); p -= s) if (!this.frames.has(p)) { b = p; break; }
    if (b < 0) return;
    // guarda de b para baixo até o começo do GOP, dentro da reserva (decodificar custa o mesmo: sempre desde o quadro-chave)
    const from = Math.max(this.firstOf[b], b - (Math.max(8, this.budget - 4) - 1) * s);
    this.job = { gen: ++this.gen, from, to: b, stride: s, target: top };
    this.worker.postMessage({ type: 'job', job: this.job });
  }

  /** Acima da reserva: sai primeiro o que ficou para trás do arrasto (acima do alvo), depois o mais longe abaixo. */
  evict() {
    const over = this.frames.size - this.budget;
    if (over <= 0) return;
    const t = this.target;
    const ranked = [...this.frames.keys()].filter(p => p !== this.served).sort((a, b) => ((b > t + 2) - (a > t + 2)) || Math.abs(b - t) - Math.abs(a - t));
    for (let i = 0; i < over && i < ranked.length; i++) { this.frames.get(ranked[i]).close(); this.frames.delete(ranked[i]); }
  }

  /** Interrompe o GOP em decodificação (os quadros já guardados ficam). */
  cancel() {
    if (!this.job || this.failed) return;
    this.job = null;
    this.worker.postMessage({ type: 'cancel', gen: ++this.gen });
  }

  /** Sem uso há IDLE_MS (o player solta a reserva e o Worker; volta a abrir no próximo arrasto). */
  idle(now = performance.now()) { return now - this.lastUsed > IDLE_MS; }

  dispose() {
    this.gen++;
    this.job = null;
    try { this.worker?.terminate(); } catch {}
    this.worker = null;
    for (const bm of this.frames.values()) bm.close();
    this.frames.clear();
    this.ready = false;
    this.failed ||= 'descartada';
  }
}
