'use strict';
/**
 * Observação temporal de trechos renderizados (loop criativo: criar → renderizar → OBSERVAR → criticar).
 *
 * Quadros estáticos não provam fluidez, timing, legibilidade em transições nem sincronia. Aqui o
 * trecho é renderizado pelo MESMO compositor do preview/export (renderService, intervalo) e lido
 * quadro a quadro:
 *   - medições (técnicas, reprodutíveis): energia de movimento por quadro, cortes detectados, flashes,
 *     quadros pretos/estourados, trechos parados, picos de movimento fora de cortes, palavras cortadas
 *     por bordas de clipe, cortes visuais e sua posição em relação às palavras;
 *   - sinais heurísticos (limiares declarados, não notas): "movimento abrupto", "corte no meio de uma
 *     palavra", "trecho longo sem mudança" — sempre com o valor medido;
 *   - material para o julgamento do agente: tiras temporais (sequências de quadros em ordem, alta
 *     cadência) e o próprio MP4 do trecho, para clientes que conseguem assistir a vídeo.
 * Nada aqui atribui nota estética. `notJudged` lista o que continua dependendo de olhar/ouvir.
 */
const fs = require('node:fs');
const path = require('node:path');
// FFmpeg fora da thread principal: a observação decodifica o trecho e extrai dezenas de quadros, e as ferramentas
// do agente rodam no processo que serve a interface (com spawnSync ela parava o tempo todo)
const { runTool } = require('../lib/off-thread-spawn');
const breathe = () => new Promise(r => setImmediate(r));
/** fn em cada item, n de cada vez (cada quadro é um processo do FFmpeg, ~1 s no Windows); resultados na ordem */
async function inBatches(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(...await Promise.all(items.slice(i, i + n).map((x, k) => fn(x, i + k))));
  return out;
}
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { timelineEngine } = require('../timeline/timeline-engine');
const { projectDir, readJson, fail } = require('../creative/creative-engine');

const r3 = v => Math.round(v * 1000) / 1000;
const ffmpeg = () => require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
const AW = 160, AH = 90; // grade de análise (luma), suficiente para movimento/cortes
const NOT_JUDGED = ['qualidade estética', 'clareza da mensagem', 'adequação ao tom', 'legibilidade real de texto em movimento (sem OCR)', 'qualidade perceptiva do áudio (exige escuta)', 'naturalidade do ritmo'];

function obsDir(pid) { const d = path.join(projectDir(pid).analysis, 'direction', 'observations'); fs.mkdirSync(d, { recursive: true }); return d; }
async function run(args) {
  const r = await runTool(ffmpeg(), ['-hide_banner', '-loglevel', 'error', ...args]);
  if (r.status !== 0) fail('FFMPEG_FAILED', String(r.stderr || '').slice(0, 400));
  return r.stdout;
}
async function probeDuration(file) {
  const r = await runTool(ffmpeg(), ['-hide_banner', '-i', file]);
  const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(String(r.stderr));
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : null;
}

