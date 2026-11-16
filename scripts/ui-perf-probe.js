// Sonda de performance da interface do editor (baseline/comparação da modernização).
// Uso: com um projeto aberto, cole o corpo desta função no DevTools/CDP (Runtime.evaluate) do
// editor e execute `await runUiPerfProbe()`. Só lê o store e aciona seek, zoom e playback,
// que não geram operações persistidas na timeline. Ver docs/CREATIVE_STUDIO_MODERNIZATION.md §9.
export async function runUiPerfProbe({ playSeconds = 4 } = {}) {
  const S = await import('/editor/js/store.js');
  const P = await import('/editor/js/player.js');
  const T = await import('/editor/js/timeline.js');
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => r(performance.now())));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const out = {};

  // Project (re)open: REST bundle + every panel reacting to project/timeline/medias events.
  {
    const t0 = performance.now();
    await S.loadProject(S.state.projectId, { resetView: true });
    await nextFrame(); await nextFrame();
    out.projectOpenMs = +(performance.now() - t0).toFixed(1);
  }

  // Seek latency: setPlayhead → next two painted frames (player composite + timeline playhead).
  {
    const samples = [];
    const dur = S.state.timeline.duration;
    for (let i = 0; i < 20; i++) {
      const t = (dur * ((i * 7) % 20)) / 20;
      const t0 = performance.now();
      S.setPlayhead(t);
      await nextFrame(); await nextFrame();
      samples.push(performance.now() - t0);
      await sleep(30);
    }
    samples.sort((a, b) => a - b);
    out.seekMedianMs = +samples[10].toFixed(1);
    out.seekP90Ms = +samples[18].toFixed(1);
  }

  // Zoom responsiveness: zoomBy → painted frame.
  {
    const samples = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      T.zoomBy(i % 2 ? 0.8 : 1.25);
      await nextFrame();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    out.zoomMedianMs = +samples[5].toFixed(1);
  }

  // Playback UI FPS (rAF cadence while the player runs) and long frames.
  {
    S.setPlayhead(0);
    await sleep(200);
    const frames = [];
    let last = performance.now();
    let running = true;
    const loop = now => { frames.push(now - last); last = now; if (running) requestAnimationFrame(loop); };
    P.play();
    requestAnimationFrame(loop);
    await sleep(playSeconds * 1000);
    running = false;
    P.pause();
    const total = frames.reduce((a, b) => a + b, 0);
    out.playbackFps = +((frames.length / total) * 1000).toFixed(1);
    out.playbackLongFrames = frames.filter(f => f > 50).length;
  }

  const counts = { domNodes: document.getElementsByTagName('*').length };
  if (performance.memory) counts.jsHeapMB = +(performance.memory.usedJSHeapSize / 1048576).toFixed(1);
  out.clips = S.state.timeline.clips.length;
  out.tracks = S.state.timeline.tracks.length;
  return { ...out, ...counts, at: new Date().toISOString() };
}
