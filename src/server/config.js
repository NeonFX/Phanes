'use strict';
// Endereço, porta, raiz do repositório e limites do servidor HTTP.
const fs = require('node:fs');
const path = require('node:path');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = +process.env.PORT || 4177;
const ROOT = path.resolve(__dirname, '..', '..');
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '1.0.0';
  } catch {
    return '1.0.0';
  }
})();
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const INCOMING_PACKAGES_DIR = path.join(require('node:os').tmpdir(), 'creative-studio-incoming');
// além dos formatos que o Phanes lê direto, os que a importação converte (HEIC do iPhone, .opus do WhatsApp, .mts de
// filmadora, .wmv…: src/core/media/import-formats.js)
const SUPPORTED_UPLOAD_RE = new RegExp(`\\.(mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|ogg|aac|flac|png|jpg|jpeg|webp|gif|json|lottie|${require('../core/media/import-formats').CONVERTIBLE_EXTS.join('|')})$`, 'i');
const EDITOR_DIR = path.join(ROOT, 'web', 'editor');

module.exports = {
  HOST,
  PORT,
  ROOT,
  PKG_VERSION,
  MAX_UPLOAD_BYTES,
  INCOMING_PACKAGES_DIR,
  SUPPORTED_UPLOAD_RE,
  EDITOR_DIR
};
