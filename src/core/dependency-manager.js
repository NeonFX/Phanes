'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  getRepoRoot,
  getInstallDir,
  getRuntimeDir,
  getAppDataDir,
  resolveNodeBinary,
  resolveFfmpegBinary,
  resolveFfprobeBinary,
  resolvePythonBinary,
  resolveMcpLauncherBinary,
  inspectFfmpegBinary,
  inspectPythonBinary,
  discoverBlender,
  discoverObsStudio,
  detectWebView2,
  invalidateToolCache,
  getToolCapabilities
} = require('../integrations/tool-locator');
const {
  STORAGE_ROOT,
  DB_DIR,
  getDesktopDirectories,
  getDesktopSettings
} = require('./storage');
const { whisperModelManager } = require('./whisper-model-manager');
const { migrationService } = require('./migration-service');

const VALID_STATUSES = new Set([
  'available_compatible',
  'available_incompatible',
  'not_installed',
  'requires_download',
  'downloading',
  'installed_pending_verification',
  'failed',
  'optional_disabled'
]);

const REQUIRED_FFMPEG_FILTERS = ['drawtext', 'subtitles', 'loudnorm', 'atempo', 'alimiter', 'ebur128'];

function parseSemverParts(versionText) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(versionText || ''));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0) };
}

async function computeFileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return new Promise(resolve => {
    try {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', chunk => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

async function dirSizeBytesAsync(dirPath, depth = 0) {
  if (!dirPath || depth > 12 || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  let entries = [];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) {
        const st = await fsp.stat(full);
        total += st.size;
      } else if (entry.isDirectory()) {
        total += await dirSizeBytesAsync(full, depth + 1);
      }
    } catch {}
  }
  return total;
}

function getDiskFreeBytes(targetPath) {
  let probe = path.resolve(targetPath);
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(probe);
      return Number(st.bavail) * Number(st.bsize);
    }
  } catch {}
  return null;
}

function testCanvasCompositor() {
  try {
    const canvasModPath = require.resolve('@napi-rs/canvas');
    const pkgPath = path.resolve(path.dirname(canvasModPath), '..', 'package.json');
    let pkgVersion = null;
    try {
      pkgVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || null;
    } catch {}
    const { createCanvas } = require('@napi-rs/canvas');
    const c = createCanvas(32, 32);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#eeb879';
    ctx.fillRect(0, 0, 32, 32);
    const png = c.toBuffer('image/png');
    const isPng =
      Buffer.isBuffer(png) &&
      png.length > 50 &&
      png[0] === 0x89 &&
      png[1] === 0x50 &&
      png[2] === 0x4e &&
      png[3] === 0x47;
    return {
      ok: isPng,
      version: pkgVersion,
      resolvedPath: canvasModPath,
      bytes: png?.length || 0,
      error: isPng ? null : 'Buffer PNG gerado inválido'
    };
  } catch (err) {
    return {
      ok: false,
      version: null,
      resolvedPath: null,
      bytes: 0,
      error: err.message
    };
  }
}

class DependencyManager {
  constructor() {
    this.shaCache = new Map();
    this.lastManifest = null;
    this.lastCheckedAt = null;
  }

