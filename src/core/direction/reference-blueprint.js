'use strict';
/**
 * Reference-to-Edit (Bloco D2): estudar uma referência audiovisual AUTORIZADA e transformar o estudo
 * num blueprint editável que orienta outra edição sem copiar a peça.
 *
 * Três camadas, sempre separadas:
 *   1. medições (o que o código mede sem opinião): planos e cortes, ritmo por janela, movimento dentro
 *      dos planos (proxy de câmera/objeto), luma/contraste/saturação/temperatura e famílias de cor por
 *      plano, densidade visual, loudness, silêncios, densidade de ataques sonoros, pulso musical e cortes
 *      na batida, fala (cobertura, palavras/min) — `blueprint-measure`, com folha de quadros por plano;
 *   2. observações verificáveis do agente (intervalo + o que se vê/ouve, ou referência a uma medida);
 *   3. interpretações editoriais (por que a técnica foi usada), que EXIGEM base em observações e grau
 *      de confiança: hipótese não vira fato.
 * O blueprint guarda números e texto (não depende do arquivo original para funcionar), proveniência e
 * a autorização declarada. `adapt` traduz as características escolhidas (ritmo, câmera, cor...) em
 * metas com tolerância conforme o modo (seguir a linguagem / adaptar / inspiração livre) e anexa à
 * produção; `detach` remove a influência; `compare` mede o resultado com o MESMO medidor — forma, não
 * semelhança editorial (pixels/SSIM não entram).
 */
const fs = require('node:fs');
const path = require('node:path');
// FFmpeg fora da thread principal: a medição decodifica o trecho inteiro, e as ferramentas do agente rodam no
// processo que serve a interface
const { runTool } = require('../lib/off-thread-spawn');
const { atomicWriteJsonSync } = require('../lib/atomic-fs');
const { uid } = require('../lib/ids');
const { projectDir, readJson, fail, stable } = require('../creative/creative-engine');

