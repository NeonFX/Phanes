'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { storage } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const { runExecutable } = require('../../integrations/tool-locator');

class AudioService {
  async analyzeAudio(projectId, mediaName) {
    const filePath = mediaService.resolveMediaFile(projectId, mediaName);
    const paths = storage.projectPaths(projectId);
    const waveform = await mediaService.generateWaveform(projectId, mediaName, 25);
    const silences = await mediaService.detectSilences(projectId, mediaName, { noiseDb: -32, minDuration: 0.3 });

    let integratedLufs = null;
    let truePeakDbfs = null;
    let measurementError = null;

    try {
      const { stderr } = await runExecutable(
        'ffmpeg',
        ['-hide_banner', '-nostats', '-i', filePath, '-af', 'ebur128=peak=true', '-f', 'null', '-'],
        { timeout: 60000 }
      );
      const iMatch = [...stderr.matchAll(/I:\s*(-?[0-9.]+)\s*LUFS/g)].pop();
      const tpMatch = [...stderr.matchAll(/Peak:\s*(-?[0-9.]+)\s*dBFS/g)].pop();
      if (iMatch) integratedLufs = +iMatch[1];
      if (tpMatch) truePeakDbfs = +tpMatch[1];
    } catch (e) { measurementError = e.message; }

    const report = {
      projectId,
      mediaName: path.basename(mediaName),
      integratedLufs,
      truePeakDbfs,
      measurementError,
      maxPeakLinear: waveform.summary.maxPeak,
      avgPeakLinear: waveform.summary.avgPeak,
      clippingDetected: (truePeakDbfs !== null && truePeakDbfs > -0.2) || waveform.summary.maxPeak >= 0.995,
      silenceCount: silences.silenceCount,
      totalSilenceDuration: silences.totalSilenceDuration,
      activeSpeechSegments: silences.activeSegments
    };

    await fsp.writeFile(
      path.join(paths.analysis, `${path.basename(mediaName)}.audio-analysis.json`),
      JSON.stringify(report, null, 2),
      'utf8'
    );

    return report;
  }

  async detectBeats(projectId, mediaName, options = {}) {
    const paths = storage.projectPaths(projectId);
    const samplesPerSec = 25;
    const wf = await mediaService.generateWaveform(projectId, mediaName, samplesPerSec);
    const peaks = wf.peaks || [];
    const minIntervalSec = Math.max(0.2, Number(options.minInterval) || 0.38);
    const sensitivity = Math.max(1.1, Math.min(2.5, Number(options.sensitivity) || 1.35));

    const beats = [];
    const windowRadius = 8;
    let lastBeatTime = -999;

    for (let i = 1; i < peaks.length - 1; i++) {
      const current = peaks[i];
      if (current < 0.08) continue;

      let localSum = 0;
      let localCount = 0;
      for (let j = Math.max(0, i - windowRadius); j <= Math.min(peaks.length - 1, i + windowRadius); j++) {
        localSum += peaks[j];
        localCount++;
      }
      const localAvg = localCount ? localSum / localCount : 0;
      const flux = current - peaks[i - 1];

      if (current >= peaks[i - 1] && current >= peaks[i + 1] && current > localAvg * sensitivity && flux > 0.03) {
        const time = Math.round((i / samplesPerSec) * 1000) / 1000;
        if (time - lastBeatTime >= minIntervalSec) {
          beats.push({
            index: beats.length + 1,
            time,
            strength: Math.round(current * 1000) / 1000
          });
          lastBeatTime = time;
        }
      }
    }

    // Estimate BPM if enough beats exist
    let estimatedBpm = null;
    if (beats.length >= 4) {
      const intervals = [];
      for (let i = 1; i < beats.length; i++) {
        const dt = beats[i].time - beats[i - 1].time;
        if (dt >= 0.25 && dt <= 1.5) intervals.push(dt);
      }
      if (intervals.length) {
        const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
        estimatedBpm = Math.round(60 / avgInterval);
      }
    }

    if (options.addMarkersToTimeline) {
      const markerOps = beats.slice(0, 60).map(b => ({
        type: 'addMarker',
        time: b.time,
        label: `Beat #${b.index}`,
        color: '#a8cba6',
        category: 'beat'
      }));
      if (markerOps.length) {
        timelineEngine.applyOperations(projectId, markerOps, {
          client: options.client || 'audio-service',
          tool: 'audio_detect_beats',
          summary: `${markerOps.length} marcadores de batida inseridos`
        });
      }
    }

    const result = {
      projectId,
      mediaName: path.basename(mediaName),
      beatCount: beats.length,
      estimatedBpm,
      beats
    };

    await fsp.writeFile(
      path.join(paths.analysis, `${path.basename(mediaName)}.beats.json`),
      JSON.stringify(result, null, 2),
      'utf8'
    );

    return result;
  }

