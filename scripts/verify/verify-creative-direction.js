'use strict';
// Verificação focada da direção criativa autônoma (docs/sistemas/CREATIVE_DIRECTION.md):
// trechos protegidos (agente x usuário, ripple, undo), plano editorial aberto, pedidos do usuário,
// versões de trecho (take-save/restore/compare), observação temporal, mundos persistentes com
// invalidação seletiva por plano e workflow aceitando composição autoral.
// Projeto descartável numa pasta temporária (--keep guarda em .qa/runs); nenhum projeto real é tocado.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const OUT = require('./lib/qa').outDir('creative-direction');
process.env.CREATIVE_STUDIO_STORAGE = OUT;
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const { storage } = require('../../src/core/storage');
const { timelineEngine: te } = require('../../src/core/timeline/timeline-engine');
const { mediaService: media } = require('../../src/core/media/media-service');
const { mediaIntelligenceService: mi } = require('../../src/core/vision/media-intelligence-service');
const { creativeEngine: e } = require('../../src/core/creative/creative-engine');
const { executeMcpTool } = require('../../src/mcp/tools');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const report = { output: OUT, checks: [] };
const AGENT = { clientName: 'qa-agent', transport: 'stdio', scopes: ['read', 'edit', 'render'] };
const USER = { clientName: 'desktop-user', transport: 'web', scopes: ['read', 'edit', 'render'] };
const only = process.argv.slice(2);
async function check(name, fn) { if (only.length && !only.some(o => name.includes(o))) return; const t = Date.now(); const info = await fn(); report.checks.push({ name, ms: Date.now() - t, ...(info || {}) }); console.log(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`, info ? JSON.stringify(info).slice(0, 400) : ''); }
const ff = args => { const r = spawnSync(getToolCapabilities().ffmpeg.path, args, { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
const call = (tool, args, ctx = AGENT) => executeMcpTool(tool, args, ctx);
const rejects = async (p, code) => { try { await p; } catch (err) { assert.equal(err.code, code, err.message); return err; } assert.fail(`esperava ${code}`); };

const WORLD = `<canvas width="320" height="180"></canvas><script type="module">
import { world, shot, stateAt, roleOf, worldTime, win } from 'creative/kit';
const x = document.querySelector('canvas').getContext('2d');
window.__creativeRender = (t, p) => {
  const wt = worldTime(t), s = stateAt(world().state.bar, wt), r = roleOf('dot', wt);
  x.fillStyle = p.bg; x.fillRect(0, 0, 320, 180);
  x.fillStyle = p.ink; x.fillRect(20, 150 - s.h, 60, s.h);           // objeto persistente: barra que evolui
  x.beginPath(); x.arc(40 + wt * 30, 60, 10 + win(t, 0, .5) * 6, 0, 7); x.fill(); // ponto atravessa os planos
  document.title = JSON.stringify({ shot: shot().id, wt, role: r && r.meaning, h: s.h });
};
</script>`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const p = storage.createProject({ title: 'QA direção criativa', resolution: '720p', fps: 12 }), pid = p.id;
  const src = path.join(OUT, 'talk.mp4');
  // vídeo com fala sintética (tons como "palavras") e movimento: base para corte, observação e takes
  ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=12:duration=12', '-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*220*t)*(between(t\\,0.5\\,2.5)+between(t\\,3\\,5)+between(t\\,6\\,9)):s=48000:d=12', '-shortest', '-vf', 'hue=h=t*45', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  await media.importLocalMedia(pid, src, { targetName: 'talk.mp4' });
  const paths = storage.projectPaths(pid);
  const W = (word, start, end) => ({ word: ` ${word}`, start, end });
  const transcript = { segments: [
    { start: .5, end: 2.5, text: 'toda gravação começa assim', words: [W('toda', .5, .9), W('gravação', .95, 1.6), W('começa', 1.7, 2.1), W('assim', 2.15, 2.5)] },
    { start: 3, end: 5, text: 'uma linha contínua', words: [W('uma', 3, 3.3), W('linha', 3.4, 4), W('contínua', 4.1, 5)] },
    { start: 6, end: 9, text: 'depois vem o corte', words: [W('depois', 6, 6.6), W('vem', 6.7, 7.1), W('o', 7.2, 7.4), W('corte', 7.6, 9)] }] };
  fs.writeFileSync(path.join(paths.analysis, 'talk.mp4.whisper.small.pt.json'), JSON.stringify(transcript));
  mi.saveRecord(pid, { schema: 2, mediaName: 'talk.mp4', displayName: 'talk.mp4', fingerprint: mi.fingerprint(media.resolveMediaFile(pid, 'talk.mp4')), transcript: { file: 'talk.mp4.whisper.small.pt.json', language: 'pt' }, utterances: [{ start: .5, end: 2.5 }, { start: 3, end: 5 }, { start: 6, end: 9 }], steps: { audio: { status: 'done' } } });
  // três trechos (corte "jump" entre eles), como num talking head
  te.applyOperations(pid, [
    { type: 'addMedia', clipId: 'c1', mediaName: 'talk.mp4', trackId: 'v1', start: 0, duration: 2.6, inPoint: .4 },
    { type: 'addMedia', clipId: 'c2', mediaName: 'talk.mp4', trackId: 'v1', start: 2.6, duration: 2.2, inPoint: 2.9 },
    { type: 'addMedia', clipId: 'c3', mediaName: 'talk.mp4', trackId: 'v1', start: 4.8, duration: 3.2, inPoint: 5.9 }
  ], { client: 'qa-setup' });

  await check('contexto: fala editada em frases com tempos de timeline, mídias e trechos', async () => {
    const c = await call('creative_direction', { projectId: pid, action: 'context' });
    assert(c.speech.sentences.length >= 2, JSON.stringify(c.speech));
    assert(c.media.some(m => m.name === 'talk.mp4'));
    assert.equal(c.clipCount, 3);
    return { sentences: c.speech.sentences.map(s => `${s.start}-${s.end} ${s.text}`) };
  });

  await check('plano: brief + beats com vocabulário livre ancorados em citações; aprovado exige motivo; análise estrutural', async () => {
    await call('creative_direction', { projectId: pid, action: 'plan-brief', brief: { about: 'como uma gravação vira edição', message: 'a fala já contém a estrutura', visualLanguage: { direction: 'documental, sóbrio', motion: 'lento, sem efeitos decorativos' } } });
    const r = await call('creative_direction', { projectId: pid, action: 'beat', beats: [
      { id: 'b1', startQuote: 'toda gravação', endQuote: 'assim', intent: 'abrir com a premissa', treatment: { kind: 'stay on presenter', description: 'sem nada adicionado' }, reviewCriteria: ['rosto visível', 'sem cortes no meio da frase'] },
      { id: 'b2', startQuote: 'uma linha', endQuote: 'contínua', intent: 'materializar a ideia de linha', treatment: { kind: 'authored world shot' }, persists: ['dot'] }
    ] });
    assert.equal(r.changed.length, 2);
    const plan = await call('creative_direction', { projectId: pid, action: 'plan' });
    const b1 = plan.beats.find(b => b.id === 'b1');
    assert(Math.abs(b1.start - .1) < .02 && Math.abs(b1.end - 2.1) < .02, JSON.stringify(b1));
    await call('creative_direction', { projectId: pid, action: 'observe', beatId: 'b1', text: 'Plano estável; fala sustenta o trecho.', status: 'approved' });
    await rejects(call('creative_direction', { projectId: pid, action: 'beat', beat: { id: 'b1', intent: 'outra' } }), 'APPROVED_BEAT');
    await call('creative_direction', { projectId: pid, action: 'beat', beat: { id: 'b1', intent: 'abrir com a premissa (revisado)' }, reason: 'teste de revisão com motivo' });
    await call('creative_direction', { projectId: pid, action: 'need-asset', description: 'captura real do timeline com o corte aplicado', why: 'a fala menciona o corte; não inventar a interface', beatId: 'b2', kind: 'screen' });
    const a = await call('creative_direction', { projectId: pid, action: 'analyze' });
    assert(a.flags.some(f => f.code === 'ASSET_NEEDED'));
    assert(a.secondsByTreatment['stay on presenter'] > 1.9);
    return { coverage: a.coverage, flags: a.flags.map(f => f.code) };
  });

  await check('proteção: usuário protege; agente não altera, não remove proteção e não desfaz; ripple uniforme é aceito; usuário edita livremente', async () => {
    const req = await call('creative_direction', { projectId: pid, action: 'request-create', start: 2.6, end: 4.8, instruction: 'Mantenha esse trecho exatamente como está', preserve: true }, USER);
    assert.equal(req.request.status, 'accepted');
    let tl = te.getTimeline(pid);
    assert.equal(tl.protectedRanges.length, 1);
    await rejects(call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setTransform', clipId: 'c2', transform: { scale: 1.2 } }] }), 'PROTECTED_RANGE');
    await rejects(call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'addText', text: 'título', start: 3, duration: 1 }] }), 'PROTECTED_RANGE');
    const un = await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'unprotectRange', rangeId: tl.protectedRanges[0].id }] }).then(() => null, err => err);
    assert(un && /Somente o usuário/.test(un.message), 'agente removeu proteção');
    // operação fora do trecho passa
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setTransform', clipId: 'c3', transform: { scale: 1.1 } }] });
    // agente desfazendo a proteção: a proteção sobrevive ao undo
    const undoErr = await call('timeline_undo', { projectId: pid }).then(() => null, err => err);
    tl = te.getTimeline(pid); assert.equal(tl.protectedRanges.length, 1, `undo do agente removeu a proteção (${undoErr?.message})`);
    // ripple uniforme antes do trecho: c1 encurta 0,4 s e tudo à frente desloca junto → permitido; o trecho acompanha
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'shiftClips', from: 2.6, delta: .4 }] });
    tl = te.getTimeline(pid);
    assert(Math.abs(tl.protectedRanges[0].start - 3.0) < 1e-3, JSON.stringify(tl.protectedRanges));
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'shiftClips', from: 3.0, delta: -.4 }] });
    // usuário edita dentro do trecho sem bloqueio
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setTransform', clipId: 'c2', transform: { scale: 1.05 } }] }, USER);
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setTransform', clipId: 'c2', transform: { scale: 1 } }] }, USER);
    // concessão temporária do usuário libera o agente
    const rid = te.getTimeline(pid).protectedRanges[0].id;
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'grantRange', rangeId: rid, minutes: 5 }] }, USER);
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setTransform', clipId: 'c2', transform: { scale: 1.02 } }] });
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'revokeGrant', rangeId: rid }, { type: 'unprotectRange', rangeId: rid }] }, USER);
    return { protectedAfterUndo: true };
  });

  let takeA, takeB;
  await check('versões: salvar trecho (com observação temporal), modificar, salvar, comparar e restaurar', async () => {
    const r1 = await call('creative_direction', { projectId: pid, action: 'take-save', start: 2.6, end: 8, label: 'antes: jump cut seco', stripFps: 4 });
    takeA = r1.take.id; if (!r1.observation) throw new Error('observação: ' + r1.take.observationError);
    assert(r1.observation.measurements.frames > 10, JSON.stringify(r1.observation.measurements));
    assert(r1.observation.measurements.cuts.length >= 1, 'corte entre c2 e c3 deveria ser medido');
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'applyCameraMove', clipId: 'c3', preset: 'punch-in', intensity: .6 }] });
    const r2 = await call('creative_direction', { projectId: pid, action: 'take-save', start: 2.6, end: 8, label: 'depois: punch-in', stripFps: 4 });
    takeB = r2.take.id;
    const cmp = await call('creative_direction', { projectId: pid, action: 'take-compare', a: takeA, b: takeB, samples: 4 });
    assert(fs.existsSync(cmp.file)); assert.deepEqual(cmp.clipDiff.changed, ['c3']);
    const back = await call('creative_direction', { projectId: pid, action: 'take-restore', takeId: takeA });
    assert.equal(back.restored, 1);
    const c3 = te.getTimeline(pid).clips.find(c => c.id === 'c3');
    assert(!c3.keyframes?.scale?.length || c3.keyframes.scale.every(k => Math.abs(k.v - 1.1) < 1e-6 || k.v === undefined), 'punch-in deveria ter saído');
    return { compare: path.relative(root, cmp.file), motionMean: cmp.measurements.motionMean, cutsA: cmp.measurements.cuts.a };
  });

  await check('observação: palavra cortada por borda de clipe vira flag técnica', async () => {
    te.applyOperations(pid, [{ type: 'trimClip', clipId: 'c3', duration: 2.0 }], { client: 'qa-setup' });
    const o = await call('creative_review', { projectId: pid, action: 'observe', start: 4.5, end: 6.8, stripFps: 4 });
    assert(o.flags.some(f => f.code === 'WORD_CLIPPED'), JSON.stringify(o.flags));
    assert(Array.isArray(o.notJudged) && o.notJudged.length);
    te.applyOperations(pid, [{ type: 'trimClip', clipId: 'c3', duration: 3.2 }], { client: 'qa-setup' });
    return { flags: o.flags.map(f => `${f.code}@${f.t}`) };
  });

  await check('mundo: dois planos de uma fonte; editar parâmetro de um plano invalida só ele; editar o mundo invalida todos', async () => {
    const s = await call('creative_world', { projectId: pid, action: 'save', worldId: 'linha', name: 'A linha (QA)', html: WORLD, width: 320, height: 180, fps: 6, parameters: { bg: '#101418', ink: '#e7c27a' }, objects: [{ id: 'dot', description: 'ponto que vira corte', roles: [{ at: 0, meaning: 'fala' }, { at: 2, meaning: 'linha' }] }], state: { bar: [{ at: 0, h: 10 }, { at: 2, h: 90 }] }, timelineStart: 2.6 });
    assert(s.world.worldHash);
    await call('creative_world', { projectId: pid, action: 'shot', worldId: 'linha', shotId: 'a', from: 0, to: 1.5 });
    await call('creative_world', { projectId: pid, action: 'shot', worldId: 'linha', shotId: 'b', from: 1.5, to: 3 });
    const ra = await call('creative_composition', { projectId: pid, action: 'render', compositionId: 'w-linha-a', imageLimit: 1 });
    const rb = await call('creative_composition', { projectId: pid, action: 'render', compositionId: 'w-linha-b', imageLimit: 1 });
    assert(ra.diagnostics.deterministic && rb.diagnostics.deterministic);
    const titleB = JSON.parse(rb.diagnostics.frames[0].title || '{}');
    // patch só no plano b
    const hashA = e.get(pid, 'w-linha-a').sourceHash;
    const r = await call('creative_world', { projectId: pid, action: 'shot', worldId: 'linha', shotId: 'b', parametersPatch: { ink: '#7ad0e7' } });
    assert.equal(r.unchanged, false);
    assert.equal(e.get(pid, 'w-linha-a').sourceHash, hashA, 'plano a não deveria mudar');
    const again = await call('creative_world', { projectId: pid, action: 'sync-shots', worldId: 'linha' });
    assert(again.shots.every(x => x.unchanged), 'sem mudança no mundo, nada a propagar');
    const w = await call('creative_world', { projectId: pid, action: 'get', worldId: 'linha' });
    const upd = await call('creative_world', { projectId: pid, action: 'save', worldId: 'linha', expectedHash: w.world.worldHash, statePatch: { bar: [{ at: 0, h: 20 }, { at: 2, h: 120 }] } });
    assert.deepEqual(upd.stale.sort(), ['a', 'b']);
    const synced = await call('creative_world', { projectId: pid, action: 'sync-shots', worldId: 'linha' });
    assert(synced.shots.every(x => !x.unchanged));
    const st = await call('creative_world', { projectId: pid, action: 'status', worldId: 'linha' });
    assert(st.shots.every(x => !x.stale && !x.reviewed));
    return { contextTitle: titleB, shots: st.shots.map(x => ({ id: x.id, from: x.from, to: x.to, msPerFrame: x.msPerFrame })) };
  });

  await check('workflow: cena autoral (compositionId) aceita sem o componente único e sem teto de 6', async () => {
    const { _scenesOf } = require('../../src/core/production/skill-execution');
    const run = { id: 'wfqa', projectId: pid, inputs: {}, decisions: { 'story-review': { compositions: Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, compositionId: 'w-linha-a', start: i * .5, duration: .5 })) } } };
    const scenes = _scenesOf(run);
    assert.equal(scenes.length, 8); assert(scenes.every(s => s.authored && s.compositionId === 'w-linha-a'));
    const bad = { ...run, decisions: { 'story-review': { compositions: [{ id: 'x', start: 0, duration: 1 }] } } };
    assert.throws(() => _scenesOf(bad), /compositionId|componentId/);
    return { scenesAccepted: scenes.length };
  });

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${report.checks.length} verificações. Relatório: ${path.relative(root, path.join(OUT, 'report.json'))}`);
}
main().then(() => process.exit(0), err => { console.error('FAIL', err); process.exit(1); });
