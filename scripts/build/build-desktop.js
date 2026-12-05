#!/usr/bin/env node
'use strict';

/**
 * Phanes Build Script
 *
 * Steps:
 *   1. Stage self-contained runtime into build-runtime/runtime/ (unless --skip-stage).
 *   2. Build Tauri 2 + Rust binaries in src-tauri/ (`cargo build --release`).
 *   3. Copy release binaries into build-runtime/:
 *        - Phanes.exe
 *        - creative-studio-mcp.exe
 *   4. If `--installer` is passed, compile scripts/build/installer.nsi into dist/Phanes Setup.exe.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { verifyEditorModules } = require('../verify/verify-editor-modules');

const ROOT = path.resolve(__dirname, '../..');
const SRC_TAURI_DIR = path.join(ROOT, 'src-tauri');
const BUILD_RUNTIME_DIR = path.join(ROOT, 'build-runtime');
const DIST_DIR = path.join(ROOT, 'dist');

const args = new Set(process.argv.slice(2));
const SKIP_STAGE = args.has('--skip-stage');
const BUILD_INSTALLER = args.has('--installer');
const SKIP_CARGO = args.has('--skip-cargo');
const PRINT_ENV = args.has('--print-env');

function log(msg) {
  console.log(`[build-desktop] ${msg}`);
}

function fail(msg) {
  console.error(`[build-desktop] ERROR: ${msg}`);
  process.exit(1);
}

function compareVersionsDesc(a, b) {
  const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function mergeDelimitedEnv(preferred, existing) {
  const seen = new Set();
  const out = [];
  for (const raw of [...preferred, ...(existing ? existing.split(';') : [])]) {
    const val = (raw || '').trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
  }
  return out.join(';');
}

function hasActiveMsvcEnv(pathValue, env) {
  if (!env.INCLUDE || !env.LIB) return false;
  return (pathValue || '')
    .split(';')
    .filter(Boolean)
    .some(dir => fs.existsSync(path.join(dir, 'cl.exe')) && fs.existsSync(path.join(dir, 'link.exe')));
}

function findMsvcToolDir() {
  const candidates = [];
  if (process.env.VCToolsInstallDir) {
    candidates.push(process.env.VCToolsInstallDir);
  }

  for (const progRoot of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)']) {
    if (!progRoot) continue;
    const vsBase = path.join(progRoot, 'Microsoft Visual Studio');
    if (!fs.existsSync(vsBase)) continue;
    for (const year of fs.readdirSync(vsBase)) {
      const yearDir = path.join(vsBase, year);
      let editions = [];
      try { editions = fs.readdirSync(yearDir); } catch { continue; }
      for (const edition of editions) {
        const msvcRoot = path.join(yearDir, edition, 'VC', 'Tools', 'MSVC');
        if (!fs.existsSync(msvcRoot)) continue;
        const vers = fs.readdirSync(msvcRoot).sort(compareVersionsDesc);
        for (const ver of vers) {
          candidates.push(path.join(msvcRoot, ver));
        }
      }
    }
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || 'C:\\Users\\cauam', 'AppData', 'Local');
  const userSpaceMsvcRoot = path.join(localAppData, 'CreativeStudioBuildTools', 'msvc', 'VC', 'Tools', 'MSVC');
  if (fs.existsSync(userSpaceMsvcRoot)) {
    const vers = fs.readdirSync(userSpaceMsvcRoot).sort(compareVersionsDesc);
    for (const ver of vers) {
      candidates.push(path.join(userSpaceMsvcRoot, ver));
    }
  }

  for (const dir of candidates) {
    const binDir = path.join(dir, 'bin', 'Hostx64', 'x64');
    if (
      fs.existsSync(path.join(binDir, 'link.exe')) &&
      fs.existsSync(path.join(binDir, 'cl.exe')) &&
      fs.existsSync(path.join(binDir, 'lib.exe')) &&
      fs.existsSync(path.join(dir, 'include')) &&
      fs.existsSync(path.join(dir, 'lib', 'x64'))
    ) {
      return { root: dir, binDir };
    }
  }
  return null;
}

function findWindowsSdk() {
  const sdkRoots = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Kits', '10')
  ];
  for (const sdkRoot of sdkRoots) {
    const incBase = path.join(sdkRoot, 'Include');
    if (!fs.existsSync(incBase)) continue;
    const versions = fs.readdirSync(incBase).sort(compareVersionsDesc);
    for (const ver of versions) {
      const ucrtInc = path.join(sdkRoot, 'Include', ver, 'ucrt');
      const ucrtLib = path.join(sdkRoot, 'Lib', ver, 'ucrt', 'x64');
      const umLib = path.join(sdkRoot, 'Lib', ver, 'um', 'x64');
      if (!fs.existsSync(ucrtInc) || !fs.existsSync(ucrtLib) || !fs.existsSync(umLib)) continue;
      const versionedBin = path.join(sdkRoot, 'bin', ver, 'x64');
      const flatBin = path.join(sdkRoot, 'bin', 'x64');
      const binDir = fs.existsSync(versionedBin) ? versionedBin : (fs.existsSync(flatBin) ? flatBin : null);
      if (!binDir) continue;
      return { sdkRoot, version: ver, binDir };
    }
  }
  return null;
}

function buildToolEnv() {
  const extraDirs = [
    path.join(process.env.USERPROFILE || 'C:\\Users\\cauam', '.cargo', 'bin'),
    'C:\\Users\\cauam\\.cargo\\bin',
    'C:\\Program Files (x86)\\NSIS',
    'C:\\Program Files\\NSIS'
  ].filter(d => fs.existsSync(d));

  const currentPath = process.env.PATH || process.env.Path || '';
  const envOut = { ...process.env };
  const readCiEnv = name => {
    const match = Object.keys(envOut).find(k => k.toUpperCase() === name.toUpperCase());
    return match ? envOut[match] : '';
  };
  const writeCiEnv = (name, val) => {
    for (const k of Object.keys(envOut)) {
      if (k.toUpperCase() === name.toUpperCase()) delete envOut[k];
    }
    envOut[name] = val;
  };

  if (!hasActiveMsvcEnv(currentPath, { INCLUDE: readCiEnv('INCLUDE'), LIB: readCiEnv('LIB') })) {
    const msvc = findMsvcToolDir();
    const sdk = findWindowsSdk();
    if (msvc && sdk) {
      extraDirs.unshift(msvc.binDir, sdk.binDir);
      const incDirs = [
        path.join(msvc.root, 'include'),
        path.join(sdk.sdkRoot, 'Include', sdk.version, 'ucrt'),
        path.join(sdk.sdkRoot, 'Include', sdk.version, 'shared'),
        path.join(sdk.sdkRoot, 'Include', sdk.version, 'um'),
        path.join(sdk.sdkRoot, 'Include', sdk.version, 'winrt')
      ].filter(d => fs.existsSync(d));
      const libDirs = [
        path.join(msvc.root, 'lib', 'x64'),
        path.join(msvc.root, 'lib', 'onecore', 'x64'),
        path.join(sdk.sdkRoot, 'Lib', sdk.version, 'ucrt', 'x64'),
        path.join(sdk.sdkRoot, 'Lib', sdk.version, 'um', 'x64')
      ].filter(d => fs.existsSync(d));

      writeCiEnv('INCLUDE', mergeDelimitedEnv(incDirs, readCiEnv('INCLUDE')));
      writeCiEnv('LIB', mergeDelimitedEnv(libDirs, readCiEnv('LIB')));
      envOut.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER =
        envOut.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER || path.join(msvc.binDir, 'link.exe');
      envOut.CC_x86_64_pc_windows_msvc =
        envOut.CC_x86_64_pc_windows_msvc || path.join(msvc.binDir, 'cl.exe');
      envOut.CXX_x86_64_pc_windows_msvc =
        envOut.CXX_x86_64_pc_windows_msvc || path.join(msvc.binDir, 'cl.exe');
      envOut.AR_x86_64_pc_windows_msvc =
        envOut.AR_x86_64_pc_windows_msvc || path.join(msvc.binDir, 'lib.exe');
      log(`Configured MSVC toolchain (${msvc.root}) + Windows SDK (${sdk.version}).`);
    }
  }

  writeCiEnv('PATH', mergeDelimitedEnv(extraDirs, currentPath));
  return envOut;
}

function runStep(cmd, cmdArgs, options = {}) {
  log(`Running: ${cmd} ${cmdArgs.join(' ')}`);
  const res = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || ROOT,
    env: options.env || process.env,
    stdio: 'inherit',
    windowsHide: false
  });
  if (res.error) {
    fail(`Failed to spawn "${cmd}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    fail(`Command "${cmd} ${cmdArgs.join(' ')}" exited with code ${res.status}`);
  }
}

function sha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  const env = buildToolEnv();
  if (args.has('--sandbox-only') || args.has('--native-only')) {
    runStep('cargo', args.has('--sandbox-only') ? ['build', '--release', '--bin', 'creative-studio-sandbox'] : ['build', '--release'], { cwd: SRC_TAURI_DIR, env });
    return;
  }
  if (PRINT_ENV) {
    console.log(JSON.stringify({
      PATH_head: env.PATH.split(';').slice(0, 6),
      INCLUDE: env.INCLUDE,
      LIB: env.LIB,
      CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER: env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER,
      CC_x86_64_pc_windows_msvc: env.CC_x86_64_pc_windows_msvc,
      CXX_x86_64_pc_windows_msvc: env.CXX_x86_64_pc_windows_msvc,
      AR_x86_64_pc_windows_msvc: env.AR_x86_64_pc_windows_msvc
    }, null, 2));
    return;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '1.0.0';
  // Compila a camada React/TypeScript (frontend/ → web/editor/app) antes de verificar e empacotar.
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (fs.existsSync(viteBin)) {
    runStep(process.execPath, [path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', path.join(ROOT, 'frontend', 'tsconfig.json')], { env });
    runStep(process.execPath, [viteBin, 'build', '--config', path.join(ROOT, 'frontend', 'vite.config.mts')], { env });
  } else {
    log('Vite not installed (npm install); using the committed web/editor/app bundle.');
  }
  verifyEditorModules(ROOT);

  const manifestPath = path.join(BUILD_RUNTIME_DIR, 'runtime', 'manifest.json');
  if (SKIP_STAGE && fs.existsSync(manifestPath)) {
    log(`Skipping runtime staging (--skip-stage; found ${manifestPath}).`);
  } else {
    runStep(process.execPath, [path.join(ROOT, 'scripts', 'build', 'stage-runtime.js')], { env });
  }

  verifyEditorModules(path.join(BUILD_RUNTIME_DIR, 'runtime', 'backend'));
  require('../verify/verify-tts-package').verifyOptionalTtsExcluded(path.join(BUILD_RUNTIME_DIR, 'runtime'));

  if (!SKIP_CARGO) {
    const cargoToml = path.join(SRC_TAURI_DIR, 'Cargo.toml');
    if (!fs.existsSync(cargoToml)) {
      fail(`Missing ${cargoToml}. Ensure src-tauri/ is present before building desktop binaries.`);
    }
    runStep('cargo', ['build', '--release'], { cwd: SRC_TAURI_DIR, env });
  } else {
    log('Skipping Cargo build (--skip-cargo).');
  }

  const targetReleaseDir = path.join(SRC_TAURI_DIR, 'target', 'release');
  const guiExeSrc = path.join(targetReleaseDir, 'creative-studio.exe');
  const mcpExeSrc = path.join(targetReleaseDir, 'creative-studio-mcp.exe');

  if (!fs.existsSync(guiExeSrc)) {
    fail(`Compiled GUI binary not found: ${guiExeSrc}`);
  }
  if (!fs.existsSync(mcpExeSrc)) {
    fail(`Compiled MCP binary not found: ${mcpExeSrc}`);
  }

  fs.mkdirSync(BUILD_RUNTIME_DIR, { recursive: true });
  const guiExeDest = path.join(BUILD_RUNTIME_DIR, 'Phanes.exe');
  const mcpExeDest = path.join(BUILD_RUNTIME_DIR, 'creative-studio-mcp.exe');
  fs.copyFileSync(guiExeSrc, guiExeDest);
  fs.copyFileSync(mcpExeSrc, mcpExeDest);
  const sandboxSrc = path.join(targetReleaseDir, 'creative-studio-sandbox.exe');
  if (!fs.existsSync(sandboxSrc)) fail('Missing composition resource supervisor. Build without --skip-cargo.');
  fs.copyFileSync(sandboxSrc, path.join(BUILD_RUNTIME_DIR, 'creative-studio-sandbox.exe'));

  log(`Copied ${guiExeSrc} -> ${guiExeDest} (${(fs.statSync(guiExeDest).size / (1024 * 1024)).toFixed(2)} MB)`);
  log(`Copied ${mcpExeSrc} -> ${mcpExeDest} (${(fs.statSync(mcpExeDest).size / (1024 * 1024)).toFixed(2)} MB)`);

  if (BUILD_INSTALLER) {
    fs.mkdirSync(DIST_DIR, { recursive: true });
    const nsisScript = path.join(ROOT, 'scripts', 'build', 'installer.nsi');
    const installerOut = path.join(DIST_DIR, 'Phanes Setup.exe');
    if (fs.existsSync(installerOut)) {
      fs.rmSync(installerOut, { force: true });
    }
    // Arte do instalador (um .bmp por escala do Windows): gerada aqui, não versionada.
    runStep(process.execPath, [path.join(ROOT, 'scripts', 'build', 'installer-assets', 'render.cjs'), '--bitmaps'], { cwd: ROOT, env });
    runStep('makensis.exe', ['/V3', `/DPRODUCT_VERSION=${version}`, nsisScript], { cwd: ROOT, env });

    if (!fs.existsSync(installerOut)) {
      fail(`Installer build finished, but output was not found at ${installerOut}`);
    }
    const st = fs.statSync(installerOut);
    if (st.size <= 0) {
      fail(`Installer output is empty: ${installerOut}`);
    }
    const mb = (st.size / (1024 * 1024)).toFixed(2);
    log(`Installer ready: ${installerOut} (${mb} MB, sha256=${sha256Sync(installerOut)})`);
  } else {
    log('Build finished (pass --installer to generate dist/Phanes Setup.exe).');
  }
}

main();
