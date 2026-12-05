'use strict';
/**
 * Tratamento de voz não destrutivo (clip.audio.voice), aplicado na exportação pelo frame-exporter.
 *
 * analyze(files) mede a fala real (BS.1770 + bandas por RMS) e DERIVA a cadeia a partir da medida —
 * não é um preset fixo: cada parâmetro registra a medida que o motivou (reasons). A cadeia, nesta ordem:
 *   1. passa-altas 24 dB/oitava (2× biquad) 70–100 Hz — ronco, plosivas, grave de proximidade
 *   2. corte de "lama" (200–450 Hz) só quando a banda está acima do corpo da voz
 *   3. compressor 2:1–3:1 (pela faixa de loudness LRA), limiar relativo ao RMS da fala, joelho suave
 *   4. de-esser depois do compressor (que realça a sibilância): menor intensidade que traz os picos ao corpo
 *   5. presença (≈3,5 kHz) quando a voz está opaca; ar (shelf 10 kHz) só se a taxa de amostragem tiver banda
 *   6. ganho de compensação que devolve a loudness integrada original (o nivelamento do audio_balance,
 *      medido na origem, continua válido; o master normaliza para o alvo da entrega)
 * As medidas antes/depois (bandas, LRA, pico verdadeiro) ficam no resultado para auditoria.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const r1 = v => Math.round(v * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = (v, d) => Number.isFinite(+v) ? +v : d;

let ffmpegPath = null;
function ffmpeg() {
  // resolver o binário custa um processo (~0,3 s no Windows); a análise faz dezenas de passadas
  if (ffmpegPath) return ffmpegPath;
  const r = require('../../integrations/tool-locator').resolveFfmpegBinary();
  const p = typeof r === 'string' ? r : r?.path;
  if (!p) throw Object.assign(new Error('FFmpeg não encontrado'), { code: 'FFMPEG_MISSING' });
  ffmpegPath = p;
  return p;
}

function denoiseFilter({ nrDb, noiseFloorDb }) {
  const nr = r1(clamp(fin(nrDb, 0), 0.01, 24));
  const nf = r1(clamp(fin(noiseFloorDb, -50), -80, -20));
  return `afftdn=nr=${nr}:nf=${nf}:tn=1`;
}

/**
 * Extrai o áudio uma vez para WAV (float, taxa e canais originais) e roda fn sobre essas cópias.
 * Cada passada da análise lia o MP4 inteiro (demux de vídeo incluso): 32 passadas ≈ 69 s para 39 s de fala.
 */
