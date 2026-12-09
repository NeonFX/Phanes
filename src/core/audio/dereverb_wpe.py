"""De-reverb local (remoção de eco / reverberação de sala) híbrido:
  1. WPE (Weighted Prediction Error, Nakatani et al.) em STFT de 2048 amostras a 48 kHz
     (passo 10,7 ms, alcance de ~32 ms a ~290 ms) para cancelar reflexões coerentes e ecos
     mesmo durante a fala ativa;
  2. Supressão espectral de cauda tardia (estimador de decaimento exponencial Habets/Lebart
     com ganho de Wiener suavizado) para limpar caudas difusas de sala entre sílabas e frases.

Implementado apenas com NumPy (sem pacotes extras, sem internet e com atraso ZERO em amostras:
a saída tem exatamente a mesma contagem de amostras e o mesmo alinhamento temporal da entrada).

Uso:
  python dereverb_wpe.py --ffmpeg <ffmpeg_bin> [--total <segundos>] <entrada> <saida.flac> <intensidade_0_1>
"""
import argparse
import subprocess
import numpy as np


def stft_mono(x, n_fft, hop, window):
    n_samples = len(x)
    pad = n_fft // 2
    padded = np.pad(x, (pad, pad + hop), mode='reflect')
    n_frames = 1 + (len(padded) - n_fft) // hop
    stride = padded.strides[0]
    frames = np.lib.stride_tricks.as_strided(
        padded,
        shape=(n_frames, n_fft),
        strides=(hop * stride, stride),
        writeable=False,
    )
    return np.fft.rfft(frames * window[None, :], axis=1), n_samples, pad


def istft_mono(spec, n_samples, pad, n_fft, hop, window):
    n_frames = spec.shape[0]
    frames = np.fft.irfft(spec, n=n_fft, axis=1) * window[None, :]
    out_len = (n_frames - 1) * hop + n_fft
    y = np.zeros(out_len, dtype=np.float64)
    w_sum = np.zeros(out_len, dtype=np.float64)
    win2 = window * window
    for t in range(n_frames):
        s = t * hop
        y[s:s + n_fft] += frames[t]
        w_sum[s:s + n_fft] += win2
    mask = w_sum > 1e-10
    y[mask] /= w_sum[mask]
    return y[pad:pad + n_samples].astype(np.float32)


def spectral_late_reverb_suppress(X, amount, hop_sec=512 / 48000.0):
    """Estima a PSD da cauda tardia de reverberação por banda (modelo exponencial Habets/Lebart)
    e aplica ganho de Wiener suavizado em tempo/frequência (sem ruído musical e com fase intacta)."""
    T, F = X.shape
    mag2 = (X.real * X.real + X.imag * X.imag)
    # Constante de decaimento adaptada à intensidade (RT60 efetivo ~220–450 ms)
    tau = 0.08 + 0.14 * amount
    gamma = float(np.exp(-hop_sec / tau))
    # Atraso de 3 quadros (~32 ms): o som direto passa intacto; o que sobra depois alimenta o modelo de cauda
    lag = 3
    if T <= lag + 2:
        return X

    # P_env[t] rastreia o envelope de decaimento exponencial da energia anterior (cauda esperada da sala)
    p_rev = np.zeros((T, F), dtype=np.float64)
    prev = np.zeros(F, dtype=np.float64)
    # Peso de acoplamento da energia direta na cauda tardia
    decay_scale = 0.30 + 0.55 * amount
    for t in range(lag, T):
        prev = np.maximum(prev * gamma, mag2[t - lag] * decay_scale)
        p_rev[t] = prev

    # Ganho de Wiener com piso controlado para soar natural (nunca zera abruptamente a sala)
    beta = 0.55 + 1.15 * amount
    g_min = float(np.clip(0.55 - 0.45 * amount, 0.08, 0.6))
    snr_ratio = p_rev / np.maximum(mag2, 1e-12)
    gain = np.clip(1.0 - beta * snr_ratio, g_min, 1.0)

    # Suavização leve em frequência (3 bins) e tempo (ataque rápido, liberação suave) para evitar artefatos metálicos
    if F >= 3:
        gain[:, 1:-1] = 0.25 * gain[:, :-2] + 0.50 * gain[:, 1:-1] + 0.25 * gain[:, 2:]
    smooth = np.empty_like(gain)
    smooth[0] = gain[0]
    att = 0.55   # abre rápido quando começa uma nova sílaba
    rel = 0.22   # fecha suavemente na cauda
    for t in range(1, T):
        g_cur = gain[t]
        g_prev = smooth[t - 1]
        a = np.where(g_cur > g_prev, att, rel)
        smooth[t] = g_prev + a * (g_cur - g_prev)

    return X * smooth


