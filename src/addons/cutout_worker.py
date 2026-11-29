"""Recorte de fundo de qualquer objeto (ISNet general-use, ONNX) para o Phanes.

    python cutout_worker.py <model.onnx> <largura> <altura>

stdin: quadros RGB24 brutos de largura x altura, um atrás do outro, até o fim.
stdout: para cada quadro, a máscara (0-255, um byte por pixel) no mesmo tamanho.
Erros vão para stderr; o processo termina com código != 0.

Só numpy e onnxruntime (CPU): nada além do runtime que o Phanes já traz.
"""
import sys

import numpy as np
import onnxruntime as ort

SIDE = 1024
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)


def resize(img, oh, ow):
    """Bilinear (centros de pixel alinhados) para HxW ou HxWxC float32."""
    ih, iw = img.shape[:2]
    if (ih, iw) == (oh, ow):
        return img
    ys = np.clip((np.arange(oh, dtype=np.float32) + 0.5) * (ih / oh) - 0.5, 0, ih - 1)
    xs = np.clip((np.arange(ow, dtype=np.float32) + 0.5) * (iw / ow) - 0.5, 0, iw - 1)
    y0 = np.floor(ys).astype(np.int32)
    x0 = np.floor(xs).astype(np.int32)
    y1 = np.minimum(y0 + 1, ih - 1)
    x1 = np.minimum(x0 + 1, iw - 1)
    ty = (ys - y0).reshape(-1, 1)
    tx = (xs - x0).reshape(1, -1)
    if img.ndim == 3:
        ty = ty[..., None]
        tx = tx[..., None]
    top = img[y0][:, x0] * (1 - tx) + img[y0][:, x1] * tx
    bot = img[y1][:, x0] * (1 - tx) + img[y1][:, x1] * tx
    return top * (1 - ty) + bot * ty


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None if not buf else bytes(buf)
        buf.extend(chunk)
    return bytes(buf)


def main():
    model, w, h = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    sess = ort.InferenceSession(model, sess_options=opts, providers=['CPUExecutionProvider'])
    name = sess.get_inputs()[0].name
    size = w * h * 3
    src = sys.stdin.buffer
    out = sys.stdout.buffer
    while True:
        raw = read_exact(src, size)
        if raw is None:
            break
        if len(raw) != size:
            sys.stderr.write('quadro incompleto\n')
            sys.exit(2)
        img = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 3).astype(np.float32)
        x = resize(img, SIDE, SIDE) / max(1.0, float(img.max()))
        x = (x.transpose(2, 0, 1) - MEAN)[None].astype(np.float32)
        pred = sess.run(None, {name: x})[0][0, 0]
        lo, hi = float(pred.min()), float(pred.max())
        # quadro sem nada em destaque: não inventa contraste a partir de ruído
        pred = (pred - lo) / (hi - lo) if hi - lo > 0.05 else pred
        mask = np.clip(resize(pred.astype(np.float32), h, w) * 255.0 + 0.5, 0, 255).astype(np.uint8)
        out.write(mask.tobytes())
        out.flush()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:  # erro legível para o Node
        sys.stderr.write(f'{type(exc).__name__}: {exc}\n')
        sys.exit(1)
