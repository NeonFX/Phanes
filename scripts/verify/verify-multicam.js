#!/usr/bin/env node
'use strict';
/**
 * Multicam (fase 4 do relatório de 2026-11-30).
 * Gera uma cena com som próprio e três gravações dela (duas câmeras que começam em instantes diferentes, com som
 * degradado, e um gravador externo) e confere: a sincronia pelo som acha os deslocamentos, o grupo vira um clipe
 * só com o som do gravador, trocar de câmera mantém o instante da cena (o quadro muda de cor na hora certa e o som
 * não é cortado), a troca respeita onde cada câmera tem imagem, trechos vizinhos da mesma câmera voltam a ser um,
 * o som pode seguir a imagem ou ficar numa câmera, e tudo se desfaz. Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-multicam-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const mcs = require(path.join(ROOT, 'src/core/timeline/multicam-service'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || 'valor'}: ${a} ≈ ${b}`);

/* ---- a cena: estalos e sílabas em instantes irregulares, 30 s a 16 kHz ---- */
const SR = 16000;
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
function scene(seconds) {
  const out = new Float32Array(seconds * SR);
  let t = 0.2;
  while (t < seconds - 0.4) {
    const len = Math.floor((0.04 + rnd() * 0.2) * SR), at = Math.floor(t * SR), amp = 0.25 + rnd() * 0.6, f = 150 + rnd() * 900;
    for (let i = 0; i < len && at + i < out.length; i++) out[at + i] += amp * Math.exp(-4 * i / len) * (Math.sin(2 * Math.PI * f * i / SR) * 0.6 + (rnd() - 0.5) * 0.8);
    t += 0.12 + rnd() * 0.9;
  }
  return out;
}
function wav(file, samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(file, buf);
  return file;
}
/** Como outra câmera ouve a cena: de mais longe (mais baixo, abafado) e com o ruído dela. */
function heard(src, from, seconds, gain, noise) {
  const out = new Float32Array(Math.floor(seconds * SR));
  let lp = 0;
  for (let i = 0; i < out.length; i++) { const v = src[Math.floor(from * SR) + i] || 0; lp += 0.35 * (v - lp); out[i] = lp * gain + (rnd() - 0.5) * noise; }
  return out;
}

