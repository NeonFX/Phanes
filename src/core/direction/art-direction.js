'use strict';

/**
 * Direção de arte por projeto — sistema visual ORIGINAL do Phanes.
 *
 * Um projeto tem UMA direção de arte (analysis/direction/art-direction.json) que todas as cenas
 * narrativas, títulos e callouts consomem: paleta, tipografia (apenas fontes OFL embarcadas),
 * escala tipográfica relativa à altura do quadro, margens/grade, tratamento de fundo, brilho,
 * intensidade de movimento, easing e transições. A coesão vem de reaproveitar os mesmos tokens
 * em todas as cenas; o reviewer compara o hash dos tokens usados por cena.
 *
 * O sistema é escolhido pelo CONTEÚDO (tom do assunto) e pelo formato; não reproduz a identidade
 * de nenhuma referência (o benchmark usa preto/vermelho; aqui isso não é padrão).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, atomicWriteJsonSync } = require('../storage');

const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const HEX = /^#[0-9a-f]{6}$/i;

/** Sistemas originais. Fontes: só as embarcadas (Inter, EB Garamond, JetBrains Mono). */
const SYSTEMS = {
  'night-lab': {
    label: 'Night Lab — tecnologia, software, IA',
    tone: ['software', 'app', 'aplicativo', 'editor', 'codigo', 'ia', 'inteligencia', 'dados', 'sistema', 'automacao', 'tecnologia', 'timeline', 'transcricao', 'api', 'ferramenta', 'algoritmo', 'video', 'render'],
    palette: { bg: '#0b1016', bg2: '#121a24', surface: '#17212d', line: '#2a3a4c', ink: '#eef3f8', muted: '#8696a8', accent: '#38d0c0', accent2: '#f0b44a', negative: '#ee6a6a', positive: '#5ad48a' },
    fonts: { display: 'Inter', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.04 },
    background: 'grid-vignette', glow: 0.32, radius: 0.018, stroke: 0.0032, shadow: 0.5,
    motion: { intensity: 0.7, ease: 'power3.out', easeOut: 'power2.in', enter: 0.55, exit: 0.4, stagger: 0.1, settle: 0.25 },
    transition: { in: 'fade-rise', out: 'fade', duration: 0.45 },
    look: { grammar: 'kinetic', particles: 'dust', floor: true, bloom: 0.75, grain: 0.06, camSpeed: 0.95 }
  },
  'studio-paper': {
    label: 'Studio Paper — educação, ideias, processos humanos',
    tone: ['aprender', 'aula', 'historia', 'ideia', 'conceito', 'livro', 'estudo', 'escola', 'professor', 'explicar', 'entender', 'pessoas', 'habito', 'mente', 'cultura'],
    palette: { bg: '#f1ebe0', bg2: '#e6dccb', surface: '#fbf8f2', line: '#cbbda6', ink: '#1d1c22', muted: '#6c6658', accent: '#c4553a', accent2: '#2f6f73', negative: '#b2412f', positive: '#3d7a4a' },
    fonts: { display: 'EB Garamond', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.06 },
    background: 'paper', glow: 0, radius: 0.012, stroke: 0.0028, shadow: 0.25,
    motion: { intensity: 0.45, ease: 'power2.out', easeOut: 'power1.in', enter: 0.7, exit: 0.45, stagger: 0.14, settle: 0.3 },
    transition: { in: 'fade', out: 'fade', duration: 0.5 },
    look: { grammar: 'editorial', particles: 'none', floor: false, bloom: 0, grain: 0.06, camSpeed: 1.3, heavy: 700, strong: 700 }
  },
  signal: {
    label: 'Signal — negócios, vendas, resultados',
    tone: ['venda', 'vendas', 'cliente', 'clientes', 'lucro', 'receita', 'marketing', 'campanha', 'anuncio', 'negocio', 'empresa', 'mercado', 'preco', 'oferta', 'conversao', 'resultado', 'faturamento'],
    palette: { bg: '#0e0d0c', bg2: '#1a1714', surface: '#221e1a', line: '#3a332b', ink: '#f6f1ea', muted: '#9a8f82', accent: '#f29a2e', accent2: '#e9d8b8', negative: '#e2574c', positive: '#7cc37a' },
    fonts: { display: 'Inter', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.05 },
    background: 'glow-vignette', glow: 0.45, radius: 0.016, stroke: 0.0032, shadow: 0.55,
    motion: { intensity: 0.8, ease: 'expo.out', easeOut: 'power2.in', enter: 0.5, exit: 0.35, stagger: 0.09, settle: 0.2 },
    transition: { in: 'fade-scale', out: 'fade', duration: 0.4 },
    look: { grammar: 'kinetic', particles: 'dust', floor: false, bloom: 0.9, grain: 0.07, camSpeed: 0.85 }
  },
  'clean-light': {
    label: 'Clean Light — institucional, saúde, finanças pessoais',
    tone: ['saude', 'financas', 'banco', 'seguro', 'familia', 'casa', 'investimento', 'corporativo', 'servico', 'atendimento', 'qualidade'],
    palette: { bg: '#f6f8fb', bg2: '#e9eef5', surface: '#ffffff', line: '#cfd8e3', ink: '#14202e', muted: '#5d6b7c', accent: '#2457d6', accent2: '#12a28a', negative: '#d0443a', positive: '#18995a' },
    fonts: { display: 'Inter', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'none', tracking: 0.01 },
    background: 'soft-gradient', glow: 0, radius: 0.02, stroke: 0.003, shadow: 0.2,
    motion: { intensity: 0.5, ease: 'power2.out', easeOut: 'power1.in', enter: 0.6, exit: 0.4, stagger: 0.12, settle: 0.3 },
    transition: { in: 'fade-rise', out: 'fade', duration: 0.45 },
    look: { grammar: 'elegant', particles: 'none', floor: false, bloom: 0, grain: 0.03, camSpeed: 1.2 }
  },
  nocturne: {
    label: 'Nocturne — cidade, noite, viagem, cultura urbana (paleta tirada do material filmado)',
    tone: ['cidade', 'cidades', 'noite', 'noturno', 'noturna', 'madrugada', 'rua', 'ruas', 'avenida', 'bairro', 'urbano', 'urbana', 'luz', 'luzes', 'neon', 'janela', 'janelas', 'viagem', 'metropole', 'centro', 'praca', 'escuro', 'lua', 'entardecer', 'anoitecer'],
    palette: { bg: '#07080d', bg2: '#0d0f18', surface: '#141725', line: '#2a2e44', ink: '#f5f1ea', muted: '#9a96a6', accent: '#ffb35c', accent2: '#ff5c8a', negative: '#ff6b6b', positive: '#7fe0a8' },
    fonts: { display: 'EB Garamond', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.12 },
    background: 'glow-vignette', glow: 0.5, radius: 0.006, stroke: 0.0022, shadow: 0.6,
    motion: { intensity: 0.55, ease: 'power3.out', easeOut: 'power2.in', enter: 0.9, exit: 0.6, stagger: 0.16, settle: 0.4 },
    transition: { in: 'fade', out: 'fade', duration: 0.6 },
    look: { grammar: 'elegant', particles: 'bokeh', particleCount: 46, floor: false, bloom: 0.55, grain: 0.08, camSpeed: 1.5, tilt: 1.2, dolly: 0.05, heavy: 700, strong: 700, labelTracking: 0.22 }
  },
  documentary: {
    label: 'Documentary — história, sociedade, natureza, histórias humanas',
    tone: ['historia', 'historico', 'sociedade', 'comunidade', 'natureza', 'memoria', 'guerra', 'familia', 'vida', 'pessoas', 'trabalho', 'pais', 'cultura', 'tradicao', 'documentario', 'arquivo', 'decada', 'seculo'],
    palette: { bg: '#0f0e0c', bg2: '#181612', surface: '#1f1c17', line: '#3b362d', ink: '#efe8db', muted: '#a39a8a', accent: '#d9a441', accent2: '#8fb0a8', negative: '#c8553d', positive: '#8fb36b' },
    fonts: { display: 'EB Garamond', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.16 },
    background: 'glow-vignette', glow: 0, radius: 0.004, stroke: 0.0022, shadow: 0.4,
    motion: { intensity: 0.4, ease: 'power2.out', easeOut: 'power1.in', enter: 1.0, exit: 0.7, stagger: 0.18, settle: 0.45 },
    transition: { in: 'fade', out: 'fade', duration: 0.7 },
    look: { grammar: 'editorial', particles: 'dust', particleCount: 30, floor: false, bloom: 0, grain: 0.11, camSpeed: 1.6, tilt: 0.6, dolly: 0.035, lights: 1, heavy: 700, strong: 700, labelTracking: 0.2 }
  }
};

