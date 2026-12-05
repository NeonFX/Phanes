'use strict';
// Quadros de mídia decodificados sequencialmente (lado CONFIÁVEL do render de composições).
// Em vez de reposicionar um <video> no Chromium a cada quadro (cada seek decodifica desde o keyframe
// anterior: com GOP longo isso custa centenas de ms), o worker planeja quais quadros da ORIGEM cada
// vídeo mostra no bloco, decodifica cada trecho contínuo uma vez com FFmpeg e entrega os quadros em
// ordem, com janela limitada em memória (nada vai para o disco; vídeos longos não viram RAM).
// Precisão: o quadro escolhido para o tempo de mídia T é o último com PTS ≤ T (regra do seek no
// Chromium), a partir do índice de pacotes do arquivo (VFR ok). O índice fica em cache pelo SHA-256
// da mídia; quadros nunca são reaproveitados de outro arquivo ou de outra versão do mesmo arquivo.
// A equivalência com o seek real é conferida pelo worker antes de cada bloco (ver creative-render-worker).
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const INDEX_VERSION = 1;
const us = s => Math.round(s * 1e6);

/** Índice de quadros (PTS em ordem de apresentação, relativos ao início do arquivo) + metadados de cor. */
async function mediaIndex(ffprobe, file, hash, cacheDir) {
  const cacheFile = cacheDir ? path.join(cacheDir, `${hash}.v${INDEX_VERSION}.json`) : null;
  if (cacheFile) { try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (c.hash === hash) return c; } catch {} }
  const run = args => new Promise((resolve, reject) => execFile(ffprobe, args, { windowsHide: true, maxBuffer: 256 * 1024 * 1024 }, (e, out) => e ? reject(e) : resolve(out)));
  const meta = JSON.parse(await run(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt,color_space,color_range,start_time:stream_tags=alpha_mode:stream_side_data=rotation:format=start_time', '-of', 'json', file]));
  const st = meta.streams?.[0]; if (!st) throw new Error('no video stream');
  const packets = await run(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]);
  const start = Number(meta.format?.start_time) || 0;
  const pts = packets.split(/\r?\n/).map(Number).filter(Number.isFinite).map(p => p - start).sort((a, b) => a - b);
  // B-frames/edição podem repetir PTS em pacotes descartados: mantém tempos únicos
  const uniq = []; for (const p of pts) if (!uniq.length || us(p) !== us(uniq[uniq.length - 1])) uniq.push(+p.toFixed(6));
  const idx = { version: INDEX_VERSION, hash, codec: st.codec_name, width: st.width, height: st.height, pixFmt: st.pix_fmt, colorSpace: st.color_space || null, colorRange: st.color_range || null, alpha: st.tags?.alpha_mode === '1' || /^(yuva|rgba|bgra|argb|abgr|ya\d)/.test(st.pix_fmt || ''), rotation: Number(st.side_data_list?.find(s => s.rotation !== undefined)?.rotation) || 0, start, pts: uniq };
  if (cacheFile) { try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(idx)); } catch {} }
  return idx;
}

/** Último quadro com PTS ≤ T (microssegundos, como o Chromium); antes do primeiro → 0. */
function frameAt(pts, t) {
  const T = us(t); let lo = 0, hi = pts.length - 1, best = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (us(pts[m]) <= T) { best = m; lo = m + 1; } else hi = m - 1; }
  return best;
}

// Interpretação de cor: matriz e faixa declaradas na origem (sem declaração: BT.601 em SD, BT.709 em HD).
// `limitedAsChromium`: o Chromium do render (SwiftShader) mostrou fontes H.264/HEVC de faixa cheia (yuvj)
// como se fossem de faixa limitada; para reproduzir isso, o sinalizador de faixa é zerado no bitstream.
// Qual hipótese vale para um arquivo é decidido pela verificação contra o seek real, nunca presumido.
function colorFilter(idx, override = {}) {
  const matrix = override.matrix || (/bt709/.test(idx.colorSpace || '') ? 'bt709' : /bt470|smpte170|bt601/.test(idx.colorSpace || '') ? 'bt601' : idx.height >= 720 ? 'bt709' : 'bt601');
  const full = idx.colorRange === 'pc' || /^yuvj/.test(idx.pixFmt || '');
  const limitedAsChromium = Boolean(override.limitedAsChromium && full && /^(h264|hevc)$/.test(idx.codec || ''));
  return { matrix, range: limitedAsChromium ? 'limited' : full ? 'full' : idx.colorRange === 'tv' ? 'limited' : 'auto', limitedAsChromium };
}
/** Hipóteses de cor a verificar, em ordem (a vencedora anterior deste arquivo primeiro). */
function colorHypotheses(idx, preferred = null) {
  const base = colorFilter(idx), alt = base.matrix === 'bt709' ? 'bt601' : 'bt709', full = base.range === 'full';
  const list = [{}, ...(full && /^(h264|hevc)$/.test(idx.codec || '') ? [{ limitedAsChromium: true }, { limitedAsChromium: true, matrix: alt }] : []), { matrix: alt }];
  if (preferred) list.sort((a, b) => (JSON.stringify(b) === JSON.stringify(preferred)) - (JSON.stringify(a) === JSON.stringify(preferred)));
  return list;
}

