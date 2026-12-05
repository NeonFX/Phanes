'use strict';
/**
 * Tocar um clipe ao contrário (clip.reversedFrom), como nos editores de celular: o trecho que o clipe usa vira uma
 * mídia nova, invertida (vídeo e áudio), e o clipe passa a apontar para ela começando do zero. Assim o corte, o
 * preview, a forma de onda, o proxy e a exportação funcionam sem nenhum caso especial; e cortar o início do clipe
 * invertido corta o que aparece primeiro na tela, como a pessoa espera.
 *
 * clip.reversedFrom = { mediaName, inPoint, span } guarda de onde veio. Desfazer a inversão volta para a mídia
 * original no trecho equivalente, mesmo depois de cortes no clipe invertido: a janela [r0, r0+s] do arquivo
 * invertido (span R) corresponde a [in + R − r0 − s, in + R − r0] na original.
 *
 * O vídeo é invertido em blocos de poucos segundos (o filtro reverse guarda todos os quadros na memória: 1 min de
 * 1080p passaria de 10 GB) e os blocos são concatenados de trás para frente. O áudio é invertido inteiro, de uma
 * vez, para não ter emendas audíveis entre blocos. O resultado fica em cache pelo trecho da origem: inverter,
 * desfazer e inverter de novo não refaz o arquivo.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const CHUNK = 3;              // segundos por bloco de vídeo invertido
const MAX_SPAN = 20 * 60;     // trecho máximo (s)
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|svg)$/i;
const r3 = v => Math.round(v * 1000) / 1000;

function ffmpeg() {
  const r = require('../../integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) throw Object.assign(new Error('FFmpeg não encontrado'), { code: 'FFMPEG_MISSING' });
  return p;
}

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg(), ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
    let err = '';
    child.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`FFmpeg falhou (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`)));
  });
}

/** Nome da mídia invertida: estável para o mesmo trecho da mesma origem (cache). */
function reversedName(mediaName, inPoint, span, isVideo) {
  const key = crypto.createHash('sha1').update(`${mediaName}|${r3(inPoint)}|${r3(span)}|v1`).digest('hex').slice(0, 8);
  const base = path.parse(mediaName).name.replace(/-invertido-[a-f0-9]{8}$/, '').slice(0, 80);
  return `${base}-invertido-${key}${isVideo ? '.mp4' : '.m4a'}`;
}

