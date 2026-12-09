'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { getAppDataDir, runExecutable } = require('../../integrations/tool-locator');
const { storage, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('./media-service');
const compositor = require('../../engine/compositor');

const captureIdPattern = /^[a-f0-9]{32}$/;
const imports = new Set();
const clamp = (n, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));
const fail = (code, message, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };
const read = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};

function capturePaths(pid, id) {
  if (!storage.getProject(pid)) fail('SCREEN_PROJECT', 'Projeto não encontrado.', 404);
  if (!captureIdPattern.test(id || '')) fail('SCREEN_ID', 'Identificador de gravação inválido.');
  const native = path.join(getAppDataDir(), 'screen-studio', id);
  const project = storage.projectPaths(pid);
  const analysis = path.join(project.analysis, 'screen-studio');
  return { native, project, analysis, receipt: path.join(analysis, `${id}.json`) };
}

function ready(pid, id) {
  const loc = capturePaths(pid, id);
  const manifest = read(path.join(loc.native, 'capture.json'));
  if (!manifest || manifest.id !== id || manifest.projectId !== pid || manifest.version !== 1 ||
    !Array.isArray(manifest.segments) || manifest.segments.length < 1 || manifest.segments.length > 32) {
    fail('SCREEN_NOT_READY', 'Esta gravação ainda não foi finalizada neste projeto.', 404);
  }
  if (manifest.segments.some((row, i) => row.number !== i + 1 || !(row.elapsedSeconds >= 0 && row.elapsedSeconds <= 3700))) {
    fail('SCREEN_MANIFEST', 'Segmentos de gravação inválidos.');
  }
  return { ...loc, manifest };
}

function recordings(pid) {
  if (!storage.getProject(pid)) fail('SCREEN_PROJECT', 'Projeto não encontrado.', 404);
  const analysis = path.join(storage.projectPaths(pid).analysis, 'screen-studio');
  const rows = fs.existsSync(analysis) ? fs.readdirSync(analysis).filter(name => captureIdPattern.test(name.slice(0, -5)) && name.endsWith('.json')) : [];
  return rows.map(name => read(path.join(analysis, name))).filter(Boolean).sort((a, b) => b.id.localeCompare(a.id)).slice(0, 40).map(rec => ({
    ...rec, segments: rec.segments.map(({ telemetry, ...segment }) => ({ ...segment, eventCount: telemetry.move + telemetry.click + telemetry.scroll }))
  }));
}

function pending(pid) {
  const root = path.join(getAppDataDir(), 'screen-studio');
  if (!storage.getProject(pid)) fail('SCREEN_PROJECT', 'Projeto não encontrado.', 404);
  const analysis = path.join(storage.projectPaths(pid).analysis, 'screen-studio');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && captureIdPattern.test(d.name) && !fs.existsSync(path.join(analysis, `${d.name}.json`)))
    .sort((a, b) => b.name.localeCompare(a.name)).slice(0, 60).flatMap(d => {
      const m = read(path.join(root, d.name, 'capture.json'));
      return m?.projectId === pid ? [{ id: d.name, segments: m.segments.length, warning: m.warning }] : [];
    });
}

async function videoProbe(file) {
  const { stdout } = await runExecutable('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,start_time,duration,width,height:format=start_time,duration', '-of', 'json', file], { timeout: 12000 });
  const data = JSON.parse(stdout), videos = data.streams.filter(s => s.codec_type === 'video'), audio = data.streams.find(s => s.codec_type === 'audio');
  if (!videos.length || !(Number(data.format?.duration) > .02)) fail('SCREEN_INVALID_VIDEO', 'O segmento não contém vídeo utilizável.');
  const first = stream => Number.isFinite(Number(stream?.start_time)) ? Number(stream.start_time) : null;
  return { videos, audio, first, duration: Number(data.format.duration) };
}

async function exportStream(input, output, mapping) {
  const temp = output.replace(/\.mp4$/, '.part.mp4');
  if (fs.existsSync(output)) return videoProbe(output);
  try {
    await runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, ...mapping, '-c', 'copy', '-movflags', '+faststart', temp],
      { timeout: 240000 });
    const info = await videoProbe(temp);
    fs.renameSync(temp, output);
    return info;
  } finally { fs.rmSync(temp, { force: true }); }
}

