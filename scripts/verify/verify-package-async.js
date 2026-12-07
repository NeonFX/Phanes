#!/usr/bin/env node
'use strict';
/**
 * Pacote do projeto, duplicar e relinkar sem parar o servidor. A E/S pesada é escrita uma vez em passos
 * (src/core/lib/io-steps.js) e roda síncrona (scripts, verificadores) ou assíncrona (servidor e MCP). Confere:
 *   - as versões assíncronas devolvem a thread entre um bloco e outro (o laço de eventos anda durante a operação);
 *   - o resultado é o mesmo da versão síncrona: mesmas entradas e CRCs no ZIP, mesma mídia copiada, mesmo relink;
 *   - erro no meio (ZIP adulterado) fecha o arquivo e apaga a pasta de importação, nos dois modos;
 *   - o relink assíncrono não deixa arquivo pela metade com o nome final, e a busca acha a mídia pelo conteúdo;
 *   - rotas e ferramentas do MCP chamam as versões assíncronas.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { makeTempDir } = require('./lib/temp-dir');

const ROOT = path.resolve(__dirname, '../..');
const OUT = makeTempDir('cs-package-async-');
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');

const { storage, timelineEngine, projectPackageService: packages, migrationService } = require(path.join(ROOT, 'src/core'));
const { readAndValidateZipIndex } = require(path.join(ROOT, 'src/core/project/project-package-service'));
const { runIoSync, runIoAsync } = require(path.join(ROOT, 'src/core/lib/io-steps'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
/** Quantas vezes o laço de eventos voltou a rodar enquanto fn trabalhava (0 = a thread ficou presa o tempo todo). */
async function loopTurns(fn) {
  let turns = 0;
  let on = true;
  const tick = () => { if (!on) return; turns++; setImmediate(tick); };
  setImmediate(tick);
  const result = await fn();
  on = false;
  return { result, turns };
}
// manifest.json leva a hora da exportação, e timeline.json pode levar a hora da última gravação: deles, só a presença
const STAMPED = new Set(['manifest.json', 'timeline/timeline.json']);
const zipEntries = file => readAndValidateZipIndex(file).entries
  .map(e => (STAMPED.has(e.archivePath) ? e.archivePath : `${e.archivePath} ${e.crc} ${e.uncompSize}`))
  .sort();

