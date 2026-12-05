'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { storage, atomicWriteJsonSync, BACKUPS_DIR, STORAGE_ROOT } = require('../storage');
const models = require('./tts-model-manager');
const catalog = require('./voice-catalog');
const { mediaService } = require('../media/media-service');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const exists = file => fs.existsSync(file);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const valid = id => /^[\w-]{1,100}$/.test(id || '');
function noLinks(file) { for (let p = file; path.dirname(p) !== p; p = path.dirname(p)) if (exists(p) && fs.lstatSync(p).isSymbolicLink()) fail('TTS_UNSAFE_FILE', `Link não inspecionado: ${p}`); }
function stat(file) { noLinks(file); const s = fs.lstatSync(file); if (!s.isFile() || s.isSymbolicLink()) fail('TTS_UNSAFE_FILE', 'Arquivo gerenciado não é um arquivo regular'); return { size: s.size, mtimeMs: s.mtimeMs, dev: s.dev, ino: s.ino, nlink: s.nlink }; }
function walk(dir, fn) {
  if (!exists(dir)) return;
  noLinks(dir);
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isSymbolicLink()) fail('TTS_UNSAFE_FILE', `Link não inspecionado: ${file}`);
    if (item.isDirectory()) walk(file, fn); else if (item.isFile()) fn(file);
  }
}
function strings(value, output = new Set()) {
  if (typeof value === 'string') { output.add(value); if (value.includes('/') || value.includes('\\')) output.add(path.basename(value)); }
  else if (Array.isArray(value)) for (const v of value) strings(v, output);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { output.add(k); strings(v, output); }
  return output;
}
const referenceTokens = a => (a.kind === 'cache' ? [a.mediaName, a.file, a.fingerprint, a.partial && a.narrationId, a.sha256, a.sha256 && `sha256:${a.sha256}`] : [a.mediaName, a.file]).filter(Boolean);
function physical(files) {
  const inodes = new Map();
  for (const f of files) { const k = `${f.stat.dev}/${f.stat.ino}`, group = inodes.get(k) || { count: 0, ...f.stat }; group.count++; inodes.set(k, group); }
  return [...inodes.values()].reduce((sum, f) => sum + (f.count >= f.nlink ? f.size : 0), 0);
}
function collect() {
  catalog.registerRoot();
  const roots = [...new Map([...catalog.read().roots, storage.getProjectsDir(), path.join(STORAGE_ROOT, 'projects'), path.join(storage.getAppDataDir(), 'workspace', 'projects')].map(p => [process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p), path.resolve(p)])).values()];
  const projects = [], warnings = [], references = [], assets = [], generations = [], trashed = [];
  const jsonRefs = (file, label, owner = null) => {
    try { references.push({ file, label, owner, tokens: strings(read(file)) }); } catch { warnings.push(`Não foi possível verificar ${file}`); }
  };
  for (const root of roots) {
    if (!exists(root)) { if (catalog.read().roots.includes(root)) warnings.push(`Local de projetos indisponível: ${root}`); continue; }
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !valid(entry.name)) continue;
        const base = path.join(root, entry.name), pid = entry.name;
        if (fs.lstatSync(base).isSymbolicLink()) { warnings.push(`Projeto com link não inspecionado: ${base}`); continue; }
        const p = { projectId: pid, base, root, local: path.resolve(root).toLowerCase() === path.resolve(storage.getProjectsDir()).toLowerCase() };
        projects.push(p);
        const narrations = path.join(base, 'analysis/narrations'), indexFile = path.join(base, 'analysis/media-index.json');
        let index = {}; if (exists(indexFile)) { try { index = read(indexFile); } catch { warnings.push(`Índice ilegível: ${indexFile}`); } }
        const owners = new Map();
        if (exists(narrations)) for (const filename of fs.readdirSync(narrations).filter(n => n.endsWith('.json.bak'))) jsonRefs(path.join(narrations, filename), `${pid}: recuperação de narração`);
        if (exists(narrations)) for (const filename of fs.readdirSync(narrations).filter(n => n.endsWith('.json'))) {
          const file = path.join(narrations, filename);
          try {
            const n = read(file); if (!valid(n.id) || !Array.isArray(n.segments)) throw new Error('Registro inválido');
            const key = digest([base, n.id]), g = { key, projectId: pid, id: n.id, title: n.title, preview: !!n.preview, status: n.status, createdAt: n.createdAt, config: n.config, hidden: !!n.hiddenAt, project: p, file, record: n, assetIds: [] };
            generations.push(g); jsonRefs(file, `${pid}: narração ${n.title || n.id}`, key);
            const addOwner = (name, kind, result = {}) => { if (name && name === path.basename(name) && /^tts-[\w-]+\.wav$/.test(name)) owners.set(name, { g, kind, result }); };
            addOwner(n.mediaName, n.preview ? 'preview' : 'final', { duration: n.duration });
            for (const v of n.versions || []) addOwner(v.mediaName, 'version', v);
            for (const s of n.segments) { addOwner(s.result?.mediaName, n.preview ? 'preview-segment' : 'segment', s.result); for (const v of s.versions || []) addOwner(v.mediaName, 'version', v); }
          } catch { warnings.push(`Narração ilegível: ${file}`); }
        }
        const raw = path.join(base, 'raw');
        if (exists(raw)) for (const name of fs.readdirSync(raw)) {
          const owner = owners.get(name), meta = index[name];
          // A filename alone is never proof of ownership; human imports are excluded.
          if (!owner && !(require('./tts-model-manager').PROVIDERS[meta?.syntheticVoice?.provider] && meta.syntheticVoice.synthetic === true)) continue;
          if (!/^tts-[\w-]+\.wav$/.test(name)) continue;
          const file = path.join(raw, name), s = stat(file), id = digest([base, name]);
          const a = { id, projectId: pid, mediaName: name, kind: owner?.kind || 'generated-orphan', narrationId: owner?.g.id || meta?.syntheticVoice?.narrationId, modelId: owner?.g.config.modelId || meta?.syntheticVoice?.modelId, voiceId: owner?.g.config.voiceId || meta?.syntheticVoice?.voiceId, duration: owner?.result.duration ?? meta?.duration, createdAt: owner?.g.createdAt || new Date(s.mtimeMs).toISOString(), bytes: s.size, file, stat: s, project: p, owner: owner?.g.key, fingerprint: owner?.result.fingerprint, sha256: owner?.result.sha256 || meta?.sha256, usages: [] };
          assets.push(a); owner?.g.assetIds.push(id);
        }
        for (const dir of ['timeline', 'compositions']) walk(path.join(base, dir), file => { if (/\.json(?:\.bak)?$/.test(file)) jsonRefs(file, `${pid}: ${path.relative(base, file)}`); });
        // Removed-project records and their bytes remain protected for safe restoration.
        const removed = path.join(narrations, '.removed');
        walk(removed, file => {
          if (file.endsWith('record.json')) { jsonRefs(file, `${pid}: restauração de áudio`); const n = read(file); trashed.push({ projectId: pid, narrationId: n.id, title: n.title, removedAt: n.removedAt }); }
          if (file.endsWith('.wav')) { const s = stat(file); assets.push({ id: digest([base, file]), projectId: pid, mediaName: path.basename(file), kind: 'recovery', bytes: s.size, file, stat: s, project: p, usages: ['Cópia de restauração; restaure antes de gerenciar este áudio'] }); }
        });
      }
      // Project backups may live beside their workspace, including deleted projects.
      const backups = path.join(path.dirname(root), 'backups');
      walk(backups, file => { if (/\.json(?:\.bak)?$/.test(file)) jsonRefs(file, 'Backup de projeto/estado'); });
    } catch (e) { warnings.push(`Inspeção incompleta de ${root}: ${e.message}`); }
  }
  if (!roots.includes(path.dirname(BACKUPS_DIR))) { try { walk(BACKUPS_DIR, file => { if (/\.json(?:\.bak)?$/.test(file) && !references.some(r => r.file === file)) jsonRefs(file, 'Backup de recuperação'); }); } catch (e) { warnings.push(e.message); } }
  const cacheDir = path.join(models.rootDir(), 'cache');
  if (exists(cacheDir)) for (const name of fs.readdirSync(cacheDir).filter(n => /^[a-f0-9]{64}(?:\.tmp)?\.wav$/.test(n))) {
    const file = path.join(cacheDir, name), s = stat(file), partial = name.endsWith('.tmp.wav'), meta = models.read(partial ? file.replace(/\.tmp\.wav$/, '.pending.json') : file.replace(/\.wav$/, '.json'));
    assets.push({ id: digest(['cache', name]), kind: 'cache', partial, narrationId: meta?.narrationId, mediaName: name, modelId: meta?.modelId, voiceId: meta?.voiceId, createdAt: new Date(s.mtimeMs).toISOString(), bytes: s.size, duration: meta?.duration, fingerprint: name.slice(0, 64), sha256: meta?.sha256, file, stat: s, managed: meta?.managedAudioVersion === 1, usages: [] });
  }
  for (const a of assets) {
    for (const r of references) {
      if (r.owner === a.owner) continue;
      if (referenceTokens(a).some(t => r.tokens.has(t))) a.usages.push(r.label);
    }
    if (a.kind === 'cache' && !a.managed) a.usages.push('Cache anterior ao registro de procedência; preservado');
  }
  return { roots, projects, warnings, references, assets, generations, trashed };
}
function inventory(options = {}) {
  const c = collect(), category = kind => kind.includes('preview') ? 'previews' : kind === 'cache' ? 'cache' : kind === 'recovery' ? 'recovery' : 'finalAudio';
  const totals = { finalAudio: 0, previews: 0, cache: 0, recovery: 0, removableCache: 0 };
  for (const a of c.assets) { totals[category(a.kind)] += a.bytes; if (a.kind === 'cache' && a.managed && !a.usages.length && !c.warnings.length) totals.removableCache += a.bytes; }
  const filtered = c.assets.filter(a => (!options.projectId || a.projectId === options.projectId || a.kind === 'cache') && (!options.modelId || a.modelId === options.modelId) && (!options.voiceId || a.voiceId === options.voiceId) && (!options.previewsOnly || a.kind.startsWith('preview')) && (!options.olderThanDays || Date.parse(a.createdAt) < Date.now() - options.olderThanDays * 86400000));
  filtered.sort((a, b) => options.sort === 'size' ? b.bytes - a.bytes : String(b.createdAt).localeCompare(String(a.createdAt)));
  const offset = options.offset || 0, limit = Math.min(options.limit || 50, 200);
  return { totals: { ...totals, logicalBytes: c.assets.reduce((s, a) => s + a.bytes, 0), uniqueFileBytes: physical(c.assets) }, projectRootsChecked: c.roots, warnings: c.warnings, total: filtered.length, offset, nextOffset: offset + limit < filtered.length ? offset + limit : null,
    assets: filtered.slice(offset, offset + limit).map(({ file, stat: s, project, owner, managed, ...a }) => ({ ...a, links: s.nlink, removableAlone: !a.usages.length && !owner && a.kind !== 'recovery' && (a.kind !== 'cache' || managed) && !c.warnings.length })),
    generations: c.generations.filter(g => !options.projectId || g.projectId === options.projectId).map(({ project, file, record, ...g }) => ({ ...g, bytes: c.assets.filter(a => g.assetIds.includes(a.id)).reduce((s, a) => s + a.bytes, 0), usages: [...new Set(c.assets.filter(a => g.assetIds.includes(a.id)).flatMap(a => a.usages))] })), trashed: c.trashed };
}
function buildPlan(options = {}) {
  const c = collect(), mode = options.mode || 'permanent';
  if (!['permanent', 'remove-project'].includes(mode)) fail('TTS_CLEANUP_MODE', 'Modo de remoção inválido');
  if (mode === 'remove-project' && options.cacheOnly) fail('TTS_CLEANUP_MODE', 'Cache descartável usa exclusão permanente, sem cópia de restauração');
  const selected = c.generations.filter(g => g.project.local && g.projectId === options.projectId && (options.narrationIds?.includes(g.id) || (!options.assetIds?.length && options.previewsOnly && g.preview)) && (!options.modelId || g.config.modelId === options.modelId) && (!options.voiceId || g.config.voiceId === options.voiceId) && (!options.olderThanDays || Date.parse(g.createdAt) < Date.now() - options.olderThanDays * 86400000));
  const selectedKeys = new Set(selected.map(g => g.key)), ids = new Set([...(options.assetIds || []), ...selected.flatMap(g => g.assetIds)]);
  if (!ids.size && !selected.length && !options.cacheOnly) fail('TTS_CLEANUP_SELECTION', 'Selecione áudios, gerações ou prévias para limpar');
  if (mode === 'remove-project' && options.assetIds?.length) fail('TTS_CLEANUP_SELECTION', 'Remoção reversível opera em gerações completas');
  const blocked = [], files = [];
  for (const a of c.assets) {
    if (!ids.has(a.id) && !(options.cacheOnly && a.kind === 'cache' && (!options.modelId || a.modelId === options.modelId) && (!options.voiceId || a.voiceId === options.voiceId) && (!options.olderThanDays || Date.parse(a.createdAt) < Date.now() - options.olderThanDays * 86400000))) continue;
    const reasons = [...c.warnings];
    if (a.kind === 'recovery') reasons.push('Cópia necessária para desfazer a remoção');
    if (a.project && !a.project.local) reasons.push('Arquivo de outro local de projetos; abra esse local para removê-lo');
    if (a.kind === 'cache' && !a.managed) reasons.push('Cache sem procedência registrada');
    if (a.owner && !selectedKeys.has(a.owner)) reasons.push('Segmento/versão necessário para uma narração preservada; selecione a geração completa');
    for (const r of c.references) {
      if (r.owner && selectedKeys.has(r.owner)) continue;
      if (referenceTokens(a).some(t => r.tokens.has(t))) reasons.push(r.label);
    }
    if (reasons.length) blocked.push({ id: a.id, mediaName: a.mediaName, reasons: [...new Set(reasons)].slice(0, 20) }); else files.push(a);
  }
  for (const g of selected) {
    if (['running', 'queued', 'interrupted', 'failed', 'cancelled'].includes(g.status)) for (const id of g.assetIds) blocked.push({ id, reasons: ['Job ativo ou retomável: preserve a geração e seus segmentos'] });
    if (g.assetIds.some(id => blocked.some(b => b.id === id))) for (const id of g.assetIds) if (!blocked.some(b => b.id === id)) blocked.push({ id, reasons: ['Outra parte desta geração está protegida; remoção parcial recusada'] });
  }
  const eligible = files.filter(f => !blocked.some(b => b.id === f.id));
  const deletable = selected.filter(g => g.assetIds.every(id => eligible.some(a => a.id === id)) && ['completed', 'abandoned'].includes(g.status));
  const filters = Object.fromEntries(['projectId', 'assetIds', 'narrationIds', 'previewsOnly', 'cacheOnly', 'modelId', 'voiceId', 'olderThanDays'].map(k => [k, options[k]]));
  const manifest = { mode, filters, files: eligible.map(a => ({ id: a.id, stat: a.stat, file: a.file })), records: deletable.map(g => ({ key: g.key, sha: digest(g.record) })), blocked };
  const token = digest(manifest);
  return { c, eligible, deletable, public: { mode, planToken: token, files: eligible.map(a => ({ id: a.id, mediaName: a.mediaName, projectId: a.projectId, kind: a.kind, bytes: a.bytes })), blocked, generations: deletable.map(g => g.id), logicalBytes: eligible.reduce((s, a) => s + a.bytes, 0), physicalRecoverableBytes: mode === 'permanent' ? physical(eligible) : 0, physicalBasis: 'Bytes dos arquivos cujos últimos hardlinks selecionados serão removidos; não equivale a medição de blocos livres do volume.', consequence: mode === 'permanent' ? 'Apaga WAVs e registros selecionados sem desfazer. Cache preservado continua reutilizável. Não remove modelos nem gravações importadas.' : 'Move gerações sem uso para recuperação local. Pode restaurar; não libera espaço físico.', warnings: c.warnings } };
}
function plan(options) { return buildPlan(options).public; }
function execute(options) {
  if (options.confirm !== true) return { code: 'CONFIRMATION_REQUIRED', ...plan(options) };
  const release = require('../gpu-lease').acquire('tts-audio-cleanup');
  try {
    const p = buildPlan(options);
    if (!options.planToken || p.public.planToken !== options.planToken) fail('TTS_CLEANUP_CHANGED', 'As referências ou arquivos mudaram. Consulte um novo plano antes de confirmar.');
    const before = new Map();
    for (const a of p.eligible) { const dir = path.dirname(a.file); if (!before.has(dir)) { try { before.set(dir, fs.statfsSync(dir, { bigint: true })); } catch {} } }
    let logicalUnlinkedBytes = 0; const removed = [], errors = [];
    // Stage all files first. The staging area is inside the same project/cache volume.
    // A record is only retired after its entire set has been staged successfully.
    const moved = [];
    try {
      for (const a of p.eligible) {
        const g = p.deletable.find(g => g.key === a.owner);
        const target = p.public.mode === 'remove-project' && g ? path.join(g.project.base, 'analysis/narrations/.removed', g.id, 'raw', a.mediaName) : `${a.file}.tts-delete`;
        if (exists(target)) fail('TTS_CLEANUP_STAGING_EXISTS', 'Há uma remoção anterior a recuperar; não sobrescreva sua cópia');
        fs.mkdirSync(path.dirname(target), { recursive: true }); fs.renameSync(a.file, target); moved.push({ a, target, g });
      }
    } catch (e) { for (const m of moved.reverse()) fs.renameSync(m.target, m.a.file); throw e; }
    for (const { a, target } of moved) {
      if (p.public.mode === 'permanent') { try { fs.unlinkSync(target); logicalUnlinkedBytes += a.bytes; if (a.kind === 'cache') fs.rmSync(a.partial ? a.file.replace(/\.tmp\.wav$/, '.pending.json') : a.file.replace(/\.wav$/, '.json'), { force: true }); } catch (e) { errors.push({ id: a.id, message: e.message }); if (exists(target)) fs.renameSync(target, a.file); continue; } }
      if (a.project?.local) { const idx = mediaService.loadIndex(a.projectId); delete idx[a.mediaName]; mediaService.saveIndex(a.projectId, idx); }
      removed.push(a.id);
    }
    for (const g of p.deletable) {
      if (!g.assetIds.every(id => removed.includes(id))) continue;
      if (p.public.mode === 'remove-project') { fs.mkdirSync(path.join(g.project.base, 'analysis/narrations/.removed', g.id, 'raw'), { recursive: true }); atomicWriteJsonSync(path.join(g.project.base, 'analysis/narrations/.removed', g.id, 'record.json'), { ...g.record, removedAt: new Date().toISOString() }); }
      fs.unlinkSync(g.file);
      const state = storage.getState(); state.jobs = state.jobs.filter(j => j.id !== g.id || j.projectId !== g.projectId); storage.saveStateSync();
    }
    const volumes = new Map();
    for (const [dir, b] of before) try { const a = fs.statfsSync(dir, { bigint: true }), k = `${a.type}/${fs.statSync(dir).dev}`; if (!volumes.has(k)) volumes.set(k, Number((a.bavail * a.bsize) - (b.bavail * b.bsize))); } catch {}
    return { ok: !errors.length, mode: p.public.mode, removed, blocked: p.public.blocked, errors, logicalUnlinkedBytes, physicalRecoveredBytes: p.public.mode === 'permanent' && !errors.length ? p.public.physicalRecoverableBytes : 0, physicalBasis: p.public.physicalBasis, observedVolumeFreeDeltaBytes: volumes.size ? [...volumes.values()].reduce((a, b) => a + b, 0) : null, volumeDeltaNotice: 'Variação observada pode incluir outras operações do sistema.', undoAvailable: p.public.mode === 'remove-project' };
  } finally { release(); }
}
function history(projectId, ids, hidden) {
  for (const id of ids) { if (!valid(id)) fail('TTS_INVALID_ID', 'ID inválido'); const file = path.join(storage.projectPaths(projectId).analysis, 'narrations', `${id}.json`); const n = read(file); if (hidden) n.hiddenAt = new Date().toISOString(); else delete n.hiddenAt; atomicWriteJsonSync(file, n); }
  return { ok: true, audioDeleted: false, undoAvailable: true };
}
async function restore(projectId, id) {
  if (!valid(id)) fail('TTS_INVALID_ID', 'ID inválido');
  const release = require('../gpu-lease').acquire('tts-audio-restore');
  try {
    const paths = storage.projectPaths(projectId), dir = path.join(paths.analysis, 'narrations/.removed', id), recordFile = path.join(dir, 'record.json'), n = read(recordFile), target = path.join(paths.analysis, 'narrations', `${id}.json`);
    noLinks(dir); noLinks(target);
    if (n.id !== id || !Array.isArray(n.segments) || (n.mediaName && n.mediaName !== `tts-${id}-narration.wav`) || n.segments.some(s => !valid(s.id) || (s.result?.mediaName && s.result.mediaName !== `tts-${id}-${s.id}.wav`))) fail('TTS_RECORD_INVALID', 'Registro de restauração inválido');
    if (exists(target)) fail('TTS_RESTORE_CONFLICT', 'A geração já existe');
    const names = fs.readdirSync(path.join(dir, 'raw')); for (const name of names) if (!/^tts-[\w-]+\.wav$/.test(name) || exists(path.join(paths.raw, name))) fail('TTS_RESTORE_CONFLICT', 'Um asset de destino já existe ou é inválido');
    const moved = [];
    try {
      for (const name of names) { stat(path.join(dir, 'raw', name)); fs.renameSync(path.join(dir, 'raw', name), path.join(paths.raw, name)); moved.push(name); }
      delete n.removedAt; atomicWriteJsonSync(target, n);
    } catch (e) { for (const name of moved.reverse()) fs.renameSync(path.join(paths.raw, name), path.join(dir, 'raw', name)); throw e; }
    fs.unlinkSync(recordFile); fs.rmdirSync(path.join(dir, 'raw')); fs.rmdirSync(dir);
    await mediaService.listMedia(projectId); const idx = mediaService.loadIndex(projectId); for (const name of names) if (idx[name]) idx[name].syntheticVoice = { provider: require('./tts-model-manager').providerOf(n.config.modelId).id, synthetic: true, modelId: n.config.modelId, narrationId: n.id }; mediaService.saveIndex(projectId, idx);
    return { ok: true, narrationId: id };
  } finally { release(); }
}
module.exports = { inventory, plan, execute, history, restore };
