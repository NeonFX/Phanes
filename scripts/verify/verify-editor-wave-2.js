#!/usr/bin/env node
'use strict';
/**
 * Onda 2 dos editores pagos baratos, medida no que sai:
 * - recursos opcionais: pedem confirmação, recusam arquivo adulterado sem deixar resto, instalam e removem;
 * - batidas: encaixar a seleção move só os cortes escolhidos e desliza clipes de outras faixas até a batida;
 * - música ajustada ao vídeo: corta ou repete compassos inteiros e termina exatamente no fim do vídeo;
 * - separar voz e música (com o recurso instalado): a voz perde o bumbo, o instrumental fica com ele;
 * - outros formatos: versões irmãs no formato certo, mídias sem cópia, refazer troca a versão antiga;
 * - recorte de fundo (com o recurso instalado).
 * Storage temporário; nenhuma chamada à internet. Os modelos vêm de CREATIVE_STUDIO_ADDON_SOURCE (ou .qa/addons-cache)
 * quando existem; sem eles, as partes que dependem de modelo são puladas e o script diz quais.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-wave2-'));
const ROOT = path.join(__dirname, '../..');
const CACHE = process.env.CREATIVE_STUDIO_ADDON_SOURCE || path.join(ROOT, '.qa', 'addons-cache');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_ADDONS_DIR = path.join(OUT, 'addons');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const { storage, timelineEngine: te, mediaService: media } = require('../../src/core');
const addons = require('../../src/core/addons');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');

const caps = getToolCapabilities();
const ffmpeg = caps.ffmpeg.path;
const ffprobe = caps.ffprobe?.path || ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
function run(bin, args, raw = false) {
  const r = spawnSync(bin, args, { windowsHide: true, encoding: raw ? undefined : 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || String(r.stderr));
  return r.stdout;
}
const duration = file => Number(run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).trim());
/** Energia RMS de uma banda (filtro passa-banda do FFmpeg). */
function bandRms(file, lo, hi, start = 1, dur = 6) {
  const pcm = run(ffmpeg, ['-v', 'error', '-ss', String(start), '-i', file, '-t', String(dur), '-ac', '1', '-ar', '16000', '-af', `highpass=f=${lo},lowpass=f=${hi}`, '-f', 'f32le', 'pipe:1'], true);
  let s = 0; const n = Math.floor(pcm.length / 4);
  for (let i = 0; i < n; i++) { const v = pcm.readFloatLE(i * 4); s += v * v; }
  return Math.sqrt(s / Math.max(1, n));
}
/** WAV estéreo 48 kHz float a partir de uma função f(t) → amostra. */
function writeWav(file, seconds, f) {
  const sr = 48000, n = Math.round(seconds * sr), data = Buffer.alloc(n * 8);
  for (let i = 0; i < n; i++) { const v = Math.max(-1, Math.min(1, f(i / sr))); data.writeFloatLE(v, i * 8); data.writeFloatLE(v, i * 8 + 4); }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 8, 28); h.writeUInt16LE(8, 32); h.writeUInt16LE(32, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}
const TAU = 2 * Math.PI;
// 120 BPM: bumbo em toda batida, acorde que muda a cada compasso num ciclo de 4 compassos (8 s)
const CHORDS = [[220, 277, 330], [247, 311, 370], [196, 247, 294], [175, 220, 262]];
const kick = t => { const b = t % 0.5; return b < 0.25 ? Math.sin(TAU * (55 + 60 * Math.exp(-b * 30)) * b) * Math.exp(-b * 14) : 0; };
const pad = t => CHORDS[Math.floor(t / 2) % 4].reduce((s, hz) => s + Math.sin(TAU * hz * t) + 0.3 * Math.sin(TAU * 2 * hz * t), 0) / 8;
const music = t => 0.55 * kick(t) + 0.35 * pad(t) * Math.min(1, t * 4);
// "voz": f0 com vibrato, harmônicos com formantes e sílabas de 4 Hz
const voice = t => {
  const f0 = 170 + 25 * Math.sin(TAU * 0.7 * t) + 4 * Math.sin(TAU * 5.5 * t);
  const syl = Math.max(0, Math.sin(TAU * 3.7 * t)) ** 0.6 * (Math.floor(t / 2.3) % 3 === 2 ? 0.15 : 1);
  const bell = (x, c, w) => Math.exp(-(((x - c) / w) ** 2));
  let s = 0; const ph = TAU * f0 * t;
  for (let k = 1; k <= 18; k++) { const hz = f0 * k; const g = bell(hz, 700, 260) + 0.7 * bell(hz, 1200, 300) + 0.4 * bell(hz, 2600, 500); s += g * Math.sin(ph * k) / k ** 0.3; }
  return 0.22 * s * syl;
};

