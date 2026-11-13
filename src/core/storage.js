'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  getAppDataDir,
  getDesktopConfigDir,
  getDesktopSettingsPath,
  getRuntimeDir,
  invalidateToolCache
} = require('../integrations/tool-locator');
const { migrationService } = require('./migration-service');

const ROOT = path.resolve(__dirname, '..', '..');

function isSubPath(candidate, parent) {
  if (!candidate || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isDesktopMode() {
  return (
    process.env.CREATIVE_STUDIO_DESKTOP === '1' ||
    Boolean(process.env.CREATIVE_STUDIO_APPDATA_DIR) ||
    Boolean(getRuntimeDir())
  );
}

function resolveInitialStorageRoot() {
  const explicit = process.env.CREATIVE_STUDIO_STORAGE || process.env.DEEPCORE_STORAGE;
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  if (isDesktopMode()) {
    return path.join(getAppDataDir(), 'workspace');
  }
  return path.join(ROOT, 'workspace');
}

const STORAGE_ROOT = resolveInitialStorageRoot();
const DB_DIR = path.join(STORAGE_ROOT, 'db');
const BACKUPS_DIR = path.join(STORAGE_ROOT, 'backups');
const PROJECTS_DIR = path.join(STORAGE_ROOT, 'projects');
const STATE_FILE = path.join(DB_DIR, 'studio-state.json');
const LEGACY_JOBS_FILE = path.join(STORAGE_ROOT, 'jobs.json');

const SCHEMA_VERSION = 2;

function getRuntimeEndpointPath() {
  return path.join(getDesktopConfigDir(), 'runtime-endpoint.json');
}

function getDesktopDirectories() {
  const appDataDir = getAppDataDir();
  return {
    appDataDir,
    configDir: path.join(appDataDir, 'config'),
    workspaceDir: path.join(appDataDir, 'workspace'),
    modelsDir: path.join(appDataDir, 'models', 'whisper'),
    toolsDir: path.join(appDataDir, 'tools'),
    cacheDir: path.join(appDataDir, 'cache'),
    logsDir: path.join(appDataDir, 'logs')
  };
}

function defaultDesktopSettings() {
  const dirs = getDesktopDirectories();
  return {
    projectsDir: PROJECTS_DIR,
    assetsDir: path.join(STORAGE_ROOT, 'assets'),
    cacheDir: dirs.cacheDir,
    exportsDir: path.join(STORAGE_ROOT, 'exports'),
    whisperDefaultModel: 'small',
    obsPath: '',
    blenderPath: '',
    onboardingCompleted: false,
    windowBounds: null,
    externalToolPaths: {
      ffmpeg: '',
      ffprobe: '',
      python: '',
      node: '',
      obs: '',
      blender: ''
    }
  };
}

function getDesktopSettings() {
  const defaults = defaultDesktopSettings();
  const settingsPath = getDesktopSettingsPath();
  let raw = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') raw = parsed;
    }
  } catch {}

  const merged = {
    ...defaults,
    ...raw,
    externalToolPaths: {
      ...defaults.externalToolPaths,
      ...(raw.externalToolPaths && typeof raw.externalToolPaths === 'object' ? raw.externalToolPaths : {})
    }
  };
  if (!merged.obsPath && merged.externalToolPaths.obs) merged.obsPath = merged.externalToolPaths.obs;
  if (!merged.blenderPath && merged.externalToolPaths.blender) merged.blenderPath = merged.externalToolPaths.blender;
  return merged;
}

function isValidWindowsPathSyntax(raw) {
  if (process.platform !== 'win32') return true;
  if (/^\\\\[^?]/.test(raw)) return false;
  let rest = raw.replace(/^\\\\\?\\/, '');
  if (/^[A-Za-z]:/.test(rest)) {
    rest = rest.slice(2);
  }
  return !/[<>:"|?*]/.test(rest);
}

function validateDirectory(dirPath, { createIfMissing = false } = {}) {
  const raw = String(dirPath ?? '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || !isValidWindowsPathSyntax(raw)) {
    throw Object.assign(new Error('Caminho de pasta inválido.'), {
      statusCode: 400,
      code: 'INVALID_DIRECTORY_PATH'
    });
  }
  const resolved = path.resolve(raw);

  if (fs.existsSync(resolved)) {
    let st;
    try {
      st = fs.statSync(resolved);
    } catch (err) {
      const isPerm = ['EACCES', 'EPERM'].includes(err.code);
      throw Object.assign(new Error(`Não foi possível acessar a pasta: ${resolved}`), {
        statusCode: isPerm ? 403 : 400,
        code: 'DIR_ACCESS_ERROR'
      });
    }
    if (!st.isDirectory()) {
      throw Object.assign(new Error(`O caminho aponta para um arquivo, não para uma pasta: ${resolved}`), {
        statusCode: 400,
        code: 'NOT_A_DIRECTORY'
      });
    }
  } else {
    if (!createIfMissing) {
      throw Object.assign(new Error(`A pasta não existe: ${resolved}`), {
        statusCode: 400,
        code: 'DIR_NOT_FOUND'
      });
    }
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (err) {
      const isPerm = ['EACCES', 'EPERM', 'EROFS'].includes(err.code);
      throw Object.assign(
        new Error(
          isPerm
            ? `Sem permissão para criar a pasta: ${resolved}`
            : `Não foi possível criar a pasta (verifique a unidade e o caminho): ${resolved}`
        ),
        { statusCode: isPerm ? 403 : 400, code: isPerm ? 'DIR_NOT_WRITABLE' : 'DIR_CREATE_FAILED' }
      );
    }
  }

  const probeFile = path.join(
    resolved,
    `.cs-perm-check-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
  } catch (err) {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {}
    const isPerm = ['EACCES', 'EPERM', 'EROFS'].includes(err.code);
    throw Object.assign(new Error(`A pasta não possui permissão de gravação: ${resolved}`), {
      statusCode: isPerm ? 403 : 400,
      code: 'DIR_NOT_WRITABLE'
    });
  }

  let existingEntries = 0;
  try {
    existingEntries = fs.readdirSync(resolved).length;
  } catch {}

  return {
    ok: true,
    path: resolved,
    writable: true,
    exists: true,
    existingEntries
  };
}

function checkDirectoryWritable(dirPath) {
  const raw = String(dirPath ?? '').trim();
  if (!raw || /[\0\r\n]/.test(raw) || !isValidWindowsPathSyntax(raw)) {
    return { writable: false, resolved: null, error: 'Caminho de pasta inválido.' };
  }
  const resolved = path.resolve(raw);
  let probe = resolved;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!probe || !fs.existsSync(probe)) {
    return { writable: false, resolved, error: 'Unidade ou diretório pai não encontrado.' };
  }
  let st;
  try {
    st = fs.statSync(probe);
  } catch {
    return { writable: false, resolved, error: 'Não foi possível acessar o diretório de destino.' };
  }
  if (!st.isDirectory()) {
    return { writable: false, resolved, error: 'Um dos segmentos do caminho é um arquivo, não uma pasta.' };
  }
  const probeFile = path.join(
    probe,
    `.cs-perm-check-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  try {
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    return { writable: true, resolved, error: null };
  } catch {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {}
    return { writable: false, resolved, error: 'Sem permissão de gravação na pasta de destino.' };
  }
}

function normalizeMp4FileName(rawName, fallbackName = 'video-exportado') {
  const baseFallback = String(fallbackName || 'video-exportado').replace(/\.mp4$/i, '') || 'video-exportado';
  let base = path.basename(String(rawName || '').trim());
  base = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[\r\n]/g, '')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 140);
  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) {
    base = baseFallback;
  }
  if (!/\.mp4$/i.test(base)) {
    base = `${base}.mp4`;
  }
  return base;
}

