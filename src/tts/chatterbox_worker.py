"""Private NDJSON worker for Chatterbox Multilingual pt-BR. Same protocol as qwen_worker.py.

Only the backend constructs paths and requests. No HTTP server, remote code or automatic model downloads.
One checkpoint per process; EOF/parent exit/cancellation releases CUDA.

Load recipe (mirrors the official Space ResembleAI/Chatterbox-Multilingual-TTS-pt-br):
  VoiceEncoder  <- ve.pt                         (strict)
  T3            <- t3_pt_br.safetensors          (multilingual config, text vocabulary 2454, strict)
  S3Gen         <- s3gen_v3.pt                   (non-strict, as upstream; key coverage is measured and enforced here)
  MTLTokenizer  <- grapheme_mtl_merged_expanded_v1.json
  built-in voice<- conds.pt                      (only for the built-in voice checkpoint)
Every torch.load in this process is forced to weights_only=True: the .pt files are data, never code.
Chatterbox applies its Perth watermark to every output; the receipt records it.
"""
import gc
import hashlib
import inspect
import io
import json
import os
import queue
import sys
import threading
import time
import traceback
if os.environ.get('CREATIVE_STUDIO_TTS_DEBUG') == '1':
    import faulthandler
    faulthandler.dump_traceback_later(20, repeat=True)

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
protocol = sys.stdout
sys.stdout = sys.stderr  # third party progress must never corrupt NDJSON


def emit(data):
    protocol.write(json.dumps(data, ensure_ascii=False) + "\n")
    protocol.flush()


requests = queue.Queue()


def read_requests():
    for line in sys.stdin:
        try:
            requests.put(json.loads(line))
        except Exception:
            emit({"error": {"code": "TTS_PROTOCOL", "message": "Invalid JSON"}})
    os._exit(0)  # backend pipe closed, including a crashed backend


# Import native extensions before a blocking Windows stdin reader exists.
emit({"event": "bootstrap", "phase": "numpy"})
import numpy as np
emit({"event": "bootstrap", "phase": "psutil/soundfile"})
import psutil
import soundfile as sf
emit({"event": "bootstrap", "phase": "torch"})
import torch

_torch_load = torch.load


def _safe_load(*args, **kwargs):
    kwargs["weights_only"] = True  # checkpoints are tensors only; pickled code is never executed
    return _torch_load(*args, **kwargs)


torch.load = _safe_load
emit({"event": "bootstrap", "phase": "chatterbox"})
import importlib.metadata as md
from safetensors.torch import load_file as load_safetensors
import chatterbox.mtl_tts as mtl
emit({"event": "bootstrap", "phase": "device probe"})
threading.Thread(target=read_requests, daemon=True).start()

parent = psutil.Process(os.getppid())


def watch_parent():
    while True:
        time.sleep(2)
        if not parent.is_running():
            os._exit(0)


threading.Thread(target=watch_parent, daemon=True).start()
ENGINE = md.version("chatterbox-tts")
TEXT_VOCAB = 2454
MAX_CHARS = 400
model = None
loaded = None
builtin_conds = None
load_report = {}
prompt_cache = {}
load_seconds = 0


class WorkerFailure(RuntimeError):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def memory():
    p = psutil.Process()
    mem = p.memory_info()
    result = {"rssBytes": mem.rss, "peakRamBytes": getattr(mem, "peak_wset", mem.rss)}
    if torch.cuda.is_available():
        free, total = torch.cuda.mem_get_info()
        result.update(gpu=torch.cuda.get_device_name(0), vramFreeBytes=free, vramTotalBytes=total,
                      vramAllocatedBytes=torch.cuda.memory_allocated(), vramReservedBytes=torch.cuda.memory_reserved(),
                      peakVramBytes=torch.cuda.max_memory_allocated())
    return result


