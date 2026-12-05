#!/usr/bin/env node
'use strict';
/**
 * O quadro que o editor mostra é o quadro que sai no arquivo? Monta um projeto com legenda, título, transição e
 * efeito, exporta de verdade e compara, em vários instantes, o quadro que o compositor desenha (o mesmo do monitor e
 * de /api/projects/:id/frame) com o quadro correspondente tirado do arquivo exportado.
 * Para cada instante: erro médio por pixel (0–255), SSIM da luminância, desvio médio de brilho (detecta troca de
 * faixa de cor) e qual quadro vizinho do arquivo bate melhor (detecta arredondamento de tempo: tem de ser o próprio).
 *
 * Uso: node scripts/bench/bench-monitor-vs-file.js [--out arquivo.json] [--keep] [--quick]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const KEEP = process.argv.includes('--keep');
const QUICK = process.argv.includes('--quick');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-monitor-arquivo-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media, renderService } = require(path.join(ROOT, 'src/core'));
const { createCanvas, loadImage } = require(path.join(ROOT, 'node_modules/@napi-rs/canvas'));
const tools = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities();
const ffmpeg = tools.ffmpeg.path, ffprobe = tools.ffprobe.path;
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const r2 = v => Math.round(v * 100) / 100, r4 = v => Math.round(v * 10000) / 10000;

async function pixels(buffer, w, h) {
  const img = await loadImage(buffer);
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}
const luma = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];

/** Erro médio por canal, desvio de brilho com sinal, parcela de pixels visivelmente diferentes e SSIM em blocos de 8×8. */
function compare(a, b, w, h) {
  let sum = 0, signed = 0, far = 0, max = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d0 = Math.abs(a[i] - b[i]), d1 = Math.abs(a[i + 1] - b[i + 1]), d2 = Math.abs(a[i + 2] - b[i + 2]);
    sum += d0 + d1 + d2;
    signed += luma(b, i) - luma(a, i);
    const m = Math.max(d0, d1, d2);
    if (m > 24) far++;
    if (m > max) max = m;
  }
  const n = a.length / 4;
  const C1 = 6.5025, C2 = 58.5225;
  let ssim = 0, blocks = 0;
  for (let by = 0; by + 8 <= h; by += 8) for (let bx = 0; bx + 8 <= w; bx += 8) {
    let ma = 0, mb = 0, saa = 0, sbb = 0, sab = 0;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const i = ((by + y) * w + bx + x) * 4;
      const la = luma(a, i), lb = luma(b, i);
      ma += la; mb += lb; saa += la * la; sbb += lb * lb; sab += la * lb;
    }
    ma /= 64; mb /= 64;
    const va = saa / 64 - ma * ma, vb = sbb / 64 - mb * mb, cov = sab / 64 - ma * mb;
    ssim += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
    blocks++;
  }
  return { mae: r2(sum / (n * 3)), brightness: r2(signed / n), farPct: r2((far / n) * 100), max, ssim: r4(ssim / blocks) };
}

function fileFrame(file, index, w, h) {
  const png = path.join(OUT, `quadro-${index}-${Date.now()}.png`);
  ff(['-i', file, '-vf', `select=eq(n\\,${index}),scale=${w}:${h}:flags=bicubic`, '-frames:v', '1', '-update', '1', png]);
  const buf = fs.readFileSync(png);
  fs.unlinkSync(png);
  return buf;
}
function colourTags(file) {
  const r = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,color_range,color_space,color_transfer,color_primaries', '-of', 'json', file], { windowsHide: true, encoding: 'utf8' });
  try { return JSON.parse(r.stdout).streams[0]; } catch { return null; }
}

