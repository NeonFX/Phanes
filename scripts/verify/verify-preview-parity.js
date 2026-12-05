#!/usr/bin/env node
'use strict';

/**
 * Fidelidade de áudio preview × exportação para o tratamento de voz e o limitador do master.
 *
 *   node scripts/verify/verify-preview-parity.js [--voice <wav>] [--out .qa/product-parity/parity]
 *
 * 1. Deriva a cadeia de tratamento da própria voz (voice-processing.analyze, o caminho do produto).
 * 2. Exportação: aplica os filtros FFmpeg (voice-processing.filters + alimiter do master).
 * 3. Preview: executa o código de produção do editor (compositor.voiceChain + web/editor/js/audio-chain.js)
 *    num OfflineAudioContext do Chromium/Edge headless.
 * 4. Mede loudness integrada (EBU R128) e energia por banda das três versões: sem tratamento (o que o
 *    preview tocava antes), preview novo e exportação. Aprovação: preview novo a ≤1 LU e ≤1,5 dB por
 *    banda da exportação.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const OUT = path.resolve(arg('out', path.join(ROOT, '.qa/product-parity/parity')));
const VOICE = path.resolve(arg('voice', path.join(ROOT, '.qa/capability-audit/media/narracao-bruta.wav')));
fs.mkdirSync(OUT, { recursive: true });

const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const ffmpeg = getToolCapabilities().ffmpeg.path;
const vp = require('../../src/core/voice/voice-processing');
const C = require('../../src/engine/compositor');

function run(args) {
  const r = spawnSync(ffmpeg, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) throw new Error(r.stderr.slice(-800));
  return r.stderr;
}
function loudness(file) {
  const e = run(['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const I = +(/I:\s+(-?[\d.]+) LUFS/.exec(e.split('Summary:').pop()) || [])[1];
  const tp = +(/Peak:\s+(-?[\d.]+) dBFS/.exec(e.split('Summary:').pop()) || [])[1];
  return { I, truePeak: tp };
}
const BANDS = [['<150 Hz', 'lowpass=f=150'], ['150-500 Hz', 'highpass=f=150,lowpass=f=500'], ['0.5-2 kHz', 'highpass=f=500,lowpass=f=2000'], ['2-6 kHz', 'highpass=f=2000,lowpass=f=6000'], ['>6 kHz', 'highpass=f=6000']];
function bands(file) {
  const out = {};
  for (const [name, f] of BANDS) {
    const e = run(['-hide_banner', '-nostats', '-i', file, '-af', `${f},astats=metadata=0:measure_overall=RMS_level:measure_perchannel=none`, '-f', 'null', '-']);
    out[name] = +(/RMS level dB:\s+(-?[\d.]+)/.exec(e) || [])[1];
  }
  return out;
}
function wavFromFloat(channels, sampleRate) {
  const n = channels[0].length, nc = channels.length;
  const buf = Buffer.alloc(44 + n * nc * 4);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * nc * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(nc, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * nc * 4, 28); buf.writeUInt16LE(nc * 4, 32); buf.writeUInt16LE(32, 34); buf.write('data', 36); buf.writeUInt32LE(n * nc * 4, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) buf.writeFloatLE(channels[c][i], 44 + (i * nc + c) * 4);
  return buf;
}

async function main() {
  // trecho de 15 s, 48 kHz estéreo (o formato do grafo de exportação)
  const src = path.join(OUT, 'voice-src.wav');
  run(['-hide_banner', '-y', '-ss', '2', '-t', '15', '-i', VOICE, '-ac', '2', '-ar', '48000', '-c:a', 'pcm_f32le', src]);
  const analysis = vp.analyze([src]);
  const voice = { ...analysis.chain, enabled: true };
  const stages = C.voiceChain(voice);
  const settings = { clippingProtection: true, audioNormalize: false };
  const lim = C.masterLimiter(settings);

  // exportação: mesmos filtros do frame-exporter (cadeia do clipe + alimiter do master)
  const exp = path.join(OUT, 'export.wav');
  run(['-hide_banner', '-y', '-i', src, '-af', [...vp.filters(voice), `alimiter=limit=${lim.ceiling}:attack=${lim.attackMs}:release=${lim.releaseMs}:level=disabled`].join(','), '-c:a', 'pcm_f32le', exp]);

  // preview: código de produção do editor em OfflineAudioContext
  const puppeteer = require('puppeteer-core');
  const browserPath = [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [path.join(p, 'Microsoft/Edge/Application/msedge.exe'), path.join(p, 'Google/Chrome/Application/chrome.exe')])].filter(Boolean).find(p => fs.existsSync(p));
  if (!browserPath) throw new Error('Edge/Chrome não encontrado');
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true, args: ['--no-first-run', '--disable-extensions'] });
  let channels;
  try {
    const page = await browser.newPage();
    const chainSrc = fs.readFileSync(path.join(ROOT, 'web/editor/js/audio-chain.js'), 'utf8').replace(/^export /gm, '');
    await page.setContent('<!doctype html><title>parity</title>');
    await page.addScriptTag({ content: `window.__chain = (function(){ ${chainSrc}; return { buildVoiceNodes, configureLimiter }; })();` });
    const wav = fs.readFileSync(src).toString('base64');
    channels = await page.evaluate(async (b64, stages, lim) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const probe = new OfflineAudioContext(2, 48000, 48000);
      const buffer = await probe.decodeAudioData(bytes.buffer);
      const ctx = new OfflineAudioContext(2, buffer.length, 48000);
      const srcNode = ctx.createBufferSource(); srcNode.buffer = buffer;
      const { nodes, skipped } = window.__chain.buildVoiceNodes(ctx, stages);
      const comp = ctx.createDynamicsCompressor(), trim = ctx.createGain();
      window.__chain.configureLimiter(comp, trim, lim);
      if (nodes.length) { srcNode.connect(nodes[0]); nodes[nodes.length - 1].connect(comp); } else srcNode.connect(comp);
      comp.connect(trim).connect(ctx.destination);
      srcNode.start();
      const out = await ctx.startRendering();
      window.__skipped = skipped;
      return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
    }, wav, stages, lim);
  } finally { await browser.close(); }
  const prev = path.join(OUT, 'preview.wav');
  fs.writeFileSync(prev, wavFromFloat(channels.map(a => Float32Array.from(a)), 48000));

  const report = { voice: path.relative(ROOT, VOICE), stages, limiter: lim, measures: {} };
  for (const [k, f] of [['raw (preview anterior)', src], ['preview (novo)', prev], ['exportação', exp]]) report.measures[k] = { ...loudness(f), bands: bands(f) };
  const e = report.measures['exportação'];
  const diff = m => ({ loudnessLU: +(m.I - e.I).toFixed(2), maxBandDb: +Math.max(...Object.keys(e.bands).map(b => Math.abs(m.bands[b] - e.bands[b]))).toFixed(2), bandsDb: Object.fromEntries(Object.keys(e.bands).map(b => [b, +(m.bands[b] - e.bands[b]).toFixed(2)])) });
  report.gapBefore = diff(report.measures['raw (preview anterior)']);
  report.gapAfter = diff(report.measures['preview (novo)']);
  report.pass = Math.abs(report.gapAfter.loudnessLU) <= 1 && report.gapAfter.maxBandDb <= 1.5;
  report.notes = ['O de-esser não tem nó WebAudio: a diferença residual acima de 6 kHz inclui a sua ausência no preview.', 'loudnorm do master (audioNormalize) continua só na exportação.'];
  fs.writeFileSync(path.join(OUT, 'parity-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ stages: stages.map(s => s.type), gapBefore: report.gapBefore, gapAfter: report.gapAfter, pass: report.pass }, null, 2));
  if (!report.pass) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
