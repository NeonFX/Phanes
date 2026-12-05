#!/usr/bin/env node
'use strict';
/**
 * Pacote de publicação copiável: título, abertura e tags escritos uma vez viram os textos de cada rede.
 * YouTube: descrição com capítulos (só dos marcadores, nunca nomes de arquivo) e até 3 hashtags; tags ≤ 500.
 * Instagram/TikTok: legenda com hashtags acentuadas. O que a pessoa escreve fica salvo no projeto. Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-pubcopy-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
process.env.CREATIVE_STUDIO_AUTO_VERSIONS = '0';
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const { copyPackage, saveCopyInput } = require(path.join(ROOT, 'src/integrations/publish-adapter'));

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

try {
  const pid = storage.createProject({ title: 'Como editar rápido', format: '16:9', resolution: '720p', fps: 30 }).id;
  te.applyOperations(pid, [{ type: 'addClip', clipId: 'v', trackId: 'v1', mediaName: 'IMG_2034.mp4', label: 'IMG_2034.mp4', start: 0, duration: 120 }], { client: 'teste' });

  check('sem marcadores: nenhum capítulo inventado de nome de arquivo', () => {
    const p = copyPackage(pid);
    assert.equal(p.chapters.length, 0);
    assert.equal(p.chaptersValid, false);
    assert.match(p.chaptersProblem, /Sem capítulos/);
    assert.doesNotMatch(p.youtube.description, /IMG_2034/);
  });

  check('o que a pessoa escreve é salvo e monta os textos de cada rede', () => {
    const p = saveCopyInput(pid, { title: 'Edite 2x mais rápido', intro: 'Três atalhos que mudam tudo.', tags: '#edição de vídeo, tutorial, Phanes' });
    assert.deepEqual(p.input.tags, ['edição de vídeo', 'tutorial', 'Phanes']);
    assert.equal(p.youtube.title, 'Edite 2x mais rápido');
    assert.equal(p.youtube.tags, 'edição de vídeo, tutorial, Phanes');
    assert.equal(p.youtube.description, 'Três atalhos que mudam tudo.\n\n#ediçãodevídeo #tutorial #Phanes');
    assert.equal(p.instagram.caption, 'Três atalhos que mudam tudo.\n\n#ediçãodevídeo #tutorial #Phanes');
    assert.match(p.tiktok.caption, /^Edite 2x mais rápido · Três atalhos/);
    assert.deepEqual(storage.getProject(pid).publishText.tags, ['edição de vídeo', 'tutorial', 'Phanes']);
  });

  check('capítulos dos marcadores entram na descrição do YouTube', () => {
    te.applyOperations(pid, [
      { type: 'addMarker', time: 0, label: 'Abertura', category: 'chapter' },
      { type: 'addMarker', time: 25, label: 'Atalho J/K/L', category: 'chapter' },
      { type: 'addMarker', time: 70, label: 'Inserir e sobrescrever', category: 'chapter' }
    ], { client: 'teste' });
    const p = copyPackage(pid);
    assert.equal(p.chaptersValid, true);
    assert.equal(p.youtube.description, 'Três atalhos que mudam tudo.\n\n00:00 Abertura\n00:25 Atalho J/K/L\n01:10 Inserir e sobrescrever\n\n#ediçãodevídeo #tutorial #Phanes');
    assert.doesNotMatch(p.instagram.caption, /00:25/, 'Instagram não leva capítulos');
  });

  check('tags do YouTube param antes de 500 caracteres', () => {
    const many = Array.from({ length: 30 }, (_, i) => `tag longa número ${i} ${'x'.repeat(10)}`);
    const p = saveCopyInput(pid, { tags: many });
    assert.ok(p.youtube.tags.length <= 500);
    assert.ok(p.youtube.tags.split(', ').length < 30);
  });

  console.log(`\nverify-publish-copy: ${passed} checks ok`);
} catch (err) {
  console.error('FALHOU:', err.stack || err);
  process.exitCode = 1;
} finally {
  try { fs.rmSync(OUT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
