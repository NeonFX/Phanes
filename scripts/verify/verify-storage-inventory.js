'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'phanes-storage-test-'));
  const appData = path.join(root, 'appdata');
  const workspace = path.join(appData, 'workspace');
  const projectsRoot = path.join(root, 'external-projects');
  const exportsRoot = path.join(root, 'external-exports');
  const cacheRoot = path.join(workspace, 'cache');
  const optionalRoot = path.join(appData, 'optional', 'qwen-tts');
  process.env.CREATIVE_STUDIO_APPDATA_DIR = appData;
  process.env.CREATIVE_STUDIO_STORAGE = workspace;
  process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(root, 'legacy');
  process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
  delete process.env.CREATIVE_STUDIO_RUNTIME_DIR;
  delete process.env.CREATIVE_STUDIO_INSTALL_DIR;

  async function fixture(file, bytes) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.alloc(bytes));
    return file;
  }

  try {
    const { storage } = require('../../src/core/storage');
    const { dependencyManager } = require('../../src/core/dependency-manager');
    storage.saveDesktopSettings({ projectsDir: projectsRoot, exportsDir: exportsRoot, cacheDir: cacheRoot });
    const project = storage.createProject({ title: 'Inventário', fps: 30 });
    const base = path.join(projectsRoot, project.id);
    const empty = await dependencyManager.getStorageUsage();
    const original = await fixture(path.join(base, 'raw', 'original.mp4'), 1000);
    await fixture(path.join(base, 'timeline', 'fixture.json'), 150);
    await fixture(path.join(base, 'analysis', 'media-index.json'), 101);
    await fixture(path.join(base, 'analysis', 'narrations', 'narracao.wav'), 90);
    await fixture(path.join(base, 'outputs', 'final.mp4'), 100);
    await fixture(path.join(base, 'proxies', 'thumbs', 'still.png'), 81);
    await fixture(path.join(base, 'proxies', 'work.part'), 79);
    await fixture(path.join(base, 'analysis', 'scenes.json'), 67);
    await fixture(path.join(cacheRoot, 'cache.bin'), 500);
    await fixture(path.join(appData, 'logs', 'session.log'), 321);
    await fixture(path.join(workspace, 'library', 'shared.bin'), 234);
    await fixture(path.join(exportsRoot, 'final.mp4'), 456);
    const blob = await fixture(path.join(optionalRoot, 'blobs', 'checkpoint.bin'), 4000);
    await fs.mkdir(path.join(optionalRoot, 'models'), { recursive: true });
    await fs.link(blob, path.join(optionalRoot, 'models', 'checkpoint.bin'));
    await fixture(path.join(appData, 'models', 'whisper', 'model.bin'), 200);
    await fixture(path.join(appData, 'secrets', 'account', 'fixture.bin'), 31);

    const report = await dependencyManager.getStorageUsage();
    const { categories, usage, projectsBreakdown } = report;
    assert.equal(usage.totalBytes, Object.values(categories).reduce((sum, item) => sum + item.bytes, 0));
    const expected = {
      projectMedia: 1000, projectData: 341, exports: 556, analysisCache: 567, thumbnails: 81,
      tempRenders: 79, optionalComponents: 4000, modelsAndDeps: 200, assets: 234, logs: 321
    };
    for (const [category, bytes] of Object.entries(expected)) assert.equal(categories[category].bytes - empty.categories[category].bytes, bytes, category);
    assert.ok(categories.appData.bytes >= 31);
    assert.equal(usage.unreadable, 0);
    const measured = projectsBreakdown.find(row => row.id === project.id);
    const emptyProject = empty.projectsBreakdown.find(row => row.id === project.id);
    assert.equal(measured.totalBytes - emptyProject.totalBytes, 1668);
    assert.equal(measured.dataBytes - emptyProject.dataBytes, 341);
    assert.equal(categories.optionalComponents.fileCount, 1);

    const normal = await dependencyManager.previewStorageCleanup({ categories: ['analysisCache'] });
    assert.equal(normal.totalBytesToFree, 567);
    storage.saveDesktopSettings({ cacheDir: workspace });
    const overlap = await dependencyManager.previewStorageCleanup({ categories: ['analysisCache'] });
    assert.equal(overlap.totalBytesToFree, 67);
    assert.equal((await fs.stat(original)).size, 1000);
    assert.equal((await fs.stat(path.join(appData, 'secrets', 'account', 'fixture.bin'))).size, 31);
    assert.equal((await dependencyManager.previewStorageCleanup({ categories: [] })).totalFilesToDelete, 0);
    console.log('Storage inventory verified: category and project totals, hardlinks, external roots and cleanup boundaries.');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
