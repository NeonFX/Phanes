#!/usr/bin/env node
'use strict';
/**
 * Teste de queda: sobe o servidor de verdade num armazenamento isolado, trabalha pelo mesmo caminho da interface
 * (REST) e mata o processo em instantes sorteados no meio de edição, importação, criação de projeto, legendas e
 * exportação. A cada queda reabre e confere: o servidor volta, o projeto abre, nenhum JSON ficou truncado, toda
 * edição que o servidor confirmou está lá, a mídia continua ligada, e quanto lixo sobrou (temporários, envio pela
 * metade, arquivo parcial no destino da exportação, processos órfãos).
 *
 * Não simula falta de energia (dados no cache do sistema): mata o processo, que é o que acontece quando o app trava
 * ou é encerrado. Uso: node scripts/bench/bench-crash-recovery.js [--rounds 40] [--seed 7] [--out arquivo.json] [--keep]
 */
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const ROUNDS = Number(arg('rounds', 40));
const KEEP = process.argv.includes('--keep');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-queda-'));
const STORAGE = path.join(OUT, 'workspace');
const ENV = {
  ...process.env,
  CREATIVE_STUDIO_STORAGE: STORAGE,
  CREATIVE_STUDIO_APPDATA_DIR: path.join(OUT, 'appdata'),
  CREATIVE_STUDIO_LEGACY_WORKSPACE: path.join(OUT, 'empty-legacy'),
  CREATIVE_STUDIO_AUTO_VERSIONS: '0'
};
const WHISPER_MODELS = process.env.CREATIVE_STUDIO_WHISPER_MODELS_DIR || path.join(os.homedir(), 'AppData', 'Local', 'CreativeStudio', 'models', 'whisper');
if (fs.existsSync(WHISPER_MODELS)) ENV.CREATIVE_STUDIO_WHISPER_MODELS_DIR = WHISPER_MODELS;
const SPEECH = arg('speech') || require('../verify/lib/qa').fixture('captions-ptbr/sintetico-maria.wav');

// sorteio reproduzível (mulberry32)
let seed = Number(arg('seed', 7)) >>> 0;
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const between = (a, b) => a + rnd() * (b - a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const ffprobe = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffprobe.path;
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status) throw new Error(r.stderr); };

let port = 0, server = null, base = '';
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const api = async (route, { method = 'GET', json, timeout = 60000 } = {}) => {
  const res = await fetch(`${base}${route}`, { method: json ? 'POST' : method, headers: json ? { 'content-type': 'application/json' } : undefined, body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
  if (!res.ok) throw Object.assign(new Error(`${res.status} ${body?.error || body?.message || text.slice(0, 120)}`), { status: res.status, body });
  return body;
};

async function startServer() {
  const t0 = Date.now();
  const log = fs.openSync(path.join(OUT, 'server.log'), 'a');
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...ENV, PORT: String(port) }, stdio: ['ignore', log, log], windowsHide: true });
  fs.closeSync(log);
  let exited = null;
  server.once('exit', code => { exited = code; });
  for (;;) {
    if (exited !== null) throw new Error(`o servidor saiu ao iniciar (código ${exited})`);
    if (Date.now() - t0 > 45000) throw new Error('o servidor não respondeu em 45 s');
    try { const h = await api('/api/health', { timeout: 1500 }); if (h.status === 'ready') return Date.now() - t0; } catch { /* ainda subindo */ }
    await sleep(120);
  }
}
/** Mata sem aviso. tree: o processo e os filhos (queda do app inteiro); solo: só o servidor (os filhos ficam soltos). */
function kill(mode) {
  const pid = server.pid;
  if (mode === 'tree' && process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(pid, 'SIGKILL'); } catch { /* já saiu */ } }
  return new Promise(resolve => { if (server.exitCode !== null || server.signalCode) resolve(); else server.once('exit', resolve); setTimeout(resolve, 5000); });
}
/** Processos de ferramenta (ffmpeg, python) que continuam vivos trabalhando em arquivos deste teste. */
function strays() {
  if (process.platform !== 'win32') return [];
  const r = spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe' or Name='python.exe' or Name='ffprobe.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { windowsHide: true, encoding: 'utf8' });
  const key = path.basename(OUT).toLowerCase();
  return String(r.stdout || '').split(/\r?\n/).filter(l => l.toLowerCase().includes(key)).map(l => ({ pid: Number(l.split('\t')[0]), cmd: l.split('\t')[1].slice(0, 160) }));
}
const walk = dir => { const out = []; const go = d => { let list; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of list) { const f = path.join(d, e.name); if (e.isDirectory()) go(f); else out.push(f); } }; go(dir); return out; };
const playable = file => { const r = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { windowsHide: true, encoding: 'utf8' }); return r.status === 0 && Number(r.stdout) > 0 ? Number(r.stdout) : 0; };

