'use strict';

/**
 * Perfis de estilo de edição: manifestos completos (ritmo, cortes, câmera, legendas, tipografia,
 * paleta, gráficos, transições, B-roll, áudio e regras editoriais), não presets isolados.
 *
 * - Quatro perfis embarcados; perfis personalizados por workspace (db/style-profiles/<ws>.json).
 * - "extends" combina perfis (mesclados em ordem; o último vence) e "overrides" ajusta campos.
 * - O perfil orienta o agente e fornece valores padrão às operações; não toma decisões: quais
 *   componentes usar em cada cena continua sendo escolha do agente (o manifesto lista o repertório
 *   e os limites de densidade, não uma sequência fixa).
 *
 * Os números de ritmo/legenda/mixagem partem do playbook do Herk Edit Kit (medições de reels
 * reais, licença MIT) e foram adaptados para fala em português e para vídeos longos.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, DB_DIR, safeId } = require('./storage');

const clone = o => JSON.parse(JSON.stringify(o));
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, over) {
  if (!isObj(over)) return over === undefined ? clone(base) : clone(over);
  const out = isObj(base) ? clone(base) : {};
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : clone(v);
  }
  return out;
}

/* ------------------------------------------------------------------ base comum */

const BASE = {
  version: 1,
  formats: ['16:9'],
  pacing: {
    targetShotSeconds: [2.5, 7],
    maxShotSeconds: 14,
    maxPauseSeconds: 0.35,
    naturalBeatSeconds: [0.2, 0.45],
    firstSpeechWithin: 0.6,
    trimPauses: true,
    removeFillers: 'safe',
    removeRetakes: true,
    jlCuts: { use: true, offset: 0.3, maxPerMinute: 3 }
  },
  camera: { punchIn: { perMinute: 1.5, intensity: 0.35 }, pushIn: { use: true, intensity: 0.25 }, kenBurnsOnStills: true },
  captions: {
    mode: 'transcript', kinetic: 'highlight', maxWords: 7, maxChars: 40, uppercase: false, position: 'lower',
    fontFamily: 'Inter', fontSize: 52, bold: true, color: '#FFFFFF', activeColor: 'accent',
    box: { color: '#111214', opacity: 0.78, borderColor: '#FFFFFF', borderOpacity: 0.16, borderWidth: 1.5, radius: 12, padding: 18 },
    emphasisRatio: 0.08
  },
  typography: { display: 'Inter', serif: 'EB Garamond', mono: 'JetBrains Mono' },
  palette: { ink: '#F4F1EA', inkSoft: '#C9C4B8', panel: '#141416', panelOpacity: 0.86, accent: '#E8B04B', accent2: '#5FB49C', negative: '#E0614A', positive: '#8BC34A', radius: 14 },
  graphics: { intensity: 'medium', maxPerMinute: 4, minGapSeconds: 4, preferred: [], avoid: [], title: 'title-cinematic', chapter: 'chapter-card', lowerThird: true },
  transitions: { default: 'cut', allowed: ['dissolve', 'blurdissolve'], maxPerMinute: 2, duration: 0.4 },
  broll: { use: 'supporting', maxSeconds: 5, fit: 'cover', preferMoving: true, oncePerVideo: true },
  audio: {
    music: { use: true, mood: 'calm', levelUnderVoiceDb: 12, duckingDb: -8, fadeIn: 1, fadeOut: 2 },
    sfx: { density: 'low', perMinuteMax: 4, categories: ['whoosh', 'tap', 'click', 'paper'], avoid: ['laser', 'zap', 'glitch'], varyFiles: true, followVisibleActions: true },
    ambience: { use: false, level: 0.12 },
    loudnessTarget: -14, truePeakMax: -1.5, normalize: true, clippingProtection: true
  },
  review: { maxCycles: 2, frameStripAroundCuts: true },
  rules: [
    'Corte entre frases, em silêncio real; nunca no meio de uma palavra ou de uma frase.',
    'Preserve pausas naturais depois de vírgulas e marcadores ("primeiro,", "então,").',
    'Entre retomadas da mesma fala, mantenha a última tomada limpa.',
    'Nunca invente números, resultados ou falas para decorar o vídeo; gráficos usam dados fornecidos.',
    'Efeitos sonoros acompanham ações visíveis, não todo corte; varie os arquivos em listas.',
    'Música fica de 9 a 14 dB abaixo da voz, com ducking sob a fala; nunca abafe a última palavra.'
  ]
};

