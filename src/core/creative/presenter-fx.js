'use strict';

/**
 * Biblioteca ORIGINAL de efeitos com apresentador (Phanes).
 *
 * Sete famílias, um pipeline: todas usam o mesmo segmento de profundidade (matte + âncoras
 * corporais + mãos do presenter-depth-service), o mesmo clipe de recorte (faixa dp1) e camadas
 * comuns da timeline (texto, imagem, vídeo) com a propriedade animável "depth" — negativa =
 * atrás do apresentador, positiva = na frente. Tudo vira clipes e keyframes editáveis: preview,
 * export, salvamento/reabertura e MCP usam o mesmo dado.
 *
 * Cada aplicação forma um GRUPO (fx.group): o clipe-cabeça guarda efeito, parâmetros e janela,
 * permitindo atualizar (reaplica com parâmetros novos), desativar ou remover o grupo inteiro.
 * Cada elemento registra eventos visuais (fx.events) que o sound design usa para sincronizar
 * o impacto sonoro ao instante visual.
 */
const crypto = require('node:crypto');
const { timelineEngine } = require('../timeline/timeline-engine');
const { mediaService } = require('../media/media-service');
const compositor = require('../../engine/compositor');
const { presenterDepthService: depth } = require('../vision/presenter-depth-service');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r3 = v => Math.round(v * 1000) / 1000;
const r1 = v => Math.round(v * 10) / 10;
const fail = (code, message, extra = {}) => { throw Object.assign(new Error(message), { code, ...extra }); };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9%$]/g, '');

const EFFECTS = {
  'keyword': { label: 'Palavra-chave sobre o apresentador', needsHands: false, depth: false, params: { text: 'string (obrigatório; curta). "a|b|c" troca a frase NO MESMO LUGAR, cada uma no instante em que é dita', dim: '0–1: escurece, desfoca e dessatura o apresentador atrás da frase (0 = texto sobre a imagem limpa)', position: 'lower|center|top (padrão: lower sem dim, center com dim)', accent: '#hex em que cada palavra ENTRA antes de esfriar', color: '#hex do texto (padrão branco)', emphasis: 'palavras que permanecem na cor de ênfase', size: 'auto|px', font: 'família', punchIn: 'bool (padrão true sem dim)' } },
  'text-behind': { label: 'Texto atrás do apresentador', needsHands: false, params: { text: 'string (obrigatório)', reveal: 'word|scale|rise', position: 'behind-head|center|top', color: '#hex', font: 'família', size: 'auto|px', punchIn: 'bool (padrão true)', exit: 'fade|rise|shrink' } },
  'depth-orbit': { label: 'Cartões em órbita', needsHands: false, params: { media: '[mediaName] 2–6 imagens/vídeos do projeto', turns: 'voltas (padrão 0.75)', radius: 'fração da largura (padrão auto)', cardSize: 'fração do lado menor (0.24)', direction: '1|-1' } },
  'hand-carousel': { label: 'Carrossel reativo às mãos', needsHands: true, params: { media: '[mediaName] 3–6', depth: 'front|behind', cardSize: 'fração (0.22)', follow: '0–1 (padrão 0.8)' } },
  'photo-reveal': { label: 'Fotos em sequência', needsHands: false, params: { media: '[mediaName] 1–6', cardSize: 'fração do lado menor (0.3; 0.36 em 9:16)', atWords: '[palavra] uma por foto (opcional)', side: 'alternate|left|right', exit: 'fall|fade' } },
  'cutout-freeze': { label: 'Freeze com recorte', needsHands: false, params: { text: 'título (opcional)', outlineColor: '#hex', outlineWidth: 'px (10)', dim: '0–1 (0.55)' } },
  'screen-composition': { label: 'Tela em perspectiva', needsHands: false, params: { mediaName: 'gravação de tela/imagem (obrigatório)', side: 'auto|left|right', size: 'fração da largura', tilt: 'graus (18)', depth: 'behind|front', interactive: 'bool: segue a mão quando o tracking é confiável', clickAtWords: '[palavra]' } },
  'background-replace': { label: 'Troca de fundo', needsHands: false, params: { mediaName: 'imagem/vídeo/composição renderizada', color: '#hex (sem mídia)', dim: '0–1', blur: '0–1' } }
};

/* ------------------------------------------------------------------ utilidades */

function spokenAt(timeline, phrase, after = 0) {
  const { reviewEvidence } = require('../review/review-evidence');
  const words = reviewEvidence.editedWords(timeline);
  const toks = String(phrase || '').split(/\s+/).map(fold).filter(Boolean);
  if (!toks.length) return null;
  for (let i = 0; i + toks.length <= words.length; i++) {
    if (words[i].start < after - 1e-6) continue;
    if (toks.every((t, j) => words[i + j].token === t)) return { start: words[i].start, end: words[i + toks.length - 1].end, words: words.slice(i, i + toks.length) };
  }
  return null;
}

function mediaDims(pid, name) {
  const info = mediaService.lookupMediaSync(pid, name);
  if (!info) fail('MEDIA_NOT_FOUND', `Mídia não encontrada no projeto: ${name}`);
  return { w: info.width || 1920, h: info.height || 1080, image: Boolean(info.isImage), duration: info.duration || null };
}

/** Escala para que uma mídia (fit contain no quadro W×H) ocupe `targetW` px de largura. */
function scaleForWidth(W, H, mw, mh, targetW) {
  const k = Math.min(W / mw, H / mh);
  return targetW / (mw * k);
}

class FxBuilder {
  constructor(pid, timeline, base, seg, group, effect, t0, t1) {
    Object.assign(this, { pid, timeline, base, seg, group, effect, t0, t1 });
    this.W = timeline.settings.width; this.H = timeline.settings.height;
    this.ops = []; this.events = []; this.created = []; this.notes = [];
    this.busy = {};
    for (const c of timeline.clips) if (/^fx\d+$/.test(c.trackId)) (this.busy[c.trackId] ||= []).push([c.start, c.start + c.duration]);
    this.tracks = new Set(timeline.tracks.map(t => t.id));
    const tOps = depth.trackOps(timeline);
    this.ops.push(...tOps);
    this.dpIndex = tOps.length ? tOps[0].index : timeline.tracks.find(t => t.id === 'dp1').index;
    this.tracks.add('dp1');
    this.n = 0;
  }
  lane(a, b) {
    for (let i = 1; i <= 8; i++) {
      const id = `fx${i}`;
      if (!(this.busy[id] || []).some(([x, y]) => a < y - 1e-6 && x < b - 1e-6)) {
        (this.busy[id] ||= []).push([a, b]);
        if (!this.tracks.has(id)) {
          this.ops.push({ type: 'addTrack', trackId: id, kind: 'overlay', name: `Profundidade ${i}`, role: 'depth-fx', index: this.dpIndex + 1 });
          this.tracks.add(id);
        }
        return id;
      }
    }
    fail('FX_LANES_FULL', 'Elementos demais sobrepostos nesta janela (máx. 8 faixas de profundidade).');
  }
  id(role) { return `${this.group}-${role}${this.n++}`; }
  event(t, kind, strength, clipId, label) { if (t >= this.t0 - 0.5 && t <= this.t1 + 1) this.events.push({ t: r3(t), kind, strength: r3(strength), clipId, label }); }
  meta(role, extra = {}) { return { group: this.group, effect: this.effect, role, ...extra }; }
  anchorsAt(t) { return depth.anchors(this.timeline, this.base, this.seg, clamp(t, this.base.start, this.base.start + this.base.duration - 1e-3)); }
  /** Âncoras amostradas e suavizadas (média móvel) na janela. */
  sampleAnchors(a, b, rate) {
    const out = [];
    const n = Math.max(2, Math.ceil((b - a) * rate) + 1);
    for (let i = 0; i < n; i++) { const t = a + ((b - a) * i) / (n - 1); out.push({ t, a: this.anchorsAt(t) }); }
    const valid = out.filter(s => s.a);
    if (!valid.length) fail('DEPTH_NO_SUBJECT', 'O apresentador não foi encontrado no trecho (matte vazio). Revise com presenter_depth action=review-mask.');
    for (const s of out) if (!s.a) s.a = valid.reduce((best, v) => (Math.abs(v.t - s.t) < Math.abs(best.t - s.t) ? v : best)).a;
    const smooth = (get, k = 3) => out.map((_, i) => { let sx = 0, n2 = 0; for (let j = -k; j <= k; j++) { const v = out[clamp(i + j, 0, out.length - 1)]; sx += get(v.a); n2++; } return sx / n2; });
    const fx = smooth(s => s.face.x), fy = smooth(s => s.face.y), hx = smooth(s => s.head.x), hy = smooth(s => s.head.y), cx = smooth(s => s.chest.x), cy = smooth(s => s.chest.y);
    return out.map((s, i) => ({ t: s.t, a: s.a, face: { x: fx[i], y: fy[i], w: s.a.face.w, h: s.a.face.h }, head: { x: hx[i], y: hy[i] }, chest: { x: cx[i], y: cy[i] } }));
  }
  subject(extra = {}) {
    const clipId = `${this.group}-subj`;
    const op = depth.subjectOp(this.timeline, extra.base || this.base, this.seg, { clipId, start: this.t0, end: this.t1, ...extra, fx: this.meta('subject', extra.fxMeta || {}) });
    this.ops.push(op); this.created.push(clipId);
    return clipId;
  }
  /** Adiciona mídia (imagem/vídeo) como elemento de profundidade. */
  media(name, a, b, { depthValue = -1, transform = {}, video, keyframes, role = 'card', inPoint = 0, color, effects, fit = 'contain' } = {}) {
    const trackId = this.lane(a, b), clipId = this.id(role);
    const info = mediaDims(this.pid, name);
    this.ops.push({ type: 'addMedia', clipId, mediaName: name, trackId, start: r3(a), duration: r3(b - a), inPoint: r3(inPoint), label: `${EFFECTS[this.effect].label} · ${name}`.slice(0, 100), transform: { fit, ...transform }, audio: { muted: true, volume: 0 }, depth: depthValue, fx: this.meta(role), video, color, effects, pass: 'depth' });
    if (keyframes) this.ops.push({ type: 'applyKeyframes', clipId, keyframes: rel(keyframes, a) });
    this.created.push(clipId);
    return { clipId, info };
  }
  text(text, a, b, { depthValue = -1, style, transform, animation, words, keyframes, role = 'title', backdrop, head = false } = {}) {
    const trackId = this.lane(a, b), clipId = this.id(role);
    this.ops.push({ type: 'addText', clipId, trackId, text, start: r3(a), duration: r3(b - a), preset: 'minimal', style, transform, animation, words, backdrop, pass: 'depth' });
    this.ops.push({ type: 'setClipProps', clipId, props: { depth: depthValue, fx: this.meta(role, head ? { head: true } : {}) } });
    if (keyframes) this.ops.push({ type: 'applyKeyframes', clipId, keyframes: rel(keyframes, a) });
    this.created.push(clipId);
    return clipId;
  }
}

/** Converte keyframes em tempo absoluto (timeline) para tempo local do clipe que começa em `a`. */
function rel(kf, a) {
  const out = {};
  for (const [k, list] of Object.entries(kf)) out[k] = list.map(x => ({ t: r3(Math.max(0, x.t - a)), v: Math.round(x.v * 1000) / 1000, e: x.e || 'linear' }));
  return out;
}

/** Taxa de amostragem de keyframes respeitando o limite de 200 por propriedade. */
const kfRate = dur => clamp(190 / Math.max(0.5, dur), 2, 15);

/* ------------------------------------------------------------------ famílias */

/** Largura real do texto (mesma fonte registrada que o compositor usa); estimativa se o canvas faltar. */
let measureCtx = null;
function textWidth(text, family, px, upper) {
  try {
    if (!measureCtx) { const cv = require('@napi-rs/canvas'); try { require('../fonts').registerBundledFonts(cv); } catch {} measureCtx = cv.createCanvas(8, 8).getContext('2d'); }
    measureCtx.font = `bold ${px}px "${family}"`;
    return measureCtx.measureText(upper ? text.toUpperCase() : text).width;
  } catch { return text.length * px * (upper ? 0.74 : 0.62); }
}

function captionTop(b) {
  // legendas ficam na faixa inferior: mantenha títulos acima de ~68% da altura
  return b.H * 0.18;
}

const BUILD = {
  /**
   * Palavra-chave sobre o apresentador, sem recorte: a frase entra palavra a palavra no tempo da fala, cada palavra
   * na cor de ênfase antes de esfriar. Com dim > 0 o quadro inteiro (apresentador incluso) escurece e desfoca atrás
   * da frase; "a|b|c" troca a frase no mesmo lugar sem o fundo piscar.
   */
  'keyword'(b, p) {
    const phrases = String(p.text || '').split('|').map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean).slice(0, 6);
    if (!phrases.length) fail('FX_PARAM_REQUIRED', 'keyword exige params.text (use "|" para trocar a frase no mesmo lugar).');
    const HEX = /^#[0-9a-f]{6}$/i;
    const dim = clamp(Number(p.dim) || 0, 0, 1), upper = p.uppercase !== false, family = p.font || b.look?.display || 'Inter';
    const accent = HEX.test(p.accent || '') ? p.accent : (HEX.test(b.look?.accent || '') ? b.look.accent : '#ff3b30'), ink = HEX.test(p.color || '') ? p.color : '#ffffff';
    const pos = ['lower', 'center', 'top'].includes(p.position) ? p.position : dim > 0 ? 'center' : 'lower';
    const y = pos === 'top' ? -b.H * 0.3 : pos === 'center' ? 0 : b.H * 0.24;
    const longest = phrases.reduce((a, s) => (s.length > a.length ? s : a), '');
    let size = Number.isFinite(+p.size) ? clamp(+p.size, 24, 600) : Math.round(Math.min(b.W, b.H) * (dim > 0 ? 0.105 : 0.072));
    const widest = textWidth(longest, family, size, upper) * 1.03, maxW = b.W * (b.H > b.W ? 0.9 : 0.8);
    if (widest > maxW) size = Math.max(24, Math.floor(size * maxW / widest));
    const emph = new Set(String(p.emphasis || '').split(/[\s,|]+/).map(fold).filter(Boolean));
    // cada frase entra quando é dita; sem a fala na janela, o tempo é dividido por igual
    const starts = []; let after = b.t0 - 0.4;
    phrases.forEach(text => { const said = spokenAt(b.timeline, text, after); const ok = said && said.start < b.t1 - 0.2 ? said : null; starts.push({ a: ok ? ok.start - 0.06 : null, said: ok }); if (ok) after = ok.end; });
    const each = (b.t1 - b.t0) / phrases.length;
    starts.forEach((s, i) => { const min = i ? starts[i - 1].a + 0.3 : b.t0; s.a = i === 0 ? b.t0 : clamp(s.a === null ? b.t0 + i * each : s.a, min, Math.max(min, b.t1 - 0.3 * (phrases.length - i))); });
    const style = { fontFamily: family, fontSize: size, bold: true, uppercase: upper, color: ink, align: 'center', letterSpacing: Math.round(size * -0.01), lineHeight: 1,
      shadowColor: dim > 0 ? accent : '#000000', shadowBlur: Math.round(size * (dim > 0 ? 0.42 : 0.16)), shadowOpacity: dim > 0 ? 0.9 : 0.5, shadowY: dim > 0 ? 0 : Math.round(size * 0.04),
      kinetic: { mode: 'heat', activeColor: accent, emphasisColor: accent, lead: 0.04, cool: 0.4 } };
    const ids = [];
    phrases.forEach((text, i) => {
      const a = starts[i].a, last = i === phrases.length - 1, z = last ? b.t1 : starts[i + 1].a, toks = text.split(' '), said = starts[i].said;
      const words = toks.map((w, j) => { const sw = said && said.words.length === toks.length ? said.words[j] : null; const item = { w, t: sw ? Math.max(0, sw.start - a - 0.05) : 0.05 + j * 0.16, d: sw ? Math.max(0.12, sw.end - sw.start) : 0.3 }; if (emph.has(fold(w))) item.e = 1; return item; });
      const id = b.text(text, a, z, { depthValue: 1, role: 'keyword', head: i === 0, style, transform: { x: 0, y: Math.round(y) }, animation: { in: { type: 'none' }, out: { type: 'fade', duration: last ? 0.3 : 0.08 } }, words,
        backdrop: dim > 0 ? { dim: 0.3 + 0.6 * dim, blur: 0.15 + 0.45 * dim, desaturate: 0.5 * dim, glow: accent, fadeIn: i === 0 ? 0.3 : 0, fadeOut: last ? 0.35 : 0 } : undefined });
      ids.push(id);
      b.event(a + words[0].t, 'title-reveal', i === 0 ? (dim > 0 ? 0.8 : 0.5) : 0.45, id, text.slice(0, 30));
    });
    b.event(b.t1 - 0.3, 'exit', 0.3, ids[ids.length - 1]);
    if (p.punchIn !== false && !dim) punchIn(b, 1.06);
    return { size, phrases: phrases.length, dim, position: pos, spoken: starts.filter(s => s.said).length };
  },

  'text-behind'(b, p) {
    const text = String(p.text || '').trim();
    if (!text) fail('FX_PARAM_REQUIRED', 'text-behind exige params.text');
    const vertical = b.H > b.W;
    const upper = p.uppercase !== false;
    const words = text.split(/\s+/);
    const lines = vertical && words.length > 1 && text.length > 9 ? [words.slice(0, Math.ceil(words.length / 2)).join(' '), words.slice(Math.ceil(words.length / 2)).join(' ')] : [text];
    const longest = Math.max(...lines.map(l => l.length));
    const family = p.font || b.look?.display || 'Inter';
    let size = Number.isFinite(+p.size) ? clamp(+p.size, 24, 600) : Math.round(clamp((b.W * 0.88) / (longest * 0.62), b.H * 0.05, b.H * (lines.length > 1 ? 0.16 : 0.3)));
    // cabe na largura útil (0.9 W) com a fonte real: palavras longas em 9:16 não podem sair do quadro
    const widest = Math.max(...lines.map(l => textWidth(l, family, size, upper) * 0.98));
    if (widest > b.W * 0.9) size = Math.max(24, Math.floor(size * (b.W * 0.9) / widest));
    const mid = (b.t0 + b.t1) / 2;
    const S = b.sampleAnchors(b.t0, b.t1, 2);
    const head = S.reduce((a, s) => a + s.head.y, 0) / S.length, faceY = S.reduce((a, s) => a + s.face.y, 0) / S.length, faceX = S.reduce((a, s) => a + s.face.x, 0) / S.length;
    const blockH = size * 1.05 * lines.length;
    let y = p.position === 'top' ? -b.H * 0.3 : p.position === 'center' ? faceY : head + blockH * 0.36;
    y = clamp(y, -b.H / 2 + blockH / 2 + b.H * 0.04, captionTop(b) - blockH / 2);
    const x = p.position === 'center' ? 0 : clamp(faceX * 0.25, -b.W * 0.1, b.W * 0.1);
    const style = { fontFamily: family, fontSize: size, bold: true, uppercase: upper, color: p.color || b.look?.ink || '#ffffff', align: 'center', letterSpacing: Math.round(size * -0.02), lineHeight: 0.95, shadowColor: '#000000', shadowBlur: Math.round(size * 0.12), shadowOpacity: 0.28, shadowY: Math.round(size * 0.03) };
    let words2;
    if (p.reveal === 'word' || !p.reveal) {
      const said = spokenAt(b.timeline, text, b.t0 - 0.6);
      const shown = lines.join(' ').split(/\s+/);
      if (said && said.words.length === shown.length && said.start <= b.t0 + 1.5) words2 = shown.map((w, i) => ({ w, t: Math.max(0, said.words[i].start - b.t0 - 0.06), d: Math.max(0.12, said.words[i].end - said.words[i].start) }));
      else words2 = shown.map((w, i) => ({ w, t: i * 0.14, d: 0.3 }));
      style.kinetic = { mode: 'reveal', lead: 0.04 };
    }
    const exit = p.exit || 'fade';
    const kf = { scale: [{ t: b.t0, v: 0.94, e: 'ease' }, { t: b.t0 + 0.55, v: 1, e: 'linear' }, { t: b.t1, v: 1.035, e: 'linear' }] };
    if (exit === 'rise') kf.y = [{ t: b.t1 - 0.45, v: y, e: 'ease' }, { t: b.t1, v: y - b.H * 0.12 }];
    if (exit === 'shrink') kf.scale.splice(2, 1, { t: b.t1 - 0.4, v: 1.03, e: 'ease' }, { t: b.t1, v: 0.6 });
    const id = b.text(lines.join('\n'), b.t0, b.t1, { depthValue: -1, style, transform: { x: Math.round(x), y: Math.round(y) }, animation: { in: { type: p.reveal === 'scale' ? 'scale' : 'fade', duration: 0.35 }, out: { type: 'fade', duration: exit === 'fade' ? 0.4 : 0.3 } }, words: words2, keyframes: kf });
    b.event(b.t0 + (words2?.[0]?.t || 0), 'title-reveal', clamp(size / (b.H * 0.25), 0.4, 1), id, text.slice(0, 30));
    b.event(b.t1 - 0.35, 'exit', 0.3, id);
    b.subject();
    if (p.punchIn !== false) punchIn(b, 1.07);
    return { size, y: Math.round(y), lines: lines.length };
  },

  'depth-orbit'(b, p) {
    const media = (Array.isArray(p.media) ? p.media : []).slice(0, 6);
    if (media.length < 2) fail('FX_PARAM_REQUIRED', 'depth-orbit exige params.media com 2–6 mídias do projeto (conteúdo real).');
    const dur = b.t1 - b.t0, rate = kfRate(dur);
    const S = b.sampleAnchors(b.t0, b.t1, rate);
    const fw = S.reduce((a, s) => a + Math.abs(s.face.w), 0) / S.length || b.W * 0.12;
    const Rx = Number.isFinite(+p.radius) ? clamp(+p.radius, 0.08, 0.6) * b.W : clamp(fw * 1.7, b.W * 0.17, b.W * 0.3);
    const Ry = Rx * clamp(Number(p.flatten) || 0.22, 0.05, 0.6);
    const cardW = clamp(Number(p.cardSize) || 0.27, 0.08, 0.5) * Math.min(b.W, b.H);
    const turns = clamp(Number(p.turns) || 0.75, 0.15, 4), dir = Number(p.direction) === -1 ? -1 : 1;
    const omega = (dir * turns * Math.PI * 2) / dur;
    const N = media.length;
    media.forEach((name, i) => {
      const info = mediaDims(b.pid, name);
      const s0 = scaleForWidth(b.W, b.H, info.w, info.h, cardW);
      const th0 = Math.PI / 2 + (Math.PI * 2 * i) / N;
      const a = b.t0 + i * 0.07;
      const kf = { x: [], y: [], scale: [], tiltY: [], depth: [], opacity: [] };
      const at = t => {
        const s = S.reduce((best, v) => (Math.abs(v.t - t) < Math.abs(best.t - t) ? v : best));
        const th = th0 + omega * (t - b.t0);
        const z = Math.sin(th);
        return { x: s.face.x + Rx * Math.cos(th), y: s.face.y + s.face.h * 0.75 + Ry * z, z, th };
      };
      for (const smp of S) {
        if (smp.t < a) continue;
        const q = at(smp.t);
        const pin = clamp((smp.t - a) / 0.45, 0, 1), pout = clamp((b.t1 - smp.t) / 0.35, 0, 1);
        const pop = 1 - Math.pow(1 - pin, 3);
        kf.x.push({ t: smp.t, v: q.x }); kf.y.push({ t: smp.t, v: q.y });
        kf.scale.push({ t: smp.t, v: s0 * (0.78 + 0.3 * (q.z + 1) / 2) * (0.2 + 0.8 * pop) * (0.4 + 0.6 * pout) });
        kf.tiltY.push({ t: smp.t, v: -Math.cos(q.th) * 38 });
        kf.opacity.push({ t: smp.t, v: Math.min(pin * 1.6, pout * 1.8, 1) * (q.z < 0 ? 0.92 : 1) });
      }
      // profundidade troca EXATAMENTE quando a órbita cruza o plano do apresentador (sen θ = 0)
      kf.depth.push({ t: a, v: at(a).z >= 0 ? 1 : -1, e: 'hold' });
      let firstFront = null;
      for (let k = Math.ceil((th0 + omega * (a - b.t0)) / Math.PI - 4); k < 40; k++) {
        const tc = b.t0 + (k * Math.PI - th0) / omega;
        if (tc <= a + 1e-3) continue;
        if (tc >= b.t1) { if (omega > 0 || k > 0) break; else continue; }
        const after = at(tc + 1e-3).z >= 0 ? 1 : -1;
        kf.depth.push({ t: tc, v: after, e: 'hold' });
        if (after > 0 && firstFront === null) firstFront = tc;
      }
      kf.depth.sort((x, y) => x.t - y.t);
      const { clipId } = b.media(name, a, b.t1, { depthValue: kf.depth[0].v, keyframes: kf, video: { radius: Math.round(cardW * 0.06), shadow: 22, borderWidth: 0 }, role: 'card' });
      b.event(a + 0.12, 'card-in', 0.45, clipId, name);
      if (firstFront !== null && i === 0) b.event(firstFront, 'pass', 0.35, clipId);
    });
    b.event(b.t1 - 0.3, 'exit', 0.4, null);
    b.subject();
    return { cards: N, radius: Math.round(Rx), turns };
  },

  'hand-carousel'(b, p) {
    const media = (Array.isArray(p.media) ? p.media : []).slice(0, 6);
    if (media.length < 3) fail('FX_PARAM_REQUIRED', 'hand-carousel exige params.media com 3–6 mídias do projeto.');
    const ht = depth.handTrack(b.seg);
    const fps = ht.fps, dur = b.t1 - b.t0, rate = kfRate(dur);
    const cardW = clamp(Number(p.cardSize) || 0.2, 0.08, 0.4) * Math.min(b.W, b.H);
    const S = b.sampleAnchors(b.t0, b.t1, rate);
    const follow = clamp(Number.isFinite(+p.follow) ? +p.follow : 0.8, 0, 1);
    const N = media.length, mid = (N - 1) / 2;
    const gap0 = cardW * 1.1;
    // simulação determinística quadro a quadro: alvo = mãos (quando detectadas) ou layout padrão
    let cx = null, cy = null, gap = gap0, sc = 1;
    const traj = [];
    let used = 0, total = 0;
    for (let t = b.t0; t <= b.t1 + 1e-6; t += 1 / fps) {
      const s = S.reduce((best, v) => (Math.abs(v.t - t) < Math.abs(best.t - t) ? v : best));
      const defX = s.chest.x, defY = s.chest.y - s.face.h * 0.15;
      let tx = defX, ty = defY, tg = gap0, ts = 1;
      const fi = depth.frameIndex(b.seg, b.base, t);
      const h = ht.frames[fi] || {};
      const hands = ['L', 'R'].map(k => h[k]).filter(v => v && v.conf > 0.35);
      total++;
      if (hands.length) {
        used++;
        const pts = hands.map(v => depth.toProject(b.timeline, b.base, v.x, v.y, t));
        const hx = pts.reduce((a, q) => a + q.x, 0) / pts.length, hy = pts.reduce((a, q) => a + q.y, 0) / pts.length;
        tx = defX + (hx - defX) * follow; ty = defY + (hy - cardW * 0.85 - defY) * follow;
        if (pts.length === 2) tg = clamp(Math.abs(pts[1].x - pts[0].x) / Math.max(1, N - 1), gap0 * 0.6, gap0 * 1.6);
        ts = 0.9 + 0.15 * (hands.reduce((a, v) => a + v.open, 0) / hands.length);
      }
      tx = clamp(tx, -b.W * 0.35, b.W * 0.35); ty = clamp(ty, -b.H * 0.32, b.H * 0.22);
      if (cx === null) { cx = tx; cy = ty; }
      cx += (tx - cx) * 0.22; cy += (ty - cy) * 0.22; gap += (tg - gap) * 0.18; sc += (ts - sc) * 0.2;
      traj.push({ t, cx, cy, gap, sc });
    }
    const coverage = used / Math.max(1, total);
    if (coverage < 0.3) b.notes.push(`Mãos detectadas em ${Math.round(coverage * 100)}% do trecho; nos demais quadros o carrossel usa o layout padrão (fallback temporal).`);
    const step = Math.max(1, Math.round(fps / rate));
    media.forEach((name, i) => {
      const info = mediaDims(b.pid, name);
      const s0 = scaleForWidth(b.W, b.H, info.w, info.h, cardW);
      const a = b.t0 + i * 0.08;
      const kf = { x: [], y: [], scale: [], rotation: [], opacity: [] };
      traj.forEach((q, j) => {
        if (q.t < a || (j % step && j !== traj.length - 1)) return;
        const off = i - mid;
        const pin = clamp((q.t - a) / 0.4, 0, 1), pout = clamp((b.t1 - q.t) / 0.35, 0, 1);
        kf.x.push({ t: q.t, v: q.cx + off * q.gap });
        kf.y.push({ t: q.t, v: q.cy + off * off * cardW * 0.06 + (1 - pin) * cardW * 0.4 });
        kf.scale.push({ t: q.t, v: s0 * q.sc * (0.6 + 0.4 * (1 - Math.pow(1 - pin, 3))) });
        kf.rotation.push({ t: q.t, v: off * 4 });
        kf.opacity.push({ t: q.t, v: Math.min(pin * 1.5, pout * 1.6, 1) });
      });
      const { clipId } = b.media(name, a, b.t1, { depthValue: p.depth === 'behind' ? -1 : 1, keyframes: kf, video: { radius: Math.round(cardW * 0.07), shadow: 26 }, role: 'card' });
      b.event(a + 0.1, 'card-in', 0.35, clipId, name);
    });
    b.event(b.t1 - 0.3, 'exit', 0.35, null);
    b.subject();
    return { cards: N, handCoverage: Math.round(coverage * 100) / 100 };
  },

  'photo-reveal'(b, p) {
    const media = (Array.isArray(p.media) ? p.media : []).slice(0, 6);
    if (!media.length) fail('FX_PARAM_REQUIRED', 'photo-reveal exige params.media (1–6 fotos do projeto).');
    const dur = b.t1 - b.t0;
    const S = b.sampleAnchors(b.t0, b.t1, 2);
    const s = S[Math.floor(S.length / 2)];
    const body = s.a.body;
    const vertical = b.H > b.W;
    const cardW = clamp(Number(p.cardSize) || (vertical ? 0.36 : 0.3), 0.1, 0.6) * Math.min(b.W, b.H) * (vertical ? 1.6 : 1);
    let times = (Array.isArray(p.atWords) ? p.atWords : []).map(w => spokenAt(b.timeline, w, b.t0 - 0.3)?.start).filter(Number.isFinite);
    if (times.length !== media.length) times = media.map((_, i) => b.t0 + 0.15 + (i * Math.min(dur * 0.6, 0.55 * media.length)) / media.length);
    const slots = [];
    const leftX = Math.min(body.left - cardW * 0.35, -b.W * 0.22), rightX = Math.max(body.right + cardW * 0.35, b.W * 0.22);
    const rows = vertical ? [-0.3, -0.12, 0.06] : [-0.18, 0.02, 0.2];
    const side = p.side || 'alternate';
    media.forEach((_, i) => {
      const L = side === 'left' || (side === 'alternate' && i % 2 === 0);
      const row = rows[Math.floor(i / (side === 'alternate' ? 2 : 1)) % rows.length];
      slots.push({ x: clamp(L ? leftX : rightX, -b.W * 0.42 + cardW / 2, b.W * 0.42 - cardW / 2), y: row * b.H, rot: (L ? -1 : 1) * (4 + (i % 3) * 1.5) });
    });
    media.forEach((name, i) => {
      const info = mediaDims(b.pid, name);
      const s0 = scaleForWidth(b.W, b.H, info.w, info.h, cardW);
      const a = clamp(times[i] - 0.08, b.t0, b.t1 - 0.6);
      const exitAt = b.t1 - 0.55 + i * 0.06;
      const sl = slots[i];
      const fall = p.exit !== 'fade';
      const kf = {
        scale: [{ t: a, v: s0 * 0.55, e: 'ease' }, { t: a + 0.22, v: s0 * 1.06, e: 'ease' }, { t: a + 0.36, v: s0 }, { t: Math.min(exitAt, b.t1), v: s0 * 1.02, e: 'ease' }],
        rotation: [{ t: a, v: sl.rot * 2.2, e: 'ease' }, { t: a + 0.3, v: sl.rot }, { t: Math.min(exitAt, b.t1 - 0.01), v: sl.rot, e: 'ease' }, { t: b.t1, v: sl.rot + (fall ? (sl.rot > 0 ? 24 : -24) : 0) }],
        y: [{ t: a, v: sl.y + b.H * 0.05, e: 'ease' }, { t: a + 0.3, v: sl.y }, { t: Math.min(exitAt, b.t1 - 0.01), v: sl.y, e: 'ease' }, { t: b.t1, v: sl.y + (fall ? b.H * 0.75 : 0) }],
        opacity: [{ t: a, v: 0 }, { t: a + 0.12, v: 1 }, { t: Math.min(exitAt + 0.25, b.t1 - 0.01), v: 1 }, { t: b.t1, v: 0 }]
      };
      const { clipId } = b.media(name, a, b.t1, { depthValue: Number.isFinite(+p.depthValue) ? +p.depthValue : -1 + i * 0.01, keyframes: kf, transform: { x: Math.round(sl.x) }, video: { borderWidth: Math.max(4, Math.round(cardW * 0.03)), borderColor: '#ffffff', radius: 6, shadow: 24 }, role: 'photo' });
      b.event(a + 0.18, 'card-in', 0.5, clipId, name);
    });
    b.event(b.t1 - 0.5, 'exit', 0.4, null);
    b.subject();
    return { photos: media.length, times: times.map(r3) };
  },

  'cutout-freeze'(b, p) {
    const d = b.t1 - b.t0;
    const base = b.base;
    const hold = compositor.sourceTime(base, b.t0 - base.start);
    const lane = b.lane(b.t0, b.t1), bgId = b.id('freeze');
    const dim = clamp(Number.isFinite(+p.dim) ? +p.dim : 0.55, 0, 1);
    b.ops.push({ type: 'addMedia', clipId: bgId, mediaName: base.mediaName, trackId: lane, start: r3(b.t0), duration: r3(d), inPoint: r3(hold), freeze: true, label: 'Freeze (fundo)', transform: { ...base.transform }, audio: { muted: true, volume: 0 }, color: { saturation: Math.round(-70 * dim), brightness: Math.round(-45 * dim) }, effects: [{ type: 'blur', amount: Math.round(18 * dim) }], depth: -3, fx: b.meta('freeze-bg'), transitionIn: { type: 'flash', duration: 0.12 }, pass: 'depth' });
    b.ops.push({ type: 'applyKeyframes', clipId: bgId, keyframes: { scale: [{ t: 0, v: base.transform?.scale || 1, e: 'ease' }, { t: Math.min(0.35, d / 2), v: (base.transform?.scale || 1) * 1.05 }, { t: d, v: (base.transform?.scale || 1) * 1.07 }] } });
    b.created.push(bgId);
    // o recorte congelado usa o mesmo quadro do fundo congelado: os pixels coincidem
    const frozen = { ...base, id: bgId, freeze: true, start: b.t0, duration: d, inPoint: hold, speed: 1, speedRamp: null, keyframes: {} };
    b.subject({ base: frozen, freezeSourceTime: hold, outline: { width: clamp(Number(p.outlineWidth) || 10, 2, 40), color: p.outlineColor || '#ffffff' }, shadow: 28 });
    b.event(b.t0, 'freeze', 0.8, bgId);
    if (p.text) {
      const S = b.sampleAnchors(b.t0, b.t1, 2);
      const size = Math.round(clamp((b.W * 0.8) / (String(p.text).length * 0.6), b.H * 0.07, b.H * 0.22));
      const y = clamp(S[0].head.y + size * 0.3, -b.H / 2 + size, captionTop(b) - size);
      const id = b.text(String(p.text).toUpperCase(), b.t0 + 0.12, b.t1, { depthValue: -1, style: { fontFamily: p.font || b.look?.display || 'Inter', fontSize: size, bold: true, color: p.color || b.look?.accent || '#ffffff', align: 'center', letterSpacing: Math.round(size * -0.02) }, transform: { x: 0, y: Math.round(y) }, animation: { in: { type: 'scale', duration: 0.3 }, out: { type: 'fade', duration: 0.25 } } });
      b.event(b.t0 + 0.15, 'title-reveal', 0.6, id, p.text);
    }
    b.event(b.t1 - 0.05, 'exit', 0.3, bgId);
    return { holdSource: r3(hold), seconds: r3(d) };
  },

  'screen-composition'(b, p) {
    if (!p.mediaName) fail('FX_PARAM_REQUIRED', 'screen-composition exige params.mediaName (gravação de tela ou imagem do projeto).');
    const info = mediaDims(b.pid, p.mediaName);
    const S = b.sampleAnchors(b.t0, b.t1, kfRate(b.t1 - b.t0));
    const faceX = S.reduce((a, s) => a + s.face.x, 0) / S.length;
    const side = p.side === 'left' ? -1 : p.side === 'right' ? 1 : faceX > 0 ? -1 : 1;
    const vertical = b.H > b.W;
    let panelW = clamp(Number(p.size) || (vertical ? 0.82 : 0.46), 0.2, 0.95) * b.W;
    let panelH = panelW * (info.h / info.w);
    const x0 = vertical ? 0 : side * (b.W / 2 - panelW / 2 - b.W * 0.04);
    let y0 = -b.H * 0.04, front = p.depth === 'front';
    if (vertical) {
      // retrato: acima da cabeça se houver espaço; senão na frente, na altura do peito (nunca sobre o rosto)
      const headTop = Math.min(...S.map(s => s.head.y)), chin = Math.max(...S.map(s => s.face.y + s.face.h / 2));
      const top = -b.H / 2 + b.H * 0.04, roomAbove = headTop - b.H * 0.02 - top;
      if (roomAbove >= panelH * 0.85 && p.depth !== 'front') { if (panelH > roomAbove) { panelW *= roomAbove / panelH; panelH = roomAbove; } y0 = top + panelH / 2; }
      else {
        const lo = chin + b.H * 0.03, hi = captionTop(b) - b.H * 0.01, room = hi - lo;
        if (panelH > room) { panelW = Math.max(b.W * 0.5, panelW * room / panelH); panelH = panelW * (info.h / info.w); }
        y0 = clamp(lo + panelH / 2, lo + panelH / 2, Math.max(lo + panelH / 2, hi - panelH / 2));
        if (p.depth !== 'behind') front = true;
      }
    }
    const s0 = scaleForWidth(b.W, b.H, info.w, info.h, panelW);
    const tilt = clamp(Number.isFinite(+p.tilt) ? +p.tilt : 18, 0, 50) * (vertical ? 0 : -side);
    const a = b.t0, z = b.t1;
    const kf = {
      x: [{ t: a, v: x0 + side * b.W * 0.25, e: 'ease' }, { t: a + 0.6, v: x0 }],
      tiltY: [{ t: a, v: tilt * 2.6, e: 'ease' }, { t: a + 0.6, v: tilt }, { t: z - 0.45, v: tilt, e: 'ease' }, { t: z, v: tilt * 2.4 }],
      opacity: [{ t: a, v: 0 }, { t: a + 0.25, v: 1 }, { t: z - 0.3, v: 1 }, { t: z, v: 0 }],
      scale: [{ t: a, v: s0 * 0.92, e: 'ease' }, { t: a + 0.6, v: s0 }, { t: z, v: s0 * 1.02 }]
    };
    if (vertical) kf.y = [{ t: a, v: y0 - b.H * 0.08, e: 'ease' }, { t: a + 0.6, v: y0 }];
    let interactive = false;
    if (p.interactive && b.seg.hands) {
      const ht = depth.handTrack(b.seg);
      if (ht.coverage >= 0.3) {
        interactive = true;
        kf.y = [];
        let off = 0;
        for (const smp of S) {
          const fi = depth.frameIndex(b.seg, b.base, smp.t);
          const h = ht.frames[fi] || {};
          const hand = ['L', 'R'].map(k => h[k]).filter(v => v && v.conf > 0.35).sort((u, v) => v.conf - u.conf)[0];
          const target = hand ? clamp((depth.toProject(b.timeline, b.base, hand.x, hand.y, smp.t).y - S[0].chest.y) * 0.35, -b.H * 0.08, b.H * 0.08) : 0;
          off += (target - off) * 0.3;
          kf.y.push({ t: smp.t, v: y0 + off });
        }
      } else b.notes.push(`Tracking de mãos com cobertura de ${Math.round(ht.coverage * 100)}%: tela mantida estática (sem interação).`);
    }
    const { clipId } = b.media(p.mediaName, a, z, { depthValue: front ? 1 : -1, transform: { x: Math.round(x0), y: Math.round(y0) }, keyframes: kf, video: { radius: Math.round(panelW * 0.025), shadow: 40, borderWidth: 1, borderColor: '#ffffff' }, inPoint: Number(p.inPoint) || 0, role: 'screen' });
    b.event(a + 0.05, 'slide', 0.45, clipId, 'tela entra');
    for (const w of (Array.isArray(p.clickAtWords) ? p.clickAtWords : []).slice(0, 6)) { const at = spokenAt(b.timeline, w, a); if (at && at.start < z) b.event(at.start, 'ui-confirm', 0.4, clipId, w); }
    b.event(z - 0.4, 'exit', 0.3, clipId);
    b.subject();
    return { side: vertical ? (front ? 'front-chest' : 'above-head') : side < 0 ? 'left' : 'right', interactive };
  },

  'background-replace'(b, p) {
    if (!p.mediaName) fail('FX_PARAM_REQUIRED', 'background-replace exige params.mediaName (imagem/vídeo/composição) ou params.color.');
    const a = b.t0, z = b.t1;
    const dim = clamp(Number(p.dim) || 0, 0, 1), blur = clamp(Number(p.blur) || 0, 0, 1);
    const clipId = b.media(p.mediaName, a, z, { depthValue: -2, fit: 'cover', role: 'background', video: { fadeIn: 0.3, fadeOut: 0.3 }, color: dim ? { brightness: Math.round(-50 * dim) } : undefined, effects: blur ? [{ type: 'blur', amount: Math.round(blur * 40) }] : undefined, inPoint: Number(p.inPoint) || 0 }).clipId;
    b.event(a, 'transition', 0.45, clipId);
    b.event(z - 0.3, 'transition', 0.3, clipId);
    b.subject();
    return {};
  }
};

/** Punch-in sincronizado no clipe-base (guarda os keyframes anteriores para desfazer na remoção). */
function punchIn(b, amount) {
  const base = b.base;
  if (base.keyframes?.scale?.length) { b.notes.push('Punch-in ignorado: o clipe-base já tem keyframes de escala.'); return; }
  const s = base.transform?.scale || 1;
  const a = b.t0 - base.start, z = b.t1 - base.start;
  if (a < 0 || z > base.duration + 1e-3) return;
  b.ops.push({ type: 'applyKeyframes', clipId: base.id, keyframes: { scale: [{ t: Math.max(0, a - 0.01), v: s, e: 'ease' }, { t: a + 0.45, v: s * amount, e: 'linear' }, { t: Math.max(a + 0.5, z - 0.35), v: s * (amount + 0.01), e: 'ease' }, { t: Math.min(base.duration, z), v: s }] } });
  b.punch = { clipId: base.id, previous: [] };
  b.event(b.t0 + 0.05, 'punch-in', 0.25, base.id);
}

/* ------------------------------------------------------------------ API */

class PresenterFx {
  list() { return Object.entries(EFFECTS).map(([id, e]) => ({ id, label: e.label, needsHands: e.needsHands, params: e.params })); }

  groups(pid) {
    const timeline = timelineEngine.getTimeline(pid);
    const map = new Map();
    for (const c of timeline.clips) {
      if (!c.fx?.group) continue;
      const g = map.get(c.fx.group) || { group: c.fx.group, effect: c.fx.effect, clips: [], disabled: true };
      g.clips.push(c.id);
      if (!c.disabled) g.disabled = false;
      if (c.fx.role === 'subject' || c.fx.head) Object.assign(g, { window: c.fx.window, params: c.fx.params, baseClipId: c.fx.baseClipId, events: c.fx.allEvents, notes: c.fx.notes, segmentId: c.subject?.segmentId });
      map.set(c.fx.group, g);
    }
    return [...map.values()];
  }

