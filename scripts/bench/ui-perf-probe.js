// Sonda de performance da interface do editor (baseline/comparação da modernização).
// Uso: com um projeto aberto, cole o corpo desta função no DevTools/CDP (Runtime.evaluate) do
// editor e execute `await runUiPerfProbe()`. Só lê o store e aciona seek, scrub, zoom e playback,
// que não geram operações persistidas na timeline. Ver docs/historico/CREATIVE_STUDIO_MODERNIZATION.md §9.
//
// Campos (ms, salvo indicação):
//  projectOpenMs      reabrir o projeto (loadProject) até 2 quadros pintados; projectFirstFrameMs até o quadro do
//                     monitor estar composto com a mídia decodificada (picturePending() falso)
//  seekMedianMs/P90   setPlayhead → 2 quadros pintados (reação da interface, como antes)
//  seekFrameMs        setPlayhead → quadro exato composto e pintado (inclui a busca/decodificação do vídeo)
//  scrub[1x|4x|16x]   arrastar o playhead a 1×/4×/16× o tempo real: updatesPerSec = imagens novas que o monitor mostra
//                     por segundo; targetsPerSec = posições novas pedidas por segundo; settleMs = soltar → quadro exato
//  scrubBack[...]     o mesmo arrastando para trás (seção 'scrubBack', fora das seções padrão)
//  playbackFps        cadência de rAF tocando (a interface não trava); compositeFps = quadros da timeline compostos por
//                     segundo; droppedFrames/droppedPct = quadros da timeline que nunca foram compostos;
//                     videoDecoderDropped = descartes do decodificador (getVideoPlaybackQuality) nos vídeos rastreados
//                     (window.__probeVideos, preenchido por quem injeta a sonda); videoPresentedFps = soma dos quadros novos
//                     apresentados pelos vídeos tocando (requestVideoFrameCallback) por segundo; minPreviewWidth = menor largura do canvas
//                     (resolução adaptativa); pauseRestoredWidth = largura depois do pause
export async function runUiPerfProbe({ playSeconds = 4, playFrom = 0, seeks = 20, scrubSpeeds = [1, 4, 16], scrubSeconds = 1.5, sections = ['open', 'seek', 'scrub', 'zoom', 'play'] } = {}) {
  const S = await import('/editor/js/store.js');
  const P = await import('/editor/js/player.js');
  const T = await import('/editor/js/timeline.js');
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => r(performance.now())));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const has = name => sections.includes(name);
  const stat = arr => { const s = [...arr].sort((a, b) => a - b); return { median: +s[Math.floor(s.length / 2)].toFixed(1), p90: +s[Math.min(s.length - 1, Math.floor(s.length * 0.9))].toFixed(1), max: +s[s.length - 1].toFixed(1), n: s.length }; };
  const settled = async (limitMs = 20000) => {
    const end = performance.now() + limitMs;
    while (P.picturePending() && performance.now() < end) await nextFrame();
    return !P.picturePending();
  };
  const canvas = () => document.querySelector('.stage .frame canvas');
  const out = {};

  // Project (re)open: REST bundle + every panel reacting to project/timeline/medias events, then the first composed frame.
  if (has('open')) {
    const t0 = performance.now();
    await S.loadProject(S.state.projectId, { resetView: true });
    await nextFrame(); await nextFrame();
    out.projectOpenMs = +(performance.now() - t0).toFixed(1);
    out.projectFirstFrameOk = await settled();
    await nextFrame();
    out.projectFirstFrameMs = +(performance.now() - t0).toFixed(1);
  }

  const dur = S.state.timeline.duration;
  // Seek latency: setPlayhead → next two painted frames (UI reaction) and → exact frame composed and painted.
  if (has('seek')) {
    const ui = [], frame = [];
    let timeouts = 0;
    for (let i = 0; i < seeks; i++) {
      const t = Math.min(dur - 0.05, (dur * ((i * 7) % seeks)) / seeks + 0.013 * i);
      const t0 = performance.now();
      S.setPlayhead(t);
      await nextFrame(); await nextFrame();
      ui.push(performance.now() - t0);
      if (!(await settled(10000))) timeouts++;
      await nextFrame();
      frame.push(performance.now() - t0);
      await sleep(30);
    }
    const u = stat(ui);
    out.seekMedianMs = u.median;
    out.seekP90Ms = u.p90;
    out.seekFrameMs = stat(frame);
    out.seekTimeouts = timeouts;
  }

  // Scrub: arrastar o playhead (posição nova a cada quadro de animação, no quadro da timeline mais próximo) a
  // 1×, 4× e 16× o tempo real durante scrubSeconds; conta as imagens novas que o monitor mostra por segundo.
  // Para trás ('scrubBack'): o mesmo trecho percorrido do fim para o começo.
  for (const [section, dir] of [['scrub', 1], ['scrubBack', -1]]) {
    if (!has(section)) continue;
    const tfps = S.state.timeline.settings?.fps || 30;
    const res = out[section] = {};
    for (const speed of scrubSpeeds) {
      const span = speed * scrubSeconds;
      const from = Math.max(0, Math.min(dur * 0.2, dur - span - 0.2)) + (dir < 0 ? span : 0);
      S.setPlayhead(from);
      await settled();
      let rendered = 0;
      const off = S.subscribe('rendered', () => { rendered++; });
      const t0 = performance.now();
      let targets = 0, last = -1;
      while (performance.now() - t0 < scrubSeconds * 1000) {
        const t = Math.round((from + dir * speed * (performance.now() - t0) / 1000) * tfps) / tfps;
        if (t !== last) { S.setPlayhead(Math.max(0, Math.min(dur - 0.05, t))); targets++; last = t; }
        await nextFrame();
      }
      const elapsed = performance.now() - t0;
      off();
      const t1 = performance.now();
      await settled();
      res[`${speed}x`] = { updatesPerSec: +((rendered / elapsed) * 1000).toFixed(1), targetsPerSec: +((targets / elapsed) * 1000).toFixed(1), settleMs: +(performance.now() - t1).toFixed(1) };
    }
  }

  // Zoom responsiveness: zoomBy → painted frame.
  if (has('zoom')) {
    const samples = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      T.zoomBy(i % 2 ? 0.8 : 1.25);
      await nextFrame();
      samples.push(performance.now() - t0);
    }
    out.zoomMedianMs = stat(samples).median;
  }

  // Playback: UI cadence (rAF), timeline frames composed vs expected, decoder drops, adaptive preview size.
  if (has('play')) {
    const fps = S.state.timeline.settings?.fps || 30;
    S.setPlayhead(Math.max(0, Math.min(playFrom, dur - playSeconds - 0.1)));
    await settled();
    await sleep(200);
    const videos = (window.__probeVideos || []).filter(v => v.isConnected || v.src);
    const q0 = new Map(videos.map(v => [v, v.getVideoPlaybackQuality?.() || null]));
    const presented = new Map();
    for (const v of videos) {
      if (typeof v.requestVideoFrameCallback !== 'function') continue;
      const rec = { n: 0, live: true };
      presented.set(v, rec);
      const cb = () => { if (!rec.live) return; if (!v.paused) rec.n++; v.requestVideoFrameCallback(cb); };
      v.requestVideoFrameCallback(cb);
    }
    const frames = [], composed = new Set(), widths = [];
    let composites = 0;
    const off = S.subscribe('rendered', () => {
      if (!S.state.playing) return;
      composites++;
      composed.add(Math.floor(S.state.playhead * fps + 1e-6));
      widths.push(canvas()?.width || 0);
    });
    let last = performance.now();
    let running = true;
    const loop = now => { frames.push(now - last); last = now; if (running) requestAnimationFrame(loop); };
    const original = canvas()?.width || 0;
    const startAt = S.state.playhead;
    const t0 = performance.now();
    P.play();
    requestAnimationFrame(loop);
    await sleep(playSeconds * 1000);
    running = false;
    const playedSec = S.state.playhead - startAt;
    const wallSec = (performance.now() - t0) / 1000;
    P.pause();
    off();
    for (const rec of presented.values()) rec.live = false;
    await nextFrame(); await nextFrame();
    out.pauseRestoredWidth = canvas()?.width || 0;
    const total = frames.reduce((a, b) => a + b, 0);
    out.playbackFps = +((frames.length / total) * 1000).toFixed(1);
    out.playbackLongFrames = frames.filter(f => f > 50).length;
    const expected = Math.max(1, Math.round(playedSec * fps));
    out.timelineFps = fps;
    out.compositeFps = +(composites / wallSec).toFixed(1);
    out.uniqueFramesComposed = composed.size;
    out.expectedFrames = expected;
    out.droppedFrames = Math.max(0, expected - composed.size);
    out.droppedPct = +(100 * out.droppedFrames / expected).toFixed(1);
    out.playedSec = +playedSec.toFixed(2);
    out.realtimeRatio = +(playedSec / wallSec).toFixed(3);
    out.previewWidth = original;
    out.minPreviewWidth = widths.length ? Math.min(...widths) : original;
    let dropped = 0, decoded = 0, presentedFrames = 0;
    for (const v of videos) {
      const a = q0.get(v), b = v.getVideoPlaybackQuality?.();
      if (a && b) { dropped += b.droppedVideoFrames - a.droppedVideoFrames; decoded += b.totalVideoFrames - a.totalVideoFrames; }
      presentedFrames += presented.get(v)?.n || 0;
    }
    if (videos.length) {
      out.videoDecoderDropped = dropped;
      out.videoDecoderFrames = decoded;
      out.videoPresentedFps = +(presentedFrames / wallSec).toFixed(1);
    }
  }

  const counts = { domNodes: document.getElementsByTagName('*').length };
  if (performance.memory) counts.jsHeapMB = +(performance.memory.usedJSHeapSize / 1048576).toFixed(1);
  out.clips = S.state.timeline.clips.length;
  out.tracks = S.state.timeline.tracks.length;
  return { ...out, ...counts, at: new Date().toISOString() };
}
