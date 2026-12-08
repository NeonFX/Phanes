'use strict';
/**
 * Cortes verticais a partir do vídeo longo (vertical_cuts).
 *
 * propose — trechos de fala que fecham sozinhos (20–60 s por padrão): começam numa frase depois de uma pausa,
 *           terminam no fim de uma frase, sem pausa longa no meio. A pontuação é declarada (gancho medido por
 *           sinais do texto — número, pergunta, "você", contraste —, densidade de fala, fim fechado, hesitações,
 *           duração perto do alvo). Quem escolhe o assunto é quem lê o texto: o agente pode mandar os trechos.
 * create  — para cada trecho: um projeto 9:16 derivado (a mídia entra por hardlink, sem copiar o arquivo; a
 *           análise e a transcrição vão junto), com os clipes do trecho como estão no longo (cortes, limpeza de
 *           áudio e voz), REENQUADRAMENTO CONTÍNUO pelo rosto (detecção a ~4 amostras/s, rosto principal por
 *           continuidade, mediana, zona morta e movimentos suaves → keyframes de posição), legendas verticais
 *           palavra a palavra e um cartão no Quadro com a data (aparece no Calendário).
 * list    — os cortes derivados deste projeto.
 *
 * Nada é publicado: os cortes viram projetos e cartões; publicar continua exigindo a aprovação da pessoa.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, atomicWriteJsonSync } = require('../storage');

const VERSION = 1;
const r3 = v => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fail = (code, message, status = 400, extra = {}) => { throw Object.assign(new Error(message), { code, status, statusCode: status, ...extra }); };
const clock = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

const CONNECTIVE_START = new Set(['e', 'mas', 'então', 'entao', 'porque', 'aí', 'ai', 'daí', 'dai', 'isso', 'também', 'tambem', 'ou', 'que', 'pois', 'logo', 'and', 'but', 'so', 'because', 'also']);
const HOOK_WORDS = /\b(nunca|sempre|erro|erros|segredo|pare|ninguém|ninguem|melhor|pior|como|por que|porque ninguém|verdade|mito|jeito|método|metodo|truque|dica|evite|precisa|imagine|descobri|never|always|mistake|secret|stop|best|worst|how|why)\b/i;

/* ───────────────────────── trechos ───────────────────────── */

