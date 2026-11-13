"""Transcrição local de UM arquivo com faster-whisper, com saída JSON e progresso.

Uso: python transcribe_json.py <arquivo_de_midia> <saida.json> [idioma|auto] [modelo]
Imprime linhas "PROGRESS <0..1>" em stdout para o Creative Studio acompanhar.
Nenhum serviço externo é chamado: o modelo roda localmente (baixado uma única vez).
"""
import json
import os
import subprocess
import sys


def main():
    if len(sys.argv) < 3:
        raise SystemExit('Uso: transcribe_json.py <midia> <saida.json> [idioma] [modelo]')
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        raise SystemExit('faster-whisper nao instalado. Execute: python -m pip install faster-whisper')

    media, out_path = sys.argv[1], sys.argv[2]
    language = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] not in ('', 'auto') else None
    model_name = sys.argv[4] if len(sys.argv) > 4 else os.environ.get('CREATIVE_STUDIO_WHISPER_MODEL', 'small')
    device = os.environ.get('CREATIVE_STUDIO_WHISPER_DEVICE', 'auto')

    audio = load_audio(media)

    model = None
    attempts = [('cuda', 'float16'), ('cpu', 'int8')] if device in ('auto', 'cuda') else [('cpu', 'int8')]
    last_err = None
    for dev, compute in attempts:
        try:
            print(f'Carregando faster-whisper {model_name} ({dev}, {compute})', flush=True)
            model = WhisperModel(model_name, device=dev, compute_type=compute)
            # força uma inferência mínima: erros de DLL da GPU só aparecem na primeira execução
            segments, info = model.transcribe(audio, beam_size=5, vad_filter=True, word_timestamps=True, language=language)
            result = collect(segments, info)
            break
        except Exception as err:  # noqa: BLE001 - queremos cair para CPU em qualquer falha de GPU
            last_err = err
            model = None
            print(f'Falha em {dev}: {err}', flush=True)
    if model is None:
        raise SystemExit(f'Nao foi possivel transcrever: {last_err}')

    with open(out_path, 'w', encoding='utf-8') as fh:
        json.dump(result, fh, ensure_ascii=False)
    print('PROGRESS 1.0', flush=True)
    print(f'OK {len(result["segments"])} segmentos', flush=True)


def load_audio(media):
    """Decodifica o áudio com FFmpeg (16 kHz mono) para não depender da versão do PyAV instalada."""
    ffmpeg = os.environ.get('CREATIVE_STUDIO_FFMPEG') or 'ffmpeg'
    try:
        import numpy as np
        raw = subprocess.run(
            [ffmpeg, '-v', 'error', '-nostdin', '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True).stdout
        if not raw:
            raise RuntimeError('sem audio')
        return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    except Exception as err:  # noqa: BLE001 - sem FFmpeg no PATH, deixa o faster-whisper abrir o arquivo
        print(f'FFmpeg indisponivel para decodificar ({err}); usando decodificador interno', flush=True)
        return media


def collect(segments, info):
    total = float(getattr(info, 'duration', 0) or 0)
    out = []
    for seg in segments:
        text = (seg.text or '').strip()
        if not text:
            continue
        words = []
        for w in (seg.words or []):
            wt = (w.word or '').strip()
            if wt:
                item = {'start': round(float(w.start), 3), 'end': round(float(w.end), 3), 'word': wt}
                prob = getattr(w, 'probability', None)
                if prob is not None:
                    item['probability'] = round(float(prob), 3)
                words.append(item)
        entry = {'start': round(float(seg.start), 3), 'end': round(float(seg.end), 3), 'text': text, 'words': words}
        # incerteza do reconhecimento, quando o modelo informa
        for key in ('avg_logprob', 'no_speech_prob'):
            val = getattr(seg, key, None)
            if val is not None:
                entry[key] = round(float(val), 3)
        out.append(entry)
        if total > 0:
            print(f'PROGRESS {min(0.99, float(seg.end) / total):.3f}', flush=True)
    return {'language': getattr(info, 'language', None), 'duration': total, 'segments': out}


if __name__ == '__main__':
    main()
