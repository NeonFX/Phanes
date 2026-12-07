'use strict';
/**
 * Multicam automático: corta para a câmera de quem está falando.
 *
 * Dois sinais, na ordem em que são confiáveis:
 *   VOLUME   — cada câmera (ou microfone ligado a uma câmera) ouve mais alto a pessoa que está perto dela.
 *              Compara-se, a cada 50 ms, o nível de voz de cada fonte em relação ao "alto normal" dela mesma
 *              (percentil 90): quem está mais perto do próprio teto é quem fala. Não precisa de modelo.
 *   FALANTES — quando as câmeras ouvem o mesmo som (um gravador só, microfones à mesma distância) o volume
 *              não decide. Aí valem os turnos de fala já detectados (speaker-turns) e falta saber qual câmera
 *              mostra cada pessoa: vem informado (map) ou do movimento da boca em cada câmera.
 *
 * Dos instantes decididos saem os planos: trocas curtas demais são absorvidas (ou viram o plano aberto, se
 * houver um), o corte entra um pouco antes da fala, e cada plano só usa a câmera onde ela tem imagem.
 * Aplicar são operações comuns (split + switchAngle) numa transação: desfaz de uma vez, e os trechos seguem
 * editáveis como qualquer corte de multicam.
 *
 * Limites declarados: fala sobreposta fica com quem está mais alto; câmeras que ouvem o mesmo som precisam
 * de vozes distinguíveis; trechos com velocidade alterada ficam como estão.
 */
// FFmpeg de análise: o processo nasce fora da thread principal (ver lib/off-thread-spawn)
const { spawnTool: spawn } = require('../lib/off-thread-spawn');

const BIN = 0.05;      // segundos por medida de nível
const RATE = 8000;     // Hz do áudio decodificado (a voz cabe)
const MARGIN_DB = 3;   // vantagem mínima da fonte vencedora
const SPEECH_DB = -15; // até quanto abaixo do próprio teto ainda é fala
const MIN_DECIDED = 0.6;

const r3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
const fin = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status, statusCode: status });

/** Nível de voz de um arquivo em dB, uma medida a cada BIN (Float32Array), ou null sem som. */
function levelsOfFile(filePath) {
  const { getToolCapabilities } = require('../../integrations/tool-locator');
  const caps = getToolCapabilities();
  if (!caps.ffmpeg.available) return Promise.reject(fail('FFMPEG_MISSING', 'FFmpeg não disponível para medir o som das câmeras', 500));
  const win = Math.round(RATE * BIN);
  return new Promise(resolve => {
    const proc = spawn(caps.ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', filePath, '-vn', '-map', '0:a:0?', '-af', 'highpass=f=150,lowpass=f=3800', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const out = [];
    let rest = Buffer.alloc(0), acc = 0, n = 0;
    proc.stdout.on('data', chunk => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const total = buf.length >> 1;
      for (let i = 0; i < total; i++) {
        const v = buf.readInt16LE(i * 2) / 32768;
        acc += v * v;
        if (++n >= win) { out.push(acc / n); acc = 0; n = 0; }
      }
      rest = buf.subarray(total * 2);
    });
    proc.on('error', () => resolve(null));
    proc.on('close', () => resolve(out.length > 2 / BIN ? smoothDb(out) : null));
  });
}

/** Potência por medida → dB com média móvel de 0,4 s (uma sílaba fraca não derruba a fala). */
function smoothDb(power) {
  const half = Math.round(0.2 / BIN), n = power.length, pre = new Float64Array(n + 1), out = new Float32Array(n);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + power[i];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - half), b = Math.min(n, i + half + 1); out[i] = 10 * Math.log10(1e-10 + (pre[b] - pre[a]) / (b - a)); }
  return out;
}

const percentile = (sorted, p) => sorted[Math.max(0, Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p)))];

/**
 * Decide por volume. sources: [{ target (id da câmera que aparece), levels (dB por BIN), offset (s) }];
 * a cena vai de t0 a t1 (tempo da câmera de referência). Devolve want[i] = câmera ou null, por BIN.
 */
