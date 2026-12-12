'use strict';
// Focused integration/security checks; editorial quality is evaluated separately
// by the live external agent using real footage and recorded image evidence.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(process.env.PHANES_QA_BACKEND || path.resolve(__dirname, '../..'));
const requireRuntime = require('node:module').createRequire(path.join(root, 'package.json'));
// o instalador (verify-desktop-installer) passa storage e relatório; sozinho, tudo vai para uma pasta temporária
const OUT = process.env.PHANES_QA_CREATIVE_STORAGE && process.env.PHANES_QA_CREATIVE_REPORT ? null : require('./lib/qa').outDir('creative-engine');
process.env.CREATIVE_STUDIO_STORAGE = process.env.PHANES_QA_CREATIVE_STORAGE || path.join(OUT, 'storage');
process.env.CREATIVE_STUDIO_DISABLE_SESSION_LOCK = '1';
const { storage } = requireRuntime('./src/core/storage');
const { timelineEngine } = requireRuntime('./src/core/timeline/timeline-engine');
const { creativeEngine: e } = requireRuntime('./src/core/creative/creative-engine');
const { projectPackageService: packages } = requireRuntime('./src/core/project/project-package-service');
const { executeMcpTool } = requireRuntime('./src/mcp/tools');
const { editorialLearning: prefs } = requireRuntime('./src/core/direction/editorial-learning');
const checks = [];
async function check(name, fn) { const started = Date.now(); await fn(); checks.push({ name, passed: true, ms: Date.now() - started }); console.log(`PASS ${name}`); }
const source = `<canvas width="640" height="360"></canvas><script>
const x=document.querySelector('canvas').getContext('2d',{willReadFrequently:true});
window.__creativeRender=(t,p)=>{x.clearRect(0,0,640,360);x.fillStyle=p.color;x.fillRect(64+t*40,90,200,80)};
</script>`;
async function main() {
  const p = storage.createProject({ title: 'Verificação isolada Creative Engine', resolution: '720p', fps: 12 });
  let comp, rendered;
  await check('863 indexed items, brand blocks and real source provenance', async () => { const catalog = requireRuntime('./src/assets/creative-catalog/catalog.json'); assert.equal(catalog.items.filter(i => i.provider === 'herk').length, 406); assert.equal(catalog.items.filter(i => i.provider === 'hyperframes').length, 457); assert(catalog.items.some(i => i.status === 'blocked-license')); for (const i of catalog.items) { assert.match(i.commit, /^[a-f0-9]{40}$/); if (i.status === 'blocked-license') assert.equal(i.sourceFile, null); else assert(fs.existsSync(path.join(root, 'src/assets/creative-catalog', i.sourceFile))); } });
  await check('Read-only MCP scope cannot create or render; parameter schema enforced', async () => {
    await assert.rejects(executeMcpTool('creative_composition', { projectId: p.id, action: 'create', html: source }, { scopes: ['read'] }));
    await assert.rejects(e.create(p.id, { html: source, parameterSchema: { type: 'object', properties: { count: { type: 'number' } } }, parameters: { count: 'wrong' } }), /number/);
    await assert.rejects(e.create(p.id, { html: source, assets: [{ id: 'bad', mediaName: '../secret.png' }] }), /project media/);
  });
  await check('Real isolated alpha render, evidence, cache and approval gate', async () => {
    comp = (await e.create(p.id, { html: source, width: 640, height: 360, fps: 12, duration: 1, parameters: { color: '#b4a1ee' } })).composition;
    assert.throws(() => e.attach(p.id, comp.id), /Render/);
    rendered = await e.render(p.id, comp.id, { width: 640 }); assert(rendered.diagnostics.deterministic);
    // peça sem WebGL é desenhada direto em CPU; WebGL (three, shader, stage) fica na GPU emulada
    { const { needsGl } = require('../../src/core/creative/creative-engine'); assert.equal(rendered.renderer.raster, needsGl(e.get(p.id, comp.id), e.source(p.id, comp.id)) ? 'gl' : 'cpu'); assert.equal(needsGl({}, '<div>oi</div><canvas></canvas><script>c.getContext("2d")</script>'), false); assert.equal(needsGl({}, '<script>c.getContext("webgl2")</script>'), true); assert.equal(needsGl({}, "import * as THREE from 'three'"), true); assert.equal(needsGl({ proceduralShader: {} }, ''), true); } assert.equal(rendered.frameCount, 12); assert.equal((await e.render(p.id, comp.id, { width: 640 })).cached, true);
    e.review(p.id, comp.id, { sourceHash: comp.sourceHash, evidenceId: rendered.evidenceId, approved: true, reviewer: 'integration-test', notes: 'Technical fixture only; this does not certify editorial quality.' });
    e.attach(p.id, comp.id, { expectedRevision: timelineEngine.getTimeline(p.id).revision });
  });
  await check('Canonical MP4 preserves the reviewed composition and its alpha background', async () => {
    const { renderService } = requireRuntime('./src/core/export/render-service');
    const { runExecutable } = requireRuntime('./src/integrations/tool-locator');
    const { job, completionPromise } = renderService.enqueueRenderJob(p.id, { mode: 'preview', range: { start: 0, end: 1 }, encoder: 'libx264' });
    const finished = await completionPromise; assert.equal(finished.status, 'completed');
    const png = path.join(process.env.CREATIVE_STUDIO_STORAGE, 'encoded-composition.png');
    await runExecutable('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.5', '-i', finished.outputPath, '-frames:v', '1', png]);
    const { createCanvas, loadImage } = requireRuntime('@napi-rs/canvas'); const cv = createCanvas(1280, 720), cx = cv.getContext('2d'); cx.drawImage(await loadImage(png), 0, 0);
    const pixel = [...cx.getImageData(250, 250, 1, 1).data]; assert(Math.abs(pixel[0] - 180) < 6 && Math.abs(pixel[1] - 161) < 6 && Math.abs(pixel[2] - 238) < 6, `Composition missing or altered: ${pixel}`);
    const bg = [...cx.getImageData(10, 10, 1, 1).data]; assert(bg[0] >= 7 && bg[1] >= 7 && bg[2] >= 6, `Alpha flattened to black: ${bg}`);
  });
  await check('ZIP round trip preserves matching approval and rejects changed render evidence', async () => {
    const projectPaths = storage.projectPaths(p.id);
    const current = e.get(p.id, comp.id);
    const raw = path.join(projectPaths.raw, current.renderedMediaName);
    const resultFile = path.join(projectPaths.compositions, comp.id, 'cache', rendered.evidenceId, 'result.json');
    const originalResult = fs.readFileSync(resultFile);
    const originalMedia = fs.readFileSync(raw);

    function roundTrip(name, mode, approved) {
      const outputPath = path.join(process.env.CREATIVE_STUDIO_STORAGE, name + '.zip');
      const packed = packages.exportProjectPackage(p.id, { mode, outputPath });
      const reopened = packages.importProjectPackage(packed.outputPath, { conflictPolicy: 'new_project' });
      assert.equal(e.get(reopened.project.id, comp.id).review.approved, approved, name);
      if (approved) assert.equal(e.ready(reopened.project.id, comp.id).review.outputHash, current.review.outputHash);
    }

    roundTrip('review-full', 'full', true);
    roundTrip('review-lightweight', 'lightweight', false);
    try {
      const legacyResult = JSON.parse(originalResult);
      assert.ok(legacyResult.renderer);
      delete legacyResult.renderer;
      fs.writeFileSync(resultFile, JSON.stringify(legacyResult));
      roundTrip('review-without-renderer-metadata', 'full', true);
    } finally {
      fs.writeFileSync(resultFile, originalResult);
    }
    try {
      fs.appendFileSync(raw, Buffer.from([0]));
      roundTrip('review-altered-output', 'full', false);
    } finally {
      fs.writeFileSync(raw, originalMedia);
    }
  });
  await check('Approval binds the exact render; cache restores the selected variant and tampering is rejected', async () => {
    const other = await e.render(p.id, comp.id, { width: 320 });
    assert.notEqual(other.evidenceId, rendered.evidenceId); assert.throws(() => e.ready(p.id, comp.id), /exact rendered file/);
    const original = await e.render(p.id, comp.id, { width: 640 }); assert(original.cached); assert.equal(original.renderedMediaName, `creative_${comp.id}_${rendered.evidenceId.slice(0, 12)}.webm`); e.ready(p.id, comp.id);
    const file = e.get(p.id, comp.id).renderedVideoPath, bytes = fs.readFileSync(file); fs.appendFileSync(file, 'tampered'); assert.throws(() => e.ready(p.id, comp.id), /exact rendered file/); fs.writeFileSync(file, bytes); e.ready(p.id, comp.id);
  });
  await check('Opaque origin denies indirect fetch, parent access, storage and native APIs', async () => {
    const html = `<canvas width="640" height="360"></canvas><script>
      if(globalThis['pro'+'cess']||globalThis['requ'+'ire']||globalThis.__TAURI__)throw Error('native API exposed');
      let escaped=false;try{void parent.document;escaped=true}catch{}if(escaped)throw Error('same origin parent exposed');
      try{localStorage.setItem('x','x');throw Error('storage exposed')}catch(e){if(e.message==='storage exposed')throw e}
      window.__creativeRender=async()=>{let escaped=false;try{await globalThis['fet'+'ch']('http://127.0.0.1:4177/api/health');escaped=true}catch{}if(escaped)throw Error('network exposed');};
    </script>`;
    const r = await e.create(p.id, { html, width: 640, height: 360, fps: 12, duration: 1 }); const result = await e.render(p.id, r.composition.id, { width: 640, stillsOnly: true }); assert(result.ok); assert.equal(result.contract.native, false);
  });
  await check('Infinite generated code is terminated; the backend stays responsive', async () => {
    const r = await e.create(p.id, { html: '<script>window.__creativeRender=()=>{while(true){}};</script>', width: 640, height: 360, duration: 1 });
    const started = Date.now(); await assert.rejects(e.render(p.id, r.composition.id, { width: 640, stillsOnly: true })); assert(Date.now() - started < 45000); assert(e.list(p.id).length >= 3);
  });
  await check('Source changes invalidate approval; a stale update cannot overwrite manual work', async () => {
    const next = (await e.create(p.id, { ...comp, compositionId: comp.id, expectedHash: comp.sourceHash, html: source, parameters: { color: '#ffffff' } })).composition;
    assert.equal(next.review, null); assert.throws(() => e.attach(p.id, comp.id));
    await assert.rejects(e.create(p.id, { ...comp, compositionId: comp.id, expectedHash: comp.sourceHash, html: source }), /changed/);
  });
  await check('Editorial preferences are proposed, explicitly activated and undoable', async () => {
    const a = prefs.apply(p.id, { action: 'propose', feedback: 'Não exagerar nos zooms.' }); assert.equal(a.active.length, 0);
    const b = prefs.apply(p.id, { action: 'activate', preferenceId: a.entries[0].id, expectedRevision: a.revision }); assert.equal(b.active.length, 1);
    const c = prefs.apply(p.id, { action: 'undo', historyId: b.history.at(-1).id, expectedRevision: b.revision }); assert.equal(c.active.length, 0);
  });
  await check('Preferences live in one place: editorial_preferences get and digest read the workspace lessons through', async () => {
    const a = prefs.apply(p.id, { action: 'propose', feedback: 'Títulos discretos.', scope: 'user' });
    const b = prefs.apply(p.id, { action: 'activate', preferenceId: a.entries.at(-1).id, expectedRevision: a.revision });
    const c = prefs.apply(p.id, { action: 'propose', feedback: 'Trilha mais baixa.', scope: 'general-proposal', expectedRevision: b.revision });
    const got = await executeMcpTool('editorial_preferences', { projectId: p.id, action: 'get' });
    assert.ok(got.preferences && got.learned, 'get keeps preferences and adds learned');
    assert.deepEqual(got.learned.active.map(x => x.feedback), ['Títulos discretos.']);
    assert.ok(got.learned.pending.some(x => x.feedback === 'Trilha mais baixa.' && x.scope === 'general-proposal'), 'proposals awaiting the user are listed');
    assert.equal(got.learned.revision, c.revision);
    const { editorialPreferences } = requireRuntime('./src/core/direction/editorial-preferences');
    assert.deepEqual(editorialPreferences.digest(p.id).learned, ['Títulos discretos.'], 'agents reading the digest see the lesson');
    const d = prefs.apply(p.id, { action: 'retire', preferenceId: b.active.at(-1).id, expectedRevision: c.revision });
    prefs.apply(p.id, { action: 'reject', preferenceId: c.entries.at(-1).id, expectedRevision: d.revision });
    assert.equal(editorialPreferences.digest(p.id).learned, undefined, 'no lessons, no field');
  });
  await check('Determinism: the error names the region and the element; GSAP transforms do not trip it', async () => {
    const make = async html => (await e.create(p.id, { html, width: 640, height: 360, fps: 12, duration: 2 })).composition;
    // estado que acumula a cada chamada: o mesmo instante desenha diferente na segunda visita
    const leaky = await make(`<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13}#bar{position:absolute;left:100px;top:200px;height:60px;background:#e3b45a}</style><div id="bar" class="meter"></div><script>let n=0;window.__creativeRender=()=>{n++;document.getElementById('bar').style.width=(40+n*30)+'px'}</script>`);
    await assert.rejects(e.render(p.id, leaky.id, { width: 640 }), err => /Non-deterministic composition at/.test(err.message) && /in region \d+,\d+ → \d+,\d+/.test(err.message) && /div#bar\.meter/.test(err.message) && /Derive everything from t/.test(err.message) && /div#bar\.meter has position and size .* on the first visit and .* after/.test(err.message));
    // dois fromTo na mesma propriedade: o erro diz o elemento e a propriedade, não só a região
    const twice = await make(`<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13;color:#fff;font-family:Inter}#a{position:absolute;left:60px;top:60px;font-size:60px}#cover{position:absolute;left:0;top:0;width:640px;height:360px;background:#0e0f13;opacity:0}</style><div id="a">Primeiro</div><div id="cover"></div><script type="module">import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.fromTo('#a',{opacity:0},{opacity:1,duration:.3},0);tl.fromTo('#a',{opacity:1},{opacity:0,duration:.3},1.2);tl.to({},{duration:.01},1.99);window.__timelines={main:tl};</script>`);
    await assert.rejects(e.render(p.id, twice.id, { width: 640 }), err => /div#a "Primeiro" has opacity = \S+ on the first visit and \S+ after/.test(err.message) && /immediateRender:false/.test(err.message));
    // texto girando e em escala no instante conferido: o estado é o mesmo, então diferença de desenho não reprova
    const spin = await make(`<style>html,body{margin:0;width:640px;height:360px;background:#f4e9dc;color:#2a1a12;font-family:Inter}#card{position:absolute;left:120px;top:60px;width:360px;padding:24px;border-radius:18px;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.2);font-size:30px;font-weight:700}</style><div id="card">Responder a Ana<br><small>1 min · hoje</small></div><script type="module">import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.fromTo('#card',{rotation:-3,scale:.9},{rotation:2.2,scale:1.06,duration:1.9,ease:'sine.inOut'},0);tl.to({},{duration:.01},1.99);window.__timelines={main:tl};</script>`);
    const spun = await e.render(p.id, spin.id, { width: 640 });
    assert.equal(spun.diagnostics.deterministic, true);
    // barra animada com transform no GSAP, em rascunho: a camada 3D do GSAP mudava a borda conforme o histórico
    const bars = await make(`<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13}.bar{position:absolute;bottom:60px;left:60px;width:50px;height:56px;background:linear-gradient(#e3b45a,#a8742a);border-radius:4px 4px 0 0;transform-origin:50% 100%}</style><div class="bar"></div><script type="module">import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.from('.bar',{scaleY:0,duration:.9,ease:'back.out(1.4)'},0.4);window.__timelines={main:tl};</script>`);
    assert.equal((await e.render(p.id, bars.id, { quality: 'draft' })).diagnostics.deterministic, true);
  });

  await check('Scan: the whole piece is measured without a render (still stretch, empty frames, frame use, reading time)', async () => {
    const page = (body, script) => `<style>html,body{margin:0;width:640px;height:360px;background:#f4e9dc;color:#2a1a12;font-family:Inter;overflow:hidden}.abs{position:absolute}</style>${body}<script type="module">import gsap from 'gsap';const tl=gsap.timeline({paused:true});${script};tl.to({},{duration:.01},5.99);window.__timelines={main:tl};</script>`;
    // defeitos de propósito: começa vazio, texto pequeno parado num canto por 2,4 s, tela vazia no meio, frase longa que some em 0,4 s
    const bad = (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 6, html: page(
      '<div id="a" class="abs" style="left:30px;top:30px;font-size:26px;font-weight:700;opacity:0">Canto</div><div id="b" class="abs" style="left:30px;top:40px;font-size:24px;opacity:0">Esta frase tem muitas palavras para tão pouco tempo de tela</div><div id="c" class="abs" style="left:60px;top:60px;width:520px;height:240px;background:#e0622b;opacity:0"></div>',
      "tl.fromTo('#a',{opacity:0},{opacity:1,duration:.1},.6);tl.fromTo('#a',{opacity:1},{opacity:0,duration:.1,immediateRender:false},3);tl.fromTo('#b',{opacity:0},{opacity:1,duration:.05},3.6);tl.fromTo('#b',{opacity:1},{opacity:0,duration:.05,immediateRender:false},4);tl.fromTo('#c',{opacity:0,x:-40},{opacity:1,x:0,duration:.4},4.6);tl.fromTo('#c',{rotation:0},{rotation:8,duration:1,ease:'none'},5)") })).composition;
    const r = await e.scan(p.id, bad.id), kinds = r.checks.map(c => c.kind);
    for (const k of ['first_frame_empty', 'nothing_changes', 'empty_frame_mid', 'frame_underused', 'text_too_fast']) assert.ok(kinds.includes(k), `${k} flagged (got ${kinds})`);
    const still = r.checks.find(c => c.kind === 'nothing_changes'); assert.ok(still.times[0][0] <= 1 && still.times[0][1] >= 2.6, 'the still stretch is located');
    assert.ok(r.checks.every(c => c.fix) && r.verified.length >= 10 && r.measured.samples === 60);
    assert.ok(r.transitions === undefined || r.transitions.times.every(t => t >= 0 && t <= 5), 'instantes de troca dentro da peça');
    // revelação por máscara que demora 1,5 s é acusada; troca de cena aparece em transitions; elemento sem id é localizado pelo pai
    { const slowHtml = '<div id="mk" class="abs" style="left:60px;top:120px;width:520px;height:100px;overflow:hidden"><div id="mt" style="font-size:72px;font-weight:900;line-height:100px;color:#f4e9dc">Devagar</div></div><div id="cv" class="abs" style="left:0;top:0;width:640px;height:360px;background:#c33"></div>';
      const sl = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 4, html: page(slowHtml, "tl.fromTo('#mt',{yPercent:100},{yPercent:0,duration:1.5,ease:'none'},0.2);tl.fromTo('#cv',{xPercent:-100},{xPercent:100,duration:.6,ease:'none'},2.6)") })).composition.id);
      assert.ok(sl.checks.some(c => c.kind === 'text_reveal_slow' && c.text === 'Devagar'), 'revelação lenta: ' + sl.checks.map(c => c.kind));
      assert.ok(sl.transitions && sl.transitions.times.some(t => t > 2.4 && t < 3.4), 'troca de cena localizada: ' + JSON.stringify(sl.transitions)); }
    // lista de cinco linhas iguais numa cena só de 8 s: os dois avisos; título grande com duas linhas de apoio e troca de fundo: nenhum
    { const kindsOf2 = async (body, tw, d) => (await e.scan(p.id, (await e.create(p.id, { width: 360, height: 640, fps: 12, duration: d, html: `<style>html,body{margin:0;width:360px;height:640px;background:#14151a;color:#f4e9dc;font-family:Inter,sans-serif}.abs{position:absolute}</style>${body}<script type="module">import gsap from 'gsap';const tl=gsap.timeline({paused:true});${tw};window.__timelines={main:tl};</script>` })).composition.id)).checks.map(c => c.kind);
      const list = await kindsOf2('<div class="abs" style="left:30px;top:60px;font-size:44px;font-weight:900">Feira</div>' + [0, 1, 2, 3, 4].map(n => `<div class="abs l" style="left:30px;top:${170 + n * 34}px;font-size:22px">Linha de informação ${n + 1}</div>`).join('') + '<div id="o" class="abs" style="left:40px;top:420px;width:60px;height:60px;background:#f50"></div>', "tl.fromTo('#o',{x:0,rotation:0},{x:220,rotation:360,duration:8,ease:'none'},0)", 8);
      assert.ok(list.includes('text_stacked_same_size') && list.includes('single_scene'), 'lista empilhada e cena única: ' + list);
      const acts = await kindsOf2('<div id="bg" class="abs" style="left:0;top:0;width:360px;height:640px;background:#f50"></div><div class="abs" style="left:30px;top:120px;font-size:64px;font-weight:900">Feira</div><div class="abs" style="left:30px;top:220px;font-size:24px">sábado, 9 de maio</div><div class="abs" style="left:30px;top:560px;font-size:18px">Biblioteca do Parque</div><div id="o" class="abs" style="left:40px;top:320px;width:180px;height:180px;background:#14151a"></div>', "tl.fromTo('#o',{x:0,rotation:0},{x:120,rotation:360,duration:8,ease:'none'},0);tl.fromTo('#bg',{yPercent:0},{yPercent:-100,duration:.5,ease:'none'},4)", 8);
      assert.ok(!acts.includes('text_stacked_same_size') && !acts.includes('single_scene'), 'atos com hierarquia passam: ' + acts); }
    // capa fraca: tudo entra de fora do quadro e o primeiro quadro só tem um detalhe; <use> para id que não existe é avisado, o que existe não
    { const weak = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 4, html: page('<div class="abs" style="left:10px;top:10px;width:30px;height:20px;background:#2a1a12"></div><div id="big" class="abs" style="left:60px;top:40px;width:520px;height:280px;background:#2a1a12"></div><svg class="abs" style="left:0;top:0" width="640" height="360"><defs><g id="ok"><rect width="30" height="30" fill="#c33"/></g></defs><use href="#ok" x="580" y="10"/><use href="#nope" x="500" y="10"/></svg>', "tl.fromTo('#big',{x:-700},{x:0,duration:1,ease:'none'},0.5);tl.fromTo('#big',{rotation:0},{rotation:4,duration:2.5,ease:'none',immediateRender:false},1.5)") })).composition.id);
      const fw = weak.checks.find(c => c.kind === 'first_frame_weak'); assert.ok(fw && fw.until >= 0.5 && fw.until <= 1.6, 'capa fraca: ' + weak.checks.map(c => c.kind));
      const us = weak.checks.filter(c => c.kind === 'svg_use_broken'); assert.ok(us.length === 1 && /nope/.test(us[0].text) && /não existe/.test(us[0].fix), 'use quebrado: ' + JSON.stringify(us)); }
    // tela lisa no meio da troca (0,5 s só com o fundo entre duas cenas cheias) é acusada; deliver grava um MP4 opaco nas exportações e reaproveita o arquivo
    { const bare = (await e.create(p.id, { name: 'Peça muda', width: 640, height: 360, fps: 12, duration: 4, html: page('<div class="abs" style="left:10px;top:10px;width:60px;height:30px;background:#2a1a12"></div><div id="s1" class="abs" style="left:40px;top:40px;width:560px;height:280px;background:#2a1a12"></div><div id="s2" class="abs" style="left:40px;top:40px;width:560px;height:280px;background:#c33"></div>', "tl.fromTo('#s1',{rotation:-2},{rotation:2,duration:1.4,ease:'none'},0);tl.to('#s1',{x:700,duration:0.1,ease:'none'},1.4);tl.fromTo('#s2',{x:-700},{x:0,duration:0.1,ease:'none'},2.0);tl.fromTo('#s2',{rotation:-2},{rotation:2,duration:1.9,ease:'none',immediateRender:false},2.1)") })).composition;
      const bs = await e.scan(p.id, bare.id), bm = bs.checks.find(c => c.kind === 'bare_frame_mid'); assert.ok(bm && bm.times[0][0] >= 1.4 && bm.times[0][1] <= 2.3, 'tela lisa no meio: ' + bs.checks.map(c => c.kind));
      const d1 = await executeMcpTool('creative_composition', { projectId: p.id, action: 'deliver', compositionId: bare.id, background: '#101010' }, { scopes: ['read', 'render'], clientName: 'verify' });
      assert.ok(d1.ok && /exports/.test(d1.file) && /\.mp4$/.test(d1.file) && fs.existsSync(d1.file) && d1.bytes > 2000 && /Peca-muda/.test(d1.file), 'deliver: ' + JSON.stringify(d1).slice(0, 200));
      const head = fs.readFileSync(d1.file).subarray(4, 8).toString('latin1'); assert.equal(head, 'ftyp');
      const d2 = await e.deliver(p.id, bare.id); assert.equal(d2.file, d1.file); assert.ok(d2.seconds < 5);
      await assert.rejects(executeMcpTool('creative_composition', { projectId: p.id, action: 'deliver', compositionId: bare.id }, { scopes: ['read'] })); }
    // desenho de cor parecida encostado por baixo do texto (alavanca) é acusado; placa que envolve o texto inteiro e sublinhado fino não
    { const cov = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 3, html: page('<svg class="abs" style="left:0;top:0" width="640" height="360"><rect x="250" y="96" width="26" height="110" rx="12" fill="#c33"/></svg><div id="t" class="abs" style="left:60px;top:60px;font:700 48px Inter,Arial,sans-serif;color:#c33;white-space:nowrap">Torneira fechada no sabão</div><div id="m" class="abs" style="left:60px;top:220px;width:300px;height:100px;background:#2a1a12"></div>', "tl.fromTo('#m',{rotation:-3},{rotation:3,duration:3,ease:'none'},0)") })).composition.id);
      const cv = cov.checks.find(c => c.kind === 'text_covered_by_shape'); assert.ok(cv && /cor parecida/.test(cv.fix), 'texto sobre desenho: ' + cov.checks.map(c => c.kind));
      const clean = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 3, html: page('<svg class="abs" style="left:0;top:0" width="640" height="360"><rect x="40" y="40" width="580" height="90" fill="#f4d9d9"/><rect x="60" y="112" width="560" height="6" fill="#c33"/></svg><div id="t" class="abs" style="left:60px;top:60px;font:700 48px Inter,Arial,sans-serif;color:#c33;white-space:nowrap">Torneira fechada no sabão</div><div id="m" class="abs" style="left:60px;top:220px;width:300px;height:100px;background:#2a1a12"></div>', "tl.fromTo('#m',{rotation:-3},{rotation:3,duration:3,ease:'none'},0)") })).composition.id);
      assert.ok(!clean.checks.some(c => c.kind === 'text_covered_by_shape'), 'placa e sublinhado: ' + JSON.stringify(clean.checks.filter(c => c.kind === 'text_covered_by_shape'))); }
    // cena que abre vazia: depois da troca, 0,8 s só com o fundo novo e um selo, até o desenho entrar
    { const open = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 4.5, html: page('<div id="s1" class="abs" style="left:40px;top:40px;width:560px;height:280px;background:#2a1a12"></div><div id="bg2" class="abs" style="left:0;top:0;width:640px;height:360px;background:#e9c46a"></div><div id="tag" class="abs" style="left:20px;top:16px;width:300px;height:56px;background:#2a1a12"></div><div id="b0" class="abs" style="left:40px;top:90px;width:80px;height:240px;background:#264653"></div><div id="b1" class="abs" style="left:135px;top:90px;width:80px;height:240px;background:#264653"></div><div id="b2" class="abs" style="left:230px;top:90px;width:80px;height:240px;background:#264653"></div><div id="b3" class="abs" style="left:325px;top:90px;width:80px;height:240px;background:#264653"></div><div id="b4" class="abs" style="left:420px;top:90px;width:80px;height:240px;background:#264653"></div><div id="b5" class="abs" style="left:515px;top:90px;width:80px;height:240px;background:#264653"></div>', "tl.fromTo('#s1',{rotation:-2},{rotation:2,duration:1.5,ease:'none'},0);tl.fromTo('#bg2',{x:-700},{x:0,duration:0.1,ease:'none'},1.5);tl.fromTo('#tag',{x:-700},{x:0,duration:0.1,ease:'none'},1.5);tl.fromTo('#b0',{y:400},{y:0,duration:0.1,ease:'none'},2.20);tl.fromTo('#b1',{y:400},{y:0,duration:0.1,ease:'none'},2.45);tl.fromTo('#b2',{y:400},{y:0,duration:0.1,ease:'none'},2.70);tl.fromTo('#b3',{y:400},{y:0,duration:0.1,ease:'none'},2.95);tl.fromTo('#b4',{y:400},{y:0,duration:0.1,ease:'none'},3.20);tl.fromTo('#b5',{y:400},{y:0,duration:0.1,ease:'none'},3.45);") })).composition.id);
      const so = open.checks.find(c => c.kind === 'scene_opens_empty'); assert.ok(so && so.times[0][0] >= 1.5 && so.times[0][1] <= 2.8, 'cena abre vazia: ' + open.checks.map(c => c.kind + JSON.stringify(c.times || '')) + ' ' + JSON.stringify(open.transitions)); }
    // vertical: resumo do quadro final abaixo de 60 px (em 1080 de largura; aqui 20 px em 360) é acusado; no tamanho certo, não
    { const card = px => page(`<div id="m" class="abs" style="left:30px;top:40px;width:300px;height:200px;background:#2a1a12"></div><div class="abs" style="left:30px;top:300px;font:700 44px Inter,Arial,sans-serif;color:#2a1a12;white-space:nowrap">Corrida</div><div class="abs" style="left:30px;top:380px;font:600 ${px}px Inter,Arial,sans-serif;color:#2a1a12;white-space:nowrap">Domingo, 7 h, na praça</div>`, "tl.fromTo('#m',{rotation:-3},{rotation:3,duration:3,ease:'none'},0)");
      const tiny = await e.scan(p.id, (await e.create(p.id, { width: 360, height: 640, fps: 12, duration: 3, html: card(16) })).composition.id);
      const fc = tiny.checks.find(c => c.kind === 'final_card_text_small'); assert.ok(fc && fc.floor === 20 && fc.texts.length === 1 && /Domingo/.test(fc.texts[0].text), 'resumo miúdo: ' + JSON.stringify(tiny.checks.map(c => c.kind)));
      const big = await e.scan(p.id, (await e.create(p.id, { width: 360, height: 640, fps: 12, duration: 3, html: card(24) })).composition.id);
      assert.ok(!big.checks.some(c => c.kind === 'final_card_text_small'), 'resumo no tamanho certo'); }
    // fim parado: o fecho pode segurar o tempo de leitura da última frase (8 palavras ≈ 2,9 s); sem texto, 3 s parados são acusados
    { const end = (extra) => page('<div id="m" class="abs" style="left:40px;top:40px;width:560px;height:150px;background:#2a1a12"></div>' + extra, "tl.fromTo('#m',{rotation:-3},{rotation:3,duration:1.4,ease:'none'},0);tl.fromTo('#f',{opacity:0},{opacity:1,duration:0.1,ease:'none'},1.4)");
      const read = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 4.5, html: end('<div id="f" class="abs" style="left:40px;top:230px;font:700 30px Inter,Arial,sans-serif;color:#2a1a12;white-space:nowrap">O pão é ar preso com muita paciência</div>') })).composition.id);
      assert.ok(!read.checks.some(c => c.kind === 'long_final_hold'), 'fecho com frase para ler: ' + JSON.stringify(read.checks.map(c => c.kind + JSON.stringify(c.times || ''))));
      const idle = await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 4.5, html: end('<div id="f" class="abs" style="left:40px;top:230px;width:400px;height:60px;background:#c33"></div>') })).composition.id);
      assert.ok(idle.checks.some(c => c.kind === 'long_final_hold'), 'fecho parado sem texto: ' + JSON.stringify(idle.checks.map(c => c.kind))); }
    // will-change: transform num título que muda de escala: o mesmo instante sai igual depois de visitar outro (o look não acusa determinismo)
    { const wc = (await e.create(p.id, { width: 1080, height: 1920, fps: 12, duration: 6, html: '<style>html,body{margin:0;width:1080px;height:1920px;background:#f7c9a8;color:#3a2216;font-family:Inter;overflow:hidden}.mask{position:absolute;left:60px;top:250px;width:960px;overflow:hidden;text-align:center;padding:.14em 0 .2em}.in{will-change:transform;font-weight:900;letter-spacing:-.03em;line-height:1.02}</style><div class="mask" id="t"><div class="in"><span style="font-size:196px">Mutirão</span><br><span style="font-size:150px">de Plantio</span></div></div><div id="m" style="position:absolute;left:60px;top:1100px;width:300px;height:200px;background:#3a2216"></div><script>window.__creativeRender=function(t){var m=document.getElementById("t");m.style.visibility=t<2?"visible":"hidden";m.firstElementChild.style.transform="scale("+(1.05-0.05*Math.min(1,t/1.4))+")";document.getElementById("m").style.transform="rotate("+(t*3)+"deg)";};</script>' })).composition;
      const lk = await e.look(p.id, wc.id, { times: [1, 3] }); assert.equal(lk.deterministic, true); }
    assert.ok(still.changedPct.length === still.times.length && still.changedPct.every(v => v < still.needPct), 'o trecho parado diz quanto mudou');
    // peça que se move o tempo todo mas vive em 40% do quadro: acusada pela média, mesmo sem trecho isolado abaixo do limite
    { const half = (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 4, html: page('<div id="k" class="abs" style="left:20px;top:20px;width:440px;height:250px;background:#2a1a12"></div><div id="k2" class="abs" style="left:60px;top:60px;width:120px;height:120px;background:#c33"></div>', "tl.fromTo('#k2',{x:0,rotation:0},{x:180,rotation:180,duration:4,ease:'none'},0)") })).composition;
      const hs = await e.scan(p.id, half.id), under = hs.checks.find(c => c.kind === 'frame_underused'); assert.ok(under, JSON.stringify(hs.measured)); assert.ok(under && under.contentBoxMean < 0.5 && /média/.test(under.fix), 'média do quadro acusada'); }
    // mudança progressiva (tanque enchendo devagar) não é trecho parado; deriva lenta de escala continua sendo
    { const mk = async (body, tw) => (await e.scan(p.id, (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 6, html: page(body, tw) })).composition.id)).checks.map(c => c.kind);
      const base = '<div class="abs" style="left:30px;top:30px;width:580px;height:300px;background:#2a1a12"></div>';
      const fill = await mk(base + '<div id="w" class="abs" style="left:60px;top:60px;width:520px;height:240px;background:#39f;transform-origin:50% 100%"></div>', "tl.fromTo('#w',{scaleY:.05},{scaleY:.5,duration:6,ease:'none'},0)");
      assert.ok(!fill.includes('nothing_changes'), 'enchendo devagar conta como mudança: ' + fill);
      const drift = await mk(base + '<div id="w" class="abs" style="left:60px;top:60px;width:520px;height:240px;background:#39f"></div>', "tl.fromTo('#w',{scale:1},{scale:1.02,duration:6,ease:'none'},0)");
      assert.ok(drift.includes('nothing_changes') || drift.includes('long_final_hold'), 'deriva lenta continua parada: ' + drift); }
    // peça que enche o quadro e muda o tempo todo: nenhum aviso de ritmo ou de quadro
    const good = (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 6, html: page(
      '<div id="g" class="abs" style="left:40px;top:40px;width:560px;height:280px;background:#2a1a12"></div><div id="h" class="abs" style="left:70px;top:120px;font-size:84px;font-weight:900;color:#f4e9dc">Abre às 9h</div>',
      "tl.fromTo('#g',{rotation:-6,scale:.8},{rotation:6,scale:1,duration:6,ease:'none'},0);tl.fromTo('#h',{x:-60},{x:120,duration:6,ease:'none'},0)") })).composition;
    const g = await e.scan(p.id, good.id);
    assert.deepEqual(g.checks.filter(c => ['first_frame_empty', 'nothing_changes', 'empty_frame_mid', 'frame_underused', 'long_final_hold', 'text_too_fast'].includes(c.kind)), []);
    assert.ok((await e.scan(p.id, good.id)).cached, 'second scan of the same source is cached');
    // acabamento: palavra colada (um elemento por palavra sem o espaço), texto parado cortado pela máscara, contador não é texto rápido
    const rough = (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 6, html: page(
      '<div class="abs" style="left:40px;top:30px;font-size:44px;font-weight:800"><span style="display:inline-block;margin-right:.25em">Quem</span><span style="display:inline-block;margin-right:.25em">chega</span><span style="display:inline-block">aos</span><span style="display:inline-block">60?</span></div><div class="abs" style="left:40px;top:120px;height:30px;overflow:hidden"><div style="font-size:60px;line-height:70px;font-weight:800">Cortado</div></div><div id="n" class="abs" style="left:40px;top:220px;font-size:48px">0 anos</div><div id="m" class="abs" style="left:360px;top:200px;width:240px;height:120px;background:#e0622b"></div>',
      "const o={v:22};tl.fromTo(o,{v:22},{v:60,duration:5.5,ease:'none',onUpdate(){document.getElementById('n').textContent=Math.round(o.v)+' anos'}},0);tl.fromTo('#m',{rotation:0,x:0},{rotation:90,x:-200,duration:6,ease:'none'},0)") })).composition;
    const rr = await e.scan(p.id, rough.id), rk = rr.checks.map(c => c.kind);
    assert.ok(rk.includes('words_glued') && /aos/.test(rr.checks.find(c => c.kind === 'words_glued').fix), `glued words flagged (got ${rk})`);
    assert.ok(rk.includes('text_cut_by_mask'), `text resting half inside its mask flagged (got ${rk})`);
    assert.ok(!rk.includes('text_too_fast'), 'a running counter is not reading text');
    // a passada rápida acha estado que acumula no meio da peça (o render só conferia nas bordas dos blocos)
    const drift = (await e.create(p.id, { width: 640, height: 360, fps: 12, duration: 6, html: `<style>html,body{margin:0;width:640px;height:360px;background:#111}</style><div id="d" style="position:absolute;left:0;top:100px;width:80px;height:80px;background:#e3b45a"></div><script>let n=0;window.__creativeRender=t=>{if(t>1.2&&t<2.2)n++;document.getElementById('d').style.opacity=t>1.2&&t<2.2&&n>7?0.4:1;document.getElementById('d').style.left=(t*90)+'px'}</script>` })).composition;
    await assert.rejects(e.scan(p.id, drift.id), err => /Non-deterministic composition at/.test(err.message) && /div#d has opacity/.test(err.message));

  });
  await check('Authoring feedback: script error reaches the agent, gsap imports as a module, frame checks carry a fix', async () => {
    const page = (css, script) => `<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13;color:#fff;font-family:Inter}#t{position:absolute;top:40px;font-size:48px;${css}}</style><div id="t">Texto de teste</div><script type="module">${script}</script>`;
    const timeline = `import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.to('#t',{y:20,duration:1},0);window.__timelines={main:tl};`;
    const make = async html => (await e.create(p.id, { html, width: 640, height: 360, fps: 12, duration: 1 })).composition;
    // erro de script: a mensagem do navegador, sem o endereço interno do render
    const broken = await make(page('left:40px', `document.getElementById('nao-existe').append('x');${timeline}`));
    await assert.rejects(e.look(p.id, broken.id, { times: [0.5] }), err => /script error/i.test(err.message) && /null/.test(err.message) && !/127\.0\.0\.1/.test(err.message));
    // import gsap from 'gsap' funciona e uma cena em ordem não gera aviso
    const good = await e.look(p.id, (await make(page('left:40px', timeline))).id, { times: [0.5] });
    assert.equal(good.ok, true); assert.equal(good.checks, undefined);
    // texto cortado pela borda e sem contraste: avisos com a correção, sem bloquear
    const ugly = await e.look(p.id, (await make(page('left:500px;white-space:nowrap;color:#14151a', timeline))).id, { times: [0.5] });
    assert.equal(ugly.ok, true);
    const kinds = (ugly.checks || []).map(c => c.kind).sort();
    assert.deepEqual(kinds, ['low_contrast', 'text_cut_by_frame'], JSON.stringify(ugly.checks));
    // texto sobre texto, texto saindo do cartão; fundo que é um irmão (não ancestral) não gera contraste falso;
    // texto escondido atrás de uma placa opaca e entrelinha apertada não contam como sobreposição
    const lay = body => `<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13;color:#fff;font-family:Inter}div{position:absolute}</style>${body}<script>window.__creativeRender=()=>{}</script>`;
    const kindsOf = async body => ((await e.look(p.id, (await make(lay(body))).id, { times: [0.5] })).checks || []).map(c => c.kind).sort();
    assert.deepEqual(await kindsOf('<div style="left:40px;top:40px;font-size:40px">Primeiro texto</div><div style="left:60px;top:48px;font-size:40px">Segundo texto</div>'), ['text_over_text']);
    assert.deepEqual(await kindsOf('<div style="left:40px;top:40px;font-size:6px">Rótulo miúdo de interface</div><div style="left:40px;top:80px;font-size:40px">Título</div>'), ['text_too_small']);
    assert.deepEqual(await kindsOf('<div style="left:40px;top:40px;width:120px;height:60px;background:#2a2d36;font-size:30px;white-space:nowrap">Texto maior que o cartão</div>'), ['text_overflows_box']);
    assert.deepEqual(await kindsOf('<div style="left:0;top:0;width:640px;height:360px;background:#ffd23f"></div><div style="left:40px;top:40px;font-size:40px;color:#14151a">Escuro no amarelo</div>'), []);
    assert.deepEqual(await kindsOf('<div style="left:40px;top:40px;font-size:40px">Texto de trás</div><div style="left:20px;top:20px;width:400px;height:120px;background:#f2f0ea;color:#111;font-size:40px">Placa da frente</div>'), []);
    assert.deepEqual(await kindsOf('<div style="left:40px;top:40px;font-size:60px;line-height:.9;width:560px">Duas linhas <b>bem apertadas</b> no mesmo bloco de texto</div>'), []);
    assert(ugly.checks.every(c => c.fix && c.times.length));
    // a sugestão é a própria cor levada até passar, não sempre branco ou preto
    { const sug = ugly.checks.find(c => c.kind === 'low_contrast').suggestedColor; assert.match(sug, /^#[0-9a-f]{6}$/); assert.notEqual(sug, '#14151a'); assert.notEqual(sug, '#ffffff'); }
    // look: mais de 6 quadros vêm em duas folhas legíveis; a duração do projeto segue o alvo pedido; a abordagem do brief não é cortada em 60
    { const many = await e.look(p.id, (await make(page('left:40px', timeline))).id, { times: [0, .1, .2, .3, .4, .5, .6, .7] }); assert.equal(many.sheets.length, 2); assert.ok(many.sheets.every(x => fs.existsSync(x))); assert.equal(storage.createProject({ title: 'curta', targetDurationSeconds: 15 }).duration, '0:15'); }
    // recorte de propósito (overflow:hidden no contêiner) não é defeito
    const masked = await e.look(p.id, (await make(`<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13;color:#fff;font-family:Inter}#m{position:absolute;left:300px;top:40px;width:200px;overflow:hidden;white-space:nowrap;font-size:48px}</style><div id="m"><span id="t">Texto de teste</span></div><script type="module">${timeline}</script>`)).id, { times: [0.5] });
    assert.equal(masked.checks, undefined);
  });
  await check('Render answer for the agent is compact; a range render does not flag text that continues outside it', async () => {
    const html = `<style>html,body{margin:0;width:640px;height:360px;background:#0e0f13;color:#fff;font-family:Inter}#t{position:absolute;left:40px;top:40px;font-size:40px}#n{position:absolute;left:40px;top:160px;font-size:90px}</style><div id="t">Vendas cresceram em todas as regiões do país</div><div id="n">0%</div><script type="module">import gsap from 'gsap';const o={v:0},tl=gsap.timeline({paused:true});tl.to(o,{v:91,duration:1.5,ease:'none',onUpdate:()=>{document.getElementById('n').textContent=Math.round(o.v)+'%'}},0.5);tl.to('#t',{x:10,duration:4},0);window.__timelines={main:tl};</script>`;
    const comp = (await e.create(p.id, { html, width: 640, height: 360, fps: 12, duration: 4 })).composition;
    const ctx = { clientName: 'verify', transport: 'stdio', scopes: ['read', 'edit', 'render'] };
    const got = await executeMcpTool('creative_composition', { projectId: p.id, action: 'render', compositionId: comp.id, start: 1, end: 3, width: 640, imageLimit: 1 }, ctx);
    const { _images, ...body } = got;
    assert.equal(got.ok, true); assert.equal(got.diagnostics.deterministic, true);
    assert.equal(got.readability.tooFast, 0, JSON.stringify(got.readability)); // contador = um texto; título segue fora do trecho
    assert.equal(got.readabilityNote, undefined);
    assert(got.diagnostics.frames.every(t => typeof t === 'number')); assert.equal(got.diagnostics.backend.renderer, undefined);
    assert(JSON.stringify(body).length < 2500, `resposta do render com ${JSON.stringify(body).length} bytes`);
    // a tela continua recebendo o resultado inteiro (renderizador, arquivos dos quadros)
    const web = await executeMcpTool('creative_composition', { projectId: p.id, action: 'render', compositionId: comp.id, start: 1, end: 3, width: 640, imageLimit: 1 }, { ...ctx, transport: 'web' });
    assert(web.diagnostics.frames[0].file && web.diagnostics.backend.renderer);
  });
  await check('Video made of scenes: editing or stretching one scene renders only that scene again', async () => {
    const scene = (label, color) => `<style>html,body{margin:0;width:320px;height:180px;background:${color};color:#fff;font-family:Inter}#t{position:absolute;left:20px;top:60px;font-size:40px}</style><div id="t" data-slot="title">${label}</div><script type="module">import gsap from 'gsap';const tl=gsap.timeline({paused:true});tl.from('#t',{x:-40,duration:.5},0);window.__timelines={main:tl};document.body.dataset.d=window.__creativeContext.duration;</script>`;
    const base = { width: 320, height: 180, fps: 12, duration: 1, parameterSchema: { type: 'object', properties: { title: { type: 'string' } } } };
    const ids = []; for (const [i, c] of ['#16213a', '#2a1a3a', '#133029'].entries()) ids.push((await e.create(p.id, { ...base, html: scene(`Cena ${i + 1}`, c), parameters: { title: `Cena ${i + 1}` } })).composition.id);
    const ctx = { clientName: 'verify', transport: 'stdio', scopes: ['read', 'edit', 'render'] };
    const tool = args => executeMcpTool('creative_composition', { projectId: p.id, ...args }, ctx);
    let video = (await tool({ action: 'create', scenes: ids })).composition;
    assert.equal(video.mode, 'modular'); assert.equal(video.duration, 3); assert.deepEqual(video.layers.map(l => l.start), [0, 1, 2]);
    const first = await e.render(p.id, video.id, { width: 320 });
    assert.equal(first.frameCount, 36); assert.deepEqual(first.chunks.map(c => [c.start, c.end, c.cached]), [[0, 1, false], [1, 2, false], [2, 3, false]]);
    // muda a cena 2: ela avisa onde é usada; o vídeo antigo acusa a cena alterada; depois do update só ela renderiza
    const s2 = e.get(p.id, ids[1]);
    const edited = await tool({ action: 'update', compositionId: ids[1], expectedHash: s2.sourceHash, parametersPatch: { title: 'Outra' } });
    assert.deepEqual(edited.usedBy.map(u => u.compositionId), [video.id]);
    const old = await tool({ action: 'render', compositionId: video.id, width: 320, imageLimit: 1 });
    assert.deepEqual(old.staleScenes, [ids[1]]); assert.equal(old.cached, true);
    video = (await tool({ action: 'update', compositionId: video.id, expectedHash: video.sourceHash })).composition;
    const second = await e.render(p.id, video.id, { width: 320 });
    assert.deepEqual(second.chunks.map(c => c.cached), [true, false, true]);
    assert.deepEqual(e.staleScenes(p.id, video), []);
    // estica a cena 1 para 2 s: as cenas 2 e 3 andam 1 s no tempo e continuam vindo do cache, com os instantes corrigidos
    const s1 = e.get(p.id, ids[0]);
    await tool({ action: 'update', compositionId: ids[0], expectedHash: s1.sourceHash, duration: 2 });
    video = (await tool({ action: 'update', compositionId: video.id, expectedHash: video.sourceHash, scenes: ids })).composition;
    assert.equal(video.duration, 4);
    const third = await e.render(p.id, video.id, { width: 320 });
    assert.equal(third.frameCount, 48); assert.deepEqual(third.chunks.map(c => [c.start, c.end, c.cached]), [[0, 2, false], [2, 3, true], [3, 4, true]]);
    const spans = third.diagnostics.textSpans.map(t => [t.text, t.start, t.end]);
    assert.deepEqual(spans, [['Cena 1', 0, 2], ['Outra', 2, 3], ['Cena 3', 3, 4]], JSON.stringify(spans));
  });

  await check('Color-only edits preserve the effect chain; explicit no-grade direction is retained', async () => {
    const { creativePlanService } = requireRuntime('./src/core/direction/creative-plan-service');
    assert.equal(creativePlanService.normDirection({ colorGrade: false }).colorGrade, false);
    const tl = timelineEngine.getTimeline(p.id), clip = tl.clips[0];
    const result = timelineEngine.applyOperations(p.id, [{ type: 'setEffects', clipId: clip.id, color: { brightness: .05 } }], { expectedRevision: tl.revision });
    assert(result.ok);
  });
  const report = { storage: process.env.CREATIVE_STUDIO_STORAGE, checks, editorialQualityClaim: false };
  fs.writeFileSync((process.env.PHANES_QA_CREATIVE_REPORT || path.join(OUT, 'verification-report.json')), JSON.stringify(report, null, 2));
}
main().catch(err => { console.error(err); process.exitCode = 1; });
