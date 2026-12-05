'use strict';

/**
 * Fontes embarcadas (SIL Open Font License, licenças em src/assets/fonts/OFL-*.txt).
 * Registradas no @napi-rs/canvas para que a exportação use exatamente as mesmas famílias que o
 * preview do editor carrega via @font-face (/core/fonts/...). Assim a tipografia não depende das
 * fontes instaladas na máquina.
 */
const fs = require('node:fs');
const path = require('node:path');

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const BUNDLED_FONTS = [
  { family: 'Inter', file: 'Inter-400.woff2', weight: 400 },
  { family: 'Inter', file: 'Inter-700.woff2', weight: 700 },
  { family: 'Inter', file: 'Inter-800.woff2', weight: 800 },
  { family: 'Inter', file: 'Inter-900.woff2', weight: 900 },
  { family: 'EB Garamond', file: 'EBGaramond-400.woff2', weight: 400 },
  { family: 'EB Garamond', file: 'EBGaramond-700.woff2', weight: 700 },
  { family: 'JetBrains Mono', file: 'JetBrainsMono-400.woff2', weight: 400 },
  { family: 'JetBrains Mono', file: 'JetBrainsMono-700.woff2', weight: 700 }
];

let registered = false;
function registerBundledFonts(canvasLib) {
  // fontes enviadas nos kits de marca (podem chegar com o app aberto: verifica toda vez, é barato)
  try { require('./project/brand-kits').brandKits.registerFonts(canvasLib); } catch { /* opcional */ }
  if (registered) return;
  registered = true;
  let lib = canvasLib;
  try { lib = lib || require('@napi-rs/canvas'); } catch { return; }
  for (const f of BUNDLED_FONTS) {
    const file = path.join(FONT_DIR, f.file);
    try { if (fs.existsSync(file)) lib.GlobalFonts.registerFromPath(file, f.family); } catch { /* fonte opcional */ }
  }
}

module.exports = { FONT_DIR, BUNDLED_FONTS, registerBundledFonts };
