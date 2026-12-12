// Prévia ao vivo: o editor manda o instante por mensagem e esta página se posiciona nele, com os mesmos passos do
// render (seekFrame em creative-render-worker.js): timelines pausadas, hf-seek, visibilidade de .clip, WAAPI,
// vídeos e __creativeRender. Só entra no documento da prévia; o render não carrega este arquivo.
// A página roda em origem isolada e sem rede: a única conversa com o editor é esta troca de mensagens.
(() => {
  const post = m => { try { parent.postMessage({ source: 'phanes-live', ...m }, '*'); } catch { /* sem editor do outro lado */ } };
  const text = e => String(e?.message || e || 'erro').slice(0, 400);
  addEventListener('error', e => post({ type: 'error', message: text(e), line: e.lineno || null, column: e.colno || null }));
  addEventListener('unhandledrejection', e => post({ type: 'error', message: text(e.reason) }));

  const hasContract = () => typeof window.__creativeRender === 'function' || Object.keys(window.__timelines || {}).length > 0 || document.getAnimations().length > 0;

  async function seek(t) {
    window.__creativeTime = t;
    for (const tl of Object.values(window.__timelines || {})) tl.pause().totalTime(t, false);
    window.gsap?.ticker.sleep();
    const pending = [];
    window.dispatchEvent(new CustomEvent('hf-seek', { detail: { time: t, waitUntil: p => pending.push(p) } }));
    for (const el of document.querySelectorAll('.clip[data-start][data-duration]')) {
      const start = Number(el.dataset.start), duration = Number(el.dataset.duration);
      el.style.visibility = t >= start && t < start + duration ? 'visible' : 'hidden';
    }
    window.__creativeWaapi?.seek({ time: t });
    const MF = window.__creativeMediaFrames;
    // Vídeo: seek simples, só até o 'seeked' (ou 400 ms). O render espera o quadro apresentado e confere o tempo
    // dele (media-frames.js); aqui isso custava 1,5 s por instante e tocar ficava impossível. Na prévia o quadro do
    // vídeo pode chegar um instante depois do resto; o render é que confere.
    const videos = async () => {
      for (const v of document.querySelectorAll('video')) {
        v.pause();
        const target = MF ? MF.targetFor(v, t) : t;
        if (v.__liveFor === target) continue;
        v.__liveFor = target;
        await new Promise(resolve => {
          const done = () => { v.removeEventListener('seeked', done); clearTimeout(timer); resolve(); };
          const timer = setTimeout(done, 400);
          v.addEventListener('seeked', done);
          try { if (MF) MF.CT.set.call(v, target); else v.currentTime = target; } catch { done(); }
        });
      }
    };
    await videos();
    if (window.__creativeRender) await window.__creativeRender(t, window.__creativeParams);
    await Promise.all(pending);
    window.__creativeWaapi?.seek({ time: t });
    await videos();
  }

  // Só o pedido mais recente importa: arrastar o tempo ou tocar manda mais instantes do que dá para desenhar.
  let busy = false, next = null;
  async function pump() {
    if (busy) return;
    busy = true;
    while (next) {
      const { t, id } = next; next = null;
      try { await seek(t); await new Promise(r => requestAnimationFrame(r)); post({ type: 'frame', t, id }); }
      catch (e) { post({ type: 'error', message: text(e) }); }
    }
    busy = false;
  }

  addEventListener('message', e => {
    const d = e.data;
    if (!d || d.source !== 'phanes-host') return;
    if (d.type === 'ping') post({ type: 'pong', id: d.id });
    if (d.type === 'seek') { next = { t: Math.max(0, Number(d.t) || 0), id: d.id }; pump(); }
  });

  addEventListener('load', async () => {
    // módulo com await no topo registra a timeline depois do load: espera um pouco antes de dizer que não há nada
    for (let i = 0; i < 60 && !hasContract(); i++) await new Promise(r => setTimeout(r, 50));
    try { window.__creativeWaapi?.discover(); window.__creativeWaapi?.pause(); await document.fonts.ready; } catch { /* segue sem as fontes prontas */ }
    if (document.querySelector('audio')) post({ type: 'error', message: 'Áudio dentro da composição não toca: o som fica nas faixas de áudio da timeline.' });
    post({ type: 'ready', contract: Boolean(hasContract()) });
  });
})();
