'use strict';
/**
 * Sintetiza sons da biblioteca fora da thread principal. A síntese (trilhas de dezenas de segundos) e o AAC das
 * trilhas longas são síncronos; numa montagem automática eles travariam o servidor por segundos na primeira vez.
 * A loudness fica para quem chamou (materializeAsync mede com FFmpeg assíncrono, vários por vez).
 * workerData.sounds: [{ id, duration? }]. Responde [{ id, duration, file } | { id, error, code }].
 */
const { parentPort, workerData } = require('node:worker_threads');
const soundLibrary = require('./sound-library');

const out = [];
for (const { id, duration } of workerData?.sounds || []) {
  try {
    const m = soundLibrary.materializeSound(id, { duration, measure: false });
    out.push({ id, duration: m.duration, file: m.file });
  } catch (e) { out.push({ id, error: String(e?.message || e).slice(0, 160), code: e?.code || 'SOUND_MATERIALIZE_FAILED' }); }
}
parentPort.postMessage(out);
