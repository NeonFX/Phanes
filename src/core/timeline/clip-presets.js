'use strict';
/**
 * Presets de clipe: o visual de um clipe (cor, efeitos, animação, estilo de texto, borda, máscara, áudio…)
 * guardado com nome para reaplicar em qualquer projeto.
 *
 * - Ficam na pasta de armazenamento (presets/clip-presets.json), fora dos projetos.
 * - Cada preset guarda as propriedades copiadas (src) e os grupos escolhidos ao salvar. Aplicar é a operação
 *   applyPreset da timeline: uma entrada no histórico, igual para a interface e para o agente.
 * - Velocidade e keyframes não entram: dependem da duração do clipe de origem e não são "visual".
 */
const fs = require('node:fs');
const path = require('node:path');
const { STORAGE_ROOT } = require('../lib/storage-paths');
const { uid, safeId } = require('../lib/ids');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');

const DIR = path.join(STORAGE_ROOT, 'presets');
const FILE = path.join(DIR, 'clip-presets.json');
const MAX = 200;
const CROP = ['cropTop', 'cropBottom', 'cropLeft', 'cropRight'];
/** Grupo → como tirar do clipe de origem. Os mesmos ids do painel "Colar propriedades". */
const GROUPS = {
  look: s => (s.color && Object.keys(s.color).length ? { color: s.color } : null),
  effects: s => (Array.isArray(s.effects) && s.effects.length ? { effects: s.effects } : null),
  anim: s => (s.animation ? { animation: s.animation } : null),
  text: s => (s.style && Object.keys(s.style).length ? { style: s.style } : null),
  border: s => { if (!s.video) return null; const v = { ...s.video }; delete v.stabilize; return Object.keys(v).length ? { video: v } : null; },
  mask: s => (s.mask ? { mask: s.mask } : null),
  key: s => (s.chromaKey ? { chromaKey: s.chromaKey } : null),
  blend: s => (s.blendMode && s.blendMode !== 'normal' ? { blendMode: s.blendMode } : null),
  audio: s => (s.audio ? { audio: s.audio } : null),
  frame: s => { const t = Object.fromEntries(Object.entries(s.transform || {}).filter(([k]) => !CROP.includes(k))); return Object.keys(t).length ? { transform: t } : null; },
  crop: s => { const t = Object.fromEntries(Object.entries(s.transform || {}).filter(([k]) => CROP.includes(k))); return Object.keys(t).length ? { transform: t } : null; }
};
const GROUP_IDS = Object.keys(GROUPS);

const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const clone = o => JSON.parse(JSON.stringify(o));
function db() { try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); return Array.isArray(d.presets) ? d : { presets: [] }; } catch { return { presets: [] }; } }
function saveDb(d) { fs.mkdirSync(DIR, { recursive: true }); atomicWriteJsonSync(FILE, d); }

/** O que o preset aplica, grupo a grupo, já reduzido ao que foi escolhido. */
function contents(src, groups) {
  const out = {};
  for (const g of groups) {
    const part = GROUPS[g] && GROUPS[g](src);
    if (!part) continue;
    for (const [k, v] of Object.entries(part)) out[k] = k === 'transform' ? { ...(out.transform || {}), ...v } : v;
  }
  return out;
}

function view(p) { return { id: p.id, name: p.name, kind: p.kind, groups: p.groups, createdAt: p.createdAt }; }
function list() { return db().presets.map(view); }

function find(ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  const all = db().presets;
  return all.find(p => p.id === key) || all.find(p => p.name.toLowerCase() === key.toLowerCase()) || null;
}

/** input: { name, kind, src (propriedades do clipe), groups? }. Mesmo nome substitui o preset existente. */
function save(input = {}) {
  const name = String(input.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!name) fail('PRESET_NAME_REQUIRED', 'Dê um nome ao preset');
  if (!input.src || typeof input.src !== 'object') fail('PRESET_EMPTY', 'O preset precisa das propriedades de um clipe');
  const asked = Array.isArray(input.groups) && input.groups.length ? input.groups.filter(g => GROUP_IDS.includes(g)) : GROUP_IDS.filter(g => g !== 'frame' && g !== 'crop');
  const src = clone(input.src);
  const groups = asked.filter(g => GROUPS[g](src));
  if (!groups.length) fail('PRESET_EMPTY', 'Este clipe está com tudo no padrão: não há o que salvar');
  const props = contents(src, groups);
  if (JSON.stringify(props).length > 400000) fail('PRESET_TOO_LARGE', 'O preset ficou grande demais');
  const d = db();
  const prev = d.presets.find(p => p.name.toLowerCase() === name.toLowerCase());
  if (!prev && d.presets.length >= MAX) fail('PRESET_LIMIT', `Limite de ${MAX} presets`);
  const preset = { id: prev?.id || uid('pst'), name, kind: ['video', 'audio', 'text', 'image', 'graphic'].includes(input.kind) ? input.kind : 'video', groups, props, createdAt: prev?.createdAt || new Date().toISOString() };
  d.presets = d.presets.filter(p => p.id !== preset.id).concat(preset).sort((a, b) => a.name.localeCompare(b.name, 'pt'));
  saveDb(d);
  return view(preset);
}

function remove(id) {
  const d = db();
  const key = safeId(String(id || ''));
  if (!d.presets.some(p => p.id === key)) fail('PRESET_NOT_FOUND', 'Preset não encontrado', 404);
  d.presets = d.presets.filter(p => p.id !== key);
  saveDb(d);
  return { removed: key };
}

/** O que do preset cabe neste clipe: nada visual em clipe de áudio, estilo de texto só em texto e legenda. */
function propsFor(preset, clip, { audioTrack = false } = {}) {
  const p = preset.props || {};
  const audioOnly = clip.type === 'audio' || audioTrack;
  const isText = clip.type === 'text' || clip.type === 'caption';
  const out = {};
  if (!audioOnly) {
    for (const k of ['color', 'effects', 'animation', 'video', 'mask', 'chromaKey', 'blendMode']) if (p[k] !== undefined) out[k] = clone(p[k]);
    if (p.transform) out.transform = { ...(clip.transform || {}), ...clone(p.transform) };
    if (isText && p.style) out.style = clone(p.style);
  }
  if (p.audio && !isText && clip.type !== 'graphic' && clip.mediaName) out.audio = clone(p.audio);
  return out;
}

module.exports = { clipPresets: { list, find, save, remove, propsFor, GROUP_IDS } };
