'use strict';

/**
 * Índice visual da mídia (camada consultável para o agente).
 *
 * Calcula, nos quadros que a análise já extrai por segmento (480 px, amostragem hierárquica: 1–3 por
 * segmento, mais em segmentos longos), descritores medidos e baratos:
 *   - exposição (luma média, p5/p95, % estourado/esmagado), nitidez (variância do Laplaciano, relativa à
 *     mediana da própria mídia), saturação/colorido (Hasler–Süsstrunk);
 *   - regiões de interface: faixas de texto por contraste e ocupação (visual-framing.analyzeRGB, sem OCR);
 *   - conteúdo "tela" × "câmera" (texto + fundo chapado + pouco colorido ⇒ tela gravada);
 *   - pessoas: rostos (MediaPipe BlazeFace, quando instalado), tamanho do plano (close, médio, aberto) e lado;
 * e por segmento: agregação + mudanças visuais ao longo da fala (picos de movimento alinhados à palavra
 * dita naquele instante — "relação fala-imagem" para demonstrações de software).
 *
 * Nada aqui decide a edição. Os descritores viram dicas/problemas consultáveis (media_list_segments) e o
 * agente confirma olhando a evidência (folha de contato devolvida com evidence=true). O significado do
 * conteúdo (o que a pessoa faz, que objeto aparece) é tarefa do modelo multimodal que vê os quadros e
 * registra o que entendeu com media_tag_segments — o índice guarda isso junto e torna buscável.
 */
const fs = require('node:fs');

const r3 = v => Math.round(v * 1000) / 1000;
const median = a => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const DESCRIPTOR_VERSION = 2;

let canvasLib = null;
function canvas() {
  if (!canvasLib) canvasLib = require('@napi-rs/canvas');
  return canvasLib;
}

/** RGB 8 bits (3 canais) de um JPEG/PNG, reduzido para `width` px de largura */
async function loadRGB(file, width = 480) {
  const { loadImage, createCanvas } = canvas();
  const img = await loadImage(fs.readFileSync(file));
  const W = Math.min(width, img.width), H = Math.max(2, Math.round(img.height * W / img.width));
  const cv = createCanvas(W, H), g = cv.getContext('2d');
  g.drawImage(img, 0, 0, W, H);
  const rgba = g.getImageData(0, 0, W, H).data;
  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2]; }
  return { rgb, W, H };
}

/** Descritores de um quadro RGB */
function describeRGB(rgb, W, H) {
  const N = W * H, Y = new Float32Array(N);
  let sum = 0, hi = 0, lo = 0;
  let rgS = 0, rgS2 = 0, ybS = 0, ybS2 = 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < N; i++) {
    const r = rgb[3 * i], g = rgb[3 * i + 1], b = rgb[3 * i + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    Y[i] = y; sum += y; hist[y | 0]++;
    if (y >= 250) hi++; if (y <= 6) lo++;
    const rg = r - g, yb = 0.5 * (r + g) - b;
    rgS += rg; rgS2 += rg * rg; ybS += yb; ybS2 += yb * yb;
  }
  const pctl = p => { let acc = 0; const lim = N * p; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= lim) return v; } return 255; };
  const mrg = rgS / N, myb = ybS / N;
  const colorfulness = Math.sqrt(Math.max(0, rgS2 / N - mrg * mrg) + Math.max(0, ybS2 / N - myb * myb)) + 0.3 * Math.sqrt(mrg * mrg + myb * myb);
  // nitidez: variância do Laplaciano (4 vizinhos) na luma
  let ls = 0, ls2 = 0, n = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    const l = 4 * Y[i] - Y[i - 1] - Y[i + 1] - Y[i - W] - Y[i + W];
    ls += l; ls2 += l * l; n++;
  }
  const sharpness = n ? ls2 / n - (ls / n) ** 2 : 0;
  // concentração de cores EXATAS (6 bits/canal, preto puro fora): interface pinta áreas grandes com o mesmo
  // pixel; foto/vídeo (inclusive céu em degradê, prédios, cidade à noite) espalha valores. Medido: UI 0,58–0,75,
  // UI com vídeo embutido 0,44, filmagem real ≤ 0,29, apresentador 0,06.
  const bins = new Map();
  let lit = 0;
  for (let i = 0; i < N; i++) {
    const r = rgb[3 * i], g = rgb[3 * i + 1], b = rgb[3 * i + 2];
    if (r + g + b < 24) continue;
    lit++;
    const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    bins.set(k, (bins.get(k) || 0) + 1);
  }
  const flatColors = lit ? [...bins.values()].sort((a, b) => b - a).slice(0, 8).reduce((a, b) => a + b, 0) / lit : 0;
  const layout = require('./visual-framing').analyzeRGB(rgb, W, H);
  // tela gravada: fundo chapado dominante + linhas de texto, pouca cor (UI); câmera: textura e cor naturais
  // os sinais de layout sozinhos confundem prédios, janelas e céu noturno com UI: a concentração de cores exatas decide
  const layoutScore = Math.max(0, Math.min(1,
    (layout.backgroundShare > 0.3 ? 0.35 : layout.backgroundShare) +
    Math.min(0.45, layout.textLines / 40) +
    (colorfulness < 25 ? 0.2 : colorfulness < 45 ? 0.1 : 0)));
  const screenScore = layoutScore * (0.25 + 0.75 * Math.max(0, Math.min(1, (flatColors - 0.25) / 0.2)));
  return {
    v: DESCRIPTOR_VERSION,
    luma: Math.round(sum / N), p5: pctl(0.05), p95: pctl(0.95), p99: pctl(0.995),
    clipHigh: r3(hi / N), clipLow: r3(lo / N),
    sharpness: Math.round(sharpness), colorfulness: Math.round(colorfulness),
    textLines: layout.textLines, textArea: layout.textArea, textLineMedian: layout.textLineMedian,
    textRegions: layout.text.slice(0, 8), occupancy: layout.occupancy, content: layout.content,
    backgroundShare: layout.backgroundShare, flatColors: r3(flatColors),
    screen: r3(screenScore)
  };
}

