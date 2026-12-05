'use strict';
// Ponte com o Windows: abrir e revelar arquivos, copiar, escolher pasta pelo diálogo nativo, log do backend. Erros do
// PowerShell passam por sanitizeNativeError antes de chegar à interface.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { storage, mediaService, renderService } = require('../core');
const { STORAGE_ROOT } = require('../core/lib/storage-paths');
const {
  getAppDataDir,
  getDesktopDirectories,
  getDesktopSettings,
  validateDirectory
} = require('../core/lib/desktop-settings');
const { whisperModelManager } = require('../core/speech/whisper-model-manager');

const FORBIDDEN_OPEN_EXT_RE = /\.(exe|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|msi|msp|msc|com|scr|hta|cpl|jar|lnk|reg|ps2)$/i;

function appendBackendLog(level, message, details = '') {
  try {
    const logDir = path.join(getAppDataDir(), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, 'backend.log');
    const ts = new Date().toISOString();
    const detailBlock = details ? `\n${String(details).trim()}\n` : '\n';
    fs.appendFileSync(
      logPath,
      `[${ts}] [${String(level || 'ERROR').toUpperCase()}] ${String(message || '').trim()}${detailBlock}`,
      'utf8'
    );
    return logPath;
  } catch {
    return null;
  }
}

function stripCliXmlAndNoise(rawText) {
  let text = String(rawText || '');
  if (!text.trim()) return '';
  text = text
    .replace(/#< CLIXML[\r\n]*/gi, '\n')
    .replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>/gi, match => {
      const snippets = [];
      const errRe = /<S\s+S="(?:Error|Warning)"[^>]*>([\s\S]*?)<\/S>/gi;
      let m;
      while ((m = errRe.exec(match)) !== null) snippets.push(m[1]);
      const strRe = /<ToString>([\s\S]*?)<\/ToString>/gi;
      while ((m = strRe.exec(match)) !== null) snippets.push(m[1]);
      return snippets.length ? `\n${snippets.join('\n')}\n` : '\n';
    })
    .replace(/<\/?[A-Za-z0-9:_-]+(?:\s+[^>]*)?>/g, ' ')
    .replace(/_x000D__x000A_|_x000A_|_x000D_/g, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

  const kept = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => {
      if (!l) return false;
      if (/^System\.Management\.Automation/i.test(l)) return false;
      if (/^No linha:\d+ caractere:\d+/i.test(l)) return false;
      if (/^At line:\d+ char:\d+/i.test(l)) return false;
      if (/^\+\s*~+$/.test(l)) return false;
      if (/^\+\s*CategoryInfo\s*:/i.test(l)) return false;
      if (/^\+\s*FullyQualifiedErrorId\s*:/i.test(l)) return false;
      if (/^Preparing modules for first use\.?$/i.test(l)) return false;
      if (/^at\s+.+\(\S+:\d+:\d+\)$/.test(l)) return false;
      return true;
    });
  return kept.join(' ').replace(/\s{2,}/g, ' ').trim();
}

function sanitizeNativeError(rawErr, fallbackMsg = 'Erro ao executar operação nativa do sistema.') {
  const raw = rawErr instanceof Error ? rawErr.message : String(rawErr || '');
  if (!raw.trim()) return fallbackMsg;
  if (/#<\s*CLIXML|<Objs\b|System\.Management\.Automation|PropertyAssignmentException/i.test(raw)) {
    if (/UseDescriptionForTitle|PropertyAssignmentException/i.test(raw)) {
      return 'Não foi possível abrir o seletor nativo devido a uma propriedade incompatível no diálogo do Windows.';
    }
    if (/Access is denied|UnauthorizedAccessException|Acesso negado/i.test(raw)) {
      return 'Acesso negado pelo sistema operacional ao acessar o recurso solicitado.';
    }
    if (/STA|ThreadStateException/i.test(raw)) {
      return 'Falha ao inicializar a janela nativa do sistema em modo gráfico.';
    }
    return fallbackMsg;
  }
  const stripped = stripCliXmlAndNoise(raw);
  if (!stripped || stripped.length > 280) {
    return fallbackMsg;
  }
  return stripped;
}

