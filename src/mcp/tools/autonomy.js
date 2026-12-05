'use strict';
const { AUTONOMY_TOOL_DEFINITIONS, autonomyActionScope } = require('../schemas/autonomy');
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

async function executeAutonomyTool(name, args, context = {}) {
  if (name !== 'creative_production') return undefined;
  const { authorizeToolCall } = require('../security');
  const action = args.action, pid = args.projectId;
  if (!AUTONOMY_TOOL_DEFINITIONS[0].inputSchema.properties.action.enum.includes(action)) fail('INVALID_ACTION', 'Ação desconhecida em creative_production');
  if (autonomyActionScope(name, action) === 'edit') authorizeToolCall('timeline_apply_operations', context.scopes);
  const ac = require('../../core/agent/agent-context');
  const actor = { ...(ac.current() || ac.describe(context)) };
  actor.clientName = context.clientName || actor.clientName;
  const ap = require('../../core/production/autonomous-production').autonomousProduction;
  switch (action) {
    case 'start': return ap.start(pid, args, actor);
    case 'status': return ap.status(pid, args);
    case 'list': return ap.list(pid);
    case 'inventory': return ap.inventory(pid, args, actor);
    case 'plan': return ap.plan(pid, args, actor);
    case 'decide': return ap.decide(pid, args, actor);
    case 'decision': return ap.decision(pid, args);
    case 'link': return ap.link(pid, args, actor);
    case 'phase': return ap.phase(pid, args, actor);
    case 'resume': return ap.resume(pid, args, actor);
    case 'pause': return ap.pause(pid, args, actor);
    case 'configure': return ap.configure(pid, args, actor);
    case 'deliver': authorizeToolCall('render_export', context.scopes); return ap.deliver(pid, args, actor);
    case 'close': return ap.close(pid, args, actor);
    case 'sample': return ap.sample(pid, args, actor);
    case 'human-review': return ap.humanReview(pid, args, actor);
    case 'user-decision': return ap.userDecision(pid, args, actor);
    case 'metrics': return ap.metrics(pid, args);
    case 'report': return ap.report(pid, args);
    case 'contract': return ap.contract(pid, args, actor);
    case 'fidelity': return ap.fidelity(pid, args);
    case 'refine': return ap.refine(pid, args, actor);
    case 'refinements': return ap.refinements(pid, args);
    case 'blind-pair': return ap.blindPair(pid, args, actor);
  }
  fail('INVALID_ACTION', 'Operação desconhecida');
}
module.exports = { executeAutonomyTool, autonomyActionScope };