  async _getCachedSha(filePath, computeIfMissing = true) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const st = fs.statSync(filePath);
      const cacheKey = `${filePath}:${st.size}:${st.mtimeMs}`;
      if (this.shaCache.has(cacheKey)) return this.shaCache.get(cacheKey);
      if (!computeIfMissing) return null;
      const digest = await computeFileSha256(filePath);
      if (digest) this.shaCache.set(cacheKey, digest);
      return digest;
    } catch {
      return null;
    }
  }

  _normalizeEntry(entry) {
    if (!VALID_STATUSES.has(entry.status)) {
      entry.status = 'failed';
    }
    return entry;
  }

  async _checkComponent(id, { quick = false, caps = null } = {}) {
    const now = new Date().toISOString();
    const runtimeDir = getRuntimeDir();
    const installDir = getInstallDir();
    const repoRoot = getRepoRoot();
    const appDataDir = getAppDataDir();
    const capabilities = caps || getToolCapabilities(false);

    switch (id) {
      case 'node_runtime': {
        const res = resolveNodeBinary();
        const ver = parseSemverParts(res.version || process.version);
        const compat = Boolean(res.path && ver && ver.major >= 22);
        const sha256 = await this._getCachedSha(res.path, !quick);
        return this._normalizeEntry({
          id: 'node_runtime',
          name: 'Node.js Runtime',
          requiredVersion: '>=22.0.0',
          detectedVersion: res.version || null,
          architecture: res.arch || process.arch,
          expectedPath: res.expectedPath,
          resolvedPath: res.path,
          sourceTier: res.sourceTier,
          sha256,
          status: !res.path ? 'not_installed' : compat ? 'available_compatible' : 'available_incompatible',
          lastVerifiedAt: now,
          functionalCheckPassed: compat,
          details: !res.path
            ? 'Node.js não localizado'
            : compat
              ? `Node ${res.version} (${res.arch}) operacional via ${res.sourceTier}`
              : `Versão ${res.version} abaixo do mínimo >=22.0.0`,
          fallback: 'Requer Node.js 22+ empacotado ou instalado no sistema.',
          optional: false
        });
      }

      case 'canvas_compositor': {
        const test = testCanvasCompositor();
        const expectedPath = path.join(repoRoot, 'node_modules', '@napi-rs', 'canvas');
        const tier = runtimeDir ? 'bundled' : 'system_discovered';
        return this._normalizeEntry({
          id: 'canvas_compositor',
          name: 'Compositor Nativo (@napi-rs/canvas)',
          requiredVersion: '>=1.0.0',
          detectedVersion: test.version,
          architecture: process.arch,
          expectedPath,
          resolvedPath: test.resolvedPath,
          sourceTier: test.resolvedPath ? tier : 'none',
          sha256: null,
          status: test.ok ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: test.ok,
          details: test.ok
            ? `Teste de rasterização PNG 32x32 em memória aprovado (${test.bytes} bytes)`
            : `Falha no teste @napi-rs/canvas: ${test.error}`,
          fallback: 'Sem @napi-rs/canvas, o compositor 2D nativo falha e apenas filtros FFmpeg básicos operam.',
          optional: false
        });
      }

      case 'ffmpeg': {
        const ffRes = resolveFfmpegBinary();
        const ffInfo = capabilities.ffmpeg?.path
          ? capabilities.ffmpeg
          : (ffRes.path ? inspectFfmpegBinary(ffRes.path, ffRes.sourceTier) : null);

        const resolvedPath = ffInfo?.path || ffInfo?.ffmpegPath || ffRes.path || null;
        const sourceTier = ffInfo?.sourceTier || ffRes.sourceTier || 'none';
        const sha256 = await this._getCachedSha(resolvedPath, !quick);

        if (!resolvedPath || !ffInfo) {
          return this._normalizeEntry({
            id: 'ffmpeg',
            name: 'FFmpeg (Motor de Vídeo e Áudio)',
            requiredVersion: '>=6.0',
            detectedVersion: null,
            architecture: process.arch,
            expectedPath: ffRes.expectedPath,
            resolvedPath: null,
            sourceTier: 'none',
            sha256: null,
            status: 'not_installed',
            lastVerifiedAt: now,
            functionalCheckPassed: false,
            details: 'FFmpeg não encontrado em nenhuma camada de resolução',
            fallback: 'Sem fallback completo para codificação de vídeo.',
            optional: false
          });
        }

        const missingFilters = REQUIRED_FFMPEG_FILTERS.filter(f => !ffInfo.filters?.[f]);
        const hasLibx264 = Boolean(ffInfo.encoders?.libx264);
        const nvencFunctional = Boolean(ffInfo.encoders?.h264_nvenc_functional);
        const compatible = (hasLibx264 || nvencFunctional) && missingFilters.length === 0;
        const verParsed = parseSemverParts(ffInfo.version);
        const verLabel = verParsed ? `${verParsed.major}.${verParsed.minor}.${verParsed.patch}` : ffInfo.version;

        const encoderSummary = nvencFunctional
          ? 'h264_nvenc (GPU funcional) + libx264'
          : hasLibx264
            ? 'libx264 (CPU fallback — NVENC indisponível)'
            : 'sem encoder H.264';

        return this._normalizeEntry({
          id: 'ffmpeg',
          name: 'FFmpeg (Motor de Vídeo e Áudio)',
          requiredVersion: '>=6.0',
          detectedVersion: verLabel || ffInfo.version || null,
          architecture: process.arch,
          expectedPath: ffRes.expectedPath,
          resolvedPath,
          sourceTier,
          sha256,
          status: compatible ? 'available_compatible' : 'available_incompatible',
          lastVerifiedAt: now,
          functionalCheckPassed: compatible,
          details: compatible
            ? `Encoder ativo: ${encoderSummary}; filtros essenciais OK (${REQUIRED_FFMPEG_FILTERS.join(', ')})`
            : `Incompatível: encoder=${encoderSummary}; filtros ausentes=${missingFilters.join(', ') || 'nenhum'}`,
          fallback: 'Fallback automático de h264_nvenc (GPU) para libx264 (CPU) quando NVENC não é suportado.',
          optional: false,
          metadata: {
            fullVersion: ffInfo.version,
            preferredVideoEncoder: ffInfo.preferredVideoEncoder,
            encoders: ffInfo.encoders,
            filters: ffInfo.filters
          }
        });
      }

      case 'ffprobe': {
        const ffPath = capabilities.ffmpeg?.path || resolveFfmpegBinary().path;
        const probeRes = resolveFfprobeBinary(ffPath);
        const resolvedPath = capabilities.ffprobe?.path || probeRes.path;
        const sourceTier = capabilities.ffprobe?.sourceTier || probeRes.sourceTier || 'none';
        let version = capabilities.ffprobe?.version || null;
        let works = false;
        if (resolvedPath && fs.existsSync(resolvedPath)) {
          const r = spawnSync(resolvedPath, ['-version'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
          works = r.status === 0;
          if (works && !version) version = (r.stdout || '').split(/\r?\n/)[0] || null;
        }
        const verParsed = parseSemverParts(version);
        const sha256 = await this._getCachedSha(resolvedPath, !quick);
        return this._normalizeEntry({
          id: 'ffprobe',
          name: 'FFprobe (Inspeção de Mídia)',
          requiredVersion: '>=6.0',
          detectedVersion: verParsed ? `${verParsed.major}.${verParsed.minor}.${verParsed.patch}` : version,
          architecture: process.arch,
          expectedPath: probeRes.expectedPath,
          resolvedPath,
          sourceTier: resolvedPath ? sourceTier : 'none',
          sha256,
          status: !resolvedPath ? 'not_installed' : works ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: works,
          details: works ? 'FFprobe operacional para metadados de vídeo/áudio' : 'FFprobe ausente ou falhou ao executar -version',
          fallback: 'Metadados básicos estimados por extensão quando FFprobe está ausente.',
          optional: false
        });
      }

      case 'python_runtime': {
        const pyRes = resolvePythonBinary();
        const pyInfo = capabilities.python?.path === pyRes.path && capabilities.python?.version
          ? capabilities.python
          : inspectPythonBinary(pyRes);
        const sha256 = await this._getCachedSha(pyInfo.path, !quick);
        const ver = parseSemverParts(pyInfo.version);
        const compat = Boolean(pyInfo.available && ver && (ver.major > 3 || (ver.major === 3 && ver.minor >= 10)));
        return this._normalizeEntry({
          id: 'python_runtime',
          name: 'Python Runtime (IA Local)',
          requiredVersion: '>=3.10',
          detectedVersion: pyInfo.version,
          architecture: process.arch,
          expectedPath: pyRes.expectedPath,
          resolvedPath: pyInfo.path,
          sourceTier: pyInfo.path ? pyInfo.sourceTier : 'none',
          sha256,
          status: !pyInfo.available ? 'not_installed' : compat ? 'available_compatible' : 'available_incompatible',
          lastVerifiedAt: now,
          functionalCheckPassed: compat,
          details: !pyInfo.available
            ? 'Python não localizado'
            : compat
              ? `Python ${pyInfo.version} pronto via ${pyInfo.sourceTier}`
              : `Python ${pyInfo.version} incompatível (requer >=3.10)`,
          fallback: 'Sem Python, transcrição local Faster-Whisper fica indisponível; importação de .srt continua ativa.',
          optional: false
        });
      }

      case 'faster_whisper': {
        const pyRes = resolvePythonBinary();
        const pyInfo = capabilities.python?.path === pyRes.path && capabilities.python?.version
          ? capabilities.python
          : inspectPythonBinary(pyRes);
        const scriptPath = path.join(repoRoot, 'transcribe_json.py');

        if (!pyInfo.available) {
          return this._normalizeEntry({
            id: 'faster_whisper',
            name: 'Faster-Whisper & CTranslate2',
            requiredVersion: '>=1.0.0',
            detectedVersion: null,
            architecture: process.arch,
            expectedPath: scriptPath,
            resolvedPath: null,
            sourceTier: 'none',
            sha256: null,
            status: 'not_installed',
            lastVerifiedAt: now,
            functionalCheckPassed: false,
            details: 'Python runtime indisponível para executar Faster-Whisper',
            fallback: 'Importação manual de arquivos .srt disponível.',
            optional: false
          });
        }

        const ok = Boolean(pyInfo.fasterWhisper && pyInfo.ctranslate2 && (pyInfo.cudaRuntimeReady || pyInfo.cpuFallbackReady));
        const deviceNote = pyInfo.cudaRuntimeReady
          ? `CUDA pronto (${pyInfo.cudaDeviceCount} GPU)`
          : `CPU int8 fallback (${pyInfo.cudaDetail || 'sem CUDA DLL'})`;

        return this._normalizeEntry({
          id: 'faster_whisper',
          name: 'Faster-Whisper & CTranslate2',
          requiredVersion: '>=1.0.0',
          detectedVersion: pyInfo.fasterWhisperVersion
            ? `fw ${pyInfo.fasterWhisperVersion} / ct2 ${pyInfo.ctranslate2Version || '?'}`
            : null,
          architecture: process.arch,
          expectedPath: scriptPath,
          resolvedPath: ok ? pyInfo.path : null,
          sourceTier: ok ? pyInfo.sourceTier : 'none',
          sha256: null,
          status: ok ? 'available_compatible' : pyInfo.probeError ? 'failed' : 'not_installed',
          lastVerifiedAt: now,
          functionalCheckPassed: ok,
          details: ok
            ? `Importação faster_whisper + ctranslate2 OK; execução via ${deviceNote}`
            : `Faster-Whisper indisponível: ${pyInfo.probeError || 'módulo não instalado'}`,
          fallback: 'Modo CPU (int8) quando CUDA/cuBLAS não está presente; importação .srt sempre disponível.',
          optional: false,
          metadata: {
            cudaDeviceCount: pyInfo.cudaDeviceCount,
            cudaRuntimeReady: pyInfo.cudaRuntimeReady,
            recommendedDevice: pyInfo.recommendedDevice,
            recommendedComputeType: pyInfo.recommendedComputeType,
            vadAssetPresent: pyInfo.vadAssetPresent
          }
        });
      }

      case 'whisper_models': {
        const list = whisperModelManager.listModels();
        const downloading = list.models.find(m => m.status === 'downloading');
        const readyModels = list.models.filter(m => m.status === 'ready');
        const defaultEntry = list.models.find(m => m.id === list.defaultModel && m.status === 'ready') || readyModels[0] || null;
        const expectedPath = path.join(list.modelsDir, list.defaultModel || 'small');

        if (downloading) {
          return this._normalizeEntry({
            id: 'whisper_models',
            name: 'Modelos Whisper Locais',
            requiredVersion: '>=1 modelo (small recomendado)',
            detectedVersion: `${downloading.id} (${downloading.downloadProgress.percent}%)`,
            architecture: process.arch,
            expectedPath,
            resolvedPath: null,
            sourceTier: 'managed',
            sha256: null,
            status: 'downloading',
            lastVerifiedAt: now,
            functionalCheckPassed: false,
            details: `Baixando modelo ${downloading.id}: ${downloading.downloadProgress.percent}%`,
            fallback: 'Aguarde o download concluir ou importe legendas .srt.',
            optional: false
          });
        }

        if (defaultEntry) {
          const tier =
            defaultEntry.sourceType === 'bundled'
              ? 'bundled'
              : defaultEntry.sourceType === 'huggingface_cache'
                ? 'system_discovered'
                : 'managed';
          return this._normalizeEntry({
            id: 'whisper_models',
            name: 'Modelos Whisper Locais',
            requiredVersion: '>=1 modelo (small recomendado)',
            detectedVersion: readyModels.map(m => m.id).join(', '),
            architecture: process.arch,
            expectedPath,
            resolvedPath: defaultEntry.path,
            sourceTier: tier,
            sha256: null,
            status: 'available_compatible',
            lastVerifiedAt: now,
            functionalCheckPassed: true,
            details: `${readyModels.length} modelo(s) pronto(s); padrão "${list.defaultModel}" (${defaultEntry.sourceType})`,
            fallback: 'Reutiliza modelos do cache HuggingFace ou baixa sob demanda para AppData.',
            optional: false
          });
        }

        return this._normalizeEntry({
          id: 'whisper_models',
          name: 'Modelos Whisper Locais',
          requiredVersion: '>=1 modelo (small recomendado)',
          detectedVersion: null,
          architecture: process.arch,
          expectedPath,
          resolvedPath: null,
          sourceTier: 'none',
          sha256: null,
          status: 'requires_download',
          lastVerifiedAt: now,
          functionalCheckPassed: false,
          details: 'Nenhum modelo Whisper CTranslate2 local encontrado; baixe "small" (~484 MB) em Modelos Whisper.',
          fallback: 'Importação manual de arquivos .srt disponível sem download.',
          optional: false
        });
      }

      case 'mcp_server': {
        const launcher = resolveMcpLauncherBinary();
        const stdioScript = launcher.stdioScriptPath;
        const { TOOL_DEFINITIONS } = require('../mcp/tools');
        const toolCount = Array.isArray(TOOL_DEFINITIONS) ? TOOL_DEFINITIONS.length : 0;
        const hasExe = Boolean(launcher.path);
        const hasStdioJs = fs.existsSync(stdioScript);
        const sha256 = hasExe ? await this._getCachedSha(launcher.path, !quick) : null;
        const ok = toolCount > 0 && (hasExe || hasStdioJs);

        return this._normalizeEntry({
          id: 'mcp_server',
          name: 'Servidor MCP (HTTP + stdio)',
          requiredVersion: '1.0.0',
          detectedVersion: `v1.0.0 (${toolCount} ferramentas)`,
          architecture: process.arch,
          expectedPath: launcher.expectedPath,
          resolvedPath: hasExe ? launcher.path : stdioScript,
          sourceTier: hasExe ? launcher.sourceTier : (runtimeDir ? 'bundled' : 'fallback'),
          sha256,
          status: ok ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: ok,
          details: hasExe
            ? `Streamable HTTP (/mcp) + launcher nativo creative-studio-mcp.exe (${toolCount} ferramentas)`
            : `Streamable HTTP (/mcp) + stdio Node ativo (${toolCount} ferramentas); launcher .exe nativo não compilado neste ambiente`,
          fallback: 'Transporte Node stdio (node src/mcp/stdio.js) e HTTP /mcp sempre ativos.',
          optional: false
        });
      }

      case 'storage_engine': {
        const dirs = getDesktopDirectories();
        const settings = getDesktopSettings();
        const projectsDir = settings.projectsDir || path.join(STORAGE_ROOT, 'projects');
        let writable = false;
        let errMsg = null;
        try {
          fs.mkdirSync(STORAGE_ROOT, { recursive: true });
          fs.mkdirSync(DB_DIR, { recursive: true });
          fs.mkdirSync(projectsDir, { recursive: true });
          const probeFile = path.join(STORAGE_ROOT, `.write-probe-${process.pid}.tmp`);
          fs.writeFileSync(probeFile, 'ok', 'utf8');
          fs.unlinkSync(probeFile);
          writable = true;
        } catch (err) {
          errMsg = err.message;
        }
        const freeBytes = getDiskFreeBytes(STORAGE_ROOT);
        const receipt = migrationService.readReceipt(STORAGE_ROOT);
        const freeGb = freeBytes !== null ? (freeBytes / (1024 * 1024 * 1024)).toFixed(1) : '?';

        return this._normalizeEntry({
          id: 'storage_engine',
          name: 'Armazenamento & Workspace',
          requiredVersion: 'schema v2',
          detectedVersion: 'schema v2',
          architecture: process.arch,
          expectedPath: dirs.workspaceDir,
          resolvedPath: STORAGE_ROOT,
          sourceTier: STORAGE_ROOT.toLowerCase().startsWith(appDataDir.toLowerCase()) ? 'managed' : 'external_configured',
          sha256: null,
          status: writable ? 'available_compatible' : 'failed',
          lastVerifiedAt: now,
          functionalCheckPassed: writable,
          details: writable
            ? `Workspace gravável (${freeGb} GB livres)${receipt ? '; migração desktop verificada' : ''}`
            : `Workspace sem permissão de escrita: ${errMsg}`,
          fallback: 'Armazenamento local em JSON + arquivos de projeto isolados.',
          optional: false
        });
      }

      case 'webview2': {
        const wv = capabilities.webview2 || detectWebView2();
        return this._normalizeEntry({
          id: 'webview2',
          name: 'Microsoft Edge WebView2 Runtime',
          requiredVersion: '>=100.0',
          detectedVersion: wv.version || null,
          architecture: process.arch,
          expectedPath: 'HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
          resolvedPath: wv.registryKey || null,
          sourceTier: wv.available ? 'system_discovered' : 'none',
          sha256: null,
          status: wv.available ? 'available_compatible' : 'not_installed',
          lastVerifiedAt: now,
          functionalCheckPassed: Boolean(wv.available),
          details: wv.available
            ? `WebView2 Runtime ${wv.version} detectado no Registro do Windows`
            : 'WebView2 Runtime não detectado no Registro',
          fallback: 'O servidor HTTP local permite abrir a interface em qualquer navegador em http://127.0.0.1.',
          optional: false
        });
      }

      case 'obs_studio': {
        const obs = discoverObsStudio();
        const sha256 = obs.path ? await this._getCachedSha(obs.path, !quick) : null;
        return this._normalizeEntry({
          id: 'obs_studio',
          name: 'OBS Studio (Opcional)',
          requiredVersion: 'Opcional (obs-websocket v5)',
          detectedVersion: obs.installed ? 'Instalado' : obs.configured ? 'WebSocket configurado' : null,
          architecture: process.arch,
          expectedPath: obs.expectedPath,
          resolvedPath: obs.path || (obs.configured ? obs.wsUrl : null),
          sourceTier: obs.available ? obs.sourceTier : 'none',
          sha256,
          status: obs.available ? 'available_compatible' : 'optional_disabled',
          lastVerifiedAt: now,
          functionalCheckPassed: Boolean(obs.available),
          details: obs.installed
            ? `OBS Studio encontrado em ${obs.path} (${obs.wsUrl})`
            : obs.configured
              ? `OBS WebSocket configurado em ${obs.wsUrl}`
              : 'Integração opcional desativada (configure o caminho do OBS ou OBS_WS_URL se desejar)',
          fallback: 'Importação direta de arquivos MP4/MOV/MKV no editor funciona sem OBS.',
          optional: true
        });
      }

      case 'blender': {
        const bl = capabilities.blender?.path ? capabilities.blender : discoverBlender();
        let blVer = null;
        if (bl.path && !quick) {
          try {
            const r = spawnSync(bl.path, ['--version'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
            if (r.status === 0) blVer = (r.stdout || '').split(/\r?\n/)[0]?.trim() || null;
          } catch {}
        }
        const sha256 = bl.path ? await this._getCachedSha(bl.path, !quick) : null;
        return this._normalizeEntry({
          id: 'blender',
          name: 'Blender 3D (Opcional)',
          requiredVersion: 'Opcional (>=3.6)',
          detectedVersion: blVer || (bl.available ? 'Instalado' : null),
          architecture: process.arch,
          expectedPath: bl.expectedPath,
          resolvedPath: bl.path,
          sourceTier: bl.available ? bl.sourceTier : 'none',
          sha256,
          status: bl.available ? 'available_compatible' : 'optional_disabled',
          lastVerifiedAt: now,
          functionalCheckPassed: Boolean(bl.available),
          details: bl.available
            ? `Blender disponível em ${bl.path}`
            : 'Integração opcional desativada (motor 3D Three.js/HyperFrames interno continua disponível)',
          fallback: 'Motion graphics 2D/3D em Canvas/Three.js e FFmpeg operam normalmente sem Blender.',
          optional: true
        });
      }

      default:
        throw Object.assign(new Error(`Componente desconhecido: ${id}`), { statusCode: 404, code: 'UNKNOWN_COMPONENT' });
    }
  }

  _buildSummary(manifest) {
    let ready = 0;
    let warnings = 0;
    let failed = 0;
    for (const item of manifest) {
      if (item.status === 'available_compatible') {
        ready++;
      } else if (
        item.status === 'optional_disabled' ||
        item.status === 'requires_download' ||
        item.status === 'downloading' ||
        item.status === 'installed_pending_verification' ||
        item.status === 'available_incompatible'
      ) {
        warnings++;
      } else {
        if (item.optional) warnings++;
        else failed++;
      }
    }
    return {
      total: manifest.length,
      ready,
      warnings,
      failed
    };
  }

  async verifyAll({ quick = false } = {}) {
    if (quick) {
      // Refresh quickly if no cached manifest or older than 20s
      if (this.lastManifest && this.lastCheckedAt && Date.now() - Date.parse(this.lastCheckedAt) < 20000) {
        // Still update whisper_models live if downloading
        const updated = await Promise.all(
          this.lastManifest.map(m => (m.id === 'whisper_models' ? this._checkComponent('whisper_models', { quick: true }) : Promise.resolve(m)))
        );
        this.lastManifest = updated;
        return {
          ok: true,
          manifest: updated,
          summary: this._buildSummary(updated),
          lastCheckedAt: this.lastCheckedAt
        };
      }
    } else {
      invalidateToolCache();
    }

    const caps = getToolCapabilities(!quick);
    const ids = [
      'node_runtime',
      'canvas_compositor',
      'ffmpeg',
      'ffprobe',
      'python_runtime',
      'faster_whisper',
      'whisper_models',
      'mcp_server',
      'storage_engine',
      'webview2',
      'obs_studio',
      'blender'
    ];

    const manifest = [];
    for (const id of ids) {
      manifest.push(await this._checkComponent(id, { quick, caps }));
    }

    this.lastManifest = manifest;
    this.lastCheckedAt = new Date().toISOString();

    return {
      ok: true,
      manifest,
      summary: this._buildSummary(manifest),
      lastCheckedAt: this.lastCheckedAt
    };
  }

  async verifyComponent(id) {
    invalidateToolCache();
    const caps = getToolCapabilities(true);
    const component = await this._checkComponent(id, { quick: false, caps });
    if (!this.lastManifest) {
      await this.verifyAll({ quick: true });
    }
    const nextManifest = (this.lastManifest || []).map(m => (m.id === id ? component : m));
    this.lastManifest = nextManifest;
    this.lastCheckedAt = new Date().toISOString();
    return {
      ok: true,
      component,
      manifest: nextManifest,
      summary: this._buildSummary(nextManifest),
      lastCheckedAt: this.lastCheckedAt
    };
  }

  async runFullDiagnostics() {
    const verified = await this.verifyAll({ quick: false });
    const dirs = getDesktopDirectories();
    const settings = getDesktopSettings();
    const recommendations = [];

    for (const item of verified.manifest) {
      if (item.status === 'requires_download') {
        recommendations.push({
          componentId: item.id,
          severity: 'warning',
          message: 'Baixe o modelo Whisper "small" (~484 MB) para habilitar legendas e transcrição automática offline.'
        });
      } else if (item.status === 'not_installed' || item.status === 'failed' || item.status === 'available_incompatible') {
        recommendations.push({
          componentId: item.id,
          severity: item.optional ? 'info' : 'error',
          message: `${item.name}: ${item.details}`
        });
      }
    }

    const ffItem = verified.manifest.find(m => m.id === 'ffmpeg');
    if (ffItem && !ffItem.metadata?.encoders?.h264_nvenc_functional && ffItem.status === 'available_compatible') {
      recommendations.push({
        componentId: 'ffmpeg',
        severity: 'info',
        message: 'Codificação GPU NVENC indisponível nesta máquina; renderizações usarão libx264 (CPU) automaticamente.'
      });
    }

    const diagnostics = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      desktopMode: process.env.CREATIVE_STUDIO_DESKTOP === '1' || Boolean(getRuntimeDir()),
      installDir: getInstallDir(),
      runtimeDir: getRuntimeDir(),
      appDataDir: dirs.appDataDir,
      storageRoot: STORAGE_ROOT,
      diskFreeBytes: getDiskFreeBytes(STORAGE_ROOT),
      whisperDefaultModel: settings.whisperDefaultModel || 'small',
      migrationReceipt: migrationService.readReceipt(STORAGE_ROOT),
      recommendations
    };

    return {
      ok: true,
      diagnostics,
      manifest: verified.manifest,
      summary: verified.summary,
      lastCheckedAt: verified.lastCheckedAt
    };
  }

  async repairComponent(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw Object.assign(new Error('componentId é obrigatório'), { statusCode: 400, code: 'INVALID_COMPONENT' });
    }

    let actionTaken = 'reverify';
    let message = 'Componente revalidado.';

    if (cleanId === 'storage_engine') {
      const dirs = getDesktopDirectories();
      const settings = getDesktopSettings();
      for (const d of [
        dirs.appDataDir,
        dirs.configDir,
        dirs.workspaceDir,
        dirs.modelsDir,
        dirs.toolsDir,
        dirs.cacheDir,
        dirs.logsDir,
        settings.projectsDir,
        settings.assetsDir,
        settings.exportsDir
      ]) {
        if (d) fs.mkdirSync(d, { recursive: true });
      }
      actionTaken = 'recreated_directories';
      message = 'Diretórios de AppData e Workspace recriados e validados.';
    } else if (cleanId === 'whisper_models') {
      const modelsDir = whisperModelManager.getModelsDir();
      fs.mkdirSync(modelsDir, { recursive: true });
      const list = whisperModelManager.listModels();
      const hasReady = list.models.some(m => m.status === 'ready');
      if (!hasReady) {
        const defaultId = list.defaultModel || 'small';
        whisperModelManager.startDownload(defaultId);
        actionTaken = 'started_model_download';
        message = `Download do modelo padrão "${defaultId}" iniciado.`;
      } else {
        actionTaken = 'rescanned_models';
        message = 'Cache de modelos Whisper reescaneado com sucesso.';
      }
    } else {
      invalidateToolCache();
      actionTaken = 'rediscovered_toolchain';
      message = `Busca em todas as camadas (empacotado/AppData/configurado/sistema) reexecutada para ${cleanId}.`;
    }

    const res = await this.verifyComponent(cleanId);
    return {
      ok: true,
      repaired: res.component.status === 'available_compatible' || res.component.status === 'downloading',
      actionTaken,
      message,
      ...res
    };
  }

  async getStorageUsage() {
    const dirs = getDesktopDirectories();
    const settings = getDesktopSettings();
    const projectsDir = settings.projectsDir || path.join(STORAGE_ROOT, 'projects');
    const assetsDir = settings.assetsDir || path.join(STORAGE_ROOT, 'assets');
    const exportsDir = settings.exportsDir || path.join(STORAGE_ROOT, 'exports');
    const cacheDir = settings.cacheDir || dirs.cacheDir;
    const modelsDir = whisperModelManager.getModelsDir();
    const logsDir = dirs.logsDir;

    const [workspaceBytes, projectsBytes, cacheBytes, modelsBytes, logsBytes] = await Promise.all([
      dirSizeBytesAsync(STORAGE_ROOT),
      dirSizeBytesAsync(projectsDir),
      dirSizeBytesAsync(cacheDir),
      dirSizeBytesAsync(modelsDir),
      dirSizeBytesAsync(logsDir)
    ]);

    let extraProjects = 0;
    if (path.resolve(projectsDir).toLowerCase().startsWith(path.resolve(STORAGE_ROOT).toLowerCase()) === false) {
      extraProjects = projectsBytes;
    }

    const totalBytes = workspaceBytes + extraProjects + cacheBytes + modelsBytes + logsBytes;
    const diskFreeBytes = getDiskFreeBytes(STORAGE_ROOT);

    return {
      ok: true,
      paths: {
        appDataDir: dirs.appDataDir,
        configDir: dirs.configDir,
        toolsDir: dirs.toolsDir,
        storageRoot: STORAGE_ROOT,
        projectsDir,
        assetsDir,
        exportsDir,
        cacheDir,
        logsDir,
        modelsDir
      },
      usage: {
        totalBytes,
        workspaceBytes,
        projectsBytes,
        cacheBytes,
        modelsBytes,
        logsBytes,
        diskFreeBytes
      }
    };
  }

  async clearCache() {
    const dirs = getDesktopDirectories();
    const settings = getDesktopSettings();
    const cacheDir = settings.cacheDir || dirs.cacheDir;
    const projectsDir = settings.projectsDir || path.join(STORAGE_ROOT, 'projects');

    let bytesFreed = 0;
    let filesRemoved = 0;

    const removeEntry = async fullPath => {
      try {
        const st = await fsp.stat(fullPath);
        const size = st.isDirectory() ? await dirSizeBytesAsync(fullPath) : st.size;
        await fsp.rm(fullPath, { recursive: true, force: true });
        bytesFreed += size;
        filesRemoved++;
      } catch {}
    };

    if (fs.existsSync(cacheDir)) {
      let entries = [];
      try { entries = await fsp.readdir(cacheDir); } catch {}
      for (const name of entries) {
        await removeEntry(path.join(cacheDir, name));
      }
    }

    if (fs.existsSync(projectsDir)) {
      let projDirs = [];
      try { projDirs = await fsp.readdir(projectsDir, { withFileTypes: true }); } catch {}
      for (const d of projDirs) {
        if (!d.isDirectory()) continue;
        const projBase = path.join(projectsDir, d.name);
        const tempDir = path.join(projBase, 'temp');
        if (fs.existsSync(tempDir)) {
          let entries = [];
          try { entries = await fsp.readdir(tempDir); } catch {}
          for (const name of entries) {
            await removeEntry(path.join(tempDir, name));
          }
        }
        for (const sub of ['exports', 'outputs', 'proxies']) {
          const subDir = path.join(projBase, sub);
          if (!fs.existsSync(subDir)) continue;
          let entries = [];
          try { entries = await fsp.readdir(subDir); } catch {}
          for (const name of entries) {
            if (/\.(tmp|part|ppm|rgba)$/i.test(name)) {
              await removeEntry(path.join(subDir, name));
            }
          }
        }
      }
    }

    const storageAfter = await this.getStorageUsage();
    return {
      ok: true,
      bytesFreed,
      filesRemoved,
      usage: storageAfter.usage
    };
  }
}

const dependencyManager = new DependencyManager();

module.exports = {
  DependencyManager,
  dependencyManager,
  VALID_STATUSES
};
