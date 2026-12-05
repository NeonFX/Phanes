'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { storage, safeId, cleanFileName, atomicWriteFileSync, atomicWriteJsonSync } = require('../storage');
const colorPipeline = require('../../engine/color-pipeline');

const MAX_PARSED_CACHE = 32;

function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

class LutService {
  constructor() {
    this.cache = new Map();
  }

  _lutsDir(projectId) {
    const id = safeId(projectId);
    if (!id) throw Object.assign(new Error(`ID de projeto inválido: ${projectId}`), { code: 'INVALID_PROJECT', statusCode: 400 });
    return storage.projectPaths(id).luts;
  }

  _indexPath(projectId) {
    return path.join(this._lutsDir(projectId), 'luts-index.json');
  }

  _readIndex(projectId) {
    const idxFile = this._indexPath(projectId);
    if (!fs.existsSync(idxFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter(item => item && /^lut-[a-f0-9]{12}$/.test(item.id)
        && typeof item.fileName === 'string' && item.fileName.startsWith(`${item.id}-`)
        && /^[^/\\:\u0000-\u001f]+\.cube$/i.test(item.fileName)
        && /^[a-f0-9]{64}$/.test(item.sha256)) : [];
    } catch {
      return [];
    }
  }

  _writeIndex(projectId, list) {
    const dir = this._lutsDir(projectId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteJsonSync(this._indexPath(projectId), list);
  }

  list(projectId) {
    const project = this._readIndex(projectId).filter(item => !item.archived).map(item => ({
      ...item,
      exists: fs.existsSync(path.join(this._lutsDir(projectId), item.fileName))
    }));
    const builtIn = colorPipeline.listBuiltInLuts();
    return { builtIn, project };
  }

  importFromText(projectId, { name, content, fileName, colorSpace = 'srgb', inputRange = 'full' } = {}) {
    if (typeof content !== 'string' || !content.trim()) {
      throw Object.assign(new Error('Conteúdo .cube vazio ou inválido'), { code: 'INVALID_LUT', statusCode: 400 });
    }
    const byteLen = Buffer.byteLength(content, 'utf8');
    if (byteLen > colorPipeline.MAX_CUBE_BYTES) {
      throw Object.assign(
        new Error(`Arquivo LUT excede o limite de ${Math.round(colorPipeline.MAX_CUBE_BYTES / (1024 * 1024))} MB`),
        { code: 'INVALID_LUT', statusCode: 400 }
      );
    }

    const parsed = colorPipeline.parseCube(content, { name });
    const sha = sha256Text(content);
    const index = this._readIndex(projectId);
    const existing = index.find(item => item.sha256 === sha);
    if (existing && fs.existsSync(path.join(this._lutsDir(projectId), existing.fileName))) {
      if (!existing.archived) return { lut: existing, deduplicated: true };
      const restored = { ...existing, archived: false };
      this._writeIndex(projectId, index.map(item => item.id === restored.id ? restored : item));
      return { lut: restored, deduplicated: true };
    }

    const cleanBase = cleanFileName(fileName || name || parsed.title || 'lut').replace(/\.cube$/i, '').slice(0, 48) || 'lut';
    const lutId = `lut-${sha.slice(0, 12)}`;
    const storedFileName = `${lutId}-${cleanBase}.cube`;
    const dir = this._lutsDir(projectId);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(path.join(dir, storedFileName), content, { encoding: 'utf8', backup: false });

    const meta = {
      id: lutId,
      name: String(name || parsed.title || cleanBase).trim().slice(0, 80),
      title: parsed.title,
      fileName: storedFileName,
      originalFileName: fileName ? path.basename(String(fileName)) : `${cleanBase}.cube`,
      type: parsed.type,
      size: parsed.size,
      domainMin: parsed.domainMin,
      domainMax: parsed.domainMax,
      colorSpace: colorSpace === 'rec709' ? 'rec709' : 'srgb',
      inputRange: inputRange === 'video' ? 'video' : 'full',
      sha256: sha,
      bytes: byteLen,
      createdAt: new Date().toISOString()
    };

    const nextIndex = [...index.filter(x => x.id !== lutId), meta];
    this._writeIndex(projectId, nextIndex);
    const stat = fs.statSync(path.join(dir, storedFileName));
    this._cachePut(`${projectId}:${lutId}:${sha}:${stat.mtimeMs}:${stat.size}`, parsed);
    return { lut: meta, deduplicated: false };
  }

  importFromFile(projectId, filePath, opts = {}) {
    const raw = String(filePath || '').trim();
    if (!raw || !path.isAbsolute(raw)) {
      throw Object.assign(new Error('Informe o caminho absoluto de um arquivo .cube válido'), { code: 'INVALID_LUT', statusCode: 400 });
    }
    if (!/\.cube$/i.test(raw)) {
      throw Object.assign(new Error('Apenas arquivos .cube são suportados'), { code: 'INVALID_LUT', statusCode: 400 });
    }
    if (!fs.existsSync(raw)) {
      throw Object.assign(new Error(`Arquivo .cube não encontrado: ${path.basename(raw)}`), { code: 'LUT_NOT_FOUND', statusCode: 404 });
    }
    const lst = fs.lstatSync(raw);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw Object.assign(new Error('Caminho inválido ou link simbólico não permitido para LUT'), { code: 'SECURITY_SYMLINK_FORBIDDEN', statusCode: 403 });
    }
    if (lst.size > colorPipeline.MAX_CUBE_BYTES) {
      throw Object.assign(new Error('Arquivo .cube excede 8 MB'), { code: 'INVALID_LUT', statusCode: 400 });
    }
    const content = fs.readFileSync(raw, 'utf8');
    return this.importFromText(projectId, {
      ...opts,
      fileName: path.basename(raw),
      name: opts.name || path.basename(raw, path.extname(raw)),
      content
    });
  }

  _cachePut(key, parsed) {
    if (this.cache.has(key)) this.cache.delete(key);
    else if (this.cache.size >= MAX_PARSED_CACHE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, parsed);
  }

  get(projectId, lutId) {
    const id = String(lutId || '').trim();
    if (!id) return null;
    if (id.startsWith('builtin:')) {
      const parsed = colorPipeline.getBuiltInLut(id);
      if (!parsed) return null;
      return { meta: { id, name: parsed.title, type: parsed.type, size: parsed.size, builtin: true }, parsed };
    }
    const meta = this._readIndex(projectId).find(x => x.id === id);
    if (!meta) return null;
    const file = path.join(this._lutsDir(projectId), meta.fileName);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > colorPipeline.MAX_CUBE_BYTES) return null;
    const cacheKey = `${projectId}:${id}:${meta.sha256}:${stat.mtimeMs}:${stat.size}`;
    let parsed = this.cache.get(cacheKey);
    if (parsed) {
      this._cachePut(cacheKey, parsed);
    } else {
      const content = fs.readFileSync(file, 'utf8');
      if (sha256Text(content) !== meta.sha256) return null;
      parsed = colorPipeline.parseCube(content, { name: meta.name });
      this._cachePut(cacheKey, parsed);
    }
    return { meta, parsed };
  }

