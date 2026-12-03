#!/usr/bin/env node
'use strict';

/**
 * End-to-end QA verifier for Phanes Windows installer.
 *
 * Exercises:
 *   1. Silent installation (`Phanes Setup.exe /S /D=<tempInstallDir>`)
 *   2. Installed binary/runtime/license/manifest/shortcut/ARP registry checks
 *   3. `Phanes.exe --smoke-test` under stripped PATH (`C:\Windows\System32;C:\Windows`)
 *   4. Bundled backend startup, legacy migration check, `/api/system/dependencies` + `/diagnose`
 *   5. Whisper model (`small`) detection + real Faster-Whisper transcription via bundled Python
 *   6. Project creation, media import, timeline edit, preview frame render, 1080p MP4 export + ffprobe
 *   7. Headless `creative-studio-mcp.exe` via MCP stdio (104 tools + project create/get)
 *   8. Persistence across backend restart + zero orphan processes on shutdown
 *   9. Silent uninstall (`Uninstall Phanes.exe /S`) + user data preservation
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '..');
// --clean-local adds ZIP, portal and license checks in an isolated installation.
const CLEAN_LOCAL = process.argv.includes('--clean-local');
const SITE_DIR = path.resolve(process.env.PHANES_QA_SITE_DIR || path.join(ROOT, '..', 'Phanes-Site'));
const INSTALLER_PATH = path.resolve(process.env.PHANES_QA_INSTALLER || path.join(ROOT, 'dist', 'Phanes Setup.exe'));
const REPORT_PATH = path.resolve(process.env.PHANES_QA_REPORT || path.join(ROOT, 'dist', 'verify-desktop-report.json'));
const REFERENCE_INSTALL = process.env.PHANES_QA_REFERENCE_INSTALL || null;
const STRIPPED_WIN_PATH = 'C:\\Windows\\System32;C:\\Windows';
const KEEP_TEMP = process.argv.includes('--keep-temp');
const STATIC_ONLY = process.argv.includes('--static-only');

const results = [];

function record(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail || '') });
  const icon = ok ? 'PASS' : 'FAIL';
  console.log(`  [${icon}] ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) {
    throw new Error(`Verification failed: ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function softCheck(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail || '') });
  const icon = ok ? 'PASS' : 'WARN';
  console.log(`  [${icon}] ${name}${detail ? ` — ${detail}` : ''}`);
  return Boolean(ok);
}

function buildStrippedEnv(extra = {}) {
  const env = {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    WINDIR: process.env.WINDIR || 'C:\\Windows',
    COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
    ProgramFiles: process.env.ProgramFiles,
    'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
    ...(CLEAN_LOCAL ? {
      HF_HUB_OFFLINE: '1',
      HF_HOME: process.env.HF_HOME,
      HUGGINGFACE_HUB_CACHE: process.env.HUGGINGFACE_HUB_CACHE,
      PYTHONDONTWRITEBYTECODE: '1'
    } : {}),
    LOCALAPPDATA: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    APPDATA: process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    USERPROFILE: process.env.USERPROFILE || os.homedir(),
    HOMEDRIVE: process.env.HOMEDRIVE || 'C:',
    HOMEPATH: process.env.HOMEPATH || '\\Users\\Default',
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    PATH: STRIPPED_WIN_PATH,
    Path: STRIPPED_WIN_PATH,
    ...extra
  };
  return env;
}

function runPs(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 }
  );
  if (res.status !== 0) {
    throw new Error(`PowerShell failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function findFreePort(start = 4182, end = 4195) {
  return new Promise((resolve, reject) => {
    const tryNext = port => {
      if (port > end) {
        return reject(new Error(`No free port in range ${start}..${end}`));
      }
      const srv = net.createServer();
      srv.unref();
      srv.on('error', () => tryNext(port + 1));
      srv.listen(port, '127.0.0.1', () => {
        srv.close(() => resolve(port));
      });
    };
    tryNext(start);
  });
}

function httpRequest(port, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    let payload = null;
    const reqHeaders = { ...headers };
    if (Buffer.isBuffer(body)) {
      payload = body;
      reqHeaders['content-length'] = payload.length;
    } else if (body !== null && body !== undefined) {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = payload.length;
    }

    const req = http.request(
      `http://127.0.0.1:${port}${urlPath}`,
      { method, headers: reqHeaders, agent: false },
      res => {
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const ct = String(res.headers['content-type'] || '');
          let parsed = null;
          if (ct.includes('application/json')) {
            try {
              parsed = JSON.parse(buf.toString('utf8'));
            } catch {
              parsed = buf.toString('utf8');
            }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            buffer: buf,
            json: parsed,
            text: parsed ? null : buf.toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForBackend(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await httpRequest(port, 'GET', '/api/status');
      if (res.status === 200) return res.json;
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`Backend did not become healthy on port ${port} within ${timeoutMs}ms`);
}

function listProcessesInsideDir(dirPath) {
  const norm = path.resolve(dirPath).replace(/'/g, "''");
  const ps = `
    $target = '${norm}'.ToLower()
    Get-CimInstance Win32_Process | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($target)
    } | Select-Object ProcessId, Name, ExecutablePath | ConvertTo-Json -Compress
  `;
  const out = runPs(ps);
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function getShellFolders() {
  const out = runPs(
    '[pscustomobject]@{ programs=[Environment]::GetFolderPath("Programs"); desktop=[Environment]::GetFolderPath("Desktop") } | ConvertTo-Json -Compress'
  );
  return JSON.parse(out);
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err && err.code !== 'ESRCH';
  }
}

function runTask3StaticAndPickerChecks(backendRootDir, tempDir = os.tmpdir()) {
  const { pathToFileURL } = require('node:url');
  const readRel = rel => fs.readFileSync(path.join(backendRootDir, rel), 'utf8');

  const serverSrc = readRel('server.js');
  const hasUseDescForTitle = /\$dlg\.UseDescriptionForTitle|\.UseDescriptionForTitle\s*=/i.test(serverSrc);
  const hasCleanPsFlags =
    serverSrc.includes("'-NoLogo'") &&
    serverSrc.includes("'-NonInteractive'") &&
    serverSrc.includes("'-OutputFormat'") &&
    serverSrc.includes("ProgressPreference = 'SilentlyContinue'");
  record(
    'Static: server.js omits UseDescriptionForTitle & configures clean PS Text output',
    !hasUseDescForTitle && hasCleanPsFlags,
    `UseDescriptionForTitle=${hasUseDescForTitle}, cleanPsFlags=${hasCleanPsFlags}`
  );

  const exporterSrc = readRel('web/editor/js/exporter.js');
  const intelSrc = readRel('web/editor/js/intelligence.js');
  const homeSrc = readRel('web/editor/js/home.js');
  const cssSrc = readRel('web/editor/editor.css');

  const badDownloadMatches = [];
  for (const [name, src] of [['exporter.js', exporterSrc], ['intelligence.js', intelSrc], ['home.js', homeSrc]]) {
    if (/Baixar MP4|\?download=1/i.test(src)) badDownloadMatches.push(name);
  }
  record(
    'Static: zero legacy Baixar MP4 / ?download=1 web links in UI scripts',
    badDownloadMatches.length === 0,
    badDownloadMatches.length ? `found in ${badDownloadMatches.join(', ')}` : 'clean'
  );

  const hasRawHomeAnchor = /<a\b[^>]*href=["']\/["']/i.test(homeSrc) || /h\(\s*['"]a['"]\s*,\s*\{[^}]*href:\s*['"]\/['"]/i.test(homeSrc);
  record(
    'Static: home.js avoids unstyled <a href="/"> navigation links',
    !hasRawHomeAnchor,
    hasRawHomeAnchor ? 'found raw / anchor' : 'clean'
  );

  const requiredCss = ['.nav-back-btn', '.shell-rail', '.tl-head-split', '.modal.exp-modal', '.library.expanded', '.intel-seg-card', '.agent-empty-card'];
  const missingCss = requiredCss.filter(cls => !cssSrc.includes(cls));
  // abrir/mostrar o vídeo exportado mora no Exportar (o painel do agente não repete a lista de vídeos)
  const intelHasNativeActions = exporterSrc.includes('desktopOpenFile') && exporterSrc.includes('desktopOpenPath') && intelSrc.includes('intel-expand-btn');
  record(
    'Static: editor.css & intelligence.js include desktop polish classes and actions',
    missingCss.length === 0 && intelHasNativeActions,
    missingCss.length ? `missing css: ${missingCss.join(', ')}` : 'verified'
  );

  const psScript = `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $owner = New-Object System.Windows.Forms.Form
    $f = New-Object System.Windows.Forms.FolderBrowserDialog
    $f.Description = 'QA Test'
    $f.ShowNewFolderButton = $true
    $s = New-Object System.Windows.Forms.SaveFileDialog
    $s.Title = 'QA Save'
    $s.DefaultExt = 'mp4'
    $s.AddExtension = $true
    $s.OverwritePrompt = $true
    $f.Dispose(); $s.Dispose(); $owner.Dispose()
    Write-Output 'WINFORMS_OK'
  `;
  const encodedPs = Buffer.from(psScript, 'utf16le').toString('base64');
  const psRes = spawnSync(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-STA', '-EncodedCommand', encodedPs],
    { env: buildStrippedEnv(), encoding: 'utf8', windowsHide: true, timeout: 15000 }
  );
  const psCombined = `${psRes.stdout || ''}\n${psRes.stderr || ''}`;
  const hasClixml = /#<\s*CLIXML|UseDescriptionForTitle|<Objs\b/i.test(psCombined);
  record(
    'WinForms picker PowerShell invocation emits zero CLIXML or errors',
    psRes.status === 0 && !hasClixml && (psRes.stdout || '').includes('WINFORMS_OK') && !(psRes.stderr || '').trim(),
    `exit=${psRes.status}, hasClixml=${hasClixml}`
  );

  const storeUrl = pathToFileURL(path.join(backendRootDir, 'web', 'editor', 'js', 'store.js')).href;
  const serverUrl = pathToFileURL(path.join(backendRootDir, 'server.js')).href;
  const esmScript = `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const serverMod = require(${JSON.stringify(path.join(backendRootDir, 'server.js'))});
    const fakeStore = new Map();
    let fetchCalls = 0;
    globalThis.localStorage = { getItem: k => fakeStore.get(k) ?? null, setItem: (k, v) => fakeStore.set(k, String(v)) };
    globalThis.location = { protocol: 'http:', host: '127.0.0.1:4177', hash: '' };
    globalThis.document = { getElementById: () => null, addEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [] };
    globalThis.fetch = async () => { fetchCalls++; throw new Error('unexpected fetch on cancelled Tauri picker'); };
    globalThis.window = {
      CSCompositor: {},
      location: globalThis.location,
      __TAURI__: { core: { invoke: async cmd => (cmd === 'pick_folder_dialog' ? { cancelled: true, path: null } : null) } }
    };
    const store = await import(${JSON.stringify(storeUrl)});
    const cancelledRes = await store.desktopPickPath({ mode: 'folder', title: 'Teste' });
    const cleaned = store.cleanUiErrorMessage('#< CLIXML\\n<Objs Version="1.1.0.1"><S S="Error">UseDescriptionForTitle Falha simulada</S></Objs>');
    const serverCleaned = serverMod.sanitizeNativeError('#< CLIXML\\n<Objs><S S="Error">Erro limpo</S></Objs>');
    if (cancelledRes !== null || fetchCalls !== 0) {
      throw new Error('Cancelled Tauri picker leaked fallback fetch or returned non-null: ' + JSON.stringify({ cancelledRes, fetchCalls }));
    }
    if (/#<\\s*CLIXML|<Objs/i.test(cleaned) || /#<\\s*CLIXML|<Objs/i.test(serverCleaned)) {
      throw new Error('CLIXML leak remained after sanitization: ' + JSON.stringify({ cleaned, serverCleaned }));
    }
    console.log(JSON.stringify({ ok: true, serverUrl: ${JSON.stringify(serverUrl)} }));
    process.exit(0);
  `;
  const nodeBin = fs.existsSync(path.join(backendRootDir, '..', 'node', 'node.exe'))
    ? path.join(backendRootDir, '..', 'node', 'node.exe')
    : process.execPath;
  const esmRes = spawnSync(nodeBin, ['--no-warnings', '--input-type=module', '-e', esmScript], {
    env: buildStrippedEnv({
      CREATIVE_STUDIO_APPDATA_DIR: path.join(tempDir, `cs-static-qa-${process.pid}`)
    }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  record(
    'Unit: desktopPickPath cancel returns null without REST fallback & sanitizes CLIXML',
    esmRes.status === 0,
    esmRes.status === 0 ? 'verified' : (esmRes.stderr || esmRes.stdout)
  );
}

function resolveShortcutTarget(lnkPath) {
  const esc = lnkPath.replace(/'/g, "''");
  return runPs(`(New-Object -ComObject WScript.Shell).CreateShortcut('${esc}').TargetPath`);
}

function readUninstallRegistry() {
  const ps = `
    $p = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CreativeStudio'
    if (Test-Path $p) {
      Get-ItemProperty $p | Select-Object DisplayName, DisplayVersion, Publisher, InstallLocation, UninstallString | ConvertTo-Json -Compress
    }
  `;
  const out = runPs(ps);
  return out ? JSON.parse(out) : null;
}

function generateSpeechWav(destWav) {
  const esc = destWav.replace(/'/g, "''");
  runPs(`
    Add-Type -AssemblyName System.Speech
    $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $s.SetOutputToWaveFile('${esc}')
    $s.Speak('Phanes desktop installer verification test.')
    $s.Dispose()
  `);
}

function spawnBackend(installDir, appDataDir, port, extraEnv = {}) {
  const nodeExe = path.join(installDir, 'runtime', 'node', 'node.exe');
  const backendDir = path.join(installDir, 'runtime', 'backend');
  const serverJs = path.join(backendDir, 'server.js');

  const env = buildStrippedEnv({
    HOST: '127.0.0.1',
    PORT: String(port),
    CREATIVE_STUDIO_DESKTOP: '1',
    CREATIVE_STUDIO_INSTALL_DIR: installDir,
    CREATIVE_STUDIO_RUNTIME_DIR: path.join(installDir, 'runtime'),
    CREATIVE_STUDIO_APPDATA_DIR: appDataDir,
    CREATIVE_STUDIO_STORAGE: path.join(appDataDir, 'workspace'),
    CREATIVE_STUDIO_MCP_LAUNCHER: path.join(installDir, 'creative-studio-mcp.exe'),
    ...extraEnv
  });

  const logs = [];
  const child = spawn(nodeExe, [serverJs], {
    cwd: backendDir,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => logs.push(d.toString()));
  child.stderr.on('data', d => logs.push(d.toString()));

  return { child, logs };
}

async function shutdownBackendGracefully(port, childProc) {
  try {
    await httpRequest(port, 'POST', '/api/desktop/shutdown', {});
  } catch {}
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (childProc.exitCode !== null || childProc.killed) break;
    await new Promise(r => setTimeout(r, 200));
  }
  if (childProc.exitCode === null) {
    childProc.kill('SIGKILL');
    await new Promise(r => setTimeout(r, 400));
  }
}

function checkCleanPayload(installDir, manifest) {
  const runtime = path.join(installDir, 'runtime');
  const listFiles = directory => fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name))).sort();
  const installedFiles = listFiles(runtime);
  record('Runtime file count matches manifest plus the manifest itself',
    installedFiles.length === manifest.totalFiles + 1, String(installedFiles.length));
  const namedFiles = Object.entries(manifest.files);
  record('Every explicit manifest hash and length matches the installed file', namedFiles.every(([name, expected]) => {
    const file = path.join(runtime, name);
    return fs.statSync(file).size === expected.sizeBytes && sha256File(file) === expected.sha256;
  }), String(namedFiles.length));

  if (REFERENCE_INSTALL) {
    const referenceRuntime = path.join(REFERENCE_INSTALL, 'runtime');
    const referenceFiles = listFiles(referenceRuntime);
    const mismatch = installedFiles.find((name, index) => name !== referenceFiles[index] ||
      sha256File(path.join(runtime, name)) !== sha256File(path.join(referenceRuntime, name)));
    record('Runtime files match the reference installation by path and SHA-256',
      installedFiles.length === referenceFiles.length && !mismatch, mismatch || String(installedFiles.length));
    const executables = ['Phanes.exe', 'creative-studio-sandbox.exe', 'creative-studio-mcp.exe'];
    record('The three installed executables match the reference installation', executables.every(name =>
      sha256File(path.join(installDir, name)) === sha256File(path.join(REFERENCE_INSTALL, name))));
  }

  const sources = [
    'server.js', 'src/core/creative-engine.js', 'src/core/portable-evidence.js', 'src/core/publishing-vault.js',
    'src/core/phanes-account.js', 'web/editor/js/desktop-account.js', 'web/editor/js/shell.js'
  ];
  record('Installed ZIP and account code matches the desktop checkout', sources.every(name =>
    sha256File(path.join(runtime, 'backend', name)) === sha256File(path.join(ROOT, name))), String(sources.length));
}

function runCleanLocalSuites(installDir, tempRoot) {
  const output = path.dirname(REPORT_PATH);
  fs.mkdirSync(output, { recursive: true });
  const runtime = path.join(installDir, 'runtime');
  const nodeExe = path.join(runtime, 'node', 'node.exe');
  const backend = path.join(runtime, 'backend');
  const scratch = path.join(tempRoot, 'sidecar');
  fs.mkdirSync(scratch, { recursive: true });
  const common = { TEMP: scratch, TMP: scratch };
  const creativeEnv = buildStrippedEnv({
    ...common,
    CREATIVE_STUDIO_INSTALL_DIR: installDir,
    CREATIVE_STUDIO_RUNTIME_DIR: runtime,
    CREATIVE_STUDIO_APPDATA_DIR: path.join(scratch, 'creative-appdata'),
    CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(scratch, 'empty-legacy'),
    PHANES_QA_BACKEND: backend,
    PHANES_QA_CREATIVE_STORAGE: path.join(scratch, 'creative-workspace'),
    PHANES_QA_CREATIVE_REPORT: path.join(output, 'zip-report.json'),
    PHANES_QA_MCP_DIR: path.join(scratch, 'mcp-creative')
  });

  function runSuite(label, args, cwd, env, logName, timeout) {
    const result = spawnSync(nodeExe, args, {
      cwd, env, windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024
    });
    const log = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
    fs.writeFileSync(path.join(output, logName), log);
    if (result.status !== 0) console.log(log.slice(-9000));
    record(label, result.status === 0, result.error?.message || 'exit=' + result.status);
  }

  console.log('\nVerifying ZIP and local account flows from the installed payload...');
  runSuite('Creative Engine checks use the installed backend and bundled Node',
    [path.join(__dirname, 'verify-creative-engine.js')], backend, creativeEnv, 'zip.log', 175000);
  const zip = JSON.parse(fs.readFileSync(creativeEnv.PHANES_QA_CREATIVE_REPORT, 'utf8'));
  record('Installed ZIP round trip exercises full, prior format, lightweight and changed output',
    zip.checks.some(check => check.passed && check.name.startsWith('ZIP round trip')),
    zip.checks.length + ' Creative Engine checks');

  runSuite('HyperFrames ZIP preserves review through the installed native MCP',
    [path.join(__dirname, 'verify-packaged-creative.js')], backend, creativeEnv, 'zip-mcp.log', 120000);
  const mcp = JSON.parse(fs.readFileSync(path.join(creativeEnv.PHANES_QA_MCP_DIR, 'report.json'), 'utf8'));
  record('Installed HyperFrames output is deterministic', mcp.nativeWrapper && mcp.render.deterministic && mcp.render.frames === 12,
    mcp.render.frames + ' frames');
  fs.writeFileSync(path.join(output, 'zip-mcp-report.json'), JSON.stringify(mcp, null, 2));

  const siteEnv = buildStrippedEnv({
    ...common,
    PHANES_DESKTOP_CHECKOUT: backend,
    PHANES_TEST_NATIVE_EXE: path.join(installDir, 'Phanes.exe'),
    PHANES_QA_REQUIRE_BUNDLED: '1'
  });
  runSuite('Portal and two installed desktop profiles apply all three licenses',
    ['--test', 'accounts/desktop-e2e.mjs'], SITE_DIR, siteEnv, 'account-licenses.log', 190000);
  runSuite('Account API enforces ownership, device revocation and license expiry',
    ['--test', 'accounts/server.test.mjs'], SITE_DIR, siteEnv, 'account-api.log', 35000);
}

async function main() {
  const startedAt = new Date().toISOString();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-desktop-qa-'));
  const installDir = path.join(tempRoot, 'install');
  if (CLEAN_LOCAL) {
    // Preserve USERPROFILE so Chrome can resolve the default Windows user-data path.
    // Isolate AppData, model caches and browser profiles without changing the user's home.
    for (const key of ['LOCALAPPDATA', 'APPDATA']) {
      process.env[key] = path.join(tempRoot, 'profile', key);
      fs.mkdirSync(process.env[key], { recursive: true });
    }
    process.env.HF_HOME = path.join(tempRoot, 'huggingface');
    process.env.HUGGINGFACE_HUB_CACHE = path.join(process.env.HF_HOME, 'hub');
  }
  const appDataDir = path.join(tempRoot, 'appdata');
  const legacyWorkspaceDir = path.join(tempRoot, 'legacy-workspace');
  const sampleDir = path.join(tempRoot, 'samples');
  fs.mkdirSync(sampleDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  console.log(`\n=== Phanes Installer QA ===`);
  console.log(`Installer: ${INSTALLER_PATH}`);
  console.log(`Temp root: ${tempRoot}\n`);

  let backendProc = null;
  let activePort = null;

  try {
    if (STATIC_ONLY) {
      runTask3StaticAndPickerChecks(ROOT, tempRoot);
      const report = {
        ok: true,
        mode: 'static-only',
        startedAt,
        finishedAt: new Date().toISOString(),
        totalChecks: results.length,
        passedChecks: results.filter(r => r.ok).length,
        failedChecks: results.filter(r => !r.ok).length,
        results
      };
      console.log(`\nALL ${report.passedChecks}/${report.totalChecks} STATIC & PICKER CHECKS PASSED!\n`);
      return;
    }

    // 1. Verify installer exists
    record(
      'Installer executable exists',
      fs.existsSync(INSTALLER_PATH) && fs.statSync(INSTALLER_PATH).size > 1024 * 1024,
      fs.existsSync(INSTALLER_PATH) ? `${(fs.statSync(INSTALLER_PATH).size / (1024 * 1024)).toFixed(2)} MB` : 'missing'
    );

    // 2. Seed synthetic legacy workspace for migration check
    const legacyDbDir = path.join(legacyWorkspaceDir, 'db');
    const legacyProjId = 'proj-legacy-qa';
    const legacyProjDir = path.join(legacyWorkspaceDir, 'projects', legacyProjId);
    fs.mkdirSync(legacyDbDir, { recursive: true });
    fs.mkdirSync(path.join(legacyProjDir, 'raw'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyDbDir, 'studio-state.json'),
      JSON.stringify({
        schemaVersion: 2,
        activeWorkspaceId: 'ws-youtube-general',
        workspaces: [],
        projects: [
          {
            id: legacyProjId,
            title: 'Legacy Migration QA Project',
            workspaceId: 'ws-youtube-general',
            format: '16:9',
            fps: 30,
            stage: 'edicao',
            created: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ],
        jobs: [],
        auditLog: [],
        pendingApprovals: []
      }, null, 2)
    );

    // 3. Silent installation
    console.log('\n[1/8] Running silent installation...');
    const installRes = spawnSync(INSTALLER_PATH, ['/S', ...(CLEAN_LOCAL ? ['/QA'] : []), `/D=${installDir}`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 180000
    });
    record(
      'Silent installer exited with 0',
      installRes.status === 0,
      `exit=${installRes.status}${installRes.stderr ? `, stderr=${installRes.stderr}` : ''}`
    );

    // 4. Verify installed files, manifest & shortcuts
    console.log('\n[2/8] Checking installed files, manifest, shortcuts & registry...');
    const expectedFiles = [
      'Phanes.exe',
      'creative-studio-mcp.exe',
      ...(CLEAN_LOCAL ? [
        'creative-studio-sandbox.exe',
        'runtime/backend/src/core/phanes-account.js',
        'runtime/backend/web/editor/js/desktop-account.js'
      ] : []),
      'Uninstall Phanes.exe',
      'runtime/node/node.exe',
      'runtime/ffmpeg/ffmpeg.exe',
      'runtime/ffmpeg/ffprobe.exe',
      'runtime/ffmpeg/LICENSE-FFMPEG.txt',
      'runtime/python/python.exe',
      'runtime/python/python312._pth',
      'runtime/manifest.json',
      'runtime/backend/server.js',
      'runtime/backend/transcribe_json.py'
    ];
    const missingFiles = expectedFiles.filter(rel => !fs.existsSync(path.join(installDir, rel)));
    record('All required installed files present', missingFiles.length === 0, missingFiles.join(', ') || `${expectedFiles.length} verified`);

    const manifest = JSON.parse(fs.readFileSync(path.join(installDir, 'runtime', 'manifest.json'), 'utf8'));
    const nodeHashMatch = sha256File(path.join(installDir, 'runtime', 'node', 'node.exe')) === manifest.files?.['node/node.exe']?.sha256;
    const ffmpegHashMatch = sha256File(path.join(installDir, 'runtime', 'ffmpeg', 'ffmpeg.exe')) === manifest.files?.['ffmpeg/ffmpeg.exe']?.sha256;
    const licContent = fs.readFileSync(path.join(installDir, 'runtime', 'ffmpeg', 'LICENSE-FFMPEG.txt'), 'utf8');
    record(
      'Manifest SHA-256 & FFmpeg license notice valid',
      manifest.architecture === 'x64' && nodeHashMatch && ffmpegHashMatch && /GNU GENERAL PUBLIC LICENSE|FFmpeg/i.test(licContent),
      `version=${manifest.version}, files=${manifest.totalFiles}`
    );

    let smAppLnk, deskLnk;
    if (CLEAN_LOCAL) {
      record('NSIS isolated QA marker exists', fs.existsSync(path.join(installDir, 'qa-install.marker')));
      checkCleanPayload(installDir, manifest);
    } else {
      const folders = getShellFolders();
      smAppLnk = path.join(folders.programs, 'Phanes', 'Phanes.lnk');
      const smUninstLnk = path.join(folders.programs, 'Phanes', 'Desinstalar Phanes.lnk');
      deskLnk = path.join(folders.desktop, 'Phanes.lnk');
      const smTargetOk = fs.existsSync(smAppLnk) && resolveShortcutTarget(smAppLnk).toLowerCase() === path.join(installDir, 'Phanes.exe').toLowerCase();
      const deskTargetOk = fs.existsSync(deskLnk) && resolveShortcutTarget(deskLnk).toLowerCase() === path.join(installDir, 'Phanes.exe').toLowerCase();
      record(
        'Start Menu and Desktop shortcuts created & targeted',
        smTargetOk && fs.existsSync(smUninstLnk) && deskTargetOk,
        `Desktop=${deskLnk}`
      );

      const arp = readUninstallRegistry();
      record(
        'HKCU ARP Uninstall registry entry registered',
        Boolean(arp && arp.InstallLocation && path.resolve(arp.InstallLocation).toLowerCase() === path.resolve(installDir).toLowerCase()),
        arp ? `${arp.DisplayName} ${arp.DisplayVersion}` : 'missing'
      );
    }

    // 5. Test Phanes.exe --smoke-test under stripped PATH
    console.log('\n[3/8] Running Phanes.exe --smoke-test under stripped PATH...');
    const guiExe = path.join(installDir, 'Phanes.exe');
    const smokeRes = spawnSync(guiExe, ['--smoke-test'], {
      cwd: installDir,
      env: buildStrippedEnv({
        CREATIVE_STUDIO_APPDATA_DIR: appDataDir,
        CREATIVE_STUDIO_LEGACY_WORKSPACE: legacyWorkspaceDir
      }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000
    });
    let smokeJson = null;
    try {
      const line = (smokeRes.stdout || '').trim().split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'));
      if (line) smokeJson = JSON.parse(line);
    } catch {}
    record(
      'Phanes.exe --smoke-test succeeded under stripped PATH',
      smokeRes.status === 0 && Boolean(smokeJson?.ok && (!CLEAN_LOCAL || (smokeJson.bundledMode &&
        path.resolve(smokeJson.nodePath || '') === path.join(installDir, 'runtime', 'node', 'node.exe')))),
      smokeJson ? `port=${smokeJson.port}, pid=${smokeJson.pid}` : `exit=${smokeRes.status} stdout=${smokeRes.stdout} stderr=${smokeRes.stderr}`
    );

    await new Promise(r => setTimeout(r, 600));
    const orphansAfterSmoke = listProcessesInsideDir(installDir);
    record('Zero orphan processes after --smoke-test', orphansAfterSmoke.length === 0, `${orphansAfterSmoke.length} running`);

    const smokePidDead = !smokeJson?.pid || !isPidAlive(smokeJson.pid);
    const desktopLogPath = path.join(appDataDir, 'logs', 'desktop.log');
    const desktopLogText = fs.existsSync(desktopLogPath) ? fs.readFileSync(desktopLogPath, 'utf8') : '';
    const hasJobObjectLog = /Job Object/i.test(desktopLogText);
    record(
      'Job Object supervision killed smoke-test backend tree cleanly',
      smokePidDead && hasJobObjectLog,
      `smokePidDead=${smokePidDead}, hasJobObjectLog=${hasJobObjectLog}`
    );

    runTask3StaticAndPickerChecks(path.join(installDir, 'runtime', 'backend'), tempRoot);

    // 6. Start installed backend & verify dependency manifest + legacy migration
    console.log('\n[4/8] Starting installed backend & verifying bundled dependencies...');
    activePort = await findFreePort(4182, 4195);
    backendProc = spawnBackend(installDir, appDataDir, activePort, {
      CREATIVE_STUDIO_LEGACY_WORKSPACE: legacyWorkspaceDir
    });
    const statusJson = await waitForBackend(activePort, 30000);
    record('Installed backend healthy (/api/status)', Boolean(statusJson), `port=${activePort}`);

    if (CLEAN_LOCAL) {
      const request = { action: 'status' };
      const headers = { Origin: 'http://127.0.0.1:' + activePort, 'X-Phanes-Account': '1' };
      const account = await httpRequest(activePort, 'POST', '/api/desktop/account', request, headers);
      record('Clean desktop is usable before configuring the account service', account.status === 200 && account.json?.state === 'disabled');
      const crossOrigin = await httpRequest(activePort, 'POST', '/api/desktop/account', request, {
        ...headers, Origin: 'http://localhost:' + activePort
      });
      record('Desktop account route rejects the wrong local origin', crossOrigin.status === 403, 'HTTP ' + crossOrigin.status);
    }
    const depsRes = await httpRequest(activePort, 'GET', '/api/system/dependencies');
    const diagRes = await httpRequest(activePort, 'POST', '/api/system/dependencies/diagnose', {});
    const manifestList = diagRes.json?.manifest || depsRes.json?.manifest || [];
    const byId = Object.fromEntries(manifestList.map(d => [d.id, d]));

    const requiredIds = ['node_runtime', 'canvas_compositor', 'ffmpeg', 'ffprobe', 'python_runtime', 'faster_whisper', 'mcp_server', 'storage_engine'];
    const badDeps = requiredIds.filter(id => byId[id]?.status !== 'available_compatible');
    const bundledIds = ['node_runtime', 'canvas_compositor', 'ffmpeg', 'ffprobe', 'python_runtime', 'faster_whisper', 'mcp_server'];
    const nonBundled = bundledIds.filter(id => {
      const entry = byId[id];
      if (!entry) return true;
      const p = String(entry.resolvedPath || '').toLowerCase();
      return entry.sourceTier !== 'bundled' || !p.startsWith(installDir.toLowerCase());
    });
    record(
      'Core dependencies available_compatible & resolved from bundled tier',
      depsRes.status === 200 && diagRes.status === 200 && badDeps.length === 0 && nonBundled.length === 0,
      `badDeps=[${badDeps.join(',')}], nonBundled=[${nonBundled.join(',')}]`
    );

    const migrationReceiptPath = path.join(appDataDir, 'workspace', 'migration-receipt.json');
    const migratedProjectsRes = await httpRequest(activePort, 'GET', '/api/projects');
    const hasMigratedProj = (migratedProjectsRes.json?.projects || []).some(p => p.id === legacyProjId);
    record(
      'Legacy migration receipt & project migrated cleanly',
      fs.existsSync(migrationReceiptPath) && hasMigratedProj,
      fs.existsSync(migrationReceiptPath) ? `receipt=${migrationReceiptPath}` : 'migration-receipt.json missing'
    );

    // 6b. Validate directory & safe settings preservation
    const validCustomDir = path.join(tempRoot, 'validated-dir');
    const validateOkRes = await httpRequest(activePort, 'POST', '/api/desktop/validate-dir', {
      path: validCustomDir,
      createIfMissing: true
    });
    const validateBadRes = await httpRequest(activePort, 'POST', '/api/desktop/validate-dir', {
      path: 'relative/invalid/path'
    });
    record(
      'POST /api/desktop/validate-dir validates writable & rejects relative paths',
      validateOkRes.status === 200 && Boolean(validateOkRes.json?.ok) && Boolean(validateOkRes.json?.writable) && fs.existsSync(validCustomDir) && validateBadRes.status === 400,
      `okStatus=${validateOkRes.status}, badStatus=${validateBadRes.status}`
    );

    const beforeSettingsRes = await httpRequest(activePort, 'GET', '/api/system/settings');
    const beforeSettings = beforeSettingsRes.json?.settings || {};
    const notADirFile = path.join(tempRoot, 'not-a-directory.txt');
    fs.writeFileSync(notADirFile, 'invalid-dir-marker', 'utf8');
    const rejectSettingsRes = await httpRequest(activePort, 'PUT', '/api/system/settings', {
      workspaceDir: notADirFile,
      exportsDir: 'relative\\exports\\bad'
    });
    const afterSettingsRes = await httpRequest(activePort, 'GET', '/api/system/settings');
    const afterSettings = afterSettingsRes.json?.settings || {};
    const settingsPreserved =
      afterSettings.workspaceDir === beforeSettings.workspaceDir &&
      afterSettings.exportsDir === beforeSettings.exportsDir;
    const rejectBodyStr = JSON.stringify(rejectSettingsRes.json || {});
    const cleanSettingsErr = !/#<\s*CLIXML|UseDescriptionForTitle/i.test(rejectBodyStr);
    record(
      'PUT /api/system/settings rejects invalid dirs & preserves prior valid config',
      rejectSettingsRes.status >= 400 && settingsPreserved && cleanSettingsErr,
      `rejectStatus=${rejectSettingsRes.status}, preserved=${settingsPreserved}`
    );

    // 7. Whisper model detection & real Faster-Whisper transcription
    console.log('\n[5/8] Verifying Whisper model detection & Faster-Whisper transcription...');
    const whisperRes = await httpRequest(activePort, 'GET', '/api/whisper/models');
    const smallModel = (whisperRes.json?.models || []).find(m => m.id === 'small');
    if (CLEAN_LOCAL) {
      record('Clean profile reports Whisper checkpoint missing', whisperRes.status === 200 && smallModel?.status === 'not_installed',
        smallModel?.status || 'missing from catalog');
      const addonsRes = await httpRequest(activePort, 'GET', '/api/addons');
      const addons = addonsRes.json?.addons || [];
      record('The five optional add-on models are absent in the clean profile',
        addonsRes.status === 200 && addons.length === 5 && addons.every(model => model.state === 'absent' && model.diskBytes === 0),
        addons.map(model => model.id + '=' + model.state).join(', '));
      const optionalTts = require('./verify-tts-package').verifyOptionalTtsExcluded(path.join(installDir, 'runtime'));
      record('Qwen and Chatterbox optional runtimes and weights are excluded', optionalTts.ok);
    } else {
      record(
        'Whisper small model detected',
        whisperRes.status === 200 && Boolean(smallModel && smallModel.status === 'ready'),
        smallModel ? `status=${smallModel.status}, source=${smallModel.sourceType}` : 'missing'
      );
    }

    const bundledPython = path.join(installDir, 'runtime', 'python', 'python.exe');
    const transcribeScript = path.join(installDir, 'runtime', 'backend', 'transcribe_json.py');
    const pyCheckRes = spawnSync(bundledPython, [transcribeScript, '--check-only'], {
      cwd: installDir,
      env: buildStrippedEnv({ PYTHONIOENCODING: 'utf-8' }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000
    });
    const pyCheckJson = pyCheckRes.status === 0 ? JSON.parse(pyCheckRes.stdout.trim().split(/\r?\n/).pop()) : null;
    record(
      'Bundled Python transcribe_json.py --check-only passed',
      Boolean(pyCheckJson?.ok && pyCheckJson.fasterWhisperAvailable && pyCheckJson.ctranslate2Available),
      pyCheckJson ? `device=${pyCheckJson.recommendedDevice}/${pyCheckJson.recommendedComputeType}` : pyCheckRes.stderr
    );

    if (!CLEAN_LOCAL) {
      const speechWav = path.join(sampleDir, 'speech.wav');
      generateSpeechWav(speechWav);
      const directTranscriptJson = path.join(sampleDir, 'speech_transcript.json');
      const transcribeArgs = [transcribeScript, speechWav, directTranscriptJson, 'en', 'small'];
      if (smallModel?.path) {
        transcribeArgs.push('--model-dir', smallModel.path, '--local-files-only');
      }
      const pyTransRes = spawnSync(
        bundledPython,
        transcribeArgs,
        {
          cwd: installDir,
          env: buildStrippedEnv({
            PYTHONIOENCODING: 'utf-8',
            CREATIVE_STUDIO_FFMPEG: path.join(installDir, 'runtime', 'ffmpeg', 'ffmpeg.exe')
          }),
          encoding: 'utf8',
          windowsHide: true,
          timeout: 120000
        }
      );
      const parsedTranscript = fs.existsSync(directTranscriptJson) ? JSON.parse(fs.readFileSync(directTranscriptJson, 'utf8')) : null;
      record(
        'Bundled Python Faster-Whisper transcription succeeded',
        pyTransRes.status === 0 && Boolean(parsedTranscript && Array.isArray(parsedTranscript.segments) && parsedTranscript.segments.length > 0),
        parsedTranscript ? `segments=${parsedTranscript.segments.length}, text="${parsedTranscript.segments.map(s => s.text).join(' ').slice(0, 60)}"` : pyTransRes.stderr
      );
    }

    // 8. Project, media import, timeline edit, preview frame, 1080p MP4 export, ffprobe
    console.log('\n[6/8] Testing project creation, timeline edit, preview frame & 1080p MP4 export...');
    const bundledFfmpeg = path.join(installDir, 'runtime', 'ffmpeg', 'ffmpeg.exe');
    const bundledFfprobe = path.join(installDir, 'runtime', 'ffmpeg', 'ffprobe.exe');
    const sampleMp4 = path.join(sampleDir, 'sample_1080p.mp4');
    const genRes = spawnSync(
      bundledFfmpeg,
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
        sampleMp4
      ],
      { env: buildStrippedEnv(), encoding: 'utf8', windowsHide: true, timeout: 45000 }
    );
    record('Synthetic 1080p MP4 generated via bundled FFmpeg', genRes.status === 0 && fs.existsSync(sampleMp4));

    const createProjRes = await httpRequest(activePort, 'POST', '/api/projects', {
      title: 'Desktop QA Verification',
      format: '16:9',
      resolution: '1080p',
      fps: 30
    });
    const qaProjectId = createProjRes.json?.project?.id;
    record('Project created via REST', createProjRes.status === 201 && Boolean(qaProjectId), qaProjectId);

    const uploadMp4Res = await httpRequest(
      activePort,
      'POST',
      `/api/upload?project=${encodeURIComponent(qaProjectId)}&name=sample_1080p.mp4`,
      fs.readFileSync(sampleMp4),
      { 'content-type': 'application/octet-stream' }
    );
    const storedMp4Name = uploadMp4Res.json?.name;
    record('Media uploaded to project', uploadMp4Res.status === 201 && Boolean(storedMp4Name), storedMp4Name);

    const tlOpsRes = await httpRequest(activePort, 'POST', `/api/projects/${qaProjectId}/timeline/operations`, {
      operations: [
        { type: 'addMedia', trackId: 'v1', mediaName: storedMp4Name, start: 0, inPoint: 0, duration: 2, label: 'Sample 1080p' },
        { type: 'addText', trackId: 'ov1', preset: 'cinematic', text: 'QA DESKTOP', start: 0.1, duration: 1.5 }
      ],
      summary: 'QA timeline edit'
    });
    record('Timeline edit applied', tlOpsRes.status === 200 && (tlOpsRes.json?.timeline?.clips?.length || 0) >= 2);

    const frameRes = await httpRequest(activePort, 'POST', `/api/projects/${qaProjectId}/render-frame`, {
      time: 0.5,
      width: 640,
      format: 'png'
    });
    const frameBuf = frameRes.json?.base64 ? Buffer.from(frameRes.json.base64, 'base64') : Buffer.alloc(0);
    const isPng = frameBuf.length > 100 && frameBuf[0] === 0x89 && frameBuf[1] === 0x50 && frameBuf[2] === 0x4e && frameBuf[3] === 0x47;
    record('Preview frame rendered (POST /render-frame PNG)', frameRes.status === 200 && Boolean(frameRes.json?.ok) && isPng, `${frameBuf.length} bytes`);

    const exportJobRes = await httpRequest(activePort, 'POST', `/api/projects/${qaProjectId}/export`, {
      mode: 'export',
      aspectRatio: '16:9',
      resolution: '1080p',
      fps: 30
    });
    const jobId = exportJobRes.json?.job?.id;
    record('1080p MP4 export job queued (POST /export)', exportJobRes.status === 202 && Boolean(jobId), jobId);

    let finalJob = null;
    const jobDeadline = Date.now() + 120000;
    while (Date.now() < jobDeadline) {
      const jr = await httpRequest(activePort, 'GET', `/api/jobs/${jobId}`);
      finalJob = jr.json?.job;
      if (finalJob && ['completed', 'done', 'failed', 'error', 'cancelled'].includes(finalJob.status)) break;
      await new Promise(r => setTimeout(r, 500));
    }
    record(
      '1080p MP4 export completed',
      Boolean(finalJob && ['completed', 'done'].includes(finalJob.status)),
      finalJob ? `status=${finalJob.status}, output=${finalJob.outputName}` : 'timeout'
    );

    const exportedFile = path.join(sampleDir, 'exported_1080p.mp4');
    const downloadRes = await httpRequest(activePort, 'GET', `/api/outputs/file?job=${encodeURIComponent(jobId)}`);
    fs.writeFileSync(exportedFile, downloadRes.buffer);
    const probeRes = spawnSync(
      bundledFfprobe,
      ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-show_entries', 'format=duration', '-of', 'json', exportedFile],
      { env: buildStrippedEnv(), encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    const probeJson = probeRes.status === 0 ? JSON.parse(probeRes.stdout) : null;
    const vStream = (probeJson?.streams || []).find(s => s.codec_type === 'video');
    const aStream = (probeJson?.streams || []).find(s => s.codec_type === 'audio');
    const outDur = Number(probeJson?.format?.duration || 0);
    record(
      'Exported 1080p MP4 verified with bundled ffprobe',
      Boolean(vStream && vStream.width === 1920 && vStream.height === 1080 && aStream && outDur >= 1.5),
      `${vStream?.width}x${vStream?.height}, audio=${Boolean(aStream)}, duration=${outDur.toFixed(2)}s`
    );

    // 8b. Professional export options, check-export-target & copy-file
    const customExportDir = path.join(tempRoot, 'custom-exports');
    const customBaseName = 'clip-desktop-pro';
    const expectedCustomPath = path.join(customExportDir, `${customBaseName}.mp4`);
    const checkBeforeRes = await httpRequest(activePort, 'POST', '/api/desktop/check-export-target', {
      projectId: qaProjectId,
      outputDir: customExportDir,
      outputFileName: customBaseName
    });
    record(
      'POST /api/desktop/check-export-target reports writable non-existing target',
      checkBeforeRes.status === 200 && checkBeforeRes.json?.exists === false && checkBeforeRes.json?.writable === true && path.resolve(checkBeforeRes.json?.fullPath || '') === path.resolve(expectedCustomPath),
      checkBeforeRes.json?.fullPath || `status=${checkBeforeRes.status}`
    );

    const proExportRes = await httpRequest(activePort, 'POST', `/api/projects/${qaProjectId}/export`, {
      mode: 'export',
      aspectRatio: '16:9',
      resolution: '720p',
      fps: 30,
      quality: 'standard',
      encoder: 'libx264',
      includeAudio: false,
      audioBitrate: '192k',
      range: { start: 0, end: 1.5 },
      outputDir: customExportDir,
      outputFileName: customBaseName,
      overwrite: false
    });
    const proJobId = proExportRes.json?.job?.id;
    let proJobFinal = null;
    let sawFrameTelemetry = false;
    const proDeadline = Date.now() + 120000;
    while (proJobId && Date.now() < proDeadline) {
      const jr = await httpRequest(activePort, 'GET', `/api/jobs/${proJobId}`);
      proJobFinal = jr.json?.job;
      if (proJobFinal && typeof proJobFinal.renderedFrames === 'number' && Number(proJobFinal.totalFrames) >= 1) {
        sawFrameTelemetry = true;
      }
      if (proJobFinal && ['completed', 'done', 'failed', 'error', 'cancelled'].includes(proJobFinal.status)) break;
      await new Promise(r => setTimeout(r, 300));
    }
    const proProbeRes = fs.existsSync(expectedCustomPath)
      ? spawnSync(
          bundledFfprobe,
          ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-show_entries', 'format=duration', '-of', 'json', expectedCustomPath],
          { env: buildStrippedEnv(), encoding: 'utf8', windowsHide: true, timeout: 15000 }
        )
      : { status: 1, stdout: '' };
    const proProbeJson = proProbeRes.status === 0 ? JSON.parse(proProbeRes.stdout) : null;
    const proV = (proProbeJson?.streams || []).find(s => s.codec_type === 'video');
    const proA = (proProbeJson?.streams || []).find(s => s.codec_type === 'audio');
    const proDur = Number(proProbeJson?.format?.duration || 0);
    const proOk = Boolean(
      proExportRes.status === 202 &&
      proJobFinal?.status === 'completed' &&
      path.resolve(proJobFinal?.outputPath || '') === path.resolve(expectedCustomPath) &&
      fs.existsSync(expectedCustomPath) &&
      sawFrameTelemetry &&
      proJobFinal?.etaSeconds === 0 &&
      proJobFinal?.outputMeta?.width === 1280 &&
      proJobFinal?.outputMeta?.height === 720 &&
      proJobFinal?.outputMeta?.audioCodec === null &&
      Number(proJobFinal?.outputMeta?.sizeBytes) > 0 &&
      proV?.width === 1280 &&
      proV?.height === 720 &&
      !proA &&
      proDur >= 1.1 &&
      proDur <= 2.1
    );
    record(
      'Custom desktop export respects outputDir, range, includeAudio=false & outputMeta telemetry',
      proOk,
      `status=${proJobFinal?.status}, res=${proV?.width}x${proV?.height}, audio=${Boolean(proA)}, dur=${proDur.toFixed(2)}s`
    );

    const checkAfterRes = await httpRequest(activePort, 'POST', '/api/desktop/check-export-target', {
      projectId: qaProjectId,
      outputDir: customExportDir,
      outputFileName: `${customBaseName}.mp4`
    });
    const dupExportRes = await httpRequest(activePort, 'POST', `/api/projects/${qaProjectId}/export`, {
      mode: 'export',
      resolution: '720p',
      fps: 30,
      outputDir: customExportDir,
      outputFileName: customBaseName,
      overwrite: false
    });
    record(
      'Target overwrite guard reports exists=true & rejects overwrite=false with 409',
      checkAfterRes.status === 200 && checkAfterRes.json?.exists === true && dupExportRes.status === 409 && dupExportRes.json?.code === 'OUTPUT_FILE_EXISTS',
      `exists=${checkAfterRes.json?.exists}, dupStatus=${dupExportRes.status}`
    );

    const copyDestPath = path.join(tempRoot, 'copied-exports', 'final-copy.mp4');
    const copyRes1 = await httpRequest(activePort, 'POST', '/api/desktop/copy-file', {
      jobId: proJobId,
      destPath: copyDestPath,
      overwrite: false
    });
    const copyConflictRes = await httpRequest(activePort, 'POST', '/api/desktop/copy-file', {
      jobId: proJobId,
      destPath: copyDestPath,
      overwrite: false
    });
    const copyOverwriteRes = await httpRequest(activePort, 'POST', '/api/desktop/copy-file', {
      jobId: proJobId,
      destPath: copyDestPath,
      overwrite: true
    });
    const copySizeMatch = fs.existsSync(copyDestPath) && fs.statSync(copyDestPath).size === fs.statSync(expectedCustomPath).size;
    record(
      'POST /api/desktop/copy-file copies export & enforces overwrite conflict guard (409)',
      copyRes1.status === 200 && copySizeMatch && copyConflictRes.status === 409 && copyConflictRes.json?.code === 'FILE_EXISTS' && copyOverwriteRes.status === 200,
      `copy1=${copyRes1.status}, conflict=${copyConflictRes.status}, overwrite=${copyOverwriteRes.status}`
    );

    // 9. Headless creative-studio-mcp.exe via stdio
    console.log('\n[7/8] Verifying creative-studio-mcp.exe headless stdio MCP server...');
    const mcpExe = path.join(installDir, 'creative-studio-mcp.exe');
    const mcpTransport = new StdioClientTransport({
      command: mcpExe,
      args: [],
      cwd: installDir,
      env: buildStrippedEnv({
        CREATIVE_STUDIO_APPDATA_DIR: appDataDir,
        CREATIVE_STUDIO_STORAGE: path.join(appDataDir, 'workspace'),
        MCP_CLIENT_NAME: 'desktop-qa-verifier'
      }),
      stderr: 'pipe'
    });
    const mcpClient = new Client({ name: 'desktop-qa-verifier', version: '1.0.0' }, { capabilities: {} });
    await mcpClient.connect(mcpTransport);
    const toolsRes = await mcpClient.listTools();
    { const expected = require('../src/mcp/surface').PUBLIC_TOOL_DEFINITIONS.length; record(`MCP stdio tools/list returns all ${expected} public tools`, toolsRes.tools.length === expected, `count=${toolsRes.tools.length}`); }

    const mcpCreateRes = await mcpClient.callTool({
      name: 'project_create',
      arguments: { title: 'MCP Headless QA Project', format: '16:9', resolution: '1080p', fps: 30 }
    });
    const mcpCreatedData = JSON.parse(mcpCreateRes.content.find(c => c.type === 'text')?.text || '{}');
    const mcpProjId = mcpCreatedData.project?.id;
    const mcpGetRes = await mcpClient.callTool({
      name: 'project_get',
      arguments: { projectId: mcpProjId }
    });
    const mcpGotData = JSON.parse(mcpGetRes.content.find(c => c.type === 'text')?.text || '{}');
    record(
      'MCP stdio headless project_create + project_get succeeded',
      Boolean(mcpProjId && mcpGotData.project?.title === 'MCP Headless QA Project'),
      mcpProjId
    );
    await mcpClient.close();
    await new Promise(r => setTimeout(r, 400));

    // 10. Persistence across restart & zero orphan processes
    console.log('\n[8/8] Verifying restart persistence and zero orphans...');
    await shutdownBackendGracefully(activePort, backendProc.child);
    backendProc = null;

    const orphansAfterStop1 = listProcessesInsideDir(installDir);
    record('Zero orphan processes after first shutdown', orphansAfterStop1.length === 0, `${orphansAfterStop1.length} running`);

    activePort = await findFreePort(4182, 4195);
    backendProc = spawnBackend(installDir, appDataDir, activePort);
    await waitForBackend(activePort, 30000);
    const listAfterRestart = await httpRequest(activePort, 'GET', '/api/projects');
    const idsAfterRestart = new Set((listAfterRestart.json?.projects || []).map(p => p.id));
    const missingIds = [qaProjectId, mcpProjId].filter(id => !idsAfterRestart.has(id));
    record(
      'Projects persisted across backend restart',
      missingIds.length === 0,
      missingIds.length === 0
        ? `rest=${qaProjectId}, mcp=${mcpProjId}`
        : `missing=[${missingIds.join(',')}], found=${idsAfterRestart.size}`
    );

    await shutdownBackendGracefully(activePort, backendProc.child);
    backendProc = null;
    await new Promise(r => setTimeout(r, 500));
    const orphansAfterStop2 = listProcessesInsideDir(installDir);
    record('Zero orphan processes after second shutdown', orphansAfterStop2.length === 0, `${orphansAfterStop2.length} running`);

    if (CLEAN_LOCAL) {
      runCleanLocalSuites(installDir, tempRoot);
      const remaining = listProcessesInsideDir(installDir);
      record('Zero installed app processes after ZIP and account suites', remaining.length === 0, String(remaining.length));
    }

    // 11. Silent uninstall & user data preservation
    const uninstExe = path.join(installDir, 'Uninstall Phanes.exe');
    const uninstall = spawnSync(uninstExe, ['/S'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (CLEAN_LOCAL) record('Silent uninstaller exited with 0', uninstall.status === 0, uninstall.error?.message || `exit=${uninstall.status}`);
    const uninstDeadline = Date.now() + 25000;
    while (Date.now() < uninstDeadline) {
      if (
        !fs.existsSync(path.join(installDir, 'Phanes.exe')) &&
        !fs.existsSync(path.join(installDir, 'runtime')) &&
        !fs.existsSync(uninstExe) &&
        (CLEAN_LOCAL ? !fs.existsSync(path.join(installDir, 'qa-install.marker')) : readUninstallRegistry() === null)
      ) {
        break;
      }
      await new Promise(r => setTimeout(r, 500));
    }

    const binsRemoved =
      !fs.existsSync(path.join(installDir, 'Phanes.exe')) &&
      !fs.existsSync(path.join(installDir, 'creative-studio-mcp.exe')) &&
      !fs.existsSync(path.join(installDir, 'runtime')) &&
      !fs.existsSync(uninstExe);
    if (CLEAN_LOCAL) {
      record('Isolated uninstall removed all installed binaries and runtime', binsRemoved &&
        !fs.existsSync(path.join(installDir, 'creative-studio-sandbox.exe')) &&
        !fs.existsSync(path.join(installDir, 'qa-install.marker')));
    } else {
      const shortcutsRemoved = !fs.existsSync(smAppLnk) && !fs.existsSync(deskLnk);
      const arpRemoved = readUninstallRegistry() === null;
      record(
        'Silent uninstall removed binaries, shortcuts & ARP entry',
        binsRemoved && shortcutsRemoved && arpRemoved,
        `binsRemoved=${binsRemoved}, shortcutsRemoved=${shortcutsRemoved}, arpRemoved=${arpRemoved}`
      );
    }

    const stateFile = path.join(appDataDir, 'workspace', 'db', 'studio-state.json');
    const qaProjDir = path.join(appDataDir, 'workspace', 'projects', qaProjectId);
    record(
      'User projects & data preserved after uninstall',
      fs.existsSync(stateFile) && fs.existsSync(qaProjDir),
      stateFile
    );

    const report = {
      ok: true,
      startedAt,
      finishedAt: new Date().toISOString(),
      installerPath: INSTALLER_PATH,
      totalChecks: results.length,
      passedChecks: results.filter(r => r.ok).length,
      failedChecks: results.filter(r => !r.ok).length,
      results
    };
    if (CLEAN_LOCAL) {
      report.mode = 'clean-local';
      report.installerSha256 = sha256File(INSTALLER_PATH);
    }
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\nALL ${report.passedChecks}/${report.totalChecks} DESKTOP VERIFICATION CHECKS PASSED!`);
    console.log(`Report saved to: ${REPORT_PATH}\n`);
  } catch (err) {
    const report = {
      ok: false,
      startedAt,
      finishedAt: new Date().toISOString(),
      error: err.message,
      totalChecks: results.length,
      passedChecks: results.filter(r => r.ok).length,
      failedChecks: results.filter(r => !r.ok).length,
      results
    };
    try {
      fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
    } catch {}
    console.error(`\n[verify-desktop-installer] FAILED: ${err.message}`);
    if (backendProc && backendProc.logs && backendProc.logs.length > 0) {
      console.error('--- Installed Backend Logs Tail ---');
      console.error(backendProc.logs.join('').slice(-4000));
    }
    process.exitCode = 1;
  } finally {
    if (backendProc && backendProc.child && backendProc.child.exitCode === null) {
      await shutdownBackendGracefully(activePort, backendProc.child);
    }
    if (!KEEP_TEMP) {
      await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
    } else {
      console.log(`[verify-desktop-installer] Preserved temp root (--keep-temp): ${tempRoot}`);
    }
  }
}

main().catch(error => {
  console.error('[verify-desktop-installer]', error);
  process.exitCode = 1;
});
