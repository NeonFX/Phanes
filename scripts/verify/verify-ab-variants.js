#!/usr/bin/env node
'use strict';
/**
 * Teste A/B de título e miniatura na Publicação: versões A/B/C guardadas na publicação, a principal sincronizada com a
 * proposta (e a aprovação que ela pede), as travas (miniatura do agente só do projeto, versões repetidas, teste só com o
 * vídeo na rede), os passos do Studio, o resultado virando preferência proposta e o histórico do que as vencedoras tinham.
 * Roda num storage temporário; nada do usuário é tocado e nada fala com a rede.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ab-'));
process.env.CREATIVE_STUDIO_STORAGE = tmp;
delete process.env.CREATIVE_STUDIO_APPDATA_DIR;

const { storage } = require('../../src/core');
const publishing = require('../../src/core/publishing/publishing');
const variantsMod = require('../../src/core/publishing/publishing-variants');
const { executePublishingTool } = require('../../src/mcp/tools/publishing');
const learning = require('../../src/core/direction/editorial-learning').editorialLearning;

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const throwsCode = (fn, code) => { try { fn(); } catch (err) { assert.strictEqual(err.code, code, `esperava ${code}, veio ${err.code}: ${err.message}`); return err; } assert.fail(`esperava erro ${code}`); };
const HUMAN = publishing.HUMAN, AGENT = { kind: 'agent', name: 'agente-teste' };
const ctx = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5d90000000049454e44ae426082', 'hex');
const STATE = path.join(publishing.ROOT_DIR, 'state.json');
const poke = (id, fn) => { const s = JSON.parse(fs.readFileSync(STATE, 'utf8')); fn(s.publications.find(p => p.id === id)); fs.writeFileSync(STATE, JSON.stringify(s)); };

(async () => {
  const project = storage.createProject({ title: 'QA A/B', format: '16:9', resolution: '720p', fps: 30 }), pid = project.id;
  const base = storage.projectPaths(pid).base;
  const thumbs = ['rosto.png', 'objeto.png', 'texto.png'].map(n => { const f = path.join(base, 'exports', n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, PNG); return f; });
  const outside = path.join(tmp, 'fora.png'); fs.writeFileSync(outside, PNG);
  const { publication: draft } = await publishing.prepare({ projectId: pid, title: 'Como editar mais rápido', assisted: true }, HUMAN);

  await check('versões do agente: principal entra na proposta e pede aprovação', async () => {
    const r = await executePublishingTool('publishing', { action: 'variants', publication: draft.id, variants: [
      { title: '7 atalhos que cortam sua edição pela metade', thumbnailPath: thumbs[0], note: 'número + benefício' },
      { title: 'Você edita devagar por causa disso?', thumbnailPath: thumbs[1], note: 'pergunta direta' },
      { title: 'Edição rápida: o método', thumbnailPath: thumbs[2] }
    ] }, ctx);
    assert.ok(r.ok);
    const v = r.publication.variants;
    assert.strictEqual(v.list.length, 3); assert.strictEqual(v.primary, 'A'); assert.strictEqual(v.status, 'draft');
    assert.deepStrictEqual(v.list.map(x => x.id), ['A', 'B', 'C']);
    assert.strictEqual(r.publication.metadata.title, '7 atalhos que cortam sua edição pela metade');
    assert.strictEqual(r.publication.metadata.thumbnail.name, 'rosto.png');
    assert.strictEqual(r.publication.state, 'awaiting_approval');
    assert.strictEqual(r.publication.approval.status, 'pending');
    assert.ok(!v.list[0].thumbnail.path, 'o agente não recebe caminhos');
    const full = publishing.getPublication(draft.id, { full: true });
    assert.strictEqual(full.variants.list[1].thumbnail.path, thumbs[1]);
    assert.strictEqual(publishing.thumbnailFile(draft.id, 'b'), thumbs[1]);
    assert.strictEqual(publishing.thumbnailFile(draft.id), thumbs[0]);
    assert.strictEqual(publishing.thumbnailFile(draft.id, 'Z'), null);
  });

  await check('travas: miniatura de fora, versões iguais, primary inválida, teste antes do envio', async () => {
    throwsCode(() => publishing.setVariants(draft.id, { variants: [{ title: 'X', thumbnailPath: outside }, { title: 'Y' }] }, AGENT), 'SOURCE_NOT_ALLOWED');
    throwsCode(() => publishing.setVariants(draft.id, { variants: [{ title: 'Igual', thumbnailPath: thumbs[0] }, { title: 'Igual', thumbnailPath: thumbs[0] }] }, AGENT), 'INVALID_ARGUMENTS');
    throwsCode(() => publishing.setVariants(draft.id, { variants: [{ title: 'X' }, { title: 'Y' }], primary: 'C' }, AGENT), 'INVALID_ARGUMENTS');
    throwsCode(() => publishing.setVariants(draft.id, { variants: [{ title: 'a' }, { title: 'b' }, { title: 'c' }, { title: 'd' }] }, AGENT), 'INVALID_ARGUMENTS');
    throwsCode(() => publishing.setVariants(draft.id, { variants: [{ title: '' }, { title: 'b' }] }, AGENT), 'INVALID_ARGUMENTS');
    throwsCode(() => publishing.startTest(draft.id, AGENT), 'INVALID_STATE');
    // o usuário pode escolher arquivo de fora do projeto
    const r = publishing.setVariants(draft.id, { variants: [{}, {}, { title: 'Edição rápida: o método', thumbnailPath: outside }] }, HUMAN);
    assert.strictEqual(r.publication.variants.list[2].thumbnail.path, outside);
    assert.strictEqual(r.publication.variants.list[0].title, '7 atalhos que cortam sua edição pela metade', 'campo ausente mantém o anterior');
  });

  await check('trocar a principal e editar a proposta mantêm as duas em sincronia', async () => {
    let r = publishing.setVariants(draft.id, { variants: [{}, {}, {}], primary: 'B' }, HUMAN);
    assert.strictEqual(r.publication.metadata.title, 'Você edita devagar por causa disso?');
    assert.strictEqual(r.publication.metadata.thumbnail.name, 'objeto.png');
    assert.strictEqual(r.publication.state, 'awaiting_approval', 'o usuário mexendo numa proposta do agente: continua esperando a aprovação dele');
    r = await publishing.update(draft.id, { title: 'Você edita devagar por causa DISSO?' }, HUMAN);
    assert.strictEqual(r.publication.variants.list.find(v => v.id === 'B').title, 'Você edita devagar por causa DISSO?');
    assert.strictEqual(r.publication.variants.primary, 'B');
  });

  await check('estado guardado: lixo em variants é descartado ao ler', async () => {
    const { publication: other } = await publishing.prepare({ projectId: pid, title: 'Outro', assisted: true }, HUMAN);
    poke(other.id, p => { p.variants = { list: 'quebrado' }; });
    assert.strictEqual(publishing.getPublication(other.id).variants, undefined);
    publishing.remove(other.id, HUMAN);
  });

  await check('teste no Studio: passos, textos e arquivos; envio fecha a edição da proposta', async () => {
    poke(draft.id, p => { p.state = 'published'; p.remote = { id: 'vidAB123', url: 'https://youtu.be/vidAB123' }; p.approval = { status: 'approved' }; });
    await assert.rejects(publishing.update(draft.id, { title: 'mudou' }, HUMAN), e => e.code === 'INVALID_STATE');
    const r = await executePublishingTool('publishing', { action: 'test-start', publication: draft.id }, ctx);
    assert.ok(r.ok); assert.strictEqual(r.publication.variants.status, 'running');
    assert.strictEqual(r.studio.kind, 'título e miniatura');
    assert.strictEqual(r.studio.studioUrl, 'https://studio.youtube.com/video/vidAB123/edit');
    assert.strictEqual(r.studio.versions.length, 3);
    assert.ok(r.studio.steps.some(s => /Testar e comparar/.test(s)));
    assert.ok(/Mantenha a versão B/.test(r.studio.steps[2]), r.studio.steps[2]);
    // depois do envio, ajustar uma versão secundária não mexe no que está na rede
    const before = publishing.getPublication(draft.id).metadata.title;
    const s = publishing.setVariants(draft.id, { variants: [{ title: '7 atalhos que cortam a edição pela metade' }, {}, {}] }, HUMAN);
    assert.strictEqual(s.publication.metadata.title, before);
    assert.strictEqual(s.publication.variants.status, 'running');
  });

  await check('resultado: fatias coerentes, vencedora vira preferência proposta (nada ativo)', async () => {
    throwsCode(() => publishing.recordTestResult(draft.id, { winner: 'D' }, AGENT), 'INVALID_ARGUMENTS');
    throwsCode(() => publishing.recordTestResult(draft.id, { winner: 'B', shares: { A: 51, B: 30, C: 19 } }, AGENT), 'INVALID_ARGUMENTS');
    throwsCode(() => publishing.recordTestResult(draft.id, { winner: 'A', shares: { A: 140 } }, AGENT), 'INVALID_ARGUMENTS');
    const r = await executePublishingTool('publishing', { action: 'test-result', publication: draft.id, winner: 'A', shares: { A: 48.4, B: 31.6, C: 20 } }, ctx);
    assert.ok(r.ok); assert.strictEqual(r.publication.variants.status, 'done'); assert.strictEqual(r.publication.variants.winner, 'A');
    assert.deepStrictEqual(r.publication.variants.shares, { A: 48.4, B: 31.6, C: 20 });
    assert.ok(r.learning.proposed, JSON.stringify(r.learning));
    assert.ok(/número/.test(r.learning.feedback), r.learning.feedback);
    const pref = learning.get(pid);
    const entry = pref.pending.find(e => e.origin?.kind === 'ab-test');
    assert.ok(entry, 'preferência proposta'); assert.strictEqual(entry.state, 'proposed'); assert.strictEqual(entry.category, 'narrative');
    assert.ok(!pref.active.some(e => e.origin?.kind === 'ab-test'), 'nada vira regra sem o usuário');
    throwsCode(() => publishing.setVariants(draft.id, { variants: [{ title: 'x' }, { title: 'y' }] }, HUMAN), 'INVALID_STATE');
    throwsCode(() => publishing.startTest(draft.id, HUMAN), 'INVALID_STATE');
  });

  await check('histórico: o que as vencedoras tinham contra as perdedoras', async () => {
    // mais dois testes concluídos: pergunta perde nos dois, número ganha num
    for (const [titles, winner] of [[['3 erros que travam o seu render', 'Por que o render trava?'], 'A'], [['Cor de cinema sem LUT pago', 'Você gradua cor errado?'], 'A']]) {
      const { publication: p } = await publishing.prepare({ projectId: pid, title: titles[0], provider: 'youtube', assisted: true }, HUMAN);
      publishing.setVariants(p.id, { variants: titles.map(t => ({ title: t })) }, HUMAN);
      poke(p.id, x => { x.state = 'published'; x.remote = { id: `v${p.id.slice(-6)}` }; });
      publishing.startTest(p.id, HUMAN);
      publishing.recordTestResult(p.id, { winner }, HUMAN);
    }
    const h = await executePublishingTool('publishing', { action: 'test-history' }, { ...ctx, scopes: ['read'] });
    assert.strictEqual(h.count, 3); assert.strictEqual(h.tests.length, 3);
    const q = h.patterns.find(p => p.feature === 'question');
    assert.ok(q && q.winners === 0 && q.losers > 0.5, JSON.stringify(h.patterns));
    const n = h.patterns.find(p => p.feature === 'number');
    assert.ok(n && n.winners > n.losers, JSON.stringify(n));
    assert.ok(Number.isFinite(h.titleLength.winners));
    assert.ok(/ESTE canal/.test(h.reading));
    const f = variantsMod.featuresOf('Você NUNCA mais vai errar: 5 dicas (2026)?');
    assert.deepStrictEqual([f.number, f.question, f.direct, f.caps, f.colon, f.negative, f.brackets], [true, true, true, true, true, true, true]);
    assert.strictEqual(Object.values(variantsMod.featuresOf('simples')).filter(x => x === true).length, 0);
  });

  await check('outras redes e escopo de leitura', async () => {
    const { publication: ig } = await publishing.prepare({ projectId: pid, title: 'Reel', provider: 'instagram' }, HUMAN);
    publishing.setVariants(ig.id, { variants: [{ title: 'Um' }, { title: 'Dois' }] }, HUMAN);
    poke(ig.id, x => { x.state = 'published'; x.remote = { manual: true, url: 'https://instagram.com/p/x' }; });
    throwsCode(() => publishing.startTest(ig.id, HUMAN), 'NOT_SUPPORTED');
    await assert.rejects(executePublishingTool('publishing', { action: 'variants', publication: ig.id, variants: null }, { ...ctx, scopes: ['read'] }), /Permissão negada/);
    const cleared = await executePublishingTool('publishing', { action: 'variants', publication: ig.id, variants: null }, ctx);
    assert.strictEqual(cleared.publication.variants, undefined);
  });

  console.log(`\nverify-ab-variants: ${passed} verificações ok`);
  await publishing.idle();
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(err => { console.error(err); process.exitCode = 1; });
