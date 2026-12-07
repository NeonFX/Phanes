#!/usr/bin/env node
'use strict';
/**
 * Primeiro uso de quem acabou de comprar: modelo → envio → legendas → exportação → achar o arquivo. Confere o que o
 * percurso de 2026-12-07 achou e corrigiu:
 *   - o gancho do modelo "Vertical com legenda" aparece já no quadro 0 (antes entrava com fade e o modelo abria preto);
 *   - o progresso da transcrição mostra o nome da biblioteca, não o guardado ("m-<id>_tutorial.mp4"), e as linhas
 *     técnicas do worker ("Carregando faster-whisper small (cpu, int8)") não chegam à tela;
 *   - sem Faster-Whisper, o aviso aponta para o app (Configurações › Sistema), não para um comando de pip no .venv;
 *   - a contagem de quadros da exportação sai como a tela mostra ao lado ("1.184");
 *   - a prévia do vídeo exportado cabe inteira na caixa (o vertical saía cortado embaixo, com a barra de reprodução);
 *   - no app instalado, a exportação vai para Vídeos\Phanes (visível no Explorer e fora do que a desinstalação apaga);
 *     em testes e no servidor de desenvolvimento, continua no workspace.
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./lib/temp-dir');

const ROOT = path.resolve(__dirname, '../..');
const OUT = makeTempDir('cs-first-use-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';

const { storage, timelineEngine } = require(path.join(ROOT, 'src/core'));
const { mediaService } = require(path.join(ROOT, 'src/core/media/media-service'));
const { captionService, workerMessage } = require(path.join(ROOT, 'src/core/speech/caption-service'));
const { PROJECT_TEMPLATES } = require(path.join(ROOT, 'src/server/routes/editor'));
const compositor = require(path.join(ROOT, 'src/engine/compositor'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

(async () => {
  await check('modelo "Vertical com legenda": o gancho aparece inteiro no quadro 0', async () => {
    const tpl = PROJECT_TEMPLATES.find(t => t.id === 'vertical-captions');
    const project = storage.createProject({ title: 'Modelo', format: tpl.format, fps: tpl.fps, type: tpl.type });
    timelineEngine.applyOperations(project.id, tpl.operations, { client: 'verify' });
    const tl = timelineEngine.getTimeline(project.id);
    const hook = tl.clips.find(c => c.text === 'Gancho do vídeo');
    assert.ok(hook, 'o modelo cria o gancho');
    const layer = compositor.collectLayers(tl, 0).find(l => l.clip.id === hook.id);
    assert.ok(layer, 'o gancho é uma camada no quadro 0');
    const state = compositor.evalState(tl, layer);
    assert.equal(state.alpha, 1, `opacidade do gancho no quadro 0: ${state.alpha}`);
    assert.equal(hook.animation.out.type, 'fade', 'a saída continua suave');
  });

  await check('progresso da transcrição: nome da biblioteca e linhas do worker traduzidas', async () => {
    const project = storage.createProject({ title: 'Fala', format: '9:16' });
    const raw = storage.projectPaths(project.id).raw;
    fs.mkdirSync(raw, { recursive: true });
    const stored = 'm-0123456789ab_tutorial.mp4';
    fs.writeFileSync(path.join(raw, stored), 'não é vídeo');
    const index = mediaService.loadIndex(project.id);
    index[stored] = { name: stored, displayName: 'tutorial.mp4', duration: 10, audio: true, video: true, kind: 'video' };
    mediaService.saveIndex(project.id, index);
    const tl = timelineEngine.getTimeline(project.id);
    tl.clips.push({ id: 'clip-fala', type: 'media', trackId: tl.tracks.find(t => t.role === 'main').id, mediaName: stored, start: 0, duration: 10, inPoint: 0, outPoint: 10 });
    timelineEngine.saveTimelineToDisk(project.id, tl);
    // a transcrição em si não roda aqui: só o texto que sai antes dela
    const steps = [];
    const real = captionService.transcribeFile;
    captionService.transcribeFile = async () => { throw new Error('parado no teste'); };
    try {
      await assert.rejects(captionService.generateCaptions(project.id, {}, { onProgress: (p, msg) => msg && steps.push(msg) }), /parado no teste/);
    } finally { captionService.transcribeFile = real; }
    assert.deepEqual(steps, ['Preparando a transcrição de tutorial.mp4']);
    assert.equal(workerMessage('Carregando faster-whisper small (cpu, int8)', 'tutorial.mp4'), 'Preparando a transcrição de tutorial.mp4');
    assert.match(workerMessage('CUDA indisponivel (sem cublas); usando fallback CPU (int8)', 'tutorial.mp4'), /^Placa de vídeo indisponível/);
    for (const line of ['VAD indisponivel (x); tentando sem vad_filter', 'OK 12 segmentos (cpu/int8)', 'FFmpeg indisponivel para decodificar (x)', 'Ajuste do tempo das palavras ignorado: x']) {
      assert.equal(workerMessage(line, 'tutorial.mp4'), null, `linha técnica na tela: ${line}`);
    }
  });

  await check('sem Faster-Whisper: o aviso aponta para o app, não para o pip do .venv', async () => {
    for (const rel of ['src/core/speech/caption-service.js', 'src/mcp/tools/production.js']) {
      assert.ok(!/\.venv\\\\Scripts|pip install faster-whisper/.test(read(rel)), `${rel} manda instalar pelo pip`);
    }
    assert.match(read('src/core/speech/caption-service.js'), /Configurações › Sistema, use Reparar/);
  });

  await check('exportação: contagem de quadros com separador de milhar, como ao lado', async () => {
    const src = read('src/core/export/render-service.js');
    const steps = src.match(/job\.step = `Renderizando quadro [^`]*`/g) || [];
    assert.ok(steps.length >= 4, 'mensagens de quadro achadas');
    for (const s of steps) assert.ok(!/\$\{(?!quadros\(|pct\})/.test(s), `número sem formato: ${s}`);
    assert.equal(Number(1184).toLocaleString('pt-BR'), '1.184', 'o Node tem os dados de idioma do pt-BR');
  });

  await check('prévia do exportado: a linha da grade tem a altura da caixa (vertical e quadrado inteiros)', async () => {
    assert.match(read('web/editor/editor.css'), /\.exp-video-wrap:not\(\.is-audio\)\s*\{\s*grid-template:\s*minmax\(0,\s*1fr\)\s*\/\s*minmax\(0,\s*1fr\)/);
  });

  await check('pasta padrão das exportações: Vídeos\\Phanes só no app instalado', async () => {
    const probe = "process.stdout.write(require(process.argv[1]).getDesktopSettings().exportsDir)";
    const settingsModule = path.join(ROOT, 'src/core/lib/desktop-settings.js');
    const run = env => {
      const r = spawnSync(process.execPath, ['-e', probe, settingsModule], { env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const home = path.join(OUT, 'usuario');
    const local = path.join(home, 'AppData', 'Local');
    fs.mkdirSync(path.join(home, 'Videos'), { recursive: true });
    const installed = {
      CREATIVE_STUDIO_DESKTOP: '1', USERPROFILE: home, LOCALAPPDATA: local,
      CREATIVE_STUDIO_APPDATA_DIR: path.join(local, 'CreativeStudio'), CREATIVE_STUDIO_STORAGE: path.join(local, 'CreativeStudio', 'workspace')
    };
    if (process.platform === 'win32') assert.equal(run(installed), path.join(home, 'Videos', 'Phanes'));
    // outra pasta de dados (verificadores, cópia de prova): fica no workspace, nunca nos Vídeos de quem roda o teste
    assert.equal(run({ ...installed, CREATIVE_STUDIO_APPDATA_DIR: path.join(OUT, 'outra') }), path.join(local, 'CreativeStudio', 'workspace', 'exports'));
    // servidor de desenvolvimento (sem o modo desktop)
    assert.equal(run({ ...installed, CREATIVE_STUDIO_DESKTOP: '' }), path.join(local, 'CreativeStudio', 'workspace', 'exports'));
    // sem a pasta Vídeos
    fs.rmSync(path.join(home, 'Videos'), { recursive: true });
    assert.equal(run(installed), path.join(local, 'CreativeStudio', 'workspace', 'exports'));
  });

  console.log(`verify-first-use: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; });