/** Gera (ou reaproveita) o arquivo invertido do trecho [inPoint, inPoint+span] da mídia. */
async function renderReversed(projectId, mediaName, inPoint, span, { onProgress } = {}) {
  const { storage } = require('../storage');
  const { mediaService } = require('../index');
  const info = mediaService.lookupMediaSync(projectId, mediaName) || {};
  const src = path.join(storage.projectPaths(projectId).raw, path.basename(mediaName));
  if (!fs.existsSync(src)) throw new Error(`Mídia não encontrada: ${mediaName}`);
  const isVideo = info.video !== false && !/\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(mediaName);
  const hasAudio = info.audio !== false;
  const name = reversedName(mediaName, inPoint, span, isVideo);
  const dest = path.join(storage.projectPaths(projectId).raw, name);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    if (!mediaService.lookupMediaSync(projectId, name)) await mediaService.importLocalMedia(projectId, dest, { targetName: name });
    return { mediaName: name, cached: true };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-reverse-'));
  try {
    const parts = [];
    let audioFile = null;
    if (hasAudio) {
      audioFile = path.join(tmp, 'a.wav');
      try { await run(['-ss', String(inPoint), '-t', String(span), '-i', src, '-vn', '-map', '0:a:0', '-af', 'areverse', '-c:a', 'pcm_s16le', audioFile]); }
      catch { audioFile = null; }   // a mídia diz ter áudio mas não tem faixa legível: segue sem áudio
    }
    if (isVideo) {
      const fps = Number(info.fps) > 0 ? Number(info.fps) : 30;
      const n = Math.max(1, Math.ceil(span / CHUNK - 1e-6));
      for (let i = n - 1, k = 0; i >= 0; i--, k++) {
        const s = inPoint + i * CHUNK, d = Math.min(CHUNK, inPoint + span - s);
        if (d <= 1 / fps / 2) continue;
        const out = path.join(tmp, `v${String(k).padStart(4, '0')}.mp4`);
        await run(['-ss', String(r3(s)), '-t', String(r3(d)), '-i', src, '-an', '-vf', `reverse,fps=${fps}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-video_track_timescale', '90000', out]);
        parts.push(out);
        onProgress?.((k + 1) / n);
      }
      const list = path.join(tmp, 'list.txt');
      fs.writeFileSync(list, parts.map(p => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      const muxed = path.join(tmp, 'out.mp4');
      const args = ['-f', 'concat', '-safe', '0', '-i', list];
      if (audioFile) args.push('-i', audioFile, '-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '256k', '-shortest');
      args.push('-c:v', 'copy', '-movflags', '+faststart', muxed);
      await run(args);
      fs.copyFileSync(muxed, dest);
    } else {
      if (!audioFile) throw new Error('Não há áudio para inverter nesta mídia');
      await run(['-i', audioFile, '-c:a', 'aac', '-b:a', '256k', dest]);
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
  await mediaService.importLocalMedia(projectId, dest, { targetName: name });
  return { mediaName: name, cached: false };
}

/**
 * Inverte o clipe (ou desfaz a inversão, se ele já estiver invertido) e grava na timeline numa operação só,
 * desfazível como qualquer edição.
 */
async function toggleReverse(projectId, clipId, options = {}) {
  const { timelineEngine } = require('../index');
  const C = require('../../engine/compositor');
  const tl = timelineEngine.getTimeline(projectId);
  const clip = (tl.clips || []).find(c => c.id === clipId);
  if (!clip) throw new Error(`Clipe não encontrado: ${clipId}`);
  if (!clip.mediaName || IMAGE_RE.test(clip.mediaName) || clip.mediaKind === 'image') throw new Error('Só clipes de vídeo ou áudio podem tocar ao contrário');
  if (clip.freeze) throw new Error('Quadro congelado não tem movimento para inverter');
  const client = options.client || 'editor';
  // o áudio separado do vídeo (detachAudio) inverte junto; a operação do vídeo vem antes porque o vínculo
  // arrasta o inPoint do áudio, e a do áudio em seguida grava o valor certo
  const linked = clip.linkedAudioId ? (tl.clips || []).find(c => c.id === clip.linkedAudioId && c.mediaName) : null;
  const targets = [clip, linked].filter(Boolean);
  const reversing = !clip.reversedFrom;
  const ops = [];
  for (const c of targets) {
    const span = C.sourceSpan(c);
    if (!reversing) {
      const rf = c.reversedFrom;
      if (!rf) continue;
      const back = Math.max(0, r3(Number(rf.inPoint) + Number(rf.span) - Number(c.inPoint || 0) - span));
      ops.push({ type: 'replaceClipSource', clipId: c.id, mediaName: rf.mediaName, inPoint: back, reversedFrom: null });
      continue;
    }
    if (c.reversedFrom) continue;
    if (span > MAX_SPAN) throw new Error(`Trecho longo demais para inverter (${Math.round(span)} s; máximo ${MAX_SPAN / 60} min). Corte o clipe antes.`);
    const inPoint = Number(c.inPoint || 0);
    const r = await renderReversed(projectId, c.mediaName, inPoint, span, c === clip ? options : {});
    ops.push({ type: 'replaceClipSource', clipId: c.id, mediaName: r.mediaName, inPoint: 0, reversedFrom: { mediaName: c.mediaName, inPoint, span: r3(span) } });
  }
  timelineEngine.applyOperations(projectId, ops, { client, summary: reversing ? 'Tocar ao contrário' : 'Tocar normal' });
  return { reversed: reversing, mediaName: timelineEngine.getTimeline(projectId).clips.find(c => c.id === clipId)?.mediaName };
}

module.exports = { toggleReverse, renderReversed, reversedName, CHUNK, MAX_SPAN };
