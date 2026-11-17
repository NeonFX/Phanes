#!/usr/bin/env node
'use strict';

/**
 * Suíte de aceitação de produto: três classes de material, MESMO mecanismo de edição.
 *
 *   node scripts/verify-product-parity.js [--cases presenter,demo,narrated] [--out .qa/product-parity/acceptance] [--port 4231]
 *
 * Para cada pasta em .qa/product-parity/inputs/<caso> o script age como um cliente MCP externo (SDK oficial,
 * stdio) e aplica UMA política genérica — não há código condicionado a nome de arquivo, tema ou roteiro:
 *   1. importa tudo e analisa (transcrição, cenas, pausas, índice visual);
 *   2. escolhe a fonte narrativa pelo índice (mídia com mais fala) e monta um corte com os recursos gerais
 *      do plano: trimPauses, removeDisfluencies "recommended", snapToPhrases, legendas da transcrição;
 *      se a fonte não tem imagem (voice-over), cobre a narração com B-roll escolhido por consulta ao índice
 *      (content=camera, sem problemas técnicos, ordenado por qualidade técnica, sem repetir trecho);
 *      mídia só de áudio sem fala entra como música com ducking;
 *   3. valida, aplica, roda QA, pede evidência de revisão e exporta;
 *   4. mede: tempos, cortes, duração, QA, loudness, fidelidade preview×export (canvas real do editor no
 *      navegador contra quadros do MP4) e editabilidade (operação manual + undo + releitura).
 * A política é deliberadamente simples: mede o que os MECANISMOS entregam sem um roteiro por mídia.
 * Julgamento criativo fica para o modelo/usuário (as folhas de evidência ficam salvas para isso).
 *
 * Armazenamento isolado: CREATIVE_STUDIO_STORAGE aponta para a pasta de saída. Nenhum projeto real é tocado.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const OUT = path.resolve(arg('out', path.join(ROOT, '.qa/product-parity/acceptance')));
const INPUTS = path.resolve(arg('inputs', path.join(ROOT, '.qa/product-parity/inputs')));
const CASES = String(arg('cases', 'presenter,demo,narrated')).split(',').filter(Boolean);
const PORT = Number(arg('port', 4231));
const STORAGE = path.join(OUT, 'workspace');
fs.mkdirSync(OUT, { recursive: true });

// objetivos em linguagem natural: entrada do caso (o que um usuário pediria), não usados para ramificar código
const BRIEFS = {
  presenter: 'Vídeo de YouTube curto: o apresentador explica um passo a passo. Remover erros, retomadas e pausas longas; legendas.',
  demo: 'Demonstração de software para YouTube: manter a narração e a tela, tirar silêncios e hesitações, legendas.',
  narrated: 'Vídeo narrado com imagens reais: narração limpa, imagens cobrindo toda a fala, trilha baixa sob a voz, legendas.'
};

const { getToolCapabilities } = require('../src/integrations/tool-locator');
const ffmpeg = getToolCapabilities().ffmpeg.path;
const ff = args => spawnSync(ffmpeg, args, { encoding: 'utf8', maxBuffer: 256 << 20, windowsHide: true });
const r3 = v => Math.round(v * 1000) / 1000;

let client = null;
const calls = [];
async function call(tool, args = {}) {
  const started = Date.now();
  const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 30 * 60 * 1000 });
  const text = res.content.find(c => c.type === 'text')?.text || '{}';
  let data; try { data = JSON.parse(text); } catch { data = { text }; }
  const images = res.content.filter(c => c.type === 'image');
  calls.push({ tool, ms: Date.now() - started, isError: Boolean(res.isError) });
  if (res.isError) throw Object.assign(new Error(`${tool}: ${(data.error?.message || data.message || text).slice(0, 400)}`), { data });
  return { data, images };
}
const saveImage = (img, file) => { if (img) fs.writeFileSync(file, Buffer.from(img.data, 'base64')); return img ? file : null; };

/* ------------------------------------------------------------------ política genérica */

