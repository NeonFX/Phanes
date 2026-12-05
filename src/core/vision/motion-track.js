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
const { atomicWriteJsonSync } = require('../lib/atomic-fs');

const r4 = v => Math.round(v * 10000) / 10000;
const r3 = v => Math.round(v * 1000) / 1000;
const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const AW = 320;

function tracksDir(pid) { const { projectDir } = require('../creative/creative-engine'); const d = path.join(projectDir(pid).analysis, 'tracks'); fs.mkdirSync(d, { recursive: true }); return d; }

function grayFrames(file, from, dur, fps, W, H) {
  const ffmpeg = require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path;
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

/** Reamostra (bilinear) um patch sw×sh para dw×dh. */
function resample(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src.slice();
  const out = new Float32Array(dw * dh), kx = sw / dw, ky = sh / dh;
  for (let j = 0; j < dh; j++) {
    const fy = Math.min(sh - 1, Math.max(0, (j + 0.5) * ky - 0.5)), y0 = fy | 0, y1 = Math.min(sh - 1, y0 + 1), ty = fy - y0;
    for (let i = 0; i < dw; i++) {
      const fx = Math.min(sw - 1, Math.max(0, (i + 0.5) * kx - 0.5)), x0 = fx | 0, x1 = Math.min(sw - 1, x0 + 1), tx = fx - x0;
      const a = src[y0 * sw + x0], b = src[y0 * sw + x1], c = src[y1 * sw + x0], d = src[y1 * sw + x1];
      out[j * dw + i] = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
    }
  }
  return out;
}

/**
 * Segue a região quadro a quadro. Com scale=true também mede o tamanho: a cada quadro testa a janela 3% e 6% menor e
 * maior em torno do melhor encaixe e fica com a escala que casa melhor com o modelo (objeto que se aproxima
 * ou se afasta). s é a escala relativa ao quadro de referência.
 */
function follow(frames, W, H, k0, rect, dir, { minConf = 0.4, scale = false } = {}) {
  const [x0, y0, tw, th] = rect;
  const tpl = patch(frames[k0], W, x0, y0, tw, th);
  let sc = 1, cur = { w: tw, h: th, t: tpl };
  const sized = s => { const w = Math.max(8, Math.min(W - 2, Math.round(tw * s))), h = Math.max(8, Math.min(H - 2, Math.round(th * s))); return { w, h, t: resample(tpl, tw, th, w, h) }; };
  let cx = x0 + tw / 2, cy = y0 + th / 2;
  const out = []; let lowRun = 0;
  const fits = (nx, ny, w, h) => nx >= 0 && ny >= 0 && nx + w <= W && ny + h <= H;
  for (let k = k0 + dir; k >= 0 && k < frames.length; k += dir) {
    const img = frames[k], { w: cw, h: ch } = cur;
    const st = Math.max(1, Math.round(Math.max(cw, ch) / 40)), R = Math.max(6, Math.round(Math.max(cw, ch) * 0.6));
    const x = Math.round(cx - cw / 2), y = Math.round(cy - ch / 2);
    let best = { s: -2, x, y };
    for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
      const nx = x + dx, ny = y + dy; if (!fits(nx, ny, cw, ch)) continue;
      const s = ncc(img, W, cur.t, cw, ch, nx, ny, st * 2); if (s > best.s) best = { s, x: nx, y: ny };
    }
    const c0 = best; best = { s: -2, x: c0.x, y: c0.y };
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const nx = c0.x + dx, ny = c0.y + dy; if (!fits(nx, ny, cw, ch)) continue;
      const s = ncc(img, W, cur.t, cw, ch, nx, ny, st); if (s > best.s) best = { s, x: nx, y: ny };
    }
    let next = cur, ns = sc;
    if (scale && best.s >= minConf) {
      const bcx = best.x + cw / 2, bcy = best.y + ch / 2;
      for (const f of [0.94, 0.97, 1 / 0.97, 1 / 0.94]) {
        const s2 = Math.max(0.25, Math.min(4, sc * f)), cand = sized(s2);
        if (cand.w === cw && cand.h === ch) continue;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.round(bcx - cand.w / 2) + dx, ny = Math.round(bcy - cand.h / 2) + dy; if (!fits(nx, ny, cand.w, cand.h)) continue;
          const s = ncc(img, W, cand.t, cand.w, cand.h, nx, ny, Math.max(1, Math.round(Math.max(cand.w, cand.h) / 40)));
          // a escala nova precisa ganhar com folga: ruído de 1% não faz o texto pulsar
          if (s > best.s + 0.002) { best = { s, x: nx, y: ny }; next = cand; ns = s2; }
        }
      }
    }
    if (best.s < minConf) { if (++lowRun >= 3) { out.push({ k, lost: true }); break; } out.push({ k, x, y, w: cw, h: ch, s: sc, conf: Math.max(0, best.s), weak: true }); continue; }
    lowRun = 0; cur = next; sc = ns;
    cx = best.x + cur.w / 2; cy = best.y + cur.h / 2;
    out.push({ k, x: best.x, y: best.y, w: cur.w, h: cur.h, s: sc, conf: best.s });
    if (best.s > 0.75) {
      const p = resample(patch(img, W, best.x, best.y, cur.w, cur.h), cur.w, cur.h, tw, th);
      for (let i = 0; i < tpl.length; i++) tpl[i] = tpl[i] * 0.88 + p[i] * 0.12;
      if (scale) cur = sized(sc); else cur = { w: tw, h: th, t: tpl };
    }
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
    const ms = require('../media/media-service').mediaService;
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
    const scale = args.scale === true;
    const id = `trk-${crypto.createHash('sha1').update(JSON.stringify({ fp, mediaName, at: r3(at), rect: target.rect.map(r4), from: r3(from), to: r3(to), fps, v: 1, ...(scale ? { scale: 2 } : {}) })).digest('hex').slice(0, 12)}`;
    let tr = this.load(pid, id);
    if (!tr) {
      const started = Date.now();
      const frames = await grayFrames(ms.resolveMediaFile(pid, mediaName), from, to - from, fps, W, H);
      if (frames.length < 2) fail('TRACK_NO_FRAMES', 'Não foi possível ler quadros do intervalo');
      const k0 = Math.max(0, Math.min(frames.length - 1, Math.round((at - from) * fps)));
      const tw = Math.max(8, Math.min(W - 2, Math.round(rw * W))), th = Math.max(8, Math.min(H - 2, Math.round(rh * H)));
      const x0 = Math.max(0, Math.min(W - tw, Math.round(rx * W))), y0 = Math.max(0, Math.min(H - th, Math.round(ry * H)));
      const fwd = follow(frames, W, H, k0, [x0, y0, tw, th], 1, { scale }), back = follow(frames, W, H, k0, [x0, y0, tw, th], -1, { scale });
      const raw = [...back.reverse(), { k: k0, x: x0, y: y0, w: tw, h: th, s: 1, conf: 1 }, ...fwd].filter(p => !p.lost);
      // suavização leve sem atravessar trechos fracos: centro em 3 amostras, escala em 5 (o tamanho oscila mais)
      const near = (i, r, p) => raw.slice(Math.max(0, i - r), i + r + 1).filter(q => !q.weak || p.weak);
      const pts = raw.map((p, i) => {
        const nb = near(i, 1, p), sb = near(i, 2, p);
        const mx = nb.reduce((a, q) => a + q.x + q.w / 2, 0) / nb.length, my = nb.reduce((a, q) => a + q.y + q.h / 2, 0) / nb.length;
        const s = scale ? sb.reduce((a, q) => a + q.s, 0) / sb.length : 1;
        const w = scale ? tw * s : tw, h = scale ? th * s : th;
        return { t: r3(from + p.k / fps), x: r4((mx - w / 2) / W), y: r4((my - h / 2) / H), w: r4(w / W), h: r4(h / H), ...(scale ? { s: r3(s) } : {}), conf: r3(p.conf), weak: p.weak || undefined };
      });
      const lostFwd = fwd.some(p => p.lost), lostBack = back.some(p => p.lost);
      const path_ = pts.map(p => [p.x + p.w / 2, p.y + p.h / 2]);
      const travel = path_.reduce((a, p, i) => i ? a + Math.hypot(p[0] - path_[i - 1][0], p[1] - path_[i - 1][1]) : 0, 0);
      tr = { id, version: 1, scale, mediaName, label: target.label || args.label || null, at: r3(at), rect: target.rect.map(r4), from: r3(from), to: r3(to), fps, grid: [W, H], fingerprint: fp, createdAt: new Date().toISOString(), createdBy: client,
        samples: pts, summary: { coverage: r3((pts.length) / Math.max(1, frames.length)), validFrom: pts[0]?.t, validTo: pts[pts.length - 1]?.t, lost: { forward: lostFwd, backward: lostBack }, meanConf: r3(pts.reduce((a, p) => a + p.conf, 0) / pts.length), travel: r3(travel), weakSamples: pts.filter(p => p.weak).length, ms: Date.now() - started },
        limits: scale ? 'Posição e tamanho por correlação em várias escalas; rotação e oclusão longa não são modeladas. Use validFrom–validTo e conf.' : 'Translação 2D por correlação; escala/rotação/oclusão longa não são modeladas. Use validFrom–validTo e conf.' };
      atomicWriteJsonSync(path.join(tracksDir(pid), `${id}.json`), tr);
    }
    const out = { id: tr.id, mediaName, label: tr.label, from: tr.from, to: tr.to, summary: tr.summary, limits: tr.limits, samples: tr.samples.length > 60 ? tr.samples.filter((_, i) => i % Math.ceil(tr.samples.length / 60) === 0) : tr.samples, usage: 'creative_composition sync.tracks:[{id}] → import { trackAt } from "creative/kit"; trackAt(id, srcTime) → {x,y,w,h,conf} (0–1 da fonte).' };
    if (args.applyTo?.clipId) out.applied = this.applyToClip(pid, tr, args.applyTo, { client, expectedRevision: args.expectedRevision });
    return out;
  },

  /** Projeta o caminho no quadro de saída pelo clipe hospedeiro e grava keyframes x/y no clipe alvo. */
  applyToClip(pid, tr, opts, { client, expectedRevision } = {}) {
    const { timelineEngine } = require('../timeline/timeline-engine');
    const comp = require('../../engine/compositor');
    const tl = timelineEngine.getTimeline(pid);
    const clip = tl.clips.find(c => c.id === opts.clipId); if (!clip) fail('CLIP_NOT_FOUND', `Clipe ${opts.clipId} não existe`);
    const hosts = tl.clips.filter(c => c.mediaName === tr.mediaName && c.id !== clip.id && (!opts.hostClipId || c.id === opts.hostClipId));
    const W = tl.settings.width, H = tl.settings.height;
    const anchor = opts.anchor || 'center', off = Array.isArray(opts.offset) ? opts.offset.map(Number) : [0, 0];
    // seguir o tamanho: escala do clipe = escala de agora × (tamanho do objeto na tela ÷ tamanho no instante do pino);
    // o deslocamento até o objeto acompanha (texto em cima da cabeça continua em cima quando ela cresce)
    const followScale = opts.followScale === true && tr.scale;
    const baseScale = Number.isFinite(+opts.baseScale) ? +opts.baseScale : Number(clip.transform?.scale ?? 1);
    const refT = Number.isFinite(+opts.refTime) ? +opts.refTime : tr.at;
    let refSize = null;
    const kx = [], ky = [], ks = []; let host = null;
    const pending = [];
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
        const size = (s.s || 1) * sc;
        pending.push({ t: r3(T - clip.start), px, py, size, src: s.t });
        host = h.id; break;
      }
    }
    if (pending.length < 2) fail('TRACK_NOT_VISIBLE', 'O caminho não cai em nenhum trecho em que um clipe desta mídia aparece durante o clipe alvo');
    const ref = pending.reduce((b, p) => Math.abs(p.src - refT) < Math.abs(b.src - refT) ? p : b, pending[0]);
    refSize = ref.size || 1;
    // keepOffset: o clipe fica onde está agora em relação ao objeto (o texto ao lado da cabeça continua ao lado)
    if (opts.keepOffset) {
      const lt = Math.max(0, Math.min(clip.duration, ref.t));
      const cxNow = Number.isFinite(+opts.at?.[0]) ? +opts.at[0] : comp.prop(clip, 'x', lt), cyNow = Number.isFinite(+opts.at?.[1]) ? +opts.at[1] : comp.prop(clip, 'y', lt);
      off[0] = cxNow - (ref.px - W / 2); off[1] = cyNow - (ref.py - H / 2);
    }
    for (const p of pending) {
      const k = followScale ? p.size / refSize : 1;
      kx.push({ t: p.t, v: Math.round(p.px - W / 2 + off[0] * k), e: 'linear' });
      ky.push({ t: p.t, v: Math.round(p.py - H / 2 + off[1] * k), e: 'linear' });
      if (followScale) ks.push({ t: p.t, v: Math.round(baseScale * k * 1000) / 1000, e: 'linear' });
    }
    const keyframes = { x: kx, y: ky, ...(followScale ? { scale: ks } : opts.clearScale ? { scale: [] } : {}) };
    const ops = [{ type: 'applyKeyframes', clipId: clip.id, keyframes }];
    // o vínculo fica no clipe: soltar, refazer e a interface sabem a que o clipe está preso
    if (opts.pin) ops.push({ type: 'setPin', clipId: clip.id, pin: { trackId: tr.id, hostClipId: host, label: tr.label || null, followScale: Boolean(followScale), offset: off.map(Math.round), baseScale: followScale ? baseScale : undefined, refTime: r3(refT), coverage: tr.summary?.coverage, meanConf: tr.summary?.meanConf } });
    const r = timelineEngine.applyOperations(pid, ops, { expectedRevision, client, tool: 'media_semantics', summary: `Clipe ${clip.id} segue "${tr.label || tr.id}"` });
    const lastT = kx[kx.length - 1].t, firstT = kx[0].t;
    return { clipId: clip.id, hostClipId: host, keyframes: kx.length, followScale: Boolean(followScale), span: [firstT, lastT], covers: r3((lastT - firstT) / Math.max(0.001, clip.duration)), revision: r.revision, note: 'x/y relativos ao centro do quadro; câmera/keyframes do hospedeiro já projetados.' };
  },

  /**
   * Fixar um clipe (texto, figurinha, imagem, gráfico) num objeto do vídeo, como nos editores de celular.
   * rect [x,y,w,h] 0–1 no vídeo hospedeiro no instante `time` da timeline. O caminho cobre o tempo do clipe na tela;
   * followScale também acompanha o tamanho. O clipe mantém a distância que tem hoje até o objeto.
   */
  async pin(pid, { clipId, hostClipId, rect, time, followScale = true, label } = {}, { client = 'editor' } = {}) {
    const { timelineEngine } = require('../timeline/timeline-engine');
    const comp = require('../../engine/compositor');
    const tl = timelineEngine.getTimeline(pid);
    const clip = tl.clips.find(c => c.id === clipId); if (!clip) fail('CLIP_NOT_FOUND', `Clipe ${clipId} não existe`, 404);
    const t = Number.isFinite(+time) ? +time : clip.start;
    const host = hostClipId ? tl.clips.find(c => c.id === hostClipId)
      : tl.clips.filter(c => c.id !== clip.id && c.mediaName && c.mediaKind === 'video' && c.type !== 'audio' && !c.freeze && !c.subject && t >= c.start && t < c.start + c.duration)
        .sort((a, b) => (tl.tracks.find(x => x.id === a.trackId)?.index ?? 0) - (tl.tracks.find(x => x.id === b.trackId)?.index ?? 0))[0];
    if (!host?.mediaName || host.mediaKind !== 'video' || host.freeze) fail('PIN_NO_VIDEO', 'Coloque a agulha sobre o vídeo que mostra o objeto.');
    if (host.speedRamp) fail('PIN_RAMP', 'O vídeo tem rampa de velocidade: fixe num trecho sem rampa.');
    const tt = comp.clamp(t, host.start, host.start + host.duration - 0.04);
    const at = comp.sourceTime(host, tt - host.start);
    // o clipe na tela, dentro do vídeo hospedeiro (até 60 s em volta do instante escolhido)
    const a = Math.max(host.start, clip.start), b = Math.min(host.start + host.duration, clip.start + clip.duration);
    let from = comp.sourceTime(host, Math.max(0, a - host.start)), to = comp.sourceTime(host, Math.max(0, b - host.start - 1e-3));
    if (to - from > 58) { from = Math.max(from, at - 29); to = Math.min(to, from + 58); }
    from = Math.min(from, at); to = Math.max(to, at + 0.1);
    const res = await this.track(pid, { mediaName: host.mediaName, rect, at, from, to, scale: followScale !== false, label: label || 'Objeto' }, { client });
    const tr = this.load(pid, res.id);
    const applied = this.applyToClip(pid, tr, { clipId, hostClipId: host.id, followScale: followScale !== false, refTime: at, keepOffset: true, pin: true }, { client });
    return { ...applied, trackId: tr.id, summary: tr.summary };
  },

  /** Solta o clipe do objeto (limpa os keyframes de posição e, se seguia, de escala). */
  unpin(pid, clipId, { client = 'editor' } = {}) {
    const { timelineEngine } = require('../timeline/timeline-engine');
    const clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId); if (!clip) fail('CLIP_NOT_FOUND', `Clipe ${clipId} não existe`, 404);
    if (!clip.pin) fail('NOT_PINNED', 'Este clipe não está preso a um objeto.');
    const r = timelineEngine.applyOperations(pid, [{ type: 'setPin', clipId, pin: null }], { client, summary: 'Soltar do objeto' });
    return { clipId, revision: r.revision };
  },

  /** Refaz o vínculo com o mesmo objeto (depois de mover ou cortar), com ou sem acompanhar o tamanho. */
  async repin(pid, clipId, { followScale, client = 'editor' } = {}) {
    const { timelineEngine } = require('../timeline/timeline-engine');
    const clip = timelineEngine.getTimeline(pid).clips.find(c => c.id === clipId); if (!clip) fail('CLIP_NOT_FOUND', `Clipe ${clipId} não existe`, 404);
    const p = clip.pin; if (!p) fail('NOT_PINNED', 'Este clipe não está preso a um objeto.');
    const old = this.load(pid, p.trackId); if (!old) fail('TRACK_MISSING', 'O caminho do objeto sumiu. Fixe de novo.');
    const fs_ = followScale === undefined ? p.followScale : Boolean(followScale);
    const tr = fs_ && !old.scale ? this.load(pid, (await this.track(pid, { mediaName: old.mediaName, rect: old.rect, at: old.at, from: old.from, to: old.to, fps: old.fps, scale: true, label: old.label }, { client })).id) : old;
    // mantém a distância de agora até o objeto e a escala de base de antes
    const applied = this.applyToClip(pid, tr, { clipId, hostClipId: p.hostClipId || undefined, followScale: fs_, baseScale: p.baseScale ?? clip.transform?.scale ?? 1, refTime: p.refTime, offset: p.offset, clearScale: p.followScale && !fs_, pin: true }, { client });
    return { ...applied, trackId: tr.id };
  }
};

module.exports = { motionTrack };