function saveDesktopSettings(patch = {}) {
  if (!patch || typeof patch !== 'object') {
    throw Object.assign(new Error('Configurações inválidas'), { statusCode: 400 });
  }
  const settingsPath = getDesktopSettingsPath();
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  let existingRaw = {};
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') existingRaw = parsed;
    }
  } catch {}

  const defaults = defaultDesktopSettings();
  const next = {
    ...defaults,
    ...existingRaw,
    externalToolPaths: {
      ...defaults.externalToolPaths,
      ...(existingRaw.externalToolPaths && typeof existingRaw.externalToolPaths === 'object' ? existingRaw.externalToolPaths : {})
    }
  };

  const dirKeys = ['projectsDir', 'assetsDir', 'cacheDir', 'exportsDir'];
  for (const key of dirKeys) {
    if (patch[key] !== undefined) {
      const val = String(patch[key] ?? '').trim();
      const target = val || defaults[key];
      if (val && !path.isAbsolute(val)) {
        throw Object.assign(
          new Error(`Diretório inválido para "${key}": informe um caminho absoluto válido.`),
          { statusCode: 400, code: 'INVALID_SETTINGS_DIR', field: key }
        );
      }
      try {
        const checked = validateDirectory(target, { createIfMissing: true });
        next[key] = checked.path;
      } catch (err) {
        throw Object.assign(
          new Error(`Diretório inválido para "${key}": ${err.message}`),
          { statusCode: err.statusCode || 400, code: err.code || 'INVALID_SETTINGS_DIR', field: key }
        );
      }
    }
  }

  if (patch.whisperDefaultModel !== undefined) {
    next.whisperDefaultModel = String(patch.whisperDefaultModel || 'small').trim() || 'small';
  }
  if (patch.onboardingCompleted !== undefined) {
    next.onboardingCompleted = Boolean(patch.onboardingCompleted);
  }
  if (patch.windowBounds !== undefined) {
    next.windowBounds = patch.windowBounds;
  }
  if (patch.obsPath !== undefined) {
    next.obsPath = String(patch.obsPath || '').trim();
    next.externalToolPaths.obs = next.obsPath;
  }
  if (patch.blenderPath !== undefined) {
    next.blenderPath = String(patch.blenderPath || '').trim();
    next.externalToolPaths.blender = next.blenderPath;
  }
  if (patch.externalToolPaths && typeof patch.externalToolPaths === 'object') {
    for (const [k, v] of Object.entries(patch.externalToolPaths)) {
      next.externalToolPaths[k] = String(v || '').trim();
    }
    if (patch.externalToolPaths.obs !== undefined && patch.obsPath === undefined) {
      next.obsPath = next.externalToolPaths.obs;
    }
    if (patch.externalToolPaths.blender !== undefined && patch.blenderPath === undefined) {
      next.blenderPath = next.externalToolPaths.blender;
    }
  }

  next.updatedAt = new Date().toISOString();
  const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, settingsPath);
  invalidateToolCache();
  return getDesktopSettings();
}