/** Arquivos .json que abrem e não são JSON (arquivo que sumiu ou está em uso no instante da leitura não conta). */
function invalidJson(files) {
  return files.filter(f => f.endsWith('.json') && !/corrupted-/.test(f)).filter(f => {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { return false; }
    try { JSON.parse(text); return false; } catch { return true; }
  });
}

(async () => {
  const report = { startedAt: new Date().toISOString(), rounds: [], totals: {} };
  const problems = [];
  const note = (round, kind, detail) => { problems.push({ round, kind, detail }); console.log(`   !! ${kind}: ${detail}`); };
  try {
    // mídia: um vídeo curto para a timeline, um arquivo grande para o envio durar, e fala para as legendas
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=24', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=24', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', path.join(OUT, 'cam.mp4')]);
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=40', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '9M', path.join(OUT, 'grande.mp4')]);
    const hasSpeech = fs.existsSync(SPEECH) && Boolean(ENV.CREATIVE_STUDIO_WHISPER_MODELS_DIR);
    if (hasSpeech) ff(['-i', SPEECH, '-t', '14', '-ar', '16000', '-ac', '1', path.join(OUT, 'fala.wav')]);

    port = await freePort(); base = `http://127.0.0.1:${port}`;
    await startServer();
    const upload = async (pid, file, name) => {
      const res = await fetch(`${base}/api/upload?project=${pid}&name=${encodeURIComponent(name)}`, { method: 'POST', body: fs.readFileSync(file), headers: { 'content-type': 'application/octet-stream' } });
      if (!res.ok) throw new Error(`envio ${name}: ${res.status} ${await res.text()}`);
      return res.json();
    };
    const made = await api('/api/projects', { json: { title: 'Queda', format: '16:9', resolution: '720p', fps: 30 } });
    const pid = made.project.id;
    const cam = await upload(pid, path.join(OUT, 'cam.mp4'), 'cam.mp4');
    const camName = cam.name || cam.media?.name || cam.file?.name;
    const speech = hasSpeech ? await upload(pid, path.join(OUT, 'fala.wav'), 'fala.wav') : null;
    const speechName = speech ? (speech.name || speech.media?.name || speech.file?.name) : null;
    if (!camName) throw new Error(`resposta do envio sem nome de mídia: ${JSON.stringify(cam).slice(0, 200)}`);
    let tl = await api(`/api/projects/${pid}/timeline`);
    const setup = [
      { type: 'addMedia', clipId: 'cam', mediaName: camName, trackId: 'v1', start: 0, duration: 24, inPoint: 0 },
      ...(speechName ? [{ type: 'addMedia', clipId: 'fala', mediaName: speechName, trackId: 'a1', start: 0, duration: 14, inPoint: 0 }] : []),
      // timeline com corpo, para a gravação não ser instantânea
      ...Array.from({ length: 260 }, (_, i) => ({ type: 'addText', clipId: `t${i}`, text: `Texto de teste número ${i} com algum conteúdo`, start: (i % 48) * 0.5, duration: 0.5, trackId: 'tx1' }))
    ];
    tl = (await api(`/api/projects/${pid}/timeline/operations`, { json: { expectedRevision: tl.revision, operations: setup, summary: 'preparo' } })).timeline || await api(`/api/projects/${pid}/timeline`);

    const acked = new Set();       // marcadores cuja gravação o servidor confirmou
    const projects = new Set([pid]); // projetos cuja criação o servidor confirmou
    const media = new Set([camName, ...(speechName ? [speechName] : [])]);
    let seq = 0, exportsStarted = 0;
    const plan = ['ops', 'ops', 'ops', 'upload', 'export', 'create', 'ops', hasSpeech ? 'captions' : 'ops', 'export', 'upload'];

    for (let round = 1; round <= ROUNDS; round++) {
      const scenario = arg('scenario', null) || plan[(round - 1) % plan.length];
      const mode = rnd() < 0.5 ? 'tree' : 'solo';
      const row = { round, scenario, mode };
      let stop = false, inFlight = null, uploadReq = null, exportName = null, uploadName = null;
      let revision = (await api(`/api/projects/${pid}/timeline`)).revision;

      if (scenario === 'ops') {
        row.killAfterMs = Math.round(between(20, 500));
        (async () => {
          while (!stop) {
            const n = ++seq;
            inFlight = n;
            try {
              const r = await api(`/api/projects/${pid}/timeline/operations`, { json: { expectedRevision: revision, delta: true, operations: [{ type: 'addMarker', time: (n % 200) * 0.1, label: `m${n}` }, { type: 'setClip', clipId: `t${n % 260}`, text: `Editado na operação ${n}` }], summary: `edição ${n}` } });
              revision = r.revision; acked.add(n); inFlight = null;
            } catch { return; }
          }
        })();
      } else if (scenario === 'upload') {
        row.killAfterMs = Math.round(between(40, 900));
        uploadName = `envio-${round}.mp4`;
        const size = fs.statSync(path.join(OUT, 'grande.mp4')).size;
        uploadReq = http.request(`${base}/api/upload?project=${pid}&name=${uploadName}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': size } });
        uploadReq.on('error', () => {});
        uploadReq.on('response', res => { res.resume(); res.on('end', () => { row.uploadFinishedBeforeKill = true; }); });
        // em pedaços, com respiro: o envio dura perto de 1 s e a queda cai no meio
        const fd = fs.openSync(path.join(OUT, 'grande.mp4'), 'r');
        (async () => { const buf = Buffer.alloc(1 << 20); for (;;) { if (stop) break; const n = fs.readSync(fd, buf, 0, buf.length, null); if (!n) break; if (!uploadReq.write(Buffer.from(buf.subarray(0, n)))) await new Promise(r => uploadReq.once('drain', r)); await sleep(20); } fs.closeSync(fd); if (!stop) uploadReq.end(); })();
      } else if (scenario === 'export') {
        row.killAfterMs = Math.round(between(300, 5000));
        exportName = `saida-${round}.mp4`;
        exportsStarted++;
        api(`/api/projects/${pid}/export`, { json: { resolution: '720p', quality: 'standard', outputFileName: exportName, overwrite: true } }).catch(() => {});
      } else if (scenario === 'create') {
        row.killAfterMs = Math.round(between(0, 350));
        (async () => { while (!stop) { try { const p = await api('/api/projects', { json: { title: `Novo ${round}-${projects.size}`, format: '9:16', resolution: '1080p', fps: 30 } }); projects.add(p.project.id); } catch { return; } } })();
      } else if (scenario === 'captions') {
        row.killAfterMs = Math.round(between(800, 9000));
        api(`/api/projects/${pid}/captions/generate`, { json: { language: 'pt', model: 'small', replaceExisting: true } }).catch(() => {});
      }

      await sleep(row.killAfterMs);
      stop = true;
      await kill(mode);
      if (uploadReq) uploadReq.destroy();
      row.inFlight = inFlight;
      const left = strays();
      row.straysAtKill = left.length;
      // o disco como a queda deixou, com o servidor parado: é aqui que um arquivo cortado ao meio aparece
      const cut = invalidJson(walk(STORAGE));
      if (cut.length) { note(round, 'JSON inválido no disco logo depois da queda', cut.map(f => path.relative(STORAGE, f)).join(', ')); row.badJsonAtRest = cut.length; }

      // ---- reabre e confere
      try { row.bootMs = await startServer(); } catch (err) { note(round, 'não reabriu', err.message); row.bootFailed = err.message; report.rounds.push(row); break; }
      // a tela inicial lista os projetos ao abrir o app (é ela que lê cada projeto pela primeira vez)
      let listed = null;
      try { const l = await api('/api/projects'); listed = new Set((Array.isArray(l) ? l : l?.projects || []).map(p => p.id)); } catch (err) { note(round, 'lista de projetos não abre', err.message); row.listBroken = true; }
      for (const id of projects) {
        if (listed && !listed.has(id)) { note(round, 'projeto fora da lista', id); row.projectLost = (row.projectLost || 0) + 1; continue; }
        try { await api(`/api/projects/${id}`); } catch (err) { note(round, 'projeto sumiu', `${id}: ${err.message}`); row.projectLost = (row.projectLost || 0) + 1; }
      }
      let now = null;
      try { now = await api(`/api/projects/${pid}/timeline`); } catch (err) { note(round, 'timeline não abre', err.message); row.timelineBroken = true; }
      if (now) {
        const labels = new Set((now.markers || []).map(m => m.label));
        const lost = [...acked].filter(n => !labels.has(`m${n}`));
        if (lost.length) { note(round, 'edição confirmada perdida', `${lost.length} (ex.: m${lost[0]})`); row.lostAcked = lost.length; }
        const extra = [...labels].filter(l => /^m\d+$/.test(l) && !acked.has(Number(l.slice(1))));
        row.unackedLanded = extra.length; // a que estava a caminho pode ter chegado ao disco: não é perda
        for (const l of extra) acked.add(Number(l.slice(1)));
        if (now.clips.filter(c => /^t\d+$/.test(c.id)).length !== 260) { note(round, 'clipes sumiram', `${now.clips.length} clipes`); row.clipsLost = true; }
        const list = await api(`/api/media?project=${pid}`).catch(() => null);
        const names = new Set((Array.isArray(list) ? list : list?.media || list?.items || []).map(m => m.name));
        for (const m of media) if (!names.has(m)) { note(round, 'mídia desligada', m); row.mediaLost = (row.mediaLost || 0) + 1; }
        if (uploadName) {
          const got = [...names].find(n => n.endsWith(uploadName));
          if (got && row.uploadFinishedBeforeKill) media.add(got);
          else if (got) { const file = walk(path.join(STORAGE, 'projects', pid)).find(f => f.endsWith(got)); const ok = file ? playable(file) : 0; if (!ok) { note(round, 'envio pela metade virou mídia', got); row.partialMediaListed = true; } }
        }
        // o editor continua aceitando edição depois da queda
        try { const r = await api(`/api/projects/${pid}/timeline/operations`, { json: { expectedRevision: now.revision, delta: true, operations: [{ type: 'addMarker', time: 0.05, label: `depois-${round}` }], summary: 'depois da queda' } }); row.editsAfter = Boolean(r.revision); } catch (err) { note(round, 'não aceita edição depois da queda', err.message); row.editsAfter = false; }
      }
      // arquivos no disco
      const files = walk(STORAGE);
      // com o servidor de volta ele regrava e apaga arquivos enquanto a conferência lê: o que falhar é lido de novo
      let badJson = invalidJson(files);
      if (badJson.length) { await sleep(500); badJson = invalidJson(badJson); }
      if (badJson.length) { note(round, 'JSON inválido no disco', badJson.map(f => path.relative(STORAGE, f)).join(', ')); row.badJson = badJson.length; }
      row.recoveredFromBackup = files.filter(f => /corrupted-/.test(f)).length;
      row.tmpLeft = files.filter(f => /\.tmp$/.test(f)).length;
      if (row.tmpLeft) row.tmpFiles = files.filter(f => /\.tmp$/.test(f)).map(f => path.relative(STORAGE, f));
      const projectDir = path.join(STORAGE, 'projects', pid);
      if (uploadName) { const partial = walk(projectDir).filter(f => path.basename(f).includes(uploadName) && !/\.(json|jpg|png|webp)$/i.test(f) && !playable(f)); row.partialUploadBytes = partial.reduce((s, f) => s + fs.statSync(f).size, 0); }
      if (exportName) {
        const at = files.filter(f => path.basename(f) === exportName);
        const broken = at.filter(f => !playable(f));
        if (broken.length) { note(round, 'arquivo parcial no destino da exportação', broken.map(f => path.relative(STORAGE, f)).join(', ')); row.partialExportAtTarget = true; }
        row.exportFinished = at.length > 0 && !broken.length;
        const jobs = await api(`/api/jobs?project=${pid}`).catch(() => null);
        const list = Array.isArray(jobs) ? jobs : jobs?.jobs || [];
        const mine = list.find(j => [j.targetFileName, j.targetOutputPath, j.outputName, j.outputPath].some(v => String(v || '').includes(exportName)));
        row.jobAfterRestart = mine ? mine.status : 'sumiu';
        // ao reabrir o projeto, o editor recebe um aviso da exportação interrompida; confirmado, ele não volta
        if (mine && mine.status === 'interrupted') {
          const noticeId = `export:${mine.id}`;
          const opened = await api(`/api/projects/${pid}?open=1`).catch(() => null);
          row.exportNoticed = Boolean(opened?.notices?.some(n => n.id === noticeId && n.message));
          if (row.exportNoticed) {
            await api(`/api/projects/${pid}/notices/ack`, { json: { ids: [noticeId] } }).catch(() => null);
            const again = await api(`/api/projects/${pid}?open=1`).catch(() => null);
            row.noticeRepeated = Boolean(again?.notices?.some(n => n.id === noticeId));
          } else note(round, 'exportação interrompida sem aviso ao reabrir', exportName);
        }
      }
      row.exportTempLeft = walk(path.join(projectDir, 'temp')).length;
      await sleep(600);
      const still = strays();
      row.straysAfterRestart = still.length;
      for (const s of still) { try { process.kill(s.pid, 'SIGKILL'); } catch { /* já saiu */ } }
      report.rounds.push(row);
      console.log(`  ${String(round).padStart(2)}  ${scenario.padEnd(8)} ${mode.padEnd(4)} queda em ${String(row.killAfterMs).padStart(4)} ms · reabriu em ${row.bootMs} ms${row.lostAcked ? ` · PERDEU ${row.lostAcked}` : ''}${row.straysAfterRestart ? ` · ${row.straysAfterRestart} processo(s) solto(s)` : ''}${row.tmpLeft ? ` · ${row.tmpLeft} tmp` : ''}`);
    }

    // depois de tudo: as funções interrompidas ainda funcionam do começo ao fim
    const final = {};
    try {
      const r = await api(`/api/projects/${pid}/export`, { json: { resolution: '720p', quality: 'standard', outputFileName: 'final.mp4', overwrite: true, wait: true }, timeout: 300000 });
      const f = r.job?.outputPath || walk(STORAGE).find(x => path.basename(x) === 'final.mp4');
      final.exportOk = Boolean(f && playable(f) > 20);
    } catch (err) { final.exportOk = false; final.exportError = err.message; }
    if (hasSpeech) {
      try {
        const j = await api(`/api/projects/${pid}/captions/generate`, { json: { language: 'pt', model: 'small', replaceExisting: true } });
        const id = j.job?.id || j.id;
        for (let i = 0; i < 300; i++) { const s = await api(`/api/projects/${pid}/captions/jobs/${id}`); const job = s.job || s; if (job.status !== 'running') { final.captionsOk = job.status === 'done' || job.status === 'completed'; final.captionsStatus = job.status; final.captionsError = job.error || undefined; break; } await sleep(1000); }
      } catch (err) { final.captionsOk = false; final.captionsError = err.message; }
    }
    await kill('tree');

    const R = report.rounds;
    const sum = k => R.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    const count = f => R.filter(f).length;
    report.totals = {
      rounds: R.length,
      byScenario: Object.fromEntries([...new Set(R.map(r => r.scenario))].map(s => [s, count(r => r.scenario === s)])),
      ackedEdits: acked.size,
      ackedEditsLost: sum('lostAcked'),
      projectsCreated: projects.size,
      projectsLost: sum('projectLost'),
      reopenFailures: count(r => r.bootFailed),
      timelineUnreadable: count(r => r.timelineBroken),
      invalidJsonFiles: sum('badJson'),
      invalidJsonRightAfterCrash: sum('badJsonAtRest'),
      recoveredFromBackup: Math.max(0, ...R.map(r => r.recoveredFromBackup || 0)),
      mediaUnlinked: sum('mediaLost'),
      partialUploadListedAsMedia: count(r => r.partialMediaListed),
      partialUploadBytesLeft: sum('partialUploadBytes'),
      exportsInterrupted: count(r => r.scenario === 'export' && !r.exportFinished),
      partialExportAtTarget: count(r => r.partialExportAtTarget),
      interruptedExportsToldOnReopen: count(r => r.exportNoticed),
      interruptedExportNoticeRepeated: count(r => r.noticeRepeated),
      interruptedExportJobAfterRestart: [...new Set(R.filter(r => r.scenario === 'export' && !r.exportFinished).map(r => r.jobAfterRestart))],
      tmpFilesLeftAtEnd: R.length ? R[R.length - 1].tmpLeft : 0,
      exportTempFilesLeftAtEnd: R.length ? R[R.length - 1].exportTempLeft : 0,
      roundsWithStrayProcesses: count(r => r.straysAfterRestart > 0),
      editingRefusedAfterCrash: count(r => r.editsAfter === false),
      bootMsMedian: [...R.map(r => r.bootMs).filter(Boolean)].sort((a, b) => a - b)[Math.floor(R.length / 2)] || null,
      final
    };
    report.problems = problems;
    console.log('\n' + JSON.stringify(report.totals, null, 2));
    const out = arg('out', null);
    if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2)); console.log(`\nrelatório: ${path.resolve(out)}`); }
  } finally {
    try { if (server && server.exitCode === null) await kill('tree'); } catch { /* nada */ }
    for (const s of strays()) { try { process.kill(s.pid, 'SIGKILL'); } catch { /* já saiu */ } }
    if (!KEEP) { for (let i = 0; i < 5; i++) { try { fs.rmSync(OUT, { recursive: true, force: true }); break; } catch { await sleep(400); } } }
    else console.log(`pasta mantida: ${OUT}`);
  }
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
