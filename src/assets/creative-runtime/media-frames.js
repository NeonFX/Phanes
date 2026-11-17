// Creative Studio — quadros de mídia pré-decodificados (lado do sandbox).
// O worker confiável decodifica sequencialmente (FFmpeg) os quadros que cada <video> precisa no bloco e
// os entrega como imagens do próprio servidor de assets; aqui eles substituem o <video> em todos os
// caminhos de desenho (Canvas 2D, OffscreenCanvas, createPattern, createImageBitmap, WebGL), sem seek.
// O <video> continua sendo o objeto que a composição conhece (videoWidth, currentTime = alvo).
// Um uso que não sabemos substituir é registrado como "miss" e o worker refaz o quadro com seek real.
// Nada aqui amplia acesso: as imagens vêm do mesmo servidor/CSP (img-src host/assets/).
(() => {
  if (window.__creativeMediaFrames) return;
  const CT = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  const subst = new WeakMap(); // video -> { img, w, h, kx, ky, target }
  const ctxAttrs = new WeakMap(); // canvas -> { type, alpha }
  const misses = new Set();
  const index = v => [...document.querySelectorAll('video')].indexOf(v);
  const miss = v => { misses.add(index(v)); };

  // contexto de cada canvas: necessário para saber se um canvas cobre o vídeo de forma opaca
  const nativeGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const c = nativeGetContext.call(this, type, attrs);
    if (c && !ctxAttrs.has(this)) { let alpha = true; try { alpha = c.getContextAttributes?.().alpha !== false; } catch {} ctxAttrs.set(this, { type: String(type), alpha }); }
    return c;
  };

  const sub = src => (src instanceof HTMLVideoElement ? subst.get(src) : null) || null;
  const patch2d = proto => {
    if (!proto) return;
    const drawImage = proto.drawImage;
    proto.drawImage = function (src, ...a) {
      const s = sub(src); if (!s) return drawImage.call(this, src, ...a);
      if (a.length === 2) return drawImage.call(this, s.img, a[0], a[1], s.w, s.h);
      if (a.length === 4) return drawImage.call(this, s.img, a[0], a[1], a[2], a[3]);
      if (a.length === 8) return drawImage.call(this, s.img, a[0] * s.kx, a[1] * s.ky, a[2] * s.kx, a[3] * s.ky, a[4], a[5], a[6], a[7]);
      miss(src); return drawImage.call(this, src, ...a);
    };
    const createPattern = proto.createPattern;
    proto.createPattern = function (src, rep) { const s = sub(src); if (s && (s.kx !== 1 || s.ky !== 1)) miss(src); return createPattern.call(this, s && s.kx === 1 && s.ky === 1 ? s.img : src, rep); };
  };
  patch2d(window.CanvasRenderingContext2D?.prototype); patch2d(window.OffscreenCanvasRenderingContext2D?.prototype);
  const nativeBitmap = window.createImageBitmap;
  if (nativeBitmap) window.createImageBitmap = function (src, ...a) {
    const s = sub(src); if (!s) return nativeBitmap.call(this, src, ...a);
    if (a.length >= 4) return nativeBitmap.call(this, s.img, a[0] * s.kx, a[1] * s.ky, a[2] * s.kx, a[3] * s.ky, ...a.slice(4));
    return nativeBitmap.call(this, s.img, { resizeWidth: s.w, resizeHeight: s.h, ...(a[0] || {}) });
  };
  for (const G of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!G) continue;
    for (const m of ['texImage2D', 'texSubImage2D']) {
      const native = G.prototype[m];
      G.prototype[m] = function (...a) {
        const last = a[a.length - 1], s = sub(last);
        if (!s) return native.apply(this, a);
        // a forma com largura/altura explícitas só é equivalente na escala 1
        if (s.kx === 1 && s.ky === 1 || (m === 'texImage2D' && a.length === 6) || (m === 'texSubImage2D' && a.length === 7)) {
          if (s.kx !== 1 || s.ky !== 1) miss(last);
          a[a.length - 1] = s.img; return native.apply(this, a);
        }
        miss(last); return native.apply(this, a);
      };
    }
  }

  // Tempo da origem para o tempo t da composição (mesma regra do seek real):
  // data-segments='[[t0, src0, rate?], …]' segue os cortes; senão data-start/data-media-start/data-rate.
  const targetFor = (v, t) => {
    let segs = null; if (v.dataset.segments) { try { segs = JSON.parse(v.dataset.segments); } catch {} }
    const seg = Array.isArray(segs) ? segs.filter(x => Array.isArray(x) && t >= Number(x[0])).pop() : null;
    if (seg) return Math.max(0, Number(seg[1]) + (t - Number(seg[0])) * (Number.isFinite(Number(seg[2])) && seg.length > 2 ? Number(seg[2]) : 1));
    const rate = Number(v.dataset.rate ?? 1);
    return Math.max(0, Number(v.dataset.mediaStart || 0) + (t - Number(v.dataset.start || 0)) * (Number.isFinite(rate) ? rate : 1));
  };

  // url -> Promise<HTMLImageElement>. O quadro é desenhado UMA vez (decodificação síncrona) num canvas por
  // vídeo, reutilizado a cada quadro; o canvas é o que substitui o <video>. Medido: drawImage de um <img>
  // grande re-decodifica a cada desenho (captura 10× mais lenta) e createImageBitmap/decode() às vezes não
  // resolvem no Chromium determinístico do render (travava o quadro).
  // Quadro cru (base64 RGB/RGBA vindo do worker) → ImageData → canvas em CPU reutilizado por vídeo. O canvas
  // substitui o <video> nos desenhos. Sem <img>/decodificação: dentro do Job o cache de imagens decodificadas
  // do Chromium não é liberado e o renderer estourava a memória (medido, 330–370 MB).
  const bytesOf = b64 => Uint8Array.fromBase64 ? Uint8Array.fromBase64(b64) : Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const toImageData = ({ b64, w, h, rgba }) => {
    const src = bytesOf(b64), out = new ImageData(w, h), d = out.data;
    if (rgba) d.set(src); else for (let i = 0, j = 0; i < src.length; i += 3, j += 4) { d[j] = src[i]; d[j + 1] = src[i + 1]; d[j + 2] = src[i + 2]; d[j + 3] = 255; }
    return out;
  };
  const paint = (c, frame) => {
    if (c.width !== frame.w || c.height !== frame.h) { c.width = frame.w; c.height = frame.h; }
    c.getContext('2d', { willReadFrequently: true }).putImageData(toImageData(frame), 0, 0);
    return c;
  };
  const surfaces = new WeakMap(); // video -> canvas com o quadro atual
  const present = (v, frame, target) => {
    const w = v.videoWidth, h = v.videoHeight;
    if (!w || !h) throw new Error('video metadata unavailable');
    let c = surfaces.get(v); if (!c) { c = document.createElement('canvas'); surfaces.set(v, c); }
    paint(c, frame);
    subst.set(v, { img: c, w, h, kx: c.width / w, ky: c.height / h, target });
    if (!Object.getOwnPropertyDescriptor(v, 'currentTime')) Object.defineProperty(v, 'currentTime', { configurable: true, get() { const s = subst.get(v); return s ? s.target : CT.get.call(v); }, set(x) { CT.set.call(v, x); } });
  };
  const clear = v => { subst.delete(v); };

  // O <video> aparece no DOM? Não aparece se estiver invisível/fora do quadro ou se UM elemento opaco acima
  // dele (canvas sem alfa ou fundo sólido; sem cantos, recorte, máscara, rotação, opacidade, filtro ou blend)
  // contém toda a área visível do vídeo. Na dúvida, "visível" (o vídeo recebe o seek real).
  const straight = el => { for (let e = el; e; e = e.parentElement) { const t = getComputedStyle(e).transform; if (t && t !== 'none') { const m = new DOMMatrix(t); if (!m.is2D || Math.abs(m.b) > 1e-9 || Math.abs(m.c) > 1e-9) return false; } } return true; };
  const effectiveOpacity = el => { let op = 1; for (let e = el; e && op > 0; e = e.parentElement) { const cs = getComputedStyle(e); op *= parseFloat(cs.opacity); if (cs.mixBlendMode !== 'normal' || cs.filter !== 'none') return -1; } return op; };
  const opaqueCover = el => {
    if (el instanceof HTMLVideoElement || el instanceof HTMLImageElement) return false;
    const cs = getComputedStyle(el);
    if (cs.borderRadius !== '0px' || cs.clipPath !== 'none' || (cs.maskImage && cs.maskImage !== 'none')) return false;
    if (effectiveOpacity(el) !== 1 || !straight(el)) return false;
    if (el instanceof HTMLCanvasElement) { const a = ctxAttrs.get(el); if (a && a.alpha === false) return true; }
    const m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor); if (!m) return false;
    const parts = m[1].split(',').map(Number); return parts.length < 4 || parts[3] >= 1;
  };
  const domVisible = v => {
    if (v.checkVisibility && !v.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = v.getBoundingClientRect(), x0 = Math.max(0, r.left), y0 = Math.max(0, r.top), x1 = Math.min(innerWidth, r.right), y1 = Math.min(innerHeight, r.bottom);
    if (x1 - x0 < 1 || y1 - y0 < 1) return false;
    for (const el of document.elementsFromPoint((x0 + x1) / 2, (y0 + y1) / 2)) {
      if (el === v) return true;
      if (!opaqueCover(el)) continue;
      const c = el.getBoundingClientRect();
      if (c.left <= x0 && c.top <= y0 && c.right >= x1 && c.bottom >= y1) return false;
    }
    return true;
  };
  // Vídeo substituído e coberto: escondido só durante a captura (pixels idênticos, pois está coberto) e
  // restaurado antes do próximo render. Um <video> nunca reposicionado fica ocioso no Chromium e a captura
  // chegou a esperar 15 s por ele (medido); escondido, ele sai da composição de camadas.
  const parked = new Map(); // video -> visibility inline original
  const park = v => { if (parked.has(v)) return; parked.set(v, [v.style.getPropertyValue('visibility'), v.style.getPropertyPriority('visibility')]); v.style.setProperty('visibility', 'hidden', 'important'); };
  const unparkAll = () => { for (const [v, [val, pri]] of parked) { if (val) v.style.setProperty('visibility', val, pri); else v.style.removeProperty('visibility'); } parked.clear(); };

  // Seek real (caminho original): espera 'seeked' E o quadro apresentado (requestVideoFrameCallback);
  // o primeiro seek após a carga pode apresentar um quadro antigo (~1 s antes no Chromium): confere o
  // mediaTime apresentado e repete até casar com o alvo.
  const seek = async (v, target) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const presented = v.requestVideoFrameCallback ? new Promise(resolve => { const id = v.requestVideoFrameCallback((n, meta) => resolve(meta?.mediaTime)); setTimeout(() => { v.cancelVideoFrameCallback?.(id); resolve(null); }, 1500); }) : Promise.resolve(null);
      await new Promise((resolve, reject) => { v.addEventListener('seeked', resolve, { once: true }); v.addEventListener('error', reject, { once: true }); CT.set.call(v, attempt % 2 ? target + 1e-4 : target); });
      const mediaTime = await presented;
      if (mediaTime == null || Math.abs(mediaTime - target) <= 0.1) { v.__presentedFor = target; return mediaTime; }
    }
    v.__presentedFor = target; return null;
  };
  // Verificação de equivalência: o quadro que o seek real apresenta vs imagens candidatas, em 1:1 (diferença
  // média 0–255 numa grade de 1 a cada 3 px). Em 1:1 porque o Chromium reamostra <video> e bitmaps com filtros
  // diferentes ao reduzir (medido: 0,86 em 1:1 vs 5,5 em 384 px para o mesmo quadro).
  let cmp = null;
  const compare = async ({ index, target, frames, debug }) => {
    const v = [...document.querySelectorAll('video')][index]; clear(v);
    const presented = await seek(v, target);
    const VW = v.videoWidth, VH = v.videoHeight;
    // 3 recortes 1:1 (centro e terços): sem reamostragem e com pouca memória (heap de 128 MB no renderer)
    const cw = Math.min(480, VW), chh = Math.min(270, VH);
    const crops = [[(VW - cw) / 2, (VH - chh) / 2], [VW / 6, VH / 5], [VW * 5 / 6 - cw, VH * 4 / 5 - chh]].map(([x, y]) => [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))]);
    cmp ||= document.createElement('canvas'); cmp.width = cw; cmp.height = chh * crops.length;
    const g = cmp.getContext('2d', { willReadFrequently: true });
    const read = src => { g.clearRect(0, 0, cw, cmp.height); crops.forEach(([x, y], j) => g.drawImage(src, x, y, cw, chh, 0, j * chh, cw, chh)); return g.getImageData(0, 0, cw, cmp.height).data; };
    const avg = (d, f) => { let s = 0; for (let i = 0; i < d.length; i += 4) s += f(i); return s / (d.length / 4); };
    const ref = read(v), diffs = [], means = [+avg(ref, i => (ref[i] + ref[i + 1] + ref[i + 2]) / 3).toFixed(2)], shots = [];
    if (debug) shots.push(cmp.toDataURL());
    const scratch = document.createElement('canvas');
    for (const frame of frames) {
      const d = read(paint(scratch, frame));
      diffs.push(avg(d, i => (Math.abs(d[i] - ref[i]) + Math.abs(d[i + 1] - ref[i + 1]) + Math.abs(d[i + 2] - ref[i + 2])) / 3));
      means.push(+avg(d, i => (d[i] + d[i + 1] + d[i + 2]) / 3).toFixed(2));
      if (debug && shots.length === 1) shots.push(cmp.toDataURL());
    }
    return { diffs, presented, means, size: [VW, VH], ...(debug ? { shots } : {}) };
  };

  window.__creativeMediaFrames = {
    targetFor, present, clear, domVisible, park, unparkAll, CT, seek, compare,
    active: v => subst.has(v),
    takeMisses: () => { const m = [...misses]; misses.clear(); return m; },
    // inventário para o plano do worker: vídeos, origem e alvo de cada quadro do bloco
    plan: times => [...document.querySelectorAll('video')].map((v, i) => ({ index: i, src: v.currentSrc || v.src, w: v.videoWidth, h: v.videoHeight, targets: times.map(t => targetFor(v, t)) }))
  };
})();