function sentencesOf(words) {
  const out = []; let cur = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i], prev = words[i - 1];
    const gap = prev ? w.start - prev.end : 99;
    if (!cur || gap >= 0.7 || w.startsSentence) { if (cur) out.push(cur); cur = { from: i, to: i, start: w.start, end: w.end, gapBefore: gap }; }
    else { cur.to = i; cur.end = w.end; }
    if (/[.!?…]["”']?$/.test(w.text)) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  for (let k = 0; k < out.length; k++) {
    const s = out[k];
    s.text = words.slice(s.from, s.to + 1).map(w => w.text).join(' ');
    if (k > 0) s.gapBefore = s.start - out[k - 1].end;
    s.closed = /[.!?…]["”']?$/.test(words[s.to].text) || Boolean(words[s.to + 1]?.startsSentence);
  }
  return out;
}

function scoreWindow(sent, words, a, b, target, fillerMarks) {
  const first = sent[a], last = sent[b];
  const start = first.start, end = last.end, dur = end - start;
  const firstWord = words[first.from].text.toLowerCase().replace(/[^\p{L}]/gu, '');
  let hook = 0;
  if (/\d/.test(first.text)) hook += 0.25;
  if (/\?/.test(first.text)) hook += 0.2;
  if (/\b(você|vocês|voce|seu|sua|you|your)\b/i.test(first.text)) hook += 0.1;
  if (HOOK_WORDS.test(first.text)) hook += 0.15;
  if (CONNECTIVE_START.has(firstWord)) hook -= 0.35;
  hook = clamp(hook, -0.35, 0.6);
  const n = last.to - first.from + 1, wps = n / Math.max(1, dur);
  const density = wps >= 1.8 && wps <= 3.8 ? 0.2 : wps >= 1.2 ? 0.08 : 0;
  let longGaps = 0; for (let k = a + 1; k <= b; k++) if (sent[k].gapBefore > 1.2) longGaps++;
  const fillers = fillerMarks.filter(m => m.start >= start && m.end <= end).length;
  const parts = {
    hook: r3(hook), closedEnd: last.closed ? 0.2 : 0, startsAfterPause: first.gapBefore >= 0.3 ? 0.1 : 0, density: r3(density),
    duration: r3(0.2 * clamp(1 - Math.abs(dur - target) / target, 0, 1)), longPauses: r3(-0.12 * longGaps), fillers: r3(-0.03 * Math.min(8, fillers))
  };
  return { start, end, dur, n, score: r3(Object.values(parts).reduce((x, y) => x + y, 0)), parts };
}

function propose(pid, args = {}) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const tl = timelineEngine.getTimeline(pid);
  const te = require('../speech/transcript-editing');
  const words = te.words(pid, tl);
  if (words.length < 20) fail('NO_TRANSCRIPT', 'A timeline não tem fala transcrita suficiente para achar trechos. Transcreva a gravação (aba Transcrição) e tente de novo.');
  const minS = clamp(+args.minSeconds || 20, 8, 170), maxS = clamp(+args.maxSeconds || 60, minS + 2, 180), target = clamp(+args.targetSeconds || Math.min(maxS, Math.max(minS, 38)), minS, maxS);
  const count = clamp(Math.round(+args.count || 5), 1, 12);
  let marks = []; try { marks = (te.get(pid, { includeCandidates: true }).marks || []).filter(m => m.wordLevel); } catch {}
  const sent = sentencesOf(words);
  const cands = [];
  for (let a = 0; a < sent.length; a++) {
    if (a > 0 && sent[a].gapBefore < 0.2 && !sent[a - 1].closed) continue; // não começa no meio de uma frase
    for (let b = a; b < sent.length; b++) {
      const dur = sent[b].end - sent[a].start;
      if (dur > maxS) break;
      if (dur < minS || !sent[b].closed) continue;
      cands.push({ a, b, ...scoreWindow(sent, words, a, b, target, marks) });
    }
  }
  cands.sort((x, y) => y.score - x.score);
  const picked = [];
  for (const c of cands) { if (picked.length >= count) break; if (picked.every(p => c.end <= p.start - 0.5 || c.start >= p.end + 0.5)) picked.push(c); }
  picked.sort((x, y) => x.start - y.start);
  const existing = list(pid).cuts.filter(c => c.exists); // projeto apagado libera o trecho
  return {
    sourceDuration: r3(tl.duration), words: words.length,
    segments: picked.map((c, i) => {
      const text = words.slice(sent[c.a].from, sent[c.b].to + 1).map(w => w.text).join(' ');
      const dup = existing.find(x => Math.abs(x.range[0] - c.start) < 1 && Math.abs(x.range[1] - c.end) < 1);
      return { index: i + 1, start: r3(Math.max(0, c.start - 0.12)), end: r3(Math.min(tl.duration, c.end + 0.25)), duration: r3(c.end - c.start + 0.37), hook: sent[c.a].text.slice(0, 160), text: text.length > 420 ? `${text.slice(0, 417)}…` : text, words: c.n, score: c.score, parts: c.parts, ...(dup ? { alreadyCut: dup.projectId } : {}) };
    }),
    note: 'A pontuação mede sinais do texto e do ritmo, não o assunto. Leia os ganchos e escolha (ou mande seus próprios trechos em create).'
  };
}

/* ───────────────────────── mídia no projeto derivado ───────────────────────── */

function linkOrCopy(src, dst) {
  if (fs.existsSync(dst)) return 'exists';
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.linkSync(src, dst); return 'link'; } catch { fs.copyFileSync(src, dst); return 'copy'; }
}
function carryMedia(srcPid, dstPid, mediaName) {
  const { mediaService } = require('../media/media-service');
  const sp = storage.projectPaths(srcPid), dp = storage.projectPaths(dstPid);
  const file = mediaService.resolveMediaFile(srcPid, mediaName);
  const how = linkOrCopy(file, path.join(dp.raw, path.basename(mediaName)));
  // proxy, forma de onda, análise e transcrição (arquivos pequenos ou já prontos: o derivado abre sem refazer nada)
  const proxy = mediaService.proxyPath(srcPid, mediaName);
  if (fs.existsSync(proxy)) { try { linkOrCopy(proxy, mediaService.proxyPath(dstPid, mediaName)); } catch {} }
  for (const [from, to] of [[sp.proxies, dp.proxies], [sp.analysis, dp.analysis]]) {
    let list = []; try { list = fs.readdirSync(from); } catch {}
    for (const f of list) if (f.startsWith(`${mediaName}.`) && /\.(json)$/.test(f)) { try { fs.mkdirSync(to, { recursive: true }); fs.copyFileSync(path.join(from, f), path.join(to, f)); } catch {} }
  }
  const intel = path.join(sp.analysis, 'intelligence');
  let ilist = []; try { ilist = fs.readdirSync(intel); } catch {}
  for (const f of ilist) {
    if (!/^media-.*\.json$/.test(f)) continue;
    try { const j = JSON.parse(fs.readFileSync(path.join(intel, f), 'utf8')); if (j.mediaName === mediaName) { fs.mkdirSync(path.join(dp.analysis, 'intelligence'), { recursive: true }); fs.copyFileSync(path.join(intel, f), path.join(dp.analysis, 'intelligence', f)); } } catch {}
  }
  return how;
}

/* ───────────────────────── rosto contínuo → keyframes ───────────────────────── */

