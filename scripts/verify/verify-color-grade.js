#!/usr/bin/env node
'use strict';
/**
 * Cor por LUT e igualar cor (src/engine/color-lut.js, src/core/color/color-grade.js, MCP color_grade).
 * Confere que: o .cube lê e grava (3D, 1D, domínio próprio) e recusa arquivo quebrado; a biblioteca e o projeto
 * guardam a LUT (nome igual com conteúdo diferente ganha sufixo); a exportação (lut3d trilinear no decodificador do
 * FFmpeg) sai igual à tabela trilinear (a mesma do preview), em vídeo e em imagem, com intensidade; igualar cor
 * aproxima o plano da referência; e a LUT vai junto na duplicação e no pacote do projeto.
 * Projeto sintético; storage temporário; codificador CPU.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-color-grade-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fx = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const comp = require(path.join(ROOT, 'src/engine/compositor'));
const L = require(path.join(ROOT, 'src/engine/color-lut'));
const cg = require(path.join(ROOT, 'src/core/color/color-grade'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const { projectPackageService: packages } = require(path.join(ROOT, 'src/core/project/project-package-service'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const C = require('@napi-rs/canvas');

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };
const W = 320, H = 180;
const tool = (args) => executeMcpTool('color_grade', args, { clientName: 'teste', transport: 'test', scopes: ['read', 'edit'] });

/** Um look criativo de teste: teal & orange com curva em S (não é identidade em nenhum canal). */
function lookCube(n = 17) {
  const lut = L.identity(n), d = lut.data;
  for (let i = 0; i < d.length; i += 3) {
    const r = d[i], g = d[i + 1], b = d[i + 2], y = 0.3 * r + 0.59 * g + 0.11 * b;
    const s = v => v < 0.5 ? 2 * v * v : 1 - 2 * (1 - v) ** 2;
    // sombras azuladas, altas quentes, pretos levantados e brancos baixados (muda também as cores saturadas)
    d[i] = 0.06 + 0.86 * s(r * 0.9 + y * 0.1); d[i + 1] = 0.04 + 0.9 * s(g * 0.96); d[i + 2] = 0.12 + 0.74 * s(b * 0.85 + (1 - y) * 0.12);
  }
  return L.serializeCube(lut, 'Teste teal orange');
}

async function compose(pid, tl, t) {
  const src = new fx.FrameSource(pid, tl, { width: W, height: H, fps: 30, prefetch: false, region: false });
  const cv = C.createCanvas(W, H), ctx = cv.getContext('2d');
  const scratch = {};
  const env = { width: W, height: H, getFrame: (c, s, l) => src.getFrame(c, s, l), createCanvas: (w, h) => C.createCanvas(w, h), scratch: (n, w = W, h = H) => scratch[n + w + 'x' + h] || (scratch[n + w + 'x' + h] = C.createCanvas(w, h)), smoothing: 'high' };
  try {
    await src.prepare(comp.collectLayers(tl, t), t);
    comp.renderFrame(ctx, tl, t, env);
    return Buffer.from(ctx.getImageData(0, 0, W, H).data);
  } finally { src.close(); }
}
const maeRGB = (a, b) => { let s = 0, n = 0; for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { s += Math.abs(a[i + k] - b[i + k]); n++; } return s / n; };

