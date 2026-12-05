'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { mediaService, computeFileSha256 } = require('../media/media-service');
const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
const { projectDir, readJson, fail, sha } = require('../creative/creative-engine');
const fileOf = pid => path.join(projectDir(pid).analysis, 'reference-directions.json');
class ReferenceDirection {
  list(pid) { return readJson(fileOf(pid), { version: 1, profiles: [] }); }
  async inspect(pid, input) {
    const media = (await mediaService.listMedia(pid)).find(m => m.name === input.mediaName);
    if (!media?.video) fail('REFERENCE_NOT_FOUND', 'Import a local reference video into the project first');
    const record = mi.loadRecord(pid, media.name);
    const evidence = { mediaName: media.name, duration: media.duration, width: media.width, height: media.height, fps: media.fps, sha256: await computeFileSha256(mediaService.resolveMediaFile(pid, media.name)), analyzed: Boolean(record), visual: record ? mi.visualEvents(pid, media.name) : null, audio: record ? mi.audioEvents(pid, media.name) : null };
    const times = (input.times || [Math.min(media.duration / 4, 5), media.duration / 2, Math.max(0, media.duration - 2)]).slice(0, 6);
    const frames = [];
    for (const time of times) {
      if (!Number.isFinite(time) || time < 0 || time >= media.duration) fail('INVALID_RANGE', 'Reference frame outside the video');
      const frame = await mi.extractFrame(pid, media.name, time, 640); frames.push({ time, file: typeof frame === 'string' ? frame : frame.file || frame.path });
    }
    return { evidence, frames, next: 'The core measures events and supplies frames. The external agent describes typography, palette, narrative, camera, rhythm and sound with timestamped observations, then saves an original direction profile. Do not copy protected scenes, identities or audio.' };
  }
  /** Ritmo medido (não opinião): duração dos planos a partir dos cortes detectados na análise visual. */
  async measure(pid, input = {}) {
    const media = (await mediaService.listMedia(pid)).find(m => m.name === input.mediaName);
    if (!media?.video) fail('REFERENCE_NOT_FOUND', 'Import a local reference video into the project first');
    if (!mi.loadRecord(pid, media.name)?.visual) fail('ANALYSIS_REQUIRED', 'Run creative_reference action=analyze first (scene detection)');
    const start = Math.max(0, +input.start || 0), end = Math.min(media.duration, +input.end || media.duration);
    const scenes = mi.visualEvents(pid, media.name, { start, end, types: ['scene'], limit: 600 }).events.map(e => ({ start: Math.max(start, e.start), end: Math.min(end, e.end) })).filter(e => e.end - e.start > 0.04);
    const lens = scenes.map(e => e.end - e.start).sort((a, b) => a - b);
    if (!lens.length) fail('NO_SCENES', 'No detected shots in range');
    const r = v => Math.round(v * 100) / 100, q = p => lens[Math.min(lens.length - 1, Math.floor(lens.length * p))];
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
    return { mediaName: media.name, range: { start, end }, method: 'scene changes from the cached visual analysis (near-identical reframes can be undercounted)', shots: lens.length, cutsPerMinute: r(lens.length / ((end - start) / 60)), shotSeconds: { mean: r(mean), median: r(q(0.5)), p10: r(q(0.1)), p90: r(q(0.9)), max: r(lens[lens.length - 1]) }, firstCut: r(scenes[0].end - start), rhythm: { shotMean: [r(Math.max(0.4, q(0.25))), r(Math.max(mean, q(0.75)))], shotMax: r(Math.max(q(0.9) * 1.25, lens[lens.length - 1])), firstCutMax: r(Math.max(0.6, scenes[0].end - start + 0.3)) } };
  }
  async save(pid, input) {
    const media = (await mediaService.listMedia(pid)).find(m => m.name === input.mediaName);
    if (!media) fail('REFERENCE_NOT_FOUND', 'Reference media unavailable');
    const observations = input.observations;
    if (!Array.isArray(observations) || !observations.length || observations.length > 100) fail('OBSERVATIONS_REQUIRED', 'Provide timestamped observations from actual inspection');
    for (const o of observations) if (!Number.isFinite(o.start) || !Number.isFinite(o.end) || o.start < 0 || o.end < o.start || o.end > media.duration || !o.observation || !o.technique || !['visual', 'audio', 'narrative', 'rhythm'].includes(o.kind)) fail('INVALID_OBSERVATION', 'Each observation needs a valid interval, kind, observation and reusable technique');
    if (!input.direction || !input.reviewer) fail('DIRECTION_REQUIRED', 'State the original direction and inspecting agent');
    const data = this.list(pid);
    const profile = { id: uid('reference'), mediaName: media.name, referenceHash: await computeFileSha256(mediaService.resolveMediaFile(pid, media.name)), name: String(input.name || 'Direção derivada de referência').slice(0, 160), reviewer: String(input.reviewer).slice(0, 120), observations, direction: input.direction, measured: input.measured === false ? null : await this.measure(pid, { mediaName: media.name }).catch(() => null), createdAt: new Date().toISOString(), judgment: 'External agent observations, not measured retention or predicted engagement', rights: 'Techniques only; no transfer of source asset/brand/music rights' }; data.profiles.push(profile); atomicWriteJsonSync(fileOf(pid), data); return { ok: true, profile };
  }
}
Object.assign(ReferenceDirection.prototype, require('./reference-blueprint').blueprintMethods);
module.exports = { referenceDirection: new ReferenceDirection() };
