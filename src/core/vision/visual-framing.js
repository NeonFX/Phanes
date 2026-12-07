'use strict';
/**
 * Percepção de enquadramento (creative_review action=framing | regions; sync.regions das composições).
 *
 * Mede, em quadros reais:
 *   - rostos (MediaPipe BlazeFace, já integrado; com recortes sobrepostos para rostos pequenos em UI gravada);
 *   - faixas de texto por contraste (onde há linhas de texto e a altura delas no quadro — sem OCR: não lê o texto);
 *   - ocupação: quanto do quadro tem conteúdo distinto do fundo e a caixa que o contém.
 * Com isso sinaliza (heurísticas declaradas, sempre com valor medido e imagem anotada):
 *   FACE_CUT (rosto tocando a borda do quadro), EMPTY_FRAME (ocupação baixa sustentada),
 *   TEXT_TINY (texto dominante com linhas pequenas demais para vídeo), FACE_LOST (rosto some entre amostras vizinhas).
 * Não julga composição: dá evidência para o agente olhar. Rostos e texto são localizações, não significado.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// FFmpeg fora da thread principal: a checagem pede até 80 quadros, um processo cada (~1 s no Windows), e com spawnSync
// o servidor (e a interface) parava esse tempo todo enquanto o agente olhava o enquadramento
const { runTool } = require('../lib/off-thread-spawn');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { fail, projectDir, readJson } = require('../creative/creative-engine');

const r3 = v => Math.round(v * 1000) / 1000;
const breathe = () => new Promise(r => setImmediate(r));
const AW = 960; // largura de análise
const ffmpeg = () => require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
// Uma composição só esconde o vídeo abaixo se for opaca: medido no alfa dos quadros de amostra do render aprovado
// (diagnostics.frames), nunca presumido — composições de sobreposição costumam ser transparentes.
const opaqueCache = new Map();
async function compositionOpaque(pid, compositionId) {
  let spec; try { spec = readJson(path.join(projectDir(pid).compositions, compositionId, 'spec.json'), null); } catch { return false; }
  if (!spec?.renderEvidenceId) return false;
  const key = `${pid}|${compositionId}|${spec.renderEvidenceId}`;
  if (opaqueCache.has(key)) return opaqueCache.get(key);
  let opaque = false;
  try {
    const ev = readJson(path.join(projectDir(pid).compositions, compositionId, 'cache', spec.renderEvidenceId, 'result.json'), null);
    const files = (ev?.diagnostics?.frames || []).map(f => f.file).filter(f => f && fs.existsSync(f));
    if (files.length) {
      const { loadImage, createCanvas } = require('@napi-rs/canvas');
      const cv = createCanvas(96, 54), g = cv.getContext('2d');
      opaque = true;
      for (const f of files) {
        g.clearRect(0, 0, 96, 54); g.drawImage(await loadImage(fs.readFileSync(f)), 0, 0, 96, 54);
        const d = g.getImageData(0, 0, 96, 54).data;
        for (let i = 3; i < d.length; i += 4) if (d[i] < 250) { opaque = false; break; }
        if (!opaque) break;
      }
    }
  } catch { opaque = false; }
  opaqueCache.set(key, opaque);
  return opaque;
}

const NOT_JUDGED = ['se o enquadramento serve à intenção', 'se o vazio é respiro deliberado', 'o que o texto diz (sem OCR)', 'expressão/gesto do rosto', 'rostos de perfil ou ocultos (o detector pode não ver)'];

const runFfmpeg = args => runTool(ffmpeg(), args);
async function probe(file) {
  const s = (await runFfmpeg(['-hide_banner', '-i', file])).stderr, m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(s), v = /Video:.*?(\d{2,5})x(\d{2,5})/.exec(s);
  return { duration: m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : null, width: v ? +v[1] : 1920, height: v ? +v[2] : 1080 };
}
/** quadros RGB (AW × h) nos instantes pedidos (um processo por instante: seek preciso), quatro de cada vez */
async function framesAt(file, times, { width = AW, srcW, srcH } = {}) {
  const h = Math.round(width * srcH / srcW / 2) * 2, out = new Array(times.length);
  for (let i = 0; i < times.length; i += 4) {
    await Promise.all(times.slice(i, i + 4).map(async (t, k) => {
      const r = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, t).toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:${h}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
      out[i + k] = { t, w: width, h, rgb: r.stdout.length >= width * h * 3 ? r.stdout : null };
    }));
  }
  return out;
}

