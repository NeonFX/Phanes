'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { storage, uid, atomicWriteJsonSync } = require('../storage');
const { timelineEngine } = require('./timeline-engine');
const { FIELDS } = require('../../engine/director-camera');

const location = pid => path.join(storage.projectPaths(pid).analysis, 'direction', 'camera-presets.json');

function list(pid) {
  const file = location(pid);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

function save(pid, { clipId, name, expectedRevision }) {
  const title = String(name || '').trim().slice(0, 90);
  if (!title) throw new Error('Dê um nome ao movimento');
  const timeline = timelineEngine.getTimeline(pid);
  if (expectedRevision !== undefined && expectedRevision !== timeline.revision) throw new Error('A timeline mudou. Confira a câmera e salve novamente.');
  const clip = timeline.clips.find(c => c.id === clipId);
  if (!clip) throw new Error('Clipe de câmera não encontrado');
  const { width, height } = timeline.settings;
  const factors = { panX: width, panY: height };
  const channels = {};
  for (const key of Object.keys(FIELDS)) {
    const keys = clip.keyframes?.[`camera.${key}`];
    if (keys?.length) channels[key] = keys.map(({ t, v, e }) => ({ u: t / clip.duration, v: v / (factors[key] || 1), e }));
  }
  if (!Object.keys(channels).length) throw new Error('Aplique ou crie keyframes de câmera primeiro');
  const item = { id: uid('camera'), name: title, duration: clip.duration, channels };
  const prev = list(pid), file = location(pid);
  if (prev.length >= 64) throw new Error('O projeto alcançou o limite de movimentos salvos');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteJsonSync(file, [item, ...prev]);
  return item;
}

function keys(pid, presetId, spec, clip, { width, height }) {
  const item = list(pid).find(row => row.id === presetId);
  if (!item) throw new Error('Movimento salvo não encontrado no projeto');
  const start = Math.min(clip.duration - 0.001, Math.max(0, Number(spec.start) || 0));
  const duration = Math.max(0.001, Math.min(clip.duration - start, Number(spec.duration) || item.duration));
  const amount = Math.max(0, Math.min(2, Number(spec.intensity ?? 100) / 100));
  const factors = { panX: width, panY: height };
  return Object.fromEntries(Object.entries(FIELDS).map(([name, [, , neutral]]) => [
    `camera.${name}`, (item.channels[name] || []).map(({ u, v, e }) => ({
      t: start + u * duration, v: neutral + (v * (factors[name] || 1) - neutral) * amount, e: spec.easing || e
    }))
  ]));
}

module.exports = { list, save, keys };