/* ------------------------------------------------------------------ perfis embarcados */

const BUILTIN = {
  'youtube-dynamic': deepMerge(BASE, {
    id: 'youtube-dynamic',
    name: 'YouTube Dinâmico',
    description: 'Ritmo envolvente para vídeos de YouTube: cortes inteligentes sem ar morto, zooms pontuais em frases-chave, destaques visuais e legendas seletivas.',
    intent: 'Manter a atenção sem sacrificar clareza; cada corte e zoom tem motivo.',
    pacing: { targetShotSeconds: [2, 6], maxShotSeconds: 10, maxPauseSeconds: 0.25, jlCuts: { use: true, offset: 0.25, maxPerMinute: 4 } },
    camera: { punchIn: { perMinute: 3, intensity: 0.4 }, pushIn: { use: true, intensity: 0.3 } },
    captions: { mode: 'transcript', kinetic: 'highlight', maxWords: 6, maxChars: 36, emphasisRatio: 0.12 },
    graphics: { intensity: 'medium', maxPerMinute: 5, preferred: ['kinetic-text', 'callout', 'counter', 'highlight-box', 'lower-third', 'arrow', 'chapter-card'], avoid: ['diagram'] },
    transitions: { default: 'cut', allowed: ['whipleft', 'whipright', 'blurdissolve'], maxPerMinute: 3, duration: 0.3 },
    broll: { use: 'supporting', maxSeconds: 4 },
    audio: { music: { mood: 'drive', levelUnderVoiceDb: 11 }, sfx: { density: 'low', perMinuteMax: 6, categories: ['whoosh', 'tap', 'click', 'impact'] } },
    rules: ['Gancho nos primeiros 5–10 s: a promessa do vídeo dita com as palavras do próprio material.', 'Zoom (punch-in) só em viradas, ênfases e chamadas para ação; no máximo ~3 por minuto.']
  }),

  'explainer-premium': deepMerge(BASE, {
    id: 'explainer-premium',
    name: 'Explicativo Premium',
    description: 'Clareza como prioridade: tipografia refinada, cartões, diagramas, comparações e gráficos animados no momento exato em que o conceito é falado.',
    intent: 'Cada conceito ganha uma explicação visual; ritmo calmo e preciso.',
    pacing: { targetShotSeconds: [3, 9], maxShotSeconds: 16, maxPauseSeconds: 0.4, jlCuts: { use: true, offset: 0.35, maxPerMinute: 2 } },
    camera: { punchIn: { perMinute: 1, intensity: 0.25 }, pushIn: { use: true, intensity: 0.2 } },
    captions: { mode: 'transcript', kinetic: 'highlight', maxWords: 8, maxChars: 42, fontSize: 46, emphasisRatio: 0.06 },
    graphics: { intensity: 'high', maxPerMinute: 6, minGapSeconds: 3, preferred: ['info-card', 'diagram', 'comparison', 'bar-chart', 'line-chart', 'counter', 'callout', 'highlight-box', 'ui-mock', 'chapter-card', 'lower-third'], avoid: [] },
    transitions: { default: 'cut', allowed: ['dissolve', 'blurdissolve'], maxPerMinute: 2, duration: 0.45 },
    broll: { use: 'supporting', maxSeconds: 6 },
    audio: { music: { mood: 'calm', levelUnderVoiceDb: 13 }, sfx: { density: 'low', perMinuteMax: 4, categories: ['tap', 'click', 'paper', 'chime'] } },
    rules: ['Mostre o conceito enquanto ele é dito; o componente entra 0,2–0,4 s antes da palavra-chave.', 'Cartões e diagramas ficam do lado oposto ao rosto; nunca cobrem a boca.', 'Um componente por ideia; deixe respiro entre eles.']
  }),

  'documentary-cinematic': deepMerge(BASE, {
    id: 'documentary-cinematic',
    name: 'Documentário Cinematográfico',
    description: 'Ritmo narrativo, B-roll generoso, títulos elegantes em serifa, transições sutis, tratamento visual consistente e mixagem mais ampla.',
    intent: 'Contar uma história com respiro; a imagem conduz tanto quanto a fala.',
    pacing: { targetShotSeconds: [4, 12], maxShotSeconds: 20, maxPauseSeconds: 0.6, naturalBeatSeconds: [0.3, 0.8], removeFillers: 'safe', jlCuts: { use: true, offset: 0.5, maxPerMinute: 5 } },
    camera: { punchIn: { perMinute: 0.3, intensity: 0.15 }, pushIn: { use: true, intensity: 0.2 }, kenBurnsOnStills: true },
    captions: { mode: 'transcript', kinetic: 'none', maxWords: 9, maxChars: 44, fontSize: 44, bold: false, box: { opacity: 0, borderWidth: 0 }, emphasisRatio: 0 },
    typography: { display: 'Inter', serif: 'EB Garamond' },
    palette: { accent: '#D9B26F', accent2: '#8FA9A0', panel: '#101010', panelOpacity: 0.8 },
    graphics: { intensity: 'low', maxPerMinute: 2, minGapSeconds: 8, preferred: ['title-cinematic', 'lower-third', 'chapter-card', 'line-chart'], avoid: ['kinetic-text', 'ui-mock', 'arrow'] },
    transitions: { default: 'cut', allowed: ['dissolve', 'fade', 'blurdissolve'], maxPerMinute: 3, duration: 0.8 },
    broll: { use: 'heavy', maxSeconds: 8 },
    color: { contrast: 6, saturation: -8, temperature: 4, vignette: 18 },
    audio: { music: { mood: 'cinematic', levelUnderVoiceDb: 12, fadeIn: 3, fadeOut: 4 }, sfx: { density: 'minimal', perMinuteMax: 2, categories: ['whoosh', 'ambience', 'impact'] }, ambience: { use: true, level: 0.1 } },
    rules: ['L-cuts e J-cuts para ligar cenas; a fala pode começar sobre a imagem anterior.', 'Títulos em serifa, curtos; evite efeitos chamativos.', 'B-roll motivado pelo que é dito, com tempo para ser visto.']
  }),

  'shorts-vertical': deepMerge(BASE, {
    id: 'shorts-vertical',
    name: 'Shorts / Reels / TikTok',
    description: 'Formato vertical 9:16 com gancho imediato, enquadramento adaptado, legendas animadas palavra a palavra, destaques por expressão e cortes dinâmicos sem perder o sentido.',
    intent: 'Prender no primeiro segundo e entregar uma ideia completa em menos de um minuto.',
    formats: ['9:16'],
    pacing: { targetShotSeconds: [1.1, 2.8], maxShotSeconds: 3.5, maxPauseSeconds: 0.2, naturalBeatSeconds: [0.15, 0.35], firstSpeechWithin: 0.1, jlCuts: { use: false } },
    camera: { punchIn: { perMinute: 8, intensity: 0.45 }, pushIn: { use: true, intensity: 0.35 } },
    captions: { mode: 'transcript', kinetic: 'pop', maxWords: 3, maxChars: 18, uppercase: true, fontSize: 64, position: 'center-low', emphasisRatio: 0.2, emphasisFont: 'EB Garamond' },
    graphics: { intensity: 'medium', maxPerMinute: 8, minGapSeconds: 2, preferred: ['kinetic-text', 'counter', 'callout', 'highlight-box', 'arrow'], avoid: ['line-chart', 'diagram', 'chapter-card', 'lower-third'] },
    transitions: { default: 'cut', allowed: ['whipleft', 'whipright'], maxPerMinute: 4, duration: 0.25 },
    broll: { use: 'heavy', maxSeconds: 2.5, fit: 'cover' },
    audio: { music: { mood: 'drive', levelUnderVoiceDb: 11 }, sfx: { density: 'medium', perMinuteMax: 10, categories: ['whoosh', 'tap', 'click', 'impact', 'pop'] } },
    rules: ['A primeira fala começa em até 0,1 s; o gancho nomeia o assunto.', 'Legenda de 1 a 3 palavras, trocando em fronteiras de frase; nunca sobre a boca.', 'Cada item de uma lista ganha seu próprio plano.']
  })
};

