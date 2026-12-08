'use strict';
/**
 * Kits de marca: logo, cores, fontes e o estilo de legendas e títulos de um canal ou cliente.
 *
 * - Os kits ficam na pasta de armazenamento (brand/kits.json, brand/kits/<id>/logo.png, brand/fonts/).
 *   Um deles é o padrão: projetos novos já nascem com ele.
 * - Aplicar um kit num projeto grava um instantâneo na timeline (timeline.brand): a partir daí títulos e
 *   legendas novos já saem na marca (addText), e "aplicar" também reestiliza os que existem — numa
 *   transação só, desfazível. Preview, exportação e agente leem o mesmo instantâneo.
 * - O logo é um clipe de imagem de verdade numa faixa "Marca" no topo, que acompanha o fim do vídeo a cada
 *   edição (followLogo) e nunca alonga a produção. Funciona igual no preview e na exportação.
 */
const fs = require('node:fs');
const path = require('node:path');
const { storage, STORAGE_ROOT, uid, safeId, cleanFileName, atomicWriteJsonSync } = require('../storage');

const ROOT = path.join(STORAGE_ROOT, 'brand');
const KITS_FILE = path.join(ROOT, 'kits.json');
const FONTS_DIR = path.join(ROOT, 'fonts');
const FONTS_FILE = path.join(FONTS_DIR, 'fonts.json');
const kitDir = id => path.join(ROOT, 'kits', safeId(id));

