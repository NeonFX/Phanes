'use strict';

/**
 * Acabamento visual medido no render — o que os quadros de uma peça autoral têm de mensurável.
 *
 * O agente cria as próprias animações (2D, 3D, efeitos); este módulo não julga estilo. Ele lê o vídeo
 * renderizado em baixa resolução e devolve números que separam "slide com texto em caixas" de um insert de
 * referência: quanto do quadro é conteúdo, tamanho do bloco principal, contraste, disciplina de cor, tempo
 * parado, quadro inicial vazio e conteúdo colado na borda. Os alvos vêm da medição dos inserts da referência
 * longa (docs/sistemas/CREATIVE_STUDIO_RETENTION.md) e são faixas largas: sair da faixa é um aviso para OLHAR os quadros,
 * não um veredito estético.
 */
const { spawnSync } = require('node:child_process');

const W = 96, H = 54, FPS = 6;
const r2 = v => Math.round(v * 100) / 100, r3 = v => Math.round(v * 1000) / 1000;
const q = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Alvos por formato (faixas). `reference` guarda o que foi medido nos inserts da referência longa. */
const TARGETS = {
  insert: { occupancy: [0.1, 0.9], heroHeight: 0.5, contrast: 0.3, accentHues: 2, maxStill: 2, firstContentBy: 0.5, edgeTouch: 0.55 },
  ad: { occupancy: [0.12, 0.9], heroHeight: 0.5, contrast: 0.3, accentHues: 2, maxStill: 1, firstContentBy: 0.34, edgeTouch: 0.55 }
};
// medido em 17/11/2026 nos 46 inserts com ≥ 2,5 s da explicação longa de referência (96×54 a 6 qps): [p10, mediana, p90]
const REFERENCE = { what: '46 inserts da explicação longa de referência (96×54, 6 qps); valores [p10, mediana, p90]', occupancy: [0.106, 0.286, 0.657], heroHeight: [0.556, 0.963, 1], contrast: [0.277, 0.631, 0.844], accentHues: [0, 1, 1], longestStill: [0, 0, 1.5], stillShare: [0, 0, 0.2], firstContentAt: [0, 0, 0.17], edgeTouch: [0.014, 0.211, 0.491], occupancyMedian: 0.286, heroHeightMedian: 0.963, contrastMedian: 0.631, accentHuesMedian: 1 };

function ffmpegPath() { try { return require('../../integrations/tool-locator').getToolCapabilities().ffmpeg?.path || 'ffmpeg'; } catch { return 'ffmpeg'; } }
/** Decodifica o trecho em RGB 96×54 a 6 qps. */
const decodeArgs = (file, start, end) => ['-v', 'error', ...(start > 0 ? ['-ss', String(start)] : []), '-i', file, ...(end != null ? ['-t', String(Math.max(0.2, end - start))] : []), '-an', '-vf', `fps=${FPS},scale=${W}:${H}:flags=area`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'];
function decode(file, { start = 0, end = null } = {}) {
  const r = spawnSync(ffmpegPath(), decodeArgs(file, start, end), { windowsHide: true, maxBuffer: 1 << 30 });
  if (r.status !== 0 || !r.stdout?.length) fail('CRAFT_DECODE_FAILED', `Não foi possível ler o vídeo para a medição: ${String(r.stderr || '').slice(0, 200)}`);
  return r.stdout;
}
/** O mesmo, com o FFmpeg fora da thread principal (a ferramenta do agente roda no processo que serve a interface). */
async function decodeAsync(file, { start = 0, end = null } = {}) {
  const r = await require('../lib/off-thread-spawn').runTool(ffmpegPath(), decodeArgs(file, start, end));
  if (r.status !== 0 || !r.stdout.length || r.stdout.length > (1 << 30)) fail('CRAFT_DECODE_FAILED', `Não foi possível ler o vídeo para a medição: ${String(r.stderr || '').slice(0, 200)}`);
  return r.stdout;
}

/** Métricas de um quadro RGB (Uint8Array W×H×3) — função pura. */
function frameMetrics(px) {
  const N = W * H, bins = new Map(), key = i => ((px[i] >> 4) << 8) | ((px[i + 1] >> 4) << 4) | (px[i + 2] >> 4);
  // fundo = cor dominante da moldura externa (2 px), em 4 bits por canal
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { if (x > 1 && x < W - 2 && y > 1 && y < H - 2) continue; const k = key((y * W + x) * 3); bins.set(k, (bins.get(k) || 0) + 1); }
  let bgKey = 0, bgN = 0; for (const [k, n] of bins) if (n > bgN) { bgN = n; bgKey = k; }
  const bg = [((bgKey >> 8) & 15) * 17, ((bgKey >> 4) & 15) * 17, (bgKey & 15) * 17];
  const lum = new Float32Array(N); const hue = new Array(12).fill(0);
  let content = 0, minX = W, maxX = -1, minY = H, maxY = -1, edge = 0, sat = 0;
  const rows = new Uint16Array(H);
  for (let i = 0, p = 0; i < N; i++, p += 3) {
    const r = px[p], g = px[p + 1], b = px[p + 2];
    lum[i] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const d = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
    if (d < 90) continue;
    content++; const x = i % W, y = (i / W) | 0; rows[y]++;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (x < 2 || x >= W - 2 || y < 2 || y >= H - 2) edge++;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), c = mx - mn;
    if (c > 70 && mx > 90) { sat++; const h = mx === r ? ((g - b) / c + 6) % 6 : mx === g ? (b - r) / c + 2 : (r - g) / c + 4; hue[Math.floor(h * 2) % 12]++; }
  }
  // bloco principal: maior faixa contínua de linhas com conteúdo relevante
  let best = 0, run = 0; for (let y = 0; y < H; y++) { if (rows[y] >= W * 0.04) { run++; best = Math.max(best, run); } else run = 0; }
  const s = Float32Array.from(lum).sort();
  // matizes de ênfase: grupos de matiz (bins vizinhos unidos) com ≥ 1,5% do quadro
  let groups = 0; { const on = hue.map(n => n >= N * 0.015); for (let i = 0; i < 12; i++) if (on[i] && !on[(i + 11) % 12]) groups++; if (on.every(Boolean)) groups = 1; }
  return { occupancy: content / N, heroHeight: best / H, contrast: s[Math.floor(N * 0.97)] - s[Math.floor(N * 0.03)], hues: groups, saturated: sat / N, edgeTouch: content ? edge / (2 * 2 * (W + H - 4)) : 0, bbox: content ? [minX / W, minY / H, (maxX - minX + 1) / W, (maxY - minY + 1) / H] : null, bg };
}

