// Visor de câmeras do multicam: com o playhead sobre um trecho de multicam, todas as câmeras aparecem lado a lado
// embaixo do monitor, tocando em sincronia. Clicar numa (ou a tecla do número dela) corta ali e troca de câmera
// dali em diante; com Alt, troca o trecho inteiro. Funciona parado ou com o vídeo tocando.
import { state, C, on, h, commit, mediaUrl, mediaByName, primaryClip, toast, frameDur, api, refreshMedias } from './store.js';
import { icon } from './icons.js';
import { playRate, picturePending } from './player.js';

export const ANGLE_COLORS = ['#eeb879', '#7fb8e6', '#9bd08a', '#e58fa8', '#b79be8', '#e6c46a', '#6fd0c4', '#e89a6a', '#a9b4c2'];
export const groupOf = clip => (clip?.multicam ? state.timeline?.multicams?.[clip.multicam.id] || null : null);
export const angleIndex = (mc, id) => (mc ? mc.angles.findIndex(a => a.id === id) : -1);

/** O trecho de multicam em edição: o clipe selecionado, se o playhead está nele, ou o que está sob o playhead. */
export function activePiece() {
  const tl = state.timeline;
  if (!tl?.multicams) return null;
  const t = state.playhead;
  const under = c => c.multicam && !c.multicam.audio && tl.multicams[c.multicam.id] && t >= c.start - 1e-6 && t < c.start + c.duration - 1e-6;
  const sel = primaryClip();
  if (sel && under(sel)) return sel;
  const order = new Map(tl.tracks.map(tr => [tr.id, tr.index]));
  return tl.clips.filter(under).sort((a, b) => (order.get(a.trackId) ?? 0) - (order.get(b.trackId) ?? 0))[0] || null;
}

/** Instante do grupo (a cena) no playhead, para o trecho dado. */
function groupTime(mc, piece) {
  const cur = mc.angles.find(a => a.id === piece.multicam.angle);
  return (Number(piece.inPoint) || 0) + C.sourceOffset(piece, Math.max(0, state.playhead - piece.start)) - (cur?.offset || 0);
}
const covers = (angle, g) => { const t = g + angle.offset; return t >= -0.02 && t <= (angle.mediaDuration || Infinity) - 0.05; };

/** Corta no playhead e troca para a câmera n (1, 2, 3…). `whole`: troca o trecho inteiro, sem cortar. */
export function cutToAngle(n, { whole = false } = {}) {
  const piece = activePiece();
  if (!piece) return false;
  const mc = groupOf(piece);
  const cams = mc.angles.filter(a => a.video);
  const target = cams[n - 1];
  if (!target) return false;
  if (target.id === piece.multicam.angle) return true;
  const inside = state.playhead > piece.start + frameDur() * 0.9;
  if (!whole && !covers(target, groupTime(mc, piece))) { toast(`A ${target.name} não tem imagem neste ponto`, true); return true; }
  commit([{ type: 'switchAngle', clipId: piece.id, angle: target.id, ...(whole || !inside ? {} : { at: state.playhead }) }], `Cortar para ${target.name}`);
  return true;
}

let host = null, row = null, shownFor = '', hidden = false, lastCheck = 0;
const tiles = new Map(); // id do ângulo -> { el, video }

function clearTiles() {
  for (const { video } of tiles.values()) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  tiles.clear();
}

function build(mc, cameras) {
  clearTiles();
  row.replaceChildren(...cameras.map(({ angle: a, url }, i) => {
    const video = h('video', { muted: true, playsInline: true, preload: 'auto', src: url });
    video.muted = true;
    const el = h('button', {
      type: 'button', class: 'mc-tile', style: { '--mc': ANGLE_COLORS[angleIndex(mc, a.id) % ANGLE_COLORS.length] },
      title: `${a.name}: corta aqui e troca (tecla ${i + 1}) · Alt+clique troca o trecho inteiro`,
      onclick: ev => cutToAngle(i + 1, { whole: ev.altKey })
    }, video, h('span', { class: 'mc-px' }), h('span', { class: 'mc-n' }, String(i + 1)), h('span', { class: 'mc-nm' }, a.name), h('span', { class: 'mc-snd', html: icon('vol', 11), title: 'O som vem desta câmera' }));
    tiles.set(a.id, { el, video, title: el.title });
    return el;
  }));
  const ext = mc.audio !== 'follow' ? mc.angles.find(a => a.id === mc.audio && !a.video) : null;
  if (ext) row.append(h('span', { class: 'mc-ext', title: 'O som do multicam vem do som externo', html: `${icon('vol', 12)} ${ext.name}` }));
}

// Parado, o monitor busca primeiro: as câmeras do visor só vão para o instante novo depois que o quadro do
// monitor chegou e o playhead ficou quieto por um instante (arrastando sem parar, elas se atualizam de tempos em
// tempos). Buscando tudo junto, três ou mais decodificações disputavam com a do monitor e o quadro principal
// demorava várias vezes mais; buscando logo depois do monitor, disputavam com a busca seguinte.
const TILE_QUIET_MS = 90, TILE_STALE_MS = 400;
let tilesDue = false, tilesSince = 0, tilesLast = 0, tilesFrame = 0;
function seekTiles() {
  tilesFrame = 0;
  if (!tilesDue) return;
  const now = performance.now();
  if (now - tilesSince < TILE_STALE_MS && (picturePending() || now - tilesLast < TILE_QUIET_MS)) { tilesFrame = requestAnimationFrame(seekTiles); return; }
  tilesDue = false;
  for (const tile of tiles.values()) {
    const v = tile.video, t = tile.want;
    if (t === null || t === undefined || !v.paused) continue;
    if (Math.abs(v.currentTime - t) > 0.02) { try { v.currentTime = t; } catch {} }
  }
}
function queueTiles(moved) {
  const now = performance.now();
  if (!tilesDue) { tilesDue = true; tilesSince = now; tilesLast = now; }
  else if (moved) tilesLast = now;
  if (!tilesFrame) tilesFrame = requestAnimationFrame(seekTiles);
}