async function buildPlan(pid, caseName) {
  const media = (await call('media_list', { projectId: pid })).data;
  const list = media.medias;
  const speech = (await call('media_list_segments', { projectId: pid, kind: 'speech', limit: 200 })).data.segments;
  const bySpeech = new Map();
  for (const s of speech) bySpeech.set(s.media, (bySpeech.get(s.media) || 0) + s.duration);
  const primaryName = [...bySpeech.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!primaryName) throw new Error('Nenhuma fala encontrada no material');
  const primary = list.find(m => m.name === primaryName);
  const music = list.filter(m => m.audio && !m.video && !m.isImage && (bySpeech.get(m.name) || 0) < 2);
  // retomadas/hesitações: o motor só propõe (recommend=review); a decisão é do agente. Política substituta fixa:
  // aceita candidatos de confiança alta/média que não cortam palavras encostadas (phraseSafe).
  const cand = (await call('speech_find_edit_candidates', { projectId: pid, mediaName: primaryName })).data.medias?.[0]?.candidates || [];
  const accepted = cand.filter(c => ['high', 'medium'].includes(c.confidence) && c.phraseSafe !== false);
  const item = { id: 'main', mediaName: primaryName, start: 0, end: primary.duration, trimPauses: true, removeDisfluencies: accepted.length ? accepted.map(c => c.id) : 'recommended', snapToPhrases: true, rationale: 'Corte inicial: fala completa sem pausas longas, erros e retomadas.' };
  const plan = {
    projectId: pid, title: `Aceitação ${caseName}`, objective: BRIEFS[caseName] || '', format: { aspectRatio: '16:9', resolution: '1080p', fps: 30 },
    structure: [{ id: 'b1', role: 'development', title: 'Corpo', items: [item] }],
    // transcrição ≠ legenda: só legenda quando o teste declara que o usuário pediu (--captions full)
    captions: arg('captions', 'none') === 'full' ? { mode: 'transcript', stylePreset: 'caption', maxWords: 6, reason: 'Aceitação com legendas pedidas (--captions full)' } : { mode: 'none' },
    ...(music.length ? { audio: [{ id: 'music', role: 'music', mediaName: music[0].name, volume: 0.3, fadeIn: 1, fadeOut: 2, fitToVideo: true }], ducking: { enabled: true } } : {})
  };
  const decisions = { candidates: cand.map(c => `${c.id}:${c.type}/${c.confidence}`), acceptedCuts: accepted.map(c => `${c.id} "${String(c.removes).slice(0, 60)}"`), primary: primaryName, primaryHasVideo: Boolean(primary.video), music: music.map(m => m.name), broll: [] };
  if (!primary.video) {
    // voice-over: duração editada estimada pela validação do plano sem B-roll
    await call('creative_plan_create', { ...plan, planId: 'probe' });
    const v = (await call('creative_plan_validate', { projectId: pid, planId: 'probe' })).data;
    const total = v.estimate?.duration || primary.duration;
    const cands = (await call('media_list_segments', { projectId: pid, content: 'camera', kind: 'visual', minDuration: 2.5, excludeIssues: ['black_frames', 'soft_focus', 'underexposed', 'overexposed'], limit: 200 })).data.segments;
    // diversidade: cada trecho vira janelas sem sobreposição; alterna mídias (melhor tomada primeiro);
    // só repete imagem quando todas as janelas já foram usadas
    const SHOT = 4;
    const queues = new Map();
    for (const c of cands.sort((x, y) => (y.technicalScore ?? 0.5) - (x.technicalScore ?? 0.5))) {
      if (!queues.has(c.media)) queues.set(c.media, []);
      for (let w = c.start + 0.2; w + 2 <= c.end - 0.1; w += SHOT) queues.get(c.media).push({ media: c.media, start: w, end: Math.min(c.end - 0.1, w + SHOT) });
    }
    const order = [];
    while ([...queues.values()].some(q => q.length)) for (const q of queues.values()) if (q.length) order.push(q.shift());
    const broll = [];
    let at = 0, k = 0;
    while (at < total - 0.3 && order.length && k < 400) {
      const w = order[k++ % order.length];
      const dur = Math.min(w.end - w.start, total - at);
      if (dur < 1) break;
      broll.push({ id: `br${broll.length + 1}`, mediaName: w.media, start: r3(w.start), end: r3(w.start + dur), at: r3(at), duration: r3(dur), framing: { fit: 'cover' }, transition: broll.length ? { type: 'dissolve', duration: 0.4 } : undefined });
      at += dur;
    }
    decisions.brollWindows = order.length;
    item.broll = broll;
    decisions.broll = broll.map(b => `${b.mediaName}@${b.start}`);
    decisions.estimatedDuration = total;
  }
  return { plan, decisions };
}

