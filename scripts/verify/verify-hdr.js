#!/usr/bin/env node
'use strict';
/**
 * Vídeo HDR (HLG do iPhone, PQ/HDR10) levado para SDR BT.709 em tudo o que o Phanes mostra e exporta. Antes, a
 * conversão só trocava a matriz: o quadro saía apagado, com metade da saturação, no preview, nas miniaturas e no
 * arquivo exportado. Um vídeo SDR de teste é convertido para HLG e PQ (branco de referência em 203 nits) e cada
 * caminho tem de devolver algo perto do SDR de origem:
 *   - a sondagem guarda a curva (colorTransfer); item antigo de 10 bits é sondado de novo uma vez e, se for HDR, o
 *     proxy e as miniaturas feitos sem o mapeamento saem para serem refeitos;
 *   - HDR sempre ganha proxy (o navegador não converte) e o proxy mapeia; a GPU só decodifica;
 *   - miniatura, tira da timeline e quadros do storyboard mapeiam;
 *   - exportação, composta e direta (decodeChain), mapeia.
 * Entradas geradas aqui: H.264 10 bits (High 10, com as marcas de cor do HDR; o caminho direto da exportação só pega
 * codecs de entrega) a partir de um SDR em FFV1.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./lib/temp-dir');

const OUT = makeTempDir('cs-hdr-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';

const { storage } = require('../../src/core/storage');
const ms = require('../../src/core/media/media-service');
const { mediaService } = ms;
const { timelineEngine } = require('../../src/core/timeline/timeline-engine');
const fx = require('../../src/core/export/frame-exporter');
const { hdrTransfer, toneMapFilter } = require('../../src/core/lib/hdr');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const FF = getToolCapabilities().ffmpeg.path;
const ff = args => {
  const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  return r;
};
/** Brilho médio (Y) e saturação média dos quadros. */
const stats = file => {
  const r = spawnSync(FF, ['-hide_banner', '-i', file, '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  const sum = { YAVG: 0, SATAVG: 0 }, n = { YAVG: 0, SATAVG: 0 };
  for (const m of r.stdout.matchAll(/lavfi\.signalstats\.(YAVG|SATAVG)=([\d.]+)/g)) { sum[m[1]] += Number(m[2]); n[m[1]]++; }
  assert.ok(n.YAVG > 0, `sem quadros em ${file}`);
  return { y: sum.YAVG / n.YAVG, sat: sum.SATAVG / n.SATAVG };
};
const ssim = (a, b) => {
  const r = spawnSync(FF, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v]format=yuv420p[x];[1:v]format=yuv420p[y];[x][y]scale2ref[x2][y2];[x2][y2]ssim', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
  return Number((r.stderr.match(/All:([\d.]+)/g) || []).pop()?.slice(4));
};
/** Perto do SDR de origem: brilho a 6%, saturação a 15% (as barras do testsrc2 são cores puras no branco, o pior caso:
 * perdem ~11% para caber os realces; filmagem real fica a 2%, lib/hdr.js). */
const near = (got, ref, what) => {
  assert.ok(Math.abs(got.y - ref.y) <= ref.y * 0.06, `${what}: brilho ${got.y.toFixed(1)} contra ${ref.y.toFixed(1)}`);
  assert.ok(Math.abs(got.sat - ref.sat) <= ref.sat * 0.15, `${what}: saturação ${got.sat.toFixed(1)} contra ${ref.sat.toFixed(1)}`);
};

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  // SDR de referência e as versões HLG e PQ do mesmo conteúdo, branco SDR em 203 nits (BT.2408)
  const sdr = path.join(OUT, 'sdr.mkv'), hlg = path.join(OUT, 'hlg.mp4'), pq = path.join(OUT, 'pq.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=2,format=yuv420p', '-c:v', 'ffv1', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', sdr]);
  for (const [file, trc] of [[hlg, 'arib-std-b67'], [pq, 'smpte2084']]) {
    ff(['-i', sdr, '-vf', `zscale=tin=bt709:pin=bt709:min=bt709:rin=tv:t=linear:p=bt709:npl=203,format=gbrpf32le,zscale=p=bt2020:t=${trc}:m=bt2020nc:r=tv:npl=203,format=yuv420p10le`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '6', '-color_primaries', 'bt2020', '-color_trc', trc, '-colorspace', 'bt2020nc', '-color_range', 'tv', file]);
  }
  const ref = stats(sdr);
  const project = storage.createProject({ title: 'HDR', format: '16:9', fps: 30 });
  const pid = project.id;
  const imported = {};
  for (const f of [sdr, hlg, pq]) imported[path.basename(f)] = (await mediaService.importLocalMedia(pid, f, { proxy: false })).media.name;
  const info = name => mediaService.lookupMediaSync(pid, imported[name]);

  await check('a sondagem guarda a curva; HLG e PQ são HDR, BT.709 não', async () => {
    assert.equal(info('hlg.mp4').colorTransfer, 'arib-std-b67');
    assert.equal(info('pq.mp4').colorTransfer, 'smpte2084');
    assert.equal(hdrTransfer(info('hlg.mp4')), 'hlg');
    assert.equal(hdrTransfer(info('pq.mp4')), 'pq');
    assert.equal(hdrTransfer(info('sdr.mkv')), null);
    assert.equal(toneMapFilter(info('sdr.mkv')), '');
  });

  await check('HDR sempre ganha proxy, que mapeia; a GPU só decodifica', async () => {
    const light = { video: true, videoCodec: 'h264', width: 1280, height: 720, codedWidth: 1280, codedHeight: 720, pixFmt: 'yuv420p10le', keyframeInterval: 1, name: 'a.mp4' };
    assert.equal(mediaService.needsProxy(light), false, 'H.264 leve em SDR não precisa');
    assert.equal(mediaService.needsProxy({ ...light, colorTransfer: 'arib-std-b67' }), true);
    const hdrArgs = ms.proxyArgs('in.mov', 'out.mp4', { ...light, colorTransfer: 'smpte2084' }, null).join(' ');
    assert.match(hdrArgs, /tonemap=tonemap=mobius/);
    assert.doesNotMatch(ms.proxyArgs('in.mov', 'out.mp4', light, null).join(' '), /tonemap/);
    const prev = process.env.CREATIVE_STUDIO_PROXY_GPU;
    process.env.CREATIVE_STUDIO_PROXY_GPU = 'cuda';
    try {
      const heavy = { ...light, videoCodec: 'hevc', width: 3840, height: 2160, codedWidth: 3840, codedHeight: 2160, orient: '' };
      assert.equal(ms.proxyGpuPlan(heavy).mode, 'cuda', 'SDR: a GPU reduz');
      assert.equal(ms.proxyGpuPlan({ ...heavy, colorTransfer: 'arib-std-b67' }).mode, 'cuda-dl', 'HDR: a GPU só decodifica');
    } finally { if (prev === undefined) delete process.env.CREATIVE_STUDIO_PROXY_GPU; else process.env.CREATIVE_STUDIO_PROXY_GPU = prev; }
  });

  await check('proxy de HLG e de PQ com a cor do SDR (sem o mapeamento, metade da saturação)', async () => {
    const proxyOf = async name => {
      const job = mediaService.ensureProxy(pid, imported[name], { force: true });
      if (job.settled) await job.settled;
      const proxy = mediaService.proxyPath(pid, imported[name]);
      assert.ok(fs.existsSync(proxy), `proxy de ${name}: ${JSON.stringify(job)}`);
      return proxy;
    };
    // o proxy do SDR passa pela mesma compressão (H.264 leve): a comparação mede a cor, não o codec
    const sdrProxy = await proxyOf('sdr.mkv');
    for (const name of ['hlg.mp4', 'pq.mp4']) {
      const proxy = await proxyOf(name);
      near(stats(proxy), stats(sdrProxy), `proxy ${name}`);
      const sim = ssim(proxy, sdrProxy);
      // barras de cores puras: 0,94 mapeado, 0,84 pelo caminho antigo
      assert.ok(sim >= 0.92, `proxy ${name} parecido com o do SDR (SSIM ${sim})`);
    }
    // o caminho antigo, para a medida acima valer alguma coisa
    const old = path.join(OUT, 'antigo.mkv');
    ff(['-i', hlg, '-vf', "scale=-2:'min(720,ih)':out_range=tv:out_color_matrix=bt709,format=yuv420p", '-c:v', 'ffv1', old]);
    assert.ok(stats(old).sat < ref.sat * 0.75, 'sem mapear, a saturação cai');
    assert.ok(ssim(old, sdr) < ssim(await proxyOf('hlg.mp4'), sdr), 'sem mapear, mais longe do SDR');
  });

  await check('FFmpeg sem zscale (configurado à mão): o mapeamento direto chega ao mesmo SDR, no proxy, na miniatura e na tira', async () => {
    assert.match(toneMapFilter(info('hlg.mp4')), /zscale/, 'com o zscale no FFmpeg, o caminho principal');
    for (const [file, name] of [[hlg, 'hlg.mp4'], [pq, 'pq.mp4']]) {
      const vf = toneMapFilter(info(name), { zscale: false });
      assert.doesNotMatch(vf, /zscale|tonemap/);
      const out = path.join(OUT, `direto-${name}.mkv`);
      ff(['-i', file, '-vf', vf, '-c:v', 'ffv1', out]);
      near(stats(out), ref, `sem zscale, ${name}`);
      const sim = ssim(out, sdr);
      // mesmo limite do caminho principal (barras puras: 0,94; filmagem real 0,99)
      assert.ok(sim >= 0.92, `sem zscale, ${name}: SSIM ${sim}`);
    }
    // os caminhos do produto com a descoberta dizendo que não há zscale (a tira passa pelo -filter_complex)
    const filters = getToolCapabilities().ffmpeg.filters;
    const had = filters.zscale;
    filters.zscale = false;
    try {
      assert.doesNotMatch(ms.proxyArgs('in.mov', 'out.mp4', info('hlg.mp4'), null).join(' '), /zscale/);
      const job = mediaService.ensureProxy(pid, imported['pq.mp4'], { force: true });
      if (job.settled) await job.settled;
      const proxy = mediaService.proxyPath(pid, imported['pq.mp4']);
      assert.ok(fs.existsSync(proxy), `proxy sem zscale: ${JSON.stringify(job)}`);
      near(stats(proxy), ref, 'proxy sem zscale');
      const thumb = path.join(mediaService.thumbsDir(pid), `${imported['hlg.mp4']}.jpg`);
      fs.rmSync(thumb, { force: true });
      near(stats(await mediaService.ensureThumbnail(pid, imported['hlg.mp4'])), stats(await mediaService.ensureThumbnail(pid, imported['sdr.mkv'])), 'miniatura sem zscale');
      const prev = process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY;
      process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY = '0';
      try {
        const a = await mediaService.ensureFilmstrip(pid, imported['sdr.mkv']);
        for (const ext of ['.strip.jpg', '.strip.json']) fs.rmSync(path.join(mediaService.thumbsDir(pid), imported['hlg.mp4'] + ext), { force: true });
        const b = await mediaService.ensureFilmstrip(pid, imported['hlg.mp4']);
        near(stats(b.file), stats(a.file), 'tira sem zscale');
      } finally { if (prev === undefined) delete process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY; else process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY = prev; }
    } finally {
      filters.zscale = had;
      // o que foi feito sem o zscale sai, para as verificações seguintes medirem o caminho principal
      fs.rmSync(mediaService.proxyPath(pid, imported['pq.mp4']), { force: true });
      for (const ext of ['.jpg', '.strip.jpg', '.strip.json']) fs.rmSync(path.join(mediaService.thumbsDir(pid), imported['hlg.mp4'] + ext), { force: true });
    }
  });

  await check('miniatura, tira da timeline (do original) e storyboard mapeiam', async () => {
    const thumbRef = await mediaService.ensureThumbnail(pid, imported['sdr.mkv']);
    near(stats(await mediaService.ensureThumbnail(pid, imported['hlg.mp4'])), stats(thumbRef), 'miniatura');
    const prev = process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY;
    process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY = '0';
    try {
      const a = await mediaService.ensureFilmstrip(pid, imported['sdr.mkv']);
      const b = await mediaService.ensureFilmstrip(pid, imported['pq.mp4']);
      near(stats(b.file), stats(a.file), 'tira');
    } finally { if (prev === undefined) delete process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY; else process.env.CREATIVE_STUDIO_STRIP_FROM_PROXY = prev; }
    const board = name => mediaService.generateStoryboard(pid, imported[name], { count: 2 })
      .then(r => path.join(storage.projectPaths(pid).proxies, 'storyboard', r.frames[0].fileName));
    near(stats(await board('hlg.mp4')), stats(await board('sdr.mkv')), 'storyboard');
  });

  await check('exportação composta e direta do HLG com a cor do SDR', async () => {
    const exportOf = async (name, opts) => {
      timelineEngine.applyOperations(pid, [{ type: 'setSettings', width: 640, height: 360 }]);
      const tl0 = timelineEngine.getTimeline(pid);
      timelineEngine.applyOperations(pid, [
        ...tl0.clips.map(c => ({ type: 'deleteClip', clipId: c.id })),
        { type: 'addMedia', clipId: 'v', mediaName: imported[name], trackId: 'v1', start: 0, duration: 1.5 }
      ], { client: 'teste' });
      const out = path.join(OUT, `exp-${name}-${opts.direct === false ? 'composta' : 'direta'}.mp4`);
      const r = await fx.exportTimelineToFile(pid, timelineEngine.getTimeline(pid), out, { width: 640, height: 360, quality: 'high', encoder: 'libx264', workers: 1, ...opts });
      return { out, r };
    };
    const sdrExp = await exportOf('sdr.mkv', { direct: false });
    const composta = await exportOf('hlg.mp4', { direct: false });
    near(stats(composta.out), stats(sdrExp.out), 'exportação composta');
    assert.ok(ssim(composta.out, sdrExp.out) >= 0.92);
    const direta = await exportOf('hlg.mp4', {});
    assert.ok(direta.r.direct?.frames > 0, 'o trecho foi pelo caminho direto');
    near(stats(direta.out), stats(sdrExp.out), 'exportação direta');
    // a cadeia de cada caminho: com mapeamento, e nunca o 'cuda' (que desceria o quadro em 8 bits sem mapear)
    const chain = fx.decodeChain({ fps: 30, width: 640, height: 360, hw: { mode: 'cuda', orient: '' }, tone: toneMapFilter(info('hlg.mp4')) });
    assert.match(chain.vf, /tonemap/); assert.doesNotMatch(chain.vf, /scale_cuda/);
    const hw = fx.hwDecodeFor({ ...info('hlg.mp4'), videoCodec: 'hevc', codedWidth: 3840, codedHeight: 2160, orient: '' });
    if (hw) assert.notEqual(hw.mode, 'cuda');
  });

  await check('item antigo de 10 bits (sem a curva): sondado de novo, proxy e miniatura sem mapeamento saem', async () => {
    const name = imported['hlg.mp4'];
    const index = mediaService.loadIndex(pid);
    delete index[name].colorTransfer;
    mediaService.saveIndex(pid, index);
    const proxy = mediaService.proxyPath(pid, name);
    const thumb = path.join(mediaService.thumbsDir(pid), `${name}.jpg`);
    assert.ok(fs.existsSync(proxy) && fs.existsSync(thumb));
    await mediaService.listMedia(pid);
    assert.equal(mediaService.loadIndex(pid)[name].colorTransfer, 'arib-std-b67');
    assert.ok(!fs.existsSync(proxy) && !fs.existsSync(thumb), 'feitos sem mapear: saem para serem refeitos');
    // SDR antigo de 8 bits não é sondado de novo
    const sdrName = imported['sdr.mkv'];
    const idx2 = mediaService.loadIndex(pid); delete idx2[sdrName].colorTransfer; mediaService.saveIndex(pid, idx2);
    await mediaService.listMedia(pid);
    assert.equal(mediaService.loadIndex(pid)[sdrName].colorTransfer, undefined);
  });

  console.log(`verify-hdr: ${passed} verificações OK`);
})().catch(err => { console.error(err); process.exitCode = 1; });