def unload():
    global model, loaded, builtin_conds
    model = None
    loaded = None
    builtin_conds = None
    prompt_cache.clear()
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def load(req):
    global model, loaded, builtin_conds, load_seconds, load_report
    key = (req["modelDir"], req["device"])
    if loaded == key:
        return
    unload()
    if req["device"] == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("TTS_CUDA_UNAVAILABLE: CUDA indisponível; selecione CPU explicitamente (lento).")
    device = "cuda" if req["device"] == "cuda" else "cpu"
    ckpt = req["modelDir"]
    start = time.perf_counter()
    emit({"event": "loading", "memory": memory()})
    try:
        ve = mtl.VoiceEncoder()
        ve.load_state_dict(torch.load(os.path.join(ckpt, "ve.pt"), map_location="cpu"))
        ve.to(device).eval()

        config = mtl.T3Config.multilingual() if hasattr(mtl.T3Config, "multilingual") else mtl.T3Config()
        if hasattr(config, "text_tokens_dict_size"):
            config.text_tokens_dict_size = TEXT_VOCAB
        t3 = mtl.T3(config)
        t3_state = load_safetensors(os.path.join(ckpt, "t3_pt_br.safetensors"))
        if "model" in t3_state:
            t3_state = t3_state["model"][0]
        t3.load_state_dict(t3_state)
        t3.to(device).eval()

        s3gen = mtl.S3Gen()
        s3_state = torch.load(os.path.join(ckpt, "s3gen_v3.pt"), map_location="cpu")
        expected = set(s3gen.state_dict().keys())
        outcome = s3gen.load_state_dict(s3_state, strict=False)
        missing, unexpected = list(outcome.missing_keys), list(outcome.unexpected_keys)
        coverage = 1 - len(missing) / max(1, len(expected))
        load_report = {"s3genKeys": len(expected), "s3genMissingKeys": len(missing), "s3genUnexpectedKeys": len(unexpected), "s3genCoverage": round(coverage, 4)}
        # upstream loads this file non-strictly; a large gap means the installed engine does not match the v3 weights
        if coverage < 0.98:
            raise WorkerFailure("TTS_CHATTERBOX_S3GEN_MISMATCH", f"O S3Gen instalado não corresponde aos pesos v3 ({len(missing)} de {len(expected)} tensores ausentes). Atualize o runtime do Chatterbox.")
        s3gen.to(device).eval()

        quiet_chinese_frontend()
        tokenizer = mtl.MTLTokenizer(os.path.join(ckpt, "grapheme_mtl_merged_expanded_v1.json"))
        conds_path = os.path.join(ckpt, "conds.pt")
        builtin_conds = mtl.Conditionals.load(conds_path, map_location="cpu").to(device) if os.path.exists(conds_path) else None
        model = mtl.ChatterboxMultilingualTTS(t3, s3gen, ve, tokenizer, device, conds=None)
    except WorkerFailure:
        raise
    except Exception as e:
        raise WorkerFailure("TTS_CHATTERBOX_LOAD", f"Falha ao montar o Chatterbox pt-BR ({type(e).__name__}): {str(e)[:900]}")
    loaded = key
    load_seconds = time.perf_counter() - start
    emit({"event": "loaded", "loadSeconds": load_seconds, "memory": memory(), **load_report})


SAFE_PEAK = 10 ** (-1 / 20)  # -1 dBFS


def true_peak(audio, factor=4, taps=12):
    """Inter-sample peak: 4x oversampling with a Kaiser-windowed sinc (the BS.1770 true-peak idea). Measured on the real
    engine: a segment with sample peak at -1 dBFS reached +0.9 dBFS between samples, which clips once the 24 kHz voice
    is resampled for the export."""
    n = np.arange(-taps * factor, taps * factor + 1)
    kernel = (np.sinc(n / factor) * np.kaiser(len(n), 8.0)).astype(np.float32)
    up = np.zeros(len(audio) * factor, dtype=np.float32)
    up[::factor] = audio
    return float(np.max(np.abs(np.convolve(up, kernel, mode="same"))))


def quiet_chinese_frontend():
    """The upstream tokenizer builds a Chinese front end on construction: it fetches Cangjie5_TC.json from the Hub and
    spacy-pkuseg downloads a 34 MB model from GitHub into ~/.pkuseg. This engine only speaks Portuguese, so both are
    skipped: nothing is downloaded at load time and nothing is written outside the managed folder."""
    module = sys.modules.get(getattr(mtl.MTLTokenizer, "__module__", ""))
    converter = getattr(module, "ChineseCangjieConverter", None)
    if converter is not None:
        converter._load_cangjie_mapping = lambda self, model_dir=None: None
        converter._init_segmenter = lambda self: setattr(self, "segmenter", None)


def fresh(conds):
    """A new Conditionals holder over the same tensors. generate() REPLACES conds.t3 when exaggeration changes (it never
    edits tensors in place), so this keeps the built-in voice and the cached reference prompts intact between calls.
    (copy.deepcopy fails here: tensors moved to the GPU are not graph leaves.)"""
    return mtl.Conditionals(conds.t3, conds.gen)