  addAudioTrack(projectId, params = {}) {
    return timelineEngine.applyOperations(
      projectId,
      [
        {
          type: 'addTrack',
          trackId: params.trackId,
          name: params.name || 'Nova Faixa de Áudio',
          trackType: 'audio',
          role: params.role || 'sfx',
          volume: params.volume ?? 1.0
        }
      ],
      {
        expectedRevision: params.expectedRevision,
        client: params.client || 'mcp-client',
        tool: 'audio_add_track'
      }
    );
  }

  setVolume(projectId, params = {}) {
    if (params.clipId) {
      return timelineEngine.applyOperations(
        projectId,
        [{ type: 'setAudio', clipId: params.clipId, volume: params.volume, muted: params.muted }],
        { expectedRevision: params.expectedRevision, client: params.client || 'mcp-client', tool: 'audio_set_volume' }
      );
    }
    if (params.trackId) {
      return timelineEngine.applyOperations(
        projectId,
        [{ type: 'updateTrack', trackId: params.trackId, volume: params.volume, muted: params.muted }],
        { expectedRevision: params.expectedRevision, client: params.client || 'mcp-client', tool: 'audio_set_volume' }
      );
    }
    throw new Error('Informe "clipId" ou "trackId" para ajustar o volume');
  }

  applyFades(projectId, params = {}) {
    if (!params.clipId) throw new Error('clipId é obrigatório para aplicar fades de áudio');
    return timelineEngine.applyOperations(
      projectId,
      [
        {
          type: 'setAudio',
          clipId: params.clipId,
          fadeIn: params.fadeIn ?? 0.5,
          fadeOut: params.fadeOut ?? 0.5
        }
      ],
      { expectedRevision: params.expectedRevision, client: params.client || 'mcp-client', tool: 'audio_apply_fades' }
    );
  }

  configureDucking(projectId, params = {}) {
    const op = {
      type: 'configureDucking',
      enabled: params.enabled !== undefined ? Boolean(params.enabled) : true,
      voiceTrackId: params.voiceTrackId || 'a1',
      musicTrackId: params.musicTrackId || 'a2'
    };
    if (params.mode !== undefined) op.mode = params.mode;
    if (params.thresholdDb !== undefined) op.thresholdDb = params.thresholdDb;
    if (params.reductionDb !== undefined) op.reductionDb = params.reductionDb;
    if (params.minGainDb !== undefined) op.minGainDb = params.minGainDb;
    if (params.attackMs !== undefined) op.attackMs = params.attackMs;
    if (params.releaseMs !== undefined) op.releaseMs = params.releaseMs;
    if (params.carveFreqHz !== undefined) op.carveFreqHz = params.carveFreqHz;
    if (params.carveQ !== undefined) op.carveQ = params.carveQ;
    if (params.carveDb !== undefined) op.carveDb = params.carveDb;
    return timelineEngine.applyOperations(
      projectId,
      [op],
      { expectedRevision: params.expectedRevision, client: params.client || 'mcp-client', tool: 'audio_configure_ducking' }
    );
  }

  async mixProjectAudioSummary(projectId, options = {}) {
    const timeline = timelineEngine.getTimeline(projectId);
    const audioClips = timeline.clips.filter(c => {
      const t = timeline.tracks.find(tr => tr.id === c.trackId);
      return t && (t.type === 'audio' || t.type === 'video') && !t.muted && !c.audio?.muted;
    });

    if (options.normalizeMusicVolume !== undefined) {
      timelineEngine.applyOperations(
        projectId,
        [{ type: 'updateTrack', trackId: 'a2', volume: Math.max(0.05, Math.min(1.0, +options.normalizeMusicVolume || 0.25)) }],
        { client: options.client || 'mcp-client', tool: 'audio_mix_project' }
      );
    }

    const updated = timelineEngine.getTimeline(projectId);
    return {
      ok: true,
      projectId,
      revision: updated.revision,
      activeAudioSources: audioClips.length,
      duckingConfig: updated.settings.audioDucking,
      tracks: updated.tracks.filter(t => t.type === 'audio' || t.type === 'video').map(t => ({
        id: t.id,
        name: t.name,
        role: t.role,
        volume: t.volume,
        muted: t.muted
      }))
    };
  }
}

const audioService = new AudioService();

module.exports = {
  audioService,
  AudioService
};
