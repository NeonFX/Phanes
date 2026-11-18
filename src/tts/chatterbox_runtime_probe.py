"""Writes the Chatterbox runtime receipt, including the resolved dependency/license inventory.

Imports the engine module so a broken install fails here, at setup, and not at the first narration.
"""
import importlib.metadata as md
import inspect
import json
import os
import platform
import sys

import torch
import chatterbox.mtl_tts as mtl

signature = inspect.signature(mtl.ChatterboxMultilingualTTS.generate)
receipt = {"python": sys.version, "platform": platform.platform(), "torch": torch.__version__,
           "cuda": torch.version.cuda, "cudaAvailable": torch.cuda.is_available(),
           "chatterboxTts": md.version("chatterbox-tts"),
           "perth": md.version("resemble-perth"),
           "generateParameters": [p for p in signature.parameters if p != "self"],
           "supportsPortuguese": "pt" in getattr(mtl, "SUPPORTED_LANGUAGES", {}),
           "packages": sorted([{"name": d.metadata["Name"], "version": d.version,
                                "license": d.metadata.get("License-Expression") or d.metadata.get("License", "unspecified")[:300]}
                               for d in md.distributions()], key=lambda x: x["name"].lower())}
if torch.cuda.is_available():
    receipt["gpu"] = torch.cuda.get_device_name(0)
    receipt["vramBytes"] = torch.cuda.get_device_properties(0).total_memory
receipt["managedFilesBytes"] = sum(os.path.getsize(os.path.join(root, file)) for root, dirs, files in os.walk(sys.prefix) for file in files)
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(receipt, f, indent=2)
print(json.dumps({k: v for k, v in receipt.items() if k != "packages"}))
