#!/usr/bin/env node
'use strict';

/**
 * Verificação isolada do Gerenciador de Projetos, Pacotes Portáteis (.zip),
 * Snapshots/Auto-recuperação, Relink em Lote, Inventário de Armazenamento,
 * Ferramentas MCP e Rotas REST.
 *
 * Nunca opera sobre %APPDATA% nem sobre o workspace real do repositório:
 * cria diretório temporário exclusivo em os.tmpdir() antes de importar ./src/core,
 * ./server ou ./src/mcp/tools e remove tudo no finally.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeTempDir } = require('./lib/temp-dir');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const tmpRoot = makeTempDir('cs-portability-qa-');
const tmpStorage = path.join(tmpRoot, 'storage');
const tmpAppData = path.join(tmpRoot, 'appdata');
const tmpLegacy = path.join(tmpRoot, 'empty-legacy-workspace');
const tmpMediaSrc = path.join(tmpRoot, 'sample-media');
const tmpExports = path.join(tmpRoot, 'exports');
const tmpRelinkPool = path.join(tmpRoot, 'relink-pool');
const tmpRelinkExplicit = path.join(tmpRoot, 'relink-explicit');
const tmpEvilZips = path.join(tmpRoot, 'evil-zips');

for (const dir of [tmpStorage, tmpAppData, tmpMediaSrc, tmpExports, tmpRelinkPool, tmpRelinkExplicit, tmpEvilZips]) {
  fs.mkdirSync(dir, { recursive: true });
}

process.env.CREATIVE_STUDIO_STORAGE = tmpStorage;
process.env.CREATIVE_STUDIO_APPDATA_DIR = tmpAppData;
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = tmpLegacy;

const {
  storage,
  STORAGE_ROOT,
  timelineEngine,
  mediaService,
  motionService,
  backupRecoveryService,
  projectPackageService,
  migrationService,
  dependencyManager,
  getToolCapabilities
} = require('../../src/core');
const { executeMcpTool } = require('../../src/mcp/tools');
const { createHttpServer } = require('../../server');

const results = [];
let httpServer = null;

function assert(cond, message) {
  if (!cond) {
    throw new Error(message);
  }
}

function recordCheck(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) {
    throw new Error(`Falha na verificação "${name}": ${detail}`);
  }
}

async function expectError(fn, pattern, label) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    throw new Error(`Esperava erro em "${label}", mas executou sem erro.`);
  }
  const combined = `${caught.code || ''} ${caught.message || ''}`;
  if (pattern && !pattern.test(combined)) {
    throw new Error(`Erro inesperado em "${label}": code="${caught.code || ''}" msg="${caught.message}" (esperado ${pattern})`);
  }
  return caught;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function createWavBuffer(durationSec = 1.2, sampleRate = 16000, freq = 440) {
  const numSamples = Math.max(100, Math.floor(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function createSyntheticMedia() {
  const caps = getToolCapabilities(false);
  const mp4Path = path.join(tmpMediaSrc, 'clip-a.mp4');
  const wavPath = path.join(tmpMediaSrc, 'tone-b.wav');

  fs.writeFileSync(wavPath, createWavBuffer(1.6, 16000, 440));

  let createdVideo = false;
  if (caps.ffmpeg?.available && caps.ffmpeg?.path) {
    const res = spawnSync(
      caps.ffmpeg.path,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=2.2',
        '-f', 'lavfi', '-i', 'sine=frequency=523:duration=2.2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        '-c:a', 'aac', '-shortest',
        mp4Path
      ],
      { encoding: 'utf8', timeout: 25000, windowsHide: true }
    );
    createdVideo = res.status === 0 && fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 1000;
  }

  let visualPath = mp4Path;
  if (!createdVideo) {
    const { createCanvas } = require('@napi-rs/canvas');
    const c = createCanvas(320, 240);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1b2838';
    ctx.fillRect(0, 0, 320, 240);
    ctx.fillStyle = '#eeb879';
    ctx.fillRect(40, 40, 240, 160);
    visualPath = path.join(tmpMediaSrc, 'clip-a.png');
    fs.writeFileSync(visualPath, c.toBuffer('image/png'));
  }

  return { visualPath, wavPath, isVideo: createdVideo };
}

/**
 * Leitor simples de arquivos ZIP (STORE/DEFLATE) para auditar conteúdo e sanitização sem depender de ferramentas externas.
 */
function readZipEntriesForAudit(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  assert(eocdOffset >= 0, `EOCD não encontrado em ${zipPath}`);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const out = new Map();
  let cursor = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    assert(buf.readUInt32LE(cursor) === 0x02014b50, 'CDFH inválido');
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const lfhOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const rawComp = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? rawComp : zlib.inflateRawSync(rawComp);
    out.set(name, data);
  }
  return out;
}

/**
 * Escritor cru de ZIP sem sanitização para criar pacotes maliciosos de teste negativo (Path Traversal / .exe).
 */
function writeRawTestZip(outputPath, entries) {
  const parts = [];
  const cd = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const payload = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const crc = zlib.crc32(payload) >>> 0;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(payload.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);

    const cdfh = Buffer.alloc(46 + nameBuf.length);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt16LE(0x0800, 8);
    cdfh.writeUInt16LE(0, 10);
    cdfh.writeUInt32LE(crc, 16);
    cdfh.writeUInt32LE(payload.length, 20);
    cdfh.writeUInt32LE(payload.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdfh, 46);

    parts.push(lfh, payload);
    cd.push(cdfh);
    offset += lfh.length + payload.length;
  }

  const cdBuf = Buffer.concat(cd);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  fs.writeFileSync(outputPath, Buffer.concat([...parts, cdBuf, eocd]));
}

async function httpJson(baseUrl, method, route, body = null) {
  const opts = {
    method,
    headers: {}
  };
  if (body !== null) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(`${baseUrl}${route}`, opts);
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, ok: resp.ok, data: json };
}

