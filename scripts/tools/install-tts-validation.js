'use strict';
// Explicit operator command only; never executed by startup, staging or NSIS.
const manager = require('../../src/core/voice/tts-model-manager');
async function wait() {
  let tick = 0;
  for (;;) {
    await new Promise(r => setTimeout(r, 1500));
    const s = manager.status().installation;
    if (++tick % 10 === 0 || s?.status !== 'running') console.log(JSON.stringify(s));
    if (s?.status === 'failed' || s?.status === 'cancelled') throw Error(s.error?.message || s.status);
    if (s?.status === 'completed') return;
  }
}
(async () => {
  if (!process.argv.includes('--confirmed')) throw Error('Explicit --confirmed authorization required');
  if (!manager.status().runtime.receipt?.qwenTts) { manager.setupRuntime({ confirm: true }); await wait(); }
  for (const id of ['0.6B-CustomVoice', '1.7B-VoiceDesign']) { if (manager.installed(id)) continue; manager.beginInstall(id, { confirm: true }); await wait(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
