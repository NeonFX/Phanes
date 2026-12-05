'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { storage, DB_DIR, uid, atomicWriteJsonSync } = require('../storage');
const { projectDir, validId, readJson, fail } = require('../creative/creative-engine');
function location(pid) { projectDir(pid); const workspaceId = validId(storage.getProject(pid).workspaceId); const dir = path.join(DB_DIR, 'editorial-learning'); fs.mkdirSync(dir, { recursive: true }); return { file: path.join(dir, `${workspaceId}.json`), workspaceId }; }
class EditorialLearning {
  applicable(pid, context = {}) {
    const data = this.get(pid);
    return data.active.filter(e => {
      if (e.scope === 'project' && e.projectId !== pid) return false;
      if (e.scope === 'style' && e.profileId !== context.profileId) return false;
      if (e.profileId && e.profileId !== context.profileId) return false;
      return Object.entries(e.condition || {}).every(([key, value]) => String(key === 'projectId' ? pid : context[key] || '') === String(value));
    });
  }
  get(pid) { const { file, workspaceId } = location(pid); const data = readJson(file, { version: 1, workspaceId, revision: 0, entries: [], history: [] }); return { ...data, active: data.entries.filter(e => e.state === 'active' && (e.scope !== 'project' || e.projectId === pid)), pending: data.entries.filter(e => e.state === 'proposed' && (e.scope !== 'project' || e.projectId === pid)), application: 'Use applicable(projectId, context) to filter style/material conditions. User scope stays within this workspace. Existing timelines are never silently rewritten.' }; }
  apply(pid, input) {
    const { file } = location(pid), data = this.get(pid);
    if (input.expectedRevision !== undefined && input.expectedRevision !== data.revision) fail('PREFERENCE_CONFLICT', 'Preference history changed; reload', 409);
    const before = JSON.parse(JSON.stringify(data.entries));
    let entry;
    if (input.action === 'propose') {
      if (!String(input.feedback || '').trim()) fail('FEEDBACK_REQUIRED', 'Feedback is required');
      const allowed = ['narrative', 'audio', 'captions', 'motion', 'broll', 'components', 'quality'];
      const category = allowed.includes(input.category) ? input.category : 'quality';
      const scope = input.scope || 'project';
      if (!['project', 'style', 'user', 'technical', 'general-proposal'].includes(scope)) fail('INVALID_PREFERENCE_SCOPE', 'Use project, style, user, technical or general-proposal');
      if (scope === 'style' && !input.profileId) fail('PROFILE_REQUIRED', 'A style preference requires profileId');
      if (scope === 'technical' && (!input.origin?.evidence || input.origin?.verified !== true)) fail('TECHNICAL_EVIDENCE_REQUIRED', 'A proven technical issue requires verified evidence');
      const condition = input.condition || {};
      if (Object.keys(condition).some(k => !['materialType', 'componentId', 'profileId', 'projectId'].includes(k)) || Object.values(condition).some(v => typeof v !== 'string' || v.length > 100)) fail('INVALID_PREFERENCE_CONDITION', 'Use bounded materialType/componentId/profileId/projectId conditions');
      const rules = input.rules || {};
      for (const [key, lo, hi] of [['minUiTextPx', 12, 100], ['maxEmptyIntroSeconds', 0, 5], ['targetLufs', -30, -9]]) if (rules[key] !== undefined && (!Number.isFinite(rules[key]) || rules[key] < lo || rules[key] > hi)) fail('INVALID_PREFERENCE_RULE', `Invalid ${key}`);
      entry = { id: uid('pref'), state: 'proposed', category, scope, projectId: scope === 'project' ? pid : null, feedback: String(input.feedback).slice(0, 3000), profileId: input.profileId ? String(input.profileId).slice(0, 80) : null, condition, rules, origin: input.origin || { kind: 'project-feedback', projectId: pid }, sceneId: input.sceneId || null, decision: input.decision || null, correction: input.correction || null, createdAt: new Date().toISOString() }; data.entries.push(entry);
    } else if (input.action === 'undo') {
      const target = data.history.find(h => h.id === input.historyId); if (!target) fail('HISTORY_NOT_FOUND', 'Unknown history entry');
      data.entries = target.before;
    } else {
      entry = data.entries.find(e => e.id === input.preferenceId); if (!entry) fail('PREFERENCE_NOT_FOUND', 'Unknown preference');
      if (!['activate', 'reject', 'retire'].includes(input.action)) fail('INVALID_ACTION', 'Unknown preference action');
      if (input.action === 'activate' && entry.scope === 'general-proposal') fail('SCOPE_REVIEW_REQUIRED', 'A general proposal is not a global preference; propose an explicit project/style/user/technical scope');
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
