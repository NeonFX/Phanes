'use strict';
/**
 * Importar Lottie (.json do Bodymovin ou .lottie) como clipe de vídeo com transparência.
 *
 * A animação é desenhada quadro a quadro pelo renderizador Skottie que já vem na biblioteca de canvas do Phanes
 * (sem dependência nova) e gravada como WebM VP9 com alfa: o mesmo tipo de mídia do "remover fundo", então
 * preview, exportação, miniatura, velocidade e transformações funcionam sem caso especial. O nome termina em
 * -lottie-<hash>.webm, que entra no padrão de mídia com alfa (media-service e frame-exporter).
 *
 * Tamanho: Lottie é vetor; o quadro é desenhado na escala em que o lado maior chega a ~1080 px (sem passar de
 * 1920), para o clipe continuar nítido quando ampliado. Limites: 60 s e 60 quadros por segundo.
 *
 * .lottie é um zip com manifest.json, animations/<id>.json e imagens: é aberto aqui mesmo (só entradas guardadas
 * ou deflate), com limite de tamanho e sem aceitar caminhos que saiam da pasta.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const LOTTIE_RE = /\.(json|lottie)$/i;
const MAX_SECONDS = 60;
const MAX_FPS = 60;
const TARGET_SIDE = 1080;
const MAX_SIDE = 1920;
const MAX_ZIP_BYTES = 80 * 1024 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code, status: 400 });

/** Lê o diretório central de um zip pequeno e devolve [{ name, data() }]. */
function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw fail('LOTTIE_INVALID', 'Arquivo .lottie inválido (não é um zip).');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  let total = 0;
  for (let i = 0; i < count && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    total += usize;
    if (total > MAX_ZIP_BYTES) throw fail('LOTTIE_INVALID', 'Arquivo .lottie grande demais.');
    if (name.endsWith('/')) continue;
    out.push({
      name,
      data() {
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(start, start + csize);
        if (method === 0) return Buffer.from(raw);
        if (method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: MAX_ZIP_BYTES });
        throw fail('LOTTIE_INVALID', 'Arquivo .lottie com compressão não suportada.');
      }
    });
  }
  return out;
}

/** Extrai o .lottie para uma pasta temporária e devolve o caminho do JSON da primeira animação. */
function unpackDotLottie(file, dir) {
  const entries = zipEntries(fs.readFileSync(file));
  const safe = n => { const rel = path.normalize(n).replace(/^([/\\])+/, ''); return rel.startsWith('..') || path.isAbsolute(rel) ? null : rel; };
  let first = null;
  try {
    const manifest = JSON.parse(entries.find(e => e.name === 'manifest.json')?.data().toString('utf8') || '{}');
    const id = manifest.animations?.[0]?.id;
    if (id) first = entries.find(e => e.name === `animations/${id}.json` || e.name === `a/${id}.json`) || null;
  } catch {}
  first = first || entries.find(e => /^(animations|a)\/[^/]+\.json$/.test(e.name));
  if (!first) throw fail('LOTTIE_INVALID', 'O arquivo .lottie não tem nenhuma animação.');
  for (const e of entries) {
    const rel = safe(e.name);
    if (!rel) continue;
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.data());
  }
  // as imagens do .lottie ficam em /images (ou /i), fora da pasta do JSON: copia para onde o JSON as procura
  const json = path.join(dir, safe(first.name));
  for (const sub of ['images', 'i']) {
    const from = path.join(dir, sub);
    if (!fs.existsSync(from)) continue;
    for (const n of fs.readdirSync(from)) { const to = path.join(path.dirname(json), n); if (!fs.existsSync(to)) fs.copyFileSync(path.join(from, n), to); }
  }
  return json;
}

/** É um Lottie? (um .json qualquer não é: precisa de tamanho, taxa de quadros e camadas). */
function looksLikeLottie(data) {
  return Boolean(data && typeof data === 'object' && Array.isArray(data.layers) && Number(data.w) > 0 && Number(data.h) > 0 && Number(data.fr) > 0 && Number.isFinite(Number(data.op)));
}

function sizeFor(w, h) {
  const scale = Math.min(MAX_SIDE / Math.max(w, h), Math.max(1, TARGET_SIDE / Math.max(w, h)));
  const even = v => Math.max(2, Math.round(v * scale / 2) * 2);
  return { width: even(w), height: even(h) };
}