/**
 * Paleta a partir do material filmado: amostra quadros (FFmpeg, 64×36), separa as luzes saturadas por
 * matiz (acento = luz dominante; acento 2 = segunda luz com matiz distante ≥ 50°) e tinge as sombras
 * com o matiz das sombras reais. Retorna null se não houver material utilizável.
 */
// Quadros do material: o FFmpeg e o FFprobe vêm do localizador (o instalado não está no PATH de quem compra; pelo
// nome, a paleta voltava vazia em silêncio). Cada amostra é um processo (~1 s no Windows): prefetchPalette as tira
// fora da thread principal e guarda aqui; a versão síncrona só roda o que faltar.
const paletteSamples = new Map();
const tools = () => { const c = require('../../integrations/tool-locator').getToolCapabilities(); return { ffmpeg: c.ffmpeg?.path || 'ffmpeg', ffprobe: c.ffprobe?.path || 'ffprobe' }; };
const sampleFiles = files => files.filter(x => x && fs.existsSync(x)).slice(0, 8);
const sampleCount = (f, samples) => (/\.(png|jpe?g|webp)$/i.test(f) ? 1 : samples);
function sampleKey(f, n) { try { const st = fs.statSync(f); return `${f}|${st.size}|${st.mtimeMs}|${n}`; } catch { return null; } }
const probeArgs = f => ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f];
const frameArgs = (f, dur, i, n) => ['-v', 'error', ...(dur ? ['-ss', String(((i + 0.5) / n) * dur)] : []), '-i', f, '-frames:v', '1', '-vf', 'scale=64:36:flags=area,format=rgb24', '-f', 'rawvideo', 'pipe:1'];
const MAX_FRAME = 1e7;
/** quadros 64×36 RGB de um arquivo, na ordem (falha de um quadro só o tira da amostra) */
function sampleFile(f, n) {
  const key = sampleKey(f, n);
  if (key && paletteSamples.has(key)) return paletteSamples.get(key);
  const { spawnSync } = require('node:child_process');
  const t = tools();
  const pr = spawnSync(t.ffprobe, probeArgs(f), { windowsHide: true });
  const dur = pr.status === 0 ? Number(String(pr.stdout || '').trim()) || 0 : 0;
  const frames = [];
  for (let i = 0; i < n; i++) {
    const r = spawnSync(t.ffmpeg, frameArgs(f, dur, i, n), { windowsHide: true, maxBuffer: MAX_FRAME });
    if (r.status === 0 && !r.error && r.stdout) frames.push(r.stdout);
  }
  if (key) paletteSamples.set(key, frames);
  return frames;
}
async function sampleFileAsync(f, n) {
  const key = sampleKey(f, n);
  if (key && paletteSamples.has(key)) return paletteSamples.get(key);
  const { runTool } = require('../lib/off-thread-spawn');
  const t = tools();
  const pr = await runTool(t.ffprobe, probeArgs(f));
  const dur = pr.status === 0 ? Number(pr.stdout.toString().trim()) || 0 : 0;
  const got = await Promise.all(Array.from({ length: n }, (_, i) => runTool(t.ffmpeg, frameArgs(f, dur, i, n))));
  const frames = got.filter(r => r.status === 0 && r.stdout.length <= MAX_FRAME).map(r => r.stdout);
  if (key) paletteSamples.set(key, frames);
  return frames;
}
/** Amostra o material da paleta fora da thread principal (dois arquivos por vez); paletteFromMedia depois só lê. */
async function prefetchPalette(files, { samples = 6 } = {}) {
  const list = sampleFiles(files || []);
  for (let i = 0; i < list.length; i += 2) await Promise.all(list.slice(i, i + 2).map(f => sampleFileAsync(f, sampleCount(f, samples)).catch(() => null)));
}

