'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const Ajv = require('ajv');
const ajv = new Ajv({ strict: true, allErrors: false, loadSchema: undefined });
const { storage, uid, atomicWriteJsonSync, atomicWriteFileSync } = require('./storage');
const { timelineEngine, resolveDimensions } = require('./timeline-engine');
const { mediaService, computeFileSha256 } = require('./media-service');
const { getToolCapabilities, killProcessTree, getInstallDir } = require('../integrations/tool-locator');
const CATALOG_DIR = path.join(__dirname, '../assets/creative-catalog');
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
const compositionHash = (spec, html) => sha(stable(Object.fromEntries(['version', 'mode', 'duration', 'fps', 'width', 'height', 'parameters', 'parameterSchema', 'assets', 'seed'].map(k => [k, spec[k]]).concat([['html', html]]))));
let catalog;
function manifest() { return catalog ||= readJson(path.join(CATALOG_DIR, 'catalog.json'), { version: 1, items: [] }); }

function browserPath() {
  return [process.env.CREATIVE_STUDIO_BROWSER, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap(p => [path.join(p, 'Microsoft/Edge/Application/msedge.exe'), path.join(p, 'Google/Chrome/Application/chrome.exe')])].filter(Boolean).find(p => fs.existsSync(p)) || null;
}
function supervisorPath() {
  return [path.join(getInstallDir(), 'creative-studio-sandbox.exe'), path.resolve(__dirname, '../../src-tauri/target/release/creative-studio-sandbox.exe'), path.resolve(__dirname, '../../build-runtime/creative-studio-sandbox.exe')].find(p => fs.existsSync(p)) || null;
}
function projectDir(id) {
  validId(id); if (!storage.getProject(id)) fail('PROJECT_NOT_FOUND', 'Projeto não encontrado', 404);
  return storage.projectPaths(id);
}
function compDir(pid, id) { return path.join(projectDir(pid).compositions, validId(id)); }

