'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
function verifyOptionalTtsExcluded(runtime) {
  const forbidden = [], files = [];
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        if ((path.basename(dir) === 'site-packages' && /^(torch|torchaudio|torchvision|qwen_tts|chatterbox|chatterbox_tts|s3tokenizer|perth|diffusers|transformers|accelerate|gradio|gradio_client|safetensors)([-_.]|$)/i.test(e.name)) || /^(blobs|optional)$/.test(e.name)) forbidden.push(f);
        walk(f);
      } else {
        if (/\.safetensors$|^(torch.*\.dll|model\.pt|model\.pth|s3gen.*\.pt|ve\.pt|conds\.pt|installed\.json|runtime-receipt\.json)$/i.test(e.name)) forbidden.push(f);
        files.push({ file: path.relative(runtime, f), bytes: fs.statSync(f).size });
      }
    }
  }
  walk(runtime); assert.deepEqual(forbidden, [], 'Optional TTS data leaked into desktop payload');
  for (const f of ['backend/src/tts/qwen_worker.py', 'backend/src/tts/requirements.txt', 'backend/src/core/voice-service.js', 'backend/src/assets/tts/checkpoints.json', 'backend/web/editor/js/voices.js', 'backend/src/tts/chatterbox_worker.py', 'backend/src/tts/chatterbox_runtime_probe.py', 'backend/src/tts/chatterbox-requirements.txt', 'backend/src/assets/tts/chatterbox-checkpoints.json', 'backend/src/assets/tts/LICENSE-CHATTERBOX.txt']) assert(fs.existsSync(path.join(runtime, f)), `Missing provider source: ${f}`);
  return { ok: true, fileCount: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0), excluded: ['Qwen checkpoints', 'Chatterbox checkpoints', 'PyTorch/CUDA', 'Qwen and Chatterbox Python environments', 'private voice references'], providerSourceIncluded: true };
}
if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const result = verifyOptionalTtsExcluded(path.join(root, 'build-runtime/runtime'));
  const installer = path.join(root, 'dist/Creative Studio Setup.exe');
  if (fs.existsSync(installer)) result.installer = { bytes: fs.statSync(installer).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(installer)).digest('hex') };
  console.log(JSON.stringify(result, null, 2));
}
module.exports = { verifyOptionalTtsExcluded };