function paletteFromMedia(files, { light = false, samples = 6 } = {}) {
  const px = [];
  let sampled = 0;
  for (const f of sampleFiles(files)) {
    for (const buf of sampleFile(f, sampleCount(f, samples))) {
      for (let k = 0; k + 2 < buf.length; k += 3) px.push([buf[k], buf[k + 1], buf[k + 2]]);
      sampled++;
    }
  }
  if (px.length < 500) return null;
  const hsl = ([r, g, b]) => { r /= 255; g /= 255; b /= 255; const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn; if (!d) return [0, 0, l]; const s = d / (1 - Math.abs(2 * l - 1)); const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return [h * 60, s, l]; };
  const hex = (h, s, l) => { s = Math.max(0, Math.min(1, s)); const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2; const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]; return '#' + [r, g, b].map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join(''); };
  const HSL = px.map(hsl);
  const bins = Array.from({ length: 24 }, () => ({ w: 0, x: 0, y: 0 }));
  for (const [h, s, l] of HSL) if (s > 0.3 && l > 0.35 && l < 0.92) { const w = s * s * l; const b = bins[Math.floor(h / 15) % 24]; b.w += w; b.x += Math.cos(h * Math.PI / 180) * w; b.y += Math.sin(h * Math.PI / 180) * w; }
  const ranked = bins.map((b, i) => ({ i, w: b.w, h: b.w ? (Math.atan2(b.y, b.x) * 180 / Math.PI + 360) % 360 : i * 15 + 7.5 })).sort((a, b) => b.w - a.w);
  if (!ranked[0].w) return null;
  const hd = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  const a1 = ranked[0].h, second = ranked.find(r => r.w > ranked[0].w * 0.08 && hd(r.h, a1) >= 50), a2 = second ? second.h : (a1 + 28) % 360; // sem segunda luz no material: harmonia análoga (nunca um complemento inventado)
  const darks = HSL.filter(([, , l]) => l < 0.25);
  const sv = darks.reduce((acc, [h, s]) => { acc.x += Math.cos(h * Math.PI / 180) * s; acc.y += Math.sin(h * Math.PI / 180) * s; return acc; }, { x: 0, y: 0 });
  const sh = (Math.atan2(sv.y, sv.x) * 180 / Math.PI + 360) % 360, ss = Math.min(0.45, darks.length ? Math.hypot(sv.x, sv.y) / darks.length * 1.4 : 0);
  const palette = light
    ? { bg: hex(sh, Math.min(0.25, ss), 0.93), bg2: hex(sh, Math.min(0.25, ss), 0.88), surface: hex(sh, 0.15, 0.97), line: hex(sh, 0.15, 0.78), ink: hex(sh, 0.25, 0.12), muted: hex(sh, 0.12, 0.42), accent: hex(a1, 0.72, 0.42), accent2: hex(a2, 0.55, 0.38) }
    : { bg: hex(sh, ss, 0.045), bg2: hex(sh, ss, 0.085), surface: hex(sh, ss * 0.8, 0.12), line: hex(sh, ss * 0.6, 0.24), ink: hex(a1, 0.25, 0.95), muted: hex(sh, 0.12, 0.64), accent: hex(a1, 0.9, 0.64), accent2: hex(a2, 0.8, 0.62) };
  return { palette, sampled, hues: { accent: Math.round(a1), accent2: Math.round(a2), shadow: Math.round(sh), secondFromMedia: Boolean(second) } };
}

