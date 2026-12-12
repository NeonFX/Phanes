'use strict';
const timebase = require('../../engine/timebase');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const Ajv = require('ajv');
const ajv = new Ajv({ strict: true, allErrors: false, loadSchema: undefined });
const { storage, uid, atomicWriteJsonSync, atomicWriteFileSync } = require('../storage');
const { timelineEngine, resolveDimensions } = require('../timeline/timeline-engine');
const { mediaService, computeFileSha256 } = require('../media/media-service');
const { getToolCapabilities, killProcessTree, getInstallDir } = require('../../integrations/tool-locator');
const shader = require('./procedural-shader');
const CATALOG_DIR = path.join(__dirname, '../../assets/creative-catalog');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function fileHashSync(file) {
  const hash = crypto.createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024), fd = fs.openSync(file, 'r');
  try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
const stable = o => JSON.stringify(o, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } };
const fail = (code, message, statusCode = 400) => { throw Object.assign(new Error(message), { code, statusCode }); };
const validId = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(value)) fail('INVALID_ID', 'Invalid project/composition/asset id'); return value; };
const number = (n, min, max, label) => { if (!Number.isFinite(n) || n < min || n > max) fail('INVALID_SPEC', `${label}: expected ${min}–${max}`); return n; };
const clone = o => JSON.parse(JSON.stringify(o));
const compositionHash = (spec, html) => sha(stable(Object.fromEntries(['version', 'mode', 'duration', 'fps', 'width', 'height', 'parameters', 'parameterSchema', 'assets', 'seed', ...(spec.adapter ? ['adapter', 'componentVersion', 'provenance'] : []), ...(spec.context ? ['context'] : [])].map(k => [k, spec[k]]).concat([['html', html]]))));
function renderKeyRuntime(engine) {
  const contract = engine.capabilities().contract;
  const browser = browserPath();
  return {
    worker: sha(fs.readFileSync(path.join(__dirname, 'creative-render-worker.js'))),
    // three-global.js faz parte da adaptação dos blocos de three.js clássico (ver creative-source.js)
    adapter: sha(Buffer.concat([fs.readFileSync(path.join(__dirname, 'creative-source.js')), fs.readFileSync(path.join(__dirname, '../../assets/creative-runtime/three-global.js'))])),
    libraries: contract.libraries,
    shaderRuntime: contract.shaderRuntimeHash,
    browserBuild: browser ? fs.statSync(browser).mtimeMs : undefined
  };
}

/** A peça usa WebGL (three.js, shader, contexto webgl/webgpu)? Então o desenho precisa da GPU emulada. */
function needsGl(spec, html) {
  return Boolean(spec.proceduralShader || spec.shader) || /webgl|webgpu|three|shader|OffscreenCanvas|creative\/stage|loadModel/i.test(String(html || ''));
}

/** Camadas de um documento modular (as que modularDocument gravou em window.__creativeLayers). */
function modularLayersOf(html) {
  const m = /window\.__creativeLayers=(\[[\s\S]*\]);window\.__creativeRender=\(\)=>\{\};<\/script>/.exec(html);
  if (!m) return null;
  try { const list = JSON.parse(m[1]); return Array.isArray(list) && list.length ? list : null; } catch { return null; }
}

function renderEvidenceKey(input, runtime, renderer) {
  const { mediaFrames, ...identity } = renderer || {};
  return sha(stable({
    ...input,
    ...identity,
    ...(mediaFrames ? { mediaFrames: true } : {}),
    worker: runtime.worker,
    adapter: runtime.adapter,
    libraries: runtime.libraries,
    ...(renderer ? { shaderRuntime: runtime.shaderRuntime } : {})
  }));
}
// Render em blocos: cada bloco roda num worker/navegador novo (memória zerada), tem cache próprio
// (uma falha retoma do bloco que faltou) e blocos independentes podem rodar em paralelo.
const CHUNK_SECONDS = 4;
const os = require('node:os');
// Cada worker roda num Job com até 50% de CPU e 1,5 GiB: as faixas paralelas dependem de núcleos e RAM.
// Medido (720p, 16 s, composição leve): 1 worker 17,6 s; 4 blocos/1 faixa 28,4 s; 2 faixas 17,2 s; 4 faixas 12,9 s.
const defaultParallel = () => Math.max(1, Math.min(4, Math.floor(os.cpus().length / 3), Math.floor(os.totalmem() / (2.5 * 1024 ** 3))));
const shaderRuntimePath = path.join(__dirname, '../../assets/creative-runtime/procedural-shader.js');
const hardwareEnabled = () => process.env.CREATIVE_STUDIO_CREATIVE_GPU === '1';
const gpuBudgetMiB = () => Math.max(64, Math.min(512, Number(process.env.CREATIVE_STUDIO_CREATIVE_GPU_MIB) || 128));
let catalog;
function manifest() {
  if (!catalog) { catalog = readJson(path.join(CATALOG_DIR, 'catalog.json'), { version: 1, items: [] }); catalog.items.push(require('./professional-components').item); }
  return catalog;
}

function browserPath() {
  return [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [path.join(p, 'Microsoft/Edge/Application/msedge.exe'), path.join(p, 'Google/Chrome/Application/chrome.exe')])].filter(Boolean).find(p => fs.existsSync(p)) || null;
}
function supervisorPath() {
  return [path.join(getInstallDir(), 'creative-studio-sandbox.exe'), path.resolve(__dirname, '../../../src-tauri/target/release/creative-studio-sandbox.exe'), path.resolve(__dirname, '../../../build-runtime/creative-studio-sandbox.exe')].find(p => fs.existsSync(p)) || null;
}
function projectDir(id) {
  validId(id); if (!storage.getProject(id)) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado', 404);
  return storage.projectPaths(id);
}
function compDir(pid, id) { return path.join(projectDir(pid).compositions, validId(id)); }

