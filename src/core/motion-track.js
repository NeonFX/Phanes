'use strict';
/**
 * Rastreamento de região no material filmado: um elemento autoral (texto, marcador, objeto gráfico,
 * máscara) pode SEGUIR algo que se move na imagem real.
 *
 * Método (medição, sem modelo pesado): quadros em tons de cinza a 12–24 fps numa grade de 320 px,
 * correlação cruzada normalizada (NCC) do modelo da região com busca grossa→fina em torno da última
 * posição, nos dois sentidos a partir do instante de referência; o modelo se atualiza devagar quando a
 * confiança é alta e o rastreio para quando a confiança fica baixa (perdido), em vez de inventar
 * trajetória. Escala/rotação/oclusão longa não são modeladas: a confiança e `lost` dizem até onde o
 * caminho vale.
 *
 * Saída: caminho normalizado (0–1 na fonte) em tempo da fonte, salvo em analysis/tracks/<id>.json
 * (id = hash de mídia + parâmetros: cache). Consumidores:
 *   - applyTo {clipId}: keyframes x/y de um clipe de sobreposição da timeline, projetados pelo
 *     enquadramento real do clipe hospedeiro (fit, transform, keyframes e ritmo de velocidade);
 *   - creative_composition sync.tracks → kit trackAt(id, srcTime) dentro do sandbox.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { atomicWriteJsonSync } = require('./storage');

const r4 = v => Math.round(v * 10000) / 10000;
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const AW = 320;

function tracksDir(pid) { const { projectDir } = require('./creative-engine'); const d = path.join(projectDir(pid).analysis, 'tracks'); fs.mkdirSync(d, { recursive: true }); return d; }

function grayFrames(file, from, dur, fps, W, H) {
  const ffmpeg = require('../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', from.toFixed(3), '-t', dur.toFixed(3), '-i', file, '-vf', `fps=${fps},scale=${W}:${H},format=gray`, '-f', 'rawvideo', '-'], { windowsHide: true });
    const chunks = []; let err = '';
    p.stdout.on('data', c => chunks.push(c)); p.stderr.on('data', c => { err += c; });
    p.on('error', reject);
    p.on('close', code => {
      if (code !== 0) return reject(new Error(`ffmpeg falhou ao ler quadros: ${err.slice(0, 200)}`));
      const buf = Buffer.concat(chunks), n = Math.floor(buf.length / (W * H));
      resolve(Array.from({ length: n }, (_, i) => buf.subarray(i * W * H, (i + 1) * W * H)));
    });
  });
}

/** NCC entre o modelo (Float32, tw×th, amostrado com passo st) e a imagem em (x,y). */
function ncc(img, W, tpl, tw, th, x, y, st) {
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
  for (let j = 0; j < th; j += st) {
    const row = (y + j) * W + x, trow = j * tw;
    for (let i = 0; i < tw; i += st) { const a = img[row + i], b = tpl[trow + i]; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++; }
  }
  const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
  if (va < 1e-6 || vb < 1e-6) return 0;
  return (sab - sa * sb / n) / Math.sqrt(va * vb);
}
function patch(img, W, x, y, tw, th) { const t = new Float32Array(tw * th); for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++) t[j * tw + i] = img[(y + j) * W + x + i]; return t; }