function buildSanitizedTechnicalDetails(rawErr) {
  const raw = rawErr instanceof Error ? rawErr.message : String(rawErr || '');
  if (!raw.trim()) return undefined;
  const cleaned = stripCliXmlAndNoise(raw).slice(0, 240);
  return cleaned || undefined;
}

function resolveNearestExistingDir(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || /^\\\\[^?]/.test(raw) || !path.isAbsolute(raw)) return '';
  let cur = path.resolve(raw);
  while (cur) {
    try {
      if (fs.existsSync(cur) && fs.statSync(cur).isDirectory()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

function resolveSafeOpenTarget(body = {}) {
  const dirs = getDesktopDirectories();
  const settings = getDesktopSettings();
  let reveal = Boolean(body.reveal);
  let candidate = null;

  if (body.kind) {
    const map = {
      logs: dirs.logsDir,
      workspace: STORAGE_ROOT,
      projects: settings.projectsDir || path.join(STORAGE_ROOT, 'projects'),
      assets: settings.assetsDir || path.join(STORAGE_ROOT, 'assets'),
      exports: settings.exportsDir || path.join(STORAGE_ROOT, 'exports'),
      models: whisperModelManager.getModelsDir(),
      cache: settings.cacheDir || dirs.cacheDir,
      config: dirs.configDir,
      appdata: dirs.appDataDir
    };
    candidate = map[String(body.kind).toLowerCase()];
    if (!candidate) {
      throw Object.assign(new Error(`Tipo de pasta desconhecido: ${body.kind}`), { statusCode: 400 });
    }
    try { fs.mkdirSync(candidate, { recursive: true }); } catch {}
    reveal = false;
  } else if (body.projectId && body.mediaName) {
    reveal = body.reveal !== false;
    try {
      candidate = mediaService.resolveMediaFile(body.projectId, body.mediaName);
    } catch {
      const paths = storage.projectPaths(body.projectId);
      candidate = paths.raw;
      reveal = false;
    }
  } else if (body.projectId) {
    const paths = storage.projectPaths(body.projectId);
    const subMap = {
      root: paths.base,
      base: paths.base,
      raw: paths.raw,
      proxies: paths.proxies,
      thumbs: paths.thumbs || path.join(paths.proxies, 'thumbs'),
      exports: paths.exports,
      snapshots: paths.snapshots,
      compositions: paths.compositions,
      timeline: paths.timeline,
      analysis: paths.analysis,
      temp: paths.temp
    };
    const subKey = body.subDir ? String(body.subDir).toLowerCase() : '';
    candidate = (subKey && subMap[subKey]) || paths.base;
    reveal = false;
  } else if (body.jobId) {
    reveal = body.reveal !== false;
    const job = renderService.getJob(body.jobId);
    if (!job) {
      throw Object.assign(new Error(`Job não encontrado: ${body.jobId}`), { statusCode: 404 });
    }
    const paths = storage.projectPaths(job.projectId);
    const candidates = [
      job.outputPath,
      job.outputName ? path.join(paths.exports, job.outputName) : null,
      job.outputName ? path.join(paths.legacyOutputs, job.outputName) : null,
      job.outputName && settings.exportsDir ? path.join(settings.exportsDir, job.outputName) : null,
      paths.exports
    ].filter(Boolean);
    candidate = candidates.find(p => fs.existsSync(p)) || paths.exports;
  } else if (body.targetPath) {
    const raw = String(body.targetPath).trim();
    if (!raw || /[\0\r\n]/.test(raw) || /^\\\\[^?]/.test(raw) || !path.isAbsolute(raw)) {
      throw Object.assign(new Error('Caminho local inválido ou não permitido'), { statusCode: 400 });
    }
    candidate = path.resolve(raw);
  } else {
    throw Object.assign(new Error('Informe targetPath, kind, jobId ou projectId/mediaName'), { statusCode: 400 });
  }

  let resolved = path.resolve(candidate);
  if (!fs.existsSync(resolved)) {
    const parent = path.dirname(resolved);
    if (!reveal && fs.existsSync(parent)) {
      resolved = parent;
    } else {
      throw Object.assign(new Error(`Caminho não encontrado: ${resolved}`), { statusCode: 404 });
    }
  }
  return { resolved, reveal };
}

function resolveDesktopMediaFile(body = {}, { allowAnyRegularFile = false } = {}) {
  const settings = getDesktopSettings();
  let candidate = null;

  if (body.jobId) {
    const job = renderService.getJob(body.jobId);
    if (!job) {
      throw Object.assign(new Error(`Job não encontrado: ${body.jobId}`), { statusCode: 404 });
    }
    const paths = storage.projectPaths(job.projectId);
    const candidates = [
      job.outputPath,
      job.outputName ? path.join(paths.exports, job.outputName) : null,
      job.outputName ? path.join(paths.legacyOutputs, job.outputName) : null,
      job.outputName && settings.exportsDir ? path.join(settings.exportsDir, job.outputName) : null
    ].filter(Boolean);
    candidate = candidates.find(p => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (!candidate) {
      throw Object.assign(new Error('Arquivo exportado para este job não foi encontrado no disco.'), {
        statusCode: 404,
        code: 'OUTPUT_FILE_NOT_FOUND'
      });
    }
  } else if (body.targetPath || body.sourcePath) {
    const raw = String(body.targetPath || body.sourcePath || '').trim();
    if (!raw || /[\0\r\n"]/.test(raw) || /^\\\\[^?]/.test(raw) || !path.isAbsolute(raw)) {
      throw Object.assign(new Error('Caminho de arquivo inválido ou não permitido.'), { statusCode: 400 });
    }
    candidate = path.resolve(raw);
  } else {
    throw Object.assign(new Error('Informe jobId ou targetPath para localizar o arquivo.'), { statusCode: 400 });
  }

  const resolved = path.resolve(candidate);
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`Arquivo não encontrado: ${resolved}`), {
      statusCode: 404,
      code: 'OUTPUT_FILE_NOT_FOUND'
    });
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw Object.assign(new Error('O caminho informado aponta para uma pasta, não para um arquivo.'), {
      statusCode: 400,
      code: 'NOT_A_FILE'
    });
  }
  if (!allowAnyRegularFile && FORBIDDEN_OPEN_EXT_RE.test(resolved)) {
    throw Object.assign(new Error('Não é permitido executar este tipo de arquivo diretamente.'), {
      statusCode: 403,
      code: 'FORBIDDEN_FILE_TYPE'
    });
  }
  return resolved;
}

function openFileInDefaultApp(resolved) {
  if (!resolved || /[\0\r\n"]/.test(resolved) || FORBIDDEN_OPEN_EXT_RE.test(resolved)) {
    throw Object.assign(new Error('Caminho de arquivo inválido para abertura.'), { statusCode: 400 });
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw Object.assign(new Error('O destino selecionado não é um arquivo válido.'), { statusCode: 400 });
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `start "" "${resolved}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true
    });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(opener, [resolved], { detached: true, stdio: 'ignore' });
  child.unref();
}

async function copyDesktopFile(body = {}) {
  const resolvedSource = resolveDesktopMediaFile(
    { jobId: body.jobId, targetPath: body.sourcePath },
    { allowAnyRegularFile: true }
  );
  const rawDest = String(body.destPath || '').trim();
  if (!rawDest || /[\0\r\n]/.test(rawDest) || /^\\\\[^?]/.test(rawDest) || !path.isAbsolute(rawDest)) {
    throw Object.assign(new Error('Caminho de destino inválido: informe um caminho absoluto completo.'), {
      statusCode: 400,
      code: 'INVALID_DEST_PATH'
    });
  }
  const resolvedDest = path.resolve(rawDest);
  if (path.normalize(resolvedDest).toLowerCase() === path.normalize(resolvedSource).toLowerCase()) {
    throw Object.assign(new Error('O destino informado é idêntico ao arquivo de origem.'), {
      statusCode: 400,
      code: 'SAME_SOURCE_AND_DEST'
    });
  }
  if (fs.existsSync(resolvedDest)) {
    if (fs.statSync(resolvedDest).isDirectory()) {
      throw Object.assign(new Error('O caminho de destino aponta para uma pasta. Informe o nome do arquivo.'), {
        statusCode: 400,
        code: 'DEST_IS_DIRECTORY'
      });
    }
    if (!body.overwrite) {
      throw Object.assign(new Error('Já existe um arquivo neste destino.'), {
        statusCode: 409,
        code: 'FILE_EXISTS',
        path: resolvedDest
      });
    }
  }
  validateDirectory(path.dirname(resolvedDest), { createIfMissing: true });
  await fsp.copyFile(resolvedSource, resolvedDest);
  const bytes = fs.statSync(resolvedDest).size;
  return { ok: true, path: resolvedDest, bytes };
}

function openPathInExplorer(resolved, reveal) {
  const stat = fs.statSync(resolved);
  const isFile = stat.isFile();
  if (process.platform === 'win32') {
    const args = reveal && isFile ? [`/select,${resolved}`] : [isFile ? path.dirname(resolved) : resolved];
    const child = spawn('explorer.exe', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const target = isFile && !reveal ? path.dirname(resolved) : resolved;
  const child = spawn(opener, [target], { detached: true, stdio: 'ignore' });
  child.unref();
}

function buildWinFormsFilterFromArray(filters) {
  if (!Array.isArray(filters) || !filters.length) return '';
  const parts = [];
  for (const item of filters) {
    if (!Array.isArray(item) || item.length < 2) continue;
    const label = String(item[0] || 'Arquivos').replace(/\|/g, ' ').trim();
    const exts = (Array.isArray(item[1]) ? item[1] : [item[1]])
      .map(e => String(e || '').replace(/^\*?\./, '').replace(/[^a-z0-9_-]/gi, ''))
      .filter(Boolean);
    if (!exts.length) continue;
    const pattern = exts.map(e => `*.${e}`).join(';');
    parts.push(`${label} (${pattern})|${pattern}`);
  }
  if (parts.length && !parts.some(p => p.includes('*.*'))) {
    parts.push('Todos os arquivos (*.*)|*.*');
  }
  return parts.join('|');
}

function pickPathNativeDialog(opts = {}) {
  const mode = ['file', 'folder', 'save'].includes(opts.mode) ? opts.mode : 'folder';
  const title = String(opts.title || (mode === 'folder' ? 'Selecionar pasta' : 'Selecionar arquivo')).slice(0, 120);
  const initialDir = resolveNearestExistingDir(opts.initialDir);
  const defaultFilter = mode === 'save'
    ? 'Vídeos MP4 (*.mp4)|*.mp4|Pacote Phanes (*.zip)|*.zip|Todos os arquivos (*.*)|*.*'
    : 'Todos os arquivos (*.*)|*.*';
  const derivedFilter = buildWinFormsFilterFromArray(opts.filters);
  const filter = String(opts.filter || derivedFilter || defaultFilter).slice(0, 320);
  const rawDefaultName = String(opts.defaultName || opts.defaultFileName || opts.fileName || '').trim();
  const defaultFileName = rawDefaultName
    ? path.basename(rawDefaultName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 140)
    : '';

  if (process.platform !== 'win32') {
    return Promise.resolve({ cancelled: true, path: null, unsupported: true });
  }

  const psQuote = v => "'" + String(v).replace(/'/g, "''") + "'";
  let dialogBlock = '';
  if (mode === 'folder') {
    dialogBlock = `
      $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
      $dlg.Description = ${psQuote(title)}
      $dlg.ShowNewFolderButton = $true
      ${initialDir ? `$dlg.SelectedPath = ${psQuote(initialDir)}` : ''}
      try {
        if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
          Write-Output $dlg.SelectedPath
        }
      } finally {
        $dlg.Dispose()
      }
    `;
  } else if (mode === 'save') {
    const extMatch = /\.([a-z0-9]{2,8})$/i.exec(defaultFileName) || /\*\.([a-z0-9]{2,8})\b/i.exec(filter);
    const defaultExt = extMatch ? extMatch[1].toLowerCase() : '';
    dialogBlock = `
      $dlg = New-Object System.Windows.Forms.SaveFileDialog
      $dlg.Title = ${psQuote(title)}
      $dlg.Filter = ${psQuote(filter)}
      $dlg.OverwritePrompt = $true
      $dlg.AddExtension = $true
      ${defaultExt ? `$dlg.DefaultExt = ${psQuote(defaultExt)}` : ''}
      ${initialDir ? `$dlg.InitialDirectory = ${psQuote(initialDir)}` : ''}
      ${defaultFileName ? `$dlg.FileName = ${psQuote(defaultFileName)}` : ''}
      try {
        if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
          Write-Output $dlg.FileName
        }
      } finally {
        $dlg.Dispose()
      }
    `;
  } else {
    dialogBlock = `
      $dlg = New-Object System.Windows.Forms.OpenFileDialog
      $dlg.Title = ${psQuote(title)}
      $dlg.Filter = ${psQuote(filter)}
      ${initialDir ? `$dlg.InitialDirectory = ${psQuote(initialDir)}` : ''}
      ${defaultFileName ? `$dlg.FileName = ${psQuote(defaultFileName)}` : ''}
      try {
        if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
          Write-Output $dlg.FileName
        }
      } finally {
        $dlg.Dispose()
      }
    `;
  }

  const psScript = `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.WindowState = 'Minimized'
    $owner.StartPosition = 'Manual'
    $owner.Location = New-Object System.Drawing.Point(-32000, -32000)
    $owner.Size = New-Object System.Drawing.Size(1, 1)
    try {
      ${dialogBlock}
    } finally {
      $owner.Dispose()
    }
  `;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const proc = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-STA', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    proc.on('error', err => {
      appendBackendLog('ERROR', 'Falha ao iniciar PowerShell para pickPathNativeDialog', err?.stack || err?.message || String(err));
      reject(
        Object.assign(
          new Error(sanitizeNativeError(err, 'Não foi possível iniciar o seletor de pastas/arquivos do Windows.')),
          {
            statusCode: 500,
            code: 'NATIVE_DIALOG_ERROR',
            technicalDetails: buildSanitizedTechnicalDetails(err)
          }
        )
      );
    });
    proc.on('close', code => {
      const picked = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || null;
      if (code !== 0 && !picked) {
        const rawErr = stderr.trim() || `Diálogo de seleção falhou (código ${code})`;
        appendBackendLog('ERROR', `pickPathNativeDialog retornou código ${code}`, rawErr);
        return reject(
          Object.assign(
            new Error(sanitizeNativeError(rawErr, 'Não foi possível abrir o seletor nativo do Windows.')),
            {
              statusCode: 500,
              code: 'NATIVE_DIALOG_ERROR',
              technicalDetails: buildSanitizedTechnicalDetails(rawErr)
            }
          )
        );
      }
      resolve({ cancelled: !picked, path: picked });
    });
  });
}

module.exports = {
  appendBackendLog,
  sanitizeNativeError,
  resolveSafeOpenTarget,
  resolveDesktopMediaFile,
  openFileInDefaultApp,
  copyDesktopFile,
  openPathInExplorer,
  pickPathNativeDialog
};
