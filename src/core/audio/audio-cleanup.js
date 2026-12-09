'use strict';
/**
 * Limpeza do áudio gravado (clip.audio.cleanup), não destrutiva.
 *
 * O tratamento de voz (voice-processing.js) mexe em timbre e dinâmica e roda ao vivo nos dois lados
 * (WebAudio no preview, filtros FFmpeg na exportação). A limpeza é outra coisa: tirar o que NÃO é voz
 * (ruído de fundo, zumbido da rede elétrica, estalos, distorção por saturação). Nenhum desses filtros
 * existe no WebAudio, então a limpeza vira um ARQUIVO DERIVADO por mídia + parâmetros (FLAC, mesmas
 * amostras e mesmo início da faixa original) guardado em cache, como os proxies de vídeo. O preview
 * toca esse arquivo e a exportação lê o mesmo arquivo: os dois lados ouvem exatamente o mesmo sinal.
 *
 * analyze(file) mede a gravação numa passada só do FFmpeg (quadros de 100 ms): piso de ruído (estatística
 * de mínimos em janelas de 2 s; silêncio digital conta como limpo), nível da fala (p80), relação
 * sinal-ruído, zumbido de 50/60 Hz (energia em banda estreita nos
 * trechos sem fala contra as bandas vizinhas) e saturação (quadros com pico em 0 dBFS). A recomendação
 * registra a medida que a motivou.
 *
 * Ordem da cadeia: recuperar saturação → estalos → zumbido (fundamental + 2 harmônicos) → ruído
 * (afftdn com o piso medido e rastreamento) → redução entre frases (agate abaixo do piso + 8 dB).
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const VERSION = 1;
const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fin = (v, d) => (Number.isFinite(+v) ? +v : d);
const dbLin = db => Math.pow(10, db / 20);

/** Normaliza o que vem do inspetor ou do agente; chaves desconhecidas são descartadas. */
/**
 * Efeitos de voz (clip.audio.fx): presets como os dos editores de celular. Viajam no mesmo arquivo derivado
 * da limpeza (depois dela), então o preview e a exportação ouvem o mesmo sinal. A mudança de tom usa
 * asetrate + atempo (sem rubberband): o tom muda e a duração fica igual.
 */
const VOICE_FX = {
  radio: { label: 'Rádio', filters: ['highpass=f=450', 'lowpass=f=2900', 'acrusher=bits=11:mode=log:aa=1:mix=0.6', 'acompressor=threshold=0.12:ratio=5:attack=5:release=80:makeup=2.5'] },
  telefone: { label: 'Telefone', filters: ['highpass=f=320', 'lowpass=f=3300', 'acompressor=threshold=0.1:ratio=6:attack=4:release=60:makeup=3', 'volume=-1dB'] },
  megafone: { label: 'Megafone', filters: ['highpass=f=600', 'lowpass=f=3600', 'volume=9dB', 'asoftclip=type=tanh', 'volume=-6dB'] },
  robo: { label: 'Robô', filters: ["afftfilt=real='hypot(re,im)':imag='0':win_size=1024:overlap=0.75", 'volume=-3dB'] },
  eco: { label: 'Eco', filters: ['aecho=0.9:0.8:220|440:0.32|0.16'] },
  caverna: { label: 'Caverna', filters: ['aecho=0.85:0.85:47|97|163|251:0.42|0.33|0.25|0.18', 'volume=-2dB'] },
  grave: { label: 'Grave', filters: ['asetrate=40320', 'aresample=48000', 'atempo=1.190476'] },
  agudo: { label: 'Agudo', filters: ['asetrate=60000', 'aresample=48000', 'atempo=0.8'] }
};
const fxFilters = spec => (spec && VOICE_FX[spec.fx] ? VOICE_FX[spec.fx].filters : []);

/**
 * Especificação do arquivo derivado de um clipe: a limpeza (se houver) mais o efeito de voz. Sem efeito, é a
 * própria limpeza, e a chave do cache não muda para quem já tinha arquivos limpos.
 */
function specFor(audio) {
  if (!audio) return null;
  const c = audio.cleanup && audio.cleanup.enabled !== false ? audio.cleanup : null;
  const fx = VOICE_FX[audio.fx] ? audio.fx : null;
  if (!fx) return c;
  return { ...(c || { enabled: true, denoise: 0, deReverb: 0, noiseFloorDb: -50, hum: 0, declick: false, declip: false, gate: 0 }), fx };
}