function decideByLevel(sources, t0, t1) {
  const bins = Math.max(0, Math.round((t1 - t0) / BIN));
  const refs = sources.map(s => {
    const all = Array.from(s.levels).sort((a, b) => a - b);
    const floor = percentile(all, 0.1);
    const active = all.filter(v => v > floor + 6);
    return active.length > 10 ? percentile(active, 0.9) : percentile(all, 0.95);
  });
  const want = new Array(bins).fill(null);
  let speech = 0, decided = 0, compared = 0;
  for (let i = 0; i < bins; i++) {
    const t = t0 + i * BIN;
    const best = new Map(); // câmera → melhor nível relativo entre as fontes dela
    for (let k = 0; k < sources.length; k++) {
      const idx = Math.round((t + sources[k].offset) / BIN);
      if (idx < 0 || idx >= sources[k].levels.length) continue;
      const z = sources[k].levels[idx] - refs[k];
      if (!best.has(sources[k].target) || z > best.get(sources[k].target)) best.set(sources[k].target, z);
    }
    const rank = [...best.entries()].sort((a, b) => b[1] - a[1]);
    if (!rank.length || rank[0][1] < SPEECH_DB) continue;
    speech++;
    // uma câmera só cobrindo o instante não diz quem fala
    if (rank.length < 2) continue;
    compared++;
    if (rank[0][1] - rank[1][1] < MARGIN_DB) continue;
    want[i] = rank[0][0];
    decided++;
  }
  return { want, speech, compared, decided, ratio: compared ? r3(decided / compared) : 0 };
}

/** Decide pelos turnos de fala: turns [{ start, end, speaker }] no tempo da mídia de som (offset dela), map falante → câmera. */
function decideByTurns(turns, map, srcOffset, t0, t1) {
  const bins = Math.max(0, Math.round((t1 - t0) / BIN));
  const want = new Array(bins).fill(null);
  let decided = 0;
  for (const t of turns) {
    const cam = map[t.speaker];
    if (!cam) continue;
    const a = Math.max(0, Math.round((t.start - srcOffset - t0) / BIN)), b = Math.min(bins, Math.round((t.end - srcOffset - t0) / BIN));
    for (let i = a; i < b; i++) { if (want[i] === null) decided++; want[i] = cam; }
  }
  return { want, decided, speech: decided, ratio: 1 };
}

/**
 * Dos instantes decididos para planos [{ start, end, angle }] (tempo da cena).
 * minShot: plano mínimo; lead: quanto o corte antecipa a fala; wide: câmera do plano aberto para trocas rápidas.
 */
function shotsFrom(want, t0, { minShot = 1.5, lead = 0.15, wide = null, blip = 0.4 } = {}) {
  const first = want.find(v => v !== null);
  if (first === undefined) return [];
  let runs = [];
  let cur = first;
  for (let i = 0; i < want.length; i++) {
    if (want[i] !== null) cur = want[i]; // silêncio e instantes indecisos ficam com quem falava
    const last = runs[runs.length - 1];
    if (last && last.angle === cur) last.b = i + 1; else runs.push({ a: i, b: i + 1, angle: cur });
  }
  const join = list => list.reduce((out, r) => { const p = out[out.length - 1]; if (p && p.angle === r.angle) p.b = r.b; else out.push({ ...r }); return out; }, []);
  const absorb = (list, minBins) => {
    // do mais curto para o mais longo: cada plano curto vai para o vizinho (o anterior; o primeiro, para o seguinte)
    for (;;) {
      let pick = -1;
      for (let i = 0; i < list.length; i++) if (list[i].b - list[i].a < minBins && (pick < 0 || list[i].b - list[i].a < list[pick].b - list[pick].a)) pick = i;
      if (pick < 0 || list.length < 2) return list;
      const to = pick > 0 ? pick - 1 : 1;
      list[pick].angle = list[to].angle;
      list = join(list);
    }
  };
  // 1) estalos: uma troca que dura menos que `blip` é ruído (tosse, "uhum"), não uma fala
  runs = absorb(runs, Math.round(blip / BIN));
  // 2) planos curtos: uma sequência de trocas rápidas vira o plano aberto (se houver); o que sobrar curto é absorvido
  const minBins = Math.round(minShot / BIN);
  if (wide) runs = join(runs.map(r => (r.b - r.a < minBins ? { ...r, angle: wide } : r)));
  runs = absorb(runs, minBins);
  const leadBins = Math.round(lead / BIN);
  return runs.map((r, i) => ({ start: r3(t0 + Math.max(0, i ? r.a - leadBins : r.a) * BIN), end: r3(t0 + (i < runs.length - 1 ? Math.max(0, r.b - leadBins) : r.b) * BIN), angle: r.angle }))
    .filter(s => s.end > s.start);
}