async function telemetryFile(input, destination, offset, duration) {
  const totals = { move: 0, click: 0, scroll: 0 };
  if (!fs.existsSync(input)) return totals;
  const temp = destination + '.tmp';
  const stream = fs.createWriteStream(temp);
  const finished = once(stream, 'finish');
  finished.catch(() => {});
  const lineReader = createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
  try {
    for await (const line of lineReader) {
      if (!line || line.length > 1000) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!['move', 'left', 'right', 'scroll', 'scroll-x'].includes(row.kind) ||
        ![row.t, row.x, row.y, row.width, row.height, row.dpi].every(Number.isFinite) || row.x < 0 || row.x > 1 || row.y < 0 || row.y > 1) continue;
      const t = row.t - offset;
      if (t < 0 || t > duration) continue;
      const event = { t, x: row.x, y: row.y, kind: row.kind, width: row.width, height: row.height, dpi: row.dpi, delta: Number(row.delta) || 0 };
      if (!stream.write(JSON.stringify(event) + '\n')) await once(stream, 'drain');
      totals[row.kind === 'move' ? 'move' : row.kind.startsWith('scroll') ? 'scroll' : 'click']++;
    }
    stream.end();
    await finished;
    fs.renameSync(temp, destination);
    return totals;
  } finally { stream.destroy(); lineReader.close(); fs.rmSync(temp, { force: true }); }
}

async function importRecording(pid, args) {
  const id = args.captureId, loc = ready(pid, id), prior = read(loc.receipt);
  if (prior) return { ...prior, alreadyImported: true };
  if (imports.has(id)) fail('SCREEN_IMPORT_BUSY', 'A gravação já está sendo importada.', 409);
  const before = timelineEngine.getTimeline(pid);
  if (!args.expectedRevision || args.expectedRevision !== before.revision) fail('REVISION_CONFLICT', 'A timeline mudou. Atualize o editor antes de importar.', 409);
  const start = Number(args.start ?? loc.manifest.insertAt ?? before.duration);
  if (!(start >= 0 && start <= 86400)) fail('SCREEN_START', 'Posição de inserção inválida.');
  imports.add(id);
  fs.mkdirSync(loc.analysis, { recursive: true });
  try {
    let cursor = start;
    const segments = [];
    const mainTrack = `screen-${id.slice(-12)}`;
    const camTrack = `cam-${id.slice(-12)}`;
    for (const segment of loc.manifest.segments) {
      const n = segment.number;
      const raw = path.join(loc.native, `segment-${n}.mkv`);
      const source = await videoProbe(raw);
      const front = source.videos[0], camera = source.videos[1];
      const firstVideo = source.first(front) || 0;
      const firstAudio = source.first(source.audio);
      const baseline = Math.max(0, Math.min(firstVideo, firstAudio ?? firstVideo));
      const mediaName = `screen_${id}_${n}.mp4`;
      const screen = await exportStream(raw, path.join(loc.project.raw, mediaName), ['-map', '0:v:0', '-map', '0:a:0?']);
      const screenDuration = screen.duration;
      const telemetryPath = path.join(loc.analysis, `${id}-${n}.ndjson`);
      const telemetry = await telemetryFile(path.join(loc.native, `segment-${n}.ndjson`), telemetryPath, baseline, screenDuration);
      const screenClipId = `${mainTrack}-${n}`;
      const firstCamera = camera ? source.first(camera) : null;
      const captureStart = Math.max(0, Math.min(baseline, firstCamera ?? baseline));
      const screenStart = cursor + baseline - captureStart;
      let webcam = null;
      if (camera) {
        const cameraName = `webcam_${id}_${n}.mp4`;
        const camMedia = await exportStream(raw, path.join(loc.project.raw, cameraName), ['-map', '0:v:1', '-an']);
        const delay = Math.max(0, (firstCamera ?? baseline) - captureStart);
        webcam = { name: cameraName, duration: camMedia.duration, delay, start: cursor + delay, clipId: `${camTrack}-${n}` };
      }
      segments.push({ number: n, start: screenStart, screenClipId, mediaName, duration: screenDuration, width: front.width, height: front.height,
        firstVideo, firstAudio, timestampOrigin: baseline, audioOffset: firstAudio === null ? null : firstAudio - firstVideo, bounds: segment.bounds, dpi: segment.dpi, telemetry, webcam });
      cursor += Math.max(screenDuration + baseline - captureStart, webcam ? webcam.duration + webcam.delay : 0);
    }
    await mediaService.listMedia(pid);
    const hasCamera = segments.some(s => s.webcam);
    const ops = [
      { type: 'addTrack', trackId: mainTrack, kind: 'video', name: 'Captura de tela', index: 3 },
      ...(hasCamera ? [{ type: 'addTrack', trackId: camTrack, kind: 'video', name: 'Webcam', index: 2 }] : [])
    ];
    const polishKey = args.polishPreset && compositor.SCREEN_STUDIO_PRESETS?.[args.polishPreset] ? args.polishPreset : null;
    const polish = polishKey ? compositor.SCREEN_STUDIO_PRESETS[polishKey] : null;
    for (const s of segments) {
      ops.push({ type: 'addMedia', trackId: mainTrack, clipId: s.screenClipId, mediaName: s.mediaName, start: s.start, duration: s.duration,
        transform: polish ? { fit: 'contain', scale: polish.scale } : { fit: 'contain' },
        ...(polish ? {
          fill: polish.fill,
          video: { radius: polish.radius, shadow: polish.shadow, borderWidth: polish.borderWidth, borderColor: polish.borderColor }
        } : {}),
        label: `Tela · trecho ${s.number}` });
      if (s.webcam) {
        const settings = before.settings;
        const pip = (args.webcamPip ?? loc.manifest.webcamPip) !== false;
        ops.push({ type: 'addMedia', trackId: camTrack, clipId: s.webcam.clipId, mediaName: s.webcam.name, start: s.webcam.start,
          duration: s.webcam.duration, transform: pip ? { scale: .23, x: settings.width * .33, y: settings.height * .33, fit: 'contain' } : { opacity: 0 },
          label: `Webcam · trecho ${s.number}`, audio: { muted: true }, ...(pip ? { video: { radius: 15, borderWidth: 2, shadow: .6 } } : {}) });
      }
    }
    const current = timelineEngine.getTimeline(pid);
    const alreadyAdded = segments.every(s => current.clips.some(c => c.id === s.screenClipId && c.mediaName === s.mediaName));
    const changed = alreadyAdded ? current : timelineEngine.applyOperations(pid, ops, {
      expectedRevision: args.expectedRevision, client: 'desktop-user', transport: 'web', tool: 'screen_studio', summary: 'Importar gravação do Screen Studio'
    });
    const receipt = { version: 1, id, sourceKind: loc.manifest.sourceKind, revision: changed.revision, clock: loc.manifest.clock,
      captureCursor: loc.manifest.captureCursor, scriptId: String(loc.manifest.scriptId || '').match(/^[\w-]{1,90}$/)?.[0] || null,
      segments, warning: loc.manifest.warning, at: new Date().toISOString() };
    atomicWriteJsonSync(loc.receipt, receipt);
    let analysis;
    if ((args.transcribe ?? loc.manifest.transcribe) === true) {
      try { analysis = await require('../vision/media-intelligence-service').mediaIntelligenceService.startAnalysis(pid, { mediaNames: segments.map(s => s.mediaName),
        transcribe: true, localFilesOnly: true, whisperModel: require('../lib/desktop-settings').getDesktopSettings().whisperDefaultModel }); }
      catch (error) { analysis = { error: error.message }; }
    }
    require('../project/change-feed').publish(pid, 'creative', { kind: 'screen-import', captureId: id });
    return { ...receipt, analysis };
  } finally { imports.delete(id); }
}

