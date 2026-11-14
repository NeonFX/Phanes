'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { storage, DB_DIR, uid, atomicWriteJsonSync } = require('./storage');
const { projectDir, validId, readJson, fail } = require('./creative-engine');
function location(pid) { projectDir(pid); const workspaceId = validId(storage.getProject(pid).workspaceId); const dir = path.join(DB_DIR, 'editorial-learning'); fs.mkdirSync(dir, { recursive: true }); return { file: path.join(dir, `${workspaceId}.json`), workspaceId }; }
class EditorialLearning {
  get(pid) { const { file, workspaceId } = location(pid); const data = readJson(file, { version: 1, workspaceId, revision: 0, entries: [], history: [] }); return { ...data, active: data.entries.filter(e => e.state === 'active'), pending: data.entries.filter(e => e.state === 'proposed'), application: 'Active preferences inform agent decisions. Existing timelines are never silently rewritten.' }; }
  apply(pid, input) {
    const { file } = location(pid), data = this.get(pid);
    if (input.expectedRevision !== undefined && input.expectedRevision !== data.revision) fail('PREFERENCE_CONFLICT', 'Preference history changed; reload', 409);
    const before = JSON.parse(JSON.stringify(data.entries));
    let entry;
    if (input.action === 'propose') {
      if (!String(input.feedback || '').trim()) fail('FEEDBACK_REQUIRED', 'Feedback is required');
      const allowed = ['narrative', 'audio', 'captions', 'motion', 'broll', 'components', 'quality'];
      const category = allowed.includes(input.category) ? input.category : 'quality';
      entry = { id: uid('pref'), state: 'proposed', category, feedback: String(input.feedback).slice(0, 3000), profileId: input.profileId ? String(input.profileId).slice(0, 80) : null, rules: input.rules || {}, createdAt: new Date().toISOString() }; data.entries.push(entry);
    } else if (input.action === 'undo') {
      const target = data.history.find(h => h.id === input.historyId); if (!target) fail('HISTORY_NOT_FOUND', 'Unknown history entry');
      data.entries = target.before;
    } else {
      entry = data.entries.find(e => e.id === input.preferenceId); if (!entry) fail('PREFERENCE_NOT_FOUND', 'Unknown preference');
      if (!['activate', 'reject', 'retire'].includes(input.action)) fail('INVALID_ACTION', 'Unknown preference action');
      entry.state = { activate: 'active', reject: 'rejected', retire: 'retired' }[input.action]; entry.updatedAt = new Date().toISOString();
    }
    data.revision++;
    data.history.push({ id: uid('feedback-event'), action: input.action, preferenceId: entry?.id, before, at: new Date().toISOString() });
    delete data.active; delete data.pending; delete data.application;
    if (Buffer.byteLength(JSON.stringify(data)) > 4 * 1024 * 1024) fail('PREFERENCE_LIMIT', 'Preference history reached 4 MiB; archive before adding');
    atomicWriteJsonSync(file, data); return { ok: true, ...this.get(pid) };
  }
}
module.exports = { editorialLearning: new EditorialLearning() };