/** ocupação, caixa de conteúdo e faixas de texto num quadro RGB */
function analyzeRGB(rgb, W, H) {
  const N = W * H, Y = new Float32Array(N);
  const hist = new Map();
  for (let i = 0; i < N; i++) {
    const r = rgb[3 * i], g = rgb[3 * i + 1], b = rgb[3 * i + 2];
    Y[i] = .299 * r + .587 * g + .114 * b;
    if ((i & 7) === 0) { const k = (r >> 4) << 8 | (g >> 4) << 4 | (b >> 4); hist.set(k, (hist.get(k) || 0) + 1); }
  }
  let bgKey = 0, bgN = -1; for (const [k, n] of hist) if (n > bgN) { bgN = n; bgKey = k; }
  const bg = [((bgKey >> 8) & 15) * 16 + 8, ((bgKey >> 4) & 15) * 16 + 8, (bgKey & 15) * 16 + 8], bgShare = bgN / Math.ceil(N / 8);
  // bordas horizontais (texto tem muitas transições verticais)
  const E = new Uint8Array(N);
  for (let y = 0; y < H; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; if (Math.abs(Y[i + 1] - Y[i - 1]) > 34) E[i] = 1; }
  // ocupação em grade de células de 20 px
  const CS = 20, gw = Math.floor(W / CS), gh = Math.floor(H / CS), cell = new Uint8Array(gw * gh);
  for (let cy = 0; cy < gh; cy++) for (let cx = 0; cx < gw; cx++) {
    let diff = 0, edges = 0;
    for (let y = cy * CS; y < (cy + 1) * CS; y += 2) for (let x = cx * CS; x < (cx + 1) * CS; x += 2) {
      const i = y * W + x; edges += E[i];
      if (Math.abs(rgb[3 * i] - bg[0]) + Math.abs(rgb[3 * i + 1] - bg[1]) + Math.abs(rgb[3 * i + 2] - bg[2]) > 60) diff++;
    }
    const n = (CS / 2) ** 2; if (diff / n > .1 || edges / n > .05) cell[cy * gw + cx] = 1;
  }
  let occ = 0, bx0 = gw, by0 = gh, bx1 = -1, by1 = -1;
  for (let cy = 0; cy < gh; cy++) for (let cx = 0; cx < gw; cx++) {
    if (!cell[cy * gw + cx]) continue;
    let nb = 0; for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const x = cx + dx, y = cy + dy; if (x >= 0 && y >= 0 && x < gw && y < gh && cell[y * gw + x]) nb++; }
    if (!nb) continue; // ruído isolado (grão)
    occ++; bx0 = Math.min(bx0, cx); by0 = Math.min(by0, cy); bx1 = Math.max(bx1, cx); by1 = Math.max(by1, cy);
  }
  const content = bx1 < 0 ? null : [bx0 * CS / W, by0 * CS / H, (bx1 - bx0 + 1) * CS / W, (by1 - by0 + 1) * CS / H].map(r3);
  // faixas de texto: fecha lacunas horizontais curtas entre letras e rotula componentes
  const M = new Uint8Array(N), GAP = 6;
  for (let y = 0; y < H; y++) { let last = -999; for (let x = 0; x < W; x++) { const i = y * W + x; if (E[i]) { if (x - last <= GAP) for (let k = last + 1; k <= x; k++) M[y * W + k] = 1; M[i] = 1; last = x; } } }
  const lab = new Int32Array(N), stack = new Int32Array(N), comps = [];
  let next = 1;
  for (let s = 0; s < N; s++) {
    if (!M[s] || lab[s]) continue;
    let sp = 0, x0 = W, y0 = H, x1 = 0, y1 = 0, n = 0, e = 0; stack[sp++] = s; lab[s] = next;
    while (sp) {
      const i = stack[--sp], x = i % W, y = (i / W) | 0; n++; e += E[i];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && M[i - 1] && !lab[i - 1]) { lab[i - 1] = next; stack[sp++] = i - 1; }
      if (x < W - 1 && M[i + 1] && !lab[i + 1]) { lab[i + 1] = next; stack[sp++] = i + 1; }
      if (y > 0 && M[i - W] && !lab[i - W]) { lab[i - W] = next; stack[sp++] = i - W; }
      if (y < H - 1 && M[i + W] && !lab[i + W]) { lab[i + W] = next; stack[sp++] = i + W; }
    }
    next++;
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (h >= 4 && h <= H * .09 && w >= 2.2 * h && n / (w * h) >= .35 && e / (w * h) >= .1) comps.push([x0, y0, w, h]);
  }
  comps.sort((a, b) => b[2] * b[3] - a[2] * a[3]);
  const text = comps.slice(0, 200).map(([x, y, w, h]) => [r3(x / W), r3(y / H), r3(w / W), r3(h / H)]);
  const heights = text.map(t => t[3]).sort((a, b) => a - b), textArea = text.reduce((a, t) => a + t[2] * t[3], 0);
  return { background: bg, backgroundShare: r3(bgShare), occupancy: r3(occ / (gw * gh)), content, text, textLines: text.length, textLineMedian: heights.length ? heights[Math.floor(heights.length / 2)] : null, textArea: r3(textArea) };
}

