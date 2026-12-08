'use strict';

const { timelineEngine } = require('../timeline/timeline-engine');
const { editorialOps } = require('./shorts-editorial');
const r3 = seconds => Math.round(seconds * 1000) / 1000;

function cardGraph(kit, logo, W, y, duration) {
  const s = W / 1080, x = W * 0.078, w = W * 0.78, h = 122 * s;
  const color = kit.colors.primary;
  const left = x + (logo ? 114 : 28) * s;
  const name = kit.name.length > 30 ? `${kit.name.slice(0, 29).trimEnd()}…` : kit.name;
  const address = kit.shorts.address;
  const label = (id, text, yy, size, extra) => ({
    id, type: 'text', text, x: left, y: yy, size: size * s, anchorX: 0, align: 'left',
    maxWidth: x + w - left - 25 * s, fill: kit.colors.text, font: kit.fonts.heading, ...extra
  });
  return { nodes: [{
    id: 'canal', type: 'group', x: 0, y: 0,
    anim: [
      { type: 'enter', at: 0, duration: 0.26, ease: 'cubic-out', from: { opacity: 0, y: 18 * s } },
      { type: 'exit', at: duration - 0.23, duration: 0.22, ease: 'cubic-in', to: { opacity: 0, y: -8 * s } }
    ],
    children: [
      { id: 'base', type: 'rect', x: x + w / 2, y, w, h, fill: kit.colors.background, radius: 20 * s,
        stroke: color, strokeWidth: 1.5 * s, shadow: { blur: 18 * s, y: 8 * s, opacity: 0.42 } },
      { id: 'barra', type: 'rect', x: x + 9 * s, y, w: 4 * s, h: 57 * s, radius: 2 * s, fill: color },
      ...(logo ? [{ id: 'logo', type: 'image', mediaName: logo, x: x + 62 * s, y, w: 77 * s, h: 77 * s, fit: 'contain', radius: 10 * s }] : []),
      label('nome', name, y - (address ? 19 * s : 0), name.length > 24 ? 32 : 37, { weight: 800 }),
      ...(address ? [label('endereco', address, y + 27 * s, address.length > 36 ? 23 : 27, { weight: 600, fill: color })] : [])
    ]
  }] };
}

function applyProfile(pid, kit, assets, cuts, who) {
  const tl = timelineEngine.getTimeline(pid);
  const ops = [];
  const { width: W, height: H } = tl.settings;
  const captionsByCut = new Map(cuts.map(c => [c.cutId, []]));
  for (const c of tl.clips) if (c.type === 'caption') captionsByCut.get(c.cut)?.push(c);
  const overlay = tl.tracks.find(t => t.type === 'overlay' && !t.locked)?.id;
  const musicTrack = tl.tracks.find(t => t.role === 'music' && !t.locked)?.id;
  for (const cut of cuts) {
    const captions = captionsByCut.get(cut.cutId);
    const saved = tl.cuts?.find(c => c.id === cut.cutId);
    const editorial = saved?.finish === 'editorial' && Boolean(overlay);
    for (const c of captions) ops.push({ type: 'setClip', clipId: c.id, props: { style: {
      ...c.style, fontFamily: kit.captions.fontFamily || kit.fonts.body, color: kit.captions.color,
      ...(editorial ? { maxWidth: .76, strokeColor: '#0a0c12', strokeWidth: Math.max(4, Math.round(W * .005)),
        shadowColor: '#0a0c12', shadowOpacity: .84, shadowBlur: Math.round(W * .013), shadowY: Math.round(W * .004) } : {}),
      ...(c.style?.kinetic ? { kinetic: { ...c.style.kinetic, inactiveOpacity: editorial ? .97 : c.style.kinetic.inactiveOpacity,
        activeColor: kit.captions.activeColor, emphasisColor: kit.colors.primary } } : {})
    }, ...(editorial ? { transform: { ...c.transform, y: Math.round(H * .248) } } : {}) } });
    const ids = [];
    if (editorial) {
      const scenes = editorialOps(kit, assets.logo, cut, saved, overlay, tl.settings);
      ops.push(...scenes);
      ids.push(...scenes.map(scene => scene.clipId));
    } else if (kit.shorts.card && overlay) {
      const duration = r3(Math.min(3.4, (cut.end - cut.start) * 0.58));
      const start = r3(cut.end - duration - 0.32);
      const nearBottom = captions.some(c => c.start < start + duration && c.start + c.duration > start &&
        (c.transform?.y || 0) + H / 2 + (c.style?.fontSize || 74) > H * 0.755);
      const graph = cardGraph(kit, assets.logo, W, H * (nearBottom ? 0.15 : 0.805), duration);
      const id = `${cut.cutId}-canal`;
      ops.push({ type: 'addMotion', clipId: id, graph, start, duration, trackId: overlay, label: `Canal · ${kit.name}` });
      ids.push(id);
    }
    if (assets.music && musicTrack) {
      const id = `${cut.cutId}-trilha`;
      const duration = r3(cut.end - cut.start);
      // Um clipe por corte mantém o volume e a faixa de outros Shorts quando a sequência recebe novos cortes.
      const volume = kit.shorts.musicVolume;
      ops.push({ type: 'addMedia', clipId: id, mediaName: assets.music, trackId: musicTrack, start: cut.start, duration,
        label: kit.shorts.music.name, audio: { volume, loop: true, fadeIn: 0.35, fadeOut: 0.42 } });
      ids.push(id);
    }
    if (ids.length) ops.push({ type: 'tagCut', cutId: cut.cutId, clipIds: ids });
  }
  if (ops.length) timelineEngine.applyOperations(pid, ops, { ...who, expectedRevision: tl.revision, tool: 'highlight_clips',
    summary: `Acabamento de Shorts · ${kit.name}` });
}

module.exports = { applyProfile };
