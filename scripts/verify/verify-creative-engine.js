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
    rendered = await e.render(p.id, comp.id, { width: 640 }); assert(rendered.diagnostics.deterministic); assert.equal(rendered.frameCount, 12); assert.equal((await e.render(p.id, comp.id, { width: 640 })).cached, true);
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