function writeRuntimeEndpoint(info = {}) {
  const endpointPath = getRuntimeEndpointPath();
  fs.mkdirSync(path.dirname(endpointPath), { recursive: true });
  const payload = {
    ...info,
    pid: info.pid || process.pid,
    storageRoot: info.storageRoot || STORAGE_ROOT,
    appDataDir: info.appDataDir || getAppDataDir(),
    updatedAt: new Date().toISOString()
  };
  const tmp = `${endpointPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, endpointPath);
  return payload;
}

function readRuntimeEndpoint() {
  try {
    const file = getRuntimeEndpointPath();
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function uid(prefix = '') {
  return (prefix ? prefix + '-' : '') + crypto.randomBytes(6).toString('hex');
}

function safeId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^[\w.-]{1,90}$/.test(trimmed) && !trimmed.includes('..') ? trimmed : null;
}

function cleanFileName(name, fallback = 'arquivo') {
  const cleaned = String(name || fallback)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 110);
  return cleaned || fallback;
}

function defaultWorkspaces() {
  return [
    {
      id: 'ws-deepcore',
      name: 'DeepCore Studio (Roblox & Gaming)',
      slug: 'deepcore',
      category: 'gaming-cinematic',
      description: 'Produção de devlogs, boss fights e trailers cinematográficos com módulo especializado Roblox Studio.',
      brand: {
        primaryColor: '#eeb879',
        secondaryColor: '#d18b50',
        backgroundColor: '#10100f',
        fontFamily: 'Inter, Segoe UI, sans-serif',
        watermarkText: 'DEEP CORE'
      },
      styleGuide: {
        pacing: 'dynamic-high-retention',
        defaultAspectRatio: '16:9',
        defaultResolution: '1080p',
        defaultFps: 30,
        captionStyle: 'cinematic-gold',
        rules: [
          'Abrir nos primeiros 3 segundos com impacto visual ou promessa clara.',
          'Priorizar cenas reais de viewport 16:9 sem interface desnecessária.',
          'Usar elementos 2D/3D apenas quando reforçarem a compreensão ou tensão.'
        ]
      },
      specializedModules: ['roblox-deepcore', 'obs-capture'],
      createdAt: new Date().toISOString()
    },
    {
      id: 'ws-youtube-general',
      name: 'YouTube & Documentários',
      slug: 'youtube-docs',
      category: 'youtube-narrative',
      description: 'Vídeos longos de YouTube, ensaios visuais, documentários, tutoriais e conteúdo educacional.',
      brand: {
        primaryColor: '#79b8ee',
        secondaryColor: '#4a89dc',
        backgroundColor: '#0e1116',
        fontFamily: 'Inter, system-ui, sans-serif',
        watermarkText: 'CREATIVE STUDIO'
      },
      styleGuide: {
        pacing: 'narrative-balanced',
        defaultAspectRatio: '16:9',
        defaultResolution: '1080p',
        defaultFps: 30,
        captionStyle: 'clean-documentary',
        rules: [
          'Construir narrativa com gancho, contexto, desenvolvimento em capítulos e conclusão.',
          'Cobrir cortes de fala (jump cuts) com B-roll contextual ou zoom sutil (1.08x–1.15x).',
          'Aplicar ducking automático na trilha musical durante narração (-14 dB a -18 dB).'
        ]
      },
      specializedModules: ['obs-capture'],
      createdAt: new Date().toISOString()
    },
    {
      id: 'ws-shorts-reels',
      name: 'Shorts, Reels & Anúncios',
      slug: 'shorts-ads',
      category: 'short-form',
      description: 'Conteúdo vertical 9:16, cortes rápidos de alta retenção, anúncios de produto e teasers 1:1.',
      brand: {
        primaryColor: '#a8cba6',
        secondaryColor: '#eeb879',
        backgroundColor: '#111110',
        fontFamily: 'Inter, sans-serif',
        watermarkText: ''
      },
      styleGuide: {
        pacing: 'fast-vertical',
        defaultAspectRatio: '9:16',
        defaultResolution: '1080p',
        defaultFps: 30,
        captionStyle: 'karaoke-highlight',
        rules: [
          'Mudança visual ou de enquadramento a cada 2–4 segundos.',
          'Legendas centralizadas na zona segura vertical com destaque de palavras-chave.',
          'Remover todas as pausas acima de 0.35s.'
        ]
      },
      specializedModules: [],
      createdAt: new Date().toISOString()
    }
  ];
}

function defaultSeededProjects() {
  const today = new Date().toISOString().slice(0, 10);
  return [
    {
      id: 'proj-deepcore-boss',
      workspaceId: 'ws-deepcore',
      title: 'Criei um boss no Roblox usando IA',
      type: 'longo',
      format: '16:9',
      resolution: '1080p',
      fps: 30,
      topic: 'Boss fights & Game Design',
      hook: 'Uma IA consegue ajudar a construir e dirigir um boss que parece de jogo profissional?',
      stage: 'edicao',
      duration: '10:00',
      targetDurationSeconds: 600,
      scenes: [
        { id: 'sc-1', name: 'Gancho', time: '0:00–0:20', narrative: 'Mostrar o resultado final antes de revelar como foi feito.', visual: 'Gameplay de maior impacto / antes e depois', edit: 'Corte a cada 2–4s; título 2D curto.', done: true, clipId: '' },
        { id: 'sc-2', name: 'Promessa e contexto', time: '0:20–1:00', narrative: 'Qual problema foi resolvido e o que veremos até o fim.', visual: 'Studio + gameplay de contexto', edit: 'Lower-third com objetivo do projeto.', done: true, clipId: '' },
        { id: 'sc-3', name: 'Construção e mecânicas', time: '1:00–5:00', narrative: 'Demonstrar processo com decisões, falhas e solução.', visual: 'Captura da implementação e testes', edit: 'Zoom na ação e diagrama 3D da arquitetura.', done: false, clipId: '' },
        { id: 'sc-4', name: 'Clímax e Payoff', time: '5:00–10:00', narrative: 'Encontro completo com o boss e resultado final.', visual: 'Câmera cinematográfica + trilha épica', edit: 'Dar espaço ao áudio e efeitos de impacto.', done: false, clipId: '' }
      ],
      capture: { viewport: true, resolucao: true, fps: true, camera: true, hud: true, cenas: true, audio: true, revisar: false },
      editing: { corte: true, hook: true, legenda: false, grafico: false, som: false, payoff: false },
      editingNotes: 'Projeto conectado ao Creative Studio MCP.',
      thumbStatus: 'conceito',
      thumbConcept: 'BOSS COM IA?',
      thumbUrl: '',
      altTitle: 'Do Zero ao Boss Épico: Bastidores do DeepCore',
      expectedRetention: 52,
      publishDate: '',
      publishUrl: '',
      metrics: { views: 0, ctr: 0, retention: 0, avgView: '', likes: 0 },
      clipIds: ['cl1'],
      created: today,
      updatedAt: new Date().toISOString(),
      demo: true
    },
    {
      id: 'proj-deepcore-trailer',
      workspaceId: 'ws-deepcore',
      title: 'Deep Core — Magma Rift Trailer',
      type: 'trailer',
      format: '16:9',
      resolution: '1080p',
      fps: 30,
      topic: 'Magma Rift',
      hook: 'Uma mina que parece viva.',
      stage: 'gravacao',
      duration: '0:45',
      targetDurationSeconds: 45,
      scenes: [
        { id: 'sc-t1', name: 'Impacto inicial', time: '0:00–0:05', narrative: 'Abrir com a cena mais intrigante.', visual: 'Plano cinematográfico forte', edit: 'Hit sonoro sincronizado.', done: true, clipId: '' },
        { id: 'sc-t2', name: 'Escalada', time: '0:05–0:20', narrative: 'Cortes rápidos revelando mundo e mecânicas.', visual: 'Planos abertos + detalhes', edit: 'Aceleração controlada e micro-pausas.', done: false, clipId: '' },
        { id: 'sc-t3', name: 'Clímax', time: '0:20–0:35', narrative: 'Mostrar boss, risco ou transformação.', visual: 'Batalha / momento épico', edit: 'SFX, iluminação e impacto.', done: false, clipId: '' },
        { id: 'sc-t4', name: 'Assinatura', time: '0:35–0:45', narrative: 'Identidade visual e chamada final.', visual: 'Logo e frame final', edit: 'Composição 3D limpa e premium.', done: false, clipId: '' }
      ],
      capture: { viewport: true, resolucao: true },
      editing: {},
      editingNotes: '',
      thumbStatus: 'pendente',
      thumbConcept: 'MAGMA RIFT',
      thumbUrl: '',
      altTitle: 'Deep Core — Official Gameplay Teaser',
      expectedRetention: 68,
      publishDate: '',
      publishUrl: '',
      metrics: { views: 0, ctr: 0, retention: 0, avgView: '', likes: 0 },
      clipIds: [],
      created: today,
      updatedAt: new Date().toISOString(),
      demo: true
    },
    {
      id: 'proj-youtube-doc',
      workspaceId: 'ws-youtube-general',
      title: 'Como Sistemas de IA Realmente Editam Vídeos (Documentário Técnico)',
      type: 'longo',
      format: '16:9',
      resolution: '1080p',
      fps: 30,
      topic: 'Engenharia Audiovisual & MCP',
      hook: 'Por trás de um corte inteligente existem árvores de decisão, análise espectral e protocolos abertos.',
      stage: 'roteiro',
      duration: '12:00',
      targetDurationSeconds: 720,
      scenes: [
        { id: 'sc-d1', name: 'Abertura / Tese', time: '0:00–0:45', narrative: 'Contrastar edição manual exaustiva com automação estruturada.', visual: 'Comparativo lado a lado antes/depois', edit: 'Composição split-screen + gráfico de retenção.', done: true, clipId: '' },
        { id: 'sc-d2', name: 'Arquitetura MCP', time: '0:45–4:30', narrative: 'Explicar como agentes externos operam ferramentas de timeline.', visual: 'Animação 3D de nós e camadas da timeline', edit: 'Motion 3D Three.js + B-roll.', done: false, clipId: '' }
      ],
      capture: {},
      editing: {},
      editingNotes: '',
      thumbStatus: 'conceito',
      thumbConcept: 'O MOTOR POR TRÁS DO CORTE',
      thumbUrl: '',
      altTitle: 'Arquitetura de Edição Autônoma com MCP',
      expectedRetention: 55,
      publishDate: '',
      publishUrl: '',
      metrics: { views: 0, ctr: 0, retention: 0, avgView: '', likes: 0 },
      clipIds: [],
      created: today,
      updatedAt: new Date().toISOString(),
      demo: true
    }
  ];
}

function defaultLibrary() {
  return {
    clips: [
      { id: 'cl1', workspaceId: 'ws-deepcore', name: 'Revelação da Magma Rift', source: 'Deep Core — Magma Rift', duration: '0:07', notes: 'Abertura épica e B-roll do trailer', tags: 'mina,cinematográfico', demo: true },
      { id: 'cl2', workspaceId: 'ws-deepcore', name: 'Mineração — câmera antes/depois', source: 'Captura de gameplay', duration: '0:12', notes: 'Comparativo com corte no movimento', tags: 'short,antes/depois', demo: true },
      { id: 'cl3', workspaceId: 'ws-youtube-general', name: 'B-Roll — Timeline em ação', source: 'Captura de tela estúdio', duration: '0:09', notes: 'Plano de apoio para explicações técnicas', tags: 'b-roll,interface,tech', demo: true }
    ],
    assets: [
      { id: 'a1', workspaceId: 'ws-deepcore', name: 'Identidade Visual Deep Core', type: 'Identidade', reference: 'Paleta #eeb879 / #10100f + Monograma Hexagonal', tags: 'marca,vinheta', demo: true },
      { id: 'a2', workspaceId: 'ws-youtube-general', name: 'Lower Third Documentário Clean', type: '2D', reference: 'Template motion_create_composition: lower-third-minimal', tags: 'tipografia,overlay', demo: true },
      { id: 'a3', workspaceId: 'ws-youtube-general', name: 'Diagrama Arquitetura 3D', type: '3D', reference: 'Template motion_create_composition: system-architecture-3d', tags: '3d,arquitetura,explicativo', demo: true }
    ],
    prompts: [
      {
        id: 'p1',
        name: 'Fluxo MCP — Edição Narrativa Completa (YouTube 5–15 min)',
        phase: 'Edição',
        provider: 'MCP Universal',
        content: 'Conectado ao Creative Studio MCP, inspecione o projeto "{{titulo}}" (tema: {{tema}}, gancho: {{gancho}}, duração-alvo: {{duracao}}). 1) Chame media_list e media_analyze para mapear silêncios, cenas e transcrição. 2) Monte a narrativa na timeline usando timeline_apply_operations (cortando silêncios, organizando cenas, adicionando B-roll na faixa V2, transições suaves e legendas). 3) Crie elementos visuais 2D/3D onde agregarem clareza com motion_create_composition. 4) Configure trilha e ducking com audio_configure_ducking. 5) Dispare render_preview e execute qa_analyze_project para validar a montagem.',
        demo: true
      },
      {
        id: 'p2',
        name: 'Fluxo MCP — Trailer Cinematográfico (30–60s)',
        phase: 'Edição',
        provider: 'MCP Universal',
        content: 'Conectado ao Creative Studio MCP, produza um trailer cinematográfico para "{{titulo}}" ({{duracao}}). Analise as tomadas com media_detect_scenes e audio_detect_beats, sincronize os cortes com os picos da trilha musical, adicione títulos dramáticos e endcard via motion_create_composition, aplique fades e valide via qa_analyze_project.',
        demo: true
      },
      {
        id: 'p3',
        name: 'Fluxo MCP — Refinamento do Trecho Selecionado',
        phase: 'Revisão',
        provider: 'MCP Universal',
        content: 'Consulte project_get_editor_context para ler o trecho selecionado na timeline de "{{titulo}}". Remova pausas mortas, ajuste o zoom/enquadramento para destacar a ação, insira uma transição limpa ou animação 2D/3D explicativa e mantenha a sincronia audiovisual.',
        demo: true
      }
    ],
    styles: [
      { id: 'style-doc-clean', name: 'Clean Documentary', fontFamily: 'Inter', fontSize: 42, primaryColor: '#FFFFFF', accentColor: '#79b8ee', bgBoxOpacity: 0.65, position: 'bottom' },
      { id: 'style-cinematic-gold', name: 'Cinematic Gold', fontFamily: 'Georgia', fontSize: 48, primaryColor: '#f3f0e9', accentColor: '#eeb879', bgBoxOpacity: 0.45, position: 'bottom' },
      { id: 'style-karaoke-bold', name: 'High-Retention Highlight', fontFamily: 'Arial Black', fontSize: 54, primaryColor: '#FFFFFF', accentColor: '#ffcc00', bgBoxOpacity: 0.75, position: 'center-lower' }
    ]
  };
}

class StorageManager {
  constructor() {
    this.state = null;
    this.lastLoadedMtime = 0;
    this._stateMtimeMs = 0;
    this._stateSize = null;
    this._stateSha256 = null;
    this._inMemorySignature = null;
    this._lastDiskProjectIds = new Set();
    this._lastDiskProjectUpdatedAt = new Map();
    this._lastDiskWorkspaceIds = new Set();
    this._lastDiskJobIds = new Set();
    this._lastDiskJobUpdatedAt = new Map();
    this._startupJobsCleaned = false;
    this._needsStartupSave = false;
    this._initialized = false;
    this.lastMigrationResult = null;
    this.init();
  }

  init() {
    if (this._initialized) return this.state;
    this._initialized = true;

    const appDataDir = getAppDataDir();
    const desktopStorage = isDesktopMode() || isSubPath(STORAGE_ROOT, appDataDir);
    if (desktopStorage) {
      const dirs = getDesktopDirectories();
      for (const d of [dirs.appDataDir, dirs.configDir, dirs.workspaceDir, dirs.modelsDir, dirs.toolsDir, dirs.cacheDir, dirs.logsDir]) {
        try { fs.mkdirSync(d, { recursive: true }); } catch {}
      }
      const legacySource = process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE
        ? path.resolve(process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE)
        : path.join(ROOT, 'workspace');
      try {
        this.lastMigrationResult = migrationService.ensureMigrated({
          sourceWorkspace: legacySource,
          targetWorkspace: STORAGE_ROOT,
          appDataDir
        });
      } catch (err) {
        console.error('[Storage] Falha na migração automática para AppData:', err.message);
      }
      if (!fs.existsSync(getDesktopSettingsPath())) {
        try {
          saveDesktopSettings({});
        } catch {}
      }
    }

    this.ensureDirectories();
    return this.loadStateFromDisk(true);
  }

  getAppDataDir() {
    return getAppDataDir();
  }

  getDesktopSettings() {
    return getDesktopSettings();
  }

  saveDesktopSettings(patch) {
    return saveDesktopSettings(patch);
  }

  writeRuntimeEndpoint(info) {
    return writeRuntimeEndpoint(info);
  }

  getProjectsDir() {
    const explicitStorage = Boolean(process.env.CREATIVE_STUDIO_STORAGE || process.env.DEEPCORE_STORAGE);
    const isolatedAppData = Boolean(process.env.CREATIVE_STUDIO_APPDATA_DIR);
    if (explicitStorage && !isolatedAppData) {
      return PROJECTS_DIR;
    }
    const configured = getDesktopSettings().projectsDir;
    return configured || PROJECTS_DIR;
  }

  ensureDirectories() {
    for (const dir of [STORAGE_ROOT, DB_DIR, BACKUPS_DIR, PROJECTS_DIR, this.getProjectsDir()]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  projectPaths(projectId) {
    const id = safeId(projectId);
    if (!id) throw new Error(`ID de projeto inválido: ${projectId}`);
    const base = path.join(this.getProjectsDir(), id);
    const paths = {
      base,
      raw: path.join(base, 'raw'),
      legacyMedia: path.join(base, 'media'),
      proxies: path.join(base, 'proxies'),
      analysis: path.join(base, 'analysis'),
      timeline: path.join(base, 'timeline'),
      revisions: path.join(base, 'timeline', 'revisions'),
      compositions: path.join(base, 'compositions'),
      temp: path.join(base, 'temp'),
      exports: path.join(base, 'exports'),
      legacyOutputs: path.join(base, 'outputs')
    };
    for (const d of [paths.base, paths.raw, paths.proxies, paths.analysis, paths.timeline, paths.revisions, paths.compositions, paths.temp, paths.exports]) {
      fs.mkdirSync(d, { recursive: true });
    }
    return paths;
  }

  _computeSha256(input) {
    return crypto.createHash('sha256').update(input || '', 'utf8').digest('hex');
  }

  _captureDiskBaseline(rawText, stateObj, stat) {
    this._stateMtimeMs = stat ? Number(stat.mtimeMs) : 0;
    this.lastLoadedMtime = this._stateMtimeMs;
    this._stateSize = stat ? Number(stat.size) : null;
    this._stateSha256 = rawText !== null && rawText !== undefined ? this._computeSha256(rawText) : null;
    this._inMemorySignature = stateObj ? this._computeSha256(JSON.stringify(stateObj)) : null;
    this._lastDiskProjectIds = new Set((stateObj?.projects || []).map(p => p?.id).filter(Boolean));
    this._lastDiskProjectUpdatedAt = new Map(
      (stateObj?.projects || []).filter(p => p?.id).map(p => [p.id, p.updatedAt || ''])
    );
    this._lastDiskWorkspaceIds = new Set((stateObj?.workspaces || []).map(w => w?.id).filter(Boolean));
    this._lastDiskJobIds = new Set((stateObj?.jobs || []).map(j => j?.id).filter(Boolean));
    this._lastDiskJobUpdatedAt = new Map(
      (stateObj?.jobs || []).filter(j => j?.id).map(j => [j.id, j.updatedAt || ''])
    );
  }

  _hasExternalDiskChange() {
    try {
      if (!fs.existsSync(STATE_FILE)) return false;
      const stat = fs.statSync(STATE_FILE);
      if (!this._stateMtimeMs) return true;
      if (Number(stat.mtimeMs) !== this._stateMtimeMs) return true;
      if (this._stateSize !== null && Number(stat.size) !== this._stateSize) return true;
      if (this._stateSha256) {
        const currentSha = this._computeSha256(fs.readFileSync(STATE_FILE, 'utf8'));
        if (currentSha !== this._stateSha256) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  _mergeCollectionById(localItems = [], diskItems = [], baselineIds = new Set(), baselineUpdatedAt = new Map()) {
    const localList = Array.isArray(localItems) ? localItems : [];
    const diskList = Array.isArray(diskItems) ? diskItems : [];
    const localMap = new Map(localList.filter(x => x?.id).map(x => [x.id, x]));
    const diskMap = new Map(diskList.filter(x => x?.id).map(x => [x.id, x]));
    const merged = [];
    const seen = new Set();

    // Preserve records added externally by another process (e.g. stdio MCP)
    for (const d of diskList) {
      if (!d?.id || seen.has(d.id)) continue;
      if (!localMap.has(d.id) && !baselineIds.has(d.id)) {
        merged.push(d);
        seen.add(d.id);
      }
    }

    for (const l of localList) {
      if (!l?.id || seen.has(l.id)) continue;
      const d = diskMap.get(l.id);
      const wasBaseline = baselineIds.has(l.id);
      const localUpdated = l.updatedAt || '';
      const baseUpdated = baselineUpdatedAt.get(l.id) || '';

      if (!d && wasBaseline) {
        // Removed externally; retain only if modified locally after baseline
        if (localUpdated !== baseUpdated) {
          merged.push(l);
        }
      } else if (d) {
        const diskUpdated = d.updatedAt || '';
        const pickDisk = (localUpdated === baseUpdated && diskUpdated !== baseUpdated) || diskUpdated > localUpdated;
        merged.push(pickDisk ? d : l);
      } else {
        merged.push(l);
      }
      seen.add(l.id);
    }

    return merged;
  }

  _mergeWithDiskState(localState, diskState) {
    if (!diskState || typeof diskState !== 'object') return localState;
    if (!localState || typeof localState !== 'object') return diskState;

    const mergedWorkspaces = this._mergeCollectionById(
      localState.workspaces,
      diskState.workspaces,
      this._lastDiskWorkspaceIds,
      new Map()
    );
    const mergedProjects = this._mergeCollectionById(
      localState.projects,
      diskState.projects,
      this._lastDiskProjectIds,
      this._lastDiskProjectUpdatedAt
    );
    const mergedJobs = this._mergeCollectionById(
      localState.jobs,
      diskState.jobs,
      this._lastDiskJobIds,
      this._lastDiskJobUpdatedAt
    ).slice(0, 300);

    const mergedLibrary = { clips: [], assets: [], prompts: [], styles: [] };
    for (const key of ['clips', 'assets', 'prompts', 'styles']) {
      const localArr = Array.isArray(localState.library?.[key]) ? localState.library[key] : [];
      const diskArr = Array.isArray(diskState.library?.[key]) ? diskState.library[key] : [];
      const byId = new Map();
      for (const item of diskArr) {
        if (item?.id) byId.set(item.id, item);
      }
      for (const item of localArr) {
        if (item?.id) byId.set(item.id, item);
      }
      mergedLibrary[key] = Array.from(byId.values());
    }

    const auditById = new Map();
    for (const item of [...(diskState.auditLog || []), ...(localState.auditLog || [])]) {
      if (item?.id) auditById.set(item.id, item);
    }
    const mergedAuditLog = Array.from(auditById.values())
      .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
      .slice(0, 250);

    const approvalsById = new Map();
    for (const item of diskState.pendingApprovals || []) {
      if (item?.id) approvalsById.set(item.id, item);
    }
    for (const item of localState.pendingApprovals || []) {
      if (!item?.id) continue;
      const prev = approvalsById.get(item.id);
      const prevTs = prev ? (prev.resolvedAt || prev.createdAt || '') : '';
      const curTs = item.resolvedAt || item.createdAt || '';
      if (!prev || curTs >= prevTs) approvalsById.set(item.id, item);
    }

    const sessionsById = new Map();
    for (const s of [...(diskState.mcpSessions || []), ...(localState.mcpSessions || [])]) {
      if (s?.id) sessionsById.set(s.id, s);
    }

    const mergedEditorContexts = { ...(diskState.editorContexts || {}) };
    for (const [pid, ctx] of Object.entries(localState.editorContexts || {})) {
      const diskCtx = mergedEditorContexts[pid];
      if (!diskCtx || String(ctx?.updatedAt || '') >= String(diskCtx?.updatedAt || '')) {
        mergedEditorContexts[pid] = ctx;
      }
    }

    const diskNewer = String(diskState.updatedAt || '') > String(localState.updatedAt || '');
    const preferredProject = diskNewer ? diskState.activeProjectId : localState.activeProjectId;
    const activeProjectId = mergedProjects.some(p => p.id === preferredProject)
      ? preferredProject
      : (mergedProjects[0]?.id || null);
    const preferredWs = diskNewer ? diskState.activeWorkspaceId : localState.activeWorkspaceId;
    const activeWorkspaceId = mergedWorkspaces.some(w => w.id === preferredWs)
      ? preferredWs
      : (mergedWorkspaces[0]?.id || 'ws-deepcore');

    return {
      ...diskState,
      ...localState,
      activeWorkspaceId,
      activeProjectId,
      workspaces: mergedWorkspaces,
      projects: mergedProjects,
      library: mergedLibrary,
      jobs: mergedJobs,
      editorContexts: mergedEditorContexts,
      mcpSessions: Array.from(sessionsById.values()),
      auditLog: mergedAuditLog,
      pendingApprovals: Array.from(approvalsById.values())
    };
  }

  syncFromDiskIfNewer() {
    if (!fs.existsSync(STATE_FILE)) return false;
    if (!this.state || this._hasExternalDiskChange()) {
      this.loadStateFromDisk(true);
      return true;
    }
    return false;
  }

  flushOnShutdown() {
    if (!this.state) return null;
    if (!fs.existsSync(STATE_FILE)) {
      return this.saveStateSync();
    }
    const sigNow = this._computeSha256(JSON.stringify(this.state));
    const memoryModified = sigNow !== this._inMemorySignature;
    if (!memoryModified) {
      this.syncFromDiskIfNewer();
      return this.state;
    }
    return this.saveStateSync();
  }

  loadStateFromDisk(force = false) {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const stat = fs.statSync(STATE_FILE);
        if (!force && this.state && Number(stat.mtimeMs) === this._stateMtimeMs && Number(stat.size) === this._stateSize) {
          return this.state;
        }
        const rawText = fs.readFileSync(STATE_FILE, 'utf8');
        const raw = JSON.parse(rawText);
        this.state = this.migrateState(raw);
        this._captureDiskBaseline(rawText, this.state, stat);
        if (this._needsStartupSave) {
          this._needsStartupSave = false;
          this.saveStateSync();
        }
        return this.state;
      }
    } catch (err) {
      console.error('[Storage] Erro ao carregar studio-state.json, iniciando estado padrão:', err.message);
    }

    const initial = this.createInitialState();
    this._startupJobsCleaned = true;
    this.state = initial;
    this.saveStateSync();
    return this.state;
  }

  createInitialState() {
    let legacyJobs = [];
    if (fs.existsSync(LEGACY_JOBS_FILE)) {
      try {
        legacyJobs = JSON.parse(fs.readFileSync(LEGACY_JOBS_FILE, 'utf8'));
        if (!Array.isArray(legacyJobs)) legacyJobs = [];
      } catch {}
    }
    const now = new Date().toISOString();
    for (const j of legacyJobs) {
      if (['running', 'queued'].includes(j.status)) {
        j.status = 'interrupted';
        j.step = 'Interrompido pelo reinício do servidor';
        j.updatedAt = now;
      }
    }

    const workspaces = defaultWorkspaces();
    const projects = defaultSeededProjects();
    const library = defaultLibrary();

    return {
      schemaVersion: SCHEMA_VERSION,
      activeWorkspaceId: workspaces[0].id,
      activeProjectId: projects[0].id,
      workspaces,
      projects,
      library,
      jobs: legacyJobs.slice(0, 300),
      editorContexts: {},
      mcpSessions: [],
      auditLog: [],
      pendingApprovals: [],
      migrations: [
        { version: SCHEMA_VERSION, appliedAt: new Date().toISOString(), description: 'Estrutura MCP-First multi-workspace com isolamento por projeto' }
      ],
      updatedAt: new Date().toISOString()
    };
  }

  migrateState(raw) {
    if (!raw || typeof raw !== 'object') return this.createInitialState();
    if (!Array.isArray(raw.workspaces) || !raw.workspaces.length) raw.workspaces = defaultWorkspaces();
    if (!Array.isArray(raw.projects)) raw.projects = defaultSeededProjects();
    if (!raw.library || typeof raw.library !== 'object') raw.library = defaultLibrary();
    for (const key of ['clips', 'assets', 'prompts', 'styles']) {
      if (!Array.isArray(raw.library[key])) raw.library[key] = defaultLibrary()[key] || [];
    }
    if (!Array.isArray(raw.jobs)) raw.jobs = [];
    if (!this._startupJobsCleaned) {
      this._startupJobsCleaned = true;
      const now = new Date().toISOString();
      let cleaned = false;
      for (const j of raw.jobs) {
        if (j && ['running', 'queued'].includes(j.status)) {
          j.status = 'interrupted';
          j.step = 'Interrompido pelo reinício do servidor';
          j.updatedAt = now;
          cleaned = true;
        }
      }
      if (cleaned) this._needsStartupSave = true;
    }
    if (!raw.editorContexts || typeof raw.editorContexts !== 'object') raw.editorContexts = {};
    if (!Array.isArray(raw.auditLog)) raw.auditLog = [];
    if (!Array.isArray(raw.pendingApprovals)) raw.pendingApprovals = [];
    if (!raw.activeWorkspaceId) raw.activeWorkspaceId = raw.workspaces[0].id;
    if (!raw.activeProjectId && raw.projects.length) raw.activeProjectId = raw.projects[0].id;

    // Ensure every project has a workspaceId and required fields
    for (const p of raw.projects) {
      if (!p.workspaceId) p.workspaceId = 'ws-deepcore';
      if (!p.format) p.format = p.type === 'short' ? '9:16' : '16:9';
      if (!p.resolution) p.resolution = '1080p';
      if (!p.fps) p.fps = 30;
      if (!Array.isArray(p.scenes)) p.scenes = [];
      if (!p.capture) p.capture = {};
      if (!p.editing) p.editing = {};
      if (!p.metrics) p.metrics = { views: 0, ctr: 0, retention: 0, avgView: '', likes: 0 };
      if (!Array.isArray(p.clipIds)) p.clipIds = [];
    }

    raw.schemaVersion = SCHEMA_VERSION;
    return raw;
  }

  saveStateSync() {
    this.ensureDirectories();
    if (this.state && this._hasExternalDiskChange()) {
      try {
        const diskRaw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        const diskState = this.migrateState(diskRaw);
        this.state = this._mergeWithDiskState(this.state, diskState);
      } catch {}
    }
    this.state.updatedAt = new Date().toISOString();
    const tmpFile = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, STATE_FILE);
    try {
      const stat = fs.statSync(STATE_FILE);
      this._captureDiskBaseline(payload, this.state, stat);
    } catch {
      this._captureDiskBaseline(payload, this.state, null);
    }
    return this.state;
  }

  async saveState() {
    return this.saveStateSync();
  }

  getState() {
    return this.loadStateFromDisk(false);
  }

  recordAudit(entry) {
    const state = this.getState();
    const item = {
      id: uid('audit'),
      timestamp: new Date().toISOString(),
      client: entry.client || 'local',
      transport: entry.transport || 'internal',
      tool: entry.tool || 'unknown',
      projectId: entry.projectId || null,
      status: entry.status || 'ok',
      summary: entry.summary || '',
      revisionBefore: entry.revisionBefore || null,
      revisionAfter: entry.revisionAfter || null
    };
    state.auditLog.unshift(item);
    state.auditLog = state.auditLog.slice(0, 250);
    this.saveStateSync();
    return item;
  }

  importLegacyBrowserData(browserPayload, options = { merge: true }) {
    const state = this.getState();
    if (!browserPayload || typeof browserPayload !== 'object') {
      throw new Error('Payload de importação inválido');
    }

    // Create automatic backup before migration/import
    const backupFile = path.join(BACKUPS_DIR, `pre-import-${Date.now()}.json`);
    fs.writeFileSync(backupFile, JSON.stringify(state, null, 2), 'utf8');

    const incomingVideos = Array.isArray(browserPayload.videos) ? browserPayload.videos : [];
    const incomingClips = Array.isArray(browserPayload.clips) ? browserPayload.clips : [];
    const incomingAssets = Array.isArray(browserPayload.assets) ? browserPayload.assets : [];
    const incomingPrompts = Array.isArray(browserPayload.prompts) ? browserPayload.prompts : [];

    let importedProjects = 0;
    for (const v of incomingVideos) {
      if (!v || !v.id) continue;
      const existingIdx = state.projects.findIndex(p => p.id === v.id);
      const normalized = {
        ...v,
        id: safeId(v.id) || uid('proj'),
        workspaceId: v.workspaceId || 'ws-deepcore',
        format: v.format || (v.type === 'short' ? '9:16' : '16:9'),
        resolution: v.resolution || '1080p',
        fps: v.fps || 30,
        scenes: Array.isArray(v.scenes) ? v.scenes : [],
        capture: v.capture || {},
        editing: v.editing || {},
        metrics: v.metrics || { views: 0, ctr: 0, retention: 0, avgView: '', likes: 0 },
        clipIds: Array.isArray(v.clipIds) ? v.clipIds : [],
        updatedAt: new Date().toISOString()
      };
      if (existingIdx >= 0) {
        if (!options.preserveExisting) state.projects[existingIdx] = normalized;
      } else {
        state.projects.push(normalized);
        importedProjects++;
      }
    }

    const mergeList = (target, source) => {
      for (const item of source) {
        if (!item || !item.id) continue;
        if (!target.some(x => x.id === item.id)) target.push(item);
      }
    };

    mergeList(state.library.clips, incomingClips);
    mergeList(state.library.assets, incomingAssets);
    mergeList(state.library.prompts, incomingPrompts);

    this.saveStateSync();
    return {
      ok: true,
      importedProjects,
      totalProjects: state.projects.length,
      backupFile: path.basename(backupFile)
    };
  }

  listWorkspaces() {
    return this.getState().workspaces;
  }

  createWorkspace(input = {}) {
    const state = this.getState();
    const name = String(input.name || 'Novo Workspace').trim().slice(0, 100);
    if (!name) throw new Error('Nome do workspace é obrigatório');
    const ws = {
      id: safeId(input.id) || uid('ws'),
      name,
      slug: cleanFileName(name.toLowerCase()),
      category: String(input.category || 'general').slice(0, 50),
      description: String(input.description || '').slice(0, 400),
      brand: {
        primaryColor: input.brand?.primaryColor || '#eeb879',
        secondaryColor: input.brand?.secondaryColor || '#d18b50',
        backgroundColor: input.brand?.backgroundColor || '#10100f',
        fontFamily: input.brand?.fontFamily || 'Inter, sans-serif',
        watermarkText: input.brand?.watermarkText || ''
      },
      styleGuide: {
        pacing: input.styleGuide?.pacing || 'balanced',
        defaultAspectRatio: ['16:9', '9:16', '1:1'].includes(input.styleGuide?.defaultAspectRatio)
          ? input.styleGuide.defaultAspectRatio
          : '16:9',
        defaultResolution: input.styleGuide?.defaultResolution || '1080p',
        defaultFps: Number(input.styleGuide?.defaultFps) || 30,
        captionStyle: input.styleGuide?.captionStyle || 'clean-documentary',
        rules: Array.isArray(input.styleGuide?.rules) ? input.styleGuide.rules.slice(0, 10) : []
      },
      specializedModules: Array.isArray(input.specializedModules) ? input.specializedModules : [],
      createdAt: new Date().toISOString()
    };
    state.workspaces.push(ws);
    this.saveStateSync();
    return ws;
  }

  listProjects(filter = {}) {
    const state = this.getState();
    return state.projects.filter(p => {
      if (filter.workspaceId && p.workspaceId !== filter.workspaceId) return false;
      if (filter.stage && p.stage !== filter.stage) return false;
      if (filter.type && p.type !== filter.type) return false;
      if (filter.search) {
        const q = String(filter.search).toLowerCase();
        const text = `${p.title || ''} ${p.topic || ''} ${p.hook || ''}`.toLowerCase();
        if (!text.includes(q)) return false;
      }
      return true;
    });
  }

  getProject(projectId) {
    const id = safeId(projectId);
    if (!id) return null;
    const state = this.getState();
    return state.projects.find(p => p.id === id) || null;
  }

  createProject(input = {}) {
    const state = this.getState();
    const title = String(input.title || 'Nova Produção').trim().slice(0, 160);
    const type = ['longo', 'trailer', 'short', 'documentario', 'educacional', 'anuncio'].includes(input.type)
      ? input.type
      : 'longo';
    const workspaceId = safeId(input.workspaceId) || state.activeWorkspaceId || state.workspaces[0].id;
    const ws = state.workspaces.find(w => w.id === workspaceId) || state.workspaces[0];
    const format = ['16:9', '9:16', '1:1'].includes(input.format)
      ? input.format
      : (type === 'short' ? '9:16' : (ws?.styleGuide?.defaultAspectRatio || '16:9'));

    const project = {
      id: safeId(input.id) || uid('proj'),
      workspaceId: ws.id,
      title,
      type,
      format,
      resolution: input.resolution === '720p' ? '720p' : '1080p',
      fps: [24, 30, 60].includes(Number(input.fps)) ? Number(input.fps) : 30,
      topic: String(input.topic || '').slice(0, 120),
      hook: String(input.hook || '').slice(0, 500),
      stage: ['ideia', 'pesquisa', 'roteiro', 'gravacao', 'edicao', 'revisao', 'publicado'].includes(input.stage)
        ? input.stage
        : 'ideia',
      duration: String(input.duration || (type === 'trailer' || type === 'short' ? '0:45' : '10:00')),
      targetDurationSeconds: Number(input.targetDurationSeconds) || (type === 'trailer' || type === 'short' ? 45 : 600),
      scenes: Array.isArray(input.scenes) ? input.scenes : [],
      capture: input.capture || {},
      editing: input.editing || {},
      editingNotes: String(input.editingNotes || ''),
      thumbStatus: input.thumbStatus || 'pendente',
      thumbConcept: String(input.thumbConcept || ''),
      thumbUrl: String(input.thumbUrl || ''),
      altTitle: String(input.altTitle || ''),
      expectedRetention: Number(input.expectedRetention) || (type === 'longo' ? 48 : 65),
      publishDate: '',
      publishUrl: '',
      metrics: { views: 0, ctr: 0, retention: 0, avgView: '', likes: 0 },
      clipIds: [],
      created: new Date().toISOString().slice(0, 10),
      updatedAt: new Date().toISOString(),
      demo: false
    };

    state.projects.unshift(project);
    state.activeProjectId = project.id;
    this.projectPaths(project.id);
    this.saveStateSync();
    return project;
  }

  updateProject(projectId, patch = {}) {
    const state = this.getState();
    const project = state.projects.find(p => p.id === safeId(projectId));
    if (!project) {
      const err = new Error(`Projeto não encontrado: ${projectId}`);
      err.code = 'PROJECT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }

    const allowedScalar = [
      'title', 'type', 'format', 'resolution', 'fps', 'topic', 'hook', 'stage',
      'duration', 'targetDurationSeconds', 'editingNotes', 'notes', 'archived',
      'thumbStatus', 'thumbConcept', 'thumbUrl', 'altTitle', 'expectedRetention',
      'publishDate', 'publishUrl', 'workspaceId'
    ];
    for (const key of allowedScalar) {
      if (patch[key] !== undefined) project[key] = patch[key];
    }
    if (patch.title !== undefined) {
      const trimmed = String(patch.title).trim().slice(0, 160);
      if (!trimmed) {
        const err = new Error('Título do projeto é obrigatório');
        err.code = 'INVALID_PROJECT';
        err.statusCode = 400;
        throw err;
      }
      project.title = trimmed;
    }
    if (patch.archived !== undefined) project.archived = Boolean(patch.archived);
    if (patch.notes !== undefined && patch.editingNotes === undefined) project.editingNotes = String(patch.notes);
    if (patch.editingNotes !== undefined && patch.notes === undefined) project.notes = String(patch.editingNotes);
    if (Array.isArray(patch.scenes)) project.scenes = patch.scenes;
    if (patch.capture && typeof patch.capture === 'object') project.capture = { ...project.capture, ...patch.capture };
    if (patch.editing && typeof patch.editing === 'object') project.editing = { ...project.editing, ...patch.editing };
    if (patch.metrics && typeof patch.metrics === 'object') project.metrics = { ...project.metrics, ...patch.metrics };
    if (Array.isArray(patch.clipIds)) project.clipIds = patch.clipIds;

    project.demo = false;
    project.updatedAt = new Date().toISOString();
    this.saveStateSync();
    return project;
  }

  deleteProject(projectId) {
    const state = this.getState();
    const id = safeId(projectId);
    const idx = state.projects.findIndex(p => p.id === id);
    if (idx === -1) {
      const err = new Error(`Projeto não encontrado: ${projectId}`);
      err.code = 'PROJECT_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    const [removed] = state.projects.splice(idx, 1);
    this.saveStateSync();
    return removed;
  }

  getEditorContext(projectId) {
    const state = this.getState();
    const id = safeId(projectId) || state.activeProjectId || state.projects[0]?.id;
    if (!id) return null;
    const ctx = state.editorContexts[id] || {
      projectId: id,
      playheadTime: 0,
      selectedRange: null,
      selectedClipIds: [],
      selectedTrackId: null,
      activeAspectRatio: this.getProject(id)?.format || '16:9',
      updatedAt: new Date().toISOString(),
      updatedBy: 'default'
    };
    return ctx;
  }

  setEditorContext(projectId, patch = {}) {
    const state = this.getState();
    const id = safeId(projectId) || state.activeProjectId;
    if (!id) throw new Error('projectId é obrigatório para definir o contexto do editor');
    const prev = this.getEditorContext(id) || { projectId: id };
    const next = {
      ...prev,
      projectId: id,
      playheadTime: patch.playheadTime !== undefined ? Math.max(0, Number(patch.playheadTime) || 0) : prev.playheadTime,
      selectedRange: patch.selectedRange !== undefined ? patch.selectedRange : prev.selectedRange,
      selectedClipIds: Array.isArray(patch.selectedClipIds) ? patch.selectedClipIds : (prev.selectedClipIds || []),
      selectedTrackId: patch.selectedTrackId !== undefined ? patch.selectedTrackId : prev.selectedTrackId,
      activeAspectRatio: patch.activeAspectRatio || prev.activeAspectRatio || '16:9',
      notes: patch.notes !== undefined ? String(patch.notes).slice(0, 500) : (prev.notes || ''),
      updatedAt: new Date().toISOString(),
      updatedBy: patch.updatedBy || 'web-ui'
    };
    state.editorContexts[id] = next;
    state.activeProjectId = id;
    this.saveStateSync();
    return next;
  }

  createApprovalRequest(req) {
    const state = this.getState();
    const item = {
      id: uid('approval'),
      projectId: req.projectId || null,
      actionType: req.actionType || 'publish',
      title: req.title || 'Aprovação explícita necessária',
      details: req.details || {},
      status: 'pending',
      requestedBy: req.requestedBy || 'mcp-client',
      createdAt: new Date().toISOString(),
      resolvedAt: null
    };
    state.pendingApprovals.unshift(item);
    this.saveStateSync();
    return item;
  }

  resolveApprovalRequest(approvalId, decision = 'approved') {
    const state = this.getState();
    const item = state.pendingApprovals.find(a => a.id === approvalId);
    if (!item) throw new Error('Solicitação de aprovação não encontrada');
    item.status = decision === 'approved' ? 'approved' : 'rejected';
    item.resolvedAt = new Date().toISOString();
    this.saveStateSync();
    return item;
  }
}

const storage = new StorageManager();

module.exports = {
  storage,
  StorageManager,
  STORAGE_ROOT,
  DB_DIR,
  PROJECTS_DIR,
  BACKUPS_DIR,
  uid,
  safeId,
  cleanFileName,
  isDesktopMode,
  getAppDataDir,
  getDesktopConfigDir,
  getDesktopSettingsPath,
  getRuntimeEndpointPath,
  getDesktopDirectories,
  getDesktopSettings,
  saveDesktopSettings,
  validateDirectory,
  checkDirectoryWritable,
  normalizeMp4FileName,
  writeRuntimeEndpoint,
  readRuntimeEndpoint
};
