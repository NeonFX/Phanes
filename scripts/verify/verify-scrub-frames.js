#!/usr/bin/env node
'use strict';
// Leitura do MP4 da reserva de quadros do arrasto para trás (web/editor/js/scrub-frames.js): tabela de amostras
// (posição, tamanho, quadro-chave) e tempos de apresentação conferidos com o ffprobe em vídeos H.264 de GOP longo com
// quadros B, moov no fim e no começo (+faststart) e co64, num HEVC e num vídeo de taxa de quadros variável que começa
// atrasado (edição vazia na lista de edição); um MP4 fragmentado e um codec fora da lista são recusados.
//   node scripts/verify/verify-scrub-frames.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

async function main() {
  const caps = getToolCapabilities();
  const ffmpeg = caps.ffmpeg?.path, ffprobe = caps.ffprobe?.path || (ffmpeg && ffmpeg.replace(/ffmpeg(\.exe)?$/i, m => m.replace('ffmpeg', 'ffprobe')));
  if (!ffmpeg || !ffprobe) { console.log('verify-scrub-frames: FFmpeg ausente, pulado'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub-frames-'));
  const enc = (name, args) => { const f = path.join(dir, name); execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=10', ...args, f]); return f; };
  const files = {
    // GOP de 8 s com quadros B (como OBS/x264 padrão), moov no fim
    gopEnd: enc('gop-end.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-x264-params', 'bframes=2:b-pyramid=normal:keyint=240:min-keyint=240:scenecut=0', '-pix_fmt', 'yuv420p']),
    // o mesmo com B e moov no começo
    gopStart: enc('gop-start.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-bf', '3', '-g', '240', '-keyint_min', '240', '-sc_threshold', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']),
    // 25 qps com offsets de 64 bits
    co64: enc('co64.mp4', ['-r', '25', '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-g', '100', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-use_editlist', '1', '-write_tmcd', '0', '-f', 'mp4', '-brand', 'isom']),
    frag: enc('frag.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '240', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov']),
    hevc: enc('hevc.mp4', ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=60:bframes=2', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p']),
    // taxa variável (quadros descartados ao acaso, o primeiro sempre: a faixa começa atrasada), com quadros B
    vfr: enc('vfr.mp4', ['-vf', "select='gt(n\,0)*gt(random(0)\,0.4)'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p']),
    mpeg4: enc('mpeg4.mp4', ['-c:v', 'mpeg4', '-q:v', '8'])
  };
  // co64 de verdade: o mesmo vídeo com um bloco 'free' de 4,1 GB não cabe no teste; troca stco por co64 à mão
  forceCo64(files.co64);

  // servidor de faixas de bytes como o /api/media/file
  const server = http.createServer((req, res) => {
    const f = files[new URL(req.url, 'http://x').searchParams.get('f')];
    const size = fs.statSync(f).size;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200, { 'content-length': size }); return fs.createReadStream(f).pipe(res); }
    const start = +m[1], end = Math.min(size - 1, m[2] ? +m[2] : size - 1);
    res.writeHead(206, { 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}` });
    fs.createReadStream(f, { start, end }).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/?f=`;
  const { openMp4, hevcCodec } = await import(pathToFileURL(path.join(__dirname, '../../web/editor/js/scrub-frames.js')).href);
  // nome do codec HEVC a partir do hvcC: Main nível 3.1 e Main 10 nível 5.1 (os exemplos da especificação)
  const hvcC = (profile, compat, level) => Uint8Array.from([1, profile, ...compat, 0xB0, 0, 0, 0, 0, 0, level]);
  assert.equal(hevcCodec('hvc1', hvcC(1, [0x60, 0, 0, 0], 93)), 'hvc1.1.6.L93.B0');
  assert.equal(hevcCodec('hev1', hvcC(0x22, [0x20, 0, 0, 0], 153)), 'hev1.2.4.H153.B0');
  const report = {};
  try {
    for (const key of ['gopEnd', 'gopStart', 'co64', 'hevc', 'vfr']) {
      const m = await openMp4(base + key);
      const probe = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,pos,size,flags', '-of', 'json', files[key]], { maxBuffer: 64 << 20 })).packets;
      assert.equal(m.count, probe.length, `${key}: número de amostras`);
      assert.match(m.codec, key === 'hevc' ? /^hvc1\.1\.6\.L\d+(\.[0-9A-F]{1,2})*$/ : /^avc1\.[0-9a-f]{6}$/, `${key}: codec`);
      assert.equal(m.codedWidth, 320); assert.equal(m.codedHeight, 180);
      let maxPtsErr = 0;
      for (let i = 0; i < probe.length; i++) {
        assert.equal(m.offsets[i], +probe[i].pos, `${key}: posição da amostra ${i}`);
        assert.equal(m.sizes[i], +probe[i].size, `${key}: tamanho da amostra ${i}`);
        maxPtsErr = Math.max(maxPtsErr, Math.abs(m.pts[i] - +probe[i].pts_time));
      }
      const keys = probe.map((p, i) => (p.flags.includes('K') ? i : -1)).filter(i => i >= 0);
      assert.deepEqual([...m.keys], keys, `${key}: quadros-chave`);
      assert.ok(maxPtsErr < 1e-4, `${key}: pts difere do ffprobe em ${maxPtsErr}`);
      // quadros B: a ordem de apresentação não é a de decodificação
      assert.ok([...m.pts].some((p, i) => i > 0 && p < m.pts[i - 1]), `${key}: sem reordenação (quadros B?)`);
      report[key] = { samples: m.count, keys: keys.length, codec: m.codec, maxPtsErr, firstPts: +m.pts[0].toFixed(4) };
    }
    // o de taxa variável começa depois do zero (edição vazia) e os intervalos entre quadros não são todos iguais
    const vfr = [...(await openMp4(base + 'vfr')).pts].sort((a, b) => a - b);
    assert.ok(vfr[0] > 0.01, `vfr: a faixa devia começar atrasada (primeiro quadro em ${vfr[0]})`);
    assert.ok(new Set(vfr.slice(1).map((p, i) => Math.round((p - vfr[i]) * 1000))).size > 1, 'vfr: intervalos todos iguais');
    await assert.rejects(openMp4(base + 'frag'), /fragmentado|sem moov|incompleta/, 'MP4 fragmentado recusado');
    await assert.rejects(openMp4(base + 'mpeg4'), /codec mp4v/, 'codec fora da lista recusado');
    report.refused = ['frag', 'mpeg4'];
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ ok: true, ...report }));
}

/** Reescreve stco (32 bits) como co64 no lugar: mesmo arquivo, offsets de 64 bits (testa a leitura do co64). */
function forceCo64(file) {
  const buf = fs.readFileSync(file);
  const at = buf.indexOf(Buffer.from('stco'));
  assert.ok(at > 4, 'stco no arquivo de teste');
  const start = at - 4, size = buf.readUInt32BE(start), n = buf.readUInt32BE(at + 8);
  const co64 = Buffer.alloc(16 + n * 8);
  co64.writeUInt32BE(16 + n * 8, 0); co64.write('co64', 4); co64.writeUInt32BE(0, 8); co64.writeUInt32BE(n, 12);
  const grow = co64.length - size;
  // o moov vem antes do mdat (+faststart): os dados andam `grow` bytes para a frente
  for (let i = 0; i < n; i++) co64.writeBigUInt64BE(BigInt(buf.readUInt32BE(at + 12 + i * 4) + grow), 16 + i * 8);
  const out = Buffer.concat([buf.subarray(0, start), co64, buf.subarray(start + size)]);
  // tamanhos das caixas que contêm o stco (moov > trak > mdia > minf > stbl)
  for (const type of ['stbl', 'minf', 'mdia', 'trak', 'moov']) {
    let p = out.lastIndexOf(Buffer.from(type), start);
    while (p > 0 && out.readUInt32BE(p - 4) + p - 4 < start) p = out.lastIndexOf(Buffer.from(type), p - 1);
    assert.ok(p > 0, `caixa ${type}`);
    out.writeUInt32BE(out.readUInt32BE(p - 4) + grow, p - 4);
  }
  fs.writeFileSync(file, out);
}

main().catch(err => { console.error(err); process.exit(1); });