/** Série de quadros → relatório bruto (função pura; frames = Buffer de quadros RGB concatenados). */
function measureFrames(buf) {
  const size = W * H * 3, n = Math.floor(buf.length / size);
  if (n < 2) fail('CRAFT_TOO_SHORT', 'Trecho curto demais para medir (menos de 2 quadros a 6 qps).');
  const per = [], diff = [];
  for (let f = 0; f < n; f++) {
    const px = buf.subarray(f * size, (f + 1) * size);
    per.push(frameMetrics(px));
    if (f) { let d = 0; const prev = buf.subarray((f - 1) * size, f * size); for (let i = 0; i < size; i += 3) d += Math.abs(px[i] - prev[i]) + Math.abs(px[i + 1] - prev[i + 1]) + Math.abs(px[i + 2] - prev[i + 2]); diff.push(d / (size * 255)); }
  }
  const sorted = k => per.map(m => m[k]).sort((a, b) => a - b);
  // trechos parados: mudança média < 0,15% do sinal por quadro
  const stills = []; let a = null;
  diff.forEach((d, i) => { if (d < 0.0015) { if (a === null) a = i; } else if (a !== null) { stills.push([a / FPS, (i + 1) / FPS]); a = null; } });
  if (a !== null) stills.push([a / FPS, n / FPS]);
  const longest = stills.reduce((m, [x, y]) => Math.max(m, y - x), 0);
  const firstContent = per.findIndex(m => m.occupancy >= 0.04);
  return {
    seconds: r2(n / FPS), frames: n,
    occupancy: { median: r3(q(sorted('occupancy'), 0.5)), p10: r3(q(sorted('occupancy'), 0.1)), max: r3(q(sorted('occupancy'), 0.99)) },
    heroHeight: { median: r3(q(sorted('heroHeight'), 0.5)), max: r3(q(sorted('heroHeight'), 0.99)) },
    contrast: { median: r3(q(sorted('contrast'), 0.5)) },
    accentHues: { median: q(sorted('hues'), 0.5), max: q(sorted('hues'), 0.95) },
    edgeTouch: { p90: r3(q(sorted('edgeTouch'), 0.9)) },
    stills: stills.filter(([x, y]) => y - x >= 0.5).map(([x, y]) => [r2(x), r2(y)]), longestStill: r2(longest), stillShare: r3(stills.reduce((s, [x, y]) => s + (y - x), 0) / (n / FPS)),
    firstContentAt: firstContent < 0 ? null : r2(firstContent / FPS),
    emptyShare: r3(per.filter(m => m.occupancy < 0.03).length / n),
    background: per[Math.floor(n / 2)].bg
  };
}

