"""Busca por conteúdo da imagem (CLIP ViT-B/32 + texto multilíngue) para a biblioteca do Phanes.

    python search_worker.py embed <pasta-do-recurso>
        stdin: quadros RGB24 brutos de 224x224 (o FFmpeg já reduziu), até o fim.
        stdout: 512 float32 (little-endian) por quadro, normalizados, em lotes.

    python search_worker.py text <pasta-do-recurso>
        stdin: JSON {"queries": ["...", ...]}
        stdout: JSON {"embeddings": [[...512...], ...]} (normalizados)

A imagem passa pelo codificador visual do CLIP (OpenAI, MIT); o texto, em português ou em outras línguas,
pelo modelo multilíngue da sentence-transformers (Apache-2.0), que foi treinado para cair no mesmo espaço:
média dos tokens e uma camada linear 768 → 512. Só numpy, onnxruntime e tokenizers: o runtime que o Phanes
já traz. Nada sai deste computador.
"""
import json
import os
import struct
import sys

import numpy as np
import onnxruntime as ort

SIDE = 224
DIM = 512
BATCH = 16
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)


def session(path):
    so = ort.SessionOptions()
    so.log_severity_level = 3
    so.intra_op_num_threads = max(1, min(4, (os.cpu_count() or 2) - 1))
    return ort.InferenceSession(path, so, providers=["CPUExecutionProvider"])


def unit(x):
    return x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1e-9)


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def embed(folder):
    model = session(os.path.join(folder, "vision_model_quantized.onnx"))
    size = SIDE * SIDE * 3
    out = sys.stdout.buffer
    batch = []

    def flush():
        if not batch:
            return
        x = (np.stack(batch).astype(np.float32) / 255.0 - MEAN) / STD
        e = model.run(None, {"pixel_values": np.ascontiguousarray(x.transpose(0, 3, 1, 2))})[0]
        out.write(unit(e).astype("<f4").tobytes())
        out.flush()
        batch.clear()

    while True:
        raw = read_exact(sys.stdin.buffer, size)
        if raw is None:
            break
        batch.append(np.frombuffer(raw, dtype=np.uint8).reshape(SIDE, SIDE, 3))
        if len(batch) >= BATCH:
            flush()
    flush()


def text(folder):
    from tokenizers import Tokenizer

    req = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
    queries = [str(q)[:300] for q in req.get("queries", [])][:32]
    model = session(os.path.join(folder, "text_model_quint8_avx2.onnx"))
    tok = Tokenizer.from_file(os.path.join(folder, "text_tokenizer.json"))
    tok.enable_truncation(max_length=64)
    raw = open(os.path.join(folder, "text_dense.safetensors"), "rb").read()
    n = struct.unpack("<Q", raw[:8])[0]
    head = json.loads(raw[8:8 + n])["linear.weight"]
    a, b = head["data_offsets"]
    weight = np.frombuffer(raw[8 + n + a:8 + n + b], dtype="<f4").reshape(head["shape"])
    res = []
    for q in queries:
        ids = np.array([tok.encode(q).ids], dtype=np.int64)
        hidden = model.run(None, {"input_ids": ids, "attention_mask": np.ones_like(ids)})[0][0]
        res.append([round(float(v), 6) for v in unit(weight @ hidden.mean(axis=0))])
    sys.stdout.write(json.dumps({"embeddings": res}))


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] not in ("embed", "text"):
        sys.stderr.write("uso: search_worker.py embed|text <pasta>\n")
        sys.exit(2)
    (embed if sys.argv[1] == "embed" else text)(sys.argv[2])