function normalize(v) {
  if (!v || typeof v !== 'object') return null;
  if (v.enabled === false) return { enabled: false };
  const out = {
    enabled: true,
    denoise: r2(clamp(fin(v.denoise, 0.5), 0, 1)),
    deReverb: r2(clamp(fin(v.deReverb ?? v.dereverb, 0), 0, 1)),
    noiseFloorDb: Math.round(clamp(fin(v.noiseFloorDb, -50), -80, -20)),
    hum: [50, 60].includes(+v.hum) ? +v.hum : 0,
    declick: Boolean(v.declick),
    declip: Boolean(v.declip),
    gate: r2(clamp(fin(v.gate, 0), 0, 1))
  };
  const p = v.profile;
  if (p && Number.isFinite(+p.start) && Number.isFinite(+p.end) && +p.end - +p.start >= 0.2) out.profile = { start: r2(Math.max(0, +p.start)), end: r2(Math.max(0, +p.start) + Math.min(3, +p.end - +p.start)) };
  if (v.measured && typeof v.measured === 'object') {
    const m = v.measured;
    out.measured = Object.fromEntries(['noiseFloorDb', 'speechDb', 'snrDb', 'humExcessDb'].filter(k => Number.isFinite(+m[k])).map(k => [k, r1(+m[k])]));
  }
  if (v.analyzedAt) out.analyzedAt = String(v.analyzedAt).slice(0, 40);
  if (VOICE_FX[v.fx]) out.fx = v.fx;
  return out;
}

const active = spec => Boolean(spec && spec.enabled !== false && (spec.denoise > 0.01 || spec.deReverb > 0.01 || spec.hum || spec.declick || spec.declip || spec.gate > 0.01 || VOICE_FX[spec.fx]));

/** Fallback FFmpeg para de-reverb quando Python/NumPy não está disponível: atenua ressonância de sala e caudas. */
function deReverbFallbackFilters(amount) {
  const a = clamp(fin(amount, 0), 0, 1);
  if (a <= 0.01) return [];
  const boxCut = (-2.6 * a).toFixed(2);
  const thr = Math.round(-44 + a * 10);
  const drop = Math.round(thr - (7 + a * 12));
  return [
    `equalizer=f=280:t=q:w=1.4:g=${boxCut}`,
    `compand=attacks=0.008:decays=${(0.16 - 0.06 * a).toFixed(3)}:points=-80/-80|${thr - 12}/${drop - 8}|${thr}/${drop}|-18/-18|0/0:soft-knee=4`
  ];
}

/** Filtros FFmpeg da limpeza, na ordem documentada no topo (cadeia linear, sem a amostra do ruído). */
function filters(raw) {
  const spec = normalize(raw);
  if (!active(spec)) return [];
  const f = [];
  if (spec.enabled === false) return f;
  if (spec.declip) f.push('adeclip=w=55:o=75');
  if (spec.declick) f.push('adeclick=w=55:o=75');
  if (spec.hum) for (const k of [1, 2, 3]) f.push(`bandreject=f=${spec.hum * k}:width_type=q:w=${k === 1 ? 18 : 24}`);
  if (spec.denoise > 0.01) f.push(`afftdn=nr=${r1(6 + spec.denoise * 22)}:nf=${spec.noiseFloorDb}:tn=1:ad=0.5:gs=6`);
  if (spec.gate > 0.01) f.push(`agate=threshold=${dbLin(clamp(spec.noiseFloorDb + 8, -70, -12)).toFixed(5)}:range=${dbLin(-(6 + spec.gate * 18)).toFixed(4)}:ratio=4:attack=4:release=180:detection=rms`);
  return f;
}

/**
 * Grafo completo do arquivo limpo. Com perfil medido, o trecho de ruído puro é tocado ANTES do áudio
 * para o afftdn aprender o espectro real do fundo (ventilador, sala, chiado) desde a primeira amostra;
 * depois esse prefixo sai. Sem perfil, o afftdn parte do modelo de ruído branco e rastreia o piso.
 */