(async () => {
  const ffmpeg = getToolCapabilities().ffmpeg;
  assert.ok(ffmpeg.available, 'FFmpeg disponível');
  const full = scene(30);
  // câmera A grava a cena de 2 s a 22 s; a B de 5,5 s a 19,5 s; o gravador, a cena inteira
  const video = (name, color, seconds, audio) => {
    const out = path.join(OUT, name);
    execFileSync(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=30:d=${seconds}`, '-i', audio, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-shortest', out], { windowsHide: true });
    return out;
  };
  const camA = video('camA.mp4', 'red', 20, wav(path.join(OUT, 'a.wav'), heard(full, 2, 20, 0.9, 0.01)));
  const camB = video('camB.mp4', 'blue', 14, wav(path.join(OUT, 'b.wav'), heard(full, 5.5, 14, 0.35, 0.03)));
  const rec = wav(path.join(OUT, 'gravador.wav'), full);
  const other = wav(path.join(OUT, 'outra.wav'), (() => { seed = 999; return scene(20); })());

  const pid = storage.createProject({ title: 'QA multicam', format: '16:9', resolution: '1080p', fps: 30 }).id;
  for (const f of [camA, camB, rec, other]) await media.importLocalMedia(pid, f, { targetName: path.basename(f), proxy: false });
  const ops = list => te.applyOperations(pid, list, { client: 'teste' });
  const tl = () => te.getTimeline(pid);
  const pieces = () => tl().clips.filter(c => c.multicam && !c.multicam.audio).sort((a, b) => a.start - b.start);
  const sounds = () => tl().clips.filter(c => c.multicam?.audio).sort((a, b) => a.start - b.start);
  const centre = async t => {
    const { canvas } = await fe.renderStill(pid, tl(), t, { width: 320, format: 'png' });
    const d = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return d[0] > 150 && d[2] < 90 ? 'vermelho' : d[2] > 150 && d[0] < 90 ? 'azul' : `${d[0]},${d[1]},${d[2]}`;
  };

  await check('o som acha o atraso entre duas gravações da mesma cena e recusa cenas diferentes', async () => {
    const file = n => media.resolveMediaFile(pid, n);
    const [a, b, r, o] = await Promise.all(['camA.mp4', 'camB.mp4', 'gravador.wav', 'outra.wav'].map(n => mcs.envelopeOfFile(file(n))));
    const ab = mcs.alignEnvelopes(a, b), ar = mcs.alignEnvelopes(a, r), ao = mcs.alignEnvelopes(a, o);
    assert.ok(ab.ok && ar.ok, `pontuação A×B ${ab.score}, A×gravador ${ar.score}`);
    near(ab.lag, -3.5, 0.03, 'A×B');
    near(ar.lag, 2, 0.03, 'A×gravador');
    assert.equal(ao.ok, false, `outra cena não sincroniza (pontuação ${ao.score})`);
  });

  const v1 = tl().tracks.find(t => t.id === 'v1') ? 'v1' : tl().tracks.find(t => t.type === 'video').id;
  const over = tl().tracks.find(t => t.type === 'overlay').id;
  const a1 = tl().tracks.find(t => t.type === 'audio').id;
  // as câmeras empilhadas "no olho", fora de sincronia de propósito
  ops([
    { type: 'addClip', clipId: 'A', mediaName: 'camA.mp4', trackId: v1, start: 1, duration: 20 },
    { type: 'addClip', clipId: 'B', mediaName: 'camB.mp4', trackId: over, start: 2, duration: 14 },
    { type: 'addClip', clipId: 'R', mediaName: 'gravador.wav', trackId: a1, start: 0, duration: 30 }
  ]);

  let made;
  await check('criar: um clipe só na faixa principal, câmeras sincronizadas pelo som, som do gravador', async () => {
    made = await mcs.createMulticam(pid, { clipIds: ['A', 'B', 'R'], name: 'Entrevista' }, { client: 'teste' });
    const mc = tl().multicams[made.multicamId];
    assert.deepEqual(mc.angles.map(a => [a.id, a.mediaName, a.video, a.synced]), [['a1', 'camA.mp4', true, 'audio'], ['a2', 'camB.mp4', true, 'audio'], ['a3', 'gravador.wav', false, 'audio']]);
    near(mc.angles[1].offset, -3.5, 0.03, 'câmera 2');
    near(mc.angles[2].offset, 2, 0.03, 'gravador');
    assert.equal(mc.audio, 'a3', 'o som externo é o padrão');
    assert.deepEqual(made.unsynced, []);
    const p = pieces();
    assert.equal(p.length, 1);
    assert.deepEqual([p[0].id, p[0].start, p[0].duration, p[0].multicam.angle, p[0].audio.muted], ['A', 1, 20, 'a1', true]);
    assert.ok(!tl().clips.some(c => c.id === 'B' || c.id === 'R'), 'os outros clipes saíram da timeline');
    const s = sounds();
    assert.equal(s.length, 1);
    assert.equal(s[0].mediaName, 'gravador.wav');
    assert.equal(s[0].linkedTo, 'A');
    near(s[0].inPoint, 2, 0.03, 'som no instante da cena');
    assert.deepEqual([s[0].start, s[0].duration], [1, 20]);
  });

  await check('trocar de câmera no meio: corta ali, mantém o instante da cena e vai só até onde a câmera tem imagem', async () => {
    assert.throws(() => ops([{ type: 'switchAngle', clipId: 'A', angle: 'a2', at: 2 }]), /ainda não estava gravando/);
    assert.throws(() => ops([{ type: 'switchAngle', clipId: 'A', angle: 'a3' }]), /só tem som/);
    assert.equal(pieces().length, 1, 'a tentativa recusada não cortou nada');
    const r = ops([{ type: 'switchAngle', clipId: 'A', angle: 2, at: 7 }]);
    assert.match(r.summaries[0], /Câmera 2/);
    const p = pieces();
    // A até 7 s; B de 7 s até o fim da gravação dela (cena 19,5 s = timeline 18,5 s); A de novo até 21 s
    assert.deepEqual(p.map(c => c.multicam.angle), ['a1', 'a2', 'a1']);
    assert.deepEqual(p.map(c => c.mediaName), ['camA.mp4', 'camB.mp4', 'camA.mp4']);
    near(p[1].start, 7, 0.001); near(p[1].inPoint, 2.5, 0.03, 'B no mesmo instante da cena');
    near(p[1].start + p[1].duration, 18.5, 0.05, 'B até onde tem imagem');
    near(p[2].inPoint, p[2].start - 1, 0.001, 'o resto continua na A, no tempo dela');
    assert.equal(await centre(4), 'vermelho');
    assert.equal(await centre(7.2), 'azul');
    assert.equal(await centre(18), 'azul');
    assert.equal(await centre(19.5), 'vermelho');
  });

  await check('o som não muda com a troca: mesmo gravador, contínuo, sem microfade nos cortes', () => {
    const s = sounds();
    assert.equal(s.length, 3);
    assert.ok(s.every(c => c.mediaName === 'gravador.wav'));
    for (let i = 0; i < s.length; i++) near(s[i].inPoint, s[i].start + 1, 0.03, `trecho ${i} do som`);
    const mid = fe.edgeMicrofades(tl(), s[1]);
    assert.deepEqual([mid.in, mid.out], [0, 0]);
    assert.ok(pieces().every(c => c.audio.muted), 'o som das câmeras fica mudo');
  });

  await check('voltar o trecho para a câmera 1 junta tudo num clipe só de novo (imagem e som)', async () => {
    const mid = pieces()[1];
    ops([{ type: 'switchAngle', clipId: mid.id, angle: 'a1' }]);
    const p = pieces(), s = sounds();
    assert.equal(p.length, 1, `${p.length} trechos`);
    assert.deepEqual([p[0].start, p[0].duration, p[0].inPoint, p[0].mediaName], [1, 20, 0, 'camA.mp4']);
    assert.equal(s.length, 1);
    assert.deepEqual([s[0].start, s[0].duration, s[0].linkedTo], [1, 20, p[0].id]);
    assert.equal(await centre(10), 'vermelho');
  });

  await check('som seguindo a imagem, e som fixo numa câmera que não cobre tudo', () => {
    ops([{ type: 'switchAngle', clipId: pieces()[0].id, angle: 'a2', at: 9 }]);
    ops([{ type: 'setMulticam', multicamId: made.multicamId, audio: 'follow' }]);
    assert.equal(sounds().length, 0);
    assert.ok(pieces().every(c => !c.audio.muted && !c.linkedAudioId), 'cada trecho toca o próprio som');
    ops([{ type: 'setMulticam', multicamId: made.multicamId, audio: 'a2', name: 'Palco', angles: [{ id: 'a2', name: 'Lateral' }] }]);
    const mc = tl().multicams[made.multicamId];
    assert.deepEqual([mc.name, mc.audio, mc.angles[1].name], ['Palco', 'a2', 'Lateral']);
    assert.equal(pieces()[1].label, 'Palco · Lateral');
    const s = sounds();
    assert.ok(s.length >= 2 && s.every(c => c.mediaName === 'camB.mp4'));
    // a câmera 2 só começa a gravar na cena 5,5 s (timeline 4,5 s): antes disso não há som
    near(s[0].start, 4.5, 0.05, 'o som começa quando a câmera 2 começa');
    near(s[0].inPoint, 0, 0.001);
    near(s[s.length - 1].start + s[s.length - 1].duration, 18.5, 0.05, 'e acaba com ela');
  });

  await check('cada ação é um passo do desfazer; desfazer tudo devolve os três clipes', () => {
    // criar, trocar, voltar, trocar, som seguindo, som fixo: seis edições
    for (let i = 0; i < 6; i++) te.undo(pid, { client: 'teste' });
    assert.deepEqual(tl().clips.map(c => c.id).sort(), ['A', 'B', 'R']);
    assert.ok(!tl().multicams || !Object.keys(tl().multicams).length);
  });

  await check('sem som em comum vale a posição dos clipes; da biblioteca, o começo das mídias', async () => {
    ops([{ type: 'addClip', clipId: 'X', mediaName: 'outra.wav', trackId: a1, start: 31, duration: 20 }]);
    const pos = await mcs.createMulticam(pid, { clipIds: ['A', 'X'] }, { client: 'teste' });
    assert.deepEqual(pos.unsynced, ['Som externo']);
    assert.equal(pos.angles[1].synced, 'position');
    near(pos.angles[1].offset, -30, 0.001, 'posição na timeline');
    te.undo(pid, { client: 'teste' });
    ops([{ type: 'deleteClips', clipIds: ['A', 'B', 'R', 'X'] }]);
    const lib = await mcs.createMulticam(pid, { medias: ['camB.mp4', 'camA.mp4'], sync: 'start', audio: 'follow' }, { client: 'teste' });
    const p = pieces();
    assert.equal(p.length, 1);
    assert.deepEqual([p[0].mediaName, p[0].trackId, p[0].duration, p[0].audio.muted], ['camB.mp4', v1, 14, false]);
    assert.deepEqual(lib.angles.map(a => [a.mediaName, a.offset, a.synced]), [['camB.mp4', 0, 'start'], ['camA.mp4', 0, 'start']]);
  });

  await check('MCP: listar, trocar e desfazer o grupo; os trechos ficam como clipes comuns', async () => {
    const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
    const agent = { clientName: 'agente-teste', transport: 'stdio', scopes: ['read', 'edit'] };
    const list = await executeMcpTool('timeline_multicam', { projectId: pid }, agent);
    assert.equal(list.multicams.length, 1);
    const clipId = list.multicams[0].pieces[0].clipId;
    const sw = await executeMcpTool('timeline_multicam', { projectId: pid, clipId, angle: 'a2', at: tl().clips.find(c => c.id === clipId).start + 5 }, agent);
    assert.deepEqual(sw.multicams[0].pieces.map(x => x.angle), ['a1', 'a2']);
    const br = await executeMcpTool('timeline_multicam', { projectId: pid, mode: 'break', clipId }, agent);
    assert.match(br.summary, /desfeito/);
    assert.ok(!tl().clips.some(c => c.multicam) && !tl().multicams);
    assert.equal(tl().clips.filter(c => c.type === 'media').length, 2, 'os dois trechos continuam na timeline');
    const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(read('web/editor/js/multicam.js').includes("type: 'switchAngle'"), 'visor de câmeras troca pelo motor');
    assert.ok(read('web/editor/js/actions.js').includes('/multicam'), 'criar pelo servidor');
    assert.ok(read('frontend/editor/panels/inspector/MulticamSection.tsx').includes('setMulticam'), 'som e nomes no inspector');
  });

  await check('arquivo leve das câmeras: criar o multicam põe todas na fila, duas por vez, e a câmera em edição não espera', async () => {
    // as duas câmeras do grupo criado lá em cima já foram pedidas (ou já estão prontas)
    for (const name of ['camA.mp4', 'camB.mp4']) assert.match(media.proxyState(pid, media.lookupMediaSync(pid, name)), /^(running|ready)/, `${name} com arquivo leve pedido`);
    const names = ['camC.mp4', 'camD.mp4', 'camE.mp4', 'camF.mp4'];
    for (const name of names) await media.importLocalMedia(pid, camA, { targetName: name, proxy: false });
    const wait = async list => {
      for (const end = Date.now() + 120000; list.some(name => !fs.existsSync(media.proxyPath(pid, name)));) {
        assert.ok(Date.now() < end, 'os arquivos leves devem terminar');
        for (const name of list) assert.notEqual(media._proxyJobs?.get(`${pid}/${name}`)?.status, 'failed', `${name} falhou`);
        await new Promise(r => setTimeout(r, 100));
      }
    };
    await wait(['camA.mp4', 'camB.mp4']);
    const jobs = names.map(name => media.ensureAngleProxy(pid, name));
    assert.deepEqual(jobs.map(j => [j.status, j.queued]), [['running', false], ['running', false], ['running', true], ['running', true]], 'duas codificando, duas esperando');
    assert.deepEqual(media._proxyQueue.map(item => item.mediaName), ['camE.mp4', 'camF.mp4']);
    assert.equal(media.ensureAngleProxy(pid, 'camF.mp4', { priority: true }), jobs[3], 'pedir de novo devolve o mesmo job');
    assert.equal(jobs[3].queued, false, 'a câmera em edição começa já, numa vaga a mais');
    assert.deepEqual(media._proxyQueue.map(item => item.mediaName), ['camE.mp4'], 'as outras continuam esperando');
    assert.equal(media._proxyRunning, 3);
    assert.equal(media.proxyState(pid, media.lookupMediaSync(pid, 'camE.mp4')), 'running:0', 'na fila aparece como em preparo');
    await wait(names);
    assert.equal(media._proxyRunning, 0);
    assert.equal(media._proxyQueue.length, 0);
    assert.equal(media.ensureAngleProxy(pid, 'camC.mp4').status, 'ready');
    const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(read('web/editor/js/multicam.js').includes('multicam: true, priority: first'), 'o visor pede o arquivo leve do ângulo em edição primeiro');
  });

  console.log(`\nverify-multicam: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => { try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {} });
