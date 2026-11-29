"""Detecção de rostos (YuNet, OpenCV Zoo, MIT) para o desfoque de rostos do Phanes.

    python faces_worker.py <model.onnx> <largura> <altura> [limiar]

stdin: quadros BGR24 brutos de largura x altura (o FFmpeg já reduziu: lado menor <= 640), até o fim.
stdout: uma linha JSON por quadro: [[x, y, w, h, score], ...] em fração do quadro.

O modelo tem entrada fixa 640x640. Cada quadro passa por recortes 640x640 sobrepostos (rostos pequenos,
até ~10 px) e por uma passada do quadro inteiro reduzido (rostos grandes, maiores que um recorte).
Só numpy e onnxruntime (CPU): nada além do runtime que o Phanes já traz.
"""
import json
import sys

import numpy as np
import onnxruntime as ort

SIDE = 640
STRIDES = (8, 16, 32)


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None if not buf else bytes(buf)
        buf.extend(chunk)
    return bytes(buf)


def resize(img, oh, ow):
    """Bilinear (centros de pixel alinhados), HxWxC float32."""
    ih, iw = img.shape[:2]
    if (ih, iw) == (oh, ow):
        return img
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


def positions(length):
    """Inícios dos recortes ao longo de um eixo: sobreposição >= 128 px."""
    if length <= SIDE:
        return [0]
    n = int(np.ceil((length - SIDE) / (SIDE - 128))) + 1
    step = (length - SIDE) / (n - 1)
    return [int(round(i * step)) for i in range(n)]


class Yunet:
    def __init__(self, model, thr):
        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        self.sess = ort.InferenceSession(model, sess_options=opts, providers=['CPUExecutionProvider'])
        self.inp = self.sess.get_inputs()[0].name
        self.names = [o.name for o in self.sess.get_outputs()]
        self.thr = thr

    def run(self, tile):
        """tile: 640x640x3 float32 BGR 0-255 -> Nx5 (x, y, w, h, score) em pixels do recorte."""
        outs = dict(zip(self.names, self.sess.run(None, {self.inp: tile.transpose(2, 0, 1)[None]})))
        found = []
        for s in STRIDES:
            cols = SIDE // s
            cls = np.clip(outs['cls_%d' % s][0, :, 0], 0, 1)
            obj = np.clip(outs['obj_%d' % s][0, :, 0], 0, 1)
            score = np.sqrt(cls * obj)
            idx = np.nonzero(score >= self.thr)[0]
            if not len(idx):
                continue
            bb = outs['bbox_%d' % s][0, idx]
            r, c = idx // cols, idx % cols
            cx, cy = (c + bb[:, 0]) * s, (r + bb[:, 1]) * s
            w, h = np.exp(bb[:, 2]) * s, np.exp(bb[:, 3]) * s
            found.append(np.stack([cx - w / 2, cy - h / 2, w, h, score[idx]], 1))
        return np.concatenate(found) if found else np.zeros((0, 5), np.float32)


def nms(d, iou=0.3):
    if not len(d):
        return d
    d = d[np.argsort(-d[:, 4])]
    keep = []
    x1, y1, x2, y2 = d[:, 0], d[:, 1], d[:, 0] + d[:, 2], d[:, 1] + d[:, 3]
    area = d[:, 2] * d[:, 3]
    alive = np.ones(len(d), bool)
    for i in range(len(d)):
        if not alive[i]:
            continue
        keep.append(i)
        ix = np.maximum(0, np.minimum(x2[i], x2) - np.maximum(x1[i], x1))
        iy = np.maximum(0, np.minimum(y2[i], y2) - np.maximum(y1[i], y1))
        inter = ix * iy
        alive &= ~((inter / (area[i] + area - inter + 1e-6)) > iou)
        alive[i] = False
    return d[keep]


def frame_faces(net, img):
    h, w = img.shape[:2]
    xs, ys = positions(w), positions(h)
    found = []
    for y0 in ys:
        for x0 in xs:
            tile = np.zeros((SIDE, SIDE, 3), np.float32)
            part = img[y0:y0 + SIDE, x0:x0 + SIDE]
            tile[:part.shape[0], :part.shape[1]] = part
            d = net.run(tile)
            if not len(d):
                continue
            # rosto cortado por uma borda interna do recorte: o recorte vizinho (ou a passada inteira) o vê inteiro
            e = 2
            cut = np.zeros(len(d), bool)
            if x0 > 0:
                cut |= d[:, 0] < e
            if y0 > 0:
                cut |= d[:, 1] < e
            if x0 + SIDE < w:
                cut |= d[:, 0] + d[:, 2] > SIDE - e
            if y0 + SIDE < h:
                cut |= d[:, 1] + d[:, 3] > SIDE - e
            d = d[~cut]
            d[:, 0] += x0
            d[:, 1] += y0
            found.append(d)
    if len(xs) * len(ys) > 1:
        k = SIDE / max(w, h)
        sh, sw = max(1, int(round(h * k))), max(1, int(round(w * k)))
        tile = np.zeros((SIDE, SIDE, 3), np.float32)
        tile[:sh, :sw] = resize(img, sh, sw)
        d = net.run(tile)
        if len(d):
            d[:, :4] /= k
            found.append(d)
    d = nms(np.concatenate(found)) if found else np.zeros((0, 5))
    return [[round(float(f[0]) / w, 5), round(float(f[1]) / h, 5), round(float(f[2]) / w, 5), round(float(f[3]) / h, 5), round(float(f[4]), 4)] for f in d]


def main():
    model, w, h = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    thr = float(sys.argv[4]) if len(sys.argv) > 4 else 0.5
    net = Yunet(model, thr)
    size = w * h * 3
    src, out = sys.stdin.buffer, sys.stdout
    while True:
        raw = read_exact(src, size)
        if raw is None:
            break
        if len(raw) != size:
            break
        img = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 3).astype(np.float32)
        out.write(json.dumps(frame_faces(net, img)) + '\n')
        out.flush()


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        sys.stderr.write('%s: %s\n' % (type(e).__name__, e))
        sys.exit(1)
