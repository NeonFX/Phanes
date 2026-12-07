#!/usr/bin/env node
'use strict';
/**
 * Formatos de quem compra que o editor não lê direto, convertidos uma vez na importação (import-formats.js). Antes o
 * envio recusava ("Formato de mídia não suportado") e a importação pelo caminho (agente) copiava o arquivo para o
 * projeto sem ele aparecer na biblioteca.
 *   - as listas do servidor e da interface são as mesmas, e o envio aceita todas;
 *   - foto do iPhone (HEIC em grade de ladrilhos, com e sem giro) vira JPEG com os ladrilhos no lugar; TIFF de 16 bits,
 *     BMP e AVIF viram PNG; .jfif só troca a extensão;
 *   - áudio: .opus do WhatsApp só troca a extensão; .amr, .wma e AC-3 5.1 viram M4A; AIFF de 24 bits vira WAV de 24;
 *   - vídeo: AVCHD entrelaçado com AC-3 (.mts) vira MKV, que ganha proxy; H.264 progressivo com AAC (.m2ts, .flv)
 *     vira MP4 sem recodificar; DVD (.vob), .wmv, .3gp com AMR, MXF e DV viram MKV com a mesma duração; .3gp só com
 *     voz vira áudio;
 *   - a biblioteca mostra o nome enviado ("IMG_4021.HEIC");
 *   - pelo caminho (agente): o mesmo arquivo de novo não duplica nem converte de novo, formato desconhecido é
 *     recusado com o motivo, arquivo estragado também, sem sobra na pasta;
 *   - a exportação usa as mídias convertidas.
 * Entradas geradas aqui pelo FFmpeg (o HEIC por scripts/verify/lib/heic-fixture.js); servidor numa porta livre.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./lib/temp-dir');
const { makeHeic } = require('./lib/heic-fixture');

const OUT = makeTempDir('cs-importfmt-');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
process.env.CREATIVE_STUDIO_PROXY_GPU = '0';
process.env.CREATIVE_STUDIO_NO_AUTO_TRANSCRIBE = '1';

const ROOT = path.resolve(__dirname, '..', '..');
const { storage } = require('../../src/core/storage');
const { mediaService } = require('../../src/core/media/media-service');
const { timelineEngine } = require('../../src/core/timeline/timeline-engine');
const fx = require('../../src/core/export/frame-exporter');
const formats = require('../../src/core/media/import-formats');
const { SUPPORTED_UPLOAD_RE } = require('../../src/server/config');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const FF = getToolCapabilities().ffmpeg.path, FP = getToolCapabilities().ffprobe.path;
const ff = args => {
  const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`ffmpeg ${args.slice(-1)}: ${r.stderr}`);
};
const ffAsync = args => new Promise((resolve, reject) => {
  const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', d => { err += d; });
  p.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${args.slice(-1)}: ${err}`))));
});
const probe = file => JSON.parse(spawnSync(FP, ['-v', 'error', '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height,channels,sample_fmt,bits_per_raw_sample,field_order', '-of', 'json', file], { encoding: 'utf8', windowsHide: true }).stdout);
const ssim = (a, b) => {
  const r = spawnSync(FF, ['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v]format=yuv420p[x];[1:v]format=yuv420p[y];[x][y]ssim', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
  return Number((r.stderr.match(/All:([\d.]+)/g) || []).pop()?.slice(4));
};

let passed = 0;
const T0 = Date.now();
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`); };

const SRC = path.join(OUT, 'entradas');
fs.mkdirSync(SRC, { recursive: true });
const at = name => path.join(SRC, name);
const V = (s, d = 2, r = 25) => ['-f', 'lavfi', '-i', `testsrc2=s=${s}:r=${r}:d=${d}`];
const A = (d = 2, extra = '') => ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${d}${extra}`];

/** Entradas geradas em paralelo (6 FFmpeg por vez): uma a uma, levavam ~20 s. */
async function fixtures() {
  const jobs = [];
  // fotos
  const heicSource = makeHeic(FF, at('IMG_4021.HEIC'), { width: 1000, height: 700 });
  makeHeic(FF, at('IMG_4022.heic'), { width: 1000, height: 700, irot: 1 });
  jobs.push(['-f', 'lavfi', '-i', `${heicSource}`, '-frames:v', '1', '-vf', 'crop=1000:700:0:0', at('heic-ref.png')]);
  jobs.push([...V('640x360', 1, 1), '-frames:v', '1', '-pix_fmt', 'rgb48le', '-c:v', 'tiff', at('scan.tif')]);
  jobs.push([...V('320x240', 1, 1), '-frames:v', '1', '-c:v', 'bmp', at('paint.bmp')]);
  jobs.push([...V('320x240', 1, 1), '-frames:v', '1', '-c:v', 'libaom-av1', '-still-picture', '1', '-f', 'avif', at('web.avif')]);
  jobs.push([...V('320x240', 1, 1), '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2', at('salvo.jfif')]);
  // áudio
  jobs.push([...A(3), '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', at('PTT-20241207-WA0001.opus')]);
  jobs.push([...A(3), '-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb', '-b:a', '12.2k', '-f', 'amr', at('gravacao.amr')]);
  jobs.push([...A(3), '-ac', '2', '-c:a', 'wmav2', '-b:a', '128k', '-f', 'asf', at('musica.wma')]);
  jobs.push([...A(3), '-c:a', 'pcm_s24be', '-f', 'aiff', at('estudio.aiff')]);
  jobs.push([...A(3), '-af', 'pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0', '-c:a', 'ac3', '-f', 'ac3', at('filme.ac3')]);
  // vídeo
  jobs.push([...V('720x576', 2), ...A(2), '-vf', 'interlace', '-c:v', 'libx264', '-preset', 'ultrafast', '-flags', '+ildct+ilme', '-x264-params', 'tff=1', '-c:a', 'ac3', '-f', 'mpegts', at('00001.MTS')]);
  jobs.push([...V('640x360', 2), ...A(2), '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mpegts', '-mpegts_m2ts_mode', '1', at('00002.m2ts')]);
  jobs.push([...V('720x576', 2), ...A(2), '-c:v', 'mpeg2video', '-b:v', '4M', '-c:a', 'mp2', '-f', 'vob', at('VTS_01_1.VOB')]);
  jobs.push([...V('352x288', 2), ...A(2), '-c:v', 'h263', '-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb', '-b:a', '12.2k', '-f', '3gp', at('celular.3gp')]);
  jobs.push([...A(2), '-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb', '-b:a', '12.2k', '-f', '3gp', at('voz.3gp')]);
  jobs.push([...V('640x360', 2), ...A(2), '-c:v', 'wmv2', '-b:v', '2M', '-c:a', 'wmav2', '-f', 'asf', at('antigo.wmv')]);
  jobs.push([...V('640x360', 2), ...A(2), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'flv', at('live.flv')]);
  jobs.push([...V('720x576', 2), ...A(2), '-c:v', 'mpeg2video', '-b:v', '8M', '-c:a', 'pcm_s16le', '-f', 'mxf', at('A001C002.MXF')]);
  jobs.push([...V('720x576', 2), ...A(2), '-target', 'pal-dv', at('fita.dv')]);
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < jobs.length) await ffAsync(jobs[next++]); }));
  fs.writeFileSync(at('estragado.mts'), Buffer.alloc(4096, 7));
  fs.writeFileSync(at('notas.txt'), 'não é mídia');
}

