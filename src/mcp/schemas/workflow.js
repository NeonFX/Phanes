'use strict';
const S = { type: 'string' }, O = { type: 'object' };
const WORKFLOW_TOOL_DEFINITIONS = [{
  name: 'creative_workflow',
  description: 'Execute resumable professional-talking-head, narrative-explainer or software-demonstration workflows, adapted from Herk. One canonical timeline; existing MCP operations. start requires an EMPTY project and inputs with mediaName/materialType OR materialType=narration plus narration:{text,modelId,language,speaker,instructions,voiceId,seed,device}, or completed narrationId. Optional Qwen generation uses the same resumable voice job, no automatic downloads. Resume inspect after voice completion. Each resume executes one durable stage. Checkpoints require reviewed cut IDs, story rationale, exact render evidence per scene, then actual MP4 hash and contextual observations/listening status. status returns next operation and CAS version. Reconcile never blindly replays interrupted mutations. Scope checked per stage; build/review/export require render. External creative judgments remain explicit.',
  inputSchema: { type: 'object', required: ['action'], properties: {
    action: { type: 'string', enum: ['discover', 'start', 'status', 'resume', 'checkpoint', 'reconcile', 'cancel'] },
    projectId: S, workflowId: S, runId: S, inputs: O, expectedVersion: { type: 'integer', minimum: 0 }, expectedRevision: S,
    gate: { type: 'string', enum: ['cut-review', 'story-review', 'visual-review', 'delivery-review'] }, decisions: O
  } }
}];
WORKFLOW_TOOL_DEFINITIONS[0].description += ' The workflow provides structure (checkpoints, receipts, recovery), not a look: story-review decisions.compositions accept ANY reviewed authored composition or creative_world shot by compositionId (up to 60, optional trackId, inPoint, captions hide|keep, events), library components by componentId, or none with useDirector=false to keep the base footage. Director scenes are optional suggestions.';
module.exports = { WORKFLOW_TOOL_DEFINITIONS, WORKFLOW_TOOL_SCOPES: { creative_workflow: 'read' } };