/** rostos (normalizados) via worker MediaPipe, com recortes para rostos pequenos */
async function detectFaces(pid, file, times, size) {
  const depth = require('./presenter-depth-service'), vision = require('./vision-models');
  const av = depth.presenterDepthService.availability();
  if (!av.face || !av.browser || !av.runtime.available) return { available: false, faces: times.map(() => null), note: 'Detector de rosto indisponível (presenter_depth status / install-models). Rostos NÃO foram verificados.' };
  const { out, dir } = await depth.presenterDepthService.runWorker({ projectId: pid, task: 'detect', tiles: true, browserPath: depth.browserPath(), ffmpegPath: ffmpeg(), runtimeDir: vision.runtimeDir(), models: { face: vision.modelPath('face') }, source: file, sourceSize: size, times, timeoutSeconds: 300 }, 'framing faces');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return { available: true, faces: out.faces.map(list => (list || []).filter(f => f.score >= .8 && f.w >= .015).map(f => ({ x: r3(f.x), y: r3(f.y), w: r3(f.w), h: r3(f.h), score: r3(f.score) }))), seconds: out.seconds };
}

/** folha anotada: rostos (vermelho), texto (ciano), caixa de conteúdo (amarelo), flags no rótulo */
async function annotatedSheet(samples, out, cols = 4) {
  const { createCanvas } = require('@napi-rs/canvas');
  const cw = 480, ok = samples.filter(s => s.rgb); if (!ok.length) return null;
  const ch = Math.round(cw * ok[0].h / ok[0].w), pad = 4, rows = Math.ceil(ok.length / cols);
  const cv = createCanvas(cols * cw + (cols + 1) * pad, rows * ch + (rows + 1) * pad), x = cv.getContext('2d');
  x.fillStyle = '#181818'; x.fillRect(0, 0, cv.width, cv.height);
  const tmp = createCanvas(ok[0].w, ok[0].h), tx = tmp.getContext('2d');
  for (const [i, s] of ok.entries()) {
    await breathe(); // cada quadro custa ~15 ms de conversão e desenho
    const img = tx.createImageData(s.w, s.h); for (let p = 0, q = 0; p < s.w * s.h; p++) { img.data[q++] = s.rgb[3 * p]; img.data[q++] = s.rgb[3 * p + 1]; img.data[q++] = s.rgb[3 * p + 2]; img.data[q++] = 255; }
    tx.putImageData(img, 0, 0);
    const ox = pad + (i % cols) * (cw + pad), oy = pad + Math.floor(i / cols) * (ch + pad);
    x.drawImage(tmp, ox, oy, cw, ch);
    const R = b => [ox + b[0] * cw, oy + b[1] * ch, b[2] * cw, b[3] * ch];
    x.lineWidth = 1; x.strokeStyle = 'rgba(80,220,255,.8)'; for (const b of (s.analysis?.text || []).slice(0, 60)) x.strokeRect(...R(b));
    if (s.analysis?.content) { x.lineWidth = 2; x.strokeStyle = 'rgba(255,210,60,.9)'; x.setLineDash([6, 4]); x.strokeRect(...R(s.analysis.content)); x.setLineDash([]); }
    x.lineWidth = 3; x.strokeStyle = '#ff3b3b'; for (const f of s.faces || []) x.strokeRect(...R([f.x, f.y, f.w, f.h]));
    x.lineWidth = 2; x.strokeStyle = '#ff9a2e'; x.setLineDash([5, 3]); for (const f of s.mapped || []) x.strokeRect(...R(f.box)); x.setLineDash([]);
    const label = `${s.label ?? s.t.toFixed(2) + ' s'} occ ${Math.round((s.analysis?.occupancy || 0) * 100)}%${s.flags?.length ? ' ' + s.flags.join(' ') : ''}`;
    x.font = '13px sans-serif'; const tw = x.measureText(label).width;
    x.fillStyle = s.flags?.length ? 'rgba(160,20,20,.85)' : 'rgba(0,0,0,.7)'; x.fillRect(ox + 3, oy + 3, tw + 8, 19);
    x.fillStyle = '#fff'; x.fillText(label, ox + 7, oy + 17);
  }
  fs.writeFileSync(out, await cv.encode('jpeg', 85));
  return out;
}

