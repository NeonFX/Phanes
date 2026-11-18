'use strict';

const { getToolCapabilities, storage, MOTION_TEMPLATES } = require('../core');

function getStudioCapabilities(forceRefresh = false) {
  const tools = getToolCapabilities(forceRefresh);
  const state = storage.getState();

  return {
    product: 'Creative Studio MCP-First',
    voiceStudio: { provider: 'Qwen3-TTS · Chatterbox Multilingual pt-BR', providers: Object.keys(require('../core/tts-model-manager').PROVIDERS), optional: true, tools: ['voice_models', 'voice_library', 'voice_narration'], models: require('../core/tts-model-manager').status(), supportsScriptWithoutRecording: true },
    creativeEngine: require('../core/creative-engine').creativeEngine.capabilities(),
    organizer: { tools: ['kanban_board', 'script_documents'], board: 'Quadro kanban do usuário (colunas e cartões com prazo, ligados a projetos e roteiros) e agenda por período', scripts: 'Roteiros de texto do usuário em pastas, com tempo estimado de fala, histórico e corte pelo roteiro (takes/rough-cut)', liveInInterface: true },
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
      supportedAspectRatios: ['16:9', '9:16', '1:1'],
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
      networks: { youtube: 'envio pela API do YouTube com a conta do usuário (upload retomável, agendamento nativo, miniatura, faixa de legendas, playlists)', instagram: 'assistido: texto pronto e página de envio', tiktok: 'assistido: texto pronto e página de envio' },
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
      styleProfiles: require('../core/style-profiles').listProfiles(null).map(p => p.id),
      graphicsComponents: Object.keys(require('../core/graphics').COMPONENTS),
      soundLibrary: { count: require('../core/sound-library').SOUND_CATALOG.length, source: 'gerado localmente (sem licença de terceiros)' },
      kineticCaptionModes: require('../core/compositor').KINETIC_MODES.filter(m => m !== 'none'),
      cameraMoves: ['push-in', 'pull-out', 'punch-in', 'focus', 'pan-left', 'pan-right', 'ken-burns', 'drift'],
      transitions: require('../core/compositor').TRANSITION_TYPES,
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

module.exports = {
  getStudioCapabilities
};
