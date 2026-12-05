#!/usr/bin/env node
'use strict';
/**
 * Kit de marca e modelos do usuário, num armazenamento temporário:
 *  - kit: salva, logo vira PNG com dimensões, padrão para projetos novos;
 *  - aplicar: títulos e legendas reestilizados (fonte, cor, caixa, tipo de legenda), logo na faixa Marca
 *    no canto certo, acompanhando o fim do vídeo e sem alongar a produção; textos novos já saem na marca;
 *    tirar a marca limpa tudo; desfazer volta;
 *  - modelo: salvar separa a gravação (sugestão pela faixa principal) de vinheta, encerramento, trilha e
 *    lower-third; criar monta vinheta + encerramento + marcador; preencher com uma gravação nova move o
 *    encerramento, estica a trilha e põe o lower-third no lugar, num desfazer só;
 *  - MCP: as ações públicas existem e funcionam.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-brand-tpl-'));
process.env.CREATIVE_STUDIO_STORAGE = path.join(OUT, 'workspace');
process.env.CREATIVE_STUDIO_APPDATA_DIR = path.join(OUT, 'appdata');
process.env.CREATIVE_STUDIO_LEGACY_WORKSPACE = path.join(OUT, 'empty-legacy');
const ROOT = path.resolve(__dirname, '../..');
const { storage, timelineEngine: te } = require(path.join(ROOT, 'src/core'));
const { brandKits } = require(path.join(ROOT, 'src/core/project/brand-kits'));
const { projectTemplates } = require(path.join(ROOT, 'src/core/project/project-templates'));
const { mediaService } = require(path.join(ROOT, 'src/core/media/media-service'));
const { executeMcpTool } = require(path.join(ROOT, 'src/mcp/tools'));
const ffmpeg = require(path.join(ROOT, 'src/integrations/tool-locator')).getToolCapabilities().ffmpeg.path;
const { createCanvas } = require(path.join(ROOT, 'node_modules/@napi-rs/canvas'));

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };
const ff = args => { const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args], { windowsHide: true }); if (r.status !== 0) throw new Error(String(r.stderr)); };
const video = (file, secs, color) => ff(['-f', 'lavfi', '-i', `color=c=${color}:s=640x360:r=30:d=${secs}`, '-f', 'lavfi', '-i', `sine=f=440:d=${secs}`, '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
const audio = (file, secs) => ff(['-f', 'lavfi', '-i', `sine=f=220:d=${secs}`, '-c:a', 'aac', file]);
const agent = { clientName: 'agente-teste', transport: 'stdio', scopes: ['read', 'edit'] };

(async () => {
  try {
    const src = path.join(OUT, 'src'); fs.mkdirSync(src);
    video(path.join(src, 'vinheta.mp4'), 2, 'red');
    video(path.join(src, 'episodio1.mp4'), 12, 'blue');
    video(path.join(src, 'encerramento.mp4'), 3, 'green');
    audio(path.join(src, 'trilha.m4a'), 40);
    video(path.join(src, 'episodio2.mp4'), 20, 'gray');
    const cv = createCanvas(300, 100); const g = cv.getContext('2d'); g.fillStyle = '#f2b84b'; g.fillRect(0, 0, 300, 100);
    fs.writeFileSync(path.join(src, 'logo.png'), await cv.encode('png'));

    let kit;
    await check('kit: salvar, logo em PNG com dimensões, primeiro kit vira o padrão', async () => {
      kit = brandKits.save({ name: 'Canal QA', colors: { primary: '#ff3366', background: '#111122' }, fonts: { heading: 'EB Garamond', body: 'Inter' }, captions: { preset: 'highlight', uppercase: true, position: 'middle' }, logoPlacement: { corner: 'bottom-left', size: 0.1 } });
      assert.equal(kit.isDefault, true);
      kit = await brandKits.setLogo(kit.id, { sourcePath: path.join(src, 'logo.png') });
      assert.deepEqual([kit.logo.width, kit.logo.height], [300, 100]);
      assert.ok(fs.existsSync(brandKits.logoPath(kit.id)));
      const second = brandKits.save({ name: 'Outro' });
      assert.equal(second.isDefault, false);
      assert.equal(brandKits.list().kits.length, 2);
      assert.throws(() => brandKits.save({ id: 'brand-nao-existe' }), e => e.status === 404);
    });

    // projeto de episódio: vinheta + gravação + encerramento, trilha cobrindo, lower-third dentro, legendas
    const pid = storage.createProject({ title: 'Episódio 1', resolution: '1080p', fps: 30 }).id;
    for (const f of ['vinheta.mp4', 'episodio1.mp4', 'encerramento.mp4', 'trilha.m4a']) await mediaService.importLocalMedia(pid, path.join(src, f), { proxy: false });
    te.applyOperations(pid, [
      { type: 'addClip', trackId: 'v1', mediaName: 'vinheta.mp4', start: 0, duration: 2 },
      { type: 'addClip', trackId: 'v1', mediaName: 'episodio1.mp4', start: 2, duration: 12 },
      { type: 'addClip', trackId: 'v1', mediaName: 'encerramento.mp4', start: 14, duration: 3 },
      { type: 'addClip', trackId: 'a2', mediaName: 'trilha.m4a', start: 2, duration: 12 },
      { type: 'addText', preset: 'lower-third', text: 'Nome\nCargo', start: 4, duration: 3, clipId: 'txt-lower' },
      { type: 'addText', preset: 'cinematic', text: 'SÉRIE', start: 0, duration: 2, clipId: 'txt-title' },
      { type: 'addCaptions', captions: [{ text: 'olá', start: 2.2, duration: 1.5 }, { text: 'tudo bem', start: 4, duration: 1.5 }] }
    ], { client: 'web-ui' });

    await check('aplicar a marca reestiliza títulos e legendas e põe o logo no canto', async () => {
      const r = await brandKits.applyToProject(pid, kit.id);
      assert.match(r.summaries[0], /Marca "Canal QA" aplicada .*com logo/);
      const tl = te.getTimeline(pid);
      const lower = tl.clips.find(c => c.id === 'txt-lower');
      assert.equal(lower.style.accentColor, '#ff3366');
      assert.equal(lower.style.bgColor, '#111122');
      assert.equal(tl.clips.find(c => c.id === 'txt-title').style.fontFamily, 'EB Garamond');
      const caps = tl.clips.filter(c => c.type === 'caption');
      assert.ok(caps.every(c => c.style.preset === 'highlight' && c.style.uppercase && c.style.kinetic.activeColor === '#ff3366'));
      assert.ok(caps.every(c => c.transform.y === Math.round(0.16 * 1080)), 'legenda no meio');
      const logo = tl.clips.find(c => c.brandLogo);
      assert.equal(tl.tracks.find(t => t.id === logo.trackId).name, 'Marca');
      assert.equal(tl.tracks.find(t => t.id === 'brand').index, 0, 'faixa da marca no topo');
      assert.deepEqual([logo.start, logo.duration], [0, 17]);
      assert.ok(logo.transform.x < 0 && logo.transform.y > 0, 'canto inferior esquerdo');
      assert.equal(tl.duration, 17, 'o logo não alonga o vídeo');
      assert.equal(storage.getProject(pid).brandKitId, kit.id);
    });

    await check('textos e legendas novos já saem na marca; o logo acompanha o fim', async () => {
      te.applyOperations(pid, [{ type: 'addText', preset: 'minimal', text: 'Novo', start: 17, duration: 5 }, { type: 'addCaptions', captions: [{ text: 'nova', start: 6, duration: 1 }] }], { client: 'web-ui' });
      const tl = te.getTimeline(pid);
      assert.equal(tl.clips.find(c => c.text === 'Novo').style.fontFamily, 'EB Garamond');
      const nc = tl.clips.find(c => c.text === 'nova');
      assert.equal(nc.style.preset, 'highlight');
      assert.equal(nc.transform.y, Math.round(0.16 * 1080));
      assert.equal(tl.clips.find(c => c.brandLogo).duration, 22);
      // texto pedido com estilo explícito: o pedido vence a marca
      te.applyOperations(pid, [{ type: 'addText', preset: 'minimal', text: 'Exceção', start: 0, duration: 1, style: { color: '#00ff00' } }], { client: 'web-ui' });
      assert.equal(te.getTimeline(pid).clips.find(c => c.text === 'Exceção').style.color, '#00ff00');
      te.applyOperations(pid, [{ type: 'deleteClips', clipIds: te.getTimeline(pid).clips.filter(c => ['Novo', 'Exceção', 'nova'].includes(c.text)).map(c => c.id) }], { client: 'web-ui' });
      assert.equal(te.getTimeline(pid).clips.find(c => c.brandLogo).duration, 17);
    });

    await check('composição Motion nova veste a marca (cores e fonte de títulos); paleta fixa pedida continua valendo', async () => {
      const { motionService } = require(path.join(ROOT, 'src/core/creative/motion-service'));
      const { creativeEngine } = require(path.join(ROOT, 'src/core/creative/creative-engine'));
      const a = await motionService.createComposition(pid, { template: 'cinematic-title', text: 'Na marca', duration: 2 });
      const html = creativeEngine.source(pid, a.composition.id);
      assert.equal(a.composition.classic?.style?.palette, 'brand');
      assert.ok(html.includes('#ff3366') && html.includes('#111122'), 'cor principal e fundo do kit');
      assert.ok(html.includes("font-family: 'EB Garamond', Inter"), 'fonte de títulos do kit');
      const b = await motionService.createComposition(pid, { template: 'cinematic-title', text: 'Azul', duration: 2, style: { palette: 'cyber-blue' } });
      assert.ok(creativeEngine.source(pid, b.composition.id).includes('#68b5ff') && !creativeEngine.source(pid, b.composition.id).includes('#ff3366'));
      assert.ok(motionService.listTemplates().palettes.includes('brand'));
    });

    await check('gráfico novo nasce na marca (acento, fundo, fonte); tema pedido vence; brand:false fica no padrão', async () => {
      te.applyOperations(pid, [
        { type: 'addGraphic', clipId: 'gfx-marca', component: 'callout', params: { text: 'Na marca' }, start: 1, duration: 2 },
        { type: 'addGraphic', clipId: 'gfx-pedido', component: 'callout', params: { text: 'Verde' }, start: 1, duration: 2, theme: { accent: '#00ff00' } },
        { type: 'addGraphic', clipId: 'gfx-sem', component: 'callout', params: { text: 'Padrão' }, start: 1, duration: 2, brand: false }
      ], { client: 'web-ui' });
      const tl = te.getTimeline(pid), by = id => tl.clips.find(c => c.id === id);
      assert.equal(by('gfx-marca').theme.accent, '#ff3366');
      assert.equal(by('gfx-marca').theme.panel, '#111122');
      assert.equal(by('gfx-marca').theme.fontDisplay, 'EB Garamond');
      assert.equal(by('gfx-pedido').theme.accent, '#00ff00');
      assert.equal(by('gfx-pedido').theme.panel, '#111122');
      assert.equal(by('gfx-sem').theme, undefined);
      te.applyOperations(pid, [{ type: 'deleteClips', clipIds: ['gfx-marca', 'gfx-pedido', 'gfx-sem'] }], { client: 'web-ui' });
    });

    await check('tirar a marca limpa o logo e a faixa; desfazer traz de volta', async () => {
      await brandKits.applyToProject(pid, null);
      let tl = te.getTimeline(pid);
      assert.equal(tl.brand, null);
      assert.ok(!tl.clips.some(c => c.brandLogo) && !tl.tracks.some(t => t.id === 'brand'));
      te.undo(pid, { client: 'web-ui' });
      tl = te.getTimeline(pid);
      assert.ok(tl.clips.some(c => c.brandLogo) && tl.brand?.kitId === kit.id);
    });

    let tpl;
    await check('salvar como modelo separa a gravação do resto', async () => {
      const look = projectTemplates.inspect(pid);
      assert.deepEqual(look.medias.filter(m => m.content).map(m => m.mediaName), ['episodio1.mp4'], 'sugere a gravação, não a vinheta nem o encerramento');
      tpl = projectTemplates.save(pid, { name: 'Série QA' });
      assert.deepEqual(tpl.has, { intro: true, outro: true, music: true, overlays: 1, captionStyle: true });
      const full = projectTemplates.get(tpl.id);
      assert.deepEqual(full.slot, { start: 2, sourceLength: 12 });
      assert.deepEqual(full.media.sort(), ['encerramento.mp4', 'trilha.m4a', 'vinheta.mp4', full.brand.logo.mediaName].sort());
      assert.ok(!JSON.stringify(full.parts).includes('episodio1.mp4'), 'a gravação não vai para o modelo');
      assert.ok(!JSON.stringify(full.parts).includes('"caption"'), 'legendas são do episódio');
      assert.equal(projectTemplates.list().templates.length, 1);
    });

    let pid2;
    await check('criar do modelo: vinheta e encerramento montados, espaço marcado, mesma marca', async () => {
      const r = await projectTemplates.create(tpl.id, { title: 'Episódio 2' });
      pid2 = r.project.id;
      const tl = te.getTimeline(pid2);
      const v1 = tl.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start).map(c => `${c.mediaName}@${c.start}`);
      assert.deepEqual(v1, ['vinheta.mp4@0', 'encerramento.mp4@2']);
      assert.equal(tl.markers.find(m => m.id === 'tpl-slot').time, 2);
      assert.equal(tl.brand.kitId, kit.id);
      assert.equal(r.project.templateId, tpl.id);
      assert.ok(!tl.clips.some(c => c.type === 'audio'), 'trilha espera a gravação');
    });

    await check('preencher com a gravação nova: encerramento anda, trilha estica, lower-third no lugar', async () => {
      await mediaService.importLocalMedia(pid2, path.join(src, 'episodio2.mp4'), { proxy: false });
      projectTemplates.fill(pid2, ['episodio2.mp4']);
      const tl = te.getTimeline(pid2);
      const v1 = tl.clips.filter(c => c.trackId === 'v1').sort((a, b) => a.start - b.start).map(c => `${c.mediaName}@${c.start}+${c.duration}`);
      assert.deepEqual(v1, ['vinheta.mp4@0+2', 'episodio2.mp4@2+20', 'encerramento.mp4@22+3']);
      const music = tl.clips.find(c => c.mediaName === 'trilha.m4a');
      assert.deepEqual([music.start, music.duration], [2, 20]);
      assert.equal(tl.clips.find(c => c.id === 'txt-lower').start, 4);
      assert.equal(tl.clips.find(c => c.brandLogo).duration, 25);
      assert.ok(!tl.markers.some(m => m.id === 'tpl-slot'));
      assert.equal(tl.template.filled, true);
      assert.throws(() => projectTemplates.fill(pid2, ['episodio2.mp4']), /não tem espaço/);
      te.undo(pid2, { client: 'web-ui' });
      assert.equal(te.getTimeline(pid2).template.filled, false, 'um desfazer volta ao espaço vazio');
    });

    await check('legenda nova no projeto do modelo sai no estilo da série', async () => {
      te.applyOperations(pid2, [{ type: 'addCaptions', captions: [{ text: 'oi', start: 3, duration: 1 }] }], { client: 'web-ui' });
      const c = te.getTimeline(pid2).clips.find(x => x.type === 'caption');
      assert.equal(c.style.preset, 'highlight');
      assert.equal(c.style.uppercase, true);
    });

    await check('MCP: kit e modelos pelas ferramentas públicas', async () => {
      const kits = await executeMcpTool('brand_kits', { action: 'list' }, agent);
      assert.equal(kits.kits.length, 2);
      const ctx = await executeMcpTool('project_get_editor_context', { projectId: pid }, agent);
      assert.equal(ctx.brand.kit, 'Canal QA');
      assert.equal(ctx.brand.colors.primary, '#ff3366');
      const applied = await executeMcpTool('brand_kits', { action: 'apply', projectId: pid2, kitId: brandKits.list().kits.find(k => k.name === 'Outro').id }, agent);
      assert.match(applied.timeline.lastSummary, /Marca "Outro"/);
      const tpls = await executeMcpTool('project_templates', { action: 'list' }, agent);
      assert.equal(tpls.templates[0].name, 'Série QA');
      const made = await executeMcpTool('project_templates', { action: 'create', templateId: tpl.id, title: 'Episódio 3' }, agent);
      await mediaService.importLocalMedia(made.project.id, path.join(src, 'episodio2.mp4'), { proxy: false });
      const filled = await executeMcpTool('project_templates', { action: 'fill', projectId: made.project.id, mediaNames: ['episodio2.mp4'] }, agent);
      assert.match(filled.timeline.lastSummary, /espaço do modelo/);
    });

    await check('apagar modelo e kit', async () => {
      projectTemplates.remove(tpl.id);
      assert.equal(projectTemplates.list().templates.length, 0);
      brandKits.remove(kit.id);
      assert.equal(brandKits.list().kits.length, 1);
      assert.equal(brandKits.list().defaultId, brandKits.list().kits[0].id, 'o padrão passa para o que sobrou');
    });

    console.log(`\nverify-brand-templates: ${passed} verificações ok`);
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  } finally {
    try { fs.rmSync(OUT, { recursive: true, force: true }); } catch {}
  }
})();