function graph(raw, { pre = [], latency = null, duration = null } = {}) {
  const spec = normalize(raw);
  const chain = filters(spec);
  // o efeito de voz vem depois da limpeza e fica fora da compensação de atraso (eco e mudança de tom não têm
  // um atraso medível por correlação; o robô atrasa ~10 ms, abaixo do perceptível)
  const fx = fxFilters(spec);
  // tudo a 48 kHz (a taxa da exportação): a latência medida dos filtros é em amostras a 48 kHz
  const lead = ['aresample=48000', ...pre].join(',') + ',';
  // alguns filtros atrasam o sinal (o afftdn, 25 ms nesta versão do FFmpeg). O atraso medido sai do começo e
  // o fim é completado até a duração original: o arquivo limpo fica amostra a amostra no lugar do original.
  const lat = f => Math.max(0, Math.round(latency?.[filterName(f)] || 0));
  const tail = drop => `${drop > 0 ? `,atrim=start_sample=${drop},asetpts=PTS-STARTPTS` : ''}${duration ? `,apad=whole_dur=${duration.toFixed(6)},atrim=end=${duration.toFixed(6)}` : ''}`;
  const p = spec?.profile;
  if (!p || !(spec.denoise > 0.01)) {
    const drop = chain.reduce((s, f) => s + lat(f), 0);
    return `[0:a:0]${lead}${[...chain, ...fx].join(',') || 'anull'}${tail(drop)}[out]`;
  }
  const len = r2(p.end - p.start);
  const before = chain.filter(f => !f.startsWith('afftdn') && !f.startsWith('agate'));
  const after = chain.filter(f => f.startsWith('agate'));
  const dn = chain.find(f => f.startsWith('afftdn'));
  const drop = Math.round(len * 48000) + chain.reduce((s, f) => s + lat(f), 0);
  return [
    `[0:a:0]${lead}${before.length ? `${before.join(',')},` : ''}asplit=2[src][smp]`,
    `[smp]atrim=start=${p.start}:end=${p.end},asetpts=PTS-STARTPTS[noise]`,
    `[noise][src]concat=n=2:v=0:a=1,asendcmd=c='0.0 afftdn sn start',asendcmd=c='${Math.max(0.1, len - 0.02).toFixed(2)} afftdn sn stop',${dn}${after.length ? `,${after.join(',')}` : ''}${fx.length ? `,${fx.join(',')}` : ''}${tail(drop)}[out]`
  ].join(';');
}
const filterName = f => String(f).split('=')[0];

const ffmpeg = () => require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path || 'ffmpeg';
const run = (args, opts) => require('../../integrations/tool-locator').runExecutable('ffmpeg', args, opts);

/* ── latência dos filtros ───────────────────────────────────────────────────────────────── */

const latencies = {};
let latencyStore = null; // { file, fingerprint } — a medida vale para este executável do FFmpeg
function persistedLatencies() {
  if (latencyStore) return latencyStore;
  latencyStore = { file: path.join(os.tmpdir(), 'creative-studio-filter-latency.json'), fingerprint: '' };
  try {
    const bin = ffmpeg(), st = fs.statSync(bin);
    latencyStore.fingerprint = `${VERSION}|${path.resolve(bin)}|${st.size}|${Math.round(st.mtimeMs)}`;
    const saved = JSON.parse(fs.readFileSync(latencyStore.file, 'utf8'));
    if (saved.fingerprint === latencyStore.fingerprint) for (const [k, v] of Object.entries(saved.latencies || {})) if (Number.isInteger(v) && v >= 0) latencies[k] = v;
  } catch { /* sem medida guardada: mede de novo */ }
  return latencyStore;
}
/**
 * Atraso (amostras a 48 kHz) de cada filtro da limpeza: ruído branco passa por todos os filtros ainda
 * não medidos numa execução só do FFmpeg, e a correlação cruzada de cada saída com a entrada dá o
 * deslocamento. Não depende de tabela fixa por versão; a medida fica guardada por executável.
 */