async function main() {
  console.log(`=== QA Isolado: Gerenciador de Projetos & Portabilidade ===`);
  console.log(`Workspace isolado: ${tmpRoot}\n`);

  assert(
    path.resolve(STORAGE_ROOT).startsWith(path.resolve(tmpStorage)),
    `STORAGE_ROOT não está isolado: ${STORAGE_ROOT}`
  );
  assert(
    path.resolve(storage.getAppDataDir()).startsWith(path.resolve(tmpAppData)),
    `appDataDir não está isolado: ${storage.getAppDataDir()}`
  );
  storage.saveDesktopSettings({ exportsDir: tmpExports });
  recordCheck('Isolamento de ambiente em os.tmpdir()', true, STORAGE_ROOT);

  const sample = createSyntheticMedia();
  const visualName = path.basename(sample.visualPath);
  const wavName = path.basename(sample.wavPath);
  const visualSha = sha256File(sample.visualPath);
  const wavSha = sha256File(sample.wavPath);

  /* ========================================================================
   * CENÁRIO 1: Criar, fixar/desafixar, renomear e duplicar projeto
   * ====================================================================== */
  console.log('\n[Cenário 1] Criar, fixar/desafixar, renomear e duplicar projeto');
  const projA = storage.createProject({
    title: 'Projeto QA Portabilidade',
    format: '16:9',
    resolution: '1080p',
    fps: 30,
    type: 'longo',
    pinned: false,
    tags: ['qa', 'portavel']
  });
  assert(projA && projA.id, 'Projeto inicial não foi criado');

  const pinnedProj = storage.togglePinProject(projA.id, true);
  assert(pinnedProj.pinned === true, 'togglePinProject(true) falhou');
  const unpinnedProj = storage.togglePinProject(projA.id, false);
  assert(unpinnedProj.pinned === false, 'togglePinProject(false) falhou');
  const toggledPin = storage.togglePinProject(projA.id);
  assert(toggledPin.pinned === true, 'togglePinProject() toggle automático falhou');

  const renamedProj = storage.updateProject(projA.id, { title: 'Projeto QA Renomeado' });
  assert(renamedProj.title === 'Projeto QA Renomeado', 'updateProject() não renomeou');

  await mediaService.importLocalMedia(projA.id, sample.visualPath, { targetName: visualName });
  await mediaService.importLocalMedia(projA.id, sample.wavPath, { targetName: wavName });

  const compRes = await motionService.createComposition(projA.id, {
    template: 'lower-third-minimal',
    text: 'Título Portátil QA',
    subtitle: 'Composição de teste',
    duration: 2.5
  });
  assert(compRes.ok && compRes.composition?.id, 'Falha ao criar composição no projeto');

  const tlSetup = timelineEngine.applyOperations(
    projA.id,
    [
      {
        type: 'addMedia',
        clipId: 'clip-vis-1',
        trackId: 'v1',
        mediaName: visualName,
        start: 0,
        inPoint: 0.3,
        duration: 1.4,
        label: 'Cena Principal QA'
      },
      {
        type: 'addMedia',
        clipId: 'clip-aud-1',
        trackId: 'a1',
        mediaName: wavName,
        start: 0.1,
        inPoint: 0.2,
        duration: 1.1,
        label: 'Áudio QA'
      },
      {
        type: 'setKeyframe',
        clipId: 'clip-vis-1',
        property: 'scale',
        t: 0,
        value: 1.0,
        easing: 'linear'
      },
      {
        type: 'setKeyframe',
        clipId: 'clip-vis-1',
        property: 'scale',
        t: 1.0,
        value: 1.35,
        easing: 'ease'
      },
      {
        type: 'setKeyframe',
        clipId: 'clip-vis-1',
        property: 'x',
        t: 0.5,
        value: 45,
        easing: 'linear'
      }
    ],
    { client: 'qa-script', summary: 'Setup inicial da timeline' }
  );
  // Explicit evidence/review gate for this technical portability fixture.
  const evidence = await motionService.renderComposition(projA.id, compRes.composition.id, { width: 640 });
  require('../../src/core/creative/creative-engine').creativeEngine.review(projA.id, compRes.composition.id, {
    sourceHash: compRes.composition.sourceHash, evidenceId: evidence.evidenceId,
    approved: true, reviewer: 'portability-fixture', notes: 'Technical portable-project fixture; no editorial quality certification.'
  });
  const attachRes = await motionService.attachToTimeline(projA.id, {
    compositionId: compRes.composition.id,
    trackId: 'ov1',
    start: 0,
    duration: 2.0,
    client: 'qa-script'
  });
  const compMediaName = attachRes.composition?.renderedMediaName;
  assert(Boolean(compMediaName), 'attachToTimeline não retornou renderedMediaName');
  const expectedMediaFiles = [visualName, wavName, compMediaName];

  const origTlBeforeDup = timelineEngine.getTimeline(projA.id);
  const dupProj = storage.duplicateProject(projA.id, { title: 'Projeto QA Duplicado' });
  const dupTl = timelineEngine.getTimeline(dupProj.id);
  const dupComps = motionService.listCompositions(dupProj.id);
  const dupPaths = storage.projectPaths(dupProj.id);
  const dupMediaIndex = JSON.parse(fs.readFileSync(path.join(dupPaths.analysis, 'media-index.json'), 'utf8'));

  assert(dupProj.id !== projA.id, 'Duplicação não gerou novo projectId');
  assert(dupProj.title === 'Projeto QA Duplicado', 'Título duplicado divergente');
  assert(dupProj.pinned === false, 'Cópia duplicada deve iniciar desafixada');
  assert(dupTl.projectId === dupProj.id && dupTl.clips.length === origTlBeforeDup.clips.length, 'Timeline não foi clonada');
  assert(dupComps.length === 1 && dupComps[0].projectId === dupProj.id, 'Composições não foram clonadas para o novo projectId');
  assert(Boolean(dupMediaIndex[visualName]) && Boolean(dupMediaIndex[wavName]), 'media-index.json não foi clonado');
  for (const mName of expectedMediaFiles) {
    assert(fs.existsSync(path.join(dupPaths.raw, mName)), `Mídia raw/ não foi clonada: ${mName}`);
  }

  // Garantir independência da cópia
  timelineEngine.applyOperations(dupProj.id, [{ type: 'addMarker', time: 0.2, label: 'Só na cópia' }]);
  assert(timelineEngine.getTimeline(projA.id).markers.length === 0, 'Mutação na cópia afetou o projeto original');
  recordCheck('Cenário 1: Criar, fixar/desafixar, renomear e duplicar isoladamente', true, `${projA.id} -> ${dupProj.id}`);

  /* ========================================================================
   * CENÁRIO 2 e 3: Exportar full & lightweight, sanitização e reimportação
   * ====================================================================== */
  console.log('\n[Cenário 2 e 3] Pacotes portáteis .zip (full vs lightweight), sanitização e importação');
  const estimate = projectPackageService.estimateExportPackage(projA.id, { mode: 'full' });
  assert(estimate.ok && estimate.estimates.full.includesMedia === true, 'Estimativa full inválida');
  assert(estimate.estimates.lightweight.includesMedia === false && estimate.estimates.lightweight.mediaBytes === 0, 'Estimativa lightweight inválida');

  const fullZipPath = path.join(tmpExports, 'qa-full.zip');
  const lightZipPath = path.join(tmpExports, 'qa-light.zip');

  const expFull = projectPackageService.exportProjectPackage(projA.id, {
    mode: 'full',
    outputPath: fullZipPath,
    overwrite: true,
    client: 'qa-script'
  });
  const expLight = projectPackageService.exportProjectPackage(projA.id, {
    mode: 'lightweight',
    outputPath: lightZipPath,
    overwrite: true,
    client: 'qa-script'
  });
  assert(expFull.ok && fs.existsSync(fullZipPath) && expFull.mode === 'full', 'Export full falhou');
  assert(expLight.ok && fs.existsSync(lightZipPath) && expLight.mode === 'lightweight', 'Export lightweight falhou');

  const inspFull = projectPackageService.inspectProjectPackage(fullZipPath);
  const inspLight = projectPackageService.inspectProjectPackage(lightZipPath);
  assert(
    inspFull.ok && inspFull.securityCheck.passed && inspFull.mediaSummary.includedCount === expectedMediaFiles.length,
    `Inspeção do pacote full falhou (includedCount=${inspFull.mediaSummary?.includedCount}, esperado=${expectedMediaFiles.length})`
  );
  assert(
    inspLight.ok &&
      inspLight.securityCheck.passed &&
      inspLight.mediaSummary.includedCount === 0 &&
      inspLight.mediaSummary.externalCount === expectedMediaFiles.length,
    `Inspeção do pacote lightweight falhou (externalCount=${inspLight.mediaSummary?.externalCount}, esperado=${expectedMediaFiles.length})`
  );

  // Validar sanitização de caminhos absolutos e ausência de tokens/segredos nos dois ZIPs
  for (const zipFile of [fullZipPath, lightZipPath]) {
    const zipEntries = readZipEntriesForAudit(zipFile);
    const manifestObj = JSON.parse(zipEntries.get('manifest.json').toString('utf8'));
    const projectObj = JSON.parse(zipEntries.get('project.json').toString('utf8'));
    const tlObj = JSON.parse(zipEntries.get('timeline/timeline.json').toString('utf8'));
    const idxObj = JSON.parse(zipEntries.get('analysis/media-index.json').toString('utf8'));

    const textBlobs = [
      JSON.stringify(manifestObj),
      JSON.stringify(projectObj),
      JSON.stringify(tlObj),
      JSON.stringify(idxObj)
    ];
    for (const [entryName, data] of zipEntries.entries()) {
      if (/\.json$/i.test(entryName)) {
        textBlobs.push(data.toString('utf8'));
      }
    }
    const joined = textBlobs.join('\n');
    assert(!joined.includes(tmpRoot), `Caminho temporário vazou em ${path.basename(zipFile)}`);
    assert(!joined.includes(os.homedir()), `Diretório home vazou em ${path.basename(zipFile)}`);
    assert(!/(?:[A-Za-z]:\\\\|[A-Za-z]:\/|\/Users\/|\/home\/)/.test(joined), `Caminho absoluto de sistema vazou em ${path.basename(zipFile)}`);
    assert(!/(mcp-token|Bearer\s+[A-Za-z0-9._-]+|runtime-endpoint\.json|studio-state\.json)/i.test(joined), `Referência sensível vazou em ${path.basename(zipFile)}`);
    for (const ref of manifestObj.mediaReferences || []) {
      assert(ref.sha256 && ref.sha256.length === 64, 'mediaReferences sem SHA-256');
      assert(!/[\\/]/.test(ref.originalFileName || ''), `originalFileName contém separador de diretório: ${ref.originalFileName}`);
    }
    for (const clip of tlObj.clips || []) {
      assert(!clip.relinkedFrom && !clip.resolvedPath && !clip.filePath && !clip.externalPath && !clip.sourcePath, 'Clipe contém caminho absoluto de host');
    }
  }

  // Importar full como novo projeto
  const impFull = projectPackageService.importProjectPackage(fullZipPath, {
    conflictPolicy: 'new_project',
    customTitle: 'Importado Full QA',
    client: 'qa-script'
  });
  assert(impFull.ok && impFull.project.id !== projA.id, 'Importação full não gerou novo projeto');
  assert(impFull.integrityReport.ok === true && impFull.integrityReport.missingCount === 0, 'Importação full apresentou mídias ausentes');

  const impFullTl = timelineEngine.getTimeline(impFull.project.id);
  const impFullClipVis = impFullTl.clips.find(c => c.mediaName === visualName);
  assert(impFullClipVis && Math.abs(impFullClipVis.inPoint - 0.3) < 0.01 && Math.abs(impFullClipVis.outPoint - 1.7) < 0.01, 'Cortes inPoint/outPoint não foram preservados na importação');
  assert(impFullClipVis.keyframes?.scale?.length === 2 && impFullClipVis.keyframes.scale[1].v === 1.35, 'Keyframes não foram preservados na importação');
  assert(motionService.listCompositions(impFull.project.id).length === 1, 'Composições não foram preservadas na importação');

  const impFullPaths = storage.projectPaths(impFull.project.id);
  assert(sha256File(path.join(impFullPaths.raw, visualName)) === visualSha, 'SHA-256 da mídia visual divergiu após importação');
  assert(sha256File(path.join(impFullPaths.raw, wavName)) === wavSha, 'SHA-256 do áudio divergiu após importação');
  assert(
    sha256File(path.join(impFullPaths.raw, compMediaName)) === sha256File(path.join(storage.projectPaths(projA.id).raw, compMediaName)),
    'SHA-256 da mídia da composição divergiu após importação'
  );

  // Importar lightweight sem pasta de busca (deve sinalizar mídias ausentes mantendo timeline)
  const impLight = projectPackageService.importProjectPackage(lightZipPath, {
    conflictPolicy: 'new_project',
    customTitle: 'Importado Leve QA',
    client: 'qa-script'
  });
  assert(impLight.ok && impLight.importedMode === 'lightweight', 'Importação lightweight falhou');
  assert(
    impLight.integrityReport.missingCount === expectedMediaFiles.length,
    `Importação lightweight deveria apontar ${expectedMediaFiles.length} mídias ausentes (recebeu ${impLight.integrityReport?.missingCount})`
  );
  const impLightTl = timelineEngine.getTimeline(impLight.project.id);
  assert(impLightTl.clips.length === origTlBeforeDup.clips.length, 'Clipes não preservados no pacote lightweight');
  recordCheck('Cenário 2 e 3: Pacotes full/lightweight, sanitização e preservação SHA-256/timeline', true, `full=${expFull.bytes}B, light=${expLight.bytes}B`);

  /* ========================================================================
   * CENÁRIO 4: Mídia ausente, scanRelinkCandidates (hash vs ambíguo) e relink
   * ====================================================================== */
  console.log('\n[Cenário 4] Integridade, scan de relink (SHA-256 vs match ambíguo) e relink em lote');
  const relinkProjId = dupProj.id;
  const relinkPaths = storage.projectPaths(relinkProjId);
  fs.rmSync(path.join(relinkPaths.raw, visualName), { force: true });
  fs.rmSync(path.join(relinkPaths.raw, wavName), { force: true });

  const integrityBefore = migrationService.getProjectIntegrityReport(storage, relinkProjId);
  assert(integrityBefore.ok === false && integrityBefore.missingCount === 2, 'getProjectIntegrityReport não detectou as 2 mídias apagadas');
  assert(integrityBefore.missingInTimelineCount === 2, 'missingInTimelineCount incorreto');

  // Preparar pasta de busca com:
  // 1) cópia exata (SHA-256 idêntico) e cópia falsa de mesmo nome para visualName
  // 2) apenas cópia falsa/ambígua de mesmo nome para wavName (para testar bloqueio autoSelect === false)
  const exactDir = path.join(tmpRelinkPool, 'exact-match');
  const fakeDir = path.join(tmpRelinkPool, 'same-name-fake');
  fs.mkdirSync(exactDir, { recursive: true });
  fs.mkdirSync(fakeDir, { recursive: true });

  fs.copyFileSync(sample.visualPath, path.join(exactDir, visualName));
  fs.writeFileSync(path.join(fakeDir, visualName), Buffer.from('arquivo diferente com mesmo nome'));
  fs.writeFileSync(path.join(fakeDir, wavName), Buffer.from('wav diferente com mesmo nome'));

  const explicitWavCopy = path.join(tmpRelinkExplicit, 'recovered-audio.wav');
  fs.copyFileSync(sample.wavPath, explicitWavCopy);

  const scan = migrationService.scanRelinkCandidates(storage, relinkProjId, { searchDirectory: tmpRelinkPool });
  assert(scan.ok && scan.items.length === 2, 'scanRelinkCandidates não listou os 2 itens ausentes');

  const scanVis = scan.items.find(i => i.mediaName === visualName);
  const scanWav = scan.items.find(i => i.mediaName === wavName);
  assert(scanVis && scanVis.bestCandidate?.matchReason === 'exact_hash' && scanVis.bestCandidate?.autoSelect === true, 'Match SHA-256 exato não recebeu autoSelect=true');
  assert(scanVis.candidates.some(c => c.matchReason === 'name_only_ambiguous' && c.autoSelect === false), 'Candidato falso com mesmo nome não foi marcado como ambíguo');
  assert(scanWav && scanWav.bestCandidate?.matchReason === 'name_only_ambiguous' && scanWav.bestCandidate?.autoSelect === false, 'Match apenas por nome deveria bloquear autoSelect (autoSelect === false)');
  assert(scanWav.autoMatchedPath === null && scanWav.hasAmbiguousOnly === true, 'autoMatchedPath deveria ser null para match ambíguo');

  // Relink automático em lote: deve reconectar visualName por hash e pular wavName ambíguo
  const relinkAuto = migrationService.relinkProjectMedia(storage, relinkProjId, { searchDirectory: tmpRelinkPool });
  assert(relinkAuto.relinked.length === 1 && relinkAuto.relinked[0].mediaName === visualName, 'Relink automático não reconectou o arquivo de hash exato');
  assert(relinkAuto.skippedAmbiguous.length === 1 && relinkAuto.skippedAmbiguous[0].mediaName === wavName, 'Relink automático não bloqueou o arquivo ambíguo');
  assert(relinkAuto.missingMedia === true, 'Projeto ainda deveria ter 1 mídia pendente');

  // Relink explícito do segundo arquivo e validação de cortes/keyframes
  const relinkManual = migrationService.relinkProjectMedia(storage, relinkProjId, {
    mappings: [{ mediaName: wavName, newPath: explicitWavCopy }]
  });
  assert(relinkManual.ok && relinkManual.missingMedia === false && relinkManual.remainingMissing.length === 0, 'Relink manual final não zerou mídias ausentes');

  const relinkedTl = timelineEngine.getTimeline(relinkProjId);
  const relinkedVisClip = relinkedTl.clips.find(c => c.id === 'clip-vis-1');
  const relinkedAudClip = relinkedTl.clips.find(c => c.id === 'clip-aud-1');
  assert(relinkedVisClip && !relinkedVisClip.missingMedia && Math.abs(relinkedVisClip.inPoint - 0.3) < 0.01 && Math.abs(relinkedVisClip.outPoint - 1.7) < 0.01, 'Cortes do clipe visual não preservados após relink');
  assert(relinkedVisClip.keyframes?.scale?.length === 2 && relinkedVisClip.keyframes.x?.[0]?.v === 45, 'Keyframes não preservados após relink');
  assert(relinkedAudClip && !relinkedAudClip.missingMedia && Math.abs(relinkedAudClip.inPoint - 0.2) < 0.01, 'Cortes do clipe de áudio não preservados após relink');
  recordCheck('Cenário 4: Detecção de ausência, bloqueio ambíguo e relink SHA-256 preservando cortes/keyframes', true, 'auto=1, blockedAmbiguous=1, manual=1');

  /* ========================================================================
   * CENÁRIO 5: Snapshots, pre-restore e auto-recuperação de timeline corrompida
   * ====================================================================== */
  console.log('\n[Cenário 5] Snapshots (pre-restore) e auto-recuperação de timeline.json corrompido');
  const tlBeforeSnap = timelineEngine.getTimeline(projA.id);
  const snapManual = backupRecoveryService.createSnapshot(projA.id, {
    label: 'Snapshot QA Pré-Alteração',
    kind: 'manual',
    createdBy: 'qa-script'
  });
  assert(snapManual.ok && snapManual.snapshotId, 'Falha ao criar snapshot manual');

  timelineEngine.applyOperations(
    projA.id,
    [
      { type: 'deleteClip', clipId: 'clip-aud-1' },
      { type: 'addMarker', time: 0.4, label: 'Alteração pós-snapshot' }
    ],
    { client: 'qa-script', summary: 'Alteração para testar restore' }
  );
  const tlMutated = timelineEngine.getTimeline(projA.id);
  assert(tlMutated.clips.length === tlBeforeSnap.clips.length - 1, 'Mutação da timeline antes do restore não aplicada');

  const restoreRes = backupRecoveryService.restoreSnapshot(projA.id, snapManual.snapshotId, {
    createSafetySnapshot: true,
    client: 'qa-script'
  });
  assert(restoreRes.ok && restoreRes.safetySnapshotId, 'restoreSnapshot não criou safetySnapshotId pre-restore');

  const snapListing = backupRecoveryService.listSnapshots(projA.id);
  const preRestoreSnap = snapListing.snapshots.find(s => s.snapshotId === restoreRes.safetySnapshotId);
  assert(preRestoreSnap && preRestoreSnap.kind === 'pre-restore', 'Snapshot de segurança pre-restore não encontrado');

  const tlAfterRestore = timelineEngine.getTimeline(projA.id);
  assert(tlAfterRestore.clips.length === tlBeforeSnap.clips.length && tlAfterRestore.markers.length === 0, 'Timeline não foi restaurada ao estado do snapshot');

  // Garantir estado recente no .bak antes de corromper timeline.json
  timelineEngine.applyOperations(projA.id, [{ type: 'addMarker', time: 0.9, label: 'Marco no .bak' }]);
  timelineEngine.applyOperations(projA.id, [{ type: 'addMarker', time: 1.1, label: 'Marco atual antes de corromper' }]);

  const projAPaths = storage.projectPaths(projA.id);
  const tlFile = path.join(projAPaths.timeline, 'timeline.json');
  const tlBakFile = `${tlFile}.bak`;
  assert(fs.existsSync(tlBakFile), 'timeline.json.bak não foi gerado por escrita atômica');
  const expectedBakRev = JSON.parse(fs.readFileSync(tlBakFile, 'utf8')).revision;
  const lastRev = JSON.parse(fs.readFileSync(tlFile, 'utf8')).revision;

  // com o histórico inteiro, a recuperação traz a última revisão (o instantâneo mais novo), não a anterior do .bak
  fs.writeFileSync(tlFile, '{"corrupted_json": [', 'utf8');
  const recoveredTl = timelineEngine.getTimeline(projA.id);
  assert(recoveredTl && recoveredTl._recoveredFromCorruption?.source === `${lastRev}.json`, `Auto-recuperação não usou o instantâneo mais novo (${recoveredTl?._recoveredFromCorruption?.source})`);
  assert(recoveredTl.revision === lastRev, `Revisão recuperada (${recoveredTl.revision}) difere da última gravada (${lastRev})`);
  const recoveryReport = backupRecoveryService.getSystemRecoveryReport();
  assert(recoveryReport.corruptedTimelineProjects.some(p => p.projectId === projA.id && p.noticeId), 'getSystemRecoveryReport não reportou a recuperação pendente de aviso');
  // visto o aviso, o projeto sai da lista (a cópia do arquivo danificado continua na pasta)
  timelineEngine.recoveryNotice(projA.id, { clear: true });
  assert(!backupRecoveryService.getSystemRecoveryReport().corruptedTimelineProjects.some(p => p.projectId === projA.id), 'recuperação já vista continua na tela inicial');

  // sem o instantâneo mais novo (queda antes de ele chegar ao disco), vale a cópia de segurança: perde só a última edição
  timelineEngine.applyOperations(projA.id, [{ type: 'addMarker', time: 1.3, label: 'Marco que só o .bak não tem' }]);
  const bakRev = JSON.parse(fs.readFileSync(tlBakFile, 'utf8')).revision;
  fs.rmSync(path.join(projAPaths.revisions, `${JSON.parse(fs.readFileSync(tlFile, 'utf8')).revision}.json`), { force: true });
  fs.writeFileSync(tlFile, '', 'utf8');
  const fromBak = timelineEngine.getTimeline(projA.id);
  assert(fromBak._recoveredFromCorruption?.source === 'timeline.json.bak' && fromBak.revision === bakRev, `Sem o instantâneo novo, a recuperação não usou o .bak (${fromBak._recoveredFromCorruption?.source}, ${fromBak.revision})`);
  timelineEngine.recoveryNotice(projA.id, { clear: true });
  recordCheck('Cenário 5: Snapshots pre-restore e recuperação de timeline.json via .bak', true, `safety=${restoreRes.safetySnapshotId}, recovered=${recoveredTl.revision}`);

  /* ========================================================================
   * CENÁRIO 6: Armazenamento em 8 categorias e regras de limpeza segura
   * ====================================================================== */
  console.log('\n[Cenário 6] Armazenamento em 8 categorias, dry-run e limpeza segura');
  const inactiveProjPaths = storage.projectPaths(impLight.project.id);
  fs.mkdirSync(path.join(inactiveProjPaths.proxies, 'thumbs'), { recursive: true });
  fs.mkdirSync(path.join(inactiveProjPaths.proxies, 'storyboard'), { recursive: true });

  const dummyProxyFile = path.join(inactiveProjPaths.proxies, 'sample.proxy.mp4');
  const dummyThumbFile = path.join(inactiveProjPaths.proxies, 'thumbs', 'thumb-1.jpg');
  const dummySbFile = path.join(inactiveProjPaths.proxies, 'storyboard', 'sb-1.jpg');
  const dummyAnalysisCacheFile = path.join(inactiveProjPaths.analysis, 'sample.silences.json');
  const dummyTempInactiveFile = path.join(inactiveProjPaths.temp, 'orphan-render.tmp');
  const dummyExportProjFile = path.join(inactiveProjPaths.exports, 'keep-me-export.mp4');
  const dummyTempActiveFile = path.join(projAPaths.temp, 'active-job.tmp');

  fs.writeFileSync(dummyProxyFile, Buffer.alloc(2048, 1));
  fs.writeFileSync(dummyThumbFile, Buffer.alloc(1024, 2));
  fs.writeFileSync(dummySbFile, Buffer.alloc(1024, 3));
  fs.writeFileSync(dummyAnalysisCacheFile, JSON.stringify({ silences: [] }));
  fs.writeFileSync(dummyTempInactiveFile, Buffer.alloc(4096, 4));
  fs.writeFileSync(dummyExportProjFile, Buffer.alloc(2048, 5));
  fs.writeFileSync(dummyTempActiveFile, Buffer.alloc(2048, 6));

  // Simular modelo Whisper em appData/models/whisper/tiny (deve permanecer protegido)
  const simWhisperDir = path.join(tmpAppData, 'models', 'whisper', 'tiny');
  fs.mkdirSync(simWhisperDir, { recursive: true });
  const simModelBin = path.join(simWhisperDir, 'model.bin');
  fs.writeFileSync(simModelBin, Buffer.alloc(1024 * 1024 + 128, 7));
  fs.writeFileSync(path.join(simWhisperDir, 'config.json'), '{}');
  fs.writeFileSync(path.join(simWhisperDir, 'tokenizer.json'), '{}');

  // Cache global
  const globalCacheFile = path.join(tmpAppData, 'cache', 'global-qa.cache');
  fs.mkdirSync(path.dirname(globalCacheFile), { recursive: true });
  fs.writeFileSync(globalCacheFile, Buffer.alloc(1536, 8));

  const storageUsage = await dependencyManager.getStorageUsage();
  const expectedCategories = [
    'projectMedia',
    'proxies',
    'thumbnails',
    'analysisCache',
    'tempRenders',
    'exports',
    'backups',
    'modelsAndDeps'
  ];
  assert(storageUsage.ok, 'getStorageUsage falhou');
  assert(Object.values(storageUsage.categories).reduce((sum, category) => sum + category.bytes, 0) === storageUsage.usage.totalBytes, 'Total de armazenamento diverge das categorias');
  for (const catKey of expectedCategories) {
    assert(Boolean(storageUsage.categories[catKey]), `Categoria ausente em getStorageUsage: ${catKey}`);
  }
  assert(storageUsage.categories.projectMedia.protected === true && storageUsage.categories.projectMedia.cleanable === false, 'projectMedia deve ser protegido');
  assert(storageUsage.categories.modelsAndDeps.protected === true && storageUsage.categories.modelsAndDeps.cleanable === false, 'modelsAndDeps deve ser protegido');
  assert(Array.isArray(storageUsage.projectsBreakdown) && storageUsage.projectsBreakdown.length >= 3, 'projectsBreakdown incompleto');

  const cleanupOpts = {
    categories: expectedCategories,
    confirmExports: false,
    confirmBackups: false,
    activeProjectIds: [projA.id]
  };

  const dryPreview = await dependencyManager.previewStorageCleanup(cleanupOpts);
  assert(dryPreview.ok && dryPreview.dryRun === true && dryPreview.totalFilesToDelete >= 5, 'previewStorageCleanup não listou arquivos limpáveis');
  assert(dryPreview.skippedActiveProjects.includes(projA.id), 'previewStorageCleanup não ignorou projeto em activeProjectIds');
  for (const blocked of ['projectMedia', 'modelsAndDeps', 'exports', 'backups']) {
    assert(dryPreview.blockedCategories.some(b => b.category === blocked), `Categoria protegida/não confirmada não bloqueada: ${blocked}`);
  }
  assert(fs.existsSync(dummyTempInactiveFile), 'Dry-run apagou arquivo indevidamente');

  const cleanupExec = await dependencyManager.executeStorageCleanup(cleanupOpts);
  assert(cleanupExec.ok && cleanupExec.filesRemoved >= 5 && cleanupExec.bytesFreed > 0, 'executeStorageCleanup não removeu caches/temps esperados');
  assert(!fs.existsSync(dummyProxyFile) && !fs.existsSync(dummyThumbFile) && !fs.existsSync(dummySbFile), 'Proxies/thumbs/storyboard não foram limpos');
  assert(!fs.existsSync(dummyAnalysisCacheFile) && !fs.existsSync(dummyTempInactiveFile) && !fs.existsSync(globalCacheFile), 'Cache de análise/temp não foi limpo');

  // Garantias de proteção
  assert(fs.existsSync(path.join(projAPaths.raw, visualName)), 'Mídia raw/ foi removida indevidamente!');
  assert(fs.existsSync(path.join(inactiveProjPaths.analysis, 'media-index.json')), 'media-index.json foi removido indevidamente!');
  assert(fs.existsSync(simModelBin), 'Modelo Whisper simulado foi removido indevidamente!');
  assert(fs.existsSync(dummyExportProjFile) && fs.existsSync(fullZipPath), 'Exportação não confirmada foi removida indevidamente!');
  assert(fs.existsSync(dummyTempActiveFile), 'Temp de projeto em activeProjectIds foi removido indevidamente!');
  recordCheck('Cenário 6: inventário, dry-run, limpeza segura e proteções (raw/Whisper/exports/activeProjectIds)', true, `removidos=${cleanupExec.filesRemoved}, freed=${cleanupExec.bytesFreed}B`);

  /* ========================================================================
   * CENÁRIO 7 + MCP + TESTES NEGATIVOS DE SEGURANÇA + SERVIDOR HTTP
   * ====================================================================== */
  console.log('\n[Cenário 7] Segurança ZIP, ferramentas MCP e rotas REST em porta efêmera');

  // 7a. ZIPs maliciosos (Path Traversal e Executável proibido)
  const validManifestBuf = Buffer.from(
    JSON.stringify({
      packageFormat: 'creative-studio-project-package',
      schemaVersion: 1,
      mode: 'lightweight',
      mediaReferences: [],
      files: []
    })
  );
  const validProjectBuf = Buffer.from(JSON.stringify({ id: 'evil-proj', title: 'Evil' }));
  const validTimelineBuf = Buffer.from(JSON.stringify({ projectId: 'evil-proj', tracks: [], clips: [] }));

  const evilTraversalZip = path.join(tmpEvilZips, 'evil-traversal.zip');
  writeRawTestZip(evilTraversalZip, [
    { name: 'manifest.json', data: validManifestBuf },
    { name: 'project.json', data: validProjectBuf },
    { name: 'timeline/timeline.json', data: validTimelineBuf },
    { name: '../evil.txt', data: 'escape' }
  ]);
  await expectError(
    () => projectPackageService.inspectProjectPackage(evilTraversalZip),
    /PATH_TRAVERSAL|UNSAFE_ARCHIVE_PATH|SECURITY_UNSAFE_PATH/i,
    'inspectProjectPackage path traversal'
  );
  await expectError(
    () => projectPackageService.importProjectPackage(evilTraversalZip),
    /PATH_TRAVERSAL|UNSAFE_ARCHIVE_PATH|SECURITY_UNSAFE_PATH/i,
    'importProjectPackage path traversal'
  );

  const evilExeZip = path.join(tmpEvilZips, 'evil-exe.zip');
  writeRawTestZip(evilExeZip, [
    { name: 'manifest.json', data: validManifestBuf },
    { name: 'project.json', data: validProjectBuf },
    { name: 'timeline/timeline.json', data: validTimelineBuf },
    { name: 'raw/payload.exe', data: 'MZfake-exe' }
  ]);
  await expectError(
    () => projectPackageService.inspectProjectPackage(evilExeZip),
    /FORBIDDEN_FILE_TYPE/i,
    'inspectProjectPackage payload.exe'
  );
  await expectError(
    () => projectPackageService.importProjectPackage(evilExeZip),
    /FORBIDDEN_FILE_TYPE/i,
    'importProjectPackage payload.exe'
  );
  recordCheck('Testes negativos ZIP: Path Traversal (../evil.txt) e payload.exe rejeitados', true);

  // 7b. Ferramentas MCP via executeMcpTool
  const mcpDup = await executeMcpTool('project_duplicate', { projectId: projA.id, title: 'MCP Clone QA' });
  assert(mcpDup.ok && mcpDup.project?.id, 'MCP project_duplicate falhou');
  const mcpProjId = mcpDup.project.id;

  const mcpSnap = await executeMcpTool('project_create_snapshot', { projectId: mcpProjId, label: 'MCP Snap QA' });
  assert(mcpSnap.ok && mcpSnap.snapshotId, 'MCP project_create_snapshot falhou');

  const mcpSnapList = await executeMcpTool('project_list_snapshots', { projectId: mcpProjId });
  assert(
    mcpSnapList.ok && Array.isArray(mcpSnapList.snapshots) && mcpSnapList.snapshots.some(s => s.snapshotId === mcpSnap.snapshotId),
    'MCP project_list_snapshots não retornou array snapshots com o snapshot criado'
  );

  const mcpIntegrity = await executeMcpTool('project_inspect_integrity', { projectId: mcpProjId });
  assert(
    mcpIntegrity.ok === true &&
      mcpIntegrity.projectId === mcpProjId &&
      mcpIntegrity.snapshotCount >= 1 &&
      mcpIntegrity.latestSnapshot?.snapshotId === mcpSnap.snapshotId &&
      mcpIntegrity.systemRecovery?.ok === true,
    'MCP project_inspect_integrity falhou (snapshotCount/latestSnapshot/systemRecovery)'
  );

  await expectError(
    () => executeMcpTool('project_restore_snapshot', { projectId: mcpProjId, snapshotId: mcpSnap.snapshotId }),
    /CONFIRMATION_REQUIRED/i,
    'MCP project_restore_snapshot sem confirm'
  );
  const mcpRestore = await executeMcpTool('project_restore_snapshot', {
    projectId: mcpProjId,
    snapshotId: mcpSnap.snapshotId,
    confirm: true
  });
  assert(mcpRestore.ok && mcpRestore.safetySnapshotId, 'MCP project_restore_snapshot com confirm: true falhou');

  const mcpZipOut = path.join(tmpExports, 'mcp-export.zip');
  const mcpExport = await executeMcpTool('project_export_package', {
    projectId: mcpProjId,
    mode: 'full',
    outputPath: mcpZipOut,
    overwrite: true
  });
  assert(mcpExport.ok && fs.existsSync(mcpZipOut), 'MCP project_export_package falhou');

  const mcpImport = await executeMcpTool('project_import_package', {
    packagePath: mcpZipOut,
    conflictPolicy: 'new_project',
    customTitle: 'MCP Imported QA'
  });
  assert(mcpImport.ok && mcpImport.project?.id && mcpImport.project.id !== mcpProjId, 'MCP project_import_package falhou');
  await expectError(
    () => executeMcpTool('project_import_package', { packagePath: mcpZipOut, conflictPolicy: 'abort' }),
    /PROJECT_EXISTS/i,
    'MCP project_import_package conflictPolicy=abort'
  );
  await expectError(
    () => executeMcpTool('project_import_package', { packagePath: mcpZipOut, conflictPolicy: 'replace_existing' }),
    /CONFIRMATION_REQUIRED|REPLACE_CONFIRMATION_REQUIRED/i,
    'MCP project_import_package replace_existing sem confirmReplace'
  );
  const markerCountBeforeReplace = timelineEngine.getTimeline(mcpProjId).markers.length;
  timelineEngine.applyOperations(mcpProjId, [{ type: 'addMarker', time: 0.5, label: 'Antes do replace_existing' }]);
  assert(
    timelineEngine.getTimeline(mcpProjId).markers.length === markerCountBeforeReplace + 1,
    'Falha ao adicionar marcador temporário antes de replace_existing'
  );
  const mcpReplace = await executeMcpTool('project_import_package', {
    packagePath: mcpZipOut,
    conflictPolicy: 'replace_existing',
    confirmReplace: true
  });
  assert(mcpReplace.ok && mcpReplace.project?.id === mcpProjId, 'MCP project_import_package replace_existing não preservou/substituiu o ID conflitante');
  const tlAfterReplace = timelineEngine.getTimeline(mcpProjId);
  assert(
    tlAfterReplace.markers.length === markerCountBeforeReplace &&
      !tlAfterReplace.markers.some(m => m.label === 'Antes do replace_existing'),
    'replace_existing não substituiu a timeline pelo pacote'
  );
  assert(
    backupRecoveryService.listSnapshots(mcpProjId).snapshots.some(s => s.kind === 'pre-import'),
    'replace_existing não gerou snapshot pre-import de segurança'
  );
  assert(
    storage.listDeletedProjectBackups().some(b => b.projectId === mcpProjId),
    'replace_existing não gerou backup do projeto substituído'
  );
  const mcpImportedId = mcpImport.project.id;

  // Testar media_relink via MCP (apaga mídia e reconecta via exactDir)
  fs.rmSync(path.join(storage.projectPaths(mcpImportedId).raw, visualName), { force: true });
  const mcpScan = await executeMcpTool('media_relink', {
    projectId: mcpImportedId,
    scanOnly: true,
    searchDirectory: tmpRelinkPool
  });
  assert(mcpScan.ok && mcpScan.items.some(i => i.mediaName === visualName && i.bestCandidate?.autoSelect === true), 'MCP media_relink scanOnly falhou');
  const mcpRelink = await executeMcpTool('media_relink', {
    projectId: mcpImportedId,
    searchDirectory: tmpRelinkPool
  });
  assert(mcpRelink.ok && mcpRelink.relinked.length === 1 && !mcpRelink.missingMedia, 'MCP media_relink falhou');

  const mcpUsage = await executeMcpTool('storage_get_usage', {});
  assert(mcpUsage.ok && Object.keys(mcpUsage.categories).some(key => key === 'optionalComponents'), 'MCP storage_get_usage falhou');
  assert(Object.values(mcpUsage.categories).reduce((sum, category) => sum + category.bytes, 0) === mcpUsage.usage.totalBytes, 'Total MCP diverge das categorias');

  const mcpCleanupDry = await executeMcpTool('storage_cleanup', { categories: ['tempRenders'], dryRun: true });
  assert(mcpCleanupDry.ok && mcpCleanupDry.dryRun === true, 'MCP storage_cleanup dryRun falhou');
  await expectError(
    () => executeMcpTool('storage_cleanup', { categories: ['tempRenders'], dryRun: false }),
    /CONFIRMATION_REQUIRED/i,
    'MCP storage_cleanup real sem confirm'
  );
  const mcpCleanupReal = await executeMcpTool('storage_cleanup', {
    categories: ['tempRenders'],
    dryRun: false,
    confirm: true
  });
  assert(mcpCleanupReal.ok, 'MCP storage_cleanup real com confirm: true falhou');

  await expectError(
    () => executeMcpTool('project_delete', { projectId: mcpImportedId }),
    /CONFIRMATION_REQUIRED/i,
    'MCP project_delete sem confirm'
  );
  const mcpDel = await executeMcpTool('project_delete', { projectId: mcpImportedId, confirm: true });
  assert(mcpDel.ok && !storage.getProject(mcpImportedId), 'MCP project_delete com confirm: true falhou');
  assert(storage.listDeletedProjectBackups().some(b => b.projectId === mcpImportedId), 'Backup do projeto excluído via MCP não encontrado');
  recordCheck('MCP Tools (11 ferramentas validadas incluindo guards de confirmação)', true);

  // 7c. Servidor HTTP em porta efêmera (listen(0)) e rotas REST
  httpServer = createHttpServer({ disableProcessExit: true });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const rList = await httpJson(baseUrl, 'GET', '/api/editor/projects');
  assert(rList.status === 200 && Array.isArray(rList.data.projects) && Array.isArray(rList.data.templates), 'GET /api/editor/projects falhou');
  const summaryProjA = rList.data.projects.find(p => p.id === projA.id);
  assert(summaryProjA && summaryProjA.sizeBytes > 0, 'sizeBytes de projA em /api/editor/projects deve ser > 0');

  const rPin = await httpJson(baseUrl, 'POST', `/api/projects/${encodeURIComponent(projA.id)}/pin`, { pinned: false });
  assert(rPin.status === 200 && rPin.data.ok && rPin.data.summary?.pinned === false, 'POST /api/projects/:id/pin falhou');

  const rSnapCreate = await httpJson(baseUrl, 'POST', `/api/projects/${encodeURIComponent(projA.id)}/snapshots`, { label: 'REST Snap' });
  assert(rSnapCreate.status === 201 && rSnapCreate.data.ok && rSnapCreate.data.snapshotId, 'POST /api/projects/:id/snapshots falhou');

  const rSnapList = await httpJson(baseUrl, 'GET', `/api/projects/${encodeURIComponent(projA.id)}/snapshots`);
  assert(
    rSnapList.status === 200 &&
      rSnapList.data.ok &&
      Array.isArray(rSnapList.data.snapshots) &&
      rSnapList.data.snapshots.some(s => s.snapshotId === rSnapCreate.data.snapshotId),
    'GET /api/projects/:id/snapshots falhou'
  );

  const rIntegrity = await httpJson(baseUrl, 'GET', `/api/projects/${encodeURIComponent(projA.id)}/integrity`);
  assert(rIntegrity.status === 200 && typeof rIntegrity.data.missingCount === 'number', 'GET /api/projects/:id/integrity falhou');

  const emptyThumbProj = storage.createProject({ title: 'Sem Miniatura QA', format: '16:9', resolution: '1080p', fps: 30 });
  const rThumbEmpty = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(emptyThumbProj.id)}/thumbnail`);
  assert(rThumbEmpty.status === 404, `GET /api/projects/:id/thumbnail sem mídia deveria retornar 404 e não 500 (retornou ${rThumbEmpty.status})`);
  const rThumbValid = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projA.id)}/thumbnail`);
  assert(rThumbValid.status !== 500, 'GET /api/projects/:id/thumbnail retornou HTTP 500 inesperado');
  assert(
    rThumbValid.status === 200 && /image\//i.test(rThumbValid.headers.get('content-type') || '') && (await rThumbValid.arrayBuffer()).byteLength > 0,
    `GET /api/projects/:id/thumbnail com clipe falhou (status=${rThumbValid.status})`
  );

  const rStorage = await httpJson(baseUrl, 'GET', '/api/system/storage');
  assert(rStorage.status === 200 && rStorage.data.ok && Object.keys(rStorage.data.categories || {}).includes('optionalComponents') &&
    Object.values(rStorage.data.categories).reduce((sum, category) => sum + category.bytes, 0) === rStorage.data.usage.totalBytes, 'GET /api/system/storage falhou');

  const rRecovery = await httpJson(baseUrl, 'GET', '/api/system/recovery');
  assert(
    rRecovery.status === 200 &&
      rRecovery.data.ok &&
      Array.isArray(rRecovery.data.deletedProjectBackups) &&
      rRecovery.data.deletedProjectBackups.some(b => b.projectId === mcpImportedId),
    'GET /api/system/recovery falhou'
  );

  const rMalicious = await httpJson(baseUrl, 'POST', '/api/packages/inspect', { packagePath: evilTraversalZip });
  assert(!rMalicious.ok && rMalicious.status === 403, `POST /api/packages/inspect deveria retornar 403 para ZIP malicioso (retornou ${rMalicious.status})`);

  recordCheck('Servidor HTTP (porta efêmera) e rotas REST validadas', true, `127.0.0.1:${port}`);

  console.log(`\nResumo: ${results.length}/${results.length} verificações concluídas com sucesso.`);
}

main()
  .catch(err => {
    console.error('\nERRO DE VERIFICAÇÃO:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (httpServer) {
      try { httpServer.closeAllConnections?.(); } catch {}
      await new Promise(resolve => {
        try { httpServer.close(() => resolve()); } catch { resolve(); }
      });
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });
