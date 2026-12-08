'use strict';

const ENDING_BREATH = 1.08;
const ENDING_DURATION = 1.75;
const r3 = seconds => Math.round(seconds * 1000) / 1000;
const clean = (value, limit) => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, limit);

function normalizeGraphics(input) {
  if (!input || typeof input !== 'object') return null;
  const result = {};
  const lead = clean(input.lead, 42), support = clean(input.support, 58);
  if (lead) result.lead = lead;
  if (support) result.support = support;
  const moment = input.moment;
  if (clean(moment?.title, 47) && Number.isFinite(moment.at) && moment.at >= 0 && moment.at <= 180) {
    result.moment = { at: r3(moment.at), title: clean(moment.title, 47), detail: clean(moment.detail, 61) };
  }
  const ending = input.ending;
  if (clean(ending?.title, 50)) {
    const validProgress = Number.isFinite(ending.value) && Number.isFinite(ending.total) &&
      ending.value >= 0 && ending.total > 0 && ending.value <= ending.total;
    result.ending = { title: clean(ending.title, 50), detail: clean(ending.detail, 66),
      ...(validProgress ? { value: ending.value, total: ending.total } : {}) };
  }
  return Object.keys(result).length ? result : null;
}

const rect = (id, x, y, w, h, fill, more) => ({ id, type: 'rect', x, y, w, h, fill, ...more });
const group = (id, x, y, children, anim) => ({ id, type: 'group', x, y, children, anim });
const show = (at, duration = .25, y = 20) => ({ type: 'enter', at, duration, ease: 'cubic-out', from: { opacity: 0, y } });
const hide = (at, duration = .2) => ({ type: 'exit', at, duration, ease: 'cubic-in', to: { opacity: 0, y: -8 } });
const keys = (...points) => points.map(([t, v, e]) => ({ t, v, e: e || 'linear' }));

function colors(kit) {
  return { ink: kit.colors.background, accent: kit.colors.primary, secondary: kit.colors.secondary,
    text: kit.colors.text, heading: kit.fonts.heading };
}

function text(id, value, x, y, size, width, { text: fill, heading: font }, more) {
  return { id, type: 'text', text: value, x, y, font, size, maxWidth: width, weight: 800,
    anchorX: 0, align: 'left', lineHeight: 1.04, fill, ...more };
}

function collectible(x, y, s, c) {
  return group('cartas', x, y, [
    rect('carta-atras', -18 * s, 5 * s, 71 * s, 102 * s, c.ink,
      { radius: 9 * s, stroke: c.secondary, strokeWidth: 2.3 * s, rotation: -19 }),
    group('carta-da-frente', 6 * s, 0, [
      rect('papel', 0, 0, 71 * s, 102 * s, c.accent, { radius: 9 * s }),
      { id: 'marca', type: 'star', x: 0, y: 0, w: 34 * s, h: 34 * s, innerRatio: .43, sides: 5, fill: c.ink },
      rect('selo', 0, 32 * s, 19 * s, 3 * s, c.ink, { radius: 1 * s })
    ], [])
  ], [show(.08, .34, 23 * s)]);
}

function baseGraph(kit, W, H, logo) {
  const c = colors(kit), s = W / 1080;
  const top = rect('sombra-superior', W / 2, H * .17, W, H * .34,
    { type: 'linear', angle: 180, stops: [[0, '#070a12d1'], [.44, '#070a1261'], [1, '#070a1200']] });
  const bottom = rect('sombra-inferior', W / 2, H * .805, W, H * .39,
    { type: 'linear', angle: 0, stops: [[0, '#070a12f0'], [.44, '#070a1270'], [1, '#070a1200']] });
  const x = 91 * s, y = H * .087;
  const start = x + (logo ? 59 : 29) * s;
  return { nodes: [top, bottom,
    ...(logo ? [{ id: 'logo', type: 'image', mediaName: logo, x: x + 22 * s, y, w: 42 * s, h: 42 * s, fit: 'contain' }]
      : [rect('sinal', x + 9 * s, y, 18 * s, 18 * s, c.accent, { radius: 2 * s, rotation: 45 })]),
    text('canal', kit.name.toUpperCase(), start, y, 25 * s, W * .58, c, { tracking: 2.2 * s, weight: 800 }),
    rect('regua', x + W * .36, y + 32 * s, W * .72, 1.5 * s, c.text, { opacity: .34 })] };
}

function openingGraph(graphics, cut, kit, W, H, duration) {
  const c = colors(kit), s = W / 1080, x = 91 * s, max = 815 * s, y = H * .165;
  const lead = graphics.lead || clean(cut.headline || cut.title, 66);
  const size = lead.length < 12 ? 124 : lead.length < 25 ? 90 : 69;
  const support = graphics.support;
  const stripY = support ? y + (size + 68) * s : y + size * (lead.length > 23 ? 1.55 : .78) * s;
  return { nodes: [
    group('abertura', 0, 0, [
      text('titulo', lead.toUpperCase(), x, y + size * .38 * s, size * s, max, c,
        { fill: c.text, weight: 900, tracking: -(size * .026) * s, shadow: { blur: 26 * s, y: 6 * s, opacity: .6 } }),
      ...(support ? [text('linha', support.toUpperCase(), x, y + (size + 25) * s, 46 * s, max, c,
        { fill: c.accent, weight: 900, tracking: -.7 * s, shadow: { blur: 13 * s, y: 4 * s, opacity: .75 } })] : []),
      ...(graphics.ending?.total > 0 && lead.length < 12 ? [collectible(W * .777, y + size * .27 * s, s, c)] : []),
      rect('acento', x, stripY, 196 * s, 8 * s, c.accent, { anchorX: 0, radius: 3 * s,
        keyframes: { scaleX: keys([0, .06], [.28, 1, 'cubic-out'], [duration - .4, 1], [duration - .14, .19, 'cubic-in']) } })
    ], [show(0, .22, 46 * s), hide(duration - .36, .28)])
  ] };
}

function momentGraph(moment, kit, W, H, duration) {
  const c = colors(kit), s = W / 1080, x = 92 * s, y = H * .57, w = 788 * s;
  const number = /^(\d{1,5})(\s+.+)$/.exec(moment.title.toUpperCase());
  return { nodes: [
    rect('linha-de-entrada', x, y - 79 * s, w, 4 * s, c.accent, { anchorX: 0,
      keyframes: { scaleX: keys([0, .06], [.35, 1, 'cubic-out']), opacity: keys([0, .9], [.32, .9], [.56, 0]) } }),
    group('destaque', 0, 0, [
      rect('base', x, y, w, 142 * s, c.ink, { radius: 15 * s, anchorX: 0, opacity: .95,
        shadow: { blur: 30 * s, y: 8 * s, opacity: .55 } }),
      rect('cor', x + 11 * s, y, 7 * s, 78 * s, c.accent, { radius: 3 * s }),
      text('titulo', moment.title.toUpperCase(), x + 37 * s, y - (moment.detail ? 23 : 0) * s, 47 * s, w - 67 * s, c,
        { fill: c.accent, tracking: -.9 * s, weight: 900,
          ...(number ? { anim: [{ type: 'counter', at: .13, duration: .47, from: 0, to: Number(number[1]), suffix: number[2], ease: 'expo-out' }] } : {}) }),
      ...(moment.detail ? [text('detalhe', moment.detail, x + 39 * s, y + 34 * s, 26 * s, w - 66 * s, c,
        { weight: 700 })] : [])
    ], [show(.06, .26, 43 * s), hide(duration - .22, .2)])
  ] };
}

function closingGraph(ending, kit, W, H) {
  const c = colors(kit), s = W / 1080, x = 105 * s, w = 812 * s, y = H * .44;
  const metric = ending.total > 0;
  const progress = metric ? ending.value / ending.total : 0;
  const subtitle = ending.detail;
  const titleSize = metric ? 107 : ending.title.length <= 14 ? 82 : ending.title.length <= 28 ? 65 : 52;
  const titleSpace = metric ? 82 : 110;
  const detailY = y + titleSpace * s;
  const credit = clean(kit.shorts.address, 58);
  return { nodes: [
    rect('sombra-do-fecho', W / 2, H / 2, W, H, '#080c14',
      { keyframes: { opacity: keys([0, 0], [.44, .64, 'cubic-out'], [1.37, .82], [ENDING_DURATION - .06, 1, 'cubic-in']) } }),
    group('fecho', 0, 0, [
      rect('placa', x, y + 42 * s, w, 315 * s, c.ink, { anchorX: 0, radius: 22 * s, opacity: .94,
        stroke: c.accent, strokeWidth: 2.3 * s, shadow: { blur: 45 * s, y: 13 * s, opacity: .65 } }),
      rect('bloco-de-cor', x + 40 * s, y - 95 * s, 70 * s, 8 * s, c.secondary, { anchorX: 0, radius: 2 * s }),
      text('resultado', ending.title.toUpperCase(), x + 36 * s, y + 12 * s, titleSize * s, w - 78 * s, c,
        { fill: c.accent, weight: 900, tracking: -1.9 * s }),
      ...(subtitle ? [text('conclusao', subtitle, x + 39 * s, detailY + 17 * s, 31 * s, w - 78 * s, c, { weight: 700 })] : []),
      ...(metric ? [rect('trilho', x + 41 * s, y + 153 * s, w - 83 * s, 14 * s, c.text, { anchorX: 0, radius: 6 * s, opacity: .22 })] : []),
      ...(progress > 0 ? [rect('progresso', x + 41 * s, y + 153 * s, w - 83 * s, 14 * s, c.accent, { anchorX: 0, radius: 6 * s,
        keyframes: { scaleX: keys([0, 0], [.29, 0], [.84, progress, 'cubic-out']) } })] : [])
    ], [show(.22, .31, 56 * s), hide(1.42, .27)]),
    ...(credit ? [group('creditos', 0, 0, [text('origem', credit, x, H * .779, 24 * s, w, c, { weight: 700 })],
      [show(.76, .24, 9 * s), hide(1.43, .23)])] : [])
  ] };
}

function editorialOps(kit, logo, cut, saved, trackId, { width: W, height: H }) {
  const graphics = saved?.graphics || {};
  const duration = cut.end - cut.start;
  const opening = r3(Math.min(2.8, duration * .40));
  const ending = graphics.ending;
  const momentEnd = duration - (ending ? ENDING_DURATION : 0);
  const create = (suffix, label, graph, start, length) => ({ type: 'addMotion', clipId: `${cut.cutId}-editorial-${suffix}`, trackId,
    label, graph, start: r3(start), duration: length });
  const ops = [create('base', 'Edição gráfica · identidade', baseGraph(kit, W, H, logo), cut.start, r3(duration)),
    create('opening', 'Edição gráfica · abertura', openingGraph(graphics, saved || cut, kit, W, H, opening), cut.start, opening)];
  const moment = graphics.moment;
  if (moment && moment.at >= opening - .3 && moment.at <= momentEnd - 1.12) {
    const length = r3(Math.min(2.65, momentEnd - moment.at));
    ops.push(create('moment', 'Edição gráfica · destaque', momentGraph(moment, kit, W, H, length), cut.start + moment.at, length));
  }
  if (ending) ops.push(create('ending', 'Edição gráfica · desfecho', closingGraph(ending, kit, W, H), cut.end - ENDING_DURATION, ENDING_DURATION));
  return ops;
}

module.exports = { ENDING_BREATH, editorialOps, normalizeGraphics };
