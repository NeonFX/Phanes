'use strict';

const fs = require('fs');
const path = require('path');
const { storage, timelineEngine, renderService, captionService, trackingService } = require('../../core');

/** Mapeia cada tool de edição para operações do modelo canônico de timeline. */
const OPS = {
  timeline_add_text: a => [{ type: 'addText', text: a.text, preset: a.preset, start: a.start, duration: a.duration, trackId: a.trackId, style: a.style, transform: a.transform, asCaption: a.asCaption }],
  timeline_delete_clips: a => [{ type: 'deleteClips', clipIds: a.clipIds, ripple: Boolean(a.ripple), sync: Boolean(a.sync) }],
  timeline_duplicate_clip: a => [{ type: 'duplicateClip', clipId: a.clipId, start: a.start, trackId: a.trackId }],
  timeline_trim_edge: a => [{ type: 'trimEdge', clipId: a.clipId, edge: a.edge, to: a.to, ripple: Boolean(a.ripple), sync: Boolean(a.sync) }],
  timeline_set_clip_properties: a => [{ type: 'setClip', clipId: a.clipId, props: a.properties || {} }],
  timeline_set_volume: a => {
    const audio = {};
    for (const k of ['volume', 'muted', 'fadeIn', 'fadeOut', 'pan']) if (a[k] !== undefined) audio[k] = a[k];
    return [{ type: 'setClip', clipId: a.clipId, props: { audio } }];
  },
  timeline_set_speed: a => [{ type: 'setSpeed', clipId: a.clipId, speed: a.speed }],
  timeline_set_speed_ramp: a => [a.points ? { type: 'setSpeedRamp', clipId: a.clipId, points: a.points } : { type: 'setSpeedRamp', clipId: a.clipId, speedRamp: null }],
  timeline_freeze_frame: a => [{ type: 'freezeFrame', clipId: a.clipId, at: a.at, duration: a.duration || 2 }],
  timeline_detach_audio: a => [{ type: 'detachAudio', clipId: a.clipId }],
  timeline_add_transition: a => [a.transitionType === 'none' ? { type: 'removeTransition', clipId: a.clipId } : { type: 'addTransition', clipId: a.clipId, transitionType: a.transitionType, duration: a.duration }],
  timeline_set_keyframe: a => [{ type: 'setKeyframe', clipId: a.clipId, property: a.property, t: a.time, value: a.value, easing: a.easing }],
  timeline_remove_keyframe: a => [a.index === undefined && a.time === undefined
    ? { type: 'clearKeyframes', clipId: a.clipId, properties: [a.property] }
    : { type: 'removeKeyframe', clipId: a.clipId, property: a.property, index: a.index, t: a.time }],
  timeline_apply_keyframes: a => [{ type: 'applyKeyframes', clipId: a.clipId, keyframes: a.keyframes, replace: Boolean(a.replace) }],
  timeline_set_motion: a => {
    const props = {};
    if (a.motionBlur !== undefined) props.motionBlur = a.motionBlur;
    if (a.motionPath !== undefined) props.motionPath = a.motionPath;
    if (!Object.keys(props).length) throw new Error('Informe motionBlur e/ou motionPath');
    return [{ type: 'setClip', clipId: a.clipId, props }];
  },
  timeline_set_mask: a => [{ type: 'setMask', clipId: a.clipId, mask: a.mask ?? null }],
  timeline_set_chroma_key: a => [{ type: 'setChromaKey', clipId: a.clipId, chromaKey: a.chromaKey ?? null }],
  timeline_set_compositing: a => {
    const props = {};
    if (a.blendMode !== undefined) props.blendMode = a.blendMode;
    if (a.effects !== undefined) props.effects = a.effects;
    if (a.opacity !== undefined) props.transform = { opacity: a.opacity };
    return [{ type: 'setClip', clipId: a.clipId, props }];
  },
  timeline_group_clips: a => [{ type: a.ungroup ? 'ungroupClips' : 'groupClips', clipIds: a.clipIds }],
  timeline_style_captions: a => [{ type: 'styleAllCaptions', style: a.style, transform: a.transform, animation: a.animation }]
};