  /** Resolve a janela da timeline: start/end, atWord (+duration) ou o clipe inteiro. */
  window(timeline, base, args) {
    let t0 = Number.isFinite(+args.start) ? +args.start : null;
    if (args.atWord) {
      const w = spokenAt(timeline, args.atWord, Number(args.after) || 0);
      if (!w) fail('WORD_NOT_FOUND', `"${args.atWord}" não é dito na timeline editada.`);
      t0 = w.start + (Number(args.offset) || -0.12);
    }
    if (t0 === null) t0 = base.start;
    const dur = Number.isFinite(+args.duration) ? clamp(+args.duration, 0.5, 60) : Number.isFinite(+args.end) ? +args.end - t0 : Math.min(3.5, base.start + base.duration - t0);
    const fpsV = depth.sourceWindow(timeline, base, base.start, base.start + 0.1).fps.value;
    const snap = t => Math.round(t * fpsV) / fpsV;
    const a = snap(clamp(t0, base.start, base.start + base.duration - 0.5));
    const z = snap(clamp(a + dur, a + 0.5, base.start + base.duration));
    return { t0: a, t1: z };
  }

  async apply(pid, args = {}, ctx = {}) {
    const effect = args.effect;
    if (!EFFECTS[effect]) fail('UNKNOWN_EFFECT', `Efeito desconhecido: ${effect}. Use presenter_fx action=list.`);
    const timeline = timelineEngine.getTimeline(pid);
    const base = depth.baseClip(timeline, args.clipId || this.mainClipAt(timeline, args));
    let { t0, t1 } = this.window(timeline, base, args);
    // um recorte do apresentador por instante: sobreposição pequena encosta no efeito vizinho; grande é recusada
    const overlapNote = [];
    for (const g of this.groups(pid)) {
      if (g.group === args.group || !g.window) continue;
      const [a, z] = g.window;
      if (t0 >= z || t1 <= a) continue;
      if (t0 >= a && z - t0 <= 0.6 && t1 - z >= 0.8) { overlapNote.push(`Início ajustado de ${r3(t0)}s para ${r3(z)}s para não sobrepor ${g.group}.`); t0 = z; continue; }
      if (t1 <= z && t1 - a <= 0.6 && a - t0 >= 0.8) { overlapNote.push(`Fim ajustado de ${r3(t1)}s para ${r3(a)}s para não sobrepor ${g.group}.`); t1 = a; continue; }
      fail('FX_WINDOW_OVERLAP', `A janela ${r3(t0)}–${r3(t1)}s sobrepõe o efeito ${g.group} (${g.effect}, ${r3(a)}–${r3(z)}s). Remova/atualize esse efeito ou escolha outro trecho.`, { group: g.group });
    }
    const p = args.params || {};
    const needsDepth = EFFECTS[effect].depth !== false;
    if (args.dryRun && !needsDepth) return { dryRun: true, effect, window: [r3(t0), r3(t1)], depth: null, note: 'Este efeito não usa recorte do apresentador: aplica na hora.' };
    if (args.dryRun) return { dryRun: true, effect, window: [r3(t0), r3(t1)], depth: await depth.prepare(pid, { clipId: base.id, start: t0, end: t1, quality: args.quality || 'final', hands: EFFECTS[effect].needsHands || Boolean(p.interactive), dryRun: true }) };
    if (effect === 'background-replace' && !p.mediaName && p.color) p.mediaName = await this.colorPlate(pid, p.color, p.color2, timeline.settings.width, timeline.settings.height);
    const seg = needsDepth ? await depth.ensure(pid, base.id, t0, t1, { quality: args.quality || 'final', hands: EFFECTS[effect].needsHands || Boolean(p.interactive) }) : null;
    const fresh = timelineEngine.getTimeline(pid);
    const baseNow = fresh.clips.find(c => c.id === base.id);
    const group = args.group || `fx${crypto.randomBytes(3).toString('hex')}`;
    const b = new FxBuilder(pid, fresh, baseNow, seg, group, effect, t0, t1);
    b.look = this.look(pid, args.look);
    const info = BUILD[effect](b, p);
    // metadados do grupo no clipe-cabeça (recorte); o freeze usa o recorte também
    const head = b.ops.find(o => o.clipId === `${group}-subj`);
    const events = b.events.sort((x, y) => x.t - y.t);
    const headMeta = { params: p, window: [r3(t0), r3(t1)], baseClipId: base.id, anchorSource: r3(compositor.sourceTime(baseNow, t0 - baseNow.start)), allEvents: events, notes: b.notes, punch: b.punch, args: { atWord: args.atWord, after: args.after, offset: args.offset, duration: args.duration, quality: args.quality, look: args.look } };
    if (head) head.fx = { ...head.fx, ...headMeta };
    else { const h2 = b.ops.find(o => o.type === 'setClipProps' && o.props?.fx?.head); if (h2) h2.props.fx = { ...h2.props.fx, ...headMeta }; }
    for (const o of b.ops) if (o.fx && o.clipId !== `${group}-subj`) o.fx = { ...o.fx, events: events.filter(e => e.clipId === o.clipId) };
    for (const o of b.ops) if (o.type === 'setClipProps' && o.props.fx) o.props.fx = { ...o.props.fx, events: events.filter(e => e.clipId === o.clipId) };
    const res = timelineEngine.applyOperations(pid, b.ops, { expectedRevision: args.expectedRevision, client: ctx.clientName || 'web-ui', transport: ctx.transport, tool: 'presenter_fx', summary: `${EFFECTS[effect].label} (${r1(t1 - t0)}s)` });
    b.notes.push(...overlapNote);
    return { ok: true, group, effect, window: [r3(t0), r3(t1)], clips: b.created, events, info, notes: b.notes.length ? b.notes : undefined, segment: seg ? depth.publicSegment(seg) : undefined, revision: res.revision, previousRevision: res.previousRevision };
  }