async function measureLatencies(chain) {
  const store = persistedLatencies();
  const todo = [...new Set(chain.map(filterName))].filter(n => !(n in latencies)).map(name => ({ name, f: chain.find(x => filterName(x) === name) }));
  if (!todo.length) return latencies;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-latency-'));
  try {
    const outs = ['ref', ...todo.map((_, i) => `f${i}`)];
    const fc = [`anoisesrc=d=1.5:c=white:r=48000:a=0.3:seed=7,asplit=${outs.length}${outs.map(o => `[i${o}]`).join('')}`, '[iref]anull[ref]', ...todo.map((t, i) => `[if${i}]${t.f}[f${i}]`)].join(';');
    await run(['-hide_banner', '-loglevel', 'error', '-nostats', '-y', '-filter_complex', fc, ...outs.flatMap(o => ['-map', `[${o}]`, '-ac', '1', '-ar', '48000', '-f', 'f32le', path.join(dir, `${o}.raw`)])], { timeout: 60000 });
    const read = o => { const b = fs.readFileSync(path.join(dir, `${o}.raw`)); return new Float32Array(b.buffer, b.byteOffset, b.length >> 2); };
    const x = read('ref');
    todo.forEach((t, i) => {
      const y = read(`f${i}`);
      let best = 0, bestV = -Infinity;
      const N = Math.min(x.length, y.length) - 9600;
      for (let lag = 0; lag <= 9600; lag++) { let s = 0; for (let k = 9600; k < N; k += 3) s += x[k] * y[k + lag]; if (s > bestV) { bestV = s; best = lag; } }
      latencies[t.name] = best;
    });
    if (store.fingerprint) await fsp.writeFile(store.file, JSON.stringify({ fingerprint: store.fingerprint, latencies })).catch(() => {});
  } catch {
    // filtro indisponível nesta versão: segue sem compensação (a renderização acusa o erro do filtro)
    for (const t of todo) if (!(t.name in latencies)) latencies[t.name] = 0;
  } finally { fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  return latencies;
}

/** Duração exata (s) da faixa de áudio e o atraso do início dela em relação ao do arquivo. */
async function audioTiming(file) {
  try {
    const r = await require('../../integrations/tool-locator').runExecutable('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration:format=duration', '-of', 'json', file], { timeout: 30000 });
    const j = JSON.parse(r.stdout || '{}');
    const streams = j.streams || [];
    const starts = streams.map(s => +s.start_time).filter(Number.isFinite);
    const a = streams.find(s => s.codec_type === 'audio');
    if (!a) return { lead: 0, duration: null };
    const lead = starts.length ? Math.max(-5, Math.min(5, (+a.start_time || 0) - Math.min(...starts))) : 0;
    const duration = Number.isFinite(+a.duration) && +a.duration > 0 ? +a.duration : Number.isFinite(+j.format?.duration) ? +j.format.duration - Math.max(0, lead) : null;
    return { lead, duration: duration ? Math.max(0.01, duration + lead) : null };
  } catch { return { lead: 0, duration: null }; }
}

/* ── análise ─────────────────────────────────────────────────────────────────────────────── */

function parseMeta(text) {
  const rows = [];
  let cur = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('frame:')) { cur = {}; rows.push(cur); continue; }
    const m = /^lavfi\.astats\.Overall\.(RMS_level|Peak_level)=(-?inf|-?[\d.]+)/.exec(line);
    if (m && cur) cur[m[1] === 'RMS_level' ? 'rms' : 'peak'] = /inf/.test(m[2]) ? -150 : +m[2];
  }
  return rows;
}
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] : null);

const BAND_FREQS = [38, 50, 60, 72];
const analyses = new Map(); // arquivo|mtime|tamanho → resultado

/**
 * Mede ruído de fundo, fala, zumbido e saturação. Uma execução do FFmpeg com saídas por banda em
 * arquivos de metadados (cada quadro de 100 ms). Analisa no máximo os primeiros 20 minutos.
 */