function ffmpegPath() {
  const r = require('../../integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) throw Object.assign(new Error('FFmpeg não encontrado'), { code: 'FFMPEG_MISSING' });
  return p;
}

/**
 * Desenha o Lottie de `file` (.json ou .lottie) e grava `outFile` (WebM com alfa).
 * Devolve { width, height, fps, frames, duration }.
 */
async function renderLottie(file, outFile, { onProgress } = {}) {
  const { LottieAnimation, createCanvas } = require('@napi-rs/canvas');
  if (!LottieAnimation) throw fail('LOTTIE_UNAVAILABLE', 'Esta instalação não tem o renderizador de Lottie.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lottie-'));
  try {
    const json = /\.lottie$/i.test(file) ? unpackDotLottie(file, tmp) : file;
    let data;
    try { data = JSON.parse(fs.readFileSync(json, 'utf8')); } catch { throw fail('LOTTIE_INVALID', 'Este arquivo .json não é uma animação Lottie.'); }
    if (!looksLikeLottie(data)) throw fail('LOTTIE_INVALID', 'Este arquivo .json não é uma animação Lottie (faltam tamanho, taxa de quadros ou camadas).');
    let anim;
    try { anim = LottieAnimation.loadFromFile(json); } catch (e) { throw fail('LOTTIE_INVALID', `Não deu para abrir a animação Lottie: ${e.message}`); }
    const duration = Number(anim.duration);
    if (!(duration > 0)) throw fail('LOTTIE_INVALID', 'A animação Lottie não tem duração.');
    if (duration > MAX_SECONDS + 0.01) throw fail('LOTTIE_TOO_LONG', `Animação longa demais (${Math.round(duration)} s; máximo ${MAX_SECONDS} s).`);
    const fps = Math.max(1, Math.min(MAX_FPS, Math.round(Number(anim.fps) * 1000) / 1000 || 30));
    const frames = Math.max(1, Math.round(duration * fps));
    const { width, height } = sizeFor(anim.width, anim.height);
    const canvas = createCanvas(width, height), ctx = canvas.getContext('2d');
    const out = path.join(tmp, 'out.webm');
    const child = spawn(ffmpegPath(), ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps), '-i', 'pipe:0',
      '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-crf', '18', '-b:v', '0', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1', '-auto-alt-ref', '0', '-g', '30', '-metadata:s:v:0', 'alpha_mode=1', '-an', out], { windowsHide: true });
    let err = '';
    child.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-4000); });
    const closed = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(new Error(`FFmpeg falhou (${code}): ${err.trim().split('\n').slice(-2).join(' ')}`))); });
    child.stdin.on('error', () => {}); // se o FFmpeg cair, o erro certo vem do close
    for (let i = 0; i < frames; i++) {
      ctx.clearRect(0, 0, width, height);
      anim.seekTime(Math.min(duration, i / fps));
      anim.render(ctx, { x: 0, y: 0, width, height });
      const px = ctx.getImageData(0, 0, width, height).data;
      if (!child.stdin.write(Buffer.from(px.buffer, px.byteOffset, px.byteLength))) await new Promise(r => child.stdin.once('drain', r));
      if (child.exitCode !== null) break;
      onProgress?.((i + 1) / frames);
    }
    child.stdin.end();
    await closed;
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.copyFileSync(out, outFile);
    return { width, height, fps, frames, duration: Math.round(frames / fps * 1000) / 1000, sourceWidth: anim.width, sourceHeight: anim.height };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/** Nome da mídia gerada: estável para o mesmo arquivo (reimportar não duplica). */
function lottieName(sourcePath, displayName) {
  const hash = crypto.createHash('sha1').update(fs.readFileSync(sourcePath)).update('|v1').digest('hex').slice(0, 8);
  const base = path.parse(displayName || sourcePath).name.replace(/-lottie-[a-f0-9]{8}$/, '').replace(/[^\p{L}\p{N} ._-]+/gu, '_').slice(0, 80) || 'animacao';
  return `${base}-lottie-${hash}.webm`;
}

module.exports = { renderLottie, lottieName, looksLikeLottie, zipEntries, LOTTIE_RE, MAX_SECONDS };