/** Divide um fluxo rawvideo em quadros de `size` bytes, copiando cada quadro uma vez (sem concatenações). */
function rawSplitter(size, onFrame) {
  let cur = null, filled = 0;
  return chunk => {
    let off = 0;
    while (off < chunk.length) {
      if (!cur) { cur = Buffer.allocUnsafe(size); filled = 0; }
      const n = Math.min(size - filled, chunk.length - off);
      chunk.copy(cur, filled, off, off + n); filled += n; off += n;
      if (filled === size) { const f = cur; cur = null; onFrame(f); }
    }
  };
}

/**
 * Fluxo de quadros de UM vídeo para um bloco: `uses` é a lista, em ordem de render, do índice de quadro
 * da origem que cada quadro da composição mostra. Agrupa em trechos monotônicos (um FFmpeg por trecho),
 * decodifica com antecipação limitada (`windowBytes`) e devolve take(k) → Buffer da imagem do uso k.
 */
class FrameStream {
  constructor({ ffmpeg, file, idx, uses, scale = 1, windowBytes = Number(process.env.CREATIVE_MF_WINDOW_MB || 32) * 1024 * 1024, gap = 90, threads = 4, color = {}, onStat = () => {} }) {
    Object.assign(this, { ffmpeg, file, idx, uses, scale, windowBytes, threads, onStat });
    this.hypothesis = color; this.color = colorFilter(idx, color);
    this.kind = idx.alpha ? 'rgba' : 'rgb24'; // pixels crus: o sandbox faz putImageData (nada de decodificar imagem)
    // trechos: novo trecho quando o índice volta ou salta mais que `gap` quadros (re-seek é mais barato)
    this.runs = [];
    for (let k = 0; k < uses.length; k++) {
      const f = uses[k], r = this.runs[this.runs.length - 1];
      if (r && f >= r.last && f - r.last <= gap) { r.last = f; r.uses.push(k); } else this.runs.push({ first: f, last: f, uses: [k] });
    }
    this.ready = new Map(); // uso k -> Buffer
    this.waiters = new Map(); // uso k -> resolve
    this.bytes = 0; this.peakBytes = 0; this.decoded = 0; this.decodeMs = 0; this.error = null;
    this.runIndex = -1; this.proc = null; this.paused = false;
    this.next();
  }
  next() {
    this.runIndex++;
    const run = this.runs[this.runIndex]; if (!run) return;
    const { pts } = this.idx, dt = run.first + 1 < pts.length ? pts[run.first + 1] - pts[run.first] : 1 / 30;
    const ss = Math.max(0, pts[run.first] - Math.min(dt / 2, 0.002));
    const count = run.last - run.first + 1;
    const w = Math.max(2, Math.round(this.idx.width * this.scale / 2) * 2), h = Math.max(2, Math.round(this.idx.height * this.scale / 2) * 2);
    const rotated = Math.abs(this.idx.rotation) % 180 === 90;
    const rangeOpt = this.color.range === 'auto' || this.color.limitedAsChromium ? '' : `:in_range=${this.color.range}`;
    const scaleVf = `scale=${rotated ? h : w}:${rotated ? w : h}:in_color_matrix=${this.color.matrix}${rangeOpt}:out_range=full:flags=accurate_rnd+full_chroma_int+bicubic`;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', String(this.threads), ...(this.idx.alpha && this.idx.codec === 'vp9' ? ['-c:v', 'libvpx-vp9'] : this.idx.alpha && this.idx.codec === 'vp8' ? ['-c:v', 'libvpx'] : []),
      ...(this.color.limitedAsChromium ? ['-bsf:v', `${this.idx.codec}_metadata=video_full_range_flag=0`] : []),
      // -copyts + select explícito: o descarte do "pre-roll" (keyframe → alvo) não depende do -ss; com
      // -fps_mode passthrough o FFmpeg entregava o keyframe como primeiro quadro (11 quadros adiantado, medido).
      '-copyts', '-ss', ss.toFixed(6), '-i', this.file, '-map', '0:v:0', '-an', '-sn', '-frames:v', String(count), '-fps_mode', 'passthrough',
      '-vf', `select='gte(t,${(this.idx.start + ss).toFixed(6)})',${scaleVf},format=${this.kind}`,
      '-f', 'rawvideo', 'pipe:1'];
    this.width = rotated ? h : w; this.height = rotated ? w : h;
    const frameSize = this.width * this.height * (this.kind === 'rgba' ? 4 : 3);
    const t0 = Date.now(); let produced = 0, stderr = '';
    const wanted = new Map(); for (const k of run.uses) { const f = this.uses[k]; if (!wanted.has(f)) wanted.set(f, []); wanted.get(f).push(k); }
    const proc = spawn(this.ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    proc.stderr.on('data', b => { stderr = (stderr + b).slice(-2000); });
    proc.stdout.on('data', rawSplitter(frameSize, img => {
      const f = run.first + produced++; this.decoded++;
      const ks = wanted.get(f); if (!ks) return; // quadro só atravessado
      for (const k of ks) this.put(k, img); // o mesmo quadro pode servir a vários usos: um buffer, várias referências
      if (this.bytes > this.windowBytes && !this.paused) { this.paused = true; proc.stdout.pause(); }
    }));
    proc.on('close', code => {
      this.decodeMs += Date.now() - t0;
      if (this.proc !== proc) return;
      this.proc = null;
      if (produced < count && !this.error) this.fail(new Error(`ffmpeg produced ${produced}/${count} frames (code ${code}) ${stderr.trim().slice(0, 300)}`));
      else this.next(); // próximo trecho decodifica enquanto os últimos quadros deste ainda estão na janela
    });
  }
  put(k, buf) {
    this.ready.set(k, buf); this.bytes += buf.length; this.peakBytes = Math.max(this.peakBytes, this.bytes);
    const w = this.waiters.get(k); if (w) { this.waiters.delete(k); w.resolve(); }
  }
  fail(e) { this.error = e; for (const w of this.waiters.values()) w.reject(e); this.waiters.clear(); }
  /** Buffer do uso k (espera a decodificação). Libera o uso: chamar uma vez por uso, em ordem. */
  async take(k) {
    if (!this.ready.has(k)) {
      if (this.error) throw this.error;
      await new Promise((resolve, reject) => this.waiters.set(k, { resolve, reject }));
    }
    const buf = this.ready.get(k); this.ready.delete(k);
    // um buffer compartilhado por vários usos só sai da contagem no último uso
    if (![...this.ready.values()].includes(buf)) this.bytes -= buf.length;
    if (this.paused && this.bytes <= this.windowBytes / 2 && this.proc) { this.paused = false; this.proc.stdout.resume(); }
    return buf;
  }
  close() { const p = this.proc; this.proc = null; this.runIndex = this.runs.length; if (p) { p.stdout.destroy(); p.kill(); } this.ready.clear(); this.waiters.clear(); }
  stats() { return { runs: this.runs.length, uses: this.uses.length, decoded: this.decoded, decodeMs: this.decodeMs, peakMB: +(this.peakBytes / 1048576).toFixed(1), kind: this.kind, size: [this.width, this.height], scale: this.scale, color: this.color }; }
}

/** Decodifica quadros avulsos (verificação): índices → Buffers, um FFmpeg por quadro. */
async function decodeFrames({ ffmpeg, file, idx, frames, scale = 1, color = {} }) {
  const out = new Map();
  for (const f of frames) {
    if (f < 0 || f >= idx.pts.length || out.has(f)) continue;
    const s = new FrameStream({ ffmpeg, file, idx, uses: [f], scale, color, threads: 2 });
    try { out.set(f, await s.take(0)); } finally { s.close(); }
  }
  return out;
}

module.exports = { mediaIndex, frameAt, FrameStream, decodeFrames, colorFilter, colorHypotheses, INDEX_VERSION };