/**
 * Trechos de origem que precisam de amostras, juntando os vizinhos (cortes de fala do mesmo arquivo ficam a
 * poucos segundos um do outro: ler o intervalo inteiro em sequência sai mais barato que buscar cada trecho).
 */
function mergeRanges(list, gap = 6) {
  const out = [];
  for (const r of [...list].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + gap) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}
/** amostras de rosto por leitura sequencial (um navegador para todos os trechos da mesma mídia) */
async function faceSamples(pid, file, size, ranges, fps) {
  const depth = require('../vision/presenter-depth-service'), vision = require('../vision/vision-models');
  const av = depth.presenterDepthService.availability();
  if (!av.face || !av.browser || !av.runtime?.available) return null;
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  const n = ranges.reduce((s, r) => s + (r.end - r.start) * fps, 0);
  const { out, dir } = await depth.presenterDepthService.runWorker({ projectId: pid, task: 'detect', browserPath: depth.browserPath(), ffmpegPath: ffmpeg, runtimeDir: vision.runtimeDir(), models: { face: vision.modelPath('face') }, source: file, sourceSize: size, ranges, fps, timeoutSeconds: Math.max(120, Math.round(n * 0.5)) }, 'vertical reframe');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return { times: out.times, faces: out.faces.map(list => (list || []).filter(f => f.score >= 0.6 && f.w >= 0.025)) };
}
/** sem detector: centróide da pele em quadros pequenos, também em leitura sequencial (mais grosseiro; o resultado diz qual foi usado) */
async function skinSamples(file, size, ranges, fps) {
  // FFmpeg fora da thread principal (cada processo trava ~1 s no Windows), três trechos por vez; leitura na ordem dos trechos
  const { runTool } = require('../lib/off-thread-spawn');
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  const W = 160, H = Math.round(W * size.height / size.width / 2) * 2, F = W * H * 3;
  const skin = require('../publishing/thumbnail-studio').skinFocus;
  const read = r => runTool(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', r.start.toFixed(3), '-i', file, '-t', (r.end - r.start).toFixed(3), '-an', '-vf', `fps=${fps},scale=${W}:${H},format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
  const bufs = [];
  for (let i = 0; i < ranges.length; i += 3) bufs.push(...(await Promise.all(ranges.slice(i, i + 3).map(read))).map(p => p.stdout));
  const times = [], faces = [];
  for (const [i, r] of ranges.entries()) {
    const buf = bufs[i] || Buffer.alloc(0);
    for (let k = 0; (k + 1) * F <= buf.length; k++) {
      const f = skin(buf.subarray(k * F, (k + 1) * F), W, H);
      times.push(r3(r.start + k / fps));
      faces.push(f.source === 'pele' ? [{ x: f.x - 0.05, y: f.y - f.h / 2, w: 0.1, h: f.h, score: 0.5 }] : []);
    }
  }
  return { times, faces };
}
/** amostra mais próxima de um tempo de origem (busca binária em times crescentes por trecho) */
function nearestSample(times, t, tol) {
  let lo = 0, hi = times.length - 1, best = -1, bd = Infinity;
  // os trechos são lidos em ordem crescente, então times é crescente
  while (lo <= hi) { const m = (lo + hi) >> 1; const d = Math.abs(times[m] - t); if (d < bd) { bd = d; best = m; } if (times[m] < t) lo = m + 1; else hi = m - 1; }
  for (const k of [best - 1, best + 1]) if (k >= 0 && k < times.length && Math.abs(times[k] - t) < bd) { bd = Math.abs(times[k] - t); best = k; }
  return bd <= tol ? best : -1;
}

/**
 * Caminho da câmera virtual: escolhe o rosto principal por continuidade, tira picos (mediana), segura enquanto o
 * rosto fica na zona morta e faz movimentos suaves quando ele sai. Devolve centro x (0–1 do quadro de origem)
 * por instante local e as viradas.
 */
function cameraPath(samples, { window, dead = 0.22, settle = 0.9 } = {}) {
  // 1) rosto principal com continuidade (troca só depois de perdido por ~1 s)
  let cur = null, lost = 0;
  const raw = samples.map(s => {
    const faces = s.faces || [];
    if (!faces.length) { lost++; return null; }
    let pick;
    if (cur && lost < 4) pick = faces.reduce((a, f) => Math.abs(f.x + f.w / 2 - cur) < Math.abs(a.x + a.w / 2 - cur) ? f : a);
    else pick = faces.reduce((a, f) => f.w * f.h > a.w * a.h ? f : a);
    lost = 0; cur = pick.x + pick.w / 2;
    return cur;
  });
  const found = raw.filter(v => v !== null).length;
  // 2) buracos: segura o último valor (ou o primeiro conhecido)
  const firstKnown = raw.find(v => v !== null) ?? 0.5;
  let last = firstKnown;
  const filled = raw.map(v => (v === null ? last : (last = v)));
  // 3) mediana de 5 (tira saltos de detecção)
  const med = filled.map((_, i) => { const w = filled.slice(Math.max(0, i - 2), i + 3).sort((a, b) => a - b); return w[Math.floor(w.length / 2)]; });
  // 4) zona morta + movimentos: a câmera só anda quando o rosto sai do miolo; vai para a média do próximo segundo
  const dz = dead * window; // fração do quadro de origem
  const keys = [{ t: samples[0].t, v: med[0] }];
  let cam = med[0], i = 1, moves = 0;
  while (i < med.length) {
    if (Math.abs(med[i] - cam) > dz) {
      const ahead = med.slice(i, i + Math.max(2, Math.round(settle / Math.max(0.05, samples[1]?.t - samples[0]?.t || 0.25))));
      const target = ahead.reduce((a, b) => a + b, 0) / ahead.length;
      const dist = Math.abs(target - cam), dur = clamp(dist / (window * 0.9), 0.35, 1.1); // até ~0,9 quadro/s
      const t0 = samples[Math.max(0, i - 1)].t;
      keys.push({ t: t0, v: cam }, { t: t0 + dur, v: target });
      cam = target; moves++;
      const tEnd = t0 + dur; while (i < med.length && samples[i].t < tEnd + 0.4) i++;
    } else i++;
  }
  return { keys, found, total: samples.length, moves };
}

/* ───────────────────────── criação ───────────────────────── */

const cutsFile = pid => path.join(storage.projectPaths(pid).analysis, 'vertical-cuts.json');
function listCuts(pid) { try { const j = JSON.parse(fs.readFileSync(cutsFile(pid), 'utf8')); return Array.isArray(j.cuts) ? j.cuts : []; } catch { return []; } }
function saveCuts(pid, cuts) { fs.mkdirSync(path.dirname(cutsFile(pid)), { recursive: true }); atomicWriteJsonSync(cutsFile(pid), { version: VERSION, cuts }); }

const addDays = (ymd, n) => { const d = new Date(`${ymd}T12:00:00`); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** clipes do trecho (vídeo principal e voz), como estão no longo, recortados ao intervalo */
function clipsIn(tl, start, end) {
  const comp = require('../../engine/compositor');
  const tracks = new Map((tl.tracks || []).map(t => [t.id, t]));
  return (tl.clips || []).filter(c => {
    if (!c.mediaName || c.disabled || c.subject || c.compositionId || /^(matte|creative)_/i.test(c.mediaName)) return false;
    if (c.start >= end - 0.02 || c.start + c.duration <= start + 0.02) return false;
    const tr = tracks.get(c.trackId); if (!tr || tr.hidden) return false;
    if (tr.type === 'video') return c.mediaKind === 'video' && !c.freeze;
    if (tr.type === 'audio') { try { return comp.audioBus(tr, tl.settings?.audioDucking) === 'voice'; } catch { return tr.role !== 'music' && tr.role !== 'sfx'; } }
    return false;
  });
}

async function createOne(pid, seg, opts, who) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { mediaService } = require('../media/media-service');
  const comp = require('../../engine/compositor');
  const sp = require('../direction/style-profiles');
  const src = storage.getProject(pid);
  const tl = opts.sourceTimeline || timelineEngine.getTimeline(pid);
  const start = clamp(+seg.start, 0, tl.duration), end = clamp(+seg.end, start + 1, tl.duration);
  const picked = clipsIn(tl, start, end);
  if (!picked.some(c => c.mediaKind === 'video')) fail('NO_VIDEO', `O trecho ${clock(start)}–${clock(end)} não tem vídeo na timeline.`);
  const fps = tl.settings?.fps || src.fps || 30;
  const title = String(seg.title || '').trim().slice(0, 90) || `${src.title} · corte ${opts.index}`;
  const p = storage.createProject({ id: opts.projectId, title, format: '9:16', resolution: '1080p', fps,
    ...(opts.continuous ? { selectActive: false, type: 'short', stage: 'edicao', hook: seg.hook, targetDurationSeconds: end - start, fpsRate: tl.settings.fpsRate, editing: { shortOrigin: opts.origin } } : {}),
    workspaceId: src.workspaceId, description: `Corte vertical de “${src.title}” (${clock(start)}–${clock(end)})` });
  const npid = p.id;
  const medias = new Set(picked.map(c => c.mediaName));
  const linked = {}; for (const m of medias) linked[m] = carryMedia(pid, npid, m);
  // a marca vai junto; se o arquivo do logo sumiu, o corte sai sem logo em vez de falhar inteiro
  let brand = tl.brand || null;
  const logoName = brand?.logo?.mediaName;
  if (logoName && !(logoName in linked)) {
    try { linked[logoName] = carryMedia(pid, npid, logoName); }
    catch { const { logo, ...rest } = brand; brand = rest; }
  }
  await mediaService.listMedia(npid);
  const ntl = timelineEngine.getTimeline(npid);
  const W = ntl.settings.width, H = ntl.settings.height;
  const hasTrack = id => ntl.tracks.some(t => t.id === id);
  const vTrack = hasTrack('v1') ? 'v1' : ntl.tracks.find(t => t.type === 'video')?.id;
  const aTrack = hasTrack('a1') ? 'a1' : ntl.tracks.find(t => t.type === 'audio')?.id;

  const ops = brand ? [{ type: 'setBrand', brand, restyle: false }] : [];
  const reframes = [];
  const trackMap = new Map();
  if (opts.continuous) {
    ops.push({ type: 'setSettings', audioNormalize: opts.audioNormalize !== false,
      clippingProtection: true, loudnessTarget: tl.settings.loudnessTarget });
    for (const tr of (tl.tracks || []).filter(tr => picked.some(c => c.trackId === tr.id))) {
      if (hasTrack(tr.id)) {
        trackMap.set(tr.id, tr.id);
        ops.push({ type: 'updateTrack', trackId: tr.id, muted: tr.muted, volume: tr.volume });
      } else {
        const trackId = `short-${trackMap.size}`;
        trackMap.set(tr.id, trackId);
        ops.push({ type: 'addTrack', trackId, kind: tr.type, name: tr.name || 'Mídia', role: tr.role, index: tr.index, muted: tr.muted, volume: tr.volume });
      }
    }
  }
  // áudio destacado do próprio vídeo (linkedTo): no corte volta para dentro do clipe de vídeo, com os ajustes dele
  const linkedAudio = new Map(picked.filter(c => c.linkedTo && c.type === 'audio').map(c => [c.linkedTo, c]));
  const pickedIds = new Set(picked.map(c => c.id));
  const derivedIds = new Map(picked.map(c => [c.id, `vc${crypto.randomBytes(4).toString('hex')}`]));
  for (const c of picked) {
    if (!opts.continuous && c.type === 'audio' && c.linkedTo && pickedIds.has(c.linkedTo)) continue;
    const a = Math.max(c.start, start), b = Math.min(c.start + c.duration, end);
    const id = derivedIds.get(c.id);
    const inPoint = comp.sourceTime(opts.continuous ? c : { ...c, speedRamp: undefined }, a - c.start);
    const isVideo = c.type !== 'audio' && c.mediaKind === 'video';
    const au = !opts.continuous && isVideo && linkedAudio.has(c.id) ? { ...(linkedAudio.get(c.id).audio || {}), muted: false } : c.audio;
    ops.push({ type: 'addMedia', clipId: id, mediaName: c.mediaName, trackId: opts.continuous ? trackMap.get(c.trackId) : isVideo ? vTrack : aTrack, start: r3(a - start), duration: r3(b - a), inPoint: r3(inPoint), speed: c.speed || 1,
      transform: isVideo ? { fit: 'cover', x: 0, y: 0, scale: 1 } : undefined, audio: au, ...(c.video ? { video: c.video } : {}), ...(c.color ? { color: c.color } : {}) });
    const ramp = opts.continuous && c.speedRamp ? require('../timeline/timeline-ops-ext').sliceRamp(c, (a - c.start) / c.duration, (b - c.start) / c.duration) : null;
    if (ramp || au?.cleanup || au?.voice) ops.push({ type: 'setClip', clipId: id, props: {
      ...(ramp ? { speedRamp: ramp } : {}), ...(au?.cleanup || au?.voice ? { audio: { ...(au.cleanup ? { cleanup: au.cleanup } : {}), ...(au.voice ? { voice: au.voice } : {}) } } : {})
    } });
    if (isVideo) reframes.push({ id, clip: c, a, b, inPoint });
  }
  timelineEngine.applyOperations(npid, ops, { expectedRevision: ntl.revision, client: who.client || 'vertical-cuts', transport: who.transport, tool: 'vertical_cuts', summary: `Corte vertical de ${clock(start)}–${clock(end)}` });
  if (tl.brand?.kitId) storage.updateProject(npid, { brandKitId: tl.brand.kitId });

  // reenquadramento contínuo pelo rosto
  const kops = []; const report = { method: null, samples: 0, faceShare: 0, moves: 0, seconds: 0 };
  const t0 = Date.now(); // tempo do reenquadramento (vai no resultado)
  if (opts.continuous) {
    report.method = 'auto-reframe';
    report.clips = [];
    const reframe = require('../vision/continuous-reframe');
    for (const clip of reframes) {
      try {
        const plan = await reframe.analyze(npid, { clipId: clip.id, ...opts.reframe }, { evidenceProjectId: pid });
        reframe.apply(npid, { reframeId: plan.id, expectedRevision: plan.revision }, who);
        report.clips.push({ clipId: clip.id, layout: plan.layout, observations: plan.observations });
      } catch (error) {
        report.clips.push({ clipId: clip.id, error: error.message });
        const latest = timelineEngine.getTimeline(npid);
        timelineEngine.applyOperations(npid, [{ type: 'setTransform', clipId: clip.id, transform: { fit: 'contain' } }],
          { ...who, expectedRevision: latest.revision, tool: 'vertical_cuts', summary: 'Preservar quadro inteiro para revisão' });
      }
    }
  } else {
  const byMedia = new Map();
  for (const r of reframes) {
    const span = r.b - r.a;
    const n = Math.max(2, Math.min(720, Math.ceil(span / 0.25) + 1));
    r.local = Array.from({ length: n }, (_, k) => r3(Math.min(span, k * span / (n - 1))));
    r.src = r.local.map(t => r3(comp.sourceTime(r.clip, r.a - r.clip.start + t)));
    if (!byMedia.has(r.clip.mediaName)) byMedia.set(r.clip.mediaName, []);
    byMedia.get(r.clip.mediaName).push(r);
  }
  for (const [mediaName, list] of byMedia) {
    const info = mediaService.lookupMediaSync(npid, mediaName) || {};
    const size = { width: info.width || list[0].clip.mediaWidth || 1920, height: info.height || list[0].clip.mediaHeight || 1080 };
    const file = mediaService.resolveMediaFile(npid, mediaName);
    const ranges = mergeRanges(list.map(r => ({ start: Math.max(0, Math.min(...r.src) - 0.1), end: Math.max(...r.src) + 0.3 })));
    const total = ranges.reduce((s, x) => s + x.end - x.start, 0);
    let fps = total > 240 ? 1 : total > 90 ? 2 : 4, got = null;
    try { got = await faceSamples(npid, file, size, ranges, fps); if (got) report.method = report.method === 'pele' ? 'misto' : 'rosto'; } catch { got = null; }
    if (!got) { fps = Math.min(fps, 2); got = await skinSamples(file, size, ranges, fps); report.method = report.method === 'rosto' ? 'misto' : 'pele'; }
    for (const r of list) r.got = got, r.fps = fps, r.size = size;
  }
  for (const r of reframes) {
    const { size, got, fps } = r;
    const span = r.b - r.a;
    const tol = 0.75 / fps;
    const samples = r.local.map((t, k) => { const i = nearestSample(got.times, r.src[k], tol); return { t, faces: i >= 0 ? got.faces[i] || [] : [] }; });
    const bw = size.width * Math.max(W / size.width, H / size.height); // largura da mídia no quadro (cover)
    const window = W / bw; // fração visível da largura de origem
    const pathR = cameraPath(samples, { window });
    const lim = (bw - W) / 2;
    const toX = v => r3(clamp((0.5 - v) * bw, -lim, lim));
    const keys = pathR.keys.map((k, idx, arr) => ({ t: r3(clamp(k.t, 0, span)), v: toX(k.v), e: idx < arr.length - 1 && arr[idx + 1].v !== k.v ? 'ease' : 'hold' }));
    kops.push({ type: 'setClip', clipId: r.id, props: { transform: { fit: 'cover', x: keys[0].v } } });
    if (keys.length > 1) kops.push({ type: 'applyKeyframes', clipId: r.id, replace: true, keyframes: { x: keys } });
    report.samples += pathR.total; report.faceShare += pathR.found; report.moves += pathR.moves;
  }
  report.faceShare = report.samples ? r3(report.faceShare / report.samples) : 0;
  }
  report.seconds = r3((Date.now() - t0) / 1000);

  // legendas verticais palavra a palavra (as palavras do longo, no tempo do corte)
  let captions = 0;
  if (opts.captions === true) {
    const te = require('../speech/transcript-editing');
    const words = te.words(pid, tl).filter(w => (w.start + w.end) / 2 >= start && (w.start + w.end) / 2 <= end);
    const chunks = []; let cur = [];
    const flush = () => { if (cur.length) chunks.push(cur); cur = []; };
    for (const w of words) {
      const prev = cur[cur.length - 1];
      if (prev && (w.start - prev.end > 0.45 || cur.length >= 4 || cur.map(x => x.text).join(' ').length + w.text.length > 22)) flush();
      cur.push(w);
      if (/[.!?…,;:]$/.test(w.text)) flush();
    }
    flush();
    if (chunks.length) {
      let profile = null; try { if (!tl.brand) profile = sp.resolveProfile('shorts-vertical', null, src.workspaceId); } catch {}
      const cs = profile ? sp.captionStyle(profile, { width: W, height: H }) : null;
      const list = chunks.map(ch => {
        const s0 = Math.max(0, ch[0].start - start), e0 = Math.min(end - start, ch[ch.length - 1].end - start + 0.06);
        return { text: ch.map(w => w.text).join(' '), start: r3(s0), duration: r3(Math.max(0.25, e0 - s0)), words: ch.map(w => ({ w: w.text, t: r3(Math.max(0, w.start - start - s0)), d: r3(Math.max(0.05, w.end - w.start)) })) };
      });
      for (let i = 0; i < list.length - 1; i++) { const gap = list[i + 1].start - list[i].start; if (list[i].duration > gap) list[i].duration = r3(Math.max(0.2, gap - 0.02)); }
      timelineEngine.applyOperations(npid, [{ type: 'addCaptions', trackId: 'cap1', replaceExisting: true, stylePreset: tl.brand?.captionPreset || 'caption', ...(cs ? { style: cs.style, transform: cs.transform } : {}), captions: list }],
        { expectedRevision: timelineEngine.getTimeline(npid).revision, client: who.client || 'vertical-cuts', transport: who.transport, tool: 'vertical_cuts', summary: `${list.length} legendas do corte` });
      captions = list.length;
    }
  }
  if (kops.length) timelineEngine.applyOperations(npid, kops, { expectedRevision: timelineEngine.getTimeline(npid).revision, client: who.client || 'vertical-cuts', transport: who.transport, tool: 'vertical_cuts', summary: `Reenquadramento pelo rosto (${report.moves} movimentos)` });

  // cartão com data no Quadro (Calendário)
  let card = null;
  if (opts.board !== false) {
    try {
      const org = require('../project/organizer');
      card = org.addCard({ title, notes: `Corte vertical de “${src.title}” · ${clock(start)}–${clock(end)}${seg.hook ? `\n${String(seg.hook).slice(0, 200)}` : ''}`, labels: ['Corte vertical'], due: seg.due || null, projectId: npid }, who.client || 'vertical-cuts').card;
    } catch (e) { card = { error: String(e.message || e).slice(0, 160) }; }
  }
  return { projectId: npid, title, range: [r3(start), r3(end)], duration: r3(end - start), due: seg.due || null, cardId: card?.id || null, cardError: card?.error, media: linked, reframe: report, captions };
}

const cutEntry = (r, who = {}) => ({ id: `vc-${crypto.randomBytes(4).toString('hex')}`, projectId: r.projectId, title: r.title, range: r.range, due: r.due, cardId: r.cardId, createdAt: new Date().toISOString(), by: who.client || null });
/** Registra um Short criado por outro caminho (Multi-Shorts) para aparecer como "feito" e em list. */
function register(pid, r, who = {}) {
  const cuts = listCuts(pid);
  if (!cuts.some(c => c.projectId === r.projectId)) { cuts.push(cutEntry(r, who)); saveCuts(pid, cuts); }
}

async function create(pid, args = {}, who = {}) {
  const segs = Array.isArray(args.segments) ? args.segments.slice(0, 10) : [];
  if (!segs.length) fail('INVALID_ARGUMENTS', 'Informe segments: [{ start, end, title?, due? }] (use propose para sugestões).');
  for (const s of segs) if (!(Number.isFinite(+s.start) && Number.isFinite(+s.end) && +s.end - +s.start >= 3 && +s.end - +s.start <= 180)) fail('INVALID_ARGUMENTS', 'Cada trecho precisa de start/end (3–180 s).');
  // datas: as do trecho ou distribuídas a partir de schedule.start a cada schedule.everyDays
  const sch = args.schedule || {};
  const startDay = /^\d{4}-\d{2}-\d{2}$/.test(sch.start || '') ? sch.start : addDays(today(), 1);
  const every = clamp(Math.round(+sch.everyDays || 1), 1, 30);
  const out = [];
  const cuts = listCuts(pid);
  for (let i = 0; i < segs.length; i++) {
    const s = { ...segs[i] };
    if (!s.due && args.schedule !== false) s.due = addDays(startDay, i * every);
    const r = await createOne(pid, s, { index: cuts.length + i + 1, captions: args.captions, board: args.board }, who);
    cuts.push(cutEntry(r, who));
    saveCuts(pid, cuts);
    out.push(r);
  }
  return { cuts: out, note: 'Cada corte é um projeto 9:16 com cartão no Quadro (data no Calendário). Revise o enquadramento e exporte; publicar continua pedindo a sua aprovação.' };
}

function list(pid) {
  const cuts = listCuts(pid).map(c => { let exists = false, title = c.title; try { const p = storage.getProject(c.projectId); exists = Boolean(p); title = p?.title || title; } catch {} return { ...c, title, exists }; });
  return { cuts };
}

/**
 * Prévia 9:16 de um instante da timeline longa (para a pessoa escolher vendo): um quadro do vídeo principal,
 * recortado em pé em volta da pele (sem o detector, que é lento para uma prévia). Fica em cache no projeto.
 * Com mediaName, t é o tempo na própria gravação (a sequência aberta pode ser a dos cortes).
 */
async function poster(pid, t, mediaName = null) {
  const { timelineEngine } = require('../timeline/timeline-engine');
  const { mediaService } = require('../media/media-service');
  const comp = require('../../engine/compositor');
  // o diálogo de cortes pede 6 prévias de uma vez; com spawnSync eram 12 FFmpeg travando o servidor em série
  const { spawnTool } = require('../lib/off-thread-spawn');
  const run = (args, maxBytes = 0) => new Promise(resolve => {
    const p = spawnTool(ffmpeg, args, { windowsHide: true, stdio: ['ignore', maxBytes ? 'pipe' : 'ignore', 'ignore'] });
    const chunks = []; let size = 0;
    if (maxBytes) p.stdout.on('data', d => { if (size < maxBytes) { chunks.push(d); size += d.length; } });
    p.on('error', () => resolve({ status: -1, stdout: Buffer.alloc(0) }));
    p.on('close', code => resolve({ status: code, stdout: Buffer.concat(chunks) }));
  });
  let clip, srcT;
  if (mediaName) {
    const m = mediaService.lookupMediaSync(pid, mediaName);
    if (!m) fail('NO_VIDEO', 'Vídeo não encontrado no projeto.', 404);
    clip = { mediaName };
    srcT = r3(clamp(+t || 0, 0, Math.max(0, (Number(m.duration) || 0) - 0.05)));
  } else {
    const tl = timelineEngine.getTimeline(pid);
    t = clamp(+t || 0, 0, Math.max(0, tl.duration - 0.05));
    clip = clipsIn(tl, t - 0.05, t + 0.05).filter(c => c.mediaKind === 'video').sort((a, b) => (b.trackId === 'v1') - (a.trackId === 'v1'))[0];
    if (!clip) fail('NO_VIDEO', 'Sem vídeo neste ponto da timeline.', 404);
    srcT = r3(comp.sourceTime(clip, t - clip.start));
  }
  const file = mediaService.resolveMediaFile(pid, clip.mediaName);
  const proxy = mediaService.proxyPath ? mediaService.proxyPath(pid, clip.mediaName) : null;
  const input = proxy && fs.existsSync(proxy) ? proxy : file;
  if (!input || !fs.existsSync(input)) fail('MEDIA_MISSING', 'Mídia não encontrada.', 404);
  const dir = path.join(storage.projectPaths(pid).temp, 'vertical-posters');
  // "g2": dimensões de exibição (a prévia antiga do celular em pé saía de uma faixa estreita, esticada)
  const key = crypto.createHash('sha1').update(`g2|${clip.mediaName}|${Math.round(srcT * 10)}|${fs.statSync(input).mtimeMs}`).digest('hex').slice(0, 16);
  const out = path.join(dir, `${key}.jpg`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(dir, { recursive: true });
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  await mediaService.ensureGeometry(pid, [clip.mediaName]);
  const info = mediaService.lookupMediaSync(pid, clip.mediaName) || {};
  const sw = info.width || 1920, sh = info.height || 1080;
  // centro pela pele num quadro pequeno; recorte 9:16 da altura inteira
  const W = 160, H = Math.round(W * sh / sw / 2) * 2;
  const small = await run(['-hide_banner', '-loglevel', 'error', '-ss', srcT.toFixed(3), '-i', input, '-frames:v', '1', '-vf', `scale=${W}:${H},format=rgb24`, '-f', 'rawvideo', 'pipe:1'], 4 * 1024 * 1024);
  let cx = 0.5;
  if (small.stdout?.length >= W * H * 3) { const f = require('../publishing/thumbnail-studio').skinFocus(small.stdout, W, H); if (f.source === 'pele') cx = f.x; }
  const oh = 384, ow = 216; // saída
  const cropW = Math.min(1, (sh * 9 / 16) / sw); // fração da largura
  const left = clamp(cx - cropW / 2, 0, 1 - cropW);
  // grava num temporário e renomeia: dois pedidos da mesma prévia ao mesmo tempo não deixam um JPEG pela metade
  const part = `${out}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const r = await run(['-hide_banner', '-loglevel', 'error', '-y', '-ss', srcT.toFixed(3), '-i', input, '-frames:v', '1',
    '-vf', `crop=iw*${cropW.toFixed(4)}:ih:iw*${left.toFixed(4)}:0,scale=${ow}:${oh}:flags=bicubic,setsar=1`, '-q:v', '4', part]);
  if (r.status === 0 && fs.existsSync(part)) { try { fs.renameSync(part, out); } catch { try { fs.rmSync(part, { force: true }); } catch {} } }
  else { try { fs.rmSync(part, { force: true }); } catch {} }
  if (r.status !== 0 || !fs.existsSync(out)) fail('POSTER_FAILED', 'Não foi possível gerar a prévia.', 500);
  // poda simples: mantém as 120 mais recentes
  try { const all = fs.readdirSync(dir).map(n => ({ n, m: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.m - a.m); for (const x of all.slice(120)) fs.rmSync(path.join(dir, x.n), { force: true }); } catch {}
  return out;
}

module.exports = { propose, create, createOne, register, list, poster, clipsIn, cameraPath, mergeRanges, nearestSample, faceSamples, sentencesOf, VERSION };