/** Retorna undefined quando a tool não pertence ao editor. */
async function executeEditorTool(toolName, args = {}, { clientName, transport } = {}) {
  const meta = { client: clientName, transport, tool: toolName };

  if (OPS[toolName]) {
    return timelineEngine.applyOperations(args.projectId, OPS[toolName](args), { ...meta, expectedRevision: args.expectedRevision });
  }

  switch (toolName) {
    case 'timeline_undo':
      return timelineEngine.undo(args.projectId, meta);
    case 'timeline_redo':
      return timelineEngine.redo(args.projectId, meta);
    case 'timeline_reverse_clip': {
      const r = await require('../../core/media/reverse-clip').toggleReverse(args.projectId, args.clipId, { client: clientName });
      const clip = timelineEngine.getTimeline(args.projectId).clips.find(c => c.id === args.clipId);
      return { ...r, clip: clip ? { id: clip.id, mediaName: clip.mediaName, inPoint: clip.inPoint, duration: clip.duration, reversedFrom: clip.reversedFrom || null } : null };
    }
    case 'timeline_clean_image': {
      const r = await require('../../core/media/clip-derive').cleanImage(args.projectId, args.clipId, { denoise: args.denoise, deflicker: args.deflicker === true, deband: args.deband === true, expectedRevision: args.expectedRevision }, { client: clientName });
      return { ...r, revision: timelineEngine.getTimeline(args.projectId).revision };
    }
    case 'timeline_smooth_slow': {
      const r = await require('../../core/media/clip-derive').smoothSlow(args.projectId, args.clipId, { on: typeof args.on === 'boolean' ? args.on : undefined, expectedRevision: args.expectedRevision }, { client: clientName });
      return { ...r, revision: timelineEngine.getTimeline(args.projectId).revision };
    }
    case 'timeline_multicam': {
      const ms = require('../../core/timeline/multicam-service');
      const mode = args.mode || (args.angle !== undefined ? 'switch' : (Array.isArray(args.clipIds) && args.clipIds.length) || (Array.isArray(args.medias) && args.medias.length) ? 'create' : args.audio !== undefined ? 'audio' : 'list');
      if (mode === 'list') return { multicams: ms.describeMulticams(timelineEngine.getTimeline(args.projectId)) };
      if (mode === 'create') {
        const r = await ms.createMulticam(args.projectId, { clipIds: args.clipIds, medias: args.medias, sync: args.sync, audio: args.audio, name: args.name, at: args.at, expectedRevision: args.expectedRevision }, { client: clientName });
        return { multicamId: r.multicamId, clipId: r.clipId, audio: r.audio, angles: r.angles, unsynced: r.unsynced, summary: r.summary, revision: r.timeline?.revision };
      }
      if (mode === 'auto') {
        const { timeline, ...r } = await require('../../core/timeline/multicam-auto').autoSwitch(args.projectId, { multicamId: args.multicamId, clipId: args.clipId, method: args.method, minShot: args.minShot, lead: args.lead, wide: args.wide, map: args.map, clipIds: args.clipIds, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision }, { client: clientName });
        return r;
      }
      const op = mode === 'switch' ? { type: 'switchAngle', clipId: args.clipId, angle: args.angle, at: args.at }
        : mode === 'audio' ? { type: 'setMulticam', multicamId: args.multicamId, clipId: args.clipId, audio: args.audio, name: args.name }
          : mode === 'break' ? { type: 'breakMulticam', multicamId: args.multicamId, clipId: args.clipId } : null;
      if (!op) throw Object.assign(new Error('mode deve ser create, switch, auto, audio, list ou break'), { code: 'INVALID_ARGUMENT' });
      const r = timelineEngine.applyOperations(args.projectId, [op], { ...meta, expectedRevision: args.expectedRevision });
      const tl = r.timeline || timelineEngine.getTimeline(args.projectId);
      return { summary: r.summaries?.[0], revision: tl.revision, multicams: ms.describeMulticams(tl) };
    }
    case 'timeline_compound': {
      const cs = require('../../core/timeline/compound-service');
      const mode = args.mode || (Array.isArray(args.clipIds) && args.clipIds.length ? 'create' : args.clipId ? 'break' : 'list');
      if (mode === 'list') return { compounds: cs.describeCompounds(timelineEngine.getTimeline(args.projectId)) };
      if (mode === 'break') { const r = cs.breakCompound(args.projectId, { clipId: args.clipId, expectedRevision: args.expectedRevision }, { client: clientName }); return { summary: r.summary, revision: r.timeline?.revision }; }
      if (mode === 'create') {
        const r = await cs.createCompound(args.projectId, { clipIds: args.clipIds, name: args.name, expectedRevision: args.expectedRevision }, { client: clientName });
        return { clipId: r.clipId, compoundId: r.compoundId, clips: r.clips, start: r.start, duration: r.duration, summary: r.summary, revision: r.timeline?.revision };
      }
      // editar por dentro: open põe o conteúdo como a timeline aberta (as ferramentas passam a agir nele); close grava de volta
      if (mode === 'open') { const r = cs.openCompound(args.projectId, { clipId: args.clipId, compoundId: args.compoundId, client: clientName }); return { editing: r.compoundId, sequenceId: r.sequenceId, active: r.active, next: 'edite com as ferramentas de timeline e feche com mode=close' }; }
      if (mode === 'close') { const r = await cs.closeCompound(args.projectId, { discard: args.discard === true }, { client: clientName }); return { saved: r.saved, summary: r.summary, active: r.active, revision: r.timeline?.revision }; }
      throw Object.assign(new Error('mode deve ser create, break, list, open ou close'), { code: 'INVALID_ARGUMENT' });
    }
    case 'timeline_fit_music':
      return require('../../core/audio/music-fit').fitMusic(args.projectId, args.clipId, { end: args.end, dryRun: args.dryRun === true, client: clientName });
    case 'media_visual_search': {
      const vs = require('../../core/vision/visual-search');
      if (args.action === 'search') return vs.search(args.projectId, { query: args.query, limit: args.limit, perMedia: args.perMedia, mediaNames: args.mediaNames });
      if (args.action === 'index') return vs.start(args.projectId, { mediaNames: args.mediaNames });
      if (args.action === 'status') return vs.status(args.projectId);
      if (args.action === 'cancel') { vs.cancel(args.projectId); return vs.status(args.projectId); }
      throw Object.assign(new Error('action deve ser search, index, status ou cancel'), { code: 'INVALID_ARGUMENT' });
    }
    case 'audio_match_timbre':
      return require('../../core/audio/audio-match').matchTimbre(args.projectId, {
        referenceClipId: String(args.referenceClipId || ''), clipIds: Array.isArray(args.clipIds) ? args.clipIds.map(String) : [], off: args.off === true,
        strength: args.strength, sameMedia: args.sameMedia !== false, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision
      }, { client: clientName });
    case 'audio_stems': {
      const { stemsService } = require('../../core/audio/stems-service');
      if (args.action === 'separate') return stemsService.start(args.projectId, String(args.mediaName || ''));
      if (args.action === 'status') return stemsService.status(args.projectId, String(args.mediaName || ''));
      if (args.action === 'apply') return stemsService.applyStems(args.projectId, args.clipId, { keep: args.keep || 'voice', client: clientName });
      throw Object.assign(new Error('action deve ser separate, status ou apply'), { code: 'INVALID_ARGUMENT' });
    }

    case 'captions_import_srt': {
      const { timeline, ...rest } = captionService.importSrt(args.projectId, args.srt || '', { ...args, ...meta });
      return { ...rest, duration: timeline?.duration };
    }
    case 'captions_translate': {
      const translator = require('../../core/speech/caption-translate');
      // sem translations é a leitura; com elas, a aplicação (ou o SRT)
      if (!Array.isArray(args.translations)) return translator.readForTranslation(args.projectId, { trackId: args.trackId });
      return translator.applyTranslation(args.projectId, { ...args, ...meta });
    }
    case 'captions_export_srt':
    {
      const out = captionService.exportSubtitles(args.projectId, { source: args.source, format: args.format });
      return out.format === 'srt' ? { srt: out.text, text: out.text, format: 'srt' } : { text: out.text, format: out.format };
    }
    case 'captions_generate': {
      const { timeline, ...rest } = await captionService.generateCaptions(args.projectId, { ...args, ...meta });
      return { ...rest, captions: timeline.clips.filter(c => c.type === 'caption').map(c => ({ id: c.id, start: c.start, duration: c.duration, text: c.text })) };
    }

    case 'tracking_attach': {
      const { timeline, ...rest } = await trackingService.trackAndAttach(args.projectId, { ...args, ...meta });
      return rest;
    }

    case 'render_frame': {
      const format = args.format === 'png' ? 'png' : 'jpeg';
      const still = await renderService.renderStill(args.projectId, Number(args.time) || 0, { width: Number(args.width) || 960, format });
      const dir = path.join(storage.projectPaths(args.projectId).analysis, 'frames');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `frame-${String(Math.round((Number(args.time) || 0) * 1000)).padStart(7, '0')}.${format === 'png' ? 'png' : 'jpg'}`);
      fs.writeFileSync(file, still.buffer);
      return { ok: true, path: file, mime: still.mime, bytes: still.buffer.length, url: `/api/projects/${args.projectId}/frame?t=${Number(args.time) || 0}&w=${Number(args.width) || 960}` };
    }

    default:
      return undefined;
  }
}

module.exports = { executeEditorTool };