class CreativeEngine {
  constructor() { this.running = new Map(); this.jobs = new Map(); this.live = new Map(); this.queue = Promise.resolve(); this.graphics = {}; }
  persistJob(job) { const file = path.join(projectDir(job.projectId).analysis, 'creative-jobs.json'); const rows = readJson(file, []).filter(j => j.id !== job.id); rows.unshift(job); atomicWriteJsonSync(file, rows.slice(0, 100)); }
  jobStatus(pid, id) { const job = this.jobs.get(id) || readJson(path.join(projectDir(pid).analysis, 'creative-jobs.json'), []).find(j => j.id === id); if (!job || job.projectId !== pid) fail('JOB_NOT_FOUND', 'Unknown composition job'); if (['running', 'queued'].includes(job.status)) { let alive = false; try { process.kill(job.pid, 0); alive = true; } catch {} if (!alive) { job.status = 'interrupted'; job.error = 'Owner process ended. Render again to resume from the content cache.'; this.persistJob(job); } } return this.liveProgress(job); }
  /** Assets aprovados cujo conteúdo mudou (cache do índice; ready() relê os arquivos). */
  assetsChanged(pid, spec) { return Object.entries(spec.review?.assetFingerprints || {}).filter(([n, fp]) => { try { return mediaService.fingerprintOf(pid, n) !== fp; } catch { return true; } }).map(([n]) => n); }
  /** Último job de render da composição (mesmo estado para o MCP e o editor; 'interrupted' se o processo dono morreu). */
  lastJob(pid, id) {
    const mem = [...this.jobs.values()].filter(j => j.projectId === pid && j.compositionId === id).pop();
    const row = mem || readJson(path.join(projectDir(pid).analysis, 'creative-jobs.json'), []).find(j => j.compositionId === id);
    if (!row) return null;
    try { return this.jobStatus(pid, row.id); } catch { return null; }
  }
  /** Progresso observado (não estimado por fórmula): blocos por estado, quadros dos workers e ETA pela taxa real. */
  liveProgress(job) {
    const live = this.live.get(job.id);
    if (!live || !['running', 'queued'].includes(job.status)) return job;
    const now = Date.now(), chunks = live.chunks;
    let framesDone = 0, renderedNow = 0, phase = live.phase;
    const running = [];
    for (const c of chunks) {
      if (c.state === 'done' || c.state === 'cached') { framesDone += c.frames; if (c.state === 'done') renderedNow += c.frames; continue; }
      if (c.state !== 'running') continue;
      const p = readJson(c.file, null), fresh = p && p.at >= c.startedAt;
      const f = fresh && p.phase === 'frames' ? p.frame : fresh && p.phase === 'encode' ? c.frames : 0;
      framesDone += f; renderedNow += f;
      running.push({ index: c.i, start: c.a, end: c.b, phase: fresh ? p.phase : 'launch', frame: f, frames: c.frames });
    }
    const total = chunks.reduce((a, c) => a + c.frames, 0);
    const elapsedMs = live.renderStart ? now - live.renderStart : 0;
    // ETA só depois de quadros reais renderizados nesta execução (inclui o custo fixo observado por bloco)
    const rate = renderedNow >= 8 && elapsedMs > 1500 ? renderedNow / elapsedMs : null;
    return { ...job, live: {
      phase: phase === 'render' && running.length && running.every(r => r.phase !== 'frames' && r.phase !== 'encode') ? running[0].phase : phase,
      quality: live.quality, width: live.width, height: live.height, fps: live.fps, chunked: live.chunked,
      chunks: { total: chunks.length, done: chunks.filter(c => c.state === 'done').length, cached: chunks.filter(c => c.state === 'cached').length, running: running.length, pending: chunks.filter(c => c.state === 'pending').length, failed: chunks.filter(c => c.state === 'failed').map(c => ({ index: c.i, start: c.a, end: c.b, error: c.error })) },
      running, frames: { done: framesDone, total }, percent: total ? Math.min(99, Math.floor(framesDone / total * 100)) : null,
      elapsedMs: now - live.t0, etaMs: rate ? Math.round((total - framesDone) / rate) : null, parallel: live.parallel || 1 } };
  }
  capabilities() {
    const ready = process.platform === 'win32' && Boolean(browserPath() && supervisorPath());
    const adapters = require('./composition-adapters');
    return {
      version: 1, available: ready, modes: ['library', 'modular', 'code'], catalogCount: manifest().items.length,
      browser: Boolean(browserPath()), resourceSupervisor: Boolean(supervisorPath()),
      gpu: { default: 'software', hardwareOptIn: hardwareEnabled(), maxConcurrent: 1, allocationBudgetMiB: gpuBudgetMiB(),
        detection: 'Chromium SystemInfo in the isolated worker; effective renderer and devices reported on each result',
        fallback: 'auto falls back to software; hardware reports failure if unavailable', observed: { ...this.graphics } },
      security: { chromiumSandbox: true, opaqueOrigin: true, network: 'declared local assets, embedded visual library and pinned runtime modules only (loopback, per-render token); no external network', nativeIPC: false, memoryMiB: 1536, cpuPercent: 50, processes: 20, deadlineSeconds: 600, supportedPlatforms: ['win32'], missingIsolation: 'execution blocked' },
      contract: {
        version: 'creative-composition/1', render: '__creativeRender(t,params), WAAPI, paused __timelines; hf-seek waitUntil supported',
        libraries: { gsap: require('gsap/package.json').version, three: readJson(path.join(path.dirname(require.resolve('three')), '../package.json'), {}).version, 'creative/stage': `stage-kit/2+${sha(fs.readFileSync(path.join(__dirname, '../../assets/creative-runtime/stage-kit.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', '..', 'engine', 'director-camera.js'), 'utf8')).slice(0, 12)}`, 'creative/kit': `creative-kit/2+${sha(fs.readFileSync(path.join(__dirname, '../../assets/creative-runtime/creative-kit.js'))).slice(0, 12)}`, 'creative/media-frames': `media-frames/1+${sha(fs.readFileSync(path.join(__dirname, '../../assets/creative-runtime/media-frames.js')) + fs.readFileSync(path.join(__dirname, 'media-frame-source.js'))).slice(0, 12)}`, professional: adapters.runtimeFingerprint() },
        shaders: shader.contract, shaderRuntimeHash: sha(fs.readFileSync(shaderRuntimePath)),
        adapters: Object.values(adapters.ADAPTERS), embeddedAudio: 'Use canonical audio tracks', maxDurationSeconds: 120, maxFps: 240,
        context: 'window.__creativeContext = { timelineStart, timeOffset, duration, fps, words:[{text,start,end}] (tempo local), envelope:{fps,data(base64 u8)}, markers:[{label,time}], tracks:{id:{mediaName,samples:[[t,x,y,w,h,conf]]}} (sync.tracks) } — preenchido por sync na criação/atualização',
        kit: "import { ... } from 'creative/kit' — easing/bezier/spring, trilhas de keyframes, cue('palavra'), envelope, câmera 2D (foco em retângulo) e 3D (pinhole), revelação de palavras, traços progressivos; kit 2: springTrack/follow/followCamera, sequence/stagger com overlap, árvore de nós (node/drawTree/locate), parallax/toScreen/depthBlur, wipe/iris/clipBox, morph/boxMix/pathAt, layoutText/fitText/drawText/textOnPath, glow/shadowed/lightPool/vignette/grain, drawMedia/frameRegions/regionsAt (sync.regions), cueSpan/speechTimes; kit 3: phrases/captionLine (legenda cinética por frase no tempo da fala), cursorTrack/drawCursor, burst (partículas), deviceFrame/drawCover (material real em moldura), highlight/spotlight, rollDigits/stepAt, shake/squash, sheen/softShadow, shutter (motion blur por amostragem temporal). Técnicas com exemplos: creative_catalog action=techniques",
        rendering: { chunkSeconds: `adaptativo: ${CHUNK_SECONDS}–8 s (≈ 2 blocos por faixa); chunkSeconds força`, parallelDefault: defaultParallel(), parallelMemoryCap: '1 faixa por 1,6 GiB livres', parallelHeavyCap: 'até 2 faixas quando o último render desta composição mediu ≥ 250 ms/quadro (CPU já saturada); parallel explícito ignora', draft: 'quality=draft: metade da largura e metade do FPS, só para revisão; nunca é anexado' }
      },
      limitations: ['Catalog drafts require actual rendered evidence and agent visual approval before insertion.', 'Source and parameters remain editable; rendered timeline assets do not expose individual objects.', 'GSAP license for visual authoring has not been cleared; professional integrations use WAAPI.', 'Motion Canvas and proprietary MAX are not bundled execution engines.']
    };
  }
  search(opts = {}) {
    let items = manifest().items;
    const variants = opts.projectId ? require('./professional-components').qualifications(opts.projectId).variants : [];
    items = items.map(i => {
      const matches = variants.filter(v => v.componentId === i.id && v.componentVersion === i.version && v.adapter?.runtimeHash === require('./composition-adapters').runtimeFingerprint());
      return { ...i, qualificationState: matches.some(v => v.status === 'production-ready') ? 'production-ready' : matches.some(v => v.status === 'validated') ? 'validated' : ['blocked-license', 'blocked-rights'].includes(i.status) ? 'blocked-rights' : i.status === 'compatible' ? 'compatible' : i.status === 'experimental' ? 'experimental' : 'draft', ...(matches.length ? { qualifiedVariants: matches } : {}) };
    });
    const query = String(opts.query || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const aliases = { titulo: 'title', titulos: 'title', grafico: 'chart', graficos: 'chart', legenda: 'caption', legendas: 'caption', transicao: 'transition', transicoes: 'transition', dados: 'data', comparacao: 'comparison', mapa: 'map', camera: 'camera', abertura: 'intro', texto: 'text' };
    const terms = query.split(/\s+/).filter(Boolean).map(w => aliases[w] || w);
    items = items.filter(i => (!opts.provider || i.provider === opts.provider) && (!opts.style || i.style === opts.style) && (!opts.status || i.status === opts.status || i.qualificationState === opts.status) && (!opts.purpose || i.purpose === opts.purpose || i.tags.includes(opts.purpose)) && (!opts.format || i.formats.includes(opts.format)) && (!opts.duration || i.duration.min <= opts.duration && i.duration.max >= opts.duration) && terms.every(t => `${i.id} ${i.name} ${i.description || ''} ${i.tags.join(' ')}`.toLowerCase().includes(t)));
    const offset = Math.max(0, Number(opts.offset) || 0), limit = Math.max(1, Math.min(100, Number(opts.limit) || 30));
    return { version: 1, total: items.length, offset, nextOffset: offset + limit < items.length ? offset + limit : null, items: items.slice(offset, offset + limit), productionPolicy: 'Drafts are not production-ready until rendered and visually approved per source/parameter hash.' };
  }
  workflows(id) {
    const data = readJson(path.join(CATALOG_DIR, 'workflows.json'), { workflows: [] });
    return id ? data.workflows.find(w => w.id === id) || fail('WORKFLOW_NOT_FOUND', 'Unknown reference workflow', 404) : { workflows: data.workflows.map(({ id, source }) => ({ id, source })), note: 'Reference documents. Executable professional contracts are discovered and run with creative_workflow.' };
  }
  get(pid, id) { const comp = readJson(path.join(compDir(pid, id), 'spec.json'), null); if (!comp || comp.engine !== 'open-creative/1') fail('COMPOSITION_NOT_FOUND', 'Open composition not found', 404); return comp; }
  source(pid, id) { this.get(pid, id); return fs.readFileSync(path.join(compDir(pid, id), 'index.html'), 'utf8'); }
  list(pid) { const dir = projectDir(pid).compositions; return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && /^[\w-]+$/.test(e.name)).map(e => readJson(path.join(dir, e.name, 'spec.json'), null)).filter(c => c?.engine === 'open-creative/1'); }
  /**
   * Vídeo por cenas: `scenes` é a lista de composições em sequência (id, ou { compositionId, duration, parameters }).
   * Vira um vídeo em camadas com os inícios calculados; duração = soma, tamanho e fps = os da primeira cena.
   */
  scenesInput(pid, input) {
    if (input.scenes.length > 24) fail('INVALID_LAYERS', 'Maximum 24 scenes');
    let at = 0; const first = this.get(pid, validId(typeof input.scenes[0] === 'string' ? input.scenes[0] : input.scenes[0]?.compositionId));
    const layers = input.scenes.map((s, i) => {
      const ref = typeof s === 'string' ? { compositionId: s } : s || {}, child = this.get(pid, validId(ref.compositionId));
      const duration = number(ref.duration ?? child.duration, .1, child.duration, 'scene duration'), layer = { id: `cena-${i + 1}`, compositionId: child.id, start: +at.toFixed(6), duration, ...(ref.parameters ? { parameters: ref.parameters } : {}) };
      at += duration; return layer;
    });
    const { scenes, ...rest } = input;
    return { width: first.width, height: first.height, fpsRate: first.fpsRate, fps: first.fps, ...rest, mode: 'modular', layers, duration: +at.toFixed(6) };
  }
  /** Vídeos em camadas do projeto que usam esta composição como cena. */
  usedBy(pid, id) { return this.list(pid).filter(c => c.mode === 'modular' && (c.layers || []).some(l => l.compositionId === id)).map(c => ({ compositionId: c.id, name: c.name })); }
  /** Cenas de um vídeo em camadas que mudaram depois que ele foi montado (o vídeo guarda a versão de cada uma). */
  staleScenes(pid, spec) {
    if (spec?.mode !== 'modular' || !spec.layerHashes) return [];
    return Object.entries(spec.layerHashes).filter(([id, hash]) => readJson(path.join(compDir(pid, id), 'spec.json'), null)?.sourceHash !== hash).map(([id]) => id);
  }
  async create(pid, input = {}) {
    if (Array.isArray(input.scenes) && input.scenes.length) input = this.scenesInput(pid, input);
    if (input.shader) input = shader.compositionInput(input);
    if (input.mode === 'library' && input.componentId === 'studio.signal-to-story') input = require('./professional-components').prepare(input);
    const paths = projectDir(pid), project = storage.getProject(pid);
    const projectTime = timelineEngine.getTimeline(pid).settings;
    const id = validId(input.compositionId || uid('comp'));
    const dir = compDir(pid, id);
    const existing = readJson(path.join(dir, 'spec.json'), null);
    if (input.expectedHash && input.expectedHash !== existing?.sourceHash) fail('COMPOSITION_CONFLICT', 'Source changed; reload before updating', 409);
    if (existing && !input.expectedHash) fail('COMPOSITION_CONFLICT', 'expectedHash is required when updating an existing composition', 409);
    const mode = input.mode || 'code';
    if (!['library', 'modular', 'code'].includes(mode)) fail('INVALID_SPEC', 'Unknown creative mode');
    const [defaultWidth, defaultHeight] = resolveDimensions(project.format || '16:9', project.resolution || '1080p');
    const spec = { engine: 'open-creative/1', version: 'creative-composition/1', id, projectId: pid, name: String(input.name || 'Composição original').slice(0, 160), mode, duration: number(input.duration ?? 4, .5, 120, 'duration'), fps: timebase.value(input.fpsRate ?? input.fps ?? projectTime.fpsRate ?? projectTime.fps ?? 30), fpsRate: timebase.rate(input.fpsRate ?? input.fps ?? projectTime.fpsRate ?? projectTime.fps ?? 30), width: number(input.width ?? defaultWidth, 64, 3840, 'width'), height: number(input.height ?? defaultHeight, 64, 2160, 'height'), parameters: clone(input.parameters || {}), parameterSchema: clone(input.parameterSchema || {}), assets: clone(input.assets || []), seed: number(input.seed ?? 12345, 0, 2147483647, 'seed'), createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(), rationale: String(input.rationale || '').slice(0, 2000), renderedMediaName: null, renderedVideoPath: null, review: null, createdBy: existing?.createdBy || input.client || 'mcp-client', updatedBy: input.client || 'mcp-client' };
    if (!Number.isInteger(spec.width) || !Number.isInteger(spec.height)) fail('INVALID_SPEC', 'Dimensions must be integers');
    if (input.proceduralShader && mode === 'code' && (input.shader || existing?.proceduralShader && input.html === this.source(pid, id))) {
      if (spec.width * spec.height > 1920 * 1080) fail('SHADER_BUDGET', 'Shader resolution exceeds 2,073,600 pixels.');
      spec.proceduralShader = input.proceduralShader;
    }
    if (Buffer.byteLength(stable(spec.parameters)) > 128 * 1024 || spec.assets.length > 40) fail('SPEC_TOO_LARGE', 'Parameter/asset budget exceeded');
    if (Buffer.byteLength(stable(spec.parameterSchema)) > 32 * 1024) fail('SCHEMA_TOO_LARGE', 'Parameter schema exceeds 32 KiB');
    if (Object.keys(spec.parameterSchema).length) {
      const checkSchema = node => { if (!node || typeof node !== 'object') return; for (const [k, v] of Object.entries(node)) { if (['pattern', 'patternProperties', '$ref', '$async', 'allOf', 'anyOf', 'oneOf', 'not'].includes(k)) fail('UNSUPPORTED_SCHEMA', 'Use bounded parameter schemas without regex, references or combinators'); checkSchema(v); } };
      checkSchema(spec.parameterSchema);
      let validate;
      try { validate = ajv.compile(spec.parameterSchema); } catch (e) { fail('INVALID_PARAMETER_SCHEMA', e.message); }
      if (!validate(spec.parameters)) fail('INVALID_PARAMETERS', ajv.errorsText(validate.errors));
    }
    if (input.classic) spec.classic = clone(input.classic);
    // beats sonoros declarados (fora do hash: trocar o som não exige novo render)
    { const ce = require('./composition-events'); const ev = input.soundEvents !== undefined ? ce.normalizeDeclared(input.soundEvents, spec.duration) : (existing?.soundEvents || []).filter(e => e.t <= spec.duration); if (ev.length) spec.soundEvents = ev; }
    // Contexto temporal (sincronia com fala/eventos e tempo global): resolvido aqui, gravado no spec e
    // incluído no hash — o render continua uma função pura de (fonte, parâmetros, contexto, t).
    if (input.sync) spec.context = await this.resolveContext(pid, spec, input.sync, input.timeOffset);
    else if (input.context && typeof input.context === 'object') spec.context = clone(input.context);
    if (spec.context && input.timeOffset !== undefined) spec.context.timeOffset = number(Number(input.timeOffset), -86400, 86400, 'timeOffset');
    else if (!spec.context && input.timeOffset !== undefined && Number(input.timeOffset) !== 0) spec.context = { version: 1, timeOffset: number(Number(input.timeOffset), -86400, 86400, 'timeOffset') };
    // Plano de um mundo persistente (creative_world): identidade, objetos e estado compartilhado
    // entram no contexto (e no hash). O código autoral é o mesmo em todos os planos.
    if (input.world && typeof input.world === 'object') {
      const w = clone(input.world);
      spec.world = { id: validId(w.id), shotId: validId(w.shotId), from: Number(w.from) || 0, to: Number(w.to) || 0, worldHash: String(w.worldHash || '').slice(0, 80), objects: Array.isArray(w.objects) ? w.objects : [], state: w.state && typeof w.state === 'object' ? w.state : {} };
      spec.context = { ...(spec.context || { version: 1, timeOffset: Number(input.timeOffset) || 0 }), world: { id: spec.world.id, shotId: spec.world.shotId, from: spec.world.from, to: spec.world.to, objects: spec.world.objects, state: spec.world.state } };
    }
    if (existing?.syncAttach && spec.context?.sync && !spec.context.sync.mediaName) spec.syncAttach = existing.syncAttach; // clipes anexados continuam onde estavam
    if (spec.context && Buffer.byteLength(stable(spec.context)) > 160 * 1024) fail('CONTEXT_TOO_LARGE', 'Sync context exceeds 160 KiB; shorten the range');
    // Existing saved compositions retain their original hash contract. New
    // adapters are explicit; no automatic conversion of a user's old projects.
    if (input.adapter) spec.adapter = require('./composition-adapters').resolveAdapter(input.adapter);
    if (input.componentVersion) spec.componentVersion = String(input.componentVersion).slice(0, 80);
    if (input.provenance) spec.provenance = clone(input.provenance);
    if (input.professionalReport) spec.professionalReport = clone(input.professionalReport);
    const names = new Set();
    for (const asset of spec.assets) { validId(asset.id); if (names.has(asset.id)) fail('INVALID_ASSET', 'Duplicate asset id'); names.add(asset.id); if (typeof asset.mediaName !== 'string' || path.basename(asset.mediaName) !== asset.mediaName) fail('INVALID_ASSET', 'Only declared project media are allowed'); if (!fs.existsSync(mediaService.resolveMediaFile(pid, asset.mediaName))) fail('MISSING_ASSET', `Missing asset ${asset.id}`); }
    let html;
    if (mode === 'library') {
      const component = manifest().items.find(i => i.id === input.componentId);
      if (!component) fail('COMPONENT_NOT_FOUND', 'Unknown catalog component');
      if (['blocked-license', 'rejected-quality'].includes(component.status) || !component.sourceFile) fail('COMPONENT_BLOCKED', component.reason);
      // sem duração explícita, usa a mínima do componente: 4 s fixos cortavam a saída de blocos de 4,8–8 s
      if (input.duration === undefined && Number.isFinite(component.duration?.min)) spec.duration = Math.min(60, Math.max(.5, component.duration.min));
      // componente desenhado para outra proporção: aceito, mas o agente precisa saber antes de revisar
      if (input.width === undefined && input.height === undefined && component.width && component.height && Math.abs(component.width / component.height - spec.width / spec.height) > .05) spec.formatWarning = `Componente desenhado em ${component.width}x${component.height} (${(component.formats || []).join(', ')}); o projeto é ${spec.width}x${spec.height}. Revise o enquadramento nos quadros renderizados.`;
      spec.componentId = component.id; spec.provenance = { source: component.source, commit: component.commit, license: component.license, upstreamFile: component.upstreamFile, sourceHash: component.sourceHash };
      html = fs.readFileSync(path.join(CATALOG_DIR, component.sourceFile), 'utf8');
      // Keep original IDs, easing and animation. Only the design coordinate size is fixed by upstream.
      spec.width = component.width; spec.height = component.height;
      spec.catalogStatus = component.status;
    } else if (mode === 'modular') {
      spec.layers = clone(input.layers || []);
      delete spec.layerHashes; // versão de cada cena no momento da montagem (staleScenes)
      html = await this.modularDocument(pid, spec);
    } else html = String(input.html || '');
    if (!html.trim() || Buffer.byteLength(html) > 512 * 1024) fail('INVALID_SOURCE', 'Expected 1–524288 bytes of HTML/CSS/JavaScript');
    spec.sourceHash = compositionHash(spec, html);
    fs.mkdirSync(dir, { recursive: true });
    if (existing) { const hist = path.join(dir, 'history'); fs.mkdirSync(hist, { recursive: true }); atomicWriteJsonSync(path.join(hist, `${existing.sourceHash}.json`), { spec: existing, html: fs.readFileSync(path.join(dir, 'index.html'), 'utf8') }); }
    atomicWriteFileSync(path.join(dir, 'index.html'), html);
    atomicWriteJsonSync(path.join(dir, 'spec.json'), spec);
    this.syncIndex(pid, spec);
    storage.recordAudit({ tool: 'creative_composition', projectId: pid, summary: `Composição ${mode}: ${spec.name}`, client: input.client || 'mcp-client' });
    const parents = existing ? this.usedBy(pid, id) : [];
    if (parents.length) return { ok: true, composition: spec, reviewRequired: true, usedBy: parents, next: `This composition is a scene of ${parents.map(p => p.compositionId).join(', ')}: update that video (action=update with its expectedHash, nothing else) to pick up this version; only the changed scene renders again.` };
    return { ok: true, composition: spec, reviewRequired: true, next: 'Render samples, inspect returned images, approve with sourceHash and evidenceId, then attach.' };
  }
  async modularDocument(pid, spec) {
    if (!Array.isArray(spec.layers) || !spec.layers.length || spec.layers.length > 24) fail('INVALID_LAYERS', 'Expected 1–24 layers');
    const { serialize, parse } = await import('parse5');
    const { prepareDocument } = require('./creative-source');
    const layers = [];
    const seen = new Set();
    for (let i = 0; i < spec.layers.length; i++) {
      const l = spec.layers[i], id = validId(l.id || `layer-${i}`); if (seen.has(id)) fail('INVALID_LAYERS', 'Duplicate layer id'); seen.add(id);
      if (l.parent && !seen.has(l.parent)) fail('INVALID_LAYERS', 'Parent must precede child (cycles are forbidden)');
      const start = number(l.start ?? 0, 0, spec.duration, 'layer.start'), duration = number(l.duration ?? spec.duration - start, .01, spec.duration - start, 'layer.duration');
      // inherited: parâmetros atuais da cena, lidos a cada montagem. Antes eram copiados para dentro da camada e
      // gravados no vídeo: mudar o texto de uma cena não chegava mais ao vídeo que a usava.
      let source, width, height, base = null, inherited = null;
      if (l.compositionId) { const child = this.get(pid, l.compositionId); base = child; (spec.layerHashes ||= {})[child.id] = child.sourceHash; if (child.mode === 'modular') fail('NESTED_COMPOSITION', 'Use parent layer hierarchy instead of recursively nesting modular compositions'); width = child.width; height = child.height; source = this.source(pid, l.compositionId); inherited = child.parameters; for (const a of child.assets || []) { if (spec.assets.some(s => s.id === a.id && s.mediaName !== a.mediaName)) fail('ASSET_CONFLICT', 'Layer asset ids conflict'); if (!spec.assets.some(s => s.id === a.id)) spec.assets.push(a); } }
      else { const item = manifest().items.find(c => c.id === l.componentId); if (!item?.sourceFile || item.status === 'blocked-license') fail('COMPONENT_BLOCKED', 'Unknown/blocked layer component'); width = item.width; height = item.height; source = fs.readFileSync(path.join(CATALOG_DIR, item.sourceFile), 'utf8'); }
      // Independent opaque iframes isolate IDs and GSAP globals across layers.
      // Child source is a declared inline document, not code evaluated in Node.
      if (!Array.isArray(l.keyframes || []) || (l.keyframes || []).length > 100) fail('KEYFRAME_LIMIT', 'Maximum 100 keyframes per layer');
      for (const k of l.keyframes || []) { number(k.time, 0, duration, 'keyframe time'); for (const key of ['x', 'y', 'scale', 'opacity']) if (k[key] !== undefined) number(k[key], key === 'scale' ? .01 : key === 'opacity' ? 0 : -3840, key === 'scale' ? 8 : key === 'opacity' ? 1 : 3840, `keyframe ${key}`); }
      const parentWidth = layers.find(p => p.id === l.parent)?.width || spec.width;
      layers.push({ id, parent: l.parent, width, height, baseScale: parentWidth / width, start, duration, x: number(l.x ?? 0, -3840, 3840, 'x'), y: number(l.y ?? 0, -2160, 2160, 'y'), scale: number(l.scale ?? 1, .01, 8, 'scale'), opacity: number(l.opacity ?? 1, 0, 1, 'opacity'), source, base, parameters: l.parameters || inherited || {}, keyframes: l.keyframes || [] });
    }
    // The modular runtime is trusted data-driven code; layer HTML is loaded by the
    // worker, which flattens its DOM into shadowless prefixed documents below.
    // Each layer has its own prefixed selectors, globals and paused timeline.
    const escaped = v => JSON.stringify(v).replace(/</g, '\\u003c');
    let html = '<html><head></head><body>';
    const scripts = [];
    for (const layer of layers) {
      // A cena vê o PRÓPRIO contexto (duração, sincronia e semente da composição dela), como quando é renderizada
      // sozinha; antes via a duração do vídeo inteiro, e mudar o tamanho do vídeo mudava todas as cenas por dentro.
      // Componente do catálogo não tem composição própria: fica com o do vídeo e a duração da camada.
      const { base, ...plain } = layer;
      const own = base ? { ...base, assets: spec.assets } : { ...spec, duration: layer.duration };
      const doc = parse(await prepareDocument(layer.source, { ...own, width: layer.width, height: layer.height, parameters: layer.parameters }, { nonce: '__MODULAR_NONCE__', host: '__MODULAR_HOST__' }));
      const find = (n, tag) => n.tagName === tag ? n : (n.childNodes || []).map(c => find(c, tag)).find(Boolean);
      const body = find(doc, 'body'), head = find(doc, 'head');
      // A separate HTML document per layer is mounted by the browser worker so
      // complex imported selectors/scripts remain intact. No regex rewriting.
      html += `<div id="${layer.id}" data-parent="${layer.parent || ''}" style="position:absolute;inset:0"></div>`;
      scripts.push({ ...plain, source: serialize(doc), keyframes: layer.keyframes });
    }
    html += `<script>window.__creativeLayers=${escaped(scripts)};window.__creativeRender=()=>{};</script></body></html>`;
    return html;
  }
  /** Palavras, envelope de áudio e marcadores de um intervalo, em tempo LOCAL da composição. */
  async resolveContext(pid, spec, sync = {}, timeOffset, { light = false, strong = false } = {}) {
    const fpsEnv = Math.max(10, Math.min(60, Math.round(Number(sync.envelopeFps) || spec.fps || 30)));
    const ctx = { version: 1, duration: spec.duration, fps: spec.fps, timeOffset: Number(timeOffset) || 0 };
    // pedido normalizado: permite ressincronizar depois de mudanças de corte (resync) sem o agente reenviar nada
    ctx.sync = Object.fromEntries(Object.entries({ timelineStart: sync.mediaName ? undefined : Number(sync.timelineStart ?? 0), mediaName: sync.mediaName ? String(sync.mediaName) : undefined, mediaStart: sync.mediaName ? Number(sync.mediaStart ?? 0) : undefined, words: sync.words === false ? false : undefined, envelope: sync.envelope ? true : undefined, envelopeFps: sync.envelopeFps ? fpsEnv : undefined, envelopeTrack: sync.envelopeTrack ? String(sync.envelopeTrack) : undefined, markers: sync.markers === false ? false : undefined }).filter(([, v]) => v !== undefined));
    const sources = [];
    if (sync.mediaName) { // gravação crua: [mediaStart, mediaStart + duração] da mídia
      const mediaStart = number(Number(sync.mediaStart ?? 0), 0, 86400, 'sync.mediaStart');
      ctx.media = { mediaName: String(sync.mediaName), mediaStart };
      const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
      if (sync.words !== false) ctx.words = mi.wordsInRange(pid, ctx.media.mediaName, mediaStart, mediaStart + spec.duration).map(w => ({ text: String(w.word).trim(), start: +(w.start - mediaStart).toFixed(3), end: +(w.end - mediaStart).toFixed(3) }));
      sources.push({ file: mediaService.resolveMediaFile(pid, ctx.media.mediaName), name: ctx.media.mediaName, srcStart: mediaStart, start: 0, end: spec.duration, speed: 1 });
    } else { // timeline canônica: o que se ouve em [timelineStart, timelineStart + duração], depois dos cortes
      const t0 = number(Number(sync.timelineStart ?? 0), 0, 86400, 'sync.timelineStart'), t1 = t0 + spec.duration;
      const tl = timelineEngine.getTimeline(pid);
      ctx.timelineStart = t0; ctx.timelineRevision = tl.revision;
      if (sync.words !== false) {
        const { reviewEvidence } = require('../review/review-evidence');
        ctx.words = reviewEvidence.editedWords({ ...tl, projectId: pid }).filter(w => w.end > t0 && w.start < t1).map(w => ({ text: w.text, start: +(w.start - t0).toFixed(3), end: +(w.end - t0).toFixed(3) }));
      }
      if (sync.markers !== false) ctx.markers = (tl.markers || []).filter(m => m.time >= t0 && m.time < t1).slice(0, 200).map(m => ({ label: String(m.label || m.name || '').slice(0, 80), category: m.category || null, time: +(m.time - t0).toFixed(3) }));
      { // trechos audíveis no intervalo: base do envelope e da impressão digital do áudio (detecta cortes)
        const tracks = new Map(tl.tracks.map(t => [t.id, t]));
        for (const c of tl.clips) {
          const tr = tracks.get(c.trackId);
          if (!c.mediaName || c.mediaKind === 'image' || !tr || tr.muted || (tr.type !== 'audio' && !(tr.type === 'video' && tr.id === 'v1')) || c.linkedAudioId || c.audio?.muted) continue;
          if (sync.envelopeTrack && tr.id !== sync.envelopeTrack) continue;
          const a = Math.max(t0, c.start), b = Math.min(t1, c.start + c.duration);
          if (b <= a) continue;
          let file = null; try { file = mediaService.resolveMediaFile(pid, c.mediaName); } catch {}
          sources.push({ file, name: c.mediaName, srcStart: (c.inPoint || 0) + (a - c.start) * (c.speed || 1), start: a - t0, end: b - t0, speed: c.speed || 1 });
        }
      }
    }
    if (ctx.words) ctx.words = ctx.words.filter(w => w.text && w.end > 0 && w.start < spec.duration).slice(0, 4000);
    ctx.audioLayout = sha(stable(sources.map(x => [x.name || path.basename(x.file || ''), +x.srcStart.toFixed(3), +x.start.toFixed(3), +x.end.toFixed(3), x.speed])));
    // identidade do conteúdo (não só do nome): trocar o arquivo por outro com o mesmo nome deixa a sincronia desatualizada
    ctx.transcriptStamp = this.transcriptStamp(pid, sources.map(x => x.name).filter(Boolean));
    ctx.mediaFingerprints = {};
    for (const x of sources) if (x.name && !ctx.mediaFingerprints[x.name]) { try { ctx.mediaFingerprints[x.name] = mediaService.fingerprintOf(pid, x.name, { strong: Boolean(strong) }); } catch { ctx.mediaFingerprints[x.name] = null; } }
    if (sync.envelope && sources.length && !light) ctx.envelope = { fps: fpsEnv, data: await this.envelope(sources, spec.duration, fpsEnv) };
    // regiões medidas (rostos, linhas de texto, conteúdo) de mídias de origem: regionsAt()/frameRegions() no kit
    if (Array.isArray(sync.regions) && sync.regions.length) {
      ctx.sync.regions = sync.regions.slice(0, 4).map(r => Object.fromEntries(Object.entries({ mediaName: String(r.mediaName || ''), times: Array.isArray(r.times) ? r.times.slice(0, 60).map(Number).filter(Number.isFinite) : undefined, start: r.times ? undefined : Number(r.start ?? 0), end: r.times ? undefined : (r.end !== undefined ? Number(r.end) : undefined), every: r.times ? undefined : Number(r.every || 2) }).filter(([, v]) => v !== undefined)));
      if (!light) {
        const { visualFraming } = require('../vision/visual-framing');
        ctx.regions = {};
        for (const r of ctx.sync.regions) { const out = await visualFraming.regions(pid, { ...r, sheet: false }); ctx.regions[r.mediaName] = { width: out.width, height: out.height, samples: out.samples.map(s => ({ t: s.t, faces: (s.faces || []).map(f => f.slice(0, 4)), facesMeasured: s.faces !== null, text: s.text.slice(0, 40), content: s.content })) }; }
      }
    }
    // caminhos rastreados no material filmado (media_semantics track): trackAt(id, srcTime) no kit
    if (Array.isArray(sync.tracks) && sync.tracks.length) {
      ctx.sync.tracks = sync.tracks.slice(0, 8).map(t => String(typeof t === 'string' ? t : t?.id || '').replace(/[^\w-]/g, '').slice(0, 40)).filter(Boolean);
      if (!light) {
        const { motionTrack } = require('../vision/motion-track');
        ctx.tracks = {};
        for (const id of ctx.sync.tracks) { const t = motionTrack.load(pid, id); if (!t) fail('TRACK_NOT_FOUND', `Rastreamento ${id} não existe (media_semantics action=track)`); ctx.tracks[id] = { mediaName: t.mediaName, label: t.label, validFrom: t.summary.validFrom, validTo: t.summary.validTo, samples: t.samples.filter(p => !p.weak).map(p => [p.t, p.x, p.y, p.w, p.h, p.conf]) }; }
      }
    }
    return ctx;
  }
  /** Data dos arquivos de transcrição das mídias ouvidas: correções de transcrição não mudam a revisão da timeline. */
  transcriptStamp(pid, names) {
    const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
    return sha(stable([...new Set(names)].sort().map(n => { try { const rec = mi.loadRecord(pid, n), f = rec && mi.transcriptFile(pid, rec); return [n, f && fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0]; } catch { return [n, 0]; } })));
  }
  /** Início sincronizado efetivo: acompanha o clipe anexado (se um corte anterior o deslocou), mantendo o deslocamento do attach. */
  syncAnchor(spec, tl) {
    const c = spec.context; if (!c?.sync || c.sync.mediaName) return null;
    const offs = tl.clips.filter(x => x.compositionId === spec.id).map(x => x.start - (x.inPoint || 0));
    if (!offs.length || !offs.every(o => Math.abs(o - offs[0]) < .5 / spec.fps)) return c.timelineStart;
    return Math.max(0, +(offs[0] - (spec.syncAttach?.delta || 0)).toFixed(3));
  }
  /** A sincronia gravada ainda corresponde à timeline? Compara palavras, marcadores e trechos de áudio (não só a revisão). */
  async syncState(pid, spec, { strong = false } = {}) {
    const c = spec.context; if (!c?.sync) return null;
    const tl = timelineEngine.getTimeline(pid), anchor = this.syncAnchor(spec, tl);
    // conteúdo das mídias ouvidas: índice em cache na interface, releitura completa (strong) antes de attach/refresh/resync
    const mediaChanged = Object.entries(c.mediaFingerprints || {}).filter(([name, fp]) => { if (!fp) return false; try { return mediaService.fingerprintOf(pid, name, { strong }) !== fp; } catch { return true; } }).map(([name]) => name);
    const transcriptsSame = !c.transcriptStamp || this.transcriptStamp(pid, Object.keys(c.mediaFingerprints || {})) === c.transcriptStamp;
    if (!mediaChanged.length && transcriptsSame && !c.sync.mediaName && tl.revision === c.timelineRevision && anchor === c.timelineStart) return { stale: false, changed: [], timelineRevision: tl.revision };
    const now = await this.resolveContext(pid, spec, { ...c.sync, ...(c.sync.mediaName ? {} : { timelineStart: anchor }) }, c.timeOffset, { light: true, strong });
    const changed = mediaChanged.length ? ['media'] : [];
    // análise/transcrição dessas mídias precisa ser refeita antes de ressincronizar (senão as palavras seriam as antigas)
    const { mediaIntelligenceService: mi } = require('../vision/media-intelligence-service');
    const needsAnalysis = Object.keys(now.mediaFingerprints || {}).filter(name => { try { return mi.freshness(pid, { name }, null).state === 'stale'; } catch { return false; } });
    if (!c.sync.mediaName && anchor !== c.timelineStart) changed.push('anchor');
    if (stable(now.words || []) !== stable(c.words || [])) changed.push('words');
    if (stable(now.markers || []) !== stable(c.markers || [])) changed.push('markers');
    if (c.audioLayout && now.audioLayout !== c.audioLayout) changed.push('audio');
    return { stale: changed.length > 0, changed, ...(mediaChanged.length ? { mediaChanged } : {}), ...(needsAnalysis.length ? { needsAnalysis, analysisNote: 'Reanalyze these media (media_intelligence analyze / editor Inteligência) before resync: transcript words are from the replaced content.' } : {}), ...(anchor !== null ? { syncedStart: c.timelineStart, currentStart: anchor } : {}), timelineRevision: tl.revision, ...(changed.length ? { action: 'creative_composition resync → render → review → refresh' } : {}) };
  }
  /** Reaplica o sync gravado ao estado atual da timeline (nova versão; exige novo render e revisão). */
  async resync(pid, id, opts = {}) {
    const spec = this.get(pid, id);
    if (!spec.context?.sync) fail('NO_SYNC', 'This composition was not created with sync');
    if (opts.expectedHash !== spec.sourceHash) fail('COMPOSITION_CONFLICT', 'expectedHash must be the current sourceHash', 409);
    const state = await this.syncState(pid, spec, { strong: true });
    if (!state.stale && !opts.force) return { unchanged: true, composition: spec, sync: state };
    if (state.needsAnalysis?.length && !opts.force) fail('ANALYSIS_STALE', `Media content changed (${state.needsAnalysis.join(', ')}): reanalyze it so the transcript matches before resync (force=true keeps the old words)`, 409);
    const sync = { ...spec.context.sync, ...(spec.context.sync.mediaName ? {} : { timelineStart: state.currentStart ?? spec.context.timelineStart }) };
    const r = await this.create(pid, { ...this.editable(spec), compositionId: id, html: this.source(pid, id), expectedHash: spec.sourceHash, sync, timeOffset: spec.context.timeOffset, client: opts.client });
    return { ...r, resynced: state.changed, sync: await this.syncState(pid, r.composition) };
  }
  /** Campos de entrada de create a partir de um spec salvo (sem render, revisão e metadados). */
  editable(spec) {
    const { sourceHash, renderedMediaName, renderedVideoPath, renderEvidenceId, review, createdAt, updatedAt, engine, version, projectId, id, context, syncAttach, ...rest } = spec;
    return rest;
  }
  /** RMS por quadro (0–255, curva perceptual ^0.6, normalizado pelo pico) de um ou mais trechos de áudio. */
  async envelope(sources, duration, fps) {
    // FFmpeg fora da thread principal (cada trecho é um processo, ~1 s no Windows), três de cada vez; a soma é na ordem
    const { runTool } = require('../lib/off-thread-spawn');
    const ff = getToolCapabilities().ffmpeg.path, SR = 8000, n = Math.ceil(duration * fps), out = new Float64Array(n);
    const decode = src => (!src.file || !fs.existsSync(src.file)) ? null
      : runTool(ff, ['-hide_banner', '-loglevel', 'error', '-ss', String(src.srcStart), '-t', String((src.end - src.start) * src.speed), '-i', src.file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-']);
    const decoded = [];
    for (let i = 0; i < sources.length; i += 3) decoded.push(...await Promise.all(sources.slice(i, i + 3).map(decode)));
    for (const [si, src] of sources.entries()) {
      const r = decoded[si];
      if (!r || r.status !== 0 || !r.stdout.length || r.stdout.length > 512 * 1024 * 1024) continue;
      const f = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + Math.floor(r.stdout.length / 4) * 4));
      for (let i = Math.floor(src.start * fps); i < Math.min(n, Math.ceil(src.end * fps)); i++) {
        const s0 = Math.floor((i / fps - src.start) * src.speed * SR), s1 = Math.min(f.length, Math.floor(((i + 1) / fps - src.start) * src.speed * SR));
        let e = 0, k = 0; for (let j = Math.max(0, s0); j < s1; j++) { e += f[j] * f[j]; k++; }
        if (k) out[i] = Math.max(out[i], Math.sqrt(e / k));
      }
    }
    let peak = 0; for (const v of out) peak = Math.max(peak, v);
    return Buffer.from(Array.from(out, v => (peak > 0 ? Math.round(255 * Math.pow(v / peak, 0.6)) : 0))).toString('base64');
  }
  /** Versões anteriores guardadas a cada atualização (fonte + spec completos). */
  history(pid, id) {
    const spec = this.get(pid, id), dir = path.join(compDir(pid, id), 'history');
    const rows = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).map(f => { const h = readJson(path.join(dir, f), null); return h && { sourceHash: h.spec.sourceHash, name: h.spec.name, updatedAt: h.spec.updatedAt, duration: h.spec.duration, review: h.spec.review ? { approved: h.spec.review.approved, at: h.spec.review.at } : null, bytes: Buffer.byteLength(h.html) }; }).filter(r => r && r.sourceHash !== spec.sourceHash) : [];
    rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { current: { sourceHash: spec.sourceHash, updatedAt: spec.updatedAt, review: spec.review }, versions: rows };
  }
  async revert(pid, id, opts = {}) {
    const spec = this.get(pid, id);
    if (opts.expectedHash !== spec.sourceHash) fail('COMPOSITION_CONFLICT', 'expectedHash must be the current sourceHash', 409);
    if (!/^[a-f0-9]{64}$/.test(opts.toHash || '')) fail('INVALID_VERSION', 'toHash must be a sourceHash from history');
    const h = readJson(path.join(compDir(pid, id), 'history', `${opts.toHash}.json`), null);
    if (!h) fail('VERSION_NOT_FOUND', 'Version not found in history', 404);
    const old = { ...this.editable(h.spec), ...(h.spec.context ? { context: h.spec.context } : {}) };
    return this.create(pid, { ...old, compositionId: id, html: h.html, expectedHash: spec.sourceHash, client: opts.client, rationale: `${old.rationale || ''} [revertido para ${opts.toHash.slice(0, 12)}]`.trim() });
  }
  /** Edições pontuais: parâmetros mesclados e trocas exatas no código, sem reenviar a composição inteira. */
  applyEdits(spec, html, input) {
    const merge = (base, patch) => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
      const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
      for (const [k, v] of Object.entries(patch)) { if (v === null) delete out[k]; else out[k] = merge(out[k], v); }
      return out;
    };
    const out = { parameters: input.parameters ?? spec.parameters, html: input.html ?? html };
    if (input.parametersPatch) out.parameters = merge(clone(out.parameters || {}), input.parametersPatch);
    if ((input.sourceEdits || []).length > 50) fail('INVALID_EDIT', 'At most 50 source edits per update');
    for (const e of input.sourceEdits || []) {
      if (typeof e?.find !== 'string' || !e.find || typeof e.replace !== 'string') fail('INVALID_EDIT', 'sourceEdits: [{ find, replace, all? }] with non-empty find');
      const count = out.html.split(e.find).length - 1;
      if (!count) fail('EDIT_NOT_FOUND', `sourceEdits: text not found: ${e.find.slice(0, 80)}`);
      if (count > 1 && !e.all) fail('EDIT_AMBIGUOUS', `sourceEdits: ${count} matches for "${e.find.slice(0, 80)}"; add context or all=true`);
      out.html = out.html.split(e.find).join(e.replace);
    }
    return out;
  }
  /** Folha de contato do render (final ou rascunho) para revisão multimodal de movimento. */
  /**
   * Iteração visual rápida: captura só os quadros pedidos (sem codificar vídeo) e monta uma folha rotulada.
   * times=[...] (até 12) | at+span+count (tira de movimento ao redor de um instante) | count (espalhados na duração).
   */
  async look(pid, id, opts = {}) {
    const spec = this.get(pid, id), step = 1 / spec.fps, last = Math.max(0, spec.duration - step);
    const n = Math.max(2, Math.min(12, Math.round(Number(opts.count) || 6)));
    let times = Array.isArray(opts.times) ? opts.times.map(Number).filter(Number.isFinite) : [];
    if (!times.length && Number.isFinite(Number(opts.at)) && opts.at !== null && opts.at !== undefined) { const span = Math.max(step * (n - 1), Number(opts.span) || .5); times = Array.from({ length: n }, (_, i) => Number(opts.at) - span / 2 + span * i / (n - 1)); }
    if (!times.length) times = Array.from({ length: n }, (_, i) => spec.duration * (i + .5) / n);
    times = [...new Set(times.map(t => Math.round(Math.max(0, Math.min(last, t)) * spec.fps) / spec.fps))].sort((a, b) => a - b).slice(0, 12);
    const width = Math.round(Math.max(320, Math.min(1920, Number(opts.width) || 960, spec.width)) / 2) * 2;
    const t0 = Date.now(), ahead = [...this.jobs.values()].filter(j => j.status === 'queued' || j.status === 'running').length;
    const r = await this.render(pid, id, { stillsOnly: true, times, width });
    const frames = (r.diagnostics?.frames || []).map(f => ({ time: f.time, file: f.file }));
    const { createCanvas, loadImage } = require('@napi-rs/canvas');
    // Folhas de até 6 quadros (horizontal) ou 8 (vertical): mais que isso numa imagem só deixa o texto de apoio ilegível.
    // O instante vai numa faixa embaixo de cada quadro, sem cobrir o canto da imagem.
    const vertical = spec.height > spec.width, per = vertical ? 8 : 6, band = 26, gap = 4, sheets = [];
    for (let s = 0; s < frames.length; s += per) {
      const part = frames.slice(s, s + per), cols = Math.min(part.length, vertical ? 4 : part.length <= 4 ? 2 : 3) || 1;
      const cw = Math.round(Math.min(vertical ? 480 : 960, 1920 / cols)), ch = Math.round(cw * spec.height / spec.width), rows = Math.ceil(part.length / cols);
      const sheet = createCanvas(cols * cw + (cols - 1) * gap, rows * (ch + band) + (rows - 1) * gap), x = sheet.getContext('2d');
      x.fillStyle = '#111'; x.fillRect(0, 0, sheet.width, sheet.height);
      for (let i = 0; i < part.length; i++) {
        const px = (i % cols) * (cw + gap), py = Math.floor(i / cols) * (ch + band + gap);
        x.drawImage(await loadImage(fs.readFileSync(part[i].file)), px, py, cw, ch);
        x.font = '600 17px sans-serif'; x.fillStyle = '#fff'; x.textBaseline = 'middle'; x.fillText(`${part[i].time.toFixed(2)} s`, px + 8, py + ch + band / 2);
      }
      const out = path.join(compDir(pid, id), 'cache', r.evidenceId, sheets.length ? `look-${sheets.length + 1}.jpg` : 'look.jpg');
      fs.writeFileSync(out, sheet.toBuffer('image/jpeg', 88)); sheets.push(out);
    }
    const file = sheets[0];
    return { ok: true, times: frames.map(f => f.time), frames, sheet: file, sheets, ...(ahead ? { waitedFor: `${ahead} render(s) desta sessão estavam na frente; o look esperou a vez` } : {}), width, cached: Boolean(r.cached), seconds: +((Date.now() - t0) / 1000).toFixed(2), timing: r.timing, deterministic: r.diagnostics?.deterministic, sourceHash: spec.sourceHash,
      ...layoutChecks(r.diagnostics),
      note: 'Quadros de inspeção, não evidência de aprovação: aprove só um render final. Use at+span para ver o movimento ao redor de um instante.' };
  }
  /**
   * Passada rápida: percorre a peça inteira em quadros pequenos (sem codificar vídeo) e devolve o que o render
   * final só diria minutos depois (tempo de leitura, contraste, texto cortado/miúdo/sobreposto) e o que nada media
   * (trecho sem novidade, quadro vazio, quadro mal ocupado). Não é evidência de aprovação.
   */
  async scan(pid, id) {
    const spec = this.get(pid, id), t0 = Date.now();
    const r = await this.render(pid, id, { stillsOnly: true, scan: true, width: Math.min(960, spec.width) });
    const sc = r.diagnostics?.scan || { summary: {}, checks: [] }, rd = r.readability;
    const layout = layoutChecks(r.diagnostics).checks || [];
    // número que corre (rótulo que acompanha um cursor, contador): vários valores seguidos com a mesma forma não são textos para ler
    const shapeOf = t => /\d/.test(t) ? t.replace(/\d+(?:[.,]\d+)*/g, '#') : null, shapes = new Map();
    for (const s of r.diagnostics?.textSpans || []) { const k = shapeOf(s.text); if (k) shapes.set(k, (shapes.get(k) || 0) + 1); }
    const running = i => i.counter || (shapes.get(shapeOf(i.text)) || 0) >= 4;
    const slow = rd?.tooFast ? [{ kind: 'text_too_fast', count: rd.tooFast, items: [...rd.items].filter(i => !i.ok && !i.cutByVideoEnd && !running(i)).sort((a, b) => a.visible / a.required - b.visible / b.required).slice(0, 8).map(i => ({ text: i.text.slice(0, 60), start: i.start, end: i.end, visible: i.visible, required: i.required })),
      fix: 'Esses textos somem antes de dar tempo de ler: cada um precisa de 0,5 s + 0,3 s por palavra parado na tela. Segure mais, ou corte palavras.' }].filter(c => c.items.length) : [];
    // capa: o primeiro quadro sem texto nenhum quando o título entra logo em seguida
    const spans = (r.diagnostics?.textSpans || []).filter(s => s.px >= Math.min(spec.width, spec.height) * 0.03), first = spans.length ? Math.min(...spans.map(s => s.start)) : null;
    const cover = first !== null && first > 0.05 && first <= 1.5 && !sc.checks.some(c => c.kind === 'first_frame_empty') ? [{ kind: 'first_frame_without_title', firstTextAt: first, fix: `O primeiro quadro é a capa do vídeo (miniatura, primeira impressão) e está sem texto: o primeiro texto só aparece em ${first} s. Comece com o título já legível e anime a partir dele (escala, posição, cor), em vez de trazê-lo do vazio.` }] : [];
    // fim parado × tempo de leitura: o fecho pode segurar o que o último texto pede para ser lido (a régua de leitura manda)
    const holdOk = c => { if (c.kind !== 'long_final_hold') return false; const { readTime, mergeSpans } = require('../speech/text-timing'), e = Math.max(...c.times.map(t => t[1])), last = mergeSpans(r.diagnostics?.textSpans || []).filter(i => i.end >= e - 0.25 && !running(i)); return last.length > 0 && e <= Math.max(...last.map(i => i.start + readTime(i.text))) + 0.4; };
    // vertical: resumo do quadro final (data, lugar, preço) menor que 60 px em 1080 de largura não se lê no celular
    const fin = [];
    if (spec.height > spec.width) {
      const floor = spec.width * 0.0556, small = (r.diagnostics?.textSpans || []).filter(s => s.end >= spec.duration - 0.3 && s.end - s.start >= 1 && s.px < floor && !running(s));
      if (small.length) fin.push({ kind: 'final_card_text_small', floor: Math.round(floor), texts: small.slice(0, 6).map(s => ({ text: s.text.slice(0, 60), px: s.px })),
        fix: `No quadro final de um vertical, ${small.length} texto(s) ficam abaixo de ${Math.round(floor)} px: é o que a pessoa leva (o quê, quando, onde) e no celular não se lê. Suba tudo para 64 px ou mais e fique em até três linhas além do título; o que não couber ganha um ato próprio antes, ou sai.` });
    }
    const checks = [...sc.checks.filter(c => !holdOk(c)), ...cover, ...slow, ...fin, ...layout];
    return { ok: true, sourceHash: spec.sourceHash, seconds: +((Date.now() - t0) / 1000).toFixed(2), cached: Boolean(r.cached), deterministic: r.diagnostics?.deterministic, measured: sc.summary, texts: rd ? { checked: rd.checked, tooFast: slow.length ? slow[0].items.length : 0 } : undefined,
      transitions: sc.transitions?.length ? { times: sc.transitions, hint: 'Meio das trocas de cena. Olhe com look times=[…]: é onde ficam texto da cena anterior por cima da nova, sobras nas bordas e quadro partido.' } : undefined,
      checks, verified: ['nada muda por mais de ~1 s', 'final parado demais', 'primeiro quadro vazio', 'primeiro quadro fraco (capa)', 'tela lisa no meio de uma troca', 'cena que abre vazia', 'desenho por cima de texto', 'primeiro quadro sem título', 'tela vazia no meio', 'quadro mal ocupado', 'lado do quadro nunca usado', 'tempo de leitura', 'texto cortado pelo quadro', 'contraste', 'texto saindo da caixa', 'texto sobre texto', 'texto miúdo', 'resumo miúdo no quadro final (vertical)', 'palavras coladas', 'texto parado dentro da máscara', 'revelação por máscara lenta', 'lista de linhas do mesmo tamanho', 'peça inteira numa cena só', 'mesmo instante igual depois de avançar (determinismo, a cada 0,2 s)'],
      note: checks.length ? 'Medidas da peça inteira, amostrada. Corrija e rode de novo; depois look nos instantes que mudaram.' : 'Nada apontado nos itens de verified. O que só o olho pega (ideia, desenho, hierarquia) continua com o look.' };
  }
  /** Peça muda que é o vídeo inteiro: MP4 (H.264, opaco) do render final, na pasta de exportações do projeto, sem passar pela timeline. */
  async deliver(pid, id, opts = {}) {
    const spec = this.get(pid, id), t0 = Date.now();
    const r = await this.render(pid, id, {});
    if (!r.videoPath || !fs.existsSync(r.videoPath)) fail('RENDER_REQUIRED', 'Final render not available for this composition', 409);
    const bg = /^#?[0-9a-f]{6}$/i.test(String(opts.background || '')) ? String(opts.background).replace('#', '') : '000000';
    const name = String(spec.name || id).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || id;
    const dir = projectDir(pid).exports; fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}-${String(spec.sourceHash).slice(0, 8)}.mp4`);
    if (!fs.existsSync(file)) {
      const tmp = file + '.part.mp4';
      const run = await require('../lib/off-thread-spawn').runTool(getToolCapabilities().ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x${bg}:s=${spec.width}x${spec.height}:r=${spec.fps}`, '-c:v', 'libvpx-vp9', '-i', r.videoPath,
        '-filter_complex', '[0:v][1:v]overlay=shortest=1:format=auto,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-movflags', '+faststart', '-an', tmp]);
      if (run.status !== 0 || !fs.existsSync(tmp)) { fs.rmSync(tmp, { force: true }); fail('DELIVER_FAILED', `Could not encode the delivery file: ${String(run.stderr || '').slice(-300)}`, 500); }
      fs.renameSync(tmp, file);
    }
    return { ok: true, file, bytes: fs.statSync(file).size, width: spec.width, height: spec.height, fps: spec.fps, duration: spec.duration, sourceHash: spec.sourceHash, evidenceId: r.evidenceId, seconds: +((Date.now() - t0) / 1000).toFixed(2),
      note: 'MP4 sem som, fundo opaco: é o arquivo para entregar quando a peça é o vídeo inteiro e o pedido é sem som. Com som ou junto de outras cenas: attach na timeline e export.' };
  }
  async sheet(pid, id, opts = {}) {
    const spec = this.get(pid, id);
    const evidenceId = opts.evidenceId || spec.renderEvidenceId;
    if (!/^[a-f0-9]{64}$/.test(evidenceId || '')) fail('RENDER_REQUIRED', 'Render the composition (final or draft) first and pass its evidenceId');
    const dir = path.join(compDir(pid, id), 'cache', evidenceId), res = readJson(path.join(dir, 'result.json'), null), video = path.join(dir, 'composition.webm');
    if (!res?.ok || !fs.existsSync(video)) fail('RENDER_REQUIRED', 'Rendered video not found for this evidence');
    const r0 = res.start || 0, r1 = res.end ?? spec.duration;
    const fps = Math.max(.5, Math.min(12, Number(opts.fps) || 3)), cols = Math.max(2, Math.min(8, Number(opts.cols) || 4));
    const a = Math.max(r0, Number(opts.start ?? r0)), b = Math.min(r1, Number(opts.end ?? r1));
    if (!(b > a)) fail('INVALID_RANGE', 'Empty sheet range');
    const count = Math.min(48, Math.max(1, Math.round((b - a) * fps))), rows = Math.ceil(count / cols), cellW = Math.max(160, Math.min(480, Math.floor(1920 / cols / 2) * 2));
    const out = path.join(dir, `sheet-${a.toFixed(2)}-${b.toFixed(2)}-${fps}-${cols}.jpg`);
    if (!fs.existsSync(out)) {
      const r = await require('../lib/off-thread-spawn').runTool(getToolCapabilities().ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', '-c:v', 'libvpx-vp9', '-ss', String(a - r0), '-t', String(b - a), '-i', video, '-vf', `fps=${(count / (b - a)).toFixed(4)},scale=${cellW}:-2,tile=${cols}x${rows}:padding=4:color=0x202020`, '-frames:v', '1', '-q:v', '3', out], { windowsHide: true });
      if (r.status !== 0 || !fs.existsSync(out)) fail('SHEET_FAILED', String(r.stderr || '').slice(-400));
    }
    return { evidenceId, draft: Boolean(res.draft), start: a, end: b, fps: +(count / (b - a)).toFixed(3), frames: count, cols, rows, file: out, order: 'left→right, top→bottom; cell i ≈ start + i/fps' };
  }
  syncIndex(pid, spec) {
    const file = path.join(projectDir(pid).compositions, 'compositions-index.json');
    const list = readJson(file, []).filter(c => c.id !== spec.id); list.unshift(spec); atomicWriteJsonSync(file, list);
  }
  /**
   * Tempo de leitura dos textos de um render, medido no tempo da TIMELINE: os intervalos do worker são
   * posicionados pelos clipes da composição e costurados com os renders ligados das composições vizinhas
   * (texto que continua no plano seguinte não conta como "sumiu no corte").
   */
  readability(pid, spec, result) {
    let own = result?.diagnostics?.textSpans; if (!Array.isArray(own)) return null;
    // render de um trecho: texto que encosta na borda do trecho continua fora dele; não dá para julgar o tempo dele aqui
    const a = Number(result.start), b = Number(result.end);
    if (a > 0.01) own = own.filter(s => s.start > a + 0.05);
    if (b < spec.duration - 0.01) own = own.filter(s => s.end < b - 0.05);
    try {
      const tl = timelineEngine.getTimeline(pid);
      const all = []; let win = null;
      const clipsOf = id => tl.clips.filter(x => x.compositionId === id);
      const place = (spans, c) => { const off = c.start - (c.inPoint || 0); for (const s of spans) { const a = Math.max(c.start, s.start + off), b = Math.min(c.start + c.duration, s.end + off); if (b > a + 1e-3) all.push({ ...s, start: a, end: b }); } };
      const mine = clipsOf(spec.id);
      if (mine.length) for (const c of mine) { place(own, c); win = win ? [Math.min(win[0], c.start), Math.max(win[1], c.start + c.duration)] : [c.start, c.start + c.duration]; }
      else { const off = spec.context?.timelineStart ?? 0; for (const s of own) all.push({ ...s, start: s.start + off, end: s.end + off }); win = [off, off + spec.duration]; }
      const near = new Set(tl.clips.filter(x => x.compositionId && x.compositionId !== spec.id && x.start <= win[1] + 0.05 && x.start + x.duration >= win[0] - 0.05).map(x => x.compositionId));
      for (const id of near) for (const c of clipsOf(id)) { const sp = this.boundSpans(pid, id, c.mediaName); if (sp) place(sp, c); }
      const words = require('../review/review-evidence').reviewEvidence.editedWords(tl) || [];
      return require('../speech/text-timing').analyze(all, { words, end: mine.length ? tl.duration : win[1], window: win }); // fora da timeline, o fim é o da própria peça
    } catch { return null; }
  }
  /** Intervalos de texto do render ligado à timeline (o que vai para o vídeo). */
  boundSpans(pid, id, mediaName = null) {
    // o render que o CLIPE usa (creative_<id>_<12 hex>.webm), não o mais recente da composição:
    // depois de um novo render, a timeline só muda com refresh/attach
    const m = mediaName && /_([0-9a-f]{12})\.webm$/.exec(mediaName);
    if (m) {
      const cache = path.join(compDir(pid, id), 'cache');
      let dir = null; try { dir = fs.readdirSync(cache).find(d => d.startsWith(m[1])); } catch {}
      return dir ? readJson(path.join(cache, dir, 'result.json'), null)?.diagnostics?.textSpans || null : null;
    }
    let s; try { s = this.get(pid, id); } catch { return null; }
    if (!s.renderEvidenceId) return null;
    return readJson(path.join(compDir(pid, id), 'cache', s.renderEvidenceId, 'result.json'), null)?.diagnostics?.textSpans || null;
  }
  /** Leitura do render ligado à timeline de uma composição. */
  renderReadability(pid, id) {
    const spec = this.get(pid, id); const spans = this.boundSpans(pid, id);
    return spans ? this.readability(pid, spec, { diagnostics: { textSpans: spans } }) : null;
  }
  /** Leitura de TODAS as composições da timeline numa passada (QA do vídeo inteiro). */
  timelineReadability(pid) {
    const tl = timelineEngine.getTimeline(pid);
    const all = [];
    for (const id of new Set(tl.clips.filter(x => x.compositionId).map(x => x.compositionId))) {
      for (const c of tl.clips.filter(x => x.compositionId === id)) { const sp = this.boundSpans(pid, id, c.mediaName); if (!sp) continue; const off = c.start - (c.inPoint || 0); for (const s of sp) { const a = Math.max(c.start, s.start + off), b = Math.min(c.start + c.duration, s.end + off); if (b > a + 1e-3) all.push({ ...s, start: a, end: b }); } }
    }
    if (!all.length) return null;
    const words = require('../review/review-evidence').reviewEvidence.editedWords(tl) || [];
    return require('../speech/text-timing').analyze(all, { words, end: tl.duration });
  }
  bindRender(pid, id, spec, key, result, outputFile) {
    const current = this.get(pid, id);
    if (current.sourceHash !== spec.sourceHash) fail('COMPOSITION_CONFLICT', 'Source changed while rendering', 409);
    const name = `creative_${id}_${key.slice(0, 12)}.webm`, destination = path.join(projectDir(pid).raw, name);
    if (!fs.existsSync(destination) || fileHashSync(destination) !== result.outputHash) fs.copyFileSync(outputFile, destination);
    Object.assign(current, { renderedMediaName: name, renderedVideoPath: destination, renderEvidenceId: key, renderSeconds: result.renderSeconds });
    atomicWriteJsonSync(path.join(compDir(pid, id), 'spec.json'), current); this.syncIndex(pid, current);
    // beats do render aprovado medidos já, fora da thread: o desenho de som e as checagens (síncronos) leem o cache
    require('./composition-events').prefetch(pid, id).catch(() => null);
    return name;
  }
  async render(pid, id, opts = {}) {
    if (!this.capabilities().available) fail('ISOLATION_UNAVAILABLE', 'Execution blocked: Windows supervisor and sandboxed Chromium are required', 503);
    const spec = this.get(pid, id), paths = projectDir(pid);
    const choice = opts.backend || 'software';
    if (!['software', 'hardware', 'auto'].includes(choice)) fail('INVALID_BACKEND', 'Expected software, hardware or auto');
    // Conservative admission estimate for the canvas, compositor and texture staging.
    // This is not a hard VRAM quota enforced by the OS for Chromium or arbitrary HTML.
    const admitted = hardwareEnabled() && spec.width * spec.height * 4 * 10 <= gpuBudgetMiB() * 1024 ** 2;
    if (choice === 'hardware' && !admitted) fail('GPU_UNAVAILABLE', 'Creative GPU must be enabled locally and the render must fit the configured allocation estimate.', 503);
    const backend = choice !== 'software' && admitted ? 'hardware' : 'software';
    // render completo (o que vai para a timeline/MP4) na largura da composição; amostras rápidas em até 1280
    const draft = opts.quality === 'draft' || opts.draft === true;
    const width = draft ? Math.round(spec.width / 4) * 2 : Math.round(number(opts.width ?? Math.min(opts.stillsOnly ? 1280 : 1920, spec.width), 64, 1920, 'render width') / 2) * 2;
    const start = number(opts.start ?? 0, 0, spec.duration - .001, 'start'), end = number(opts.end ?? spec.duration, start + .001, spec.duration, 'end');
    const assets = []; let assetBytes = 0;
    for (const a of spec.assets) {
      const real = fs.realpathSync(mediaService.resolveMediaFile(pid, a.mediaName)), st = fs.statSync(real);
      assetBytes += st.size;
      if (!st.isFile() || st.size > 512 * 1024 * 1024 || assetBytes > 1024 * 1024 * 1024) fail('ASSET_LIMIT', 'Asset limit: 512 MiB per file, 1 GiB total');
      const mime = /\.png$/i.test(real) ? 'image/png' : /\.jpe?g$/i.test(real) ? 'image/jpeg' : /\.webp$/i.test(real) ? 'image/webp' : /\.webm$/i.test(real) ? 'video/webm' : /\.mp4$/i.test(real) ? 'video/mp4' : null;
      if (!mime) fail('ASSET_TYPE', 'Composition assets: PNG/JPEG/WebP/MP4/WebM only');
      assets.push({ id: a.id, path: real, mime, hash: await computeFileSha256(real) });
    }
    const html = this.source(pid, id);
    if (compositionHash(spec, html) !== spec.sourceHash) fail('SOURCE_CHANGED', 'Composition source changed outside the editor. Save a new version and review it before rendering.', 409);
    // look: instantes escolhidos (só com stillsOnly); entram na chave de cache
    const lookTimes = opts.stillsOnly && Array.isArray(opts.times) && opts.times.length ? opts.times.map(Number).filter(Number.isFinite).slice(0, 16) : null;
    // Desenho no modo software: 'cpu' = rasterizador do próprio Chromium, direto; 'gl' = GPU emulada (SwiftShader),
    // só para o que precisa de WebGL. A emulada custa ~10× por captura numa peça de DOM/SVG (medido em 11/12/2026).
    const raster = backend !== 'software' ? undefined : ['cpu', 'gl'].includes(opts.raster) ? opts.raster : needsGl(spec, html) ? 'gl' : 'cpu';
    // passada rápida (scan): a peça inteira amostrada, só medidas
    const scan = opts.stillsOnly && opts.scan ? { fps: Math.max(2, Math.min(10, Math.floor(900 / Math.max(1, spec.duration)))) } : null;
    const runtime = renderKeyRuntime(this);
    const renderer = { backend, choice, browserBuild: runtime.browserBuild, mediaFrames: opts.mediaFrames === true, ...(raster ? { raster } : {}) };
    const keyOf = (a, b, stills) => renderEvidenceKey({
      hash: spec.sourceHash, html, assets: assets.map(x => x.hash), width, start: a, end: b,
      stillsOnly: Boolean(stills), ...(stills && lookTimes ? { times: lookTimes } : {}), ...(draft ? { draft: true } : {}), ...(stills && scan ? { scan } : {})
    }, runtime, renderer);
    const key = keyOf(start, end, opts.stillsOnly);
    // Vídeo em camadas (cenas): cada camada é desenhada no próprio tempo local, então um bloco só depende das
    // camadas que aparecem nele. A chave do bloco usa só essas camadas, com o início relativo ao bloco: mexer
    // numa cena, ou esticar uma cena anterior, não refaz o render das outras.
    const sceneLayers = spec.mode === 'modular' ? modularLayersOf(html) : null;
    const r6 = v => Math.round(v * 1e6) / 1e6;
    const activeLayers = (a, b) => {
      const on = new Set(sceneLayers.filter(l => l.start < b - 1e-6 && l.start + l.duration > a + 1e-6).map(l => l.id));
      for (let grew = true; grew;) { grew = false; for (const l of sceneLayers) if (on.has(l.id) && l.parent && !on.has(l.parent)) { on.add(l.parent); grew = true; } }
      return sceneLayers.filter(l => on.has(l.id));
    };
    const chunkKeyOf = (a, b) => !sceneLayers ? keyOf(a, b, false) : renderEvidenceKey({
      scenes: sha(stable(activeLayers(a, b).map(l => ({ ...l, start: r6(l.start - a) })))), span: r6(b - a),
      frame: { width: spec.width, height: spec.height, seed: spec.seed }, assets: assets.map(x => x.hash), width, ...(draft ? { draft: true } : {})
    }, runtime, renderer);
    const renderSpec = draft ? { ...spec, fps: spec.fps / 2, fpsRate: spec.fpsRate ? { num: spec.fpsRate.num, den: spec.fpsRate.den * 2 } : undefined } : spec;
    const dir = path.join(compDir(pid, id), 'cache', key); fs.mkdirSync(dir, { recursive: true });
    const resultFile = path.join(dir, 'result.json'), outputFile = path.join(dir, 'composition.webm');
    const cached = readJson(resultFile, null);
    if (cached?.ok && cached.diagnostics?.frames?.every(f => fs.existsSync(f.file) && sha(fs.readFileSync(f.file)) === f.hash) && (opts.stillsOnly || fs.existsSync(outputFile) && await computeFileSha256(outputFile) === cached.outputHash)) {
      const renderedMediaName = !opts.stillsOnly && !draft && start === 0 && end === spec.duration ? this.bindRender(pid, id, spec, key, cached, outputFile) : null;
      return { ...cached, readability: this.readability(pid, spec, cached) || undefined, cached: true, evidenceId: key, sourceHash: spec.sourceHash, start, end, width, videoPath: opts.stillsOnly ? null : outputFile, renderedMediaName };
    }
    if (this.running.has(key)) { opts.onJob?.(this.running.get(key).job); return this.running.get(key).promise; }
    if (this.running.size >= 4) fail('RENDER_QUEUE_FULL', 'Maximum four queued composition jobs; wait or cancel one', 409);
    const jobId = uid('creative-job'), controller = new AbortController();
    const job = { id: jobId, pid: process.pid, projectId: pid, compositionId: id, status: 'queued', sourceHash: spec.sourceHash, evidenceId: key, createdAt: new Date().toISOString() };
    const leaseFile = path.join(compDir(pid, id), 'render-lease.json');
    if (fs.existsSync(leaseFile)) { const lease = readJson(leaseFile, {}); let alive = false; try { process.kill(lease.pid, 0); alive = true; } catch {} if (alive) fail('COMPOSITION_BUSY', `Composition is rendering in another process (${lease.jobId})`, 409); fs.rmSync(leaseFile, { force: true }); }
    try { const fd = fs.openSync(leaseFile, 'wx'); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, jobId })); fs.closeSync(fd); } catch (e) { if (e.code === 'EEXIST') fail('COMPOSITION_BUSY', 'Composition rendering lease is already held', 409); throw e; }
    this.jobs.set(jobId, job);
    this.persistJob(job);
    const requestFile = path.join(dir, 'request.json');
    // mediaFrames: vídeos das composições decodificados sequencialmente (FFmpeg) em vez de seek por quadro; a
    // equivalência com o seek é conferida em cada bloco e, se falhar, o bloco volta ao seek. Experimental: só com mediaFrames=true (padrão desligado; instável sob o Job de memória, ganho medido insuficiente).
    const tools = getToolCapabilities();
    const baseRequest = { spec: renderSpec, html, assets, browserPath: browserPath(), ffmpegPath: tools.ffmpeg.path, ffprobePath: tools.ffprobe?.path || null, mediaIndexDir: path.join(require('../lib/desktop-settings').getDesktopDirectories().cacheDir, 'media-index'), mediaFrames: opts.mediaFrames === true, width, draft, backend, raster };
    // um worker isolado (Job do Windows) por intervalo; o resultado só vale se o processo terminar ok
    const runWorker = (reqFile, resFile) => new Promise((resolve, reject) => {
      if (controller.signal.aborted) { reject(Object.assign(new Error('Composition job cancelled'), { code: 'CANCELLED' })); return; }
      const child = spawn(supervisorPath(), [process.execPath, path.join(__dirname, 'creative-render-worker.js'), reqFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = ''; child.stderr.on('data', b => { stderr = (stderr + b).slice(-3000); });
      let stopped = false;
      const stop = () => { stopped = true; killProcessTree(child); };
      const timeout = setTimeout(stop, 610000);
      controller.signal.addEventListener('abort', stop, { once: true });
      child.on('error', e => { clearTimeout(timeout); controller.signal.removeEventListener('abort', stop); reject(e); });
      child.on('close', code => {
        clearTimeout(timeout); controller.signal.removeEventListener('abort', stop);
        try {
          const result = readJson(resFile, null);
          if (stopped) fail('CANCELLED', 'Composition cancelled or deadline exceeded');
          if (code === 0 && result?.ok) resolve(result);
          else reject(Object.assign(new Error(result?.error || stderr || `Sandbox exited ${code}`), { code: 'COMPOSITION_RENDER_FAILED', diagnostics: result?.diagnostics, timing: result?.timing }));
        } catch (e) { reject(e); }
      });
    });
    const frameCount = Math.ceil((end - start) * renderSpec.fps - 1e-7);
    // Blocos custam ~2–3 s cada (sandbox novo + verificação de determinismo): só compensam com faixas paralelas
    // ou em renders longos, onde isolam memória e permitem retomar. chunked=true força; false desliga.
    // faixas paralelas limitadas também pela memória livre agora (cada sandbox pode usar até 1,5 GiB):
    // mais workers que memória disponível só gera paginação e Chromium travado.
    const memLanes = Math.max(1, Math.floor(os.freemem() / (1.6 * 1024 ** 3)));
    // Política medida (A Linha, 1080p, ~620 ms/quadro, 12 threads): 1 faixa 158 s; 2 faixas 109–111 s (3,1 GB);
    // 4 faixas com blocos de 2 s 107 s (5,8 GB). Em cena pesada a CPU já satura com 2 faixas: mais faixas só gastam memória.
    // Por isso, sem `parallel` explícito, cena pesada (≥ 250 ms/quadro no último render desta composição) usa no máximo 2.
    const statsFile = path.join(compDir(pid, id), 'render-stats.json'), stats = readJson(statsFile, {});
    const lastMs = stats[draft ? 'draft' : 'final']?.msPerFrame || 0;
    const heavyCap = !Number(opts.parallel) && lastMs >= 250 ? 2 : 4;
    const wanted = Math.max(1, Math.min(heavyCap, Number(opts.parallel) || defaultParallel()));
    const lanes = Math.min(wanted, memLanes);
    // Tamanho de bloco: cada bloco tem custo fixo (~1–3 s: sandbox novo + verificação de determinismo). Blocos de
    // 2 s mediram pior que 4 s com 2 faixas (119 s vs 111 s). Mínimo 4 s; até 8 s para ~2 blocos por faixa. chunkSeconds força.
    const chunkSeconds = Number(opts.chunkSeconds) > 0 ? Math.max(1, Math.min(30, Number(opts.chunkSeconds))) : Math.max(CHUNK_SECONDS, Math.min(8, Math.round((end - start) / (lanes * 2) * 2) / 2));
    const chunkFrames = Math.max(1, Math.round(chunkSeconds * renderSpec.fps));
    // fronteiras das cenas dentro do trecho, em quadros (cenas com menos de 0,5 s de sobra não abrem bloco próprio)
    const sceneCuts = [];
    if (sceneLayers) { const minGap = Math.round(renderSpec.fps / 2); for (const x of [...new Set(sceneLayers.flatMap(l => [l.start, l.start + l.duration]))].sort((p, q) => p - q)) { const f = Math.round((x - start) * renderSpec.fps); if (f >= minGap && f <= frameCount - minGap && f - (sceneCuts.at(-1) ?? 0) >= minGap) sceneCuts.push(f); } }
    const chunked = backend === 'software' && !opts.stillsOnly && opts.chunked !== false && (sceneCuts.length > 0 || frameCount > chunkFrames * 1.25 && (opts.chunked === true || lanes > 1 || (end - start) > 20));
    if (!chunked) atomicWriteJsonSync(requestFile, { ...baseRequest, start, end, outputFile, resultFile, framesDir: dir, stillsOnly: Boolean(opts.stillsOnly), times: lookTimes, ...(scan ? { scan } : {}) });
    const outH = Math.round(spec.height * width / spec.width / 2) * 2;
    const live = { t0: Date.now(), renderStart: null, phase: 'queued', quality: draft ? 'draft' : 'final', width, height: outH, fps: renderSpec.fps, chunked, parallel: 1, chunks: chunked ? [] : [{ i: 0, a: start, b: end, frames: opts.stillsOnly ? 0 : frameCount, file: path.join(dir, 'progress.json'), state: 'pending' }] };
    this.live.set(jobId, live);
    Object.assign(job, { quality: live.quality, width, height: outH, fps: renderSpec.fps, frames: frameCount, start, end, chunked, chunkSeconds: chunked ? chunkSeconds : null, parallelWanted: wanted, ...(heavyCap < 4 ? { parallelLimitedByCost: lastMs } : {}), ...(memLanes < wanted ? { parallelLimitedByMemory: memLanes } : {}) });
    const runChunks = async () => {
      const wall0 = Date.now(), ranges = [];
      const edges = [0, ...sceneCuts, frameCount], at = f => f >= frameCount ? end : start + f / renderSpec.fps;
      for (let s = 0; s < edges.length - 1; s++) for (let f = edges[s]; f < edges[s + 1]; f += chunkFrames) ranges.push([at(f), at(Math.min(f + chunkFrames, edges[s + 1]))]);
      const chunks = ranges.map(([a, b], i) => { const k = chunkKeyOf(a, b), d = path.join(compDir(pid, id), 'cache', k); return { i, a, b, key: k, dir: d, resultFile: path.join(d, 'result.json'), outputFile: path.join(d, 'composition.webm') }; });
      job.progress = { chunks: chunks.length, done: 0, cached: 0, parallel: 0 };
      live.chunks = chunks.map(c => ({ i: c.i, a: c.a, b: c.b, frames: Math.round((c.b - c.a) * renderSpec.fps), file: path.join(c.dir, 'progress.json'), state: 'pending' }));
      const isDone = c => { const r = readJson(c.resultFile, null); return r?.ok && r.diagnostics?.deterministic && r.outputHash && fs.existsSync(c.outputFile) && fileHashSync(c.outputFile) === r.outputHash ? r : null; };
      // bloco de cena reaproveitado em outra posição do vídeo (a cena andou no tempo): os instantes medidos nele
      // (amostras, textos, avisos de quadro) andam junto
      const retimed = (r, a) => {
        const d = r && sceneLayers ? a - (r.diagnostics.frames?.[0]?.time ?? a) : 0;
        if (!r || Math.abs(d) < 1e-6) return r;
        const dg = r.diagnostics, t = v => +(v + d).toFixed(3);
        return { ...r, diagnostics: { ...dg, frames: dg.frames.map(x => ({ ...x, time: t(x.time) })), rasterNoise: dg.rasterNoise?.map(x => ({ ...x, time: t(x.time) })), layout: dg.layout?.map(x => ({ ...x, times: x.times?.map(t) })), textSpans: dg.textSpans?.map(x => ({ ...x, start: t(x.start), end: t(x.end) })) } };
      };
      const results = new Array(chunks.length), reused = new Set();
      for (const c of chunks) { const r = retimed(isDone(c), c.a); if (r) { results[c.i] = r; reused.add(c.i); job.progress.done++; job.progress.cached++; live.chunks[c.i].state = 'cached'; } }
      const todo = chunks.filter(c => !results[c.i]);
      const parallel = Math.max(1, Math.min(lanes, todo.length || 1));
      job.progress.parallel = parallel; live.parallel = parallel; this.persistJob(job);
      let next = 0, firstError = null;
      const lane = async () => {
        while (!firstError && next < todo.length) {
          const c = todo[next++]; fs.mkdirSync(c.dir, { recursive: true });
          const rf = path.join(c.dir, 'request.json');
          atomicWriteJsonSync(rf, { ...baseRequest, start: c.a, end: c.b, outputFile: c.outputFile, resultFile: c.resultFile, framesDir: c.dir, stillsOnly: false, ...(sceneLayers ? { layerIds: activeLayers(c.a, c.b).map(l => l.id) } : {}) });
          const lc = live.chunks[c.i]; fs.rmSync(lc.file, { force: true }); lc.state = 'running'; lc.startedAt = Date.now();
          try { results[c.i] = await runWorker(rf, c.resultFile); lc.state = 'done'; job.progress.done++; this.persistJob(job); }
          catch (e) { lc.state = 'failed'; lc.error = e.message.slice(0, 400); firstError ||= Object.assign(e, { message: `Chunk ${c.i + 1}/${chunks.length} [${c.a.toFixed(2)}–${c.b.toFixed(2)} s]: ${e.message}. Rendering again resumes from the cached chunks.`, chunk: { index: c.i, start: c.a, end: c.b } }); }
          finally { fs.rmSync(rf, { force: true }); }
        }
      };
      await Promise.all(Array.from({ length: parallel }, lane));
      if (firstError) throw firstError;
      live.phase = 'concat';
      // concatena sem recodificar (VP9 sem perdas + alpha preservados) e confere o total de quadros
      const list = path.join(dir, 'chunks.txt');
      fs.writeFileSync(list, chunks.map(c => `file '${c.outputFile.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
      const cr = await require('../lib/off-thread-spawn').runTool(getToolCapabilities().ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', outputFile]);
      if (cr.status !== 0 || !fs.existsSync(outputFile)) fail('COMPOSITION_RENDER_FAILED', `Chunk concat failed: ${String(cr.stderr || '').slice(-400)}`);
      const sum = k => results.reduce((acc, x) => acc + (x.timing?.[k] || 0), 0);
      const frames = results.flatMap(x => x.diagnostics.frames);
      const merged = { ok: true, chunked: true,
        diagnostics: { errors: [], deniedRequests: [], backend: results[0].diagnostics.backend, frames: [frames[0], frames[Math.floor(frames.length / 2)], frames[frames.length - 1]].filter(Boolean), deterministic: results.every(x => x.diagnostics.deterministic), rasterNoise: results.flatMap(x => x.diagnostics.rasterNoise || []), layout: mergeLayout(results.flatMap(x => x.diagnostics.layout || [])), checkedSamples: frames.length, textSpans: results.some(x => x.diagnostics.textSpans) ? require('../speech/text-timing').mergeSpans(results.flatMap(x => x.diagnostics.textSpans || []), 2.5 / renderSpec.fps) : undefined },
        contract: results[0].contract, frameCount: results.reduce((acc, x) => acc + (x.frameCount || 0), 0), bytes: fs.statSync(outputFile).size, outputHash: fileHashSync(outputFile),
        chunks: chunks.map((c, i) => ({ index: i, start: +c.a.toFixed(3), end: +c.b.toFixed(3), evidenceId: c.key, cached: reused.has(i), seconds: results[i].timing ? Math.round(results[i].timing.totalMs / 100) / 10 : null })),
        timing: { parallel, chunks: chunks.length, rendered: todo.length, launchMs: sum('launchMs'), loadMs: sum('loadMs'), seekMs: sum('seekMs'), captureMs: sum('captureMs'), resizeMs: sum('resizeMs'), encodeWaitMs: sum('encodeWaitMs'), frames: sum('frames'), workerMs: sum('totalMs'), wallMs: 0 } };
      merged.timing.msPerFrame = merged.timing.frames ? Math.round((merged.timing.seekMs + merged.timing.captureMs + merged.timing.resizeMs + merged.timing.encodeWaitMs) / merged.timing.frames) : null;
      merged.timing.wallMs = Date.now() - wall0; // tempo real com blocos em paralelo (workerMs soma o tempo de cada bloco)
      if (merged.frameCount !== frameCount) fail('COMPOSITION_RENDER_FAILED', `Chunk frame count ${merged.frameCount} differs from expected ${frameCount}`);
      atomicWriteJsonSync(resultFile, merged);
    };
    const run = async () => {
      const t0 = Date.now();
      let release, fallback = choice === 'auto' && !admitted ? 'GPU desativada localmente ou acima da estimativa de alocação.' : null;
      try {
        if (controller.signal.aborted) fail('CANCELLED', 'Composition job cancelled');
        job.status = 'running'; this.persistJob(job);
        live.phase = 'render'; live.renderStart = Date.now();
        if (chunked) await runChunks();
        else {
          const lc = live.chunks[0];
          fs.rmSync(lc.file, { force: true });
          lc.state = 'running'; lc.startedAt = Date.now();
          try {
            try {
              if (backend === 'hardware') release = require('../gpu-lease').acquire('creative-render');
              await runWorker(requestFile, resultFile);
            } catch (e) {
              if (backend !== 'hardware' || choice !== 'auto' || controller.signal.aborted || e.code === 'CANCELLED' ||
                !/GPU_BUSY|Hardware WebGL2 unavailable|WebGL2 unavailable|context lost|GPU process|Target closed|Browser disconnected|Failed to launch/i.test(`${e.code} ${e.message}`)) throw e;
              fallback = e.message;
              release?.(); release = null;
              const request = readJson(requestFile, null);
              fs.rmSync(resultFile, { force: true });
              atomicWriteJsonSync(requestFile, { ...request, backend: 'software' });
              await runWorker(requestFile, resultFile);
            }
            lc.state = 'done';
          } catch (e) {
            lc.state = 'failed'; lc.error = e.message.slice(0, 400); throw e;
          }
        }
        live.phase = 'finalize';
        const result = { ...readJson(resultFile, {}), evidenceId: key, sourceHash: spec.sourceHash, jobId, start, end, width, draft, renderer, fps: renderSpec.fps, videoPath: opts.stillsOnly ? null : outputFile, renderSeconds: (Date.now() - t0) / 1000 };
        if (fallback) result.diagnostics.backend = { ...result.diagnostics.backend, fallback };
        job.backend = result.diagnostics.backend;
        if (job.backend?.mode) this.graphics[job.backend.mode] = { ...job.backend, observedAt: new Date().toISOString() };
        result.readability = this.readability(pid, spec, result) || undefined;
        atomicWriteJsonSync(resultFile, result);
        const currentSpec = this.get(pid, id);
        if (currentSpec.sourceHash === spec.sourceHash && !opts.stillsOnly && !draft && start === 0 && end === spec.duration) {
          result.renderedMediaName = this.bindRender(pid, id, spec, key, result, outputFile);
        }
        if (!opts.stillsOnly && result.timing?.msPerFrame) { try { atomicWriteJsonSync(statsFile, { ...readJson(statsFile, {}), [draft ? 'draft' : 'final']: { msPerFrame: result.timing.msPerFrame, at: new Date().toISOString() } }); } catch {} }
        job.status = 'completed'; return result;
      } catch (e) { job.status = controller.signal.aborted ? 'cancelled' : 'failed'; job.error = e.message; job.failedChunk = e.chunk || null; job.cachedChunks = live.chunks.filter(c => c.state === 'done' || c.state === 'cached').length; throw e; }
      finally { release?.(); this.running.delete(key); setTimeout(() => this.live.delete(jobId), 60000).unref?.(); job.completedAt = new Date().toISOString(); this.persistJob(job); fs.rmSync(requestFile, { force: true }); fs.rmSync(leaseFile, { force: true }); }
    };
    const promise = this.queue.then(run); this.queue = promise.catch(() => {});
    this.running.set(key, { promise, controller, job });
    opts.onJob?.(job); // wait=false: quem chamou recebe o job assim que ele existe (sem corrida com as etapas assíncronas)
    return promise;
  }
  /** Beats sonoros da composição (tempo local): grava os declarados e devolve também os medidos no render aprovado. */
  events(pid, id, opts = {}) {
    const ce = require('./composition-events');
    const spec = this.get(pid, id);
    if (opts.events !== undefined) {
      if (opts.expectedHash && opts.expectedHash !== spec.sourceHash) fail('COMPOSITION_CONFLICT', 'Source changed; reload before updating', 409);
      const ev = ce.normalizeDeclared(opts.events, spec.duration);
      if (ev.length) spec.soundEvents = ev; else delete spec.soundEvents;
      atomicWriteJsonSync(path.join(compDir(pid, id), 'spec.json'), spec); this.syncIndex(pid, spec);
      storage.recordAudit({ tool: 'creative_composition', projectId: pid, summary: `Beats sonoros: ${spec.name} (${ev.length})`, client: opts.client || 'mcp-client' });
    }
    const r = ce.compositionEvents(pid, id);
    return { ok: true, compositionId: id, duration: spec.duration, source: r.source, declared: r.declared, measured: r.measured, note: r.source === 'none' ? 'Sem beats: declare events ou aprove um render final (os beats são medidos no arquivo aprovado).' : r.source === 'measured' ? 'Beats medidos no render aprovado. Declare events para impor a intenção (o sound_design usa os declarados primeiro).' : 'sound_design usa estes beats ao posicionar SFX, risers e drop-outs.' };
  }
  cancel(jobId) { const running = [...this.running.values()].find(r => r.job.id === jobId); if (!running) return { cancelled: false }; running.controller.abort(); return { cancelled: true, jobId }; }
  review(pid, id, opts) {
    const spec = this.get(pid, id);
    if (compositionHash(spec, this.source(pid, id)) !== spec.sourceHash) fail('SOURCE_CHANGED', 'Composition source changed since visual review', 409);
    if (opts.sourceHash !== spec.sourceHash) fail('COMPOSITION_CONFLICT', 'Review refers to a stale source', 409);
    if (!/^[a-f0-9]{64}$/.test(opts.evidenceId || '')) fail('INVALID_EVIDENCE', 'Expected render evidence ID');
    const evidence = readJson(path.join(compDir(pid, id), 'cache', opts.evidenceId, 'result.json'), null);
    if (!evidence?.ok || evidence.sourceHash !== spec.sourceHash || !evidence.diagnostics?.deterministic) fail('INVALID_EVIDENCE', 'Review must reference current successful deterministic render evidence');
    if (!String(opts.notes || '').trim() || !opts.reviewer) fail('REVIEW_REQUIRED', 'State who inspected the frames and what was observed');
    let renderedMediaName = null;
    if (opts.approved === true) {
      const output = path.join(compDir(pid, id), 'cache', opts.evidenceId, 'composition.webm');
      if (evidence.draft) fail('FULL_RENDER_REQUIRED', 'Draft renders are for inspection only; render at final quality before approving');
      if (evidence.start !== 0 || evidence.end !== spec.duration || !evidence.outputHash || !fs.existsSync(output) || fileHashSync(output) !== evidence.outputHash) fail('FULL_RENDER_REQUIRED', 'Approve the complete rendered asset, not only stills or a partial interval');
      renderedMediaName = this.bindRender(pid, id, spec, opts.evidenceId, evidence, output);
      Object.assign(spec, this.get(pid, id));
    }
    spec.review = { approved: opts.approved === true, reviewer: String(opts.reviewer).slice(0, 120), notes: String(opts.notes).slice(0, 3000), sourceHash: spec.sourceHash, evidenceId: opts.evidenceId, renderedMediaName, outputHash: evidence.outputHash || null, at: new Date().toISOString(),
      // conteúdo dos assets aprovados: trocar a imagem/vídeo por outro com o mesmo nome invalida a aprovação
      assetFingerprints: Object.fromEntries((spec.assets || []).filter(a => a.mediaName).map(a => { try { return [a.mediaName, mediaService.fingerprintOf(pid, a.mediaName, { strong: true })]; } catch { return [a.mediaName, null]; } })) };
    atomicWriteJsonSync(path.join(compDir(pid, id), 'spec.json'), spec); this.syncIndex(pid, spec);
    return { ok: true, review: spec.review };
  }
  ready(pid, id) {
    const spec = this.get(pid, id);
    if (compositionHash(spec, this.source(pid, id)) !== spec.sourceHash) fail('SOURCE_CHANGED', 'Composition source changed since visual review', 409);
    if (!spec.renderedMediaName || !fs.existsSync(path.join(projectDir(pid).raw, spec.renderedMediaName))) fail('RENDER_REQUIRED', 'Render the complete composition before inserting');
    if (!spec.review?.approved || spec.review.sourceHash !== spec.sourceHash) fail('REVIEW_REQUIRED', 'Inspect and approve the current source before inserting');
    const changedAssets = Object.entries(spec.review.assetFingerprints || {}).filter(([n, fp]) => { try { return mediaService.fingerprintOf(pid, n, { strong: true }) !== fp; } catch { return true; } }).map(([n]) => n);
    if (changedAssets.length) fail('ASSET_CHANGED', `Asset content changed since approval (${changedAssets.join(', ')}): render and review again`, 409);
    if (spec.review.evidenceId !== spec.renderEvidenceId || spec.review.renderedMediaName !== spec.renderedMediaName || !spec.review.outputHash || fileHashSync(path.join(projectDir(pid).raw, spec.renderedMediaName)) !== spec.review.outputHash) fail('REVIEW_REQUIRED', 'Approval must match the exact rendered file and its evidence; inspect and review this render variant');
    return spec;
  }
  refresh(pid, id, opts = {}) {
    const spec = this.ready(pid, id), tl = timelineEngine.getTimeline(pid);
    if (!opts.expectedRevision) fail('REVISION_REQUIRED', 'expectedRevision is required to refresh attached clips');
    const clips = tl.clips.filter(c => c.compositionId === id && (!opts.clipIds || opts.clipIds.includes(c.id)));
    if (!clips.length) fail('NO_ATTACHMENTS', 'This composition has no matching timeline clips');
    return timelineEngine.applyOperations(pid, clips.map(c => ({ type: 'refreshComposition', clipId: c.id, compositionId: id, sourceHash: spec.sourceHash })), { expectedRevision: opts.expectedRevision, client: opts.client || 'mcp-client', tool: 'creative_composition', summary: `Atualizar ${clips.length} clipe(s) da composição revisada` });
  }
  attach(pid, id, opts = {}) {
    const spec = this.ready(pid, id);
    if (spec.proceduralShader && !opts.expectedRevision) fail('REVISION_REQUIRED', 'expectedRevision is required to attach a shader');
    // Uma composição pode entrar em vários trechos (intercalada com o apresentador): segments [{ start, inPoint, duration, trackId? }]
    const segs = Array.isArray(opts.segments) && opts.segments.length ? opts.segments : [{ start: opts.start, inPoint: opts.inPoint, duration: opts.duration }];
    if (segs.length > 40) fail('INVALID_SEGMENTS', 'At most 40 segments per attach');
    const ops = segs.map((g, i) => {
      const inPoint = number(Number(g.inPoint ?? 0), 0, spec.duration - .01, `segments[${i}].inPoint`);
      const duration = number(Number(g.duration ?? spec.duration - inPoint), .01, spec.duration - inPoint + 1e-6, `segments[${i}].duration`);
      return { type: 'addClip', trackId: g.trackId || opts.trackId || 'ov1', clipType: 'composition', compositionId: id, mediaName: spec.renderedMediaName, label: segs.length > 1 ? `${spec.name} · ${i + 1}` : spec.name, start: number(Number(g.start ?? 0), 0, 86400, `segments[${i}].start`), duration, inPoint, transform: g.transform || opts.transform || {}, notes: spec.rationale };
    });
    const result = timelineEngine.applyOperations(pid, ops, { expectedRevision: opts.expectedRevision, client: opts.client || 'mcp-client', tool: 'creative_composition', summary: `Inserir composição revisada: ${spec.name}${ops.length > 1 ? ` (${ops.length} trechos)` : ''}` });
    if (spec.context?.sync && !spec.context.sync.mediaName) { // lembra onde a composição ficou em relação ao trecho sincronizado
      spec.syncAttach = { delta: +((ops[0].start - ops[0].inPoint) - spec.context.timelineStart).toFixed(3), at: new Date().toISOString() };
      atomicWriteJsonSync(path.join(compDir(pid, id), 'spec.json'), spec);
    }
    return { ok: true, revision: result.revision, composition: spec, segments: ops.map(o => ({ start: o.start, inPoint: o.inPoint, duration: o.duration, trackId: o.trackId })), preserved: ['source', 'parameters', 'assets', 'provenance', 'review'] };
  }
}
const creativeEngine = new CreativeEngine();
/** Blocos renderizados à parte acham o mesmo defeito cada um: junta por tipo e texto, somando os instantes. */
function mergeLayout(items) {
  const seen = new Map();
  for (const it of items) {
    const key = `${it.kind}|${it.text}`, o = seen.get(key);
    if (o) o.times = [...new Set([...o.times, ...it.times])].sort((a, b) => a - b).slice(0, 6); else seen.set(key, { ...it, times: [...it.times] });
  }
  return [...seen.values()].slice(0, 20);
}

/** Avisos de quadro medidos nos instantes amostrados (texto cortado pela borda, contraste). Não bloqueiam nada. */
function layoutChecks(diagnostics) {
  const list = diagnostics?.layout || [];
  return list.length ? { checks: list, checksNote: `${list.length} aviso(s) de quadro nos instantes amostrados: cada um traz "fix" (texto cortado pelo quadro, contraste, texto saindo da caixa, texto sobre texto, texto miúdo). Só texto do DOM é medido (canvas não); texto em transição (opacidade < 0,9) fica de fora.` } : {};
}

module.exports = { needsGl, layoutChecks, creativeEngine, CreativeEngine, validId, projectDir, sha, stable, readJson, fail, compositionHash, fileHashSync, renderKeyRuntime, renderEvidenceKey };
