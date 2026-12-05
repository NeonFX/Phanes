#!/usr/bin/env node
'use strict';
/**
 * Multicam automático (cortar para quem fala), medido no que sai.
 * Gera uma conversa de 40 s entre duas pessoas e as gravações dela: uma câmera perto de cada pessoa (cada uma ouve
 * mais alto quem está perto), um plano aberto e duas câmeras que ouvem exatamente o mesmo som. Confere:
 * - as regras puras: o volume relativo decide quem fala, estalos e planos curtos são absorvidos, trocas rápidas
 *   viram o plano aberto, o corte entra antes da fala, e a boca mais ativa diz qual câmera é de quem;
 * - pelo volume: o quadro exportado mostra a câmera de quem fala em cada instante, a interjeição curta não corta,
 *   a câmera que ainda não gravava não é usada, e tudo se desfaz numa edição;
 * - com plano aberto: a troca rápida de falas fica no plano aberto;
 * - câmeras com o mesmo som: o volume é recusado e valem os turnos de fala com a câmera de cada pessoa informada;
 *   sem essa informação, o erro diz o que informar;
 * - dryRun não mexe na timeline e faixa travada é recusada.
 * Storage temporário; não toca a instalação.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mcauto-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const fe = require(path.join(ROOT, 'src/core/export/frame-exporter'));
const mcs = require(path.join(ROOT, 'src/core/timeline/multicam-service'));
const auto = require(path.join(ROOT, 'src/core/timeline/multicam-auto'));
const { speakerTurns } = require(path.join(ROOT, 'src/core/speech/speaker-turns'));
const { getToolCapabilities } = require(path.join(ROOT, 'src/integrations/tool-locator'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || 'valor'}: ${a} ≈ ${b}`);

/* ---- a conversa: quem fala em cada trecho (1 ou 2; 0 = silêncio), 40 s a 16 kHz ---- */
const SR = 16000, TOTAL = 40;
const TURNS = [[0, 8, 1], [8, 14, 2], [14, 15, 1], [15, 22, 2], [22, 23, 1], [23, 24, 2], [24, 25, 1], [25, 26, 2], [26, 34, 1], [34, 36, 0], [36, 40, 2]];
let seed = 4321;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
/** A voz de uma pessoa sozinha: sílabas (4 por segundo) de um som com harmônicos, só nos turnos dela. */
function voice(who, f0) {
  const out = new Float32Array(TOTAL * SR);
  for (const [a, b, sp] of TURNS) {
    if (sp !== who) continue;
    for (let i = Math.floor(a * SR); i < Math.floor(b * SR); i++) {
      const t = i / SR, syl = Math.max(0, Math.sin(2 * Math.PI * 4 * t)) ** 0.6;
      out[i] = syl * (Math.sin(2 * Math.PI * f0 * t) * 0.5 + Math.sin(2 * Math.PI * f0 * 2 * t) * 0.3 + Math.sin(2 * Math.PI * f0 * 5 * t) * 0.2);
    }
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
/** O que uma câmera ouve: cada pessoa com um ganho, mais o ruído dela, a partir de `from` segundos da cena. */
function heard(v1, v2, g1, g2, from = 0, noise = 0.004) {
  const out = new Float32Array((TOTAL - from) * SR);
  for (let i = 0; i < out.length; i++) { const j = from * SR + i; out[i] = v1[j] * g1 + v2[j] * g2 + (rnd() - 0.5) * noise; }
  return out;
}

(async () => {
  const ffmpeg = getToolCapabilities().ffmpeg;
  assert.ok(ffmpeg.available, 'FFmpeg disponível');

  await check('regras: o volume relativo decide, e uma fonte só não decide', async () => {
    // duas fontes: a 1 ouve alto de 0 a 5 s, a 2 de 5 a 10 s (e cada uma ouve a outra 12 dB abaixo); a 2 começa 2 s depois
    const n = Math.round(10 / auto.BIN);
    const lv = (loudFrom, loudTo, from) => Float32Array.from({ length: n - Math.round(from / auto.BIN) }, (_, i) => { const t = from + i * auto.BIN; return t >= loudFrom && t < loudTo ? -20 : -32; });
    const d = auto.decideByLevel([{ target: 'a1', levels: lv(0, 5, 0), offset: 0 }, { target: 'a2', levels: lv(5, 10, 2), offset: -2 }], 0, 10);
    assert.equal(d.want[Math.round(1 / auto.BIN)], null, 'antes de a câmera 2 gravar não há comparação');
    assert.equal(d.want[Math.round(3 / auto.BIN)], 'a1');
    assert.equal(d.want[Math.round(7 / auto.BIN)], 'a2');
    assert.ok(d.ratio > 0.7, `decidiu ${d.ratio}`);
    // o mesmo som nas duas: ninguém vence
    const same = auto.decideByLevel([{ target: 'a1', levels: lv(0, 5, 0), offset: 0 }, { target: 'a2', levels: lv(0, 5, 0), offset: 0 }], 0, 10);
    assert.equal(same.decided, 0);
  });

  await check('regras: estalo e plano curto são absorvidos, troca rápida vira plano aberto, corte entra antes da fala', async () => {
    const bins = s => Math.round(s / auto.BIN);
    const seq = parts => parts.flatMap(([sec, who]) => new Array(bins(sec)).fill(who));
    // A 6 s · B 0,2 s (estalo) · A 4 s · silêncio 2 s · B 5 s · A 1 s · B 1 s · A 1 s · B 6 s
    const want = seq([[6, 'a'], [0.2, 'b'], [4, 'a'], [2, null], [5, 'b'], [1, 'a'], [1, 'b'], [1, 'a'], [6, 'b']]);
    const plain = auto.shotsFrom(want, 100, { minShot: 1.5, lead: 0.15 });
    assert.deepEqual(plain.map(s => s.angle), ['a', 'b'], 'sem plano aberto, as trocas de 1 s somem');
    near(plain[0].start, 100, 0.001); near(plain[0].end, 100 + 12.2 - 0.15, 0.051, 'o silêncio fica com quem falava e o corte antecipa');
    near(plain[1].end, 100 + 26.2, 0.051);
    const wide = auto.shotsFrom(want, 0, { minShot: 1.5, lead: 0, wide: 'w' });
    assert.deepEqual(wide.map(s => s.angle), ['a', 'b', 'w', 'b']);
    near(wide[2].start, 17.2, 0.051); near(wide[2].end, 20.2, 0.051);
    const fast = auto.shotsFrom(want, 0, { minShot: 0.8, lead: 0 });
    assert.deepEqual(fast.map(s => s.angle), ['a', 'b', 'a', 'b', 'a', 'b'], 'ritmo rápido mantém as trocas de 1 s');
    assert.deepEqual(auto.shotsFrom([null, null], 0), []);
  });

  await check('regras: a boca mais ativa durante a fala diz qual câmera é de cada pessoa', async () => {
    const fps = 10, len = 200;
    const turns = [{ start: 0, end: 6, speaker: 'S1' }, { start: 6, end: 12, speaker: 'S2' }, { start: 12, end: 16, speaker: 'S1' }, { start: 16, end: 20, speaker: 'S2' }];
    const act = who => Float32Array.from({ length: len }, (_, i) => (turns.find(t => i / fps >= t.start && i / fps < t.end).speaker === who ? 2.5 : 0.6));
    // a câmera a1 mostra quem é S2 e a a2 mostra S1
    const m = auto.mapByMouth(turns, ['S1', 'S2'], [act('S2'), act('S1')], fps, ['a1', 'a2']);
    assert.deepEqual(m.map, { S1: 'a2', S2: 'a1' });
    assert.ok(m.margin > 0.3 && m.agreement > 0.9, `margem ${m.margin}, concordância ${m.agreement}`);
    const flat = auto.mapByMouth(turns, ['S1', 'S2'], [new Float32Array(len).fill(1), new Float32Array(len).fill(1)], fps, ['a1', 'a2']);
    assert.ok(flat.margin < 0.08, 'bocas iguais não decidem');
  });

  const v1 = voice(1, 120), v2 = voice(2, 210);
  const video = (name, color, seconds, audio) => {
    const out = path.join(OUT, name);
    execFileSync(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=30:d=${seconds}`, '-i', audio, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-b:a', '96k', '-shortest', out]);
    return out;
  };
  // câmera A perto da pessoa 1 (vermelho); B perto da 2 (azul), começa aos 3 s da cena; W plano aberto (verde);
  // C e D ouvem o mesmo som (amarelo e magenta)
  const files = [
    video('camA.mp4', 'red', 40, wav(path.join(OUT, 'a.wav'), heard(v1, v2, 0.8, 0.12))),
    video('camB.mp4', 'blue', 37, wav(path.join(OUT, 'b.wav'), heard(v1, v2, 0.12, 0.8, 3))),
    video('camW.mp4', 'green', 40, wav(path.join(OUT, 'w.wav'), heard(v1, v2, 0.4, 0.4))),
    video('camC.mp4', 'yellow', 40, wav(path.join(OUT, 'c.wav'), heard(v1, v2, 0.5, 0.5, 0, 0))),
    video('camD.mp4', 'magenta', 40, wav(path.join(OUT, 'c.wav'), heard(v1, v2, 0.5, 0.5, 0, 0)))
  ];

  const project = async (title, clips) => {
    const pid = storage.createProject({ title, format: '16:9', resolution: '1080p', fps: 30 }).id;
    for (const f of files) await media.importLocalMedia(pid, f, { targetName: path.basename(f), proxy: false });
    const tl = te.getTimeline(pid);
    const main = tl.tracks.find(t => t.id === 'v1') ? 'v1' : tl.tracks.find(t => t.type === 'video').id;
    const overlays = tl.tracks.filter(t => t.type === 'overlay').map(t => t.id);
    const ops = [];
    clips.forEach(([id, mediaName, start, duration], i) => {
      let trackId = i === 0 ? main : overlays[i - 1];
      if (!trackId) { trackId = `ovx${i}`; ops.push({ type: 'addTrack', trackId, trackType: 'overlay', name: `Câmera ${i + 1}` }); }
      ops.push({ type: 'addClip', clipId: id, mediaName, trackId, start, duration });
    });
    te.applyOperations(pid, ops, { client: 'teste' });
    const made = await mcs.createMulticam(pid, { clipIds: clips.map(c => c[0]), sync: 'position', audio: 'a1' }, { client: 'teste' });
    return { pid, made };
  };
  const pieces = pid => te.getTimeline(pid).clips.filter(c => c.multicam && !c.multicam.audio).sort((a, b) => a.start - b.start);
  const colour = async (pid, t) => {
    const { canvas } = await fe.renderStill(pid, te.getTimeline(pid), t, { width: 320, format: 'png' });
    const d = canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    const hi = v => v > 150, lo = v => v < 100;
    return hi(d[0]) && lo(d[1]) && lo(d[2]) ? 'vermelho' : lo(d[0]) && lo(d[1]) && hi(d[2]) ? 'azul' : lo(d[0]) && d[1] > 90 && lo(d[2]) ? 'verde' : hi(d[0]) && hi(d[1]) && lo(d[2]) ? 'amarelo' : hi(d[0]) && lo(d[1]) && hi(d[2]) ? 'magenta' : `${d[0]},${d[1]},${d[2]}`;
  };

  const two = await project('QA multicam automático', [['A', 'camA.mp4', 0, 40], ['B', 'camB.mp4', 3, 37]]);
  await check('pelo volume: o quadro mostra a câmera de quem fala; a interjeição e as trocas de 1 s não cortam', async () => {
    const before = te.getTimeline(two.pid).revision;
    const dry = await auto.autoSwitch(two.pid, { multicamId: two.made.multicamId, dryRun: true }, { client: 'teste' });
    assert.equal(dry.applied, false);
    assert.equal(te.getTimeline(two.pid).revision, before, 'dryRun não mexe na timeline');
    const r = await auto.autoSwitch(two.pid, { multicamId: two.made.multicamId }, { client: 'teste' });
    assert.equal(r.method, 'level');
    assert.ok(r.decided >= 0.8, `decidiu ${r.decided}`);
    assert.deepEqual(r.shots.map(s => s.angle), ['a1', 'a2', 'a1', 'a2'], JSON.stringify(r.shots));
    assert.equal(r.cuts, 3);
    near(r.shots[0].end, 8, 0.45, 'primeira troca'); near(r.shots[1].end, 26, 0.45, 'volta para a pessoa 1'); near(r.shots[2].end, 36, 0.6, 'depois do silêncio');
    assert.ok(r.shots[0].end <= 8.1, 'o corte não entra atrasado na fala');
    assert.deepEqual(pieces(two.pid).map(c => c.multicam.angle), ['a1', 'a2', 'a1', 'a2']);
    for (const [t, want] of [[4, 'vermelho'], [11, 'azul'], [14.5, 'azul'], [18, 'azul'], [24.5, 'azul'], [30, 'vermelho'], [35, 'vermelho'], [38, 'azul']]) assert.equal(await colour(two.pid, t), want, `aos ${t} s`);
    const again = await auto.autoSwitch(two.pid, { multicamId: two.made.multicamId }, { client: 'teste' });
    assert.equal(again.applied, false, 'rodar de novo não corta nada');
    te.undo(two.pid, { client: 'teste' });
    assert.deepEqual(pieces(two.pid).map(c => [c.id, c.multicam.angle, c.duration]), [['A', 'a1', 40]], 'uma edição só para desfazer');
  });

  await check('ritmo rápido mantém as trocas de 1 s; faixa travada é recusada', async () => {
    const r = await auto.autoSwitch(two.pid, { clipId: 'A', minShot: 0.8 }, { client: 'teste' });
    assert.ok(r.cuts >= 7, `${r.cuts} cortes`);
    assert.equal(await colour(two.pid, 22.5), 'vermelho');
    assert.equal(await colour(two.pid, 23.5), 'azul');
    te.undo(two.pid, { client: 'teste' });
    const track = pieces(two.pid)[0].trackId;
    te.applyOperations(two.pid, [{ type: 'updateTrack', trackId: track, locked: true }], { client: 'teste' });
    await assert.rejects(auto.autoSwitch(two.pid, { multicamId: two.made.multicamId }, { client: 'teste' }), /travada|velocidade/);
    te.applyOperations(two.pid, [{ type: 'updateTrack', trackId: track, locked: false }], { client: 'teste' });
  });

  await check('a câmera que ainda não gravava não é usada', async () => {
    // a pessoa 2 abre a cena nesta versão: troca-se quem está perto de cada câmera (A ouve a 2, B ouve a 1)
    const swap = await project('QA câmera atrasada', [['A', 'camB.mp4', 3, 37], ['B', 'camA.mp4', 0, 40]]);
    // referência = camB (começa aos 3 s da cena); a outra câmera cobre a cena inteira: tudo disponível
    const r = await auto.autoSwitch(swap.pid, { multicamId: swap.made.multicamId }, { client: 'teste' });
    assert.equal(r.method, 'level');
    assert.equal(await colour(swap.pid, 3 + 1), 'vermelho');   // cena 4 s: pessoa 1, câmera vermelha (a2 aqui)
    assert.equal(await colour(swap.pid, 3 + 8), 'azul');       // cena 11 s: pessoa 2
    // agora só o começo: um trecho da câmera A original antes de a B existir
    const early = await project('QA antes da câmera 2', [['A', 'camA.mp4', 0, 40], ['B', 'camB.mp4', 3, 37]]);
    te.applyOperations(early.pid, [{ type: 'split', clipId: 'A', at: 2.5, newClipId: 'A2' }], { client: 'teste' });
    const e = await auto.autoSwitch(early.pid, { multicamId: early.made.multicamId, clipIds: ['A'] }, { client: 'teste' });
    assert.equal(e.applied, false, 'no trecho em que só uma câmera grava não há o que trocar');
    assert.equal(pieces(early.pid)[0].multicam.angle, 'a1');
  });

  await check('com plano aberto: a troca rápida de falas fica no plano aberto, que não entra na disputa de volume', async () => {
    const three = await project('QA plano aberto', [['A', 'camA.mp4', 0, 40], ['B', 'camB.mp4', 3, 37], ['W', 'camW.mp4', 0, 40]]);
    const id = Object.fromEntries(three.made.angles.map(a => [a.mediaName, a.id]));
    const [a1, a2, a3] = [id['camA.mp4'], id['camB.mp4'], id['camW.mp4']];
    const r = await auto.autoSwitch(three.pid, { multicamId: three.made.multicamId, wide: a3 }, { client: 'teste' });
    assert.equal(r.method, 'level');
    assert.deepEqual(r.shots.map(s => s.angle), [a1, a2, a3, a1, a2], JSON.stringify(r.shots));
    near(r.shots[2].start, 22, 0.5); near(r.shots[2].end, 26, 0.5);
    assert.equal(await colour(three.pid, 24), 'verde');
    assert.equal(await colour(three.pid, 14.5), 'azul', 'uma interjeição sozinha não chama o plano aberto');
    await assert.rejects(auto.autoSwitch(three.pid, { multicamId: three.made.multicamId, wide: 'a9' }, { client: 'teste' }), /Plano aberto/);
  });

  await check('câmeras com o mesmo som: valem os turnos de fala, com a câmera de cada pessoa informada', async () => {
    const same = await project('QA mesmo som', [['A', 'camC.mp4', 0, 40], ['B', 'camD.mp4', 0, 40]]);
    await assert.rejects(auto.autoSwitch(same.pid, { multicamId: same.made.multicamId, method: 'level' }, { client: 'teste' }), /Não há fala|volume/);
    speakerTurns.set(same.pid, { mediaName: 'camC.mp4', turns: TURNS.filter(t => t[2]).map(([start, end, sp]) => ({ start, end, speaker: `S${sp}` })) });
    // sem dizer qual câmera é de quem (e sem rosto nestas imagens), o erro pede o mapa
    await assert.rejects(auto.autoSwitch(same.pid, { multicamId: same.made.multicamId }, { client: 'teste' }), /map/);
    const r = await auto.autoSwitch(same.pid, { multicamId: same.made.multicamId, map: { S1: 'a2', S2: 1 }, lead: 0 }, { client: 'teste' });
    assert.equal(r.method, 'speakers');
    assert.deepEqual(r.map, { S1: 'a2', S2: 'a1' });
    assert.deepEqual(r.shots.map(s => s.angle), ['a2', 'a1', 'a2', 'a1']);
    near(r.shots[0].end, 8, 0.07); near(r.shots[1].end, 26, 0.07); near(r.shots[2].end, 36, 0.07);
    assert.equal(await colour(same.pid, 4), 'magenta');
    assert.equal(await colour(same.pid, 11), 'amarelo');
    assert.ok(r.notes.some(n => /não separa/.test(n)), 'diz por que o volume não serviu');
  });

  console.log(`verify-multicam-auto: ${passed} verificações ok`);
})().catch(err => { console.error('verify-multicam-auto FALHOU:', err); process.exit(1); });