(async () => {
  const report = { startedAt: new Date().toISOString(), cases: [] };
  try {
    const M = name => path.join(OUT, name);
    // imagem com cores saturadas, degradê e movimento quadro a quadro (um quadro de diferença aparece no erro)
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=12', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=12', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-c:a', 'aac', '-shortest', M('cam.mp4')]);
    // celular: HEVC deitado com rotação de 90° (vídeo em pé)
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=10', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '14', '-tag:v', 'hvc1', M('hevc-base.mp4')]);
    ff(['-display_rotation:v:0', '-90', '-i', M('hevc-base.mp4'), '-c', 'copy', M('celular-hevc.mp4')]);
    // degradê suave de cinza e cor: mostra troca de faixa (preto/branco "lavados") melhor que barras
    ff(['-f', 'lavfi', '-i', 'gradients=s=1920x1080:c0=black:c1=white:x0=0:y0=0:x1=1920:y1=0:d=1', '-frames:v', '1', M('degrade.png')]);

    const words = (text, per = 0.3) => text.split(' ').map((w, i) => ({ w, t: i * per, d: per - 0.02 }));
    const captions = Array.from({ length: 5 }, (_, i) => { const text = ['Hoje eu vou mostrar', 'que o monitor não mente', 'no formato que você pediu', 'com legenda no lugar certo', 'e cor igual do começo ao fim.'][i]; return { id: `cap${i}`, text, start: i * 2, duration: 1.9, words: words(text) }; });

    async function project(title, format, mediaNames, build) {
      const p = storage.createProject({ title, format, resolution: '1080p', fps: 30 });
      for (const f of mediaNames) await media.importLocalMedia(p.id, M(f), { targetName: f, proxy: false });
      te.applyOperations(p.id, build, { client: 'igualdade' });
      return p.id;
    }
    const horizontal = await project('Horizontal', '16:9', ['cam.mp4', 'degrade.png'], [
      { type: 'addMedia', clipId: 'a', mediaName: 'cam.mp4', trackId: 'v1', start: 0, duration: 4, inPoint: 0 },
      { type: 'addMedia', clipId: 'b', mediaName: 'cam.mp4', trackId: 'v1', start: 4, duration: 3, inPoint: 7 },
      { type: 'addMedia', clipId: 'c', mediaName: 'degrade.png', trackId: 'v1', start: 7, duration: 3 },
      { type: 'setTransition', clipId: 'b', side: 'in', transitionType: 'dissolve', duration: 0.5 },
      { type: 'setEffects', clipId: 'b', effects: [{ type: 'vignette', amount: 60, enabled: true }] },
      { type: 'addText', clipId: 'titulo', text: 'Título de teste', start: 0.5, duration: 2, trackId: 'tx1' },
      { type: 'addCaptions', stylePreset: 'caption', captions }
    ]);
    const vertical = await project('Vertical', '9:16', ['celular-hevc.mp4'], [
      { type: 'addMedia', clipId: 'a', mediaName: 'celular-hevc.mp4', trackId: 'v1', start: 0, duration: 10, inPoint: 0 },
      { type: 'addCaptions', stylePreset: 'cap-pop', captions }
    ]);

    const INSTANTS = {
      // só vídeo · título + legenda · legenda no meio de uma palavra · meio da fusão · vinheta · degradê parado
      [horizontal]: [[0.2, 'só vídeo'], [1.2, 'título e legenda'], [2.5, 'legenda'], [4.2, 'meio da fusão'], [5.5, 'vinheta e legenda'], [8.5, 'degradê e legenda'], [9.7, 'degradê']],
      [vertical]: [[0.4, 'celular e legenda Pop'], [3.1, 'celular e legenda Pop'], [6.4, 'celular e legenda Pop'], [9.8, 'celular']]
    };
    const RUNS = [
      ['horizontal 1080p H.264', horizontal, { resolution: '1080p', format: 'mp4' }, [1920, 1080]],
      ['horizontal 1080p HEVC', horizontal, { resolution: '1080p', format: 'hevc' }, [1920, 1080]],
      ['vertical 1080p H.264', vertical, { resolution: '1080p', format: 'mp4' }, [1080, 1920]],
      ...(QUICK ? [] : [
        ['horizontal 1080p H.264 pela CPU (x264)', horizontal, { resolution: '1080p', format: 'mp4', encoder: 'libx264' }, [1920, 1080]],
        ['horizontal 720p rascunho', horizontal, { resolution: '720p', format: 'mp4', quality: 'draft' }, [1280, 720]],
        ['horizontal trecho 2–8 s', horizontal, { resolution: '1080p', format: 'mp4', range: { start: 2, end: 8 } }, [1920, 1080]]
      ])
    ];

    let n = 0;
    for (const [label, pid, opts, [w, h]] of RUNS) {
      const tl = te.getTimeline(pid);
      const fps = tl.settings.fps;
      const { completionPromise } = renderService.enqueueRenderJob(pid, { mode: 'export', aspectRatio: tl.settings.aspectRatio, fps, quality: 'high', overwrite: true, outputFileName: `igual-${++n}`, client: 'igualdade', ...opts });
      const done = await completionPromise;
      const row = { label, status: done.status, encoder: done.outputMeta?.videoEncoder || done.encoder || null, colour: null, frames: [] };
      report.cases.push(row);
      if (done.status !== 'completed' || !done.outputPath) { row.error = done.error || done.step; console.log(`  XX ${label}: ${row.error}`); continue; }
      row.colour = colourTags(done.outputPath);
      const from = opts.range?.start || 0, to = opts.range?.end ?? tl.duration;
      for (const [t0, what] of INSTANTS[pid]) {
        if (t0 < from || t0 >= to) continue;
        const k = Math.round(t0 * fps), t = k / fps;
        const still = await renderService.renderStill(pid, t, { width: w, format: 'png' });
        const shown = await pixels(still.buffer, w, h);
        const kFile = k - Math.round(from * fps);
        const m = compare(shown, await pixels(fileFrame(done.outputPath, kFile, w, h), w, h), w, h);
        // o vizinho que bate melhor tem de ser o próprio quadro
        let best = 0, bestMae = m.mae;
        for (const off of [-1, 1]) {
          if (kFile + off < 0) continue;
          let o; try { o = compare(shown, await pixels(fileFrame(done.outputPath, kFile + off, w, h), w, h), w, h); } catch { continue; }
          if (o.mae < bestMae - 0.05) { best = off; bestMae = o.mae; }
        }
        row.frames.push({ t: r2(t), what, ...m, bestNeighbour: best });
        console.log(`     ${label.padEnd(40)} ${t.toFixed(2).padStart(5)} s  erro ${String(m.mae).padStart(5)}  SSIM ${m.ssim.toFixed(4)}  brilho ${m.brightness >= 0 ? '+' : ''}${m.brightness}  >24: ${m.farPct}%${best ? `  !! bate melhor com o quadro ${best > 0 ? '+1' : '−1'}` : ''}  ${what}`);
      }
      const maes = row.frames.map(f => f.mae), ss = row.frames.map(f => f.ssim);
      row.summary = { maeMean: r2(maes.reduce((a, b) => a + b, 0) / maes.length), maeWorst: Math.max(...maes), ssimWorst: Math.min(...ss), brightnessMean: r2(row.frames.reduce((a, f) => a + f.brightness, 0) / row.frames.length), offByOne: row.frames.filter(f => f.bestNeighbour).length };
      console.log(`  ${row.summary.maeWorst <= 4 && row.summary.ssimWorst >= 0.95 && !row.summary.offByOne ? 'ok' : '!!'} ${label} · ${row.encoder || ''} · erro médio ${row.summary.maeMean} (pior ${row.summary.maeWorst}) · pior SSIM ${row.summary.ssimWorst} · cor ${row.colour?.color_space || 'sem marca'}/${row.colour?.color_range || 'sem marca'}`);
    }
    const all = report.cases.flatMap(c => c.frames);
    report.totals = {
      frames: all.length,
      maeMean: all.length ? r2(all.reduce((a, f) => a + f.mae, 0) / all.length) : null,
      maeWorst: all.length ? Math.max(...all.map(f => f.mae)) : null,
      ssimWorst: all.length ? Math.min(...all.map(f => f.ssim)) : null,
      visiblyDifferent: all.filter(f => f.mae > 4 || f.ssim < 0.95).length,
      offByOne: all.filter(f => f.bestNeighbour).length,
      failedExports: report.cases.filter(c => c.status !== 'completed').length
    };
    console.log(`\n${report.totals.frames} quadros comparados: erro médio ${report.totals.maeMean} de 255 (pior ${report.totals.maeWorst}), pior SSIM ${report.totals.ssimWorst}, ${report.totals.visiblyDifferent} com diferença visível, ${report.totals.offByOne} fora do tempo.`);
  } catch (err) {
    report.fatal = err.stack || String(err);
    console.error(report.fatal);
  } finally {
    const out = arg('out', null);
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 2)); }
    if (!KEEP) { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} } else console.log(`Arquivos em ${OUT}`);
    process.exit(report.fatal ? 1 : 0);
  }
})();
