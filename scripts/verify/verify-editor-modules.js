'use strict';

// These files execute as browser ES modules. Check in that mode explicitly:
// Node's automatic module detection can accept an invalid browser module.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function verifyEditorModules(backendRoot = path.resolve(__dirname, '../..')) {
  const dir = path.join(backendRoot, 'web', 'editor', 'js');
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.js'));
  for (const name of files) {
    const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
      input: fs.readFileSync(path.join(dir, name)), encoding: 'utf8', windowsHide: true
    });
    if (result.error || result.status !== 0) {
      throw new Error(`Invalid editor ES module: ${name}\n${result.error?.message || result.stderr}`);
    }
  }
  // Camada React compilada (frontend/ → web/editor/app). Precisa existir e ser um ES module válido.
  const bundle = path.join(backendRoot, 'web', 'editor', 'app', 'editor-app.js');
  if (!fs.existsSync(bundle)) throw new Error(`React UI bundle missing: ${bundle} (run "npm run ui:build")`);
  const res = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: fs.readFileSync(bundle), encoding: 'utf8', windowsHide: true });
  if (res.error || res.status !== 0) throw new Error(`Invalid React UI bundle
${res.error?.message || res.stderr}`);
  if (!fs.existsSync(path.join(backendRoot, 'web', 'editor', 'app', 'editor-app.css'))) throw new Error('React UI stylesheet missing (editor-app.css)');
  // Consistência fonte ↔ bundle: só no repositório (o runtime empacotado não traz frontend/).
  const appDir = path.join(backendRoot, 'web', 'editor', 'app');
  const stampFile = path.join(appDir, 'build-stamp.json');
  const frontendDir = path.join(backendRoot, 'frontend');
  if (!fs.existsSync(stampFile)) throw new Error('React UI build stamp missing (web/editor/app/build-stamp.json) — run "npm run ui:build"');
  const { sourceHash, bundleHash } = require('../build/ui-source-hash');
  const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
  if (stamp.bundle !== bundleHash(appDir)) throw new Error('React UI bundle differs from its build stamp (edited by hand?) — run "npm run ui:build"');
  if (fs.existsSync(frontendDir) && stamp.source !== sourceHash(frontendDir)) throw new Error('React UI bundle is stale: frontend/ changed since the last build — run "npm run ui:build"');
  console.log(`[verify-editor-modules] ${files.length} browser modules + React bundle passed (${backendRoot}).`);
}

if (require.main === module) verifyEditorModules(process.argv[2]);
module.exports = { verifyEditorModules };