const DIMENSIONS = ['montage', 'composition', 'movement', 'artDirection', 'sound', 'narrative'];
const FEATURES = { rhythm: 'montage', camera: 'movement', composition: 'composition', color: 'artDirection', typography: 'artDirection', animation: 'movement', transitions: 'montage', audio: 'sound', narrative: 'narrative', broll: 'montage' };
const MODES = { 'follow-language': 0.2, adapt: 0.5, free: null };
const AUTH = ['own', 'licensed', 'permission', 'public-domain', 'study-only'];
const DO_NOT_COPY = ['footage e quadros da referência', 'trilhas e efeitos sonoros protegidos', 'logos, marcas e identidade visual distintiva', 'personagens e pessoas identificáveis', 'textos, roteiro e falas', 'assets gráficos', 'a mesma metáfora/cena reconstruída plano a plano'];
const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const q = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))]; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
const str = (v, n) => v === undefined || v === null ? undefined : String(v).slice(0, n);
const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
function bpDir(pid, ...sub) { const d = path.join(projectDir(pid).analysis, 'reference-blueprints', ...sub); fs.mkdirSync(d, { recursive: true }); return d; }
const ffmpeg = () => require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
const ff = args => runTool(ffmpeg(), ['-hide_banner', '-nostats', ...args]);
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/* ------------------------------------------------------------ medição */
const VW = 64, VH = 36;
/** Quadros pequenos (RGB 64×36) do intervalo, numa cadência baixa, para cor e movimento. */
async function frames(file, start, span, fps) {
  const r = await ff(['-loglevel', 'error', '-ss', String(start), '-t', String(span), '-i', file, '-vf', `fps=${fps},scale=${VW}:${VH}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1']);
  if (r.status !== 0) return [];
  const px = VW * VH, n = Math.floor(r.stdout.length / (px * 3)), out = [];
  for (let i = 0; i < n; i++) out.push({ t: start + i / fps, buf: r.stdout.subarray(i * px * 3, (i + 1) * px * 3) });
  return out;
}
function colorOf(buf) {
  const px = VW * VH; let sl = 0, sl2 = 0, sat = 0, warm = 0, edges = 0; const hist = new Map();
  for (let k = 0; k < px; k++) {
    const r = buf[3 * k], g = buf[3 * k + 1], b = buf[3 * k + 2], y = 0.299 * r + 0.587 * g + 0.114 * b, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    sl += y; sl2 += y * y; sat += mx ? (mx - mn) / mx : 0; warm += (r - b);
    const key = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6); hist.set(key, (hist.get(key) || 0) + 1);
    if (k % VW && k >= VW) { const yl = 0.299 * buf[3 * (k - 1)] + 0.587 * buf[3 * (k - 1) + 1] + 0.114 * buf[3 * (k - 1) + 2], yu = 0.299 * buf[3 * (k - VW)] + 0.587 * buf[3 * (k - VW) + 1] + 0.114 * buf[3 * (k - VW) + 2]; if (Math.abs(y - yl) + Math.abs(y - yu) > 40) edges++; }
  }
  const m = sl / px;
  const top = [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([key, n]) => ({ hex: '#' + [(key >> 4) & 3, (key >> 2) & 3, key & 3].map(c => (c * 85).toString(16).padStart(2, '0')).join(''), share: r2(n / px) }));
  return { luma: m, contrast: Math.sqrt(Math.max(0, sl2 / px - m * m)), saturation: sat / px, warmth: warm / px, edgeDensity: edges / px, top };
}
function motion(a, b) { let d = 0; for (let k = 0; k < a.length; k++) d += Math.abs(a[k] - b[k]); return d / a.length; }
/** Loudness integrado + curva RMS a 10 Hz + silêncios do intervalo. */
async function audioOf(file, start, span) {
  const out = {};
  const e = await ff(['-ss', String(start), '-t', String(span), '-i', file, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const tail = String(e.stderr || '').split('Summary:').pop();
  const I = /I:\s*(-?[\d.]+) LUFS/.exec(tail), LRA = /LRA:\s*([\d.]+) LU/.exec(tail), TP = /Peak:\s*(-?[\d.]+) dBFS/.exec(tail);
  if (!I) return null;
  out.lufs = r2(+I[1]); out.lra = LRA ? r2(+LRA[1]) : null; out.truePeak = TP ? r2(+TP[1]) : null;
  const pcm = await ff(['-loglevel', 'error', '-ss', String(start), '-t', String(span), '-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1']);
  if (pcm.status === 0 && pcm.stdout.length) {
    const n = Math.floor(pcm.stdout.length / 2), win = 800, db = [];
    for (let i = 0; i + win <= n; i += win) { let s = 0; for (let k = i; k < i + win; k++) { const v = pcm.stdout.readInt16LE(k * 2) / 32768; s += v * v; } db.push(10 * Math.log10(s / win + 1e-10)); }
    const silent = db.filter(v => v < -45).length;
    let onsets = 0; for (let i = 3; i < db.length; i++) { const prev = Math.min(db[i - 1], db[i - 2], db[i - 3]); if (db[i] > -40 && db[i] - prev >= 9) { onsets++; i += 2; } }
    const runs = []; let rs = null; db.forEach((v, i) => { if (v < -45) { if (rs === null) rs = i; } else if (rs !== null) { if (i - rs >= 6) runs.push({ start: r2(start + rs / 10), seconds: r2((i - rs) / 10) }); rs = null; } });
    out.curve = db.map(v => r2(v));
    out.silenceShare = r2(silent / Math.max(1, db.length)); out.silences = runs.slice(0, 40); out.onsetsPerMinute = r2(onsets / (span / 60)); out.dynamicsP90minusP10 = r2(q(db.filter(v => v > -60), 0.9) - q(db.filter(v => v > -60), 0.1));
  }
  return out;
}
async function contactSheet(file, times, outFile, labelOf) {
  const { loadImage, createCanvas } = require('@napi-rs/canvas');
  const cells = [];
  for (const t of times) { const r = await ff(['-loglevel', 'error', '-ss', String(Math.max(0, t)), '-i', file, '-frames:v', '1', '-vf', 'scale=256:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']); if (r.status === 0 && r.stdout.length) cells.push({ t, img: await loadImage(r.stdout) }); }
  if (!cells.length) return null;
  const cols = Math.min(6, cells.length), w = cells[0].img.width, h = cells[0].img.height, rows = Math.ceil(cells.length / cols), pad = 4;
  const cv = createCanvas(cols * w + (cols + 1) * pad, rows * h + (rows + 1) * pad), x = cv.getContext('2d');
  x.fillStyle = '#151515'; x.fillRect(0, 0, cv.width, cv.height); x.font = '13px sans-serif'; x.textBaseline = 'top';
  cells.forEach((c, i) => { const cx = pad + (i % cols) * (w + pad), cy = pad + Math.floor(i / cols) * (h + pad); x.drawImage(c.img, cx, cy); const lab = labelOf(c.t, i); const tw = x.measureText(lab).width; x.fillStyle = 'rgba(0,0,0,.72)'; x.fillRect(cx + 3, cy + 3, tw + 8, 19); x.fillStyle = '#fff'; x.fillText(lab, cx + 7, cy + 6); });
  fs.writeFileSync(outFile, await cv.encode('jpeg', 82));
  return outFile;
}
/**
 * Mede a linguagem de um arquivo (referência ou resultado) no intervalo [start, end].
 * Reaproveita genre-calibration.measureFile (planos, música, fala) e acrescenta cor, movimento,
 * densidade visual, loudness e silêncio. `sheetFile` opcional: um quadro por plano.
 */
async function measureLanguage(file, { duration, start = 0, end = 0, words = null, sheetFile = null, maxSeconds = 900 } = {}) {
  const a = Math.max(0, Number(start) || 0), b = Number(end) > a ? Math.min(Number(end), duration || Infinity) : duration;
  const span = Math.min(maxSeconds, b - a);
  if (!(span > 1)) fail('INVALID_RANGE', 'Intervalo de referência muito curto (mínimo 1 s)');
  const base = await require('./genre-calibration').measureFile(file, { duration, start: a, end: a + span, words });
  const cuts = (base.shots?.cutTimes || []).map(t => t + a);
  const edges = [a, ...cuts, a + span];
  const fps = span > 300 ? 2 : 4;
  const fr = await frames(file, a, span, fps);
  // por plano: cor (quadro do meio) + movimento interno (ignora 1 amostra em cada borda do corte)
  const shots = [];
  for (let i = 1; i < edges.length; i++) {
    const s0 = edges[i - 1], s1 = edges[i], inner = fr.filter(f => f.t > s0 + 1 / fps && f.t < s1 - 1 / fps);
    const mid = fr.reduce((best, f) => Math.abs(f.t - (s0 + s1) / 2) < Math.abs(best.t - (s0 + s1) / 2) ? f : best, fr[0] || { t: 0 });
    const mv = []; for (let k = 1; k < inner.length; k++) mv.push(motion(inner[k - 1].buf, inner[k].buf));
    shots.push({ start: r2(s0), end: r2(s1), seconds: r2(s1 - s0), motion: r2(mean(mv)), color: mid?.buf ? colorOf(mid.buf) : null });
  }
  const moving = shots.filter(s => s.seconds >= 0.8 && s.motion >= 2.2);
  const col = shots.map(s => s.color).filter(Boolean);
  const pal = new Map(); for (const c of col) for (const t of c.top) pal.set(t.hex, (pal.get(t.hex) || 0) + t.share);
  const visual = {
    color: col.length ? { lumaMean: r2(mean(col.map(c => c.luma))), lumaP10: r2(q(col.map(c => c.luma), 0.1)), lumaP90: r2(q(col.map(c => c.luma), 0.9)), contrastMean: r2(mean(col.map(c => c.contrast))), saturationMean: r2(mean(col.map(c => c.saturation))), warmthMean: r2(mean(col.map(c => c.warmth))), paletteFamilies: [...pal.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([hex, w]) => ({ hex, weight: r2(w / col.length) })), note: 'Famílias de cor em grade grossa (4 níveis por canal): descrevem temperatura/peso, não uma paleta para copiar.' } : null,
    movement: { shotsMeasured: shots.length, movingShotShare: r2(moving.length / Math.max(1, shots.filter(s => s.seconds >= 0.8).length)), insideShotMotionP50: r2(q(shots.map(s => s.motion), 0.5)), insideShotMotionP90: r2(q(shots.map(s => s.motion), 0.9)), note: 'Movimento dentro do plano (câmera ou objetos) por diferença de quadros 64×36; não separa câmera de objeto.' },
    density: col.length ? { edgeDensityMean: r3(mean(col.map(c => c.edgeDensity))), edgeDensityP90: r3(q(col.map(c => c.edgeDensity), 0.9)), note: 'Proxy de complexidade/detalhe (bordas por pixel); texto e interfaces elevam o valor. Sem OCR.' } : null
  };
  // variações: janelas de ~1/6 da duração (mín. 8 s) com cortes/min, movimento e luma
  const winS = Math.max(8, span / 6), windows = [];
  for (let w0 = a; w0 < a + span - 1; w0 += winS) {
    const w1 = Math.min(a + span, w0 + winS), wc = cuts.filter(t => t >= w0 && t < w1).length, wf = fr.filter(f => f.t >= w0 && f.t < w1);
    const mv = []; for (let k = 1; k < wf.length; k++) mv.push(motion(wf[k - 1].buf, wf[k].buf));
    windows.push({ start: r2(w0), end: r2(w1), cutsPerMinute: r2(wc / ((w1 - w0) / 60)), motion: r2(mean(mv)), luma: wf.length ? r2(mean(wf.map(f => colorOf(f.buf).luma))) : null });
  }
  const audio = await audioOf(file, a, span);
  let sheet = null;
  if (sheetFile && shots.length) {
    const pick = shots.length <= 24 ? shots : Array.from({ length: 24 }, (_, i) => shots[Math.floor(i * shots.length / 24)]);
    sheet = await contactSheet(file, pick.map(s => (s.start + s.end) / 2), sheetFile, (t, i) => `${pick[i].start.toFixed(1)}s · ${pick[i].seconds.toFixed(1)}s`).catch(() => null);
  }
  return {
    range: { start: r2(a), end: r2(a + span) }, seconds: r2(span), method: 'medições locais (FFmpeg + análise de quadros 64×36 + genre-calibration); nenhuma opinião',
    montage: base.shots ? { shots: base.shots.count, cutsPerMinute: base.shots.cutsPerMinute, shotSeconds: base.shots.seconds, firstCut: base.shots.firstCut } : null,
    music: base.music || null, speech: base.speech || null, content: base.content || null,
    visual, audio, windows, shots: shots.slice(0, 400).map(s => ({ start: s.start, end: s.end, seconds: s.seconds, motion: s.motion, luma: s.color ? r2(s.color.luma) : null, saturation: s.color ? r2(s.color.saturation) : null })),
    sheet,
    limits: ['Cortes por salto de imagem: dissoluções longas e reenquadramentos sutis podem não contar.', 'Ataques sonoros com fala presente são dominados por sílabas: não localizam efeitos sonoros.', 'Sem OCR: tipografia é descrita pelo agente olhando os quadros.', 'Música: pulso e cortes na batida; gênero/instrumentação exigem escuta.']
  };
}

/* ------------------------------------------------------------ validação do blueprint */
function validateBlueprint(bp, measured, duration, transcriptWords) {
  const obsIds = new Set();
  const dims = bp.dimensions || {};
  for (const k of Object.keys(dims)) if (!DIMENSIONS.includes(k)) fail('INVALID_BLUEPRINT', `Dimensão desconhecida: ${k}. Use ${DIMENSIONS.join(', ')}`);
  let nObs = 0;
  for (const k of DIMENSIONS) {
    const d = dims[k]; if (!d) continue;
    for (const o of d.observations || []) {
      if (!o.id || !str(o.text, 3)) fail('INVALID_OBSERVATION', `${k}: cada observação precisa de id e text (o que se vê/ouve)`);
      const timed = Number.isFinite(o.start) && Number.isFinite(o.end);
      if (!timed && !o.measure) fail('UNVERIFIABLE_OBSERVATION', `${k}/${o.id}: observação verificável precisa de intervalo (start/end) ou de uma medida (measure, ex.: "montage.shotSeconds.median")`);
      if (timed && (o.start < 0 || o.end < o.start || (duration && o.end > duration + 0.5))) fail('INVALID_OBSERVATION', `${k}/${o.id}: intervalo fora da referência`);
      if (o.measure && measured) { const v = String(o.measure).split('.').reduce((acc, p) => acc == null ? acc : acc[p], measured); if (v === undefined) fail('INVALID_OBSERVATION', `${k}/${o.id}: medida "${o.measure}" não existe na medição`); o.measuredValue = typeof v === 'object' ? clone(v) : v; }
      obsIds.add(o.id); nObs++;
    }
  }
  if (!nObs) fail('OBSERVATIONS_REQUIRED', 'O blueprint precisa de observações verificáveis (o que foi visto/ouvido com tempo, ou medido)');
  for (const k of DIMENSIONS) {
    const d = dims[k]; if (!d) continue;
    for (const i of d.interpretations || []) {
      if (!str(i.claim, 3)) fail('INVALID_INTERPRETATION', `${k}: interpretation.claim`);
      const basis = Array.isArray(i.basedOn) ? i.basedOn : [];
      if (!basis.length) fail('INTERPRETATION_WITHOUT_BASIS', `${k}: "${String(i.claim).slice(0, 60)}" — interpretação precisa de basedOn [ids de observações]`);
      const bad = basis.filter(b => !obsIds.has(b)); if (bad.length) fail('INTERPRETATION_WITHOUT_BASIS', `${k}: observações inexistentes em basedOn: ${bad.join(', ')}`);
      const c = Number(i.confidence); if (!(c >= 0 && c <= 1)) fail('CONFIDENCE_REQUIRED', `${k}: confidence 0–1 em "${String(i.claim).slice(0, 60)}" (interpretação é hipótese, não fato)`);
      i.status = 'interpretation';
    }
    for (const t of d.techniques || []) { if (!str(t.principle, 3) || !str(t.purpose, 3)) fail('INVALID_TECHNIQUE', `${k}: technique precisa de principle (o que fazer, em termos gerais) e purpose (o que faz pelo espectador)`); }
  }
  for (const p of bp.principles || []) { const basis = p.basedOn || []; if (basis.some(b => !obsIds.has(b))) fail('INTERPRETATION_WITHOUT_BASIS', `princípio "${String(p.text || '').slice(0, 50)}" cita observação inexistente`); }
  // não guardar o texto da referência: 10+ palavras seguidas da transcrição = cópia
  if (transcriptWords?.length >= 10) {
    const ref = transcriptWords.map(w => fold(w)).filter(Boolean), grams = new Set();
    for (let i = 0; i + 10 <= ref.length; i++) grams.add(ref.slice(i, i + 10).join(' '));
    const blob = fold(JSON.stringify({ ...bp, measured: undefined })).split(' ');
    for (let i = 0; i + 10 <= blob.length; i++) if (grams.has(blob.slice(i, i + 10).join(' '))) fail('VERBATIM_REFERENCE_TEXT', `O blueprint reproduz um trecho da fala da referência ("${blob.slice(i, i + 10).join(' ')}…"). Descreva a função, não copie o texto.`);
  }
}

/* ------------------------------------------------------------ métodos (anexados a ReferenceDirection) */
const blueprintMethods = {
  async blueprintMeasure(pid, input = {}) {
    const { mediaService } = require('../media/media-service');
    const media = (await mediaService.listMedia(pid)).find(m => m.name === input.mediaName);
    if (!media?.video) fail('REFERENCE_NOT_FOUND', 'Importe a referência (arquivo próprio ou obtido de forma autorizada) no projeto primeiro');
    const file = mediaService.resolveMediaFile(pid, media.name);
    let words = null; try { words = require('../vision/media-intelligence-service').mediaIntelligenceService.wordsInRange(pid, media.name, 0, media.duration).map(w => ({ start: w.start, end: w.end, text: w.word })); } catch {}
    const id = uid('rmeas');
    const t0 = Date.now();
    const m = await measureLanguage(file, { duration: media.duration, start: input.start, end: input.end, words, sheetFile: path.join(bpDir(pid, 'measures'), `${id}.jpg`) });
    const rec = { id, mediaName: media.name, at: new Date().toISOString(), ms: Date.now() - t0, transcript: Boolean(words?.length), ...m, audio: m.audio && { ...m.audio, curve: undefined } };
    atomicWriteJsonSync(path.join(bpDir(pid, 'measures'), `${id}.json`), rec);
    return { measure: rec, next: 'Olhe a folha (um quadro por plano) e trechos da referência; escreva observações verificáveis (intervalo ou measure) por dimensão, interpretações com basedOn + confidence e técnicas reutilizáveis (princípio + propósito). Salve com blueprint-save measureId=' + id + '.' };
  },
  getMeasure(pid, id) { const m = readJson(path.join(bpDir(pid, 'measures'), `${String(id).replace(/[^\w-]/g, '')}.json`), null); if (!m) fail('MEASURE_NOT_FOUND', 'Medição não encontrada'); return m; },
  blueprints(pid) {
    const d = bpDir(pid);
    const list = fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => readJson(path.join(d, f), null)).filter(Boolean);
    return { blueprints: list.map(b => ({ id: b.id, name: b.name, version: b.version, provenance: b.provenance, principles: (b.principles || []).length, dimensions: Object.keys(b.dimensions || {}), updatedAt: b.updatedAt })).sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt))) };
  },
  blueprintGet(pid, id) { const b = readJson(path.join(bpDir(pid), `${String(id).replace(/[^\w-]/g, '')}.json`), null); if (!b) fail('BLUEPRINT_NOT_FOUND', 'Blueprint não encontrado'); return b; },
  async blueprintSave(pid, input = {}, actor = {}) {
    const { mediaService, computeFileSha256 } = require('../media/media-service');
    const media = (await mediaService.listMedia(pid)).find(m => m.name === input.mediaName);
    if (!media) fail('REFERENCE_NOT_FOUND', 'mediaName da referência');
    const auth = input.authorization || {};
    if (!AUTH.includes(auth.kind)) fail('AUTHORIZATION_REQUIRED', `authorization.kind: ${AUTH.join(' | ')} — como a referência foi obtida/autorizada. Não baixe vídeos de plataformas sem autorização.`);
    const measured = input.measureId ? this.getMeasure(pid, input.measureId) : null;
    if (measured && measured.mediaName !== media.name) fail('MEASURE_MISMATCH', 'A medição é de outra mídia');
    const bp = { principles: clone(input.principles) || [], dimensions: clone(input.dimensions) || {}, recurring: clone(input.recurring) || [], variations: clone(input.variations) || [], restrictions: clone(input.restrictions) || [] };
    let words = null; try { words = require('../vision/media-intelligence-service').mediaIntelligenceService.wordsInRange(pid, media.name, 0, media.duration).map(w => w.word); } catch {}
    validateBlueprint(bp, measured, media.duration, words);
    const out = {
      id: uid('blueprint'), version: 1, name: str(input.name, 160) || `Linguagem de ${media.name}`, ...bp,
      measured: measured ? { id: measured.id, range: measured.range, montage: measured.montage, music: measured.music, speech: measured.speech, visual: measured.visual, audio: measured.audio && { ...measured.audio, silences: undefined }, windows: measured.windows } : null,
      provenance: { mediaName: media.name, sha256: await computeFileSha256(mediaService.resolveMediaFile(pid, media.name)), duration: media.duration, authorization: { kind: auth.kind, note: str(auth.note, 600), source: str(auth.source, 400) } },
      rights: { doNotCopy: [...DO_NOT_COPY, ...(input.doNotCopy || []).map(x => str(x, 200))], note: 'O blueprint transfere técnicas gerais, não direitos sobre o material da referência.' },
      author: actor.clientName || 'agent', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: []
    };
    if (Buffer.byteLength(stable(out)) > 256 * 1024) fail('BLUEPRINT_TOO_LARGE', 'Blueprint excede 256 KiB');
    atomicWriteJsonSync(path.join(bpDir(pid), `${out.id}.json`), out);
    return { blueprint: out };
  },
  async blueprintUpdate(pid, input = {}, actor = {}) {
    const b = this.blueprintGet(pid, input.blueprintId);
    if (input.expectedVersion !== undefined && input.expectedVersion !== b.version) fail('BLUEPRINT_CONFLICT', `Blueprint na versão ${b.version}`, 409);
    const patch = input.patch || {};
    const next = { ...b };
    for (const k of ['name', 'principles', 'recurring', 'variations', 'restrictions']) if (patch[k] !== undefined) next[k] = clone(patch[k]);
    if (patch.dimensions) next.dimensions = { ...b.dimensions, ...clone(patch.dimensions) };
    if (patch.doNotCopy) next.rights = { ...b.rights, doNotCopy: [...new Set([...DO_NOT_COPY, ...patch.doNotCopy.map(x => str(x, 200))])] };
    let words = null; try { words = require('../vision/media-intelligence-service').mediaIntelligenceService.wordsInRange(pid, b.provenance.mediaName, 0, b.provenance.duration).map(w => w.word); } catch {}
    validateBlueprint(next, b.measured, b.provenance.duration, words);
    next.history = [...(b.history || []), { version: b.version, at: new Date().toISOString(), by: actor.clientName, change: str(input.reason, 300) || Object.keys(patch).join(', ') }].slice(-50);
    next.version = b.version + 1; next.updatedAt = new Date().toISOString();
    atomicWriteJsonSync(path.join(bpDir(pid), `${b.id}.json`), next);
    return { blueprint: next };
  },
  blueprintDelete(pid, input = {}) {
    const b = this.blueprintGet(pid, input.blueprintId);
    fs.rmSync(path.join(bpDir(pid), `${b.id}.json`), { force: true });
    return { deleted: b.id };
  },
  /** Metas de adaptação: características escolhidas × modo → números com tolerância + princípios para reinterpretar. */
  adaptation(b, mode, features) {
    if (!(mode in MODES)) fail('INVALID_MODE', `mode: ${Object.keys(MODES).join(' | ')}`);
    const feats = (features && features.length ? features : Object.keys(FEATURES)).filter(f => f in FEATURES);
    if (!feats.length) fail('INVALID_FEATURES', `features: ${Object.keys(FEATURES).join(', ')}`);
    const tol = MODES[mode], M = b.measured || {}, targets = {}, range = (v, extra = 0) => [r2(v * (1 - tol - extra)), r2(v * (1 + tol + extra))];
    if (tol !== null) {
      if (feats.includes('rhythm') && M.montage?.shotSeconds) targets.rhythm = { shotMedianSeconds: range(M.montage.shotSeconds.median), cutsPerMinute: range(M.montage.cutsPerMinute.body || M.montage.cutsPerMinute.all), longestShotMax: r2(M.montage.shotSeconds.p90 * (1.5 + tol)) };
      if ((feats.includes('camera') || feats.includes('animation')) && M.visual?.movement) targets.movement = { movingShotShare: [r2(Math.max(0, M.visual.movement.movingShotShare - tol)), r2(Math.min(1, M.visual.movement.movingShotShare + tol))] };
      if (feats.includes('color') && M.visual?.color) targets.color = { lumaMean: range(M.visual.color.lumaMean), contrastMean: range(M.visual.color.contrastMean), saturationMean: range(M.visual.color.saturationMean, 0.1), warmth: M.visual.color.warmthMean > 8 ? 'quente' : M.visual.color.warmthMean < -8 ? 'fria' : 'neutra', note: 'Temperatura/peso, não a paleta: crie a identidade de cor do NOVO conteúdo dentro desta família.' };
      if (feats.includes('audio') && M.audio) targets.audio = { silenceShare: [r2(Math.max(0, M.audio.silenceShare - tol / 2)), r2(Math.min(1, M.audio.silenceShare + tol / 2))], musicPulse: M.music?.pulse ?? null, cutsOnBeat: M.music?.cutsOnBeat?.share ?? null, lufs: M.audio.lufs };
    }
    const principles = [];
    const dimsFor = new Set(feats.map(f => FEATURES[f]));
    for (const dname of dimsFor) {
      const d = b.dimensions?.[dname]; if (!d) continue;
      for (const t of d.techniques || []) principles.push({ dimension: dname, principle: t.principle, purpose: t.purpose, transferableWhen: t.transferableWhen, notFor: t.notFor });
      for (const i of d.interpretations || []) principles.push({ dimension: dname, interpretation: i.claim, confidence: i.confidence, basedOn: i.basedOn });
    }
    for (const p of b.principles || []) principles.push({ dimension: 'global', principle: p.text, purpose: p.purpose });
    const guidance = { 'follow-language': 'Siga as características selecionadas dentro das tolerâncias, com o SEU material: mesmo tipo de ritmo/movimento/densidade, nunca as mesmas cenas, textos, trilha ou metáforas.', adapt: 'Use as decisões da referência como ponto de partida e reinterprete-as para a nova narrativa e o material disponível; tolerâncias largas.', free: 'Sem metas numéricas: entenda por que a referência funciona (princípios) e desenvolva uma abordagem própria.' }[mode];
    return { blueprintId: b.id, name: b.name, mode, features: feats, tolerance: tol, targets, principles: principles.slice(0, 80), doNotCopy: b.rights?.doNotCopy || DO_NOT_COPY, guidance, lowConfidence: principles.filter(p => p.confidence !== undefined && p.confidence < 0.5).length };
  },
  adapt(pid, input = {}, actor = {}) {
    const b = this.blueprintGet(pid, input.blueprintId);
    const ad = this.adaptation(b, input.mode || 'adapt', input.features);
    const ap = require('../production/autonomous-production').autonomousProduction;
    const run = ap.active(pid);
    if (run) {
      run.reference = { ...ad, attachedAt: new Date().toISOString(), attachedBy: actor.clientName };
      run.referenceHistory = [...(run.referenceHistory || []), { at: run.reference.attachedAt, by: actor.clientName, blueprintId: b.id, mode: ad.mode, features: ad.features, action: 'attach' }].slice(-40);
      ap.save(run, { by: actor.clientName, change: `referência ${b.id} (${ad.mode})` });
    } else atomicWriteJsonSync(path.join(bpDir(pid), 'adaptation.json'), { ...ad, attachedAt: new Date().toISOString() });
    return { adaptation: ad, attachedTo: run ? run.id : 'project', next: 'Planeje o vídeo com estas metas/princípios (creative_production plan). A edição precisa de identidade própria: registre nas decisões (evidence kind=reference) qual princípio guiou cada escolha.' };
  },
  detach(pid, input = {}, actor = {}) {
    const ap = require('../production/autonomous-production').autonomousProduction;
    const run = ap.active(pid);
    if (run?.reference) {
      run.referenceHistory = [...(run.referenceHistory || []), { at: new Date().toISOString(), by: actor.clientName, blueprintId: run.reference.blueprintId, action: 'detach', reason: str(input.reason, 300) }].slice(-40);
      run.reference = null; ap.save(run, { by: actor.clientName, change: 'referência removida' });
    }
    fs.rmSync(path.join(bpDir(pid), 'adaptation.json'), { force: true });
    return { detached: true, note: 'A influência da referência foi removida do plano. Decisões já aplicadas continuam na timeline; revise as que citam kind=reference.' };
  },
  /** Referência × resultado com o MESMO medidor, por característica selecionada. */
  async compareResult(pid, input = {}) {
    const b = this.blueprintGet(pid, input.blueprintId);
    const run = require('../production/autonomous-production').autonomousProduction.active(pid);
    const ad = run?.reference?.blueprintId === b.id ? run.reference : this.adaptation(b, input.mode || 'adapt', input.features);
    let file = null;
    if (input.observationId) file = require('../review/perceptual-review').perceptualReview.get(pid, input.observationId).video;
    else if (input.jobId) { const j = require('../export/render-service').renderService.getJob(String(input.jobId)); if (!j || j.projectId !== pid || j.status !== 'completed') fail('JOB_NOT_FOUND', 'Export concluído deste projeto'); file = j.outputPath; }
    else if (input.mediaName) file = require('../media/media-service').mediaService.resolveMediaFile(pid, input.mediaName);
    if (!file || !fs.existsSync(file)) fail('RESULT_REQUIRED', 'observationId (trecho renderizado), jobId (export) ou mediaName');
    const dur = await probeDuration(file);
    const res = await measureLanguage(file, { duration: dur, start: input.start, end: input.end }); if (res.audio) delete res.audio.curve;
    const M = b.measured || {}, rows = [];
    const row = (feature, metric, ref, result, target) => rows.push({ feature, metric, reference: ref, result, target: target || null, within: Array.isArray(target) && result != null ? result >= target[0] && result <= target[1] : null });
    if (ad.features.includes('rhythm')) { row('rhythm', 'shotMedianSeconds', M.montage?.shotSeconds?.median, res.montage?.shotSeconds?.median, ad.targets.rhythm?.shotMedianSeconds); row('rhythm', 'cutsPerMinute', M.montage?.cutsPerMinute?.body ?? M.montage?.cutsPerMinute?.all, res.montage?.cutsPerMinute?.body ?? res.montage?.cutsPerMinute?.all, ad.targets.rhythm?.cutsPerMinute); }
    if (ad.features.includes('camera') || ad.features.includes('animation')) row('movement', 'movingShotShare', M.visual?.movement?.movingShotShare, res.visual?.movement?.movingShotShare, ad.targets.movement?.movingShotShare);
    if (ad.features.includes('color')) { row('color', 'lumaMean', M.visual?.color?.lumaMean, res.visual?.color?.lumaMean, ad.targets.color?.lumaMean); row('color', 'contrastMean', M.visual?.color?.contrastMean, res.visual?.color?.contrastMean, ad.targets.color?.contrastMean); row('color', 'saturationMean', M.visual?.color?.saturationMean, res.visual?.color?.saturationMean, ad.targets.color?.saturationMean); }
    if (ad.features.includes('audio')) { row('audio', 'silenceShare', M.audio?.silenceShare, res.audio?.silenceShare, ad.targets.audio?.silenceShare); row('audio', 'lufs', M.audio?.lufs, res.audio?.lufs, null); }
    return { blueprintId: b.id, mode: ad.mode, features: ad.features, rows, result: { range: res.range, montage: res.montage, visual: res.visual, audio: res.audio && { ...res.audio, silences: undefined } },
      note: 'Comparação de FORMA (ritmo, movimento, cor, som) com o mesmo medidor. Não mede semelhança editorial nem qualidade; "within" só diz se a característica escolhida ficou na faixa do modo. Qualidade = avaliação do modelo/humano com evidência.' };
  }
};
async function probeDuration(file) { const r = await runTool(ffmpeg(), ['-hide_banner', '-i', file]); const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(String(r.stderr)); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : 0; }

module.exports = { blueprintMethods, measureLanguage, audioOf, validateBlueprint, DIMENSIONS, FEATURES, MODES };
