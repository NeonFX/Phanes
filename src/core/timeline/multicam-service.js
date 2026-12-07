'use strict';
/**
 * Multicam: várias câmeras (e um som externo) da mesma cena viram um grupo sincronizado, e a edição passa a ser
 * escolher qual câmera aparece em cada trecho.
 *
 * O grupo fica em timeline.multicams[id] (ângulos com o deslocamento de cada mídia em relação à primeira). Na
 * timeline os trechos são clipes de vídeo comuns marcados com clip.multicam: trocar de câmera (operação
 * switchAngle) troca a mídia e o inPoint mantendo o instante da cena. Por isso preview, exportação, cor, efeitos e
 * cortes funcionam sem nada especial, e desfazer o grupo deixa os clipes como estão.
 *
 * A sincronia é pelo som: o envelope de ataques de cada mídia (200 medidas por segundo) é comparado por correlação
 * cruzada. Sem som em comum, vale a posição dos clipes na timeline (ou o começo das mídias).
 */
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');

const RATE = 200;          // medidas do envelope por segundo (5 ms)
const DECODE_RATE = 4000;  // Hz do áudio decodificado para o envelope
const MAX_SECONDS = 2400;  // analisa até 40 min de cada mídia
const MIN_SCORE = 6;       // pico da correlação, em desvios-padrão, para aceitar a sincronia

function fail(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status, statusCode: status });
}

/** Envelope de ataques do som de um arquivo (Float64Array a RATE por segundo), ou null sem som. */
function envelopeOfFile(filePath) {
  const { getToolCapabilities } = require('../../integrations/tool-locator');
  const caps = getToolCapabilities();
  if (!caps.ffmpeg.available) return Promise.reject(fail('FFmpeg não disponível para sincronizar pelo som', 'FFMPEG_MISSING', 500));
  const win = DECODE_RATE / RATE;
  return new Promise(resolve => {
    const proc = spawn(caps.ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-t', String(MAX_SECONDS), '-i', filePath, '-vn', '-ac', '1', '-ar', String(DECODE_RATE), '-f', 's16le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const energy = [];
    let rest = Buffer.alloc(0), acc = 0, n = 0;
    proc.stdout.on('data', chunk => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const total = buf.length >> 1;
      for (let i = 0; i < total; i++) {
        const v = buf.readInt16LE(i * 2) / 32768;
        acc += v * v;
        if (++n >= win) { energy.push(Math.log10(1e-6 + Math.sqrt(acc / n))); acc = 0; n = 0; }
      }
      rest = buf.subarray(total * 2);
    });
    proc.on('error', () => resolve(null));
    proc.on('close', () => resolve(energy.length > RATE ? onsets(energy) : null));
  });
}

/** Ataques (subidas do volume), com média zero: é o que duas gravações da mesma cena têm em comum. */
function onsets(energy) {
  const out = new Float64Array(energy.length);
  let sum = 0;
  for (let i = 1; i < energy.length; i++) { const d = energy[i] - energy[i - 1]; out[i] = d > 0 ? d : 0; sum += out[i]; }
  const mean = sum / energy.length;
  let any = 0;
  for (let i = 0; i < out.length; i++) { out[i] -= mean; any += out[i] * out[i]; }
  return any > 1e-9 ? out : null;
}

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? -2 : 2) * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/**
 * Atraso de b em relação a a, em segundos: o que acontece em t na mídia a acontece em t + lag na mídia b.
 * `score` é o pico da correlação em desvios-padrão; `ok` diz se dá para confiar.
 */
function alignEnvelopes(a, b) {
  if (!a || !b) return { ok: false, lag: 0, score: 0 };
  let size = 1;
  while (size < a.length + b.length) size <<= 1;
  const ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
  ar.set(a); br.set(b);
  fft(ar, ai, false); fft(br, bi, false);
  for (let i = 0; i < size; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i], im = ar[i] * bi[i] - ai[i] * br[i];
    ar[i] = r; ai[i] = im;
  }
  fft(ar, ai, true);
  // só atrasos em que as duas gravações se sobrepõem por um trecho que valha a comparação
  const need = Math.min(10 * RATE, Math.floor(Math.min(a.length, b.length) / 2));
  const lo = -(a.length - need), hi = b.length - need;
  const at = lag => ar[(lag + size) % size];
  let best = lo, peak = -Infinity, sum = 0, sq = 0, count = 0;
  for (let lag = lo; lag <= hi; lag++) { const v = at(lag); sum += v; sq += v * v; count++; if (v > peak) { peak = v; best = lag; } }
  const mean = sum / count, std = Math.sqrt(Math.max(1e-18, sq / count - mean * mean));
  let second = -Infinity;
  for (let lag = lo; lag <= hi; lag++) if (Math.abs(lag - best) > RATE / 4) { const v = at(lag); if (v > second) second = v; }
  const score = (peak - mean) / std;
  // interpolação parabólica: precisão abaixo de uma medida (5 ms)
  let frac = 0;
  if (best > lo && best < hi) { const y0 = at(best - 1), y1 = peak, y2 = at(best + 1), den = y0 - 2 * y1 + y2; if (Math.abs(den) > 1e-12) frac = Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / den)); }
  const ok = score >= MIN_SCORE && (second <= 0 || peak / second >= 1.15);
  return { ok, lag: Math.round((best + frac) / RATE * 1000) / 1000, score: Math.round(score * 10) / 10 };
}