/** Escala tipográfica relativa à altura (16:9) ou largura (9:16) — o lado curto. */
const TYPE_SCALE = { display: 0.105, title: 0.074, body: 0.047, label: 0.032, min: 0.026 };

function dims(projectId) {
  const p = storage.getProject(projectId);
  if (!p) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado');
  const vertical = /9:16|4:5/.test(p.format || '');
  const H = /720/.test(p.resolution || '') ? 720 : /2160|4k/i.test(p.resolution || '') ? 2160 : 1080;
  return vertical ? { width: H, height: Math.round(H * (p.format === '4:5' ? 1.25 : 16 / 9)), vertical } : { width: Math.round(H * 16 / 9), height: H, vertical };
}

/** Vídeos/imagens de filmagem do projeto (não áudio, não renders de composição). */
function projectMediaFiles(projectId) {
  try {
    const raw = storage.projectPaths(projectId).raw || path.join(storage.projectPaths(projectId).root || '', 'raw');
    return fs.readdirSync(raw).filter(f => /\.(mp4|mov|mkv|webm|jpe?g|png)$/i.test(f) && !/^evidence_|^voice|^tts|^narr/i.test(f)).map(f => path.join(raw, f));
  } catch { return []; }
}

function file(projectId) {
  const dir = path.join(storage.projectPaths(projectId).analysis, 'direction');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'art-direction.json');
}