function dirOf(pid) { const d = path.join(projectDir(pid).analysis, 'direction', 'framing'); fs.mkdirSync(d, { recursive: true }); return d; }

class VisualFraming {
  /**
   * Enquadramento do RESULTADO: renderiza o trecho da timeline (mesmo compositor do export) ou usa a
   * observação/arquivo indicado e mede rostos, texto e ocupação em amostras.
   */
  async framing(pid, input = {}) {
    let file = input.file, start = 0, end = null, offset = 0;
    let staleRevision = null;
    if (input.observationId) {
      const o = require('../review/perceptual-review').perceptualReview.get(pid, input.observationId); file = o.video; offset = o.start; start = 0; end = o.end - o.start;
      // a projeção de rostos usa a timeline ATUAL; se ela mudou desde a observação, não mistura revisões
      const cur = require('../timeline/timeline-engine').timelineEngine.getTimeline(pid).revision;
      if (o.revision && o.revision !== cur) staleRevision = { observation: o.revision, timeline: cur };
    }
    else if (!file) {
      const { timelineEngine } = require('../timeline/timeline-engine');
      const tl = timelineEngine.getTimeline(pid);
      const s = Number(input.start ?? 0), e = Number(input.end ?? Math.min(tl.duration, s + 20));
      if (!(e > s) || s < 0 || e > tl.duration + .05 || e - s > 60) fail('INVALID_RANGE', 'Intervalo inválido (até 60 s por vez)');
      const { renderService } = require('../export/render-service');
      const job = await renderService.enqueueRenderJob(pid, { mode: 'preview', range: { start: s, end: e }, resolution: input.resolution || '720p', engine: 'canvas' }).completionPromise;
      if (!job || job.status !== 'completed' || !job.outputPath) fail('PREVIEW_FAILED', job?.error || 'Preview do trecho não concluiu');
      file = path.join(dirOf(pid), `${uid('frm')}.mp4`); fs.copyFileSync(job.outputPath, file); offset = s; end = e - s;
    }
    const info = await probe(file); end = end ?? info.duration ?? 0;
    const fps = Math.max(.5, Math.min(4, Number(input.sampleFps) || 2));
    const n = Math.max(2, Math.min(80, Math.floor((end - start) * fps)));
    const times = Array.from({ length: n }, (_, i) => r3(start + (i + .5) * (end - start) / n));
    const t0 = Date.now();
    const frames = await framesAt(file, times, { srcW: info.width, srcH: info.height });
    // ~35 ms por quadro: devolve a thread entre um e outro (o servidor serve a interface no mesmo processo)
    for (const f of frames) if (f.rgb) { f.analysis = analyzeRGB(f.rgb, f.w, f.h); await breathe(); }
    const faces = input.faces === false ? { available: false, faces: times.map(() => null), note: 'faces=false' } : await detectFaces(pid, file, times, { width: info.width, height: info.height });
    const th = { emptyOccupancy: Number(input.emptyOccupancy) || .1, tinyText: Number(input.tinyText) || .013, edge: .006 };
    const flags = [];
    // rostos MEDIDOS NA ORIGEM levados pela transformação real do clipe até o quadro: pega o rosto cortado que o
    // detector não reconhece mais (só queixo/testa visíveis). Só para o trecho da timeline atual.
    const mapped = input.file || staleRevision ? frames.map(() => []) : await this.mappedFaces(pid, frames.map(f => offset + f.t), input);
    frames.forEach((f, i) => {
      f.faces = faces.faces[i] || []; f.flags = []; f.label = `${(offset + f.t).toFixed(2)} s`;
      f.mapped = mapped[i] || [];
      const mc = f.mapped.find(m => (m.visible > .02 && m.visible < .9) || m.justOutside);
      if (mc) { f.flags.push('FACE_CUT'); flags.push({ code: 'FACE_CUT', kind: 'geometry', severity: 'warning', t: r3(offset + f.t), clipId: mc.clipId, detail: `Rosto medido na origem (${mc.mediaName} @${mc.sourceTime} s) ${mc.justOutside ? 'fica logo fora da borda (corpo em quadro, cabeça cortada)' : `aparece ${Math.round(mc.visible * 100)}% dentro do quadro`} pela transformação do clipe ${mc.clipId} (escala ${mc.scale}): cortado. Inclua o rosto inteiro ou tire-o do quadro (frameRegions).` }); }
      if (!mc) for (const fc of f.faces) if (fc.w >= .03 && (fc.x < th.edge || fc.y < th.edge || fc.x + fc.w > 1 - th.edge || fc.y + fc.h > 1 - th.edge)) { f.flags.push('FACE_CUT'); flags.push({ code: 'FACE_CUT', kind: 'heuristic', severity: 'warning', t: r3(offset + f.t), detail: `Rosto (${Math.round(fc.w * 100)}% da largura) toca a borda do quadro: provável corte. Caixa ${JSON.stringify([fc.x, fc.y, fc.w, fc.h])}. Inclua o rosto inteiro ou exclua-o (frameRegions).` }); break; }
      const a = f.analysis; if (!a) return;
      if (a.textLines >= 6 && a.textLineMedian !== null && a.textLineMedian < th.tinyText && a.textArea > .015) { f.flags.push('TEXT_TINY'); }
      if (a.occupancy < th.emptyOccupancy) f.flags.push('EMPTY');
    });
    // sequências: vazio sustentado, texto pequeno sustentado, rosto que some
    const runs = code => { const out = []; let s = null; frames.forEach((f, i) => { const on = f.flags.includes(code); if (on && s === null) s = i; if ((!on || i === frames.length - 1) && s !== null) { const e = on ? i : i - 1; out.push([s, e]); s = null; } }); return out; };
    const step = (end - start) / n;
    for (const [s, e] of runs('EMPTY')) { const secs = (e - s + 1) * step; if (secs >= 1) flags.push({ code: 'EMPTY_FRAME', kind: 'heuristic', severity: 'warning', t: r3(offset + frames[s].t), seconds: r3(secs), detail: `Ocupação ${Math.round(Math.min(...frames.slice(s, e + 1).map(f => f.analysis.occupancy)) * 100)}–${Math.round(Math.max(...frames.slice(s, e + 1).map(f => f.analysis.occupancy)) * 100)}% por ~${r3(secs)} s; conteúdo em ${JSON.stringify(frames[s].analysis.content)}. Respiro deliberado ou elementos pequenos demais?` }); }
    for (const [s, e] of runs('TEXT_TINY')) { const f = frames[s]; flags.push({ code: 'TEXT_TINY', kind: 'heuristic', severity: 'info', t: r3(offset + f.t), seconds: r3((e - s + 1) * step), detail: `${f.analysis.textLines} linhas de texto com altura mediana ${Math.round(f.analysis.textLineMedian * 1080)} px a 1080p (< ${Math.round(th.tinyText * 1080)}): interface/texto provavelmente ilegível em vídeo. Recorte a região e amplie, ou reescreva o ponto em tipografia própria.` }); }
    for (let i = 1; i < frames.length - 1; i++) if (!frames[i].faces.length && frames[i - 1].faces.some(f => f.w >= .05) && frames[i + 1].faces.some(f => f.w >= .05)) flags.push({ code: 'FACE_LOST', kind: 'heuristic', severity: 'info', t: r3(offset + frames[i].t), detail: 'Rosto visto antes e depois, mas não nesta amostra: corte/oclusão momentânea ou falha do detector. Confira na folha.' });
    { // FACE_CUT por amostra → um aviso por trecho contínuo (mesmo clipe)
      const merged = [];
      for (const f of flags.sort((a, b) => a.t - b.t)) {
        const last = merged.findLast?.(m => m.code === f.code) || [...merged].reverse().find(m => m.code === f.code);
        if (f.code === 'FACE_CUT' && last && last.clipId === f.clipId && f.t - (last.until ?? last.t) <= step * 1.6) { last.until = f.t; last.seconds = r3(f.t - last.t + step); continue; }
        merged.push(f);
      }
      flags.length = 0; flags.push(...merged);
    }
    const id = uid('framing'), sheetFile = await annotatedSheet(frames, path.join(dirOf(pid), `${id}.jpg`), Number(input.cols) || 4);
    const record = {
      id, at: new Date().toISOString(), source: input.observationId ? { observationId: input.observationId } : input.file ? { file } : { start: offset, end: r3(offset + end) },
      ...(staleRevision ? { mappedFacesSkipped: { reason: 'timeline changed since the observation; geometric face projection would use the wrong clips', ...staleRevision } } : {}),
      video: file, sampleFps: fps, thresholds: th,
      faceDetection: { available: faces.available, note: faces.note, seconds: faces.seconds },
      samples: frames.map(f => ({ t: r3(offset + f.t), occupancy: f.analysis?.occupancy ?? null, content: f.analysis?.content ?? null, textLines: f.analysis?.textLines ?? 0, textLineMedianPx1080: f.analysis?.textLineMedian ? Math.round(f.analysis.textLineMedian * 1080) : null, faces: f.faces, mappedFaces: f.mapped, flags: f.flags })),
      flags, sheet: sheetFile, cost: { ms: Date.now() - t0 }, notJudged: NOT_JUDGED,
      howToJudge: 'Olhe a folha anotada (vermelho = rosto detectado no resultado, laranja tracejado = rosto medido na origem e projetado pela transformação do clipe, ciano = linhas de texto, amarelo = conteúdo). As flags apontam onde olhar; o julgamento de composição é seu. Rosto não detectado ≠ sem rosto.'
    };
    atomicWriteJsonSync(path.join(dirOf(pid), `${id}.json`), record);
    return record;
  }

