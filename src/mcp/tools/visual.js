'use strict';

const { timelineEngine } = require('../../core');
const colorPipeline = require('../../engine/color-pipeline');
const opticalFx = require('../../engine/optical-fx');
const frameExporter = require('../../core/export/frame-exporter');
const directorCamera = require('../../engine/director-camera');
const { lutService } = require('../../core/color/lut-service');
const { authorizeToolCall } = require('../security');

const VISUAL_EDIT_ACTIONS = new Set([
  'lut-import',
  'lut-delete',
  'color-apply',
  'fx-apply',
  'adjustment-add', 'camera-apply', 'camera-preset-save', 'direction-review', 'reframe-apply', 'screen-zoom', 'cutout',
  'color-match', 'faces-detect', 'faces-set', 'object-track', 'object-set'
]);

const VISUAL_RENDER_ACTIONS = new Set(['scopes', 'direction-audition', 'reframe-analyze', 'reframe-preview', 'object-pick']);

function visualActionScope(toolName, action) {
  if (toolName !== 'visual_pipeline') return null;
  if (VISUAL_RENDER_ACTIONS.has(action)) return 'render';
  if (VISUAL_EDIT_ACTIONS.has(action)) return 'edit';
  return 'read';
}

function compactTimelineResult(res, includeTimeline) {
  if (includeTimeline || !res?.timeline) return res;
  const tl = res.timeline;
  return {
    ...res,
    timeline: {
      revision: tl.revision,
      duration: tl.duration,
      clipCount: tl.clips?.length || 0
    }
  };
}