  /** Fundo gráfico simples (cor ou degradê vertical) como mídia PNG original do projeto. */
  async colorPlate(pid, c1, c2, W, H) {
    const HEX = /^#[0-9a-f]{6}$/i;
    if (!HEX.test(c1) || (c2 && !HEX.test(c2))) fail('FX_PARAM_INVALID', 'color/color2 devem ser #rrggbb');
    const name = `bgplate_${c1.slice(1)}_${(c2 || c1).slice(1)}_${W}x${H}.png`.toLowerCase();
    if ((await mediaService.listMedia(pid)).some(m => m.name === name)) return name;
    const { createCanvas } = require('@napi-rs/canvas');
    const cv = createCanvas(W, H), cx = cv.getContext('2d');
    const g = cx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, c1); g.addColorStop(1, c2 || c1);
    cx.fillStyle = g; cx.fillRect(0, 0, W, H);
    const fs = require('node:fs'), path = require('node:path');
    const tmp = path.join(require('../storage').storage.projectPaths(pid).temp, name);
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    fs.writeFileSync(tmp, await cv.encode('png'));
    await mediaService.importLocalMedia(pid, tmp, { targetName: name });
    try { fs.unlinkSync(tmp); } catch {}
    return name;
  }

  mainClipAt(timeline, args) {
    let t = Number(args.start);
    if (args.atWord) { const w = spokenAt(timeline, args.atWord, Number(args.after) || 0); if (w) t = w.start; }
    const c = timeline.clips.filter(x => x.mediaKind === 'video' && !x.subject && !x.fx && !x.disabled && x.type !== 'audio' && (!Number.isFinite(t) || (x.start <= t && x.start + x.duration > t))).sort((a, z) => (a.trackId === 'v1' ? -1 : 1) - (z.trackId === 'v1' ? -1 : 1))[0];
    if (!c) fail('CLIP_REQUIRED', 'Informe clipId (clipe de vídeo do apresentador).');
    return c.id;
  }

  look(pid, lookId) {
    try {
      const { resolveLook } = require('../direction/style-profiles');
      return resolveLook ? resolveLook(lookId, pid) : null;
    } catch { return null; }
  }

  removeOps(timeline, group) {
    const clips = timeline.clips.filter(c => c.fx?.group === group || c.sfx?.group === group);
    if (!clips.length) fail('FX_GROUP_NOT_FOUND', `Grupo de efeito inexistente: ${group}`);
    const ops = [{ type: 'deleteClips', clipIds: clips.map(c => c.id) }];
    const head = clips.find(c => c.fx?.role === 'subject' || c.fx?.head);
    if (head?.fx?.punch?.clipId && timeline.clips.some(c => c.id === head.fx.punch.clipId)) ops.push({ type: 'applyKeyframes', clipId: head.fx.punch.clipId, keyframes: { scale: head.fx.punch.previous || [] } });
    return { ops, head, count: clips.length };
  }

  remove(pid, group, ctx = {}) {
    const timeline = timelineEngine.getTimeline(pid);
    const { ops, count } = this.removeOps(timeline, group);
    const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: ctx.expectedRevision, client: ctx.clientName || 'web-ui', transport: ctx.transport, tool: 'presenter_fx', summary: `Efeito ${group} removido (${count} clipes)` });
    return { ok: true, group, removed: count, revision: res.revision };
  }

  toggle(pid, group, enabled, ctx = {}) {
    const timeline = timelineEngine.getTimeline(pid);
    const clips = timeline.clips.filter(c => c.fx?.group === group || c.sfx?.group === group);
    if (!clips.length) fail('FX_GROUP_NOT_FOUND', `Grupo de efeito inexistente: ${group}`);
    const ops = clips.map(c => ({ type: 'setClipProps', clipId: c.id, props: { disabled: !enabled } }));
    const res = timelineEngine.applyOperations(pid, ops, { expectedRevision: ctx.expectedRevision, client: ctx.clientName || 'web-ui', transport: ctx.transport, tool: 'presenter_fx', summary: `Efeito ${group} ${enabled ? 'ativado' : 'desativado'}` });
    return { ok: true, group, enabled, clips: clips.length, revision: res.revision };
  }

  /** Atualiza parâmetros/janela: remove o grupo e reaplica com o mesmo id (uma revisão por etapa). */
  async update(pid, group, patch = {}, ctx = {}) {
    const g = this.groups(pid).find(x => x.group === group);
    if (!g) fail('FX_GROUP_NOT_FOUND', `Grupo de efeito inexistente: ${group}`);
    const timeline = timelineEngine.getTimeline(pid);
    const head = timeline.clips.find(c => c.fx?.group === group && (c.fx.role === 'subject' || c.fx.head));
    const prevArgs = head?.fx?.args || {};
    const params = { ...(g.params || {}), ...(patch.params || {}) };
    const startChanged = patch.start !== undefined || patch.atWord !== undefined;
    const args = { ...prevArgs, ...patch, effect: g.effect, clipId: patch.clipId || g.baseClipId, params, group, start: patch.start ?? (startChanged ? undefined : g.window?.[0]), duration: patch.duration ?? (patch.end !== undefined ? undefined : r3(g.window[1] - g.window[0])), atWord: patch.atWord ?? (startChanged ? prevArgs.atWord : undefined) };
    if (!startChanged) delete args.atWord;
    const hadSound = timeline.clips.some(c => c.sfx?.auto && c.sfx.group === group);
    this.remove(pid, group, ctx);
    const res = await this.apply(pid, args, ctx);
    // os SFX automáticos do grupo saem com ele; refaz o sound design para reancorar nos novos eventos
    if (hadSound) {
      try { const { soundDesignService } = require('../audio/sound-design-service'); const s = await soundDesignService.design(pid, { music: 'keep' }, ctx); res.sound = { placed: s.placements?.length || 0 }; res.revision = s.revision || res.revision; } catch (e) { res.sound = { error: e.code || e.message }; }
    }
    return res;
  }
}

const presenterFx = new PresenterFx();
module.exports = { presenterFx, PRESENTER_EFFECTS: EFFECTS, spokenAt };
