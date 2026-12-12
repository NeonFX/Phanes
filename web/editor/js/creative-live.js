// Prévia ao vivo de uma composição: um <iframe> isolado (outra origem, sem rede, sem acesso ao editor) que se
// posiciona no instante pedido por mensagem. Tocar, arrastar o tempo, mexer num parâmetro ou no código aparece
// na hora, sem renderizar vídeo. O que vai para a timeline continua sendo o render revisado.
import { state, h, api } from './store.js';
import { iconEl } from './ui.js';

const SILENCE_MS = 3000;   // sem resposta a um instante pedido: a composição travou
const LOAD_MS = 12000;     // página que não chega a ficar pronta
const BIG_KEY = 'cs.editor.liveBig'; // prévia aberta sobre o monitor: a escolha vale para a próxima composição
const fmt = t => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

/**
 * @param {{ compositionId: string, overrides?: () => { parameters?: object, html?: string } }} opts
 * @returns {{ el: HTMLElement, reload: (delay?: number) => void, destroy: () => void }}
 */
export function livePlayer({ compositionId, overrides = () => ({}) }) {
  const projectId = state.projectId;
  let info = null, frame = null, incoming = null, t = 0, playing = false, raf = 0, last = 0;
  let big = false;
  try { big = localStorage.getItem(BIG_KEY) === '1'; } catch { /* sem storage: começa pequena */ }
  let waiting = false, seekId = 0, silence = 0, loadTimer = 0, reloadTimer = 0, loadSeq = 0, alive = true;

  const stage = h('div', { class: 'cr-live-stage' });
  const msg = h('div', { class: 'cr-live-msg', role: 'status' });
  const playBtn = h('button', { type: 'button', class: 'btn sm icon', 'aria-label': 'Tocar', onclick: () => (playing ? pause() : play()) }, iconEl('play', 14));
  const slider = h('input', { type: 'range', class: 'cr-live-time', min: 0, max: 1, step: 0.01, value: 0, 'aria-label': 'Tempo da composição', oninput: e => { pause(); t = +e.target.value; ask(); label(); } });
  const clock = h('span', { class: 'cr-live-clock' }, '0:00.0');
  const again = h('button', { type: 'button', class: 'btn sm', onclick: () => reload(0) }, 'Recarregar');
  const bigBtn = h('button', { type: 'button', class: 'btn sm icon', onclick: () => setBig(!big) }, iconEl('expand', 14));
  const el = h('div', { class: 'cr-live' }, stage, h('div', { class: 'cr-live-bar' }, playBtn, slider, clock, bigBtn), msg);

  const label = () => { clock.textContent = `${fmt(t)} / ${fmt(info?.duration || 0)}`; slider.value = String(t); };
  const say = (text, { error = false, retry = false } = {}) => { msg.className = `cr-live-msg${error ? ' error' : ''}`; msg.replaceChildren(text || '', ...(retry ? [again] : [])); };
  const fit = () => {
    if (!info) return;
    let k;
    if (big) { // cabe na área do monitor, sobrando a barra de tempo embaixo
      const r = el.getBoundingClientRect();
      k = Math.max(0.05, Math.min((r.width - 24) / info.width, (r.height - 76) / info.height));
      stage.style.width = `${Math.round(info.width * k)}px`;
    } else { stage.style.width = ''; k = stage.clientWidth / info.width; }
    for (const f of stage.querySelectorAll('iframe')) f.style.transform = `scale(${k})`;
    stage.style.height = `${Math.round(info.height * k)}px`;
  };
  // Grande = por cima do monitor do editor. O iframe não muda de lugar no documento (mover recarregaria a página):
  // o próprio bloco passa a posição fixa, com as medidas do monitor.
  const place = () => {
    if (!big) return;
    const m = document.querySelector('.stage')?.getBoundingClientRect();
    const r = m && m.width > 240 && m.height > 160 ? m : { left: innerWidth * 0.1, top: innerHeight * 0.1, width: innerWidth * 0.8, height: innerHeight * 0.7 };
    Object.assign(el.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    fit();
  };
  function setBig(on) {
    big = on; try { localStorage.setItem(BIG_KEY, on ? '1' : '0'); } catch { /* só não lembra */ }
    el.classList.toggle('big', on);
    if (!on) Object.assign(el.style, { left: '', top: '', width: '', height: '' });
    const text = on ? 'Voltar a prévia para o painel' : 'Ver a prévia grande, sobre o monitor';
    bigBtn.title = text; bigBtn.setAttribute('aria-label', text); bigBtn.classList.toggle('on', on);
    place(); fit();
  }
  const sizer = new ResizeObserver(() => { place(); fit(); }); sizer.observe(stage);
  const monitor = document.querySelector('.stage'); if (monitor) sizer.observe(monitor);
  addEventListener('resize', place);
  // na captura: o editor trata Esc antes (tira a seleção) e a prévia ficaria aberta
  const onKey = e => { if (big && e.key === 'Escape') setBig(false); };
  addEventListener('keydown', onKey, true);

  function ask() {
    if (!frame || waiting) return; // só um pedido por vez: o próximo leva o instante mais novo
    waiting = true;
    frame.contentWindow?.postMessage({ source: 'phanes-host', type: 'seek', t, id: ++seekId }, '*');
    clearTimeout(silence);
    silence = setTimeout(() => hung('A composição parou de responder (laço sem fim?).'), SILENCE_MS);
  }
  function hung(text) {
    pause(); clearTimeout(silence); clearTimeout(loadTimer); waiting = false;
    // tirar o iframe encerra o processo da composição; o editor segue normal
    frame?.remove(); incoming?.remove(); frame = incoming = null;
    say(text, { error: true, retry: true });
  }
  function tick(now) {
    if (!playing) return;
    const dt = Math.min(0.25, (now - last) / 1000); last = now;
    t += dt;
    if (t >= info.duration) { t = Math.max(0, info.duration - 1 / info.fps); ask(); label(); pause(); return; }
    ask(); label();
    raf = requestAnimationFrame(tick);
  }
  function play() {
    if (!frame || !info) return;
    if (t >= info.duration - 1.5 / info.fps) t = 0;
    playing = true; last = performance.now(); playBtn.replaceChildren(iconEl('pause', 14)); playBtn.setAttribute('aria-label', 'Pausar');
    raf = requestAnimationFrame(tick);
  }
  function pause() {
    playing = false; cancelAnimationFrame(raf); playBtn.replaceChildren(iconEl('play', 14)); playBtn.setAttribute('aria-label', 'Tocar');
  }

  function onMessage(e) {
    const d = e.data;
    if (!d || d.source !== 'phanes-live') return;
    const fromIncoming = incoming && e.source === incoming.contentWindow, fromFrame = frame && e.source === frame.contentWindow;
    if (!fromIncoming && !fromFrame) return;
    if (d.type === 'ready') {
      if (fromIncoming) { // a página nova pintou: troca sem piscar e volta ao mesmo instante
        clearTimeout(loadTimer); frame?.remove(); frame = incoming; incoming = null; frame.style.visibility = 'visible';
      }
      waiting = false; clearTimeout(silence);
      say(d.contract ? '' : 'A composição não registrou nada para animar (window.__timelines ou __creativeRender).', { error: !d.contract });
      ask();
    } else if (d.type === 'frame' && fromFrame) {
      clearTimeout(silence); waiting = false;
      if (d.id !== seekId || Math.abs(d.t - t) > 1e-6) ask(); // o tempo andou enquanto desenhava
    } else if (d.type === 'error') {
      say(`${d.message}${d.line ? ` (linha ${d.line})` : ''}`, { error: true });
    }
  }
  addEventListener('message', onMessage);

  async function load() {
    const seq = ++loadSeq;
    let next;
    try { next = await api('/creative-live', { json: { projectId, compositionId, ...overrides() } }); }
    catch (err) { if (alive && seq === loadSeq) say(String(err.message || err), { error: true, retry: true }); return; }
    if (!alive || seq !== loadSeq) return;
    info = next; slider.max = String(Math.max(0, info.duration - 1 / info.fps)); slider.step = String(1 / info.fps);
    t = Math.min(t, +slider.max); label();
    incoming?.remove();
    incoming = h('iframe', { class: 'cr-live-frame', sandbox: 'allow-scripts', title: 'Prévia ao vivo da composição', src: info.url });
    incoming.style.width = `${info.width}px`; incoming.style.height = `${info.height}px`;
    if (frame) incoming.style.visibility = 'hidden';
    stage.append(incoming); fit();
    clearTimeout(loadTimer);
    loadTimer = setTimeout(() => { if (incoming) hung('A prévia não carregou.'); }, LOAD_MS);
  }
  /** Recarrega com o que estiver nos campos (parâmetros e código), mantendo o instante. */
  function reload(delay = 350) { clearTimeout(reloadTimer); reloadTimer = setTimeout(load, delay); }
  function destroy() {
    alive = false; pause(); removeEventListener('message', onMessage); removeEventListener('resize', place); removeEventListener('keydown', onKey, true); sizer.disconnect();
    clearTimeout(silence); clearTimeout(loadTimer); clearTimeout(reloadTimer);
    frame?.remove(); incoming?.remove(); frame = incoming = null;
    const token = /\/([a-f0-9]{48})\//.exec(info?.url || '')?.[1];
    if (token) api('/creative-live', { json: { projectId, compositionId, close: true, token } }).catch(() => {});
  }

  setBig(big);
  load();
  return { el, reload, destroy };
}
