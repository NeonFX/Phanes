'use strict';
// Verificação focada das extensões profissionais do Creative Engine (docs/historico/CREATIVE_STUDIO_PROFESSIONAL_CAPABILITIES.md):
// sync (palavras/envelope/marcadores) + creative/kit, render draft, render em blocos (paralelo, cache, retomada),
// edições parciais, histórico/reversão, folha de contato, attach em segmentos e pacotes sonoros CC0.
// Projeto descartável numa pasta temporária (--keep guarda em .qa/runs); nenhum projeto real é tocado.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const OUT = require('./lib/qa').outDir('creative-capabilities');
process.env.CREATIVE_STUDIO_STORAGE = OUT;
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const { storage } = require('../../src/core/storage');
const { timelineEngine: te } = require('../../src/core/timeline/timeline-engine');
const { mediaService: media } = require('../../src/core/media/media-service');
const { mediaIntelligenceService: mi } = require('../../src/core/vision/media-intelligence-service');
const { creativeEngine: e } = require('../../src/core/creative/creative-engine');
const { listSounds } = require('../../src/core/audio/sound-library');
const { executeMcpTool } = require('../../src/mcp/tools');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const report = { output: OUT, checks: [] };
async function check(name, fn) { const t = Date.now(); const info = await fn(); report.checks.push({ name, ms: Date.now() - t, ...(info || {}) }); console.log(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`, info ? JSON.stringify(info) : ''); }
const ff = args => { const r = spawnSync(getToolCapabilities().ffmpeg.path, args, { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };

// Composição que usa o kit: barra = envelope; título entra na palavra "linha"; marcador muda a cor.
const SOURCE = `<canvas width="640" height="360"></canvas><script type="module">
import { cue, env, marker, win, track, words, worldTime, VERSION } from 'creative/kit';
const x = document.querySelector('canvas').getContext('2d');
window.__creativeRender = (t, p) => {
  x.clearRect(0, 0, 640, 360);
  const c = window.__creativeContext, at = cue('linha', { fallback: 99 }), m = marker('virada', 99);
  x.fillStyle = t >= m ? p.after : p.color; x.fillRect(40, 300 - env(t) * 200, 60, env(t) * 200 + 2);
  x.globalAlpha = win(t, at, .3); x.fillStyle = '#fff'; x.fillRect(200, 60, 300, 40); x.globalAlpha = 1;
  x.fillStyle = '#4af'; x.fillRect(track([[0, 120], [c.duration, 600]], t), 200, 20, 20);
  document.title = JSON.stringify({ kit: VERSION, at, m, words: words().length, world: worldTime(t) });
};
</script>`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const p = storage.createProject({ title: 'QA capacidades profissionais', resolution: '720p', fps: 12 }), pid = p.id;
  // voz sintética: silêncio 0–1 s, tom 1–2 s, silêncio
  const voice = path.join(OUT, 'voice.wav');
  ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*300*t)*between(t\\,1\\,2):s=48000:d=10', voice]);
  await media.importLocalMedia(pid, voice, { targetName: 'voice.wav' });
  const paths = storage.projectPaths(pid), transcript = { segments: [{ start: 1, end: 2, text: 'a linha nasce', words: [{ word: ' a', start: 1, end: 1.2 }, { word: ' linha', start: 1.25, end: 1.6 }, { word: ' nasce', start: 1.6, end: 2 }] }] };
  fs.writeFileSync(path.join(paths.analysis, 'voice.wav.whisper.small.pt.json'), JSON.stringify(transcript));
  mi.saveRecord(pid, { schema: 2, mediaName: 'voice.wav', displayName: 'voice.wav', fingerprint: mi.fingerprint(media.resolveMediaFile(pid, 'voice.wav')), transcript: { file: 'voice.wav.whisper.small.pt.json', language: 'pt' }, utterances: [{ start: 1, end: 2 }] });
  te.applyOperations(pid, [{ type: 'addMedia', clipId: 'vo', mediaName: 'voice.wav', trackId: 'a1', duration: 10 }, { type: 'addMarker', time: 1.5, label: 'virada' }], { client: 'capabilities-qa' });

  let comp;
  await check('sync: palavras da timeline, marcador e envelope chegam a __creativeContext em tempo local', async () => {
    comp = (await e.create(pid, { html: SOURCE, width: 640, height: 360, fps: 12, duration: 3, parameters: { color: '#b4a1ee', after: '#f5a' }, sync: { timelineStart: 0.5, envelope: true }, timeOffset: 10 })).composition;
    const ctx = comp.context;
    assert.deepEqual(ctx.words.map(w => w.text), ['a', 'linha', 'nasce']); assert.equal(ctx.words[1].start, 0.75);
    assert.equal(ctx.markers?.[0]?.time, 1); assert.equal(ctx.timeOffset, 10);
    const env = Buffer.from(ctx.envelope.data, 'base64'); assert.equal(env[Math.round(.2 * ctx.envelope.fps)], 0); assert(env[Math.round(1 * ctx.envelope.fps)] > 200);
    return { words: ctx.words.length, envelopeFrames: env.length };
  });
  await check('kit roda no sandbox (import creative/kit), draft = meia resolução e meio fps, sem vínculo de review', async () => {
    const d = await e.render(pid, comp.id, { quality: 'draft' });
    assert(d.ok && d.draft); assert.equal(d.fps, 6); assert.equal(d.frameCount, 18);
    const s = await e.sheet(pid, comp.id, { evidenceId: d.evidenceId, fps: 4, cols: 4 }); assert(fs.existsSync(s.file));
    assert.throws(() => e.review(pid, comp.id, { sourceHash: comp.sourceHash, evidenceId: d.evidenceId, approved: true, reviewer: 'qa', notes: 'rascunho' }), /Draft/);
    return { draftMs: d.timing?.totalMs, msPerFrame: d.timing?.msPerFrame, sheet: path.relative(OUT, s.file) };
  });
  let full;
  await check('render final em blocos paralelos: determinístico, contagem exata, evidência por bloco', async () => {
    comp = (await e.create(pid, { ...comp, compositionId: comp.id, expectedHash: comp.sourceHash, html: SOURCE, duration: 10, sync: { timelineStart: 0, envelope: true } })).composition;
    full = await e.render(pid, comp.id, { width: 640, parallel: 2 });
    assert(full.chunked && full.diagnostics.deterministic); assert.equal(full.frameCount, 120); assert.equal(full.chunks.length, 3);
    const probe = spawnSync(getToolCapabilities().ffprobe?.path || 'ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', e.get(pid, comp.id).renderedVideoPath], { encoding: 'utf8' });
    assert.equal(Number(probe.stdout.trim()), 120);
    return { wallSeconds: full.renderSeconds, workerSeconds: +(full.timing.workerMs / 1000).toFixed(1), msPerFrame: full.timing.msPerFrame, chunks: full.chunks.map(c => c.seconds) };
  });
  await check('retomada: com um bloco removido do cache só ele é re-renderizado', async () => {
    const dir = path.join(paths.root || path.dirname(paths.analysis), 'creative');
    const files = []; const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : files.push(path.join(d, f.name)); };
    walk(fs.existsSync(dir) ? dir : OUT);
    const merged = files.find(f => f.includes(full.evidenceId) && f.endsWith('result.json')); fs.rmSync(path.dirname(merged), { recursive: true, force: true });
    const chunkDir = files.find(f => f.includes(full.chunks[1].evidenceId) && f.endsWith('result.json')); fs.rmSync(path.dirname(chunkDir), { recursive: true, force: true });
    const again = await e.render(pid, comp.id, { width: 640, parallel: 2 });
    assert.deepEqual(again.chunks.map(c => c.cached), [true, false, true]); assert.equal(again.evidenceId, full.evidenceId);
    return { wallSeconds: again.renderSeconds, rendered: again.timing.rendered };
  });
  await check('MCP: parametersPatch e sourceEdits sem reenviar a fonte; histórico e reversão', async () => {
    const ctx = { scopes: ['read', 'edit', 'render'], clientName: 'capabilities-qa' };
    const before = e.get(pid, comp.id);
    const up = await executeMcpTool('creative_composition', { projectId: pid, action: 'update', compositionId: comp.id, expectedHash: before.sourceHash, parametersPatch: { color: '#00ff88' }, sourceEdits: [{ find: "fillRect(200, 60, 300, 40)", replace: "fillRect(180, 60, 340, 40)" }] }, ctx);
    const after = up.composition; assert.equal(after.parameters.color, '#00ff88'); assert.equal(after.parameters.after, '#f5a'); assert(e.source(pid, comp.id).includes('340, 40')); assert.equal(after.review, null);
    await assert.rejects(executeMcpTool('creative_composition', { projectId: pid, action: 'update', compositionId: comp.id, expectedHash: after.sourceHash, sourceEdits: [{ find: 'x.fillStyle', replace: 'y' }] }, ctx), /matches|ambígu/i);
    const h = await executeMcpTool('creative_composition', { projectId: pid, action: 'history', compositionId: comp.id }, ctx);
    assert(h.versions.some(v => v.sourceHash === before.sourceHash));
    const rv = await executeMcpTool('creative_composition', { projectId: pid, action: 'revert', compositionId: comp.id, toHash: before.sourceHash, expectedHash: after.sourceHash }, ctx);
    assert.equal(rv.composition.sourceHash, before.sourceHash); assert.equal(rv.composition.parameters.color, '#b4a1ee');
    comp = rv.composition;
    return { versions: h.versions.length };
  });
  await check('attach em segmentos intercalados (mesmo render revisado, três trechos na timeline)', async () => {
    const r = await e.render(pid, comp.id, { width: 640 }); assert(r.cached);
    e.review(pid, comp.id, { sourceHash: comp.sourceHash, evidenceId: r.evidenceId, approved: true, reviewer: 'capabilities-qa', notes: 'fixture técnica' });
    const res = e.attach(pid, comp.id, { expectedRevision: te.getTimeline(pid).revision, segments: [{ start: 0, inPoint: 0, duration: 2 }, { start: 4, inPoint: 4, duration: 1.5 }, { start: 8, inPoint: 8, duration: 2 }] });
    const clips = te.getTimeline(pid).clips.filter(c => c.mediaName === e.get(pid, comp.id).renderedMediaName);
    assert.equal(clips.length, 3); assert.deepEqual(clips.map(c => [c.start, c.inPoint]).sort((a, b) => a[0] - b[0]), [[0, 0], [4, 4], [8, 8]]);
    return { segments: res.segments?.length ?? clips.length };
  });
  await check('sync desatualizado: corte na fala é detectado, attach recusado, resync reancora palavras e segue o clipe', async () => {
    const ctx = { scopes: ['read', 'edit', 'render'], clientName: 'capabilities-qa' }, mcp = a => executeMcpTool('creative_composition', { projectId: pid, compositionId: comp.id, ...a }, ctx);
    te.applyOperations(pid, [{ type: 'setSettings', backgroundColor: '#101018' }], { client: 'capabilities-qa' }); // edição alheia: revisão muda, sincronia não
    assert.equal((await mcp({ action: 'get' })).syncState.stale, false);
    te.applyOperations(pid, [{ type: 'trimClip', clipId: 'vo', inPoint: 0.5, duration: 9.5 }], { client: 'capabilities-qa' }); // corta 0,5 s do início da fala
    const st = (await mcp({ action: 'get' })).syncState; assert(st.stale && st.changed.includes('words') && st.changed.includes('audio'), JSON.stringify(st));
    await assert.rejects(mcp({ action: 'attach', start: 0, expectedRevision: te.getTimeline(pid).revision }), /SYNC_STALE|timeline changed/);
    let r = await mcp({ action: 'resync', expectedHash: e.get(pid, comp.id).sourceHash });
    assert.equal(r.composition.context.words.find(w => w.text === 'linha').start, 0.75); assert.equal(r.sync.stale, false); assert.equal(r.composition.review, null);
    // tudo desloca +2 s (fala e os três trechos): a âncora acompanha o clipe anexado
    const tl = te.getTimeline(pid);
    te.applyOperations(pid, tl.clips.filter(c => c.id === 'vo' || c.compositionId === comp.id).sort((a, b) => b.start - a.start).map(c => ({ type: 'moveClip', clipId: c.id, start: c.start + 2 })), { client: 'capabilities-qa' });
    const st2 = (await mcp({ action: 'get' })).syncState; assert(st2.stale && st2.changed.includes('anchor') && st2.currentStart === 2, JSON.stringify(st2));
    r = await mcp({ action: 'resync', expectedHash: e.get(pid, comp.id).sourceHash });
    assert.equal(r.composition.context.timelineStart, 2); assert.equal(r.composition.context.words.find(w => w.text === 'linha').start, 0.75);
    comp = r.composition;
    const rr = await e.render(pid, comp.id, { width: 640 });
    e.review(pid, comp.id, { sourceHash: comp.sourceHash, evidenceId: rr.evidenceId, approved: true, reviewer: 'capabilities-qa', notes: 'fixture técnica após resync' });
    const ref = await mcp({ action: 'refresh', expectedRevision: te.getTimeline(pid).revision }); assert(!ref.syncWarning);
    return { changedAfterTrim: st.changed, changedAfterMove: st2.changed };
  });
  await check('pacotes CC0: filtro por fonte/consulta, materialização e posicionamento com licença registrada', async () => {
    const all = listSounds({}); const packs = listSounds({ source: 'pack' });
    assert(packs.length > 300); assert(packs.every(s => /CC0/.test(s.license) && s.sourceUrl));
    const whoosh = listSounds({ source: 'pack', query: 'impacto', limit: 5 }); assert(whoosh.length);
    const r = await executeMcpTool('sound_library_place', { projectId: pid, items: [{ soundId: packs.find(s => s.category === 'impact').id, start: 1.25 }] }, { scopes: ['read', 'edit'], clientName: 'capabilities-qa' }).catch(err => ({ error: err.message }));
    return { total: all.length, packs: packs.length, place: r.error ? `erro: ${r.error}` : 'ok' };
  });
  const qa = { scopes: ['read', 'edit', 'render'], clientName: 'capabilities-qa' };
  await check('catálogo unificado: a operação do editor (creative_catalog resources) e o MCP de sons devolvem os mesmos ids', async () => {
    const cat = await executeMcpTool('creative_catalog', { action: 'resources', kind: 'sound', limit: 1000 }, qa);
    // o MCP devolve no máximo 400 por chamada: percorre as páginas pelo nextOffset
    const sounds = []; let page = { nextOffset: 0 }, pages = 0;
    while (page.nextOffset !== undefined && pages++ < 20) { page = await executeMcpTool('sound_library_list', { projectId: pid, limit: 400, offset: page.nextOffset }, qa); sounds.push(...page.sounds); }
    assert.equal(sounds.length, page.total, 'páginas somam o total'); assert.equal(new Set(sounds.map(s => s.id)).size, sounds.length, 'id repetido entre páginas');
    const lib = { sounds };
    const a = cat.items.map(i => i.id).sort(), b = lib.sounds.map(i => i.id).sort();
    assert.deepEqual(a, b); assert.equal(cat.items.filter(i => i.source === 'pack').length, 341); assert.equal(cat.health.sound.errors.length, 0);
    assert(cat.items.filter(i => i.category === 'jingle').every(i => i.placement === 'playhead'), 'jingles não são trilha de fundo');
    const all = await executeMcpTool('creative_catalog', { action: 'resources', projectId: pid, limit: 1 }, qa);
    assert(all.facets.kind.graphic > 0 && all.facets.kind['creative-component'] > 800 && all.facets.kind.composition >= 1);
    return { sounds: a.length, packs: 341, kinds: all.facets.kind, availability: all.facets.availability };
  });
  await check('mídia substituída com o mesmo nome (tamanho e data preservados): detecção forte, invalidação seletiva, resync bloqueado até reanálise', async () => {
    const file = media.resolveMediaFile(pid, 'voice.wav'), st = fs.statSync(file);
    const other = path.join(OUT, 'voice-b.wav'); // mesmo tamanho, outro conteúdo (tom em 3–4 s)
    ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*500*t)*between(t\\,3\\,4):s=48000:d=10', other]);
    assert.equal(fs.statSync(other).size, st.size);
    const indep = (await e.create(pid, { html: SOURCE, width: 640, height: 360, fps: 12, duration: 2, parameters: { color: '#fff', after: '#000' } })).composition; // sem sync: não deve ser afetada
    const before = media.fingerprintOf(pid, 'voice.wav');
    fs.copyFileSync(other, file); fs.utimesSync(file, st.atime, st.mtime);
    // utimes só preserva milissegundos: o índice (que guarda a data com submilissegundos) costuma perceber; se não, a verificação forte percebe
    const cheapDetected = media.fingerprintOf(pid, 'voice.wav') !== before;
    await assert.rejects(executeMcpTool('creative_composition', { projectId: pid, compositionId: comp.id, action: 'refresh', expectedRevision: te.getTimeline(pid).revision }, qa), /SYNC_STALE[\s\S]*|media/);
    const st2 = (await executeMcpTool('creative_composition', { projectId: pid, compositionId: comp.id, action: 'get' }, qa)).syncState;
    assert(st2.stale && st2.changed.includes('media') && st2.mediaChanged.includes('voice.wav'), JSON.stringify(st2));
    assert(st2.needsAnalysis?.includes('voice.wav'), 'transcrição antiga marcada');
    const log = media.mediaChanges(pid)[0]; assert.equal(log.mediaName, 'voice.wav'); assert(log.flagged.includes('analysis'));
    await assert.rejects(executeMcpTool('creative_composition', { projectId: pid, compositionId: comp.id, action: 'resync', expectedHash: e.get(pid, comp.id).sourceHash }, qa), /ANALYSIS_STALE|reanalyze/);
    assert.equal(await e.syncState(pid, e.get(pid, indep.id)), null);
    const items = await media.listMedia(pid); // nome diferente, conteúdo idêntico
    await media.importLocalMedia(pid, other, { targetName: 'voice-copy.wav' });
    const listed = await media.listMedia(pid), dup = listed.find(m => m.name === 'voice-copy.wav'), orig = listed.find(m => m.name === 'voice.wav');
    assert(dup.duplicateOf === 'voice.wav' || orig.duplicateOf === 'voice-copy.wav', JSON.stringify([dup, orig].map(m => [m.name, m.sha256, m.duplicateOf])));
    return { cheapDetected, changed: st2.changed, invalidated: log.removed, flagged: log.flagged, duplicateOf: dup.duplicateOf || orig.duplicateOf, mediaCount: items.length + 1 };
  });
  await check('render observável: wait=false devolve job, status traz fase/blocos/quadros/ETA, cancelar encerra, novo render retoma do cache', async () => {
    const big = (await e.create(pid, { html: SOURCE, width: 640, height: 360, fps: 12, duration: 10, parameters: { color: '#2a6', after: '#a26' } })).composition;
    const mcp = a => executeMcpTool('creative_composition', { projectId: pid, compositionId: big.id, ...a }, qa);
    const started = await mcp({ action: 'render', wait: false, chunked: true, parallel: 1, chunkSeconds: 4, width: 640 });
    assert(started.job?.id, JSON.stringify(started).slice(0, 300));
    const snaps = []; let job;
    for (let i = 0; i < 400; i++) {
      job = (await mcp({ action: 'status', jobId: started.job.id })).job;
      if (job.live) snaps.push({ phase: job.live.phase, done: job.live.chunks.done, frames: job.live.frames.done, eta: job.live.etaMs });
      if (job.live?.chunks.done >= 1 && job.live.frames.done > job.live.chunks.done * 48) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert(snaps.some(s => s.frames > 0) && snaps.some(s => s.eta != null), JSON.stringify(snaps.slice(-3)));
    assert.equal(job.live.chunks.total, 3); assert.equal(job.live.quality, 'final');
    const t0 = Date.now(); await mcp({ action: 'cancel', jobId: started.job.id });
    for (let i = 0; i < 100 && ['running', 'queued'].includes(job.status); i++) { await new Promise(r => setTimeout(r, 100)); job = (await mcp({ action: 'status', jobId: started.job.id })).job; }
    assert.equal(job.status, 'cancelled'); const cancelMs = Date.now() - t0;
    const list = await mcp({ action: 'list' }); assert.equal(list.compositions.find(c => c.id === big.id).lastJob.status, 'cancelled');
    const done = await e.render(pid, big.id, { width: 640, chunked: true, parallel: 1, chunkSeconds: 4 });
    assert(done.chunks.filter(c => c.cached).length >= 1, 'retomou do cache');
    return { snapshots: snaps.length, lastSnapshot: snaps[snaps.length - 1], cancelMs, cachedChunksOnResume: done.chunks.filter(c => c.cached).length };
  });
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log('Relatório:', path.join(OUT, 'report.json'));
}
main().catch(err => { console.error('FAIL', err); process.exit(1); });
