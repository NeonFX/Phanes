"""Mascara de objeto (MobileSAM, ONNX) para o Phanes: a pessoa clica num objeto e a mascara o segue.

    python objects_worker.py <encoder.onnx> <decoder.onnx>

Conversa por linhas JSON (stdin -> stdout); os pixels vao por arquivo:

  {"op":"open","frames":<arquivo>,"w":W,"h":H,"n":N}       quadros RGB24 brutos W x H, um atras do outro
  {"op":"pick","i":k,"points":[[x,y,rotulo]],"size":null,"out":<arquivo>}
        mascara do quadro k (0-255, W*H bytes) para os cliques dados (px do quadro; rotulo 1 = objeto, 0 = fora)
  {"op":"track","i":k,"points":[...],"size":null,"out":<arquivo>}
        mascara de todos os N quadros (N*W*H bytes), seguindo o objeto do quadro k para a frente e para tras
  {"op":"close"}

Seguir: em cada quadro o decodificador recebe a caixa da mascara anterior (deslocada pela velocidade), um ponto
bem dentro dela e a propria mascara anterior. O resultado so vale se continuar parecido com o objeto (area,
sobreposicao, cores); senao o objeto e dado como perdido e a mascara fica vazia ate ele reaparecer.

So numpy e onnxruntime (CPU): nada alem do runtime que o Phanes ja traz.
"""
import json
import sys

import numpy as np
import onnxruntime as ort

SIDE = 1024.0
LOW = 256
REACQUIRE = 20  # quadros-chave tentando reencontrar um objeto perdido (~2 s)


