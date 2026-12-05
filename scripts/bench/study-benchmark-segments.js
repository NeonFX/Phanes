'use strict';
/**
 * Estudo DENSO de trechos de um vídeo de referência (não amostras soltas).
 *
 * Para cada janela: tiras de quadros consecutivos em alta cadência (padrão 4 fps), cortes por
 * diferença de quadros (mesma métrica da revisão perceptual), curva de movimento, eventos de áudio
 * (onsets de energia, que costumam marcar SFX/impactos) e, se houver faster-whisper local, a fala
 * transcrita com tempos. A saída é material para análise do agente; nada é copiado para o produto.
 *
 *   node scripts/bench/study-benchmark-segments.js <video> <outDir> 144-182 384-395 534-555 706-765 [--fps 4]
 *
 * Tudo fica em outDir (use .qa/, que é gitignored). A referência nunca entra no repositório.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const video = args[0], out = args[1];
const fpsArg = args.indexOf('--fps'); const fps = fpsArg > 0 ? Number(args[fpsArg + 1]) : 4;
const windows = args.slice(2).filter(a => /^\d+(\.\d+)?-\d+(\.\d+)?$/.test(a)).map(a => a.split('-').map(Number));
if (!video || !out || !windows.length) { console.error('uso: <video> <outDir> a-b [c-d ...] [--fps 4]'); process.exit(2); }
const ffmpeg = require('../../src/integrations/tool-locator').getToolCapabilities().ffmpeg.path;
const run = (a, opts = {}) => { const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...a], { maxBuffer: 512 * 1024 * 1024, windowsHide: true, ...opts }); if (r.status !== 0) throw new Error(String(r.stderr).slice(0, 400)); return r.stdout; };
const r3 = v => Math.round(v * 1000) / 1000;
const mmss = t => `${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}`;

async function sheet(files, labels, cols, file) {
  const { loadImage, createCanvas } = require('@napi-rs/canvas');
  const imgs = await Promise.all(files.map(f => loadImage(fs.readFileSync(f))));
  const w = imgs[0].width, h = imgs[0].height, pad = 3, rows = Math.ceil(imgs.length / cols);
  const cv = createCanvas(cols * w + (cols + 1) * pad, rows * h + (rows + 1) * pad), x = cv.getContext('2d');
  x.fillStyle = '#111'; x.fillRect(0, 0, cv.width, cv.height); x.font = `${Math.round(h / 10)}px sans-serif`; x.textBaseline = 'top';
  imgs.forEach((img, i) => { const cx = pad + (i % cols) * (w + pad), cy = pad + Math.floor(i / cols) * (h + pad); x.drawImage(img, cx, cy); const tw = x.measureText(labels[i]).width; x.fillStyle = 'rgba(0,0,0,.75)'; x.fillRect(cx + 2, cy + 2, tw + 6, h / 10 + 4); x.fillStyle = '#ff0'; x.fillText(labels[i], cx + 5, cy + 4); });
  fs.writeFileSync(file, await cv.encode('jpeg', 82));
}

function motion(a, b) {
  const W = 160, H = 90, px = W * H, f = 12;
  const buf = run(['-ss', String(a), '-t', String(b - a), '-i', video, '-vf', `fps=${f},scale=${W}:${H}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
  const n = Math.floor(buf.length / (px * 3)), curve = []; let prev = null;
  for (let i = 0; i < n; i++) { const fr = buf.subarray(i * px * 3, (i + 1) * px * 3); let d = 0, y = 0; for (let k = 0; k < px * 3; k += 3) { y += .299 * fr[k] + .587 * fr[k + 1] + .114 * fr[k + 2]; if (prev) d += (Math.abs(fr[k] - prev[k]) + Math.abs(fr[k + 1] - prev[k + 1]) + Math.abs(fr[k + 2] - prev[k + 2])) / 3; } curve.push({ t: r3(a + i / f), motion: prev ? +(d / px).toFixed(2) : 0, luma: +(y / px).toFixed(1) }); prev = fr; }
  const med = arr => { const s = [...arr].sort((p, q) => p - q); return s[Math.floor(s.length / 2)] || 0; };
  const cuts = [], moves = [];
  for (let i = 1; i < curve.length; i++) {
    const local = med(curve.slice(Math.max(1, i - f), i).concat(curve.slice(i + 1, i + 1 + f)).map(c => c.motion));
    if (curve[i].motion >= 10 && curve[i].motion >= 2.2 * Math.max(1.5, local)) cuts.push({ t: curve[i].t, motion: curve[i].motion });
  }
  // trechos de movimento contínuo (câmera/animação) vs estáticos, em janelas de 0,5 s
  for (let i = 0; i < curve.length; i += f / 2) { const seg = curve.slice(i, i + f / 2); const m = seg.reduce((s, c) => s + c.motion, 0) / Math.max(1, seg.length); moves.push([seg[0].t, +m.toFixed(2)]); }
  return { cuts, moves, mean: +(curve.reduce((s, c) => s + c.motion, 0) / Math.max(1, curve.length)).toFixed(2) };
}

function audioOnsets(a, b) {
  // envelope RMS 100 Hz; onset = subida ≥ 6 dB acima da mediana dos 0,5 s anteriores
  const sr = 8000, hop = 80;
  const buf = run(['-ss', String(a), '-t', String(b - a), '-i', video, '-vn', '-ac', '1', '-ar', String(sr), '-f', 's16le', 'pipe:1']);
  const s = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2)), env = [];
  for (let i = 0; i + hop <= s.length; i += hop) { let e = 0; for (let k = i; k < i + hop; k++) e += s[k] * s[k]; env.push(10 * Math.log10(e / hop / 32768 / 32768 + 1e-10)); }
  const onsets = [];
  for (let i = 50; i < env.length; i++) { const prev = [...env.slice(i - 50, i)].sort((p, q) => p - q)[25]; if (env[i] - prev >= 6 && env[i] > -40 && (!onsets.length || (i / 100 + a) - onsets[onsets.length - 1].t > .25)) onsets.push({ t: r3(a + i / 100), db: +env[i].toFixed(1), rise: +(env[i] - prev).toFixed(1) }); }
  const loud = env.reduce((m, v) => m + v, 0) / Math.max(1, env.length);
  return { onsets, meanDb: +loud.toFixed(1) };
}

function transcribe(a, b, dir) {
  const wav = path.join(dir, 'speech.wav'), json = path.join(dir, 'speech.json');
  run(['-y', '-ss', String(a), '-t', String(b - a), '-i', video, '-vn', '-ac', '1', '-ar', '16000', wav]);
  const py = process.env.CREATIVE_STUDIO_PYTHON || require('../../src/integrations/tool-locator').getToolCapabilities().python?.path || 'python';
  const modelDir = require('../../src/core/speech/whisper-model-manager').whisperModelManager.resolveModelPath('small')?.path;
  const r = spawnSync(py, [path.join(__dirname, '../..', 'transcribe_json.py'), wav, json, 'pt', 'small', ...(modelDir ? ['--model-dir', modelDir] : []), '--local-files-only'], { encoding: 'utf8', windowsHide: true, timeout: 600000 });
  if (r.status !== 0 || !fs.existsSync(json)) return { error: String(r.stderr || r.stdout).slice(-300) };
  const j = JSON.parse(fs.readFileSync(json, 'utf8'));
  return { segments: (j.segments || []).map(x => ({ start: r3(a + x.start), end: r3(a + x.end), text: String(x.text).trim() })) };
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const report = { video: path.basename(video), fps, windows: [] };
  for (const [a, b] of windows) {
    const tag = `${mmss(a).replace(/[:.]/g, '')}-${mmss(b).replace(/[:.]/g, '')}`, dir = path.join(out, tag), fr = path.join(dir, 'frames');
    fs.mkdirSync(fr, { recursive: true });
    run(['-y', '-ss', String(a), '-t', String(b - a), '-i', video, '-vf', `fps=${fps},scale=384:-2`, '-q:v', '4', path.join(fr, 'f-%04d.jpg')]);
    const files = fs.readdirSync(fr).filter(f => f.endsWith('.jpg')).sort().map(f => path.join(fr, f));
    const per = 6 * 5, sheets = [];
    for (let i = 0; i < files.length; i += per) { const part = files.slice(i, i + per), file = path.join(dir, `strip-${String(i / per).padStart(2, '0')}.jpg`); await sheet(part, part.map((_, k) => mmss(a + (i + k) / fps)), 6, file); sheets.push(file); }
    const m = motion(a, b), au = audioOnsets(a, b), sp = transcribe(a, b, dir);
    const w = { start: a, end: b, label: `${mmss(a)}–${mmss(b)}`, sheets: sheets.map(s => path.relative(out, s)), cuts: m.cuts, cutsPerMinute: +(m.cuts.length / ((b - a) / 60)).toFixed(1), motionMean: m.mean, motionHalfSeconds: m.moves, audio: au, speech: sp };
    // relação áudio ↔ imagem: onsets a ≤120 ms de um corte
    w.onsetsNearCuts = au.onsets.filter(o => m.cuts.some(c => Math.abs(c.t - o.t) <= .12)).length;
    report.windows.push(w);
    console.log(`${w.label}: ${files.length} quadros, ${m.cuts.length} cortes, ${au.onsets.length} onsets (${w.onsetsNearCuts} junto a cortes), fala ${sp.segments ? sp.segments.length + ' segmentos' : 'n/d'}`);
  }
  fs.writeFileSync(path.join(out, 'study.json'), JSON.stringify(report, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
