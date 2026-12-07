'use strict';
// Verificação focada da direção autônoma (docs/historico/CREATIVE_STUDIO_AUTONOMOUS_CREATIVE_DIRECTOR.md):
// intenções com obrigações verificáveis, sugestão de intenções sem tratamento, relatório de linguagem
// visual (monotonia x repetição declarada), relatório de sincronia imagem/fala/som, âncoras de fala em
// mundos com invalidação seletiva, ciclo de refinamento com orçamento e pedidos do usuário com
// aceitar/rejeitar/revisar. Projeto descartável numa pasta temporária (--keep guarda em .qa/runs); nenhum projeto real é tocado.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const OUT = require('./lib/qa').outDir('autonomous-director');
process.env.CREATIVE_STUDIO_STORAGE = OUT;
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const { storage } = require('../../src/core/storage');
const { timelineEngine: te } = require('../../src/core/timeline/timeline-engine');
const { mediaService: media } = require('../../src/core/media/media-service');
const { mediaIntelligenceService: mi } = require('../../src/core/vision/media-intelligence-service');
const { executeMcpTool } = require('../../src/mcp/tools');
const { getToolCapabilities } = require('../../src/integrations/tool-locator');
const report = { output: OUT, checks: [] };
const AGENT = { clientName: 'qa-agent', transport: 'stdio', scopes: ['read', 'edit', 'render'] };
const USER = { clientName: 'desktop-user', transport: 'web', scopes: ['read', 'edit', 'render'] };
const only = process.argv.slice(2);
async function check(name, fn) { if (only.length && !only.some(o => name.includes(o))) return; const t = Date.now(); const info = await fn(); report.checks.push({ name, ms: Date.now() - t, ...(info || {}) }); console.log(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`, info ? JSON.stringify(info).slice(0, 500) : ''); }
const ff = args => { const r = spawnSync(getToolCapabilities().ffmpeg.path, args, { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
const call = (tool, args, ctx = AGENT) => executeMcpTool(tool, args, ctx);
const rejects = async (p, code) => { try { await p; } catch (err) { assert.equal(err.code, code, err.message); return err; } assert.fail(`esperava ${code}`); };
const codes = flags => flags.map(f => f.code);

const WORLD = `<canvas width="320" height="180"></canvas><script type="module">
import { world, stateAt, worldTime } from 'creative/kit';
const x = document.querySelector('canvas').getContext('2d');
window.__creativeRender = (t, p) => { const s = stateAt(world().state.bar, worldTime(t)); x.fillStyle = '#111'; x.fillRect(0, 0, 320, 180); x.fillStyle = '#e7c27a'; x.fillRect(20, 150 - s.h, 60, s.h); };
</script>`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const p = storage.createProject({ title: 'QA direção autônoma', resolution: '720p', fps: 12 }), pid = p.id;
  const src = path.join(OUT, 'talk.mp4');
  ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=12:duration=14', '-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*220*t)*(between(t\\,0.5\\,3)+between(t\\,3.5\\,6.5)+between(t\\,7\\,10)+between(t\\,10.5\\,13)):s=48000:d=14', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  await media.importLocalMedia(pid, src, { targetName: 'talk.mp4' });
  const paths = storage.projectPaths(pid);
  const W = (word, start, end) => ({ word: ` ${word}`, start, end });
  const seg = (start, end, ws) => ({ start, end, text: ws.map(w => w.word).join(''), words: ws });
  // fala com estrutura de processo ("primeiro... depois... por fim") e um número dito (14)
  const transcript = { segments: [
    seg(.5, 3, [W('o', .5, .6), W('processo', .65, 1.2), W('tem', 1.25, 1.5), W('quatro', 1.55, 2), W('etapas.', 2.05, 3)]),
    seg(3.5, 6.5, [W('primeiro', 3.5, 4), W('a', 4.05, 4.1), W('gente', 4.15, 4.5), W('transcreve.', 4.55, 5.2), W('depois', 5.3, 5.7), W('corta.', 5.75, 6.5)]),
    seg(7, 10, [W('em', 7, 7.2), W('seguida', 7.25, 7.8), W('planeja.', 7.85, 8.6), W('por', 8.7, 8.9), W('fim', 8.95, 9.3), W('revisa.', 9.35, 10)]),
    seg(10.5, 13, [W('foram', 10.5, 10.9), W('14', 11, 11.4), W('de', 11.45, 11.6), W('14', 11.65, 12.1), W('verificações.', 12.15, 13)])] };
  fs.writeFileSync(path.join(paths.analysis, 'talk.mp4.whisper.small.pt.json'), JSON.stringify(transcript));
  mi.saveRecord(pid, { schema: 2, mediaName: 'talk.mp4', displayName: 'talk.mp4', fingerprint: mi.fingerprint(media.resolveMediaFile(pid, 'talk.mp4')), transcript: { file: 'talk.mp4.whisper.small.pt.json', language: 'pt' }, utterances: transcript.segments.map(s => ({ start: s.start, end: s.end })), steps: { audio: { status: 'done' } } });
  te.applyOperations(pid, [{ type: 'addMedia', clipId: 'base', mediaName: 'talk.mp4', trackId: 'v1', start: 0, duration: 14, inPoint: 0 }], { client: 'qa-setup' });

  await check('intents-suggest: intenções da estrutura da fala, ancoradas por citação e SEM tratamento', async () => {
    const r = await call('creative_direction', { projectId: pid, action: 'intents-suggest' });
    const kinds = r.suggestions.flatMap(s => s.intents.map(i => i.kind));
    assert(kinds.includes('explain-process'), JSON.stringify(r.suggestions.map(s => [s.detectedAs, s.intents])));
    assert(r.suggestions.every(s => s.treatment === null), 'sugestão não pode escolher tratamento');
    const proc = r.suggestions.find(s => s.intents.some(i => i.kind === 'explain-process'));
    return { blocks: r.suggestions.map(s => `${s.detectedAs}:${s.intents.map(i => i.kind).join('+')}`), processCues: proc.intents.find(i => i.kind === 'reveal-progressively')?.cues };
  });

  await check('intenções: obrigações verificadas (evidência real, callback anterior, payoff, número dito, citações)', async () => {
    const r = await call('creative_direction', { projectId: pid, action: 'beat', beats: [
      { id: 'p', start: .5, end: 10, intent: 'explicar o processo', intents: [{ kind: 'explain-process', steps: [{ quote: 'primeiro' }, { quote: 'depois' }, { quote: 'em seguida' }, { quote: 'por fim' }] }, { kind: 'reveal-progressively', cues: ['transcreve', 'corta', 'planeja', 'revisa', 'publica'] }], treatment: { kind: 'mundo autoral' } },
      { id: 'q', start: 10.5, end: 13, intents: [{ kind: 'quantify', value: '14/14' }, { kind: 'quantify', value: '87%' }], treatment: { kind: 'contador' } },
      { id: 'e', start: 3.5, end: 6.5, intents: [{ kind: 'show-evidence', evidence: { mediaName: 'tela-que-nao-existe.mp4' } }, { kind: 'callback', refersTo: 'q' }, { kind: 'build-tension', payoff: 'p' }], treatment: { kind: 'captura' } },
      { id: 'free', start: 13, end: 14, intents: ['vertigem-controlada'] }
    ] });
    const c = codes(r.intentChecks);
    for (const want of ['CUE_NOT_IN_SPEECH', 'NUMBER_NOT_SPOKEN', 'EVIDENCE_NOT_REAL', 'CALLBACK_NOT_EARLIER', 'TENSION_WITHOUT_PAYOFF']) assert(c.includes(want), `${want} ausente: ${c}`);
    assert.equal(r.intentChecks.filter(f => f.code === 'NUMBER_NOT_SPOKEN').length, 1, '14/14 é dito; 87% não');
    assert.equal(r.intentChecks.filter(f => f.code === 'CUE_NOT_IN_SPEECH').length, 1, 'só "publica" não é dito');
    assert(!r.intentChecks.some(f => f.beatId === 'free'), 'intenção fora do vocabulário é aceita sem obrigação');
    // evidência real importada passa
    const ok = await call('creative_direction', { projectId: pid, action: 'beat', beats: [{ id: 'e', intents: [{ kind: 'show-evidence', evidence: { mediaName: 'talk.mp4' } }], reason: 'evidência real' }] });
    assert(!codes(ok.intentChecks).includes('EVIDENCE_NOT_REAL'));
    const an = await call('creative_direction', { projectId: pid, action: 'analyze' });
    return { flagged: [...new Set(c)], secondsByIntent: an.secondsByIntent };
  });

  await check('linguagem visual: série monótona sinalizada; a mesma série declarada como motivo não é', async () => {
    const ops = [];
    for (let i = 0; i < 6; i++) ops.push({ type: 'addText', clipId: `t${i}`, trackId: 'tx1', text: `item ${i}`, start: 1 + i * 2, duration: 1 });
    te.applyOperations(pid, ops, { client: 'qa-setup' });
    const a = await call('creative_direction', { projectId: pid, action: 'language' });
    assert(codes(a.flags).includes('MONOTONOUS_RUN'), JSON.stringify(a.flags));
    assert(codes(a.flags).includes('FORMULAIC_RHYTHM'), JSON.stringify(a.insertRhythm));
    await call('creative_direction', { projectId: pid, action: 'beat', beats: [{ id: 'series', start: .9, end: 12.2, intents: [{ kind: 'motif', motif: 'contagem de itens' }], treatment: { kind: 'texto em série' } }] });
    const b = await call('creative_direction', { projectId: pid, action: 'language' });
    assert(!codes(b.flags).includes('MONOTONOUS_RUN'), JSON.stringify(b.flags));
    assert(b.intentionalRepetition.length >= 1);
    return { before: codes(a.flags), after: codes(b.flags), families: a.secondsByFamily, rhythm: a.insertRhythm };
  });

  await check('sync-report: corte x frase, efeito ancorado x solto, densidade', async () => {
    te.applyOperations(pid, [
      { type: 'addTrack', trackId: 'sfxq', trackType: 'audio', role: 'sfx', name: 'SFX' },
      { type: 'addMedia', clipId: 'hit-ok', mediaName: 'talk.mp4', trackId: 'sfxq', start: 3.0, duration: .3, inPoint: 0 },
      { type: 'addMedia', clipId: 'hit-loose', mediaName: 'talk.mp4', trackId: 'sfxq', start: 6.62, duration: .3, inPoint: 0 }
    ], { client: 'qa-setup' });
    const r = await call('creative_direction', { projectId: pid, action: 'sync-report' });
    const loose = r.flags.filter(f => f.code === 'SFX_UNANCHORED');
    assert.equal(loose.length, 1, JSON.stringify(r.sfx));
    assert.equal(r.sfx.find(s => s.clipId === 'hit-ok').anchor.type, 'insert-in');
    assert(r.summary.editToSentenceMedian !== null);
    // camada opaca por cima: a entrada de baixo (escondida) não conta; a saída tardia da camada de cima revela a imagem atrasada
    te.applyOperations(pid, [
      { type: 'addMedia', clipId: 'under', mediaName: 'talk.mp4', trackId: 'v2', start: 10.0, duration: 2, inPoint: 0 },
      { type: 'addMedia', clipId: 'cover', mediaName: 'talk.mp4', trackId: 'ov1', start: 9.2, duration: 1.85, inPoint: 0 }
    ], { client: 'qa-setup' });
    const v = await call('creative_direction', { projectId: pid, action: 'sync-report', start: 8, end: 13, verbose: true });
    assert.equal(v.edits.find(e => e.clipId === 'under' && e.type === 'insert-in').coveredBy, 'cover', JSON.stringify(v.edits));
    assert(v.flags.some(f => f.code === 'VISUAL_LATE' && /sai/.test(f.detail)), JSON.stringify(v.flags));
    te.applyOperations(pid, [{ type: 'deleteClip', clipId: 'under' }, { type: 'deleteClip', clipId: 'cover' }], { client: 'qa-setup' });
    return { summary: r.summary, flags: codes(r.flags), coveredAndLateOut: codes(v.flags) };
  });

  await check('mundo: âncoras de fala resolvidas; mover a fala invalida só planos afetados', async () => {
    te.applyOperations(pid, [{ type: 'deleteClip', clipId: 'hit-ok' }, { type: 'deleteClip', clipId: 'hit-loose' }, ...[0, 1, 2, 3, 4, 5].map(i => ({ type: 'deleteClip', clipId: `t${i}` }))], { client: 'qa-setup' });
    const s = await call('creative_world', { projectId: pid, action: 'save', worldId: 'proc', name: 'Processo', html: WORLD, width: 320, height: 180, fps: 6,
      state: { bar: [{ at: 0, h: 10 }, { at: { quote: 'transcreve' }, h: 40 }, { at: { quote: 'revisa' }, h: 120 }, { at: { quote: 'palavra inexistente' }, h: 999 }], second14: [{ at: 0, v: 0 }, { at: { quote: '14', nth: 1 }, v: 1 }] }, timelineStart: 0 });
    await call('creative_world', { projectId: pid, action: 'shot', worldId: 'proc', shotId: 'a', from: 0, to: 6 });
    await call('creative_world', { projectId: pid, action: 'shot', worldId: 'proc', shotId: 'b', from: 6, to: 12 });
    const an = await call('creative_world', { projectId: pid, action: 'anchors', worldId: 'proc' });
    assert.equal(an.unresolved.length, 1);
    assert.equal(an.anchors.find(a => a.quote === 'transcreve').resolved, 4.55);
    assert.equal(an.anchors.find(a => a.quote === 'revisa').resolved, 9.35);
    assert.equal(an.anchors.find(a => a.quote === '14').resolved, 11.65, 'nth começa em 0: nth 1 = segundo "14"');
    const st0 = await call('creative_world', { projectId: pid, action: 'status', worldId: 'proc' });
    assert.deepEqual(st0.shots.filter(x => x.stale).map(x => x.id), []);
    // a fala de "revisa" é deslocada (clipe de base cortado e realocado): só o plano b depende dela
    te.applyOperations(pid, [{ type: 'trimClip', clipId: 'base', duration: 9 }, { type: 'addMedia', clipId: 'base2', mediaName: 'talk.mp4', trackId: 'v1', start: 9.5, duration: 4.5, inPoint: 9 }], { client: 'qa-setup' });
    const an2 = await call('creative_world', { projectId: pid, action: 'anchors', worldId: 'proc' });
    const moved = an2.anchors.find(a => a.quote === 'revisa').resolved;
    assert(Math.abs(moved - 9.85) < .02, `revisa → ${moved}`);
    const st = await call('creative_world', { projectId: pid, action: 'status', worldId: 'proc' });
    assert.deepEqual(st.shots.filter(x => x.stale).map(x => x.id), ['b'], JSON.stringify(st.shots.map(x => [x.id, x.stale])));
    const sync = await call('creative_world', { projectId: pid, action: 'sync-shots', worldId: 'proc' });
    assert.deepEqual(sync.shots.filter(x => !x.unchanged).map(x => x.shotId), ['b']);
    return { anchors: an2.anchors.map(a => `${a.quote}@${a.resolved}`), staleAfterMove: ['b'] };
  });

  await check('ciclo com orçamento: tentativa descartada volta à melhor versão; orçamento bloqueia; fechar mantém a escolhida', async () => {
    te.applyOperations(pid, [{ type: 'addText', clipId: 'title', trackId: 'tx1', text: 'versão A', start: 1, duration: 2 }], { client: 'qa-setup' });
    await rejects(call('creative_direction', { projectId: pid, action: 'loop-start', start: 0, end: 4, intent: 'título legível' }), 'STOP_CRITERIA_REQUIRED');
    const l = await call('creative_direction', { projectId: pid, action: 'loop-start', start: 0, end: 4, intent: 'título entra junto com "processo"', stopCriteria: ['entra em ≤0,2 s da palavra', 'legível'], budget: { maxIterations: 2 }, observe: false });
    const id = l.loop.id;
    // tentativa 1: mover para longe → pior → descartada (restaura a linha de base)
    te.applyOperations(pid, [{ type: 'moveClip', clipId: 'title', start: 2.2 }], { client: 'qa-agent' });
    await rejects(call('creative_direction', { projectId: pid, action: 'loop-step', loopId: id, hypothesis: 'mais tarde dá respiro', change: 'título 1 → 2,2 s', verdict: 'worse', keep: false, observe: false }), 'CRITIQUE_REQUIRED');
    const s1 = await call('creative_direction', { projectId: pid, action: 'loop-step', loopId: id, hypothesis: 'mais tarde dá respiro', change: 'título 1 → 2,2 s', critique: 'entra 1,6 s depois de "processo": a palavra já passou', verdict: 'worse', keep: false, criteriaMet: ['legível'], observe: false });
    assert(s1.iteration.restored && !s1.iteration.restored.unchanged, JSON.stringify(s1.iteration.restored));
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'title').start, 1);
    // tentativa 2: antecipar → melhor → mantida
    te.applyOperations(pid, [{ type: 'moveClip', clipId: 'title', start: .6 }], { client: 'qa-agent' });
    const s2 = await call('creative_direction', { projectId: pid, action: 'loop-step', loopId: id, hypothesis: 'entrar com a palavra', change: 'título → 0,6 s', critique: 'entra 0,05 s antes de "processo"', verdict: 'better', keep: true, criteriaMet: ['entra em ≤0,2 s da palavra'], observe: false });
    assert.equal(s2.loop.status, 'budget-exhausted');
    await rejects(call('creative_direction', { projectId: pid, action: 'loop-step', loopId: id, hypothesis: 'x', change: 'y', critique: 'z', verdict: 'same', observe: false }), 'BUDGET_EXHAUSTED');
    // alguém mexe depois; fechar restaura a escolhida
    te.applyOperations(pid, [{ type: 'moveClip', clipId: 'title', start: 2.5 }], { client: 'qa-agent' });
    const c = await call('creative_direction', { projectId: pid, action: 'loop-close', loopId: id, reason: 'criteria-met' });
    assert(c.restored && !c.restored.unchanged);
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'title').start, .6);
    assert.deepEqual(c.loop.summary.criteriaOpen, ['legível'], 'critério de iteração descartada não conta');
    return { summary: c.loop.summary };
  });

  await check('pedido do usuário: linha de base, proposta real, rejeitar restaura, revisar reabre, aceitar aplica a versão', async () => {
    const r = await call('creative_direction', { projectId: pid, action: 'request-create', start: 0, end: 4, instruction: 'O título deveria ser mais curto.' }, USER);
    assert(r.request.baselineTakeId);
    assert(r.request.context.compositions !== undefined && r.request.context.beats.length >= 1);
    // agente faz a mudança de verdade e propõe
    te.applyOperations(pid, [{ type: 'deleteClip', clipId: 'title' }, { type: 'addText', clipId: 'title2', trackId: 'tx1', text: 'A', start: .6, duration: 2 }], { client: 'qa-agent' });
    const t = await call('creative_direction', { projectId: pid, action: 'take-save', start: 0, end: 4, requestId: r.request.id, label: 'título curto', observe: false });
    await call('creative_direction', { projectId: pid, action: 'request-update', requestId: r.request.id, status: 'proposed', message: 'Encurtei para uma letra.' });
    await rejects(call('creative_direction', { projectId: pid, action: 'request-update', requestId: r.request.id, status: 'revise', message: 'x' }), 'USER_DECISION_REQUIRED');
    const rev = await call('creative_direction', { projectId: pid, action: 'request-update', requestId: r.request.id, status: 'revise', message: 'Curto, mas legível: uma palavra.' }, USER);
    assert.equal(rev.request.status, 'open'); assert.equal(rev.request.revisions.length, 1);
    const rej = await call('creative_direction', { projectId: pid, action: 'request-update', requestId: r.request.id, status: 'rejected' }, USER);
    assert(rej.restored && !rej.restored.unchanged);
    let ids = te.getTimeline(pid).clips.map(c => c.id);
    assert(ids.includes('title') && !ids.includes('title2'), ids.join(','));
    // segundo pedido: aceitar uma versão específica a aplica
    const r2 = await call('creative_direction', { projectId: pid, action: 'request-create', start: 0, end: 4, instruction: 'Use a versão curta.' }, USER);
    const acc = await call('creative_direction', { projectId: pid, action: 'request-update', requestId: r2.request.id, status: 'accepted', chosenTakeId: t.take.id }, USER);
    ids = te.getTimeline(pid).clips.map(c => c.id);
    assert(ids.includes('title2') && !ids.includes('title'), ids.join(','));
    assert.equal(acc.request.chosenTakeId, t.take.id);
    // desfazer continua funcionando sobre a restauração
    te.undo(pid);
    ids = te.getTimeline(pid).clips.map(c => c.id);
    assert(ids.includes('title') && !ids.includes('title2'), `undo: ${ids.join(',')}`);
    return { baseline: r.request.baselineTakeId, revisions: rev.request.revisions.length };
  });

  await check('workflows: papéis lógicos e competência por material no contrato', async () => {
    const l = await call('creative_workflow', { action: 'discover' });
    const defs = l.workflows || l.contracts || l;
    const th = (Array.isArray(defs) ? defs : Object.values(defs)).find(d => d.id === 'professional-talking-head');
    assert(th?.roles?.director && th.roles.reviewer && th.materialGuidance?.length >= 3, JSON.stringify(Object.keys(th || {})));
    return { roles: Object.keys(th.roles) };
  });

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${report.checks.length} verificações PASS · ${OUT}`);
}
main().catch(e => { console.error('FAIL', e.stack || e); fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ ...report, error: e.message }, null, 2)); process.exit(1); });