/** Escolhe o sistema pelo tom do conteúdo (contagem de termos no texto). */
function suggest(text = '') {
  const t = ` ${fold(text).replace(/[^a-z0-9 ]+/g, ' ')} `;
  const scores = Object.entries(SYSTEMS).map(([id, s]) => ({ id, score: s.tone.reduce((n, w) => n + (t.split(` ${w} `).length - 1), 0) }));
  scores.sort((a, b) => b.score - a.score);
  const best = scores[0].score > 0 ? scores[0] : { id: 'night-lab', score: 0 };
  return { system: best.id, scores, reason: best.score > 0 ? `Tom do conteúdo: ${best.score} termo(s) de "${SYSTEMS[best.id].label}"` : 'Sem tom dominante; sistema neutro escuro.' };
}

const FONTS = ['Inter', 'EB Garamond', 'JetBrains Mono'];
/** Sistema escrito pelo agente para ESTE projeto: tokens completos validados, sem herdar paleta de preset. */
function customBase(c = {}) {
  if (!c || typeof c !== 'object') fail('INVALID_ART', 'custom: { label, palette{bg,bg2,surface,line,ink,muted,accent,accent2,negative,positive}, fonts{display,body,mono,...}, background, motion, transition, look }');
  const ref = SYSTEMS['night-lab'];
  const palette = {};
  for (const k of Object.keys(ref.palette)) { const v = c.palette?.[k]; if (!HEX.test(String(v || ''))) fail('INVALID_ART', `custom.palette.${k}: #rrggbb obrigatório (defina a paleta inteira)`); palette[k] = v; }
  const fonts = { ...ref.fonts, ...(c.fonts || {}) };
  for (const k of ['display', 'body', 'mono']) if (!FONTS.includes(fonts[k])) fail('INVALID_ART', `custom.fonts.${k}: use uma fonte embarcada (${FONTS.join(', ')})`);
  const backgrounds = [...new Set(Object.values(SYSTEMS).map(x => x.background))];
  const background = c.background || 'soft-gradient'; if (!backgrounds.includes(background)) fail('INVALID_ART', `custom.background: ${backgrounds.join(' | ')}`);
  const num = (v, d, a, b) => Number.isFinite(+v) ? Math.max(a, Math.min(b, +v)) : d;
  return { label: String(c.label || 'Sistema autoral').slice(0, 80), tone: [], palette, fonts, background, glow: num(c.glow, 0, 0, 1), radius: num(c.radius, 0.012, 0, 0.06), stroke: num(c.stroke, 0.0028, 0.001, 0.01), shadow: num(c.shadow, 0.3, 0, 1),
    motion: { ...ref.motion, ...(c.motion || {}) }, transition: { ...ref.transition, ...(c.transition || {}) }, look: { ...(c.look || {}) } };
}

