"""Private NDJSON worker. Only the backend constructs paths and requests.

No HTTP server, remote code, pickle prompts or automatic model downloads.
One checkpoint per process; EOF/parent exit/cancellation releases CUDA.
"""
import contextlib
import hashlib
import io
import gc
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
# Otherwise NumPy/OpenBLAS DLL initialization can deadlock under the CRT.
emit({"event": "bootstrap", "phase": "numpy"})
import numpy as np
emit({"event": "bootstrap", "phase": "psutil/soundfile"})
import psutil
import soundfile as sf
emit({"event": "bootstrap", "phase": "torch"})
import torch
emit({"event": "bootstrap", "phase": "qwen_tts"})
from qwen_tts import Qwen3TTSModel
emit({"event": "bootstrap", "phase": "device probe"})
threading.Thread(target=read_requests, daemon=True).start()

parent = psutil.Process(os.getppid())


def watch_parent():
    while True:
        time.sleep(2)
        if not parent.is_running():
            os._exit(0)


threading.Thread(target=watch_parent, daemon=True).start()
model = None
loaded = None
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
    global model, loaded
    model = None
    loaded = None
    prompt_cache.clear()
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def load(req):
    global model, loaded, load_seconds
    key = (req["modelDir"], req["device"])
    if loaded == key:
        return
    unload()
    if req["device"] == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("TTS_CUDA_UNAVAILABLE: CUDA indisponível; selecione CPU explicitamente (lento).")
    start = time.perf_counter()
    emit({"event": "loading", "memory": memory()})
    model = Qwen3TTSModel.from_pretrained(req["modelDir"], device_map="cuda:0" if req["device"] == "cuda" else "cpu",
                                        dtype=torch.bfloat16 if req["device"] == "cuda" else torch.float32,
                                        attn_implementation="sdpa", local_files_only=True, trust_remote_code=False,
                                        use_safetensors=True)
    loaded = key
    load_seconds = time.perf_counter() - start
    emit({"event": "loaded", "loadSeconds": load_seconds, "memory": memory()})


