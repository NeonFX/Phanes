'use strict';
/*
 * Catálogo unificado de recursos — a fonte única consultada pelo MCP (creative_catalog action=resources)
 * e pela interface manual (que chama a MESMA tool via /api/creative/creative_catalog).
 *
 * Não é um catálogo novo: cada tipo continua vindo do seu registro canônico
 *   sound              → core/sound-library (sintetizados + pacotes CC0 vendorizados)
 *   graphic            → core/graphics (componentes nativos do compositor)
 *   creative-component → assets/creative-catalog + core/professional-components (Creative Engine)
 *   composition        → composições do projeto (criadas pelo agente ou pelo usuário)
 *   font, look         → core/fonts, core/style-profiles
 *   model              → modelos opcionais (Whisper, visão) — nunca baixados sem ação explícita
 *   visual-asset       → assets/visual-library (modelos 3D, personagens animados, ícones e HDRIs CC0 embutidos)
 * e aqui só é projetado num contrato comum, com disponibilidade explicada.
 */
const fs = require('node:fs');
const path = require('node:path');

const AVAILABILITY = {
  ready: 'Pronto para usar',
  compatible: 'Compatível, não homologado — renderize e revise antes de usar em produção',
  experimental: 'Experimental',
  'missing-dependency': 'Dependência não instalada',
  'blocked-license': 'Bloqueado por licença/direitos',
  unavailable: 'Indisponível nesta instalação'
};
const KINDS = ['sound', 'graphic', 'creative-component', 'composition', 'font', 'look', 'model', 'visual-asset'];
const VISUAL_DIR = path.join(__dirname, '../../assets/visual-library');

