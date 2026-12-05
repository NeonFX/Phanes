'use strict';
// Verificação focada de "Creative Excellence" (docs/historico/PHANES_CREATIVE_EXCELLENCE.md):
//  - corte por fala não atravessa fala sem transcrição; documento lista "untranscribed"; candidato que a
//    engoliria vira "manter"; o packet acusa UNTRANSCRIBED_SPEECH em vez de pausa;
//  - contrato de intenção derivado + fidelidade; item duro do agente só com palavras do usuário; entrega
//    final bloqueada quando viola restrição dura; alvo de duração chega ao projeto; audit respeita a postura;
//  - refino em linguagem natural: localização, intenção, "não mexa" protege, pedido local trava o agente
//    fora do trecho (ripple depois permitido), rejeitar volta exatamente ao antes;
//  - benchmark humano às cegas só pela interface, com mapeamento A/B revelado no relatório.
// Testa CONTRATOS sobre material sintético; qualidade criativa exige agente real sobre material real.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const OUT = path.join(root, '.qa/excellence', `verify-${Date.now()}`);
process.env.CREATIVE_STUDIO_STORAGE = OUT;
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const { storage } = require('../../src/core/storage');
const { timelineEngine: te } = require('../../src/core/timeline/timeline-engine');
const { mediaService: media } = require('../../src/core/media/media-service');
const { mediaIntelligenceService: mi } = require('../../src/core/vision/media-intelligence-service');
const { executeMcpTool } = require('../../src/mcp/tools');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const AGENT = { clientName: 'qa-agent', transport: 'stdio', scopes: ['read', 'edit', 'render'] };
const USER = { clientName: 'desktop-user', transport: 'web', scopes: ['read', 'edit', 'render'] };
const only = process.argv.slice(2);
const report = { output: OUT, checks: [] };
async function check(name, fn) { if (only.length && !only.some(o => name.includes(o))) return; const t = Date.now(); const info = await fn(); report.checks.push({ name, ms: Date.now() - t, ...(info || {}) }); console.log(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`, info ? JSON.stringify(info).slice(0, 400) : ''); }
const ff = args => { const r = spawnSync(getToolCapabilities().ffmpeg.path, args, { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
const call = (tool, args, ctx = AGENT) => executeMcpTool(tool, args, ctx);
const rejects = async (p, code) => { try { await p; } catch (err) { assert.equal(err.code, code, `${err.code}: ${err.message}`); return err; } assert.fail(`esperava ${code}`); };

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const pid = storage.createProject({ title: 'QA Excellence', resolution: '720p', fps: 12 }).id;
  // voz: palavras 0,3–5,0 s; silêncio 5–6; FALA SEM TRANSCRIÇÃO 6–9 (a "retomada"); silêncio 9–10; palavras 10,1–13,6
  const src = path.join(OUT, 'voz.mp4');
  ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=12:duration=14', '-f', 'lavfi', '-i', "aevalsrc='if(between(t,5,6)+between(t,9,10),0,0.4*sin(2*PI*220*t))':s=48000:d=14", '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  await media.importLocalMedia(pid, src, { targetName: 'voz.mp4' });
  const paths = storage.projectPaths(pid);
  const mk = (text, t0, step) => text.split(' ').map((w, i) => ({ word: ` ${w}`, start: +(t0 + i * step).toFixed(3), end: +(t0 + i * step + step - 0.06).toFixed(3) }));
  const ws = [...mk('eu dirijo o último ônibus da cidade.', 0.3, 0.55), ...mk('ninguém me vê trabalhar.', 10.1, 0.6), ...mk('tudo está no lugar.', 12.5, 0.27)];
  fs.writeFileSync(path.join(paths.analysis, 'voz.mp4.whisper.small.pt.json'), JSON.stringify({ segments: [{ start: ws[0].start, end: ws[ws.length - 1].end, text: ws.map(w => w.word).join(''), words: ws }] }));
  mi.saveRecord(pid, { schema: 2, mediaName: 'voz.mp4', displayName: 'voz.mp4', fingerprint: mi.fingerprint(media.resolveMediaFile(pid, 'voz.mp4')), transcript: { file: 'voz.mp4.whisper.small.pt.json', language: 'pt' }, utterances: [{ start: 0.3, end: 4.1 }, { start: 10.1, end: 13.6 }], audio: { silences: [{ start: 5, end: 6 }, { start: 9, end: 10 }, { start: 13.65, end: 14 }] }, steps: { audio: { status: 'done' } } });
  te.applyOperations(pid, [{ type: 'addMedia', clipId: 'base', mediaName: 'voz.mp4', trackId: 'v1', start: 0, duration: 14, inPoint: 0 }], { client: 'qa-setup' });

  await check('fala sem transcrição: documento acusa, candidato vira "manter", corte não atravessa', async () => {
    const doc = await call('speech_edit', { projectId: pid, action: 'document' });
    const u = doc.untranscribed || [];
    assert.equal(u.length, 1, JSON.stringify(doc.pauses));
    assert(u[0].start < 5.2 && u[0].end > 9.9 && u[0].soundShare > 0.4, JSON.stringify(u[0]));
    // pedido termina dentro do silêncio 5–6: antes, o ajuste ia até 10,04 (próxima palavra) e engolia 6–9
    const dry = await call('speech_edit', { projectId: pid, action: 'cut', ranges: [{ start: 3.6, end: 5.5 }], snapToSilence: true, dryRun: true });
    const cut = dry.cuts[0];
    assert(cut.end <= 5.95, `corte terminou em ${cut.end}: o ajuste ao silêncio precisa de folga antes da voz medida (6,0 s)`);
    assert(cut.start >= 3.5, `corte começou em ${cut.start}`);
    // remove-pauses não toca a lacuna com voz
    const rp = await call('speech_edit', { projectId: pid, action: 'remove-pauses', minPauseSeconds: 0.8, keepBreath: 0.3, dryRun: true });
    assert(!(rp.cuts || []).some(c => c.start < 9 && c.end > 6), JSON.stringify(rp.cuts));
    return { untranscribed: [u[0].start, u[0].end, u[0].soundShare], cut: [cut.start, cut.end], pauseCuts: (rp.cuts || []).length };
  });

  await check('packet: lacuna com voz medida = UNTRANSCRIBED_SPEECH (não LONG_SPEECH_GAP)', async () => {
    const pk = await call('creative_review', { projectId: pid, action: 'packet', start: 3, end: 12, clientCan: { video: false, audio: false }, includeAudio: false, movementSheet: false, imageLimit: 1 });
    const codes = pk.flags.map(f => f.code);
    assert(codes.includes('UNTRANSCRIBED_SPEECH'), codes.join(','));
    assert(!codes.includes('LONG_SPEECH_GAP'), codes.join(','));
    return { flags: codes };
  });

  let runId;
  await check('contrato: derivado das fontes, alvo de duração no projeto, item duro exige palavras do usuário', async () => {
    const r = await call('creative_production', { projectId: pid, action: 'start', goal: { instruction: 'Faz um curta de 14 segundos, sem efeitos sonoros, que dê vontade de ver até o fim', durationTarget: 14, format: '16:9' }, autonomy: 'first-cut' });
    runId = r.run.id;
    assert.equal(storage.getProject(pid).targetDurationSeconds, 14);
    await call('creative_production', { projectId: pid, action: 'plan', level: 'video', video: { objective: 'apresentar o motorista', narrative: 'apresentação → trabalho invisível → frase final', globalRhythm: 'lento: planos de 3–6 s', soundIdentity: 'voz na frente, sem efeitos' } });
    const c = await call('creative_production', { projectId: pid, action: 'contract' });
    const kinds = c.contract.criteria.map(k => k.kind);
    assert(kinds.includes('duration') && kinds.includes('shot-length') && kinds.includes('sound') && kinds.includes('format'), kinds.join(','));
    assert.equal(c.contract.sound.sfx, 'none');
    assert(c.contract.open.some(o => /interpretação/.test(o.source)) && c.contract.open[0].source === 'pedido do usuário');
    await rejects(call('creative_production', { projectId: pid, action: 'contract', criteria: [{ id: 'cor', kind: 'text', label: 'tudo em preto e branco', hard: true, quote: 'preto e branco' }] }), 'HARD_NEEDS_USER_WORDS');
    const ok = await call('creative_production', { projectId: pid, action: 'contract', criteria: [{ id: 'sem-sfx', kind: 'sound', label: 'Sem efeitos sonoros', sfx: 'none', hard: true, quote: 'sem efeitos sonoros' }] });
    assert(ok.contract.hard.some(x => x.id === 'sem-sfx'));
    const f = ok.fidelity.checks;
    assert.equal(f.find(x => x.id === 'duration').status, 'pass');
    assert.equal(f.find(x => x.id === 'shot-length').status, 'fail', 'um plano de 14 s fora de 3–6 s');
    return { criteria: kinds, verdict: ok.fidelity.verdict };
  });

  await check('fidelidade: restrição dura violada bloqueia a entrega final; audit segue a postura do contrato', async () => {
    const a0 = await call('sound_design', { projectId: pid, action: 'audit' });
    const noSfx = a0.issues.find(i => i.code === 'NO_SFX');
    assert(!noSfx || noSfx.severity === 'info', JSON.stringify(noSfx));
    te.applyOperations(pid, [{ type: 'addClip', clipId: 'fx1', trackId: 'a3', mediaName: 'voz.mp4', start: 1, inPoint: 1, duration: 0.5 }], { client: 'qa-setup' });
    const a1 = await call('sound_design', { projectId: pid, action: 'audit' });
    assert(a1.issues.some(i => i.code === 'CONTRACT_SFX_PRESENT'));
    const fid = await call('creative_production', { projectId: pid, action: 'fidelity' });
    assert.equal(fid.fidelity.verdict, 'fail'); assert(fid.fidelity.hardFailures.includes('sem-sfx'));
    await rejects(call('creative_production', { projectId: pid, action: 'deliver', notes: 'primeiro corte' }), 'BRIEF_FIDELITY_FAILED');
    te.applyOperations(pid, [{ type: 'deleteClip', clipId: 'fx1' }], { client: 'qa-setup' });
    const fid2 = await call('creative_production', { projectId: pid, action: 'fidelity' });
    assert.equal(fid2.fidelity.hardFailures.length, 0);
    return { blocked: true, after: fid2.fidelity.verdict };
  });

  await check('refino: localização e intenção pelas palavras', async () => {
    const { locate, intentOf } = require('../../src/core/direction/refinement');
    assert.deepEqual(intentOf('essa parte está lenta').includes('pace-faster'), true);
    assert(intentOf('não mexa no final').includes('preserve'));
    assert(intentOf('a música no começo está alta demais').includes('audio'));
    assert.equal(locate(pid, 'o final está arrastado').method, 'position-end');
    assert.equal(locate(pid, 'o começo está lento').method, 'position-start');
    const q = locate(pid, 'a parte "ninguém me vê trabalhar" ficou fraca');
    assert.equal(q.method, 'quote'); assert(q.start >= 10 && q.end <= 12.6, JSON.stringify(q));
    assert.equal(locate(pid, 'de 2 a 4 s está escuro').method, 'time-range');
    assert.equal(locate(pid, 'deixa aqui mais rápido', { playhead: 7 }).method, 'playhead');
    assert.equal(locate(pid, 'melhora isso'), null);
    return { quote: [q.start, q.end] };
  });

  await check('refino: "não mexa" protege; pedido local trava o agente fora do trecho; ripple depois permitido; desfazer volta exato', async () => {
    te.applyOperations(pid, [{ type: 'splitClip', clipId: 'base', at: 4, newClipId: 'meio' }, { type: 'splitClip', clipId: 'meio', at: 9, newClipId: 'fim' }], { client: 'desktop-user' });
    await rejects(call('creative_production', { projectId: pid, action: 'refine', instruction: 'essa parte está lenta' }), 'USER_INSTRUCTION_REQUIRED');
    const keep = await call('creative_production', { projectId: pid, action: 'refine', instruction: 'não mexa nisso, está ótimo', selection: { start: 9, end: 14 } }, USER);
    assert.equal(keep.request.preserve, true); assert(keep.request.protectedRangeId);
    const req = await call('creative_production', { projectId: pid, action: 'refine', instruction: 'esse trecho está lento, deixa mais rápido', selection: { start: 4, end: 9 }, observeBaseline: false }, USER);
    assert.equal(req.scope, 'local'); assert(req.intents.includes('pace-faster'));
    const before = te.getTimeline(pid);
    // fora do trecho (clipe inteiro antes): recusado
    await rejects(call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'splitClip', clipId: 'base', at: 2, newClipId: 'base2' }] }), 'OUT_OF_REQUEST_SCOPE');
    // dentro do trecho, com ripple: o que vem depois só desloca → permitido? o fim está protegido pelo usuário e desloca inteiro
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'splitClip', clipId: 'meio', at: 6, newClipId: 'meio2' }, { type: 'rippleDelete', clipId: 'meio2' }] });
    const mid = te.getTimeline(pid);
    assert(mid.duration < before.duration - 2.9, `duração ${mid.duration}`);
    const fim = mid.clips.find(c => c.id === 'fim'); assert(Math.abs(fim.start - 6) < 0.01, `fim em ${fim.start}`);
    await call('creative_direction', { projectId: pid, action: 'request-update', requestId: req.request.id, status: 'proposed', message: 'tirei 3 s do meio' });
    await rejects(call('creative_production', { projectId: pid, action: 'refine', requestId: req.request.id, status: 'accepted' }), 'USER_DECISION_REQUIRED');
    const rej = await call('creative_production', { projectId: pid, action: 'refine', requestId: req.request.id, status: 'rejected' }, USER);
    assert.equal(rej.restored?.rollbackTo, req.request.revision, JSON.stringify(rej.restored));
    const back = te.getTimeline(pid);
    assert(Math.abs(back.duration - before.duration) < 0.01);
    assert.deepEqual(back.clips.map(c => [c.id, c.start, c.duration]).sort(), before.clips.map(c => [c.id, c.start, c.duration]).sort());
    // pedido resolvido: a trava some
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'splitClip', clipId: 'base', at: 2, newClipId: 'base2' }] });
    const list = await call('creative_production', { projectId: pid, action: 'refinements' });
    assert(list.requests.length >= 2);
    return { scopeLocked: true, rolledBackTo: rej.restored.rollbackTo };
  });

  await check('benchmark às cegas: só pela interface; A/B sorteado; relatório revela por versão', async () => {
    await call('creative_production', { projectId: pid, action: 'sample', kind: 'first-cut', group: 'c', mediaName: 'voz.mp4', start: 0, end: 3 });
    await call('creative_production', { projectId: pid, action: 'sample', kind: 'revised', group: 'c', mediaName: 'voz.mp4', start: 3, end: 6 });
    await rejects(call('creative_production', { projectId: pid, action: 'blind-pair', group: 'c' }), 'HUMAN_ONLY');
    const p = (await call('creative_production', { projectId: pid, action: 'blind-pair', group: 'c' }, USER)).pair;
    assert(p.A && p.B && p.A !== p.B && !('kinds' in p));
    const R = n => ({ 'brief-fidelity': n, narrative: n, 'visual-quality': n, motion: n, audio: n, originality: n, overall: n });
    await rejects(call('creative_production', { projectId: pid, action: 'human-review', pairId: p.id, versions: { A: R(3), B: R(4) }, preferred: 'B' }), 'HUMAN_ONLY');
    await call('creative_production', { projectId: pid, action: 'human-review', pairId: p.id, versions: { A: R(3), B: R(4) }, preferred: 'B', mainProblem: 'meio lento', mainQuality: 'frase final', segmentToFix: { start: 4, end: 9 }, wouldPublish: 'with-changes', manualWork: 'apertar o meio', reviewer: 'QA sintético' }, USER);
    const rep = await call('creative_production', { projectId: pid, action: 'report' });
    const b = rep.benchmark; assert.equal(b.blindReviews, 1);
    const run = require('../../src/core/production/autonomous-production').autonomousProduction.get(pid);
    const kindB = run.blindPairs.find(x => x.id === p.id).kinds.B;
    assert.equal(b.preferred[kindB], 1); assert.equal(b.meanRatings[kindB].overall, 4);
    return { preferredKind: kindB };
  });

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\nOK ${report.checks.length} verificações · ${OUT}`);
}

main().catch(err => { console.error('FAIL', err); process.exit(1); });
