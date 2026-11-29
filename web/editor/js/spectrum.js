// Espectros para o visualizador de áudio no preview: o componente gráfico pede o espectro de uma mídia ao
// registro do CSGraphics; aqui o pedido vira uma busca ao servidor (que analisa uma vez e guarda em cache) e o
// quadro é redesenhado quando os dados chegam. A exportação lê os mesmos dados do disco.
import { state, api, on } from './store.js';
import { requestRender } from './player.js';

const pending = new Set();

function install() {
  const reg = window.CSGraphics?.spectra;
  if (!reg || reg.loader) return Boolean(reg);
  reg.loader = key => {
    if (pending.has(key)) return null;
    pending.add(key);
    const i = key.indexOf('|');
    const pid = key.slice(0, i) || state.projectId, name = key.slice(i + 1);
    if (!pid || !name) return null;
    api(`/audio/spectrum?project=${encodeURIComponent(pid)}&name=${encodeURIComponent(name)}`)
      .then(j => {
        const bin = atob(j.data || '');
        const frames = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) frames[k] = bin.charCodeAt(k);
        reg.set(key, { fps: j.fps, bands: j.bands, frames });
        requestRender();
      })
      .catch(() => { reg.set(key, null); }); // mídia sem áudio: o visualizador fica parado, sem pedir de novo
    return null;
  };
  return true;
}

if (!install()) window.addEventListener('load', install, { once: true });
on('project', () => { window.CSGraphics?.spectra?.store.clear(); pending.clear(); });
