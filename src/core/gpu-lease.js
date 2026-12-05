'use strict';
// Cross-process lease shared by MCP, desktop backend, renders and TTS.
const fs = require('node:fs');
const path = require('node:path');
const { rootDir, read } = require('./voice/tts-model-manager');
function acquire(kind, leaseName = 'gpu-lease.json') {
  const dir = rootDir(); fs.mkdirSync(dir, { recursive: true });
  if (!/^[a-z-]+\.json$/.test(leaseName)) throw new Error('Invalid internal lease');
  const file = path.join(dir, leaseName);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx'); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, kind, at: Date.now() })); fs.closeSync(fd);
      return () => { try { if (read(file)?.pid === process.pid) fs.unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const owner = read(file); let alive = true;
      try { if (owner?.pid) process.kill(owner.pid, 0); else alive = Date.now() - fs.statSync(file).mtimeMs < 5000; } catch { alive = false; }
      if (alive) throw Object.assign(new Error(`Recurso ocupado: ${owner?.kind || 'operação local'}. Aguarde a conclusão.`), { code: 'GPU_BUSY' });
      try { fs.unlinkSync(file); } catch {}
    }
  }
  throw Object.assign(new Error('Recurso local ocupado'), { code: 'GPU_BUSY' });
}
module.exports = { acquire };