async function analyze(file, { maxSeconds = 1200 } = {}) {
  const st = fs.statSync(file);
  const memo = `${file}|${st.mtimeMs}|${st.size}|${maxSeconds}`;
  if (analyses.has(memo)) return analyses.get(memo);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cs-clean-'));
  try {
    const stat = 'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level+Peak_level';
    const bands = BAND_FREQS.map((f, i) => `[b${i}]bandpass=f=${f}:width_type=q:w=12,bandpass=f=${f}:width_type=q:w=12,${stat},ametadata=mode=print:file=b${f}.txt,anullsink`);
    const graph = [
      `[0:a:0]aresample=48000,aformat=channel_layouts=mono,asetnsamples=n=4800:p=1,asplit=${BAND_FREQS.length + 1}[full]${BAND_FREQS.map((_, i) => `[b${i}]`).join('')}`,
      `[full]${stat},ametadata=mode=print:file=full.txt[aout]`,
      ...bands
    ].join(';');
    await run(['-hide_banner', '-nostats', '-loglevel', 'error', '-t', String(maxSeconds), '-i', file, '-filter_complex', graph, '-map', '[aout]', '-f', 'null', '-'], { cwd: dir, timeout: 10 * 60 * 1000 });
    const full = parseMeta(await fsp.readFile(path.join(dir, 'full.txt'), 'utf8').catch(() => ''));
    const byBand = Object.fromEntries(await Promise.all(BAND_FREQS.map(async f => [f, parseMeta(await fsp.readFile(path.join(dir, `b${f}.txt`), 'utf8').catch(() => ''))])));
    const result = summarize(full, byBand);
    analyses.set(memo, result);
    if (analyses.size > 64) analyses.delete(analyses.keys().next().value);
    return result;
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function summarize(full, byBand) {
  const all = full.map((r, i) => ({ i, rms: Math.max(-120, r.rms ?? -150), peak: r.peak ?? -150 }));
  const seconds = r1(full.length * 0.1);
  const audible = all.filter(r => r.rms > -100);
  if (audible.length < 10) return { available: false, seconds, reason: 'Áudio curto ou mudo demais para medir.' };
  // piso de ruído por estatística de mínimos: em qualquer janela de 2 s de fala há um vale entre sílabas;
  // a mediana desses vales é o fundo (o p10 puro confundia cauda de fala com ruído em gravações sem pausa
  // e silêncio digital com "ruído alto" em narração gerada)
  const minima = [];
  for (let s = 0; s + 20 <= all.length; s += 10) { let m = 0; for (let k = s; k < s + 20; k++) m = Math.min(m, all[k].rms); minima.push(m); }
  if (!minima.length) minima.push(Math.min(...all.map(r => r.rms)));
  const noiseFloorDb = r1(Math.max(-95, pct(minima.sort((a, b) => a - b), 0.5)));
  const voiced = audible.filter(r => r.rms > noiseFloorDb + 10).map(r => r.rms).sort((a, b) => a - b);
  const speechDb = r1(voiced.length ? pct(voiced, 0.8) : pct(audible.map(r => r.rms).sort((a, b) => a - b), 0.8));
  const snrDb = r1(speechDb - noiseFloorDb);
  // trechos sem fala (até 6 dB acima do piso): onde zumbido e chiado aparecem sem a voz por cima
  const quiet = all.filter(r => r.rms > -100 && r.rms <= noiseFloorDb + 6).map(r => r.i);
  // amostra do ruído para o afftdn: o trecho contínuo mais longo perto do piso (0,4–2 s)
  let best = null, runStart = -1;
  for (let k = 0; k <= all.length; k++) {
    const q = k < all.length && all[k].rms > -100 && all[k].rms <= noiseFloorDb + 4;
    if (q && runStart < 0) runStart = k;
    if (!q && runStart >= 0) { const len = k - runStart; if (len >= 4 && (!best || len > best.len)) best = { start: runStart, len }; runStart = -1; }
  }
  const profile = best ? { start: r2(best.start * 0.1 + 0.05), end: r2((best.start + Math.min(best.len, 20)) * 0.1 - 0.05) } : null;
  const frames = audible;
  const bandAt = (f, i) => byBand[f]?.[i]?.rms ?? -150;
  const mean = list => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : -150);
  const excess = f => r1(mean(quiet.map(i => bandAt(f, i) - (bandAt(38, i) + bandAt(72, i)) / 2)));
  const hum50 = excess(50), hum60 = excess(60);
  const humFreq = Math.max(hum50, hum60) >= 6 ? (hum50 >= hum60 ? 50 : 60) : 0;
  const humExcessDb = humFreq ? Math.max(hum50, hum60) : null;
  const clippedFrames = frames.filter(r => r.peak >= -0.1).length;
  const clipRatio = clippedFrames / frames.length;
  // estimativa leve de eco/reverberação de sala: mede a cauda de decaimento logo após picos de fala
  let tailDrops = [], tailCount = 0;
  for (let i = 1; i + 2 < all.length; i++) {
    if (all[i].rms >= speechDb - 6 && all[i + 1].rms < all[i].rms - 1.5 && all[i + 2].rms < all[i + 1].rms) {
      const drop = all[i].rms - all[i + 2].rms; // queda em 200 ms: sala seca cai rápido (>14 dB), eco cai devagar
      if (drop > 2 && all[i + 2].rms > noiseFloorDb + 5) { tailDrops.push(drop); tailCount++; }
    }
  }
  const medianDecayDb = tailDrops.length >= 4 ? r1(pct(tailDrops.sort((a, b) => a - b), 0.5)) : null;
  const reverbDetected = Boolean(medianDecayDb !== null && medianDecayDb < 10.5 && snrDb >= 18);
  const reverb = { detected: reverbDetected, medianDecayDb, samples: tailCount };
  const reasons = {};
  let denoise = 0;
  if (noiseFloorDb <= -80) denoise = 0;
  else if (snrDb < 25 || noiseFloorDb > -38) denoise = 0.85;
  else if (snrDb < 35 || noiseFloorDb > -46) denoise = 0.6;
  else if (snrDb < 45 || noiseFloorDb > -58) denoise = 0.35;
  reasons.denoise = noiseFloorDb <= -80 ? `fundo em silêncio digital (${noiseFloorDb} dB) → sem redução` : `piso de ruído ${noiseFloorDb} dB, fala ${speechDb} dB (diferença de ${snrDb} dB) → ${denoise ? `redução ${Math.round(denoise * 100)}%${profile ? `, perfil do ruído medido em ${profile.start}–${profile.end} s` : ''}` : 'sem redução (fundo já limpo)'}`;
  reasons.hum = humFreq ? `${humFreq} Hz ${humExcessDb} dB acima das bandas vizinhas nos trechos sem fala → filtro em ${humFreq}, ${humFreq * 2} e ${humFreq * 3} Hz` : `sem zumbido de rede (50 Hz ${hum50} dB, 60 Hz ${hum60} dB acima das vizinhas)`;
  reasons.declip = clipRatio > 0.002 ? `${clippedFrames} trechos de 100 ms com pico em 0 dB → recuperar saturação` : 'sem saturação';
  const level = (noiseFloorDb <= -80 || (snrDb >= 45 && noiseFloorDb <= -58)) && !humFreq ? 'clean' : snrDb >= 32 ? 'light' : snrDb >= 22 ? 'noisy' : 'very-noisy';
  // fundo alto: o afftdn sozinho tira ~9 dB; uma redução suave entre as frases (−12 dB) completa sem tocar na fala
  const gate = noiseFloorDb > -80 && snrDb < 32 ? 0.35 : 0;
  reasons.gate = gate ? `diferença fala/fundo de ${snrDb} dB → reduzir o fundo entre as frases em 12 dB` : 'sem redução entre frases';
  reasons.deReverb = reverbDetected ? `cauda após a fala cai devagar (${medianDecayDb} dB em 200 ms) → sugerido remover eco de sala` : 'sem eco excessivo detectado';
  const recommended = normalize({ enabled: Boolean(denoise || humFreq || clipRatio > 0.002), denoise, deReverb: 0, noiseFloorDb: clamp(Math.round(noiseFloorDb), -80, -20), hum: humFreq, declip: clipRatio > 0.002, declick: false, gate, profile, measured: { noiseFloorDb, speechDb, snrDb, humExcessDb }, analyzedAt: new Date().toISOString() });
  return { available: true, seconds, noiseFloorDb, speechDb, snrDb, level, hum: humFreq ? { freq: humFreq, excessDb: humExcessDb } : null, humBands: { hz50: hum50, hz60: hum60 }, clipping: { frames: clippedFrames, ratio: Math.round(clipRatio * 10000) / 10000 }, reverb, profile, recommended, reasons };
}

/* ── arquivo limpo (derivado) ───────────────────────────────────────────────────────────── */

const jobs = new Map(); // chave → { status, progress, promise, error }
let queue = Promise.resolve();

function cacheDir(projectId) {
  const d = path.join(require('../storage').storage.projectPaths(projectId).proxies, 'clean-audio');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function sourceFile(projectId, mediaName) { return require('../media/media-service').mediaService.resolveMediaFile(projectId, mediaName); }

/** Chave do derivado: versão, impressão rápida do arquivo de origem e filtros efetivos. */
function keyFor(projectId, mediaName, spec) {
  const st = fs.statSync(sourceFile(projectId, mediaName));
  const norm = normalize(spec);
  const payload = { v: VERSION, m: mediaName, s: st.size, t: Math.round(st.mtimeMs), g: graph(norm) };
  if (norm && norm.deReverb > 0.01) payload.dr = norm.deReverb;
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}
function fileFor(projectId, mediaName, key) { return path.join(cacheDir(projectId), `${path.basename(mediaName).replace(/[^\w.-]+/g, '_')}.${key}.flac`); }

function status(projectId, mediaName, spec) {
  if (!active(normalize(spec))) return { status: 'off' };
  let key;
  try { key = keyFor(projectId, mediaName, spec); } catch (err) { return { status: 'failed', error: String(err.message || err) }; }
  const file = fileFor(projectId, mediaName, key);
  if (fs.existsSync(file)) return { status: 'ready', key, file };
  const job = jobs.get(key);
  if (job) return { status: job.status, key, progress: job.progress, error: job.error || undefined };
  return { status: 'missing', key };
}

/** Garante o arquivo limpo: devolve o estado atual e, se faltar, põe na fila. wait=true espera terminar. */
async function ensure(projectId, mediaName, spec, { wait = false, signal = null } = {}) {
  const now = status(projectId, mediaName, spec);
  if (now.status === 'ready' || now.status === 'off') return now;
  if (now.status === 'failed' && !jobs.get(now.key)) return now;
  let job = jobs.get(now.key);
  if (!job || job.status === 'failed') {
    job = { status: 'queued', progress: 0, error: null };
    jobs.set(now.key, job);
    job.promise = (queue = queue.then(() => render(projectId, mediaName, spec, now.key, job, signal), () => render(projectId, mediaName, spec, now.key, job, signal)));
  }
  if (!wait) return { status: job.status, key: now.key, progress: job.progress };
  await job.promise;
  return status(projectId, mediaName, spec);
}

async function render(projectId, mediaName, spec, key, job, signal) {
  const src = sourceFile(projectId, mediaName);
  const out = fileFor(projectId, mediaName, key);
  const tmp = `${out}.part`;
  const tmpPre = `${out}.pre.part`;
  const norm = normalize(spec);
  const wantDeReverb = Boolean(norm && norm.deReverb > 0.01);
  job.status = 'rendering';
  try {
    const { lead, duration } = await audioTiming(src);
    const pre = lead > 0.0005 ? [`adelay=${Math.round(lead * 1000)}:all=1`] : lead < -0.0005 ? [`atrim=start=${(-lead).toFixed(4)}`, 'asetpts=PTS-STARTPTS'] : [];
    const caps = require('../../integrations/tool-locator').getToolCapabilities();
    const canWpe = wantDeReverb && Boolean(caps.python?.available && caps.python?.numpyAvailable);
    const baseFilters = filters(norm);
    const fallbackDr = wantDeReverb && !canWpe ? deReverbFallbackFilters(norm.deReverb) : [];
    const latency = await measureLatencies([...baseFilters, ...fallbackDr]);
    let g = graph(norm, { pre, latency, duration });
    if (fallbackDr.length) {
      g = g.replace(/\[out\]$/, `,${fallbackDr.join(',')}[out]`);
    }
    const stage1Out = canWpe ? tmpPre : tmp;
    const share1 = canWpe ? 0.65 : 1;
    await run(['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', src, '-filter_complex', g, '-map', '[out]', '-vn', '-c:a', 'flac', '-compression_level', '3', '-f', 'flac', stage1Out], {
      timeout: 2 * 60 * 60 * 1000, signal,
      onStdoutLine: line => { const m = /^out_time_us=(\d+)/.exec(line.trim()); if (m && duration > 0) job.progress = Math.min(0.99 * share1, (+m[1] / 1e6 / duration) * share1); }
    });
    if (canWpe) {
      job.progress = 0.66;
      const script = path.join(__dirname, 'dereverb_wpe.py');
      try {
        await require('../../integrations/tool-locator').runExecutable(
          caps.python.path,
          [script, '--ffmpeg', ffmpeg(), '--total', String(Math.max(0, duration || 0).toFixed(3)), stage1Out, tmp, String(norm.deReverb)],
          {
            // o WPE roda a cerca de 0,3× a duração por canal: o limite acompanha o tamanho do arquivo
            timeout: Math.max(20 * 60 * 1000, Math.round((duration || 0) * 2000)), signal,
            env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
            onStdoutLine: line => { const m = /^progress=([\d.]+)/.exec(line.trim()); if (m) job.progress = Math.min(0.99, 0.66 + 0.33 * (+m[1] || 0)); }
          }
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        // o worker WPE falhou (arquivo corrompido, pouca memória): cai na atenuação simples e deixa o motivo no job
        job.deReverbFallback = String(err?.message || err).slice(0, 200);
        const fb = deReverbFallbackFilters(norm.deReverb);
        await run(['-hide_banner', '-loglevel', 'error', '-nostats', '-y', '-i', stage1Out, '-af', fb.join(','), '-vn', '-c:a', 'flac', '-compression_level', '3', '-f', 'flac', tmp], { timeout: 10 * 60 * 1000, signal });
      } finally {
        fsp.rm(stage1Out, { force: true }).catch(() => {});
      }
    }
    await fsp.rename(tmp, out);
    job.status = 'ready'; job.progress = 1;
    prune(projectId, mediaName).catch(() => {});
  } catch (err) {
    job.status = 'failed'; job.error = String(err.message || err).slice(0, 300);
    fsp.rm(tmp, { force: true }).catch(() => {});
    fsp.rm(tmpPre, { force: true }).catch(() => {});
  } finally {
    setTimeout(() => { if (jobs.get(key) === job && job.status === 'ready') jobs.delete(key); }, 60000).unref?.();
  }
}

/** Apaga derivados desta mídia que nenhum clipe da timeline usa mais. */
async function prune(projectId, mediaName) {
  let timeline;
  try { timeline = require('../timeline/timeline-engine').timelineEngine.getTimeline(projectId); } catch { return; }
  const keep = new Set();
  for (const c of timeline.clips || []) { const sp = specFor(c.audio); if (c.mediaName === mediaName && active(normalize(sp))) { try { keep.add(keyFor(projectId, mediaName, sp)); } catch {} } }
  const prefix = `${path.basename(mediaName).replace(/[^\w.-]+/g, '_')}.`;
  for (const name of await fsp.readdir(cacheDir(projectId)).catch(() => [])) {
    if (!name.startsWith(prefix) || !name.endsWith('.flac')) continue;
    const key = name.slice(prefix.length, -'.flac'.length);
    const job = jobs.get(key);
    if (keep.has(key) || (job && (job.status === 'queued' || job.status === 'rendering'))) continue;
    jobs.delete(key);
    await fsp.rm(path.join(cacheDir(projectId), name), { force: true }).catch(() => {});
  }
}

/**
 * Para a exportação: garante todos os derivados que a timeline usa e devolve clipId → arquivo.
 * Um derivado que falhe não derruba a exportação: o clipe sai com o áudio original e o aviso volta em `failed`.
 */
async function prepareTimeline(projectId, timeline, { signal = null, onProgress = null } = {}) {
  const files = new Map(), failed = [];
  const need = (timeline.clips || []).filter(c => c.mediaName && active(normalize(specFor(c.audio))));
  let done = 0;
  for (const c of need) {
    if (signal?.aborted) throw new Error('Exportação cancelada');
    const r = await ensure(projectId, c.mediaName, specFor(c.audio), { wait: true, signal });
    if (r.status === 'ready') files.set(c.id, r.file); else failed.push({ clipId: c.id, mediaName: c.mediaName, error: r.error || r.status });
    onProgress?.(++done / need.length);
  }
  return { files, failed };
}

module.exports = { VOICE_FX, specFor, fxFilters, normalize, filters, graph, active, analyze, status, ensure, prepareTimeline, keyFor, fileFor, measureLatencies, audioTiming, VERSION };