(async () => {
  const project = storage.createProject({ title: 'Pacote assíncrono', aspect: '16:9' });
  const raw = storage.projectPaths(project.id).raw;
  fs.mkdirSync(raw, { recursive: true });
  const MEDIA = 'video-grande.mp4';
  fs.writeFileSync(path.join(raw, MEDIA), crypto.randomBytes(48 * 1024 * 1024));
  const mediaSha = sha(path.join(raw, MEDIA));

  await check('runIoSync e runIoAsync: erro da operação cai dentro do gerador e o finally roda', async () => {
    const closed = [];
    function* steps() {
      try { yield ['stat', path.join(OUT, 'não-existe')]; } finally { closed.push('finally'); }
    }
    assert.throws(() => runIoSync(steps()), { code: 'ENOENT' });
    await assert.rejects(runIoAsync(steps()), { code: 'ENOENT' });
    assert.deepEqual(closed, ['finally', 'finally']);
  });

  await check('duplicar assíncrono devolve a thread e copia a mídia igual', async () => {
    const { result: copy, turns } = await loopTurns(() => storage.duplicateProjectAsync(project.id, { title: 'Cópia' }));
    assert.ok(turns > 0, `o laço de eventos não andou durante a cópia (${turns})`);
    assert.equal(sha(path.join(storage.projectPaths(copy.id).raw, MEDIA)), mediaSha);
    assert.ok(storage.getProject(copy.id), 'a cópia entrou na lista');
  });

  await check('duplicar lê a timeline antes de copiar a mídia: o que entra durante a cópia fica fora da cópia', async () => {
    const running = storage.duplicateProjectAsync(project.id, { title: 'Cópia do meio' });
    // a cópia dos 48 MB devolve a thread: a edição entra no meio dela (antes, a timeline lida no fim levava a edição,
    // e um clipe de mídia importada nesse meio-tempo apontava para um arquivo que a cópia não tinha)
    await new Promise(r => setImmediate(r));
    timelineEngine.applyOperations(project.id, [{ type: 'addMarker', markerId: 'durante-a-copia', time: 1 }], { client: 'teste' });
    const copy = await running;
    assert.ok(!timelineEngine.getTimeline(copy.id).markers.some(m => m.id === 'durante-a-copia'), 'a edição do meio foi parar na cópia');
    assert.ok(timelineEngine.getTimeline(project.id).markers.some(m => m.id === 'durante-a-copia'));
    timelineEngine.applyOperations(project.id, [{ type: 'removeMarker', markerId: 'durante-a-copia' }], { client: 'teste' });
  });

  const zipSync = path.join(OUT, 'sync.zip');
  const zipAsync = path.join(OUT, 'async.zip');
  await check('exportar assíncrono devolve a thread e gera as mesmas entradas que o síncrono', async () => {
    packages.exportProjectPackage(project.id, { mode: 'full', outputPath: zipSync });
    const { result, turns } = await loopTurns(() => packages.exportProjectPackageAsync(project.id, { mode: 'full', outputPath: zipAsync }));
    assert.ok(turns > 5, `o laço de eventos quase não andou durante a exportação (${turns})`);
    assert.equal(result.outputPath, zipAsync);
    assert.deepEqual(zipEntries(zipAsync), zipEntries(zipSync));
    assert.ok(result.manifest.files.some(f => f.archivePath === `raw/${MEDIA}` && f.sha256 === mediaSha), 'manifesto com o SHA da mídia');
  });

  await check('importar assíncrono devolve a thread e traz a mídia íntegra', async () => {
    const { result, turns } = await loopTurns(() => packages.importProjectPackageAsync(zipAsync, { conflictPolicy: 'new_project' }));
    assert.ok(turns > 5, `o laço de eventos quase não andou durante a importação (${turns})`);
    assert.equal(sha(path.join(storage.projectPaths(result.project.id).raw, MEDIA)), mediaSha);
    assert.equal(result.integrityReport.missingCount, 0);
  });

  await check('ZIP adulterado: os dois modos recusam, fecham o arquivo e apagam a pasta de importação', async () => {
    const bad = path.join(OUT, 'adulterado.zip');
    fs.copyFileSync(zipAsync, bad);
    const fd = fs.openSync(bad, 'r+');
    const size = fs.fstatSync(fd).size;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, Math.floor(size / 2));
    b[0] ^= 0xff;
    fs.writeSync(fd, b, 0, 1, Math.floor(size / 2));
    fs.closeSync(fd);
    assert.throws(() => packages.importProjectPackage(bad, { conflictPolicy: 'new_project' }), /integridade|CRC|SHA/i);
    await assert.rejects(packages.importProjectPackageAsync(bad, { conflictPolicy: 'new_project' }), /integridade|CRC|SHA/i);
    const staging = fs.readdirSync(storage.getProjectsDir()).filter(n => n.startsWith('.import-staging-'));
    assert.deepEqual(staging, [], 'pasta de importação apagada');
    fs.rmSync(bad); // no Windows, um descritor esquecido aberto impediria apagar
  });

  await check('relinkar assíncrono copia ao lado e renomeia, sem sobra', async () => {
    const outside = path.join(OUT, 'hd-externo');
    fs.mkdirSync(outside, { recursive: true });
    fs.renameSync(path.join(raw, MEDIA), path.join(outside, MEDIA));
    const { result, turns } = await loopTurns(() => migrationService.relinkProjectMediaAsync(storage, project.id, { mediaName: MEDIA, newPath: path.join(outside, MEDIA) }));
    assert.ok(turns > 0, `o laço de eventos não andou durante a cópia (${turns})`);
    assert.equal(result.relinked.length, 1);
    assert.equal(sha(path.join(raw, MEDIA)), mediaSha);
    assert.deepEqual(fs.readdirSync(raw).filter(n => n !== MEDIA), [], 'sem arquivo temporário no raw');
  });

  await check('busca do relink assíncrona acha a mídia pelo conteúdo, numa pasta com outros arquivos', async () => {
    // um clipe usando a mídia e o índice com o SHA esperado: é o que a busca compara
    const tl = timelineEngine.getTimeline(project.id);
    tl.clips.push({ id: 'clip-busca', type: 'media', trackId: tl.tracks[0].id, mediaName: MEDIA, start: 0, duration: 5, inPoint: 0, outPoint: 5 });
    timelineEngine.saveTimelineToDisk(project.id, tl);
    const idxFile = path.join(storage.projectPaths(project.id).analysis, 'media-index.json');
    const idx = fs.existsSync(idxFile) ? JSON.parse(fs.readFileSync(idxFile, 'utf8')) : {};
    idx[MEDIA] = { ...(idx[MEDIA] || {}), name: MEDIA, bytes: fs.statSync(path.join(raw, MEDIA)).size, sha256: mediaSha };
    fs.writeFileSync(idxFile, JSON.stringify(idx));
    const pasta = path.join(OUT, 'hd-externo-2', 'Vídeos', 'antigos');
    fs.mkdirSync(pasta, { recursive: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(pasta, `outro-${i}.mp4`), `não é este ${i}`);
    fs.renameSync(path.join(raw, MEDIA), path.join(pasta, 'renomeado-pelo-usuario.mp4'));
    const { result: scan, turns } = await loopTurns(() => migrationService.scanRelinkCandidatesAsync(storage, project.id, { searchDirectory: path.join(OUT, 'hd-externo-2') }));
    assert.ok(turns > 0, `o laço de eventos não andou durante a busca (${turns})`);
    const item = scan.items.find(i => i.mediaName === MEDIA);
    assert.ok(item?.bestCandidate, 'achou candidato');
    assert.equal(path.basename(item.bestCandidate.path), 'renomeado-pelo-usuario.mp4');
    assert.equal(item.bestCandidate.matchReason, 'exact_hash');
    const sync = migrationService.scanRelinkCandidates(storage, project.id, { searchDirectory: path.join(OUT, 'hd-externo-2') });
    assert.deepEqual(sync.items.map(i => i.bestCandidate?.path), scan.items.map(i => i.bestCandidate?.path), 'mesmo resultado nos dois modos');
    const relinked = await migrationService.relinkProjectMediaAsync(storage, project.id, { searchDirectory: path.join(OUT, 'hd-externo-2') });
    assert.equal(relinked.relinked.length, 1);
    assert.equal(relinked.remainingMissing.length, 0);
    assert.equal(sha(path.join(raw, MEDIA)), mediaSha);
  });

  await check('rotas e MCP chamam as versões assíncronas', async () => {
    const files = ['src/server/routes/projects.js', 'src/server/routes/system.js', 'src/mcp/tools/index.js'];
    for (const f of files) {
      const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const sync of ['duplicateProject', 'exportProjectPackage', 'importProjectPackage', 'relinkProjectMedia', 'scanRelinkCandidates']) {
        assert.ok(!new RegExp(`\\.${sync}\\(`).test(s), `${f} chama ${sync} síncrono`);
      }
    }
  });

  console.log(`verify-package-async: ${passed} verificações ok`);
})().catch(err => { console.error(err); process.exitCode = 1; });
