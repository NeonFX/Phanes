// Guias do monitor: terços, área segura e as zonas que a interface das redes cobre no vídeo vertical.
// São só desenho por cima do preview (nunca entram na exportação). A escolha fica lembrada.
//
// As margens das redes são aproximadas: nenhuma publica uma medida oficial para post orgânico e os guias
// de terceiros divergem. Os valores abaixo são frações do quadro 9:16 (1080×1920) do lado conservador
// dessas referências; "Todas" usa a maior margem de cada lado.
import { h } from './store.js';
import { icon } from './icons.js';
import { openMenu } from './ui.js';

const STORE = 'cs.editor.guides';
const ZONES = {
  tiktok: { label: 'TikTok', top: 0.10, bottom: 0.20, left: 0.055, right: 0.15 },
  reels: { label: 'Reels', top: 0.14, bottom: 0.35, left: 0.06, right: 0.06 },
  shorts: { label: 'Shorts', top: 0.15, bottom: 0.35, left: 0.045, right: 0.18 }
};
ZONES.all = { label: 'Todas as redes', ...Object.fromEntries(['top', 'bottom', 'left', 'right'].map(k => [k, Math.max(...Object.values(ZONES).map(z => z[k]))])) };
const MODES = [['none', 'Sem guias'], ['thirds', 'Terços'], ['safe', 'Área segura'], ['tiktok', 'TikTok'], ['reels', 'Reels'], ['shorts', 'Shorts'], ['all', 'Todas as redes']];
const pct = v => `${(v * 100).toFixed(2)}%`;

export function safeZone(mode) { return ZONES[mode] ? { ...ZONES[mode] } : null; }

/** Cria a camada de guias dentro do overlay do monitor e devolve o botão da barra e o sync (chamado quando a proporção muda). */
export function mountGuides(overlay) {
  let mode = 'none';
  try { const v = localStorage.getItem(STORE); if (MODES.some(m => m[0] === v)) mode = v; } catch {}
  let vertical = false;
  const layer = h('div', { class: 'guides', 'aria-hidden': 'true' });
  overlay.prepend(layer);
  const button = h('button', { class: 'ib', type: 'button', title: 'Guias: terços, área segura e zonas das redes', 'aria-label': 'Guias do monitor', html: icon('guides') });

  const draw = () => {
    // zona de rede só faz sentido em vídeo vertical: noutra proporção a camada some, sem perder a escolha
    const shown = ZONES[mode] && !vertical ? 'none' : mode;
    button.classList.toggle('on', shown !== 'none');
    layer.replaceChildren();
    layer.dataset.mode = shown;
    if (shown === 'thirds') {
      for (const p of [1 / 3, 2 / 3]) layer.append(h('i', { class: 'g-line v', style: { left: pct(p) } }), h('i', { class: 'g-line h', style: { top: pct(p) } }));
    } else if (shown === 'safe') {
      // 90% = ação, 80% = título (a convenção de TV, ainda útil para não colar texto na borda)
      layer.append(h('i', { class: 'g-box', style: { inset: '5%' } }), h('i', { class: 'g-box inner', style: { inset: '10%' } }));
    } else if (ZONES[shown]) {
      const z = ZONES[shown];
      layer.append(
        h('i', { class: 'g-shade', style: { left: 0, right: 0, top: 0, height: pct(z.top) } }),
        h('i', { class: 'g-shade', style: { left: 0, right: 0, bottom: 0, height: pct(z.bottom) } }),
        h('i', { class: 'g-shade', style: { left: 0, width: pct(z.left), top: pct(z.top), bottom: pct(z.bottom) } }),
        h('i', { class: 'g-shade', style: { right: 0, width: pct(z.right), top: pct(z.top), bottom: pct(z.bottom) } }),
        h('i', { class: 'g-box', style: { top: pct(z.top), bottom: pct(z.bottom), left: pct(z.left), right: pct(z.right) } }),
        h('b', { class: 'g-tag', style: { top: pct(z.top), left: pct(z.left) } }, z.label));
    }
  };
  const set = m => { mode = m; try { localStorage.setItem(STORE, m); } catch {} draw(); };
  button.onclick = () => {
    const r = button.getBoundingClientRect();
    openMenu(r.left, r.top - 8 - 30 * MODES.length, MODES.map(([id, label], i) => [
      i === 3 ? '-' : null,
      { label, icon: mode === id ? 'check' : '', disabled: Boolean(ZONES[id]) && !vertical, action: () => set(id) }
    ]).flat());
  };
  draw();
  return { button, sync(aspectRatio) { const v = aspectRatio === '9:16'; if (v !== vertical) { vertical = v; draw(); } }, mode: () => mode, set };
}