def generate(req):
    mode = req.get('mode')
    expected_types = {'custom': 'custom_voice', 'design': 'voice_design', 'clone': 'base'}
    if mode not in expected_types or (mode != 'custom' and req.get('speaker')):
        raise WorkerFailure('TTS_MODE_CONFLICT', 'Tipo de geração/speaker incompatível; nenhum fallback é permitido')
    if os.path.basename(os.path.normpath(req['modelDir'])) != req['revision']:
        raise WorkerFailure('TTS_MODEL_REVISION', 'Diretório do checkpoint não corresponde à revisão solicitada')
    reference = None
    if mode == 'clone':
        if not req.get('voiceId') or req.get('cloneMode') not in ('icl', 'x-vector') or req.get('instructions'):
            raise WorkerFailure('TTS_CLONE_CONTRACT', 'Base exige perfil e modo de clonagem válidos, sem speaker predefinido')
        raw = open(req['referencePath'], 'rb').read()
        if hashlib.sha256(raw).hexdigest() != req['referenceHash']:
            raise WorkerFailure('TTS_REFERENCE_CHANGED', 'Hash da referência divergente no worker')
        audio, ref_rate = sf.read(io.BytesIO(raw), dtype='float32', always_2d=True)
        if audio.shape[1] != 1 or ref_rate != 24000 or not (2 <= len(audio)/ref_rate <= 60) or not np.isfinite(audio).all() or np.max(np.abs(audio)) < .001:
            raise WorkerFailure('TTS_REFERENCE_INVALID', 'Referência inválida, silenciosa ou fora do formato canônico')
        ref_text = req.get('referenceText', '')
        if req['cloneMode'] == 'icl' and (not ref_text.strip() or hashlib.sha256(ref_text.encode('utf-8')).hexdigest() != req.get('referenceTextHash')):
            raise WorkerFailure('TTS_REFERENCE_TEXT', 'ICL exige transcrição íntegra correspondente ao perfil')
        if req['cloneMode'] == 'x-vector' and (ref_text or req.get('referenceTextHash')):
            raise WorkerFailure('TTS_CLONE_CONTRACT', 'X-vector não recebe condicionamento textual')
        reference = (audio[:, 0], ref_rate)
        emit({'event': 'reference-loaded', 'referenceHash': req['referenceHash'], 'referenceSamples': len(audio), 'referenceSampleRate': ref_rate})
    load(req)
    actual_type = model.model.tts_model_type
    if actual_type != expected_types[mode]:
        raise WorkerFailure('TTS_MODEL_TYPE', 'O tipo efetivo do checkpoint diverge do método solicitado')
    if torch.cuda.is_available():
        torch.cuda.reset_peak_memory_stats()
    seed = req.get("seed")
    # attempt > 0: nova tomada do mesmo trecho pedida pela conferência de texto (seed derivada; a pedida fica no recibo)
    attempt = int(req.get("attempt") or 0)
    if seed is not None:
        effective = (int(seed) + attempt * 7919) % (2 ** 31)
        torch.manual_seed(effective)
        np.random.seed(effective % (2 ** 32))
    args = dict(text=req["text"], language=req["language"], non_streaming_mode=True, **req.get("sampling", {}))
    start = time.perf_counter()
    execution = dict(contractVersion=2, jobId=req['jobId'], generationId=req['generationId'], segmentId=req['segmentId'],
                     modelId=req['modelId'], revision=req['revision'], mode=mode, actualModelType=actual_type,
                     actualModelSize=str(model.model.tts_model_size), voiceId=req.get('voiceId'), voiceName=req.get('voiceName'),
                     textHash=hashlib.sha256(req['text'].encode('utf-8')).hexdigest(), seed=seed, sampling=req.get('sampling', {}), fallbackUsed=False, attempt=attempt)
    if mode != 'clone':
        emit({'event': 'generating'})
    with torch.inference_mode():
        if req["mode"] == "custom":
            args["speaker"] = req["speaker"]
            if req.get("instructions"):
                args["instruct"] = req["instructions"]
            wavs, rate = model.generate_custom_voice(**args)
            execution.update(sdkMethod='generate_custom_voice', speaker=req['speaker'])
        elif req["mode"] == "design":
            wavs, rate = model.generate_voice_design(instruct=req["instructions"], **args)
            execution.update(sdkMethod='generate_voice_design', instructionsHash=hashlib.sha256(req['instructions'].encode('utf-8')).hexdigest())
        else:
            xvec = req['cloneMode'] == 'x-vector'
            key = (req['modelId'], req['revision'], req['voiceId'], req['referenceHash'], req['cloneMode'], req.get('referenceTextHash'))
            prompt_reused = key in prompt_cache
            # Library diagnostics must not print private reference transcripts.
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                if not prompt_reused:
                    prompt_cache[key] = model.create_voice_clone_prompt(ref_audio=reference, ref_text=None if xvec else req['referenceText'], x_vector_only_mode=xvec)
                prompt = prompt_cache[key]
                if len(prompt) != 1 or bool(prompt[0].x_vector_only_mode) != xvec or bool(prompt[0].icl_mode) != (not xvec) or (not xvec and (prompt[0].ref_code is None or prompt[0].ref_text != req['referenceText'])):
                    raise WorkerFailure('TTS_PROMPT_MISMATCH', 'O prompt oficial não corresponde ao modo de clonagem solicitado')
                if not torch.isfinite(prompt[0].ref_spk_embedding).all():
                    raise WorkerFailure('TTS_PROMPT_INVALID', 'Embedding vocal inválido')
                emit({'event': 'clone-prompt', 'cloneMode': req['cloneMode'], 'promptReused': prompt_reused})
                emit({'event': 'generating'})
                wavs, rate = model.generate_voice_clone(voice_clone_prompt=prompt, x_vector_only_mode=xvec, **args)
            execution.update(sdkMethod='generate_voice_clone', cloneMode=req['cloneMode'], referenceHash=req['referenceHash'], referenceRead=True,
                             referenceSamples=len(reference[0]), referenceSampleRate=reference[1], transcriptHash=req.get('referenceTextHash'),
                             transcriptUsed=not xvec, iclMode=bool(prompt[0].icl_mode), xVectorOnly=bool(prompt[0].x_vector_only_mode),
                             referenceCodesPresent=prompt[0].ref_code is not None, embeddingElements=prompt[0].ref_spk_embedding.numel(), promptReused=prompt_reused)
    seconds = time.perf_counter() - start
    audio = np.asarray(wavs[0], dtype=np.float32).reshape(-1)
    if not audio.size or not np.isfinite(audio).all():
        raise RuntimeError("TTS_INVALID_AUDIO: Empty or non-finite waveform")
    peak = float(np.max(np.abs(audio)))
    # Originals remain float WAV: no independent segment normalization.
    sf.write(req["outputPath"], audio, rate, subtype="FLOAT", format="WAV")
    duration = len(audio) / rate
    return {"duration": duration, "sampleRate": rate, "channels": 1, "samples": len(audio), "peak": peak,
            "clippingRisk": peak >= 1, "last20msPeak": float(np.max(np.abs(audio[-max(1, rate // 50):]))),
            "generationSeconds": seconds, "realTimeFactor": seconds / duration,
            "loadSeconds": load_seconds, "memory": memory(), "execution": execution}


emit({"event": "ready", "pid": os.getpid(), "torch": torch.__version__, "cudaAvailable": torch.cuda.is_available(), "memory": memory()})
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