/** Qual câmera mostra cada falante, pelo movimento da boca. acts: uma série por câmera, no tempo dos turnos. */
function mapByMouth(turns, speakers, acts, fps, cameras) {
  const { matchSeats } = require('../speech/speaker-turns');
  const numeric = turns.map(t => ({ start: t.start, end: t.end, speaker: speakers.indexOf(t.speaker) })).filter(t => t.speaker >= 0);
  const m = matchSeats(numeric, speakers.length, acts, fps);
  const map = {};
  speakers.forEach((id, j) => { if (m.map[j] >= 0) map[id] = cameras[m.map[j]]; });
  return { map, margin: m.margin, agreement: m.agreement };
}

const angleOf = (mc, ref) => {
  if (ref === undefined || ref === null || ref === '') return null;
  const key = String(ref).trim().toLowerCase();
  return mc.angles.find(a => a.id === key) || mc.angles.find(a => String(a.name || '').toLowerCase() === key) || (/^\d+$/.test(key) ? mc.angles.filter(a => a.video)[Number(key) - 1] : null) || null;
};
const plain = c => !c.speedRamp && !c.reversedFrom && !c.freeze && Math.abs((Number(c.speed) || 1) - 1) < 1e-6;

/** Movimento da boca de uma câmera ao longo da mídia dela (o assento mais ativo a cada instante). */
async function mouthSeries(pid, angle, info) {
  const st = require('../speech/speaker-turns');
  const { mediaService } = require('../media/media-service');
  const file = mediaService.resolveMediaFile(pid, angle.mediaName);
  const total = fin(info?.duration, angle.mediaDuration);
  const times = Array.from({ length: 12 }, (_, i) => r3(total * (i + 0.5) / 12));
  const det = await require('../vision/visual-framing').detectFacesInMedia(pid, file, times, { width: info?.width, height: info?.height });
  if (!det.available) throw fail('FACES_UNAVAILABLE', 'O detector de rosto não está instalado: informe em map qual câmera mostra cada pessoa (ex.: { S1: "a1", S2: "a2" }).');
  const seats = st.seatsFrom(det.faces);
  if (!seats.length) return { fps: 10, series: null };
  const mm = await st.mouthMotion(file, seats, {});
  const act = st.activity(mm);
  const n = Math.max(...act.map(a => a.length));
  const series = new Float32Array(n);
  for (let i = 0; i < n; i++) { let top = 0; for (const a of act) if (a[i] > top) top = a[i]; series[i] = top; }
  return { fps: mm.fps, series };
}

/**
 * Planeja (e aplica) o corte automático de um multicam.
 * opts: multicamId | clipId; method auto|level|speakers; minShot (s); lead (s); wide (câmera do plano aberto);
 * map (falante → câmera: { S1: 'a1' }; ou microfone → câmera: { a3: 'a1' }); clipIds (só estes trechos); dryRun.
 */
