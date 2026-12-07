'use strict';
// Pasta temporária dos verificadores. Todas ficam em <tmp>/phanes-verify/ e cada uma é apagada quando o
// processo termina: passou, falhou, lançou erro, chamou process.exit ou levou Ctrl+C.
//
// Apagar só no 'exit' deste processo não basta: outros ouvintes de 'exit' rodam depois e gravam de novo na
// pasta (o storage salva db/studio-state.json, audio-levels salva o cache), e um FFmpeg filho pode estar
// segurando um arquivo (no Windows isso impede apagar). Por isso, no fim, um processo à parte espera este
// sair de vez e apaga, tentando de novo por até REAP_MS. O que sobrar mesmo assim (processo morto à força,
// arquivo preso por mais tempo) é recolhido por uma rodada seguinte, quando a pasta já tem mais de STALE_MS.
// PHANES_VERIFY_KEEP_TMP=1 guarda as pastas desta rodada para olhar depois.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(os.tmpdir(), 'phanes-verify');
const STALE_MS = 3 * 60 * 60 * 1000;
const REAP_MS = 2 * 60 * 1000;
const KEEP = process.env.PHANES_VERIFY_KEEP_TMP === '1';
const owned = new Set();
let hooked = false;
let swept = false;

// Roda com "node -e": argv[1] = pid de quem pediu, argv[2] = prazo em ms, o resto = pastas.
const REAPER = `
const fs = require('fs');
const pid = Number(process.argv[1]);
const end = Date.now() + Number(process.argv[2]);
let dirs = process.argv.slice(3);
const alive = () => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const tick = () => {
  if (alive()) { if (Date.now() < end) setTimeout(tick, 150); return; }
  dirs = dirs.filter(d => { try { fs.rmSync(d, { recursive: true, force: true }); return false; } catch { return true; } });
  if (dirs.length && Date.now() < end) setTimeout(tick, 1000);
};
tick();
`;

function remove(dir, retries = 5) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: retries, retryDelay: 100 });
    return null;
  } catch (err) {
    return err;
  }
}

/** Apaga o que rodadas anteriores deixaram para trás há mais de STALE_MS. Uma vez por processo. */
function sweepStale() {
  if (swept) return;
  swept = true;
  let entries = [];
  try { entries = fs.readdirSync(ROOT, { withFileTypes: true }); } catch { return; }
  const limit = Date.now() - STALE_MS;
  let removed = 0;
  for (const ent of entries) {
    const dir = path.join(ROOT, ent.name);
    try {
      if (fs.lstatSync(dir).mtimeMs > limit) continue;
    } catch { continue; }
    if (!remove(dir)) removed++;
  }
  if (removed) console.log(`[temp] ${removed} pasta(s) de rodadas anteriores apagada(s) em ${ROOT}`);
}

function cleanupAll() {
  if (!owned.size) return;
  const dirs = [...owned];
  owned.clear();
  // a tentativa daqui é rápida e sem esperar; quem garante é o processo à parte
  for (const dir of dirs) remove(dir, 0);
  try {
    spawn(process.execPath, ['-e', REAPER, String(process.pid), String(REAP_MS), ...dirs], {
      detached: true, stdio: 'ignore', windowsHide: true,
    }).unref();
  } catch (err) {
    process.stderr.write(`[temp] Não deu para agendar a limpeza de ${dirs.join(', ')} (${err.code || err.message}); uma rodada daqui a 3 h ou mais recolhe.\n`);
  }
}

function hook() {
  if (hooked) return;
  hooked = true;
  process.on('exit', cleanupAll);
  // Com um ouvinte de sinal o Node não encerra sozinho: limpa e sai com o código de sinal de costume.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => {
      cleanupAll();
      process.exit(128 + (os.constants.signals[sig] || 0));
    });
  }
}

/** Cria <tmp>/phanes-verify/<prefixo>XXXXXX e agenda a remoção para o fim do processo. */
function makeTempDir(prefix) {
  fs.mkdirSync(ROOT, { recursive: true });
  sweepStale();
  const dir = fs.mkdtempSync(path.join(ROOT, prefix));
  if (!KEEP) {
    owned.add(dir);
    hook();
  }
  return dir;
}

module.exports = { makeTempDir, VERIFY_TMP_ROOT: ROOT };
