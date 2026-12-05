#!/usr/bin/env node
'use strict';
/**
 * Limpeza de imagem e câmera lenta suave, medidas no arquivo que o clipe passa a tocar.
 * - ruído: a diferença entre quadros vizinhos de uma imagem parada com ruído cai;
 * - tremulação: a variação do brilho médio quadro a quadro cai;
 * - faixas de cor: o degrau entre faixas de um degradê em escada diminui;
 * - o arquivo limpo tem sobra dos dois lados, trocar as opções parte sempre da original, desligar volta ao trecho
 *   certo mesmo depois de um corte, e as mesmas opções reaproveitam o arquivo;
 * - câmera lenta suave: a 0,5x cada quadro mostra uma posição nova (sem ela, os quadros se repetem), a duração na
 *   timeline não muda, o som acompanha, e desligar devolve a velocidade e o trecho;
 * - a ordem entre os tratamentos é respeitada e os erros dizem o que fazer;
 * - em segundo plano: progresso, cancelar sem efeito na timeline e refazer.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-derive-qa-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const derive = require(path.join(ROOT, 'src/core/media/clip-derive'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || 'valor'}: ${a} ≈ ${b}`);
const W = 320, H = 180;

(async () => {
  const ffmpeg = getToolCapabilities().ffmpeg.path;
  assert.ok(ffmpeg, 'FFmpeg disponível');
  const ff = (args, binary) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 28, ...(binary ? {} : { encoding: 'utf8' }) });
  const make = (name, filter, seconds, { audio = true, complex = false } = {}) => {
    const out = path.join(OUT, name);
    const args = complex ? ['-filter_complex', filter, '-map', '[v]', '-map', '[a]', '-c:a', 'aac'] : ['-f', 'lavfi', '-i', filter];
    if (audio && !complex) args.push('-f', 'lavfi', '-i', `aevalsrc=0.3*sin(2*PI*330*t):s=48000:d=${seconds}`, '-c:a', 'aac');
    ff([...args, '-t', String(seconds), '-r', '30', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '4', '-pix_fmt', 'yuv420p', '-g', '15', out]);
    return out;
  };
  /** n quadros em cinza a partir de t, cada um um Buffer de W×H. */
  const frames = (file, t, n) => {
    const raw = ff(['-ss', String(t), '-i', file, '-frames:v', String(n), '-vf', `scale=${W}:${H},format=gray`, '-f', 'rawvideo', 'pipe:1'], true);
    return Array.from({ length: Math.floor(raw.length / (W * H)) }, (_, i) => raw.subarray(i * W * H, (i + 1) * W * H));
  };
  const mean = buf => { let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i]; return s / buf.length; };
  const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
  const std = v => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); };
  const duration = file => Number(/Duration: (\d+):(\d+):([\d.]+)/.exec(String(require('node:child_process').spawnSync(ffmpeg, ['-hide_banner', '-i', file]).stderr)).slice(1).reduce((a, v) => a * 60 + Number(v), 0));
  const fileOf = (pid, name) => path.join(storage.projectPaths(pid).raw, name);
  const clipOf = (pid, id = 'v') => te.getTimeline(pid).clips.find(c => c.id === id);
  const project = async (title, file, clip) => {
    const pid = storage.createProject({ title, format: '16:9', resolution: '1080p', fps: 30 }).id;
    await media.importLocalMedia(pid, file, { targetName: path.basename(file), proxy: false });
    te.applyOperations(pid, [{ type: 'addMedia', clipId: 'v', mediaName: path.basename(file), trackId: 'v1', ...clip }], { client: 'verify' });
    return pid;
  };

  await check('ruído: quadros vizinhos de uma imagem parada ficam mais parecidos', async () => {
    const src = make('ruido.mp4', `color=c=gray:s=${W}x${H}:r=30,noise=alls=16:allf=t`, 4);
    const pid = await project('ruído', src, { duration: 4 });
    const noise = file => { const f = frames(file, 1, 6); return f.slice(1).reduce((a, x, i) => a + diff(f[i], x), 0) / (f.length - 1); };
    const before = noise(src);
    const r = await derive.cleanImage(pid, 'v', { denoise: 2 });
    assert.equal(r.cleaned, true);
    const c = clipOf(pid);
    assert.equal(c.cleanedFrom.mediaName, 'ruido.mp4');
    assert.match(c.mediaName, /-limpo-[a-f0-9]{8}\.mp4$/);
    const mid = noise(fileOf(pid, c.mediaName));
    assert.ok(mid < before * 0.6, `ruído ${before.toFixed(2)} → ${mid.toFixed(2)}`);
    await derive.cleanImage(pid, 'v', { denoise: 3 });
    const c3 = clipOf(pid);
    assert.equal(c3.cleanedFrom.mediaName, 'ruido.mp4', 'trocar a força parte da original, não do arquivo já limpo');
    const strong = noise(fileOf(pid, c3.mediaName));
    assert.ok(strong < mid, `mais forte limpa mais: ${mid.toFixed(2)} → ${strong.toFixed(2)}`);
    near(duration(fileOf(pid, c3.mediaName)), 4, 0.1, 'duração');
  });

  await check('tremulação: o brilho médio para de oscilar quadro a quadro', async () => {
    const src = make('pisca.mp4', `color=c=gray:s=${W}x${H}:r=30,geq=lum='128+34*sin(2*PI*N/3)':cb=128:cr=128`, 4);
    const pid = await project('tremulação', src, { duration: 4 });
    const flicker = file => std(frames(file, 1, 24).map(mean));
    const before = flicker(src);
    await derive.cleanImage(pid, 'v', { deflicker: true });
    const after = flicker(fileOf(pid, clipOf(pid).mediaName));
    assert.ok(before > 10 && after < before * 0.4, `oscilação ${before.toFixed(1)} → ${after.toFixed(1)}`);
  });

  await check('faixas de cor: o degrau entre as faixas de um degradê diminui', async () => {
    const src = make('faixas.mp4', `color=c=gray:s=${W}x${H}:r=30,geq=lum='100+4*floor(X*16/W)':cb=128:cr=128`, 3);
    const pid = await project('faixas', src, { duration: 3 });
    // perfil horizontal (média de cada coluna); o maior degrau entre colunas vizinhas é a borda de uma faixa
    const step = file => { const f = frames(file, 1, 1)[0]; const col = Array.from({ length: W }, (_, x) => { let s = 0; for (let y = 0; y < H; y++) s += f[y * W + x]; return s / H; }); return Math.max(...col.slice(1).map((v, i) => Math.abs(v - col[i]))); };
    const before = step(src);
    await derive.cleanImage(pid, 'v', { deband: true });
    const after = step(fileOf(pid, clipOf(pid).mediaName));
    assert.ok(before > 3 && after < before * 0.6, `degrau ${before.toFixed(2)} → ${after.toFixed(2)}`);
  });

  // imagem que muda com o tempo: o brilho sobe 20 níveis por segundo (serve para saber de que instante é um quadro)
  const rampa = make('rampa.mp4', `color=c=black:s=${W}x${H}:r=30,geq=lum='min(235,20+T*20)':cb=128:cr=128`, 10);
  const lumAt = (file, t) => mean(frames(file, t, 1)[0]);

  await check('o arquivo limpo tem sobra dos lados; desligar volta ao trecho certo mesmo depois de um corte', async () => {
    const pid = await project('sobra', rampa, { duration: 2, inPoint: 4, start: 5 });
    const rev = te.getTimeline(pid).revision;
    const same = await derive.cleanImage(pid, 'v', {});
    assert.equal(same.changed, false, 'nada ligado num clipe original não faz nada');
    assert.equal(te.getTimeline(pid).revision, rev);
    const r = await derive.cleanImage(pid, 'v', { denoise: 1 });
    assert.equal(r.cached, false);
    let c = clipOf(pid);
    near(c.cleanedFrom.inPoint, 2, 0.001, 'começo do arquivo na original'); near(c.cleanedFrom.span, 6, 0.001);
    near(c.inPoint, 2, 0.001, 'o clipe começa depois da sobra'); near(c.mediaDuration, 6, 0.1); near(c.duration, 2, 0.001);
    near(lumAt(fileOf(pid, c.mediaName), c.inPoint + 1), lumAt(rampa, 5), 4, 'mesmo instante da original');
    const again = await derive.cleanImage(pid, 'v', { denoise: 1 });
    assert.equal(again.changed, false, 'as mesmas opções não refazem nada');
    // a sobra deixa esticar a borda esquerda 1 s; depois corta 0,5 s da direita
    te.applyOperations(pid, [{ type: 'trimEdge', clipId: 'v', edge: 'left', to: c.start - 1 }], { client: 'verify' });
    c = clipOf(pid);
    near(c.inPoint, 1, 0.02, 'esticou para dentro da sobra');
    const off = await derive.cleanImage(pid, 'v', { denoise: 0 });
    assert.equal(off.cleaned, false);
    c = clipOf(pid);
    assert.equal(c.mediaName, 'rampa.mp4');
    assert.ok(!c.cleanedFrom);
    near(c.inPoint, 3, 0.02, 'trecho equivalente na original'); near(c.duration, 3, 0.02);
    te.undo(pid, { client: 'verify' });
    assert.ok(clipOf(pid).cleanedFrom, 'desfazer devolve a limpeza');
    // outro clipe do mesmo trecho reaproveita o arquivo
    te.applyOperations(pid, [{ type: 'addMedia', clipId: 'w', mediaName: 'rampa.mp4', trackId: 'v1', duration: 2, inPoint: 4, start: 20 }], { client: 'verify' });
    const cache = await derive.cleanImage(pid, 'w', { denoise: 1 });
    assert.equal(cache.cached, true);
  });

  await check('câmera lenta suave: cada quadro mostra uma posição nova, a duração não muda e o som acompanha', async () => {
    // barra branca que anda 6 px por quadro
    const src = make('barra.mp4', `color=c=black:s=${W}x${H}:r=30:d=6[b];color=c=white:s=16x${H}:r=30:d=6[w];[b][w]overlay=x='6*n':shortest=1[v];aevalsrc=0.3*sin(2*PI*330*t):s=48000:d=6[a]`, 6, { complex: true });
    const pid = await project('suave', src, { duration: 2, inPoint: 1 });
    await assert.rejects(derive.smoothSlow(pid, 'v', {}), /câmera lenta/);
    te.applyOperations(pid, [{ type: 'setSpeed', clipId: 'v', speed: 0.5 }], { client: 'verify' });
    near(clipOf(pid).duration, 4, 0.001, 'a 0,5x o clipe dura o dobro');
    const r = await derive.smoothSlow(pid, 'v', {});
    assert.equal(r.smooth, true);
    const c = clipOf(pid);
    assert.match(c.mediaName, /-suave-[a-f0-9]{8}\.mp4$/);
    assert.equal(c.speed, 1); near(c.duration, 4, 0.001); assert.equal(c.inPoint, 0);
    assert.deepEqual([c.smoothFrom.mediaName, c.smoothFrom.inPoint, c.smoothFrom.span, c.smoothFrom.speed], ['barra.mp4', 1, 2, 0.5]);
    const file = fileOf(pid, c.mediaName);
    near(duration(file), 4, 0.12, 'duração do arquivo');
    const centre = buf => { let s = 0, n = 0; for (let x = 0; x < W; x++) { const v = buf[(H >> 1) * W + x]; if (v > 128) { s += x; n++; } } return n ? s / n : NaN; };
    const xs = frames(file, 1, 9).map(centre);
    const steps = xs.slice(1).map((x, i) => x - xs[i]);
    assert.ok(steps.every(d => d > 1.5 && d < 4.5), `passo por quadro (esperado ~3): ${steps.map(d => d.toFixed(1))}`);
    // instante certo: 1 s do arquivo = 1,5 s da original (barra em 6 × 45 = 270, centro 278)
    near(xs[0], 278, 6, 'posição da barra');
    // sem o tratamento, a 0,5x metade dos passos seria zero
    const audio = ff(['-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1'], true);
    near(audio.length / 2 / 8000, 4, 0.15, 'som com a mesma duração');
    await assert.rejects(derive.cleanImage(pid, 'v', { denoise: 1 }), /movimento suave/);
    // corta 1 s do começo e desliga: volta a 0,5x no trecho equivalente
    te.applyOperations(pid, [{ type: 'trimEdge', clipId: 'v', edge: 'left', to: c.start + 1 }], { client: 'verify' });
    const off = await derive.smoothSlow(pid, 'v', {});
    assert.equal(off.smooth, false);
    const b = clipOf(pid);
    assert.equal(b.mediaName, 'barra.mp4'); assert.ok(!b.smoothFrom);
    near(b.speed, 0.5, 0.001); near(b.inPoint, 1.5, 0.02); near(b.duration, 3, 0.02);
  });

  await check('ordem e limites: limpar antes de suavizar funciona; os erros dizem o que fazer', async () => {
    const pid = await project('ordem', rampa, { duration: 1, inPoint: 2 });
    await derive.cleanImage(pid, 'v', { denoise: 1 });
    te.applyOperations(pid, [{ type: 'setSpeed', clipId: 'v', speed: 0.5 }], { client: 'verify' });
    const cleaned = clipOf(pid).mediaName;
    await derive.smoothSlow(pid, 'v', { on: true });
    assert.equal(clipOf(pid).smoothFrom.mediaName, cleaned, 'a câmera lenta parte do arquivo limpo');
    assert.ok(clipOf(pid).cleanedFrom);
    await assert.rejects(derive.cleanImage(pid, 'v', {}), /Desligue o movimento suave/);
    await derive.smoothSlow(pid, 'v', { on: false });
    await derive.cleanImage(pid, 'v', {});
    const c = clipOf(pid);
    assert.equal(c.mediaName, 'rampa.mp4'); near(c.inPoint, 2, 0.02); near(c.speed, 0.5, 0.001);
    te.applyOperations(pid, [{ type: 'setSpeedRamp', clipId: 'v', points: [{ t: 0, speed: 0.5 }, { t: 1, speed: 1 }] }], { client: 'verify' });
    await assert.rejects(derive.smoothSlow(pid, 'v', { on: true }), /rampa/);
    await assert.rejects(derive.cleanImage(pid, 'nao-existe', { denoise: 1 }), /Clipe não encontrado/);
    const tone = path.join(OUT, 'tom.wav');
    ff(['-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*330*t):s=48000:d=2', tone]);
    await media.importLocalMedia(pid, tone, { targetName: 'tom.wav' });
    te.applyOperations(pid, [{ type: 'addMedia', clipId: 'a', mediaName: 'tom.wav', trackId: 'a1', duration: 2 }], { client: 'verify' });
    await assert.rejects(derive.cleanImage(pid, 'a', { denoise: 1 }), /só para clipes de vídeo/);
    assert.equal(derive.tempoChain(0.2), 'atempo=0.5,atempo=0.5,atempo=0.8');
  });

  await check('em segundo plano: o progresso anda, cancelar não muda o clipe nem deixa arquivo, e depois dá para refazer', async () => {
    const pid = await project('tarefa', rampa, { duration: 4, inPoint: 1 });
    te.applyOperations(pid, [{ type: 'setSpeed', clipId: 'v', speed: 0.5 }], { client: 'verify' });
    const rev = te.getTimeline(pid).revision;
    const files = () => fs.readdirSync(storage.projectPaths(pid).raw).filter(n => /-suave-/.test(n));
    assert.equal(derive.status(pid, 'v').state, 'idle');
    const first = derive.start(pid, 'v', 'smooth', { on: true });
    assert.equal(first.state, 'running');
    assert.equal(derive.start(pid, 'v', 'smooth', { on: true }).state, 'running', 'uma tarefa por clipe');
    let seen = 0;
    for (let i = 0; i < 200 && seen < 0.05; i++) { await new Promise(r => setTimeout(r, 100)); const st = derive.status(pid, 'v'); if (st.state !== 'running') break; seen = st.progress; }
    assert.ok(seen >= 0.05, `progresso visto: ${seen}`);
    derive.cancel(pid, 'v');
    const end = await derive.wait(pid, 'v');
    assert.equal(end.state, 'cancelled');
    assert.equal(te.getTimeline(pid).revision, rev, 'a timeline não mudou');
    assert.ok(!clipOf(pid).smoothFrom);
    assert.deepEqual(files(), [], 'nenhum arquivo pela metade');
    derive.start(pid, 'v', 'smooth', { on: true });
    const done = await derive.wait(pid, 'v');
    assert.equal(done.state, 'done'); assert.equal(done.progress, 1); assert.equal(done.result.smooth, true);
    assert.ok(clipOf(pid).smoothFrom);
    // erro de validação aparece no estado da tarefa
    derive.start(pid, 'nao-existe', 'clean', { denoise: 1 });
    const bad = await derive.wait(pid, 'nao-existe');
    assert.equal(bad.state, 'failed'); assert.match(bad.error.message, /Clipe não encontrado/);
  });

  console.log(`verify-clip-derive: ${passed} verificações ok`);
})().catch(err => { console.error('verify-clip-derive FALHOU:', err); process.exit(1); });
