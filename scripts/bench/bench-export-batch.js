#!/usr/bin/env node
'use strict';
/**
 * Lote de exportações reais pelo caminho do botão Exportar (render-service.enqueueRenderJob), em armazenamento
 * isolado. Mede quantas concluem, em quanto tempo, e se o arquivo que sai é o que foi pedido (tamanho do quadro,
 * quadros por segundo, duração, codec, áudio). Depois provoca as falhas que um usuário encontra (arquivo já existe,
 * cancelar no meio, mídia apagada do disco, pasta sem permissão de escrita) e registra a mensagem que ele veria e
 * se sobrou arquivo parcial.
 *
 * Uso: node scripts/bench/bench-export-batch.js [--out arquivo.json] [--quick] [--keep]
 *   --quick: só 720p, para conferência rápida (o lote inteiro inclui 4K e leva vários minutos)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const QUICK = process.argv.includes('--quick');
const KEEP = process.argv.includes('--keep');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-lote-export-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media, renderService } = require(path.join(ROOT, 'src/core'));
const tools = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities();
const ffmpeg = tools.ffmpeg.path, ffprobe = tools.ffprobe.path;
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DIMS = { '16:9': { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] }, '9:16': { '720p': [720, 1280], '1080p': [1080, 1920], '4k': [2160, 3840] } };

function probe(file) {
  const r = spawnSync(ffprobe, ['-v', 'error', '-count_packets', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate,nb_read_packets,duration,pix_fmt', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' });
  if (r.status) return null;
  const j = JSON.parse(r.stdout);
  const v = (j.streams || []).find(s => s.codec_type === 'video'), a = (j.streams || []).find(s => s.codec_type === 'audio');
  const [n, d] = String(v?.avg_frame_rate || '0/1').split('/').map(Number);
  return { duration: Number(j.format?.duration) || 0, width: v?.width, height: v?.height, fps: d ? n / d : 0, frames: Number(v?.nb_read_packets) || 0, vcodec: v?.codec_name || null, acodec: a?.codec_name || null, pixFmt: v?.pix_fmt || null };
}
const partsLeft = dir => { const out = []; const go = d => { let l; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of l) { const f = path.join(d, e.name); if (e.isDirectory()) go(f); else if (/\.part\./i.test(e.name) || /\.tmp$/i.test(e.name)) out.push(f); } }; go(dir); return out; };

/** ffmpeg filhos deste processo (nunca os de outro programa da máquina). */
function childFfmpegs() {
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | Where-Object { $_.Name -like 'ffmpeg*' } | ForEach-Object { $_.ProcessId }`], { windowsHide: true, encoding: 'utf8' });
    return String(r.stdout || '').split(/\s+/).map(Number).filter(Boolean);
  }
  const r = spawnSync('pgrep', ['-P', String(process.pid), 'ffmpeg'], { encoding: 'utf8' });
  return String(r.stdout || '').split(/\s+/).map(Number).filter(Boolean);
}

(async () => {
  const report = { startedAt: new Date().toISOString(), machine: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, nvenc: Boolean(tools.ffmpeg.encoders?.h264_nvenc_functional) }, exports: [], failures: [] };
  try {
    // ---- mídia de teste
    const M = name => path.join(OUT, name);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=12', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=12', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', M('cam.mp4')]);
    // celular: HEVC gravado deitado com rotação de 90° (vídeo em pé), 4K a 60 qps e taxa de quadros variável
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=10', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=10', '-pix_fmt', 'yuv420p', '-c:v', 'libx265', '-preset', 'ultrafast', '-tag:v', 'hvc1', '-c:a', 'aac', '-shortest', M('hevc-base.mp4')]);
    ff(['-display_rotation:v:0', '-90', '-i', M('hevc-base.mp4'), '-c', 'copy', M('celular-hevc.mp4')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=3840x2160:r=60:d=6', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '40M', M('celular-4k60.mp4')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=60:d=10', '-vf', "select='gt(random(0)\\,0.25)'", '-fps_mode', 'vfr', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', M('celular-vfr.mp4')]);
    ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=12', '-c:a', 'libmp3lame', M('musica.mp3')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1200x800:d=1', '-frames:v', '1', M('foto.png')]);

    const words = (text, per = 0.3) => text.split(' ').map((w, i) => ({ w, t: i * per, d: per - 0.02 }));
    const captions = Array.from({ length: 5 }, (_, i) => { const text = ['Hoje eu vou mostrar', 'como exportar sem surpresa', 'no formato que você pediu', 'com legenda no lugar certo', 'e som do começo ao fim.'][i]; return { id: `cap${i}`, text, start: i * 2, duration: 1.9, words: words(text) }; });

    async function project(title, format, mediaNames, build) {
      const p = storage.createProject({ title, format, resolution: '1080p', fps: 30 });
      for (const f of mediaNames) await media.importLocalMedia(p.id, M(f), { targetName: f, proxy: false });
      te.applyOperations(p.id, build, { client: 'lote' });
      return p.id;
    }
    const horizontal = await project('Horizontal', '16:9', ['cam.mp4', 'musica.mp3', 'foto.png'], [
      { type: 'addMedia', clipId: 'a', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 4, inPoint: 0 },
      { type: 'addMedia', clipId: 'b', mediaName: 'cam.mp4', trackId: 'v1', start: 4, duration: 3, inPoint: 7 },
      { type: 'addMedia', clipId: 'c', mediaName: 'foto.png', trackId: 'v1', start: 7, duration: 3 },
      { type: 'setTransition', clipId: 'b', side: 'in', transitionType: 'dissolve', duration: 0.5 },
      { type: 'setEffects', clipId: 'b', effects: [{ type: 'vignette', amount: 60, enabled: true }] },
      { type: 'addMedia', clipId: 'mus', mediaName: 'musica.mp3', trackId: 'a2', clipType: 'audio', start: 0, duration: 10, volume: 0.4 },
      { type: 'addText', clipId: 'titulo', text: 'Título de teste', start: 0.5, duration: 2, trackId: 'tx1' }
    ]);
    const vertical = await project('Vertical', '9:16', ['celular-hevc.mp4'], [
      { type: 'addMedia', clipId: 'a', mediaName: 'celular-hevc.mp4', trackId: 'v1', start: 0, duration: 10, inPoint: 0 },
      { type: 'addCaptions', stylePreset: 'cap-pop', captions }
    ]);
    const celular = await project('Celular', '16:9', ['celular-4k60.mp4', 'celular-vfr.mp4'], [
      { type: 'addMedia', clipId: 'a', mediaName: 'celular-4k60.mp4', trackId: 'v1', start: 0, duration: 5, inPoint: 0 },
      { type: 'addMedia', clipId: 'b', mediaName: 'celular-vfr.mp4', trackId: 'v1', start: 5, duration: 5, inPoint: 1 }
    ]);

    let n = 0;
    async function run(label, pid, opts, expect = {}) {
      const tl = te.getTimeline(pid);
      const row = { n: ++n, label, format: opts.format || 'mp4', resolution: opts.resolution, aspectRatio: tl.settings.aspectRatio };
      const t0 = Date.now();
      try {
        const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'export', aspectRatio: tl.settings.aspectRatio, fps: tl.settings.fps, quality: 'high', overwrite: true, outputFileName: `${String(n).padStart(2, '0')}-${label.replace(/[^\w]+/g, '-')}`, client: 'lote', ...opts });
        const done = await completionPromise;
        row.seconds = (Date.now() - t0) / 1000;
        row.status = done.status;
        row.encoder = done.outputMeta?.videoEncoder || done.encoder || null;
        const file = done.outputPath;
        row.file = file ? path.basename(file) : null;
        const want = expect.duration ?? (opts.range ? opts.range.end - opts.range.start : tl.duration);
        row.realtime = Math.round((want / row.seconds) * 100) / 100;
        const kind = { mp3: 'audio', wav: 'audio', png: 'still', gif: 'gif' }[row.format] || 'video';
        const p = file && fs.existsSync(file) ? probe(file) : null;
        const wrong = [];
        if (done.status !== 'completed') wrong.push(`status ${done.status}`);
        if (!p) wrong.push('arquivo não abre');
        else {
          row.probe = p;
          const fps = Number(opts.fps) || tl.settings.fps;
          if (kind !== 'audio') {
            const [w, h] = DIMS[tl.settings.aspectRatio][opts.resolution] || [];
            if (kind !== 'gif' && (p.width !== w || p.height !== h)) wrong.push(`quadro ${p.width}×${p.height}, pedido ${w}×${h}`);
          }
          if (kind === 'video') {
            if (Math.abs(p.fps - fps) > 0.01) wrong.push(`${p.fps.toFixed(3)} qps, pedido ${fps}`);
            if (Math.abs(p.frames - Math.round(want * fps)) > 1) wrong.push(`${p.frames} quadros, esperado ${Math.round(want * fps)}`);
            const vc = { mp4: 'h264', hevc: 'hevc', prores: 'prores' }[row.format];
            if (vc && p.vcodec !== vc) wrong.push(`codec ${p.vcodec}, pedido ${vc}`);
            if (opts.includeAudio !== false && expect.audio !== false && !p.acodec) wrong.push('sem áudio');
          }
          if (kind === 'video' || kind === 'audio') { if (Math.abs(p.duration - want) > 0.12) wrong.push(`duração ${p.duration.toFixed(2)} s, esperado ${want.toFixed(2)} s`); }
        }
        row.wrong = wrong;
        row.ok = !wrong.length;
      } catch (err) {
        row.seconds = (Date.now() - t0) / 1000;
        row.ok = false; row.status = 'erro'; row.error = err.message; row.wrong = [err.message];
      }
      report.exports.push(row);
      console.log(`  ${row.ok ? 'ok ' : 'XX '} ${String(row.n).padStart(2)} ${label.padEnd(44)} ${String(row.seconds.toFixed(1)).padStart(6)} s${row.realtime ? ` · ${row.realtime}× tempo real` : ''}${row.encoder ? ` · ${row.encoder}` : ''}${row.ok ? '' : ` · ${row.wrong.join('; ')}`}`);
      return row;
    }

    const RES = QUICK ? ['720p'] : ['720p', '1080p', '4k'];
    // horizontal sem legenda → com legenda; vertical com mídia HEVC de celular
    await run('horizontal sem legenda 1080p H.264', horizontal, { resolution: QUICK ? '720p' : '1080p', format: 'mp4' });
    te.applyOperations(horizontal, [{ type: 'addCaptions', stylePreset: 'caption', captions }], { client: 'lote' });
    for (const res of RES) for (const format of ['mp4', 'hevc']) await run(`horizontal com legenda ${res} ${format === 'mp4' ? 'H.264' : 'HEVC'}`, horizontal, { resolution: res, format });
    for (const res of RES) for (const format of ['mp4', 'hevc']) await run(`vertical celular HEVC ${res} ${format === 'mp4' ? 'H.264' : 'HEVC'}`, vertical, { resolution: res, format });
    await run('horizontal trecho 2–6 s', horizontal, { resolution: '720p', format: 'mp4', range: { start: 2, end: 6 } });
    await run('vertical trecho 3–8 s HEVC', vertical, { resolution: '720p', format: 'hevc', range: { start: 3, end: 8 } });
    await run('celular 4K60 + taxa variável 1080p', celular, { resolution: QUICK ? '720p' : '1080p', format: 'mp4' }, { audio: false });
    await run('celular 4K60 + taxa variável a 60 qps', celular, { resolution: '720p', format: 'mp4', fps: 60 }, { audio: false });
    await run('horizontal CPU (x264)', horizontal, { resolution: '720p', format: 'mp4', encoder: 'libx264' });
    await run('horizontal sem áudio', horizontal, { resolution: '720p', format: 'mp4', includeAudio: false });
    await run('horizontal volume padrão na exportação', horizontal, { resolution: '720p', format: 'mp4', audioNormalize: true });
    await run('horizontal ProRes', horizontal, { resolution: '720p', format: 'prores' });
    await run('horizontal só áudio MP3', horizontal, { resolution: '720p', format: 'mp3' });
    await run('horizontal só áudio WAV', horizontal, { resolution: '720p', format: 'wav' });
    await run('horizontal GIF trecho', horizontal, { resolution: '720p', format: 'gif', range: { start: 0, end: 3 } });
    await run('horizontal quadro PNG', horizontal, { resolution: '1080p', format: 'png', time: 5 });
    // duas na fila ao mesmo tempo
    {
      const t0 = Date.now();
      const both = await Promise.all([
        run('fila: primeira (horizontal)', horizontal, { resolution: '720p', format: 'mp4' }),
        run('fila: segunda (vertical)', vertical, { resolution: '720p', format: 'mp4' })
      ]);
      report.queue = { bothOk: both.every(r => r.ok), seconds: (Date.now() - t0) / 1000 };
    }

    // ---- falhas provocadas: o que o usuário vê e o que sobra no disco
    const exportsDirs = () => [storage.projectPaths(horizontal).exports, storage.getDesktopSettings?.().exportsDir].filter(Boolean);
    async function fail(label, fn) {
      const row = { label };
      const before = new Set(exportsDirs().flatMap(d => { try { return fs.readdirSync(d).map(f => path.join(d, f)); } catch { return []; } }));
      try { const r = await fn(row); row.outcome = r?.status || 'concluiu'; row.message = r?.error || r?.step || null; }
      catch (err) { row.outcome = 'recusada'; row.message = err.message; row.code = err.code || null; }
      await sleep(300);
      row.partsLeft = partsLeft(OUT).filter(f => !/workspace[\\/]projects[\\/][^\\/]+[\\/]timeline/.test(f)).map(f => path.basename(f));
      row.newFiles = exportsDirs().flatMap(d => { try { return fs.readdirSync(d).map(f => path.join(d, f)); } catch { return []; } }).filter(f => !before.has(f)).map(f => path.basename(f));
      report.failures.push(row);
      console.log(`  ·· ${label.padEnd(46)} ${row.outcome} · "${row.message || ''}"${row.partsLeft.length ? ` · sobrou ${row.partsLeft.join(', ')}` : ''}${row.newFiles.length ? ` · criou ${row.newFiles.join(', ')}` : ''}`);
    }
    const wait = async (pid, opts) => { const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'export', overwrite: true, client: 'lote', ...opts }); try { return await completionPromise; } catch (err) { const j = renderService.getJob(job.id); return { status: j?.status || 'failed', error: j?.error || err.message, step: j?.step }; } };

    fs.mkdirSync(storage.projectPaths(horizontal).exports, { recursive: true });
    fs.writeFileSync(path.join(storage.projectPaths(horizontal).exports, 'ja-existe.mp4'), 'x');
    await fail('arquivo já existe, sem sobrescrever', async row => {
      const kept = path.join(storage.projectPaths(horizontal).exports, 'ja-existe.mp4');
      try { return await wait(horizontal, { resolution: '720p', outputDir: storage.projectPaths(horizontal).exports, outputFileName: 'ja-existe', overwrite: false }); }
      finally { row.existingKept = fs.readFileSync(kept, 'utf8') === 'x'; }
    });
    await fail('cancelar no meio', async row => {
      const { job, completionPromise } = renderService.enqueueRenderJob(horizontal, { mode: 'export', resolution: '1080p', outputFileName: 'cancelada', overwrite: true, client: 'lote' });
      completionPromise.catch(() => {});
      for (let i = 0; i < 200 && !(renderService.getJob(job.id)?.renderedFrames > 20); i++) await sleep(50);
      renderService.cancelJob(job.id);
      await completionPromise.catch(() => {});
      const j = renderService.getJob(job.id);
      row.targetExists = fs.existsSync(j.targetOutputPath);
      return { status: j.status, step: j.step, error: j.error };
    });
    // o codificador morre no meio (driver da placa de vídeo reinicia, disco enche, antivírus mata o processo)
    await fail('codificador morre no meio', async row => {
      const { job, completionPromise } = renderService.enqueueRenderJob(horizontal, { mode: 'export', resolution: '1080p', outputFileName: 'codificador-morto', overwrite: true, client: 'lote' });
      completionPromise.catch(() => {});
      for (let i = 0; i < 200 && !(renderService.getJob(job.id)?.renderedFrames > 20); i++) await sleep(50);
      const kids = childFfmpegs();
      row.killed = kids.length;
      for (const pid of kids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      await completionPromise.catch(() => {});
      const j = renderService.getJob(job.id);
      row.targetExists = fs.existsSync(j.targetOutputPath);
      return { status: j.status, step: j.step, error: j.error };
    });
    await fail('mídia apagada do disco', async row => {
      const pid = await project('Sem mídia', '16:9', ['cam.mp4'], [{ type: 'addMedia', clipId: 'a', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 4, inPoint: 0 }]);
      fs.rmSync(path.join(storage.projectPaths(pid).raw, 'cam.mp4'), { force: true });
      const r = await wait(pid, { resolution: '720p', outputFileName: 'sem-midia' });
      row.note = r.status === 'completed' ? 'exportou mesmo sem o arquivo de origem (quadro preto?)' : null;
      if (r.outputPath) { const p = probe(r.outputPath); row.outputDuration = p?.duration; }
      return r;
    });
    if (process.platform === 'win32') {
      await fail('pasta de destino sem permissão de escrita', async () => {
        const dir = path.join(OUT, 'somente-leitura');
        fs.mkdirSync(dir, { recursive: true });
        spawnSync('icacls', [dir, '/deny', `${os.userInfo().username}:(OI)(CI)(W,AD,WD)`], { windowsHide: true });
        try { return await wait(horizontal, { resolution: '720p', outputDir: dir, outputFileName: 'bloqueada' }); }
        finally { spawnSync('icacls', [dir, '/remove:d', os.userInfo().username], { windowsHide: true }); }
      });
    }
    await fail('pasta de destino que não existe em unidade inválida', async () => wait(horizontal, { resolution: '720p', outputDir: 'Q:\\pasta\\que\\nao\\existe', outputFileName: 'x' }));
    await fail('timeline vazia', async () => { const p = storage.createProject({ title: 'Vazio', format: '16:9', resolution: '1080p', fps: 30 }); return wait(p.id, { resolution: '720p' }); });

    const E = report.exports;
    const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
    report.totals = {
      exports: E.length,
      completedAndCorrect: E.filter(r => r.ok).length,
      successRate: Math.round((E.filter(r => r.ok).length / E.length) * 1000) / 10,
      wrong: E.filter(r => !r.ok).map(r => ({ label: r.label, wrong: r.wrong })),
      realtimeMedian1080p: med(E.filter(r => r.resolution === '1080p' && r.realtime && !['png', 'mp3', 'wav', 'gif'].includes(r.format)).map(r => r.realtime)),
      realtimeMedian4k: med(E.filter(r => r.resolution === '4k' && r.realtime).map(r => r.realtime)),
      secondsTotal: Math.round(E.reduce((s, r) => s + r.seconds, 0)),
      partFilesLeftAtEnd: partsLeft(OUT).filter(f => !/[\\/]timeline[\\/]/.test(f)).map(f => path.basename(f)),
      failures: report.failures.map(f => ({ label: f.label, outcome: f.outcome, message: f.message, partsLeft: f.partsLeft.length, newFiles: f.newFiles, note: f.note || undefined, targetExists: f.targetExists, existingKept: f.existingKept, killed: f.killed }))
    };
    console.log('\n' + JSON.stringify(report.totals, null, 2));
    const out = arg('out', null);
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2)); console.log(`\nrelatório: ${path.resolve(out)}`); }
  } finally {
    if (!KEEP) { for (let i = 0; i < 5; i++) { try { fs.rmSync(OUT, { recursive: true, force: true }); break; } catch { await sleep(500); } } }
    else console.log(`pasta mantida: ${OUT}`);
  }
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