async function autoSwitch(pid, opts = {}, { client = 'editor' } = {}) {
  const { timelineEngine, mediaService } = require('../index');
  const { uid } = require('../lib/ids');
  const tl = timelineEngine.getTimeline(pid);
  const groupId = opts.multicamId || (tl.clips || []).find(c => c.id === opts.clipId)?.multicam?.id;
  const mc = groupId ? tl.multicams?.[groupId] : Object.values(tl.multicams || {})[0];
  if (!mc) throw fail('MULTICAM_NOT_FOUND', 'Multicam não encontrado: crie o grupo antes (as câmeras sincronizadas).', 404);
  const medias = await mediaService.listMedia(pid);
  const infoOf = a => medias.find(m => m.name === a.mediaName) || null;
  const wide = opts.wide ? angleOf(mc, opts.wide) : null;
  if (opts.wide && (!wide || !wide.video)) throw fail('INVALID_ARGUMENT', `Plano aberto: câmera não encontrada (${opts.wide})`);
  const cams = mc.angles.filter(a => a.video && a.id !== wide?.id);
  if (cams.length < 2) throw fail('MULTICAM_INVALID', 'O corte automático precisa de pelo menos duas câmeras de pessoas (além do plano aberto, se houver).');
  const only = Array.isArray(opts.clipIds) && opts.clipIds.length ? new Set(opts.clipIds.map(String)) : null;
  const locked = new Set((tl.tracks || []).filter(t => t.locked).map(t => t.id));
  const all = (tl.clips || []).filter(c => c.multicam?.id === mc.id && !c.multicam.audio).sort((a, b) => a.start - b.start);
  const pieces = all.filter(c => (!only || only.has(c.id)) && plain(c) && !locked.has(c.trackId) && angleOf(mc, c.multicam.angle));
  if (!pieces.length) throw fail('MULTICAM_INVALID', 'Não há trechos deste multicam para cortar (faixa travada ou velocidade alterada).');
  const scene = c => fin(c.inPoint) - angleOf(mc, c.multicam.angle).offset; // instante da cena no começo do trecho
  const t0 = Math.min(...pieces.map(scene)), t1 = Math.max(...pieces.map(c => scene(c) + c.duration));
  const userMap = opts.map && typeof opts.map === 'object' ? opts.map : {};
  const want0 = ['auto', 'level', 'speakers'].includes(opts.method) ? opts.method : 'auto';
  const notes = [];
  let decision = null, method = null, map = null;

  // ---- 1) pelo volume: câmeras com som próprio e microfones ligados a uma câmera
  if (want0 !== 'speakers') {
    const sources = [];
    for (const a of mc.angles) {
      if (a.id === wide?.id || !infoOf(a)?.audio) continue;
      const target = a.video ? a : angleOf(mc, userMap[a.id]);
      if (!target || !target.video || target.id === wide?.id) continue;
      const levels = await levelsOfFile(mediaService.resolveMediaFile(pid, a.mediaName));
      if (levels) sources.push({ target: target.id, levels, offset: a.offset });
    }
    if (new Set(sources.map(s => s.target)).size >= 2) {
      const d = decideByLevel(sources, t0, t1);
      if (d.speech > 1 / BIN && !d.compared) return { multicamId: mc.id, method: 'level', decided: 0, cuts: 0, shots: [], applied: false, note: 'Só uma câmera gravava nestes trechos: não há para onde cortar.' };
      if (d.speech > 1 / BIN && (d.ratio >= MIN_DECIDED || want0 === 'level')) { decision = d; method = 'level'; }
      else notes.push(`O volume das câmeras não separa quem fala (decidiu ${Math.round(d.ratio * 100)}% da fala): elas ouvem praticamente o mesmo som.`);
    } else if (want0 === 'level') throw fail('MULTICAM_AUTO_UNDECIDED', 'Para cortar pelo volume, pelo menos duas câmeras precisam ter som próprio (ou informe em map qual microfone é de qual câmera).');
    if (want0 === 'level' && !decision) throw fail('MULTICAM_AUTO_UNDECIDED', 'Não há fala suficiente no som das câmeras para decidir os cortes.');
  }

  // ---- 2) pelos turnos de fala: quem fala (voz) e qual câmera mostra cada pessoa
  if (!decision) {
    const { speakerTurns } = require('../speech/speaker-turns');
    const src = (mc.audio !== 'follow' && angleOf(mc, mc.audio)) || mc.angles.find(a => infoOf(a)?.audio);
    if (!src || !infoOf(src)?.audio) throw fail('MULTICAM_AUTO_UNDECIDED', 'Nenhuma mídia do multicam tem som: não há como saber quem fala.');
    let rec = speakerTurns.get(pid, src.mediaName);
    if (!rec || !(rec.turns || []).length) rec = await speakerTurns.detect(pid, { mediaName: src.mediaName, faces: false });
    const speakers = (rec.speakers || []).map(s => s.id);
    if (speakers.length < 2) throw fail('MULTICAM_AUTO_UNDECIDED', `${notes.join(' ')} Só uma voz se distingue no som de "${src.mediaName}": sem vozes separadas não dá para cortar por quem fala. Se há mais de uma pessoa, corrija os falantes (speakers) e tente de novo.`.trim());
    map = {};
    for (const id of speakers) { const a = angleOf(mc, userMap[id]); if (a && a.video) map[id] = a.id; }
    if (Object.keys(map).length < speakers.length) {
      // falta saber quem aparece em qual câmera: o movimento da boca em cada uma, no tempo da mídia de som
      const fps = 10, len = Math.ceil(fin(infoOf(src)?.duration, src.mediaDuration) * fps);
      const acts = [];
      for (const cam of cams) {
        const ms = await mouthSeries(pid, cam, infoOf(cam));
        const out = new Float32Array(len).fill(0.05);
        if (ms.series) for (let i = 0; i < len; i++) { const j = Math.round((i / fps - src.offset + cam.offset) * ms.fps); if (j >= 0 && j < ms.series.length) out[i] = ms.series[j]; }
        acts.push(out);
      }
      const m = mapByMouth(rec.turns, speakers, acts, fps, cams.map(c => c.id));
      if (m.margin < 0.08 || (m.agreement !== null && m.agreement < 0.5)) throw fail('MULTICAM_AUTO_UNDECIDED', `Não ficou claro qual câmera mostra cada pessoa (falantes: ${speakers.join(', ')}). Informe em map, por exemplo { ${speakers.map((s, i) => `${s}: "${cams[i % cams.length].id}"`).join(', ')} }.`);
      map = { ...m.map, ...map };
      notes.push(`Câmera de cada pessoa decidida pelo movimento da boca (concordância ${Math.round((m.agreement ?? 0) * 100)}%).`);
    }
    decision = decideByTurns(rec.turns, map, src.offset, t0, t1);
    method = 'speakers';
    if (!decision.decided) throw fail('MULTICAM_AUTO_UNDECIDED', 'Os turnos de fala não cobrem os trechos deste multicam.');
  }

  const minShot = Math.max(0.5, Math.min(10, fin(opts.minShot, 1.5)));
  const shots = shotsFrom(decision.want, t0, { minShot, lead: Math.max(0, Math.min(0.5, fin(opts.lead, 0.15))), wide: wide?.id || null });
  if (!shots.length) throw fail('MULTICAM_AUTO_UNDECIDED', 'Não há fala decidida nestes trechos.');

  // ---- planos → operações, trecho a trecho (do fim para o começo: juntar vizinhos nunca apaga um id ainda por usar)
  const fps = fin(tl.settings?.fps, 30);
  const snap = t => Math.round(t * fps) / fps;
  const ops = [], plan = [];
  let unavailable = 0;
  for (const piece of [...pieces].reverse()) {
    const cur = angleOf(mc, piece.multicam.angle), s0 = scene(piece), end = piece.start + piece.duration;
    let segs = [];
    for (const sh of shots) {
      const a = Math.max(piece.start, snap(piece.start + (sh.start - s0))), b = Math.min(end, snap(piece.start + (sh.end - s0)));
      if (b - a < 2 / fps) continue;
      let target = angleOf(mc, sh.angle);
      // a câmera precisa ter imagem no plano inteiro; senão o trecho fica na câmera em que estava
      const from = s0 + (a - piece.start) + target.offset, to = s0 + (b - piece.start) + target.offset;
      if (from < -0.02 || to > fin(target.mediaDuration, Infinity) + 0.04) { target = cur; unavailable++; }
      const last = segs[segs.length - 1];
      if (last && last.angle === target.id) last.b = b; else segs.push({ a: last ? last.b : piece.start, b, angle: target.id });
    }
    if (!segs.length) continue;
    segs[segs.length - 1].b = end;
    segs = segs.filter(s => s.b - s.a >= 2 / fps);
    let id = piece.id;
    segs.forEach((s, i) => { s.clipId = id; if (i < segs.length - 1) { const next = uid('clip'); ops.push({ type: 'split', clipId: id, at: r3(s.b), newClipId: next }); id = next; } });
    for (const s of [...segs].reverse()) if (s.angle !== cur.id) ops.push({ type: 'switchAngle', clipId: s.clipId, angle: s.angle });
    plan.unshift(...segs.map(s => ({ start: r3(s.a), end: r3(s.b), angle: s.angle })));
  }
  // as divisões de um trecho vêm antes das trocas dele; entre trechos, o da direita vai primeiro (já é a ordem acima)
  const merged = plan.reduce((out, s) => { const p = out[out.length - 1]; if (p && p.angle === s.angle && Math.abs(p.end - s.start) < 0.002) p.end = s.end; else out.push({ ...s }); return out; }, []);
  const cuts = Math.max(0, merged.length - 1);
  if (unavailable) notes.push(`${unavailable} plano(s) ficaram na câmera anterior porque a câmera de quem fala não tinha imagem ali.`);
  if (mc.audio === 'follow') notes.push('O som deste multicam segue a imagem: a cada corte o microfone muda. Para um som contínuo, escolha de qual câmera (ou gravador) ele vem.');
  const names = Object.fromEntries(mc.angles.map(a => [a.id, a.name]));
  const result = {
    multicamId: mc.id, method, decided: decision.ratio, cuts, shots: merged.map(s => ({ ...s, name: names[s.angle] })),
    ...(map ? { map } : {}), minShot, ...(wide ? { wide: wide.id } : {}), notes: notes.length ? notes : undefined
  };
  if (opts.dryRun || !ops.length) return { ...result, applied: false, ...(ops.length ? {} : { note: 'Os trechos já estão na câmera de quem fala.' }) };
  const res = timelineEngine.applyOperations(pid, ops, { client, summary: `Multicam: corte por quem fala (${cuts} corte${cuts === 1 ? '' : 's'})`, expectedRevision: opts.expectedRevision });
  const timeline = res.timeline || timelineEngine.getTimeline(pid);
  return { ...result, applied: true, revision: timeline.revision, timeline };
}

module.exports = { autoSwitch, levelsOfFile, decideByLevel, decideByTurns, shotsFrom, mapByMouth, BIN };
