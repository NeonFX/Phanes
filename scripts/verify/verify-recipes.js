#!/usr/bin/env node
'use strict';
/**
 * Receitas: diário das chamadas que mudam o projeto, captura em receita portátil (clipes viram seletores e referências a
 * passos), execução em outro projeto pelas próprias ferramentas, parâmetros, parada no erro e retomada, validação,
 * exportar/importar e permissões. Storage temporário; nada do usuário é tocado.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-recipes-'));
process.env.CREATIVE_STUDIO_STORAGE = tmp;
delete process.env.CREATIVE_STUDIO_APPDATA_DIR;

const { storage } = require('../../src/core');
const { executeMcpTool } = require('../../src/mcp/tools');
const { timelineEngine } = require('../../src/core/timeline/timeline-engine');
const recipes = require('../../src/mcp/recipes');

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const ctx = { clientName: 'agente-teste', transport: 'mcp', scopes: ['read', 'edit'] };
const call = (tool, args) => executeMcpTool(tool, args, ctx);
const rejectsCode = async (p, code) => { try { await p; } catch (err) { assert.strictEqual(err.code, code, `esperava ${code}, veio ${err.code}: ${err.message}`); return err; } assert.fail(`esperava ${code}`); };
const texts = pid => timelineEngine.getTimeline(pid).clips.filter(c => c.type === 'text').sort((a, b) => a.start - b.start);
const byText = (pid, t) => timelineEngine.getTimeline(pid).clips.find(c => c.type === 'text' && (c.text === t || c.content === t || c.label === t || JSON.stringify(c).includes(`"${t}"`)));
const kfOf = c => JSON.stringify(c.keyframes || c.animation || {});

(async () => {
  const A = storage.createProject({ title: 'Formato A', format: '16:9', resolution: '720p', fps: 30 }).id;
  const B = storage.createProject({ title: 'Episódio B', format: '16:9', resolution: '720p', fps: 30 }).id;

  let seqs;
  await check('diário: chamadas que mudam o projeto, com os clipes criados; desfazer marca o passo', async () => {
    await call('timeline_add_text', { projectId: A, text: 'Título do episódio', start: 0, duration: 3 });
    const t1 = texts(A)[0].id;
    await call('timeline_set_keyframe', { projectId: A, clipId: t1, property: 'opacity', time: 0, value: 0, easing: 'cubic-out' });
    await call('timeline_set_keyframe', { projectId: A, clipId: t1, property: 'opacity', time: 0.4, value: 1 });
    await call('timeline_add_text', { projectId: A, text: 'Rodapé', start: 1, duration: 2 });
    const t2 = byText(A, 'Rodapé').id;
    await call('timeline_set_transform', { projectId: A, clipId: t2, y: 0.32 });
    await call('timeline_add_text', { projectId: A, text: 'Engano', start: 2, duration: 1 });
    await call('timeline_undo', { projectId: A });
    await call('timeline_get', { projectId: A }); // leitura: não entra
    const j = recipes.journal(A, { limit: 50 });
    assert.strictEqual(j.entries.length, 6, JSON.stringify(j.entries.map(e => e.tool)));
    assert.ok(j.entries[0].undone && j.entries[0].tool === 'timeline_add_text', 'o último add foi desfeito');
    assert.ok(!j.entries.some(e => e.tool === 'timeline_get' || e.tool === 'timeline_undo'));
    assert.strictEqual(j.entries.find(e => e.seq === 1).created, 1);
    seqs = j.entries.filter(e => !e.undone).map(e => e.seq).sort((a, b) => a - b);
  });

  let rid;
  await check('captura: clipes criados por passos anteriores viram referência ao passo', async () => {
    const r = await call('recipes', { action: 'capture', projectId: A, name: 'Abertura com rodapé', tags: ['abertura'], folder: 'Formatos' });
    assert.ok(r.portability.portable, JSON.stringify(r.portability));
    const st = r.recipe.steps;
    assert.strictEqual(st.length, 5);
    assert.deepStrictEqual(st.map(s => s.tool), ['timeline_add_text', 'timeline_set_keyframe', 'timeline_set_keyframe', 'timeline_add_text', 'timeline_set_transform']);
    assert.strictEqual(st[1].args.clipId, '{{step:1.created:0}}');
    assert.strictEqual(st[2].args.clipId, '{{step:1.created:0}}');
    assert.strictEqual(st[4].args.clipId, '{{step:4.created:0}}');
    assert.ok(!('projectId' in st[0].args));
    assert.deepStrictEqual(r.recipe.origin.seqs, seqs);
    rid = r.recipe.id;
  });

  await check('executar em outro projeto: aponta para os clipes de lá, não mexe nos que já existiam', async () => {
    await call('timeline_add_text', { projectId: B, text: 'Já estava aqui', start: 5, duration: 2 });
    const pre = byText(B, 'Já estava aqui');
    const dry = await call('recipes', { action: 'run', recipeId: rid, projectId: B, dryRun: true });
    assert.strictEqual(dry.dryRun, true); assert.strictEqual(texts(B).length, 1, 'simulação não muda nada');
    assert.strictEqual(dry.steps[0].status, 'ready'); assert.strictEqual(dry.steps[1].status, 'unresolved', 'passo criado só existe ao rodar');
    const r = await call('recipes', { action: 'run', recipeId: rid, projectId: B });
    assert.ok(r.completed, JSON.stringify(r.steps)); assert.strictEqual(r.done, 5);
    const title = byText(B, 'Título do episódio'), foot = byText(B, 'Rodapé'), old = byText(B, 'Já estava aqui');
    assert.ok(title && foot);
    assert.ok(/cubic-out/.test(kfOf(title)), `keyframes no título novo: ${kfOf(title)}`);
    assert.strictEqual(kfOf(old), kfOf(pre), 'o clipe que já existia ficou igual');
    assert.ok(Math.abs((foot.transform?.y ?? foot.y) - 0.32) < 1e-9, JSON.stringify(foot.transform));
    assert.strictEqual(recipes.get(rid).recipe.uses, 1);
  });

  await check('seletores e parâmetros numa receita escrita pelo agente', async () => {
    const s = await call('recipes', { action: 'save', name: 'Cartela + limpeza', notes: 'abre com a cartela e tira os textos antigos', steps: [
      { tool: 'timeline_set_transform', args: { clipId: '{{clip:last:text}}', scale: 1.1 }, note: 'destaca o último texto' },
      { tool: 'timeline_add_text', args: { text: '{{param:cartela}}', start: 0, duration: 2 } },
      { tool: 'timeline_set_keyframe', args: { clipId: '{{step:2.created:0}}', property: 'scale', time: 0, value: 0.9, easing: 'back-out(1.7)' } },
      { tool: 'timeline_delete_clips', args: { clipIds: ['{{clips:text}}'] } }
    ], params: [{ name: 'cartela', description: 'texto da cartela' }] });
    assert.deepStrictEqual(s.recipe.params.map(p => [p.name, p.required]), [['cartela', true]]);
    const id = s.recipe.id;
    await rejectsCode(call('recipes', { action: 'run', recipeId: id, projectId: B }), 'PARAM_REQUIRED');
    const dry = await call('recipes', { action: 'run', recipeId: id, projectId: B, dryRun: true, params: { cartela: 'EP. 12' } });
    const allText = texts(B).map(c => c.id);
    assert.deepStrictEqual(dry.steps[3].args.clipIds, allText, 'lista achatada com os textos de B');
    assert.strictEqual(dry.steps[0].args.clipId, allText[allText.length - 1]);
    assert.strictEqual(dry.steps[1].args.text, 'EP. 12');
    assert.strictEqual(dry.steps[1].args.projectId, B);
    // roda só até a cartela (o passo 4 apagaria tudo): vira outra receita sem o último passo
    const keep = await call('recipes', { action: 'duplicate', recipeId: id, name: 'Só a cartela' });
    const upd = await call('recipes', { action: 'update', recipeId: keep.recipe.id, steps: keep.recipe.steps.slice(0, 3) });
    assert.strictEqual(upd.recipe.stepCount ?? upd.recipe.steps.length, 3);
    const r = await call('recipes', { action: 'run', recipeId: keep.recipe.id, projectId: B, params: { cartela: 'EP. 12' } });
    assert.ok(r.completed, JSON.stringify(r.steps));
    assert.ok(/back-out/.test(kfOf(byText(B, 'EP. 12'))));
    // e a de limpeza num projeto descartável
    const C = storage.createProject({ title: 'C', format: '9:16', resolution: '720p', fps: 30 }).id;
    await rejectsCode(call('recipes', { action: 'run', recipeId: id, projectId: C, params: { cartela: 'x' } }).then(x => { if (!x.completed) { const e = new Error(x.steps.find(s => s.status === 'failed').error); e.code = x.steps.find(s => s.status === 'failed').code; throw e; } }), 'SELECTOR_EMPTY');
    await call('timeline_add_text', { projectId: C, text: 'velho', start: 3, duration: 1 });
    const r2 = await call('recipes', { action: 'run', recipeId: id, projectId: C, params: { cartela: 'novo' } });
    assert.ok(r2.completed, JSON.stringify(r2.steps)); assert.strictEqual(texts(C).length, 0);
  });

  await check('passo sem seletor fica marcado; parar no erro e retomar com startAt', async () => {
    await call('timeline_add_text', { projectId: A, text: 'Meio', start: 0.5, duration: 1 });
    const mid = byText(A, 'Meio').id;
    await call('timeline_set_transform', { projectId: A, clipId: texts(A)[1].id, x: 0.1 });
    const last = recipes.journal(A, { limit: 1 }).entries[0].seq;
    const cap = await call('recipes', { action: 'capture', projectId: A, seqs: [last], name: 'Ajuste pontual' });
    assert.strictEqual(cap.portability.portable, false); assert.ok(cap.portability.steps[0].unresolved.includes('clipId'));
    const skipped = await call('recipes', { action: 'run', recipeId: cap.recipe.id, projectId: B });
    assert.strictEqual(skipped.steps[0].status, 'skipped'); assert.strictEqual(skipped.done, 0);
    const own = await call('recipes', { action: 'run', recipeId: cap.recipe.id, projectId: A, includeNonPortable: true });
    assert.ok(own.completed); assert.ok(mid);
    const bad = await call('recipes', { action: 'save', name: 'Com erro', steps: [
      { tool: 'timeline_add_text', args: { text: 'um', start: 0, duration: 1 } },
      { tool: 'timeline_set_transform', args: { clipId: 'nao-existe', y: 0.1 } },
      { tool: 'timeline_add_text', args: { text: 'três', start: 1, duration: 1 } }
    ] });
    const r = await call('recipes', { action: 'run', recipeId: bad.recipe.id, projectId: B });
    assert.strictEqual(r.completed, false); assert.strictEqual(r.stoppedAt, 2); assert.strictEqual(r.done, 1);
    assert.ok(!byText(B, 'três'));
    const fixed = bad.recipe.steps.map((s, i) => i === 1 ? { ...s, args: { clipId: '{{clip:last:text}}', y: 0.1 } } : s);
    await call('recipes', { action: 'update', recipeId: bad.recipe.id, steps: fixed });
    const r2 = await call('recipes', { action: 'run', recipeId: bad.recipe.id, projectId: B, startAt: 2 });
    assert.ok(r2.completed, JSON.stringify(r2.steps)); assert.strictEqual(r2.steps[0].status, 'skipped'); assert.ok(byText(B, 'três'));
  });

  await check('validação: ferramenta desconhecida ou proibida, marcador inválido, passo futuro', async () => {
    for (const steps of [
      [{ tool: 'nao_existe', args: {} }],
      [{ tool: 'publishing', args: { action: 'prepare' } }],
      [{ tool: 'project_delete', args: {} }],
      [{ tool: 'timeline_add_text', args: { text: '{{clips:qualquer}}' } }],
      [{ tool: 'timeline_set_transform', args: { clipId: '{{step:1.created:0}}' } }],
      []
    ]) await rejectsCode(call('recipes', { action: 'save', name: 'x', steps }), 'INVALID_ARGUMENTS');
    await rejectsCode(call('recipes', { action: 'save', steps: [{ tool: 'timeline_add_text', args: { text: 'a' } }] }), 'INVALID_ARGUMENTS');
  });

  await check('exportar e importar (arquivo do projeto); agente não lê arquivo de fora', async () => {
    const ex = await call('recipes', { action: 'export', recipeId: rid, projectId: A });
    assert.ok(fs.existsSync(ex.file) && ex.file.startsWith(storage.projectPaths(A).base));
    assert.strictEqual(ex.document.format, 'phanes-recipe');
    const im = await call('recipes', { action: 'import', file: ex.file, projectId: A });
    assert.strictEqual(im.recipe.name, 'Abertura com rodapé (2)');
    assert.deepStrictEqual(im.recipe.steps, recipes.get(rid).recipe.steps);
    const outside = path.join(tmp, 'fora.recipe.json'); fs.writeFileSync(outside, JSON.stringify(ex.document));
    await rejectsCode(call('recipes', { action: 'import', file: outside, projectId: A }), 'SOURCE_NOT_ALLOWED');
    const viaDoc = await call('recipes', { action: 'import', document: JSON.stringify(ex.document) });
    assert.strictEqual(viaDoc.recipe.name, 'Abertura com rodapé (3)');
    await rejectsCode(call('recipes', { action: 'import', document: { format: 'outro' } }), 'INVALID_FILE');
  });

  await check('biblioteca: listar, filtrar, apagar; escopo de leitura não executa', async () => {
    const all = await call('recipes', { action: 'list' });
    assert.ok(all.total >= 6); assert.deepStrictEqual(all.folders, ['Formatos']);
    assert.strictEqual((await call('recipes', { action: 'list', folder: 'Formatos' })).recipes.length, 3, 'a original e as duas importadas');
    assert.ok((await call('recipes', { action: 'list', query: 'cartela' })).recipes.length >= 1);
    assert.ok((await call('recipes', { action: 'list', tags: ['abertura'] })).recipes.every(r => r.tags.includes('abertura')));
    const read = { ...ctx, scopes: ['read'] };
    assert.ok((await executeMcpTool('recipes', { action: 'get', recipeId: rid }, read)).recipe.steps.length === 5);
    await assert.rejects(executeMcpTool('recipes', { action: 'run', recipeId: rid, projectId: B }, read), /Permissão negada/);
    const d = await call('recipes', { action: 'delete', recipeId: rid });
    assert.strictEqual(d.deleted, rid);
    await rejectsCode(call('recipes', { action: 'get', recipeId: rid }), 'RECIPE_NOT_FOUND');
    // o próprio recipes não entra no diário
    assert.ok(!recipes.journal(B, { limit: 150 }).entries.some(e => e.tool === 'recipes'));
  });

  await check('guia do agente: receitas, teste A/B, ênfase, gancho, cor e estabilização documentados', async () => {
    const g = require(path.join(__dirname, '../..', 'src/mcp/guide.js'));
    assert.ok(g.SERVER_INSTRUCTIONS.length < 4500, `SERVER_INSTRUCTIONS com ${g.SERVER_INSTRUCTIONS.length} caracteres`);
    assert.ok(g.GUIDE_TOPICS.some(t => t.id === 'receitas'), 'tema receitas no manual');
    for (const s of ['recipes journal', 'dryRun', 'test-start', 'test-result', 'test-history', 'retention emphasis', 'retention hook', 'color_grade', 'stabilize', 'timeline action=motion']) {
      assert.ok(g.TIER_S_GUIDE.includes(s), `guia sem "${s}"`);
    }
  });

  console.log(`\nverify-recipes: ${passed} verificações ok`);
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(err => { console.error(err); process.exitCode = 1; });