  getCubeText(projectId, lutId) {
    const id = String(lutId || '').trim();
    if (id.startsWith('builtin:')) {
      const parsed = colorPipeline.getBuiltInLut(id);
      if (!parsed) throw Object.assign(new Error(`LUT interno não encontrado: ${id}`), { code: 'LUT_NOT_FOUND', statusCode: 404 });
      return colorPipeline.serializeCube(parsed);
    }
    const meta = this._readIndex(projectId).find(x => x.id === id);
    if (!meta) throw Object.assign(new Error(`LUT não encontrado: ${id}`), { code: 'LUT_NOT_FOUND', statusCode: 404 });
    const file = path.join(this._lutsDir(projectId), meta.fileName);
    if (!this.get(projectId, id)) throw Object.assign(new Error(`Arquivo LUT ausente ou alterado: ${meta.name}`), { code: 'LUT_NOT_FOUND', statusCode: 404 });
    return fs.readFileSync(file, 'utf8');
  }

  delete(projectId, lutId, { force = false } = {}) {
    const id = String(lutId || '').trim();
    if (!id || id.startsWith('builtin:')) {
      throw Object.assign(new Error('Não é possível remover LUTs nativos do sistema'), { code: 'INVALID_LUT', statusCode: 400 });
    }
    const index = this._readIndex(projectId);
    const meta = index.find(x => x.id === id);
    if (!meta) throw Object.assign(new Error(`LUT não encontrado: ${id}`), { code: 'LUT_NOT_FOUND', statusCode: 404 });

    if (!force) {
      const { timelineEngine } = require('../timeline/timeline-engine');
      const tl = timelineEngine.getTimeline(projectId);
      const users = (tl.clips || []).filter(c => c.color?.lut?.id === id).map(c => c.id);
      if (users.length) {
        throw Object.assign(
          new Error(`LUT "${meta.name}" está em uso por ${users.length} clipe(s) (${users.slice(0, 3).join(', ')}). Use force=true para retirar do catálogo.`),
          { code: 'LUT_IN_USE', statusCode: 409 }
        );
      }
    }

    // Keep the source available for clips and historical revisions.
    this._writeIndex(projectId, index.map(item => item.id === id ? { ...item, archived: true } : item));
    return { deleted: true, archived: true, id, name: meta.name };
  }

  preloadForTimeline(projectId, timeline) {
    const map = new Map();
    for (const clip of timeline?.clips || []) {
      const id = clip?.color?.lut?.id;
      if (!id || map.has(id)) continue;
      try {
        const entry = this.get(projectId, id);
        if (entry?.parsed) map.set(id, entry.parsed);
      } catch {}
    }
    return lutId => {
      if (!lutId) return null;
      if (map.has(lutId)) return map.get(lutId);
      if (String(lutId).startsWith('builtin:')) return colorPipeline.getBuiltInLut(lutId);
      try {
        const entry = this.get(projectId, lutId);
        if (entry?.parsed) {
          map.set(lutId, entry.parsed);
          return entry.parsed;
        }
      } catch {}
      return null;
    };
  }
}

const lutService = new LutService();

module.exports = { lutService, LutService };