async function executeVisualTool(toolName, args = {}, context = {}) {
  if (toolName !== 'visual_pipeline') return undefined;
  const action = args.action;
  if (VISUAL_EDIT_ACTIONS.has(action)) {
    authorizeToolCall('timeline_apply_operations', context.scopes);
  }
  if (VISUAL_RENDER_ACTIONS.has(action)) {
    authorizeToolCall('render_preview', context.scopes);
  }

  const pid = args.projectId;

  switch (action) {
    case 'screen-list':
      return { recordings: require('../../core/media/screen-studio').recordings(pid) };
    case 'screen-events':
      return require('../../core/media/screen-studio').telemetry(pid, args);
    case 'screen-zoom':
      return require('../../core/media/screen-studio').zoom(pid, args, { client: context.clientName, transport: context.transport });
    case 'reframe-analyze':
      return require('../../core/vision/continuous-reframe').analyze(pid, args);
    case 'reframe-preview':
      return require('../../core/vision/continuous-reframe').preview(pid, args);
    case 'cutout': {
      const { cutoutService } = require('../../core/vision/cutout-service');
      const st = cutoutService.start(pid, args.clipId, { client: context.clientName });
      return args.wait === true ? cutoutService.wait(pid, args.clipId) : st;
    }
    case 'color-match':
      return require('../../core/color/color-match').matchColor(pid, {
        referenceClipId: args.referenceClipId, clipIds: args.clipIds || (args.clipId ? [args.clipId] : []), all: args.all === true,
        strength: args.strength, keepLook: args.keepLook === true, dryRun: args.dryRun === true, expectedRevision: args.expectedRevision
      }, { client: context.clientName });
    case 'faces-detect': {
      const { faceBlur } = require('../../core/vision/face-blur');
      const st = faceBlur.start(pid, args.clipId, { client: context.clientName });
      return args.wait === true ? faceBlur.wait(pid, args.clipId) : st;
    }
    case 'faces-status':
      return require('../../core/vision/face-blur').faceBlur.status(pid, args.clipId);
    case 'faces-set': {
      const op = { type: 'setFaceBlur', clipId: args.clipId };
      if (args.remove === true) op.remove = true;
      for (const k of ['style', 'amount', 'grow', 'enabled']) if (args[k] !== undefined) op[k] = args[k];
      if (args.faceId) op.track = { id: args.faceId, ...(args.on !== undefined ? { on: args.on } : {}), ...(args.label ? { label: args.label } : {}) };
      else if (typeof args.on === 'boolean') op.all = args.on;
      const r = timelineEngine.applyOperations(pid, [op], { client: context.clientName, expectedRevision: args.expectedRevision });
      const fb = r.timeline.clips.find(c => c.id === args.clipId)?.faceBlur;
      return { ok: true, revision: r.timeline.revision, faceBlur: fb ? { enabled: fb.enabled, style: fb.style, amount: fb.amount, grow: fb.grow, faces: fb.tracks.map(t => ({ id: t.id, label: t.label, on: t.on, from: t.from, to: t.to })) } : null };
    }
    case 'object-pick': {
      const { objectMask } = require('../../core/vision/object-mask');
      const r = await objectMask.preview(pid, args.clipId, { time: Number(args.time), points: args.points, size: Number.isInteger(args.size) ? args.size : null });
      objectMask.cancelPick(pid, args.clipId);
      const { mask, ...rest } = r;
      return { ok: true, ...rest, found: r.area > 0.00002 };
    }
    case 'object-track': {
      const { objectMask } = require('../../core/vision/object-mask');
      const st = objectMask.start(pid, args.clipId, { time: Number(args.time), points: args.points, size: Number.isInteger(args.size) ? args.size : null, mode: args.objectMode, client: context.clientName });
      return args.wait === true ? objectMask.wait(pid, args.clipId) : st;
    }
    case 'object-status':
      return require('../../core/vision/object-mask').objectMask.status(pid, args.clipId);
    case 'object-set': {
      const op = { type: 'setObjectMask', clipId: args.clipId };
      if (args.remove === true) op.remove = true;
      if (args.objectMode) op.mode = args.objectMode;
      for (const k of ['feather', 'enabled']) if (args[k] !== undefined) op[k] = args[k];
      const r = timelineEngine.applyOperations(pid, [op], { client: context.clientName, expectedRevision: args.expectedRevision });
      const om = r.timeline.clips.find(c => c.id === args.clipId)?.objectMask;
      return { ok: true, revision: r.timeline.revision, objectMask: om ? { enabled: om.enabled, mode: om.mode, feather: om.feather, coverage: om.coverage, srcStart: om.srcStart, srcEnd: om.srcEnd, lost: om.lost } : null };
    }
    case 'cutout-status':
      return require('../../core/vision/cutout-service').cutoutService.status(pid, args.clipId);
    case 'reframe-apply':
      return require('../../core/vision/continuous-reframe').apply(pid, args, { client: context.clientName, transport: context.transport });
    case 'capabilities':
      return {
        ok: true,
        colorPipeline: {
          lutFormats: ['.cube (3D 2..65, 1D 2..4096)'],
          interpolation: 'tetrahedral-3d / linear-1d',
          colorSpaces: ['srgb', 'rec709'],
          inputRanges: ['full', 'video'],
          sliders: [...colorPipeline.COLOR_SLIDERS_100, 'gamma', 'lift', 'gammaWheel', 'gain'],
          builtInLooksCount: colorPipeline.BUILT_IN_LOOKS.length,
          parity: 'Identical UMD pixel pipeline in browser preview and Node frame-exporter (BT.709 YUV420p)'
        },
        opticalFx: {
          legacyTypes: opticalFx.LEGACY_EFFECT_TYPES,
          opticalTypes: opticalFx.OPTICAL_EFFECT_TYPES,
          presets: Object.entries(opticalFx.OPTICAL_PRESETS).map(([id, p]) => ({ id, label: p.label, type: p.type })),
          adjustmentLayers: true,
          scopes: ['histogram', 'waveform', 'vectorscope']
        },
        camera: {
          moves: directorCamera.MOVES, depth: directorCamera.DEPTH, stage: directorCamera.STAGE,
          easing: directorCamera.EASINGS, channels: directorCamera.FIELDS,
          tracking: 'camera.trackId usa um trecho confiável de media_semantics (mesma mídia).',
          stageUsage: 'Creative Engine: import { directorCamera } from "creative/stage". Declare parâmetros de câmera no schema da composição.'
        }
      };

    case 'looks':
      return {
        ok: true,
        looks: colorPipeline.listBuiltInLooks()
      };

    case 'luts':
      return {
        ok: true,
        ...lutService.list(pid)
      };

    case 'lut-import': {
      const result = args.content !== undefined
        ? lutService.importFromText(pid, {
            name: args.name,
            content: args.content,
            fileName: args.fileName,
            colorSpace: args.colorSpace,
            inputRange: args.inputRange
          })
        : lutService.importFromFile(pid, args.filePath, {
            name: args.name,
            colorSpace: args.colorSpace,
            inputRange: args.inputRange
          });
      return { ok: true, ...result };
    }

    case 'lut-delete':
      return {
        ok: true,
        ...lutService.delete(pid, args.lutId, { force: Boolean(args.force) })
      };

    case 'color-apply': {
      if (!args.clipId) throw Object.assign(new Error('clipId é obrigatório para color-apply'), { code: 'INVALID_ARGUMENTS', statusCode: 400 });
      const op = {
        type: 'setColor',
        clipId: args.clipId,
        ...(args.look !== undefined ? { look: args.look } : {}),
        ...(args.color !== undefined ? { color: args.color } : {}),
        ...(args.lut !== undefined ? { lut: args.lut } : {}),
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.reset !== undefined ? { reset: args.reset } : {})
      };
      const res = timelineEngine.applyOperations(pid, [op], {
        expectedRevision: args.expectedRevision,
        summary: args.summary,
        client: context.clientName || 'mcp-client',
        transport: context.transport || 'mcp',
        tool: 'visual_pipeline'
      });
      const updatedClip = (res.timeline?.clips || []).find(c => c.id === args.clipId);
      return compactTimelineResult({
        ...res,
        color: updatedClip?.color || null
      }, args.includeTimeline === true);
    }

    case 'fx-apply': {
      if (!args.clipId) throw Object.assign(new Error('clipId é obrigatório para fx-apply'), { code: 'INVALID_ARGUMENTS', statusCode: 400 });
      const tl = timelineEngine.getTimeline(pid);
      const clip = (tl?.clips || []).find(c => c.id === args.clipId);
      if (!clip) throw Object.assign(new Error(`Clipe não encontrado: "${args.clipId}"`), { code: 'NOT_FOUND', statusCode: 404 });
      const cur = Array.isArray(clip.effects) ? clip.effects.map(e => ({ ...e, params: e.params ? { ...e.params } : undefined })) : [];
      const mode = args.mode || (Array.isArray(args.effects) ? 'set' : (args.reset ? 'set' : 'add'));
      const matchTarget = (f, target) => target && (f.id === target || f.type === target);
      let next = cur;

      const expandPreset = raw => {
        if (!raw || typeof raw !== 'object') return raw;
        if (raw.preset && opticalFx.OPTICAL_PRESETS[raw.preset]) {
          const pr = opticalFx.OPTICAL_PRESETS[raw.preset];
          return {
            ...pr,
            ...raw,
            type: raw.type || pr.type,
            amount: raw.amount !== undefined ? raw.amount : pr.amount,
            params: { ...pr.params, ...(raw.params || {}) }
          };
        }
        return raw;
      };

      if (mode === 'set') {
        next = args.reset ? [] : (Array.isArray(args.effects) ? args.effects : (args.effect ? [args.effect] : [])).map(expandPreset);
      } else if (mode === 'add') {
        const items = (Array.isArray(args.effects) ? args.effects : (args.effect ? [args.effect] : [])).map(expandPreset);
        if (!items.length) throw Object.assign(new Error('effect ou effects é obrigatório para fx-apply mode=add'), { code: 'INVALID_ARGUMENTS', statusCode: 400 });
        const existingIds = new Set(cur.map(x => x.id).filter(Boolean));
        let n = cur.length + 1;
        next = [...cur];
        for (const item of items) {
          const entry = { ...item };
          if (!entry.id) {
            while (existingIds.has(`fx-${n}`)) n++;
            entry.id = `fx-${n++}`;
          }
          existingIds.add(entry.id);
          next.push(entry);
        }
      } else if (mode === 'update') {
        const patch = expandPreset(args.effect || (Array.isArray(args.effects) ? args.effects[0] : {})) || {};
        const key = args.effectId || patch.id || patch.type;
        const idx = cur.findIndex(f => matchTarget(f, key));
        if (idx === -1) throw Object.assign(new Error(`Efeito não encontrado no clipe: "${key || ''}"`), { code: 'NOT_FOUND', statusCode: 404 });
        const prev = cur[idx];
        next = cur.map((f, i) => i === idx ? {
          ...prev,
          ...patch,
          id: prev.id,
          type: prev.type,
          params: { ...(prev.params || {}), ...(patch.params || {}) }
        } : f);
      } else if (mode === 'remove') {
        const key = args.effectId || args.effect?.id || args.effect?.type;
        next = key ? cur.filter(f => !matchTarget(f, key)) : [];
      } else if (mode === 'toggle') {
        const key = args.effectId || args.effect?.id || args.effect?.type;
        next = cur.map(f => (!key || matchTarget(f, key))
          ? { ...f, enabled: args.enabled !== undefined ? Boolean(args.enabled) : !(f.enabled !== false) }
          : f);
      } else if (mode === 'reorder') {
        const key = args.effectId || args.effect?.id || args.effect?.type;
        const from = cur.findIndex(f => matchTarget(f, key));
        if (from === -1) throw Object.assign(new Error(`Efeito não encontrado para reordenar: "${key || ''}"`), { code: 'NOT_FOUND', statusCode: 404 });
        const to = Math.max(0, Math.min(cur.length - 1, Math.round(Number(args.index) || 0)));
        next = [...cur];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
      } else {
        throw Object.assign(new Error(`Modo inválido em fx-apply: "${mode}"`), { code: 'INVALID_ARGUMENTS', statusCode: 400 });
      }

      const res = timelineEngine.applyOperations(pid, [{
        type: 'setEffects',
        clipId: args.clipId,
        effects: next
      }], {
        expectedRevision: args.expectedRevision,
        summary: args.summary || `Efeitos (${mode}) em ${args.clipId}`,
        client: context.clientName || 'mcp-client',
        transport: context.transport || 'mcp',
        tool: 'visual_pipeline'
      });
      const updatedClip = (res.timeline?.clips || []).find(c => c.id === args.clipId);
      return compactTimelineResult({
        ...res,
        effects: updatedClip?.effects || []
      }, args.includeTimeline === true);
    }

    case 'adjustment-add': {
      const beforeTl = timelineEngine.getTimeline(pid);
      const beforeIds = new Set((beforeTl?.clips || []).map(c => c.id));
      const op = {
        type: 'addAdjustmentLayer',
        ...(args.clipId ? { clipId: args.clipId } : {}),
        ...(args.trackId ? { trackId: args.trackId } : {}),
        ...(args.start !== undefined ? { start: args.start } : {}),
        ...(args.duration !== undefined ? { duration: args.duration } : {}),
        ...(args.label || args.name ? { label: args.label || args.name } : {}),
        ...(args.intensity !== undefined ? { intensity: args.intensity } : {}),
        ...(args.look ? { look: args.look } : {}),
        ...(args.color ? { color: args.color } : {}),
        ...(args.lut !== undefined ? { lut: args.lut } : {}),
        ...(Array.isArray(args.effects) ? { effects: args.effects } : {}),
        ...(args.blendMode ? { blendMode: args.blendMode } : {}),
        ...(args.mask !== undefined ? { mask: args.mask } : {}),
        ...(args.enabled !== undefined ? { disabled: !args.enabled } : {})
      };
      const res = timelineEngine.applyOperations(pid, [op], {
        expectedRevision: args.expectedRevision,
        summary: args.summary || 'Adicionar Camada de Ajuste',
        client: context.clientName || 'mcp-client',
        transport: context.transport || 'mcp',
        tool: 'visual_pipeline'
      });
      const created = (res.timeline?.clips || []).find(c => !beforeIds.has(c.id)) || null;
      return compactTimelineResult({
        ...res,
        adjustmentLayer: created
      }, args.includeTimeline === true);
    }

    case 'camera-apply': {
      const res = timelineEngine.applyOperations(pid, [{ type: 'setCamera', clipId: args.clipId, camera: args.camera }], {
        expectedRevision: args.expectedRevision, summary: args.summary || 'Editar câmera',
        client: context.clientName || 'mcp-client', transport: context.transport || 'mcp', tool: 'visual_pipeline'
      });
      const clip = res.timeline.clips.find(c => c.id === args.clipId);
      const keyframes = Object.fromEntries(Object.entries(clip?.keyframes || {}).filter(([key]) => key.startsWith('camera.')));
      return compactTimelineResult({ ...res, cameraKeyframes: keyframes }, args.includeTimeline === true);
    }

    case 'camera-presets':
      return { presets: require('../../core/timeline/camera-presets').list(pid) };

    case 'camera-preset-save':
      return { preset: require('../../core/timeline/camera-presets').save(pid, args) };

    case 'direction-context':
      return require('../../core/direction/visual-direction').context(pid, args);

    case 'direction-audition':
      return require('../../core/direction/visual-direction').audition(pid, args);

    case 'direction-list':
      return require('../../core/direction/visual-direction').list(pid);

    case 'direction-get':
      return require('../../core/direction/visual-direction').get(pid, args.auditionId);

    case 'direction-review': {
      const result = require('../../core/direction/visual-direction').finish(pid, args, {
        client: context.clientName || 'mcp-client', transport: context.transport || 'mcp', tool: 'visual_pipeline'
      });
      return compactTimelineResult(result, args.includeTimeline === true);
    }

    case 'scopes': {
      const tl = timelineEngine.getTimeline(pid);
      const t = Math.max(0, Math.min(Math.max(0, (tl?.duration || 0) - 0.001), Number(args.time) || 0));
      const w = Math.max(160, Math.min(960, Math.round(Number(args.width) || 320)));
      const still = await frameExporter.renderStill(pid, tl, t, {
        width: w,
        bypassAllVisual: Boolean(args.bypassAllVisual)
      });
      const img = still.canvas.getContext('2d').getImageData(0, 0, still.width, still.height);
      const scopes = colorPipeline.computeScopes(img, {
        maxWidth: 320,
        maxHeight: 180,
        waveformCols: 64,
        waveformRows: 32,
        vectorscopeSize: 48
      });
      const plainScope = scope => Object.fromEntries(Object.entries(scope).map(([key, value]) => [key, ArrayBuffer.isView(value) ? Array.from(value) : value]));
      return {
        ok: true,
        time: still.time,
        width: still.width,
        height: still.height,
        bypassAllVisual: Boolean(args.bypassAllVisual),
        stats: scopes.stats,
        histogram: plainScope(scopes.histogram),
        waveform: plainScope(scopes.waveform),
        vectorscope: plainScope(scopes.vectorscope)
      };
    }

    default:
      throw Object.assign(new Error(`Ação desconhecida em visual_pipeline: "${action}"`), { code: 'INVALID_ARGUMENTS', statusCode: 400 });
  }
}

module.exports = {
  executeVisualTool,
  visualActionScope,
  VISUAL_EDIT_ACTIONS,
  VISUAL_RENDER_ACTIONS
};