/** Fala pelo narrador do Windows (System.Speech, offline). false fora do Windows ou sem voz instalada. */
function speak(outWav, text) {
  if (process.platform !== 'win32') return false;
  const ps1 = path.join(OUT, `tts-${path.basename(outWav, '.wav')}.ps1`);
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  fs.writeFileSync(ps1, ['$ErrorActionPreference = "Stop"', 'Add-Type -AssemblyName System.Speech', '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    `$s.SetOutputToWaveFile(${JSON.stringify(outWav)})`, `$s.Speak([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${JSON.stringify(b64)})))`, '$s.SetOutputToNull()', '$s.Dispose()'].join('\r\n'));
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, encoding: 'utf8' });
  return r.status === 0 && fs.existsSync(outWav) && fs.statSync(outWav).size > 10000;
}
const pcm16k = (file, dur = 9) => { const b = run(ffmpeg, ['-v', 'error', '-i', file, '-t', String(dur), '-ac', '1', '-ar', '16000', '-af', 'apad', '-f', 'f32le', 'pipe:1'], true); return Array.from({ length: Math.floor(b.length / 4) }, (_, i) => b.readFloatLE(i * 4)); };
/** SDR (dB) da estimativa contra a referência, com ganho ótimo. */
function sdr(refFile, estFile) {
  const a = pcm16k(refFile), b = pcm16k(estFile), n = Math.min(a.length, b.length);
  let ab = 0, bb = 0, aa = 0;
  for (let i = 0; i < n; i++) { ab += a[i] * b[i]; bb += b[i] * b[i]; aa += a[i] * a[i]; }
  const g = ab / Math.max(1e-12, aa);
  let err = 0; for (let i = 0; i < n; i++) { const e = b[i] - g * a[i]; err += e * e; }
  return 10 * Math.log10((g * g * aa) / Math.max(1e-12, err));
}

let passed = 0;
const skipped = [];
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const hasCache = name => fs.existsSync(path.join(CACHE, name));