/** Luma 160×90 por quadro na cadência pedida → métricas de movimento. */
async function motionOf(file, fps, offset = 0) {
  // RGB reduzido: jump cuts entre tomadas parecidas mudam cor/posição mais que a luma média
  const buf = await run(['-i', file, '-vf', `fps=${fps},scale=${AW}:${AH}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
  const px = AW * AH, n = Math.floor(buf.length / (px * 3)), frames = [];
  let prev = null;
  for (let i = 0; i < n; i++) {
    if (i % 50 === 49) await breathe();
    const f = buf.subarray(i * px * 3, (i + 1) * px * 3);
    let sum = 0, lo = 0, hi = 0, diff = 0;
    for (let k = 0; k < px; k++) {
      const r = f[3 * k], g = f[3 * k + 1], b = f[3 * k + 2], y = .299 * r + .587 * g + .114 * b;
      sum += y; if (y < 16) lo++; if (y > 240) hi++;
      if (prev) diff += (Math.abs(r - prev[3 * k]) + Math.abs(g - prev[3 * k + 1]) + Math.abs(b - prev[3 * k + 2])) / 3;
    }
    frames.push({ t: r3(offset + i / fps), luma: +(sum / px).toFixed(2), black: lo / px, white: hi / px, motion: prev ? +(diff / px).toFixed(3) : 0 });
    prev = f;
  }
  return frames;
}
const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };

function analyzeMotion(frames, fps) {
  const m = frames.map(f => f.motion), cuts = [], flashes = [], spikes = [], still = [], blackRuns = [];
  for (let i = 1; i < frames.length; i++) {
    const local = median(m.slice(Math.max(1, i - Math.round(fps)), i).concat(m.slice(i + 1, i + 1 + Math.round(fps))));
    const f = frames[i];
    // corte: mudança grande e isolada (não sustentada nos quadros vizinhos)
    // limiares declarados (heurísticos): corte = salto ≥ 10 e ≥ 2,2× o entorno de ±1 s; pico = ≥ 4 e ≥ 3× sem ser corte
    if (f.motion >= 10 && f.motion >= 2.2 * Math.max(1.5, local)) cuts.push({ t: f.t, motion: f.motion, local: +local.toFixed(2) });
    else if (f.motion >= 4 && f.motion >= 3 * Math.max(1, local)) spikes.push({ t: f.t, motion: f.motion, local: +local.toFixed(2) });
    // flash: luma sobe/desce muito e volta em até ~0,25 s
    const back = frames[Math.min(frames.length - 1, i + Math.max(1, Math.round(fps / 4)))];
    if (Math.abs(f.luma - frames[i - 1].luma) > 45 && Math.abs(back.luma - frames[i - 1].luma) < 15) flashes.push({ t: f.t, from: frames[i - 1].luma, peak: f.luma });
  }
  let runStart = null;
  for (let i = 1; i <= frames.length; i++) {
    const quiet = i < frames.length && frames[i].motion < .25;
    if (quiet && runStart === null) runStart = i;
    if (!quiet && runStart !== null) { const dur = (i - runStart) / fps; if (dur >= 2) still.push({ start: frames[runStart].t, end: r3(frames[runStart].t + dur), seconds: r3(dur) }); runStart = null; }
  }
  runStart = null;
  for (let i = 0; i <= frames.length; i++) {
    const dark = i < frames.length && frames[i].black > .97;
    if (dark && runStart === null) runStart = i;
    if (!dark && runStart !== null) { const dur = (i - runStart) / fps; if (dur >= .2) blackRuns.push({ start: frames[runStart].t, seconds: r3(dur) }); runStart = null; }
  }
  return { cuts, flashes, spikes, still, blackRuns, motionMean: +(m.reduce((a, b) => a + b, 0) / Math.max(1, m.length)).toFixed(3), motionP90: +pct(m, .9).toFixed(3) };
}

/**
 * Movimentos contínuos (fora de cortes): início, pico, fim e perfil de velocidade. Serve para olhar o
 * COMEÇO e o FIM de cada movimento (onde mora a qualidade do easing), não só quadros soltos.
 */
function movementSegments(frames, fps, cuts) {
  const cutSet = new Set(cuts.map(c => c.t));
  const raw = frames.map(f => cutSet.has(f.t) ? 0 : f.motion), sm = raw.map((_, i) => (raw[Math.max(0, i - 1)] + raw[i] + raw[Math.min(raw.length - 1, i + 1)]) / 3);
  const thr = .45, out = []; let s = null, gap = 0;
  for (let i = 0; i <= sm.length; i++) {
    const on = i < sm.length && sm[i] >= thr;
    if (on) { if (s === null) s = i; gap = 0; continue; }
    if (s !== null && i < sm.length && ++gap <= Math.round(fps * .15)) continue;
    if (s !== null) { const e = i - gap - (i < sm.length ? 0 : 1); if ((e - s + 1) / fps >= .25) out.push([s, Math.max(s, e)]); s = null; gap = 0; }
  }
  return out.slice(0, 24).map(([a, b]) => {
    const seg = sm.slice(a, b + 1), peak = Math.max(...seg), pi = a + seg.indexOf(peak);
    // razões de início/fim no movimento BRUTO dos quadros realmente ativos: a suavização acrescenta um quadro
    // de cauda depois de uma parada brusca e mascararia a parada (fim ≈ 1/3 do pico mesmo parando seco)
    let ra = a, rb = b; while (ra < rb && raw[ra] < thr) ra++; while (rb > ra && raw[rb] < thr) rb--;
    const rawPeak = Math.max(1e-9, ...raw.slice(ra, rb + 1));
    return { start: frames[a].t, end: frames[b].t, seconds: r3((b - a + 1) / fps), peak: +peak.toFixed(2), peakAt: frames[pi].t, startRatio: +(raw[ra] / rawPeak).toFixed(2), endRatio: +(raw[rb] / rawPeak).toFixed(2), peakPosition: +((pi - a) / Math.max(1, b - a)).toFixed(2) };
  });
}

/** Bordas de clipes com fala vs palavras (técnico: a palavra cruza a borda do próprio clipe). */
function speechChecks(pid, start, end) {
  const tl = timelineEngine.getTimeline(pid); tl.projectId = pid;
  const words = require('./review-evidence').reviewEvidence.editedWords(tl).filter(w => w.end > start && w.start < end);
  // Palavras cruzando a borda de entrada/saída de um clipe com fala. As palavras editadas usam o ponto
  // médio, então a palavra cortada some delas: consulta a transcrição da origem com folga nas bordas.
  const mi = require('../vision/media-intelligence-service').mediaIntelligenceService, compositor = require('../../engine/compositor');
  const tracks = new Map(tl.tracks.map(t => [t.id, t])), clipped = [];
  for (const c of tl.clips) {
    const tr = tracks.get(c.trackId);
    if (!c.mediaName || c.mediaKind === 'image' || c.type === 'graphic' || c.linkedAudioId || c.audio?.muted || !tr || tr.muted) continue;
    if (!(tr.type === 'audio' || tr.id === 'v1' || c.linkedTo)) continue;
    const a = c.start, b = c.start + c.duration;
    if (b < start || a > end) continue;
    const srcIn = c.inPoint || 0, srcOut = srcIn + compositor.sourceSpan(c);
    let near = []; try { near = mi.wordsInRange(pid, c.mediaName, srcIn - 3, srcOut + 3); } catch {}
    for (const w of near) {
      if (w.start < srcIn - .02 && w.end > srcIn + .02 && a >= start - .01) clipped.push({ t: r3(a), word: String(w.word).trim(), clipId: c.id, edge: 'in', cutInsideBy: r3(srcIn - w.start) });
      if (w.start < srcOut - .02 && w.end > srcOut + .02 && b <= end + .01) clipped.push({ t: r3(b), word: String(w.word).trim(), clipId: c.id, edge: 'out', cutInsideBy: r3(w.end - srcOut) });
    }
  }
  // fala AUDÍVEL fora da base: vídeo em outra faixa, com som, cuja mídia tem fala no trecho. A exportação
  // toca esse som, mas a edição pelo texto e as medições de fala só leem v1/áudio (B-roll é mudo por padrão).
  const offBase = [];
  for (const c of tl.clips) {
    const tr = tracks.get(c.trackId);
    if (!tr || tr.type !== 'video' || tr.id === 'v1' || tr.muted || c.linkedTo || c.linkedAudioId || !c.mediaName || c.mediaKind === 'image' || c.type === 'graphic' || c.audio?.muted || (c.audio?.volume ?? 1) <= 0.01) continue;
    if (c.start + c.duration < start || c.start > end) continue;
    const srcIn = c.inPoint || 0, srcOut = srcIn + compositor.sourceSpan(c);
    let n = 0; try { n = mi.wordsInRange(pid, c.mediaName, srcIn, srcOut).length; } catch {}
    if (n) offBase.push({ t: r3(Math.max(start, c.start)), clipId: c.id, trackId: c.trackId, words: n });
  }
  // pausas internas longas (respiro x ar morto: medição, o agente decide)
  const gaps = [];
  const sorted = [...words].sort((x, y) => x.start - y.start);
  for (let i = 1; i < sorted.length; i++) { const g = sorted[i].start - sorted[i - 1].end; if (g > 1.2) gaps.push({ start: sorted[i - 1].end, end: sorted[i].start, seconds: r3(g) }); }
  // a transcrição não é a verdade sobre o som: lacuna com voz medida = fala que a transcrição perdeu
  try {
    const q = require('../speech/text-editing-service').textEditingService.acousticQuiet(tl, pid);
    for (const g of gaps) {
      let loud = 0, known = 0;
      for (let t = g.start + 0.05; t < g.end - 0.05; t += 0.1) { const v = q.anyAt(t); if (v === null) continue; known++; if (v === false) loud++; }
      if (known >= 5 && loud / known >= 0.4) { g.untranscribedSpeech = true; g.soundShare = r3(loud / known); }
    }
  } catch {}
  return { words, clipped, gaps, offBase };
}

/** Extrai quadros (JPEG) de um trecho para uma pasta temporária. */
async function extract(file, outDir, tag, { ss = 0, t, fps, width }) {
  fs.mkdirSync(outDir, { recursive: true });
  await run(['-y', '-ss', String(ss), ...(t ? ['-t', String(t)] : []), '-i', file, '-vf', `${fps ? `fps=${fps},` : ''}scale=${width}:-2`, ...(fps ? [] : ['-frames:v', '1']), '-q:v', '3', path.join(outDir, `${tag}-%04d.jpg`)]);
  return fs.readdirSync(outDir).filter(f => f.startsWith(`${tag}-`)).sort().map(f => path.join(outDir, f));
}
/** Monta uma folha com rótulos de tempo (canvas em CPU; sem depender de fontconfig do FFmpeg). */
async function sheet(cells, cols, out) {
  const { loadImage, createCanvas } = require('@napi-rs/canvas');
  const imgs = await Promise.all(cells.map(c => loadImage(fs.readFileSync(c.file))));
  const w = imgs[0].width, h = imgs[0].height, pad = 4, rows = Math.ceil(imgs.length / cols);
  const cv = createCanvas(cols * w + (cols + 1) * pad, rows * h + (rows + 1) * pad), x = cv.getContext('2d');
  x.fillStyle = '#181818'; x.fillRect(0, 0, cv.width, cv.height);
  x.font = `${Math.max(11, Math.round(h / 12))}px sans-serif`; x.textBaseline = 'top';
  imgs.forEach((img, i) => {
    const cx = pad + (i % cols) * (w + pad), cy = pad + Math.floor(i / cols) * (h + pad);
    x.drawImage(img, cx, cy);
    const label = cells[i].label, tw = x.measureText(label).width;
    x.fillStyle = 'rgba(0,0,0,.7)'; x.fillRect(cx + 3, cy + 3, tw + 8, Math.round(h / 12) + 6);
    x.fillStyle = '#fff'; x.fillText(label, cx + 7, cy + 6);
  });
  fs.writeFileSync(out, await cv.encode('jpeg', 85));
  return out;
}
/** Folhas de sequência: quadros consecutivos em ordem temporal (não amostras soltas). */
async function strips(file, outDir, base, { fps, cols = 6, rows = 3, width = 1280, offset = 0, duration }) {
  const perSheet = cols * rows, tmp = path.join(outDir, `${base}-frames`);
  const cellW = Math.floor((width - (cols + 1) * 4) / cols);
  try {
    const frames = await extract(file, tmp, 'f', { fps, width: cellW, t: duration });
    const out = [];
    for (let s = 0; s < Math.min(6, Math.ceil(frames.length / perSheet)); s++) {
      const part = frames.slice(s * perSheet, (s + 1) * perSheet);
      const cells = part.map((f, i) => ({ file: f, label: `${(offset + (s * perSheet + i) / fps).toFixed(2)} s` }));
      const outFile = path.join(outDir, `${base}-strip${s}.jpg`);
      await sheet(cells, cols, outFile);
      out.push({ file: outFile, start: r3(offset + s * perSheet / fps), end: r3(offset + (s * perSheet + part.length) / fps), fps });
    }
    return out;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/**
 * Evidência sonora do trecho renderizado: loudness integrado/pico, curva RMS a 10 Hz, silêncios,
 * saltos bruscos de nível em pontos de edição (corte sonoro seco) e um WAV curto para clientes que
 * escutam. Medições, não julgamento da mixagem.
 */
async function audioEvidence(file, outDir, id, offset, edits) {
  const { audioOf } = require('../direction/reference-blueprint');
  const dur = (await probeDuration(file)) || 0;
  const a = await audioOf(file, 0, Math.max(0.5, dur));
  if (!a) return { present: false, note: 'O trecho renderizado não tem áudio.' };
  const flags = [], curve = a.curve || [];
  const at = t => curve[Math.max(0, Math.min(curve.length - 1, Math.round((t - offset) * 10)))];
  if (a.truePeak !== null && a.truePeak > -0.5) flags.push({ code: 'AUDIO_CLIPPING', kind: 'technical', severity: 'warning', t: offset, detail: `Pico verdadeiro ${a.truePeak} dBTP (> −0,5).` });
  for (const s of a.silences || []) if (s.seconds >= 1.2) flags.push({ code: 'AUDIO_SILENCE', kind: 'heuristic', severity: 'info', t: r3(offset + (s.start || 0)), detail: `${s.seconds} s abaixo de −45 dBFS. Silêncio intencional ou buraco na mixagem?` });
  if (edits) {
    const { tl, start, end } = edits, tracks = new Map(tl.tracks.map(t => [t.id, t])), pts = new Set();
    for (const c of tl.clips) { const tr = tracks.get(c.trackId); if (!tr || tr.muted || c.audio?.muted || (c.type === 'graphic' || c.type === 'motion') || (tr.type !== 'audio' && !c.mediaName)) continue; for (const e of [c.start, c.start + c.duration]) if (e > start + 0.15 && e < end - 0.15) pts.add(r3(e)); }
    for (const e of pts) { const before = at(e - 0.15), after = at(e + 0.1); if (before === undefined || after === undefined) continue; const jump = after - before; if (Math.abs(jump) >= 15 && Math.max(before, after) > -38) flags.push({ code: 'AUDIO_ABRUPT_EDGE', kind: 'heuristic', severity: 'warning', t: e, detail: `Nível muda ${jump > 0 ? '+' : ''}${jump.toFixed(1)} dB em ~0,25 s na borda de clipe em ${e} s (corte sonoro seco?). Fade/J-L ou intencional?` }); }
  }
  let wav = null;
  try { wav = path.join(outDir, `${id}.wav`); await run(['-y', '-i', file, '-vn', '-ac', '1', '-ar', '22050', wav]); } catch { wav = null; }
  return { present: true, lufs: a.lufs, truePeak: a.truePeak, lra: a.lra, silenceShare: a.silenceShare, onsetsPerMinute: a.onsetsPerMinute, dynamicsDb: a.dynamicsP90minusP10, curve10Hz: curve.length <= 600 ? curve : undefined, silences: a.silences, wav, flags, notJudged: ['inteligibilidade da voz', 'equilíbrio voz/música', 'adequação da música', 'função dos efeitos sonoros'] };
}

class PerceptualReview {
  /** Renderiza (ou reutiliza) o trecho e mede. source: timeline (padrão) | file (mp4 já existente, ex.: take). */
  async observe(pid, input = {}) {
    const tl = timelineEngine.getTimeline(pid);
    const start = Number(input.start ?? 0), end = Number(input.end ?? Math.min(tl.duration, start + 20));
    if (!input.file && (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > tl.duration + .05)) fail('INVALID_RANGE', 'Intervalo fora da timeline');
    if (end - start > 60) fail('INVALID_RANGE', 'Observe até 60 s por vez (para vídeos longos, observe os trechos alterados)');
    const fps = Math.max(4, Math.min(30, Number(input.analysisFps) || 12));
    const stripFps = Math.max(1, Math.min(12, Number(input.stripFps) || 6));
    const t0 = Date.now();
    let video = input.file, job = null;
    if (!video) {
      const { renderService } = require('../export/render-service');
      const q = renderService.enqueueRenderJob(pid, { mode: 'preview', range: { start, end }, resolution: input.resolution || '720p', engine: 'canvas' });
      job = await q.completionPromise;
      if (!job || job.status !== 'completed' || !job.outputPath) fail('PREVIEW_FAILED', job?.error || 'Preview do trecho não concluiu');
      video = job.outputPath;
    }
    const id = uid('obs'), dir = obsDir(pid);
    // cópia durável: previews da fila podem ser sobrescritos; a observação precisa ser comparável depois
    const keep = path.join(dir, `${id}.mp4`); fs.copyFileSync(video, keep);
    const renderMs = Date.now() - t0;
    const frames = await motionOf(keep, fps, input.file ? 0 : start);
    const motion = analyzeMotion(frames, fps);
    const speech = input.file ? null : speechChecks(pid, start, end);
    const sheets = await strips(keep, dir, id, { fps: stripFps, offset: input.file ? 0 : start, duration: (await probeDuration(keep)) || (end - start), cols: input.cols || 6, rows: input.rows || 3 });
    const flags = [];
    for (const c of motion.cuts) { const w = speech?.words.find(w => c.t > w.start + .04 && c.t < w.end - .04); if (w) flags.push({ code: 'VISUAL_CUT_INSIDE_WORD', kind: 'heuristic', severity: 'info', t: c.t, detail: `Mudança de quadro durante "${w.text}" (${w.start}–${w.end}). Pode ser J/L intencional.` }); }
    for (const s of motion.spikes) flags.push({ code: 'ABRUPT_MOTION', kind: 'heuristic', severity: 'warning', t: s.t, detail: `Pico de movimento ${s.motion} vs ${s.local} ao redor, sem corte. Verifique na tira se o salto é intencional.` });
    for (const f of motion.flashes) flags.push({ code: 'LUMA_FLASH', kind: 'technical', severity: 'info', t: f.t, detail: `Luma ${f.from}→${f.peak} e volta em ≤0,25 s (flash). Intencional?` });
    for (const b of motion.blackRuns) flags.push({ code: 'BLACK_FRAMES', kind: 'technical', severity: 'warning', t: b.start, detail: `${b.seconds} s de quadro quase preto.` });
    for (const s of motion.still) flags.push({ code: 'STILL_STRETCH', kind: 'heuristic', severity: 'info', t: s.start, detail: `${s.seconds} s sem mudança visível. Pode ser respiro intencional (ex.: só o apresentador).` });
    for (const c of speech?.clipped || []) flags.push({ code: 'WORD_CLIPPED', kind: 'technical', severity: 'error', t: c.t, detail: `"${c.word}" cortada na ${c.edge === 'in' ? 'entrada' : 'saída'} de ${c.clipId} (${c.cutInsideBy} s dentro da palavra).` });
    // tempo de leitura medido no render de cada composição do trecho (texto que some antes de dar para ler)
    if (!input.file) {
      const { creativeEngine } = require('../creative/creative-engine');
      for (const cid of new Set(tl.clips.filter(c => c.compositionId && c.start < end && c.start + c.duration > start).map(c => c.compositionId))) {
        let rd = null; try { rd = creativeEngine.renderReadability(pid, cid); } catch {}
        for (const i of rd?.items || []) if (i.end > start && i.start < end) flags.push({ code: 'TEXT_TOO_FAST', kind: 'technical', severity: i.visible < i.required * 0.6 ? 'warning' : 'info', t: i.start, detail: `"${i.text.slice(0, 50)}" legível por ${i.visible} s; leitura pede ~${i.required} s${i.spoken ? ' (repete a fala)' : ''}. Use hold()/readTime() do kit.` });
      }
    }
    const movements = movementSegments(frames, fps, motion.cuts);
    for (const mv of movements) if (mv.seconds >= .4 && mv.endRatio > .7) flags.push({ code: 'MOTION_HARD_STOP', kind: 'heuristic', severity: 'info', t: mv.end, detail: `Movimento ${mv.start}–${mv.end} s termina a ${Math.round(mv.endRatio * 100)}% da velocidade de pico (sem desaceleração visível na amostra). Intencional (corte no movimento) ou falta ease-out? Veja a folha de movimentos.` });
    let movementSheet = null;
    if (movements.length && input.movementSheet !== false) {
      const tmp = path.join(dir, `${id}-mv`), cells = [];
      try {
        const plan = movements.slice(0, 6).flatMap(mv => [['início', mv.start - .1], ['25%', mv.start + (mv.end - mv.start) * .25], ['meio', (mv.start + mv.end) / 2], ['75%', mv.start + (mv.end - mv.start) * .75], ['fim', mv.end + .1]]);
        const got = await inBatches(plan, 4, async ([lab, tt], k) => {
          const rel = Math.max(0, tt - (input.file ? 0 : start)), [f] = await extract(keep, tmp, `m${k}`, { ss: rel.toFixed(3), width: 320 });
          return f ? { file: f, label: `${lab} ${tt.toFixed(2)} s` } : null;
        });
        cells.push(...got.filter(Boolean));
        if (cells.length) movementSheet = await sheet(cells, 5, path.join(dir, `${id}-movements.jpg`));
      } catch {} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
    // áudio do MESMO render: o que o espectador ouve (medições; julgar a mixagem continua exigindo escuta)
    let audio = null;
    if (input.audio !== false) { try { audio = await audioEvidence(keep, dir, id, input.file ? 0 : start, input.file ? null : { tl, start, end }); } catch (e) { audio = { error: String(e.message || e).slice(0, 200) }; } }
    for (const f of audio?.flags || []) flags.push(f);
    for (const o of speech?.offBase || []) flags.push({ code: 'SPEECH_OFF_BASE', kind: 'technical', severity: 'warning', t: o.t, detail: `${o.clipId} (${o.trackId}) toca ${o.words} palavra(s) de fala, mas a fala editável só lê v1/áudio: edição pelo texto, cortes por citação e estas medições não a veem. Fala na v1; camadas visuais acima ou numa faixa de fundo (addTrack fica abaixo).` });
    for (const g of speech?.gaps || []) flags.push(g.untranscribedSpeech
      ? { code: 'UNTRANSCRIBED_SPEECH', kind: 'measure', severity: 'info', t: g.start, detail: `${g.seconds} s entre ${g.start} e ${g.end} sem palavras transcritas, mas com voz medida em ${Math.round(g.soundShare * 100)}% do trecho: provável fala que a transcrição perdeu. Ouça o WAV antes de tratar como pausa.` }
      : { code: 'LONG_SPEECH_GAP', kind: 'heuristic', severity: 'info', t: g.start, detail: `${g.seconds} s sem fala entre ${g.start} e ${g.end}.` });
    const record = {
      id, at: new Date().toISOString(), start: input.file ? 0 : start, end: input.file ? ((await probeDuration(keep)) || 0) : end,
      revision: input.file ? null : tl.revision, label: input.label ? String(input.label).slice(0, 200) : undefined,
      video: keep, jobId: job?.id || null, analysisFps: fps,
      measurements: { frames: frames.length, cuts: motion.cuts, motionMean: motion.motionMean, motionP90: motion.motionP90, flashes: motion.flashes, stillStretches: motion.still, blackRuns: motion.blackRuns, cutsPerMinute: +(motion.cuts.length / Math.max(1e-6, (end - start) / 60)).toFixed(2), words: speech?.words.length ?? null, speechGaps: speech?.gaps || null },
      motionCurve: frames.map(f => [f.t, f.motion]),
      audio: audio ? { ...audio, flags: undefined } : null,
      flags, strips: sheets.map(s => ({ ...s, file: s.file })), movements, movementSheet,
      cost: { renderAndCopyMs: renderMs, analysisMs: Date.now() - t0 - renderMs },
      notJudged: NOT_JUDGED,
      howToJudge: 'Leia as tiras em ordem (quadro a quadro, com o tempo no canto). Compare com a intenção do beat e com os critérios de revisão do plano. Registre a observação com creative_direction action=observe; não invente nota.'
    };
    atomicWriteJsonSync(path.join(dir, `${id}.json`), record);
    return record;
  }
  /**
   * Pacote de evidência para o julgamento do MODELO sobre um trecho: o render real (MP4 + WAV), tiras
   * temporais, folha de movimentos, medições de imagem e som, e o contexto editorial do trecho (fala,
   * intenções dos beats, decisões da produção, preferências, legendas, proteções). Diz o que esta
   * evidência prova e o que não prova para o cliente declarado (clientCan {video, audio}).
   */
  async packet(pid, input = {}) {
    const o = input.observationId ? this.get(pid, input.observationId) : await this.observe(pid, input);
    const tl = timelineEngine.getTimeline(pid), s = o.start, e = o.end;
    let words = []; try { words = require('../direction/creative-direction').sentences(require('./review-evidence').reviewEvidence.editedWords(Object.assign(tl, { projectId: pid })).filter(w => w.end > s && w.start < e).sort((a, b) => a.start - b.start)); } catch {}
    let beats = []; try { beats = require('../direction/creative-direction').creativeDirection.plan(pid).beats.filter(b => b.end > s && b.start < e).map(b => ({ id: b.id, start: b.start, end: b.end, intents: b.intents, treatment: b.treatment, reviewCriteria: b.reviewCriteria, status: b.status })); } catch {}
    let decisions = []; try { const run = require('../production/autonomous-production').autonomousProduction.active(pid); decisions = (run?.decisions || []).filter(d => !['superseded', 'dropped'].includes(d.execution) && ((d.range && d.range.end > s && d.range.start < e) || beats.some(b => b.id === d.beatId))).map(d => ({ id: d.id, narrativeGoal: d.narrativeGoal, visualIntent: d.visualIntent, approach: d.technique?.approach, expectedResult: d.expectedResult, speechRelation: d.speechRelation })); } catch {}
    let prefs = null; try { prefs = require('../direction/editorial-preferences').editorialPreferences.digest(pid); } catch {}
    const captions = tl.clips.filter(c => (c.type === 'caption' || c.type === 'captions') && c.start < e && c.start + c.duration > s).length;
    const can = { video: input.clientCan?.video === true, audio: input.clientCan?.audio === true };
    const proves = ['ordem e conteúdo dos quadros nos instantes das tiras', 'medições de movimento, cortes, flashes, pretos e paradas', 'loudness, picos, silêncios e saltos de nível em bordas de clipe', 'palavras cortadas por bordas de clipe'];
    const doesNot = [];
    if (!can.video) doesNot.push('naturalidade do movimento e timing de animação (tiras estáticas + curva de movimento são indício, não prova; assista ao MP4 se puder)');
    if (!can.audio) doesNot.push('inteligibilidade da voz, equilíbrio voz/música e função dos efeitos (a curva de nível não substitui escuta; ouça o WAV se puder)');
    doesNot.push('legibilidade de texto em movimento (sem OCR)', 'se a mensagem ficou clara para um espectador real', 'aprovação humana');
    return {
      observationId: o.id, range: { start: s, end: e }, revision: o.revision,
      files: { video: o.video, audio: o.audio?.wav || null, strips: o.strips.map(x => x.file), movementSheet: o.movementSheet },
      measurements: o.measurements, audio: o.audio ? { ...o.audio, curve10Hz: undefined } : null, flags: o.flags,
      context: { speech: words, beats, decisions, preferences: prefs, captionClips: captions, protectedRanges: require('../timeline/range-protection').active(tl).filter(r => r.end > s && r.start < e) },
      evidenceLimits: { clientCan: can, proves, doesNotProve: doesNot },
      judge: 'Responda olhando/ouvindo a evidência: narrativa, composição, qualidade visual, movimento, tipografia, áudio, originalidade/adequação. Registre com creative_direction assess (evidence.observationId=' + o.id + ', verdict keep|adjust|rebuild, causes). Diga o que não pôde julgar.'
    };
  }
  get(pid, id) { const r = readJson(path.join(obsDir(pid), `${String(id).replace(/[^\w-]/g, '')}.json`), null); if (!r) fail('OBSERVATION_NOT_FOUND', 'Observação não encontrada'); return r; }
  list(pid) { const d = obsDir(pid); return fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => { const r = readJson(path.join(d, f), null); return r && { id: r.id, at: r.at, start: r.start, end: r.end, revision: r.revision, label: r.label, flags: r.flags.length }; }).filter(Boolean).sort((a, b) => String(b.at).localeCompare(String(a.at))); }

  /** Antes × depois: mesmos instantes relativos lado a lado + diferença das medições. */
  async compare(pid, input = {}) {
    const a = this.get(pid, input.a), b = this.get(pid, input.b);
    const len = Math.min(a.end - a.start, b.end - b.start), n = Math.max(2, Math.min(12, Number(input.samples) || 8));
    const dir = obsDir(pid), id = `cmp-${a.id}-${b.id}`.slice(0, 120), out = path.join(dir, `${id}.jpg`), tmp = path.join(dir, `${id}-tmp`);
    const times = Array.from({ length: n }, (_, i) => r3((i + .5) * len / n));
    try {
      const cells = [];
      const plan = times.flatMap((t, i) => [['A', a], ['B', b]].map(([tag, r]) => ({ tag, r, t, i })));
      cells.push(...await inBatches(plan, 4, async ({ tag, r, t, i }) => ({ file: (await extract(r.video, tmp, `${tag}${i}`, { ss: t, width: 480 }))[0], label: `${tag} +${t.toFixed(2)} s` })));
      await sheet(cells, 2, out);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    const d = (k) => ({ a: a.measurements[k], b: b.measurements[k] });
    const flagCount = r => r.flags.reduce((m, f) => ({ ...m, [f.code]: (m[f.code] || 0) + 1 }), {});
    return {
      file: out, a: { id: a.id, label: a.label, revision: a.revision }, b: { id: b.id, label: b.label, revision: b.revision }, times,
      measurements: { motionMean: d('motionMean'), motionP90: d('motionP90'), cutsPerMinute: d('cutsPerMinute'), cuts: { a: a.measurements.cuts.length, b: b.measurements.cuts.length }, stillStretches: { a: a.measurements.stillStretches.length, b: b.measurements.stillStretches.length } },
      flags: { a: flagCount(a), b: flagCount(b) },
      note: 'Diferenças medidas não dizem qual versão é melhor. Decida pela intenção do trecho; preserve a versão escolhida (creative_direction take-save / take-restore).'
    };
  }
}
module.exports = { perceptualReview: new PerceptualReview(), NOT_JUDGED, movementSegments };