def wpe_dereverb_channel(x, sr=48000, amount=0.6):
    """Remove eco e reverberação de sala em 1 canal preservando a fala direta e alinhamento 0-sample."""
    amt = float(np.clip(amount, 0.0, 1.0))
    if amt <= 0.01 or x.size < 4096:
        return x.astype(np.float32, copy=True)

    # STFT de 2048 amostras a 48 kHz (~42,7 ms janela, ~10,7 ms passo) -> cobre ecos de 32 ms a ~290 ms!
    n_fft = 2048 if sr >= 32000 else 1024
    hop = n_fft // 4
    window = np.hanning(n_fft).astype(np.float64)

    Y, n_samples, pad = stft_mono(x.astype(np.float64), n_fft, hop, window)
    T, F = Y.shape
    delay = 3
    taps = 12 + int(round(amt * 12))  # 12..24 taps -> ~160–290 ms de alcance real
    X_wpe = Y.copy()

    if T > delay + taps + 4:
        chunk_frames = max(delay + taps + 32, int(round(25.0 * sr / hop)))
        iterations = 2 if amt < 0.45 else 3
        reg_base = 1e-4 * (1.2 - 0.7 * amt)
        eye_k = np.eye(taps, dtype=np.complex128)[None, :, :]

        for start in range(0, T, chunk_frames):
            end = min(T, start + chunk_frames)
            if end - start <= delay + taps + 4:
                continue
            Yc = Y[start:end]  # (Tc, F)
            Tc = Yc.shape[0]
            t_idx = np.arange(delay + taps - 1, Tc)
            lag_idx = t_idx[:, None] - delay - np.arange(taps)[None, :]
            Y_tilde = Yc[lag_idx].transpose(2, 0, 1)  # (F, N, K)
            Y_target = Yc[t_idx].T  # (F, N)

            X_est = Y_target.copy()
            for _ in range(iterations):
                power = np.abs(X_est) ** 2
                floor = np.maximum(np.mean(power, axis=1, keepdims=True) * 1e-4, 1e-10)
                inv_var = 1.0 / np.maximum(power, floor)

                Yw = Y_tilde * inv_var[:, :, None]
                R = np.einsum('fnk,fnl->fkl', Y_tilde.conj(), Yw, optimize=True)
                r = np.einsum('fnk,fn->fk', Y_tilde.conj(), Y_target * inv_var, optimize=True)

                diag_scale = np.maximum(np.real(np.trace(R, axis1=1, axis2=2)) / taps, 1e-8)
                R = R + (reg_base * diag_scale)[:, None, None] * eye_k

                try:
                    G = np.linalg.solve(R, r[:, :, None])[..., 0]
                except np.linalg.LinAlgError:
                    break

                reverb_pred = np.einsum('fnk,fk->fn', Y_tilde, G, optimize=True)
                max_sub = np.abs(Y_target) * 0.94
                pred_mag = np.abs(reverb_pred)
                scale = np.where(pred_mag > max_sub, max_sub / np.maximum(pred_mag, 1e-12), 1.0)
                X_est = Y_target - reverb_pred * scale

            X_wpe[start + delay + taps - 1:end] = X_est.T

    # Estágio 2: supressão espectral da cauda tardia difusa (mantém a fase do sinal direto)
    X_clean = spectral_late_reverb_suppress(X_wpe, amt, hop_sec=hop / float(sr))

    # Mistura final controlada pela intensidade (0 = seco/original, 1 = limpeza total)
    wet = 0.25 + 0.75 * amt
    X_final = Y * (1.0 - wet) + X_clean * wet

    y = istft_mono(X_final, n_samples, pad, n_fft, hop, window)
    # sem ganho por trecho (mudaria o volume de um bloco para o outro); o que passar de 0 dBFS é limitado
    return np.clip(y, -1.0, 1.0)


SR = 48000
SEG = 12 * SR      # avanço de cada bloco
OV = 1 * SR        # sobreposição entre blocos (a 2ª metade faz a transição)
MIN_TAIL = 2 * SR  # resto menor que isto entra no último bloco