function withAudioCopies(files, fn) {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cs-voice-'));
  try {
    const wavs = files.map((f, i) => {
      if (/\.wav$/i.test(f)) return f;
      const out = path.join(dir, `v${i}.wav`);
      const r = spawnSync(ffmpeg(), ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', '-i', f, '-vn', '-map', '0:a:0', '-c:a', 'pcm_f32le', out], { encoding: 'utf8' });
      return r.status === 0 && fs.existsSync(out) ? out : f;
    });
    return fn(wavs);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const BANDS = {
  full: '',
  low: 'lowpass=f=60,lowpass=f=60,lowpass=f=60,lowpass=f=60',
  mud: 'highpass=f=200,highpass=f=200,lowpass=f=450,lowpass=f=450',
  body: 'highpass=f=500,highpass=f=500,lowpass=f=2000,lowpass=f=2000',
  presence: 'highpass=f=2000,highpass=f=2000,lowpass=f=5000,lowpass=f=5000',
  sibilance: 'highpass=f=5000,highpass=f=5000,lowpass=f=9000,lowpass=f=9000'
};

function inputArgs(files) {
  const args = [];
  for (const f of files) args.push('-i', f);
  return { args, head: files.length > 1 ? `${files.map((_, i) => `[${i}:a]`).join('')}concat=n=${files.length}:v=0:a=1,` : '[0:a]' };
}

// as estatísticas do FFmpeg saem no stderr
function stats(files, chain, tail) {
  const { spawnSync } = require('node:child_process');
  const { args, head } = inputArgs(files);
  const graph = `${head}${[chain, tail].filter(Boolean).join(',')}`;
  const r = spawnSync(ffmpeg(), ['-hide_banner', '-nostats', ...args, '-filter_complex', graph, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw Object.assign(new Error(`FFmpeg falhou: ${String(r.stderr).slice(-400)}`), { code: 'VOICE_ANALYSIS_FAILED' });
  return `${r.stdout || ''}
${r.stderr}`;
}

/** RMS em janelas de 50 ms numa banda (valores em dBFS, ordenados) */
function frames(files, chain, band) {
  const out = stats(files, `${chain ? `${chain},` : ''}${band},asetnsamples=n=2400,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`, '');
  return out;
}
const pct = (a, p) => a.length ? a[Math.floor((a.length - 1) * p)] : null;

/**
 * Sibilância de pico: p98 das janelas de 50 ms em 5–9 kHz menos a mediana do corpo nas janelas com fala.
 * É o que o ouvido percebe como "s" estridente; a média da banda quase não muda com um de-esser.
 */
function sibilancePeak(files, chain = '', gate = null) {
  const body = parseFrames(frames(files, chain, BANDS.body)), sib = parseFrames(frames(files, chain, BANDS.sibilance));
  const g = pct(body, 0.35), speech = body.filter(v => v > g);
  return { peakDb: r1(pct(sib, 0.98) - pct(speech, 0.5)), medianDb: r1(pct(sib, 0.5) - pct(speech, 0.5)), gate: g };
}
function parseFrames(text) { return [...String(text).matchAll(/RMS_level=(-?[\d.]+)/g)].map(m => +m[1]).filter(v => v > -90).sort((a, b) => a - b); }

function measure(files, chain = '', gate = null) {
  const pre = chain ? `${chain},` : '';
  const bands = {};
  for (const [k, f] of Object.entries(BANDS)) {
    const out = stats(files, `${pre}${f ? `${f},` : ''}astats=measure_perchannel=none:measure_overall=RMS_level`, '');
    const rms = out.match(/RMS level dB:\s*(-?[\d.]+|-inf)/g)?.pop()?.split(':')[1]?.trim();
    bands[k] = rms === '-inf' || rms === undefined ? -120 : r1(+rms);
  }
  const eb = stats(files, `${pre}ebur128=peak=true`, '');
  const sum = eb.slice(eb.lastIndexOf('Summary:'));
  const num = rx => { const m = sum.match(rx); return m ? r1(+m[1]) : null; };
  const rel = k => r1(bands[k] - bands.body), sib = sibilancePeak(files, chain, gate);
  return { integratedLufs: num(/I:\s*(-?[\d.]+) LUFS/), lra: num(/LRA:\s*(-?[\d.]+) LU/), truePeak: num(/Peak:\s*(-?[\d.]+) dBFS/), rmsDb: bands.full,
    relativeToBodyDb: { sub60: rel('low'), mud: rel('mud'), presence: rel('presence'), sibilance: rel('sibilance') }, sibilancePeakDb: sib.peakDb, sibilanceMedianDb: sib.medianDb, gate: sib.gate };
}

/** F0 por autocorrelação em janelas sonoras (40 ms, 60–400 Hz); devolve p10/p50 em Hz. */
function fundamental(files) {
  const { spawnSync } = require('node:child_process');
  const { args, head } = inputArgs(files), SR = 16000;
  const r = spawnSync(ffmpeg(), ['-hide_banner', '-nostats', ...args, '-filter_complex', `${head}${files.length > 1 ? '' : ''}aresample=${SR},pan=mono|c0=c0[o]`, '-map', '[o]', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  if (r.status !== 0) return null;
  const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 4));
  const N = Math.round(SR * 0.04), hop = Math.round(SR * 0.02), lo = Math.floor(SR / 400), hi = Math.ceil(SR / 60), f0 = [];
  let maxE = 0; for (let i = 0; i + N < x.length; i += hop) { let e = 0; for (let j = 0; j < N; j++) e += x[i + j] * x[i + j]; maxE = Math.max(maxE, e); }
  for (let i = 0; i + N + hi < x.length; i += hop) {
    let e0 = 0; for (let j = 0; j < N; j++) e0 += x[i + j] * x[i + j];
    if (e0 < maxE * 0.02) continue;
    let best = 0, lag = 0;
    for (let L = lo; L <= hi; L++) { let c = 0, e1 = 0; for (let j = 0; j < N; j++) { c += x[i + j] * x[i + j + L]; e1 += x[i + j + L] * x[i + j + L]; } const v = c / Math.sqrt(e0 * e1 + 1e-12); if (v > best) { best = v; lag = L; } }
    if (best > 0.75) f0.push(SR / lag);
  }
  f0.sort((a, b) => a - b);
  return f0.length > 20 ? { p10: Math.round(pct(f0, 0.1)), p50: Math.round(pct(f0, 0.5)), frames: f0.length } : null;
}

function sampleRate(file) {
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(ffmpeg(), ['-hide_banner', '-i', file], { encoding: 'utf8' });
  const m = String(r.stderr).match(/Audio:[^\n]*?(\d{4,6}) Hz/); return m ? +m[1] : 48000;
}

/** Normaliza parâmetros vindos do agente/inspector (valores fora da faixa são presos, chaves desconhecidas descartadas). */
function normalize(v) {
  if (!v || typeof v !== 'object' || v.enabled === false) return v && v.enabled === false ? { enabled: false } : null;
  const nf = fin(v.noiseFloorDb ?? v.denoiseFloorDb, -50);
  return {
    enabled: true,
    hpf: Math.round(clamp(fin(v.hpf, 80), 60, 140)),
    denoise: Math.round(clamp(fin(v.denoise, 0), 0, 1) * 100) / 100,
    noiseFloorDb: r1(clamp(nf, -80, -20)),
    mudFreq: Math.round(clamp(fin(v.mudFreq, 300), 150, 600)), mudGain: r1(clamp(fin(v.mudGain, 0), -8, 0)),
    deess: Math.round(clamp(fin(v.deess, 0.3), 0, 0.95) * 100) / 100, deessFreq: Math.round(clamp(fin(v.deessFreq, 0.4), 0, 1) * 100) / 100,
    ratio: r1(clamp(fin(v.ratio, 2.5), 1, 6)), thresholdDb: r1(clamp(fin(v.thresholdDb, -24), -50, 0)),
    attackMs: Math.round(clamp(fin(v.attackMs, 10), 1, 100)), releaseMs: Math.round(clamp(fin(v.releaseMs, 140), 20, 1000)),
    presenceFreq: Math.round(clamp(fin(v.presenceFreq, 3500), 2000, 6000)), presenceGain: r1(clamp(fin(v.presenceGain, 0), -6, 6)),
    airGain: r1(clamp(fin(v.airGain, 0), 0, 4)), makeupDb: r1(clamp(fin(v.makeupDb, 0), -12, 12)),
    ...(Number.isFinite(+v.previewShelfDb) ? { previewShelfDb: r1(clamp(+v.previewShelfDb, -12, 0)) } : {}),
    ...(v.bypassPreview ? { bypassPreview: true } : {}),
    ...(v.reasons && typeof v.reasons === 'object' ? { reasons: Object.fromEntries(Object.entries(v.reasons).slice(0, 12).map(([k, x]) => [k, String(x).slice(0, 200)])) } : {}),
    ...(v.analyzedAt ? { analyzedAt: String(v.analyzedAt).slice(0, 40) } : {}),
    // ponto de partida escolhido (predefinição ou "auto"); some quando o ajuste fino muda um parâmetro
    ...(typeof v.preset === 'string' && /^[a-z][a-z-]{0,23}$/.test(v.preset) ? { preset: v.preset } : {})
  };
}

/** Filtros FFmpeg da cadeia (mesma ordem documentada acima). */
function filters(v) {
  // estágios vêm do compositor compartilhado: o preview (WebAudio) monta a mesma cadeia
  return require('../../engine/compositor').voiceChain(v).map(s => {
    switch (s.type) {
      case 'highpass': return `highpass=f=${s.freq}:p=${s.poles}`;
      case 'denoise': return denoiseFilter(s);
      case 'peaking': return `equalizer=f=${s.freq}:t=q:w=${s.q.toFixed(1)}:g=${s.gainDb}`;
      case 'compressor': return `acompressor=threshold=${Math.pow(10, s.thresholdDb / 20).toFixed(5)}:ratio=${s.ratio}:attack=${s.attackMs}:release=${s.releaseMs}:knee=${s.knee}:detection=rms`;
      case 'deesser': return `deesser=i=${s.intensity}:m=${s.intensity}:f=${s.freq}:s=o`;
      case 'highshelf': return `highshelf=f=${s.freq}:g=${s.gainDb}`;
      case 'gain': return `volume=${s.gainDb}dB`;
      default: return null;
    }
  }).filter(Boolean);
}

/**
 * Mede perfil de ruído em janelas de 50 ms (pós-HPF): piso dos quadros quietos (p10 > -90 dBFS),
 * mediana da fala ativa (p50), SNR, estacionariedade/IQR das janelas quietas (p25 - p05) e
 * razão de chiado agudo (> 4 kHz). Evita aplicar denoise em fala limpa ou ruído intermitente.
 */
function measureNoiseProfile(files, preFilter = '') {
  const { spawnSync } = require('node:child_process');
  const { args, head } = inputArgs(files);
  const SR = 48000;
  const graph = `${head}${preFilter ? `${preFilter},` : ''}aresample=${SR},pan=mono|c0=c0[o]`;
  const r = spawnSync(ffmpeg(), ['-hide_banner', '-nostats', ...args, '-filter_complex', graph, '-map', '[o]', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  if (r.status !== 0 || !r.stdout?.length) {
    return { noiseFloorDb: -80, speechMedianDb: -80, snrDb: 99, quietSpreadDb: 99, audSpreadDb: 99, hissRatioDb: -20, afftdnFloorDb: -50, autoDenoise: 0, stationary: false };
  }
  const x = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 4));
  // Biquad passa-altas Butterworth 4 kHz em 48 kHz para medir energia de chiado agudo
  const w0 = 2 * Math.PI * 4000 / SR;
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const cosw = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = ((1 + cosw) / 2) / a0, b1 = -(1 + cosw) / a0, b2 = ((1 + cosw) / 2) / a0;
  const a1 = (-2 * cosw) / a0, a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;

  const win = 2400; // 50 ms @ 48 kHz
  const fullWin = [];
  const hfWin = [];
  for (let i = 0; i + win <= x.length; i += win) {
    let sf = 0, sh = 0;
    for (let j = 0; j < win; j++) {
      const s = x[i + j];
      sf += s * s;
      const y = b0 * s + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = s; y2 = y1; y1 = y;
      sh += y * y;
    }
    fullWin.push(10 * Math.log10(sf / win + 1e-12));
    hfWin.push(10 * Math.log10(sh / win + 1e-12));
  }
  const audIdx = [];
  for (let i = 0; i < fullWin.length; i++) if (fullWin[i] > -90) audIdx.push(i);
  if (audIdx.length < 4) {
    return { noiseFloorDb: -80, speechMedianDb: -80, snrDb: 99, quietSpreadDb: 99, audSpreadDb: 99, hissRatioDb: -20, afftdnFloorDb: -50, autoDenoise: 0, stationary: false };
  }
  audIdx.sort((a, b) => fullWin[a] - fullWin[b]);
  const audSorted = audIdx.map(i => fullWin[i]);
  const noiseFloorDb = r1(pct(audSorted, 0.10));
  const speech = audSorted.filter(v => v > noiseFloorDb + 6);
  const speechMedianDb = r1(pct(speech.length >= 3 ? speech : audSorted, 0.50));
  const snrDb = r1(speechMedianDb - noiseFloorDb);

  // janelas quietas (20% inferiores > -90 dBFS): dispersão baixa indica ruído contínuo (ventoinha/chiado);
  // dispersão alta indica respiração, música de fundo ou silêncio digital recortado
  const quietCount = Math.max(4, Math.ceil(audIdx.length * 0.20));
  const quietIdx = audIdx.slice(0, quietCount);
  const quietVals = quietIdx.map(i => fullWin[i]);
  const quietSpreadDb = r1(pct(quietVals, 0.75) - pct(quietVals, 0.05));
  const audSpreadDb = r1(pct(audSorted, 0.25) - pct(audSorted, 0.05));
  const hissDiffs = quietIdx.map(i => hfWin[i] - fullWin[i]).sort((a, b) => a - b);
  const hissRatioDb = r1(pct(hissDiffs, 0.50));

  const stationary = quietSpreadDb <= 8;
  let autoDenoise = 0;
  if (snrDb < 30 && noiseFloorDb > -58 && stationary) {
    const snrNeed = clamp((30 - snrDb) / 13, 0, 1);
    const stationarity = clamp(1 - Math.max(0, quietSpreadDb - 3) / 5, 0, 1);
    const hissBoost = hissRatioDb > -14 ? 1.0 : hissRatioDb > -22 ? 0.88 : 0.75;
    autoDenoise = Math.round(clamp(0.50 * snrNeed * stationarity * hissBoost, 0, 0.50) * 100) / 100;
    if (autoDenoise < 0.04) autoDenoise = 0;
  }
  const afftdnFloorDb = r1(clamp(Math.min(speechMedianDb - 5.5, noiseFloorDb + 10.5), -80, -20));
  return { noiseFloorDb, speechMedianDb, snrDb, quietSpreadDb, audSpreadDb, hissRatioDb, afftdnFloorDb, autoDenoise, stationary };
}

/** Mede a voz e deriva a cadeia; mede de novo com a cadeia aplicada e ajusta o ganho de compensação. */
function analyze(files, overrides = {}) {
  if (!files.length) throw Object.assign(new Error('Sem áudio de voz para analisar'), { code: 'VOICE_EMPTY' });
  return withAudioCopies(files, wavs => analyzeFiles(wavs, overrides));
}

function analyzeFiles(files, overrides) {
  const before = measure(files), rel = before.relativeToBodyDb, sr = sampleRate(files[0]), reasons = {};
  // passa-altas: abaixo da fundamental da fala (≤ 0,8 × F0 p10, onde a atenuação de 24 dB/oitava já é ~1 dB),
  // subindo dentro de 70–100 Hz quando há energia sub-60 Hz relevante (ronco, plosivas)
  const f0 = fundamental(files), ceiling = f0 ? clamp(Math.floor(f0.p10 * 0.8 / 5) * 5, 70, 100) : 90;
  const want = rel.sub60 > -20 ? 100 : rel.sub60 > -30 ? 90 : 80, hpf = Math.min(want, ceiling);
  reasons.hpf = `F0 ${f0 ? `p10 ${f0.p10} Hz / mediana ${f0.p50} Hz` : 'não estimada'}; energia < 60 Hz a ${rel.sub60} dB do corpo → ${hpf} Hz, 24 dB/oitava (teto ${ceiling} Hz para não afinar a fundamental)`;

  const noise = measureNoiseProfile(files, `highpass=f=${hpf},highpass=f=${hpf}`);
  let denoise = noise.autoDenoise;
  const noiseFloorDb = Number.isFinite(+overrides.noiseFloorDb) ? r1(clamp(+overrides.noiseFloorDb, -80, -20)) : noise.afftdnFloorDb;
  if (overrides.denoise === false) denoise = 0;
  else if (typeof overrides.denoise === 'number' && Number.isFinite(overrides.denoise)) denoise = Math.round(clamp(overrides.denoise, 0, 1) * 100) / 100;
  const nrDb = denoise > 0.01 ? r1(clamp(denoise * 24, 0.5, 24)) : 0;
  const denoiseNote = overrides.denoise === false
    ? 'desligado manualmente'
    : (typeof overrides.denoise === 'number' ? `manual ${denoise} (${nrDb} dB em ${noiseFloorDb} dBFS)`
      : (denoise > 0.01 ? `auto conservador ${denoise} (${nrDb} dB em ${noiseFloorDb} dBFS)` : 'desligado (fala limpa ou ruído não estacionário)'));
  reasons.denoise = `SNR ${noise.snrDb} dB (piso ${noise.noiseFloorDb}, fala ${noise.speechMedianDb} dBFS), IQR ${noise.quietSpreadDb} dB, hiss ${noise.hissRatioDb} dB → ${denoiseNote}`;

  const mudGain = rel.mud > 5 ? -clamp(rel.mud - 5 + 1.5, 1.5, 4) : rel.mud > 2 ? -1.5 : 0;
  reasons.mud = `200–450 Hz a ${rel.mud} dB do corpo → ${mudGain ? `${r1(mudGain)} dB em 300 Hz` : 'sem corte (banda já contida)'}`;
  const ratio = before.lra > 9 ? 3 : before.lra > 6 ? 2.5 : 2;
  const thresholdDb = r1(before.rmsDb + 4);
  reasons.compressor = `LRA ${before.lra} LU, RMS ${before.rmsDb} dBFS → ${ratio}:1 a partir de ${thresholdDb} dBFS (ataque 10 ms preserva consoantes)`;
  // de-esser: menor intensidade que leva os picos de sibilância (p98, 5–9 kHz) a ≤ +0,5 dB da mediana do corpo
  let deess = 0; const tried = [];
  const pre = sibilancePeak(files, filters(normalize({ hpf, denoise, noiseFloorDb, mudGain, ratio, thresholdDb, deess: 0 })).join(','), before.gate);
  if (pre.peakDb > 0.5 && overrides.deess === undefined) {
    for (const i of [0.5, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85]) {
      const m = sibilancePeak(files, [...filters(normalize({ hpf, denoise, noiseFloorDb, mudGain, ratio, thresholdDb, deess: 0 })), `deesser=i=${i}:m=${i}:f=0.4:s=o`].join(','), before.gate); tried.push({ intensity: i, peakDb: m.peakDb, medianDb: m.medianDb }); deess = i;
      if (m.peakDb <= 0.5) break;
    }
  }
  reasons.deess = pre.peakDb > 0.5 ? `picos de sibilância a +${before.sibilancePeakDb} dB do corpo na origem, +${pre.peakDb} dB depois do compressor → intensidade ${deess} (${tried.map(t => `${t.intensity}:${t.peakDb}`).join(', ')})` : `picos de sibilância a ${pre.peakDb} dB do corpo depois do compressor → sem de-esser`;
  const presenceGain = rel.presence < -10 ? r1(clamp(-10 - rel.presence + 1, 1, 3)) : rel.presence < -6 ? 1 : 0;
  reasons.presence = `2–5 kHz a ${rel.presence} dB do corpo → ${presenceGain ? `+${presenceGain} dB em 3,5 kHz` : 'sem realce (voz já presente)'}`;
  const airGain = sr >= 32000 ? 1 : 0;
  reasons.air = sr >= 32000 ? `amostragem ${sr} Hz → shelf +1 dB em 10 kHz` : `amostragem ${sr} Hz não tem banda acima de ${sr / 2 / 1000} kHz → sem shelf de ar`;
  const cleanOverrides = { ...overrides };
  delete cleanOverrides.denoise;
  delete cleanOverrides.noiseFloorDb;
  let chain = normalize({ hpf, denoise, noiseFloorDb, mudGain, deess, ratio, thresholdDb, attackMs: 10, releaseMs: 140, presenceGain, airGain, makeupDb: 0, ...cleanOverrides });
  const pass1 = measure(files, filters(chain).join(','), before.gate);
  const makeupDb = r1(clamp((before.integratedLufs ?? 0) - (pass1.integratedLufs ?? 0), -12, 12));
  reasons.makeup = `compensa ${makeupDb} dB para manter ${before.integratedLufs} LUFS (o master normaliza a entrega)`;
  chain = normalize({ ...chain, makeupDb: overrides.makeupDb ?? makeupDb, reasons, analyzedAt: new Date().toISOString() });
  // efeito médio do de-esser nos agudos, medido nesta voz: o preview (WebAudio, sem de-esser) aplica
  // um shelf com esse ganho para soar como a exportação em média (o comportamento dinâmico fica só no export)
  if (chain.deess > 0.01) {
    const hf = c => { const o = stats(files, `${filters(c).join(',')},highpass=f=4500,highpass=f=4500,astats=measure_perchannel=none:measure_overall=RMS_level`, ''); const m = o.match(/RMS level dB:\s*(-?[\d.]+)/g)?.pop()?.split(':')[1]; return m ? +m : null; };
    const w = hf(chain), wo = hf({ ...chain, deess: 0 });
    if (w !== null && wo !== null) chain = normalize({ ...chain, previewShelfDb: r1(clamp(w - wo, -12, 0)) });
  }
  const after = measure(files, filters(chain).join(','), before.gate);
  return { sampleRate: sr, fundamental: fundamental(files), noise, before, after, chain, filters: filters(chain) };
}

const denoiseJobs = new Map();
const DENOISE_CACHE_KEEP = 16;

/** Mantém só as versões usadas mais recentemente (cada ajuste do controle gera um WAV do tamanho da mídia). */
function pruneDenoiseCache(cacheDir, keepFile) {
  try {
    const files = fs.readdirSync(cacheDir)
      .filter(n => /^denoise_[a-f0-9]{16}\.wav$/.test(n))
      .map(n => { const p = path.join(cacheDir, n); return { p, t: fs.statSync(p).mtimeMs }; })
      .sort((a, b) => b.t - a.t);
    for (const f of files.slice(DENOISE_CACHE_KEEP)) if (f.p !== keepFile) fs.rmSync(f.p, { force: true });
  } catch {}
}

/**
 * Gera e cacheia o WAV 48 kHz com exatamente o mesmo FFmpeg `afftdn` usado na exportação,
 * preservando a mídia original em `raw/` 100% intacta.
 */
async function ensureDenoisedAudio(projectId, mediaName, opts = {}) {
  const { storage } = require('../storage');
  const { mediaService } = require('../media/media-service');
  const srcFile = mediaService.resolveMediaFile(projectId, mediaName);
  const nrDb = r1(clamp(fin(opts.nrDb, 0), 0.01, 24));
  const noiseFloorDb = r1(clamp(fin(opts.noiseFloorDb, -50), -80, -20));
  // identidade do arquivo: SHA do índice de mídia (já calculado na importação); sem ele, tamanho+mtime.
  // Recalcular o SHA do arquivo inteiro a cada pedido custava segundos por movimento do controle.
  let identity = null;
  try { identity = mediaService.lookupMediaSync(projectId, mediaName)?.sha256 || null; } catch {}
  if (!identity) { const st = fs.statSync(srcFile); identity = `${st.size}:${Math.round(st.mtimeMs)}`; }
  const hash16 = crypto.createHash('sha256')
    .update(`${srcFile}|${identity}|nr=${nrDb}|nf=${noiseFloorDb}|v=2`)
    .digest('hex')
    .slice(0, 16);
  const cacheDir = path.join(storage.projectPaths(projectId).analysis, 'audio-cache');
  const outFile = path.join(cacheDir, `denoise_${hash16}.wav`);
  try {
    if (fs.existsSync(outFile) && fs.statSync(outFile).size > 44) {
      const now = new Date();
      try { fs.utimesSync(outFile, now, now); } catch {}
      return { file: outFile, cacheKey: hash16, nrDb, noiseFloorDb, cached: true };
    }
  } catch {}
  if (denoiseJobs.has(outFile)) return denoiseJobs.get(outFile);

  const job = (async () => {
    await fsp.mkdir(cacheDir, { recursive: true });
    const tmpFile = `${outFile}.${process.pid}.${Date.now()}.part.wav`;
    const filter = `aresample=48000,${denoiseFilter({ nrDb, noiseFloorDb })}`;
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn(
          ffmpeg(),
          ['-hide_banner', '-loglevel', 'error', '-y', '-i', srcFile, '-vn', '-map', '0:a:0', '-af', filter, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', tmpFile],
          { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
        );
        let err = '';
        proc.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-600); });
        proc.on('error', reject);
        proc.on('close', code => code === 0 ? resolve() : reject(Object.assign(new Error(`FFmpeg denoise falhou (${code}): ${err}`), { code: 'VOICE_DENOISE_FAILED' })));
      });
      await fsp.rename(tmpFile, outFile);
      pruneDenoiseCache(cacheDir, outFile);
      return { file: outFile, cacheKey: hash16, nrDb, noiseFloorDb, cached: false };
    } catch (err) {
      await fsp.rm(tmpFile, { force: true }).catch(() => {});
      throw err;
    }
  })().finally(() => denoiseJobs.delete(outFile));

  denoiseJobs.set(outFile, job);
  return job;
}

/** Escreve WAVs de comparação (cru e tratado) com a fala concatenada. */
function writePreviews(files, chain, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const { spawnSync } = require('node:child_process');
  const { args, head } = inputArgs(files);
  const out = {};
  for (const [k, f] of [['raw', ''], ['treated', filters(chain).join(',')]]) {
    const file = path.join(dir, `voice-${k}.wav`);
    const graph = `${head}${f || 'anull'}[o]`;
    const r = spawnSync(ffmpeg(), ['-hide_banner', '-y', ...args, '-filter_complex', graph, '-map', '[o]', '-c:a', 'pcm_s24le', file], { encoding: 'utf8' });
    if (r.status !== 0) throw Object.assign(new Error(`FFmpeg falhou: ${String(r.stderr).slice(-300)}`), { code: 'VOICE_PREVIEW_FAILED' });
    out[k] = file;
  }
  return out;
}

module.exports = { analyze, measure, measureNoiseProfile, filters, denoiseFilter, normalize, ensureDenoisedAudio, writePreviews };