  /** Para cada instante da timeline: rostos da mídia de origem do vídeo visível, projetados no quadro (normalizados). */
  async mappedFaces(pid, times, input = {}) {
    const { timelineEngine } = require('../timeline/timeline-engine');
    const compositor = require('../../engine/compositor');
    const tl = timelineEngine.getTimeline(pid), W = tl.settings.width, H = tl.settings.height;
    const per = times.map(() => []), want = new Map();
    const layersAt = times.map(T => compositor.collectLayers(tl, T).filter(l => !l.tail));
    const opaque = new Map();
    for (const id of new Set(layersAt.flat().map(l => l.clip.compositionId).filter(Boolean))) opaque.set(id, await compositionOpaque(pid, id));
    // cobre o quadro inteiro NESTE instante: estado avaliado (keyframes incluídos), sem deslocamento, opaco
    const covers = o => {
      if (!(o.clip.compositionId ? opaque.get(o.clip.compositionId) : o.clip.type === 'graphic')) return false;
      const st = compositor.evalState(tl, o), sc = (st.scale ?? 1) * (st.sm ?? 1);
      return sc >= .999 && Math.abs((st.x || 0) + (st.dx || 0)) < 1 && Math.abs((st.y || 0) + (st.dy || 0)) < 1 && !st.rotation && !st.wipe && (st.alpha ?? 1) >= .99;
    };
    const plan = times.map((T, ti) => {
      const layers = layersAt[ti];
      // camadas em ordem de pintura (fundo → frente); um vídeo coberto por composição/gráfico de tela cheia não conta
      const out = [];
      layers.forEach((l, i) => {
        const c = l.clip; if (!c.mediaName || c.mediaKind !== 'video' || c.compositionId || c.subject) return;
        const above = layers.slice(i + 1).some(covers);
        if (above) return;
        const st = compositor.evalState(tl, l), src = compositor.sourceTime(c, l.localT), key = Math.round(src * 2) / 2;
        const list = want.get(c.mediaName) || new Set(); list.add(key); want.set(c.mediaName, list);
        out.push({ c, st, key });
      });
      return out;
    });
    const regionsBy = new Map();
    for (const [mediaName, set] of want) { try { const r = await this.regions(pid, { mediaName, times: [...set].slice(0, 60), sheet: false, faces: input.faces }); regionsBy.set(mediaName, r); } catch {} }
    plan.forEach((list, i) => {
      for (const { c, st, key } of list) {
        const R = regionsBy.get(c.mediaName); const smp = R?.samples.find(x => x.t === key); if (!smp?.faces) continue;
        const fit = c.transform?.fit || 'contain', k = fit === 'cover' ? Math.max(W / R.width, H / R.height) : fit === 'fill' ? null : Math.min(W / R.width, H / R.height);
        const bw = k ? R.width * k : W, bh = k ? R.height * k : H, sc = Math.max(.001, st.scale * st.sm), cx = W / 2 + st.x + st.dx, cy = H / 2 + st.y + st.dy;
        const tr = c.transform || {}, cl = +tr.cropLeft || 0, cr = +tr.cropRight || 0, ct = +tr.cropTop || 0, cb = +tr.cropBottom || 0;
        const mx = u => cx + (u / R.width - .5) * bw * sc, my = v => cy + (v / R.height - .5) * bh * sc;
        const vis = [Math.max(0, mx(cl * R.width)), Math.max(0, my(ct * R.height)), Math.min(W, mx((1 - cr) * R.width)), Math.min(H, my((1 - cb) * R.height))];
        for (const f of smp.faces.filter(f => (f[4] ?? 1) >= .8)) {
          const b = [mx(f[0]), my(f[1]), mx(f[0] + f[2]), my(f[1] + f[3])], area = (b[2] - b[0]) * (b[3] - b[1]);
          const ix = Math.max(0, Math.min(b[2], vis[2]) - Math.max(b[0], vis[0])), iy = Math.max(0, Math.min(b[3], vis[3]) - Math.max(b[1], vis[1]));
          if (Math.abs(st.rotation) > 1 || area <= 0) continue;
          // rosto logo fora da borda (≤ 0,8 altura de rosto) com sobreposição no outro eixo: corpo em quadro, cabeça cortada
          const fh = b[3] - b[1], fw = b[2] - b[0];
          const nearOut = ix * iy <= 0 && ((b[3] <= vis[1] && vis[1] - b[3] < .8 * fh) || (b[1] >= vis[3] && b[1] - vis[3] < .8 * fh) || (b[2] <= vis[0] && vis[0] - b[2] < .8 * fw) || (b[0] >= vis[2] && b[0] - vis[2] < .8 * fw)) && (Math.min(b[2], vis[2]) > Math.max(b[0], vis[0]) || Math.min(b[3], vis[3]) > Math.max(b[1], vis[1]));
          per[i].push({ clipId: c.id, mediaName: c.mediaName, sourceTime: key, scale: r3(sc), visible: r3(ix * iy / area), justOutside: nearOut || undefined, box: [b[0] / W, b[1] / H, (b[2] - b[0]) / W, (b[3] - b[1]) / H].map(r3) });
        }
      }
    });
    return per;
  }

