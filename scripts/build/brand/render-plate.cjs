// Renderiza a prancha da marca Phanes a partir de scripts/build/brand/phanes-plate.html (arte gerada, sem arquivos de terceiros).
// node scripts/build/brand/render-plate.cjs [--preview <dir>]
// Precisa de um Chrome ou Edge instalado (puppeteer-core, sem baixar navegador).
const fs = require('fs');
const path = require('path');
const os = require('os');
const puppeteer = require('puppeteer-core');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
];

(async () => {
  const executablePath = process.env.CHROME_PATH || BROWSERS.find(p => fs.existsSync(p));
  if (!executablePath) throw new Error('Chrome/Edge não encontrado (defina CHROME_PATH)');
  const previewIdx = process.argv.indexOf('--preview');
  const previewDir = previewIdx > 0 ? process.argv[previewIdx + 1] : null;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phanes-plate-'));
  const browser = await puppeteer.launch({ executablePath, headless: true, userDataDir, args: ['--no-first-run'] });
  try {
    const page = await browser.newPage();
    await page.goto('file:///' + path.join(__dirname, 'phanes-plate.html').replace(/\\/g, '/'));
    await page.evaluate(() => document.fonts.ready);
    const out = await page.evaluate(() => window.renderPlates());
    const write = (file, dataUrl) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64')); console.log('wrote', path.relative(ROOT, file), fs.statSync(file).size, 'bytes'); };
    if (previewDir) {
      write(path.join(previewDir, 'plate-full.png'), out.full);
      write(path.join(previewDir, 'plate-coarse.png'), out.coarse);
      write(path.join(previewDir, 'plate-luminance.png'), out.luminance);
    } else {
      write(path.join(ROOT, 'web', 'editor', 'brand', 'phanes-plate.png'), out.full);
      write(path.join(ROOT, 'src-tauri', 'ui', 'phanes-plate.png'), out.coarse);
    }
  } finally {
    await browser.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
})().catch(err => { console.error(err); process.exit(1); });