def supported(kwargs):
    accepted = inspect.signature(model.generate).parameters
    return {k: v for k, v in kwargs.items() if k in accepted}


def generate(req):
    mode = req.get('mode')
    if mode not in ('custom', 'clone') or (mode != 'custom' and req.get('speaker')) or req.get('instructions'):
        raise WorkerFailure('TTS_MODE_CONFLICT', 'Chatterbox pt-BR aceita voz embutida ou voz de referência, sem instruções de estilo; nenhum fallback é permitido')
    if os.path.basename(os.path.normpath(req['modelDir'])) != req['revision']:
        raise WorkerFailure('TTS_MODEL_REVISION', 'Diretório do checkpoint não corresponde à revisão solicitada')
    if req.get('language') != 'Portuguese':
        raise WorkerFailure('TTS_LANGUAGE', 'Este checkpoint foi ajustado só para português do Brasil')
    text = req['text']
    if not text.strip() or len(text) > MAX_CHARS:
        raise WorkerFailure('TTS_TEXT_LIMIT', f'Chatterbox gera até ~40 s por chamada: envie trechos de até {MAX_CHARS} caracteres')
    sampling = dict(req.get('sampling', {}))
    exaggeration = float(sampling.get('exaggeration', 0.5))
    reference = None
    if mode == 'clone':
        if not req.get('voiceId') or req.get('cloneMode') != 'prompt' or req.get('referenceText') or req.get('referenceTextHash'):
            raise WorkerFailure('TTS_CLONE_CONTRACT', 'Chatterbox clona a partir do áudio de referência (cloneMode=prompt), sem transcrição nem speaker predefinido')
        raw = open(req['referencePath'], 'rb').read()
        if hashlib.sha256(raw).hexdigest() != req['referenceHash']:
            raise WorkerFailure('TTS_REFERENCE_CHANGED', 'Hash da referência divergente no worker')
        audio, ref_rate = sf.read(io.BytesIO(raw), dtype='float32', always_2d=True)
        if audio.shape[1] != 1 or ref_rate != 24000 or not (2 <= len(audio) / ref_rate <= 60) or not np.isfinite(audio).all() or np.max(np.abs(audio)) < .001:
            raise WorkerFailure('TTS_REFERENCE_INVALID', 'Referência inválida, silenciosa ou fora do formato canônico')
        reference = (len(audio), ref_rate)
        emit({'event': 'reference-loaded', 'referenceHash': req['referenceHash'], 'referenceSamples': len(audio), 'referenceSampleRate': ref_rate})
    load(req)
    if mode == 'custom' and (req.get('speaker') != 'Padrao' or builtin_conds is None):
        raise WorkerFailure('TTS_SPEAKER', 'A voz embutida do Chatterbox pt-BR é "Padrao" e exige conds.pt no checkpoint')
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    seed = req.get("seed")
    # attempt > 0: nova tomada do mesmo trecho pedida pela conferência de texto; a seed pedida fica no recibo e a
    # amostragem usa uma seed derivada, para a tomada ser diferente e ainda reprodutível
    attempt = int(req.get("attempt") or 0)
    if seed is not None:
        effective = (int(seed) + attempt * 7919) % (2 ** 31)
        torch.manual_seed(effective)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(effective)
        np.random.seed(effective % (2 ** 32))
    execution = dict(contractVersion=2, provider='chatterbox', engineVersion=ENGINE, jobId=req['jobId'], generationId=req['generationId'], segmentId=req['segmentId'],
                     modelId=req['modelId'], revision=req['revision'], mode=mode, actualModelType='chatterbox_multilingual', languageId='pt',
                     sdkMethod='ChatterboxMultilingualTTS.generate', voiceId=req.get('voiceId'), voiceName=req.get('voiceName'),
                     textHash=hashlib.sha256(text.encode('utf-8')).hexdigest(), seed=seed, sampling=req.get('sampling', {}), fallbackUsed=False,
                     attempt=attempt, watermark='perth', **load_report)
    start = time.perf_counter()
    with torch.inference_mode():
        if mode == 'custom':
            model.conds = fresh(builtin_conds)
            emit({'event': 'generating'})
            execution.update(speaker=req['speaker'], builtinVoice=True)
        else:
            key = (req['modelId'], req['revision'], req['voiceId'], req['referenceHash'], exaggeration)
            prompt_reused = key in prompt_cache
            if not prompt_reused:
                model.prepare_conditionals(req['referencePath'], exaggeration=exaggeration)
                prompt_cache[key] = fresh(model.conds)
            model.conds = fresh(prompt_cache[key])
            embedding = getattr(model.conds.t3, 'speaker_emb', None)
            if embedding is None or not torch.isfinite(embedding).all():
                raise WorkerFailure('TTS_PROMPT_INVALID', 'Embedding vocal inválido')
            emit({'event': 'clone-prompt', 'cloneMode': 'prompt', 'promptReused': prompt_reused})
            emit({'event': 'generating'})
            execution.update(cloneMode='prompt', referenceHash=req['referenceHash'], referenceRead=True, referenceSamples=reference[0], referenceSampleRate=reference[1],
                             transcriptHash=None, transcriptUsed=False, embeddingElements=int(embedding.numel()), promptReused=prompt_reused)
        wav = model.generate(text, **supported(dict(language_id='pt', audio_prompt_path=None, **sampling)))
    seconds = time.perf_counter() - start
    rate = int(model.sr)
    audio = np.asarray(wav.detach().to('cpu', torch.float32).numpy(), dtype=np.float32).reshape(-1)
    if not audio.size or not np.isfinite(audio).all():
        raise RuntimeError("TTS_INVALID_AUDIO: Empty or non-finite waveform")
    raw_peak = peak = float(np.max(np.abs(audio)))
    raw_true_peak = tpk = max(peak, true_peak(audio))
    # Originals remain float WAV with no loudness normalization. One exception, measured on the real engine: the built-in
    # voice can reach or pass full scale (sample peak 1.00, and up to +2 dB more between samples). A segment whose true
    # peak is above -1 dBFS gets one linear gain down to -1 dBFS (no limiting, no change of dynamics) so the asset never
    # clips when converted to integer PCM or resampled; the gain is reported.
    safety_gain = 1.0
    if tpk > SAFE_PEAK:
        safety_gain = SAFE_PEAK / tpk
        audio = (audio * safety_gain).astype(np.float32)
        peak, tpk = float(np.max(np.abs(audio))), tpk * safety_gain
    sf.write(req["outputPath"], audio, rate, subtype="FLOAT", format="WAV")
    duration = len(audio) / rate
    # the engine stops at 1000 speech tokens (~40 s): a result at that ceiling was cut before the end of the text
    execution.update(possiblyTruncated=duration >= 39.0)
    return {"duration": duration, "sampleRate": rate, "channels": 1, "samples": len(audio), "peak": peak,
            "truePeak": tpk, "rawPeak": raw_peak, "rawTruePeak": raw_true_peak, "safetyGainDb": round(20 * float(np.log10(safety_gain)), 2),
            "clippingRisk": tpk >= 1, "last20msPeak": float(np.max(np.abs(audio[-max(1, rate // 50):]))),
            "generationSeconds": seconds, "realTimeFactor": seconds / duration,
            "loadSeconds": load_seconds, "memory": memory(), "execution": execution}


emit({"event": "ready", "pid": os.getpid(), "torch": torch.__version__, "engine": ENGINE, "cudaAvailable": torch.cuda.is_available(), "memory": memory()})
while True:
    req = requests.get()
    try:
        if req["action"] == "unload":
            unload()
            result = {"unloaded": True, "memory": memory()}
        elif req["action"] == "generate":
            result = generate(req)
        else:
            raise ValueError("Unknown worker action")
        emit({"id": req["id"], "result": result})
    except Exception as e:
        code = "TTS_CUDA_OOM" if isinstance(e, torch.OutOfMemoryError) or "out of memory" in str(e).lower() else "TTS_INFERENCE_FAILED"
        if str(e).startswith(("TTS_CUDA_UNAVAILABLE:", "TTS_INVALID_AUDIO:")):
            code = str(e).split(":", 1)[0]
        if isinstance(e, WorkerFailure):
            code = e.code
        private = req.get('mode') == 'clone'
        message = str(e)[:1500] if isinstance(e, WorkerFailure) or not private else f'Falha durante clonagem ({type(e).__name__}); conteúdo privado omitido. Consulte o código e a fase do job.'
        emit({"id": req.get("id"), "error": {"code": code, "message": message, "memory": memory()}})
        if not private:
            traceback.print_exc(file=sys.stderr)
        else:
            emit({'event': 'diagnostic', 'exceptionType': type(e).__name__, 'frames': [{'file': os.path.basename(f.filename), 'function': f.name, 'line': f.lineno} for f in traceback.extract_tb(e.__traceback__)[-4:]]})
        unload()