async function eventsFor(pid, id, segment) {
  const loc = capturePaths(pid, id);
  const rows = read(loc.receipt)?.segments;
  if (!rows?.some(row => row.number === segment)) fail('SCREEN_SEGMENT', 'Segmento de gravação não encontrado.', 404);
  const file = path.join(loc.analysis, `${id}-${segment}.ndjson`);
  if (!fs.existsSync(file)) return [];
  const events = [];
  const reader = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of reader) if (line) events.push(JSON.parse(line));
  return events;
}

async function telemetry(pid, args) {
  const all = await eventsFor(pid, args.captureId, args.segment ?? 1);
  const from = args.start ?? 0, end = args.end ?? Infinity;
  const matches = all.filter(p => p.t >= from && p.t <= end && (!args.eventKind || p.kind === args.eventKind));
  const offset = args.offset ?? 0;
  const rows = matches.slice(offset, offset + 400);
  return { events: rows, count: matches.length, nextOffset: offset + rows.length < matches.length ? offset + rows.length : null };
}

function pose(clip, timeline, event, local, zoom) {
  const { width, height } = timeline.settings;
  const st = compositor.evalState(timeline, { clip, localT: local }, false);
  const box = compositor.mediaBox(clip, { width: clip.mediaWidth || event.width, height: clip.mediaHeight || event.height }, width, height);
  const dx = Math.max(0, (box.bw * st.scale * zoom - width) / 2);
  const dy = Math.max(0, (box.bh * st.scale * zoom - height) / 2);
  return { u: local / clip.duration, zoom, x: clamp((.5 - event.x) * box.bw * st.scale * zoom - st.x, -dx, dx) / width,
    y: clamp((.5 - event.y) * box.bh * st.scale * zoom - st.y, -dy, dy) / height, easing: 'ease-in-out' };
}