def say(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()


def box_blur(a, r):
    """Media em janela (2r+1) por somas acumuladas, bordas repetidas."""
    p = np.pad(a, r, mode='edge').astype(np.float32)
    c = np.cumsum(p, 0)
    c = np.concatenate([np.zeros((1, c.shape[1]), np.float32), c], 0)
    v = c[2 * r + 1:] - c[:-(2 * r + 1)]
    c = np.cumsum(v, 1)
    c = np.concatenate([np.zeros((c.shape[0], 1), np.float32), c], 1)
    return (c[:, 2 * r + 1:] - c[:, :-(2 * r + 1)]) / float((2 * r + 1) ** 2)


def resize(img, oh, ow):
    """Bilinear (centros de pixel alinhados), HxWxC float32."""
    ih, iw = img.shape[:2]
    ys = np.clip((np.arange(oh, dtype=np.float32) + 0.5) * (ih / oh) - 0.5, 0, ih - 1)
    xs = np.clip((np.arange(ow, dtype=np.float32) + 0.5) * (iw / ow) - 0.5, 0, iw - 1)
    y0 = np.floor(ys).astype(np.int32)
    x0 = np.floor(xs).astype(np.int32)
    y1 = np.minimum(y0 + 1, ih - 1)
    x1 = np.minimum(x0 + 1, iw - 1)
    ty = (ys - y0).reshape(-1, 1, 1)
    tx = (xs - x0).reshape(1, -1, 1)
    top = img[y0][:, x0] * (1 - tx) + img[y0][:, x1] * tx
    bot = img[y1][:, x0] * (1 - tx) + img[y1][:, x1] * tx
    return top * (1 - ty) + bot * ty


def bbox(m):
    ys = np.nonzero(m.any(1))[0]
    xs = np.nonzero(m.any(0))[0]
    if not len(ys) or not len(xs):
        return None
    return [float(xs[0]), float(ys[0]), float(xs[-1] + 1), float(ys[-1] + 1)]


def color_hist(img, m):
    """Histograma 4x4x4 das cores dentro da mascara (amostrado), normalizado."""
    sub = img[::2, ::2][m[::2, ::2]]
    if len(sub) < 8:
        sub = img[m]
    if not len(sub):
        return np.zeros(64, np.float32)
    q = (sub >> 6).astype(np.int32)
    h = np.bincount(q[:, 0] * 16 + q[:, 1] * 4 + q[:, 2], minlength=64).astype(np.float32)
    return h / max(1.0, float(h.sum()))


def shifted(m, dx, dy):
    dx, dy = int(round(dx)), int(round(dy))
    if not dx and not dy:
        return m
    out = np.zeros_like(m)
    h, w = m.shape
    x0, x1 = max(0, dx), min(w, w + dx)
    y0, y1 = max(0, dy), min(h, h + dy)
    if x1 > x0 and y1 > y0:
        out[y0:y1, x0:x1] = m[y0 - dy:y1 - dy, x0 - dx:x1 - dx]
    return out


def iou(a, b):
    u = np.logical_or(a, b).sum()
    return float(np.logical_and(a, b).sum()) / float(u) if u else 0.0


class Sam:
    def __init__(self, enc, dec):
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        self.enc = ort.InferenceSession(enc, sess_options=opts, providers=['CPUExecutionProvider'])
        self.dec = ort.InferenceSession(dec, sess_options=opts, providers=['CPUExecutionProvider'])
        self.frames = None
        self.w = self.h = self.n = 0
        self.cache = (None, None)

    def open(self, path, w, h, n):
        self.frames = np.memmap(path, dtype=np.uint8, mode='r', shape=(n, h, w, 3))
        self.w, self.h, self.n = w, h, n
        self.k = SIDE / max(w, h)
        self.cache = (None, None)

    def embed(self, i, keep=False):
        if self.cache[0] == i:
            return self.cache[1]
        img = np.asarray(self.frames[i], dtype=np.float32)
        if max(self.w, self.h) != int(SIDE):  # o codificador so normaliza e completa ate 1024: o lado maior tem de chegar com 1024
            img = resize(img, max(1, int(round(self.h * self.k))), max(1, int(round(self.w * self.k))))
        e = self.enc.run(None, {'input_image': np.ascontiguousarray(img)})[0]
        if keep:
            self.cache = (i, e)
        return e

    def decode(self, emb, coords, labels, prev=None):
        """coords em px do quadro; devolve (logits HxW x4, notas x4, logits 256 x4)."""
        c = (np.asarray(coords, np.float32) * self.k)[None]
        lab = np.asarray(labels, np.float32)[None]
        if not any(v in (2, 3) for v in labels):  # sem caixa: o ponto de enchimento que o SAM espera
            c = np.concatenate([c, np.zeros((1, 1, 2), np.float32)], 1)
            lab = np.concatenate([lab, -np.ones((1, 1), np.float32)], 1)
        masks, scores, low = self.dec.run(None, {
            'image_embeddings': emb, 'point_coords': c, 'point_labels': lab,
            'mask_input': prev[None, None].astype(np.float32) if prev is not None else np.zeros((1, 1, LOW, LOW), np.float32),
            'has_mask_input': np.array([1.0 if prev is not None else 0.0], np.float32),
            'orig_im_size': np.array([self.h, self.w], np.float32),
        })
        return masks[0], scores[0], low[0]

    def inside_point(self, low):
        """Ponto bem dentro do objeto (px do quadro): o maximo da probabilidade suavizada."""
        p = 1.0 / (1.0 + np.exp(-np.clip(low, -30, 30)))
        vh, vw = int(round(self.h * self.k / 4)), int(round(self.w * self.k / 4))
        b = box_blur(p[:max(1, vh), :max(1, vw)], 4)
        y, x = np.unravel_index(int(np.argmax(b)), b.shape)
        return [(x + 0.5) * 4 / self.k, (y + 0.5) * 4 / self.k]

    def pick(self, i, points, size=None):
        emb = self.embed(i, keep=True)
        coords = [[p[0], p[1]] for p in points]
        labels = [1 if p[2] else 0 for p in points]
        masks, scores, low = self.decode(emb, coords, labels)
        areas = [float((masks[j] > 0).mean()) for j in range(4)]
        if len(points) == 1 and labels[0] == 1:
            # um clique so e ambiguo (parte, objeto, conjunto): a melhor nota, ou o tamanho pedido
            order = sorted(range(1, 4), key=lambda j: areas[j])
            order = [j for j in order if areas[j] > 0] or order
            # candidatos quase iguais viram um so (fica o de melhor nota), senao trocar de tamanho nao muda nada
            kept = []
            for j in order:
                if kept and areas[j] <= areas[kept[-1]] * 1.08:
                    if float(scores[j]) > float(scores[kept[-1]]):
                        kept[-1] = j
                else:
                    kept.append(j)
            order = kept
            if size is not None:
                j = order[max(0, min(len(order) - 1, int(size)))]
            else:
                j = max(order, key=lambda q: float(scores[q]))
            sizes = [round(areas[q], 5) for q in order]
            rank = order.index(j)
        else:
            j, sizes, rank = 0, [round(areas[0], 5)], 0
        return {'mask': masks[j], 'low': low[j], 'score': float(scores[j]), 'area': areas[j], 'sizes': sizes, 'pick': rank}

    def state_of(self, i, logits, low, score):
        m = logits > 0
        b = bbox(m)
        if b is None:
            return None
        ys, xs = np.nonzero(m[::2, ::2])
        return {'i': i, 'm': m, 'logits': logits, 'low': low, 'box': b, 'area': float(m.mean()), 'score': score,
                'c': (float(xs.mean()) * 2, float(ys.mean()) * 2), 'hist': color_hist(self.frames[i], m), 'v': (0.0, 0.0)}

    def step(self, i, st, ref_hist, ref_area):
        """Mascara do quadro i a partir do estado do quadro vizinho ja resolvido. None = objeto perdido."""
        emb = self.embed(i)
        vx, vy = st['v']
        x0, y0, x1, y1 = st['box']
        gx, gy = max(6.0, (x1 - x0) * 0.1), max(6.0, (y1 - y0) * 0.1)
        box = [[max(0.0, x0 + vx - gx), max(0.0, y0 + vy - gy)], [min(float(self.w), x1 + vx + gx), min(float(self.h), y1 + vy + gy)]]
        pt = self.inside_point(st['low'])
        pt = [min(self.w - 1.0, max(0.0, pt[0] + vx)), min(self.h - 1.0, max(0.0, pt[1] + vy))]
        prev_m = shifted(st['m'], vx, vy)
        img = self.frames[i]
        best = None
        for use_prev in (True, False):
            masks, scores, low = self.decode(emb, [pt] + box, [1, 2, 3], st['low'] if use_prev else None)
            for j in ((0,) if use_prev else (0, 1, 2, 3)):
                m = masks[j] > 0
                area = float(m.mean())
                if area < 2e-5:
                    continue
                ratio = area / max(1e-9, st['area'])
                ov = iou(m, prev_m)
                sim = float(np.minimum(color_hist(img, m), ref_hist).sum())
                drift = area / max(1e-9, ref_area)
                ok = 0.45 <= ratio <= 2.2 and ov >= 0.35 and sim >= 0.35 and float(scores[j]) >= 0.5 and 0.08 <= drift <= 12
                q = ov * 0.6 + float(scores[j]) * 0.25 + sim * 0.15
                if ok and (best is None or q > best[0]):
                    best = (q, masks[j], low[j], float(scores[j]))
            if best is not None:
                break
        if best is None:
            return None
        nxt = self.state_of(i, best[1], best[2], best[3])
        if nxt is None:
            return None
        nxt['v'] = (0.6 * (nxt['c'][0] - st['c'][0]) + 0.4 * vx, 0.6 * (nxt['c'][1] - st['c'][1]) + 0.4 * vy)
        return nxt

    def reacquire(self, i, st, ref_hist, tries):
        """Objeto perdido: procura perto de onde ele estava, com a caixa cada vez mais folgada."""
        emb = self.embed(i)
        x0, y0, x1, y1 = st['box']
        g = 0.15 * tries
        gx, gy = (x1 - x0) * g + 8, (y1 - y0) * g + 8
        box = [[max(0.0, x0 - gx), max(0.0, y0 - gy)], [min(float(self.w), x1 + gx), min(float(self.h), y1 + gy)]]
        masks, scores, low = self.decode(emb, box, [2, 3])
        img = self.frames[i]
        best = None
        for j in range(4):
            m = masks[j] > 0
            area = float(m.mean())
            if area < 2e-5:
                continue
            ratio = area / max(1e-9, st['area'])
            sim = float(np.minimum(color_hist(img, m), ref_hist).sum())
            if 0.5 <= ratio <= 2.0 and sim >= 0.6 and float(scores[j]) >= 0.7 and (best is None or sim > best[0]):
                best = (sim, masks[j], low[j], float(scores[j]))
        return self.state_of(i, best[1], best[2], best[3]) if best else None

    def track(self, ref, points, size, out_path):
        n, w, h = self.n, self.w, self.h
        out = np.memmap(out_path, dtype=np.uint8, mode='w+', shape=(n, h, w))
        first = self.pick(ref, points, size)
        st0 = self.state_of(ref, first['mask'], first['low'], first['score'])
        scores = [0.0] * n
        areas = [0.0] * n
        lost = []
        done = 0

        def write(i, logits):
            out[i] = np.clip(255.0 / (1.0 + np.exp(-np.clip(logits, -30, 30))) + 0.5, 0, 255).astype(np.uint8)

        if st0 is None:
            out.flush()
            return {'ok': True, 'empty': True, 'scores': scores, 'areas': areas, 'lost': list(range(n))}
        write(ref, first['mask'])
        scores[ref], areas[ref] = round(first['score'], 4), round(st0['area'], 5)
        ref_area = st0['area']
        for direction in (1, -1):
            st, hist, misses = dict(st0), st0['hist'].copy(), 0
            i = ref + direction
            while 0 <= i < n:
                nxt = None
                if misses == 0:
                    nxt = self.step(i, st, hist, ref_area)
                elif misses <= REACQUIRE:
                    nxt = self.reacquire(i, st, hist, misses)
                if nxt is None:
                    misses += 1
                    lost.append(i)
                else:
                    misses = 0
                    st = nxt
                    hist = 0.9 * hist + 0.1 * nxt['hist']
                    write(i, nxt['logits'])
                    scores[i], areas[i] = round(nxt['score'], 4), round(nxt['area'], 5)
                done += 1
                if done % 2 == 0:
                    say({'p': round(done / max(1, n - 1), 4)})
                i += direction
        out.flush()
        del out
        return {'ok': True, 'scores': scores, 'areas': areas, 'lost': sorted(lost)}


def main():
    # os pedidos trazem caminhos (pasta do usuário: "C:\Users\João\..."): o Node escreve UTF-8, e com -I o Python
    # leria na codificação do Windows (cp1252) e não acharia os arquivos de quem tem acento no nome
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    sam = Sam(sys.argv[1], sys.argv[2])
    say({'ready': True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            op = req.get('op')
            if op == 'close':
                break
            if op == 'open':
                sam.open(req['frames'], int(req['w']), int(req['h']), int(req['n']))
                say({'ok': True})
            elif op == 'pick':
                r = sam.pick(int(req['i']), req['points'], req.get('size'))
                m = np.clip(255.0 / (1.0 + np.exp(-np.clip(r['mask'], -30, 30))) + 0.5, 0, 255).astype(np.uint8)
                with open(req['out'], 'wb') as f:
                    f.write(m.tobytes())
                b = bbox(r['mask'] > 0)
                say({'ok': True, 'score': round(r['score'], 4), 'area': round(r['area'], 5), 'sizes': r['sizes'], 'pick': r['pick'],
                     'box': [round(b[0] / sam.w, 4), round(b[1] / sam.h, 4), round(b[2] / sam.w, 4), round(b[3] / sam.h, 4)] if b else None})
            elif op == 'track':
                say(sam.track(int(req['i']), req['points'], req.get('size'), req['out']))
            else:
                say({'ok': False, 'error': 'op desconhecida'})
        except Exception as e:  # noqa: BLE001
            say({'ok': False, 'error': '%s: %s' % (type(e).__name__, e)})


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        sys.stderr.write('%s: %s\n' % (type(e).__name__, e))
        sys.exit(1)