(async () => {
  await fixtures();
  console.log(`  entradas em ${((Date.now() - T0) / 1000).toFixed(1)} s`);
  const project = storage.createProject({ title: 'Formatos', format: '16:9', fps: 25 });
  const pid = project.id;
  const raw = storage.projectPaths(pid).raw;

  const { createHttpServer } = require('../../src/server/http');
  const server = createHttpServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const upload = async name => {
    const res = await fetch(`${base}/api/upload?project=${pid}&name=${encodeURIComponent(name)}`, { method: 'POST', body: fs.readFileSync(at(name)) });
    return { status: res.status, body: await res.json() };
  };
  const up = {};
  const uploaded = async name => {
    const r = await upload(name);
    assert.equal(r.status, 201, `${name}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    up[name] = r.body;
    return r.body;
  };
  const listed = async name => (await mediaService.listMedia(pid)).find(m => m.name === up[name].name);

  try {
    await check('servidor e interface aceitam as mesmas extensões, e o envio aceita todas', async () => {
      const client = fs.readFileSync(path.join(ROOT, 'web/editor/js/store.js'), 'utf8').match(/const CONVERTED_EXTS = '([^']+)'/)[1].split('|');
      assert.deepEqual([...client].sort(), [...formats.CONVERTIBLE_EXTS].sort());
      for (const e of formats.CONVERTIBLE_EXTS) assert.ok(SUPPORTED_UPLOAD_RE.test(`a.${e}`) && SUPPORTED_UPLOAD_RE.test(`a.${e.toUpperCase()}`), e);
      assert.equal(formats.importPlan('a.mp4'), null);
      assert.deepEqual(formats.importPlan('b.OPUS'), { kind: 'rename', from: 'opus', ext: 'ogg' });
    });

    await check('foto do iPhone (HEIC em ladrilhos): JPEG inteiro, com o giro, e a biblioteca mostra o nome enviado', async () => {
      const a = await uploaded('IMG_4021.HEIC');
      assert.match(a.name, /_IMG_4021\.jpg$/);
      assert.equal(a.isImage, true);
      assert.deepEqual([a.width, a.height], [1000, 700]);
      assert.equal((await listed('IMG_4021.HEIC')).displayName, 'IMG_4021.HEIC');
      const s = ssim(path.join(raw, a.name), at('heic-ref.png'));
      assert.ok(s >= 0.95, `ladrilhos no lugar (SSIM ${s})`);
      const b = await uploaded('IMG_4022.heic');
      assert.deepEqual([b.width, b.height], [700, 1000], 'irot aplicado');
    });

    await check('TIFF de 16 bits, BMP e AVIF viram PNG; .jfif só troca a extensão', async () => {
      const tif = await uploaded('scan.tif');
      assert.match(tif.name, /\.png$/);
      assert.equal(probe(path.join(raw, tif.name)).streams[0].codec_name, 'png');
      assert.deepEqual([tif.width, tif.height], [640, 360]);
      assert.match((await uploaded('paint.bmp')).name, /\.png$/);
      const avif = await uploaded('web.avif');
      assert.match(avif.name, /\.png$/);
      assert.deepEqual([avif.width, avif.height], [320, 240]);
      const jfif = await uploaded('salvo.jfif');
      assert.match(jfif.name, /\.jpg$/);
      assert.ok(fs.readFileSync(path.join(raw, jfif.name)).equals(fs.readFileSync(at('salvo.jfif'))), 'mesmos bytes');
    });

    await check('áudio: .opus do WhatsApp só troca a extensão; AMR, WMA e AC-3 5.1 viram M4A; AIFF 24 bits vira WAV 24', async () => {
      const opus = await uploaded('PTT-20241207-WA0001.opus');
      assert.match(opus.name, /\.ogg$/);
      assert.ok(fs.readFileSync(path.join(raw, opus.name)).equals(fs.readFileSync(at('PTT-20241207-WA0001.opus'))));
      assert.equal((await listed('PTT-20241207-WA0001.opus')).displayName, 'PTT-20241207-WA0001.opus');
      for (const [name, codec, ch] of [['gravacao.amr', 'aac', 1], ['musica.wma', 'aac', 2], ['filme.ac3', 'aac', 6]]) {
        const r = await uploaded(name);
        assert.match(r.name, /\.m4a$/, name);
        const p = probe(path.join(raw, r.name));
        assert.equal(p.streams[0].codec_name, codec, name);
        assert.equal(p.streams[0].channels, ch, `${name}: canais`);
        assert.ok(Math.abs(r.duration - 3) < 0.15, `${name}: duração ${r.duration}`);
        assert.equal(r.audio, true);
      }
      const aiff = await uploaded('estudio.aiff');
      assert.match(aiff.name, /\.wav$/);
      assert.equal(probe(path.join(raw, aiff.name)).streams[0].codec_name, 'pcm_s24le', '24 bits mantidos');
    });

    await check('vídeo: AVCHD entrelaçado vira MKV com proxy; H.264+AAC vira MP4 sem recodificar; o resto vira MKV', async () => {
      const expect = {
        '00001.MTS': ['mkv', 'h264'], '00002.m2ts': ['mp4', 'h264'], 'live.flv': ['mp4', 'h264'], 'VTS_01_1.VOB': ['mkv', 'mpeg2video'],
        'celular.3gp': ['mkv', 'h263'], 'antigo.wmv': ['mkv', 'wmv2'], 'A001C002.MXF': ['mkv', 'mpeg2video'], 'fita.dv': ['mkv', 'dvvideo']
      };
      for (const [name, [ext, vcodec]] of Object.entries(expect)) {
        const r = await uploaded(name);
        assert.ok(r.name.endsWith(`.${ext}`), `${name} → ${r.name}`);
        const p = probe(path.join(raw, r.name));
        const v = p.streams.find(s => s.codec_type === 'video'), a = p.streams.find(s => s.codec_type === 'audio');
        assert.equal(v?.codec_name, vcodec, `${name}: vídeo copiado`);
        assert.ok(a, `${name}: com som`);
        assert.ok(r.video && r.audio, name);
        assert.ok(Math.abs(r.duration - 2) < 0.2, `${name}: duração ${r.duration}`);
      }
      assert.equal(mediaService.needsProxy(mediaService.lookupMediaSync(pid, up['00001.MTS'].name)), true, 'MKV entrelaçado ganha proxy');
      assert.equal(mediaService.needsProxy(mediaService.lookupMediaSync(pid, up['00002.m2ts'].name)), false, 'MP4 H.264 leve toca direto');
      // cada arquivo convertido decodifica inteiro (vídeo e som), sem erro do FFmpeg
      for (const name of Object.keys(expect)) {
        const r = spawnSync(FF, ['-hide_banner', '-v', 'error', '-i', path.join(raw, up[name].name), '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
        assert.ok(r.status === 0 && !r.stderr.trim(), `${name}: ${r.stderr}`);
      }
      const voz = await uploaded('voz.3gp');
      assert.match(voz.name, /\.m4a$/, '3GP só com voz vira áudio');
      assert.equal(voz.video, false);
      assert.equal((await listed('00001.MTS')).displayName, '00001.MTS');
    });

    await check('arquivo estragado: 422 com motivo, nada sobra na pasta do projeto', async () => {
      const before = fs.readdirSync(raw).sort();
      const r = await upload('estragado.mts');
      assert.equal(r.status, 422);
      assert.match(r.body.error, /converter|ler/);
      assert.deepEqual(fs.readdirSync(raw).sort(), before);
    });

    await check('pelo caminho (agente): converte, não duplica, recusa formato desconhecido e arquivo estragado', async () => {
      const first = await mediaService.importLocalMedia(pid, at('IMG_4021.HEIC'));
      assert.match(first.media.name, /\.jpg$/);
      assert.equal(first.media.displayName, 'IMG_4021.HEIC');
      assert.equal(first.media.isImage, true);
      const again = await mediaService.importLocalMedia(pid, at('IMG_4021.HEIC'));
      assert.equal(again.media.name, first.media.name, 'o mesmo arquivo de novo fica com o mesmo nome');
      const before = fs.readdirSync(raw).sort();
      await assert.rejects(mediaService.importLocalMedia(pid, at('notas.txt')), e => e.code === 'UNSUPPORTED_MEDIA' && /Formato não suportado/.test(e.message));
      await assert.rejects(mediaService.importLocalMedia(pid, at('estragado.mts')), e => e.code === 'MEDIA_CONVERT_FAILED');
      assert.deepEqual(fs.readdirSync(raw).sort(), before, 'sem sobra nem .tmp');
      const wma = await mediaService.importLocalMedia(pid, at('musica.wma'));
      assert.match(wma.media.name, /^musica\.m4a$|_musica\.m4a$/);
    });

    await check('a exportação usa as mídias convertidas (MTS entrelaçado, foto HEIC, voz do WhatsApp)', async () => {
      timelineEngine.applyOperations(pid, [
        { type: 'setSettings', width: 640, height: 360 },
        { type: 'addMedia', clipId: 'v', mediaName: up['00001.MTS'].name, trackId: 'v1', start: 0, duration: 1.5 },
        { type: 'addMedia', clipId: 'i', mediaName: up['IMG_4021.HEIC'].name, trackId: 'v1', start: 1.5, duration: 1 },
        { type: 'addMedia', clipId: 'a', mediaName: up['PTT-20241207-WA0001.opus'].name, trackId: 'a1', start: 0, duration: 2.5 }
      ], { client: 'teste' });
      const out = path.join(OUT, 'export.mp4');
      await fx.exportTimelineToFile(pid, timelineEngine.getTimeline(pid), out, { width: 640, height: 360, quality: 'draft', encoder: 'libx264', workers: 1 });
      const p = probe(out);
      assert.ok(Math.abs(+p.format.duration - 2.5) < 0.2, `duração ${p.format.duration}`);
      assert.ok(p.streams.some(s => s.codec_type === 'audio'), 'com o som do .opus');
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log(`verify-import-formats: ${passed} verificações OK`);
})().catch(err => { console.error(err); process.exitCode = 1; });
