'use strict';
// Ids e nomes de arquivo. Sem estado e sem dependências do projeto: pode ser importado por qualquer módulo.
const path = require('node:path');
const crypto = require('node:crypto');

function uid(prefix = '') {
  return (prefix ? prefix + '-' : '') + crypto.randomBytes(6).toString('hex');
}

function safeId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[\w.-]{1,90}$/.test(trimmed) && !trimmed.includes('..') ? trimmed : null;
}

function cleanFileName(name, fallback = 'arquivo', max = 110) {
  const full = String(name || fallback)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  // encurta o nome e n\u00e3o a extens\u00e3o: um v\u00eddeo baixado com o t\u00edtulo inteiro (120+ caracteres) perdia o ".mp4" e
  // era recusado como "formato n\u00e3o suportado"
  const ext = (full.match(/\.[a-zA-Z0-9]{1,8}$/) || [''])[0];
  const cleaned = full.length <= max ? full : full.slice(0, max - ext.length).replace(/[._-]+$/, '') + ext;
  return cleaned || fallback;
}

function normalizeMp4FileName(rawName, fallbackName = 'video-exportado') {
  const baseFallback = String(fallbackName || 'video-exportado').replace(/\.mp4$/i, '') || 'video-exportado';
  let base = path.basename(String(rawName || '').trim());
  base = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[\r\n]/g, '')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 140);
  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) {
    base = baseFallback;
  }
  if (!/\.mp4$/i.test(base)) {
    base = `${base}.mp4`;
  }
  return base;
}

module.exports = { uid, safeId, cleanFileName, normalizeMp4FileName };
