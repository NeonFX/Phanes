'use strict';
// Onde fica o workspace (projetos, banco, backups). Calculado uma vez, no primeiro require, a partir do ambiente:
// CREATIVE_STUDIO_STORAGE, modo desktop (pasta de dados do app) ou workspace/ na raiz do repositório.
const path = require('node:path');
const { getAppDataDir, getRuntimeDir } = require('../../integrations/tool-locator');

const ROOT = path.resolve(__dirname, '..', '..', '..');

function isDesktopMode() {
  return (
    process.env.CREATIVE_STUDIO_DESKTOP === '1' ||
    Boolean(process.env.CREATIVE_STUDIO_APPDATA_DIR) ||
    Boolean(getRuntimeDir())
  );
}

function resolveInitialStorageRoot() {
  const explicit = process.env.CREATIVE_STUDIO_STORAGE || process.env.DEEPCORE_STORAGE;
  if (explicit && explicit.trim()) {
    return path.resolve(explicit.trim());
  }
  if (isDesktopMode()) {
    return path.join(getAppDataDir(), 'workspace');
  }
  return path.join(ROOT, 'workspace');
}

const STORAGE_ROOT = resolveInitialStorageRoot();
const DB_DIR = path.join(STORAGE_ROOT, 'db');
const BACKUPS_DIR = path.join(STORAGE_ROOT, 'backups');
const PROJECTS_DIR = path.join(STORAGE_ROOT, 'projects');
const STATE_FILE = path.join(DB_DIR, 'studio-state.json');
const STATE_BAK_FILE = path.join(DB_DIR, 'studio-state.json.bak');
const SESSION_LOCK_FILE = path.join(DB_DIR, 'session-lock.json');
const LEGACY_JOBS_FILE = path.join(STORAGE_ROOT, 'jobs.json');

module.exports = {
  isDesktopMode,
  STORAGE_ROOT,
  DB_DIR,
  BACKUPS_DIR,
  PROJECTS_DIR,
  STATE_FILE,
  STATE_BAK_FILE,
  SESSION_LOCK_FILE,
  LEGACY_JOBS_FILE
};