async function videoProject(title, seconds = 12) {
  const v = path.join(OUT, `${title}.mp4`);
  if (!fs.existsSync(v)) run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=320x180:r=30:d=${seconds}`, '-f', 'lavfi', '-i', `sine=f=300:d=${seconds}`, '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', v]);
  const p = storage.createProject({ title });
  await media.importLocalMedia(p.id, v, { targetName: 'cena.mp4', proxy: false });
  te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'v', mediaName: 'cena.mp4', trackId: 'v1', duration: seconds }], { client: 'verify' });
  return p;
}

(async () => {
  console.log('verify-editor-wave-2: onda 2 (recursos opcionais, batidas, música, voz, formatos, recorte)');

  await check('recursos opcionais: confirmação, arquivo adulterado descartado, instalar e remover', async () => {
    const all = addons.addonStatus();
    assert.deepEqual(all.addons.map(a => a.id).sort(), ['cutout', 'faces', 'objects', 'search', 'stems']);
    assert.ok(all.addons.every(a => a.state === 'absent' && a.bytes > 1e5 && a.license && a.sources.length));
    assert.equal(addons.installAddon('stems', {}).code, 'CONFIRMATION_REQUIRED');
    assert.throws(() => addons.addonPath('stems', 'Kim_Vocal_2.onnx'), e => e.code === 'ADDON_MISSING' && e.status === 412);
    // fonte com o arquivo errado: a instalação falha e não deixa nada pela metade
    const fake = path.join(OUT, 'fake-source');
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(fake, 'Kim_Vocal_2.onnx'), Buffer.alloc(4096, 7));
    process.env.CREATIVE_STUDIO_ADDON_SOURCE = fake;
    addons.installAddon('stems', { confirm: true });
    assert.throws(() => addons.installAddon('cutout', { confirm: true }), e => e.code === 'ADDON_BUSY');
    const st = await addons.waitAddonInstall('stems');
    assert.equal(st.state, 'failed');
    assert.ok(!fs.existsSync(path.join(addons.addonsDir(), 'stems', 'Kim_Vocal_2.onnx')), 'arquivo ruim apagado');
    assert.ok(!addons.addonReady('stems'));
    delete process.env.CREATIVE_STUDIO_ADDON_SOURCE;
  });

  if (hasCache('Kim_Vocal_2.onnx')) {
    await check('recurso de voz: instala da pasta local, aparece pronto e sai sem resto', async () => {
      process.env.CREATIVE_STUDIO_ADDON_SOURCE = CACHE;
      addons.installAddon('stems', { confirm: true });
      const st = await addons.waitAddonInstall('stems');
      assert.equal(st.state, 'ready', JSON.stringify(st));
      assert.ok(fs.existsSync(addons.addonPath('stems', 'Kim_Vocal_2.onnx')));
      assert.equal(addons.removeAddon('stems', {}).code, 'CONFIRMATION_REQUIRED');
      addons.removeAddon('stems', { confirm: true });
      assert.equal(addons.addonStatus('stems').state, 'absent');
      assert.ok(!fs.existsSync(path.join(addons.addonsDir(), 'stems')));
    });
  } else skipped.push('instalar o recurso de voz (sem Kim_Vocal_2.onnx na pasta local)');

  await check('batidas: encaixar a seleção move só os cortes escolhidos e desliza o texto até a batida', async () => {
    const p = storage.createProject({ title: 'beats' });
    const img = path.join(OUT, 'quadro.png');
    run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=160x90', '-frames:v', '1', img]);
    await media.importLocalMedia(p.id, img, { targetName: 'quadro.png', proxy: false });
    te.applyOperations(p.id, [
      { type: 'addMedia', clipId: 'a', mediaName: 'quadro.png', trackId: 'v1', start: 0, duration: 2.13 },
      { type: 'addMedia', clipId: 'b', mediaName: 'quadro.png', trackId: 'v1', start: 2.13, duration: 1.9 },
      { type: 'addMedia', clipId: 'c', mediaName: 'quadro.png', trackId: 'v1', start: 4.03, duration: 2 },
      { type: 'addText', clipId: 't', text: 'oi', start: 1.38, duration: 1 },
      { type: 'setSettings', beatGrid: { bpm: 120, offset: 0, barPhase: 2 } }
    ], { client: 'verify' });
    assert.equal(te.getTimeline(p.id).settings.beatGrid.barPhase, 2, 'grade guarda o 1 do compasso');
    const { montage } = require('../../src/core/direction/montage');
    const r = montage.snap(p.id, { clipIds: ['b', 't'] });
    const tl = te.getTimeline(p.id), at = id => tl.clips.find(c => c.id === id);
    assert.equal(r.moved, 2, JSON.stringify(r));
    assert.equal(at('b').start, 2, 'corte de b foi para a batida');
    assert.equal(at('c').start, 4.03, 'corte de c (fora da seleção) ficou');
    assert.equal(at('t').start, 1.5, 'texto deslizou até a batida');
    assert.equal(at('t').duration, 1, 'texto mantém a duração');
  });

  await check('música ajustada ao vídeo: corta e repete compassos e termina no fim exato', async () => {
    const p = await videoProject('fit', 37.3);
    const wav = path.join(OUT, 'trilha.wav');
    writeWav(wav, 60, music);
    await media.importLocalMedia(p.id, wav, { targetName: 'trilha.wav', proxy: false });
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'm', mediaName: 'trilha.wav', trackId: 'a1', start: 0, duration: 60 }], { client: 'verify' });
    const { fitMusic } = require('../../src/core/audio/music-fit');
    const dry = await fitMusic(p.id, 'm', { dryRun: true });
    assert.equal(dry.mode, 'cut');
    assert.ok(Math.abs(dry.bpm - 120) < 2, `bpm ${dry.bpm}`);
    assert.equal(te.getTimeline(p.id).clips.filter(c => c.trackId === 'a1').length, 1, 'dryRun não mexe');
    const r = await fitMusic(p.id, 'm');
    let parts = te.getTimeline(p.id).clips.filter(c => c.musicFit?.group === r.group).sort((a, b) => a.start - b.start);
    const end = parts.at(-1).start + parts.at(-1).duration;
    assert.ok(Math.abs(end - 37.3) < 0.01, `termina em ${end}`);
    assert.ok(parts.length >= 2, 'um salto no meio');
    // o salto pula compassos inteiros (múltiplos de 2 s a 120 BPM)
    const jump = parts[1].inPoint - (parts[0].inPoint + parts[0].duration);
    assert.ok(Math.abs(jump / 2 - Math.round(jump / 2)) < 0.06, `salto de ${jump.toFixed(3)} s não é compasso inteiro`);
    // vídeo mais longo que a música: repete e refaz a partir do grupo
    te.applyOperations(p.id, [{ type: 'trim', clipId: 'v', duration: 37.3 }, { type: 'addMedia', clipId: 'v2', mediaName: 'cena.mp4', trackId: 'v1', start: 37.3, duration: 37.3 }], { client: 'verify' });
    const r2 = await fitMusic(p.id, parts[1].id);
    assert.equal(r2.mode, 'loop');
    parts = te.getTimeline(p.id).clips.filter(c => c.musicFit?.group === r2.group).sort((a, b) => a.start - b.start);
    assert.equal(te.getTimeline(p.id).clips.filter(c => c.musicFit && c.musicFit.group !== r2.group).length, 0, 'o ajuste antigo saiu');
    const end2 = parts.at(-1).start + parts.at(-1).duration;
    assert.ok(Math.abs(end2 - 74.6) < 0.01, `termina em ${end2}`);
    assert.ok(parts.every((c, i) => i === 0 || Math.abs(c.start - (parts[i - 1].start + parts[i - 1].duration)) < 0.002), 'segmentos colados');
  });

  if (hasCache('Kim_Vocal_2.onnx')) {
    await check('separar voz e música: a voz perde o bumbo, o instrumental fica com ele; Original volta', async () => {
      process.env.CREATIVE_STUDIO_ADDON_SOURCE = CACHE;
      addons.installAddon('stems', { confirm: true });
      assert.equal((await addons.waitAddonInstall('stems')).state, 'ready');
      const p = storage.createProject({ title: 'stems' });
      // voz de verdade (narrador do Windows, offline) sobre a trilha; fora do Windows, a "voz" sintética
      const musicWav = path.join(OUT, 'so-musica.wav'), speechWav = path.join(OUT, 'fala.wav'), wav = path.join(OUT, 'mix.wav');
      writeWav(musicWav, 10, t => music(t) * 0.7);
      const spoke = speak(speechWav, 'Hoje eu vou mostrar como separar a voz da música. É rápido, funciona no computador e não precisa de internet. Primeiro escolha o clipe, depois clique em só a voz.');
      if (!spoke) writeWav(speechWav, 10, voice);
      run(ffmpeg, ['-v', 'error', '-y', '-i', speechWav, '-i', musicWav, '-filter_complex', '[0:a]aresample=48000,apad[s];[s][1:a]amix=inputs=2:normalize=0:duration=shortest', '-t', '10', '-c:a', 'pcm_f32le', wav]);
      await media.importLocalMedia(p.id, wav, { targetName: 'mix.wav', proxy: false });
      te.applyOperations(p.id, [{ type: 'addMedia', clipId: 's', mediaName: 'mix.wav', trackId: 'a1', start: 0, duration: 10 }], { client: 'verify' });
      const { stemsService } = require('../../src/core/audio/stems-service');
      const r = await stemsService.applyStems(p.id, 's', { keep: 'both' });
      const raw = storage.projectPaths(p.id).raw;
      const v = path.join(raw, r.voice), m = path.join(raw, r.music);
      assert.ok(Math.abs(duration(v) - 10) < 0.15 && Math.abs(duration(m) - 10) < 0.15);
      const kickV = bandRms(v, 30, 120), kickM = bandRms(m, 30, 120);
      assert.ok(kickM > kickV * 4, `bumbo: instrumental ${kickM.toFixed(4)} × voz ${kickV.toFixed(4)}`);
      if (spoke) {
        // relação sinal/distorção contra as partes que entraram na mistura
        const sdrV = sdr(speechWav, v), sdrM = sdr(musicWav, m);
        assert.ok(sdrV > 8, `voz separada com SDR ${sdrV.toFixed(1)} dB`);
        assert.ok(sdrM > 8, `instrumental com SDR ${sdrM.toFixed(1)} dB`);
        console.log(`      SDR voz ${sdrV.toFixed(1)} dB · instrumental ${sdrM.toFixed(1)} dB`);
      }
      let tl = te.getTimeline(p.id);
      const s = tl.clips.find(c => c.id === 's');
      assert.equal(s.mediaName, r.voice); assert.equal(s.stemOf.part, 'voice');
      assert.ok(tl.clips.some(c => c.mediaName === r.music && c.stemOf?.part === 'music' && c.trackId !== 'a1'), 'instrumental em outra faixa');
      const names = (await media.listMedia(p.id)).map(x => x.displayName || x.name);
      assert.ok(names.some(n => /^Voz · /.test(n)) && names.some(n => /^Instrumental · /.test(n)), names.join(', '));
      // separar de novo reaproveita os arquivos
      const t0 = Date.now(); await stemsService.separate(p.id, 'mix.wav'); assert.ok(Date.now() - t0 < 1500, 'cache');
      await stemsService.applyStems(p.id, 's', { keep: 'original' });
      tl = te.getTimeline(p.id);
      assert.equal(tl.clips.find(c => c.id === 's').mediaName, 'mix.wav');
      assert.ok(!tl.clips.find(c => c.id === 's').stemOf);
    });
  } else skipped.push('separar voz e música (sem o modelo de voz)');

  await check('outros formatos: versões 9:16 e 4:5 irmãs, mídia sem cópia, refazer troca a antiga', async () => {
    const p = await videoProject('fmt', 6);
    const img = path.join(OUT, 'quadro.png');
    await media.importLocalMedia(p.id, img, { targetName: 'quadro.png', proxy: false });
    te.applyOperations(p.id, [{ type: 'addMedia', clipId: 'i', mediaName: 'quadro.png', trackId: 'v1', start: 6, duration: 2 }], { client: 'verify' });
    storage.updateProject(p.id, { folder: 'Clientes' });
    const { formatVersions } = require('../../src/core/production/format-versions');
    assert.throws(() => formatVersions.start(p.id, ['16:9']), e => e.code === 'NO_FORMATS');
    formatVersions.start(p.id, ['9:16', '4:5', '16:9']);
    assert.throws(() => formatVersions.start(p.id, ['1:1']), e => e.code === 'BUSY');
    const st = await formatVersions.wait(p.id);
    assert.equal(st.state, 'done', JSON.stringify(st.error));
    assert.deepEqual(st.versions.map(v => v.format).sort(), ['4:5', '9:16']);
    const dims = { '9:16': [1080, 1920], '4:5': [1080, 1350] };
    for (const v of st.versions) {
      const vp = storage.getProject(v.projectId), vt = te.getTimeline(v.projectId);
      assert.equal(vp.format, v.format); assert.equal(vp.formatOf.projectId, p.id); assert.equal(vp.folder, 'Clientes');
      assert.deepEqual([vt.settings.width, vt.settings.height], dims[v.format]);
      assert.equal(vt.clips.find(c => c.id === 'i').transform?.fit, 'cover', 'imagem cobre o quadro');
      // mesma mídia, sem dobrar no disco (hard link quando o sistema deixa)
      const a = path.join(storage.projectPaths(p.id).raw, 'cena.mp4'), b = path.join(storage.projectPaths(v.projectId).raw, 'cena.mp4');
      assert.equal(fs.statSync(a).size, fs.statSync(b).size);
      if (process.platform === 'win32' || process.platform === 'linux') assert.ok(fs.statSync(b).nlink >= 2, 'hard link');
      assert.throws(() => formatVersions.start(v.projectId, ['1:1']), e => e.code === 'IS_VERSION');
    }
    assert.equal(te.getTimeline(p.id).settings.aspectRatio, '16:9', 'original intacto');
    const old = st.versions.find(v => v.format === '9:16').projectId;
    formatVersions.start(p.id, ['9:16']);
    const st2 = await formatVersions.wait(p.id);
    assert.equal(st2.versions.length, 2);
    assert.notEqual(st2.versions.find(v => v.format === '9:16').projectId, old);
    assert.ok(!storage.getProject(old), 'versão antiga saiu');
  });

  await check('fixar num objeto: o texto anda e cresce com ele, guarda a distância; refazer sem tamanho e soltar limpam', async () => {
    // quadrado xadrez que anda 60 px/s e cresce de 60 para 120 px em 4 s, sobre fundo com textura fixa
    const vid = path.join(OUT, 'quadrado.mp4');
    const half = '(30+T*7.5)', cx = '(160+T*60)';
    run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `nullsrc=s=640x360:r=30:d=4,geq=lum='if(lt(abs(X-${cx}),${half})*lt(abs(Y-180),${half}),if(mod(floor((X-${cx}+${half})/(${half}/2))+floor((Y-180+${half})/(${half}/2)),2),235,20),90+40*sin(X/7)*cos(Y/9))':cb=128:cr=128`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vid]);
    const p = storage.createProject({ title: 'pin' });
    await media.importLocalMedia(p.id, vid, { targetName: 'quadrado.mp4', proxy: false });
    // texto 240 px (no 1080p) acima do quadrado no instante 1 s
    te.applyOperations(p.id, [
      { type: 'addMedia', clipId: 'v', mediaName: 'quadrado.mp4', trackId: 'v1', start: 0, duration: 4 },
      { type: 'addText', clipId: 't', text: 'olha', start: 0.5, duration: 3 },
      { type: 'setTransform', clipId: 't', transform: { x: -300, y: -240 } }
    ], { client: 'verify' });
    const { motionTrack } = require('../../src/core/vision/motion-track');
    const C = require('../../src/engine/compositor');
    const r = await motionTrack.pin(p.id, { clipId: 't', rect: [182.5 / 640, 142.5 / 360, 75 / 640, 75 / 360], time: 1, followScale: true });
    assert.ok(r.covers > 0.9 && r.followScale, JSON.stringify(r));
    let clip = te.getTimeline(p.id).clips.find(c => c.id === 't');
    assert.equal(clip.pin.trackId, r.trackId); assert.equal(clip.pin.hostClipId, 'v'); assert.deepEqual(clip.pin.offset, [0, -240]);
    for (const T of [1, 2, 3]) {
      const lt = T - 0.5, ex = (160 + T * 60 - 320) * 3, es = (30 + T * 7.5) / 37.5;
      const x = C.prop(clip, 'x', lt), s = C.prop(clip, 'scale', lt), y = C.prop(clip, 'y', lt);
      assert.ok(Math.abs(x - ex) < 40, `x em ${T}s: ${x.toFixed(0)} (esperado ${ex})`);
      assert.ok(Math.abs(s / es - 1) < 0.1, `escala em ${T}s: ${s.toFixed(3)} (esperado ${es.toFixed(3)})`);
      assert.ok(Math.abs(y - -240 * s) < 30, `distância acompanha o tamanho em ${T}s: y ${y.toFixed(0)}`);
    }
    await motionTrack.repin(p.id, 't', { followScale: false });
    clip = te.getTimeline(p.id).clips.find(c => c.id === 't');
    assert.ok(!clip.keyframes.scale && clip.keyframes.x.length > 10 && clip.pin.followScale === false);
    motionTrack.unpin(p.id, 't');
    clip = te.getTimeline(p.id).clips.find(c => c.id === 't');
    assert.ok(!clip.pin && !clip.keyframes?.x && !clip.keyframes?.y);
    assert.throws(() => motionTrack.unpin(p.id, 't'), e => e.code === 'NOT_PINNED');
  });

  if (hasCache('isnet-general-use.onnx')) {
    await check('remover fundo: imagem e vídeo ganham alfa, o de baixo aparece no export, Fundo original volta', async () => {
      process.env.CREATIVE_STUDIO_ADDON_SOURCE = CACHE;
      addons.installAddon('cutout', { confirm: true });
      assert.equal((await addons.waitAddonInstall('cutout')).state, 'ready');
      // disco laranja sobre listras (imagem) e o mesmo disco andando (vídeo de 3 s)
      const disc = (cx, r) => `r='if(lt(hypot(X-${cx},Y-180),${r}),240,if(mod(floor(X/40),2),60,180))':g='if(lt(hypot(X-${cx},Y-180),${r}),140,if(mod(floor(Y/40),2),70,160))':b='if(lt(hypot(X-${cx},Y-180),${r}),30,120)'`;
      const img = path.join(OUT, 'disco.png'), vid = path.join(OUT, 'disco.mp4'), red = path.join(OUT, 'vermelho.png');
      run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=640x360,geq=${disc(320, 90)}`, '-frames:v', '1', img]);
      run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=640x360:r=30:d=3,geq=${disc('(200+T*80)', 80)}`, '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', vid]);
      run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0xff0000:s=640x360', '-frames:v', '1', red]);
      const p = storage.createProject({ title: 'cutout' });
      for (const [f, n] of [[img, 'disco.png'], [vid, 'disco.mp4'], [red, 'vermelho.png']]) await media.importLocalMedia(p.id, f, { targetName: n, proxy: false });
      te.applyOperations(p.id, [
        { type: 'addTrack', trackId: 'top', kind: 'video', name: 'Objeto', index: 0 },
        { type: 'addMedia', clipId: 'bg', mediaName: 'vermelho.png', trackId: 'v1', start: 0, duration: 4 },
        { type: 'addMedia', clipId: 'i', mediaName: 'disco.png', trackId: 'top', start: 0, duration: 2 },
        { type: 'addMedia', clipId: 'v', mediaName: 'disco.mp4', trackId: 'top', start: 2, duration: 2, inPoint: 0.5 }
      ], { client: 'verify' });
      const { cutoutService } = require('../../src/core/vision/cutout-service');
      assert.throws(() => cutoutService.start(p.id, 'nada'), e => e.code === 'CLIP_NOT_FOUND');
      const ri = await cutoutService.toggle(p.id, 'i');
      assert.ok(ri.cutout && /-sem-fundo-[a-f0-9]{8}\.png$/.test(ri.mediaName));
      cutoutService.start(p.id, 'v');
      const sv = await cutoutService.wait(p.id, 'v');
      assert.equal(sv.state, 'done', JSON.stringify(sv.error));
      const tl = te.getTimeline(p.id), cv = tl.clips.find(c => c.id === 'v');
      assert.ok(/-sem-fundo-[a-f0-9]{8}\.webm$/.test(cv.mediaName));
      assert.equal(cv.inPoint, 0.25, 'o mesmo quadro na tela: inPoint relativo ao trecho recortado');
      assert.equal(cv.cutoutOf.mediaName, 'disco.mp4');
      const listed = (await media.listMedia(p.id)).find(m => m.name === cv.mediaName);
      assert.match(listed.displayName, /^Sem fundo · /);
      assert.equal(media.needsProxy(listed), false, 'sem proxy (o H.264 perderia o alfa)');
      // export: o vermelho de baixo aparece onde era fundo; o disco continua laranja
      const { renderService } = require('../../src/core');
      const px = async t => {
        const still = await renderService.renderStill(p.id, t, { width: 640, format: 'png' });
        const f = path.join(OUT, `still-${t}.png`); fs.writeFileSync(f, still.buffer);
        const b = run(ffmpeg, ['-v', 'error', '-i', f, '-vf', 'scale=640:360', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], true);
        return (x, y) => [...b.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3)];
      };
      const a = await px(1);
      assert.ok(a(20, 20)[0] > 200 && a(20, 20)[1] < 60, `canto da imagem deveria ser o vermelho de baixo: ${a(20, 20)}`);
      assert.ok(a(320, 180)[1] > 100, `centro continua o disco: ${a(320, 180)}`);
      // no vídeo, t=3 da timeline = 1,5 s da origem: disco em x=320
      const b = await px(3);
      assert.ok(b(600, 40)[0] > 200 && b(600, 40)[1] < 60, `fundo do vídeo virou o vermelho: ${b(600, 40)}`);
      assert.ok(b(320, 180)[1] > 100 && b(320, 180)[0] > 200, `disco do vídeo no lugar: ${b(320, 180)}`);
      // de novo: fundo original, no mesmo trecho
      await cutoutService.toggle(p.id, 'v');
      const back = te.getTimeline(p.id).clips.find(c => c.id === 'v');
      assert.equal(back.mediaName, 'disco.mp4'); assert.equal(back.inPoint, 0.5); assert.ok(!back.cutoutOf);
      // e de novo sem fundo: reaproveita o arquivo
      const t0 = Date.now(); const again = await cutoutService.toggle(p.id, 'v');
      assert.ok(again.cached && Date.now() - t0 < 3000, 'cache');
    });
  } else skipped.push('remover fundo (sem o modelo ISNet)');

  console.log(`verify-editor-wave-2: ${passed} verificações ok${skipped.length ? ` · puladas: ${skipped.join('; ')}` : ''}`);
  fs.rmSync(OUT, { recursive: true, force: true });
})().catch(err => {
  console.error('verify-editor-wave-2 FALHOU:', err?.stack || err);
  try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
