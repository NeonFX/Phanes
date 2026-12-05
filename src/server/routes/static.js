'use strict';
// Arquivos da interface: o editor e os módulos de src/core que também rodam no navegador.
const path = require('node:path');
const { ROOT, EDITOR_DIR } = require('../config');
const { sendError, streamFileWithRange, NEXT } = require('../respond');

async function handle({ req, res, url, pathname }) {
  // Arquivos estáticos da interface Web
  // A casa do programa (projetos, agente, modelos, armazenamento, sistema) e o editor são uma única interface em /editor/.
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(302, { location: `/editor/${url.search || ''}`, 'cache-control': 'no-store' });
    return res.end();
  }
  if (pathname === '/editor' || pathname === '/editor/') {
    return await streamFileWithRange(req, res, path.join(EDITOR_DIR, 'index.html'), 'index.html');
  }
  if (pathname.startsWith('/editor/')) {
    const rel = pathname.slice('/editor/'.length);
    if (!/^[\w./-]+$/.test(rel) || rel.includes('..')) return sendError(res, 400, 'Caminho inválido');
    return await streamFileWithRange(req, res, path.join(EDITOR_DIR, rel), rel);
  }
  if (pathname === '/core/timebase.js') {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'timebase.js'), 'timebase.js');
  }
  if (pathname === '/core/color-pipeline.js') {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'color-pipeline.js'), 'color-pipeline.js');
  }
  if (pathname === '/core/optical-fx.js') {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'optical-fx.js'), 'optical-fx.js');
  }
  if (pathname === '/core/director-camera.js') {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'director-camera.js'), 'director-camera.js');
  }
  if (pathname === '/core/compositor.js') {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'compositor.js'), 'compositor.js');
  }
  if (pathname === '/core/motion.js' || pathname === '/core/color-lut.js' || pathname === '/core/motion-graph.js' || pathname === '/core/motion-render.js' || pathname === '/core/motion-components.js' || pathname === '/core/script-markup.js') {
    const base = path.basename(pathname);
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', base), base);
  }
  if (pathname === '/core/graphics.js') {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'core', 'graphics.js'), 'graphics.js');
  }
  if (pathname.startsWith('/core/fonts/')) {
    const rel = pathname.slice('/core/fonts/'.length);
    if (!/^[\w.-]+\.woff2$/.test(rel)) return sendError(res, 400, 'Fonte inválida');
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'assets', 'fonts', rel), rel);
  }

  return NEXT;
}

module.exports = { handle };