const HEX = /^#[0-9a-f]{6}$/i;
const CORNERS = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];
const POSITIONS = ['bottom', 'middle', 'top'];
const CAPTION_Y = { bottom: null, middle: 0.16, top: -0.3 };
const SHORTS_LOOKS = ['viral', 'boxed', 'clean'];
const AUDIO_EXT = new Set(['.wav', '.mp3', '.aac', '.m4a', '.flac', '.ogg', '.opus']);
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const hex = (v, fb) => (HEX.test(String(v || '')) ? String(v).toLowerCase() : fb);
const clamp = (v, lo, hi, fb) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : fb);
const family = (v, fb) => { const s = String(v || '').replace(/["';{}<>]/g, '').trim().slice(0, 80); return s || fb; };
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }

// ------------------------------------------------------------------------------------------------
// Kits
// ------------------------------------------------------------------------------------------------

function db() { const d = readJson(KITS_FILE, null); return d && Array.isArray(d.kits) ? d : { kits: [], defaultId: null }; }
function saveDb(d) { fs.mkdirSync(ROOT, { recursive: true }); atomicWriteJsonSync(KITS_FILE, d); }

function normalize(input = {}, prev = {}) {
  const c = { ...prev.colors, ...input.colors };
  const f = { ...prev.fonts, ...input.fonts };
  const cap = { ...prev.captions, ...input.captions };
  const tit = { ...prev.titles, ...input.titles };
  const lp = { ...prev.logoPlacement, ...input.logoPlacement };
  const shorts = { ...prev.shorts, ...input.shorts };
  const colors = {
    primary: hex(c.primary, '#f2b84b'), secondary: hex(c.secondary, '#5b8cff'),
    text: hex(c.text, '#ffffff'), background: hex(c.background, '#101013')
  };
  const fonts = { heading: family(f.heading, 'Inter'), body: family(f.body, 'Inter') };
  // cores derivadas que a pessoa não trocou acompanham a base (palavra falada = principal; legenda e títulos = texto)
  const pc = prev.colors || {};
  const follows = (group, key, base) => {
    if (input[group]?.[key]) return;
    const cur = (group === 'captions' ? cap : tit)[key];
    if (!cur || (pc[base] && String(cur).toLowerCase() === String(pc[base]).toLowerCase())) (group === 'captions' ? cap : tit)[key] = colors[base];
  };
  follows('captions', 'activeColor', 'primary'); follows('captions', 'color', 'text'); follows('titles', 'color', 'text');
  return {
    name: String(input.name ?? prev.name ?? 'Minha marca').trim().slice(0, 60) || 'Minha marca',
    colors, fonts,
    ...(input.shorts || prev.shorts ? { shorts: {
      address: String(shorts.address || '').trim().replace(/\s+/g, ' ').slice(0, 47),
      card: shorts.card !== false,
      ...(shorts.finish === 'editorial' ? { finish: 'editorial' } : {}),
      look: SHORTS_LOOKS.includes(shorts.look) ? shorts.look : 'viral',
      musicVolume: clamp(shorts.musicVolume, 0.05, 0.5, 0.24),
      vocabulary: (Array.isArray(shorts.vocabulary) ? shorts.vocabulary : []).slice(0, 80).map(pair => ({
        from: String(pair?.from || '').trim().replace(/\s+/g, ' ').slice(0, 48),
        to: String(pair?.to || '').trim().replace(/\s+/g, ' ').slice(0, 48)
      })).filter(({ from, to }) => from && to && from.split(' ').length <= 4 && to.split(' ').length <= 4),
      ...(prev.shorts?.music ? { music: prev.shorts.music } : {})
    } } : {}),
    captions: {
      preset: cap.preset === 'highlight' ? 'highlight' : 'caption',
      fontFamily: cap.fontFamily ? family(cap.fontFamily, null) : null,
      color: hex(cap.color, colors.text),
      activeColor: hex(cap.activeColor, colors.primary),
      uppercase: Boolean(cap.uppercase),
      position: POSITIONS.includes(cap.position) ? cap.position : 'bottom'
    },
    titles: { fontFamily: tit.fontFamily ? family(tit.fontFamily, null) : null, color: hex(tit.color, colors.text) },
    logoPlacement: {
      corner: CORNERS.includes(lp.corner) ? lp.corner : 'top-right',
      size: clamp(lp.size, 0.04, 0.4, 0.11), opacity: clamp(lp.opacity, 0.1, 1, 0.9), margin: clamp(lp.margin, 0, 0.15, 0.035)
    },
    logoOnVideos: input.logoOnVideos !== undefined ? Boolean(input.logoOnVideos) : prev.logoOnVideos !== undefined ? prev.logoOnVideos : true
  };
}

function view(kit, d = db()) {
  return { ...kit, isDefault: d.defaultId === kit.id, logoUrl: kit.logo ? `/api/brand/kits/${kit.id}/logo?v=${encodeURIComponent(kit.logo.at || '')}` : null };
}

function list() {
  const d = db();
  return { kits: d.kits.map(k => view(k, d)), defaultId: d.defaultId };
}

function get(id) {
  const d = db();
  const kit = d.kits.find(k => k.id === id);
  if (!kit) fail('NOT_FOUND', 'Kit de marca não encontrado.', 404);
  return view(kit, d);
}

function defaultKit() {
  const d = db();
  return d.kits.find(k => k.id === d.defaultId) || null;
}

/** Cria (sem id) ou atualiza um kit. isDefault=true o torna o padrão de projetos novos. */
function save(input = {}) {
  const d = db();
  const now = new Date().toISOString();
  let kit = input.id ? d.kits.find(k => k.id === input.id) : null;
  if (input.id && !kit) fail('NOT_FOUND', 'Kit de marca não encontrado.', 404);
  const creating = !kit;
  if (!kit) {
    if (d.kits.length >= 40) fail('LIMIT', 'Limite de 40 kits de marca.');
    kit = { id: uid('brand'), createdAt: now, logo: null };
    d.kits.push(kit);
  }
  Object.assign(kit, normalize(input, kit), { updatedAt: now });
  if (input.isDefault === true || (creating && !d.defaultId && input.isDefault !== false)) d.defaultId = kit.id;
  else if (input.isDefault === false && d.defaultId === kit.id) d.defaultId = null;
  saveDb(d);
  return view(kit, d);
}

function remove(id) {
  const d = db();
  const i = d.kits.findIndex(k => k.id === id);
  if (i < 0) fail('NOT_FOUND', 'Kit de marca não encontrado.', 404);
  d.kits.splice(i, 1);
  if (d.defaultId === id) d.defaultId = d.kits[0]?.id || null;
  saveDb(d);
  try { fs.rmSync(kitDir(id), { recursive: true, force: true }); } catch {}
  return { ok: true, defaultId: d.defaultId };
}

/** Logo do kit: qualquer imagem (PNG, JPG, WebP, SVG) vira PNG (até 1600 px), com as dimensões guardadas. */
async function setLogo(id, { buffer, sourcePath } = {}) {
  const d = db();
  const kit = d.kits.find(k => k.id === id);
  if (!kit) fail('NOT_FOUND', 'Kit de marca não encontrado.', 404);
  const data = buffer || (sourcePath && fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath) : null);
  if (!data?.length) fail('INVALID_ARGUMENTS', 'Envie a imagem do logo.');
  if (data.length > 15 * 1024 * 1024) fail('TOO_LARGE', 'Logo maior que 15 MB.', 413);
  const { loadImage, createCanvas } = require('@napi-rs/canvas');
  let img;
  try { img = await loadImage(data); } catch { fail('INVALID_IMAGE', 'Não consegui ler essa imagem. Use PNG, JPG, WebP ou SVG.'); }
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
  const cv = createCanvas(w, h);
  cv.getContext('2d').drawImage(img, 0, 0, w, h);
  fs.mkdirSync(kitDir(id), { recursive: true });
  fs.writeFileSync(path.join(kitDir(id), 'logo.png'), await cv.encode('png'));
  kit.logo = { file: 'logo.png', width: w, height: h, at: new Date().toISOString() };
  kit.updatedAt = kit.logo.at;
  saveDb(d);
  return view(kit, d);
}

function clearLogo(id) {
  const d = db();
  const kit = d.kits.find(k => k.id === id);
  if (!kit) fail('NOT_FOUND', 'Kit de marca não encontrado.', 404);
  kit.logo = null;
  try { fs.rmSync(path.join(kitDir(id), 'logo.png'), { force: true }); } catch {}
  saveDb(d);
  return view(kit, d);
}

const logoPath = id => { const p = path.join(kitDir(id), 'logo.png'); return fs.existsSync(p) ? p : null; };

/** A trilha do canal fica junto do kit e é copiada para cada projeto que a usa. */
async function setShortsMusic(id, { name, buffer }) {
  const kit = get(id);
  if (!kit.shorts) fail('INVALID_ARGUMENTS', 'Configure o perfil de Shorts antes de escolher a trilha.');
  const ext = path.extname(String(name || '')).toLowerCase();
  if (!AUDIO_EXT.has(ext) || !buffer?.length) fail('INVALID_ARGUMENTS', 'Envie uma faixa de áudio MP3, WAV, M4A, AAC, FLAC, OGG ou Opus.');
  const file = uid('trilha') + ext, dir = kitDir(id), full = path.join(dir, file);
  const { mediaService } = require('../media/media-service');
  fs.mkdirSync(dir, { recursive: true });
  await fs.promises.writeFile(full, buffer);
  try {
    const info = await mediaService.probeFile(full, { name: file });
    if (!info?.audio || info.video || !(info.duration > 0)) fail('INVALID_AUDIO', 'Não consegui ler essa trilha de áudio.');
    const d = db(), live = d.kits.find(k => k.id === id);
    if (!live?.shorts) fail('NOT_FOUND', 'Perfil de Shorts não encontrado.', 404);
    const old = live.shorts.music;
    const label = String(name).split(/[\\/]/).at(-1).replace(/[\x00-\x1f]/g, '').trim().slice(0, 120);
    live.shorts.music = { file, name: label || file, duration: info.duration };
    live.updatedAt = new Date().toISOString();
    saveDb(d);
    if (old?.file) try { fs.rmSync(path.join(dir, path.basename(old.file)), { force: true }); } catch {}
    return view(live, d);
  } catch (err) {
    await fs.promises.rm(full, { force: true }).catch(() => {});
    throw err;
  }
}

function clearShortsMusic(id) {
  const d = db(), kit = d.kits.find(k => k.id === id);
  if (!kit?.shorts) fail('NOT_FOUND', 'Perfil de Shorts não encontrado.', 404);
  const file = kit.shorts.music?.file;
  delete kit.shorts.music;
  kit.updatedAt = new Date().toISOString();
  saveDb(d);
  if (file) try { fs.rmSync(path.join(kitDir(id), path.basename(file)), { force: true }); } catch {}
  return view(kit, d);
}

async function shortsMedia(projectId, kit) {
  const logo = kit.shorts.card ? await importLogo(projectId, kit) : null;
  if (!kit.shorts.music) return { logo, music: null };
  const file = path.basename(kit.shorts.music.file);
  const src = path.join(kitDir(kit.id), file);
  if (!fs.existsSync(src)) fail('SHORTS_MUSIC_MISSING', 'A trilha do perfil está ausente. Escolha outro arquivo no perfil de Shorts.');
  const { mediaService } = require('../media/media-service');
  if (!fs.existsSync(path.join(storage.projectPaths(projectId).raw, file))) {
    const { media } = await mediaService.importLocalMedia(projectId, src, { targetName: file, proxy: false, displayName: kit.shorts.music.name });
    return { logo, music: media.name };
  }
  return { logo, music: file };
}

// ------------------------------------------------------------------------------------------------
// Fontes enviadas (TTF, OTF, WOFF, WOFF2): registradas no canvas da exportação e servidas ao preview
// ------------------------------------------------------------------------------------------------

function fontList() { return readJson(FONTS_FILE, { fonts: [] }).fonts || []; }

function addFont({ name, buffer }) {
  const clean = cleanFileName(String(name || 'fonte.ttf'));
  if (!/\.(ttf|otf|woff2?)$/i.test(clean)) fail('INVALID_FONT', 'Use um arquivo de fonte .ttf, .otf, .woff ou .woff2.', 415);
  if (!buffer?.length || buffer.length > 25 * 1024 * 1024) fail('INVALID_FONT', 'Arquivo de fonte vazio ou maior que 25 MB.');
  fs.mkdirSync(FONTS_DIR, { recursive: true });
  const file = `${Date.now().toString(36)}_${clean}`;
  const full = path.join(FONTS_DIR, file);
  fs.writeFileSync(full, buffer);
  let fam = null;
  try {
    const { GlobalFonts } = require('@napi-rs/canvas');
    const before = new Set(GlobalFonts.families.map(x => x.family));
    GlobalFonts.registerFromPath(full);
    fam = GlobalFonts.families.map(x => x.family).find(x => !before.has(x)) || null;
  } catch {}
  if (!fam) {
    // a família do arquivo já existia (ou não foi lida): o nome do arquivo vira a família, registrada com esse apelido
    fam = clean.replace(/\.(ttf|otf|woff2?)$/i, '').replace(/[-_](regular|bold|italic|light|medium|black|semibold|thin|\d{3})$/i, '').replace(/[-_]+/g, ' ').trim();
    try { require('@napi-rs/canvas').GlobalFonts.registerFromPath(full, fam); } catch {}
  }
  const fonts = fontList().filter(f => f.file !== file);
  fonts.push({ file, family: fam, addedAt: new Date().toISOString() });
  atomicWriteJsonSync(FONTS_FILE, { fonts });
  registered.add(full);
  return { file, family: fam, url: `/api/brand/fonts/${encodeURIComponent(file)}` };
}

function fontPath(file) {
  const f = fontList().find(x => x.file === file);
  return f ? path.join(FONTS_DIR, f.file) : null;
}

const registered = new Set();
/** Registra no canvas (exportação, miniaturas) as fontes enviadas que ainda não foram registradas. */
function registerFonts(canvasLib) {
  let lib = canvasLib;
  try { lib = lib || require('@napi-rs/canvas'); } catch { return; }
  for (const f of fontList()) {
    const full = path.join(FONTS_DIR, f.file);
    if (registered.has(full) || !fs.existsSync(full)) continue;
    try { lib.GlobalFonts.registerFromPath(full, f.family); registered.add(full); } catch {}
  }
}

// ------------------------------------------------------------------------------------------------
// Instantâneo na timeline e aplicação
// ------------------------------------------------------------------------------------------------

/** Estilos por preset de texto que a marca define (só cor, fonte e caixa: tamanho e posição ficam do preset). */
function snapshot(kit, logoMediaName = null) {
  const capFont = kit.captions.fontFamily || kit.fonts.body;
  const titleFont = kit.titles.fontFamily || kit.fonts.heading;
  const caption = { fontFamily: capFont, color: kit.captions.color, uppercase: kit.captions.uppercase, kinetic: { activeColor: kit.captions.activeColor } };
  return {
    kitId: kit.id, name: kit.name, at: new Date().toISOString(),
    colors: { ...kit.colors }, fonts: { ...kit.fonts },
    captionPreset: kit.captions.preset,
    captionY: CAPTION_Y[kit.captions.position],
    styles: {
      caption,
      highlight: { ...caption, bgColor: kit.colors.background },
      minimal: { fontFamily: titleFont, color: kit.titles.color },
      cinematic: { fontFamily: titleFont, color: kit.titles.color },
      'lower-third': { fontFamily: titleFont, color: kit.titles.color, accentColor: kit.colors.primary, bgColor: kit.colors.background }
    },
    logo: kit.logo && logoMediaName && kit.logoOnVideos !== false ? { mediaName: logoMediaName, width: kit.logo.width, height: kit.logo.height, ...kit.logoPlacement } : null
  };
}

/** Copia o logo do kit para as mídias do projeto (uma vez por versão do logo). */
async function importLogo(projectId, kit) {
  const src = kit.logo ? logoPath(kit.id) : null;
  if (!src) return null;
  // nome legível na biblioteca do projeto (logo-canal-acme-…), único por kit e versão do logo
  const slug = String(kit.name || 'marca').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'marca';
  const name = cleanFileName(`logo-${slug}-${kit.id.slice(-4)}${(kit.logo.at || '').replace(/\D/g, '').slice(-4)}.png`);
  const { mediaService } = require('../media/media-service');
  if (!fs.existsSync(path.join(storage.projectPaths(projectId).raw, name))) await mediaService.importLocalMedia(projectId, src, { targetName: name, proxy: false });
  else await mediaService.listMedia(projectId);
  return name;
}

/**
 * Aplica um kit ao projeto: instantâneo na timeline, reestiliza títulos e legendas (restyle) e põe o logo
 * (se o kit tiver e logo !== false). kitId null tira a marca (e o logo) do projeto.
 */
async function applyToProject(projectId, kitId, { restyle = true, logo = true, expectedRevision, client = 'web-ui', transport } = {}) {
  if (!storage.getProject(projectId)) fail('NOT_FOUND', 'Projeto não encontrado.', 404);
  const { timelineEngine } = require('../timeline/timeline-engine');
  let brand = null, kit = null;
  if (kitId) {
    kit = db().kits.find(k => k.id === kitId);
    if (!kit) fail('NOT_FOUND', 'Kit de marca não encontrado.', 404);
    const media = logo !== false ? await importLogo(projectId, kit) : null;
    brand = snapshot(kit, media);
  }
  const result = timelineEngine.applyOperations(projectId, [{ type: 'setBrand', brand, restyle }], {
    expectedRevision, client, transport, summary: kit ? `Marca "${kit.name}" aplicada` : 'Marca removida do projeto'
  });
  try { storage.updateProject(projectId, { brandKitId: kit ? kit.id : null }); } catch {}
  return { ...result, brand };
}

/** Projeto novo: já nasce com o kit padrão (sem reestilizar nada, ainda não há texto). */
async function applyDefault(projectId) {
  const kit = defaultKit();
  if (!kit) return null;
  return applyToProject(projectId, kit.id, { restyle: false, client: 'web-ui' });
}

// ------------------------------------------------------------------------------------------------
// Operações na timeline (chamadas pelo motor)
// ------------------------------------------------------------------------------------------------

const STYLE_KEYS = ['fontFamily', 'color', 'uppercase', 'accentColor', 'bgColor'];
const LOGO_TRACK = 'brand';

/** Estilo da marca para um preset de texto (ou null sem marca). Usado por addText. */
function styleFor(timeline, presetKey) {
  return timeline?.brand?.styles?.[presetKey] || null;
}

/**
 * Tema dos componentes gráficos na marca do projeto: acento = cor principal, acento 2 = secundária, texto e
 * painel = texto e fundo do kit, fonte de títulos. Gráficos novos nascem com ele; o tema pedido vence.
 */
function graphicTheme(timeline) {
  const b = timeline?.brand;
  if (!b) return null;
  const c = b.colors || {}, t = {};
  if (HEX.test(c.primary || '')) t.accent = c.primary;
  if (HEX.test(c.secondary || '')) t.accent2 = c.secondary;
  if (HEX.test(c.text || '')) t.ink = c.text;
  if (HEX.test(c.background || '')) t.panel = c.background;
  // texto secundário entre o texto e o painel, para funcionar em marca clara ou escura
  if (t.ink && t.panel) t.inkSoft = '#' + [1, 3, 5].map(i => Math.round(parseInt(t.ink.slice(i, i + 2), 16) * 0.7 + parseInt(t.panel.slice(i, i + 2), 16) * 0.3).toString(16).padStart(2, '0')).join('');
  if (b.fonts?.heading) t.fontDisplay = b.fonts.heading;
  return Object.keys(t).length ? t : null;
}

function cleanBrand(b) {
  if (!b || typeof b !== 'object') return null;
  const styles = {};
  for (const [k, s] of Object.entries(b.styles || {})) {
    if (!['caption', 'highlight', 'minimal', 'cinematic', 'lower-third'].includes(k) || !s || typeof s !== 'object') continue;
    const o = {};
    for (const key of STYLE_KEYS) if (s[key] !== undefined) o[key] = key === 'uppercase' ? Boolean(s[key]) : key === 'fontFamily' ? family(s[key], 'Inter') : hex(s[key], undefined);
    if (s.kinetic?.activeColor && HEX.test(s.kinetic.activeColor)) o.kinetic = { activeColor: s.kinetic.activeColor };
    for (const key of Object.keys(o)) if (o[key] === undefined) delete o[key];
    styles[k] = o;
  }
  const logo = b.logo && b.logo.mediaName ? {
    mediaName: String(b.logo.mediaName).slice(0, 200), width: Math.max(1, +b.logo.width || 1), height: Math.max(1, +b.logo.height || 1),
    corner: CORNERS.includes(b.logo.corner) ? b.logo.corner : 'top-right', size: clamp(b.logo.size, 0.04, 0.4, 0.11),
    opacity: clamp(b.logo.opacity, 0.1, 1, 0.9), margin: clamp(b.logo.margin, 0, 0.15, 0.035)
  } : null;
  return {
    kitId: String(b.kitId || '').slice(0, 60) || null, name: String(b.name || 'Marca').slice(0, 60), at: b.at || new Date().toISOString(),
    colors: b.colors && typeof b.colors === 'object' ? Object.fromEntries(Object.entries(b.colors).filter(([, v]) => HEX.test(v)).slice(0, 8)) : {},
    fonts: b.fonts && typeof b.fonts === 'object' ? { heading: family(b.fonts.heading, 'Inter'), body: family(b.fonts.body, 'Inter') } : {},
    captionPreset: b.captionPreset === 'highlight' ? 'highlight' : 'caption',
    captionY: Number.isFinite(+b.captionY) && b.captionY !== null ? clamp(b.captionY, -0.45, 0.45, null) : null,
    styles, logo
  };
}

function logoTransform(logo, W, H) {
  const contain = Math.min(W / logo.width, H / logo.height) * logo.width;
  const w = logo.size * W, h = w * logo.height / logo.width;
  const m = logo.margin * Math.min(W, H);
  const sx = logo.corner.endsWith('left') ? -1 : 1, sy = logo.corner.startsWith('top') ? -1 : 1;
  return { scale: Math.round((w / contain) * 10000) / 10000, x: Math.round(sx * (W / 2 - m - w / 2)), y: Math.round(sy * (H / 2 - m - h / 2)), opacity: logo.opacity, fit: 'contain' };
}

/** Garante a faixa "Marca" no topo e o clipe do logo do início ao fim do conteúdo; tira se não há logo. */
function followLogo(engine, timeline) {
  const logo = timeline.brand?.logo;
  const mine = timeline.clips.filter(c => c.brandLogo);
  if (!logo) {
    if (mine.length) timeline.clips = timeline.clips.filter(c => !c.brandLogo);
    if (timeline.tracks.some(t => t.id === LOGO_TRACK) && !timeline.clips.some(c => c.trackId === LOGO_TRACK)) timeline.tracks = timeline.tracks.filter(t => t.id !== LOGO_TRACK);
    return;
  }
  const end = Math.max(0, ...timeline.clips.filter(c => !c.brandLogo && c.type !== 'caption' && c.extendsProduction !== false).map(c => c.start + c.duration));
  if (end <= 0.05) { if (mine.length) timeline.clips = timeline.clips.filter(c => !c.brandLogo); return; }
  if (!timeline.tracks.some(t => t.id === LOGO_TRACK)) {
    for (const t of timeline.tracks) t.index = (t.index || 0) + 1;
    timeline.tracks.push({ id: LOGO_TRACK, name: 'Marca', type: 'overlay', role: 'brand', index: 0, muted: false, hidden: false, locked: false, volume: 1 });
  }
  const W = timeline.settings.width, H = timeline.settings.height;
  let clip = mine.find(c => c.mediaName === logo.mediaName);
  if (mine.length > 1 || (mine.length && !clip)) timeline.clips = timeline.clips.filter(c => !c.brandLogo || c === clip);
  if (!clip) {
    engine.executeSingleOperation(timeline, { type: 'addClip', clipId: uid('logo'), trackId: LOGO_TRACK, mediaName: logo.mediaName, label: 'Logo', start: 0, duration: end, extendsProduction: false, transform: logoTransform(logo, W, H) });
    clip = timeline.clips[timeline.clips.length - 1];
    clip.brandLogo = true;
    clip.brandPlacement = `${logo.corner}|${logo.size}|${logo.opacity}|${logo.margin}|${W}x${H}`;
  }
  const r = v => Math.round(v * 1000) / 1000;
  clip.start = 0;
  clip.duration = r(end);
  clip.outPoint = r(clip.duration);
  clip.extendsProduction = false;
  // posição do kit: reaplica quando o kit (canto, tamanho…) ou o formato mudam; ajustes manuais ficam até lá
  const placement = `${logo.corner}|${logo.size}|${logo.opacity}|${logo.margin}|${W}x${H}`;
  if (clip.brandPlacement !== placement) { Object.assign(clip.transform, logoTransform(logo, W, H)); clip.brandPlacement = placement; }
}

/** Operação setBrand: grava (ou tira) o instantâneo; restyle reaplica fonte/cor nos textos e legendas. */
function setBrand(engine, timeline, op) {
  const brand = cleanBrand(op.brand);
  timeline.brand = brand;
  let n = 0;
  if (brand && op.restyle !== false) {
    const H = timeline.settings.height, W = timeline.settings.width;
    const PRESETS = require('../../engine/compositor').TEXT_PRESETS;
    const k = Math.min(W, H) / 1080;
    for (const c of timeline.clips) {
      if (c.type !== 'text' && c.type !== 'caption') continue;
      let key = c.style?.preset || (c.type === 'caption' ? 'caption' : 'minimal');
      // legendas trocam para o tipo da marca (simples ↔ destacada), mantendo o tamanho escolhido
      if (c.type === 'caption' && brand.captionPreset !== key && PRESETS[brand.captionPreset] && (key === 'caption' || key === 'highlight')) {
        const base = { ...PRESETS[brand.captionPreset].style };
        for (const sk of ['fontSize', 'letterSpacing', 'bgPadding', 'bgRadius', 'strokeWidth', 'shadowBlur', 'shadowY']) if (base[sk]) base[sk] = Math.round(base[sk] * k * 100) / 100;
        const off = brand.captionPreset === 'highlight' ? { strokeWidth: 0 } : { bgOpacity: 0 };
        c.style = { ...c.style, ...base, ...off, fontSize: c.style?.fontSize || base.fontSize, preset: brand.captionPreset };
        key = brand.captionPreset;
      }
      const s = brand.styles[key];
      if (!s) continue;
      const { kinetic, ...plain } = s;
      c.style = { ...c.style, ...plain, ...(kinetic ? { kinetic: { ...(c.style?.kinetic || {}), ...kinetic } } : {}) };
      if (c.type === 'caption') {
        const base = require('../../engine/compositor').TEXT_PRESETS[key]?.pos?.y ?? 0.36;
        c.transform = { ...c.transform, y: Math.round((brand.captionY != null ? brand.captionY : base) * H) };
      }
      n++;
    }
  }
  followLogo(engine, timeline);
  return brand ? `Marca "${brand.name}" aplicada${n ? ` (${n} texto(s) e legenda(s) no estilo)` : ''}${brand.logo ? ' com logo' : ''}` : 'Marca removida';
}

/** Resumo para o agente (project action=context). */
function summary(timeline) {
  const b = timeline?.brand;
  if (!b) return null;
  return { kit: b.name, kitId: b.kitId, colors: b.colors, fonts: b.fonts, captions: { preset: b.captionPreset, ...b.styles.caption }, logo: b.logo ? b.logo.corner : null };
}

module.exports = {
  brandKits: { list, get, save, remove, setLogo, clearLogo, logoPath, setShortsMusic, clearShortsMusic, shortsMedia, defaultKit, applyToProject, applyDefault, snapshot, fontList, addFont, fontPath, registerFonts, styleFor, graphicTheme, setBrand, followLogo, summary, cleanBrand }
};
