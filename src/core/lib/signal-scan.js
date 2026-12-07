'use strict';

/**
 * Leitura barata de sinal direto do arquivo (FFmpeg → memória), para medições que não dependem da
 * análise completa da mídia: andamento da trilha (beat-track), qualidade de trechos (shot-scout) e
 * quem fala (speaker-turns). Nada vai para o disco; tudo roda local.
 */
// o processo nasce fora da thread principal (ver off-thread-spawn)
const { spawnTool: spawn } = require('./off-thread-spawn');
const { getToolCapabilities } = require('../../integrations/tool-locator');

function ffmpegPath() {
  const p = getToolCapabilities().ffmpeg?.path;
  if (!p) throw Object.assign(new Error('FFmpeg não encontrado'), { code: 'FFMPEG_REQUIRED' });
  return p;
}

/** Áudio mono em Float32 (‑1..1). `duration` limita a leitura; arquivos sem áudio devolvem vetor vazio. */
function decodePcm(file, { rate = 16000, start = 0, duration = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-nostdin'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', file, '-vn', '-map', '0:a:0?', '-ac', '1', '-ar', String(rate));
    if (duration > 0) args.push('-t', String(duration));
    args.push('-f', 'f32le', 'pipe:1');
    const p = spawn(ffmpegPath(), args, { windowsHide: true });
    const chunks = []; let size = 0, err = '';
    p.stdout.on('data', c => { chunks.push(c); size += c.length; });
    p.stderr.on('data', c => { err += c; });
    p.on('error', reject);
    p.on('close', code => {
      if (code !== 0 && !size) return /matches no streams|does not contain any stream|Output file .* does not contain/i.test(err) || !err.trim() ? resolve(new Float32Array(0)) : reject(Object.assign(new Error(`Falha ao ler o áudio: ${err.trim().slice(0, 200)}`), { code: 'AUDIO_DECODE_FAILED' }));
      const buf = Buffer.concat(chunks, size - (size % 4));
      const out = new Float32Array(buf.length / 4);
      for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
      resolve(out);
    });
  });
}

/**
 * Quadros em tons de cinza (ou RGB com `rgb: true`), reduzidos, na cadência pedida. `onFrame(buf, index, time)`
 * recebe cada quadro em ordem; devolver `false` interrompe a leitura. `crop` = { x, y, w, h } em fração do quadro.
 */
function scanFrames(file, { fps = 4, width = 96, height = 54, start = 0, duration = 0, rgb = false, crop = null, vf = null } = {}, onFrame) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-nostdin'];
    if (start > 0) args.push('-ss', String(start));
    args.push('-i', file, '-an', '-map', '0:v:0');
    if (duration > 0) args.push('-t', String(duration));
    const filters = [];
    if (crop) filters.push(`crop=iw*${crop.w.toFixed(4)}:ih*${crop.h.toFixed(4)}:iw*${crop.x.toFixed(4)}:ih*${crop.y.toFixed(4)}`);
    filters.push(`fps=${fps}`, `scale=${width}:${height}:flags=area`);
    // `vf` substitui o grafo padrão (ex.: vários recortes lado a lado numa leitura só); a saída precisa ter width×height
    args.push('-vf', vf || filters.join(','), '-pix_fmt', rgb ? 'rgb24' : 'gray', '-f', 'rawvideo', 'pipe:1');
    const p = spawn(ffmpegPath(), args, { windowsHide: true });
    const size = width * height * (rgb ? 3 : 1);
    let pending = Buffer.alloc(0), index = 0, err = '', stopped = false;
    p.stdout.on('data', c => {
      if (stopped) return;
      pending = pending.length ? Buffer.concat([pending, c]) : c;
      while (pending.length >= size) {
        const frame = pending.subarray(0, size); pending = pending.subarray(size);
        if (onFrame(frame, index, start + index / fps) === false) { stopped = true; p.kill(); return; }
        index++;
      }
    });
    p.stderr.on('data', c => { err += c; });
    p.on('error', reject);
    p.on('close', code => (code !== 0 && !index && !stopped) ? reject(Object.assign(new Error(`Falha ao ler o vídeo: ${err.trim().slice(0, 200)}`), { code: 'VIDEO_DECODE_FAILED' })) : resolve({ frames: index, fps, width, height }));
  });
}

const PIX_BYTES = { gray: 1, rgb24: 3, rgba: 4 };

/**
 * Quadros soltos, um por instante, numa leitura só do FFmpeg (uma busca por entrada), reduzidos a width×height.
 * `pix`: gray, rgb24 ou rgba. Os quadros de 1 só chegam todos no instante 0, e o vsync padrão descartaria metade
 * deles: passthrough mantém um por instante. Devolve os que vieram (instante além do fim não vira quadro).
 */
function grabFrames(file, times, { width, height, pix = 'gray' } = {}) {
  const bytes = PIX_BYTES[pix];
  if (!bytes) throw new Error(`Formato de pixel inválido: ${pix}`);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  times.forEach(t => args.push('-ss', Math.max(0, t).toFixed(3), '-i', file));
  const chains = times.map((_, i) => `[${i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${width}:${height}:flags=area,setsar=1,format=${pix}[v${i}]`);
  const graph = `${chains.join(';')};${times.map((_, i) => `[v${i}]`).join('')}concat=n=${times.length}:v=1:a=0[out]`;
  args.push('-filter_complex', graph, '-map', '[out]', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', pix, 'pipe:1');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = []; let err = '';
    p.stdout.on('data', c => out.push(c));
    p.stderr.on('data', c => { err = (err + c).slice(-1500); });
    p.on('error', reject);
    p.on('close', code => {
      const buf = Buffer.concat(out), size = width * height * bytes, n = Math.min(times.length, Math.floor(buf.length / size));
      if (!n) return reject(Object.assign(new Error(`Não consegui ler quadros do vídeo${code ? `: ${err.trim().split('\n').pop()}` : ''}`), { code: 'VIDEO_DECODE_FAILED' }));
      resolve(Array.from({ length: n }, (_, i) => buf.subarray(i * size, (i + 1) * size)));
    });
  });
}

/** FFT radix‑2 em lugar (re, im: Float64Array de tamanho potência de 2). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

const median = a => { if (!a.length) return 0; const s = Array.from(a).sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

module.exports = { decodePcm, scanFrames, grabFrames, fft, median, ffmpegPath };
