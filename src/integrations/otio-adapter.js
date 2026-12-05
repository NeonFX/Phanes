'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { uid } = require('../core/lib/ids');
const { atomicWriteJsonSync } = require('../core/lib/atomic-fs');
const { timelineEngine } = require('../core/timeline/timeline-engine');
const { mediaService } = require('../core/media/media-service');
const { projectDir, fail } = require('../core/creative/creative-engine');
const { getToolCapabilities, runExecutable } = require('./tool-locator');
const bridge = path.join(__dirname, 'otio-bridge.py');
const python = () => process.env.CREATIVE_STUDIO_OTIO_PYTHON || getToolCapabilities().python.path;
async function status() {
  if (!python()) return { available: false, reason: 'Python is unavailable' };
  try { const result = await runExecutable(python(), [bridge, 'status'], { timeout: 15000 }); return { ...JSON.parse(result.stdout.trim()), optional: true, install: 'Install opentimelineio in a separate environment and configure CREATIVE_STUDIO_OTIO_PYTHON. No auto-install or model download.' }; }
  catch (e) { return { available: false, optional: true, reason: e.message }; }
}
async function exportTimeline(pid) {
  if (!(await status()).available) fail('OTIO_UNAVAILABLE', 'Optional OpenTimelineIO Python environment is not configured', 503);
  const timeline = timelineEngine.getTimeline(pid), paths = projectDir(pid), mediaPaths = {};
  for (const clip of timeline.clips) if (clip.mediaName && !mediaPaths[clip.mediaName]) mediaPaths[clip.mediaName] = mediaService.resolveMediaFile(pid, clip.mediaName);
  const name = `${pid}-${timeline.revision}-${uid('otio')}.otio`, outputPath = path.join(paths.exports, name);
  const warnings = ['Phanes sources, transforms, masks, captions, graphics, audio levels, transitions and keyframes are preserved as metadata. Other editors may not interpret them. Use the native full project ZIP to preserve all editing behavior.'];
  if (timeline.clips.some(c => !c.mediaName)) warnings.push('Native text/graphics have MissingReference plus complete Phanes metadata; no claim of pixel-identical appearance in other editors.');
  const request = path.join(paths.analysis, `${uid('otio-request')}.json`);
  atomicWriteJsonSync(request, { name: pid, timeline, mediaPaths, outputPath, warnings });
  try { const result = await runExecutable(python(), [bridge, request], { timeout: 60000 }); return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)); }
  finally { fs.rmSync(request, { force: true }); }
}
module.exports = { status, exportTimeline };
