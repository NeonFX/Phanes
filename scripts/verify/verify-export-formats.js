#!/usr/bin/env node
'use strict';
/**
 * Formatos de exportação (src/core/export/export-formats.js + render-service): MP4 H.264, HEVC, ProRes, GIF, MP3, WAV e PNG
 * saem pelo mesmo job, com a extensão, o codec e a duração certos; nome escolhido troca só a extensão; nada de
 * ".part" fica na pasta; cancelar uma conversão não deixa arquivo; só vídeo aparece para publicar.
 * Projeto sintético (vídeo em movimento + tom). Storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-export-formats-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const { renderService } = require(path.join(ROOT, 'src/core/export/render-service'));
const formats = require(path.join(ROOT, 'src/core/export/export-formats'));
const caps = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities();
const ffmpeg = caps.ffmpeg.path, ffprobe = caps.ffprobe.path;

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const probe = file => {
  const r = spawnSync(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' });
  if (r.status) throw new Error(r.stderr);
  const j = JSON.parse(r.stdout);
  const v = j.streams.find(s => s.codec_type === 'video'), a = j.streams.find(s => s.codec_type === 'audio');
  return { v, a, duration: Number(j.format.duration) || 0, formatName: j.format.format_name };
};

(async () => {
  try {
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=4', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(OUT, 'cam.mp4')]);
    ff(['-f', 'lavfi', '-i', "aevalsrc='0.3*sin(2*PI*330*t)':s=48000:d=4", '-c:a', 'pcm_s16le', path.join(OUT, 'tom.wav')]);
    const p = storage.createProject({ title: 'QA formatos', format: '16:9', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['cam.mp4', 'tom.wav']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    te.applyOperations(pid, [
      { type: 'addMedia', clipId: 'cam', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 4 },
      { type: 'addMedia', clipId: 'tom', mediaName: 'tom.wav', trackId: 'a1', duration: 4 },
      { type: 'addText', clipId: 'titulo', text: 'Formatos', start: 0.5, duration: 3, trackId: 'tx1' }
    ], { client: 'teste' });
    const outDir = path.join(OUT, 'saida'); fs.mkdirSync(outDir, { recursive: true });
    const run = async (format, extra = {}) => {
      const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'export', format, resolution: '720p', encoder: 'libx264', outputDir: outDir, outputFileName: `qa-${format}`, overwrite: true, ...extra });
      await completionPromise;
      assert.equal(job.status, 'completed', `${format}: ${job.error || job.status}`);
      return job;
    };

    await check('nomes: extensão do formato, troca a que já existe, nunca dupla', async () => {
      assert.equal(formats.exportFileName('video.mp4', 'x', 'mp3'), 'video.mp3');
      assert.equal(formats.exportFileName('corte final', 'x', 'prores'), 'corte final.mov');
      assert.equal(formats.exportFileName('', 'Meu projeto-1080p', 'gif'), 'Meu projeto-1080p.gif');
      assert.equal(formats.exportFileName('a.b.wav', 'x', 'png'), 'a.b.png');
      assert.equal(formats.normalizeFormat('nada'), 'mp4');
      assert.ok(formats.PART_RE.test('.qa.job-1.master.part.mp4') && formats.PART_RE.test('.qa.job-1.part.mov') && !formats.PART_RE.test('qa.mov'));
    });

    const expect = {
      mp4: { ext: 'mp4', v: 'h264', a: 'aac' },
      hevc: { ext: 'mp4', v: 'hevc', a: 'aac', tag: 'hvc1' },
      prores: { ext: 'mov', v: 'prores', a: 'pcm_s24le' },
      gif: { ext: 'gif', v: 'gif', a: null },
      mp3: { ext: 'mp3', v: null, a: 'mp3' },
      wav: { ext: 'wav', v: null, a: 'pcm_s24le' },
      png: { ext: 'png', v: 'png', a: null }
    };
    const jobs = {};
    for (const [format, e] of Object.entries(expect)) {
      await check(`${format}: .${e.ext}, vídeo ${e.v || '—'}, áudio ${e.a || '—'}`, async () => {
        const job = await run(format, format === 'png' ? { time: 2 } : {});
        jobs[format] = job;
        assert.equal(path.extname(job.outputPath), `.${e.ext}`);
        assert.equal(job.mime, formats.formatInfo(format).mime);
        const pr = probe(job.outputPath);
        assert.equal(pr.v?.codec_name || null, e.v, 'codec de vídeo');
        assert.equal(pr.a?.codec_name || null, e.a, 'codec de áudio');
        if (e.tag) assert.equal(pr.v.codec_tag_string, e.tag);
        if (format === 'prores') {
          assert.equal(pr.v.pix_fmt, 'yuv422p10le');
          assert.equal(pr.v.profile, 'HQ');
          assert.ok(job.logs.some(line => /Codificador: prores_ks 422 HQ/.test(line)), 'o próprio compositor escreve o mestre ProRes');
          assert.ok(!job.logs.some(line => /Codificador: (libx264|h264_nvenc)/.test(line)), 'não há mestre H.264');
        }
        if (format === 'gif') { assert.ok(pr.v.width <= 720); assert.ok(Math.abs(eval(pr.v.r_frame_rate) - 15) < 0.01, pr.v.r_frame_rate); }
        if (format === 'png') assert.equal(`${pr.v.width}x${pr.v.height}`, '1280x720');
        if (format !== 'png') assert.ok(Math.abs(pr.duration - 4) < 0.25, `duração ${pr.duration}`);
        assert.equal(job.outputMeta.format, format);
        assert.equal(Boolean(job.outputMeta.audioCodec), Boolean(e.a));
      });
    }

    await check('png: o quadro é o do tempo pedido (2 s difere de 0 s)', async () => {
      const at0 = await run('png', { time: 0, outputFileName: 'qa-png-0' });
      assert.notDeepEqual(fs.readFileSync(at0.outputPath), fs.readFileSync(jobs.png.outputPath));
    });

    await check('mp3 a 320 kbps e wav a 44,1 kHz respeitam a escolha', async () => {
      const a = await run('mp3', { audioBitrate: '320k', outputFileName: 'qa-320' });
      assert.ok(Number(probe(a.outputPath).a.bit_rate) > 300000);
      const w = await run('wav', { audioSampleRate: 44100, outputFileName: 'qa-441' });
      assert.equal(probe(w.outputPath).a.sample_rate, '44100');
    });

    await check('nenhum .part nem mestre sobra na pasta de saída', async () => {
      const left = fs.readdirSync(outDir).filter(n => /\.part\b|master/i.test(n));
      assert.deepEqual(left, []);
    });

    await check('cancelar uma conversão HEVC não deixa arquivo', async () => {
      const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'export', format: 'hevc', resolution: '720p', encoder: 'libx264', outputDir: outDir, outputFileName: 'qa-cancel', overwrite: true });
      const timer = setInterval(() => { if (job.status === 'running' && job.progress > 3) { clearInterval(timer); renderService.cancelJob(job.id); } }, 20);
      await completionPromise.catch(() => {});
      clearInterval(timer);
      assert.equal(job.status, 'cancelled');
      await new Promise(r => setTimeout(r, 300));
      assert.deepEqual(fs.readdirSync(outDir).filter(n => n.includes('qa-cancel')), []);
    });

    await check('publicar e "exportado" só contam vídeo (MP4/HEVC/ProRes)', async () => {
      const pub = require(path.join(ROOT, 'src/core/publishing/publishing'));
      const sources = pub.listSources({ projectId: pid }).sources;
      const names = sources.map(s => path.extname(s.fileName));
      assert.ok(names.length >= 3 && names.every(x => x === '.mp4' || x === '.mov'), names.join(','));
      // o último job foi um WAV (e um cancelado): o selo "exportado" do projeto continua apontando para um vídeo
      const att = await require(path.join(ROOT, 'src/core/agent/hub-attention')).hubAttention.attention();
      const exported = att.projects?.[pid]?.exported?.file;
      assert.ok(/\.(mp4|mov)$/.test(exported || ''), `exportado: ${exported}`);
    });

    await check('a fila exporta a revisão e a sequência pedidas mesmo após edição e troca de sequência', async () => {
      const main = te.getTimeline(pid);
      const queued = renderService.enqueueRenderJob(pid, { mode: 'export', quality: 'draft', encoder: 'libx264', includeAudio: false });
      te.applyOperations(pid, [{ type: 'deleteClips', clipIds: ['cam', 'tom', 'titulo'] }]);
      const sequences = require(path.join(ROOT, 'src/core/timeline/sequences'));
      sequences.create(pid, { name: 'Outro corte' });
      te.applyOperations(pid, [{ type: 'addText', trackId: 'tx1', text: 'Outro corte', start: 0, duration: 1 }]);
      assert.equal(te.getTimeline(pid).revision, main.revision);
      const job = await queued.completionPromise;
      assert.equal(job.status, 'completed', job.error);
      assert.equal(job.sequence, 'main');
      assert.equal(job.revision, main.revision);
      assert.ok(Math.abs(probe(job.outputPath).duration - main.duration) < 0.1);
    });

    await check('cancelar na fila libera quem está esperando o job', async () => {
      const { job, completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'export', encoder: 'libx264' });
      assert.equal(renderService.cancelJob(job.id).status, 'cancelled');
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Job cancelado ficou pendente')), 2000); });
      const done = await Promise.race([completionPromise, timeout]).finally(() => clearTimeout(timer));
      assert.equal(done.status, 'cancelled');
      assert.equal(renderService.queue.some(item => item.job.id === job.id), false);
    });

    console.log(`\nverify-export-formats: ${passed} checks ok`);
  } catch (err) {
    console.error('FALHOU:', err.stack || err);
    process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
})();