function follow(frames, W, H, k0, rect, dir, { minConf = 0.4 } = {}) {
  let [x, y, tw, th] = rect; let tpl = patch(frames[k0], W, x, y, tw, th);
  const st = Math.max(1, Math.round(Math.max(tw, th) / 40));
  const out = []; let lowRun = 0;
  for (let k = k0 + dir; k >= 0 && k < frames.length; k += dir) {
    const img = frames[k], R = Math.max(6, Math.round(Math.max(tw, th) * 0.6));
    let best = { s: -2, x, y };
    for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
      const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx + tw > W || ny + th > H) continue;
      const s = ncc(img, W, tpl, tw, th, nx, ny, st * 2); if (s > best.s) best = { s, x: nx, y: ny };
    }
    const c0 = best; best = { s: -2, x: c0.x, y: c0.y };
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const nx = c0.x + dx, ny = c0.y + dy; if (nx < 0 || ny < 0 || nx + tw > W || ny + th > H) continue;
      const s = ncc(img, W, tpl, tw, th, nx, ny, st); if (s > best.s) best = { s, x: nx, y: ny };
    }
    if (best.s < minConf) { if (++lowRun >= 3) { out.push({ k, lost: true }); break; } out.push({ k, x, y, conf: Math.max(0, best.s), weak: true }); continue; }
    lowRun = 0; x = best.x; y = best.y;
    out.push({ k, x, y, conf: best.s });
    if (best.s > 0.75) { const p = patch(img, W, x, y, tw, th); for (let i = 0; i < tpl.length; i++) tpl[i] = tpl[i] * 0.88 + p[i] * 0.12; }
  }
  return out;
}

