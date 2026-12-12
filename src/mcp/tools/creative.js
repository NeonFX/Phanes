'use strict';
/**
 * O que o agente precisa do resultado de um render, sem o que só serve ao disco: caminhos dos quadros (as imagens
 * já vêm na resposta), a ficha da placa de vídeo, os tempos internos e a lista de leitura repetida em dois formatos.
 * O resultado inteiro continua em result.json, na pasta da evidência.
 */
function compactRender(result) {
  const d = result.diagnostics || {}, t = result.timing, rd = result.readability;
  const drop = v => (Array.isArray(v) && !v.length ? undefined : v);
  return {
    diagnostics: { deterministic: d.deterministic, errors: drop(d.errors), deniedRequests: drop(d.deniedRequests), rasterNoise: d.rasterNoise ? d.rasterNoise.length : undefined,
      frames: (d.frames || []).map(f => f.time), backend: d.backend && { mode: d.backend.mode, fallback: d.backend.fallback }, media: d.media?.videos?.length ? d.media : undefined, textSpansCount: d.textSpans?.length },
    timing: t && { totalMs: t.totalMs, msPerFrame: t.msPerFrame, frames: t.frames },
    renderer: result.renderer && { backend: result.renderer.backend, raster: result.renderer.raster },
    readability: rd && { checked: rd.checked, tooFast: rd.tooFast,
      items: rd.tooFast ? [...rd.items].sort((a, b) => a.visible / a.required - b.visible / b.required).slice(0, 8).map(i => ({ text: i.text.slice(0, 60), start: i.start, end: i.end, visible: i.visible, required: i.required, ...(i.spoken ? { spoken: true } : {}), ...(i.cutByVideoEnd ? { cutByVideoEnd: true } : {}) })) : undefined,
      more: rd.tooFast > 8 ? rd.tooFast - 8 : undefined }
  };
}
const fs = require('node:fs');
const { creativeEngine: engine, fail } = require('../../core/creative/creative-engine');
const { creativeAssets: assets } = require('../../core/creative/creative-assets');
const { editorialLearning: prefs } = require('../../core/direction/editorial-learning');
const { referenceDirection: refs } = require('../../core/direction/reference-direction');
const { creativeReview: reviews } = require('../../core/creative/creative-review');
const { mediaIntelligenceService: mi } = require('../../core/vision/media-intelligence-service');
const { CREATIVE_TOOL_DEFINITIONS } = require('../schemas/creative');
const toolNames = new Set(CREATIVE_TOOL_DEFINITIONS.map(t => t.name));
const image = (buffer, mimeType) => ({ data: buffer.toString('base64'), mimeType });
// Agent-facing previews: full-resolution PNG evidence stays on disk (paths in diagnostics);
// the tool returns a ≤720 px JPEG so several portrait frames fit in one MCP response.
async function preview(file, max = 720) {
  try {
    const { loadImage, createCanvas } = require('@napi-rs/canvas');
    const img = await loadImage(fs.readFileSync(file)), k = Math.min(1, max / Math.max(img.width, img.height));
    const c = createCanvas(Math.round(img.width * k), Math.round(img.height * k)); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return image(await c.encode('jpeg', 85), 'image/jpeg');
  } catch { return image(fs.readFileSync(file), 'image/png'); }
}
function creativeActionScope(name, action) {
  if (!toolNames.has(name)) return null;
  if (['render', 'cancel'].includes(action) && ['creative_composition', 'creative_review'].includes(name)) return 'render';
  return { creative_catalog: ['qualify'], creative_composition: ['create', 'update', 'review', 'attach', 'refresh', 'revert', 'resync'], creative_assets: ['register', 'select', 'generation-request', 'import'], creative_preferences: ['propose', 'activate', 'reject', 'retire', 'undo'], creative_reference: ['analyze', 'save', 'blueprint-measure', 'blueprint-save', 'blueprint-update', 'blueprint-delete', 'adapt', 'detach'], creative_review: ['begin', 'correct', 'close'], creative_interchange: ['export'] }[name]?.includes(action) ? 'edit' : 'read';
}
async function executeCreativeTool(name, args, context) {
  if (!toolNames.has(name)) return undefined;
  const { authorizeToolCall } = require('../security');
  const pid = args.projectId, action = args.action;
  const definition = CREATIVE_TOOL_DEFINITIONS.find(d => d.name === name);
  if (!definition.inputSchema.properties.action.enum.includes(action)) fail('INVALID_ACTION', `Unknown ${name} action`);
  const edit = () => authorizeToolCall('timeline_apply_operations', context.scopes);
  const render = () => authorizeToolCall('render_preview', context.scopes);
  if (name === 'creative_catalog') {
    if (action === 'resources') {
      const rc = require('../../core/creative/resource-catalog'), res = rc.searchResources(args);
      // biblioteca visual: o agente escolhe OLHANDO — devolve as folhas de pré-visualização dos pacotes encontrados (até 3)
      if (String(args.kind || '').split(',').includes('visual-asset') && args.sheets !== false) {
        const packs = [...new Set(res.items.filter(i => i.kind === 'visual-asset').map(i => i.source))].slice(0, 3), sheets = [];
        for (const id of packs) for (const s of (res.health['visual-asset']?.packs.find(p => p.id === id)?.sheets || []).slice(0, packs.length === 1 ? 3 : 1)) sheets.push(require('node:path').join(rc.VISUAL_DIR, s));
        if (sheets.length) return { ...res, sheetsShown: packs, _images: await Promise.all(sheets.slice(0, 3).map(f => preview(f, 1480))) };
      }
      return res;
    }
    if (action === 'techniques') return require('../../core/creative/technique-catalog').techniques(args);
    if (action === 'qualifications') return require('../../core/creative/professional-components').qualifications(pid);
    if (action === 'qualify') { edit(); return require('../../core/creative/professional-components').qualify(pid, { ...args, reviewer: args.reviewer || context.clientName }); }
    return action === 'capabilities' ? engine.capabilities() : action === 'workflows' ? { ...engine.workflows(args.workflowId), executable: require('../../core/production/skill-execution').skillExecution.contracts, executionTool: 'creative_workflow' } : engine.search(args);
  }
  if (name === 'creative_composition') {
    if (action === 'list') return { compositions: await Promise.all(engine.list(pid).map(async c => { const job = engine.lastJob(pid, c.id); const assetsChanged = engine.assetsChanged(pid, c); return { ...c, ...(c.context?.sync ? { syncState: await engine.syncState(pid, c) } : {}), ...(job ? { lastJob: job } : {}), ...(assetsChanged.length ? { assetsChanged } : {}) }; })) };
    if (action === 'get') { const c = engine.get(pid, args.compositionId), job = engine.lastJob(pid, c.id); return { composition: c, html: engine.source(pid, args.compositionId), ...(c.context?.sync ? { syncState: await engine.syncState(pid, c) } : {}), ...(job ? { lastJob: job } : {}), ...(engine.assetsChanged(pid, c).length ? { assetsChanged: engine.assetsChanged(pid, c) } : {}) }; }
    if (['create', 'update'].includes(action)) {
      edit();
      if (action === 'update') {
        const spec = engine.get(pid, args.compositionId), html = engine.source(pid, spec.id);
        const { parametersPatch, sourceEdits, ...rest } = args;
        const edited = engine.applyEdits(spec, html, args); // parâmetros mesclados e trocas exatas no código
        return engine.create(pid, { ...spec, html, ...rest, parameters: edited.parameters, html: edited.html, client: context.clientName });
      }
      return engine.create(pid, { ...args, client: context.clientName });
    }
    if (action === 'render') {
      render();
      let gotJob; const jobReady = new Promise(r => { gotJob = r; });
      const promise = engine.render(pid, args.compositionId, { ...args, onJob: gotJob });
      let result;
      if (args.wait === false) {
        // devolve o job assim que existe; resultado em cache volta direto
        const first = await Promise.race([promise.then(r => ({ r })), jobReady.then(job => ({ job }))]);
        if (first.job) { promise.catch(() => {}); return { job: engine.jobStatus(pid, first.job.id), note: 'Poll status by jobId (live: phase, chunks done/cached/running/pending, frames, observed ETA), then retrieve render evidence with render again (cached).' }; }
        result = first.r;
      } else result = await promise;
      const stale = engine.staleScenes(pid, engine.get(pid, args.compositionId));
      return { video: result.videoPath || undefined, evidenceId: result.evidenceId, sourceHash: result.sourceHash, ...result, ...(stale.length ? { staleScenes: stale, staleScenesNote: 'These scenes changed after this video was assembled; this render still shows the old versions. Update the video (action=update with expectedHash) and render again: only changed scenes render.' } : {}), ...require('../../core/creative/creative-engine').layoutChecks(result.diagnostics), ...(context.transport === 'web' ? { diagnostics: result.diagnostics && { ...result.diagnostics, layout: undefined, textSpans: undefined, textSpansCount: result.diagnostics.textSpans?.length } } : compactRender(result)), ...(result.readability?.tooFast ? { readabilityNote: `${result.readability.tooFast} texto(s) somem antes de dar tempo de ler (readability.items, os piores primeiro). Cada texto precisa de 0,5 s + 0,3 s por palavra parado na tela (no kit Canvas: hold/readTime). Item com cutByVideoEnd é o fim do vídeo, não erro.` } : {}), ...(!result.draft ? { delivery: 'Este WebM (com alfa) é a prova para olhar e aprovar, não o arquivo do usuário. Peça muda que é o vídeo inteiro: action=deliver grava o MP4 final e encerra. Peça com som ou que entra num vídeo maior: review → attach → render action=export (tema peca, seção 6).' } : {}), ...(result.draft ? { note: 'Draft render: inspect motion with action=sheet (evidenceId); approve only a final-quality render.' } : {}), _images: await Promise.all(result.diagnostics.frames.slice(0, Math.max(1, Math.min(6, +args.imageLimit || 3))).map(f => preview(f.file))) };
    }
    if (action === 'status') return { job: engine.jobStatus(pid, args.jobId) };
    if (action === 'history') return engine.history(pid, args.compositionId);
    if (action === 'events') { if (args.events !== undefined) edit(); return engine.events(pid, args.compositionId, { events: args.events, expectedHash: args.expectedHash, client: context.clientName }); }
    if (action === 'scan') { render(); return engine.scan(pid, args.compositionId); }
    if (action === 'deliver') { render(); return engine.deliver(pid, args.compositionId, { background: args.background }); }
    if (action === 'look') { render(); const r = await engine.look(pid, args.compositionId, { times: args.times, at: args.at, span: args.span, count: args.count, width: args.width }); const { frames, sheets, ...rest } = r; return { ...rest, sheet: undefined, sheets: sheets.length, _images: await Promise.all(sheets.map(f => preview(f, 1920))) }; }
    if (action === 'sheet') { const r = await engine.sheet(pid, args.compositionId, { evidenceId: args.evidenceId, start: args.start, end: args.end, fps: args.sheetFps, cols: args.cols }); return { ...r, _images: [await preview(r.file, 1600)] }; }
    if (action === 'resync') { edit(); return engine.resync(pid, args.compositionId, { expectedHash: args.expectedHash, force: args.force === true, client: context.clientName }); }
    if (action === 'revert') { edit(); return engine.revert(pid, args.compositionId, { toHash: args.toHash, expectedHash: args.expectedHash, client: context.clientName }); }
    if (action === 'cancel') { render(); const job = engine.jobs.get(args.jobId); if (!job || job.projectId !== pid) fail('JOB_NOT_FOUND', 'Unknown composition job'); return engine.cancel(args.jobId); }
    edit();
    // Sincronia gravada x timeline atual: animação ancorada em palavras que mudaram de lugar não deve entrar calada.
    const sync = ['review', 'attach', 'refresh'].includes(action) ? await engine.syncState(pid, engine.get(pid, args.compositionId), { strong: action !== 'review' }) : null;
    if (sync?.stale && action !== 'review' && args.allowStaleSync !== true) fail('SYNC_STALE', `The timeline changed under this synced composition (${sync.changed.join(', ')}). Run action=resync, render, review, then ${action}; or pass allowStaleSync=true to keep the old timing.`, 409);
    const warn = r => sync?.stale ? { ...r, syncWarning: { ...sync, note: action === 'review' ? 'Approved timing no longer matches the edited timeline; resync before attach/refresh.' : 'Kept stale timing (allowStaleSync).' } } : r;
    if (action === 'review') return warn(engine.review(pid, args.compositionId, { ...args, reviewer: args.reviewer || context.clientName }));
    if (action === 'attach') return warn(engine.attach(pid, args.compositionId, { ...args, client: context.clientName }));
    if (action === 'refresh') return warn(engine.refresh(pid, args.compositionId, { ...args, client: context.clientName }));
  }
  if (name === 'creative_assets') {
    if (action === 'providers') return assets.providers();
    // banco online: mesma busca do painel Mídia (licenças filtradas, ids importáveis); local continua no registro
    if (action === 'search' && (args.provider === 'pexels' || args.provider === 'openverse')) {
      if (args.allowOnline !== true) return assets.search(pid, args); // devolve o erro ONLINE_NOT_AUTHORIZED
      const tl = require('../../core/timeline/timeline-engine').timelineEngine.getTimeline(pid);
      return require('../../core/media/stock-media').stockMedia.search({ provider: args.provider, kind: args.kind === 'image' || args.kind === 'audio' ? args.kind : 'video', query: args.query, page: 1 + Math.floor((Number(args.offset) || 0) / 20), aspect: tl.settings.width / tl.settings.height });
    }
    if (action === 'search') return assets.search(pid, args);
    if (action === 'history') return assets.load(pid);
    if (action === 'ledger') return assets.ledger(pid);
    edit();
    if (action === 'register') return assets.register(pid, args);
    if (action === 'select') return assets.decision(pid, args);
    if (action === 'generation-request') return assets.generation(pid, args);
    if (action === 'import') return require('../../core/media/stock-media').stockMedia.importItem(pid, args.stockId);
  }
  if (name === 'creative_preferences') { if (action === 'get') return { ...prefs.get(pid), applicable: prefs.applicable(pid, { profileId: args.profileId, materialType: args.materialType }) }; edit(); return prefs.apply(pid, args); }
  if (name === 'creative_interchange') { const otio = require('../../integrations/otio-adapter'); if (action === 'status') return otio.status(); edit(); return otio.exportTimeline(pid); }
  if (name === 'creative_reference') {
    if (action === 'list') return refs.list(pid);
    if (action === 'profiles') { const direction = require('../../core/direction/motion-direction'); const list = direction.listProfiles(pid); return args.profileId ? { profile: list.find(p => p.id === args.profileId) || fail('PROFILE_NOT_FOUND', 'Unknown direction profile') } : { profiles: list.map(p => ({ id: p.id, name: p.name, source: p.source, rhythm: p.rhythm })), usage: 'Read one profile with profileId, plan with its decisionRules, then set creative_plan direction.referenceProfile so validation audits the compiled shots against it. For 3D, compositions can import { createStage, ... } from "creative/stage".' }; }
    if (action === 'measure') return refs.measure(pid, args);
    if (action === 'blueprints') return refs.blueprints(pid);
    if (action === 'blueprint-get') return { blueprint: refs.blueprintGet(pid, args.blueprintId) };
    if (action === 'compare') { render(); return refs.compareResult(pid, args); }
    if (['blueprint-measure', 'blueprint-save', 'blueprint-update', 'blueprint-delete', 'adapt', 'detach'].includes(action)) {
      edit();
      const actor = require('../../core/agent/agent-context').current() || require('../../core/agent/agent-context').describe(context);
      if (action === 'blueprint-measure') { const r = await refs.blueprintMeasure(pid, args); return { ...r, _images: r.measure.sheet ? [await preview(r.measure.sheet, 1600)] : [] }; }
      if (action === 'blueprint-save') return refs.blueprintSave(pid, args, actor);
      if (action === 'blueprint-update') return refs.blueprintUpdate(pid, args, actor);
      if (action === 'blueprint-delete') return refs.blueprintDelete(pid, args);
      if (action === 'adapt') return refs.adapt(pid, args, actor);
      if (action === 'detach') return refs.detach(pid, args, actor);
    }
    if (action === 'inspect') { const result = await refs.inspect(pid, args); return { ...result, _images: result.frames.map(f => image(fs.readFileSync(f.file), 'image/jpeg')) }; }
    edit();
    if (action === 'save') return refs.save(pid, { ...args, reviewer: args.reviewer || context.clientName });
    if (action === 'analyze') { const { job } = await mi.startAnalysis(pid, { mediaNames: [args.mediaName], transcribe: false }); if (args.waitSeconds) await mi.waitJob(job.id, Math.min(60, args.waitSeconds)); return { job: mi.getJob(pid, job.id) }; }
  }
  if (name === 'creative_review') {
    if (action === 'list') return reviews.list(pid);
    if (action === 'inspect') { const result = await reviews.inspect(pid, args); return { ...result, frames: result.frames.map(({ time }) => ({ time })), _images: result.frames.map(f => image(f.buffer, 'image/jpeg')) }; }
    if (action === 'render') { render(); return reviews.render(pid, args); }
    if (action === 'framing' || action === 'regions') {
      const vf = require('../../core/vision/visual-framing').visualFraming;
      if (action === 'regions') { const r = await vf.regions(pid, args); return { ...r, _images: r.sheet ? [await preview(r.sheet, 1600)] : [] }; }
      if (args.framingId) { const r = vf.get(pid, args.framingId); return { ...r, _images: r.sheet ? [await preview(r.sheet, 1600)] : [] }; }
      if (!args.observationId && !args.file) render();
      const { file, ...safe } = args; // arquivos arbitrários não: só timeline ou observação
      const r = await vf.framing(pid, safe);
      return { ...r, _images: r.sheet ? [await preview(r.sheet, 1600)] : [] };
    }
    if (['observe', 'observation', 'observations', 'compare', 'packet'].includes(action)) {
      const pr = require('../../core/review/perceptual-review').perceptualReview;
      if (action === 'packet') {
        if (!args.observationId) render();
        const pk = await pr.packet(pid, args);
        const imgs = await Promise.all([...pk.files.strips.slice(0, Math.max(1, Math.min(4, +args.imageLimit || 3))), ...(pk.files.movementSheet ? [pk.files.movementSheet] : [])].map(f => preview(f, 1600)));
        let audio = [];
        if (args.includeAudio && pk.files.audio) {
          try {
            const os = require('node:os'), path = require('node:path'), mp3 = path.join(os.tmpdir(), `pk-${pk.observationId}.mp3`);
            require('node:child_process').spawnSync(require('../../integrations/tool-locator').getToolCapabilities().ffmpeg.path, ['-y', '-loglevel', 'error', '-i', pk.files.audio, '-ac', '1', '-b:a', '64k', mp3], { windowsHide: true });
            audio = [{ data: fs.readFileSync(mp3).toString('base64'), mimeType: 'audio/mpeg' }]; fs.rmSync(mp3, { force: true });
          } catch {}
        }
        return { ...pk, _images: imgs, _audio: audio };
      }
      if (action === 'observations') return { observations: pr.list(pid) };
      if (action === 'observation') { const o = pr.get(pid, args.observationId); return { ...o, motionCurve: undefined, _images: await Promise.all(o.strips.slice(0, Math.max(1, Math.min(6, +args.imageLimit || 3))).map(s => preview(s.file, 1600))) }; }
      if (action === 'compare') { const r = await pr.compare(pid, args); return { ...r, _images: [await preview(r.file, 1400)] }; }
      render();
      const o = await pr.observe(pid, args);
      return { ...o, motionCurve: undefined, motionCurveSamples: o.motionCurve.length, _images: await Promise.all([...o.strips.slice(0, Math.max(1, Math.min(6, +args.imageLimit || 3))).map(s => s.file), ...(o.movementSheet ? [o.movementSheet] : [])].map(f => preview(f, 1600))) };
    }
    edit();
    if (action === 'begin') return reviews.begin(pid, { ...args, reviewer: args.reviewer || context.clientName });
    if (action === 'correct') return reviews.correct(pid, args);
    if (action === 'close') return reviews.close(pid, { ...args, reviewer: args.reviewer || context.clientName });
  }
  fail('INVALID_ACTION', 'Unknown creative operation');
}
module.exports = { executeCreativeTool, creativeActionScope };
