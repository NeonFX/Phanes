'use strict';
// Verificação focada do Bloco D (docs/historico/CREATIVE_STUDIO_AUTONOMOUS_PRODUCTION.md): contratos da produção
// autônoma (autonomia e orçamento aplicados no gateway MCP, idempotência, plano hierárquico, decisões com
// evidência real, reconstrução ≠ ajuste, retomada após edição manual, preferências, entrega verificada,
// validação humana só pela interface), blueprint de referência (observação × interpretação, cópia de texto
// recusada, adaptação/remoção, comparação de forma) e evidência sonora/pacote de revisão.
// Testa CONTRATOS; não prova direção artística (isso exige um agente real sobre material real).
// Projeto descartável numa pasta temporária (--keep guarda em .qa/runs); nenhum projeto real é tocado.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const OUT = require('./lib/qa').outDir('autonomous-production');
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
  const pid = storage.createProject({ title: 'QA Bloco D', resolution: '720p', fps: 12 }).id;
  // "fala" com três blocos de imagem diferentes (cortes reais) e um silêncio no meio
  const parts = [['testsrc2', 5], ['smptebars', 4], ['rgbtestsrc', 5]].map(([src, d], i) => { const f = path.join(OUT, `p${i}.mp4`); ff(['-v', 'error', '-y', '-f', 'lavfi', '-i', `${src}=size=640x360:rate=12:duration=${d}`, '-f', 'lavfi', '-i', `aevalsrc=${i === 1 ? '0' : '0.4*sin(2*PI*220*t)'}:s=48000:d=${d}`, '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]); return f; });
  const list = path.join(OUT, 'list.txt'); fs.writeFileSync(list, parts.map(p => `file '${p.replace(/\\/g, '/')}'`).join('\n'));
  const src = path.join(OUT, 'talk.mp4'); ff(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', src]);
  await media.importLocalMedia(pid, src, { targetName: 'talk.mp4' });
  const paths = storage.projectPaths(pid);
  const W = (word, start, end) => ({ word: ` ${word}`, start, end });
  const words = 'o processo tem quatro etapas primeiro a gente transcreve depois corta em seguida planeja por fim revisa foram catorze de catorze verificações no total'.split(' ');
  const ws = words.map((w, i) => W(w, 0.3 + i * 0.45, 0.3 + i * 0.45 + 0.4));
  const transcript = { segments: [{ start: ws[0].start, end: ws[ws.length - 1].end, text: ws.map(w => w.word).join(''), words: ws }] };
  fs.writeFileSync(path.join(paths.analysis, 'talk.mp4.whisper.small.pt.json'), JSON.stringify(transcript));
  mi.saveRecord(pid, { schema: 2, mediaName: 'talk.mp4', displayName: 'talk.mp4', fingerprint: mi.fingerprint(media.resolveMediaFile(pid, 'talk.mp4')), transcript: { file: 'talk.mp4.whisper.small.pt.json', language: 'pt' }, utterances: [{ start: ws[0].start, end: ws[ws.length - 1].end }], steps: { audio: { status: 'done' } } });
  te.applyOperations(pid, [{ type: 'addMedia', clipId: 'base', mediaName: 'talk.mp4', trackId: 'v1', start: 0, duration: 14, inPoint: 0 }], { client: 'qa-setup' });
  let runId;

  await check('start: autonomia de exportação exige frase do usuário; uma produção ativa por vez; idempotente', async () => {
    await rejects(call('creative_production', { projectId: pid, action: 'start', goal: { instruction: 'Edite um vídeo curto explicando o processo' }, autonomy: 'produce-export' }), 'USER_APPROVAL_REQUIRED');
    await rejects(call('creative_production', { projectId: pid, action: 'start', goal: {} }), 'GOAL_REQUIRED');
    const r = await call('creative_production', { projectId: pid, action: 'start', goal: { instruction: 'Explique o processo em 14 s, sem legendas', durationTarget: 14 }, autonomy: 'first-cut', model: 'qa-fixed-client', idempotencyKey: 'start-1' });
    runId = r.run.id;
    const again = await call('creative_production', { projectId: pid, action: 'start', goal: 'outra coisa', idempotencyKey: 'start-1' });
    assert.equal(again.run.id, runId); assert.equal(again.replayed, true);
    await rejects(call('creative_production', { projectId: pid, action: 'start', goal: 'segunda produção' }), 'PRODUCTION_ACTIVE');
    return { runId, autonomy: r.run.autonomy };
  });

  await check('inventory: lacunas com a ferramenta que as resolve (cenas e semântica ausentes)', async () => {
    const r = await call('creative_production', { projectId: pid, action: 'inventory' });
    const gaps = r.gaps.map(g => g.gap);
    assert(gaps.includes('scenes'), JSON.stringify(r.gaps)); assert(!gaps.includes('transcript'));
    assert(r.capabilities.authoring.length && r.timeline.clips === 1);
    return { gaps };
  });

  await check('plano hierárquico: vídeo → sequência por citação → cena (beat) agrupada', async () => {
    await rejects(call('creative_production', { projectId: pid, action: 'plan', level: 'video', video: { objective: 'x' } }), 'VIDEO_PLAN_INCOMPLETE');
    await call('creative_production', { projectId: pid, action: 'plan', level: 'video', video: { objective: 'Fazer o espectador entender as quatro etapas', narrative: 'promessa → etapas → prova numérica', globalRhythm: 'calmo, um respiro antes do número', artLanguage: 'tela real limpa' } });
    const s = await call('creative_production', { projectId: pid, action: 'plan', level: 'sequence', sequences: [{ id: 'etapas', function: 'mostrar cada etapa quando dita', startQuote: 'primeiro', endQuote: 'revisa' }, { id: 'prova', function: 'número como recompensa', startQuote: 'foram', endQuote: 'total' }] });
    const etapas = s.plan.sequences.find(x => x.id === 'etapas');
    assert(etapas.start > 2 && etapas.end > etapas.start, JSON.stringify(etapas));
    await call('creative_direction', { projectId: pid, action: 'beat', beat: { id: 'b-etapas', start: etapas.start, end: etapas.end, sequenceId: 'etapas', intents: [{ kind: 'explain-process', steps: ['transcreve', 'corta', 'planeja', 'revisa'] }], treatment: { kind: 'tela real' } } });
    const st = await call('creative_production', { projectId: pid, action: 'status' });
    const seq = st.plan.sequences.find(x => x.id === 'etapas');
    assert.equal(seq.scenes[0].id, 'b-etapas'); assert.deepEqual(st.plan.undetailed, ['prova']);
    return { sequences: st.plan.sequences.map(x => [x.id, x.start, x.end, x.scenes.length]) };
  });

  await check('decisões: evidência obrigatória, "demonstra" exige material real, artefatos verificados', async () => {
    await rejects(call('creative_production', { projectId: pid, action: 'decide', decision: { id: 'd1', sequenceId: 'etapas', narrativeGoal: 'ver as etapas', technique: { approach: 'punch-in na tela real', capabilities: ['camera'] }, rationale: 'a tela mostra a ação' } }), 'EVIDENCE_REQUIRED');
    await rejects(call('creative_production', { projectId: pid, action: 'decide', decision: { id: 'd1', sequenceId: 'etapas', narrativeGoal: 'provar o resultado', demonstrates: true, assets: [{ compositionId: 'comp-x' }], evidence: [{ kind: 'transcript', ref: 'foram catorze' }], technique: { approach: 'contador animado', capabilities: ['composition'] }, rationale: 'número dito' } }), 'EVIDENCE_NOT_REAL');
    const ok = await call('creative_production', { projectId: pid, action: 'decide', decision: { id: 'd1', level: 'scene', sequenceId: 'etapas', beatId: 'b-etapas', range: { start: 2.5, end: 8 }, narrativeGoal: 'o espectador acompanha cada etapa no instante em que é dita', evidence: [{ kind: 'transcript', ref: 'primeiro … revisa' }, { kind: 'frame', ref: 'talk.mp4@3s', note: 'barras de teste: sem interface real' }], visualIntent: 'clareza, sem distração', technique: { approach: 'manter a tela real e cortar seco a cada etapa', capabilities: ['keep-original', 'cut'] }, rationale: 'o material já mostra; efeito não acrescenta', speechRelation: 'cortes no início de cada etapa', expectedResult: 'quatro mudanças sincronizadas com a fala', alternatives: [{ approach: 'mundo 3D com quatro estações', whyNot: 'inventaria uma demonstração que o material não tem' }] } });
    assert.equal(ok.decisions[0].created, true);
    await rejects(call('creative_production', { projectId: pid, action: 'link', decisionId: 'd1', artifacts: { clipIds: ['nao-existe'] } }), 'ARTIFACT_NOT_FOUND');
    const l = await call('creative_production', { projectId: pid, action: 'link', decisionId: 'd1', artifacts: { clipIds: ['base'] } });
    assert.equal(l.decision.execution, 'applied');
    return { phaseFirstCut: (await call('creative_production', { projectId: pid, action: 'status' })).run.phases['first-cut'].state };
  });

  await check('gateway: autonomia "propose" bloqueia mutação; agente não aumenta autonomia; usuário aumenta', async () => {
    await call('creative_production', { projectId: pid, action: 'configure', autonomy: 'propose' });
    const rev = te.getTimeline(pid).revision;
    await rejects(call('timeline_apply_operations', { projectId: pid, expectedRevision: rev, operations: [{ type: 'addMarker', time: 1, label: 'x' }] }), 'AUTONOMY_LIMIT');
    await rejects(call('render_preview', { projectId: pid, start: 0, end: 1 }), 'AUTONOMY_LIMIT');
    await call('creative_direction', { projectId: pid, action: 'beat', beat: { id: 'b-prova', startQuote: 'foram', endQuote: 'total', sequenceId: 'prova', intents: [{ kind: 'quantify', value: '14' }] } }); // planejar continua livre
    await rejects(call('creative_production', { projectId: pid, action: 'configure', autonomy: 'direct-review' }), 'USER_DECISION_REQUIRED');
    await call('creative_production', { projectId: pid, action: 'configure', autonomy: 'direct-review' }, USER);
    await rejects(call('render_export', { projectId: pid }), 'AUTONOMY_LIMIT');
    return { blocked: true };
  });

  await check('first-cut: tratamento visual dentro de timeline_apply_operations é bloqueado; volume passa; entrega sem export exige notas', async () => {
    await call('creative_production', { projectId: pid, action: 'configure', autonomy: 'first-cut' }, USER);
    await rejects(call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setEffects', clipId: 'base', effects: [{ type: 'blur', amount: 10 }] }] }), 'AUTONOMY_LIMIT');
    await rejects(call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setCamera', clipId: 'base', poses: [{ u: 0, zoom: 1.2 }] }] }), 'AUTONOMY_LIMIT');
    await call('timeline_apply_operations', { projectId: pid, operations: [{ type: 'setKeyframe', clipId: 'base', property: 'volume', t: 0.5, value: 1 }] });
    await rejects(call('creative_production', { projectId: pid, action: 'deliver' }), 'DELIVERY_NOTES_REQUIRED');
    await call('creative_production', { projectId: pid, action: 'configure', autonomy: 'direct-review' }, USER);
    // setClip com campo não reconhecido falha alto (antes virava no-op silencioso); 'patch' é aceito
    assert.throws(() => te.applyOperations(pid, [{ type: 'setClip', clipId: 'base', trasnform: { scale: 2 } }], { client: 'qa-setup' }), /nenhuma propriedade reconhecida/);
    te.applyOperations(pid, [{ type: 'setClip', clipId: 'base', patch: { notes: 'qa' } }], { client: 'qa-setup' });
    assert.equal(te.getTimeline(pid).clips.find(c => c.id === 'base').notes, 'qa');
    return { blocked: ['setEffects', 'setCamera'], allowed: ['volume keyframe'] };
  });

  await check('idempotência: a mesma chave não duplica clipes; argumentos diferentes com a mesma chave falham', async () => {
    const rev = te.getTimeline(pid).revision, n0 = te.getTimeline(pid).clips.length;
    const op = { projectId: pid, expectedRevision: rev, idempotencyKey: 'add-title-1', operations: [{ type: 'addText', text: 'Quatro etapas', start: 0.5, duration: 2, trackId: 'ov1' }] };
    await call('timeline_apply_operations', op);
    const r2 = await call('timeline_apply_operations', op);
    assert.equal(r2.replayed, true); assert.equal(te.getTimeline(pid).clips.length, n0 + 1);
    await rejects(call('timeline_apply_operations', { ...op, operations: [{ type: 'addText', text: 'Outro', start: 3, duration: 1, trackId: 'ov1' }] }), 'IDEMPOTENCY_KEY_REUSED');
    return { clips: te.getTimeline(pid).clips.length };
  });

  await check('reconstrução: mesma abordagem é recusada; outra abordagem substitui e entra no relatório', async () => {
    await rejects(call('creative_production', { projectId: pid, action: 'decide', decision: { id: 'd1b', supersedes: 'd1', change: 'rebuild', whyRebuild: 'cortes secos ficaram abruptos demais', narrativeGoal: 'acompanhar as etapas', evidence: [{ kind: 'observation', ref: 'obs-x' }], technique: { approach: 'manter a tela real e cortar seco a cada etapa', capabilities: ['keep-original', 'cut'] }, rationale: 'r' } }), 'REBUILD_SAME_APPROACH');
    await call('creative_production', { projectId: pid, action: 'decide', decision: { id: 'd1b', supersedes: 'd1', change: 'rebuild', whyRebuild: 'as barras de teste não mostram nenhuma etapa: a tela real não demonstra o processo (causa: material inadequado)', narrativeGoal: 'acompanhar as etapas', evidence: [{ kind: 'observation', ref: 'obs-x', note: 'nenhuma etapa visível' }], technique: { approach: 'diagrama tipográfico persistente: uma linha que ganha um nó por etapa dita', capabilities: ['composition', 'typography'] }, rationale: 'sem material real, ilustrar explicitamente (não apresentado como evidência)' } });
    const rep = await call('creative_production', { projectId: pid, action: 'report' });
    assert.equal(rep.decisions.rebuilt.length, 1); assert.equal(rep.decisions.rebuilt[0].supersedes, 'd1');
    const st = await call('creative_production', { projectId: pid, action: 'status' });
    assert.equal(st.decisions.find(d => d.id === 'd1').execution, 'superseded');
    return { rebuilt: rep.decisions.rebuilt[0].to };
  });

  await check('validação humana e aprovação só pela interface; decisão aprovada não é substituída pelo agente', async () => {
    await rejects(call('creative_production', { projectId: pid, action: 'human-review', ratings: { clarity: 5 } }), 'HUMAN_ONLY');
    await rejects(call('creative_production', { projectId: pid, action: 'user-decision', decisionId: 'd1b', review: 'approved-by-user' }), 'USER_DECISION_REQUIRED');
    await call('creative_production', { projectId: pid, action: 'user-decision', decisionId: 'd1b', review: 'approved-by-user' }, USER);
    await rejects(call('creative_production', { projectId: pid, action: 'decide', decision: { id: 'd1c', supersedes: 'd1b', change: 'rebuild', whyRebuild: 'quero outra coisa por gosto próprio', narrativeGoal: 'x', evidence: [{ kind: 'user' }], technique: { approach: 'cena 3D orbitando quatro cubos', capabilities: ['3d'] }, rationale: 'r' } }), 'USER_APPROVED_DECISION');
    const h = await call('creative_production', { projectId: pid, action: 'human-review', reviewer: 'QA (teste de contrato)', ratings: { clarity: 3, rhythm: 2, bogus: 5 }, manualInterventionNeeded: 'minor' }, USER);
    assert.deepEqual(Object.keys(h.review.ratings).sort(), ['clarity', 'rhythm']);
    return { human: 'registrada pela interface' };
  });

  await check('preferências: legenda contra "sem legendas" aparece na conformidade', async () => {
    await call('editorial_preferences', { projectId: pid, action: 'set', preferences: { captions: 'none' } }, USER);
    const rev = te.getTimeline(pid).revision;
    await executeMcpTool('timeline_apply_operations', { projectId: pid, expectedRevision: rev, operations: [{ type: 'addCaptions', captions: [{ text: 'o processo', start: 0.3, end: 1.2 }] }] }, USER);
    const st = await call('creative_production', { projectId: pid, action: 'status' });
    const codes = st.compliance.map(c => c.code);
    assert(codes.includes('PREFERENCE_CAPTIONS_VIOLATED'), JSON.stringify(st.compliance));
    return { compliance: codes };
  });

  await check('retomada: edição manual e artefato perdido viram relatório (não são desfeitos)', async () => {
    const tl = te.getTimeline(pid), cap = tl.clips.find(c => c.type === 'caption' || c.type === 'captions' || tl.tracks.find(t => t.id === c.trackId)?.type === 'caption');
    await executeMcpTool('timeline_apply_operations', { projectId: pid, expectedRevision: tl.revision, operations: [{ type: 'deleteClips', clipIds: [cap.id] }] }, USER);
    await call('creative_production', { projectId: pid, action: 'link', decisionId: 'd1b', artifacts: { clipIds: [te.getTimeline(pid).clips.find(c => c.type === 'text')?.id].filter(Boolean) } }, USER);
    const textId = te.getTimeline(pid).clips.find(c => c.type === 'text').id;
    await executeMcpTool('timeline_apply_operations', { projectId: pid, expectedRevision: te.getTimeline(pid).revision, operations: [{ type: 'deleteClips', clipIds: [textId] }] }, USER);
    const r = await call('creative_production', { projectId: pid, action: 'resume' });
    assert(r.recovery.manualEdits.length >= 2, JSON.stringify(r.recovery.manualEdits));
    assert(r.recovery.drifted.some(d => d.id === 'd1b'));
    assert(r.guidance.some(g => /NÃO desfaça/.test(g)));
    return { manualEdits: r.recovery.manualEdits.length, drifted: r.recovery.drifted };
  });

  let obsId;
  await check('pacote de revisão: render real com áudio (LUFS, silêncio, WAV) e limites declarados', async () => {
    const pk = await call('creative_review', { projectId: pid, action: 'packet', start: 2, end: 11, clientCan: { video: false, audio: false }, includeAudio: true, imageLimit: 2 });
    obsId = pk.observationId;
    // fala audível numa faixa de vídeo que não é a v1: a exportação toca, a edição pelo texto não vê
    te.applyOperations(pid, [{ type: 'addMedia', clipId: 'qa-offbase', mediaName: 'talk.mp4', trackId: 'v2', start: 2, duration: 2, inPoint: 0.3 }], { client: 'qa-setup' });
    const ob = await call('creative_review', { projectId: pid, action: 'packet', start: 2, end: 4, clientCan: { video: false, audio: false }, audio: false, movementSheet: false, imageLimit: 1 });
    te.applyOperations(pid, [{ type: 'deleteClip', clipId: 'qa-offbase' }], { client: 'qa-setup' });
    assert(ob.flags.some(f => f.code === 'SPEECH_OFF_BASE'), JSON.stringify(ob.flags.map(f => f.code)));
    assert(pk.audio?.present && Number.isFinite(pk.audio.lufs), JSON.stringify(pk.audio).slice(0, 300));
    assert(pk.files.audio && fs.existsSync(pk.files.audio) && fs.existsSync(pk.files.video));
    assert(pk.flags.some(f => f.code === 'AUDIO_SILENCE'), JSON.stringify(pk.flags.map(f => f.code)));
    assert(pk.evidenceLimits.doesNotProve.some(x => /movimento/.test(x)) && pk.evidenceLimits.doesNotProve.some(x => /voz/.test(x)));
    assert(pk.context.decisions.length >= 1 && pk.context.speech.length >= 1);
    assert(pk._audio?.length === 1 && pk._images.length >= 2);
    return { lufs: pk.audio.lufs, flags: [...new Set(pk.flags.map(f => f.code))], silences: pk.audio.silences.length };
  });

  await check('blueprint: medição de linguagem; interpretação sem base e texto copiado são recusados; adaptar/remover/comparar', async () => {
    const m = await call('creative_reference', { projectId: pid, action: 'blueprint-measure', mediaName: 'talk.mp4' });
    const M = m.measure;
    assert(M.montage.shots >= 3, JSON.stringify(M.montage)); assert(M.visual.color && M.audio && M.windows.length);
    const dims = { montage: { observations: [{ id: 'o1', measure: 'montage.shotSeconds.median', text: 'planos de ~4–5 s' }, { id: 'o2', start: 4.9, end: 5.2, text: 'corte seco para barras' }], interpretations: [{ claim: 'cada bloco é uma ideia', basedOn: ['o1'], confidence: 0.4 }], techniques: [{ principle: 'um plano por ideia', purpose: 'dar tempo de leitura' }] } };
    await rejects(call('creative_reference', { projectId: pid, action: 'blueprint-save', mediaName: 'talk.mp4', measureId: M.id, dimensions: dims }), 'AUTHORIZATION_REQUIRED');
    await rejects(call('creative_reference', { projectId: pid, action: 'blueprint-save', mediaName: 'talk.mp4', measureId: M.id, authorization: { kind: 'own' }, dimensions: { montage: { ...dims.montage, interpretations: [{ claim: 'ritmo nervoso', basedOn: [], confidence: 0.9 }] } } }), 'INTERPRETATION_WITHOUT_BASIS');
    await rejects(call('creative_reference', { projectId: pid, action: 'blueprint-save', mediaName: 'talk.mp4', measureId: M.id, authorization: { kind: 'own' }, dimensions: { montage: { ...dims.montage, interpretations: [{ claim: 'ritmo nervoso', basedOn: ['o1'] }] } } }), 'CONFIDENCE_REQUIRED');
    await rejects(call('creative_reference', { projectId: pid, action: 'blueprint-save', mediaName: 'talk.mp4', measureId: M.id, authorization: { kind: 'own' }, dimensions: { montage: { ...dims.montage, observations: [...dims.montage.observations, { id: 'o3', start: 1, end: 3, text: 'o processo tem quatro etapas primeiro a gente transcreve depois corta em seguida' }] } } }), 'VERBATIM_REFERENCE_TEXT');
    const b = await call('creative_reference', { projectId: pid, action: 'blueprint-save', mediaName: 'talk.mp4', measureId: M.id, authorization: { kind: 'own', note: 'material sintético de QA' }, name: 'QA blueprint', dimensions: dims, principles: [{ text: 'mudar a imagem quando a ideia muda', basedOn: ['o2'] }] });
    const bid = b.blueprint.id;
    assert(b.blueprint.measured.montage && !JSON.stringify(b.blueprint).includes(OUT.replace(/\\/g, '\\\\')), 'blueprint não depende de caminho do arquivo');
    const ad = await call('creative_reference', { projectId: pid, action: 'adapt', blueprintId: bid, mode: 'follow-language', features: ['rhythm', 'color'] });
    assert(ad.adaptation.targets.rhythm && ad.adaptation.targets.color && ad.attachedTo === runId);
    const free = (await call('creative_reference', { projectId: pid, action: 'adapt', blueprintId: bid, mode: 'free', features: ['rhythm'] })).adaptation;
    assert.deepEqual(free.targets, {}); assert(free.principles.length);
    const st = await call('creative_production', { projectId: pid, action: 'status' });
    assert.equal(st.run.reference.mode, 'free');
    await call('creative_reference', { projectId: pid, action: 'adapt', blueprintId: bid, mode: 'follow-language', features: ['rhythm', 'color'] });
    const cmp = await call('creative_reference', { projectId: pid, action: 'compare', blueprintId: bid, observationId: obsId });
    assert(cmp.rows.some(r => r.feature === 'rhythm') && /forma/i.test(cmp.note));
    await call('creative_reference', { projectId: pid, action: 'detach', reason: 'teste' });
    assert.equal((await call('creative_production', { projectId: pid, action: 'status' })).run.reference, null);
    return { shots: M.montage.shots, cpm: M.montage.cutsPerMinute, rows: cmp.rows.map(r => `${r.metric}:${r.reference}→${r.result}`) };
  });

  await check('orçamento esgotado bloqueia mutações e libera leituras; usuário amplia', async () => {
    const st = await call('creative_production', { projectId: pid, action: 'status' });
    await call('creative_production', { projectId: pid, action: 'configure', budget: { mcpCalls: st.run.spent.mcpCalls + 1 } }, USER);
    await call('timeline_get', { projectId: pid });
    await call('timeline_get', { projectId: pid });
    await rejects(call('timeline_apply_operations', { projectId: pid, expectedRevision: te.getTimeline(pid).revision, operations: [{ type: 'addMarker', time: 2, label: 'y' }] }), 'PRODUCTION_BUDGET_EXHAUSTED');
    await call('timeline_get', { projectId: pid }); // leitura continua
    assert.equal((await call('creative_production', { projectId: pid, action: 'status' })).run.status, 'budget-exhausted');
    await rejects(call('creative_production', { projectId: pid, action: 'configure', budget: { mcpCalls: 999 } }), 'USER_DECISION_REQUIRED');
    await call('creative_production', { projectId: pid, action: 'configure', budget: { mcpCalls: 999 }, autonomy: 'produce-export' }, USER);
    assert.equal((await call('creative_production', { projectId: pid, action: 'status' })).run.status, 'active');
    return { ok: true };
  });

  await check('entrega: export verificado (ffprobe, sha256, duração), amostra e métricas operacionais', async () => {
    const job = await call('render_export', { projectId: pid, resolution: '720p' });
    const jobId = job.jobId || job.job?.id || job.id;
    const { renderService } = require('../../src/core/export/render-service');
    for (let i = 0; i < 240; i++) { const j = renderService.getJob(jobId); if (['completed', 'failed', 'cancelled'].includes(j?.status)) break; await new Promise(r => setTimeout(r, 500)); }
    assert.equal(renderService.getJob(jobId).status, 'completed');
    await rejects(call('creative_production', { projectId: pid, action: 'deliver', exportPath: path.join(root, 'package.json') }), 'EXPORT_PATH_NOT_ALLOWED');
    const s = await call('creative_production', { projectId: pid, action: 'sample', kind: 'raw', group: 'g1', mediaName: 'talk.mp4', start: 2, end: 6 });
    assert(s.sample.probe.duration > 3.5 && s.sample.probe.duration < 4.5);
    await rejects(call('creative_production', { projectId: pid, action: 'deliver', jobId, qaReport: { passed: false, metrics: { errorCount: 2 } }, final: true }), 'QA_FAILED');
    const d = await call('creative_production', { projectId: pid, action: 'deliver', jobId, limitations: ['material sintético'], final: true });
    assert(d.delivery.sha256 && d.delivery.probe.video && d.delivery.durationMatches, JSON.stringify(d.delivery).slice(0, 300));
    const again = await call('creative_production', { projectId: pid, action: 'deliver', jobId });
    assert.equal(again.replayed, true);
    const mt = await call('creative_production', { projectId: pid, action: 'metrics' });
    assert(mt.mcp.calls > 10 && mt.manualInterventions.timelineEdits >= 2 && mt.rebuilds === 1 && mt.recoveries === 1, JSON.stringify(mt).slice(0, 400));
    const rp = await call('creative_production', { projectId: pid, action: 'report' });
    assert.match(rp.validation.human, /avaliado por humano/);
    return { duration: d.delivery.probe.duration, calls: mt.mcp.calls, blocked: mt.mcp.blocked, renderJobs: mt.seconds.renderJobs };
  });

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${report.checks.length} verificações OK · ${OUT}`);
}
main().catch(e => { console.error('FAIL', e.code || '', e.stack || e); process.exit(1); });