const plain = c => !c.speedRamp && !c.reversedFrom && !c.freeze && Math.abs((Number(c.speed) || 1) - 1) < 1e-6;

/**
 * Cria o multicam. `clipIds`: clipes já na timeline (as câmeras, empilhadas em faixas, e o som externo);
 * `medias`: mídias da biblioteca (sem clipIds, a primeira entra na faixa principal). `sync`: 'audio' (padrão; cai
 * para a posição quando o som não bate), 'position' ou 'start'. `audio`: 'follow', ou a câmera que dá o som.
 */
async function createMulticam(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine, mediaService } = require('../index');
  const { uid } = require('../lib/ids');
  const tl = timelineEngine.getTimeline(pid);
  const medias = await mediaService.listMedia(pid);
  const infoOf = name => medias.find(m => m.name === name) || null;
  const want = ['audio', 'position', 'start'].includes(opts.sync) ? opts.sync : 'audio';

  const ids = new Set((Array.isArray(opts.clipIds) ? opts.clipIds : []).map(String));
  const picked = (tl.clips || []).filter(c => ids.has(c.id) && !(c.linkedTo && ids.has(c.linkedTo)));
  const entries = []; // { mediaName, video, clip?, pos? }
  const add = (mediaName, clip) => {
    const info = infoOf(mediaName);
    if (!info) throw fail(`Mídia não encontrada: ${mediaName}`, 'MEDIA_NOT_FOUND', 404);
    if (info.isImage) throw fail(`"${mediaName}" é uma imagem: o multicam usa vídeos (e um som externo)`, 'MULTICAM_INVALID');
    if (entries.some(e => e.mediaName === info.name)) return;
    const video = Boolean(info.video) && !(clip && clip.type === 'audio');
    entries.push({ mediaName: info.name, video, clip: clip || null, info });
  };
  for (const c of picked) {
    if (c.compound || !c.mediaName || (c.type !== 'media' && c.type !== 'audio')) throw fail('Selecione só os clipes das câmeras (e o som externo, se houver)', 'MULTICAM_INVALID');
    if (c.multicam) throw fail('Um dos clipes já faz parte de um multicam', 'MULTICAM_INVALID');
    if (!plain(c)) throw fail('Volte a velocidade dos clipes para 1× (sem rampa, congelamento ou inversão) antes de criar o multicam', 'MULTICAM_INVALID');
  }
  // a câmera de referência: o clipe de vídeo da faixa principal, senão o que começa primeiro
  const videoClips = picked.filter(c => c.type === 'media' && infoOf(c.mediaName)?.video).sort((a, b) => (a.trackId === 'v1' ? 0 : 1) - (b.trackId === 'v1' ? 0 : 1) || a.start - b.start);
  let ref = videoClips[0] || null;
  if (ref) add(ref.mediaName, ref);
  for (const c of videoClips.slice(1)) add(c.mediaName, c);
  const extra = (Array.isArray(opts.medias) ? opts.medias : []).map(String).filter(Boolean);
  if (!ref) {
    const first = extra.find(n => infoOf(n)?.video);
    if (!first) throw fail('O multicam precisa de pelo menos um vídeo', 'MULTICAM_INVALID');
    add(first, null);
  }
  for (const n of extra) if (infoOf(n)?.video) add(n, null);
  for (const c of picked.filter(c => !videoClips.includes(c))) add(c.mediaName, c);
  for (const n of extra) add(n, null);
  const { MULTICAM_ANGLES } = require('./timeline-ops-ext');
  if (entries.length > MULTICAM_ANGLES) throw fail(`Um multicam guarda até ${MULTICAM_ANGLES} mídias`, 'MULTICAM_INVALID');
  if (entries.length < 2) throw fail('Escolha pelo menos duas mídias diferentes (duas câmeras, ou uma câmera e o som externo)', 'MULTICAM_INVALID');

  // posição de cada mídia em relação à referência, pelo lugar dos clipes na timeline
  const refPos = ref ? (Number(ref.inPoint) || 0) - ref.start : 0;
  for (const e of entries) e.pos = e.clip ? (Number(e.clip.inPoint) || 0) - e.clip.start - refPos : null;
  const head = entries[0];
  head.pos = 0;

  if (want === 'audio') {
    for (const e of entries) e.env = e.info.audio ? await envelopeOfFile(mediaService.resolveMediaFile(pid, e.mediaName)).catch(() => null) : null;
  }
  const anchor = head.env ? head : entries.find(e => e.env) || null;
  for (const e of entries) {
    e.offset = 0; e.synced = 'start'; e.score = null;
    if (e === head) { e.synced = want === 'audio' && head.env ? 'audio' : want; continue; }
    if (want === 'start') continue;
    if (e.pos !== null) { e.offset = e.pos; e.synced = 'position'; }
    if (want !== 'audio' || !e.env || !anchor || e === anchor) continue;
    const r = alignEnvelopes(anchor.env, e.env);
    e.score = r.score;
    if (!r.ok) continue;
    // sincronizado com a referência, ou com outra câmera que tem som (e essa fica pela posição dela)
    if (anchor === head) { e.offset = r.lag; e.synced = 'audio'; }
    else if (anchor.pos !== null) { e.offset = anchor.pos + r.lag; e.synced = 'audio'; }
  }

  const ops = [];
  let clipId = ref?.id;
  if (!ref) {
    clipId = uid('clip');
    const at = Number.isFinite(Number(opts.at)) ? Math.max(0, Number(opts.at)) : undefined;
    ops.push({ type: 'addClip', clipId, mediaName: head.mediaName, trackId: opts.trackId || 'v1', start: at ?? 'end', duration: head.info.duration, ...(at !== undefined ? { edit: 'insert' } : {}) });
  }
  const multicamId = uid('mc');
  const audio = opts.audio === undefined || opts.audio === null || opts.audio === 'auto' || opts.audio === '' ? undefined : String(opts.audio);
  ops.push({
    type: 'createMulticam', clipId, multicamId, name: opts.name, audio,
    removeClipIds: picked.filter(c => c.id !== clipId).map(c => c.id),
    angles: entries.map(e => ({ mediaName: e.mediaName, video: e.video, mediaDuration: e.info.duration, mediaWidth: e.info.width, mediaHeight: e.info.height, offset: e.offset, synced: e.synced }))
  });
  const res = timelineEngine.applyOperations(pid, ops, { client, summary: 'Criar multicam', expectedRevision: opts.expectedRevision });
  const timeline = res.timeline || timelineEngine.getTimeline(pid);
  const mc = timeline.multicams?.[multicamId];
  // O visor mostra todas as câmeras ao mesmo tempo: com os originais, cada busca decodifica vários arquivos pesados
  // e o monitor espera junto (medido: 95 ms contra 30 ms com proxy nas três). Todo ângulo ganha o arquivo leve,
  // menos o que já é pequeno e tem quadro-chave a cada segundo. A câmera que abre o trecho vai para a frente da fila.
  for (const e of entries) {
    if (!e.video) continue;
    try { mediaService.ensureAngleProxy(pid, e.mediaName, { priority: e === entries[0] }); } catch {}
  }
  return {
    multicamId, clipId, audio: mc?.audio,
    angles: (mc?.angles || []).map((a, i) => ({ id: a.id, name: a.name, mediaName: a.mediaName, video: a.video, offset: a.offset, synced: a.synced, score: entries[i]?.score ?? null })),
    unsynced: (mc?.angles || []).filter(a => a.synced !== 'audio').map(a => a.name),
    summary: res.summaries?.[res.summaries.length - 1], timeline
  };
}

/** Resumo para agentes e para a interface: câmeras de cada grupo e os trechos que cada uma ocupa. */
function describeMulticams(tl) {
  return Object.values(tl.multicams || {}).map(mc => ({
    id: mc.id, name: mc.name, audio: mc.audio,
    angles: mc.angles.map(a => ({ id: a.id, name: a.name, mediaName: a.mediaName, video: a.video, offset: a.offset, synced: a.synced, duration: a.mediaDuration })),
    pieces: (tl.clips || []).filter(c => c.multicam?.id === mc.id && !c.multicam.audio).sort((a, b) => a.start - b.start).map(c => ({ clipId: c.id, angle: c.multicam.angle, start: c.start, duration: c.duration }))
  }));
}

module.exports = { createMulticam, describeMulticams, envelopeOfFile, alignEnvelopes, onsets, RATE };
