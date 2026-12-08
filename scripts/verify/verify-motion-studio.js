#!/usr/bin/env node
'use strict';
/**
 * Motion Studio (cenas motion editáveis na timeline): verificação rápida, sem navegador.
 *
 *   node scripts/verify/verify-motion-studio.js                       # núcleo + MCP + render (~10 s)
 *   node scripts/verify/verify-motion-studio.js --parity <pasta-prova> # + preview real (Edge) × MP4 exportado
 *
 * Núcleo: todos os componentes constroem e avaliam de forma determinística; layout em coluna e quebra
 * equilibrada; summarize mostra parâmetros; soundCues. MCP (motion_scene, armazenamento isolado):
 * create/inspect/edit/dryRun/undo/redo/look, tempos locais por cena, erro de nó, escopo read negado.
 * Render: bloom com alfa correto, motion blur só quando há deslocamento, passes de profundidade.
 * Paridade (opcional): abre o projeto da prova no editor real e compara o canvas do preview com os
 * quadros do MP4 exportado (SSIM) nos instantes das cenas motion.
 */
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const assert = require('node:assert/strict');
const ROOT = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
const parityDir = argv.includes('--parity') ? path.resolve(ROOT, argv[argv.indexOf('--parity') + 1]) : null;
const TMP = makeTempDir('phanes-motion-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(TMP, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(TMP, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(TMP, 'no-legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';

const G = require('../../src/engine/motion-graph');
const MC = require('../../src/engine/motion-components');
const C = require('../../src/engine/compositor');
const lib = require('@napi-rs/canvas');
require('../../src/core/fonts').registerBundledFonts(lib);

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try { const info = await fn(); results.push({ name, ok: true, ms: Date.now() - t0, info }); console.log(`OK   ${name}${info ? ` — ${info}` : ''}`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log(`FAIL ${name} — ${e.stack || e.message}`); }
}
const W = 1920, H = 1080;
const measure = require('../../src/engine/motion-render').measurer(lib.createCanvas(8, 8).getContext('2d'));
const opts = () => ({ measure });
const digest = v => require('node:crypto').createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 12);

function renderTl(clips, t, w = W, h = H) {
  const tl = { settings: { width: W, height: H, fps: 30 }, duration: 5, tracks: [{ id: 'v1', type: 'video', index: 0 }], clips };
  const cv = lib.createCanvas(w, h), ctx = cv.getContext('2d');
  C.renderFrame(ctx, tl, t, { width: w, height: h, createCanvas: (a, b) => lib.createCanvas(a, b), getFrame: () => null });
  return ctx;
}
const motionClip = (graph, extra = {}) => ({ id: 'm', trackId: 'v1', type: 'motion', graph: G.normalizeGraph(graph), start: 0, duration: 5, inPoint: 0, speed: 1, transform: { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1 }, ...extra });