class CreativeEngine {
  constructor() { this.running = new Map(); this.jobs = new Map(); this.queue = Promise.resolve(); }
  persistJob(job) { const file = path.join(projectDir(job.projectId).analysis, 'creative-jobs.json'); const rows = readJson(file, []).filter(j => j.id !== job.id); rows.unshift(job); atomicWriteJsonSync(file, rows.slice(0, 100)); }
  jobStatus(pid, id) { const job = this.jobs.get(id) || readJson(path.join(projectDir(pid).analysis, 'creative-jobs.json'), []).find(j => j.id === id); if (!job || job.projectId !== pid) fail('JOB_NOT_FOUND', 'Unknown composition job'); if (['running', 'queued'].includes(job.status)) { let alive = false; try { process.kill(job.pid, 0); alive = true; } catch {} if (!alive) { job.status = 'interrupted'; job.error = 'Owner process ended. Render again to resume from the content cache.'; this.persistJob(job); } } return job; }
  capabilities() {
    const ready = process.platform === 'win32' && Boolean(browserPath() && supervisorPath());
    return { version: 1, available: ready, modes: ['library', 'modular', 'code'], catalogCount: manifest().items.length, browser: Boolean(browserPath()), resourceSupervisor: Boolean(supervisorPath()), security: { chromiumSandbox: true, opaqueOrigin: true, network: 'declared local assets and pinned runtime modules only; connect-src none', nativeIPC: false, memoryMiB: 1536, cpuPercent: 50, processes: 20, deadlineSeconds: 600, supportedPlatforms: ['win32'], missingIsolation: 'execution blocked' }, contract: { version: 'creative-composition/1', render: 'window.__creativeRender(timeSeconds, parameters) OR window.__timelines[id] = paused GSAP timeline; hf-seek supported', libraries: { gsap: require('gsap/package.json').version, three: readJson(path.join(path.dirname(require.resolve('three')), '../package.json'), {}).version, 'creative/stage': `stage-kit/1+${sha(fs.readFileSync(path.join(__dirname, '../assets/creative-runtime/stage-kit.js'))).slice(0, 12)}` }, embeddedAudio: 'Use canonical audio tracks', maxDurationSeconds: 60, maxFps: 60 }, limitations: ['Catalog drafts require actual rendered evidence and agent visual approval before insertion.', 'Arbitrary code exposes parameters and source, not individual visual controls.', 'Three.js core is available; addon modules require explicit audited integration. The original stage kit (import from "creative/stage") supplies lit sets, clay primitives, connectors, camera rig and seek-safe motion helpers.'] };
  }
  search(opts = {}) {
    let items = manifest().items;
    const query = String(opts.query || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const aliases = { titulo: 'title', titulos: 'title', grafico: 'chart', graficos: 'chart', legenda: 'caption', legendas: 'caption', transicao: 'transition', transicoes: 'transition', dados: 'data', comparacao: 'comparison', mapa: 'map', camera: 'camera', abertura: 'intro', texto: 'text' };
    const terms = query.split(/\s+/).filter(Boolean).map(w => aliases[w] || w);
    items = items.filter(i => (!opts.provider || i.provider === opts.provider) && (!opts.style || i.style === opts.style) && (!opts.status || i.status === opts.status) && (!opts.purpose || i.purpose === opts.purpose || i.tags.includes(opts.purpose)) && (!opts.format || i.formats.includes(opts.format)) && (!opts.duration || i.duration.min <= opts.duration && i.duration.max >= opts.duration) && terms.every(t => `${i.id} ${i.name} ${i.description || ''} ${i.tags.join(' ')}`.toLowerCase().includes(t)));
    const offset = Math.max(0, Number(opts.offset) || 0), limit = Math.max(1, Math.min(100, Number(opts.limit) || 30));
    return { version: 1, total: items.length, offset, nextOffset: offset + limit < items.length ? offset + limit : null, items: items.slice(offset, offset + limit), productionPolicy: 'Drafts are not production-ready until rendered and visually approved per source/parameter hash.' };
  }
  workflows(id) {
    const data = readJson(path.join(CATALOG_DIR, 'workflows.json'), { workflows: [] });
    return id ? data.workflows.find(w => w.id === id) || fail('WORKFLOW_NOT_FOUND', 'Unknown workflow', 404) : { workflows: data.workflows.map(({ id, source }) => ({ id, source })), note: 'Reference documentation for external agents. No global skill installation or execution.' };
  }
  get(pid, id) { const comp = readJson(path.join(compDir(pid, id), 'spec.json'), null); if (!comp || comp.engine !== 'open-creative/1') fail('COMPOSITION_NOT_FOUND', 'Open composition not found', 404); return comp; }
  source(pid, id) { this.get(pid, id); return fs.readFileSync(path.join(compDir(pid, id), 'index.html'), 'utf8'); }
  list(pid) { const dir = projectDir(pid).compositions; return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && /^[\w-]+$/.test(e.name)).map(e => readJson(path.join(dir, e.name, 'spec.json'), null)).filter(c => c?.engine === 'open-creative/1'); }
  async create(pid, input = {}) {
    const paths = projectDir(pid), project = storage.getProject(pid);
    const id = validId(input.compositionId || uid('comp'));
    const dir = compDir(pid, id);
    const existing = readJson(path.join(dir, 'spec.json'), null);
    if (input.expectedHash && input.expectedHash !== existing?.sourceHash) fail('COMPOSITION_CONFLICT', 'Source changed; reload before updating', 409);
    if (existing && !input.expectedHash) fail('COMPOSITION_CONFLICT', 'expectedHash is required when updating an existing composition', 409);
    const mode = input.mode || 'code';
    if (!['library', 'modular', 'code'].includes(mode)) fail('INVALID_SPEC', 'Unknown creative mode');
    const [defaultWidth, defaultHeight] = resolveDimensions(project.format || '16:9', project.resolution || '1080p');
    const spec = { engine: 'open-creative/1', version: 'creative-composition/1', id, projectId: pid, name: String(input.name || 'Composição original').slice(0, 160), mode, duration: number(input.duration ?? 4, .5, 60, 'duration'), fps: number(input.fps ?? project.fps ?? 30, 1, 60, 'fps'), width: number(input.width ?? defaultWidth, 64, 3840, 'width'), height: number(input.height ?? defaultHeight, 64, 2160, 'height'), parameters: clone(input.parameters || {}), parameterSchema: clone(input.parameterSchema || {}), assets: clone(input.assets || []), seed: number(input.seed ?? 12345, 0, 2147483647, 'seed'), createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(), rationale: String(input.rationale || '').slice(0, 2000), renderedMediaName: null, renderedVideoPath: null, review: null };
    if (!Number.isInteger(spec.width) || !Number.isInteger(spec.height)) fail('INVALID_SPEC', 'Dimensions must be integers');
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
      let source, width, height;
      if (l.compositionId) { const child = this.get(pid, l.compositionId); if (child.mode === 'modular') fail('NESTED_COMPOSITION', 'Use parent layer hierarchy instead of recursively nesting modular compositions'); width = child.width; height = child.height; source = this.source(pid, l.compositionId); l.parameters ||= child.parameters; for (const a of child.assets || []) { if (spec.assets.some(s => s.id === a.id && s.mediaName !== a.mediaName)) fail('ASSET_CONFLICT', 'Layer asset ids conflict'); if (!spec.assets.some(s => s.id === a.id)) spec.assets.push(a); } }
      else { const item = manifest().items.find(c => c.id === l.componentId); if (!item?.sourceFile || item.status === 'blocked-license') fail('COMPONENT_BLOCKED', 'Unknown/blocked layer component'); width = item.width; height = item.height; source = fs.readFileSync(path.join(CATALOG_DIR, item.sourceFile), 'utf8'); }
      // Independent opaque iframes isolate IDs and GSAP globals across layers.
      // Child source is a declared inline document, not code evaluated in Node.
      if (!Array.isArray(l.keyframes || []) || (l.keyframes || []).length > 100) fail('KEYFRAME_LIMIT', 'Maximum 100 keyframes per layer');
      for (const k of l.keyframes || []) { number(k.time, 0, duration, 'keyframe time'); for (const key of ['x', 'y', 'scale', 'opacity']) if (k[key] !== undefined) number(k[key], key === 'scale' ? .01 : key === 'opacity' ? 0 : -3840, key === 'scale' ? 8 : key === 'opacity' ? 1 : 3840, `keyframe ${key}`); }
      const parentWidth = layers.find(p => p.id === l.parent)?.width || spec.width;
      layers.push({ id, parent: l.parent, width, height, baseScale: parentWidth / width, start, duration, x: number(l.x ?? 0, -3840, 3840, 'x'), y: number(l.y ?? 0, -2160, 2160, 'y'), scale: number(l.scale ?? 1, .01, 8, 'scale'), opacity: number(l.opacity ?? 1, 0, 1, 'opacity'), source, parameters: l.parameters || {}, keyframes: l.keyframes || [] });
    }
    // The modular runtime is trusted data-driven code; layer HTML is loaded by the
    // worker, which flattens its DOM into shadowless prefixed documents below.
    // Each layer has its own prefixed selectors, globals and paused timeline.
    const escaped = v => JSON.stringify(v).replace(/</g, '\\u003c');
    let html = '<html><head></head><body>';
    const scripts = [];
    for (const layer of layers) {
      const doc = parse(await prepareDocument(layer.source, { ...spec, width: layer.width, height: layer.height, parameters: layer.parameters }, { nonce: '__MODULAR_NONCE__', host: '__MODULAR_HOST__' }));
      const find = (n, tag) => n.tagName === tag ? n : (n.childNodes || []).map(c => find(c, tag)).find(Boolean);
      const body = find(doc, 'body'), head = find(doc, 'head');
      // A separate HTML document per layer is mounted by the browser worker so
      // complex imported selectors/scripts remain intact. No regex rewriting.
      html += `<div id="${layer.id}" data-parent="${layer.parent || ''}" style="position:absolute;inset:0"></div>`;
      scripts.push({ ...layer, source: serialize(doc), keyframes: layer.keyframes });
    }
    html += `<script>window.__creativeLayers=${escaped(scripts)};window.__creativeRender=()=>{};</script></body></html>`;
    return html;
  }
  syncIndex(pid, spec) {
    const file = path.join(projectDir(pid).compositions, 'compositions-index.json');
    const list = readJson(file, []).filter(c => c.id !== spec.id); list.unshift(spec); atomicWriteJsonSync(file, list);
  }
  bindRender(pid, id, spec, key, result, outputFile) {
    const current = this.get(pid, id);
    if (current.sourceHash !== spec.sourceHash) fail('COMPOSITION_CONFLICT', 'Source changed while rendering', 409);
    const name = `creative_${id}_${key.slice(0, 12)}.webm`, destination = path.join(projectDir(pid).raw, name);
    if (!fs.existsSync(destination) || fileHashSync(destination) !== result.outputHash) fs.copyFileSync(outputFile, destination);
    Object.assign(current, { renderedMediaName: name, renderedVideoPath: destination, renderEvidenceId: key, renderSeconds: result.renderSeconds });
    atomicWriteJsonSync(path.join(compDir(pid, id), 'spec.json'), current); this.syncIndex(pid, current);
    return name;
  }
  async render(pid, id, opts = {}) {
    if (!this.capabilities().available) fail('ISOLATION_UNAVAILABLE', 'Execution blocked: Windows supervisor and sandboxed Chromium are required', 503);
    const spec = this.get(pid, id), paths = projectDir(pid);
    // render completo (o que vai para a timeline/MP4) na largura da composição; amostras rápidas em até 1280
    const width = Math.round(number(opts.width ?? Math.min(opts.stillsOnly ? 1280 : 1920, spec.width), 64, 1920, 'render width') / 2) * 2;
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
    const key = sha(stable({ hash: spec.sourceHash, html, assets: assets.map(a => a.hash), width, start, end, stillsOnly: Boolean(opts.stillsOnly), worker: sha(fs.readFileSync(path.join(__dirname, 'creative-render-worker.js'))), adapter: sha(fs.readFileSync(path.join(__dirname, 'creative-source.js'))), libraries: this.capabilities().contract.libraries }));
    const dir = path.join(compDir(pid, id), 'cache', key); fs.mkdirSync(dir, { recursive: true });
    const resultFile = path.join(dir, 'result.json'), outputFile = path.join(dir, 'composition.webm');
    const cached = readJson(resultFile, null);
    if (cached?.ok && cached.diagnostics?.frames?.every(f => fs.existsSync(f.file) && sha(fs.readFileSync(f.file)) === f.hash) && (opts.stillsOnly || fs.existsSync(outputFile) && await computeFileSha256(outputFile) === cached.outputHash)) {
      const renderedMediaName = !opts.stillsOnly && start === 0 && end === spec.duration ? this.bindRender(pid, id, spec, key, cached, outputFile) : null;
      return { ...cached, cached: true, evidenceId: key, sourceHash: spec.sourceHash, start, end, width, videoPath: opts.stillsOnly ? null : outputFile, renderedMediaName };
    }
    if (this.running.has(key)) return this.running.get(key).promise;
    if (this.running.size >= 4) fail('RENDER_QUEUE_FULL', 'Maximum four queued composition jobs; wait or cancel one', 409);
    const jobId = uid('creative-job'), controller = new AbortController();
    const job = { id: jobId, pid: process.pid, projectId: pid, compositionId: id, status: 'queued', sourceHash: spec.sourceHash, evidenceId: key, createdAt: new Date().toISOString() };
    const leaseFile = path.join(compDir(pid, id), 'render-lease.json');
    if (fs.existsSync(leaseFile)) { const lease = readJson(leaseFile, {}); let alive = false; try { process.kill(lease.pid, 0); alive = true; } catch {} if (alive) fail('COMPOSITION_BUSY', `Composition is rendering in another process (${lease.jobId})`, 409); fs.rmSync(leaseFile, { force: true }); }
    try { const fd = fs.openSync(leaseFile, 'wx'); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, jobId })); fs.closeSync(fd); } catch (e) { if (e.code === 'EEXIST') fail('COMPOSITION_BUSY', 'Composition rendering lease is already held', 409); throw e; }
    this.jobs.set(jobId, job);
    this.persistJob(job);
    const requestFile = path.join(dir, 'request.json');
    atomicWriteJsonSync(requestFile, { spec, html, assets, browserPath: browserPath(), ffmpegPath: getToolCapabilities().ffmpeg.path, width, start, end, outputFile, resultFile, framesDir: dir, stillsOnly: Boolean(opts.stillsOnly) });
    const run = async () => {
      const t0 = Date.now();
      try {
        if (controller.signal.aborted) fail('CANCELLED', 'Composition job cancelled');
        job.status = 'running'; this.persistJob(job);
        await new Promise((resolve, reject) => {
          const child = spawn(supervisorPath(), [process.execPath, path.join(__dirname, 'creative-render-worker.js'), requestFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
          let stderr = ''; child.stderr.on('data', b => { stderr = (stderr + b).slice(-3000); });
          const stop = () => { killProcessTree(child); reject(Object.assign(new Error('Composition cancelled or deadline exceeded'), { code: 'CANCELLED' })); };
          const timeout = setTimeout(stop, 610000);
          controller.signal.addEventListener('abort', stop, { once: true });
          child.on('error', e => { clearTimeout(timeout); controller.signal.removeEventListener('abort', stop); reject(e); });
          child.on('close', code => { clearTimeout(timeout); controller.signal.removeEventListener('abort', stop); const result = readJson(resultFile, null); code === 0 && result?.ok ? resolve() : reject(Object.assign(new Error(result?.error || stderr || `Sandbox exited ${code}`), { code: 'COMPOSITION_RENDER_FAILED', diagnostics: result?.diagnostics })); });
        });
        const result = { ...readJson(resultFile, {}), evidenceId: key, sourceHash: spec.sourceHash, jobId, start, end, width, videoPath: opts.stillsOnly ? null : outputFile, renderSeconds: (Date.now() - t0) / 1000 };
        atomicWriteJsonSync(resultFile, result);
        const currentSpec = this.get(pid, id);
        if (currentSpec.sourceHash === spec.sourceHash && !opts.stillsOnly && start === 0 && end === spec.duration) {
          result.renderedMediaName = this.bindRender(pid, id, spec, key, result, outputFile);
        }
        job.status = 'completed'; return result;
      } catch (e) { job.status = controller.signal.aborted ? 'cancelled' : 'failed'; job.error = e.message; throw e; }
      finally { this.running.delete(key); job.completedAt = new Date().toISOString(); this.persistJob(job); fs.rmSync(requestFile, { force: true }); fs.rmSync(leaseFile, { force: true }); }
    };
    const promise = this.queue.then(run); this.queue = promise.catch(() => {});
    this.running.set(key, { promise, controller, job });
    return promise;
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
      if (evidence.start !== 0 || evidence.end !== spec.duration || !evidence.outputHash || !fs.existsSync(output) || fileHashSync(output) !== evidence.outputHash) fail('FULL_RENDER_REQUIRED', 'Approve the complete rendered asset, not only stills or a partial interval');
      renderedMediaName = this.bindRender(pid, id, spec, opts.evidenceId, evidence, output);
      Object.assign(spec, this.get(pid, id));
    }
    spec.review = { approved: opts.approved === true, reviewer: String(opts.reviewer).slice(0, 120), notes: String(opts.notes).slice(0, 3000), sourceHash: spec.sourceHash, evidenceId: opts.evidenceId, renderedMediaName, outputHash: evidence.outputHash || null, at: new Date().toISOString() };
    atomicWriteJsonSync(path.join(compDir(pid, id), 'spec.json'), spec); this.syncIndex(pid, spec);
    return { ok: true, review: spec.review };
  }
  ready(pid, id) {
    const spec = this.get(pid, id);
    if (compositionHash(spec, this.source(pid, id)) !== spec.sourceHash) fail('SOURCE_CHANGED', 'Composition source changed since visual review', 409);
    if (!spec.renderedMediaName || !fs.existsSync(path.join(projectDir(pid).raw, spec.renderedMediaName))) fail('RENDER_REQUIRED', 'Render the complete composition before inserting');
    if (!spec.review?.approved || spec.review.sourceHash !== spec.sourceHash) fail('REVIEW_REQUIRED', 'Inspect and approve the current source before inserting');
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
    const start = number(opts.start ?? 0, 0, 86400, 'timeline start');
    const result = timelineEngine.applyOperations(pid, [{ type: 'addClip', trackId: opts.trackId || 'ov1', clipType: 'composition', compositionId: id, mediaName: spec.renderedMediaName, label: spec.name, start, duration: spec.duration, inPoint: 0, transform: opts.transform || {}, notes: spec.rationale }], { expectedRevision: opts.expectedRevision, client: opts.client || 'mcp-client', tool: 'creative_composition', summary: `Inserir composição revisada: ${spec.name}` });
    return { ok: true, revision: result.revision, composition: spec, preserved: ['source', 'parameters', 'assets', 'provenance', 'review'] };
  }
}
const creativeEngine = new CreativeEngine();
module.exports = { creativeEngine, CreativeEngine, validId, projectDir, sha, stable, readJson, fail };
