#!/usr/bin/env node
'use strict';

/**
 * Stages a 100% self-contained Creative Studio Desktop runtime into `build-runtime/runtime/`.
 *
 * Layout produced:
 *   build-runtime/runtime/
 *     node/node.exe
 *     ffmpeg/ffmpeg.exe, ffprobe.exe, LICENSE-FFMPEG.txt
 *     python/python.exe, pythonw.exe, python3.dll, python312.dll, vcruntime140*.dll,
 *            DLLs/, Lib/, Lib/site-packages/, python312._pth, LICENSE-PYTHON.txt
 *     backend/server.js, transcribe_json.py, index.html, studio-ui.js,
 *             package.json, package-lock.json, src/, web/, node_modules/
 *     manifest.json
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const BUILD_RUNTIME_DIR = process.env.CREATIVE_STUDIO_STAGE_DIR ? path.resolve(process.env.CREATIVE_STUDIO_STAGE_DIR) : path.join(ROOT, 'build-runtime');
if (process.env.CREATIVE_STUDIO_STAGE_DIR) {
  const relative = path.relative(path.join(ROOT, '.qa'), BUILD_RUNTIME_DIR);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Isolated staging must be inside this workspace .qa directory');
}
const RUNTIME_DIR = path.join(BUILD_RUNTIME_DIR, 'runtime');
const STRIPPED_WIN_PATH = 'C:\\Windows\\System32;C:\\Windows';

function log(msg) {
  console.log(`[stage-runtime] ${msg}`);
}

function fail(msg) {
  console.error(`[stage-runtime] ERROR: ${msg}`);
  process.exit(1);
}

function whereBinary(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 4000
  });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

function findFilesRecursive(baseDir, targetLower, maxDepth = 4, depth = 0) {
  const out = [];
  if (!baseDir || depth > maxDepth || !fs.existsSync(baseDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(baseDir, ent.name);
    if (ent.isFile() && ent.name.toLowerCase() === targetLower) {
      out.push(full);
    } else if (ent.isDirectory()) {
      out.push(...findFilesRecursive(full, targetLower, maxDepth, depth + 1));
    }
  }
  return out;
}

function discoverNodeExe() {
  const candidates = [];
  if (process.env.CREATIVE_STUDIO_STAGE_NODE) candidates.push(process.env.CREATIVE_STUDIO_STAGE_NODE);
  if (/^node(\.exe)?$/i.test(path.basename(process.execPath))) candidates.push(process.execPath);
  candidates.push('C:\\Program Files\\nodejs\\node.exe');
  candidates.push(...whereBinary('node'));

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const res = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (res.status === 0) {
      return { path: path.resolve(candidate), version: (res.stdout || '').trim() };
    }
  }
  fail('Could not locate a working Node.js executable.');
}

function discoverFfmpegDir() {
  const candidates = [];
  if (process.env.CREATIVE_STUDIO_STAGE_FFMPEG_DIR) {
    candidates.push(path.join(process.env.CREATIVE_STUDIO_STAGE_FFMPEG_DIR, 'ffmpeg.exe'));
  }
  if (process.env.CREATIVE_STUDIO_FFMPEG_PATH) {
    candidates.push(process.env.CREATIVE_STUDIO_FFMPEG_PATH);
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const wingetPkgs = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  if (fs.existsSync(wingetPkgs)) {
    for (const ent of fs.readdirSync(wingetPkgs, { withFileTypes: true })) {
      if (ent.isDirectory() && /ffmpeg/i.test(ent.name)) {
        candidates.push(...findFilesRecursive(path.join(wingetPkgs, ent.name), 'ffmpeg.exe', 4));
      }
    }
  }
  candidates.push('C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe');
  candidates.push(...whereBinary('ffmpeg'));

  for (const ffmpegExe of candidates) {
    if (!ffmpegExe || !fs.existsSync(ffmpegExe)) continue;
    const binDir = path.dirname(ffmpegExe);
    const ffprobeExe = path.join(binDir, 'ffprobe.exe');
    if (!fs.existsSync(ffprobeExe)) continue;
    const ver = spawnSync(ffmpegExe, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const probeVer = spawnSync(ffprobeExe, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (ver.status === 0 && probeVer.status === 0) {
      return {
        binDir: path.resolve(binDir),
        packageDir: path.resolve(binDir, '..'),
        ffmpegExe: path.resolve(ffmpegExe),
        ffprobeExe: path.resolve(ffprobeExe),
        ffmpegVersion: (ver.stdout || '').split(/\r?\n/)[0] || 'unknown',
        ffprobeVersion: (probeVer.stdout || '').split(/\r?\n/)[0] || 'unknown'
      };
    }
  }
  fail('Could not locate FFmpeg + FFprobe binaries (ffmpeg.exe and ffprobe.exe).');
}

function readPyvenvHome() {
  const cfgPath = path.join(ROOT, '.venv', 'pyvenv.cfg');
  if (!fs.existsSync(cfgPath)) return null;
  const text = fs.readFileSync(cfgPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*home\s*=\s*(.+)\s*$/i);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

function discoverPythonBaseDir() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.CREATIVE_STUDIO_STAGE_PYTHON_DIR,
    readPyvenvHome(),
    path.join(localAppData, 'Programs', 'Python', 'Python312'),
    'C:\\Python312',
    'C:\\Program Files\\Python312'
  ].filter(Boolean);

  for (const dir of candidates) {
    const pyExe = path.join(dir, 'python.exe');
    const pyDll = path.join(dir, 'python312.dll');
    if (fs.existsSync(pyExe) && fs.existsSync(pyDll)) {
      const ver = spawnSync(pyExe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      if (ver.status === 0) {
        return {
          dir: path.resolve(dir),
          version: (ver.stdout || ver.stderr || '').trim()
        };
      }
    }
  }
  fail('Could not locate Python 3.12 base installation directory (python.exe + python312.dll).');
}

function discoverVenvSitePackages() {
  const candidate = process.env.CREATIVE_STUDIO_STAGE_VENV_SITE_PACKAGES
    || path.join(ROOT, '.venv', 'Lib', 'site-packages');
  if (!fs.existsSync(candidate)) {
    fail(`Virtualenv site-packages not found at ${candidate}`);
  }
  const fw = path.join(candidate, 'faster_whisper');
  const ct2 = path.join(candidate, 'ctranslate2');
  if (!fs.existsSync(fw) || !fs.existsSync(ct2)) {
    fail(`Expected faster_whisper and ctranslate2 inside ${candidate}`);
  }
  return path.resolve(candidate);
}

async function copyFilteredDir(srcDir, destDir, shouldInclude) {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  const filePairs = [];
  for (const ent of entries) {
    const srcPath = path.join(srcDir, ent.name);
    const destPath = path.join(destDir, ent.name);
    if (shouldInclude && !shouldInclude(ent, srcPath)) continue;
    if (ent.isDirectory()) {
      await copyFilteredDir(srcPath, destPath, shouldInclude);
    } else if (ent.isFile()) {
      filePairs.push([srcPath, destPath]);
    }
  }
  const CONCURRENCY = 24;
  for (let i = 0; i < filePairs.length; i += CONCURRENCY) {
    await Promise.all(filePairs.slice(i, i + CONCURRENCY).map(([s, d]) => fsp.copyFile(s, d)));
  }
}

function devOnlyPackageDirs() {
  const lockPath = path.join(ROOT, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const dirs = new Set();
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (key && meta && meta.dev === true && key.startsWith('node_modules/')) dirs.add(key);
  }
  return dirs;
}

async function copyFileSafe(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.copyFile(src, dest);
}

async function stageNode(nodeInfo, destNodeDir) {
  log(`Staging Node.js (${nodeInfo.version}) from ${nodeInfo.path}`);
  await copyFileSafe(nodeInfo.path, path.join(destNodeDir, 'node.exe'));
}

async function stageFfmpeg(ffmpegInfo, destFfmpegDir) {
  log(`Staging FFmpeg & FFprobe (${ffmpegInfo.ffmpegVersion}) from ${ffmpegInfo.binDir}`);
  await copyFileSafe(ffmpegInfo.ffmpegExe, path.join(destFfmpegDir, 'ffmpeg.exe'));
  await copyFileSafe(ffmpegInfo.ffprobeExe, path.join(destFfmpegDir, 'ffprobe.exe'));

  const licenseCandidates = [
    path.join(ffmpegInfo.packageDir, 'LICENSE'),
    path.join(ffmpegInfo.packageDir, 'LICENSE.txt'),
    path.join(ffmpegInfo.binDir, 'LICENSE'),
    path.join(ffmpegInfo.binDir, 'LICENSE.txt')
  ];
  const readmeCandidates = [
    path.join(ffmpegInfo.packageDir, 'README.txt'),
    path.join(ffmpegInfo.binDir, 'README.txt')
  ];

  const foundLicense = licenseCandidates.find(p => fs.existsSync(p));
  const foundReadme = readmeCandidates.find(p => fs.existsSync(p));

  const sections = [
    'Creative Studio Desktop — Bundled FFmpeg Attribution & License Notice',
    '====================================================================',
    `FFmpeg Version:  ${ffmpegInfo.ffmpegVersion}`,
    `FFprobe Version: ${ffmpegInfo.ffprobeVersion}`,
    `Source Package:  ${ffmpegInfo.packageDir}`,
    'Upstream Site:   https://ffmpeg.org/ (legal: https://ffmpeg.org/legal.html)',
    ''
  ];

  if (foundReadme) {
    const readmeText = await fsp.readFile(foundReadme, 'utf8');
    const previewLines = readmeText.split(/\r?\n/).slice(0, 40).join('\n');
    sections.push('--- Build Info (from upstream README.txt) ---', previewLines, '');
  }

  if (foundLicense) {
    const licText = await fsp.readFile(foundLicense, 'utf8');
    sections.push('--- Upstream License Text ---', licText);
  } else {
    sections.push(
      '--- Upstream License Summary ---',
      'This FFmpeg build is distributed under the GNU General Public License v3 (GPLv3) or LGPLv3 depending on build configuration.',
      'Full license text: https://www.gnu.org/licenses/gpl-3.0.txt'
    );
  }

  await fsp.writeFile(path.join(destFfmpegDir, 'LICENSE-FFMPEG.txt'), sections.join('\n'), 'utf8');
}

async function stagePython(pythonBase, venvSitePackages, destPythonDir) {
  log(`Staging relocatable Python (${pythonBase.version}) from ${pythonBase.dir}`);
  await fsp.mkdir(destPythonDir, { recursive: true });

  const rootDllsAndExes = [
    'python.exe',
    'pythonw.exe',
    'python3.dll',
    'python312.dll',
    'vcruntime140.dll',
    'vcruntime140_1.dll'
  ];
  for (const name of rootDllsAndExes) {
    const src = path.join(pythonBase.dir, name);
    if (!fs.existsSync(src)) {
      if (name === 'pythonw.exe') continue;
      fail(`Required Python file missing: ${src}`);
    }
    await copyFileSafe(src, path.join(destPythonDir, name));
  }

  const pyLicense = path.join(pythonBase.dir, 'LICENSE.txt');
  if (fs.existsSync(pyLicense)) {
    await copyFileSafe(pyLicense, path.join(destPythonDir, 'LICENSE-PYTHON.txt'));
  }

  // Copy DLLs/ excluding debug symbols, test extensions, and Tk/Tcl GUI binaries.
  const srcDlls = path.join(pythonBase.dir, 'DLLs');
  await copyFilteredDir(srcDlls, path.join(destPythonDir, 'DLLs'), ent => {
    const lower = ent.name.toLowerCase();
    if (lower.endsWith('.pdb')) return false;
    if (lower.startsWith('_test')) return false;
    if (lower === '_tkinter.pyd' || lower.startsWith('tcl') || lower.startsWith('tk')) return false;
    if (lower === 'py.ico' || lower === 'pyc.ico' || lower === 'pyd.ico') return false;
    return true;
  });

  // Copy stdlib Lib/ excluding global site-packages, test suites, Tcl/Tk IDE, and caches.
  const excludedStdlibDirs = new Set([
    'site-packages',
    'test',
    '__pycache__',
    'idlelib',
    'tkinter',
    'turtledemo',
    'ensurepip',
    'venv',
    'pydoc_data',
    'lib2to3'
  ]);
  const srcLib = path.join(pythonBase.dir, 'Lib');
  await copyFilteredDir(srcLib, path.join(destPythonDir, 'Lib'), (ent, srcPath) => {
    const lower = ent.name.toLowerCase();
    if (lower === '__pycache__' || lower.endsWith('.pyc') || lower.endsWith('.pyo') || lower.endsWith('.pdb')) {
      return false;
    }
    if (ent.isDirectory() && path.dirname(srcPath) === srcLib && excludedStdlibDirs.has(lower)) {
      return false;
    }
    return true;
  });

  // Copy Faster-Whisper & transcription site-packages, excluding heavy unused vision/pip tools.
  const destSitePackages = path.join(destPythonDir, 'Lib', 'site-packages');
  log(`Staging Python site-packages from ${venvSitePackages}`);
  await copyFilteredDir(venvSitePackages, destSitePackages, (ent, srcPath) => {
    const lower = ent.name.toLowerCase();
    if (lower === '__pycache__' || lower.endsWith('.pyc') || lower.endsWith('.pyo') || lower.endsWith('.pdb')) {
      return false;
    }
    if (path.dirname(srcPath) === venvSitePackages) {
      // Qwen/PyTorch are optional user data. Never ship them even if a developer
      // accidentally installed them in the Whisper environment.
      if (/^(torch|torchaudio|torchvision|qwen_tts|transformers|accelerate|gradio|gradio_client|safetensors|triton)([-_.]|$)/i.test(lower)) return false;
      if (
        lower === 'cv2' ||
        lower.startsWith('opencv_python') ||
        lower === 'scenedetect' ||
        lower.startsWith('scenedetect-') ||
        lower === 'pip' ||
        lower.startsWith('pip-') ||
        lower === 'setuptools' ||
        lower.startsWith('setuptools-') ||
        lower === 'wheel' ||
        lower.startsWith('wheel-')
      ) {
        return false;
      }
    }
    return true;
  });

  // Enforce zero global Python leakage via python312._pth.
  const pthContent = [
    'python312.zip',
    '.',
    'DLLs',
    'Lib',
    'Lib\\site-packages',
    'import site',
    ''
  ].join('\r\n');
  await fsp.writeFile(path.join(destPythonDir, 'python312._pth'), pthContent, 'utf8');
}

async function stageBackend(destBackendDir) {
  log(`Staging backend & web assets into ${destBackendDir}`);
  await fsp.mkdir(destBackendDir, { recursive: true });

  const rootFiles = [
    'server.js',
    'transcribe_json.py',
    'transcribe.py',
    'index.html',
    'studio-ui.js',
    'package.json',
    'package-lock.json',
    'THIRD_PARTY_NOTICES.md'
  ];
  for (const file of rootFiles) {
    const src = path.join(ROOT, file);
    if (!fs.existsSync(src)) {
      if (file === 'transcribe.py') continue;
      fail(`Required backend file missing: ${src}`);
    }
    await copyFileSafe(src, path.join(destBackendDir, file));
  }

  const shouldIncludeBackend = ent => {
    const lower = ent.name.toLowerCase();
    if (lower === '__pycache__' || lower === '.cache' || lower === '.ds_store' || lower === 'thumbs.db') {
      return false;
    }
    if (lower.endsWith('.pdb') || lower.endsWith('.pyc') || lower.endsWith('.pyo')) return false;
    return true;
  };

  // Pacotes somente de desenvolvimento (Vite, TypeScript, React — já empacotado em web/editor/app)
  // não vão para o runtime. A fonte da verdade é o package-lock (`"dev": true`).
  const devOnly = devOnlyPackageDirs();
  log(`Excluding ${devOnly.size} dev-only packages from node_modules`);
  const includeRuntime = (ent, srcPath) => {
    if (!shouldIncludeBackend(ent)) return false;
    if (ent.isDirectory() && devOnly.has(path.relative(ROOT, srcPath).split(path.sep).join('/'))) return false;
    return true;
  };

  const appBundle = path.join(ROOT, 'web', 'editor', 'app', 'editor-app.js');
  if (!fs.existsSync(appBundle)) fail(`React UI bundle missing: ${appBundle}. Run "npm run ui:build".`);

  for (const dirName of ['src', 'web', 'node_modules']) {
    const srcDir = path.join(ROOT, dirName);
    if (!fs.existsSync(srcDir)) {
      fail(`Required backend directory missing: ${srcDir}`);
    }
    await copyFilteredDir(srcDir, path.join(destBackendDir, dirName), dirName === 'node_modules' ? includeRuntime : shouldIncludeBackend);
  }
}

function verifyStagedPythonIsolated(stagedPythonExe, stagedRuntimeDir) {
  log('Verifying staged Python isolation under stripped PATH...');
  const env = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    WINDIR: process.env.WINDIR || 'C:\\Windows',
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    PATH: STRIPPED_WIN_PATH,
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1'
  };
  const script = [
    'import os, sys, json, faster_whisper, ctranslate2, huggingface_hub, tokenizers, onnxruntime, av, numpy',
    'py_root = os.path.normcase(os.path.abspath(sys.prefix))',
    'bad_paths = [p for p in sys.path if p and not os.path.normcase(os.path.abspath(p)).startswith(py_root)]',
    'assert not bad_paths, f"Global path leaked into sys.path: {bad_paths}"',
    'print(json.dumps({"ok": True, "executable": sys.executable, "python": sys.version.split()[0], "ctranslate2": ctranslate2.__version__, "faster_whisper": faster_whisper.__version__, "onnxruntime": onnxruntime.__version__, "numpy": numpy.__version__}))'
  ].join('; ');

  const res = spawnSync(stagedPythonExe, ['-c', script], {
    cwd: stagedRuntimeDir,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000
  });
  if (res.status !== 0) {
    fail(`Staged Python isolation check failed (exit=${res.status}, signal=${res.signal}, err=${res.error?.message || 'none'}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  } catch (err) {
    fail(`Could not parse staged Python output: ${res.stdout} (${err.message})`);
  }
  log(`Python isolation OK: python=${parsed.python}, faster_whisper=${parsed.faster_whisper}, ctranslate2=${parsed.ctranslate2}`);
  return parsed;
}

function verifyStagedNodeIsolated(stagedNodeExe, stagedBackendDir) {
  log('Verifying staged Node.js & native modules under stripped PATH...');
  const env = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    WINDIR: process.env.WINDIR || 'C:\\Windows',
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    PATH: STRIPPED_WIN_PATH
  };

  const syntaxRes = spawnSync(stagedNodeExe, ['--check', path.join(stagedBackendDir, 'server.js')], {
    cwd: stagedBackendDir,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000
  });
  if (syntaxRes.status !== 0) {
    fail(`Staged server.js syntax check failed (exit=${syntaxRes.status}, signal=${syntaxRes.signal}, err=${syntaxRes.error?.message || 'none'}):\nSTDOUT: ${syntaxRes.stdout}\nSTDERR: ${syntaxRes.stderr}`);
  }

  const probeScript = [
    "const fs = require('node:fs');",
    "const { createCanvas } = require('@napi-rs/canvas');",
    "const c = createCanvas(32, 32);",
    "const ctx = c.getContext('2d');",
    "ctx.fillStyle = '#eeb879'; ctx.fillRect(0, 0, 32, 32);",
    "const png = c.toBuffer('image/png');",
    "if (!png || png.length < 32) throw new Error('Invalid PNG output');",
    "const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');",
    "const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');",
    "if (!McpServer || !StdioServerTransport) throw new Error('MCP SDK exports missing');",
    "const mcpPkg = JSON.parse(fs.readFileSync('node_modules/@modelcontextprotocol/sdk/package.json', 'utf8'));",
    "const zodPkg = JSON.parse(fs.readFileSync('node_modules/zod/package.json', 'utf8'));",
    "console.log(JSON.stringify({ ok: true, node: process.version, pngBytes: png.length, mcpSdk: mcpPkg.version, zod: zodPkg.version }));"
  ].join(' ');

  const res = spawnSync(stagedNodeExe, ['-e', probeScript], {
    cwd: stagedBackendDir,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000
  });
  if (res.status !== 0) {
    fail(`Staged Node native probe failed (exit=${res.status}, signal=${res.signal}, err=${res.error?.message || 'none'}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop());
  log(`Node isolation OK: node=${parsed.node}, @napi-rs/canvas png=${parsed.pngBytes}B, mcp-sdk=${parsed.mcpSdk}`);
  return parsed;
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function walkStats(dirPath) {
  let totalFiles = 0;
  let totalBytes = 0;
  const entries = await fsp.readdir(dirPath, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      const sub = await walkStats(full);
      totalFiles += sub.totalFiles;
      totalBytes += sub.totalBytes;
    } else if (ent.isFile()) {
      totalFiles += 1;
      totalBytes += (await fsp.stat(full)).size;
    }
  }
  return { totalFiles, totalBytes };
}

async function buildManifest(runtimeDir, pkg, versions) {
  const keyRelPaths = [
    'node/node.exe',
    'ffmpeg/ffmpeg.exe',
    'ffmpeg/ffprobe.exe',
    'ffmpeg/LICENSE-FFMPEG.txt',
    'python/python.exe',
    'python/python3.dll',
    'python/python312.dll',
    'python/python312._pth',
    'backend/server.js',
    'backend/transcribe_json.py',
    'backend/index.html',
    'backend/studio-ui.js',
    'backend/package.json',
    'backend/src/mcp/stdio.js',
    'backend/src/vendor/professional/manifest.json',
    'backend/src/vendor/professional/herk-cut-silences.mjs',
    'backend/src/vendor/professional/hyperframes-waapi.js',
    'backend/src/vendor/professional/hyperframes-path-traveler.js',
    'backend/src/vendor/professional/LICENSE-HERK.txt',
    'backend/src/vendor/professional/LICENSE-HYPERFRAMES.txt',
    'backend/src/assets/creative-runtime/signal-to-story.html',
    'backend/src/assets/creative-runtime/creative-kit.js',
    'backend/src/assets/creative-runtime/media-frames.js',
    'backend/src/core/resource-catalog.js',
    'backend/src/assets/creative-catalog/catalog.json',
    'backend/src/assets/fonts/Inter-400.woff2',
    'backend/src/assets/fonts/Inter-900.woff2',
    'backend/src/assets/sound-packs/catalog.json',
    'backend/src/assets/sound-packs/kenney-impact-sounds/License.txt',
    'backend/node_modules/@napi-rs/canvas/index.js',
    'backend/node_modules/@modelcontextprotocol/sdk/package.json',
    'python/Lib/site-packages/faster_whisper/__init__.py',
    'python/Lib/site-packages/ctranslate2/__init__.py'
  ];

  // Dynamically include native .node addon inside @napi-rs/canvas*
  const napiDir = path.join(runtimeDir, 'backend', 'node_modules', '@napi-rs');
  if (fs.existsSync(napiDir)) {
    for (const addonPath of findFilesRecursive(napiDir, 'canvas.win32-x64-msvc.node', 3)) {
      keyRelPaths.push(path.relative(runtimeDir, addonPath).replace(/\\/g, '/'));
    }
  }

  const files = {};
  for (const rel of keyRelPaths) {
    const abs = path.join(runtimeDir, rel);
    if (!fs.existsSync(abs)) {
      fail(`Expected staged file missing when building manifest: ${abs}`);
    }
    const st = await fsp.stat(abs);
    files[rel] = {
      path: rel,
      sizeBytes: st.size,
      sha256: await sha256File(abs)
    };
  }

  // Recursos padrão distribuídos: todo item dos catálogos precisa existir no runtime (senão a aba some na instalação).
  const backendDir = path.join(runtimeDir, 'backend');
  const packCatalog = JSON.parse(await fsp.readFile(path.join(backendDir, 'src/assets/sound-packs/catalog.json'), 'utf8'));
  const missingPacks = (packCatalog.items || []).filter(it => !fs.existsSync(path.join(backendDir, 'src/assets/sound-packs', it.file)));
  if (missingPacks.length) fail(`Sound pack files missing from runtime: ${missingPacks.slice(0, 5).map(i => i.file).join(', ')} (+${Math.max(0, missingPacks.length - 5)})`);
  const creativeCatalog = JSON.parse(await fsp.readFile(path.join(backendDir, 'src/assets/creative-catalog/catalog.json'), 'utf8'));
  const missingSources = (creativeCatalog.items || []).filter(it => it.sourceFile && !fs.existsSync(path.join(backendDir, 'src/assets/creative-catalog', it.sourceFile)));
  if (missingSources.length) fail(`Creative catalog sources missing from runtime: ${missingSources.slice(0, 5).map(i => i.sourceFile).join(', ')}`);
  const fontsDir = path.join(backendDir, 'src/assets/fonts');
  const resources = {
    soundPackItems: (packCatalog.items || []).length,
    soundPackBytes: (packCatalog.items || []).reduce((a, it) => a + fs.statSync(path.join(backendDir, 'src/assets/sound-packs', it.file)).size, 0),
    soundPackCatalogSha256: await sha256File(path.join(backendDir, 'src/assets/sound-packs/catalog.json')),
    creativeCatalogItems: (creativeCatalog.items || []).length,
    creativeCatalogSha256: await sha256File(path.join(backendDir, 'src/assets/creative-catalog/catalog.json')),
    fonts: fs.existsSync(fontsDir) ? fs.readdirSync(fontsDir).filter(f => f.endsWith('.woff2')).length : 0
  };
  // O próprio Node empacotado carrega o catálogo unificado (o mesmo que a interface e o MCP consultam).
  const tmpStore = path.join(require('node:os').tmpdir(), `cs-stage-probe-${process.pid}`);
  const probe = spawnSync(path.join(runtimeDir, 'node/node.exe'), ['-e', "const r=require('./src/core/resource-catalog').searchResources({kind:'sound,graphic,creative-component,font,look',limit:1});process.stdout.write(JSON.stringify({kinds:r.facets.kind,availability:r.facets.availability,errors:Object.fromEntries(Object.entries(r.health).map(([k,v])=>[k,v.errors]))}))"], { cwd: backendDir, encoding: 'utf8', windowsHide: true, env: { ...process.env, CREATIVE_STUDIO_STORAGE: tmpStore, CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1' } });
  fs.rmSync(tmpStore, { recursive: true, force: true });
  if (probe.status !== 0) fail(`Staged runtime cannot load the resource catalog: ${probe.stderr}`);
  resources.runtimeCatalog = JSON.parse(probe.stdout);
  if ((resources.runtimeCatalog.kinds.sound || 0) < resources.soundPackItems) fail(`Staged runtime lists ${resources.runtimeCatalog.kinds.sound} sounds, expected at least ${resources.soundPackItems}`);
  if (Object.values(resources.runtimeCatalog.errors).some(e => e.length)) fail(`Staged runtime catalog errors: ${JSON.stringify(resources.runtimeCatalog.errors)}`);
  log(`Resources: ${resources.soundPackItems} CC0 sounds, ${resources.creativeCatalogItems} creative components, ${resources.fonts} fonts`);

  const stats = await walkStats(runtimeDir);
  const manifest = {
    resources,
    name: 'Creative Studio',
    version: pkg.version || '1.0.0',
    architecture: 'x64',
    platform: process.platform,
    stagedAt: new Date().toISOString(),
    versions,
    totalFiles: stats.totalFiles,
    totalBytes: stats.totalBytes,
    files
  };
  await fsp.writeFile(path.join(runtimeDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

async function main() {
  const pkg = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  // Source/vendor-only update with unchanged native dependencies. Preserve the
  // staged Python/FFmpeg/Node and avoid an unnecessary installer rebuild.
  if (process.argv.includes('--backend-only')) {
    const oldFile = path.join(RUNTIME_DIR, 'manifest.json');
    if (!fs.existsSync(oldFile)) fail('Stage the full runtime before a backend-only update');
    const old = JSON.parse(await fsp.readFile(oldFile, 'utf8'));
    // limpa antes de copiar: arquivos removidos do código-fonte não podem sobreviver no runtime distribuído
    await fsp.rm(path.join(RUNTIME_DIR, 'backend'), { recursive: true, force: true });
    await stageBackend(path.join(RUNTIME_DIR, 'backend'));
    const probe = verifyStagedNodeIsolated(path.join(RUNTIME_DIR, 'node/node.exe'), path.join(RUNTIME_DIR, 'backend'));
    const manifest = await buildManifest(RUNTIME_DIR, pkg, { ...old.versions, mcpSdk: probe.mcpSdk });
    log(`Backend-only update verified: ${manifest.totalFiles} files; no native runtime or installer rebuilt`);
    return;
  }
  const nodeInfo = discoverNodeExe();
  const ffmpegInfo = discoverFfmpegDir();
  const pythonBase = discoverPythonBaseDir();
  const venvSitePackages = discoverVenvSitePackages();

  log(`Cleaning ${RUNTIME_DIR}...`);
  await fsp.mkdir(BUILD_RUNTIME_DIR, { recursive: true });
  await fsp.rm(RUNTIME_DIR, { recursive: true, force: true });
  await fsp.mkdir(RUNTIME_DIR, { recursive: true });

  await stageNode(nodeInfo, path.join(RUNTIME_DIR, 'node'));
  await stageFfmpeg(ffmpegInfo, path.join(RUNTIME_DIR, 'ffmpeg'));
  await stagePython(pythonBase, venvSitePackages, path.join(RUNTIME_DIR, 'python'));
  await stageBackend(path.join(RUNTIME_DIR, 'backend'));

  const pyProbe = verifyStagedPythonIsolated(path.join(RUNTIME_DIR, 'python', 'python.exe'), RUNTIME_DIR);
  const nodeProbe = verifyStagedNodeIsolated(path.join(RUNTIME_DIR, 'node', 'node.exe'), path.join(RUNTIME_DIR, 'backend'));

  const manifest = await buildManifest(RUNTIME_DIR, pkg, {
    node: nodeInfo.version,
    ffmpeg: ffmpegInfo.ffmpegVersion,
    ffprobe: ffmpegInfo.ffprobeVersion,
    python: pyProbe.python,
    fasterWhisper: pyProbe.faster_whisper,
    ctranslate2: pyProbe.ctranslate2,
    onnxruntime: pyProbe.onnxruntime,
    mcpSdk: nodeProbe.mcpSdk
  });

  const mb = (manifest.totalBytes / (1024 * 1024)).toFixed(2);
  log(`Staged self-contained runtime successfully: ${manifest.totalFiles} files (${mb} MB)`);
  log(`Manifest written to ${path.join(RUNTIME_DIR, 'manifest.json')}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
