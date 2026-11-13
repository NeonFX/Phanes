"""Transcrição local de UM arquivo com faster-whisper, com saída JSON e progresso.

Uso:
  python transcribe_json.py <arquivo_de_midia> <saida.json> [idioma|auto] [modelo] [--model-dir <dir>] [--device auto|cuda|cpu] [--local-files-only]
  python transcribe_json.py --check-only [--model-dir <dir>]

Imprime linhas "PROGRESS <0..1>" em stdout para o Creative Studio acompanhar.
Nenhum serviço externo é chamado: o modelo roda localmente (baixado uma única vez ou reutilizado do cache).
"""
import argparse
import ctypes
import json
import os
import subprocess
import sys


def check_cuda_runtime_dlls():
    """Verifica no Windows se as DLLs CUDA essenciais (cuBLAS) carregam antes da inferência."""
    if sys.platform != 'win32':
        return True, None
    for dll_name in ('cublas64_12.dll', 'cublas64_11.dll'):
        try:
            ctypes.WinDLL(dll_name)
            return True, dll_name
        except OSError:
            continue
    return False, 'cublas64_12.dll/cublas64_11.dll nao encontrada'


def is_valid_ct2_model_dir(path_str):
    if not path_str or not os.path.isdir(path_str):
        return False
    model_bin = os.path.join(path_str, 'model.bin')
    config_json = os.path.join(path_str, 'config.json')
    has_vocab = any(
        os.path.isfile(os.path.join(path_str, name))
        for name in ('tokenizer.json', 'vocabulary.txt', 'vocabulary.json')
    )
    return os.path.isfile(model_bin) and os.path.getsize(model_bin) > 1024 * 1024 and os.path.isfile(config_json) and has_vocab


def run_check_only(model_dir=None):
    payload = {
        'ok': False,
        'pythonVersion': sys.version.split()[0],
        'pythonExecutable': sys.executable,
        'fasterWhisperAvailable': False,
        'fasterWhisperVersion': None,
        'ctranslate2Available': False,
        'ctranslate2Version': None,
        'avAvailable': False,
        'numpyAvailable': False,
        'onnxruntimeAvailable': False,
        'vadAssetPresent': False,
        'cudaDeviceCount': 0,
        'cudaRuntimeReady': False,
        'cudaDetail': None,
        'cpuComputeTypes': [],
        'cudaComputeTypes': [],
        'recommendedDevice': 'cpu',
        'recommendedComputeType': 'int8',
        'cpuFallbackReady': False,
        'localModelValid': is_valid_ct2_model_dir(model_dir) if model_dir else None,
        'error': None
    }

    try:
        import ctranslate2
        payload['ctranslate2Available'] = True
        payload['ctranslate2Version'] = getattr(ctranslate2, '__version__', None)
        try:
            payload['cpuComputeTypes'] = sorted(list(ctranslate2.get_supported_compute_types('cpu')))
            payload['cpuFallbackReady'] = 'int8' in payload['cpuComputeTypes'] or 'float32' in payload['cpuComputeTypes']
        except Exception:
            payload['cpuFallbackReady'] = True
        try:
            cuda_count = int(ctranslate2.get_cuda_device_count())
        except Exception:
            cuda_count = 0
        payload['cudaDeviceCount'] = cuda_count
        if cuda_count > 0:
            try:
                payload['cudaComputeTypes'] = sorted(list(ctranslate2.get_supported_compute_types('cuda')))
            except Exception:
                payload['cudaComputeTypes'] = []
            dll_ok, dll_info = check_cuda_runtime_dlls()
            payload['cudaRuntimeReady'] = bool(dll_ok)
            payload['cudaDetail'] = dll_info
            if dll_ok and ('float16' in payload['cudaComputeTypes'] or not payload['cudaComputeTypes']):
                payload['recommendedDevice'] = 'cuda'
                payload['recommendedComputeType'] = 'float16'
    except Exception as err:
        payload['error'] = f'ctranslate2: {err}'
        print(json.dumps(payload, ensure_ascii=False), flush=True)
        return 1

    try:
        import faster_whisper
        payload['fasterWhisperAvailable'] = True
        payload['fasterWhisperVersion'] = getattr(faster_whisper, '__version__', None)
        assets_dir = os.path.join(os.path.dirname(faster_whisper.__file__), 'assets')
        if os.path.isdir(assets_dir):
            payload['vadAssetPresent'] = any(f.endswith('.onnx') for f in os.listdir(assets_dir))
    except Exception as err:
        payload['error'] = f'faster_whisper: {err}'
        print(json.dumps(payload, ensure_ascii=False), flush=True)
        return 1

    for mod, key in (('av', 'avAvailable'), ('numpy', 'numpyAvailable'), ('onnxruntime', 'onnxruntimeAvailable')):
        try:
            __import__(mod)
            payload[key] = True
        except Exception:
            payload[key] = False

    payload['ok'] = bool(payload['fasterWhisperAvailable'] and payload['ctranslate2Available'])
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    return 0 if payload['ok'] else 1


