'use strict';

const { getToolCapabilities, storage, MOTION_TEMPLATES } = require('../core');

function getStudioCapabilities(forceRefresh = false) {
  const tools = getToolCapabilities(forceRefresh);
  const state = storage.getState();

  return {
    product: 'Phanes MCP-First',
    voiceStudio: { provider: 'Qwen3-TTS · Chatterbox Multilingual pt-BR', providers: Object.keys(require('../core/voice/tts-model-manager').PROVIDERS), optional: true, tools: ['voice_models', 'voice_library', 'voice_narration'], models: require('../core/voice/tts-model-manager').status(), supportsScriptWithoutRecording: true },
    creativeEngine: require('../core/creative/creative-engine').creativeEngine.capabilities(),
    organizer: { tools: ['kanban_board', 'script_documents'], board: 'Quadro kanban do usuário (colunas e cartões com prazo, ligados a projetos e roteiros) e agenda por período', scripts: 'Roteiros de texto do usuário em pastas, com tempo estimado de fala, histórico e corte pelo roteiro (takes/rough-cut)', liveInInterface: true },
    finishing: {
      audioTreatment: { tool: 'audio_treatment', cleanup: 'ruído (perfil medido), zumbido 50/60 Hz, estalos, saturação, fundo entre frases — arquivo derivado alinhado ao original, igual no preview e na exportação', voice: 'graves, abafado, compressão, sibilância, presença, brilho — predefinições ou derivado pela medida', liveInInterface: 'Inspetor → Tratamento (A/B com o original)' },
      textEditing: { tool: 'transcript_edit', get: 'palavras no tempo da timeline, parágrafos, junções e hesitações marcadas', delete: 'por índices, intervalos ou trecho citado — corta vídeo, voz, legendas, trilha e marcadores juntos, borda ajustada à pausa', fillers: 'tira hesitações (recommended|high)', liveInInterface: 'Aba Transcrição: selecione palavras e aperte Delete' },
      thumbnails: { tool: 'thumbnail_studio', frames: 'quadros medidos (nitidez, exposição, cor, rostos, pausa da fala) com folha de contato', propose: '2–3 candidatas 1280×720 com o kit do projeto: lado a lado, quadro cheio, plano fechado ou recorte com contorno', choice: 'a pessoa escolhe no diálogo Publicar → Miniatura → Criar' },
      highlightClips: { tool: 'highlight_clips', read: 'transcrição inteira em páginas, com resumo de cada página obrigatório antes de montar', check: 'coesão de cada corte (começo e fim em frase, gancho, desfecho, pausas, repetição, duração por plataforma)', build: 'sequência no mesmo projeto com os cortes um seguido do outro, legendas, pausas encurtadas e Auto-Reframe; cada corte é uma faixa nomeada que acompanha as edições', export: 'um arquivo por corte na fila, com .txt de publicação', suggest: 'trechos candidatos por frases completas (a lista do botão Shorts; não entende o assunto)', board: 'cartão por corte no Quadro, com datas no Calendário (schedule)', liveInInterface: 'Editor → Cortes (faixas na régua, lista, exportar cada corte); botão Shorts e card Shorts de um vídeo escolhem trechos e criam cortes' },
      motion: { tool: 'timeline_set_motion', easing: 'famílias (sine, quad, cubic, quart, quint, expo, circ, back, elastic, bounce) × in/out/in-out, spring(), steps(n), cubic-bezier com antecipação', blur: 'motion blur por obturador, só onde a camada anda', path: 'caminho suave pelos pontos de x/y com orientação', liveInInterface: 'Inspetor → Keyframes (editor de curva) e Movimento' },
      color: { tool: 'color_grade', luts: 'LUT .cube da biblioteca e do projeto, com looks iniciais originais; intensidade; mesma tabela no preview (WebGL) e na exportação (lut3d)', match: 'iguala planos a uma referência e grava a LUT, com distância de look antes/depois', liveInInterface: 'Inspetor → Look' },
      stabilization: { tool: 'stabilize', analyze: 'tremida medida e recomendação', apply: 'derivado vid.stab do trecho usado, tripé ou suave, zoom fixo ou adaptável — igual no preview e na exportação', liveInInterface: 'Inspetor → Estabilização' },
      emphasisAndHook: { tool: 'retention', emphasis: 'palavras onde a fala pesa (volume, altura, pausa, alongamento + peso da palavra) para decidir punch-ins', hook: 'abertura atual, frases que abrem frio e histórico das aberturas publicadas' },
      abTests: { tool: 'publishing', actions: ['variants', 'test-start', 'test-result', 'test-history'], note: 'até 3 versões de título + miniatura; o teste roda no YouTube Studio ("Testar e comparar"); a vencedora vira preferência editorial proposta', liveInInterface: 'Publicar → Teste A/B' },
      recipes: { tool: 'recipes', journal: 'passos que mudaram o projeto', capture: 'passos viram receita com seletores portáveis', run: 'aplica em outro projeto (dryRun, startAt, params)', liveInInterface: 'Barra superior → Receitas' }
    },
    architecture: '4-layer-mcp-native',
    aiIndependence: {
      internalLlmOrchestrator: false,
      externalMcpClientsSupported: true,
      transports: ['stdio', 'streamable-http'],
      httpEndpoint: `http://127.0.0.1:${process.env.PORT || 4177}/mcp`,
      stdioCommand: 'node src/mcp/stdio.js'
    },
    mediaEngine: {
      ffmpeg: tools.ffmpeg,
      ffprobe: tools.ffprobe,
      supportedAspectRatios: ['16:9', '9:16', '1:1', '4:5'],
      supportedResolutions: ['720p', '1080p'],
      supportedFps: [24, 30, 60],
      tracksSupported: ['video (V1)', 'broll (V2)', 'overlay (OV1)', 'caption (CAP1)', 'voice (A1)', 'music (A2)', 'sfx (A3)']
    },
    analysisCapabilities: {
      silenceDetection: Boolean(tools.ffmpeg.filters?.silencedetect),
      sceneDetection: Boolean(tools.ffmpeg.available),
      blackFrameDetection: Boolean(tools.ffmpeg.filters?.blackdetect),
      loudnessEbuR128: Boolean(tools.ffmpeg.filters?.ebur128),
      waveformExtraction: Boolean(tools.ffmpeg.available),
      beatDetection: Boolean(tools.ffmpeg.available),
      fasterWhisperLocal: Boolean(tools.python.fasterWhisper)
    },
    motionCapabilities: {
      templates: MOTION_TEMPLATES.map(t => t.id),
      hyperframesAvailable: Boolean(tools.hyperframes.available),
      blenderAvailable: Boolean(tools.blender.available),
      ffmpegDrawtextSubtitles: Boolean(tools.ffmpeg.filters?.drawtext && tools.ffmpeg.filters?.subtitles)
    },
    integrations: {
      youtubePublishPackage: {
        supported: true,
        requiresExplicitHumanApproval: true
      }
    },
    publishing: {
      tool: 'publishing',
      networks: { youtube: 'envio pela API do YouTube com a conta do usuário (upload retomável, agendamento nativo, miniatura, faixa de legendas, playlists)', instagram: 'Reels pela API com conta profissional e o app do usuário (sem agendamento); sem conta, assistido', tiktok: 'pela Content Posting API com o app do usuário: rascunho no app (privacy=draft) ou postagem direta (app não auditado só posta privado); sem agendamento; sem conta, assistido' },
      agentCan: ['listar contas (sem credenciais) com os padrões do canal', 'listar exportações e playlists', 'preparar, alterar e agendar propostas (com playlists e legendas)', 'checar o arquivo antes do envio', 'consultar', 'cancelar', 'ler o desempenho do canal e a retenção real de cada vídeo'],
      userOnly: ['conectar e desconectar contas', 'definir os padrões do canal', 'aprovar e enviar', 'mudar a data de um vídeo já enviado'],
      analytics: 'YouTube Analytics API com a conta do usuário: visualizações, tempo assistido, inscritos, fontes de tráfego e curva de retenção por vídeo (sem impressões nem CTR da miniatura, que a API não oferece)',
      board: 'o cartão ligado acompanha: o prazo vai para o dia da publicação e, no ar, o cartão vai para a etapa final',
      requiresExplicitHumanApproval: true,
      credentials: 'Client ID OAuth do próprio usuário; tokens cifrados só neste computador, nunca em respostas',
      calendar: 'publicações com data aparecem no Calendário do quadro e em kanban_board action=agenda',
      liveInInterface: true
    },
    director: {
      workflow: ['A análise (media_analyze_project → media_get_overview)', 'B montagem (creative_plan_apply passes=["assembly"])', 'C visual (passes=["visual"])', 'D áudio (passes=["audio"])', 'E revisão (review_get_evidence + render_frame/render_preview) → correções → render_export'],
      styleProfiles: require('../core/direction/style-profiles').listProfiles(null).map(p => p.id),
      graphicsComponents: Object.keys(require('../engine/graphics').COMPONENTS),
      soundLibrary: { count: require('../core/audio/sound-library').SOUND_CATALOG.length, source: 'gerado localmente (sem licença de terceiros)' },
      kineticCaptionModes: require('../engine/compositor').KINETIC_MODES.filter(m => m !== 'none'),
      cameraMoves: ['push-in', 'pull-out', 'punch-in', 'focus', 'pan-left', 'pan-right', 'ken-burns', 'drift'],
      transitions: require('../engine/compositor').TRANSITION_TYPES,
      animations: { inOut: require('../engine/compositor').ANIMATION_TYPES, loop: require('../engine/compositor').LOOP_ANIMATION_TYPES },
      effects: require('../engine/optical-fx').ALL_EFFECT_TYPES,
      speechEditing: 'hesitações, gaguejos, correções ("quer dizer"), retomadas — heurísticas locais para PT e EN (speech_find_edit_candidates)',
      internalModel: false
    },
    clientMediaSupport: {
      textOnly: 'Tudo funciona por texto: transcrição com tempos por palavra, eventos de áudio/vídeo, metadados e evidência de revisão (review_get_evidence).',
      images: 'Clientes com visão: folhas de contato em media_get_overview, media_get_storyboard, render_frame (times) e review_get_evidence (frames).',
      video: 'Clientes que assistem vídeo: media_get_clip devolve o caminho do MP4 do trecho (gravação ou timeline).',
      audio: 'Clientes que escutam: media_get_clip com includeAudio=true anexa o áudio do trecho (conteúdo de áudio MCP).'
    },
    workspaceCount: state.workspaces.length,
    projectCount: state.projects.length
  };
}

