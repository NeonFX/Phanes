'use strict';

const { getToolCapabilities, storage, MOTION_TEMPLATES, robloxAdapter } = require('../core');

function getStudioCapabilities(forceRefresh = false) {
  const tools = getToolCapabilities(forceRefresh);
  const state = storage.getState();

  return {
    product: 'Creative Studio MCP-First',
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
    captureAndIntegrations: {
      obsWebsocket: tools.obs,
      robloxDeepCoreModule: robloxAdapter.getCapabilities(),
      youtubePublishPackage: {
        supported: true,
        requiresExplicitHumanApproval: true
      }
    },
    workspaceCount: state.workspaces.length,
    projectCount: state.projects.length
  };
}

module.exports = {
  getStudioCapabilities
};
