'use strict';
// Carimbo de consistência fonte ↔ bundle da camada React (frontend/ → web/editor/app).
// O build grava `web/editor/app/build-stamp.json`; `verify-editor-modules` recalcula e falha se o bundle
// commitado estiver desatualizado em relação às fontes (ou se o bundle tiver sido editado à mão).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SOURCE_EXT = /\.(ts|tsx|mts|css|json)$/;

function listSources(frontendDir) {
  const out = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (SOURCE_EXT.test(e.name)) out.push(p);
    }
  };
  walk(frontendDir);
  return out.sort();
}

// Normaliza fim de linha para o carimbo não depender de core.autocrlf.
const normalized = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

function sourceHash(frontendDir) {
  const h = crypto.createHash('sha256');
  for (const f of listSources(frontendDir)) {
    h.update(path.relative(frontendDir, f).split(path.sep).join('/'));
    h.update('\0');
    h.update(normalized(f));
    h.update('\0');
  }
  return h.digest('hex');
}

function bundleHash(appDir) {
  const h = crypto.createHash('sha256');
  for (const name of ['editor-app.js', 'editor-app.css']) {
    const p = path.join(appDir, name);
    h.update(name); h.update('\0');
    if (fs.existsSync(p)) h.update(normalized(p));
    h.update('\0');
  }
  return h.digest('hex');
}

module.exports = { sourceHash, bundleHash, listSources };