/* ------------------------------------------------------------------ persistência por workspace */

function wsFile(workspaceId) {
  const id = safeId(workspaceId || 'default') || 'default';
  const dir = path.join(DB_DIR, 'style-profiles');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${id}.json`);
}

function readCustom(workspaceId) {
  try { return JSON.parse(fs.readFileSync(wsFile(workspaceId), 'utf8')).profiles || {}; } catch { return {}; }
}

function writeCustom(workspaceId, profiles) {
  const file = wsFile(workspaceId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ workspaceId, updatedAt: new Date().toISOString(), profiles }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function workspaceOf(projectId) {
  try { return storage.getProject(projectId)?.workspaceId || null; } catch { return null; }
}

/* ------------------------------------------------------------------ API */

function listProfiles(workspaceId) {
  const custom = readCustom(workspaceId);
  const brief = (p, source) => ({ id: p.id, name: p.name, source, description: p.description, intent: p.intent, formats: p.formats, extends: p.extends || [], captions: p.captions?.kinetic, graphicsIntensity: p.graphics?.intensity, preferredComponents: p.graphics?.preferred });
  return [
    ...Object.values(BUILTIN).map(p => brief(p, 'builtin')),
    ...Object.values(custom).map(p => brief(resolveProfile(p.id, null, workspaceId), 'workspace'))
  ];
}

/** Resolve um perfil (embarcado ou do workspace), aplicando "extends" e "overrides". */
function resolveProfile(profileId, overrides = null, workspaceId = null, seen = new Set()) {
  const custom = readCustom(workspaceId);
  const raw = custom[profileId] || BUILTIN[profileId];
  if (!raw) {
    const err = new Error(`Perfil de estilo não encontrado: "${profileId}". Disponíveis: ${[...Object.keys(BUILTIN), ...Object.keys(custom)].join(', ')}`);
    err.code = 'STYLE_PROFILE_NOT_FOUND';
    throw err;
  }
  if (seen.has(profileId)) throw new Error(`Herança circular de perfis em "${profileId}"`);
  seen.add(profileId);
  let out = clone(BASE);
  for (const parent of raw.extends || []) out = deepMerge(out, resolveProfile(parent, null, workspaceId, seen));
  out = deepMerge(out, raw);
  if (isObj(overrides)) out = deepMerge(out, overrides);
  out.id = raw.id || profileId;
  out.resolvedFrom = [...(raw.extends || []), profileId];
  return out;
}

function saveProfile(workspaceId, input = {}) {
  const id = safeId(String(input.id || input.profileId || '').slice(0, 40));
  if (!id) throw new Error('Informe "id" para o perfil personalizado (letras, números e hífens).');
  if (BUILTIN[id]) throw new Error(`"${id}" é um perfil embarcado; salve com outro id e use extends: ["${id}"] para herdar dele.`);
  const custom = readCustom(workspaceId);
  const prev = custom[id] || {};
  const profile = deepMerge(prev, { ...input, id, profileId: undefined });
  profile.name = String(profile.name || id).slice(0, 80);
  profile.extends = (Array.isArray(profile.extends) ? profile.extends : []).map(x => safeId(String(x))).filter(Boolean).slice(0, 4);
  if (!profile.extends.length && !prev.id) profile.extends = ['youtube-dynamic'];
  profile.updatedAt = new Date().toISOString();
  custom[id] = profile;
  writeCustom(workspaceId, custom);
  const resolved = resolveProfile(id, null, workspaceId); // valida a herança
  return { ok: true, workspaceId: workspaceId || 'default', profile: custom[id], resolved };
}

function deleteProfile(workspaceId, id) {
  const custom = readCustom(workspaceId);
  if (!custom[id]) throw new Error(`Perfil personalizado não encontrado: ${id}`);
  delete custom[id];
  writeCustom(workspaceId, custom);
  return { ok: true, deleted: id };
}

/** Estilo de legenda (modelo canônico de clipe) derivado do perfil, escalado para a resolução. */
function captionStyle(profile, settings = { width: 1920, height: 1080 }) {
  const c = profile.captions || {};
  const k = Math.min(settings.width, settings.height) / 1080;
  const box = c.box || {};
  const style = {
    fontFamily: c.fontFamily || profile.typography?.display || 'Inter',
    fontSize: Math.round((c.fontSize || 52) * k),
    bold: c.bold !== false,
    uppercase: Boolean(c.uppercase),
    color: c.color || '#FFFFFF',
    align: 'center',
    maxWidth: 0.82,
    strokeWidth: 0,
    shadowColor: '#000000', shadowBlur: Math.round(10 * k), shadowOpacity: 0.45, shadowY: Math.round(2 * k)
  };
  if (box.opacity > 0) {
    Object.assign(style, {
      bgColor: box.color || '#111214', bgOpacity: box.opacity, bgPadding: Math.round((box.padding ?? 18) * k), bgRadius: Math.round((box.radius ?? 12) * k),
      bgBorderColor: box.borderColor || '#FFFFFF', bgBorderOpacity: box.borderOpacity ?? 0.16, bgBorderWidth: Math.max(0, (box.borderWidth ?? 1.5) * k),
      shadowBlur: 0, shadowOpacity: 0
    });
  } else {
    Object.assign(style, { strokeColor: '#000000', strokeWidth: Math.round(3 * k), shadowBlur: Math.round(14 * k), shadowOpacity: 0.6 });
  }
  if (c.kinetic && c.kinetic !== 'none') {
    const accent = profile.palette?.accent || '#E8B04B';
    style.kinetic = { mode: c.kinetic, activeColor: c.activeColor && c.activeColor !== 'accent' ? c.activeColor : accent, emphasisColor: accent };
    if (c.emphasisFont) style.kinetic.emphasisFont = c.emphasisFont;
  }
  const vertical = settings.height > settings.width;
  const yFrac = { lower: vertical ? 0.3 : 0.36, 'center-low': vertical ? 0.16 : 0.28, center: 0, upper: -0.34 }[c.position] ?? (vertical ? 0.3 : 0.36);
  return { style, transform: { x: 0, y: Math.round(yFrac * settings.height) } };
}

/** Tema dos componentes gráficos derivado do perfil. */
function graphicsTheme(profile) {
  const p = profile.palette || {};
  const t = profile.typography || {};
  return { ...p, fontDisplay: t.display || 'Inter', fontSerif: t.serif || 'EB Garamond', fontMono: t.mono || 'JetBrains Mono' };
}

/* ------------------------------------------------------------------ looks (identidade visual) */

/**
 * Looks: identidade visual independente do perfil editorial (ritmo/cortes). Definições
 * ORIGINAIS do Creative Studio — direções genéricas de design (minimal, kinetic, cinematic,
 * paper, sketch, cartoon, diorama), sem receitas de terceiros. Cada look define tipografia,
 * paleta, formas, transições, intensidade de movimento, tratamento de profundidade e som.
 * O projeto pode sobrescrever qualquer campo (analysis/direction/look.json).
 */
const LOOKS = {
  minimal: { name: 'Minimal', display: 'Inter', body: 'Inter', ink: '#F5F5F2', accent: '#E8E8E3', accent2: '#9AA0A6', bg: '#0E0F10', panel: '#16181A', radius: 10, border: 0, motion: 0.35, transitions: ['cut', 'dissolve'], depth: { shadow: 14, outline: 0, cardStyle: 'flat' }, sound: { styles: ['minimal'], categories: ['tap', 'click', 'whoosh'], perMinute: 3 }, captions: { kinetic: 'none', box: false } },
  kinetic: { name: 'Kinetic', display: 'Inter', body: 'Inter', ink: '#FFFFFF', accent: '#FFD23F', accent2: '#3BCEAC', bg: '#101010', panel: '#1B1B1B', radius: 16, border: 0, motion: 0.85, transitions: ['cut', 'whipleft', 'whipright', 'zoom'], depth: { shadow: 26, outline: 8, cardStyle: 'tilted' }, sound: { styles: ['kinetic'], categories: ['whoosh', 'pop', 'impact', 'click'], perMinute: 9 }, captions: { kinetic: 'pop', box: false } },
  cinematic: { name: 'Cinematic', display: 'EB Garamond', body: 'Inter', ink: '#F3EEE4', accent: '#D9B26F', accent2: '#8FA9A0', bg: '#07080A', panel: '#121212', radius: 4, border: 0, motion: 0.45, transitions: ['cut', 'dissolve', 'blurdissolve', 'fade'], color: { contrast: 8, saturation: -10, temperature: 4 }, depth: { shadow: 34, outline: 0, cardStyle: 'framed' }, sound: { styles: ['cinematic'], categories: ['whoosh', 'impact', 'riser'], perMinute: 4 }, captions: { kinetic: 'none', box: false } },
  paper: { name: 'Paper', display: 'EB Garamond', body: 'Inter', ink: '#2A2622', accent: '#C8553D', accent2: '#588B8B', bg: '#F2E9DC', panel: '#FBF6EE', radius: 2, border: 6, borderColor: '#FFFFFF', motion: 0.55, transitions: ['cut', 'slideleft', 'slideright'], depth: { shadow: 18, outline: 10, cardStyle: 'photo-print' }, sound: { styles: ['paper'], categories: ['paper', 'tap', 'whoosh'], perMinute: 6 }, captions: { kinetic: 'highlight', box: true } },
  sketch: { name: 'Sketch', display: 'JetBrains Mono', body: 'Inter', ink: '#1E1E1E', accent: '#2F6FED', accent2: '#E4572E', bg: '#FAFAF7', panel: '#FFFFFF', radius: 6, border: 3, borderColor: '#1E1E1E', motion: 0.5, transitions: ['cut', 'wipeleft'], depth: { shadow: 0, outline: 6, cardStyle: 'outlined' }, sound: { styles: ['sketch'], categories: ['paper', 'tap', 'click'], perMinute: 5 }, captions: { kinetic: 'reveal', box: false } },
  cartoon: { name: 'Cartoon', display: 'Inter', body: 'Inter', ink: '#1B1B1B', accent: '#FF5D73', accent2: '#4CC9F0', bg: '#FFF4D6', panel: '#FFFFFF', radius: 28, border: 6, borderColor: '#1B1B1B', motion: 0.9, transitions: ['cut', 'zoom', 'whipleft'], depth: { shadow: 0, outline: 12, cardStyle: 'bouncy' }, sound: { styles: ['cartoon'], categories: ['pop', 'tap', 'whoosh', 'chime'], perMinute: 10 }, captions: { kinetic: 'pop', box: true } },
  diorama: { name: 'Diorama', display: 'Inter', body: 'Inter', ink: '#F7F4EF', accent: '#7BD389', accent2: '#F2C14E', bg: '#1D2A33', panel: '#24343F', radius: 18, border: 0, motion: 0.6, transitions: ['cut', 'dissolve', 'zoom'], depth: { shadow: 40, outline: 0, cardStyle: 'layered', layers: 3 }, sound: { styles: ['diorama'], categories: ['whoosh', 'tap', 'chime'], perMinute: 5 }, captions: { kinetic: 'highlight', box: true } }
};

function lookFile(projectId) { return path.join(storage.projectPaths(projectId).analysis, 'direction', 'look.json'); }

/** Look efetivo: built-in + sobrescritas do projeto (o usuário/agente personaliza sem duplicar catálogo). */
function resolveLook(lookId, projectId) {
  let saved = null;
  if (projectId) { try { saved = JSON.parse(fs.readFileSync(lookFile(projectId), 'utf8')); } catch {} }
  const id = lookId || saved?.id || null;
  if (!id && !saved) return null;
  const base = LOOKS[id] || LOOKS.minimal;
  return { id: LOOKS[id] ? id : 'custom', ...deepMerge(base, saved && (saved.id === id || !lookId) ? saved.overrides || {} : {}) };
}

function saveLook(projectId, id, overrides = {}) {
  if (!LOOKS[id]) throw Object.assign(new Error(`Look desconhecido: ${id}. Opções: ${Object.keys(LOOKS).join(', ')}`), { code: 'UNKNOWN_LOOK' });
  const allowed = ['display', 'body', 'ink', 'accent', 'accent2', 'bg', 'panel', 'radius', 'border', 'borderColor', 'motion', 'transitions', 'depth', 'sound', 'captions', 'color'];
  const clean = {};
  for (const k of allowed) if (overrides[k] !== undefined) clean[k] = overrides[k];
  for (const k of ['ink', 'accent', 'accent2', 'bg', 'panel', 'borderColor']) if (clean[k] !== undefined && !/^#[0-9a-f]{6}$/i.test(clean[k])) throw Object.assign(new Error(`Cor inválida em ${k}`), { code: 'INVALID_LOOK' });
  const file = lookFile(projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  require('./storage').atomicWriteJsonSync(file, { id, overrides: clean, updatedAt: new Date().toISOString() });
  return resolveLook(id, projectId);
}

module.exports = { LOOKS, resolveLook, saveLook, BUILTIN_PROFILES: BUILTIN, BASE_PROFILE: BASE, listProfiles, resolveProfile, saveProfile, deleteProfile, captionStyle, graphicsTheme, workspaceOf, deepMerge };