const motionTrack = {
  load(pid, id) { try { return JSON.parse(fs.readFileSync(path.join(tracksDir(pid), `${String(id).replace(/[^\w-]/g, '')}.json`), 'utf8')); } catch { return null; } },
  list(pid) { try { return fs.readdirSync(tracksDir(pid)).filter(f => f.endsWith('.json')).map(f => { const t = JSON.parse(fs.readFileSync(path.join(tracksDir(pid), f), 'utf8')); return { id: t.id, mediaName: t.mediaName, label: t.label, from: t.from, to: t.to, coverage: t.summary.coverage }; }); } catch { return []; } },

  /** Região inicial: rect explícito ou rótulo saliente de uma leitura semântica. */
  resolveRect(pid, args) {
    if (Array.isArray(args.rect) && args.rect.length === 4) return { rect: args.rect.map(Number), at: Number(args.at), label: args.label || null };
    if (!args.label) fail('TRACK_TARGET_REQUIRED', 'Informe rect [x,y,w,h] (0–1) + at, ou label de um elemento saliente registrado em media_semantics');
    const sem = require('./scene-semantics').sceneSemantics;
    const scenes = sem.scenes(pid, { mediaNames: [args.mediaName] });
    const cands = scenes.filter(sc => args.sceneId ? sc.seg.id === args.sceneId : !Number.isFinite(+args.at) || (sc.seg.start <= +args.at && sc.seg.end >= +args.at));
    for (const sc of cands) {
      const e = sem.entryFor(pid, sc.seg.id);
      const s = (e?.salient || []).find(x => x.box && fold(x.label).includes(fold(args.label)));
      if (s) return { rect: s.box, at: Number.isFinite(+s.t) ? +s.t : Number.isFinite(+args.at) ? +args.at : (sc.seg.start + sc.seg.end) / 2, label: s.label };
    }
    fail('SALIENT_NOT_FOUND', `Nenhum elemento saliente "${args.label}" com box nas leituras dessa mídia/cena`);
  },

  async track(pid, args = {}, { client = 'mcp-client' } = {}) {
    const ms = require('./media-service').mediaService;
    const mediaName = args.mediaName; if (!mediaName) fail('MEDIA_REQUIRED', 'mediaName');
    const info = ms.lookupMediaSync(pid, mediaName); if (!info?.video || info.isImage) fail('TRACK_NEEDS_VIDEO', 'Rastreamento exige vídeo');
    const target = this.resolveRect(pid, args);
    const at = Math.max(0, Math.min(info.duration - 0.05, target.at));
    if (!Number.isFinite(at)) fail('TRACK_AT_REQUIRED', 'at: instante (s da mídia) em que rect descreve o alvo');
    const [rx, ry, rw, rh] = target.rect;
    if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0.005 || rh <= 0.005 || rx < 0 || ry < 0 || rx + rw > 1.001 || ry + rh > 1.001) fail('INVALID_RECT', 'rect normalizado [x,y,w,h] dentro de 0–1');
    const from = Math.max(0, Number.isFinite(+args.from) ? +args.from : at - 3), to = Math.min(info.duration, Number.isFinite(+args.to) ? +args.to : at + 3);
    if (!(to > from) || at < from || at > to) fail('INVALID_RANGE', 'from ≤ at ≤ to');
    if (to - from > 60) fail('TRACK_TOO_LONG', 'Rastreie até 60 s por chamada');
    const fps = Math.max(6, Math.min(30, Math.round(+args.fps || 15)));
    const W = AW, H = Math.max(2, Math.round(AW * (info.height || 9) / (info.width || 16) / 2) * 2);
    const mi = require('./media-intelligence-service').mediaIntelligenceService;
    const fp = mi.loadRecord(pid, mediaName)?.fingerprint?.hash || `${info.size || ''}-${info.duration}`;
    const id = `trk-${crypto.createHash('sha1').update(JSON.stringify({ fp, mediaName, at: r3(at), rect: target.rect.map(r4), from: r3(from), to: r3(to), fps, v: 1 })).digest('hex').slice(0, 12)}`;
    let tr = this.load(pid, id);
    if (!tr) {
      const started = Date.now();
      const frames = await grayFrames(ms.resolveMediaFile(pid, mediaName), from, to - from, fps, W, H);
      if (frames.length < 2) fail('TRACK_NO_FRAMES', 'Não foi possível ler quadros do intervalo');
      const k0 = Math.max(0, Math.min(frames.length - 1, Math.round((at - from) * fps)));
      const tw = Math.max(8, Math.min(W - 2, Math.round(rw * W))), th = Math.max(8, Math.min(H - 2, Math.round(rh * H)));
      const x0 = Math.max(0, Math.min(W - tw, Math.round(rx * W))), y0 = Math.max(0, Math.min(H - th, Math.round(ry * H)));
      const fwd = follow(frames, W, H, k0, [x0, y0, tw, th], 1), back = follow(frames, W, H, k0, [x0, y0, tw, th], -1);
      const raw = [...back.reverse(), { k: k0, x: x0, y: y0, conf: 1 }, ...fwd].filter(p => !p.lost);
      // suavização leve (3 amostras) sem atravessar trechos fracos
      const pts = raw.map((p, i) => { const nb = raw.slice(Math.max(0, i - 1), i + 2).filter(q => !q.weak || p.weak); const mx = nb.reduce((a, q) => a + q.x, 0) / nb.length, my = nb.reduce((a, q) => a + q.y, 0) / nb.length; return { t: r3(from + p.k / fps), x: r4(mx / W), y: r4(my / H), w: r4(tw / W), h: r4(th / H), conf: r3(p.conf), weak: p.weak || undefined }; });
      const lostFwd = fwd.some(p => p.lost), lostBack = back.some(p => p.lost);
      const path_ = pts.map(p => [p.x + p.w / 2, p.y + p.h / 2]);
      const travel = path_.reduce((a, p, i) => i ? a + Math.hypot(p[0] - path_[i - 1][0], p[1] - path_[i - 1][1]) : 0, 0);
      tr = { id, version: 1, mediaName, label: target.label || args.label || null, at: r3(at), rect: target.rect.map(r4), from: r3(from), to: r3(to), fps, grid: [W, H], fingerprint: fp, createdAt: new Date().toISOString(), createdBy: client,
        samples: pts, summary: { coverage: r3((pts.length) / Math.max(1, frames.length)), validFrom: pts[0]?.t, validTo: pts[pts.length - 1]?.t, lost: { forward: lostFwd, backward: lostBack }, meanConf: r3(pts.reduce((a, p) => a + p.conf, 0) / pts.length), travel: r3(travel), weakSamples: pts.filter(p => p.weak).length, ms: Date.now() - started },
        limits: 'Translação 2D por correlação; escala/rotação/oclusão longa não são modeladas. Use validFrom–validTo e conf.' };
      atomicWriteJsonSync(path.join(tracksDir(pid), `${id}.json`), tr);
    }
    const out = { id: tr.id, mediaName, label: tr.label, from: tr.from, to: tr.to, summary: tr.summary, limits: tr.limits, samples: tr.samples.length > 60 ? tr.samples.filter((_, i) => i % Math.ceil(tr.samples.length / 60) === 0) : tr.samples, usage: 'creative_composition sync.tracks:[{id}] → import { trackAt } from "creative/kit"; trackAt(id, srcTime) → {x,y,w,h,conf} (0–1 da fonte).' };
    if (args.applyTo?.clipId) out.applied = this.applyToClip(pid, tr, args.applyTo, { client, expectedRevision: args.expectedRevision });
    return out;
  },

  /** Projeta o caminho no quadro de saída pelo clipe hospedeiro e grava keyframes x/y no clipe alvo. */
  applyToClip(pid, tr, opts, { client, expectedRevision } = {}) {
    const { timelineEngine } = require('./timeline-engine');
    const comp = require('./compositor');
    const tl = timelineEngine.getTimeline(pid);
    const clip = tl.clips.find(c => c.id === opts.clipId); if (!clip) fail('CLIP_NOT_FOUND', `Clipe ${opts.clipId} não existe`);
    const hosts = tl.clips.filter(c => c.mediaName === tr.mediaName && c.id !== clip.id && (!opts.hostClipId || c.id === opts.hostClipId));
    const W = tl.settings.width, H = tl.settings.height;
    const anchor = opts.anchor || 'center', off = Array.isArray(opts.offset) ? opts.offset.map(Number) : [0, 0];
    const kx = [], ky = []; let host = null;
    for (const s of tr.samples) {
      if (s.weak) continue;
      for (const h of hosts) {
        if (s.t < (h.inPoint || 0) - 1e-3) continue;
        let lt; try { lt = comp.localTimeForSource(h, s.t); } catch { lt = (s.t - (h.inPoint || 0)) / (h.speed || 1); }
        if (lt < 0 || lt > h.duration) continue;
        const T = h.start + lt; if (T < clip.start || T > clip.start + clip.duration) continue;
        let st = { x: h.transform?.x || 0, y: h.transform?.y || 0, scale: h.transform?.scale ?? 1, dx: 0, dy: 0, sm: 1 };
        try { st = { ...st, ...comp.evalState(tl, { clip: h, localT: lt }) }; } catch {}
        const k = h.transform?.fit === 'fill' ? null : (h.transform?.fit === 'cover' ? Math.max(W / tr.grid[0], H / tr.grid[1]) : Math.min(W / tr.grid[0], H / tr.grid[1]));
        const bw = h.transform?.fit === 'fill' ? W : tr.grid[0] * k, bh = h.transform?.fit === 'fill' ? H : tr.grid[1] * k, sc = (st.scale || 1) * (st.sm || 1);
        const u = s.x + (anchor === 'top' ? s.w / 2 : anchor === 'left' ? 0 : s.w / 2), v = s.y + (anchor === 'top' ? 0 : s.h / 2);
        const px = W / 2 + (st.x || 0) + (st.dx || 0) + (u - 0.5) * bw * sc, py = H / 2 + (st.y || 0) + (st.dy || 0) + (v - 0.5) * bh * sc;
        kx.push({ t: r3(T - clip.start), v: Math.round(px - W / 2 + off[0]), e: 'linear' }); ky.push({ t: r3(T - clip.start), v: Math.round(py - H / 2 + off[1]), e: 'linear' });
        host = h.id; break;
      }
    }
    if (kx.length < 2) fail('TRACK_NOT_VISIBLE', 'O caminho não cai em nenhum trecho em que um clipe desta mídia aparece durante o clipe alvo');
    const r = timelineEngine.applyOperations(pid, [{ type: 'applyKeyframes', clipId: clip.id, keyframes: { x: kx, y: ky } }], { expectedRevision, client, tool: 'media_semantics', summary: `Clipe ${clip.id} segue "${tr.label || tr.id}"` });
    return { clipId: clip.id, hostClipId: host, keyframes: kx.length, revision: r.revision, note: 'x/y relativos ao centro do quadro; câmera/keyframes do hospedeiro já projetados.' };
  }
};

module.exports = { motionTrack };