def _read_frames(stream, frames):
    """Lê até `frames` quadros estéreo f32 do decodificador (menos só no fim do arquivo)."""
    want = frames * 8
    chunks, got = [], 0
    while got < want:
        data = stream.read(want - got)
        if not data:
            break
        chunks.append(data)
        got += len(data)
    raw = b''.join(chunks)
    raw = raw[:len(raw) - (len(raw) % 8)]
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2)


def _process_block(block, amount):
    if np.allclose(block[:, 0], block[:, 1], atol=1e-6):
        ch = wpe_dereverb_channel(block[:, 0], sr=SR, amount=amount)
        return np.stack([ch, ch], axis=1).astype(np.float32)
    left = wpe_dereverb_channel(block[:, 0], sr=SR, amount=amount)
    right = wpe_dereverb_channel(block[:, 1], sr=SR, amount=amount)
    return np.stack([left, right], axis=1).astype(np.float32)


def process_with_ffmpeg(ffmpeg_bin, src_path, dst_path, amount, total_seconds=0.0):
    """Processa em blocos de 12 s com 1 s de sobreposição: a memória não cresce com a duração do arquivo
    (uma gravação de 1 h inteira na memória passava de 20 GB). Cada bloco sai com o mesmo número de amostras
    que entrou, então o arquivo final continua amostra a amostra no lugar do original."""
    import tempfile
    dec_err = tempfile.TemporaryFile()
    enc_err = tempfile.TemporaryFile()
    dec = subprocess.Popen(
        [ffmpeg_bin, '-hide_banner', '-loglevel', 'error', '-i', src_path, '-f', 'f32le', '-ar', str(SR), '-ac', '2', 'pipe:1'],
        stdout=subprocess.PIPE, stderr=dec_err
    )
    enc = subprocess.Popen(
        [ffmpeg_bin, '-hide_banner', '-loglevel', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', 'pipe:0',
         '-c:a', 'flac', '-compression_level', '3', '-f', 'flac', dst_path],
        stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=enc_err
    )

    def stderr_of(handle):
        handle.seek(0)
        return handle.read().decode('utf-8', errors='replace').strip()

    # a transição fica na 2ª metade da sobreposição: o começo de um bloco ainda não tem histórico para o WPE
    ramp = np.clip((np.arange(OV, dtype=np.float32) - OV / 2) / (OV / 2), 0.0, 1.0)[:, None]
    done = 0
    try:
        buf = _read_frames(dec.stdout, SEG + OV + MIN_TAIL)
        if buf.shape[0] < 1:
            raise RuntimeError(stderr_of(dec_err) or 'Áudio vazio para de-reverb')
        tail = None
        while True:
            final = buf.shape[0] < SEG + OV + MIN_TAIL
            block = buf if final else buf[:SEG + OV]
            out = _process_block(block, amount)
            if tail is not None:
                n = min(OV, out.shape[0], tail.shape[0])
                out[:n] = tail[:n] * (1.0 - ramp[:n]) + out[:n] * ramp[:n]
            if final:
                enc.stdin.write(out.tobytes())
                break
            enc.stdin.write(out[:SEG].tobytes())
            tail = out[SEG:].copy()
            done += SEG
            if total_seconds > 0:
                print('progress=%.4f' % min(0.999, done / SR / total_seconds), flush=True)
            more = _read_frames(dec.stdout, SEG)
            buf = np.concatenate([buf[SEG:], more]) if more.shape[0] else buf[SEG:]
        enc.stdin.close()
        if enc.wait() != 0:
            raise RuntimeError(stderr_of(enc_err) or f'ffmpeg encode code {enc.returncode}')
        if dec.wait() != 0:
            raise RuntimeError(stderr_of(dec_err) or f'ffmpeg decode code {dec.returncode}')
    finally:
        for proc in (dec, enc):
            if proc.poll() is None:
                proc.kill()
        dec_err.close()
        enc_err.close()


def main():
    p = argparse.ArgumentParser(description='Phanes local WPE + Spectral De-Reverb')
    p.add_argument('--ffmpeg', required=True, help='Caminho do FFmpeg')
    p.add_argument('src', help='Arquivo de áudio de entrada')
    p.add_argument('dst', help='Arquivo FLAC de saída')
    p.add_argument('amount', type=float, help='Intensidade 0..1')
    p.add_argument('--total', type=float, default=0.0, help='Duração em segundos (para informar o progresso)')
    args = p.parse_args()
    process_with_ffmpeg(args.ffmpeg, args.src, args.dst, args.amount, args.total)


if __name__ == '__main__':
    main()
