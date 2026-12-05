'use strict';
const { skillExecution: skills } = require('../../core/production/skill-execution');
const { fail } = require('../../core/creative/creative-engine');
function workflowActionScope(name, args) {
  if (name !== 'creative_workflow') return null;
  return ['discover', 'status'].includes(args.action) ? 'read' : 'edit';
}
async function executeWorkflowTool(name, args, ctx) {
  if (name !== 'creative_workflow') return undefined;
  if (args.action === 'discover') return args.workflowId ? skills.definition(args.workflowId) : { workflows: skills.contracts };
  if (!args.projectId) fail('PROJECT_REQUIRED', 'projectId is required');
  if (args.action === 'start') return skills.start(args.projectId, args, ctx);
  if (args.action === 'status') return skills.view(skills.get(args.projectId, args.runId));
  if (args.action === 'resume') return skills.resume(args.projectId, args, ctx);
  if (args.action === 'checkpoint') return skills.checkpoint(args.projectId, args, ctx);
  if (args.action === 'reconcile') return skills.reconcile(args.projectId, args, ctx);
  if (args.action === 'cancel') {
    require('../security').authorizeToolCall('timeline_apply_operations', ctx.scopes);
    const r = skills.get(args.projectId, args.runId);
    if (r.status === 'running') fail('WORKFLOW_BUSY', 'Cancel the active render/analysis job first; in-flight mutations are never raced');
    if (args.expectedVersion !== r.version) fail('WORKFLOW_CONFLICT', 'Reload current workflow version', 409);
    const { atomicWriteJsonSync } = require('../../core/lib/atomic-fs'), { projectDir } = require('../../core/creative/creative-engine'), path = require('node:path');
    r.status = 'cancelled'; r.version++; atomicWriteJsonSync(path.join(projectDir(args.projectId).analysis, 'professional-workflows', `${r.id}.json`), r);
    return skills.view(r);
  }
}
module.exports = { executeWorkflowTool, workflowActionScope };
