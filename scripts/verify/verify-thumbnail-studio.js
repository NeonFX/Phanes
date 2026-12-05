#!/usr/bin/env node
'use strict';
/**
 * Miniaturas feitas no programa (thumbnail_studio): quadros medidos e distantes entre si, folha de contato para o
 * agente, candidatas 1280×720 em layouts distintos com o kit do projeto, quadros pedidos pelo agente, escopos,
 * lista/keep/remove, poda dos conjuntos antigos e a candidata aceita como miniatura de um rascunho de publicação.
 * Vídeo sintético (FFmpeg: padrão de teste com um trecho borrado e um trecho escuro). Storage temporário.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-thumbs-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te, mediaService: media } = require(path.join(ROOT, 'src/core'));
const ts = require(path.join(ROOT, 'src/core/publishing/thumbnail-studio'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;

let passed = 0;
const check = async (name, fn) => { const t = Date.now(); await fn(); passed++; console.log(`  ok  ${name} (${Date.now() - t} ms)`); };
const agent = { clientName: 'agente-teste', transport: 'http', scopes: ['read', 'edit'] };
const call = (args, ctx = agent) => executeMcpTool('thumbnail_studio', args, ctx);
const jpegSize = file => { // largura × altura do SOF0/SOF2
  const b = fs.readFileSync(file); let i = 2;
  while (i < b.length) { const m = b[i + 1], len = b.readUInt16BE(i + 2); if (m === 0xc0 || m === 0xc2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; i += 2 + len; }
  return null;
};

(async () => {
  try {
    const p = storage.createProject({ title: 'Como editar 3x mais rápido: o método', resolution: '1080p', fps: 30 }), pid = p.id;
    // 0–8 s nítido e colorido; 8–12 s borrado; 12–16 s quase preto
    const src = path.join(OUT, 'gravacao.mp4');
    const r = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=16', '-vf', "boxblur=enable='between(t,8,12)':luma_radius=18:luma_power=3,eq=enable='gte(t,12)':brightness=-0.85", '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', src], { windowsHide: true, encoding: 'utf8' });
    if (r.status) throw new Error(r.stderr);
    await media.importLocalMedia(pid, src, { targetName: 'gravacao.mp4' });
    const info = (await media.listMedia(pid)).find(m => m.name === 'gravacao.mp4');
    te.applyOperations(pid, [{ type: 'addMedia', clipId: 'cam', mediaName: 'gravacao.mp4', trackId: 'v1', duration: info.duration }], { client: 'teste' });
    const tl0 = te.getTimeline(pid);

    let fr;
    await check('frames: melhores quadros, distantes, longe do borrado e do escuro, com folha para olhar', async () => {
      fr = await call({ action: 'frames', projectId: pid, count: 4, samples: 16 }, { ...agent, scopes: ['read'] });
      assert.ok(fr.frames.length >= 3, 'quadros');
      for (const f of fr.frames) assert.ok(f.time < 8, `quadro ruim escolhido em ${f.time} s`);
      const ts2 = fr.frames.map(f => f.time).sort((a, b) => a - b);
      for (let i = 1; i < ts2.length; i++) assert.ok(ts2[i] - ts2[i - 1] >= 1.1, 'quadros distantes entre si');
      assert.equal(fr._images?.length, 1, 'folha de contato');
      assert.ok(fr._frames === undefined, 'buffers internos não vazam');
      assert.match(fr.note, /não são medidos/i);
    });

    let set;
    await check('propose: 3 candidatas 1280×720 < 2 MB, layouts distintos, kit do projeto, dentro da pasta', async () => {
      set = await call({ action: 'propose', projectId: pid, text: '3x mais rápido', highlight: 'rápido' });
      assert.equal(set.candidates.length, 3);
      assert.equal(new Set(set.candidates.map(c => c.layout)).size, 3, 'layouts distintos');
      const base = storage.projectPaths(pid).base;
      for (const c of set.candidates) {
        assert.ok(c.file.startsWith(base), 'arquivo dentro do projeto');
        assert.deepEqual(jpegSize(c.file), [1280, 720]);
        assert.ok(fs.statSync(c.file).size < 2 * 1024 * 1024);
        assert.ok(c.time < 8, 'quadro bom');
      }
      assert.equal(set._images.length, 3, 'imagens para o agente conferir');
      assert.ok(set.kit.source, 'kit gráfico');
      assert.equal(te.getTimeline(pid).revision, tl0.revision, 'não mexe na timeline');
    });

    await check('propose com quadros e foco pedidos pelo agente; texto padrão sai do título', async () => {
      const r2 = await call({ action: 'propose', projectId: pid, candidates: [{ time: 2.5, layout: 'full', focus: { x: 0.3, y: 0.4, h: 0.3 } }, { time: 5.2, text: 'O método', layout: 'split', side: 'right' }], evidence: false });
      assert.equal(r2.candidates.length, 2);
      assert.equal(r2.candidates[0].layout, 'full'); assert.equal(r2.candidates[0].focus.source, 'agente');
      assert.ok(Math.abs(r2.candidates[0].time - 2.5) < 0.05);
      assert.equal(r2.candidates[1].text, 'O método');
      assert.equal(r2.text, 'Como editar 3x mais rápido', 'frase curta a partir do título');
      assert.equal(r2._images, undefined);
    });

    await check('escopos: frames e list só leitura; propose exige edição', async () => {
      await assert.rejects(call({ action: 'propose', projectId: pid, text: 'x' }, { ...agent, scopes: ['read'] }), /permiss|scope|escopo/i);
      const l = await call({ action: 'list', projectId: pid }, { ...agent, scopes: ['read'] });
      assert.equal(l.sets.length, 2);
      assert.equal(l.sets[0].candidates.length, 2, 'mais recente primeiro');
    });

    await check('a candidata vale como miniatura proposta pelo agente num rascunho', async () => {
      const pub = require(path.join(ROOT, 'src/core/publishing/publishing'));
      // rascunho criado pela pessoa; o agente propõe a miniatura (regra: arquivo do agente só dentro do projeto)
      const prep = await pub.prepare({ provider: 'youtube', assisted: true, projectId: pid, title: 'Rascunho' }, pub.HUMAN);
      const id = (prep.publication || prep).id;
      const agentActor = { kind: 'agent', name: 'agente-teste' };
      const ok = set.candidates[0].file;
      const up = await pub.update(id, { thumbnailPath: ok }, agentActor);
      assert.equal((up.publication || up).metadata.thumbnail.name, path.basename(ok));
      const outside = path.join(OUT, 'fora.jpg'); fs.copyFileSync(ok, outside);
      await assert.rejects(pub.update(id, { thumbnailPath: outside }, agentActor), e => e.code === 'SOURCE_NOT_ALLOWED');
      try { await pub.remove(id, pub.HUMAN); } catch {}
    });

    await check('keep protege da poda; conjuntos antigos são apagados', async () => {
      await call({ action: 'keep', projectId: pid, candidateId: set.candidates[1].id });
      for (let i = 0; i < 8; i++) await call({ action: 'propose', projectId: pid, text: `Teste ${i}`, count: 1, candidates: [{ time: 1 + i * 0.5, layout: 'full' }], evidence: false });
      assert.ok(fs.existsSync(set.candidates[1].file), 'guardada');
      assert.ok(!fs.existsSync(set.candidates[0].file), 'antiga apagada');
      const l = ts.list(pid, { limit: 8 });
      assert.ok(l.sets.length <= 9);
    });

    await check('adjust refaz uma candidata no lugar: outro layout, quadro vizinho e texto; as outras ficam', async () => {
      const r = await call({ action: 'propose', projectId: pid, text: 'Ajustar', evidence: false });
      const [a, b] = r.candidates;
      const wanted = a.layout === 'full' ? 'split' : 'full';
      const one = await call({ action: 'adjust', projectId: pid, candidateId: a.id, layout: wanted });
      assert.equal(one.candidate.layout, wanted);
      assert.equal(one.replaced, a.id);
      assert.ok(fs.existsSync(one.candidate.file) && !fs.existsSync(a.file));
      const two = await call({ action: 'adjust', projectId: pid, candidateId: one.candidate.id, step: 1, text: 'Outro texto' });
      assert.equal(two.candidate.text, 'Outro texto');
      assert.equal(two.candidate.layout, wanted);
      assert.ok(two.candidate.time >= one.candidate.time);
      const set = (await call({ action: 'list', projectId: pid, limit: 1 })).sets[0];
      assert.deepEqual(set.candidates.map(c => c.id), [two.candidate.id, ...r.candidates.slice(1).map(c => c.id)]);
      assert.ok(fs.existsSync(b.file));
      await assert.rejects(call({ action: 'adjust', projectId: pid, candidateId: a.id, layout: 'full' }), /não encontrada/);
      await assert.rejects(call({ action: 'adjust', projectId: pid, candidateId: two.candidate.id, layout: 'full' }, { ...agent, scopes: ['read'] }), /permiss|scope|escopo/i);
    });

    await check('remove apaga a candidata e o arquivo', async () => {
      const r3 = await call({ action: 'propose', projectId: pid, text: 'Apagar', count: 1, evidence: false });
      const c = r3.candidates[0];
      await call({ action: 'remove', projectId: pid, candidateId: c.id });
      assert.ok(!fs.existsSync(c.file));
      await assert.rejects(call({ action: 'remove', projectId: pid, candidateId: c.id }), /não encontrada/);
      assert.throws(() => ts.fileFor(pid, '../x'), /inválida/);
    });

    await check('frase curta: tira emoji e hashtag, corta conectivo no fim', async () => {
      assert.equal(ts.hookFrom('🔥 Como editar vídeos longos de forma rápida e simples #shorts'), 'Como editar vídeos longos');
      assert.equal(ts.hookFrom('Guia: ajuste de áudio'), 'Guia');
      assert.equal(ts.hookFrom('Edição pela fala'), 'Edição pela fala');
    });

    console.log(`[verify-thumbnail-studio] ${passed} verificações passaram.`);
  } catch (err) {
    console.error(err); process.exitCode = 1;
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