// Arquivo leve das câmeras: pede o de quem ainda não tem (projetos antigos, mídia trocada) e passa o do ângulo em
// edição para a frente da fila, uma vez por câmera. O andamento aparece na barra de cada câmera do visor.
const askedLight = new Map(); // mídia -> 'asked' | 'first'
let lightRefresh = null;
function ensureLight(mc, piece) {
  const active = piece.multicam.angle;
  // o ângulo em edição é pedido antes: as duas vagas de codificação não podem ficar com as outras câmeras
  for (const a of [...mc.angles].sort((x, y) => (y.id === active) - (x.id === active))) {
    if (!a.video) continue;
    const st = mediaByName(a.mediaName)?.proxy?.status;
    if (!st || st === 'ready' || st === 'failed') continue;
    const first = a.id === piece.multicam.angle, prev = askedLight.get(a.mediaName);
    if (prev === 'first' || (prev && !first)) continue;
    if (st === 'running' && !first) { askedLight.set(a.mediaName, 'asked'); continue; }
    askedLight.set(a.mediaName, first ? 'first' : 'asked');
    api('/media/proxy', { json: { projectId: state.projectId, name: a.mediaName, multicam: true, priority: first } })
      .then(r => { if (r?.status === 'running' && st !== 'running') lightRefresh ||= Promise.resolve().then(() => { lightRefresh = null; return refreshMedias(); }).catch(() => {}); })
      .catch(() => {});
  }
}

function sync(force) {
  if (!host) return;
  const piece = hidden ? null : activePiece();
  const mc = piece ? groupOf(piece) : null;
  if (!mc) {
    if (!host.hidden) { host.hidden = true; for (const t of tiles.values()) t.video.pause(); }
    return;
  }
  const rate = playRate();
  const playing = state.playing && rate > 0;
  const now = performance.now();
  // tocando: os vídeos andam sozinhos; só confere o desvio de vez em quando
  if (playing && !force && !host.hidden && now - lastCheck < 400) return;
  lastCheck = now;
  const cameras = mc.angles.filter(a => a.video).map(angle => ({ angle, url: mediaUrl(angle.mediaName) }));
  const sig = JSON.stringify([mc.id, mc.audio, mc.angles.map(a => a.name), cameras.map(({ angle, url }) => [angle.id, url])]);
  if (sig !== shownFor) { shownFor = sig; build(mc, cameras); }
  host.hidden = false;
  ensureLight(mc, piece);
  const g = groupTime(mc, piece);
  const speed = (Number(piece.speed) || 1) * (playing ? rate : 1);
  let moved = false;
  for (const a of mc.angles) {
    const tile = tiles.get(a.id);
    if (!tile) continue;
    const t = g + a.offset, ok = covers(a, g);
    tile.el.classList.toggle('on', a.id === piece.multicam.angle);
    tile.el.classList.toggle('off', !ok);
    tile.el.classList.toggle('snd', mc.audio === a.id || (mc.audio === 'follow' && a.id === piece.multicam.angle));
    const px = mediaByName(a.mediaName)?.proxy, making = px?.status === 'running';
    tile.el.classList.toggle('px', making);
    if (making) tile.el.style.setProperty('--px', `${px.progress || 0}%`);
    const title = making ? `${tile.title} · arquivo leve em preparo (${px.progress || 0}%)` : tile.title;
    if (tile.el.title !== title) tile.el.title = title;
    const v = tile.video;
    const want = ok && !playing ? t : null;
    if (want !== null && (tile.want === null || tile.want === undefined || Math.abs(tile.want - want) > 1e-4)) moved = true;
    tile.want = want;
    if (!ok) { if (!v.paused) v.pause(); continue; }
    if (playing) {
      if (Math.abs(v.playbackRate - speed) > 0.01) v.playbackRate = Math.min(8, Math.max(0.1, speed));
      if (v.paused || Math.abs(v.currentTime - t) > 0.2) { try { v.currentTime = t; } catch {} }
      if (v.paused) v.play().catch(() => {});
    } else {
      if (!v.paused) v.pause();
    }
  }
  if (!playing) queueTiles(moved);
}

/** Mostra de novo o visor de câmeras (depois de fechado no ×). */
export function showAngles() { hidden = false; sync(true); }

export function mountMulticam(root = document) {
  const transport = root.querySelector('.transport');
  if (!transport || host) return;
  row = h('div', { class: 'mc-row' });
  host = h('div', { class: 'mc-view', hidden: true, role: 'group', 'aria-label': 'Câmeras do multicam' }, row,
    h('button', { type: 'button', class: 'mc-x', title: 'Esconder as câmeras (volta pelo menu do clipe)', 'aria-label': 'Esconder as câmeras', onclick: () => { hidden = true; sync(true); }, html: icon('x', 12) }));
  transport.before(host);
  on('playhead', d => sync(!d?.playing));
  on('playstate', () => sync(true));
  on('timeline', () => sync(true));
  on('selection', () => sync(true));
  on('medias', () => sync(true));
  on('project', () => { askedLight.clear(); clearTiles(); row.replaceChildren(); shownFor = ''; hidden = false; sync(true); });
}
