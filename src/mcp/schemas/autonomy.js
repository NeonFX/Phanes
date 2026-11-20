'use strict';
// Produção autônoma (Bloco D): estado, autonomia, orçamento, plano hierárquico, decisões, retomada,
// entregas, amostras e validação humana de uma produção conduzida por um agente externo.
const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' }, O = { type: 'object' };
const ACTIONS = ['start', 'status', 'list', 'inventory', 'plan', 'decide', 'decision', 'link', 'phase', 'resume', 'pause', 'configure', 'deliver', 'close', 'sample', 'human-review', 'user-decision', 'metrics', 'report'];
const READ = new Set(['status', 'list', 'decision', 'metrics', 'report']);
const AUTONOMY_TOOL_DEFINITIONS = [{
  name: 'creative_production',
  description: 'Autonomous creative production STATE for any connected model (no fixed pipeline: you decide; this records, connects, limits and measures). ' +
    'start (goal{instruction,durationTarget,format,audience,notes}, autonomy propose|first-cut|direct-review|produce-export, budget{mcpCalls,modelReviewCycles,inspectSegments,renderSeconds,exports,wallMinutes}, model, idempotencyKey; produce-export needs userApproval = the user sentence) — autonomy and budget are ENFORCED at the MCP gateway for this project (AUTONOMY_LIMIT, PRODUCTION_BUDGET_EXHAUSTED); capture tools are always blocked; any tool call may carry idempotencyKey (repeats return the stored result, no duplicated clips/effects). ' +
    'inventory: media, analysis gaps with the tool that fills each (transcript, scenes, semantics), protections, locked tracks, preferences, blueprints, capability map. ' +
    'plan level=video (video{objective,audience,narrative,artLanguage,globalRhythm,continuity,soundIdentity,visualIdentity,durationTarget,rationale}) | level=sequence (sequences[{id,function,start/end|startQuote/endQuote,progression,transitions,intensity,persistentElements,resourceNeeds,status}]) | removeSequenceId. Scenes = creative_direction beats with sequenceId; detail = keyframes/sync in the timeline. Plan one sequence, build it, review it, then the next. ' +
    'decide (decisions[{id,level video|sequence|scene|detail,sequenceId,beatId,range{start,end},source,narrativeGoal,evidence[{kind transcript|frame|semantics|observation|audio|tracking|reference|user|measure|script|take,ref,note}],visualIntent,technique{approach free text,capabilities[]},rationale,assets[{mediaName|compositionId|need}],speechRelation,expectedResult,constraints,alternatives[{approach,whyNot}],demonstrates (true = presents real evidence: needs real imported media), supersedes + change rebuild|adjust + whyRebuild}]) — rebuild must change the approach, not parameters (REBUILD_SAME_APPROACH); user-approved decisions are not replaced. link (decisionId, artifacts{clipIds,compositionIds,worldShotIds,takeIds}, execution) verifies artifacts exist. decision (decisionId). phase (phase|phases[{phase,state pending|active|done|skipped|blocked,note}]; no order is imposed). ' +
    'status: run, hierarchical plan with scenes per sequence, decisions with execution + model/human review (from creative_direction assess), preference compliance (captions, intensity, approved decisions, duration), deliveries, next steps. resume: after restart/crash — drifted decisions, failed renders, missing media, stale compositions, open loops, manual user edits since start (never undo them). pause; configure (agents may only LOWER autonomy/budget; model = identify yourself on a run the user started); deliver (jobId|exportPath, limitations[], notes) verifies the file (ffprobe, sha256, duration vs timeline) and attaches the qa_analyze_export already run for that job; a failed QA blocks a final delivery (final:false or acceptQaFailure with the reason); close. ' +
    'sample (kind raw|first-cut|revised|reference|final, group, observationId|takeId|mediaName+start/end) stores short comparable samples for human judgment; human-review and user-decision are UI-only (a model never records itself as a human). metrics: MCP calls/failures, seconds per stage, render jobs, manual interventions, rebuilds, recoveries, resources (operational, not quality). report: decisions, capabilities and evidence used, review by source (technical / model / human kept separate), limitations, human-validation status.',
  inputSchema: { type: 'object', required: ['projectId', 'action'], properties: {
    projectId: S, action: { type: 'string', enum: ACTIONS }, runId: S,
    goal: { anyOf: [S, O] }, instruction: S, autonomy: { type: 'string', enum: ['propose', 'first-cut', 'direct-review', 'produce-export'] }, budget: O, model: S, userApproval: S, replaceActive: B, idempotencyKey: S,
    level: { type: 'string', enum: ['video', 'sequence'] }, video: O, sequences: { type: 'array', maxItems: 60, items: O }, sequence: O, removeSequenceId: S, expectedPlanRevision: N, reason: S,
    decisions: { type: 'array', maxItems: 60, items: O }, decision: O, decisionId: S, artifacts: O, execution: S, error: S,
    phase: S, state: S, note: S, phases: { type: 'array', items: O },
    jobId: S, exportPath: S, qaReport: O, acceptQaFailure: S, limitations: { type: 'array', items: S }, notes: S, final: B,
    kind: S, group: S, label: S, observationId: S, takeId: S, mediaName: S, start: N, end: N, replace: B,
    sampleId: S, ratings: O, reviewer: S, manualInterventionNeeded: { type: 'string', enum: ['none', 'minor', 'major'] }, approved: B, review: S, userInstruction: S
  } }
}];
const AUTONOMY_TOOL_SCOPES = { creative_production: 'read' };
function autonomyActionScope(name, action) { if (name !== 'creative_production') return null; return READ.has(action) ? 'read' : 'edit'; }
module.exports = { AUTONOMY_TOOL_DEFINITIONS, AUTONOMY_TOOL_SCOPES, autonomyActionScope };