/* ------------------------------------------------------------------ preview real (editor no navegador) */

function startServer() {
  const env = { ...process.env, CREATIVE_STUDIO_STORAGE: STORAGE, CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1', PORT: String(PORT), HOST: '127.0.0.1' };
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  proc.stdout.on('data', d => fs.appendFileSync(path.join(OUT, 'server.log'), d));
  proc.stderr.on('data', d => fs.appendFileSync(path.join(OUT, 'server.log'), d));
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 60000;
    const poll = () => http.get(`http://127.0.0.1:${PORT}/api/status`, r => { r.resume(); resolve(proc); }).on('error', () => Date.now() > deadline ? reject(new Error('servidor não respondeu')) : setTimeout(poll, 400));
    poll();
  });
}

async function previewFrames(browser, pid, times, dir) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 900 });
  await page.goto(`http://127.0.0.1:${PORT}/editor/#/project/${pid}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(async () => { try { const s = await import('/editor/js/store.js'); return Boolean(s.state.timeline?.clips?.length); } catch { return false; } }, { timeout: 60000, polling: 500 });
  // qualidade máxima do preview para comparar com a exportação
  await page.evaluate(() => { localStorage.setItem('cs.editor.quality', 'high'); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(async () => { try { const s = await import('/editor/js/store.js'); return Boolean(s.state.timeline?.clips?.length); } catch { return false; } }, { timeout: 60000, polling: 500 });
  const files = [];
  for (const t of times) {
    const data = await page.evaluate(async t => {
      const s = await import('/editor/js/store.js');
      s.setPlayhead(t);
      // espera os elementos de mídia buscarem o quadro e o compositor redesenhar
      const until = performance.now() + 20000;
      let last = '';
      const cv = document.querySelector('.stage .frame canvas');
      await new Promise(r => setTimeout(r, 600));
      const player = await import('/editor/js/player.js');
      while (performance.now() < until) {
        // os elementos de mídia do player ficam fora do DOM: pergunta ao próprio player se há quadro pendente
        const sig = cv.toDataURL('image/jpeg', 0.5).length;
        if (!player.mediaPending() && String(sig) === last) break;
        last = String(sig);
        await new Promise(r => setTimeout(r, 400));
      }
      s.setPlayhead(t); // força um redesenho final no mesmo instante
      await new Promise(r => setTimeout(r, 300));
      return cv.toDataURL('image/png');
    }, t);
    const file = path.join(dir, `preview-${t.toFixed(2)}.png`);
    fs.writeFileSync(file, Buffer.from(data.split(',')[1], 'base64'));
    files.push(file);
  }
  await page.close();
  return files;
}

function ssim(a, b) {
  const r = ff(['-hide_banner', '-i', a, '-i', b, '-lavfi', '[0:v]scale=640:360:flags=area,format=gray[x];[1:v]scale=640:360:flags=area,format=gray[y];[x][y]ssim', '-f', 'null', '-']);
  const m = /All:([\d.]+)/.exec(r.stderr);
  return m ? +m[1] : null;
}

async function measureFidelity(browser, pid, D, outFile, dir) {
  const times = [0.22, 0.5, 0.81].map(x => r3(Math.floor(D * x * 30) / 30 + 1 / 60));
  const prev = await previewFrames(browser, pid, times, dir);
  const out = [];
  for (let i = 0; i < times.length; i++) {
    const ef = path.join(dir, `export-${times[i].toFixed(2)}.png`);
    // quadro EXIBIDO em t: o -ss preciso devolve o primeiro quadro com pts ≥ t (o seguinte); mira o início do quadro
    ff(['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(Math.max(0, Math.floor(times[i] * 30) / 30 - 0.001)), '-i', outFile, '-frames:v', '1', ef]);
    out.push({ t: times[i], ssim: ssim(prev[i], ef) });
  }
  ff(['-hide_banner', '-loglevel', 'error', '-y', '-i', prev[1], '-i', path.join(dir, `export-${times[1].toFixed(2)}.png`), '-filter_complex', '[0:v]scale=640:360[a];[1:v]scale=640:360[b];[a][b]hstack', path.join(dir, 'preview-vs-export.jpg')]);
  return out;
}

/* ------------------------------------------------------------------ caso */

async function runCase(caseName, browser) {
  const dir = path.join(OUT, caseName);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const m = {};
  const pid = (await call('project_create', { title: `Aceitação ${caseName}`, format: '16:9', resolution: '1080p', fps: 30 })).data.project.id;
  const files = fs.readdirSync(path.join(INPUTS, caseName)).filter(f => /\.(mp4|mov|wav|mp3|m4a|png|jpg)$/i.test(f));
  let t = Date.now();
  for (const f of files) await call('media_import', { projectId: pid, filePath: path.join(INPUTS, caseName, f) });
  m.importMs = Date.now() - t;
  t = Date.now();
  await call('media_analyze_project', { projectId: pid, language: 'pt', waitSeconds: 120 });
  let st = (await call('media_get_analysis_status', { projectId: pid, waitSeconds: 30 })).data;
  for (let i = 0; i < 80 && st.status === 'running'; i++) st = (await call('media_get_analysis_status', { projectId: pid, waitSeconds: 30 })).data;
  m.analysisMs = Date.now() - t;
  m.analysisStatus = st.status;
  const sourceSeconds = (await call('media_list', { projectId: pid })).data;
  m.sourceSeconds = r3(sourceSeconds.medias.reduce((n, x) => n + (x.duration || 0), 0));

  // o que o índice diz do material (amostra para o relatório)
  const idx = (await call('media_list_segments', { projectId: pid, limit: 60 })).data;
  m.index = { segments: idx.total, hints: [...new Set(idx.segments.flatMap(s => s.hints || []))], contents: [...new Set(idx.segments.map(s => s.look?.content).filter(Boolean))], framings: [...new Set(idx.segments.map(s => s.look?.framing).filter(Boolean))] };
  const ev = await call('media_list_segments', { projectId: pid, limit: 12, evidence: true });
  m.index.evidenceSheet = saveImage(ev.images[0], path.join(dir, 'index-evidence.jpg'));

  t = Date.now();
  const { plan, decisions } = await buildPlan(pid, caseName);
  m.decisions = decisions;
  const planId = (await call('creative_plan_create', { ...plan, planId: 'cut' })).data.plan.id;
  const val = (await call('creative_plan_validate', { projectId: pid, planId })).data;
  m.validation = { errors: (val.errors || []).length, warnings: (val.warnings || []).map(w => w.code), estimate: val.estimate?.duration ?? null };
  const applied = (await call('creative_plan_apply', { projectId: pid, planId, clearTimeline: true })).data;
  m.planApplyMs = Date.now() - t;
  // mixagem voz-primeiro com tratamento da voz gravada (mesma chamada para qualquer material)
  t = Date.now();
  const bal = (await call('audio_balance', { projectId: pid, preset: 'youtube', treatVoice: true })).data;
  m.audio = { ms: Date.now() - t, voiceBefore: bal.voiceBefore?.effectiveLufs, voiceAfter: bal.voiceAfter, treated: (bal.report?.treatment || []).map(x => ({ media: x.mediaName, hpf: x.chain.hpf, deess: x.chain.deess, ratio: x.chain.ratio, makeupDb: x.chain.makeupDb })), music: (bal.report?.music || []).length, changes: bal.changes };
  m.applied = { ok: applied.ok !== false, disfluencyCuts: applied.disfluencyCuts?.length ?? applied.summary?.disfluencyCuts ?? null };

  const tl = (await call('timeline_get', { projectId: pid })).data;
  const timeline = tl;
  const clips = timeline.clips || [];
  m.timeline = { duration: timeline.duration, clips: clips.length, byTrack: clips.reduce((o, c) => (o[c.trackId] = (o[c.trackId] || 0) + 1, o), {}), revision: timeline.revision };
  const qa = (await call('qa_analyze_project', { projectId: pid })).data;
  m.qa = { errors: (qa.issues || []).filter(i => i.severity === 'error').map(i => i.code), warnings: (qa.issues || []).filter(i => i.severity === 'warning').map(i => i.code) };
  const rev = await call('review_get_evidence', { projectId: pid, frames: true, transcriptLimit: 1200 });
  m.review = { editedTranscript: (rev.data.editorial?.editedTranscript || []).map(l => l.text).join(' ').slice(0, 900), wordsPerMinute: rev.data.editorial?.wordsPerMinute, editorialIssues: (rev.data.issues || []).filter(i => i.severity !== 'info').map(i => i.code), sheet: saveImage(rev.images[0], path.join(dir, 'review-cuts.jpg')) };

  t = Date.now();
  let exp = (await call('render_export', { projectId: pid, resolution: '1080p', quality: 'medium', waitSeconds: 600 })).data;
  while (!['completed', 'failed', 'cancelled'].includes(exp.job.status)) { await new Promise(r => setTimeout(r, 3000)); exp = (await call('render_get_status', { jobId: exp.job.id })).data; }
  m.exportMs = Date.now() - t;
  const job = exp.job || exp;
  m.export = { jobId: job.id, status: job.status, encoder: job.encoder, renderSeconds: job.renderSeconds, realtimeFactor: timeline.duration ? r3(timeline.duration / (m.exportMs / 1000)) : null, phaseMs: job.result?.phaseMs || job.phaseMs || null };
  const qe = (await call('qa_analyze_export', { projectId: pid, jobId: m.export.jobId })).data;
  const outFile = qe.exportPath;
  m.export.file = outFile;
  m.exportQa = { passed: qe.passed, probe: qe.exportProbe && { w: qe.exportProbe.width, h: qe.exportProbe.height, duration: qe.exportProbe.duration }, errors: (qe.issues || []).filter(i => i.severity === 'error').map(i => i.code), warnings: (qe.issues || []).filter(i => i.severity === 'warning').map(i => i.code), lufs: qe.exportAudio?.integratedLufs ?? null, truePeak: qe.exportAudio?.truePeak ?? qe.exportAudio?.peak ?? null };

  // fidelidade: canvas do editor (preview real) × quadro do MP4 exportado, nos mesmos instantes
  if (browser && outFile && fs.existsSync(outFile)) m.fidelity = await measureFidelity(browser, pid, timeline.duration, outFile, dir);
  m.projectId = pid;
  if (false) {
    const D = timeline.duration;
    const times = [0.22, 0.5, 0.81].map(x => r3(Math.floor(D * x * 30) / 30 + 1 / 60));
    const prev = await previewFrames(browser, pid, times, dir);
    m.fidelity = [];
    for (let i = 0; i < times.length; i++) {
      const ef = path.join(dir, `export-${times[i].toFixed(2)}.png`);
      // quadro EXIBIDO em t: o -ss preciso devolve o primeiro quadro com pts ≥ t (o seguinte); mira o início do quadro
      ff(['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(Math.max(0, Math.floor(times[i] * 30) / 30 - 0.001)), '-i', outFile, '-frames:v', '1', ef]);
      m.fidelity.push({ t: times[i], ssim: ssim(prev[i], ef) });
    }
    ff(['-hide_banner', '-loglevel', 'error', '-y', '-i', prev[1], '-i', path.join(dir, `export-${times[1].toFixed(2)}.png`), '-filter_complex', '[0:v]scale=640:360[a];[1:v]scale=640:360[b];[a][b]hstack', path.join(dir, 'preview-vs-export.jpg')]);
  }

  // editabilidade: um ajuste manual típico, desfazer e releitura
  const before = (await call('timeline_get', { projectId: pid })).data;
  const btl = before;
  const cap = (btl.clips || []).find(c => c.trackId === 'cap1');
  const mainClip = (btl.clips || []).find(c => c.trackId === 'v1' || c.trackId === 'a1');
  const editOps = [];
  if (cap) editOps.push({ type: 'setClipProps', clipId: cap.id, props: { text: `${cap.text} (editado)` } });
  if (mainClip) editOps.push({ type: 'trim', clipId: mainClip.id, duration: Math.max(0.5, mainClip.duration - 0.2) });
  let editable = { ops: editOps.length };
  if (editOps.length) {
    const r = (await call('timeline_apply_operations', { projectId: pid, operations: editOps, expectedRevision: btl.revision })).data;
    const u = (await call('timeline_undo', { projectId: pid })).data;
    const after = (await call('timeline_get', { projectId: pid })).data;
    const atl = after;
    editable = { ...editable, applied: r.ok !== false, undo: u.ok !== false, restoredClips: (atl.clips || []).length === (btl.clips || []).length, restoredDuration: Math.abs((atl.duration || 0) - (btl.duration || 0)) < 0.01 };
  }
  m.editability = editable;
  m.totalMs = Date.now() - t0;
  m.mcpCalls = calls.length;
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(m, null, 2));
  return m;
}

async function main() {
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'src/mcp/stdio.js')], cwd: ROOT, env: { ...process.env, CREATIVE_STUDIO_STORAGE: STORAGE, CREATIVE_STUDIO_DISABLE_SESSION_LOCK: '1', MCP_CLIENT_NAME: 'product-parity-acceptance' }, stderr: 'pipe' });
  transport.stderr?.on('data', b => fs.appendFileSync(path.join(OUT, 'mcp.log'), b));
  client = new Client({ name: 'product-parity-acceptance', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  let server = null, browser = null;
  try {
    server = await startServer();
    const browserPath = [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [path.join(p, 'Microsoft/Edge/Application/msedge.exe'), path.join(p, 'Google/Chrome/Application/chrome.exe')])].filter(Boolean).find(p => fs.existsSync(p));
    if (browserPath) browser = await require('puppeteer-core').launch({ executablePath: browserPath, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  } catch (err) { console.error('preview indisponível:', err.message); }
  const results = {};
  if (argv.includes('--refidelity')) {
    try {
      for (const c of CASES) {
        const file = path.join(OUT, c, 'result.json');
        const r = JSON.parse(fs.readFileSync(file, 'utf8'));
        const parts = r.export.file.split(/[\\/]/);
        const pid = r.projectId || parts[parts.lastIndexOf('exports') - 1];
        r.fidelity = await measureFidelity(browser, pid, r.timeline.duration, r.export.file, path.join(OUT, c));
        fs.writeFileSync(file, JSON.stringify(r, null, 2));
        console.log(c, JSON.stringify(r.fidelity));
      }
    } finally { try { await browser?.close(); } catch {} try { server?.kill(); } catch {} await client.close(); }
    return;
  }
  try {
    for (const c of CASES) {
      console.log(`\n=== ${c}`);
      try { results[c] = await runCase(c, browser); console.log(JSON.stringify(results[c], null, 2)); }
      catch (err) { results[c] = { error: err.message }; console.error(c, err); }
    }
  } finally {
    try { await browser?.close(); } catch {}
    try { server?.kill(); } catch {}
    await client.close();
  }
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ at: new Date().toISOString(), cases: results, calls }, null, 2));
}
main().catch(e => { console.error(e); process.exitCode = 1; });