  /**
   * Regiões de uma mídia de ORIGEM (antes de editar): rostos, linhas de texto e conteúdo em px da fonte,
   * em instantes amostrados. Cache por arquivo. Alimenta frameRegions/regionsAt (sync.regions) e a escolha
   * de punch-ins por medição, não por estimativa.
   */
  async regions(pid, input = {}) {
    const { mediaService } = require('../media/media-service');
    const mediaName = String(input.mediaName || ''); if (!mediaName) fail('MEDIA_REQUIRED', 'mediaName obrigatório');
    const file = mediaService.resolveMediaFile(pid, mediaName); if (!file || !fs.existsSync(file)) fail('MEDIA_NOT_FOUND', `Mídia não encontrada: ${mediaName}`);
    const info = await probe(file), st = fs.statSync(file);
    let times = Array.isArray(input.times) ? input.times.map(Number).filter(Number.isFinite) : null;
    if (!times) { const s = Number(input.start ?? 0), e = Number(input.end ?? Math.min(info.duration || 0, s + 30)), every = Math.max(.5, Number(input.every) || 2); times = []; for (let t = s; t <= e + 1e-6 && times.length < 60; t += every) times.push(r3(t)); }
    times = [...new Set(times.map(r3))].slice(0, 60);
    const key = crypto.createHash('sha1').update(`${mediaName}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16), cacheFile = path.join(dirOf(pid), `regions-${key}.json`);
    const cache = readJson(cacheFile, { mediaName, width: info.width, height: info.height, samples: [] });
    const have = new Set(cache.samples.map(s => s.t)), need = times.filter(t => !have.has(t));
    const t0 = Date.now(); let faceNote;
    if (need.length) {
      const frames = await framesAt(file, need, { srcW: info.width, srcH: info.height });
      const faces = input.faces === false ? { available: false, faces: need.map(() => null) } : await detectFaces(pid, file, need, { width: info.width, height: info.height });
      faceNote = faces.note;
      for (const [i, f] of frames.entries()) {
        const a = f.rgb ? analyzeRGB(f.rgb, f.w, f.h) : null, W = info.width, H = info.height, px = b => [Math.round(b[0] * W), Math.round(b[1] * H), Math.round(b[2] * W), Math.round(b[3] * H)];
        cache.samples.push({ t: f.t, faces: faces.faces[i] === null ? null : (faces.faces[i] || []).map(fc => [...px([fc.x, fc.y, fc.w, fc.h]), fc.score]), text: a ? a.text.slice(0, 80).map(b => [...px(b), Math.round(b[3] * H)]) : [], content: a?.content ? px(a.content) : null, occupancy: a?.occupancy ?? null });
        await breathe();
      }
      cache.samples.sort((a, b) => a.t - b.t); atomicWriteJsonSync(cacheFile, cache);
    }
    const samples = cache.samples.filter(s => times.includes(s.t));
    let sheet = null;
    if (input.sheet !== false) {
      const frames = await framesAt(file, samples.map(s => s.t), { srcW: info.width, srcH: info.height });
      frames.forEach((f, i) => { const s = samples[i], W = info.width, H = info.height; f.faces = (s.faces || []).map(b => ({ x: b[0] / W, y: b[1] / H, w: b[2] / W, h: b[3] / H })); f.analysis = { text: s.text.map(b => [b[0] / W, b[1] / H, b[2] / W, b[3] / H]), content: s.content && [s.content[0] / W, s.content[1] / H, s.content[2] / W, s.content[3] / H], occupancy: s.occupancy }; f.flags = []; });
      sheet = await annotatedSheet(frames, path.join(dirOf(pid), `regions-${key}-${uid('s')}.jpg`), Number(input.cols) || 4);
    }
    return {
      mediaName, width: info.width, height: info.height, units: 'px da fonte; faces [x,y,w,h,score] (null = detector indisponível), text [x,y,w,h,lineHeight], content [x,y,w,h]',
      samples, sheet, cost: { ms: Date.now() - t0, analyzed: need.length, cached: times.length - need.length }, faceNote,
      usage: 'Na composição: sync: { ..., regions: [{ mediaName, times }] } → regionsAt(mediaName, tempoDaFonte); frameRegions(R, { keep, avoid: R.faces.map(f => f.slice(0,4)) }).'
    };
  }
  get(pid, id) { const r = readJson(path.join(dirOf(pid), `${String(id).replace(/[^\w-]/g, '')}.json`), null); if (!r) fail('FRAMING_NOT_FOUND', 'Análise de enquadramento não encontrada'); return r; }
}
module.exports = { visualFraming: new VisualFraming(), analyzeRGB, detectFacesInMedia: detectFaces, NOT_JUDGED };