(async () => {
  try {
    await check('.cube: lê e grava 3D, converte 1D e domínio próprio, recusa arquivo quebrado', async () => {
      const t = lookCube(17), a = L.parseCube(t);
      assert.equal(a.size, 17); assert.equal(a.title, 'Teste teal orange');
      const b = L.parseCube(L.serializeCube(a));
      for (let i = 0; i < a.data.length; i++) assert.ok(Math.abs(a.data[i] - b.data[i]) < 1e-5);
      const one = L.parseCube('LUT_1D_SIZE 3\n0 0 0\n0.25 0.5 0.75\n1 1 1\n');
      const o = [0, 0, 0]; L.sample(one, 0.5, 0.5, 0.5, o);
      assert.deepEqual(o.map(v => +v.toFixed(3)), [0.25, 0.5, 0.75]);
      const dom = L.parseCube('LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2\n0 0 0\n2 0 0\n0 2 0\n2 2 0\n0 0 2\n2 0 2\n0 2 2\n2 2 2\n');
      L.sample(dom, 1, 1, 1, o); // entrada 1 no domínio 0..2 = meio da tabela = 1
      assert.ok(Math.abs(o[0] - 1) < 1e-6, `domínio: ${o}`);
      assert.throws(() => L.parseCube('LUT_3D_SIZE 4\n0 0 0\n'), /declara/);
      assert.throws(() => L.parseCube('olá'), /Linha inválida|sem LUT/);
      // intensidade assada = mistura exata do quadro original com o graduado
      const half = L.bake(a, 0.5), p = [0, 0, 0], q = [0, 0, 0];
      L.sample(a, 0.3, 0.6, 0.2, p); L.sample(half, 0.3, 0.6, 0.2, q);
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(q[c] - ([0.3, 0.6, 0.2][c] + p[c]) / 2) < 1e-6);
    });

    // cena com saturação de câmera (o testsrc2 puro mora na borda da gama, onde nenhuma correção de cor tem folga)
    ff(['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30:d=3,hue=s=0.4,eq=contrast=0.92`, '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', path.join(OUT, 'neutro.mp4')]);
    // mesma cena, uma "câmera" fria e lavada e outra quente e contrastada
    ff(['-i', path.join(OUT, 'neutro.mp4'), '-vf', 'colorbalance=rs=-0.12:bs=0.14:rm=-0.1:bm=0.12,eq=contrast=0.75:brightness=0.06', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', path.join(OUT, 'fria.mp4')]);
    ff(['-i', path.join(OUT, 'neutro.mp4'), '-vf', 'colorbalance=rs=0.1:bs=-0.12:rm=0.08:bm=-0.1,eq=contrast=1.15', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', path.join(OUT, 'quente.mp4')]);
    ff(['-i', path.join(OUT, 'neutro.mp4'), '-frames:v', '1', path.join(OUT, 'foto.png')]);
    fs.writeFileSync(path.join(OUT, 'Teal Orange.cube'), lookCube(17));
    const p = storage.createProject({ title: 'QA cor', format: '16:9', resolution: '720p', fps: 30 }), pid = p.id;
    for (const f of ['neutro.mp4', 'fria.mp4', 'quente.mp4', 'foto.png']) await media.importLocalMedia(pid, path.join(OUT, f), { targetName: f });
    te.applyOperations(pid, [
      { type: 'setSettings', width: W, height: H },
      { type: 'addMedia', clipId: 'v', mediaName: 'neutro.mp4', trackId: 'v1', start: 0, duration: 2 },
      { type: 'addMedia', clipId: 'img', mediaName: 'foto.png', trackId: 'v1', start: 2, duration: 1 },
      { type: 'addMedia', clipId: 'fria', mediaName: 'fria.mp4', trackId: 'v1', start: 3, duration: 2 },
      { type: 'addMedia', clipId: 'quente', mediaName: 'quente.mp4', trackId: 'v1', start: 5, duration: 2 }
    ], { client: 'teste' });

    await check('biblioteca e projeto: import, nome repetido com outro conteúdo ganha sufixo, lista quem usa', async () => {
      const a = await tool({ action: 'import', file: path.join(OUT, 'Teal Orange.cube'), projectId: pid });
      assert.equal(a.name, 'Teal Orange.cube'); assert.equal(a.size, 17);
      const again = await tool({ action: 'import', file: path.join(OUT, 'Teal Orange.cube') });
      assert.equal(again.name, 'Teal Orange.cube', 'mesmo conteúdo reaproveita');
      const other = await tool({ action: 'import', text: L.serializeCube(L.identity(5), 'id'), name: 'Teal Orange.cube' });
      assert.equal(other.name, 'Teal Orange (2).cube');
      await assert.rejects(() => tool({ action: 'import', text: 'LUT_3D_SIZE 3\n1 2\n', name: 'ruim.cube' }), /inválido/);
      await assert.rejects(() => tool({ action: 'apply', projectId: pid, clipIds: ['v'], name: '../fora.cube' }), /inválido/);
      await tool({ action: 'apply', projectId: pid, clipIds: ['v', 'img'], name: 'Teal Orange.cube', intensity: 0.8 });
      const list = (await tool({ action: 'luts', projectId: pid })).luts;
      const used = list.find(x => x.name === 'Teal Orange.cube');
      assert.equal(used.scope, 'both');
      assert.deepEqual(used.usedBy.map(u => u.clipId).sort(), ['img', 'v']);
      assert.ok(list.some(x => x.name === 'Teal Orange (2).cube' && x.scope === 'library'));
      await assert.rejects(() => tool({ action: 'delete', projectId: pid, name: 'Teal Orange.cube' }), /em uso/);
    });

    await check('exportação = tabela do preview: lut3d no vídeo e na imagem, com intensidade', async () => {
      const tl = te.getTimeline(pid);
      const plain = JSON.parse(JSON.stringify(tl)); for (const c of plain.clips) if (c.color) delete c.color.lut;
      const lut = L.bake(cg.read(pid, 'Teal Orange.cube'), 0.8);
      for (const t of [1.0, 2.5]) {
        const graded = await compose(pid, tl, t), raw = await compose(pid, plain, t);
        const expect = Buffer.from(raw); L.applyToRGBA(expect, lut);
        const e = maeRGB(graded, expect), moved = maeRGB(raw, expect);
        assert.ok(moved > 6, `a LUT muda o quadro (${moved.toFixed(2)})`);
        assert.ok(e < 1.6, `t=${t}: exportação × tabela trilinear ${e.toFixed(2)} (níveis de 0–255)`);
      }
      // e o arquivo exportado leva a cor (sem cair no caminho sem LUT)
      const out = path.join(storage.projectPaths(pid).exports, 'cor.mp4'); fs.mkdirSync(path.dirname(out), { recursive: true });
      await fx.exportTimelineToFile(pid, tl, out, { width: W, height: H, quality: 'high', encoder: 'libx264', includeAudio: false, range: { start: 0.5, end: 1.5 } });
      assert.ok(fs.statSync(out).size > 1000);
    });

    await check('medida e igualar cor: a LUT gerada aproxima o plano da referência', async () => {
      // a leitura em lote (um FFmpeg para todos os instantes) devolve os mesmos quadros que um por um
      const file = media.resolveMediaFile(pid, 'fria.mp4'), ts = [0.3, 0.9, 1.6];
      const many = await cg._grabMany(file, ts);
      assert.equal(many.length, 3);
      for (let i = 0; i < ts.length; i++) assert.ok(many[i].equals(await cg._grab(file, ts[i])), `quadro ${i} do lote`);
      const m = await tool({ action: 'measure', projectId: pid, clipId: 'fria' });
      assert.ok(m.stats.L.length === 9 && m.stats.frames === 5);
      const r = await tool({ action: 'match', projectId: pid, clipIds: ['fria'], reference: { clipId: 'quente', at: 6 } });
      const res = r.results[0];
      assert.match(res.lut, /^match-quente-fria\.cube$/);
      assert.ok(res.after < res.before * 0.45, `distância de look: ${res.before} → ${res.after}`);
      const tl = te.getTimeline(pid);
      assert.deepEqual(tl.clips.find(c => c.id === 'fria').color.lut, { name: res.lut, intensity: 1 });
      // o quadro exportado do plano igualado fica perto do da referência (mesma cena, câmeras diferentes)
      const a = await compose(pid, tl, 4), ref = await compose(pid, tl, 6);
      const plain = JSON.parse(JSON.stringify(tl)); delete plain.clips.find(c => c.id === 'fria').color.lut;
      const before = await compose(pid, plain, 4);
      assert.ok(maeRGB(a, ref) < maeRGB(before, ref) * 0.6, `quadro: ${maeRGB(before, ref).toFixed(1)} → ${maeRGB(a, ref).toFixed(1)}`);
      // sem aplicar: só calcula
      const dry = await tool({ action: 'match', projectId: pid, clipIds: ['v'], reference: { clipId: 'quente' }, apply: false, name: 'só-calculo' });
      assert.equal(dry.applied, false);
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'v').color.lut.name, 'Teal Orange.cube');
    });

    await check('portabilidade: a LUT vai junto na duplicação e no pacote do projeto', async () => {
      const dup = storage.duplicateProject(pid, { title: 'QA cor cópia' });
      assert.ok(fs.existsSync(path.join(storage.projectPaths(dup.id).base, 'luts', 'Teal Orange.cube')));
      const zip = path.join(OUT, 'cor.zip');
      packages.exportProjectPackage(pid, { outputPath: zip, mode: 'full' });
      const imported = packages.importProjectPackage(zip, { conflictPolicy: 'new_project', customTitle: 'QA cor importado' }).project;
      const dir = path.join(storage.projectPaths(imported.id).base, 'luts');
      assert.ok(fs.existsSync(path.join(dir, 'Teal Orange.cube')), 'LUT aplicada no pacote');
      assert.ok(fs.readdirSync(dir).some(f => /^match-quente-fria\.cube$/.test(f)), 'LUT de igualar no pacote');
      assert.ok(!fs.existsSync(path.join(dir, '.baked')), 'derivados assados não viajam');
    });

    await check('remover: tira dos clipes e só então apaga do projeto', async () => {
      await tool({ action: 'remove', projectId: pid, clipIds: ['v', 'img'] });
      assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'v').color.lut, undefined);
      const r = await tool({ action: 'delete', projectId: pid, name: 'Teal Orange.cube' });
      assert.deepEqual(r.removed, ['project']);
    });

    await check('looks iniciais: originais na biblioteca, uma vez só, sem sobrescrever', async () => {
      const { STARTER_LOOKS, ensureStarterLooks } = require(path.join(ROOT, 'src/core/color/starter-looks'));
      const list = (await tool({ action: 'luts' })).luts;
      for (const s of STARTER_LOOKS) {
        const e = list.find(x => x.name === s.name);
        assert.ok(e && e.scope === 'library' && !e.error && e.size === 25, `look ${s.name}`);
      }
      const libDir = path.join(process.env.CREATIVE_STUDIO_STORAGE, 'luts');
      const read = n => L.parseCube(fs.readFileSync(path.join(libDir, n), 'utf8'));
      // P&B: neutro em qualquer cor; os demais mexem no quadro sem estourar o domínio
      const bw = read('Phanes - PB contraste.cube'), px = [0, 0, 0];
      L.sample(bw, 0.9, 0.2, 0.4, px);
      assert.ok(Math.abs(px[0] - px[1]) < 0.02 && Math.abs(px[1] - px[2]) < 0.02, 'P&B sem cor');
      const warm = read('Phanes - Quente suave.cube');
      L.sample(warm, 0.8, 0.8, 0.8, px);
      assert.ok(px[0] > px[2] + 0.02, 'quente puxa luzes para o vermelho');
      for (const s of STARTER_LOOKS) assert.ok(read(s.name).data.every(v => v >= 0 && v <= 1));
      // apagado pelo usuário não volta; arquivo de mesmo nome do usuário não é tocado
      await tool({ action: 'delete', name: 'Phanes - Vivo limpo.cube', library: true });
      assert.deepEqual(ensureStarterLooks(libDir), []);
      assert.ok(!fs.existsSync(path.join(libDir, 'Phanes - Vivo limpo.cube')));
      const fresh = fs.mkdtempSync(path.join(OUT, 'lib-'));
      fs.writeFileSync(path.join(fresh, 'Phanes - Noite fria.cube'), L.serializeCube(L.identity(3), 'meu'));
      const written = ensureStarterLooks(fresh);
      assert.equal(written.length, STARTER_LOOKS.length - 1);
      assert.equal(L.parseCube(fs.readFileSync(path.join(fresh, 'Phanes - Noite fria.cube'), 'utf8')).size, 3);
    });

    console.log(`\nCor por LUT: ${passed} verificações ok.`);
  } finally {
    fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(err => { console.error(err); process.exit(1); });
