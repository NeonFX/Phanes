'use strict';
// Configurações › Sobre: versão, de qual commit saiu o build, componentes empacotados com a licença de cada um e
// os avisos de licença que acompanham a instalação. Só lê arquivos (nenhum processo é criado).
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, PKG_VERSION } = require('./config');
const { getRuntimeDir } = require('../integrations/tool-locator');
const { isDesktopMode } = require('../core/lib/storage-paths');

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

/** Commit do checkout lido direto de .git (inclusive worktree e packed-refs), sem chamar o git. */
function gitHead(root) {
  let gitDir = path.join(root, '.git');
  try {
    if (fs.statSync(gitDir).isFile()) gitDir = path.resolve(root, readText(gitDir).replace(/^gitdir:\s*/, '').trim());
  } catch { return null; }
  const head = readText(path.join(gitDir, 'HEAD')).trim();
  if (!head) return null;
  if (!head.startsWith('ref:')) return { commit: head, branch: null };
  const ref = head.slice(4).trim();
  const common = readText(path.join(gitDir, 'commondir')).trim();
  const dirs = [gitDir, common ? path.resolve(gitDir, common) : null].filter(Boolean);
  for (const d of dirs) {
    const loose = readText(path.join(d, ref)).trim();
    if (loose) return { commit: loose, branch: ref.replace(/^refs\/heads\//, '') };
    const packed = readText(path.join(d, 'packed-refs')).split(/\r?\n/).find(l => l.endsWith(' ' + ref));
    if (packed) return { commit: packed.split(' ')[0], branch: ref.replace(/^refs\/heads\//, '') };
  }
  return null;
}

const shortVersion = v => (String(v || '').match(/version\s+(\d+(?:\.\d+)+)/i) || String(v || '').match(/(\d+(?:\.\d+)+)/) || [])[1] || (v ? String(v) : null);

// Avisos que a tela abre. Cada um aponta para arquivos conhecidos: o pedido só escolhe pelo id.
function noticeFiles() {
  const rt = getRuntimeDir();
  return {
    'third-party': { label: 'Material incorporado', license: 'MIT · Apache-2.0', file: path.join(ROOT, 'THIRD_PARTY_NOTICES.md') },
    ffmpeg: { label: 'FFmpeg', license: 'GPL-3.0', file: rt && path.join(rt, 'ffmpeg', 'LICENSE-FFMPEG.txt') },
    python: { label: 'Python', license: 'PSF-2.0', file: rt && path.join(rt, 'python', 'LICENSE-PYTHON.txt') },
    hyperframes: { label: 'HyperFrames (adaptado)', license: 'Apache-2.0', file: path.join(ROOT, 'src/vendor/professional/LICENSE-HYPERFRAMES.txt') },
    herk: { label: 'Herk Edit Kit (adaptado)', license: 'MIT', file: path.join(ROOT, 'src/vendor/professional/LICENSE-HERK.txt') },
    qwen: { label: 'Qwen3-TTS', license: 'Apache-2.0', file: path.join(ROOT, 'src/assets/tts/LICENSE-QWEN3-TTS.txt') },
    chatterbox: { label: 'Chatterbox', license: 'MIT', file: path.join(ROOT, 'src/assets/tts/LICENSE-CHATTERBOX.txt') },
    kenney: { label: 'Kenney (sons e modelos)', license: 'CC0-1.0', file: path.join(ROOT, 'src/assets/sound-packs/kenney-ui-audio/License.txt') },
    polyhaven: { label: 'Poly Haven (HDRI)', license: 'CC0-1.0', file: path.join(ROOT, 'src/assets/visual-library/polyhaven-hdri/License.txt') }
  };
}

function aboutInfo() {
  const rt = getRuntimeDir();
  const manifest = rt ? readJson(path.join(rt, 'manifest.json')) : null;
  const v = manifest?.versions || {};
  const git = manifest?.build?.commit ? null : gitHead(ROOT);
  const build = manifest?.build?.commit
    ? { commit: manifest.build.commit, short: manifest.build.short || manifest.build.commit.slice(0, 7), branch: manifest.build.branch || null, dirty: manifest.build.dirty ?? null, builtAt: manifest.stagedAt || null, source: 'runtime' }
    : git ? { commit: git.commit, short: git.commit.slice(0, 7), branch: git.branch, dirty: null, builtAt: manifest?.stagedAt || null, source: 'git' }
      : { commit: null, short: null, branch: null, dirty: null, builtAt: manifest?.stagedAt || null, source: null };
  const notices = noticeFiles();
  const components = [
    { id: 'node', name: 'Node.js', version: shortVersion(v.node || process.version), license: 'MIT' },
    { id: 'ffmpeg', name: 'FFmpeg', version: shortVersion(v.ffmpeg), license: 'GPL-3.0', notice: 'ffmpeg' },
    { id: 'python', name: 'Python', version: shortVersion(v.python), license: 'PSF-2.0', notice: 'python' },
    { id: 'faster-whisper', name: 'faster-whisper', version: shortVersion(v.fasterWhisper), license: 'MIT' },
    { id: 'ctranslate2', name: 'CTranslate2', version: shortVersion(v.ctranslate2), license: 'MIT' },
    { id: 'onnxruntime', name: 'ONNX Runtime', version: shortVersion(v.onnxruntime), license: 'MIT' },
    { id: 'mcp-sdk', name: 'MCP SDK', version: shortVersion(v.mcpSdk), license: 'MIT' }
  ].map(c => ({ ...c, bundled: Boolean(manifest), notice: c.notice && notices[c.notice]?.file && fs.existsSync(notices[c.notice].file) ? c.notice : null }));
  const inventory = rt ? readJson(path.join(rt, 'licenses.json')) : null;
  let addons = [];
  try { addons = require('../core/addons').addonStatus().addons.map(a => ({ id: a.id, label: a.label, license: a.license, installed: a.installed })); } catch {}
  return {
    name: 'Phanes',
    version: PKG_VERSION,
    mode: isDesktopMode() ? 'desktop' : 'dev',
    build,
    components,
    notices: Object.entries(notices).filter(([, n]) => n.file && fs.existsSync(n.file)).map(([id, n]) => ({ id, label: n.label, license: n.license })),
    packages: inventory ? { generatedAt: inventory.generatedAt, totals: inventory.totals, review: inventory.review || [] } : null,
    addons
  };
}

/** Texto de um aviso pelo id; null quando o id não existe ou o arquivo não está nesta instalação. */
function noticeText(id) {
  if (id === 'packages') {
    // a lista gerada no build (scripts/build/license-inventory.js), uma linha por pacote
    const rt = getRuntimeDir();
    const inv = rt ? readJson(path.join(rt, 'licenses.json')) : null;
    if (!inv?.packages) return null;
    const lines = inv.packages.map(p => `${p.ecosystem === 'npm' ? 'npm   ' : 'python'}  ${p.name} ${p.version} — ${p.license || '(sem licença declarada)'}`);
    return { id, label: 'Pacotes incluídos', license: `${inv.totals.npm} npm · ${inv.totals.python} Python`, text: lines.join('\n') };
  }
  const n = Object.prototype.hasOwnProperty.call(noticeFiles(), id) ? noticeFiles()[id] : null;
  if (!n?.file || !fs.existsSync(n.file)) return null;
  return { id, label: n.label, license: n.license, text: readText(n.file) };
}

module.exports = { aboutInfo, noticeText, gitHead };
