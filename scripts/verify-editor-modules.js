'use strict';

// These files execute as browser ES modules. Check in that mode explicitly:
// Node's automatic module detection can accept an invalid browser module.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function verifyEditorModules(backendRoot = path.resolve(__dirname, '..')) {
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
  console.log(`[verify-editor-modules] ${files.length} browser modules passed (${backendRoot}).`);
}

if (require.main === module) verifyEditorModules(process.argv[2]);
module.exports = { verifyEditorModules };