const norm = v => String(v || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
const entry = (e) => ({ tags: [], dependencies: [], restrictions: [], formats: [], parameters: null, preview: null, version: null, installed: true, ...e, availabilityLabel: AVAILABILITY[e.availability] || e.availability });

function sounds(health) {
  const lib = require('../audio/sound-library');
  health.sound = { count: 0, packs: { ...lib.PACK_STATUS, dir: undefined }, errors: lib.PACK_STATUS.error ? [lib.PACK_STATUS.error] : [] };
  if (lib.PACK_STATUS.missingFiles) health.sound.errors.push(`${lib.PACK_STATUS.missingFiles} arquivo(s) de pacote ausente(s) na instalação`);
  return lib.listSounds().map(s => entry({
    id: s.id, kind: 'sound', category: s.category, name: s.id, description: s.use,
    tags: [s.category, s.mood, s.pack, s.source].filter(Boolean), origin: s.source === 'pack' ? s.origin : 'Phanes (síntese local)',
    sourceUrl: s.sourceUrl || null, license: s.license, version: s.source === 'pack' ? s.origin?.match(/[\d.]+$/)?.[0] || null : '1',
    availability: 'ready', duration: s.duration, variableDuration: Boolean(s.variableDuration), intensity: s.intensity, bpm: s.bpm || null, mood: s.mood || null,
    pack: s.pack || null, source: s.source,
    // Jingles são vinhetas curtas: entram no playhead como efeito, nunca como trilha de fundo.
    placement: ['music', 'ambience'].includes(s.category) ? 'background' : 'playhead',
    preview: { audio: `/api/sound-library/${encodeURIComponent(s.id)}/audio` },
    resolve: { tool: 'sound_library_place', args: { items: [{ soundId: s.id }] } }
  })).concat(localSounds(health));
}

/** Sons das bibliotecas profissionais que o usuário importou (ex.: Sonniss GDC): ficam só nesta máquina. */
function localSounds(health) {
  let items = [];
  try { items = require('../audio/sound-design-service').soundDesignService.localSounds(); } catch (e) { health.sound.errors.push(`Bibliotecas locais: ${e.message}`); return []; }
  return items.map(s => entry({
    id: s.id, kind: 'sound', category: s.category, name: s.name, description: s.context,
    tags: [s.category, s.role, 'local', s.libraryName].filter(Boolean), origin: s.libraryName || 'Biblioteca local',
    sourceUrl: s.rights?.sourceUrl || null, license: s.rights?.license?.split(' — ')[0] || 'Licença do usuário', version: null,
    availability: 'ready', duration: Math.round(s.durationMs) / 1000, variableDuration: false, intensity: Math.round((s.intensity || 0.5) * 4), bpm: null, mood: null,
    pack: s.libraryName || null, source: 'local', role: s.role, quality: s.quality, redistribution: s.rights?.redistribution ?? false,
    placement: ['music', 'ambience'].includes(s.category) ? 'background' : 'playhead',
    preview: { audio: `/api/sound-library-local/audio?id=${encodeURIComponent(s.id)}` },
    resolve: { tool: 'sound_library_place', args: { items: [{ soundId: s.id }] } }
  }));
}

function graphics(health) {
  const lib = require('../../engine/graphics');
  const list = Object.values(lib.COMPONENTS);
  health.graphic = { count: list.length, errors: [] };
  return list.map(c => entry({
    id: c.id, kind: 'graphic', category: c.category, name: c.label, description: c.description, tags: [c.category, 'nativo', 'editável'],
    origin: 'Phanes (compositor nativo)', license: 'Original', version: '1', availability: 'ready', duration: c.defaultDuration,
    parameters: Object.fromEntries(Object.entries(c.params || {}).map(([k, p]) => [k, { type: p.type, label: p.label, default: p.default, ...(p.options ? { options: p.options } : {}), ...(p.min != null ? { min: p.min } : {}), ...(p.max != null ? { max: p.max } : {}) }])),
    preview: { client: 'CSGraphics.draw' }, restrictions: ['Desenhado ao vivo pelo compositor: textos, números e cores continuam editáveis no clipe'],
    resolve: { tool: 'graphics_add', args: { component: c.id } }
  }));
}

const CREATIVE_STATE = { 'production-ready': 'ready', validated: 'ready', compatible: 'compatible', draft: 'compatible', experimental: 'experimental', 'blocked-rights': 'blocked-license' };
function creativeComponents(health, pid) {
  const { creativeEngine } = require('./creative-engine');
  let caps = null, res;
  try { caps = creativeEngine.capabilities(); } catch (e) { health['creative-component'] = { count: 0, errors: [`Creative Engine: ${e.message}`] }; return []; }
  try { res = creativeEngine.search({ projectId: pid, limit: 100000 }); } catch (e) { health['creative-component'] = { count: 0, errors: [e.message] }; return []; }
  // search pagina em 100; o catálogo inteiro é local, então lê tudo em páginas
  let items = res.items; for (let off = res.nextOffset; off != null;) { const r = creativeEngine.search({ projectId: pid, offset: off, limit: 100 }); items = items.concat(r.items); off = r.nextOffset; }
  health['creative-component'] = { count: items.length, engineAvailable: Boolean(caps.available), errors: caps.available ? [] : ['Creative Engine indisponível: Chromium ou supervisor de recursos ausente'] };
  return items.map(i => {
    let availability = i.status === 'pending-dependencies' ? 'missing-dependency' : ['blocked-license', 'blocked-rights'].includes(i.status) ? 'blocked-license' : CREATIVE_STATE[i.qualificationState] || 'compatible';
    let reason = i.status === 'pending-dependencies' ? `Requer: ${(i.dependencies || []).join(', ') || 'dependência não empacotada'}` : availability === 'blocked-license' ? (i.licenseNote || 'Licença não permite redistribuição/uso automático') : availability === 'compatible' ? 'Renderize e aprove a revisão visual antes de inserir' : null;
    if (!caps.available && availability !== 'blocked-license') { availability = 'unavailable'; reason = 'Creative Engine indisponível nesta instalação'; }
    return entry({
      id: i.id, kind: 'creative-component', category: i.purpose || i.style || 'component', name: i.name, description: i.description || i.reason || '',
      tags: i.tags || [], origin: i.provider, sourceUrl: i.source, license: i.license, version: i.version || i.commit?.slice(0, 12) || null,
      availability, reason, qualification: i.qualificationState, formats: i.formats || [], duration: i.duration, dependencies: i.dependencies || [],
      parameters: i.parameterSchema?.properties || Object.fromEntries((i.slots || []).map(s => [s.name, { type: s.type, label: s.label || s.name, maxChars: s.maxChars }])),
      restrictions: i.restrictions || [], style: i.style || null, provider: i.provider, purpose: i.purpose || null, slots: i.slots || [], sourceFile: i.sourceFile || null, status: i.status,
      resolve: { tool: 'creative_composition', args: { action: 'create', mode: 'library', componentId: i.id } }
    });
  });
}

function compositions(health, pid) {
  if (!pid) return [];
  const { creativeEngine } = require('./creative-engine');
  let list = [];
  try { list = creativeEngine.list(pid); } catch (e) { health.composition = { count: 0, errors: [e.message] }; return []; }
  health.composition = { count: list.length, errors: [] };
  return list.map(c => entry({
    id: c.id, kind: 'composition', category: c.mode, name: c.name, description: c.rationale || '', tags: [c.mode, c.review?.approved ? 'revisada' : 'a revisar', c.context?.sync ? 'sincronizada' : null].filter(Boolean),
    origin: c.createdBy ? (c.createdBy === 'desktop-user' ? 'Editor manual' : `Agente (${c.createdBy})`) : 'Projeto', license: 'Projeto', version: c.sourceHash?.slice(0, 12),
    availability: c.review?.approved && c.review.sourceHash === c.sourceHash ? 'ready' : 'compatible', reason: c.review?.approved ? null : 'Renderize e aprove a revisão antes de inserir',
    duration: c.duration, parameters: c.parameterSchema?.properties || Object.fromEntries(Object.keys(c.parameters || {}).map(k => [k, { type: typeof c.parameters[k] }])),
    rendered: Boolean(c.renderedMediaName), synced: Boolean(c.context?.sync), updatedBy: c.updatedBy || null, updatedAt: c.updatedAt,
    resolve: { tool: 'creative_composition', args: { action: 'get', compositionId: c.id } }
  }));
}

function fonts(health) {
  const { BUNDLED_FONTS, FONT_DIR } = require('../fonts');
  const out = BUNDLED_FONTS.map(f => { const ok = fs.existsSync(path.join(FONT_DIR, f.file)); return entry({ id: `${f.family}-${f.weight}`, kind: 'font', category: 'typography', name: `${f.family} ${f.weight}`, description: `Fonte empacotada (${f.file})`, tags: [f.family], origin: f.family, license: 'SIL Open Font License 1.1', availability: ok ? 'ready' : 'unavailable', reason: ok ? null : 'Arquivo de fonte ausente na instalação', installed: ok }); });
  health.font = { count: out.length, errors: out.filter(f => !f.installed).map(f => `${f.name} ausente`) };
  return out;
}

function looks(health) {
  const { LOOKS } = require('../direction/style-profiles');
  const out = Object.entries(LOOKS).map(([id, l]) => entry({ id, kind: 'look', category: 'preset', name: l.label || id, description: l.description || '', tags: ['look', 'preset'], origin: 'Phanes', license: 'Original', availability: 'ready', parameters: null }));
  health.look = { count: out.length, errors: [] };
  return out;
}

function models(health) {
  const out = [];
  try {
    const v = require('../vision/vision-models').visionStatus();
    for (const m of v.models || []) out.push(entry({ id: `vision.${m.id}`, kind: 'model', category: 'vision', name: m.id, description: m.note || m.role, origin: 'Google MediaPipe', license: m.license, availability: m.installed ? 'ready' : 'missing-dependency', reason: m.installed ? null : `Download opcional de ${m.megabytes} MB, só com autorização (Profundidade → instalar modelos)`, installed: Boolean(m.installed), sizeMB: m.megabytes }));
  } catch {}
  try {
    const w = require('../speech/whisper-model-manager');
    const installed = new Set((w.whisperModelManager.listModels?.().models || []).filter(m => m.installed || m.status === 'installed').map(m => m.id));
    for (const m of w.WHISPER_MODEL_CATALOG) out.push(entry({ id: `whisper.${m.id}`, kind: 'model', category: 'transcription', name: `Whisper ${m.name}`, description: m.description, origin: m.repoId, license: 'MIT (faster-whisper / OpenAI Whisper)', availability: installed.has(m.id) ? 'ready' : 'missing-dependency', reason: installed.has(m.id) ? null : `Download opcional ${m.sizeLabel}, só com autorização (Configurações → Transcrição)`, installed: installed.has(m.id), sizeMB: Math.round(m.sizeBytes / 1048576) }));
  } catch {}
  health.model = { count: out.length, errors: [] };
  return out;
}

/** Biblioteca visual embutida (CC0): usada dentro de composições com loadModel/environment/libraryUrl de 'creative/stage'. */
let visualCache = null;
function visualLibrary() {
  if (!visualCache) { try { visualCache = JSON.parse(fs.readFileSync(path.join(VISUAL_DIR, 'catalog.json'), 'utf8')); } catch { visualCache = { packs: [], items: [], missing: true }; } }
  return visualCache;
}
const VISUAL_USE = {
  model3d: id => `await loadModel('${id}', { parent: stage.scene, height: 1.2 })`,
  character: id => `const p = await loadModel('${id}', { parent: stage.scene, height: 1.5 }); p.userData.animate(t, 'walk')`,
  hdri: id => `await environment(stage, '${id}')`,
  icon: id => `libraryUrl('${id}.png') em <img>/drawImage/TextureLoader`
};
function visualAssets(health) {
  const lib = visualLibrary(), packs = new Map(lib.packs.map(p => [p.id, p]));
  health['visual-asset'] = { count: lib.items.length, packs: lib.packs.map(p => ({ id: p.id, name: p.name, kind: p.kind, count: p.count, license: p.license, source: p.source, sheets: p.sheets })), errors: lib.missing ? ['Biblioteca visual ausente nesta instalação'] : [] };
  return lib.items.map(i => { const p = packs.get(i.pack) || {}; return entry({
    id: i.id, kind: 'visual-asset', category: i.kind, name: i.name, description: i.description || `${p.name || i.pack}${i.animations ? ` — animações: ${i.animations.slice(0, 12).join(', ')}${i.animations.length > 12 ? '…' : ''}` : ''}`,
    tags: [...i.tags, ...String(p.themes || '').split(' ')], ownTags: i.tags, origin: p.author || i.pack, source: i.pack, license: i.license, formats: [path.extname(i.file).slice(1)], availability: 'ready',
    parameters: { use: (VISUAL_USE[i.kind] || (() => null))(i.id), file: i.file, bytes: i.bytes, ...(i.animations ? { animations: i.animations } : {}) }, preview: p.sheets?.[0] || null
  }); });
}

const LOADERS = { sound: sounds, graphic: graphics, 'creative-component': creativeComponents, composition: compositions, font: fonts, look: looks, model: models, 'visual-asset': visualAssets };

/**
 * Busca no catálogo unificado. Os mesmos filtros servem para o MCP e para a interface.
 * opts: { kind, category, query, availability, source, projectId, offset, limit, facets }
 */
function searchResources(opts = {}) {
  const kinds = opts.kind ? String(opts.kind).split(',').map(s => s.trim()).filter(k => KINDS.includes(k)) : KINDS.filter(k => k !== 'composition' || opts.projectId);
  const health = {};
  let items = [];
  for (const k of kinds) {
    try { items = items.concat(LOADERS[k](health, opts.projectId)); }
    catch (e) { health[k] = { count: 0, errors: [e.message] }; }
  }
  for (const k of kinds) if (health[k]) health[k].count = items.filter(i => i.kind === k).length;
  const facets = { kind: {}, category: {}, availability: {} };
  const count = (f, v) => { facets[f][v] = (facets[f][v] || 0) + 1; };
  // facetas: kind sobre tudo; categoria antes do filtro de categoria; disponibilidade antes do filtro de disponibilidade
  for (const i of items) count('kind', i.kind);
  if (opts.source) items = items.filter(i => i.source === opts.source || i.origin === opts.source);
  if (opts.query) {
    const terms = norm(opts.query).split(/\s+/).filter(Boolean);
    items = items.filter(i => { const hay = norm(`${i.id} ${i.name} ${i.category} ${i.description} ${i.tags.join(' ')} ${i.origin || ''}`); return terms.every(t => hay.includes(t)); });
    // biblioteca visual: o tema do pacote também casa (busca em pt), mas quem casa pelo próprio nome vem primeiro
    const own = i => { const h = norm(`${i.id} ${i.name} ${(i.ownTags || []).join(" ")}`); return terms.filter(t => h.includes(t)).length; };
    items = [...items.filter(i => i.kind !== 'visual-asset'), ...items.filter(i => i.kind === 'visual-asset').map((i, k) => [i, own(i), k]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).map(x => x[0])];
  }
  for (const i of items) count('category', `${i.kind}:${i.category}`);
  if (opts.category) { const cats = String(opts.category).split(','); items = items.filter(i => cats.includes(i.category)); }
  for (const i of items) count('availability', i.availability);
  if (opts.availability) { const av = String(opts.availability).split(','); items = items.filter(i => av.includes(i.availability)); }
  const total = items.length, offset = Math.max(0, Number(opts.offset) || 0), limit = Math.max(1, Math.min(1000, Number(opts.limit) || 200));
  return {
    version: 1, total, offset, nextOffset: offset + limit < total ? offset + limit : null, items: items.slice(offset, offset + limit), facets, health,
    availabilityLegend: AVAILABILITY,
    note: 'Fonte única: o editor manual consulta esta mesma operação. Itens "compatible" exigem render + revisão; "missing-dependency" só é instalado com autorização explícita.'
  };
}

module.exports = { searchResources, AVAILABILITY, RESOURCE_KINDS: KINDS, visualLibrary, VISUAL_DIR };
