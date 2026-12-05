'use strict';
// Benchmark do render de uma composição pelo motor real (blocos, faixas paralelas, sandbox/Job).
// Mede parede, fases do worker (seek, captura, quadros de mídia), pico de RAM dos processos do render,
// CPU média do sistema e disco do cache de quadros de mídia. Workspace isolado por variáveis de ambiente.
//   node scripts/bench/bench-creative-render.js --storage <ws> --appdata <ad> --project <pid> --comp <id>
//        [--start s --end s] [--draft] [--parallel n] [--backend software|auto|hardware] [--gpu-metrics] [--label nome] [--out arquivo.jsonl] [--fresh]
// --fresh apaga o cache de render desta composição (não o cache de quadros de mídia) antes de medir.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { execFile } = require('node:child_process');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i < 0 ? d : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
process.env.CREATIVE_STUDIO_STORAGE = path.resolve(arg('storage'));
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.resolve(arg('appdata'));
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.resolve(arg('appdata'), '../no-legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const { creativeEngine, projectDir } = require('../../src/core/creative/creative-engine');

// soma do working set de todos os descendentes deste processo (msedge, ffmpeg, supervisor, workers)
function treeMemory() {
  return new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress'], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (e, out) => {
    if (e) return resolve(null);
    try {
      const rows = JSON.parse(out), kids = new Map();
      for (const r of rows) { if (!kids.has(r.ParentProcessId)) kids.set(r.ParentProcessId, []); kids.get(r.ParentProcessId).push(r); }
      let sum = 0; const stack = [...(kids.get(process.pid) || [])];
      while (stack.length) { const r = stack.pop(); sum += Number(r.WorkingSetSize) || 0; stack.push(...(kids.get(r.ProcessId) || [])); }
      resolve(sum);
    } catch { resolve(null); }
  }));
}
const cpuSnap = () => os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, total: 0 });
const dirSize = d => { let n = 0; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) n += e.isDirectory() ? dirSize(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size; } catch {} return n; };

function gpuMetrics() {
  if (!arg('gpu-metrics')) return Promise.resolve(null);
  return new Promise(resolve => execFile('nvidia-smi', ['--query-gpu=index,utilization.gpu,memory.used', '--format=csv,noheader,nounits'],
    { windowsHide: true, timeout: 2000 }, (error, stdout) => {
      if (error) return resolve(null);
      resolve(stdout.trim().split(/\r?\n/).map(line => line.split(',').map(s => Number(s.trim())))
        .filter(row => row.length === 3 && row.every(Number.isFinite)));
    }));
}

(async () => {
  const pid = arg('project'), id = arg('comp');
  const compCache = path.join(projectDir(pid).compositions, id, 'cache');
  if (arg('fresh')) fs.rmSync(compCache, { recursive: true, force: true });
  const mediaCache = path.join(process.env.CREATIVE_STUDIO_APPDATA_DIR, 'cache', 'media-frames');
  const mediaBefore = dirSize(mediaCache);
  const opts = {};
  if (arg('start') !== undefined) opts.start = Number(arg('start'));
  if (arg('end') !== undefined) opts.end = Number(arg('end'));
  if (arg('draft')) opts.quality = 'draft';
  if (arg('parallel')) opts.parallel = Number(arg('parallel'));
  if (arg('backend')) opts.backend = arg('backend');
  if (arg('media-frames')) opts.mediaFrames = true; // experimental, off by default
  if (arg('chunked') === 'false') opts.chunked = false;
  let peak = 0, samples = 0; let stop = false;
  const gpus = {};
  const sampler = (async () => {
    while (!stop) {
      const [memory, devices] = await Promise.all([treeMemory(), gpuMetrics()]);
      if (memory) { peak = Math.max(peak, memory); samples++; }
      for (const [index, utilization, used] of devices || []) {
        const entry = gpus[index] ||= { samples: 0, utilization: 0, peakUsedMiB: 0 };
        entry.samples++; entry.utilization += utilization; entry.peakUsedMiB = Math.max(entry.peakUsedMiB, used);
      }
      await new Promise(r => setTimeout(r, 1500));
    }
  })();
  const c0 = cpuSnap(), t0 = Date.now();
  let result, error;
  try { result = await creativeEngine.render(pid, id, opts); } catch (e) { error = e; }
  const wall = Date.now() - t0, c1 = cpuSnap(); stop = true; await sampler;
  const row = {
    label: arg('label', 'run'), at: new Date().toISOString(), project: pid, comp: id, ...opts,
    ok: !error, error: error?.message?.slice(0, 600), cached: Boolean(result?.cached),
    wallMs: wall, cpuBusyPct: Math.round(100 * (1 - (c1.idle - c0.idle) / (c1.total - c0.total))), cpus: os.cpus().length,
    peakTreeWorkingSetMB: Math.round(peak / 1048576), memSamples: samples,
    graphicsBackend: result?.diagnostics?.backend || error?.diagnostics?.backend || null,
    gpuSystemSamples: Object.fromEntries(Object.entries(gpus).map(([index, row]) => [index, {
      samples: row.samples, meanUtilizationPct: +(row.utilization / row.samples).toFixed(1), peakUsedMiB: row.peakUsedMiB
    }])),
    timing: result?.timing || error?.timing || null, media: result?.diagnostics?.media || null,
    mediaCacheMB: { before: +(mediaBefore / 1048576).toFixed(1), after: +(dirSize(mediaCache) / 1048576).toFixed(1) },
    evidenceId: result?.evidenceId, outputHash: result?.outputHash, frameCount: result?.frameCount, videoPath: result?.videoPath
  };
  console.log(JSON.stringify(row, null, 2));
  if (arg('out')) fs.appendFileSync(path.resolve(arg('out')), JSON.stringify(row) + '\n');
  process.exit(error ? 1 : 0);
})();
