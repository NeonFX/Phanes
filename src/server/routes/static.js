'use strict';
// Arquivos da interface: o editor e os módulos de src/engine, que também rodam no navegador.
const path = require('node:path');
const { ROOT, EDITOR_DIR } = require('../config');
const { sendError, streamFileWithRange, NEXT } = require('../respond');

// Os módulos de src/engine que o editor carrega por <script> (a mesma lista do web/editor/index.html).
const ENGINE_SCRIPTS = new Set([
  'graphics.js', 'timebase.js', 'color-pipeline.js', 'optical-fx.js', 'director-camera.js', 'motion.js', 'color-lut.js',
  'motion-graph.js', 'motion-components.js', 'motion-render.js', 'compositor.js', 'script-markup.js'
]);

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
  const engineScript = /^\/engine\/([a-z-]+\.js)$/.exec(pathname);
  if (engineScript && ENGINE_SCRIPTS.has(engineScript[1])) {
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'engine', engineScript[1]), engineScript[1]);
  }
  if (pathname.startsWith('/core/fonts/')) {
    const rel = pathname.slice('/core/fonts/'.length);
    if (!/^[\w.-]+\.woff2$/.test(rel)) return sendError(res, 400, 'Fonte inválida');
    return await streamFileWithRange(req, res, path.join(ROOT, 'src', 'assets', 'fonts', rel), rel);
  }

  return NEXT;
}

module.exports = { handle };
