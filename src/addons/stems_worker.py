"""Separa voz e acompanhamento de um arquivo de áudio com um modelo MDX-Net (ONNX).

Uso: python stems_worker.py <modelo.onnx> <entrada.f32> <saida_voz.f32> <saida_instr.f32> <canais> [n_fft] [dim_f] [dim_t]

Entrada e saídas são PCM float32 intercalado a 44,1 kHz (o Node decodifica e reencoda com o FFmpeg),
para não depender de bibliotecas de áudio no Python. O progresso sai em stdout como JSON por linha.
O algoritmo é o do Ultimate Vocal Remover: STFT com janela Hann periódica, o modelo prevê o espectro
da voz em blocos de dim_t quadros e o acompanhamento é a mistura menos a voz (soma exata = original).
"""
import json
import sys

import numpy as np
import onnxruntime as ort


def emit(**kw):
    sys.stdout.write(json.dumps(kw) + "\n")
    sys.stdout.flush()


def stft(x, n_fft, hop, window):
    # x: (canais, amostras) -> (canais, bins, quadros); center=True com reflexão, como o torch.stft
    pad = n_fft // 2
    x = np.pad(x, ((0, 0), (pad, pad)), mode="reflect")
    frames = 1 + (x.shape[1] - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(frames)[:, None]
    out = []
    for ch in x:
        seg = ch[idx] * window
        out.append(np.fft.rfft(seg, axis=1).T)
    return np.stack(out)


def istft(spec, n_fft, hop, window, length):
    # spec: (canais, bins, quadros) -> (canais, length)
    frames = spec.shape[2]
    total = n_fft + hop * (frames - 1)
    out = np.zeros((spec.shape[0], total), dtype=np.float64)
    norm = np.zeros(total, dtype=np.float64)
    w2 = window ** 2
    for t in range(frames):
        norm[t * hop:t * hop + n_fft] += w2
    for c in range(spec.shape[0]):
        seg = np.fft.irfft(spec[c].T, n=n_fft, axis=1) * window
        for t in range(frames):
            out[c, t * hop:t * hop + n_fft] += seg[t]
    norm[norm < 1e-10] = 1.0
    out /= norm
    pad = n_fft // 2
    return out[:, pad:pad + length]


def main():
    model, src, out_voice, out_instr, channels = sys.argv[1:6]
    channels = int(channels)
    n_fft = int(sys.argv[6]) if len(sys.argv) > 6 else 7680
    dim_f = int(sys.argv[7]) if len(sys.argv) > 7 else 3072
    dim_t = int(sys.argv[8]) if len(sys.argv) > 8 else 256
    hop = 1024
    compensate = 1.009

    raw = np.fromfile(src, dtype=np.float32)
    mix = raw.reshape(-1, channels).T.astype(np.float64)
    if channels == 1:
        mix = np.vstack([mix, mix])
    n = mix.shape[1]

    opts = ort.SessionOptions()
    opts.log_severity_level = 3
    providers = [p for p in ("CUDAExecutionProvider", "DmlExecutionProvider") if p in ort.get_available_providers()] + ["CPUExecutionProvider"]
    sess = ort.InferenceSession(model, sess_options=opts, providers=providers)
    window = np.hanning(n_fft + 1)[:-1]  # Hann periódica
    trim = n_fft // 2
    chunk = hop * (dim_t - 1)
    gen = chunk - 2 * trim
    pad = gen + trim - (n % gen)
    padded = np.concatenate([np.zeros((2, trim)), mix, np.zeros((2, pad))], axis=1)
    starts = list(range(0, padded.shape[1] - chunk + 1, gen)) or [0]
    pieces = []
    n_bins = n_fft // 2 + 1
    for k, s in enumerate(starts):
        part = padded[:, s:s + chunk]
        if part.shape[1] < chunk:
            part = np.pad(part, ((0, 0), (0, chunk - part.shape[1])))
        spec = stft(part, n_fft, hop, window)[:, :dim_f, :dim_t]  # (2, dim_f, dim_t) complexo
        x = np.stack([spec[0].real, spec[0].imag, spec[1].real, spec[1].imag])[None].astype(np.float32)
        y = sess.run(None, {sess.get_inputs()[0].name: x})[0][0]
        full = np.zeros((2, n_bins, dim_t), dtype=np.complex128)
        full[0, :dim_f] = y[0] + 1j * y[1]
        full[1, :dim_f] = y[2] + 1j * y[3]
        wav = istft(full, n_fft, hop, window, chunk)
        pieces.append(wav[:, trim:trim + gen])
        emit(progress=round((k + 1) / len(starts), 4))
    voice = np.concatenate(pieces, axis=1)[:, :n] * compensate
    if voice.shape[1] < n:
        voice = np.pad(voice, ((0, 0), (0, n - voice.shape[1])))
    instr = mix - voice
    if channels == 1:
        voice = voice.mean(axis=0, keepdims=True)
        instr = instr.mean(axis=0, keepdims=True)
    voice.T.astype(np.float32).tofile(out_voice)
    instr.T.astype(np.float32).tofile(out_instr)
    emit(done=True, provider=sess.get_providers()[0], seconds=round(n / 44100, 2))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # o Node mostra a mensagem
        emit(error=str(exc))
        sys.exit(1)