async function zoom(pid, args, who) {
  const loc = capturePaths(pid, args.captureId), rec = read(loc.receipt);
  const selected = rec?.segments.find(s => s.number === (args.segment ?? 1));
  if (!selected) fail('SCREEN_SEGMENT', 'Capture ou importe o segmento antes de criar movimentos.');
  const timeline = timelineEngine.getTimeline(pid);
  if (!args.expectedRevision || args.expectedRevision !== timeline.revision) fail('REVISION_CONFLICT', 'A revisão da timeline mudou.', 409);
  const clip = timeline.clips.find(c => c.id === (args.clipId || selected.screenClipId) && c.mediaName === selected.mediaName);
  if (!clip) fail('SCREEN_CLIP', 'Selecione um clipe do segmento capturado.');
  if (clip.locked || timeline.tracks.find(t => t.id === clip.trackId)?.locked) fail('SCREEN_CLIP', 'O clipe ou a faixa está travada.', 409);
  if (!args.replace && (clip.cameraMove || Object.keys(clip.keyframes || {}).some(k => k.startsWith('camera.')))) fail('SCREEN_CAMERA_EXISTS', 'Já há keyframes de câmera neste clipe.', 409);
  const all = await eventsFor(pid, args.captureId, selected.number);
  const from = compositor.sourceTime(clip, 0), to = compositor.sourceTime(clip, clip.duration);
  const amount = clamp(args.zoom ?? 1.32, 1.05, 2.5);
  const mode = args.screenMode || 'click';
  const selectedEvents = all.filter(e => e.t >= from && e.t < to && (mode === 'follow' ? e.kind === 'move' : e.kind === 'left' || e.kind === 'right' || e.kind === 'scroll'));
  const motions = [];
  let last = -Infinity;
  for (const event of selectedEvents) {
    const local = compositor.localTimeForSource(clip, event.t);
    if (local - last < (mode === 'follow' ? Math.max(.32, clip.duration / 165) : 1.6)) continue;
    motions.push({ event, local });
    last = local;
    if (motions.length >= (mode === 'follow' ? 165 : 44)) break;
  }
  if (!motions.length) fail('SCREEN_EVENTS', 'Não há eventos utilizáveis neste trecho.');
  const easingName = args.zoomCurve === 'snappy' ? 'ease-out' : args.zoomCurve === 'spring' ? 'back-out' : 'ease-in-out';
  const neutral = local => ({ u: clamp(local / clip.duration), x: 0, y: 0, zoom: 1, easing: easingName });
  const poses = [neutral(0)];
  for (const { event, local } of motions) {
    if (mode === 'follow') poses.push({ ...pose(clip, timeline, event, local, amount), easing: easingName });
    else {
      const begin = Math.max(0, local - .30), settle = Math.min(clip.duration, local + .14);
      poses.push(neutral(begin), { ...pose(clip, timeline, event, settle, amount), easing: easingName },
        { ...pose(clip, timeline, event, Math.min(clip.duration, settle + .58), amount), easing: easingName },
        neutral(Math.min(clip.duration, settle + .98)));
    }
  }
  poses.push(neutral(clip.duration));
  const ops = [{ type: 'setCamera', clipId: clip.id, camera: { poses: [...new Map(poses.map(p => [p.u, p])).values()] } }];
  if (args.highlight === true && mode !== 'follow') {
    for (const { event, local } of motions) {
      if (local + .3 > clip.duration) continue;
      const st = pose(clip, timeline, event, local, amount);
      const box = compositor.mediaBox(clip, { width: selected.width, height: selected.height }, timeline.settings.width, timeline.settings.height);
      const x = clamp(.5 + st.x + (event.x - .5) * box.bw * amount / timeline.settings.width, .06, .94);
      const y = clamp(.5 + st.y + (event.y - .5) * box.bh * amount / timeline.settings.height, .06, .94);
      ops.push({ type: 'addGraphic', component: 'highlight-box', start: clip.start + local, duration: Math.min(.85, clip.duration - local),
        params: { mode: 'spotlight', rect: { x: x - .055, y: y - .04, w: .11, h: .08 }, dim: .44 }, label: 'Destaque de clique' });
    }
  }
  const result = timelineEngine.applyOperations(pid, ops, { ...who, expectedRevision: args.expectedRevision, tool: 'visual_pipeline', summary: 'Aplicar movimentos do cursor à captura' });
  return { revision: result.revision, clipId: clip.id, events: motions.length, keyframes: poses.length, highlights: ops.length - 1 };
}

module.exports = { pending, recordings, importRecording, telemetry, zoom };
