#!/usr/bin/env node
'use strict';

/**
 * Verificação acústica, espectral e ponta-a-ponta do Bloco A (Etapas A2 + A3):
 *   1. Denoise conservador (voz ruidosa ~15 dB SNR -> redução >= 8 dB sem degradar voz limpa ou ruído intermitente).
 *   2. Paridade preview × exportação com FFmpeg `afftdn` cacheado + HTTP Range 206 (/audio/denoised) + `audio-chain.js`.
 *   3. Prova espectral de Ducking `dynamic-eq` (zero phase cancellation em silêncio, recorte em 1200 Hz preservando 100 Hz),
 *      `hybrid` e `broadband` (padrão), além de paridade preview `BiquadFilterNode` peaking × exportação.
 *   4. Etapa A3: upload binário `POST /media/record-voiceover`, WAV 48 kHz em `raw/`, waveform, inserção atômica em `a1`,
 *      undo/redo, rota `overdub/preview` (segura contra path traversal), allowlist `/api/creative/` e visão via MCP stdio.
 *
 * Isolamento total numa pasta temporária, nunca toca projetos de usuários (`--keep` ou uma pasta como argumento guardam a evidência).
 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const qa = require('./lib/qa');
const OUT = qa.outDir('block-a-audio', { out: process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : qa.argValue('out') });

process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';

const { storage, timelineEngine, mediaService } = require('../../src/core');
const { computeFileSha256 } = require('../../src/core/media/media-service');
const { exportTimelineToFile } = require('../../src/core/export/frame-exporter');
const vp = require('../../src/core/voice/voice-processing');
const C = require('../../src/engine/compositor');
const { createHttpServer } = require('../../server');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const ffmpeg = getToolCapabilities().ffmpeg.path;
const ffprobe = getToolCapabilities().ffprobe.path;

function runFf(args, raw = false) {
  const r = spawnSync(ffmpeg, args, {
    windowsHide: true,
    encoding: raw ? undefined : 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (r.error || r.status !== 0) {
    throw new Error(`FFmpeg falhou: ${r.error?.message || String(r.stderr)}`);
  }
  return r.stdout;
}

function runFfprobeJson(file) {
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-print_format', 'json', file], {
    windowsHide: true,
    encoding: 'utf8'
  });
  if (r.error || r.status !== 0) throw new Error(`FFprobe falhou: ${r.error?.message || r.stderr}`);
  return JSON.parse(r.stdout);
}

function loudness(file, ss = null, t = null) {
  const seek = ss != null ? ['-ss', String(ss), '-t', String(t)] : [];
  const r = spawnSync(ffmpeg, ['-hide_banner', '-nostats', ...seek, '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (r.status !== 0) throw new Error(String(r.stderr).slice(-800));
  const summary = String(r.stderr).split('Summary:').pop() || '';
  const I = +(/I:\s+(-?[\d.]+) LUFS/.exec(summary) || [])[1];
  const tp = +(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary) || [])[1];
  return { I, truePeak: tp };
}

function rmsDbWindow(file, ss, t, filter = '') {
  const af = `${filter ? `${filter},` : ''}astats=metadata=0:measure_overall=RMS_level:measure_perchannel=none`;
  const r = spawnSync(ffmpeg, ['-hide_banner', '-nostats', '-ss', String(ss), '-t', String(t), '-i', file, '-af', af, '-f', 'null', '-'], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  if (r.status !== 0) throw new Error(String(r.stderr).slice(-800));
  const matches = String(r.stderr).match(/RMS level dB:\s*(-?[\d.]+|-inf)/g) || [];
  const last = matches.pop();
  if (!last) return -120;
  const val = last.split(':')[1].trim();
  return val === '-inf' ? -120 : Number(val);
}

const BANDS = [
  ['<150 Hz', 'lowpass=f=150'],
  ['150-500 Hz', 'highpass=f=150,lowpass=f=500'],
  ['0.5-2 kHz', 'highpass=f=500,lowpass=f=2000'],
  ['2-6 kHz', 'highpass=f=2000,lowpass=f=6000'],
  ['>6 kHz', 'highpass=f=6000']
];

function bands(file) {
  const out = {};
  for (const [name, f] of BANDS) {
    out[name] = rmsDbWindow(file, 0, 60, f);
  }
  return out;
}

function toneDb(file, hz, start, duration = 0.4) {
  const pcm = runFf(['-v', 'error', '-ss', String(start), '-t', String(duration), '-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1'], true);
  let re = 0, im = 0;
  const N = Math.floor(pcm.length / 4);
  for (let i = 0; i < N; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
    const v = pcm.readFloatLE(i * 4) * w;
    re += v * Math.cos((2 * Math.PI * hz * i) / 48000);
    im += v * Math.sin((2 * Math.PI * hz * i) / 48000);
  }
  const amp = (4 * Math.hypot(re, im)) / Math.max(1, N);
  return 20 * Math.log10(Math.max(1e-8, amp));
}

function wavFromFloat(channels, sampleRate) {
  const n = channels[0].length, nc = channels.length;
  const buf = Buffer.alloc(44 + n * nc * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * nc * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(nc, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * nc * 4, 28); buf.writeUInt16LE(nc * 4, 32); buf.writeUInt16LE(32, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * nc * 4, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) buf.writeFloatLE(channels[c][i], 44 + (i * nc + c) * 4);
  return buf;
}

function makePcm16MonoWav(durationSec = 2.0, sampleRate = 48000) {
  const n = Math.round(durationSec * sampleRate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const env = t >= 0.25 && t <= 1.75 ? 0.35 : 0.01;
    const s = env * (0.65 * Math.sin(2 * Math.PI * 210 * t) + 0.35 * Math.sin(2 * Math.PI * 520 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(s * 32767))), 44 + i * 2);
  }
  return buf;
}

function findBrowser() {
  return [
    process.env.CREATIVE_STUDIO_BROWSER,
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
      .filter(Boolean)
      .flatMap(p => [
        path.join(p, 'Microsoft/Edge/Application/msedge.exe'),
        path.join(p, 'Google/Chrome/Application/chrome.exe')
      ])
  ].filter(Boolean).find(p => fs.existsSync(p));
}

async function runBrowser(fn) {
  const puppeteer = require('puppeteer-core');
  const browserPath = findBrowser();
  if (!browserPath) throw new Error('Edge/Chrome não encontrado para testes OfflineAudioContext');
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--no-first-run', '--disable-extensions'] });
  try {
    const page = await browser.newPage();
    const chainSrc = fs.readFileSync(path.join(ROOT, 'web/editor/js/audio-chain.js'), 'utf8').replace(/^export /gm, '');
    await page.setContent('<!doctype html><title>block-a-qa</title>');
    await page.addScriptTag({
      content: `window.__chain = (function(){ ${chainSrc}; return { buildVoiceNodes, configureLimiter, configureDuckingFilter, computeDuckingFrame }; })();`
    });
    return await fn(page);
  } finally {
    await browser.close();
  }
}

async function main() {
  const report = { outDir: OUT, checks: {} };
  const sampleVoice = qa.fixtureOptional('speech/narracao-bruta.wav');
  const fixtures = path.join(OUT, 'fixtures');
  fs.mkdirSync(fixtures, { recursive: true });

  // Prepara amostra limpa base (1.2s silêncio + 4s fala + 1.2s silêncio, 48 kHz estéreo)
  const cleanPad = path.join(fixtures, 'clean-pad.wav');
  if (sampleVoice) {
    runFf([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000:d=1.2',
      '-ss', '0.5', '-t', '4.0', '-i', sampleVoice,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000:d=1.2',
      '-filter_complex', '[0:a]aresample=48000[a0];[1:a]aresample=48000,aformat=channel_layouts=stereo[a1];[2:a]aresample=48000[a2];[a0][a1][a2]concat=n=3:v=0:a=1[o]',
      '-map', '[o]', '-c:a', 'pcm_f32le', cleanPad
    ]);
  } else {
    runFf([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', "aevalsrc=(0.28*sin(2*PI*220*t)+0.16*sin(2*PI*660*t))*(0.55+0.45*sin(2*PI*3.5*t))*between(t\\,1.2\\,5.2):s=48000:d=6.4",
      '-ac', '2', '-c:a', 'pcm_f32le', cleanPad
    ]);
  }

  // Fala ruidosa ~15 dB SNR com ruído estacionário de sala/ventilador
  const noisySpeech = path.join(fixtures, 'noisy-speech.wav');
  runFf([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', cleanPad,
    '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.085:r=48000:d=6.4',
    '-filter_complex', '[0:a]highpass=f=80,volume=-1dB[v];[1:a]lowpass=f=6000,pan=stereo|c0=c0|c1=c0[n];[v][n]amix=inputs=2:normalize=0:duration=first[o]',
    '-map', '[o]', '-c:a', 'pcm_f32le', noisySpeech
  ]);

  // Fala limpa com ruído intermitente/não-estacionário nos trechos sem fala
  const burstSpeech = path.join(fixtures, 'intermittent-speech.wav');
  runFf([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', cleanPad,
    '-f', 'lavfi', '-i', 'anoisesrc=color=white:amplitude=0.08:r=48000:d=6.4',
    '-filter_complex', "[1:a]volume='if(lt(mod(t\\,0.6)\\,0.18)\\,0.9\\,0.002)':eval=frame,pan=stereo|c0=c0|c1=c0[n];[0:a][n]amix=inputs=2:normalize=0:duration=first[o]",
    '-map', '[o]', '-c:a', 'pcm_f32le', burstSpeech
  ]);

  // ============================================================
  // 1. A2 DENOISE CONSERVADOR (ruído estacionário vs limpo vs intermitente)
  // ============================================================
  console.log('1. Verificando calibração conservadora de denoise...');
  const cleanAnalysis = vp.analyze([cleanPad]);
  assert.equal(cleanAnalysis.chain.denoise, 0, `Fala limpa não deveria ativar denoise automático (obteve ${cleanAnalysis.chain.denoise})`);

  const burstAnalysis = vp.analyze([burstSpeech]);
  assert.equal(burstAnalysis.chain.denoise, 0, `Ruído intermitente não-estacionário não deveria ativar denoise automático (spread=${burstAnalysis.noise.quietSpreadDb}, got=${burstAnalysis.chain.denoise})`);

  const noisyAnalysis = vp.analyze([noisySpeech]);
  assert.ok(noisyAnalysis.noise.snrDb < 30, `SNR esperado < 30 dB, obteve ${noisyAnalysis.noise.snrDb}`);
  assert.ok(noisyAnalysis.noise.quietSpreadDb <= 8, `Ruído estacionário esperado <= 8 dB spread, obteve ${noisyAnalysis.noise.quietSpreadDb}`);
  assert.ok(noisyAnalysis.chain.denoise > 0 && noisyAnalysis.chain.denoise <= 0.5, `Denoise automático fora da faixa conservadora (0..0.50): ${noisyAnalysis.chain.denoise}`);

  report.checks.conservativeDenoise = {
    cleanDenoise: cleanAnalysis.chain.denoise,
    cleanSnrDb: cleanAnalysis.noise.snrDb,
    burstDenoise: burstAnalysis.chain.denoise,
    burstSpreadDb: burstAnalysis.noise.quietSpreadDb,
    noisyDenoise: noisyAnalysis.chain.denoise,
    noisyFloorDb: noisyAnalysis.chain.noiseFloorDb,
    noisySnrDb: noisyAnalysis.noise.snrDb,
    noisySpreadDb: noisyAnalysis.noise.quietSpreadDb,
    reason: noisyAnalysis.chain.reasons.denoise
  };

  // Inicia servidor HTTP em porta efêmera
  const server = createHttpServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    // ============================================================
    // 2. EXPORT + CACHE FFmpeg DENOISE + RANGE 206 + PARIDADE PREVIEW×EXPORT
    // ============================================================
    console.log('2. Verificando cache FFmpeg /audio/denoised, HTTP 206, redução >= 8 dB e paridade preview × export...');
    const p1 = storage.createProject({ title: 'Block A Studio Sound QA', fps: '30/1' });
    await mediaService.importLocalMedia(p1.id, noisySpeech, { targetName: 'noisy.wav' });
    const rawShaBefore = await computeFileSha256(mediaService.resolveMediaFile(p1.id, 'noisy.wav'));

    timelineEngine.applyOperations(p1.id, [
      { type: 'setSettings', width: 320, height: 180, audioNormalize: false, clippingProtection: true },
      { type: 'addMedia', clipId: 'v1', mediaName: 'noisy.wav', trackId: 'a1', start: 0, duration: 6.4 }
    ], { client: 'qa-block-a' });

    const calRes = await fetch(`${baseUrl}/projects/${p1.id}/audio/calibrate-voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clipId: 'v1' })
    });
    assert.equal(calRes.status, 200, `POST /audio/calibrate-voice falhou: ${calRes.status}`);
    const calJson = await calRes.json();
    assert.equal(calJson.ok, true);
    assert.ok(calJson.voice.enabled === true && calJson.voice.denoise > 0 && calJson.voice.denoise <= 0.5);
    const tlCal = timelineEngine.getTimeline(p1.id);
    const voiceCfg = tlCal.clips.find(c => c.id === 'v1').audio.voice;

    // pedaços da mesma gravação: uma análise, a mesma cadeia em todos e uma revisão só (um passo de desfazer)
    {
      const pm = storage.createProject({ title: 'Block A Studio Sound pedaços', fps: '30/1' });
      await mediaService.importLocalMedia(pm.id, noisySpeech, { targetName: 'noisy.wav' });
      await mediaService.importLocalMedia(pm.id, cleanPad, { targetName: 'clean.wav' });
      timelineEngine.applyOperations(pm.id, [
        { type: 'addMedia', clipId: 'p1', mediaName: 'noisy.wav', trackId: 'a1', start: 0, duration: 3, inPoint: 0 },
        { type: 'addMedia', clipId: 'p2', mediaName: 'noisy.wav', trackId: 'a1', start: 3, duration: 3, inPoint: 3 },
        { type: 'addMedia', clipId: 'c1', mediaName: 'clean.wav', trackId: 'a1', start: 6, duration: 2 }
      ], { client: 'qa-block-a' });
      const { revision: rev, revisionNumber: revN } = timelineEngine.getTimeline(pm.id);
      const cal = url => fetch(`${baseUrl}/projects/${pm.id}/audio/calibrate-voice`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(url) });
      const mixed = await cal({ clipIds: ['p1', 'c1'] });
      assert.equal(mixed.status, 400, 'clipes de mídias diferentes numa calibração só deveriam ser recusados');
      const both = await cal({ clipIds: ['p1', 'p2'], expectedRevision: rev });
      assert.equal(both.status, 200, `calibrar dois pedaços falhou: ${both.status}`);
      const bj = await both.json();
      assert.deepEqual(bj.clipIds, ['p1', 'p2']);
      const tlm = timelineEngine.getTimeline(pm.id);
      assert.equal(tlm.revisionNumber, revN + 1, 'os dois pedaços deveriam mudar numa revisão só');
      const [v1p, v2p] = ['p1', 'p2'].map(id => tlm.clips.find(c => c.id === id).audio.voice);
      assert.ok(v1p?.enabled && JSON.stringify(v1p) === JSON.stringify(v2p), 'os pedaços deveriam receber a mesma cadeia');
      assert.ok(!tlm.clips.find(c => c.id === 'c1').audio?.voice, 'o clipe da outra mídia não deveria mudar');

      // revisão velha: recusada na hora, antes de analisar
      const stale = await cal({ clipIds: ['p1', 'p2'], expectedRevision: rev });
      assert.equal(stale.status, 409, `revisão velha deveria dar 409: ${stale.status}`);
      assert.equal((await stale.json()).code, 'REVISION_CONFLICT');

      // editar enquanto a análise roda (segundos) não descarta a calibração: aplica na revisão nova, nos clipes que
      // continuam lá, sem desfazer a edição feita no meio
      const orig = vp.analyzeAsync;
      vp.analyzeAsync = async (...a) => {
        const r = await orig(...a);
        timelineEngine.applyOperations(pm.id, [{ type: 'deleteClip', clipId: 'p2' }, { type: 'setVolume', clipId: 'c1', volume: 0.5 }], { client: 'qa-meio' });
        return r;
      };
      try {
        const midRev = timelineEngine.getTimeline(pm.id);
        const mid = await cal({ clipIds: ['p1', 'p2'], expectedRevision: midRev.revision, denoise: 0.3 });
        assert.equal(mid.status, 200, `edição durante a análise não deveria dar conflito: ${mid.status}`);
        assert.deepEqual((await mid.json()).clipIds, ['p1'], 'só o clipe que continuou na timeline');
        const after = timelineEngine.getTimeline(pm.id);
        assert.equal(after.revisionNumber, midRev.revisionNumber + 2, 'a edição do meio e a calibração, uma revisão cada');
        assert.equal(after.clips.find(c => c.id === 'c1').audio.volume, 0.5, 'a edição feita no meio continua');
        assert.ok(after.clips.find(c => c.id === 'p1').audio.voice?.enabled);

        // todos os clipes saíram durante a análise: nada aplicado, e o motivo
        vp.analyzeAsync = async (...a) => {
          const r = await orig(...a);
          timelineEngine.applyOperations(pm.id, [{ type: 'deleteClip', clipId: 'p1' }], { client: 'qa-meio' });
          return r;
        };
        const gone = await cal({ clipIds: ['p1'] });
        assert.equal(gone.status, 409);
        assert.equal((await gone.json()).code, 'CLIPS_CHANGED');
      } finally { vp.analyzeAsync = orig; }

      // Equilibrar: a revisão vale no começo; o plano é feito sobre a timeline relida depois das medições
      const ab = require('../../src/core/audio/audio-balance');
      timelineEngine.applyOperations(pm.id, [{ type: 'addMedia', clipId: 'p3', mediaName: 'noisy.wav', trackId: 'a1', start: 0, duration: 3, inPoint: 0 }], { client: 'qa-block-a' });
      const balRev = timelineEngine.getTimeline(pm.id);
      await assert.rejects(ab.balance(pm.id, { preset: 'youtube', expectedRevision: 'revision-1' }), e => e.code === 'REVISION_CONFLICT');
      const running = ab.balance(pm.id, { preset: 'youtube', expectedRevision: balRev.revision });
      // roda enquanto as medições esperam o FFmpeg
      timelineEngine.applyOperations(pm.id, [{ type: 'addMarker', markerId: 'meio', time: 1, label: 'no meio' }], { client: 'qa-meio' });
      const balanced = await running;
      assert.ok(balanced.ok && balanced.changes > 0, 'o equilíbrio deveria aplicar mesmo com a edição no meio');
      const afterBal = timelineEngine.getTimeline(pm.id);
      assert.ok(afterBal.markers.some(m => m.id === 'meio'), 'o marcador criado no meio continua');
      assert.equal(afterBal.revision, balanced.revision);
    }

    const nr = Math.round(Math.max(0.5, Math.min(24, voiceCfg.denoise * 24)) * 10) / 10;
    const nf = Math.round(Math.max(-80, Math.min(-20, voiceCfg.noiseFloorDb)) * 10) / 10;

    const denoiseUrl = `${baseUrl}/projects/${p1.id}/audio/denoised?media=noisy.wav&nr=${nr}&nf=${nf}`;
    const denRes = await fetch(denoiseUrl);
    assert.equal(denRes.status, 200, `GET /audio/denoised falhou: ${denRes.status}`);
    const denBuf = Buffer.from(await denRes.arrayBuffer());
    assert.equal(denBuf.subarray(0, 4).toString('ascii'), 'RIFF', 'WAV cacheado inválido');

    const rangeRes = await fetch(denoiseUrl, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(rangeRes.status, 206, `Range 206 esperado em /audio/denoised, obteve ${rangeRes.status}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 1024);

    // Garante mídia raw intacta após calibração e geração de cache
    const rawShaAfter = await computeFileSha256(mediaService.resolveMediaFile(p1.id, 'noisy.wav'));
    assert.equal(rawShaAfter, rawShaBefore, 'Arquivo original em raw/ foi modificado!');

    // Exporta vídeo com Studio Sound ativado vs raw sem tratamento
    const expDenoised = path.join(OUT, 'exp-denoised.mp4');
    await exportTimelineToFile(p1.id, tlCal, expDenoised, { width: 320, height: 180, quality: 'draft', encoder: 'libx264' });

    const expRawNoiseBefore = rmsDbWindow(noisySpeech, 0.2, 0.8);
    const expNoiseAfter = rmsDbWindow(expDenoised, 0.2, 0.8);
    const noiseReductionDb = expRawNoiseBefore - expNoiseAfter;
    assert.ok(noiseReductionDb >= 8, `Redução do piso de ruído insuficiente: ${noiseReductionDb.toFixed(2)} dB (< 8 dB)`);

    const rawSpeechLufs = loudness(noisySpeech, 1.5, 3.6).I;
    const expSpeechLufs = loudness(expDenoised, 1.5, 3.6).I;
    const speechShiftLu = Math.abs(expSpeechLufs - rawSpeechLufs);
    assert.ok(speechShiftLu <= 1.2, `Desvio de loudness na fala muito alto após denoise: ${speechShiftLu.toFixed(2)} LU`);

    // Preview WebAudio (Edge headless OfflineAudioContext) com o WAV cacheado + voiceChain
    const stages = C.voiceChain(voiceCfg);
    const lim = C.masterLimiter(tlCal.settings);
    const prevWavPath = path.join(OUT, 'preview-denoised.wav');
    const prevChannels = await runBrowser(async page => {
      const b64 = denBuf.toString('base64');
      return page.evaluate(async (wavB64, stg, limSpec) => {
        const bytes = Uint8Array.from(atob(wavB64), c => c.charCodeAt(0));
        const probe = new OfflineAudioContext(2, 48000, 48000);
        const buf = await probe.decodeAudioData(bytes.buffer);
        const ctx = new OfflineAudioContext(2, buf.length, 48000);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const { nodes } = window.__chain.buildVoiceNodes(ctx, stg);
        const comp = ctx.createDynamicsCompressor();
        const trim = ctx.createGain();
        window.__chain.configureLimiter(comp, trim, limSpec);
        if (nodes.length) {
          src.connect(nodes[0]);
          nodes[nodes.length - 1].connect(comp);
        } else {
          src.connect(comp);
        }
        comp.connect(trim).connect(ctx.destination);
        src.start();
        const rendered = await ctx.startRendering();
        return [Array.from(rendered.getChannelData(0)), Array.from(rendered.getChannelData(1))];
      }, b64, stages, lim);
    });
    fs.writeFileSync(prevWavPath, wavFromFloat(prevChannels.map(a => Float32Array.from(a)), 48000));

    // Compara áudio decodificado do export vs preview novo em 5 bandas e LUFS integrado
    const expWavPath = path.join(OUT, 'exp-denoised-decoded.wav');
    runFf(['-hide_banner', '-loglevel', 'error', '-y', '-i', expDenoised, '-vn', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_f32le', expWavPath]);
    const prevL = loudness(prevWavPath);
    const expL = loudness(expWavPath);
    const prevBands = bands(prevWavPath);
    const expBands = bands(expWavPath);
    const bandDiffs = Object.fromEntries(Object.keys(expBands).map(k => [k, +(prevBands[k] - expBands[k]).toFixed(2)]));
    const maxBandGap = Math.max(...Object.values(bandDiffs).map(Math.abs));
    const luGap = Math.abs(prevL.I - expL.I);
    assert.ok(luGap <= 1.0, `Paridade LUFS preview vs export excedeu 1.0 LU: ${luGap.toFixed(2)} LU`);
    assert.ok(maxBandGap <= 1.5, `Paridade espectral preview vs export excedeu 1.5 dB: ${maxBandGap.toFixed(2)} dB`);

    report.checks.denoiseAndParity = {
      noiseFloorBeforeDb: +expRawNoiseBefore.toFixed(2),
      noiseFloorAfterDb: +expNoiseAfter.toFixed(2),
      noiseReductionDb: +noiseReductionDb.toFixed(2),
      speechShiftLu: +speechShiftLu.toFixed(2),
      previewVsExportLuGap: +luGap.toFixed(2),
      previewVsExportMaxBandGapDb: +maxBandGap.toFixed(2),
      bandDiffsDb: bandDiffs,
      range206Ok: true,
      rawFileUntouched: true
    };

    // ============================================================
    // 3. PROVA ESPECTRAL DUCKING (DYNAMIC-EQ, HYBRID, BROADBAND, PREVIEW PARITY)
    // ============================================================
    console.log('3. Verificando prova espectral dynamic-eq (zero phase cancel), hybrid, broadband e preview...');
    const p2 = storage.createProject({ title: 'Block A Ducking QA', fps: '30/1' });
    const music3Tone = path.join(fixtures, 'music-3tone.wav');
    const speechGate = path.join(fixtures, 'speech-gate.wav');
    // Música 3 tons puros (100 Hz grave, 1200 Hz vocal, 8000 Hz agudos) durante 4 s
    runFf([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'aevalsrc=0.11*sin(2*PI*100*t)+0.11*sin(2*PI*1200*t)+0.11*sin(2*PI*8000*t):s=48000:d=4',
      '-ac', '2', '-c:a', 'pcm_f32le', music3Tone
    ]);
    // Voz em 310 Hz ativa entre 1.5 s e 3.2 s (~-14 dBFS), silêncio no início e no fim
    runFf([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'aevalsrc=0.35*sin(2*PI*310*t)*between(t\\,1.5\\,3.2):s=48000:d=4',
      '-ac', '2', '-c:a', 'pcm_f32le', speechGate
    ]);
    await mediaService.importLocalMedia(p2.id, speechGate, { targetName: 'voice.wav' });
    await mediaService.importLocalMedia(p2.id, music3Tone, { targetName: 'music.wav' });

    // Verifica compatibilidade retroativa: sem `mode`, padrão DEVE permanecer 'broadband'
    timelineEngine.applyOperations(p2.id, [
      { type: 'setSettings', width: 320, height: 180, audioNormalize: false, clippingProtection: true },
      { type: 'addMedia', clipId: 'v', mediaName: 'voice.wav', trackId: 'a1', start: 0, duration: 4 },
      { type: 'addMedia', clipId: 'm', mediaName: 'music.wav', trackId: 'a2', start: 0, duration: 4 },
      { type: 'configureDucking', enabled: false }
    ], { client: 'qa-duck' });
    const defaultModeBefore = timelineEngine.getTimeline(p2.id).settings.audioDucking.mode;
    assert.equal(defaultModeBefore, 'broadband', `Modo padrão deve permanecer 'broadband', veio '${defaultModeBefore}'`);

    // Baseline sem ducking
    const expOff = path.join(OUT, 'duck-off.mp4');
    await exportTimelineToFile(p2.id, timelineEngine.getTimeline(p2.id), expOff, { width: 320, height: 180, quality: 'draft', encoder: 'libx264' });
    const baseQuiet = {
      f100: toneDb(expOff, 100, 0.4, 0.45),
      f1200: toneDb(expOff, 1200, 0.4, 0.45),
      f8000: toneDb(expOff, 8000, 0.4, 0.45)
    };

    // 3a) Dynamic-EQ
    timelineEngine.applyOperations(p2.id, [
      { type: 'configureDucking', enabled: true, mode: 'dynamic-eq', thresholdDb: -26, carveFreqHz: 1200, carveQ: 1.4, carveDb: -9, attackMs: 40, releaseMs: 250 }
    ], { client: 'qa-duck' });
    const tlDyn = timelineEngine.getTimeline(p2.id);
    assert.equal(tlDyn.settings.audioDucking.mode, 'dynamic-eq');
    const expDyn = path.join(OUT, 'duck-dynamic-eq.mp4');
    await exportTimelineToFile(p2.id, tlDyn, expDyn, { width: 320, height: 180, quality: 'draft', encoder: 'libx264' });

    const dynQuiet = {
      f100: toneDb(expDyn, 100, 0.4, 0.45),
      f1200: toneDb(expDyn, 1200, 0.4, 0.45),
      f8000: toneDb(expDyn, 8000, 0.4, 0.45)
    };
    const silentDeviation = {
      f100: Math.abs(dynQuiet.f100 - baseQuiet.f100),
      f1200: Math.abs(dynQuiet.f1200 - baseQuiet.f1200),
      f8000: Math.abs(dynQuiet.f8000 - baseQuiet.f8000)
    };
    for (const [band, dev] of Object.entries(silentDeviation)) {
      assert.ok(dev < 0.1, `Dynamic-EQ em silêncio deve ter desvio < 0.1 dB (sem cancelamento de fase), ${band}=${dev.toFixed(4)} dB`);
    }

    const dynSpeech = {
      f100: toneDb(expDyn, 100, 2.0, 0.5),
      f1200: toneDb(expDyn, 1200, 2.0, 0.5),
      f8000: toneDb(expDyn, 8000, 2.0, 0.5)
    };
    const dynDrop100 = baseQuiet.f100 - dynSpeech.f100;
    const dynDrop1200 = baseQuiet.f1200 - dynSpeech.f1200;
    const dynDrop8000 = baseQuiet.f8000 - dynSpeech.f8000;
    assert.ok(dynDrop1200 >= 6.0, `Dynamic-EQ na fala deveria cortar 1200 Hz >= 6 dB, cortou ${dynDrop1200.toFixed(2)} dB`);
    assert.ok(dynDrop100 <= 1.5, `Dynamic-EQ não deveria cortar 100 Hz (> 1.5 dB), cortou ${dynDrop100.toFixed(2)} dB`);
    assert.ok(dynDrop8000 <= 1.5, `Dynamic-EQ não deveria cortar 8000 Hz (> 1.5 dB), cortou ${dynDrop8000.toFixed(2)} dB`);

    const dynRecov1200 = Math.abs(toneDb(expDyn, 1200, 3.6, 0.35) - baseQuiet.f1200);
    assert.ok(dynRecov1200 < 0.6, `Dynamic-EQ não recuperou 1200 Hz após a fala (desvio=${dynRecov1200.toFixed(2)} dB)`);
    const dynTail1200 = Math.abs(toneDb(expDyn, 1200, 3.88, 0.1) - baseQuiet.f1200);
    assert.ok(dynTail1200 < 0.6, `Dynamic-EQ alterou 1200 Hz no fim da exportação (desvio=${dynTail1200.toFixed(2)} dB)`);

    // 3b) Preview WebAudio (Edge headless) do BiquadFilterNode peaking vs Export Dynamic-EQ
    const duckSpecDyn = C.duckingSpec(tlDyn.settings.audioDucking);
    const prevDynWav = path.join(OUT, 'preview-duck-dyn.wav');
    const musicBytes = fs.readFileSync(music3Tone);
    const speechBytes = fs.readFileSync(speechGate);
    const prevDynChannels = await runBrowser(async page => {
      return page.evaluate(async (mB64, sB64, spec) => {
        const dec = async b64 => {
          const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
          const probe = new OfflineAudioContext(2, 48000, 48000);
          return probe.decodeAudioData(bytes.buffer);
        };
        const [mBuf, sBuf] = await Promise.all([dec(mB64), dec(sB64)]);
        const ctx = new OfflineAudioContext(2, mBuf.length, 48000);
        const mSrc = ctx.createBufferSource(); mSrc.buffer = mBuf;
        const sSrc = ctx.createBufferSource(); sSrc.buffer = sBuf;
        const eqNode = ctx.createBiquadFilter();
        const duckGain = ctx.createGain();
        window.__chain.configureDuckingFilter(eqNode, spec);
        mSrc.connect(eqNode).connect(duckGain).connect(ctx.destination);
        sSrc.connect(ctx.destination);
        // Programa curva a cada 20 ms usando exatamente computeDuckingFrame()
        const hop = Math.round(48000 * 0.02);
        const mono = sBuf.getChannelData(0);
        let curGain = 1, curCarve = 0;
        for (let off = 0; off < mono.length; off += hop) {
          const frame = mono.subarray(off, Math.min(mono.length, off + hop));
          const d = window.__chain.computeDuckingFrame(frame, spec, curGain, curCarve);
          curGain = d.broadbandGain;
          curCarve = d.carveGainDb;
          const t = off / 48000;
          duckGain.gain.setTargetAtTime(d.broadbandGain, t, Math.max(0.01, d.broadbandTau));
          eqNode.gain.setTargetAtTime(d.carveGainDb, t, Math.max(0.01, d.carveTau));
        }
        mSrc.start(0);
        sSrc.start(0);
        const out = await ctx.startRendering();
        return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
      }, musicBytes.toString('base64'), speechBytes.toString('base64'), duckSpecDyn);
    });
    fs.writeFileSync(prevDynWav, wavFromFloat(prevDynChannels.map(a => Float32Array.from(a)), 48000));
    const prevDynSpeech = {
      f100: toneDb(prevDynWav, 100, 2.0, 0.5),
      f1200: toneDb(prevDynWav, 1200, 2.0, 0.5),
      f8000: toneDb(prevDynWav, 8000, 2.0, 0.5)
    };
    const dynPreviewParity = {
      d100: +(prevDynSpeech.f100 - dynSpeech.f100).toFixed(2),
      d1200: +(prevDynSpeech.f1200 - dynSpeech.f1200).toFixed(2),
      d8000: +(prevDynSpeech.f8000 - dynSpeech.f8000).toFixed(2)
    };
    assert.ok(Math.max(Math.abs(dynPreviewParity.d100), Math.abs(dynPreviewParity.d1200), Math.abs(dynPreviewParity.d8000)) <= 1.5,
      `Paridade dynamic-eq preview vs export > 1.5 dB: ${JSON.stringify(dynPreviewParity)}`);

    // 3c) Hybrid ducking
    timelineEngine.applyOperations(p2.id, [
      { type: 'configureDucking', enabled: true, mode: 'hybrid', thresholdDb: -26, reductionDb: -4.5, minGainDb: -4.5, carveFreqHz: 1200, carveQ: 1.4, carveDb: -9, attackMs: 40, releaseMs: 250 }
    ], { client: 'qa-duck' });
    const expHybrid = path.join(OUT, 'duck-hybrid.mp4');
    await exportTimelineToFile(p2.id, timelineEngine.getTimeline(p2.id), expHybrid, { width: 320, height: 180, quality: 'draft', encoder: 'libx264' });
    const hybDrop100 = baseQuiet.f100 - toneDb(expHybrid, 100, 2.0, 0.5);
    const hybDrop1200 = baseQuiet.f1200 - toneDb(expHybrid, 1200, 2.0, 0.5);
    assert.ok(hybDrop100 >= 2.5 && hybDrop100 <= 6.5, `Hybrid 100 Hz esperado ~4.5 dB, obteve ${hybDrop100.toFixed(2)} dB`);
    assert.ok(hybDrop1200 - hybDrop100 >= 4.0, `Hybrid deveria cortar 1200 Hz >= 4 dB a mais que 100 Hz (1200=${hybDrop1200.toFixed(2)}, 100=${hybDrop100.toFixed(2)})`);

    // 3d) Broadband (retrocompatível)
    timelineEngine.applyOperations(p2.id, [
      { type: 'configureDucking', enabled: true, mode: 'broadband', thresholdDb: -30, reductionDb: -15, minGainDb: -15, attackMs: 40, releaseMs: 250 }
    ], { client: 'qa-duck' });
    const expBroad = path.join(OUT, 'duck-broadband.mp4');
    await exportTimelineToFile(p2.id, timelineEngine.getTimeline(p2.id), expBroad, { width: 320, height: 180, quality: 'draft', encoder: 'libx264' });
    const bbDrop100 = baseQuiet.f100 - toneDb(expBroad, 100, 2.0, 0.5);
    const bbDrop1200 = baseQuiet.f1200 - toneDb(expBroad, 1200, 2.0, 0.5);
    const bbDrop8000 = baseQuiet.f8000 - toneDb(expBroad, 8000, 2.0, 0.5);
    assert.ok(bbDrop100 >= 8 && bbDrop1200 >= 8 && bbDrop8000 >= 8, `Broadband não atenuou todas as bandas: 100=${bbDrop100.toFixed(2)}, 1200=${bbDrop1200.toFixed(2)}, 8000=${bbDrop8000.toFixed(2)}`);
    assert.ok(Math.abs(bbDrop1200 - bbDrop100) <= 1.5, `Broadband deveria atenuar uniformemente (100=${bbDrop100.toFixed(2)}, 1200=${bbDrop1200.toFixed(2)})`);

    report.checks.dynamicEqSpectral = {
      defaultModeBefore,
      dynamicEqSilentDeviationDb: silentDeviation,
      dynamicEqDropsDb: { f100: +dynDrop100.toFixed(2), f1200: +dynDrop1200.toFixed(2), f8000: +dynDrop8000.toFixed(2) },
      dynamicEqRecoveryDiffDb: +dynRecov1200.toFixed(3),
      dynamicEqTailDiffDb: +dynTail1200.toFixed(3),
      dynamicEqPreviewParityDb: dynPreviewParity,
      hybridDropsDb: { f100: +hybDrop100.toFixed(2), f1200: +hybDrop1200.toFixed(2) },
      broadbandDropsDb: { f100: +bbDrop100.toFixed(2), f1200: +bbDrop1200.toFixed(2), f8000: +bbDrop8000.toFixed(2) }
    };

    // ============================================================
    // 4. ETAPA A3 (GRAVAÇÃO DE VOZ) + OVERDUB PREVIEW + ALLOWLIST + MCP STDIO
    // ============================================================
    console.log('4. Verificando Stage A3 record-voiceover, undo/redo, /overdub/preview, /api/creative e MCP stdio...');
    const p3 = storage.createProject({ title: 'Block A Voiceover QA', fps: '30/1' });
    const prevRev = timelineEngine.getTimeline(p3.id).revision;
    const voWav = makePcm16MonoWav(2.0, 48000);

    const voRes = await fetch(`${baseUrl}/projects/${p3.id}/media/record-voiceover?name=Locucao%20QA&autoPlace=1&trackId=a1&start=1.25&deviceLabel=Mic%20USB&treatVoice=0`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: voWav
    });
    assert.equal(voRes.status, 201, `POST /media/record-voiceover falhou: ${voRes.status}`);
    const voJson = await voRes.json();
    assert.equal(voJson.ok, true);
    assert.equal(voJson.media.origin, 'recorded-voiceover');
    assert.equal(voJson.media.displayName, 'Locucao QA');
    assert.equal(voJson.clip.trackId, 'a1');
    assert.equal(voJson.clip.start, 1.25);
    assert.notEqual(voJson.revision, prevRev);

    const storedRaw = mediaService.resolveMediaFile(p3.id, voJson.mediaName);
    const probed = runFfprobeJson(storedRaw);
    const aStream = (probed.streams || []).find(s => s.codec_type === 'audio');
    assert.equal(aStream.codec_name, 'pcm_s16le');
    assert.equal(Number(aStream.sample_rate), 48000);

    // Undo / Redo atômico
    const afterUndo = timelineEngine.undo(p3.id);
    assert.equal(afterUndo.timeline.clips.filter(c => c.id === voJson.clip.id).length, 0, 'Undo deveria remover o clipe inserido');
    const afterRedo = timelineEngine.redo(p3.id);
    assert.equal(afterRedo.timeline.clips.filter(c => c.id === voJson.clip.id).length, 1, 'Redo deveria restaurar o clipe inserido');

    // Allowlist /api/creative/: audio_balance + speech_edit permitidos (não 403)
    const creativeAb = await fetch(`${baseUrl}/creative/audio_balance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: p3.id, preset: 'youtube', duckingMode: 'dynamic-eq', applyDucking: true })
    });
    assert.notEqual(creativeAb.status, 403, '/api/creative/audio_balance bloqueado pela allowlist!');
    assert.equal(creativeAb.status, 200, `/api/creative/audio_balance erro inesperado: ${creativeAb.status}`);

    // /overdub/preview: bloqueia traversal e serve arquivo válido dentro de analysis/overdub-previews/
    const travRes = await fetch(`${baseUrl}/projects/${p3.id}/overdub/preview?id=..%2Fsecret`);
    assert.ok(travRes.status === 400 || travRes.status === 403 || travRes.status === 404, `Esperava bloqueio em traversal, obteve ${travRes.status}`);
    const ovDir = path.join(storage.projectPaths(p3.id).analysis, 'overdub-previews');
    fs.mkdirSync(ovDir, { recursive: true });
    fs.writeFileSync(path.join(ovDir, 'preview_ok.wav'), voWav);
    const ovOkRes = await fetch(`${baseUrl}/projects/${p3.id}/overdub/preview?id=preview_ok`);
    assert.equal(ovOkRes.status, 200);
    const ovBytes = Buffer.from(await ovOkRes.arrayBuffer());
    assert.equal(ovBytes.length, voWav.length);

    // Verifica via cliente MCP real (stdio)
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'src/mcp/stdio.js')],
      cwd: ROOT,
      env: {
        ...process.env,
        CREATIVE_STUDIO_STORAGE: process.env.CREATIVE_STUDIO_STORAGE,
        CREATIVE_STUDIO_APPDATA_DIR: process.env.CREATIVE_STUDIO_APPDATA_DIR,
        CREATIVE_STUDIO_LEGACY_WORKSPACE: process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE,
        CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1'
      },
      stderr: 'pipe'
    });
    const mcp = new Client({ name: 'qa-block-a-mcp', version: '1.0.0' }, { capabilities: {} });
    await mcp.connect(transport);
    try {
      const mListRaw = await mcp.callTool({ name: 'media_list', arguments: { projectId: p3.id } });
      const mList = JSON.parse(mListRaw.content[0].text);
      const foundVo = mList.medias.find(m => m.name === voJson.mediaName);
      assert.ok(foundVo && foundVo.origin === 'recorded-voiceover', 'Locução gravada não apareceu no MCP media_list com origin=recorded-voiceover');

      const tlGetRaw = await mcp.callTool({ name: 'timeline_get', arguments: { projectId: p3.id } });
      const tlGet = JSON.parse(tlGetRaw.content[0].text);
      assert.ok(tlGet.clips.some(c => c.id === voJson.clip.id && c.trackId === 'a1' && c.start === 1.25), 'Clipe da locução não encontrado no MCP timeline_get');

      const duckMcpRaw = await mcp.callTool({
        name: 'audio_configure_ducking',
        arguments: { projectId: p3.id, enabled: true, mode: 'dynamic-eq', carveFreqHz: 1400, carveQ: 1.6, carveDb: -8 }
      });
      const duckMcp = JSON.parse(duckMcpRaw.content[0].text);
      const duckSet = duckMcp.timeline?.settings?.audioDucking || timelineEngine.getTimeline(p3.id).settings.audioDucking;
      assert.equal(duckSet.mode, 'dynamic-eq');
      assert.equal(duckSet.carveFreqHz, 1400);
      assert.equal(duckSet.carveQ, 1.6);
      assert.equal(duckSet.carveDb, -8);

      report.checks.stageA3AndMcp = {
        mediaName: voJson.mediaName,
        origin: foundVo.origin,
        sampleRate: Number(aStream.sample_rate),
        codec: aStream.codec_name,
        clipStart: voJson.clip.start,
        undoRedoOk: true,
        creativeAllowlistAudioBalanceStatus: creativeAb.status,
        overdubPreviewOk: true,
        mcpDuckingSet: { mode: duckSet.mode, carveFreqHz: duckSet.carveFreqHz, carveQ: duckSet.carveQ, carveDb: duckSet.carveDb }
      };
    } finally {
      await mcp.close();
    }

    report.ok = true;
    const outReport = path.join(OUT, 'verify-block-a-audio-report.json');
    await fsp.writeFile(outReport, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
