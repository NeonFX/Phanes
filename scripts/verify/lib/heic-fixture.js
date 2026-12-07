'use strict';
/**
 * HEIC de teste montado como o do iPhone: a foto é uma grade de ladrilhos HEVC de 512 px (item 'grid' que aponta
 * itens 'hvc1' escondidos), a saída da grade é menor que os ladrilhos somados (corta à direita e embaixo) e o giro
 * vem no 'irot'. O FFmpeg não grava HEIF, então os ladrilhos saem do libx265 (todos IDR, mesmos VPS/SPS/PPS) e o
 * ISOBMFF é escrito aqui. Sem download e sem foto de ninguém.
 *
 * makeHeic(ffmpeg, out, { width, height, irot }) grava `out` e devolve o filtro lavfi do quadro inteiro (a grade
 * antes do corte), para comparar com o que a importação produz.
 */
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const TILE = 512;

function makeHeic(ffmpeg, out, { width = 1000, height = 700, irot = null } = {}) {
  const cols = Math.ceil(width / TILE), rows = Math.ceil(height / TILE);
  const source = `testsrc2=s=${cols * TILE}x${rows * TILE}:r=1:d=1,format=yuv420p,` +
    `drawbox=x=0:y=0:w=${width}:h=8:c=red:t=fill,drawbox=x=0:y=${height - 8}:w=${width}:h=8:c=blue:t=fill`;
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', source,
    '-vf', `untile=${cols}x${rows},setpts=N/25/TB`, '-fps_mode', 'passthrough',
    '-c:v', 'libx265', '-x265-params', 'keyint=1:min-keyint=1:log-level=error:info=0', '-preset', 'fast', '-crf', '18', '-f', 'hevc', '-'],
  { maxBuffer: 1 << 28, windowsHide: true });
  if (r.status !== 0) throw new Error(`libx265: ${r.stderr}`);
  const annexB = r.stdout;

  // NALs separados pelos start codes
  const nals = [];
  let i = 0, start = -1;
  while (i + 2 < annexB.length) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      if (start >= 0) nals.push(annexB.subarray(start, annexB[i - 1] === 0 ? i - 1 : i));
      start = i + 3; i += 3;
    } else i++;
  }
  if (start >= 0) nals.push(annexB.subarray(start));
  const typeOf = n => (n[0] >> 1) & 0x3f;
  const vps = nals.find(n => typeOf(n) === 32), sps = nals.find(n => typeOf(n) === 33), pps = nals.find(n => typeOf(n) === 34);
  const frames = [];
  for (const n of nals) {
    if (typeOf(n) > 21) continue;
    if (n[2] & 0x80) frames.push([]); // first_slice_segment_in_pic_flag: começa um ladrilho
    frames[frames.length - 1].push(n);
  }
  if (frames.length !== cols * rows) throw new Error(`ladrilhos: ${frames.length} quadros para ${cols * rows}`);

  // profile_tier_level do SPS (sem os bytes de prevenção) para o hvcC
  const rbsp = [];
  for (let k = 2, z = 0; k < sps.length; k++) {
    if (z >= 2 && sps[k] === 3) { z = 0; continue; }
    rbsp.push(sps[k]); z = sps[k] === 0 ? z + 1 : 0;
  }
  const ptl = Buffer.from(rbsp.slice(1, 13));

  const u8 = v => Buffer.from([v & 255]);
  const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; };
  const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
  const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]); };
  const full = (type, version, flags, ...parts) => box(type, Buffer.from([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...parts);
  const nalArray = (t, n) => Buffer.concat([u8(0x80 | t), u16(1), u16(n.length), n]);
  const hvcC = box('hvcC', u8(1), ptl, u16(0xf000), u8(0xfc), u8(0xfd), u8(0xf8), u8(0xf8), u16(0), u8(0x03), u8(3),
    nalArray(32, vps), nalArray(33, sps), nalArray(34, pps));

  const tiles = frames.map(f => Buffer.concat(f.map(n => Buffer.concat([u32(n.length), n]))));
  const grid = Buffer.concat([u8(0), u8(0), u8(rows - 1), u8(cols - 1), u16(width), u16(height)]);
  const GRID = 1, ids = tiles.map((_, k) => k + 2);
  const items = [[GRID, grid], ...ids.map((id, k) => [id, tiles[k]])];
  const ftyp = box('ftyp', Buffer.from('heic', 'latin1'), u32(0), Buffer.from('mif1heic', 'latin1'));
  const meta = offsets => {
    const infe = (id, type, hidden) => full('infe', 2, hidden ? 1 : 0, u16(id), u16(0), Buffer.from(type, 'latin1'), u8(0));
    const props = [hvcC, full('ispe', 0, 0, u32(TILE), u32(TILE)), full('ispe', 0, 0, u32(width), u32(height))];
    const gridProps = [3];
    if (irot != null) { props.push(box('irot', u8(irot & 3))); gridProps.push(4 | 0x80); }
    return full('meta', 0, 0,
      full('hdlr', 0, 0, u32(0), Buffer.from('pict', 'latin1'), u32(0), u32(0), u32(0), u8(0)),
      full('pitm', 0, 0, u16(GRID)),
      full('iloc', 0, 0, u8(0x44), u8(0), u16(items.length), ...items.map(([id, data], k) => Buffer.concat([u16(id), u16(0), u16(1), u32(offsets[k]), u32(data.length)]))),
      full('iinf', 0, 0, u16(items.length), infe(GRID, 'grid', false), ...ids.map(id => infe(id, 'hvc1', true))),
      full('iref', 0, 0, box('dimg', u16(GRID), u16(ids.length), ...ids.map(u16))),
      box('iprp', box('ipco', ...props), full('ipma', 0, 0, u32(items.length),
        Buffer.concat([u16(GRID), u8(gridProps.length), ...gridProps.map(u8)]),
        ...ids.map(id => Buffer.concat([u16(id), u8(2), u8(0x81), u8(2)])))));
  };
  // o tamanho do meta não depende dos deslocamentos (4 bytes cada): mede com zeros e escreve com os de verdade
  let pos = ftyp.length + meta(items.map(() => 0)).length + 8;
  const offsets = items.map(([, data]) => { const o = pos; pos += data.length; return o; });
  fs.writeFileSync(out, Buffer.concat([ftyp, meta(offsets), box('mdat', ...items.map(([, d]) => d))]));
  return source;
}

module.exports = { makeHeic };
