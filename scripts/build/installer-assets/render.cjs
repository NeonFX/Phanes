// Gera a arte do instalador NSIS e o ícone do aplicativo a partir de art.html (Chrome headless, sem baixar nada).
//   node scripts/build/installer-assets/render.cjs            grava os .bmp aqui e os ícones em src-tauri/icons
//   node scripts/build/installer-assets/render.cjs --bitmaps   só os .bmp (o build-desktop chama isto quando faltam)
//   node scripts/build/installer-assets/render.cjs --preview <dir>   grava PNGs de conferência em <dir>
// Os .bmp não são versionados (15 MB): são refeitos a cada build do instalador a partir da prancha.
// Bitmaps por escala do Windows (100–200%) no tamanho exato dos controles medidos com SetFont "Segoe UI" 9:
// página de boas-vindas/conclusão 579×362 e imagem do cabeçalho 175×66 a 100%.
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const puppeteer = require('puppeteer-core');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..', '..');
const FONTS = path.join(ROOT, 'src', 'assets', 'fonts');
const ICONS = path.join(ROOT, 'src-tauri', 'icons');
const SCALES = [100, 125, 150, 175, 200];
const PAGE = [579, 362], HEADER = [175, 66];
const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium'
];
const PAGES = {
  welcome: { eyebrow: 'WINDOWS X64', title: ['Instalar o', 'Phanes'] },
  progress: { eyebrow: 'INSTALAÇÃO', title: ['Instalando', 'Phanes'] },
  finish: { eyebrow: 'INSTALAÇÃO CONCLUÍDA', title: ['Phanes', 'pronto'] },
  webview: { eyebrow: 'INSTALAÇÃO', title: ['Falta o', 'WebView2'] }
};
const ACTIONS = {
  install: { text: 'Instalar Phanes', width: 154, height: 36, accent: true },
  open: { text: 'Abrir Phanes', width: 154, height: 36, accent: true },
  folder: { text: 'Alterar', width: 51, height: 23 },
  details: { text: 'Mostrar detalhes', width: 109, height: 21 },
  close: { text: 'Fechar', width: 66, height: 29 },
  prepare: { text: 'Instalar WebView2', width: 139, height: 26 },
  retry: { text: 'Tentar novamente', width: 139, height: 26 }
};

// BMP 24 bits, de baixo para cima, linhas alinhadas a 4 bytes (o que o NSIS/LoadImage espera).
function bmp({ w, h, rgba }) {
  const src = Buffer.from(rgba, 'base64'), row = (w * 3 + 3) & ~3, size = 54 + row * h, b = Buffer.alloc(size);
  b.write('BM', 0); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * h, 34); b.writeInt32LE(3780, 38); b.writeInt32LE(3780, 42);
  for (let y = 0; y < h; y++) {
    const o = 54 + (h - 1 - y) * row;
    for (let x = 0; x < w; x++) { const s = (y * w + x) * 4; b[o + x * 3] = src[s + 2]; b[o + x * 3 + 1] = src[s + 1]; b[o + x * 3 + 2] = src[s]; }
  }
  return b;
}

// PNG RGBA mínimo (para conferência visual dos bitmaps).
function png({ w, h, rgba }) {
  const src = Buffer.from(rgba, 'base64'), raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) src.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const v of buf) c = crcT[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const t = Buffer.from(type), len = Buffer.alloc(4), cr = Buffer.alloc(4); len.writeUInt32BE(data.length); cr.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, cr]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ICO com entradas PNG (formato aceito pelo Windows Vista+, pelo NSIS 3 e pelo tauri-build).
function ico(entries) {
  const head = Buffer.alloc(6 + entries.length * 16); head.writeUInt16LE(1, 2); head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach(({ n, data }, i) => {
    const e = 6 + i * 16; head[e] = n >= 256 ? 0 : n; head[e + 1] = n >= 256 ? 0 : n; head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12); offset += data.length;
  });
  return Buffer.concat([head, ...entries.map(e => e.data)]);
}

(async () => {
  const executablePath = process.env.CHROME_PATH || BROWSERS.find(p => fs.existsSync(p));
  if (!executablePath) throw new Error('Chrome/Edge não encontrado (defina CHROME_PATH)');
  const previewIdx = process.argv.indexOf('--preview');
  const previewDir = previewIdx > 0 ? path.resolve(process.argv[previewIdx + 1]) : null;
  const bitmapsOnly = process.argv.includes('--bitmaps');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phanes-installer-'));
  const browser = await puppeteer.launch({ executablePath, headless: true, userDataDir, args: ['--no-first-run'] });
  const written = [];
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); written.push(`${path.relative(ROOT, file)} ${data.length}`); };
  try {
    const page = await browser.newPage();
    await page.goto('file:///' + path.join(ROOT, 'scripts', 'build', 'brand', 'phanes-plate.html').replace(/\\/g, '/'));
    const { luminance } = await page.evaluate(() => window.renderPlates());
    await page.goto('file:///' + path.join(HERE, 'art.html').replace(/\\/g, '/'));
    const font = f => fs.readFileSync(path.join(FONTS, f)).toString('base64');
    await page.evaluate((lum, fonts) => window.setup(lum, fonts), luminance,
      [['EB Garamond', 400, font('EBGaramond-400.woff2')], ['Inter', 700, font('Inter-700.woff2')]]);

    for (const pct of SCALES) {
      const s = pct / 100;
      for (const [name, text] of Object.entries(PAGES)) {
        const px = await page.evaluate(o => window.renderPage(o), { w: Math.round(PAGE[0] * s), h: Math.round(PAGE[1] * s), s, ...text });
        if (previewDir) write(path.join(previewDir, `${name}-${pct}.png`), png(px)); else write(path.join(HERE, `${name}-${pct}.bmp`), bmp(px));
      }
      for (const [name, { text, width, height, accent }] of Object.entries(ACTIONS)) {
        const px = await page.evaluate(o => window.renderAction(o), { w: Math.round(width * s), h: Math.round(height * s), s, text, accent });
        if (previewDir) write(path.join(previewDir, `action-${name}-${pct}.png`), png(px));
        else write(path.join(HERE, `action-${name}-${pct}.bmp`), bmp(px));
      }
      const hd = await page.evaluate(o => window.renderHeader(o), { w: Math.round(HEADER[0] * s), h: Math.round(HEADER[1] * s), s });
      if (previewDir) write(path.join(previewDir, `header-${pct}.png`), png(hd)); else write(path.join(HERE, `header-${pct}.bmp`), bmp(hd));
    }

    if (bitmapsOnly) return;
    const iconPng = async n => Buffer.from((await page.evaluate(k => window.renderIcon(k), n)).split(',')[1], 'base64');
    const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
    const entries = []; for (const n of sizes) entries.push({ n, data: await iconPng(n) });
    const outDir = previewDir || ICONS;
    write(path.join(outDir, 'icon.ico'), ico(entries));
    write(path.join(outDir, 'icon.png'), await iconPng(512));
    write(path.join(outDir, '32x32.png'), entries.find(e => e.n === 32).data);
    write(path.join(outDir, '128x128.png'), entries.find(e => e.n === 128).data);
    write(path.join(outDir, '128x128@2x.png'), entries.find(e => e.n === 256).data);
    if (previewDir) for (const e of entries) write(path.join(previewDir, `icon-${e.n}.png`), e.data);
  } finally {
    await browser.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
  console.log(written.join('\n'));
})().catch(err => { console.error(err); process.exit(1); });
