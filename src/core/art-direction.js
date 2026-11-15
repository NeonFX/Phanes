'use strict';

/**
 * Direção de arte por projeto — sistema visual ORIGINAL do Creative Studio.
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
const { storage, atomicWriteJsonSync } = require('./storage');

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
    transition: { in: 'fade-rise', out: 'fade', duration: 0.45 }
  },
  'studio-paper': {
    label: 'Studio Paper — educação, ideias, processos humanos',
    tone: ['aprender', 'aula', 'historia', 'ideia', 'conceito', 'livro', 'estudo', 'escola', 'professor', 'explicar', 'entender', 'pessoas', 'habito', 'mente', 'cultura'],
    palette: { bg: '#f1ebe0', bg2: '#e6dccb', surface: '#fbf8f2', line: '#cbbda6', ink: '#1d1c22', muted: '#6c6658', accent: '#c4553a', accent2: '#2f6f73', negative: '#b2412f', positive: '#3d7a4a' },
    fonts: { display: 'EB Garamond', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.06 },
    background: 'paper', glow: 0, radius: 0.012, stroke: 0.0028, shadow: 0.25,
    motion: { intensity: 0.45, ease: 'power2.out', easeOut: 'power1.in', enter: 0.7, exit: 0.45, stagger: 0.14, settle: 0.3 },
    transition: { in: 'fade', out: 'fade', duration: 0.5 }
  },
  signal: {
    label: 'Signal — negócios, vendas, resultados',
    tone: ['venda', 'vendas', 'cliente', 'clientes', 'lucro', 'receita', 'marketing', 'campanha', 'anuncio', 'negocio', 'empresa', 'mercado', 'preco', 'oferta', 'conversao', 'resultado', 'faturamento'],
    palette: { bg: '#0e0d0c', bg2: '#1a1714', surface: '#221e1a', line: '#3a332b', ink: '#f6f1ea', muted: '#9a8f82', accent: '#f29a2e', accent2: '#e9d8b8', negative: '#e2574c', positive: '#7cc37a' },
    fonts: { display: 'Inter', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'upper', tracking: 0.05 },
    background: 'glow-vignette', glow: 0.45, radius: 0.016, stroke: 0.0032, shadow: 0.55,
    motion: { intensity: 0.8, ease: 'expo.out', easeOut: 'power2.in', enter: 0.5, exit: 0.35, stagger: 0.09, settle: 0.2 },
    transition: { in: 'fade-scale', out: 'fade', duration: 0.4 }
  },
  'clean-light': {
    label: 'Clean Light — institucional, saúde, finanças pessoais',
    tone: ['saude', 'financas', 'banco', 'seguro', 'familia', 'casa', 'investimento', 'corporativo', 'servico', 'atendimento', 'qualidade'],
    palette: { bg: '#f6f8fb', bg2: '#e9eef5', surface: '#ffffff', line: '#cfd8e3', ink: '#14202e', muted: '#5d6b7c', accent: '#2457d6', accent2: '#12a28a', negative: '#d0443a', positive: '#18995a' },
    fonts: { display: 'Inter', displayWeight: 700, body: 'Inter', bodyWeight: 400, mono: 'JetBrains Mono', labelCase: 'none', tracking: 0.01 },
    background: 'soft-gradient', glow: 0, radius: 0.02, stroke: 0.003, shadow: 0.2,
    motion: { intensity: 0.5, ease: 'power2.out', easeOut: 'power1.in', enter: 0.6, exit: 0.4, stagger: 0.12, settle: 0.3 },
    transition: { in: 'fade-rise', out: 'fade', duration: 0.45 }
  }
};

/** Escala tipográfica relativa à altura (16:9) ou largura (9:16) — o lado curto. */
const TYPE_SCALE = { display: 0.105, title: 0.074, body: 0.047, label: 0.032, min: 0.026 };

function dims(projectId) {
  const p = storage.getProject(projectId);
  if (!p) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado');
  const vertical = /9:16|4:5/.test(p.format || '');
  const H = /720/.test(p.resolution || '') ? 720 : /2160|4k/i.test(p.resolution || '') ? 2160 : 1080;
  return vertical ? { width: H, height: Math.round(H * (p.format === '4:5' ? 1.25 : 16 / 9)), vertical } : { width: Math.round(H * 16 / 9), height: H, vertical };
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

function build(projectId, systemId, overrides = {}) {
  const base = SYSTEMS[systemId];
  if (!base) fail('UNKNOWN_ART_SYSTEM', `Sistema desconhecido: ${systemId}. Use ${Object.keys(SYSTEMS).join(', ')}`);
  const d = dims(projectId);
  const unit = Math.min(d.width, d.height);
  const palette = { ...base.palette };
  for (const [k, v] of Object.entries(overrides.palette || {})) {
    if (!(k in palette)) fail('INVALID_ART', `Cor desconhecida: ${k}`);
    if (!HEX.test(v)) fail('INVALID_ART', `Cor inválida para ${k}: use #rrggbb`);
    palette[k] = v;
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
  systems: () => Object.entries(SYSTEMS).map(([id, s]) => ({ id, label: s.label, palette: s.palette, fonts: s.fonts, background: s.background, motion: s.motion })),
  suggest,
  get(projectId) {
    try { return JSON.parse(fs.readFileSync(file(projectId), 'utf8')); } catch { return null; }
  },
  /** Define (ou recalcula) a direção do projeto. Sem system: escolhe pelo texto fornecido. */
  set(projectId, { system, text = '', overrides = {}, reason } = {}) {
    const pick = system ? { system, reason: reason || 'Escolhido explicitamente.' } : suggest(text);
    const art = build(projectId, pick.system, overrides);
    art.reason = pick.reason; art.updatedAt = new Date().toISOString();
    atomicWriteJsonSync(file(projectId), art);
    return art;
  },
  ensure(projectId, text) { return this.get(projectId) || this.set(projectId, { text }); },
  build
};

module.exports = { artDirection, ART_SYSTEMS: SYSTEMS, TYPE_SCALE };