function build(projectId, systemId, overrides = {}) {
  const base = systemId === 'custom' ? customBase(overrides.custom) : SYSTEMS[systemId];
  if (!base) fail('UNKNOWN_ART_SYSTEM', `Sistema desconhecido: ${systemId}. Use custom (tokens autorais) ou ${Object.keys(SYSTEMS).join(', ')}`);
  const d = dims(projectId);
  const unit = Math.min(d.width, d.height);
  const palette = { ...base.palette };
  for (const [k, v] of Object.entries(overrides.palette || {})) {
    if (!(k in palette)) fail('INVALID_ART', `Cor desconhecida: ${k}`);
    if (!HEX.test(v)) fail('INVALID_ART', `Cor inválida para ${k}: use #rrggbb`);
    palette[k] = v;
  }
  // paleta tirada do material filmado do projeto (quando há): cada vídeo ganha a cor da sua própria luz
  let paletteSource = 'system', paletteHues = null;
  // sistema autoral: a paleta inteira foi decidida pelo agente; não é substituída pela luz do material
  const mediaFiles = systemId === 'custom' ? [] : overrides.mediaFiles || (overrides.paletteFromMedia === false ? [] : projectMediaFiles(projectId));
  if (overrides.paletteFromMedia !== false && mediaFiles.length) {
    const derived = paletteFromMedia(mediaFiles, { light: ['paper', 'soft-gradient'].includes(overrides.background || base.background) });
    if (derived) { for (const [k, v] of Object.entries(derived.palette)) if (!(overrides.palette || {})[k]) palette[k] = v; paletteSource = `media (${derived.sampled} quadros)`; paletteHues = derived.hues; }
  }
  const motion = { ...base.motion, ...(overrides.motion || {}) };
  motion.intensity = Math.max(0.1, Math.min(1, Number(motion.intensity) || 0.5));
  const type = Object.fromEntries(Object.entries(TYPE_SCALE).map(([k, v]) => [k, Math.round(v * unit * (overrides.typeScale || 1))]));
  const art = {
    version: 1, system: systemId, label: base.label, ...d, unit,
    palette, fonts: { ...base.fonts, ...(overrides.fonts || {}) }, type,
    margin: { x: Math.round(d.width * (d.vertical ? 0.08 : 0.075)), y: Math.round(d.height * (d.vertical ? 0.1 : 0.09)) },
    grid: { columns: d.vertical ? 6 : 12, gutter: Math.round(unit * 0.02) },
    radius: Math.round(base.radius * unit), stroke: Math.max(2, Math.round(base.stroke * unit)),
    background: overrides.background || base.background, glow: overrides.glow ?? base.glow, shadow: base.shadow,
    look: { ...(base.look || {}), ...(overrides.look || {}) }, paletteSource, paletteHues,
    motion, transition: { ...base.transition, ...(overrides.transition || {}) },
    rules: {
      maxVisibleElements: 7, maxWordsPerLabel: 5, maxCharsPerLine: d.vertical ? 22 : 34,
      minTextPx: type.min, minEvidenceWidth: d.vertical ? 0.84 : 0.62,
      captions: 'ocultas durante cenas em tela cheia (a cena carrega o texto)'
    }
  };
  art.hash = crypto.createHash('sha256').update(JSON.stringify({ ...art, hash: undefined })).digest('hex').slice(0, 16);
  return art;
}

const artDirection = {
  systems: () => Object.entries(SYSTEMS).map(([id, s]) => ({ id, label: s.label, palette: s.palette, fonts: s.fonts, background: s.background, motion: s.motion, look: s.look })),
  suggest,
  get(projectId) {
    try { return JSON.parse(fs.readFileSync(file(projectId), 'utf8')); } catch { return null; }
  },
  /** Define (ou recalcula) a direção do projeto. Sem system: escolhe pelo texto fornecido. */
  set(projectId, { system, text = '', overrides = {}, reason } = {}) {
    const pick = system ? { system, reason: reason || 'Escolhido explicitamente.' } : suggest(text);
    const art = build(projectId, pick.system, overrides);
    art.reason = pick.reason; art.updatedAt = new Date().toISOString();
    // sugestão por vocabulário de tom é ponto de partida, não decisão: fica marcada como provisória
    art.chosenBy = !system ? 'keyword-suggestion' : system === 'custom' ? 'agent-authored' : 'explicit';
    art.provisional = !system;
    if (system === 'custom') art.custom = overrides.custom;
    atomicWriteJsonSync(file(projectId), art);
    return art;
  },
  ensure(projectId, text) { return this.get(projectId) || this.set(projectId, { text }); },
  /** Antes de set/ensure num caminho assíncrono: amostra o material da paleta fora da thread principal. */
  async prefetch(projectId, { system, overrides = {} } = {}) {
    if (system === 'custom' || overrides.paletteFromMedia === false) return;
    await prefetchPalette(overrides.mediaFiles || projectMediaFiles(projectId));
  },
  build
};

module.exports = { artDirection, ART_SYSTEMS: SYSTEMS, TYPE_SCALE, paletteFromMedia, prefetchPalette };