/** Plano pelo maior rosto (altura relativa ao quadro) */
function framingOf(face) {
  if (!face) return null;
  const size = face.h >= 0.28 ? 'close-up' : face.h >= 0.12 ? 'medium' : 'wide';
  const cx = face.x + face.w / 2;
  return { size, side: cx < 0.4 ? 'left' : cx > 0.6 ? 'right' : 'center', face: { x: r3(face.x), y: r3(face.y), w: r3(face.w), h: r3(face.h) } };
}

/**
 * Descreve os quadros de um registro (cache por id de quadro) e agrega nos segmentos.
 * `getFrameFile(frame)` devolve o JPEG do quadro; `detectFaces(times)` (opcional) devolve rostos por instante.
 */
async function indexRecord(record, { getFrameFile, detectFaces = null, words = [], signal = null, onProgress = null } = {}) {
  const frames = record.frames || [];
  // rostos não dependem dos descritores: sobrevivem à troca de versão (são a parte cara)
  record.looks = record.looks && record.looks.v === DESCRIPTOR_VERSION ? record.looks : { v: DESCRIPTOR_VERSION, frames: {}, faces: record.looks?.faces || {} };
  const looks = record.looks;
  let done = 0;
  const started = Date.now();
  for (const f of frames) {
    if (signal?.aborted) throw Object.assign(new Error('Análise cancelada'), { code: 'CANCELLED' });
    if (!looks.frames[f.id]) {
      try {
        const file = await getFrameFile(f);
        const { rgb, W, H } = await loadRGB(file, 480);
        looks.frames[f.id] = describeRGB(rgb, W, H);
      } catch (err) { looks.frames[f.id] = { v: DESCRIPTOR_VERSION, error: String(err.message || err).slice(0, 120) }; }
    }
    onProgress?.(++done / Math.max(1, frames.length) * (detectFaces ? 0.6 : 1));
  }
  looks.describeMs = Date.now() - started;
  // rostos: uma execução do worker para os instantes ainda não medidos
  if (detectFaces) {
    const need = frames.filter(f => !(f.id in looks.faces)).map(f => f);
    if (need.length) {
      const t0 = Date.now();
      try {
        const res = await detectFaces(need.map(f => f.time));
        if (res?.available) need.forEach((f, i) => { looks.faces[f.id] = res.faces[i] || []; });
        else looks.facesUnavailable = res?.note || 'Detector de rosto indisponível';
      } catch (err) { looks.facesUnavailable = String(err.message || err).slice(0, 200); }
      looks.facesMs = Date.now() - t0;
    }
  }
  onProgress?.(1);

  // nitidez relativa: mesma câmera/tela, comparável dentro da mídia (escolha entre tomadas parecidas)
  const sharpMedian = median(Object.values(looks.frames).map(l => l.sharpness)) || 1;
  const bySeg = new Map();
  for (const f of frames) { if (!bySeg.has(f.segmentId)) bySeg.set(f.segmentId, []); bySeg.get(f.segmentId).push(f); }
  const motion = record.visual?.motion;
  for (const seg of record.segments || []) {
    const fl = (bySeg.get(seg.id) || []).map(f => ({ f, l: looks.frames[f.id], faces: looks.faces[f.id] })).filter(x => x.l && !x.l.error);
    if (!fl.length) continue;
    const m = k => median(fl.map(x => x.l[k]));
    const screen = m('screen');
    const content = screen >= 0.6 ? 'screen' : screen <= 0.35 ? 'camera' : 'mixed';
    const look = {
      content, screen: r3(screen), luma: m('luma'), sharpness: r3((m('sharpness') || 0) / sharpMedian),
      colorfulness: m('colorfulness'), textLines: m('textLines'), occupancy: m('occupancy')
    };
    const rects = fl.flatMap(x => x.l.textRegions || []).slice(0, 6);
    if (rects.length && content !== 'camera') look.textRegions = rects;
    const faceFrames = fl.filter(x => Array.isArray(x.faces));
    if (faceFrames.length) {
      const biggest = faceFrames.map(x => (x.faces || []).slice().sort((a, b) => b.w * b.h - a.w * a.h)[0] || null);
      const withFace = biggest.filter(Boolean);
      look.people = { measured: faceFrames.length, presence: r3(withFace.length / faceFrames.length), maxFaces: Math.max(0, ...faceFrames.map(x => (x.faces || []).length)) };
      if (withFace.length) look.people.framing = framingOf(withFace.sort((a, b) => b.h - a.h)[Math.floor(withFace.length / 2)]);
    }
    // mudanças visuais durante o trecho (picos de movimento), com a palavra dita naquele instante
    if (motion?.samples?.length && seg.duration > 1) {
      const i0 = Math.floor(seg.start * motion.rate), i1 = Math.min(motion.samples.length, Math.ceil(seg.end * motion.rate));
      const vals = motion.samples.slice(i0, i1);
      const base = median(vals) || 0;
      const changes = [];
      for (let i = 1; i < vals.length - 1; i++) {
        const v = vals[i];
        if (v > Math.max(0.004, base * 3) && v >= vals[i - 1] && v >= vals[i + 1]) {
          const t = r3((i0 + i) / motion.rate);
          const w = words.find(x => t >= x.start - 0.35 && t <= x.end + 0.35);
          changes.push({ t, strength: r3(v), ...(w ? { word: w.word || w.text } : {}) });
        }
      }
      if (changes.length) look.changes = changes.sort((a, b) => b.strength - a.strength).slice(0, 6).sort((a, b) => a.t - b.t);
    }
    seg.visual = { ...(seg.visual || {}), look };
    const hints = new Set(seg.hints || []);
    const issues = new Set(seg.quality?.issues || []);
    if (content === 'screen') hints.add('screen-content');
    if (content === 'camera') hints.add('camera-footage');
    if ((look.textLines || 0) >= 6) hints.add('on-screen-text');
    if (look.people?.presence >= 0.6) { hints.add('person-on-screen'); if (look.people.framing) hints.add(`${look.people.framing.size}-shot`); }
    else if (look.people && look.people.presence === 0) hints.add('no-people');
    if (look.changes?.length && content !== 'camera') hints.add('ui-changes');
    if (look.sharpness < 0.45 && content !== 'screen') issues.add('soft_focus');
    // cena noturna/low-key mantém pontos de luz (p99,5 ≥ 140 medido em cidade à noite); subexposição não tem altas
    const darkFrames = fl.filter(x => x.l.luma < 45 && x.l.p95 < 130 && (x.l.p99 ?? 0) < 140).length;
    const brightFrames = fl.filter(x => x.l.clipHigh > 0.25 && x.l.screen < 0.5).length;
    if (darkFrames / fl.length > 0.5) issues.add('underexposed');
    if (brightFrames / fl.length > 0.5) issues.add('overexposed');
    seg.hints = [...hints];
    seg.quality = { ...(seg.quality || {}), issues: [...issues] };
    // pontuação técnica de tomada (0–1): só técnica, não editorial — para comparar tomadas do mesmo trecho
    const conf = seg.transcript?.confidence;
    const score = 1
      - (issues.has('soft_focus') ? 0.25 : 0) - (issues.has('underexposed') ? 0.2 : 0) - (issues.has('overexposed') ? 0.2 : 0)
      - (issues.has('audio_clipping') ? 0.25 : 0) - (issues.has('black_frames') ? 0.5 : 0)
      - (Number.isFinite(conf) && conf < 0.7 ? (0.7 - conf) : 0);
    seg.quality.technicalScore = r3(Math.max(0, Math.min(1, score)));
  }
  return { described: Object.keys(looks.frames).length, faces: Object.keys(looks.faces).length, describeMs: looks.describeMs, facesMs: looks.facesMs || 0, facesUnavailable: looks.facesUnavailable || null };
}

module.exports = { indexRecord, describeRGB, loadRGB, framingOf, DESCRIPTOR_VERSION };