/** Relatório com alvos: cada item diz o que foi medido, a faixa e o que olhar/corrigir. */
function assess(m, { format = 'insert', targets } = {}) {
  const T = { ...(TARGETS[format] || TARGETS.insert), ...(targets || {}) };
  const checks = [];
  const add = (id, ok, measured, target, message, fix) => checks.push({ id, status: ok ? 'pass' : 'warn', measured, target, message, ...(ok ? {} : { fix }) });
  add('FRAME_OCCUPANCY', m.occupancy.median >= T.occupancy[0] && m.occupancy.median <= T.occupancy[1], m.occupancy.median, `${T.occupancy[0]}–${T.occupancy[1]}`, `O conteúdo ocupa ${Math.round(m.occupancy.median * 100)}% do quadro na mediana (inserts de referência: ~${Math.round(REFERENCE.occupancyMedian * 100)}%).`, m.occupancy.median < T.occupancy[0] ? 'Quadro vazio: aumente o elemento principal, aproxime a câmera ou tire o que não é essencial para dar escala ao que importa.' : 'Quadro saturado: sem respiro, nada tem hierarquia. Separe em estados ou tire elementos.');
  add('HERO_SCALE', m.heroHeight.max >= T.heroHeight, m.heroHeight.max, `≥ ${T.heroHeight}`, `O maior bloco de conteúdo chega a ${Math.round(m.heroHeight.max * 100)}% da altura do quadro (referência: mediana ${Math.round(REFERENCE.heroHeightMedian * 100)}%).`, 'Nenhum momento tem um elemento dominante. Dê a um objeto, número ou palavra pelo menos um terço da altura da tela em algum estado.');
  add('CONTRAST', m.contrast.median >= T.contrast, m.contrast.median, `≥ ${T.contrast}`, `Contraste de luminância ${m.contrast.median} (referência: ${REFERENCE.contrastMedian}).`, 'Imagem lavada: aumente a distância tonal entre fundo e conteúdo (texto principal quase branco sobre escuro, ou quase preto sobre claro).');
  add('ACCENT_DISCIPLINE', m.accentHues.max <= T.accentHues, m.accentHues.max, `≤ ${T.accentHues}`, `${m.accentHues.max} grupo(s) de matiz saturado ao mesmo tempo (referência: ${REFERENCE.accentHuesMedian}).`, 'Cores demais disputando: fique com UMA cor de ênfase (e, no máximo, uma de apoio); o resto em neutros. Material real (capturas, fotos) é exceção — confira no quadro.');
  add('NO_FROZEN_FRAMES', m.longestStill <= T.maxStill, m.longestStill, `≤ ${T.maxStill} s`, `Maior trecho sem nenhuma mudança: ${m.longestStill} s (${Math.round(m.stillShare * 100)}% do tempo parado).`, 'Quadro congelado vira slide. Mantenha uma vida mínima (deriva de câmera, respiro, luz) e construa a ideia em estados.');
  add('FIRST_FRAME', m.firstContentAt !== null && m.firstContentAt <= T.firstContentBy, m.firstContentAt, `≤ ${T.firstContentBy} s`, m.firstContentAt === null ? 'Nenhum conteúdo detectado sobre o fundo.' : `O primeiro conteúdo aparece em ${m.firstContentAt} s.`, 'O começo do insert é fundo vazio. Entre com o primeiro elemento já em movimento no primeiro quadro (ou herde o último quadro da cena anterior).');
  add('EDGE_SAFETY', m.edgeTouch.p90 <= T.edgeTouch, m.edgeTouch.p90, `≤ ${T.edgeTouch}`, `Conteúdo encostado na borda em ${Math.round(m.edgeTouch.p90 * 100)}% do perímetro (p90).`, 'Elementos cortados ou colados na borda. Se for intencional (sangria, objeto entrando), ignore; senão, respeite a margem de segurança.');
  const warns = checks.filter(c => c.status === 'warn');
  return { ok: true, format, verdict: warns.length ? 'look-again' : 'in-range', measured: m, checks, reference: REFERENCE, notJudged: 'Medidas de quadro em baixa resolução: não avaliam gosto, tipografia, timing fino nem sincronia. Fundos com gradiente forte, fotografia ou vídeo real distorcem ocupação e matiz — nesses casos leia os números como pista. Sempre olhe os quadros (sheet) antes de aprovar.' };
}

function measureFile(file, opts = {}) { return assess(measureFrames(decode(file, opts)), opts); }

/** Mede o render de uma composição do projeto, ou uma mídia do projeto (ex.: um trecho exportado). */
async function audit(pid, { compositionId, mediaName, start, end, format, targets } = {}) {
  const { mediaService } = require('../media/media-service');
  let name = mediaName, dur = null;
  if (compositionId) { const spec = require('../creative/creative-engine').creativeEngine.ready(pid, compositionId); name = spec.renderedMediaName; dur = spec.duration; }
  if (!name) fail('CRAFT_TARGET_REQUIRED', 'Informe compositionId (composição com render final) ou mediaName (mídia do projeto).');
  const file = mediaService.resolveMediaFile(pid, name);
  let fmt = format;
  if (!fmt) { try { const mode = require('../audio/sound-design-service').soundDesignService.loadState(pid)?.mode; fmt = ['ad', 'motion', 'short'].includes(mode) ? 'ad' : 'insert'; } catch { fmt = 'insert'; } }
  const opts = { start: Number(start) || 0, end: Number.isFinite(end) ? end : null, format: fmt, targets };
  return { ...assess(measureFrames(await decodeAsync(file, opts)), opts), target: compositionId ? { compositionId, mediaName: name, duration: dur } : { mediaName: name } };
}

module.exports = { visualCraft: { audit, measureFile, measureFrames, frameMetrics, assess, decode, decodeAsync }, VISUAL_CRAFT_TARGETS: TARGETS, VISUAL_CRAFT_REFERENCE: REFERENCE, CRAFT_FRAME: { W, H, FPS } };