(async () => {
  /* ------------------------------------------------------------------ núcleo */
  await check('componentes constroem e avaliam (determinístico)', () => {
    const ids = Object.keys(MC.COMPONENTS);
    assert.ok(ids.length >= 6 && ids.length <= 12, `catálogo enxuto: ${ids.length}`);
    for (const id of ids) {
      const b = MC.build(id, {}, { W, H, at: 0, duration: MC.COMPONENTS[id].duration });
      const g = G.normalizeGraph({ nodes: b.nodes, params: b.params });
      for (const t of [0, 0.5, 1.5, 3]) {
        const a = G.evaluate(g, t, W, H, opts()), c = G.evaluate(g, t, W, H, opts());
        assert.equal(digest(a), digest(c), `${id} @${t} não determinístico`);
      }
    }
    return `${ids.length} componentes × 4 instantes`;
  });

  await check('quebra equilibrada (sem viúva) e greedy opcional', () => {
    const ctx = lib.createCanvas(8, 8).getContext('2d');
    const P = { text: 'A cidade acorda antes de você', size: 120, weight: 800, maxWidth: 1400 };
    const bal = G.layoutText(ctx, P), gr = G.layoutText(ctx, { ...P, wrap: 'greedy' });
    assert.equal(bal.lines.length, gr.lines.length, 'mesmo número de linhas');
    const ratio = L => Math.min(...L.lines.map(l => l.width)) / Math.max(...L.lines.map(l => l.width));
    assert.ok(ratio(bal) > ratio(gr) && ratio(bal) > 0.6, `equilíbrio ${ratio(bal).toFixed(2)} vs greedy ${ratio(gr).toFixed(2)}`);
    return `linhas ${bal.lines.length}, equilíbrio ${ratio(bal).toFixed(2)} (greedy ${ratio(gr).toFixed(2)})`;
  });

  await check('layout em coluna empilha sem sobrepor', () => {
    const g = G.normalizeGraph({ nodes: [{ id: 'col', type: 'group', x: 960, y: 540, layout: { type: 'column', gap: 20, justify: 'center' }, children: [
      { id: 'a', type: 'text', text: 'Título longo que quebra em duas linhas', size: 110, maxWidth: 900 },
      { id: 'b', type: 'text', text: 'LEGENDA', size: 30 }] }] });
    const boxes = G.worldBoxes(g, 1, W, H, opts()).boxes;
    const bb = id => { const b = boxes.find(x => x.id === id).bbox; return [b.x, b.y, b.w, b.h]; }, A = bb('a'), B = bb('b');
    assert.ok(A[1] + A[3] <= B[1] + 0.5, `a termina em ${A[1] + A[3]}, b começa em ${B[1]}`);
    const mid = (A[1] + B[1] + B[3]) / 2;
    assert.ok(Math.abs(mid - 540) < 2, `coluna centrada (${mid.toFixed(1)})`);
    return `gap ${(B[1] - A[1] - A[3]).toFixed(1)} px, centro ${mid.toFixed(1)}`;
  });

  await check('layout em linha mede grupos sem w/h (pose de repouso)', () => {
    const card = i => ({ id: `c${i}`, type: 'group', children: [{ id: `r${i}`, type: 'rect', w: 300, h: 200, x: i === 2 ? 50 : 0 },
      { id: `t${i}`, type: 'text', text: `Passo ${i}`, y: 140, size: 40, anim: [{ type: 'enter', at: 0, duration: 1, from: { scale: 0.5, y: 60 } }] }] });
    const g = G.normalizeGraph({ nodes: [{ id: 'row', type: 'group', x: 960, y: 540, layout: { type: 'row', gap: 40, justify: 'center' }, children: [card(1), card(2), card(3)] }] });
    const xs = t => G.worldBoxes(g, t, W, H, opts()).boxes.filter(b => /^r\d/.test(b.id)).map(b => b.bbox.x);
    const a = xs(0.2), b = xs(2);
    assert.deepEqual(a, b, 'entrada animada não move o layout');
    assert.deepEqual(a.map((x, i) => i ? x - a[i - 1] : 0).slice(1), [340, 340], `passo ${a}`);
    assert.ok(Math.abs((a[0] + a[2] + 300) / 2 - 960) < 1, `centrado ${a}`);
    return `x ${a.join(', ')}`;
  });

  await check('op anim: add/set/remove sem perda silenciosa', () => {
    const g = G.normalizeGraph({ nodes: [{ id: 'a', type: 'rect', w: 10, h: 10, anim: [{ type: 'exit', at: 2, duration: 0.4, to: { opacity: 0 } }] }] });
    const run = ops => { const r = G.applyOps(g, ops); return (r.graph || g).nodes[0].anim?.map(x => x.type) || []; };
    assert.deepEqual(run([{ op: 'anim', id: 'a', add: { type: 'enter', at: 0, duration: 0.5, from: { opacity: 0 } } }]), ['exit', 'enter']);
    assert.deepEqual(run([{ op: 'anim', id: 'a', remove: 'exit' }]), ['enter']);
    assert.throws(() => G.applyOps(g, [{ op: 'anim', id: 'a' }]), /anim/);
    assert.throws(() => G.applyOps(g, [{ op: 'anim', id: 'a', add: { type: 'bogus' } }]), /anim/);
    return 'add, remove por tipo, erros explícitos';
  });

  await check('summarize mostra texto ligado a parâmetro e soundCues', () => {
    const b = MC.build('stat-counter', { label: 'depois da meia-noite' }, { W, H, at: 0, duration: 4 });
    const g = G.normalizeGraph({ nodes: b.nodes, params: b.params });
    const s = G.summarize(g).join('\n');
    assert.ok(s.includes('{{label}}') && s.includes('depois da meia-noite') && !s.includes('[object Object]'), s);
    const cues = G.soundCues(g, 4);
    assert.ok(cues.some(c => c.kind === 'counter-end') && cues.some(c => c.kind === 'reveal'), JSON.stringify(cues));
    return cues.map(c => `${c.kind}@${c.t}`).join(' ');
  });

  /* ------------------------------------------------------------------ MCP */
  const core = require('../../src/core');
  const { executeMcpTool } = require('../../src/mcp/tools');
  const ctx = { clientName: 'verify-motion-studio', transport: 'test', scopes: ['read', 'edit', 'render'] };
  const call = args => executeMcpTool('motion_scene', args, ctx);
  const p = await core.storage.createProject({ name: 'verify motion studio' });
  const pid = p.id || p.projectId;

  let clipId;
  await check('motion_scene: create + inspect sem problemas nos componentes', async () => {
    const a = await call({ projectId: pid, action: 'create', component: 'kinetic-headline', params: { kicker: 'CAPÍTULO 03', title: 'A cidade acorda antes de você' }, start: 0, duration: 4 });
    const b = await call({ projectId: pid, action: 'create', component: 'stat-counter', params: { label: 'acordados depois da meia-noite', value: 2.4, decimals: 1, suffix: ' mi' }, start: 4, duration: 3.2 });
    clipId = a.clipId;
    const ins = await call({ projectId: pid, action: 'inspect' });
    const warn = ins.clips.flatMap(c => c.issues.filter(i => i.severity === 'warning').map(i => `${c.label}:${i.code}`));
    assert.deepEqual(warn, [], warn.join(', '));
    return `${a.clipId}, ${b.clipId}; ${ins.clips.length} cenas sem avisos`;
  });

  await check('motion_scene: edit, dryRun, undo, redo', async () => {
    const dry = await call({ projectId: pid, action: 'edit', clipId, dryRun: true, ops: [{ op: 'add', nodes: [{ id: 'tag', type: 'text', text: 'novo', x: 960, y: 980, size: 40 }] }] });
    let g = await call({ projectId: pid, action: 'get', clipId });
    assert.ok(!g.tree.some(l => l.includes('tag ')), 'dryRun não grava');
    const ed = await call({ projectId: pid, action: 'edit', clipId, ops: [{ op: 'add', nodes: [{ id: 'tag', type: 'text', text: 'novo', x: 960, y: 980, size: 40 }] }] });
    g = await call({ projectId: pid, action: 'get', clipId });
    assert.ok(g.tree.some(l => l.includes('tag ')), 'edit grava');
    await call({ projectId: pid, action: 'undo' });
    g = await call({ projectId: pid, action: 'get', clipId });
    assert.ok(!g.tree.some(l => l.includes('tag ')), 'undo remove');
    await call({ projectId: pid, action: 'redo' });
    g = await call({ projectId: pid, action: 'get', clipId });
    assert.ok(g.tree.some(l => l.includes('tag ')), 'redo devolve');
    return `${ed.revision}; dryRun ${dry.dryRun !== false ? 'ok' : '?'}`;
  });

  await check('motion_scene: look com tempos locais por cena', async () => {
    const r = await call({ projectId: pid, action: 'look', times: [0.5, 3.6] });
    // 3.6 cabe na manchete (4 s) e no contador (3.2 s não): o contador usa só 0.5
    const byClip = Object.fromEntries(r.clips.map(c => [c.clipId, c.times]));
    assert.deepEqual(byClip[clipId], [0.5, 3.6]);
    assert.ok(Object.values(byClip).some(t => t.length === 1 && t[0] === 0.5), JSON.stringify(byClip));
    assert.ok(r._images?.length === 1 && r.frames.every(f => /@\d/.test(f)), r.frames.join(' | '));
    return r.frames.join(' | ');
  });

  await check('motion_scene: erros claros e escopo read negado', async () => {
    await assert.rejects(() => call({ projectId: pid, action: 'edit', clipId, ops: [{ op: 'update', id: 'nao-existe', props: { x: 1 } }] }));
    await assert.rejects(() => executeMcpTool('motion_scene', { projectId: pid, action: 'create', component: 'lower-third' }, { ...ctx, scopes: ['read'] }));
    const caps = await call({ action: 'capabilities' });
    assert.ok(caps.nodeTypes.includes('text') && caps.components.length >= 6);
    return `${caps.nodeTypes.length} tipos de nó`;
  });

  /* ------------------------------------------------------------------ render */
  await check('gradiente linear preenche os dois eixos até as bordas do retângulo', () => {
    const shape = (angle) => ({ id: 'gradiente', type: 'rect', x: W / 2, y: H / 2, w: 960, h: 400,
      fill: { type: 'linear', angle, stops: [[0, '#ffffff'], [1, '#000000']] } });
    const vertical = renderTl([motionClip({ nodes: [shape(180)] })], 1);
    const horizontal = renderTl([motionClip({ nodes: [shape(90)] })], 1);
    const red = (ctx, x, y) => ctx.getImageData(x, y, 1, 1).data[0];
    assert.ok(red(vertical, 960, 345) > 245 && red(vertical, 960, 735) < 10);
    assert.ok(red(horizontal, 485, 540) > 245 && red(horizontal, 1435, 540) < 10);
  });

  await check('bloom: halo fora da forma, alfa correto sobre o fundo', () => {
    const base = { nodes: [{ id: 'orb', type: 'ellipse', x: 960, y: 540, w: 200, h: 200, fill: '#ffd28a' }] };
    const fx = { nodes: [{ ...base.nodes[0], effects: [{ type: 'bloom', amount: 80 }] }] };
    const px = c => c.getImageData(960 + 125, 540, 1, 1).data; // 25 px fora da borda do disco (raio 100)
    const a = px(renderTl([motionClip(base)], 1)), b = px(renderTl([motionClip(fx)], 1));
    assert.ok(b[0] > a[0] + 8, `halo ${a[0]} → ${b[0]}`);
    const far = renderTl([motionClip(fx)], 1).getImageData(20, 20, 1, 1).data;
    assert.ok(far[0] < 6, `longe continua escuro (${far[0]})`);
    return `R ${a[0]} → ${b[0]} junto à borda; canto ${far[0]}`;
  });

  await check('motion blur: só amostra quando há deslocamento', () => {
    const graph = { nodes: [{ id: 'bar', type: 'rect', x: 960, y: 540, w: 80, h: 400, fill: '#ffffff', keyframes: { x: [{ t: 0, v: 300, e: 'linear' }, { t: 2, v: 1620 }] } }] };
    const soft = c => { const row = c.getImageData(0, 540, W, 1).data; let n = 0; for (let i = 0; i < W; i++) { const v = row[i * 4]; if (v > 20 && v < 235) n++; } return n; };
    const plain = renderTl([motionClip(graph)], 1), blur = renderTl([motionClip(graph, { motionBlur: { shutter: 180, samples: 16 } })], 1);
    assert.ok(soft(blur) > soft(plain) + 6, `borda suave ${soft(plain)} → ${soft(blur)} px`);
    const still = renderTl([motionClip(graph, { motionBlur: { shutter: 180, samples: 16 } })], 3).getImageData(0, 0, W, H).data;
    const ref = renderTl([motionClip(graph)], 3).getImageData(0, 0, W, H).data;
    assert.ok(Buffer.compare(Buffer.from(still), Buffer.from(ref)) === 0, 'quadro parado idêntico ao sem blur');
    return `borda ${soft(plain)} → ${soft(blur)} px em movimento; parado idêntico`;
  });

  await check('profundidade: nó depth<0 atrás do sujeito recortado', () => {
    const cut = lib.createCanvas(W, H), cc = cut.getContext('2d');
    cc.fillStyle = '#d0a080'; cc.beginPath(); cc.ellipse(960, 640, 260, 440, 0, 0, Math.PI * 2); cc.fill();
    const base = lib.createCanvas(W, H), bc = base.getContext('2d');
    bc.fillStyle = '#203040'; bc.fillRect(0, 0, W, H); bc.drawImage(cut, 0, 0);
    const graph = G.normalizeGraph({ nodes: [{ id: 'behind', type: 'rect', x: 960, y: 540, w: 1400, h: 160, fill: '#ff0000', depth: -1 }, { id: 'front', type: 'rect', x: 960, y: 900, w: 1400, h: 80, fill: '#00ff00' }] });
    const T = { scale: 1, x: 0, y: 0, rotation: 0, opacity: 1, fit: 'contain' };
    const tl = { settings: { width: W, height: H, fps: 30 }, duration: 5, tracks: [{ id: 'v1', type: 'video', index: 2 }, { id: 'v2', type: 'video', index: 1 }, { id: 'v3', type: 'video', index: 0 }], clips: [
      { id: 'bg', trackId: 'v1', type: 'video', mediaName: 'bg.png', start: 0, duration: 5, inPoint: 0, speed: 1, transform: T },
      { id: 'subj', trackId: 'v2', type: 'video', mediaName: 'cut.png', subject: { sourceClipId: 'bg' }, start: 0, duration: 5, inPoint: 0, speed: 1, transform: T },
      { id: 'mot', trackId: 'v3', type: 'motion', graph, start: 0, duration: 5, inPoint: 0, speed: 1, transform: T }] };
    const cv = lib.createCanvas(640, 360), c2 = cv.getContext('2d');
    C.renderFrame(c2, tl, 1, { width: 640, height: 360, createCanvas: (a, b) => lib.createCanvas(a, b), getFrame: clip => ({ image: clip.mediaName === 'cut.png' ? cut : base, width: W, height: H }) });
    const px = (x, y) => Array.from(c2.getImageData(x, y, 1, 1).data.slice(0, 3));
    const behindCenter = px(320, 180), behindSide = px(120, 180), frontCenter = px(320, 300);
    assert.ok(behindCenter[0] > 150 && behindCenter[1] > 120, `atrás do sujeito: ${behindCenter}`);
    assert.ok(behindSide[0] > 200 && behindSide[1] < 40, `fora do sujeito: ${behindSide}`);
    assert.ok(frontCenter[1] > 200 && frontCenter[0] < 40, `frente: ${frontCenter}`);
    return `centro ${behindCenter}, lado ${behindSide}, frente ${frontCenter}`;
  });

  /* ------------------------------------------------------------------ paridade (opcional) */
  if (parityDir) await check(`paridade preview × export (${path.relative(ROOT, parityDir)})`, () => parity(parityDir));

  const failed = results.filter(r => !r.ok);
  fs.writeFileSync(path.join(require('./lib/qa').outDir('motion-studio'), 'verify-report.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  console.log(failed.length ? `\n${failed.length} falha(s)` : `\nmotion studio ok (${results.length} verificações)`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

/* Paridade: servidor do editor apontado para o armazenamento da prova, canvas real no Edge, SSIM contra o MP4. */
async function parity(dir) {
  const { spawn, spawnSync } = require('node:child_process');
  const http = require('node:http');
  const puppeteer = require('puppeteer-core');
  const storage = path.join(dir, 'workspace');
  const pid = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).pid;
  const tl = JSON.parse(fs.readFileSync(path.join(storage, 'projects', pid, 'timeline', 'timeline.json'), 'utf8'));
  const exportsDir = path.join(storage, 'projects', pid, 'exports');
  const mp4 = fs.readdirSync(exportsDir).filter(f => f.endsWith('.mp4')).map(f => path.join(exportsDir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  assert.ok(mp4, 'sem MP4 exportado na prova');
  const fps = Number(tl.settings?.fps) || 30;
  // instantes no meio de cada cena motion (quadro exato), até 6
  const times = tl.clips.filter(c => c.type === 'motion').flatMap(c => [0.35, 0.7].map(f => Math.floor((c.start + c.duration * f) * fps) / fps + 1 / (2 * fps))).slice(0, 6);
  const PORT = 4290;
  const out = path.join(dir, 'parity');
  fs.mkdirSync(out, { recursive: true });
  const env = { ...process.env, CREATIVE_STUDIO_STORAGE: storage, CREATIVE_STUDIO_APPDATA_DIR: path.join(dir, 'appdata'), CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(dir, 'no-legacy'), CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1', PORT: String(PORT), HOST: '127.0.0.1' };
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: 'ignore', windowsHide: true });
  const ff = args => spawnSync('ffmpeg', args, { encoding: 'utf8' });
  let browser;
  try {
    await new Promise((res, rej) => { const until = Date.now() + 60000; const poll = () => http.get(`http://127.0.0.1:${PORT}/api/status`, r => { r.resume(); res(); }).on('error', () => Date.now() > until ? rej(new Error('servidor não respondeu')) : setTimeout(poll, 400)); poll(); });
    browser = await puppeteer.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true, pipe: true, args: ['--no-first-run', '--disable-extensions', '--force-device-scale-factor=1'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 900 });
    const ready = () => page.waitForFunction(async () => { try { const s = await import('/editor/js/store.js'); return Boolean(s.state.timeline?.clips?.length); } catch { return false; } }, { timeout: 60000, polling: 500 });
    await page.goto(`http://127.0.0.1:${PORT}/editor/#/project/${pid}`, { waitUntil: 'domcontentloaded' });
    await ready();
    await page.evaluate(() => localStorage.setItem('cs.editor.quality', 'high'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ready();
    const rows = [];
    for (const t of times) {
      const data = await page.evaluate(async t => {
        const s = await import('/editor/js/store.js'), player = await import('/editor/js/player.js');
        s.setPlayhead(t);
        const cv = document.querySelector('.stage .frame canvas');
        await new Promise(r => setTimeout(r, 600));
        let last = '';
        for (const until = performance.now() + 20000; performance.now() < until;) {
          const sig = String(cv.toDataURL('image/jpeg', 0.5).length);
          if (!player.mediaPending() && sig === last) break;
          last = sig; await new Promise(r => setTimeout(r, 400));
        }
        s.setPlayhead(t); await new Promise(r => setTimeout(r, 300));
        return cv.toDataURL('image/png');
      }, t);
      const pf = path.join(out, `preview-${t.toFixed(3)}.png`), ef = path.join(out, `export-${t.toFixed(3)}.png`);
      fs.writeFileSync(pf, Buffer.from(data.split(',')[1], 'base64'));
      // quadro EXIBIDO em t (o -ss preciso devolve o primeiro quadro com pts ≥ t)
      ff(['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(Math.max(0, Math.floor(t * fps) / fps - 0.001)), '-i', mp4, '-frames:v', '1', ef]);
      const r = ff(['-hide_banner', '-i', pf, '-i', ef, '-lavfi', '[0:v]scale=640:360:flags=area,format=gray[x];[1:v]scale=640:360:flags=area,format=gray[y];[x][y]ssim', '-f', 'null', '-']);
      const m = /All:([\d.]+)/.exec(r.stderr);
      rows.push({ t: +t.toFixed(3), ssim: m ? +m[1] : null });
    }
    ff(['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(out, `preview-${times[0].toFixed(3)}.png`), '-i', path.join(out, `export-${times[0].toFixed(3)}.png`), '-filter_complex', '[0:v]scale=640:360[a];[1:v]scale=640:360[b];[a][b]hstack', path.join(out, 'preview-vs-export.jpg')]);
    const canvas = await page.evaluate(() => { const c = document.querySelector('.stage .frame canvas'); return [c.width, c.height]; });
    fs.writeFileSync(path.join(out, 'parity.json'), JSON.stringify({ mp4: path.relative(ROOT, mp4), previewCanvas: canvas, compareAt: [640, 360], rows }, null, 2));
    const min = Math.min(...rows.map(r => r.ssim ?? 0));
    // preview em tamanho de tela (proxy) × MP4 1080p: footage escura e granulada fica perto de 0,9 sem nenhum erro de layout;
    // posição, tempo ou camada errada derruba abaixo de ~0,8
    assert.ok(min >= 0.85, `SSIM mínimo ${min} (${JSON.stringify(rows)})`);
    return rows.map(r => `${r.t}s ${r.ssim}`).join(', ');
  } finally {
    if (browser) await browser.close().catch(() => {});
    proc.kill();
  }
}