def parse_args():
    parser = argparse.ArgumentParser(description='Creative Studio local Faster-Whisper transcriber')
    parser.add_argument('media', nargs='?', help='Arquivo de mídia para transcrição')
    parser.add_argument('out_path', nargs='?', help='Arquivo JSON de saída')
    parser.add_argument('language', nargs='?', default='auto', help='Código do idioma ou auto')
    parser.add_argument('model', nargs='?', default=None, help='Nome ou caminho do modelo Whisper')
    parser.add_argument('--model-dir', dest='model_dir', default=None, help='Diretório local do modelo CTranslate2 ou pasta raiz de modelos')
    parser.add_argument('--device', dest='device', default=None, help='Dispositivo: auto, cuda ou cpu')
    parser.add_argument('--local-files-only', dest='local_files_only', action='store_true', help='Não tentar baixar modelo da rede')
    parser.add_argument('--check-only', dest='check_only', action='store_true', help='Apenas verifica módulos e capacidade GPU/CPU em JSON')
    return parser.parse_args()


def main():
    args = parse_args()
    env_model_dir = os.environ.get('CREATIVE_STUDIO_WHISPER_MODEL_DIR') or None
    model_dir = args.model_dir or env_model_dir

    if args.check_only:
        raise SystemExit(run_check_only(model_dir))

    if not args.media or not args.out_path:
        raise SystemExit('Uso: transcribe_json.py <midia> <saida.json> [idioma] [modelo] [--model-dir <dir>]')

    try:
        import ctranslate2
        from faster_whisper import WhisperModel
    except ImportError:
        raise SystemExit('faster-whisper nao instalado. Execute: python -m pip install faster-whisper')

    media, out_path = args.media, args.out_path
    language = args.language if args.language not in ('', 'auto', None) else None
    model_name = args.model or os.environ.get('CREATIVE_STUDIO_WHISPER_MODEL', 'small')
    device = args.device or os.environ.get('CREATIVE_STUDIO_WHISPER_DEVICE', 'auto')

    audio = load_audio(media)

    model_source = model_name
    model_kwargs = {}
    if args.local_files_only:
        model_kwargs['local_files_only'] = True

    if model_dir:
        if is_valid_ct2_model_dir(model_dir):
            model_source = model_dir
            model_kwargs['local_files_only'] = True
        elif os.path.isdir(model_dir):
            model_kwargs['download_root'] = model_dir
    elif os.environ.get('CREATIVE_STUDIO_WHISPER_MODELS_DIR'):
        root_dir = os.environ['CREATIVE_STUDIO_WHISPER_MODELS_DIR']
        if os.path.isdir(root_dir):
            model_kwargs['download_root'] = root_dir

    cuda_count = 0
    try:
        cuda_count = int(ctranslate2.get_cuda_device_count())
    except Exception:
        cuda_count = 0

    dll_ok, dll_info = check_cuda_runtime_dlls() if cuda_count > 0 else (False, 'sem GPU CUDA')
    if device == 'cpu':
        attempts = [('cpu', 'int8')]
    elif cuda_count > 0 and dll_ok:
        attempts = [('cuda', 'float16'), ('cuda', 'int8_float16'), ('cpu', 'int8')]
    else:
        if device == 'cuda':
            print(f'CUDA indisponivel ({dll_info}); usando fallback CPU (int8)', flush=True)
        attempts = [('cpu', 'int8')]

    model = None
    result = None
    last_err = None
    used_device = None
    used_compute = None

    for dev, compute in attempts:
        try:
            print(f'Carregando faster-whisper {model_name} ({dev}, {compute})', flush=True)
            model = WhisperModel(model_source, device=dev, compute_type=compute, **model_kwargs)
            # força uma inferência mínima: erros de DLL da GPU só aparecem na primeira execução
            try:
                segments, info = model.transcribe(audio, beam_size=5, vad_filter=True, word_timestamps=True, language=language)
                result = collect(segments, info)
            except Exception as vad_err:
                if 'onnx' in str(vad_err).lower() or 'silero' in str(vad_err).lower():
                    print(f'VAD indisponivel ({vad_err}); tentando sem vad_filter', flush=True)
                    segments, info = model.transcribe(audio, beam_size=5, vad_filter=False, word_timestamps=True, language=language)
                    result = collect(segments, info)
                else:
                    raise
            used_device = dev
            used_compute = compute
            break
        except Exception as err:  # noqa: BLE001 - queremos cair para CPU em qualquer falha de GPU
            last_err = err
            model = None
            result = None
            print(f'Falha em {dev} ({compute}): {err}', flush=True)

    if model is None or result is None:
        raise SystemExit(f'Nao foi possivel transcrever: {last_err}')

    result['device'] = used_device
    result['computeType'] = used_compute
    result['model'] = model_name

    with open(out_path, 'w', encoding='utf-8') as fh:
        json.dump(result, fh, ensure_ascii=False)
    print('PROGRESS 1.0', flush=True)
    print(f'OK {len(result["segments"])} segmentos ({used_device}/{used_compute})', flush=True)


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
