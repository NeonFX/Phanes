'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const STORAGE_ROOT = path.resolve(process.env.CREATIVE_STUDIO_STORAGE || process.env.DEEPCORE_STORAGE || path.join(ROOT, 'workspace'));
const DB_DIR = path.join(STORAGE_ROOT, 'db');
const BACKUPS_DIR = path.join(STORAGE_ROOT, 'backups');
const PROJECTS_DIR = path.join(STORAGE_ROOT, 'projects');
const STATE_FILE = path.join(DB_DIR, 'studio-state.json');
const LEGACY_JOBS_FILE = path.join(STORAGE_ROOT, 'jobs.json');

const SCHEMA_VERSION = 2;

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
    this.ensureDirectories();
    this.state = null;
    this.lastLoadedMtime = 0;
    this._startupJobsCleaned = false;
    this._needsStartupSave = false;
    this.loadStateFromDisk(true);
  }

  ensureDirectories() {
    for (const dir of [STORAGE_ROOT, DB_DIR, BACKUPS_DIR, PROJECTS_DIR]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  projectPaths(projectId) {
    const id = safeId(projectId);
    if (!id) throw new Error(`ID de projeto inválido: ${projectId}`);
    const base = path.join(PROJECTS_DIR, id);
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

  loadStateFromDisk(force = false) {
    try {
      if (fs.existsSync(STATE_FILE)) {
        const stat = fs.statSync(STATE_FILE);
        if (!force && this.state && stat.mtimeMs <= this.lastLoadedMtime) {
          return this.state;
        }
        const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        this.state = this.migrateState(raw);
        this.lastLoadedMtime = stat.mtimeMs;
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
    this.state.updatedAt = new Date().toISOString();
    const tmpFile = `${STATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(this.state, null, 2);
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, STATE_FILE);
    try {
      this.lastLoadedMtime = fs.statSync(STATE_FILE).mtimeMs;
    } catch {}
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
  cleanFileName
};
