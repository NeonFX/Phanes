# Phanes: Lib/sitecustomize.py do Python que vai no instalador (copiado por scripts/build/stage-runtime.js).
#
# As vozes locais (Qwen3-TTS, Chatterbox) criam um ambiente virtual a partir deste Python e instalam nele torch e
# versões próprias de numpy, tokenizers etc. O python312._pth põe os site-packages do instalador (os da transcrição:
# numpy, onnxruntime, ctranslate2...) no caminho de todo processo, venv incluído, e antes dos do venv: o import pegaria
# o numpy errado e o pip acharia que ele já está instalado. Só dentro de um venv, eles saem do caminho. Fora de venv
# (transcrição, recursos opcionais) nada muda. Medido em 07/12/2026 numa cópia montada como o stage-runtime monta.
import os
import sys

if sys.prefix != sys.base_prefix:
    _phanes = os.path.normcase(os.path.normpath(os.path.join(sys.base_prefix, 'Lib', 'site-packages')))
    sys.path[:] = [p for p in sys.path if os.path.normcase(os.path.normpath(p)) != _phanes]
    del _phanes