const jsonSize = v => Buffer.byteLength(JSON.stringify(v) || '');

/** Versão curta de um valor: fica o que é pequeno; o que é grande sai e o nome vai para `omitted`. */
function brief(value, depth, limit) {
  if (!value || typeof value !== 'object') return typeof value === 'string' && value.length > limit ? undefined : value;
  if (jsonSize(value) <= limit) return value;
  if (Array.isArray(value)) return `${value.length} itens`;
  if (depth <= 0) return undefined;
  const out = {};
  const omitted = [];
  for (const [k, v] of Object.entries(value)) {
    const b = brief(v, depth - 1, limit);
    if (b === undefined) omitted.push(k); else out[k] = b;
  }
  if (omitted.length) out.omitted = omitted;
  return out;
}

/**
 * O que o agente recebe em studio_get_capabilities. O retrato inteiro passa de 25 KB (catálogo de vozes, contrato do
 * motor criativo, caminhos): sem section vai o resumo (o que está instalado e disponível, ~8 KB); section=<nome>
 * traz a seção completa e section=all, tudo.
 */
function capabilitiesForAgent(forceRefresh = false, section = null) {
  const caps = getStudioCapabilities(forceRefresh);
  const sections = Object.keys(caps).filter(k => caps[k] && typeof caps[k] === 'object');
  if (section === 'all') return caps;
  if (section) {
    if (!sections.includes(section)) throw Object.assign(new Error(`Seção desconhecida: "${section}". Seções: ${sections.join(', ')}, all`), { code: 'INVALID_ARGUMENTS' });
    return { section, [section]: caps[section] };
  }
  return { ...brief(caps, 3, 120), note: `Resumo: "omitted" lista o que ficou de fora. section=<${sections.join(' | ')}> traz a seção inteira; section=all, tudo.` };
}

module.exports = {
  getStudioCapabilities,
  capabilitiesForAgent
};
